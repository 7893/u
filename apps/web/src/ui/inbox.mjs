import {
  $,
  appendBreakableFilename,
  fmt,
  fmtTime,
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

export function renderReceipts({ onRefreshStats, onRefreshAll } = {}) {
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
  const pendingCnt = receipts.filter((r) => r.status === "pending").length;
  const archivedCnt = receipts.length - pendingCnt;

  const details = document.createElement("details");
  details.className = "receipt-drawer";
  details.open = prevOpen !== null ? prevOpen : pendingCnt > 0 || receipts.length <= 8;

  const summary = document.createElement("summary");
  summary.className = "receipt-head";
  summary.addEventListener("click", () => {
    emitTrack("receipt_toggle", { open: !details.open, count: receipts.length });
  });

  const left = document.createElement("span");
  left.className = "receipt-head-left";

  const badge = document.createElement("span");
  badge.className = pendingCnt > 0 ? "receipt-badge has-pending" : "receipt-badge";
  badge.textContent = "已收文件";
  left.appendChild(badge);

  const label = document.createElement("span");
  const suffixNote = appState.role === "admin" ? "管理" : "可发邮件";
  if (pendingCnt > 0 && archivedCnt > 0) {
    label.textContent = `${pendingCnt} 新上传 · ${archivedCnt} 已整理 (${suffixNote})`;
  } else if (pendingCnt > 0) {
    label.textContent = `${pendingCnt} 个新上传 (${suffixNote})`;
  } else {
    label.textContent = `共 ${archivedCnt} 个已整理 (${suffixNote})`;
  }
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

  const headRight = document.createElement("span");
  headRight.className = "receipt-head-right";

  const pickAllBtn = document.createElement("button");
  pickAllBtn.type = "button";
  pickAllBtn.className = "batch-select-btn";
  const allPicked =
    inboxSelectItems.length > 0 && inboxSelectItems.every((it) => isInboxSelected(it));
  pickAllBtn.classList.toggle("is-all-picked", allPicked);
  pickAllBtn.textContent = allPicked ? "取消已收" : "全选已收";
  pickAllBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const currentlyAll = inboxSelectItems.every((it) => isInboxSelected(it));
    setInboxItemsSelected(inboxSelectItems, !currentlyAll);
  });
  inboxAllBtnRef = pickAllBtn;

  const chev = makeInlineSvg([{ d: "m4 6 4 4 4-4" }], "0 0 16 16", 15, 2);
  chev.classList.add("receipt-chev");
  headRight.append(pickAllBtn, chev);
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

      const nameEl = document.createElement("span");
      nameEl.className = "receipt-name";
      appendBreakableFilename(nameEl, r.name);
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

      const tag = document.createElement("span");
      const isPend = r.status === "pending";
      tag.className = `receipt-tag ${isPend ? "is-pending" : "is-archived"}`;
      tag.textContent = isPend ? "新上传" : "已整理";
      meta.append(metaText, tag);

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
      dl.textContent = "下载";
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

      // Friends NEVER get a delete/withdraw button; strictly admin-only.
      if (appState.role === "admin") {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "receipt-btn is-danger";
        delBtn.textContent = "删除";
        delBtn.addEventListener("click", async () => {
          if (!window.confirm(`确认从服务器移除「${r.name}」？`)) return;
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
