import * as THREE from "three";
import type { LiveryId } from "./types.ts";

export interface LiveryPalette {
  readonly id: LiveryId;
  readonly baseHex: string;
  readonly stripeHex: string;
  readonly accentHex: string;
  readonly swatchHex: string;
  readonly coilHex: number;
  readonly rimHex: number;
  readonly caliperHex: number;
  readonly reservoirHex: number;
}

export const LIVERIES: Record<LiveryId, LiveryPalette> = {
  chalk: {
    id: "chalk",
    baseHex: "#e4dfd3",
    stripeHex: "#d64222",
    accentHex: "#21272e",
    swatchHex: "#e4dfd3",
    coilHex: 0xffd200,
    rimHex: 0xd9a42a,
    caliperHex: 0xe2261e,
    reservoirHex: 0xcc221a,
  },
  rust: {
    id: "rust",
    baseHex: "#b04a2a",
    stripeHex: "#24272c",
    accentHex: "#f0ba48",
    swatchHex: "#b04a2a",
    coilHex: 0xffe018,
    rimHex: 0xa48056,
    caliperHex: 0xffb218,
    reservoirHex: 0xc9251a,
  },
  cobalt: {
    id: "cobalt",
    baseHex: "#26568a",
    stripeHex: "#eceff2",
    accentHex: "#ef662a",
    swatchHex: "#26568a",
    coilHex: 0xd8ff1a,
    rimHex: 0xc9d2da,
    caliperHex: 0xf03c20,
    reservoirHex: 0xd42c22,
  },
  gold: {
    id: "gold",
    baseHex: "#d49824",
    stripeHex: "#1c2026",
    accentHex: "#e6eaec",
    swatchHex: "#d49824",
    coilHex: 0xff4418,
    rimHex: 0x434a54,
    caliperHex: 0xffcf18,
    reservoirHex: 0xd83218,
  },
};

export const LIVERY_ORDER: readonly LiveryId[] = ["chalk", "rust", "cobalt", "gold"];

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("2D canvas context unavailable");
  return [canvas, ctx];
}

function seededRand(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * Generates bead-blasted matte-satin Dakar/NASA industrial armor metal textures
 * (NO plank or corrugated-wall streaks!) with fine powder-coat micro-grain,
 * clean diagonal rally striping, recessed CNC panel seams, corner hex bolts,
 * realistic edge-chipping metal wear, lower canyon mud splatter, and optional AX-08 stencil.
 */
export function createArmorTextureSet(palette: LiveryPalette, includeStencil = true): {
  map: THREE.CanvasTexture;
  roughnessMap: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
} {
  const size = 1024;
  const [c, ctx] = makeCanvas(size, size);
  const [rc, rctx] = makeCanvas(size, size);
  const [bc, bctx] = makeCanvas(size, size);
  const rng = seededRand(8188 + palette.id.charCodeAt(0) * 137);

  // Base bead-blasted industrial armor coat
  ctx.fillStyle = palette.baseHex;
  ctx.fillRect(0, 0, size, size);

  rctx.fillStyle = "#7a7a7a";
  rctx.fillRect(0, 0, size, size);

  bctx.fillStyle = "#808080";
  bctx.fillRect(0, 0, size, size);

  // Fine isotropic powder-coat micro-speckle (zero horizontal wood/plank lines!)
  for (let i = 0; i < 6500; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const d = 1 + rng() * 3.2;
    ctx.fillStyle = rng() > 0.5 ? "rgba(255,252,246,0.032)" : "rgba(18,22,26,0.038)";
    ctx.fillRect(x, y, d, d);
    rctx.fillStyle = rng() > 0.5 ? "rgba(210,210,210,0.06)" : "rgba(65,65,65,0.06)";
    rctx.fillRect(x, y, d * 1.4, d * 1.4);
  }

  // Subtle broad tonal armor-plate patina shading
  for (let i = 0; i < 65; i++) {
    const cx = rng() * size;
    const cy = rng() * size;
    const rad = 55 + rng() * 140;
    const g = ctx.createRadialGradient(cx, cy, 4, cx, cy, rad);
    g.addColorStop(0, rng() > 0.5 ? "rgba(255,255,255,0.025)" : "rgba(24,20,16,0.035)");
    g.addColorStop(1, "rgba(0,0,0,0)");
    ctx.fillStyle = g;
    ctx.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
  }

  // Crisp Dakar diagonal livery band (only on lower-mid flank)
  ctx.save();
  ctx.fillStyle = palette.stripeHex;
  ctx.beginPath();
  ctx.moveTo(0, size * 0.64);
  ctx.lineTo(size, size * 0.44);
  ctx.lineTo(size, size * 0.57);
  ctx.lineTo(0, size * 0.77);
  ctx.closePath();
  ctx.fill();

  ctx.fillStyle = palette.accentHex;
  ctx.beginPath();
  ctx.moveTo(0, size * 0.785);
  ctx.lineTo(size, size * 0.585);
  ctx.lineTo(size, size * 0.61);
  ctx.lineTo(0, size * 0.81);
  ctx.closePath();
  ctx.fill();
  ctx.restore();

  // Clean CNC recessed panel border & subtle bevel (minimal, crisp — no cluttered grid)
  const seamsX = [256, 768];
  const seamsY = [512];
  ctx.lineWidth = 2.5;
  bctx.lineWidth = 3.5;
  for (const sx of seamsX) {
    ctx.strokeStyle = "rgba(18,22,26,0.44)";
    ctx.beginPath();
    ctx.moveTo(sx, 0);
    ctx.lineTo(sx, size);
    ctx.stroke();
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.beginPath();
    ctx.moveTo(sx + 2.5, 0);
    ctx.lineTo(sx + 2.5, size);
    ctx.stroke();
    bctx.strokeStyle = "#323232";
    bctx.beginPath();
    bctx.moveTo(sx, 0);
    bctx.lineTo(sx, size);
    bctx.stroke();
  }
  for (const sy of seamsY) {
    ctx.strokeStyle = "rgba(18,22,26,0.44)";
    ctx.beginPath();
    ctx.moveTo(0, sy);
    ctx.lineTo(size, sy);
    ctx.stroke();
    ctx.strokeStyle = "rgba(255,255,255,0.2)";
    ctx.beginPath();
    ctx.moveTo(0, sy + 2.5);
    ctx.lineTo(size, sy + 2.5);
    ctx.stroke();
    bctx.strokeStyle = "#323232";
    bctx.beginPath();
    bctx.moveTo(0, sy);
    bctx.lineTo(size, sy);
    bctx.stroke();
  }

  // Precision machined corner hex-bolts along panel intersections
  for (const bx of [24, 238, 274, 750, 786, 1000]) {
    for (const by of [28, 492, 532, 996]) {
      ctx.fillStyle = "rgba(26,30,36,0.65)";
      ctx.beginPath();
      ctx.arc(bx, by, 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = "rgba(255,255,255,0.45)";
      ctx.beginPath();
      ctx.arc(bx - 1.2, by - 1.2, 1.8, 0, Math.PI * 2);
      ctx.fill();
      bctx.fillStyle = "#e6e6e6";
      bctx.beginPath();
      bctx.arc(bx, by, 4.2, 0, Math.PI * 2);
      bctx.fill();
    }
  }

  // Crisp metallic edge-chipping wear near bottom sill & seams
  for (let i = 0; i < 180; i++) {
    const x = rng() * size;
    const y = size * 0.72 + rng() * size * 0.28;
    const w = 3 + rng() * 14;
    const h = 2 + rng() * 6;
    ctx.fillStyle = rng() > 0.4 ? "rgba(84,90,98,0.52)" : "rgba(196,204,212,0.45)";
    ctx.fillRect(x, y, w, h);
    rctx.fillStyle = "#2b2b2b";
    rctx.fillRect(x, y, w, h);
  }

  // Realistic red-canyon mud splatter dots kicked up along bottom 26% of hull
  const mudGrad = ctx.createLinearGradient(0, size * 0.78, 0, size);
  mudGrad.addColorStop(0, "rgba(116, 62, 34, 0)");
  mudGrad.addColorStop(0.65, "rgba(104, 54, 30, 0.28)");
  mudGrad.addColorStop(1, "rgba(78, 42, 24, 0.56)");
  ctx.fillStyle = mudGrad;
  ctx.fillRect(0, size * 0.78, size, size * 0.22);

  for (let i = 0; i < 420; i++) {
    const mx = rng() * size;
    const my = size * (0.7 + Math.pow(rng(), 0.7) * 0.3);
    const mr = 1.5 + rng() * 7.5;
    ctx.fillStyle = rng() > 0.35 ? "rgba(102, 54, 30, 0.42)" : "rgba(136, 76, 44, 0.32)";
    ctx.beginPath();
    ctx.ellipse(mx, my, mr * 1.3, mr * 0.85, (rng() - 0.5) * 0.6, 0, Math.PI * 2);
    ctx.fill();
    rctx.fillStyle = "rgba(248,248,248,0.65)";
    rctx.beginPath();
    rctx.arc(mx, my, mr, 0, Math.PI * 2);
    rctx.fill();
  }

  // Crisp AX-08 motorsport stencil (ONLY on dedicated side armor decal plates!)
  if (includeStencil) {
    ctx.save();
    ctx.fillStyle = palette.id === "cobalt" || palette.id === "rust" ? "#f4efe6" : "#181e25";
    ctx.font = "900 132px 'Arial Black', Impact, sans-serif";
    ctx.fillText("AX-08", 276, 362);
    ctx.font = "800 30px 'SF Mono', Menlo, monospace";
    ctx.fillStyle = palette.id === "cobalt" || palette.id === "rust" ? "rgba(244,239,230,0.85)" : "rgba(24,30,37,0.82)";
    ctx.fillText("6X6 LONG-TRAVEL // EXPEDITION", 282, 416);
    ctx.fillText("STROKE 980MM // LOCK-DIFF", 282, 454);
    ctx.restore();
  }

  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.anisotropy = 8;

  const roughnessMap = new THREE.CanvasTexture(rc);
  roughnessMap.wrapS = THREE.RepeatWrapping;
  roughnessMap.wrapT = THREE.RepeatWrapping;
  roughnessMap.anisotropy = 4;

  const bumpMap = new THREE.CanvasTexture(bc);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.anisotropy = 4;

  return { map, roughnessMap, bumpMap };
}

/**
 * Generates perforated dark steel radiator cooling mesh texture for rear engine bay.
 */
export function createCoolingMeshTexture(): THREE.CanvasTexture {
  const size = 256;
  const [c, ctx] = makeCanvas(size, size);
  ctx.fillStyle = "#121519";
  ctx.fillRect(0, 0, size, size);

  ctx.strokeStyle = "#363d46";
  ctx.lineWidth = 3;
  const step = 16;
  for (let i = -size; i < size * 2; i += step) {
    ctx.beginPath();
    ctx.moveTo(i, 0);
    ctx.lineTo(i + size, size);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(i, size);
    ctx.lineTo(i + size, 0);
    ctx.stroke();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 2);
  return tex;
}

/**
 * Generates slotted & cross-drilled ventilated brake rotor metallic texture.
 */
export function createBrakeRotorTexture(): THREE.CanvasTexture {
  const size = 256;
  const [c, ctx] = makeCanvas(size, size);
  const cx = size / 2;
  const cy = size / 2;

  ctx.fillStyle = "#9da5b0";
  ctx.fillRect(0, 0, size, size);

  // Concentric brushed lathe scoring
  for (let r = 34; r < 124; r += 3) {
    ctx.strokeStyle = r % 6 === 0 ? "rgba(255,255,255,0.16)" : "rgba(25,28,34,0.18)";
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  // Swept performance cooling slots + cross-drilled ventilation holes
  ctx.strokeStyle = "#22262c";
  ctx.lineWidth = 3.5;
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * Math.PI * 2;
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * 52, cy + Math.sin(a) * 52);
    ctx.lineTo(cx + Math.cos(a + 0.22) * 116, cy + Math.sin(a + 0.22) * 116);
    ctx.stroke();
  }
  ctx.fillStyle = "#181b20";
  ctx.beginPath();
  ctx.arc(cx, cy, 42, 0, Math.PI * 2);
  ctx.fill();

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Generates deep vulcanized knobby mud-terrain rubber tread + sidewall bump texture.
 */
export function createTireTreadTexture(): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const w = 512;
  const h = 512;
  const [c, ctx] = makeCanvas(w, h);
  const [bc, bctx] = makeCanvas(w, h);
  const rng = seededRand(4411);

  ctx.fillStyle = "#181a1d";
  ctx.fillRect(0, 0, w, h);
  bctx.fillStyle = "#1c1c1c";
  bctx.fillRect(0, 0, w, h);

  // Subtle dusty terracotta clay seated deep inside tread voids
  for (let i = 0; i < 1100; i++) {
    ctx.fillStyle = rng() > 0.45 ? "rgba(138, 78, 46, 0.17)" : "rgba(20,22,24,0.24)";
    ctx.fillRect(rng() * w, rng() * h, 4 + rng() * 14, 3 + rng() * 10);
  }

  // Aggressive herringbone mud-terrain chevron tread blocks
  const rows = 14;
  const rowH = h / rows;
  for (let r = 0; r < rows; r++) {
    const y = r * rowH;
    ctx.fillStyle = "#26292e";
    bctx.fillStyle = "#ececec";
    ctx.beginPath();
    ctx.moveTo(16, y + 5);
    ctx.lineTo(238, y + rowH * 0.44);
    ctx.lineTo(228, y + rowH * 0.88);
    ctx.lineTo(14, y + rowH * 0.52);
    ctx.closePath();
    ctx.fill();

    bctx.beginPath();
    bctx.moveTo(16, y + 5);
    bctx.lineTo(238, y + rowH * 0.44);
    bctx.lineTo(228, y + rowH * 0.88);
    bctx.lineTo(14, y + rowH * 0.52);
    bctx.closePath();
    bctx.fill();

    const y2 = (y + rowH * 0.5) % h;
    ctx.beginPath();
    ctx.moveTo(w - 16, y2 + 5);
    ctx.lineTo(w - 238, y2 + rowH * 0.44);
    ctx.lineTo(w - 228, y2 + rowH * 0.88);
    ctx.lineTo(w - 14, y2 + rowH * 0.52);
    ctx.closePath();
    ctx.fill();

    bctx.beginPath();
    bctx.moveTo(w - 16, y2 + 5);
    bctx.lineTo(w - 238, y2 + rowH * 0.44);
    bctx.lineTo(w - 228, y2 + rowH * 0.88);
    bctx.lineTo(w - 14, y2 + rowH * 0.52);
    bctx.closePath();
    bctx.fill();
  }

  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(1, 3);
  map.anisotropy = 8;

  const bumpMap = new THREE.CanvasTexture(bc);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(1, 3);
  bumpMap.anisotropy = 8;

  return { map, bumpMap };
}

/**
 * Generates weathered canyon timber plank texture for corduroy logs, seesaw deck, and mega-jump ramp.
 */
export function createTimberTexture(): { map: THREE.CanvasTexture; bumpMap: THREE.CanvasTexture } {
  const w = 512;
  const h = 512;
  const [c, ctx] = makeCanvas(w, h);
  const [bc, bctx] = makeCanvas(w, h);
  const rng = seededRand(9921);

  ctx.fillStyle = "#6c4e36";
  ctx.fillRect(0, 0, w, h);
  bctx.fillStyle = "#808080";
  bctx.fillRect(0, 0, w, h);

  for (let i = 0; i < 680; i++) {
    const y = rng() * h;
    ctx.fillStyle = rng() > 0.5 ? "rgba(155,118,84,0.22)" : "rgba(42,27,16,0.28)";
    ctx.fillRect(0, y, w, 1 + rng() * 3.5);
    bctx.fillStyle = rng() > 0.5 ? "rgba(210,210,210,0.22)" : "rgba(45,45,45,0.25)";
    bctx.fillRect(0, y, w, 1 + rng() * 2.5);
  }
  for (let p = 0; p < 4; p++) {
    const py = p * 128;
    ctx.fillStyle = "rgba(24,15,9,0.68)";
    ctx.fillRect(0, py, w, 5);
    bctx.fillStyle = "#141414";
    bctx.fillRect(0, py, w, 6);
  }
  for (let p = 0; p < 4; p++) {
    const cy = p * 128 + 64;
    for (const bx of [36, w - 36]) {
      ctx.fillStyle = "#2b2e33";
      ctx.beginPath();
      ctx.arc(bx, cy, 7, 0, Math.PI * 2);
      ctx.fill();
      bctx.fillStyle = "#ececec";
      bctx.beginPath();
      bctx.arc(bx, cy, 7, 0, Math.PI * 2);
      bctx.fill();
    }
  }

  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.anisotropy = 8;

  const bumpMap = new THREE.CanvasTexture(bc);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.anisotropy = 4;

  return { map, bumpMap };
}

/**
 * Generates weathered desert canvas texture with fabric weave & soft folds for Dakar Bivouac canopy.
 */
export function createCanvasTentTexture(): THREE.CanvasTexture {
  const size = 512;
  const [c, ctx] = makeCanvas(size, size);
  const rng = seededRand(2424);

  ctx.fillStyle = "#c2ab86";
  ctx.fillRect(0, 0, size, size);

  // Subtle sun-bleached tan canvas stripes & stitched seams
  for (let x = 0; x < size; x += 64) {
    const g = ctx.createLinearGradient(x, 0, x + 64, 0);
    g.addColorStop(0, "rgba(75,55,34,0.16)");
    g.addColorStop(0.5, "rgba(255,246,225,0.12)");
    g.addColorStop(1, "rgba(75,55,34,0.16)");
    ctx.fillStyle = g;
    ctx.fillRect(x, 0, 64, size);
  }
  for (let i = 0; i < 2400; i++) {
    ctx.fillStyle = rng() > 0.5 ? "rgba(62,48,32,0.08)" : "rgba(245,235,212,0.08)";
    ctx.fillRect(rng() * size, rng() * size, 3 + rng() * 8, 2);
  }
  // Safety terracotta Dakar expedition accent stripe along canopy hem
  ctx.fillStyle = "#c44424";
  ctx.fillRect(0, size - 48, size, 28);
  ctx.fillStyle = "#262b31";
  ctx.fillRect(0, size - 16, size, 16);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return tex;
}

/**
 * Generates weathered concrete service bay slab texture.
 */
export function createServicePadTexture(): THREE.CanvasTexture {
  const w = 512;
  const h = 512;
  const [c, ctx] = makeCanvas(w, h);
  const rng = seededRand(3141);

  ctx.fillStyle = "#7a7368";
  ctx.fillRect(0, 0, w, h);

  for (let i = 0; i < 1600; i++) {
    ctx.fillStyle = rng() > 0.5 ? "rgba(182,140,100,0.12)" : "rgba(48,44,40,0.14)";
    ctx.fillRect(rng() * w, rng() * h, 2 + rng() * 14, 2 + rng() * 14);
  }

  ctx.strokeStyle = "rgba(38,34,30,0.55)";
  ctx.lineWidth = 4;
  ctx.strokeRect(18, 18, w - 36, h - 36);
  ctx.beginPath();
  ctx.moveTo(w / 2, 18);
  ctx.lineTo(w / 2, h - 18);
  ctx.moveTo(18, h / 2);
  ctx.lineTo(w - 18, h / 2);
  ctx.stroke();

  ctx.save();
  ctx.strokeStyle = "rgba(232, 162, 42, 0.78)";
  ctx.lineWidth = 14;
  ctx.setLineDash([28, 22]);
  ctx.strokeRect(42, 42, w - 84, h - 84);
  ctx.restore();

  ctx.fillStyle = "rgba(238, 178, 58, 0.72)";
  ctx.fillRect(w / 2 - 44, h / 2 - 14, 88, 28);
  ctx.fillRect(w / 2 - 14, h / 2 - 44, 28, 88);

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

/**
 * Generates weathered expedition gantry rally banner texture (re-drawable for zh-CN / en hot-switch).
 */
export function drawGantryBanner(
  canvas: HTMLCanvasElement,
  primary: string,
  secondary: string,
  accentColor: string,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;

  ctx.fillStyle = "#1c2026";
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = "rgba(255,255,255,0.04)";
  ctx.fillRect(0, 0, w, h * 0.45);
  ctx.fillStyle = accentColor;
  ctx.fillRect(0, 0, w, 12);
  ctx.fillRect(0, h - 12, w, 12);

  ctx.fillStyle = accentColor;
  for (let i = 0; i < 3; i++) {
    const ox = 22 + i * 26;
    ctx.beginPath();
    ctx.moveTo(ox, 22);
    ctx.lineTo(ox + 16, 22);
    ctx.lineTo(ox + 30, h / 2);
    ctx.lineTo(ox + 16, h - 22);
    ctx.lineTo(ox, h - 22);
    ctx.lineTo(ox + 14, h / 2);
    ctx.closePath();
    ctx.fill();

    const rx = w - 22 - i * 26;
    ctx.beginPath();
    ctx.moveTo(rx, 22);
    ctx.lineTo(rx - 16, 22);
    ctx.lineTo(rx - 30, h / 2);
    ctx.lineTo(rx - 16, h - 22);
    ctx.lineTo(rx, h - 22);
    ctx.lineTo(rx - 14, h / 2);
    ctx.closePath();
    ctx.fill();
  }

  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = "#f5efe2";
  ctx.font = "900 56px system-ui, -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText(primary, w / 2, h * 0.43);

  ctx.fillStyle = accentColor;
  ctx.font = "700 28px system-ui, -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText(secondary, w / 2, h * 0.76);
}

/**
 * Multi-frequency organic fractal cloud puff texture (FBM soft alpha — NO hard circles or flashlight beams!).
 */
export function createDustCloudTexture(): THREE.CanvasTexture {
  const size = 128;
  const [c, ctx] = makeCanvas(size, size);
  const rng = seededRand(9021);

  ctx.clearRect(0, 0, size, size);
  // Layer 26 offset turbulent soft lobes to build a realistic billowing canyon dust cloud silhouette!
  for (let i = 0; i < 26; i++) {
    const ang = rng() * Math.PI * 2;
    const dist = Math.pow(rng(), 0.75) * 24;
    const x = size * 0.5 + Math.cos(ang) * dist;
    const y = size * 0.5 + Math.sin(ang) * dist;
    const rad = 16 + rng() * 24;
    const shade = Math.round(215 + rng() * 40);
    const alpha = 0.09 + rng() * 0.14;
    const g = ctx.createRadialGradient(x, y, 2, x, y, rad);
    g.addColorStop(0, `rgba(${shade},${shade - 6},${shade - 14},${alpha})`);
    g.addColorStop(0.55, `rgba(${shade - 12},${shade - 18},${shade - 26},${alpha * 0.5})`);
    g.addColorStop(1, "rgba(200,190,180,0)");
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x, y, rad, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Granular crisp water-droplet splash burst sprite texture (ZERO milky fog clouds!).
 */
export function createWaterSplashTexture(): THREE.CanvasTexture {
  const size = 128;
  const [c, ctx] = makeCanvas(size, size);
  const rng = seededRand(5123);

  ctx.clearRect(0, 0, size, size);
  // Core frothy burst
  const core = ctx.createRadialGradient(64, 64, 2, 64, 64, 34);
  core.addColorStop(0, "rgba(240,254,255,0.82)");
  core.addColorStop(0.45, "rgba(182,244,246,0.34)");
  core.addColorStop(1, "rgba(140,230,235,0)");
  ctx.fillStyle = core;
  ctx.fillRect(0, 0, size, size);

  // 42 crisp scattered splash droplets around the burst!
  for (let i = 0; i < 42; i++) {
    const ang = rng() * Math.PI * 2;
    const dist = 10 + Math.pow(rng(), 0.7) * 46;
    const x = 64 + Math.cos(ang) * dist;
    const y = 64 + Math.sin(ang) * dist;
    const r = 1.6 + rng() * 4.4;
    ctx.fillStyle = rng() > 0.35 ? "rgba(248,255,255,0.92)" : "rgba(160,242,245,0.78)";
    ctx.beginPath();
    ctx.ellipse(x, y, r * 1.35, r * 0.85, ang, 0, Math.PI * 2);
    ctx.fill();
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * Tire-rut tread imprint alpha texture so dirt tracks have soft feathered edges & subtle knobby tread marks!
 */
export function createTireRutTexture(): THREE.CanvasTexture {
  const w = 128;
  const h = 128;
  const [c, ctx] = makeCanvas(w, h);
  ctx.clearRect(0, 0, w, h);

  // Soft lateral feathered dark track body
  const grad = ctx.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, "rgba(28, 16, 10, 0)");
  grad.addColorStop(0.18, "rgba(28, 16, 10, 0.58)");
  grad.addColorStop(0.5, "rgba(22, 13, 8, 0.42)");
  grad.addColorStop(0.82, "rgba(28, 16, 10, 0.58)");
  grad.addColorStop(1, "rgba(28, 16, 10, 0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Staggered chevron tread impressions
  ctx.fillStyle = "rgba(18, 10, 6, 0.75)";
  for (let y = 8; y < h; y += 22) {
    ctx.fillRect(20, y, 36, 9);
    ctx.fillRect(w - 56, y + 11, 36, 9);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/**
 * Generates high-frequency gravel, cracked dry red clay & sunlit weathered sandstone detail textures
 * for crisp canyon terrain micro-relief and realistic natural boulders!
 */
export function createCanyonRockTexture(forBoulder = false): {
  map: THREE.CanvasTexture;
  bumpMap: THREE.CanvasTexture;
} {
  const size = 512;
  const [c, ctx] = makeCanvas(size, size);
  const [bc, bctx] = makeCanvas(size, size);
  const rng = seededRand(forBoulder ? 7321 : 6123);

  // Sunlit Moab sandstone warm ochre-terracotta (NEVER dark wine-red chocolate!)
  ctx.fillStyle = forBoulder ? "#be7a50" : "#9c5e3c";
  ctx.fillRect(0, 0, size, size);
  bctx.fillStyle = "#808080";
  bctx.fillRect(0, 0, size, size);

  // Subtle organic diagonal/layered sedimentary rock veins (gentle & natural, no hard zebra bars)
  for (let y = 0; y < size; y += 10) {
    const wave = Math.sin(y * 0.055 + rng() * 0.8) * 0.5 + Math.sin(y * 0.14) * 0.3;
    const alpha = 0.05 + Math.abs(wave) * 0.1;
    ctx.fillStyle = wave > 0 ? `rgba(226, 164, 108, ${alpha})` : `rgba(98, 52, 32, ${alpha})`;
    ctx.fillRect(0, y, size, 6 + rng() * 9);
    bctx.fillStyle = wave > 0 ? "rgba(205,205,205,0.18)" : "rgba(48,48,48,0.2)";
    bctx.fillRect(0, y, size, 5 + rng() * 8);
  }

  // Dense high-frequency pebbles, quartz grit & mineral pores!
  for (let i = 0; i < 6200; i++) {
    const x = rng() * size;
    const y = rng() * size;
    const r = 1 + rng() * 4.5;
    const bright = rng() > 0.48;
    ctx.fillStyle = bright ? "rgba(232, 186, 138, 0.24)" : "rgba(62, 34, 20, 0.24)";
    ctx.fillRect(x, y, r * 1.25, r);
    bctx.fillStyle = bright ? "rgba(245,245,245,0.34)" : "rgba(22,22,22,0.36)";
    bctx.fillRect(x, y, r * 1.2, r);
  }

  // Fine sun-baked desert clay cracks & weathering fissures
  ctx.strokeStyle = "rgba(66, 36, 22, 0.38)";
  bctx.strokeStyle = "#161616";
  for (let i = 0; i < 44; i++) {
    let x = rng() * size;
    let y = rng() * size;
    ctx.lineWidth = 0.9 + rng() * 1.4;
    bctx.lineWidth = 1.4 + rng() * 1.8;
    ctx.beginPath();
    bctx.beginPath();
    ctx.moveTo(x, y);
    bctx.moveTo(x, y);
    for (let s = 0; s < 6; s++) {
      x += (rng() - 0.5) * 44;
      y += (rng() - 0.5) * 34;
      ctx.lineTo(x, y);
      bctx.lineTo(x, y);
    }
    ctx.stroke();
    bctx.stroke();
  }

  const map = new THREE.CanvasTexture(c);
  map.colorSpace = THREE.SRGBColorSpace;
  map.wrapS = THREE.RepeatWrapping;
  map.wrapT = THREE.RepeatWrapping;
  map.repeat.set(forBoulder ? 2 : 34, forBoulder ? 2 : 34);
  map.anisotropy = 8;

  const bumpMap = new THREE.CanvasTexture(bc);
  bumpMap.wrapS = THREE.RepeatWrapping;
  bumpMap.wrapT = THREE.RepeatWrapping;
  bumpMap.repeat.set(forBoulder ? 2 : 34, forBoulder ? 2 : 34);
  bumpMap.anisotropy = 8;

  return { map, bumpMap };
}

/**
 * Generates a rich Golden-Hour Canyon-to-Alpine PMREM Environment Map.
 */
export function createGoldenHourEnvMap(renderer: THREE.WebGLRenderer): THREE.Texture {
  const w = 512;
  const h = 256;
  const [c, ctx] = makeCanvas(w, h);

  const grad = ctx.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0.0, "#1d4b7c");
  grad.addColorStop(0.28, "#4c84b4");
  grad.addColorStop(0.45, "#f2b770");
  grad.addColorStop(0.51, "#ffdba2");
  grad.addColorStop(0.54, "#b8693c");
  grad.addColorStop(0.72, "#734227");
  grad.addColorStop(1.0, "#3b2317");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  const sunX = w * 0.24;
  const sunY = h * 0.37;
  const sunGlow = ctx.createRadialGradient(sunX, sunY, 3, sunX, sunY, 96);
  sunGlow.addColorStop(0, "rgba(255, 252, 232, 1.0)");
  sunGlow.addColorStop(0.16, "rgba(255, 224, 150, 0.92)");
  sunGlow.addColorStop(0.48, "rgba(255, 178, 92, 0.42)");
  sunGlow.addColorStop(1, "rgba(255, 160, 80, 0)");
  ctx.fillStyle = sunGlow;
  ctx.fillRect(0, 0, w, h);

  const coolX = w * 0.76;
  const coolY = h * 0.3;
  const coolGlow = ctx.createRadialGradient(coolX, coolY, 6, coolX, coolY, 110);
  coolGlow.addColorStop(0, "rgba(176, 220, 255, 0.55)");
  coolGlow.addColorStop(1, "rgba(120, 176, 235, 0)");
  ctx.fillStyle = coolGlow;
  ctx.fillRect(0, 0, w, h);

  const equirect = new THREE.CanvasTexture(c);
  equirect.colorSpace = THREE.SRGBColorSpace;
  equirect.mapping = THREE.EquirectangularReflectionMapping;

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envRT = pmrem.fromEquirectangular(equirect);
  equirect.dispose();
  pmrem.dispose();
  return envRT.texture;
}
