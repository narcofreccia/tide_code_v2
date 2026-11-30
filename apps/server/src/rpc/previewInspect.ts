export function previewInspectScript(nonce: string): string {
  return '<script>(() => {\nconst nonce = ' + JSON.stringify(nonce) + String.raw`;
const errors = [];
const remember = (value) => {
  try {
    errors.push(String(value).slice(0, 500));
    if (errors.length > 10) errors.shift();
  } catch {}
};
const consoleError = console.error;
console.error = function (...args) {
  for (const arg of args) remember(arg);
  return consoleError.apply(this, args);
};
window.addEventListener("error", (event) => remember(event.message));
window.addEventListener("unhandledrejection", (event) => remember(event.reason));

const overlay = document.createElement("div");
Object.assign(overlay.style, {
  position: "fixed", pointerEvents: "none", display: "none",
  border: "2px solid #38bdf8", background: "#38bdf833",
  boxSizing: "border-box", zIndex: "2147483647",
});
document.documentElement.append(overlay);
let active = true;
function toggle(next) {
  active = next;
  if (!active) overlay.style.display = "none";
}
function send(type, data = {}) {
  window.parent.postMessage({ type, nonce, ...data }, "*");
}
window.addEventListener("message", (event) => {
  const data = event.data;
  if (event.source !== window.parent || data?.type !== "tide:inspect-toggle" ||
      data.nonce !== nonce || typeof data.active !== "boolean") return;
  toggle(data.active);
});
function selector(element) {
  const path = [];
  for (let node = element; node; node = node.parentElement) {
    if (node.id) {
      path.unshift("#" + CSS.escape(node.id));
      break;
    }
    const tag = CSS.escape(node.localName);
    let index = 1;
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling.localName === node.localName) index++;
    }
    path.unshift(node.parentElement ? tag + ":nth-of-type(" + index + ")" : tag);
  }
  return path.join(" > ");
}
window.addEventListener("mousemove", (event) => {
  if (!active || !(event.target instanceof Element)) return;
  const { x, y, width, height } = event.target.getBoundingClientRect();
  Object.assign(overlay.style, {
    display: "block", left: x + "px", top: y + "px",
    width: width + "px", height: height + "px",
  });
}, true);
window.addEventListener("click", (event) => {
  const target = event.target;
  if (!active || !(target instanceof Element)) return;
  event.preventDefault();
  event.stopPropagation();
  const { x, y, width, height } = target.getBoundingClientRect();
  const style = getComputedStyle(target);
  const computedStyles = {};
  for (const key of ["display", "position", "width", "height", "color", "backgroundColor",
                     "fontSize", "fontFamily", "padding", "margin"]) {
    computedStyles[key] = style[key];
  }
  send("tide:inspect-select", { element: {
    selector: selector(target), tag: target.localName, outerHTML: target.outerHTML.slice(0, 1500),
    computedStyles, boundingBox: { x, y, width, height }, consoleErrors: errors.slice(),
  } });
}, true);
window.addEventListener("keydown", (event) => {
  if (!active || event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  toggle(false);
  send("tide:inspect-paused");
}, true);
})();</script>`;
}
