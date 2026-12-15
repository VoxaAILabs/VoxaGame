import * as THREE from "three";
import { describe, expect, it, vi } from "vitest";
import {
  computeVisibleObjectBounds,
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

  it("checks the manifest digest even on a local device without Web Crypto", async () => {
    const slot = { kind: "model3d", slotId: "vessel", adoptedPath: "assets/body.glb", adoptedHash: "0".repeat(64) };
    const fetcher = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("different bytes"));
    vi.stubGlobal("crypto", {});
    try {
      const loaded = await preloadManifestModels({ slots: [slot] });
      expect(loaded.failedSlotIds).toEqual(["vessel"]);
      expect(loaded.get("vessel")?.error).toMatch(/digest mismatch/);
      loaded.dispose();
    } finally {
      fetcher.mockRestore();
      vi.unstubAllGlobals();
    }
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
