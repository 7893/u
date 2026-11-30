mod auth;
mod config;
mod db;
mod routes;
mod spaces;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::net::TcpListener;

use crate::config::Config;
use crate::db::Db;
use crate::routes::{build_router, run_server_addr, AppState};

#[tokio::main(flavor = "multi_thread", worker_threads = 2)]
async fn main() {
    let config = Config::load_from_env().unwrap_or_else(|err| {
        eprintln!("Config error: {err}");
        std::process::exit(1);
    });
    let db = Db::open(&config.db_path).unwrap_or_else(|err| {
        eprintln!("Database init error: {err}");
        std::process::exit(1);
    });
    if let Err(err) = db.bootstrap(&config) {
        eprintln!("Database bootstrap warning: {err}");
    }

    let addr = run_server_addr(&config);
    let listener = TcpListener::bind(addr).await.unwrap_or_else(|err| {
        eprintln!("Failed binding {addr}: {err}");
        std::process::exit(1);
    });
    eprintln!(
        "u-backend listening on {} (spaces={}, admin={})",
        addr,
        config.spaces.len(),
        config.admin.pass_sha256.is_some()
    );

    let state = Arc::new(AppState {
        config,
        db,
        dl_debounce: Mutex::new(HashMap::new()),
        auth_failures: Mutex::new(HashMap::new()),
        seq: Mutex::new(0),
    });

    axum::serve(listener, build_router(state))
        .with_graceful_shutdown(shutdown_signal())
        .await
        .unwrap_or_else(|err| {
            eprintln!("Server error: {err}");
            std::process::exit(1);
        });
}

async fn shutdown_signal() {
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;
    use std::fs;
    use std::path::PathBuf;
    use std::sync::{Arc, Mutex};

    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use http_body_util::BodyExt;
    use tempfile::TempDir;
    use tower::ServiceExt;

    use crate::auth::{sign_session, verify_session_token, Role, SessionClaims};
    use crate::config::{sha256_hex, Config};
    use crate::db::Db;
    use crate::routes::{build_router, AppState};

    fn setup_fixture() -> (TempDir, Arc<AppState>, String, String, String) {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        fs::create_dir_all(root.join("etc")).unwrap();
        fs::create_dir_all(root.join("public")).unwrap();
        fs::create_dir_all(root.join("data/deliverables/batches/b1")).unwrap();
        fs::create_dir_all(root.join("data/inbox/archive")).unwrap();
        fs::create_dir_all(root.join("data/spaces/bob/deliverables/batches/b2")).unwrap();
        fs::create_dir_all(root.join("data/spaces/bob/inbox")).unwrap();

        fs::write(
            root.join("data/deliverables/batches/b1/a.pdf"),
            b"%PDF-1.7\nhello",
        )
        .unwrap();
        fs::write(
            root.join("data/inbox/20261130_120000_abcdef_note.txt"),
            b"friend note",
        )
        .unwrap();
        fs::create_dir_all(root.join("data/inbox/archive/batch_sub")).unwrap();
        fs::write(
            root.join("data/inbox/archive/batch_sub/20261124_000100_123456_old.txt"),
            b"archived",
        )
        .unwrap();
        fs::write(
            root.join("data/spaces/bob/deliverables/batches/b2/b.pdf"),
            b"%PDF-1.7\nbob",
        )
        .unwrap();
        fs::write(
            root.join("data/spaces/bob/inbox/20261130_120500_112233_bob.md"),
            b"# Bob",
        )
        .unwrap();

        fs::write(
            root.join("public/manifest.json"),
            r#"{"version":1,"batches":[{"id":"b1","files":[]}],"references":[]}"#,
        )
        .unwrap();
        fs::write(
            root.join("data/spaces/bob/manifest.json"),
            r#"{"version":1,"batches":[{"id":"b2","files":[]}],"references":[]}"#,
        )
        .unwrap();
        fs::write(
            root.join("public/stats.json"),
            r#"{"total_downloads":27,"downloads":{"batches/b1/a.pdf":27},"receipts":[]}"#,
        )
        .unwrap();

        let admin_key = sha256_hex(b"u-gate:admin-secret");
        let default_key = sha256_hex(b"u-gate:friend-a");
        let bob_key = sha256_hex(b"u-gate:friend-b");

        fs::write(
            root.join("etc/spaces.json"),
            format!(
                r#"{{
                  "default_space": "default",
                  "admin": {{ "label": "管理员", "pass_sha256": "{admin_key}" }},
                  "spaces": [
                    {{ "id": "default", "label": "Alice", "pass_sha256": "{default_key}" }},
                    {{ "id": "bob", "label": "Bob", "pass_sha256": "{bob_key}" }}
                  ]
                }}"#
            ),
        )
        .unwrap();

        let config = Config::load_with_root(PathBuf::from(root)).unwrap();
        let db = Db::open(&config.db_path).unwrap();
        db.bootstrap(&config).unwrap();

        let state = Arc::new(AppState {
            config,
            db,
            dl_debounce: Mutex::new(HashMap::new()),
            auth_failures: Mutex::new(HashMap::new()),
            seq: Mutex::new(0),
        });
        (tmp, state, default_key, bob_key, admin_key)
    }

    async fn login_cookie(
        app: &axum::Router,
        pass_key: &str,
    ) -> (StatusCode, String, serde_json::Value) {
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/auth")
                    .header("X-Pass-Key", pass_key)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let cookie = resp
            .headers()
            .get("set-cookie")
            .and_then(|v| v.to_str().ok())
            .and_then(|s| s.split(';').next())
            .unwrap_or("")
            .to_string();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, cookie, json)
    }

    #[test]
    fn hmac_session_rejects_tampering_and_expiry() {
        let secret = b"0123456789abcdef0123456789abcdef";
        let claims = SessionClaims {
            space_id: "bob".to_string(),
            role: Role::Friend,
            exp: 2000,
        };
        let token = sign_session(secret, &claims);
        assert_eq!(
            verify_session_token(secret, &token, 1000).unwrap().space_id,
            "bob"
        );
        assert!(verify_session_token(secret, &token, 2000).is_none());
        let tampered = token.replace("bob.", "alice.");
        assert!(verify_session_token(secret, &tampered, 1000).is_none());
    }

    #[tokio::test]
    async fn friend_isolation_admin_switching_and_no_friend_delete() {
        let (_tmp, state, default_key, bob_key, admin_key) = setup_fixture();
        let app = build_router(state.clone());

        // Bad passkey rejected
        let (st, _, _) = login_cookie(&app, &sha256_hex(b"wrong")).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);

        // Friend A logs in -> sees only default space + seeded 27 downloads + inbox receipt
        let (st_a, cookie_a, json_a) = login_cookie(&app, &default_key).await;
        assert_eq!(st_a, StatusCode::OK);
        assert_eq!(json_a["role"], "friend");
        assert_eq!(json_a["spaces"].as_array().unwrap().len(), 1);

        let stats_a = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/u/stats.json")
                    .header("Cookie", &cookie_a)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(stats_a.status(), StatusCode::OK);
        let stats_json: serde_json::Value =
            serde_json::from_slice(&stats_a.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_eq!(stats_json["total_downloads"], 27);
        let rcpts = stats_json["receipts"].as_array().unwrap();
        assert_eq!(rcpts.len(), 2);
        assert_eq!(rcpts[0]["name"], "note.txt");
        assert_eq!(rcpts[1]["name"], "old.txt");
        assert_eq!(rcpts[1]["status"], "archived");

        // Nested archive subdir file resolves via /u/inbox/files/
        let arch_dl = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/u/inbox/files/20261124_000100_123456_old.txt")
                    .header("Cookie", &cookie_a)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(arch_dl.status(), StatusCode::OK);
        assert_eq!(
            arch_dl.headers().get("x-accel-redirect").unwrap(),
            "/u/_internal_inbox_files/archive/batch_sub/20261124_000100_123456_old.txt"
        );

        // Friend A cannot access Bob's space
        let cross = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/u/manifest.json?space=bob")
                    .header("Cookie", &cookie_a)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cross.status(), StatusCode::FORBIDDEN);

        // Friend A CAN preview & download their own inbox file
        let inbox_view = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/u/inbox/view/20261130_120000_abcdef_note.txt")
                    .header("Cookie", &cookie_a)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(inbox_view.status(), StatusCode::OK);
        assert_eq!(
            inbox_view.headers().get("x-accel-redirect").unwrap(),
            "/u/_internal_inbox_view/20261130_120000_abcdef_note.txt"
        );

        // Friend CANNOT delete anything (403)
        let friend_del = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri("/u/admin/inbox/default/20261130_120000_abcdef_note.txt")
                    .header("Cookie", &cookie_a)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(friend_del.status(), StatusCode::FORBIDDEN);

        // Admin logs in -> sees both spaces & can download/preview/delete across spaces
        let (st_adm, cookie_adm, json_adm) = login_cookie(&app, &admin_key).await;
        assert_eq!(st_adm, StatusCode::OK);
        assert_eq!(json_adm["role"], "admin");
        assert_eq!(json_adm["spaces"].as_array().unwrap().len(), 2);

        let adm_bob = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/u/inbox/files/20261130_120500_112233_bob.md?space=bob")
                    .header("Cookie", &cookie_adm)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(adm_bob.status(), StatusCode::OK);
        assert_eq!(
            adm_bob.headers().get("x-accel-redirect").unwrap(),
            "/u/_internal_space_files/bob/inbox/20261130_120500_112233_bob.md"
        );

        // Upload by Bob works cleanly & updates SQLite
        let (_, cookie_b, _) = login_cookie(&app, &bob_key).await;
        let put_resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/u/put/report.txt")
                    .header("Cookie", &cookie_b)
                    .body(Body::from("hello from bob"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(put_resp.status(), StatusCode::CREATED);
        let put_json: serde_json::Value =
            serde_json::from_slice(&put_resp.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        let stored_bob = put_json["stored_name"].as_str().unwrap().to_string();

        // Admin deletes uploaded item
        let adm_del = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("DELETE")
                    .uri(format!("/u/admin/inbox/bob/{stored_bob}"))
                    .header("Cookie", &cookie_adm)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(adm_del.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn auth_rate_limits_repeated_failures_per_ip() {
        let (_tmp, state, default_key, _, _) = setup_fixture();
        let app = build_router(state);
        let bad = sha256_hex(b"wrong");

        for _ in 0..5 {
            let r = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method("POST")
                        .uri("/u/auth")
                        .header("X-Real-IP", "203.0.113.10")
                        .header("X-Pass-Key", &bad)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
        }

        // 6th attempt from same IP must be cooled down with 429 + Retry-After
        let blocked = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/auth")
                    .header("X-Real-IP", "203.0.113.10")
                    .header("X-Pass-Key", &default_key)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(blocked.headers().contains_key("retry-after"));

        // Distinct IP is unaffected and succeeds
        let other = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/auth")
                    .header("X-Real-IP", "203.0.113.11")
                    .header("X-Pass-Key", &default_key)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(other.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn upload_rejects_when_inbox_quota_exceeded() {
        let (_tmp, state, default_key, _, _) = setup_fixture();
        let mut cfg = state.config.clone();
        // Initial fixture has ~18 bytes in inbox; cap global inbox to 24 bytes
        cfg.max_inbox_bytes = 24;
        let capped_state = Arc::new(AppState {
            config: cfg,
            db: Db::open(&state.config.db_path).unwrap(),
            dl_debounce: Mutex::new(HashMap::new()),
            auth_failures: Mutex::new(HashMap::new()),
            seq: Mutex::new(0),
        });
        let app = build_router(capped_state);
        let (_, cookie, _) = login_cookie(&app, &default_key).await;

        let r = app
            .oneshot(
                Request::builder()
                    .method("PUT")
                    .uri("/u/put/too_big.txt")
                    .header("Cookie", &cookie)
                    .header("Content-Length", "100")
                    .body(Body::from(vec![b'x'; 100]))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(r.status(), StatusCode::INSUFFICIENT_STORAGE);
    }
}
