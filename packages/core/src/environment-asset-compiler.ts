import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { isUint8Array } from "node:util/types";
import { deflateSync } from "node:zlib";
import { Document, Logger, NodeIO } from "@gltf-transform/core";
import { prune } from "@gltf-transform/functions";
import {
  CompiledEnvironmentAssetReceiptSchema,
  EnvironmentAssetOrderSchema,
  EnvironmentLodBudgetSchema,
  EnvironmentSlotManifestEntrySchema,
  assertSafeRelativePosixPath,
  type AssetOriginMode,
  type AssetProductionTrack,
  type CompiledEnvironmentAssetReceipt,
  type EnvironmentArchetype,
  type EnvironmentAssetOrder,
  type StorefrontStyle,
  type EnvironmentLodBudget,
  type EnvironmentLodTier,
  type EnvironmentSlotColliderKind,
  type EnvironmentSlotManifestEntry,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { inspectGlbBuffer, readGlbDocument } from "./glb.js";
import {
  dilateStorefrontGutters, paintStorefrontContent, storefrontAtlasLayout, storefrontStyleFromOrder,
  type StorefrontTile,
} from "./storefront-atlas.js";
import { validateOptimizationGeometry } from "./glb-wasm-optimizer.js";

export const ENVIRONMENT_ASSET_COMPILER_VERSION = "pressmake-env-compiler/1.2.0";

export const ENVIRONMENT_LOD_TIERS: readonly EnvironmentLodTier[] = [
  "near-0-30m",
  "mid-30-120m",
  "far-120m-plus",
];

export type EnvironmentCompilePhase =
  | "validating"
  | "synthesizing_textures"
  | "building_geometry"
  | "finalizing_glb"
  | "writing_manifest"
  | "done";

export interface EnvironmentAssetCompileProgressEvent {
  readonly phase: EnvironmentCompilePhase;
  readonly slotId: string;
  readonly archetype: EnvironmentArchetype;
  readonly lodTier?: EnvironmentLodTier;
  readonly label: string;
}

export interface EnvironmentAssetCompilerOptions {
  /**
   * Optional safe workspace-relative POSIX prefix prepended to each `glbRelPath`
   * in the returned receipt and `slot-manifest.json` (e.g. `"assets/env/tokyo-block"`).
   */
  readonly relPathPrefix?: string;
  /** Optional subset of LOD tiers to compile (defaults to all three tiers). */
  readonly lodTiers?: readonly EnvironmentLodTier[];
  /** Optional cancellation signal. */
  readonly signal?: AbortSignal;
  /** Optional progress listener for studio creation streams. */
  readonly onProgress?: (event: EnvironmentAssetCompileProgressEvent) => void;
}

export interface BoxColliderVolume {
  readonly label: string;
  readonly min: [number, number, number];
  readonly max: [number, number, number];
}

export type EnvironmentCollisionPayload =
  | {
      readonly kind: "none";
    }
  | {
      readonly kind: "box";
      readonly boxes: readonly BoxColliderVolume[];
    }
  | {
      readonly kind: "spline-ribbon";
      readonly centerLine: readonly [number, number, number][];
      readonly roadWidthMeters: number;
      readonly halfWidthMeters: number;
      readonly sidewalkWidthMeters: number;
      readonly curbHeightMeters: number;
      readonly lengthMeters: number;
    }
  | {
      readonly kind: "heightfield";
      readonly rows: number;
      readonly cols: number;
      readonly spacingXMeters: number;
      readonly spacingZMeters: number;
      readonly minX: number;
      readonly minZ: number;
      readonly heights: readonly number[];
      readonly hasRiverbank: boolean;
      readonly hasWaterfall: boolean;
    }
  | {
      readonly kind: "trimesh";
      readonly sourceLodTier: EnvironmentLodTier;
      readonly boundsMeters: {
        readonly min: [number, number, number];
        readonly max: [number, number, number];
      };
    };

export interface EnvironmentSlotManifestFile {
  readonly manifestVersion: 1;
  readonly orderId: string;
  readonly slotId: string;
  readonly archetype: EnvironmentArchetype;
  readonly originMode: AssetOriginMode;
  readonly track: AssetProductionTrack;
  readonly seed: number;
  readonly compilerVersion: string;
  readonly compiledAtIso: string;
  readonly dimensionsMeters: {
    readonly width: number;
    readonly height: number;
    readonly depth: number;
  };
  readonly entries: readonly EnvironmentSlotManifestEntry[];
  readonly collision: EnvironmentCollisionPayload;
  /** Whole-slot projected envelope, measured from the GLB origin. */
  readonly footprintMeters?: [number, number][];
  readonly clearanceRadiusMeters?: number;
  readonly footprints?: readonly EnvironmentFootprint[];
  readonly architecturalVariants?: readonly string[];
  readonly stats: {
    readonly compileDurationMs: number;
    readonly totalTriangles: number;
    readonly totalBytes: number;
  };
}

export interface CompiledEnvironmentAssetFileRecord {
  readonly relPath: string;
  readonly absPath: string;
  readonly bytes: number;
  readonly sha256Hex: string;
}

export interface CompiledEnvironmentAssetOutput {
  readonly receipt: CompiledEnvironmentAssetReceipt;
  readonly manifest: EnvironmentSlotManifestFile;
  readonly manifestPath: string;
  readonly receiptPath: string;
  readonly writtenFiles: readonly CompiledEnvironmentAssetFileRecord[];
  readonly compileDurationMs: number;
}

export interface EnvironmentMaterialPalette {
  readonly wetness: number;
  readonly nocturnal: number;
  readonly concreteBase: readonly [number, number, number];
  readonly concreteDark: readonly [number, number, number];
  readonly terracottaBase: readonly [number, number, number];
  readonly metalBase: readonly [number, number, number];
  readonly glassTint: readonly [number, number, number];
  readonly windowWarm: readonly [number, number, number];
  readonly windowCool: readonly [number, number, number];
  readonly asphaltBase: readonly [number, number, number];
  readonly rockBase: readonly [number, number, number];
  readonly soilBase: readonly [number, number, number];
  readonly accentPrimary: readonly [number, number, number];
  readonly accentSecondary: readonly [number, number, number];
  readonly barkBase: readonly [number, number, number];
  readonly leafBase: readonly [number, number, number];
  readonly leafTip: readonly [number, number, number];
}

// ============================================================================
// Deterministic PRNG, Periodic Noise & Pure-Node PNG Encoder (local Pango for lettering)
// ============================================================================

function mulberry32(seed: number): () => number {
  let state = (seed | 0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function mixSeed(seed: number, salt: number): number {
  let h = (seed ^ Math.imul(salt, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35) >>> 0;
  return (h ^ (h >>> 16)) >>> 0;
}

function hashString32(text: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

function hash2DPeriodic(ix: number, iy: number, periodX: number, periodY: number, seed: number): number {
  const wx = ((ix % periodX) + periodX) % periodX;
  const wy = ((iy % periodY) + periodY) % periodY;
  let n = (wx * 374761393 + wy * 668265263 + seed * 1442695041) | 0;
  n = Math.imul(n ^ (n >>> 13), 1274126177);
  return ((n ^ (n >>> 16)) >>> 0) / 4294967296;
}

function valueNoise2DPeriodic(u: number, v: number, freqX: number, freqY: number, seed: number): number {
  const fx = u * freqX;
  const fy = v * freqY;
  const ix = Math.floor(fx);
  const iy = Math.floor(fy);
  const tx = smoothstep(fx - ix);
  const ty = smoothstep(fy - iy);
  const v00 = hash2DPeriodic(ix, iy, freqX, freqY, seed);
  const v10 = hash2DPeriodic(ix + 1, iy, freqX, freqY, seed);
  const v01 = hash2DPeriodic(ix, iy + 1, freqX, freqY, seed);
  const v11 = hash2DPeriodic(ix + 1, iy + 1, freqX, freqY, seed);
  return lerp(lerp(v00, v10, tx), lerp(v01, v11, tx), ty);
}

function fbmPeriodic(u: number, v: number, baseFreq: number, octaves: number, seed: number): number {
  let sum = 0;
  let amp = 0.5;
  let norm = 0;
  let freq = Math.max(1, Math.round(baseFreq));
  for (let o = 0; o < octaves; o += 1) {
    sum += amp * valueNoise2DPeriodic(u, v, freq, freq, mixSeed(seed, o + 1));
    norm += amp;
    amp *= 0.5;
    freq *= 2;
  }
  return norm > 0 ? sum / norm : 0.5;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    c = CRC32_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  if (data.length > 0) {
    out.set(data, 8);
  }
  const crcInput = out.subarray(4, 8 + data.length);
  out.writeUInt32BE(crc32(crcInput), 8 + data.length);
  return out;
}

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// Match the protocol decoder's limit, including one filter byte per scanline.
const MAX_PNG_SCANLINE_BYTES = 64 * 1024 * 1024;

/**
 * Pure-Node deterministic PNG encoder (RGB colorType=2 or RGBA colorType=6).
 * Zero native/Canvas/DOM dependencies; deterministic across all OS/Node builds.
 */
export function encodeProceduralPng(
  width: number,
  height: number,
  pixels: Uint8Array,
  channels: 3 | 4 = 3,
): Uint8Array {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    throw new RangeError("PNG dimensions must be positive safe integers");
  }
  if (channels !== 3 && channels !== 4) throw new RangeError("PNG requires 3 or 4 channels");
  if (!isUint8Array(pixels)) throw new TypeError("PNG pixels must be a Uint8Array");
  const rowBytes = width * channels;
  const scanlineBytes = (rowBytes + 1) * height;
  if (scanlineBytes > MAX_PNG_SCANLINE_BYTES) throw new RangeError("PNG exceeds the 64 MiB scanline limit");
  const expectedBytes = rowBytes * height;
  if (pixels.byteLength !== expectedBytes) {
    throw new RangeError(`PNG expected ${expectedBytes} pixel bytes, received ${pixels.byteLength}`);
  }
  const raw = Buffer.allocUnsafe(scanlineBytes);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (rowBytes + 1);
    raw[rowStart] = 0; // PNG filter type 0 (None)
    const srcStart = y * rowBytes;
    raw.set(pixels.subarray(srcStart, srcStart + rowBytes), rowStart + 1);
  }
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA or RGB
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const compressed = deflateSync(raw, { level: 3 });
  const png = Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", Buffer.alloc(0)),
  ]);
  return new Uint8Array(png.buffer, png.byteOffset, png.byteLength);
}

// ============================================================================
// Realistic Low-Saturation Material Palettes & Procedural PBR Map Synthesizer
// ============================================================================

export function resolveEnvironmentStylePalette(
  styleIntent: string,
  materialHints: readonly string[] = [],
): EnvironmentMaterialPalette {
  const text = `${styleIntent} ${materialHints.join(" ")}`.toLowerCase();
  const isWet = /rain|wet|puddle|storm|drizzle|cyber|night|damp|waterfall|river|雨|湿|水|夜/.test(text);
  const isNight = /night|neon|cyber|midnight|dusk|twilight|nocturn|夜|霓虹|赛博/.test(text);
  const isDesert = /desert|sand|canyon|arid|mesa|rust|沙漠|峡谷/.test(text);
  const isCoastal = /coast|mediterranean|sunlit|harbor|beach|海|港|海岸/.test(text);

  return {
    wetness: isWet ? 0.78 : 0.18,
    nocturnal: isNight ? 0.85 : 0.25,
    concreteBase: isDesert
      ? [154, 140, 122]
      : isCoastal
        ? [164, 162, 154]
        : isNight
          ? [102, 108, 118]
          : [134, 138, 142],
    concreteDark: isDesert ? [94, 84, 74] : [64, 68, 76],
    terracottaBase: isDesert ? [146, 106, 82] : isNight ? [108, 92, 86] : [138, 114, 102],
    metalBase: isNight ? [74, 82, 94] : [92, 98, 106],
    glassTint: isNight ? [26, 36, 48] : [48, 62, 74],
    windowWarm: [228, 182, 116],
    windowCool: [154, 186, 206],
    asphaltBase: isWet ? [42, 46, 52] : [58, 62, 68],
    rockBase: isDesert ? [126, 104, 86] : [86, 90, 96],
    soilBase: isDesert ? [138, 118, 92] : [72, 78, 64],
    accentPrimary: isNight ? [216, 146, 72] : [178, 126, 74],
    accentSecondary: isNight ? [86, 178, 188] : [94, 136, 148],
    barkBase: [82, 68, 56],
    leafBase: isDesert ? [92, 104, 72] : [62, 92, 58],
    leafTip: isDesert ? [118, 124, 84] : [88, 122, 72],
  };
}

export type ProceduralMaterialKind =
  | "storefront-atlas"
  | "facade-concrete-glass"
  | "facade-arcade-tile"
  | "facade-industrial-metal"
  | "asphalt-road"
  | "curb-concrete"
  | "terrain-rock-soil"
  | "signage-panel"
  | "prop-metal-glass"
  | "foliage-bark"
  | "foliage-leaves";

export interface SynthesizedPbrTextureSet {
  readonly kind: ProceduralMaterialKind;
  readonly resolution: number;
  readonly baseColorPng: Uint8Array;
  readonly normalPng: Uint8Array;
  readonly ormPng: Uint8Array;
  readonly emissivePng?: Uint8Array;
  readonly emissiveFactor?: [number, number, number];
  readonly doubleSided?: boolean;
  readonly alphaCutout?: boolean;
  readonly hashes: Readonly<Record<string, string>>;
}

function buildNormalMapFromHeight(
  height: Float32Array,
  size: number,
  strength: number,
  tiles?: readonly StorefrontTile[],
): Uint8Array {
  const out = new Uint8Array(size * size * 3);
  // Repeating materials wrap across the image. Atlas tiles clamp to their
  // content, so neither another tile nor an unfilled gutter enters the gradient.
  for (const { left, top, right, bottom } of tiles ?? [{ left: 0, top: 0, right: size, bottom: size }]) {
    const beforeX = tiles ? left : size - 1, afterX = tiles ? right - 1 : 0;
    const beforeY = tiles ? top : size - 1, afterY = tiles ? bottom - 1 : 0;
    for (let y = top; y < bottom; y++) {
      const ym = y === top ? beforeY : y - 1;
      const yp = y === bottom - 1 ? afterY : y + 1;
      for (let x = left; x < right; x++) {
        const xm = x === left ? beforeX : x - 1;
        const xp = x === right - 1 ? afterX : x + 1;
        const hL = height[y * size + xm]!;
        const hR = height[y * size + xp]!;
        const hD = height[ym * size + x]!;
        const hU = height[yp * size + x]!;
        const dx = (hR - hL) * strength;
        const dy = (hU - hD) * strength;
        const nx = -dx;
        const ny = -dy;
        const nz = 1.0;
        const invLen = 1 / Math.hypot(nx, ny, nz);
        const off = (y * size + x) * 3;
        out[off] = Math.round(clamp(nx * invLen * 0.5 + 0.5, 0, 1) * 255);
        out[off + 1] = Math.round(clamp(ny * invLen * 0.5 + 0.5, 0, 1) * 255);
        out[off + 2] = Math.round(clamp(nz * invLen * 0.5 + 0.5, 0.5, 1) * 255);
      }
    }
  }
  return out;
}

// Texture samples are confined to [0,1). Cache the periodic lattice, including
// its wrapping edge, once per octave instead of rehashing four corners per pixel.
function textureNoise(seed: number, xFrequency: number, yFrequency = xFrequency) {
  const stride = xFrequency + 1;
  const grid = new Float64Array(stride * (yFrequency + 1));
  for (let y = 0; y <= yFrequency; y++) {
    for (let x = 0; x <= xFrequency; x++) {
      grid[y * stride + x] = hash2DPeriodic(x, y, xFrequency, yFrequency, seed);
    }
  }
  return (u: number, v: number) => {
    const x = u * xFrequency, y = v * yFrequency;
    const ix = Math.floor(x), iy = Math.floor(y);
    const offset = iy * stride + ix;
    const tx = smoothstep(x - ix), ty = smoothstep(y - iy);
    return lerp(lerp(grid[offset]!, grid[offset + 1]!, tx),
      lerp(grid[offset + stride]!, grid[offset + stride + 1]!, tx), ty);
  };
}

function textureFbm(seed: number, frequency: number, octaves: 2 | 3) {
  const a = textureNoise(mixSeed(seed, 1), frequency);
  const b = textureNoise(mixSeed(seed, 2), frequency * 2);
  if (octaves === 2) return (u: number, v: number) => (a(u, v) * 0.5 + b(u, v) * 0.25) / 0.75;
  const c = textureNoise(mixSeed(seed, 3), frequency * 4);
  return (u: number, v: number) => (a(u, v) * 0.5 + b(u, v) * 0.25 + c(u, v) * 0.125) / 0.875;
}

export function synthesizeProceduralPbrTextures(
  kind: Exclude<ProceduralMaterialKind, "storefront-atlas">, resolution: number, seed: number,
  palette: EnvironmentMaterialPalette,
): SynthesizedPbrTextureSet;
export function synthesizeProceduralPbrTextures(
  kind: ProceduralMaterialKind, resolution: number, seed: number, palette: EnvironmentMaterialPalette,
  style?: StorefrontStyle, lotCount?: number,
): SynthesizedPbrTextureSet | Promise<SynthesizedPbrTextureSet>;
export function synthesizeProceduralPbrTextures(
  kind: ProceduralMaterialKind,
  resolution: number,
  seed: number,
  palette: EnvironmentMaterialPalette,
  style?: StorefrontStyle, lotCount?: number,
): SynthesizedPbrTextureSet | Promise<SynthesizedPbrTextureSet> {
  const size = clamp(Math.round(resolution), 32, 1024);
  const pixelCount = size * size;
  const isRgba = kind === "foliage-leaves";
  const albedo = new Uint8Array(pixelCount * (isRgba ? 4 : 3));
  const orm = new Uint8Array(pixelCount * 3); // R=Occlusion, G=Roughness, B=Metallic
  const height = new Float32Array(pixelCount);
  const needsEmissive =
    kind === "storefront-atlas" ||
    kind === "facade-concrete-glass" ||
    kind === "facade-arcade-tile" ||
    kind === "facade-industrial-metal" ||
    kind === "signage-panel" ||
    kind === "prop-metal-glass";
  const emissive = needsEmissive ? new Uint8Array(pixelCount * 3) : null;
  const matSeed = mixSeed(seed, hashString32(kind));

  const setAlbedo = (idx: number, r: number, g: number, b: number, a = 255) => {
    const stride = isRgba ? 4 : 3;
    const o = idx * stride;
    albedo[o] = Math.round(clamp(r, 0, 255));
    albedo[o + 1] = Math.round(clamp(g, 0, 255));
    albedo[o + 2] = Math.round(clamp(b, 0, 255));
    if (isRgba) albedo[o + 3] = Math.round(clamp(a, 0, 255));
  };
  const setOrm = (idx: number, ao: number, rough: number, metal: number) => {
    const o = idx * 3;
    orm[o] = Math.round(clamp(ao, 0, 1) * 255);
    orm[o + 1] = Math.round(clamp(rough, 0.04, 1) * 255);
    orm[o + 2] = Math.round(clamp(metal, 0, 1) * 255);
  };
  const setEmissive = (idx: number, r: number, g: number, b: number) => {
    if (!emissive) return;
    const o = idx * 3;
    emissive[o] = Math.round(clamp(r, 0, 255));
    emissive[o + 1] = Math.round(clamp(g, 0, 255));
    emissive[o + 2] = Math.round(clamp(b, 0, 255));
  };

  let normalStrength = 2.6;

  if (kind === "storefront-atlas") {
    return paintStorefrontContent(size, matSeed, palette, albedo, orm, emissive!, height, style, lotCount).then(encode);
  }
  const proceduralRows = size;
  const fine = textureFbm(matSeed, 8, 3);
  const coarse = textureFbm(mixSeed(matSeed, 17), 3, 2);
  const road = kind === "asphalt-road" ? {
    grit: textureNoise(mixSeed(matSeed, 5), 32),
    macro: textureFbm(mixSeed(matSeed, 11), 4, 3),
    puddle: textureFbm(mixSeed(matSeed, 23), 2, 3),
  } : undefined;
  const crackField = kind === "terrain-rock-soil" ? textureFbm(mixSeed(matSeed, 41), 6, 3) : undefined;
  const brushField = kind === "prop-metal-glass" ? textureNoise(mixSeed(matSeed, 13), 4, 32) : undefined;
  for (let y = 0; y < proceduralRows; y += 1) {
    const v = y / size;
    for (let x = 0; x < size; x += 1) {
      const u = x / size;
      const idx = y * size + x;
      const nFine = road ? 0 : fine(u, v);
      const nCoarse = road || brushField || kind === "signage-panel" ? 0 : coarse(u, v);

      if (kind === "facade-concrete-glass" || kind === "facade-arcade-tile" || kind === "facade-industrial-metal") {
        const cols = kind === "facade-industrial-metal" ? 6 : 4;
        const rows = kind === "facade-arcade-tile" ? 4 : 5;
        const cellX = (u * cols) % 1;
        const cellY = (v * rows) % 1;
        const cidX = Math.floor(u * cols);
        const cidY = Math.floor(v * rows);
        const winSeed = hash2DPeriodic(cidX, cidY, cols, rows, mixSeed(matSeed, 91));

        const padX = kind === "facade-industrial-metal" ? 0.14 : 0.12;
        const padBottom = 0.18;
        const padTop = 0.12;
        const inWindow = cellX > padX && cellX < 1 - padX && cellY > padTop && cellY < 1 - padBottom;
        const inFrame =
          !inWindow &&
          cellX > padX - 0.05 &&
          cellX < 1 - padX + 0.05 &&
          cellY > padTop - 0.05 &&
          cellY < 1 - padBottom + 0.05;
        const panelSeam = cellX < 0.025 || cellY < 0.03;

        if (inWindow) {
          // Recessed realistic glazed window with blinds & muted warm/cool interior depth
          const mullion = Math.abs(cellX - 0.5) < 0.022 || Math.abs(cellY - 0.48) < 0.02;
          if (mullion) {
            setAlbedo(idx, palette.metalBase[0] * 0.72, palette.metalBase[1] * 0.72, palette.metalBase[2] * 0.75);
            setOrm(idx, 0.78, 0.36, 0.72);
            height[idx] = 0.45;
            setEmissive(idx, 0, 0, 0);
          } else {
            const litThreshold = lerp(0.72, 0.48, palette.nocturnal);
            const isLit = winSeed > litThreshold;
            const blindWave = Math.sin(cellY * 42) * 0.06;
            const depthShade = lerp(0.68, 1.05, 1 - cellY);
            if (isLit) {
              const useCool = winSeed > 0.88;
              const tint = useCool ? palette.windowCool : palette.windowWarm;
              const interiorVar = lerp(0.55, 0.92, nCoarse) + blindWave;
              setAlbedo(idx, tint[0] * 0.52 * depthShade, tint[1] * 0.52 * depthShade, tint[2] * 0.52 * depthShade);
              setOrm(idx, 0.9, lerp(0.16, 0.09, palette.wetness), 0.18);
              height[idx] = 0.12;
              const emGain = lerp(0.45, 0.95, palette.nocturnal) * clamp(interiorVar, 0.35, 1);
              setEmissive(idx, tint[0] * emGain, tint[1] * emGain, tint[2] * emGain);
            } else {
              const g = palette.glassTint;
              const skyGrad = lerp(0.72, 1.18, 1 - cellY) + (nCoarse - 0.5) * 0.14;
              setAlbedo(idx, g[0] * skyGrad, g[1] * skyGrad, g[2] * skyGrad);
              setOrm(idx, 0.88, lerp(0.18, 0.08, palette.wetness), 0.24);
              height[idx] = 0.1;
              setEmissive(idx, 0, 0, 0);
            }
          }
        } else if (inFrame) {
          const m = palette.metalBase;
          const shade = 0.82 + (nFine - 0.5) * 0.12;
          setAlbedo(idx, m[0] * shade, m[1] * shade, m[2] * shade);
          setOrm(idx, 0.72, 0.42, 0.65);
          height[idx] = 0.56;
          setEmissive(idx, 0, 0, 0);
        } else {
          const base =
            kind === "facade-arcade-tile"
              ? palette.terracottaBase
              : kind === "facade-industrial-metal"
                ? palette.metalBase
                : palette.concreteBase;
          const streak = fbmPeriodic(u, v * 0.25, 6, 2, mixSeed(matSeed, 31));
          const drip = 1 - Math.max(0, 0.35 - cellY) * 0.35 * streak;
          const ribs = kind === "facade-industrial-metal" ? Math.sin(u * 48 * Math.PI) * 0.08 : 0;
          const tileLine =
            kind === "facade-arcade-tile" && ((u * 16) % 1 < 0.06 || (v * 20) % 1 < 0.06) ? -0.14 : 0;
          const tone = (0.86 + (nFine - 0.5) * 0.18 + (nCoarse - 0.5) * 0.12 + ribs + tileLine) * drip;
          const seamShade = panelSeam ? 0.62 : 1.0;
          setAlbedo(idx, base[0] * tone * seamShade, base[1] * tone * seamShade, base[2] * tone * seamShade);
          const wetMod = lerp(1.0, 0.76, palette.wetness * clamp(streak, 0, 1));
          const rough =
            kind === "facade-industrial-metal"
              ? clamp((0.46 + (nFine - 0.5) * 0.18) * wetMod, 0.18, 0.75)
              : clamp((0.84 + (nFine - 0.5) * 0.14) * wetMod, 0.38, 0.96);
          const metal = kind === "facade-industrial-metal" ? 0.68 : 0.04;
          setOrm(idx, panelSeam ? 0.52 : 0.92 - (1 - drip) * 0.2, rough, metal);
          height[idx] = panelSeam ? 0.32 : clamp(0.76 + (nFine - 0.5) * 0.18 + ribs + tileLine, 0.2, 1);
          setEmissive(idx, 0, 0, 0);
        }
      } else if (kind === "asphalt-road") {
        normalStrength = 3.2;
        const grit = road!.grit(u, v);
        const macro = road!.macro(u, v);
        const puddleField = road!.puddle(u, v);
        const isLaneEdge = Math.abs(u - 0.08) < 0.016 || Math.abs(u - 0.92) < 0.016;
        const isCenterDash = Math.abs(u - 0.5) < 0.015 && ((v * 2) % 1) < 0.54;
        const wheelTrack = Math.exp(-Math.pow((u - 0.28) / 0.1, 2)) + Math.exp(-Math.pow((u - 0.72) / 0.1, 2));

        const isPuddle = palette.wetness > 0.4 && puddleField > lerp(0.74, 0.54, palette.wetness);
        const puddleStrength = isPuddle ? clamp((puddleField - 0.52) * 3.2, 0, 1) * palette.wetness : 0;

        let r = palette.asphaltBase[0] * (0.82 + grit * 0.28 + (macro - 0.5) * 0.16);
        let g = palette.asphaltBase[1] * (0.82 + grit * 0.28 + (macro - 0.5) * 0.16);
        let b = palette.asphaltBase[2] * (0.82 + grit * 0.28 + (macro - 0.5) * 0.16);
        if (isCenterDash) {
          r = lerp(r, 198, 0.85);
          g = lerp(g, 168, 0.85);
          b = lerp(b, 88, 0.85);
        } else if (isLaneEdge) {
          r = lerp(r, 192, 0.82);
          g = lerp(g, 196, 0.82);
          b = lerp(b, 198, 0.82);
        }
        // Wet darkening in puddles & tire tracks
        const dampDark = 1 - puddleStrength * 0.34 - wheelTrack * 0.08 * palette.wetness;
        setAlbedo(idx, r * dampDark, g * dampDark, b * dampDark);
        const dryRough = clamp(0.74 + (grit - 0.5) * 0.18 - wheelTrack * 0.14, 0.42, 0.94);
        const finalRough = lerp(dryRough, 0.08, puddleStrength);
        setOrm(idx, 0.88 - (1 - grit) * 0.15, finalRough, 0.03);
        height[idx] = lerp(0.45 + grit * 0.35 + (macro - 0.5) * 0.2, 0.38, puddleStrength);
      } else if (kind === "curb-concrete") {
        const joint = (u * 4) % 1 < 0.03 || (v * 2) % 1 < 0.03;
        const tone = (0.86 + (nFine - 0.5) * 0.2 + (nCoarse - 0.5) * 0.12) * (joint ? 0.65 : 1);
        setAlbedo(
          idx,
          palette.concreteBase[0] * tone,
          palette.concreteBase[1] * tone,
          palette.concreteBase[2] * tone,
        );
        const rough = clamp(lerp(0.84, 0.58, palette.wetness * 0.5) + (nFine - 0.5) * 0.14, 0.35, 0.96);
        setOrm(idx, joint ? 0.55 : 0.92, rough, 0.02);
        height[idx] = joint ? 0.22 : 0.72 + (nFine - 0.5) * 0.22;
      } else if (kind === "terrain-rock-soil") {
        normalStrength = 3.8;
        const strata = Math.sin((v * 14 + nCoarse * 2.2) * Math.PI) * 0.5 + 0.5;
        const crack = Math.abs(crackField!(u, v) - 0.5) * 2;
        const isCrevice = crack < 0.14;
        const mossBlend = clamp((nCoarse - 0.45) * 2.2, 0, 1);
        const r = lerp(palette.rockBase[0], palette.soilBase[0], mossBlend) * (0.76 + strata * 0.24 + (nFine - 0.5) * 0.2);
        const g = lerp(palette.rockBase[1], palette.soilBase[1], mossBlend) * (0.76 + strata * 0.24 + (nFine - 0.5) * 0.2);
        const b = lerp(palette.rockBase[2], palette.soilBase[2], mossBlend) * (0.76 + strata * 0.24 + (nFine - 0.5) * 0.2);
        const crevMul = isCrevice ? 0.58 : 1.0;
        setAlbedo(idx, r * crevMul, g * crevMul, b * crevMul);
        const rough = clamp(lerp(0.88, 0.28, palette.wetness * (1 - mossBlend) * 0.6) + (nFine - 0.5) * 0.12, 0.22, 0.96);
        setOrm(idx, isCrevice ? 0.48 : 0.9, rough, 0.03);
        height[idx] = isCrevice ? 0.18 : clamp(0.45 + strata * 0.32 + (nFine - 0.5) * 0.24, 0, 1);
      } else if (kind === "signage-panel") {
        // Dark anodized housing with crisp geometric neon sign glyphs (controlled emissive)
        const border = u < 0.07 || u > 0.93 || v < 0.07 || v > 0.93;
        const useAlt = (matSeed & 1) === 1;
        const glyphCol = useAlt ? palette.accentSecondary : palette.accentPrimary;
        const frameTrim = !border && (u < 0.11 || u > 0.89 || v < 0.11 || v > 0.89);
        const cellX = Math.floor(clamp((u - 0.14) / 0.72, 0, 0.999) * 5);
        const cellY = Math.floor(clamp((v - 0.14) / 0.72, 0, 0.999) * 7);
        const localX = (clamp((u - 0.14) / 0.72, 0, 0.999) * 5) % 1;
        const localY = (clamp((v - 0.14) / 0.72, 0, 0.999) * 7) % 1;
        const glyphBit = hash2DPeriodic(cellX, cellY, 5, 7, mixSeed(matSeed, 77)) > 0.48;
        const inStroke =
          !border &&
          !frameTrim &&
          glyphBit &&
          localX > 0.16 &&
          localX < 0.84 &&
          localY > 0.18 &&
          localY < 0.82;

        if (border) {
          setAlbedo(idx, 36 + nFine * 14, 40 + nFine * 14, 46 + nFine * 14);
          setOrm(idx, 0.8, 0.42, 0.82);
          height[idx] = 0.82;
          setEmissive(idx, 0, 0, 0);
        } else if (frameTrim || inStroke) {
          setAlbedo(idx, glyphCol[0], glyphCol[1], glyphCol[2]);
          setOrm(idx, 0.98, 0.22, 0.08);
          height[idx] = 0.55;
          const gain = frameTrim ? 0.65 : 1.0;
          setEmissive(idx, glyphCol[0] * gain, glyphCol[1] * gain, glyphCol[2] * gain);
        } else {
          setAlbedo(idx, 20 + nFine * 10, 24 + nFine * 10, 30 + nFine * 10);
          setOrm(idx, 0.88, 0.26, 0.25);
          height[idx] = 0.4;
          setEmissive(idx, 0, 0, 0);
        }
      } else if (kind === "prop-metal-glass") {
        const panelSeam = Math.abs(u - 0.5) < 0.018 || Math.abs(v - 0.62) < 0.02;
        const inDisplay = u > 0.12 && u < 0.88 && v > 0.12 && v < 0.56;
        if (inDisplay) {
          const rowBand = Math.sin(v * 26) > 0.15 ? 1 : 0.45;
          setAlbedo(idx, 46 * rowBand + 20, 56 * rowBand + 24, 66 * rowBand + 26);
          setOrm(idx, 0.9, 0.14, 0.15);
          height[idx] = 0.25;
          const g = palette.windowWarm;
          const em = rowBand * lerp(0.25, 0.65, palette.nocturnal);
          setEmissive(idx, g[0] * em, g[1] * em, g[2] * em);
        } else {
          const m = palette.metalBase;
          const brush = brushField!(u * 0.25, v);
          const shade = (0.85 + brush * 0.18) * (panelSeam ? 0.55 : 1);
          setAlbedo(idx, m[0] * shade, m[1] * shade, m[2] * shade);
          setOrm(idx, panelSeam ? 0.5 : 0.9, 0.36 + (nFine - 0.5) * 0.12, 0.78);
          height[idx] = panelSeam ? 0.3 : 0.72 + brush * 0.08;
          setEmissive(idx, 0, 0, 0);
        }
      } else if (kind === "foliage-bark") {
        normalStrength = 4.0;
        const furrow = Math.sin((u * 18 + nCoarse * 1.8) * Math.PI) * 0.5 + 0.5;
        const barkGrain = fine(u, v * 0.5);
        const shade = 0.62 + furrow * 0.32 + (barkGrain - 0.5) * 0.24;
        setAlbedo(idx, palette.barkBase[0] * shade, palette.barkBase[1] * shade, palette.barkBase[2] * shade);
        setOrm(idx, 0.52 + furrow * 0.42, clamp(0.84 + (nFine - 0.5) * 0.12, 0.62, 0.98), 0.0);
        height[idx] = clamp(0.25 + furrow * 0.55 + (barkGrain - 0.5) * 0.2, 0, 1);
      } else {
        // foliage-leaves: realistic layered PBR botanical leaves (NOT cel-shader)
        normalStrength = 2.8;
        const cx = (u - 0.5) * 2;
        const cy = (v - 0.5) * 2;
        const radial = Math.hypot(cx, cy);
        const angle = Math.atan2(cy, cx);
        const lobes = 0.72 + 0.2 * Math.sin(angle * 5 + nCoarse * 3.1) + (nFine - 0.5) * 0.22;
        const inside = radial < lobes;
        const vein = Math.abs(Math.sin((u * 12 + v * 8 + nCoarse) * Math.PI));
        const blend = clamp(1 - radial * 0.75 + (nFine - 0.5) * 0.25, 0, 1);
        const r = lerp(palette.leafBase[0], palette.leafTip[0], blend) * (0.86 + vein * 0.16);
        const g = lerp(palette.leafBase[1], palette.leafTip[1], blend) * (0.86 + vein * 0.16);
        const b = lerp(palette.leafBase[2], palette.leafTip[2], blend) * (0.86 + vein * 0.16);
        setAlbedo(idx, r, g, b, inside ? 255 : 0);
        const ao = clamp(0.58 + (1 - radial * 0.5) * 0.36, 0.45, 0.98);
        setOrm(idx, ao, clamp(0.48 + (nFine - 0.5) * 0.16, 0.32, 0.72), 0.0);
        height[idx] = clamp(0.45 + vein * 0.3 + (nFine - 0.5) * 0.2, 0, 1);
      }
    }
  }

  return encode();

  function encode(tiles?: readonly StorefrontTile[]): SynthesizedPbrTextureSet {
    const normalRgb = buildNormalMapFromHeight(height, size, normalStrength, tiles);
    if (tiles) {
      // The atlas is RGB. Shop_Glass owns opacity via the glTF material factor.
      dilateStorefrontGutters(size, tiles, albedo, normalRgb, orm, emissive!);
    }
    const baseColorPng = encodeProceduralPng(size, size, albedo, isRgba ? 4 : 3);
    const normalPng = encodeProceduralPng(size, size, normalRgb, 3);
    const ormPng = encodeProceduralPng(size, size, orm, 3);
    const emissivePng = emissive ? encodeProceduralPng(size, size, emissive, 3) : undefined;

    const hashes: Record<string, string> = {
      [`${kind}:baseColor`]: sha256Hex(baseColorPng),
      [`${kind}:normal`]: sha256Hex(normalPng),
      [`${kind}:orm`]: sha256Hex(ormPng),
    };
    if (emissivePng) {
      hashes[`${kind}:emissive`] = sha256Hex(emissivePng);
    }

    return {
      kind,
      resolution: size,
      baseColorPng,
      normalPng,
      ormPng,
      ...(emissivePng ? { emissivePng, emissiveFactor: [1, 1, 1] as [number, number, number] } : {}),
      ...(kind === "foliage-leaves" ? { doubleSided: true, alphaCutout: true } : {}),
      hashes,
    };
  }
}

// ============================================================================
// Reusable Indexed 3D Mesh Builder (Y-up, World-Space UVs, Finite Guard)
// ============================================================================

class IndexedMeshBuilder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly uvs: number[] = [];
  readonly indices: number[] = [];

  get triangleCount(): number {
    return Math.floor(this.indices.length / 3);
  }

  addVertex(x: number, y: number, z: number, nx: number, ny: number, nz: number, u: number, v: number): number {
    const idx = this.positions.length / 3;
    const len = Math.hypot(nx, ny, nz);
    const inv = len > 1e-6 ? 1 / len : 1;
    this.positions.push(
      Number.isFinite(x) ? x : 0,
      Number.isFinite(y) ? y : 0,
      Number.isFinite(z) ? z : 0,
    );
    this.normals.push(
      Number.isFinite(nx) ? nx * inv : 0,
      Number.isFinite(ny) ? ny * inv : 1,
      Number.isFinite(nz) ? nz * inv : 0,
    );
    this.uvs.push(Number.isFinite(u) ? u : 0, Number.isFinite(v) ? v : 0);
    return idx;
  }

  addQuad(
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    uvScale = 0.25,
    explicitUvs?: [[number, number], [number, number], [number, number], [number, number]],
  ): void {
    const e1x = p1[0] - p0[0];
    const e1y = p1[1] - p0[1];
    const e1z = p1[2] - p0[2];
    const e2x = p3[0] - p0[0];
    const e2y = p3[1] - p0[1];
    const e2z = p3[2] - p0[2];
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-8) return;
    nx /= len;
    ny /= len;
    nz /= len;

    const uLen = Math.hypot(e1x, e1y, e1z) * uvScale;
    const vLen = Math.hypot(e2x, e2y, e2z) * uvScale;
    const uvs = explicitUvs ?? [
      [0, 0],
      [uLen, 0],
      [uLen, vLen],
      [0, vLen],
    ];
    const i0 = this.addVertex(p0[0], p0[1], p0[2], nx, ny, nz, uvs[0][0], uvs[0][1]);
    const i1 = this.addVertex(p1[0], p1[1], p1[2], nx, ny, nz, uvs[1][0], uvs[1][1]);
    const i2 = this.addVertex(p2[0], p2[1], p2[2], nx, ny, nz, uvs[2][0], uvs[2][1]);
    const i3 = this.addVertex(p3[0], p3[1], p3[2], nx, ny, nz, uvs[3][0], uvs[3][1]);
    this.indices.push(i0, i1, i2, i0, i2, i3);
  }

  addBox(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
    uvScale = 0.25,
    skipBottom = false,
  ): void {
    if (maxX <= minX + 1e-5 || maxY <= minY + 1e-5 || maxZ <= minZ + 1e-5) return;
    // +Z front
    this.addQuad([minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ], uvScale);
    // -Z back
    this.addQuad([maxX, minY, minZ], [minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ], uvScale);
    // +X right
    this.addQuad([maxX, minY, maxZ], [maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ], uvScale);
    // -X left
    this.addQuad([minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ], [minX, maxY, minZ], uvScale);
    // +Y top
    this.addQuad([minX, maxY, maxZ], [maxX, maxY, maxZ], [maxX, maxY, minZ], [minX, maxY, minZ], uvScale);
    // -Y bottom
    if (!skipBottom) {
      this.addQuad([minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ], uvScale);
    }
  }

  addCylinder(
    cx: number,
    y0: number,
    cz: number,
    rBottom: number,
    rTop: number,
    height: number,
    segments: number,
    tiltX = 0,
    tiltZ = 0,
    uvScale = 0.5,
  ): void {
    const seg = Math.max(5, Math.round(segments));
    const y1 = y0 + height;
    const tx = cx + tiltX;
    const tz = cz + tiltZ;
    for (let i = 0; i < seg; i += 1) {
      const a0 = (i / seg) * Math.PI * 2;
      const a1 = ((i + 1) / seg) * Math.PI * 2;
      const c0 = Math.cos(a0);
      const s0 = Math.sin(a0);
      const c1 = Math.cos(a1);
      const s1 = Math.sin(a1);
      const p0: [number, number, number] = [cx + c0 * rBottom, y0, cz + s0 * rBottom];
      const p1: [number, number, number] = [cx + c1 * rBottom, y0, cz + s1 * rBottom];
      const p2: [number, number, number] = [tx + c1 * rTop, y1, tz + s1 * rTop];
      const p3: [number, number, number] = [tx + c0 * rTop, y1, tz + s0 * rTop];
      const u0 = (i / seg) * Math.max(1, rBottom * 6) * uvScale;
      const u1 = ((i + 1) / seg) * Math.max(1, rBottom * 6) * uvScale;
      const v1 = height * uvScale;
      this.addQuad(p0, p1, p2, p3, uvScale, [
        [u0, 0],
        [u1, 0],
        [u1, v1],
        [u0, v1],
      ]);
    }
  }

  addCrossedLeafCluster(
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    planes: number,
    rng: () => number,
  ): void {
    const count = Math.max(2, planes);
    for (let i = 0; i < count; i += 1) {
      const yaw = (i / count) * Math.PI + (rng() - 0.5) * 0.45;
      const pitch = (rng() - 0.5) * 0.55;
      const r = radius * (0.82 + rng() * 0.34);
      const cosY = Math.cos(yaw);
      const sinY = Math.sin(yaw);
      const cosP = Math.cos(pitch);
      const sinP = Math.sin(pitch);

      // Right vector and tilted up vector
      const rx = cosY * r;
      const rz = -sinY * r;
      const ux = sinY * sinP * r;
      const uy = cosP * r;
      const uz = cosY * sinP * r;

      const p0: [number, number, number] = [cx - rx - ux, Math.max(0.02, cy - uy), cz - rz - uz];
      const p1: [number, number, number] = [cx + rx - ux, Math.max(0.02, cy - uy), cz + rz - uz];
      const p2: [number, number, number] = [cx + rx + ux, Math.max(0.02, cy + uy), cz + rz + uz];
      const p3: [number, number, number] = [cx - rx + ux, Math.max(0.02, cy + uy), cz - rz + uz];
      this.addQuad(p0, p1, p2, p3, 1, [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ]);
    }
  }
}

interface ArchetypeBuildResult {
  readonly meshesByMaterial: Map<ProceduralMaterialKind, IndexedMeshBuilder>;
  readonly shopParts?: readonly ShopPart[];
  readonly collision: EnvironmentCollisionPayload;
  readonly footprints?: readonly EnvironmentFootprint[];
  readonly architecturalVariants?: readonly string[];
  readonly warnings: string[];
}

function getOrCreateMesh(
  map: Map<ProceduralMaterialKind, IndexedMeshBuilder>,
  kind: ProceduralMaterialKind,
): IndexedMeshBuilder {
  let builder = map.get(kind);
  if (!builder) {
    builder = new IndexedMeshBuilder();
    map.set(kind, builder);
  }
  return builder;
}

// ============================================================================
// 6 Environment Archetype Builders (Near / Mid / Far LODs)
// ============================================================================

const STREET_BUILDING_PROTOTYPES = [
  "arcade-shophouse",
  "stepped-commercial-tower",
  "industrial-skybridge-tower",
  "corner-cantilever-plaza",
] as const;

type StreetBuildingPrototype = (typeof STREET_BUILDING_PROTOTYPES)[number];

interface ShopPart {
  name: string;
  builder: IndexedMeshBuilder;
  glass?: boolean;
}

function shopCount(order: EnvironmentAssetOrder) {
  return order.variantCount ?? clamp(Math.floor(order.dimensionsMeters.width / 10), 3, 6);
}

function buildShop(parts: ShopPart[], lot: number, atlas: ReturnType<typeof storefrontAtlasLayout>,
  variant: number, left: number, right: number, top: number,
  front: number, recess: number, apron: number, near: boolean, mid: boolean) {
  if (right - left < 0.7 || top < 1.1 || recess < 0.2) return;
  const x = (fraction: number) => lerp(left, right, fraction);
  const back = front - recess + 0.018;
  const caseZ = front - 0.17 * recess;
  const doorZ = front - 0.68 * recess;
  const head = top * 0.79;
  const floor = 0.22;
  // Batch opaque wall trim and shelf inserts into the shop frame. Keep the
  // glass planes, signs, shutters and interior independently addressable.
  const metal = new IndexedMeshBuilder();
  const face = (name: string | null, cell: number, a: number, y0: number, b: number, y1: number, z: number, glass = false) => {
    const builder = name ? new IndexedMeshBuilder() : metal;
    const tile = name === "Backlit_Sign" ? atlas.signs[lot]! : atlas.surface(cell);
    const { u0, u1, v0, v1 } = tile.uv;
    builder.addQuad([a,y0,z], [b,y0,z], [b,y1,z], [a,y1,z], 1, [[u0,v1],[u1,v1],[u1,v0],[u0,v0]]);
    if (name) parts.push({ name: `Shop_${lot}_${name}`, builder, glass });
  };
  const box = (a: number, y0: number, z0: number, b: number, y1: number, z1: number) => {
    const start = metal.uvs.length;
    metal.addBox(a,y0,z0,b,y1,z1,0.18);
    const { u0, u1, v0, v1 } = atlas.surface(15).uv;
    for (let j = start; j < metal.uvs.length; j += 2) {
      metal.uvs[j] = lerp(u0, u1, Math.min(1, metal.uvs[j]!));
      metal.uvs[j+1] = lerp(v0, v1, Math.min(1, metal.uvs[j+1]!));
    }
  };
  face("Interior", 4 + variant, left, floor, right, head, back);
  if (!near && !mid) return;
  parts.push({ name: `Shop_${lot}_Frame`, builder: metal });
  face("Backlit_Sign", variant, x(0.06), head + 0.05, x(0.94), top - 0.04, front + 0.176);
  box(left,head,front-0.12,right,top,front+0.156);
  if (!near) return;
  box(left,0,back-0.03,right,floor,front);
  box(left,floor,back-0.03,x(0.07),head,front);
  box(x(0.93),floor,back-0.03,right,head,front);
  face(null, variant % 2 + 10, left, floor, x(0.07), head, front + 0.003);
  face(null, 11, x(0.93), floor, right, head, front + 0.003);
  // Two display bays in front of the shop interior. Return walls and a set-back
  // door leave an actual opening between them even when viewed obliquely.
  for (const [a, b] of [[0.07, 0.39], [0.61, 0.93]] as const) {
    const side = a < 0.5 ? b : a;
    box(x(side)-0.04,floor,doorZ,x(side)+0.04,head,caseZ+0.04);
    box(x(a),floor,caseZ-0.25,x(b),floor+0.31,caseZ+0.08);
    box(x(a),head-0.09,caseZ-0.08,x(b),head,caseZ+0.06);
    if (variant === 2 && a > 0.5) {
      face("Roller_Shutter",8,x(a),floor+0.31,x(b),head-0.09,caseZ);
      continue;
    }
    face(a < 0.5 ? "Display_Left" : "Display_Right",13,x(a),floor+0.31,x(b),head-0.09,caseZ,true);
    const shelfZ = lerp(back, caseZ, 0.54);
    for (let j=0; j<3; j++) {
      const y = lerp(floor+0.35,head,0.1+j*0.25);
      const offset = 0.04 + ((j+variant)%3) * 0.035;
      box(x(a),y,shelfZ-0.11,x(b),y+0.05,shelfZ+0.13);
      face(null,14,x(a+offset),y+0.05,x(b-0.05),y+0.26,shelfZ);
    }
  }
  face("Recessed_Door",13,x(0.39),floor,x(0.61),head,doorZ,true);
  box(x(0.54),0.9,doorZ+0.01,x(0.54)+0.035,1.36,doorZ+0.09);
  // Condenser bracket, casing, fan grille and gutter with downpipe.
  const gutter = front + Math.min(apron * 0.49, 1.05);
  box(left,top,front-0.18,right,top+0.07,gutter);
  box(left,top-0.04,gutter-0.03,right,top+0.1,gutter+0.05);
  box(left,top-0.1,front,left+0.08,top+0.02,gutter);
  box(left,0,front,left+0.08,top,front+0.1);
  box(x(0.68),top+0.25,front-0.28,x(0.94),top+0.31,front+0.46);
  box(x(0.69),top+0.31,front,x(0.93),top+0.94,front+0.39);
  face("Condenser",12,x(0.7),top+0.34,x(0.92),top+0.91,front+0.396);
}

export interface EnvironmentFootprint {
  readonly label: string;
  /** RoadFootprint uses the full X and Z spans before the caller adds s, offset and yaw. */
  readonly id: string;
  readonly width: number;
  readonly length: number;
  /** Convex outer boundary in slot-local X/Z metres, counterclockwise. Includes overhangs. */
  readonly footprintMeters: [number, number][];
  readonly centerMeters: [number, number];
  readonly clearanceRadiusMeters: number;
}

function footprint(slotId: string, label: string, groups: { positions: number[]; start: number }[]): EnvironmentFootprint {
  type Point = [number, number];
  const points: Point[] = [];
  for (const { positions, start } of groups) {
    for (let j = start; j < positions.length; j += 3) points.push([Math.fround(positions[j]!), Math.fround(positions[j+2]!)]);
  }
  points.sort(([x,z],[u,v]) => x-u || z-v);
  const chain = (ordered: Point[]) => {
    const edge: Point[] = [];
    for (const [x,z] of ordered) {
      while (edge.length >= 2) {
        const [a,b] = edge[edge.length-2]!, [c,d] = edge[edge.length-1]!;
        if ((c-a)*(z-b) > (d-b)*(x-a)) break;
        edge.pop();
      }
      edge.push([x,z]);
    }
    return edge.slice(0,-1);
  };
  const hull = [...chain(points), ...chain(points.reverse())];
  const xs = hull.map(([x]) => x), zs = hull.map(([,z]) => z);
  const cx = (Math.max(...xs)+Math.min(...xs))/2, cz = (Math.max(...zs)+Math.min(...zs))/2;
  return {
    label, id: `${slotId}/${label}`, footprintMeters: hull, centerMeters: [cx, cz],
    width: Math.max(...xs) - Math.min(...xs), length: Math.max(...zs) - Math.min(...zs),
    clearanceRadiusMeters: Math.max(...hull.map(([x, z]) => Math.hypot(x - cx, z - cz))),
  };
}

function buildStreetBlockArchetype(
  order: EnvironmentAssetOrder,
  lodTier: EnvironmentLodTier,
  lodBudget: EnvironmentLodBudget,
): ArchetypeBuildResult {
  const { width, height, depth } = order.dimensionsMeters;
  const rng = mulberry32(mixSeed(order.seed, 101));
  const meshes = new Map<ProceduralMaterialKind, IndexedMeshBuilder>();
  const boxes: BoxColliderVolume[] = [];
  const warnings: string[] = [];

  const shopParts: ShopPart[] = [];
  const footprints: EnvironmentFootprint[] = [];
  const sidewalkW = clamp(order.streetLayout?.sidewalkWidthMeters ?? 2.4, 0.5, depth * 0.35);
  const storefrontDepth = clamp(order.streetLayout?.storefrontDepthMeters ?? 1.8, 0.6, depth * 0.32);
  const storiesMin = order.streetLayout?.buildingStoriesMin ?? Math.max(2, Math.round(height / 5.5));
  const storiesMax = Math.max(storiesMin, order.streetLayout?.buildingStoriesMax ?? Math.max(storiesMin + 2, Math.round(height / 3.2)));
  const lotCount = shopCount(order);
  const atlas = storefrontAtlasLayout(resolveTierTextureResolution(lodTier, lodBudget), lotCount);

  const curbMesh = getOrCreateMesh(meshes, "curb-concrete");
  const concreteMesh = getOrCreateMesh(meshes, "facade-concrete-glass");
  const arcadeMesh = getOrCreateMesh(meshes, "facade-arcade-tile");
  const industrialMesh = getOrCreateMesh(meshes, "facade-industrial-metal");
  const metalMesh = getOrCreateMesh(meshes, "prop-metal-glass");
  const signMesh = getOrCreateMesh(meshes, "signage-panel");

  const halfW = width * 0.5;
  const halfD = depth * 0.5;
  const sidewalkH = 0.22;

  // Continuous front sidewalk apron grounded at Y=0
  curbMesh.addBox(-halfW, 0, halfD - sidewalkW, halfW, sidewalkH, halfD, 0.35, true);
  boxes.push({
    label: "sidewalk-apron",
    min: [-halfW, 0, halfD - sidewalkW],
    max: [halfW, sidewalkH, halfD],
  });

  const buildBackZ = -halfD;
  const buildFrontZ = halfD - sidewalkW;
  const usableDepth = Math.max(2.5, buildFrontZ - buildBackZ);
  const alleyGap = lotCount > 1 ? Math.min(1.1, (width / lotCount) * 0.08) : 0;
  const totalAlley = alleyGap * Math.max(0, lotCount - 1);
  const lotWidth = (width - totalAlley) / lotCount;

  // Assign structurally distinct prototypes deterministically (guarantee >=3 distinct when lotCount >= 3)
  const startProtoIdx = Math.floor(rng() * STREET_BUILDING_PROTOTYPES.length);
  const assignedPrototypes: StreetBuildingPrototype[] = [];
  for (let i = 0; i < lotCount; i += 1) {
    const proto = STREET_BUILDING_PROTOTYPES[(startProtoIdx + i) % STREET_BUILDING_PROTOTYPES.length]!;
    assignedPrototypes.push(proto);
  }

  const isNear = lodTier === "near-0-30m";
  const isMid = lodTier === "mid-30-120m";
  const storyHeight = 3.35;

  for (let i = 0; i < lotCount; i += 1) {
    const marks = Array.from(meshes.values(), ({ positions }) => ({ positions, start: positions.length }));
    const partIndex = shopParts.length;
    const proto = assignedPrototypes[i]!;
    const x0 = -halfW + i * (lotWidth + alleyGap);
    const x1 = x0 + lotWidth;
    const lotSeed = mixSeed(order.seed, 700 + i * 37);
    const lotRng = mulberry32(lotSeed);

    const stories = Math.round(lerp(storiesMin, storiesMax, lotRng()));
    const rawH = clamp(stories * storyHeight, Math.min(height * 0.45, 6.5), height);
    const bDepth = usableDepth * lerp(0.84, 1.0, lotRng());
    const z1 = buildFrontZ;
    const z0 = z1 - bDepth;
    const groundH = Math.min(rawH * 0.32, 4.1);

    boxes.push({
      label: `building-${i}-${proto}`,
      min: [x0, 0, z0],
      max: [x1, rawH, z1],
    });

    if (proto === "arcade-shophouse") {
      // Prototype 1: Mixed-use shophouse with recessed ground storefront, colonnade, rain awning, staggered balconies, AC & vertical sign
      const recess = Math.min(storefrontDepth, bDepth * 0.35);
      // Recessed ground floor core + side walls creating real 3D storefront bay
      arcadeMesh.addBox(x0, 0, z0, x1, groundH, z1 - recess, 0.16, true);
      if (isNear) {
        const pierW = Math.min(0.55, lotWidth * 0.08);
        const cols = Math.max(3, Math.round(lotWidth / 3.2));
        for (let c = 0; c < cols; c += 1) {
          const px = lerp(x0 + pierW * 0.5, x1 - pierW * 0.5, cols === 1 ? 0.5 : c / (cols - 1));
          curbMesh.addBox(px - pierW * 0.5, 0, z1 - pierW, px + pierW * 0.5, groundH, z1, 0.35, true);
        }
      } else if (isMid) {
        metalMesh.addBox(x0 + 0.15, groundH - 0.18, z1 - 0.1, x1 - 0.15, groundH + 0.06, z1 + 0.9, 0.4, false);
      }

      // Upper shophouse body overhanging the colonnade
      arcadeMesh.addBox(x0, groundH, z0, x1, rawH, z1, 0.14, true);

      if (isNear) {
        // Staggered cantilevered balconies with railings + exterior AC units + drainpipe
        const upperFloors = Math.max(1, Math.min(5, Math.floor((rawH - groundH) / storyHeight)));
        for (let f = 0; f < upperFloors; f += 1) {
          const fy = groundH + 0.15 + f * storyHeight;
          const balW = lotWidth * 0.42;
          const bx0 = f % 2 === 0 ? x0 + lotWidth * 0.08 : x1 - lotWidth * 0.08 - balW;
          const bx1 = bx0 + balW;
          curbMesh.addBox(bx0, fy, z1, bx1, fy + 0.18, z1 + 0.85, 0.35, false);
          metalMesh.addBox(bx0, fy + 0.18, z1 + 0.78, bx1, fy + 1.02, z1 + 0.85, 0.5, false);
          // Exterior AC condenser unit tucked beside balcony
          const acX = f % 2 === 0 ? bx1 + 0.25 : bx0 - 0.95;
          if (acX > x0 + 0.2 && acX + 0.7 < x1 - 0.2) {
            metalMesh.addBox(acX, fy + 0.3, z1, acX + 0.7, fy + 0.82, z1 + 0.42, 0.6, false);
          }
        }
        // Vertical external service drainpipe
        metalMesh.addCylinder(x1 - 0.25, 0, z1 + 0.12, 0.08, 0.08, rawH - 0.4, 6);
        // Projecting vertical neon blade sign on steel brackets
        const signTop = Math.min(rawH - 0.6, groundH + 5.2);
        const signBot = groundH + 0.9;
        if (signTop - signBot > 1.2) {
          const sx = x0 + 0.22;
          metalMesh.addBox(sx - 0.06, signBot + 0.4, z1, sx + 0.06, signBot + 0.54, z1 + 0.45, 0.5, false);
          metalMesh.addBox(sx - 0.06, signTop - 0.54, z1, sx + 0.06, signTop - 0.4, z1 + 0.45, 0.5, false);
          signMesh.addBox(sx - 0.14, signBot, z1 + 0.35, sx + 0.14, signTop, z1 + 1.15, 0.3, false);
        }
      }

      // Parapet wall + rooftop penthouse shed
      const paraH = isNear ? 0.9 : 0.55;
      curbMesh.addBox(x0, rawH, z0, x1, rawH + paraH, z0 + 0.35, 0.35, true);
      curbMesh.addBox(x0, rawH, z1 - 0.35, x1, rawH + paraH, z1, 0.35, true);
      if (isNear || isMid) {
        const phW = lotWidth * 0.42;
        const phD = bDepth * 0.38;
        curbMesh.addBox(x0 + 0.8, rawH, z0 + 0.7, x0 + 0.8 + phW, rawH + 2.1, z0 + 0.7 + phD, 0.25, true);
      }
    } else if (proto === "stepped-commercial-tower") {
      // Prototype 2: Stepped commercial mid/high-rise with recessed podium lobby, dual setbacks, corner pilasters & crown fins
      const podiumH = Math.min(rawH * 0.34, 6.2);
      const midH = rawH * 0.72;
      const recess = Math.min(storefrontDepth, bDepth * 0.28);

      // Podium with recessed glazed lobby + flanking corner piers
      concreteMesh.addBox(x0, 0, z0, x1, podiumH, z1 - recess, 0.14, true);
      curbMesh.addBox(x0, 0, z1 - recess, x0 + lotWidth * 0.16, podiumH, z1, 0.25, true);
      curbMesh.addBox(x1 - lotWidth * 0.16, 0, z1 - recess, x1, podiumH, z1, 0.25, true);
      curbMesh.addBox(x0, podiumH - 0.65, z1 - recess, x1, podiumH, z1 + (isNear ? 0.55 : 0), 0.28, true);

      // Mid shaft setback
      const sb1X = lotWidth * 0.08;
      const sb1Z = bDepth * 0.1;
      concreteMesh.addBox(x0 + sb1X, podiumH, z0 + sb1Z * 0.5, x1 - sb1X, midH, z1 - sb1Z, 0.13, true);

      // Upper crown setback
      const sb2X = lotWidth * 0.18;
      const sb2Z = bDepth * 0.22;
      concreteMesh.addBox(x0 + sb2X, midH, z0 + sb2Z * 0.5, x1 - sb2X, rawH, z1 - sb2Z, 0.13, true);

      if (isNear) {
        // Horizontal spandrel cornice ledges + vertical corner pilasters
        curbMesh.addBox(x0 + sb1X - 0.18, podiumH, z1 - sb1Z - 0.2, x1 - sb1X + 0.18, podiumH + 0.42, z1 - sb1Z + 0.28, 0.3, false);
        curbMesh.addBox(x0 + sb2X - 0.16, midH, z1 - sb2Z - 0.2, x1 - sb2X + 0.16, midH + 0.38, z1 - sb2Z + 0.25, 0.3, false);
        // Mechanical louver collar + HVAC rooftop blocks
        metalMesh.addBox(x0 + sb2X + 0.4, rawH, z0 + sb2Z + 0.5, x1 - sb2X - 0.4, rawH + 1.35, z1 - sb2Z - 0.5, 0.35, true);
        // Twin rooftop crown fins
        const finH = Math.min(2.6, rawH * 0.12);
        metalMesh.addBox(x0 + sb2X, rawH, z1 - sb2Z - 0.35, x0 + sb2X + 0.42, rawH + finH, z1 - sb2Z, 0.35, true);
        metalMesh.addBox(x1 - sb2X - 0.42, rawH, z1 - sb2Z - 0.35, x1 - sb2X, rawH + finH, z1 - sb2Z, 0.35, true);

      } else if (isMid) {
        metalMesh.addBox(x0 + sb2X + 0.5, rawH, z0 + sb2Z + 0.5, x1 - sb2X - 0.5, rawH + 1.2, z1 - sb2Z - 0.5, 0.35, true);
      }
    } else if (proto === "industrial-skybridge-tower") {
      // Prototype 3: Industrial tower with separate side MEP service shaft, elevated skybridge, conduit risers & rooftop mast
      const mainW = lotWidth * 0.66;
      const coreGap = lotWidth * 0.08;
      const coreX0 = x0 + mainW + coreGap;
      const coreH = rawH * 0.88;
      const recess = Math.min(storefrontDepth * 0.8, bDepth * 0.22);

      // Main industrial block with recessed loading/shop bay at ground level
      industrialMesh.addBox(x0, 0, z0, x0 + mainW, groundH, z1 - recess, 0.15, true);
      industrialMesh.addBox(x0, groundH, z0, x0 + mainW, rawH, z1, 0.14, true);
      // Separate external MEP elevator/utility shaft
      curbMesh.addBox(coreX0, 0, z0 + bDepth * 0.12, x1, coreH, z1 - bDepth * 0.06, 0.2, true);
      // Enclosed elevated skybridge connecting main tower and MEP shaft
      const bridgeY = clamp(rawH * 0.52, groundH + 1.4, coreH - 2.2);
      metalMesh.addBox(x0 + mainW - 0.1, bridgeY, z0 + bDepth * 0.28, coreX0 + 0.1, bridgeY + 2.35, z1 - bDepth * 0.24, 0.3, false);

      if (isNear) {
        // Twin vertical industrial conduit pipes along facade
        metalMesh.addCylinder(x0 + mainW - 0.35, 0, z1 + 0.14, 0.11, 0.11, rawH - 0.5, 7);
        metalMesh.addCylinder(x0 + mainW - 0.68, 0, z1 + 0.14, 0.09, 0.09, rawH - 0.8, 7);
        // Rooftop cylindrical water tank + telecom mast
        metalMesh.addCylinder(x0 + mainW * 0.35, rawH + 0.6, z0 + bDepth * 0.45, 0.95, 0.95, 1.85, 10);
        curbMesh.addBox(x0 + mainW * 0.35 - 0.6, rawH, z0 + bDepth * 0.45 - 0.6, x0 + mainW * 0.35 + 0.6, rawH + 0.6, z0 + bDepth * 0.45 + 0.6, 0.35, true);
        metalMesh.addCylinder(coreX0 + (x1 - coreX0) * 0.5, coreH, z0 + bDepth * 0.45, 0.09, 0.04, 3.2, 6);
        // Projecting industrial sign box
        signMesh.addBox(x0 + 0.35, groundH + 1.2, z1, x0 + mainW * 0.62, groundH + 2.35, z1 + 0.36, 0.35, false);
      } else if (isMid) {
        metalMesh.addCylinder(x0 + mainW * 0.35, rawH, z0 + bDepth * 0.45, 0.9, 0.9, 1.8, 8);
      }
    } else {
      // Prototype 4: Corner cantilever plaza with ground alcove, horizontal sunshade fins & rooftop clerestory
      const baseH = Math.min(rawH * 0.3, 4.2);
      const alcoveW = lotWidth * 0.38;
      concreteMesh.addBox(x0, 0, z0, x1 - alcoveW, baseH, z1 - storefrontDepth, 0.14, true);
      concreteMesh.addBox(x1 - alcoveW, 0, z0, x1, baseH, z1 - storefrontDepth, 0.14, true);
      // Cantilevered upper gallery spanning full lot width
      arcadeMesh.addBox(x0, baseH, z0, x1, rawH * 0.86, z1, 0.14, true);
      // Rooftop clerestory monitor
      concreteMesh.addBox(x0 + lotWidth * 0.14, rawH * 0.86, z0 + bDepth * 0.18, x1 - lotWidth * 0.14, rawH, z1 - bDepth * 0.18, 0.16, true);
      if (isNear) {
        // Diagonal cantilever support column at corner plaza
        metalMesh.addCylinder(x1 - 0.45, 0, z1 - 0.45, 0.24, 0.24, baseH, 8);
        // Horizontal brise-soleil sunshade fins
        const finCount = Math.min(4, Math.max(2, Math.floor((rawH * 0.86 - baseH) / storyHeight)));
        for (let f = 0; f < finCount; f += 1) {
          const fy = baseH + 0.6 + f * storyHeight;
          metalMesh.addBox(x0 + 0.2, fy, z1, x1 - 0.2, fy + 0.14, z1 + 0.58, 0.4, false);
        }
      }
    }
    const variant = STREET_BUILDING_PROTOTYPES.indexOf(proto);
    const podium = variant === 1, industrial = variant === 2;
    const left = x0 + lotWidth * (podium ? 0.16 : 0.015);
    const right = x0 + lotWidth * (podium ? 0.84 : industrial ? 0.66 : variant === 3 ? 0.86 : 0.985);
    const top = podium ? Math.min(rawH * 0.34, 6.2) - 0.65 : variant === 3 ? Math.min(rawH * 0.3, 4.2) : groundH;
    const recess = industrial ? Math.min(storefrontDepth * 0.8, bDepth * 0.22)
      : podium ? Math.min(storefrontDepth, bDepth * 0.28) : Math.min(storefrontDepth, bDepth * 0.35);
    buildShop(shopParts, i, atlas, variant, left, right, top, z1, recess, sidewalkW, isNear, isMid);
    for (const { builder } of shopParts.slice(partIndex)) marks.push({ positions: builder.positions, start: 0 });
    footprints.push(footprint(order.slotId, `building-${i}-${proto}`, marks));
  }

  // Enforce LOD triangle cap check warning (geometry already constructed to stay well under budget)
  const totalTris = Array.from(meshes.values()).reduce((sum, b) => sum + b.triangleCount, 0);
  const maxTris = resolveTierTriangleCap(lodTier, lodBudget);
  if (totalTris > maxTris) {
    warnings.push(`street-block ${lodTier} triangle count (${totalTris}) exceeded cap (${maxTris})`);
  }

  return {
    meshesByMaterial: meshes,
    collision: { kind: "box", boxes },
    architecturalVariants: Array.from(new Set(assignedPrototypes)),
    shopParts, footprints,
    warnings,
  };
}

function buildRoadCorridorArchetype(
  order: EnvironmentAssetOrder,
  lodTier: EnvironmentLodTier,
): ArchetypeBuildResult {
  const { width, height, depth } = order.dimensionsMeters;
  const meshes = new Map<ProceduralMaterialKind, IndexedMeshBuilder>();
  const warnings: string[] = [];

  const sidewalkW = clamp(order.streetLayout?.sidewalkWidthMeters ?? Math.min(2.6, width * 0.18), 0.5, width * 0.32);
  const roadW = clamp(
    order.streetLayout?.roadWidthMeters ?? Math.max(3.6, width - sidewalkW * 2),
    3.0,
    Math.max(3.0, width - sidewalkW * 2),
  );
  const totalW = roadW + sidewalkW * 2;
  const halfRoad = roadW * 0.5;
  const halfTotal = totalW * 0.5;
  const halfLen = depth * 0.5;
  const curbH = 0.18;
  const crownH = 0.07;

  const asphalt = getOrCreateMesh(meshes, "asphalt-road");
  const curb = getOrCreateMesh(meshes, "curb-concrete");
  const metal = getOrCreateMesh(meshes, "prop-metal-glass");
  const sign = getOrCreateMesh(meshes, "signage-panel");

  const isNear = lodTier === "near-0-30m";
  const isMid = lodTier === "mid-30-120m";
  const segLen = isNear ? clamp(depth / Math.min(36, Math.max(8, Math.round(depth / 2))), 1.2, 4.0) : isMid ? 6.0 : 12.0;
  const zSteps = Math.max(2, Math.round(depth / segLen));
  const xProfilePts = isNear ? 6 : isMid ? 4 : 2;

  const roadSurfaceY = (x: number): number => {
    const t = clamp(Math.abs(x) / Math.max(0.01, halfRoad), 0, 1);
    return crownH * (1 - t * t);
  };

  // Crowned asphalt carriageway along Z
  for (let iz = 0; iz < zSteps; iz += 1) {
    const z0 = -halfLen + (iz / zSteps) * depth;
    const z1 = -halfLen + ((iz + 1) / zSteps) * depth;
    const v0 = (iz / zSteps) * (depth / 6);
    const v1 = ((iz + 1) / zSteps) * (depth / 6);
    for (let ix = 0; ix < xProfilePts; ix += 1) {
      const u0 = ix / xProfilePts;
      const u1 = (ix + 1) / xProfilePts;
      const x0 = lerp(-halfRoad, halfRoad, u0);
      const x1 = lerp(-halfRoad, halfRoad, u1);
      const y0 = roadSurfaceY(x0);
      const y1 = roadSurfaceY(x1);
      asphalt.addQuad(
        [x0, y0, z1],
        [x1, y1, z1],
        [x1, y1, z0],
        [x0, y0, z0],
        1,
        [
          [u0, v1],
          [u1, v1],
          [u1, v0],
          [u0, v0],
        ],
      );
    }
  }

  // Raised vertical curbs + sidewalks on both left (-X) and right (+X) sides
  curb.addBox(-halfTotal, 0, -halfLen, -halfRoad, curbH, halfLen, 0.35, true);
  curb.addBox(halfRoad, 0, -halfLen, halfTotal, curbH, halfLen, 0.35, true);

  // Storm drain grates & drainage gutter slots along curb line (near LOD)
  if (isNear) {
    const grateSpacing = clamp(depth / Math.max(2, Math.round(depth / 9)), 5, 14);
    for (let z = -halfLen + grateSpacing * 0.5; z < halfLen - 1; z += grateSpacing) {
      metal.addBox(-halfRoad + 0.06, 0.005, z - 0.32, -halfRoad + 0.42, 0.035, z + 0.32, 1.2, true);
      metal.addBox(halfRoad - 0.42, 0.005, z - 0.32, halfRoad - 0.06, 0.035, z + 0.32, 1.2, true);
    }
  }

  // Guardrails along outer sidewalk shoulders (near & mid LOD)
  if (isNear || isMid) {
    const railY = curbH + 0.62;
    const leftRailX = -halfTotal + 0.22;
    const rightRailX = halfTotal - 0.22;
    metal.addBox(leftRailX - 0.06, railY, -halfLen, leftRailX + 0.06, railY + 0.24, halfLen, 0.4, false);
    metal.addBox(rightRailX - 0.06, railY, -halfLen, rightRailX + 0.06, railY + 0.24, halfLen, 0.4, false);
    const postSpacing = isNear ? 3.5 : 8.0;
    for (let z = -halfLen + 0.8; z <= halfLen - 0.8; z += postSpacing) {
      metal.addBox(leftRailX - 0.05, curbH, z - 0.05, leftRailX + 0.05, railY + 0.26, z + 0.05, 0.5, true);
      metal.addBox(rightRailX - 0.05, curbH, z - 0.05, rightRailX + 0.05, railY + 0.26, z + 0.05, 0.5, true);
    }
  }

  // Cantilevered streetlights along corridor
  const lampHeight = clamp(height, 4.8, 9.5);
  const lampSpacing = isNear ? clamp(depth / Math.max(2, Math.round(depth / 12)), 8, 18) : 20;
  if (isNear || isMid) {
    let idx = 0;
    for (let z = -halfLen + lampSpacing * 0.45; z < halfLen - 1.5; z += lampSpacing) {
      const side = idx % 2 === 0 ? -1 : 1;
      const px = side * (halfRoad + Math.min(0.65, sidewalkW * 0.35));
      const armReach = -side * Math.min(2.1, halfRoad * 0.45);
      metal.addCylinder(px, curbH, z, 0.13, 0.08, lampHeight - curbH, isNear ? 8 : 6);
      const ax0 = Math.min(px, px + armReach);
      const ax1 = Math.max(px, px + armReach);
      metal.addBox(ax0, lampHeight - 0.14, z - 0.06, ax1, lampHeight, z + 0.06, 0.5, false);
      // Luminaire head + warm emissive lens
      const headX = px + armReach;
      sign.addBox(headX - 0.28, lampHeight - 0.22, z - 0.14, headX + 0.28, lampHeight - 0.04, z + 0.14, 0.8, false);
      idx += 1;
    }
  }

  // Co-sourced spline-ribbon collision centerline sampled from exact road surface
  const sampleCount = Math.max(4, Math.min(32, Math.round(depth / 2) + 1));
  const centerLine: [number, number, number][] = [];
  for (let i = 0; i < sampleCount; i += 1) {
    const z = lerp(-halfLen, halfLen, i / (sampleCount - 1));
    centerLine.push([0, Number(roadSurfaceY(0).toFixed(4)), Number(z.toFixed(4))]);
  }

  return {
    meshesByMaterial: meshes,
    collision: {
      kind: "spline-ribbon",
      centerLine,
      roadWidthMeters: Number(roadW.toFixed(3)),
      halfWidthMeters: Number(halfRoad.toFixed(3)),
      sidewalkWidthMeters: Number(sidewalkW.toFixed(3)),
      curbHeightMeters: curbH,
      lengthMeters: Number(depth.toFixed(3)),
    },
    warnings,
  };
}

function buildTerrainChunkArchetype(
  order: EnvironmentAssetOrder,
  lodTier: EnvironmentLodTier,
  lodBudget: EnvironmentLodBudget,
): ArchetypeBuildResult {
  const { width, height, depth } = order.dimensionsMeters;
  const meshes = new Map<ProceduralMaterialKind, IndexedMeshBuilder>();
  const warnings: string[] = [];

  const nearSpacing = clamp(order.terrainLayout?.nearGridSpacingMeters ?? 1.5, 0.5, 2.0);
  const farSpacing = Math.max(nearSpacing, clamp(order.terrainLayout?.farGridSpacingMeters ?? 6.0, 2.0, 24.0));
  const cliffH = clamp(order.terrainLayout?.cliffHeightMeters ?? height * 0.85, 0.5, height);
  const hasRiverbank = order.terrainLayout?.hasRiverbank ?? false;
  const hasWaterfall = order.terrainLayout?.hasWaterfall ?? false;

  const maxTris = resolveTierTriangleCap(lodTier, lodBudget);
  const baseSpacing =
    lodTier === "near-0-30m"
      ? nearSpacing
      : lodTier === "mid-30-120m"
        ? lerp(nearSpacing, farSpacing, 0.45)
        : farSpacing;

  // Ensure grid vertex count stays cleanly under LOD triangle budget while preserving 0.5-2m near spacing
  let cols = Math.max(4, Math.round(width / baseSpacing));
  let rows = Math.max(4, Math.round(depth / baseSpacing));
  const maxQuads = Math.max(16, Math.floor((maxTris * 0.86) / 2));
  if (cols * rows > maxQuads) {
    const scale = Math.sqrt(maxQuads / (cols * rows));
    cols = Math.max(4, Math.floor(cols * scale));
    rows = Math.max(4, Math.floor(rows * scale));
  }

  const terrainSeed = mixSeed(order.seed, 409);
  const halfW = width * 0.5;
  const halfD = depth * 0.5;

  // Deterministic continuous height function (terraced cliff + road shoulder + optional riverbank & waterfall ledges)
  const rawHeightAt = (x: number, z: number): number => {
    const nx = x / Math.max(1, halfW); // -1..1
    const nz = z / Math.max(1, halfD); // -1..1
    const u = (nx + 1) * 0.5;
    const v = (nz + 1) * 0.5;
    const ridgeNoise = fbmPeriodic(u, v, 2, 3, terrainSeed);
    const detailNoise = fbmPeriodic(u, v, 6, 2, mixSeed(terrainSeed, 71));

    // Terraced canyon / road-cut cliff profile rising away from the near-road zone
    const lateral = Math.abs(nx);
    const cliffBlend = smoothstep((lateral - 0.22) / 0.68);
    const terraceSteps = Math.floor(cliffBlend * 3.5) / 3.5;
    const smoothCliff = lerp(cliffBlend, terraceSteps, 0.32) * cliffH;

    let h = smoothCliff + (ridgeNoise - 0.5) * cliffH * 0.22 + (detailNoise - 0.5) * Math.min(1.4, cliffH * 0.08);

    // Optional riverbank channel carving smoothly along one side
    if (hasRiverbank) {
      const riverCenter = -0.32 + Math.sin(nz * Math.PI) * 0.14;
      const dist = Math.abs(nx - riverCenter);
      const bankCut = 1 - smoothstep(dist / 0.26);
      h -= bankCut * Math.min(3.5, cliffH * 0.35);
    }

    // Optional stepped basalt waterfall rock tiers along -Z headwall
    if (hasWaterfall) {
      const fallZone = smoothstep((0.25 - Math.abs(nx)) / 0.25) * smoothstep((-0.1 - nz) / 0.75);
      const cascadeStep = Math.floor(clamp(((-nz + 1) * 0.5) * 4, 0, 4)) / 4;
      h = lerp(h, cliffH * (0.18 + cascadeStep * 0.78), fallZone * 0.75);
    }

    return h;
  };

  // Sample exact heights on grid and ground minY = 0
  const gridHeights = new Float32Array((rows + 1) * (cols + 1));
  let minH = Infinity;
  let maxH = -Infinity;
  for (let r = 0; r <= rows; r += 1) {
    const z = lerp(-halfD, halfD, r / rows);
    for (let c = 0; c <= cols; c += 1) {
      const x = lerp(-halfW, halfW, c / cols);
      const h = rawHeightAt(x, z);
      gridHeights[r * (cols + 1) + c] = h;
      if (h < minH) minH = h;
      if (h > maxH) maxH = h;
    }
  }
  const heightSpan = Math.max(0.01, maxH - minH);
  const scaleY = heightSpan > height ? height / heightSpan : 1;
  for (let i = 0; i < gridHeights.length; i += 1) {
    gridHeights[i] = (gridHeights[i]! - minH) * scaleY;
  }

  const rock = getOrCreateMesh(meshes, "terrain-rock-soil");
  const dx = width / cols;
  const dz = depth / rows;

  // Build smooth indexed terrain grid with exact central-difference normals
  for (let r = 0; r <= rows; r += 1) {
    const z = -halfD + r * dz;
    for (let c = 0; c <= cols; c += 1) {
      const x = -halfW + c * dx;
      const y = gridHeights[r * (cols + 1) + c]!;
      const hL = gridHeights[r * (cols + 1) + Math.max(0, c - 1)]!;
      const hR = gridHeights[r * (cols + 1) + Math.min(cols, c + 1)]!;
      const hD = gridHeights[Math.max(0, r - 1) * (cols + 1) + c]!;
      const hU = gridHeights[Math.min(rows, r + 1) * (cols + 1) + c]!;
      const nx = -(hR - hL) / Math.max(1e-4, dx * 2);
      const nz = -(hU - hD) / Math.max(1e-4, dz * 2);
      rock.addVertex(x, y, z, nx, 1, nz, (x + halfW) * 0.12, (z + halfD) * 0.12);
    }
  }

  for (let r = 0; r < rows; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const i00 = r * (cols + 1) + c;
      const i10 = i00 + 1;
      const i01 = (r + 1) * (cols + 1) + c;
      const i11 = i01 + 1;
      rock.indices.push(i00, i01, i10, i10, i01, i11);
    }
  }

  // Optional waterfall wet glossy cascade ribbon matching the rock steps
  if (hasWaterfall) {
    const waterRibbon = getOrCreateMesh(meshes, "prop-metal-glass");
    const stripW = Math.min(width * 0.16, 4.2);
    const steps = lodTier === "near-0-30m" ? 8 : 4;
    for (let i = 0; i < steps; i += 1) {
      const t0 = i / steps;
      const t1 = (i + 1) / steps;
      const z0 = lerp(-halfD * 0.85, -halfD * 0.05, t0);
      const z1 = lerp(-halfD * 0.85, -halfD * 0.05, t1);
      const y0 = (rawHeightAt(0, z0) - minH) * scaleY + 0.18;
      const y1 = (rawHeightAt(0, z1) - minH) * scaleY + 0.18;
      waterRibbon.addQuad(
        [-stripW * 0.5, y1, z1],
        [stripW * 0.5, y1, z1],
        [stripW * 0.5, y0, z0],
        [-stripW * 0.5, y0, z0],
        0.35,
      );
    }
  }

  return {
    meshesByMaterial: meshes,
    collision: {
      kind: "heightfield",
      rows: rows + 1,
      cols: cols + 1,
      spacingXMeters: Number(dx.toFixed(4)),
      spacingZMeters: Number(dz.toFixed(4)),
      minX: Number((-halfW).toFixed(4)),
      minZ: Number((-halfD).toFixed(4)),
      heights: Array.from(gridHeights, (v) => Number(v.toFixed(4))),
      hasRiverbank,
      hasWaterfall,
    },
    warnings,
  };
}

function buildSignageKitArchetype(
  order: EnvironmentAssetOrder,
  lodTier: EnvironmentLodTier,
): ArchetypeBuildResult {
  const { width, height, depth } = order.dimensionsMeters;
  const meshes = new Map<ProceduralMaterialKind, IndexedMeshBuilder>();
  const metal = getOrCreateMesh(meshes, "prop-metal-glass");
  const curb = getOrCreateMesh(meshes, "curb-concrete");
  const sign = getOrCreateMesh(meshes, "signage-panel");

  const isNear = lodTier === "near-0-30m";
  const halfW = width * 0.5;
  const halfD = depth * 0.5;
  const plinthH = Math.min(0.45, height * 0.12);
  const postRadius = clamp(Math.min(width, depth) * 0.09, 0.06, 0.18);

  // Grounded concrete footing plinth
  curb.addBox(-halfW * 0.65, 0, -halfD * 0.65, halfW * 0.65, plinthH, halfD * 0.65, 0.5, true);

  // Twin vertical metal stanchions
  const postX = halfW * 0.42;
  metal.addCylinder(-postX, plinthH, 0, postRadius, postRadius * 0.85, height - plinthH, isNear ? 10 : 6);
  metal.addCylinder(postX, plinthH, 0, postRadius, postRadius * 0.85, height - plinthH, isNear ? 10 : 6);

  // Double-sided illuminated lightbox cabinet + independent front/back emissive faces
  const boxBot = height * 0.44;
  const boxTop = height * 0.94;
  const boxHalfD = clamp(depth * 0.24, 0.12, halfD);
  metal.addBox(-halfW, boxBot, -boxHalfD, halfW, boxTop, boxHalfD, 0.45, false);
  // Front & back independent emissive signage faceplates
  sign.addQuad(
    [-halfW * 0.92, boxBot + 0.1, boxHalfD + 0.02],
    [halfW * 0.92, boxBot + 0.1, boxHalfD + 0.02],
    [halfW * 0.92, boxTop - 0.1, boxHalfD + 0.02],
    [-halfW * 0.92, boxTop - 0.1, boxHalfD + 0.02],
    1,
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
  );
  sign.addQuad(
    [halfW * 0.92, boxBot + 0.1, -boxHalfD - 0.02],
    [-halfW * 0.92, boxBot + 0.1, -boxHalfD - 0.02],
    [-halfW * 0.92, boxTop - 0.1, -boxHalfD - 0.02],
    [halfW * 0.92, boxTop - 0.1, -boxHalfD - 0.02],
    1,
    [
      [0, 0],
      [1, 0],
      [1, 1],
      [0, 1],
    ],
  );

  if (isNear) {
    // Structural cross-bracing brackets & secondary hanging wayfinding blade
    metal.addBox(-postX, boxBot - 0.22, -0.08, postX, boxBot - 0.08, 0.08, 0.6, false);
    metal.addBox(postX, boxBot - 0.72, -0.05, halfW * 1.05, boxBot - 0.62, 0.05, 0.6, false);
    sign.addBox(postX + 0.12, boxBot - 1.05, -0.06, halfW * 1.02, boxBot - 0.72, 0.06, 0.6, false);
  }

  return {
    meshesByMaterial: meshes,
    collision: {
      kind: "box",
      boxes: [
        {
          label: "signage-assembly",
          min: [-halfW, 0, -halfD],
          max: [halfW, height, halfD],
        },
      ],
    },
    warnings: [],
  };
}

function buildLandmarkPropArchetype(
  order: EnvironmentAssetOrder,
  lodTier: EnvironmentLodTier,
): ArchetypeBuildResult {
  const { width, height, depth } = order.dimensionsMeters;
  const meshes = new Map<ProceduralMaterialKind, IndexedMeshBuilder>();
  const curb = getOrCreateMesh(meshes, "curb-concrete");
  const metal = getOrCreateMesh(meshes, "prop-metal-glass");
  const sign = getOrCreateMesh(meshes, "signage-panel");

  const isNear = lodTier === "near-0-30m";
  const isMid = lodTier === "mid-30-120m";
  const halfW = width * 0.5;
  const halfD = depth * 0.5;
  const baseH = 0.14;

  if (/\b(arch|gantry|gateway)\b|拱门|门架/i.test(order.styleIntent)) {
    const post = width * 0.095;
    const boxes: BoxColliderVolume[] = [];
    for (const x of [-halfW, halfW - post]) {
      metal.addBox(x,0,-halfD,x+post,height*0.9,halfD);
      boxes.push({ label: x < 0 ? "left-pier" : "right-pier", min: [x,0,-halfD], max: [x+post,height*0.9,halfD] });
    }
    metal.addBox(-halfW,height*0.85,-halfD,halfW,height,halfD);
    sign.addBox(-halfW+post,height*0.87,halfD,halfW-post,height*0.98,halfD+0.045);
    return { meshesByMaterial: meshes, collision: { kind: "box", boxes }, warnings: [] };
  }

  // Transit shelter + integrated vending kiosk + roadside signal column
  curb.addBox(-halfW, 0, -halfD, halfW, baseH, halfD, 0.4, true);

  const shelterW = width * 0.68;
  const shelterX0 = -halfW;
  const shelterX1 = shelterX0 + shelterW;
  const roofH = height * 0.88;

  // Cantilevered steel shelter roof & rear columns
  metal.addBox(shelterX0 + 0.08, roofH, -halfD + 0.08, shelterX1 - 0.08, height, halfD - 0.08, 0.35, false);
  const colPositions = [shelterX0 + 0.25, (shelterX0 + shelterX1) * 0.5, shelterX1 - 0.25];
  for (const cx of colPositions) {
    metal.addBox(cx - 0.09, baseH, -halfD + 0.2, cx + 0.09, roofH, -halfD + 0.38, 0.5, true);
  }
  // Back windscreen glass panel
  metal.addBox(shelterX0 + 0.25, baseH + 0.22, -halfD + 0.26, shelterX1 - 0.25, roofH - 0.18, -halfD + 0.33, 0.35, true);

  // Side illuminated ad lightbox
  sign.addBox(shelterX0 + 0.08, baseH + 0.15, -halfD + 0.2, shelterX0 + 0.32, roofH - 0.1, halfD - 0.25, 0.4, true);

  // Adjacent detailed vending kiosk on right end of platform
  const vmX0 = shelterX1 + Math.min(0.28, width * 0.04);
  const vmX1 = halfW - 0.12;
  if (vmX1 - vmX0 > 0.5) {
    const vmH = Math.min(height * 0.78, 2.15);
    metal.addBox(vmX0, baseH, -halfD + 0.22, vmX1, baseH + vmH, halfD * 0.35, 0.45, true);
    if (isNear || isMid) {
      sign.addBox(vmX0 + 0.08, baseH + vmH * 0.38, halfD * 0.35, vmX1 - 0.08, baseH + vmH * 0.88, halfD * 0.35 + 0.05, 0.6, false);
    }
  }

  if (isNear) {
    // Slatted transit bench + roof support ribs
    const benchW = shelterW * 0.62;
    const bx0 = shelterX0 + shelterW * 0.22;
    curb.addBox(bx0, baseH, -halfD + 0.46, bx0 + 0.14, baseH + 0.46, -halfD + 0.88, 0.6, true);
    curb.addBox(bx0 + benchW - 0.14, baseH, -halfD + 0.46, bx0 + benchW, baseH + 0.46, -halfD + 0.88, 0.6, true);
    metal.addBox(bx0 - 0.06, baseH + 0.46, -halfD + 0.44, bx0 + benchW + 0.06, baseH + 0.54, -halfD + 0.92, 0.5, false);
    for (const cx of colPositions) {
      metal.addBox(cx - 0.06, roofH - 0.14, -halfD + 0.22, cx + 0.06, roofH, halfD - 0.16, 0.5, false);
    }
  }

  return {
    meshesByMaterial: meshes,
    collision: {
      kind: "box",
      boxes: [
        {
          label: "landmark-shelter-kiosk",
          min: [-halfW, 0, -halfD],
          max: [halfW, height, halfD],
        },
      ],
    },
    warnings: [],
  };
}

function buildFoliageClusterArchetype(
  order: EnvironmentAssetOrder,
  lodTier: EnvironmentLodTier,
): ArchetypeBuildResult {
  const { width, height, depth } = order.dimensionsMeters;
  const rng = mulberry32(mixSeed(order.seed, 919));
  const meshes = new Map<ProceduralMaterialKind, IndexedMeshBuilder>();
  const bark = getOrCreateMesh(meshes, "foliage-bark");
  const leaves = getOrCreateMesh(meshes, "foliage-leaves");
  const boxes: BoxColliderVolume[] = [];

  const isNear = lodTier === "near-0-30m";
  const isMid = lodTier === "mid-30-120m";
  const treeCount = clamp(order.variantCount ?? 3, 1, 8);
  const footprints: EnvironmentFootprint[] = [];
  const spreadX = Math.max(0.5, width * 0.34);
  const spreadZ = Math.max(0.5, depth * 0.34);

  for (let t = 0; t < treeCount; t += 1) {
    const marks = [bark, leaves].map(({ positions }) => ({ positions, start: positions.length }));
    const angle = (t / treeCount) * Math.PI * 2 + rng() * 0.6;
    const dist = treeCount === 1 ? 0 : lerp(0.25, 0.85, rng());
    const tx = Math.cos(angle) * spreadX * dist;
    const tz = Math.sin(angle) * spreadZ * dist;
    const treeH = height * lerp(0.68, 1.0, t === 0 ? 1 : rng());
    const trunkH = treeH * 0.56;
    const baseR = clamp(treeH * 0.048, 0.09, 0.42);
    const leanX = (rng() - 0.5) * treeH * 0.08;
    const leanZ = (rng() - 0.5) * treeH * 0.08;

    // Tapered multi-segment organic trunk grounded at Y=0
    const segs = isNear ? 8 : isMid ? 6 : 5;
    bark.addCylinder(tx, 0, tz, baseR * 1.25, baseR * 0.72, trunkH * 0.55, segs, leanX * 0.5, leanZ * 0.5);
    bark.addCylinder(
      tx + leanX * 0.5,
      trunkH * 0.52,
      tz + leanZ * 0.5,
      baseR * 0.72,
      baseR * 0.36,
      trunkH * 0.5,
      segs,
      leanX * 0.5,
      leanZ * 0.5,
    );

    const crownCenterX = tx + leanX;
    const crownCenterY = trunkH;
    const crownCenterZ = tz + leanZ;
    const crownR = clamp(Math.min(width, depth) * 0.24 * lerp(0.75, 1.15, rng()), 0.7, treeH * 0.42);

    // Forked secondary branches + layered interleaved leaf clusters (standard realistic PBR)
    const branchCount = isNear ? 5 : isMid ? 3 : 2;
    for (let b = 0; b < branchCount; b += 1) {
      const ba = (b / branchCount) * Math.PI * 2 + rng() * 0.55;
      const bLen = crownR * lerp(0.62, 1.05, rng());
      const bdx = Math.cos(ba) * bLen;
      const bdz = Math.sin(ba) * bLen;
      const bStartY = crownCenterY * lerp(0.76, 0.96, rng());
      const bRise = crownR * lerp(0.42, 0.85, rng());
      bark.addCylinder(
        crownCenterX,
        bStartY,
        crownCenterZ,
        baseR * 0.34,
        baseR * 0.14,
        bRise,
        isNear ? 6 : 5,
        bdx,
        bdz,
      );
      const tipX = crownCenterX + bdx;
      const tipY = Math.min(height - crownR * 0.35, bStartY + bRise);
      const tipZ = crownCenterZ + bdz;
      leaves.addCrossedLeafCluster(tipX, tipY, tipZ, crownR * 0.56, isNear ? 5 : isMid ? 3 : 2, rng);
    }

    // Main apex canopy cluster
    leaves.addCrossedLeafCluster(
      crownCenterX,
      Math.min(height - crownR * 0.4, crownCenterY + crownR * 0.52),
      crownCenterZ,
      crownR * 0.74,
      isNear ? 6 : isMid ? 4 : 2,
      rng,
    );

    footprints.push(footprint(order.slotId, `foliage-tree-${t}`, marks));
    boxes.push({
      label: `foliage-tree-${t}`,
      min: [crownCenterX - crownR, 0, crownCenterZ - crownR],
      max: [crownCenterX + crownR, treeH, crownCenterZ + crownR],
    });
  }

  return {
    meshesByMaterial: meshes,
    collision: { kind: "box", boxes },
    footprints,
    warnings: [],
  };
}

// ============================================================================
// Helpers: LOD Budget Resolution, glTF Assembly, Verification & Compiler Entry
// ============================================================================

export function resolveDefaultColliderKind(archetype: EnvironmentArchetype): EnvironmentSlotColliderKind {
  switch (archetype) {
    case "road-corridor":
      return "spline-ribbon";
    case "terrain-chunk":
      return "heightfield";
    case "street-block":
    case "landmark-prop":
    case "signage-kit":
    case "foliage-cluster":
      return "box";
  }
}

function resolveTierTriangleCap(tier: EnvironmentLodTier, budget: EnvironmentLodBudget): number {
  switch (tier) {
    case "near-0-30m":
      return budget.near0to30mMaxTris;
    case "mid-30-120m":
      return budget.mid30to120mMaxTris;
    case "far-120m-plus":
      return budget.far120mPlusMaxTris;
  }
}

function nearestPow2Floor(value: number): number {
  let p = 64;
  while (p * 2 <= value) p *= 2;
  return p;
}

function resolveTierTextureResolution(tier: EnvironmentLodTier, budget: EnvironmentLodBudget): number {
  const nearCap = Math.min(1024, nearestPow2Floor(budget.nearTextureSize));
  const midCap = Math.min(512, nearCap, nearestPow2Floor(budget.midTextureSize));
  const farCap = Math.min(256, midCap, nearestPow2Floor(budget.farTextureSize));
  switch (tier) {
    case "near-0-30m":
      return Math.max(64, nearCap);
    case "mid-30-120m":
      return Math.max(64, midCap);
    case "far-120m-plus":
      return Math.max(64, farCap);
  }
}

function sanitizeSlotSlug(slotId: string): string {
  const cleaned = slotId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "env-slot";
}

function buildGlbRelPath(relPathPrefix: string | undefined, fileName: string): string {
  if (!relPathPrefix || !relPathPrefix.trim()) {
    return assertSafeRelativePosixPath(fileName);
  }
  const normalizedPrefix = assertSafeRelativePosixPath(relPathPrefix.trim().replace(/\/+$/g, ""));
  return assertSafeRelativePosixPath(`${normalizedPrefix}/${fileName}`);
}

async function assembleAndVerifyGlb(params: {
  order: EnvironmentAssetOrder;
  lodTier: EnvironmentLodTier;
  lodBudget: EnvironmentLodBudget;
  palette: EnvironmentMaterialPalette;
  build: ArchetypeBuildResult;
  textureResolution: number;
}): Promise<{
  glbBytes: Uint8Array;
  triangleCount: number;
  materialCount: number;
  boundsMeters: { min: [number, number, number]; max: [number, number, number] };
  textureHashes: Record<string, string>;
}> {
  const { order, lodTier, lodBudget, palette, build, textureResolution } = params;
  const doc = new Document();
  const root = doc.getRoot();
  root.getAsset().generator = ENVIRONMENT_ASSET_COMPILER_VERSION;
  root.getAsset().extras = {
    pressmakeEnvironment: {
      compilerVersion: ENVIRONMENT_ASSET_COMPILER_VERSION,
      orderId: order.orderId,
      slotId: order.slotId,
      archetype: order.archetype,
      lodTier,
      originMode: order.originMode,
      track: order.track,
      seed: order.seed,
      colliderKind: order.colliderKind ?? resolveDefaultColliderKind(order.archetype),
    },
  };

  const buffer = doc.createBuffer();
  const scene = doc.createScene(`${order.slotId}_${lodTier}`);
  const rootNode = doc.createNode(`${order.slotId}_root`);
  scene.addChild(rootNode);

  const textureHashes: Record<string, string> = {};
  let materialCount = 0;

  const addPart = (name: string, builder: IndexedMeshBuilder, material: ReturnType<Document["createMaterial"]>) => {
    const posArray = new Float32Array(builder.positions);
    const normArray = new Float32Array(builder.normals);
    const uvArray = new Float32Array(builder.uvs);
    const vertexCount = posArray.length / 3;
    const idxArray = vertexCount <= 65_534 ? new Uint16Array(builder.indices) : new Uint32Array(builder.indices);

    const prim = doc
      .createPrimitive()
      .setMode(4)
      .setMaterial(material)
      .setAttribute("POSITION", doc.createAccessor().setType("VEC3").setArray(posArray).setBuffer(buffer))
      .setAttribute("NORMAL", doc.createAccessor().setType("VEC3").setArray(normArray).setBuffer(buffer))
      .setAttribute("TEXCOORD_0", doc.createAccessor().setType("VEC2").setArray(uvArray).setBuffer(buffer))
      .setIndices(doc.createAccessor().setType("SCALAR").setArray(idxArray).setBuffer(buffer));

    const mesh = doc.createMesh(`${order.slotId}_${name}`).addPrimitive(prim);
    const childNode = doc.createNode(name).setMesh(mesh);
    rootNode.addChild(childNode);
  };
  const materials = new Map(build.meshesByMaterial);
  const focalSurface = build.shopParts?.length ? "storefront-atlas" :
    ({ "road-corridor": "asphalt-road", "terrain-chunk": "terrain-rock-soil", "foliage-cluster": "foliage-leaves",
      "landmark-prop": "prop-metal-glass", "signage-kit": "signage-panel", "street-block": "facade-concrete-glass" } as const)[order.archetype];
  if (build.shopParts?.length) materials.set("storefront-atlas", build.shopParts[0]!.builder);
  for (const [matKind, builder] of materials) {
    if (builder.indices.length < 3 || builder.positions.length < 9) continue;

    // One dense four-map atlas per street, with smaller repeating secondary surfaces.
    const size = matKind === focalSurface ? textureResolution
      : Math.min(textureResolution, lodTier === "near-0-30m" ? 256 : lodTier === "mid-30-120m" ? 128 : 64);
    const texSet = await synthesizeProceduralPbrTextures(matKind, size, order.seed, palette,
      matKind === "storefront-atlas" ? storefrontStyleFromOrder(order) : undefined, shopCount(order));
    Object.assign(textureHashes, texSet.hashes);

    const baseColorTex = doc
      .createTexture(`${matKind}_albedo`)
      .setMimeType("image/png")
      .setImage(texSet.baseColorPng);
    const normalTex = doc
      .createTexture(`${matKind}_normal`)
      .setMimeType("image/png")
      .setImage(texSet.normalPng);
    const ormTex = doc
      .createTexture(`${matKind}_orm`)
      .setMimeType("image/png")
      .setImage(texSet.ormPng);

    const material = doc
      .createMaterial(matKind)
      .setBaseColorFactor([1, 1, 1, 1])
      .setBaseColorTexture(baseColorTex)
      .setNormalTexture(normalTex)
      .setOcclusionTexture(ormTex)
      .setMetallicRoughnessTexture(ormTex)
      .setRoughnessFactor(1.0)
      .setMetallicFactor(1.0);

    if (texSet.emissivePng) {
      const emissiveTex = doc
        .createTexture(`${matKind}_emissive`)
        .setMimeType("image/png")
        .setImage(texSet.emissivePng);
      material.setEmissiveTexture(emissiveTex);
      material.setEmissiveFactor(texSet.emissiveFactor ?? [1, 1, 1]);
    }
    if (texSet.doubleSided) {
      material.setDoubleSided(true);
    }
    if (texSet.alphaCutout) {
      material.setAlphaMode("MASK").setAlphaCutoff(0.45);
    }

    if (matKind === "storefront-atlas") {
      const parts = build.shopParts!;
      const glass = parts.some(part => part.glass)
        ? material.clone().setName("Shop_Glass").setAlphaMode("BLEND").setBaseColorFactor([1, 1, 1, 0.22]).setDoubleSided(true)
        : material;
      for (const part of parts) addPart(part.name, part.builder, part.glass ? glass : material);
      if (glass !== material) materialCount++;
    } else {
      addPart(`${matKind}_node`, builder, material);
    }
    materialCount += 1;
  }

  await doc.transform(prune());

  const io = new NodeIO().setLogger(new Logger(Logger.Verbosity.SILENT));
  const glbBytes = await io.writeBinary(doc);

  // Post-check 1: round-trip read via NodeIO + finite vertex attribute validation
  const verifiedDoc = await io.readBinary(glbBytes);
  validateOptimizationGeometry(verifiedDoc);

  // Post-check 2: verify zero external URIs and valid embedded bufferViews/bounds via inspectGlbBuffer
  const rawGlbBuf = Buffer.from(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
  const { doc: gltfJson } = readGlbDocument(rawGlbBuf);
  const images = Array.isArray(gltfJson.images) ? (gltfJson.images as Array<Record<string, unknown>>) : [];
  for (const img of images) {
    if (typeof img.uri === "string" && img.uri.length > 0) {
      throw new Error(`Compiled environment GLB contains forbidden external image URI: ${img.uri}`);
    }
  }
  const buffers = Array.isArray(gltfJson.buffers) ? (gltfJson.buffers as Array<Record<string, unknown>>) : [];
  for (const buf of buffers) {
    if (typeof buf.uri === "string" && buf.uri.length > 0) {
      throw new Error(`Compiled environment GLB contains forbidden external buffer URI: ${buf.uri}`);
    }
  }

  const inspection = inspectGlbBuffer(rawGlbBuf);
  if (!inspection.valid || !inspection.selfContained || inspection.externalUris.length > 0) {
    throw new Error(`Compiled environment GLB "${order.slotId}" (${lodTier}) failed self-contained GLB inspection`);
  }
  if (!inspection.bounds) {
    throw new Error(`Compiled environment GLB "${order.slotId}" (${lodTier}) produced degenerate empty bounds`);
  }
  const { min, max } = inspection.bounds;
  if (
    !min.every(Number.isFinite) ||
    !max.every(Number.isFinite) ||
    max[0] <= min[0] ||
    max[1] <= min[1] ||
    max[2] <= min[2]
  ) {
    throw new Error(`Compiled environment GLB "${order.slotId}" (${lodTier}) has zero-area or non-finite bounds`);
  }
  if (Math.abs(min[1]) > 0.05) {
    throw new Error(`Compiled environment GLB "${order.slotId}" (${lodTier}) is not grounded at Y=0 (minY=${min[1]})`);
  }
  const maxTris = resolveTierTriangleCap(lodTier, lodBudget);
  if (inspection.triangleCount <= 0 || inspection.triangleCount > maxTris) {
    throw new Error(
      `Compiled environment GLB "${order.slotId}" (${lodTier}) triangle count ${inspection.triangleCount} violates LOD budget (1..${maxTris})`,
    );
  }

  return {
    glbBytes,
    triangleCount: inspection.triangleCount,
    materialCount: Math.max(materialCount, inspection.materialCount),
    boundsMeters: {
      min: [Number(min[0].toFixed(4)), Number(min[1].toFixed(4)), Number(min[2].toFixed(4))],
      max: [Number(max[0].toFixed(4)), Number(max[1].toFixed(4)), Number(max[2].toFixed(4))],
    },
    textureHashes,
  };
}

function buildArchetypeForTier(
  order: EnvironmentAssetOrder,
  lodTier: EnvironmentLodTier,
  lodBudget: EnvironmentLodBudget,
): ArchetypeBuildResult {
  switch (order.archetype) {
    case "street-block":
      return buildStreetBlockArchetype(order, lodTier, lodBudget);
    case "road-corridor":
      return buildRoadCorridorArchetype(order, lodTier);
    case "terrain-chunk":
      return buildTerrainChunkArchetype(order, lodTier, lodBudget);
    case "signage-kit":
      return buildSignageKitArchetype(order, lodTier);
    case "landmark-prop":
      return buildLandmarkPropArchetype(order, lodTier);
    case "foliage-cluster":
      return buildFoliageClusterArchetype(order, lodTier);
  }
}

export function formatArchetypeCompileLabel(archetype: EnvironmentArchetype, lodTier?: EnvironmentLodTier): string {
  const names: Record<EnvironmentArchetype, string> = {
    "street-block": "近景街区资产",
    "road-corridor": "道路廊道资产",
    "terrain-chunk": "多分辨率地景块",
    "signage-kit": "街景招牌组件",
    "landmark-prop": "路侧地标道具组",
    "foliage-cluster": "写实 PBR 植被群",
  };
  const base = `正在编译${names[archetype]}`;
  return lodTier ? `${base} (${lodTier})` : base;
}

/**
 * Track A Offline Zero-Blender Environment Asset Compiler.
 * Pure Node deterministic procedural 3D + PBR PNG -> verified GLB + slot-manifest.json + receipt.json.
 */
export async function compileEnvironmentAssetOrder(
  rawOrder: EnvironmentAssetOrder | unknown,
  outputDir: string,
  options: EnvironmentAssetCompilerOptions = {},
): Promise<CompiledEnvironmentAssetOutput> {
  const startedAt = performance.now();
  options.signal?.throwIfAborted();

  const order = EnvironmentAssetOrderSchema.parse(rawOrder);
  if (order.strictZeroExternalAssets === true && order.originMode !== "strict-original") {
    throw new Error(
      'Provenance conflict: strictZeroExternalAssets=true requires originMode="strict-original" (cannot mix strict-original and platform-licensed provenance)',
    );
  }

  options.onProgress?.({
    phase: "validating",
    slotId: order.slotId,
    archetype: order.archetype,
    label: formatArchetypeCompileLabel(order.archetype),
  });

  if (order.track !== "zero-blender") {
    const compiledAtIso = new Date().toISOString();
    const failedReceipt = CompiledEnvironmentAssetReceiptSchema.parse({
      receiptVersion: 1,
      orderId: order.orderId,
      status: "failed",
      track: order.track,
      originMode: order.originMode,
      seed: order.seed,
      entries: [],
      totalTriangles: 0,
      totalBytes: 0,
      warnings: [],
      unmetCapabilities: ["track-a-compiler-requires-zero-blender-track"],
      compiledAtIso,
    });
    await mkdir(outputDir, { recursive: true });
    const receiptPath = path.join(outputDir, "receipt.json");
    const manifestPath = path.join(outputDir, "slot-manifest.json");
    const emptyManifest: EnvironmentSlotManifestFile = {
      manifestVersion: 1,
      orderId: order.orderId,
      slotId: order.slotId,
      archetype: order.archetype,
      originMode: order.originMode,
      track: order.track,
      seed: order.seed,
      compilerVersion: ENVIRONMENT_ASSET_COMPILER_VERSION,
      compiledAtIso,
      dimensionsMeters: order.dimensionsMeters,
      entries: [],
      collision: { kind: "none" },
      stats: { compileDurationMs: Math.round(performance.now() - startedAt), totalTriangles: 0, totalBytes: 0 },
    };
    await writeFile(receiptPath, `${JSON.stringify(failedReceipt, null, 2)}\n`, "utf8");
    await writeFile(manifestPath, `${JSON.stringify(emptyManifest, null, 2)}\n`, "utf8");
    return {
      receipt: failedReceipt,
      manifest: emptyManifest,
      manifestPath,
      receiptPath,
      writtenFiles: [],
      compileDurationMs: Math.round(performance.now() - startedAt),
    };
  }

  const lodBudget = EnvironmentLodBudgetSchema.parse(order.lodBudget ?? {});
  const lodTiers = options.lodTiers && options.lodTiers.length > 0 ? options.lodTiers : ENVIRONMENT_LOD_TIERS;
  const palette = resolveEnvironmentStylePalette(order.styleIntent, order.materialHints);
  const resolvedCollider = order.colliderKind ?? resolveDefaultColliderKind(order.archetype);
  const slotSlug = sanitizeSlotSlug(order.slotId);

  await mkdir(outputDir, { recursive: true });

  const entries: EnvironmentSlotManifestEntry[] = [];
  const writtenFiles: CompiledEnvironmentAssetFileRecord[] = [];
  const warnings: string[] = [];
  let slotFootprint: EnvironmentFootprint | undefined;
  let footprints: readonly EnvironmentFootprint[] = [];
  let primaryCollision: EnvironmentCollisionPayload = { kind: "none" };
  let architecturalVariants: readonly string[] | undefined;
  let totalBytes = 0;

  for (const lodTier of lodTiers) {
    options.signal?.throwIfAborted();
    options.onProgress?.({
      phase: "building_geometry",
      slotId: order.slotId,
      archetype: order.archetype,
      lodTier,
      label: formatArchetypeCompileLabel(order.archetype, lodTier),
    });

    const built = buildArchetypeForTier(order, lodTier, lodBudget);
    warnings.push(...built.warnings);
    if (lodTier === "near-0-30m" || !footprints.length) {
      const label = built.collision.kind === "box" && built.collision.boxes.length === 1
        ? built.collision.boxes[0]!.label : order.archetype;
      const groups = [...built.meshesByMaterial.values(), ...(built.shopParts?.map(part => part.builder) ?? [])];
      slotFootprint = footprint(order.slotId, label, groups.map(({positions}) => ({positions, start: 0})));
      footprints = built.footprints ?? [slotFootprint];
      primaryCollision =
        resolvedCollider === "none"
          ? { kind: "none" }
          : resolvedCollider === "trimesh"
            ? {
                kind: "trimesh",
                sourceLodTier: lodTier,
                boundsMeters: { min: [0, 0, 0], max: [0, 0, 0] },
              }
            : built.collision;
      if (built.architecturalVariants) {
        architecturalVariants = built.architecturalVariants;
      }
    }

    const textureResolution = resolveTierTextureResolution(lodTier, lodBudget);
    options.onProgress?.({
      phase: "finalizing_glb",
      slotId: order.slotId,
      archetype: order.archetype,
      lodTier,
      label: formatArchetypeCompileLabel(order.archetype, lodTier),
    });

    const assembled = await assembleAndVerifyGlb({
      order,
      lodTier,
      lodBudget,
      palette,
      build: built,
      textureResolution,
    });

    if (primaryCollision.kind === "trimesh" && primaryCollision.sourceLodTier === lodTier) {
      primaryCollision = {
        kind: "trimesh",
        sourceLodTier: lodTier,
        boundsMeters: assembled.boundsMeters,
      };
    }

    const fileName = `${slotSlug}_${lodTier}.glb`;
    const relPath = buildGlbRelPath(options.relPathPrefix, fileName);
    const absPath = path.join(outputDir, fileName);
    const glbSha256Hex = sha256Hex(assembled.glbBytes);

    await writeFile(absPath, assembled.glbBytes);
    totalBytes += assembled.glbBytes.byteLength;
    writtenFiles.push({
      relPath,
      absPath,
      bytes: assembled.glbBytes.byteLength,
      sha256Hex: glbSha256Hex,
    });

    const entry = EnvironmentSlotManifestEntrySchema.parse({
      slotId: order.slotId,
      archetype: order.archetype,
      lodTier,
      glbRelPath: relPath,
      glbSha256Hex,
      textureHashes: assembled.textureHashes,
      boundsMeters: assembled.boundsMeters,
      pivot: [0, 0, 0],
      triangleCount: assembled.triangleCount,
      materialCount: assembled.materialCount,
      colliderKind: resolvedCollider,
      provenance: {
        track: order.track,
        originMode: order.originMode,
        compilerVersion: ENVIRONMENT_ASSET_COMPILER_VERSION,
        seed: order.seed,
      },
    });
    entries.push(entry);
  }

  options.onProgress?.({
    phase: "writing_manifest",
    slotId: order.slotId,
    archetype: order.archetype,
    label: formatArchetypeCompileLabel(order.archetype),
  });

  const totalTriangles = entries.reduce((sum, entry) => sum + entry.triangleCount, 0);
  const compiledAtIso = new Date().toISOString();
  const receipt = CompiledEnvironmentAssetReceiptSchema.parse({
    receiptVersion: 1,
    orderId: order.orderId,
    status: "compiled",
    track: order.track,
    originMode: order.originMode,
    seed: order.seed,
    entries,
    totalTriangles,
    totalBytes,
    warnings,
    unmetCapabilities: [],
    compiledAtIso,
  });

  const compileDurationMs = Math.max(1, Math.round(performance.now() - startedAt));
  const manifest: EnvironmentSlotManifestFile = {
    manifestVersion: 1,
    orderId: order.orderId,
    slotId: order.slotId,
    archetype: order.archetype,
    originMode: order.originMode,
    track: order.track,
    seed: order.seed,
    compilerVersion: ENVIRONMENT_ASSET_COMPILER_VERSION,
    compiledAtIso,
    dimensionsMeters: order.dimensionsMeters,
    entries,
    collision: primaryCollision,
    ...(slotFootprint ? {
      footprintMeters: slotFootprint.footprintMeters,
      clearanceRadiusMeters: Math.max(...slotFootprint.footprintMeters.map(([x,z]) => Math.hypot(x,z))),
    } : {}),
    footprints,
    ...(architecturalVariants ? { architecturalVariants } : {}),
    stats: {
      compileDurationMs,
      totalTriangles,
      totalBytes,
    },
  };

  const manifestPath = path.join(outputDir, "slot-manifest.json");
  const receiptPath = path.join(outputDir, "receipt.json");
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const receiptJson = `${JSON.stringify(receipt, null, 2)}\n`;
  await Promise.all([
    writeFile(manifestPath, manifestJson, "utf8"),
    writeFile(receiptPath, receiptJson, "utf8"),
  ]);

  writtenFiles.push(
    {
      relPath: buildGlbRelPath(options.relPathPrefix, "slot-manifest.json"),
      absPath: manifestPath,
      bytes: Buffer.byteLength(manifestJson, "utf8"),
      sha256Hex: sha256Hex(Buffer.from(manifestJson, "utf8")),
    },
    {
      relPath: buildGlbRelPath(options.relPathPrefix, "receipt.json"),
      absPath: receiptPath,
      bytes: Buffer.byteLength(receiptJson, "utf8"),
      sha256Hex: sha256Hex(Buffer.from(receiptJson, "utf8")),
    },
  );

  options.onProgress?.({
    phase: "done",
    slotId: order.slotId,
    archetype: order.archetype,
    label: formatArchetypeCompileLabel(order.archetype),
  });

  return {
    receipt,
    manifest,
    manifestPath,
    receiptPath,
    writtenFiles,
    compileDurationMs,
  };
}
