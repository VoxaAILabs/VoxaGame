import * as THREE from "three";
import { expect, it, vi } from "vitest";
import { loadThreeRuntimeCraft } from "./index.js";

const { applyPbrRoughnessFloor, verifyForwardMotionAlignment, wrapAssetFacingMinusZ } = await loadThreeRuntimeCraft(THREE);

it("limits only matching PBR materials and keeps authored values already within bounds", () => {
  const root = new THREE.Group();
  const dull = new THREE.MeshStandardMaterial({ name: "skin", roughness: 0.93, metalness: 0.1 });
  const glossy = new THREE.MeshPhysicalMaterial({ name: "skin.b", roughness: 0.12, metalness: 0.98 });
  const glass = new THREE.MeshPhysicalMaterial({ name: "skin.glass", roughness: 0.03 });
  const trim = new THREE.MeshStandardMaterial({ name: "trim", roughness: 0.08 });
  const flat = new THREE.MeshBasicMaterial({ name: "skin" });
  root.add(new THREE.Mesh(undefined, [dull, glossy, glass, trim, flat]));
  const includeNames = /^skin/g;
  includeNames.lastIndex = 2;
  const options = { minRoughness: 0.45, maxMetalness: 0.6, includeNames, excludeNames: /glass/ };
  applyPbrRoughnessFloor(root, options);
  applyPbrRoughnessFloor(root, options);
  expect([dull.roughness, dull.metalness, glossy.roughness, glossy.metalness]).toEqual([0.93, 0.1, 0.45, 0.6]);
  expect([glass.roughness, trim.roughness]).toEqual([0.03, 0.08]);
  expect(flat).not.toHaveProperty("roughness");
  expect(includeNames.lastIndex).toBe(2);
  expect(glossy.version).toBe(0);
});

it("chains a shared mapped material once and tightens the compiled floor without owning the texture", () => {
  const map = new THREE.Texture();
  const dispose = vi.spyOn(map, "dispose");
  const mat = new THREE.MeshStandardMaterial({ roughnessMap: map, metalnessMap: map, roughness: 0.8, metalness: 1 });
  const root = new THREE.Group().add(new THREE.Mesh(undefined, mat), new THREE.Mesh(undefined, [mat, mat]));
  const original = vi.fn();
  mat.onBeforeCompile = original;
  let variant = "A";
  mat.customProgramCacheKey = () => variant;
  applyPbrRoughnessFloor(root, { minRoughness: 0.35 });
  const hook = mat.onBeforeCompile;
  const version = mat.version;
  expect(version).toBe(1);
  const key = mat.customProgramCacheKey();
  expect(key).not.toBe(variant);
  variant = "B";
  expect(mat.customProgramCacheKey()).not.toBe(key);
  const shader = { uniforms: {}, fragmentShader: THREE.ShaderLib.standard.fragmentShader } as THREE.WebGLProgramParametersWithUniforms;
  mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
  expect(original).toHaveBeenCalledOnce();
  expect(original.mock.instances[0]).toBe(mat);
  expect(shader.fragmentShader).toContain("#include <roughnessmap_fragment>\nroughnessFactor = max(");
  const uniform = shader.uniforms.voxaRoughnessFloor!;
  expect(uniform.value).toBe(0.35);
  for (const minRoughness of [0.35, 0.5, 0.3]) applyPbrRoughnessFloor(root, { minRoughness });
  expect(uniform.value).toBe(0.5);
  expect(mat.version).toBe(version);
  expect(mat.onBeforeCompile).toBe(hook);
  expect([mat.roughness, mat.metalness]).toEqual([0.8, 1]);
  expect(mat.roughnessMap).toBe(map);
  expect(mat.metalnessMap).toBe(map);
  mat.dispose();
  expect(dispose).not.toHaveBeenCalled();
  map.dispose();
});

it("rejects invalid limits before touching any material", () => {
  const mat = new THREE.MeshStandardMaterial({ roughness: 0.12 });
  const mesh = new THREE.Mesh(undefined, mat);
  expect(() => applyPbrRoughnessFloor(mesh, { minRoughness: 0.6, maxMetalness: NaN })).toThrow(RangeError);
  expect(mat.roughness).toBe(0.12);
});

it.each([
  ["+Z", 0, 1], ["-Z", 0, -1], ["+X", 1, 0], ["-X", -1, 0],
] as const)("aligns the physical %s direction to -Z exactly once", (axis, x, z) => {
  const outer = new THREE.Group(), asset = new THREE.Group();
  outer.add(asset);
  asset.position.set(0, 2, 0);
  const aligned = wrapAssetFacingMinusZ(asset, axis);
  expect(aligned.userData.voxaAlignedMinusZ).toBe(true);
  expect(wrapAssetFacingMinusZ(asset, axis)).toBe(aligned);
  expect(wrapAssetFacingMinusZ(aligned, "+Z")).toBe(aligned);
  expect(outer.children).toEqual([aligned]);
  expect(aligned.children).toEqual([asset]);
  expect(asset.position.toArray()).toEqual([0, 2, 0]);
  expect(asset.rotation.y).toBe(0);
  const forward = new THREE.Vector3(x, 0, z).applyQuaternion(asset.getWorldQuaternion(new THREE.Quaternion()));
  expect(forward.x).toBeCloseTo(0, 12);
  expect(forward.z).toBeCloseTo(-1, 12);
  outer.rotation.y = 0.72;
  const motion = new THREE.Vector3(x, 0, z).applyQuaternion(asset.getWorldQuaternion(new THREE.Quaternion()));
  expect(verifyForwardMotionAlignment(outer.rotation.y, motion)).toBe(true);
});

it("compares velocity to the Three Y heading independent of speed", () => {
  expect(verifyForwardMotionAlignment(Math.PI / 2, { x: -10, z: 0 })).toBe(true);
  expect(verifyForwardMotionAlignment(-Math.PI / 2, { x: -10, z: 0 })).toBe(false);
  expect(verifyForwardMotionAlignment(0, { x: 0, z: 0 })).toBe(false);
  expect(verifyForwardMotionAlignment(0, { x: 1, z: 0 })).toBe(false);
  expect(verifyForwardMotionAlignment(0, { x: 0.1, z: -1 }, 0.2)).toBe(true);
});
