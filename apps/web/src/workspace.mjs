import "./styles/components.css";
import "./styles/modals.css";
import "./styles/mobile-workspace.css";
import { $ } from "./lib/format.mjs";
import { appState, resetWorkspaceState, setAuthContext } from "./lib/state.mjs";
import { abortApiRequests, fetchStatsOnly, fetchWorkspaceData } from "./services/api.mjs";
import { clearUppyQueueOnLock, initUploader } from "./services/uploader.mjs";
import {
  applyDownloadedCountDiffs,
  clearDeliveryNodeCaches,
  renderDeliveries,
  wireDeliveryControls,
} from "./ui/deliveries.mjs";
import { closeEmailComposer, openEmailComposer, wireEmailModal } from "./ui/email_modal.mjs";
import { renderReceipts } from "./ui/inbox.mjs";
import { setMobileSelectMode } from "./ui/mobile_mode.mjs";
import { closeBottomSheet } from "./ui/mobile_sheet.mjs";
import { renderQueue, wireUploadZone } from "./ui/queue.mjs";
import { clearInboxSelection, clearSelection, renderSelectionBar, wireSelectionBar } from "./ui/selection_bar.mjs";
import { renderSpacesBar } from "./ui/spaces_bar.mjs";
import { closeAnyViewer } from "./viewers/index.mjs";
import { flushPdfTelemetry, isPdfOpen, resumePdfTimer, setPdfStatsRefreshCallback } from "./viewers/pdf.mjs";
import { WORKSPACE_OVERLAYS_HTML, WORKSPACE_VIEW_HTML } from "./workspace_template.mjs";

let domMounted = false;

function ensureWorkspaceDom() {
  if (domMounted) return;
  domMounted = true;

  const shell = document.querySelector(".viewport-shell");
  if (shell && !$("view-ws")) {
    shell.insertAdjacentHTML("beforeend", WORKSPACE_VIEW_HTML);
  }
  if (!$("drag-veil")) {
    document.body.insertAdjacentHTML("beforeend", WORKSPACE_OVERLAYS_HTML);
  }
  setPdfStatsRefreshCallback(refreshStatsInPlace);
}

async function refreshStatsInPlace() {
  const viewWs = $("view-ws");
  if (!viewWs || viewWs.hidden) return;
  const res = await fetchStatsOnly(appState.activeSpace);
  if (!res) return;
  if (res.expired) {
    if (typeof appState.onSessionExpired === "function") {
      appState.onSessionExpired("口令会话已过期，请重新输入口令");
    }
    return;
  }
  const previous = appState.downloadCounts;
  appState.downloadCounts = res.downloads;
  applyDownloadedCountDiffs(previous, res.downloads);

  if (JSON.stringify(appState.inboxReceipts) !== JSON.stringify(res.receipts)) {
    const grew = (res.receipts || []).length > (appState.inboxReceipts || []).length;
    appState.inboxReceipts = res.receipts;
    renderReceipts({ onRefreshStats: refreshStatsInPlace, onRefreshAll: () => loadWorkspace(), autoOpen: grew });
  }
}

async function loadWorkspace() {
  wireDeliveryControls({ onRefreshStats: refreshStatsInPlace });
  const root = $("delivery-root");
  if (root && !appState.manifestData) {
    root.replaceChildren();
    const loading = document.createElement("p");
    loading.className = "delivery-state";
    loading.textContent = "正在加载共享内容…";
    root.appendChild(loading);
  }
  try {
    const res = await fetchWorkspaceData(appState.activeSpace);
    if (res.aborted) return;
    if (res.expired) {
      if (typeof appState.onSessionExpired === "function") {
        appState.onSessionExpired("口令会话已过期，请重新输入口令");
      }
      return;
    }
    appState.manifestData = res.manifest;
    appState.downloadCounts = res.downloads;
    appState.inboxReceipts = res.receipts;
    renderReceipts({ onRefreshStats: refreshStatsInPlace, onRefreshAll: () => loadWorkspace() });
    renderDeliveries({ onRefreshStats: refreshStatsInPlace });
  } catch (_) {
    if (root) {
      root.replaceChildren();
      const errEl = document.createElement("p");
      errEl.className = "delivery-state";
      errEl.textContent = "文件列表加载失败，请刷新页面重试";
      root.appendChild(errEl);
    }
  }
}

function handleSpaceSwitch() {
  appState.manifestData = null;
  appState.inboxReceipts = [];
  appState.downloadCounts = {};
  appState.typeFilter = "";
  clearSelection();
  clearInboxSelection();
  setMobileSelectMode(false);
  closeBottomSheet();
  closeEmailComposer();
  closeAnyViewer("lock");
  loadWorkspace();
}

function clearWorkspaceUI() {
  resetWorkspaceState();
  abortApiRequests();
  closeBottomSheet();
  setMobileSelectMode(false);
  closeAnyViewer("lock");
  closeEmailComposer();
  renderSelectionBar();
  clearDeliveryNodeCaches();

  const dockMetrics = $("dock-metrics");
  if (dockMetrics) {
    dockMetrics.hidden = true;
    dockMetrics.replaceChildren();
  }
  const adminWrap = $("admin-space-wrap");
  if (adminWrap) adminWrap.hidden = true;
  const searchEl = $("delivery-search");
  if (searchEl) searchEl.value = "";
  const dragVeil = $("drag-veil");
  if (dragVeil) dragVeil.hidden = true;
  const rcpt = $("receipt-root");
  if (rcpt) {
    rcpt.hidden = true;
    rcpt.replaceChildren();
  }
  const root = $("delivery-root");
  if (root) root.replaceChildren();
  renderSpacesBar();
}

export function mountWorkspace(authContext, { onSessionExpired } = {}) {
  ensureWorkspaceDom();
  if (authContext) setAuthContext(authContext);
  appState.onSessionExpired = onSessionExpired || null;

  const viewWs = $("view-ws");
  if (viewWs) viewWs.hidden = false;

  renderSpacesBar(handleSpaceSwitch);
  wireSelectionBar({
    onOpenComposer: (items) => openEmailComposer(items),
    onRefreshStats: refreshStatsInPlace,
    onRefreshAll: () => loadWorkspace(),
  });
  wireEmailModal();
  renderSelectionBar();

  const uppy = initUploader({
    renderQueue: (u) => renderQueue(u, refreshStatsInPlace),
    onRefreshStats: refreshStatsInPlace,
  });
  wireUploadZone(uppy, refreshStatsInPlace);
  renderQueue(uppy, refreshStatsInPlace);
  loadWorkspace();
}

export function lockWorkspace() {
  if (!domMounted) return;
  clearWorkspaceUI();
  const viewWs = $("view-ws");
  if (viewWs) viewWs.hidden = true;
}

export function clearUploadQueueOnLock() {
  if (!domMounted) return;
  clearUppyQueueOnLock((u) => renderQueue(u, refreshStatsInPlace));
}

export function isWorkspaceUnlocked() {
  const viewWs = $("view-ws");
  return Boolean(viewWs && !viewWs.hidden);
}

export function isWorkspaceLoaded() {
  return Boolean(appState.manifestData);
}

export function onVisibilityVisible() {
  if (!domMounted) return;
  resumePdfTimer();
  refreshStatsInPlace();
}

export function onBeforePageLeave(reason) {
  if (domMounted && isPdfOpen()) {
    flushPdfTelemetry(reason, true);
  }
}
