/**
 * @pressmake/three-runtime/procedural-sculpt
 *
 * Platform-grade sculptural procedural 3D character, boss, creature, and prop engine:
 * - Sculptural primitives: `joint`, `loft`, `sweep`, `ball`, `plate`, `drape`, `gem`
 * - Smooth analytic/face normal blending (default 83% analytic) + vertical hemisphere shading
 * - Automatic 64×64×96 voxel-grid vertex ambient occlusion baker (`bakeVoxelAO`)
 * - Custom WebGL2 / SwiftShader-safe sculptural materials (`createSculptedPbrMaterial` and
 *   `createSculptedRimMaterial`) with per-vertex `polish`, `glimmer`, Fresnel rim lighting,
 *   and jewel-preserving highlight rolloff
 * - Ready-to-use `THREE.SkinnedMesh` + `THREE.Skeleton` + `THREE.Bone` binding
 */

import * as THREE from "three";
import { buildProfile, type ProfileOptions } from "./profile-geometry.js";
export { createProfileGeometry, type ProfileOptions } from "./profile-geometry.js";

const TAU = Math.PI * 2;
const DEFAULT_SPARSE_MAX_VOXEL_SCALE = 14;
const MIN_SCULPTED_SHININESS = 1;
const MAX_SCULPTED_SHININESS = 1024;
const colorCache = new Map<number, THREE.Color>();

function resolveColorHex(hex: number): THREE.Color {
  let c = colorCache.get(hex);
  if (!c) {
    c = new THREE.Color(hex);
    colorCache.set(hex, c);
  }
  return c;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function sanitizeSculptedShininess(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return clamp(value, MIN_SCULPTED_SHININESS, MAX_SCULPTED_SHININESS);
}

export interface SculptBoneDef {
  readonly name: string;
  readonly parent: number | string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type SculptLoftRingSpec = readonly [
  y: number,
  rx: number,
  rz?: number,
  zOff?: number,
  xOff?: number,
  color?: number,
  glimmer?: number,
];

export type SculptSweepPointSpec = readonly [
  x: number,
  y: number,
  z: number,
  radius: number,
  color?: number,
  glimmer?: number,
];

export interface SculptLoftOptions {
  /** Opt in to UVs and slope-aware normals. A weight per station lets the surface
   * bend continuously between the active bone and another joint. */
  readonly profile?: Pick<ProfileOptions, "power" | "maxChordError" | "maxSides"> & {
    readonly blend?: { bone: string | number; weights: readonly number[] };
    /** Alternative to blend. Each ring has one to four [joint, weight] pairs.
     * Weights are normalized, including both UV seam copies and cap centers. */
    readonly influences?: readonly (readonly (readonly [string | number, number])[])[];
    /** Transform local profile (after x/z offsets) to model-space bind coordinates. */
    readonly matrix?: THREE.Matrix4;
  };
  /** Omit both start and end caps (shorthand for `capStart: false, capEnd: false`). */
  readonly openEnds?: boolean;
  /** Cap the start (first) ring (defaults to true unless `openEnds` is true). */
  readonly capStart?: boolean;
  /** Cap the end (last) ring (defaults to true unless `openEnds` is true). */
  readonly capEnd?: boolean;
  /** Optional polish override in [0, 1]. */
  readonly polish?: number;
  /** Optional part ID recorded in `geometry.userData.pressmakeParts` and `rig.parts`. */
  readonly part?: string;
}

export interface SculptChainSpec {
  /** Part ID recorded in `pressmakeParts` / `rig.parts` and used as bone name prefix (`${id}_${k}`). */
  readonly id: string;
  /** Parent bone index or name (defaults to current active bone, or -1 if no bones exist yet). */
  readonly parent?: number | string;
  /** Joint origins in local profile coordinates: `y` (at x=0, z=0) or `[y, x?, z?]`, strictly monotone with `rings`. */
  readonly joints: readonly (number | readonly [y: number, x?: number, z?: number])[];
  /** Profile station rings `[y, rx, rz?, zOff?, xOff?, color?, glimmer?]` in local coordinates. */
  readonly rings: readonly SculptLoftRingSpec[];
  /** Base hex color when individual rings omit a color override. */
  readonly color: number;
  /** Optional invertible affine transform from local profile coordinates into model bind space. */
  readonly matrix?: THREE.Matrix4;
  /** Radial segment count (default 12). */
  readonly sides?: number;
  /** Superellipse exponent(s) for cross-section contours. */
  readonly power?: ProfileOptions["power"];
  /** Optional adaptive angular chord tolerance in local units. */
  readonly maxChordError?: number;
  /** Optional adaptive refinement cap. */
  readonly maxSides?: number;
  readonly phase?: number;
  readonly glimmer?: number;
  /** Smooth side-wall normals (default true). */
  readonly smoothNormals?: boolean;
  readonly openEnds?: boolean;
  readonly capStart?: boolean;
  readonly capEnd?: boolean;
  readonly polish?: number;
  /** Half-width of smooth skin blend zone around each joint in local Y units. */
  readonly spread?: number;
  /** Blend rings preceding `joints[0]` smoothly into `parent` when `parent` exists (default true). */
  readonly rootBlend?: boolean;
  /** Local hinge axis before `matrix` (default `[1, 0, 0]`). */
  readonly hingeAxis?: THREE.Vector3 | readonly [number, number, number];
}

export interface SculptChainHandle {
  readonly part: string;
  readonly joints: readonly number[];
  /** Orientation-preserving model-space hinge axis (handles rotations, reflections, and scale). */
  readonly axis: THREE.Vector3;
}

export interface SculptSweepOptions {
  /** Optional vertical squash/stretch ratio along the sweep binormal (default 1). */
  readonly aspect?: number;
  /** Optional custom initial reference up/side vector for parallel transport stability. */
  readonly initialNormal?: readonly [number, number, number];
  /** Override smooth normal generation (defaults to true when sides >= 6). */
  readonly smoothNormals?: boolean;
  /** Omit both start and end caps (shorthand for `capStart: false, capEnd: false`). */
  readonly openEnds?: boolean;
  /** Cap start/end rings (defaults to true unless `openEnds` is true). */
  readonly capStart?: boolean;
  readonly capEnd?: boolean;
  /** Optional polish override in [0, 1]. */
  readonly polish?: number;
  /** Optional secondary bone index/name + weight [0..1] for smooth joint bridging. */
  readonly secondaryBone?: number | string;
  readonly secondaryWeight?: number;
}

export interface SculptPlateOptions {
  /** Local axis along which halfThick extrudes ("z" default, or "x" / "y"). */
  readonly axis?: "z" | "x" | "y";
  /** Optional 3D transform matrix applied to plate vertices after extrusion. */
  readonly matrix?: THREE.Matrix4;
  /** Optional polish override (default 0.77). */
  readonly polish?: number;
  /** Bevel inset ratio for inner face ring (default 0.87). */
  readonly bevelInset?: number;
}

export type SculptDrapeRowSpec = readonly [
  x: number,
  y: number,
  z: number,
  halfWidth: number,
  arch: number,
  weight: number,
  fillColor: number,
  edgeColor: number,
];

export type SculptDrapeInlaySpec = readonly [
  poly: readonly (readonly [number, number])[],
  color: number,
  glimmer?: number,
];

export interface SculptDrapeOptions {
  /** Vertical ripple/lift amplitude along drape width (default 0.11). */
  readonly foldLiftY?: number;
  /** High-frequency cloth ripple amplitude in Y (default 0.031). */
  readonly foldWaveY?: number;
  /** High-frequency cloth ripple amplitude in Z (default 0.04). */
  readonly foldWaveZ?: number;
  /** Ripple frequency multiplier (default 1.0). */
  readonly foldFrequency?: number;
  /** Base glimmer for the main drape surface (default 0). */
  readonly glimmer?: number;
  /** Edge column glimmer for glowing rune trims/membranes (default matches glimmer). */
  readonly edgeGlimmer?: number;
  /** Surface polish in [0, 1] (default 0.025). */
  readonly polish?: number;
  /** Optional normal offset for inlays (default -0.032 along Z). */
  readonly inlayOffsetZ?: number;
  /** Emit both sides of the surface (default true). */
  readonly doubleSided?: boolean;
}

export interface SculptRibbonPoint {
  readonly position: readonly [number, number, number];
  readonly color: number;
  readonly glimmer?: number;
  readonly secondaryBone?: number | string;
  readonly secondaryWeight?: number;
}

export type VoxelAOSamplingMode = "sparse" | "dense";

export interface VoxelAOOptions {
  /** Voxel grid resolution [nx, ny, nz] (default [64, 64, 96]). */
  readonly resolution?: readonly [number, number, number];
  /** Maximum AO darkening factor in [0, 0.9] (default 0.58). */
  readonly strength?: number;
  /** Occlusion accumulator gain per voxel hit (default 0.135). */
  readonly intensity?: number;
  /** Shadow color channel retention weights [r, g, b] for cool/warm crevices (default [1.0, 0.96, 0.76]). */
  readonly shadowChannelWeights?: readonly [number, number, number];
  /** Skip AO on vertices with glimmer strictly above this threshold (default 0.3). */
  readonly glimmerThreshold?: number;
  /** Number of normal-march steps (default 3, marching 1.25..3.75 voxels). */
  readonly marchSteps?: number;
  /** Optional explicit uniform voxel scale; when omitted, auto-fits mesh AABB with margin. */
  readonly voxelScale?: number;
  /**
   * Triangle occupancy sampling density:
   * - "sparse" (default): vertices + edge midpoints, with auto-fit scale capped at 14 voxels/unit
   *   (still auto-shrinking larger meshes to fit inside the voxel grid).
   * - "dense": additionally rasterizes centroids and subdivides long edges (>2.2 voxels) using full auto-fit scale.
   */
  readonly sampling?: VoxelAOSamplingMode;
}

export interface ProceduralSculptBuilderOptions {
  /** Analytic-to-face normal blend weight in [0, 1] (default 0.83 = 83% analytic + 17% face). */
  readonly smoothNormalBlend?: number;
  /** Reference Y scale for vertical hemisphere shading; if omitted, uses first bone Y * 1.91. */
  readonly heightReferenceY?: number;
  /** Enable vertical hemisphere bounce shading during emission (default true). */
  readonly verticalShading?: boolean;
  /** Enable automatic voxel AO baking on finish (default true). */
  readonly bakeAO?: boolean;
  /** Voxel AO configuration used when bakeAO is enabled. */
  readonly voxelAO?: VoxelAOOptions;
}

export type SculptedMaterialPreset = "default" | "stylized-classic";

interface SculptedSharedMaterialOptions {
  /** Rim light tint along silhouettes (Rim/Phong default 0x264468, classic linear (0.016, 0.027, 0.047); PBR default 0x36648c). */
  readonly rimColor?: THREE.ColorRepresentation;
  /** Fresnel rim intensity multiplier (Rim/Phong default 0.42, classic 1.0 with its linear rimColor; PBR default 0.46). */
  readonly rimStrength?: number;
  /** Fresnel rim color-echo factor multiplying vertex color (Rim/Phong default 0.34, classic 0.32; PBR default 0.30). */
  readonly rimAlbedoEcho?: number;
  /** Per-vertex glimmer emissive multiplier (Rim/Phong default 0.85, classic 0.78; PBR default 0.92). */
  readonly glimmerStrength?: number;
  /** Subtle ambient self-lift so dark obsidian details remain legible (Rim/Phong default 0.065, classic 0.055; PBR default 0.055). */
  readonly ambientLift?: number;
  /** Highlight compression threshold in linear space to prevent washout (Rim/Phong default 0.68; PBR default 0.78). */
  readonly highlightThreshold?: number;
  /** Highlight rolloff slope (Rim/Phong default 3.1; PBR default 2.6). */
  readonly highlightRolloff?: number;
  /** Material side (default FrontSide). */
  readonly side?: THREE.Side;
}

export interface SculptedRimMaterialOptions extends SculptedSharedMaterialOptions {
  /**
   * Shading preset (Rim/Phong only; ignored by `createSculptedPbrMaterial`):
   * - "default": existing platform defaults (backward compatible).
   * - "stylized-classic": exact classic stylized Phong + linear rim + rolloff response.
   */
  readonly preset?: SculptedMaterialPreset;
  /** Base specular color (Rim/Phong only; default 0xb8bccc, stylized-classic 0xb4bbca). */
  readonly specular?: THREE.ColorRepresentation;
  /**
   * Base shininess in [1, 1024] (Rim/Phong only; default 32, stylized-classic 31).
   * Scales the shader shininess curve dynamically via the built-in Phong `shininess` uniform
   * (runtime updates to `material.shininess` are sanitized to [1, 1024] and reflected live).
   */
  readonly shininess?: number;
}

export interface SculptedPbrMaterialOptions extends SculptedSharedMaterialOptions {
  /** Minimum roughness at polish=1 for PBR mode (default 0.22). */
  readonly minRoughness?: number;
  /** Maximum roughness at polish=0 for PBR mode (default 0.84). */
  readonly maxRoughness?: number;
  /** Minimum metalness at polish=0 for PBR mode (default 0.04). */
  readonly minMetalness?: number;
  /** Maximum metalness at polish=1 for PBR mode (default 0.74). */
  readonly maxMetalness?: number;
}

export interface SculptedMaterialOptions
  extends SculptedRimMaterialOptions,
    SculptedPbrMaterialOptions {}

export interface CompiledSculptTemplate {
  readonly geometry: THREE.BufferGeometry;
  readonly bones: readonly SculptBoneDef[];
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly boneCount: number;
}

export interface InstantiateSculptOptions<
  M extends THREE.Material = THREE.MeshStandardMaterial | THREE.MeshPhongMaterial,
> {
  readonly name?: string;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  /**
   * Material mode when `material` is omitted:
   * - `"rim"` (default): custom MeshPhongMaterial with polish/glimmer/rim.
   * - `"pbr"`: custom MeshStandardMaterial with polish/glimmer/rim.
   * - `"standard"`: plain unbound MeshStandardMaterial (vertexColors: true, directly compatible with `createSurfaceStudy`).
   */
  readonly materialMode?: "pbr" | "rim" | "standard";
  readonly materialOptions?: SculptedMaterialOptions;
  /** Optional caller-owned material (borrowed; caller owns disposal). */
  readonly material?: M;
  /** Bounding sphere radius safety scale for frustum culling during animation (default 1.9). */
  readonly boundsRadiusScale?: number;
}

export interface SculptedPartRange {
  readonly start: number;
  readonly count: number;
}

export interface SculptedRigHandle<
  M extends THREE.Material = THREE.MeshStandardMaterial | THREE.MeshPhongMaterial,
> {
  readonly root: THREE.Group;
  readonly mesh: THREE.SkinnedMesh<THREE.BufferGeometry, M>;
  readonly skeleton: THREE.Skeleton;
  readonly bones: Record<string, THREE.Bone>;
  readonly boneList: readonly THREE.Bone[];
  readonly parts: Readonly<Record<string, SculptedPartRange>>;
  readonly material: M;
  readonly stats: {
    readonly vertices: number;
    readonly triangles: number;
    readonly bones: number;
  };
  dispose(): void;
}

interface SculptVertex {
  readonly skin?: { indices: number[]; weights: number[] } | undefined;
  readonly uv?: THREE.Vector2;
  readonly p: THREE.Vector3;
  readonly c: number;
  readonly g: number;
  readonly n: THREE.Vector3 | null;
  readonly k: number;
  readonly w: number;
}

/**
 * 64×64×96 voxel-grid vertex ambient occlusion baker.
 * Auto-fits the mesh bounding box into the voxel volume so heroes (~2m), dragons (~6.5m),
 * and colossal bosses all receive crisp, non-clipped crevice occlusion with warm/cool shadow tinting.
 */
export function bakeVoxelAO(
  pos: number[] | Float32Array,
  norm: number[] | Float32Array,
  col: number[] | Float32Array,
  glimmer: number[] | Float32Array,
  options: VoxelAOOptions = {},
): void {
  const vertCount = Math.floor(pos.length / 3);
  if (vertCount === 0) return;

  const rx = Math.max(8, Math.floor(options.resolution?.[0] ?? 64));
  const ry = Math.max(8, Math.floor(options.resolution?.[1] ?? 64));
  const rz = Math.max(8, Math.floor(options.resolution?.[2] ?? 96));
  const totalVoxels = rx * ry * rz;
  const grid = new Uint8Array(totalVoxels);
  const strideY = rx;
  const strideZ = rx * ry;

  // Compute mesh bounds to auto-fit any character/boss scale safely inside the voxel grid
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < vertCount * 3; i += 3) {
    const x = pos[i]!;
    const y = pos[i + 1]!;
    const z = pos[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  const margin = 4;
  const spanX = Math.max(1e-4, maxX - minX);
  const spanY = Math.max(1e-4, maxY - minY);
  const spanZ = Math.max(1e-4, maxZ - minZ);

  const sampling: VoxelAOSamplingMode = options.sampling ?? "sparse";

  let scaleX: number;
  let scaleY: number;
  let scaleZ: number;
  let offX: number;
  let offY: number;
  let offZ: number;

  if (options.voxelScale !== undefined && Number.isFinite(options.voxelScale) && options.voxelScale > 0) {
    scaleX = options.voxelScale;
    scaleY = options.voxelScale;
    scaleZ = options.voxelScale;
    const cx = (minX + maxX) * 0.5;
    const cy = minY;
    const cz = (minZ + maxZ) * 0.5;
    offX = rx * 0.5 - cx * scaleX;
    offY = Math.min(10, ry * 0.16) - cy * scaleY;
    offZ = rz * 0.5 - cz * scaleZ;
  } else {
    const fitScale = Math.min(
      (rx - margin * 2) / spanX,
      (ry - margin * 2) / spanY,
      (rz - margin * 2) / spanZ,
    );
    const effectiveScale =
      sampling === "sparse" ? Math.min(DEFAULT_SPARSE_MAX_VOXEL_SCALE, fitScale) : fitScale;
    scaleX = effectiveScale;
    scaleY = effectiveScale;
    scaleZ = effectiveScale;
    offX = (rx - spanX * scaleX) * 0.5 - minX * scaleX;
    offY = (ry - spanY * scaleY) * 0.5 - minY * scaleY;
    offZ = (rz - spanZ * scaleZ) * 0.5 - minZ * scaleZ;
  }

  // Per-axis bounds guard skips out-of-range voxel writes instead of clamping or overflowing.
  const markVoxel = (vx: number, vy: number, vz: number): void => {
    const ix = Math.floor(vx);
    const iy = Math.floor(vy);
    const iz = Math.floor(vz);
    if (ix < 0 || ix >= rx || iy < 0 || iy >= ry || iz < 0 || iz >= rz) return;
    grid[ix + strideY * iy + strideZ * iz] = 1;
  };

  // Rasterize triangles into the occupancy grid:
  // - "sparse" (default): vertices + edge midpoints (with auto-fit scale capped at 14 voxels/unit)
  // - "dense": also marks centroids and subdivides long edges for large plates/wings
  for (let i = 0; i + 8 < pos.length; i += 9) {
    const ax = pos[i]! * scaleX + offX;
    const ay = pos[i + 1]! * scaleY + offY;
    const az = pos[i + 2]! * scaleZ + offZ;
    const bx = pos[i + 3]! * scaleX + offX;
    const by = pos[i + 4]! * scaleY + offY;
    const bz = pos[i + 5]! * scaleZ + offZ;
    const cx = pos[i + 6]! * scaleX + offX;
    const cy = pos[i + 7]! * scaleY + offY;
    const cz = pos[i + 8]! * scaleZ + offZ;

    markVoxel(ax, ay, az);
    markVoxel(bx, by, bz);
    markVoxel(cx, cy, cz);
    markVoxel((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
    markVoxel((bx + cx) * 0.5, (by + cy) * 0.5, (bz + cz) * 0.5);
    markVoxel((cx + ax) * 0.5, (cy + ay) * 0.5, (cz + az) * 0.5);

    if (sampling === "dense") {
      markVoxel((ax + bx + cx) / 3, (ay + by + cy) / 3, (az + bz + cz) / 3);

      // Subdivide long triangle edges for large creatures/wings so thin plates occlude reliably
      const maxEdge = Math.max(
        Math.hypot(bx - ax, by - ay, bz - az),
        Math.hypot(cx - bx, cy - by, cz - bz),
        Math.hypot(ax - cx, ay - cy, az - cz),
      );
      if (maxEdge > 2.2) {
        const steps = Math.min(8, Math.ceil(maxEdge * 0.5));
        for (let s = 1; s < steps; s++) {
          const t = s / steps;
          const u = 1 - t;
          markVoxel(ax * u + bx * t, ay * u + by * t, az * u + bz * t);
          markVoxel(bx * u + cx * t, by * u + cy * t, bz * u + cz * t);
          markVoxel(cx * u + ax * t, cy * u + ay * t, cz * u + az * t);
        }
      }
    }
  }

  const maxShadow = clamp(options.strength ?? 0.58, 0, 0.9);
  const gain = Math.max(0, options.intensity ?? 0.135);
  const glimmerCutoff = options.glimmerThreshold ?? 0.3;
  const marchSteps = Math.max(1, Math.min(6, Math.floor(options.marchSteps ?? 3)));
  const swR = options.shadowChannelWeights?.[0] ?? 1.0;
  const swG = options.shadowChannelWeights?.[1] ?? 0.96;
  const swB = options.shadowChannelWeights?.[2] ?? 0.76;

  for (let i = 0; i < vertCount * 3; i += 3) {
    const vIdx = i / 3;
    if ((glimmer[vIdx] ?? 0) > glimmerCutoff) continue;

    const vx = pos[i]! * scaleX + offX;
    const vy = pos[i + 1]! * scaleY + offY;
    const vz = pos[i + 2]! * scaleZ + offZ;
    const nx = norm[i]!;
    const ny = norm[i + 1]!;
    const nz = norm[i + 2]!;

    let occ = 0;
    for (let k = 1; k <= marchSteps; k++) {
      const step = k * 1.25;
      const ix = Math.floor(vx + nx * step);
      const iy = Math.floor(vy + ny * step);
      const iz = Math.floor(vz + nz * step);
      if (ix >= 1 && ix < rx - 1 && iy >= 1 && iy < ry - 1 && iz >= 1 && iz < rz - 1) {
        const idx = ix + strideY * iy + strideZ * iz;
        const hits =
          grid[idx]! +
          grid[idx + 1]! +
          grid[idx - 1]! +
          grid[idx + strideY]! +
          grid[idx - strideY]! +
          grid[idx + strideZ]! +
          grid[idx - strideZ]!;
        occ += hits / (2 + step);
      }
    }
    const shadow = Math.min(maxShadow, gain * occ);
    col[i] = col[i]! * (1 - swR * shadow);
    col[i + 1] = col[i + 1]! * (1 - swG * shadow);
    col[i + 2] = col[i + 2]! * (1 - swB * shadow);
  }
}

/**
 * Custom WebGL2 / SwiftShader-safe sculptural Rim & Specular material (MeshPhongMaterial).
 * Supports per-vertex `polish` (metallic/matte specular zoning), per-vertex `glimmer` (arcane glow),
 * Fresnel rim silhouette light, and highlight rolloff that preserves saturated jewel hues.
 */
export function createSculptedRimMaterial(
  options: SculptedRimMaterialOptions = {},
): THREE.MeshPhongMaterial {
  const preset: SculptedMaterialPreset = options.preset ?? "default";
  const isClassic = preset === "stylized-classic";

  const baseShininess = isClassic ? 31 : 32;
  let currentShininess = sanitizeSculptedShininess(options.shininess, baseShininess);
  const shininessMin = 13.0;
  const shininessMax = isClassic ? 54.0 : 62.0;
  const specularSlope = isClassic ? 0.51 : 0.56;
  const specularColorMix = isClassic ? 0.39 : 0.42;

  const rimCol =
    options.rimColor !== undefined
      ? new THREE.Color(options.rimColor)
      : isClassic
        ? new THREE.Color().setRGB(0.016, 0.027, 0.047, THREE.LinearSRGBColorSpace)
        : new THREE.Color(0x264468);
  const rimStrength =
    options.rimStrength ?? (isClassic && options.rimColor === undefined ? 1.0 : 0.42);
  const rimAlbedoEcho = options.rimAlbedoEcho ?? (isClassic ? 0.32 : 0.34);
  const glimmerStrength = options.glimmerStrength ?? (isClassic ? 0.78 : 0.85);
  const ambientLift = options.ambientLift ?? (isClassic ? 0.055 : 0.065);
  const highlightThreshold = options.highlightThreshold ?? 0.68;
  const highlightRolloff = options.highlightRolloff ?? 3.1;

  const mat = new THREE.MeshPhongMaterial({
    vertexColors: true,
    shininess: currentShininess,
    specular: options.specular ?? (isClassic ? 0xb4bbca : 0xb8bccc),
    side: options.side ?? THREE.FrontSide,
  });

  // Guard runtime mutations to `mat.shininess` so non-finite or extreme values never reach float32 uniforms.
  Object.defineProperty(mat, "shininess", {
    configurable: true,
    enumerable: true,
    get: () => currentShininess,
    set: (value: number) => {
      currentShininess = sanitizeSculptedShininess(value, baseShininess);
    },
  });

  const rimViewExpr = isClassic
    ? `vec3 scViewDir = length(vViewPosition) > 0.0 ? normalize(vViewPosition) : vec3(0.0, 0.0, 1.0);
          float scRim = 1.0 - clamp(dot(normal, scViewDir), 0.0, 1.0);`
    : `float scRim = 1.0 - clamp(dot(normal, normalize(vViewPosition + vec3(1e-5))), 0.0, 1.0);`;

  mat.customProgramCacheKey = () =>
    `pressmake-sculpted-rim-v3-${preset}-${rimCol.r.toFixed(3)}-${rimCol.g.toFixed(3)}-${rimCol.b.toFixed(3)}-${rimStrength.toFixed(2)}-${glimmerStrength.toFixed(2)}`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSculptRimColor = { value: rimCol.clone() };
    shader.uniforms.uSculptRimStrength = { value: rimStrength };
    shader.uniforms.uSculptRimEcho = { value: rimAlbedoEcho };
    shader.uniforms.uSculptGlimmerStrength = { value: glimmerStrength };
    shader.uniforms.uSculptAmbientLift = { value: ambientLift };
    shader.uniforms.uSculptHighlightThresh = { value: highlightThreshold };
    shader.uniforms.uSculptHighlightRolloff = { value: highlightRolloff };
    shader.uniforms.uSculptSpecularSlope = { value: specularSlope };
    shader.uniforms.uSculptBaseShininess = { value: baseShininess };
    shader.uniforms.uSculptShininessMin = { value: shininessMin };
    shader.uniforms.uSculptShininessMax = { value: shininessMax };
    shader.uniforms.uSculptSpecularColorMix = { value: specularColorMix };

    shader.vertexShader =
      "attribute float glimmer;\nattribute float polish;\nvarying vec2 vSculptFinish;\n" +
      shader.vertexShader.replace(
        "#include <color_vertex>",
        `#include <color_vertex>
        vSculptFinish = vec2(glimmer, polish);`,
      );

    shader.fragmentShader =
      `uniform vec3 uSculptRimColor;
uniform float uSculptRimStrength;
uniform float uSculptRimEcho;
uniform float uSculptGlimmerStrength;
uniform float uSculptAmbientLift;
uniform float uSculptHighlightThresh;
uniform float uSculptHighlightRolloff;
uniform float uSculptSpecularSlope;
uniform float uSculptBaseShininess;
uniform float uSculptShininessMin;
uniform float uSculptShininessMax;
uniform float uSculptSpecularColorMix;
varying vec2 vSculptFinish;\n` +
      shader.fragmentShader
        .replace(
          "#include <lights_phong_fragment>",
          `#include <lights_phong_fragment>
          float scSafeShininess = min(max(shininess, 1.0), 1024.0);
          float scShininessScale = scSafeShininess / uSculptBaseShininess;
          material.specularStrength *= 0.035 + uSculptSpecularSlope * vSculptFinish.y;
          material.specularShininess = clamp(mix(uSculptShininessMin, uSculptShininessMax, vSculptFinish.y) * scShininessScale, 1.0, 2048.0);
          material.specularColor *= mix(vec3(1.0), vColor.rgb * 1.9, uSculptSpecularColorMix * vSculptFinish.y);`,
        )
        .replace(
          "#include <emissivemap_fragment>",
          `#include <emissivemap_fragment>
          ${rimViewExpr}
          float scEdge = scRim * scRim;
          totalEmissiveRadiance *= (0.55 + 2.8 * scEdge);
          totalEmissiveRadiance += vColor.rgb * (uSculptAmbientLift + vSculptFinish.x * uSculptGlimmerStrength);
          totalEmissiveRadiance += scEdge * (uSculptRimColor * uSculptRimStrength + uSculptRimEcho * vColor.rgb);`,
        )
        .replace(
          "#include <opaque_fragment>",
          `float scPeak = max(max(outgoingLight.r, outgoingLight.g), outgoingLight.b);
          float scHot = max(0.0, scPeak - uSculptHighlightThresh);
          outgoingLight *= (scPeak - scHot + scHot / (1.0 + scHot * uSculptHighlightRolloff)) / max(scPeak, 0.00001);
          #include <opaque_fragment>`,
        );
  };

  return mat;
}

/**
 * Custom WebGL2 / SwiftShader-safe sculptural PBR material (MeshStandardMaterial).
 * Uses per-vertex `polish` to drive roughness/metalness contrast (matte obsidian/cloth vs forged bronze/gold),
 * per-vertex `glimmer` for glowing runes/eyes/crystals, Fresnel rim contour lighting, and highlight rolloff.
 * Note: Rim/Phong-only options (`preset`, `specular`, `shininess`) do not apply to PBR mode.
 */
export function createSculptedPbrMaterial(
  options: SculptedPbrMaterialOptions = {},
): THREE.MeshStandardMaterial {
  const rimCol = new THREE.Color(options.rimColor ?? 0x36648c);
  const rimStrength = options.rimStrength ?? 0.46;
  const rimAlbedoEcho = options.rimAlbedoEcho ?? 0.30;
  const glimmerStrength = options.glimmerStrength ?? 0.92;
  const ambientLift = options.ambientLift ?? 0.055;
  const minRoughness = clamp(options.minRoughness ?? 0.22, 0.05, 1.0);
  const maxRoughness = clamp(options.maxRoughness ?? 0.84, minRoughness, 1.0);
  const minMetalness = clamp(options.minMetalness ?? 0.04, 0.0, 1.0);
  const maxMetalness = clamp(options.maxMetalness ?? 0.74, minMetalness, 1.0);
  const highlightThreshold = options.highlightThreshold ?? 0.78;
  const highlightRolloff = options.highlightRolloff ?? 2.6;

  const mat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: maxRoughness,
    metalness: minMetalness,
    side: options.side ?? THREE.FrontSide,
  });

  mat.customProgramCacheKey = () =>
    `pressmake-sculpted-pbr-v1-${rimCol.getHexString()}-${rimStrength.toFixed(2)}-${glimmerStrength.toFixed(2)}`;

  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uSculptRimColor = { value: rimCol.clone() };
    shader.uniforms.uSculptRimStrength = { value: rimStrength };
    shader.uniforms.uSculptRimEcho = { value: rimAlbedoEcho };
    shader.uniforms.uSculptGlimmerStrength = { value: glimmerStrength };
    shader.uniforms.uSculptAmbientLift = { value: ambientLift };
    shader.uniforms.uSculptMinRough = { value: minRoughness };
    shader.uniforms.uSculptMaxRough = { value: maxRoughness };
    shader.uniforms.uSculptMinMetal = { value: minMetalness };
    shader.uniforms.uSculptMaxMetal = { value: maxMetalness };
    shader.uniforms.uSculptHighlightThresh = { value: highlightThreshold };
    shader.uniforms.uSculptHighlightRolloff = { value: highlightRolloff };

    shader.vertexShader =
      "attribute float glimmer;\nattribute float polish;\nvarying vec2 vSculptFinish;\n" +
      shader.vertexShader.replace(
        "#include <color_vertex>",
        `#include <color_vertex>
        vSculptFinish = vec2(glimmer, polish);`,
      );

    shader.fragmentShader =
      `uniform vec3 uSculptRimColor;
uniform float uSculptRimStrength;
uniform float uSculptRimEcho;
uniform float uSculptGlimmerStrength;
uniform float uSculptAmbientLift;
uniform float uSculptMinRough;
uniform float uSculptMaxRough;
uniform float uSculptMinMetal;
uniform float uSculptMaxMetal;
uniform float uSculptHighlightThresh;
uniform float uSculptHighlightRolloff;
varying vec2 vSculptFinish;\n` +
      shader.fragmentShader
        .replace(
          "#include <roughnessmap_fragment>",
          `#include <roughnessmap_fragment>
          roughnessFactor = mix(uSculptMaxRough, uSculptMinRough, clamp(vSculptFinish.y, 0.0, 1.0));`,
        )
        .replace(
          "#include <metalnessmap_fragment>",
          `#include <metalnessmap_fragment>
          metalnessFactor = mix(uSculptMinMetal, uSculptMaxMetal, clamp(vSculptFinish.y, 0.0, 1.0));`,
        )
        .replace(
          "#include <emissivemap_fragment>",
          `#include <emissivemap_fragment>
          float scRim = 1.0 - clamp(dot(normal, normalize(vViewPosition + vec3(1e-5))), 0.0, 1.0);
          float scEdge = scRim * scRim;
          totalEmissiveRadiance += vColor.rgb * (uSculptAmbientLift + vSculptFinish.x * uSculptGlimmerStrength);
          totalEmissiveRadiance += scEdge * (uSculptRimColor * uSculptRimStrength + uSculptRimEcho * vColor.rgb);`,
        )
        .replace(
          "#include <opaque_fragment>",
          `float scPeak = max(max(outgoingLight.r, outgoingLight.g), outgoingLight.b);
          float scHot = max(0.0, scPeak - uSculptHighlightThresh);
          outgoingLight *= (scPeak - scHot + scHot / (1.0 + scHot * uSculptHighlightRolloff)) / max(scPeak, 0.00001);
          #include <opaque_fragment>`,
        );
  };

  return mat;
}

/**
 * General-purpose procedural 3D sculptural builder.
 * Builds articulated SkinnedMesh templates with 6 sculptural primitives, smooth analytic normal
 * blending, vertical bounce shading, and automatic 64×64×96 voxel AO baking.
 */
export class ProceduralSculptBuilder {
  private uv?: number[];
  private readonly pos: number[] = [];
  private readonly norm: number[] = [];
  private readonly col: number[] = [];
  private readonly skinIdx: number[] = [];
  private readonly skinWgt: number[] = [];
  private readonly glimmerAttr: number[] = [];
  private readonly polishAttr: number[] = [];
  private readonly bones: SculptBoneDef[] = [];
  private readonly ranges: { bone: number; part: string | null; start: number; count: number }[] = [];
  private readonly boneIndexByName = new Map<string, number>();

  private activeBone = 0;
  private activePart: string | null = null;
  private activePolish = 0.12;
  private polishOverride: number | null = null;

  private readonly smoothNormalBlend: number;
  private readonly heightReferenceY: number | undefined;
  private readonly verticalShading: boolean;
  private readonly bakeAO: boolean;
  private readonly voxelAOOptions: VoxelAOOptions;

  private readonly tmpE1 = new THREE.Vector3();
  private readonly tmpE2 = new THREE.Vector3();
  private readonly tmpFaceN = new THREE.Vector3();
  private readonly tmpVertN = new THREE.Vector3();

  constructor(options: ProceduralSculptBuilderOptions = {}) {
    this.smoothNormalBlend = clamp(options.smoothNormalBlend ?? 0.83, 0, 1);
    this.heightReferenceY = options.heightReferenceY;
    this.verticalShading = options.verticalShading ?? true;
    this.bakeAO = options.bakeAO ?? true;
    this.voxelAOOptions = options.voxelAO ?? {};
  }

  /** Declare a bone in model-space bind coordinates and make it active. */
  public joint(name: string, parent: number | string, x: number, y: number, z: number): number {
    const idx = this.bones.length;
    this.bones.push({ name, parent, x, y, z });
    this.boneIndexByName.set(name, idx);
    this.activeBone = idx;
    return idx;
  }

  /** Switch active primary bone by index or bone name. */
  public use(boneIndexOrName: number | string): this {
    this.activeBone = this.resolveBoneIndex(boneIndexOrName);
    return this;
  }

  /** Set an explicit polish override [0..1], or pass `null` to restore per-primitive defaults. */
  public setPolish(polish: number | null): this {
    this.polishOverride = polish === null ? null : clamp(polish, 0, 1);
    return this;
  }

  private resolveBoneIndex(boneIndexOrName: number | string): number {
    if (typeof boneIndexOrName === "number") {
      return Math.max(0, Math.min(Math.max(0, this.bones.length - 1), Math.floor(boneIndexOrName)));
    }
    const found = this.boneIndexByName.get(boneIndexOrName);
    if (found === undefined) {
      throw new Error(`ProceduralSculptBuilder: unknown bone "${boneIndexOrName}"`);
    }
    return found;
  }

  private currentPolish(defaultPolish: number): number {
    return this.polishOverride ?? defaultPolish;
  }

  private makeVert(
    x: number,
    y: number,
    z: number,
    color: number,
    glimmer = 0,
    customNormal: THREE.Vector3 | null = null,
    secondaryBone = 0,
    secondaryWeight = 0,
  ): SculptVertex {
    return {
      p: new THREE.Vector3(x, y, z),
      c: color,
      g: glimmer,
      n: customNormal,
      k: secondaryBone,
      w: clamp(secondaryWeight, 0, 1),
    };
  }

  private emitTri(a: SculptVertex, b: SculptVertex, c: SculptVertex): void {
    this.tmpFaceN.crossVectors(this.tmpE1.subVectors(b.p, a.p), this.tmpE2.subVectors(c.p, a.p));
    if (this.tmpFaceN.lengthSq() < 1e-14 && !a.uv) return;
    this.tmpFaceN.normalize();

    const range = this.ranges.at(-1);
    if (
      range &&
      (this.activePart !== null
        ? range.part === this.activePart
        : range.part === null && range.bone === this.activeBone)
    ) {
      range.count += 3;
    } else {
      this.ranges.push({
        bone: this.activeBone,
        part: this.activePart,
        start: this.pos.length / 3,
        count: 3,
      });
    }

    const refHeight = this.heightReferenceY ?? Math.max(0.5, (this.bones[0]?.y ?? 1) * 1.91);
    const verts = [a, b, c] as const;

    for (let i = 0; i < 3; i++) {
      const v = verts[i]!;
      this.tmpVertN.copy(this.tmpFaceN);
      if (v.n && this.smoothNormalBlend > 0) {
        this.tmpVertN.lerp(v.n, this.smoothNormalBlend);
        if (this.tmpVertN.lengthSq() > 1e-12) {
          this.tmpVertN.normalize();
        } else {
          this.tmpVertN.copy(this.tmpFaceN);
        }
      }

      const rgb = resolveColorHex(v.c);
      if (v.uv && !this.uv) this.uv = new Array(this.pos.length / 3 * 2).fill(0);
      this.uv?.push(v.uv?.x ?? 0, v.uv?.y ?? 0);
      this.pos.push(v.p.x, v.p.y, v.p.z);
      this.norm.push(this.tmpVertN.x, this.tmpVertN.y, this.tmpVertN.z);

      if (this.verticalShading && v.g <= 0.5) {
        const heightFrac = clamp(v.p.y / refHeight, 0, 1);
        const shade = (0.827 + 0.173 * this.tmpVertN.y) * (0.63 + 0.37 * heightFrac);
        const warm = 0.94 + 0.06 * heightFrac;
        const cool = 1.09 - 0.09 * heightFrac;
        this.col.push(rgb.r * shade * warm, rgb.g * shade, rgb.b * shade * cool);
      } else {
        this.col.push(rgb.r, rgb.g, rgb.b);
      }

      this.glimmerAttr.push(v.g);
      this.polishAttr.push(this.activePolish);

      // Normalize skin weights cleanly so sum === 1.0
      const w1 = v.w;
      const w0 = 1 - w1;
      if (v.skin) {
        this.skinIdx.push(...v.skin.indices);
        this.skinWgt.push(...v.skin.weights);
      } else if (w1 > 1e-5 && v.k !== this.activeBone) {
        this.skinIdx.push(this.activeBone, v.k, 0, 0);
        this.skinWgt.push(w0, w1, 0, 0);
      } else {
        this.skinIdx.push(this.activeBone, 0, 0, 0);
        this.skinWgt.push(1, 0, 0, 0);
      }
    }
  }

  private emitQuad(
    a: SculptVertex,
    b: SculptVertex,
    c: SculptVertex,
    d: SculptVertex,
    flip = false,
  ): void {
    // Always split both front and back along the same a-c diagonal so non-coplanar
    // double-sided quads (drape, membraneGrid) form identical coincident surfaces.
    if (flip) {
      this.emitTri(a, c, b);
      this.emitTri(a, d, c);
    } else {
      this.emitTri(a, b, c);
      this.emitTri(a, c, d);
    }
  }

  private emitBand(
    r0: readonly SculptVertex[],
    r1: readonly SculptVertex[],
    flip = false,
  ): void {
    const len = r1.length;
    for (let i = 0; i < len; i++) {
      const next = (i + 1) % len;
      this.emitQuad(r0[i]!, r0[next]!, r1[next]!, r1[i]!, flip);
    }
  }

  private emitCap(ring: readonly SculptVertex[], flip: boolean): void {
    // Strip radial side-wall custom normals so end caps always receive exact planar face normals.
    const toFlatCapVert = (v: SculptVertex): SculptVertex => (v.n ? { ...v, n: null } : v);
    const v0 = toFlatCapVert(ring[0]!);
    for (let i = 1; i < ring.length - 1; i++) {
      const vi = toFlatCapVert(ring[i]!);
      const vi1 = toFlatCapVert(ring[i + 1]!);
      if (flip) this.emitTri(v0, vi, vi1);
      else this.emitTri(v0, vi1, vi);
    }
  }

  /**
   * Author a continuous skinned multi-joint branch/chain in one call:
   * creates serial bones along `joints`, computes smooth normalized per-ring skin weights
   * (bridging into `parent` when rings extend before `joints[0]`), records an isolated
   * named part range for per-branch clearance fitting / `inspectPad`, and returns the
   * orientation-preserving model-space hinge axis.
   */
  public addChain(spec: SculptChainSpec): SculptChainHandle {
    const id = typeof spec.id === "string" ? spec.id.trim() : "";
    if (!id) throw new RangeError("Invalid chain id");
    if (spec.sides !== undefined && (!Number.isSafeInteger(spec.sides) || spec.sides < 3)) {
      throw new RangeError("Invalid chain side count");
    }
    if (![spec.color, spec.polish ?? 0, spec.glimmer ?? 0].every(n => Number.isFinite(Math.fround(n))) ||
        spec.rings.some(r => !Number.isFinite(Math.fround(r[5] ?? 0)) || !Number.isFinite(Math.fround(r[6] ?? 0)))) {
      throw new RangeError("Invalid chain surface attribute");
    }
    if (this.ranges.some(range => (range.part ?? this.bones[range.bone]?.name) === id)) {
      throw new RangeError("Duplicate chain part");
    }
    if (!spec.joints.length) throw new RangeError("Expected at least one chain joint");
    if (spec.rings.length < 2) throw new RangeError("Expected at least two chain rings");

    const dir = Math.sign(spec.rings[1]![0] - spec.rings[0]![0]);
    if (!dir || !Number.isFinite(dir)) throw new RangeError("Invalid profile station");

    const parsedJoints = spec.joints.map((entry, idx) => {
      const y = typeof entry === "number" ? entry : entry[0];
      const x = typeof entry === "number" ? 0 : (entry[1] ?? 0);
      const z = typeof entry === "number" ? 0 : (entry[2] ?? 0);
      if (!Number.isFinite(x + y + z)) throw new RangeError("Invalid chain joint coordinates");
      if (idx > 0) {
        const prevY = typeof spec.joints[idx - 1]! === "number"
          ? (spec.joints[idx - 1] as number)
          : (spec.joints[idx - 1] as readonly [number, number?, number?])[0];
        if (!((y - prevY) * dir > 0)) throw new RangeError("Chain joints must be strictly monotone along rings");
      }
      return { x, y, z };
    });

    let parentBone: number;
    if (spec.parent === undefined) {
      parentBone = this.bones.length > 0 ? this.activeBone : -1;
    } else if (spec.parent === -1) {
      parentBone = -1;
    } else if (typeof spec.parent === "number") {
      if (!Number.isInteger(spec.parent) || !this.bones[spec.parent]) {
        throw new RangeError("Invalid chain parent bone");
      }
      parentBone = spec.parent;
    } else {
      parentBone = this.resolveBoneIndex(spec.parent);
    }

    if (this.bones.length + parsedJoints.length > 65536) {
      throw new RangeError("Chain exceeds Uint16 skin index limit");
    }
    if (spec.spread !== undefined && !(Number.isFinite(spec.spread) && spec.spread >= 0)) {
      throw new RangeError("Invalid chain spread");
    }

    const matrix = spec.matrix;
    const det = matrix?.determinant() ?? 1;
    if (
      matrix &&
      (!Number.isFinite(det) ||
        !det ||
        !matrix.elements.every(Number.isFinite) ||
        matrix.elements[3] ||
        matrix.elements[7] ||
        matrix.elements[11] ||
        matrix.elements[15] !== 1)
    ) {
      throw new RangeError("Expected an invertible affine transform");
    }

    const axis =
      spec.hingeAxis instanceof THREE.Vector3
        ? spec.hingeAxis.clone()
        : new THREE.Vector3(...(spec.hingeAxis ?? [1, 0, 0]));
    if (!(axis.lengthSq() > 0 && Number.isFinite(axis.lengthSq()))) {
      throw new RangeError("Invalid chain hinge axis");
    }
    if (matrix) {
      const normalMat = new THREE.Matrix3().getNormalMatrix(matrix);
      axis.applyMatrix3(normalMat).multiplyScalar(Math.sign(det));
      if (!(axis.lengthSq() > 0 && Number.isFinite(axis.lengthSq()))) {
        throw new RangeError("Collapsed chain hinge axis");
      }
    }
    axis.normalize();

    for (let k = 0; k < parsedJoints.length; k++) {
      if (this.boneIndexByName.has(`${id}_${k}`)) {
        throw new RangeError(`Duplicate chain id "${id}"`);
      }
    }

    const baseIdx = this.bones.length;
    const jointIndices = parsedJoints.map((_, k) => baseIdx + k);
    const sRings = spec.rings.map((r) => r[0] * dir);
    const sJoints = parsedJoints.map((j) => j.y * dir);
    const sLast = sRings[sRings.length - 1]!;
    const useRootBlend = parentBone >= 0 && spec.rootBlend !== false && sRings[0]! < sJoints[0]!;

    const boundaries: { s: number; from: number; to: number; half: number }[] = [];
    if (useRootBlend) {
      const nextSpan = sJoints.length > 1 ? sJoints[1]! - sJoints[0]! : Math.max(1e-6, sLast - sJoints[0]!);
      const localSpan = Math.min(sJoints[0]! - sRings[0]!, nextSpan);
      const maxHalf = sJoints.length > 1 ? (sJoints[1]! - sJoints[0]!) * 0.5 : Infinity;
      const half = Math.min(spec.spread ?? 0.25 * localSpan, maxHalf);
      boundaries.push({ s: sJoints[0]!, from: parentBone, to: jointIndices[0]!, half });
    }
    for (let k = 1; k < sJoints.length; k++) {
      const prevSpan = sJoints[k]! - sJoints[k - 1]!;
      const nextSpan = k + 1 < sJoints.length ? sJoints[k + 1]! - sJoints[k]! : Math.max(sLast - sJoints[k]!, prevSpan);
      const localSpan = Math.min(prevSpan, nextSpan);
      const maxHalf = Math.min(
        prevSpan * 0.5,
        k + 1 < sJoints.length ? (sJoints[k + 1]! - sJoints[k]!) * 0.5 : Infinity,
      );
      const half = Math.min(spec.spread ?? 0.25 * localSpan, maxHalf);
      boundaries.push({ s: sJoints[k]!, from: jointIndices[k - 1]!, to: jointIndices[k]!, half });
    }

    const influences: (readonly [number, number])[][] = sRings.map((s) => {
      let current = useRootBlend ? parentBone : jointIndices[0]!;
      for (const b of boundaries) {
        if (b.half === 0) {
          if (s < b.s) return [[current, 1]];
          if (s === b.s) return [[b.from, 0.5], [b.to, 0.5]];
          current = b.to;
          continue;
        }
        if (s <= b.s - b.half) return [[current, 1]];
        if (s >= b.s + b.half) {
          current = b.to;
          continue;
        }
        const u = clamp((s - (b.s - b.half)) / (2 * b.half), 0, 1);
        const w = u * u * (3 - 2 * u);
        if (w <= 1e-6) return [[b.from, 1]];
        if (w >= 1 - 1e-6) return [[b.to, 1]];
        return [[b.from, 1 - w], [b.to, w]];
      }
      return [[current, 1]];
    });

    const prevBoneCount = this.bones.length;
    const prevActiveBone = this.activeBone;
    const overwrittenNames = new Map<string, number | undefined>();
    const posTmp = new THREE.Vector3();
    try {
      for (let k = 0; k < parsedJoints.length; k++) {
        const j = parsedJoints[k]!;
        posTmp.set(j.x, j.y, j.z);
        if (matrix) posTmp.applyMatrix4(matrix);
        if (![posTmp.x, posTmp.y, posTmp.z].every(n => Number.isFinite(Math.fround(n)))) {
          throw new RangeError("Non-finite chain bind position");
        }
        const boneName = `${id}_${k}`;
        if (!overwrittenNames.has(boneName)) overwrittenNames.set(boneName, this.boneIndexByName.get(boneName));
        this.joint(boneName, k === 0 ? parentBone : jointIndices[k - 1]!, posTmp.x, posTmp.y, posTmp.z);
      }
      this.use(jointIndices[0]!);
      this.loft(
        0,
        0,
        spec.rings,
        spec.color,
        spec.sides ?? 12,
        spec.glimmer ?? 0,
        spec.phase ?? 0,
        spec.smoothNormals ?? true,
        {
          part: id,
          ...(spec.openEnds !== undefined ? { openEnds: spec.openEnds } : {}),
          ...(spec.capStart !== undefined ? { capStart: spec.capStart } : {}),
          ...(spec.capEnd !== undefined ? { capEnd: spec.capEnd } : {}),
          ...(spec.polish !== undefined ? { polish: spec.polish } : {}),
          profile: {
            ...(spec.power !== undefined ? { power: spec.power } : {}),
            ...(spec.maxChordError !== undefined ? { maxChordError: spec.maxChordError } : {}),
            ...(spec.maxSides !== undefined ? { maxSides: spec.maxSides } : {}),
            ...(matrix ? { matrix } : {}),
            influences,
          },
        },
      );
      this.activeBone = prevBoneCount > 0 ? prevActiveBone : jointIndices[0]!;
      return { part: id, joints: jointIndices, axis };
    } catch (error) {
      this.bones.length = prevBoneCount;
      for (const [name, oldIdx] of overwrittenNames) {
        if (oldIdx === undefined) this.boneIndexByName.delete(name);
        else this.boneIndexByName.set(name, oldIdx);
      }
      this.activeBone = prevActiveBone;
      throw error;
    }
  }

  /**
   * Multi-ring vertical tapered loft with planar end caps (or optional open ends).
   * Each ring is `[y, rx, rz?, zOff?, xOff?, color?, glimmer?]`.
   * Supports both monotonically ascending and monotonically descending `y` ring orders;
   * `capStart` and `capEnd` always refer to `rings[0]` and `rings[rings.length - 1]`.
   * Side walls use hard face normals by default; pass `smoothNormals = true` to enable blended radial normals.
   */
  public loft(
    x: number,
    z: number,
    rings: readonly SculptLoftRingSpec[],
    color: number,
    sides = 8,
    glimmer = 0,
    phase = 0,
    smoothNormals = false,
    options?: SculptLoftOptions,
  ): this {
    if (options?.part !== undefined && !(typeof options.part === "string" && options.part.trim())) {
      throw new RangeError("Invalid part id");
    }
    const prevPart = this.activePart;
    if (options?.part !== undefined) this.activePart = options.part.trim();
    try {
    if (rings.length < 2 || sides < 3) return this;
    this.activePolish = this.currentPolish(
      options?.polish ?? (smoothNormals ? 0.08 : rings.length === 2 ? 0.85 : 0.34),
    );
    const openEnds = options?.openEnds ?? false;
    const capStart = options?.capStart ?? !openEnds;
    const capEnd = options?.capEnd ?? !openEnds;
    if (options?.profile) {
      const { blend, influences, matrix, ...profile } = options.profile;
      if (influences && (blend || influences.length !== rings.length)) {
        throw new RangeError("Choose one skinning method with one entry per ring");
      }
      const skins = influences && Array.from(influences, row => {
        if (!row?.length || row.length > 4) throw new RangeError("Expected one to four profile influences");
        const indices: number[] = [], weights: number[] = [];
        let sum = 0;
        for (const [joint, weight] of row) {
          const index = typeof joint === "number" ? joint : this.resolveBoneIndex(joint);
          if (!Number.isInteger(index) || !this.bones[index] || index > 65535 || indices.includes(index) ||
              !(weight >= 0 && Number.isFinite(weight))) throw new RangeError("Invalid profile influence");
          indices.push(index);
          weights.push(weight);
          sum += weight;
        }
        if (!sum || !Number.isFinite(sum)) throw new RangeError("Invalid total profile weight");
        while (indices.length < 4) { indices.push(0); weights.push(0); }
        return { indices, weights: weights.map(value => value / sum) };
      });
      const det = matrix?.determinant() ?? 1;
      if (matrix && (!Number.isFinite(det) || !det || !matrix.elements.every(Number.isFinite) ||
          matrix.elements[3] || matrix.elements[7] || matrix.elements[11] || matrix.elements[15] !== 1)) {
        throw new RangeError("Expected an invertible affine transform");
      }
      if (blend && (blend.weights.length !== rings.length ||
          !Array.from(blend.weights).every(w => Number.isFinite(w) && w >= 0 && w <= 1))) {
        throw new RangeError("Expected one weight per station");
      }
      // Legacy numeric bone selection clamps. A new skin must never silently
      // attach a station to a different joint or wrap a Uint16 skin index.
      const secondary = !blend ? 0 : typeof blend.bone === "number" ? blend.bone : this.resolveBoneIndex(blend.bone);
      if (blend && (!Number.isInteger(secondary) || !this.bones[secondary] || secondary > 65535)) {
        throw new RangeError("Invalid profile blend bone");
      }
      const { geometry, stations } = buildProfile(rings, { ...profile, sides, phase, capStart, capEnd });
      try {
        if (x !== 0 || z !== 0) geometry.translate(x, 0, z);
        if (matrix) geometry.applyMatrix4(matrix);
        const pos = geometry.getAttribute("position"), uv = geometry.getAttribute("uv");
        const normal = geometry.getAttribute("normal");
        const verts = stations.map((i, j) => {
          const ring = rings[i]!;
          return {
            skin: skins?.[i],
            ...this.makeVert(pos.getX(j), pos.getY(j), pos.getZ(j), ring[5] ?? color, ring[6] ?? glimmer,
              smoothNormals ? new THREE.Vector3().fromBufferAttribute(normal, j) : null,
              secondary, blend?.weights[i] ?? 0),
            uv: new THREE.Vector2(uv.getX(j), uv.getY(j)),
          };
        });
        const indices = geometry.index!;
        // Translations or extreme scales can collapse an otherwise sound profile
        // in Float32. Validate the complete transformed mesh before emitting any of it.
        if (matrix || x !== 0 || z !== 0) {
          for (let i = 0; i < indices.count; i += 3) {
            const a = verts[indices.getX(i)]!.p, b = verts[indices.getX(i + 1)]!.p, c = verts[indices.getX(i + 2)]!.p;
            const area = this.tmpE1.subVectors(b, a).cross(this.tmpE2.subVectors(c, a)).lengthSq();
            if (!area || !Number.isFinite(area)) throw new RangeError("Collapsed profile transform");
          }
        }
        for (let i = 0; i < indices.count; i += 3) {
          const a = verts[indices.getX(i)]!, b = verts[indices.getX(i + 1)]!, c = verts[indices.getX(i + 2)]!;
          if (det < 0) this.emitTri(a, c, b);
          else this.emitTri(a, b, c);
        }
      } finally {
        geometry.dispose();
      }
      return this;
    }
    const descending = rings[rings.length - 1]![0] < rings[0]![0];
    let prev: SculptVertex[] | null = null;
    for (let r = 0; r < rings.length; r++) {
      const spec = rings[r]!;
      const py = spec[0];
      const rx = spec[1];
      const rz = spec[2] ?? rx;
      const zOff = spec[3] ?? 0;
      const xOff = spec[4] ?? 0;
      const colHex = spec[5] ?? color;
      const glim = spec[6] ?? glimmer;
      const cur: SculptVertex[] = [];
      for (let k = 0; k < sides; k++) {
        const a = (TAU * k) / sides + phase;
        const sa = Math.sin(a);
        const ca = Math.cos(a);
        cur.push(
          this.makeVert(
            x + xOff + rx * sa,
            py,
            z + zOff + rz * ca,
            colHex,
            glim,
            smoothNormals ? new THREE.Vector3(sa, 0, ca) : null,
          ),
        );
      }
      if (prev) this.emitBand(prev, cur, descending);
      else if (capStart) this.emitCap(cur, descending);
      prev = cur;
    }
    if (prev && capEnd) this.emitCap(prev, !descending);
    return this;
    } finally {
      this.activePart = prevPart;
    }
  }

  /**
   * Analytic-normal ellipsoid / organic orb.
   */
  public ball(
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    color: number,
    segs = 8,
    glimmer = 0,
  ): this {
    if (rx <= 0 || ry <= 0 || rz <= 0 || segs < 3) return this;
    this.activePolish = this.currentPolish(0.14);
    let prev: SculptVertex[] | null = null;
    const rings = Math.max(4, Math.round(segs * 0.6));
    for (let r = 0; r <= rings; r++) {
      const phi = Math.PI * (r / rings - 0.5);
      const sp = Math.sin(phi);
      const cp = Math.cos(phi);
      const cur: SculptVertex[] = [];
      for (let k = 0; k < segs; k++) {
        const a = (TAU * k) / segs;
        const dx = cp * Math.sin(a);
        const dz = cp * Math.cos(a);
        const n = new THREE.Vector3(dx / rx, sp / ry, dz / rz);
        if (n.lengthSq() > 1e-12) n.normalize();
        cur.push(this.makeVert(x + dx * rx, y + sp * ry, z + dz * rz, color, glimmer, n));
      }
      if (prev) this.emitBand(prev, cur);
      prev = cur;
    }
    return this;
  }

  /**
   * Parallel-transport curved tube sweep along 3D control points `[x, y, z, radius, color?, glimmer?]`.
   */
  public sweep(
    points: readonly SculptSweepPointSpec[],
    color: number,
    sides = 6,
    glimmer = 0,
    options?: SculptSweepOptions,
  ): this {
    if (points.length < 2 || sides < 3) return this;
    this.activePolish = this.currentPolish(options?.polish ?? (sides >= 7 ? 0.22 : 0.42));
    const aspect = options?.aspect ?? 1;
    const smooth = options?.smoothNormals ?? sides >= 6;
    const openEnds = options?.openEnds ?? false;
    const capStart = options?.capStart ?? !openEnds;
    const capEnd = options?.capEnd ?? !openEnds;
    const secBone =
      options?.secondaryBone !== undefined ? this.resolveBoneIndex(options.secondaryBone) : 0;
    const secWgt = clamp(options?.secondaryWeight ?? 0, 0, 1);

    let refFrame: THREE.Vector3 | null = options?.initialNormal
      ? new THREE.Vector3(
          options.initialNormal[0],
          options.initialNormal[1],
          options.initialNormal[2],
        )
      : null;
    let prev: SculptVertex[] | null = null;

    for (let i = 0; i < points.length; i++) {
      const pt = points[i]!;
      const center = new THREE.Vector3(pt[0], pt[1], pt[2]);
      const rad = Math.max(0, pt[3]);
      const colHex = pt[4] ?? color;
      const glim = pt[5] ?? glimmer;

      const pNext = points[Math.min(points.length - 1, i + 1)]!;
      const pPrev = points[Math.max(0, i - 1)]!;
      const tangent = new THREE.Vector3(
        pNext[0] - pPrev[0],
        pNext[1] - pPrev[1],
        pNext[2] - pPrev[2],
      );
      if (tangent.lengthSq() < 1e-12) tangent.set(0, 1, 0);
      else tangent.normalize();

      if (!refFrame || refFrame.lengthSq() < 1e-10) {
        refFrame =
          Math.abs(tangent.z) < 0.92 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
      }
      refFrame.addScaledVector(tangent, -refFrame.dot(tangent));
      if (refFrame.lengthSq() < 1e-10) {
        refFrame.set(Math.abs(tangent.x) < 0.9 ? 1 : 0, Math.abs(tangent.x) < 0.9 ? 0 : 1, 0);
        refFrame.addScaledVector(tangent, -refFrame.dot(tangent));
      }
      refFrame.normalize();
      const binorm = tangent.clone().cross(refFrame).normalize();

      const cur: SculptVertex[] = [];
      for (let k = 0; k < sides; k++) {
        const a = (TAU * k) / sides;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const dir = refFrame
          .clone()
          .multiplyScalar(ca)
          .addScaledVector(binorm, sa * aspect);
        const wp = center.clone().addScaledVector(dir, rad);
        const normal = smooth
          ? refFrame
              .clone()
              .multiplyScalar(ca)
              .addScaledVector(binorm, sa / Math.max(0.15, aspect))
              .normalize()
          : null;
        cur.push(this.makeVert(wp.x, wp.y, wp.z, colHex, glim, normal, secBone, secWgt));
      }
      if (prev) this.emitBand(prev, cur);
      else if (capStart) this.emitCap(cur, false);
      prev = cur;
    }
    if (prev && capEnd) this.emitCap(prev, true);
    return this;
  }

  /**
   * 2.5D beveled armor plate, fin, blade, scale, or shield extruded around a **convex** 2D polygon
   * (uses centroid inset + fan triangulation; concave polygons are not supported).
   * Supports optional axis orientation ("z" | "x" | "y") or full 3D Matrix4 placement.
   */
  public plate(
    poly: readonly (readonly [number, number])[],
    centerOffset: number,
    halfThick: number,
    faceColor: number,
    rimColor = faceColor,
    apexColor = faceColor,
    glimmer = 0,
    options?: SculptPlateOptions,
  ): this {
    if (poly.length < 3) return this;
    this.activePolish = this.currentPolish(options?.polish ?? 0.77);
    const axis = options?.axis ?? "z";
    const mat = options?.matrix;
    const inset = clamp(options?.bevelInset ?? 0.87, 0.3, 0.98);

    let cx = 0;
    let cy = 0;
    let area2 = 0;
    for (let i = 0; i < poly.length; i++) {
      const [x0, y0] = poly[i]!;
      const [x1, y1] = poly[(i + 1) % poly.length]!;
      cx += x0;
      cy += y0;
      area2 += x0 * y1 - y0 * x1;
    }
    cx /= poly.length;
    cy /= poly.length;
    const ordered = area2 < 0 ? poly.slice().reverse() : poly;

    const mapPt = (u: number, v: number, depth: number, colHex: number): SculptVertex => {
      const p =
        axis === "x"
          ? new THREE.Vector3(depth, v, u)
          : axis === "y"
            ? new THREE.Vector3(u, depth, v)
            : new THREE.Vector3(u, v, depth);
      if (mat) p.applyMatrix4(mat);
      return this.makeVert(p.x, p.y, p.z, colHex, glimmer);
    };

    // Account for orientation-reversing axis permutations (x/y swap two coordinates => det = -1, z => det = +1)
    // combined with any reflection in the optional transform matrix (det < 0).
    const axisDetSign = axis === "z" ? 1 : -1;
    const matrixDetSign = mat && mat.determinant() < 0 ? -1 : 1;
    const invertWinding = axisDetSign * matrixDetSign < 0;

    const frontApex = mapPt(cx, cy, centerOffset + halfThick, apexColor);
    const backApex = mapPt(cx, cy, centerOffset - halfThick, apexColor);

    let firstEdge: SculptVertex[] | null = null;
    for (const side of [-1, 1] as const) {
      const outer = ordered.map(([px, py]) =>
        mapPt(px, py, centerOffset + side * halfThick * 0.38, rimColor),
      );
      const inner = ordered.map(([px, py]) =>
        mapPt(
          cx + (px - cx) * inset,
          cy + (py - cy) * inset,
          centerOffset + side * halfThick * 0.64,
          faceColor,
        ),
      );
      const flipSide = (side < 0) !== invertWinding;
      for (let i = 0; i < outer.length; i++) {
        const next = (i + 1) % outer.length;
        const apex = side > 0 ? frontApex : backApex;
        if (flipSide) this.emitTri(inner[next]!, inner[i]!, apex);
        else this.emitTri(inner[i]!, inner[next]!, apex);
        this.emitQuad(outer[i]!, outer[next]!, inner[next]!, inner[i]!, flipSide);
      }
      if (firstEdge) this.emitBand(firstEdge, outer, invertWinding);
      firstEdge = outer;
    }
    return this;
  }

  /**
   * Dual-bone weighted double-sided flowing cloth, cloak, banner, robe, or curved wing membrane
   * with configurable fold amplitudes and optional surface inlays.
   */
  public drape(
    rows: readonly SculptDrapeRowSpec[],
    secondaryBone: number | string,
    cols = 8,
    inlays: readonly SculptDrapeInlaySpec[] | null = null,
    options?: SculptDrapeOptions,
  ): this {
    if (rows.length < 2 || cols < 1) return this;
    this.activePolish = this.currentPolish(options?.polish ?? 0.04);
    const secIdx = this.resolveBoneIndex(secondaryBone);
    const foldLiftY = options?.foldLiftY ?? 0.11;
    const foldWaveY = options?.foldWaveY ?? 0.031;
    const foldWaveZ = options?.foldWaveZ ?? 0.04;
    const foldFreq = options?.foldFrequency ?? 1.0;
    const baseGlim = options?.glimmer ?? 0;
    const edgeGlim = options?.edgeGlimmer ?? baseGlim;
    const inlayOffsetZ = options?.inlayOffsetZ ?? -0.032;
    const doubleSided = options?.doubleSided ?? true;

    let prevRow: SculptVertex[] | null = null;
    const grid: SculptVertex[][] = [];

    for (let r = 0; r < rows.length; r++) {
      const [ox, oy, oz, halfW, arch, wgt, fillCol, edgeCol] = rows[r]!;
      const curRow: SculptVertex[] = [];
      for (let k = 0; k <= cols; k++) {
        const u = (k * 2) / cols - 1;
        const isEdge = k === 0 || k === cols;
        curRow.push(
          this.makeVert(
            ox + halfW * u,
            oy + wgt * (foldLiftY * Math.abs(u) + foldWaveY * Math.cos(4 * Math.PI * foldFreq * u)),
            oz + arch * u * u + foldWaveZ * Math.cos(3 * Math.PI * foldFreq * u),
            isEdge ? edgeCol : fillCol,
            isEdge ? edgeGlim : baseGlim,
            null,
            secIdx,
            wgt,
          ),
        );
      }
      if (prevRow) {
        for (let k = 0; k < cols; k++) {
          this.emitQuad(prevRow[k]!, prevRow[k + 1]!, curRow[k + 1]!, curRow[k]!);
          if (doubleSided) {
            this.emitQuad(prevRow[k]!, prevRow[k + 1]!, curRow[k + 1]!, curRow[k]!, true);
          }
        }
      }
      grid.push(curRow);
      prevRow = curRow;
    }

    if (!inlays || inlays.length === 0) return this;

    const sampleInlayVert = (
      u: number,
      rowCoord: number,
      color: number,
      glimmerVal: number,
    ): SculptVertex => {
      const colCoord = ((u + 1) * cols) / 2;
      const ci = Math.min(cols - 1, Math.max(0, Math.floor(colCoord)));
      const cf = colCoord - ci;
      const ri = Math.min(grid.length - 2, Math.max(0, Math.floor(rowCoord)));
      const rf = rowCoord - ri;
      const v00 = grid[ri]![ci]!;
      const v10 = grid[ri]![ci + 1]!;
      const v01 = grid[ri + 1]![ci]!;
      const v11 = grid[ri + 1]![ci + 1]!;
      const tri = cf >= rf ? [v00, v10, v11] : [v00, v01, v11];
      const bary = [1 - Math.max(cf, rf), Math.abs(cf - rf), Math.min(cf, rf)];
      const pt = new THREE.Vector3(0, 0, inlayOffsetZ);
      let wAcc = 0;
      for (let t = 0; t < 3; t++) {
        pt.addScaledVector(tri[t]!.p, bary[t]!);
        wAcc += tri[t]!.w * bary[t]!;
      }
      return this.makeVert(pt.x, pt.y, pt.z, color, glimmerVal, null, secIdx, wAcc);
    };

    for (const inlay of inlays) {
      const [poly, color, glim = 0.31] = inlay;
      const verts = poly.map(([u, rc]) => sampleInlayVert(u, rc, color, glim));
      for (let i = 2; i < verts.length; i++) {
        this.emitTri(verts[0]!, verts[i - 1]!, verts[i]!);
        if (doubleSided) this.emitTri(verts[0]!, verts[i]!, verts[i - 1]!);
      }
    }
    return this;
  }

  /**
   * Free-form double-sided weighted membrane/ribbon patch defined by a 2D grid of 3D points.
   * Ideal for scalloped dragon wing membranes stretched organically between curved finger bones.
   */
  public membraneGrid(
    grid: readonly (readonly SculptRibbonPoint[])[],
    options?: { readonly polish?: number; readonly doubleSided?: boolean },
  ): this {
    if (grid.length < 2) return this;
    this.activePolish = this.currentPolish(options?.polish ?? 0.08);
    const doubleSided = options?.doubleSided ?? true;
    const rows: SculptVertex[][] = grid.map((row) =>
      row.map((pt) => {
        const sec = pt.secondaryBone !== undefined ? this.resolveBoneIndex(pt.secondaryBone) : 0;
        return this.makeVert(
          pt.position[0],
          pt.position[1],
          pt.position[2],
          pt.color,
          pt.glimmer ?? 0,
          null,
          sec,
          pt.secondaryWeight ?? 0,
        );
      }),
    );

    for (let r = 0; r < rows.length - 1; r++) {
      const r0 = rows[r]!;
      const r1 = rows[r + 1]!;
      const cols = Math.min(r0.length, r1.length);
      for (let c = 0; c < cols - 1; c++) {
        this.emitQuad(r0[c]!, r0[c + 1]!, r1[c + 1]!, r1[c]!);
        if (doubleSided) {
          this.emitQuad(r0[c]!, r0[c + 1]!, r1[c + 1]!, r1[c]!, true);
        }
      }
    }
    return this;
  }

  /**
   * Pentagonal or multi-faceted glowing crystal / gem / fang / arcane shard.
   */
  public gem(
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    color: number,
    glimmer = 0.65,
    sides = 5,
  ): this {
    return this.loft(
      x,
      z,
      [
        [y - ry, 0],
        [y, rx, rz],
        [y + ry, 0],
      ],
      color,
      sides,
      glimmer,
    );
  }

  /**
   * Finalize geometry, run 64×64×96 voxel AO baking (unless disabled), and return a reusable template.
   */
  public compile(): CompiledSculptTemplate {
    if (this.bones.length === 0) {
      this.joint("root", -1, 0, 0, 0);
    }

    const posCopy = this.pos.slice();
    const normCopy = this.norm.slice();
    const colCopy = this.col.slice();
    const glimmerCopy = this.glimmerAttr.slice();

    if (this.bakeAO && posCopy.length >= 9) {
      bakeVoxelAO(posCopy, normCopy, colCopy, glimmerCopy, this.voxelAOOptions);
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.Float32BufferAttribute(posCopy, 3));
    geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normCopy, 3));
    if (this.uv) geometry.setAttribute("uv", new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.ranges.length > 1 || this.ranges.some((r) => r.part !== null)) {
      geometry.userData.pressmakeParts = this.ranges.map(({ bone, part, start, count }) => ({
        id: part ?? (this.bones[bone]!.name || String(bone)),
        start,
        count,
      }));
    }
    geometry.setAttribute("color", new THREE.Float32BufferAttribute(colCopy, 3));
    geometry.setAttribute("glimmer", new THREE.Float32BufferAttribute(glimmerCopy, 1));
    geometry.setAttribute("polish", new THREE.Float32BufferAttribute(this.polishAttr.slice(), 1));
    geometry.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(this.skinIdx.slice(), 4));
    geometry.setAttribute("skinWeight", new THREE.Float32BufferAttribute(this.skinWgt.slice(), 4));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();

    const vertexCount = Math.floor(posCopy.length / 3);
    return {
      geometry,
      bones: this.bones.map((b) => ({ ...b })),
      vertexCount,
      triangleCount: Math.floor(vertexCount / 3),
      boneCount: this.bones.length,
    };
  }

  /** Compile and immediately instantiate a bound SkinnedMesh + Skeleton + Material handle. */
  public build(
    options: Omit<InstantiateSculptOptions<THREE.MeshStandardMaterial>, "material" | "materialMode"> & {
      readonly materialMode: "standard" | "pbr";
    },
  ): SculptedRigHandle<THREE.MeshStandardMaterial>;
  public build(
    options: Omit<InstantiateSculptOptions<THREE.MeshPhongMaterial>, "material" | "materialMode"> & {
      readonly materialMode: "rim";
    },
  ): SculptedRigHandle<THREE.MeshPhongMaterial>;
  public build<M extends THREE.Material>(
    options: Omit<InstantiateSculptOptions<M>, "material"> & { readonly material: M },
  ): SculptedRigHandle<M>;
  public build<M extends THREE.Material = THREE.MeshStandardMaterial | THREE.MeshPhongMaterial>(
    options?: InstantiateSculptOptions<M>,
  ): SculptedRigHandle<M>;
  public build<M extends THREE.Material = THREE.MeshStandardMaterial | THREE.MeshPhongMaterial>(
    options: InstantiateSculptOptions<M> = {},
  ): SculptedRigHandle<M> {
    const template = this.compile();
    return instantiateSculptedRig(template, options, true);
  }
}

export function createProceduralSculptBuilder(
  options?: ProceduralSculptBuilderOptions,
): ProceduralSculptBuilder {
  return new ProceduralSculptBuilder(options);
}

/**
 * Instantiates a live `THREE.SkinnedMesh` + `THREE.Skeleton` + `THREE.Bone` hierarchy
 * from a compiled procedural sculpt template.
 */
export function instantiateSculptedRig(
  template: CompiledSculptTemplate,
  options: Omit<InstantiateSculptOptions<THREE.MeshStandardMaterial>, "material" | "materialMode"> & {
    readonly materialMode: "standard" | "pbr";
  },
  ownsGeometry?: boolean,
): SculptedRigHandle<THREE.MeshStandardMaterial>;
export function instantiateSculptedRig(
  template: CompiledSculptTemplate,
  options: Omit<InstantiateSculptOptions<THREE.MeshPhongMaterial>, "material" | "materialMode"> & {
    readonly materialMode: "rim";
  },
  ownsGeometry?: boolean,
): SculptedRigHandle<THREE.MeshPhongMaterial>;
export function instantiateSculptedRig<M extends THREE.Material>(
  template: CompiledSculptTemplate,
  options: Omit<InstantiateSculptOptions<M>, "material"> & { readonly material: M },
  ownsGeometry?: boolean,
): SculptedRigHandle<M>;
export function instantiateSculptedRig<
  M extends THREE.Material = THREE.MeshStandardMaterial | THREE.MeshPhongMaterial,
>(
  template: CompiledSculptTemplate,
  options?: InstantiateSculptOptions<M>,
  ownsGeometry?: boolean,
): SculptedRigHandle<M>;
export function instantiateSculptedRig<
  M extends THREE.Material = THREE.MeshStandardMaterial | THREE.MeshPhongMaterial,
>(
  template: CompiledSculptTemplate,
  options: InstantiateSculptOptions<M> = {},
  ownsGeometry = false,
): SculptedRigHandle<M> {
  const name = options.name ?? "ProceduralSculpt";
  const ownsMaterial = !options.material;
  const material = (options.material ??
    (options.materialMode === "standard"
      ? new THREE.MeshStandardMaterial({
          vertexColors: true,
          roughness: 1,
          metalness: 0,
          side: options.materialOptions?.side ?? THREE.FrontSide,
        })
      : options.materialMode === "pbr"
        ? createSculptedPbrMaterial(options.materialOptions)
        : createSculptedRimMaterial(options.materialOptions))) as M;

  const mesh = new THREE.SkinnedMesh<THREE.BufferGeometry, M>(template.geometry, material);
  mesh.name = name;

  const boneMap: Record<string, THREE.Bone> = Object.create(null);
  const boneList: THREE.Bone[] = [];

  for (const def of template.bones) {
    const bone = new THREE.Bone();
    bone.name = def.name;
    boneMap[def.name] = bone;
    boneList.push(bone);

    const parentBone =
      typeof def.parent === "string"
        ? boneMap[def.parent]
        : def.parent >= 0
          ? boneList[def.parent]
          : undefined;

    bone.position.set(def.x, def.y, def.z);
    if (parentBone) {
      const parentOrigin = parentBone.userData.origin as THREE.Vector3;
      bone.position.sub(parentOrigin);
      parentBone.add(bone);
    } else {
      mesh.add(bone);
    }
    bone.userData.origin = new THREE.Vector3(def.x, def.y, def.z);
    bone.userData.rest = bone.position.clone();
  }

  const skeleton = new THREE.Skeleton(boneList);
  mesh.bind(skeleton);

  if (template.geometry.boundingSphere) {
    const pad = Math.max(1, options.boundsRadiusScale ?? 1.9);
    mesh.boundingSphere = new THREE.Sphere(
      template.geometry.boundingSphere.center.clone(),
      template.geometry.boundingSphere.radius * pad,
    );
  }

  mesh.castShadow = options.castShadow ?? true;
  mesh.receiveShadow = options.receiveShadow ?? true;

  const root = new THREE.Group();
  root.name = `${name}_Root`;
  root.add(mesh);

  const rawParts = template.geometry.userData.pressmakeParts as
    | readonly { readonly id: string; readonly start: number; readonly count: number }[]
    | undefined;
  const parts: Record<string, SculptedPartRange> = Object.create(null);
  if (rawParts) {
    for (const entry of rawParts) {
      if (!(entry.id in parts)) {
        parts[entry.id] = { start: entry.start, count: entry.count };
      }
    }
  }

  let disposed = false;
  return {
    root,
    mesh,
    skeleton,
    bones: boneMap,
    boneList,
    parts,
    material,
    stats: {
      vertices: template.vertexCount,
      triangles: template.triangleCount,
      bones: template.boneCount,
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      skeleton.dispose();
      if (ownsMaterial) {
        material.dispose();
      }
      if (ownsGeometry) {
        template.geometry.dispose();
      }
      root.removeFromParent();
    },
  };
}
