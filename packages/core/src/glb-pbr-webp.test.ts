import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { KHRMaterialsClearcoat } from "@gltf-transform/extensions";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { inspectGlbBufferAsync } from "./glb.js";
import { processActorGlbInWorkspace } from "./actor-pipeline.js";
import { buildMultiLodGlbSet, createConfiguredNodeIO, optimizeGlbZeroBlender, type DataTextureMode } from "./glb-wasm-optimizer.js";
import { validateAssetOrientationContract } from "./asset-orientation.js";

// Unit normals over a wavy surface and three independent material channels,
// with deterministic fine grain. Nonconstant alpha catches premultiplication bugs.
async function texturedGlb(size: number, sharpEdges = false) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const normal = Buffer.alloc(size * size * 4);
  const orm = Buffer.alloc(normal.length);
  const color = Buffer.alloc(normal.length);
  let seed = 123;
  const noise = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32 - 0.5);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const i = 4 * (y * size + x);
      const u = x / size, v = y / size;
      const sign = ((x + y) & 1) ? 1 : -1;
      const nx = sharpEdges ? sign * 0.8 : 0.46 * Math.sin(32 * u + 8 * v) + 0.036 * noise();
      const ny = 0.38 * Math.cos(27 * v - 12 * u) + 0.036 * noise();
      normal[i] = Math.round(127.5 * (1 + nx));
      normal[i + 1] = Math.round(127.5 * (1 + ny));
      normal[i + 2] = Math.round(127.5 * (1 + Math.sqrt(1 - nx * nx - ny * ny)));
      orm[i] = 184 + 45 * Math.sin(18 * u) + 8 * noise();
      orm[i + 1] = sharpEdges ? 128 + sign * 120 : 83 + 65 * Math.cos(25 * v) + 9 * noise();
      orm[i + 2] = sharpEdges ? 128 - sign * 120 : 142 + 92 * Math.sin(19 * (u + v)) + 9 * noise();
      color[i] = 30 + 180 * u;
      color[i + 1] = 100 + 100 * v;
      color[i + 2] = 127 + 30 * noise();
      normal[i + 3] = sharpEdges ? x % 256 : 96 + 159 * u;
      orm[i + 3] = sharpEdges ? y % 256 : 64 + 191 * v;
      color[i + 3] = x % 256;
    }
  }
  async function texture(pixels: Buffer) {
    const bytes = await sharp(pixels, { raw: { width: size, height: size, channels: 4 } })
      .png({ compressionLevel: 1, adaptiveFiltering: true }).toBuffer();
    return doc.createTexture().setImage(bytes).setMimeType("image/png");
  }
  const packed = await texture(orm);
  const material = doc.createMaterial()
    .setMetallicRoughnessTexture(packed).setOcclusionTexture(packed)
    .setBaseColorTexture(await texture(color)).setAlphaMode("BLEND")
    .setNormalTexture(await texture(normal));
  const primitive = doc.createPrimitive().setMaterial(material)
    .setAttribute("POSITION", doc.createAccessor("", buffer).setType("VEC3").setArray(new Float32Array([0, 0, 0, 2, 0, 0, 0, 1, 1])))
    .setAttribute("TEXCOORD_0", doc.createAccessor("", buffer).setType("VEC2").setArray(new Float32Array([0, 0, 1, 0, 0, 1])))
    .setIndices(doc.createAccessor("", buffer).setArray(new Uint16Array([0, 1, 2])));
  doc.createScene().addChild(doc.createNode().setMesh(doc.createMesh().addPrimitive(primitive)));
  return new NodeIO().writeBinary(doc);
}

async function maps(bytes: Uint8Array) {
  const { io } = await createConfiguredNodeIO(false);
  const doc = await io.readBinary(bytes);
  const material = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getMaterial()!;
  expect(material.getOcclusionTexture()).toBe(material.getMetallicRoughnessTexture());
  return {
    normal: Buffer.from(material.getNormalTexture()!.getImage()!),
    orm: Buffer.from(material.getMetallicRoughnessTexture()!.getImage()!),
    color: Buffer.from(material.getBaseColorTexture()!.getImage()!),
  };
}

async function errors(before: Buffer, after: Buffer, map: "normal" | "orm") {
  const rgba = (bytes: Buffer) => sharp(bytes).ensureAlpha().raw().toBuffer();
  const a = await rgba(before), b = await rgba(after);
  expect(b.length).toEqual(a.length);
  let sum = 0, maxDegrees = 0, alphaChanges = 0;
  const channels = [0, 0, 0];
  for (let i = 0; i < a.length; i += 4) {
    if (a[i + 3] !== b[i + 3]) alphaChanges++;
    if (map === "orm") {
      for (let c = 0; c < 3; c++) channels[c] = channels[c]! + ((a[i + c]! - b[i + c]!) / 255) ** 2;
      continue;
    }
    // Independent angle calculation via the chord between unit vectors.
    const x = 2 * a[i]! - 255, y = 2 * a[i + 1]! - 255, z = 2 * a[i + 2]! - 255;
    const u = 2 * b[i]! - 255, v = 2 * b[i + 1]! - 255, w = 2 * b[i + 2]! - 255;
    const p = Math.hypot(x, y, z), q = Math.hypot(u, v, w);
    const chord = Math.hypot(x / p - u / q, y / p - v / q, z / p - w / q);
    const angle = 2 * Math.asin(Math.min(1, chord / 2)) * 180 / Math.PI;
    sum += angle ** 2;
    maxDegrees = Math.max(maxDegrees, angle);
  }
  const rms = (n: number) => Math.sqrt(n / (a.length / 4));
  return { alphaChanges, rmsDegrees: rms(sum), maxDegrees, channels: channels.map(rms) };
}

describe("PBR data texture WebP policy", () => {
  it.each([512, 2048])("reduces the complete Draco GLB at %i px within measured channel budgets", async dimension => {
    const source = await texturedGlb(dimension === 512 ? 1024 : 2304);
    const options = { maxTextureDimension: dimension, draco: true, requireDraco: true };
    const lossless = await optimizeGlbZeroBlender(source, { ...options, dataTextureMode: "lossless" });
    const compact = await optimizeGlbZeroBlender(source, { ...options, dataTextureMode: "high-quality" });
    if (dimension === 512) {
      const original = await optimizeGlbZeroBlender(source, options);
      expect(Buffer.from(original.bytes).equals(lossless.bytes)).toBe(true);
    }
    for (const result of [lossless, compact]) {
      expect(result.warnings).toEqual([]);
      expect(result.dracoCoverage.fullCoverage).toBe(true);
      expect(result.texturesResized).toBe(3);
      expect(result.texturesEncodedWebp).toBe(3);
      expect(result.textures.every(t => t.width === dimension && t.height === dimension && t.mimeType === "image/webp")).toBe(true);
      expect(await inspectGlbBufferAsync(result.bytes, { strictGeometry: { maxTriangles: 2, maxVertices: 6 } }))
        .toMatchObject({ valid: true, geometryVerified: true, triangleCount: 1 });
    }
    const before = await maps(lossless.bytes), after = await maps(compact.bytes);
    const { alphaChanges, rmsDegrees, maxDegrees } = await errors(before.normal, after.normal, "normal");
    const { alphaChanges: ormAlphaChanges, channels } = await errors(before.orm, after.orm, "orm");
    const savedPercent = 100 * (1 - compact.bytes.length / lossless.bytes.length);
    console.info({ dimension, glb: [lossless.bytes.length, compact.bytes.length], savedPercent,
      normal: [before.normal.length, after.normal.length], rmsDegrees, maxDegrees, alphaChanges,
      orm: [before.orm.length, after.orm.length], channels, ormAlphaChanges, color: after.color.length });
    expect(after.color.equals(before.color)).toBe(true);
    expect(alphaChanges + ormAlphaChanges).toBe(0);
    expect(rmsDegrees).toBeLessThan(1);
    expect(maxDegrees).toBeLessThan(5);
    for (const rms of channels) expect(rms).toBeLessThan(0.015);
    expect(after.normal.length).toBeLessThan(before.normal.length * 0.5);
    expect(after.orm.length).toBeLessThan(before.orm.length * 0.5);
    expect(savedPercent).toBeGreaterThan(50);
  }, 120_000);

  it("keeps the default lossless and rejects high-frequency chroma damage", async () => {
    const source = await texturedGlb(256, true);
    const optimize = (dataTextureMode?: DataTextureMode) => optimizeGlbZeroBlender(source, { draco: false, dataTextureMode });
    const baseline = await optimizeGlbZeroBlender(source, { draco: false });
    const lossless = await optimize("lossless");
    expect(Buffer.from(lossless.bytes).equals(baseline.bytes)).toBe(true);
    const compact = await optimize("high-quality");
    const before = await maps(lossless.bytes), after = await maps(compact.bytes);
    const original = await maps(source);
    for (const key of ["normal", "orm"] as const) {
      const pixels = (bytes: Buffer) => sharp(bytes).ensureAlpha().raw().toBuffer();
      expect((await pixels(before[key])).equals(await pixels(original[key]))).toBe(true);
    }
    const normal = await errors(before.normal, after.normal, "normal");
    const orm = await errors(before.orm, after.orm, "orm");
    expect(normal.rmsDegrees).toBeLessThan(1);
    expect(normal.maxDegrees).toBeLessThan(2);
    for (const rms of orm.channels) expect(rms).toBeLessThan(0.015);
    expect(normal.alphaChanges + orm.alphaChanges).toBe(0);
    await expect(optimize("invalid" as DataTextureMode)).rejects.toThrow(/dataTextureMode/);
  });

  it("keeps mixed-use and extension textures lossless and honors explicit preserve", async () => {
    const io = new NodeIO().registerExtensions([KHRMaterialsClearcoat]);
    const doc = await io.readBinary(await texturedGlb(256));
    const material = doc.getRoot().listMaterials()[0]!;
    const clearcoat = doc.createExtension(KHRMaterialsClearcoat).createClearcoat()
      .setClearcoatNormalTexture(material.getNormalTexture());
    material.setExtension("KHR_materials_clearcoat", clearcoat);
    material.setEmissiveTexture(material.getMetallicRoughnessTexture());
    const source = await io.writeBinary(doc);
    const options = { maxTextureDimension: 128, draco: false };
    const baseline = await optimizeGlbZeroBlender(source, options);
    const compact = await optimizeGlbZeroBlender(source, { ...options, dataTextureMode: "high-quality" });
    expect(baseline.texturesEncodedWebp).toBe(3);
    expect(Buffer.from(compact.bytes).equals(baseline.bytes)).toBe(true);
    const preserved = await optimizeGlbZeroBlender(source, {
      ...options, textureEncoding: "preserve", dataTextureMode: "high-quality",
    });
    expect(preserved.texturesResized).toBe(3);
    expect(preserved.texturesEncodedWebp).toBe(0);
  });

  it("carries the opt-in through WASM asset preparation and LOD generation without rewriting the source", async () => {
    const source = await texturedGlb(512);
    const workspaceDir = await mkdtemp(join(tmpdir(), "pm-pbr-"));
    try {
      await writeFile(join(workspaceDir, "source.glb"), source);
      const options = { maxTextureDimension: 256, dataTextureMode: "high-quality", draco: true } as const;
      const prepared = await processActorGlbInWorkspace({
        ...options, workspaceDir, inputRelPath: "source.glb", outputRelPath: "prepared.glb",
        role: "environment_prop", targetHeightMeters: 1, preferWasm: true,
      });
      const [lod] = (await buildMultiLodGlbSet(source, { ...options, previewOnly: true })).tiers;
      const compact = await optimizeGlbZeroBlender(source, options);
      const baseline = await optimizeGlbZeroBlender(source, { ...options, dataTextureMode: "lossless" });
      expect(compact.outputBytes).toBeLessThan(baseline.outputBytes);
      expect(prepared.metrics.textures).toEqual(compact.textures);
      expect((await readFile(join(workspaceDir, "source.glb"))).equals(source)).toBe(true);
      expect(lod!.textureHashes).toEqual(Object.fromEntries(compact.textures.map(t => [`tex_${t.imageIndex}`, t.sha256])));
      const boundsMeters = lod!.boundsMeters;
      const { canonicalBoundsMeters } = validateAssetOrientationContract({
        rawForwardAxis: "+X", yawToMinusZRadians: Math.PI / 2, yawApplied: false, boundsMeters,
      });
      // Preserve the exact post-Draco dimensions, including quantization offsets.
      const { min, max } = boundsMeters;
      expect(canonicalBoundsMeters.size).toEqual([max[2] - min[2], max[1] - min[1], max[0] - min[0]]);
      expect(canonicalBoundsMeters.size).toEqual([expect.closeTo(1, 4), expect.closeTo(1, 4), 2]);
      const repeat = await optimizeGlbZeroBlender(compact.bytes, options);
      expect(repeat.texturesEncodedWebp).toBe(0);
      expect(repeat.textures).toEqual(compact.textures);
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });
});
