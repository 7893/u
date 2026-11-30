/* global U_GATE_PREFIX */

const LOGOUT_KEY = "u_logout_pending";

export async function derivePassKey(pwd) {
  const prefix = typeof U_GATE_PREFIX === "string" && U_GATE_PREFIX ? U_GATE_PREFIX : "u-gate";
  const bytes = new TextEncoder().encode(`${prefix}:${pwd}`);
  const buf = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function requestAuth(url, options = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    return await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timeout);
  }
}

export function saveLogoutPending(pending) {
  for (const storageName of ["localStorage", "sessionStorage"]) {
    try {
      if (pending) {
        window[storageName].setItem(LOGOUT_KEY, "1");
        return;
      }
      window[storageName].removeItem(LOGOUT_KEY);
    } catch (_) {}
  }
}

export function restoreLogoutPending() {
  return ["localStorage", "sessionStorage"].some((storageName) => {
    try {
      return window[storageName].getItem(LOGOUT_KEY) === "1";
    } catch (_) {
      return false;
    }
  });
}

export const LOGOUT_STORAGE_KEY = LOGOUT_KEY;
