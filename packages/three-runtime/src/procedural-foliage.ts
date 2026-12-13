/**
 * @pressmake/three-runtime/procedural-foliage
 *
 * Platform-grade organic procedural foliage, beveled flagstones, and painterly ground AO module:
 * - Offscreen Canvas 1024×1024 4×4 foliage atlas (broadleaf boughs, evergreen pine needles,
 *   grass tufts, wildflowers/shrubs) with theme palette overrides & headless fallback
 * - Multi-tier interleaved organic tree canopy builders (zero primitive cone trees!)
 * - Custom `onBeforeCompile` wind vertex sway + hero-proximity screen-space dithered occluder fade
 * - 3D beveled stone flagstones, sculpted rocks, baked terrain vertex AO, and painterly terrain shader
 */

import * as THREE from "three";
import { createSeededRng } from "./physics.js";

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

const colorPool = new Map<number, THREE.Color>();
function resolveColor(c: number | THREE.Color): THREE.Color {
  if (typeof c === "object") return c;
  let col = colorPool.get(c);
  if (!col) {
    col = new THREE.Color(c);
    colorPool.set(c, col);
  }
  return col;
}

// ---------------------------------------------------------------------------
// 256×256 Seamless Multi-Octave Painterly Paper Noise Texture
// ---------------------------------------------------------------------------

export function createPaperNoiseTexture(seed = 1497): THREE.DataTexture {
  const size = 256;
  const grid = new Float32Array(size * size);
  const rand = createSeededRng(seed);
  for (let i = 0; i < grid.length; i++) {
    grid[i] = rand();
  }

  const sampleNoise = (x: number, y: number): number => {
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
      lerp(grid[x0 + y0]!, grid[x1 + y0]!, fx),
      lerp(grid[x0 + y1]!, grid[x1 + y1]!, fx),
      fy,
    );
  };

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
          sampleNoise(
            70 * cos(u * scale) * oct * 0.054 + 28 * sin(v * scale) * oct * 0.04,
            48 * sin(u * scale) * oct * 0.066 + 46 * cos(v * scale) * oct * 0.075,
          );
      }
      data[ptr++] = min(255, acc * 255);
      data[ptr++] = min(255, 128 + 105 * sin(acc * 23));
      data[ptr++] = 255 * grid[y * size + x]!;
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
  return tex;
}

// ---------------------------------------------------------------------------
// 1024×1024 High-Anisotropy 4×4 Organic Foliage Atlas
// Cells 0-3: Broadleaf clusters, 4-7: Pine boughs, 8-11: Grass/shrub tufts, 12-15: Wildflowers
// ---------------------------------------------------------------------------

export interface FoliageAtlasPalette {
  /** Base tint multiplier for leaf strokes (default neutral white-warm so vertexColors tint cleanly). */
  readonly leafTint?: THREE.ColorRepresentation;
  /** Flower center accent color (default "#ffcd6e"). */
  readonly flowerCenter?: string;
  /** Warmth channel shift for sunlit leaf halves (default 10). */
  readonly warmth?: number;
}

export interface FoliageAtlasOptions {
  readonly seed?: number;
  readonly anisotropy?: number;
  readonly palette?: FoliageAtlasPalette;
}

function createHeadlessFoliageFallbackTexture(anisotropy: number): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const cx = (x % 16) / 16 - 0.5;
      const cy = (y % 16) / 16 - 0.5;
      const dist = Math.hypot(cx, cy);
      const alpha = dist < 0.44 ? 255 : 0;
      const lum = clampByte(180 + (0.44 - dist) * 140);
      const idx = (y * size + x) * 4;
      data[idx] = lum;
      data[idx + 1] = lum;
      data[idx + 2] = lum;
      data[idx + 3] = alpha;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a 1024×1024 4×4 high-anisotropy painterly foliage atlas on an offscreen Canvas
 * (broadleaf boughs, evergreen pine needles, grass tufts, wildflowers/shrubs).
 * Safely degrades to a deterministic DataTexture in headless/Node test environments.
 */
export function createFoliageAtlasTexture(
  options: FoliageAtlasOptions = {},
): THREE.Texture {
  const anisotropy = Math.max(1, Math.min(16, Math.floor(options.anisotropy ?? 4)));
  if (typeof document === "undefined") {
    return createHeadlessFoliageFallbackTexture(anisotropy);
  }

  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 1024;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    return createHeadlessFoliageFallbackTexture(anisotropy);
  }

  const rand = createSeededRng(options.seed ?? 133739);
  const tint = options.palette?.leafTint ? new THREE.Color(options.palette.leafTint) : null;
  const warmthBase = options.palette?.warmth ?? 10;
  const flowerCenter = options.palette?.flowerCenter ?? "rgb(255,205,110)";

  const range = (lo: number, hi: number): number => lo + (hi - lo) * rand();
  const toneRgb = (lum: number, warmth = 0): string => {
    const r = (lum + warmth) * (tint ? tint.r : 1);
    const g = lum * (tint ? tint.g : 1);
    const b = (lum - warmth) * (tint ? tint.b : 1);
    return `rgb(${clampByte(r)},${clampByte(g)},${clampByte(b)})`;
  };

  const strokeTwig = (
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    w: number,
    style: string,
  ): void => {
    ctx.lineWidth = w;
    ctx.strokeStyle = style;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.lineTo(x1, y1);
    ctx.stroke();
  };

  const paintLeaf = (
    x: number,
    y: number,
    ang: number,
    len: number,
    wid: number,
    lum: number,
  ): void => {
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

    ctx.fillStyle = toneRgb(lum + 12, warmthBase);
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
      paintCluster(
        px,
        py,
        range(22, 30),
        range(18, 25),
        128 - 15 * sin(a),
        60,
        range(-0.37, 0.37),
        0.54,
      );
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

  const paintPineBranch = (
    x: number,
    y: number,
    ang: number,
    len: number,
    scale: number,
    lum: number,
  ): void => {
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
          paintPineBranch(
            128 + range(-8, 8),
            py,
            ang,
            len,
            1.04 - 0.22 * layer,
            109 + layer * 43 + t * 30,
          );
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
        ctx.fillStyle = flowerCenter;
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
  tex.anisotropy = anisotropy;
  tex.needsUpdate = true;
  return tex;
}

// ---------------------------------------------------------------------------
// Indexed Procedural Foliage & Environment Geometry Builder
// ---------------------------------------------------------------------------

export type FoliageCanopyPalette = readonly [shadow: number, mid: number, sunlit: number];

export const FOLIAGE_THEME_PALETTES = {
  highlandBroadleaf: [0x123225, 0x2a5c3c, 0x7da258] as FoliageCanopyPalette,
  deepPine: [0x0e2a20, 0x1c4532, 0x4e7c4d] as FoliageCanopyPalette,
  jadeEvergreen: [0x123026, 0x204d3c, 0x4d7e61] as FoliageCanopyPalette,
  autumnOak: [0x402719, 0x8a522a, 0xd49642] as FoliageCanopyPalette,
  twilightSpruce: [0x242636, 0x383a54, 0x6b5c78] as FoliageCanopyPalette,
  crimsonIronwood: [0x452224, 0x6c2f2d, 0xb84e3d] as FoliageCanopyPalette,
} as const;

export class ProceduralFoliageBuilder {
  public readonly pos: number[] = [];
  public readonly col: number[] = [];
  public readonly idx: number[] = [];
  public readonly uv: number[] = [];
  private hasUv = false;

  public vertex(
    x: number,
    y: number,
    z: number,
    color: number | THREE.Color,
    shade = 1,
  ): number {
    const c = resolveColor(color);
    this.col.push(c.r * shade, c.g * shade, c.b * shade);
    return this.pos.push(x, y, z) / 3 - 1;
  }

  public tri(a: number, b: number, c: number): void {
    this.idx.push(a, b, c);
  }

  public quad(a: number, b: number, c: number, d: number): void {
    this.idx.push(a, b, c, a, c, d);
  }

  public band(r0: readonly number[], r1: readonly number[]): void {
    for (let i = 0, prev = r0.length - 1; i < r0.length; prev = i++) {
      this.quad(r0[prev]!, r1[prev]!, r1[i]!, r0[i]!);
    }
  }

  public ring(
    x: number,
    y: number,
    z: number,
    rad: number,
    color: number | THREE.Color,
    sides = 8,
    phase = 0,
    zScale = 1,
    shade = 1,
  ): number[] {
    const out: number[] = [];
    for (let i = 0; i < sides; i++) {
      const a = (i * TAU) / sides + phase;
      out.push(this.vertex(x + cos(a) * rad, y, z + sin(a) * rad * zScale, color, shade));
    }
    return out;
  }

  public cap(ringVerts: readonly number[]): void {
    for (let i = 2; i < ringVerts.length; i++) {
      this.tri(ringVerts[0]!, ringVerts[i]!, ringVerts[i - 1]!);
    }
  }

  public pillar(
    x: number,
    z: number,
    y: number,
    height: number,
    rBot: number,
    rTop: number,
    color: number | THREE.Color,
    sides = 6,
    phase = 0,
    leanX = 0,
    leanZ = 0,
  ): void {
    const bot = this.ring(x, y, z, rBot, color, sides, phase, 1, 0.63);
    const top = this.ring(x + leanX, y + height, z + leanZ, rTop, color, sides, phase);
    this.band(bot, top);
    if (rTop > 0.002) this.cap(top);
  }

  public addAtlasCard(
    cell: number,
    p0: readonly [number, number, number],
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    p3: readonly [number, number, number],
    topColor: number | THREE.Color,
    botColor: number | THREE.Color,
    shade = 1,
  ): void {
    this.hasUv = true;
    const c = ((cell % 16) + 16) % 16;
    const u0 = (c % 4) * 0.25;
    const v1 = 1 - floor(c / 4) * 0.25;
    this.uv.push(
      u0 + 0.003,
      v1 - 0.003,
      u0 + 0.247,
      v1 - 0.003,
      u0 + 0.247,
      v1 - 0.247,
      u0 + 0.003,
      v1 - 0.247,
    );
    this.quad(
      this.vertex(p0[0], p0[1], p0[2], topColor, shade),
      this.vertex(p1[0], p1[1], p1[2], topColor, shade),
      this.vertex(p2[0], p2[1], p2[2], botColor, shade),
      this.vertex(p3[0], p3[1], p3[2], botColor, shade),
    );
  }

  /** Multi-tier interleaved broadleaf canopy (never primitive spheres or cones). */
  public addBroadleafCanopy(
    x: number,
    y: number,
    z: number,
    height: number,
    radius: number,
    palette: FoliageCanopyPalette = FOLIAGE_THEME_PALETTES.highlandBroadleaf,
    rand: () => number = createSeededRng(101),
  ): void {
    const tierCounts = [6, 5, 3] as const;
    const tierRadii = [0.74, 0.56, 0.23] as const;
    for (let tier = 0; tier < 3; tier++) {
      const count = tierCounts[tier]!;
      const step = TAU / count;
      for (let k = 0; k < count; k++) {
        const ang = k * step + step * rand() * 0.19 + tier * 0.82;
        const dist = tierRadii[tier]! * (0.87 + rand() * 0.26);
        const cx = x + cos(ang) * dist * radius;
        const cz = z + sin(ang) * dist * radius;
        const cy = y + height * (0.41 + tier * 0.203 + rand() * 0.12);
        const cardAng = ang + 0.61 * (rand() - 0.5);
        const sz = radius * (0.51 + 0.27 * rand()) * (tier === 2 ? 0.89 : 1);
        const ux = cos(cardAng) * sz;
        const uz = sin(cardAng) * sz;
        const vx = -sin(cardAng) * sz * 0.86;
        const vz = cos(cardAng) * sz * 0.86;
        const tiltY = sz * (0.35 + 0.31 * rand());
        const rollY = sz * (rand() - 0.5) * 0.81;
        const pt = (lx: number, lz: number): [number, number, number] => [
          cx + lx * ux + vx * lz,
          cy + lx * rollY - tiltY * lz,
          cz + lx * uz + vz * lz,
        ];
        this.addAtlasCard(
          floor(4 * rand()),
          pt(-1, -1),
          pt(1, -1),
          pt(1, 1),
          pt(-1, 1),
          palette[2],
          palette[1],
          (0.82 + 0.33 * rand()) * (0.72 + 0.28 * tier),
        );
      }
    }
  }

  /** Six-tier staggered pine bough canopy with drooping organic needle cards. */
  public addPineCanopy(
    x: number,
    y: number,
    z: number,
    height: number,
    radius: number,
    palette: FoliageCanopyPalette = FOLIAGE_THEME_PALETTES.deepPine,
    rand: () => number = createSeededRng(202),
  ): void {
    const tierCounts = [8, 8, 7, 6, 5, 4] as const;
    const phase = rand() * PI;
    for (let tier = 0; tier < 6; tier++) {
      const count = tierCounts[tier]!;
      const frac = tier * 0.137;
      const baseY = height * (0.31 + frac);
      const radialScale = 1.07 - 0.81 * frac;
      for (let k = 0; k < count; k++) {
        const ang = phase + tier * 0.41 + (k * TAU) / count + rand() * 0.19;
        const dx = cos(ang) * radius * radialScale;
        const dz = sin(ang) * radius * radialScale;
        const reach = 1.05 + rand() * 0.38;
        const topY = baseY + height * 0.09;
        const tipY = baseY - height * (0.032 + rand() * 0.132);
        const wid = 0.42 + rand() * 0.28;
        const pt = (lat: number, py: number, out: number): [number, number, number] => [
          x + dx * out + dz * lat,
          y + py,
          z + dz * out - dx * lat,
        ];
        this.addAtlasCard(
          4 + floor(4 * rand()),
          pt(-wid, topY, -0.11),
          pt(wid, topY, 0.04),
          pt(wid, tipY, reach),
          pt(-wid, tipY - 0.11, reach * 0.9),
          palette[1],
          palette[2],
          (0.66 + 0.24 * rand()) * (0.83 + 0.84 * frac),
        );
      }
    }
  }

  /** Crossed organic shrub / wildflower / grass tuft cluster. */
  public addShrubOrGrassTuft(
    x: number,
    y: number,
    z: number,
    size: number,
    topColor: number | THREE.Color,
    botColor: number | THREE.Color,
    rand: () => number = createSeededRng(303),
    withFlowers = false,
  ): void {
    const cell = (withFlowers ? 12 : 8) + floor(4 * rand());
    const ang = (rand() - 0.5) * PI * 0.86;
    const hw = size * 0.94;
    const ux = cos(ang) * hw;
    const uz = sin(ang) * hw;
    const lx = sin(ang) * size * 0.55;
    const lz = -cos(ang) * size * 0.55;
    this.addAtlasCard(
      cell,
      [x - ux + lx, y + size, z - uz + lz],
      [x + ux + lx, y + size, z + uz + lz],
      [x + ux - lx, y - 0.05, z + uz - lz],
      [x - ux - lx, y - 0.05, z - uz - lz],
      topColor,
      botColor,
      0.86 + rand() * 0.38,
    );
  }

  /** Hand-laid 3D beveled stone flagstone / cobblestone brick following terrain height. */
  public addBeveledFlagstone(
    x: number,
    z: number,
    angle: number,
    halfLen: number,
    halfWid: number,
    color: number | THREE.Color,
    sampleY: (wx: number, wz: number) => number = () => 0,
    rand: () => number = createSeededRng(404),
  ): void {
    const corners: readonly (readonly [number, number])[] = [
      [1, 0.73],
      [0.72, 1],
      [-0.8, 1],
      [-1, 0.66],
      [-1, -0.7],
      [-0.7, -1],
      [0.78, -1],
      [1, -0.65],
    ];
    const skipBase = rand() > 0.5 ? 0 : 1;
    const topRing: number[] = [];
    const bevelRing: number[] = [];
    const skirtRing: number[] = [];
    const thick = 0.062 + rand() * 0.037;
    const ca = cos(angle);
    const sa = sin(angle);
    for (let k = 0; k < 8; k++) {
      if ((k === skipBase + 2 || k === skipBase + 6) && rand() < 0.31) continue;
      const lx = halfLen * corners[k]![0] * (0.8 + rand() * 0.23);
      const lz = halfWid * corners[k]![1] * (0.82 + rand() * 0.2);
      const rx = lx * ca - lz * sa;
      const rz = lx * sa + lz * ca;
      const wx = x + rx;
      const wz = z + rz;
      const gy = sampleY(wx, wz);
      const shade = 0.88 + 0.16 * rand();
      topRing.push(this.vertex(wx - rx * 0.076, gy + thick, wz - rz * 0.076, color, shade));
      bevelRing.push(
        this.vertex(wx, gy + thick * 0.6, wz, color, shade * (rz - rx > 0.1 ? 1.28 : 0.77)),
      );
      skirtRing.push(this.vertex(wx + 0.04 * rx, gy + 0.003, wz + 0.04 * rz, color, 0.34));
    }
    this.cap(topRing);
    this.band(skirtRing, bevelRing);
    this.band(bevelRing, topRing);
  }

  /** Faceted mossy/basalt sculpted boulder with stratified base darkening. */
  public addSculptedRock(
    x: number,
    y: number,
    z: number,
    radius: number,
    height: number,
    color: number | THREE.Color,
    rand: () => number = createSeededRng(505),
    topTaper = 0.65,
  ): void {
    const sides = 5 + floor(rand() * 3);
    const phase = rand() * PI;
    const bot: number[] = [];
    const mid: number[] = [];
    const top: number[] = [];
    const skew = 0.32 * (rand() - 0.5);
    for (let i = 0; i < sides; i++) {
      const a = (i * TAU) / sides + phase;
      const jitter = 0.8 + rand() * 0.39;
      const dx = radius * cos(a) * jitter;
      const dz = radius * sin(a) * jitter;
      bot.push(this.vertex(x + dx * 0.86, y - height * 0.18, z + dz * 0.86, color, 0.36));
      mid.push(
        this.vertex(
          x + dx,
          y + height * (0.27 + rand() * 0.22),
          z + dz,
          color,
          0.65 + rand() * 0.19,
        ),
      );
      top.push(
        this.vertex(
          x + dx * topTaper + skew * radius,
          y + height * (0.89 + rand() * 0.12) + skew * dx,
          z + dz * topTaper,
          color,
          0.91 + rand() * 0.18,
        ),
      );
    }
    this.band(bot, mid);
    this.band(mid, top);
    this.cap(top);
  }

  public toGeometry(): THREE.BufferGeometry {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    if (this.hasUv && this.uv.length === (this.pos.length / 3) * 2) {
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(this.uv, 2));
    }
    geo.setIndex(this.idx);
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    return geo;
  }
}

export function createProceduralFoliageBuilder(): ProceduralFoliageBuilder {
  return new ProceduralFoliageBuilder();
}

export interface OrganicTreeSpec {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly height: number;
  readonly kind?: "pine" | "broadleaf";
  readonly barkColor?: number;
  readonly palette?: FoliageCanopyPalette;
}

/**
 * Populates trunk (with flared roots & limbs) and multi-tier organic foliage cards into separate builders.
 */
export function addOrganicTree(
  trunkBuilder: ProceduralFoliageBuilder,
  foliageBuilder: ProceduralFoliageBuilder,
  spec: OrganicTreeSpec,
  rand: () => number = createSeededRng(707),
): void {
  const isPine = spec.kind === "pine";
  const barkCol = spec.barkColor ?? 0x4b3c32;
  const leanX = (rand() - 0.5) * 0.32;

  trunkBuilder.pillar(
    spec.x,
    spec.z,
    spec.y - 0.24,
    spec.height * 0.79,
    spec.radius * 0.16,
    spec.radius * 0.059,
    barkCol,
    6,
    0,
    leanX,
    0,
  );
  for (let k = 0; k < 5; k++) {
    const a = (k * TAU) / 5 + 0.5;
    const rx = spec.radius * cos(a);
    const rz = spec.radius * sin(a);
    trunkBuilder.pillar(
      spec.x + 0.51 * rx,
      spec.z + 0.51 * rz,
      spec.y - 0.12,
      0.43,
      0.11 * spec.radius,
      0.073 * spec.radius,
      barkCol,
      4,
      0,
      -0.47 * rx,
      -0.47 * rz,
    );
    const branchH = 0.39 + 0.28 * rand();
    trunkBuilder.pillar(
      spec.x + leanX * 0.49,
      spec.z,
      spec.y + 0.2 * spec.height,
      spec.height * (branchH - 0.2),
      spec.radius * 0.075,
      spec.radius * 0.025,
      barkCol,
      4,
      a,
      rx * 0.58,
      rz * 0.58,
    );
  }

  if (isPine) {
    foliageBuilder.addPineCanopy(
      spec.x + leanX,
      spec.y,
      spec.z,
      spec.height * 1.07,
      spec.radius * 0.91,
      spec.palette ?? FOLIAGE_THEME_PALETTES.deepPine,
      rand,
    );
  } else {
    foliageBuilder.addBroadleafCanopy(
      spec.x + leanX,
      spec.y,
      spec.z,
      spec.height,
      spec.radius,
      spec.palette ?? FOLIAGE_THEME_PALETTES.highlandBroadleaf,
      rand,
    );
  }
}

// ---------------------------------------------------------------------------
// Custom Wind Sway + Hero-Proximity Dithered Occluder Dissolve Shaders
// ---------------------------------------------------------------------------

export interface FoliageOccluderUniforms {
  readonly uTime: THREE.IUniform<number>;
  readonly uHeroCenter: THREE.IUniform<THREE.Vector3>;
}

export function createFoliageShaderUniforms(): FoliageOccluderUniforms {
  return {
    uTime: { value: 0 },
    uHeroCenter: { value: new THREE.Vector3(0, 1.24, 0) },
  };
}

/**
 * Injects screen-space Interleaved Gradient Noise dither dissolve when geometry passes
 * in front of the tracked hero/camera-target (`uHeroCenter`) without alpha-blending artifacts.
 */
export function injectDitheredOccluderFade(
  shader: THREE.WebGLProgramParametersWithUniforms,
  heroCenterUniform: THREE.IUniform<THREE.Vector3>,
  options: { readonly innerRadius?: number; readonly outerRadius?: number; readonly depthBias?: number } = {},
): void {
  const innerR = options.innerRadius ?? 1.02;
  const outerR = Math.max(innerR + 0.05, options.outerRadius ?? 1.88);
  const invSpan = 1 / (outerR - innerR);
  const depthBias = options.depthBias ?? -0.8;

  shader.uniforms.uHeroCenter = heroCenterUniform;
  shader.uniforms.uOccluderParams = { value: new THREE.Vector3(innerR, invSpan, depthBias) };
  shader.vertexShader =
    "uniform vec3 uHeroCenter;\nvarying vec3 vOccluderHeroDelta;\n" +
    shader.vertexShader.replace(
      "#include <project_vertex>",
      `#include <project_vertex>
      vOccluderHeroDelta = (modelViewMatrix * vec4(transformed - uHeroCenter, 0.0)).xyz;`,
    );
  shader.fragmentShader =
    "uniform vec3 uOccluderParams;\nvarying vec3 vOccluderHeroDelta;\n" +
    shader.fragmentShader.replace(
      "#include <color_fragment>",
      `#include <color_fragment>
      if (vOccluderHeroDelta.z > uOccluderParams.z) {
        float occDist = length(vOccluderHeroDelta.xy * vec2(1.0, 0.83));
        float occT = clamp((occDist - uOccluderParams.x) * uOccluderParams.y, 0.0, 1.0);
        float occHidden = 1.0 - smoothstep(0.0, 1.0, occT);
        float occNoise = fract(52.982 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
        if (occNoise < occHidden) discard;
      }`,
    );
}

export interface OrganicFoliageMaterialOptions {
  readonly atlas?: THREE.Texture;
  readonly paperNoise?: THREE.DataTexture;
  readonly uniforms?: FoliageOccluderUniforms;
  readonly alphaTest?: number;
  readonly windStrengthX?: number;
  readonly windStrengthZ?: number;
  readonly windStartHeight?: number;
  readonly windFullHeight?: number;
  readonly enableOccluderFade?: boolean;
}

export interface OrganicFoliageMaterialHandle {
  readonly material: THREE.MeshLambertMaterial;
  readonly uniforms: FoliageOccluderUniforms;
  update(timeSec: number, heroWorldPos?: THREE.Vector3 | readonly [number, number, number]): void;
  dispose(): void;
}

/**
 * Creates a WebGL2 / SwiftShader-safe organic foliage material with alpha-cutout boost,
 * multi-frequency wind vertex sway, sunlit clearing modulation, and optional dithered hero occluder dissolve.
 */
export function createOrganicFoliageMaterial(
  options: OrganicFoliageMaterialOptions = {},
): OrganicFoliageMaterialHandle {
  const uniforms = options.uniforms ?? createFoliageShaderUniforms();
  const ownsAtlas = !options.atlas;
  const ownsNoise = !options.paperNoise;
  const atlas = options.atlas ?? createFoliageAtlasTexture();
  const paperNoise = options.paperNoise ?? createPaperNoiseTexture();
  const windX = options.windStrengthX ?? 0.038;
  const windZ = options.windStrengthZ ?? 0.054;
  const windY0 = options.windStartHeight ?? 1.5;
  const windY1 = Math.max(windY0 + 0.05, options.windFullHeight ?? 4.5);
  const windInvSpan = 1 / (windY1 - windY0);
  const enableFade = options.enableOccluderFade ?? true;

  const material = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    map: atlas,
    alphaTest: options.alphaTest ?? 0.43,
  });

  material.customProgramCacheKey = () =>
    `pressmake-organic-foliage-v1-${enableFade ? "fade" : "nofade"}`;

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uFoliageTime = uniforms.uTime;
    shader.uniforms.uLeafWash = { value: paperNoise };
    shader.uniforms.uWindParams = { value: new THREE.Vector4(windX, windZ, windY0, windInvSpan) };

    shader.vertexShader =
      "uniform float uFoliageTime;\nuniform sampler2D uLeafWash;\nuniform vec4 uWindParams;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        float windT = clamp((position.y - uWindParams.z) * uWindParams.w, 0.0, 1.0);
        float windMask = smoothstep(0.0, 1.0, windT);
        float sunClearing = smoothstep(0.35, 0.66, texture2D(uLeafWash, position.xz * 0.018).r);
        #ifdef USE_COLOR
          vColor.rgb *= mix(vec3(0.76, 0.84, 0.96), vec3(1.15, 1.07, 0.94), sunClearing);
        #endif
        transformed.x += windMask * uWindParams.x * sin(uFoliageTime * 1.25 + position.z * 0.78);
        transformed.z += windMask * uWindParams.y * sin(uFoliageTime * 1.63 + position.x * 0.61);`,
      );

    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <color_fragment>",
      `#include <color_fragment>
      diffuseColor.rgb *= min(1.43, 1.0 / max(0.36, diffuseColor.a));`,
    );

    if (enableFade) {
      injectDitheredOccluderFade(shader, uniforms.uHeroCenter);
    }
  };

  let disposed = false;
  return {
    material,
    uniforms,
    update(timeSec: number, heroWorldPos?: THREE.Vector3 | readonly [number, number, number]): void {
      if (Number.isFinite(timeSec)) uniforms.uTime.value = timeSec;
      if (heroWorldPos) {
        if (heroWorldPos instanceof THREE.Vector3) {
          uniforms.uHeroCenter.value.copy(heroWorldPos);
        } else {
          uniforms.uHeroCenter.value.set(heroWorldPos[0], heroWorldPos[1], heroWorldPos[2]);
        }
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      material.dispose();
      if (ownsAtlas) atlas.dispose();
      if (ownsNoise) paperNoise.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// Baked Ground AO & Painterly Ground Terrain Material Helpers
// ---------------------------------------------------------------------------

export interface GroundAOStamp {
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly strength: number;
}

/**
 * Stamps soft radial contact ambient occlusion directly into a terrain BufferGeometry's
 * vertex `color` attribute beneath trees, rocks, pillars, shrines, and boss pits.
 */
export function bakeTerrainVertexAO(
  geometry: THREE.BufferGeometry,
  stamps: readonly GroundAOStamp[],
  shadowTint: readonly [number, number, number] = [0.95, 0.96, 1.04],
): number {
  const posAttr = geometry.getAttribute("position");
  const colAttr = geometry.getAttribute("color");
  if (!posAttr || !colAttr || stamps.length === 0) return 0;

  let affected = 0;
  for (let i = 0; i < posAttr.count; i++) {
    const vx = posAttr.getX(i);
    const vz = posAttr.getZ(i);
    let aoFactor = 1;
    for (let s = 0; s < stamps.length; s++) {
      const st = stamps[s]!;
      const dx = vx - st.x;
      const dz = vz - st.z;
      const dSq = dx * dx + dz * dz;
      const rSq = st.radius * st.radius;
      if (dSq < rSq && rSq > 1e-8) {
        const t = 1 - sqrt(dSq) / st.radius;
        const falloff = t * t * (3 - 2 * t);
        aoFactor *= 1 - clamp01(st.strength) * falloff;
      }
    }
    if (aoFactor < 0.999) {
      affected += 1;
      const darken = clamp01(aoFactor);
      const mixTint = 1 - darken;
      colAttr.setXYZ(
        i,
        colAttr.getX(i) * darken * lerp(1, shadowTint[0], mixTint),
        colAttr.getY(i) * darken * lerp(1, shadowTint[1], mixTint),
        colAttr.getZ(i) * darken * lerp(1, shadowTint[2], mixTint),
      );
    }
  }
  colAttr.needsUpdate = true;
  return affected;
}

export interface PainterlyTerrainShaderOptions {
  readonly paperNoise?: THREE.DataTexture;
  readonly lichenTintA?: THREE.ColorRepresentation;
  readonly lichenTintB?: THREE.ColorRepresentation;
  readonly shadowWashColor?: THREE.ColorRepresentation;
  readonly sunWashColor?: THREE.ColorRepresentation;
  readonly flatShading?: boolean;
  readonly side?: THREE.Side;
}

/**
 * Painterly multi-octave ground/flagstone/rock shader material (WebGL2 & SwiftShader safe)
 * that breaks up tiled vertex-color terrain with marble brush strokes and sunlit clearing pools.
 */
export function createPainterlyTerrainShaderMaterial(
  options: PainterlyTerrainShaderOptions = {},
): THREE.MeshLambertMaterial {
  const paper = options.paperNoise ?? createPaperNoiseTexture();
  const tintA = new THREE.Color(options.lichenTintA ?? 0x7dc785);
  const tintB = new THREE.Color(options.lichenTintB ?? 0xcc8a85);
  const shadowWash = new THREE.Color(options.shadowWashColor ?? 0xbfd6f5);
  const sunWash = new THREE.Color(options.sunWashColor ?? 0xffe8d6);

  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    flatShading: options.flatShading ?? true,
    side: options.side ?? THREE.FrontSide,
  });

  mat.customProgramCacheKey = () =>
    `pressmake-painterly-terrain-v1-${tintA.getHexString()}-${tintB.getHexString()}`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uTerrainPaper = { value: paper };
    shader.uniforms.uLichenTintA = { value: tintA };
    shader.uniforms.uLichenTintB = { value: tintB };
    shader.uniforms.uShadowWash = { value: shadowWash };
    shader.uniforms.uSunWash = { value: sunWash };

    shader.vertexShader =
      "varying vec3 vTerrainPlace;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        vTerrainPlace = position;`,
      );

    shader.fragmentShader =
      `varying vec3 vTerrainPlace;
uniform sampler2D uTerrainPaper;
uniform vec3 uLichenTintA;
uniform vec3 uLichenTintB;
uniform vec3 uShadowWash;
uniform vec3 uSunWash;\n` +
      shader.fragmentShader.replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        vec2 tSt = vTerrainPlace.xz + vTerrainPlace.y * vec2(0.23, 0.7);
        vec3 tMarble = texture2D(uTerrainPaper, tSt * 0.077).rgb;
        vec2 tStroke = mat2(0.69, -0.72, 0.72, 0.69) * tSt;
        vec3 tFleck = texture2D(uTerrainPaper, tStroke * vec2(0.21, 0.59) + 0.031 * tMarble.g).rgb;
        float tPigment = 0.69 * tMarble.r + 0.31 * tFleck.r;
        float tLichen = smoothstep(0.595, 0.705, tPigment);
        vec3 tTint = vTerrainPlace.z > vTerrainPlace.x ? uLichenTintA : uLichenTintB;
        diffuseColor.rgb *= mix(vec3(1.0), tTint, tLichen * 0.58);
        float tDry = smoothstep(0.66, 0.71, tFleck.r + 0.074 * tMarble.g);
        float tWash = 0.72 + smoothstep(0.24, 0.72, tPigment) * 0.32 + tDry * 0.145 + 0.092 * tMarble.b;
        float tClear = smoothstep(0.34, 0.65, texture2D(uTerrainPaper, tSt * 0.018).r + 0.1 * (tMarble.r - 0.5));
        vec3 tLight = mix(uShadowWash * 0.85, uSunWash * 1.08, tClear);
        diffuseColor.rgb *= tLight * tWash;`,
      );
  };

  return mat;
}
