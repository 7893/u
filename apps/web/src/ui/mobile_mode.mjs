import { $ } from "../lib/format.mjs";

let selectModeActive = false;
const modeListeners = new Set();

export function isMobileViewport() {
  return typeof window !== "undefined" && window.matchMedia && window.matchMedia("(max-width: 640px)").matches;
}

export function isMobileSelectMode() {
  return selectModeActive;
}

export function syncMobileSelectButton() {
  const ws = $("view-ws");
  if (ws) ws.classList.toggle("is-select-mode", selectModeActive);
  const btn = $("btn-mobile-select");
  if (btn) {
    btn.classList.toggle("is-active", selectModeActive);
    btn.setAttribute("aria-pressed", selectModeActive ? "true" : "false");
    btn.textContent = selectModeActive ? "完成" : "多选";
  }
}

export function setMobileSelectMode(active) {
  const next = Boolean(active);
  if (selectModeActive === next) {
    syncMobileSelectButton();
    return;
  }
  selectModeActive = next;
  syncMobileSelectButton();
  for (const fn of modeListeners) {
    try {
      fn(selectModeActive);
    } catch (_) {}
  }
}

export function onMobileSelectModeChange(fn) {
  modeListeners.add(fn);
  return () => modeListeners.delete(fn);
}
