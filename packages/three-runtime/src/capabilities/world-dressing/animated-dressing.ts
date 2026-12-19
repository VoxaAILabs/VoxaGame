import * as THREE from "three";
import type { ContactEvent } from "../../contact-bus.js";
import type { CraftAudioSynthHandle, CraftJuiceCueId } from "../../craft/juice-synth.js";
import { mergeStaticProps } from "./static-prop-batching.js";

/** Opt in only after checking external interaction, physics and editing registries.
 * Use a plain descriptor and an attached leaf Mesh. The batch owns its visibility until disposal.
 */
export interface DressingSource {
  readonly id: string;
  readonly mesh: THREE.Mesh;
  readonly decorative?: boolean;
  readonly interactive?: boolean;
  readonly editable?: boolean;
  readonly collision?: boolean;
  readonly slotId?: string;
  readonly editUnit?: string;
}

export interface RigidDressingSource extends DressingSource {
  readonly editUnit: string;
  /** The local pose stays fixed for the lifetime of the merge. */
  readonly fixed: boolean;
}

export interface DressingRejection {
  readonly source: DressingSource;
  readonly reason: "identity" | "unverified" | "geometry" | "material" | "transform" | "rigid-unit";
}

type Reason = DressingRejection["reason"];

// Fail closed on unknown descriptors and metadata, including picking/slot tags
// on ancestors (pm, pressmakeSelectable, assetSlotId, loaded model roots).
const sourceKeys = new Set(["id", "mesh", "decorative", "interactive", "editable", "collision", "slotId", "editUnit", "fixed"]);
function verified(source: DressingSource): boolean {
  if (source.decorative !== true || source.interactive || source.editable || source.collision ||
      source.slotId != null) return false;
  for (const key in source) if (!sourceKeys.has(key)) return false;
  for (let node: THREE.Object3D | null = source.mesh; node; node = node.parent) {
    for (const key in node.userData) {
      const value = node.userData[key];
      if (key === "pressmakeRole" && value === "dressing") continue;
      if (key === "pressmakeSelectable" && value === false) continue;
      if (key === "decorative" && value === true) continue;
      return false;
    }
  }
  return true;
}

function ambiguousSources(sources: readonly DressingSource[]): Set<DressingSource> {
  const seen = new Map<string | THREE.Mesh, DressingSource>();
  const ambiguous = new Set<DressingSource>();
  for (const source of sources) {
    for (const key of [source.id, source.mesh]) {
      const previous = seen.get(key);
      if (previous) {
        ambiguous.add(previous);
        ambiguous.add(source);
      }
      seen.set(key, source);
    }
  }
  return ambiguous;
}

// Three's instance normal transform supports orthogonal axes, including
// non-uniform scale. Reflections need the winding correction in mergeStaticProps.
const x = new THREE.Vector3(), y = new THREE.Vector3(), z = new THREE.Vector3();
function validPose(mesh: THREE.Mesh, rigid: boolean): boolean {
  if (mesh.matrixAutoUpdate) mesh.updateMatrix();
  const matrix = mesh.matrix;
  const e = matrix.elements;
  if (e[3] !== 0 || e[7] !== 0 || e[11] !== 0 || e[15] !== 1 ||
      !e.every(value => Number.isFinite(Math.fround(value)))) return false;
  const det = matrix.determinant();
  if (rigid) return det !== 0;
  matrix.extractBasis(x, y, z);
  x.normalize();
  y.normalize();
  z.normalize();
  return det > 0 && Math.max(Math.abs(x.dot(y)), Math.abs(y.dot(z)), Math.abs(x.dot(z))) < 1e-6;
}

function rejectReason(source: DressingSource, mode: "rigid" | "instance" | "update"): Reason | null {
  const { mesh, id } = source;
  const expectedVisible = mode !== "update";
  if (typeof id !== "string" || !id.trim()) return "identity";
  if (!verified(source) || !mesh.parent || mesh.visible !== expectedVisible || mesh.children.length ||
      mesh.animations.length || !mesh.matrixWorldAutoUpdate || mesh.raycast !== THREE.Mesh.prototype.raycast ||
      mesh.onBeforeRender !== THREE.Mesh.prototype.onBeforeRender || mesh.onAfterRender !== THREE.Mesh.prototype.onAfterRender ||
      mesh.onBeforeShadow !== THREE.Mesh.prototype.onBeforeShadow || mesh.onAfterShadow !== THREE.Mesh.prototype.onAfterShadow ||
      mesh.customDepthMaterial || mesh.customDistanceMaterial) return "unverified";
  const { geometry, material } = mesh;
  const position = geometry.getAttribute("position");
  if (Object.getPrototypeOf(mesh) !== THREE.Mesh.prototype || mesh.count !== 1 ||
      mesh.morphTargetInfluences || Object.keys(geometry.morphAttributes).length ||
      geometry.hasAttribute("skinIndex") || geometry.hasAttribute("skinWeight") ||
      geometry instanceof THREE.InstancedBufferGeometry || geometry.indirect ||
      !position?.count || position.itemSize !== 3 || geometry.drawRange.start !== 0 ||
      geometry.drawRange.count !== Infinity) return "geometry";
  for (const name in geometry.attributes) {
    const attribute = geometry.attributes[name]!;
    const buffer = attribute instanceof THREE.InterleavedBufferAttribute ? attribute.data : attribute;
    if (buffer.usage !== THREE.StaticDrawUsage || buffer instanceof THREE.InstancedBufferAttribute ||
        buffer instanceof THREE.InstancedInterleavedBuffer) return "geometry";
  }
  if (Array.isArray(material) || material.transparent || material instanceof THREE.ShaderMaterial ||
      "isNodeMaterial" in material || material.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile ||
      ("displacementMap" in material && material.displacementMap) ||
      ("transmission" in material && material.transmission)) return "material";
  if (mode === "rigid") {
    // mergeStaticProps preserves these channels only. Never silently drop a tangent, extra UV or alpha.
    if (!(position.array instanceof Float32Array) || (geometry.index?.count ?? position.count) % 3 !== 0 ||
        Object.entries(geometry.attributes).some(([name, attribute]) =>
          !["position", "normal", "uv", "color"].includes(name) ||
          attribute.itemSize !== (name === "uv" ? 2 : 3) || attribute.count !== position.count
        )) return "geometry";
  }
  if (!validPose(mesh, mode === "rigid")) return "transform";
  return null;
}

function renderKey(mesh: THREE.Mesh): string {
  return [mesh.parent!.id, mesh.layers.mask,
    mesh.castShadow, mesh.receiveShadow, mesh.frustumCulled, mesh.renderOrder].join("/");
}

/** Leave original nodes in place for exact undo, including sibling order and local animation. */
function substitute(sources: readonly DressingSource[], replacement: THREE.Mesh): void {
  const original = sources[0]!.mesh;
  replacement.layers.mask = original.layers.mask;
  replacement.castShadow = original.castShadow;
  replacement.receiveShadow = original.receiveShadow;
  replacement.frustumCulled = original.frustumCulled;
  replacement.renderOrder = original.renderOrder;
  replacement.userData.pressmakeRole = "dressing";
  replacement.userData.pressmakeSelectable = false;
  for (const source of sources) source.mesh.visible = false;
  original.parent!.add(replacement);
}

export interface DressingChunk {
  /** Parent-local home cell. Motion may leave it safely until the next rebuild. */
  readonly cell: readonly [number, number, number];
  readonly mesh: THREE.InstancedMesh;
  /** Indexed by Three's instanceId. */
  readonly sources: readonly DressingSource[];
}

export interface InstancedDressing {
  readonly chunks: readonly DressingChunk[];
  readonly rejected: readonly DressingRejection[];
  /** Sync changed local poses from the source meshes. Returns the count of matrix writes. */
  update(dirtyIds: Iterable<string>): number;
  /** Reclassify after structural edits or long moves. Omit a source to split it out. */
  rebuild(next?: readonly DressingSource[]): void;
  /** Restore originals. Geometry and materials remain caller-owned. */
  dispose(): void;
}

export function createInstancedDressing(sources: readonly DressingSource[], cellSize: number): InstancedDressing {
  if (!Number.isFinite(cellSize) || cellSize <= 0) throw new RangeError("Expected a positive cell size");
  const chunks: DressingChunk[] = [];
  const rejected: DressingRejection[] = [];
  const lookup = new Map<string, { chunk: DressingChunk; index: number }>();
  let disposed = false;

  function clear(): void {
    for (const { mesh, sources } of chunks) {
      mesh.removeFromParent();
      mesh.dispose();
      for (const source of sources) source.mesh.visible = true;
    }
    lookup.clear();
    chunks.length = rejected.length = 0;
  }

  function rebuild(next = sources): void {
    if (disposed) return;
    clear();
    sources = [...next];
    const ambiguous = ambiguousSources(sources);
    const materials = new Map<THREE.Mesh["material"], number>();
    const buckets = new Map<string, { cell: DressingChunk["cell"]; members: DressingSource[] }>();
    for (const source of sources) {
      const reason = ambiguous.has(source) ? "identity" : rejectReason(source, "instance");
      if (reason) {
        rejected.push({ source, reason });
        continue;
      }
      const { mesh } = source;
      const e = mesh.matrix.elements;
      const cell = [Math.floor(e[12] / cellSize), Math.floor(e[13] / cellSize), Math.floor(e[14] / cellSize)] as const;
      if (!materials.has(mesh.material)) materials.set(mesh.material, materials.size);
      const key = JSON.stringify([renderKey(mesh), materials.get(mesh.material), mesh.geometry.id, source.editUnit, cell]);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { cell, members: [] };
        buckets.set(key, bucket);
      }
      bucket.members.push(source);
    }
    for (const { cell, members } of buckets.values()) {
      const { geometry, material } = members[0]!.mesh;
      const mesh = new THREE.InstancedMesh(geometry, material, members.length);
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      const chunk = { cell, mesh, sources: members };
      chunks.push(chunk);
      members.forEach((source, index) => {
        mesh.setMatrixAt(index, source.mesh.matrix);
        lookup.set(source.id, { chunk, index });
      });
      mesh.computeBoundingBox();
      mesh.computeBoundingSphere();
      substitute(members, mesh);
    }
  }

  function update(dirtyIds: Iterable<string>): number {
    const dirty = new Set<THREE.InstancedMesh>();
    let writes = 0;
    for (const id of dirtyIds) {
      const entry = lookup.get(id);
      if (!entry) continue;
      const { chunk, index } = entry;
      const { mesh } = chunk;
      const source = chunk.sources[index]!;
      const original = source.mesh;
      if (rejectReason(source, "update") || original.parent !== mesh.parent ||
          original.geometry !== mesh.geometry || original.material !== mesh.material) {
        rebuild();
        return writes;
      }
      const attribute = mesh.instanceMatrix;
      const offset = index * 16;
      if (original.matrix.elements.every((value, i) => Math.fround(value) === attribute.array[offset + i])) continue;
      mesh.setMatrixAt(index, original.matrix);
      // Some backends consume instance data through a uniform buffer and
      // never drain updateRanges. Keep at most one pending span per chunk.
      const range = attribute.updateRanges[0];
      if (range) {
        const end = Math.max(range.start + range.count, offset + 16);
        range.start = Math.min(range.start, offset);
        range.count = end - range.start;
      } else {
        attribute.addUpdateRange(offset, 16);
      }
      dirty.add(mesh);
      writes++;
    }
    for (const mesh of dirty) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingBox();
      mesh.computeBoundingSphere();
    }
    return writes;
  }

  rebuild();
  return {
    chunks, rejected, update, rebuild,
    dispose() {
      if (disposed) return;
      disposed = true;
      clear();
      sources = [];
    },
  };
}

export interface RigidDressing {
  readonly mesh: THREE.Mesh | null;
  readonly sources: readonly RigidDressingSource[];
  readonly rejected: readonly DressingRejection[];
  /** Restore the original nodes, then return a new handle for the edited unit. */
  rebuild(next?: readonly RigidDressingSource[]): RigidDressing;
  dispose(): void;
}

/** One atomic unit. Never merge a subset across a material, parent or edit boundary. */
export function mergeRigidDressing(sources: readonly RigidDressingSource[]): RigidDressing {
  sources = [...sources];
  const first = sources[0];
  const ambiguous = ambiguousSources(sources);
  const rejected: DressingRejection[] = [];
  const parts = sources.map(source => {
    const { mesh } = source;
    let reason: Reason | null = ambiguous.has(source) ? "identity" : rejectReason(source, "rigid");
    if (!reason && (source.fixed !== true || typeof source.editUnit !== "string" ||
        !source.editUnit.trim() || source.editUnit !== first!.editUnit ||
        mesh.parent !== first!.mesh.parent || mesh.material !== first!.mesh.material ||
        renderKey(mesh) !== renderKey(first!.mesh))) reason = "rigid-unit";
    if (reason) rejected.push({ source, reason });
    return { id: source.id, geometry: mesh.geometry, matrix: mesh.matrix };
  });
  if (rejected.length || sources.length < 2) {
    const failed = new Set(rejected.map(entry => entry.source));
    for (const source of sources) if (!failed.has(source)) rejected.push({ source, reason: "rigid-unit" });
  }
  const merged = first && !rejected.length
    ? mergeStaticProps(parts, { material: first.mesh.material as THREE.Material, enableVertexColors: false })
    : null;
  const mesh = merged?.mesh ?? null;
  if (mesh) substitute(sources, mesh);
  let disposed = false;
  function dispose(): void {
    if (disposed || !merged) return;
    disposed = true;
    merged.dispose();
    for (const source of sources) source.mesh.visible = true;
  }
  return {
    mesh, sources, rejected, dispose,
    rebuild(next = sources) {
      dispose();
      return mergeRigidDressing(next);
    },
  };
}

export interface MechanicalCue {
  readonly tick: number;
  readonly index: number;
  readonly intensity: number;
  readonly contact?: ContactEvent;
}

export interface MechanicalCueOptions {
  readonly playCue?: CraftAudioSynthHandle["playCue"];
  readonly cue?: CraftJuiceCueId;
  readonly onPulse?: (event: MechanicalCue) => void;
  readonly onHighlight?: (event: MechanicalCue) => void;
  readonly muted?: boolean;
  readonly reducedMotion?: boolean;
}

/** Use one driver per mechanism. Pass onContact to ContactBus.subscribe for discrete hits. */
export function createMechanicalCueDriver(options: MechanicalCueOptions = {}) {
  let muted = options.muted ?? false;
  let reducedMotion = options.reducedMotion ?? false;
  let lastTick = -1;
  let lastIndex: number | undefined;

  function advance(tick: number, index: number, intensity = 1, contact?: ContactEvent): boolean {
    if (!Number.isSafeInteger(tick) || tick <= lastTick || !Number.isSafeInteger(index) ||
        !Number.isFinite(intensity)) return false;
    lastTick = tick;
    if (!contact) {
      const previous = lastIndex;
      lastIndex = index;
      if (previous === undefined || index === previous) return false;
    }
    const event: MechanicalCue = {
      tick, index, intensity: THREE.MathUtils.clamp(intensity, 0, 1), ...(contact && { contact }),
    };
    if (!muted) options.playCue?.(options.cue ?? "gear_lock_click", { intensity: event.intensity });
    if (!reducedMotion) options.onPulse?.(event);
    options.onHighlight?.(event);
    return true;
  }

  return {
    /** The first sample establishes phase silently. A skipped or reversed span fires once. */
    step: (tick: number, index: number, intensity?: number) => advance(tick, index, intensity),
    onContact(event: ContactEvent) {
      const tick = event.simTick ?? event.tick;
      return advance(tick, tick, event.intensity, event);
    },
    setMuted(value: boolean) { muted = value; },
    setReducedMotion(value: boolean) { reducedMotion = value; },
    reset() {
      lastTick = -1;
      lastIndex = undefined;
    },
  };
}
