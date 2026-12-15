import {
  Document,
  PropertyType,
  type Accessor,
  type Material,
  type Node as GltfNode,
  type Primitive,
  type Scene,
} from "@gltf-transform/core";
import { ALL_EXTENSIONS, KHRMaterialsVariants, type MappingList } from "@gltf-transform/extensions";
import { draco, prune, unpartition } from "@gltf-transform/functions";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  collectGltfSceneNodes,
  DRACO_EXTENSION,
  inspectGlbBufferAsync,
  readGlbDocument,
  transformGltfCoordinate,
  tryReadDracoPrimitivePositions,
  visitGltfPositionBounds,
  type GlbInspectionReport,
} from "./glb.js";
import { createAccessorReader, MESHOPT_EXTENSIONS } from "./gltf-accessors.js";
import {
  countDocumentTriangles,
  createConfiguredNodeIO,
  inspectGlbDracoCoverage,
  inspectGlbTextureAudit,
  readOptimizationDocument,
  scopeDracoEncoder,
  validateOptimizationGeometry,
  type GlbDracoCoverageReport,
  type GlbTextureAuditEntry,
} from "./glb-wasm-optimizer.js";

const WHEEL_EXCLUDE_SUBSTRINGS = [
  "steering", "wheel_well", "wheelwell", "wheel_arch", "wheelarch", "wheelhouse", "fender", "spoiler", "trim",
];
const WHEEL_TOKEN_PATTERN = /^(?:wheel|wheels|tire|tires|tyre|tyres|rim|rims|whl)(?:fl|fr|rl|rr|lf|rf|lr|l|r|\d+)?$/;
function isWheelNodeName(name: string): boolean {
  const n = name.trim().toLowerCase();
  if (!n || WHEEL_EXCLUDE_SUBSTRINGS.some(bad => n.includes(bad))) return false;
  return n.split(/[^a-z0-9]+/).some(tok => tok.length > 0 && WHEEL_TOKEN_PATTERN.test(tok));
}

type WheelBounds = { min: [number, number, number]; max: [number, number, number] };

export function findGlbWheelNodes(doc: Record<string, unknown>, binary: Buffer | undefined, inspection: GlbInspectionReport, allowGeometricFallback: boolean) {
  if (!inspection.bounds || inspection.geometryVerified === false) return [];
  const meshBounds = new Map<number, WheelBounds>();
  const nodes = collectGltfSceneNodes(doc);
  const meshes = Array.isArray(doc.meshes) ? doc.meshes : [];
  const accessors = Array.isArray(doc.accessors) ? doc.accessors : [];
  const readAccessor = createAccessorReader(accessors,
    Array.isArray(doc.bufferViews) ? doc.bufferViews : [], Array.isArray(doc.buffers) ? doc.buffers : [], binary);
  const asset = doc.asset as { extras?: { pressmake?: { wheelNodes?: unknown; wheelNodeIndices?: unknown } } } | undefined;
  const hints = asset?.extras?.pressmake;
  const names = new Set(Array.isArray(hints?.wheelNodes) ? hints.wheelNodes : []);
  const indices = new Set(Array.isArray(hints?.wheelNodeIndices) ? hints.wheelNodeIndices : []);

  const emptyBox = (): WheelBounds => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] });
  const dracoPositionCache = new WeakMap<object, ReturnType<typeof tryReadDracoPrimitivePositions>>();
  const dracoDataUriCache = new Map<number, Buffer>();
  const readPrimitivePositions = (prim: Record<string, unknown>, position: number) => {
    const hasDraco = Boolean(
      prim.extensions &&
      typeof prim.extensions === "object" &&
      !Array.isArray(prim.extensions) &&
      (prim.extensions as Record<string, unknown>)[DRACO_EXTENSION] !== undefined,
    );
    if (hasDraco) {
      if (!dracoPositionCache.has(prim)) {
        dracoPositionCache.set(prim, tryReadDracoPrimitivePositions(doc, prim, binary, dracoDataUriCache));
      }
      return dracoPositionCache.get(prim);
    }
    return readAccessor(position, "VEC3");
  };
  // Assemble subtree bounds bottom-up, including ancestor scale and orientation.
  for (const [index, { node, matrix, parentIndex }] of [...nodes].reverse()) {
    const box = meshBounds.get(index) ?? emptyBox();
    const mesh = typeof node.mesh === "number" ? meshes[node.mesh] : undefined;
    for (const prim of Array.isArray(mesh?.primitives) ? mesh.primitives : []) {
      const position = prim?.attributes?.POSITION;
      if (typeof position !== "number") continue;
      visitGltfPositionBounds(accessors[position], matrix, () => readPrimitivePositions(prim, position), (x, y, z) => {
        const point = [x, y, z];
        for (const axis of [0, 1, 2] as const) {
          box.min[axis] = Math.min(box.min[axis], point[axis]!);
          box.max[axis] = Math.max(box.max[axis], point[axis]!);
        }
      });
    }
    if (!Number.isFinite(box.min[0])) continue;
    meshBounds.set(index, box);
    if (parentIndex !== null) {
      const parent = meshBounds.get(parentIndex) ?? emptyBox();
      for (const axis of [0, 1, 2] as const) {
        parent.min[axis] = Math.min(parent.min[axis], box.min[axis]);
        parent.max[axis] = Math.max(parent.max[axis], box.max[axis]);
      }
      meshBounds.set(parentIndex, parent);
    }
  }

  const { min, size: [width, height, length] } = inspection.bounds;
  if (Math.min(width, height, length) <= 1e-4) return [];
  type Hub = { index: number; name: string; x: number; z: number; height: number; priority: number; box: WheelBounds };
  // For nonstandard proportions the authored node origin must be a real
  // axle. Test actual vertices (including children) rather than AABB corners.
  const verifiedPivots = new Map<number, boolean>();
  function verifiesAxle(index: number, box: WheelBounds) {
    if (verifiedPivots.has(index)) return verifiedPivots.get(index);
    verifiedPivots.set(index, false);
    if (Math.abs(box.min[1] - min[1]) > 0.005) return false;
    const pivot = nodes.get(index)!.matrix;
    const points: number[] = [];
    const pending = [index];
    let bottom = Infinity;
    while (pending.length) {
      const { node, matrix } = nodes.get(pending.pop()!)!;
      if (Array.isArray(node.children)) for (const child of node.children) pending.push(child);
      if (typeof node.mesh !== "number") continue;
      for (const prim of meshes[node.mesh]?.primitives ?? []) {
        const positions = readPrimitivePositions(prim, prim.attributes.POSITION);
        if (!positions) return false;
        for (let v = 0; v < positions.count; v++) {
          const x = positions.read(v, 0), y = positions.read(v, 1), z = positions.read(v, 2);
          const worldY = transformGltfCoordinate(matrix, x, y, z, 1);
          bottom = Math.min(bottom, worldY);
          points.push(0, worldY, transformGltfCoordinate(matrix, x, y, z, 2));
        }
      }
    }
    if (points.length < 9 || Math.abs(bottom - min[1]) > 0.005) return false;
    const spin = measureWheelSpinEccentricity(points, [pivot[12]!, pivot[13]!, pivot[14]!]);
    const verified = spin.aspectDelta < 0.05 && spin.centerOffsetY < 0.005 && spin.centerOffsetZ < 0.005 &&
      spin.minYDrift < 0.01 && spin.maxYDrift < 0.01;
    verifiedPivots.set(index, verified);
    return verified;
  }
  const candidates = new Map<number, Hub>();
  const select = (geometric: boolean) => {
    const hintsByNode = new Map<number, boolean>();
    const selectedGroups = new Set<number>();
    for (const [index, { node, parentIndex }] of nodes) {
      if (parentIndex !== null && selectedGroups.has(parentIndex)) {
        selectedGroups.add(index);
        continue;
      }
      const box = meshBounds.get(index);
      if (!box) continue;
      const mesh = typeof node.mesh === "number" ? meshes[node.mesh] : undefined;
      const nodeName = typeof node.name === "string" ? node.name.trim() : "";
      const meshName = typeof mesh?.name === "string" ? mesh.name.trim() : "";
      const explicit = indices.has(index) || (!indices.size && (names.has(nodeName) || names.has(meshName)));
      const named = isWheelNodeName(nodeName) || isWheelNodeName(meshName);
      const hinted = explicit || named || (parentIndex !== null && hintsByNode.get(parentIndex) === true);
      hintsByNode.set(index, hinted);
      if (!hinted && !(geometric && mesh)) continue;

      const x = (box.min[0] + box.max[0] - width) * 0.5 - min[0];
      const y = (box.min[1] + box.max[1] - height) * 0.5 - min[1];
      const z = (box.min[2] + box.max[2] - length) * 0.5 - min[2];
      const sx = box.max[0] - box.min[0], sy = box.max[1] - box.min[1], sz = box.max[2] - box.min[2];
      const isInline = Math.abs(x) <= width * 0.28 && Math.abs(z) >= length * 0.12;
      const isLateral = Math.abs(x) >= width * 0.12;
      const maxWidthRatio = isInline ? 0.85 : 0.52;
      if ((!isInline && !isLateral) || sx > width * maxWidthRatio) continue;
      const conventional = sz <= length * 0.52 && sy >= height * 0.10 && sy <= height * 0.75 &&
        box.min[1] <= min[1] + height * 0.32 && y < 0;
      if (!conventional && (!(explicit || named) || !verifiesAxle(index, box))) continue;
      const priority = explicit ? 3 : named ? 2 : hinted ? 1 : 0;
      const previous = candidates.get(index);
      if (!previous || priority > previous.priority || (priority === previous.priority && sy > previous.height)) {
        candidates.set(index, { index, name: nodeName || meshName || `node_${index}`, x, z, height: sy, priority, box });
      }
      if (hinted && (!indices.size || explicit)) selectedGroups.add(index);
    }
  };

  const selectSymmetricLayout = (raw: Hub[]): Hub[] => {
    if (raw.length === 0) return [];
    const ordered = [...raw].sort((a, b) =>
      b.priority - a.priority || b.height - a.height || a.index - b.index,
    );
    const deduped: Hub[] = [];
    for (const hub of ordered) {
      if (deduped.some(kept =>
        Math.abs(hub.x - kept.x) <= width * 0.10 &&
        Math.abs(hub.z - kept.z) <= length * 0.10)) {
        continue;
      }
      deduped.push(hub);
    }

    const lateral = deduped.filter(h => Math.abs(h.x) >= width * 0.12);
    const inline = deduped.filter(h => Math.abs(h.x) < width * 0.12 && Math.abs(h.z) >= length * 0.12);

    // 4/6/8-wheel paired-axle vehicles (left/right matched along longitudinal Z).
    if (lateral.length >= 4 && !inline.some(h => h.priority >= 2)) {
      const left = lateral.filter(h => h.x < 0).sort((a, b) => a.z - b.z);
      const right = lateral.filter(h => h.x > 0).sort((a, b) => a.z - b.z);
      if (left.length === right.length && left.length >= 2 && left.length <= 4) {
        const axles: Array<{ z: number; left: Hub; right: Hub }> = [];
        let ok = true;
        for (let k = 0; k < left.length; k++) {
          const l = left[k]!;
          const r = right[k]!;
          if (Math.abs(l.z - r.z) > length * 0.22) {
            ok = false;
            break;
          }
          axles.push({ z: 0.5 * (l.z + r.z), left: l, right: r });
        }
        if (ok && axles[0]!.z <= -length * 0.12 && axles[axles.length - 1]!.z >= length * 0.12 &&
            axles.every((axle, k) => k === 0 || axle.z - axles[k - 1]!.z >= length * 0.12)) {
          return axles.flatMap(axle => [axle.left, axle.right]);
        }
      }
    }

    // 2-wheel motorcycles (front + rear inline) or coaxial 2-wheelers.
    if (deduped.length === 2) {
      const [a, b] = [...deduped].sort((u, v) => u.z - v.z) as [Hub, Hub];
      if (a.z <= -length * 0.12 && b.z >= length * 0.12 &&
          Math.abs(a.x) <= width * 0.28 && Math.abs(b.x) <= width * 0.28 &&
          Math.abs(a.x - b.x) <= width * 0.25) {
        return [a, b];
      }
      if (a.x * b.x < 0 && Math.abs(a.x) >= width * 0.12 && Math.abs(b.x) >= width * 0.12 &&
          Math.abs(a.z - b.z) <= length * 0.22) {
        return a.x < b.x ? [a, b] : [b, a];
      }
    }
    return [];
  };

  select(false);
  const explicitLayout = selectSymmetricLayout([...candidates.values()]);
  if (explicitLayout.length > 0) return explicitLayout;
  if (allowGeometricFallback) {
    select(true);
    return selectSymmetricLayout([...candidates.values()]);
  }
  return [];
}

export type VehicleWheelSlotId =
  | "FL"
  | "FR"
  | "RL"
  | "RR"
  | "F"
  | "R"
  | "ML"
  | "MR"
  | "M1L"
  | "M1R"
  | "M2L"
  | "M2R";

export type VehicleWheelFitSource =
  | "separated-wheel-nodes"
  | "glb-wheel-nodes"
  | "connected-component-analysis"
  | "lower-quadrant-estimate";

export interface ActorWheelFitEntry {
  readonly slot: VehicleWheelSlotId;
  readonly front: boolean;
  readonly side: "left" | "right" | "center";
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly width: number;
  readonly axis: readonly [number, number, number];
  readonly aabb: {
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
  };
  readonly confidence: number;
  readonly source: VehicleWheelFitSource;
  readonly nodeName?: string;
  readonly nodeIndex?: number;
}

export interface ActorWheelFit {
  readonly coordinateSpace: "actor-local";
  readonly glbSha256: string;
  readonly articulated: boolean;
  readonly source: VehicleWheelFitSource;
  readonly confidence: number;
  readonly wheels: readonly ActorWheelFitEntry[];
  readonly wheelSlots?: Readonly<Partial<Record<"FL" | "FR" | "RL" | "RR", string>>>;
  readonly reason?: string;
}

export type VehicleWheelSeparationStatus =
  | "separated"
  | "already-articulated"
  | "fused-unseparable"
  | "rejected-geometry"
  | "skipped-deforming";

export interface SeparateVehicleWheelsOptions {
  /** Re-compress output with Draco (defaults to preserving input Draco status). */
  draco?: boolean;
  /** Fail if Draco encoding was requested and unavailable/incomplete. */
  requireDraco?: boolean;
  /** World-space vertex welding tolerance in meters for connected-component adjacency. */
  weldTolerance?: number;
  /**
   * When true, inspect the separated chassis for floating/disconnected wheel gaps and
   * automatically synthesize stationary through-axles, hub drums, brake calipers, and
   * suspension struts extending cleanly into each wheel hub center.
   */
  bridgeDisconnectedAxles?: boolean;
  signal?: AbortSignal;
  /** Internal test hook for Draco encoder injection. */
  _dracoEncoderOverride?: unknown | null;
}

export interface SeparateVehicleWheelsResult {
  readonly status: VehicleWheelSeparationStatus;
  readonly separated: boolean;
  readonly separationMethod?: "connected-components" | "cylindrical-open-wheels";
  readonly bytes: Buffer;
  readonly wheelNodes: readonly string[];
  readonly wheelNodeIndices: readonly number[];
  readonly wheelFit: ActorWheelFit;
  readonly wheelMetrics?: Readonly<Partial<Record<"FL" | "FR" | "RL" | "RR", WheelSpinEccentricityReport>>>;
  readonly inputTriangles: number;
  readonly outputTriangles: number;
  readonly texturesPreserved: boolean;
  readonly maxSurfaceDeviation: number;
  readonly dracoCoverage: GlbDracoCoverageReport;
  readonly bridgedWheelSlots?: readonly ("FL" | "FR" | "RL" | "RR")[];
  readonly addedBridgeTriangles?: number;
  readonly reason?: string;
  readonly fallbackReason?: string;
}

export interface WheelAxleSpec {
  readonly slot: "FL" | "FR" | "RL" | "RR";
  readonly center: readonly [number, number, number];
  readonly radius: number;
  readonly width: number;
}

export interface WheelAxleConnectivityEntry {
  readonly slot: "FL" | "FR" | "RL" | "RR";
  readonly side: "left" | "right";
  readonly axle: "front" | "rear";
  readonly hubCenterX: number;
  readonly innerFaceX: number;
  readonly nearestChassisX: number | null;
  readonly gapMeters: number;
  readonly floating: boolean;
}

export interface VehicleAxleConnectivityReport {
  readonly hasFloatingWheels: boolean;
  readonly floatingSlots: readonly ("FL" | "FR" | "RL" | "RR")[];
  readonly wheels: readonly WheelAxleConnectivityEntry[];
}

export interface AttachStationaryAxleBridgesOptions {
  readonly wheels: readonly WheelAxleSpec[];
  /** Force bridging both axles even when no gap is detected (default: only bridge floating axles). */
  readonly forceAllAxles?: boolean;
  /** Include diagonal suspension struts between the chassis core and bridged hub uprights (default: true). */
  readonly includeSuspensionStruts?: boolean;
  /** Material name for the stationary metallic bridge mesh (default: "Chassis_Axle_Bridge_Gunmetal"). */
  readonly materialName?: string;
  /** Node name for the stationary bridge mesh (default: "Chassis_Axle_Bridges"). */
  readonly nodeName?: string;
}

export interface AttachStationaryAxleBridgesResult {
  readonly attached: boolean;
  readonly nodeName: string;
  readonly materialName: string;
  readonly addedTriangles: number;
  readonly bridgedSlots: readonly ("FL" | "FR" | "RL" | "RR")[];
}

type Vec3 = [number, number, number];
type Mat4 = readonly number[];

interface Aabb3 {
  min: Vec3;
  max: Vec3;
}

function emptyBox(): Aabb3 {
  return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

function expandBox(box: Aabb3, x: number, y: number, z: number): void {
  if (x < box.min[0]) box.min[0] = x;
  if (y < box.min[1]) box.min[1] = y;
  if (z < box.min[2]) box.min[2] = z;
  if (x > box.max[0]) box.max[0] = x;
  if (y > box.max[1]) box.max[1] = y;
  if (z > box.max[2]) box.max[2] = z;
}

function unionBox(dst: Aabb3, src: Aabb3): void {
  expandBox(dst, src.min[0], src.min[1], src.min[2]);
  expandBox(dst, src.max[0], src.max[1], src.max[2]);
}

function boxSize(box: Aabb3): Vec3 {
  return [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
}

function boxCenter(box: Aabb3): Vec3 {
  return [
    (box.min[0] + box.max[0]) * 0.5,
    (box.min[1] + box.max[1]) * 0.5,
    (box.min[2] + box.max[2]) * 0.5,
  ];
}

function round4(n: number): number {
  return Number(n.toFixed(4));
}

function roundVec3(v: readonly [number, number, number]): readonly [number, number, number] {
  return [round4(v[0]), round4(v[1]), round4(v[2])];
}

function computeNormalMatrix3(m: Mat4): readonly [number, number, number, number, number, number, number, number, number] {
  // Column-major 4x4 upper-left 3x3 -> inverse transpose
  const a00 = m[0]!, a10 = m[1]!, a20 = m[2]!;
  const a01 = m[4]!, a11 = m[5]!, a21 = m[6]!;
  const a02 = m[8]!, a12 = m[9]!, a22 = m[10]!;

  const b00 = a11 * a22 - a12 * a21;
  const b01 = a12 * a20 - a10 * a22;
  const b02 = a10 * a21 - a11 * a20;
  const det = a00 * b00 + a01 * b01 + a02 * b02;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) {
    return [1, 0, 0, 0, 1, 0, 0, 0, 1];
  }
  const inv = 1 / det;
  // Inverse transpose in column-major order
  return [
    b00 * inv,
    b01 * inv,
    b02 * inv,
    (a02 * a21 - a01 * a22) * inv,
    (a00 * a22 - a02 * a20) * inv,
    (a01 * a20 - a00 * a21) * inv,
    (a01 * a12 - a02 * a11) * inv,
    (a02 * a10 - a00 * a12) * inv,
    (a00 * a11 - a01 * a10) * inv,
  ];
}

function transformVec3Dir(
  m3: readonly [number, number, number, number, number, number, number, number, number],
  x: number,
  y: number,
  z: number,
): Vec3 {
  const ox = m3[0] * x + m3[3] * y + m3[6] * z;
  const oy = m3[1] * x + m3[4] * y + m3[7] * z;
  const oz = m3[2] * x + m3[5] * y + m3[8] * z;
  const len = Math.hypot(ox, oy, oz);
  return len > 1e-8 ? [ox / len, oy / len, oz / len] : [0, 1, 0];
}

interface SourcePrimitiveRef {
  readonly refId: number;
  readonly node: GltfNode;
  readonly primitive: Primitive;
  readonly material: Material | null;
  readonly mirrored: boolean;
  readonly normalMatrix: readonly [number, number, number, number, number, number, number, number, number];
  readonly tangentMatrix: readonly [number, number, number, number, number, number, number, number, number];
  readonly indices: Uint32Array;
  readonly worldPositions: Float64Array; // 3 * vertexCount
  readonly triCount: number;
}

function collectScenePrimitives(scene: Scene): {
  refs: SourcePrimitiveRef[];
  vehicleBox: Aabb3;
} {
  const refs: SourcePrimitiveRef[] = [];
  const vehicleBox = emptyBox();
  const elem: Vec3 = [0, 0, 0];

  scene.traverse((node) => {
    const mesh = node.getMesh();
    if (!mesh) return;
    const worldMatrix = node.getWorldMatrix();
    const normalMatrix = computeNormalMatrix3(worldMatrix);
    const tangentMatrix: readonly [number, number, number, number, number, number, number, number, number] = [
      worldMatrix[0]!, worldMatrix[1]!, worldMatrix[2]!,
      worldMatrix[4]!, worldMatrix[5]!, worldMatrix[6]!,
      worldMatrix[8]!, worldMatrix[9]!, worldMatrix[10]!,
    ];
    const [a, b, c, d, e, f, g, h, i] = tangentMatrix;
    const mirrored = a * (e * i - f * h) + d * (f * c - b * i) + g * (b * h - e * c) < 0;
    for (const primitive of mesh.listPrimitives()) {
      if (primitive.getMode() !== 4) continue;
      const pos = primitive.getAttribute("POSITION");
      if (!pos) continue;
      const vCount = pos.getCount();
      if (vCount < 3) continue;
      const worldPositions = new Float64Array(vCount * 3);
      for (let i = 0; i < vCount; i++) {
        pos.getElement(i, elem);
        const wx = transformGltfCoordinate(worldMatrix, elem[0], elem[1], elem[2], 0);
        const wy = transformGltfCoordinate(worldMatrix, elem[0], elem[1], elem[2], 1);
        const wz = transformGltfCoordinate(worldMatrix, elem[0], elem[1], elem[2], 2);
        worldPositions[i * 3] = wx;
        worldPositions[i * 3 + 1] = wy;
        worldPositions[i * 3 + 2] = wz;
        expandBox(vehicleBox, wx, wy, wz);
      }
      const idxAcc = primitive.getIndices();
      const idxCount = idxAcc ? idxAcc.getCount() : vCount;
      const triCount = Math.floor(idxCount / 3);
      if (triCount < 1) continue;
      const indices = new Uint32Array(triCount * 3);
      if (idxAcc) {
        for (let i = 0; i < triCount * 3; i++) indices[i] = idxAcc.getScalar(i);
      } else {
        for (let i = 0; i < triCount * 3; i++) indices[i] = i;
      }
      refs.push({
        refId: refs.length,
        node,
        primitive,
        material: primitive.getMaterial(),
        mirrored,
        normalMatrix,
        tangentMatrix,
        indices,
        worldPositions,
        triCount,
      });
    }
  });
  return { refs, vehicleBox };
}

class UnionFind {
  private readonly parent: Int32Array;
  private readonly rank: Uint8Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    this.rank = new Uint8Array(size);
    for (let i = 0; i < size; i++) this.parent[i] = i;
  }

  find(x: number): number {
    let root = x;
    while (this.parent[root] !== root) root = this.parent[root]!;
    let curr = x;
    while (curr !== root) {
      const next = this.parent[curr]!;
      this.parent[curr] = root;
      curr = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra === rb) return;
    if (this.rank[ra]! < this.rank[rb]!) {
      this.parent[ra] = rb;
    } else if (this.rank[ra]! > this.rank[rb]!) {
      this.parent[rb] = ra;
    } else {
      this.parent[rb] = ra;
      this.rank[ra] = this.rank[ra]! + 1;
    }
  }
}

interface TriangleRef {
  readonly refId: number;
  readonly triIndex: number;
}

interface MeshComponent {
  readonly id: number;
  readonly box: Aabb3;
  readonly center: Vec3;
  readonly size: Vec3;
  readonly triangles: TriangleRef[];
  readonly uniquePoints: number[]; // flat [x, y, z, ...]
  readonly nodeNames: Set<string>;
}

const HALF_NEIGHBOR_OFFSETS: ReadonlyArray<readonly [number, number, number]> = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
  [1, 1, 0],
  [1, -1, 0],
  [1, 0, 1],
  [1, 0, -1],
  [0, 1, 1],
  [0, 1, -1],
  [1, 1, 1],
  [1, 1, -1],
  [1, -1, 1],
  [1, -1, -1],
];

function buildConnectedComponents(refs: readonly SourcePrimitiveRef[], weldEps: number): MeshComponent[] {
  const invEps = 1 / weldEps;
  const epsSq = weldEps * weldEps;

  // Step 1: Quantize all world-space positions into spatial hash cells.
  const cellToId = new Map<string, number>();
  const cellRepX: number[] = [];
  const cellRepY: number[] = [];
  const cellRepZ: number[] = [];
  const cellCoords: [number, number, number][] = [];
  const vertexCellIds: Int32Array[] = [];

  for (const ref of refs) {
    const pos = ref.worldPositions;
    const vCount = pos.length / 3;
    const ids = new Int32Array(vCount);
    for (let v = 0; v < vCount; v++) {
      const x = pos[v * 3]!;
      const y = pos[v * 3 + 1]!;
      const z = pos[v * 3 + 2]!;
      const ix = Math.round(x * invEps);
      const iy = Math.round(y * invEps);
      const iz = Math.round(z * invEps);
      const key = `${ix},${iy},${iz}`;
      let cid = cellToId.get(key);
      if (cid === undefined) {
        cid = cellRepX.length;
        cellToId.set(key, cid);
        cellRepX.push(x);
        cellRepY.push(y);
        cellRepZ.push(z);
        cellCoords.push([ix, iy, iz]);
      }
      ids[v] = cid;
    }
    vertexCellIds.push(ids);
  }

  const totalCells = cellRepX.length;
  const uf = new UnionFind(totalCells);

  // Step 2: Merge adjacent quantized cells whose representative points are within weldEps.
  for (let cid = 0; cid < totalCells; cid++) {
    const [ix, iy, iz] = cellCoords[cid]!;
    const rx = cellRepX[cid]!;
    const ry = cellRepY[cid]!;
    const rz = cellRepZ[cid]!;
    for (const [dx, dy, dz] of HALF_NEIGHBOR_OFFSETS) {
      const nKey = `${ix + dx},${iy + dy},${iz + dz}`;
      const nid = cellToId.get(nKey);
      if (nid === undefined) continue;
      const ddx = rx - cellRepX[nid]!;
      const ddy = ry - cellRepY[nid]!;
      const ddz = rz - cellRepZ[nid]!;
      if (ddx * ddx + ddy * ddy + ddz * ddz <= epsSq * 2.25) {
        uf.union(cid, nid);
      }
    }
  }

  // Step 3: Union triangle vertices.
  for (const ref of refs) {
    const ids = vertexCellIds[ref.refId]!;
    const indices = ref.indices;
    for (let t = 0; t < ref.triCount; t++) {
      const c0 = ids[indices[t * 3]!]!;
      const c1 = ids[indices[t * 3 + 1]!]!;
      const c2 = ids[indices[t * 3 + 2]!]!;
      uf.union(c0, c1);
      uf.union(c1, c2);
    }
  }

  // Step 4: Group triangles and unique points by component root.
  const rootToComp = new Map<
    number,
    { box: Aabb3; triangles: TriangleRef[]; seenCells: Set<number>; uniquePoints: number[]; nodeNames: Set<string> }
  >();

  for (const ref of refs) {
    const ids = vertexCellIds[ref.refId]!;
    const indices = ref.indices;
    const nodeName = ref.node.getName().trim();
    for (let t = 0; t < ref.triCount; t++) {
      const c0 = ids[indices[t * 3]!]!;
      const c1 = ids[indices[t * 3 + 1]!]!;
      const c2 = ids[indices[t * 3 + 2]!]!;
      const root = uf.find(c0);
      let comp = rootToComp.get(root);
      if (!comp) {
        comp = {
          box: emptyBox(),
          triangles: [],
          seenCells: new Set<number>(),
          uniquePoints: [],
          nodeNames: new Set<string>(),
        };
        rootToComp.set(root, comp);
      }
      comp.triangles.push({ refId: ref.refId, triIndex: t });
      if (nodeName) comp.nodeNames.add(nodeName);
      for (const cid of [c0, c1, c2]) {
        if (!comp.seenCells.has(cid)) {
          comp.seenCells.add(cid);
          const px = cellRepX[cid]!;
          const py = cellRepY[cid]!;
          const pz = cellRepZ[cid]!;
          expandBox(comp.box, px, py, pz);
          comp.uniquePoints.push(px, py, pz);
        }
      }
    }
  }

  const components: MeshComponent[] = [];
  for (const entry of rootToComp.values()) {
    components.push({
      id: components.length,
      box: entry.box,
      center: boxCenter(entry.box),
      size: boxSize(entry.box),
      triangles: entry.triangles,
      uniquePoints: entry.uniquePoints,
      nodeNames: entry.nodeNames,
    });
  }
  return components;
}

interface WheelClusterCandidate {
  readonly componentIds: number[];
  readonly box: Aabb3;
  readonly center: Vec3;
  readonly size: Vec3;
  readonly radius: number;
  readonly width: number;
  readonly circularityRatio: number;
  readonly circularityCv: number;
  readonly populatedSectors: number;
  readonly confidence: number;
}

function evaluateCircularity(points: readonly number[], center: Vec3, size: Vec3): {
  valid: boolean;
  radius: number;
  minMaxRatio: number;
  cv: number;
  populatedSectors: number;
} {
  const numSectors = 12;
  const sectorMax = new Float64Array(numSectors);
  const sectorCount = new Int32Array(numSectors);
  const radii: number[] = [];
  const cy = center[1];
  const cz = center[2];
  const expectedR = 0.25 * (size[1] + size[2]);
  if (expectedR <= 1e-4) {
    return { valid: false, radius: 0, minMaxRatio: 0, cv: 1, populatedSectors: 0 };
  }

  for (let i = 0; i < points.length; i += 3) {
    const dy = points[i + 1]! - cy;
    const dz = points[i + 2]! - cz;
    const r = Math.hypot(dy, dz);
    radii.push(r);
    if (r < expectedR * 0.25) continue;
    let angle = Math.atan2(dy, dz);
    if (angle < 0) angle += Math.PI * 2;
    const sec = Math.min(numSectors - 1, Math.floor((angle / (Math.PI * 2)) * numSectors));
    sectorCount[sec] = sectorCount[sec]! + 1;
    if (r > sectorMax[sec]!) sectorMax[sec] = r;
  }

  let populatedSectors = 0;
  const activeMax: number[] = [];
  for (let s = 0; s < numSectors; s++) {
    if (sectorCount[s]! > 0 && sectorMax[s]! > 0) {
      populatedSectors += 1;
      activeMax.push(sectorMax[s]!);
    }
  }
  if (populatedSectors < 10 || activeMax.length < 10) {
    return { valid: false, radius: expectedR, minMaxRatio: 0, cv: 1, populatedSectors };
  }

  let minR = Infinity;
  let maxR = -Infinity;
  let sum = 0;
  for (const r of activeMax) {
    if (r < minR) minR = r;
    if (r > maxR) maxR = r;
    sum += r;
  }
  const mean = sum / activeMax.length;
  let varSum = 0;
  for (const r of activeMax) {
    const d = r - mean;
    varSum += d * d;
  }
  const cv = mean > 1e-6 ? Math.sqrt(varSum / activeMax.length) / mean : 1;
  const minMaxRatio = maxR > 1e-6 ? minR / maxR : 0;

  // Reject rectangular boxes (minMaxRatio ~= 0.707) and irregular fenders while accepting >=10-segment cylinders/toroids.
  const radiusConsistency = Math.abs(mean - expectedR) / Math.max(expectedR, 1e-5);
  const valid = populatedSectors >= 11 && minMaxRatio >= 0.78 && cv <= 0.12 && radiusConsistency <= 0.2;
  return { valid, radius: mean, minMaxRatio, cv, populatedSectors };
}

function isCaliperOnlyComponent(comp: MeshComponent): boolean {
  if (comp.nodeNames.size === 0) return false;
  for (const name of comp.nodeNames) {
    if (!/caliper|brake_?pad/i.test(name)) return false;
  }
  return true;
}

function findFourDiscreteWheelClusters(
  components: readonly MeshComponent[],
  vehicleBox: Aabb3,
): {
  clusters: Record<"FL" | "FR" | "RL" | "RR", WheelClusterCandidate> | null;
  reason?: string;
} {
  const [W, H, L] = boxSize(vehicleBox);
  const [vcx, vcy, vcz] = boxCenter(vehicleBox);
  if (Math.min(W, H, L) <= 1e-4) return { clusters: null, reason: "degenerate-vehicle-bounds" };
  if (components.length < 5) return { clusters: null, reason: "welded-single-component" };

  // Identify chassis-spanning components (never wheel candidates).
  const isChassisComp = (c: MeshComponent): boolean => {
    const [sx, sy, sz] = c.size;
    return (
      sx > W * 0.52 ||
      sz > L * 0.52 ||
      sy > H * 0.80 ||
      c.box.max[1] > vehicleBox.min[1] + H * 0.82 ||
      (c.box.min[0] < vcx - W * 0.08 && c.box.max[0] > vcx + W * 0.08 && Math.max(sy, sz) > Math.min(H, L) * 0.25)
    );
  };

  // Pass 1: Find primary wheel-sized circular components in lower four quadrants.
  const primaries: Array<{ comp: MeshComponent; circ: ReturnType<typeof evaluateCircularity> }> = [];
  for (const comp of components) {
    if (isChassisComp(comp) || isCaliperOnlyComponent(comp)) continue;
    const [sx, sy, sz] = comp.size;
    const [cx, cy, cz] = comp.center;
    if (comp.triangles.length < 16) continue;
    if (comp.box.min[1] > vehicleBox.min[1] + H * 0.26) continue;
    if (cy > vcy + H * 0.12) continue;
    if (sy < H * 0.14 || sy > H * 0.78) continue;
    if (sz < L * 0.08 || sz > L * 0.42) continue;
    if (sx < W * 0.04 || sx > W * 0.36) continue;
    const yzRatio = sy / Math.max(sz, 1e-5);
    if (yzRatio < 0.78 || yzRatio > 1.28) continue;
    if (sx > Math.max(sy, sz) * 1.15) continue;
    if (Math.abs(cx - vcx) < W * 0.16 || Math.abs(cz - vcz) < L * 0.14) continue;
    const circ = evaluateCircularity(comp.uniquePoints, comp.center, comp.size);
    if (!circ.valid) continue;
    primaries.push({ comp, circ });
  }

  if (primaries.length === 0) {
    return { clusters: null, reason: "no-discrete-wheel-components" };
  }
  if (primaries.length < 4) {
    return { clusters: null, reason: "insufficient-circular-wheel-components" };
  }

  // Pass 2: Group concentric nested sub-components (rims, spokes, center caps) inside each primary wheel envelope.
  const assignedToCluster = new Set<number>();
  const clusterList: WheelClusterCandidate[] = [];
  const sortedPrimaries = [...primaries].sort((a, b) => b.circ.radius - a.circ.radius || b.comp.triangles.length - a.comp.triangles.length);

  for (const primary of sortedPrimaries) {
    if (assignedToCluster.has(primary.comp.id)) continue;
    const mergedIds = [primary.comp.id];
    assignedToCluster.add(primary.comp.id);
    const mergedBox: Aabb3 = {
      min: [...primary.comp.box.min],
      max: [...primary.comp.box.max],
    };
    const mergedPts = [...primary.comp.uniquePoints];
    const padX = Math.max(0.015, primary.comp.size[0] * 0.08);
    const padR = Math.max(0.015, primary.circ.radius * 0.06);

    for (const other of components) {
      if (assignedToCluster.has(other.id) || isChassisComp(other) || isCaliperOnlyComponent(other)) continue;
      const inX = other.box.min[0] >= mergedBox.min[0] - padX && other.box.max[0] <= mergedBox.max[0] + padX;
      const inY = other.box.min[1] >= mergedBox.min[1] - padR && other.box.max[1] <= mergedBox.max[1] + padR;
      const inZ = other.box.min[2] >= mergedBox.min[2] - padR && other.box.max[2] <= mergedBox.max[2] + padR;
      if (!inX || !inY || !inZ) continue;
      // Verify concentricity with wheel center in YZ plane.
      const dy = other.center[1] - primary.comp.center[1];
      const dz = other.center[2] - primary.comp.center[2];
      if (Math.hypot(dy, dz) > primary.circ.radius * 0.35) continue;
      mergedIds.push(other.id);
      assignedToCluster.add(other.id);
      unionBox(mergedBox, other.box);
      for (let i = 0; i < other.uniquePoints.length; i++) mergedPts.push(other.uniquePoints[i]!);
    }

    const cBoxCenter = boxCenter(mergedBox);
    const cSize = boxSize(mergedBox);
    const cCirc = evaluateCircularity(mergedPts, cBoxCenter, cSize);
    if (!cCirc.valid) continue;

    // Refine the wheel rotation pivot from outer-tire perimeter circle fitting so asymmetric
    // inner hubs/spokes never shift the wheel off its true tread axis.
    const circleFit = fitOuterTireCircleYZ(mergedPts, {
      initialCenter: [cBoxCenter[1], cBoxCenter[2]],
    });
    const useCircleCenter =
      circleFit.valid &&
      circleFit.populatedSectors >= 18 &&
      Math.hypot(circleFit.cy - cBoxCenter[1], circleFit.cz - cBoxCenter[2]) <= cCirc.radius * 0.25;
    const cCenter: Vec3 = useCircleCenter
      ? [cBoxCenter[0], circleFit.cy, circleFit.cz]
      : cBoxCenter;
    const fittedRadius = useCircleCenter ? circleFit.radius : 0.25 * (cSize[1] + cSize[2]);

    const conf = Math.min(
      0.99,
      Math.max(0.7, 0.72 + 0.18 * cCirc.minMaxRatio + 0.10 * (1 - Math.min(1, cCirc.cv / 0.12))),
    );
    clusterList.push({
      componentIds: mergedIds,
      box: mergedBox,
      center: cCenter,
      size: cSize,
      radius: fittedRadius,
      width: cSize[0],
      circularityRatio: cCirc.minMaxRatio,
      circularityCv: cCirc.cv,
      populatedSectors: cCirc.populatedSectors,
      confidence: round4(conf),
    });
  }

  // Pass 3: Assign best candidate per quadrant (FL: -X,-Z; FR: +X,-Z; RL: -X,+Z; RR: +X,+Z).
  const byQuad: Record<"FL" | "FR" | "RL" | "RR", WheelClusterCandidate[]> = {
    FL: [],
    FR: [],
    RL: [],
    RR: [],
  };
  for (const cl of clusterList) {
    const left = cl.center[0] < vcx;
    const front = cl.center[2] < vcz;
    const slot = front ? (left ? "FL" : "FR") : left ? "RL" : "RR";
    byQuad[slot].push(cl);
  }
  if (!byQuad.FL.length || !byQuad.FR.length || !byQuad.RL.length || !byQuad.RR.length) {
    return { clusters: null, reason: "missing-four-quadrant-wheels" };
  }

  const pickBest = (list: WheelClusterCandidate[]) =>
    [...list].sort((a, b) => b.radius - a.radius || b.confidence - a.confidence)[0]!;

  const FL = pickBest(byQuad.FL);
  const FR = pickBest(byQuad.FR);
  const RL = pickBest(byQuad.RL);
  const RR = pickBest(byQuad.RR);

  // Pass 4: Strict symmetry, track width, wheelbase, radius & ground alignment checks.
  if (Math.abs(FL.center[2] - FR.center[2]) > L * 0.08) {
    return { clusters: null, reason: "front-axle-z-asymmetry" };
  }
  if (Math.abs(RL.center[2] - RR.center[2]) > L * 0.08) {
    return { clusters: null, reason: "rear-axle-z-asymmetry" };
  }
  const frontLeftOff = Math.abs(FL.center[0] - vcx);
  const frontRightOff = Math.abs(FR.center[0] - vcx);
  const rearLeftOff = Math.abs(RL.center[0] - vcx);
  const rearRightOff = Math.abs(RR.center[0] - vcx);
  if (Math.abs(frontLeftOff - frontRightOff) > W * 0.10 || Math.abs(rearLeftOff - rearRightOff) > W * 0.10) {
    return { clusters: null, reason: "lateral-track-asymmetry" };
  }
  const frontTrack = FR.center[0] - FL.center[0];
  const rearTrack = RR.center[0] - RL.center[0];
  if (frontTrack < W * 0.42 || rearTrack < W * 0.42) {
    return { clusters: null, reason: "track-width-too-narrow" };
  }
  const wheelbase = 0.5 * (RL.center[2] + RR.center[2]) - 0.5 * (FL.center[2] + FR.center[2]);
  if (wheelbase < L * 0.35 || wheelbase > L * 0.85) {
    return { clusters: null, reason: "wheelbase-out-of-range" };
  }
  if (
    Math.abs(FL.radius - FR.radius) / Math.max(FL.radius, FR.radius) > 0.12 ||
    Math.abs(RL.radius - RR.radius) / Math.max(RL.radius, RR.radius) > 0.12
  ) {
    return { clusters: null, reason: "axle-radius-mismatch" };
  }
  const frontR = 0.5 * (FL.radius + FR.radius);
  const rearR = 0.5 * (RL.radius + RR.radius);
  if (frontR / rearR < 0.65 || frontR / rearR > 1.45) {
    return { clusters: null, reason: "front-rear-radius-ratio-out-of-range" };
  }
  const minYs = [FL.box.min[1], FR.box.min[1], RL.box.min[1], RR.box.min[1]];
  const maxMinY = Math.max(...minYs);
  const minMinY = Math.min(...minYs);
  if (maxMinY > vehicleBox.min[1] + H * 0.15 || maxMinY - minMinY > Math.max(H * 0.08, 0.05)) {
    return { clusters: null, reason: "wheel-ground-alignment-mismatch" };
  }

  // Pass 5: Wheel-arch / tread clearance check — reject when body geometry deeply intrudes into tire tread rings.
  const selectedIds = new Set([...FL.componentIds, ...FR.componentIds, ...RL.componentIds, ...RR.componentIds]);
  const four = [FL, FR, RL, RR];
  for (const wheel of four) {
    let intrudingBodyPts = 0;
    const xLo = wheel.box.min[0] + wheel.width * 0.15;
    const xHi = wheel.box.max[0] - wheel.width * 0.15;
    const rLo = wheel.radius * 0.48;
    const rHi = wheel.radius * 0.90;
    for (const comp of components) {
      if (selectedIds.has(comp.id) || isCaliperOnlyComponent(comp)) continue;
      if (
        comp.box.max[0] < xLo || comp.box.min[0] > xHi ||
        comp.box.max[1] < wheel.box.min[1] || comp.box.min[1] > wheel.box.max[1] ||
        comp.box.max[2] < wheel.box.min[2] || comp.box.min[2] > wheel.box.max[2]
      ) {
        continue;
      }
      const pts = comp.uniquePoints;
      for (let i = 0; i < pts.length; i += 3) {
        const x = pts[i]!;
        if (x <= xLo || x >= xHi) continue;
        const r = Math.hypot(pts[i + 1]! - wheel.center[1], pts[i + 2]! - wheel.center[2]);
        if (r > rLo && r < rHi) {
          intrudingBodyPts += 1;
          if (intrudingBodyPts > 8) {
            return { clusters: null, reason: "wheel-arch-clearance-violation" };
          }
        }
      }
    }
  }

  return { clusters: { FL, FR, RL, RR } };
}

/**
 * Computes an honest non-destructive `wheelFit` estimate in actor-local coordinates from a vehicle
 * Document when wheels cannot be separated automatically (fused single mesh or irregular chassis).
 * Estimation does NOT imply `articulated: true`.
 */
export function estimateVehicleWheelFitFromDoc(
  doc: Document,
  glbSha256: string,
  reason = "lower-quadrant-geometry-estimate",
): ActorWheelFit {
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  if (!scene) {
    return {
      coordinateSpace: "actor-local",
      glbSha256,
      articulated: false,
      source: "lower-quadrant-estimate",
      confidence: 0,
      wheels: [],
      reason: "empty-scene",
    };
  }
  const { refs, vehicleBox } = collectScenePrimitives(scene);
  const [W, H, L] = boxSize(vehicleBox);
  const [vcx, , vcz] = boxCenter(vehicleBox);
  if (!Number.isFinite(W) || Math.min(W, H, L) <= 1e-4) {
    return {
      coordinateSpace: "actor-local",
      glbSha256,
      articulated: false,
      source: "lower-quadrant-estimate",
      confidence: 0,
      wheels: [],
      reason: "degenerate-bounds",
    };
  }

  const slots: ReadonlyArray<{ slot: "FL" | "FR" | "RL" | "RR"; front: boolean; side: "left" | "right" }> = [
    { slot: "FL", front: true, side: "left" },
    { slot: "FR", front: true, side: "right" },
    { slot: "RL", front: false, side: "left" },
    { slot: "RR", front: false, side: "right" },
  ];

  const defaultRadius = Math.min(H * 0.34, L * 0.12);
  const defaultWidth = Math.min(W * 0.2, defaultRadius * 0.9);
  const defaultHalfTrack = (W - defaultWidth) * 0.5;
  const defaultFrontZ = vcz - L * 0.31;
  const defaultRearZ = vcz + L * 0.31;

  const wheels: ActorWheelFitEntry[] = [];
  let sumConf = 0;

  for (const { slot, front, side } of slots) {
    const qBox = emptyBox();
    let count = 0;
    const xSign = side === "left" ? -1 : 1;
    const zSign = front ? -1 : 1;
    for (const ref of refs) {
      const pos = ref.worldPositions;
      for (let i = 0; i < pos.length; i += 3) {
        const x = pos[i]!;
        const y = pos[i + 1]!;
        const z = pos[i + 2]!;
        if (y > vehicleBox.min[1] + H * 0.52) continue;
        if ((x - vcx) * xSign < W * 0.2) continue;
        if ((z - vcz) * zSign < L * 0.14) continue;
        expandBox(qBox, x, y, z);
        count += 1;
      }
    }

    let center: Vec3;
    let radius: number;
    let width: number;
    let conf: number;

    if (count >= 12 && Number.isFinite(qBox.min[0])) {
      const [qx, qy, qz] = boxSize(qBox);
      radius = Math.min(H * 0.44, L * 0.2, Math.max(defaultRadius * 0.5, Math.min(qy, qz) * 0.5));
      width = Math.min(W * 0.28, Math.max(defaultWidth * 0.5, qx * 0.65, radius * 0.55));
      const outerX = side === "left" ? qBox.min[0] + width * 0.5 : qBox.max[0] - width * 0.5;
      const cz = (qBox.min[2] + qBox.max[2]) * 0.5;
      const cy = vehicleBox.min[1] + radius;
      center = [outerX, cy, cz];
      conf = 0.56;
    } else {
      radius = defaultRadius;
      width = defaultWidth;
      center = [
        vcx + xSign * defaultHalfTrack,
        vehicleBox.min[1] + radius,
        front ? defaultFrontZ : defaultRearZ,
      ];
      conf = 0.35;
    }

    sumConf += conf;
    wheels.push({
      slot,
      front,
      side,
      center: roundVec3(center),
      radius,
      width,
      axis: [1, 0, 0],
      aabb: {
        min: roundVec3([center[0] - width * 0.5, center[1] - radius, center[2] - radius]),
        max: roundVec3([center[0] + width * 0.5, center[1] + radius, center[2] + radius]),
      },
      confidence: round4(conf),
      source: "lower-quadrant-estimate",
    });
  }

  return {
    coordinateSpace: "actor-local",
    glbSha256,
    articulated: false,
    source: "lower-quadrant-estimate",
    confidence: round4(sumConf / wheels.length),
    wheels,
    reason,
  };
}

export function estimateVehicleWheelFitFromBounds(
  bounds: { readonly min: readonly [number, number, number]; readonly max: readonly [number, number, number] } | null | undefined,
  glbSha256: string,
  reason: string,
): ActorWheelFit {
  if (!bounds) {
    return {
      coordinateSpace: "actor-local",
      glbSha256,
      articulated: false,
      source: "lower-quadrant-estimate",
      confidence: 0,
      wheels: [],
      reason,
    };
  }
  const W = bounds.max[0] - bounds.min[0];
  const H = bounds.max[1] - bounds.min[1];
  const L = bounds.max[2] - bounds.min[2];
  if (!Number.isFinite(W) || Math.min(W, H, L) <= 1e-4) {
    return {
      coordinateSpace: "actor-local",
      glbSha256,
      articulated: false,
      source: "lower-quadrant-estimate",
      confidence: 0,
      wheels: [],
      reason,
    };
  }
  const vcx = (bounds.min[0] + bounds.max[0]) * 0.5;
  const vcz = (bounds.min[2] + bounds.max[2]) * 0.5;
  const defaultRadius = Math.min(H * 0.34, L * 0.12);
  const defaultWidth = Math.min(W * 0.2, defaultRadius * 0.9);
  const defaultHalfTrack = (W - defaultWidth) * 0.5;
  const defaultFrontZ = vcz - L * 0.31;
  const defaultRearZ = vcz + L * 0.31;
  const slots: ReadonlyArray<{ slot: "FL" | "FR" | "RL" | "RR"; front: boolean; side: "left" | "right" }> = [
    { slot: "FL", front: true, side: "left" },
    { slot: "FR", front: true, side: "right" },
    { slot: "RL", front: false, side: "left" },
    { slot: "RR", front: false, side: "right" },
  ];
  const wheels: ActorWheelFitEntry[] = slots.map(({ slot, front, side }) => {
    const xSign = side === "left" ? -1 : 1;
    const center: Vec3 = [
      vcx + xSign * defaultHalfTrack,
      bounds.min[1] + defaultRadius,
      front ? defaultFrontZ : defaultRearZ,
    ];
    return {
      slot,
      front,
      side,
      center: roundVec3(center),
      radius: defaultRadius,
      width: defaultWidth,
      axis: [1, 0, 0],
      aabb: {
        min: roundVec3([center[0] - defaultWidth * 0.5, center[1] - defaultRadius, center[2] - defaultRadius]),
        max: roundVec3([center[0] + defaultWidth * 0.5, center[1] + defaultRadius, center[2] + defaultRadius]),
      },
      confidence: 0.35,
      source: "lower-quadrant-estimate",
    };
  });
  return {
    coordinateSpace: "actor-local",
    glbSha256,
    articulated: false,
    source: "lower-quadrant-estimate",
    confidence: 0.35,
    wheels,
    reason,
  };
}

export function buildWheelFitFromDetectedNodes(params: {
  glbSha256: string;
  source: "separated-wheel-nodes" | "glb-wheel-nodes";
  vehicleCenter: readonly [number, number, number];
  wheels: ReadonlyArray<{
    readonly name: string;
    readonly nodeIndex: number;
    readonly min: readonly [number, number, number];
    readonly max: readonly [number, number, number];
    readonly confidence?: number;
  }>;
}): ActorWheelFit {
  const { glbSha256, source, vehicleCenter, wheels } = params;
  const entries: ActorWheelFitEntry[] = [];
  const wheelSlots: Partial<Record<"FL" | "FR" | "RL" | "RR", string>> = {};
  const count = wheels.length;

  const sorted = [...wheels].sort((a, b) => {
    const az = (a.min[2] + a.max[2]) * 0.5;
    const bz = (b.min[2] + b.max[2]) * 0.5;
    const ax = (a.min[0] + a.max[0]) * 0.5;
    const bx = (b.min[0] + b.max[0]) * 0.5;
    return az - bz || ax - bx;
  });

  for (let i = 0; i < sorted.length; i++) {
    const w = sorted[i]!;
    const cx = (w.min[0] + w.max[0]) * 0.5;
    const cy = (w.min[1] + w.max[1]) * 0.5;
    const cz = (w.min[2] + w.max[2]) * 0.5;
    const sx = w.max[0] - w.min[0];
    const sy = w.max[1] - w.min[1];
    const sz = w.max[2] - w.min[2];
    const radius = Math.max(Number.EPSILON, 0.25 * (sy + sz));
    const width = Math.max(Number.EPSILON, sx);
    const front = cz < vehicleCenter[2];
    const side: "left" | "right" | "center" =
      count === 2 && Math.abs(cx - vehicleCenter[0]) <= Math.max(sx, 0.15)
        ? "center"
        : cx < vehicleCenter[0]
          ? "left"
          : "right";

    let slot: VehicleWheelSlotId;
    if (count === 4) {
      const s4: "FL" | "FR" | "RL" | "RR" = front ? (side === "left" ? "FL" : "FR") : side === "left" ? "RL" : "RR";
      slot = s4;
      wheelSlots[s4] = w.name;
    } else if (count === 2) {
      slot = front ? "F" : "R";
    } else if (count === 6) {
      const axleIdx = Math.floor(i / 2);
      slot = axleIdx === 0 ? (side === "left" ? "FL" : "FR") : axleIdx === 1 ? (side === "left" ? "ML" : "MR") : side === "left" ? "RL" : "RR";
    } else {
      const axleIdx = Math.floor(i / 2);
      slot =
        axleIdx === 0
          ? side === "left" ? "FL" : "FR"
          : axleIdx === 1
            ? side === "left" ? "M1L" : "M1R"
            : axleIdx === 2
              ? side === "left" ? "M2L" : "M2R"
              : side === "left" ? "RL" : "RR";
    }

    entries.push({
      slot,
      front,
      side,
      center: roundVec3([cx, cy, cz]),
      radius,
      width,
      axis: [1, 0, 0],
      aabb: { min: roundVec3(w.min), max: roundVec3(w.max) },
      confidence: round4(w.confidence ?? 0.98),
      source,
      nodeName: w.name,
      nodeIndex: w.nodeIndex,
    });
  }

  const avgConf = entries.length > 0 ? entries.reduce((acc, e) => acc + e.confidence, 0) / entries.length : 0;
  return {
    coordinateSpace: "actor-local",
    glbSha256,
    articulated: entries.length >= 2 && entries.length <= 8 && entries.length % 2 === 0,
    source,
    confidence: round4(avgConf),
    wheels: entries,
    ...(Object.keys(wheelSlots).length === 4 ? { wheelSlots } : {}),
  };
}

const SUPPORTED_PRIMITIVE_EXTENSIONS = new Set<string>([
  DRACO_EXTENSION,
  "KHR_materials_variants",
  "KHR_mesh_quantization",
]);

const SUPPORTED_DOCUMENT_EXTENSIONS = new Set<string>(
  ALL_EXTENSIONS.map((ext) => ext.EXTENSION_NAME),
);

export interface GlbPrimitiveExtensionAudit {
  readonly unsupportedPrimitiveExtension: string | null;
  readonly unsupportedRequiredExtension: string | null;
  readonly unsupportedExtension: string | null;
  readonly reason: string | null;
}

/**
 * Lightweight raw GLB JSON guard that detects unknown primitive-level extensions (optional or required)
 * and unsupported document-level `extensionsRequired` BEFORE `NodeIO` decoding or WASM optimization.
 */
export function inspectGlbPrimitiveExtensions(bytes: Uint8Array): GlbPrimitiveExtensionAudit {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let rawDoc: Record<string, unknown>;
  try {
    rawDoc = readGlbDocument(buf).doc;
  } catch {
    return {
      unsupportedPrimitiveExtension: null,
      unsupportedRequiredExtension: null,
      unsupportedExtension: null,
      reason: null,
    };
  }
  let unsupportedPrimitiveExtension: string | null = null;
  const meshes = Array.isArray(rawDoc.meshes) ? rawDoc.meshes : [];
  outer: for (const mesh of meshes) {
    const prims = Array.isArray((mesh as { primitives?: unknown[] } | null)?.primitives)
      ? (mesh as { primitives: unknown[] }).primitives
      : [];
    for (const prim of prims) {
      const exts = (prim as { extensions?: Record<string, unknown> } | null)?.extensions;
      if (exts && typeof exts === "object" && !Array.isArray(exts)) {
        for (const key of Object.keys(exts)) {
          if (!SUPPORTED_PRIMITIVE_EXTENSIONS.has(key)) {
            unsupportedPrimitiveExtension = key;
            break outer;
          }
        }
      }
    }
  }
  let unsupportedRequiredExtension: string | null = null;
  const required = Array.isArray(rawDoc.extensionsRequired) ? rawDoc.extensionsRequired : [];
  for (const ext of required) {
    if (typeof ext === "string" && !SUPPORTED_DOCUMENT_EXTENSIONS.has(ext)) {
      unsupportedRequiredExtension = ext;
      break;
    }
  }
  const unsupportedExtension = unsupportedPrimitiveExtension ?? unsupportedRequiredExtension;
  const reason = unsupportedPrimitiveExtension
    ? `unsupported-primitive-extension:${unsupportedPrimitiveExtension}`
    : unsupportedRequiredExtension
      ? `unsupported-required-extension:${unsupportedRequiredExtension}`
      : null;
  return {
    unsupportedPrimitiveExtension,
    unsupportedRequiredExtension,
    unsupportedExtension,
    reason,
  };
}

function findUnsupportedPrimitiveExtension(
  rawDoc: Record<string, unknown>,
  refs: readonly SourcePrimitiveRef[],
): string | null {
  const meshes = Array.isArray(rawDoc.meshes) ? rawDoc.meshes : [];
  for (const mesh of meshes) {
    const prims = Array.isArray((mesh as { primitives?: unknown[] } | null)?.primitives)
      ? (mesh as { primitives: unknown[] }).primitives
      : [];
    for (const prim of prims) {
      const exts = (prim as { extensions?: Record<string, unknown> } | null)?.extensions;
      if (exts && typeof exts === "object" && !Array.isArray(exts)) {
        for (const key of Object.keys(exts)) {
          if (!SUPPORTED_PRIMITIVE_EXTENSIONS.has(key)) return key;
        }
      }
    }
  }
  for (const ref of refs) {
    for (const extProp of ref.primitive.listExtensions()) {
      if (!SUPPORTED_PRIMITIVE_EXTENSIONS.has(extProp.extensionName)) {
        return extProp.extensionName;
      }
    }
  }
  return null;
}

type PrimitiveVariantPairs = ReadonlyArray<readonly [string, Material | null]>;

function extractPrimitiveVariantPairs(prim: Primitive): PrimitiveVariantPairs {
  const srcVariants = prim.getExtension<MappingList>("KHR_materials_variants");
  if (!srcVariants) return [];
  const pairs: Array<readonly [string, Material | null]> = [];
  for (const mapping of srcVariants.listMappings()) {
    const mat = mapping.getMaterial();
    for (const variant of mapping.listVariants()) {
      pairs.push([variant.getName(), mat]);
    }
  }
  return pairs;
}

function captureDocumentPrimitiveVariants(doc: Document): Map<Primitive, PrimitiveVariantPairs> {
  const map = new Map<Primitive, PrimitiveVariantPairs>();
  for (const mesh of doc.getRoot().listMeshes()) {
    for (const prim of mesh.listPrimitives()) {
      map.set(prim, extractPrimitiveVariantPairs(prim));
    }
  }
  return map;
}

function buildExpectedMeshVariantSignatures(
  doc: Document,
  expectedByPrim: ReadonlyMap<Primitive, PrimitiveVariantPairs>,
): string[][] {
  const mats = doc.getRoot().listMaterials();
  const matToIdx = new Map<Material, number>();
  for (let i = 0; i < mats.length; i++) matToIdx.set(mats[i]!, i);
  const out: string[][] = [];
  for (const mesh of doc.getRoot().listMeshes()) {
    const primSigs: string[] = [];
    for (const prim of mesh.listPrimitives()) {
      const pairs = expectedByPrim.get(prim) ?? extractPrimitiveVariantPairs(prim);
      if (pairs.length === 0) {
        primSigs.push("");
        continue;
      }
      const sigs = pairs.map(([variantName, mat]) => {
        const idx = mat ? (matToIdx.get(mat) ?? -1) : -1;
        const name = mat?.getName().trim() ?? "";
        const label = idx >= 0 ? (name ? `${idx}:${name}` : `${idx}`) : "none";
        return `${variantName}=>${label}`;
      });
      sigs.sort();
      primSigs.push(sigs.join("|"));
    }
    out.push(primSigs);
  }
  return out;
}

function cloneSupportedPrimitiveExtensions(doc: Document, srcPrim: Primitive, nextPrim: Primitive): void {
  const srcVariants = srcPrim.getExtension<MappingList>("KHR_materials_variants");
  if (srcVariants) {
    const variantsExt = doc.createExtension(KHRMaterialsVariants);
    const nextList = variantsExt.createMappingList();
    for (const srcMapping of srcVariants.listMappings()) {
      const nextMapping = variantsExt.createMapping();
      const mat = srcMapping.getMaterial();
      if (mat) nextMapping.setMaterial(mat);
      for (const variant of srcMapping.listVariants()) {
        nextMapping.addVariant(variant);
      }
      nextList.addMapping(nextMapping);
    }
    nextPrim.setExtension("KHR_materials_variants", nextList);
  }
}

function collectRawVariantMappingSignatures(rawDoc: Record<string, unknown>): {
  variantNames: string[];
  meshPrimitiveSignatures: string[][];
} {
  const extRoot = (rawDoc.extensions as { KHR_materials_variants?: { variants?: Array<{ name?: string }> } } | undefined)
    ?.KHR_materials_variants;
  const variantNames = Array.isArray(extRoot?.variants)
    ? extRoot.variants.map((v, i) => (typeof v?.name === "string" ? v.name : `variant_${i}`))
    : [];
  const materials = Array.isArray(rawDoc.materials) ? rawDoc.materials : [];
  const matLabel = (idx: unknown): string => {
    if (typeof idx !== "number" || !Number.isSafeInteger(idx) || idx < 0 || idx >= materials.length) return "none";
    const name = (materials[idx] as { name?: string } | undefined)?.name;
    return typeof name === "string" && name.trim() ? `${idx}:${name.trim()}` : `${idx}`;
  };
  const meshes = Array.isArray(rawDoc.meshes) ? rawDoc.meshes : [];
  const meshPrimitiveSignatures: string[][] = [];
  for (const mesh of meshes) {
    const prims = Array.isArray((mesh as { primitives?: unknown[] } | null)?.primitives)
      ? (mesh as { primitives: unknown[] }).primitives
      : [];
    const primSigs: string[] = [];
    for (const prim of prims) {
      const mv = (prim as {
        extensions?: { KHR_materials_variants?: { mappings?: Array<{ material?: number; variants?: number[] }> } };
      } | null)?.extensions?.KHR_materials_variants;
      if (!mv || !Array.isArray(mv.mappings) || mv.mappings.length === 0) {
        primSigs.push("");
        continue;
      }
      const pairs: string[] = [];
      for (const m of mv.mappings) {
        const ml = matLabel(m.material);
        const vs = Array.isArray(m.variants) ? m.variants : [];
        for (const vi of vs) {
          pairs.push(`${variantNames[vi] ?? `variant_${vi}`}=>${ml}`);
        }
      }
      pairs.sort();
      primSigs.push(pairs.join("|"));
    }
    meshPrimitiveSignatures.push(primSigs);
  }
  return { variantNames, meshPrimitiveSignatures };
}

function verifyPrimitiveVariantsPreserved(
  inputRawDoc: Record<string, unknown>,
  outRawDoc: Record<string, unknown>,
  expectedMeshPrimSigs: readonly (readonly string[])[],
): boolean {
  const inInfo = collectRawVariantMappingSignatures(inputRawDoc);
  const outInfo = collectRawVariantMappingSignatures(outRawDoc);
  const hasAnyInVariant = inInfo.meshPrimitiveSignatures.some((m) => m.some((s) => s.length > 0));
  if (hasAnyInVariant) {
    for (const vName of inInfo.variantNames) {
      if (!outInfo.variantNames.includes(vName)) return false;
    }
  }
  if (outInfo.meshPrimitiveSignatures.length !== expectedMeshPrimSigs.length) return false;
  for (let m = 0; m < expectedMeshPrimSigs.length; m++) {
    const expMesh = expectedMeshPrimSigs[m]!;
    const outMesh = outInfo.meshPrimitiveSignatures[m]!;
    if (outMesh.length !== expMesh.length) return false;
    for (let p = 0; p < expMesh.length; p++) {
      if (outMesh[p] !== expMesh[p]) return false;
    }
  }
  return true;
}

interface WheelRadialDeformSpec {
  readonly centerY: number;
  readonly centerZ: number;
  readonly ay: number;
  readonly az: number;
  readonly r0: number;
  readonly r1: number;
}

function evaluateWheelRadialDeform(
  wy: number,
  wz: number,
  spec: WheelRadialDeformSpec,
): {
  wyOut: number;
  wzOut: number;
  jyy: number;
  jyz: number;
  jzy: number;
  jzz: number;
  disp: number;
} {
  const v = wy - spec.centerY;
  const w = wz - spec.centerZ;
  const r = Math.hypot(v, w);
  if (r <= spec.r0) {
    return { wyOut: wy, wzOut: wz, jyy: 1, jyz: 0, jzy: 0, jzz: 1, disp: 0 };
  }
  if (r >= spec.r1) {
    const wyOut = spec.centerY + (1 + spec.ay) * v;
    const wzOut = spec.centerZ + (1 + spec.az) * w;
    return {
      wyOut,
      wzOut,
      jyy: 1 + spec.ay,
      jyz: 0,
      jzy: 0,
      jzz: 1 + spec.az,
      disp: Math.hypot(wyOut - wy, wzOut - wz),
    };
  }
  const span = Math.max(1e-8, spec.r1 - spec.r0);
  const t = (r - spec.r0) / span;
  const s = t * t * (3 - 2 * t);
  const dsdr = (6 * t * (1 - t)) / span;
  const g = dsdr / r;
  const wyOut = spec.centerY + (1 + spec.ay * s) * v;
  const wzOut = spec.centerZ + (1 + spec.az * s) * w;
  return {
    wyOut,
    wzOut,
    jyy: 1 + spec.ay * s + spec.ay * g * v * v,
    jyz: spec.ay * g * v * w,
    jzy: spec.az * g * w * v,
    jzz: 1 + spec.az * s + spec.az * g * w * w,
    disp: Math.hypot(wyOut - wy, wzOut - wz),
  };
}

function buildCompactPrimitiveFromTriangles(params: {
  doc: Document;
  sourceRef: SourcePrimitiveRef;
  triIndices: readonly number[];
  transformToWheelPivot?: Vec3;
  radialDeform?: WheelRadialDeformSpec;
  expectedVariantsByPrim?: Map<Primitive, PrimitiveVariantPairs>;
  recordTargetWorldPositions?: number[];
  onVertexShift?: (shift: number) => void;
}): Primitive {
  const {
    doc,
    sourceRef,
    triIndices,
    transformToWheelPivot,
    radialDeform,
    expectedVariantsByPrim,
    recordTargetWorldPositions,
    onVertexShift,
  } = params;
  const srcPrim = sourceRef.primitive;
  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();

  // Remap referenced vertex indices densely in deterministic order.
  const oldToNew = new Map<number, number>();
  const orderedOldVertices: number[] = [];
  const newIndices = new Uint32Array(triIndices.length * 3);
  const reverseWinding = transformToWheelPivot !== undefined && sourceRef.mirrored;
  const corners = reverseWinding ? [0, 2, 1] : [0, 1, 2];
  for (let i = 0; i < triIndices.length; i++) {
    const t = triIndices[i]!;
    for (let k = 0; k < 3; k++) {
      const oldV = sourceRef.indices[t * 3 + corners[k]!]!;
      let newV = oldToNew.get(oldV);
      if (newV === undefined) {
        newV = orderedOldVertices.length;
        oldToNew.set(oldV, newV);
        orderedOldVertices.push(oldV);
      }
      newIndices[i * 3 + k] = newV;
    }
  }

  const newVCount = orderedOldVertices.length;
  const nextPrim = doc.createPrimitive().setMode(4);
  if (sourceRef.material) nextPrim.setMaterial(sourceRef.material);
  cloneSupportedPrimitiveExtensions(doc, srcPrim, nextPrim);
  if (expectedVariantsByPrim) {
    expectedVariantsByPrim.set(
      nextPrim,
      expectedVariantsByPrim.get(srcPrim) ?? extractPrimitiveVariantPairs(srcPrim),
    );
  }

  const idxArray = newVCount <= 65_535 ? new Uint16Array(newIndices) : newIndices;
  const idxAccessor = doc.createAccessor().setType("SCALAR").setArray(idxArray).setBuffer(buffer);
  nextPrim.setIndices(idxAccessor);

  // Precompute per-vertex radial deformation Jacobians if radialDeform is active.
  let jyyArr: Float64Array | undefined;
  let jyzArr: Float64Array | undefined;
  let jzyArr: Float64Array | undefined;
  let jzzArr: Float64Array | undefined;
  let deformedWorld: Float64Array | undefined;
  if (transformToWheelPivot && radialDeform) {
    jyyArr = new Float64Array(newVCount);
    jyzArr = new Float64Array(newVCount);
    jzyArr = new Float64Array(newVCount);
    jzzArr = new Float64Array(newVCount);
    deformedWorld = new Float64Array(newVCount * 3);
    const wp = sourceRef.worldPositions;
    for (let i = 0; i < newVCount; i++) {
      const oldV = orderedOldVertices[i]!;
      const wx = wp[oldV * 3]!;
      const wy = wp[oldV * 3 + 1]!;
      const wz = wp[oldV * 3 + 2]!;
      const d = evaluateWheelRadialDeform(wy, wz, radialDeform);
      deformedWorld[i * 3] = wx;
      deformedWorld[i * 3 + 1] = d.wyOut;
      deformedWorld[i * 3 + 2] = d.wzOut;
      jyyArr[i] = d.jyy;
      jyzArr[i] = d.jyz;
      jzyArr[i] = d.jzy;
      jzzArr[i] = d.jzz;
      if (onVertexShift && d.disp > 0) onVertexShift(d.disp);
    }
  }

  if (recordTargetWorldPositions) {
    const wp = sourceRef.worldPositions;
    for (let i = 0; i < newVCount; i++) {
      if (deformedWorld) {
        recordTargetWorldPositions.push(deformedWorld[i * 3]!, deformedWorld[i * 3 + 1]!, deformedWorld[i * 3 + 2]!);
      } else {
        const oldV = orderedOldVertices[i]!;
        recordTargetWorldPositions.push(wp[oldV * 3]!, wp[oldV * 3 + 1]!, wp[oldV * 3 + 2]!);
      }
    }
  }

  // Ensure NORMAL is processed before TANGENT so TANGENT can be Gram-Schmidt re-orthogonalized
  // against the exact final transformed NORMAL.
  const semantics = [...srcPrim.listSemantics()].sort((a, b) => {
    const rank = (s: string) => (s === "POSITION" ? 0 : s === "NORMAL" ? 1 : s === "TANGENT" ? 2 : 3);
    return rank(a) - rank(b);
  });
  let transformedNormals: Float32Array | undefined;

  for (const semantic of semantics) {
    const srcAttr = srcPrim.getAttribute(semantic);
    if (!srcAttr) continue;
    const srcArr = srcAttr.getArray();
    if (!srcArr) continue;
    const elemSize = srcAttr.getElementSize();
    const Ctor = srcArr.constructor as new (len: number) => Float32Array | Uint16Array | Uint8Array | Uint32Array | Int16Array | Int8Array;

    if (transformToWheelPivot && semantic === "POSITION") {
      const out = new Float32Array(newVCount * 3);
      const [px, py, pz] = transformToWheelPivot;
      const wp = sourceRef.worldPositions;
      for (let i = 0; i < newVCount; i++) {
        if (deformedWorld) {
          out[i * 3] = deformedWorld[i * 3]! - px;
          out[i * 3 + 1] = deformedWorld[i * 3 + 1]! - py;
          out[i * 3 + 2] = deformedWorld[i * 3 + 2]! - pz;
        } else {
          const oldV = orderedOldVertices[i]!;
          out[i * 3] = wp[oldV * 3]! - px;
          out[i * 3 + 1] = wp[oldV * 3 + 1]! - py;
          out[i * 3 + 2] = wp[oldV * 3 + 2]! - pz;
        }
      }
      const acc = doc.createAccessor().setType("VEC3").setArray(out).setBuffer(buffer);
      nextPrim.setAttribute("POSITION", acc);
      continue;
    }

    if (transformToWheelPivot && semantic === "NORMAL") {
      const out = new Float32Array(newVCount * 3);
      const tmp: Vec3 = [0, 0, 0];
      for (let i = 0; i < newVCount; i++) {
        srcAttr.getElement(orderedOldVertices[i]!, tmp);
        let [nx, ny, nz] = transformVec3Dir(sourceRef.normalMatrix, tmp[0], tmp[1], tmp[2]);
        if (jyyArr && jyzArr && jzyArr && jzzArr) {
          const jyy = jyyArr[i]!;
          const jyz = jyzArr[i]!;
          const jzy = jzyArr[i]!;
          const jzz = jzzArr[i]!;
          const det = jyy * jzz - jyz * jzy;
          if (Math.abs(det) > 1e-8) {
            const invDet = 1 / det;
            const ny2 = (jzz * ny - jzy * nz) * invDet;
            const nz2 = (-jyz * ny + jyy * nz) * invDet;
            const len = Math.hypot(nx, ny2, nz2) || 1;
            nx = nx / len;
            ny = ny2 / len;
            nz = nz2 / len;
          }
        }
        out[i * 3] = nx;
        out[i * 3 + 1] = ny;
        out[i * 3 + 2] = nz;
      }
      transformedNormals = out;
      const acc = doc.createAccessor().setType("VEC3").setArray(out).setBuffer(buffer);
      nextPrim.setAttribute("NORMAL", acc);
      continue;
    }

    if (transformToWheelPivot && semantic === "TANGENT") {
      const out = new Float32Array(newVCount * 4);
      const tmp = [0, 0, 0, 1];
      for (let i = 0; i < newVCount; i++) {
        srcAttr.getElement(orderedOldVertices[i]!, tmp);
        let [tx, ty, tz] = transformVec3Dir(sourceRef.tangentMatrix, tmp[0]!, tmp[1]!, tmp[2]!);
        if (jyyArr && jyzArr && jzyArr && jzzArr) {
          const jyy = jyyArr[i]!;
          const jyz = jyzArr[i]!;
          const jzy = jzyArr[i]!;
          const jzz = jzzArr[i]!;
          const ty2 = jyy * ty + jyz * tz;
          const tz2 = jzy * ty + jzz * tz;
          ty = ty2;
          tz = tz2;
        }
        if (transformedNormals) {
          const nx = transformedNormals[i * 3]!;
          const ny = transformedNormals[i * 3 + 1]!;
          const nz = transformedNormals[i * 3 + 2]!;
          const dot = tx * nx + ty * ny + tz * nz;
          tx -= dot * nx;
          ty -= dot * ny;
          tz -= dot * nz;
        }
        const tLen = Math.hypot(tx, ty, tz);
        if (tLen > 1e-8) {
          tx /= tLen;
          ty /= tLen;
          tz /= tLen;
        } else if (transformedNormals) {
          // Deterministic orthogonal fallback if input tangent was degenerate/collinear with normal.
          const nx = transformedNormals[i * 3]!;
          const ny = transformedNormals[i * 3 + 1]!;
          const nz = transformedNormals[i * 3 + 2]!;
          const ax = Math.abs(nx) < 0.9 ? 1 : 0;
          const ay = Math.abs(nx) < 0.9 ? 0 : 1;
          const cx = ay * nz;
          const cy = -ax * nz;
          const cz = ax * ny - ay * nx;
          const cLen = Math.hypot(cx, cy, cz) || 1;
          tx = cx / cLen;
          ty = cy / cLen;
          tz = cz / cLen;
        } else {
          tx = 1;
          ty = 0;
          tz = 0;
        }
        out[i * 4] = tx;
        out[i * 4 + 1] = ty;
        out[i * 4 + 2] = tz;
        out[i * 4 + 3] = (tmp[3]! >= 0 ? 1 : -1) * (reverseWinding ? -1 : 1);
      }
      const acc = doc.createAccessor().setType("VEC4").setArray(out).setBuffer(buffer);
      nextPrim.setAttribute("TANGENT", acc);
      continue;
    }

    // Copy every other attribute verbatim (TEXCOORD_*, COLOR_*, custom attributes, or body local POSITION/NORMAL/TANGENT).
    const out = new Ctor(newVCount * elemSize);
    for (let i = 0; i < newVCount; i++) {
      const oldOff = orderedOldVertices[i]! * elemSize;
      const newOff = i * elemSize;
      for (let c = 0; c < elemSize; c++) {
        out[newOff + c] = srcArr[oldOff + c]!;
      }
    }
    const acc: Accessor = doc
      .createAccessor()
      .setType(srcAttr.getType())
      .setNormalized(srcAttr.getNormalized())
      .setArray(out)
      .setBuffer(buffer);
    nextPrim.setAttribute(semantic, acc);
  }

  return nextPrim;
}

function texturesIdentical(a: readonly GlbTextureAuditEntry[], b: readonly GlbTextureAuditEntry[]): boolean {
  if (a.length !== b.length) return false;
  const sig = (list: readonly GlbTextureAuditEntry[]) =>
    list.map((t) => `${t.width}x${t.height}:${t.mimeType}:${t.sha256}`).sort();
  const sa = sig(a);
  const sb = sig(b);
  return sa.every((v, i) => v === sb[i]);
}

const CYLINDRICAL_FALLBACK_TRIGGER_REASONS = new Set<string>([
  "welded-single-component",
  "no-discrete-wheel-components",
  "insufficient-circular-wheel-components",
  "missing-four-quadrant-wheels",
]);

/**
 * Zero-Blender four-wheel auto-separator for vehicle GLBs.
 *
 * - Decodes existing Draco/Meshopt GLBs via in-repo `@gltf-transform/core`.
 * - First attempts non-destructive discrete connected-component clustering (`connected-components`).
 * - When wheels are welded to axles/suspension (`welded-single-component`, `no-discrete-wheel-components`,
 *   `insufficient-circular-wheel-components`, `missing-four-quadrant-wheels`), automatically falls back
 *   to strict fail-closed cylindrical radial open-wheel separation (`cylindrical-open-wheels`).
 * - Splits matched wheel primitives into independent `Wheel_FL`, `Wheel_FR`, `Wheel_RL`, `Wheel_RR`
 *   nodes centered at their local rotation pivots while preserving UV, normal, tangent, vertex color,
 *   material references, world pose, triangle count, embedded texture hashes, and Draco compression.
 * - Fails closed without destructive cutting whenever geometry, symmetry, circularity, eccentricity,
 *   non-empty chassis, or runtime intake checks fail, returning untouched GLB bytes plus an honest
 *   non-articulated `wheelFit` estimate.
 */
export async function separateVehicleWheelsZeroBlender(
  inputBytes: Uint8Array,
  options: SeparateVehicleWheelsOptions = {},
): Promise<SeparateVehicleWheelsResult> {
  options.signal?.throwIfAborted();
  const inputBuf = Buffer.isBuffer(inputBytes)
    ? inputBytes
    : Buffer.from(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
  const inputSha256 = sha256Hex(inputBuf);
  const inputDracoCoverage = inspectGlbDracoCoverage(inputBuf);
  const inputHasDraco = inputDracoCoverage.compressedPrimitives > 0;
  const wantDraco = options.draco ?? inputHasDraco;
  const inputTextures = inspectGlbTextureAudit(inputBuf);

  const rawExtAudit = inspectGlbPrimitiveExtensions(inputBuf);
  if (rawExtAudit.unsupportedExtension && rawExtAudit.reason) {
    const rawReport = await inspectGlbBufferAsync(inputBuf, options.signal ? { signal: options.signal } : {});
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromBounds(rawReport.bounds, inputSha256, rawExtAudit.reason),
      inputTriangles: rawReport.triangleCount,
      outputTriangles: rawReport.triangleCount,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: rawExtAudit.reason,
    };
  }

  const { io, dracoEncoder } = await createConfiguredNodeIO(wantDraco);
  options.signal?.throwIfAborted();
  const doc = await readOptimizationDocument(io, inputBuf);
  validateOptimizationGeometry(doc);

  const inputTriangles = countDocumentTriangles(doc);
  const hasDeformation =
    doc.getRoot().listSkins().length > 0 ||
    doc.getRoot().listAnimations().length > 0 ||
    doc.getRoot().listMeshes().some((m) =>
      m.listPrimitives().some((p) =>
        p.listTargets().length > 0 || p.listSemantics().some((s) => /^(?:JOINTS|WEIGHTS)_\d+$/.test(s)),
      ),
    );
  if (hasDeformation) {
    return {
      status: "skipped-deforming",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "deforming-or-animated-vehicle"),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: "deforming-or-animated-vehicle",
    };
  }

  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  if (!scene || doc.getRoot().listScenes().length > 1) {
    const reason = scene ? "multiple-scenes" : "empty-scene";
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, reason),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason,
    };
  }

  // Use the same visible-node and axle checks as actor intake. Names alone provide hints.
  if (doc.getRoot().listNodes().filter(node => node.getMesh()).length > 2) {
    const inputInspection = await inspectGlbBufferAsync(inputBuf, options.signal ? { signal: options.signal } : {});
    const parsed = readGlbDocument(inputBuf);
    const existing = findGlbWheelNodes(parsed.doc, parsed.binary, inputInspection, true);
    if (existing.length > 0 && inputInspection.bounds) {
      const vehicleCenter = boxCenter(inputInspection.bounds);
      const wheels = existing.map(({ name, index, box }) => ({ name, nodeIndex: index, ...box }));
      return {
        status: "already-articulated",
        separated: false,
        bytes: inputBuf,
        wheelNodes: wheels.map(wheel => wheel.name),
        wheelNodeIndices: wheels.map(wheel => wheel.nodeIndex),
        wheelFit: buildWheelFitFromDetectedNodes({
          glbSha256: inputSha256, source: "glb-wheel-nodes", vehicleCenter, wheels,
        }),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: 0,
        dracoCoverage: inputDracoCoverage,
        reason: "existing-independent-wheel-nodes",
      };
    }
  }

  const inputRawDoc = readGlbDocument(inputBuf).doc;
  const { refs, vehicleBox } = collectScenePrimitives(scene);
  const unsupportedPrimExt = findUnsupportedPrimitiveExtension(inputRawDoc, refs);
  if (unsupportedPrimExt) {
    const extReason = `unsupported-primitive-extension:${unsupportedPrimExt}`;
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, extReason),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: extReason,
    };
  }
  const [W, H, L] = boxSize(vehicleBox);
  if (!Number.isFinite(W) || Math.min(W, H, L) <= 1e-4) {
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "degenerate-bounds"),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: "degenerate-bounds",
    };
  }

  const weldEps = options.weldTolerance ?? Math.max(1e-5, Math.min(W, H, L) * 1e-4);
  const components = buildConnectedComponents(refs, weldEps);
  const { clusters, reason } = findFourDiscreteWheelClusters(components, vehicleBox);
  if (!clusters) {
    let fallbackReason: string | undefined;
    let fallbackMetrics: SeparateVehicleWheelsResult["wheelMetrics"];
    if (reason && CYLINDRICAL_FALLBACK_TRIGGER_REASONS.has(reason)) {
      const cylindrical = await separateFusedOpenWheelsCylindrical(inputBuf, {
        wheelNodePrefix: "Wheel_",
        draco: wantDraco,
        circularizeTireAspect: true,
        ...(options.requireDraco !== undefined ? { requireDraco: options.requireDraco } : {}),
        ...(options.bridgeDisconnectedAxles !== undefined
          ? { bridgeDisconnectedAxles: options.bridgeDisconnectedAxles }
          : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options._dracoEncoderOverride !== undefined
          ? { _dracoEncoderOverride: options._dracoEncoderOverride }
          : {}),
      });
      if (cylindrical.wheelMetrics) fallbackMetrics = cylindrical.wheelMetrics;
      if (cylindrical.separated) {
        const cylReport = await inspectGlbBufferAsync(
          cylindrical.bytes,
          options.signal ? { signal: options.signal } : {},
        );
        const cylParsed = readGlbDocument(cylindrical.bytes);
        const detected = findGlbWheelNodes(cylParsed.doc, cylParsed.binary, cylReport, true);
        const expectedIndices = new Set(cylindrical.wheelNodeIndices);
        const intakeDetectedAllFour =
          detected.length === 4 &&
          cylindrical.wheelNodeIndices.length === 4 &&
          detected.every((entry) => expectedIndices.has(entry.index));
        if (intakeDetectedAllFour) {
          return cylindrical;
        }
        fallbackReason = "cylindrical-intake-wheel-mismatch";
      } else if (cylindrical.reason) {
        fallbackReason = cylindrical.reason;
      }
    }

    const status: VehicleWheelSeparationStatus =
      reason === "welded-single-component" || reason === "no-discrete-wheel-components"
        ? "fused-unseparable"
        : "rejected-geometry";
    const combinedReason = reason && fallbackReason ? `${reason}:${fallbackReason}` : (reason ?? fallbackReason);
    return {
      status,
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, combinedReason ?? status),
      ...(fallbackMetrics ? { wheelMetrics: fallbackMetrics } : {}),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      ...(combinedReason ? { reason: combinedReason } : {}),
      ...(fallbackReason ? { fallbackReason } : {}),
    };
  }

  // Map component ID -> wheel slot ("FL" | "FR" | "RL" | "RR").
  const compToSlot = new Map<number, "FL" | "FR" | "RL" | "RR">();
  for (const slot of ["FL", "FR", "RL", "RR"] as const) {
    for (const cid of clusters[slot].componentIds) compToSlot.set(cid, slot);
  }

  // Partition triangles per primitive into body vs each wheel slot.
  const perRefBodyTris = new Map<number, number[]>();
  const perSlotRefTris: Record<"FL" | "FR" | "RL" | "RR", Map<number, number[]>> = {
    FL: new Map(),
    FR: new Map(),
    RL: new Map(),
    RR: new Map(),
  };

  for (const comp of components) {
    const slot = compToSlot.get(comp.id);
    for (const { refId, triIndex } of comp.triangles) {
      if (slot) {
        const bucket = perSlotRefTris[slot];
        let arr = bucket.get(refId);
        if (!arr) {
          arr = [];
          bucket.set(refId, arr);
        }
        arr.push(triIndex);
      } else {
        let arr = perRefBodyTris.get(refId);
        if (!arr) {
          arr = [];
          perRefBodyTris.set(refId, arr);
        }
        arr.push(triIndex);
      }
    }
  }

  // Identify which source primitives were touched by any wheel slot.
  const touchedRefIds = new Set<number>();
  for (const slot of ["FL", "FR", "RL", "RR"] as const) {
    for (const refId of perSlotRefTris[slot].keys()) touchedRefIds.add(refId);
  }

  // Rebuild touched meshes with only remaining body triangles (preserving untouched meshes/nodes 100%).
  const expectedVariantsByPrim = captureDocumentPrimitiveVariants(doc);
  const refsByNode = new Map<GltfNode, SourcePrimitiveRef[]>();
  for (const ref of refs) {
    let arr = refsByNode.get(ref.node);
    if (!arr) {
      arr = [];
      refsByNode.set(ref.node, arr);
    }
    arr.push(ref);
  }

  for (const [node, nodeRefs] of refsByNode) {
    if (!nodeRefs.some((r) => touchedRefIds.has(r.refId))) continue;
    const origMesh = node.getMesh();
    if (!origMesh) continue;
    const newMesh = origMesh.clone();
    for (const ref of nodeRefs) {
      if (!touchedRefIds.has(ref.refId)) continue;
      newMesh.removePrimitive(ref.primitive);
      const bodyTris = perRefBodyTris.get(ref.refId);
      if (bodyTris?.length) {
        newMesh.addPrimitive(buildCompactPrimitiveFromTriangles({
          doc,
          sourceRef: ref,
          triIndices: bodyTris,
          expectedVariantsByPrim,
        }));
      }
    }
    if (newMesh.listPrimitives().length > 0) {
      node.setMesh(newMesh);
    } else {
      node.setMesh(null);
      if (node.listChildren().length === 0) node.dispose();
    }
  }

  // Create the 4 independent wheel nodes centered at their own local rotation pivots.
  const wheelNodeNames: string[] = [];
  const createdWheelNodes: Array<{ slot: "FL" | "FR" | "RL" | "RR"; node: GltfNode; cluster: WheelClusterCandidate }> = [];
  for (const slot of ["FL", "FR", "RL", "RR"] as const) {
    const cluster = clusters[slot];
    const nodeName = `Wheel_${slot}`;
    const wheelMesh = doc.createMesh(nodeName);
    const refMap = perSlotRefTris[slot];
    for (const [refId, tris] of refMap) {
      const sourceRef = refs[refId]!;
      const wheelPrim = buildCompactPrimitiveFromTriangles({
        doc,
        sourceRef,
        triIndices: tris,
        transformToWheelPivot: cluster.center,
        expectedVariantsByPrim,
      });
      wheelMesh.addPrimitive(wheelPrim);
    }
    const wheelNode = doc
      .createNode(nodeName)
      .setMesh(wheelMesh)
      .setTranslation([cluster.center[0], cluster.center[1], cluster.center[2]])
      .setRotation([0, 0, 0, 1])
      .setScale([1, 1, 1]);
    scene.addChild(wheelNode);
    wheelNodeNames.push(nodeName);
    createdWheelNodes.push({ slot, node: wheelNode, cluster });
  }

  // Clean up orphaned accessors/meshes while keeping all materials and solid textures intact.
  let bridgedWheelSlots: readonly ("FL" | "FR" | "RL" | "RR")[] = [];
  let addedBridgeTriangles = 0;
  if (options.bridgeDisconnectedAxles) {
    const wheelSpecs: WheelAxleSpec[] = createdWheelNodes.map(({ slot, cluster }) => ({
      slot,
      center: cluster.center,
      radius: cluster.radius,
      width: cluster.width,
    }));
    const bridgeResult = attachStationaryAxleBridgesToDocument(doc, { wheels: wheelSpecs });
    if (bridgeResult.attached) {
      bridgedWheelSlots = bridgeResult.bridgedSlots;
      addedBridgeTriangles = bridgeResult.addedTriangles;
    }
  }

  for (const name of [...MESHOPT_EXTENSIONS, DRACO_EXTENSION]) doc.disposeExtension(name);
  await doc.transform(
    prune({
      keepAttributes: true,
      keepSolidTextures: true,
      keepLeaves: true,
      propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER, PropertyType.MESH],
    }),
  );
  if (doc.getRoot().listBuffers().length > 1) await doc.transform(unpartition());
  const expectedMeshPrimSigs = buildExpectedMeshVariantSignatures(doc, expectedVariantsByPrim);

  const effectiveDracoEncoder =
    options._dracoEncoderOverride !== undefined ? options._dracoEncoderOverride : dracoEncoder;
  let outBytesUint8: Uint8Array | undefined;
  if (wantDraco && inputTriangles > 0) {
    if (typeof effectiveDracoEncoder === "object" && effectiveDracoEncoder) {
      const scope = scopeDracoEncoder(effectiveDracoEncoder);
      io.registerDependencies({ "draco3d.encoder": scope.binding });
      try {
        await doc.transform(draco({ quantizePosition: 16, quantizeNormal: 12, quantizeTexcoord: 16, quantizeGeneric: 16 }));
        options.signal?.throwIfAborted();
        outBytesUint8 = await io.writeBinary(doc);
      } finally {
        scope.release();
      }
    } else if (options.requireDraco || inputHasDraco) {
      throw new Error("Draco WASM encoder is unavailable; cannot recompress separated vehicle wheels");
    }
  }
  if (!outBytesUint8) {
    doc.disposeExtension(DRACO_EXTENSION);
    outBytesUint8 = await io.writeBinary(doc);
  }
  const outBuf = Buffer.from(outBytesUint8.buffer, outBytesUint8.byteOffset, outBytesUint8.byteLength);

  // End-to-end fidelity check: triangle count, texture hashes, world bounds deviation, Draco coverage.
  const outReport = await inspectGlbBufferAsync(outBuf, options.signal ? { signal: options.signal } : {});
  const outTextures = inspectGlbTextureAudit(outBuf);
  const outDraco = inspectGlbDracoCoverage(outBuf);
  const texturesMatch = texturesIdentical(inputTextures, outTextures);

  let maxSurfaceDeviation = 0;
  if (outReport.bounds) {
    for (const axis of [0, 1, 2] as const) {
      maxSurfaceDeviation = Math.max(
        maxSurfaceDeviation,
        Math.abs(outReport.bounds.min[axis]! - vehicleBox.min[axis]!),
        Math.abs(outReport.bounds.max[axis]! - vehicleBox.max[axis]!),
      );
    }
  }
  const maxAllowedDeviation = Math.max(0.004, Math.max(W, H, L) * 0.005);

  const expectedTriangles = inputTriangles + addedBridgeTriangles;
  const outRawDoc = readGlbDocument(outBuf).doc;
  const variantsPreserved = verifyPrimitiveVariantsPreserved(
    inputRawDoc,
    outRawDoc,
    expectedMeshPrimSigs,
  );
  const fidelityOk =
    outReport.valid &&
    outReport.selfContained &&
    outReport.geometryVerified === true &&
    outReport.triangleCount === expectedTriangles &&
    texturesMatch &&
    variantsPreserved &&
    maxSurfaceDeviation <= maxAllowedDeviation &&
    (!(options.requireDraco || (wantDraco && inputDracoCoverage.fullCoverage)) || outDraco.fullCoverage);

  if (!fidelityOk) {
    const failReason = !texturesMatch
      ? "texture-hash-mismatch"
      : !variantsPreserved
        ? "primitive-extension-lost"
        : outReport.triangleCount !== expectedTriangles
          ? "triangle-count-mismatch"
          : maxSurfaceDeviation > maxAllowedDeviation
            ? "surface-deviation-exceeded"
            : "draco-or-verification-failed";
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, failReason),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: round4(maxSurfaceDeviation),
      dracoCoverage: inputDracoCoverage,
      reason: failReason,
    };
  }

  // NodeIO serializes nodes in document order. Names may also exist on unrelated source nodes.
  const jsonLen = outBuf.readUInt32LE(12);
  const outJson = JSON.parse(outBuf.subarray(20, 20 + jsonLen).toString("utf8")) as {
    nodes?: Array<{ name?: string }>;
  };
  const outNodes = outJson.nodes ?? [];
  const wheelNodeIndices: number[] = [];
  const fitNodes: Array<{
    name: string;
    nodeIndex: number;
    min: readonly [number, number, number];
    max: readonly [number, number, number];
    confidence: number;
  }> = [];

  const finalNodes = doc.getRoot().listNodes();
  for (const { slot, node, cluster } of createdWheelNodes) {
    const name = `Wheel_${slot}`;
    const idx = finalNodes.indexOf(node);
    if (idx < 0 || outNodes[idx]?.name !== name) {
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "missing-separated-wheel-node"),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: round4(maxSurfaceDeviation),
        dracoCoverage: inputDracoCoverage,
        reason: "missing-separated-wheel-node",
      };
    }
    wheelNodeIndices.push(idx);
    fitNodes.push({
      name,
      nodeIndex: idx,
      min: cluster.box.min,
      max: cluster.box.max,
      confidence: cluster.confidence,
    });
  }

  const outSha256 = sha256Hex(outBuf);
  const wheelFit = buildWheelFitFromDetectedNodes({
    glbSha256: outSha256,
    source: "separated-wheel-nodes",
    vehicleCenter: boxCenter(vehicleBox),
    wheels: fitNodes,
  });

  return {
    status: "separated",
    separated: true,
    separationMethod: "connected-components",
    bytes: outBuf,
    wheelNodes: wheelNodeNames,
    wheelNodeIndices,
    wheelFit,
    inputTriangles,
    outputTriangles: outReport.triangleCount,
    texturesPreserved: texturesMatch,
    maxSurfaceDeviation: round4(maxSurfaceDeviation),
    dracoCoverage: outDraco,
    ...(addedBridgeTriangles > 0 ? { bridgedWheelSlots, addedBridgeTriangles } : {}),
  };
}

class StationaryAxleMeshBuilder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly indices: number[] = [];

  get triangleCount(): number {
    return this.indices.length / 3;
  }

  addBox(minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number): void {
    const faces: ReadonlyArray<{ n: Vec3; v: readonly [Vec3, Vec3, Vec3, Vec3] }> = [
      { n: [1, 0, 0], v: [[maxX, minY, maxZ], [maxX, minY, minZ], [maxX, maxY, minZ], [maxX, maxY, maxZ]] },
      { n: [-1, 0, 0], v: [[minX, minY, minZ], [minX, minY, maxZ], [minX, maxY, maxZ], [minX, maxY, minZ]] },
      { n: [0, 1, 0], v: [[minX, maxY, maxZ], [maxX, maxY, maxZ], [maxX, maxY, minZ], [minX, maxY, minZ]] },
      { n: [0, -1, 0], v: [[minX, minY, minZ], [maxX, minY, minZ], [maxX, minY, maxZ], [minX, minY, maxZ]] },
      { n: [0, 0, 1], v: [[minX, minY, maxZ], [maxX, minY, maxZ], [maxX, maxY, maxZ], [minX, maxY, maxZ]] },
      { n: [0, 0, -1], v: [[maxX, minY, minZ], [minX, minY, minZ], [minX, maxY, minZ], [maxX, maxY, minZ]] },
    ];
    for (const f of faces) {
      const base = this.positions.length / 3;
      for (const p of f.v) {
        this.positions.push(p[0], p[1], p[2]);
        this.normals.push(f.n[0], f.n[1], f.n[2]);
      }
      this.indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
    }
  }

  addCylinder(a: Vec3, b: Vec3, radius: number, segs = 10): void {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const dz = b[2] - a[2];
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-6 || radius <= 1e-6) return;
    const ax = dx / len;
    const ay = dy / len;
    const az = dz / len;
    const ref: Vec3 = Math.abs(ay) < 0.9 ? [0, 1, 0] : [1, 0, 0];
    let ux = ay * ref[2] - az * ref[1];
    let uy = az * ref[0] - ax * ref[2];
    let uz = ax * ref[1] - ay * ref[0];
    const uLen = Math.hypot(ux, uy, uz) || 1;
    ux /= uLen;
    uy /= uLen;
    uz /= uLen;
    const vx = ay * uz - az * uy;
    const vy = az * ux - ax * uz;
    const vz = ax * uy - ay * ux;

    const sideBase = this.positions.length / 3;
    for (let i = 0; i < segs; i++) {
      const theta = (i / segs) * Math.PI * 2;
      const c = Math.cos(theta);
      const s = Math.sin(theta);
      const rx = ux * c + vx * s;
      const ry = uy * c + vy * s;
      const rz = uz * c + vz * s;
      this.positions.push(a[0] + rx * radius, a[1] + ry * radius, a[2] + rz * radius);
      this.normals.push(rx, ry, rz);
      this.positions.push(b[0] + rx * radius, b[1] + ry * radius, b[2] + rz * radius);
      this.normals.push(rx, ry, rz);
    }
    for (let i = 0; i < segs; i++) {
      const i0 = sideBase + i * 2;
      const i1 = sideBase + ((i + 1) % segs) * 2;
      this.indices.push(i0, i1, i1 + 1, i0, i1 + 1, i0 + 1);
    }

    // End caps so cylinders are solid watertight meshes
    const addCap = (center: Vec3, nx: number, ny: number, nz: number, flip: boolean) => {
      const cBase = this.positions.length / 3;
      this.positions.push(center[0], center[1], center[2]);
      this.normals.push(nx, ny, nz);
      for (let i = 0; i < segs; i++) {
        const theta = (i / segs) * Math.PI * 2;
        const c = Math.cos(theta);
        const s = Math.sin(theta);
        const rx = ux * c + vx * s;
        const ry = uy * c + vy * s;
        const rz = uz * c + vz * s;
        this.positions.push(center[0] + rx * radius, center[1] + ry * radius, center[2] + rz * radius);
        this.normals.push(nx, ny, nz);
      }
      for (let i = 0; i < segs; i++) {
        const cur = cBase + 1 + i;
        const nxt = cBase + 1 + ((i + 1) % segs);
        if (flip) this.indices.push(cBase, nxt, cur);
        else this.indices.push(cBase, cur, nxt);
      }
    };
    addCap(a, -ax, -ay, -az, true);
    addCap(b, ax, ay, az, false);
  }
}

/**
 * Inspects whether each separated wheel has stationary chassis/axle geometry reaching its
 * inner hub face, or whether there is an exposed air gap that makes the wheel appear floating.
 */
export function inspectVehicleWheelAxleConnectivity(
  doc: Document,
  wheels: readonly WheelAxleSpec[],
): VehicleAxleConnectivityReport {
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  const chassisPoints: number[] = [];
  if (scene) {
    const elem: Vec3 = [0, 0, 0];
    const visit = (node: GltfNode, underWheel: boolean) => {
      const isWheel = underWheel || isWheelNodeName(node.getName());
      if (!isWheel) {
        const mesh = node.getMesh();
        if (mesh) {
          const wm = node.getWorldMatrix();
          for (const prim of mesh.listPrimitives()) {
            const pos = prim.getAttribute("POSITION");
            if (!pos) continue;
            for (let i = 0; i < pos.getCount(); i++) {
              pos.getElement(i, elem);
              chassisPoints.push(
                transformGltfCoordinate(wm, elem[0], elem[1], elem[2], 0),
                transformGltfCoordinate(wm, elem[0], elem[1], elem[2], 1),
                transformGltfCoordinate(wm, elem[0], elem[1], elem[2], 2),
              );
            }
          }
        }
      }
      for (const child of node.listChildren()) visit(child, isWheel);
    };
    for (const rootChild of scene.listChildren()) visit(rootChild, false);
  }

  const entries: WheelAxleConnectivityEntry[] = [];
  const floatingSlots: ("FL" | "FR" | "RL" | "RR")[] = [];

  for (const w of wheels) {
    const side: "left" | "right" = w.slot === "FL" || w.slot === "RL" ? "left" : "right";
    const axle: "front" | "rear" = w.slot === "FL" || w.slot === "FR" ? "front" : "rear";
    const sign = side === "left" ? -1 : 1;
    const hubCenterX = w.center[0];
    const innerFaceX = hubCenterX - sign * (w.width * 0.5);
    const bandY = Math.max(0.06, w.radius * 0.65);
    const bandZ = Math.max(0.06, w.radius * 0.55);

    let nearestChassisX: number | null = null;
    for (let i = 0; i < chassisPoints.length; i += 3) {
      const x = chassisPoints[i]!;
      const y = chassisPoints[i + 1]!;
      const z = chassisPoints[i + 2]!;
      if (Math.abs(y - w.center[1]) > bandY || Math.abs(z - w.center[2]) > bandZ) continue;
      if (side === "left") {
        if (nearestChassisX === null || x < nearestChassisX) nearestChassisX = x;
      } else {
        if (nearestChassisX === null || x > nearestChassisX) nearestChassisX = x;
      }
    }

    const rawGap =
      nearestChassisX === null
        ? Math.abs(innerFaceX)
        : side === "left"
          ? Math.max(0, nearestChassisX - innerFaceX)
          : Math.max(0, innerFaceX - nearestChassisX);
    const gapThreshold = Math.max(0.02, w.width * 0.12);
    const floating = rawGap > gapThreshold;
    if (floating) floatingSlots.push(w.slot);

    entries.push({
      slot: w.slot,
      side,
      axle,
      hubCenterX: round4(hubCenterX),
      innerFaceX: round4(innerFaceX),
      nearestChassisX: nearestChassisX === null ? null : round4(nearestChassisX),
      gapMeters: round4(rawGap),
      floating,
    });
  }

  return {
    hasFloatingWheels: floatingSlots.length > 0,
    floatingSlots,
    wheels: entries,
  };
}

/**
 * Generates stationary mechanical bridge geometry (through-axles extending cleanly into each
 * wheel hub center, stationary brake hub drums + caliper housings, and optional suspension
 * struts) on the chassis so separated wheels never appear disconnected or floating.
 */
export function attachStationaryAxleBridgesToDocument(
  doc: Document,
  options: AttachStationaryAxleBridgesOptions,
): AttachStationaryAxleBridgesResult {
  const nodeName = options.nodeName ?? "Chassis_Axle_Bridges";
  const materialName = options.materialName ?? "Chassis_Axle_Bridge_Gunmetal";
  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  if (!scene || options.wheels.length === 0) {
    return { attached: false, nodeName, materialName, addedTriangles: 0, bridgedSlots: [] };
  }

  const connectivity = inspectVehicleWheelAxleConnectivity(doc, options.wheels);
  const bySlot = new Map<WheelAxleSpec["slot"], WheelAxleSpec>(options.wheels.map((w) => [w.slot, w]));
  const floatingSet = new Set(connectivity.floatingSlots);
  const includeStruts = options.includeSuspensionStruts ?? true;

  const axlePairs: ReadonlyArray<{
    axle: "front" | "rear";
    left: "FL" | "RL";
    right: "FR" | "RR";
  }> = [
    { axle: "front", left: "FL", right: "FR" },
    { axle: "rear", left: "RL", right: "RR" },
  ];

  const builder = new StationaryAxleMeshBuilder();
  const bridgedSlots: ("FL" | "FR" | "RL" | "RR")[] = [];

  for (const pair of axlePairs) {
    const wl = bySlot.get(pair.left);
    const wr = bySlot.get(pair.right);
    if (!wl || !wr) continue;
    const needBridge =
      options.forceAllAxles === true || floatingSet.has(pair.left) || floatingSet.has(pair.right);
    if (!needBridge) continue;

    const avgY = 0.5 * (wl.center[1] + wr.center[1]);
    const avgZ = 0.5 * (wl.center[2] + wr.center[2]);
    const avgR = 0.5 * (wl.radius + wr.radius);
    const axleRadius = Math.max(0.02, Math.min(avgR * 0.16, 0.06));
    const strutRadius = Math.max(0.014, axleRadius * 0.55);

    // Solid through-axle penetrating cleanly into both left and right wheel hub centers.
    builder.addCylinder([wl.center[0], avgY, avgZ], [wr.center[0], avgY, avgZ], axleRadius, 10);

    for (const [slot, w, sign] of [
      [pair.left, wl, -1] as const,
      [pair.right, wr, 1] as const,
    ]) {
      bridgedSlots.push(slot);
      const innerX = w.center[0] - sign * (w.width * 0.5);
      const drumOuterX = innerX + sign * Math.min(w.width * 0.28, 0.06);
      const drumInnerX = innerX - sign * Math.min(w.width * 0.12, 0.025);
      const drumRadius = Math.max(0.06, Math.min(w.radius * 0.48, w.radius - 0.04));

      // Stationary brake rotor / hub drum seated inside the inner wheel pocket.
      builder.addCylinder(
        [Math.min(drumInnerX, drumOuterX), w.center[1], w.center[2]],
        [Math.max(drumInnerX, drumOuterX), w.center[1], w.center[2]],
        drumRadius,
        10,
      );

      // Stationary caliper + hub upright block clamping the brake drum.
      const calMinX = Math.min(drumInnerX, drumOuterX);
      const calMaxX = Math.max(drumInnerX, drumOuterX);
      const calZ = pair.axle === "rear" ? w.center[2] + drumRadius * 0.45 : w.center[2] + drumRadius * 0.35;
      builder.addBox(
        calMinX,
        w.center[1] + drumRadius * 0.05,
        calZ,
        calMaxX,
        w.center[1] + drumRadius * 0.85,
        calZ + Math.max(0.04, drumRadius * 0.55),
      );

      if (includeStruts) {
        const coreX = sign * Math.min(Math.abs(innerX) * 0.48, Math.abs(innerX) - 0.05);
        const zShift = pair.axle === "rear" ? -w.radius * 0.85 : w.radius * 0.75;
        // Upper wishbone + diagonal trailing arm linking chassis core to stationary hub upright.
        builder.addCylinder(
          [coreX, w.center[1] + w.radius * 0.45, w.center[2] + zShift * 0.35],
          [drumInnerX, w.center[1] + drumRadius * 0.55, w.center[2]],
          strutRadius,
          8,
        );
        builder.addCylinder(
          [coreX, Math.max(0.05, w.center[1] - w.radius * 0.32), w.center[2] + zShift],
          [drumInnerX, Math.max(0.05, w.center[1] - drumRadius * 0.48), w.center[2]],
          strutRadius,
          8,
        );
      }
    }
  }

  if (builder.triangleCount === 0) {
    return { attached: false, nodeName, materialName, addedTriangles: 0, bridgedSlots: [] };
  }

  const buffer = doc.getRoot().listBuffers()[0] ?? doc.createBuffer();
  const mat = doc
    .createMaterial(materialName)
    .setBaseColorFactor([0.17, 0.19, 0.22, 1.0])
    .setMetallicFactor(0.78)
    .setRoughnessFactor(0.42);
  const posAcc = doc.createAccessor(`${nodeName}_POS`).setType("VEC3").setArray(new Float32Array(builder.positions)).setBuffer(buffer);
  const normAcc = doc.createAccessor(`${nodeName}_NORM`).setType("VEC3").setArray(new Float32Array(builder.normals)).setBuffer(buffer);
  const idxArr = builder.positions.length / 3 <= 65_535 ? new Uint16Array(builder.indices) : new Uint32Array(builder.indices);
  const idxAcc = doc.createAccessor(`${nodeName}_IDX`).setType("SCALAR").setArray(idxArr).setBuffer(buffer);

  const prim = doc
    .createPrimitive()
    .setMode(4)
    .setMaterial(mat)
    .setAttribute("POSITION", posAcc)
    .setAttribute("NORMAL", normAcc)
    .setIndices(idxAcc);
  const mesh = doc.createMesh(nodeName).addPrimitive(prim);
  const node = doc.createNode(nodeName).setMesh(mesh);
  scene.addChild(node);

  return {
    attached: true,
    nodeName,
    materialName,
    addedTriangles: builder.triangleCount,
    bridgedSlots,
  };
}

export interface OuterTireCircleFit {
  readonly valid: boolean;
  readonly cy: number;
  readonly cz: number;
  readonly radius: number;
  readonly spanY: number;
  readonly spanZ: number;
  readonly circularityRatio: number;
  readonly maxRadialError: number;
  readonly populatedSectors: number;
}

/**
 * Fits the exact outer-tire circle `(cy, cz, radius)` in the YZ plane from a flat `[x, y, z, ...]`
 * point cloud using iterative outer-sector perimeter extraction + centered Kåsa algebraic least-squares.
 * Immune to asymmetric inner spokes, brake hubs, or minor tread lug irregularities.
 */
export function fitOuterTireCircleYZ(
  points: readonly number[],
  options: { initialCenter?: readonly [number, number]; sectorCount?: number; iterations?: number } = {},
): OuterTireCircleFit {
  const sectorCount = Math.max(12, Math.min(72, Math.round(options.sectorCount ?? 24)));
  const iterations = Math.max(1, Math.min(6, Math.round(options.iterations ?? 4)));
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  const ptCount = Math.floor(points.length / 3);
  if (ptCount < 12) {
    return { valid: false, cy: 0, cz: 0, radius: 0, spanY: 0, spanZ: 0, circularityRatio: 0, maxRadialError: Infinity, populatedSectors: 0 };
  }
  for (let i = 0; i < ptCount; i++) {
    const y = points[i * 3 + 1]!;
    const z = points[i * 3 + 2]!;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const spanY = maxY - minY;
  const spanZ = maxZ - minZ;
  if (spanY <= 1e-5 || spanZ <= 1e-5) {
    return { valid: false, cy: 0, cz: 0, radius: 0, spanY, spanZ, circularityRatio: 0, maxRadialError: Infinity, populatedSectors: 0 };
  }

  let cy = options.initialCenter ? options.initialCenter[0] : (minY + maxY) * 0.5;
  let cz = options.initialCenter ? options.initialCenter[1] : (minZ + maxZ) * 0.5;
  let radius = 0.25 * (spanY + spanZ);
  let populatedSectors = 0;
  let maxRadialError = Infinity;

  const sectorMaxR = new Float64Array(sectorCount);
  const sectorY = new Float64Array(sectorCount);
  const sectorZ = new Float64Array(sectorCount);
  const sectorHas = new Uint8Array(sectorCount);

  for (let iter = 0; iter < iterations; iter++) {
    sectorMaxR.fill(0);
    sectorHas.fill(0);
    for (let i = 0; i < ptCount; i++) {
      const y = points[i * 3 + 1]!;
      const z = points[i * 3 + 2]!;
      const dy = y - cy;
      const dz = z - cz;
      const r = Math.hypot(dy, dz);
      if (r < radius * 0.35) continue;
      let angle = Math.atan2(dy, dz) + Math.PI / sectorCount;
      if (angle < 0) angle += Math.PI * 2;
      if (angle >= Math.PI * 2) angle -= Math.PI * 2;
      const sec = Math.min(sectorCount - 1, Math.floor((angle / (Math.PI * 2)) * sectorCount));
      if (!sectorHas[sec] || r > sectorMaxR[sec]!) {
        sectorHas[sec] = 1;
        sectorMaxR[sec] = r;
        sectorY[sec] = y;
        sectorZ[sec] = z;
      }
    }

    const activeRadii: number[] = [];
    for (let s = 0; s < sectorCount; s++) {
      if (sectorHas[s]) activeRadii.push(sectorMaxR[s]!);
    }
    populatedSectors = activeRadii.length;
    if (populatedSectors < Math.max(10, Math.floor(sectorCount * 0.5))) {
      return {
        valid: false,
        cy,
        cz,
        radius,
        spanY,
        spanZ,
        circularityRatio: Math.min(spanY, spanZ) / Math.max(spanY, spanZ),
        maxRadialError: Infinity,
        populatedSectors,
      };
    }

    activeRadii.sort((a, b) => a - b);
    const medR = activeRadii[Math.floor(activeRadii.length * 0.5)]!;
    const py: number[] = [];
    const pz: number[] = [];
    for (let s = 0; s < sectorCount; s++) {
      if (!sectorHas[s]) continue;
      const r = sectorMaxR[s]!;
      if (r >= medR * 0.72 && r <= medR * 1.22) {
        py.push(sectorY[s]!);
        pz.push(sectorZ[s]!);
      }
    }
    if (py.length < 8) break;

    let my = 0;
    let mz = 0;
    for (let i = 0; i < py.length; i++) {
      my += py[i]!;
      mz += pz[i]!;
    }
    my /= py.length;
    mz /= py.length;

    let suu = 0;
    let suv = 0;
    let svv = 0;
    let suuu = 0;
    let svvv = 0;
    let suvv = 0;
    let svuu = 0;
    for (let i = 0; i < py.length; i++) {
      const u = py[i]! - my;
      const v = pz[i]! - mz;
      const uu = u * u;
      const vv = v * v;
      suu += uu;
      suv += u * v;
      svv += vv;
      suuu += uu * u;
      svvv += vv * v;
      suvv += u * vv;
      svuu += v * uu;
    }
    const det = suu * svv - suv * suv;
    if (Math.abs(det) <= 1e-14) break;
    const rhs1 = 0.5 * (suuu + suvv);
    const rhs2 = 0.5 * (svvv + svuu);
    const uc = (rhs1 * svv - rhs2 * suv) / det;
    const vc = (suu * rhs2 - suv * rhs1) / det;
    const nextCy = my + uc;
    const nextCz = mz + vc;
    const nextR = Math.sqrt(Math.max(1e-12, uc * uc + vc * vc + (suu + svv) / py.length));
    if (!Number.isFinite(nextCy) || !Number.isFinite(nextCz) || !Number.isFinite(nextR)) break;
    cy = nextCy;
    cz = nextCz;
    radius = nextR;

    maxRadialError = 0;
    for (let i = 0; i < py.length; i++) {
      const err = Math.abs(Math.hypot(py[i]! - cy, pz[i]! - cz) - radius);
      if (err > maxRadialError) maxRadialError = err;
    }
  }

  const circularityRatio = Math.min(spanY, spanZ) / Math.max(spanY, spanZ);
  const valid = Number.isFinite(radius) && radius > 1e-5 && populatedSectors >= Math.max(10, Math.floor(sectorCount * 0.65));
  return {
    valid,
    cy,
    cz,
    radius,
    spanY,
    spanZ,
    circularityRatio,
    maxRadialError,
    populatedSectors,
  };
}

export interface WheelSpinEccentricityReport {
  readonly spanY: number;
  readonly spanZ: number;
  readonly aspectDelta: number;
  readonly fittedCenterYZ: readonly [number, number];
  readonly fittedRadius: number;
  readonly centerOffsetY: number;
  readonly centerOffsetZ: number;
  readonly minYDrift: number;
  readonly maxYDrift: number;
}

/**
 * Computes the exact analytical continuous 360-degree vertical spin drift
 * `sup_theta max_v(v · u(theta)) - inf_theta max_v(v · u(theta))` on the 2D YZ convex hull
 * of a wheel's vertices around `(pivotY, pivotZ)` with zero angular sampling blind spots.
 */
function computeContinuous360SpinDriftYZ(
  points: readonly number[],
  pivotY: number,
  pivotZ: number,
): number {
  const ptCount = Math.floor(points.length / 3);
  if (ptCount < 3) return 0;

  const pts: Array<[number, number]> = new Array(ptCount);
  for (let i = 0; i < ptCount; i++) {
    pts[i] = [points[i * 3 + 1]! - pivotY, points[i * 3 + 2]! - pivotZ];
  }
  pts.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));

  const cross = (o: [number, number], a: [number, number], b: [number, number]) =>
    (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

  const lower: Array<[number, number]> = [];
  for (let i = 0; i < ptCount; i++) {
    const p = pts[i]!;
    if (lower.length > 0) {
      const prev = lower[lower.length - 1]!;
      if (Math.abs(p[0] - prev[0]) <= 1e-12 && Math.abs(p[1] - prev[1]) <= 1e-12) continue;
    }
    while (lower.length >= 2 && cross(lower[lower.length - 2]!, lower[lower.length - 1]!, p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Array<[number, number]> = [];
  for (let i = ptCount - 1; i >= 0; i--) {
    const p = pts[i]!;
    if (upper.length > 0) {
      const prev = upper[upper.length - 1]!;
      if (Math.abs(p[0] - prev[0]) <= 1e-12 && Math.abs(p[1] - prev[1]) <= 1e-12) continue;
    }
    while (upper.length >= 2 && cross(upper[upper.length - 2]!, upper[upper.length - 1]!, p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  const hull = lower.concat(upper);
  const m = hull.length;
  if (m === 0) return 0;
  if (m === 1) return 2 * Math.hypot(hull[0]![0], hull[0]![1]);
  if (m === 2) {
    const r0 = Math.hypot(hull[0]![0], hull[0]![1]);
    const r1 = Math.hypot(hull[1]![0], hull[1]![1]);
    return Math.max(r0, r1) + Math.min(r0, r1);
  }

  let maxSupport = 0;
  for (let i = 0; i < m; i++) {
    const r = Math.hypot(hull[i]![0], hull[i]![1]);
    if (r > maxSupport) maxSupport = r;
  }

  let minEdgeSupport = Infinity;
  for (let i = 0; i < m; i++) {
    const a = hull[i]!;
    const b = hull[(i + 1) % m]!;
    const ey = b[0] - a[0];
    const ez = b[1] - a[1];
    const len = Math.hypot(ey, ez);
    if (len <= 1e-12) continue;
    // Outward unit normal of CCW convex polygon in (y, z) is (ez, -ey) / len.
    const h = (a[0] * ez - a[1] * ey) / len;
    if (h < minEdgeSupport) minEdgeSupport = h;
  }

  let minSupport: number;
  if (minEdgeSupport >= 0) {
    // Origin is inside or on the boundary of the convex hull: analytical inf_theta M(theta)
    // is achieved strictly at a convex hull edge outward normal.
    minSupport = minEdgeSupport;
  } else {
    // Origin lies outside the convex hull: inf_theta M(theta) = -dist(origin, hull).
    let minDistSq = Infinity;
    for (let i = 0; i < m; i++) {
      const a = hull[i]!;
      const b = hull[(i + 1) % m]!;
      const ey = b[0] - a[0];
      const ez = b[1] - a[1];
      const lenSq = ey * ey + ez * ez;
      const t = lenSq > 1e-18 ? Math.max(0, Math.min(1, -(a[0] * ey + a[1] * ez) / lenSq)) : 0;
      const qy = a[0] + t * ey;
      const qz = a[1] + t * ez;
      const dSq = qy * qy + qz * qz;
      if (dSq < minDistSq) minDistSq = dSq;
    }
    minSupport = -Math.sqrt(Math.max(0, minDistSq));
  }

  return Math.max(0, maxSupport - minSupport);
}

/**
 * Measures circularity, pivot-to-outer-tire center eccentricity, and exact continuous 360-degree
 * convex-hull spin minY/maxY wobble of a wheel's vertices around its local rotation pivot `(px, py, pz)`.
 */
export function measureWheelSpinEccentricity(
  points: readonly number[],
  pivot: readonly [number, number, number] = [0, 0, 0],
): WheelSpinEccentricityReport {
  const fit = fitOuterTireCircleYZ(points, { initialCenter: [pivot[1], pivot[2]] });
  const aspectDelta = fit.spanY > 1e-6 ? Math.abs(fit.spanY - fit.spanZ) / fit.spanY : 1;
  const centerOffsetY = Math.abs(fit.cy - pivot[1]);
  const centerOffsetZ = Math.abs(fit.cz - pivot[2]);
  const continuousDrift = computeContinuous360SpinDriftYZ(points, pivot[1], pivot[2]);
  const roundedDrift = Number.isFinite(continuousDrift) ? round4(continuousDrift) : 0;

  return {
    spanY: round4(fit.spanY),
    spanZ: round4(fit.spanZ),
    aspectDelta: round4(aspectDelta),
    fittedCenterYZ: [round4(fit.cy), round4(fit.cz)],
    fittedRadius: round4(fit.radius),
    centerOffsetY: round4(centerOffsetY),
    centerOffsetZ: round4(centerOffsetZ),
    minYDrift: roundedDrift,
    maxYDrift: roundedDrift,
  };
}

export interface SeparateFusedOpenWheelsOptions {
  /** Prefix for emitted wheel nodes (default: "Wheel_", producing Wheel_FL/FR/RL/RR). */
  wheelNodePrefix?: string;
  /** Re-compress output with Draco (defaults to preserving input Draco status). */
  draco?: boolean;
  /** Fail if Draco encoding was requested and unavailable/incomplete. */
  requireDraco?: boolean;
  /** Radial margin beyond fitted outer tire radius for cylindrical containment (default: 0.035). */
  radialMarginRatio?: number;
  /**
   * Shift unwelded wheel nodes vertically so each tire's lowest tread vertex sits flush at vehicle minY
   * (default: false). Wheels sharing welded axle seam vertices with the chassis skip this rigid shift
   * so rest-pose axle seams are never torn apart.
   */
  groundWheelsFlush?: boolean;
  /**
   * When true, gently circularize slightly oval AI-generated tires (aspect delta <= 6%) around
   * their fitted rotation center by scaling local Y/Z by <= 3% so 360-degree spin wobble stays < 5 mm.
   */
  circularizeTireAspect?: boolean;
  /** Optional explicit lateral inner-sidewall cut distance from vehicle center X (meters) for front/rear axles. */
  innerAbsXOverrides?: { front?: number; rear?: number };
  /** Maximum allowed |spanY - spanZ| / spanY circularity delta per wheel (default: 0.05). */
  maxAspectDelta?: number;
  /** Maximum allowed Y/Z offset between wheel node pivot and fitted outer-tire circle center (default: 0.005 m). */
  maxCenterOffsetMeters?: number;
  /** Maximum allowed minY/maxY vertical drift across 8 rotation angles 0..315 deg (default: 0.01 m). */
  maxSpinDriftMeters?: number;
  /** Synthesize stationary axle/hub bridges if separated wheels have floating air gaps (default: false). */
  bridgeDisconnectedAxles?: boolean;
  signal?: AbortSignal;
  /** Internal test hook for Draco encoder injection. */
  _dracoEncoderOverride?: unknown | null;
}

export interface SeparateFusedOpenWheelsResult extends SeparateVehicleWheelsResult {
  readonly wheelMetrics?: Readonly<Partial<Record<"FL" | "FR" | "RL" | "RR", WheelSpinEccentricityReport>>>;
}

interface DetectedOpenWheelCylinder {
  readonly slot: "FL" | "FR" | "RL" | "RR";
  readonly xSign: -1 | 1;
  readonly cy: number;
  readonly cz: number;
  readonly radius: number;
  readonly innerAbsX: number;
  readonly outerAbsX: number;
}

function pointInTriangle2DWithInterp(
  py: number,
  pz: number,
  y0: number,
  z0: number,
  y1: number,
  z1: number,
  y2: number,
  z2: number,
  lx0: number,
  lx1: number,
  lx2: number,
): number | null {
  const v0y = y1 - y0;
  const v0z = z1 - z0;
  const v1y = y2 - y0;
  const v1z = z2 - z0;
  const det = v0y * v1z - v0z * v1y;
  if (Math.abs(det) < 1e-10) return null;
  const invDet = 1 / det;
  const dy = py - y0;
  const dz = pz - z0;
  const u = (dy * v1z - dz * v1y) * invDet;
  if (u < -1e-6 || u > 1 + 1e-6) return null;
  const v = (v0y * dz - v0z * dy) * invDet;
  if (v < -1e-6 || u + v > 1 + 1e-6) return null;
  const w = 1 - u - v;
  return w * lx0 + u * lx1 + v * lx2;
}

function evaluateTriangleOuterClearance(params: {
  refs: readonly SourcePrimitiveRef[];
  vcx: number;
  xSign: -1 | 1;
  cy: number;
  cz: number;
  radius: number;
  cleanInnerX: number;
  outerAbsX: number;
}): { occludedByShell: boolean; obstructedAnnulusSectors: number } {
  const { refs, vcx, xSign, cy, cz, radius, cleanInnerX, outerAbsX } = params;
  const annInner = radius * 1.08;
  const annOuter = radius * 1.38;
  const shellEps = Math.max(1e-3, radius * 0.01);

  // 9 disk rays on the wheel face (center + 8 points at 0.65R) for outward shell occlusion detection.
  const diskY = new Float64Array(9);
  const diskZ = new Float64Array(9);
  const diskOccluded = new Uint8Array(9);
  diskY[0] = cy;
  diskZ[0] = cz;
  for (let k = 0; k < 8; k++) {
    const ang = (k / 8) * Math.PI * 2;
    diskY[k + 1] = cy + Math.sin(ang) * radius * 0.65;
    diskZ[k + 1] = cz + Math.cos(ang) * radius * 0.65;
  }

  // 24 angles x 3 radii in the radial annulus [1.14R, 1.26R, 1.35R] grouped into 12 sectors.
  const annSampleRadii = [radius * 1.14, radius * 1.26, radius * 1.35] as const;
  const annY = new Float64Array(72);
  const annZ = new Float64Array(72);
  const annSec = new Uint8Array(72);
  for (let a = 0; a < 24; a++) {
    const ang = ((a + 0.5) / 24) * Math.PI * 2;
    const s = Math.sin(ang);
    const c = Math.cos(ang);
    const sec = Math.floor(a / 2);
    for (let ri = 0; ri < 3; ri++) {
      const idx = a * 3 + ri;
      annY[idx] = cy + s * annSampleRadii[ri]!;
      annZ[idx] = cz + c * annSampleRadii[ri]!;
      annSec[idx] = sec;
    }
  }
  const annulusSectors = new Uint8Array(12);
  const yLo = cy - annOuter;
  const yHi = cy + annOuter;
  const zLo = cz - annOuter;
  const zHi = cz + annOuter;

  const markEdgeAnnulus = (
    lxA: number, yA: number, zA: number,
    lxB: number, yB: number, zB: number,
  ) => {
    for (let s = 0; s <= 4; s++) {
      const t = s * 0.25;
      const lx = lxA + (lxB - lxA) * t;
      if (lx < cleanInnerX) continue;
      const dy = yA + (yB - yA) * t - cy;
      const dz = zA + (zB - zA) * t - cz;
      const r = Math.hypot(dy, dz);
      if (r <= annInner || r >= annOuter) continue;
      let ang = Math.atan2(dy, dz);
      if (ang < 0) ang += Math.PI * 2;
      annulusSectors[Math.min(11, Math.floor((ang / (Math.PI * 2)) * 12))] = 1;
    }
  };

  for (const ref of refs) {
    const wp = ref.worldPositions;
    const indices = ref.indices;
    for (let t = 0; t < ref.triCount; t++) {
      const i0 = indices[t * 3]!;
      const i1 = indices[t * 3 + 1]!;
      const i2 = indices[t * 3 + 2]!;
      const lx0 = (wp[i0 * 3]! - vcx) * xSign;
      const lx1 = (wp[i1 * 3]! - vcx) * xSign;
      const lx2 = (wp[i2 * 3]! - vcx) * xSign;
      const maxLX = Math.max(lx0, lx1, lx2);
      if (maxLX < cleanInnerX) continue;

      const y0 = wp[i0 * 3 + 1]!, z0 = wp[i0 * 3 + 2]!;
      const y1 = wp[i1 * 3 + 1]!, z1 = wp[i1 * 3 + 2]!;
      const y2 = wp[i2 * 3 + 1]!, z2 = wp[i2 * 3 + 2]!;
      const triMinY = Math.min(y0, y1, y2);
      const triMaxY = Math.max(y0, y1, y2);
      if (triMaxY < yLo || triMinY > yHi) continue;
      const triMinZ = Math.min(z0, z1, z2);
      const triMaxZ = Math.max(z0, z1, z2);
      if (triMaxZ < zLo || triMinZ > zHi) continue;

      const det2D = (y1 - y0) * (z2 - z0) - (z1 - z0) * (y2 - y0);
      if (Math.abs(det2D) < 1e-8) {
        // Edge-on triangle (e.g. horizontal fender roof directly above tire): sample its edges.
        markEdgeAnnulus(lx0, y0, z0, lx1, y1, z1);
        markEdgeAnnulus(lx1, y1, z1, lx2, y2, z2);
        markEdgeAnnulus(lx2, y2, z2, lx0, y0, z0);
        continue;
      }

      // 1. Outward shell occlusion check: any triangle lying strictly outside outerAbsX covering wheel disk.
      if (maxLX > outerAbsX + shellEps) {
        for (let k = 0; k < 9; k++) {
          if (diskOccluded[k]) continue;
          const sy = diskY[k]!;
          const sz = diskZ[k]!;
          if (sy < triMinY || sy > triMaxY || sz < triMinZ || sz > triMaxZ) continue;
          const hitLX = pointInTriangle2DWithInterp(sy, sz, y0, z0, y1, z1, y2, z2, lx0, lx1, lx2);
          if (hitLX !== null && hitLX > outerAbsX + shellEps) {
            diskOccluded[k] = 1;
          }
        }
      }

      // 2. Triangle-surface annulus coverage check: any triangle spanning through the outer tire's
      //    lateral band [cleanInnerX, +inf) at annulus radii [1.14R..1.35R].
      for (let idx = 0; idx < 72; idx++) {
        const sec = annSec[idx]!;
        if (annulusSectors[sec]) continue;
        const sy = annY[idx]!;
        const sz = annZ[idx]!;
        if (sy < triMinY || sy > triMaxY || sz < triMinZ || sz > triMaxZ) continue;
        const hitLX = pointInTriangle2DWithInterp(sy, sz, y0, z0, y1, z1, y2, z2, lx0, lx1, lx2);
        if (hitLX !== null && hitLX >= cleanInnerX) {
          annulusSectors[sec] = 1;
        }
      }
    }
  }

  let occludedCount = 0;
  for (let k = 0; k < 9; k++) occludedCount += diskOccluded[k]!;
  let obstructedAnnulusSectors = 0;
  for (let s = 0; s < 12; s++) obstructedAnnulusSectors += annulusSectors[s]!;
  return {
    occludedByShell: occludedCount >= 2,
    obstructedAnnulusSectors,
  };
}

function detectFourOpenWheelCylinders(
  refs: readonly SourcePrimitiveRef[],
  vehicleBox: Aabb3,
  overrides?: { front?: number; rear?: number },
  signal?: AbortSignal,
): { cylinders: Record<"FL" | "FR" | "RL" | "RR", DetectedOpenWheelCylinder> | null; reason?: string } {
  const [W, H, L] = boxSize(vehicleBox);
  const [vcx, , vcz] = boxCenter(vehicleBox);
  if (Math.min(W, H, L) <= 1e-4) return { cylinders: null, reason: "degenerate-vehicle-bounds" };

  const allPts: number[] = [];
  for (const ref of refs) {
    const wp = ref.worldPositions;
    for (let i = 0; i < wp.length; i++) allPts.push(wp[i]!);
  }
  const totalPts = allPts.length / 3;

  const slotSpecs: ReadonlyArray<{ slot: "FL" | "FR" | "RL" | "RR"; xSign: -1 | 1; zSign: -1 | 1; front: boolean }> = [
    { slot: "FL", xSign: -1, zSign: -1, front: true },
    { slot: "FR", xSign: 1, zSign: -1, front: true },
    { slot: "RL", xSign: -1, zSign: 1, front: false },
    { slot: "RR", xSign: 1, zSign: 1, front: false },
  ];

  const out: Partial<Record<"FL" | "FR" | "RL" | "RR", DetectedOpenWheelCylinder>> = {};
  const maxTireY = vehicleBox.min[1] + H * 0.78;
  const minQuadZ = L * 0.08;
  const windowX = Math.min(W * 0.08, Math.max(0.015, W * 0.03));
  const sliceStep = windowX * 0.5;

  for (const { slot, xSign, zSign, front } of slotSpecs) {
    // 1. Find outermost lateral extent of this quadrant's lower geometry.
    let maxAbsX = 0;
    for (let i = 0; i < totalPts; i++) {
      const lx = (allPts[i * 3]! - vcx) * xSign;
      const y = allPts[i * 3 + 1]!;
      const lz = (allPts[i * 3 + 2]! - vcz) * zSign;
      if (y <= maxTireY && lz >= minQuadZ && lx > maxAbsX) maxAbsX = lx;
    }
    if (maxAbsX < W * 0.30) return { cylinders: null, reason: `missing-outer-wheel-${slot}` };

    // 2. Scan overlapping lateral windows from outermost |x| inward to isolate uncontaminated
    //    outer tire slices (stopping immediately before any sidepod/front-wing/fender widens Z).
    interface SliceStat {
      xLo: number;
      xHi: number;
      count: number;
      sy: number;
      sz: number;
      cy: number;
      cz: number;
    }
    const slices: SliceStat[] = [];
    for (let xHi = maxAbsX + 1e-4; xHi - windowX > W * 0.20; xHi -= sliceStep) {
      const xLo = xHi - windowX;
      let yMin = Infinity;
      let yMax = -Infinity;
      let zMin = Infinity;
      let zMax = -Infinity;
      let count = 0;
      for (let i = 0; i < totalPts; i++) {
        const lx = (allPts[i * 3]! - vcx) * xSign;
        if (lx < xLo || lx > xHi) continue;
        const y = allPts[i * 3 + 1]!;
        const lz = (allPts[i * 3 + 2]! - vcz) * zSign;
        if (y > maxTireY || lz < minQuadZ) continue;
        const z = allPts[i * 3 + 2]!;
        if (y < yMin) yMin = y;
        if (y > yMax) yMax = y;
        if (z < zMin) zMin = z;
        if (z > zMax) zMax = z;
        count++;
      }
      if (count >= 12) {
        slices.push({
          xLo,
          xHi,
          count,
          sy: yMax - yMin,
          sz: zMax - zMin,
          cy: (yMin + yMax) * 0.5,
          cz: (zMin + zMax) * 0.5,
        });
      }
    }

    // Find the peak circular outer tread diameter from the outermost valid slices.
    let refDiam = 0;
    let refCy = 0;
    let refCz = 0;
    let outerStartIdx = -1;
    for (let s = 0; s < Math.min(slices.length, 6); s++) {
      const sl = slices[s]!;
      const aspect = Math.min(sl.sy, sl.sz) / Math.max(sl.sy, sl.sz, 1e-5);
      if (sl.sy >= H * 0.16 && sl.sy <= H * 0.78 && aspect >= 0.80 && sl.sy > refDiam) {
        refDiam = sl.sy;
        refCy = sl.cy;
        refCz = sl.cz;
        outerStartIdx = s;
      }
    }
    if (outerStartIdx < 0 || refDiam <= 1e-4) {
      return { cylinders: null, reason: `non-circular-outer-tire-${slot}` };
    }

    // Collect contiguous uncontaminated outer tire slices inward until sidepod/wing widens sz or shifts cz.
    let cleanInnerX = slices[outerStartIdx]!.xLo;
    for (let s = outerStartIdx; s < slices.length; s++) {
      const sl = slices[s]!;
      const aspect = Math.min(sl.sy, sl.sz) / Math.max(sl.sy, sl.sz, 1e-5);
      const szJump = sl.sz > refDiam * 1.07 || sl.sy > refDiam * 1.07;
      const centerShift = Math.hypot(sl.cy - refCy, sl.cz - refCz) > refDiam * 0.06;
      if (aspect < 0.86 || szJump || centerShift) break;
      cleanInnerX = sl.xLo;
      if (sl.sy > refDiam) refDiam = sl.sy;
    }

    // Anti-cookie-cutter gate 1: verify unclipped local-square points in the clean outer slice are
    // genuinely circular BEFORE applying any radial gate (rejects flat walls, cubes, and closed fenders).
    const unclippedOuterPts: number[] = [];
    const outerBandPts: number[] = [];
    const squareHalfSpan = refDiam * 0.72;
    const bandRadiusLimit = refDiam * 0.62;
    for (let i = 0; i < totalPts; i++) {
      const lx = (allPts[i * 3]! - vcx) * xSign;
      if (lx < cleanInnerX) continue;
      const y = allPts[i * 3 + 1]!;
      const z = allPts[i * 3 + 2]!;
      const lz = (z - vcz) * zSign;
      if (y > maxTireY || lz < minQuadZ) continue;
      const dy = y - refCy;
      const dz = z - refCz;
      if (Math.abs(dy) <= squareHalfSpan && Math.abs(dz) <= squareHalfSpan) {
        unclippedOuterPts.push(allPts[i * 3]!, y, z);
      }
      if (Math.hypot(dy, dz) <= bandRadiusLimit) {
        outerBandPts.push(allPts[i * 3]!, y, z);
      }
    }

    const unclippedCirc = evaluateCircularity(
      unclippedOuterPts,
      [vcx + xSign * 0.5 * (cleanInnerX + maxAbsX), refCy, refCz],
      [Math.max(1e-4, maxAbsX - cleanInnerX), refDiam, refDiam],
    );
    if (!unclippedCirc.valid || unclippedCirc.minMaxRatio < 0.80 || unclippedCirc.cv > 0.10) {
      return { cylinders: null, reason: `non-circular-unclipped-outer-tire-${slot}` };
    }

    const fit = fitOuterTireCircleYZ(outerBandPts, { initialCenter: [refCy, refCz] });
    if (
      !fit.valid ||
      fit.populatedSectors < 18 ||
      fit.circularityRatio < 0.88 ||
      fit.maxRadialError / Math.max(fit.radius, 1e-5) > 0.06
    ) {
      return { cylinders: null, reason: `outer-circle-fit-failed-${slot}` };
    }

    // Anti-cookie-cutter gate 2: outer tire tread band must be visible from outside (no enclosing
    // shell) and surrounded by open air in the immediate radial annulus (1.08R..1.38R), evaluated
    // against ACTUAL TRIANGLE SURFACES (not just sparse vertices!) plus raw vertices.
    signal?.throwIfAborted();
    const triClearance = evaluateTriangleOuterClearance({
      refs,
      vcx,
      xSign,
      cy: fit.cy,
      cz: fit.cz,
      radius: fit.radius,
      cleanInnerX,
      outerAbsX: maxAbsX,
    });
    if (triClearance.occludedByShell) {
      return { cylinders: null, reason: `outer-wheel-occluded-by-shell-${slot}` };
    }
    if (triClearance.obstructedAnnulusSectors >= 3) {
      return { cylinders: null, reason: `outer-wheel-annulus-obstructed-${slot}` };
    }

    const annulusSectors = new Uint8Array(12);
    const annInner = fit.radius * 1.08;
    const annOuter = fit.radius * 1.38;
    for (let i = 0; i < totalPts; i++) {
      const lx = (allPts[i * 3]! - vcx) * xSign;
      if (lx < cleanInnerX) continue;
      const dy = allPts[i * 3 + 1]! - fit.cy;
      const dz = allPts[i * 3 + 2]! - fit.cz;
      const r = Math.hypot(dy, dz);
      if (r <= annInner || r >= annOuter) continue;
      let angle = Math.atan2(dy, dz);
      if (angle < 0) angle += Math.PI * 2;
      const sec = Math.min(11, Math.floor((angle / (Math.PI * 2)) * 12));
      annulusSectors[sec] = 1;
    }
    let intrudingOuterSectors = 0;
    for (let s = 0; s < 12; s++) intrudingOuterSectors += annulusSectors[s]!;
    if (intrudingOuterSectors >= 3) {
      return { cylinders: null, reason: `outer-wheel-annulus-obstructed-${slot}` };
    }

    // 3. Scan inward strictly INSIDE the fitted cylinder using overlapping windows to locate the
    //    exact inner tire sidewall (right before the narrow axle neck or intruding chassis/wing).
    const explicitInner = front ? overrides?.front : overrides?.rear;
    let innerAbsX: number;
    if (typeof explicitInner === "number" && Number.isFinite(explicitInner) && explicitInner > 0) {
      innerAbsX = explicitInner;
    } else {
      const fineWindow = Math.max(0.015, fit.radius * 0.14);
      const fineStep = fineWindow * 0.45;
      const probeSlices: Array<{ xLo: number; xHi: number; nIn: number; maxR: number }> = [];
      for (let xHi = maxAbsX + 1e-4; xHi - fineWindow > W * 0.20; xHi -= fineStep) {
        const xLo = xHi - fineWindow;
        let nIn = 0;
        let maxR = 0;
        for (let i = 0; i < totalPts; i++) {
          const lx = (allPts[i * 3]! - vcx) * xSign;
          if (lx < xLo || lx > xHi) continue;
          const r = Math.hypot(allPts[i * 3 + 1]! - fit.cy, allPts[i * 3 + 2]! - fit.cz);
          if (r <= fit.radius * 1.03) {
            nIn++;
            if (r > maxR) maxR = r;
          }
        }
        probeSlices.push({ xLo, xHi, nIn, maxR });
      }
      // Locate peak inner tread density inside the tire width, then walk inward until the inner
      // sidewall ends (allowing empty middle-tread spans on sparse flat-tread tires while stopping
      // cleanly once inside the narrow axle-only neck or maximum tire width).
      let peakN = 0;
      for (const ps of probeSlices) {
        if (ps.xLo >= cleanInnerX - fineWindow && ps.nIn > peakN) peakN = ps.nIn;
      }
      const minTireSliceCount = Math.max(8, Math.floor(peakN * 0.08));
      const maxTireWidth = Math.min(W * 0.36, fit.radius * 1.45);
      innerAbsX = cleanInnerX;
      let axleNeckStreak = 0;
      for (const ps of probeSlices) {
        if (ps.xHi > cleanInnerX + fineStep) continue;
        if (maxAbsX - ps.xLo > maxTireWidth) break;
        if (ps.nIn >= minTireSliceCount && ps.maxR >= fit.radius * 0.68) {
          innerAbsX = ps.xLo;
          axleNeckStreak = 0;
          continue;
        }
        if (ps.nIn >= 4 && ps.maxR < fit.radius * 0.68) {
          axleNeckStreak += 1;
          if (axleNeckStreak >= 2) break;
        }
      }
      // Step slightly past the innermost sidewall ring so sidewall triangle centroids stay inside the wheel.
      innerAbsX = Math.max(W * 0.18, innerAbsX - Math.min(0.006, fit.radius * 0.02));
    }

    const tireDiam = 2 * fit.radius;
    const tireWidth = maxAbsX - innerAbsX;
    if (
      tireDiam < H * 0.14 ||
      tireDiam > H * 0.78 ||
      tireDiam > L * 0.42 ||
      tireWidth < Math.max(W * 0.04, fit.radius * 0.18) ||
      tireWidth > Math.min(W * 0.38, tireDiam * 1.15)
    ) {
      return { cylinders: null, reason: `wheel-dimensions-out-of-range-${slot}` };
    }

    out[slot] = {
      slot,
      xSign,
      cy: fit.cy,
      cz: fit.cz,
      radius: fit.radius,
      innerAbsX,
      outerAbsX: maxAbsX,
    };
  }

  // 4. Strict 4-wheel layout symmetry, track width, wheelbase, radius & ground alignment checks.
  const FL = out.FL!;
  const FR = out.FR!;
  const RL = out.RL!;
  const RR = out.RR!;
  if (FL.cz >= vcz || FR.cz >= vcz || RL.cz <= vcz || RR.cz <= vcz) {
    return { cylinders: null, reason: "wheel-quadrant-mismatch" };
  }
  if (Math.abs(FL.cz - FR.cz) > L * 0.08) {
    return { cylinders: null, reason: "front-axle-z-asymmetry" };
  }
  if (Math.abs(RL.cz - RR.cz) > L * 0.08) {
    return { cylinders: null, reason: "rear-axle-z-asymmetry" };
  }
  const flCx = vcx - 0.5 * (FL.innerAbsX + FL.outerAbsX);
  const frCx = vcx + 0.5 * (FR.innerAbsX + FR.outerAbsX);
  const rlCx = vcx - 0.5 * (RL.innerAbsX + RL.outerAbsX);
  const rrCx = vcx + 0.5 * (RR.innerAbsX + RR.outerAbsX);
  if (
    Math.abs(Math.abs(flCx - vcx) - Math.abs(frCx - vcx)) > W * 0.10 ||
    Math.abs(Math.abs(rlCx - vcx) - Math.abs(rrCx - vcx)) > W * 0.10 ||
    Math.abs(FL.outerAbsX - FR.outerAbsX) > W * 0.08 ||
    Math.abs(RL.outerAbsX - RR.outerAbsX) > W * 0.08
  ) {
    return { cylinders: null, reason: "lateral-track-asymmetry" };
  }
  const frontTrack = frCx - flCx;
  const rearTrack = rrCx - rlCx;
  if (frontTrack < W * 0.42 || rearTrack < W * 0.42) {
    return { cylinders: null, reason: "track-width-too-narrow" };
  }
  const wheelbase = 0.5 * (RL.cz + RR.cz) - 0.5 * (FL.cz + FR.cz);
  if (wheelbase < L * 0.35 || wheelbase > L * 0.85) {
    return { cylinders: null, reason: "wheelbase-out-of-range" };
  }
  if (
    RL.cz - FL.cz <= (FL.radius + RL.radius) * 1.08 ||
    RR.cz - FR.cz <= (FR.radius + RR.radius) * 1.08
  ) {
    return { cylinders: null, reason: "overlapping-wheel-cylinders" };
  }
  if (
    Math.abs(FL.radius - FR.radius) / Math.max(FL.radius, FR.radius) > 0.12 ||
    Math.abs(RL.radius - RR.radius) / Math.max(RL.radius, RR.radius) > 0.12
  ) {
    return { cylinders: null, reason: "axle-radius-mismatch" };
  }
  const frontR = 0.5 * (FL.radius + FR.radius);
  const rearR = 0.5 * (RL.radius + RR.radius);
  if (frontR / rearR < 0.65 || frontR / rearR > 1.45) {
    return { cylinders: null, reason: "front-rear-radius-ratio-out-of-range" };
  }
  const minYs = [FL.cy - FL.radius, FR.cy - FR.radius, RL.cy - RL.radius, RR.cy - RR.radius];
  const maxMinY = Math.max(...minYs);
  const minMinY = Math.min(...minYs);
  if (maxMinY > vehicleBox.min[1] + H * 0.15 || maxMinY - minMinY > Math.max(H * 0.08, 0.05)) {
    return { cylinders: null, reason: "wheel-ground-alignment-mismatch" };
  }

  return { cylinders: { FL, FR, RL, RR } };
}

/**
 * Separates fused single-mesh open-wheel vehicles (karts, formula cars, buggies) by fitting
 * exact outer-tire circles in the YZ plane, isolating wheel triangles strictly via cylindrical
 * containment (never slicing sidepods, front wings, or fenders), recentering every wheel pivot
 * on its true outer-tire circle center, and mathematically verifying circularity & zero wobble.
 */
export async function separateFusedOpenWheelsCylindrical(
  inputBytes: Uint8Array,
  options: SeparateFusedOpenWheelsOptions = {},
): Promise<SeparateFusedOpenWheelsResult> {
  options.signal?.throwIfAborted();
  const inputBuf = Buffer.isBuffer(inputBytes)
    ? inputBytes
    : Buffer.from(inputBytes.buffer, inputBytes.byteOffset, inputBytes.byteLength);
  const inputSha256 = sha256Hex(inputBuf);
  const inputDracoCoverage = inspectGlbDracoCoverage(inputBuf);
  const inputHasDraco = inputDracoCoverage.compressedPrimitives > 0;
  const wantDraco = options.draco ?? inputHasDraco;
  const inputTextures = inspectGlbTextureAudit(inputBuf);

  const rawExtAudit = inspectGlbPrimitiveExtensions(inputBuf);
  if (rawExtAudit.unsupportedExtension && rawExtAudit.reason) {
    const rawReport = await inspectGlbBufferAsync(inputBuf, options.signal ? { signal: options.signal } : {});
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromBounds(rawReport.bounds, inputSha256, rawExtAudit.reason),
      inputTriangles: rawReport.triangleCount,
      outputTriangles: rawReport.triangleCount,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: rawExtAudit.reason,
    };
  }

  const { io, dracoEncoder } = await createConfiguredNodeIO(wantDraco);
  options.signal?.throwIfAborted();
  const doc = await readOptimizationDocument(io, inputBuf);
  validateOptimizationGeometry(doc);

  const inputTriangles = countDocumentTriangles(doc);
  const hasDeformation =
    doc.getRoot().listSkins().length > 0 ||
    doc.getRoot().listAnimations().length > 0 ||
    doc.getRoot().listMeshes().some((m) =>
      m.listPrimitives().some((p) =>
        p.listTargets().length > 0 || p.listSemantics().some((s) => /^(?:JOINTS|WEIGHTS)_\d+$/.test(s)),
      ),
    );
  if (hasDeformation) {
    return {
      status: "skipped-deforming",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "deforming-or-animated-vehicle"),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: "deforming-or-animated-vehicle",
    };
  }

  const scene = doc.getRoot().getDefaultScene() ?? doc.getRoot().listScenes()[0];
  if (!scene || doc.getRoot().listScenes().length > 1) {
    const reason = scene ? "multiple-scenes" : "empty-scene";
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, reason),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason,
    };
  }

  const inputRawDoc = readGlbDocument(inputBuf).doc;
  const { refs, vehicleBox } = collectScenePrimitives(scene);
  const unsupportedPrimExt = findUnsupportedPrimitiveExtension(inputRawDoc, refs);
  if (unsupportedPrimExt) {
    const extReason = `unsupported-primitive-extension:${unsupportedPrimExt}`;
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, extReason),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: extReason,
    };
  }
  const [W, H, L] = boxSize(vehicleBox);
  if (!Number.isFinite(W) || Math.min(W, H, L) <= 1e-4) {
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "degenerate-bounds"),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: "degenerate-bounds",
    };
  }
  const [vcx] = boxCenter(vehicleBox);
  const { cylinders, reason: detectReason } = detectFourOpenWheelCylinders(
    refs,
    vehicleBox,
    options.innerAbsXOverrides,
    options.signal,
  );
  if (!cylinders) {
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, detectReason ?? "open-wheel-cylinder-fit-failed"),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: detectReason ?? "open-wheel-cylinder-fit-failed",
    };
  }

  const radialMarginRatio = options.radialMarginRatio ?? 0.035;
  const slots = ["FL", "FR", "RL", "RR"] as const;
  const perRefBodyTris = new Map<number, number[]>();
  const perSlotRefTris: Record<"FL" | "FR" | "RL" | "RR", Map<number, number[]>> = {
    FL: new Map(),
    FR: new Map(),
    RL: new Map(),
    RR: new Map(),
  };
  const perSlotPts: Record<"FL" | "FR" | "RL" | "RR", number[]> = {
    FL: [],
    FR: [],
    RL: [],
    RR: [],
  };
  const perSlotBox: Record<"FL" | "FR" | "RL" | "RR", Aabb3> = {
    FL: emptyBox(),
    FR: emptyBox(),
    RL: emptyBox(),
    RR: emptyBox(),
  };
  const perSlotTriCount: Record<"FL" | "FR" | "RL" | "RR", number> = { FL: 0, FR: 0, RL: 0, RR: 0 };
  const radialStraddleCount: Record<"FL" | "FR" | "RL" | "RR", number> = { FL: 0, FR: 0, RL: 0, RR: 0 };
  let bodyTriCount = 0;
  const chassisBox = emptyBox();

  for (const ref of refs) {
    const wp = ref.worldPositions;
    const indices = ref.indices;
    for (let t = 0; t < ref.triCount; t++) {
      const i0 = indices[t * 3]!;
      const i1 = indices[t * 3 + 1]!;
      const i2 = indices[t * 3 + 2]!;
      const x0 = wp[i0 * 3]!, y0 = wp[i0 * 3 + 1]!, z0 = wp[i0 * 3 + 2]!;
      const x1 = wp[i1 * 3]!, y1 = wp[i1 * 3 + 1]!, z1 = wp[i1 * 3 + 2]!;
      const x2 = wp[i2 * 3]!, y2 = wp[i2 * 3 + 1]!, z2 = wp[i2 * 3 + 2]!;
      const mx = (x0 + x1 + x2) / 3;
      const my = (y0 + y1 + y2) / 3;
      const mz = (z0 + z1 + z2) / 3;

      let matchedSlot: "FL" | "FR" | "RL" | "RR" | null = null;
      for (const slot of slots) {
        const cyl = cylinders[slot];
        const lm = (mx - vcx) * cyl.xSign;
        if (lm < cyl.innerAbsX) continue;
        const rMaxCentroid = cyl.radius * (1 + radialMarginRatio);
        const rMaxVert = cyl.radius * (1 + radialMarginRatio + 0.025);
        const r0 = Math.hypot(y0 - cyl.cy, z0 - cyl.cz);
        const r1 = Math.hypot(y1 - cyl.cy, z1 - cyl.cz);
        const r2 = Math.hypot(y2 - cyl.cy, z2 - cyl.cz);
        const minR = Math.min(r0, r1, r2);
        const maxR = Math.max(r0, r1, r2);
        if (
          lm > cyl.innerAbsX + 0.15 * (cyl.outerAbsX - cyl.innerAbsX) &&
          minR <= rMaxCentroid &&
          maxR > rMaxVert
        ) {
          radialStraddleCount[slot] += 1;
        }
        if (Math.hypot(my - cyl.cy, mz - cyl.cz) > rMaxCentroid) continue;
        if (maxR > rMaxVert) continue;
        matchedSlot = slot;
        break;
      }

      if (matchedSlot) {
        let arr = perSlotRefTris[matchedSlot].get(ref.refId);
        if (!arr) {
          arr = [];
          perSlotRefTris[matchedSlot].set(ref.refId, arr);
        }
        arr.push(t);
        perSlotTriCount[matchedSlot] += 1;
        const box = perSlotBox[matchedSlot];
        expandBox(box, x0, y0, z0);
        expandBox(box, x1, y1, z1);
        expandBox(box, x2, y2, z2);
        perSlotPts[matchedSlot].push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
      } else {
        let arr = perRefBodyTris.get(ref.refId);
        if (!arr) {
          arr = [];
          perRefBodyTris.set(ref.refId, arr);
        }
        arr.push(t);
        bodyTriCount += 1;
        expandBox(chassisBox, x0, y0, z0);
        expandBox(chassisBox, x1, y1, z1);
        expandBox(chassisBox, x2, y2, z2);
      }
    }
  }

  // Helper to build a fast spatial vertex lookup for a set of triangles.
  const buildBodyVertexLookup = () => {
    const seamEps = Math.max(1e-4, Math.min(W, H, L) * 5e-4);
    const invSeamEps = 1 / seamEps;
    const seamEpsSq = seamEps * seamEps;
    const minWheelInnerX = Math.min(
      cylinders.FL.innerAbsX,
      cylinders.FR.innerAbsX,
      cylinders.RL.innerAbsX,
      cylinders.RR.innerAbsX,
    );
    const vertKeysByRef = new Map<number, Set<number>>();
    const seamGrid = new Map<string, number[]>();
    for (const [refId, tris] of perRefBodyTris) {
      const ref = refs[refId]!;
      const wp = ref.worldPositions;
      const idx = ref.indices;
      const seenVerts = new Set<number>();
      vertKeysByRef.set(refId, seenVerts);
      for (let ti = 0; ti < tris.length; ti++) {
        const t = tris[ti]!;
        for (let k = 0; k < 3; k++) {
          const vi = idx[t * 3 + k]!;
          if (seenVerts.has(vi)) continue;
          seenVerts.add(vi);
          const wx = wp[vi * 3]!;
          if (Math.abs(wx - vcx) < minWheelInnerX - seamEps * 2) continue;
          const wy = wp[vi * 3 + 1]!;
          const wz = wp[vi * 3 + 2]!;
          const cellKey = `${Math.round(wx * invSeamEps)},${Math.round(wy * invSeamEps)},${Math.round(wz * invSeamEps)}`;
          let bucket = seamGrid.get(cellKey);
          if (!bucket) {
            bucket = [];
            seamGrid.set(cellKey, bucket);
          }
          bucket.push(wx, wy, wz);
        }
      }
    }
    const isSharedWithBody = (refId: number, vi: number, wx: number, wy: number, wz: number): boolean => {
      if (vertKeysByRef.get(refId)?.has(vi)) return true;
      const ix = Math.round(wx * invSeamEps);
      const iy = Math.round(wy * invSeamEps);
      const iz = Math.round(wz * invSeamEps);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const bucket = seamGrid.get(`${ix + dx},${iy + dy},${iz + dz}`);
            if (!bucket) continue;
            for (let j = 0; j < bucket.length; j += 3) {
              const ddx = wx - bucket[j]!;
              const ddy = wy - bucket[j + 1]!;
              const ddz = wz - bucket[j + 2]!;
              if (ddx * ddx + ddy * ddy + ddz * ddz <= seamEpsSq) return true;
            }
          }
        }
      }
      return false;
    };
    return { seamEps, invSeamEps, seamEpsSq, isSharedWithBody };
  };

  // Per-wheel connected-component classification:
  // - Keep the primary tire component plus legitimate concentric multi-material alloy rims, spokes,
  //   hubs, and brake rotors contained inside the tire's radial & lateral envelope (not welded to body).
  // - Return small peripheral debris, protruding fragments, or chassis-welded chunks back to chassis.
  // - Fail closed on large ambiguous unattached non-concentric subcomponents.
  options.signal?.throwIfAborted();
  const initialBodyLookup = buildBodyVertexLookup();
  for (const slot of slots) {
    const cyl = cylinders[slot];
    const slotMap = perSlotRefTris[slot];
    const allSlotTris: Array<{ refId: number; triIndex: number }> = [];
    for (const [refId, tris] of slotMap) {
      for (const triIndex of tris) allSlotTris.push({ refId, triIndex });
    }
    if (allSlotTris.length < 12) continue;

    const pruneEps = Math.max(1e-5, cyl.radius * 5e-4);
    const invPruneEps = 1 / pruneEps;
    const cellToId = new Map<string, number>();
    const cellX: number[] = [];
    const cellY: number[] = [];
    const cellZ: number[] = [];
    const triCells = new Int32Array(allSlotTris.length * 3);

    for (let ti = 0; ti < allSlotTris.length; ti++) {
      const { refId, triIndex } = allSlotTris[ti]!;
      const ref = refs[refId]!;
      const wp = ref.worldPositions;
      const idx = ref.indices;
      for (let k = 0; k < 3; k++) {
        const vi = idx[triIndex * 3 + k]!;
        const x = wp[vi * 3]!;
        const y = wp[vi * 3 + 1]!;
        const z = wp[vi * 3 + 2]!;
        const key = `${Math.round(x * invPruneEps)},${Math.round(y * invPruneEps)},${Math.round(z * invPruneEps)}`;
        let cid = cellToId.get(key);
        if (cid === undefined) {
          cid = cellX.length;
          cellToId.set(key, cid);
          cellX.push(x);
          cellY.push(y);
          cellZ.push(z);
        }
        triCells[ti * 3 + k] = cid;
      }
    }

    const uf = new UnionFind(cellX.length);
    for (let ti = 0; ti < allSlotTris.length; ti++) {
      const c0 = triCells[ti * 3]!;
      const c1 = triCells[ti * 3 + 1]!;
      const c2 = triCells[ti * 3 + 2]!;
      uf.union(c0, c1);
      uf.union(c1, c2);
    }

    interface WheelCompStat {
      count: number;
      maxR: number;
      minLX: number;
      maxLX: number;
      minY: number;
      maxY: number;
      minZ: number;
      maxZ: number;
      sumY: number;
      sumZ: number;
      vertSamples: number;
      sectors12: number;
      quadrants4: number;
      hasNonAxleBodyWeld: boolean;
      seenCells: Set<number>;
    }
    const wheelWidthEst = Math.max(1e-4, cyl.outerAbsX - cyl.innerAbsX);
    const compStats = new Map<number, WheelCompStat>();
    for (let ti = 0; ti < allSlotTris.length; ti++) {
      const { refId, triIndex } = allSlotTris[ti]!;
      const ref = refs[refId]!;
      const idx = ref.indices;
      const root = uf.find(triCells[ti * 3]!);
      let st = compStats.get(root);
      if (!st) {
        st = {
          count: 0,
          maxR: 0,
          minLX: Infinity,
          maxLX: -Infinity,
          minY: Infinity,
          maxY: -Infinity,
          minZ: Infinity,
          maxZ: -Infinity,
          sumY: 0,
          sumZ: 0,
          vertSamples: 0,
          sectors12: 0,
          quadrants4: 0,
          hasNonAxleBodyWeld: false,
          seenCells: new Set<number>(),
        };
        compStats.set(root, st);
      }
      st.count += 1;
      for (let k = 0; k < 3; k++) {
        const cid = triCells[ti * 3 + k]!;
        const vi = idx[triIndex * 3 + k]!;
        const x = cellX[cid]!;
        const y = cellY[cid]!;
        const z = cellZ[cid]!;
        const lx = (x - vcx) * cyl.xSign;
        const dy = y - cyl.cy;
        const dz = z - cyl.cz;
        const r = Math.hypot(dy, dz);
        if (!st.hasNonAxleBodyWeld && initialBodyLookup.isSharedWithBody(refId, vi, x, y, z)) {
          const rRatio = r / Math.max(cyl.radius, 1e-5);
          const xFrac = (lx - cyl.innerAbsX) / wheelWidthEst;
          if (rRatio > 0.38 || xFrac > 0.55) st.hasNonAxleBodyWeld = true;
        }
        if (st.seenCells.has(cid)) continue;
        st.seenCells.add(cid);
        if (r > st.maxR) st.maxR = r;
        if (lx < st.minLX) st.minLX = lx;
        if (lx > st.maxLX) st.maxLX = lx;
        if (y < st.minY) st.minY = y;
        if (y > st.maxY) st.maxY = y;
        if (z < st.minZ) st.minZ = z;
        if (z > st.maxZ) st.maxZ = z;
        st.sumY += y;
        st.sumZ += z;
        st.vertSamples += 1;
        if (r >= cyl.radius * 0.12) {
          let ang = Math.atan2(dy, dz);
          if (ang < 0) ang += Math.PI * 2;
          const sec = Math.min(11, Math.floor((ang / (Math.PI * 2)) * 12));
          st.sectors12 |= 1 << sec;
          const quad = Math.min(3, Math.floor((ang / (Math.PI * 2)) * 4));
          st.quadrants4 |= 1 << quad;
        }
      }
    }

    const popcount = (mask: number): number => {
      let c = 0;
      let m = mask;
      while (m) {
        c += m & 1;
        m >>>= 1;
      }
      return c;
    };

    if (compStats.size > 1) {
      let primaryRoot = -1;
      let primaryScore = -1;
      for (const [root, st] of compStats) {
        const isTireShell = st.maxR >= cyl.radius * 0.82 && popcount(st.sectors12) >= 7;
        const score = (isTireShell ? 1_000_000_000 : 0) + st.count;
        if (score > primaryScore) {
          primaryScore = score;
          primaryRoot = root;
        }
      }
      const primary = compStats.get(primaryRoot)!;
      const keepRoots = new Set<number>([primaryRoot]);
      const innerLXMargin = Math.min(0.015, cyl.radius * 0.05);

      for (const [root, st] of compStats) {
        if (root === primaryRoot) continue;
        const bboxCy = 0.5 * (st.minY + st.maxY);
        const bboxCz = 0.5 * (st.minZ + st.maxZ);
        const bboxOffset = Math.hypot(bboxCy - cyl.cy, bboxCz - cyl.cz);
        const meanCy = st.vertSamples > 0 ? st.sumY / st.vertSamples : bboxCy;
        const meanCz = st.vertSamples > 0 ? st.sumZ / st.vertSamples : bboxCz;
        const meanOffset = Math.hypot(meanCy - cyl.cy, meanCz - cyl.cz);
        const secCount = popcount(st.sectors12);
        const quadCount = popcount(st.quadrants4);
        const outerLXTol = st.maxR > cyl.radius * 0.65 ? 2e-4 : Math.min(0.005, cyl.radius * 0.015);
        const laterallyContained =
          st.minLX >= primary.minLX - innerLXMargin &&
          st.maxLX <= primary.maxLX + outerLXTol;
        const radiallyContained = st.maxR <= Math.min(cyl.radius * 0.96, primary.maxR * 0.99);
        const concentricAndBalanced =
          bboxOffset <= cyl.radius * 0.22 &&
          meanOffset <= cyl.radius * 0.26 &&
          (st.maxR <= cyl.radius * 0.40 || (quadCount >= 3 && secCount >= 5));

        if (!st.hasNonAxleBodyWeld && laterallyContained && radiallyContained && concentricAndBalanced) {
          // Legitimate concentric alloy rim / spokes / hub / rotor component belonging to the wheel.
          keepRoots.add(root);
          continue;
        }

        const protrudesLaterally =
          st.maxLX > primary.maxLX + 2e-4 ||
          st.minLX < primary.minLX - innerLXMargin;
        const isSmallPeripheralDebris =
          st.count <= Math.max(48, Math.floor(primary.count * 0.06)) &&
          (secCount <= 4 || meanOffset > cyl.radius * 0.35 || st.maxR > cyl.radius * 0.96);

        if (st.hasNonAxleBodyWeld || protrudesLaterally || isSmallPeripheralDebris) {
          // Safely return chassis-welded, protruding, or tiny off-axis debris back to the chassis bucket.
          continue;
        }

        // Large unattached non-concentric subcomponent inside the wheel cylinder: fail closed!
        return {
          status: "rejected-geometry",
          separated: false,
          bytes: inputBuf,
          wheelNodes: [],
          wheelNodeIndices: [],
          wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `ambiguous-wheel-subcomponent-${slot}`),
          inputTriangles,
          outputTriangles: inputTriangles,
          texturesPreserved: true,
          maxSurfaceDeviation: 0,
          dracoCoverage: inputDracoCoverage,
          reason: `ambiguous-wheel-subcomponent-${slot}`,
        };
      }

      if (keepRoots.size < compStats.size) {
        const nextSlotMap = new Map<number, number[]>();
        const nextPts: number[] = [];
        const nextBox = emptyBox();
        let nextTriCount = 0;
        for (let ti = 0; ti < allSlotTris.length; ti++) {
          const { refId, triIndex } = allSlotTris[ti]!;
          const ref = refs[refId]!;
          const wp = ref.worldPositions;
          const idx = ref.indices;
          const i0 = idx[triIndex * 3]!;
          const i1 = idx[triIndex * 3 + 1]!;
          const i2 = idx[triIndex * 3 + 2]!;
          const x0 = wp[i0 * 3]!, y0 = wp[i0 * 3 + 1]!, z0 = wp[i0 * 3 + 2]!;
          const x1 = wp[i1 * 3]!, y1 = wp[i1 * 3 + 1]!, z1 = wp[i1 * 3 + 2]!;
          const x2 = wp[i2 * 3]!, y2 = wp[i2 * 3 + 1]!, z2 = wp[i2 * 3 + 2]!;
          const root = uf.find(triCells[ti * 3]!);
          if (keepRoots.has(root)) {
            let arr = nextSlotMap.get(refId);
            if (!arr) {
              arr = [];
              nextSlotMap.set(refId, arr);
            }
            arr.push(triIndex);
            nextTriCount += 1;
            expandBox(nextBox, x0, y0, z0);
            expandBox(nextBox, x1, y1, z1);
            expandBox(nextBox, x2, y2, z2);
            nextPts.push(x0, y0, z0, x1, y1, z1, x2, y2, z2);
          } else {
            let bodyArr = perRefBodyTris.get(refId);
            if (!bodyArr) {
              bodyArr = [];
              perRefBodyTris.set(refId, bodyArr);
            }
            bodyArr.push(triIndex);
            bodyTriCount += 1;
            expandBox(chassisBox, x0, y0, z0);
            expandBox(chassisBox, x1, y1, z1);
            expandBox(chassisBox, x2, y2, z2);
          }
        }
        perSlotRefTris[slot] = nextSlotMap;
        perSlotPts[slot] = nextPts;
        perSlotBox[slot] = nextBox;
        perSlotTriCount[slot] = nextTriCount;
      }
    }
  }

  // Remaining chassis must be non-empty, non-degenerate, and span across the vehicle centerline.
  const [chW, chH, chL] = boxSize(chassisBox);
  if (
    bodyTriCount < 12 ||
    !Number.isFinite(chassisBox.min[0]) ||
    chassisBox.min[0] >= vcx ||
    chassisBox.max[0] <= vcx ||
    Math.min(chW, chH, chL) <= 1e-3
  ) {
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "empty-or-degenerate-chassis"),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: 0,
      dracoCoverage: inputDracoCoverage,
      reason: "empty-or-degenerate-chassis",
    };
  }

  // Post-bucketing outer-wheel shell occlusion gate: compare every remaining chassis triangle against
  // each bucketed wheel's OWN actual outer surface X depth per disk ray (prevents flat circular caps
  // or outer wheel covers from raising input outerAbsX to evade pre-bucketing ray checks).
  options.signal?.throwIfAborted();
  for (const slot of slots) {
    const cyl = cylinders[slot];
    const box = perSlotBox[slot];
    if (!Number.isFinite(box.min[0])) continue;
    const wheelMinLX = cyl.xSign > 0 ? box.min[0] - vcx : vcx - box.max[0];
    const wheelMaxLX = cyl.xSign > 0 ? box.max[0] - vcx : vcx - box.min[0];
    const wheelW = Math.max(1e-4, wheelMaxLX - wheelMinLX);
    const wheelMidLX = 0.5 * (wheelMinLX + wheelMaxLX);

    // 17 rays across the wheel's projected YZ disk: center + 8 at 0.42R + 8 at 0.74R.
    const rayY = new Float64Array(17);
    const rayZ = new Float64Array(17);
    const wheelRayLX = new Float64Array(17).fill(-Infinity);
    const rayOccluded = new Uint8Array(17);
    rayY[0] = cyl.cy;
    rayZ[0] = cyl.cz;
    for (let k = 0; k < 8; k++) {
      const ang = (k / 8) * Math.PI * 2;
      const s = Math.sin(ang);
      const c = Math.cos(ang);
      rayY[1 + k] = cyl.cy + s * cyl.radius * 0.42;
      rayZ[1 + k] = cyl.cz + c * cyl.radius * 0.42;
      rayY[9 + k] = cyl.cy + s * cyl.radius * 0.74;
      rayZ[9 + k] = cyl.cz + c * cyl.radius * 0.74;
    }
    const diskMinY = cyl.cy - cyl.radius * 0.80;
    const diskMaxY = cyl.cy + cyl.radius * 0.80;
    const diskMinZ = cyl.cz - cyl.radius * 0.80;
    const diskMaxZ = cyl.cz + cyl.radius * 0.80;

    // 1. Sample the bucketed wheel's actual outer surface depth at each ray.
    for (const [refId, tris] of perSlotRefTris[slot]) {
      const ref = refs[refId]!;
      const wp = ref.worldPositions;
      const idx = ref.indices;
      for (let ti = 0; ti < tris.length; ti++) {
        const t = tris[ti]!;
        const i0 = idx[t * 3]!, i1 = idx[t * 3 + 1]!, i2 = idx[t * 3 + 2]!;
        const y0 = wp[i0 * 3 + 1]!, z0 = wp[i0 * 3 + 2]!;
        const y1 = wp[i1 * 3 + 1]!, z1 = wp[i1 * 3 + 2]!;
        const y2 = wp[i2 * 3 + 1]!, z2 = wp[i2 * 3 + 2]!;
        const triMinY = Math.min(y0, y1, y2), triMaxY = Math.max(y0, y1, y2);
        if (triMaxY < diskMinY || triMinY > diskMaxY) continue;
        const triMinZ = Math.min(z0, z1, z2), triMaxZ = Math.max(z0, z1, z2);
        if (triMaxZ < diskMinZ || triMinZ > diskMaxZ) continue;
        const lx0 = (wp[i0 * 3]! - vcx) * cyl.xSign;
        const lx1 = (wp[i1 * 3]! - vcx) * cyl.xSign;
        const lx2 = (wp[i2 * 3]! - vcx) * cyl.xSign;
        for (let k = 0; k < 17; k++) {
          const sy = rayY[k]!, sz = rayZ[k]!;
          if (sy < triMinY || sy > triMaxY || sz < triMinZ || sz > triMaxZ) continue;
          const hitLX = pointInTriangle2DWithInterp(sy, sz, y0, z0, y1, z1, y2, z2, lx0, lx1, lx2);
          if (hitLX !== null && hitLX > wheelRayLX[k]!) wheelRayLX[k] = hitLX;
        }
      }
    }

    // 2. Reject if remaining stationary chassis triangles lie laterally outside the wheel's outer face.
    const outerHalfThreshold = wheelMidLX + 0.15 * wheelW;
    const hollowOuterThreshold = wheelMaxLX - 0.15 * wheelW;
    for (const [refId, tris] of perRefBodyTris) {
      const ref = refs[refId]!;
      const wp = ref.worldPositions;
      const idx = ref.indices;
      for (let ti = 0; ti < tris.length; ti++) {
        const t = tris[ti]!;
        const i0 = idx[t * 3]!, i1 = idx[t * 3 + 1]!, i2 = idx[t * 3 + 2]!;
        const lx0 = (wp[i0 * 3]! - vcx) * cyl.xSign;
        const lx1 = (wp[i1 * 3]! - vcx) * cyl.xSign;
        const lx2 = (wp[i2 * 3]! - vcx) * cyl.xSign;
        if (Math.max(lx0, lx1, lx2) <= outerHalfThreshold) continue;
        const y0 = wp[i0 * 3 + 1]!, z0 = wp[i0 * 3 + 2]!;
        const y1 = wp[i1 * 3 + 1]!, z1 = wp[i1 * 3 + 2]!;
        const y2 = wp[i2 * 3 + 1]!, z2 = wp[i2 * 3 + 2]!;
        const triMinY = Math.min(y0, y1, y2), triMaxY = Math.max(y0, y1, y2);
        if (triMaxY < diskMinY || triMinY > diskMaxY) continue;
        const triMinZ = Math.min(z0, z1, z2), triMaxZ = Math.max(z0, z1, z2);
        if (triMaxZ < diskMinZ || triMinZ > diskMaxZ) continue;
        for (let k = 0; k < 17; k++) {
          if (rayOccluded[k]) continue;
          const sy = rayY[k]!, sz = rayZ[k]!;
          if (sy < triMinY || sy > triMaxY || sz < triMinZ || sz > triMaxZ) continue;
          const hitLX = pointInTriangle2DWithInterp(sy, sz, y0, z0, y1, z1, y2, z2, lx0, lx1, lx2);
          if (hitLX === null || hitLX <= outerHalfThreshold) continue;
          const wLX = wheelRayLX[k]!;
          if (wLX > -Infinity ? hitLX >= wLX - 5e-4 : hitLX >= hollowOuterThreshold) {
            rayOccluded[k] = 1;
          }
        }
      }
    }

    let occludedCount = 0;
    for (let k = 0; k < 17; k++) occludedCount += rayOccluded[k]!;
    if (occludedCount >= 2) {
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `outer-wheel-occluded-by-shell-${slot}`),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: 0,
        dracoCoverage: inputDracoCoverage,
        reason: `outer-wheel-occluded-by-shell-${slot}`,
      };
    }
  }

  // Post-bucketing structural narrow-axle weld-seam gate:
  // Verify EVERY shared vertex between remaining chassis and each wheel lies strictly inside
  // the inner narrow axle neck (r <= 0.38R, xFrac <= 0.55), clusters concentrically around the
  // wheel axis (centroid offset <= 0.22R), and has no incident stationary chassis triangles
  // extending radially outside the axle corridor inside the wheel lateral zone.
  options.signal?.throwIfAborted();
  const finalBodyLookup = buildBodyVertexLookup();
  const slotSeamMaxR: Record<"FL" | "FR" | "RL" | "RR", number> = { FL: 0, FR: 0, RL: 0, RR: 0 };
  const slotSeamWorldPoints: Record<"FL" | "FR" | "RL" | "RR", number[]> = { FL: [], FR: [], RL: [], RR: [] };

  for (const slot of slots) {
    const cyl = cylinders[slot];
    const box = perSlotBox[slot];
    if (!Number.isFinite(box.min[0])) continue;
    const wheelWidth = Math.max(1e-4, cyl.outerAbsX - cyl.innerAbsX);
    const seamPts = slotSeamWorldPoints[slot];
    const seamCellSeen = new Set<string>();
    const seamGrid = new Map<string, number[]>();
    let seamSumY = 0;
    let seamSumZ = 0;
    let seamUniqueCount = 0;

    for (const [refId, tris] of perSlotRefTris[slot]) {
      const ref = refs[refId]!;
      const wp = ref.worldPositions;
      const idx = ref.indices;
      const checkedVerts = new Set<number>();
      for (let ti = 0; ti < tris.length; ti++) {
        const t = tris[ti]!;
        for (let k = 0; k < 3; k++) {
          const vi = idx[t * 3 + k]!;
          if (checkedVerts.has(vi)) continue;
          checkedVerts.add(vi);
          const wx = wp[vi * 3]!;
          const wy = wp[vi * 3 + 1]!;
          const wz = wp[vi * 3 + 2]!;
          if (!finalBodyLookup.isSharedWithBody(refId, vi, wx, wy, wz)) continue;
          const r = Math.hypot(wy - cyl.cy, wz - cyl.cz);
          const rRatio = r / Math.max(cyl.radius, 1e-5);
          const xFrac = ((wx - vcx) * cyl.xSign - cyl.innerAbsX) / wheelWidth;
          if (rRatio > 0.38 || xFrac > 0.55) {
            return {
              status: "rejected-geometry",
              separated: false,
              bytes: inputBuf,
              wheelNodes: [],
              wheelNodeIndices: [],
              wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `non-axle-wheel-weld-seam-${slot}`),
              inputTriangles,
              outputTriangles: inputTriangles,
              texturesPreserved: true,
              maxSurfaceDeviation: 0,
              dracoCoverage: inputDracoCoverage,
              reason: `non-axle-wheel-weld-seam-${slot}`,
            };
          }
          if (r > slotSeamMaxR[slot]) slotSeamMaxR[slot] = r;
          const key = `${Math.round(wx * finalBodyLookup.invSeamEps)},${Math.round(wy * finalBodyLookup.invSeamEps)},${Math.round(wz * finalBodyLookup.invSeamEps)}`;
          if (!seamCellSeen.has(key)) {
            seamCellSeen.add(key);
            seamPts.push(wx, wy, wz);
            seamSumY += wy;
            seamSumZ += wz;
            seamUniqueCount += 1;
            let b = seamGrid.get(key);
            if (!b) {
              b = [];
              seamGrid.set(key, b);
            }
            b.push(wx, wy, wz);
          }
        }
      }
    }

    if (seamUniqueCount >= 2) {
      const seamMeanY = seamSumY / seamUniqueCount;
      const seamMeanZ = seamSumZ / seamUniqueCount;
      if (Math.hypot(seamMeanY - cyl.cy, seamMeanZ - cyl.cz) > cyl.radius * 0.22) {
        return {
          status: "rejected-geometry",
          separated: false,
          bytes: inputBuf,
          wheelNodes: [],
          wheelNodeIndices: [],
          wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `non-axle-wheel-weld-seam-${slot}`),
          inputTriangles,
          outputTriangles: inputTriangles,
          texturesPreserved: true,
          maxSurfaceDeviation: 0,
          dracoCoverage: inputDracoCoverage,
          reason: `non-axle-wheel-weld-seam-${slot}`,
        };
      }
    }

    if (seamUniqueCount > 0) {
      const isWheelSeamPoint = (wx: number, wy: number, wz: number): boolean => {
        const ix = Math.round(wx * finalBodyLookup.invSeamEps);
        const iy = Math.round(wy * finalBodyLookup.invSeamEps);
        const iz = Math.round(wz * finalBodyLookup.invSeamEps);
        for (let dx = -1; dx <= 1; dx++) {
          for (let dy = -1; dy <= 1; dy++) {
            for (let dz = -1; dz <= 1; dz++) {
              const bucket = seamGrid.get(`${ix + dx},${iy + dy},${iz + dz}`);
              if (!bucket) continue;
              for (let j = 0; j < bucket.length; j += 3) {
                const ddx = wx - bucket[j]!;
                const ddy = wy - bucket[j + 1]!;
                const ddz = wz - bucket[j + 2]!;
                if (ddx * ddx + ddy * ddy + ddz * ddz <= finalBodyLookup.seamEpsSq) return true;
              }
            }
          }
        }
        return false;
      };
      const lateralZoneMinLX = cyl.innerAbsX - Math.min(0.05, wheelWidth * 0.20);
      for (const [refId, tris] of perRefBodyTris) {
        const ref = refs[refId]!;
        const wp = ref.worldPositions;
        const idx = ref.indices;
        for (let ti = 0; ti < tris.length; ti++) {
          const t = tris[ti]!;
          const i0 = idx[t * 3]!, i1 = idx[t * 3 + 1]!, i2 = idx[t * 3 + 2]!;
          const x0 = wp[i0 * 3]!, y0 = wp[i0 * 3 + 1]!, z0 = wp[i0 * 3 + 2]!;
          const x1 = wp[i1 * 3]!, y1 = wp[i1 * 3 + 1]!, z1 = wp[i1 * 3 + 2]!;
          const x2 = wp[i2 * 3]!, y2 = wp[i2 * 3 + 1]!, z2 = wp[i2 * 3 + 2]!;
          const minTriLX = Math.min(
            (x0 - vcx) * cyl.xSign,
            (x1 - vcx) * cyl.xSign,
            (x2 - vcx) * cyl.xSign,
          );
          if (minTriLX < lateralZoneMinLX) continue;
          const touchesSeam =
            isWheelSeamPoint(x0, y0, z0) ||
            isWheelSeamPoint(x1, y1, z1) ||
            isWheelSeamPoint(x2, y2, z2);
          if (!touchesSeam) continue;
          const maxTriR = Math.max(
            Math.hypot(y0 - cyl.cy, z0 - cyl.cz),
            Math.hypot(y1 - cyl.cy, z1 - cyl.cz),
            Math.hypot(y2 - cyl.cy, z2 - cyl.cz),
          );
          if (maxTriR > cyl.radius * 0.45) {
            return {
              status: "rejected-geometry",
              separated: false,
              bytes: inputBuf,
              wheelNodes: [],
              wheelNodeIndices: [],
              wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `non-axle-wheel-weld-seam-${slot}`),
              inputTriangles,
              outputTriangles: inputTriangles,
              texturesPreserved: true,
              maxSurfaceDeviation: 0,
              dracoCoverage: inputDracoCoverage,
              reason: `non-axle-wheel-weld-seam-${slot}`,
            };
          }
        }
      }
    }
  }

  // Compute exact wheel pivots (lateral X center + fitted outer-tire circle YZ center) and verify invariants!
  const maxAspectDelta = options.maxAspectDelta ?? 0.05;
  const maxCenterOffset = options.maxCenterOffsetMeters ?? 0.005;
  const maxSpinDrift = options.maxSpinDriftMeters ?? 0.01;
  const wheelPivots: Record<"FL" | "FR" | "RL" | "RR", Vec3> = {} as Record<"FL" | "FR" | "RL" | "RR", Vec3>;
  const wheelRadialDeforms: Partial<Record<"FL" | "FR" | "RL" | "RR", WheelRadialDeformSpec>> = {};
  const wheelMetrics: Partial<Record<"FL" | "FR" | "RL" | "RR", WheelSpinEccentricityReport>> = {};
  let didAnyCircularize = false;

  for (const slot of slots) {
    const pts = perSlotPts[slot];
    const box = perSlotBox[slot];
    const cyl = cylinders[slot];
    if (
      pts.length < 36 ||
      !Number.isFinite(box.min[0]) ||
      box.max[0] - box.min[0] < Math.max(W * 0.04, cyl.radius * 0.18)
    ) {
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `empty-wheel-bucket-${slot}`),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: 0,
        dracoCoverage: inputDracoCoverage,
        reason: `empty-wheel-bucket-${slot}`,
      };
    }
    if (radialStraddleCount[slot] > Math.max(4, Math.floor(perSlotTriCount[slot] * 0.05))) {
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `radial-boundary-cut-violation-${slot}`),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: 0,
        dracoCoverage: inputDracoCoverage,
        reason: `radial-boundary-cut-violation-${slot}`,
      };
    }
    const finalFit = fitOuterTireCircleYZ(pts, {
      initialCenter: [cyl.cy, cyl.cz],
    });
    if (
      !finalFit.valid ||
      finalFit.populatedSectors < 18 ||
      finalFit.maxRadialError / Math.max(finalFit.radius, 1e-5) >= maxAspectDelta
    ) {
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `wheel-circle-fit-failed-${slot}`),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: 0,
        dracoCoverage: inputDracoCoverage,
        reason: `wheel-circle-fit-failed-${slot}`,
      };
    }
    const pivot: Vec3 = [
      (box.min[0] + box.max[0]) * 0.5,
      finalFit.cy,
      finalFit.cz,
    ];
    let evalPts = pts;
    const rawAspectDelta = finalFit.spanY > 1e-6 ? Math.abs(finalFit.spanY - finalFit.spanZ) / finalFit.spanY : 1;
    const rawCirc = evaluateCircularity(pts, pivot, boxSize(box));
    if (!rawCirc.valid || rawAspectDelta >= maxAspectDelta) {
      wheelMetrics[slot] = measureWheelSpinEccentricity(pts, pivot);
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `wheel-eccentricity-failed-${slot}`),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: 0,
        dracoCoverage: inputDracoCoverage,
        wheelMetrics,
        reason: `wheel-eccentricity-failed-${slot}`,
      };
    }
    if (options.circularizeTireAspect && rawAspectDelta > 0.004 && rawAspectDelta < maxAspectDelta) {
      const sy = Math.sqrt(finalFit.spanZ / finalFit.spanY);
      const sz = Math.sqrt(finalFit.spanY / finalFit.spanZ);
      const r0 = Math.max(
        slotSeamMaxR[slot] + Math.max(0.012, finalFit.radius * 0.08),
        finalFit.radius * 0.46,
      );
      const r1 = Math.max(
        r0 + Math.max(0.04, finalFit.radius * 0.20),
        finalFit.radius * 0.80,
      );
      const deformSpec: WheelRadialDeformSpec = {
        centerY: finalFit.cy,
        centerZ: finalFit.cz,
        ay: sy - 1,
        az: sz - 1,
        r0,
        r1,
      };
      wheelRadialDeforms[slot] = deformSpec;
      didAnyCircularize = true;
      const scaledPts = new Array<number>(pts.length);
      for (let i = 0; i < pts.length; i += 3) {
        const d = evaluateWheelRadialDeform(pts[i + 1]!, pts[i + 2]!, deformSpec);
        scaledPts[i] = pts[i]!;
        scaledPts[i + 1] = d.wyOut;
        scaledPts[i + 2] = d.wzOut;
      }
      evalPts = scaledPts;
      // Re-fit outer circle center after seam-locked radial micro-circularization.
      const postFit = fitOuterTireCircleYZ(evalPts, { initialCenter: [pivot[1], pivot[2]] });
      if (postFit.valid) {
        pivot[1] = postFit.cy;
        pivot[2] = postFit.cz;
      }
    }
    const bucketCirc = evaluateCircularity(evalPts, pivot, boxSize(box));
    const metrics = measureWheelSpinEccentricity(evalPts, pivot);
    wheelMetrics[slot] = metrics;
    if (
      !bucketCirc.valid ||
      metrics.aspectDelta >= maxAspectDelta ||
      metrics.centerOffsetY >= maxCenterOffset ||
      metrics.centerOffsetZ >= maxCenterOffset ||
      metrics.minYDrift >= maxSpinDrift ||
      metrics.maxYDrift >= maxSpinDrift
    ) {
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, `wheel-eccentricity-failed-${slot}`),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: 0,
        dracoCoverage: inputDracoCoverage,
        wheelMetrics,
        reason: `wheel-eccentricity-failed-${slot}`,
      };
    }
    wheelPivots[slot] = pivot;
  }

  // Rebuild chassis meshes with remaining body triangles and track expected variant mappings & target positions.
  const expectedVariantsByPrim = captureDocumentPrimitiveVariants(doc);
  const preDracoChassisWorldPts: number[] = [];
  const preDracoWheelWorldPts: Record<"FL" | "FR" | "RL" | "RR", number[]> = {
    FL: [],
    FR: [],
    RL: [],
    RR: [],
  };
  let preDracoMaxVertexShift = 0;

  const touchedRefIds = new Set<number>();
  for (const slot of slots) {
    for (const refId of perSlotRefTris[slot].keys()) touchedRefIds.add(refId);
  }
  const refsByNode = new Map<GltfNode, SourcePrimitiveRef[]>();
  for (const ref of refs) {
    let arr = refsByNode.get(ref.node);
    if (!arr) {
      arr = [];
      refsByNode.set(ref.node, arr);
    }
    arr.push(ref);
  }
  for (const [node, nodeRefs] of refsByNode) {
    if (!nodeRefs.some((r) => touchedRefIds.has(r.refId))) {
      for (const ref of nodeRefs) {
        for (let i = 0; i < ref.worldPositions.length; i++) {
          preDracoChassisWorldPts.push(ref.worldPositions[i]!);
        }
      }
      continue;
    }
    const origMesh = node.getMesh();
    if (!origMesh) continue;
    const newMesh = origMesh.clone();
    for (const ref of nodeRefs) {
      if (!touchedRefIds.has(ref.refId)) {
        for (let i = 0; i < ref.worldPositions.length; i++) {
          preDracoChassisWorldPts.push(ref.worldPositions[i]!);
        }
        continue;
      }
      newMesh.removePrimitive(ref.primitive);
      const bodyTris = perRefBodyTris.get(ref.refId);
      if (bodyTris?.length) {
        newMesh.addPrimitive(
          buildCompactPrimitiveFromTriangles({
            doc,
            sourceRef: ref,
            triIndices: bodyTris,
            expectedVariantsByPrim,
            recordTargetWorldPositions: preDracoChassisWorldPts,
          }),
        );
      }
    }
    if (newMesh.listPrimitives().length > 0) {
      node.setMesh(newMesh);
    } else {
      node.setMesh(null);
      if (node.listChildren().length === 0) node.dispose();
    }
  }

  // Create the 4 independent wheel nodes pivoted at their exact fitted outer-tire circle centers.
  const prefix = options.wheelNodePrefix ?? "Wheel_";
  const wheelNodeNames: string[] = [];
  const createdWheelNodes: Array<{ slot: "FL" | "FR" | "RL" | "RR"; name: string; node: GltfNode; box: Aabb3 }> = [];
  for (const slot of slots) {
    const pivot = wheelPivots[slot];
    const radialDeform = wheelRadialDeforms[slot];
    const name = `${prefix}${slot}`;
    const wheelMesh = doc.createMesh(name);
    let wheelMinY = Infinity;
    let wheelMaxY = -Infinity;
    let wheelMinZ = Infinity;
    let wheelMaxZ = -Infinity;
    for (const [refId, tris] of perSlotRefTris[slot]) {
      const wheelPrim = buildCompactPrimitiveFromTriangles({
        doc,
        sourceRef: refs[refId]!,
        triIndices: tris,
        transformToWheelPivot: pivot,
        ...(radialDeform ? { radialDeform } : {}),
        expectedVariantsByPrim,
        recordTargetWorldPositions: preDracoWheelWorldPts[slot],
        onVertexShift: (shift) => {
          if (shift > preDracoMaxVertexShift) preDracoMaxVertexShift = shift;
        },
      });
      const posAcc = wheelPrim.getAttribute("POSITION");
      if (posAcc) {
        const arr = posAcc.getArray() as Float32Array;
        for (let i = 0; i < arr.length; i += 3) {
          const wy = pivot[1] + arr[i + 1]!;
          const wz = pivot[2] + arr[i + 2]!;
          if (wy < wheelMinY) wheelMinY = wy;
          if (wy > wheelMaxY) wheelMaxY = wy;
          if (wz < wheelMinZ) wheelMinZ = wz;
          if (wz > wheelMaxZ) wheelMaxZ = wz;
        }
      }
      wheelMesh.addPrimitive(wheelPrim);
    }
    const box = perSlotBox[slot];
    let ty = pivot[1];
    const shiftedBox: Aabb3 = {
      min: [box.min[0], Number.isFinite(wheelMinY) ? wheelMinY : box.min[1], Number.isFinite(wheelMinZ) ? wheelMinZ : box.min[2]],
      max: [box.max[0], Number.isFinite(wheelMaxY) ? wheelMaxY : box.max[1], Number.isFinite(wheelMaxZ) ? wheelMaxZ : box.max[2]],
    };
    // Only apply explicit rigid groundWheelsFlush shift when this wheel has no welded chassis axle seam
    // (never tear welded axle joints!). Seam-locked circularization keeps ty === pivot[1].
    if (
      options.groundWheelsFlush &&
      slotSeamWorldPoints[slot].length === 0 &&
      Math.abs(shiftedBox.min[1] - vehicleBox.min[1]) > 0.0005
    ) {
      const dy = shiftedBox.min[1] - vehicleBox.min[1];
      ty -= dy;
      shiftedBox.min[1] -= dy;
      shiftedBox.max[1] -= dy;
      const targetPts = preDracoWheelWorldPts[slot];
      for (let i = 1; i < targetPts.length; i += 3) targetPts[i] = targetPts[i]! - dy;
      if (Math.abs(dy) > preDracoMaxVertexShift) preDracoMaxVertexShift = Math.abs(dy);
    }
    const wheelNode = doc
      .createNode(name)
      .setMesh(wheelMesh)
      .setTranslation([pivot[0], ty, pivot[2]])
      .setRotation([0, 0, 0, 1])
      .setScale([1, 1, 1]);
    scene.addChild(wheelNode);
    wheelNodeNames.push(name);
    createdWheelNodes.push({ slot, name, node: wheelNode, box: shiftedBox });
  }

  let bridgedWheelSlots: readonly ("FL" | "FR" | "RL" | "RR")[] = [];
  let addedBridgeTriangles = 0;
  if (options.bridgeDisconnectedAxles) {
    const wheelSpecs: WheelAxleSpec[] = createdWheelNodes.map(({ slot, box }) => ({
      slot,
      center: wheelPivots[slot],
      radius: cylinders[slot].radius,
      width: box.max[0] - box.min[0],
    }));
    const bridgeResult = attachStationaryAxleBridgesToDocument(doc, { wheels: wheelSpecs });
    if (bridgeResult.attached) {
      bridgedWheelSlots = bridgeResult.bridgedSlots;
      addedBridgeTriangles = bridgeResult.addedTriangles;
    }
  }

  for (const name of [...MESHOPT_EXTENSIONS, DRACO_EXTENSION]) doc.disposeExtension(name);
  await doc.transform(
    prune({
      keepAttributes: true,
      keepSolidTextures: true,
      keepLeaves: true,
      propertyTypes: [PropertyType.ACCESSOR, PropertyType.BUFFER, PropertyType.MESH],
    }),
  );
  if (doc.getRoot().listBuffers().length > 1) await doc.transform(unpartition());
  const expectedMeshPrimSigs = buildExpectedMeshVariantSignatures(doc, expectedVariantsByPrim);

  const effectiveDracoEncoder =
    options._dracoEncoderOverride !== undefined ? options._dracoEncoderOverride : dracoEncoder;
  let outBytesUint8: Uint8Array | undefined;
  if (wantDraco && inputTriangles > 0) {
    if (typeof effectiveDracoEncoder === "object" && effectiveDracoEncoder) {
      const scope = scopeDracoEncoder(effectiveDracoEncoder);
      io.registerDependencies({ "draco3d.encoder": scope.binding });
      try {
        await doc.transform(draco({ quantizePosition: 16, quantizeNormal: 12, quantizeTexcoord: 16, quantizeGeneric: 16 }));
        options.signal?.throwIfAborted();
        outBytesUint8 = await io.writeBinary(doc);
      } finally {
        scope.release();
      }
    } else if (options.requireDraco || inputHasDraco) {
      throw new Error("Draco WASM encoder is unavailable; cannot recompress separated vehicle wheels");
    }
  }
  if (!outBytesUint8) {
    doc.disposeExtension(DRACO_EXTENSION);
    outBytesUint8 = await io.writeBinary(doc);
  }
  const outBuf = Buffer.from(outBytesUint8.buffer, outBytesUint8.byteOffset, outBytesUint8.byteLength);

  const outReport = await inspectGlbBufferAsync(outBuf, options.signal ? { signal: options.signal } : {});
  const outTextures = inspectGlbTextureAudit(outBuf);
  const outDraco = inspectGlbDracoCoverage(outBuf);
  const texturesMatch = texturesIdentical(inputTextures, outTextures);

  let aabbDeviation = 0;
  if (outReport.bounds) {
    for (const axis of [0, 1, 2] as const) {
      aabbDeviation = Math.max(
        aabbDeviation,
        Math.abs(outReport.bounds.min[axis]! - vehicleBox.min[axis]!),
        Math.abs(outReport.bounds.max[axis]! - vehicleBox.max[axis]!),
      );
    }
  }
  const maxAllowedQuantErr = Math.max(0.002, Math.max(W, H, L) * 0.002);
  const baseAabbTolerance = Math.max(0.004, Math.max(W, H, L) * 0.005);
  const maxAllowedAabbDeviation = options.groundWheelsFlush
    ? Math.max(0.05, Math.max(W, H, L) * 0.03)
    : didAnyCircularize
      ? Math.max(baseAabbTolerance, preDracoMaxVertexShift + maxAllowedQuantErr)
      : baseAabbTolerance;

  const expectedTriangles = inputTriangles + addedBridgeTriangles;
  const outRawDoc = readGlbDocument(outBuf).doc;
  const variantsPreserved = verifyPrimitiveVariantsPreserved(
    inputRawDoc,
    outRawDoc,
    expectedMeshPrimSigs,
  );

  const jsonLen = outBuf.readUInt32LE(12);
  const outJson = JSON.parse(outBuf.subarray(20, 20 + jsonLen).toString("utf8")) as {
    nodes?: Array<{ name?: string }>;
  };
  const outNodes = outJson.nodes ?? [];
  const finalNodes = doc.getRoot().listNodes();
  const wheelNodeIndices: number[] = [];
  const fitNodes: Array<{
    name: string;
    nodeIndex: number;
    min: readonly [number, number, number];
    max: readonly [number, number, number];
    confidence: number;
  }> = [];
  for (const { name, node, box } of createdWheelNodes) {
    const idx = finalNodes.indexOf(node);
    if (idx < 0 || outNodes[idx]?.name !== name) {
      return {
        status: "rejected-geometry",
        separated: false,
        bytes: inputBuf,
        wheelNodes: [],
        wheelNodeIndices: [],
        wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, "missing-separated-wheel-node"),
        inputTriangles,
        outputTriangles: inputTriangles,
        texturesPreserved: true,
        maxSurfaceDeviation: round4(aabbDeviation),
        dracoCoverage: inputDracoCoverage,
        wheelMetrics,
        reason: "missing-separated-wheel-node",
      };
    }
    wheelNodeIndices.push(idx);
    fitNodes.push({ name, nodeIndex: idx, min: box.min, max: box.max, confidence: 0.99 });
  }

  // Final post-Draco decoded output verification:
  // 1) Re-measure continuous 360-degree spin eccentricity on actual decoded wheel geometry.
  // 2) Verify static rest-pose chassis-to-wheel axle weld-seam separation <= 1.0mm.
  // 3) Verify actual decoded vertex fidelity against pre-Draco targets on the EXACT same
  //    active-scene TRIANGLES primitive scope (never mistaking preserved LINES primitives or
  //    unreferenced hidden nodes for chassis surface drift).
  const decodedOutDoc = await readOptimizationDocument(io, outBuf);
  const decodedNodes = decodedOutDoc.getRoot().listNodes();
  const decodedNodeIndexMap = new Map<GltfNode, number>();
  for (let ni = 0; ni < decodedNodes.length; ni++) decodedNodeIndexMap.set(decodedNodes[ni]!, ni);
  const wheelIndexToSlot = new Map<number, "FL" | "FR" | "RL" | "RR">();
  for (let i = 0; i < slots.length; i++) {
    wheelIndexToSlot.set(wheelNodeIndices[i]!, slots[i]!);
  }
  const decodedChassisWorldPts: number[] = [];
  const decodedWheelWorldPts: Record<"FL" | "FR" | "RL" | "RR", number[]> = { FL: [], FR: [], RL: [], RR: [] };
  const decodedWheelLocalPts: Record<"FL" | "FR" | "RL" | "RR", number[]> = { FL: [], FR: [], RL: [], RR: [] };
  const tmpElem: Vec3 = [0, 0, 0];
  const decodedScene = decodedOutDoc.getRoot().getDefaultScene() ?? decodedOutDoc.getRoot().listScenes()[0];
  decodedScene?.traverse((dNode) => {
    const ni = decodedNodeIndexMap.get(dNode);
    if (ni === undefined) return;
    const dMesh = dNode.getMesh();
    if (!dMesh) return;
    if (addedBridgeTriangles > 0 && dNode.getName() === "Chassis_Axle_Bridges") return;
    const wm = dNode.getWorldMatrix();
    const slot = wheelIndexToSlot.get(ni);
    for (const prim of dMesh.listPrimitives()) {
      if (prim.getMode() !== 4) continue;
      const pos = prim.getAttribute("POSITION");
      if (!pos || pos.getCount() < 3) continue;
      const idxAcc = prim.getIndices();
      const triCount = Math.floor((idxAcc ? idxAcc.getCount() : pos.getCount()) / 3);
      if (triCount < 1) continue;
      for (let vi = 0; vi < pos.getCount(); vi++) {
        pos.getElement(vi, tmpElem);
        const wx = transformGltfCoordinate(wm, tmpElem[0], tmpElem[1], tmpElem[2], 0);
        const wy = transformGltfCoordinate(wm, tmpElem[0], tmpElem[1], tmpElem[2], 1);
        const wz = transformGltfCoordinate(wm, tmpElem[0], tmpElem[1], tmpElem[2], 2);
        if (slot) {
          decodedWheelLocalPts[slot].push(tmpElem[0], tmpElem[1], tmpElem[2]);
          decodedWheelWorldPts[slot].push(wx, wy, wz);
        } else {
          decodedChassisWorldPts.push(wx, wy, wz);
        }
      }
    }
  });

  const buildPointSpatialGrid = (pts: readonly number[], cellSize: number) => {
    const inv = 1 / cellSize;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < pts.length; i += 3) {
      const x = pts[i]!, y = pts[i + 1]!, z = pts[i + 2]!;
      const key = `${Math.round(x * inv)},${Math.round(y * inv)},${Math.round(z * inv)}`;
      let b = grid.get(key);
      if (!b) {
        b = [];
        grid.set(key, b);
      }
      b.push(x, y, z);
    }
    const nearest = (qx: number, qy: number, qz: number): { dist: number; x: number; y: number; z: number } => {
      const ix = Math.round(qx * inv);
      const iy = Math.round(qy * inv);
      const iz = Math.round(qz * inv);
      let bestSq = Infinity;
      let bx = qx, by = qy, bz = qz;
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const bucket = grid.get(`${ix + dx},${iy + dy},${iz + dz}`);
            if (!bucket) continue;
            for (let j = 0; j < bucket.length; j += 3) {
              const ddx = qx - bucket[j]!;
              const ddy = qy - bucket[j + 1]!;
              const ddz = qz - bucket[j + 2]!;
              const sq = ddx * ddx + ddy * ddy + ddz * ddz;
              if (sq < bestSq) {
                bestSq = sq;
                bx = bucket[j]!;
                by = bucket[j + 1]!;
                bz = bucket[j + 2]!;
              }
            }
          }
        }
      }
      if (!Number.isFinite(bestSq)) {
        for (let j = 0; j < pts.length; j += 3) {
          const ddx = qx - pts[j]!;
          const ddy = qy - pts[j + 1]!;
          const ddz = qz - pts[j + 2]!;
          const sq = ddx * ddx + ddy * ddy + ddz * ddz;
          if (sq < bestSq) {
            bestSq = sq;
            bx = pts[j]!;
            by = pts[j + 1]!;
            bz = pts[j + 2]!;
          }
        }
      }
      return { dist: Math.sqrt(Math.max(0, bestSq)), x: bx, y: by, z: bz };
    };
    return { nearest };
  };

  let postDecodeFailReason: string | null = null;
  const decodedChassisGrid = buildPointSpatialGrid(decodedChassisWorldPts, 0.005);
  const preDracoChassisGrid = buildPointSpatialGrid(preDracoChassisWorldPts, 0.005);

  let maxChassisQuantErr = 0;
  for (let i = 0; i < decodedChassisWorldPts.length; i += 3) {
    const d = preDracoChassisGrid.nearest(
      decodedChassisWorldPts[i]!,
      decodedChassisWorldPts[i + 1]!,
      decodedChassisWorldPts[i + 2]!,
    ).dist;
    if (d > maxChassisQuantErr) maxChassisQuantErr = d;
  }

  let maxWheelQuantErr = 0;
  const maxAllowedStaticSeamGap = 0.001; // 1.0mm hard cap on decoded static axle weld separation

  for (const slot of slots) {
    const decodedLocal = decodedWheelLocalPts[slot];
    const decodedWorld = decodedWheelWorldPts[slot];
    const decodedMetrics = measureWheelSpinEccentricity(decodedLocal, [0, 0, 0]);
    wheelMetrics[slot] = decodedMetrics;
    if (
      decodedMetrics.aspectDelta >= maxAspectDelta ||
      decodedMetrics.centerOffsetY >= maxCenterOffset ||
      decodedMetrics.centerOffsetZ >= maxCenterOffset ||
      decodedMetrics.minYDrift >= maxSpinDrift ||
      decodedMetrics.maxYDrift >= maxSpinDrift
    ) {
      postDecodeFailReason = `wheel-eccentricity-failed-${slot}`;
      break;
    }

    const preWheelGrid = buildPointSpatialGrid(preDracoWheelWorldPts[slot], 0.005);
    for (let i = 0; i < decodedWorld.length; i += 3) {
      const d = preWheelGrid.nearest(decodedWorld[i]!, decodedWorld[i + 1]!, decodedWorld[i + 2]!).dist;
      if (d > maxWheelQuantErr) maxWheelQuantErr = d;
    }

    const seamPts = slotSeamWorldPoints[slot];
    if (seamPts.length > 0) {
      const decodedWheelGrid = buildPointSpatialGrid(decodedWorld, 0.005);
      let maxSlotSeamGap = 0;
      for (let i = 0; i < seamPts.length; i += 3) {
        const sx = seamPts[i]!, sy = seamPts[i + 1]!, sz = seamPts[i + 2]!;
        const nw = decodedWheelGrid.nearest(sx, sy, sz);
        const nb = decodedChassisGrid.nearest(sx, sy, sz);
        const gap = Math.hypot(nw.x - nb.x, nw.y - nb.y, nw.z - nb.z);
        if (gap > maxSlotSeamGap) maxSlotSeamGap = gap;
      }
      if (maxSlotSeamGap > maxAllowedStaticSeamGap) {
        postDecodeFailReason = `wheel-axle-seam-separation-exceeded-${slot}`;
        break;
      }
    }
  }

  const maxQuantErr = Math.max(maxChassisQuantErr, maxWheelQuantErr);
  const maxSurfaceDeviation = Math.max(aabbDeviation, preDracoMaxVertexShift + maxQuantErr);
  const quantFidelityOk = maxChassisQuantErr <= maxAllowedQuantErr && maxWheelQuantErr <= maxAllowedQuantErr;

  const fidelityOk =
    !postDecodeFailReason &&
    outReport.valid &&
    outReport.selfContained &&
    outReport.geometryVerified === true &&
    outReport.triangleCount === expectedTriangles &&
    texturesMatch &&
    variantsPreserved &&
    quantFidelityOk &&
    aabbDeviation <= maxAllowedAabbDeviation &&
    (!(options.requireDraco || (wantDraco && inputDracoCoverage.fullCoverage)) || outDraco.fullCoverage);

  if (!fidelityOk) {
    const failReason =
      postDecodeFailReason ??
      (!texturesMatch
        ? "texture-hash-mismatch"
        : !variantsPreserved
          ? "primitive-extension-lost"
          : outReport.triangleCount !== expectedTriangles
            ? "triangle-count-mismatch"
            : !quantFidelityOk || aabbDeviation > maxAllowedAabbDeviation
              ? "surface-deviation-exceeded"
              : "draco-or-verification-failed");
    return {
      status: "rejected-geometry",
      separated: false,
      bytes: inputBuf,
      wheelNodes: [],
      wheelNodeIndices: [],
      wheelFit: estimateVehicleWheelFitFromDoc(doc, inputSha256, failReason),
      inputTriangles,
      outputTriangles: inputTriangles,
      texturesPreserved: true,
      maxSurfaceDeviation: round4(maxSurfaceDeviation),
      dracoCoverage: inputDracoCoverage,
      wheelMetrics,
      reason: failReason,
    };
  }

  const outSha256 = sha256Hex(outBuf);
  const wheelFit = buildWheelFitFromDetectedNodes({
    glbSha256: outSha256,
    source: "separated-wheel-nodes",
    vehicleCenter: boxCenter(vehicleBox),
    wheels: fitNodes,
  });

  return {
    status: "separated",
    separated: true,
    separationMethod: "cylindrical-open-wheels",
    bytes: outBuf,
    wheelNodes: wheelNodeNames,
    wheelNodeIndices,
    wheelFit,
    wheelMetrics,
    inputTriangles,
    outputTriangles: outReport.triangleCount,
    texturesPreserved: texturesMatch,
    maxSurfaceDeviation: round4(maxSurfaceDeviation),
    dracoCoverage: outDraco,
    ...(addedBridgeTriangles > 0 ? { bridgedWheelSlots, addedBridgeTriangles } : {}),
  };
}
