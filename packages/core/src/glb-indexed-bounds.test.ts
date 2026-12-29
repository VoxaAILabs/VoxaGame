import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { KHRDracoMeshCompression } from "@gltf-transform/extensions";
import { describe, expect, it } from "vitest";
import { getDracoDecoderModule, inspectGlbBufferAsync, inspectGlbFile, readGlbDocument } from "./glb.js";
import { referencedVertexMask } from "./glb-indexed-bounds.js";
import { extractGlbBinSha256, normalizeDracoGlbViaJsonRootTrs, optimizeGlbZeroBlender } from "./glb-wasm-optimizer.js";
import { withGlbFixtureDocument } from "./test-fixtures.js";

const strict = { strictGeometry: { maxTriangles: 100, maxVertices: 300 } };
const normalize = { groundAndCenter: true, targetHeightMeters: 2, skipSimplify: true };
const triangle = [0, 0, 0, 1, 0, 0, 0, 2, 0];
const visible = { geometryVerified: true, pivotGrounded: true, heightMeters: 2 };

function fixture(values = [...triangle, 100, -100, 0], draws: (number[] | null)[] = [[0, 1, 2]]) {
  const doc = new Document();
  const buffer = doc.createBuffer();
  const positions = doc.createAccessor("", buffer).setType("VEC3").setArray(new Float32Array(values));
  const mesh = doc.createMesh();
  for (const draw of draws) {
    const prim = doc.createPrimitive().setAttribute("POSITION", positions);
    if (draw) prim.setIndices(doc.createAccessor("", buffer).setArray(new Uint16Array(draw)));
    mesh.addPrimitive(prim);
  }
  const node = doc.createNode().setMesh(mesh);
  const scene = doc.createScene().addChild(node);
  return { doc, buffer, mesh, node, scene };
}

async function pack(doc: Document) {
  return Buffer.from(await new NodeIO().writeBinary(doc));
}

// Read the draw with the stock glTF Transform extension, independently of the
// inspector, its metadata bounds and the optimizer's custom Draco reader.
async function drawnY(bytes: Uint8Array) {
  const io = new NodeIO().registerExtensions([KHRDracoMeshCompression])
    .registerDependencies({ "draco3d.decoder": await getDracoDecoderModule() });
  const doc = await io.readBinary(bytes);
  const ys: number[] = [];
  doc.getRoot().listScenes()[0]!.traverse(node => {
    const m = node.getWorldMatrix();
    for (const prim of node.getMesh()?.listPrimitives() ?? []) {
      const positions = prim.getAttribute("POSITION")!;
      const indices = prim.getIndices();
      for (let i = 0; i < (indices?.getCount() ?? positions.getCount()); i++) {
        const v = positions.getElement(indices ? indices.getScalar(i) : i, []);
        ys.push(m[1] * v[0]! + m[5] * v[1]! + m[9] * v[2]! + m[13]);
      }
    }
  });
  return [Math.min(...ys), Math.max(...ys)];
}

async function checkOutput(input: Uint8Array, draco: boolean, label: string) {
  const result = await optimizeGlbZeroBlender(input, { ...normalize, draco, requireDraco: draco });
  expect(result.dracoEncoded, label).toBe(draco);
  if (draco) expect(result.dracoCoverage.fullCoverage, label).toBe(true);
  expect(await drawnY(result.bytes), label).toEqual([0, 2]);
  for (const options of [undefined, strict]) {
    const report = await inspectGlbBufferAsync(result.bytes, options);
    expect(report, label).toMatchObject(visible);
    expect([report.bounds!.min[1], report.bounds!.max[1]], label).toEqual([0, 2]);
  }
  return result.bytes;
}

describe("referenced vertex bounds", () => {
  it("keeps the visible triangle two meters tall through file, buffer, root TRS and real Draco reads", async () => {
    const input = await pack(fixture().doc);
    const report = await inspectGlbBufferAsync(input);
    expect(report).toMatchObject({ ...visible, vertexCount: 4, bounds: { min: [0, 0, 0], max: [1, 2, 0] } });
    expect(await inspectGlbBufferAsync(input, strict)).toEqual(report);
    const dir = await mkdtemp(join(tmpdir(), "indexed-bounds-"));
    try {
      const file = join(dir, "outlier.glb");
      await writeFile(file, input);
      expect(await inspectGlbFile(file)).toEqual(report);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const plain = await checkOutput(input, false, "plain");
    const draco = await checkOutput(input, true, "Draco");
    for (const bytes of [input, plain, draco]) {
      const root = normalizeDracoGlbViaJsonRootTrs(bytes, normalize);
      expect(root.applied).toBe(true);
      expect(extractGlbBinSha256(root.bytes)).toEqual(extractGlbBinSha256(bytes));
      expect(await drawnY(root.bytes)).toEqual([0, 2]);
      expect(await inspectGlbBufferAsync(root.bytes)).toMatchObject({
        ...visible, bounds: { min: [-0.5, 0, 0], max: [0.5, 2, 0] },
      });
    }
  });

  it("normalizes from full-precision referenced bounds even with a serialized inspection", async () => {
    const input = await pack(fixture([0, 0.00004, 0, 0.001, 0.00004, 0, 0, 0.00206, 0, 100, -100, 0]).doc);
    const encoded = await optimizeGlbZeroBlender(input, { draco: true, requireDraco: true });
    for (const bytes of [input, encoded.bytes]) {
      const report = await inspectGlbBufferAsync(bytes);
      expect(report.bounds?.max[1]).toBe(0.0021);
      for (const inspection of [report, structuredClone(report)]) {
        const result = normalizeDracoGlbViaJsonRootTrs(bytes, { ...normalize, inspection });
        expect(result.applied).toBe(true);
        expect(extractGlbBinSha256(result.bytes)).toEqual(extractGlbBinSha256(bytes));
        const [min, max] = await drawnY(result.bytes);
        expect(min).toBeCloseTo(0, 12);
        expect(max).toBeCloseTo(2, 12);
        expect(await inspectGlbBufferAsync(result.bytes)).toMatchObject(visible);
      }
    }
  });

  it("ignores arbitrary finite float32 outliers inserted at any vertex slot across 48 seeds", async () => {
    for (let seed = 1; seed <= 48; seed++) {
      let state = seed;
      const random = () => state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const bits = new Uint32Array(1);
      const floats = new Float32Array(bits.buffer);
      const finite = () => {
        do { bits[0] = random(); } while (!Number.isFinite(floats[0]));
        return floats[0]!;
      };
      const vertices = [...triangle];
      let draw = [0, 1, 2];
      const count = 1 + random() % 8;
      for (let i = 0; i < count; i++) {
        const slot = random() % (vertices.length / 3 + 1);
        vertices.splice(3 * slot, 0, finite(), finite(), finite());
        draw = draw.map(v => v >= slot ? v + 1 : v);
      }
      const { doc, mesh, node } = fixture(vertices, [draw]);
      const IndexArray = [Uint8Array, Uint16Array, Uint32Array][seed % 3]!;
      mesh.listPrimitives()[0]!.getIndices()!.setArray(new IndexArray(draw));
      node.setTranslation([seed, -seed, seed]).setScale([2, 2, 2]);
      const input = await pack(doc);
      for (const draco of [false, true]) await checkOutput(input, draco, `seed ${seed}, Draco ${draco}`);
    }
  });

  it("unions different draws sharing one POSITION without including their unused tail", async () => {
    const { doc } = fixture([...triangle, 1, 4, 0, 100, -100, 0], [[0, 1, 2], [1, 3, 2]]);
    const bytes = await pack(doc);
    const { doc: json } = readGlbDocument(bytes);
    const [a, b] = (json.meshes as { primitives: { attributes: { POSITION: number } }[] }[])[0]!.primitives;
    expect(a!.attributes.POSITION).toBe(b!.attributes.POSITION);
    expect(await inspectGlbBufferAsync(bytes)).toMatchObject({ vertexCount: 10, heightMeters: 4, pivotGrounded: true });
    for (const draco of [false, true]) await checkOutput(bytes, draco, "shared POSITION");
  });

  it("includes every non-indexed vertex and normalizes the transformed draw", async () => {
    const { doc, node } = fixture(triangle, [null]);
    node.setTranslation([0, 10, 0]).setScale([1, -2, 1]);
    const input = await pack(doc);
    expect(await inspectGlbBufferAsync(input)).toMatchObject({ heightMeters: 4, bounds: { min: [0, 6, 0], max: [1, 10, 0] } });
    for (const draco of [false, true]) await checkOutput(input, draco, "non-indexed");
  });

  it.each([false, true])("selects after default morph deformation with skin enabled = %s", async skinned => {
    const { doc, buffer, mesh, scene, node } = fixture();
    const prim = mesh.listPrimitives()[0]!;
    mesh.setWeights([0.5]);
    prim.addTarget(doc.createPrimitiveTarget().setAttribute("POSITION", doc.createAccessor("", buffer)
      .setType("VEC3").setArray(new Float32Array([0, 0, 0, 0, 0, 0, 0, 4, 0, 0, -200, 0]))));
    if (skinned) {
      const joint = doc.createNode("Joint").setTranslation([0, 3, 0]);
      scene.addChild(joint);
      node.setSkin(doc.createSkin().addJoint(joint));
      prim.setAttribute("JOINTS_0", doc.createAccessor("", buffer).setType("VEC4").setArray(new Uint8Array(16)));
      prim.setAttribute("WEIGHTS_0", doc.createAccessor("", buffer).setType("VEC4")
        .setArray(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])));
    }
    const input = await pack(doc);
    for (const options of [undefined, strict]) {
      const report = await inspectGlbBufferAsync(input, options);
      expect(report.heightMeters).toBe(4);
      expect(report.bounds!.min[1]).toBe(skinned ? 3 : 0);
    }
    for (const draco of [false, true]) {
      const result = await optimizeGlbZeroBlender(input, { ...normalize, draco });
      expect(result.rigEquivalence?.reasons).toEqual([]);
      expect(result.dracoEncoded, result.warnings.join()).toBe(draco);
      expect(await inspectGlbBufferAsync(result.bytes, strict)).toMatchObject(visible);
    }
    if (skinned) {
      prim.getAttribute("WEIGHTS_0")!.setElement(3, [0, 0, 0, 0]);
      const invalid = await pack(doc);
      await expect(inspectGlbBufferAsync(invalid, strict)).rejects.toThrow(/skinning/);
      await expect(optimizeGlbZeroBlender(invalid, normalize)).rejects.toThrow(/weights/);
    }
  });

  it.each(["unbacked", "normalized", "non-scalar"])("withholds scene bounds if one draw has %s indices", async issue => {
    const input = await pack(fixture([...triangle, 0, 3, 0], [[0, 1, 2], [1, 3, 2]]).doc);
    const missing = withGlbFixtureDocument(input, doc => {
      const second = doc.meshes[0].primitives[1];
      const acc = doc.accessors[second.indices];
      if (issue === "unbacked") delete acc.bufferView;
      else if (issue === "normalized") acc.normalized = true;
      else acc.type = "VEC2";
    });
    expect(await inspectGlbBufferAsync(missing)).toMatchObject({
      geometryVerified: false, bounds: null, heightMeters: null, pivotGrounded: false,
    });
    expect(normalizeDracoGlbViaJsonRootTrs(missing, normalize).applied).toBe(false);
    await expect(inspectGlbBufferAsync(missing, strict)).rejects.toThrow(/indices/);
    await expect(optimizeGlbZeroBlender(missing, normalize)).rejects.toThrow(/indices|accessor buffer range/);
  });

  it("rejects out-of-range indices before any bounds or compression work", async () => {
    const input = await pack(fixture(triangle, [[0, 1, 3]]).doc);
    for (const options of [undefined, strict]) await expect(inspectGlbBufferAsync(input, options)).rejects.toThrow(/missing vertex/);
    await expect(optimizeGlbZeroBlender(input, normalize)).rejects.toThrow(/indices/);
  });

  it.each([NaN, Infinity, -Infinity])("rejects non-finite unused positions (%s)", async invalid => {
    const input = withGlbFixtureDocument(await pack(fixture().doc), (json, bin) => {
      const acc = json.accessors[json.meshes[0].primitives[0].attributes.POSITION];
      const view = json.bufferViews[acc.bufferView];
      bin.writeFloatLE(invalid, (view.byteOffset ?? 0) + (acc.byteOffset ?? 0) + 3 * (view.byteStride ?? 12));
    });
    for (const options of [undefined, strict]) await expect(inspectGlbBufferAsync(input, options)).rejects.toThrow(/non-finite/i);
    await expect(optimizeGlbZeroBlender(input, normalize)).rejects.toThrow(/vertex attribute/);
  });

  it("charges stored vertices to the budget and checks cancellation during index traversal", async () => {
    const bytes = await pack(fixture().doc);
    await expect(inspectGlbBufferAsync(bytes, { strictGeometry: { maxTriangles: 1, maxVertices: 3 } })).rejects.toThrow(/budget/);
    expect(() => referencedVertexMask(2 ** 32, { count: 3, read: () => 0 })).toThrow(/oversized/);
    const abort = new AbortController();
    expect(() => referencedVertexMask(3, { count: 8192, read(i) {
      if (i === 100) abort.abort(new Error("cancelled draw"));
      return i % 3;
    } }, abort.signal)).toThrow("cancelled draw");
  });
});
