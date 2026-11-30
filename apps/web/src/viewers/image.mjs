export function renderImageViewer(stageEl, { name, viewHref }) {
  const wrap = document.createElement("div");
  wrap.className = "media-img-wrap";

  const img = document.createElement("img");
  img.className = "media-img";
  img.alt = name;
  img.src = viewHref;
  img.addEventListener("click", () => {
    img.classList.toggle("is-actual");
  });

  const hint = document.createElement("p");
  hint.className = "media-hint";
  hint.textContent = "点击图片切换适配窗口 / 原始比例";

  wrap.append(img, hint);
  stageEl.replaceChildren(wrap);

  return () => {
    img.src = "";
    stageEl.replaceChildren();
  };
}
