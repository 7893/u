import { attachEventBridge, createProbe } from "@u/telemetry";

import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/components.css";
import "./styles/modals.css";
import {
  derivePassKey,
  LOGOUT_STORAGE_KEY,
  requestAuth,
  restoreLogoutPending,
  saveLogoutPending,
} from "./lib/auth.mjs";
import { $ } from "./lib/format.mjs";
import { appState, resetWorkspaceState, setAuthContext } from "./lib/state.mjs";
import { emitTrack } from "./lib/telemetry.mjs";
import { abortApiRequests, fetchStatsOnly, fetchWorkspaceData } from "./services/api.mjs";
import { clearUppyQueueOnLock, initUploader } from "./services/uploader.mjs";
import { applyDownloadedCountDiffs, clearDeliveryNodeCaches, renderDeliveries, wireDeliveryControls } from "./ui/deliveries.mjs";
import { closeEmailComposer, openEmailComposer, wireEmailModal } from "./ui/email_modal.mjs";
import { renderReceipts } from "./ui/inbox.mjs";
import { renderQueue, wireUploadZone } from "./ui/queue.mjs";
import { clearInboxSelection, clearSelection, renderSelectionBar, wireSelectionBar } from "./ui/selection_bar.mjs";
import { renderSpacesBar } from "./ui/spaces_bar.mjs";
import { closeAnyViewer } from "./viewers/index.mjs";
import { flushPdfTelemetry, isPdfOpen, resumePdfTimer, setPdfStatsRefreshCallback } from "./viewers/pdf.mjs";

const PAGE_ENTER_TS = Date.now();
const THEME_STORAGE_KEY = "u_theme_pref";
const THEME_MODES = ["auto", "light", "dark"];
const THEME_LABELS = { auto: "自动", light: "浅色", dark: "深色" };

function applyThemeMode(mode) {
  const valid = THEME_MODES.includes(mode) ? mode : "auto";
  const root = document.documentElement;
  if (valid === "auto") {
    delete root.dataset.theme;
  } else {
    root.dataset.theme = valid;
  }
  const btn = $("btn-theme");
  const lbl = $("theme-label");
  if (lbl) lbl.textContent = THEME_LABELS[valid];
  if (btn) {
    btn.title = `当前外观：${THEME_LABELS[valid]}（点击切换）`;
    const icoAuto = btn.querySelector(".ico-theme-auto");
    const icoLight = btn.querySelector(".ico-theme-light");
    const icoDark = btn.querySelector(".ico-theme-dark");
    if (icoAuto) icoAuto.toggleAttribute("hidden", valid !== "auto");
    if (icoLight) icoLight.toggleAttribute("hidden", valid !== "light");
    if (icoDark) icoDark.toggleAttribute("hidden", valid !== "dark");
  }
  const metaLight = $("meta-theme-light");
  const metaDark = $("meta-theme-dark");
  if (metaLight && metaDark) {
    if (valid === "light") {
      metaLight.content = "#edf0f4";
      metaDark.content = "#edf0f4";
    } else if (valid === "dark") {
      metaLight.content = "#0b0f15";
      metaDark.content = "#0b0f15";
    } else {
      metaLight.content = "#edf0f4";
      metaDark.content = "#0b0f15";
    }
  }
  return valid;
}

function initThemeControl() {
  let current = "auto";
  try {
    current = localStorage.getItem(THEME_STORAGE_KEY) || "auto";
  } catch (_) {}
  current = applyThemeMode(current);
  const btn = $("btn-theme");
  if (btn) {
    btn.addEventListener("click", () => {
      const idx = THEME_MODES.indexOf(current);
      current = applyThemeMode(THEME_MODES[(idx + 1) % THEME_MODES.length]);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, current);
      } catch (_) {}
    });
  }
}

function mountTelemetry() {
  try {
    const probe = createProbe({
      endpoint: "/u/track",
      onBeforeLeave: (reason) => {
        if (isPdfOpen()) flushPdfTelemetry(reason, true);
      },
    });
    attachEventBridge(probe);
    probe.startPageLifecycle({
      getInitialDetail: () => ({
        initial_state: appState.manifestData ? "unlocked" : "locked",
        enter_epoch_ms: PAGE_ENTER_TS,
      }),
    });
    return probe;
  } catch (_) {
    return null;
  }
}

async function refreshStatsInPlace() {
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

function clearWorkspaceUI() {
  resetWorkspaceState();
  abortApiRequests();
  closeAnyViewer("lock");
  closeEmailComposer();
  renderSelectionBar();
  clearDeliveryNodeCaches();

  const dockMetrics = $("dock-metrics");
  if (dockMetrics) dockMetrics.hidden = true;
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

async function boot() {
  initThemeControl();
  mountTelemetry();
  setPdfStatsRefreshCallback(refreshStatsInPlace);

  const viewGate = $("view-gate");
  const viewWs = $("view-ws");
  const gateForm = $("gate-form");
  const capsuleBar = $("capsule-bar");
  const pwdInput = $("pwd-input");
  const btnPwdToggle = $("btn-pwd-toggle");
  const gateErr = $("gate-err");
  const btnUnlock = $("btn-unlock");
  const unlockLabel = $("unlock-label");
  const btnLock = $("btn-lock");
  const btnRetryLogout = $("btn-retry-logout");
  let logoutPending = false;
  let logoutInFlight = false;
  let authAttempts = 0;

  function setPwdVisible(visible) {
    if (!pwdInput || !btnPwdToggle) return;
    pwdInput.type = visible ? "text" : "password";
    btnPwdToggle.setAttribute("aria-pressed", visible ? "true" : "false");
    btnPwdToggle.setAttribute("aria-label", visible ? "隐藏口令" : "显示口令");
    const icoShow = btnPwdToggle.querySelector(".ico-eye-show");
    const icoHide = btnPwdToggle.querySelector(".ico-eye-hide");
    if (icoShow) icoShow.toggleAttribute("hidden", visible);
    if (icoHide) icoHide.toggleAttribute("hidden", !visible);
  }

  if (btnPwdToggle) {
    btnPwdToggle.addEventListener("click", () => {
      setPwdVisible(pwdInput.type === "password");
      pwdInput.focus();
    });
  }

  function showGateMessage(message) {
    gateErr.textContent = message;
    gateErr.hidden = !message;
  }

  function updateLogoutControls(message) {
    pwdInput.disabled = logoutPending;
    btnUnlock.disabled = logoutPending;
    btnRetryLogout.hidden = !logoutPending || logoutInFlight;
    showGateMessage(message);
  }

  async function finishLogout() {
    if (logoutInFlight) return;
    logoutInFlight = true;
    updateLogoutControls("正在退出…");
    let confirmed = false;
    try {
      const res = await requestAuth("/u/logout", { method: "POST" });
      confirmed = res.status === 204 || res.ok;
    } catch (_) {
    } finally {
      logoutInFlight = false;
    }
    if (confirmed) saveLogoutPending(false);
    updateLogoutControls(confirmed ? "" : "退出尚未确认，请重试。");
    if (!confirmed) btnRetryLogout.focus();
    else if (window.innerWidth >= 760) pwdInput.focus();
  }

  function handleSpaceSwitch() {
    appState.manifestData = null;
    appState.inboxReceipts = [];
    appState.downloadCounts = {};
    clearSelection();
    clearInboxSelection();
    closeEmailComposer();
    closeAnyViewer("lock");
    loadWorkspace();
  }

  function showUnlocked() {
    gateErr.hidden = true;
    viewGate.hidden = true;
    viewWs.hidden = false;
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

  function showLocked() {
    clearWorkspaceUI();
    viewWs.hidden = true;
    viewGate.hidden = false;
    pwdInput.value = "";
    setPwdVisible(false);
    if (!logoutPending && window.innerWidth >= 760) pwdInput.focus();
  }

  appState.onSessionExpired = (msg) => {
    const wasUnlocked = !viewWs.hidden;
    if (wasUnlocked) {
      clearUppyQueueOnLock((u) => renderQueue(u, refreshStatsInPlace));
      showLocked();
    }
    if (msg && gateErr) {
      gateErr.textContent = msg;
      gateErr.hidden = false;
    }
  };

  function triggerShake() {
    if (!capsuleBar) return;
    capsuleBar.classList.remove("is-shake");
    void capsuleBar.offsetWidth;
    capsuleBar.classList.add("is-shake");
  }

  logoutPending = restoreLogoutPending();
  showLocked();
  if (logoutPending) {
    updateLogoutControls("上次退出尚未确认，请重试。");
  } else {
    btnUnlock.disabled = true;
    try {
      const res = await requestAuth("/u/auth", { method: "GET" });
      if (res.ok && !restoreLogoutPending()) {
        const ctx = await res.json().catch(() => null);
        if (ctx) setAuthContext(ctx);
        showUnlocked();
      } else if (res.status === 429) {
        showGateMessage("验证请求过于频繁，请稍后再试。");
      } else if (res.status !== 401 && res.status !== 403) {
        showGateMessage("暂时无法验证会话，请稍后重试。");
      }
    } catch (_) {
      showGateMessage("暂时无法连接服务器，请稍后重试。");
    } finally {
      logoutPending = restoreLogoutPending();
      if (logoutPending) updateLogoutControls("退出尚未确认，请重试。");
      else btnUnlock.disabled = false;
    }
  }

  gateForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (logoutPending || btnUnlock.disabled) return;
    const pwd = pwdInput.value.trim();
    if (!pwd) {
      showGateMessage("请输入访问口令");
      triggerShake();
      return;
    }
    authAttempts += 1;
    btnUnlock.disabled = true;
    unlockLabel.textContent = "验证中";
    gateErr.hidden = true;

    const attemptEpoch = appState.authEpoch;
    try {
      const key = await derivePassKey(pwd);
      const res = await requestAuth("/u/auth", {
        method: "POST",
        headers: { "X-Pass-Key": key },
      });
      if (logoutPending || attemptEpoch !== appState.authEpoch) return;
      if (res.ok) {
        const ctx = await res.json().catch(() => null);
        if (ctx) setAuthContext(ctx);
        emitTrack("auth_ok", { attempt: authAttempts, role: appState.role, space: appState.activeSpace });
        showUnlocked();
      } else if (res.status === 429) {
        emitTrack("auth_rate_limited", { attempt: authAttempts, input_len: pwd.length });
        showGateMessage("尝试过于频繁，请稍后再试");
        triggerShake();
      } else if (res.status === 401 || res.status === 403) {
        emitTrack("auth_fail", { attempt: authAttempts, input_len: pwd.length });
        showGateMessage("口令不正确，请核对后重试");
        triggerShake();
        pwdInput.select();
      } else {
        showGateMessage("验证服务暂不可用，请稍后重试。");
      }
    } catch (_) {
      if (!logoutPending && attemptEpoch === appState.authEpoch) showGateMessage("网络连接异常，请稍后重试。");
    } finally {
      btnUnlock.disabled = logoutPending;
      unlockLabel.textContent = "开启";
    }
  });

  btnLock.addEventListener("click", () => {
    saveLogoutPending(true);
    showLocked();
    emitTrack("lock", {});
    clearUppyQueueOnLock((u) => renderQueue(u, refreshStatsInPlace));
    finishLogout();
  });
  btnRetryLogout.addEventListener("click", finishLogout);

  window.addEventListener("storage", (event) => {
    if (event.key !== LOGOUT_STORAGE_KEY) return;
    const pending = event.newValue === "1" || restoreLogoutPending();
    if (logoutInFlight || logoutPending === pending) return;
    logoutPending = pending;
    if (pending) {
      showLocked();
      clearUppyQueueOnLock((u) => renderQueue(u, refreshStatsInPlace));
    }
    updateLogoutControls(pending ? "退出尚未确认，请重试。" : "");
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      resumePdfTimer();
      refreshStatsInPlace();
    }
  });
}

boot();
