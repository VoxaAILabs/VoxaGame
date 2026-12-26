import * as THREE from "three";
import { bindVerifiedInstance } from "./model-surfaces.js";
import { createPlayAssetCache, buildPlayAssetCacheKey, type GlbAssetLease } from "./play-resources/asset-cache.js";
import { createConfiguredGltfLoader, loadConfiguredGlb } from "./actor-loader.js";
import { computeVisibleObjectBounds, hasVisibleBoundsAncestry } from "./visible-object-bounds.js";

export { computeVisibleObjectBounds };

const slotYawAxis = new THREE.Vector3(0, 1, 0);

export interface FitGlbPbrCalibrationOptions {
  /** Maximum metalness allowed under anti-dark fallback when IBL is absent (default 0.7; preserved up to 1.0 when IBL is active). */
  readonly maxMetalness?: number;
  /** Minimum roughness clamp (default 0.25 without IBL; default 0.04 when IBL is active or anti-dark clamp is disabled). */
  readonly minRoughness?: number;
  /** Maximum roughness clamp (default 0.92 without IBL; default 1.0 when IBL is active or anti-dark clamp is disabled). */
  readonly maxRoughness?: number;
  /** Minimum `envMapIntensity` floor for standard/physical materials (default 1.05 without IBL; 1.0 only for non-positive/NaN values with IBL). */
  readonly minEnvMapIntensity?: number;
  /** Optional target scene inspected for active `scene.environment` IBL before mounting. */
  readonly scene?: THREE.Scene | null;
  /** Optional explicit override declaring whether active IBL environment reflections are present. */
  readonly hasEnvironment?: boolean;
  /** Explicitly disable automatic anti-dark metalness/roughness clamping while keeping `[0, 1]` / NaN sanity guards. */
  readonly disableAntiDarkClamp?: boolean;
}

export interface FitGlbToSlotOptions {
  /** Desired height in world meters along Y. When omitted or <= 0, keeps original scale. */
  readonly targetHeight?: number;
  /** Ground contact height for `box.min.y` after normalization (default 0). */
  readonly groundMinY?: number;
  /** Center X and Z around local 0 (default true). */
  readonly centerXZ?: boolean;
  /** Yaw rotation offset in radians applied around +Y so the asset faces local +Z forward (default 0). */
  readonly facingYawOffset?: number;
  /** Optional yaw rotation offset in degrees (used when `facingYawOffset` is omitted). */
  readonly facingYawDeg?: number;
  /** Enable `castShadow` on all renderable meshes (default true). */
  readonly castShadow?: boolean;
  /** Enable `receiveShadow` on all renderable meshes (default true). */
  readonly receiveShadow?: boolean;
  /** Calibrate PBR materials against pitch-black/over-metallic AI exports when IBL is absent (default true). */
  readonly calibratePbr?: boolean;
  /** Optional target scene inspected for active `scene.environment` IBL when fitting before mounting. */
  readonly scene?: THREE.Scene | null;
  /** Optional explicit override declaring whether active IBL environment reflections are present. */
  readonly hasEnvironment?: boolean;
  /** Explicitly disable automatic anti-dark clamping for this asset while keeping `[0, 1]` / NaN sanity guards. */
  readonly disableAntiDarkClamp?: boolean;
  /** Optional overrides for PBR calibration thresholds. */
  readonly pbrCalibration?: FitGlbPbrCalibrationOptions;
  /** Optional animation clips from the GLTF container to include in the returned metadata. */
  readonly animations?: readonly THREE.AnimationClip[];
}

export interface FitGlbToSlotBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
  readonly size: readonly [number, number, number];
}

export interface FitGlbToSlotResult {
  /** Identity wrapper group holding the normalized model; safe to move/rotate freely in gameplay. */
  readonly root: THREE.Group;
  /** The normalized input object mounted inside `root`. */
  readonly content: THREE.Object3D;
  /** Bounds measured before fitting (in the input object's local frame). */
  readonly originalBounds: FitGlbToSlotBounds;
  /** Resulting bounds measured on `root` after fitting. */
  readonly fittedBounds: FitGlbToSlotBounds;
  /** Uniform scale multiplier applied to reach `targetHeight`. */
  readonly scaleFactor: number;
  /** Applied yaw offset in radians. */
  readonly facingYawOffset: number;
  /** Number of mesh nodes configured. */
  readonly meshCount: number;
  /** Number of bones found under the object. */
  readonly boneCount: number;
  /** Whether the asset carries animation clips. */
  readonly hasAnimations: boolean;
  /** Animation clips attached to this asset. */
  readonly animations: readonly THREE.AnimationClip[];
}

function serializeBox3(box: THREE.Box3): FitGlbToSlotBounds {
  if (box.isEmpty()) {
    return {
      min: [0, 0, 0],
      max: [0, 0, 0],
      size: [0, 0, 0],
    };
  }
  const size = box.getSize(new THREE.Vector3());
  if (![...box.min, ...box.max, ...size].every(Number.isFinite)) throw new Error("Model bounds must be finite");
  const round = (v: number): number => Number(v.toFixed(6));
  return {
    min: [round(box.min.x), round(box.min.y), round(box.min.z)],
    max: [round(box.max.x), round(box.max.y), round(box.max.z)],
    size: [round(size.x), round(size.y), round(size.z)],
  };
}

function findAncestorScene(obj: THREE.Object3D | null | undefined): THREE.Scene | null {
  let cur = obj ?? null;
  while (cur) {
    if ((cur as THREE.Scene).isScene) return cur as THREE.Scene;
    cur = cur.parent;
  }
  return null;
}

function sceneHasActiveEnvironment(scene: THREE.Scene | null | undefined): boolean {
  if (!scene?.environment) return false;
  const intensity = (scene as THREE.Scene & { environmentIntensity?: number }).environmentIntensity;
  return intensity === undefined || (Number.isFinite(intensity) && intensity > 0);
}

function clampUnitBound(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? THREE.MathUtils.clamp(value, 0, 1)
    : fallback;
}

interface CalibrateMeshContext {
  readonly sceneHasIbl: boolean;
  readonly hasEnvironment?: boolean | undefined;
  readonly disableAntiDarkClamp: boolean;
}

function calibrateMeshMaterials(
  mesh: THREE.Mesh,
  pbr: FitGlbPbrCalibrationOptions | undefined,
  context: CalibrateMeshContext,
): void {
  const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
  for (const mat of mats) {
    if (!mat) continue;
    const std = mat as THREE.MeshStandardMaterial;
    if (std.isMeshStandardMaterial || (std as THREE.MeshPhysicalMaterial).isMeshPhysicalMaterial) {
      const hasMaterialEnvMap = Boolean(std.envMap);
      const hasIbl = hasMaterialEnvMap || (context.hasEnvironment ?? context.sceneHasIbl);
      const skipAntiDarkClamp =
        context.disableAntiDarkClamp ||
        hasIbl ||
        mesh.userData?.disableAntiDarkClamp === true ||
        mat.userData?.disableAntiDarkClamp === true;

      if (skipAntiDarkClamp) {
        const maxMetalness = pbr?.maxMetalness !== undefined ? clampUnitBound(pbr.maxMetalness, 1) : 1;
        const minRoughness = pbr?.minRoughness !== undefined ? clampUnitBound(pbr.minRoughness, 0.04) : 0.04;
        const maxRoughness = Math.max(
          minRoughness,
          pbr?.maxRoughness !== undefined ? clampUnitBound(pbr.maxRoughness, 1) : 1,
        );
        if (typeof std.metalness === "number") {
          std.metalness = Number.isFinite(std.metalness)
            ? THREE.MathUtils.clamp(std.metalness, 0, maxMetalness)
            : 0;
        }
        if (typeof std.roughness === "number") {
          std.roughness = Number.isFinite(std.roughness)
            ? THREE.MathUtils.clamp(std.roughness, minRoughness, maxRoughness)
            : 0.5;
        }
        const explicitEnvFloor =
          typeof pbr?.minEnvMapIntensity === "number" && Number.isFinite(pbr.minEnvMapIntensity)
            ? Math.max(0, pbr.minEnvMapIntensity)
            : undefined;
        if (typeof std.envMapIntensity !== "number" || !Number.isFinite(std.envMapIntensity) || std.envMapIntensity < 0) {
          std.envMapIntensity = explicitEnvFloor ?? 1;
        } else if (explicitEnvFloor !== undefined) {
          std.envMapIntensity = Math.max(std.envMapIntensity, explicitEnvFloor);
        } else if (hasIbl && std.envMapIntensity === 0) {
          std.envMapIntensity = 1;
        }
      } else {
        const maxMetalness = clampUnitBound(pbr?.maxMetalness, 0.7);
        const minRoughness = clampUnitBound(pbr?.minRoughness, 0.25);
        const maxRoughness = Math.max(minRoughness, clampUnitBound(pbr?.maxRoughness, 0.92));
        const minEnvMapIntensity =
          typeof pbr?.minEnvMapIntensity === "number" && Number.isFinite(pbr.minEnvMapIntensity)
            ? Math.max(0, pbr.minEnvMapIntensity)
            : 1.05;
        if (typeof std.metalness === "number") {
          std.metalness = Number.isFinite(std.metalness)
            ? THREE.MathUtils.clamp(std.metalness, 0, maxMetalness)
            : 0;
        }
        if (typeof std.roughness === "number") {
          std.roughness = Number.isFinite(std.roughness)
            ? THREE.MathUtils.clamp(std.roughness, minRoughness, maxRoughness)
            : maxRoughness;
        }
        if (typeof std.envMapIntensity === "number" && Number.isFinite(std.envMapIntensity)) {
          std.envMapIntensity = Math.max(std.envMapIntensity, minEnvMapIntensity);
        } else {
          std.envMapIntensity = minEnvMapIntensity;
        }
      }
      if (std.map && std.map.colorSpace === THREE.NoColorSpace) {
        std.map.colorSpace = THREE.SRGBColorSpace;
      }
      std.needsUpdate = true;
    }
  }
}

/**
 * Zero-sidecar runtime normalizer for raw or external GLB scenes:
 * grounds `min.y` to `groundMinY`, centers X/Z, scales uniformly to `targetHeight`,
 * applies `facingYawOffset`, configures shadows, and runs anti-dark PBR calibration.
 */
export function fitGlbToSlot(
  object: THREE.Object3D,
  options: FitGlbToSlotOptions = {},
): FitGlbToSlotResult {
  const groundMinY =
    typeof options.groundMinY === "number" && Number.isFinite(options.groundMinY) ? options.groundMinY : 0;
  const centerXZ = options.centerXZ !== false;
  const castShadow = options.castShadow !== false;
  const receiveShadow = options.receiveShadow !== false;
  const calibratePbr = options.calibratePbr !== false;
  const rawYaw =
    typeof options.facingYawOffset === "number" && Number.isFinite(options.facingYawOffset)
      ? options.facingYawOffset
      : typeof options.facingYawDeg === "number" && Number.isFinite(options.facingYawDeg)
        ? THREE.MathUtils.degToRad(options.facingYawDeg)
        : 0;

  const previousParent = object.parent;
  const ancestorScene = findAncestorScene(object);
  const resolvedScene = options.scene ?? options.pbrCalibration?.scene ?? ancestorScene;
  const explicitHasEnvironment = options.hasEnvironment ?? options.pbrCalibration?.hasEnvironment;
  const disableAntiDarkClamp =
    options.disableAntiDarkClamp === true ||
    options.pbrCalibration?.disableAntiDarkClamp === true ||
    object.userData?.disableAntiDarkClamp === true;
  const calibrateContext: CalibrateMeshContext = {
    sceneHasIbl: sceneHasActiveEnvironment(resolvedScene),
    hasEnvironment: explicitHasEnvironment,
    disableAntiDarkClamp,
  };
  const root = new THREE.Group();
  root.name = "pressmake_fitted_slot_root";
  const previousPosition = object.position.clone();
  const previousScale = object.scale.clone();
  const previousRotation = object.quaternion.clone();
  const previousIndex = previousParent?.children.indexOf(object) ?? -1;
  // Detach into an isolated identity root so fitting math is invariant to any parent world transform.
  root.add(object);

  try {
    const originalBox = computeVisibleObjectBounds(object, new THREE.Box3());
    const originalBounds = serializeBox3(originalBox);
    const originalHeight = originalBox.isEmpty() ? 0 : originalBox.max.y - originalBox.min.y;

    const targetHeight =
      typeof options.targetHeight === "number" && Number.isFinite(options.targetHeight) && options.targetHeight > 0
        ? options.targetHeight
        : undefined;
    const scaleFactor =
      targetHeight !== undefined && originalHeight > 1e-6 ? targetHeight / originalHeight : 1;
    if (!Number.isFinite(scaleFactor)) throw new Error("Model scale must be finite");

    if (rawYaw !== 0) {
      object.rotateOnWorldAxis(slotYawAxis, rawYaw);
    }
    if (scaleFactor !== 1) {
      object.scale.multiplyScalar(scaleFactor);
    }

    const transformedBox = computeVisibleObjectBounds(object, new THREE.Box3());
    if (!transformedBox.isEmpty()) {
      const dx = centerXZ ? -transformedBox.min.x * 0.5 - transformedBox.max.x * 0.5 : 0;
      const dy = groundMinY - transformedBox.min.y;
      const dz = centerXZ ? -transformedBox.min.z * 0.5 - transformedBox.max.z * 0.5 : 0;
      object.position.x += dx;
      object.position.y += dy;
      object.position.z += dz;
    }

    const fittedBox = computeVisibleObjectBounds(root, new THREE.Box3());
    const fittedBounds = serializeBox3(fittedBox);

    let meshCount = 0;
    let boneCount = 0;
    object.traverse((node) => {
      if ((node as THREE.Bone).isBone) boneCount += 1;
      const mesh = node as THREE.Mesh;
      if (mesh.isMesh) {
        meshCount += 1;
        mesh.castShadow = castShadow;
        mesh.receiveShadow = receiveShadow;
        if (calibratePbr) calibrateMeshMaterials(mesh, options.pbrCalibration, calibrateContext);
      }
    });

    if (previousParent) {
      previousParent.add(root);
      previousParent.children.splice(previousIndex, 0, previousParent.children.pop()!);
    }

    const embeddedAnimations = Array.isArray((object as { animations?: unknown }).animations)
      ? ((object as { animations: readonly THREE.AnimationClip[] }).animations)
      : [];
    const animations = options.animations ? [...options.animations] : [...embeddedAnimations];

    return {
      root,
      content: object,
      originalBounds,
      fittedBounds,
      scaleFactor: Number(scaleFactor.toFixed(6)),
      facingYawOffset: rawYaw,
      meshCount,
      boneCount,
      hasAnimations: animations.length > 0,
      animations,
    };
  } catch (error) {
    object.position.copy(previousPosition);
    object.quaternion.copy(previousRotation);
    object.scale.copy(previousScale);
    object.removeFromParent();
    if (previousParent) {
      previousParent.add(object);
      previousParent.children.splice(previousIndex, 0, previousParent.children.pop()!);
    }
    throw error;
  }
}

export interface ModelLod {
  readonly level: number;
  readonly url: string;
  readonly sha256?: string;
}
export type ModelRole = "primary" | "supporting" | "distant";

/** LOD 0 is the highest resolution. Never silently use raw intermediates or
 * pay for a primary mesh when a reduced level was requested. */
export function selectModelLod(levels: readonly ModelLod[], role: ModelRole): ModelLod {
  const choices = levels.filter(l => Number.isSafeInteger(l.level) && l.level >= 0 &&
    l.url.trim() && !/(?:^|[./_-])raw\.glb(?:[?#]|$)/i.test(l.url) &&
    (role === "primary" || l.level > 0)).sort((a, b) => a.level - b.level);
  const chosen = role === "distant" ? choices.at(-1) : choices[0];
  if (!chosen || (role === "primary" && chosen.level !== 0)) throw new Error("No suitable LOD for " + role);
  return chosen;
}

/** Load just the selected level, fail closed on decoding or integrity errors,
 * and count actual main-camera draws separately from scene attachment. */
export async function loadModelForRole(options: {
  slotId: string; role: ModelRole; levels: readonly ModelLod[];
  camera: THREE.Camera; parent?: THREE.Object3D; signal?: AbortSignal;
}) {
  const selected = selectModelLod(options.levels, options.role);
  const signal = options.signal ?? new AbortController().signal;
  const gltf = await loadConfiguredGlb(createConfiguredGltfLoader(), selected.url, signal, selected.sha256, options.slotId);
  const root = gltf.scene;
  const release = () => disposeLoadedObjects(gltfScenes(gltf));
  if (signal.aborted) { release(); signal.throwIfAborted(); }
  const stats = { slotId: options.slotId, role: options.role, level: selected.level,
    verifiedSha256: selected.sha256?.trim().toLowerCase() ?? null, meshes: 0, triangles: 0, mainDraws: 0 };
  const detach: (() => void)[] = [];
  const drawn = new Set<THREE.Mesh>();
  const frustum = new THREE.Frustum();
  const clip = new THREE.Matrix4();
  root.traverse(node => {
    const mesh = node as THREE.Mesh;
    if (!mesh.isMesh) return;
    const count = mesh.geometry.index?.count ?? mesh.geometry.getAttribute("position")?.count ?? 0;
    stats.triangles += Math.floor(count / 3);
    stats.meshes++;
    const prior = mesh.onAfterRender;
    const observe: typeof prior = function(this: THREE.Mesh, ...args) {
      prior.apply(this, args);
      if (args[2] === options.camera) {
        stats.mainDraws++;
        drawn.add(this);
      }
    };
    mesh.onAfterRender = observe;
    detach.push(() => { if (mesh.onAfterRender === observe) mesh.onAfterRender = prior; });
  });
  if (!stats.triangles) { release(); throw new Error("Selected LOD contains no triangle geometry"); }
  root.userData.pmLoadedAsset = stats;
  root.userData.assetSlotId = options.slotId;
  options.parent?.add(root);
  let disposed = false;
  return {
    root, animations: gltf.animations,
    getTelemetry: () => {
      let parent = root.parent;
      while (parent?.parent) parent = parent.parent;
      const mounted = !disposed && !!(parent as THREE.Scene | null)?.isScene;
      let visibleMeshes = 0;
      if (mounted && drawn.size) {
        const { camera } = options;
        camera.updateWorldMatrix(true, false);
        root.updateWorldMatrix(true, true);
        frustum.setFromProjectionMatrix(clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
          camera.coordinateSystem);
        for (const mesh of drawn) {
          if (!hasVisibleBoundsAncestry(mesh) || !camera.layers.test(mesh.layers)) continue;
          const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          if (materials.some(m => m.visible && (!m.transparent || m.opacity > 0)) && frustum.intersectsObject(mesh)) {
            visibleMeshes++;
          }
        }
      }
      // Draw history + current frustum eligibility. This cannot assert depth-test pixel coverage.
      return { ...stats, loaded: !disposed, mounted, visibleMeshes, visibleInMainPass: visibleMeshes > 0 };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      root.removeFromParent();
      drawn.clear();
      for (const fn of detach) fn();
      release();
    },
  };
}

export interface ManifestModelSlotLike {
  readonly slotId: string;
  readonly kind: string;
  readonly adoptedPath: string;
  readonly label?: string;
  readonly adoptedHash?: string;
}

export interface AssetsManifestLike {
  readonly schemaVersion?: number;
  readonly slots: readonly ManifestModelSlotLike[];
}

export interface GltfLikeResult {
  readonly scene: THREE.Object3D;
  readonly scenes?: readonly THREE.Object3D[];
  readonly animations?: readonly THREE.AnimationClip[];
}

export interface ManifestGltfLoaderLike {
  loadAsync(url: string): Promise<GltfLikeResult>;
  loadWithSignal?(url: string, signal: AbortSignal): Promise<GltfLikeResult>;
}

export interface PreloadManifestModelsOptions {
  /** Base URL prepended to relative `adoptedPath` values (default `"./"`). */
  readonly baseUrl?: string;
  /** Optional custom URL resolver for each slot (overrides `baseUrl`). */
  readonly resolveUrl?: (slot: ManifestModelSlotLike) => string;
  /** Optional subset of `slotId`s to preload; defaults to all `kind === "model3d"` slots. */
  readonly slotIds?: readonly string[];
  /** Per-slot load timeout in milliseconds (default 6000). */
  readonly slotTimeoutMs?: number;
  /** Overall preload batch timeout in milliseconds (default 10000). */
  readonly timeoutMs?: number;
  /** Repeated URLs with identical integrity requirements share immutable geometry
   * and textures within a batch. Set false before mutating either in place. */
  readonly shareResources?: boolean;
  /** Maximum concurrent loads (default 4). */
  readonly concurrency?: number;
  /** Cancel outstanding loads when a game times out or is disposed. */
  readonly signal?: AbortSignal;
  /** Optional target scene forwarded to `fitGlbToSlot` for IBL-aware PBR calibration. */
  readonly scene?: THREE.Scene | null;
  /** Optional explicit IBL presence flag forwarded to `fitGlbToSlot` unless overridden per slot. */
  readonly hasEnvironment?: boolean;
  /** Optional per-slot `fitGlbToSlot` options applied automatically upon load. */
  readonly fitOptionsBySlot?: Readonly<Record<string, FitGlbToSlotOptions>>;
  /** Optional callback fired as each slot settles (`loaded`, `timeout`, or `error`). */
  readonly onSlotSettled?: (entry: PreloadedManifestModelEntry) => void;
}

export type PreloadedManifestModelStatus = "loaded" | "timeout" | "error";

export type ManifestModelIntegrityStatus =
  | "verified"
  | "unverified_custom_loader"
  | "unverified_missing_hash"
  | "failed";

export interface PreloadedManifestModelEntry {
  readonly slotId: string;
  readonly url: string;
  readonly status: PreloadedManifestModelStatus;
  readonly gltf: GltfLikeResult | null;
  readonly scene: THREE.Object3D | null;
  readonly animations: readonly THREE.AnimationClip[];
  readonly fitted: FitGlbToSlotResult | null;
  /** True only when raw response bytes were hashed and matched `slot.adoptedHash`. */
  readonly digestVerified: boolean;
  /** Distinguishes verified default loads from custom loaders or legacy hash-less slots. */
  readonly integrityStatus: ManifestModelIntegrityStatus;
  readonly verifiedHash?: string;
  readonly error?: string;
  readonly durationMs: number;
}

export interface PreloadManifestModelsResult {
  readonly models: ReadonlyMap<string, PreloadedManifestModelEntry>;
  readonly loadedSlotIds: readonly string[];
  readonly failedSlotIds: readonly string[];
  readonly timedOutSlotIds: readonly string[];
  readonly allLoaded: boolean;
  get(slotId: string): PreloadedManifestModelEntry | undefined;
  getScene(slotId: string): THREE.Object3D | null;
  dispose(): void;
}

function resolveSlotUrl(slot: ManifestModelSlotLike, opts: PreloadManifestModelsOptions): string {
  if (opts.resolveUrl) return opts.resolveUrl(slot);
  const raw = slot.adoptedPath.trim();
  if (/^(?:https?:|data:|blob:|\/)/i.test(raw)) return raw;
  const cleaned = raw.replace(/^\.\//, "");
  const base = opts.baseUrl ?? "./";
  if (!base) return cleaned;
  return base.endsWith("/") ? `${base}${cleaned}` : `${base}/${cleaned}`;
}

function disposeLoadedObjects(roots: Iterable<THREE.Object3D>): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  const skeletons = new Set<THREE.Skeleton>();
  const instances = new Set<THREE.InstancedMesh>();
  for (const root of roots) {
    root.traverse((obj) => {
      if ((obj as THREE.InstancedMesh).isInstancedMesh) instances.add(obj as THREE.InstancedMesh);
      const mesh = obj as THREE.SkinnedMesh;
      if (mesh.isSkinnedMesh && mesh.skeleton) skeletons.add(mesh.skeleton);
      if (mesh.geometry) geometries.add(mesh.geometry);
      if (mesh.material) {
        for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
          if (m) materials.add(m);
        }
      }
    });
  }
  for (const mat of materials) {
    for (const val of Object.values(mat)) {
      if (val instanceof THREE.Texture) textures.add(val);
    }
  }
  for (const instance of instances) instance.dispose();
  for (const g of geometries) g.dispose();
  for (const t of textures) t.dispose();
  for (const m of materials) m.dispose();
  for (const skeleton of skeletons) skeleton.dispose();
}

function gltfScenes(gltf: GltfLikeResult): THREE.Object3D[] {
  return [gltf.scene, ...(gltf.scenes ?? [])].filter((scene) => scene?.isObject3D);
}

/**
 * Concurrently preloads `model3d` slots declared in `assets.manifest.json` with per-slot and batch
 * safety timeouts and graceful degradation. Designed to plug straight into `createOriginalThreeGame({
 * awaitAssetsReady: async () => { await preloadManifestModels(...); } })`.
 */
export async function preloadManifestModels(
  manifest: AssetsManifestLike | null | undefined,
  loader?: ManifestGltfLoaderLike | null,
  options: PreloadManifestModelsOptions = {},
): Promise<PreloadManifestModelsResult> {
  const models = new Map<string, PreloadedManifestModelEntry>();
  const allowSet = options.slotIds ? new Set(options.slotIds) : null;
  const seenSlots = new Set<string>();
  const targetSlots = (Array.isArray(manifest?.slots) ? manifest.slots : []).filter(
    (slot) =>
      slot &&
      slot.kind === "model3d" &&
      typeof slot.slotId === "string" &&
      slot.slotId.trim().length > 0 &&
      typeof slot.adoptedPath === "string" &&
      slot.adoptedPath.trim().length > 0 &&
      (!allowSet || allowSet.has(slot.slotId)) &&
      !seenSlots.has(slot.slotId) && Boolean(seenSlots.add(slot.slotId)),
  );

  if (targetSlots.length === 0) {
    return {
      models,
      loadedSlotIds: [],
      failedSlotIds: [],
      timedOutSlotIds: [],
      allLoaded: true,
      get: (slotId) => models.get(slotId),
      getScene: (slotId) => models.get(slotId)?.scene ?? null,
      dispose: () => {},
    };
  }

  // Keep custom loaders/resolvers opaque and unique loads on their original
  // path. Only native repeated requests need a template and per-slot leases.
  const nativeLoader = loader ? null : createConfiguredGltfLoader();
  const duplicates = new Set<string>();
  if (nativeLoader && !options.resolveUrl && options.shareResources !== false) {
    const seen = new Set<string>();
    for (const slot of targetSlots) {
      if (slot.adoptedHash !== undefined && typeof slot.adoptedHash !== "string") continue;
      const key = buildPlayAssetCacheKey({ url: resolveSlotUrl(slot, options),
        ...(slot.adoptedHash !== undefined ? { expectedSha256: slot.adoptedHash } : {}) });
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
    }
  }
  const cache = duplicates.size ? createPlayAssetCache() : null;
  const leases = new Map<GltfLikeResult, GlbAssetLease>();
  const release = (gltf: GltfLikeResult) => {
    const lease = leases.get(gltf);
    if (lease) {
      leases.delete(gltf);
      lease.release();
    } else disposeLoadedObjects(gltfScenes(gltf));
  };
  const load = async (url: string, signal: AbortSignal, slotId: string, expectedHash?: string): Promise<GltfLikeResult> => {
    if (loader) return loader.loadWithSignal?.(url, signal) ?? loader.loadAsync(url);
    const key = { url, ...(expectedHash !== undefined ? { expectedSha256: expectedHash } : {}) };
    if (!cache || !duplicates.has(buildPlayAssetCacheKey(key))) {
      return loadConfiguredGlb(nativeLoader!, url, signal, expectedHash, slotId);
    }
    const lease = await cache.acquireGlb({
      ...key, signal, includeScenes: true,
      load: internal => loadConfiguredGlb(nativeLoader!, url, internal, expectedHash),
    });
    const gltf = { scene: lease.scene, scenes: lease.scenes ?? [lease.scene], animations: lease.animations };
    leases.set(gltf, lease);
    if (expectedHash) for (const scene of gltf.scenes) bindVerifiedInstance(scene, slotId);
    return gltf;
  };
  const slotTimeoutMs =
    typeof options.slotTimeoutMs === "number" && Number.isFinite(options.slotTimeoutMs) && options.slotTimeoutMs > 0
      ? options.slotTimeoutMs
      : 6_000;
  const batchTimeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : 10_000;
  const concurrency = Math.max(
    1,
    Math.floor(typeof options.concurrency === "number" && Number.isFinite(options.concurrency) ? options.concurrency : 4),
  );
  const batchDeadline = Date.now() + batchTimeoutMs;

  let cursor = 0;

  const loadSlot = async (slot: ManifestModelSlotLike): Promise<void> => {
    const startMs = Date.now();
    let url = "";
    let gltf: GltfLikeResult | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let timedOut = false;
    let entry: PreloadedManifestModelEntry;

    try {
      const expectedHash = slot.adoptedHash === undefined ? undefined : slot.adoptedHash.trim();
      options.signal?.throwIfAborted();
      url = resolveSlotUrl(slot, options);
      const remainingBatchMs = batchDeadline - Date.now();
      if (remainingBatchMs <= 0) {
        timedOut = true;
        throw new Error(`Preload batch timeout (${batchTimeoutMs}ms) reached before starting slot "${slot.slotId}"`);
      }
      const effectiveTimeoutMs = Math.min(slotTimeoutMs, remainingBatchMs, 2_147_483_647);
      const controller = new AbortController();
      gltf = await new Promise<GltfLikeResult>((resolve, reject) => {
        onAbort = () => {
          reject(options.signal?.reason ?? new Error("Model preload cancelled"));
          controller.abort();
        };
        options.signal?.addEventListener("abort", onAbort, { once: true });
        if (options.signal?.aborted) {
          onAbort();
          return;
        }
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`Timed out after ${effectiveTimeoutMs}ms loading model slot "${slot.slotId}"`));
          controller.abort();
        }, effectiveTimeoutMs);
        void Promise.resolve().then(() => {
          controller.signal.throwIfAborted();
          return load(url, controller.signal, slot.slotId, expectedHash);
        }).then((result) => {
          if (controller.signal.aborted) release(result);
          else resolve(result);
        }).catch(reject);
      });

      options.signal?.throwIfAborted();
      if (!gltf.scene?.isObject3D) throw new Error("Model load did not return a scene");
      const animations = Array.isArray(gltf.animations) ? [...gltf.animations] : [];
      const fitOpts = options.fitOptionsBySlot?.[slot.slotId];
      const fitted = fitOpts
        ? fitGlbToSlot(gltf.scene, {
            ...(options.scene !== undefined ? { scene: options.scene } : {}),
            ...(options.hasEnvironment !== undefined ? { hasEnvironment: options.hasEnvironment } : {}),
            ...fitOpts,
            animations,
          })
        : null;
      const scene = fitted ? fitted.root : gltf.scene;
      scene.userData.pmLoadedAsset = true;
      if (scene && scene.userData && scene.userData.assetSlotId === undefined) {
        scene.userData.assetSlotId = slot.slotId;
      }

      const digestVerified = !loader && Boolean(expectedHash);
      const integrityStatus: ManifestModelIntegrityStatus = digestVerified
        ? "verified"
        : loader && expectedHash
          ? "unverified_custom_loader"
          : "unverified_missing_hash";
      entry = {
        slotId: slot.slotId,
        url,
        status: "loaded",
        gltf,
        scene,
        animations,
        fitted,
        digestVerified,
        integrityStatus,
        ...(digestVerified && expectedHash ? { verifiedHash: expectedHash.toLowerCase() } : {}),
        durationMs: Math.max(0, Date.now() - startMs),
      };
    } catch (err) {
      if (gltf) release(gltf);
      const status: PreloadedManifestModelStatus = timedOut ? "timeout" : "error";
      const message = err instanceof Error ? err.message : String(err);
      entry = {
        slotId: slot.slotId,
        url,
        status,
        gltf: null,
        scene: null,
        animations: [],
        fitted: null,
        digestVerified: false,
        integrityStatus: "failed",
        error: message,
        durationMs: Math.max(0, Date.now() - startMs),
      };
    } finally {
      clearTimeout(timer);
      if (onAbort) options.signal?.removeEventListener("abort", onAbort);
    }
    models.set(slot.slotId, entry);
    try {
      void Promise.resolve(options.onSlotSettled?.(entry)).catch(() => {});
    } catch {
      // A notification callback cannot change the result of a successful load or stop the batch.
    }
  };

  const workerCount = Math.min(concurrency, targetSlots.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < targetSlots.length) {
        const slot = targetSlots[cursor++]!;
        await loadSlot(slot);
      }
    }),
  );

  const orderedModels = new Map(targetSlots.map(({ slotId }) => [slotId, models.get(slotId)!]));
  const byStatus = (status: PreloadedManifestModelStatus) => [...orderedModels.values()]
    .filter((entry) => entry.status === status).map(({ slotId }) => slotId);
  const loadedSlotIds = byStatus("loaded");
  const failedSlotIds = byStatus("error");
  const timedOutSlotIds = byStatus("timeout");
  let disposed = false;
  return {
    models: orderedModels,
    loadedSlotIds,
    failedSlotIds,
    timedOutSlotIds,
    allLoaded: failedSlotIds.length === 0 && timedOutSlotIds.length === 0,
    get: (slotId) => models.get(slotId),
    getScene: (slotId) => models.get(slotId)?.scene ?? null,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      const unshared: THREE.Object3D[] = [];
      for (const { scene, gltf } of orderedModels.values()) {
        if (!gltf) continue;
        scene?.removeFromParent();
        if (leases.has(gltf)) release(gltf);
        else unshared.push(...gltfScenes(gltf));
      }
      disposeLoadedObjects(unshared);
    },
  };
}
