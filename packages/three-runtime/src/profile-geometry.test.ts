import { expect, it } from "vitest";
import * as T from "three";
import { createSocketFollower, createProfileGeometry, createProceduralSculptBuilder, type SculptLoftRingSpec } from "./index.js";

const rows: SculptLoftRingSpec[] = [[0, 0.3, 0.14], [0.05, 0.34, 0.17], [1, 0.22, 0.15, 0.08, -0.05], [1.04, 0.2, 0.14, 0.08, -0.05]];
it.each([true, false])("has outward windings, nonzero areas, continuous side normals and planar caps descending=%s", reverse => {
  const g = createProfileGeometry(reverse ? [...rows].reverse() : rows, { sides: 16, power: [2, 3, 5, 5] });
  const p = g.getAttribute("position"), n = g.getAttribute("normal"), uv = g.getAttribute("uv");
  const vec = (i: number, attr = p) => new T.Vector3().fromBufferAttribute(attr, i);
  for (let i = 0; i < 68; i += 17) {
    expect(vec(i).distanceTo(vec(i + 16))).toBe(0);
    expect(vec(i, n).distanceTo(vec(i + 16, n))).toBeLessThan(1e-7);
    expect([uv.getX(i), uv.getX(i + 16)]).toEqual([0, 1]);
  }
  let volume = 0;
  const edges = new Map<string, number>();
  for (let i = 0; i < g.index!.count; i += 3) {
    const ids = [0, 1, 2].map(k => g.index!.getX(i + k));
    const [a, b, c] = ids.map(j => vec(j)) as [T.Vector3, T.Vector3, T.Vector3];
    const face = new T.Vector3().subVectors(b, a).cross(c.clone().sub(a));
    expect(face.length()).toBeGreaterThan(1e-10);
    volume += face.dot(a) / 6;
    for (const [j, k] of ids.entries()) {
      const key = [vec(k).toArray().join(), vec(ids[(j + 1) % 3]!).toArray().join()].sort().join("/");
      edges.set(key, (edges.get(key) ?? 0) + 1);
      expect(vec(k, n).length()).toBeCloseTo(1, 6);
      expect(vec(k, n).dot(face)).toBeGreaterThan(0);
      if (k >= 68) expect(Math.abs(n.getY(k))).toBe(1);
    }
  }
  expect(volume).toBeGreaterThan(0);
  expect(new Set(edges.values())).toEqual(new Set([2]));
  g.computeTangents();
  expect(g.getAttribute("tangent").array.every(Number.isFinite)).toBe(true);
});

it("bounds refinement by the caller's budget, keeps intentional facets and rejects collapsed stations", () => {
  const base = { sides: 4, maxSides: 18, capStart: false, capEnd: false };
  expect(createProfileGeometry(rows, base).index!.count).toBe(4 * 6 * 3);
  expect(createProfileGeometry(rows, { ...base, maxChordError: 0.00001 }).index!.count).toBe(18 * 6 * 3);
  for (const bad of [[[1, 1], [1, 1]], [[0, 1], [1, 0]], [[0, 1], [1, NaN]], [[1e9, 1], [1e9 + 1, 1]]] as const) {
    expect(() => createProfileGeometry(bad)).toThrow(RangeError);
  }
  const n = createProfileGeometry([[0, 0.1], [1, 0.6]]).getAttribute("normal");
  expect(n.getY(0)).toBeCloseTo(-0.5 / Math.hypot(1, 0.5), 2);
});

it("does not silently bind a profile to another joint or fill a missing station", () => {
  const builder = createProceduralSculptBuilder({ bakeAO: false });
  builder.joint("base", -1, 0, 0, 0);
  builder.joint("tip", "base", 0, 1, 0);
  const loft = (bone: number, weights: number[]) =>
    builder.loft(0, 0, rows, 0xffffff, 8, 0, 0, true, { profile: { blend: { bone, weights } } });
  for (const bad of [-1, 1.5, 2, NaN]) expect(() => loft(bad, [0, .2, .5, 1])).toThrow();
  expect(() => loft(0, new Array(4))).toThrow();
  loft(0, [0, .2, .5, 1]);
  const rig = builder.build();
  expect(rig.mesh.geometry.getAttribute("position").count).toBe(8 * 6 * rows.length);
  rig.dispose();
});

it("skins an unbroken bend across rings in a mixed sculpt without stretching either bone", () => {
  const builder = createProceduralSculptBuilder({ bakeAO: false, smoothNormalBlend: 1 });
  builder.joint("base", -1, 0, 0, 0);
  builder.joint("hinge", "base", 0, 0.5, 0);
  builder.use("base").ball(0, 0, 0, 0.08, 0.08, 0.08, 0x333333);
  builder.loft(0, 0, [[0, .08], [.4, .08], [.5, .09], [.6, .08], [1, .08]], 0xffffff, 8, 0, 0, true, {
    profile: { blend: { bone: "hinge", weights: [0, 0, 0.5, 1, 1] } },
  });
  const rig = builder.build(), g = rig.mesh.geometry;
  rig.bones.hinge!.rotation.z = Math.PI / 2;
  rig.root.updateMatrixWorld(true);
  const p = g.getAttribute("position"), w = g.getAttribute("skinWeight");
  expect(g.getAttribute("uv").count).toBe(p.count);
  let bridge = 0;
  for (let i = 0; i < p.count; i++) {
    expect(w.getX(i) + w.getY(i)).toBeCloseTo(1);
    if (w.getY(i) === 0.5) bridge++;
    const point = new T.Vector3().fromBufferAttribute(p, i);
    const bent = new T.Vector3(.5 - point.y, .5 + point.x, point.z);
    expect(rig.mesh.getVertexPosition(i, new T.Vector3()).distanceTo(point.lerp(bent, w.getY(i)))).toBeLessThan(1e-6);
  }
  expect(bridge).toBeGreaterThan(0);
  rig.dispose();
});

it("preserves independent bone ranges and uses deformed vertices for contact inspection", () => {
  const b = createProceduralSculptBuilder({ bakeAO: false });
  b.joint("pivot", -1, 0, 0, 0);
  b.ball(0, 0, 0, .1, .1, .1, 0xffffff);
  b.joint("moving", "pivot", 0, 0, 0);
  b.loft(0, 0, [[.5, .1], [1, .1]], 0xffffff, 8, 0, 0, true, { profile: {} });
  const rig = b.build();
  const { pressmakeParts: parts } = rig.mesh.geometry.userData;
  expect(parts.map((p: { id: string }) => p.id)).toEqual(["pivot", "moving"]);
  const follower = createSocketFollower(new T.Group());
  const vol = new T.Box3(new T.Vector3(-.8, -.2, -.2), new T.Vector3(-.7, .2, .2));
  rig.root.updateMatrixWorld(true);
  expect(follower.inspectPad(rig.mesh, vol, parts[1])?.overlaps).toBe(0);
  rig.bones.moving!.rotation.z = Math.PI / 2;
  rig.root.updateMatrixWorld(true);
  expect(follower.inspectPad(rig.mesh, vol, parts[1])?.overlaps).toBeGreaterThan(0);
  rig.dispose();
});
