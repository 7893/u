export function renderMediaViewer(stageEl, { kind, name, viewHref }) {
  const wrap = document.createElement("div");
  wrap.className = "media-player-wrap";

  const el = document.createElement(kind === "audio" ? "audio" : "video");
  el.className = kind === "audio" ? "media-audio" : "media-video";
  el.controls = true;
  el.preload = "metadata";
  el.src = viewHref;
  el.setAttribute("aria-label", name);

  wrap.appendChild(el);
  stageEl.replaceChildren(wrap);

  return () => {
    try {
      el.pause();
      el.removeAttribute("src");
      el.load();
    } catch (_) {}
    stageEl.replaceChildren();
  };
}
