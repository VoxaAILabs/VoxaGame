/**
 * Runespire Vale (圣符峡谷) — High-Fidelity Procedural 3D Canyon World Builder
 *
 * Complete TypeScript port of the original sculptural MOBA world engine (`pv`, `ev`, `nv`, `iv`,
 * `lv`, `ov`, `av`, `Wu`, `J3`, `Z3`, `d0`, `cv`, `dv`, `uv`, `fv`, `hv`, `rM`), re-skinned into
 * Dark Epic Chiaroscuro Western High-Fantasy (Runespire Vale):
 * - 144×144 (344×344 segments, 8×8 frustum-culled tiles) heightfield with vertex-baked AO
 * - Dark mossy highland Order Spire side vs charred obsidian-crimson Citadel side
 * - Translucent Serpent River with dual-layer scrolling caustics, shore froth & submerged ford
 * - Hand-laid beveled 3D flagstones along all 3 lanes, gilded circular fountain plazas, camp rings
 * - Multi-tier organic evergreen pines & broadleaf forests with wind sway & hero-occluder fade
 * - Carved Gothic Runespire Towers (12) & Floating Crystal Reliquary Cores (2) + laser beams
 * - Mid-river bridge approaches, animated faction banners, camp braziers, Elder Wyrm Sanctum ring
 * - Smooth 168×168 dynamic Fog of War + 256-instance soft unit contact shadows + 193 firefly motes
 */

import * as THREE from "three";
import { sampleRiverSignedDist } from "../data/map-topology.ts";
import type { MapTopology, RenderSnapshot, RunespireTheme, TeamId, Vec2 } from "../types.ts";
import {
  createEmissiveAccentMaterial,
  createFacetedCrystalMaterial,
  createPainterlyTerrainMaterial,
  createSculptedStructureMaterial,
  createSeededRng,
  getFoliageAtlasTexture,
  getPaperNoiseTexture,
  getSoftGlowTexture,
  injectHeroOccluderFade,
  samplePainterlyNoise,
  type RunespireTextureBundle,
} from "./textures.ts";

const PI = Math.PI;
const TAU = PI * 2;
const SQRT1_2 = Math.SQRT1_2;
const sin = Math.sin;
const cos = Math.cos;
const abs = Math.abs;
const floor = Math.floor;
const max = Math.max;
const min = Math.min;
const sqrt = Math.sqrt;
const hypot = Math.hypot;

function clamp01(v: number): number {
  return max(0, min(1, v));
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

const riverCenterBend = (s: number): number => 0.72 * sin(s * 0.21) + 0.27 * sin(s * 0.54);
const baseCornerDist = (x: number, z: number): number =>
  hypot(x + (z > x ? 39 : -39), z + (z > x ? -39 : 39));

const colorPool = new Map<number, THREE.Color>();
function getColor(c: number | THREE.Color): THREE.Color {
  if (typeof c === "object") return c;
  let col = colorPool.get(c);
  if (!col) {
    col = new THREE.Color(c);
    colorPool.set(c, col);
  }
  return col;
}

function scaleColor(c: number | THREE.Color, factor: number): THREE.Color {
  return getColor(c).clone().multiplyScalar(factor);
}

function mixColor(a: number | THREE.Color, b: number | THREE.Color, t: number): THREE.Color {
  return getColor(a).clone().lerp(getColor(b), t);
}

// ---------------------------------------------------------------------------
// Faction Architectural Palettes (Dark Epic Western High-Fantasy)
// 0 = Order Spire (Obsidian-Alabaster + Forged Gold + Radiant Sapphire)
// 1 = Crimson Citadel (Charred Basalt + Antique Bronze + Molten Crimson)
// ---------------------------------------------------------------------------

export interface FactionArchPalette {
  readonly dark: number;
  readonly wall: number;
  readonly stone: number;
  readonly metal: number;
  readonly trim: number;
  readonly cloth: number;
  readonly gem: number;
  readonly light: number;
  readonly face: number;
}

export const FACTION_ARCH_PALETTES: readonly [FactionArchPalette, FactionArchPalette] = [
  {
    dark: 0x131d29,
    wall: 0x3a4a5e,
    stone: 0x8f9ba8,
    metal: 0x998056,
    trim: 0xe0b254,
    cloth: 0x145088,
    gem: 0x35a4f5,
    light: 0xbaf2ff,
    face: 0x1465a6,
  },
  {
    dark: 0x1f1419,
    wall: 0x453139,
    stone: 0x7b6a6c,
    metal: 0x8e6c4e,
    trim: 0xec9e4c,
    cloth: 0x982420,
    gem: 0xf44a32,
    light: 0xffd6a6,
    face: 0x8a1e1c,
  },
];

// Organic canopy palettes (Order: deep pine, highland emerald, jade, sunlit olive, autumn bronze;
// Citadel: twilight spruce, burnt copper, deep crimson-umber, slate-plum, charred amber)
const CANOPY_PALETTES: readonly (readonly [number, number, number])[] = [
  [0x123225, 0x2a5c3c, 0x7da258], // 0: Order sunlit mossy broadleaf
  [0x0e2a20, 0x1c4532, 0x4e7c4d], // 1: Order deep forest pine
  [0x123026, 0x204d3c, 0x4d7e61], // 2: Order jade evergreen
  [0x1d3427, 0x5c6838, 0xb8964e], // 3: Order golden-olive highland
  [0x402719, 0x8a522a, 0xd49642], // 4: Order gilded autumn oak
  [0x242636, 0x383a54, 0x6b5c78], // 5: Citadel twilight spruce
  [0x362426, 0x7a4236, 0xc97046], // 6: Citadel ember-copper autumn
  [0x452224, 0x6c2f2d, 0xb84e3d], // 7: Citadel crimson-ironwood
  [0x211e2e, 0x3d354e, 0x6c596e], // 8: Citadel dark obsidian-plum pine
  [0x2b2532, 0x5c3e45, 0xb06c56], // 9: Citadel scorched dusk oak
];

// ---------------------------------------------------------------------------
// Indexed Procedural Geometry Builder (`bi`)
// ---------------------------------------------------------------------------

class GeoBuilder {
  public pos: number[] = [];
  public col: number[] = [];
  public idx: number[] = [];
  public uv: number[] | null = null;
  public weight: number[] | null = null;

  public v(x: number, y: number, z: number, color: number | THREE.Color, shade = 1): number {
    const c = getColor(color);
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
      out.push(this.v(x + cos(a) * rad, y, z + sin(a) * rad * zScale, color, shade));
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
    sides = 8,
    phase = 0,
    leanX = 0,
    leanZ = 0,
  ): void {
    const bot = this.ring(x, y, z, rBot, color, sides, phase, 1, 0.63);
    const top = this.ring(x + leanX, y + height, z + leanZ, rTop, color, sides, phase);
    this.band(bot, top);
    if (rTop > 0.002) this.cap(top);
  }

  public tileGround(parent: THREE.Object3D, material: THREE.Material): THREE.Mesh[] {
    const buckets = new Map<number, { box: THREE.Box3; idx: number[] }>();
    const posArr = this.pos;
    const tmp = new THREE.Vector3();
    for (let i = 0; i < this.idx.length; i += 3) {
      const p0 = this.idx[i]! * 3;
      const key = 16 * floor(posArr[p0]! / 22 + 0.5) + floor(posArr[p0 + 2]! / 22 + 0.5);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { box: new THREE.Box3(), idx: [] };
        buckets.set(key, bucket);
      }
      for (let k = i; k < i + 3; k++) {
        const vi = this.idx[k]!;
        bucket.idx.push(vi);
        bucket.box.expandByPoint(tmp.fromArray(posArr, vi * 3));
      }
    }
    const posAttr = new THREE.Float32BufferAttribute(posArr, 3);
    const colAttr = new THREE.Float32BufferAttribute(this.col, 3);
    const fullGeo = new THREE.BufferGeometry();
    fullGeo.setAttribute("position", posAttr);
    fullGeo.setIndex(this.idx);
    fullGeo.computeVertexNormals();
    const normAttr = fullGeo.getAttribute("normal");

    const meshes: THREE.Mesh[] = [];
    for (const bucket of buckets.values()) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", posAttr);
      geo.setAttribute("color", colAttr);
      geo.setAttribute("normal", normAttr);
      geo.setIndex(bucket.idx);
      geo.boundingBox = bucket.box;
      geo.boundingSphere = bucket.box.getBoundingSphere(new THREE.Sphere());
      const mesh = new THREE.Mesh(geo, material);
      mesh.receiveShadow = true;
      parent.add(mesh);
      meshes.push(mesh);
    }
    fullGeo.dispose();
    this.pos = [];
    this.col = [];
    this.idx = [];
    return meshes;
  }

  public toMesh(
    parent: THREE.Object3D,
    material: THREE.Material,
    castShadow = true,
    receiveShadow = true,
  ): THREE.Mesh | null {
    if (this.idx.length === 0) return null;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.pos, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.col, 3));
    if (this.uv) {
      geo.setAttribute("uv", new THREE.Float32BufferAttribute(this.uv, 2));
    }
    if (this.weight) {
      geo.setAttribute("weight", new THREE.Float32BufferAttribute(this.weight, 1));
    }
    geo.setIndex(this.idx);
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    const mesh = new THREE.Mesh(geo, material);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    parent.add(mesh);
    this.pos = [];
    this.col = [];
    this.idx = [];
    return mesh;
  }
}

// ---------------------------------------------------------------------------
// Foliage Card Helpers (`hd`, `Z3`, `J3`, `d0`, `Wu`)
// ---------------------------------------------------------------------------

function addAtlasCard(
  builder: GeoBuilder,
  cell: number,
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  p2: readonly [number, number, number],
  p3: readonly [number, number, number],
  topColor: number | THREE.Color,
  botColor: number | THREE.Color,
  shade = 1,
): void {
  const u0 = (cell % 4) * 0.25;
  const v1 = 1 - floor(cell / 4) * 0.25;
  if (!builder.uv) builder.uv = [];
  builder.uv.push(
    u0 + 0.003,
    v1 - 0.003,
    u0 + 0.247,
    v1 - 0.003,
    u0 + 0.247,
    v1 - 0.247,
    u0 + 0.003,
    v1 - 0.247,
  );
  builder.quad(
    builder.v(p0[0], p0[1], p0[2], topColor, shade),
    builder.v(p1[0], p1[1], p1[2], topColor, shade),
    builder.v(p2[0], p2[1], p2[2], botColor, shade),
    builder.v(p3[0], p3[1], p3[2], botColor, shade),
  );
}

function buildBroadleafCanopy(
  builder: GeoBuilder,
  x: number,
  y: number,
  z: number,
  height: number,
  radius: number,
  palette: readonly [number, number, number],
  rand: () => number,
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
      addAtlasCard(
        builder,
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

function buildPineCanopy(
  builder: GeoBuilder,
  x: number,
  y: number,
  z: number,
  height: number,
  radius: number,
  palette: readonly [number, number, number],
  rand: () => number,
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
      addAtlasCard(
        builder,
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

function addGrassOrFlowerTuft(
  builder: GeoBuilder,
  x: number,
  y: number,
  z: number,
  size: number,
  isOrderSide: boolean,
  rand: () => number,
  isFlower: boolean,
): void {
  const cell = (isFlower ? 12 : 8) + floor(4 * rand());
  const grassTop = isOrderSide
    ? rand() > 0.5
      ? 0xa4bc78
      : 0x6c9c56
    : rand() > 0.5
      ? 0xc47e54
      : 0xaa6448;
  const grassBot = isOrderSide ? 0x2e4e2e : 0x5c362c;
  const ang = (rand() - 0.5) * PI * 0.86;
  const hw = size * 0.94;
  const ux = cos(ang) * hw;
  const uz = sin(ang) * hw;
  const lx = sin(ang) * size * 0.55;
  const lz = -cos(ang) * size * 0.55;
  const topCol = isFlower
    ? isOrderSide
      ? rand() < 0.7
        ? 0xbce6ff
        : 0xffe896
      : rand() < 0.7
        ? 0xff9468
        : 0xffd068
    : grassTop;
  addAtlasCard(
    builder,
    cell,
    [x - ux + lx, y + size, z - uz + lz],
    [x + ux + lx, y + size, z + uz + lz],
    [x + ux - lx, y - 0.05, z + uz - lz],
    [x - ux - lx, y - 0.05, z - uz - lz],
    topCol,
    grassBot,
    0.86 + rand() * 0.38,
  );
}

function buildOrganicTree(
  trunkBuilder: GeoBuilder,
  foliageBuilder: GeoBuilder,
  x: number,
  y: number,
  z: number,
  radius: number,
  height: number,
  isCrimsonSide: boolean,
  rand: () => number,
): void {
  const roll = rand();
  const isPine = rand() < 0.48;
  const palIdx = isCrimsonSide
    ? roll < 0.26
      ? 5
      : roll < 0.41
        ? 6
        : roll < 0.67
          ? 7
          : roll < 0.89
            ? 8
            : 9
    : roll < 0.36
      ? 0
      : roll < 0.63
        ? 1
        : roll < 0.85
          ? 2
          : roll < 0.96
            ? 3
            : 4;
  const barkCol = isCrimsonSide ? 0x433336 : 0x4b3c32;
  const leanX = (rand() - 0.5) * 0.32;

  trunkBuilder.pillar(x, z, y - 0.24, height * 0.79, radius * 0.16, radius * 0.059, barkCol, 6, 0, leanX, 0);
  for (let k = 0; k < 5; k++) {
    const a = (k * TAU) / 5 + 0.5;
    const rx = radius * cos(a);
    const rz = radius * sin(a);
    trunkBuilder.pillar(
      x + 0.51 * rx,
      z + 0.51 * rz,
      y - 0.12,
      0.43,
      0.11 * radius,
      0.073 * radius,
      barkCol,
      4,
      0,
      -0.47 * rx,
      -0.47 * rz,
    );
    const branchH = 0.39 + 0.28 * rand();
    trunkBuilder.pillar(
      x + leanX * 0.49,
      z,
      y + 0.2 * height,
      height * (branchH - 0.2),
      radius * 0.075,
      radius * 0.025,
      barkCol,
      4,
      a,
      rx * 0.58,
      rz * 0.58,
    );
  }

  if (isPine) {
    const pinePal = isCrimsonSide
      ? roll < 0.66
        ? CANOPY_PALETTES[5]!
        : CANOPY_PALETTES[8]!
      : roll > 0.36
        ? CANOPY_PALETTES[1]!
        : CANOPY_PALETTES[2]!;
    buildPineCanopy(foliageBuilder, x + leanX, y, z, height * 1.07, radius * 0.91, pinePal, rand);
  } else {
    buildBroadleafCanopy(foliageBuilder, x + leanX, y, z, height, radius, CANOPY_PALETTES[palIdx]!, rand);
  }
}

// ---------------------------------------------------------------------------
// Sculpted Rocks, Flagstones, Rings, Crystals, Towers, Cores, Bridges, Banners
// ---------------------------------------------------------------------------

function buildRock(
  builder: GeoBuilder,
  x: number,
  y: number,
  z: number,
  rad: number,
  height: number,
  color: number | THREE.Color,
  rand: () => number,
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
    const dx = rad * cos(a) * jitter;
    const dz = rad * sin(a) * jitter;
    bot.push(builder.v(x + dx * 0.86, y - height * 0.18, z + dz * 0.86, color, 0.36));
    mid.push(builder.v(x + dx, y + height * (0.27 + rand() * 0.22), z + dz, color, 0.65 + rand() * 0.19));
    top.push(
      builder.v(
        x + dx * topTaper + skew * rad,
        y + height * (0.89 + rand() * 0.12) + skew * dx,
        z + dz * topTaper,
        color,
        0.91 + rand() * 0.18,
      ),
    );
  }
  builder.band(bot, mid);
  builder.band(mid, top);
  builder.cap(top);
}

function buildFlagstone(
  builder: GeoBuilder,
  x: number,
  z: number,
  ang: number,
  halfLen: number,
  halfWid: number,
  color: number | THREE.Color,
  rand: () => number,
  sampleY: (x: number, z: number) => number,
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
  const ca = cos(ang);
  const sa = sin(ang);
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
    topRing.push(builder.v(wx - rx * 0.076, gy + thick, wz - rz * 0.076, color, shade));
    bevelRing.push(builder.v(wx, gy + thick * 0.6, wz, color, shade * (rz - rx > 0.1 ? 1.28 : 0.77)));
    skirtRing.push(builder.v(wx + 0.04 * rx, gy + 0.003, wz + 0.04 * rz, color, 0.34));
  }
  builder.cap(topRing);
  builder.band(skirtRing, bevelRing);
  builder.band(bevelRing, topRing);
}

function buildArcBand(
  builder: GeoBuilder,
  cx: number,
  cz: number,
  innerR: number,
  width: number,
  color: number | THREE.Color,
  sampleY: (x: number, z: number) => number,
  startAng = 0,
  arcSpan = TAU,
  yLift = 0.043,
  segsPerCircle = 48,
): void {
  const segs = max(2, Math.ceil((segsPerCircle * arcSpan) / TAU));
  let prevIn = 0;
  let prevOut = 0;
  for (let k = 0; k <= segs; k++) {
    const a = startAng + (arcSpan * k) / segs;
    const ca = cos(a);
    const sa = sin(a);
    const add = (r: number): number => {
      const px = cx + r * ca;
      const pz = cz + r * sa;
      return builder.v(px, sampleY(px, pz) + yLift, pz, color);
    };
    const curIn = add(innerR);
    const curOut = add(innerR + width);
    if (k > 0) builder.quad(prevIn, curIn, curOut, prevOut);
    prevIn = curIn;
    prevOut = curOut;
  }
}

function buildFacetedCrystal(
  builder: GeoBuilder,
  x: number,
  y: number,
  z: number,
  rad: number,
  height: number,
  pal: FactionArchPalette,
  sides = 6,
): void {
  const botTip = builder.v(x, y, z, pal.face);
  const topTip = builder.v(x, y + height, z, pal.light);
  const lowRing: number[] = [];
  const highRing: number[] = [];
  for (let k = 0; k < sides; k++) {
    const a = (TAU * k) / sides;
    const dx = cos(a) * rad;
    const dz = sin(a) * rad;
    lowRing.push(builder.v(x + dx * 0.89, y + height * 0.33, z + dz * 0.89, pal.face, 0.6 + abs(sin(a)) * 0.74));
    highRing.push(builder.v(x + dx, y + height * 0.64, z + dz, pal.gem, 0.55 + 0.55 * abs(cos(a * 1.5))));
  }
  builder.band(lowRing, highRing);
  for (let k = 0, prev = sides - 1; k < sides; prev = k++) {
    builder.tri(topTip, highRing[k]!, highRing[prev]!);
    builder.tri(botTip, lowRing[prev]!, lowRing[k]!);
  }
}

function buildSculptedButtress(
  builder: GeoBuilder,
  cx: number,
  cz: number,
  ang: number,
  profile: readonly (readonly [number, number, number, number])[],
  pal: FactionArchPalette,
): void {
  const ca = cos(ang);
  const sa = sin(ang);
  let prevRing: number[] | null = null;
  for (let i = 0; i < profile.length; i++) {
    const [py, dist, depth, halfW] = profile[i]!;
    const pt = (rad: number, lat: number, col: number, shade = 1): number =>
      builder.v(cx + ca * rad - sa * lat, py, cz + sa * rad + ca * lat, col, shade);
    const ring = [
      pt(dist + depth, 0, pal.trim),
      pt(dist + depth * 0.87, halfW * 0.18, pal.metal),
      pt(dist, halfW, pal.stone),
      pt(dist - depth * 0.68, 0, pal.wall),
      pt(dist, -halfW, pal.stone, 0.89),
      pt(dist + depth * 0.87, -halfW * 0.18, pal.metal),
    ];
    if (prevRing) builder.band(prevRing, ring);
    prevRing = ring;
  }
}

function addGlowSprite(
  parent: THREE.Object3D,
  x: number,
  y: number,
  z: number,
  sx: number,
  sy: number,
  color: number,
  opacity = 1,
): THREE.Sprite {
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({
      map: getSoftGlowTexture(),
      color,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      transparent: true,
      opacity,
      toneMapped: false,
    }),
  );
  sprite.position.set(x, y, z);
  sprite.scale.set(sx, sy, 1);
  sprite.renderOrder = 2;
  parent.add(sprite);
  return sprite;
}

// ---------------------------------------------------------------------------
// Carved Runespire Tower & Floating Reliquary Core (`av`)
// ---------------------------------------------------------------------------

interface StructureVisual {
  readonly id: string;
  readonly entityKind: "tower" | "core";
  readonly team: TeamId;
  readonly root: THREE.Group;
  readonly baseY: number;
  readonly crystalYOffset: number;
  readonly update: (timeSec: number, hpRatio: number) => void;
}

function buildStructureVisual(
  kind: "tower" | "core",
  teamIdx: 0 | 1,
  tier: 1 | 2,
  sculptMat: THREE.Material,
  accentMat: THREE.Material,
  crystalMat: THREE.Material,
  castShadows: boolean,
): { root: THREE.Group; crystalYOffset: number; update: (t: number, hpRatio: number) => void } {
  const isCore = kind === "core";
  const radScale = isCore ? 1.72 : 1;
  const pal = FACTION_ARCH_PALETTES[teamIdx];
  const group = new THREE.Group();
  group.name = (teamIdx ? "Crimson" : "Order") + (isCore ? " Reliquary" : " Runespire");

  const body = new GeoBuilder();
  const accents = new GeoBuilder();
  const crystal = new GeoBuilder();

  const stackPillars = (
    steps: readonly (readonly [number, number, number?])[],
    sides = 12,
  ): void => {
    for (let i = 1; i < steps.length; i++) {
      const [y0, r0] = steps[i - 1]!;
      const [y1, r1, col] = steps[i]!;
      body.pillar(0, 0, y0, y1 - y0, r0 * radScale, r1 * radScale, col ?? pal.stone, sides, PI / sides);
    }
  };

  stackPillars([
    [-0.28, 1.51],
    [0.07, 1.51, pal.dark],
    [0.17, 1.42, pal.wall],
    [0.27, 1.39, pal.stone],
    [0.31, 1.35, pal.metal],
    [0.38, 1.22, pal.trim],
    [0.54, 1.17, pal.dark],
    [0.68, 1.09, pal.stone],
    [0.73, 1.05, pal.metal],
  ]);

  if (isCore) {
    stackPillars([
      [0.7, 0.95],
      [1.0, 0.78, pal.wall],
      [1.12, 0.76, pal.metal],
      [1.25, 0.93, pal.trim],
      [1.55, 0.99, pal.dark],
      [1.68, 0.95, pal.stone],
      [1.76, 0.88, pal.metal],
    ]);
  } else {
    stackPillars(
      [
        [0.72, 0.9],
        [1.05, 0.76, pal.stone],
        [1.22, 0.63, pal.wall],
        [2.08, 0.54, pal.dark],
        [2.22, 0.72, pal.stone],
        [2.34, 0.75, pal.metal],
        [2.41, 0.74, pal.trim],
        [2.58, 0.68, pal.dark],
        [2.76, 0.8, pal.stone],
        [2.82, 0.75, pal.metal],
      ],
      8,
    );
  }

  const ribCount = isCore ? 8 : teamIdx ? 5 : 6;
  for (let i = 0; i < ribCount; i++) {
    const a = (i * TAU) / ribCount + PI / ribCount;
    const ca = cos(a);
    const sa = sin(a);
    if (isCore) {
      const tipH = i % 2 === 0 ? 3.98 : 2.95;
      buildSculptedButtress(
        body,
        0,
        0,
        a,
        [
          [0.28, 2.02, 0.22, 0.39],
          [1.25, 1.87, 0.36, 0.51],
          [1.96, 1.91, 0.28, 0.31],
          [tipH * 0.84, 1.74, 0.17, 0.2],
          [tipH, 1.45, 0, 0],
        ],
        pal,
      );
      buildFacetedCrystal(accents, ca * 2.23, 1.12, sa * 2.23, 0.14, 0.54, pal, 4);
      buildFacetedCrystal(accents, ca * 1.99, 1.97, sa * 1.99, 0.069, 0.34, pal, 4);
      buildFacetedCrystal(crystal, ca * 1.14, 0.46, sa * 1.14, 0.145, 0.85, pal, 4);
    } else {
      buildSculptedButtress(
        body,
        0,
        0,
        a,
        [
          [0.28, 1.18, 0.25, 0.28],
          [0.85, 0.93, 0.23, 0.34],
          [1.29, 0.78, 0.14, 0.25],
          [2.11, 0.58, 0.09, 0.09],
          [2.25, 0.65, 0.035, 0.04],
        ],
        pal,
      );
      if (teamIdx === 1) {
        const tipH = i % 2 === 0 ? 4.21 : 3.67;
        buildSculptedButtress(
          body,
          0,
          0,
          a,
          [
            [1.81, 0.58, 0.05, 0.13],
            [2.23, 0.87, 0.27, 0.39],
            [2.72, 0.86, 0.21, 0.32],
            [3.22, 0.82, 0.22, 0.26],
            [tipH - 0.34, 1.04, 0.11, 0.13],
            [tipH, 1.29, 0, 0],
          ],
          pal,
        );
        buildFacetedCrystal(accents, ca * 1.12, 2.52, sa * 1.12, 0.084, 0.49, pal, 4);
      } else {
        buildSculptedButtress(
          body,
          0,
          0,
          a,
          [
            [1.84, 0.6, 0.05, 0.12],
            [2.4, 0.87, 0.21, 0.34],
            [2.78, 0.96, 0.19, 0.23],
            [3.3, 0.88, 0.1, 0.105],
            [i % 2 === 1 ? 3.84 : 3.55, 0.63, 0, 0],
          ],
          pal,
        );
      }
      buildFacetedCrystal(accents, ca * 1.07, 2.33, sa * 1.07, 0.082, 0.4, pal, 4);
      buildFacetedCrystal(accents, ca * 0.77, 1.15, sa * 0.77, 0.048, 0.84, pal, 4);
    }
  }

  for (let i = 0; i < 12; i++) {
    const a = (i * TAU) / 12;
    const ca = cos(a);
    const sa = sin(a);
    const r = 1.27 * radScale;
    body.pillar(ca * r, sa * r, 0.31, 0.15, 0.089 * radScale, 0.032 * radScale, pal.trim, 5, a);
    if (isCore) {
      body.pillar(1.35 * ca, 1.35 * sa, 1.56, 0.45, 0.14, 0.069, pal.metal, 5, a);
      buildFacetedCrystal(accents, 1.35 * ca, 1.94, 1.35 * sa, 0.094, 0.27, pal, 4);
    } else {
      body.pillar(ca * 0.7, sa * 0.7, 2.68, 0.29, 0.07, 0.026, pal.trim, 4, a);
    }
  }

  // Sweeping gothic side wings on cores & inner/Order towers
  for (const side of [-1, 1] as const) {
    const baseAng = side > 0 ? -0.14 : PI + 0.14;
    if (isCore) {
      for (let k = 0; k < 3; k++) {
        const reach = teamIdx ? 3.07 - k * 0.39 : 2.21 + k * 0.38;
        const tipH = teamIdx ? 4.97 - 0.89 * k : 4.77 - 0.75 * k;
        buildSculptedButtress(
          body,
          0,
          0,
          baseAng + k * 0.24 * side,
          [
            [0.44, 1.83, 0.34, 0.43],
            [1.71, 2.46, 0.24, 0.42],
            [tipH * 0.69, reach + 0.27, 0.18, 0.25],
            [tipH, reach, 0, 0],
          ],
          pal,
        );
      }
    } else if (teamIdx === 0 || tier === 2) {
      const wingCount = tier === 2 ? 3 : 2;
      for (let k = 0; k < wingCount; k++) {
        const reach = teamIdx ? 1.86 : 1.57 + k * 0.19;
        const tipH = 3.82 - k * 0.58 + (tier === 2 ? 0.47 : 0);
        buildSculptedButtress(
          body,
          0,
          0,
          baseAng + k * 0.2 * side,
          [
            [0.46, 0.81, 0.19, 0.21],
            [1.46, 1.04 + k * 0.2, 0.25, 0.44],
            [tipH * 0.72, reach - 0.22, 0.21, 0.28],
            [tipH * 0.91, reach - 0.1, 0.11, 0.14],
            [tipH, reach, 0, 0],
          ],
          pal,
        );
      }
    }
  }

  const crystalY = isCore ? 2.14 : 3.05;
  const crystalH = isCore ? 3.82 : tier === 2 ? 1.97 : 1.66;
  const cradleY = isCore ? 1.73 : 2.8;
  const cradleR = isCore ? 1.25 : 0.62;

  accents.pillar(0, 0, cradleY, 0.055, cradleR, cradleR, scaleColor(pal.gem, 0.63), 16);
  body.pillar(0, 0, cradleY + 0.053, 0.021, 0.91 * cradleR, 0.91 * cradleR, pal.dark, 16);
  body.pillar(0, 0, cradleY + 0.073, 0.036, 0.73 * cradleR, 0.68 * cradleR, pal.metal, 16);
  accents.pillar(0, 0, cradleY + 0.106, 0.014, cradleR * 0.59, cradleR * 0.59, pal.gem, 16);
  buildFacetedCrystal(crystal, 0, 0, 0, isCore ? 1.02 : 0.52, crystalH, pal, isCore ? 8 : 5);

  // Orbiting bronze-gold runic rings around floating crystal
  const ringCount = teamIdx ? 1 : 2;
  for (let r = 0; r < ringCount; r++) {
    const ringRad = isCore ? 1.12 : 0.57;
    const pt = (a: number, rad: number, dy: number, col: number): number =>
      crystal.v(cos(a) * rad, crystalH * 0.46 + sin(a + r * PI) * crystalH * 0.153 + dy, rad * sin(a), col);
    for (let seg = 0; seg < 32; seg++) {
      if (seg % 8 === 7) continue;
      const a0 = (seg * TAU) / 32;
      const a1 = a0 + TAU / 32;
      crystal.quad(
        pt(a0, ringRad, 0, pal.metal),
        pt(a0, ringRad, 0.059, pal.trim),
        pt(a1, ringRad, 0.059, pal.trim),
        pt(a1, ringRad, 0, pal.metal),
      );
    }
  }

  body.toMesh(group, sculptMat, castShadows, true);
  accents.toMesh(group, accentMat, false, false);
  const crystalMesh = crystal.toMesh(group, crystalMat, false, false)!;
  crystalMesh.position.y = crystalY;
  const glow = addGlowSprite(
    group,
    0,
    crystalY + crystalH * 0.59,
    0.08,
    isCore ? 6.1 : 3.0,
    isCore ? 6.3 : 3.1,
    pal.gem,
    0.51,
  );

  const update = (timeSec: number, hpRatio: number): void => {
    const alive = clamp01(hpRatio);
    crystalMesh.rotation.y = timeSec * 0.76;
    crystalMesh.position.y = crystalY + 0.11 * sin(timeSec * 2.38 + teamIdx * 3.1);
    crystalMesh.visible = alive > 0;
    glow.material.opacity = alive === 0 ? 0 : (0.21 + 0.07 * sin(timeSec * 2.5)) * (0.5 + alive * 0.5);
    glow.position.y = crystalMesh.position.y + crystalH * 0.59;
  };

  return { root: group, crystalYOffset: crystalY + crystalH * 0.55, update };
}

// ---------------------------------------------------------------------------
// Base Pylons & Waving Faction Banners (`ov`)
// ---------------------------------------------------------------------------

function buildBaseBannerOrObelisk(
  stoneB: GeoBuilder,
  glowB: GeoBuilder,
  clothB: GeoBuilder,
  x: number,
  z: number,
  scale: number,
  teamIdx: 0 | 1,
  isBanner: boolean,
  sampleY: (x: number, z: number) => number,
): void {
  const gy = sampleY(x, z) - 0.09;
  const pal = FACTION_ARCH_PALETTES[teamIdx];
  const seg = (y0: number, r0: number, r1: number, y1: number, col: number): void => {
    stoneB.pillar(x, z, gy + y0 * scale, (y1 - y0) * scale, scale * r0, scale * r1, col, 6, PI / 6);
  };
  seg(-0.17, 0.96, 0.89, 0.23, pal.dark);
  seg(0.23, 0.89, 0.68, 0.45, pal.stone);
  seg(0.45, 0.67, 0.6, 0.54, pal.metal);
  seg(0.54, 0.55, 0.36, 1.82, pal.wall);
  seg(0.55, 0.59, 0.53, 0.72, pal.stone);
  seg(1.63, 0.42, 0.48, 1.72, pal.metal);
  for (let i = 0; i < 6; i++) {
    const a = (i * PI) / 3;
    const ca = cos(a);
    const sa = sin(a);
    stoneB.pillar(
      x + ca * 0.51 * scale,
      z + sa * 0.51 * scale,
      gy + 0.55 * scale,
      0.94 * scale,
      0.11 * scale,
      0.05 * scale,
      pal.metal,
      4,
      a,
      -0.11 * ca * scale,
      -0.11 * sa * scale,
    );
  }
  seg(1.82, 0.38, 0.57, 1.96, pal.metal);
  seg(1.96, 0.57, 0.52, 2.08, pal.stone);

  if (isBanner) {
    seg(2.08, 0.09, 0.071, 4.81, pal.metal);
    for (let i = 0; i < 6; i++) {
      const a = ((i + 0.5) * TAU) / 6;
      buildFacetedCrystal(
        glowB,
        x + 0.48 * scale * cos(a),
        gy + 0.88 * scale,
        z + 0.48 * scale * sin(a),
        0.052 * scale,
        0.54 * scale,
        pal,
        4,
      );
    }
    seg(4.81, 0.16, 0.004, 5.24, pal.trim);

    const dir = x + z > 0 ? 1 : -1;
    let prevCol: number[] | null = null;
    if (!clothB.uv) clothB.uv = [];
    if (!clothB.weight) clothB.weight = [];
    const rows: readonly (readonly [number, number])[] = [
      [0, pal.trim],
      [0.04, pal.cloth],
      [0.37, pal.cloth],
      [0.64, pal.cloth],
      [0.93, pal.cloth],
      [1, pal.metal],
    ];
    for (let g = 0; g <= 14; g++) {
      const u = g / 14;
      const topY = 4.56 - u * 0.46 + 0.13 * sin(8 * u);
      const dropH = 1.18 - 0.21 * u * u * u * u;
      const colVerts: number[] = [];
      for (const [vFrac, col] of rows) {
        const notch = (vFrac === 0.64 || vFrac === 0.37) && u > 0.84 ? u - 0.18 * (u - 0.84) * 6 : u;
        colVerts.push(
          clothB.v(
            x + notch * 1.96 * dir * scale,
            gy + (topY - vFrac * dropH) * scale,
            z + scale * 0.21 * sin(notch * 9),
            col,
          ),
        );
        clothB.weight.push(u);
        clothB.uv.push(u, vFrac);
      }
      if (prevCol) {
        for (let r = 1; r < colVerts.length; r++) {
          clothB.quad(prevCol[r - 1]!, prevCol[r]!, colVerts[r]!, colVerts[r - 1]!);
        }
      }
      prevCol = colVerts;
    }
  } else {
    buildFacetedCrystal(glowB, x, gy + 2.22 * scale, z, 0.27 * scale, 0.89 * scale, pal);
    for (let i = 0; i < 3; i++) {
      const a = (i * TAU) / 3;
      stoneB.pillar(
        x + 0.37 * scale * cos(a),
        z + 0.37 * scale * sin(a),
        gy + 1.95 * scale,
        0.75 * scale,
        0.14 * scale,
        0.005,
        pal.metal,
        4,
      );
    }
    for (let i = 0; i < 6; i++) {
      const a = ((i + 0.5) * TAU) / 6;
      buildFacetedCrystal(
        glowB,
        x + 0.41 * scale * cos(a),
        gy + 0.73 * scale,
        z + 0.41 * scale * sin(a),
        0.043 * scale,
        0.88 * scale,
        pal,
        4,
      );
    }
  }
}

// ---------------------------------------------------------------------------
// Carved Mid-River Bridge Approaches & Stone Piers (`lv`)
// ---------------------------------------------------------------------------

function buildRiverBridgePier(
  stoneB: GeoBuilder,
  glowB: GeoBuilder,
  rockB: GeoBuilder,
  bakeAO: (x: number, z: number, r: number, darken?: number) => void,
  teamIdx: 0 | 1,
  sideSign: -1 | 1,
  rand: () => number,
  sampleY: (x: number, z: number) => number,
): { x: number; y: number; z: number } {
  const pal = FACTION_ARCH_PALETTES[teamIdx];
  const bankSign = teamIdx ? -1 : 1;
  const toWorld = (along: number, across: number): [number, number] => [
    (sideSign * along - bankSign * across) * SQRT1_2,
    (sideSign * along + bankSign * across) * SQRT1_2,
  ];
  const [px, pz] = toWorld(4.78, 6.15);
  const gy = sampleY(px, pz);
  bakeAO(px, pz, 2.31, 0.86);
  const pierH = (sideSign === 1 ? 1.36 : 2.21) * (teamIdx ? 0.93 : 1);

  const chamferBox = (
    along: number,
    across: number,
    wA: number,
    wB: number,
    y0: number,
    y1: number,
    col: number | THREE.Color,
    chamf = 0.25,
    shiftA = 0,
    topScale = 1,
  ): void => {
    const pts: readonly (readonly [number, number])[] = [
      [1, 1 - chamf],
      [1 - chamf, 1],
      [-1 + chamf, 1],
      [-1, 1 - chamf],
      [-1, -1 + chamf],
      [-1 + chamf, -1],
      [1 - chamf, -1],
      [1, -1 + chamf],
    ];
    const makeRing = (yOff: number, sc: number, sh: number, shade: number): number[] =>
      pts.map(([u, v]) => {
        const [wx, wz] = toWorld(along + u * wA * sc + sh, across + v * wB * sc);
        return stoneB.v(wx, gy + yOff, wz, col, shade * (1 - 0.1 * v));
      });
    const bot = makeRing(y0, 1, 0, 0.51);
    const top = makeRing(y1, topScale, shiftA, 1);
    if (sideSign !== bankSign) {
      bot.reverse();
      top.reverse();
    }
    stoneB.band(bot, top);
    stoneB.cap(top);
  };

  chamferBox(4.75, 6.2, 1.08, 1.27, -0.65, 0.15, pal.dark);
  chamferBox(4.75, 6.2, 0.99, 1.15, 0.15, 0.33, pal.stone, 0.19, 0, 0.93);
  chamferBox(4.75, 6.2, 0.88, 1.07, 0.33, 0.39, pal.metal);
  chamferBox(4.75, 6.2, 0.85, 1.02, 0.39, pierH * 0.76, pal.wall, 0.33, 0.055, 0.81);
  chamferBox(4.8, 6.2, 0.74, 0.87, pierH * 0.76, pierH * 0.82, pal.metal, 0.36);
  chamferBox(4.8, 6.2, 0.74, 0.87, pierH * 0.82, pierH * 0.94, pal.stone, 0.36, 0, 0.88);
  chamferBox(4.8, 6.2, 0.61, 0.73, pierH * 0.94, pierH, pal.dark, 0.36);

  const buttressAng = sideSign > 0 ? PI * 0.25 : -PI * 0.75;
  for (const s of [-1, 1] as const) {
    const ac = 6.2 + s * 0.52;
    const [bx, bz] = toWorld(4.5, ac);
    buildSculptedButtress(
      stoneB,
      bx,
      bz,
      buttressAng,
      [
        [gy + 0.41, 0.52, 0.23, 0.36],
        [gy + pierH, 0.6, 0.27, 0.27],
        [gy + pierH + 0.37, 0.46, 0.23, 0.16],
        [gy + pierH + 0.79, 0.21, 0.07, 0.08],
        [gy + pierH + 0.93, 0.04, 0, 0],
      ],
      pal,
    );
    chamferBox(4.1, ac, 0.13, 0.11, 0.29, pierH * 0.76, pal.metal, 0.41, 0.14, 0.68);
  }

  stoneB.pillar(px, pz, gy + pierH - 0.05, 0.12, 0.51, 0.43, pal.metal, 8);
  stoneB.pillar(px, pz, gy + pierH + 0.064, 0.053, 0.36, 0.29, pal.dark, 8);
  buildFacetedCrystal(glowB, px, gy + pierH + 0.06, pz, 0.175, 0.68, pal, 5);
  const [fx, fz] = toWorld(4.03, 6.2);
  buildFacetedCrystal(glowB, fx, gy + 0.44, fz, 0.086, pierH * 0.64 - 0.34, pal, 4);

  // Stepped bridge causeway blocks descending toward river ford
  for (let m = 0; m < 4; m++) {
    const ac = 4.42 - m * 0.97;
    const al = 4.71 + m * 0.09;
    const stepY = 0.13 - 0.143 * m;
    const isSubmerged = m > 1;
    const slabCol = mixColor(pal.stone, 0x345658, 0.22 + 0.17 * m);
    if (!isSubmerged) {
      chamferBox(al, ac, 0.62, 0.48, -0.77, stepY, pal.wall, 0.17);
      chamferBox(al, ac, 0.58, 0.49, stepY, stepY + 0.16, slabCol, 0.2, 0, 0.91);
      chamferBox(al, ac, 0.034, 0.4, stepY + 0.154, stepY + 0.17, pal.metal, 0.12);
      for (const s of [-1, 1] as const) {
        chamferBox(al + s * 0.34, ac, 0.016, 0.42, stepY + 0.154, stepY + 0.17, pal.metal, 0.12);
      }
    }
    const [wx, wz] = toWorld(al, ac);
    bakeAO(wx, wz, 0.91, 0.68);
    if (isSubmerged) {
      for (let d = 0; d < 9; d++) {
        buildRock(rockB, wx + (rand() - 0.5) * 1.29, -0.129, wz + (rand() - 0.5) * 1.21, 0.08 + rand() * 0.39, 0.13 + rand() * 0.21, slabCol, rand, 0.75);
      }
    } else {
      for (let d = 0; d < 8; d++) {
        const [rx, rz] = toWorld(al + 0.49 + rand() * 0.33, ac + (rand() - 0.5) * 1.3);
        buildRock(rockB, rx, sampleY(rx, rz) - 0.05, rz, 0.1 + 0.31 * rand(), 0.09 + rand() * 0.21, slabCol, rand);
      }
    }
  }

  // Carved stone parapet pillars bordering the approach
  for (let m = 0; m < 6; m++) {
    const [bx, bz] = toWorld(4.39 + rand() * 0.32, 7.85 + m * 1.07);
    if (m === 3) continue;
    const by = sampleY(bx, bz);
    const h = 0.09 + rand() * 0.27;
    const col = mixColor(pal.stone, teamIdx ? 0x4b3b42 : 0x4c5857, 0.12 + 0.54 * rand());
    const rot = (rand() - 0.5) * 0.29;
    const sides = m % 3 === 0 ? 5 : 4;
    stoneB.pillar(bx, bz, by - 0.19, h + 0.19, 0.72, 0.6, pal.wall, sides, rot);
    stoneB.pillar(bx, bz, by + h, 0.095, 0.66, 0.58, col, sides, rot);
    for (let d = 0; d < 5; d++) {
      const [rx, rz] = toWorld(4.49 + rand() * 0.85, 7.85 + m * 1.07 + (rand() - 0.5) * 1.32);
      buildRock(rockB, rx, sampleY(rx, rz) - 0.04, rz, 0.1 + 0.24 * rand(), 0.1 + rand() * 0.14, col, rand);
    }
    bakeAO(bx, bz, 0.95, 0.59);
  }

  return { x: px, y: gy + pierH + 0.43, z: pz };
}

// ---------------------------------------------------------------------------
// Camp Fire Brazier (`dv`) & Tower Octagonal Plinth (`uv`)
// ---------------------------------------------------------------------------

function buildCampBrazier(
  stoneB: GeoBuilder,
  fireB: GeoBuilder,
  x: number,
  z: number,
  rand: () => number,
  sampleY: (x: number, z: number) => number,
): void {
  const gy = sampleY(x, z);
  for (let i = 0; i < 7; i++) {
    const a = (i * TAU) / 7;
    buildRock(stoneB, x + 0.42 * cos(a), gy, z + 0.42 * sin(a), 0.23, 0.26, 0x625d59, rand);
  }
  stoneB.pillar(x, z, gy, 0.19, 0.45, 0.33, 0x3b3532, 7);
  for (let i = 0; i < 4; i++) {
    const a = (i * TAU) / 4;
    fireB.pillar(
      x + 0.14 * cos(a),
      z + 0.14 * sin(a),
      gy + 0.13,
      0.36 + rand() * 0.44,
      0.2,
      0.013,
      i % 2 ? 0xff892c : 0xffc447,
      5,
      0,
      0.16 * sin(a),
      0.1 * cos(a),
    );
  }
}

function buildTowerPlinth(
  builder: GeoBuilder,
  x: number,
  z: number,
  pal: FactionArchPalette,
  sampleY: (x: number, z: number) => number,
): void {
  const trimMix = mixColor(pal.trim, pal.wall, 0.51);
  for (let i = 0; i < 16; i++) {
    const a = (i * PI) / 8;
    const isCardinal = i % 4 === 2;
    const segCol = mixColor(pal.dark, pal.stone, 0.36 + 0.094 * cos(a * 5));
    buildArcBand(builder, x, z, 1.13, 0.68, segCol, sampleY, a - 0.187, 0.374, 0.108, 72);
    buildArcBand(builder, x, z, 1.79, 0.054, trimMix, sampleY, a - 0.186, 0.372, 0.116, 72);
    if (i % 2 === 0) {
      const ca = cos(a);
      const sa = sin(a);
      const pt = (rad: number, lat: number, col: number | THREE.Color, shade: number): number => {
        const px = x + ca * rad - sa * lat;
        const pz = z + sa * rad + ca * lat;
        return builder.v(px, sampleY(px, pz) + 0.121, pz, col, shade);
      };
      const v0 = pt(1.47, 0, trimMix, 0.63);
      const v1 = pt(1.83, -0.17, pal.metal, 0.7);
      const v2 = pt(isCardinal ? 2.23 : 2.08, 0, trimMix, 1.23);
      const v3 = pt(1.83, 0.17, trimMix, 1.16);
      builder.tri(v0, v1, v2);
      builder.tri(v0, v2, v3);
    }
  }
}

// ---------------------------------------------------------------------------
// Lane Segment Helper
// ---------------------------------------------------------------------------

interface LaneSeg {
  readonly x: number;
  readonly z: number;
  readonly dx: number;
  readonly dz: number;
  readonly len: number;
}

function compileLaneSegs(topology: MapTopology): LaneSeg[] {
  const segs: LaneSeg[] = [];
  for (const lane of topology.lanes) {
    for (let i = 1; i < lane.waypoints.length; i++) {
      const a = lane.waypoints[i - 1]!;
      const b = lane.waypoints[i]!;
      const len = hypot(b.x - a.x, b.z - a.z);
      if (len > 1e-4) {
        segs.push({ x: a.x, z: a.z, dx: (b.x - a.x) / len, dz: (b.z - a.z) / len, len });
      }
    }
  }
  return segs;
}

function distToLanes(segs: readonly LaneSeg[], x: number, z: number): number {
  let best = 1e4;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const rx = x - s.x;
    const rz = z - s.z;
    const proj = max(0, min(s.len, rx * s.dx + rz * s.dz));
    const d2 = (rx - proj * s.dx) ** 2 + (rz - proj * s.dz) ** 2;
    if (d2 < best) best = d2;
  }
  return sqrt(best);
}

// ---------------------------------------------------------------------------
// Dynamic 168×168 Fog of War (`rM`)
// ---------------------------------------------------------------------------

interface FogOfWarHandle {
  update(snapshot: RenderSnapshot, force?: boolean): void;
  dispose(): void;
}

function createFogOfWar(scene: THREE.Scene, topology: MapTopology): FogOfWarHandle {
  const RES = 168;
  const WORLD_SIZE = 144;
  const STEP = WORLD_SIZE / RES;
  const pixels = new Uint8Array(RES * RES * 4);
  pixels.fill(255);

  const tex = new THREE.DataTexture(pixels, RES, RES, THREE.RGBAFormat);
  tex.flipY = true;
  tex.generateMipmaps = false;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;

  const geo = new THREE.PlaneGeometry(WORLD_SIZE, WORLD_SIZE, 128, 128);
  geo.rotateX(-PI / 2);
  const pos = geo.attributes.position as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const wx = pos.getX(i);
    const wz = pos.getZ(i);
    pos.setY(i, max(0, topology.sampleGroundHeight(wx, wz)) + 0.19);
  }
  const mat = new THREE.MeshBasicMaterial({
    color: 0x09111c,
    map: tex,
    transparent: true,
    depthWrite: false,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.renderOrder = 1;
  scene.add(mesh);

  // Spatial tree lookup for fast sight-line occlusion
  const gridCells = 26;
  const cellSpan = 4;
  const treeGrid: Array<Array<{ x: number; z: number; r: number }>> = Array.from(
    { length: gridCells * gridCells },
    () => [],
  );
  const toCell = (v: number): number => max(0, min(gridCells - 1, floor((v + 50) / cellSpan)));
  for (const t of topology.trees) {
    const entry = { x: t.x, z: t.z, r: t.radius };
    for (let cx = toCell(t.x - 2.4); cx <= toCell(t.x + 2.4); cx++) {
      for (let cz = toCell(t.z - 2.4); cz <= toCell(t.z + 2.4); cz++) {
        treeGrid[cx + gridCells * cz]!.push(entry);
      }
    }
  }

  const hasLineOfSight = (ax: number, az: number, bx: number, bz: number): boolean => {
    const dx = bx - ax;
    const dz = bz - az;
    const steps = max(1, Math.ceil(max(abs(dx), abs(dz)) / 3));
    let lastCell: Array<{ x: number; z: number; r: number }> | null = null;
    const lenSq = dx * dx + dz * dz;
    for (let s = 0; s <= steps; s++) {
      const px = ax + (dx * s) / steps;
      const pz = az + (dz * s) / steps;
      const cell = treeGrid[toCell(px) + gridCells * toCell(pz)]!;
      if (cell !== lastCell) {
        lastCell = cell;
        for (let i = 0; i < cell.length; i++) {
          const tr = cell[i]!;
          const proj = lenSq < 1e-6 ? 0 : clamp01(((tr.x - ax) * dx + (tr.z - az) * dz) / lenSq);
          const distSq = (tr.x - ax - dx * proj) ** 2 + (tr.z - az - dz * proj) ** 2;
          if (distSq < tr.r * tr.r - 2e-4) return false;
        }
      }
    }
    return true;
  };

  const cellCoords = new Float32Array(RES * RES * 2);
  const cellTier = new Uint8Array(RES * RES);
  for (let idx = 0; idx < RES * RES; idx++) {
    const wx = ((idx % RES) + 0.5) * STEP - 72;
    const wz = (floor(idx / RES) + 0.5) * STEP - 72;
    cellCoords[idx * 2] = wx;
    cellCoords[idx * 2 + 1] = wz;
    cellTier[idx] = topology.sampleElevationTier(wx, wz);
  }

  let lastUpdateSec = -1;

  return {
    update(snapshot: RenderSnapshot, force = false): void {
      if (!force && abs(lastUpdateSec - snapshot.timeSec) < 0.115) return;
      lastUpdateSec = snapshot.timeSec;

      for (let i = 3; i < pixels.length; i += 4) {
        pixels[i] = 162;
      }

      const playerHero = snapshot.heroes.find((h) => h.id === snapshot.playerId);
      const playerTeam: TeamId = playerHero?.team === "vermilion" ? "vermilion" : "azure";

      const stampVision = (
        ux: number,
        uz: number,
        vision: number,
        ignoresHeight: boolean,
        unitTier: number,
      ): void => {
        const v2 = vision * vision;
        const x0 = max(0, floor((ux + 72 - vision) / STEP));
        const z0 = max(0, floor((uz + 72 - vision) / STEP));
        const span = Math.ceil((2 * vision) / STEP);
        const x1 = min(RES - 1, x0 + span);
        const z1 = min(RES - 1, z0 + span);
        for (let gz = z0; gz <= z1; gz++) {
          const rowOff = gz * RES;
          for (let gx = x0; gx <= x1; gx++) {
            const bi = rowOff + gx;
            const alphaIdx = bi * 4 + 3;
            if (pixels[alphaIdx] === 0) continue;
            const cx = cellCoords[bi * 2]!;
            const cz = cellCoords[bi * 2 + 1]!;
            const d2 = (ux - cx) ** 2 + (uz - cz) ** 2;
            if (d2 > v2) continue;
            if (d2 >= 2.8 * 2.8) {
              if (!ignoresHeight && d2 > 5.35 * 5.35 && unitTier < cellTier[bi]!) continue;
              if (!hasLineOfSight(ux, uz, cx, cz)) continue;
            }
            const nextAlpha = max(0, (d2 / v2 - 0.72) * 592);
            if (nextAlpha < pixels[alphaIdx]!) {
              pixels[alphaIdx] = nextAlpha;
            }
          }
        }
      };

      for (const h of snapshot.heroes) {
        if (!h.dead && h.team === playerTeam) stampVision(h.x, h.z, h.visionRadius, false, h.elevationTier);
      }
      for (const m of snapshot.minions) {
        if (!m.dead && m.team === playerTeam) stampVision(m.x, m.z, m.visionRadius, false, m.elevationTier);
      }
      for (const t of snapshot.towers) {
        if (!t.dead && t.team === playerTeam) stampVision(t.x, t.z, t.visionRadius, true, 2);
      }
      for (const c of snapshot.cores) {
        if (!c.dead && c.team === playerTeam) stampVision(c.x, c.z, c.visionRadius, true, 2);
      }
      for (const w of snapshot.wards) {
        if (!w.dead && w.team === playerTeam) stampVision(w.x, w.z, w.visionRadius, true, 2);
      }

      tex.needsUpdate = true;
    },
    dispose(): void {
      scene.remove(mesh);
      geo.dispose();
      mat.dispose();
      tex.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// Public Handle & World Factory (`createArenaWorld`)
// ---------------------------------------------------------------------------

export interface ArenaWorldOptions {
  readonly isSoftwareRenderer?: boolean;
}

export interface ArenaWorldHandle {
  readonly root: THREE.Group;
  readonly hemiLight: THREE.HemisphereLight;
  readonly sunLight: THREE.DirectionalLight;
  readonly rimLight: THREE.DirectionalLight;
  update(
    snapshot: RenderSnapshot,
    dt: number,
    elapsedSec: number,
    focusPos: Vec2,
    heroPos: Vec2 | null,
    entityPosLookup: ReadonlyMap<number, THREE.Vector3>,
  ): void;
  updateShadows(entries: readonly { x: number; y: number; z: number; radius: number }[]): void;
  resetFog(snapshot: RenderSnapshot): void;
  dispose(): void;
}

export function createArenaWorld(
  scene: THREE.Scene,
  _theme: RunespireTheme,
  topology: MapTopology,
  textures: RunespireTextureBundle,
  options?: ArenaWorldOptions,
): ArenaWorldHandle {
  const isSoftware = Boolean(options?.isSoftwareRenderer);
  const castShadows = !isSoftware;
  const sampleY = topology.sampleGroundHeight;

  const root = new THREE.Group();
  root.name = "RunespireValeWorld";
  scene.add(root);

  // -------------------------------------------------------------------------
  // 1. Chiaroscuro Golden-Eclipse & Twilight Lighting Rig (follows focus)
  // -------------------------------------------------------------------------
  const dayHemiColor = new THREE.Color(0xc2dcf8);
  const duskHemiColor = new THREE.Color(0x88b0e8);
  const hemiLight = new THREE.HemisphereLight(0xc2dcf8, 0x8f856e, 1.44);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xffe9be, 2.55);
  sunLight.castShadow = castShadows;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.normalBias = 0.027;
  sunLight.shadow.bias = -0.0004;
  sunLight.shadow.camera.left = -28;
  sunLight.shadow.camera.right = 28;
  sunLight.shadow.camera.top = 28;
  sunLight.shadow.camera.bottom = -28;
  sunLight.shadow.camera.near = 1;
  sunLight.shadow.camera.far = 125;
  sunLight.shadow.camera.updateProjectionMatrix();
  scene.add(sunLight, sunLight.target);

  const rimLight = new THREE.DirectionalLight(0x82c6ff, 0.66);
  rimLight.position.set(2, 4, -8);
  scene.add(rimLight);

  // Shared uniforms
  const focusUniform = { value: new THREE.Vector2(0, 0) };
  const heroCenterUniform = { value: new THREE.Vector3(0, 1.24, 0) };
  const timeUniform = { value: 0 };

  const rand = createSeededRng(214533);
  const laneSegs = compileLaneSegs(topology);

  // -------------------------------------------------------------------------
  // 2. 144×144 High-Density Watershed Heightfield (344×344, 8×8 Tiles) + AO Baker (`ev`)
  // -------------------------------------------------------------------------
  const TERRAIN_SPAN = 144;
  const TERRAIN_SEGS = 344;
  const CELL_STEP = TERRAIN_SPAN / TERRAIN_SEGS;
  const terrainGeo = new THREE.PlaneGeometry(TERRAIN_SPAN, TERRAIN_SPAN, TERRAIN_SEGS, TERRAIN_SEGS);
  terrainGeo.rotateX(-PI / 2);
  const tPos = terrainGeo.attributes.position as THREE.BufferAttribute;
  const tCol = new THREE.BufferAttribute(new Float32Array(tPos.count * 3), 3);
  const tmpColA = new THREE.Color();
  const tmpColB = new THREE.Color();

  for (let i = 0; i < tPos.count; i++) {
    const wx = tPos.getX(i);
    const wz = tPos.getZ(i);
    const riverS = sampleRiverSignedDist(wx, wz);
    const gy = sampleY(wx, wz);
    const riverAbs = abs(riverS);
    const isCrimson = riverS < 0;
    const n1 = samplePainterlyNoise(wx * 0.15, wz * 0.15);
    const n2 = samplePainterlyNoise(wx * 0.65, wz * 0.65);
    const n3 = samplePainterlyNoise(wx * 1.7, wz * 1.7);
    const blend = 0.56 * n1 + 0.33 * n2 + 0.11 * n3;
    const roadDist = distToLanes(laneSegs, wx, wz) + 0.85 * (n2 - 0.5) + 0.4 * (n3 - 0.5);
    const nearCamp = topology.jungleCamps.some(
      (c) => (c.position.x - wx) ** 2 + (c.position.z - wz) ** 2 < (2.8 + n2) ** 2,
    );

    // Dark Epic Western High-Fantasy ground palette:
    // Order Spire half: rain-washed deep emerald moss -> sunlit warm highland olive
    // Crimson Citadel half: shadowed obsidian-plum earth -> scorched bronze-umber
    tmpColA.copy(getColor(isCrimson ? 0x2b242c : 0x16382b));
    tmpColA.lerp(getColor(isCrimson ? 0x7a5442 : 0x6f844e), smoothstep(0.24, 0.9, blend) * 0.96);
    if (nearCamp) {
      tmpColA.lerp(getColor(isCrimson ? 0x8a6450 : 0x868a62), 0.61);
    }

    // Weathered basalt stone lane underlay
    tmpColB.copy(getColor(isCrimson ? 0x5c5256 : 0x6b706a)).multiplyScalar(0.67 + 0.52 * n1 + 0.19 * n2);
    const roadWeight = max(1 - smoothstep(1.8, 3.8, roadDist), 1 - smoothstep(5.2, 7, baseCornerDist(wx, wz)));
    tmpColA.lerp(tmpColB, roadWeight);

    // Riverbank pebbles & deep twilight riverbed
    if (riverAbs < 6.6) {
      tmpColA.lerp(getColor(0x7c8276), 0.69 * (1 - smoothstep(4.3, 6.5, riverAbs + 0.5 * n2)));
      tmpColA.lerp(getColor(0x1f4556), 1 - smoothstep(1.6, 4.6, riverAbs + 0.54 * n3));
    }

    // Micro grain + outer canyon cliff darkening
    tmpColA.multiplyScalar((0.8 + 0.33 * n3 + 0.12 * n2) * (1 - 0.73 * smoothstep(45.4, 58, max(abs(wx), abs(wz)))));
    tPos.setY(i, gy);
    tCol.setXYZ(i, tmpColA.r, tmpColA.g, tmpColA.b);
  }
  terrainGeo.setAttribute("color", tCol);
  terrainGeo.computeVertexNormals();

  const terrainMat = createPainterlyTerrainMaterial();
  const TILE_DIM = 8;
  const TILE_CELLS = TERRAIN_SEGS / TILE_DIM;
  const srcIndex = terrainGeo.index!.array;
  for (let ty = 0; ty < TILE_DIM; ty++) {
    for (let tx = 0; tx < TILE_DIM; tx++) {
      const tileGeo = new THREE.BufferGeometry();
      const idxArr = new Uint32Array(TILE_CELLS * TILE_CELLS * 6);
      tileGeo.setAttribute("position", tPos);
      tileGeo.setAttribute("color", tCol);
      tileGeo.setAttribute("normal", terrainGeo.attributes.normal!);
      for (let row = 0; row < TILE_CELLS; row++) {
        const srcOff = ((ty * TILE_CELLS + row) * TERRAIN_SEGS + tx * TILE_CELLS) * 6;
        idxArr.set(srcIndex.subarray(srcOff, srcOff + TILE_CELLS * 6), row * TILE_CELLS * 6);
      }
      tileGeo.setIndex(new THREE.BufferAttribute(idxArr, 1));
      const minX = TERRAIN_SPAN * (tx / TILE_DIM - 0.5);
      const minZ = TERRAIN_SPAN * (ty / TILE_DIM - 0.5);
      tileGeo.boundingBox = new THREE.Box3(
        new THREE.Vector3(minX, -0.2, minZ),
        new THREE.Vector3(minX + TERRAIN_SPAN / TILE_DIM, 5.7, minZ + TERRAIN_SPAN / TILE_DIM),
      );
      tileGeo.boundingSphere = tileGeo.boundingBox.getBoundingSphere(new THREE.Sphere());
      const tileMesh = new THREE.Mesh(tileGeo, terrainMat);
      tileMesh.name = "RunespireTerrainTile";
      tileMesh.receiveShadow = true;
      root.add(tileMesh);
    }
  }
  terrainGeo.dispose();

  const bakeGroundAO = (wx: number, wz: number, radius: number, darken = 0.62): void => {
    const gx = (wx + 72) / CELL_STEP;
    const gz = (wz + 72) / CELL_STEP;
    const gr = radius / CELL_STEP;
    const colArr = tCol.array as Float32Array;
    for (let iz = max(0, floor(gz - gr)); iz <= min(TERRAIN_SEGS, gz + gr); iz++) {
      for (let ix = max(0, floor(gx - gr)); ix <= min(TERRAIN_SEGS, gx + gr); ix++) {
        const falloff = 1 - clamp01(((ix - gx) ** 2 + (iz - gz) ** 2) / (gr * gr));
        const mult = 1 - darken * falloff * falloff;
        const ptr = (iz * (TERRAIN_SEGS + 1) + ix) * 3;
        colArr[ptr] = colArr[ptr]! * mult;
        colArr[ptr + 1] = colArr[ptr + 1]! * mult;
        colArr[ptr + 2] = colArr[ptr + 2]! * mult;
      }
    }
  };

  // -------------------------------------------------------------------------
  // 3. Curved Translucent Serpent River (`nv`)
  // -------------------------------------------------------------------------
  {
    const riverGeo = new THREE.PlaneGeometry(9.25, 180, 14, 280);
    riverGeo.rotateX(-PI / 2);
    const rPos = riverGeo.attributes.position as THREE.BufferAttribute;
    const rUv = riverGeo.attributes.uv as THREE.BufferAttribute;
    for (let i = 0; i < rPos.count; i++) {
      const along = rPos.getZ(i);
      const across = rPos.getX(i);
      const bent = across + riverCenterBend(along);
      rPos.setXYZ(i, (along - bent) * SQRT1_2, 0.012, (along + bent) * SQRT1_2);
      rUv.setXY(i, along, across);
    }
    riverGeo.computeVertexNormals();

    const riverMat = new THREE.MeshLambertMaterial({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    (riverMat as THREE.Material & { forceSinglePass?: boolean }).forceSinglePass = true;
    riverMat.onBeforeCompile = (shader) => {
      shader.uniforms.gTime = timeUniform;
      shader.uniforms.tile = { value: getPaperNoiseTexture() };
      shader.vertexShader =
        "varying vec2 riverUV;\n" +
        shader.vertexShader.replace(
          "#include <begin_vertex>",
          `#include <begin_vertex>
          riverUV = uv;`,
        );
      shader.fragmentShader =
        "varying vec2 riverUV; uniform sampler2D tile; uniform float gTime;\n" +
        shader.fragmentShader.replace(
          "#include <color_fragment>",
          `#include <color_fragment>
          vec2 p = riverUV;
          vec3 a = texture2D(tile, p * vec2(0.058, 0.128) - vec2(0.032, 0.012) * gTime).rgb;
          vec3 b = texture2D(tile, p * vec2(0.081, 0.29) + vec2(-0.018, 0.013) * gTime + a.r * 0.03).rgb;
          float rip = clamp(a.r * 0.83 + b.r * 0.42, 0.0, 1.0);
          vec3 bed = texture2D(tile, p * vec2(0.054, 0.106) + vec2(0.11, 0.68)).rgb;
          float z = abs(p.y);
          float shallow = smoothstep(1.0, 4.65, z + 0.89 * bed.r);
          float edge = z + 0.55 * a.r + 0.19 * b.r + 0.9 * (bed.r - 0.5);
          float froth = smoothstep(4.02, 4.10, edge) * (1.0 - smoothstep(4.13, 4.27, edge)) * smoothstep(0.32, 0.76, b.r);
          float wave = sin(p.x * 1.7 - p.y * 10.0 + rip * 15.0 - gTime * 1.27);
          float sheen = smoothstep(0.85, 0.99, wave) * smoothstep(0.57, 0.81, b.r);
          float depth = mix(0.83, 0.38, shallow) * (1.0 - smoothstep(3.89, 4.6, edge));
          // Twilight sapphire-teal river with delicate moonlight foam
          vec3 water = mix(vec3(0.012, 0.072, 0.132), vec3(0.078, 0.228, 0.242), shallow);
          vec3 reflection = vec3(0.068, 0.115, 0.155) * smoothstep(0.4, 0.81, bed.r + 0.15 * b.g + 0.1 * a.r);
          diffuseColor = vec4(water * (0.58 + rip * 0.72) + reflection, depth);
          totalEmissiveRadiance = vec3(0.010, 0.024, 0.036) + vec3(0.54, 0.82, 0.92) * (froth * 0.80 + sheen * 0.38 + smoothstep(0.91, 0.98, rip) * 0.20);`,
        );
    };
    const riverMesh = new THREE.Mesh(riverGeo, riverMat);
    riverMesh.name = "RunespireRiver";
    riverMesh.receiveShadow = true;
    riverMesh.renderOrder = 1;
    root.add(riverMesh);
  }

  // -------------------------------------------------------------------------
  // 4. Static Architectural & Ground Detail Builders (`iv`, `ov`, `lv`, `dv`, `uv`, Boss Pit)
  // -------------------------------------------------------------------------
  const groundBuilder = new GeoBuilder();
  const stoneBuilder = new GeoBuilder();
  const glowBuilder = new GeoBuilder();
  const bannerBuilder = new GeoBuilder();
  bannerBuilder.weight = [];
  bannerBuilder.uv = [];

  // Hand-laid 3D beveled flagstones along all 3 lanes + Fountain Plazas + Jungle Camp Rings (`iv`)
  for (const seg of laneSegs) {
    const ang = Math.atan2(seg.dz, seg.dx);
    for (let row = -3; row <= 3; row++) {
      let along = 0.1 + rand() * 0.65;
      const limit = seg.len - 0.15;
      while (along < limit) {
        const tileLen = 0.8 + rand() * 1.13;
        const lat = row * 0.81 + (rand() - 0.5) * 0.11;
        const wx = seg.x + seg.dx * (along + tileLen * 0.5) - seg.dz * lat;
        const wz = seg.z + seg.dz * (along + tileLen * 0.5) + seg.dx * lat;
        along += tileLen;
        if (
          baseCornerDist(wx, wz) < 6.07 ||
          abs(sampleRiverSignedDist(wx, wz)) < 3.5 ||
          rand() < 0.052 * (row * row) + 0.075
        ) {
          continue;
        }
        const isOrder = wz > wx;
        const col = mixColor(
          isOrder ? 0x626b68 : 0x5c5358,
          isOrder ? 0xaba894 : 0x988886,
          0.16 + 0.53 * rand() + 0.17 * samplePainterlyNoise(wx * 0.32, wz * 0.32),
        );
        const edgeScale = abs(row) === 3 ? 0.51 + rand() * 0.31 : 0.99;
        buildFlagstone(
          groundBuilder,
          wx,
          wz,
          ang + 0.12 * (rand() - 0.5),
          edgeScale * tileLen * 0.51,
          edgeScale * 0.42,
          col,
          rand,
          sampleY,
        );
      }
    }
  }

  // Ornate circular fortress fountain plazas
  for (const sign of [1, -1] as const) {
    const fx = -39 * sign;
    const fz = -fx;
    const isOrder = sign === 1;
    const accent = isOrder ? 0x5ca6e6 : 0xe06040;
    const paving = isOrder ? 0xa2a69c : 0x867a78;
    for (let ring = 0; ring <= 4; ring++) {
      const r = 1.1 + ring;
      const segs = 8 + ring * 6;
      for (let k = 0; k < segs; k++) {
        const a0 = ((k + 0.5 * (ring % 2)) * TAU) / segs;
        buildArcBand(groundBuilder, fx, fz, r, 0.95, scaleColor(paving, 0.76 + rand() * 0.22), sampleY, a0 + 0.015, TAU / segs - 0.03, 0.062, 112);
      }
    }
    for (const r of [2.05, 3.94, 5.92, 6.31]) {
      buildArcBand(groundBuilder, fx, fz, r, 0.105, 0xb89652, sampleY, 0, TAU, 0.106, 120);
    }
    buildArcBand(groundBuilder, fx, fz, 4.13, 0.072, accent, sampleY, 0, TAU, 0.108, 120);
    for (let k = 0; k < 16; k++) {
      const a = (k * PI) / 8;
      buildArcBand(groundBuilder, fx, fz, 5.65, 0.18, accent, sampleY, a - 0.1, 0.2, 0.1, 130);
      buildArcBand(groundBuilder, fx, fz, 6.05, 0.18, 0x6d6e68, sampleY, a - 0.165, 0.33, 0.061, 130);
      const ca = cos(a);
      const sa = sin(a);
      const pt = (rad: number, lat: number): number => {
        const px = fx + ca * rad - sa * lat;
        const pz = fz + sa * rad + ca * lat;
        return groundBuilder.v(px, sampleY(px, pz) + 0.123, pz, accent);
      };
      groundBuilder.quad(pt(3.43, 0), pt(4.22, 0.18), pt(5.22, 0), pt(4.22, -0.18));
    }
  }

  // Jungle camp runic floor circles
  for (const camp of topology.jungleCamps) {
    const cx = camp.position.x;
    const cz = camp.position.z;
    for (let k = 0; k < 12; k++) {
      buildArcBand(groundBuilder, cx, cz, 2.13, 0.19, 0x908c7a, sampleY, (k * PI) / 6, 0.4, 0.07, 84);
    }
    buildArcBand(groundBuilder, cx, cz, 2.44, 0.05, 0xc8a45e, sampleY);
    for (let k = 0; k < 12; k++) {
      buildArcBand(groundBuilder, cx, cz, 3.63, 0.04, 0xa89668, sampleY, (k * PI) / 6, 0.21, 0.094, 84);
    }
  }

  const clearZones: Array<[number, number, number]> = [];
  const pulsingSprites: THREE.Sprite[] = [];

  // Tower plinths, core ground AO, base banners & obelisk pylons
  const towerPlinthCoords: readonly (readonly [number, number])[] = [
    [-26.6, 26.6],
    [-12.87, 12.87],
    [-39, 15.17],
    [-39, -11.21],
    [-11.21, -39],
    [15.17, -39],
  ];
  const basePropSpecs: readonly (readonly [number, number, number, boolean])[] = [
    [-33.6, 27.24, 1.06, true],
    [-27.24, 33.6, 1.03, true],
    [-46.5, 38, 1.34, false],
    [-38, 46.5, 1.34, false],
    [-32.5, -26.7, 0.79, true],
    [26.7, 32.5, 0.79, true],
  ];
  for (const sign of [-1, 1] as const) {
    for (const [tx, tz] of towerPlinthCoords) {
      const wx = tx * sign;
      const wz = tz * sign;
      bakeGroundAO(wx, wz, 2.44, 0.73);
      clearZones.push([wx, wz, 3.8]);
      buildTowerPlinth(groundBuilder, wx, wz, FACTION_ARCH_PALETTES[wz > wx ? 0 : 1], sampleY);
    }
    bakeGroundAO(-39 * sign, 39 * sign, 3.7, 0.7);
    const teamIdx: 0 | 1 = sign === 1 ? 0 : 1;
    for (const [px, pz, sc, isBanner] of basePropSpecs) {
      const wx = sign * px;
      const wz = sign * pz;
      clearZones.push([wx, wz, 2.05 * sc]);
      bakeGroundAO(wx, wz, 1.96 * sc, 0.77);
      buildBaseBannerOrObelisk(stoneBuilder, glowBuilder, bannerBuilder, wx, wz, sc, teamIdx, isBanner, sampleY);
      if (!isBanner) {
        pulsingSprites.push(
          addGlowSprite(root, wx, sampleY(wx, wz) + 2.57 * sc, wz, sc * 2.97, sc * 2.97, FACTION_ARCH_PALETTES[teamIdx].gem, 0.68),
        );
      }
    }
  }

  // 4 Carved mid-river bridge piers
  const pierRng = createSeededRng(2685);
  for (const teamIdx of [0, 1] as const) {
    for (const side of [-1, 1] as const) {
      const top = buildRiverBridgePier(stoneBuilder, glowBuilder, groundBuilder, bakeGroundAO, teamIdx, side, pierRng, sampleY);
      clearZones.push([top.x, top.z, 2.41]);
      pulsingSprites.push(addGlowSprite(root, top.x, top.y, top.z, 1.44, 1.69, FACTION_ARCH_PALETTES[teamIdx].gem, 0.35));
    }
  }

  // Elder Wyrm Boss Sanctum Ring & 8 Runic Pillars (`Bl`)
  {
    const bx = topology.bossPit.position.x;
    const bz = topology.bossPit.position.z;
    clearZones.push([bx, bz, 5.6]);
    const pillarSlots = new Set([0, 1, 6, 7, 13, 14, 19, 20]);
    for (let k = 0; k < 28; k++) {
      const a = (k * TAU) / 28;
      buildArcBand(stoneBuilder, bx, bz, 3.32, 0.88, k % 2 ? 0x323d48 : 0x3e4b58, sampleY, a, 0.217, 0.199, 168);
      buildArcBand(glowBuilder, bx, bz, 3.33, 0.043, 0x62d2ff, sampleY, a, 0.178, 0.237, 168);
      buildArcBand(stoneBuilder, bx, bz, 4.12, 0.105, 0xd4a448, sampleY, a, 0.216, 0.227, 168);
      if (pillarSlots.has(k)) {
        const px = bx + 4.2 * cos(a);
        const pz = bz + 4.2 * sin(a);
        const h = 1.16 + (k % 2) * 0.72;
        stoneBuilder.pillar(px, pz, -0.23, h, 0.542, 0.303, 0x26313d, 6, a);
        stoneBuilder.pillar(px, pz, h - 0.39, 0.149, 0.39, 0.357, 0xd8a84b, 6, a);
        glowBuilder.pillar(px, pz, h - 0.23, 0.64, 0.21, 0.012, 0x45c8ff, 5, a);
        pulsingSprites.push(addGlowSprite(root, px, h + 0.15, pz, 2.18, 2.18, 0x64dcff, 0.56));
        bakeGroundAO(px, pz, 1, 0.67);
      }
    }
    for (let k = 0; k < 8; k++) {
      buildArcBand(glowBuilder, bx, bz, 1.98, 0.047, 0x80d8ff, sampleY, k * PI * 0.25 + 0.056, 0.589, 0.195, 72);
    }
  }

  // Jungle camp warm fire braziers
  for (const camp of topology.jungleCamps) {
    const cx = camp.position.x;
    const cz = camp.position.z;
    clearZones.push([cx, cz, 3.91]);
    const fx = cx + 1.71;
    const fz = cz - 2.48;
    buildCampBrazier(stoneBuilder, glowBuilder, fx, fz, rand, sampleY);
    bakeGroundAO(fx, fz, 1.13, 0.62);
    pulsingSprites.push(addGlowSprite(root, fx, sampleY(fx, fz) + 0.59, fz, 2.6, 2.19, 0xff9238, 0.81));
  }

  // Riverbank boulders flanking both sides of the mid crossing
  for (const bank of [-1, 1] as const) {
    for (const offset of [-8.6, 8.6] as const) {
      for (let k = 0; k < 9; k++) {
        const along = offset + (rand() - 0.5) * 4.9;
        const across = bank * (3.54 + rand() * 1.05) + riverCenterBend(along);
        const wx = (along - across) * SQRT1_2;
        const wz = (along + across) * SQRT1_2;
        const sz = 0.3 + rand() * 0.6;
        buildRock(groundBuilder, wx, sampleY(wx, wz), wz, sz, sz * 0.87, bank === 1 ? 0x526466 : 0x625658, rand);
        bakeGroundAO(wx, wz, 1.77 * sz, 0.52);
      }
    }
  }

  // -------------------------------------------------------------------------
  // 5. Spatial Buckets for Trees, Perimeter Forests, Cliffs, River Reeds & Grass
  // -------------------------------------------------------------------------
  interface SpatialChunk {
    forest: GeoBuilder;
    floor: GeoBuilder;
    rocks: GeoBuilder;
  }
  const chunks = new Map<number, SpatialChunk>();
  const getChunk = (wx: number, wz: number): SpatialChunk => {
    const key = floor(0.05 * wx + 0.5) + 10 * floor(0.05 * wz + 0.5);
    let ch = chunks.get(key);
    if (!ch) {
      ch = { forest: new GeoBuilder(), floor: new GeoBuilder(), rocks: new GeoBuilder() };
      chunks.set(key, ch);
    }
    return ch;
  };

  // River shoreline pebbles, reeds/cattails & submerged mid-lane stepping stones (`cv`)
  {
    const shoreRng = createSeededRng(51334);
    for (const bank of [-1, 1] as const) {
      for (let along = -66; along < 66; along += 0.5 + shoreRng() * 0.72) {
        const across = bank * (3 + shoreRng() * 1.35) + riverCenterBend(along);
        const wx = (along - across) * SQRT1_2;
        const wz = (along + across) * SQRT1_2;
        if (distToLanes(laneSegs, wx, wz) < 4.9) continue;
        const patch = samplePainterlyNoise(along * 0.16, 3.6 + bank);
        const rockCol = bank > 0 ? 0x596b69 : 0x635558;
        const rockChunk = getChunk(wx, wz).rocks;
        for (let g = 0; g < 5; g++) {
          const rx = wx + (shoreRng() - 0.5) * 1.89;
          const rz = wz + (shoreRng() - 0.5) * 1.87;
          const rad = 0.055 + shoreRng() ** 2 * (0.115 + patch * 0.31);
          buildRock(rockChunk, rx, sampleY(rx, rz) - 0.015, rz, rad, rad * (0.43 + 0.55 * shoreRng()), rockCol, shoreRng, 0.72);
          bakeGroundAO(rx, rz, rad * 1.52, 0.53);
        }
        if (patch > 0.4) {
          const rx0 = wx - bank * 0.67;
          const rz0 = wz + bank * 0.67;
          for (let g = 0; g < 7; g++) {
            const tx = rx0 + (shoreRng() - 0.5) * 1.12;
            const tz = rz0 + (shoreRng() - 0.5) * 1.12;
            const ty = sampleY(tx, tz);
            const sz = 0.26 + patch * 0.56 * shoreRng();
            addGrassOrFlowerTuft(getChunk(tx, tz).floor, tx, ty - 0.06, tz, sz, bank === 1, shoreRng, false);
            if (g % 3 === 0) {
              const lean = (shoreRng() - 0.5) * 0.37;
              groundBuilder.pillar(tx, tz, ty, sz, 0.023, 0.013, 0x6d7d52, 3, 0, lean, 0);
              groundBuilder.pillar(tx + lean, tz, ty + sz, 0.19, 0.035, 0.025, 0x9e7d4b, 4, 0, 0.21 * lean, 0);
            }
          }
        }
      }
    }
    // Submerged mid-lane river ford flagstones
    for (let r = -3; r <= 3; r++) {
      for (let a = -3; a <= 3; a++) {
        const wx = (r * 0.87 - a * 1.03) * SQRT1_2;
        const wz = (r * 0.87 + a * 1.03) * SQRT1_2;
        if (shoreRng() <= 0.8 && abs(sampleRiverSignedDist(wx, wz)) <= 3.68) {
          buildFlagstone(groundBuilder, wx, wz, -PI * 0.25, 0.42 + shoreRng() * 0.13, 0.4, 0x738689, shoreRng, sampleY);
        }
      }
    }
  }

  // Gameplay obstacle trees (`MAP_TREES` = exact symmetric forest layout)
  const treeRng = createSeededRng(5342993);
  for (const tree of topology.trees) {
    const ch = getChunk(tree.x, tree.z);
    bakeGroundAO(tree.x, tree.z, tree.radius * 2.72, 0.71);
    buildOrganicTree(
      ch.rocks,
      ch.forest,
      tree.x,
      sampleY(tree.x, tree.z),
      tree.z,
      tree.radius * 1.69,
      tree.height,
      tree.x > tree.z,
      treeRng,
    );
  }

  // Outer canyon rim dense forest & boulder clusters
  const isClearOfProps = (wx: number, wz: number, pad = 0): boolean =>
    clearZones.every(([cx, cz, r]) => (wx - cx) ** 2 + (wz - cz) ** 2 > (r + pad) ** 2);

  for (let gx = -61; gx < 61; gx += 2.78) {
    for (let gz = -61; gz < 61; gz += 2.78) {
      const wx = gx + rand() * 1.8;
      const wz = gz + rand() * 1.8;
      const lDist = distToLanes(laneSegs, wx, wz);
      const rDist = abs(sampleRiverSignedDist(wx, wz));
      const bDist = baseCornerDist(wx, wz);
      const edge = max(abs(wx), abs(wz));
      if (edge < 46.7 || lDist < 3.65 || bDist < 7.49 || !isClearOfProps(wx, wz, 0.18) || rDist < 5.39) {
        continue;
      }
      const gy = sampleY(wx, wz);
      const isCrimson = wx > wz;
      const density = edge > 46 ? 0.96 : 0.2 + 0.69 * smoothstep(0.18, 0.72, samplePainterlyNoise(wx * 0.09, wz * 0.09));
      if (rand() < density) {
        const ch = getChunk(wx, wz);
        const rad = (1.08 + rand() * 0.74) * (edge > 46 ? 1.23 : 1);
        const ht = rad * (1.82 + rand() * 0.83) * (edge > 46 ? 1.43 : 1);
        bakeGroundAO(wx, wz, rad * 1.64, 0.78);
        buildOrganicTree(ch.rocks, ch.forest, wx, gy, wz, rad, ht, isCrimson, rand);
      } else if (rand() < 0.39) {
        const rad = 0.52 + rand() * 0.82;
        const rocks = getChunk(wx, wz).rocks;
        const col = isCrimson ? 0x6f5a60 : 0x6b726e;
        buildRock(rocks, wx, gy - 0.09, wz, rad, rad * (0.5 + rand() * 0.76), col, rand, 0.37 + rand() * 0.3);
        for (let k = 0; k < 4; k++) {
          const a = rand() * TAU;
          const sx = wx + cos(a) * rad * 0.91;
          const sz = wz + sin(a) * rad * 0.91;
          const sr = rad * (0.17 + rand() * 0.28);
          buildRock(rocks, sx, sampleY(sx, sz) - 0.03, sz, sr, sr * (0.5 + rand() * 0.39), col, rand);
        }
        bakeGroundAO(wx, wz, rad * 1.48, 0.69);
      }
    }
  }

  // Outer canyon basalt cliff wall ring
  for (let side = 0; side < 4; side++) {
    const a = (side * PI) / 2;
    const ca = cos(a);
    const sa = sin(a);
    for (let p = -60; p <= 60; p += 1.05 + rand() * 2.4) {
      const dist = 48.1 + rand() * 1.71;
      const wx = ca * dist - sa * p;
      const wz = sa * dist + ca * p;
      const rad = 1.2 + rand() * 2.04;
      buildRock(getChunk(wx, wz).rocks, wx, sampleY(wx, wz) - 0.5, wz, rad, rad * (0.8 + rand() * 0.74), wx > wz ? 0x56464f : 0x455358, rand);
    }
  }

  // 4,200 grass tufts, wildflowers, roadside pebbles & river lily pads
  for (let k = 0; k < 4200; k++) {
    const wx = rand() * 97 - 48.5;
    const wz = rand() * 97 - 48.5;
    const gy = sampleY(wx, wz);
    const lDist = distToLanes(laneSegs, wx, wz);
    const rDist = abs(sampleRiverSignedDist(wx, wz));
    const isCrimson = wx > wz;
    if (baseCornerDist(wx, wz) < 6.25 || lDist < 1.34) continue;
    if (rDist < 3.57) {
      if (rDist > 1.9 && rand() < 0.31 && lDist > 3.9) {
        const padR = 0.12 + rand() * 0.19;
        const ring = groundBuilder.ring(wx, 0.037, wz, padR, 0x5c8559, 7, rand(), 0.87);
        groundBuilder.cap(ring);
        if (rand() < 0.26) buildRock(groundBuilder, wx, 0.034, wz, 0.077, 0.12, 0xf2d09c, rand);
      }
      continue;
    }
    if (rand() > 0.63 && (lDist < 3.25 || rDist < 5.57)) {
      const pr = 0.074 + rand() * 0.21;
      buildRock(groundBuilder, wx, gy - 0.054, wz, pr, pr * 0.64, isCrimson ? 0x94807e : 0x8d9288, rand);
    } else if (lDist > 2.39) {
      const floorB = getChunk(wx, wz).floor;
      const baseSz = 0.17 + rand() * 0.38;
      const isFlower = rand() < 0.157;
      const count = 2 + floor(rand() * 4);
      for (let g = 0; g < count; g++) {
        const tx = wx + rand() * 0.93;
        const tz = wz + rand() * 0.84;
        addGrassOrFlowerTuft(floorB, tx, sampleY(tx, tz) - 0.039, tz, baseSz * (0.66 + rand() * 0.59) * 1.35, !isCrimson, rand, isFlower);
      }
    }
  }

  // 1,900 fallen leaves & forest blossoms along lane borders
  {
    const leafRng = createSeededRng(8123);
    for (let k = 0; k < 1900; k++) {
      const wx = leafRng() * 95 - 47.5;
      const wz = leafRng() * 95 - 47.5;
      const lDist = distToLanes(laneSegs, wx, wz);
      if (baseCornerDist(wx, wz) < 6 || lDist < 1.85 || abs(sampleRiverSignedDist(wx, wz)) < 4.42 || lDist > 9.4) {
        continue;
      }
      const isOrder = wz > wx;
      const isBloom = leafRng() < 0.31 && lDist > 3.13;
      const col = isOrder ? (isBloom ? 0xf2d88c : 0xa3ab68) : isBloom ? 0xff9d56 : 0xb36448;
      const count = 3 + floor(leafRng() * 6);
      for (let j = 0; j < count; j++) {
        const px = wx + leafRng() - 0.5;
        const pz = wz + leafRng() - 0.5;
        const a = leafRng() * TAU;
        const ca = cos(a);
        const sa = sin(a);
        const sz = 0.031 + leafRng() * 0.096;
        const py = sampleY(px, pz) + (isBloom ? 0.19 + leafRng() * 0.22 : 0.058);
        const sh = 0.6 + leafRng() * 0.54;
        const pt = (lx: number, ly: number, lz: number, s: number): number =>
          groundBuilder.v(px + sz * (lx * ca - lz * sa), py + sz * ly, pz + sz * (lx * sa + lz * ca), col, sh * s);
        if (isBloom) {
          groundBuilder.tri(
            groundBuilder.v(px, py, pz, 0x6c804e),
            groundBuilder.v(px + 0.04, py, pz, 0x7d9258),
            groundBuilder.v(px, py - 0.33, pz, 0x415636),
          );
          groundBuilder.quad(pt(-1, 0.6, 0, 0.79), pt(0, 0.57, 1, 1.06), pt(1, 0.84, 0, 1.25), pt(0, 0.83, -1, 0.91));
        } else {
          groundBuilder.quad(pt(-1, 0.23, 0, 0.79), pt(0, 0, 0.36, 0.99), pt(1, 0.07, 0, 1.16), pt(0, 0.13, -0.4, 0.72));
        }
      }
    }
  }

  // Finalize baked meshes with painterly + wind + hero-occluder-dissolve shaders
  const rockMat = createPainterlyTerrainMaterial({ side: THREE.DoubleSide, flatShading: true });
  const baseRockCompile = rockMat.onBeforeCompile;
  rockMat.onBeforeCompile = (shader, renderer) => {
    baseRockCompile.call(rockMat, shader, renderer);
    injectHeroOccluderFade(shader, heroCenterUniform);
  };

  const atlas = getFoliageAtlasTexture();
  const alphaBoost = "diffuseColor.rgb *= min(1.43, 1.0 / max(0.36, diffuseColor.a));";

  const floorFoliageMat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    map: atlas,
    alphaTest: 0.42,
  });
  floorFoliageMat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <color_fragment>",
      `#include <color_fragment>\n${alphaBoost}`,
    );
  };

  const treeFoliageMat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
    map: atlas,
    alphaTest: 0.43,
  });
  treeFoliageMat.onBeforeCompile = (shader) => {
    shader.uniforms.gTime = timeUniform;
    shader.uniforms.leafWash = { value: getPaperNoiseTexture() };
    shader.vertexShader =
      "uniform float gTime; uniform sampler2D leafWash;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        float strength = smoothstep(1.5, 4.5, position.y);
        float clearing = smoothstep(0.35, 0.66, texture2D(leafWash, position.xz * 0.018).r);
        vColor.rgb *= mix(vec3(0.75, 0.83, 0.97), vec3(1.16, 1.08, 0.94), clearing);
        transformed.x += strength * 0.038 * sin(gTime * 1.25 + position.z * 0.78);
        transformed.z += strength * 0.054 * sin(gTime * 1.63 + position.x * 0.61);`,
      );
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <color_fragment>",
      `#include <color_fragment>\n${alphaBoost}`,
    );
    injectHeroOccluderFade(shader, heroCenterUniform);
  };

  for (const ch of chunks.values()) {
    ch.rocks.toMesh(root, rockMat, castShadows, true);
    ch.forest.toMesh(root, treeFoliageMat, castShadows, true);
    ch.floor.toMesh(root, floorFoliageMat, false, true);
  }

  const groundRoadMat = createPainterlyTerrainMaterial({ side: THREE.DoubleSide, flatShading: true });
  groundBuilder.tileGround(root, groundRoadMat);

  const archSculptMat = createSculptedStructureMaterial();
  const baseArchCompile = archSculptMat.onBeforeCompile;
  const archPropMat = archSculptMat.clone();
  archPropMat.onBeforeCompile = (shader, renderer) => {
    baseArchCompile.call(archSculptMat, shader, renderer);
    injectHeroOccluderFade(shader, heroCenterUniform);
  };
  const accentMat = createEmissiveAccentMaterial();
  const accentPropMat = accentMat.clone();
  accentPropMat.onBeforeCompile = (shader) => {
    injectHeroOccluderFade(shader, heroCenterUniform);
  };
  const crystalMat = createFacetedCrystalMaterial();

  stoneBuilder.toMesh(root, archPropMat, castShadows, true);
  glowBuilder.toMesh(root, accentPropMat, false, false);

  // Waving embroidered banners (`L`)
  const bannerMat = new THREE.MeshLambertMaterial({
    side: THREE.DoubleSide,
    vertexColors: true,
  });
  bannerMat.onBeforeCompile = (shader) => {
    shader.uniforms.gTime = timeUniform;
    shader.vertexShader =
      "uniform float gTime; attribute float weight; varying vec2 pennant;\n" +
      shader.vertexShader.replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
        pennant = uv;
        transformed.z += 0.26 * weight * sin(gTime * 3.29 - weight * 7.3 + position.x);
        transformed.y += 0.102 * weight * cos(gTime * 3.29 - weight * 6.0 + position.x);`,
      );
    shader.fragmentShader =
      "varying vec2 pennant;\n" +
      shader.fragmentShader.replace(
        "#include <color_fragment>",
        `#include <color_fragment>
        vec2 d = abs(pennant - vec2(0.371, 0.495));
        float diamond = d.x * 1.62 + d.y;
        float logo = max(1.0 - smoothstep(0.048, 0.078, abs(diamond - 0.291)), 1.0 - smoothstep(0.094, 0.141, diamond));
        float vertical = step(d.y, 0.43) * step(d.x, 0.016);
        diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.88, 0.65, 0.30), max(logo, vertical));
        diffuseColor.rgb *= 0.83 + 0.22 * sin(16.0 * pennant.x + 1.3 * pennant.y);`,
      );
    injectHeroOccluderFade(shader, heroCenterUniform);
  };
  bannerBuilder.toMesh(root, bannerMat, castShadows, true);

  // -------------------------------------------------------------------------
  // 6. 193 Floating Golden/Arcane Firefly Motes (`fv`) + Outer Vignette (`hv`)
  // -------------------------------------------------------------------------
  {
    const motePos: number[] = [];
    const moteCol: number[] = [];
    const motePalette = [0xf7cf72, 0xffe49e, 0x70d8ff, 0xff9e54];
    for (let i = 0; i < 193; i++) {
      motePos.push((rand() - 0.5) * 49, rand() * 5.1, (rand() - 0.5) * 38);
      const col = getColor(motePalette[i % 4]!);
      moteCol.push(col.r, col.g, col.b);
    }
    const moteGeo = new THREE.BufferGeometry();
    moteGeo.setAttribute("position", new THREE.Float32BufferAttribute(motePos, 3));
    moteGeo.setAttribute("color", new THREE.Float32BufferAttribute(moteCol, 3));
    const moteMat = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      vertexColors: true,
      blending: THREE.AdditiveBlending,
      uniforms: { focus: focusUniform, gTime: timeUniform },
      vertexShader: `
        uniform vec2 focus;
        uniform float gTime;
        varying vec4 tint;
        void main() {
          vec3 p = position;
          float t = gTime + position.x;
          p.xz = mod(p.xz - focus + vec2(24.5, 19.0), vec2(49.0, 38.0)) + focus - vec2(24.5, 19.0);
          p.y += 0.31 * sin(t) + 0.86;
          p.x += 0.45 * sin(0.51 * t);
          p.z += 0.31 * cos(0.63 * t);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          gl_PointSize = 3.0 + position.y * 0.66;
          tint = vec4(color, 0.24 + 0.70 * pow(0.5 + 0.5 * sin(t * 1.62), 2.0));
        }`,
      fragmentShader: `
        varying vec4 tint;
        void main() {
          float v = 1.0 - length(gl_PointCoord - 0.5) * 2.0;
          gl_FragColor = vec4(tint.rgb, tint.a * max(0.0, v * v * v));
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
    });
    const motes = new THREE.Points(moteGeo, moteMat);
    motes.frustumCulled = false;
    motes.renderOrder = 4;
    root.add(motes);
  }

  // Soft outer canyon border vignette (`hv`)
  {
    const vPos: number[] = [];
    const vCol: number[] = [];
    const vIdx: number[] = [];
    for (let ring = 0; ring <= 18; ring++) {
      const extent = ring === 18 ? 160 : 47 + ring * 1.22;
      const alpha = smoothstep(47, 67, extent);
      for (let corner = 0; corner < 4; corner++) {
        const px = corner === 1 || corner === 2 ? extent : -extent;
        const pz = corner > 1 ? extent : -extent;
        vPos.push(px, 0.48, pz);
        vCol.push(1, 1, 1, alpha);
        const cur = 4 * ring + corner;
        const next = 4 * ring + ((corner + 1) % 4);
        if (ring > 0) {
          vIdx.push(cur - 4, next - 4, cur, next - 4, next, cur);
        }
      }
    }
    const vigGeo = new THREE.BufferGeometry();
    vigGeo.setAttribute("position", new THREE.Float32BufferAttribute(vPos, 3));
    vigGeo.setAttribute("color", new THREE.Float32BufferAttribute(vCol, 4));
    vigGeo.setIndex(vIdx);
    const vigMat = new THREE.MeshBasicMaterial({
      color: 0x131c26,
      transparent: true,
      vertexColors: true,
      depthWrite: false,
      depthTest: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
    (vigMat as THREE.Material & { forceSinglePass?: boolean }).forceSinglePass = true;
    const vigMesh = new THREE.Mesh(vigGeo, vigMat);
    vigMesh.renderOrder = 8;
    root.add(vigMesh);
  }

  // -------------------------------------------------------------------------
  // 7. 12 Carved Runespire Towers + 2 Floating Reliquary Cores + Attack Beams
  // -------------------------------------------------------------------------
  const structures = new Map<string, StructureVisual>();
  for (const t of topology.towers) {
    const teamIdx: 0 | 1 = t.team === "vermilion" ? 1 : 0;
    const built = buildStructureVisual("tower", teamIdx, t.tier, archSculptMat, accentMat, crystalMat, castShadows);
    const baseY = max(0, sampleY(t.position.x, t.position.z));
    built.root.position.set(t.position.x, baseY, t.position.z);
    root.add(built.root);
    structures.set(t.id, {
      id: t.id,
      entityKind: "tower",
      team: t.team,
      root: built.root,
      baseY,
      crystalYOffset: built.crystalYOffset,
      update: built.update,
    });
  }
  for (const c of topology.cores) {
    const teamIdx: 0 | 1 = c.team === "vermilion" ? 1 : 0;
    const built = buildStructureVisual("core", teamIdx, 2, archSculptMat, accentMat, crystalMat, castShadows);
    const baseY = max(0, sampleY(c.position.x, c.position.z));
    built.root.position.set(c.position.x, baseY, c.position.z);
    root.add(built.root);
    structures.set(c.id, {
      id: c.id,
      entityKind: "core",
      team: c.team,
      root: built.root,
      baseY,
      crystalYOffset: built.crystalYOffset,
      update: built.update,
    });
  }

  // Pooled crystal laser beams for active tower/core targeting
  const beamGeo = new THREE.CylinderGeometry(0.08, 0.14, 1, 6, 1, true);
  beamGeo.rotateX(PI / 2);
  beamGeo.translate(0, 0, 0.5);
  const beamPool: Array<{ mesh: THREE.Mesh; mat: THREE.MeshBasicMaterial }> = [];
  for (let i = 0; i < 14; i++) {
    const mat = new THREE.MeshBasicMaterial({
      color: 0x63daff,
      transparent: true,
      opacity: 0.85,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(beamGeo, mat);
    mesh.visible = false;
    mesh.renderOrder = 6;
    root.add(mesh);
    beamPool.push({ mesh, mat });
  }

  // -------------------------------------------------------------------------
  // 8. 256-Instance Soft Contact Shadows & Dynamic Fog of War
  // -------------------------------------------------------------------------
  const shadowGeo = new THREE.PlaneGeometry(2, 2);
  shadowGeo.rotateX(-PI / 2);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: textures.contactShadow,
    transparent: true,
    depthWrite: false,
    opacity: 0.84,
  });
  const shadowMesh = new THREE.InstancedMesh(shadowGeo, shadowMat, 256);
  shadowMesh.frustumCulled = false;
  shadowMesh.count = 0;
  scene.add(shadowMesh);

  const fogOfWar = createFogOfWar(scene, topology);

  const tmpShadowObj = new THREE.Object3D();
  const tmpTargetVec = new THREE.Vector3();

  // Map tower/core defs by position key for fast snapshot lookup
  const towerLookupByPos = new Map<string, StructureVisual>();
  for (const t of topology.towers) {
    const vis = structures.get(t.id);
    if (vis) towerLookupByPos.set(`${Math.round(t.position.x)},${Math.round(t.position.z)}`, vis);
  }
  const coreByTeam: Record<TeamId, StructureVisual | undefined> = {
    azure: structures.get("core_azure"),
    vermilion: structures.get("core_vermilion"),
  };

  return {
    root,
    hemiLight,
    sunLight,
    rimLight,

    update(snapshot, _dt, elapsedSec, focusPos, heroPos, entityPosLookup): void {
      const t = snapshot.timeSec || elapsedSec;
      timeUniform.value = t;
      focusUniform.value.set(focusPos.x, focusPos.z);
      const occ = heroPos ?? focusPos;
      heroCenterUniform.value.set(occ.x, max(0, sampleY(occ.x, occ.z)) + 1.24, occ.z);

      // Update twilight / golden-eclipse lighting & shadow camera tracking focus
      const dusk = clamp01(snapshot.duskFactor);
      hemiLight.color.copy(dayHemiColor).lerp(duskHemiColor, dusk);
      hemiLight.intensity = 1.44 - dusk * 0.16;
      sunLight.intensity = 2.55 - dusk * 0.56;
      sunLight.target.position.set(Math.round(focusPos.x), 0, Math.round(focusPos.z));
      sunLight.position.set(
        sunLight.target.position.x - 23,
        40,
        sunLight.target.position.z + 13,
      );

      // Pulse shrine/brazier/obelisk ambient glow sprites
      for (let i = 0; i < pulsingSprites.length; i++) {
        pulsingSprites[i]!.material.opacity = 0.35 + 0.086 * sin(t * 2.9 + i * 3.5);
      }

      // Sync 12 towers & 2 cores + laser beams
      let beamIdx = 0;
      const updateBeam = (sx: number, sy: number, sz: number, targetId: number | null, team: TeamId): void => {
        if (targetId === null || beamIdx >= beamPool.length) return;
        const targetPos = entityPosLookup.get(targetId);
        if (!targetPos) return;
        const slot = beamPool[beamIdx++]!;
        slot.mesh.visible = true;
        slot.mesh.position.set(sx, sy, sz);
        tmpTargetVec.set(targetPos.x, targetPos.y + 1.05, targetPos.z);
        const dist = slot.mesh.position.distanceTo(tmpTargetVec);
        slot.mesh.lookAt(tmpTargetVec);
        const pulse = 0.85 + 0.25 * sin(t * 26);
        slot.mesh.scale.set(pulse, pulse, max(0.2, dist));
        slot.mat.color.setHex(team === "vermilion" ? 0xff6240 : 0x6ce2ff);
        slot.mat.opacity = 0.76 + 0.16 * sin(t * 18);
      };

      for (let i = 0; i < snapshot.towers.length; i++) {
        const tw = snapshot.towers[i]!;
        const vis = towerLookupByPos.get(`${Math.round(tw.x)},${Math.round(tw.z)}`);
        if (!vis) continue;
        const hpRatio = tw.dead ? 0 : tw.hp / max(1, tw.maxHp);
        vis.update(t, hpRatio);
        vis.root.position.y = vis.baseY - (tw.dead ? tw.deathProgress * 3.8 : 0);
        vis.root.visible = !tw.dead || tw.deathProgress < 0.99;
        if (!tw.dead) {
          updateBeam(tw.x, vis.baseY + vis.crystalYOffset, tw.z, tw.targetId, tw.team === "vermilion" ? "vermilion" : "azure");
        }
      }

      for (let i = 0; i < snapshot.cores.length; i++) {
        const co = snapshot.cores[i]!;
        const team: TeamId = co.team === "vermilion" ? "vermilion" : "azure";
        const vis = coreByTeam[team];
        if (!vis) continue;
        const hpRatio = co.dead ? 0 : co.hp / max(1, co.maxHp);
        vis.update(t, hpRatio);
        vis.root.position.y = vis.baseY - (co.dead ? co.deathProgress * 4.2 : 0);
        vis.root.visible = !co.dead || co.deathProgress < 0.99;
        if (!co.dead) {
          updateBeam(co.x, vis.baseY + vis.crystalYOffset, co.z, co.targetId, team);
        }
      }

      for (let i = beamIdx; i < beamPool.length; i++) {
        beamPool[i]!.mesh.visible = false;
      }

      fogOfWar.update(snapshot, false);
    },

    updateShadows(entries): void {
      const count = min(256, entries.length);
      for (let i = 0; i < count; i++) {
        const e = entries[i]!;
        tmpShadowObj.position.set(e.x, e.y + 0.12, e.z);
        tmpShadowObj.scale.set(e.radius, 1, e.radius * 0.83);
        tmpShadowObj.updateMatrix();
        shadowMesh.setMatrixAt(i, tmpShadowObj.matrix);
      }
      shadowMesh.count = count;
      shadowMesh.instanceMatrix.needsUpdate = true;
    },

    resetFog(snapshot): void {
      fogOfWar.update(snapshot, true);
    },

    dispose(): void {
      fogOfWar.dispose();
      scene.remove(root, hemiLight, sunLight, sunLight.target, rimLight, shadowMesh);
      root.traverse((obj) => {
        if ((obj as THREE.Mesh).geometry) {
          (obj as THREE.Mesh).geometry.dispose();
        }
        const mat = (obj as THREE.Mesh).material;
        if (Array.isArray(mat)) mat.forEach((m) => m.dispose());
        else if (mat) mat.dispose();
      });
      shadowGeo.dispose();
      shadowMat.dispose();
      beamGeo.dispose();
    },
  };
}
