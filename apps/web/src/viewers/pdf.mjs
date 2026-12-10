import { $, fmt, formatDisplayFilename } from "../lib/format.mjs";
import { appState } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { isMobileViewport } from "../ui/mobile_mode.mjs";
import { closeBottomSheet, openBottomSheet } from "../ui/mobile_sheet.mjs";

let pdfjsLibPromise = null;
let pdfjsLibLoaded = null;
let pdfSession = null;
let pdfModalWired = false;
let pdfFindTimer = null;
let onRefreshStatsCallback = null;

export function setPdfStatsRefreshCallback(fn) {
  onRefreshStatsCallback = fn;
}

export function isPdfOpen() {
  return !!pdfSession;
}

export function resumePdfTimer() {
  if (pdfSession && !pdfSession.flushedClose) {
    pdfSession.pageEnterPerf = performance.now();
  }
}

export function flushPdfTelemetry(reason, useBeacon = false) {
  if (!pdfSession || pdfSession.flushedClose || !pdfSession.totalPages) return;
  const summary = buildPdfSummary(reason);
  if (reason === "close" || reason === "pagehide") {
    pdfSession.flushedClose = true;
  } else {
    pdfSession.pageEnterPerf = null;
  }
  const evName = reason === "visibility_hidden" ? "pdf_view_pause" : "pdf_view_close";
  emitTrack(evName, summary, useBeacon);
}

function getPdfJsLib() {
  if (!pdfjsLibPromise) {
    const modUrl = "/u/pdfjs/pdf.min.mjs";
    pdfjsLibPromise = import(modUrl)
      .then((lib) => {
        if (lib && lib.GlobalWorkerOptions) {
          lib.GlobalWorkerOptions.workerSrc = "/u/pdfjs/pdf.worker.min.mjs";
        }
        pdfjsLibLoaded = lib;
        return lib;
      })
      .catch((err) => {
        pdfjsLibPromise = null;
        throw err;
      });
  }
  return pdfjsLibPromise;
}

function commitCurrentPdfPageDwell() {
  if (!pdfSession || !pdfSession.activePage || !pdfSession.pageEnterPerf) return;
  const now = performance.now();
  const delta = Math.max(0, Math.round(now - pdfSession.pageEnterPerf));
  const p = pdfSession.activePage;
  pdfSession.pageDwellMs[p] = (pdfSession.pageDwellMs[p] || 0) + delta;
  pdfSession.pageEnterPerf = now;
}

function checkPdfMilestones() {
  if (!pdfSession || !pdfSession.totalPages) return;
  const pct = Math.round((pdfSession.pagesViewed.size / pdfSession.totalPages) * 100);
  for (const m of [25, 50, 75, 100]) {
    if (pct >= m && !pdfSession.milestonesSent.has(m)) {
      pdfSession.milestonesSent.add(m);
      emitTrack("pdf_page_milestone", {
        batch_id: pdfSession.batchId,
        filename: pdfSession.filename,
        milestone_pct: m,
        pages_viewed: pdfSession.pagesViewed.size,
        total_pages: pdfSession.totalPages,
        current_page: pdfSession.activePage,
      });
    }
  }
}

function buildPdfSummary(reason) {
  commitCurrentPdfPageDwell();
  const pageDwellSec = {};
  let totalReadMs = 0;
  for (const [k, ms] of Object.entries(pdfSession.pageDwellMs)) {
    const s = Math.round(ms / 100) / 10;
    if (s > 0) pageDwellSec[k] = s;
    totalReadMs += ms;
  }
  const totalPages = pdfSession.totalPages || 0;
  const viewedCount = pdfSession.pagesViewed.size;
  const completionPct = totalPages ? Math.round((viewedCount / totalPages) * 100) : 0;
  return {
    batch_id: pdfSession.batchId,
    filename: pdfSession.filename,
    reason,
    total_pages: totalPages,
    pages_viewed: viewedCount,
    max_page: pdfSession.maxPage,
    completion_pct: completionPct,
    read_ms: totalReadMs,
    wall_ms: Math.round(performance.now() - pdfSession.openPerf),
    zoom_pct: Math.round((pdfSession.zoom || 1) * 100),
    page_dwell_s: pageDwellSec,
  };
}

function cleanupPdfObservers() {
  if (!pdfSession) return;
  if (pdfSession.renderObs) pdfSession.renderObs.disconnect();
  if (pdfSession.viewObs) pdfSession.viewObs.disconnect();
  if (pdfSession.resizeObs) pdfSession.resizeObs.disconnect();
  if (pdfSession.thumbObs) pdfSession.thumbObs.disconnect();
  if (pdfSession.resizeTimer) {
    clearTimeout(pdfSession.resizeTimer);
    pdfSession.resizeTimer = null;
  }
  if (pdfSession.thumbTasks) {
    for (const task of pdfSession.thumbTasks.values()) {
      try {
        if (task) task.cancel();
      } catch (_) {}
    }
    pdfSession.thumbTasks.clear();
  }
  if (pdfSession.renderTasks) {
    for (const entry of pdfSession.renderTasks.values()) {
      try {
        if (entry && entry.renderTask) entry.renderTask.cancel();
      } catch (_) {}
      try {
        if (entry && entry.textLayerTask) entry.textLayerTask.cancel();
      } catch (_) {}
    }
    pdfSession.renderTasks.clear();
  }
  if (pdfSession.loadingTask) {
    try {
      pdfSession.loadingTask.destroy();
    } catch (_) {}
    pdfSession.loadingTask = null;
  }
  if (pdfSession.pdfDoc) {
    try {
      pdfSession.pdfDoc.destroy();
    } catch (_) {}
    pdfSession.pdfDoc = null;
  }
  try {
    if (pdfjsLibLoaded && pdfjsLibLoaded.TextLayer && typeof pdfjsLibLoaded.TextLayer.cleanup === "function") {
      pdfjsLibLoaded.TextLayer.cleanup();
    }
  } catch (_) {}
}

export function closePdfReader(reason = "close") {
  if (pdfFindTimer) {
    clearTimeout(pdfFindTimer);
    pdfFindTimer = null;
  }
  const modal = $("pdf-modal");
  const findBar = $("pdf-find-bar");
  const findBtn = $("pdf-find-toggle");
  const findInput = $("pdf-find-input");
  const findCount = $("pdf-find-count");
  const trigger = pdfSession?.trigger;
  if (pdfSession) {
    flushPdfTelemetry(reason, false);
    cleanupPdfObservers();
    pdfSession = null;
  }
  closeBottomSheet();
  if (findBar) findBar.hidden = true;
  if (findBtn) findBtn.classList.remove("is-active");
  const mobileFindBtn = $("pdf-mobile-find");
  if (mobileFindBtn) mobileFindBtn.classList.remove("is-active");
  if (findInput) findInput.value = "";
  if (findCount) {
    findCount.textContent = "";
    findCount.classList.remove("is-empty");
  }
  if (modal) {
    modal.classList.remove("is-fullscreen");
    modal.hidden = true;
  }
  const btnFs = $("pdf-fullscreen");
  if (btnFs) {
    btnFs.classList.remove("is-active");
    btnFs.setAttribute("aria-pressed", "false");
  }
  const btnThumbs = $("pdf-thumbs-toggle");
  const sepThumbs = $("pdf-thumbs-sep");
  const thumbsPanel = $("pdf-thumbs-panel");
  const thumbsList = $("pdf-thumbs-list");
  if (btnThumbs) {
    btnThumbs.classList.remove("is-active");
    btnThumbs.setAttribute("aria-pressed", "false");
    btnThumbs.hidden = true;
  }
  const mobileThumbsBtn = $("pdf-mobile-thumbs");
  if (mobileThumbsBtn) {
    mobileThumbsBtn.classList.remove("is-active");
    mobileThumbsBtn.setAttribute("aria-pressed", "false");
    mobileThumbsBtn.hidden = true;
  }
  if (sepThumbs) sepThumbs.hidden = true;
  if (thumbsPanel) thumbsPanel.hidden = true;
  if (thumbsList) {
    for (const c of thumbsList.querySelectorAll("canvas")) {
      c.width = 0;
      c.height = 0;
    }
    thumbsList.replaceChildren();
  }
  const pagesEl = $("pdf-pages");
  if (pagesEl) {
    for (const c of pagesEl.querySelectorAll("canvas")) {
      c.width = 0;
      c.height = 0;
    }
    pagesEl.replaceChildren();
  }
  document.body.style.overflow = "";
  const shell = document.querySelector(".viewport-shell");
  if (shell) shell.inert = false;
  if (reason !== "lock" && reason !== "auth_expired" && reason !== "retry") trigger?.focus();
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function needsLineBreakSpace(prev, next) {
  return /[A-Za-z0-9,.;:?!)\]}'"%]$/.test(prev) && /^[A-Za-z0-9(\[{'"$]/.test(next);
}

function buildPageSearchText(items) {
  let full = "";
  let sawEol = false;
  for (const it of items || []) {
    if (!it || typeof it.str !== "string") continue;
    const s = it.str;
    if (s.length > 0) {
      if (full.length > 0 && sawEol && needsLineBreakSpace(full, s)) full += " ";
      full += s;
      sawEol = false;
    }
    if (it.hasEOL) sawEol = true;
  }
  return full;
}

function setPdfPageDisplay(pageNum, totalPages) {
  const inp = $("pdf-page-input");
  const tot = $("pdf-page-total");
  if (inp && document.activeElement !== inp) inp.value = pageNum ? String(pageNum) : "";
  if (tot) tot.textContent = totalPages ? `/ ${totalPages}` : "/ —";
  const mInp = $("pdf-mobile-page-input");
  const mTot = $("pdf-mobile-page-total");
  if (mInp && document.activeElement !== mInp) mInp.value = pageNum ? String(pageNum) : "";
  if (mTot) mTot.textContent = totalPages ? `/ ${totalPages}` : "/ —";
}

function clearTextLayerHighlights(slot) {
  if (!slot) return;
  const tl = slot.querySelector(".textLayer");
  if (!tl) return;
  for (const span of tl.querySelectorAll("span[data-orig-text]")) {
    span.textContent = span.dataset.origText;
    delete span.dataset.origText;
  }
}

function applyTextLayerHighlights(slot, pageNum, query, activeHit) {
  if (!slot) return;
  clearTextLayerHighlights(slot);
  if (!query) return;
  const tl = slot.querySelector(".textLayer");
  if (!tl) return;

  const runs = [];
  let full = "";
  let sawEol = false;
  for (const node of tl.querySelectorAll("span:not(.markedContent), br")) {
    if (node.tagName === "BR") {
      sawEol = true;
      continue;
    }
    const raw = node.textContent || "";
    if (!raw) continue;
    if (full.length > 0 && sawEol && needsLineBreakSpace(full, raw)) full += " ";
    const start = full.length;
    full += raw;
    runs.push({ span: node, raw, start, end: full.length });
    sawEol = false;
  }
  if (!full) return;

  const re = new RegExp(escapeRegExp(query), "gi");
  const matches = [];
  let pageMatchIdx = 0;
  let m;
  while ((m = re.exec(full)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    matches.push({ start: m.index, end: m.index + m[0].length, idx: pageMatchIdx++ });
  }
  if (!matches.length) return;

  let mPtr = 0;
  for (const run of runs) {
    while (mPtr < matches.length && matches[mPtr].end <= run.start) mPtr += 1;
    if (mPtr >= matches.length || matches[mPtr].start >= run.end) continue;

    run.span.dataset.origText = run.raw;
    const frag = document.createDocumentFragment();
    let cursor = 0;
    let k = mPtr;
    while (k < matches.length && matches[k].start < run.end) {
      const mt = matches[k];
      const lo = Math.max(0, mt.start - run.start);
      const hi = Math.min(run.raw.length, mt.end - run.start);
      if (lo > cursor) frag.appendChild(document.createTextNode(run.raw.slice(cursor, lo)));
      if (hi > lo) {
        const mark = document.createElement("mark");
        const isCur = activeHit && activeHit.pageNum === pageNum && activeHit.matchIdxInPage === mt.idx;
        mark.className = isCur ? "pdf-hit is-current" : "pdf-hit";
        mark.dataset.hitIdx = String(mt.idx);
        mark.textContent = run.raw.slice(lo, hi);
        frag.appendChild(mark);
        cursor = hi;
      }
      if (mt.end <= run.end) k += 1;
      else break;
    }
    if (cursor < run.raw.length) frag.appendChild(document.createTextNode(run.raw.slice(cursor)));
    run.span.replaceChildren(frag);
  }
}

function wirePdfModalControls() {
  if (pdfModalWired) return;
  pdfModalWired = true;

  const modal = $("pdf-modal");
  const btnClose = $("pdf-close");
  const btnPrev = $("pdf-prev");
  const btnNext = $("pdf-next");
  const btnZoomIn = $("pdf-zoom-in");
  const btnZoomOut = $("pdf-zoom-out");
  const btnZoomReset = $("pdf-zoom-ind");
  const btnFullscreen = $("pdf-fullscreen");
  const btnThumbs = $("pdf-thumbs-toggle");
  const pageInput = $("pdf-page-input");
  const btnFindToggle = $("pdf-find-toggle");
  const findBar = $("pdf-find-bar");
  const findInput = $("pdf-find-input");
  const btnFindPrev = $("pdf-find-prev");
  const btnFindNext = $("pdf-find-next");
  const btnFindClose = $("pdf-find-close");
  const extLink = $("pdf-ext-link");
  const dlLink = $("pdf-dl-link");

  if (btnClose) btnClose.addEventListener("click", () => closePdfReader("close"));
  if (modal) {
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closePdfReader("close");
    });
  }

  const goToPage = (targetPage, smooth = false) => {
    if (!pdfSession || !pdfSession.totalPages) return;
    const clamped = Math.min(pdfSession.totalPages, Math.max(1, Math.round(targetPage)));
    const slot = pdfSession.slots[clamped - 1];
    if (slot) {
      slot.scrollIntoView({ behavior: smooth ? "smooth" : "auto", block: "start" });
      if (clamped !== pdfSession.activePage) {
        commitCurrentPdfPageDwell();
        pdfSession.activePage = clamped;
        pdfSession.pagesViewed.add(clamped);
        if (clamped > pdfSession.maxPage) pdfSession.maxPage = clamped;
        checkPdfMilestones();
        if (typeof pdfSession.evictDistantPages === "function") pdfSession.evictDistantPages(clamped);
      }
      if (typeof pdfSession.ensurePageRendered === "function") pdfSession.ensurePageRendered(clamped);
      if (typeof pdfSession.syncActiveThumb === "function") pdfSession.syncActiveThumb(clamped);
    }
    setPdfPageDisplay(clamped, pdfSession.totalPages);
  };

  const jumpPage = (delta) => {
    if (!pdfSession) return;
    goToPage((pdfSession.activePage || 1) + delta, true);
  };

  if (btnPrev) btnPrev.addEventListener("click", () => jumpPage(-1));
  if (btnNext) btnNext.addEventListener("click", () => jumpPage(1));
  const mPrev = $("pdf-mobile-prev");
  const mNext = $("pdf-mobile-next");
  if (mPrev) mPrev.addEventListener("click", () => jumpPage(-1));
  if (mNext) mNext.addEventListener("click", () => jumpPage(1));

  const bindPageInput = (inp) => {
    if (!inp) return;
    let cancelPageJump = false;
    inp.addEventListener("focus", () => {
      cancelPageJump = false;
      inp.select();
    });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        cancelPageJump = false;
        const n = parseInt(inp.value.trim(), 10);
        if (!Number.isNaN(n) && pdfSession) goToPage(n);
        else if (pdfSession) inp.value = String(pdfSession.activePage);
        inp.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        cancelPageJump = true;
        if (pdfSession) inp.value = String(pdfSession.activePage);
        inp.blur();
      }
    });
    inp.addEventListener("blur", () => {
      if (cancelPageJump) {
        cancelPageJump = false;
        if (pdfSession) inp.value = String(pdfSession.activePage);
        return;
      }
      if (pdfSession) {
        const n = parseInt(inp.value.trim(), 10);
        if (!Number.isNaN(n) && n !== pdfSession.activePage) goToPage(n);
        else setPdfPageDisplay(pdfSession.activePage, pdfSession.totalPages);
      }
    });
  };
  bindPageInput(pageInput);
  bindPageInput($("pdf-mobile-page-input"));

  const setZoom = (nextZoom) => {
    if (!pdfSession || !pdfSession.pdfDoc) return;
    const next = Math.min(3.0, Math.max(0.5, Math.round(nextZoom * 100) / 100));
    if (next === pdfSession.zoom) return;
    pdfSession.zoom = next;
    if (btnZoomReset) btnZoomReset.textContent = `${Math.round(next * 100)}%`;
    pdfSession.rerenderVisible();
  };

  const toggleFullscreen = () => {
    if (!modal) return;
    const active = modal.classList.toggle("is-fullscreen");
    if (btnFullscreen) {
      btnFullscreen.classList.toggle("is-active", active);
      btnFullscreen.setAttribute("aria-pressed", active ? "true" : "false");
    }
    if (pdfSession && typeof pdfSession.refitScale === "function") {
      requestAnimationFrame(() => pdfSession && pdfSession.refitScale());
    }
  };

  const toggleThumbs = () => {
    if (!pdfSession || pdfSession.totalPages <= 1) return;
    if (typeof pdfSession.toggleThumbsPanel === "function") pdfSession.toggleThumbsPanel();
  };

  if (btnZoomIn) btnZoomIn.addEventListener("click", () => pdfSession && setZoom(pdfSession.zoom + 0.25));
  if (btnZoomOut) btnZoomOut.addEventListener("click", () => pdfSession && setZoom(pdfSession.zoom - 0.25));
  if (btnZoomReset) btnZoomReset.addEventListener("click", () => setZoom(1.0));
  if (btnFullscreen) btnFullscreen.addEventListener("click", toggleFullscreen);
  if (btnThumbs) btnThumbs.addEventListener("click", toggleThumbs);

  const openFindBar = () => {
    if (!pdfSession || !findBar) return;
    findBar.hidden = false;
    if (btnFindToggle) btnFindToggle.classList.add("is-active");
    const mFind = $("pdf-mobile-find");
    if (mFind) mFind.classList.add("is-active");
    if (findInput) {
      findInput.focus();
      findInput.select();
    }
  };

  const closeFindBar = () => {
    if (pdfFindTimer) {
      clearTimeout(pdfFindTimer);
      pdfFindTimer = null;
    }
    const restoreFocus = findBar?.contains(document.activeElement);
    if (findBar) findBar.hidden = true;
    if (restoreFocus) btnFindToggle?.focus();
    if (btnFindToggle) btnFindToggle.classList.remove("is-active");
    const mFind = $("pdf-mobile-find");
    if (mFind) mFind.classList.remove("is-active");
    if (pdfSession && typeof pdfSession.clearSearch === "function") pdfSession.clearSearch();
  };

  const toggleFindBar = () => {
    if (findBar && !findBar.hidden) closeFindBar();
    else openFindBar();
  };

  if (btnFindToggle) btnFindToggle.addEventListener("click", toggleFindBar);
  const mFindBtn = $("pdf-mobile-find");
  if (mFindBtn) mFindBtn.addEventListener("click", toggleFindBar);
  const mThumbsBtn = $("pdf-mobile-thumbs");
  if (mThumbsBtn) mThumbsBtn.addEventListener("click", toggleThumbs);

  const mMoreBtn = $("pdf-mobile-more");
  if (mMoreBtn) {
    mMoreBtn.addEventListener("click", () => {
      if (!pdfSession) return;
      const zoomPct = Math.round((pdfSession.zoom || 1) * 100);
      const items = [
        {
          label: "文档内搜索",
          icon: "search",
          onSelect: () => toggleFindBar(),
        },
      ];
      if (pdfSession.totalPages > 1) {
        items.push({
          label: "页面缩略图",
          detail: `共 ${pdfSession.totalPages} 页`,
          icon: "thumbs",
          onSelect: () => toggleThumbs(),
        });
      }
      items.push(
        {
          label: "放大显示 (+25%)",
          detail: `当前 ${zoomPct}%`,
          icon: "zoomIn",
          onSelect: () => pdfSession && setZoom(pdfSession.zoom + 0.25),
        },
        {
          label: "缩小显示 (-25%)",
          detail: `当前 ${zoomPct}%`,
          icon: "zoomOut",
          onSelect: () => pdfSession && setZoom(pdfSession.zoom - 0.25),
        },
        {
          label: "恢复默认缩放 (100%)",
          icon: "zoomReset",
          disabled: zoomPct === 100,
          onSelect: () => setZoom(1.0),
        }
      );
      if (extLink && extLink.getAttribute("href")) {
        items.push({
          label: "在新标签打开",
          icon: "external",
          href: extLink.getAttribute("href"),
          target: "_blank",
          rel: "noopener noreferrer",
          onSelect: () => {
            if (pdfSession) emitTrack("pdf_open_native", { batch_id: pdfSession.batchId, filename: pdfSession.filename });
          },
        });
      }
      if (dlLink && dlLink.getAttribute("href")) {
        items.push({
          label: "下载原文件",
          icon: "download",
          tone: "primary",
          href: dlLink.getAttribute("href"),
          download: dlLink.getAttribute("download") || pdfSession.filename,
          onSelect: () => {
            if (!pdfSession) return;
            if (typeof onRefreshStatsCallback === "function") setTimeout(onRefreshStatsCallback, 1200);
            emitTrack("file_download", {
              batch_id: pdfSession.batchId,
              filename: pdfSession.filename,
              href: dlLink.getAttribute("href"),
              from: "pdf_reader",
            });
          },
        });
      }
      openBottomSheet({
        title: formatDisplayFilename(pdfSession.filename),
        subtitle: `第 ${pdfSession.activePage || 1} / ${pdfSession.totalPages || "—"} 页 · 缩放 ${zoomPct}%`,
        items,
      });
    });
  }
  if (btnFindClose) btnFindClose.addEventListener("click", closeFindBar);

  if (findInput) {
    findInput.addEventListener("input", () => {
      if (pdfFindTimer) clearTimeout(pdfFindTimer);
      const q = (findInput.value || "").trim();
      pdfFindTimer = setTimeout(() => {
        pdfFindTimer = null;
        if (pdfSession) pdfSession.runSearch(q);
      }, 240);
    });
    findInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (pdfFindTimer) {
          clearTimeout(pdfFindTimer);
          pdfFindTimer = null;
        }
        const q = (findInput.value || "").trim();
        if (pdfSession) {
          if (q !== pdfSession.findQuery) pdfSession.runSearch(q);
          else pdfSession.stepSearch(e.shiftKey ? -1 : 1);
        }
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeFindBar();
      }
    });
  }
  if (btnFindPrev) btnFindPrev.addEventListener("click", () => pdfSession && pdfSession.stepSearch(-1));
  if (btnFindNext) btnFindNext.addEventListener("click", () => pdfSession && pdfSession.stepSearch(1));

  if (extLink) {
    extLink.addEventListener("click", () => {
      if (pdfSession) emitTrack("pdf_open_native", { batch_id: pdfSession.batchId, filename: pdfSession.filename });
    });
  }
  if (dlLink) {
    dlLink.addEventListener("click", () => {
      if (!pdfSession) return;
      if (typeof onRefreshStatsCallback === "function") setTimeout(onRefreshStatsCallback, 1200);
      emitTrack("file_download", {
        batch_id: pdfSession.batchId,
        filename: pdfSession.filename,
        href: dlLink.getAttribute("href"),
        from: "pdf_reader",
      });
    });
  }

  window.addEventListener("keydown", (e) => {
    if (!pdfSession) return;
    if (e.key === "Tab") {
      const focusable = [...modal.querySelectorAll("button, a[href], input")].filter(
        (el) => !el.disabled && el.getClientRects().length > 0
      );
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (
        first &&
        (!focusable.includes(document.activeElement) || document.activeElement === (e.shiftKey ? first : last))
      ) {
        e.preventDefault();
        (e.shiftKey ? last : first).focus();
      }
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      openFindBar();
      return;
    }
    const tag = (document.activeElement && document.activeElement.tagName) || "";
    const inInput = tag === "INPUT" || tag === "TEXTAREA";
    if (e.key === "Escape") {
      e.preventDefault();
      if (findBar && !findBar.hidden) closeFindBar();
      else closePdfReader("close");
      return;
    }
    if (inInput) return;
    if ((e.key === "ArrowLeft" || e.key === "PageUp") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      jumpPage(-1);
    } else if ((e.key === "ArrowRight" || e.key === "PageDown") && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      jumpPage(1);
    } else if ((e.key === "+" || e.key === "=") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setZoom(pdfSession.zoom + 0.25);
    } else if (e.key === "-" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setZoom(pdfSession.zoom - 0.25);
    } else if (e.key === "0" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      setZoom(1.0);
    } else if (e.key.toLowerCase() === "f" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      toggleFullscreen();
    } else if (e.key.toLowerCase() === "t" && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      toggleThumbs();
    }
  });
}

export async function openPdfReader(item, batchId, viewHref, dlHref, trigger) {
  wirePdfModalControls();
  if (pdfSession) closePdfReader("retry");

  const modal = $("pdf-modal");
  const titleEl = $("pdf-title");
  const zoomInd = $("pdf-zoom-ind");
  const extLink = $("pdf-ext-link");
  const dlLink = $("pdf-dl-link");
  const statusEl = $("pdf-status");
  const statusText = $("pdf-status-text");
  const progressBar = $("pdf-progress-bar");
  const progressTrack = progressBar?.parentElement;
  const retryButton = $("pdf-load-retry");
  const findCount = $("pdf-find-count");
  const stageEl = $("pdf-stage");
  const pagesEl = $("pdf-pages");

  if (!modal || !pagesEl || !stageEl) {
    window.open(viewHref, "_blank", "noopener,noreferrer");
    return;
  }

  titleEl.textContent = formatDisplayFilename(item.name);
  setPdfPageDisplay(1, 0);
  if (zoomInd) zoomInd.textContent = "100%";
  extLink.href = viewHref;
  dlLink.href = dlHref;
  dlLink.setAttribute("download", item.name);
  if (statusText) statusText.textContent = "正在连接并准备首屏渲染…";
  if (progressBar) {
    progressBar.style.width = "18%";
    progressBar.classList.add("is-indeterminate");
  }
  if (statusEl) statusEl.hidden = false;
  if (progressTrack) progressTrack.hidden = false;
  if (retryButton) {
    retryButton.hidden = true;
    retryButton.onclick = () => openPdfReader(item, batchId, viewHref, dlHref, trigger);
  }
  pagesEl.replaceChildren();
  stageEl.scrollTop = 0;

  modal.hidden = false;
  const shell = document.querySelector(".viewport-shell");
  if (shell) shell.inert = true;
  document.body.style.overflow = "hidden";
  $("pdf-close").focus();

  const EVICT_RADIUS = 5;
  const sess = {
    batchId,
    filename: item.name,
    openPerf: performance.now(),
    pageEnterPerf: performance.now(),
    totalPages: 0,
    activePage: 1,
    maxPage: 1,
    pagesViewed: new Set([1]),
    pageDwellMs: {},
    milestonesSent: new Set(),
    zoom: 1.0,
    slots: [],
    renderedZoom: new Map(),
    renderTasks: new Map(),
    pageSizes: new Map(),
    textCache: new Map(),
    findQuery: "",
    findHits: [],
    findIdx: -1,
    findToken: 0,
    focusToken: 0,
    loadingTask: null,
    pdfDoc: null,
    renderObs: null,
    viewObs: null,
    resizeObs: null,
    thumbObs: null,
    thumbTasks: new Map(),
    thumbItems: [],
    thumbsBuilt: false,
    resizeTimer: null,
    flushedClose: false,
    trigger,
    rerenderVisible: () => {},
    ensurePageRendered: async () => {},
    evictDistantPages: () => {},
    syncActiveThumb: () => {},
    toggleThumbsPanel: () => {},
    runSearch: async () => {},
    stepSearch: () => {},
    clearSearch: () => {},
  };
  pdfSession = sess;

  try {
    const pdfjs = await getPdfJsLib();
    if (pdfSession !== sess) return;

    const loadStartPerf = performance.now();
    const loadingTask = pdfjs.getDocument({
      url: viewHref,
      withCredentials: true,
      rangeChunkSize: 524288,
      disableRange: false,
      disableStream: false,
      disableAutoFetch: true,
      cMapUrl: "/u/pdfjs/cmaps/",
      cMapPacked: true,
      standardFontDataUrl: "/u/pdfjs/standard_fonts/",
      wasmUrl: "/u/pdfjs/wasm/",
    });
    sess.loadingTask = loadingTask;

    loadingTask.onProgress = ({ loaded, total }) => {
      if (pdfSession !== sess || !statusEl || statusEl.hidden) return;
      const elapsedS = Math.max(0.15, (performance.now() - loadStartPerf) / 1000);
      const speedStr = `${fmt(Math.round(loaded / elapsedS))}/s`;
      const effectiveTotal = total || item.bytes || 0;
      if (effectiveTotal > 0) {
        const pct = Math.min(99, Math.max(4, Math.round((loaded / effectiveTotal) * 100)));
        if (progressBar) {
          progressBar.classList.remove("is-indeterminate");
          progressBar.style.width = `${pct}%`;
        }
        if (statusText) {
          statusText.textContent = `正在加载文档… ${pct}% · ${fmt(loaded)} / ${fmt(effectiveTotal)} (${speedStr})`;
        }
      } else if (loaded > 0 && statusText) {
        statusText.textContent = `正在加载文档… 已接收 ${fmt(loaded)} (${speedStr})`;
      }
    };

    const pdfDoc = await loadingTask.promise;
    if (pdfSession !== sess) {
      pdfDoc.destroy();
      return;
    }

    sess.pdfDoc = pdfDoc;
    sess.totalPages = pdfDoc.numPages;
    setPdfPageDisplay(1, pdfDoc.numPages);
    const btnThumbs = $("pdf-thumbs-toggle");
    const sepThumbs = $("pdf-thumbs-sep");
    const mThumbs = $("pdf-mobile-thumbs");
    if (btnThumbs) btnThumbs.hidden = pdfDoc.numPages <= 1;
    if (sepThumbs) sepThumbs.hidden = pdfDoc.numPages <= 1;
    if (mThumbs) mThumbs.hidden = pdfDoc.numPages <= 1;
    if (progressBar) {
      progressBar.classList.remove("is-indeterminate");
      progressBar.style.width = "100%";
    }
    if (statusEl) statusEl.hidden = true;

    emitTrack("pdf_view_open", {
      batch_id: batchId,
      filename: item.name,
      total_pages: pdfDoc.numPages,
      load_ms: Math.round(performance.now() - loadStartPerf),
    });
    checkPdfMilestones();

    const firstPage = await pdfDoc.getPage(1);
    if (pdfSession !== sess) return;
    const baseVp = firstPage.getViewport({ scale: 1 });
    sess.pageSizes.set(1, { width: baseVp.width, height: baseVp.height });
    const isLandscape = baseVp.width > baseVp.height * 1.1;
    if (isLandscape && modal) {
      modal.classList.add("is-fullscreen");
      const btnFs = $("pdf-fullscreen");
      if (btnFs) {
        btnFs.classList.add("is-active");
        btnFs.setAttribute("aria-pressed", "true");
      }
    }
    const computeBaseFitScale = () => {
      const stageW = stageEl.clientWidth || 320;
      const isFs = !!modal?.classList.contains("is-fullscreen");
      const maxTargetW = isLandscape ? 2400 : (isFs ? 1400 : 1120);
      return Math.max(280, Math.min(maxTargetW, stageW - 28)) / baseVp.width;
    };
    let baseFitScale = computeBaseFitScale();
    sess.refitScale = () => {
      const nextScale = computeBaseFitScale();
      if (Math.abs(nextScale - baseFitScale) > 0.005) {
        baseFitScale = nextScale;
        sess.rerenderVisible();
      }
    };

    const sizeSlot = (pageNum, zoom) => {
      const slot = sess.slots[pageNum - 1];
      if (!slot) return;
      const sz = sess.pageSizes.get(pageNum) || { width: baseVp.width, height: baseVp.height };
      const cssScale = baseFitScale * zoom;
      slot.style.width = `${Math.round(sz.width * cssScale)}px`;
      slot.style.minHeight = `${Math.round(sz.height * cssScale)}px`;
    };

    const getCachedTextContent = async (pageNum, pageObj = null) => {
      if (sess.textCache.has(pageNum)) return sess.textCache.get(pageNum);
      const pg = pageObj || (await sess.pdfDoc.getPage(pageNum));
      const tc = await pg.getTextContent();
      sess.textCache.set(pageNum, tc);
      return tc;
    };

    const clearSlotCanvas = (pageNum) => {
      const slot = sess.slots[pageNum - 1];
      if (slot) {
        const canvas = slot.querySelector("canvas");
        if (canvas) {
          canvas.width = 0;
          canvas.height = 0;
          canvas.remove();
        }
        const tl = slot.querySelector(".textLayer");
        if (tl) tl.remove();
      }
      sess.renderedZoom.delete(pageNum);
    };

    const evictDistantPages = (centerPage) => {
      const center = centerPage || sess.activePage || 1;
      for (let p = 1; p <= sess.totalPages; p++) {
        if (Math.abs(p - center) <= EVICT_RADIUS) continue;
        if (!sess.renderedZoom.has(p) && !sess.renderTasks.has(p)) continue;
        const pending = sess.renderTasks.get(p);
        if (pending) {
          try { if (pending.renderTask) pending.renderTask.cancel(); } catch (_) {}
          try { if (pending.textLayerTask) pending.textLayerTask.cancel(); } catch (_) {}
          sess.renderTasks.delete(p);
        }
        clearSlotCanvas(p);
      }
    };
    sess.evictDistantPages = evictDistantPages;

    const showPageRenderError = (slot, pageNum) => {
      if (!slot) return;
      const prev = slot.querySelector(".pdf-page-err");
      if (prev) prev.remove();
      const wrap = document.createElement("div");
      wrap.className = "pdf-page-err";
      const msg = document.createElement("span");
      msg.textContent = `第 ${pageNum} 页加载失败`;
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "pdf-retry-btn";
      retry.textContent = "重新加载";
      retry.addEventListener("click", () => {
        wrap.remove();
        sess.renderedZoom.delete(pageNum);
        renderPageNum(pageNum);
      });
      wrap.append(msg, retry);
      slot.appendChild(wrap);
    };

    const renderPageNum = (pageNum) => {
      if (pdfSession !== sess || !sess.pdfDoc) return Promise.resolve();
      const targetZoom = sess.zoom;
      const targetKey = `${baseFitScale.toFixed(4)}:${targetZoom}`;
      if (sess.renderedZoom.get(pageNum) === targetKey) return Promise.resolve();

      const existing = sess.renderTasks.get(pageNum);
      if (existing) {
        if (existing.key === targetKey) return existing.promise;
        try { if (existing.renderTask) existing.renderTask.cancel(); } catch (_) {}
        try { if (existing.textLayerTask) existing.textLayerTask.cancel(); } catch (_) {}
      }

      const entry = { key: targetKey, zoom: targetZoom, renderTask: null, textLayerTask: null, promise: null };
      const prevPromise = existing ? existing.promise.catch(() => {}) : Promise.resolve();

      const run = (async () => {
        await prevPromise;
        if (pdfSession !== sess || !sess.pdfDoc || sess.renderTasks.get(pageNum) !== entry) return;
        const slot = sess.slots[pageNum - 1];
        if (!slot) return;
        const oldErr = slot.querySelector(".pdf-page-err");
        if (oldErr) oldErr.remove();

        let page = null;
        try {
          page = await sess.pdfDoc.getPage(pageNum);
          if (pdfSession !== sess || sess.renderTasks.get(pageNum) !== entry) return;

          const vp1 = page.getViewport({ scale: 1 });
          sess.pageSizes.set(pageNum, { width: vp1.width, height: vp1.height });

          const cssScale = baseFitScale * targetZoom;
          const vp = page.getViewport({ scale: cssScale });
          const dpr = Math.min(2, window.devicePixelRatio || 1);
          const renderVp = page.getViewport({ scale: cssScale * dpr });

          const cssW = Math.round(vp.width);
          const cssH = Math.round(vp.height);
          slot.style.width = `${cssW}px`;
          slot.style.minHeight = `${cssH}px`;
          slot.style.setProperty("--total-scale-factor", String(cssScale));

          let canvas = slot.querySelector("canvas");
          if (!canvas) {
            canvas = document.createElement("canvas");
            slot.insertBefore(canvas, slot.firstChild);
          }
          canvas.width = Math.round(renderVp.width);
          canvas.height = Math.round(renderVp.height);
          canvas.style.width = `${cssW}px`;
          canvas.style.height = `${cssH}px`;

          const ctx = canvas.getContext("2d", { alpha: false });
          const renderTask = page.render({ canvasContext: ctx, viewport: renderVp });
          entry.renderTask = renderTask;
          await renderTask.promise;
          if (pdfSession !== sess || sess.renderTasks.get(pageNum) !== entry) return;

          if (typeof pdfjs.TextLayer === "function") {
            try {
              const textContent = await getCachedTextContent(pageNum, page);
              if (pdfSession !== sess || sess.renderTasks.get(pageNum) !== entry) return;
              const prevTl = slot.querySelector(".textLayer");
              if (prevTl) prevTl.remove();
              const textDiv = document.createElement("div");
              textDiv.className = "textLayer";
              const tagEl = slot.querySelector(".pdf-page-tag");
              slot.insertBefore(textDiv, tagEl || null);
              const tl = new pdfjs.TextLayer({ textContentSource: textContent, container: textDiv, viewport: vp });
              entry.textLayerTask = tl;
              await tl.render();
              if (pdfSession !== sess || sess.renderTasks.get(pageNum) !== entry) return;
              if (sess.findQuery) {
                const curHit = sess.findIdx >= 0 ? sess.findHits[sess.findIdx] : null;
                applyTextLayerHighlights(slot, pageNum, sess.findQuery, curHit);
              }
            } catch (_) {}
          }

          sess.renderedZoom.set(pageNum, targetKey);
          evictDistantPages(sess.activePage);
        } catch (err) {
          const isCancelled = err && (err.name === "RenderingCancelledException" || err.name === "AbortException");
          if (!isCancelled && pdfSession === sess && sess.renderTasks.get(pageNum) === entry) {
            showPageRenderError(slot, pageNum);
          }
        } finally {
          if (page) {
            try { page.cleanup(); } catch (_) {}
          }
          if (sess.renderTasks.get(pageNum) === entry) sess.renderTasks.delete(pageNum);
        }
      })();

      entry.promise = run;
      sess.renderTasks.set(pageNum, entry);
      return run;
    };

    sess.ensurePageRendered = renderPageNum;

    const refreshAllVisibleHighlights = () => {
      const curHit = sess.findIdx >= 0 ? sess.findHits[sess.findIdx] : null;
      for (let i = 0; i < sess.slots.length; i++) {
        applyTextLayerHighlights(sess.slots[i], i + 1, sess.findQuery, curHit);
      }
    };

    const focusCurrentHit = async () => {
      if (!sess.findHits.length || sess.findIdx < 0) return;
      const myFocusToken = ++sess.focusToken;
      const hit = sess.findHits[sess.findIdx];
      if (findCount) {
        findCount.textContent = `${sess.findIdx + 1} / ${sess.findHits.length}`;
        findCount.classList.remove("is-empty");
      }
      const slot = sess.slots[hit.pageNum - 1];
      if (!slot) return;
      slot.scrollIntoView({ behavior: "auto", block: "center" });
      await renderPageNum(hit.pageNum);
      if (pdfSession !== sess || sess.focusToken !== myFocusToken) return;
      refreshAllVisibleHighlights();
      const mark = slot.querySelector(`mark.pdf-hit[data-hit-idx="${hit.matchIdxInPage}"]`);
      if (mark) mark.scrollIntoView({ behavior: "auto", block: "center" });
    };

    sess.clearSearch = () => {
      sess.findToken += 1;
      sess.focusToken += 1;
      sess.findQuery = "";
      sess.findHits = [];
      sess.findIdx = -1;
      if (findCount) {
        findCount.textContent = "";
        findCount.classList.remove("is-empty");
      }
      for (const slot of sess.slots) clearTextLayerHighlights(slot);
    };

    sess.stepSearch = (delta) => {
      if (!sess.findHits.length) return;
      sess.findIdx = (sess.findIdx + delta + sess.findHits.length) % sess.findHits.length;
      focusCurrentHit();
    };

    sess.runSearch = async (query) => {
      const myToken = ++sess.findToken;
      sess.findQuery = query;
      sess.findHits = [];
      sess.findIdx = -1;
      if (!query) {
        sess.clearSearch();
        return;
      }
      const re = new RegExp(escapeRegExp(query), "gi");
      const hits = [];
      for (let p = 1; p <= sess.totalPages; p++) {
        if (pdfSession !== sess || sess.findToken !== myToken) return;
        if (findCount && sess.totalPages > 5) {
          findCount.textContent = `检索 ${p}/${sess.totalPages}`;
          findCount.classList.remove("is-empty");
        }
        try {
          const tc = await getCachedTextContent(p);
          const fullText = buildPageSearchText(tc.items);
          if (fullText) {
            re.lastIndex = 0;
            let matchIdxInPage = 0;
            let m;
            while ((m = re.exec(fullText)) !== null) {
              if (m[0].length === 0) {
                re.lastIndex += 1;
                continue;
              }
              hits.push({ pageNum: p, matchIdxInPage });
              matchIdxInPage += 1;
            }
          }
        } catch (_) {}
      }
      if (pdfSession !== sess || sess.findToken !== myToken) return;
      sess.findHits = hits;
      emitTrack("pdf_search", { batch_id: batchId, filename: item.name, q: query.slice(0, 80), hits: hits.length });
      if (!hits.length) {
        refreshAllVisibleHighlights();
        if (findCount) {
          findCount.textContent = "无匹配";
          findCount.classList.add("is-empty");
        }
        return;
      }
      let startIdx = hits.findIndex((h) => h.pageNum >= sess.activePage);
      if (startIdx < 0) startIdx = 0;
      sess.findIdx = startIdx;
      await focusCurrentHit();
    };

    const frag = document.createDocumentFragment();
    const estW = Math.round(baseVp.width * baseFitScale);
    const estH = Math.round(baseVp.height * baseFitScale);
    for (let i = 1; i <= pdfDoc.numPages; i++) {
      const slot = document.createElement("div");
      slot.className = "pdf-page-slot";
      slot.dataset.page = String(i);
      slot.style.width = `${estW}px`;
      slot.style.minHeight = `${estH}px`;
      const tag = document.createElement("span");
      tag.className = "pdf-page-tag";
      tag.textContent = `${i} / ${pdfDoc.numPages}`;
      slot.appendChild(tag);
      sess.slots.push(slot);
      frag.appendChild(slot);
    }
    pagesEl.appendChild(frag);

    const thumbsPanel = $("pdf-thumbs-panel");
    const thumbsList = $("pdf-thumbs-list");
    const syncActiveThumb = (pageNum) => {
      if (!sess.thumbItems.length) return;
      for (let i = 0; i < sess.thumbItems.length; i++) {
        const active = i + 1 === pageNum;
        sess.thumbItems[i].classList.toggle("is-active", active);
        if (active && thumbsPanel && !thumbsPanel.hidden) {
          sess.thumbItems[i].scrollIntoView({ block: "nearest" });
        }
      }
    };
    sess.syncActiveThumb = syncActiveThumb;

    const renderThumbNum = async (pageNum) => {
      if (pdfSession !== sess || !sess.pdfDoc) return;
      const itemBtn = sess.thumbItems[pageNum - 1];
      if (!itemBtn || itemBtn.dataset.rendered === "1" || sess.thumbTasks.has(pageNum)) return;
      const frame = itemBtn.querySelector(".pdf-thumb-frame");
      if (!frame) return;
      let pg = null;
      try {
        pg = await sess.pdfDoc.getPage(pageNum);
        if (pdfSession !== sess) return;
        const vp1 = pg.getViewport({ scale: 1 });
        const targetW = 128;
        const cssScale = targetW / vp1.width;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        const vp = pg.getViewport({ scale: cssScale * dpr });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(vp.width);
        canvas.height = Math.round(vp.height);
        const ctx = canvas.getContext("2d", { alpha: false });
        const task = pg.render({ canvasContext: ctx, viewport: vp });
        sess.thumbTasks.set(pageNum, task);
        await task.promise;
        if (pdfSession !== sess) return;
        frame.replaceChildren(canvas);
        itemBtn.dataset.rendered = "1";
      } catch (_) {
      } finally {
        sess.thumbTasks.delete(pageNum);
        if (pg) {
          try { pg.cleanup(); } catch (_) {}
        }
      }
    };

    const ensureThumbsBuilt = () => {
      if (sess.thumbsBuilt || !thumbsPanel || !thumbsList || sess.totalPages <= 1) return;
      sess.thumbsBuilt = true;
      const aspect = baseVp.height / baseVp.width;
      const estThumbH = Math.max(64, Math.min(190, Math.round(128 * aspect)));
      const tFrag = document.createDocumentFragment();
      for (let i = 1; i <= sess.totalPages; i++) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = i === sess.activePage ? "pdf-thumb-item is-active" : "pdf-thumb-item";
        btn.dataset.page = String(i);
        btn.setAttribute("aria-label", `跳转到第 ${i} 页`);
        const frame = document.createElement("div");
        frame.className = "pdf-thumb-frame";
        frame.style.minHeight = `${estThumbH}px`;
        const num = document.createElement("span");
        num.className = "pdf-thumb-num";
        num.textContent = String(i);
        btn.append(frame, num);
        btn.addEventListener("click", () => {
          const slot = sess.slots[i - 1];
          if (slot) {
            slot.scrollIntoView({ behavior: "smooth", block: "start" });
            if (i !== sess.activePage) {
              commitCurrentPdfPageDwell();
              sess.activePage = i;
              sess.pagesViewed.add(i);
              if (i > sess.maxPage) sess.maxPage = i;
              setPdfPageDisplay(i, sess.totalPages);
              checkPdfMilestones();
              evictDistantPages(i);
            }
            renderPageNum(i);
            syncActiveThumb(i);
            if (isMobileViewport() && typeof sess.toggleThumbsPanel === "function" && !thumbsPanel.hidden) {
              sess.toggleThumbsPanel();
            }
          }
        });
        sess.thumbItems.push(btn);
        tFrag.appendChild(btn);
      }
      thumbsList.replaceChildren(tFrag);
      sess.thumbObs = new IntersectionObserver(
        (entries) => {
          for (const en of entries) {
            if (en.isIntersecting) {
              renderThumbNum(Number(en.target.dataset.page));
            }
          }
        },
        { root: thumbsPanel, rootMargin: "240px 0px" }
      );
      for (const itemBtn of sess.thumbItems) sess.thumbObs.observe(itemBtn);
    };

    sess.toggleThumbsPanel = () => {
      if (!thumbsPanel) return;
      const opening = thumbsPanel.hidden;
      thumbsPanel.hidden = !opening;
      if (btnThumbs) {
        btnThumbs.classList.toggle("is-active", opening);
        btnThumbs.setAttribute("aria-pressed", opening ? "true" : "false");
      }
      if (mThumbs) {
        mThumbs.classList.toggle("is-active", opening);
        mThumbs.setAttribute("aria-pressed", opening ? "true" : "false");
      }
      if (opening) {
        ensureThumbsBuilt();
        syncActiveThumb(sess.activePage);
      }
      if (typeof sess.refitScale === "function") {
        requestAnimationFrame(() => sess.refitScale());
      }
    };

    const visibleSet = new Set([1]);
    sess.rerenderVisible = () => {
      for (let i = 1; i <= sess.totalPages; i++) {
        sizeSlot(i, sess.zoom);
        if (!visibleSet.has(i) && i !== sess.activePage) {
          const pending = sess.renderTasks.get(i);
          if (pending) {
            try { if (pending.renderTask) pending.renderTask.cancel(); } catch (_) {}
            try { if (pending.textLayerTask) pending.textLayerTask.cancel(); } catch (_) {}
            sess.renderTasks.delete(i);
          }
          clearSlotCanvas(i);
        }
      }
      sess.renderedZoom.clear();
      for (const p of visibleSet) renderPageNum(p);
      if (sess.activePage && !visibleSet.has(sess.activePage)) renderPageNum(sess.activePage);
    };

    if (typeof ResizeObserver === "function") {
      let lastStageW = stageEl.clientWidth;
      sess.resizeObs = new ResizeObserver(() => {
        if (pdfSession !== sess) return;
        const curW = stageEl.clientWidth;
        if (!curW || Math.abs(curW - lastStageW) < 8) return;
        if (sess.resizeTimer) clearTimeout(sess.resizeTimer);
        sess.resizeTimer = setTimeout(() => {
          sess.resizeTimer = null;
          if (pdfSession !== sess) return;
          const w = stageEl.clientWidth;
          if (!w || Math.abs(w - lastStageW) < 8) return;
          lastStageW = w;
          const nextScale = computeBaseFitScale();
          if (Math.abs(nextScale - baseFitScale) > 0.005) {
            baseFitScale = nextScale;
            sess.rerenderVisible();
          }
        }, 180);
      });
      sess.resizeObs.observe(stageEl);
    }

    sess.renderObs = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          const p = Number(en.target.dataset.page);
          if (en.isIntersecting) {
            visibleSet.add(p);
            renderPageNum(p);
            if (p + 1 <= sess.totalPages) renderPageNum(p + 1);
          } else {
            visibleSet.delete(p);
          }
        }
      },
      { root: stageEl, rootMargin: "420px 0px" }
    );

    const ratios = new Map();
    sess.viewObs = new IntersectionObserver(
      (entries) => {
        for (const en of entries) {
          const p = Number(en.target.dataset.page);
          ratios.set(p, en.isIntersecting ? en.intersectionRatio : 0);
        }
        let bestPage = sess.activePage;
        let bestRatio = 0;
        for (const [p, r] of ratios.entries()) {
          if (r > bestRatio) {
            bestRatio = r;
            bestPage = p;
          }
        }
        if (bestRatio > 0 && bestPage !== sess.activePage) {
          commitCurrentPdfPageDwell();
          sess.activePage = bestPage;
          sess.pagesViewed.add(bestPage);
          if (bestPage > sess.maxPage) sess.maxPage = bestPage;
          setPdfPageDisplay(bestPage, sess.totalPages);
          syncActiveThumb(bestPage);
          checkPdfMilestones();
          evictDistantPages(bestPage);
        }
      },
      { root: stageEl, threshold: [0, 0.25, 0.5, 0.75] }
    );

    for (const slot of sess.slots) {
      sess.renderObs.observe(slot);
      sess.viewObs.observe(slot);
    }
    renderPageNum(1);
    if (pdfDoc.numPages >= 2) renderPageNum(2);
  } catch (err) {
    if (pdfSession !== sess) return;
    const httpStatus = err && (err.status || (err.cause && err.cause.status));
    if (httpStatus === 401 || httpStatus === 403) {
      closePdfReader("auth_expired");
      if (typeof appState.onSessionExpired === "function") {
        appState.onSessionExpired("口令会话已过期，请重新输入口令");
      }
      return;
    }
    if (statusText) statusText.textContent = "文档预览加载失败。你可以重试、在新标签打开或下载。";
    if (progressBar) progressBar.classList.remove("is-indeterminate");
    if (progressTrack) progressTrack.hidden = true;
    if (retryButton) retryButton.hidden = false;
    if (statusEl) statusEl.hidden = false;
    emitTrack("pdf_reader_fallback", { filename: item.name, error: String(err?.message || err) });
  }
}
