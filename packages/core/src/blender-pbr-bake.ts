import type { Transform } from "@gltf-transform/extensions";
import { listTextureInfoByMaterial } from "@gltf-transform/functions";
import type { Document, Material, Texture } from "@gltf-transform/core";
import { encodeProceduralPng } from "./environment-asset-compiler.js";
import { createConfiguredNodeIO, readOptimizationDocument, validateOptimizationGeometry, type MultiLodGlbTierResult } from "./glb-wasm-optimizer.js";

export type BlenderPbrFinish =
  | "paint"
  | "carbon"
  | "rubber"
  | "glass"
  | "metal"
  | "leather"
  | "fabric"
  | "lamp"
  | "satin";

export type BlenderPbrLodLevel = "lod0" | "lod1" | "lod2";

export type BlenderMaterialStyle = "pbr" | "flat" | "vertex-color";

export interface BakeBlenderPbrOptions {
  readonly materialStyle?: BlenderMaterialStyle;
  readonly lodLevel?: BlenderPbrLodLevel;
}

const PRIMARY_PBR_FINISHES: ReadonlySet<BlenderPbrFinish> = new Set([
  "paint",
  "carbon",
  "metal",
  "leather",
  "fabric",
]);

const LOD_MAX_RESOLUTION: Readonly<Record<BlenderPbrLodLevel, number>> = {
  lod0: 1024,
  lod1: 512,
  lod2: 256,
};

export function resolveBlenderPbrResolution(
  finish: BlenderPbrFinish,
  lodLevel: BlenderPbrLodLevel = "lod0",
): number {
  const baseSize = PRIMARY_PBR_FINISHES.has(finish) ? 1024 : 512;
  return Math.min(LOD_MAX_RESOLUTION[lodLevel], baseSize);
}

function surface(mat: Material): BlenderPbrFinish {
  const name = mat.getName().toLowerCase();
  if (mat.getEmissiveFactor().some((v) => v > 0)) return "lamp";
  if (/glass|lens/.test(name)) return "glass";
  if (/paint|body/.test(name)) return "paint";
  if (/carbon|diffuser/.test(name)) return "carbon";
  if (/rubber|tire/.test(name)) return "rubber";
  if (/leather|seat/.test(name)) return "leather";
  if (/fabric|cloth|textile|woven|cotton|linen|wool|denim|canvas|jersey|garment/.test(name)) return "fabric";
  if (/metal|alloy|steel|brake|chrome|iron|alum|titanium|brass|copper|gold/.test(name)) return "metal";
  return "satin";
}

function hash2d(x: number, y: number, seed: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  return ((h ^ (h >>> 16)) >>> 0) / 0xffffffff;
}

function clampByte(value: number): number {
  return value <= 0 ? 0 : value >= 255 ? 255 : Math.round(value);
}

// Tileable detail layers. Preserve the author's linear tint, metallic and
// roughness factors. Only albedo and emission are encoded for sRGB sampling.
function bakeFinish(doc: Document, finish: BlenderPbrFinish, seed: number, lodLevel: BlenderPbrLodLevel) {
  const size = resolveBlenderPbrResolution(finish, lodLevel);
  const count = size * size;
  const base = new Uint8Array(count * 3);
  const normal = new Uint8Array(count * 3);
  const orm = new Uint8Array(count * 3);
  const glow = finish === "lamp" ? new Uint8Array(count * 3) : null;
  const heights = new Float32Array(count);
  const mask = size - 1;
  const cellShift = size >= 1024 ? 3 : size >= 512 ? 2 : 1;
  const cellMask = (size >> cellShift) - 1;
  const fineShift = Math.max(1, cellShift - 1);
  const fineMask = (size >> fineShift) - 1;
  const hemWidth = Math.max(1, size >> 8);
  const scaleFactor = Math.max(1, size >> 8);

  for (let i = 0; i < count; i++) {
    const x = i & mask;
    const y = i >>> (size === 1024 ? 10 : size === 512 ? 9 : 8);
    const cx = (x >> cellShift) & cellMask;
    const cy = (y >> cellShift) & cellMask;
    const fx = (x >> fineShift) & fineMask;
    const fy = (y >> fineShift) & fineMask;
    const cellGrain = hash2d(cx, cy, seed);
    const fineGrain = hash2d(fx, fy, seed ^ 0x5bd1e995);
    let shade = 240 + cellGrain * 12;
    let relief = cellGrain * 0.028;
    let polish = 230 + cellGrain * 22;

    switch (finish) {
      case "paint": {
        // Panel hem channel + clearcoat micro-flake highlights.
        const lip = Math.min(x, size - 1 - x);
        const isHem = lip < hemWidth;
        const flake = hash2d(x >> 1, y >> 1, seed ^ 0x27d4eb2d) > 0.965;
        shade = isHem ? 128 : flake ? 255 : 236 + cellGrain * 10;
        relief = isHem ? -0.36 : cellGrain * 0.014 + (flake ? 0.012 : 0);
        polish = isHem ? 255 : 196 + cellGrain * 28;
        break;
      }
      case "carbon": {
        const step = Math.max(1, scaleFactor);
        const sx = Math.floor(x / step);
        const sy = Math.floor(y / step);
        const u = (sx + sy) & 15;
        const v = (sx - sy) & 15;
        const strand = ((u >> 3) ^ (v >> 3)) ? u & 7 : v & 7;
        shade = 142 + strand * 14;
        relief = strand * 0.026;
        polish = 196 + strand * 7;
        break;
      }
      case "rubber": {
        const step = Math.max(1, scaleFactor);
        const sx = Math.floor(x / step);
        const sy = Math.floor(y / step);
        const cut = ((sy + Math.abs((sx & 31) - 16)) & 15) < 3;
        shade = cut ? 108 : 216 + fineGrain * 26;
        relief = cut ? -0.42 : fineGrain * 0.055;
        polish = cut ? 248 : 232 + cellGrain * 18;
        break;
      }
      case "glass": {
        shade = 254;
        relief = cellGrain * 0.002;
        polish = 206 + cellGrain * 8;
        break;
      }
      case "metal": {
        // Anisotropic directional brushed grain along X with fine vertical scanline modulation.
        const streak = hash2d(x >> 5, y >> Math.max(0, fineShift - 1), seed ^ 0x1b873593);
        const band = ((y * 29) & 7) / 7;
        relief = band * 0.032 + streak * 0.024;
        shade = 224 + band * 16 + streak * 14;
        polish = 188 + streak * 36;
        break;
      }
      case "leather": {
        // Tiled pebble grain with soft domed cells and fine recessed creases.
        const period = 1 << cellShift;
        const lx = (x & (period - 1)) / period - 0.5;
        const ly = (y & (period - 1)) / period - 0.5;
        const dist = Math.hypot(lx, ly);
        const crease = dist > 0.44;
        const dome = Math.max(0, 1 - dist * 1.85);
        shade = crease ? 174 + cellGrain * 16 : 204 + dome * 32 + cellGrain * 16;
        relief = crease ? -0.09 : dome * 0.11 + fineGrain * 0.02;
        polish = crease ? 242 : 208 + cellGrain * 24;
        break;
      }
      case "fabric": {
        // Interlaced warp/weft textile weave.
        const thread = Math.max(2, scaleFactor * 2);
        const tx = Math.floor(x / thread);
        const ty = Math.floor(y / thread);
        const over = ((tx + ty) & 1) === 0;
        const local = over ? (x % thread) / thread : (y % thread) / thread;
        const arch = Math.sin(local * Math.PI);
        shade = (over ? 214 : 196) + arch * 28 + cellGrain * 10;
        relief = (over ? 0.05 : -0.02) + arch * 0.06;
        polish = 236 + cellGrain * 16;
        break;
      }
      case "lamp": {
        const pitchX = 8 * scaleFactor;
        const pitchY = 16 * scaleFactor;
        const prism = (x & (pitchX - 1)) < scaleFactor || (y & (pitchY - 1)) < scaleFactor;
        relief = prism ? -0.15 : 0;
        const emitVal = clampByte(prism ? 90 : 238 + cellGrain * 17);
        glow!.fill(emitVal, i * 3, i * 3 + 3);
        break;
      }
      case "satin": {
        shade = 236 + cellGrain * 14;
        relief = cellGrain * 0.022 + fineGrain * 0.01;
        polish = 224 + cellGrain * 22;
        break;
      }
    }

    heights[i] = relief;
    const shadeByte = clampByte(shade);
    base[i * 3] = shadeByte;
    base[i * 3 + 1] = shadeByte;
    base[i * 3 + 2] = shadeByte;
    orm[i * 3] = clampByte(255 + Math.min(0, relief) * 180);
    orm[i * 3 + 1] = clampByte(polish);
    orm[i * 3 + 2] = finish === "rubber" || finish === "leather" || finish === "fabric" ? 0 : 255;
  }

  const h = (x: number, y: number) => heights[(y & mask) * size + (x & mask)]!;
  const rowShift = size === 1024 ? 10 : size === 512 ? 9 : 8;
  for (let i = 0; i < count; i++) {
    const x = i & mask;
    const y = i >>> rowShift;
    const dx = h(x - 1, y) - h(x + 1, y);
    const dy = h(x, y + 1) - h(x, y - 1);
    const scale = 127 / Math.sqrt(dx * dx + dy * dy + 1);
    normal[i * 3] = Math.round(128 + dx * scale);
    normal[i * 3 + 1] = Math.round(128 + dy * scale);
    normal[i * 3 + 2] = Math.round(128 + scale);
  }

  const texture = (channel: string, pixels: Uint8Array): Texture =>
    doc.createTexture(`${finish}_${channel}`).setMimeType("image/png").setImage(encodeProceduralPng(size, size, pixels));
  return {
    base: texture("baseColor", base),
    normal: texture("normal", normal),
    orm: texture("ORM", orm),
    glow: glow && texture("emissive", glow),
  };
}

/** Only consume already scanned, embedded GLB bytes. No Python, paths or user code at this boundary. */
export async function bakeBlenderPbr(
  bytes: Uint8Array,
  seed: number,
  options: BakeBlenderPbrOptions = {},
): Promise<Buffer> {
  const lodLevel: BlenderPbrLodLevel = options.lodLevel ?? "lod0";
  const { io } = await createConfiguredNodeIO(false);
  const doc = await readOptimizationDocument(io, bytes);
  validateOptimizationGeometry(doc);
  const root = doc.getRoot();
  const pbr = (options.materialStyle ?? "pbr") === "pbr";
  let fallback: Material | undefined;
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      const mat = prim.getMaterial();
      const usedChannels = new Set<number>();
      for (const info of mat ? listTextureInfoByMaterial(mat) : []) {
        const transform = info.getExtension<Transform>("KHR_texture_transform");
        usedChannels.add(transform?.getTexCoord() ?? info.getTexCoord());
      }
      // New procedural layers use UV0. Authored textures can select other channels.
      if (pbr && (!mat?.getBaseColorTexture() || !mat.getNormalTexture() ||
          !mat.getMetallicRoughnessTexture() || !mat.getOcclusionTexture() ||
          (surface(mat) === "lamp" && !mat.getEmissiveTexture()))) usedChannels.add(0);
      for (const channel of usedChannels) {
        if (!prim.getAttribute("TEXCOORD_" + channel)) {
          throw new Error("Missing Blender UVs for " + mesh.getName() + " (TEXCOORD_" + channel + ")");
        }
      }
      if (pbr && !mat) prim.setMaterial(fallback ??= doc.createMaterial("Satin").setMetallicFactor(0.08).setRoughnessFactor(0.55));
    }
  }
  const maps = new Map<BlenderPbrFinish, ReturnType<typeof bakeFinish>>();
  for (const mat of pbr ? root.listMaterials() : []) {
    const finish = surface(mat);
    const layer = maps.get(finish) ?? bakeFinish(doc, finish, seed, lodLevel);
    maps.set(finish, layer);
    if (!mat.getBaseColorTexture()) mat.setBaseColorTexture(layer.base);
    if (!mat.getNormalTexture()) mat.setNormalTexture(layer.normal);
    if (!mat.getMetallicRoughnessTexture()) mat.setMetallicRoughnessTexture(layer.orm);
    if (!mat.getOcclusionTexture()) mat.setOcclusionTexture(layer.orm);
    if (layer.glow && !mat.getEmissiveTexture()) mat.setEmissiveTexture(layer.glow);
  }
  for (const node of root.listNodes()) {
    const name = node.getName();
    if (/^Wheel_(FL|FR|RL|RR)$/.test(name)) {
      node.setExtras({ ...node.getExtras(), aliases: [name, name.toLowerCase()], rotationAxis: [1, 0, 0] });
    }
  }
  return Buffer.from(await io.writeBinary(doc));
}

/** Check the final decoded geometry. A surviving node name alone does not prove a wheel is usable. */
export async function verifyHeroLods(tiers: readonly MultiLodGlbTierResult[], limits: number[]) {
  const { io } = await createConfiguredNodeIO(false);
  for (const [index, tier] of tiers.entries()) {
    if (tier.outputTriangles > limits[index]!) throw new Error(`${tier.lodLevel} has ${tier.outputTriangles} triangles, exceeding ${limits[index]}`);
    if (!index && tier.originalTriangles <= limits[0]! && tier.outputTriangles !== tier.originalTriangles) {
      throw new Error("Unexpected LOD0 triangle loss");
    }
    const root = (await readOptimizationDocument(io, tier.bytes)).getRoot();
    for (const name of ["Wheel_FL", "Wheel_FR", "Wheel_RL", "Wheel_RR"]) {
      const wheel = root.listNodes().find((n) => n.getName() === name);
      const primitives = wheel?.getMesh()?.listPrimitives();
      if (!wheel || !primitives?.length) throw new Error("Missing wheel geometry: " + name);
      const bottom = Math.min(...primitives.map((p) => p.getAttribute("POSITION")!.getMin([])[1]!)) + wheel.getWorldTranslation()[1];
      if (Math.abs(bottom) > 0.001) throw new Error(`${tier.lodLevel} ${name} contact outside 1 mm tolerance (${bottom} m)`);
    }
    if (!root.listMaterials().some((m) => m.getEmissiveTexture()) ||
        root.listMaterials().some((m) => !m.getBaseColorTexture() || !m.getNormalTexture() ||
          !m.getMetallicRoughnessTexture() || !m.getOcclusionTexture())) {
      throw new Error("Incomplete hero PBR maps");
    }
  }
}
