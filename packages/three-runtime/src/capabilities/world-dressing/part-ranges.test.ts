import { expect, it } from "vitest";
import * as T from "three";
import { mergePartGeometries, mergeRigidDressing, mergeStaticProps } from "./index.js";

it("traces triangle ranges through nested static draws, missing sources and reflected nonindexed parts", () => {
  const matrix = new T.Matrix4().makeScale(-2, 1, 0.6);
  const parts = mergePartGeometries([{ id: "rim", geo: new T.BoxGeometry(), matrix },
    { id: "face", geo: new T.PlaneGeometry() }]);
  const p = parts.getAttribute("position"), n = parts.getAttribute("normal");
  for (let i = 0; i < p.count; i += 3) {
    const [a, b, c] = [0, 1, 2].map(j => new T.Vector3().fromBufferAttribute(p, i + j));
    expect(b!.sub(a!).cross(c!.sub(a!)).dot(new T.Vector3().fromBufferAttribute(n, i))).toBeGreaterThan(0);
  }
  const base = new T.Mesh(new T.PlaneGeometry());
  base.name = "stand";
  const batch = mergeStaticProps([new T.BufferGeometry(), base, { id: "dial", geometry: parts, matrix }]);
  expect(batch.geometry.userData.pressmakeParts).toEqual([
    { id: "stand", start: 0, count: 6 }, { id: "dial/rim", start: 6, count: 36 },
    { id: "dial/face", start: 42, count: 6 },
  ]);
  parts.userData.pressmakeParts[0].count = 999;
  expect(mergeStaticProps([parts]).geometry.userData.pressmakeParts).toEqual([{ id: "0", start: 0, count: 42 }]);
});

it("keeps dressing source identity across reversible merges", () => {
  const parent = new T.Group(), mat = new T.MeshBasicMaterial();
  const sources = ["shell", "cap"].map(id => {
    const mesh = new T.Mesh(new T.BoxGeometry(), mat);
    parent.add(mesh);
    return { id, mesh, decorative: true, fixed: true, editUnit: "housing" };
  });
  const batch = mergeRigidDressing(sources);
  expect(batch.mesh?.geometry.userData.pressmakeParts).toEqual([
    { id: "shell", start: 0, count: 36 }, { id: "cap", start: 36, count: 36 },
  ]);
  batch.dispose();
  expect(sources.every(s => s.mesh.visible)).toBe(true);
});
