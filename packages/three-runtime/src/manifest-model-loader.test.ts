import { createHash } from "node:crypto";
import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import { sha256HexAsync, sha256HexBytes } from "./asset-digest.js";
import {
  copySurfaceSourceMetadata,
  createConfiguredGltfLoader,
  getSurfaceSourceMetadata,
  loadConfiguredGlb,
} from "./actor-loader.js";
import { modelSurfacePlugin } from "./model-surfaces.js";
import { createInstancedDressing, mergeRigidDressing } from "./capabilities/world-dressing/index.js";
import {
  computeVisibleObjectBounds,
  createStudioIblEnvironment,
  fitGlbToSlot,
  loadModelForRole,
  selectModelLod,
  preloadManifestModels,
  type AssetsManifestLike,
  type ManifestGltfLoaderLike,
} from "./index.js";

describe("role-based model binding", () => {
  const levels = [2, 0, 1].map(level => ({ level, url: "./assets/model-" + level + ".glb" }));
  it("rejects raw or missing levels without silently loading full detail", () => {
    expect(selectModelLod(levels, "primary").level).toBe(0);
    expect(selectModelLod(levels, "supporting").level).toBe(1);
    expect(selectModelLod(levels, "distant").level).toBe(2);
    expect(() => selectModelLod([levels[1]!], "distant")).toThrow("LOD");
    expect(() => selectModelLod([{ level: 0, url: "model_raw.glb" }], "primary")).toThrow("LOD");
  });

  it("matches FIPS 180-4 SHA-256 test vectors, padding boundaries, and sliced buffers in pure JS and async fallback", async () => {
    const encode = (text: string) => new TextEncoder().encode(text);
    expect(sha256HexBytes(encode(""))).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(sha256HexBytes(encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(sha256HexBytes(encode("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq"))).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1",
    );
    for (const length of [1, 55, 56, 63, 64, 65, 119, 120, 128]) {
      const payload = new Uint8Array(length);
      for (let i = 0; i < length; i++) payload[i] = (i * 37 + 11) & 0xff;
      const expected = createHash("sha256").update(payload).digest("hex");
      expect(sha256HexBytes(payload)).toBe(expected);
    }
    const backing = new Uint8Array([9, 9, 97, 98, 99, 9]);
    const sliced = backing.subarray(2, 5); // "abc" with non-zero byteOffset
    expect(sha256HexBytes(sliced)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    vi.stubGlobal("crypto", {});
    try {
      expect(await sha256HexAsync(sliced)).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  function makeMinimalGlb(meshName: string | undefined, materialName: string): Uint8Array {
    const positions = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const normals = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const binRaw = Buffer.concat([Buffer.from(positions.buffer), Buffer.from(normals.buffer)]);
    const binPad = (4 - (binRaw.byteLength % 4)) % 4;
    const binChunk = binPad ? Buffer.concat([binRaw, Buffer.alloc(binPad)]) : binRaw;
    const jsonRaw = Buffer.from(JSON.stringify({
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [meshName ? { mesh: 0, name: meshName } : { mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }] }],
      accessors: [
        { componentType: 5126, count: 3, type: "VEC3", bufferView: 0, min: [0, 0, 0], max: [1, 1, 0] },
        { componentType: 5126, count: 3, type: "VEC3", bufferView: 1, min: [0, 0, 1], max: [0, 0, 1] },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 36 },
        { buffer: 0, byteOffset: 36, byteLength: 36 },
      ],
      buffers: [{ byteLength: binRaw.byteLength }],
      materials: [{ name: materialName, pbrMetallicRoughness: { baseColorFactor: [0.6, 0.65, 0.7, 1] } }],
    }), "utf8");
    const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
    const jsonChunk = jsonPad ? Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]) : jsonRaw;
    const totalLength = 12 + 8 + jsonChunk.byteLength + 8 + binChunk.byteLength;
    const header = Buffer.alloc(12);
    header.writeUInt32LE(0x46546c67, 0); // "glTF"
    header.writeUInt32LE(2, 4);
    header.writeUInt32LE(totalLength, 8);
    const jsonHeader = Buffer.alloc(8);
    jsonHeader.writeUInt32LE(jsonChunk.byteLength, 0);
    jsonHeader.writeUInt32LE(0x4e4f534a, 4); // "JSON"
    const binHeader = Buffer.alloc(8);
    binHeader.writeUInt32LE(binChunk.byteLength, 0);
    binHeader.writeUInt32LE(0x004e4942, 4); // "BIN\0"
    return new Uint8Array(Buffer.concat([header, jsonHeader, jsonChunk, binHeader, binChunk]));
  }

  it.each([1, 4])("coalesces repeated verified models, keeping independent bindings and disposal (workers %i)", async concurrency => {
    const bytes = makeMinimalGlb("Hull", "Paint");
    const hash = sha256HexBytes(bytes);
    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(bytes));
    try {
      const slots = ["left", "right", "wrong"].map(slotId => ({
        kind: "model3d", slotId, adoptedPath: "assets/body.glb", adoptedHash: slotId === "wrong" ? "0".repeat(64) : hash,
      }));
      const batch = await preloadManifestModels({ slots }, null, {
        concurrency,
        fitOptionsBySlot: { left: { targetHeight: 3 }, right: { targetHeight: 6 } },
      });
      expect(batch.loadedSlotIds).toEqual(["left", "right"]);
      expect(batch.failedSlotIds).toEqual(["wrong"]);
      expect(fetcher).toHaveBeenCalledTimes(2);
      const parent = new THREE.Scene();
      const meshes = ["left", "right"].map((id, i) => {
        const root = batch.getScene(id)!;
        parent.add(root);
        expect(batch.get(id)?.fitted?.fittedBounds.size[1]).toBe(3 * (i + 1));
        const mesh = root.getObjectByName("Hull") as THREE.Mesh;
        const audit = (globalThis as Record<symbol, {
          verifiedModel(g: THREE.BufferGeometry, obj?: THREE.Mesh): unknown;
        }>)[Symbol.for("pressmake.surfaceSourceRegistry")]!;
        expect(audit.verifiedModel(mesh.geometry, mesh)).toEqual({ hash, slotId: id });
        expect(audit.verifiedModel(mesh.geometry.clone(), mesh)).toBeUndefined();
        expect(audit.verifiedModel(mesh.geometry)).toEqual({ hash });
        return mesh;
      });
      expect(meshes[0]!.geometry).toBe(meshes[1]!.geometry);
      expect(meshes[0]!.material).not.toBe(meshes[1]!.material);
      const disposed = vi.spyOn(meshes[0]!.geometry, "dispose");
      batch.dispose();
      batch.dispose();
      expect(parent.children).toHaveLength(0);
      expect(disposed).toHaveBeenCalledTimes(1);
    } finally {
      fetcher.mockRestore();
    }
  });

  it("verifies manifest digests via default preload without Web Crypto and marks custom loaders unverified", async () => {
    const glbBytes = makeMinimalGlb("VesselHull", "CeramicGlaze");
    const exactDigest = sha256HexBytes(glbBytes);

    // 1. Default loader rejects bad digest even when crypto.subtle is absent.
    const fetcher = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("different bytes"))
      .mockResolvedValueOnce(new Response(glbBytes))
      .mockResolvedValueOnce(new Response(glbBytes));
    vi.stubGlobal("crypto", {});
    try {
      const bad = await preloadManifestModels({
        slots: [{ kind: "model3d", slotId: "vessel", adoptedPath: "assets/body.glb", adoptedHash: "0".repeat(64) }],
      });
      expect(bad.failedSlotIds).toEqual(["vessel"]);
      expect(bad.get("vessel")).toMatchObject({
        status: "error",
        digestVerified: false,
        integrityStatus: "failed",
      });
      expect(bad.get("vessel")?.error).toMatch(/digest mismatch/);
      bad.dispose();

      // 2. Default loader verifies matching digest without crypto.subtle and records a read-only verification sidecar.
      const good = await preloadManifestModels({
        slots: [{ kind: "model3d", slotId: "vessel", adoptedPath: "assets/body.glb", adoptedHash: exactDigest }],
      });
      expect(good.allLoaded).toBe(true);
      expect(good.get("vessel")).toMatchObject({
        status: "loaded",
        digestVerified: true,
        integrityStatus: "verified",
        verifiedHash: exactDigest,
      });
      const loadedMesh = good.getScene("vessel")?.getObjectByName("VesselHull") as THREE.Mesh;
      const audit = (globalThis as Record<symbol, { verifiedModel(g: THREE.BufferGeometry): unknown }>)[Symbol.for("pressmake.surfaceSourceRegistry")]!;
      expect(Object.keys(audit).sort()).toEqual(["get", "verifiedModel"]);
      expect(audit.verifiedModel(loadedMesh.geometry)).toEqual({ hash: exactDigest, slotId: "vessel" });
      expect(loadedMesh.geometry.userData.pressmakeVerifiedModelHash).toBeUndefined();
      const forged = loadedMesh.geometry.clone();
      forged.userData.pressmakeVerifiedModelHash = exactDigest;
      expect(audit.verifiedModel(forged)).toBeUndefined();
      const blank = await preloadManifestModels({
        slots: [{ kind: "model3d", slotId: "blank", adoptedPath: "assets/body.glb", adoptedHash: "   " }],
      });
      expect(blank.get("blank")?.status).toBe("error");
      expect(blank.get("blank")?.error).toMatch(/digest mismatch/);
      blank.dispose();
      good.dispose();

      // 3. Default loader marks legacy hash-less slot explicitly unverified_missing_hash.
      const legacy = await preloadManifestModels({
        slots: [{ kind: "model3d", slotId: "vessel", adoptedPath: "assets/body.glb" }],
      });
      expect(legacy.get("vessel")).toMatchObject({
        status: "loaded",
        digestVerified: false,
        integrityStatus: "unverified_missing_hash",
      });
      legacy.dispose();
    } finally {
      fetcher.mockRestore();
      vi.unstubAllGlobals();
    }

    // 4. Injected custom loader cannot verify raw bytes and MUST be reported as unverified_custom_loader.
    const custom = await preloadManifestModels(
      { slots: [{ kind: "model3d", slotId: "vessel", adoptedPath: "assets/body.glb", adoptedHash: exactDigest }] },
      { loadAsync: async () => ({ scene: makeRawVoxaModel(), animations: [] }) },
    );
    expect(custom.allLoaded).toBe(true);
    expect(custom.get("vessel")).toMatchObject({
      status: "loaded",
      digestVerified: false,
      integrityStatus: "unverified_custom_loader",
    });
    expect(custom.get("vessel")?.verifiedHash).toBeUndefined();
    custom.dispose();
  });

  it("keeps GLTF-loaded dressing meshes 100% compatible with createInstancedDressing and mergeRigidDressing while preserving sidecar surface metadata", async () => {
    const bytes = makeMinimalGlb(undefined, "PaintedIron");
    const digest = sha256HexBytes(bytes);
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(bytes));
    try {
      const loader = createConfiguredGltfLoader({ surfaceEvidence: true });
      const gltf = await loadConfiguredGlb(loader, "https://example.invalid/lantern.glb", new AbortController().signal, digest);
      const meshA = gltf.scene.children[0] as THREE.Mesh;
      expect(meshA).toBeInstanceOf(THREE.Mesh);
      // Red Line 1: ZERO unknown keys written to mesh.userData or its ancestors!
      expect(Object.keys(meshA.userData)).toEqual([]);
      expect("pressmakeSurfaceSource" in meshA.userData).toBe(false);
      expect(Object.keys(gltf.scene.userData)).toEqual([]);
      expect(meshA.geometry.userData.pressmakeVerifiedModelHash).toBeUndefined();

      const metaA = getSurfaceSourceMetadata(meshA);
      expect(metaA).toBeDefined();
      expect(metaA!.sources).toEqual([{ material: "PaintedIron", channels: [] }]);
      expect(metaA!.positionSample).toMatch(/^[a-f0-9]{1,8}$/);

      // Cloned mesh shares geometry and retains sidecar metadata with zero userData mutation.
      const meshB = meshA.clone();
      meshB.position.set(2, 0, 0);
      expect(Object.keys(meshB.userData)).toEqual([]);
      expect(getSurfaceSourceMetadata(meshB)).toEqual(metaA);

      // Explicit copy helper preserves metadata even across an independently cloned geometry.
      const detachedClone = new THREE.Mesh(meshA.geometry.clone(), meshA.material);
      expect(getSurfaceSourceMetadata(detachedClone)).toBeUndefined();
      copySurfaceSourceMetadata(meshA, detachedClone, false);
      expect(getSurfaceSourceMetadata(detachedClone)).toEqual(metaA);

      // Replacing geometry invalidates stale object-level position sample.
      const swapped = meshA.clone();
      copySurfaceSourceMetadata(meshA, swapped);
      swapped.geometry = new THREE.BoxGeometry(1, 1, 1);
      expect(getSurfaceSourceMetadata(swapped)).toBeUndefined();

      // Mount under a clean dressing parent and verify ZERO rejections in both #120 batchers!
      const dressingParent = new THREE.Group();
      dressingParent.add(meshA, meshB);
      const sources = [
        { id: "lantern-1", mesh: meshA, decorative: true as const, editUnit: "street", fixed: true as const },
        { id: "lantern-2", mesh: meshB, decorative: true as const, editUnit: "street", fixed: true as const },
      ];
      const instanced = createInstancedDressing(sources, 8);
      expect(instanced.rejected).toEqual([]);
      expect(instanced.chunks).toHaveLength(1);
      expect(instanced.chunks[0]!.mesh.count).toBe(2);
      instanced.dispose();

      const rigid = mergeRigidDressing(sources);
      expect(rigid.rejected).toEqual([]);
      expect(rigid.mesh).toBeInstanceOf(THREE.Mesh);
      rigid.dispose();
    } finally {
      fetcher.mockRestore();
    }

    // Plugin gracefully degrades when parser.associations is missing and across multi-scene GLTFs.
    const fallbackMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ name: "FallbackMat" }));
    const sceneA = new THREE.Group();
    const sceneB = new THREE.Group().add(fallbackMesh);
    const plugin = modelSurfacePlugin({ json: {} } as unknown as Parameters<typeof modelSurfacePlugin>[0]);
    expect(() =>
      plugin.afterRoot?.({ scene: sceneA, scenes: [sceneA, sceneB] } as unknown as Parameters<NonNullable<typeof plugin.afterRoot>>[0]),
    ).not.toThrow();
    expect(Object.keys(fallbackMesh.userData)).toEqual([]);
    expect(getSurfaceSourceMetadata(fallbackMesh)?.sources).toEqual([{ material: "FallbackMat", channels: [] }]);
  });

  it("checks integrity, propagates decoder errors, tracks attachment and excludes probe-camera draws", async () => {
    const camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
    camera.position.z = 6;
    const parent = new THREE.Scene();
    const options = { slotId: "body", levels, role: "supporting" as const, camera, parent };
    const bytes = new Response("broken");
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(bytes)
      .mockResolvedValueOnce(new Response("not a glb"));
    try {
      await expect(loadModelForRole({ ...options, levels: [{ ...levels[0]!, sha256: "a".repeat(64) }] }))
        .rejects.toThrow("digest mismatch");
      await expect(loadModelForRole(options)).rejects.toThrow();
      expect(parent.children).toHaveLength(0);
    } finally { fetcher.mockRestore(); }
    const { GLTFLoader } = await import("three/addons/loaders/GLTFLoader.js");
    const scene = makeRawVoxaModel();
    const loader = vi.spyOn(GLTFLoader.prototype, "loadAsync").mockResolvedValue({
      scene, scenes: [scene], animations: [],
    } as unknown as Awaited<ReturnType<InstanceType<typeof GLTFLoader>["loadAsync"]>>);
    try {
      const handle = await loadModelForRole(options);
      const child = scene.children[0] as THREE.Mesh;
      const draw = (c: THREE.Camera) => child.onAfterRender({} as THREE.WebGLRenderer, parent, c,
        child.geometry, child.material as THREE.Material, new THREE.Group());
      draw(camera.clone());
      expect(handle.getTelemetry()).toMatchObject({ mounted: true, mainDraws: 0, visibleMeshes: 0, triangles: 12 });
      draw(camera);
      expect(handle.getTelemetry()).toMatchObject({ mainDraws: 1, visibleMeshes: 1 });
      scene.position.x = 20;
      expect(handle.getTelemetry().visibleInMainPass).toBe(false);
      scene.position.x = 0;
      child.visible = false;
      expect(handle.getTelemetry().visibleInMainPass).toBe(false);
      handle.dispose();
      expect(handle.getTelemetry()).toMatchObject({ loaded: false, mounted: false });
    } finally { loader.mockRestore(); }
  });
});

function makeRawVoxaModel(): THREE.Group {
  const group = new THREE.Group();
  const mat = new THREE.MeshStandardMaterial({
    color: 0x336699,
    metalness: 1.0,
    roughness: 0.05,
    envMapIntensity: 0,
  });
  // Exact Voxa 3D raw dimensions: width 0.105, height 0.15 (min.y = -0.075, max.y = 0.075), depth 0.078
  const geom = new THREE.BoxGeometry(0.105, 0.15, 0.078);
  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.set(0.02, 0, -0.01); // slightly off-center in X/Z, Y spans [-0.075, 0.075]
  group.add(mesh);
  return group;
}

describe("fitGlbToSlot (P2-8)", () => {
  it("normalizes a raw min.y=-0.075, size.y=0.15 model to min.y≈0, size.y≈2.35 with facingYawOffset, shadows, and PBR calibration", () => {
    const raw = makeRawVoxaModel();
    const clip = new THREE.AnimationClip("idle", 1.0, []);
    const result = fitGlbToSlot(raw, {
      targetHeight: 2.35,
      groundMinY: 0,
      centerXZ: true,
      facingYawOffset: Math.PI / 2,
      castShadow: true,
      receiveShadow: true,
      calibratePbr: true,
      animations: [clip],
    });

    expect(result.originalBounds.min[1]).toBeCloseTo(-0.075, 4);
    expect(result.originalBounds.size[1]).toBeCloseTo(0.15, 4);
    expect(result.scaleFactor).toBeCloseTo(2.35 / 0.15, 3);
    expect(result.facingYawOffset).toBeCloseTo(Math.PI / 2, 6);
    expect(result.content.rotation.y).toBeCloseTo(Math.PI / 2, 6);
    expect(result.root.position.toArray()).toEqual([0, 0, 0]);
    expect(result.root.rotation.toArray().slice(0, 3)).toEqual([0, 0, 0]);

    const box = new THREE.Box3().setFromObject(result.root);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    expect(box.min.y).toBeCloseTo(0, 4);
    expect(size.y).toBeCloseTo(2.35, 4);
    expect(center.x).toBeCloseTo(0, 4);
    expect(center.z).toBeCloseTo(0, 4);
    // Rotating by 90 deg swaps X (0.105) and Z (0.078) extents cleanly:
    const expectedScaledX = 0.078 * (2.35 / 0.15);
    const expectedScaledZ = 0.105 * (2.35 / 0.15);
    expect(size.x).toBeCloseTo(expectedScaledX, 3);
    expect(size.z).toBeCloseTo(expectedScaledZ, 3);

    expect(result.fittedBounds.min[1]).toBeCloseTo(0, 4);
    expect(result.fittedBounds.size[1]).toBeCloseTo(2.35, 4);
    expect(result.meshCount).toBe(1);
    expect(result.hasAnimations).toBe(true);
    expect(result.animations).toEqual([clip]);

    const mesh = raw.children[0] as THREE.Mesh;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    expect(mesh.castShadow).toBe(true);
    expect(mesh.receiveShadow).toBe(true);
    expect(mat.metalness).toBeLessThanOrEqual(0.7);
    expect(mat.roughness).toBeGreaterThanOrEqual(0.25);
    expect(mat.envMapIntensity).toBeGreaterThanOrEqual(1.05);
  });

  it("ignores invisible or userData.ignoreBounds=true VFX children when fitting", () => {
    const raw = makeRawVoxaModel();
    const hiddenVfx = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), new THREE.MeshBasicMaterial());
    hiddenVfx.visible = false;
    raw.add(hiddenVfx);

    const ignoredVfx = new THREE.Mesh(new THREE.BoxGeometry(10, 10, 10), new THREE.MeshBasicMaterial());
    ignoredVfx.userData.ignoreBounds = true;
    raw.add(ignoredVfx);

    const result = fitGlbToSlot(raw, { targetHeight: 2.35, groundMinY: 0 });
    const visibleBox = computeVisibleObjectBounds(result.root);
    expect(visibleBox.min.y).toBeCloseTo(0, 4);
    expect(visibleBox.getSize(new THREE.Vector3()).y).toBeCloseTo(2.35, 4);
  });

  it("fits a bound skin once, preserves finite transforms on zero height and rolls back invalid bounds", () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const count = geometry.getAttribute("position").count;
    const weights = new Float32Array(count * 4);
    for (let i = 0; i < weights.length; i += 4) weights[i] = 1;
    geometry.setAttribute("skinWeight", new THREE.BufferAttribute(weights, 4));
    geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(new Uint16Array(count * 4), 4));
    const skinned = new THREE.SkinnedMesh(geometry, new THREE.MeshStandardMaterial());
    const joint = new THREE.Bone();
    skinned.add(joint);
    skinned.bind(new THREE.Skeleton([joint]));
    const fitted = fitGlbToSlot(skinned, { targetHeight: 2.5, groundMinY: 1 });
    expect(fitted.fittedBounds.min[1]).toBeCloseTo(1);
    expect(fitted.fittedBounds.size[1]).toBeCloseTo(2.5);

    const flat = new THREE.Mesh(new THREE.BoxGeometry(1, 0, 1));
    expect(fitGlbToSlot(flat, { targetHeight: 2 }).scaleFactor).toBe(1);
    expect(flat.position.toArray().every(Number.isFinite)).toBe(true);

    const invalid = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
    invalid.geometry.boundingBox = new THREE.Box3(new THREE.Vector3(NaN, 0, 0), new THREE.Vector3(1, 1, 1));
    const sibling = new THREE.Object3D();
    const parent = new THREE.Group().add(invalid, sibling);
    expect(() => fitGlbToSlot(invalid, { targetHeight: 2 })).toThrow(/finite/i);
    expect(parent.children).toEqual([invalid, sibling]);
    expect(invalid.scale.toArray()).toEqual([1, 1, 1]);
  });

  it("Y10: keeps anti-dark clamp without IBL and preserves true chrome/mirror PBR (metalness=0.98, roughness=0.08) with scene or material IBL", () => {
    const makeChromeGroup = (opts: {
      metalness?: number;
      roughness?: number;
      envMapIntensity?: number;
      envMap?: THREE.Texture | null;
      physical?: boolean;
    } = {}) => {
      const group = new THREE.Group();
      const mat = opts.physical
        ? new THREE.MeshPhysicalMaterial({
            color: 0xffffff,
            metalness: opts.metalness ?? 0.98,
            roughness: opts.roughness ?? 0.08,
            envMapIntensity: opts.envMapIntensity ?? 1.4,
            envMap: opts.envMap ?? null,
          })
        : new THREE.MeshStandardMaterial({
            color: 0xffffff,
            metalness: opts.metalness ?? 0.98,
            roughness: opts.roughness ?? 0.08,
            envMapIntensity: opts.envMapIntensity ?? 1.4,
            envMap: opts.envMap ?? null,
          });
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
      group.add(mesh);
      return { group, mesh, mat };
    };

    const envTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);

    // 1. Without IBL (no scene.environment and no mat.envMap): anti-dark fallback clamp STILL prevents pure-black metal.
    const noIbl = makeChromeGroup({ metalness: 0.98, roughness: 0.08, envMapIntensity: 0 });
    fitGlbToSlot(noIbl.group, { targetHeight: 2 });
    expect(noIbl.mat.metalness).toBeLessThanOrEqual(0.7);
    expect(noIbl.mat.roughness).toBeGreaterThanOrEqual(0.25);
    expect(noIbl.mat.envMapIntensity).toBeGreaterThanOrEqual(1.05);

    // Scene with environmentIntensity = 0 counts as missing effective IBL -> still clamps.
    const darkScene = new THREE.Scene();
    darkScene.environment = envTex;
    darkScene.environmentIntensity = 0;
    const zeroIntensity = makeChromeGroup({ metalness: 0.98, roughness: 0.08, envMapIntensity: 0 });
    fitGlbToSlot(zeroIntensity.group, { scene: darkScene });
    expect(zeroIntensity.mat.metalness).toBeLessThanOrEqual(0.7);
    expect(zeroIntensity.mat.roughness).toBeGreaterThanOrEqual(0.25);

    // 2. With active scene.environment passed via options.scene -> preserves real chrome (0.98 / 0.08) and mirror glass (1.0 / 0.04).
    const iblScene = new THREE.Scene();
    iblScene.environment = envTex;
    const chromeCar = makeChromeGroup({ metalness: 0.98, roughness: 0.08, envMapIntensity: 1.6 });
    fitGlbToSlot(chromeCar.group, { scene: iblScene, targetHeight: 1.4 });
    expect(chromeCar.mat.metalness).toBeCloseTo(0.98, 6);
    expect(chromeCar.mat.roughness).toBeCloseTo(0.08, 6);
    expect(chromeCar.mat.envMapIntensity).toBeCloseTo(1.6, 6);

    const mirrorGlass = makeChromeGroup({ metalness: 1.0, roughness: 0.04, envMapIntensity: 0, physical: true });
    fitGlbToSlot(mirrorGlass.group, { scene: iblScene });
    expect(mirrorGlass.mat.metalness).toBeCloseTo(1.0, 6);
    expect(mirrorGlass.mat.roughness).toBeCloseTo(0.04, 6);
    // Zero envMapIntensity in an IBL scene is restored to 1.0 so reflections stay active.
    expect(mirrorGlass.mat.envMapIntensity).toBeCloseTo(1.0, 6);

    // 3. Auto-detects active IBL from ancestor THREE.Scene when object is already mounted in the scene.
    const mountedChrome = makeChromeGroup({ metalness: 0.98, roughness: 0.08, envMapIntensity: 1.2 });
    iblScene.add(mountedChrome.group);
    fitGlbToSlot(mountedChrome.group, { targetHeight: 2 });
    expect(mountedChrome.mat.metalness).toBeCloseTo(0.98, 6);
    expect(mountedChrome.mat.roughness).toBeCloseTo(0.08, 6);

    // 4. Per-material envMap preserves chrome on that mesh while still protecting an unlit sibling mesh without envMap.
    const mixedGroup = new THREE.Group();
    const envMat = new THREE.MeshStandardMaterial({ metalness: 0.98, roughness: 0.06, envMap: envTex });
    const bareMat = new THREE.MeshStandardMaterial({ metalness: 0.98, roughness: 0.06, envMapIntensity: 0 });
    mixedGroup.add(
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), envMat),
      new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), bareMat),
    );
    fitGlbToSlot(mixedGroup);
    expect(envMat.metalness).toBeCloseTo(0.98, 6);
    expect(envMat.roughness).toBeCloseTo(0.06, 6);
    expect(bareMat.metalness).toBeLessThanOrEqual(0.7);
    expect(bareMat.roughness).toBeGreaterThanOrEqual(0.25);

    // 5. Explicit per-asset disableAntiDarkClamp preserves metallic/glossy values while clamping NaN / out-of-range [0, 1].
    const optOut = makeChromeGroup({ metalness: 0.98, roughness: 0.08, envMapIntensity: 1.25 });
    fitGlbToSlot(optOut.group, { disableAntiDarkClamp: true });
    expect(optOut.mat.metalness).toBeCloseTo(0.98, 6);
    expect(optOut.mat.roughness).toBeCloseTo(0.08, 6);

    const outOfBounds = makeChromeGroup({ metalness: 1.7, roughness: -0.25, envMapIntensity: Number.NaN });
    fitGlbToSlot(outOfBounds.group, { scene: iblScene });
    expect(outOfBounds.mat.metalness).toBe(1);
    expect(outOfBounds.mat.roughness).toBeCloseTo(0.04, 6);
    expect(outOfBounds.mat.envMapIntensity).toBe(1);

    const nanMat = makeChromeGroup({ metalness: Number.NaN, roughness: Number.NaN });
    fitGlbToSlot(nanMat.group, { scene: iblScene });
    expect(nanMat.mat.metalness).toBe(0);
    expect(nanMat.mat.roughness).toBe(0.5);

    envTex.dispose();
  });

  it("Y10: preloadManifestModels forwards batch scene IBL to fitted slots", async () => {
    const iblScene = new THREE.Scene();
    const envTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    iblScene.environment = envTex;
    const loader: ManifestGltfLoaderLike = {
      loadAsync: vi.fn(async () => {
        const group = new THREE.Group();
        const mat = new THREE.MeshStandardMaterial({ metalness: 0.98, roughness: 0.08, envMapIntensity: 1.5 });
        group.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat));
        return { scene: group, animations: [] };
      }),
    };
    const res = await preloadManifestModels(
      {
        schemaVersion: 1,
        slots: [{ slotId: "chrome-supercar", kind: "model3d", adoptedPath: "assets/supercar.glb" }],
      },
      loader,
      {
        scene: iblScene,
        fitOptionsBySlot: { "chrome-supercar": { targetHeight: 1.3 } },
      },
    );
    const mesh = res.get("chrome-supercar")?.fitted?.content.children[0] as THREE.Mesh;
    const mat = mesh.material as THREE.MeshStandardMaterial;
    expect(mat.metalness).toBeCloseTo(0.98, 6);
    expect(mat.roughness).toBeCloseTo(0.08, 6);
    expect(mat.envMapIntensity).toBeCloseTo(1.5, 6);
    res.dispose();
    envTex.dispose();
  });
});

describe("GLB calibration while studio IBL is pending", () => {
  const authored = { metalness: 0.9, roughness: 0.14, envMapIntensity: 1 };
  const fallback = { metalness: 0.7, roughness: 0.25, envMapIntensity: 1.05 };
  const mesh = () => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshPhysicalMaterial(authored));

  function deferred(scene = new THREE.Scene()) {
    let resolve!: (texture: THREE.DataTexture) => void;
    let reject!: (error: Error) => void;
    const request = new Promise<THREE.DataTexture>((accept, fail) => { resolve = accept; reject = fail; });
    const handle = createStudioIblEnvironment(null, scene, {
      hdrUrl: "local.hdr", loader: { loadAsync: () => request },
    });
    return { scene, handle, resolve, reject };
  }

  it("restores a shared manifest material once, preserving maps and independent game edits", async () => {
    const { scene, handle, resolve } = deferred();
    const first = mesh(), material = first.material;
    const map = material.metalnessMap = new THREE.Texture();
    const second = new THREE.Mesh(first.geometry, [new THREE.MeshStandardMaterial(), material]);
    const add = vi.spyOn(material, "addEventListener"), remove = vi.spyOn(material, "removeEventListener");
    const batch = await preloadManifestModels(
      { slots: [{ slotId: "hero", kind: "model3d", adoptedPath: "hero.glb" }] },
      { loadAsync: async () => ({ scene: new THREE.Group().add(first, second) }) },
      { scene, fitOptionsBySlot: { hero: {} } },
    );
    expect(batch.allLoaded).toBe(true);
    expect(scene.environment).toBeNull();
    expect(material).toMatchObject(fallback);
    expect(add).toHaveBeenCalledOnce();
    first.material = new THREE.MeshPhysicalMaterial();
    material.roughness = 0.39;
    resolve(new THREE.DataTexture());
    await handle.ready;
    expect(handle.source()).toBe("hdr");
    expect(second.material[1]).toBe(material);
    expect(material).toMatchObject({ ...authored, roughness: 0.39 });
    expect(material.metalnessMap).toBe(map);
    expect(remove).toHaveBeenCalledWith("dispose", add.mock.calls[0]![1]);
    batch.dispose();
    handle.dispose();
  });

  it("uses lit sanity guards and snapshots explicit limits on a 404 procedural recovery", async () => {
    const { scene, handle, reject } = deferred();
    const invalid = mesh(), extreme = mesh(), limited = mesh();
    Object.assign(invalid.material, { metalness: NaN, roughness: Infinity, envMapIntensity: -Infinity });
    Object.assign(extreme.material, { metalness: 2, roughness: -1, envMapIntensity: 0 });
    scene.add(invalid, extreme);
    fitGlbToSlot(invalid);
    fitGlbToSlot(extreme);
    const limits = { scene, maxMetalness: 0.8, minRoughness: 0.2, maxRoughness: 0.4, minEnvMapIntensity: 1.4 };
    fitGlbToSlot(limited, { pbrCalibration: limits });
    limits.maxMetalness = 0.25;
    expect(invalid.material).toMatchObject({ metalness: 0, roughness: 0.92, envMapIntensity: 1.05 });
    expect(extreme.material).toMatchObject(fallback);
    reject(new Error("404"));
    await handle.ready;
    expect(handle.source()).toBe("procedural");
    expect(invalid.material).toMatchObject({ metalness: 0, roughness: 0.5, envMapIntensity: 1 });
    expect(extreme.material).toMatchObject({ metalness: 1, roughness: 0.04, envMapIntensity: 1 });
    expect(limited.material).toMatchObject({ metalness: 0.8, roughness: 0.2, envMapIntensity: 1.4 });
    handle.dispose();
  });

  it("respects explicit darkness, opt-outs and per-material maps", async () => {
    const { scene, handle, resolve } = deferred();
    const dark = mesh(), nested = mesh(), raw = mesh(), opted = mesh(), mapped = mesh();
    fitGlbToSlot(dark, { scene, hasEnvironment: false });
    fitGlbToSlot(nested, { scene, pbrCalibration: { hasEnvironment: false } });
    raw.material.metalness = 1.2;
    fitGlbToSlot(raw, { scene, calibratePbr: false });
    opted.material.envMapIntensity = 0;
    fitGlbToSlot(opted, { scene, disableAntiDarkClamp: true });
    mapped.material.envMap = new THREE.Texture();
    fitGlbToSlot(mapped, { scene });
    expect(mapped.material).toMatchObject(authored);
    resolve(new THREE.DataTexture());
    await handle.ready;
    expect(dark.material).toMatchObject(fallback);
    expect(nested.material).toMatchObject(fallback);
    expect(raw.material.metalness).toBe(1.2);
    expect(opted.material).toMatchObject({ ...authored, envMapIntensity: 0 });
    expect(mapped.material).toMatchObject(authored);
    handle.dispose();
  });

  it("honors a re-fit with explicit overrides before the same HDR arrives", async () => {
    const { scene, handle, resolve } = deferred();
    const dark = mesh(), raw = mesh(), limited = mesh();
    for (const car of [dark, raw, limited]) fitGlbToSlot(car, { scene });
    fitGlbToSlot(dark, { scene, hasEnvironment: false });
    fitGlbToSlot(raw, { scene, calibratePbr: false });
    fitGlbToSlot(limited, { scene, pbrCalibration: { maxMetalness: 0.8 } });
    resolve(new THREE.DataTexture());
    await handle.ready;
    expect(dark.material).toMatchObject(fallback);
    expect(raw.material).toMatchObject(fallback);
    expect(limited.material).toMatchObject({ ...authored, metalness: 0.8 });
    handle.dispose();
  });

  it("ignores disposed, replaced, remapped and relocated materials", async () => {
    const { scene, handle, resolve } = deferred();
    const disposed = mesh(), replaced = mesh(), mapped = mesh(), moved = mesh();
    const original = replaced.material;
    fitGlbToSlot(new THREE.Group().add(disposed, replaced, mapped, moved), { scene });
    disposed.material.dispose();
    replaced.material = new THREE.MeshPhysicalMaterial(fallback);
    mapped.material.envMap = new THREE.Texture();
    new THREE.Scene().add(moved);
    resolve(new THREE.DataTexture());
    await handle.ready;
    for (const mat of [disposed.material, original, replaced.material, mapped.material, moved.material]) {
      expect(mat).toMatchObject(fallback);
    }
    handle.dispose();
  });

  it.each(["disabled", "disposed"] as const)("drops pending changes when the handle is %s", async action => {
    const { scene, handle, resolve } = deferred();
    const car = mesh();
    const remove = vi.spyOn(car.material, "removeEventListener");
    fitGlbToSlot(car, { scene });
    if (action === "disposed") handle.dispose();
    else handle.setIntensity(0);
    resolve(new THREE.DataTexture());
    await handle.ready;
    expect(remove).toHaveBeenCalledOnce();
    expect(car.material).toMatchObject(fallback);
    handle.dispose();
  });
});

describe("preloadManifestModels (P2-8)", () => {
  const manifest: AssetsManifestLike = {
    schemaVersion: 1,
    slots: [
      { slotId: "hero-blue", kind: "model3d", adoptedPath: "assets/models/hero-blue.glb" },
      { slotId: "enemy-red", kind: "model3d", adoptedPath: "assets/models/enemy-red.glb" },
      { slotId: "boss-guardian", kind: "model3d", adoptedPath: "assets/models/boss.glb" },
      { slotId: "ui-icon", kind: "sprite", adoptedPath: "assets/ui-icon.png" },
    ],
  };

  it("concurrently preloads model3d slots, ignores non-model3d slots, and applies optional fitGlbToSlot", async () => {
    const requestedUrls: string[] = [];
    const loader: ManifestGltfLoaderLike = {
      loadAsync: vi.fn(async (url: string) => {
        requestedUrls.push(url);
        return {
          scene: makeRawVoxaModel(),
          animations: [new THREE.AnimationClip(`clip:${url}`, 0.5, [])],
        };
      }),
    };

    const preloaded = await preloadManifestModels(manifest, loader, {
      baseUrl: "/game/",
      fitOptionsBySlot: {
        "hero-blue": { targetHeight: 2.35 },
        "boss-guardian": { targetHeight: 3.15 },
      },
    });

    expect(preloaded.allLoaded).toBe(true);
    expect(preloaded.loadedSlotIds).toEqual(["hero-blue", "enemy-red", "boss-guardian"]);
    expect(preloaded.failedSlotIds).toEqual([]);
    expect(preloaded.timedOutSlotIds).toEqual([]);
    expect(requestedUrls).toEqual([
      "/game/assets/models/hero-blue.glb",
      "/game/assets/models/enemy-red.glb",
      "/game/assets/models/boss.glb",
    ]);

    const hero = preloaded.get("hero-blue")!;
    expect(hero.status).toBe("loaded");
    expect(hero.fitted?.fittedBounds.size[1]).toBeCloseTo(2.35, 3);
    expect(hero.scene?.userData.assetSlotId).toBe("hero-blue");
    expect(hero.animations).toHaveLength(1);

    const boss = preloaded.get("boss-guardian")!;
    expect(boss.fitted?.fittedBounds.size[1]).toBeCloseTo(3.15, 3);

    expect(preloaded.get("ui-icon")).toBeUndefined();
    preloaded.dispose();
  });

  it("gracefully degrades per-slot errors and timeouts without hanging or failing healthy slots", async () => {
    vi.useFakeTimers();
    try {
      const loader: ManifestGltfLoaderLike = {
        loadAsync: vi.fn((url: string) => {
          if (url.includes("hero-blue")) {
            return Promise.resolve({ scene: makeRawVoxaModel(), animations: [] });
          }
          if (url.includes("enemy-red")) {
            return Promise.reject(new Error("404 Not Found"));
          }
          // boss-guardian stalls indefinitely
          return new Promise(() => {});
        }),
      };

      const pending = preloadManifestModels(manifest, loader, {
        slotTimeoutMs: 100,
        timeoutMs: 500,
      });

      await vi.advanceTimersByTimeAsync(110);
      const res = await pending;

      expect(res.allLoaded).toBe(false);
      expect(res.loadedSlotIds).toEqual(["hero-blue"]);
      expect(res.failedSlotIds).toEqual(["enemy-red"]);
      expect(res.timedOutSlotIds).toEqual(["boss-guardian"]);

      expect(res.get("hero-blue")?.status).toBe("loaded");
      expect(res.getScene("hero-blue")).not.toBeNull();

      expect(res.get("enemy-red")?.status).toBe("error");
      expect(res.get("enemy-red")?.error).toContain("404 Not Found");
      expect(res.getScene("enemy-red")).toBeNull();

      expect(res.get("boss-guardian")?.status).toBe("timeout");
      expect(res.get("boss-guardian")?.error).toMatch(/Timed out/i);
      expect(res.getScene("boss-guardian")).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      res.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("isolates callback failures and disposes scenes that arrive after cancellation", async () => {
    const controller = new AbortController();
    const scene = makeRawVoxaModel();
    const disposed = vi.spyOn((scene.children[0] as THREE.Mesh).geometry, "dispose");
    let finish!: (result: { scene: THREE.Object3D }) => void;
    let loadSignal: AbortSignal | undefined;
    const pending = preloadManifestModels(manifest, {
      loadAsync: () => Promise.reject(new Error("Expected the cancellable path")),
      loadWithSignal: (_url, signal) => {
        loadSignal = signal;
        return new Promise((resolve) => { finish = resolve; });
      },
    }, {
      slotIds: ["hero-blue", "enemy-red"],
      signal: controller.signal,
      resolveUrl: (slot) => {
        if (slot.slotId === "enemy-red") throw new Error("Failed to resolve path");
        return slot.adoptedPath;
      },
      onSlotSettled: () => { throw new Error("Broken notification"); },
    });
    await Promise.resolve();
    controller.abort();
    const result = await pending;
    expect(result.failedSlotIds).toEqual(["hero-blue", "enemy-red"]);
    expect(loadSignal?.aborted).toBe(true);
    finish({ scene });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(disposed).toHaveBeenCalledTimes(1);
  });
});
