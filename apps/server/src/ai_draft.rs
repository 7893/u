use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::config::AiConfig;

pub const CLIENT_ATTACH_LIMIT_BYTES: u64 = 25 * 1024 * 1024;
const DRAFT_CACHE_TTL_SECS: i64 = 900;
const MAX_TEXT_INSPECT_BYTES: usize = 4096;
const MAX_TEXT_EXCERPT_CHARS: usize = 800;
const MAX_IMAGE_HEADER_BYTES: usize = 65536;
const MAX_VISUAL_FILE_BYTES: u64 = 600 * 1024;
const MAX_PDF_INLINE_BYTES: u64 = 512 * 1024;
const MAX_TOTAL_VISUAL_BYTES: usize = 900 * 1024;
const MAX_VISUAL_PARTS: usize = 2;

static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, Serialize)]
pub struct ResolvedAttachmentMeta {
    pub kind: String,
    pub path: String,
    pub name: String,
    pub bytes: u64,
    pub batch_title: Option<String>,
    pub batch_date: Option<String>,
    pub desc: Option<String>,
    pub lang: Option<String>,
    pub pages: Option<u64>,
    #[serde(skip_serializing)]
    pub disk_path: Option<PathBuf>,
}

#[derive(Clone, Debug)]
pub struct VisualPart {
    pub name: String,
    pub mime: String,
    pub base64: String,
}

#[derive(Clone, Debug, Serialize)]
struct InspectedFileContext {
    source_kind: String,
    path: String,
    name: String,
    file_category: String,
    bytes: u64,
    size_human: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    dimensions: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    batch_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    batch_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    desc: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    lang: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pages: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_excerpt: Option<String>,
    visual_attached: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct DraftOutput {
    pub subject: String,
    pub body: String,
    pub source: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub total_bytes: u64,
    pub over_attach_limit: bool,
    pub attach_limit_bytes: u64,
}

#[derive(Clone, Debug)]
struct CachedDraft {
    created_at: i64,
    output: DraftOutput,
}

const QUOTA_COOLDOWN_SECS: i64 = 3600;
const TRANSIENT_COOLDOWN_SECS: i64 = 120;

#[derive(Default)]
pub struct DraftCache {
    entries: Mutex<HashMap<String, CachedDraft>>,
    cooldowns: Mutex<HashMap<String, i64>>,
}

impl DraftCache {
    pub fn get(&self, key: &str, now: i64) -> Option<DraftOutput> {
        let mut guard = self.entries.lock().ok()?;
        let hit = guard.get(key)?;
        if now - hit.created_at <= DRAFT_CACHE_TTL_SECS {
            let mut out = hit.output.clone();
            out.source = "cache".to_string();
            return Some(out);
        }
        guard.remove(key);
        None
    }

    pub fn insert(&self, key: String, output: DraftOutput, now: i64) {
        if let Ok(mut guard) = self.entries.lock() {
            if guard.len() > 256 {
                guard.retain(|_, v| now - v.created_at <= DRAFT_CACHE_TTL_SECS);
            }
            guard.insert(
                key,
                CachedDraft {
                    created_at: now,
                    output,
                },
            );
        }
    }

    pub fn is_cooled_down(&self, model_key: &str, now: i64) -> bool {
        let Ok(mut guard) = self.cooldowns.lock() else {
            return false;
        };
        if let Some(&until) = guard.get(model_key) {
            if now < until {
                return true;
            }
            guard.remove(model_key);
        }
        false
    }

    pub fn mark_cooldown(&self, model_key: String, until: i64) {
        if let Ok(mut guard) = self.cooldowns.lock() {
            guard.insert(model_key, until);
        }
    }
}

pub trait DraftTransport: Send + Sync {
    fn complete<'a>(
        &'a self,
        ai: &'a AiConfig,
        system_prompt: &'a str,
        user_prompt: &'a str,
        visuals: &'a [VisualPart],
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>>;
}

pub struct CurlDraftTransport;

fn sanitize_cfg_token(raw: &str) -> String {
    raw.chars()
        .filter(|c| !c.is_control() && *c != '"' && *c != '\\')
        .collect()
}

fn curl_binary() -> &'static str {
    if Path::new("/usr/local/bin/curl").is_file() {
        "/usr/local/bin/curl"
    } else if Path::new("/usr/bin/curl").is_file() {
        "/usr/bin/curl"
    } else {
        "curl"
    }
}

pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as usize;
        let b1 = *chunk.get(1).unwrap_or(&0) as usize;
        let b2 = *chunk.get(2).unwrap_or(&0) as usize;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[(triple >> 18) & 0x3f] as char);
        out.push(TABLE[(triple >> 12) & 0x3f] as char);
        if chunk.len() > 1 {
            out.push(TABLE[(triple >> 6) & 0x3f] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[triple & 0x3f] as char);
        } else {
            out.push('=');
        }
    }
    out
}

struct TempBodyFile {
    path: PathBuf,
}

impl TempBodyFile {
    fn write_json(bytes: &[u8]) -> Result<Self, String> {
        let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let path =
            std::env::temp_dir().join(format!("u_ai_body_{}_{}.json", std::process::id(), seq));
        #[cfg(unix)]
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&path)
                .map_err(|e| format!("create tmp body: {e}"))?;
            f.write_all(bytes)
                .map_err(|e| format!("write tmp body: {e}"))?;
        }
        #[cfg(not(unix))]
        {
            std::fs::write(&path, bytes).map_err(|e| format!("write tmp body: {e}"))?;
        }
        Ok(Self { path })
    }
}

impl Drop for TempBodyFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

#[derive(Deserialize)]
struct OpenAiChoiceMsg {
    content: Option<String>,
}

#[derive(Deserialize)]
struct OpenAiChoice {
    message: Option<OpenAiChoiceMsg>,
}

#[derive(Deserialize)]
struct OpenAiResponse {
    #[serde(default)]
    choices: Vec<OpenAiChoice>,
}

#[derive(Deserialize)]
struct GeminiPart {
    text: Option<String>,
}

#[derive(Deserialize)]
struct GeminiContent {
    #[serde(default)]
    parts: Vec<GeminiPart>,
}

#[derive(Deserialize)]
struct GeminiCandidate {
    content: Option<GeminiContent>,
}

#[derive(Deserialize)]
struct GeminiResponse {
    #[serde(default)]
    candidates: Vec<GeminiCandidate>,
}

pub fn build_provider_request(
    ai: &AiConfig,
    system_prompt: &str,
    user_prompt: &str,
    visuals: &[VisualPart],
) -> (String, serde_json::Value) {
    let has_images = visuals.iter().any(|v| v.mime.starts_with("image/"));
    if ai.provider == "gemini" {
        let active_model = if !visuals.is_empty() && !ai.vision_model.is_empty() {
            &ai.vision_model
        } else {
            &ai.model
        };
        let endpoint = if std::env::var("U_AI_ENDPOINT")
            .ok()
            .filter(|v| !v.is_empty())
            .is_some()
        {
            ai.endpoint.clone()
        } else {
            format!(
                "https://generativelanguage.googleapis.com/v1beta/models/{active_model}:generateContent"
            )
        };
        let mut parts = Vec::with_capacity(1 + visuals.len() * 2);
        parts.push(serde_json::json!({ "text": user_prompt }));
        for v in visuals {
            parts.push(serde_json::json!({ "text": format!("Attachment file: {}", v.name) }));
            parts.push(serde_json::json!({
                "inlineData": {
                    "mimeType": v.mime,
                    "data": v.base64
                }
            }));
        }
        let payload = serde_json::json!({
            "systemInstruction": { "parts": [{ "text": system_prompt }] },
            "contents": [{ "role": "user", "parts": parts }],
            "generationConfig": {
                "temperature": 0.25,
                "responseMimeType": "application/json"
            }
        });
        return (endpoint, payload);
    }

    // Qwen (DashScope OpenAI-compatible) & DeepSeek
    let supports_image_url = ai.provider == "qwen";
    let image_parts: Vec<&VisualPart> = visuals
        .iter()
        .filter(|v| v.mime.starts_with("image/"))
        .collect();
    let use_vision_model = supports_image_url && has_images && !ai.vision_model.is_empty();
    let model = if use_vision_model {
        &ai.vision_model
    } else {
        &ai.model
    };

    let user_content = if use_vision_model && !image_parts.is_empty() {
        let mut arr = Vec::with_capacity(1 + image_parts.len() * 2);
        for img in &image_parts {
            arr.push(
                serde_json::json!({ "type": "text", "text": format!("Image file: {}", img.name) }),
            );
            arr.push(serde_json::json!({
                "type": "image_url",
                "image_url": {
                    "url": format!("data:{};base64,{}", img.mime, img.base64)
                }
            }));
        }
        arr.push(serde_json::json!({ "type": "text", "text": user_prompt }));
        serde_json::Value::Array(arr)
    } else {
        serde_json::Value::String(user_prompt.to_string())
    };

    let mut payload = serde_json::json!({
        "model": model,
        "temperature": 0.25,
        "messages": [
            { "role": "system", "content": system_prompt },
            { "role": "user", "content": user_content }
        ]
    });
    if ai.provider == "qwen" {
        payload["enable_thinking"] = serde_json::json!(false);
    }
    if !use_vision_model {
        payload["response_format"] = serde_json::json!({ "type": "json_object" });
    }
    (ai.endpoint.clone(), payload)
}

fn extract_api_error(raw: &str) -> Option<String> {
    let val: serde_json::Value = serde_json::from_str(raw).ok()?;
    let err = val.get("error")?;
    let code = err
        .get("code")
        .and_then(|v| {
            v.as_str()
                .map(str::to_string)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
        })
        .unwrap_or_default();
    let status = err
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let msg = err
        .get("message")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    if code.is_empty() && status.is_empty() && msg.is_empty() {
        return None;
    }
    let tag = match (code.is_empty(), status.is_empty()) {
        (false, false) => format!("{code}/{status}"),
        (false, true) => code,
        (true, false) => status.to_string(),
        (true, true) => "error".to_string(),
    };
    Some(format!("api error [{tag}]: {msg}"))
}

impl DraftTransport for CurlDraftTransport {
    fn complete<'a>(
        &'a self,
        ai: &'a AiConfig,
        system_prompt: &'a str,
        user_prompt: &'a str,
        visuals: &'a [VisualPart],
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move {
            let api_key = ai
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "missing AI API key".to_string())?;

            let (target_url, payload) =
                build_provider_request(ai, system_prompt, user_prompt, visuals);
            let safe_url = sanitize_cfg_token(&target_url);
            let safe_key = sanitize_cfg_token(api_key);
            if !safe_url.starts_with("https://") && !safe_url.starts_with("http://") {
                return Err("invalid AI endpoint".to_string());
            }

            let body_bytes = serde_json::to_vec(&payload).map_err(|e| e.to_string())?;
            let tmp_body = TempBodyFile::write_json(&body_bytes)?;

            let is_gemini = ai.provider == "gemini";
            // Keep API key off argv and disk by supplying curl config strictly through stdin (-K -).
            let auth_header = if is_gemini {
                format!("header = \"x-goog-api-key: {safe_key}\"")
            } else {
                format!("header = \"Authorization: Bearer {safe_key}\"")
            };
            let curl_cfg = format!(
                "silent\nshow-error\nmax-time = {}\nurl = \"{}\"\n{}\nheader = \"Content-Type: application/json\"\n",
                ai.timeout_secs.clamp(2, 45),
                safe_url,
                auth_header
            );

            let mut child = Command::new(curl_binary())
                .arg("-X")
                .arg("POST")
                .arg("-K")
                .arg("-")
                .arg("--data-binary")
                .arg(format!("@{}", tmp_body.path.display()))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("spawn curl: {e}"))?;

            if let Some(mut stdin) = child.stdin.take() {
                stdin
                    .write_all(curl_cfg.as_bytes())
                    .await
                    .map_err(|e| format!("write curl cfg: {e}"))?;
                let _ = stdin.shutdown().await;
            }

            let out = child
                .wait_with_output()
                .await
                .map_err(|e| format!("wait curl: {e}"))?;
            drop(tmp_body);
            if !out.status.success() {
                let err_txt = String::from_utf8_lossy(&out.stderr);
                return Err(format!("curl failed ({}): {}", out.status, err_txt.trim()));
            }
            let raw = String::from_utf8_lossy(&out.stdout);
            if is_gemini {
                let parsed: GeminiResponse =
                    serde_json::from_str(&raw).map_err(|e| format!("gemini parse: {e}"))?;
                parsed
                    .candidates
                    .into_iter()
                    .find_map(|c| c.content)
                    .and_then(|c| c.parts.into_iter().find_map(|p| p.text))
                    .ok_or_else(|| {
                        extract_api_error(&raw)
                            .unwrap_or_else(|| "empty gemini response".to_string())
                    })
            } else {
                let parsed: OpenAiResponse =
                    serde_json::from_str(&raw).map_err(|e| format!("ai parse: {e}"))?;
                parsed
                    .choices
                    .into_iter()
                    .find_map(|c| c.message)
                    .and_then(|m| m.content)
                    .ok_or_else(|| {
                        extract_api_error(&raw).unwrap_or_else(|| "empty ai response".to_string())
                    })
            }
        })
    }
}

fn extension_lower(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(_, ext)| ext.trim().to_ascii_lowercase())
        .unwrap_or_default()
}

fn classify_file_category(name: &str) -> (&'static str, Option<&'static str>) {
    match extension_lower(name).as_str() {
        "png" => ("image", Some("image/png")),
        "jpg" | "jpeg" => ("image", Some("image/jpeg")),
        "webp" => ("image", Some("image/webp")),
        "gif" => ("image", Some("image/gif")),
        "bmp" => ("image", Some("image/bmp")),
        "svg" => ("image", None),
        "pdf" => ("pdf", Some("application/pdf")),
        "txt" | "md" | "markdown" | "csv" | "json" | "xml" | "yaml" | "yml" | "log" | "html"
        | "htm" => ("text", None),
        "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "rtf" => ("document", None),
        "zip" | "tar" | "gz" | "7z" | "rar" => ("archive", None),
        _ => ("other", None),
    }
}

pub fn detect_image_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    // PNG: 8-byte signature + IHDR width/height at offsets 16..24
    if bytes.len() >= 24 && &bytes[0..8] == b"\x89PNG\r\n\x1a\n" && &bytes[12..16] == b"IHDR" {
        let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
        let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // GIF: "GIF87a" / "GIF89a" + little-endian u16 w/h
    if bytes.len() >= 10 && (&bytes[0..6] == b"GIF87a" || &bytes[0..6] == b"GIF89a") {
        let w = u16::from_le_bytes([bytes[6], bytes[7]]) as u32;
        let h = u16::from_le_bytes([bytes[8], bytes[9]]) as u32;
        if w > 0 && h > 0 {
            return Some((w, h));
        }
    }
    // JPEG: scan SOF markers
    if bytes.len() >= 4 && bytes[0] == 0xff && bytes[1] == 0xd8 {
        let mut i = 2usize;
        while i + 9 < bytes.len() {
            if bytes[i] != 0xff {
                i += 1;
                continue;
            }
            let marker = bytes[i + 1];
            if marker == 0xff {
                i += 1;
                continue;
            }
            if marker == 0xd9 || marker == 0xda {
                break;
            }
            if marker == 0xc0 || marker == 0xc1 || marker == 0xc2 {
                let h = u16::from_be_bytes([bytes[i + 5], bytes[i + 6]]) as u32;
                let w = u16::from_be_bytes([bytes[i + 7], bytes[i + 8]]) as u32;
                if w > 0 && h > 0 {
                    return Some((w, h));
                }
                break;
            }
            if i + 4 >= bytes.len() {
                break;
            }
            let seg_len = u16::from_be_bytes([bytes[i + 2], bytes[i + 3]]) as usize;
            if seg_len < 2 {
                break;
            }
            i = i.saturating_add(2 + seg_len);
        }
    }
    // WebP RIFF container (VP8X / VP8 / VP8L)
    if bytes.len() >= 30 && &bytes[0..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        if &bytes[12..16] == b"VP8X" {
            let w = 1 + (u32::from_le_bytes([bytes[24], bytes[25], bytes[26], 0]));
            let h = 1 + (u32::from_le_bytes([bytes[27], bytes[28], bytes[29], 0]));
            return Some((w, h));
        }
        if &bytes[12..16] == b"VP8 " && &bytes[23..26] == b"\x9d\x01\x2a" {
            let w = (u16::from_le_bytes([bytes[26], bytes[27]]) & 0x3fff) as u32;
            let h = (u16::from_le_bytes([bytes[28], bytes[29]]) & 0x3fff) as u32;
            if w > 0 && h > 0 {
                return Some((w, h));
            }
        }
    }
    None
}

fn contains_internal_workflow_marker(text: &str) -> bool {
    let low = text.to_ascii_lowercase();
    [
        "已移去",
        "已移除",
        "移去",
        "移除",
        "已删除",
        "已删",
        "删去",
        "删除",
        "脱敏",
        "遮盖",
        "顺延",
        "重排",
        "签字",
        "签署",
        "审批",
        "内部备注",
        "内部处理",
        "removed",
        "redacted",
        "deleted",
        "trimmed",
        "re-sequenced",
        "resequenced",
        "renumbered",
        "signed by",
        "approved by",
        "internal note",
    ]
    .iter()
    .any(|marker| low.contains(marker))
}

/// Strip parenthetical internal editing/redaction/approval notes from metadata descriptions
/// so recipient-facing emails only describe the delivered file itself.
pub fn sanitize_public_desc(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut i = 0usize;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '(' || ch == '（' {
            let close = if ch == '(' { ')' } else { '）' };
            if let Some(rel_end) = chars[i + 1..].iter().position(|&c| c == close) {
                let end = i + 1 + rel_end;
                let inner: String = chars[i + 1..end].iter().collect();
                if contains_internal_workflow_marker(&inner) {
                    i = end + 1;
                    continue;
                }
            }
        }
        out.push(ch);
        i += 1;
    }
    let trimmed = out
        .trim()
        .trim_end_matches(['·', '-', '/', '；', ';', ','])
        .trim();
    if !trimmed.is_empty()
        && !raw.contains('(')
        && !raw.contains('（')
        && contains_internal_workflow_marker(trimmed)
    {
        return String::new();
    }
    trimmed.to_string()
}

fn sanitize_excerpt(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c == '\r' || c == '\t' {
                ' '
            } else if c == '\n' || !c.is_control() {
                c
            } else {
                ' '
            }
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(MAX_TEXT_EXCERPT_CHARS).collect())
}

fn extract_pdf_title_or_subject(bytes: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(bytes);
    let mut parts = Vec::new();
    for tag in ["/Title (", "/Subject ("] {
        if let Some(pos) = text.find(tag) {
            let rest = &text[pos + tag.len()..];
            if let Some(end) = rest.find(')') {
                let candidate = rest[..end].trim();
                if !candidate.is_empty()
                    && candidate.chars().all(|c| !c.is_control())
                    && candidate.len() <= 160
                {
                    parts.push(candidate.to_string());
                }
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" · "))
    }
}

async fn try_pdftotext(path: &Path) -> Option<String> {
    let bin = if Path::new("/usr/local/bin/pdftotext").is_file() {
        "/usr/local/bin/pdftotext"
    } else if Path::new("/usr/bin/pdftotext").is_file() {
        "/usr/bin/pdftotext"
    } else {
        return None;
    };
    let mut cmd = Command::new(bin);
    cmd.arg("-f")
        .arg("1")
        .arg("-l")
        .arg("1")
        .arg("-nopgbrk")
        .arg(path)
        .arg("-")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let out = tokio::time::timeout(std::time::Duration::from_secs(3), cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let slice = &out.stdout[..out.stdout.len().min(MAX_TEXT_INSPECT_BYTES)];
    sanitize_excerpt(&String::from_utf8_lossy(slice))
}

async fn inspect_attachments(
    ai: &AiConfig,
    items: &[ResolvedAttachmentMeta],
) -> (Vec<InspectedFileContext>, Vec<VisualPart>) {
    let mut inspected = Vec::with_capacity(items.len());
    let mut visuals = Vec::new();
    let mut visual_budget_used = 0usize;

    let provider_supports_images = ai.provider == "qwen" || ai.provider == "gemini";
    let provider_supports_pdf_inline = ai.provider == "gemini";
    let has_api_key = ai
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .is_some();

    for item in items {
        let (file_category, mime_opt) = classify_file_category(&item.name);
        let mut dimensions = None;
        let mut content_excerpt = None;
        let mut visual_attached = false;

        if let Some(ref disk_path) = item.disk_path {
            if file_category == "image" {
                if let Ok(mut f) = tokio::fs::File::open(disk_path).await {
                    use tokio::io::AsyncReadExt;
                    let mut head = vec![0u8; MAX_IMAGE_HEADER_BYTES];
                    if let Ok(n) = f.read(&mut head).await {
                        head.truncate(n);
                        if let Some((w, h)) = detect_image_dimensions(&head) {
                            dimensions = Some(format!("{w}x{h}"));
                        }
                    }
                }
                if has_api_key
                    && provider_supports_images
                    && visuals.len() < MAX_VISUAL_PARTS
                    && item.bytes > 0
                    && item.bytes <= MAX_VISUAL_FILE_BYTES
                {
                    if let Some(mime) = mime_opt {
                        if let Ok(raw) = tokio::fs::read(disk_path).await {
                            if visual_budget_used + raw.len() <= MAX_TOTAL_VISUAL_BYTES {
                                visual_budget_used += raw.len();
                                visuals.push(VisualPart {
                                    name: item.name.clone(),
                                    mime: mime.to_string(),
                                    base64: encode_base64(&raw),
                                });
                                visual_attached = true;
                            }
                        }
                    }
                }
            } else if file_category == "text" {
                if let Ok(mut f) = tokio::fs::File::open(disk_path).await {
                    use tokio::io::AsyncReadExt;
                    let mut buf = vec![0u8; MAX_TEXT_INSPECT_BYTES];
                    if let Ok(n) = f.read(&mut buf).await {
                        buf.truncate(n);
                        content_excerpt = sanitize_excerpt(&String::from_utf8_lossy(&buf));
                    }
                }
            } else if file_category == "pdf" {
                let has_rich_meta = item.batch_title.as_deref().is_some_and(|s| !s.is_empty())
                    || item.desc.as_deref().is_some_and(|s| !s.is_empty());
                if !has_rich_meta {
                    if let Some(txt) = try_pdftotext(disk_path).await {
                        content_excerpt = Some(txt);
                    } else if let Ok(mut f) = tokio::fs::File::open(disk_path).await {
                        use tokio::io::AsyncReadExt;
                        let mut head = vec![0u8; 16384];
                        if let Ok(n) = f.read(&mut head).await {
                            head.truncate(n);
                            content_excerpt = extract_pdf_title_or_subject(&head);
                        }
                    }
                    if !visual_attached
                        && content_excerpt.is_none()
                        && has_api_key
                        && provider_supports_pdf_inline
                        && visuals.len() < MAX_VISUAL_PARTS
                        && item.bytes > 0
                        && item.bytes <= MAX_PDF_INLINE_BYTES
                    {
                        if let Ok(raw) = tokio::fs::read(disk_path).await {
                            if visual_budget_used + raw.len() <= MAX_TOTAL_VISUAL_BYTES {
                                visual_budget_used += raw.len();
                                visuals.push(VisualPart {
                                    name: item.name.clone(),
                                    mime: "application/pdf".to_string(),
                                    base64: encode_base64(&raw),
                                });
                                visual_attached = true;
                            }
                        }
                    }
                }
            }
        }

        let clean_batch_title = item
            .batch_title
            .as_deref()
            .map(sanitize_public_desc)
            .filter(|s| !s.is_empty());
        let clean_desc = item
            .desc
            .as_deref()
            .map(sanitize_public_desc)
            .filter(|s| !s.is_empty());

        inspected.push(InspectedFileContext {
            source_kind: item.kind.clone(),
            path: item.path.clone(),
            name: item.name.clone(),
            file_category: file_category.to_string(),
            bytes: item.bytes,
            size_human: format_bytes_human(item.bytes),
            dimensions,
            batch_title: clean_batch_title,
            batch_date: item.batch_date.clone(),
            desc: clean_desc,
            lang: item.lang.clone(),
            pages: item.pages,
            content_excerpt,
            visual_attached,
        });
    }

    (inspected, visuals)
}

fn humanize_filename(raw: &str) -> String {
    let stem = raw
        .rsplit_once('.')
        .map(|(s, _)| s)
        .unwrap_or(raw)
        .replace(['_', '-'], " ");
    stem.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn format_bytes_human(n: u64) -> String {
    if n < 1024 {
        format!("{n} B")
    } else if n < 1_048_576 {
        format!("{:.1} KB", n as f64 / 1024.0)
    } else if n < 1_073_741_824 {
        format!("{:.1} MB", n as f64 / 1_048_576.0)
    } else {
        format!("{:.2} GB", n as f64 / 1_073_741_824.0)
    }
}

pub fn build_fallback_draft(
    items: &[ResolvedAttachmentMeta],
    total_bytes: u64,
    over_attach_limit: bool,
) -> DraftOutput {
    let all_images = !items.is_empty()
        && items
            .iter()
            .all(|i| classify_file_category(&i.name).0 == "image");
    let batch_titles: Vec<String> = items
        .iter()
        .filter_map(|i| i.batch_title.as_deref())
        .map(sanitize_public_desc)
        .filter(|s| !s.is_empty())
        .fold(Vec::new(), |mut acc, t| {
            if !acc.contains(&t) {
                acc.push(t);
            }
            acc
        });

    let subject = if items.len() == 1 {
        let item = &items[0];
        let clean = humanize_filename(&item.name);
        if let Some(bt) = batch_titles.first() {
            format!("{clean} ({bt})")
        } else if all_images {
            format!("{clean} | 图片分享")
        } else {
            clean
        }
    } else if batch_titles.len() == 1 {
        format!("{} ({} files)", batch_titles[0], items.len())
    } else if all_images {
        let first = humanize_filename(&items[0].name);
        format!("{first} & {} images | 图片分享", items.len() - 1)
    } else {
        let first = humanize_filename(&items[0].name);
        format!("{first} & {} related files | 共享文件", items.len() - 1)
    };

    let mut en_lines = Vec::with_capacity(items.len());
    let mut zh_lines = Vec::with_capacity(items.len());
    for (idx, item) in items.iter().enumerate() {
        let sz = format_bytes_human(item.bytes);
        let pg_en = item
            .pages
            .filter(|&p| p > 0)
            .map(|p| format!(", {p} pp."))
            .unwrap_or_default();
        let pg_zh = item
            .pages
            .filter(|&p| p > 0)
            .map(|p| format!("，{p} 页"))
            .unwrap_or_default();
        let clean_desc = item
            .desc
            .as_deref()
            .map(sanitize_public_desc)
            .filter(|s| !s.is_empty());
        let desc_suffix = clean_desc
            .as_deref()
            .map(|d| format!(" — {d}"))
            .unwrap_or_default();
        en_lines.push(format!(
            "{}. {}{pg_en} ({sz}){desc_suffix}",
            idx + 1,
            item.name
        ));
        zh_lines.push(format!(
            "{}. {}{pg_zh}（{sz}）{desc_suffix}",
            idx + 1,
            item.name
        ));
    }

    let noun_en = if all_images {
        if items.len() == 1 {
            "image"
        } else {
            "images"
        }
    } else if items.len() == 1 {
        "file"
    } else {
        "files"
    };
    let noun_zh = if all_images { "图片" } else { "文件" };

    let en_intro = if over_attach_limit {
        format!(
            "Hi,\n\nPlease find the {noun_en} details below for retrieval from the shared space (total size {} exceeds standard email attachment limits):\n\n{}\n\nBest regards,",
            format_bytes_human(total_bytes),
            en_lines.join("\n")
        )
    } else {
        format!(
            "Hi,\n\nPlease find attached the following {noun_en}:\n\n{}\n\nPlease let me know if you need anything else.\n\nBest regards,",
            en_lines.join("\n")
        )
    };

    let zh_intro = if over_attach_limit {
        format!(
            "您好：\n\n以下{noun_zh}总计 {}，超过常规邮件附件上限，请通过安全共享空间获取下载：\n\n{}\n\n祝好！",
            format_bytes_human(total_bytes),
            zh_lines.join("\n")
        )
    } else {
        format!(
            "您好：\n\n随信附上以下{noun_zh}请查收：\n\n{}\n\n如有需要请随时沟通。\n\n祝好！",
            zh_lines.join("\n")
        )
    };

    let body = format!("{en_intro}\n\n---\n\n{zh_intro}");

    DraftOutput {
        subject,
        body,
        source: "fallback".to_string(),
        model: None,
        total_bytes,
        over_attach_limit,
        attach_limit_bytes: CLIENT_ATTACH_LIMIT_BYTES,
    }
}

#[derive(Deserialize)]
struct LlmJsonDraft {
    subject: Option<String>,
    body: Option<String>,
}

pub fn parse_llm_draft(raw: &str) -> Option<(String, String)> {
    let trimmed = raw.trim();
    let unwrapped = if let Some(rest) = trimmed.strip_prefix("```") {
        let rest = rest.strip_prefix("json").unwrap_or(rest).trim();
        rest.strip_suffix("```").unwrap_or(rest).trim()
    } else {
        trimmed
    };
    let parsed: LlmJsonDraft = serde_json::from_str(unwrapped).ok().or_else(|| {
        let start = unwrapped.find('{')?;
        let end = unwrapped.rfind('}')?;
        serde_json::from_str(&unwrapped[start..=end]).ok()
    })?;
    let subject = parsed
        .subject?
        .replace(['\r', '\n'], " ")
        .trim()
        .chars()
        .take(180)
        .collect::<String>();
    let body = parsed.body?.replace("\r\n", "\n").trim().to_string();
    if subject.is_empty() || body.is_empty() {
        return None;
    }
    Some((subject, body))
}

pub fn build_cache_key(
    provider: &str,
    space_id: &str,
    items: &[ResolvedAttachmentMeta],
    over_limit: bool,
) -> String {
    let mut keys: Vec<String> = items
        .iter()
        .map(|i| format!("{}:{}:{}", i.kind, i.path, i.bytes))
        .collect();
    keys.sort();
    format!(
        "{provider}|{space_id}|{}|{}",
        if over_limit { 1 } else { 0 },
        keys.join(",")
    )
}

fn build_email_prompts(
    inspected: &[InspectedFileContext],
    total_bytes: u64,
    over_attach_limit: bool,
) -> (&'static str, String) {
    let system_prompt = "You are a sharp, thoughtful email assistant drafting concise, ready-to-send emails strictly tailored to the final delivered files.\n\
Always respond ONLY with valid JSON: {\"subject\": \"...\", \"body\": \"...\"}.\n\
Critical Rules:\n\
1. DESCRIBE ONLY THE DELIVERED FILE ITSELF: Summarize objectively what each attached file is (document/file type, topic, identifiers, file size, and page count/dimensions when present) based strictly on the provided metadata, content_excerpt, or attached visual content.\n\
   - If the attachment is an image, photo, artwork, design, or screenshot (file_category = \"image\"), describe what is genuinely shown (if visual_attached is true) or its filename/dimensions/size concisely without inventing business or unrelated context.\n\
   - For documents, notes, spreadsheets, code, or archives, summarize ONLY what the file itself is about.\n\
2. NEVER MENTION INTERNAL PREPARATION, EDITING, OR APPROVAL PROCESSES:\n\
   - Strictly omit any notes about how the file was edited, redacted, cropped, or prepared (e.g., removed pages, deleted items/countries, re-numbered sections, internal sign-offs/signatures/approvals, or internal workflow history). The sender will add process or sign-off notes manually if needed.\n\
3. STRICT LANGUAGE & SECTION ORDER:\n\
   - Default (English, Chinese, mixed EN/ZH, or language-neutral attachments): write STRICTLY bilingual — natural English section FIRST, then a blank line and \"---\", then the corresponding natural Simplified Chinese section LAST.\n\
   - Third language present in attachment (e.g., Italian, Japanese, Korean, French, German, Spanish, etc., in filename, content_excerpt, metadata, or visible image text): write STRICTLY trilingual in exact order — English FIRST, then \"---\", then that attachment's third language SECOND, then \"---\", then Simplified Chinese LAST.\n\
   - Never repeat English twice and never omit English or Simplified Chinese.\n\
4. Subject: Transform raw filenames (removing upload timestamps/hex prefixes/underscores) into a clear, natural title reflecting what is being shared (optionally with a concise English | 中文 suffix).\n\
5. Body: Keep each language section concise, clearly list the attached filenames with helpful objective file attributes (such as size_human and pages/dimensions when available), and never fabricate details. If over_attach_limit is true, state clearly in every included language section that the total size exceeds email attachment limits and ask the recipient to download from the shared space.";

    let meta_json = serde_json::json!({
        "total_bytes": total_bytes,
        "total_human": format_bytes_human(total_bytes),
        "over_attach_limit": over_attach_limit,
        "files": inspected,
    });
    let user_prompt = format!(
        "Draft a concise, natural email JSON (default bilingual English then Simplified Chinese; or English -> other detected attachment language -> Simplified Chinese) grounded in these attached files:\n{meta_json}"
    );
    (system_prompt, user_prompt)
}

fn is_quota_or_permanent_error(err: &str) -> bool {
    let low = err.to_ascii_lowercase();
    [
        "freetieronly",
        "allocationquota",
        "quota",
        "arrearage",
        "model_not_found",
        "model not exist",
        "invalid_api_key",
        "unauthorized",
        "permission_denied",
        "[401",
        "[403",
        "[404",
    ]
    .iter()
    .any(|needle| low.contains(needle))
}

fn push_unique(out: &mut Vec<String>, candidate: &str) {
    let trimmed = candidate.trim();
    if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
        out.push(trimmed.to_string());
    }
}

fn build_attempt_configs(ai: &AiConfig, has_images: bool) -> Vec<AiConfig> {
    let mut attempts = Vec::new();
    let has_primary_key = ai
        .api_key
        .as_deref()
        .map(str::trim)
        .is_some_and(|s| !s.is_empty());

    if has_primary_key {
        let use_vision = has_images && (ai.provider == "qwen" || ai.provider == "gemini");
        let mut models = Vec::new();
        if use_vision {
            for m in &ai.free_vision_models {
                push_unique(&mut models, m);
            }
            for m in &ai.paid_vision_models {
                push_unique(&mut models, m);
            }
            if models.is_empty() {
                push_unique(&mut models, &ai.vision_model);
            }
        } else {
            for m in &ai.free_models {
                push_unique(&mut models, m);
            }
            for m in &ai.paid_models {
                push_unique(&mut models, m);
            }
            if models.is_empty() {
                push_unique(&mut models, &ai.model);
            }
        }

        for m in models {
            attempts.push(AiConfig {
                provider: ai.provider.clone(),
                api_key: ai.api_key.clone(),
                model: m.clone(),
                vision_model: m,
                endpoint: ai.endpoint.clone(),
                timeout_secs: ai.timeout_secs,
                free_models: Vec::new(),
                paid_models: Vec::new(),
                free_vision_models: Vec::new(),
                paid_vision_models: Vec::new(),
                fallback_targets: Vec::new(),
            });
        }
    }

    for fb in &ai.fallback_targets {
        if fb.api_key.trim().is_empty() {
            continue;
        }
        let use_vision = has_images && (fb.provider == "qwen" || fb.provider == "gemini");
        let chosen = if use_vision {
            &fb.vision_model
        } else {
            &fb.model
        };
        if chosen.trim().is_empty() {
            continue;
        }
        attempts.push(AiConfig {
            provider: fb.provider.clone(),
            api_key: Some(fb.api_key.clone()),
            model: chosen.clone(),
            vision_model: chosen.clone(),
            endpoint: fb.endpoint.clone(),
            timeout_secs: ai.timeout_secs,
            free_models: Vec::new(),
            paid_models: Vec::new(),
            free_vision_models: Vec::new(),
            paid_vision_models: Vec::new(),
            fallback_targets: Vec::new(),
        });
    }

    attempts
}

pub async fn generate_email_draft(
    ai: &AiConfig,
    cache: &DraftCache,
    transport: &dyn DraftTransport,
    space_id: &str,
    items: &[ResolvedAttachmentMeta],
    total_bytes: u64,
    now: i64,
) -> DraftOutput {
    let over_attach_limit = total_bytes > CLIENT_ATTACH_LIMIT_BYTES;
    let cache_key = build_cache_key(&ai.provider, space_id, items, over_attach_limit);
    if let Some(hit) = cache.get(&cache_key, now) {
        return hit;
    }

    let (inspected, visuals) = inspect_attachments(ai, items).await;
    let has_images = visuals.iter().any(|v| v.mime.starts_with("image/"));
    let all_attempts = build_attempt_configs(ai, has_images);
    if all_attempts.is_empty() {
        return build_fallback_draft(items, total_bytes, over_attach_limit);
    }

    let (system_prompt, user_prompt) =
        build_email_prompts(&inspected, total_bytes, over_attach_limit);

    let mut active_attempts: Vec<AiConfig> = all_attempts
        .iter()
        .filter(|cand| {
            let key = format!("{}:{}", cand.provider, cand.model);
            !cache.is_cooled_down(&key, now)
        })
        .cloned()
        .collect();
    if active_attempts.is_empty() {
        if let Some(last) = all_attempts.last() {
            active_attempts.push(last.clone());
        }
    }

    for cand in &active_attempts {
        let model_key = format!("{}:{}", cand.provider, cand.model);
        match transport
            .complete(cand, system_prompt, &user_prompt, &visuals)
            .await
        {
            Ok(raw) => {
                if let Some((subject, body)) = parse_llm_draft(&raw) {
                    eprintln!(
                        "ai_draft ok: provider={} model={}",
                        cand.provider, cand.model
                    );
                    let output = DraftOutput {
                        subject,
                        body,
                        source: cand.provider.clone(),
                        model: Some(cand.model.clone()),
                        total_bytes,
                        over_attach_limit,
                        attach_limit_bytes: CLIENT_ATTACH_LIMIT_BYTES,
                    };
                    cache.insert(cache_key, output.clone(), now);
                    return output;
                }
                eprintln!(
                    "ai_draft parse fallback ({}:{}): invalid JSON payload",
                    cand.provider, cand.model
                );
                cache.mark_cooldown(model_key, now + TRANSIENT_COOLDOWN_SECS);
            }
            Err(err) => {
                let ttl = if is_quota_or_permanent_error(&err) {
                    QUOTA_COOLDOWN_SECS
                } else {
                    TRANSIENT_COOLDOWN_SECS
                };
                eprintln!(
                    "ai_draft attempt failed ({}:{}, cooldown={}s): {}",
                    cand.provider, cand.model, ttl, err
                );
                cache.mark_cooldown(model_key, now + ttl);
            }
        }
    }

    build_fallback_draft(items, total_bytes, over_attach_limit)
}
