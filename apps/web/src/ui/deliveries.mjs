import {
  $,
  appendBreakableFilename,
  classifyDeliveryIcon,
  encodePathSegments,
  fmt,
  formatDisplayFilename,
  getSingaporeYearMonth,
  groupByMonth,
  makeInlineSvg,
} from "../lib/format.mjs";
import { appState, selectionKey, spaceQuerySuffix } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { detectViewerKind, openPreview } from "../viewers/index.mjs";
import { openEmailComposer } from "./email_modal.mjs";
import { isMobileSelectMode, isMobileViewport, setMobileSelectMode } from "./mobile_mode.mjs";
import { openBottomSheet } from "./mobile_sheet.mjs";
import {
  clearInboxSelection,
  clearSelection,
  isItemSelected,
  onSelectionChange,
  setItemsSelected,
  toggleFileSelection,
} from "./selection_bar.mjs";

const badgeNodes = new Map();
const batchSumNodes = new Map();
const rowSelectionRefs = new Map();
const batchSelectBtnRefs = [];
let deliveryWired = false;
let selectionHooked = false;
let lastRenderedCount = 0;
let searchTrackTimer = null;
let lastTrackedQuery = "";

export function clearDeliveryNodeCaches() {
  badgeNodes.clear();
  batchSumNodes.clear();
  rowSelectionRefs.clear();
  batchSelectBtnRefs.length = 0;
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

function syncDeliverySelectionStates() {
  for (const ref of rowSelectionRefs.values()) {
    const checked = isItemSelected(ref.selItem);
    ref.checkbox.checked = checked;
    ref.row.classList.toggle("is-selected", checked);
  }
  for (const bRef of batchSelectBtnRefs) {
    const allPicked = bRef.selItems.length > 0 && bRef.selItems.every((it) => isItemSelected(it));
    bRef.btn.classList.toggle("is-all-picked", allPicked);
    bRef.btn.textContent = allPicked ? (bRef.unselectLabel || "取消本组") : (bRef.selectLabel || "全选本组");
  }
}

function toSelectionItem(item, batchMeta) {
  const encoded = encodePathSegments(item.path);
  const q = spaceQuerySuffix();
  return {
    kind: "delivery",
    path: item.path,
    name: item.name,
    bytes: Number(item.bytes || 0),
    dlHref: `/u/files/${encoded}${q}`,
    batchTitle: batchMeta?.title || "",
  };
}

function buildDeliveryRow(item, batchId, batchMeta, onRefreshStats) {
  const selItem = toSelectionItem(item, batchMeta);
  const row = document.createElement("div");
  const selected = isItemSelected(selItem);
  row.className = selected ? "delivery-row is-selected" : "delivery-row";

  const check = document.createElement("input");
  check.type = "checkbox";
  check.className = "att-check";
  check.checked = selected;
  check.setAttribute("aria-label", `选择 ${item.name} 用于发送邮件`);
  check.addEventListener("change", () => toggleFileSelection(selItem));
  rowSelectionRefs.set(selectionKey(selItem), { row, checkbox: check, selItem });

  const ext = (item.ext || "PDF").toUpperCase();
  const icon = document.createElement("div");
  icon.className = `att-icon ${classifyDeliveryIcon(ext, item.name)}`;
  icon.setAttribute("aria-hidden", "true");
  const extEl = document.createElement("span");
  extEl.className = "att-ext";
  extEl.textContent = ext.slice(0, 4);
  icon.appendChild(extEl);

  const encoded = encodePathSegments(item.path);
  const q = spaceQuerySuffix();
  const dlHref = `/u/files/${encoded}${q}`;
  const viewHref = `/u/view/${encoded}${q}`;
  const canPreview = !!(item.preview || detectViewerKind(item.name, item.ext));
  const displayName = formatDisplayFilename(item.name);

  const body = document.createElement("div");
  body.className = "att-body";

  let nameEl;
  if (canPreview) {
    nameEl = document.createElement("a");
    nameEl.className = "att-name is-previewable";
    nameEl.href = viewHref;
    nameEl.target = "_blank";
    nameEl.rel = "noopener noreferrer";
    nameEl.title = `点击预览 ${displayName}`;
    nameEl.addEventListener("click", (e) => {
      if (isMobileViewport() && isMobileSelectMode()) {
        e.preventDefault();
        toggleFileSelection(selItem);
        return;
      }
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) {
        emitTrack("file_preview", { batch_id: batchId, filename: item.name, href: viewHref, mode: "native_tab" });
        return;
      }
      e.preventDefault();
      emitTrack("file_preview", { batch_id: batchId, filename: item.name, href: viewHref, mode: "in_page_reader" });
      openPreview(item, { batchId, viewHref, dlHref, trigger: nameEl, onStatsRefresh: onRefreshStats });
    });
  } else {
    nameEl = document.createElement("span");
    nameEl.className = "att-name";
    nameEl.title = displayName;
  }
  appendBreakableFilename(nameEl, displayName);
  body.appendChild(nameEl);

  const metaParts = [];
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

  if (canPreview) {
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

  const mailBtn = document.createElement("button");
  mailBtn.type = "button";
  mailBtn.className = "att-btn att-btn-email is-icon-only";
  mailBtn.title = "用邮件发送";
  mailBtn.setAttribute("aria-label", `用邮件发送 ${item.name}`);
  mailBtn.append(
    makeInlineSvg([
      { tag: "rect", x: "1.8", y: "3.2", width: "12.4", height: "9.6", rx: "1.6" },
      { d: "m2.5 4.2 5.5 4.1 5.5-4.1" },
    ])
  );
  const mailTxt = document.createElement("span");
  mailTxt.className = "att-btn-mobile-label";
  mailTxt.textContent = "邮件";
  mailBtn.append(mailTxt);
  mailBtn.addEventListener("click", () => {
    openEmailComposer([selItem]);
  });
  actions.appendChild(mailBtn);

  const openFileSheet = (triggerEl) => {
    const picked = isItemSelected(selItem);
    const items = [];
    if (canPreview) {
      items.push({
        label: "在线预览",
        icon: "preview",
        tone: "primary",
        onSelect: () => {
          emitTrack("file_preview", { batch_id: batchId, filename: item.name, href: viewHref, mode: "in_page_reader" });
          openPreview(item, { batchId, viewHref, dlHref, trigger: triggerEl, onStatsRefresh: onRefreshStats });
        },
      });
    }
    items.push({
      label: "下载原文件",
      detail: item.bytes ? fmt(item.bytes) : "",
      icon: "download",
      tone: canPreview ? "default" : "primary",
      href: dlHref,
      download: item.name,
      onSelect: () => {
        if (typeof onRefreshStats === "function") setTimeout(onRefreshStats, 1200);
        emitTrack("file_download", { batch_id: batchId, filename: item.name, href: dlHref });
      },
    });
    items.push({
      label: "用邮件发送",
      icon: "email",
      onSelect: () => openEmailComposer([selItem]),
    });
    items.push({
      label: picked ? "取消选择" : "选择 / 批量操作",
      icon: picked ? "unselect" : "select",
      onSelect: () => {
        if (!picked) setMobileSelectMode(true);
        toggleFileSelection(selItem);
      },
    });
    if (canPreview) {
      items.push({
        label: "在新标签打开",
        icon: "external",
        href: viewHref,
        target: "_blank",
        rel: "noopener noreferrer",
        onSelect: () => {
          emitTrack("file_preview", { batch_id: batchId, filename: item.name, href: viewHref, mode: "native_tab" });
        },
      });
    }
    openBottomSheet({
      title: displayName,
      subtitle: metaParts.join(" · "),
      items,
    });
  };

  const moreBtn = document.createElement("button");
  moreBtn.type = "button";
  moreBtn.className = "att-btn-more";
  moreBtn.title = "更多操作";
  moreBtn.setAttribute("aria-label", `${item.name} 更多操作`);
  moreBtn.setAttribute("aria-haspopup", "dialog");
  const dotsSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  dotsSvg.setAttribute("viewBox", "0 0 16 16");
  dotsSvg.setAttribute("width", "17");
  dotsSvg.setAttribute("height", "17");
  dotsSvg.setAttribute("fill", "currentColor");
  dotsSvg.setAttribute("aria-hidden", "true");
  for (const cx of ["3.2", "8", "12.8"]) {
    const c = document.createElementNS("http://www.w3.org/2000/svg", "circle");
    c.setAttribute("cx", cx);
    c.setAttribute("cy", "8");
    c.setAttribute("r", "1.35");
    dotsSvg.appendChild(c);
  }
  moreBtn.appendChild(dotsSvg);
  moreBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openFileSheet(moreBtn);
  });
  actions.appendChild(moreBtn);

  row.addEventListener("click", (e) => {
    if (!isMobileViewport()) return;
    if (e.target.closest("a, button, input")) return;
    if (isMobileSelectMode()) {
      toggleFileSelection(selItem);
      return;
    }
    if (canPreview) {
      emitTrack("file_preview", { batch_id: batchId, filename: item.name, href: viewHref, mode: "in_page_reader" });
      openPreview(item, { batchId, viewHref, dlHref, trigger: row, onStatsRefresh: onRefreshStats });
    } else {
      openFileSheet(moreBtn);
    }
  });

  row.append(check, icon, body, actions);
  return row;
}

function buildBatchCard(batch, filteredFiles, q, onRefreshStats, { forceOpen = false } = {}) {
  const details = document.createElement("details");
  const isLatest = batch.status === "latest";
  details.className = isLatest ? "batch-card is-latest" : "batch-card";
  if (forceOpen || !!q) details.open = true;

  const summary = document.createElement("summary");
  summary.className = "batch-head";
  summary.addEventListener("click", () => {
    emitTrack("batch_toggle", { batch_id: batch.id, title: batch.title, open: !details.open });
  });

  const headMain = document.createElement("div");
  headMain.className = "batch-head-main";
  const topLine = document.createElement("div");
  topLine.className = "batch-top-line";

  if (isLatest) {
    const latestPill = document.createElement("span");
    latestPill.className = "batch-pill is-latest";
    latestPill.textContent = "最新";
    topLine.appendChild(latestPill);
  }

  if (batch.date) {
    const dateEl = document.createElement("span");
    dateEl.className = "batch-date";
    dateEl.textContent = batch.date;
    topLine.appendChild(dateEl);
  }

  if (batch.lang_badge) {
    const locPill = document.createElement("span");
    locPill.className = "batch-pill is-locale";
    locPill.textContent = batch.lang_badge;
    topLine.appendChild(locPill);
  }

  const allBatchPaths = (batch.files || []).map((f) => f.path);
  const batchTotalDl = allBatchPaths.reduce((acc, p) => acc + Number(appState.downloadCounts[p] || 0), 0);
  const sumPill = document.createElement("span");
  sumPill.className = batchTotalDl > 0 ? "batch-pill is-dl-sum has-hits" : "batch-pill is-dl-sum";
  sumPill.textContent = `共下载 ${batchTotalDl} 次`;
  batchSumNodes.set(batch.id, { el: sumPill, paths: allBatchPaths });
  topLine.appendChild(sumPill);

  // Place "全选本组" on the left meta line away from the right collapse chevron to prevent mobile mis-taps.
  const selItems = filteredFiles.map((f) => toSelectionItem(f, batch));
  const selectAllBtn = document.createElement("button");
  selectAllBtn.type = "button";
  selectAllBtn.className = "batch-select-btn";
  const allPicked = selItems.length > 0 && selItems.every((it) => isItemSelected(it));
  selectAllBtn.classList.toggle("is-all-picked", allPicked);
  selectAllBtn.textContent = allPicked ? "取消本组" : "全选本组";
  selectAllBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const currentlyAll = selItems.every((it) => isItemSelected(it));
    setItemsSelected(selItems, !currentlyAll);
  });
  batchSelectBtnRefs.push({ btn: selectAllBtn, selItems });
  topLine.appendChild(selectAllBtn);

  const titleEl = document.createElement("span");
  titleEl.className = "batch-title";
  titleEl.textContent = batch.title;

  const summaryText = batch.summary || `${filteredFiles.length} 个文件`;
  const sumEl = document.createElement("span");
  sumEl.className = "batch-summary";
  sumEl.title = summaryText;
  sumEl.textContent = summaryText;

  headMain.append(topLine, titleEl, sumEl);

  const headTools = document.createElement("div");
  headTools.className = "batch-head-tools";

  const chev = makeInlineSvg([{ d: "m4 6 4 4 4-4" }], "0 0 16 16", 16, 2);
  chev.classList.add("batch-chev");
  headTools.append(chev);

  summary.append(headMain, headTools);
  details.appendChild(summary);

  const body = document.createElement("div");
  body.className = "batch-body";
  for (const f of filteredFiles) {
    body.appendChild(buildDeliveryRow(f, batch.id, batch, onRefreshStats));
  }
  details.appendChild(body);
  return details;
}

function inferDateValue(item, fallbackDate = "") {
  if (item?.date && String(item.date).trim()) return String(item.date).trim();
  const hay = `${item?.path || ""} ${item?.name || ""}`;
  const m = hay.match(/(?:^|[/_\-\s])(20\d{2})[-_]?([01]\d)[-_]?([0-3]\d)(?:$|[/_\-\s.])/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return String(fallbackDate || "").trim();
}

function getNormalizedBatches(manifestData) {
  if (!manifestData) return [];
  const batches = Array.isArray(manifestData.batches) ? manifestData.batches : [];
  const refs = Array.isArray(manifestData.references) ? manifestData.references : [];
  if (!refs.length) return batches;

  const fallbackDate = manifestData.updated_at || "";
  const refBatches = refs.map((r, idx) => ({
    id: `ref:${r.path || r.name || idx}`,
    date: inferDateValue(r, fallbackDate),
    title: r.title || r.name || "共享文件",
    summary: r.desc || "",
    files: [r],
  }));
  return [...batches, ...refBatches];
}

function updateToolbarVisibility(normalizedBatches) {
  const toolbarEl = $("tray-toolbar");
  if (!toolbarEl || !appState.manifestData) return;
  const batches = normalizedBatches || getNormalizedBatches(appState.manifestData);
  toolbarEl.hidden = batches.length === 0;
}

function normalizeFileType(file) {
  let ext = String(file?.ext || "").trim().toUpperCase();
  if (!ext && file?.name) {
    const m = String(file.name).match(/\.([A-Za-z0-9]{1,8})$/);
    if (m) ext = m[1].toUpperCase();
  }
  if (ext === "JPEG") return "JPG";
  return ext || "OTHER";
}

function computeFileTypeSummary(normalizedBatches) {
  const counts = new Map();
  for (const b of normalizedBatches) {
    for (const f of b.files || []) {
      const t = normalizeFileType(f);
      counts.set(t, (counts.get(t) || 0) + 1);
    }
  }
  const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  if (sorted.length <= 4) {
    return {
      entries: sorted.map(([key, count]) => ({ key, label: key === "OTHER" ? "其他" : key, count })),
      topKeys: new Set(sorted.map(([key]) => key)),
    };
  }
  const top4 = sorted.slice(0, 4);
  const restCount = sorted.slice(4).reduce((acc, [, n]) => acc + n, 0);
  return {
    entries: [
      ...top4.map(([key, count]) => ({ key, label: key === "OTHER" ? "其他" : key, count })),
      { key: "OTHER", label: "其他", count: restCount },
    ],
    topKeys: new Set(top4.map(([key]) => key)),
  };
}

function updateWorkspaceMetrics(normalizedBatches, onRefreshStats) {
  const dockMetrics = $("dock-metrics");
  if (!dockMetrics) return;
  if (!appState.manifestData) {
    dockMetrics.hidden = true;
    dockMetrics.replaceChildren();
    return;
  }
  const batches = normalizedBatches || getNormalizedBatches(appState.manifestData);
  const { entries } = computeFileTypeSummary(batches);
  if (!entries.length) {
    dockMetrics.hidden = true;
    dockMetrics.replaceChildren();
    return;
  }

  const frag = document.createDocumentFragment();
  entries.forEach((entry, idx) => {
    if (idx > 0) {
      const sep = document.createElement("span");
      sep.className = "metric-sep";
      sep.setAttribute("aria-hidden", "true");
      sep.textContent = "/";
      frag.appendChild(sep);
    }
    const isActive = appState.typeFilter === entry.key;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = isActive ? "metric-chip is-active" : "metric-chip";
    btn.setAttribute("aria-pressed", isActive ? "true" : "false");
    btn.title = isActive ? `取消筛选 ${entry.label}` : `仅看 ${entry.label} 文件`;

    const num = document.createElement("span");
    num.className = "metric-chip-num";
    num.textContent = String(entry.count);
    const ext = document.createElement("span");
    ext.className = "metric-chip-ext";
    ext.textContent = entry.label;
    btn.append(num, ext);

    btn.addEventListener("click", () => {
      appState.typeFilter = appState.typeFilter === entry.key ? "" : entry.key;
      renderDeliveries({ onRefreshStats });
    });
    frag.appendChild(btn);
  });

  dockMetrics.replaceChildren(frag);
  dockMetrics.hidden = false;
}

function matchesSearch(q, ...fields) {
  if (!q) return true;
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  return q.split(/\s+/).every((tok) => hay.includes(tok));
}

export function renderDeliveries({ onRefreshStats } = {}) {
  const root = $("delivery-root");
  if (!root) return;
  if (!selectionHooked) {
    selectionHooked = true;
    onSelectionChange(syncDeliverySelectionStates);
  }
  badgeNodes.clear();
  batchSumNodes.clear();
  rowSelectionRefs.clear();
  batchSelectBtnRefs.length = 0;

  const normalizedBatches = getNormalizedBatches(appState.manifestData);
  updateToolbarVisibility(normalizedBatches);
  updateWorkspaceMetrics(normalizedBatches, onRefreshStats);

  if (!appState.manifestData) {
    const toolbarEl = $("tray-toolbar");
    if (toolbarEl) toolbarEl.hidden = true;
    root.replaceChildren();
    const p = document.createElement("p");
    p.className = "delivery-state";
    p.textContent = "加载中…";
    root.appendChild(p);
    return;
  }

  const q = appState.searchQuery.trim().toLowerCase();
  const tf = appState.typeFilter || "";
  const { topKeys } = computeFileTypeSummary(normalizedBatches);
  const hasFilter = !!q || !!tf;
  const frag = document.createDocumentFragment();
  let renderedCount = 0;

  const matchesType = (f) => {
    if (!tf) return true;
    const t = normalizeFileType(f);
    if (tf === "OTHER") return !topKeys.has(t);
    return t === tf;
  };

  const filteredBatches = [];
  for (const batch of normalizedBatches) {
    const batchMatches = matchesSearch(q, batch.title, batch.date, batch.summary, batch.id);
    const files = (batch.files || []).filter(
      (f) => matchesType(f) && (batchMatches || matchesSearch(q, f.name, formatDisplayFilename(f.name), f.desc, f.ext))
    );
    if (!files.length) continue;
    filteredBatches.push({ batch, files });
  }

  // Sort newest date descending before grouping cleanly by month.
  filteredBatches.sort((a, b) => String(b.batch.date || "").localeCompare(String(a.batch.date || "")));
  const months = groupByMonth(filteredBatches, (entry) => entry.batch.date);
  const currentMonthKey = getSingaporeYearMonth(new Date().toISOString()).key;
  const defaultOpenMonthKey = months.some((m) => m.key === currentMonthKey)
    ? currentMonthKey
    : months[0]?.key;

  months.forEach((mGroup) => {
    const mDetails = document.createElement("details");
    mDetails.className = "month-group";
    const isDefaultOpenMonth = mGroup.key === defaultOpenMonthKey;
    if (isDefaultOpenMonth || hasFilter) {
      mDetails.open = true;
    }

    const mHead = document.createElement("summary");
    mHead.className = "month-head";
    const mLeft = document.createElement("div");
    mLeft.className = "month-head-left";
    const accent = document.createElement("span");
    accent.className = "month-accent";
    accent.setAttribute("aria-hidden", "true");
    const mTitle = document.createElement("span");
    mTitle.className = "month-title";
    mTitle.textContent = mGroup.label;
    const totalFilesInMonth = mGroup.items.reduce((acc, entry) => acc + entry.files.length, 0);
    const mCount = document.createElement("span");
    mCount.className = "month-count";
    mCount.textContent = `${mGroup.items.length} 组 · ${totalFilesInMonth} 份`;
    mLeft.append(accent, mTitle, mCount);

    const mChev = makeInlineSvg([{ d: "m4 6 4 4 4-4" }], "0 0 16 16", 15, 2);
    mChev.classList.add("month-chev");
    mHead.append(mLeft, mChev);
    mDetails.appendChild(mHead);

    const mBody = document.createElement("div");
    mBody.className = "month-body";
    const singleInMonth = mGroup.items.length === 1;
    mGroup.items.forEach(({ batch, files }, idx) => {
      const forceOpen = singleInMonth || hasFilter || (isDefaultOpenMonth && idx === 0);
      mBody.appendChild(buildBatchCard(batch, files, q, onRefreshStats, { forceOpen }));
      renderedCount += files.length;
    });
    mDetails.appendChild(mBody);
    frag.appendChild(mDetails);
  });

  root.replaceChildren();
  lastRenderedCount = renderedCount;
  if (renderedCount === 0) {
    const empty = document.createElement("p");
    empty.className = "delivery-state";
    empty.textContent = hasFilter
      ? `未找到匹配的文件`
      : "暂无共享文件，可在上方上传";
    root.appendChild(empty);
  } else {
    root.appendChild(frag);
  }
}

export function wireDeliveryControls({ onRefreshStats } = {}) {
  if (deliveryWired) return;
  deliveryWired = true;

  const mobileSelectBtn = $("btn-mobile-select");
  if (mobileSelectBtn) {
    mobileSelectBtn.addEventListener("click", () => {
      if (isMobileSelectMode()) {
        clearSelection();
        clearInboxSelection();
        setMobileSelectMode(false);
      } else {
        setMobileSelectMode(true);
      }
    });
  }

  const searchEl = $("delivery-search");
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
