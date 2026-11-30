use std::time::{SystemTime, UNIX_EPOCH};

use hmac::{Hmac, Mac};
use sha2::Sha256;

use crate::config::{bytes_to_hex, hex_to_bytes, Config};

type HmacSha256 = Hmac<Sha256>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    Friend,
    Admin,
}

impl Role {
    pub fn as_str(self) -> &'static str {
        match self {
            Role::Friend => "friend",
            Role::Admin => "admin",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "friend" => Some(Role::Friend),
            "admin" => Some(Role::Admin),
            _ => None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct SessionClaims {
    pub space_id: String,
    pub role: Role,
    pub exp: i64,
}

pub fn now_unix() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

pub fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn authenticate_passkey(config: &Config, raw_key: &str) -> Option<(String, Role)> {
    let candidate = raw_key.trim().to_ascii_lowercase();
    if candidate.len() != 64 || !candidate.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    if let Some(admin_hash) = config.admin.pass_sha256.as_deref() {
        if ct_eq(candidate.as_bytes(), admin_hash.as_bytes()) {
            return Some((config.default_space.clone(), Role::Admin));
        }
    }
    for sp in &config.spaces {
        if ct_eq(candidate.as_bytes(), sp.pass_sha256.as_bytes()) {
            return Some((sp.id.clone(), Role::Friend));
        }
    }
    None
}

pub fn sign_session(secret: &[u8], claims: &SessionClaims) -> String {
    let payload = format!(
        "{}.{}.{}",
        claims.space_id,
        claims.role.as_str(),
        claims.exp
    );
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC key accepts any length");
    mac.update(payload.as_bytes());
    let tag = bytes_to_hex(&mac.finalize().into_bytes());
    format!("{payload}.{tag}")
}

pub fn verify_session_token(secret: &[u8], token: &str, now: i64) -> Option<SessionClaims> {
    let parts: Vec<&str> = token.trim().split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let (space_id, role_str, exp_str, sig_hex) = (parts[0], parts[1], parts[2], parts[3]);
    let role = Role::parse(role_str)?;
    let exp: i64 = exp_str.parse().ok()?;
    if now >= exp {
        return None;
    }
    let sig_bytes = hex_to_bytes(sig_hex)?;
    let payload = format!("{space_id}.{role_str}.{exp_str}");
    let mut mac = HmacSha256::new_from_slice(secret).expect("HMAC key accepts any length");
    mac.update(payload.as_bytes());
    mac.verify_slice(&sig_bytes).ok()?;
    Some(SessionClaims {
        space_id: space_id.to_string(),
        role,
        exp,
    })
}

pub fn extract_cookie<'a>(cookie_header: &'a str, name: &str) -> Option<&'a str> {
    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == name {
                return Some(v.trim());
            }
        }
    }
    None
}

pub fn build_session_cookie(token: &str, ttl_secs: i64) -> String {
    format!("u_key={token}; Path=/u; Max-Age={ttl_secs}; HttpOnly; Secure; SameSite=Strict")
}

pub fn build_clear_cookie() -> String {
    "u_key=; Path=/u; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Strict"
        .to_string()
}
