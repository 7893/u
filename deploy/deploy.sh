#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"
if [[ -f deploy.env ]]; then
  set -a
  # shellcheck disable=SC1091
  . ./deploy.env
  set +a
fi

: "${DEPLOY_SSH_HOST:?Copy .env.example to deploy.env and set DEPLOY_SSH_HOST}"
: "${REMOTE_BASE:?Copy .env.example to deploy.env and set REMOTE_BASE}"
: "${INSTALL_USER:=www}"
: "${INSTALL_GROUP:=www}"
: "${NGINX_USER:=www}"
: "${NGINX_CONF_DIR:=/usr/local/etc/nginx}"
: "${NGINX_GROUP:=wheel}"
: "${U_BACKEND_ADDR:=127.0.0.1:19206}"
: "${ENABLE_H3:=0}"
: "${U_PYTHON:=python3}"
: "${RUST_TARGET:=x86_64-unknown-freebsd}"

DEPLOY_NGINX=0
DEPLOY_TELEMETRY=0
DEPLOY_PDFJS=0
DEPLOY_BACKEND=0

for arg in "$@"; do
  case "$arg" in
    --nginx)     DEPLOY_NGINX=1 ;;
    --telemetry|--stats) DEPLOY_TELEMETRY=1 ;;
    --pdfjs)     DEPLOY_PDFJS=1 ;;
    --backend)   DEPLOY_BACKEND=1 ;;
    --all)       DEPLOY_NGINX=1; DEPLOY_TELEMETRY=1; DEPLOY_PDFJS=1; DEPLOY_BACKEND=1 ;;
    -h|--help)
      echo "Usage: $0 [--telemetry] [--nginx] [--pdfjs] [--backend] [--all]"
      echo "  (default)    Build apps/web and deploy index.html, app.js, app.css (+ .gz)"
      echo "  --telemetry  Also deploy packages/telemetry CLI and FreeBSD newsyslog rule"
      echo "  --nginx      Also render and deploy /u nginx sites-rs configs"
      echo "  --pdfjs      Also deploy the PDF.js runtime"
      echo "  --backend    Cross-compile apps/server for $RUST_TARGET and deploy u-backend"
      echo "  --all        Deploy frontend + pdfjs + telemetry + backend + nginx"
      exit 0
      ;;
    *) echo "Unknown arg: $arg" >&2; exit 1 ;;
  esac
done

LOCAL_TMP="$(mktemp -d)"
STAGE=""
REMOTE_CLEANED=0

cleanup() {
  rm -rf -- "$LOCAL_TMP"
  if [[ -n "$STAGE" && "$REMOTE_CLEANED" -eq 0 ]]; then
    ssh "$DEPLOY_SSH_HOST" "rm -rf -- '$STAGE'" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

echo "[1/3] Building frontend bundle..."
./deploy/build.sh

UPLOAD_FILES=(
  dist/index.html dist/index.html.gz
  dist/app.js dist/app.js.gz
  dist/app.css dist/app.css.gz
  dist/app/workspace.js dist/app/workspace.js.gz
  dist/app/workspace.css dist/app/workspace.css.gz
)

if [[ "$DEPLOY_PDFJS" -eq 1 ]]; then
  echo "      Packaging PDF.js runtime, cmaps, standard_fonts & wasm..."
  PDFJS_SRC="$ROOT_DIR/node_modules/pdfjs-dist"
  PDFJS_STAGE="$LOCAL_TMP/pdfjs"
  mkdir -p "$PDFJS_STAGE"
  cp "$PDFJS_SRC/build/pdf.min.mjs" "$PDFJS_SRC/build/pdf.worker.min.mjs" "$PDFJS_STAGE/"
  cp -R "$PDFJS_SRC/cmaps" "$PDFJS_STAGE/cmaps"
  cp -R "$PDFJS_SRC/standard_fonts" "$PDFJS_STAGE/standard_fonts"
  cp -R "$PDFJS_SRC/wasm" "$PDFJS_STAGE/wasm"
  find "$PDFJS_STAGE" -type f ! -name '*.gz' -exec gzip -9 -k -f {} +
  tar -C "$PDFJS_STAGE" -cf "$LOCAL_TMP/pdfjs.tar" .
  UPLOAD_FILES+=("$LOCAL_TMP/pdfjs.tar")
fi

if [[ "$DEPLOY_TELEMETRY" -eq 1 ]]; then
  cp packages/telemetry/cli/timeline.py "$LOCAL_TMP/telemetry_cli.py"
  cp deploy/freebsd/newsyslog-u.conf "$LOCAL_TMP/newsyslog-u.conf"
  UPLOAD_FILES+=("$LOCAL_TMP/telemetry_cli.py" "$LOCAL_TMP/newsyslog-u.conf")
fi

if [[ "$DEPLOY_BACKEND" -eq 1 ]]; then
  echo "      Building Rust u-backend for $RUST_TARGET..."
  export PATH="$HOME/.cargo/bin:$PATH"
  if [[ "$RUST_TARGET" == "x86_64-unknown-freebsd" && -d "$HOME/.sysroots/freebsd15-amd64" ]]; then
    export CC_x86_64_unknown_freebsd="${CC_x86_64_unknown_freebsd:-clang}"
    export CFLAGS_x86_64_unknown_freebsd="${CFLAGS_x86_64_unknown_freebsd:---target=x86_64-unknown-freebsd --sysroot=$HOME/.sysroots/freebsd15-amd64}"
  fi
  (cd "$ROOT_DIR/apps/server" && cargo build --release --target "$RUST_TARGET")
  BIN_PATH="$ROOT_DIR/apps/server/target/$RUST_TARGET/release/u-backend"
  if [[ ! -f "$BIN_PATH" ]]; then
    echo "[ERR] Missing built binary: $BIN_PATH" >&2
    exit 1
  fi
  UPLOAD_FILES+=("$BIN_PATH" deploy/freebsd/u_backend.rc)
fi

if [[ "$DEPLOY_NGINX" -eq 1 ]]; then
  tar -C "$ROOT_DIR/deploy/nginx/sites-rs" -cf "$LOCAL_TMP/nginx-sites-rs.tar" .
  UPLOAD_FILES+=("$LOCAL_TMP/nginx-sites-rs.tar")
fi

UPLOAD_FILES+=(deploy/install-release)

echo "[2/3] Uploading assets to private staging dir..."
STAGE="$(ssh "$DEPLOY_SSH_HOST" 'd=$(mktemp -d "$HOME/.u_stage.XXXXXX") && chmod 700 "$d" && printf "%s" "$d"')"
if [[ -z "$STAGE" || "$STAGE" != /*/.u_stage.* ]]; then
  echo "[ERR] Failed to create private remote staging dir: '$STAGE'" >&2
  exit 1
fi

scp -q "${UPLOAD_FILES[@]}" "${DEPLOY_SSH_HOST}:${STAGE}/"

echo "[3/3] Installing on the server and reloading nginx..."
REMOTE_CLEANED=1
quote_env() {
  local name="$1" value="$2"
  case "$value" in
    ""|*"'"*)
      echo "[ERR] $name is empty or contains a single quote" >&2
      exit 1
      ;;
  esac
  printf "%s='%s' " "$name" "$value"
}
REMOTE_ENV="$(
  quote_env STAGE "$STAGE"
  quote_env REMOTE_BASE "$REMOTE_BASE"
  quote_env DEPLOY_TELEMETRY "$DEPLOY_TELEMETRY"
  quote_env DEPLOY_NGINX "$DEPLOY_NGINX"
  quote_env DEPLOY_PDFJS "$DEPLOY_PDFJS"
  quote_env DEPLOY_BACKEND "$DEPLOY_BACKEND"
  quote_env INSTALL_USER "$INSTALL_USER"
  quote_env INSTALL_GROUP "$INSTALL_GROUP"
  quote_env STATS_USER "${STATS_USER:-$INSTALL_USER}"
  quote_env STATS_GROUP "${STATS_GROUP:-$INSTALL_GROUP}"
  quote_env NGINX_USER "$NGINX_USER"
  quote_env NGINX_CONF_DIR "$NGINX_CONF_DIR"
  quote_env NGINX_GROUP "$NGINX_GROUP"
  quote_env U_BACKEND_ADDR "$U_BACKEND_ADDR"
  quote_env ENABLE_H3 "$ENABLE_H3"
  quote_env U_PYTHON "$U_PYTHON"
)"

ssh "$DEPLOY_SSH_HOST" "sh -c 'set -eu; stage=\"\$1\"; trap \"rm -rf -- \\\"\\\$stage\\\"\" EXIT; shift; env $REMOTE_ENV sh \"\$stage/install-release\" \"\$stage\"' sh '$STAGE'"
