import type { Document, Material, Texture } from "@gltf-transform/core";
import { encodeProceduralPng } from "./environment-asset-compiler.js";
import { createConfiguredNodeIO, readOptimizationDocument, validateOptimizationGeometry, type MultiLodGlbTierResult } from "./glb-wasm-optimizer.js";

type Finish = "paint" | "carbon" | "rubber" | "glass" | "metal" | "leather" | "lamp" | "satin";

function surface(mat: Material): Finish {
  const name = mat.getName().toLowerCase();
  if (mat.getEmissiveFactor().some((v) => v > 0)) return "lamp";
  if (/glass|lens/.test(name)) return "glass";
  if (/paint|body/.test(name)) return "paint";
  if (/carbon|diffuser/.test(name)) return "carbon";
  if (/rubber|tire/.test(name)) return "rubber";
  if (/leather|seat/.test(name)) return "leather";
  if (/metal|alloy|steel|brake/.test(name)) return "metal";
  return "satin";
}

// Tileable detail layers. Preserve the author's linear tint, metallic and
// roughness factors. Only albedo and emission are encoded for sRGB sampling.
function bakeFinish(doc: Document, finish: Finish, seed: number) {
  const size = finish === "paint" || finish === "carbon" ? 256 : 128;
  const count = size * size;
  const base = new Uint8Array(count * 3);
  const normal = new Uint8Array(count * 3);
  const orm = new Uint8Array(count * 3);
  const glow = finish === "lamp" ? new Uint8Array(count * 3) : null;
  const heights = new Float32Array(count);
  let rand = seed | 1;
  for (let i = 0; i < count; i++) {
    const x = i % size, y = Math.floor(i / size);
    rand = Math.imul(rand, 1664525) + 1013904223 | 0;
    const grain = (rand >>> 28) / 15;
    let shade = 240 + grain * 15, relief = grain * 0.034, polish = 230 + grain * 25;
    switch (finish) {
      case "paint": {
        // Hem channel at the edge of each panel and fine aluminium flakes.
        const lip = Math.min(x, size - x);
        shade = lip === 0 ? 128 : grain > 0.93 ? 255 : 235 + grain * 12;
        relief = lip === 0 ? -0.38 : grain * 0.016;
        polish = lip === 0 ? 255 : 195 + grain * 32;
        break;
      }
      case "carbon": {
        const u = (x + y) & 15, v = (x - y) & 15;
        const strand = ((u >> 3) ^ (v >> 3)) ? u & 7 : v & 7;
        shade = 140 + strand * 14;
        relief = strand * 0.026;
        polish = 196 + strand * 7;
        break;
      }
      case "rubber": {
        const cut = ((y + Math.abs((x & 31) - 16)) & 15) < 3;
        shade = cut ? 108 : 215 + grain * 30;
        relief = cut ? -0.42 : grain * 0.065;
        break;
      }
      case "glass":
        shade = 254; relief = grain * 0.002; polish = 206 + grain * 10; break;
      case "metal":
        relief = ((y * 29) & 7) * 0.008; shade = 230 + relief * 320; break;
      case "leather":
        relief = grain * 0.12; shade = 190 + grain * 58; break;
      case "lamp": {
        const prism = (x & 7) === 0 || (y & 15) === 0;
        relief = prism ? -0.15 : 0;
        glow!.fill(prism ? 90 : 238 + grain * 17, i * 3, i * 3 + 3);
        break;
      }
    }
    heights[i] = relief;
    base.fill(shade, i * 3, i * 3 + 3);
    orm[i * 3] = 255 + Math.min(0, relief) * 180;
    orm[i * 3 + 1] = polish;
    orm[i * 3 + 2] = finish === "rubber" || finish === "leather" ? 0 : 255;
  }
  const mask = size - 1;
  const h = (x: number, y: number) => heights[(y & mask) * size + (x & mask)]!;
  for (let i = 0; i < count; i++) {
    const x = i & mask, y = Math.floor(i / size);
    const dx = h(x - 1, y) - h(x + 1, y), dy = h(x, y + 1) - h(x, y - 1);
    const scale = 127 / Math.sqrt(dx * dx + dy * dy + 1);
    normal[i * 3] = Math.round(128 + dx * scale);
    normal[i * 3 + 1] = Math.round(128 + dy * scale);
    normal[i * 3 + 2] = Math.round(128 + scale);
  }
  const texture = (channel: string, pixels: Uint8Array): Texture =>
    doc.createTexture(`${finish}_${channel}`).setMimeType("image/png").setImage(encodeProceduralPng(size, size, pixels));
  return { base: texture("baseColor", base), normal: texture("normal", normal),
    orm: texture("ORM", orm), glow: glow && texture("emissive", glow) };
}

/** Only consume already scanned, embedded GLB bytes. No Python, paths or user code at this boundary. */
export async function bakeBlenderPbr(bytes: Uint8Array, seed: number): Promise<Buffer> {
  const { io } = await createConfiguredNodeIO(false);
  const doc = await readOptimizationDocument(io, bytes);
  validateOptimizationGeometry(doc);
  const root = doc.getRoot();
  let fallback: Material | undefined;
  for (const mesh of root.listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      if (!prim.getAttribute("TEXCOORD_0")) throw new Error("Missing Blender UVs for " + mesh.getName());
      if (!prim.getMaterial()) prim.setMaterial(fallback ??= doc.createMaterial("Satin").setMetallicFactor(0.08).setRoughnessFactor(0.55));
    }
  }
  const maps = new Map<Finish, ReturnType<typeof bakeFinish>>();
  for (const mat of root.listMaterials()) {
    const finish = surface(mat);
    const layer = maps.get(finish) ?? bakeFinish(doc, finish, seed);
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
