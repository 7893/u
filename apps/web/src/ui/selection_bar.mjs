import { $, EMAIL_ATTACH_LIMIT_BYTES, fmt, showToast } from "../lib/format.mjs";
import { appState, getSelectedItems, selectionKey } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { triggerBatchDownloads } from "../services/email_dispatch.mjs";

let selectionWired = false;
const syncListeners = new Set();

export function onSelectionChange(fn) {
  syncListeners.add(fn);
}

function notifySelectionChanged() {
  renderSelectionBar();
  for (const fn of syncListeners) {
    try {
      fn();
    } catch (_) {}
  }
}

export function isItemSelected(item) {
  return appState.selectedFiles.has(selectionKey(item));
}

export function toggleFileSelection(item) {
  const key = selectionKey(item);
  if (appState.selectedFiles.has(key)) {
    appState.selectedFiles.delete(key);
  } else {
    appState.selectedFiles.set(key, item);
  }
  notifySelectionChanged();
}

export function setItemsSelected(items, select) {
  for (const item of items) {
    const key = selectionKey(item);
    if (select) appState.selectedFiles.set(key, item);
    else appState.selectedFiles.delete(key);
  }
  notifySelectionChanged();
}

export function clearSelection() {
  if (!appState.selectedFiles.size) return;
  appState.selectedFiles.clear();
  notifySelectionChanged();
}

export function renderSelectionBar() {
  const bar = $("selection-bar");
  const countEl = $("selection-count");
  const bytesEl = $("selection-bytes");
  const btnClear = $("selection-clear");
  const btnDownload = $("selection-download");
  const btnEmail = $("selection-email");
  if (!bar || !countEl || !bytesEl) return;

  bar.hidden = false;
  const items = getSelectedItems();
  const hasItems = items.length > 0;
  bar.classList.toggle("is-idle", !hasItems);
  if (btnClear) btnClear.disabled = !hasItems;
  if (btnDownload) btnDownload.disabled = !hasItems;
  if (btnEmail) btnEmail.disabled = !hasItems;

  if (!hasItems) {
    countEl.textContent = "未选文件";
    bytesEl.textContent = "勾选可批量处理";
    bytesEl.classList.remove("is-over");
    return;
  }

  let totalBytes = 0;
  for (const it of items) {
    totalBytes += Number(it.bytes || 0);
  }
  const over = totalBytes > EMAIL_ATTACH_LIMIT_BYTES;

  countEl.textContent = `已选 ${items.length} 份文件`;
  bytesEl.textContent = over
    ? `${fmt(totalBytes)} · 超 25 MB 将仅发清单`
    : `${fmt(totalBytes)} / 25 MB`;
  bytesEl.classList.toggle("is-over", over);
}

export function wireSelectionBar({ onOpenComposer, onRefreshStats } = {}) {
  if (selectionWired) return;
  selectionWired = true;

  const btnClear = $("selection-clear");
  const btnDownload = $("selection-download");
  const btnEmail = $("selection-email");
  if (btnClear) {
    btnClear.addEventListener("click", () => clearSelection());
  }
  if (btnDownload) {
    btnDownload.addEventListener("click", () => {
      const items = getSelectedItems();
      if (!items.length) return;
      triggerBatchDownloads(items);
      emitTrack("batch_download", { count: items.length });
      showToast(`已开始下载 ${items.length} 份所选文件`, "ok");
      if (typeof onRefreshStats === "function") setTimeout(onRefreshStats, 1500);
    });
  }
  if (btnEmail) {
    btnEmail.addEventListener("click", () => {
      const items = getSelectedItems();
      if (items.length && typeof onOpenComposer === "function") {
        onOpenComposer(items);
      }
    });
  }
}
