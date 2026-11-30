# u

Self-hosted, multi-space private file portal with an Axum/SQLite backend, in-page viewers, Uppy multi-file uploads, and a decoupled telemetry package.

> **UI language note:** The current web interface (`apps/web/`) is written in Simplified Chinese (`zh-CN`).

## Architecture

- **`apps/web/`**: Modular ES frontend bundled with `esbuild`:
  - Uppy (`@uppy/core`, `@uppy/xhr-upload`) uploads directly via `PUT` (up to 1 GB/file).
  - Multi-format in-page viewers: lazy-loaded `pdfjs-dist` reader (`#pdf-modal`), interactive images, Markdown (`marked` + `dompurify`) / JSON / plain text, and `Range 206` HTML5 audio/video.
  - Role-aware UI: per-space passkeys unlock an isolated friend space (`inbox` items can be previewed and downloaded; no delete button exists for friends); an optional admin passkey reveals the top space-switcher and inbox cleanup controls.
  - Adaptive library toolbar: category tabs automatically hide when unused or when a space has fewer than two active categories.
- **`apps/server/`**: Lightweight Rust service (`axum` + `tokio` 2-worker runtime + `rusqlite` bundled SQLite in WAL mode):
  - Issues HMAC-SHA256 signed `u_key` session cookies (`HttpOnly; Secure; SameSite=Strict`) backed by salted SHA-256 passkey hashes in `etc/spaces.json`.
  - Serves `X-Accel-Redirect` headers so Nginx handles static file streaming, byte-range requests, and TLS cleanly without keeping large payloads in backend memory.
  - Stores download counts and inbox receipts in `data/db/u.db` (independent of access logs).
- **`packages/telemetry/`** (`@u/telemetry`): Self-contained, pluggable visitor probe (`CustomEvent("telemetry:track")` bridge), Nginx JSONL log snippets, and offline Python analyzer (`cli/timeline.py` supporting `--report` and `--timeline`). Removing it does not affect core portal operation.
- **`deploy/`**: Build (`build.sh`), SSH deployment (`deploy.sh`), release installer (`install-release`), Nginx templates (`nginx/sites-rs/`), and FreeBSD scripts (`freebsd/u_backend.rc`, `freebsd/newsyslog-u.conf`).
- **`tools/`**: Batch publishing (`publish_batch.py`, `commit_batch.py`), remote PDF linearization (`linearize_remote_pdfs.py`), and timeline wrapper (`timeline.sh`).
- **`tests/`**: Node (`tests/test-gate.mjs`), Python (`tests/test_ops.py`), and Playwright E2E template (`tests/e2e/verify.mjs`).

## Requirements

- **Build machine:** Node.js `>= 22`, Rust toolchain (with `x86_64-unknown-freebsd` + sysroot/clang when cross-compiling from Linux to FreeBSD), Python `>= 3.11` (optional `qpdf` and `pdfinfo` for PDF batch publishing).
- **Target server:** FreeBSD or Linux with Nginx (`http_ssl_module`, `http_v2_module`, `http_gzip_static_module`, and `headers-more` if using `more_clear_headers` in `sites-rs`), `newsyslog`/`logrotate` for midnight JSONL log rotation.

## Configuration

### 1. Local / CI (`deploy.env`)

Copy `.env.example` to `deploy.env` (gitignored) to configure `DEPLOY_SSH_HOST`, `REMOTE_BASE`, `PUBLIC_ORIGIN`, `U_GATE_PREFIX`, owners, `NGINX_CONF_DIR`, and `RUST_TARGET`. Never commit secrets or passphrases.

### 2. Server Spaces & Passkeys (`$REMOTE_BASE/etc/spaces.json`)

Each friend space is isolated by directory (`data/spaces/<id>/{deliverables,inbox}` and `manifest.json`; the legacy `default` space maps to `data/{deliverables,inbox}` and `public/manifest.json`). Compute digests using `U_GATE_PREFIX`:

```bash
printf '%s:%s' "$U_GATE_PREFIX" "your-passphrase" | sha256sum
```

Configure `$REMOTE_BASE/etc/spaces.json` (`0640 root:uapp`):

```json
{
  "default_space": "default",
  "admin": {
    "label": "管理员",
    "pass_sha256": "<64-char-hex-digest>"
  },
  "spaces": [
    {
      "id": "default",
      "label": "默认空间",
      "pass_sha256": "<64-char-hex-digest>"
    }
  ]
}
```

`$REMOTE_BASE/etc/u.env` provides `PUBLIC_ORIGIN`, `U_GATE_PREFIX`, and optional fallback `U_PASS_SHA256` if `spaces.json` is absent.

## Build, Test & Deploy

```bash
npm ci
npm run build
npm test
cargo fmt --manifest-path apps/server/Cargo.toml --check
cargo clippy --manifest-path apps/server/Cargo.toml --all-targets -- -D warnings
```

Deploy to target host:

```bash
# Frontend assets only
./deploy/deploy.sh

# Full stack (frontend + telemetry CLI/newsyslog + Nginx + Rust backend)
./deploy/deploy.sh --telemetry --nginx --backend

# Include PDF.js runtime/cmaps/fonts (or use --all)
./deploy/deploy.sh --all
```

## Publishing Batches & Telemetry

- Publish a batch to the default space or a specific space:
  ```bash
  python3 tools/publish_batch.py --space default --dir /path/to/files --id 20261201_v1 --title "December Share" --insecure
  ```
- Inspect visitor timelines / reports from rotated Nginx logs:
  ```bash
  ./tools/timeline.sh
  python3 packages/telemetry/cli/timeline.py --root /var/www/u --report
  ```

## Privacy & Security

- Client interaction events (browser profile, viewport, copy, upload/download milestones, PDF reading dwell) are sent to `/u/track` and logged by Nginx in `logs/visitors.jsonl`, rotated natively via `newsyslog` (`@T00`) without touching application SQLite state.
- See [SECURITY.md](SECURITY.md) for reporting security issues.
- Licensed under Apache-2.0.
