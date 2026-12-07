use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::header::{CONTENT_LENGTH, COOKIE, RANGE, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode};
use axum::response::{IntoResponse, Json, Response};
use axum::routing::{delete, get, post, put};
use axum::Router;
use chrono::{FixedOffset, Utc};
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::fs;
use tokio::io::AsyncWriteExt;

use crate::ai_draft::{generate_email_draft, DraftCache, DraftTransport, ResolvedAttachmentMeta};
use crate::auth::{
    authenticate_passkey, build_clear_cookie, build_session_cookie, extract_cookie, now_unix,
    sign_session, verify_session_token, Role, SessionClaims,
};
use crate::config::{bytes_to_hex, Config, PublicSpaceSummary};
use crate::db::{Db, InboxReceipt};
use crate::spaces::{
    parse_upload_stored_name, resolve_authorized_space, resolve_inbox_file_path, sanitize_rel_path,
    sanitize_upload_filename, SpaceAccessError,
};

#[derive(Clone, Copy, Debug, Default)]
pub struct AuthAttemptState {
    pub failures: u32,
    pub window_start: i64,
    pub locked_until: i64,
}

pub struct AppState {
    pub config: Config,
    pub db: Db,
    pub dl_debounce: Mutex<HashMap<(String, String), i64>>,
    pub auth_failures: Mutex<HashMap<String, AuthAttemptState>>,
    pub draft_rate: Mutex<HashMap<String, (i64, u32)>>,
    pub draft_cache: DraftCache,
    pub draft_transport: Arc<dyn DraftTransport>,
    pub seq: Mutex<u64>,
}

#[derive(Deserialize)]
pub struct SpaceQuery {
    pub space: Option<String>,
}

#[derive(Serialize)]
struct AuthResponse {
    role: String,
    space: String,
    spaces: Vec<PublicSpaceSummary>,
}

#[derive(Serialize)]
struct StatsResponse {
    total_downloads: i64,
    downloads: HashMap<String, i64>,
    receipts: Vec<InboxReceipt>,
    space: String,
    role: String,
}

#[derive(Serialize)]
struct UploadResponse {
    ok: bool,
    space: String,
    stored_name: String,
    name: String,
    bytes: u64,
    sha256: String,
}

fn empty_status(status: StatusCode) -> Response {
    (status, "").into_response()
}

fn map_space_err(err: SpaceAccessError) -> Response {
    match err {
        SpaceAccessError::Forbidden => empty_status(StatusCode::FORBIDDEN),
        SpaceAccessError::NotFound => empty_status(StatusCode::NOT_FOUND),
    }
}

fn authenticate_request(
    state: &AppState,
    headers: &HeaderMap,
) -> Result<SessionClaims, StatusCode> {
    let cookie_hdr = headers
        .get(COOKIE)
        .and_then(|v| v.to_str().ok())
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let token = extract_cookie(cookie_hdr, "u_key").ok_or(StatusCode::UNAUTHORIZED)?;
    verify_session_token(&state.config.session_secret, token, now_unix())
        .ok_or(StatusCode::UNAUTHORIZED)
}

fn accessible_spaces(config: &Config, session: &SessionClaims) -> Vec<PublicSpaceSummary> {
    match session.role {
        Role::Admin => config
            .spaces
            .iter()
            .map(|s| PublicSpaceSummary {
                id: s.id.clone(),
                label: s.label.clone(),
            })
            .collect(),
        Role::Friend => config
            .space_by_id(&session.space_id)
            .map(|s| {
                vec![PublicSpaceSummary {
                    id: s.id.clone(),
                    label: s.label.clone(),
                }]
            })
            .unwrap_or_default(),
    }
}

fn should_count_download(state: &AppState, headers: &HeaderMap, key: (String, String)) -> bool {
    if let Some(range) = headers.get(RANGE).and_then(|v| v.to_str().ok()) {
        let lower = range.trim().to_ascii_lowercase();
        if !lower.starts_with("bytes=0-") {
            return false;
        }
    }
    let now = now_unix();
    let Ok(mut map) = state.dl_debounce.lock() else {
        return true;
    };
    if let Some(&prev) = map.get(&key) {
        if now - prev < 30 {
            return false;
        }
    }
    if map.len() > 2048 {
        map.retain(|_, &mut ts| now - ts < 60);
    }
    map.insert(key, now);
    true
}

fn accel_response(internal_uri: &str) -> Response {
    let Ok(hdr) = HeaderValue::from_str(internal_uri) else {
        return empty_status(StatusCode::BAD_REQUEST);
    };
    let mut resp = Response::new(Body::empty());
    *resp.status_mut() = StatusCode::OK;
    resp.headers_mut().insert("X-Accel-Redirect", hdr);
    resp
}

pub fn build_router(state: Arc<AppState>) -> Router {
    let upload_route = Router::new()
        .route("/u/put/{filename}", put(handle_put))
        .layer(DefaultBodyLimit::disable());

    Router::new()
        .route("/u/health", get(handle_health))
        .route("/u/auth", get(handle_auth_get).post(handle_auth_post))
        .route("/u/logout", post(handle_logout))
        .route("/u/spaces", get(handle_spaces))
        .route("/u/app/{*path}", get(handle_app_asset))
        .route("/u/fonts/{*path}", get(handle_font_asset))
        .route("/u/pdfjs/{*path}", get(handle_pdfjs_asset))
        .route("/u/manifest.json", get(handle_manifest))
        .route("/u/stats.json", get(handle_stats))
        .route("/u/files/{*path}", get(handle_file_download))
        .route("/u/view/{*path}", get(handle_file_view))
        .route("/u/inbox/files/{*path}", get(handle_inbox_download))
        .route("/u/inbox/view/{*path}", get(handle_inbox_view))
        .route("/u/email/draft", post(handle_email_draft))
        .route(
            "/u/admin/inbox/{space}/{name}",
            delete(handle_admin_delete_inbox),
        )
        .route("/u/admin/delete", post(handle_admin_delete_batch))
        .merge(upload_route)
        .layer(DefaultBodyLimit::max(64 * 1024))
        .with_state(state)
}

async fn handle_health() -> &'static str {
    "ok\n"
}

async fn handle_auth_get(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let active_space = match session.role {
        Role::Admin => state.config.default_space.clone(),
        Role::Friend => session.space_id.clone(),
    };
    let body = AuthResponse {
        role: session.role.as_str().to_string(),
        space: active_space,
        spaces: accessible_spaces(&state.config, &session),
    };
    (StatusCode::OK, Json(body)).into_response()
}

fn client_ip(headers: &HeaderMap) -> String {
    headers
        .get("X-Real-IP")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local")
        .to_string()
}

fn check_auth_cooldown(state: &AppState, ip: &str, now: i64) -> Option<i64> {
    let Ok(map) = state.auth_failures.lock() else {
        return None;
    };
    let st = map.get(ip)?;
    if st.locked_until > now {
        Some((st.locked_until - now).max(1))
    } else {
        None
    }
}

fn record_auth_failure(state: &AppState, ip: &str, now: i64) {
    let Ok(mut map) = state.auth_failures.lock() else {
        return;
    };
    if map.len() > 4096 {
        map.retain(|_, v| now - v.window_start < 1800 || v.locked_until > now);
    }
    let entry = map.entry(ip.to_string()).or_default();
    if entry.window_start == 0 || now - entry.window_start > 900 {
        entry.failures = 0;
        entry.window_start = now;
        entry.locked_until = 0;
    }
    entry.failures = entry.failures.saturating_add(1);
    if entry.failures >= 5 {
        let shift = (entry.failures - 5).min(4);
        let penalty = (60_i64 << shift).min(900);
        entry.locked_until = now + penalty;
    }
}

fn clear_auth_failures(state: &AppState, ip: &str) {
    if let Ok(mut map) = state.auth_failures.lock() {
        map.remove(ip);
    }
}

async fn handle_auth_post(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let ip = client_ip(&headers);
    let now = now_unix();
    if let Some(retry_after) = check_auth_cooldown(&state, &ip, now) {
        let mut resp = empty_status(StatusCode::TOO_MANY_REQUESTS);
        if let Ok(hdr) = HeaderValue::from_str(&retry_after.to_string()) {
            resp.headers_mut().insert("Retry-After", hdr);
        }
        return resp;
    }

    let pass_key = headers
        .get("X-Pass-Key")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let Some((space_id, role)) = authenticate_passkey(&state.config, pass_key) else {
        record_auth_failure(&state, &ip, now);
        return empty_status(StatusCode::UNAUTHORIZED);
    };
    clear_auth_failures(&state, &ip);
    let exp = now + state.config.session_ttl_secs;
    let claims = SessionClaims {
        space_id: space_id.clone(),
        role,
        exp,
    };
    let token = sign_session(&state.config.session_secret, &claims);
    let cookie = build_session_cookie(&token, state.config.session_ttl_secs);
    let body = AuthResponse {
        role: role.as_str().to_string(),
        space: space_id,
        spaces: accessible_spaces(&state.config, &claims),
    };
    let mut resp = (StatusCode::OK, Json(body)).into_response();
    if let Ok(hdr) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(SET_COOKIE, hdr);
    }
    resp
}

async fn handle_logout() -> Response {
    let mut resp = StatusCode::NO_CONTENT.into_response();
    if let Ok(hdr) = HeaderValue::from_str(&build_clear_cookie()) {
        resp.headers_mut().insert(SET_COOKIE, hdr);
    }
    resp
}

async fn handle_spaces(State(state): State<Arc<AppState>>, headers: HeaderMap) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let active_space = match session.role {
        Role::Admin => state.config.default_space.clone(),
        Role::Friend => session.space_id.clone(),
    };
    Json(AuthResponse {
        role: session.role.as_str().to_string(),
        space: active_space,
        spaces: accessible_spaces(&state.config, &session),
    })
    .into_response()
}

async fn enrich_manifest_reference_dates(
    raw: Vec<u8>,
    deliverables_dir: &std::path::Path,
) -> Vec<u8> {
    if !raw.windows(10).any(|w| w == b"references") {
        return raw;
    }
    let Ok(mut doc) = serde_json::from_slice::<serde_json::Value>(&raw) else {
        return raw;
    };
    let Some(refs_len) = doc
        .get("references")
        .and_then(|v| v.as_array())
        .map(|a| a.len())
    else {
        return raw;
    };
    if refs_len == 0 {
        return raw;
    }

    let updated_at = doc
        .get("updated_at")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim()
        .to_string();
    let sgt = FixedOffset::east_opt(8 * 3600).unwrap_or_else(|| FixedOffset::east_opt(0).unwrap());
    let mut changed = false;

    if let Some(refs) = doc.get_mut("references").and_then(|v| v.as_array_mut()) {
        for item in refs.iter_mut() {
            let Some(obj) = item.as_object_mut() else {
                continue;
            };
            let has_date = obj
                .get("date")
                .and_then(|v| v.as_str())
                .is_some_and(|s| !s.trim().is_empty());
            if has_date {
                continue;
            }
            let rel_opt = obj
                .get("path")
                .and_then(|v| v.as_str())
                .and_then(sanitize_rel_path);
            let mut inferred: Option<String> = None;
            if let Some(rel) = rel_opt {
                if let Ok(meta) = fs::metadata(deliverables_dir.join(rel)).await {
                    if let Ok(mtime) = meta.modified() {
                        let dt = chrono::DateTime::<Utc>::from(mtime).with_timezone(&sgt);
                        inferred = Some(dt.format("%Y-%m-%d").to_string());
                    }
                }
            }
            if inferred.is_none() && !updated_at.is_empty() {
                inferred = Some(updated_at.clone());
            }
            if let Some(date_str) = inferred {
                obj.insert("date".to_string(), serde_json::Value::String(date_str));
                changed = true;
            }
        }
    }

    if changed {
        serde_json::to_vec(&doc).unwrap_or(raw)
    } else {
        raw
    }
}

async fn handle_manifest(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SpaceQuery>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let space = match resolve_authorized_space(&state.config, &session, query.space.as_deref()) {
        Ok(s) => s,
        Err(err) => return map_space_err(err),
    };
    let content = match fs::read(&space.manifest_path).await {
        Ok(bytes) => enrich_manifest_reference_dates(bytes, &space.deliverables_dir).await,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            br#"{"version":1,"updated_at":"","batches":[],"references":[]}"#.to_vec()
        }
        Err(_) => return empty_status(StatusCode::INTERNAL_SERVER_ERROR),
    };
    (
        StatusCode::OK,
        [("content-type", "application/json; charset=utf-8")],
        content,
    )
        .into_response()
}

async fn handle_stats(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Query(query): Query<SpaceQuery>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let space = match resolve_authorized_space(&state.config, &session, query.space.as_deref()) {
        Ok(s) => s,
        Err(err) => return map_space_err(err),
    };
    let _ = state.db.sync_space_inbox(&space.id, &space.inbox_dir);
    let Ok(summary) = state.db.get_space_stats(&space.id) else {
        return empty_status(StatusCode::INTERNAL_SERVER_ERROR);
    };
    Json(StatsResponse {
        total_downloads: summary.total_downloads,
        downloads: summary.downloads,
        receipts: summary.receipts,
        space: space.id.clone(),
        role: session.role.as_str().to_string(),
    })
    .into_response()
}

async fn handle_put(
    State(state): State<Arc<AppState>>,
    Path(raw_filename): Path<String>,
    Query(query): Query<SpaceQuery>,
    req: Request<Body>,
) -> Response {
    let session = match authenticate_request(&state, req.headers()) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let space = match resolve_authorized_space(&state.config, &session, query.space.as_deref()) {
        Ok(s) => s,
        Err(err) => return map_space_err(err),
    };
    let Some(safe_name) = sanitize_upload_filename(&raw_filename) else {
        return empty_status(StatusCode::BAD_REQUEST);
    };
    let existing_inbox_bytes = state.db.total_inbox_bytes().unwrap_or(0);
    if let Some(len_hdr) = req.headers().get(CONTENT_LENGTH) {
        let Ok(len_str) = len_hdr.to_str() else {
            return empty_status(StatusCode::BAD_REQUEST);
        };
        let Ok(declared) = len_str.trim().parse::<u64>() else {
            return empty_status(StatusCode::BAD_REQUEST);
        };
        if declared > state.config.max_upload_bytes {
            return empty_status(StatusCode::PAYLOAD_TOO_LARGE);
        }
        if existing_inbox_bytes.saturating_add(declared) > state.config.max_inbox_bytes {
            return empty_status(StatusCode::INSUFFICIENT_STORAGE);
        }
    } else if existing_inbox_bytes >= state.config.max_inbox_bytes {
        return empty_status(StatusCode::INSUFFICIENT_STORAGE);
    }

    let tmp_dir = space.inbox_dir.join(".tmp");
    if fs::create_dir_all(&tmp_dir).await.is_err() {
        return empty_status(StatusCode::INTERNAL_SERVER_ERROR);
    }

    let now_dt = Utc::now();
    let stamp = now_dt.format("%Y%m%d_%H%M%S").to_string();
    let seq = {
        let mut g = state.seq.lock().unwrap_or_else(|e| e.into_inner());
        *g += 1;
        *g
    };
    let rand_hex = format!(
        "{:06x}",
        (now_dt.timestamp_subsec_micros() ^ (seq as u32)) & 0xff_ffff
    );
    let stored_name = format!("{stamp}_{rand_hex}_{safe_name}");
    let tmp_path = tmp_dir.join(format!("upload_{}_{}", std::process::id(), seq));
    let final_path = space.inbox_dir.join(&stored_name);

    let mut file = match fs::File::create(&tmp_path).await {
        Ok(f) => f,
        Err(_) => return empty_status(StatusCode::INTERNAL_SERVER_ERROR),
    };

    let mut stream = req.into_body().into_data_stream();
    let mut written: u64 = 0;
    let mut hasher = Sha256::new();

    while let Some(chunk_res) = stream.next().await {
        let Ok(chunk) = chunk_res else {
            let _ = fs::remove_file(&tmp_path).await;
            return empty_status(StatusCode::BAD_REQUEST);
        };
        written = written.saturating_add(chunk.len() as u64);
        if written > state.config.max_upload_bytes {
            let _ = fs::remove_file(&tmp_path).await;
            return empty_status(StatusCode::PAYLOAD_TOO_LARGE);
        }
        if existing_inbox_bytes.saturating_add(written) > state.config.max_inbox_bytes {
            let _ = fs::remove_file(&tmp_path).await;
            return empty_status(StatusCode::INSUFFICIENT_STORAGE);
        }
        hasher.update(&chunk);
        if file.write_all(&chunk).await.is_err() {
            let _ = fs::remove_file(&tmp_path).await;
            return empty_status(StatusCode::INTERNAL_SERVER_ERROR);
        }
    }

    if file.flush().await.is_err() || file.sync_all().await.is_err() {
        let _ = fs::remove_file(&tmp_path).await;
        return empty_status(StatusCode::INTERNAL_SERVER_ERROR);
    }
    drop(file);

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o640)).await;
    }

    if fs::rename(&tmp_path, &final_path).await.is_err() {
        let _ = fs::remove_file(&tmp_path).await;
        return empty_status(StatusCode::INTERNAL_SERVER_ERROR);
    }

    let sha256 = bytes_to_hex(&hasher.finalize());
    let _ = state.db.insert_inbox_item(
        &space.id,
        &stored_name,
        &safe_name,
        written,
        &sha256,
        now_dt.timestamp(),
    );

    (
        StatusCode::CREATED,
        Json(UploadResponse {
            ok: true,
            space: space.id.clone(),
            stored_name,
            name: safe_name,
            bytes: written,
            sha256,
        }),
    )
        .into_response()
}

async fn serve_authed_public_asset(
    state: &AppState,
    headers: &HeaderMap,
    raw_path: &str,
    subdir: &str,
    internal_prefix: &str,
    allowlist: Option<&[&str]>,
) -> Response {
    if let Err(st) = authenticate_request(state, headers) {
        return empty_status(st);
    }
    let Some(rel) = sanitize_rel_path(raw_path) else {
        return empty_status(StatusCode::NOT_FOUND);
    };
    if let Some(allowed) = allowlist {
        if !allowed.iter().any(|item| *item == rel) {
            return empty_status(StatusCode::NOT_FOUND);
        }
    }
    if !state.config.public_dir.join(subdir).join(&rel).is_file() {
        return empty_status(StatusCode::NOT_FOUND);
    }
    accel_response(&format!("{internal_prefix}/{rel}"))
}

async fn handle_app_asset(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(raw_path): Path<String>,
) -> Response {
    serve_authed_public_asset(
        &state,
        &headers,
        &raw_path,
        "app",
        "/u/_internal_app",
        Some(&["workspace.js", "workspace.css"]),
    )
    .await
}

async fn handle_font_asset(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(raw_path): Path<String>,
) -> Response {
    serve_authed_public_asset(
        &state,
        &headers,
        &raw_path,
        "fonts",
        "/u/_internal_fonts",
        None,
    )
    .await
}

async fn handle_pdfjs_asset(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(raw_path): Path<String>,
) -> Response {
    serve_authed_public_asset(
        &state,
        &headers,
        &raw_path,
        "pdfjs",
        "/u/_internal_pdfjs",
        None,
    )
    .await
}

async fn handle_file_download(
    State(state): State<Arc<AppState>>,
    method: Method,
    headers: HeaderMap,
    Path(raw_path): Path<String>,
    Query(query): Query<SpaceQuery>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let space = match resolve_authorized_space(&state.config, &session, query.space.as_deref()) {
        Ok(s) => s,
        Err(err) => return map_space_err(err),
    };
    let Some(rel) = sanitize_rel_path(&raw_path) else {
        return empty_status(StatusCode::NOT_FOUND);
    };
    let disk_path = space.deliverables_dir.join(&rel);
    if !disk_path.is_file() {
        return empty_status(StatusCode::NOT_FOUND);
    }
    if method == Method::GET {
        let client_ip = headers
            .get("X-Real-IP")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("-")
            .to_string();
        if should_count_download(&state, &headers, (client_ip, format!("{}:{rel}", space.id))) {
            let _ = state.db.record_download(&space.id, &rel);
        }
    }
    accel_response(&format!("{}/{}", space.internal_files_prefix, rel))
}

async fn handle_file_view(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(raw_path): Path<String>,
    Query(query): Query<SpaceQuery>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let space = match resolve_authorized_space(&state.config, &session, query.space.as_deref()) {
        Ok(s) => s,
        Err(err) => return map_space_err(err),
    };
    let Some(rel) = sanitize_rel_path(&raw_path) else {
        return empty_status(StatusCode::NOT_FOUND);
    };
    if !space.deliverables_dir.join(&rel).is_file() {
        return empty_status(StatusCode::NOT_FOUND);
    }
    accel_response(&format!("{}/{}", space.internal_view_prefix, rel))
}

async fn handle_inbox_download(
    State(state): State<Arc<AppState>>,
    method: Method,
    headers: HeaderMap,
    Path(raw_name): Path<String>,
    Query(query): Query<SpaceQuery>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let space = match resolve_authorized_space(&state.config, &session, query.space.as_deref()) {
        Ok(s) => s,
        Err(err) => return map_space_err(err),
    };
    let Some((_disk, subrel)) = resolve_inbox_file_path(space, &raw_name) else {
        return empty_status(StatusCode::NOT_FOUND);
    };
    if method == Method::GET {
        let client_ip = headers
            .get("X-Real-IP")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("-")
            .to_string();
        let rel_key = format!("inbox/{raw_name}");
        if should_count_download(
            &state,
            &headers,
            (client_ip, format!("{}:{rel_key}", space.id)),
        ) {
            let _ = state.db.record_download(&space.id, &rel_key);
        }
    }
    accel_response(&format!("{}/{}", space.internal_inbox_files_prefix, subrel))
}

async fn handle_inbox_view(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path(raw_name): Path<String>,
    Query(query): Query<SpaceQuery>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let space = match resolve_authorized_space(&state.config, &session, query.space.as_deref()) {
        Ok(s) => s,
        Err(err) => return map_space_err(err),
    };
    let Some((_disk, subrel)) = resolve_inbox_file_path(space, &raw_name) else {
        return empty_status(StatusCode::NOT_FOUND);
    };
    accel_response(&format!("{}/{}", space.internal_inbox_view_prefix, subrel))
}

async fn handle_admin_delete_inbox(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Path((space_id, raw_name)): Path<(String, String)>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    if session.role != Role::Admin {
        return empty_status(StatusCode::FORBIDDEN);
    }
    let Some(space) = state.config.space_by_id(&space_id) else {
        return empty_status(StatusCode::NOT_FOUND);
    };
    let Some((disk_path, _status)) = resolve_inbox_file_path(space, &raw_name) else {
        return empty_status(StatusCode::NOT_FOUND);
    };
    if fs::remove_file(&disk_path).await.is_err() {
        return empty_status(StatusCode::INTERNAL_SERVER_ERROR);
    }
    let _ = state.db.delete_inbox_item(&space.id, &raw_name);
    StatusCode::NO_CONTENT.into_response()
}

#[derive(Deserialize)]
struct AdminDeleteRequest {
    space: Option<String>,
    #[serde(default)]
    items: Vec<DraftAttachmentReq>,
}

#[derive(Serialize)]
struct AdminDeleteResponse {
    deleted: usize,
    failed: usize,
}

static MANIFEST_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn prune_manifest_entries(
    manifest_path: &std::path::Path,
    removed: &std::collections::HashSet<String>,
) -> Result<(), String> {
    if removed.is_empty() || !manifest_path.is_file() {
        return Ok(());
    }
    let _guard = MANIFEST_LOCK
        .lock()
        .map_err(|_| "manifest lock".to_string())?;
    let raw = std::fs::read(manifest_path).map_err(|e| format!("read manifest: {e}"))?;
    let mut doc: serde_json::Value =
        serde_json::from_slice(&raw).map_err(|e| format!("parse manifest: {e}"))?;

    if let Some(batches) = doc.get_mut("batches").and_then(|v| v.as_array_mut()) {
        batches.retain_mut(|batch| {
            let Some(files) = batch.get_mut("files").and_then(|v| v.as_array_mut()) else {
                return true;
            };
            files.retain(|f| {
                let p = f.get("path").and_then(|v| v.as_str()).unwrap_or("");
                !removed.contains(p)
            });
            !files.is_empty()
        });
    }
    if let Some(refs) = doc.get_mut("references").and_then(|v| v.as_array_mut()) {
        refs.retain(|r| {
            let p = r.get("path").and_then(|v| v.as_str()).unwrap_or("");
            !removed.contains(p)
        });
    }

    let out_bytes = serde_json::to_vec_pretty(&doc).map_err(|e| format!("encode manifest: {e}"))?;
    let parent = manifest_path
        .parent()
        .ok_or_else(|| "manifest parent missing".to_string())?;
    let tmp_path = parent.join(format!(".manifest-del-{}.tmp", std::process::id()));
    std::fs::write(&tmp_path, [&out_bytes[..], b"\n"].concat())
        .map_err(|e| format!("write tmp manifest: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o664));
    }
    if let Err(e) = std::fs::rename(&tmp_path, manifest_path) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("replace manifest: {e}"));
    }
    let gz_path = manifest_path.with_extension("json.gz");
    let _ = std::fs::remove_file(gz_path);
    Ok(())
}

async fn prune_empty_delivery_dirs(
    deliverables_dir: &std::path::Path,
    file_path: &std::path::Path,
) {
    let mut cur = file_path.parent();
    while let Some(dir) = cur {
        if dir == deliverables_dir
            || dir == deliverables_dir.join("batches")
            || dir == deliverables_dir.join("reference")
        {
            break;
        }
        if fs::remove_dir(dir).await.is_err() {
            break;
        }
        cur = dir.parent();
    }
}

async fn handle_admin_delete_batch(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<AdminDeleteRequest>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    if session.role != Role::Admin {
        return empty_status(StatusCode::FORBIDDEN);
    }
    let target_space_id = req
        .space
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(&session.space_id);
    let Some(space) = state.config.space_by_id(target_space_id) else {
        return empty_status(StatusCode::NOT_FOUND);
    };
    if req.items.is_empty() || req.items.len() > 100 {
        return empty_status(StatusCode::BAD_REQUEST);
    }

    let mut deleted: usize = 0;
    let mut failed: usize = 0;
    let mut removed_deliveries = std::collections::HashSet::new();

    for item in &req.items {
        let kind = item.kind.trim();
        let raw_path = item.path.trim();
        if kind == "inbox" {
            let Some((disk_path, _)) = resolve_inbox_file_path(space, raw_path) else {
                failed += 1;
                continue;
            };
            let rm_ok = match fs::remove_file(&disk_path).await {
                Ok(()) => true,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
                Err(_) => false,
            };
            if rm_ok {
                let _ = state.db.delete_inbox_item(&space.id, raw_path);
                deleted += 1;
            } else {
                failed += 1;
            }
        } else if kind == "delivery" {
            let Some(rel) = sanitize_rel_path(raw_path) else {
                failed += 1;
                continue;
            };
            let disk_path = space.deliverables_dir.join(&rel);
            let rm_ok = match fs::remove_file(&disk_path).await {
                Ok(()) => {
                    prune_empty_delivery_dirs(&space.deliverables_dir, &disk_path).await;
                    true
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => true,
                Err(_) => false,
            };
            if rm_ok {
                removed_deliveries.insert(rel);
                deleted += 1;
            } else {
                failed += 1;
            }
        } else {
            failed += 1;
        }
    }

    if !removed_deliveries.is_empty() {
        let manifest_path = space.manifest_path.clone();
        let res = tokio::task::spawn_blocking(move || {
            prune_manifest_entries(&manifest_path, &removed_deliveries)
        })
        .await;
        if !matches!(res, Ok(Ok(()))) {
            return empty_status(StatusCode::INTERNAL_SERVER_ERROR);
        }
    }

    (
        StatusCode::OK,
        Json(AdminDeleteResponse { deleted, failed }),
    )
        .into_response()
}

#[derive(Deserialize)]
struct DraftAttachmentReq {
    kind: String,
    path: String,
}

#[derive(Deserialize)]
struct EmailDraftRequest {
    space: Option<String>,
    #[serde(default)]
    attachments: Vec<DraftAttachmentReq>,
}

#[derive(Deserialize)]
struct ManifestFileRow {
    name: Option<String>,
    path: Option<String>,
    desc: Option<String>,
    lang: Option<String>,
    pages: Option<u64>,
    title: Option<String>,
    date: Option<String>,
}

#[derive(Deserialize)]
struct ManifestBatchRow {
    date: Option<String>,
    title: Option<String>,
    #[serde(default)]
    files: Vec<ManifestFileRow>,
}

#[derive(Deserialize)]
struct ManifestDoc {
    #[serde(default)]
    batches: Vec<ManifestBatchRow>,
    #[serde(default)]
    references: Vec<ManifestFileRow>,
}

fn check_draft_rate(state: &AppState, ip: &str, now: i64) -> Option<i64> {
    let Ok(mut map) = state.draft_rate.lock() else {
        return None;
    };
    if map.len() > 4096 {
        map.retain(|_, (ws, _)| now - *ws < 120);
    }
    let entry = map.entry(ip.to_string()).or_insert((now, 0));
    if now - entry.0 >= 60 {
        entry.0 = now;
        entry.1 = 0;
    }
    if entry.1 >= 15 {
        return Some((60 - (now - entry.0)).max(1));
    }
    entry.1 += 1;
    None
}

async fn handle_email_draft(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
    Json(req): Json<EmailDraftRequest>,
) -> Response {
    let session = match authenticate_request(&state, &headers) {
        Ok(s) => s,
        Err(st) => return empty_status(st),
    };
    let space = match resolve_authorized_space(&state.config, &session, req.space.as_deref()) {
        Ok(s) => s,
        Err(err) => return map_space_err(err),
    };
    if req.attachments.is_empty() || req.attachments.len() > 12 {
        return empty_status(StatusCode::BAD_REQUEST);
    }

    let ip = client_ip(&headers);
    let now = now_unix();
    if let Some(retry_after) = check_draft_rate(&state, &ip, now) {
        let mut resp = empty_status(StatusCode::TOO_MANY_REQUESTS);
        if let Ok(hdr) = HeaderValue::from_str(&retry_after.to_string()) {
            resp.headers_mut().insert("Retry-After", hdr);
        }
        return resp;
    }

    let manifest_doc = fs::read(&space.manifest_path)
        .await
        .ok()
        .and_then(|bytes| serde_json::from_slice::<ManifestDoc>(&bytes).ok());

    let mut manifest_meta: HashMap<String, (Option<String>, Option<String>, ManifestFileRow)> =
        HashMap::new();
    if let Some(doc) = manifest_doc {
        for batch in doc.batches {
            for f in batch.files {
                if let Some(ref p) = f.path {
                    manifest_meta.insert(p.clone(), (batch.title.clone(), batch.date.clone(), f));
                }
            }
        }
        for r in doc.references {
            if let Some(ref p) = r.path {
                manifest_meta.insert(p.clone(), (r.title.clone(), r.date.clone(), r));
            }
        }
    }

    let mut resolved = Vec::with_capacity(req.attachments.len());
    let mut total_bytes: u64 = 0;

    for item in &req.attachments {
        let kind = item.kind.trim();
        let raw_path = item.path.trim();
        if kind == "delivery" {
            let Some(rel) = sanitize_rel_path(raw_path) else {
                return empty_status(StatusCode::NOT_FOUND);
            };
            let disk = space.deliverables_dir.join(&rel);
            let Ok(meta) = fs::metadata(&disk).await else {
                return empty_status(StatusCode::NOT_FOUND);
            };
            if !meta.is_file() {
                return empty_status(StatusCode::NOT_FOUND);
            }
            let size = meta.len();
            total_bytes = total_bytes.saturating_add(size);
            let fallback_name = disk
                .file_name()
                .and_then(|s| s.to_str())
                .unwrap_or("document")
                .to_string();
            let (batch_title, batch_date, name, desc, lang, pages) =
                if let Some((bt, bd, mf)) = manifest_meta.get(&rel) {
                    (
                        bt.clone(),
                        bd.clone(),
                        mf.name.clone().unwrap_or(fallback_name),
                        mf.desc.clone(),
                        mf.lang.clone(),
                        mf.pages,
                    )
                } else {
                    (None, None, fallback_name, None, None, None)
                };
            resolved.push(ResolvedAttachmentMeta {
                kind: "delivery".to_string(),
                path: rel,
                name,
                bytes: size,
                batch_title,
                batch_date,
                desc,
                lang,
                pages,
                disk_path: Some(disk),
            });
        } else if kind == "inbox" {
            let Some((disk, _subrel)) = resolve_inbox_file_path(space, raw_path) else {
                return empty_status(StatusCode::NOT_FOUND);
            };
            let Ok(meta) = fs::metadata(&disk).await else {
                return empty_status(StatusCode::NOT_FOUND);
            };
            if !meta.is_file() {
                return empty_status(StatusCode::NOT_FOUND);
            }
            let size = meta.len();
            total_bytes = total_bytes.saturating_add(size);
            let (clean_name, _) = parse_upload_stored_name(raw_path);
            resolved.push(ResolvedAttachmentMeta {
                kind: "inbox".to_string(),
                path: raw_path.to_string(),
                name: clean_name,
                bytes: size,
                batch_title: None,
                batch_date: None,
                desc: None,
                lang: None,
                pages: None,
                disk_path: Some(disk),
            });
        } else {
            return empty_status(StatusCode::BAD_REQUEST);
        }
    }

    let draft = generate_email_draft(
        &state.config.ai,
        &state.draft_cache,
        state.draft_transport.as_ref(),
        &space.id,
        &resolved,
        total_bytes,
        now,
    )
    .await;
    (StatusCode::OK, Json(draft)).into_response()
}

pub fn run_server_addr(config: &Config) -> SocketAddr {
    config
        .bind_addr
        .parse()
        .expect("U_BACKEND_BIND must be valid host:port")
}
