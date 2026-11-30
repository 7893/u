import { $, appendBreakableFilename, encodePathSegments, fmt, makeInlineSvg } from "../lib/format.mjs";
import { appState, spaceQuerySuffix } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { detectViewerKind, openPreview } from "../viewers/index.mjs";

const badgeNodes = new Map();
const batchSumNodes = new Map();
let deliveryWired = false;
let lastRenderedCount = 0;
let searchTrackTimer = null;
let lastTrackedQuery = "";

export function clearDeliveryNodeCaches() {
  badgeNodes.clear();
  batchSumNodes.clear();
}

export function updateBadgeDisplay(el, count, animate = false) {
  if (!el) return;
  el.textContent = `已下载 ${count} 次`;
  el.classList.toggle("has-hits", count > 0);
  if (animate) {
    el.classList.remove("is-bump");
    void el.offsetWidth;
    el.classList.add("is-bump");
  }
}

export function applyDownloadedCountDiffs(previousCounts, nextCounts) {
  let anyChanged = false;
  for (const path of badgeNodes.keys()) {
    const prevVal = Number(previousCounts[path] || 0);
    const nextVal = Number(nextCounts[path] || 0);
    if (nextVal !== prevVal) {
      anyChanged = true;
      updateBadgeDisplay(badgeNodes.get(path), nextVal, nextVal > prevVal);
    }
  }
  if (anyChanged) {
    for (const entry of batchSumNodes.values()) {
      const total = entry.paths.reduce((acc, p) => acc + Number(nextCounts[p] || 0), 0);
      entry.el.textContent = `共下载 ${total} 次`;
      entry.el.classList.toggle("has-hits", total > 0);
      entry.el.classList.remove("is-bump");
      void entry.el.offsetWidth;
      entry.el.classList.add("is-bump");
    }
  }
}

function buildDeliveryRow(item, batchId, onRefreshStats) {
  const row = document.createElement("div");
  row.className = "delivery-row";

  const ext = (item.ext || "PDF").toUpperCase();
  const icon = document.createElement("div");
  icon.className = ext === "ZIP" ? "att-icon att-icon-ref" : "att-icon";
  icon.setAttribute("aria-hidden", "true");
  const extEl = document.createElement("span");
  extEl.className = "att-ext";
  extEl.textContent = ext.slice(0, 4);
  icon.appendChild(extEl);

  const body = document.createElement("div");
  body.className = "att-body";

  const nameEl = document.createElement("span");
  nameEl.className = "att-name";
  appendBreakableFilename(nameEl, item.name);
  body.appendChild(nameEl);

  const metaParts = [];
  if (item.lang) metaParts.push(item.lang);
  if (item.desc) metaParts.push(item.desc);
  if (typeof item.pages === "number" && item.pages > 0) metaParts.push(`${item.pages} 页`);
  if (typeof item.bytes === "number" && item.bytes > 0) metaParts.push(fmt(item.bytes));

  const metaEl = document.createElement("span");
  metaEl.className = "att-meta";
  metaEl.textContent = metaParts.join(" · ");

  const cnt = Number(appState.downloadCounts[item.path] || 0);
  const countEl = document.createElement("span");
  countEl.className = cnt > 0 ? "att-count has-hits" : "att-count";
  countEl.textContent = `已下载 ${cnt} 次`;
  badgeNodes.set(item.path, countEl);
  metaEl.appendChild(countEl);
  body.appendChild(metaEl);

  const actions = document.createElement("div");
  actions.className = "delivery-actions";

  const encoded = encodePathSegments(item.path);
  const q = spaceQuerySuffix();
  const dlHref = `/u/files/${encoded}${q}`;
  const viewHref = `/u/view/${encoded}${q}`;

  if (item.preview || detectViewerKind(item.name, item.ext)) {
    const pv = document.createElement("a");
    pv.className = "att-btn att-btn-preview";
    pv.href = viewHref;
    pv.target = "_blank";
    pv.rel = "noopener noreferrer";
    pv.setAttribute("aria-label", `预览 ${item.name}`);
    pv.appendChild(
      makeInlineSvg([
        { d: "M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z" },
        { tag: "circle", cx: "8", cy: "8", r: "1.9" },
      ])
    );
    const pvTxt = document.createElement("span");
    pvTxt.textContent = "预览";
    pv.appendChild(pvTxt);
    pv.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) {
        emitTrack("file_preview", { batch_id: batchId, filename: item.name, href: viewHref, mode: "native_tab" });
        return;
      }
      e.preventDefault();
      emitTrack("file_preview", { batch_id: batchId, filename: item.name, href: viewHref, mode: "in_page_reader" });
      openPreview(item, { batchId, viewHref, dlHref, trigger: pv, onStatsRefresh: onRefreshStats });
    });
    actions.appendChild(pv);
  }

  const dl = document.createElement("a");
  dl.className = "att-btn att-btn-dl";
  dl.href = dlHref;
  dl.setAttribute("download", item.name);
  dl.setAttribute("aria-label", `下载 ${item.name}`);
  dl.append(makeInlineSvg([{ d: "M8 2.5v8M4.8 7.5l3.2 3.3 3.2-3.3M3 13.5h10" }]));
  const dlText = document.createElement("span");
  dlText.textContent = "下载";
  dl.append(dlText);
  dl.addEventListener("click", () => {
    if (typeof onRefreshStats === "function") setTimeout(onRefreshStats, 1200);
    emitTrack("file_download", { batch_id: batchId, filename: item.name, href: dlHref });
  });
  actions.appendChild(dl);

  row.append(icon, body, actions);
  return row;
}

function updateTabCounts() {
  const toolbarEl = $("tray-toolbar");
  const tabsEl = $("delivery-tabs");
  if (!tabsEl || !appState.manifestData) return;
  const batches = appState.manifestData.batches || [];
  const latestCount = batches.filter((b) => b.status === "latest").length;
  const archiveCount = batches.filter((b) => b.status !== "latest").length;
  const refCount = (appState.manifestData.references || []).length;

  const hasAnyItems = latestCount + archiveCount + refCount > 0;
  if (toolbarEl) toolbarEl.hidden = !hasAnyItems;

  const activeCategoryMap = {
    latest: latestCount > 0,
    archive: archiveCount > 0,
    reference: refCount > 0,
  };
  if (appState.activeTab !== "all" && !activeCategoryMap[appState.activeTab]) {
    appState.activeTab = "all";
  }

  const activeCategoryCount = Object.values(activeCategoryMap).filter(Boolean).length;
  tabsEl.hidden = activeCategoryCount <= 1;

  tabsEl.querySelectorAll(".tray-tab").forEach((btn) => {
    const tab = btn.dataset.tab;
    if (tab !== "all") btn.hidden = !activeCategoryMap[tab];
    btn.classList.toggle("is-active", tab === appState.activeTab);
    btn.setAttribute("aria-pressed", String(tab === appState.activeTab));
    if (tab === "all") btn.textContent = "全部";
    else if (tab === "latest") btn.textContent = latestCount > 1 ? `最新共享 (${latestCount})` : "最新共享";
    else if (tab === "archive") btn.textContent = archiveCount ? `往期内容 (${archiveCount})` : "往期内容";
    else if (tab === "reference") btn.textContent = refCount ? `常用资料 (${refCount})` : "常用资料";
  });
}

function matchesSearch(q, ...fields) {
  if (!q) return true;
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  return q.split(/\s+/).every((tok) => hay.includes(tok));
}

export function renderDeliveries({ onRefreshStats } = {}) {
  const root = $("delivery-root");
  if (!root) return;
  badgeNodes.clear();
  batchSumNodes.clear();
  updateTabCounts();

  if (!appState.manifestData) {
    const toolbarEl = $("tray-toolbar");
    if (toolbarEl) toolbarEl.hidden = true;
    root.replaceChildren();
    const p = document.createElement("p");
    p.className = "delivery-state";
    p.textContent = "正在加载共享内容…";
    root.appendChild(p);
    return;
  }

  const q = appState.searchQuery.trim().toLowerCase();
  const frag = document.createDocumentFragment();
  let renderedCount = 0;

  const showBatches = appState.activeTab === "all" || appState.activeTab === "latest" || appState.activeTab === "archive";
  const showRefs = appState.activeTab === "all" || appState.activeTab === "reference";

  if (showBatches) {
    const batches = (appState.manifestData.batches || []).filter((b) => {
      if (appState.activeTab === "latest") return b.status === "latest";
      if (appState.activeTab === "archive") return b.status !== "latest";
      return true;
    });

    for (const batch of batches) {
      const batchMatches = matchesSearch(q, batch.title, batch.date, batch.lang_badge, batch.summary, batch.id);
      const files = (batch.files || []).filter(
        (f) => batchMatches || matchesSearch(q, f.name, f.desc, f.lang, f.ext)
      );
      if (!files.length) continue;

      const isLatest = batch.status === "latest";
      const details = document.createElement("details");
      details.className = "batch-card";
      if (isLatest || !!q || appState.activeTab === "archive") details.open = true;

      const summary = document.createElement("summary");
      summary.className = "batch-head";
      summary.addEventListener("click", () => {
        emitTrack("batch_toggle", { batch_id: batch.id, title: batch.title, open: !details.open });
      });

      const headMain = document.createElement("div");
      headMain.className = "batch-head-main";
      const topLine = document.createElement("div");
      topLine.className = "batch-top-line";

      const statusPill = document.createElement("span");
      statusPill.className = `batch-pill ${isLatest ? "is-latest" : "is-archive"}`;
      statusPill.textContent = isLatest ? "最新" : "往期";
      topLine.appendChild(statusPill);

      if (batch.lang_badge) {
        const langPill = document.createElement("span");
        langPill.className = "batch-pill is-lang";
        langPill.textContent = batch.lang_badge;
        topLine.appendChild(langPill);
      }
      if (batch.date) {
        const dateEl = document.createElement("span");
        dateEl.className = "batch-date";
        dateEl.textContent = batch.date;
        topLine.appendChild(dateEl);
      }

      const allBatchPaths = (batch.files || []).map((f) => f.path);
      const batchTotalDl = allBatchPaths.reduce((acc, p) => acc + Number(appState.downloadCounts[p] || 0), 0);
      const sumPill = document.createElement("span");
      sumPill.className = batchTotalDl > 0 ? "batch-pill is-dl-sum has-hits" : "batch-pill is-dl-sum";
      sumPill.textContent = `共下载 ${batchTotalDl} 次`;
      batchSumNodes.set(batch.id, { el: sumPill, paths: allBatchPaths });
      topLine.appendChild(sumPill);

      const titleEl = document.createElement("span");
      titleEl.className = "batch-title";
      titleEl.textContent = batch.title;

      const sumEl = document.createElement("span");
      sumEl.className = "batch-summary";
      sumEl.textContent = batch.summary || `${files.length} 个文件`;

      headMain.append(topLine, titleEl, sumEl);

      const chev = makeInlineSvg([{ d: "m4 6 4 4 4-4" }], "0 0 16 16", 16, 2);
      chev.classList.add("batch-chev");
      summary.append(headMain, chev);
      details.appendChild(summary);

      const body = document.createElement("div");
      body.className = "batch-body";
      for (const f of files) {
        body.appendChild(buildDeliveryRow(f, batch.id, onRefreshStats));
      }
      details.appendChild(body);
      frag.appendChild(details);
      renderedCount += files.length;
    }
  }

  if (showRefs) {
    const refs = (appState.manifestData.references || []).filter((r) =>
      matchesSearch(q, r.name, r.desc, r.lang, r.ext, "常用资料", "参考资料")
    );
    if (refs.length) {
      const sec = document.createElement("div");
      sec.className = "ref-section";
      const div = document.createElement("div");
      div.className = "tray-divider";
      const label = document.createElement("span");
      label.textContent = "常用资料库";
      div.appendChild(label);
      sec.appendChild(div);
      for (const r of refs) {
        sec.appendChild(buildDeliveryRow(r, "reference", onRefreshStats));
        renderedCount += 1;
      }
      frag.appendChild(sec);
    }
  }

  root.replaceChildren();
  lastRenderedCount = renderedCount;
  if (renderedCount === 0) {
    const empty = document.createElement("p");
    empty.className = "delivery-state";
    empty.textContent = q
      ? `未找到匹配「${appState.searchQuery.trim()}」的文件`
      : "此空间暂无预设文件，可直接在上方上传共享";
    root.appendChild(empty);
  } else {
    root.appendChild(frag);
  }
}

export function wireDeliveryControls({ onRefreshStats } = {}) {
  if (deliveryWired) return;
  deliveryWired = true;

  const tabsEl = $("delivery-tabs");
  const searchEl = $("delivery-search");

  if (tabsEl) {
    tabsEl.addEventListener("click", (e) => {
      const btn = e.target.closest(".tray-tab");
      if (!btn || !btn.dataset.tab) return;
      const nextTab = btn.dataset.tab;
      if (nextTab !== appState.activeTab) {
        appState.activeTab = nextTab;
        renderDeliveries({ onRefreshStats });
        emitTrack("tab_switch", { tab: appState.activeTab, results: lastRenderedCount });
      }
    });
  }

  if (searchEl) {
    searchEl.addEventListener("input", () => {
      appState.searchQuery = searchEl.value || "";
      renderDeliveries({ onRefreshStats });
      if (searchTrackTimer) clearTimeout(searchTrackTimer);
      searchTrackTimer = setTimeout(() => {
        const trimmed = appState.searchQuery.trim().slice(0, 80);
        if (trimmed !== lastTrackedQuery) {
          lastTrackedQuery = trimmed;
          emitTrack("search_query", { q: trimmed, results: lastRenderedCount });
        }
      }, 700);
    });
  }
}
