use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::sync::Mutex;

use chrono::{DateTime, Utc};
use rusqlite::{params, Connection};
use serde::Serialize;

use crate::auth::now_unix;
use crate::config::Config;
use crate::spaces::parse_upload_stored_name;

pub struct Db {
    conn: Mutex<Connection>,
}

#[derive(Clone, Debug, Serialize)]
pub struct InboxReceipt {
    pub id: String,
    pub name: String,
    pub stored_name: String,
    pub bytes: u64,
    pub ts: String,
    pub status: String,
}

#[derive(Clone, Debug)]
pub struct SpaceStatsSummary {
    pub total_downloads: i64,
    pub downloads: HashMap<String, i64>,
    pub receipts: Vec<InboxReceipt>,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed creating db dir {}: {e}", parent.display()))?;
        }
        let conn = Connection::open(path)
            .map_err(|e| format!("SQLite open error {}: {e}", path.display()))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA cache_size = -1024;
             PRAGMA temp_store = MEMORY;
             CREATE TABLE IF NOT EXISTS downloads (
                 space_id TEXT NOT NULL,
                 rel_path TEXT NOT NULL,
                 count INTEGER NOT NULL DEFAULT 0,
                 last_at INTEGER NOT NULL DEFAULT 0,
                 PRIMARY KEY (space_id, rel_path)
             );
             CREATE TABLE IF NOT EXISTS inbox_items (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 space_id TEXT NOT NULL,
                 filename TEXT NOT NULL,
                 display_name TEXT NOT NULL DEFAULT '',
                 bytes INTEGER NOT NULL,
                 sha256 TEXT NOT NULL DEFAULT '',
                 uploaded_at INTEGER NOT NULL,
                 status TEXT NOT NULL DEFAULT 'pending',
                 UNIQUE(space_id, filename)
             );
             CREATE INDEX IF NOT EXISTS idx_inbox_space_time
                 ON inbox_items(space_id, uploaded_at DESC);",
        )
        .map_err(|e| format!("SQLite schema init error: {e}"))?;
        Ok(Self {
            conn: Mutex::new(conn),
        })
    }

    pub fn bootstrap(&self, config: &Config) -> Result<(), String> {
        self.seed_downloads_from_legacy_json(config)?;
        self.sync_all_inboxes(config)?;
        Ok(())
    }

    fn seed_downloads_from_legacy_json(&self, config: &Config) -> Result<(), String> {
        if !config.stats_seed_path.is_file() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|e| format!("db lock: {e}"))?;
        let existing: i64 = conn
            .query_row("SELECT COUNT(*) FROM downloads", [], |r| r.get(0))
            .map_err(|e| format!("count downloads: {e}"))?;
        if existing > 0 {
            return Ok(());
        }
        let Ok(raw) = fs::read_to_string(&config.stats_seed_path) else {
            return Ok(());
        };
        let Ok(val) = serde_json::from_str::<serde_json::Value>(&raw) else {
            return Ok(());
        };
        let Some(map) = val.get("downloads").and_then(|v| v.as_object()) else {
            return Ok(());
        };
        let now = now_unix();
        let tx = conn.transaction().map_err(|e| format!("tx begin: {e}"))?;
        for (rel, cnt_val) in map {
            let Some(cnt) = cnt_val.as_i64().filter(|&n| n > 0) else {
                continue;
            };
            tx.execute(
                "INSERT OR IGNORE INTO downloads (space_id, rel_path, count, last_at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![config.default_space, rel, cnt, now],
            )
            .map_err(|e| format!("seed download insert: {e}"))?;
        }
        tx.commit().map_err(|e| format!("seed commit: {e}"))?;
        Ok(())
    }

    pub fn sync_all_inboxes(&self, config: &Config) -> Result<(), String> {
        for sp in &config.spaces {
            let _ = self.sync_space_inbox(&sp.id, &sp.inbox_dir);
        }
        Ok(())
    }

    fn collect_dir_files(
        dir_path: &Path,
        status: &'static str,
        recursive_depth: u8,
        out: &mut Vec<(String, String, u64, i64, &'static str)>,
        seen: &mut HashSet<String>,
    ) {
        let Ok(read_dir) = fs::read_dir(dir_path) else {
            return;
        };
        for entry in read_dir.flatten() {
            let name_os = entry.file_name();
            let Some(filename) = name_os.to_str() else {
                continue;
            };
            if filename.starts_with('.') {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if meta.is_dir() {
                if recursive_depth > 0 && filename != "archive" {
                    Self::collect_dir_files(&entry.path(), status, recursive_depth - 1, out, seen);
                }
                continue;
            }
            if !meta.is_file() {
                continue;
            }
            let (display_name, parsed_ts) = parse_upload_stored_name(filename);
            let uploaded_at = parsed_ts.unwrap_or_else(|| {
                meta.modified()
                    .ok()
                    .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                    .map(|d| d.as_secs() as i64)
                    .unwrap_or_else(now_unix)
            });
            seen.insert(filename.to_string());
            out.push((
                filename.to_string(),
                display_name,
                meta.len(),
                uploaded_at,
                status,
            ));
        }
    }

    pub fn sync_space_inbox(&self, space_id: &str, inbox_dir: &Path) -> Result<(), String> {
        let mut disk_entries: Vec<(String, String, u64, i64, &'static str)> = Vec::new();
        let mut present_names: HashSet<String> = HashSet::new();

        Self::collect_dir_files(
            inbox_dir,
            "pending",
            0,
            &mut disk_entries,
            &mut present_names,
        );
        Self::collect_dir_files(
            &inbox_dir.join("archive"),
            "archived",
            3,
            &mut disk_entries,
            &mut present_names,
        );

        let mut conn = self.conn.lock().map_err(|e| format!("db lock: {e}"))?;
        let tx = conn.transaction().map_err(|e| format!("tx: {e}"))?;
        for (filename, display_name, bytes, uploaded_at, status) in disk_entries {
            tx.execute(
                "INSERT INTO inbox_items (space_id, filename, display_name, bytes, sha256, uploaded_at, status)
                 VALUES (?1, ?2, ?3, ?4, '', ?5, ?6)
                 ON CONFLICT(space_id, filename) DO UPDATE SET
                   status = excluded.status,
                   bytes = excluded.bytes",
                params![space_id, filename, display_name, bytes as i64, uploaded_at, status],
            )
            .map_err(|e| format!("sync upsert inbox: {e}"))?;
        }
        // Prune rows whose underlying file was removed externally
        let mut stmt = tx
            .prepare("SELECT filename FROM inbox_items WHERE space_id = ?1")
            .map_err(|e| format!("prep prune: {e}"))?;
        let stored_rows: Vec<String> = stmt
            .query_map(params![space_id], |r| r.get(0))
            .map_err(|e| format!("query prune: {e}"))?
            .filter_map(Result::ok)
            .collect();
        drop(stmt);
        for old in stored_rows {
            if !present_names.contains(&old) {
                tx.execute(
                    "DELETE FROM inbox_items WHERE space_id = ?1 AND filename = ?2",
                    params![space_id, old],
                )
                .map_err(|e| format!("prune missing inbox: {e}"))?;
            }
        }
        tx.commit().map_err(|e| format!("sync commit: {e}"))?;
        Ok(())
    }

    pub fn record_download(&self, space_id: &str, rel_path: &str) -> Result<(), String> {
        let now = now_unix();
        let conn = self.conn.lock().map_err(|e| format!("db lock: {e}"))?;
        conn.execute(
            "INSERT INTO downloads (space_id, rel_path, count, last_at)
             VALUES (?1, ?2, 1, ?3)
             ON CONFLICT(space_id, rel_path) DO UPDATE SET
               count = count + 1,
               last_at = excluded.last_at",
            params![space_id, rel_path, now],
        )
        .map_err(|e| format!("record download: {e}"))?;
        Ok(())
    }

    pub fn insert_inbox_item(
        &self,
        space_id: &str,
        filename: &str,
        display_name: &str,
        bytes: u64,
        sha256: &str,
        uploaded_at: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| format!("db lock: {e}"))?;
        conn.execute(
            "INSERT INTO inbox_items (space_id, filename, display_name, bytes, sha256, uploaded_at, status)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pending')
             ON CONFLICT(space_id, filename) DO UPDATE SET
               display_name = excluded.display_name,
               bytes = excluded.bytes,
               sha256 = excluded.sha256,
               uploaded_at = excluded.uploaded_at,
               status = 'pending'",
            params![space_id, filename, display_name, bytes as i64, sha256, uploaded_at],
        )
        .map_err(|e| format!("insert inbox item: {e}"))?;
        Ok(())
    }

    pub fn delete_inbox_item(&self, space_id: &str, filename: &str) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| format!("db lock: {e}"))?;
        let changed = conn
            .execute(
                "DELETE FROM inbox_items WHERE space_id = ?1 AND filename = ?2",
                params![space_id, filename],
            )
            .map_err(|e| format!("delete inbox item: {e}"))?;
        Ok(changed > 0)
    }

    pub fn total_inbox_bytes(&self) -> Result<u64, String> {
        let conn = self.conn.lock().map_err(|e| format!("db lock: {e}"))?;
        let total: i64 = conn
            .query_row("SELECT COALESCE(SUM(bytes), 0) FROM inbox_items", [], |r| {
                r.get(0)
            })
            .map_err(|e| format!("sum inbox bytes: {e}"))?;
        Ok(total.max(0) as u64)
    }

    pub fn get_space_stats(&self, space_id: &str) -> Result<SpaceStatsSummary, String> {
        let conn = self.conn.lock().map_err(|e| format!("db lock: {e}"))?;
        let mut downloads = HashMap::new();
        let mut total_downloads: i64 = 0;

        {
            let mut stmt = conn
                .prepare("SELECT rel_path, count FROM downloads WHERE space_id = ?1")
                .map_err(|e| format!("prep dl: {e}"))?;
            let rows = stmt
                .query_map(params![space_id], |r| {
                    Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
                })
                .map_err(|e| format!("query dl: {e}"))?;
            for row in rows.flatten() {
                total_downloads += row.1;
                downloads.insert(row.0, row.1);
            }
        }

        let mut receipts = Vec::new();
        {
            let mut stmt = conn
                .prepare(
                    "SELECT filename, display_name, bytes, uploaded_at, status
                     FROM inbox_items
                     WHERE space_id = ?1
                     ORDER BY uploaded_at DESC, id DESC
                     LIMIT 200",
                )
                .map_err(|e| format!("prep inbox: {e}"))?;
            let rows = stmt
                .query_map(params![space_id], |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, i64>(3)?,
                        r.get::<_, String>(4)?,
                    ))
                })
                .map_err(|e| format!("query inbox: {e}"))?;
            for (stored_name, display_name, bytes, uploaded_at, status) in rows.flatten() {
                let ts = DateTime::<Utc>::from_timestamp(uploaded_at, 0)
                    .map(|dt| dt.format("%Y-%m-%dT%H:%M:%SZ").to_string())
                    .unwrap_or_default();
                let name = if display_name.is_empty() {
                    parse_upload_stored_name(&stored_name).0
                } else {
                    display_name
                };
                receipts.push(InboxReceipt {
                    id: stored_name.clone(),
                    name,
                    stored_name,
                    bytes: bytes.max(0) as u64,
                    ts,
                    status,
                });
            }
        }

        Ok(SpaceStatsSummary {
            total_downloads,
            downloads,
            receipts,
        })
    }
}
