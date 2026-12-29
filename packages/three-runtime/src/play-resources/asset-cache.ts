import * as THREE from "three";
import type { GLTF } from "three/addons/loaders/GLTFLoader.js";
import * as SkeletonUtils from "three/addons/utils/SkeletonUtils.js";
import { copySurfaceSourceMetadata } from "../model-surfaces.js";

export interface PlayAssetCacheKeyParams {
  readonly url: string;
  readonly expectedSha256?: string;
  readonly meshopt?: boolean;
  readonly draco?: boolean;
  readonly surfaceEvidence?: boolean;
}

export interface AcquireGlbParams extends PlayAssetCacheKeyParams {
  /** Preserve additional GLTF scenes for manifest preloads. Actors need only the default scene. */
  readonly includeScenes?: boolean;
  readonly signal?: AbortSignal;
  readonly load: (signal: AbortSignal) => Promise<GLTF>;
}

export interface GlbAssetLease {
  readonly key: string;
  readonly scene: THREE.Group;
  readonly scenes?: readonly THREE.Group[];
  readonly animations: readonly THREE.AnimationClip[];
  readonly sharedGeometries: ReadonlySet<THREE.BufferGeometry>;
  readonly sharedTextures: ReadonlySet<THREE.Texture>;
  readonly ownedMaterials: ReadonlySet<THREE.Material>;
  readonly ownedSkeletons: ReadonlySet<THREE.Skeleton>;
  readonly fromCache: boolean;
  release(): void;
}

export interface PlayAssetCacheEntryStats {
  readonly status: "loading" | "ready";
  readonly refCount: number;
  readonly waiters: number;
}

export interface PlayAssetCacheStats {
  readonly entryCount: number;
  readonly activeLeases: number;
  readonly inFlightLoads: number;
  readonly totalFetches: number;
  readonly cacheHits: number;
  readonly coalescedHits: number;
  readonly entries: Readonly<Record<string, PlayAssetCacheEntryStats>>;
}

export interface PlayAssetCache {
  acquireGlb(params: AcquireGlbParams): Promise<GlbAssetLease>;
  getStats(): PlayAssetCacheStats;
  clear(): void;
}

interface ParsedTemplate {
  readonly scene: THREE.Object3D;
  readonly scenes: readonly THREE.Object3D[];
  readonly animations: readonly THREE.AnimationClip[];
  readonly sharedGeometries: Set<THREE.BufferGeometry>;
  readonly sharedTextures: Set<THREE.Texture>;
  readonly templateMaterials: Set<THREE.Material>;
  readonly templateSkeletons: Set<THREE.Skeleton>;
  readonly templateInstanced: Set<THREE.InstancedMesh>;
}

interface CacheEntry {
  readonly key: string;
  status: "loading" | "ready" | "disposed";
  refCount: number;
  waiters: number;
  readonly internalController: AbortController;
  promise: Promise<ParsedTemplate>;
  template: ParsedTemplate | null;
}

function createAbortError(message = "Asset load aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

/**
 * Resolve a GLB URL into a canonical form so equivalent relative paths
 * (`./assets/kart.glb`, `assets/kart.glb`, absolute URL) hit the same cache key.
 */
export function canonicalizePlayAssetUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const base =
      typeof window !== "undefined" &&
      window.location &&
      typeof window.location.href === "string" &&
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(window.location.href)
        ? window.location.href
        : "https://pressmake.local/";
    const resolved = new URL(trimmed, base);
    if (base === "https://pressmake.local/" && resolved.origin === "https://pressmake.local") {
      return `${resolved.pathname}${resolved.search}`;
    }
    return resolved.href;
  } catch {
    return trimmed.replace(/^\.\//, "");
  }
}

export function buildPlayAssetCacheKey(params: PlayAssetCacheKeyParams): string {
  const canonicalUrl = canonicalizePlayAssetUrl(params.url);
  const sha = params.expectedSha256?.trim().toLowerCase() ?? "";
  const meshopt = params.meshopt === false ? "0" : "1";
  const draco = params.draco === false ? "0" : "1";
  const surface = params.surfaceEvidence === false ? "0" : "1";
  return `${canonicalUrl}|sha=${sha}|m=${meshopt}|d=${draco}|s=${surface}`;
}

// Index and clone the same set of texture slots. Material.clone() can leave
// arrays shared, so copy an array before replacing any of its entries.
function visitMaterialTextures(
  material: THREE.Material,
  visit: (texture: THREE.Texture) => THREE.Texture | void,
): void {
  function visitSlot<K extends string>(record: Record<K, unknown>, key: K): void {
    const value = record[key];
    if (value instanceof THREE.Texture) {
      const replacement = visit(value);
      if (replacement) record[key] = replacement;
    } else if (Array.isArray(value)) {
      let copy: unknown[] | undefined;
      for (const [index, item] of value.entries()) {
        if (!(item instanceof THREE.Texture)) continue;
        const replacement = visit(item);
        if (replacement) (copy ??= value.slice())[index] = replacement;
      }
      if (copy) record[key] = copy;
    }
  }

  const record = material as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) visitSlot(record, key);
  if (material instanceof THREE.ShaderMaterial) {
    for (const uniform of Object.values(material.uniforms)) {
      if (uniform) visitSlot(uniform, "value");
    }
  }
}

function stampGlbNodeMetadata(gltf: GLTF): void {
  const associations = gltf.parser?.associations;
  const nodesJson = gltf.parser?.json?.nodes;
  if (!associations) return;
  const visited = new Set<THREE.Object3D>();
  for (const root of [gltf.scene, ...(gltf.scenes ?? [])]) {
    if (!root || visited.has(root)) continue;
    visited.add(root);
    root.traverse((obj) => {
      const nodeIndex = associations.get(obj)?.nodes;
      if (nodeIndex !== undefined) {
        obj.userData.pressmakeGlbNodeIndex = nodeIndex;
        const nodeName: unknown = nodesJson?.[nodeIndex]?.name;
        if (typeof nodeName === "string") obj.userData.pressmakeGlbNodeName = nodeName;
      }
    });
  }
}

function indexParsedTemplate(gltf: GLTF): ParsedTemplate {
  stampGlbNodeMetadata(gltf);
  const scenes = Array.from(new Set([...(gltf.scenes ?? []), gltf.scene].filter(Boolean)));
  const sharedGeometries = new Set<THREE.BufferGeometry>();
  const sharedTextures = new Set<THREE.Texture>();
  const templateMaterials = new Set<THREE.Material>();
  const templateSkeletons = new Set<THREE.Skeleton>();
  const templateInstanced = new Set<THREE.InstancedMesh>();

  for (const root of scenes) {
    root.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (mesh.geometry) sharedGeometries.add(mesh.geometry);
      if (mesh.material) {
        const list = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of list) {
          if (!mat) continue;
          if (templateMaterials.has(mat)) continue;
          templateMaterials.add(mat);
          visitMaterialTextures(mat, (texture) => { sharedTextures.add(texture); });
        }
      }
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh && (obj as THREE.SkinnedMesh).skeleton) {
        templateSkeletons.add((obj as THREE.SkinnedMesh).skeleton);
      }
      if ((obj as THREE.InstancedMesh).isInstancedMesh) {
        templateInstanced.add(obj as THREE.InstancedMesh);
      }
    });
  }

  return {
    scene: gltf.scene,
    scenes,
    animations: Array.isArray(gltf.animations) ? [...gltf.animations] : [],
    sharedGeometries,
    sharedTextures,
    templateMaterials,
    templateSkeletons,
    templateInstanced,
  };
}

function safeDispose(item: { dispose(): void }): void {
  try {
    item.dispose();
  } catch {
    // Continue disposing the remaining resources.
  }
}

function disposeParsedTemplate(template: ParsedTemplate): void {
  for (const inst of template.templateInstanced) safeDispose(inst);
  for (const skel of template.templateSkeletons) safeDispose(skel);
  for (const geo of template.sharedGeometries) safeDispose(geo);
  for (const tex of template.sharedTextures) safeDispose(tex);
  for (const mat of template.templateMaterials) safeDispose(mat);
}

function remapClonedAnimations(
  clips: readonly THREE.AnimationClip[],
  uuidMap: ReadonlyMap<string, string>,
): THREE.AnimationClip[] {
  if (clips.length === 0) return [];
  return clips.map((clip) => {
    let copied: THREE.AnimationClip | undefined;
    clip.tracks.forEach((track, idx) => {
      try {
        const parsed = THREE.PropertyBinding.parseTrackName(track.name);
        const mapped = uuidMap.get(parsed.nodeName);
        if (!mapped || mapped === parsed.nodeName) return;
        copied ??= clip.clone();
        const key = (i: string | undefined) => (i === undefined ? "" : `[${i}]`);
        const objPath = parsed.objectName ? `.${parsed.objectName}${key(parsed.objectIndex)}` : "";
        copied.tracks[idx]!.name = `${mapped}${objPath}.${parsed.propertyName}${key(parsed.propertyIndex)}`;
      } catch {
        // Keep track name unchanged if unparseable.
      }
    });
    return copied ?? clip.clone();
  });
}

interface LeaseResources {
  textureClones: Map<THREE.Texture, THREE.Texture>;
  ownedMaterials: Set<THREE.Material>;
  ownedSkeletons: Set<THREE.Skeleton>;
  ownedInstanced: Set<THREE.InstancedMesh>;
}

function disposeLeaseResources(resources: LeaseResources): void {
  for (const inst of resources.ownedInstanced) safeDispose(inst);
  for (const skel of resources.ownedSkeletons) safeDispose(skel);
  for (const mat of resources.ownedMaterials) safeDispose(mat);
  for (const texture of resources.textureClones.values()) safeDispose(texture);
}

function cloneTemplateInstance(template: ParsedTemplate, resources: LeaseResources) {
  const originals: THREE.Object3D[] = [];
  let hasSkinned = false;
  template.scene.traverse((obj) => {
    originals.push(obj);
    if ((obj as THREE.SkinnedMesh).isSkinnedMesh) hasSkinned = true;
  });

  const clonedRaw = hasSkinned ? SkeletonUtils.clone(template.scene) : template.scene.clone(true);

  const uuidMap = new Map<string, string>();
  const materialCloneMap = new Map<THREE.Material, THREE.Material>();
  const { textureClones, ownedMaterials, ownedSkeletons, ownedInstanced } = resources;

  const cloneMat = (mat: THREE.Material): THREE.Material => {
    let cloned = materialCloneMap.get(mat);
    if (!cloned) {
      cloned = mat.clone();
      materialCloneMap.set(mat, cloned);
      ownedMaterials.add(cloned);
      visitMaterialTextures(cloned, (texture) => {
        const existing = textureClones.get(texture);
        if (existing) return existing;
        // ShaderMaterial.clone() already clones scalar texture uniforms.
        // Ordinary maps need their own UV state but retain the same Source.
        const wrapper = template.sharedTextures.has(texture) ? texture.clone() : texture;
        textureClones.set(texture, wrapper);
        return wrapper;
      });
    }
    return cloned;
  };

  let idx = 0;
  clonedRaw.traverse((node) => {
    const orig = originals[idx++];
    if (orig) {
      uuidMap.set(orig.uuid, node.uuid);
      copySurfaceSourceMetadata(orig, node, false);
    }
    const mesh = node as THREE.Mesh;
    if (mesh.material) {
      if (Array.isArray(mesh.material)) {
        mesh.material = mesh.material.map((m) => (m ? cloneMat(m) : m));
      } else {
        mesh.material = cloneMat(mesh.material);
      }
    }
    const skinned = node as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh && skinned.skeleton && !template.templateSkeletons.has(skinned.skeleton)) {
      ownedSkeletons.add(skinned.skeleton);
    }
    if ((node as THREE.InstancedMesh).isInstancedMesh) {
      ownedInstanced.add(node as THREE.InstancedMesh);
    }
  });

  let sceneGroup: THREE.Group;
  if ((clonedRaw as THREE.Group).isGroup) {
    sceneGroup = clonedRaw as THREE.Group;
  } else {
    sceneGroup = new THREE.Group();
    sceneGroup.name = clonedRaw.name ? `${clonedRaw.name}_Group` : "PlayCachedGlbRoot";
    sceneGroup.add(clonedRaw);
  }

  return {
    scene: sceneGroup,
    animations: remapClonedAnimations(template.animations, uuidMap),
  };
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(createAbortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

/**
 * Ref-counted in-game 3D asset cache keyed by canonical URL/digest + decode params.
 *
 * - Coalesces concurrent loads for the same GLB into a single fetch + decode.
 * - Isolates per-caller `AbortSignal` cancellations (underlying fetch aborts only when all waiters cancel).
 * - Shares geometry and decoded texture sources while isolating each lease's
 *   bones, skeletons, animation tracks, materials, texture transforms, and pose.
 * - Disposes shared GPU geometries and textures cleanly as soon as `refCount` hits `0` (e.g. on `TEARDOWN`).
 */
export function createPlayAssetCache(): PlayAssetCache {
  const entries = new Map<string, CacheEntry>();
  let totalFetches = 0;
  let cacheHits = 0;
  let coalescedHits = 0;

  const disposeEntryIfUnused = (entry: CacheEntry): void => {
    if (entry.status === "disposed") return;
    if (entry.refCount > 0 || entry.waiters > 0) return;
    entry.status = "disposed";
    if (entries.get(entry.key) === entry) {
      entries.delete(entry.key);
    }
    entry.internalController.abort();
    if (entry.template) {
      const tpl = entry.template;
      entry.template = null;
      disposeParsedTemplate(tpl);
    }
  };

  const checkoutLease = (entry: CacheEntry, template: ParsedTemplate, fromCache: boolean, includeScenes?: boolean): GlbAssetLease => {
    const resources: LeaseResources = {
      textureClones: new Map(),
      ownedMaterials: new Set(),
      ownedSkeletons: new Set(),
      ownedInstanced: new Set(),
    };
    let instance: ReturnType<typeof cloneTemplateInstance>;
    let scenes: THREE.Group[] | undefined;
    try {
      instance = cloneTemplateInstance(template, resources);
      if (includeScenes) {
        scenes = template.scenes.map(scene => scene === template.scene
          ? instance.scene
          : cloneTemplateInstance({ ...template, scene, animations: [] }, resources).scene);
      }
    } catch (error) {
      disposeLeaseResources(resources);
      throw error;
    }
    // A failed clone must not pin the template behind a lease that never existed.
    entry.refCount += 1;
    let released = false;
    return {
      key: entry.key,
      scene: instance.scene,
      ...(scenes ? { scenes } : {}),
      animations: instance.animations,
      sharedGeometries: template.sharedGeometries,
      sharedTextures: template.sharedTextures,
      ownedMaterials: resources.ownedMaterials,
      ownedSkeletons: resources.ownedSkeletons,
      fromCache,
      release() {
        if (released) return;
        released = true;
        disposeLeaseResources(resources);
        entry.refCount = Math.max(0, entry.refCount - 1);
        disposeEntryIfUnused(entry);
      },
    };
  };

  return {
    async acquireGlb(params: AcquireGlbParams): Promise<GlbAssetLease> {
      if (params.signal?.aborted) {
        throw createAbortError();
      }
      // A malformed (including blank) explicit digest cannot reuse an
      // unverified lease, even when the network loader would never run.
      if (params.expectedSha256 !== undefined && !/^[a-f0-9]{64}$/i.test(params.expectedSha256.trim())) {
        throw new Error("Asset digest mismatch: invalid SHA-256");
      }
      const key = buildPlayAssetCacheKey(params);
      let entry = entries.get(key);
      let fromCache = false;

      if (entry && entry.status !== "disposed") {
        fromCache = true;
        if (entry.status === "ready" && entry.template) {
          cacheHits += 1;
          return checkoutLease(entry, entry.template, true, params.includeScenes);
        }
        coalescedHits += 1;
      } else {
        totalFetches += 1;
        const internalController = new AbortController();
        const created: CacheEntry = {
          key,
          status: "loading",
          refCount: 0,
          waiters: 0,
          internalController,
          promise: null as unknown as Promise<ParsedTemplate>,
          template: null,
        };
        entries.set(key, created);
        created.promise = awaitWithSignal((async () => {
          try {
            const gltf = await params.load(internalController.signal);
            const tpl = indexParsedTemplate(gltf);
            if (created.status === "disposed" || internalController.signal.aborted) {
              disposeParsedTemplate(tpl);
              throw createAbortError();
            }
            created.template = tpl;
            created.status = "ready";
            return tpl;
          } catch (err) {
            if (entries.get(key) === created) {
              entries.delete(key);
            }
            created.status = "disposed";
            throw err;
          }
        })(), internalController.signal);
        // Prevent unhandled rejection if all waiters abort before the underlying load rejects.
        created.promise.catch(() => {});
        entry = created;
      }

      entry.waiters += 1;
      try {
        const template = await awaitWithSignal(entry.promise, params.signal);
        if (params.signal?.aborted || entry.status === "disposed" || entries.get(key) !== entry) {
          throw createAbortError();
        }
        return checkoutLease(entry, template, fromCache, params.includeScenes);
      } finally {
        entry.waiters = Math.max(0, entry.waiters - 1);
        disposeEntryIfUnused(entry);
      }
    },

    getStats(): PlayAssetCacheStats {
      let activeLeases = 0;
      let inFlightLoads = 0;
      const entryMap: Record<string, PlayAssetCacheEntryStats> = {};
      for (const [key, entry] of entries) {
        if (entry.status === "disposed") continue;
        activeLeases += entry.refCount;
        if (entry.status === "loading") inFlightLoads += 1;
        entryMap[key] = {
          status: entry.status,
          refCount: entry.refCount,
          waiters: entry.waiters,
        };
      }
      return {
        entryCount: Object.keys(entryMap).length,
        activeLeases,
        inFlightLoads,
        totalFetches,
        cacheHits,
        coalescedHits,
        entries: entryMap,
      };
    },

    clear(): void {
      const snapshot = Array.from(entries.values());
      entries.clear();
      for (const entry of snapshot) {
        // Evict immediately, but keep shared GPU resources valid until the
        // last live instance releases them. Abort also wakes a stalled loader.
        if (entry.status === "loading") entry.internalController.abort();
        disposeEntryIfUnused(entry);
      }
    },
  };
}

let defaultPlayAssetCache: PlayAssetCache | null = null;

export function getDefaultPlayAssetCache(): PlayAssetCache {
  defaultPlayAssetCache ??= createPlayAssetCache();
  return defaultPlayAssetCache;
}

export function resetDefaultPlayAssetCache(): void {
  if (defaultPlayAssetCache) {
    defaultPlayAssetCache.clear();
    defaultPlayAssetCache = null;
  }
}
