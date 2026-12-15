import { Document, Logger, NodeIO } from "@gltf-transform/core";
import { describe, expect, it } from "vitest";
import {
  bakeBlenderPbr,
  resolveBlenderPbrResolution,
  type BlenderPbrFinish,
} from "./blender-pbr-bake.js";
import { inspectEmbeddedGlbTextures } from "./glb.js";
import { createConfiguredNodeIO, readOptimizationDocument } from "./glb-wasm-optimizer.js";

async function buildMultiMaterialUvGlb(): Promise<Buffer> {
  const doc = new Document();
  doc.setLogger(new Logger(Logger.Verbosity.SILENT));
  const buf = doc.createBuffer("mesh");
  const pos = doc.createAccessor("POSITION").setType("VEC3").setArray(new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
  ])).setBuffer(buf);
  const norm = doc.createAccessor("NORMAL").setType("VEC3").setArray(new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ])).setBuffer(buf);
  const uv = doc.createAccessor("TEXCOORD_0").setType("VEC2").setArray(new Float32Array([
    0, 0,
    1, 0,
    0, 1,
  ])).setBuffer(buf);
  const idx = doc.createAccessor("indices").setType("SCALAR").setArray(new Uint16Array([0, 1, 2])).setBuffer(buf);

  const specs: Array<{ name: string; emissive?: [number, number, number] }> = [
    { name: "Chassis_Paint" },
    { name: "Carbon_Diffuser" },
    { name: "Brushed_Metal" },
    { name: "Seat_Leather" },
    { name: "Jacket_Fabric" },
    { name: "Tire_Rubber" },
    { name: "Canopy_Glass" },
    { name: "Headlight_Lamp", emissive: [1, 0.9, 0.7] },
    { name: "Trim_Satin" },
  ];

  const scene = doc.createScene("MainScene");
  doc.getRoot().setDefaultScene(scene);

  for (const spec of specs) {
    const mat = doc.createMaterial(spec.name).setBaseColorFactor([0.8, 0.8, 0.8, 1]);
    if (spec.emissive) mat.setEmissiveFactor(spec.emissive);
    const prim = doc.createPrimitive()
      .setAttribute("POSITION", pos)
      .setAttribute("NORMAL", norm)
      .setAttribute("TEXCOORD_0", uv)
      .setIndices(idx)
      .setMaterial(mat);
    const mesh = doc.createMesh(`Mesh_${spec.name}`).addPrimitive(prim);
    scene.addChild(doc.createNode(`Node_${spec.name}`).setMesh(mesh));
  }

  const out = await new NodeIO().writeBinary(doc);
  return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
}

describe("blender-pbr-bake high-resolution procedural PBR maps (L10)", () => {
  it("resolves 1024px primary / 512px secondary at LOD0 and steps down cleanly to 512px (LOD1) and 256px (LOD2)", () => {
    const primary: BlenderPbrFinish[] = ["paint", "carbon", "metal", "leather", "fabric"];
    const secondary: BlenderPbrFinish[] = ["rubber", "glass", "lamp", "satin"];

    for (const finish of primary) {
      expect(resolveBlenderPbrResolution(finish)).toBe(1024);
      expect(resolveBlenderPbrResolution(finish, "lod0")).toBe(1024);
      expect(resolveBlenderPbrResolution(finish, "lod1")).toBe(512);
      expect(resolveBlenderPbrResolution(finish, "lod2")).toBe(256);
    }
    for (const finish of secondary) {
      expect(resolveBlenderPbrResolution(finish)).toBe(512);
      expect(resolveBlenderPbrResolution(finish, "lod0")).toBe(512);
      expect(resolveBlenderPbrResolution(finish, "lod1")).toBe(512);
      expect(resolveBlenderPbrResolution(finish, "lod2")).toBe(256);
    }
  });

  it("bakes crisp 1024/512 PBR textures at LOD0 and steps down cleanly for LOD1/LOD2 within tight time and byte bounds", async () => {
    const raw = await buildMultiMaterialUvGlb();
    const { io } = await createConfiguredNodeIO(false);

    const t0 = performance.now();
    const bakedLod0 = await bakeBlenderPbr(raw, 4242);
    const lod0Ms = performance.now() - t0;

    // Should complete quickly and stay well under the 24 MiB hero GLB budget even with all 9 finishes
    expect(lod0Ms).toBeLessThan(10_000);
    expect(bakedLod0.byteLength).toBeLessThan(16 * 1024 * 1024);

    const doc0 = await readOptimizationDocument(io, bakedLod0);
    const mats0 = doc0.getRoot().listMaterials();
    expect(mats0).toHaveLength(9);
    for (const mat of mats0) {
      expect(mat.getBaseColorTexture()).toBeTruthy();
      expect(mat.getNormalTexture()).toBeTruthy();
      expect(mat.getMetallicRoughnessTexture()).toBeTruthy();
      expect(mat.getOcclusionTexture()).toBeTruthy();
    }
    expect(mats0.find((m) => m.getName() === "Headlight_Lamp")?.getEmissiveTexture()).toBeTruthy();

    const textures0 = inspectEmbeddedGlbTextures(bakedLod0);
    const dimsByName0 = new Map(
      doc0.getRoot().listTextures().map((tex, idx) => [tex.getName(), textures0[idx]!]),
    );
    // Primary close-up materials are 1024x1024; secondary materials are 512x512; zero 128px maps!
    for (const prefix of ["paint", "carbon", "metal", "leather", "fabric"]) {
      for (const ch of ["baseColor", "normal", "ORM"]) {
        const dim = dimsByName0.get(`${prefix}_${ch}`);
        expect(dim, `missing ${prefix}_${ch}`).toBeDefined();
        expect(dim!.width).toBe(1024);
        expect(dim!.height).toBe(1024);
      }
    }
    for (const prefix of ["rubber", "glass", "lamp", "satin"]) {
      for (const ch of ["baseColor", "normal", "ORM"]) {
        const dim = dimsByName0.get(`${prefix}_${ch}`);
        expect(dim, `missing ${prefix}_${ch}`).toBeDefined();
        expect(dim!.width).toBe(512);
        expect(dim!.height).toBe(512);
      }
    }
    expect(textures0.every((t) => t.width >= 512 && t.height >= 512)).toBe(true);

    // LOD1 caps cleanly at 512x512
    const bakedLod1 = await bakeBlenderPbr(raw, 4242, { lodLevel: "lod1" });
    const textures1 = inspectEmbeddedGlbTextures(bakedLod1);
    expect(textures1.length).toBe(textures0.length);
    expect(textures1.every((t) => t.width === 512 && t.height === 512)).toBe(true);

    // LOD2 caps cleanly at 256x256
    const bakedLod2 = await bakeBlenderPbr(raw, 4242, { lodLevel: "lod2" });
    const textures2 = inspectEmbeddedGlbTextures(bakedLod2);
    expect(textures2.length).toBe(textures0.length);
    expect(textures2.every((t) => t.width === 256 && t.height === 256)).toBe(true);
    expect(bakedLod2.byteLength).toBeLessThan(bakedLod1.byteLength);
    expect(bakedLod1.byteLength).toBeLessThan(bakedLod0.byteLength);
  });
});

it("preserves authored flat and vertex colors without UV0 and checks the texture's selected UV channel", async () => {
  const io = new NodeIO();
  const doc = await io.readBinary(await buildMultiMaterialUvGlb());
  const prim = doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
  const uv = prim.getAttribute("TEXCOORD_0")!;
  prim.setAttribute("TEXCOORD_0", null);
  const colors = doc.createAccessor().setType("VEC3").setArray(new Float32Array([1,0,0,0,1,0,0,0,1]))
    .setBuffer(doc.getRoot().listBuffers()[0]!);
  prim.setAttribute("COLOR_0", colors);
  const raw = await io.writeBinary(doc);
  for (const materialStyle of ["flat", "vertex-color"] as const) {
    const baked = await io.readBinary(await bakeBlenderPbr(raw, 42, { materialStyle }));
    expect(baked.getRoot().listTextures()).toHaveLength(0);
    expect(baked.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("COLOR_0")?.getArray()).toEqual(colors.getArray());
  }
  await expect(bakeBlenderPbr(raw, 42)).rejects.toThrow("TEXCOORD_0");
  const mat = prim.getMaterial()!;
  const tex = doc.createTexture().setMimeType("image/png").setImage(Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64"));
  mat.setBaseColorTexture(tex).getBaseColorTextureInfo()!.setTexCoord(1);
  await expect(bakeBlenderPbr(await io.writeBinary(doc), 42, { materialStyle: "flat" })).rejects.toThrow("TEXCOORD_1");
  prim.setAttribute("TEXCOORD_1", uv);
  const result = await io.readBinary(await bakeBlenderPbr(await io.writeBinary(doc), 42, { materialStyle: "flat" }));
  expect(result.getRoot().listTextures()).toHaveLength(1);
});
