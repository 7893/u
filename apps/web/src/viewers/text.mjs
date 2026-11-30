import DOMPurify from "dompurify";
import { marked } from "marked";
import { appState } from "../lib/state.mjs";

const MAX_TEXT_PREVIEW_BYTES = 2 * 1024 * 1024;

export async function renderTextViewer(stageEl, { name, ext, viewHref, onAuthExpired }) {
  const controller = new AbortController();
  const wrap = document.createElement("div");
  wrap.className = "media-text-wrap";
  const loading = document.createElement("p");
  loading.className = "delivery-state";
  loading.textContent = "正在读取文本内容…";
  wrap.appendChild(loading);
  stageEl.replaceChildren(wrap);

  try {
    const res = await fetch(viewHref, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) {
      if (typeof onAuthExpired === "function") {
        onAuthExpired("口令会话已过期，请重新输入口令");
      } else if (typeof appState.onSessionExpired === "function") {
        appState.onSessionExpired("口令会话已过期，请重新输入口令");
      }
      return () => controller.abort();
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const buf = await res.arrayBuffer();
    if (controller.signal.aborted) return () => {};
    const truncated = buf.byteLength > MAX_TEXT_PREVIEW_BYTES;
    const slice = truncated ? buf.slice(0, MAX_TEXT_PREVIEW_BYTES) : buf;
    const rawText = new TextDecoder("utf-8", { fatal: false }).decode(slice);
    const upperExt = (ext || name.split(".").pop() || "").toUpperCase();

    wrap.replaceChildren();
    if (truncated) {
      const note = document.createElement("p");
      note.className = "media-note";
      note.textContent = "文件较大，仅展示前 2 MB 预览内容；完整内容请下载查看。";
      wrap.appendChild(note);
    }

    if (upperExt === "MD" || upperExt === "MARKDOWN") {
      const box = document.createElement("article");
      box.className = "md-preview";
      const dirtyHtml = marked.parse(rawText, { gfm: true, breaks: false });
      box.innerHTML = DOMPurify.sanitize(dirtyHtml);
      wrap.appendChild(box);
    } else if (upperExt === "JSON") {
      const pre = document.createElement("pre");
      pre.className = "code-preview";
      try {
        pre.textContent = JSON.stringify(JSON.parse(rawText), null, 2);
      } catch (_) {
        pre.textContent = rawText;
      }
      wrap.appendChild(pre);
    } else {
      const pre = document.createElement("pre");
      pre.className = "code-preview";
      pre.textContent = rawText;
      wrap.appendChild(pre);
    }
  } catch (err) {
    if (!controller.signal.aborted) {
      const p = document.createElement("p");
      p.className = "delivery-state";
      p.textContent = `文本加载失败 (${err?.message || "network error"})，请尝试下载查看。`;
      wrap.replaceChildren(p);
    }
  }

  return () => {
    controller.abort();
    stageEl.replaceChildren();
  };
}
