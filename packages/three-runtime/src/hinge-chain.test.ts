import * as T from "three";
import { expect, it } from "vitest";
import { createHingeChain, createProceduralSculptBuilder } from "./index.js";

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
