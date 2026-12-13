/**
 * Runespire Vale (圣符峡谷) — Vision, High-Ground Occlusion, Tree LOS, True Sight & 168x168 Fog of War
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import type { ElevationTier, FactionId, MapTopology, ObstacleTreeDef, TeamId, UnitKind } from "../types.ts";

export const FOG_GRID_SIZE = 168;
export const CLOSE_REVEAL_RADIUS = 2.8;
export const CLOSE_REVEAL_RADIUS_SQ = CLOSE_REVEAL_RADIUS * CLOSE_REVEAL_RADIUS;
export const UPHILL_VISION_RADIUS = 5.35;
export const UPHILL_VISION_RADIUS_SQ = UPHILL_VISION_RADIUS * UPHILL_VISION_RADIUS;
export const SENTRY_TRUE_SIGHT_RADIUS = 10.0;
export const BUILDING_TRUE_SIGHT_RADIUS = 8.5;

const TREE_CELL_SIZE = 4;
const TREE_GRID_MIN = -50;
const TREE_GRID_DIM = 26;

export interface VisionUnitLike {
  readonly id: number;
  readonly kind: UnitKind;
  readonly team: FactionId;
  readonly x: number;
  readonly z: number;
  readonly visionRadius: number;
  readonly elevationTier: ElevationTier;
  readonly dead: boolean;
  readonly invisible: boolean;
  readonly wardKind?: "ward_obs" | "ward_sentry";
}

export interface TreeSpatialGrid {
  readonly cells: readonly (readonly ObstacleTreeDef[])[];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function cellIndex(coord: number): number {
  return clamp(Math.floor((coord - TREE_GRID_MIN) / TREE_CELL_SIZE), 0, TREE_GRID_DIM - 1);
}

export function createTreeSpatialGrid(trees: readonly ObstacleTreeDef[]): TreeSpatialGrid {
  const cells: ObstacleTreeDef[][] = Array.from(
    { length: TREE_GRID_DIM * TREE_GRID_DIM },
    () => [],
  );
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i]!;
    const cx = cellIndex(t.x);
    const cz = cellIndex(t.z);
    cells[cz * TREE_GRID_DIM + cx]!.push(t);
  }
  return { cells };
}

/**
 * Segment-circle intersection test against the 298-tree spatial grid.
 * Units within 2.8m always have line of sight.
 */
export function hasTreeLineOfSight(
  treeGrid: TreeSpatialGrid,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): boolean {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq <= CLOSE_REVEAL_RADIUS_SQ) return true;

  const minCx = cellIndex(Math.min(ax, bx) - 1.1);
  const maxCx = cellIndex(Math.max(ax, bx) + 1.1);
  const minCz = cellIndex(Math.min(az, bz) - 1.1);
  const maxCz = cellIndex(Math.max(az, bz) + 1.1);
  const invLenSq = 1 / lenSq;

  for (let cz = minCz; cz <= maxCz; cz++) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      const bucket = treeGrid.cells[cz * TREE_GRID_DIM + cx]!;
      for (let i = 0; i < bucket.length; i++) {
        const tree = bucket[i]!;
        const t = clamp(((tree.x - ax) * dx + (tree.z - az) * dz) * invLenSq, 0, 1);
        const px = ax + dx * t - tree.x;
        const pz = az + dz * t - tree.z;
        const r = tree.radius;
        if (px * px + pz * pz < r * r) {
          return false;
        }
      }
    }
  }
  return true;
}

export function isNearAnyTree(
  treeGrid: TreeSpatialGrid,
  x: number,
  z: number,
  maxDist: number,
): boolean {
  const minCx = cellIndex(x - maxDist - 1);
  const maxCx = cellIndex(x + maxDist + 1);
  const minCz = cellIndex(z - maxDist - 1);
  const maxCz = cellIndex(z + maxDist + 1);
  const maxDistSq = maxDist * maxDist;

  for (let cz = minCz; cz <= maxCz; cz++) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      const bucket = treeGrid.cells[cz * TREE_GRID_DIM + cx]!;
      for (let i = 0; i < bucket.length; i++) {
        const tree = bucket[i]!;
        const dx = tree.x - x;
        const dz = tree.z - z;
        if (dx * dx + dz * dz <= maxDistSq) {
          return true;
        }
      }
    }
  }
  return false;
}

export function getEffectiveVisionRadius(unit: VisionUnitLike, duskFactor: number): number {
  if (unit.kind === "tower" || unit.kind === "core" || unit.kind === "ward") {
    return unit.visionRadius;
  }
  return unit.visionRadius * (1 - 0.23 * duskFactor);
}

export function canViewerSeePoint(
  treeGrid: TreeSpatialGrid,
  viewer: VisionUnitLike,
  targetX: number,
  targetZ: number,
  targetTier: ElevationTier,
  duskFactor: number,
): boolean {
  if (viewer.dead) return false;
  const dx = targetX - viewer.x;
  const dz = targetZ - viewer.z;
  const distSq = dx * dx + dz * dz;
  const effVision = getEffectiveVisionRadius(viewer, duskFactor);
  if (distSq > effVision * effVision) return false;

  // Point-blank visibility overrides high ground & trees
  if (distSq <= CLOSE_REVEAL_RADIUS_SQ) return true;

  // High-ground occlusion for non-building, non-ward units
  const isStructureOrWard =
    viewer.kind === "tower" || viewer.kind === "core" || viewer.kind === "ward";
  if (!isStructureOrWard && viewer.elevationTier < targetTier && distSq > UPHILL_VISION_RADIUS_SQ) {
    return false;
  }

  return hasTreeLineOfSight(treeGrid, viewer.x, viewer.z, targetX, targetZ);
}

export function isDetectedByTrueSight(
  targetX: number,
  targetZ: number,
  viewerTeam: TeamId,
  allUnits: readonly VisionUnitLike[],
): boolean {
  const sentrySq = SENTRY_TRUE_SIGHT_RADIUS * SENTRY_TRUE_SIGHT_RADIUS;
  const bldgSq = BUILDING_TRUE_SIGHT_RADIUS * BUILDING_TRUE_SIGHT_RADIUS;

  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i]!;
    if (u.dead || u.team !== viewerTeam) continue;
    if (u.kind === "ward" && u.wardKind === "ward_sentry") {
      const dx = u.x - targetX;
      const dz = u.z - targetZ;
      if (dx * dx + dz * dz <= sentrySq) return true;
    } else if (u.kind === "tower" || u.kind === "core") {
      const dx = u.x - targetX;
      const dz = u.z - targetZ;
      if (dx * dx + dz * dz <= bldgSq) return true;
    }
  }
  return false;
}

/**
 * Determines whether `target` is currently visible to `viewerTeam`.
 */
export function isUnitVisibleToTeam(
  treeGrid: TreeSpatialGrid,
  target: VisionUnitLike,
  viewerTeam: TeamId,
  allUnits: readonly VisionUnitLike[],
  duskFactor: number,
): boolean {
  if (target.team === viewerTeam) return true;

  const needsTrueSight = target.invisible || target.kind === "ward";
  if (needsTrueSight) {
    if (!isDetectedByTrueSight(target.x, target.z, viewerTeam, allUnits)) {
      return false;
    }
    // Enemy wards detected by a sentry lantern are revealed within true-sight range
    if (target.kind === "ward") {
      return true;
    }
  }

  for (let i = 0; i < allUnits.length; i++) {
    const viewer = allUnits[i]!;
    if (viewer.dead || viewer.team !== viewerTeam) continue;
    if (canViewerSeePoint(treeGrid, viewer, target.x, target.z, target.elevationTier, duskFactor)) {
      return true;
    }
  }

  return false;
}

/**
 * Generates a 168x168 fog-of-war visibility grid (`0` = fogged, `255` = visible) for `viewerTeam`.
 */
export function computeFogGrid(
  treeGrid: TreeSpatialGrid,
  topology: MapTopology,
  viewerTeam: TeamId,
  allUnits: readonly VisionUnitLike[],
  duskFactor: number,
  out?: Uint8Array,
): Uint8Array {
  const grid = out && out.length === FOG_GRID_SIZE * FOG_GRID_SIZE
    ? out
    : new Uint8Array(FOG_GRID_SIZE * FOG_GRID_SIZE);
  grid.fill(0);

  const half = topology.worldHalfExtent; // 50
  const span = half * 2; // 100
  const cellStep = span / FOG_GRID_SIZE;

  for (let uIdx = 0; uIdx < allUnits.length; uIdx++) {
    const viewer = allUnits[uIdx]!;
    if (viewer.dead || viewer.team !== viewerTeam) continue;
    const effR = getEffectiveVisionRadius(viewer, duskFactor);
    if (effR <= 0) continue;

    const minGx = clamp(Math.floor(((viewer.x - effR + half) / span) * FOG_GRID_SIZE), 0, FOG_GRID_SIZE - 1);
    const maxGx = clamp(Math.ceil(((viewer.x + effR + half) / span) * FOG_GRID_SIZE), 0, FOG_GRID_SIZE - 1);
    const minGz = clamp(Math.floor(((viewer.z - effR + half) / span) * FOG_GRID_SIZE), 0, FOG_GRID_SIZE - 1);
    const maxGz = clamp(Math.ceil(((viewer.z + effR + half) / span) * FOG_GRID_SIZE), 0, FOG_GRID_SIZE - 1);

    for (let gz = minGz; gz <= maxGz; gz++) {
      const wz = -half + (gz + 0.5) * cellStep;
      const rowOffset = gz * FOG_GRID_SIZE;
      for (let gx = minGx; gx <= maxGx; gx++) {
        if (grid[rowOffset + gx] === 255) continue;
        const wx = -half + (gx + 0.5) * cellStep;
        const tier = topology.sampleElevationTier(wx, wz);
        if (canViewerSeePoint(treeGrid, viewer, wx, wz, tier, duskFactor)) {
          grid[rowOffset + gx] = 255;
        }
      }
    }
  }

  return grid;
}
