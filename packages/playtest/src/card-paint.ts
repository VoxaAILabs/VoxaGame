import { decodeStandardPngRgba } from "./png.js";
import type { CssRectTuple } from "./ui-layout-audit.js";

/** Only the host can convert decoded source candidates into rendered evidence. */
export type CardPaint = "painted" | "placeholder" | "unknown";

interface Source {
  kind: "detail" | "flat" | "wire" | "unknown";
  rect: CssRectTuple;
  badge: boolean;
}

interface PaintRegion {
  rect: CssRectTuple;
  masks: CssRectTuple[];
  sources: Source[];
  uncertain: boolean;
}

export interface PaintProbe {
  regions: PaintRegion[];
  size: [number, number];
}

interface CardCandidate {
  element: Element;
  explicit: boolean;
  rect: CssRectTuple;
}

// Serialized into the page for both cheap discovery and the full DOM measurement.
function visibleCards(): CardCandidate[] {
  const game = [
    "[data-pm-card]", '[data-pm-surface="card"]', "[data-pm-upgrade-card]", "[data-pm-choice]",
    "[data-pm-shop-item]", "[data-pm-reward]", ".upgrade-card", ".choice-card", ".skill-card",
    ".shop-card", ".reward-card", ".perk-card", ".boon-card", ".relic-card", ".card-option",
    ".result-card", ".settlement-card", ".outcome-card", ".outcome-panel", ".result-panel",
    "[data-pm-outcome] .pm-ui-panel", "[data-pm-outcome] > .panel", "[data-pm-outcome-panel]",
    ".outcome-modal > .panel", ".result-modal > .panel", "[data-pm-settlement]",
  ].join(",");
  const variants = ["upgrade-card", "choice-card", "skill-card", "reward-card", "shop-card",
    "perk-card", "boon-card", "relic-card", "card-option"].map(token => '[class*="' + token + '"]').join(",");
  const generic = '[role="dialog"] button, [role="dialog"] [role="button"], [data-pm-modal] button';
  const skip = '[data-pm-hud], [data-pressmake-start], [data-pressmake-restart], #btn-start, #btn-restart, #btn-hud-restart,' +
    '[data-pm-control="start"], [data-pm-control="restart"], [data-pm-control="pause"], [data-pm-control="resume"], [data-pm-control="mute"]';
  const cards: CardCandidate[] = [];
  for (const element of Array.from(document.querySelectorAll([game, variants, generic].join(","))).slice(0, 512)) {
    if (element.closest(skip)) continue;
    const explicit = element.matches(game);
    if (!explicit && element.closest(game)) continue;
    const box = element.getBoundingClientRect();
    let x = Math.max(0, box.left), y = Math.max(0, box.top);
    let right = Math.min(document.documentElement.clientWidth, box.right);
    let bottom = Math.min(document.documentElement.clientHeight, box.bottom);
    let opacity = 1;
    for (let node: Element | null = element; node && right - x >= 96 && bottom - y >= 56; node = node.parentElement) {
      const st = getComputedStyle(node);
      if (node.hasAttribute("hidden") || st.display === "none" || st.visibility !== "visible" ||
        st.contentVisibility === "hidden" || st.clipPath === "inset(50%)" || st.clip === "rect(0px, 0px, 0px, 0px)") {
        opacity = 0;
        break;
      }
      opacity *= Number(st.opacity);
      if (node === element || (st.overflowX === "visible" && st.overflowY === "visible")) continue;
      const parent = node.getBoundingClientRect();
      if (st.overflowX !== "visible") { x = Math.max(x, parent.left); right = Math.min(right, parent.right); }
      if (st.overflowY !== "visible") { y = Math.max(y, parent.top); bottom = Math.min(bottom, parent.bottom); }
    }
    if (opacity > 0.05 && right - x >= 96 && bottom - y >= 56) {
      cards.push({ element, explicit, rect: [x, y, right - x, bottom - y] });
      if (cards.length === 64) break;
    }
  }
  return cards.filter(a => !cards.some(b => a !== b && a.element.contains(b.element)))
    .sort((a, b) => Number(b.explicit) - Number(a.explicit)).slice(0, 24);
}

export const CARD_CANDIDATES = `(${visibleCards.toString()})()`;
export const HAS_GAME_CARDS = `${CARD_CANDIDATES}.some(card => card.explicit)`;

// Keep original URLs, image bytes and the restoration closure inside the page.
async function hideCardPaint(cards: CardCandidate[], key: string): Promise<PaintProbe> {
  const deadline = performance.now() + 180;
  const size: [number, number] = [document.documentElement.clientWidth, document.documentElement.clientHeight];
  const rect = (r: DOMRect): CssRectTuple => [r.x, r.y, r.width, r.height];
  const cache = new Map<string, Promise<Source["kind"]>>();
  let pixels = 0;
  const inspect = (media: HTMLImageElement | HTMLCanvasElement): Source["kind"] => {
    try {
      const w = media instanceof HTMLImageElement ? media.naturalWidth : media.width;
      const h = media instanceof HTMLImageElement ? media.naturalHeight : media.height;
      if (media instanceof HTMLImageElement && !media.complete) return "unknown";
      if (!w || !h) return media instanceof HTMLImageElement && !media.currentSrc ? "unknown" : "flat";
      if (w > 4096 || h > 4096 || w * h > 4_194_304 || performance.now() > deadline) return "unknown";
      const canvas = document.createElement("canvas");
      canvas.width = Math.min(96, w);
      canvas.height = Math.min(96, h);
      pixels += canvas.width * canvas.height;
      if (pixels > 262144) return "unknown";
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return "unknown";
      ctx.drawImage(media, 0, 0, canvas.width, canvas.height);
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      let visible = 0, variation = 0, first = -1;
      for (let i = 0; i < data.length; i += 4) {
        if (!data[i + 3]) continue;
        visible++;
        if (first < 0) first = i;
        for (let c = 0; c < 4; c++) variation = Math.max(variation, Math.abs(data[i + c]! - data[first + c]!));
      }
      if (!visible || (visible === data.length / 4 && variation === 0)) return "flat";
      return variation >= 24 || visible < data.length / 4 ? "detail" : "unknown";
    } catch { return "unknown"; }
  };
  const decode = async (src: string, media?: HTMLImageElement): Promise<Source["kind"]> => {
    try {
      if (!src || src.length > 524288 || performance.now() > deadline) return "unknown";
      const url = new URL(src, document.baseURI);
      if (url.protocol !== "data:" && (location.origin === "null" || url.origin !== location.origin)) return "unknown";
      if (url.protocol === "data:" && !/^data:image\//i.test(src)) return "unknown";
      if (/\.svg$/i.test(url.pathname)) return "unknown";
      if (/^data:image\/svg\+xml/i.test(src)) {
        const raw = src.slice(src.indexOf(",") + 1);
        const svg = /;base64,/i.test(src) ? atob(raw) : decodeURIComponent(raw);
        if (/\bstroke\s*=/.test(svg) && /fill=["']none["']/.test(svg) && !/fill=["'](?!none)/.test(svg)) return "wire";
        if (/<(?:text|animate|script|image|foreignObject)\b/i.test(svg)) return "unknown";
      }
      if (media) return inspect(media);
      // Browser-side only. No host networking or cross-origin readback.
      const img = new Image();
      img.src = src;
      let timer: number | undefined;
      try {
        return await Promise.race([
          img.decode().then(() => inspect(img), () => img.complete && !img.naturalWidth ? "flat" as const : "unknown" as const),
          new Promise<"unknown">(resolve => { timer = window.setTimeout(() => resolve("unknown"), Math.max(0, deadline - performance.now())); }),
        ]);
      } finally { clearTimeout(timer); }
    } catch { return "unknown"; }
  };
  const pending: Promise<void>[] = [];
  const edits: { node: Element; pseudo: string; property: string; value: string; region: PaintRegion }[] = [];
  let layers = 0;
  const regions = cards.map(({ element, rect: box }) => {
    const region: PaintRegion = { rect: box, masks: [], sources: [], uncertain: false };
    const nodes = [element];
    const descendants = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
    for (let child = descendants.nextNode(); child && nodes.length <= 64; child = descendants.nextNode()) {
      nodes.push(child as Element);
    }
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let t = walker.nextNode(), n = 0; t && n < 32; t = walker.nextNode(), n++) {
      if (!t.nodeValue?.trim()) continue;
      const range = document.createRange();
      range.selectNode(t);
      region.masks.push(rect(range.getBoundingClientRect()));
    }
    if (nodes.length > 64 || element.getAnimations({ subtree: true }).some(a => a.playState === "running")) region.uncertain = true;
    const [x, y, w, h] = box;
    if (![0.25, 0.5, 0.75].some(f => element.contains(document.elementFromPoint(x + w * f, y + h / 2)))) region.uncertain = true;
    for (const node of nodes) {
      if (performance.now() > deadline || layers >= 40 || region.sources.length >= 8) { region.uncertain = true; break; }
      const r = node.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      if (node instanceof SVGElement) {
        if (node.localName === "svg") region.masks.push(rect(r));
        continue;
      }
      const media = node instanceof HTMLImageElement || node instanceof HTMLCanvasElement;
      const add = (kind: Promise<Source["kind"]>, badge: boolean) => {
        const source: Source = { kind: "unknown", rect: rect(r), badge };
        layers++;
        region.sources.push(source);
        pending.push(kind.then(value => { source.kind = value; }));
      };
      if (media && r.width >= 12 && r.height >= 12) {
        add(node instanceof HTMLImageElement ? decode(node.currentSrc || node.src, node) : Promise.resolve(inspect(node)), true);
        edits.push({ node, pseudo: "", property: "visibility", value: "hidden", region });
      }
      for (const pseudo of ["", "::before", "::after"]) {
        const style = getComputedStyle(node, pseudo || null);
        if (pseudo && (style.content === "none" || style.content === "normal")) continue;
        if (style.display === "none" || style.visibility !== "visible" || Number(style.opacity) <= 0.05) continue;
        if (style.maskImage && style.maskImage !== "none") region.uncertain = true;
        for (const property of ["background-image", "border-image-source"]) {
          const image = style.getPropertyValue(property);
          if (!image.includes("url(")) continue;
          if (image.length > 524288 || image.includes("image-set(")) { region.uncertain = true; continue; }
          const stripped = image.replace(/url\("([^"]*)"\)/g, (_, url: string) => {
            if (layers >= 40 || region.sources.length >= 8) { region.uncertain = true; return "none"; }
            if (!cache.has(url)) cache.set(url, decode(url));
            add(cache.get(url)!, node !== element && r.width < w * 0.65 && r.height < h * 0.85);
            return "none";
          });
          if (stripped.includes("url(")) { region.uncertain = true; continue; }
          edits.push({ node, pseudo, property, value: stripped, region });
        }
      }
    }
    return region;
  });
  await Promise.all(pending);
  const tagged = new Map<Element, string>();
  const sheet = new CSSStyleSheet();
  const undo = () => {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet);
    for (const node of tagged.keys()) node.removeAttribute(key);
    Reflect.deleteProperty(window, key);
  };
  Reflect.set(window, key, undo);
  try {
    for (const { node, pseudo, property, value } of edits) {
      if (!tagged.has(node)) {
        tagged.set(node, String(tagged.size));
        node.setAttribute(key, tagged.get(node)!);
      }
      sheet.insertRule("[" + key + '="' + tagged.get(node) + '"]' + pseudo + "{" + property + ":" + value + "!important}");
    }
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    for (const { node, pseudo, property, region } of edits) {
      const current = getComputedStyle(node, pseudo || null).getPropertyValue(property);
      if (property === "visibility" ? current !== "hidden" : current.includes("url(")) region.uncertain = true;
    }
    for (const [index, { element }] of cards.entries()) {
      const before = regions[index]!.rect;
      const after = rect(element.getBoundingClientRect());
      if (after.some((v, i) => Math.abs(v - before[i]!) > 0.5)) regions[index]!.uncertain = true;
    }
    return { regions, size };
  } catch (error) { undo(); throw error; }
}

export const hideCardPaintScript = (key: string) =>
  `(${hideCardPaint.toString()})(${CARD_CANDIDATES},${JSON.stringify(key)})`;

type Bitmap = ReturnType<typeof decodeStandardPngRgba>;

function inside([left, top, width, height]: CssRectTuple, x: number, y: number): boolean {
  return x >= left && x < left + width && y >= top && y < top + height;
}

function compareRegion(region: PaintRegion, [width, height]: PaintProbe["size"], a: Bitmap, b: Bitmap, restored: Bitmap): CardPaint {
  if (region.uncertain || !region.sources.length || region.sources.some(s => s.kind === "unknown")) return "unknown";
  const [left, top, w, h] = region.rect;
  const step = Math.max(1, Math.ceil(Math.max(w, h) / 256));
  const cols = Math.ceil(w / step);
  const rows = Math.ceil(h / step);
  if (!Number.isFinite(cols * rows) || cols <= 0 || rows <= 0) return "unknown";
  const detail = region.sources.filter(s => s.kind === "detail");
  const line = new Int32Array(cols).fill(-1);
  let changed = 0, edges = 0, border = 0, middle = 0, badge = 0, usable = 0, faint = 0;
  const tones = new Set<number>();
  const sides = new Set<number>();
  const delta = (v: number, u: number) => Math.max(
    Math.abs((v >> 16) - (u >> 16)), Math.abs(((v >> 8) & 255) - ((u >> 8) & 255)), Math.abs((v & 255) - (u & 255)),
  );
  const color = (image: Bitmap, pixel: number) => {
    const i = pixel * image.channels;
    return (image.pixels[i]! << 16) | (image.pixels[i + 1]! << 8) | image.pixels[i + 2]!;
  };
  for (let row = 0; row < rows; row++) {
    let previous = -1;
    for (let col = 0; col < cols; col++) {
      const x = left + (col + 0.5) * step, y = top + (row + 0.5) * step;
      if (x < 0 || y < 0 || x >= width || y >= height) continue;
      const pixel = Math.floor(y * a.height / height) * a.width + Math.floor(x * a.width / width);
      const original = color(a, pixel);
      if (delta(original, color(restored, pixel)) > 3) return "unknown";
      let current = -1;
      if (!region.masks.some(mask => inside(mask, x, y))) {
        usable++;
        current = -2;
        const difference = delta(original, color(b, pixel));
        // Hiding a covered badge can rerasterize distant rounded corners. Attribute even faint changes to a source.
        const changedInDetail = difference > 0 && detail.some(s => inside(s.rect, x, y));
        if (changedInDetail && difference <= 12) faint++;
        else if (changedInDetail) {
          changed++;
          current = original;
          tones.add(original & 0xe0e0e0);
          if (detail.some(s => s.badge && inside(s.rect, x, y))) badge++;
          const u = (x - left) / w, v = (y - top) / h;
          if (u < .12 || u > .88 || v < .12 || v > .88) {
            border++;
            sides.add(u < .12 ? 0 : u > .88 ? 1 : v < .12 ? 2 : 3);
          } else if (u > .25 && u < .75 && v > .25 && v < .75) middle++;
        }
      }
      // Count interior contours, never label holes or the outside edge of a solid rectangle.
      for (const neighbor of [previous, line[col]!]) {
        if (current === -1 || neighbor === -1 || current === neighbor) continue;
        if (current < 0 || neighbor < 0 || delta(current, neighbor) >= 24) edges++;
      }
      previous = current;
      line[col] = current;
    }
  }
  if (usable < 100) return "unknown";
  if (!detail.length) return region.sources.some(s => s.kind === "flat") ? "placeholder" : "unknown";
  if (!changed) return faint ? "unknown" : "placeholder"; // Fully obscured decoration.
  const frame = sides.size >= 3 && border >= 24 && border > 3 * middle && edges >= 12;
  const illustration = changed >= usable * .12 && middle >= 32 && (edges >= 32 || tones.size >= 12);
  if (frame || illustration || (badge >= 36 && edges >= 12)) return "painted";
  return "unknown";
}

/** Batch-decode once per state. A drifting or inconclusive crop can neither pass nor fail the card. */
export function verifyCardPaint(probe: PaintProbe, original: Buffer, hidden: Buffer, restored: Buffer): CardPaint[] {
  const unknown = () => probe.regions.map((): CardPaint => "unknown");
  try {
    if (probe.regions.length > 24 || probe.size.some(v => !(v > 0 && v <= 8192))) return unknown();
    const images = [original, hidden, restored];
    if (images.some(png => png.length > 24_000_000 || png.readUInt32BE(16) * png.readUInt32BE(20) > 8_388_608)) return unknown();
    const a = decodeStandardPngRgba(original), b = decodeStandardPngRgba(hidden), c = decodeStandardPngRgba(restored);
    if ([b, c].some(image => image.width !== a.width || image.height !== a.height)) return unknown();
    return probe.regions.map(region => compareRegion(region, probe.size, a, b, c));
  } catch { return unknown(); }
}
