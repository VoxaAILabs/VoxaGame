import { Document, NodeIO, type Primitive } from "@gltf-transform/core";
import { cloneDocument } from "@gltf-transform/functions";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { verifyAnimatedGlbReadback, verifyRiggedGlbEquivalence } from "./glb-deformation-equivalence.js";
import { createConfiguredNodeIO, optimizeGlbZeroBlender } from "./glb-wasm-optimizer.js";
import { buildAnimatedSkinnedHumanoidGlb } from "./humanoid-glb.fixture.js";

function animatedTriangle() {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const prim = doc.createPrimitive()
    .setAttribute("POSITION", doc.createAccessor("", buffer).setType("VEC3")
      .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 2, 0])))
    .setAttribute("TEXCOORD_0", doc.createAccessor("", buffer).setType("VEC2")
      .setArray(new Float32Array([0, 0, 1, 0, 0, 1])))
    .setIndices(doc.createAccessor("", buffer).setArray(new Uint16Array([0, 1, 2])))
    .setMaterial(doc.createMaterial("Red").setBaseColorFactor([1, 0, 0, 1]));
  doc.createMaterial("Blue").setBaseColorFactor([0, 0, 1, 1]);
  const node = doc.createNode("Rigid").setMesh(doc.createMesh().addPrimitive(prim));
  doc.createScene().addChild(node);
  const sampler = doc.createAnimationSampler().setInterpolation("LINEAR")
    .setInput(doc.createAccessor("", buffer).setArray(new Float32Array([0, 1])))
    .setOutput(doc.createAccessor("", buffer).setType("VEC3").setArray(new Float32Array([0, 0, 0, 0, 1, 0])));
  doc.createAnimation("Move").addSampler(sampler)
    .addChannel(doc.createAnimationChannel().setTargetNode(node).setTargetPath("translation").setSampler(sampler));
  return doc;
}

function rigid(doc: Document) {
  return doc.getRoot().listMeshes()[0]!.listPrimitives()[0]!;
}

function grid(cells: number) {
  const doc = animatedTriangle();
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let y = 0; y <= cells; y++) for (let x = 0; x <= cells; x++) {
    positions.push(x, y, 0);
    uvs.push(x / cells, y / cells);
    if (x && y) {
      const i = y * (cells + 1) + x;
      indices.push(i - cells - 2, i - cells - 1, i, i - cells - 2, i, i - 1);
    }
  }
  const prim = rigid(doc);
  prim.getAttribute("POSITION")!.setArray(new Float32Array(positions));
  prim.getAttribute("TEXCOORD_0")!.setArray(new Float32Array(uvs));
  prim.getIndices()!.setArray(new Uint16Array(indices));
  return doc;
}

describe("animated rigid primitive invariants", () => {
  const corruptions: [string, (prim: Primitive, doc: Document) => void, RegExp, number?][] = [
    ["red to blue", (p, d) => p.setMaterial(d.getRoot().listMaterials()[1]!), /material binding/],
    ["loss of a material", p => p.setMaterial(null), /material binding/],
    ["reversed winding", p => p.getIndices()!.setArray(new Uint16Array([0, 2, 1])), /topology or winding/],
    ["2 to 200 meters", p => p.getAttribute("POSITION")!.setElement(2, [0, 200, 0]), /position/, 198],
    ["triangles to line strip", p => p.setMode(3), /primitive mode/],
    ["removed UVs", p => p.setAttribute("TEXCOORD_0", null), /attribute set/],
    ["renamed UVs", p => p.setAttribute("TEXCOORD_1", p.getAttribute("TEXCOORD_0")).setAttribute("TEXCOORD_0", null), /TEXCOORD/],
    ["changed UVs", p => p.getAttribute("TEXCOORD_0")!.setElement(1, [0, 1]), /attributes/],
  ];
  it.each(corruptions)("rejects %s on a node-animated GLB", async (_, change, reason, error = 0) => {
    const io = new NodeIO();
    const bytes = await io.writeBinary(animatedTriangle());
    const source = await io.readBinary(bytes);
    const edited = await io.readBinary(bytes);
    change(rigid(edited), edited);
    const result = verifyRiggedGlbEquivalence(source, edited);
    expect(result.equivalent).toBe(false);
    expect(result.reasons.join()).toMatch(reason);
    expect(verifyRiggedGlbEquivalence(source, edited, { dracoCompressed: true }).equivalent).toBe(false);
    expect(result.summary.maxVertexPositionError).toBe(error);
  });

  it("accepts [1, 2, 0] and detects a material added to an unbound triangle", () => {
    const source = animatedTriangle();
    rigid(source).setMaterial(null);
    const derived = cloneDocument(source);
    rigid(derived).getIndices()!.setArray(new Uint16Array([1, 2, 0]));
    expect(verifyRiggedGlbEquivalence(source, derived).reasons).toEqual([]);
    rigid(derived).setMaterial(derived.getRoot().listMaterials()[0]!);
    expect(verifyRiggedGlbEquivalence(source, derived).reasons.join()).toMatch(/material binding/);
  });

  it("does not let an unused outlier hide a moved vertex when Draco drops the outlier", async () => {
    const source = animatedTriangle();
    rigid(source).getAttribute("POSITION")!.setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 2, 0, 1e12, -1e12, 0]));
    rigid(source).getAttribute("TEXCOORD_0")!.setArray(new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]));
    const { io } = await createConfiguredNodeIO(false);
    const result = await optimizeGlbZeroBlender(await io.writeBinary(source), { skipSimplify: true, draco: true });
    expect(result.dracoEncoded, result.warnings.join()).toBe(true);
    const derived = await io.readBinary(result.bytes);
    const positions = rigid(derived).getAttribute("POSITION")!;
    expect(positions.getCount()).toBe(3);
    expect(verifyRiggedGlbEquivalence(source, derived, { dracoCompressed: true }).reasons).toEqual([]);
    positions.setElement(2, [0, 200, 0]);
    expect(verifyRiggedGlbEquivalence(source, derived, { dracoCompressed: true }).reasons.join()).toMatch(/position/);
  });

  it("falls back to verified uncompressed geometry for ambiguous Draco matches", async () => {
    const source = grid(9);
    const positions = rigid(source).getAttribute("POSITION")!;
    // More than 64 distinct UVs in the same position bucket.
    for (let i = 0; i < 90; i++) positions.setElement(i, [(i % 10) * 1e-5, Math.floor(i / 10) * 1e-5, 0]);
    const io = new NodeIO();
    const result = await optimizeGlbZeroBlender(await io.writeBinary(source), { skipSimplify: true, draco: true });
    expect(result.dracoEncoded).toBe(false);
    expect(result.warnings.join()).toContain("ambiguous");
    expect(verifyRiggedGlbEquivalence(source, await io.readBinary(result.bytes)).reasons).toEqual([]);
  });

  it("accepts cyclic rotations and rejects reversing any one face across 64 seeded meshes", () => {
    for (let seed = 1; seed <= 64; seed++) {
      const source = grid(2 + seed % 7);
      const edited = cloneDocument(source);
      const faces = rigid(edited).getIndices()!.getArray()!;
      let state = seed;
      const random = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      for (let i = 0; i < faces.length; i += 3) {
        const shift = random() % 3;
        const abc = faces.slice(i, i + 3);
        for (let k = 0; k < 3; k++) faces[i + k] = abc[(k + shift) % 3]!;
      }
      const check = () => verifyRiggedGlbEquivalence(source, edited, { dracoCompressed: seed % 2 === 0 });
      expect(check().reasons, `rotation seed ${seed}`).toEqual([]);
      const i = 3 * (random() % (faces.length / 3));
      [faces[i], faces[i + 1]] = [faces[i + 1]!, faces[i]!];
      expect(check().reasons.join(), `winding seed ${seed}`).toMatch(/winding/);
    }
  });

  it.each([false, true])("permits real rigid simplification with Draco enabled = %s", async draco => {
    const { io } = await createConfiguredNodeIO(false);
    const source = grid(16);
    const result = await optimizeGlbZeroBlender(await io.writeBinary(source), {
      forceSimplify: true, targetPolycount: 100, draco, targetHeightMeters: 2,
    });
    expect(result.simplified).toBe(true);
    expect(result.dracoEncoded, result.warnings.join()).toBe(draco);
    expect(result.rigEquivalence?.reasons).toEqual([]);
    const decoded = await io.readBinary(result.bytes);
    const prim = rigid(decoded);
    expect(prim.getMaterial()?.getName()).toBe("Red");
    expect(prim.listSemantics()).toContain("TEXCOORD_0");
    expect(prim.getMode()).toBe(4);
    expect(prim.getIndices()!.getCount()).toBe(result.outputTriangles * 3);
    expect(result.outputTriangles).toBeGreaterThan(0);
    expect(result.outputTriangles).toBeLessThan(512);
    expect(decoded.getRoot().listAnimations()[0]!.listSamplers()[0]!.getOutput()!.getElement(1, [])).toEqual([0, 1, 0]);
  });

  it("keeps original bindings and tracks while checking winding against the simplified mesh", () => {
    const original = grid(4);
    const simplified = grid(2);
    const check = (decoded: Document) => verifyAnimatedGlbReadback(original, decoded, { dracoCompressed: true }, simplified);
    expect(check(cloneDocument(simplified)).reasons).toEqual([]);
    const flipped = cloneDocument(simplified);
    const indices = rigid(flipped).getIndices()!;
    const a = indices.getScalar(0);
    indices.setScalar(0, indices.getScalar(1)).setScalar(1, a);
    expect(check(flipped).reasons.join()).toMatch(/winding/);
    rigid(simplified).setMaterial(null).setMode(3).setAttribute("TEXCOORD_0", null);
    simplified.getRoot().listAnimations()[0]!.listSamplers()[0]!.getOutput()!.setElement(1, [10, 0, 0]);
    const reasons = check(cloneDocument(simplified)).reasons.join();
    for (const pattern of [/material binding/, /primitive mode/, /attribute set/, /keyframe values/]) expect(reasons).toMatch(pattern);
  });

  it("handles a weld that renumbers vertices without reducing the triangle count", async () => {
    const doc = animatedTriangle();
    rigid(doc).getIndices()!.setArray(new Uint16Array([2, 0, 1]));
    const result = await optimizeGlbZeroBlender(await new NodeIO().writeBinary(doc), { forceSimplify: true, draco: false });
    expect(result.simplified).toBe(false);
    expect(result.rigEquivalence?.reasons).toEqual([]);
    const prim = rigid(await new NodeIO().readBinary(result.bytes));
    expect(prim.getAttribute("POSITION")!.getElement(0, [])).toEqual([0, 2, 0]);
  });

  it("protects the rigid attachment alongside a skinned morph mesh", async () => {
    const { io } = await createConfiguredNodeIO(false);
    const source = await io.readBinary(buildAnimatedSkinnedHumanoidGlb({ includeMorphTarget: true }));
    const buffer = source.getRoot().listBuffers()[0]!;
    const prop = source.createPrimitive().setMaterial(source.createMaterial("Prop"))
      .setAttribute("POSITION", source.createAccessor("", buffer).setType("VEC3")
        .setArray(new Float32Array([0, 0, 0, 1, 0, 0, 0, 2, 0])));
    source.getRoot().listSkins()[0]!.listJoints()[1]!.addChild(source.createNode("Prop")
      .setMesh(source.createMesh("Prop").addPrimitive(prop)));
    const result = await optimizeGlbZeroBlender(await io.writeBinary(source), { forceSimplify: true, draco: true });
    expect(result.simplified).toBe(false);
    expect(result.rigEquivalence?.summary).toMatchObject({ morphTargetCount: 1, skinCount: 1 });
    const edited = await io.readBinary(result.bytes);
    const check = () => verifyRiggedGlbEquivalence(source, edited, { dracoCompressed: result.dracoEncoded });
    expect(check().reasons).toEqual([]);
    const attachment = edited.getRoot().listMeshes().find(mesh => mesh.getName() === "Prop")!.listPrimitives()[0]!;
    attachment.setMaterial(null);
    attachment.getAttribute("POSITION")!.setElement(1, [0, 200, 0]);
    expect(check().reasons.join()).toMatch(/material binding/);
    expect(check().reasons.join()).toMatch(/position/);
  });

  it("allows texture transcoding while preserving the material binding", async () => {
    const doc = animatedTriangle();
    const png = await sharp({ create: { width: 128, height: 128, channels: 3, background: "red" } }).png().toBuffer();
    rigid(doc).getMaterial()!.setBaseColorTexture(doc.createTexture().setMimeType("image/png").setImage(png));
    const result = await optimizeGlbZeroBlender(await new NodeIO().writeBinary(doc), { maxTextureDimension: 64, draco: true });
    expect(result.texturesEncodedWebp).toBe(1);
    expect(result.dracoEncoded).toBe(true);
    expect(result.rigEquivalence?.reasons).toEqual([]);
  });
});
