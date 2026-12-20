import * as T from "three";
import { expect, it, vi } from "vitest";
import {
  createHingeChain,
  createProceduralSculptBuilder,
  createSurfaceStudy,
  measureMeshClearance,
  syncSkinnedMeshWorld,
} from "./index.js";
import { syncSkinnedMeshWorld as syncSkinnedMeshWorldFromRig } from "./rig-ik.js";

const v = (x = 0, y = 0, z = 0) => new T.Vector3(x, y, z);

function rig() {
  const builder = createProceduralSculptBuilder({ bakeAO: false, smoothNormalBlend: 1 });
  builder.joint("one", -1, 0, 0, 0);
  builder.joint("two", 0, 0, .4, 0);
  builder.joint("three", 1, 0, .7, 0);
  builder.joint("four", 2, 0, .9, 0);
  return builder.use(0);
}

it("carries a continuous surface through successive joint pairs, including the last tip and cap", () => {
  const handle = rig().loft(0, 0, [[0,.1],[.4,.1],[.7,.1],[.9,.1],[1,.08]], 0x885533, 12, 0, 0, true, {
    profile: { influences: [
      [[0,1]], [[0,2],[1,2]], [[1,1],["three",1]], [[0,1],[1,2],[2,3],[3,4]], [["four",1]],
    ] },
  }).build();
  const g = handle.mesh.geometry, pos = g.getAttribute("position"), wt = g.getAttribute("skinWeight");
  const angles = [.21,.52,-.17,.67];
  const links = handle.boneList.map(joint => ({ joint, axis: v(1), limits: [-1,1] as const }));
  const chain = createHingeChain(links);
  chain.apply(angles);
  const seen = new Map<string, T.Vector3>();
  let tip = 0;
  for (let i = 0; i < pos.count; i++) {
    expect(wt.getX(i) + wt.getY(i) + wt.getZ(i) + wt.getW(i)).toBeCloseTo(1, 6);
    const before = v().fromBufferAttribute(pos, i);
    const after = handle.mesh.getVertexPosition(i, v());
    const key = before.toArray().join("/");
    if (seen.has(key)) expect(after.distanceTo(seen.get(key)!)).toBeLessThan(1e-9);
    seen.set(key, after);
    if (before.y === 1) {
      tip++;
      const expected = handle.bones.four!.localToWorld(before.clone().sub(v(0,.9)));
      expect(after.distanceTo(expected)).toBeLessThan(1e-6);
      expect(after.distanceTo(before)).toBeGreaterThan(.1);
    }
  }
  expect(tip).toBeGreaterThan(12);
  chain.reset();
  handle.dispose();
});

it("sweeps in either direction, refines first contact and restores a prior mix on miss, failure and cancellation", () => {
  const root = new T.Group(), a = new T.Group(), b = new T.Group(), tip = new T.Group();
  root.scale.set(-2, 3, .75);
  root.add(a); a.add(b); b.position.y = 1; b.add(tip); tip.position.y = 1;
  const chain = createHingeChain([a,b].map(joint => ({ joint, axis: v(0,0,2), limits: [-1,1] })));
  chain.apply([1,1], .5, [-.4,-1]);
  const saved = a.quaternion.clone();
  const contact = chain.fit([2,-2], i => i ? .5 + b.rotation.z : 1 - b.getWorldPosition(v()).x);
  expect(contact![0]).toBeCloseTo(Math.PI/6, 4);
  expect(contact![1]).toBeCloseTo(-.5, 4);
  expect(chain.fit([1,1], () => -.1)).toBeNull();
  expect(() => chain.fit([1,1], () => NaN)).toThrow();
  const stop = new AbortController();
  expect(() => chain.fit([1,1], () => { stop.abort(); return 1; }, 5, stop.signal)).toThrow();
  expect(a.quaternion.angleTo(saved)).toBeLessThan(1e-7);
  expect(() => chain.apply([1,NaN])).toThrow();
  expect(() => chain.apply(new Array(2))).toThrow();
  for (let i = 0; i < 20; i++) chain.apply(contact!);
  expect(b.position.length()).toBe(1);
  expect(a.rotation.z).toBeCloseTo(Math.PI/6, 4);
  chain.reset();
  expect(tip.getWorldPosition(v()).distanceTo(v(0,6))).toBeLessThan(1e-8);
  expect(() => createHingeChain([b,a].map(joint => ({joint, axis:v(1), limits:[0,1]})))).toThrow();
});

it("keeps outward normals in reflected bind axes and rejects malformed influences atomically", () => {
  const b = rig(), rows = [[0,.12],[.7,.14]] as const;
  for (const bad of [[[1,0]], [[-1,1]], [[0,.5],[0,.5]], [[2,NaN]], [["absent",1]]] as const) {
    expect(() => b.loft(0, 0, rows, 0, 8, 0, 0, true, { profile: { influences: [bad,bad] } })).toThrow();
  }
  expect(() => b.loft(0, 0, rows, 0, 8, 0, 0, true,
    { profile: { matrix: new T.Matrix4().makeTranslation(1e12,1e12,1e12) } })).toThrow(/Collapsed/);
  expect(b.compile().vertexCount).toBe(0);
  const matrix = new T.Matrix4().makeRotationZ(1.4).scale(v(-2,.8,1.2)).setPosition(1,2,3);
  b.loft(0, 0, rows, 0xffffff, 12, 0, 0, true, {profile: { matrix }});
  const geometry = b.compile().geometry;
  const p = geometry.getAttribute("position"), n = geometry.getAttribute("normal");
  const center = v(0,.35,0).applyMatrix4(matrix);
  for (let i = 0; i < p.count; i += 3) {
    const first = v().fromBufferAttribute(p,i);
    const face = v().fromBufferAttribute(p,i+1).sub(first).cross(v().fromBufferAttribute(p,i+2).sub(first));
    expect(face.dot(first.sub(center))).toBeGreaterThan(0);
    expect(face.dot(v().fromBufferAttribute(n,i))).toBeGreaterThan(0);
  }
});

it("authors multi-branch chains with isolated part ranges, mirrored hinge axes, standard surface studies and atomic rollback", () => {
  const b = createProceduralSculptBuilder({ bakeAO: false, verticalShading: false, smoothNormalBlend: 1 });
  const base = b.joint("base", -1, 0, 0, 0);
  b.loft(0, 0, [[-.2, .22, .08], [0, .24, .08]], 0x666666, 10, 0, 0, true, { part: "base", profile: { power: 3 } });

  const rings = [[0, .06], [.08, .055], [.35, .05], [.42, .052], [.72, .045], [1, .03]] as const;
  const left = b.addChain({
    id: "left",
    parent: base,
    matrix: new T.Matrix4().makeTranslation(-.16, 0, 0),
    joints: [.08, .42, .72],
    rings,
    color: 0xaabbcc,
    sides: 10,
  });
  const mirrored = new T.Matrix4().makeTranslation(.16, 0, 0).multiply(new T.Matrix4().makeScale(-1, 1, 1));
  const right = b.addChain({
    id: "right",
    parent: base,
    matrix: mirrored,
    joints: [.08, .42, .72],
    rings,
    color: 0xaabbcc,
    sides: 10,
  });

  // Invalid addChain calls must roll back bones and geometry atomically.
  const boneCountBefore = b.compile().boneCount;
  const vertCountBefore = b.compile().vertexCount;
  expect(() => b.addChain({ id: "left", parent: base, joints: [.1], rings, color: 0 })).toThrow(/Duplicate/);
  expect(() => b.addChain({ id: "bad_mono", parent: base, joints: [.5, .2], rings, color: 0 })).toThrow(/monotone/);
  expect(() => b.addChain({
    id: "bad_collapse",
    parent: base,
    matrix: new T.Matrix4().makeTranslation(1e12, 1e12, 1e12),
    joints: [.1, .5],
    rings,
    color: 0,
  })).toThrow(/Collapsed/);
  expect(b.compile().boneCount).toBe(boneCountBefore);
  expect(b.compile().vertexCount).toBe(vertCountBefore);

  // Standard material mode pairs directly with createSurfaceStudy and preserves isolated per-branch parts.
  const rig = b.build({ materialMode: "standard" });
  expect(Object.keys(rig.parts)).toEqual(["base", "left", "right"]);
  expect(rig.parts.left!.start + rig.parts.left!.count).toBe(rig.parts.right!.start);
  const study = createSurfaceStudy(rig.mesh);
  expect(study.preview("weave", {
    width: 16,
    span: [1, 1],
    repeat: "u",
    sample: (u, v) => ({ relief: 0.002 * Math.sin(u * 12) * Math.cos(v * 12), roughness: 0.7, metalness: 0 }),
  })).toBe(true);
  expect(rig.mesh.material.normalMap).toBeTruthy();

  // Mirrored hinge axis curls in the same +Z direction under positive angles,
  // and per-part range isolates right branch fitting from a left-side obstacle.
  expect(left.axis.x).toBeCloseTo(1, 6);
  expect(right.axis.x).toBeCloseTo(1, 6);
  const leftChain = createHingeChain(left.joints.map(i => ({ joint: rig.boneList[i]!, axis: left.axis, limits: [0, 1.5] })));
  const rightChain = createHingeChain(right.joints.map(i => ({ joint: rig.boneList[i]!, axis: right.axis, limits: [0, 1.5] })));

  // Obstacle strictly on the right side (plane at z = 0.28 for x > 0; left side is deep inside x < 0 if unfiltered).
  const obstacle = (w: T.Vector3) => (w.x < 0 ? -0.5 : 0.28 - w.z);
  expect(rightChain.fit([.8, .9, .8], () => measureMeshClearance(rig.mesh, obstacle), 10)).toBeNull();
  const fitRight = rightChain.fit([.8, .9, .8], () => measureMeshClearance(rig.mesh, obstacle, { range: rig.parts.right }), 12);
  expect(fitRight).not.toBeNull();
  rightChain.apply(fitRight!);
  const rightGap = measureMeshClearance(rig.mesh, obstacle, { range: rig.parts.right });
  expect(rightGap).toBeGreaterThanOrEqual(0);
  expect(rightGap).toBeLessThan(0.002);

  // Positive curl moves both left and right tips toward +Z (consistent reflection pseudovector).
  leftChain.apply([0.4, 0.4, 0.4]);
  rightChain.apply([0.4, 0.4, 0.4]);
  rig.root.updateMatrixWorld(true);
  expect(rig.boneList[left.joints[2]!]!.getWorldPosition(v()).z).toBeGreaterThan(0.1);
  expect(rig.boneList[right.joints[2]!]!.getWorldPosition(v()).z).toBeGreaterThan(0.1);

  study.restore();
  rig.dispose();

  // Caller-owned borrowed material is not disposed by rig.dispose().
  const borrowed = new T.MeshStandardMaterial({ vertexColors: true });
  const disposeSpy = vi.spyOn(borrowed, "dispose");
  const rig2 = b.build({ material: borrowed });
  expect(rig2.mesh.material).toBe(borrowed);
  rig2.dispose();
  expect(disposeSpy).not.toHaveBeenCalled();
  borrowed.dispose();
});

it("syncs SkinnedMesh world and bindMatrixInverse in measureMeshClearance after wrist movement and checks indexed edges", () => {
  const b = createProceduralSculptBuilder({ bakeAO: false, verticalShading: false });
  const branch = b.addChain({
    id: "arm",
    joints: [0, .5],
    rings: [[0, .08], [.5, .08], [1, .08]],
    color: 0xffffff,
    sides: 6,
  });
  const rig = b.build({ materialMode: "standard" });
  rig.root.updateMatrixWorld(true);
  const chain = createHingeChain(branch.joints.map(i => ({ joint: rig.boneList[i]!, axis: branch.axis, limits: [0, 1.5] })));

  // Move and rotate wrist root + apply hinge pose WITHOUT calling rig.root.updateMatrixWorld(true) beforehand.
  rig.root.position.set(1, 2, 3);
  rig.root.rotation.z = Math.PI / 2;
  chain.apply([0, 0.5]);

  const target = v(0, 2, 3);
  const gapBeforeManualSync = measureMeshClearance(rig.mesh, w => w.distanceTo(target), { range: rig.parts.arm });
  rig.root.updateMatrixWorld(true);
  const gapAfterManualSync = measureMeshClearance(rig.mesh, w => w.distanceTo(target), { range: rig.parts.arm });
  expect(Math.abs(gapBeforeManualSync - gapAfterManualSync)).toBeLessThan(1e-6);

  // Indexed mesh with triangle crossing a point near its centroid (all vertices far away).
  const indexed = new T.BufferGeometry();
  indexed.setAttribute("position", new T.Float32BufferAttribute([-2, -2, 0, 2, -2, 0, 0, 2, 0], 3));
  indexed.setIndex([0, 1, 2]);
  const plate = new T.Mesh(indexed);
  const centerGap = measureMeshClearance(plate, w => w.distanceTo(v(0, -2 / 3, 0)) - 0.1);
  expect(centerGap).toBeLessThan(0);

  expect(() => measureMeshClearance(plate, () => 1, { range: { start: 1, count: 3 } })).toThrow(RangeError);
  expect(() => measureMeshClearance(plate, () => NaN)).toThrow(RangeError);
  rig.dispose();
  indexed.dispose();
});

it("rejects empty chains and non-finite attributes before publishing a part, even with reserved names", () => {
  const b = createProceduralSculptBuilder({ bakeAO: false });
  const spec = { id: "constructor", joints: [0, .5], rings: [[0, .1], [1, .1]], color: 0xffffff } as const;
  for (const invalid of [{ sides: 2 }, { polish: NaN }, { glimmer: Infinity }, { color: NaN }]) {
    expect(() => b.addChain({ ...spec, ...invalid })).toThrow(RangeError);
  }
  b.addChain(spec);
  const rig = b.build({ materialMode: "standard" });
  expect(rig.parts["constructor"]).toMatchObject({ start: 0, count: rig.stats.vertices });
  expect(rig.boneList).toHaveLength(2);
  rig.dispose();
});

it("exports syncSkinnedMeshWorld from root and /rig and syncs caller-authored native SkinnedMesh poses", () => {
  expect(syncSkinnedMeshWorld).toBe(syncSkinnedMeshWorldFromRig);

  const root = new T.Group();
  const base = new T.Bone();
  const tip = new T.Bone();
  tip.position.set(0, 1, 0);
  base.add(tip);

  const geo = new T.BufferGeometry();
  geo.setAttribute("position", new T.Float32BufferAttribute([
    0, 1, 0,
    0.1, 1.5, 0,
    -0.1, 1.5, 0,
  ], 3));
  geo.setAttribute("skinIndex", new T.Uint16BufferAttribute([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
  ], 4));
  geo.setAttribute("skinWeight", new T.Float32BufferAttribute([
    1, 0, 0, 0,
    1, 0, 0, 0,
    1, 0, 0, 0,
  ], 4));

  const mat = new T.MeshStandardMaterial();
  const mesh = new T.SkinnedMesh(geo, mat);
  mesh.add(base);
  const skeleton = new T.Skeleton([base, tip]);
  mesh.bind(skeleton);
  root.add(mesh);
  root.updateMatrixWorld(true);

  const chain = createHingeChain([
    { joint: base, axis: v(1, 0, 0), limits: [0, Math.PI] },
    { joint: tip, axis: v(1, 0, 0), limits: [0, Math.PI] },
  ]);

  // Move parent + pose native bones without manually syncing root matrices first.
  root.position.set(2, -1, 3);
  chain.apply([0, Math.PI / 2]);
  expect(syncSkinnedMeshWorld(mesh)).toBe(true);

  const posedTip = mesh.getVertexPosition(1, v()).applyMatrix4(mesh.matrixWorld);
  expect(posedTip.x).toBeCloseTo(2.1, 5);
  expect(posedTip.y).toBeCloseTo(0, 5);
  expect(posedTip.z).toBeCloseTo(3.5, 5);

  const clearance = measureMeshClearance(mesh, w => 3.55 - w.z);
  expect(clearance).toBeCloseTo(0.05, 5);

  skeleton.dispose();
  geo.dispose();
  mat.dispose();
});

it("isolates mutating world-distance callbacks from triangle sampling", () => {
  const geometry = new T.BufferGeometry();
  geometry.setAttribute("position", new T.Float32BufferAttribute([0,0,0, 3,0,0, 0,3,0], 3));
  const mesh = new T.Mesh(geometry);
  expect(measureMeshClearance(mesh, point => point.sub(v(1,1,0)).length())).toBeCloseTo(0);
  geometry.dispose();
  mesh.material.dispose();
});

it("preserves signed volume, orientation, skin sums and posed bind inverses through nested reflections", () => {
  const builder = createProceduralSculptBuilder({ bakeAO: false, verticalShading: false });
  const matrix = new T.Matrix4().makeRotationZ(.43).scale(v(-2, 3, .5));
  const chain = builder.addChain({ id: "branch", joints: [1, .45], rings: [[1, .1], [.45, .1], [0, .1]],
    matrix, hingeAxis: [1, 1, 0], color: 0x123456, sides: 12 });
  const tangent = v(1, -1, 0).transformDirection(matrix);
  expect(chain.axis.dot(tangent)).toBeCloseTo(0, 7);
  const rig = builder.build({ materialMode: "standard" });
  const { geometry } = rig.mesh;
  const pos = geometry.getAttribute("position"), wt = geometry.getAttribute("skinWeight"), norm = geometry.getAttribute("normal");
  let volume = 0;
  for (let i = 0; i < pos.count; i += 3) {
    const a = v().fromBufferAttribute(pos, i), b = v().fromBufferAttribute(pos, i + 1), c = v().fromBufferAttribute(pos, i + 2);
    volume += a.dot(b.clone().cross(c)) / 6;
    const face = b.sub(a).cross(c.sub(a));
    for (let k = i; k < i + 3; k++) {
      expect(face.dot(v().fromBufferAttribute(norm, k))).toBeGreaterThan(0);
      expect(wt.getX(k) + wt.getY(k) + wt.getZ(k) + wt.getW(k)).toBeCloseTo(1, 6);
    }
  }
  expect(volume).toBeCloseTo(12 * .5 * .1 ** 2 * Math.sin(Math.PI / 6) * 3, 6);
  const parent = new T.Group();
  parent.add(rig.root);
  parent.scale.set(2, -1.3, .8);
  parent.position.set(-4, 3, 2);
  rig.root.rotation.y = .41;
  rig.boneList[1]!.rotation.x = .25;
  for (const mode of [T.AttachedBindMode, T.DetachedBindMode] as const) {
    rig.mesh.bindMode = mode;
    parent.rotation.x += .28;
    const gap = measureMeshClearance(rig.mesh, p => p.y);
    const source = mode === T.AttachedBindMode ? rig.mesh.matrixWorld : rig.mesh.bindMatrix;
    expect(rig.mesh.bindMatrixInverse.clone().multiply(source).elements.every((n, i) =>
      Math.abs(n - Number(i % 5 === 0)) < 1e-8)).toBe(true);
    parent.updateMatrixWorld(true);
    let reference = Infinity;
    for (let k = 0; k < pos.count; k++) {
      reference = Math.min(reference, rig.mesh.getVertexPosition(k, v()).applyMatrix4(rig.mesh.matrixWorld).y);
    }
    expect(gap).toBeCloseTo(reference, 7);
  }
  const disposed = vi.spyOn(geometry, "dispose");
  rig.dispose();
  rig.dispose();
  expect(disposed).toHaveBeenCalledOnce();
});
