import { deleteAdminInboxFile } from "../lib/api.mjs";
import { $, appendBreakableFilename, fmt, fmtTime, makeInlineSvg, showToast } from "../lib/format.mjs";
import { appState, spaceQuerySuffix } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { detectViewerKind, openPreview } from "../viewers/index.mjs";

export function renderReceipts({ onRefreshStats } = {}) {
  const root = $("receipt-root");
  if (!root) return;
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
  details.open = prevOpen !== null ? prevOpen : pendingCnt > 0;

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
  const suffixNote = appState.role === "admin" ? "管理模式" : "可预览与下载";
  if (pendingCnt > 0 && archivedCnt > 0) {
    label.textContent = `${pendingCnt} 个新上传 · 另有 ${archivedCnt} 个已整理（${suffixNote}）`;
  } else if (pendingCnt > 0) {
    label.textContent = `${pendingCnt} 个新上传文件（${suffixNote}）`;
  } else {
    label.textContent = `共 ${archivedCnt} 个已整理文件（${suffixNote}）`;
  }
  left.appendChild(label);

  const chev = makeInlineSvg([{ d: "m4 6 4 4 4-4" }], "0 0 16 16", 15, 2);
  chev.classList.add("receipt-chev");
  summary.append(left, chev);
  details.appendChild(summary);

  const q = spaceQuerySuffix();
  const ul = document.createElement("ul");
  ul.className = "receipt-list";

  for (const r of receipts) {
    const li = document.createElement("li");
    li.className = "receipt-item";

    const nameEl = document.createElement("span");
    nameEl.className = "receipt-name";
    appendBreakableFilename(nameEl, r.name);

    const right = document.createElement("span");
    right.className = "receipt-right";

    const dlCnt = Number(appState.downloadCounts[`inbox/${r.stored_name}`] || 0);
    const meta = document.createElement("span");
    const metaParts = [fmtTime(r.ts), fmt(r.bytes || 0)];
    if (dlCnt > 0) metaParts.push(`已下载 ${dlCnt} 次`);
    meta.textContent = metaParts.join(" · ");

    const tag = document.createElement("span");
    const isPend = r.status === "pending";
    tag.className = `receipt-tag ${isPend ? "is-pending" : "is-archived"}`;
    tag.textContent = isPend ? "新上传" : "已整理";

    const acts = document.createElement("span");
    acts.className = "receipt-actions";

    const encName = encodeURIComponent(r.stored_name);
    const dlHref = `/u/inbox/files/${encName}${q}`;
    const viewHref = `/u/inbox/view/${encName}${q}`;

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
          showToast(`已删除「${r.name}」`);
          if (typeof onRefreshStats === "function") await onRefreshStats();
        } catch (_) {
          delBtn.disabled = false;
          showToast(`删除失败，请重试`);
        }
      });
      acts.appendChild(delBtn);
    }

    right.append(meta, tag, acts);
    li.append(nameEl, right);
    ul.appendChild(li);
  }

  details.appendChild(ul);
  root.replaceChildren(details);
  root.hidden = false;
}
