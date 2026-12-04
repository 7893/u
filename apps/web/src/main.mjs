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
const STYLE_STORAGE_KEY = "u_style_pref";
const THEME_MODES = ["auto", "light", "dark"];
const STYLE_MODES = ["graphite", "paper"];

const STYLE_LABELS = { graphite: "石墨", paper: "纸张" };
const THEME_LABELS = { auto: "自动", light: "浅色", dark: "深色" };

const CANVAS_HEX = {
  graphite: { light: "#f7f7f8", dark: "#0c0d0e" },
  paper: { light: "#f5f3ee", dark: "#121110" },
};

function syncAppearanceDom(styleMode, themeMode) {
  const s = STYLE_MODES.includes(styleMode) ? styleMode : "graphite";
  const t = THEME_MODES.includes(themeMode) ? themeMode : "auto";
  const root = document.documentElement;
  if (s === "graphite") delete root.dataset.style;
  else root.dataset.style = s;
  if (t === "auto") delete root.dataset.theme;
  else root.dataset.theme = t;

  const styleBtn = $("btn-style-toggle");
  if (styleBtn) {
    const nextS = STYLE_MODES[(STYLE_MODES.indexOf(s) + 1) % STYLE_MODES.length];
    styleBtn.title = `风格：${STYLE_LABELS[s]}（点击切换${STYLE_LABELS[nextS]}）`;
    styleBtn.setAttribute("aria-label", `切换风格（当前：${STYLE_LABELS[s]}）`);
    const icoG = styleBtn.querySelector(".ico-style-graphite");
    const icoP = styleBtn.querySelector(".ico-style-paper");
    if (icoG) icoG.toggleAttribute("hidden", s !== "graphite");
    if (icoP) icoP.toggleAttribute("hidden", s !== "paper");
  }

  const themeBtn = $("btn-theme-toggle");
  if (themeBtn) {
    const nextT = THEME_MODES[(THEME_MODES.indexOf(t) + 1) % THEME_MODES.length];
    themeBtn.title = `外观：${THEME_LABELS[t]}（点击切换${THEME_LABELS[nextT]}）`;
    themeBtn.setAttribute("aria-label", `切换外观（当前：${THEME_LABELS[t]}）`);
    const icoA = themeBtn.querySelector(".ico-theme-auto");
    const icoL = themeBtn.querySelector(".ico-theme-light");
    const icoD = themeBtn.querySelector(".ico-theme-dark");
    if (icoA) icoA.toggleAttribute("hidden", t !== "auto");
    if (icoL) icoL.toggleAttribute("hidden", t !== "light");
    if (icoD) icoD.toggleAttribute("hidden", t !== "dark");
  }

  const palette = CANVAS_HEX[s] || CANVAS_HEX.graphite;
  const metaLight = $("meta-theme-light");
  const metaDark = $("meta-theme-dark");
  if (metaLight && metaDark) {
    if (t === "light") {
      metaLight.content = palette.light;
      metaDark.content = palette.light;
    } else if (t === "dark") {
      metaLight.content = palette.dark;
      metaDark.content = palette.dark;
    } else {
      metaLight.content = palette.light;
      metaDark.content = palette.dark;
    }
  }
  return { styleMode: s, themeMode: t };
}

function initThemeControl() {
  let styleMode = "graphite";
  let themeMode = "auto";
  try {
    styleMode = localStorage.getItem(STYLE_STORAGE_KEY) || "graphite";
    themeMode = localStorage.getItem(THEME_STORAGE_KEY) || "auto";
  } catch (_) {}
  ({ styleMode, themeMode } = syncAppearanceDom(styleMode, themeMode));

  const styleBtn = $("btn-style-toggle");
  if (styleBtn) {
    styleBtn.addEventListener("click", () => {
      const next = STYLE_MODES[(STYLE_MODES.indexOf(styleMode) + 1) % STYLE_MODES.length];
      ({ styleMode, themeMode } = syncAppearanceDom(next, themeMode));
      try {
        localStorage.setItem(STYLE_STORAGE_KEY, styleMode);
      } catch (_) {}
    });
  }
  const themeBtn = $("btn-theme-toggle");
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const next = THEME_MODES[(THEME_MODES.indexOf(themeMode) + 1) % THEME_MODES.length];
      ({ styleMode, themeMode } = syncAppearanceDom(styleMode, next));
      try {
        localStorage.setItem(THEME_STORAGE_KEY, themeMode);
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
    appState.typeFilter = "";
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
    if (btnLock) btnLock.hidden = false;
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
    if (btnLock) btnLock.hidden = true;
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
      showGateMessage("请输入口令");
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
        showGateMessage("口令有误");
        triggerShake();
        pwdInput.select();
      } else {
        showGateMessage("验证服务暂不可用，请稍后重试");
      }
    } catch (_) {
      if (!logoutPending && attemptEpoch === appState.authEpoch) showGateMessage("网络连接异常，请稍后重试");
    } finally {
      btnUnlock.disabled = logoutPending;
      unlockLabel.textContent = "进入";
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
