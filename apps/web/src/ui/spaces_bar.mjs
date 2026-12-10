import { $ } from "../lib/format.mjs";
import { appState } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";
import { openBottomSheet } from "./mobile_sheet.mjs";

let wired = false;
let currentSwitchCb = null;

function formatSpaceTitle(sp) {
  return sp.label && sp.label !== sp.id ? `${sp.label} (${sp.id})` : sp.id;
}

function formatSpaceShort(sp) {
  return sp.label || sp.id;
}

function updateMobileSpaceTrigger() {
  const labelEl = $("admin-space-mobile-label");
  if (!labelEl) return;
  const active = appState.spaces.find((sp) => sp.id === appState.activeSpace) || appState.spaces[0];
  labelEl.textContent = active ? formatSpaceShort(active) : appState.activeSpace || "空间";
}

function applySpaceSwitch(next) {
  if (!next || next === appState.activeSpace) return;
  appState.activeSpace = next;
  const select = $("admin-space-select");
  if (select && select.value !== next) select.value = next;
  updateMobileSpaceTrigger();
  emitTrack("admin_space_switch", { space: next });
  if (typeof currentSwitchCb === "function") currentSwitchCb(next);
}

export function renderSpacesBar(onSpaceSwitch) {
  if (typeof onSpaceSwitch === "function") currentSwitchCb = onSpaceSwitch;

  const brand = $("dock-brand");
  if (brand) {
    brand.textContent = "文件空间";
  }

  const wrap = $("admin-space-wrap");
  const select = $("admin-space-select");
  if (!wrap || !select) return;

  if (appState.role !== "admin" || !appState.spaces.length) {
    wrap.hidden = true;
    select.replaceChildren();
    return;
  }

  const frag = document.createDocumentFragment();
  for (const sp of appState.spaces) {
    const opt = document.createElement("option");
    opt.value = sp.id;
    opt.textContent = formatSpaceTitle(sp);
    if (sp.id === appState.activeSpace) opt.selected = true;
    frag.appendChild(opt);
  }
  select.replaceChildren(frag);
  updateMobileSpaceTrigger();
  wrap.hidden = false;

  if (!wired) {
    wired = true;
    select.addEventListener("change", () => {
      applySpaceSwitch(select.value);
    });

    const mobileBtn = $("admin-space-mobile-btn");
    if (mobileBtn) {
      mobileBtn.addEventListener("click", () => {
        if (appState.role !== "admin" || !appState.spaces.length) return;
        const active = appState.spaces.find((sp) => sp.id === appState.activeSpace);
        openBottomSheet({
          title: "切换空间",
          subtitle: active ? `当前：${formatSpaceTitle(active)}` : "",
          items: appState.spaces.map((sp) => ({
            label: formatSpaceShort(sp),
            detail: sp.label && sp.label !== sp.id ? sp.id : "",
            icon: "space",
            checked: sp.id === appState.activeSpace,
            onSelect: () => applySpaceSwitch(sp.id),
          })),
        });
      });
    }
  }
}
