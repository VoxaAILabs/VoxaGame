import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildPlayAssetCacheKey,
  collectNamedSockets,
  createConfiguredGltfLoader,
  createPlayAssetCache,
  loadActorWithContract,
  resetDefaultPlayAssetCache,
} from "./actor-loader.js";

afterEach(() => {
  resetDefaultPlayAssetCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function buildSkinnedActorFixture(name: string) {
  const scene = new THREE.Group();
  scene.name = name;
  const hips = new THREE.Bone();
  hips.name = "Hips";
  const arm = new THREE.Bone();
  arm.name = "Arm_R";
  arm.position.set(0.3, 0.2, 0);
  hips.add(arm);

  const geo = new THREE.BoxGeometry(0.4, 0.8, 0.3);
  const count = geo.getAttribute("position").count;
  const skinIndices = new Uint16Array(count * 4);
  const skinWeights = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    skinIndices[i * 4] = 1;
    skinWeights[i * 4] = 1;
  }
  geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIndices, 4));
  geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWeights, 4));

  const tex = new THREE.DataTexture(new Uint8Array([255, 180, 90, 255]), 1, 1);
  const mat = new THREE.MeshStandardMaterial({ map: tex, color: 0xffffff });
  const mesh = new THREE.SkinnedMesh(geo, mat);
  mesh.name = `${name}_Mesh`;
  scene.add(hips, mesh);
  scene.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton([hips, arm]);
  mesh.bind(skeleton);

  const q0 = new THREE.Quaternion();
  const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
  const clip = new THREE.AnimationClip("Wave", 1.0, [
    new THREE.QuaternionKeyframeTrack(
      "Arm_R.quaternion",
      [0, 0.5, 1],
      [q0.x, q0.y, q0.z, q0.w, q1.x, q1.y, q1.z, q1.w, q0.x, q0.y, q0.z, q0.w],
    ),
  ]);

  const gltf: GLTF = {
    scene,
    scenes: [scene],
    animations: [clip],
    cameras: [],
    asset: { version: "2.0" },
    parser: {} as GLTF["parser"],
    userData: {},
  };
  return { gltf, geo, tex, mat, skeleton };
}

it("keeps Draco enabled and resolves authored controls without renaming animation targets", () => {
  expect(createConfiguredGltfLoader()).toHaveProperty("dracoLoader.decodeDracoFile", expect.any(Function));
  const root = new THREE.Group();
  for (const name of ["Wheel_FL", "wheel_fr", "WHEEL_RL", "wheel_RR", "CTRL_Steer", "Socket_Light"]) {
    const node = new THREE.Group();
    node.name = name;
    root.add(node);
  }
  const sockets = collectNamedSockets(root);
  for (const node of root.children) {
    expect(sockets[node.name.toUpperCase()]).toBe(node);
    expect(sockets[node.name.toLowerCase()]).toBe(node);
  }
  sockets.wheel_fl!.rotation.x += 1;
  expect(root.getObjectByName("Wheel_FL")!.rotation.x).toBe(1);
});

describe("ref-counted PlayAssetCache & actor-loader deduplication", () => {
  it("normalizes equivalent URLs and separates different decode parameters in cache keys", () => {
    const k1 = buildPlayAssetCacheKey({ url: "./assets/models/driver_nova.glb" });
    const k2 = buildPlayAssetCacheKey({ url: "assets/models/driver_nova.glb" });
    const k3 = buildPlayAssetCacheKey({ url: "./assets/models/driver_nova.glb", draco: false });
    expect(k1).toBe(k2);
    expect(k1).not.toBe(k3);
  });

  it("coalesces concurrent loads to 1 fetch per unique GLB, isolates cloned skeletons/mixers, and disposes shared GPU resources at refcount 0", async () => {
    vi.stubGlobal("window", { location: { href: "https://g-racer0000001.bigsmart.cc/index.html" } });
    const fixture = buildSkinnedActorFixture("Nova");
    const geoDisposeSpy = vi.spyOn(fixture.geo, "dispose");
    const texDisposeSpy = vi.spyOn(fixture.tex, "dispose");

    let resolveFetch!: (resp: Response) => void;
    const fetchSpy = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchSpy);
    const parseSpy = vi.spyOn(GLTFLoader.prototype, "parseAsync").mockResolvedValue(fixture.gltf);

    const cache = createPlayAssetCache();
    const a = loadActorWithContract({ glbUrl: "./assets/driver_nova.glb", assetCache: cache });
    const b = loadActorWithContract({ glbUrl: "assets/driver_nova.glb", assetCache: cache });

    // Both concurrent callers share a SINGLE in-flight HTTP fetch.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(cache.getStats().inFlightLoads).toBe(1);
    expect(cache.getStats().coalescedHits).toBe(1);

    resolveFetch({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(16),
    } as unknown as Response);

    const [assetA, assetB] = await Promise.all([a.ready, b.ready]);
    expect(assetA.status).toBe("loaded");
    expect(assetB.status).toBe("loaded");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(cache.getStats().activeLeases).toBe(2);

    // Invalid integrity requirements must never alias this hash-less cache entry.
    const blank = loadActorWithContract({ glbUrl: "assets/driver_nova.glb", assetCache: cache, expectedSha256: "" });
    expect(await blank.ready).toMatchObject({ status: "fallback", error: expect.stringMatching(/digest mismatch/) });
    blank.dispose();
    expect(cache.getStats().activeLeases).toBe(2);

    // Both instances share immutable BufferGeometry & Texture GPU buffers...
    let meshA!: THREE.SkinnedMesh;
    let meshB!: THREE.SkinnedMesh;
    assetA.root.traverse((o) => { if ((o as THREE.SkinnedMesh).isSkinnedMesh) meshA = o as THREE.SkinnedMesh; });
    assetB.root.traverse((o) => { if ((o as THREE.SkinnedMesh).isSkinnedMesh) meshB = o as THREE.SkinnedMesh; });
    expect(meshA.geometry).toBe(fixture.geo);
    expect(meshB.geometry).toBe(fixture.geo);
    const mapA = (meshA.material as THREE.MeshStandardMaterial).map!;
    const mapB = (meshB.material as THREE.MeshStandardMaterial).map!;
    expect(mapA).not.toBe(mapB);
    expect(mapA.source).toBe(fixture.tex.source);
    expect(mapB.source).toBe(fixture.tex.source);
    mapA.offset.x = 0.5;
    expect(mapB.offset.x).toBe(0);
    expect(fixture.tex.offset.x).toBe(0);

    // ...while owning independent materials, skeletons, bones, and AnimationMixers!
    expect(meshA.material).not.toBe(meshB.material);
    expect(meshA.skeleton).not.toBe(meshB.skeleton);
    const mixerA = new THREE.AnimationMixer(assetA.root);
    const mixerB = new THREE.AnimationMixer(assetB.root);
    mixerA.clipAction(assetA.animations[0]!).play();
    mixerB.clipAction(assetB.animations[0]!).play();
    mixerA.update(0.1);
    mixerB.update(0.5);
    const armA = assetA.root.getObjectByName("Arm_R")!;
    const armB = assetB.root.getObjectByName("Arm_R")!;
    expect(armA).not.toBe(armB);
    expect(armA.quaternion.angleTo(armB.quaternion)).toBeGreaterThan(0.5);

    // Disposing instance A keeps shared GPU geometry & texture alive for instance B!
    a.dispose();
    expect(cache.getStats().activeLeases).toBe(1);
    expect(geoDisposeSpy).not.toHaveBeenCalled();
    expect(texDisposeSpy).not.toHaveBeenCalled();

    // Disposing instance B drops refcount to 0 -> shared GPU geometry & texture are disposed!
    b.dispose();
    expect(cache.getStats().activeLeases).toBe(0);
    expect(cache.getStats().entryCount).toBe(0);
    expect(geoDisposeSpy).toHaveBeenCalledTimes(1);
    expect(texDisposeSpy).toHaveBeenCalledTimes(1);
  });

  it("clears in-flight work without disposing resources held by existing actors", async () => {
    const cache = createPlayAssetCache();
    const old = buildSkinnedActorFixture("Old");
    const released = vi.spyOn(old.geo, "dispose");
    const lease = await cache.acquireGlb({ url: "a.glb", load: async () => old.gltf });
    const stuck = cache.acquireGlb({ url: "b.glb", load: () => new Promise(() => {}) });
    cache.clear();
    expect(released).not.toHaveBeenCalled();
    await expect(stuck).rejects.toThrow(/abort/i);
    const fresh = await cache.acquireGlb({ url: "a.glb", load: async () => buildSkinnedActorFixture("Fresh").gltf });
    expect(fresh.fromCache).toBe(false);
    lease.release();
    expect(released).toHaveBeenCalledTimes(1);
    expect(cache.getStats().activeLeases).toBe(1);
    fresh.release();
    expect(cache.getStats().entryCount).toBe(0);
  });

  it("does not leak phantom references when clone or synchronous loading fails", async () => {
    const cache = createPlayAssetCache();
    const { gltf, geo } = buildSkinnedActorFixture("Fail");
    const released = vi.spyOn(geo, "dispose");
    vi.spyOn(gltf.scene, "clone").mockImplementationOnce(() => { throw new Error("clone failed"); });
    await expect(cache.acquireGlb({ url: "a", load: async () => gltf })).rejects.toThrow("clone failed");
    expect(cache.getStats().entryCount).toBe(0);
    expect(released).toHaveBeenCalledTimes(1);
    await expect(cache.acquireGlb({ url: "a", load: () => { throw new Error("load failed"); } })).rejects.toThrow("load failed");
    expect(cache.getStats().entryCount).toBe(0);
    const failed = vi.fn(async () => { throw new Error("decode failed"); });
    const attempts = await Promise.allSettled([1, 2].map(() => cache.acquireGlb({ url: "a", load: failed })));
    expect(failed).toHaveBeenCalledTimes(1);
    expect(attempts.every(result => result.status === "rejected")).toBe(true);
    const retried = await cache.acquireGlb({ url: "a", load: async () => buildSkinnedActorFixture("Retry").gltf });
    expect(retried.fromCache).toBe(false);
    retried.release();
    expect(cache.getStats().entryCount).toBe(0);
  });

  it("isolates per-caller AbortSignal cancellation without aborting sibling waiters", async () => {
    const cache = createPlayAssetCache();
    let underlyingAborted = false;
    let resolveLoad!: (gltf: GLTF) => void;
    const loadSpy = vi.fn((signal: AbortSignal) => {
      signal.addEventListener("abort", () => { underlyingAborted = true; });
      return new Promise<GLTF>((resolve) => {
        resolveLoad = resolve;
      });
    });

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = cache.acquireGlb({ url: "./kart.glb", signal: c1.signal, load: loadSpy });
    const p2 = cache.acquireGlb({ url: "./kart.glb", signal: c2.signal, load: loadSpy });
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Aborting caller 1 must NOT abort caller 2's shared load.
    c1.abort();
    await expect(p1).rejects.toThrow(/abort/i);
    expect(underlyingAborted).toBe(false);

    resolveLoad(buildSkinnedActorFixture("Kart").gltf);
    const lease2 = await p2;
    expect(cache.getStats().activeLeases).toBe(1);
    lease2.release();
    expect(cache.getStats().activeLeases).toBe(0);
  });
});
