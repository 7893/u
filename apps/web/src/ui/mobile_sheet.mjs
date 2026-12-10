import { makeInlineSvg } from "../lib/format.mjs";

const SHEET_ID = "u-mobile-sheet";

let activeState = null;
let keyHandlerWired = false;

const ICONS = {
  preview: [
    { d: "M1.5 8s2.4-4.2 6.5-4.2S14.5 8 14.5 8s-2.4 4.2-6.5 4.2S1.5 8 1.5 8Z" },
    { tag: "circle", cx: "8", cy: "8", r: "1.9" },
  ],
  download: [{ d: "M8 2.5v8M4.8 7.5l3.2 3.3 3.2-3.3M3 13.5h10" }],
  email: [
    { tag: "rect", x: "1.8", y: "3.2", width: "12.4", height: "9.6", rx: "1.6" },
    { d: "m2.5 4.2 5.5 4.1 5.5-4.1" },
  ],
  select: [
    { tag: "rect", x: "2.2", y: "2.2", width: "11.6", height: "11.6", rx: "2.8" },
    { d: "m5.2 8.1 1.9 1.9 3.7-3.8" },
  ],
  unselect: [
    { tag: "rect", x: "2.2", y: "2.2", width: "11.6", height: "11.6", rx: "2.8" },
    { d: "M5.3 8h5.4" },
  ],
  delete: [
    { d: "M3 4.5h10M6.2 4.5V3.1a.9.9 0 0 1 .9-.9h1.8a.9.9 0 0 1 .9.9v1.4" },
    { d: "M4.4 4.5l.6 8.3a1.1 1.1 0 0 0 1.1 1h3.8a1.1 1.1 0 0 0 1.1-1l.6-8.3" },
  ],
  external: [
    { d: "M9.5 2.5h4v4M13.5 2.5 7.5 8.5" },
    { d: "M12.5 8.8v3.3a1.4 1.4 0 0 1-1.4 1.4H3.9a1.4 1.4 0 0 1-1.4-1.4V4.9a1.4 1.4 0 0 1 1.4-1.4h3.3" },
  ],
  search: [
    { tag: "circle", cx: "7.2", cy: "7.2", r: "4.6" },
    { d: "m10.7 10.7 3 3" },
  ],
  thumbs: [
    { tag: "rect", x: "2", y: "2.5", width: "12", height: "11", rx: "1.6" },
    { d: "M6 2.5v11" },
  ],
  zoomIn: [
    { tag: "circle", cx: "7.2", cy: "7.2", r: "4.6" },
    { d: "m10.7 10.7 3 3M5.3 7.2h3.8M7.2 5.3v3.8" },
  ],
  zoomOut: [
    { tag: "circle", cx: "7.2", cy: "7.2", r: "4.6" },
    { d: "m10.7 10.7 3 3M5.3 7.2h3.8" },
  ],
  zoomReset: [
    { d: "M2.8 6.2V2.8h3.4M13.2 6.2V2.8H9.8M13.2 9.8v3.4H9.8M2.8 9.8v3.4h3.4" },
  ],
  space: [
    { tag: "rect", x: "2.2", y: "3.2", width: "11.6", height: "9.6", rx: "2" },
    { d: "M2.2 6.6h11.6" },
  ],
  check: [{ d: "m3.5 8.3 3 3 6-6.2" }],
};

function makeSheetIcon(name, size = 18) {
  const shapes = ICONS[name];
  if (!shapes) return null;
  return makeInlineSvg(shapes, "0 0 16 16", size, 1.7);
}

function ensureKeyHandler() {
  if (keyHandlerWired) return;
  keyHandlerWired = true;
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && activeState) {
        e.preventDefault();
        e.stopPropagation();
        closeBottomSheet();
      }
    },
    true
  );
}

function ensureSheetRoot() {
  let backdrop = document.getElementById(SHEET_ID);
  if (backdrop) return backdrop;

  backdrop = document.createElement("div");
  backdrop.id = SHEET_ID;
  backdrop.className = "msheet-backdrop";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.hidden = true;

  const panel = document.createElement("div");
  panel.className = "msheet-panel";

  const handleZone = document.createElement("div");
  handleZone.className = "msheet-handle-zone";
  const handle = document.createElement("span");
  handle.className = "msheet-handle";
  handle.setAttribute("aria-hidden", "true");
  handleZone.appendChild(handle);

  const head = document.createElement("div");
  head.className = "msheet-head";
  const titleEl = document.createElement("div");
  titleEl.className = "msheet-title";
  titleEl.id = `${SHEET_ID}-title`;
  const subEl = document.createElement("div");
  subEl.className = "msheet-subtitle";
  head.append(titleEl, subEl);
  backdrop.setAttribute("aria-labelledby", titleEl.id);

  const list = document.createElement("div");
  list.className = "msheet-list";

  const cancelWrap = document.createElement("div");
  cancelWrap.className = "msheet-foot";
  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.className = "msheet-cancel";
  cancelBtn.textContent = "取消";
  cancelBtn.addEventListener("click", () => closeBottomSheet());
  cancelWrap.appendChild(cancelBtn);

  panel.append(handleZone, head, list, cancelWrap);
  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);

  backdrop.addEventListener("click", (e) => {
    if (e.target === backdrop) closeBottomSheet();
  });

  // Smooth touch swipe-down to dismiss on handle & header.
  let startY = 0;
  let dragging = false;
  let deltaY = 0;

  const onTouchStart = (e) => {
    if (!e.touches || e.touches.length !== 1) return;
    startY = e.touches[0].clientY;
    deltaY = 0;
    dragging = true;
    panel.style.transition = "none";
  };
  const onTouchMove = (e) => {
    if (!dragging || !e.touches || !e.touches.length) return;
    const dy = e.touches[0].clientY - startY;
    if (dy > 0) {
      deltaY = dy;
      panel.style.transform = `translateY(${dy}px)`;
    }
  };
  const onTouchEnd = () => {
    if (!dragging) return;
    dragging = false;
    panel.style.transition = "";
    if (deltaY > 72) {
      panel.style.transform = "";
      closeBottomSheet();
    } else {
      panel.style.transform = "";
    }
    deltaY = 0;
  };

  for (const zone of [handleZone, head]) {
    zone.addEventListener("touchstart", onTouchStart, { passive: true });
    zone.addEventListener("touchmove", onTouchMove, { passive: true });
    zone.addEventListener("touchend", onTouchEnd, { passive: true });
    zone.addEventListener("touchcancel", onTouchEnd, { passive: true });
  }

  return backdrop;
}

export function isBottomSheetOpen() {
  return Boolean(activeState);
}

export function closeBottomSheet() {
  if (!activeState) return;
  const st = activeState;
  activeState = null;

  for (const t of st.timers) clearTimeout(t);
  st.timers.clear();

  const backdrop = document.getElementById(SHEET_ID);
  if (backdrop) {
    backdrop.classList.remove("is-open");
    backdrop.hidden = true;
  }

  if (st.ownedOverflow) {
    document.body.style.overflow = st.prevOverflow;
  }

  if (typeof st.onClose === "function") {
    try {
      st.onClose();
    } catch (_) {}
  }

  if (st.returnFocus && typeof st.returnFocus.focus === "function" && document.contains(st.returnFocus)) {
    try {
      st.returnFocus.focus({ preventScroll: true });
    } catch (_) {}
  }
}

export function openBottomSheet({ title = "", subtitle = "", items = [], onClose = null } = {}) {
  ensureKeyHandler();
  if (activeState) closeBottomSheet();

  const backdrop = ensureSheetRoot();
  const titleEl = backdrop.querySelector(".msheet-title");
  const subEl = backdrop.querySelector(".msheet-subtitle");
  const headEl = backdrop.querySelector(".msheet-head");
  const listEl = backdrop.querySelector(".msheet-list");

  titleEl.textContent = title || "";
  titleEl.hidden = !title;
  subEl.textContent = subtitle || "";
  subEl.hidden = !subtitle;
  headEl.hidden = !title && !subtitle;

  const timers = new Set();
  const prevOverflow = document.body.style.overflow;
  const ownedOverflow = prevOverflow !== "hidden";

  activeState = {
    timers,
    prevOverflow,
    ownedOverflow,
    onClose,
    returnFocus: document.activeElement,
  };

  const frag = document.createDocumentFragment();
  for (const item of items) {
    if (!item) continue;
    const isLink = Boolean(item.href);
    const el = document.createElement(isLink ? "a" : "button");
    el.className = "msheet-item";
    if (item.tone === "primary") el.classList.add("is-primary");
    if (item.tone === "danger") el.classList.add("is-danger");
    if (item.tone === "active" || item.checked) el.classList.add("is-active");
    if (item.disabled) {
      el.classList.add("is-disabled");
      if (!isLink) el.disabled = true;
    }

    if (isLink) {
      el.href = item.href;
      if (item.download !== undefined) el.setAttribute("download", item.download);
      if (item.target) el.target = item.target;
      if (item.rel) el.rel = item.rel;
    } else {
      el.type = "button";
    }

    const lead = document.createElement("span");
    lead.className = "msheet-item-lead";

    const ico = item.icon ? makeSheetIcon(item.icon, 18) : null;
    if (ico) {
      const icoWrap = document.createElement("span");
      icoWrap.className = "msheet-item-ico";
      icoWrap.setAttribute("aria-hidden", "true");
      icoWrap.appendChild(ico);
      lead.appendChild(icoWrap);
    }

    const copy = document.createElement("span");
    copy.className = "msheet-item-copy";
    const labelEl = document.createElement("span");
    labelEl.className = "msheet-item-label";
    labelEl.textContent = item.label || "";
    copy.appendChild(labelEl);

    if (item.detail) {
      const detailEl = document.createElement("span");
      detailEl.className = "msheet-item-detail";
      detailEl.textContent = item.detail;
      copy.appendChild(detailEl);
    }
    lead.appendChild(copy);
    el.appendChild(lead);

    if (item.checked) {
      const chk = makeSheetIcon("check", 16);
      if (chk) {
        const chkWrap = document.createElement("span");
        chkWrap.className = "msheet-item-check";
        chkWrap.setAttribute("aria-hidden", "true");
        chkWrap.appendChild(chk);
        el.appendChild(chkWrap);
      }
    }

    if (item.confirmLabel && !isLink) {
      let armed = false;
      let armTimer = null;
      const disarm = () => {
        armed = false;
        if (armTimer) {
          clearTimeout(armTimer);
          timers.delete(armTimer);
          armTimer = null;
        }
        el.classList.remove("is-confirming");
        labelEl.textContent = item.label || "";
      };
      el.addEventListener("click", async () => {
        if (!armed) {
          armed = true;
          el.classList.add("is-confirming");
          labelEl.textContent = item.confirmLabel;
          armTimer = setTimeout(disarm, 4000);
          timers.add(armTimer);
          return;
        }
        disarm();
        el.disabled = true;
        try {
          if (typeof item.onSelect === "function") await item.onSelect();
        } finally {
          closeBottomSheet();
        }
      });
    } else {
      el.addEventListener("click", () => {
        const keepOpen = Boolean(item.keepOpen);
        if (typeof item.onSelect === "function") {
          item.onSelect();
        }
        if (!keepOpen) {
          if (isLink) {
            setTimeout(() => closeBottomSheet(), 60);
          } else {
            closeBottomSheet();
          }
        }
      });
    }

    frag.appendChild(el);
  }
  listEl.replaceChildren(frag);

  if (ownedOverflow) {
    document.body.style.overflow = "hidden";
  }

  backdrop.hidden = false;
  requestAnimationFrame(() => {
    if (activeState) backdrop.classList.add("is-open");
  });
}
