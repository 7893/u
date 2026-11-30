import { appState, spaceQuerySuffix } from "./state.mjs";

let manifestAbort = null;
let statsAbort = null;

export function abortApiRequests() {
  for (const ctrl of [manifestAbort, statsAbort]) {
    if (ctrl) {
      try {
        ctrl.abort();
      } catch (_) {}
    }
  }
  manifestAbort = null;
  statsAbort = null;
}

export function readDownloadCounts(stats) {
  const counts = stats?.downloads;
  return counts && typeof counts === "object" && !Array.isArray(counts) ? counts : {};
}

export async function fetchWorkspaceData(spaceId = appState.activeSpace) {
  const myEpoch = appState.authEpoch;
  if (manifestAbort) {
    try {
      manifestAbort.abort();
    } catch (_) {}
  }
  const ctrl = new AbortController();
  manifestAbort = ctrl;

  const q = spaceQuerySuffix(spaceId);
  try {
    const [mRes, sRes] = await Promise.all([
      fetch(`/u/manifest.json${q}`, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal: ctrl.signal,
      }),
      fetch(`/u/stats.json${q}`, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
        signal: ctrl.signal,
      }).catch(() => null),
    ]);
    if (myEpoch !== appState.authEpoch) return { aborted: true };
    if (mRes.status === 401 || mRes.status === 403) {
      return { expired: true };
    }
    if (!mRes.ok) throw new Error(`HTTP ${mRes.status}`);
    const manifest = await mRes.json();
    let stats = {};
    if (sRes && sRes.ok) {
      stats = await sRes.json().catch(() => ({}));
    }
    if (myEpoch !== appState.authEpoch) return { aborted: true };
    return {
      ok: true,
      manifest,
      downloads: readDownloadCounts(stats),
      receipts: Array.isArray(stats?.receipts) ? stats.receipts : [],
    };
  } finally {
    if (manifestAbort === ctrl) manifestAbort = null;
  }
}

export async function fetchStatsOnly(spaceId = appState.activeSpace) {
  if (!appState.manifestData) return null;
  const myEpoch = appState.authEpoch;
  if (statsAbort) {
    try {
      statsAbort.abort();
    } catch (_) {}
  }
  const ctrl = new AbortController();
  statsAbort = ctrl;
  const baseQ = spaceQuerySuffix(spaceId);
  const sep = baseQ ? "&" : "?";
  try {
    const res = await fetch(`/u/stats.json${baseQ}${sep}_=${Date.now()}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: ctrl.signal,
    });
    if (myEpoch !== appState.authEpoch) return null;
    if (res.status === 401 || res.status === 403) {
      return { expired: true };
    }
    if (!res.ok) return null;
    const stats = await res.json();
    if (myEpoch !== appState.authEpoch || !appState.manifestData) return null;
    return {
      ok: true,
      downloads: readDownloadCounts(stats),
      receipts: Array.isArray(stats?.receipts) ? stats.receipts : [],
    };
  } catch (_) {
    return null;
  } finally {
    if (statsAbort === ctrl) statsAbort = null;
  }
}

export async function deleteAdminInboxFile(spaceId, storedName) {
  const res = await fetch(
    `/u/admin/inbox/${encodeURIComponent(spaceId)}/${encodeURIComponent(storedName)}`,
    {
      method: "DELETE",
      credentials: "same-origin",
      cache: "no-store",
    }
  );
  if (res.status === 401 || res.status === 403) {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
}
