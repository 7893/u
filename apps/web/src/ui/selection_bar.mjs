import { $, EMAIL_ATTACH_LIMIT_BYTES, fmt, showToast } from "../lib/format.mjs";
import { appState, getSelectedItems, selectionKey } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { deleteAdminBatch } from "../services/api.mjs";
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
  const btnDelete = $("selection-delete");
  const btnDownload = $("selection-download");
  const btnEmail = $("selection-email");
  if (!bar || !countEl || !bytesEl) return;

  bar.hidden = false;
  const items = getSelectedItems();
  const hasItems = items.length > 0;
  const isAdmin = appState.role === "admin";

  bar.classList.toggle("is-idle", !hasItems);
  if (btnClear) btnClear.disabled = !hasItems;
  if (btnDownload) btnDownload.disabled = !hasItems;
  if (btnEmail) btnEmail.disabled = !hasItems;
  if (btnDelete) {
    btnDelete.hidden = !isAdmin;
    btnDelete.disabled = !isAdmin || !hasItems;
    btnDelete.title = hasItems
      ? `从服务器永久删除所选 ${items.length} 个文件`
      : "勾选任意文件后可批量删除";
  }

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

export function wireSelectionBar({ onOpenComposer, onRefreshStats, onRefreshAll } = {}) {
  if (selectionWired) return;
  selectionWired = true;

  const btnClear = $("selection-clear");
  const btnDelete = $("selection-delete");
  const btnDownload = $("selection-download");
  const btnEmail = $("selection-email");
  if (btnClear) {
    btnClear.addEventListener("click", () => clearSelection());
  }
  if (btnDelete) {
    btnDelete.addEventListener("click", async () => {
      if (appState.role !== "admin") return;
      const items = getSelectedItems();
      if (!items.length) return;
      const msg = `确认从服务器永久删除所选的 ${items.length} 个文件？此操作不可撤销。`;
      if (!window.confirm(msg)) return;

      btnDelete.disabled = true;
      try {
        const res = await deleteAdminBatch(appState.activeSpace, items);
        const deleted = Number(res?.deleted || 0);
        const failed = Number(res?.failed || 0);
        setItemsSelected(items, false);
        emitTrack("batch_delete", { deleted, failed });
        if (typeof onRefreshAll === "function") {
          await onRefreshAll();
        } else if (typeof onRefreshStats === "function") {
          await onRefreshStats();
        }
        renderSelectionBar();
        if (failed === 0) {
          showToast(`已从服务器永久删除 ${deleted} 个文件`, "ok");
        } else {
          showToast(`已删除 ${deleted} 个，${failed} 个删除失败`);
        }
      } catch (_) {
        renderSelectionBar();
        showToast("批量删除失败，请检查权限或重试");
      }
    });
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
