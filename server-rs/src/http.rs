use crate::config::{AppConfig, validate_deliverable_rel, validate_upload_filename};
use crate::stats::StatsEngine;
use std::collections::VecDeque;
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::Duration;

const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_CHUNK_LINE_BYTES: usize = 4 * 1024;
const MAX_UPLOAD_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB
const IO_BUF_SIZE: usize = 64 * 1024;
const WORKER_COUNT: usize = 8;
const MAX_QUEUE: usize = 64;

static PUT_SEQ: AtomicU64 = AtomicU64::new(1);

pub struct SharedState {
    pub cfg: AppConfig,
    pub stats: Mutex<StatsEngine>,
}

struct TempGuard(Option<PathBuf>);
impl Drop for TempGuard {
    fn drop(&mut self) {
        if let Some(p) = self.0.take() {
            let _ = fs::remove_file(p);
        }
    }
}

pub fn serve(listen_addr: &str, state: Arc<SharedState>) -> io::Result<()> {
    let listener = TcpListener::bind(listen_addr)?;
    let queue: Arc<(Mutex<VecDeque<TcpStream>>, Condvar)> = Arc::new((
        Mutex::new(VecDeque::with_capacity(MAX_QUEUE)),
        Condvar::new(),
    ));

    for _ in 0..WORKER_COUNT {
        let q = Arc::clone(&queue);
        let st = Arc::clone(&state);
        thread::spawn(move || {
            loop {
                let stream = {
                    let (lock, cvar) = &*q;
                    let mut guard = lock.lock().unwrap();
                    while guard.is_empty() {
                        guard = cvar.wait(guard).unwrap();
                    }
                    guard.pop_front().unwrap()
                };
                handle_connection(stream, &st);
            }
        });
    }

    for incoming in listener.incoming() {
        match incoming {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                let (lock, cvar) = &*queue;
                let mut guard = lock.lock().unwrap();
                if guard.len() >= MAX_QUEUE {
                    drop(guard);
                    drop(stream);
                    continue;
                }
                guard.push_back(stream);
                cvar.notify_one();
            }
            Err(e) => {
                eprintln!("[warn] accept error: {e}");
                thread::sleep(Duration::from_millis(50));
            }
        }
    }
    Ok(())
}

struct RequestHead {
    method: String,
    path: String,
    version: String,
    cookie_u_key: Option<String>,
    x_pass_key: Option<String>,
    content_length: Option<u64>,
    chunked: bool,
    expect_100: bool,
    connection_close: bool,
}

pub fn handle_connection(stream: TcpStream, state: &SharedState) {
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let Ok(write_stream) = stream.try_clone() else {
        return;
    };
    let mut reader = BufReader::with_capacity(16 * 1024, stream);
    let mut writer = write_stream;

    for req_idx in 0..64 {
        let idle_secs = if req_idx == 0 { 15 } else { 10 };
        let _ = reader
            .get_ref()
            .set_read_timeout(Some(Duration::from_secs(idle_secs)));

        let head = match read_request_head(&mut reader) {
            Ok(Some(h)) => h,
            Ok(None) => break,
            Err(status) => {
                let _ = write_simple_response(&mut writer, status, "", &[], true);
                break;
            }
        };

        let keep_alive = head.version == "HTTP/1.1" && !head.connection_close;
        let close_after = dispatch(&head, &mut reader, &mut writer, state, !keep_alive);
        if close_after || !keep_alive {
            break;
        }
    }
}

enum LineReadError {
    TooLong,
    InvalidUtf8,
    Io,
}

fn read_line_bounded<R: BufRead>(
    reader: &mut R,
    max_bytes: usize,
) -> Result<Option<String>, LineReadError> {
    let mut raw = Vec::new();
    loop {
        let avail = reader.fill_buf().map_err(|_| LineReadError::Io)?;
        if avail.is_empty() {
            if raw.is_empty() {
                return Ok(None);
            }
            return String::from_utf8(raw)
                .map(Some)
                .map_err(|_| LineReadError::InvalidUtf8);
        }
        if let Some(pos) = avail.iter().position(|&b| b == b'\n') {
            let take = pos + 1;
            if raw.len().saturating_add(take) > max_bytes {
                return Err(LineReadError::TooLong);
            }
            raw.extend_from_slice(&avail[..take]);
            reader.consume(take);
            return String::from_utf8(raw)
                .map(Some)
                .map_err(|_| LineReadError::InvalidUtf8);
        }
        let chunk_len = avail.len();
        if raw.len().saturating_add(chunk_len) > max_bytes {
            return Err(LineReadError::TooLong);
        }
        raw.extend_from_slice(avail);
        reader.consume(chunk_len);
    }
}

fn read_request_head(reader: &mut BufReader<TcpStream>) -> Result<Option<RequestHead>, u16> {
    let mut lines: Vec<String> = Vec::new();
    let mut total = 0usize;

    loop {
        let remaining = MAX_HEADER_BYTES.saturating_sub(total);
        if remaining == 0 {
            return Err(431);
        }
        match read_line_bounded(reader, remaining) {
            Ok(None) => {
                if lines.is_empty() {
                    return Ok(None);
                }
                return Err(400);
            }
            Ok(Some(line)) => {
                total += line.len();
                if line == "\r\n" || line == "\n" {
                    if lines.is_empty() {
                        continue;
                    }
                    break;
                }
                let trimmed = line.trim_end_matches(&['\r', '\n'][..]).to_string();
                lines.push(trimmed);
            }
            Err(LineReadError::TooLong) => return Err(431),
            Err(LineReadError::InvalidUtf8) => return Err(400),
            Err(LineReadError::Io) => return Ok(None),
        }
    }

    let mut req_parts = lines[0].split_whitespace();
    let Some(method) = req_parts.next().map(str::to_string) else {
        return Err(400);
    };
    let Some(target) = req_parts.next() else {
        return Err(400);
    };
    let version = req_parts.next().unwrap_or("HTTP/1.0").to_string();
    let path = target.split('?').next().unwrap_or(target).to_string();

    let mut cookie_u_key = None;
    let mut x_pass_key = None;
    let mut content_length = None;
    let mut chunked = false;
    let mut expect_100 = false;
    let mut connection_close = false;

    for h in &lines[1..] {
        let Some((name, val)) = h.split_once(':') else {
            continue;
        };
        let lname = name.trim().to_ascii_lowercase();
        let val = val.trim();
        match lname.as_str() {
            "cookie" => {
                if let Some(v) = extract_cookie(val, "u_key") {
                    cookie_u_key = Some(v);
                }
            }
            "x-pass-key" => {
                x_pass_key = Some(val.to_string());
            }
            "content-length" => {
                let parsed = val.parse::<u64>().map_err(|_| 400u16)?;
                content_length = Some(parsed);
            }
            "transfer-encoding" => {
                if val.to_ascii_lowercase().contains("chunked") {
                    chunked = true;
                }
            }
            "expect" => {
                if val.eq_ignore_ascii_case("100-continue") {
                    expect_100 = true;
                }
            }
            "connection" if val.to_ascii_lowercase().contains("close") => {
                connection_close = true;
            }
            _ => {}
        }
    }

    Ok(Some(RequestHead {
        method,
        path,
        version,
        cookie_u_key,
        x_pass_key,
        content_length,
        chunked,
        expect_100,
        connection_close,
    }))
}

fn extract_cookie(header_val: &str, name: &str) -> Option<String> {
    for part in header_val.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=')
            && k.trim() == name
        {
            return Some(v.trim().to_string());
        }
    }
    None
}

fn is_cookie_authed(head: &RequestHead, cfg: &AppConfig) -> bool {
    head.cookie_u_key
        .as_deref()
        .map(|k| cfg.verify_pass_key(k))
        .unwrap_or(false)
}

fn dispatch(
    head: &RequestHead,
    reader: &mut BufReader<TcpStream>,
    writer: &mut TcpStream,
    state: &SharedState,
    close_conn: bool,
) -> bool {
    let m = head.method.as_str();
    let p = head.path.as_str();

    // Drain small body for non-PUT requests if any Content-Length <= 64KB, else close
    if m != "PUT" {
        if head.chunked {
            let _ = write_simple_response(writer, 400, "", &[], true);
            return true;
        }
        if let Some(len) = head.content_length {
            if len > 65536 {
                let _ = write_simple_response(writer, 413, "", &[], true);
                return true;
            }
            if len > 0 && io::copy(&mut reader.take(len), &mut io::sink()).is_err() {
                return true;
            }
        }
    }

    match (m, p) {
        ("GET" | "HEAD", "/u/healthz") => {
            let body = if m == "HEAD" { "" } else { "ok\n" };
            let _ = write_simple_response(
                writer,
                200,
                body,
                &[("Content-Type", "text/plain; charset=utf-8")],
                close_conn,
            );
            false
        }
        ("GET" | "HEAD", "/u/auth") => {
            let ok = is_cookie_authed(head, &state.cfg);
            let status = if ok { 204 } else { 401 };
            let _ = write_simple_response(
                writer,
                status,
                "",
                &[
                    ("Cache-Control", "no-store"),
                    ("X-Content-Type-Options", "nosniff"),
                    ("X-Robots-Tag", "noindex, nofollow, noai, noimageai"),
                ],
                close_conn,
            );
            false
        }
        ("POST", "/u/auth") => {
            let ok = is_cookie_authed(head, &state.cfg)
                || head
                    .x_pass_key
                    .as_deref()
                    .map(|k| state.cfg.verify_pass_key(k))
                    .unwrap_or(false);
            if ok {
                let cookie = format!(
                    "u_key={}; Path=/u; Max-Age=604800; HttpOnly; Secure; SameSite=Strict",
                    state.cfg.pass_sha256
                );
                let _ = write_simple_response(
                    writer,
                    204,
                    "",
                    &[
                        ("Cache-Control", "no-store"),
                        ("X-Content-Type-Options", "nosniff"),
                        ("X-Robots-Tag", "noindex, nofollow, noai, noimageai"),
                        ("Set-Cookie", &cookie),
                    ],
                    close_conn,
                );
            } else {
                let _ = write_simple_response(
                    writer,
                    401,
                    "",
                    &[
                        ("Cache-Control", "no-store"),
                        ("X-Content-Type-Options", "nosniff"),
                        ("X-Robots-Tag", "noindex, nofollow, noai, noimageai"),
                    ],
                    close_conn,
                );
            }
            false
        }
        ("POST", "/u/logout") => {
            let _ = write_simple_response(
                writer,
                204,
                "",
                &[
                    ("Cache-Control", "no-store"),
                    ("X-Content-Type-Options", "nosniff"),
                    (
                        "Set-Cookie",
                        "u_key=; Path=/u; Max-Age=0; HttpOnly; Secure; SameSite=Strict",
                    ),
                ],
                close_conn,
            );
            false
        }
        ("GET" | "HEAD", "/u/manifest.json") => {
            if !is_cookie_authed(head, &state.cfg) {
                let _ = write_simple_response(writer, 403, "", &[], close_conn);
                return false;
            }
            let manifest_path = state.cfg.root.join("public/manifest.json");
            match fs::read_to_string(&manifest_path) {
                Ok(content) => {
                    let body = if m == "HEAD" { "" } else { content.as_str() };
                    let _ = write_json_response(writer, 200, body, content.len(), close_conn);
                }
                Err(_) => {
                    let _ = write_simple_response(writer, 404, "", &[], close_conn);
                }
            }
            false
        }
        ("GET" | "HEAD", "/u/stats.json") => {
            if !is_cookie_authed(head, &state.cfg) {
                let _ = write_simple_response(writer, 403, "", &[], close_conn);
                return false;
            }
            let json_str = {
                let mut eng = state.stats.lock().unwrap();
                eng.refresh(false);
                eng.cached_json.clone()
            };
            let body = if m == "HEAD" { "" } else { json_str.as_str() };
            let _ = write_json_response(writer, 200, body, json_str.len(), close_conn);
            false
        }
        ("GET" | "HEAD", path) if path.starts_with("/u/files/") => {
            serve_accel(
                head,
                writer,
                state,
                &path["/u/files/".len()..],
                "/u/_internal_files/",
                close_conn,
            );
            false
        }
        ("GET" | "HEAD", path) if path.starts_with("/u/view/") => {
            serve_accel(
                head,
                writer,
                state,
                &path["/u/view/".len()..],
                "/u/_internal_view/",
                close_conn,
            );
            false
        }
        ("PUT", path) if path.starts_with("/u/put/") => {
            handle_put(head, reader, writer, state, &path["/u/put/".len()..])
        }
        _ => {
            let _ = write_simple_response(writer, 404, "", &[], close_conn);
            false
        }
    }
}

fn serve_accel(
    head: &RequestHead,
    writer: &mut TcpStream,
    state: &SharedState,
    raw_rel: &str,
    internal_prefix: &str,
    close_conn: bool,
) {
    if !is_cookie_authed(head, &state.cfg) {
        let _ = write_simple_response(writer, 403, "", &[], close_conn);
        return;
    }
    let Ok(decoded_rel) = validate_deliverable_rel(raw_rel) else {
        let _ = write_simple_response(writer, 404, "", &[], close_conn);
        return;
    };
    let deliverables_root = state.cfg.root.join("data/deliverables");
    let target = deliverables_root.join(&decoded_rel);
    if !target.is_file() {
        let _ = write_simple_response(writer, 404, "", &[], close_conn);
        return;
    }
    // Check canonical containment inside deliverables_root
    if let (Ok(canon_root), Ok(canon_target)) = (
        fs::canonicalize(&deliverables_root),
        fs::canonicalize(&target),
    ) && !canon_target.starts_with(&canon_root)
    {
        let _ = write_simple_response(writer, 404, "", &[], close_conn);
        return;
    }

    let accel_uri = format!("{internal_prefix}{raw_rel}");
    let _ = write_simple_response(
        writer,
        200,
        "",
        &[("X-Accel-Redirect", &accel_uri)],
        close_conn,
    );
}

fn handle_put(
    head: &RequestHead,
    reader: &mut BufReader<TcpStream>,
    writer: &mut TcpStream,
    state: &SharedState,
    raw_name: &str,
) -> bool {
    if !is_cookie_authed(head, &state.cfg) {
        let _ = write_simple_response(writer, 401, "", &[], true);
        return true;
    }
    let Ok(filename) = validate_upload_filename(raw_name) else {
        let _ = write_simple_response(writer, 400, "", &[], true);
        return true;
    };
    if !head.chunked && head.content_length.is_none() {
        let _ = write_simple_response(writer, 411, "", &[], true);
        return true;
    }
    if let Some(len) = head.content_length
        && len > MAX_UPLOAD_BYTES
    {
        let _ = write_simple_response(writer, 413, "", &[], true);
        return true;
    }

    let tmp_dir = state.cfg.root.join("data/.tmp");
    let inbox_dir = state.cfg.root.join("data/inbox");
    if fs::create_dir_all(&tmp_dir).is_err() || fs::create_dir_all(&inbox_dir).is_err() {
        let _ = write_simple_response(writer, 500, "", &[], true);
        return true;
    }

    if head.expect_100
        && (writer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").is_err() || writer.flush().is_err())
    {
        return true;
    }

    let _ = reader
        .get_ref()
        .set_read_timeout(Some(Duration::from_secs(300)));

    let seq = PUT_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = tmp_dir.join(format!(".put.{}.{}", std::process::id(), seq));
    let mut guard = TempGuard(Some(tmp_path.clone()));

    let mut out_file = match File::create(&tmp_path) {
        Ok(f) => f,
        Err(_) => {
            let _ = write_simple_response(writer, 500, "", &[], true);
            return true;
        }
    };

    let write_res = if head.chunked {
        stream_chunked_body(reader, &mut out_file, MAX_UPLOAD_BYTES)
    } else {
        stream_fixed_body(reader, &mut out_file, head.content_length.unwrap_or(0))
    };

    match write_res {
        Ok(()) => {}
        Err(PutError::TooLarge) => {
            let _ = write_simple_response(writer, 413, "", &[], true);
            return true;
        }
        Err(PutError::BadRequest) => {
            let _ = write_simple_response(writer, 400, "", &[], true);
            return true;
        }
        Err(PutError::Io) => {
            return true;
        }
    }

    if out_file.flush().is_err()
        || out_file
            .set_permissions(fs::Permissions::from_mode(0o660))
            .is_err()
    {
        let _ = write_simple_response(writer, 500, "", &[], true);
        return true;
    }
    drop(out_file);

    let dest_path = inbox_dir.join(&filename);
    let existed = dest_path.exists();
    if fs::rename(&tmp_path, &dest_path).is_err() {
        let _ = write_simple_response(writer, 500, "", &[], true);
        return true;
    }
    guard.0 = None;

    {
        let mut eng = state.stats.lock().unwrap();
        eng.mark_inbox_dirty();
    }

    let status = if existed { 204 } else { 201 };
    let _ = write_simple_response(
        writer,
        status,
        "",
        &[
            ("Strict-Transport-Security", "max-age=31536000"),
            ("X-Content-Type-Options", "nosniff"),
        ],
        head.connection_close || head.version != "HTTP/1.1",
    );
    head.connection_close || head.version != "HTTP/1.1"
}

enum PutError {
    TooLarge,
    BadRequest,
    Io,
}

fn stream_fixed_body(
    reader: &mut BufReader<TcpStream>,
    out: &mut File,
    total: u64,
) -> Result<(), PutError> {
    let mut buf = vec![0u8; IO_BUF_SIZE];
    let mut rem = total;
    while rem > 0 {
        let to_read = usize::try_from(rem.min(buf.len() as u64)).unwrap_or(IO_BUF_SIZE);
        let n = reader.read(&mut buf[..to_read]).map_err(|_| PutError::Io)?;
        if n == 0 {
            return Err(PutError::Io);
        }
        out.write_all(&buf[..n]).map_err(|_| PutError::Io)?;
        rem -= n as u64;
    }
    Ok(())
}

fn stream_chunked_body(
    reader: &mut BufReader<TcpStream>,
    out: &mut File,
    max_bytes: u64,
) -> Result<(), PutError> {
    let mut buf = vec![0u8; IO_BUF_SIZE];
    let mut written: u64 = 0;

    loop {
        let size_line = match read_line_bounded(reader, MAX_CHUNK_LINE_BYTES) {
            Ok(Some(line)) => line,
            Ok(None) | Err(LineReadError::InvalidUtf8) => return Err(PutError::BadRequest),
            Err(LineReadError::TooLong) => return Err(PutError::TooLarge),
            Err(LineReadError::Io) => return Err(PutError::Io),
        };
        let size_hex = size_line
            .trim_end_matches(&['\r', '\n'][..])
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_len = u64::from_str_radix(size_hex, 16).map_err(|_| PutError::BadRequest)?;
        if chunk_len == 0 {
            // Drain bounded trailing headers until empty line
            let mut trailer_bytes = 0usize;
            loop {
                let remaining = MAX_HEADER_BYTES.saturating_sub(trailer_bytes);
                if remaining == 0 {
                    return Err(PutError::TooLarge);
                }
                match read_line_bounded(reader, remaining.min(MAX_CHUNK_LINE_BYTES)) {
                    Ok(None) => break,
                    Ok(Some(tr)) => {
                        trailer_bytes += tr.len();
                        if tr == "\r\n" || tr == "\n" {
                            break;
                        }
                    }
                    Err(LineReadError::TooLong) => return Err(PutError::TooLarge),
                    Err(LineReadError::InvalidUtf8) => return Err(PutError::BadRequest),
                    Err(LineReadError::Io) => return Err(PutError::Io),
                }
            }
            return Ok(());
        }
        if written.saturating_add(chunk_len) > max_bytes {
            return Err(PutError::TooLarge);
        }
        let mut rem = chunk_len;
        while rem > 0 {
            let to_read = usize::try_from(rem.min(buf.len() as u64)).unwrap_or(IO_BUF_SIZE);
            let rn = reader.read(&mut buf[..to_read]).map_err(|_| PutError::Io)?;
            if rn == 0 {
                return Err(PutError::Io);
            }
            out.write_all(&buf[..rn]).map_err(|_| PutError::Io)?;
            rem -= rn as u64;
            written += rn as u64;
        }
        // Expect CRLF after chunk
        let mut crlf = [0u8; 2];
        reader
            .read_exact(&mut crlf)
            .map_err(|_| PutError::BadRequest)?;
        if crlf != *b"\r\n" {
            return Err(PutError::BadRequest);
        }
    }
}

fn write_json_response(
    writer: &mut TcpStream,
    status: u16,
    body: &str,
    content_len: usize,
    close_conn: bool,
) -> io::Result<()> {
    let conn_hdr = if close_conn { "close" } else { "keep-alive" };
    let header = format!(
        "HTTP/1.1 {} {}\r\n\
         Content-Type: application/json\r\n\
         Content-Length: {}\r\n\
         Connection: {}\r\n\
         Strict-Transport-Security: max-age=31536000\r\n\
         X-Robots-Tag: noindex, nofollow, noarchive, nosnippet, noimageindex, notranslate, max-snippet:0, noai, noimageai\r\n\
         TDM-Reservation: 1\r\n\
         X-Content-Type-Options: nosniff\r\n\
         Cache-Control: private, no-cache\r\n\r\n",
        status,
        reason_phrase(status),
        content_len,
        conn_hdr
    );
    writer.write_all(header.as_bytes())?;
    if !body.is_empty() {
        writer.write_all(body.as_bytes())?;
    }
    writer.flush()
}

fn write_simple_response(
    writer: &mut TcpStream,
    status: u16,
    body: &str,
    headers: &[(&str, &str)],
    close_conn: bool,
) -> io::Result<()> {
    let conn_hdr = if close_conn { "close" } else { "keep-alive" };
    let mut out = format!(
        "HTTP/1.1 {} {}\r\nConnection: {}\r\n",
        status,
        reason_phrase(status),
        conn_hdr
    );
    if status != 204 {
        out.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    for (k, v) in headers {
        out.push_str(&format!("{k}: {v}\r\n"));
    }
    out.push_str("\r\n");
    writer.write_all(out.as_bytes())?;
    if !body.is_empty() && status != 204 {
        writer.write_all(body.as_bytes())?;
    }
    writer.flush()
}

fn reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        411 => "Length Required",
        413 => "Payload Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Internal Server Error",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpStream;

    fn send_raw(addr: &str, req: &[u8]) -> String {
        let mut s = TcpStream::connect(addr).unwrap();
        s.write_all(req).unwrap();
        s.shutdown(std::net::Shutdown::Write).unwrap();
        let mut resp = String::new();
        s.read_to_string(&mut resp).unwrap();
        resp
    }

    #[test]
    fn test_http_endpoints_end_to_end() {
        let tmp = std::env::temp_dir().join(format!("u_http_test_{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(tmp.join("etc")).unwrap();
        fs::create_dir_all(tmp.join("public")).unwrap();
        fs::create_dir_all(tmp.join("logs")).unwrap();
        fs::create_dir_all(tmp.join("data/.tmp")).unwrap();
        fs::create_dir_all(tmp.join("data/inbox")).unwrap();
        fs::create_dir_all(tmp.join("data/deliverables/batches/b1")).unwrap();

        let digest = "0d8cf20c38656c7b20f476d28de75a91d67c3446b7269e9b03e0a2a11cca7a81";
        fs::write(tmp.join("etc/u.env"), format!("U_PASS_SHA256={digest}\n")).unwrap();
        fs::write(
            tmp.join("public/manifest.json"),
            r#"{"batches":[{"files":[{"path":"batches/b1/doc.pdf"}]}],"references":[]}"#,
        )
        .unwrap();
        fs::write(
            tmp.join("data/deliverables/batches/b1/doc.pdf"),
            b"%PDF-1.4",
        )
        .unwrap();

        let cfg = AppConfig::load(&tmp).unwrap();
        let eng = StatsEngine::new(cfg.clone());
        let state = Arc::new(SharedState {
            cfg,
            stats: Mutex::new(eng),
        });

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap().to_string();
        drop(listener);

        let st_clone = Arc::clone(&state);
        let addr_clone = addr.clone();
        thread::spawn(move || {
            let _ = serve(&addr_clone, st_clone);
        });
        thread::sleep(Duration::from_millis(80));

        // 1. Unauthed /u/auth -> 401
        let r1 = send_raw(
            &addr,
            b"GET /u/auth HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        );
        assert!(r1.starts_with("HTTP/1.1 401"));

        // 2. POST /u/auth with X-Pass-Key -> 204 + Set-Cookie
        let r2 = send_raw(
            &addr,
            format!("POST /u/auth HTTP/1.1\r\nHost: localhost\r\nX-Pass-Key: {digest}\r\nConnection: close\r\n\r\n").as_bytes(),
        );
        assert!(r2.starts_with("HTTP/1.1 204"));
        assert!(r2.contains(&format!("Set-Cookie: u_key={digest}; Path=/u;")));

        // 3. PUT /u/put/20261129_120000_abcdef_hello%20world.pdf
        let r3 = send_raw(
            &addr,
            format!(
                "PUT /u/put/20261129_120000_abcdef_hello%20world.pdf HTTP/1.1\r\nHost: localhost\r\nCookie: u_key={digest}\r\nContent-Length: 5\r\nConnection: close\r\n\r\nHELLO"
            ).as_bytes(),
        );
        assert!(r3.starts_with("HTTP/1.1 201"));
        assert_eq!(
            fs::read(tmp.join("data/inbox/20261129_120000_abcdef_hello world.pdf")).unwrap(),
            b"HELLO"
        );

        // 4. GET /u/stats.json reflects uploaded receipt immediately
        let r4 = send_raw(
            &addr,
            format!("GET /u/stats.json HTTP/1.1\r\nHost: localhost\r\nCookie: u_key={digest}\r\nConnection: close\r\n\r\n").as_bytes(),
        );
        assert!(r4.starts_with("HTTP/1.1 200"));
        assert!(r4.contains("hello world.pdf"));

        // 5. GET /u/files/batches/b1/doc.pdf returns X-Accel-Redirect
        let r5 = send_raw(
            &addr,
            format!("GET /u/files/batches/b1/doc.pdf HTTP/1.1\r\nHost: localhost\r\nCookie: u_key={digest}\r\nConnection: close\r\n\r\n").as_bytes(),
        );
        assert!(r5.starts_with("HTTP/1.1 200"));
        assert!(r5.contains("X-Accel-Redirect: /u/_internal_files/batches/b1/doc.pdf"));

        // 6. Traversal blocked
        let r6 = send_raw(
            &addr,
            format!("GET /u/files/../etc/u.env HTTP/1.1\r\nHost: localhost\r\nCookie: u_key={digest}\r\nConnection: close\r\n\r\n").as_bytes(),
        );
        assert!(r6.starts_with("HTTP/1.1 404"));

        // 7. Oversized header line rejected with 431 without full buffering
        let huge_hdr = "X-Big: ".to_string() + &"a".repeat(MAX_HEADER_BYTES + 512);
        let r7 = send_raw(
            &addr,
            format!("GET /u/auth HTTP/1.1\r\nHost: localhost\r\n{huge_hdr}\r\n\r\n").as_bytes(),
        );
        assert!(r7.starts_with("HTTP/1.1 431"));

        // 8. Oversized chunked size line rejected with 413
        let huge_chunk = format!(
            "5;ext={}\r\nHELLO\r\n0\r\n\r\n",
            "x".repeat(MAX_CHUNK_LINE_BYTES + 64)
        );
        let r8 = send_raw(
            &addr,
            format!(
                "PUT /u/put/20261129_120001_abcdef_chunk.bin HTTP/1.1\r\nHost: localhost\r\nCookie: u_key={digest}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{huge_chunk}"
            )
            .as_bytes(),
        );
        assert!(r8.starts_with("HTTP/1.1 413"));

        let _ = fs::remove_dir_all(&tmp);
    }
}
