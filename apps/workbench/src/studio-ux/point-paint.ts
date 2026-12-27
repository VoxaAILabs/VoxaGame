import { COLOR_LEXICON } from "@pressmake/protocol";
import { tr } from "../i18n/runtime-locale.js";

const colors = COLOR_LEXICON.map(([pattern, hex]) => ({
  match: new RegExp("^(?:" + pattern.source + ")$", "i"), hex,
}));

const palette = [
  ["#ef4444", "红色", "red"], ["#facc15", "黄色", "yellow"], ["#22c55e", "绿色", "green"],
  ["#3b82f6", "蓝色", "blue"], ["#a855f7", "紫色", "purple"],
] as const;

export function pointPaintLabel(hex: string): string {
  const color = palette.find(([key]) => key === hex.toLowerCase());
  return color ? tr(color[1], color[2]) : hex;
}

// A brightness modifier is applied to the entire named shade. Never match a
// substring or strip qualifiers from a compound request.
export function pointPaintValue(phrase: string): string | undefined {
  const value = phrase.replace(/^(?:(?:颜色|色调|涂装|材质)?\s*(?:改成|改为|换成|涂成|染成|设为|设成)|(?:make|set(?: color to)?)\s+)\s*/i, "");
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  if (/^#[0-9a-f]{3}$/i.test(value)) return "#" + [...value.slice(1)].map(c => c + c).join("");
  const base = value.replace(/^(?:亮|bright\s+)/i, "");
  if (base.startsWith("磨砂")) return undefined;
  const color = colors.find(({ match }) => match.test(base) ||
    (base.endsWith("色") && match.test(base.slice(0, -1))));
  if (!color || base === value) return color?.hex;
  return color.hex.replace(/[0-9a-f]{2}/gi, pair =>
    Math.round(parseInt(pair, 16) * 0.76 + 255 * 0.24).toString(16).padStart(2, "0"));
}

export function createPointPaintPicker(opts: {
  original: string;
  inserted?: string;
  input: HTMLTextAreaElement;
  setText: (text: string, hex: string) => void;
  signal: AbortSignal;
}): HTMLElement {
  const row = document.createElement("div");
  row.className = "pm-point-paint";
  const caption = document.createElement("span");
  caption.textContent = tr("底色", "Paint");
  const picker = document.createElement("input");
  picker.type = "color";
  picker.setAttribute("aria-label", tr("自选材质底色", "Choose material color"));
  picker.title = tr("自选颜色", "Custom color");
  const value = document.createElement("span");
  const hint = document.createElement("span");
  hint.className = "pm-point-paint-hint";
  const swatches: HTMLButtonElement[] = [];
  let inserted = opts.inserted;
  const refresh = () => {
    const draft = opts.input.value.trim();
    const preview = pointPaintValue(draft);
    picker.value = preview ?? opts.original;
    value.textContent = pointPaintLabel(picker.value);
    value.title = picker.value;
    const locked = Boolean(draft && opts.input.value !== inserted);
    swatches.forEach((button, i) => {
      button.disabled = locked;
      button.setAttribute("aria-pressed", String(palette[i]![0] === picker.value));
    });
    picker.disabled = locked;
    hint.textContent = locked && !preview
      ? tr("保留原话，清空后可选色", "Clear your draft to pick a color")
      : tr("发送后看舞台，可撤销", "Send to preview · Undo available");
  };
  const choose = (hex: string) => {
    if (opts.signal.aborted || (opts.input.value.trim() && opts.input.value !== inserted)) return;
    inserted = tr("改成", "Set color to ") + pointPaintLabel(hex);
    opts.setText(inserted, hex);
    refresh();
  };
  row.append(caption);
  for (const [hex] of palette) {
    const swatch = document.createElement("button");
    swatch.type = "button";
    swatch.style.backgroundColor = hex;
    swatch.title = tr("选择底色 ", "Select color ") + pointPaintLabel(hex);
    swatch.setAttribute("aria-label", swatch.title);
    swatch.addEventListener("click", () => choose(hex));
    swatches.push(swatch);
    row.append(swatch);
  }
  picker.addEventListener("change", () => choose(picker.value));
  row.append(picker, value, hint);
  opts.input.addEventListener("input", () => {
    inserted = undefined;
    refresh();
  }, { signal: opts.signal });
  refresh();
  return row;
}
