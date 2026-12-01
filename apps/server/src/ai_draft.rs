use std::collections::HashMap;
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::process::Stdio;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::config::AiConfig;

pub const CLIENT_ATTACH_LIMIT_BYTES: u64 = 25 * 1024 * 1024;
const DRAFT_CACHE_TTL_SECS: i64 = 900;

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
}

#[derive(Clone, Debug, Serialize)]
pub struct DraftOutput {
    pub subject: String,
    pub body: String,
    pub source: String,
    pub total_bytes: u64,
    pub over_attach_limit: bool,
    pub attach_limit_bytes: u64,
}

#[derive(Clone, Debug)]
struct CachedDraft {
    created_at: i64,
    output: DraftOutput,
}

#[derive(Default)]
pub struct DraftCache {
    entries: Mutex<HashMap<String, CachedDraft>>,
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
}

pub trait DraftTransport: Send + Sync {
    fn complete<'a>(
        &'a self,
        ai: &'a AiConfig,
        system_prompt: &'a str,
        user_prompt: &'a str,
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

impl DraftTransport for CurlDraftTransport {
    fn complete<'a>(
        &'a self,
        ai: &'a AiConfig,
        system_prompt: &'a str,
        user_prompt: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
        Box::pin(async move {
            let api_key = ai
                .api_key
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| "missing AI API key".to_string())?;

            let safe_url = sanitize_cfg_token(&ai.endpoint);
            let safe_key = sanitize_cfg_token(api_key);
            if !safe_url.starts_with("https://") && !safe_url.starts_with("http://") {
                return Err("invalid AI endpoint".to_string());
            }

            let is_gemini = ai.provider == "gemini";
            let payload = if is_gemini {
                serde_json::json!({
                    "systemInstruction": { "parts": [{ "text": system_prompt }] },
                    "contents": [{ "role": "user", "parts": [{ "text": user_prompt }] }],
                    "generationConfig": {
                        "temperature": 0.25,
                        "responseMimeType": "application/json"
                    }
                })
            } else {
                serde_json::json!({
                    "model": ai.model,
                    "temperature": 0.25,
                    "response_format": { "type": "json_object" },
                    "messages": [
                        { "role": "system", "content": system_prompt },
                        { "role": "user", "content": user_prompt }
                    ]
                })
            };
            let body_json = serde_json::to_string(&payload).map_err(|e| e.to_string())?;

            // Keep API key off argv completely by supplying curl config through stdin (-K -).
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
                .arg("--data-raw")
                .arg(&body_json)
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
                    .ok_or_else(|| "empty gemini response".to_string())
            } else {
                let parsed: OpenAiResponse =
                    serde_json::from_str(&raw).map_err(|e| format!("deepseek parse: {e}"))?;
                parsed
                    .choices
                    .into_iter()
                    .find_map(|c| c.message)
                    .and_then(|m| m.content)
                    .ok_or_else(|| "empty deepseek response".to_string())
            }
        })
    }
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
    let batch_titles: Vec<String> =
        items
            .iter()
            .filter_map(|i| i.batch_title.clone())
            .fold(Vec::new(), |mut acc, t| {
                if !acc.contains(&t) {
                    acc.push(t);
                }
                acc
            });

    let subject = if items.len() == 1 {
        let item = &items[0];
        let clean = humanize_filename(&item.name);
        if let Some(bt) = &item.batch_title {
            format!("{clean} ({bt})")
        } else {
            clean
        }
    } else if batch_titles.len() == 1 {
        format!("{} ({} files)", batch_titles[0], items.len())
    } else {
        let first = humanize_filename(&items[0].name);
        format!(
            "{first} & {} related documents | 相关文档交付",
            items.len() - 1
        )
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
        let desc_suffix = item
            .desc
            .as_deref()
            .filter(|s| !s.is_empty())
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

    let en_intro = if over_attach_limit {
        format!(
            "Dear Colleagues,\n\nPlease find the document list below for your review and retrieval from our secure file portal (total size {} exceeds standard direct email attachment limits):\n\n{}\n\nBest regards,",
            format_bytes_human(total_bytes),
            en_lines.join("\n")
        )
    } else {
        format!(
            "Dear Colleagues,\n\nPlease find attached the following {} for your review:\n\n{}\n\nShould you require any additional information, please let us know.\n\nBest regards,",
            if items.len() == 1 { "document" } else { "documents" },
            en_lines.join("\n")
        )
    };

    let zh_intro = if over_attach_limit {
        format!(
            "您好：\n\n以下文件清单供查收（总计 {}，超过常规邮件附件上限，请通过安全共享空间获取下载）：\n\n{}\n\n顺颂商祺！",
            format_bytes_human(total_bytes),
            zh_lines.join("\n")
        )
    } else {
        format!(
            "您好：\n\n随信附上以下{}供查阅：\n\n{}\n\n如有任何需要补充的信息，请随时联系。\n\n顺颂商祺！",
            if items.len() == 1 { "文件" } else { "文件材料" },
            zh_lines.join("\n")
        )
    };

    DraftOutput {
        subject,
        body: format!("{en_intro}\n\n---\n\n{zh_intro}"),
        source: "fallback".to_string(),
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
    let parsed: LlmJsonDraft = serde_json::from_str(unwrapped).ok()?;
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
        "{space_id}|{}|{}",
        if over_limit { 1 } else { 0 },
        keys.join(",")
    )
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
    let cache_key = build_cache_key(space_id, items, over_attach_limit);
    if let Some(hit) = cache.get(&cache_key, now) {
        return hit;
    }

    if ai
        .api_key
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        return build_fallback_draft(items, total_bytes, over_attach_limit);
    }

    let system_prompt = "You are an expert Pharmaceutical Regulatory Affairs (RA) & GMP QA assistant drafting formal bilingual document-sharing emails.\n\
Always respond ONLY with valid JSON: {\"subject\": \"...\", \"body\": \"...\"}.\n\
Rules:\n\
1. Subject: Transform raw filenames (removing upload dates/hex prefixes/underscores) into a concise, polished, scannable title that clearly identifies product/dossier/batch numbers (e.g., \"Ambroxol HCl 10 mg/spray (Batches 25559Z & 25560Z) – GMP Release Certificate & COA\"). Include a short bilingual suffix or clear dual reference when helpful.\n\
2. Body: STRICTLY bilingual — write the polished professional English section FIRST, then a blank line and \"---\", then the corresponding concise professional Chinese section.\n\
3. List all selected files clearly with clean names/descriptions and batch numbers without inventing any facts, numbers, or claims not present in the metadata.\n\
4. If over_attach_limit is true, explicitly state in both English and Chinese that total size exceeds email attachment limits and instruct the recipient to retrieve the files via the portal link.";

    let meta_json = serde_json::json!({
        "total_bytes": total_bytes,
        "total_human": format_bytes_human(total_bytes),
        "over_attach_limit": over_attach_limit,
        "files": items,
    });
    let user_prompt = format!("Draft the email JSON for these verified files:\n{meta_json}");

    match transport.complete(ai, system_prompt, &user_prompt).await {
        Ok(raw) => {
            if let Some((subject, body)) = parse_llm_draft(&raw) {
                let output = DraftOutput {
                    subject,
                    body,
                    source: ai.provider.clone(),
                    total_bytes,
                    over_attach_limit,
                    attach_limit_bytes: CLIENT_ATTACH_LIMIT_BYTES,
                };
                cache.insert(cache_key, output.clone(), now);
                output
            } else {
                build_fallback_draft(items, total_bytes, over_attach_limit)
            }
        }
        Err(_) => build_fallback_draft(items, total_bytes, over_attach_limit),
    }
}
