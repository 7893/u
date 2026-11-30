use crate::config::{AppConfig, load_known_manifest_paths, percent_decode};
use chrono::{DateTime, Local};
use flate2::read::GzDecoder;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct ReceiptItem {
    pub name: String,
    pub ts: String,
    pub bytes: u64,
    pub status: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
struct StatsCore {
    total_downloads: u64,
    downloads: BTreeMap<String, u64>,
    receipts: Vec<ReceiptItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct StatsOutput {
    pub updated_at: String,
    pub total_downloads: u64,
    pub downloads: BTreeMap<String, u64>,
    pub receipts: Vec<ReceiptItem>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct CachedArchive {
    size: u64,
    mtime_ns: i64,
    downloads: HashMap<String, u64>,
}

#[derive(Default, Serialize, Deserialize)]
struct ArchiveCacheFile {
    archives: HashMap<String, CachedArchive>,
}

pub struct StatsEngine {
    cfg: AppConfig,
    archive_downloads: HashMap<String, u64>,
    live_downloads: HashMap<String, u64>,
    last_206_ts: HashMap<(String, String), f64>,
    live_ino: Option<u64>,
    live_offset: u64,
    archive_sig: Vec<(String, u64, i64)>,
    manifest_sig: Option<(u64, u64, i64)>,
    known_paths: Vec<String>,
    last_core: Option<StatsCore>,
    pub cached_json: String,
    pub updated_at: String,
}

impl StatsEngine {
    pub fn new(cfg: AppConfig) -> Self {
        let mut engine = Self {
            cfg,
            archive_downloads: HashMap::new(),
            live_downloads: HashMap::new(),
            last_206_ts: HashMap::new(),
            live_ino: None,
            live_offset: 0,
            archive_sig: Vec::new(),
            manifest_sig: None,
            known_paths: Vec::new(),
            last_core: None,
            cached_json: "{}".to_string(),
            updated_at: Local::now().format("%Y-%m-%dT%H:%M:%S%:z").to_string(),
        };
        engine.seed_from_existing_stats_json();
        engine.refresh(true);
        engine
    }

    fn seed_from_existing_stats_json(&mut self) {
        let stats_path = self.cfg.root.join("public/stats.json");
        if let Ok(raw) = fs::read_to_string(&stats_path)
            && let Ok(parsed) = serde_json::from_str::<StatsOutput>(&raw)
        {
            self.updated_at = parsed.updated_at.clone();
            self.last_core = Some(StatsCore {
                total_downloads: parsed.total_downloads,
                downloads: parsed.downloads.clone(),
                receipts: parsed.receipts.clone(),
            });
            self.cached_json = raw;
        }
    }

    pub fn mark_inbox_dirty(&mut self) {
        self.refresh(false);
    }

    pub fn refresh(&mut self, force_archives: bool) -> bool {
        let manifest_path = self.cfg.root.join("public/manifest.json");
        let cur_manifest_sig = file_sig(&manifest_path);
        let manifest_changed = cur_manifest_sig != self.manifest_sig;
        if manifest_changed {
            self.known_paths = load_known_manifest_paths(&manifest_path);
            self.manifest_sig = cur_manifest_sig;
        }

        let req_log = self.cfg.root.join("logs/requests.jsonl");
        let cur_live_sig = file_sig(&req_log);

        let rotated = match (self.live_ino, cur_live_sig) {
            (Some(old_ino), Some((new_ino, new_size, _))) => {
                new_ino != old_ino || new_size < self.live_offset
            }
            (Some(_), None) => true,
            (None, _) => false,
        };

        if force_archives || rotated {
            self.reload_archives();
            self.live_downloads.clear();
            self.live_ino = None;
            self.live_offset = 0;
        } else {
            let cur_archives = discover_archives_with_sig(&req_log);
            if cur_archives != self.archive_sig {
                self.reload_archives();
            }
        }

        let mut live_changed = false;
        if let Some((ino, size, _)) = cur_live_sig {
            if self.live_ino != Some(ino) || size < self.live_offset {
                self.live_downloads.clear();
                self.live_ino = Some(ino);
                self.live_offset = 0;
                live_changed = true;
            }
            if size > self.live_offset && self.tail_live_log(&req_log) {
                live_changed = true;
            }
        } else if self.live_ino.is_some() {
            self.live_downloads.clear();
            self.live_ino = None;
            self.live_offset = 0;
            live_changed = true;
        }

        let receipts = scan_inbox_receipts(&self.cfg.root.join("data/inbox"), 50);

        let mut dl_map = BTreeMap::new();
        for p in &self.known_paths {
            let a = self.archive_downloads.get(p).copied().unwrap_or(0);
            let l = self.live_downloads.get(p).copied().unwrap_or(0);
            dl_map.insert(p.clone(), a + l);
        }
        let total_downloads: u64 = dl_map.values().sum();

        let new_core = StatsCore {
            total_downloads,
            downloads: dl_map,
            receipts,
        };

        let stale_gz = self.cfg.root.join("public/stats.json.gz");
        if stale_gz.exists() {
            let _ = fs::remove_file(&stale_gz);
        }

        if !force_archives
            && !manifest_changed
            && !live_changed
            && self.last_core.as_ref() == Some(&new_core)
        {
            return false;
        }

        if self.last_core.as_ref() == Some(&new_core) {
            return false;
        }

        self.updated_at = Local::now().format("%Y-%m-%dT%H:%M:%S%:z").to_string();
        let out = StatsOutput {
            updated_at: self.updated_at.clone(),
            total_downloads: new_core.total_downloads,
            downloads: new_core.downloads.clone(),
            receipts: new_core.receipts.clone(),
        };
        if let Ok(mut json_str) = serde_json::to_string_pretty(&out) {
            json_str.push('\n');
            self.cached_json = json_str.clone();
            let _ = write_atomic_file(
                &self.cfg.root.join("public/stats.json"),
                json_str.as_bytes(),
                0o644,
            );
        }
        self.last_core = Some(new_core);
        true
    }

    fn reload_archives(&mut self) {
        let req_log = self.cfg.root.join("logs/requests.jsonl");
        let archives = discover_log_archives(&req_log);
        let cache_path = self.cfg.root.join("data/.tmp/u_archive_cache.json");

        let mut cache: ArchiveCacheFile = fs::read_to_string(&cache_path)
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();

        let mut new_sig = Vec::with_capacity(archives.len());
        let mut combined: HashMap<String, u64> = HashMap::new();
        let mut cache_dirty = false;
        let mut live_names = HashSet::new();

        for arch in &archives {
            let Some((_ino, size, mtime_ns)) = file_sig(arch) else {
                continue;
            };
            let fname = arch
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            live_names.insert(fname.clone());
            new_sig.push((fname.clone(), size, mtime_ns));

            let counts = if let Some(hit) = cache.archives.get(&fname)
                && hit.size == size
                && hit.mtime_ns == mtime_ns
            {
                hit.downloads.clone()
            } else {
                let mut parsed = HashMap::new();
                let mut local_206 = HashMap::new();
                parse_archive_file(arch, &self.cfg, &mut parsed, &mut local_206);
                cache.archives.insert(
                    fname.clone(),
                    CachedArchive {
                        size,
                        mtime_ns,
                        downloads: parsed.clone(),
                    },
                );
                cache_dirty = true;
                parsed
            };

            for (k, v) in counts {
                *combined.entry(k).or_insert(0) += v;
            }
        }

        cache.archives.retain(|k, _| live_names.contains(k));
        if cache_dirty && let Ok(raw) = serde_json::to_string(&cache) {
            let _ = write_atomic_file(&cache_path, raw.as_bytes(), 0o640);
        }

        self.archive_downloads = combined;
        self.archive_sig = new_sig;
    }

    fn tail_live_log(&mut self, path: &Path) -> bool {
        let Ok(mut file) = File::open(path) else {
            return false;
        };
        if file.seek(SeekFrom::Start(self.live_offset)).is_err() {
            return false;
        }
        let mut buf = Vec::new();
        if file.read_to_end(&mut buf).is_err() {
            return false;
        }
        let Some(last_nl) = buf.iter().rposition(|&b| b == b'\n') else {
            return false;
        };
        let complete = &buf[..=last_nl];
        self.live_offset += complete.len() as u64;

        let mut changed = false;
        for line in complete.split(|&b| b == b'\n') {
            if line.is_empty() {
                continue;
            }
            if let Ok(text) = std::str::from_utf8(line)
                && process_request_line(
                    text,
                    &self.cfg,
                    &mut self.live_downloads,
                    &mut self.last_206_ts,
                )
            {
                changed = true;
            }
        }
        changed
    }
}

fn file_sig(path: &Path) -> Option<(u64, u64, i64)> {
    let md = fs::metadata(path).ok()?;
    let mtime_ns = md
        .mtime()
        .saturating_mul(1_000_000_000)
        .saturating_add(md.mtime_nsec());
    Some((md.ino(), md.len(), mtime_ns))
}

fn write_atomic_file(dest: &Path, bytes: &[u8], mode: u32) -> std::io::Result<()> {
    if let Some(parent) = dest.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = dest.with_file_name(format!(
        ".{}.tmp.{}",
        dest.file_name().and_then(|s| s.to_str()).unwrap_or("file"),
        std::process::id()
    ));
    {
        let mut f = File::create(&tmp)?;
        std::io::Write::write_all(&mut f, bytes)?;
        f.set_permissions(fs::Permissions::from_mode(mode))?;
    }
    fs::rename(&tmp, dest)?;
    Ok(())
}

fn parse_archive_file(
    path: &Path,
    cfg: &AppConfig,
    downloads: &mut HashMap<String, u64>,
    last_206_ts: &mut HashMap<(String, String), f64>,
) {
    let name = path.to_string_lossy();
    if name.ends_with(".gz") {
        if let Ok(file) = File::open(path) {
            let reader = BufReader::new(GzDecoder::new(file));
            for line in reader.lines().map_while(Result::ok) {
                process_request_line(&line, cfg, downloads, last_206_ts);
            }
        }
    } else if name.ends_with(".bz2") {
        if let Ok(out) = Command::new("bzip2").arg("-dc").arg(path).output()
            && out.status.success()
        {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                process_request_line(line, cfg, downloads, last_206_ts);
            }
        }
    } else if let Ok(file) = File::open(path) {
        let reader = BufReader::new(file);
        for line in reader.lines().map_while(Result::ok) {
            process_request_line(&line, cfg, downloads, last_206_ts);
        }
    }
}

fn process_request_line(
    line: &str,
    cfg: &AppConfig,
    downloads: &mut HashMap<String, u64>,
    last_206_ts: &mut HashMap<(String, String), f64>,
) -> bool {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return false;
    }
    let Ok(val) = serde_json::from_str::<serde_json::Value>(trimmed) else {
        return false;
    };
    let Some(obj) = val.as_object() else {
        return false;
    };

    if obj.get("method").and_then(|v| v.as_str()) != Some("GET") {
        return false;
    }
    let Some(status) = obj.get("status").and_then(|v| v.as_i64()) else {
        return false;
    };
    if status != 200 && status != 206 {
        return false;
    }
    let body_b = obj.get("body_bytes").and_then(json_to_f64).unwrap_or(0.0);
    if body_b <= 0.0 {
        return false;
    }
    if let Some(bf) = obj.get("bot_flag").and_then(json_to_f64)
        && bf != 0.0
    {
        return false;
    }

    let ip = obj.get("ip").and_then(|v| v.as_str()).unwrap_or("-");
    let ua = obj.get("ua").and_then(|v| v.as_str()).unwrap_or("");
    if is_automated_ua(ua) || cfg.excluded_ips.contains(ip) {
        return false;
    }

    let raw_uri = obj.get("uri").and_then(|v| v.as_str()).unwrap_or("");
    let uri_path = raw_uri.split('?').next().unwrap_or("");
    let uri = percent_decode(uri_path).unwrap_or_else(|_| uri_path.to_string());

    let rel = if let Some(r) = uri.strip_prefix("/u/files/") {
        r.to_string()
    } else if let Some(mapped) = cfg.legacy_map.get(&uri) {
        mapped.clone()
    } else {
        return false;
    };

    let epoch = entry_epoch(obj);
    if status == 206 && epoch > 0.0 {
        let key = (ip.to_string(), rel.clone());
        let prev = last_206_ts.insert(key, epoch);
        if let Some(prev_ts) = prev
            && epoch >= prev_ts
            && (epoch - prev_ts) <= 60.0
        {
            return false;
        }
    }

    *downloads.entry(rel).or_insert(0) += 1;
    true
}

fn json_to_f64(v: &serde_json::Value) -> Option<f64> {
    match v {
        serde_json::Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        serde_json::Value::String(s) => s.parse::<f64>().ok().filter(|f| f.is_finite()),
        _ => None,
    }
}

fn entry_epoch(obj: &serde_json::Map<String, serde_json::Value>) -> f64 {
    if let Some(m) = obj.get("msec").and_then(json_to_f64)
        && m > 0.0
    {
        return m;
    }
    if let Some(ts) = obj.get("ts").and_then(|v| v.as_str())
        && let Ok(dt) = DateTime::parse_from_rfc3339(ts)
    {
        return dt.timestamp() as f64;
    }
    0.0
}

fn is_automated_ua(ua: &str) -> bool {
    if ua.is_empty() {
        return false;
    }
    let lower = ua.to_ascii_lowercase();
    lower.starts_with("curl/")
        || lower.contains("headlesschrome")
        || lower.contains("playwright")
        || lower.contains("wget/")
        || lower.contains("python-urllib")
        || lower.contains("python-requests")
        || lower.contains("go-http-client")
}

fn discover_archives_with_sig(base_path: &Path) -> Vec<(String, u64, i64)> {
    discover_log_archives(base_path)
        .into_iter()
        .filter_map(|p| {
            let (_, sz, mt) = file_sig(&p)?;
            let name = p.file_name()?.to_string_lossy().to_string();
            Some((name, sz, mt))
        })
        .collect()
}

fn discover_log_archives(base_path: &Path) -> Vec<PathBuf> {
    let Some(log_dir) = base_path.parent() else {
        return Vec::new();
    };
    let Some(base_name) = base_path.file_name().and_then(|s| s.to_str()) else {
        return Vec::new();
    };
    let (stem, ext) = match base_name.rsplit_once('.') {
        Some((s, e)) => (s, format!(".{e}")),
        None => (base_name, String::new()),
    };

    let Ok(entries) = fs::read_dir(log_dir) else {
        return Vec::new();
    };

    let mut found: Vec<((u8, String, u64, String), PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name == base_name {
            continue;
        }

        let core_name = name
            .strip_suffix(".gz")
            .or_else(|| name.strip_suffix(".bz2"))
            .unwrap_or(&name);

        if let Some((day, seq)) = match_daily(core_name, stem, &ext) {
            found.push(((1, day, seq, name), entry.path()));
        } else if let Some((day, seq)) = match_dateext(core_name, base_name) {
            found.push(((1, day, seq, name), entry.path()));
        } else if let Some(num) = match_numbered(core_name, base_name) {
            found.push((
                (
                    0,
                    format!("{:08}", 99_999_999u64.saturating_sub(num)),
                    0,
                    name,
                ),
                entry.path(),
            ));
        }
    }

    found.sort_by(|a, b| a.0.cmp(&b.0));
    found.into_iter().map(|(_, p)| p).collect()
}

fn match_daily(core: &str, stem: &str, ext: &str) -> Option<(String, u64)> {
    let rest = core.strip_prefix(stem)?.strip_prefix('-')?;
    let body = rest.strip_suffix(ext)?;
    parse_date_seq(body, true)
}

fn match_dateext(core: &str, base_name: &str) -> Option<(String, u64)> {
    let rest = core.strip_prefix(base_name)?;
    let body = rest.strip_prefix('.').or_else(|| rest.strip_prefix('-'))?;
    parse_date_seq(body, false)
}

fn parse_date_seq(body: &str, require_dashes: bool) -> Option<(String, u64)> {
    let (date_part, seq) = match body.split_once('.') {
        Some((d, s)) => (d, s.parse::<u64>().ok()?),
        None => (body, 0),
    };
    if require_dashes {
        let parts: Vec<&str> = date_part.split('-').collect();
        if parts.len() == 3
            && parts[0].len() == 4
            && parts[1].len() == 2
            && parts[2].len() == 2
            && parts.iter().all(|p| p.bytes().all(|b| b.is_ascii_digit()))
        {
            return Some((date_part.to_string(), seq));
        }
        None
    } else {
        let digits: String = date_part.chars().filter(|c| c.is_ascii_digit()).collect();
        if digits.len() == 8 && (date_part.len() == 8 || date_part.len() == 10) {
            let formatted = format!("{}-{}-{}", &digits[0..4], &digits[4..6], &digits[6..8]);
            return Some((formatted, seq));
        }
        None
    }
}

fn match_numbered(core: &str, base_name: &str) -> Option<u64> {
    let num_str = core.strip_prefix(base_name)?.strip_prefix('.')?;
    if !num_str.is_empty() && num_str.bytes().all(|b| b.is_ascii_digit()) {
        num_str.parse::<u64>().ok()
    } else {
        None
    }
}

pub fn scan_inbox_receipts(inbox_dir: &Path, limit: usize) -> Vec<ReceiptItem> {
    if !inbox_dir.is_dir() {
        return Vec::new();
    }
    let mut pending: Vec<(i128, ReceiptItem)> = Vec::new();
    let mut archived: Vec<(i128, ReceiptItem)> = Vec::new();

    if let Ok(entries) = fs::read_dir(inbox_dir) {
        for entry in entries.flatten() {
            if entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                let fname = entry.file_name().to_string_lossy().to_string();
                if let Some(item) = build_receipt_item(&entry.path(), &fname, "pending") {
                    pending.push(item);
                }
            }
        }
    }

    let arch_root = inbox_dir.join("archive");
    if arch_root.is_dir() {
        collect_archived(&arch_root, &mut archived);
    }

    pending.sort_by_key(|a| std::cmp::Reverse(a.0));
    archived.sort_by_key(|a| std::cmp::Reverse(a.0));

    pending
        .into_iter()
        .chain(archived)
        .take(limit)
        .map(|(_, item)| item)
        .collect()
}

fn collect_archived(dir: &Path, out: &mut Vec<(i128, ReceiptItem)>) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let path = entry.path();
        if ft.is_dir() {
            collect_archived(&path, out);
        } else if ft.is_file() {
            let fname = entry.file_name().to_string_lossy().to_string();
            if let Some(item) = build_receipt_item(&path, &fname, "archived") {
                out.push(item);
            }
        }
    }
}

fn build_receipt_item(path: &Path, fname: &str, status: &str) -> Option<(i128, ReceiptItem)> {
    if fname.starts_with('.') || fname.starts_with('_') {
        return None;
    }
    let md = fs::metadata(path).ok()?;
    let mtime_ns = (md.mtime() as i128) * 1_000_000_000 + (md.mtime_nsec() as i128);
    let mtime_sys = md.modified().ok()?;
    let dt: DateTime<Local> = mtime_sys.into();
    let ts = dt.format("%Y-%m-%d %H:%M").to_string();
    let clean = strip_upload_prefix(fname).trim().to_string();
    Some((
        mtime_ns,
        ReceiptItem {
            name: clean,
            ts,
            bytes: md.len(),
            status: status.to_string(),
        },
    ))
}

pub fn strip_upload_prefix(fname: &str) -> &str {
    // ^(\d{8})_(\d{6})_([0-9a-f]{6})_(.+)$
    let b = fname.as_bytes();
    if b.len() > 23
        && b[0..8].iter().all(u8::is_ascii_digit)
        && b[8] == b'_'
        && b[9..15].iter().all(u8::is_ascii_digit)
        && b[15] == b'_'
        && b[16..22]
            .iter()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))
        && b[22] == b'_'
    {
        &fname[23..]
    } else {
        fname
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::Compression;
    use flate2::write::GzEncoder;
    use std::io::Write;

    #[test]
    fn test_strip_upload_prefix() {
        assert_eq!(
            strip_upload_prefix("20261123_181205_ab12cd_PPT---..pdf"),
            "PPT---..pdf"
        );
        assert_eq!(strip_upload_prefix("plain.pdf"), "plain.pdf");
        assert_eq!(
            strip_upload_prefix("20261123_181205_ABCDEF_upper.pdf"),
            "20261123_181205_ABCDEF_upper.pdf"
        );
    }

    #[test]
    fn test_incremental_stats_and_archive_cache() {
        let tmp = std::env::temp_dir().join(format!("u_rs_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("etc")).unwrap();
        fs::create_dir_all(tmp.join("public")).unwrap();
        fs::create_dir_all(tmp.join("logs")).unwrap();
        fs::create_dir_all(tmp.join("data/.tmp")).unwrap();
        fs::create_dir_all(tmp.join("data/inbox/archive/b1")).unwrap();

        fs::write(
            tmp.join("etc/u.env"),
            "U_PASS_SHA256=0d8cf20c38656c7b20f476d28de75a91d67c3446b7269e9b03e0a2a11cca7a81\n",
        )
        .unwrap();
        fs::write(tmp.join("etc/stats.env"), "STATS_EXCLUDE_IPS=1.2.3.4\n").unwrap();
        fs::write(
            tmp.join("etc/legacy-map.json"),
            r#"{"/u/old.pdf":"batches/b1/doc.pdf"}"#,
        )
        .unwrap();
        fs::write(
            tmp.join("public/manifest.json"),
            r#"{"batches":[{"files":[{"path":"batches/b1/doc.pdf"}]}],"references":[]}"#,
        )
        .unwrap();
        fs::write(
            tmp.join("data/inbox/20261129_100000_a1b2c3_new.pdf"),
            b"abc",
        )
        .unwrap();

        // Compressed archive with 1 download + 1 legacy download
        let arch_path = tmp.join("logs/requests-2026-11-28.jsonl.gz");
        {
            let f = File::create(&arch_path).unwrap();
            let mut gz = GzEncoder::new(f, Compression::default());
            writeln!(
                gz,
                r#"{{"msec":1700000001.0,"ip":"8.8.8.8","method":"GET","uri":"/u/files/batches/b1/doc.pdf","status":200,"bot_flag":0,"body_bytes":1024,"ua":"Mozilla/5.0"}}"#
            )
            .unwrap();
            writeln!(
                gz,
                r#"{{"msec":1700000002.0,"ip":"1.2.3.4","method":"GET","uri":"/u/files/batches/b1/doc.pdf","status":200,"bot_flag":0,"body_bytes":1024,"ua":"Mozilla/5.0"}}"#
            )
            .unwrap();
            writeln!(
                gz,
                r#"{{"msec":1700000003.0,"ip":"9.9.9.9","method":"GET","uri":"/u/old.pdf","status":200,"bot_flag":0,"body_bytes":512,"ua":"Mozilla/5.0"}}"#
            )
            .unwrap();
            gz.finish().unwrap();
        }

        // Live requests.jsonl with 206 dedup and curl exclusion
        fs::write(
            tmp.join("logs/requests.jsonl"),
            concat!(
                r#"{"msec":1700000100.0,"ip":"7.7.7.7","method":"GET","uri":"/u/files/batches/b1/doc.pdf","status":206,"bot_flag":0,"body_bytes":500,"ua":"Mozilla/5.0"}"#, "\n",
                r#"{"msec":1700000120.0,"ip":"7.7.7.7","method":"GET","uri":"/u/files/batches/b1/doc.pdf","status":206,"bot_flag":0,"body_bytes":500,"ua":"Mozilla/5.0"}"#, "\n",
                r#"{"msec":1700000130.0,"ip":"7.7.7.7","method":"GET","uri":"/u/files/batches/b1/doc.pdf","status":200,"bot_flag":0,"body_bytes":500,"ua":"curl/8.0"}"#, "\n",
            ),
        )
        .unwrap();

        let cfg = AppConfig::load(&tmp).unwrap();
        let mut eng = StatsEngine::new(cfg.clone());
        let parsed: StatsOutput = serde_json::from_str(&eng.cached_json).unwrap();
        assert_eq!(parsed.total_downloads, 3);
        assert_eq!(parsed.downloads.get("batches/b1/doc.pdf"), Some(&3));
        assert_eq!(parsed.receipts.len(), 1);
        assert_eq!(parsed.receipts[0].name, "new.pdf");
        assert_eq!(parsed.receipts[0].status, "pending");

        // Append another line live
        {
            let mut f = fs::OpenOptions::new()
                .append(true)
                .open(tmp.join("logs/requests.jsonl"))
                .unwrap();
            writeln!(
                f,
                r#"{{"msec":1700000200.0,"ip":"7.7.7.7","method":"GET","uri":"/u/files/batches/b1/doc.pdf","status":200,"bot_flag":0,"body_bytes":1000,"ua":"Mozilla/5.0"}}"#
            )
            .unwrap();
        }
        assert!(eng.refresh(false));
        let parsed2: StatsOutput = serde_json::from_str(&eng.cached_json).unwrap();
        assert_eq!(parsed2.total_downloads, 4);

        let _ = fs::remove_dir_all(&tmp);
    }
}
