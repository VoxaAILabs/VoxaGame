import type { BufferGeometry, Material, Mesh, MeshStandardMaterial, Object3D } from "three";
import type { GLTF, GLTFLoaderPlugin, GLTFParser } from "three/addons/loaders/GLTFLoader.js";

export type SurfaceMapChannel = "map" | "normalMap" | "roughnessMap" | "metalnessMap";

export interface SurfaceMaterialSource {
  readonly material: string;
  readonly channels: readonly SurfaceMapChannel[];
}

export interface SurfaceSourceRecord {
  readonly sources: readonly SurfaceMaterialSource[];
  readonly positionSample: string;
}

interface StoredObjectSurface {
  readonly record: SurfaceSourceRecord;
  readonly geometryId: number;
}

interface GeometrySurfaceBucket {
  single: SurfaceSourceRecord | null;
  readonly byMeshName: Map<string, SurfaceSourceRecord | null>;
}

interface VerifiedModel {
  readonly hash: string;
  readonly slotId?: string;
}

interface AuditReader {
  get(obj: Object3D): SurfaceSourceRecord | undefined;
  verifiedModel(geometry: BufferGeometry, object?: Object3D): VerifiedModel | undefined;
}

const objects = new WeakMap<Object3D, StoredObjectSurface>();
const geometries = new WeakMap<BufferGeometry, GeometrySurfaceBucket>();
const verified = new WeakMap<BufferGeometry, VerifiedModel>();
const instanceBindings = new WeakMap<Object3D, { geometry: BufferGeometry; model: VerifiedModel }>();

/** Shared geometry proves bytes. Only a loader-issued instance proves its slot. */
export function bindVerifiedInstance(scene: Object3D, slotId: string): void {
  scene.traverse(node => {
    const mesh = node as Mesh;
    const source = mesh.isMesh && verified.get(mesh.geometry);
    if (source) instanceBindings.set(mesh, {
      geometry: mesh.geometry, model: Object.freeze({ hash: source.hash, slotId }),
    });
  });
}

const SURFACE_MAP_CHANNELS: readonly SurfaceMapChannel[] = [
  "map",
  "normalMap",
  "roughnessMap",
  "metalnessMap",
];

// Shared across module instances and in-page scene audits without touching mesh.userData
// (keeping animated-dressing / rigid-dressing userData whitelists 100% intact).
const SURFACE_SOURCE_REGISTRY_SYMBOL = Symbol.for("pressmake.surfaceSourceRegistry");

function recordsEqual(a: SurfaceSourceRecord, b: SurfaceSourceRecord): boolean {
  if (a === b) return true;
  if (a.positionSample !== b.positionSample || a.sources.length !== b.sources.length) return false;
  for (let i = 0; i < a.sources.length; i++) {
    const sa = a.sources[i]!;
    const sb = b.sources[i]!;
    if (sa.material !== sb.material || sa.channels.length !== sb.channels.length) return false;
    for (let j = 0; j < sa.channels.length; j++) {
      if (sa.channels[j] !== sb.channels[j]) return false;
    }
  }
  return true;
}

// Only expose lookups to the injected audit. Neither glTF extras nor a geometry
// clone carrying copied userData can confer byte verification on another model.
let installed = false;
function installAuditReader() {
  if (installed) return;
  try {
    const host = globalThis as Record<symbol, AuditReader | undefined>;
    const prior = host[SURFACE_SOURCE_REGISTRY_SYMBOL];
    host[SURFACE_SOURCE_REGISTRY_SYMBOL] = Object.freeze({
      get: (obj: Object3D) => getSurfaceSourceMetadata(obj) ?? prior?.get?.(obj),
      verifiedModel: (geometry: BufferGeometry, object?: Object3D) => {
        const binding = object && instanceBindings.get(object);
        if (binding?.geometry === geometry) return binding.model;
        return verified.get(geometry) ?? prior?.verifiedModel?.(geometry, object);
      },
    });
    installed = true;
  } catch {
    // Frozen globals can disable the cross-bundle audit, never the loader.
  }
}

export function recordVerifiedModel(gltf: GLTF, hash: string, slotId?: string): void {
  const model = Object.freeze({ hash, ...(slotId ? { slotId } : {}) });
  installAuditReader();
  for (const root of new Set([gltf.scene, ...(gltf.scenes ?? [])])) {
    root?.traverse(node => {
      const mesh = node as Mesh;
      if (mesh.isMesh && mesh.geometry) verified.set(mesh.geometry, model);
    });
  }
}

function recordMeshSurface(mesh: Mesh, record: SurfaceSourceRecord): void {
  installAuditReader();
  const geometry = mesh.geometry;
  if (!geometry) return;
  objects.set(mesh, { record, geometryId: geometry.id });
  const existing = geometries.get(geometry);
  const name = typeof mesh.name === "string" ? mesh.name : "";
  if (!existing) {
    const byMeshName = new Map<string, SurfaceSourceRecord | null>();
    if (name) byMeshName.set(name, record);
    geometries.set(geometry, { single: record, byMeshName });
    return;
  }
  if (existing.single && !recordsEqual(existing.single, record)) {
    existing.single = null;
  }
  if (name) {
    if (!existing.byMeshName.has(name)) {
      existing.byMeshName.set(name, record);
    } else {
      const prior = existing.byMeshName.get(name);
      if (prior && !recordsEqual(prior, record)) {
        existing.byMeshName.set(name, null);
      }
    }
  }
}

/** Read-only lookup for glTF surface diagnostics stored off `mesh.userData`. */
export function getSurfaceSourceMetadata(obj: Object3D | null | undefined): SurfaceSourceRecord | undefined {
  const mesh = obj as Mesh | null | undefined;
  if (!mesh?.isMesh || !mesh.geometry) return undefined;
  const direct = objects.get(mesh);
  if (direct && direct.geometryId === mesh.geometry.id) return direct.record;
  const bucket = geometries.get(mesh.geometry);
  return bucket?.single ?? bucket?.byMeshName.get(mesh.name) ?? undefined;
}

/**
 * Explicitly propagate sidecar surface diagnostics across cloned meshes or hierarchies
 * (for example when geometry is cloned independently or shared ambiguously across names).
 */
export function copySurfaceSourceMetadata(from: Object3D, to: Object3D, recursive = true): void {
  const direct = getSurfaceSourceMetadata(from);
  if (direct && (to as Partial<Mesh>).isMesh && (to as Mesh).geometry) {
    recordMeshSurface(to as Mesh, direct);
  }
  if (!recursive || !Array.isArray(from.children) || !Array.isArray(to.children)) return;
  const count = Math.min(from.children.length, to.children.length);
  for (let i = 0; i < count; i++) {
    const srcChild = from.children[i];
    const dstChild = to.children[i];
    if (srcChild && dstChild) copySurfaceSourceMetadata(srcChild, dstChild, true);
  }
}

function extractMaterialSource(parser: GLTFParser, material: Material | null | undefined): SurfaceMaterialSource | null {
  if (!material || typeof material !== "object") return null;
  let index: number | undefined;
  try {
    const assoc = parser?.associations?.get?.(material) as { materials?: unknown } | undefined;
    if (typeof assoc?.materials === "number") index = assoc.materials;
  } catch {
    index = undefined;
  }
  const definition = index !== undefined
    ? (parser?.json?.materials?.[index] as {
        normalTexture?: unknown;
        pbrMetallicRoughness?: { baseColorTexture?: unknown; metallicRoughnessTexture?: unknown };
      } | undefined)
    : undefined;
  const pbr = definition?.pbrMetallicRoughness;
  const std = material as Partial<MeshStandardMaterial>;
  const declared: Record<SurfaceMapChannel, unknown> = {
    map: pbr?.baseColorTexture,
    normalMap: definition?.normalTexture,
    roughnessMap: pbr?.metallicRoughnessTexture,
    metalnessMap: pbr?.metallicRoughnessTexture,
  };
  const channels = SURFACE_MAP_CHANNELS.filter((key) => Boolean(declared[key] || std[key]?.isTexture));
  const rawName = typeof material.name === "string" ? material.name : "";
  return Object.freeze({
    material: rawName.slice(0, 80),
    channels: Object.freeze(channels),
  });
}

function computePositionSample(mesh: Mesh): string | null {
  const positions = mesh.geometry?.attributes?.position;
  if (!positions || typeof positions.count !== "number" || positions.count <= 0) return null;
  if (typeof positions.getX !== "function" || typeof positions.getY !== "function" || typeof positions.getZ !== "function") {
    return null;
  }
  let sample = positions.count;
  const step = Math.max(1, Math.ceil(positions.count / 32));
  for (let i = 0; i < positions.count; i += step) {
    const px = positions.getX(i);
    const py = positions.getY(i);
    const pz = positions.getZ(i);
    if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;
    sample = Math.imul(sample ^ Math.round(px * 10000), 16777619);
    sample = Math.imul(sample ^ Math.round(py * 10000), 16777619);
    sample = Math.imul(sample ^ Math.round(pz * 10000), 16777619);
  }
  return (sample >>> 0).toString(16);
}

/**
 * r180 GLTFLoader plugin that records bounded source material channel names and a sparse position
 * sample in a sidecar WeakMap registry. Never retains textures, never mutates `mesh.userData`,
 * and degrades gracefully so diagnostic errors can never break model loading.
 */
export function modelSurfacePlugin(parser: GLTFParser): GLTFLoaderPlugin {
  return {
    name: "PressMakeModelSurfaces",
    afterRoot(gltf: GLTF) {
      try {
        const roots: Object3D[] = [];
        if (gltf?.scene && typeof gltf.scene.traverse === "function") roots.push(gltf.scene);
        if (Array.isArray(gltf?.scenes)) {
          for (const scene of gltf.scenes) {
            if (scene && typeof scene.traverse === "function" && !roots.includes(scene)) {
              roots.push(scene);
            }
          }
        }
        const visited = new Set<Object3D>();
        for (const root of roots) {
          root.traverse((node) => {
            if (!node || visited.has(node)) return;
            visited.add(node);
            const mesh = node as Mesh;
            if (!mesh.isMesh || !mesh.geometry) return;
            const positionSample = computePositionSample(mesh);
            if (!positionSample) return;
            const rawMaterials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
            const sources: SurfaceMaterialSource[] = [];
            for (const material of rawMaterials.slice(0, 8)) {
              const extracted = extractMaterialSource(parser, material);
              if (extracted) sources.push(extracted);
            }
            if (!sources.length) return;
            const record: SurfaceSourceRecord = Object.freeze({
              sources: Object.freeze(sources),
              positionSample,
            });
            recordMeshSurface(mesh, record);
          });
        }
      } catch {
        // Diagnostic-only plugin: never fail model loading on missing parser internals or exotic GLBs.
      }
      return null;
    },
  };
}
