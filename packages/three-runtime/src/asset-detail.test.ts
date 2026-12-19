import * as T from "three";
import { expect, it, vi } from "vitest";
import { bakeSurfaceField, createAssetReviewCamera, createSurfaceStudy, type SurfaceField } from "./asset-detail.js";
import { computeScreenBounds } from "./original-game.js";

const slope: SurfaceField = {
  width: 8, height: 4, span: [2, 1],
  sample: (u, v) => ({ relief: 2 * u + v, roughness: v }),
};

it("bakes the actual UV height gradient in surface units, including both edges", () => {
  const field = bakeSurfaceField(slope);
  for (let y = 0; y < 4; y++) for (let x = 0; x < 8; x++) {
    const index = (y * 8 + x) * 4;
    const n = new T.Vector3().fromArray(field.normalMap.image.data, index).divideScalar(127.5).subScalar(1);
    expect(n.distanceTo(new T.Vector3(-1, -1, 1).normalize())).toBeLessThan(0.007);
    expect(field.roughnessMap.image.data[index + 1]! / 255).toBeCloseTo((y + 0.5) / 4, 2);
  }
  field.dispose();
});

it("previews locally, rejects invalid replacement samples and restores only owned materials", () => {
  const original = new T.MeshStandardMaterial({ map: new T.Texture() });
  const mesh = new T.Mesh(new T.BoxGeometry(), original);
  const sibling = new T.Mesh(mesh.geometry, original);
  const study = createSurfaceStudy(mesh);
  expect(study.preview("first", slope)).toBe(true);
  expect(sibling.material.normalMap).toBeNull();
  expect(mesh.material.map).toBe(original.map);
  const map = mesh.material.normalMap!;
  const disposed = vi.spyOn(map, "dispose");
  expect(() => study.preview("invalid", { ...slope, sample: () => ({ relief: NaN, roughness: 0 }) })).toThrow();
  expect(study.revision).toBe("first");
  expect(study.preview("next", { ...slope, repeat: true })).toBe(true);
  expect(disposed).toHaveBeenCalledOnce();
  expect(study.restore()).toBe(true);
  expect(mesh.material).toBe(original);
  study.preview("reopened", slope);
  const manual = new T.MeshStandardMaterial({ normalMap: new T.Texture() });
  mesh.material = manual;
  expect(study.restore()).toBe(false);
  expect(mesh.material).toBe(manual);
  expect(() => createSurfaceStudy(mesh)).toThrow();
});

it.each([0.46, 1.8])("fits a rotated parent camera from multiple angles and restores its exact pose at aspect %f", aspect => {
  const parent = new T.Group();
  parent.rotation.y = 0.86;
  parent.position.x = -7;
  const camera = new T.PerspectiveCamera(34, aspect, 0.01, 80);
  parent.add(camera);
  camera.position.set(3, 5, 6);
  camera.lookAt(0, 0, 0);
  camera.updateWorldMatrix(true, false);
  const pose = camera.matrixWorld.clone();
  const subject = new T.Mesh(new T.BoxGeometry(2, 1, 3));
  const review = createAssetReviewCamera(camera, subject);
  for (const view of [new T.Vector3(0, 0, 1), new T.Vector3(1, 0.4, 1), new T.Vector3(-1, -0.1, -1)]) {
    expect(review.show(view, 0.12)).toBe(true);
    const b = computeScreenBounds(subject, camera)!;
    expect(Math.min(b.x, b.y, 1 - b.x - b.w, 1 - b.y - b.h)).toBeCloseTo(0.12, 3);
  }
  review.restore();
  expect(camera.matrixWorld.elements).toEqual(pose.elements);
  camera.add(subject);
  expect(review.show(new T.Vector3(1, 0, 0))).toBe(false);
});

it("clips a near-field projection on box edges before measuring camera share", () => {
  const camera = new T.PerspectiveCamera(90, 1, 0.5, 5);
  const object = new T.Mesh(new T.BoxGeometry(0.6, 0.6, 2));
  object.position.z = -1;
  expect(computeScreenBounds(object, camera)).toEqual({ x: 0.2, y: 0.2, w: 0.6, h: 0.6 });
  camera.coordinateSystem = T.WebGPUCoordinateSystem;
  camera.updateProjectionMatrix();
  expect(computeScreenBounds(object, camera)?.w).toBeCloseTo(0.6);
  object.position.z = 1;
  expect(computeScreenBounds(object, camera)).toBeUndefined();
});
