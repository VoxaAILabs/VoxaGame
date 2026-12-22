/**
 * Runespire Vale (圣符峡谷) — Procedural Painterly Texture Atlas, Paper Noise & Custom Shaders
 *
 * Faithful TypeScript port of the high-fidelity procedural texture & shader suite,
 * color-graded for Dark Epic Chiaroscuro Western High-Fantasy (Runespire Vale):
 * - 1024×1024 4×4 Foliage Atlas (broadleaf boughs, evergreen pine boughs, grass tufts, wildflowers)
 * - 256×256 seamless multi-octave painterly `paper` DataTexture (marble wash, brush stroke, grain)
 * - 64×64 quadratic falloff glow sprite texture
 * - 384×384 painted ground decal library (15 hero sigils + warning/ally/rune/seal/arc/glow)
 * - Painterly terrain/rock/road shader (`createPainterlyTerrainMaterial`)
 * - Sculpted weathered-stone & gilded-bronze shader (`createSculptedStructureMaterial`)
 * - Faceted glowing crystal shader (`createFacetedCrystalMaterial`)
 * - Hero-occluder screen-space dither fade (`injectHeroOccluderFade`)
 * - Fresnel arcane shield rim shader (`injectShieldRimShader`)
 */

import * as THREE from "three";

const PI = Math.PI;
const TAU = PI * 2;
const sin = Math.sin;
const cos = Math.cos;
const abs = Math.abs;
const sqrt = Math.sqrt;
const floor = Math.floor;
const min = Math.min;
const max = Math.max;

function clampByte(v: number): number {
  return max(0, min(255, v | 0));
}

function clamp01(v: number): number {
  return max(0, min(1, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function createSeededRng(initialSeed: number): () => number {
  let state = initialSeed | 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) | 0;
    return (state >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------
// 256×256 Seamless Multi-Octave Painterly Value Noise (`ar`, `fr`, `_c`)
// ---------------------------------------------------------------------------

const NOISE_GRID = new Float32Array(256 * 256);
{
  const rand = createSeededRng(1497);
  for (let i = 0; i < NOISE_GRID.length; i++) {
    NOISE_GRID[i] = rand();
  }
}

export function samplePainterlyNoise(x: number, y: number): number {
  const xi = floor(x);
  const yi = floor(y);
  let fx = x - xi;
  let fy = y - yi;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const x0 = xi & 255;
  const x1 = (xi + 1) & 255;
  const y0 = (yi & 255) * 256;
  const y1 = ((yi + 1) & 255) * 256;
  return lerp(
    lerp(NOISE_GRID[x0 + y0]!, NOISE_GRID[x1 + y0]!, fx),
    lerp(NOISE_GRID[x0 + y1]!, NOISE_GRID[x1 + y1]!, fx),
    fy,
  );
}

let cachedPaperTex: THREE.DataTexture | null = null;

export function getPaperNoiseTexture(): THREE.DataTexture {
  if (cachedPaperTex) return cachedPaperTex;
  const size = 256;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0, ptr = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let acc = 0;
      for (let oct = 1, amp = 0.45; oct <= 16; oct *= 2, amp *= 0.58) {
        const u = (x / size) * oct * 24;
        const v = (y / size) * oct * 24;
        const scale = TAU / (oct * 24);
        acc +=
          amp *
          samplePainterlyNoise(
            70 * cos(u * scale) * oct * 0.054 + 28 * sin(v * scale) * oct * 0.04,
            48 * sin(u * scale) * oct * 0.066 + 46 * cos(v * scale) * oct * 0.075,
          );
      }
      data[ptr++] = min(255, acc * 255);
      data[ptr++] = min(255, 128 + 105 * sin(acc * 23));
      data[ptr++] = 255 * NOISE_GRID[y * size + x]!;
      data[ptr++] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  cachedPaperTex = tex;
  return tex;
}

// ---------------------------------------------------------------------------
// 1024×1024 4×4 Organic Foliage Atlas (`Gu`)
// 0-3: Broadleaf canopy clusters, 4-7: Pine boughs, 8-11: Grass tufts, 12-15: Wildflowers
// ---------------------------------------------------------------------------

let cachedFoliageAtlas: THREE.CanvasTexture | null = null;

export function getFoliageAtlasTexture(): THREE.CanvasTexture | null {
  if (cachedFoliageAtlas) return cachedFoliageAtlas;
  if (typeof document === "undefined") return null;

  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 1024;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;

  const rand = createSeededRng(133739);
  const range = (lo: number, hi: number): number => lo + (hi - lo) * rand();
  const toneRgb = (lum: number, warmth = 0): string =>
    `rgb(${clampByte(lum + warmth)},${clampByte(lum)},${clampByte(lum - warmth)})`;

  const strokeTwig = (x0: number, y0: number, x1: number, y1: number, w: number, style: string): void => {
    ctx.lineWidth = w;
    ctx.strokeStyle = style;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  };

  const paintLeaf = (x: number, y: number, ang: number, len: number, wid: number, lum: number): void => {
    const dx = cos(ang) * len;
    const dy = sin(ang) * len;
    const nx = -sin(ang) * wid;
    const ny = cos(ang) * wid;

    ctx.fillStyle = toneRgb(lum * 0.77, -4);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + dx * 0.46 - nx, y + dy * 0.46 - ny, x + dx, y + dy);
    ctx.quadraticCurveTo(x + dx * 0.53 + nx, y + dy * 0.53 + ny, x, y);
    ctx.fill();

    ctx.fillStyle = toneRgb(lum + 12, 10);
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + dx * 0.58 + nx * 0.42, y + dy * 0.58 + ny * 0.42);
    ctx.lineTo(x + dx, y + dy);
    ctx.quadraticCurveTo(x + dx * 0.41 + nx * 1.19, y + dy * 0.41 + ny * 1.19, x, y);
    ctx.fill();
  };

  const paintCluster = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    baseLum: number,
    count: number,
    angBias: number,
    aspect: number,
  ): void => {
    for (let k = 0; k < count; k++) {
      const a = range(0, TAU);
      const r = sqrt(rand());
      const px = cx + rx * r * cos(a);
      const py = cy + ry * r * sin(a);
      const lum = baseLum + range(-33, 31) - sin(a) * r * 20;
      const dir = a + angBias + range(-0.56, 0.56);
      const sz = range(10, 25);
      paintLeaf(px, py, dir, sz, sz * aspect, lum);
    }
  };

  const paintBroadleafCell = (cellIdx: number): void => {
    for (let k = 0; k < 8; k++) {
      const a = (TAU * k) / 8 + range(-0.12, 0.13);
      const px = 128 + 70 * cos(a);
      const py = 126 + 65 * sin(a);
      strokeTwig(128, 206, px, py, 4, toneRgb(81, -2));
      paintCluster(px, py, range(22, 30), range(18, 25), 128 - 15 * sin(a), 60, range(-0.37, 0.37), 0.54);
    }
    for (let k = 0; k < 7; k++) {
      const a = (TAU * k) / 7 + range(-0.2, 0.2);
      const px = 128 + range(28, 57) * cos(a);
      const py = 130 + range(35, 52) * sin(a);
      paintCluster(px, py, 26, 22, 173 - sin(a) * 25, 49, range(-0.45, 0.45), 0.58);
    }
    paintCluster(126, 113, 39, 37, 196, 108, -0.32, 0.6);
    for (let k = 0; k < 62; k++) {
      const a = range(0, TAU);
      const dist = range(8, 80);
      const px = 130 + dist * cos(a);
      const py = 110 + dist * sin(a);
      paintLeaf(px, py, a + cellIdx * 0.42, range(13, 22), range(7, 13), range(179, 249));
    }
  };

  const paintPineBranch = (x: number, y: number, ang: number, len: number, scale: number, lum: number): void => {
    const dx = cos(ang);
    const dy = sin(ang);
    strokeTwig(x, y, x + dx * len, y + dy * len, 3.9 * scale, toneRgb(lum * 0.6));
    for (let k = 0; k < 21; k++) {
      const t = k / 21;
      const px = x + len * t * dx;
      const py = y + len * t * dy;
      for (const side of [-1, 1] as const) {
        const na = ang + range(0.42, 1.03) * side;
        const nl = range(13, 24) * scale * (1 - 0.37 * t);
        paintLeaf(px, py, na, nl, range(5, 10) * scale, lum + t * 38 + range(-18, 21));
      }
    }
  };

  const paintPineCell = (cellIdx: number): void => {
    strokeTwig(128, 10, 128, 217, 8, toneRgb(72));
    for (let layer = 0; layer < 2; layer++) {
      for (let k = 0; k < 12; k++) {
        const t = k / 12;
        const envelope = (0.79 + 0.24 * sin(t * PI)) * (1 - 0.62 * t);
        for (const side of [-1, 1] as const) {
          const py = 13 + t * 181 + range(0, 13);
          const ang = PI / 2 + side * (range(0.65, 1.12) + 0.12 * (cellIdx % 2));
          const len = range(90, 118) * envelope * (1 - 0.26 * layer);
          paintPineBranch(128 + range(-8, 8), py, ang, len, 1.04 - 0.22 * layer, 109 + layer * 43 + t * 30);
        }
      }
    }
    for (let k = 0; k < 7; k++) {
      paintPineBranch(128, 53 + k * 22, PI / 2 + range(-0.21, 0.21), 49, 0.96, 177 + k * 6);
    }
  };

  const paintGrassOrFlowerCell = (cellIdx: number): void => {
    const withFlowers = cellIdx >= 12;
    const wideBlades = cellIdx % 2 === 0;
    for (let k = 0; k < 54; k++) {
      const dir = rand() > 0.5 ? 1 : -1;
      const bx = 128 + range(-51, 51);
      const lean = dir * range(13, 61);
      const tipY = 236 - range(42, 185) + abs(bx - 128) * 0.52;
      const bw = wideBlades ? range(4, 18) : range(2, 7);
      const lum = range(115, 216);
      const grad = ctx.createLinearGradient(0, 224, 20, tipY);
      grad.addColorStop(0, toneRgb(67, -11));
      grad.addColorStop(1, toneRgb(lum, 14));
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.moveTo(bx - bw, 234);
      ctx.quadraticCurveTo(bx + lean * 0.17 - bw, tipY + 12, bx + lean, tipY);
      ctx.quadraticCurveTo(bx + lean * 0.23 + bw, tipY + 21, bx + bw, 234);
      ctx.fill();
    }
    if (withFlowers) {
      for (let k = 0; k < 5; k++) {
        const fx = range(41, 212);
        const fy = range(35, 151);
        const r = range(9, 15);
        strokeTwig(fx, fy, 128 + (fx - 128) * 0.61, 231, 4, toneRgb(191));
        for (let p = 0; p < 5; p++) {
          paintLeaf(fx, fy, (p * TAU) / 5 + 0.57, r, r * 0.68, 249);
        }
        ctx.fillStyle = "rgb(255,205,110)";
        ctx.beginPath();
        ctx.arc(fx, fy, r * 0.37, 0, TAU);
        ctx.fill();
      }
    }
  };

  for (let cell = 0; cell < 16; cell++) {
    ctx.save();
    ctx.translate((cell % 4) * 256, floor(cell / 4) * 256);
    ctx.beginPath();
    ctx.rect(3, 3, 250, 250);
    ctx.clip();
    if (cell < 4) paintBroadleafCell(cell);
    else if (cell < 8) paintPineCell(cell);
    else paintGrassOrFlowerCell(cell);
    ctx.restore();
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 2;
  tex.needsUpdate = true;
  cachedFoliageAtlas = tex;
  return tex;
}

// ---------------------------------------------------------------------------
// 64×64 Soft Quadratic Glow Sprite (`Il`)
// ---------------------------------------------------------------------------

let cachedGlowTex: THREE.DataTexture | null = null;

export function getSoftGlowTexture(): THREE.DataTexture {
  if (cachedGlowTex) return cachedGlowTex;
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const u = ((i % size) + 0.5) / size - 0.5;
    const v = (floor(i / size) + 0.5) / size - 0.5;
    const alpha = clamp01(1 - Math.hypot(u, v) * 2);
    data[i * 4] = 255;
    data[i * 4 + 1] = 255;
    data[i * 4 + 2] = 255;
    data[i * 4 + 3] = 255 * alpha * alpha;
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  cachedGlowTex = tex;
  return tex;
}

// ---------------------------------------------------------------------------
// 64×64 Soft Contact Shadow Disc
// ---------------------------------------------------------------------------

let cachedContactShadowTex: THREE.CanvasTexture | null = null;

export function getContactShadowTexture(): THREE.CanvasTexture | null {
  if (cachedContactShadowTex) return cachedContactShadowTex;
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const grad = ctx.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, "rgba(0,0,0,0.93)");
  grad.addColorStop(0.53, "rgba(0,0,0,0.6)");
  grad.addColorStop(1, "rgba(0,0,0,0)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  cachedContactShadowTex = tex;
  return tex;
}

// ---------------------------------------------------------------------------
// 384×384 Painted Ground Sigils & Spell Decals (`Kv`)
// ---------------------------------------------------------------------------

export const HERO_DECAL_KEYS = [
  "ice",
  "crack",
  "leaf",
  "cut",
  "dawn",
  "wave",
  "wind",
  "gear",
  "wood",
  "boltmark",
  "clockface",
  "bellseal",
  "sunwheel",
  "ink",
  "plume",
] as const;

export type VfxDecalKey =
  | (typeof HERO_DECAL_KEYS)[number]
  | "glow"
  | "warning"
  | "ally"
  | "rune"
  | "seal"
  | "arc";

const DECAL_ALIAS_MAP: Readonly<Record<string, VfxDecalKey>> = {
  arcane: "seal",
  star: "clockface",
  chrono: "clockface",
  flame: "sunwheel",
  fire: "crack",
  frost: "ice",
  water: "wave",
  nature: "wood",
  lightning: "boltmark",
  storm: "boltmark",
  shadow: "cut",
  holy: "dawn",
  lance: "wind",
  colossus: "bellseal",
  duelist: "ink",
  harp: "plume",
  ranger: "leaf",
  cannon: "gear",
};

const decalCache = new Map<string, THREE.CanvasTexture>();

function buildDecalTexture(key: VfxDecalKey): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = 384;
  canvas.height = 384;
  const ctx = canvas.getContext("2d", { willReadFrequently: true })!;
  ctx.translate(192, 192);
  ctx.fillStyle = "white";
  ctx.strokeStyle = "white";
  ctx.lineJoin = "round";

  const poly = (pts: readonly number[], strokeWidth = 0): void => {
    ctx.beginPath();
    for (let k = 0; k < pts.length; k += 2) {
      ctx.lineTo(pts[k]!, pts[k + 1]!);
    }
    if (strokeWidth > 0) {
      ctx.lineWidth = strokeWidth;
      ctx.stroke();
    } else {
      ctx.fill();
    }
  };

  const arcStroke = (r: number, lw: number, a0 = 0, a1 = TAU): void => {
    ctx.beginPath();
    ctx.arc(0, 0, r, a0, a1);
    ctx.lineWidth = lw;
    ctx.stroke();
  };

  const radialWash = (stops: readonly (readonly [number, number])[]): void => {
    const grad = ctx.createRadialGradient(0, 0, 0, 0, 0, 192);
    for (const [stop, alpha] of stops) {
      grad.addColorStop(stop, `rgba(255,255,255,${alpha})`);
    }
    ctx.fillStyle = grad;
    ctx.fillRect(-192, -192, 384, 384);
    ctx.fillStyle = "white";
  };

  const repeatRadial = (count: number, fn: (idx: number) => void): void => {
    ctx.save();
    for (let k = 0; k < count; k++) {
      ctx.rotate(TAU / count);
      fn(k);
    }
    ctx.restore();
  };

  if (key === "glow") {
    radialWash([
      [0, 1],
      [0.14, 0.8],
      [0.35, 0.39],
      [0.72, 0.055],
      [1, 0],
    ]);
  } else if (key === "warning" || key === "ally" || key === "rune") {
    const isWarn = key === "warning";
    radialWash([
      [0, 0.014],
      [0.65, 0.038],
      [0.92, isWarn ? 0.18 : 0.1],
      [0.974, isWarn ? 0.46 : 0.24],
      [1, 0],
    ]);
    ctx.strokeStyle = isWarn ? "#421619" : "#1b3340";
    arcStroke(187, 10);
    ctx.strokeStyle = "white";
    arcStroke(187, isWarn ? 5 : 4);
    if (isWarn) {
      repeatRadial(8, () => poly([-14, 178, 0, 155, 14, 178, 0, 170]));
    }
    if (key === "rune") {
      repeatRadial(4, () => {
        arcStroke(173, 6, -0.15, 0.15);
        poly([-7, 0, 7, 0], 4);
      });
    }
  } else if (key === "seal") {
    arcStroke(174, 8);
    repeatRadial(4, () => {
      arcStroke(157, 3, -0.53, 0.53);
      poly([-11, 174, 0, 149, 11, 174, 0, 185]);
    });
  } else if (key === "arc") {
    const grad = ctx.createLinearGradient(0, -170, 0, 170);
    grad.addColorStop(0, "rgba(255,255,255,0)");
    grad.addColorStop(0.72, "white");
    grad.addColorStop(1, "rgba(255,255,255,0.1)");
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.moveTo(-130, 130);
    ctx.bezierCurveTo(34, 260, 313, -18, 84, -164);
    ctx.bezierCurveTo(253, -10, 47, 204, -130, 130);
    ctx.fill();
    ctx.strokeStyle = grad;
    arcStroke(187, 3, -1.04, 1.36);
  } else {
    radialWash([
      [0, 0.06],
      [0.49, 0.08],
      [0.72, 0.14],
      [0.96, 0.02],
      [1, 0],
    ]);
    ctx.shadowColor = key === "crack" ? "rgba(35,18,12,0.96)" : "rgba(0,0,0,0.71)";
    ctx.shadowBlur = 6;
    ctx.shadowOffsetY = 2;

    switch (key) {
      case "ice":
        repeatRadial(6, () => {
          poly([0, 34, 6, 116, 0, 184, -5, 91]);
          for (const d of [84, 118]) poly([-28, d + 24, 0, d, 28, d + 24], 4);
          poly([27, 104, 35, 127, 44, 139, 43, 123]);
        });
        break;
      case "crack":
        repeatRadial(7, (k) => {
          const jag = 12 + sin(k * 31) * 14;
          poly([0, 24, 12, 82, -jag, 108, 4, 135, jag, 186, -2, 138, -jag - 9, 105, 0, 80]);
          poly([-jag, 107, -45, 114, -65, 144], 3);
          poly([9, 80, 29, 84, 56, 74], 2);
        });
        break;
      case "leaf":
        repeatRadial(5, () => {
          ctx.beginPath();
          ctx.moveTo(0, 33);
          ctx.bezierCurveTo(56, 135, -60, 153, -94, 126);
          ctx.lineWidth = 6;
          ctx.stroke();
          poly([-9, 125, -25, 160, -51, 173, -33, 140]);
          poly([-56, 139, -70, 109, -68, 130]);
          poly([4, 98, 38, 121, 21, 98]);
        });
        break;
      case "cut":
        repeatRadial(3, () => {
          poly([-110, 138, -35, 134, 81, 73, 161, -67, 71, 62, -36, 128]);
          arcStroke(182, 2, 0.13, 1.47);
        });
        break;
      case "dawn":
        repeatRadial(12, (k) => {
          poly([0, 34, 6, 94, 0, k % 2 ? 135 : 184, -6, 94]);
          arcStroke(147, 3, -0.17, 0.17);
        });
        break;
      case "wave":
        repeatRadial(4, () => {
          ctx.beginPath();
          ctx.moveTo(4, 120);
          ctx.bezierCurveTo(142, 166, 181, -33, 81, -88);
          ctx.bezierCurveTo(141, -67, 185, 26, 122, 110);
          ctx.fill();
          poly([86, 83, 119, 56, 78, 125, 52, 132]);
        });
        break;
      case "wind":
        repeatRadial(2, () => {
          poly([-162, 36, -4, 70, 161, -22, 61, 47, -42, 106]);
          arcStroke(152, 5, 0.47, 2.23);
        });
        break;
      case "gear":
        arcStroke(153, 9);
        arcStroke(100, 4);
        repeatRadial(10, () => {
          poly([-17, 153, -14, 181, 14, 181, 17, 153]);
          arcStroke(117, 5, -0.18, 0.18);
        });
        break;
      case "wood":
        repeatRadial(6, () => {
          poly([-5, 43, 14, 97, -21, 144, -4, 181, -33, 139, 2, 99]);
          poly([-6, 126, 5, 148, 46, 169, 26, 148]);
          poly([10, 99, 42, 87, 56, 65, 29, 91]);
        });
        break;
      case "boltmark":
        repeatRadial(5, () => {
          poly([-7, 42, 31, 107, -5, 108, 17, 175, -41, 89, -1, 98]);
          arcStroke(173, 4, 0.18, 0.89);
        });
        break;
      case "clockface":
        arcStroke(154, 3);
        arcStroke(175, 6);
        repeatRadial(24, (k) => poly([0, k % 3 ? 141 : 114, 0, 164], k % 3 ? 3 : 9));
        poly([-59, -69, 5, 4, 107, -62, -2, 11]);
        arcStroke(14, 7);
        break;
      case "bellseal":
        ctx.rotate(PI / 4);
        repeatRadial(4, () => {
          poly([-119, 74, -117, 119, 115, 119, 115, 89, 69, 89, 69, 66], 9);
          poly([-57, 94, -57, 73, 17, 73, 17, 35, -23, 35], 5);
        });
        break;
      case "sunwheel":
        arcStroke(99, 8);
        arcStroke(153, 4);
        repeatRadial(8, () => poly([-4, 92, 18, 114, 11, 179, 65, 138, 18, 160, 43, 106]));
        break;
      case "ink":
        repeatRadial(3, () => {
          ctx.beginPath();
          ctx.moveTo(-146, 69);
          ctx.bezierCurveTo(-42, 251, 108, 71, 169, -59);
          ctx.bezierCurveTo(105, 19, -51, 266, -146, 69);
          ctx.fill();
          for (let d = 1; d < 7; d++) {
            ctx.beginPath();
            ctx.arc(d * 18 - 124, 102 + 41 * sin(d * 17), d, 0, TAU);
            ctx.fill();
          }
        });
        break;
      case "plume":
        repeatRadial(7, () => {
          poly([0, 22, 17, 81, 5, 88, 23, 87, 23, 112, 9, 116, 24, 120, 0, 176, -15, 127, -8, 54, 0, 153]);
          arcStroke(159, 4, 0.21, 0.6);
        });
        break;
    }

    ctx.shadowColor = "transparent";
    ctx.globalCompositeOperation = "source-atop";
    const shade = ctx.createRadialGradient(0, 0, 0, 0, 0, 188);
    const darkStops: readonly (readonly [number, number])[] = [
      [0, 0.28],
      [0.31, 0.12],
      [0.54, 0.32],
      [0.64, 0.03],
      [0.79, 0.11],
      [1, 0.36],
    ];
    for (const [stop, alpha] of darkStops) {
      shade.addColorStop(stop, `rgba(0,0,0,${alpha})`);
    }
    ctx.fillStyle = shade;
    ctx.fillRect(-192, -192, 384, 384);
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.needsUpdate = true;
  return tex;
}

export function getVfxDecalTexture(rawKey: string): THREE.CanvasTexture {
  const lowered = rawKey.toLowerCase();
  const resolved: VfxDecalKey =
    (DECAL_ALIAS_MAP[lowered] as VfxDecalKey | undefined) ??
    ((["glow", "warning", "ally", "rune", "seal", "arc", ...HERO_DECAL_KEYS].includes(lowered)
      ? lowered
      : "seal") as VfxDecalKey);
  let tex = decalCache.get(resolved);
  if (!tex) {
    tex = buildDecalTexture(resolved);
    decalCache.set(resolved, tex);
  }
  return tex;
}

// ---------------------------------------------------------------------------
// Custom Shader Materials (Painterly Terrain, Sculpted Stone/Gold, Crystal, Rim)
// ---------------------------------------------------------------------------

export interface WorldFogUniforms {
  readonly prefiltered: boolean;
  readonly uFogTex: { value: THREE.DataTexture };
  readonly uFogColor: { value: THREE.Color };
  readonly uFogSpan: { value: number };
  readonly uFogHalfSpan: { value: number };
}

export function injectWorldFogOfWar(
  shader: THREE.WebGLProgramParametersWithUniforms,
  fogUniforms: WorldFogUniforms,
): void {
  shader.uniforms.uFogTex = fogUniforms.uFogTex;
  shader.uniforms.uFogColor = fogUniforms.uFogColor;
  shader.uniforms.uFogSpan = fogUniforms.uFogSpan;
  shader.uniforms.uFogHalfSpan = fogUniforms.uFogHalfSpan;

  shader.vertexShader =
    "varying vec2 vFogWorldXZ;\n" +
    shader.vertexShader.replace(
      "#include <project_vertex>",
      `vec4 fowWorldPos = vec4( transformed, 1.0 );
      #ifdef USE_INSTANCING
        fowWorldPos = instanceMatrix * fowWorldPos;
      #endif
      fowWorldPos = modelMatrix * fowWorldPos;
      vFogWorldXZ = fowWorldPos.xz;
      #include <project_vertex>`,
    );

  shader.fragmentShader =
    "uniform sampler2D uFogTex; uniform vec3 uFogColor; uniform float uFogSpan; uniform float uFogHalfSpan; varying vec2 vFogWorldXZ;\n" +
    shader.fragmentShader.replace(
      "#include <opaque_fragment>",
      `#include <opaque_fragment>
      vec2 fowDrift = 0.105 * sin(vFogWorldXZ.yx * vec2(1.17, 0.91) + vFogWorldXZ * 0.42);
      vec2 fowUv = (vFogWorldXZ + fowDrift + uFogHalfSpan) / uFogSpan;
      ${fogUniforms.prefiltered ? "vec2 fowSample = texture2D(uFogTex, fowUv).rg;" : `
      // Cubic B-spline reconstruction. Each pair of adjacent coefficients
      // becomes one hardware-linear lookup per axis (four fetches total).
      vec2 fowSize = vec2(textureSize(uFogTex, 0));
      vec2 fowP = fowUv * fowSize - 0.5;
      vec2 fowT = fract(fowP);
      vec2 fowS = 1.0 - fowT;
      vec2 fowW0 = fowS * fowS * fowS / 6.0;
      vec2 fowW3 = fowT * fowT * fowT / 6.0;
      vec2 fowLeft = fowW0 + (4.0 + fowT * fowT * (3.0 * fowT - 6.0)) / 6.0;
      vec2 fowCenter = floor(fowP) + 0.5;
      vec2 fowLo = (fowCenter - fowW0 / fowLeft) / fowSize;
      vec2 fowHi = (fowCenter + 1.0 + fowW3 / (1.0 - fowLeft)) / fowSize;
      vec2 fowSample = mix(
        mix(texture2D(uFogTex, fowHi).rg, texture2D(uFogTex, vec2(fowLo.x, fowHi.y)).rg, fowLeft.x),
        mix(texture2D(uFogTex, vec2(fowHi.x, fowLo.y)).rg, texture2D(uFogTex, fowLo).rg, fowLeft.x),
        fowLeft.y);`}
      float fowVis = smoothstep(0.0, 1.0, fowSample.r);
      float fowExp = smoothstep(0.0, 1.0, fowSample.g);
      float fowFog = 1.0 - fowVis;
      if (fowFog > 0.001) {
        float fowLuma = dot(gl_FragColor.rgb, vec3(0.2126, 0.7152, 0.0722));
        float keepLight = mix(0.11, 0.30, fowExp);
        float satKeep = mix(0.45, 0.68, fowExp);
        float veilMix = mix(0.84, 0.64, fowExp);
        vec3 fowDesat = mix(vec3(fowLuma), gl_FragColor.rgb, satKeep);
        vec3 fowVeiled = mix(fowDesat * keepLight, uFogColor, veilMix);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, fowVeiled, fowFog);
      }`,
    );
}

export function attachWorldFogOfWar<T extends THREE.Material>(
  mat: T,
  fogUniforms: WorldFogUniforms,
  cacheTag: string,
): T {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey?.bind(mat);
  mat.customProgramCacheKey = () => `${prevKey ? prevKey() : ""}|fow:${cacheTag}:${fogUniforms.prefiltered}`;
  mat.onBeforeCompile = (shader, renderer) => {
    if (prevCompile) {
      prevCompile.call(mat, shader, renderer);
    }
    injectWorldFogOfWar(shader, fogUniforms);
  };
  return mat;
}

export function injectHeroOccluderFade(
  shader: THREE.WebGLProgramParametersWithUniforms,
  heroCenterUniform: { value: THREE.Vector3 },
): void {
  shader.uniforms.heroCenter = heroCenterUniform;
  shader.vertexShader =
    "uniform vec3 heroCenter; varying vec3 heroDelta;\n" +
    shader.vertexShader.replace(
      "#include <project_vertex>",
      `#include <project_vertex>
      heroDelta = (modelViewMatrix * vec4(transformed - heroCenter, 0.0)).xyz;`,
    );
  shader.fragmentShader =
    "varying vec3 heroDelta;\n" +
    shader.fragmentShader.replace(
      "#include <color_fragment>",
      `#include <color_fragment>
      if (heroDelta.z > -0.8) {
        float hidden = 1.0 - smoothstep(1.02, 1.88, length(heroDelta.xy * vec2(1.0, 0.83)));
        float coverage = fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        if (coverage < hidden) discard;
      }`,
    );
}

export function createPainterlyTerrainMaterial(
  params: THREE.MeshLambertMaterialParameters = {},
): THREE.MeshLambertMaterial {
  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    ...params,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.paper = { value: getPaperNoiseTexture() };
    shader.vertexShader =
      "varying vec3 place;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        place = position;`,
      );
    shader.fragmentShader =
      "varying vec3 place; uniform sampler2D paper;\n" +
      shader.fragmentShader.replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        vec2 st = place.xz + place.y * vec2(0.23, 0.7);
        vec3 marble = texture2D(paper, st * 0.077).rgb;
        vec2 stroke = mat2(0.69, -0.72, 0.72, 0.69) * st;
        vec3 fleck = texture2D(paper, stroke * vec2(0.21, 0.59) + 0.031 * marble.g).rgb;
        float pigment = 0.69 * marble.r + 0.31 * fleck.r;
        float lichen = smoothstep(0.595, 0.705, pigment);
        // Dark Epic Runespire Vale: mossy emerald highland vs scorched crimson-slate citadel
        vec3 tint = place.z > place.x ? vec3(0.49, 0.78, 0.52) : vec3(0.80, 0.54, 0.52);
        diffuseColor.rgb *= mix(vec3(1.0), tint, lichen * 0.64);
        float dry = smoothstep(0.66, 0.71, fleck.r + 0.074 * marble.g);
        float wash = 0.72 + smoothstep(0.24, 0.72, pigment) * 0.32 + dry * 0.145 + 0.092 * marble.b;
        float clearing = smoothstep(0.34, 0.65, texture2D(paper, st * 0.018).r + 0.1 * (marble.r - 0.5));
        // Chiaroscuro golden-eclipse clearing vs cool slate twilight shadow
        vec3 daylight = mix(vec3(0.75, 0.84, 0.96), vec3(1.15, 1.07, 0.96), clearing);
        diffuseColor.rgb *= daylight * wash * mix(vec3(0.86, 0.95, 1.06), vec3(1.08, 1.02, 0.92), marble.r);`,
      );
  };
  return mat;
}

export function createSculptedStructureMaterial(): THREE.MeshPhongMaterial {
  const mat = new THREE.MeshPhongMaterial({
    vertexColors: true,
    flatShading: true,
    shininess: 48,
    specular: 0x736348,
    side: THREE.DoubleSide,
  });
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.grit = { value: getPaperNoiseTexture() };
    shader.vertexShader =
      "varying vec3 sculpt;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        sculpt = position;`,
      );
    shader.fragmentShader =
      "varying vec3 sculpt; uniform sampler2D grit;\n" +
      shader.fragmentShader.replace(
        "#include <opaque_fragment>",
        `vec2 oreUV = (sculpt.xz + sculpt.y * vec2(0.31, 0.71)) * 0.53;
        vec3 ore = texture2D(grit, oreUV).rgb;
        float gilded = smoothstep(0.08, 0.47, diffuseColor.r - diffuseColor.b);
        float sheen = pow(max(dot(normal, normalize(vec3(-0.39, 0.41, 0.83))), 0.0), 13.0);
        outgoingLight *= 0.70 + 0.38 * ore.r + 0.21 * ore.b;
        outgoingLight += vec3(1.0, 0.91, 0.62) * (sheen * 0.48 + pow(1.0 - abs(normal.z), 3.0) * 0.24) * gilded;
        #include <opaque_fragment>`,
      );
  };
  return mat;
}

export function createFacetedCrystalMaterial(): THREE.MeshPhongMaterial {
  const mat = new THREE.MeshPhongMaterial({
    vertexColors: true,
    flatShading: true,
    shininess: 34,
    specular: 0x5c5b63,
    side: THREE.DoubleSide,
  });
  mat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <opaque_fragment>",
      `float face = dot(normal, normalize(vec3(0.27, -0.68, 0.68)));
      float flash = pow(max(dot(normal, normalize(vec3(-0.45, 0.56, 0.72))), 0.0), 23.0);
      float bevel = pow(1.0 - abs(normal.z), 3.0);
      vec3 gem = diffuseColor.rgb;
      outgoingLight = gem * (0.28 + face * face * 0.98) + outgoingLight * 0.22;
      outgoingLight += vec3(0.86, 0.97, 1.0) * (flash * 0.94 + bevel * 0.66);
      #include <opaque_fragment>`,
    );
  };
  return mat;
}

export function createEmissiveAccentMaterial(): THREE.MeshBasicMaterial {
  return new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    toneMapped: false,
  });
}

export function injectShieldRimShader(shader: THREE.WebGLProgramParametersWithUniforms): void {
  shader.vertexShader =
    "varying vec3 vShieldNormal;\n" +
    shader.vertexShader.replace(
      "#include <begin_vertex>",
      `#include <begin_vertex>
      vShieldNormal = normalMatrix * normal;`,
    );
  shader.fragmentShader =
    "varying vec3 vShieldNormal;\n" +
    shader.fragmentShader.replace(
      "#include <color_fragment>",
      `#include <color_fragment>
      float rim = 1.0 - clamp(normalize(vShieldNormal).z, 0.0, 1.0);
      diffuseColor.a *= 0.033 + 0.65 * rim * rim + 0.28 * smoothstep(0.68, 0.9, rim);
      diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.94, 0.98, 1.0), 0.46 * pow(rim, 4.0));`,
    );
}

// ---------------------------------------------------------------------------
// Texture Bundle Facade
// ---------------------------------------------------------------------------

export interface RunespireTextureBundle {
  readonly foliageAtlas: THREE.CanvasTexture | null;
  readonly paperNoise: THREE.DataTexture;
  readonly softGlow: THREE.DataTexture;
  readonly contactShadow: THREE.CanvasTexture | null;
  getDecal(key: string): THREE.CanvasTexture;
  dispose(): void;
}

export function createRunespireTextures(): RunespireTextureBundle {
  return {
    foliageAtlas: getFoliageAtlasTexture(),
    paperNoise: getPaperNoiseTexture(),
    softGlow: getSoftGlowTexture(),
    contactShadow: getContactShadowTexture(),
    getDecal: getVfxDecalTexture,
    dispose(): void {
      // Cached procedural textures persist cleanly across mounts/resets
    },
  };
}
