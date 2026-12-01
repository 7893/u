import { appState, spaceQuerySuffix } from "../lib/state.mjs";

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
  const res = await fetch(`/u/admin/inbox/${encodeURIComponent(spaceId)}/${encodeURIComponent(storedName)}`, {
    method: "DELETE",
    credentials: "same-origin",
    cache: "no-store",
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
}

export async function deleteAdminBatch(spaceId, items) {
  const res = await fetch("/u/admin/delete", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      space: spaceId || undefined,
      items: items.map((it) => ({ kind: it.kind, path: it.path })),
    }),
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`HTTP ${res.status}`);
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return await res.json();
}

export async function fetchEmailDraft(attachments, spaceId = appState.activeSpace) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 16000);
  try {
    const res = await fetch("/u/email/draft", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        space: spaceId || undefined,
        attachments: attachments.map((a) => ({ kind: a.kind, path: a.path })),
      }),
    });
    if (res.status === 401 || res.status === 403) {
      return { expired: true };
    }
    if (res.status === 429) {
      throw new Error("请求过于频繁，请稍候再试");
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

function guessMime(name) {
  const lower = String(name || "").toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".txt")) return "text/plain";
  if (lower.endsWith(".md")) return "text/markdown";
  if (lower.endsWith(".csv")) return "text/csv";
  if (lower.endsWith(".json")) return "application/json";
  if (lower.endsWith(".docx")) return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (lower.endsWith(".xlsx")) return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  if (lower.endsWith(".pptx")) return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (lower.endsWith(".zip")) return "application/zip";
  return "application/octet-stream";
}

export async function fetchAttachmentPayload(item, signal) {
  const res = await fetch(item.dlHref, {
    method: "GET",
    credentials: "same-origin",
    cache: "no-store",
    signal,
  });
  if (res.status === 401 || res.status === 403) {
    throw new Error("EXPIRED");
  }
  if (!res.ok) {
    throw new Error(`下载附件失败 (${res.status})`);
  }
  const buf = await res.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const type = res.headers.get("content-type")?.split(";")[0]?.trim() || guessMime(item.name);
  const file = typeof File === "function" ? new File([bytes], item.name, { type }) : null;
  return { name: item.name, type, bytes, file };
}
