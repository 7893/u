import { $ } from "../lib/format.mjs";
import { appState } from "../lib/state.mjs";
import { emitTrack } from "../lib/telemetry.mjs";

let wired = false;

export function renderSpacesBar(onSpaceSwitch) {
  const brand = $("dock-brand");
  const curSpace = appState.spaces.find((s) => s.id === appState.activeSpace);
  if (brand) {
    brand.textContent = curSpace?.label || "共享空间";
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
    opt.textContent = sp.label && sp.label !== sp.id ? `${sp.label} (${sp.id})` : sp.id;
    if (sp.id === appState.activeSpace) opt.selected = true;
    frag.appendChild(opt);
  }
  select.replaceChildren(frag);
  wrap.hidden = false;

  if (!wired) {
    wired = true;
    select.addEventListener("change", () => {
      const next = select.value;
      if (next && next !== appState.activeSpace) {
        appState.activeSpace = next;
        const nextSpace = appState.spaces.find((s) => s.id === next);
        if (brand) brand.textContent = nextSpace?.label || "共享空间";
        emitTrack("admin_space_switch", { space: next });
        if (typeof onSpaceSwitch === "function") onSpaceSwitch(next);
      }
    });
  }
}
