import { buildEmlDocument } from "../lib/eml.mjs";

export function detectShareCapabilities(files = []) {
  const canShareText = typeof navigator !== "undefined" && typeof navigator.share === "function";
  let canShareFiles = false;
  if (canShareText && typeof navigator.canShare === "function" && files.length > 0 && files.every(Boolean)) {
    try {
      canShareFiles = navigator.canShare({ files });
    } catch (_) {
      canShareFiles = false;
    }
  }
  return { canShareText, canShareFiles };
}

export function triggerMailto({ to = "", subject = "", body = "" }) {
  const recipients = String(to || "")
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .join(",");
  // Keep URL query bounded cleanly for mail client compatibility.
  const clippedBody = String(body || "").slice(0, 1600);
  const params = [];
  if (subject) params.push(`subject=${encodeURIComponent(subject)}`);
  if (clippedBody) params.push(`body=${encodeURIComponent(clippedBody)}`);
  const href = `mailto:${encodeURIComponent(recipients).replaceAll("%40", "@").replaceAll("%2C", ",")}${params.length ? `?${params.join("&")}` : ""}`;
  const a = document.createElement("a");
  a.href = href;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function downloadEmlDraft({ to = "", subject = "", body = "", payloads = [] }) {
  const emlText = buildEmlDocument({ to, subject, body, files: payloads });
  const blob = new Blob([emlText], { type: "message/rfc822" });
  const baseName =
    String(subject || "email_draft")
      .replace(/[\\/:*?"<>|\r\n]+/g, "_")
      .trim()
      .slice(0, 64) || "email_draft";
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${baseName}.eml`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function triggerBatchDownloads(items = []) {
  items.forEach((item, index) => {
    setTimeout(() => {
      const a = document.createElement("a");
      a.href = item.dlHref;
      a.setAttribute("download", item.name);
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      a.remove();
    }, index * 220);
  });
}

export async function shareNativeEmail({ subject = "", body = "", files = [] }) {
  if (typeof navigator === "undefined" || typeof navigator.share !== "function") {
    throw new Error("UNSUPPORTED");
  }
  const shareData = files.length ? { files, title: subject, text: body } : { title: subject, text: body };
  await navigator.share(shareData);
}

export async function copyEmailCopy({ subject = "", body = "" }) {
  const full = `${subject}\n\n${body}`.trim();
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    await navigator.clipboard.writeText(full);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = full;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}
