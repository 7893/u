const textEncoder = new TextEncoder();

function stripHeaderCtl(value) {
  return String(value || "").replace(/[\r\n\0]+/g, " ").trim();
}

function bytesToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return btoa(binary);
}

function wrapBase64(b64, lineLen = 76) {
  const lines = [];
  for (let i = 0; i < b64.length; i += lineLen) {
    lines.push(b64.slice(i, i + lineLen));
  }
  return lines.join("\r\n");
}

function encodeRfc2047(text) {
  const clean = stripHeaderCtl(text);
  if (!clean) return "";
  if (/^[\x20-\x7e]+$/.test(clean)) return clean;
  const b64 = bytesToBase64(textEncoder.encode(clean));
  return `=?UTF-8?B?${b64}?=`;
}

function sanitizeFilenameParam(name) {
  return stripHeaderCtl(name).replace(/[\\"]/g, "_") || "attachment";
}

function formatFilenameHeader(name) {
  const safe = sanitizeFilenameParam(name);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, "_") || "attachment";
  const encodedStar = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `filename="${asciiFallback}"; filename*=UTF-8''${encodedStar}`;
}

function normalizeEmailList(raw) {
  return stripHeaderCtl(raw)
    .split(/[\s,;]+/)
    .map((s) => s.trim())
    .filter((s) => s && !/[<>()[\]\\,;:\s"]/.test(s.replace(/@.*/, "")) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s))
    .slice(0, 12);
}

/**
 * Build an RFC 5322 draft `.eml` payload (with `X-Unsent: 1`) containing
 * a UTF-8 plain-text body and base64-encoded binary attachments.
 */
export function buildEmlDocument({ to = "", subject = "", body = "", files = [] }) {
  const boundary = `----=_Part_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const recipients = normalizeEmailList(to);
  const headers = [
    "MIME-Version: 1.0",
    "X-Unsent: 1",
    `Date: ${new Date().toUTCString()}`,
  ];
  if (recipients.length) {
    headers.push(`To: ${recipients.join(", ")}`);
  }
  headers.push(`Subject: ${encodeRfc2047(subject || "Shared Documents")}`);
  headers.push(`Content-Type: multipart/mixed; boundary="${boundary}"`);

  const normBody = String(body || "").replace(/\r?\n/g, "\r\n");
  const bodyB64 = wrapBase64(bytesToBase64(textEncoder.encode(normBody)));

  const parts = [
    [
      `--${boundary}`,
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      bodyB64,
    ].join("\r\n"),
  ];

  for (const file of files) {
    const mime = stripHeaderCtl(file.type) || "application/octet-stream";
    const fnameHdr = formatFilenameHeader(file.name);
    const bytes = file.bytes instanceof Uint8Array ? file.bytes : new Uint8Array(file.bytes || 0);
    parts.push(
      [
        `--${boundary}`,
        `Content-Type: ${mime}; ${fnameHdr}`,
        `Content-Disposition: attachment; ${fnameHdr}`,
        "Content-Transfer-Encoding: base64",
        "",
        wrapBase64(bytesToBase64(bytes)),
      ].join("\r\n")
    );
  }

  parts.push(`--${boundary}--`, "");
  return `${headers.join("\r\n")}\r\n\r\n${parts.join("\r\n")}`;
}
