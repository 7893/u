import {
  $,
  appendBreakableFilename,
  fmt,
  fmtTime,
  formatDisplayFilename,
  getSingaporeYearMonth,
  groupByMonth,
  makeInlineSvg,
  showToast,
} from "../lib/format.mjs";
import { appState, selectionKey, spaceQuerySuffix } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { deleteAdminInboxFile } from "../services/api.mjs";
import { detectViewerKind, openPreview } from "../viewers/index.mjs";
import { openEmailComposer } from "./email_modal.mjs";
import { isMobileSelectMode, isMobileViewport, setMobileSelectMode } from "./mobile_mode.mjs";
import { openBottomSheet } from "./mobile_sheet.mjs";
import {
  createInboxToolbarElement,
  isInboxSelected,
  onInboxSelectionChange,
  setInboxItemsSelected,
  toggleInboxSelection,
} from "./selection_bar.mjs";

const inboxSelectionRefs = new Map();
let inboxAllBtnRef = null;
let inboxAllItems = [];
let selectionHooked = false;

function syncInboxSelections() {
  for (const ref of inboxSelectionRefs.values()) {
    const checked = isInboxSelected(ref.selItem);
    ref.checkbox.checked = checked;
    ref.li.classList.toggle("is-selected", checked);
  }
  if (inboxAllBtnRef) {
    const allPicked = inboxAllItems.length > 0 && inboxAllItems.every((it) => isInboxSelected(it));
    inboxAllBtnRef.classList.toggle("is-all-picked", allPicked);
    inboxAllBtnRef.textContent = allPicked ? "取消已收" : "全选已收";
  }
}

export function renderReceipts({ onRefreshStats, onRefreshAll, autoOpen = false } = {}) {
  const root = $("receipt-root");
  if (!root) return;
  if (!selectionHooked) {
    selectionHooked = true;
    onInboxSelectionChange(syncInboxSelections);
  }
  inboxSelectionRefs.clear();

  const receipts = appState.inboxReceipts || [];
  if (!receipts.length) {
    root.hidden = true;
    root.replaceChildren();
    return;
  }

  const existingDetails = root.querySelector("details.receipt-drawer");
  const prevOpen = existingDetails ? existingDetails.open : null;

  const details = document.createElement("details");
  details.className = "receipt-drawer";
  // Keep collapsed on initial load so latest deliverables take the first screen; auto-open right after new upload.
  details.open = autoOpen ? true : (prevOpen !== null ? prevOpen : false);

  const summary = document.createElement("summary");
  summary.className = "receipt-head";
  summary.addEventListener("click", () => {
    emitTrack("receipt_toggle", { open: !details.open, count: receipts.length });
  });

  const left = document.createElement("span");
  left.className = "receipt-head-left";

  const badge = document.createElement("span");
  badge.className = "receipt-badge";
  badge.textContent = "已收文件";
  left.appendChild(badge);

  const label = document.createElement("span");
  label.className = "receipt-count-text";
  label.textContent = appState.role === "admin" ? `共 ${receipts.length} 份（管理）` : `共 ${receipts.length} 份`;
  left.appendChild(label);

  const q = spaceQuerySuffix();
  const inboxSelectItems = receipts.map((r) => ({
    kind: "inbox",
    path: r.stored_name,
    name: r.name,
    bytes: Number(r.bytes || 0),
    dlHref: `/u/inbox/files/${encodeURIComponent(r.stored_name)}${q}`,
  }));
  inboxAllItems = inboxSelectItems;

  // Place "全选已收" on the LEFT side cleanly away from the right collapse chevron to prevent mobile mis-taps.
  const pickAllBtn = document.createElement("button");
  pickAllBtn.type = "button";
  pickAllBtn.className = "batch-select-btn receipt-select-all";
  const allPicked =
    inboxSelectItems.length > 0 && inboxSelectItems.every((it) => isInboxSelected(it));
  pickAllBtn.classList.toggle("is-all-picked", allPicked);
  pickAllBtn.textContent = allPicked ? "取消已收" : "全选已收";
  pickAllBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (!details.open) details.open = true;
    const currentlyAll = inboxSelectItems.every((it) => isInboxSelected(it));
    setInboxItemsSelected(inboxSelectItems, !currentlyAll);
  });
  inboxAllBtnRef = pickAllBtn;
  left.appendChild(pickAllBtn);

  const headRight = document.createElement("span");
  headRight.className = "receipt-head-right";

  const chev = makeInlineSvg([{ d: "m4 6 4 4 4-4" }], "0 0 16 16", 15, 2);
  chev.classList.add("receipt-chev");
  headRight.append(chev);
  summary.append(left, headRight);
  details.appendChild(summary);

  details.appendChild(
    createInboxToolbarElement({
      onOpenComposer: (items) => openEmailComposer(items),
      onRefreshStats,
      onRefreshAll,
    })
  );

  const groupsContainer = document.createElement("div");
  groupsContainer.className = "receipt-groups";

  // Sort newest first then organize by Singapore Year-Month, expanding current month (or newest non-empty month).
  const sorted = [...receipts].sort((a, b) => String(b.ts || "").localeCompare(String(a.ts || "")));
  const months = groupByMonth(sorted, (r) => r.ts);
  const currentMonthKey = getSingaporeYearMonth(new Date().toISOString()).key;
  const defaultOpenMonthKey = months.some((m) => m.key === currentMonthKey)
    ? currentMonthKey
    : months[0]?.key;

  for (const month of months) {
    const mSection = document.createElement("details");
    mSection.className = "receipt-month-group";
    if (month.key === defaultOpenMonthKey) mSection.open = true;

    const mHeader = document.createElement("summary");
    mHeader.className = "receipt-month-label";
    const mName = document.createElement("span");
    mName.textContent = month.label;
    const mRight = document.createElement("span");
    mRight.className = "receipt-month-right";
    const mQty = document.createElement("span");
    mQty.textContent = `${month.items.length} 份`;
    const mChev = makeInlineSvg([{ d: "m4 6 4 4 4-4" }], "0 0 16 16", 13, 2);
    mChev.classList.add("receipt-month-chev");
    mRight.append(mQty, mChev);
    mHeader.append(mName, mRight);
    mSection.appendChild(mHeader);

    const ul = document.createElement("ul");
    ul.className = "receipt-list";

    for (const r of month.items) {
      const encName = encodeURIComponent(r.stored_name);
      const dlHref = `/u/inbox/files/${encName}${q}`;
      const viewHref = `/u/inbox/view/${encName}${q}`;
      const selItem = {
        kind: "inbox",
        path: r.stored_name,
        name: r.name,
        bytes: Number(r.bytes || 0),
        dlHref,
      };
      const selected = isInboxSelected(selItem);

      const li = document.createElement("li");
      li.className = selected ? "receipt-item is-selected" : "receipt-item";

      const topRow = document.createElement("div");
      topRow.className = "receipt-top";

      const check = document.createElement("input");
      check.type = "checkbox";
      check.className = "att-check";
      check.checked = selected;
      check.setAttribute("aria-label", `选择 ${r.name} 用于批量操作`);
      check.addEventListener("change", () => toggleInboxSelection(selItem));
      inboxSelectionRefs.set(selectionKey(selItem), { li, checkbox: check, selItem });

      const canPreview = !!detectViewerKind(r.name);
      const displayName = formatDisplayFilename(r.name);
      let nameEl;
      if (canPreview) {
        nameEl = document.createElement("a");
        nameEl.className = "receipt-name is-previewable";
        nameEl.href = viewHref;
        nameEl.target = "_blank";
        nameEl.rel = "noopener noreferrer";
        nameEl.title = `点击预览 ${displayName}`;
        nameEl.addEventListener("click", (e) => {
          if (isMobileViewport() && isMobileSelectMode()) {
            e.preventDefault();
            toggleInboxSelection(selItem);
            return;
          }
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) {
            emitTrack("file_preview", { batch_id: "inbox", filename: r.name, href: viewHref, mode: "native_tab" });
            return;
          }
          e.preventDefault();
          emitTrack("file_preview", { batch_id: "inbox", filename: r.name, href: viewHref, mode: "in_page_reader" });
          openPreview(
            { name: r.name, bytes: r.bytes || 0 },
            { batchId: "inbox", viewHref, dlHref, trigger: nameEl, onStatsRefresh: onRefreshStats }
          );
        });
      } else {
        nameEl = document.createElement("span");
        nameEl.className = "receipt-name";
        nameEl.title = displayName;
      }
      appendBreakableFilename(nameEl, displayName);
      topRow.append(check, nameEl);

      const bottomRow = document.createElement("div");
      bottomRow.className = "receipt-bottom";

      const dlCnt = Number(appState.downloadCounts[`inbox/${r.stored_name}`] || 0);
      const meta = document.createElement("span");
      meta.className = "receipt-meta";
      const metaParts = [fmtTime(r.ts), fmt(r.bytes || 0)];
      if (dlCnt > 0) metaParts.push(`下载 ${dlCnt}`);
      const metaText = document.createElement("span");
      metaText.textContent = metaParts.join(" · ");
      meta.append(metaText);

      const acts = document.createElement("span");
      acts.className = "receipt-actions";

      if (detectViewerKind(r.name)) {
        const pv = document.createElement("a");
        pv.className = "receipt-btn";
        pv.href = viewHref;
        pv.target = "_blank";
        pv.rel = "noopener noreferrer";
        pv.textContent = "预览";
        pv.addEventListener("click", (e) => {
          if (e.ctrlKey || e.metaKey || e.shiftKey || e.button === 1) {
            emitTrack("file_preview", { batch_id: "inbox", filename: r.name, href: viewHref, mode: "native_tab" });
            return;
          }
          e.preventDefault();
          emitTrack("file_preview", { batch_id: "inbox", filename: r.name, href: viewHref, mode: "in_page_reader" });
          openPreview(
            { name: r.name, bytes: r.bytes || 0 },
            { batchId: "inbox", viewHref, dlHref, trigger: pv, onStatsRefresh: onRefreshStats }
          );
        });
        acts.appendChild(pv);
      }

      const dl = document.createElement("a");
      dl.className = "receipt-btn is-primary";
      dl.href = dlHref;
      dl.setAttribute("download", r.name);
      dl.setAttribute("aria-label", `下载 ${r.name}`);
      const dlIco = document.createElement("span");
      dlIco.className = "receipt-btn-ico";
      dlIco.setAttribute("aria-hidden", "true");
      dlIco.appendChild(makeInlineSvg([{ d: "M8 2.5v8M4.8 7.5l3.2 3.3 3.2-3.3M3 13.5h10" }]));
      const dlLbl = document.createElement("span");
      dlLbl.className = "receipt-btn-label";
      dlLbl.textContent = "下载";
      dl.append(dlIco, dlLbl);
      dl.addEventListener("click", () => {
        if (typeof onRefreshStats === "function") setTimeout(onRefreshStats, 1200);
        emitTrack("file_download", { batch_id: "inbox", filename: r.name, href: dlHref });
      });
      acts.appendChild(dl);

      const mail = document.createElement("button");
      mail.type = "button";
      mail.className = "receipt-btn";
      mail.textContent = "邮件";
      mail.addEventListener("click", () => {
        openEmailComposer([selItem]);
      });
      acts.appendChild(mail);

      // Friends NEVER get a delete/withdraw button; strictly admin-only with inline two-step confirm.
      if (appState.role === "admin") {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "receipt-btn is-danger";
        delBtn.textContent = "删除";
        let armTimer = null;
        const disarm = () => {
          if (armTimer) {
            clearTimeout(armTimer);
            armTimer = null;
          }
          delBtn.dataset.armed = "";
          delBtn.classList.remove("is-confirming");
          delBtn.textContent = "删除";
        };
        delBtn.addEventListener("click", async () => {
          if (delBtn.dataset.armed !== "1") {
            delBtn.dataset.armed = "1";
            delBtn.classList.add("is-confirming");
            delBtn.textContent = "确认删除";
            if (armTimer) clearTimeout(armTimer);
            armTimer = setTimeout(disarm, 4000);
            return;
          }
          disarm();
          delBtn.disabled = true;
          try {
            await deleteAdminInboxFile(appState.activeSpace, r.stored_name);
            setInboxItemsSelected([selItem], false);
            showToast(`已删除「${r.name}」`, "ok");
            if (typeof onRefreshStats === "function") await onRefreshStats();
          } catch (_) {
            delBtn.disabled = false;
            showToast(`删除失败，请重试`);
          }
        });
        acts.appendChild(delBtn);
      }

      const openReceiptSheet = (triggerEl) => {
        const picked = isInboxSelected(selItem);
        const items = [];
        if (canPreview) {
          items.push({
            label: "在线预览",
            icon: "preview",
            tone: "primary",
            onSelect: () => {
              emitTrack("file_preview", { batch_id: "inbox", filename: r.name, href: viewHref, mode: "in_page_reader" });
              openPreview(
                { name: r.name, bytes: r.bytes || 0 },
                { batchId: "inbox", viewHref, dlHref, trigger: triggerEl, onStatsRefresh: onRefreshStats }
              );
            },
          });
        }
        items.push({
          label: "下载原文件",
          detail: fmt(r.bytes || 0),
          icon: "download",
          tone: canPreview ? "default" : "primary",
          href: dlHref,
          download: r.name,
          onSelect: () => {
            if (typeof onRefreshStats === "function") setTimeout(onRefreshStats, 1200);
            emitTrack("file_download", { batch_id: "inbox", filename: r.name, href: dlHref });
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
            toggleInboxSelection(selItem);
          },
        });
        if (appState.role === "admin") {
          items.push({
            label: "删除文件",
            confirmLabel: "再次点击确认永久删除",
            icon: "delete",
            tone: "danger",
            onSelect: async () => {
              try {
                await deleteAdminInboxFile(appState.activeSpace, r.stored_name);
                setInboxItemsSelected([selItem], false);
                showToast(`已删除「${r.name}」`, "ok");
                if (typeof onRefreshStats === "function") await onRefreshStats();
              } catch (_) {
                showToast(`删除失败，请重试`);
              }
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
      moreBtn.className = "receipt-btn-more";
      moreBtn.title = "更多操作";
      moreBtn.setAttribute("aria-label", `${r.name} 更多操作`);
      moreBtn.setAttribute("aria-haspopup", "dialog");
      const dotsSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      dotsSvg.setAttribute("viewBox", "0 0 16 16");
      dotsSvg.setAttribute("width", "16");
      dotsSvg.setAttribute("height", "16");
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
        openReceiptSheet(moreBtn);
      });
      acts.appendChild(moreBtn);

      li.addEventListener("click", (e) => {
        if (!isMobileViewport()) return;
        if (e.target.closest("a, button, input")) return;
        if (isMobileSelectMode()) {
          toggleInboxSelection(selItem);
          return;
        }
        if (canPreview) {
          emitTrack("file_preview", { batch_id: "inbox", filename: r.name, href: viewHref, mode: "in_page_reader" });
          openPreview(
            { name: r.name, bytes: r.bytes || 0 },
            { batchId: "inbox", viewHref, dlHref, trigger: li, onStatsRefresh: onRefreshStats }
          );
        } else {
          openReceiptSheet(moreBtn);
        }
      });

      bottomRow.append(meta, acts);
      li.append(topRow, bottomRow);
      ul.appendChild(li);
    }

    mSection.appendChild(ul);
    groupsContainer.appendChild(mSection);
  }

  details.appendChild(groupsContainer);
  root.replaceChildren(details);
  root.hidden = false;
}
