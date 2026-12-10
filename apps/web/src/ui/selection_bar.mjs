import { $, EMAIL_ATTACH_LIMIT_BYTES, fmt, makeInlineSvg, showToast } from "../lib/format.mjs";
import { appState, selectionKey } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { deleteAdminBatch } from "../services/api.mjs";
import { triggerBatchDownloads } from "../services/email_dispatch.mjs";
import { isMobileViewport, setMobileSelectMode } from "./mobile_mode.mjs";

function createSelectionStore(getMap) {
  const listeners = new Set();

  function notify() {
    for (const fn of listeners) {
      try {
        fn();
      } catch (_) {}
    }
  }

  return {
    getItems() {
      return Array.from(getMap().values());
    },
    isSelected(item) {
      return getMap().has(selectionKey(item));
    },
    toggle(item) {
      const map = getMap();
      const key = selectionKey(item);
      if (map.has(key)) map.delete(key);
      else map.set(key, item);
      notify();
    },
    setMany(items, select) {
      const map = getMap();
      for (const item of items) {
        const key = selectionKey(item);
        if (select) map.set(key, item);
        else map.delete(key);
      }
      notify();
    },
    clear() {
      const map = getMap();
      if (!map.size) return;
      map.clear();
      notify();
    },
    onChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}

export const deliveryStore = createSelectionStore(() => appState.selectedFiles);
export const inboxStore = createSelectionStore(() => appState.selectedInboxFiles);

export const isItemSelected = deliveryStore.isSelected;
export const toggleFileSelection = deliveryStore.toggle;
export const setItemsSelected = deliveryStore.setMany;
export const clearSelection = deliveryStore.clear;
export const onSelectionChange = deliveryStore.onChange;

export const isInboxSelected = inboxStore.isSelected;
export const toggleInboxSelection = inboxStore.toggle;
export const setInboxItemsSelected = inboxStore.setMany;
export const clearInboxSelection = inboxStore.clear;
export const onInboxSelectionChange = inboxStore.onChange;

function syncWorkspaceSelectionClass() {
  const ws = $("view-ws");
  const totalSelected = deliveryStore.getItems().length + inboxStore.getItems().length;
  if (ws) ws.classList.toggle("has-selection", totalSelected > 0);
  if (totalSelected > 0 && isMobileViewport()) {
    setMobileSelectMode(true);
  }
}

function updateToolbarDom(dom, items, { idleCountText = "未选文件", idleBytesText = "勾选可批量处理" } = {}) {
  const { bar, countEl, bytesEl, btnClear, btnDelete, btnDownload, btnEmail } = dom;
  if (!bar || !countEl || !bytesEl) return;

  const hasItems = items.length > 0;
  const isAdmin = appState.role === "admin";

  bar.hidden = !hasItems;
  bar.classList.toggle("is-idle", !hasItems);
  if (btnClear) btnClear.disabled = !hasItems;
  if (btnDownload) btnDownload.disabled = !hasItems;
  if (btnEmail) btnEmail.disabled = !hasItems;
  if (btnDelete) {
    btnDelete.hidden = !isAdmin;
    btnDelete.disabled = !isAdmin || !hasItems;
    btnDelete.classList.remove("is-confirming");
    btnDelete.dataset.armed = "";
    btnDelete.textContent = "批量删除";
    btnDelete.title = hasItems
      ? `从服务器永久删除所选 ${items.length} 个文件`
      : "勾选文件后可批量删除";
  }

  if (!hasItems) {
    countEl.textContent = idleCountText;
    bytesEl.textContent = idleBytesText;
    bytesEl.classList.remove("is-over");
    return;
  }

  let totalBytes = 0;
  for (const it of items) {
    totalBytes += Number(it.bytes || 0);
  }
  const over = totalBytes > EMAIL_ATTACH_LIMIT_BYTES;

  countEl.textContent = `已选 ${items.length} 份`;
  bytesEl.textContent = over
    ? `${fmt(totalBytes)} · 超 25 MB 仅发清单`
    : `${fmt(totalBytes)} / 25 MB`;
  bytesEl.classList.toggle("is-over", over);
}

function wireToolbarDom(
  dom,
  store,
  { scope, onOpenComposer, onRefreshStats, onRefreshAll, idleCountText, idleBytesText } = {}
) {
  let deleteArmTimer = null;
  const disarmDelete = () => {
    if (deleteArmTimer) {
      clearTimeout(deleteArmTimer);
      deleteArmTimer = null;
    }
    if (dom.btnDelete) {
      dom.btnDelete.dataset.armed = "";
      dom.btnDelete.classList.remove("is-confirming");
      dom.btnDelete.textContent = "批量删除";
    }
  };

  const renderFn = () => {
    disarmDelete();
    updateToolbarDom(dom, store.getItems(), { idleCountText, idleBytesText });
    syncWorkspaceSelectionClass();
  };
  renderFn();
  const unsubscribe = store.onChange(renderFn);

  if (dom.btnClear) {
    dom.btnClear.addEventListener("click", () => {
      disarmDelete();
      store.clear();
      if (deliveryStore.getItems().length === 0 && inboxStore.getItems().length === 0) {
        setMobileSelectMode(false);
      }
    });
  }
  if (dom.btnDelete) {
    dom.btnDelete.addEventListener("click", async () => {
      if (appState.role !== "admin") return;
      const items = store.getItems();
      if (!items.length) return;
      if (dom.btnDelete.dataset.armed !== "1") {
        dom.btnDelete.dataset.armed = "1";
        dom.btnDelete.classList.add("is-confirming");
        dom.btnDelete.textContent = `确认删除 ${items.length} 份？`;
        if (deleteArmTimer) clearTimeout(deleteArmTimer);
        deleteArmTimer = setTimeout(disarmDelete, 4500);
        return;
      }

      disarmDelete();
      dom.btnDelete.disabled = true;
      try {
        const res = await deleteAdminBatch(appState.activeSpace, items);
        const deleted = Number(res?.deleted || 0);
        const failed = Number(res?.failed || 0);
        store.setMany(items, false);
        emitTrack("batch_delete", { scope, deleted, failed });
        if (typeof onRefreshAll === "function") {
          await onRefreshAll();
        } else if (typeof onRefreshStats === "function") {
          await onRefreshStats();
        }
        renderFn();
        if (failed === 0) {
          showToast(`已从服务器永久删除 ${deleted} 个文件`, "ok");
        } else {
          showToast(`已删除 ${deleted} 个，${failed} 个删除失败`);
        }
      } catch (_) {
        renderFn();
        showToast("批量删除失败，请检查权限或重试");
      }
    });
  }
  if (dom.btnDownload) {
    dom.btnDownload.addEventListener("click", () => {
      const items = store.getItems();
      if (!items.length) return;
      triggerBatchDownloads(items);
      emitTrack("batch_download", { scope, count: items.length });
      showToast(`已开始下载 ${items.length} 份所选文件`, "ok");
      if (typeof onRefreshStats === "function") setTimeout(onRefreshStats, 1500);
    });
  }
  if (dom.btnEmail) {
    dom.btnEmail.addEventListener("click", () => {
      const items = store.getItems();
      if (items.length && typeof onOpenComposer === "function") {
        onOpenComposer(items);
      }
    });
  }
  return unsubscribe;
}

let deliveryBarWired = false;
let inboxToolbarUnsub = null;

export function renderSelectionBar() {
  updateToolbarDom(
    {
      bar: $("selection-bar"),
      countEl: $("selection-count"),
      bytesEl: $("selection-bytes"),
      btnClear: $("selection-clear"),
      btnDelete: $("selection-delete"),
      btnDownload: $("selection-download"),
      btnEmail: $("selection-email"),
    },
    deliveryStore.getItems(),
    { idleCountText: "未选文件", idleBytesText: "勾选下方文件可批量处理" }
  );
  syncWorkspaceSelectionClass();
}

export function wireSelectionBar({ onOpenComposer, onRefreshStats, onRefreshAll } = {}) {
  if (deliveryBarWired) return;
  deliveryBarWired = true;
  wireToolbarDom(
    {
      bar: $("selection-bar"),
      countEl: $("selection-count"),
      bytesEl: $("selection-bytes"),
      btnClear: $("selection-clear"),
      btnDelete: $("selection-delete"),
      btnDownload: $("selection-download"),
      btnEmail: $("selection-email"),
    },
    deliveryStore,
    {
      scope: "delivery",
      onOpenComposer,
      onRefreshStats,
      onRefreshAll,
      idleCountText: "未选文件",
      idleBytesText: "勾选下方文件可批量处理",
    }
  );
}

export function createInboxToolbarElement({ onOpenComposer, onRefreshStats, onRefreshAll } = {}) {
  const bar = document.createElement("div");
  bar.id = "inbox-selection-bar";
  bar.className = "selection-bar inbox-selection-bar is-idle";
  bar.setAttribute("role", "region");
  bar.setAttribute("aria-label", "收件箱批量操作栏");

  const info = document.createElement("div");
  info.className = "selection-info";
  const countEl = document.createElement("span");
  countEl.id = "inbox-selection-count";
  countEl.className = "selection-count";
  const bytesEl = document.createElement("span");
  bytesEl.id = "inbox-selection-bytes";
  bytesEl.className = "selection-bytes";
  info.append(countEl, bytesEl);

  const actions = document.createElement("div");
  actions.className = "selection-actions";

  const btnClear = document.createElement("button");
  btnClear.id = "inbox-selection-clear";
  btnClear.className = "tool-ghost";
  btnClear.type = "button";
  btnClear.textContent = "取消选择";

  const btnDelete = document.createElement("button");
  btnDelete.id = "inbox-selection-delete";
  btnDelete.className = "tool-danger";
  btnDelete.type = "button";
  btnDelete.textContent = "批量删除";

  const btnDownload = document.createElement("button");
  btnDownload.id = "inbox-selection-download";
  btnDownload.className = "tool-pill";
  btnDownload.type = "button";
  btnDownload.textContent = "批量下载";

  const btnEmail = document.createElement("button");
  btnEmail.id = "inbox-selection-email";
  btnEmail.className = "selection-btn-primary";
  btnEmail.type = "button";
  btnEmail.append(
    makeInlineSvg([
      { tag: "rect", x: "1.8", y: "3.2", width: "12.4", height: "9.6", rx: "1.6" },
      { d: "m2.5 4.2 5.5 4.1 5.5-4.1" },
    ]),
  );
  const mailLabel = document.createElement("span");
  mailLabel.textContent = "邮件发送";
  btnEmail.appendChild(mailLabel);

  actions.append(btnClear, btnDelete, btnDownload, btnEmail);
  bar.append(info, actions);

  if (typeof inboxToolbarUnsub === "function") {
    inboxToolbarUnsub();
    inboxToolbarUnsub = null;
  }
  inboxToolbarUnsub = wireToolbarDom(
    { bar, countEl, bytesEl, btnClear, btnDelete, btnDownload, btnEmail },
    inboxStore,
    {
      scope: "inbox",
      onOpenComposer,
      onRefreshStats,
      onRefreshAll,
      idleCountText: "未选已收",
      idleBytesText: "勾选已收文件可批量处理",
    }
  );
  return bar;
}
