/**
 * Runespire Vale (圣符峡谷) — 1:1 Port of Original 168×168 Fog-of-War & Elevation/Tree LOS Vision
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import { sampleElevationTier } from "../data/map-topology.ts";
import type { ElevationTier, FactionId, ObstacleTreeDef, TeamId, UnitKind } from "../types.ts";
import { pointToSegmentDistSq } from "./nav.ts";

export const FOG_GRID_SIZE = 168;
export const CLOSE_REVEAL_RADIUS = 2.8;
export const UPHILL_VISION_RADIUS = 5.35;
export const SENTRY_TRUE_SIGHT_RADIUS = 10.0;
export const BUILDING_TRUE_SIGHT_RADIUS = 8.5;

const TREE_CELL_SIZE = 4;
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
  readonly trees: readonly ObstacleTreeDef[];
  readonly buckets: readonly (readonly ObstacleTreeDef[])[];
}

function clampInt(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function bucketCoord(v: number): number {
  return clampInt(Math.floor((v + 50) / TREE_CELL_SIZE), 0, TREE_GRID_DIM - 1);
}

export function createTreeSpatialGrid(trees: readonly ObstacleTreeDef[]): TreeSpatialGrid {
  const buckets: ObstacleTreeDef[][] = Array.from(
    { length: TREE_GRID_DIM * TREE_GRID_DIM },
    () => [],
  );
  for (let i = 0; i < trees.length; i++) {
    const t = trees[i]!;
    const x0 = bucketCoord(t.x - 2.4);
    const x1 = bucketCoord(t.x + 2.4);
    const z0 = bucketCoord(t.z - 2.4);
    const z1 = bucketCoord(t.z + 2.4);
    for (let bx = x0; bx <= x1; bx++) {
      for (let bz = z0; bz <= z1; bz++) {
        buckets[bx + TREE_GRID_DIM * bz]!.push(t);
      }
    }
  }
  return { trees, buckets };
}

export function hasTreeLineOfSight(
  treeGrid: TreeSpatialGrid,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  pad = 0,
): boolean {
  const d2 = (bx - ax) ** 2 + (bz - az) ** 2;
  if (d2 < CLOSE_REVEAL_RADIUS * CLOSE_REVEAL_RADIUS && pad === 0) return true;
  const dx = bx - ax;
  const dz = bz - az;
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dz)) / 3));
  const a = { x: ax, z: az };
  const b = { x: bx, z: bz };
  let prev: readonly ObstacleTreeDef[] | null = null;
  for (let i = 0; i <= steps; i++) {
    const cell = treeGrid.buckets[bucketCoord(ax + (dx * i) / steps) + TREE_GRID_DIM * bucketCoord(az + (dz * i) / steps)]!;
    if (cell !== prev) {
      prev = cell;
      for (let k = 0; k < cell.length; k++) {
        const t = cell[k]!;
        if (pointToSegmentDistSq(t.x, t.z, a, b) < (t.radius + pad) ** 2 - 2e-4) {
          return false;
        }
      }
    }
  }
  return true;
}

export function isNearAnyTree(treeGrid: TreeSpatialGrid, x: number, z: number): boolean {
  const cell = treeGrid.buckets[bucketCoord(x) + TREE_GRID_DIM * bucketCoord(z)]!;
  for (let i = 0; i < cell.length; i++) {
    const t = cell[i]!;
    if ((x - t.x) ** 2 + (z - t.z) ** 2 < (t.radius + 2.2) ** 2) return true;
  }
  return false;
}

export function getEffectiveVisionRadius(unit: Pick<VisionUnitLike, "kind" | "visionRadius">, duskFactor: number): number {
  if (unit.kind === "tower" || unit.kind === "core" || unit.kind === "ward") {
    return unit.visionRadius;
  }
  return unit.visionRadius * (1 - 0.23 * duskFactor);
}

export function canViewerSeePoint(
  treeGrid: TreeSpatialGrid,
  viewer: VisionUnitLike,
  tx: number,
  tz: number,
  targetTier: ElevationTier,
  duskFactor: number,
): boolean {
  const r = getEffectiveVisionRadius(viewer, duskFactor);
  const d2 = (viewer.x - tx) ** 2 + (viewer.z - tz) ** 2;
  if (d2 > r * r) return false;
  if (d2 < CLOSE_REVEAL_RADIUS * CLOSE_REVEAL_RADIUS) return true;
  if (
    d2 > UPHILL_VISION_RADIUS * UPHILL_VISION_RADIUS &&
    viewer.kind !== "ward" &&
    viewer.kind !== "tower" &&
    viewer.kind !== "core" &&
    viewer.elevationTier < targetTier
  ) {
    return false;
  }
  return hasTreeLineOfSight(treeGrid, viewer.x, viewer.z, tx, tz, 0);
}

export function isDetectedByTrueSight(
  allUnits: readonly VisionUnitLike[],
  target: Pick<VisionUnitLike, "x" | "z">,
  viewerTeam: TeamId,
): boolean {
  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i]!;
    if (u.dead || u.team !== viewerTeam) continue;
    if (u.kind === "ward" && u.wardKind === "ward_sentry") {
      if ((target.x - u.x) ** 2 + (target.z - u.z) ** 2 <= SENTRY_TRUE_SIGHT_RADIUS ** 2) {
        return true;
      }
    } else if (u.kind === "tower" || u.kind === "core") {
      if ((target.x - u.x) ** 2 + (target.z - u.z) ** 2 < BUILDING_TRUE_SIGHT_RADIUS ** 2) {
        return true;
      }
    }
  }
  return false;
}

export function isUnitVisibleToTeam(
  treeGrid: TreeSpatialGrid,
  allUnits: readonly VisionUnitLike[],
  target: VisionUnitLike,
  viewerTeam: TeamId,
  duskFactor: number,
): boolean {
  if (target.team === viewerTeam || target.kind === "tower" || target.kind === "core") {
    return true;
  }
  if ((target.invisible || target.kind === "ward") && !isDetectedByTrueSight(allUnits, target, viewerTeam)) {
    return false;
  }
  for (let i = 0; i < allUnits.length; i++) {
    const v = allUnits[i]!;
    if (v.dead || v.team !== viewerTeam) continue;
    if (canViewerSeePoint(treeGrid, v, target.x, target.z, target.elevationTier, duskFactor)) {
      return true;
    }
  }
  return false;
}

/**
 * Computes the 168×168 Fog of War alpha grid (0 = hidden, 255 = fully visible) matching original `rM`.
 */
export function computeFogGrid(
  treeGrid: TreeSpatialGrid,
  units: readonly VisionUnitLike[],
  viewerTeam: TeamId,
  duskFactor: number,
  outBuffer?: Uint8Array,
): Uint8Array {
  const buf = outBuffer && outBuffer.length === FOG_GRID_SIZE * FOG_GRID_SIZE
    ? outBuffer
    : new Uint8Array(FOG_GRID_SIZE * FOG_GRID_SIZE);
  buf.fill(0);

  const span = 144;
  const halfSpan = 72;
  const cellStep = span / FOG_GRID_SIZE;

  for (let i = 0; i < units.length; i++) {
    const u = units[i]!;
    if (u.dead || u.team !== viewerTeam) continue;
    const r = getEffectiveVisionRadius(u, duskFactor);
    const gx0 = clampInt(Math.floor((u.x + halfSpan - r) / cellStep), 0, FOG_GRID_SIZE - 1);
    const gz0 = clampInt(Math.floor((u.z + halfSpan - r) / cellStep), 0, FOG_GRID_SIZE - 1);
    const gx1 = clampInt(Math.ceil((u.x + halfSpan + r) / cellStep), 0, FOG_GRID_SIZE - 1);
    const gz1 = clampInt(Math.ceil((u.z + halfSpan + r) / cellStep), 0, FOG_GRID_SIZE - 1);
    for (let gz = gz0; gz <= gz1; gz++) {
      const wz = (gz + 0.5) * cellStep - halfSpan;
      for (let gx = gx0; gx <= gx1; gx++) {
        const idx = gz * FOG_GRID_SIZE + gx;
        if (buf[idx] === 255) continue;
        const wx = (gx + 0.5) * cellStep - halfSpan;
        const tier = sampleElevationTier(wx, wz);
        if (canViewerSeePoint(treeGrid, u, wx, wz, tier, duskFactor)) {
          buf[idx] = 255;
        }
      }
    }
  }
  return buf;
}
