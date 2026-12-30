// Colors in the Sessions view: the picker, and putting a picked color on a row.
import { readableOn, textOn } from "../src/sessions/color";

const SWATCHES = [
  ["Magenta", "#ff2bd6"],
  ["Violet", "#9d4eff"],
  ["Cyan", "#19e3ff"],
  ["Lime", "#4dff5a"],
  ["Amber", "#ffc24d"],
  ["Orange", "#ff9a4d"],
  ["Red", "#ff4d6d"],
];

/** The view's background as #rrggbb; it depends on the theme. */
function background() {
  const probe = document.getElementById("probe");
  const [r, g, b, a] = (getComputedStyle(probe).backgroundColor.match(/[\d.]+/g) || []).map(Number);
  if (b === undefined || a === 0) return document.body.classList.contains("vscode-light") ? "#ffffff" : "#000000";
  return "#" + [r, g, b].map((c) => Math.round(c).toString(16).padStart(2, "0")).join("");
}

/** Colors `row`: its text `label`, or all of it with `fill`. Text stays readable either way. */
export function paint(row, label, color, fill) {
  if (!color) return;
  row.classList.remove("colored"); // the account's automatic color
  if (fill) {
    row.classList.add("filled");
    row.style.background = color;
    row.style.color = textOn(color);
  } else {
    label.style.color = readableOn(color, background());
  }
}

/** Opens the picker below the row of `anchor`; `onPick` gets a color, or undefined to remove it. */
export function pickColor(anchor, name, current, onPick, onClose) {
  const box = document.getElementById("colors");
  const add = (tag, label) => {
    const node = document.createElement(tag);
    node.title = label;
    node.setAttribute("aria-label", label);
    box.append(node);
    return node;
  };
  const outside = (e) => {
    if (!box.contains(e.target)) close(false);
  };
  const keys = (e) => {
    if (e.key === "Escape") close(true);
  };
  const close = (refocus) => {
    document.removeEventListener("mousedown", outside, true);
    box.removeEventListener("keydown", keys);
    box.classList.add("hidden");
    onClose(refocus);
  };
  const pick = (color) => {
    onPick(color);
    close(true);
  };

  box.replaceChildren();
  box.setAttribute("aria-label", `Color of ${name}`);
  for (const [label, color] of SWATCHES) {
    const swatch = add("button", label);
    swatch.className = "swatch";
    swatch.style.background = color;
    swatch.setAttribute("aria-pressed", String(color === current));
    swatch.addEventListener("click", () => pick(color));
  }
  const custom = add("input", "Another color");
  custom.type = "color";
  custom.value = current || SWATCHES[0][1];
  custom.addEventListener("change", () => pick(custom.value));
  const none = add("button", "Remove the color");
  none.className = "chip";
  none.textContent = "None";
  none.addEventListener("click", () => pick(undefined));

  box.classList.remove("hidden");
  const at = anchor.closest(".row").getBoundingClientRect(); // the button itself hides with the pointer
  box.style.top = `${Math.max(0, Math.min(at.bottom, window.innerHeight - box.offsetHeight - 4))}px`;
  document.addEventListener("mousedown", outside, true);
  box.addEventListener("keydown", keys);
  box.firstChild.focus();
}
