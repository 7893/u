use std::path::PathBuf;

use chrono::{NaiveDateTime, TimeZone, Utc};

use crate::auth::{Role, SessionClaims};
use crate::config::{Config, SpaceConfig};

pub fn sanitize_rel_path(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.contains('\0') || raw.contains('\\') || raw.starts_with('/') {
        return None;
    }
    let mut out = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.starts_with('.') {
            return None;
        }
        out.push(seg);
    }
    if out.is_empty() {
        return None;
    }
    Some(out.join("/"))
}

pub fn sanitize_upload_filename(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.contains('\0') || raw.len() > 512 {
        return None;
    }
    let cleaned: String = raw
        .chars()
        .map(|c| {
            if c == '/' || c == '\\' || c == ':' || c.is_control() || "<>\"|?*".contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_start_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        return None;
    }
    let stem = trimmed.split('.').next().unwrap_or("").to_ascii_uppercase();
    const RESERVED: &[&str] = &[
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let mut safe = if RESERVED.contains(&stem.as_str()) {
        format!("_{trimmed}")
    } else {
        trimmed.to_string()
    };
    while safe.len() > 200 {
        safe.pop();
    }
    if safe.is_empty() {
        return None;
    }
    Some(safe)
}

/// Split `YYYYMMDD_HHMMSS_<6hex>_<display_name>` into `(display_name, Some(ts_iso))`.
pub fn parse_upload_stored_name(stored: &str) -> (String, Option<i64>) {
    let bytes = stored.as_bytes();
    // 8 digits + '_' + 6 digits + '_' + 6 hex + '_' + name => min length 24
    if bytes.len() > 23
        && bytes[8] == b'_'
        && bytes[15] == b'_'
        && bytes[22] == b'_'
        && bytes[..8].iter().all(u8::is_ascii_digit)
        && bytes[9..15].iter().all(u8::is_ascii_digit)
        && bytes[16..22].iter().all(u8::is_ascii_hexdigit)
    {
        let stamp = &stored[..15];
        if let Ok(naive) = NaiveDateTime::parse_from_str(stamp, "%Y%m%d_%H%M%S") {
            let ts = Utc.from_utc_datetime(&naive).timestamp();
            return (stored[23..].to_string(), Some(ts));
        }
    }
    (stored.to_string(), None)
}

#[derive(Debug)]
pub enum SpaceAccessError {
    Forbidden,
    NotFound,
}

pub fn resolve_authorized_space<'a>(
    config: &'a Config,
    session: &SessionClaims,
    requested: Option<&str>,
) -> Result<&'a SpaceConfig, SpaceAccessError> {
    let clean_req = requested.map(str::trim).filter(|s| !s.is_empty());
    match session.role {
        Role::Friend => {
            if let Some(req_id) = clean_req {
                if req_id != session.space_id {
                    return Err(SpaceAccessError::Forbidden);
                }
            }
            config
                .space_by_id(&session.space_id)
                .ok_or(SpaceAccessError::NotFound)
        }
        Role::Admin => {
            let target_id = clean_req.unwrap_or(&config.default_space);
            config
                .space_by_id(target_id)
                .ok_or(SpaceAccessError::NotFound)
        }
    }
}

fn find_in_archive_dir(
    dir: &std::path::Path,
    rel_prefix: &str,
    safe_name: &str,
    depth: u8,
) -> Option<(PathBuf, String)> {
    let direct = dir.join(safe_name);
    if direct.is_file() {
        return Some((direct, format!("{rel_prefix}/{safe_name}")));
    }
    if depth == 0 {
        return None;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return None;
    };
    for entry in rd.flatten() {
        let name_os = entry.file_name();
        let Some(sub) = name_os.to_str() else {
            continue;
        };
        if sub.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) =
                find_in_archive_dir(&path, &format!("{rel_prefix}/{sub}"), safe_name, depth - 1)
            {
                return Some(found);
            }
        }
    }
    None
}

pub fn resolve_inbox_file_path(space: &SpaceConfig, safe_name: &str) -> Option<(PathBuf, String)> {
    // Only single filenames allowed inside inbox
    if safe_name.contains('/') || !sanitize_rel_path(safe_name).is_some_and(|s| s == safe_name) {
        return None;
    }
    let pending = space.inbox_dir.join(safe_name);
    if pending.is_file() {
        return Some((pending, safe_name.to_string()));
    }
    let archive_root = space.inbox_dir.join("archive");
    find_in_archive_dir(&archive_root, "archive", safe_name, 3)
}
