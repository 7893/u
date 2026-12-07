use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const DEFAULT_QWEN_FREE_MODELS: &[&str] = &[
    "qwen3.8-flash",
    "qwen3.7-flash",
    "qwen3.6-flash",
    "qwen3.5-flash",
    "qwen-flash",
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.5-plus",
    "qwen-plus",
    "qwen3.8-27b",
    "qwen3.6-35b-a3b",
    "qwen3.5-122b-a10b",
    "qwen3.5-397b-a17b",
];

const DEFAULT_QWEN_PAID_MODELS: &[&str] = &["qwen3.8-max", "qwen4-max", "qwen-max", "qwen-plus"];

const DEFAULT_QWEN_FREE_VISION_MODELS: &[&str] = &[
    "qwen3-vl-plus",
    "qwen3.8-flash",
    "qwen3.7-flash",
    "qwen3.6-flash",
    "qwen3.5-flash",
    "qwen3.7-plus",
    "qwen3.6-plus",
    "qwen3.5-plus",
    "qwen3.8-omni-flash",
];

const DEFAULT_QWEN_PAID_VISION_MODELS: &[&str] = &["qwen3.8-max", "qwen3.7-plus", "qwen3-vl-plus"];

fn dedup_preserve_order(items: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if !trimmed.is_empty() && !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
    }
    out
}

fn parse_csv_list(raw: Option<String>) -> Option<Vec<String>> {
    let val = raw?;
    let parsed = dedup_preserve_order(val.split(',').map(str::to_string));
    if parsed.is_empty() {
        None
    } else {
        Some(parsed)
    }
}

#[derive(Clone, Debug)]
pub struct SpaceConfig {
    pub id: String,
    pub label: String,
    pub pass_sha256: String,
    pub deliverables_dir: PathBuf,
    pub inbox_dir: PathBuf,
    pub manifest_path: PathBuf,
    pub internal_files_prefix: String,
    pub internal_view_prefix: String,
    pub internal_inbox_files_prefix: String,
    pub internal_inbox_view_prefix: String,
}

#[derive(Clone, Debug)]
pub struct AdminConfig {
    pub label: String,
    pub pass_sha256: Option<String>,
}

#[derive(Clone, Debug)]
pub struct AiFallbackTarget {
    pub provider: String,
    pub api_key: String,
    pub model: String,
    pub vision_model: String,
    pub endpoint: String,
}

#[derive(Clone, Debug, Default)]
pub struct AiConfig {
    pub provider: String,
    pub api_key: Option<String>,
    pub model: String,
    pub vision_model: String,
    pub endpoint: String,
    pub timeout_secs: u64,
    pub free_models: Vec<String>,
    pub paid_models: Vec<String>,
    pub free_vision_models: Vec<String>,
    pub paid_vision_models: Vec<String>,
    pub fallback_targets: Vec<AiFallbackTarget>,
}

#[derive(Clone, Debug)]
pub struct Config {
    pub bind_addr: String,
    pub public_dir: PathBuf,
    pub db_path: PathBuf,
    pub stats_seed_path: PathBuf,
    pub max_upload_bytes: u64,
    pub max_inbox_bytes: u64,
    pub session_ttl_secs: i64,
    pub session_secret: Vec<u8>,
    pub default_space: String,
    pub admin: AdminConfig,
    pub ai: AiConfig,
    pub spaces: Vec<SpaceConfig>,
}

#[derive(Deserialize)]
struct RawSpacesFile {
    default_space: Option<String>,
    admin: Option<RawAdmin>,
    #[serde(default)]
    spaces: Vec<RawSpace>,
}

#[derive(Deserialize)]
struct RawAdmin {
    label: Option<String>,
    pass_sha256: Option<String>,
}

#[derive(Deserialize)]
struct RawSpace {
    id: String,
    label: Option<String>,
    pass_sha256: String,
    deliverables_dir: Option<String>,
    inbox_dir: Option<String>,
    manifest_path: Option<String>,
    internal_files_prefix: Option<String>,
    internal_view_prefix: Option<String>,
    internal_inbox_files_prefix: Option<String>,
    internal_inbox_view_prefix: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PublicSpaceSummary {
    pub id: String,
    pub label: String,
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    bytes_to_hex(&hasher.finalize())
}

pub fn bytes_to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

pub fn hex_to_bytes(s: &str) -> Option<Vec<u8>> {
    let s = s.trim();
    if !s.len().is_multiple_of(2) || s.is_empty() {
        return None;
    }
    let mut out = Vec::with_capacity(s.len() / 2);
    let raw = s.as_bytes();
    for pair in raw.as_chunks::<2>().0 {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Some(out)
}

pub fn parse_env_file(path: &Path) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Ok(content) = fs::read_to_string(path) else {
        return map;
    };
    for raw in content.lines() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let mut val = v.trim();
        if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            val = &val[1..val.len() - 1];
        }
        map.insert(key.to_string(), val.to_string());
    }
    map
}

fn read_or_create_secret(root: &Path, env_val: Option<String>) -> Vec<u8> {
    if let Some(raw) = env_val.filter(|s| !s.trim().is_empty()) {
        if let Some(decoded) = hex_to_bytes(&raw) {
            if decoded.len() >= 16 {
                return decoded;
            }
        }
        return raw.into_bytes();
    }

    for candidate in [
        root.join("etc").join("session.secret"),
        root.join("data").join("db").join("session.secret"),
    ] {
        if let Ok(existing) = fs::read_to_string(&candidate) {
            if let Some(decoded) = hex_to_bytes(&existing) {
                if decoded.len() >= 16 {
                    return decoded;
                }
            }
        }
    }

    let secret_path = root.join("data").join("db").join("session.secret");

    let mut buf = [0u8; 32];
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        use std::io::Read;
        let _ = f.read_exact(&mut buf);
    } else {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(1);
        buf[..16].copy_from_slice(&now.to_le_bytes());
    }
    let hex = bytes_to_hex(&buf);
    if let Some(parent) = secret_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        if let Ok(mut f) = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&secret_path)
        {
            let _ = f.write_all(hex.as_bytes());
        }
    }
    buf.to_vec()
}

fn is_valid_space_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 32
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
}

impl Config {
    pub fn load_from_env() -> Result<Self, String> {
        let mut cli_root: Option<PathBuf> = None;
        let mut cli_listen: Option<String> = None;
        let mut args = std::env::args().skip(1);
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--root" => cli_root = args.next().map(PathBuf::from),
                "--listen" => cli_listen = args.next(),
                _ => {}
            }
        }
        let root = cli_root.unwrap_or_else(|| {
            std::env::var("U_ROOT")
                .map(PathBuf::from)
                .unwrap_or_else(|_| PathBuf::from("/var/www/u"))
        });
        let mut cfg = Self::load_with_root(root)?;
        if let Some(addr) = cli_listen.filter(|s| !s.is_empty()) {
            cfg.bind_addr = addr;
        }
        Ok(cfg)
    }

    pub fn load_with_root(root: PathBuf) -> Result<Self, String> {
        let mut merged_env = HashMap::new();
        for candidate in [
            root.join("etc").join("u.env"),
            root.join("etc").join("u_auth.env"),
        ] {
            for (k, v) in parse_env_file(&candidate) {
                merged_env.insert(k, v);
            }
        }
        let get_val = |name: &str| -> Option<String> {
            std::env::var(name)
                .ok()
                .filter(|v| !v.is_empty())
                .or_else(|| merged_env.get(name).cloned().filter(|v| !v.is_empty()))
        };

        let bind_addr = get_val("U_BACKEND_BIND").unwrap_or_else(|| "127.0.0.1:19206".to_string());
        let db_path = get_val("U_DB_PATH")
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("data").join("db").join("u.db"));
        let stats_seed_path = get_val("U_STATS_SEED")
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("public").join("stats.json"));
        let max_upload_bytes = get_val("U_MAX_UPLOAD_BYTES")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(2 * 1024 * 1024 * 1024);
        let max_inbox_bytes = get_val("U_MAX_INBOX_BYTES")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(4 * 1024 * 1024 * 1024);
        let session_ttl_secs = get_val("U_SESSION_TTL_SECS")
            .and_then(|v| v.parse::<i64>().ok())
            .filter(|&v| v >= 60)
            .unwrap_or(7 * 24 * 3600);
        let gate_prefix = get_val("U_GATE_PREFIX").unwrap_or_else(|| "u-gate".to_string());
        let session_secret = read_or_create_secret(&root, get_val("U_SESSION_SECRET"));

        let spaces_path = get_val("U_SPACES_FILE")
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("etc").join("spaces.json"));

        let mut admin = AdminConfig {
            label: "管理员".to_string(),
            pass_sha256: get_val("U_ADMIN_PASS_SHA256")
                .map(|s| s.to_ascii_lowercase())
                .or_else(|| {
                    get_val("U_ADMIN_PASS")
                        .map(|p| sha256_hex(format!("{gate_prefix}:{p}").as_bytes()))
                }),
        };

        let mut spaces = Vec::new();
        let mut default_space = "default".to_string();

        if spaces_path.is_file() {
            let raw = fs::read_to_string(&spaces_path)
                .map_err(|e| format!("Failed reading {}: {e}", spaces_path.display()))?;
            let parsed: RawSpacesFile = serde_json::from_str(&raw)
                .map_err(|e| format!("Invalid {}: {e}", spaces_path.display()))?;
            if let Some(ds) = parsed.default_space {
                if !is_valid_space_id(&ds) {
                    return Err(format!("Invalid default_space id: {ds}"));
                }
                default_space = ds;
            }
            if let Some(raw_adm) = parsed.admin {
                if let Some(lbl) = raw_adm.label.filter(|s| !s.is_empty()) {
                    admin.label = lbl;
                }
                if admin.pass_sha256.is_none() {
                    admin.pass_sha256 = raw_adm
                        .pass_sha256
                        .map(|s| s.trim().to_ascii_lowercase())
                        .filter(|s| s.len() == 64);
                }
            }
            for rs in parsed.spaces {
                if !is_valid_space_id(&rs.id) {
                    return Err(format!("Invalid space id in spaces.json: {}", rs.id));
                }
                let is_legacy_default = rs.id == default_space && rs.id == "default";
                let base_space = root.join("data").join("spaces").join(&rs.id);
                let deliverables_dir =
                    rs.deliverables_dir.map(PathBuf::from).unwrap_or_else(|| {
                        if is_legacy_default {
                            root.join("data").join("deliverables")
                        } else {
                            base_space.join("deliverables")
                        }
                    });
                let inbox_dir = rs.inbox_dir.map(PathBuf::from).unwrap_or_else(|| {
                    if is_legacy_default {
                        root.join("data").join("inbox")
                    } else {
                        base_space.join("inbox")
                    }
                });
                let manifest_path = rs.manifest_path.map(PathBuf::from).unwrap_or_else(|| {
                    if is_legacy_default {
                        root.join("public").join("manifest.json")
                    } else {
                        base_space.join("manifest.json")
                    }
                });
                let internal_files_prefix = rs.internal_files_prefix.unwrap_or_else(|| {
                    if is_legacy_default {
                        "/u/_internal_files".to_string()
                    } else {
                        format!("/u/_internal_space_files/{}/deliverables", rs.id)
                    }
                });
                let internal_view_prefix = rs.internal_view_prefix.unwrap_or_else(|| {
                    if is_legacy_default {
                        "/u/_internal_view".to_string()
                    } else {
                        format!("/u/_internal_space_view/{}/deliverables", rs.id)
                    }
                });
                let internal_inbox_files_prefix =
                    rs.internal_inbox_files_prefix.unwrap_or_else(|| {
                        if is_legacy_default {
                            "/u/_internal_inbox_files".to_string()
                        } else {
                            format!("/u/_internal_space_files/{}/inbox", rs.id)
                        }
                    });
                let internal_inbox_view_prefix =
                    rs.internal_inbox_view_prefix.unwrap_or_else(|| {
                        if is_legacy_default {
                            "/u/_internal_inbox_view".to_string()
                        } else {
                            format!("/u/_internal_space_view/{}/inbox", rs.id)
                        }
                    });
                spaces.push(SpaceConfig {
                    label: rs.label.unwrap_or_else(|| rs.id.clone()),
                    pass_sha256: rs.pass_sha256.trim().to_ascii_lowercase(),
                    id: rs.id,
                    deliverables_dir,
                    inbox_dir,
                    manifest_path,
                    internal_files_prefix,
                    internal_view_prefix,
                    internal_inbox_files_prefix,
                    internal_inbox_view_prefix,
                });
            }
        }

        if spaces.is_empty() {
            let friend_digest = get_val("U_PASS_SHA256")
                .map(|s| s.to_ascii_lowercase())
                .or_else(|| {
                    get_val("U_PASS").map(|p| sha256_hex(format!("{gate_prefix}:{p}").as_bytes()))
                })
                .ok_or_else(|| "Missing spaces.json and U_PASS_SHA256 / U_PASS".to_string())?;
            spaces.push(SpaceConfig {
                id: "default".to_string(),
                label: "默认空间".to_string(),
                pass_sha256: friend_digest,
                deliverables_dir: root.join("data").join("deliverables"),
                inbox_dir: root.join("data").join("inbox"),
                manifest_path: root.join("public").join("manifest.json"),
                internal_files_prefix: "/u/_internal_files".to_string(),
                internal_view_prefix: "/u/_internal_view".to_string(),
                internal_inbox_files_prefix: "/u/_internal_inbox_files".to_string(),
                internal_inbox_view_prefix: "/u/_internal_inbox_view".to_string(),
            });
            default_space = "default".to_string();
        } else if !spaces.iter().any(|s| s.id == default_space) {
            default_space = spaces[0].id.clone();
        }

        let ai_provider_raw = get_val("U_AI_PROVIDER")
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        let qwen_key = get_val("DASHSCOPE_API_KEY").or_else(|| get_val("QWEN_API_KEY"));
        let deepseek_key = get_val("DEEPSEEK_API_KEY");
        let gemini_key = get_val("GEMINI_API_KEY");
        let explicit_key = get_val("U_AI_API_KEY");
        let ai_provider = match ai_provider_raw.as_str() {
            "qwen" | "dashscope" | "tongyi" => "qwen".to_string(),
            "gemini" => "gemini".to_string(),
            "deepseek" => "deepseek".to_string(),
            _ if qwen_key.is_some() => "qwen".to_string(),
            _ if gemini_key.is_some() => "gemini".to_string(),
            _ if explicit_key.is_some() || deepseek_key.is_some() => "deepseek".to_string(),
            _ => "qwen".to_string(),
        };
        let ai_api_key = explicit_key.or(match ai_provider.as_str() {
            "qwen" => qwen_key.clone(),
            "gemini" => gemini_key.clone(),
            _ => deepseek_key.clone(),
        });
        let explicit_model = get_val("U_AI_MODEL");
        let explicit_vision_model = get_val("U_AI_VISION_MODEL");
        let (free_models, paid_models, free_vision_models, paid_vision_models) =
            if ai_provider == "qwen" {
                let fm = parse_csv_list(get_val("U_AI_FREE_MODELS")).unwrap_or_else(|| {
                    DEFAULT_QWEN_FREE_MODELS
                        .iter()
                        .map(|s| (*s).to_string())
                        .collect()
                });
                let pm = parse_csv_list(get_val("U_AI_PAID_MODELS")).unwrap_or_else(|| {
                    let mut out = Vec::new();
                    if let Some(ref m) = explicit_model {
                        out.push(m.clone());
                    }
                    out.extend(DEFAULT_QWEN_PAID_MODELS.iter().map(|s| (*s).to_string()));
                    dedup_preserve_order(out)
                });
                let fvm = parse_csv_list(get_val("U_AI_FREE_VISION_MODELS")).unwrap_or_else(|| {
                    DEFAULT_QWEN_FREE_VISION_MODELS
                        .iter()
                        .map(|s| (*s).to_string())
                        .collect()
                });
                let pvm = parse_csv_list(get_val("U_AI_PAID_VISION_MODELS")).unwrap_or_else(|| {
                    let mut out = Vec::new();
                    if let Some(ref vm) = explicit_vision_model {
                        out.push(vm.clone());
                    }
                    out.extend(
                        DEFAULT_QWEN_PAID_VISION_MODELS
                            .iter()
                            .map(|s| (*s).to_string()),
                    );
                    dedup_preserve_order(out)
                });
                (fm, pm, fvm, pvm)
            } else {
                (Vec::new(), Vec::new(), Vec::new(), Vec::new())
            };

        let ai_model = explicit_model.unwrap_or_else(|| match ai_provider.as_str() {
            "qwen" => free_models
                .first()
                .cloned()
                .unwrap_or_else(|| "qwen3.8-flash".to_string()),
            "gemini" => "gemini-flash-latest".to_string(),
            _ => "deepseek-chat".to_string(),
        });
        let ai_vision_model = explicit_vision_model.unwrap_or_else(|| match ai_provider.as_str() {
            "qwen" => free_vision_models
                .first()
                .cloned()
                .unwrap_or_else(|| "qwen3-vl-plus".to_string()),
            "gemini" => ai_model.clone(),
            _ => ai_model.clone(),
        });
        let ai_endpoint = get_val("U_AI_ENDPOINT").unwrap_or_else(|| match ai_provider.as_str() {
            "qwen" => {
                "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions".to_string()
            }
            "gemini" => format!(
                "https://generativelanguage.googleapis.com/v1beta/models/{ai_model}:generateContent"
            ),
            _ => "https://api.deepseek.com/chat/completions".to_string(),
        });
        let ai_timeout_secs = get_val("U_AI_TIMEOUT_SECS")
            .and_then(|v| v.parse::<u64>().ok())
            .filter(|&v| (2..=45).contains(&v))
            .unwrap_or(18);

        let mut fallback_targets = Vec::new();
        if ai_provider != "qwen" {
            if let Some(ref k) = qwen_key {
                fallback_targets.push(AiFallbackTarget {
                    provider: "qwen".to_string(),
                    api_key: k.clone(),
                    model: "qwen3.8-flash".to_string(),
                    vision_model: "qwen3-vl-plus".to_string(),
                    endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
                        .to_string(),
                });
            }
        }
        if ai_provider != "gemini" {
            if let Some(ref k) = gemini_key {
                fallback_targets.push(AiFallbackTarget {
                    provider: "gemini".to_string(),
                    api_key: k.clone(),
                    model: "gemini-flash-latest".to_string(),
                    vision_model: "gemini-flash-latest".to_string(),
                    endpoint: "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent".to_string(),
                });
            }
        }
        if ai_provider != "deepseek" {
            if let Some(ref k) = deepseek_key {
                fallback_targets.push(AiFallbackTarget {
                    provider: "deepseek".to_string(),
                    api_key: k.clone(),
                    model: "deepseek-chat".to_string(),
                    vision_model: "deepseek-chat".to_string(),
                    endpoint: "https://api.deepseek.com/chat/completions".to_string(),
                });
            }
        }

        let ai = AiConfig {
            provider: ai_provider,
            api_key: ai_api_key,
            model: ai_model,
            vision_model: ai_vision_model,
            endpoint: ai_endpoint,
            timeout_secs: ai_timeout_secs,
            free_models,
            paid_models,
            free_vision_models,
            paid_vision_models,
            fallback_targets,
        };

        let public_dir = root.join("public");
        Ok(Self {
            bind_addr,
            public_dir,
            db_path,
            stats_seed_path,
            max_upload_bytes,
            max_inbox_bytes,
            session_ttl_secs,
            session_secret,
            default_space,
            admin,
            ai,
            spaces,
        })
    }

    pub fn space_by_id(&self, id: &str) -> Option<&SpaceConfig> {
        self.spaces.iter().find(|s| s.id == id)
    }
}
