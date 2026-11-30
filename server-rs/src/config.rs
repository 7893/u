use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Clone, Debug)]
pub struct AppConfig {
    pub root: PathBuf,
    pub pass_sha256: String,
    pub excluded_ips: HashSet<String>,
    pub legacy_map: HashMap<String, String>,
}

impl AppConfig {
    pub fn load(root: &Path) -> Result<Self, String> {
        let auth_env_path = std::env::var_os("U_AUTH_ENV_FILE")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| root.join("etc/u_auth.env"));
        let u_env_path = root.join("etc/u.env");
        let stats_env_path = root.join("etc/stats.env");
        let legacy_path = root.join("etc/legacy-map.json");

        // Prefer dedicated least-privilege auth digest file (e.g. 0640 root:uapp)
        // when present so full u.env can remain root-only (0600).
        let primary_env_path = if auth_env_path.is_file() {
            &auth_env_path
        } else {
            &u_env_path
        };
        let u_env = parse_env_file(primary_env_path)?;
        let stats_env = if stats_env_path.is_file() {
            parse_env_file(&stats_env_path)?
        } else {
            HashMap::new()
        };

        let pass_sha256 = resolve_pass_sha256(&u_env)?;

        let exclude_raw = std::env::var("STATS_EXCLUDE_IPS")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| stats_env.get("STATS_EXCLUDE_IPS").cloned())
            .or_else(|| u_env.get("STATS_EXCLUDE_IPS").cloned())
            .unwrap_or_default();

        let excluded_ips = exclude_raw
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .collect();

        let legacy_map = if legacy_path.is_file() {
            let raw = fs::read_to_string(&legacy_path)
                .map_err(|e| format!("failed to read {}: {e}", legacy_path.display()))?;
            let val: serde_json::Value = serde_json::from_str(&raw)
                .map_err(|e| format!("invalid {}: {e}", legacy_path.display()))?;
            let mut map = HashMap::new();
            if let Some(obj) = val.as_object() {
                for (k, v) in obj {
                    if let Some(vs) = v.as_str() {
                        map.insert(k.clone(), vs.to_string());
                    }
                }
            }
            map
        } else {
            HashMap::new()
        };

        Ok(Self {
            root: root.to_path_buf(),
            pass_sha256,
            excluded_ips,
            legacy_map,
        })
    }

    pub fn verify_pass_key(&self, candidate: &str) -> bool {
        ct_hex_eq(candidate.trim(), &self.pass_sha256)
    }
}

fn parse_env_file(path: &Path) -> Result<HashMap<String, String>, String> {
    let raw =
        fs::read_to_string(path).map_err(|e| format!("failed to read {}: {e}", path.display()))?;
    let mut map = HashMap::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let Some((k, v)) = trimmed.split_once('=') else {
            continue;
        };
        let mut val = v.trim();
        if val.len() >= 2
            && ((val.starts_with('"') && val.ends_with('"'))
                || (val.starts_with('\'') && val.ends_with('\'')))
        {
            val = &val[1..val.len() - 1];
        }
        map.insert(k.trim().to_string(), val.to_string());
    }
    Ok(map)
}

fn resolve_pass_sha256(env: &HashMap<String, String>) -> Result<String, String> {
    if let Some(digest) = env.get("U_PASS_SHA256").map(|s| s.trim().to_lowercase())
        && !digest.is_empty()
    {
        if digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Ok(digest);
        }
        return Err("U_PASS_SHA256 must be 64 hex chars".into());
    }
    let prefix = env
        .get("U_GATE_PREFIX")
        .ok_or_else(|| "missing U_PASS_SHA256 or U_GATE_PREFIX in u.env".to_string())?;
    let pass = env
        .get("U_PASS")
        .ok_or_else(|| "missing U_PASS_SHA256 or U_PASS in u.env".to_string())?;
    let mut hasher = Sha256::new();
    hasher.update(format!("{prefix}:{pass}").as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    Ok(digest)
}

pub fn ct_hex_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() || ab.is_empty() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x.to_ascii_lowercase() ^ y.to_ascii_lowercase();
    }
    diff == 0
}

pub fn percent_decode(input: &str) -> Result<String, ()> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(());
            }
            let hi = hex_val(bytes[i + 1]).ok_or(())?;
            let lo = hex_val(bytes[i + 2]).ok_or(())?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ())
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

pub fn validate_upload_filename(raw_segment: &str) -> Result<String, &'static str> {
    let decoded = percent_decode(raw_segment).map_err(|_| "invalid percent encoding")?;
    if decoded.is_empty() || decoded.len() > 240 {
        return Err("invalid filename length");
    }
    if decoded.starts_with('.')
        || decoded.contains('/')
        || decoded.contains('\\')
        || decoded.contains('\0')
    {
        return Err("forbidden filename characters");
    }
    if decoded == "." || decoded == ".." {
        return Err("forbidden filename");
    }
    Ok(decoded)
}

pub fn validate_deliverable_rel(raw_rel: &str) -> Result<String, &'static str> {
    if raw_rel.is_empty() || raw_rel.starts_with('/') {
        return Err("invalid path");
    }
    let decoded = percent_decode(raw_rel).map_err(|_| "invalid percent encoding")?;
    if decoded.is_empty() || decoded.contains('\0') || decoded.contains('\\') {
        return Err("invalid path");
    }
    for seg in decoded.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.starts_with('.') {
            return Err("forbidden path segment");
        }
    }
    Ok(decoded)
}

pub fn load_known_manifest_paths(manifest_path: &Path) -> Vec<String> {
    let Ok(raw) = fs::read_to_string(manifest_path) else {
        return Vec::new();
    };
    let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    let mut paths = Vec::new();
    if let Some(batches) = val.get("batches").and_then(|v| v.as_array()) {
        for b in batches {
            if let Some(files) = b.get("files").and_then(|v| v.as_array()) {
                for item in files {
                    if let Some(p) = item.get("path").and_then(|v| v.as_str()) {
                        paths.push(p.to_string());
                    }
                }
            }
        }
    }
    if let Some(refs) = val.get("references").and_then(|v| v.as_array()) {
        for item in refs {
            if let Some(p) = item.get("path").and_then(|v| v.as_str()) {
                paths.push(p.to_string());
            }
        }
    }
    paths
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_ct_hex_eq() {
        let h = "0d8cf20c38656c7b20f476d28de75a91d67c3446b7269e9b03e0a2a11cca7a81";
        assert!(ct_hex_eq(h, h));
        assert!(ct_hex_eq(&h.to_uppercase(), h));
        assert!(!ct_hex_eq("", h));
        assert!(!ct_hex_eq("0d8cf20c", h));
        assert!(!ct_hex_eq(
            "1d8cf20c38656c7b20f476d28de75a91d67c3446b7269e9b03e0a2a11cca7a81",
            h
        ));
    }

    #[test]
    fn test_upload_filename_validation() {
        assert_eq!(
            validate_upload_filename("hello%20world.pdf").unwrap(),
            "hello world.pdf"
        );
        assert!(validate_upload_filename(".hidden").is_err());
        assert!(validate_upload_filename("%2ehidden").is_err());
        assert!(validate_upload_filename("a%2Fb").is_err());
        assert!(validate_upload_filename("..").is_err());
        assert!(validate_upload_filename("").is_err());
    }

    #[test]
    fn test_deliverable_rel_validation() {
        assert_eq!(
            validate_deliverable_rel("batches/20261123/Lorelin-Depot.pptx").unwrap(),
            "batches/20261123/Lorelin-Depot.pptx"
        );
        assert!(validate_deliverable_rel("../etc/passwd").is_err());
        assert!(validate_deliverable_rel("batches/%2e%2e/secret").is_err());
        assert!(validate_deliverable_rel("batches/.secret/a.pdf").is_err());
    }

    #[test]
    fn test_app_config_prefers_u_auth_env() {
        let tmp = std::env::temp_dir().join(format!("u_cfg_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("etc")).unwrap();
        let digest = "0d8cf20c38656c7b20f476d28de75a91d67c3446b7269e9b03e0a2a11cca7a81";
        fs::write(
            tmp.join("etc/u_auth.env"),
            format!("U_PASS_SHA256={digest}\n"),
        )
        .unwrap();

        let cfg = AppConfig::load(&tmp).unwrap();
        assert!(cfg.verify_pass_key(digest));
        let _ = fs::remove_dir_all(&tmp);
    }
}
