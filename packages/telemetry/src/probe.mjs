/**
 * Pluggable client-side visitor probe.
 * Zero host-app dependencies; safe to omit or stub without breaking callers.
 */

function randHex(bytesLen = 8) {
  const arr = new Uint8Array(bytesLen);
  crypto.getRandomValues(arr);
  return Array.from(arr)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function readOrCreateVid(storageKey = "u_vid", win = globalThis) {
  try {
    const ls = win.localStorage;
    if (ls) {
      let v = ls.getItem(storageKey);
      if (!v || !/^[0-9a-f]{16,32}$/.test(v)) {
        v = randHex(12);
        ls.setItem(storageKey, v);
      }
      return v;
    }
  } catch (_) {}
  return randHex(12);
}

function getWebGLInfo(doc) {
  try {
    const canvas = doc.createElement("canvas");
    const gl =
      canvas.getContext("webgl2") ||
      canvas.getContext("webgl") ||
      canvas.getContext("experimental-webgl");
    if (!gl) return null;
    const dbg = gl.getExtension("WEBGL_debug_renderer_info");
    const info = {
      webgl_ver:
        typeof WebGL2RenderingContext !== "undefined" && gl instanceof WebGL2RenderingContext
          ? "webgl2"
          : "webgl1",
      vendor: dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : gl.getParameter(gl.VENDOR),
      renderer: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER),
      max_tex_size: gl.getParameter(gl.MAX_TEXTURE_SIZE),
    };
    const lose = gl.getExtension("WEBGL_lose_context");
    if (lose) lose.loseContext();
    return info;
  } catch (_) {
    return null;
  }
}

async function getCanvasHash(doc, salt = "u-fp-2026 中文 AaBb") {
  try {
    const canvas = doc.createElement("canvas");
    canvas.width = 220;
    canvas.height = 44;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = "#fbbc04";
    ctx.fillRect(10, 4, 80, 24);
    ctx.fillStyle = "#0b57d0";
    ctx.font = "15px Arial, sans-serif";
    ctx.fillText(salt, 6, 22);
    ctx.strokeStyle = "#34a853";
    ctx.arc(170, 22, 14, 0, Math.PI * 1.6);
    ctx.stroke();
    const raw = canvas.toDataURL();
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(raw));
    return Array.from(new Uint8Array(digest))
      .slice(0, 8)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch (_) {
    return null;
  }
}

function detectOSFonts(doc) {
  try {
    const canvas = doc.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) return [];
    const sample = "mmmmmmmmmmlli中文测试";
    const bases = ["monospace", "sans-serif", "serif"];
    const baseW = {};
    for (const b of bases) {
      ctx.font = `36px ${b}`;
      baseW[b] = ctx.measureText(sample).width;
    }
    const candidates = [
      "PingFang SC",
      "Hiragino Sans GB",
      "Heiti SC",
      "SF Pro Text",
      "Microsoft YaHei",
      "SimSun",
      "Segoe UI",
      "HarmonyOS Sans",
      "HarmonyOS Sans SC",
      "MiSans",
      "Roboto",
      "Noto Sans CJK SC",
      "Source Han Sans SC",
      "Ubuntu",
    ];
    const found = [];
    for (const f of candidates) {
      for (const b of bases) {
        ctx.font = `36px "${f}", ${b}`;
        if (ctx.measureText(sample).width !== baseW[b]) {
          found.push(f);
          break;
        }
      }
    }
    return found;
  } catch (_) {
    return [];
  }
}

export async function collectVisitorProfile({
  win = globalThis,
  doc = globalThis.document,
  nav = globalThis.navigator,
  perf = globalThis.performance,
  loc = globalThis.location,
  canvasSalt = "u-fp-2026 中文 AaBb",
} = {}) {
  const mq = (q) => {
    try {
      return win?.matchMedia ? win.matchMedia(q).matches : null;
    } catch (_) {
      return null;
    }
  };

  const intl = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions();
    } catch (_) {
      return {};
    }
  })();

  let uaHighEntropy = null;
  try {
    if (nav?.userAgentData?.getHighEntropyValues) {
      uaHighEntropy = await nav.userAgentData.getHighEntropyValues([
        "architecture",
        "bitness",
        "formFactors",
        "fullVersionList",
        "model",
        "platform",
        "platformVersion",
        "wow64",
      ]);
    }
  } catch (_) {}

  let battery = null;
  try {
    if (nav?.getBattery) {
      const b = await Promise.race([
        nav.getBattery(),
        new Promise((r) => setTimeout(() => r(null), 1500)),
      ]);
      if (b) {
        battery = {
          level: typeof b.level === "number" ? Math.round(b.level * 100) / 100 : null,
          charging: !!b.charging,
        };
      }
    }
  } catch (_) {}

  let storage = null;
  try {
    if (nav?.storage?.estimate) {
      const est = await nav.storage.estimate();
      storage = {
        quota_mb: est.quota ? Math.round(est.quota / 1048576) : null,
        usage_mb: est.usage ? Math.round((est.usage / 1048576) * 100) / 100 : 0,
      };
    }
  } catch (_) {}

  let navPerf = null;
  try {
    const entry = perf?.getEntriesByType && perf.getEntriesByType("navigation")[0];
    if (entry) {
      navPerf = {
        type: entry.type,
        protocol: entry.nextHopProtocol || null,
        dns_ms: Math.round(entry.domainLookupEnd - entry.domainLookupStart),
        tcp_ms: Math.round(entry.connectEnd - entry.connectStart),
        tls_ms:
          entry.secureConnectionStart > 0
            ? Math.round(entry.connectEnd - entry.secureConnectionStart)
            : 0,
        ttfb_ms: Math.round(entry.responseStart - entry.requestStart),
        dom_ready_ms: Math.round(entry.domContentLoadedEventEnd - entry.startTime),
      };
    }
  } catch (_) {}

  const conn = nav?.connection || nav?.mozConnection || nav?.webkitConnection;
  const canvasHash = doc ? await getCanvasHash(doc, canvasSalt) : null;

  return {
    client_time: new Date().toISOString(),
    tz: intl.timeZone || null,
    tz_offset_min: new Date().getTimezoneOffset(),
    locale: intl.locale || null,
    calendar: intl.calendar || null,
    lang: nav?.language || null,
    langs: nav?.languages ? Array.from(nav.languages) : [],
    url: loc?.href || null,
    referrer: doc?.referrer || null,
    platform: nav?.platform || null,
    vendor: nav?.vendor || null,
    ua_client: nav?.userAgent || null,
    ua_high_entropy: uaHighEntropy,
    cpu_cores: nav?.hardwareConcurrency || null,
    ram_gb: nav?.deviceMemory || null,
    max_touch_points: nav?.maxTouchPoints ?? 0,
    webdriver: !!nav?.webdriver,
    pdf_viewer: nav?.pdfViewerEnabled ?? null,
    cookie_enabled: nav?.cookieEnabled ?? null,
    dnt: nav?.doNotTrack || null,
    gpc: nav?.globalPrivacyControl ?? null,
    online: nav?.onLine ?? null,
    screen: {
      w: win?.screen ? win.screen.width : null,
      h: win?.screen ? win.screen.height : null,
      avail_w: win?.screen ? win.screen.availWidth : null,
      avail_h: win?.screen ? win.screen.availHeight : null,
      color_depth: win?.screen ? win.screen.colorDepth : null,
      pixel_depth: win?.screen ? win.screen.pixelDepth : null,
      dpr: win?.devicePixelRatio || 1,
      orientation: win?.screen?.orientation ? win.screen.orientation.type : null,
    },
    viewport: {
      inner_w: win?.innerWidth ?? null,
      inner_h: win?.innerHeight ?? null,
      outer_w: win?.outerWidth ?? null,
      outer_h: win?.outerHeight ?? null,
    },
    display: {
      dark_mode: mq("(prefers-color-scheme: dark)"),
      hdr: mq("(dynamic-range: high)"),
      gamut_p3: mq("(color-gamut: p3)"),
      gamut_rec2020: mq("(color-gamut: rec2020)"),
      pointer_coarse: mq("(pointer: coarse)"),
      hover: mq("(hover: hover)"),
      reduced_motion: mq("(prefers-reduced-motion: reduce)"),
    },
    gpu: doc ? getWebGLInfo(doc) : null,
    canvas_fp: canvasHash,
    fonts: doc ? detectOSFonts(doc) : [],
    network: conn
      ? {
          effective_type: conn.effectiveType || null,
          downlink_mbps: conn.downlink ?? null,
          rtt_ms: conn.rtt ?? null,
          save_data: !!conn.saveData,
          type: conn.type || null,
        }
      : null,
    battery,
    storage,
    nav_perf: navPerf,
  };
}

export function buildTrackUrl(baseEndpoint, { event, vid, sid }) {
  const sep = baseEndpoint.includes("?") ? "&" : "?";
  return `${baseEndpoint}${sep}ev=${encodeURIComponent(event)}&vid=${encodeURIComponent(vid)}&sid=${encodeURIComponent(sid)}`;
}

export function createProbe({
  endpoint = "/u/track",
  storageKey = "u_vid",
  canvasSalt = "u-fp-2026 中文 AaBb",
  win = globalThis,
  doc = globalThis.document,
  nav = globalThis.navigator,
  perf = globalThis.performance,
  fetchFn = globalThis.fetch ? globalThis.fetch.bind(globalThis) : null,
  onBeforeLeave = null,
} = {}) {
  const vid = readOrCreateVid(storageKey, win);
  const sid = randHex(8);
  const enterPerf = perf?.now ? perf.now() : Date.now();
  let eventSeq = 0;
  let cachedProfilePromise = null;
  let maxScrollPct = 0;
  let leaveSent = false;
  let resizeTimer = null;
  const cleanups = [];

  const getProfile = () => {
    if (!cachedProfilePromise) {
      cachedProfilePromise = collectVisitorProfile({
        win,
        doc,
        nav,
        perf,
        loc: win?.location,
        canvasSalt,
      });
    }
    return cachedProfilePromise;
  };

  async function track(event, detail = {}, preferBeacon = false) {
    try {
      const seq = ++eventSeq;
      const nowPerf = perf?.now ? perf.now() : Date.now();
      const bodyObj = {
        vid,
        sid,
        seq,
        event,
        client_ts: new Date().toISOString(),
        dwell_ms: Math.round(nowPerf - enterPerf),
        detail,
      };
      if (event === "page_open") {
        bodyObj.profile = await getProfile();
      }
      const payload = JSON.stringify(bodyObj);
      const url = buildTrackUrl(endpoint, { event, vid, sid });

      if (preferBeacon && nav?.sendBeacon) {
        const ok = nav.sendBeacon(url, new Blob([payload], { type: "application/json" }));
        if (ok) return true;
      }

      if (fetchFn) {
        await fetchFn(url, {
          method: "POST",
          body: payload,
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          keepalive: true,
          cache: "no-store",
        });
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  function flushLeave(reason = "unload") {
    if (leaveSent) return;
    leaveSent = true;
    try {
      if (typeof onBeforeLeave === "function") onBeforeLeave(reason);
    } catch (_) {}
    const activeMs = Math.round((perf?.now ? perf.now() : Date.now()) - enterPerf);
    track("page_leave", { reason, active_ms: activeMs, max_scroll_pct: maxScrollPct }, true);
  }

  function startPageLifecycle({ getInitialDetail = null } = {}) {
    if (!win || !doc) return;

    const initialDetail =
      typeof getInitialDetail === "function" ? getInitialDetail() : {};
    track("page_open", initialDetail);

    const onScroll = () => {
      const de = doc.documentElement;
      if (!de) return;
      const total = Math.max(1, de.scrollHeight - win.innerHeight);
      const pct = Math.min(100, Math.round((win.scrollY / total) * 100));
      if (pct > maxScrollPct) {
        maxScrollPct = pct;
        for (const m of [25, 50, 75, 100]) {
          if (pct >= m && !onScroll[`_s${m}`]) {
            onScroll[`_s${m}`] = true;
            track("scroll_depth", { pct: m });
          }
        }
      }
    };
    win.addEventListener("scroll", onScroll, { passive: true });
    cleanups.push(() => win.removeEventListener("scroll", onScroll));

    const onCopy = () => {
      const sel = String(win.getSelection ? win.getSelection() : "").trim();
      if (sel) track("text_copy", { len: sel.length, sample: sel.slice(0, 80) });
    };
    doc.addEventListener("copy", onCopy);
    cleanups.push(() => doc.removeEventListener("copy", onCopy));

    const onResize = () => {
      if (resizeTimer) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        track("viewport_resize", { w: win.innerWidth, h: win.innerHeight });
      }, 600);
    };
    win.addEventListener("resize", onResize);
    cleanups.push(() => {
      if (resizeTimer) clearTimeout(resizeTimer);
      win.removeEventListener("resize", onResize);
    });

    const onVisibility = () => {
      if (doc.visibilityState === "hidden") {
        flushLeave("visibility_hidden");
      } else if (doc.visibilityState === "visible") {
        leaveSent = false;
        track("tab_return", {});
      }
    };
    doc.addEventListener("visibilitychange", onVisibility);
    cleanups.push(() => doc.removeEventListener("visibilitychange", onVisibility));

    const onPageHide = () => flushLeave("pagehide");
    win.addEventListener("pagehide", onPageHide);
    cleanups.push(() => win.removeEventListener("pagehide", onPageHide));
  }

  function destroy() {
    while (cleanups.length) {
      const fn = cleanups.pop();
      try {
        fn();
      } catch (_) {}
    }
  }

  return {
    vid,
    sid,
    track,
    flushLeave,
    startPageLifecycle,
    destroy,
  };
}

export function attachEventBridge(probe, target = globalThis, eventName = "telemetry:track") {
  if (!probe || !target?.addEventListener) return () => {};
  const handler = (e) => {
    const payload = e?.detail;
    if (!payload || !payload.event) return;
    probe.track(payload.event, payload.detail || {}, !!payload.preferBeacon);
  };
  target.addEventListener(eventName, handler);
  return () => target.removeEventListener(eventName, handler);
}
