import { $, EMAIL_ATTACH_LIMIT_BYTES, fmt, showToast } from "../lib/format.mjs";
import { appState } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { fetchAttachmentPayload, fetchEmailDraft } from "../services/api.mjs";
import {
  copyEmailCopy,
  detectShareCapabilities,
  downloadEmlDraft,
  shareNativeEmail,
  triggerBatchDownloads,
  triggerMailto,
} from "../services/email_dispatch.mjs";

let wired = false;
let modalOpen = false;
let activeAbort = null;
let currentItems = [];
let prefetchedPayloads = [];
let prefetchState = "idle"; // idle | loading | ready | over_limit | error
let userEditedSubject = false;
let userEditedBody = false;
let lastExpiredCb = null;

function setSourceBadge(source) {
  const pill = $("email-source-pill");
  if (!pill) return;
  if (source === "qwen") {
    pill.textContent = "千问双语润色";
  } else if (source === "deepseek") {
    pill.textContent = "DeepSeek 双语润色";
  } else if (source === "gemini") {
    pill.textContent = "Gemini 双语润色";
  } else if (source === "cache") {
    pill.textContent = "AI 缓存";
  } else if (source === "loading") {
    pill.textContent = "AI 润色中…";
  } else {
    pill.textContent = "双语模板";
  }
}

function updateActionButtons() {
  const statusEl = $("email-status-bar");
  const primaryBtn = $("email-primary-btn");
  const emlBtn = $("email-eml-btn");
  const mailtoBtn = $("email-mailto-btn");
  if (!statusEl || !primaryBtn || !emlBtn || !mailtoBtn) return;

  const totalBytes = currentItems.reduce((acc, it) => acc + Number(it.bytes || 0), 0);
  const files = prefetchedPayloads.map((p) => p.file).filter(Boolean);
  const { canShareFiles } = detectShareCapabilities(files);

  statusEl.classList.remove("is-warn");

  if (prefetchState === "over_limit" || totalBytes > EMAIL_ATTACH_LIMIT_BYTES) {
    statusEl.classList.add("is-warn");
    statusEl.textContent = `所选文件总计 ${fmt(totalBytes)}，超过 25 MB 端侧直挂附件上限；可直接唤起邮箱发送双语清单或自行下载。`;
    primaryBtn.disabled = false;
    primaryBtn.textContent = "唤起默认邮箱发送清单";
    primaryBtn.dataset.mode = "mailto_only";
    emlBtn.hidden = true;
    mailtoBtn.hidden = true;
    return;
  }

  if (prefetchState === "loading") {
    statusEl.textContent = `正在后台预取 ${currentItems.length} 份文件 (${fmt(totalBytes)}) 并由 AI 润色双语内容…`;
    primaryBtn.disabled = true;
    primaryBtn.textContent = "正在预备附件…";
    emlBtn.hidden = true;
    mailtoBtn.hidden = false;
    mailtoBtn.textContent = "默认邮箱 (纯文案)";
    return;
  }

  if (prefetchState === "error") {
    statusEl.classList.add("is-warn");
    statusEl.textContent = "附件预加载失败，您仍可直接使用默认邮箱客户端发送文案并在页面下载文件。";
    primaryBtn.disabled = false;
    primaryBtn.textContent = "打开默认邮箱并下载附件";
    primaryBtn.dataset.mode = "mailto_and_dl";
    emlBtn.hidden = true;
    mailtoBtn.hidden = true;
    return;
  }

  primaryBtn.disabled = false;
  if (canShareFiles) {
    statusEl.textContent = `已就绪 ${files.length} 份附件 (${fmt(totalBytes)}) · 点击下方主按钮将直接调起系统邮件并自动挂好附件。`;
    primaryBtn.textContent = `调起本机邮箱（自动带 ${files.length} 个附件）`;
    primaryBtn.dataset.mode = "native_share";
    emlBtn.hidden = false;
    mailtoBtn.hidden = false;
    mailtoBtn.textContent = "仅 mailto: 文本";
  } else {
    statusEl.textContent = `已就绪 ${prefetchedPayloads.length} 份附件 (${fmt(totalBytes)}) · 桌面浏览器可导出含真附件的 .eml 草稿，或唤起默认邮箱并下载文件。`;
    primaryBtn.textContent = "下载带附件邮件草稿 (.eml)";
    primaryBtn.dataset.mode = "eml";
    emlBtn.hidden = true;
    mailtoBtn.hidden = false;
    mailtoBtn.textContent = "默认邮箱 + 下载附件";
  }
}

function renderChips(items) {
  const chips = $("email-chips");
  if (!chips) return;
  chips.replaceChildren();
  for (const item of items) {
    const chip = document.createElement("span");
    chip.className = "email-chip";
    const nameEl = document.createElement("span");
    nameEl.className = "email-chip-name";
    nameEl.textContent = item.name;
    nameEl.title = item.name;
    const sizeEl = document.createElement("span");
    sizeEl.className = "email-chip-size";
    sizeEl.textContent = fmt(item.bytes || 0);
    chip.append(nameEl, sizeEl);
    chips.appendChild(chip);
  }
}

async function runDraftAndPrefetch({ forceDraft = false } = {}) {
  if (activeAbort) {
    try {
      activeAbort.abort();
    } catch (_) {}
  }
  const ctrl = new AbortController();
  activeAbort = ctrl;

  const subjectEl = $("email-subject");
  const contentEl = $("email-content");
  const regenBtn = $("email-regenerate");
  if (regenBtn) regenBtn.disabled = true;
  setSourceBadge("loading");

  const totalBytes = currentItems.reduce((acc, it) => acc + Number(it.bytes || 0), 0);
  const overLimit = totalBytes > EMAIL_ATTACH_LIMIT_BYTES;

  if (forceDraft || !prefetchedPayloads.length) {
    if (overLimit) {
      prefetchState = "over_limit";
      prefetchedPayloads = [];
    } else if (!prefetchedPayloads.length) {
      prefetchState = "loading";
    }
  }
  updateActionButtons();

  const draftPromise = fetchEmailDraft(currentItems, appState.activeSpace)
    .then((res) => {
      if (ctrl.signal.aborted) return;
      if (res && res.expired) {
        closeEmailComposer();
        if (typeof lastExpiredCb === "function") lastExpiredCb("口令会话已过期，请重新输入口令");
        return;
      }
      if (res) {
        if (subjectEl && (forceDraft || !userEditedSubject)) {
          subjectEl.value = res.subject || "";
        }
        if (contentEl && (forceDraft || !userEditedBody)) {
          contentEl.value = res.body || "";
        }
        setSourceBadge(res.source || "fallback");
      }
    })
    .catch(() => {
      if (!ctrl.signal.aborted) setSourceBadge("fallback");
    });

  const prefetchPromise =
    overLimit || prefetchedPayloads.length === currentItems.length
      ? Promise.resolve()
      : Promise.all(currentItems.map((it) => fetchAttachmentPayload(it, ctrl.signal)))
          .then((payloads) => {
            if (ctrl.signal.aborted) return;
            prefetchedPayloads = payloads;
            prefetchState = "ready";
            updateActionButtons();
          })
          .catch((err) => {
            if (ctrl.signal.aborted) return;
            if (err && err.message === "EXPIRED") {
              closeEmailComposer();
              if (typeof lastExpiredCb === "function") lastExpiredCb("口令会话已过期，请重新输入口令");
              return;
            }
            prefetchState = "error";
            updateActionButtons();
          });

  await Promise.allSettled([draftPromise, prefetchPromise]);
  if (!ctrl.signal.aborted && regenBtn) regenBtn.disabled = false;
}

export function isEmailComposerOpen() {
  return modalOpen;
}

export function closeEmailComposer() {
  const modal = $("email-modal");
  if (activeAbort) {
    try {
      activeAbort.abort();
    } catch (_) {}
    activeAbort = null;
  }
  modalOpen = false;
  currentItems = [];
  prefetchedPayloads = [];
  prefetchState = "idle";
  if (modal) modal.hidden = true;
}

export function openEmailComposer(items, { onSessionExpired } = {}) {
  if (!items || !items.length) return;
  if (items.length > 12) {
    showToast("单封邮件最多选择 12 份文件");
    return;
  }
  wireEmailModal();
  lastExpiredCb = onSessionExpired || appState.onSessionExpired;
  currentItems = items.slice();
  prefetchedPayloads = [];
  userEditedSubject = false;
  userEditedBody = false;

  const modal = $("email-modal");
  const subjectEl = $("email-subject");
  const contentEl = $("email-content");
  if (subjectEl) subjectEl.value = "";
  if (contentEl) contentEl.value = "";

  renderChips(currentItems);
  modalOpen = true;
  if (modal) modal.hidden = false;

  emitTrack("email_open", {
    count: currentItems.length,
    total_bytes: currentItems.reduce((a, b) => a + Number(b.bytes || 0), 0),
  });
  runDraftAndPrefetch({ forceDraft: true });
}

export function wireEmailModal() {
  if (wired) return;
  wired = true;

  const modal = $("email-modal");
  const closeBtn = $("email-close");
  const subjectEl = $("email-subject");
  const contentEl = $("email-content");
  const toEl = $("email-to");
  const regenBtn = $("email-regenerate");
  const copyBtn = $("email-copy-btn");
  const mailtoBtn = $("email-mailto-btn");
  const emlBtn = $("email-eml-btn");
  const primaryBtn = $("email-primary-btn");

  if (subjectEl) subjectEl.addEventListener("input", () => (userEditedSubject = true));
  if (contentEl) contentEl.addEventListener("input", () => (userEditedBody = true));
  if (closeBtn) closeBtn.addEventListener("click", closeEmailComposer);
  if (modal) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeEmailComposer();
    });
  }
  document.addEventListener("keydown", (e) => {
    if (modalOpen && e.key === "Escape") {
      e.preventDefault();
      closeEmailComposer();
    }
  });

  if (regenBtn) {
    regenBtn.addEventListener("click", () => {
      userEditedSubject = false;
      userEditedBody = false;
      runDraftAndPrefetch({ forceDraft: true });
    });
  }

  if (copyBtn) {
    copyBtn.addEventListener("click", async () => {
      try {
        await copyEmailCopy({
          subject: subjectEl ? subjectEl.value : "",
          body: contentEl ? contentEl.value : "",
        });
        showToast("已复制邮件标题与双语正文", "ok");
      } catch (_) {
        showToast("复制失败，请手动全选复制");
      }
    });
  }

  const readForm = () => ({
    to: toEl ? toEl.value : "",
    subject: subjectEl ? subjectEl.value : "",
    body: contentEl ? contentEl.value : "",
  });

  if (emlBtn) {
    emlBtn.addEventListener("click", () => {
      if (!prefetchedPayloads.length) return;
      downloadEmlDraft({ ...readForm(), payloads: prefetchedPayloads });
      emitTrack("email_dispatch", { mode: "eml_secondary", count: prefetchedPayloads.length });
      showToast("已导出含真实附件的 .eml 邮件草稿", "ok");
    });
  }

  if (mailtoBtn) {
    mailtoBtn.addEventListener("click", () => {
      const form = readForm();
      triggerMailto(form);
      if (primaryBtn && primaryBtn.dataset.mode === "eml" && currentItems.length) {
        triggerBatchDownloads(currentItems);
      }
      emitTrack("email_dispatch", { mode: "mailto_secondary", count: currentItems.length });
    });
  }

  if (primaryBtn) {
    primaryBtn.addEventListener("click", async () => {
      const mode = primaryBtn.dataset.mode;
      const form = readForm();
      if (mode === "native_share") {
        try {
          const files = prefetchedPayloads.map((p) => p.file).filter(Boolean);
          await shareNativeEmail({ ...form, files });
          emitTrack("email_dispatch", { mode: "native_share", count: files.length });
        } catch (err) {
          if (err && err.name === "AbortError") return;
          downloadEmlDraft({ ...form, payloads: prefetchedPayloads });
          emitTrack("email_dispatch", { mode: "eml_fallback", count: prefetchedPayloads.length });
          showToast("当前浏览器不支持直接分享文件，已为您改导出 .eml 草稿", "info");
        }
      } else if (mode === "eml") {
        downloadEmlDraft({ ...form, payloads: prefetchedPayloads });
        emitTrack("email_dispatch", { mode: "eml", count: prefetchedPayloads.length });
        showToast("已导出 .eml 邮件草稿，双击即可用桌面邮件客户端打开发送", "ok");
      } else if (mode === "mailto_and_dl") {
        triggerMailto(form);
        triggerBatchDownloads(currentItems);
        emitTrack("email_dispatch", { mode: "mailto_and_dl", count: currentItems.length });
      } else {
        triggerMailto(form);
        emitTrack("email_dispatch", { mode: "mailto_only", count: currentItems.length });
      }
    });
  }
}
