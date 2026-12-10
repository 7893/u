import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

const root = join(import.meta.dirname, "..");
const prefix = "u-gate";
const passphrase = "example-passphrase";

function digestOf(gatePrefix, pass) {
  return createHash("sha256").update(`${gatePrefix}:${pass}`, "utf8").digest("hex");
}

function pythonDigest(gatePrefix, pass) {
  const result = spawnSync(
    "python3",
    [
      "-c",
      "import hashlib,sys; print(hashlib.sha256(f'{sys.argv[1]}:{sys.argv[2]}'.encode()).hexdigest(), end='')",
      gatePrefix,
      pass,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function render(text, origin, installRoot, { trackPort = "19204", altSvc = "" } = {}) {
  let rendered = text;
  if (altSvc) {
    rendered = rendered.replaceAll("__U_ALT_SVC_HEADER__", `add_header Alt-Svc '${altSvc}' always;`);
  } else {
    rendered = rendered.replace(/^[ \t]*__U_ALT_SVC_HEADER__[ \t]*\r?\n?/gm, "");
  }
  rendered = rendered
    .replaceAll("__PUBLIC_ORIGIN__", origin)
    .replaceAll("__U_ROOT__", installRoot)
    .replaceAll("__U_TRACK_PORT__", trackPort)
    .replaceAll("__U_BACKEND_ADDR__", "127.0.0.1:19206")
    .replaceAll("__NGINX_CONF_DIR__", "/usr/local/etc/nginx");
  assert.equal(/__(?:U|PUBLIC|NGINX)_[A-Z0-9_]+__/.test(rendered), false);
  return rendered;
}

function mapResult(conf, mapLabel, sample) {
  const start = conf.indexOf(mapLabel);
  assert.ok(start >= 0, `missing map ${mapLabel}`);
  const end = conf.indexOf("\n}", start);
  const block = conf.slice(start, end);
  let fallback = 0;
  for (const line of block.split("\n")) {
    const fallbackMatch = line.match(/default\s+(\d+)\s*;/);
    if (fallbackMatch) fallback = Number(fallbackMatch[1]);
    const patternMatch = line.match(/"~([^"]+)"\s+(\d+)\s*;/);
    if (patternMatch && new RegExp(patternMatch[1]).test(sample)) {
      return Number(patternMatch[2]);
    }
  }
  return fallback;
}

async function bundle(env) {
  const dir = await mkdtemp(join(tmpdir(), "u-gate-"));
  const childEnv = { ...process.env, ...env, U_DIST_DIR: dir };
  if (!Object.hasOwn(env, "U_GATE_PREFIX")) delete childEnv.U_GATE_PREFIX;
  if (!Object.hasOwn(env, "U_CUSTOM_FONTS")) delete childEnv.U_CUSTOM_FONTS;
  const result = spawnSync("bash", ["deploy/build.sh"], {
    cwd: root,
    env: childEnv,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  try {
    return {
      js: await readFile(join(dir, "app.js"), "utf8"),
      css: await readFile(join(dir, "app.css"), "utf8"),
      html: await readFile(join(dir, "index.html"), "utf8"),
      wsJs: await readFile(join(dir, "app", "workspace.js"), "utf8"),
      wsCss: await readFile(join(dir, "app", "workspace.css"), "utf8"),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("the page and Python tools hash the same prefix and passphrase", () => {
  const fromNode = digestOf(prefix, passphrase);
  assert.equal(fromNode, pythonDigest(prefix, passphrase));
  assert.match(fromNode, /^[0-9a-f]{64}$/);
  assert.notEqual(digestOf(prefix, "other-passphrase"), fromNode);
  assert.notEqual(digestOf("other-gate", passphrase), fromNode);
});

test("sites-rs nginx templates validate signed cookies, routes, and placeholders", async () => {
  const httpRaw = await readFile(join(root, "deploy/nginx/sites-rs/u.http.conf"), "utf8");
  const uConfRaw = await readFile(join(root, "deploy/nginx/sites-rs/u.conf"), "utf8");

  const httpRendered = render(httpRaw, "https://files.example", "/srv/u", { trackPort: "19999" });
  const fakeSig = "a".repeat(64);
  assert.equal(mapResult(httpRendered, "map $cookie_u_key $u_authed", `default.friend.1999999999.${fakeSig}`), 1);
  assert.equal(mapResult(httpRendered, "map $cookie_u_key $u_authed", `alice.admin.1999999999.${fakeSig}`), 1);
  assert.equal(mapResult(httpRendered, "map $cookie_u_key $u_authed", fakeSig), 0);
  assert.equal(mapResult(httpRendered, "map $cookie_u_key $u_authed", ""), 0);

  const uRendered = render(uConfRaw, "https://files.example", "/srv/u", {
    trackPort: "19999",
    altSvc: 'h3=":443"; ma=86400',
  });
  for (const needle of [
    "location = /u/spaces",
    "location ^~ /u/app/",
    "location ^~ /u/fonts/",
    "location ^~ /u/pdfjs/",
    "location = /u/email/draft",
    "location = /u/admin/delete",
    "location ^~ /u/inbox/files/",
    "location ^~ /u/inbox/view/",
    "location ^~ /u/admin/inbox/",
    "location ^~ /u/_internal_app/",
    "location ^~ /u/_internal_fonts/",
    "location ^~ /u/_internal_pdfjs/",
    "location ^~ /u/_internal_inbox_files/",
    "location ^~ /u/_internal_space_view/",
    "limit_req zone=u_public_global",
    "limit_conn dl_perip 3;",
    "limit_rate_after 5m;",
    "client_max_body_size 2g;",
    "media-src 'self' blob:;",
    `add_header Alt-Svc 'h3=":443"; ma=86400' always;`,
  ]) {
    assert.equal(uRendered.includes(needle), true, `missing in u.conf: ${needle}`);
  }

  for (const rel of [
    "deploy/nginx/sites-rs/u.http.conf",
    "deploy/nginx/sites-rs/u.conf",
    "deploy/nginx/sites-rs/u.port80.conf",
    "deploy/nginx/sites-rs/snippets/u_api_headers.inc",
    "deploy/nginx/sites-rs/snippets/u_error_pages.inc",
    "deploy/nginx/sites-rs/snippets/u_req_log.inc",
  ]) {
    const raw = await readFile(join(root, rel), "utf8");
    const rendered = render(raw, "https://files.example", "/srv/u", {
      trackPort: "19999",
      altSvc: 'h3=":443"; ma=86400',
    });
    assert.equal(/__(?:U|PUBLIC|NGINX)_[A-Z0-9_]+__/.test(rendered), false, `unreplaced token in ${rel}`);
  }
});

test("the built page splits minimal login gate from authenticated workspace and custom fonts", async () => {
  const configured = "u-gate-test";
  const withPrefix = await bundle({ U_GATE_PREFIX: configured, U_DEPLOY_ENV_FILE: "/dev/null" });
  assert.equal(withPrefix.js.includes(configured), true);
  assert.equal(withPrefix.js.includes("U_GATE_PREFIX"), false);
  // Public gate shell must stay minimal: no fonts, no workspace modals/library markup
  assert.equal(withPrefix.html.includes("/u/fonts/"), false);
  assert.equal(withPrefix.html.includes("U_FONT_PRELOAD"), false);
  assert.equal(withPrefix.html.includes("admin-space-select"), true);
  assert.equal(withPrefix.html.includes("dock-brand"), true);
  assert.equal(withPrefix.html.includes("view-gate"), true);
  assert.equal(withPrefix.html.includes("view-ws"), false);
  assert.equal(withPrefix.html.includes("media-modal"), false);
  assert.equal(withPrefix.html.includes("email-modal"), false);
  assert.equal(withPrefix.html.includes("共享文件库"), false);
  assert.equal(withPrefix.js.includes("/u/app/workspace.js"), true);
  assert.equal(withPrefix.js.includes("inbox-selection-bar"), false);
  assert.equal(withPrefix.js.includes("u-mobile-sheet"), false);
  assert.equal(withPrefix.css.includes("/u/fonts/"), false);
  assert.equal(withPrefix.css.includes("admin-space-mobile-btn"), true);
  assert.equal(withPrefix.css.includes("msheet-panel"), false);
  assert.equal(withPrefix.css.includes("mobile-upload-fab"), false);

  // Authenticated workspace bundle carries full workspace UI and controls
  assert.equal(withPrefix.wsJs.includes("tray-toolbar"), true);
  assert.equal(withPrefix.wsJs.includes("media-modal"), true);
  assert.equal(withPrefix.wsJs.includes("mobile-upload-fab"), true);
  assert.equal(withPrefix.wsJs.includes("btn-mobile-select"), true);
  assert.equal(withPrefix.wsJs.includes("pdf-mobile-dock"), true);
  assert.equal(withPrefix.wsJs.includes("u-mobile-sheet"), true);
  assert.equal(withPrefix.wsCss.includes("msheet-panel"), true);
  assert.equal(withPrefix.wsCss.includes("mobile-upload-fab"), true);
  assert.equal(withPrefix.wsJs.includes("selection-bar"), true);
  assert.equal(withPrefix.wsJs.includes("selection-delete"), true);
  assert.equal(withPrefix.wsJs.includes("selection-download"), true);
  assert.equal(withPrefix.wsJs.includes("selection-email"), true);
  assert.equal(withPrefix.wsJs.includes("email-modal"), true);
  assert.equal(withPrefix.wsJs.includes("共享文件库"), true);
  assert.equal(withPrefix.wsJs.includes('data-tab="reference"'), false);
  assert.equal(withPrefix.wsJs.includes('data-tab="archive"'), false);
  assert.equal(withPrefix.wsJs.includes("1 GB / 件"), false);
  assert.equal(withPrefix.wsJs.includes("TLS 1.3"), false);
  assert.equal(withPrefix.wsJs.includes("批号"), false);
  assert.equal(withPrefix.wsJs.includes("inbox-selection-bar"), true);
  assert.equal(withPrefix.wsJs.includes("inbox-selection-delete"), true);
  assert.equal(withPrefix.wsJs.includes("inbox-selection-download"), true);
  assert.equal(withPrefix.wsJs.includes("inbox-selection-email"), true);
  assert.equal(withPrefix.wsJs.includes("常用参考资料库"), false);
  assert.equal(withPrefix.wsJs.includes("继续投递"), false);
  assert.equal(withPrefix.wsJs.includes("双语润色"), false);
  assert.equal(withPrefix.wsJs.includes("is-lang"), false);
  assert.equal(withPrefix.wsCss.includes("/u/fonts/"), false);

  const withDefault = await bundle({ U_DEPLOY_ENV_FILE: "/dev/null" });
  assert.equal(withDefault.js.includes("u-gate"), true);
  assert.equal(withDefault.js.includes(configured), false);
  assert.equal(withDefault.js.includes("U_GATE_PREFIX"), false);

  const withFonts = await bundle({
    U_DEPLOY_ENV_FILE: "/dev/null",
    U_CUSTOM_FONTS: "1",
  });
  // Fonts must NEVER be preloaded or declared in unauthenticated shell
  assert.equal(withFonts.html.includes("/u/fonts/"), false);
  assert.equal(withFonts.css.includes("/u/fonts/"), false);
  // Fonts are declared exclusively inside authenticated workspace.css
  assert.equal(withFonts.wsCss.includes("/u/fonts/Inter-UI-VF.woff2"), true);
  assert.equal(withFonts.wsCss.includes("/u/fonts/NotoSansSC-UI-VF.woff2"), true);
  assert.equal(withFonts.wsCss.includes("/u/fonts/NotoSansSC-Ext-VF.woff2"), true);
});

test("fmtTime converts UTC ISO timestamps silently to Singapore local time (UTC+8)", async () => {
  const { fmtTime, getSingaporeYearMonth, groupByMonth } = await import("../apps/web/src/lib/format.mjs");
  assert.equal(fmtTime("2026-11-23T18:13:05Z"), "2026-11-24 02:13");
  assert.equal(fmtTime("2026-12-01T09:58:40Z"), "2026-12-01 17:58");
  assert.equal(fmtTime("2026-12-31T16:05:00Z"), "2027-01-01 00:05");
  assert.equal(fmtTime(""), "");
  assert.equal(fmtTime("invalid-ts"), "invalid-ts");

  assert.deepEqual(getSingaporeYearMonth("2026-11-30T16:05:00Z"), { key: "2026-12", label: "2026年12月" });
  const grouped = groupByMonth(
    [
      { id: 1, date: "2026-11-18" },
      { id: 2, date: "2026-12-01" },
      { id: 3, date: "2026-11-23" },
    ],
    (x) => x.date
  );
  assert.deepEqual(grouped.map((g) => g.key), ["2026-12", "2026-11"]);
  assert.equal(grouped[1].items.length, 2);
});

test("buildEmlDocument builds safe UTF-8 MIME drafts with attachments", async () => {
  const { buildEmlDocument } = await import("../apps/web/src/lib/eml.mjs");
  const eml = buildEmlDocument({
    to: "qa@example.com, invalid<script>",
    subject: "Ambroxol 批放行\r\nBcc: evil@attacker.com",
    body: "Please find attached.\n---\n请查收附件。",
    files: [
      {
        name: "25559Z_AMBROX_CINA.pdf",
        type: "application/pdf",
        bytes: new TextEncoder().encode("%PDF-1.6\n"),
      },
    ],
  });
  assert.equal(eml.includes("X-Unsent: 1\r\n"), true);
  assert.equal(eml.includes("To: qa@example.com\r\n"), true);
  assert.equal(eml.includes("\r\nBcc:"), false);
  assert.equal(eml.includes("Subject: =?UTF-8?B?"), true);
  assert.equal(eml.includes('filename="25559Z_AMBROX_CINA.pdf"'), true);
});
