import Uppy from "@uppy/core";
import XHRUpload from "@uppy/xhr-upload";
import zh_CN from "@uppy/locales/lib/zh_CN.js";

import { MAX_FILE_BYTES, showToast, truncateUtf8Filename } from "../lib/format.mjs";
import { appState, spaceQuerySuffix } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";

const fileUploadMeta = new Map();
const thumbUrls = new Map();
const uploadSpeedState = {
  batchEmaBps: 0,
  batchLastBytes: 0,
  batchLastPerf: 0,
  files: new Map(),
};

let uppyInstance = null;
let batchUploading = false;
let wakeSentinel = null;

export function getUppyState() {
  return {
    uppyInstance,
    get batchUploading() {
      return batchUploading;
    },
    set batchUploading(v) {
      batchUploading = !!v;
    },
    fileUploadMeta,
    thumbUrls,
    uploadSpeedState,
  };
}

export function getThumbUrl(file) {
  if (thumbUrls.has(file.id)) return thumbUrls.get(file.id);
  if (file.data && file.size && file.size <= 15 * 1048576) {
    try {
      const u = URL.createObjectURL(file.data);
      thumbUrls.set(file.id, u);
      return u;
    } catch (_) {}
  }
  return null;
}

export function revokeThumb(fileId) {
  const u = thumbUrls.get(fileId);
  if (u) {
    try {
      URL.revokeObjectURL(u);
    } catch (_) {}
    thumbUrls.delete(fileId);
  }
}

export function resetUploadSpeedState() {
  uploadSpeedState.batchEmaBps = 0;
  uploadSpeedState.batchLastBytes = 0;
  uploadSpeedState.batchLastPerf = 0;
  uploadSpeedState.files.clear();
}

export function recordFileUploadProgress(file, progress) {
  if (!file || !progress) return;
  const now = performance.now();
  const uploaded = Number(progress.bytesUploaded || 0);
  const total = Number(progress.bytesTotal || file.size || 0);
  let rec = uploadSpeedState.files.get(file.id);
  if (!rec) {
    rec = { emaBps: 0, lastBytes: uploaded, lastPerf: now, bytesUploaded: uploaded, bytesTotal: total };
    uploadSpeedState.files.set(file.id, rec);
    return;
  }
  if (uploaded < rec.lastBytes) {
    rec.lastBytes = uploaded;
    rec.lastPerf = now;
    rec.emaBps = 0;
  } else {
    const dt = (now - rec.lastPerf) / 1000;
    const dBytes = uploaded - rec.lastBytes;
    if (dt >= 0.18 && dBytes >= 0) {
      const inst = dBytes / dt;
      rec.emaBps = rec.emaBps > 0 ? rec.emaBps * 0.65 + inst * 0.35 : inst;
      rec.lastBytes = uploaded;
      rec.lastPerf = now;
    }
  }
  rec.bytesUploaded = uploaded;
  rec.bytesTotal = total;
}

export function updateBatchSpeedSample(totalUploadedBytes) {
  const now = performance.now();
  if (!uploadSpeedState.batchLastPerf || totalUploadedBytes < uploadSpeedState.batchLastBytes) {
    uploadSpeedState.batchLastPerf = now;
    uploadSpeedState.batchLastBytes = totalUploadedBytes;
    return;
  }
  const dt = (now - uploadSpeedState.batchLastPerf) / 1000;
  const dBytes = totalUploadedBytes - uploadSpeedState.batchLastBytes;
  if (dt >= 0.2 && dBytes >= 0) {
    const inst = dBytes / dt;
    uploadSpeedState.batchEmaBps =
      uploadSpeedState.batchEmaBps > 0 ? uploadSpeedState.batchEmaBps * 0.65 + inst * 0.35 : inst;
    uploadSpeedState.batchLastBytes = totalUploadedBytes;
    uploadSpeedState.batchLastPerf = now;
  }
}

export async function acquireWake() {
  if (wakeSentinel) return;
  try {
    if (navigator.wakeLock) {
      const s = await navigator.wakeLock.request("screen");
      wakeSentinel = s;
      if (s && s.addEventListener) {
        s.addEventListener("release", () => {
          if (wakeSentinel === s) wakeSentinel = null;
        });
      }
    }
  } catch (_) {}
}

export function releaseWake() {
  if (wakeSentinel) {
    const s = wakeSentinel;
    wakeSentinel = null;
    try {
      s.release();
    } catch (_) {}
  }
}

function buildUploadEndpoint(file) {
  const raw = (file && file.name) || "file.bin";
  const safe = raw.replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+/, "") || "file.bin";
  const trimmed = truncateUtf8Filename(safe, 200);
  if (file && file.id) {
    fileUploadMeta.set(file.id, { savedName: trimmed, startPerf: performance.now() });
  }
  return `/u/put/${encodeURIComponent(trimmed)}${spaceQuerySuffix()}`;
}

export function addNativeFilesToUppy(fileListLike) {
  if (!uppyInstance || !fileListLike || !fileListLike.length) return;
  const descriptors = Array.from(fileListLike).map((rawFile) => ({
    name: rawFile.name,
    type: rawFile.type || "application/octet-stream",
    data: rawFile,
    source: "Local",
    isRemote: false,
  }));
  try {
    uppyInstance.addFiles(descriptors);
  } catch (_) {}
}

export function clearUppyQueueOnLock(renderQueueFn) {
  if (!uppyInstance) return;
  const hasActive = uppyInstance
    .getFiles()
    .some((f) => f.progress && f.progress.uploadStarted && !f.progress.uploadComplete && !f.error);
  batchUploading = false;
  if (hasActive) uppyInstance.cancelAll();
  for (const k of Array.from(thumbUrls.keys())) revokeThumb(k);
  fileUploadMeta.clear();
  resetUploadSpeedState();
  releaseWake();
  uppyInstance.clear();
  renderQueueFn(uppyInstance);
}

export function initUploader({ renderQueue, onRefreshStats }) {
  if (uppyInstance) return uppyInstance;

  const uppy = new Uppy({
    locale: zh_CN,
    autoProceed: false,
    restrictions: { maxFileSize: MAX_FILE_BYTES },
  });

  uppy.use(XHRUpload, {
    endpoint: (file) => buildUploadEndpoint(Array.isArray(file) ? file[0] : file),
    method: "PUT",
    formData: false,
    bundle: false,
    limit: 3,
    timeout: 180 * 1000,
    withCredentials: true,
    shouldRetry: (xhr) => xhr.status === 0 || xhr.status === 429 || xhr.status >= 502,
    getResponseData: (xhr) => {
      try {
        return JSON.parse(xhr.responseText || "{}");
      } catch (_) {
        return {};
      }
    },
  });

  let pendingAdded = [];
  let addTimer = null;
  let batchStartPerf = 0;

  uppy.on("restriction-failed", (file, error) => {
    const fname = file && file.name ? `「${file.name}」` : "所选文件";
    if (file && file.size > MAX_FILE_BYTES) {
      showToast(`${fname} 超过单文件 1 GB 上限`);
    } else {
      showToast((error && error.message) || `${fname} 无法添加`);
    }
  });

  uppy.on("file-added", (file) => {
    renderQueue(uppy);
    pendingAdded.push({
      name: file.name,
      size: file.size || 0,
      type: file.type || null,
      last_modified:
        file.data && file.data.lastModified ? new Date(file.data.lastModified).toISOString() : null,
    });
    if (addTimer) clearTimeout(addTimer);
    addTimer = setTimeout(() => {
      const batch = pendingAdded.splice(0, pendingAdded.length);
      const all = uppy.getFiles();
      emitTrack("files_added", {
        added_count: batch.length,
        queue_count: all.length,
        queue_bytes: all.reduce((s, f) => s + (f.size || 0), 0),
        files: batch.slice(0, 30),
        files_truncated: Math.max(0, batch.length - 30),
      });
    }, 80);
  });

  uppy.on("file-removed", (file) => {
    if (file && file.id) {
      revokeThumb(file.id);
      uploadSpeedState.files.delete(file.id);
      fileUploadMeta.delete(file.id);
    }
    renderQueue(uppy);
    emitTrack("file_removed", {
      name: file ? file.name : null,
      size: file ? file.size || 0 : 0,
      remaining_count: uppy.getFiles().length,
    });
  });

  uppy.on("cancel-all", () => {
    batchUploading = false;
    for (const k of Array.from(thumbUrls.keys())) revokeThumb(k);
    fileUploadMeta.clear();
    resetUploadSpeedState();
    releaseWake();
    renderQueue(uppy);
    emitTrack("upload_cancel", {});
  });

  uppy.on("upload", (_uploadId, startingFiles) => {
    const allFiles = uppy.getFiles();
    const startingIds = new Set(Array.isArray(startingFiles) ? startingFiles.map((f) => f.id) : []);
    const othersRunning = allFiles.some(
      (f) =>
        !startingIds.has(f.id) &&
        f.progress &&
        f.progress.uploadStarted &&
        !f.progress.uploadComplete &&
        !f.error
    );
    if (!othersRunning) {
      batchStartPerf = performance.now();
      resetUploadSpeedState();
    } else {
      for (const id of startingIds) uploadSpeedState.files.delete(id);
    }
    acquireWake();
    renderQueue(uppy);
    const fileItems = allFiles.map((f) => ({ name: f.name, size: f.size || 0, type: f.type || null }));
    emitTrack("upload_start", {
      batch_count: allFiles.length,
      total_bytes: allFiles.reduce((s, f) => s + (f.size || 0), 0),
      files: fileItems.slice(0, 30),
      files_truncated: Math.max(0, fileItems.length - 30),
    });
  });

  uppy.on("upload-start", () => renderQueue(uppy));
  uppy.on("upload-progress", (file, progress) => {
    recordFileUploadProgress(file, progress);
    renderQueue(uppy);
  });
  uppy.on("progress", () => renderQueue(uppy));

  uppy.on("upload-success", (file, response) => {
    if (file) {
      const meta = fileUploadMeta.get(file.id);
      const durMs = meta ? Math.max(1, Math.round(performance.now() - meta.startPerf)) : null;
      const savedName = response?.body?.stored_name || (meta ? meta.savedName : null);
      if (meta) {
        if (durMs) meta.durMs = durMs;
        if (savedName) meta.savedName = savedName;
      }
      uploadSpeedState.files.delete(file.id);
      renderQueue(uppy);
      const mbps =
        durMs && file.size
          ? Math.round(((file.size / 1048576) / (durMs / 1000)) * 100) / 100
          : null;
      emitTrack("file_uploaded", {
        name: file.name,
        saved_as: savedName,
        size: file.size || 0,
        type: file.type || null,
        duration_ms: durMs,
        speed_mb_s: mbps,
      });
    } else {
      renderQueue(uppy);
    }
  });

  uppy.on("upload-error", (file, error, response) => {
    if (file && file.id) {
      uploadSpeedState.files.delete(file.id);
      fileUploadMeta.delete(file.id);
    }
    renderQueue(uppy);
    const status = (response && response.status) || (error && error.source && error.source.status) || 0;
    emitTrack("upload_error", {
      name: file ? file.name : null,
      size: file ? file.size || 0 : 0,
      status: status || undefined,
      error: error ? String(error.message || error) : "unknown",
    });
    if (status === 401 && typeof appState.onSessionExpired === "function") {
      showToast("口令会话已过期，请重新输入口令");
      appState.onSessionExpired("口令会话已过期，请重新输入口令");
    }
  });

  uppy.on("error", () => {
    batchUploading = false;
    releaseWake();
    renderQueue(uppy);
  });

  uppy.on("complete", (result) => {
    batchUploading = false;
    releaseWake();
    renderQueue(uppy);
    const ok = (result.successful || []).length;
    const fail = (result.failed || []).length;
    const okBytes = (result.successful || []).reduce((s, f) => s + (f.size || 0), 0);
    if (ok > 0 && typeof onRefreshStats === "function") {
      setTimeout(() => onRefreshStats(), 800);
    }
    emitTrack("upload_complete", {
      ok_count: ok,
      fail_count: fail,
      ok_bytes: okBytes,
      elapsed_ms: batchStartPerf ? Math.round(performance.now() - batchStartPerf) : null,
    });
  });

  uppyInstance = uppy;
  return uppy;
}
