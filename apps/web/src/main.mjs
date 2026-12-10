import { attachEventBridge, createProbe } from "@u/telemetry";

import "./styles/tokens.css";
import "./styles/layout.css";
import "./styles/mobile-gate.css";
import {
  derivePassKey,
  LOGOUT_STORAGE_KEY,
  requestAuth,
  restoreLogoutPending,
  saveLogoutPending,
} from "./lib/auth.mjs";
import { emitTrack } from "./lib/telemetry.mjs";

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

const $ = (id) => document.getElementById(id);

let workspaceModule = null;
let workspaceCssLoaded = false;
let workspaceRetrySeq = 0;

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
        if (workspaceModule) workspaceModule.onBeforePageLeave(reason);
      },
    });
    attachEventBridge(probe);
    probe.startPageLifecycle({
      getInitialDetail: () => ({
        initial_state: workspaceModule && workspaceModule.isWorkspaceLoaded() ? "unlocked" : "locked",
        enter_epoch_ms: PAGE_ENTER_TS,
      }),
    });
    return probe;
  } catch (_) {
    return null;
  }
}

function loadWorkspaceCss() {
  if (workspaceCssLoaded) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const existing = $("u-workspace-css");
    if (existing) existing.remove();
    const link = document.createElement("link");
    link.id = "u-workspace-css";
    link.rel = "stylesheet";
    link.href = workspaceRetrySeq > 0 ? `/u/app/workspace.css?r=${workspaceRetrySeq}` : "/u/app/workspace.css";
    link.onload = () => {
      workspaceCssLoaded = true;
      resolve();
    };
    link.onerror = () => {
      link.remove();
      reject(new Error("workspace css load failed"));
    };
    document.head.appendChild(link);
  });
}

async function ensureWorkspaceBundle() {
  const jsUrl = workspaceRetrySeq > 0 ? `/u/app/workspace.js?r=${workspaceRetrySeq}` : "/u/app/workspace.js";
  try {
    const [, mod] = await Promise.all([
      loadWorkspaceCss(),
      workspaceModule ? Promise.resolve(workspaceModule) : import(jsUrl),
    ]);
    workspaceModule = mod;
    return mod;
  } catch (err) {
    workspaceRetrySeq += 1;
    throw err;
  }
}

async function boot() {
  initThemeControl();
  mountTelemetry();

  const viewGate = $("view-gate");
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
  let gateEpoch = 0;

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

  function showLocked() {
    gateEpoch += 1;
    if (workspaceModule) workspaceModule.lockWorkspace();
    viewGate.hidden = false;
    if (btnLock) btnLock.hidden = true;
    pwdInput.value = "";
    setPwdVisible(false);
    if (!logoutPending && window.innerWidth >= 760) pwdInput.focus();
  }

  function handleSessionExpired(msg) {
    const wasUnlocked = Boolean(workspaceModule && workspaceModule.isWorkspaceUnlocked());
    if (wasUnlocked) {
      workspaceModule.clearUploadQueueOnLock();
      showLocked();
    }
    if (msg && gateErr) {
      gateErr.textContent = msg;
      gateErr.hidden = false;
    }
  }

  async function showUnlocked(ctx) {
    const myEpoch = ++gateEpoch;
    try {
      const mod = await ensureWorkspaceBundle();
      if (myEpoch !== gateEpoch || logoutPending) return false;
      gateErr.hidden = true;
      viewGate.hidden = true;
      if (btnLock) btnLock.hidden = false;
      mod.mountWorkspace(ctx, { onSessionExpired: handleSessionExpired });
      return true;
    } catch (_) {
      if (myEpoch === gateEpoch) {
        showGateMessage("工作区加载失败，请重试");
      }
      return false;
    }
  }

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
        await showUnlocked(ctx);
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

    const attemptEpoch = gateEpoch;
    try {
      const key = await derivePassKey(pwd);
      const res = await requestAuth("/u/auth", {
        method: "POST",
        headers: { "X-Pass-Key": key },
      });
      if (logoutPending || attemptEpoch !== gateEpoch) return;
      if (res.ok) {
        const ctx = await res.json().catch(() => null);
        emitTrack("auth_ok", {
          attempt: authAttempts,
          role: ctx && ctx.role ? ctx.role : "friend",
          space: ctx && ctx.space ? ctx.space : "default",
        });
        await showUnlocked(ctx);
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
      if (!logoutPending && attemptEpoch === gateEpoch) showGateMessage("网络连接异常，请稍后重试");
    } finally {
      btnUnlock.disabled = logoutPending;
      unlockLabel.textContent = "进入";
    }
  });

  btnLock.addEventListener("click", () => {
    saveLogoutPending(true);
    showLocked();
    emitTrack("lock", {});
    if (workspaceModule) workspaceModule.clearUploadQueueOnLock();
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
      if (workspaceModule) workspaceModule.clearUploadQueueOnLock();
    }
    updateLogoutControls(pending ? "退出尚未确认，请重试。" : "");
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && workspaceModule) {
      workspaceModule.onVisibilityVisible();
    }
  });
}

boot();
