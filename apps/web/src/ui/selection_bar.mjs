import { $, EMAIL_ATTACH_LIMIT_BYTES, fmt } from "../lib/format.mjs";
import { appState, getSelectedItems, selectionKey } from "../lib/state.mjs";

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
  if (!bar || !countEl || !bytesEl) return;

  const items = getSelectedItems();
  if (!items.length) {
    bar.hidden = true;
    return;
  }

  let totalBytes = 0;
  for (const it of items) {
    totalBytes += Number(it.bytes || 0);
  }
  const over = totalBytes > EMAIL_ATTACH_LIMIT_BYTES;

  bar.hidden = false;
  countEl.textContent = `已选 ${items.length} 份文件`;
  bytesEl.textContent = over
    ? `${fmt(totalBytes)} · 超过 25 MB 直挂上限，将发送清单`
    : `${fmt(totalBytes)} / 25 MB`;
  bytesEl.classList.toggle("is-over", over);
}

export function wireSelectionBar({ onOpenComposer }) {
  if (selectionWired) return;
  selectionWired = true;

  const btnClear = $("selection-clear");
  const btnEmail = $("selection-email");
  if (btnClear) {
    btnClear.addEventListener("click", () => clearSelection());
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
