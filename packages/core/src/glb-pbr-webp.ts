import type { Texture } from "@gltf-transform/core";
import { listTextureSlots } from "@gltf-transform/functions";
import { MAX_IMAGE_PIXELS } from "./image-probe.js";

/**
 * "lossless" (default) keeps data maps exact at the output resolution.
 * For size-sensitive exports, "high-quality" tries normal q94 and packed
 * metallic-roughness q92. If chroma subsampling loses too much detail, try
 * rounding RGB independently in lossless WebP. Keep only smaller encodings
 * with exact alpha, normal RMS < 1 degree and channel RMS < 0.015 for ORM.
 * Applies only when encoding WebP. Existing WebP images within the size
 * budget are never re-encoded. Color and preserve policies are unchanged.
 */
export type DataTextureMode = "lossless" | "high-quality";

export function resolveDataTextureMode(mode: DataTextureMode = "lossless"): DataTextureMode {
  if (mode !== "lossless" && mode !== "high-quality") throw new Error("Invalid dataTextureMode");
  return mode;
}

interface SharpPipelineLike {
  metadata(): Promise<{ width?: number; height?: number; format?: string }>;
  resize(opts: {
    width: number;
    height: number;
    fit: "inside";
    withoutEnlargement: boolean;
    kernel?: string;
  }): SharpPipelineLike;
  ensureAlpha(): SharpPipelineLike;
  raw(): SharpPipelineLike;
  webp(opts: {
    quality: number;
    effort?: number;
    lossless?: boolean;
    exact?: boolean;
    alphaQuality?: number;
    smartSubsample?: boolean;
  }): SharpPipelineLike;
  png(opts?: { compressionLevel?: number }): SharpPipelineLike;
  jpeg(opts?: { quality?: number }): SharpPipelineLike;
  toBuffer(): Promise<Buffer>;
  toBuffer(opts: { resolveWithObject: true }): Promise<{
    data: Buffer;
    info: { width: number; height: number; channels: number };
  }>;
}

export interface SharpFactoryLike {
  (
    input: Buffer | Uint8Array,
    opts?: {
      limitInputPixels?: number;
      raw?: { width: number; height: number; channels: number };
    },
  ): SharpPipelineLike;
  kernel?: { lanczos3?: string };
}

const dataSlots = new Set([
  "normalTexture", "metallicRoughnessTexture", "occlusionTexture",
  "clearcoatNormalTexture", "clearcoatRoughnessTexture", "clearcoatTexture",
  "transmissionTexture", "thicknessTexture", "specularTexture", "anisotropyTexture",
  "iridescenceTexture", "iridescenceThicknessTexture", "sheenRoughnessTexture",
  "diffuseTransmissionTexture",
]);

type PbrMap = "normal" | "metallicRoughness";

/** Classify by all material bindings, including textures shared across materials. */
export function textureUsage(texture: Texture) {
  const slots = listTextureSlots(texture);
  const data = slots.some(slot => dataSlots.has(slot));
  const normal = slots.includes("normalTexture") || slots.includes("clearcoatNormalTexture");
  let pbr: PbrMap | undefined;
  if (slots.length === 1 && slots[0] === "normalTexture") {
    pbr = "normal";
  } else if (slots.includes("metallicRoughnessTexture") &&
      slots.every(slot => slot === "metallicRoughnessTexture" || slot === "occlusionTexture")) {
    pbr = "metallicRoughness";
  }
  return { data, normal, pbr };
}

// Lossy WebP subsamples chroma. Even q100 can destroy hard edges between
// unrelated channels, so check the decoded candidate against the resized map.
function withinTolerance(reference: Buffer, decoded: Buffer, map: PbrMap): boolean {
  const pixels = reference.length / 4;
  let angleSquared = 0;
  let red = 0, green = 0, blue = 0;
  for (let i = 0; i < reference.length; i += 4) {
    if (reference[i + 3] !== decoded[i + 3]) return false;
    if (map === "normal") {
      const x = reference[i]! - 127.5, y = reference[i + 1]! - 127.5, z = reference[i + 2]! - 127.5;
      const u = decoded[i]! - 127.5, v = decoded[i + 1]! - 127.5, w = decoded[i + 2]! - 127.5;
      const dot = (x * u + y * v + z * w) / Math.sqrt((x * x + y * y + z * z) * (u * u + v * v + w * w));
      const degrees = Math.acos(Math.max(-1, Math.min(1, dot))) * 180 / Math.PI;
      if (degrees > 5) return false;
      angleSquared += degrees * degrees;
    } else {
      // Occlusion can share the red channel of a metallic-roughness map.
      const r = reference[i]! - decoded[i]!;
      const g = reference[i + 1]! - decoded[i + 1]!;
      const b = reference[i + 2]! - decoded[i + 2]!;
      if (Math.max(Math.abs(r), Math.abs(g), Math.abs(b)) > 16) return false;
      red += r * r;
      green += g * g;
      blue += b * b;
    }
  }
  return map === "normal"
    ? angleSquared < pixels // RMS < 1 degree
    : Math.max(red, green, blue) < pixels * (0.015 * 255) ** 2;
}

export async function compactPbrWebp(
  sharp: SharpFactoryLike,
  baseline: Buffer,
  map: PbrMap,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  const input = { limitInputPixels: MAX_IMAGE_PIXELS };
  const { data, info } = await sharp(baseline, input).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const raw = { width: info.width, height: info.height, channels: info.channels };
  const candidate = await sharp(data, { raw }).webp({
    quality: map === "normal" ? 94 : 92, effort: 4,
    smartSubsample: true, exact: true, alphaQuality: 100,
  }).toBuffer();
  if (candidate.length >= baseline.length) return baseline;
  signal?.throwIfAborted();
  const decoded = await sharp(candidate, input).ensureAlpha().raw().toBuffer();
  if (decoded.length !== data.length || info.channels !== 4) return baseline;
  if (withinTolerance(data, decoded, map)) return candidate;

  // VP8L keeps independent map channels at full resolution. Nearest steps
  // of 5 and 8 bound the change to 2 and 4 byte values, respectively.
  signal?.throwIfAborted();
  const step = map === "normal" ? 5 : 8;
  const rounded = decoded; // Reuse the rejected candidate's RGBA buffer.
  for (let i = 0; i < rounded.length; i += 4) {
    for (let c = i; c < i + 3; c++) rounded[c] = Math.min(255, Math.round(data[c]! / step) * step);
    rounded[i + 3] = data[i + 3]!;
  }
  if (!withinTolerance(data, rounded, map)) return baseline;
  const precise = await sharp(rounded, { raw }).webp({ quality: 90, effort: 4, lossless: true, exact: true }).toBuffer();
  return precise.length < baseline.length ? precise : baseline;
}
