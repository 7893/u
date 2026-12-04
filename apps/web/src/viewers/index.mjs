import { $ } from "../lib/format.mjs";
import { appState } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { renderImageViewer } from "./image.mjs";
import { renderMediaViewer } from "./media.mjs";
import { closePdfReader, isPdfOpen, openPdfReader } from "./pdf.mjs";
import { renderTextViewer } from "./text.mjs";

const IMAGE_EXTS = new Set(["PNG", "JPG", "JPEG", "WEBP", "GIF", "AVIF"]);
const TEXT_EXTS = new Set([
  "TXT", "MD", "MARKDOWN", "JSON", "LOG", "CSV", "YML", "YAML", "TOML",
  "XML", "RS", "PY", "JS", "MJS", "TS", "CSS", "HTML", "SH", "CONF",
]);
const VIDEO_EXTS = new Set(["MP4", "WEBM", "MOV", "M4V"]);
const AUDIO_EXTS = new Set(["MP3", "M4A", "WAV", "OGG", "AAC", "FLAC"]);

export function detectViewerKind(name, extHint = "") {
  const fromName = String(name || "").split(".").pop() || "";
  const ext = String(extHint || (fromName !== name ? fromName : "")).toUpperCase();
  if (ext === "PDF") return "pdf";
  if (IMAGE_EXTS.has(ext)) return "image";
  if (TEXT_EXTS.has(ext)) return "text";
  if (VIDEO_EXTS.has(ext)) return "video";
  if (AUDIO_EXTS.has(ext)) return "audio";
  return null;
}

let mediaSessionCleanup = null;
let mediaTrigger = null;
let mediaModalWired = false;
let mediaOpen = false;

export function closeMediaModal(reason = "close") {
  if (mediaSessionCleanup) {
    try {
      mediaSessionCleanup();
    } catch (_) {}
    mediaSessionCleanup = null;
  }
  const modal = $("media-modal");
  if (modal) {
    modal.classList.remove("is-fullscreen");
    modal.hidden = true;
  }
  const btnFs = $("media-fullscreen");
  if (btnFs) {
    btnFs.classList.remove("is-active");
    btnFs.setAttribute("aria-pressed", "false");
  }
  mediaOpen = false;
  document.body.style.overflow = "";
  const shell = document.querySelector(".viewport-shell");
  if (shell) shell.inert = false;
  if (reason !== "lock" && reason !== "auth_expired" && reason !== "retry") {
    mediaTrigger?.focus();
  }
  mediaTrigger = null;
}

export function closeAnyViewer(reason = "close") {
  if (isPdfOpen()) closePdfReader(reason);
  if (mediaOpen) closeMediaModal(reason);
}

function wireMediaModal() {
  if (mediaModalWired) return;
  mediaModalWired = true;
  const modal = $("media-modal");
  const closeBtn = $("media-close");
  const fsBtn = $("media-fullscreen");
  if (closeBtn) closeBtn.addEventListener("click", () => closeMediaModal("close"));
  if (fsBtn && modal) {
    fsBtn.addEventListener("click", () => {
      const active = modal.classList.toggle("is-fullscreen");
      fsBtn.classList.toggle("is-active", active);
      fsBtn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }
  if (modal) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeMediaModal("close");
    });
  }
  window.addEventListener("keydown", (e) => {
    if (mediaOpen && e.key === "Escape") {
      e.preventDefault();
      closeMediaModal("close");
    }
  });
}

export async function openPreview(item, { batchId = "inbox", viewHref, dlHref, trigger = null, onStatsRefresh = null } = {}) {
  const kind = detectViewerKind(item.name, item.ext);
  if (kind === "pdf") {
    return openPdfReader(item, batchId, viewHref, dlHref, trigger);
  }
  if (!kind) {
    window.open(viewHref, "_blank", "noopener,noreferrer");
    return;
  }

  wireMediaModal();
  closeAnyViewer("retry");

  const modal = $("media-modal");
  const titleEl = $("media-title");
  const extLink = $("media-ext-link");
  const dlLink = $("media-dl-link");
  const stageEl = $("media-stage");
  if (!modal || !stageEl) {
    window.open(viewHref, "_blank", "noopener,noreferrer");
    return;
  }

  mediaTrigger = trigger;
  mediaOpen = true;
  if (titleEl) titleEl.textContent = item.name;
  if (extLink) extLink.href = viewHref;
  if (dlLink) {
    dlLink.href = dlHref;
    dlLink.setAttribute("download", item.name);
    dlLink.onclick = () => {
      if (typeof onStatsRefresh === "function") setTimeout(onStatsRefresh, 1200);
      emitTrack("file_download", { batch_id: batchId, filename: item.name, href: dlHref, from: "media_viewer" });
    };
  }

  modal.hidden = false;
  const shell = document.querySelector(".viewport-shell");
  if (shell) shell.inert = true;
  document.body.style.overflow = "hidden";
  $("media-close")?.focus();

  if (kind === "image") {
    mediaSessionCleanup = renderImageViewer(stageEl, { name: item.name, viewHref });
  } else if (kind === "text") {
    mediaSessionCleanup = await renderTextViewer(stageEl, {
      name: item.name,
      ext: item.ext,
      viewHref,
      onAuthExpired: (msg) => {
        closeMediaModal("auth_expired");
        if (typeof appState.onSessionExpired === "function") appState.onSessionExpired(msg);
      },
    });
  } else {
    mediaSessionCleanup = renderMediaViewer(stageEl, { kind, name: item.name, viewHref });
  }
}
