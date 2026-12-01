import { EMAIL_ATTACH_LIMIT_BYTES, fmt, showToast } from "../lib/format.mjs";
import { appState } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { fetchAttachmentPayload, fetchEmailDraft } from "./api.mjs";
import {
  detectShareCapabilities,
  downloadEmlDraft,
  shareNativeEmail,
  triggerMailto,
} from "./email_dispatch.mjs";

let activeAbort = null;
let pendingNativeShare = null;

function buildSetKey(items) {
  return items
    .map((it) => `${it.kind}:${it.path}:${Number(it.bytes || 0)}`)
    .sort()
    .join("|");
}

function setButtonLabel(btn, text) {
  if (!btn) return;
  const span = btn.querySelector("span");
  if (span) span.textContent = text;
  else btn.textContent = text;
}

function captureButtonLabel(btn) {
  if (!btn) return "";
  const span = btn.querySelector("span");
  return span ? span.textContent : btn.textContent;
}

function flashButtonDone(btn, origLabel, doneLabel) {
  if (!btn) return;
  if (btn._doneTimer) {
    clearTimeout(btn._doneTimer);
    btn._doneTimer = null;
  }
  btn.classList.remove("is-ready-share");
  btn.classList.add("is-sent");
  setButtonLabel(btn, doneLabel);
  btn._doneTimer = setTimeout(() => {
    btn.classList.remove("is-sent");
    setButtonLabel(btn, origLabel);
    btn._doneTimer = null;
  }, 2200);
}

function buildLocalFallback(items, totalBytes, overLimit) {
  const names = items.map((i) => i.name).join(", ");
  const subject =
    items.length === 1
      ? items[0].name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").trim() || items[0].name
      : `${items[0].name} (+${items.length - 1} files)`;
  const en = overLimit
    ? `Hi,\n\nPlease retrieve the following files from the shared portal (${fmt(totalBytes)}): ${names}`
    : `Hi,\n\nPlease find attached: ${names}`;
  const zh = overLimit
    ? `您好：\n\n以下文件总计 ${fmt(totalBytes)}，请在共享空间下载：${names}`
    : `您好：\n\n随信附上文件请查收：${names}`;
  return { subject, body: `${en}\n\n---\n\n${zh}` };
}

export function resetPendingNativeShare() {
  if (pendingNativeShare && pendingNativeShare.btn) {
    const { btn, origLabel } = pendingNativeShare;
    btn.classList.remove("is-ready-share");
    btn.disabled = false;
    setButtonLabel(btn, origLabel);
  }
  pendingNativeShare = null;
}

export function abortEmailDispatch() {
  if (activeAbort) {
    try {
      activeAbort.abort();
    } catch (_) {}
    activeAbort = null;
  }
  resetPendingNativeShare();
}

export async function dispatchEmailDirect(items, { triggerBtn, onSessionExpired } = {}) {
  if (!items || !items.length) return;
  if (items.length > 12) {
    showToast("单封邮件最多选择 12 份文件");
    return;
  }

  const key = buildSetKey(items);
  // If an earlier mobile tap prepared attachments whose user gesture expired, fire share synchronously now.
  if (pendingNativeShare && pendingNativeShare.key === key && pendingNativeShare.btn === triggerBtn) {
    const cached = pendingNativeShare;
    pendingNativeShare = null;
    try {
      await shareNativeEmail({
        subject: cached.subject,
        body: cached.body,
        files: cached.files,
      });
      emitTrack("email_dispatch", { mode: "native_share_sync", count: cached.files.length });
      showToast(`已调起本机邮箱，并自动挂上 ${cached.files.length} 份附件`, "ok");
      flashButtonDone(triggerBtn, cached.origLabel, "已调起");
    } catch (err) {
      if (err && err.name === "AbortError") {
        triggerBtn.classList.remove("is-ready-share");
        setButtonLabel(triggerBtn, cached.origLabel);
        return;
      }
      downloadEmlDraft({
        subject: cached.subject,
        body: cached.body,
        payloads: cached.payloads,
      });
      emitTrack("email_dispatch", { mode: "eml_fallback", count: cached.payloads.length });
      showToast("已导出含真实附件的 .eml 草稿，双击可用默认邮箱打开发送", "ok");
      flashButtonDone(triggerBtn, cached.origLabel, "已导出");
    }
    return;
  }

  resetPendingNativeShare();
  if (activeAbort) {
    try {
      activeAbort.abort();
    } catch (_) {}
  }
  const ctrl = new AbortController();
  activeAbort = ctrl;

  const expiredCb = onSessionExpired || appState.onSessionExpired;
  const origLabel = captureButtonLabel(triggerBtn) || "邮件";
  const totalBytes = items.reduce((acc, it) => acc + Number(it.bytes || 0), 0);
  const overLimit = totalBytes > EMAIL_ATTACH_LIMIT_BYTES;

  if (triggerBtn) {
    if (triggerBtn._doneTimer) {
      clearTimeout(triggerBtn._doneTimer);
      triggerBtn._doneTimer = null;
    }
    triggerBtn.disabled = true;
    triggerBtn.classList.remove("is-sent", "is-ready-share");
    setButtonLabel(triggerBtn, "准备中…");
  }

  emitTrack("email_open", { count: items.length, total_bytes: totalBytes, direct: true });

  try {
    const draftPromise = fetchEmailDraft(items, appState.activeSpace).catch(() => null);
    const attachPromise = overLimit
      ? Promise.resolve([])
      : Promise.all(items.map((it) => fetchAttachmentPayload(it, ctrl.signal)));

    const [draftRes, payloads] = await Promise.all([draftPromise, attachPromise]);
    if (ctrl.signal.aborted) return;

    if (draftRes && draftRes.expired) {
      if (typeof expiredCb === "function") expiredCb("口令会话已过期，请重新输入口令");
      return;
    }

    const fallback = buildLocalFallback(items, totalBytes, overLimit);
    const subject = (draftRes && draftRes.subject) || fallback.subject;
    const body = (draftRes && draftRes.body) || fallback.body;

    if (overLimit) {
      triggerMailto({ subject, body });
      emitTrack("email_dispatch", { mode: "mailto_only", count: items.length });
      showToast(`总计 ${fmt(totalBytes)} 超过 25 MB 直挂上限，已唤起默认邮箱发送取件清单`, "info");
      if (triggerBtn) {
        triggerBtn.disabled = false;
        flashButtonDone(triggerBtn, origLabel, "已唤起");
      }
      return;
    }

    const files = payloads.map((p) => p.file).filter(Boolean);
    const { canShareFiles } = detectShareCapabilities(files);

    if (canShareFiles) {
      try {
        await shareNativeEmail({ subject, body, files });
        emitTrack("email_dispatch", { mode: "native_share", count: files.length });
        showToast(`已调起本机邮箱并自动挂上 ${files.length} 份附件`, "ok");
        if (triggerBtn) {
          triggerBtn.disabled = false;
          flashButtonDone(triggerBtn, origLabel, "已调起");
        }
        return;
      } catch (err) {
        if (err && err.name === "AbortError") {
          if (triggerBtn) {
            triggerBtn.disabled = false;
            setButtonLabel(triggerBtn, origLabel);
          }
          return;
        }
        if (err && err.name === "NotAllowedError" && triggerBtn) {
          // Browser blocked async share gesture; let next single tap fire share synchronously.
          pendingNativeShare = {
            key,
            files,
            payloads,
            subject,
            body,
            origLabel,
            btn: triggerBtn,
          };
          triggerBtn.disabled = false;
          triggerBtn.classList.add("is-ready-share");
          setButtonLabel(triggerBtn, "点此调起邮箱");
          showToast(`已备好 ${files.length} 份附件与双语文案，轻点按钮即可调起本机邮箱`, "info");
          return;
        }
      }
    }

    downloadEmlDraft({ subject, body, payloads });
    emitTrack("email_dispatch", { mode: "eml", count: payloads.length });
    showToast(`已生成含 ${payloads.length} 份附件的 .eml 邮件草稿，双击即可用默认邮箱发送`, "ok");
    if (triggerBtn) {
      triggerBtn.disabled = false;
      flashButtonDone(triggerBtn, origLabel, "已导出");
    }
  } catch (err) {
    if (ctrl.signal.aborted) return;
    if (err && err.message === "EXPIRED") {
      if (typeof expiredCb === "function") expiredCb("口令会话已过期，请重新输入口令");
      return;
    }
    const fallback = buildLocalFallback(items, totalBytes, true);
    triggerMailto(fallback);
    emitTrack("email_dispatch", { mode: "mailto_err_fallback", count: items.length });
    showToast("附件预取失败，已改用默认邮箱打开文本清单");
    if (triggerBtn) {
      triggerBtn.disabled = false;
      setButtonLabel(triggerBtn, origLabel);
    }
  } finally {
    if (activeAbort === ctrl) activeAbort = null;
  }
}
