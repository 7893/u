export const MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
export const EMAIL_ATTACH_LIMIT_BYTES = 25 * 1024 * 1024;
export const $ = (id) => document.getElementById(id);

const utf8Encoder = new TextEncoder();
let toastTimer = null;

export function showToast(msg, tone = "error") {
  const el = $("uppy-toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.toggle("is-ok", tone === "ok");
  el.classList.toggle("is-info", tone === "info");
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 4200);
}

export function fmt(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

// Render UTC backend timestamps in Singapore local time (UTC+8) without timezone labels.
export function fmtTime(ts) {
  if (!ts) return "";
  const ms = Date.parse(String(ts));
  if (!Number.isFinite(ms)) return String(ts);
  const sgt = new Date(ms + 8 * 3600 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${sgt.getUTCFullYear()}-${pad(sgt.getUTCMonth() + 1)}-${pad(sgt.getUTCDate())} ${pad(sgt.getUTCHours())}:${pad(sgt.getUTCMinutes())}`;
}

function toSingaporeParts(input) {
  if (!input) return null;
  const raw = String(input).trim();
  const dateOnly = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (dateOnly) {
    return {
      year: Number(dateOnly[1]),
      month: Number(dateOnly[2]),
      day: Number(dateOnly[3]),
      hh: null,
      mm: null,
    };
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  const sgt = new Date(ms + 8 * 3600 * 1000);
  return {
    year: sgt.getUTCFullYear(),
    month: sgt.getUTCMonth() + 1,
    day: sgt.getUTCDate(),
    hh: sgt.getUTCHours(),
    mm: sgt.getUTCMinutes(),
  };
}

export function getSingaporeYearMonth(input) {
  const p = toSingaporeParts(input);
  if (!p) return { key: "0000-00", label: "未标明日期" };
  return {
    key: `${p.year}-${String(p.month).padStart(2, "0")}`,
    label: `${p.year}年${p.month}月`,
  };
}

export function getSingaporeDateKey(input) {
  const p = toSingaporeParts(input);
  if (!p) return { key: "0000-00-00", label: "未标明日期" };
  return {
    key: `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`,
    label: `${p.month}月${p.day}日`,
  };
}

export function groupByMonth(items, getDateValue) {
  const map = new Map();
  for (const item of items) {
    const ym = getSingaporeYearMonth(getDateValue(item));
    if (!map.has(ym.key)) {
      map.set(ym.key, { key: ym.key, label: ym.label, items: [] });
    }
    map.get(ym.key).items.push(item);
  }
  return Array.from(map.values()).sort((a, b) => b.key.localeCompare(a.key));
}

export function fmtEta(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "";
  if (seconds < 1) return "即将完成";
  const total = Math.ceil(seconds);
  if (total < 60) return `剩 ${total}s`;
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (m < 60) return s > 0 ? `剩 ${m}分${s}秒` : `剩 ${m}分钟`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `剩 ${h}小时${rm}分` : `剩 ${h}小时`;
}

export function encodePathSegments(relPath) {
  return String(relPath || "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function formatDisplayFilename(name) {
  const raw = String(name || "");
  if (!raw) return "";
  // Preserve standard locale tags like en_GB, en_US, zh_CN, zh_TW while turning noisy underscores into clean spaces.
  const placeholders = [];
  let s = raw.replace(/(?:^|[_\-.])((?:en|zh|ja|ko|fr|de|it)_[A-Z]{2})(?=[.\-_ ]|$)/g, (m, tag) => {
    const idx = placeholders.push(tag) - 1;
    const lead = m.startsWith(".") || m.startsWith("-") ? m[0] : " ";
    return `${lead}\u0000LOC${idx}\u0000`;
  });
  s = s.replace(/\._+/g, ". ").replace(/_+/g, " ").replace(/\s{2,}/g, " ").trim();
  s = s.replace(/\u0000LOC(\d+)\u0000/g, (_, i) => placeholders[Number(i)] || "");
  return s;
}

export function appendBreakableFilename(el, text) {
  const parts = String(text || "").split(/([_\-\s])/);
  for (const part of parts) {
    if (!part) continue;
    el.appendChild(document.createTextNode(part));
    if (part === "_" || part === "-") {
      el.appendChild(document.createElement("wbr"));
    }
  }
}

export function classifyDeliveryIcon(ext, name = "") {
  const e = String(ext || "").toUpperCase();
  const n = String(name || "").toLowerCase();
  if (e === "PDF" || n.endsWith(".pdf")) return "att-icon-pdf";
  if (/^(DOC|DOCX|RTF|ODT|TXT|MD)$/.test(e)) return "att-icon-doc";
  if (/^(XLS|XLSX|CSV|ODS)$/.test(e)) return "att-icon-xls";
  if (/^(PPT|PPTX|KEY)$/.test(e)) return "att-icon-ppt";
  if (/^(ZIP|RAR|7Z|TAR|GZ|TGZ|BZ2|XZ)$/.test(e)) return "att-icon-zip";
  if (/^(PNG|JPG|JPEG|WEBP|GIF|SVG|HEIC|AVIF|MP4|MOV|MKV|WEBM|MP3|WAV|M4A)$/.test(e)) return "att-icon-med";
  return "att-icon-ref";
}

export function makeInlineSvg(paths, viewBox = "0 0 16 16", size = 13, strokeWidth = 1.9) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", String(strokeWidth));
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  for (const spec of paths) {
    const el = document.createElementNS(ns, spec.tag || "path");
    for (const [k, v] of Object.entries(spec)) {
      if (k === "tag") continue;
      el.setAttribute(k, String(v));
    }
    svg.appendChild(el);
  }
  return svg;
}

export function svgIcon(pathD, size = 15, strokeWidth = 2) {
  return makeInlineSvg([{ d: pathD }], "0 0 20 20", size, strokeWidth);
}

export function classifyFile(file) {
  const name = ((file && file.name) || "").toLowerCase();
  const mime = ((file && file.type) || "").toLowerCase();
  const extMatch = name.match(/\.([a-z0-9]{1,8})$/);
  const ext = extMatch ? extMatch[1].toUpperCase() : "FILE";

  if (mime.startsWith("image/") || /^(PNG|JPG|JPEG|WEBP|GIF|HEIC|AVIF|SVG)$/.test(ext)) {
    return { label: ext.slice(0, 4), cls: "", isImg: true };
  }
  if (ext === "PDF" || mime === "application/pdf") {
    return { label: "PDF", cls: "t-pdf", isImg: false };
  }
  if (/^(ZIP|RAR|7Z|TAR|GZ|TGZ|BZ2|XZ)$/.test(ext)) {
    return { label: ext.slice(0, 4), cls: "t-arc", isImg: false };
  }
  if (mime.startsWith("video/") || mime.startsWith("audio/") || /^(MP4|MOV|MKV|WEBM|AVI|MP3|M4A|WAV|OGG)$/.test(ext)) {
    return { label: ext.slice(0, 4), cls: "t-med", isImg: false };
  }
  if (/^(DOC|DOCX|XLS|XLSX|PPT|PPTX|CSV|MD|MARKDOWN|TXT|JSON|LOG|YML|YAML)$/.test(ext)) {
    return { label: ext.slice(0, 4), cls: "t-doc", isImg: false };
  }
  return { label: ext.slice(0, 4), cls: "", isImg: false };
}

export function utf8ByteLength(str) {
  return utf8Encoder.encode(str).length;
}

export function truncateUtf8Filename(safeName, maxBytes) {
  if (utf8ByteLength(safeName) <= maxBytes) return safeName;
  const dotIdx = safeName.lastIndexOf(".");
  let stem = safeName;
  let ext = "";
  if (dotIdx > 0 && dotIdx < safeName.length - 1) {
    const candidateExt = safeName.slice(dotIdx);
    const extBytes = utf8ByteLength(candidateExt);
    if (extBytes <= 32 && extBytes < maxBytes) {
      stem = safeName.slice(0, dotIdx);
      ext = candidateExt;
    }
  }
  const stemBudget = Math.max(1, maxBytes - utf8ByteLength(ext));
  let acc = "";
  let used = 0;
  for (const cp of Array.from(stem)) {
    const cpLen = utf8ByteLength(cp);
    if (used + cpLen > stemBudget) break;
    acc += cp;
    used += cpLen;
  }
  return (acc || "file") + ext;
}
