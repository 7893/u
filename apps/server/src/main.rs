mod ai_draft;
mod auth;
mod config;
mod db;
mod routes;
mod spaces;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::net::TcpListener;

use crate::ai_draft::{CurlDraftTransport, DraftCache};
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
        draft_rate: Mutex::new(HashMap::new()),
        draft_cache: DraftCache::default(),
        draft_transport: Arc::new(CurlDraftTransport),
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

    use crate::ai_draft::{CurlDraftTransport, DraftCache, DraftTransport};
    use crate::auth::{sign_session, verify_session_token, Role, SessionClaims};
    use crate::config::{sha256_hex, AiConfig, Config};
    use crate::db::Db;
    use crate::routes::{build_router, AppState};

    struct MockDraftTransport {
        reply: Result<String, String>,
        calls: std::sync::atomic::AtomicUsize,
        last_prompt: Mutex<String>,
        last_visuals: Mutex<usize>,
    }

    impl DraftTransport for MockDraftTransport {
        fn complete<'a>(
            &'a self,
            _ai: &'a AiConfig,
            _system_prompt: &'a str,
            user_prompt: &'a str,
            visuals: &'a [crate::ai_draft::VisualPart],
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<String, String>> + Send + 'a>>
        {
            self.calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Ok(mut g) = self.last_prompt.lock() {
                *g = user_prompt.to_string();
            }
            if let Ok(mut g) = self.last_visuals.lock() {
                *g = visuals.len();
            }
            let out = self.reply.clone();
            Box::pin(async move { out })
        }
    }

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
            draft_rate: Mutex::new(HashMap::new()),
            draft_cache: DraftCache::default(),
            draft_transport: Arc::new(CurlDraftTransport),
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
            draft_rate: Mutex::new(HashMap::new()),
            draft_cache: DraftCache::default(),
            draft_transport: Arc::new(CurlDraftTransport),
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

    #[tokio::test]
    async fn email_draft_enforces_auth_space_isolation_and_caches_ai_copy() {
        let (tmp, base_state, default_key, bob_key, _admin_key) = setup_fixture();
        fs::write(
            tmp.path()
                .join("data/deliverables/batches/b1/25559Z_AMBROX_CINA.pdf"),
            b"%PDF-1.6 test payload",
        )
        .unwrap();
        fs::write(
            tmp.path()
                .join("data/spaces/bob/deliverables/batches/b2/secret.pdf"),
            b"%PDF-1.6 bob secret",
        )
        .unwrap();

        let mut cfg = base_state.config.clone();
        cfg.ai = AiConfig {
            provider: "deepseek".to_string(),
            api_key: Some("ds-test-key".to_string()),
            model: "deepseek-chat".to_string(),
            vision_model: "deepseek-chat".to_string(),
            endpoint: "https://api.deepseek.com/chat/completions".to_string(),
            timeout_secs: 10,
            ..Default::default()
        };
        let mock_transport = Arc::new(MockDraftTransport {
            reply: Ok(r#"```json
{"subject": "Ambroxol Batch 25559Z COA | 批检验报告", "body": "Dear Team,\n\nPlease find attached Batch 25559Z COA.\n\n---\n\n您好：\n\n随信附上 25559Z 批次检验报告。"}
```"#
            .to_string()),
            calls: std::sync::atomic::AtomicUsize::new(0),
            last_prompt: Mutex::new(String::new()),
            last_visuals: Mutex::new(0),
        });
        let state = Arc::new(AppState {
            config: cfg,
            db: Db::open(&base_state.config.db_path).unwrap(),
            dl_debounce: Mutex::new(HashMap::new()),
            auth_failures: Mutex::new(HashMap::new()),
            draft_rate: Mutex::new(HashMap::new()),
            draft_cache: DraftCache::default(),
            draft_transport: mock_transport.clone(),
            seq: Mutex::new(0),
        });
        let app = build_router(state);

        // Unauthenticated fails 401
        let unauth = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/email/draft")
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        r#"{"attachments":[{"kind":"delivery","path":"batches/b1/25559Z_AMBROX_CINA.pdf"}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(unauth.status(), StatusCode::UNAUTHORIZED);

        // Friend Bob cannot access default space
        let (_, bob_cookie, _) = login_cookie(&app, &bob_key).await;
        let cross = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/email/draft")
                    .header("Cookie", &bob_cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        r#"{"space":"default","attachments":[{"kind":"delivery","path":"batches/b1/25559Z_AMBROX_CINA.pdf"}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(cross.status(), StatusCode::FORBIDDEN);

        // Path traversal fails 404
        let (_, alice_cookie, _) = login_cookie(&app, &default_key).await;
        let trav = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/email/draft")
                    .header("Cookie", &alice_cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        r#"{"attachments":[{"kind":"delivery","path":"../etc/spaces.json"}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(trav.status(), StatusCode::NOT_FOUND);

        // Valid mixed selection (delivery + inbox) hits AI once, then hits cache
        let payload = r#"{"attachments":[{"kind":"delivery","path":"batches/b1/25559Z_AMBROX_CINA.pdf"},{"kind":"inbox","path":"20261130_120000_abcdef_note.txt"}]}"#;
        let first = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/email/draft")
                    .header("Cookie", &alice_cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(first.status(), StatusCode::OK);
        let first_body = first.into_body().collect().await.unwrap().to_bytes();
        let first_json: serde_json::Value = serde_json::from_slice(&first_body).unwrap();
        assert_eq!(first_json["source"], "deepseek");
        assert!(first_json["subject"]
            .as_str()
            .unwrap()
            .contains("Ambroxol Batch 25559Z"));
        assert!(first_json["body"].as_str().unwrap().contains("---"));
        assert_eq!(
            mock_transport
                .calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );

        let second = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/email/draft")
                    .header("Cookie", &alice_cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(second.status(), StatusCode::OK);
        let second_body = second.into_body().collect().await.unwrap().to_bytes();
        let second_json: serde_json::Value = serde_json::from_slice(&second_body).unwrap();
        assert_eq!(second_json["source"], "cache");
        assert_eq!(
            mock_transport
                .calls
                .load(std::sync::atomic::Ordering::SeqCst),
            1
        );
    }

    #[tokio::test]
    async fn email_draft_falls_back_gracefully_without_key() {
        let (_tmp, base_state, default_key, _, _) = setup_fixture();
        let mut cfg = base_state.config.clone();
        cfg.ai.api_key = None;
        cfg.ai.fallback_targets.clear();
        let state = Arc::new(AppState {
            config: cfg,
            db: Db::open(&base_state.config.db_path).unwrap(),
            dl_debounce: Mutex::new(HashMap::new()),
            auth_failures: Mutex::new(HashMap::new()),
            draft_rate: Mutex::new(HashMap::new()),
            draft_cache: DraftCache::default(),
            draft_transport: base_state.draft_transport.clone(),
            seq: Mutex::new(0),
        });
        let app = build_router(state);
        let (_, cookie, _) = login_cookie(&app, &default_key).await;

        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/email/draft")
                    .header("Cookie", &cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        r#"{"attachments":[{"kind":"inbox","path":"20261124_000100_123456_old.txt"}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["source"], "fallback");
        let b = json["body"].as_str().unwrap();
        let en_idx = b.find("Dear Colleagues").or_else(|| b.find("Hi,")).unwrap();
        let zh_idx = b.find("您好").unwrap();
        assert!(en_idx < zh_idx);
    }

    #[tokio::test]
    async fn qwen_inspects_image_and_text_attachments_without_pharma_bias() {
        let (tmp, base_state, default_key, _, _) = setup_fixture();
        // Minimal valid 32x24 PNG header (IHDR + signature) in inbox
        let mut png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        png.extend_from_slice(&13u32.to_be_bytes());
        png.extend_from_slice(b"IHDR");
        png.extend_from_slice(&32u32.to_be_bytes());
        png.extend_from_slice(&24u32.to_be_bytes());
        png.extend_from_slice(&[8, 6, 0, 0, 0, 0, 0, 0, 0]);
        fs::write(
            tmp.path()
                .join("data/inbox/20261201_201000_aaaaaa_sketch.png"),
            &png,
        )
        .unwrap();
        let note_text = "Agenda: weekend mountain hike gear checklist";
        fs::write(
            tmp.path()
                .join("data/inbox/20261130_120000_abcdef_note.txt"),
            note_text.as_bytes(),
        )
        .unwrap();

        let mut cfg = base_state.config.clone();
        cfg.ai = AiConfig {
            provider: "qwen".to_string(),
            api_key: Some("qwen-test-key".to_string()),
            model: "qwen-plus".to_string(),
            vision_model: "qwen-vl-max".to_string(),
            endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
                .to_string(),
            timeout_secs: 15,
            ..Default::default()
        };
        let mock_transport = Arc::new(MockDraftTransport {
            reply: Ok(
                r#"{"subject":"Watercolor Landscape Sketch & Hike Notes | 画作与笔记","body":"Hi,\n\nPlease find my sketch attached.\n\n---\n\n您好：\n\n随信附上我的画作图片。"}"#
                    .to_string(),
            ),
            calls: std::sync::atomic::AtomicUsize::new(0),
            last_prompt: Mutex::new(String::new()),
            last_visuals: Mutex::new(0),
        });
        let state = Arc::new(AppState {
            config: cfg.clone(),
            db: Db::open(&base_state.config.db_path).unwrap(),
            dl_debounce: Mutex::new(HashMap::new()),
            auth_failures: Mutex::new(HashMap::new()),
            draft_rate: Mutex::new(HashMap::new()),
            draft_cache: DraftCache::default(),
            draft_transport: mock_transport.clone(),
            seq: Mutex::new(0),
        });
        let app = build_router(state);
        let (_, cookie, _) = login_cookie(&app, &default_key).await;

        let app_clone = app.clone();
        let resp = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/email/draft")
                    .header("Cookie", &cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        r#"{"attachments":[{"kind":"inbox","path":"20261201_201000_aaaaaa_sketch.png"},{"kind":"inbox","path":"20261130_120000_abcdef_note.txt"}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let json: serde_json::Value =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(json["source"], "qwen");
        assert_eq!(*mock_transport.last_visuals.lock().unwrap(), 1);
        let prompt_seen = mock_transport.last_prompt.lock().unwrap().clone();
        assert!(prompt_seen.contains("32x24"));
        assert!(prompt_seen.contains(note_text));

        // Large image (> 600 KB) reads only header dimensions without base64 visual upload
        let mut big_png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];
        big_png.extend_from_slice(&13u32.to_be_bytes());
        big_png.extend_from_slice(b"IHDR");
        big_png.extend_from_slice(&1280u32.to_be_bytes());
        big_png.extend_from_slice(&720u32.to_be_bytes());
        big_png.extend_from_slice(&[8, 6, 0, 0, 0]);
        big_png.resize(750 * 1024, 0u8);
        fs::write(
            tmp.path()
                .join("data/inbox/20261201_202500_bbbbbb_poster.png"),
            &big_png,
        )
        .unwrap();
        let big_resp = app_clone
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/email/draft")
                    .header("Cookie", &cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(
                        r#"{"attachments":[{"kind":"inbox","path":"20261201_202500_bbbbbb_poster.png"}]}"#,
                    ))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(big_resp.status(), StatusCode::OK);
        assert_eq!(*mock_transport.last_visuals.lock().unwrap(), 0);
        assert!(mock_transport
            .last_prompt
            .lock()
            .unwrap()
            .contains("1280x720"));

        // Verify Qwen VL routing uses qwen-vl-max when image_url part is present
        let vp = crate::ai_draft::VisualPart {
            name: "sketch.png".to_string(),
            mime: "image/png".to_string(),
            base64: crate::ai_draft::encode_base64(&png),
        };
        let (ep_vis, body_vis) =
            crate::ai_draft::build_provider_request(&cfg.ai, "sys", "usr", &[vp]);
        assert!(ep_vis.contains("dashscope.aliyuncs.com"));
        assert_eq!(body_vis["model"], "qwen-vl-max");
        assert!(body_vis["messages"][1]["content"].is_array());

        let (_ep_txt, body_txt) =
            crate::ai_draft::build_provider_request(&cfg.ai, "sys", "usr", &[]);
        assert_eq!(body_txt["model"], "qwen-plus");
    }

    #[tokio::test]
    async fn admin_batch_delete_removes_mixed_files_and_forbids_friend() {
        let (tmp, state, default_key, _bob_key, admin_key) = setup_fixture();
        fs::write(
            tmp.path()
                .join("data/deliverables/batches/b1/25559Z_AMBROX_CINA.pdf"),
            b"%PDF-1.6 batch payload",
        )
        .unwrap();
        let manifest = serde_json::json!({
            "version": 1,
            "updated_at": "2026-12-01",
            "batches": [{
                "id": "b1",
                "date": "2026-12-01",
                "title": "Batch 1",
                "status": "latest",
                "files": [{
                    "name": "25559Z_AMBROX_CINA.pdf",
                    "path": "batches/b1/25559Z_AMBROX_CINA.pdf",
                    "bytes": 21
                }]
            }],
            "references": []
        });
        fs::write(
            tmp.path().join("public/manifest.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let app = build_router(state);
        let (_, friend_cookie, _) = login_cookie(&app, &default_key).await;
        let payload = r#"{"space":"default","items":[{"kind":"delivery","path":"batches/b1/25559Z_AMBROX_CINA.pdf"},{"kind":"inbox","path":"20261130_120000_abcdef_note.txt"}]}"#;

        // Friend must receive 403 Forbidden
        let forbidden = app
            .clone()
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/admin/delete")
                    .header("Cookie", &friend_cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);
        assert!(tmp
            .path()
            .join("data/deliverables/batches/b1/25559Z_AMBROX_CINA.pdf")
            .exists());

        // Admin batch deletes both delivery and inbox files, plus prunes manifest batch
        let (_, admin_cookie, _) = login_cookie(&app, &admin_key).await;
        let ok = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/u/admin/delete")
                    .header("Cookie", &admin_cookie)
                    .header("Content-Type", "application/json")
                    .body(Body::from(payload))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        let body: serde_json::Value =
            serde_json::from_slice(&ok.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(body["deleted"], 2);
        assert_eq!(body["failed"], 0);
        assert!(!tmp
            .path()
            .join("data/deliverables/batches/b1/25559Z_AMBROX_CINA.pdf")
            .exists());
        assert!(!tmp
            .path()
            .join("data/inbox/20261130_120000_abcdef_note.txt")
            .exists());
        let next_manifest: serde_json::Value =
            serde_json::from_slice(&fs::read(tmp.path().join("public/manifest.json")).unwrap())
                .unwrap();
        assert_eq!(next_manifest["batches"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn manifest_enriches_undated_legacy_references_with_disk_date() {
        let (tmp, state, default_key, _bob_key, _admin_key) = setup_fixture();
        fs::create_dir_all(tmp.path().join("data/deliverables/reference")).unwrap();
        fs::write(
            tmp.path().join("data/deliverables/reference/guide.zip"),
            b"PK\x03\x04dummyzip",
        )
        .unwrap();
        let manifest = serde_json::json!({
            "version": 1,
            "updated_at": "2025-10-15",
            "batches": [],
            "references": [{
                "name": "guide.zip",
                "path": "reference/guide.zip",
                "bytes": 12
            }]
        });
        fs::write(
            tmp.path().join("public/manifest.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let app = build_router(state);
        let (_, cookie, _) = login_cookie(&app, &default_key).await;
        let resp = app
            .oneshot(
                Request::builder()
                    .uri("/u/manifest.json")
                    .header("Cookie", &cookie)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body: serde_json::Value =
            serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap();
        let date_str = body["references"][0]["date"].as_str().unwrap_or("");
        assert_eq!(date_str.len(), 10);
        assert!(date_str.starts_with("20"));
    }

    #[tokio::test]
    async fn qwen_free_models_rotate_and_fallback_to_paid_only_after_exhaustion() {
        use std::future::Future;
        use std::pin::Pin;

        struct RoutingTransport {
            attempted: Mutex<Vec<String>>,
            exhausted_models: Vec<String>,
        }

        impl DraftTransport for RoutingTransport {
            fn complete<'a>(
                &'a self,
                ai: &'a AiConfig,
                _system_prompt: &'a str,
                _user_prompt: &'a str,
                _visuals: &'a [crate::ai_draft::VisualPart],
            ) -> Pin<Box<dyn Future<Output = Result<String, String>> + Send + 'a>> {
                let model = ai.model.clone();
                let key = format!("{}:{}", ai.provider, model);
                self.attempted.lock().unwrap().push(key.clone());
                let is_exhausted = self.exhausted_models.iter().any(|m| m == &key);
                Box::pin(async move {
                    if is_exhausted {
                        Err(
                            "api error [AllocationQuota.FreeTierOnly]: Free tier quota exhausted"
                                .to_string(),
                        )
                    } else {
                        Ok(format!(
                            r#"{{"subject":"Draft by {model}","body":"Body generated by {key}"}}"#
                        ))
                    }
                })
            }
        }

        let ai = AiConfig {
            provider: "qwen".to_string(),
            api_key: Some("sk-ws-test".to_string()),
            model: "qwen3.8-flash".to_string(),
            vision_model: "qwen3-vl-plus".to_string(),
            endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
                .to_string(),
            timeout_secs: 15,
            free_models: vec!["qwen3.8-flash".to_string(), "qwen3.7-flash".to_string()],
            paid_models: vec!["qwen3.8-max".to_string()],
            free_vision_models: vec!["qwen3-vl-plus".to_string(), "qwen3.8-flash".to_string()],
            paid_vision_models: vec!["qwen3.8-max".to_string()],
            fallback_targets: vec![crate::config::AiFallbackTarget {
                provider: "gemini".to_string(),
                api_key: "gemini-test".to_string(),
                model: "gemini-flash-latest".to_string(),
                vision_model: "gemini-flash-latest".to_string(),
                endpoint: "https://generativelanguage.googleapis.com/v1beta/models/gemini-flash-latest:generateContent".to_string(),
            }],
        };

        let items1 = vec![crate::ai_draft::ResolvedAttachmentMeta {
            kind: "inbox".to_string(),
            path: "a.txt".to_string(),
            name: "a.txt".to_string(),
            bytes: 100,
            batch_title: None,
            batch_date: None,
            desc: None,
            lang: None,
            pages: None,
            disk_path: None,
        }];
        let items2 = vec![crate::ai_draft::ResolvedAttachmentMeta {
            kind: "inbox".to_string(),
            path: "b.txt".to_string(),
            name: "b.txt".to_string(),
            bytes: 120,
            batch_title: None,
            batch_date: None,
            desc: None,
            lang: None,
            pages: None,
            disk_path: None,
        }];

        // Case 1: first free model exhausted -> switches to second free model, and cools down first
        let cache = DraftCache::default();
        let tr1 = RoutingTransport {
            attempted: Mutex::new(Vec::new()),
            exhausted_models: vec!["qwen:qwen3.8-flash".to_string()],
        };
        let out1 =
            crate::ai_draft::generate_email_draft(&ai, &cache, &tr1, "default", &items1, 100, 1000)
                .await;
        assert_eq!(out1.source, "qwen");
        assert_eq!(out1.model.as_deref(), Some("qwen3.7-flash"));
        assert_eq!(
            *tr1.attempted.lock().unwrap(),
            vec!["qwen:qwen3.8-flash", "qwen:qwen3.7-flash"]
        );

        // Next call skips cooled-down qwen3.8-flash immediately
        tr1.attempted.lock().unwrap().clear();
        let out2 =
            crate::ai_draft::generate_email_draft(&ai, &cache, &tr1, "default", &items2, 120, 1010)
                .await;
        assert_eq!(out2.model.as_deref(), Some("qwen3.7-flash"));
        assert_eq!(*tr1.attempted.lock().unwrap(), vec!["qwen:qwen3.7-flash"]);

        // Case 2: all free models exhausted -> falls back to paid Qwen model
        let cache_paid = DraftCache::default();
        let tr2 = RoutingTransport {
            attempted: Mutex::new(Vec::new()),
            exhausted_models: vec![
                "qwen:qwen3.8-flash".to_string(),
                "qwen:qwen3.7-flash".to_string(),
            ],
        };
        let out_paid = crate::ai_draft::generate_email_draft(
            &ai,
            &cache_paid,
            &tr2,
            "default",
            &items1,
            100,
            2000,
        )
        .await;
        assert_eq!(out_paid.source, "qwen");
        assert_eq!(out_paid.model.as_deref(), Some("qwen3.8-max"));
        assert_eq!(
            *tr2.attempted.lock().unwrap(),
            vec![
                "qwen:qwen3.8-flash",
                "qwen:qwen3.7-flash",
                "qwen:qwen3.8-max"
            ]
        );

        // Case 3: all Qwen free + paid exhausted -> falls back to Gemini backup provider
        let cache_bk = DraftCache::default();
        let tr3 = RoutingTransport {
            attempted: Mutex::new(Vec::new()),
            exhausted_models: vec![
                "qwen:qwen3.8-flash".to_string(),
                "qwen:qwen3.7-flash".to_string(),
                "qwen:qwen3.8-max".to_string(),
            ],
        };
        let out_bk = crate::ai_draft::generate_email_draft(
            &ai, &cache_bk, &tr3, "default", &items1, 100, 3000,
        )
        .await;
        assert_eq!(out_bk.source, "gemini");
        assert_eq!(out_bk.model.as_deref(), Some("gemini-flash-latest"));
    }

    #[test]
    fn fallback_draft_always_uses_english_then_chinese_even_for_chinese_files() {
        let items = vec![crate::ai_draft::ResolvedAttachmentMeta {
            kind: "inbox".to_string(),
            path: "20261202_090000_aaaaaa_年度报告.pdf".to_string(),
            name: "年度报告.pdf".to_string(),
            bytes: 2048,
            batch_title: Some("十二月资料".to_string()),
            batch_date: None,
            desc: Some("中文说明".to_string()),
            lang: None,
            pages: Some(3),
            disk_path: None,
        }];
        let draft = crate::ai_draft::build_fallback_draft(&items, 2048, false);
        assert_eq!(draft.source, "fallback");
        let en_idx = draft.body.find("Hi,").unwrap();
        let sep_idx = draft.body.find("\n\n---\n\n").unwrap();
        let zh_idx = draft.body.find("您好").unwrap();
        assert!(en_idx < sep_idx && sep_idx < zh_idx);
    }

    #[tokio::test]
    async fn email_draft_strips_internal_workflow_notes_from_prompt_and_fallback() {
        let items = vec![crate::ai_draft::ResolvedAttachmentMeta {
            kind: "delivery".to_string(),
            path: "batches/b1/25559Z_AMBROX_CINA.pdf".to_string(),
            name: "25559Z_AMBROX_CINA.pdf".to_string(),
            bytes: 275998,
            batch_title: Some("Ambroxol HCl 批放行与 COA（25559Z）".to_string()),
            batch_date: None,
            desc: Some(
                "Ambroxol 10 mg/spray · 批号 25559Z · Cert. RL252545（已移去首页目标国家及 COA 23/29/30 项，序号顺延 18–27）"
                    .to_string(),
            ),
            lang: Some("意 / 英".to_string()),
            pages: Some(3),
            disk_path: None,
        }];

        assert_eq!(
            crate::ai_draft::sanitize_public_desc(
                "Ambroxol 10 mg/spray · 批号 25559Z · Cert. RL252545（已移去首页目标国家及 COA 23/29/30 项，序号顺延 18–27）"
            ),
            "Ambroxol 10 mg/spray · 批号 25559Z · Cert. RL252545"
        );
        assert_eq!(
            crate::ai_draft::sanitize_public_desc(
                "Human Bioequivalence Study Protocol (JY-BE-YSAXS-2023-01)"
            ),
            "Human Bioequivalence Study Protocol (JY-BE-YSAXS-2023-01)"
        );

        let fb = crate::ai_draft::build_fallback_draft(&items, 275998, false);
        assert!(fb.body.contains("Cert. RL252545"));
        assert!(fb.body.contains("3 pp."));
        assert!(!fb.body.contains("已移去"));
        assert!(!fb.body.contains("顺延"));

        let mock = MockDraftTransport {
            reply: Ok(
                r#"{"subject":"Ambroxol HCl 25559Z","body":"Please find attached.\n\n---\n\n请查收。"}"#
                    .to_string(),
            ),
            calls: std::sync::atomic::AtomicUsize::new(0),
            last_prompt: Mutex::new(String::new()),
            last_visuals: Mutex::new(0),
        };
        let ai = AiConfig {
            provider: "qwen".to_string(),
            api_key: Some("test-key".to_string()),
            model: "qwen3.8-flash".to_string(),
            vision_model: "qwen3-vl-plus".to_string(),
            endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions"
                .to_string(),
            timeout_secs: 10,
            ..Default::default()
        };
        let cache = DraftCache::default();
        let _ = crate::ai_draft::generate_email_draft(
            &ai, &cache, &mock, "default", &items, 275998, 5000,
        )
        .await;
        let prompt_seen = mock.last_prompt.lock().unwrap().clone();
        assert!(prompt_seen.contains("Cert. RL252545"));
        assert!(!prompt_seen.contains("已移去"));
        assert!(!prompt_seen.contains("顺延"));
    }

    #[tokio::test]
    async fn gated_workspace_fonts_and_pdfjs_require_valid_session() {
        let (_tmp, state, default_key, _bob_key, _admin_key) = setup_fixture();
        let pub_dir = &state.config.public_dir;
        std::fs::create_dir_all(pub_dir.join("app")).unwrap();
        std::fs::create_dir_all(pub_dir.join("fonts")).unwrap();
        std::fs::create_dir_all(pub_dir.join("pdfjs").join("wasm")).unwrap();
        std::fs::write(pub_dir.join("app").join("workspace.js"), b"export {}").unwrap();
        std::fs::write(pub_dir.join("app").join("workspace.css"), b"body{}").unwrap();
        std::fs::write(pub_dir.join("app").join("other.js"), b"nope").unwrap();
        std::fs::write(pub_dir.join("fonts").join("Inter-UI-VF.woff2"), b"woff2").unwrap();
        std::fs::write(pub_dir.join("pdfjs").join("pdf.worker.min.mjs"), b"worker").unwrap();
        std::fs::write(
            pub_dir.join("pdfjs").join("wasm").join("openjpeg.wasm"),
            b"wasm",
        )
        .unwrap();

        let app = build_router(state.clone());

        // Unauthenticated requests are rejected with 401
        for uri in [
            "/u/app/workspace.js",
            "/u/app/workspace.css",
            "/u/fonts/Inter-UI-VF.woff2",
            "/u/pdfjs/pdf.worker.min.mjs",
            "/u/pdfjs/wasm/openjpeg.wasm",
        ] {
            let resp = app
                .clone()
                .oneshot(Request::builder().uri(uri).body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "uri={uri}");
            assert!(resp.headers().get("x-accel-redirect").is_none());
        }

        // Forged regex-shaped cookie is also rejected with 401
        let forged = format!("u_key=default.friend.9999999999.{}", "0".repeat(64));
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/u/pdfjs/pdf.worker.min.mjs")
                    .header("cookie", &forged)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);

        // Authenticated friend gets X-Accel-Redirect for valid assets
        let (st, cookie, _) = login_cookie(&app, &default_key).await;
        assert_eq!(st, StatusCode::OK);

        for (uri, expected_accel) in [
            ("/u/app/workspace.js", "/u/_internal_app/workspace.js"),
            ("/u/app/workspace.css", "/u/_internal_app/workspace.css"),
            (
                "/u/fonts/Inter-UI-VF.woff2",
                "/u/_internal_fonts/Inter-UI-VF.woff2",
            ),
            (
                "/u/pdfjs/pdf.worker.min.mjs",
                "/u/_internal_pdfjs/pdf.worker.min.mjs",
            ),
            (
                "/u/pdfjs/wasm/openjpeg.wasm",
                "/u/_internal_pdfjs/wasm/openjpeg.wasm",
            ),
        ] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(uri)
                        .header("cookie", &cookie)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::OK, "uri={uri}");
            assert_eq!(
                resp.headers()
                    .get("x-accel-redirect")
                    .and_then(|v| v.to_str().ok()),
                Some(expected_accel),
                "uri={uri}"
            );
        }

        // Allowlist and traversal/dotfile protections hold even when authenticated
        for bad_uri in [
            "/u/app/other.js",
            "/u/fonts/missing.woff2",
            "/u/pdfjs/.hidden",
            "/u/pdfjs/../manifest.json",
        ] {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(bad_uri)
                        .header("cookie", &cookie)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "bad_uri={bad_uri}");
        }
    }
}
