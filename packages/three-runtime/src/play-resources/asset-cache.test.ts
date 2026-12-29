import * as THREE from "three";
import type { GLTF } from "three/addons/loaders/GLTFLoader.js";
import { describe, expect, it, vi } from "vitest";
import { createPlayAssetCache } from "./asset-cache.js";

function fixture() {
  const texture = new THREE.DataTexture(new Uint8Array([0, 100, 200, 255]), 1, 1);
  const material = new THREE.MeshBasicMaterial({ map: texture, alphaMap: texture });
  const scene = new THREE.Group();
  scene.add(new THREE.Mesh(new THREE.BoxGeometry(), material));
  const extra = new THREE.Group();
  const shader = new THREE.ShaderMaterial({
    uniforms: { single: { value: texture }, layers: { value: [texture] } },
  });
  extra.add(new THREE.Mesh(new THREE.BoxGeometry(), [material, shader]));
  const gltf: GLTF = {
    scene, scenes: [scene, extra], animations: [], cameras: [], asset: { version: "2.0" },
    parser: {} as GLTF["parser"], userData: {},
  };
  return { texture, extra, load: vi.fn(async () => gltf) };
}

function materialOf(scene: THREE.Group) {
  return (scene.children[0] as THREE.Mesh<THREE.BoxGeometry, THREE.MeshBasicMaterial>).material;
}

describe("PlayAssetCache texture leases", () => {
  it("isolates UV transforms while sharing image storage and conserving references on repeated release", async () => {
    const cache = createPlayAssetCache();
    const { texture, load } = fixture();
    const templateDispose = vi.spyOn(texture, "dispose");
    const params = { url: "box.glb", load };
    const [a, b] = await Promise.all([cache.acquireGlb(params), cache.acquireGlb(params)]);
    expect(load).toHaveBeenCalledTimes(1);
    expect(cache.getStats().entries[a.key]).toMatchObject({ refCount: 2, waiters: 0 });
    const left = materialOf(a.scene).map!;
    const right = materialOf(b.scene).map!;
    left.offset.x = 0.5;
    left.repeat.set(3, 2);
    left.center.set(0.5, 0.5);
    left.rotation = Math.PI;
    expect(right.offset.x).toBe(0);
    expect(right.repeat.toArray()).toEqual([1, 1]);
    expect(right.center.toArray()).toEqual([0, 0]);
    expect(right.rotation).toBe(0);
    expect(texture.offset.x).toBe(0);
    expect(left).not.toBe(right);
    expect(materialOf(a.scene).alphaMap).toBe(left);
    for (const map of [left, right]) {
      expect(map).not.toBe(texture);
      expect(map.source).toBe(texture.source);
      expect(map.image).toBe(texture.image);
    }
    const disposeA = vi.spyOn(left, "dispose");
    const disposeB = vi.spyOn(right, "dispose");
    materialOf(a.scene).map = null;
    a.release();
    a.release();
    expect(cache.getStats().entries[a.key]?.refCount).toBe(1);
    expect(disposeA).toHaveBeenCalledTimes(1);
    expect(disposeB).not.toHaveBeenCalled();
    expect(templateDispose).not.toHaveBeenCalled();
    b.release();
    b.release();
    expect(cache.getStats()).toMatchObject({ entryCount: 0, activeLeases: 0 });
    expect(disposeB).toHaveBeenCalledTimes(1);
    expect(templateDispose).toHaveBeenCalledTimes(1);
  });

  it("owns texture wrappers across extra scenes, material arrays and shader uniforms", async () => {
    const cache = createPlayAssetCache();
    const { load, texture } = fixture();
    const lease = await cache.acquireGlb({ url: "multi.glb", load, includeScenes: true });
    const mesh = lease.scenes![1]!.children[0] as THREE.Mesh<THREE.BoxGeometry, THREE.Material[]>;
    const basic = mesh.material[0] as THREE.MeshBasicMaterial;
    const shader = mesh.material[1] as THREE.ShaderMaterial;
    const wrappers = new Set<THREE.Texture>([
      materialOf(lease.scene).map!, basic.map!, shader.uniforms.single!.value, shader.uniforms.layers!.value[0],
    ]);
    expect(wrappers.has(texture)).toBe(false);
    const disposals = [...wrappers].map((t) => {
      expect(t.source).toBe(texture.source);
      return vi.spyOn(t, "dispose");
    });
    cache.clear();
    for (const dispose of disposals) expect(dispose).not.toHaveBeenCalled();
    lease.release();
    for (const dispose of disposals) expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("cleans up already cloned wrappers when an extra scene fails to clone", async () => {
    const cache = createPlayAssetCache();
    const { load, extra, texture } = fixture();
    const clone = vi.spyOn(texture, "clone");
    const originalDispose = vi.spyOn(texture, "dispose");
    const dispose = vi.fn();
    vi.spyOn(extra, "clone").mockImplementationOnce(() => {
      clone.mock.results[0]?.value.addEventListener("dispose", dispose);
      throw new Error("extra scene failed");
    });
    await expect(cache.acquireGlb({ url: "fail.glb", load, includeScenes: true })).rejects.toThrow("extra scene failed");
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(originalDispose).toHaveBeenCalledTimes(1);
    expect(cache.getStats().entryCount).toBe(0);
  });
});
