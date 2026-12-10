import { $, classifyFile, fmt, fmtEta, svgIcon } from "../lib/format.mjs";
import {
  acquireWake,
  getThumbUrl,
  getUppyState,
  releaseWake,
  resetUploadSpeedState,
  updateBatchSpeedSample,
} from "../services/uploader.mjs";

const renderedRowCache = new Map();
let renderedOrderSig = "";

function formatFileProgressText(f) {
  const { uploadSpeedState } = getUppyState();
  const size = f.size || 0;
  const rec = uploadSpeedState.files.get(f.id);
  const uploaded = rec ? rec.bytesUploaded : Number((f.progress && f.progress.bytesUploaded) || 0);
  const pct =
    f.progress && typeof f.progress.percentage === "number"
      ? Math.round(f.progress.percentage)
      : size > 0
      ? Math.min(100, Math.round((uploaded / size) * 100))
      : 0;
  const parts = [uploaded > 0 && size > 0 ? `${fmt(Math.min(uploaded, size))} / ${fmt(size)}` : fmt(size), `${pct}%`];
  const bps = rec ? rec.emaBps : 0;
  if (bps > 1024) {
    parts.push(`${fmt(Math.round(bps))}/s`);
    const etaStr = fmtEta(Math.max(0, size - uploaded) / bps);
    if (etaStr) parts.push(etaStr);
  }
  return { text: parts.join(" · "), pct };
}

function getFileStatusKey(f) {
  const isDone = !!(f.progress && f.progress.uploadComplete);
  const isErr = !!f.error;
  const isRunning = !!(f.progress && f.progress.uploadStarted && !isDone && !isErr);
  if (isDone) return "done";
  if (isErr) return "err";
  if (isRunning) return "run";
  return "wait";
}

export function renderQueue(uppy, onRefreshStats) {
  if (!uppy) return;
  const uppyState = getUppyState();
  const { fileUploadMeta, uploadSpeedState } = uppyState;
  const files = uppy.getFiles();
  const dropEmpty = $("drop-empty");
  const dropQueue = $("drop-queue");
  const queueTitle = $("queue-title");
  const queueMeta = $("queue-meta");
  const overallWrap = $("overall-bar-wrap");
  const overallBar = $("overall-bar");
  const fileList = $("file-list");
  const btnPrimary = $("btn-primary-upload");
  const btnClear = $("btn-clear");
  const btnAddMore = $("btn-add-more");
  const viewWs = $("view-ws");

  if (!files.length) {
    if (viewWs) viewWs.classList.remove("has-upload-queue");
    dropQueue.hidden = true;
    dropEmpty.hidden = false;
    overallWrap.hidden = true;
    overallBar.style.width = "0%";
    overallBar.classList.remove("is-done", "is-active");
    renderedRowCache.clear();
    renderedOrderSig = "";
    fileList.replaceChildren();
    return;
  }

  if (viewWs) viewWs.classList.add("has-upload-queue");
  dropEmpty.hidden = true;
  dropQueue.hidden = false;

  const totalBytes = files.reduce((acc, f) => acc + (f.size || 0), 0);
  const uploadedBytes = files.reduce((acc, f) => {
    if (f.error) return acc;
    if (f.progress && f.progress.uploadComplete) return acc + (f.size || 0);
    const rec = uploadSpeedState.files.get(f.id);
    if (rec) return acc + Math.min(f.size || 0, rec.bytesUploaded);
    return acc + Number((f.progress && f.progress.bytesUploaded) || 0);
  }, 0);
  const state = uppy.getState();
  const totalPct =
    totalBytes > 0
      ? Math.min(100, Math.round((uploadedBytes / totalBytes) * 100))
      : Math.round(state.totalProgress || 0);
  const inProgress =
    uppyState.batchUploading ||
    files.some((f) => f.progress && f.progress.uploadStarted && !f.progress.uploadComplete && !f.error);
  const completedCount = files.filter((f) => f.progress && f.progress.uploadComplete).length;
  const failedCount = files.filter((f) => !!f.error).length;
  const pendingCount = files.filter((f) => (!f.progress || !f.progress.uploadComplete) && !f.error).length;
  const allComplete = completedCount === files.length;

  btnAddMore.hidden = inProgress;
  btnClear.hidden = inProgress;

  if (inProgress) {
    updateBatchSpeedSample(uploadedBytes);
    queueTitle.textContent = `正在上传 ${completedCount}/${files.length}`;
    const metaParts = [`${Math.max(1, totalPct)}%`, `${fmt(uploadedBytes)} / ${fmt(totalBytes)}`];
    if (uploadSpeedState.batchEmaBps > 1024) {
      metaParts.push(`${fmt(Math.round(uploadSpeedState.batchEmaBps))}/s`);
      const etaStr = fmtEta(Math.max(0, totalBytes - uploadedBytes) / uploadSpeedState.batchEmaBps);
      if (etaStr) metaParts.push(etaStr);
    }
    queueMeta.textContent = metaParts.join(" · ");
    overallWrap.hidden = false;
    overallBar.classList.remove("is-done");
    overallBar.classList.add("is-active");
    overallBar.style.width = `${Math.max(3, totalPct)}%`;
    btnPrimary.textContent = "取消上传";
    btnPrimary.className = "primary-upload-btn is-secondary";
    btnPrimary.dataset.mode = "cancel";
  } else if (allComplete) {
    queueTitle.textContent = `已完成 ${files.length} 个文件`;
    queueMeta.textContent = `${fmt(totalBytes)} · 已存入服务器`;
    overallWrap.hidden = false;
    overallBar.classList.remove("is-active");
    overallBar.classList.add("is-done");
    overallBar.style.width = "100%";
    btnPrimary.textContent = "上传完成 · 继续上传新文件";
    btnPrimary.className = "primary-upload-btn is-done";
    btnPrimary.dataset.mode = "reset";
  } else if (failedCount > 0 && pendingCount === 0) {
    queueTitle.textContent = `${failedCount} 个文件上传失败`;
    queueMeta.textContent = `成功 ${completedCount} / 共 ${files.length}`;
    overallWrap.hidden = true;
    overallBar.classList.remove("is-active", "is-done");
    btnPrimary.textContent = `重试失败文件 (${failedCount})`;
    btnPrimary.className = "primary-upload-btn";
    btnPrimary.dataset.mode = "retry";
  } else {
    queueTitle.textContent = `待上传 ${pendingCount} 个文件`;
    queueMeta.textContent = fmt(totalBytes);
    overallWrap.hidden = completedCount === 0;
    overallBar.classList.remove("is-active", "is-done");
    overallBar.style.width = `${totalPct}%`;
    btnPrimary.textContent = `开始上传 (${pendingCount} 个文件)`;
    btnPrimary.className = "primary-upload-btn";
    btnPrimary.dataset.mode = "upload";
  }

  const nextOrderSig = files.map((f) => `${f.id}:${getFileStatusKey(f)}`).join("|");
  if (nextOrderSig === renderedOrderSig) {
    for (const f of files) {
      const cached = renderedRowCache.get(f.id);
      if (cached && cached.statusKey === "run") {
        const { text, pct } = formatFileProgressText(f);
        if (cached.txtEl) cached.txtEl.textContent = text;
        if (cached.fillEl) cached.fillEl.style.width = `${Math.max(4, pct)}%`;
      }
    }
    return;
  }

  renderedOrderSig = nextOrderSig;
  renderedRowCache.clear();
  const frag = document.createDocumentFragment();
  for (const f of files) {
    const li = document.createElement("li");
    li.className = "file-row";
    const kind = classifyFile(f);
    const thumb = document.createElement("div");
    thumb.className = `file-thumb${kind.cls ? " " + kind.cls : ""}`;
    const imgUrl = kind.isImg ? getThumbUrl(f) : null;
    if (imgUrl) {
      const img = document.createElement("img");
      img.src = imgUrl;
      img.alt = "";
      thumb.appendChild(img);
    } else {
      thumb.textContent = kind.label;
    }

    const main = document.createElement("div");
    main.className = "file-main";
    const nameEl = document.createElement("span");
    nameEl.className = "file-name";
    nameEl.textContent = f.name;
    main.appendChild(nameEl);

    const sub = document.createElement("div");
    const statusKey = getFileStatusKey(f);
    let txtEl = null;
    let fillEl = null;

    if (statusKey === "done") {
      sub.className = "file-sub is-ok";
      const meta = fileUploadMeta.get(f.id);
      const durS = meta && meta.durMs ? ` · ${(meta.durMs / 1000).toFixed(1)}s` : "";
      sub.textContent = `${fmt(f.size || 0)} · 已送达${durS}`;
    } else if (statusKey === "err") {
      sub.className = "file-sub is-err";
      sub.textContent = `${fmt(f.size || 0)} · 传输中断，可点击右侧重试`;
    } else if (statusKey === "run") {
      sub.className = "file-sub";
      const { text, pct } = formatFileProgressText(f);
      txtEl = document.createElement("span");
      txtEl.textContent = text;
      const trackBar = document.createElement("span");
      trackBar.className = "mini-track";
      fillEl = document.createElement("span");
      fillEl.className = "mini-fill";
      fillEl.style.width = `${Math.max(4, pct)}%`;
      trackBar.appendChild(fillEl);
      sub.append(txtEl, trackBar);
    } else {
      sub.className = "file-sub";
      sub.textContent = `${fmt(f.size || 0)} · 等待上传`;
    }
    main.appendChild(sub);
    li.append(thumb, main);

    if (statusKey === "done") {
      const okBadge = document.createElement("span");
      okBadge.className = "file-badge-ok";
      okBadge.setAttribute("aria-label", "已上传");
      okBadge.appendChild(svgIcon("M16.2 5.8 8.2 13.8l-4-4", 14, 2.3));
      li.appendChild(okBadge);
    } else if (statusKey === "err") {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "file-act";
      retryBtn.title = "重试";
      retryBtn.setAttribute("aria-label", `重试 ${f.name}`);
      retryBtn.appendChild(svgIcon("M3.5 10a6.5 6.5 0 0 1 11.2-4.5M15 2.8v3.2h-3.2M16.5 10a6.5 6.5 0 0 1-11.2 4.5M5 17.2V14h3.2", 15, 1.9));
      retryBtn.addEventListener("click", () => {
        acquireWake();
        uploadSpeedState.files.delete(f.id);
        fileUploadMeta.delete(f.id);
        const p = uppy.retryUpload(f.id);
        renderQueue(uppy, onRefreshStats);
        if (p && typeof p.then === "function") {
          p.then((res) => {
            if (res && Array.isArray(res.successful) && res.successful.length > 0 && onRefreshStats) {
              setTimeout(() => onRefreshStats(), 800);
            }
          })
            .catch(() => {})
            .finally(() => {
              const stillRunning = uppy
                .getFiles()
                .some((item) => item.progress && item.progress.uploadStarted && !item.progress.uploadComplete && !item.error);
              if (!stillRunning) {
                uppyState.batchUploading = false;
                releaseWake();
              }
              renderQueue(uppy, onRefreshStats);
            });
        }
      });
      li.appendChild(retryBtn);
    }

    if (statusKey !== "run") {
      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "file-act";
      rmBtn.title = "移除";
      rmBtn.setAttribute("aria-label", `移除 ${f.name}`);
      rmBtn.appendChild(svgIcon("M5.5 5.5l9 9M14.5 5.5l-9 9", 14, 1.9));
      rmBtn.addEventListener("click", () => uppy.removeFile(f.id));
      li.appendChild(rmBtn);
    }

    renderedRowCache.set(f.id, { li, statusKey, txtEl, fillEl });
    frag.appendChild(li);
  }
  fileList.replaceChildren(frag);
}

let uploadZoneWired = false;

export function wireUploadZone(uppy, onRefreshStats) {
  if (uploadZoneWired || !uppy) return;
  uploadZoneWired = true;

  const picker = $("file-picker");
  const dropEmpty = $("drop-empty");
  const btnAddMore = $("btn-add-more");
  const btnClear = $("btn-clear");
  const btnPrimary = $("btn-primary-upload");
  const dragVeil = $("drag-veil");
  const viewWs = $("view-ws");

  const openPicker = () => {
    window.dispatchEvent(
      new CustomEvent("telemetry:track", {
        detail: { event: "picker_open", detail: { queue_count: uppy.getFiles().length } },
      })
    );
    picker.click();
  };

  dropEmpty.addEventListener("click", openPicker);
  dropEmpty.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      openPicker();
    }
  });
  btnAddMore.addEventListener("click", openPicker);
  const mobileFab = $("mobile-upload-fab");
  if (mobileFab) mobileFab.addEventListener("click", openPicker);

  picker.addEventListener("change", () => {
    if (picker.files && picker.files.length) {
      const descriptors = Array.from(picker.files).map((rawFile) => ({
        name: rawFile.name,
        type: rawFile.type || "application/octet-stream",
        data: rawFile,
        source: "Local",
        isRemote: false,
      }));
      try {
        uppy.addFiles(descriptors);
      } catch (_) {}
      picker.value = "";
    }
  });

  picker.addEventListener("cancel", () => {
    window.dispatchEvent(
      new CustomEvent("telemetry:track", {
        detail: { event: "picker_cancel", detail: { queue_count: uppy.getFiles().length } },
      })
    );
  });

  const uppyState = getUppyState();
  btnClear.addEventListener("click", () => {
    uppyState.batchUploading = false;
    uppy.cancelAll();
    for (const k of Array.from(uppyState.thumbUrls.keys())) {
      try {
        URL.revokeObjectURL(uppyState.thumbUrls.get(k));
      } catch (_) {}
      uppyState.thumbUrls.delete(k);
    }
    uppyState.fileUploadMeta.clear();
    resetUploadSpeedState();
    uppy.clear();
    renderQueue(uppy, onRefreshStats);
  });

  btnPrimary.addEventListener("click", () => {
    const mode = btnPrimary.dataset.mode;
    if (mode === "cancel") {
      uppyState.batchUploading = false;
      uppy.cancelAll();
    } else if (mode === "retry" || mode !== "reset") {
      if (uppyState.batchUploading) return;
      uppyState.batchUploading = true;
      renderQueue(uppy, onRefreshStats);
      const runner = mode === "retry" ? uppy.retryAll() : uppy.upload();
      runner.catch(() => {}).finally(() => {
        const stillRunning = uppy
          .getFiles()
          .some((f) => f.progress && f.progress.uploadStarted && !f.progress.uploadComplete && !f.error);
        if (!stillRunning) {
          uppyState.batchUploading = false;
          releaseWake();
        }
        renderQueue(uppy, onRefreshStats);
      });
    } else {
      uppyState.batchUploading = false;
      for (const k of Array.from(uppyState.thumbUrls.keys())) {
        try {
          URL.revokeObjectURL(uppyState.thumbUrls.get(k));
        } catch (_) {}
        uppyState.thumbUrls.delete(k);
      }
      uppyState.fileUploadMeta.clear();
      resetUploadSpeedState();
      uppy.clear();
      renderQueue(uppy, onRefreshStats);
      openPicker();
    }
  });

  let dragDepth = 0;
  const resetDragVeil = () => {
    dragDepth = 0;
    dragVeil.hidden = true;
  };
  const canAcceptDrop = () => {
    if (viewWs.hidden) return false;
    const pdfModal = $("pdf-modal");
    const mediaModal = $("media-modal");
    if ((pdfModal && !pdfModal.hidden) || (mediaModal && !mediaModal.hidden)) return false;
    return true;
  };

  window.addEventListener("dragenter", (e) => {
    if (!canAcceptDrop()) return;
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      e.preventDefault();
      dragDepth += 1;
      dragVeil.hidden = false;
    }
  });
  window.addEventListener("dragover", (e) => {
    if (!canAcceptDrop()) return;
    if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }
  });
  window.addEventListener("dragleave", () => {
    if (viewWs.hidden) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) dragVeil.hidden = true;
  });
  window.addEventListener("drop", (e) => {
    if (!canAcceptDrop()) {
      resetDragVeil();
      return;
    }
    e.preventDefault();
    resetDragVeil();
    if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
      const descriptors = Array.from(e.dataTransfer.files).map((rawFile) => ({
        name: rawFile.name,
        type: rawFile.type || "application/octet-stream",
        data: rawFile,
        source: "Local",
        isRemote: false,
      }));
      try {
        uppy.addFiles(descriptors);
      } catch (_) {}
    }
  });
  window.addEventListener("dragend", resetDragVeil);
  window.addEventListener("blur", resetDragVeil);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !dragVeil.hidden) resetDragVeil();
  });
  dragVeil.addEventListener("click", resetDragVeil);
}
