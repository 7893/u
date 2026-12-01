import { $, EMAIL_ATTACH_LIMIT_BYTES, fmt, showToast } from "../lib/format.mjs";
import { appState, getSelectedItems, selectionKey } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { deleteAdminInboxFile } from "../services/api.mjs";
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
  const inboxItems = items.filter((it) => it.kind === "inbox");

  bar.classList.toggle("is-idle", !hasItems);
  if (btnClear) btnClear.disabled = !hasItems;
  if (btnDownload) btnDownload.disabled = !hasItems;
  if (btnEmail) btnEmail.disabled = !hasItems;
  if (btnDelete) {
    btnDelete.hidden = !isAdmin;
    btnDelete.disabled = !isAdmin || inboxItems.length === 0;
    btnDelete.title =
      inboxItems.length > 0
        ? `从服务器删除所选 ${inboxItems.length} 个已收上传文件`
        : "勾选“已收文件”后可批量删除（交付档案库为只读发布）";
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

export function wireSelectionBar({ onOpenComposer, onRefreshStats } = {}) {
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
      const inboxItems = items.filter((it) => it.kind === "inbox");
      if (!inboxItems.length) {
        showToast("仅支持批量删除“已收文件”，交付档案库为只读发布", "info");
        return;
      }
      const skipCount = items.length - inboxItems.length;
      const msg =
        skipCount > 0
          ? `确认从服务器永久删除所选的 ${inboxItems.length} 个已收文件？（另有 ${skipCount} 个交付归档文件不受影响）`
          : `确认从服务器永久删除所选的 ${inboxItems.length} 个已收文件？`;
      if (!window.confirm(msg)) return;

      btnDelete.disabled = true;
      let okCount = 0;
      let failCount = 0;
      const deleted = [];
      for (const it of inboxItems) {
        try {
          await deleteAdminInboxFile(appState.activeSpace, it.path);
          okCount += 1;
          deleted.push(it);
        } catch (_) {
          failCount += 1;
        }
      }
      if (deleted.length) {
        setItemsSelected(deleted, false);
      }
      emitTrack("batch_delete_inbox", { deleted: okCount, failed: failCount });
      if (typeof onRefreshStats === "function") await onRefreshStats();
      renderSelectionBar();
      if (failCount === 0) {
        showToast(`已从服务器删除 ${okCount} 个已收文件`, "ok");
      } else {
        showToast(`已删除 ${okCount} 个，${failCount} 个删除失败`);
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
