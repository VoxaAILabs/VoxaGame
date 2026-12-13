/**
 * Runespire Vale (圣符峡谷) — 93x93 Navigation Grid, A* Pathfinding & Continuous Joystick Movement
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import type { MapTopology, ObstacleTreeDef, Vec2 } from "../types.ts";

export const NAV_GRID_SIZE = 93; // [-46, 46] at 1m resolution
export const NAV_HALF_EXTENT = 46;
const TREE_GRID_CELL = 4;
const TREE_GRID_MIN = -50;
const TREE_GRID_DIM = 26; // covers [-50, 54)
const SQRT2 = Math.SQRT2;

export interface DynamicObstacleCircle {
  readonly id: number;
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly alive: boolean;
}

export interface MovableBody {
  readonly id?: number;
  x: number;
  z: number;
  yaw: number;
  readonly bodyRadius: number;
  currentSpeed: number;
  bypassObstacleId?: number | null;
  bypassSide?: number;
  bypassDirX?: number;
  bypassDirZ?: number;
}

export interface ContinuousMoveOptions {
  readonly ignoreBypassObstacleId?: number | null;
  /**
   * Keep committed bypass side across ticks for steady lane-marching creeps.
   * Defaults to false so manual joystick, chases, and neutrals prioritize direct
   * walkable travel and never move backward along a changed direction.
   */
  readonly keepBypassMemory?: boolean;
}

export interface NavGrid {
  readonly size: number;
  readonly halfExtent: number;
  readonly staticBlocked: Uint8Array;
  readonly trees: readonly ObstacleTreeDef[];
  readonly treeCells: readonly (readonly ObstacleTreeDef[])[];
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function worldToGrid(coord: number): number {
  return clamp(Math.round(coord + NAV_HALF_EXTENT), 0, NAV_GRID_SIZE - 1);
}

function gridToWorld(idx: number): number {
  return idx - NAV_HALF_EXTENT;
}

function treeCellCoord(coord: number): number {
  return clamp(Math.floor((coord - TREE_GRID_MIN) / TREE_GRID_CELL), 0, TREE_GRID_DIM - 1);
}

export function createNavGrid(topology: MapTopology): NavGrid {
  const staticBlocked = new Uint8Array(NAV_GRID_SIZE * NAV_GRID_SIZE);
  const treeBuckets: ObstacleTreeDef[][] = Array.from(
    { length: TREE_GRID_DIM * TREE_GRID_DIM },
    () => [],
  );

  for (const tree of topology.trees) {
    const cx = treeCellCoord(tree.x);
    const cz = treeCellCoord(tree.z);
    treeBuckets[cz * TREE_GRID_DIM + cx]!.push(tree);

    const padR = tree.radius + 0.38;
    const minIx = worldToGrid(tree.x - padR);
    const maxIx = worldToGrid(tree.x + padR);
    const minIz = worldToGrid(tree.z - padR);
    const maxIz = worldToGrid(tree.z + padR);
    const rSq = padR * padR;
    for (let iz = minIz; iz <= maxIz; iz++) {
      const wz = gridToWorld(iz);
      for (let ix = minIx; ix <= maxIx; ix++) {
        const wx = gridToWorld(ix);
        const dx = wx - tree.x;
        const dz = wz - tree.z;
        if (dx * dx + dz * dz <= rSq) {
          staticBlocked[iz * NAV_GRID_SIZE + ix] = 1;
        }
      }
    }
  }

  // Keep fountains and core spawn plazas clear
  for (const fountain of topology.fountains) {
    const minIx = worldToGrid(fountain.position.x - 4);
    const maxIx = worldToGrid(fountain.position.x + 4);
    const minIz = worldToGrid(fountain.position.z - 4);
    const maxIz = worldToGrid(fountain.position.z + 4);
    for (let iz = minIz; iz <= maxIz; iz++) {
      for (let ix = minIx; ix <= maxIx; ix++) {
        staticBlocked[iz * NAV_GRID_SIZE + ix] = 0;
      }
    }
  }

  return {
    size: NAV_GRID_SIZE,
    halfExtent: NAV_HALF_EXTENT,
    staticBlocked,
    trees: topology.trees,
    treeCells: treeBuckets,
  };
}

/**
 * Checks if a circle of `radius` at `(x, z)` collides with map bounds, trees, or living buildings.
 */
export function isPositionBlocked(
  nav: NavGrid,
  x: number,
  z: number,
  radius: number,
  buildings?: readonly DynamicObstacleCircle[],
): boolean {
  const limit = nav.halfExtent - radius;
  if (x < -limit || x > limit || z < -limit || z > limit) {
    return true;
  }

  const minCx = treeCellCoord(x - radius - 1.2);
  const maxCx = treeCellCoord(x + radius + 1.2);
  const minCz = treeCellCoord(z - radius - 1.2);
  const maxCz = treeCellCoord(z + radius + 1.2);

  for (let cz = minCz; cz <= maxCz; cz++) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      const bucket = nav.treeCells[cz * TREE_GRID_DIM + cx]!;
      for (let i = 0; i < bucket.length; i++) {
        const tree = bucket[i]!;
        const minDist = radius + tree.radius * 0.88;
        const dx = x - tree.x;
        const dz = z - tree.z;
        if (dx * dx + dz * dz < minDist * minDist) {
          return true;
        }
      }
    }
  }

  if (buildings) {
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i]!;
      if (!b.alive) continue;
      const minDist = radius + b.radius;
      const dx = x - b.x;
      const dz = z - b.z;
      if (dx * dx + dz * dz < minDist * minDist) {
        return true;
      }
    }
  }

  return false;
}

function isCellBlocked(
  nav: NavGrid,
  ix: number,
  iz: number,
  buildings?: readonly DynamicObstacleCircle[],
): boolean {
  if (ix < 0 || ix >= NAV_GRID_SIZE || iz < 0 || iz >= NAV_GRID_SIZE) return true;
  if (nav.staticBlocked[iz * NAV_GRID_SIZE + ix] === 1) return true;
  if (buildings) {
    const wx = gridToWorld(ix);
    const wz = gridToWorld(iz);
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i]!;
      if (!b.alive) continue;
      const r = b.radius + 0.45;
      const dx = wx - b.x;
      const dz = wz - b.z;
      if (dx * dx + dz * dz < r * r) return true;
    }
  }
  return false;
}

function findNearestWalkableCell(
  nav: NavGrid,
  startIx: number,
  startIz: number,
  buildings?: readonly DynamicObstacleCircle[],
): [number, number] {
  if (!isCellBlocked(nav, startIx, startIz, buildings)) {
    return [startIx, startIz];
  }
  for (let r = 1; r <= 8; r++) {
    for (let dz = -r; dz <= r; dz++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
        const nx = startIx + dx;
        const nz = startIz + dz;
        if (!isCellBlocked(nav, nx, nz, buildings)) {
          return [nx, nz];
        }
      }
    }
  }
  return [startIx, startIz];
}

/**
 * Checks whether a straight segment between two world coordinates is clear of static & building obstacles.
 */
export function hasWalkableLine(
  nav: NavGrid,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  bodyRadius = 0.55,
  buildings?: readonly DynamicObstacleCircle[],
): boolean {
  const dx = bx - ax;
  const dz = bz - az;
  const dist = Math.hypot(dx, dz);
  if (dist < 0.2) return true;
  const steps = Math.max(1, Math.ceil(dist / 0.48));
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    if (isPositionBlocked(nav, ax + dx * t, az + dz * t, bodyRadius, buildings)) {
      return false;
    }
  }
  return true;
}

interface HeapNode {
  readonly idx: number;
  readonly f: number;
}

class MinHeap {
  private readonly data: HeapNode[] = [];

  get length(): number {
    return this.data.length;
  }

  push(node: HeapNode): void {
    this.data.push(node);
    let i = this.data.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.compare(this.data[i]!, this.data[p]!) >= 0) break;
      const tmp = this.data[i]!;
      this.data[i] = this.data[p]!;
      this.data[p] = tmp;
      i = p;
    }
  }

  pop(): HeapNode | undefined {
    if (this.data.length === 0) return undefined;
    const top = this.data[0]!;
    const last = this.data.pop()!;
    if (this.data.length > 0) {
      this.data[0] = last;
      let i = 0;
      const n = this.data.length;
      while (true) {
        const l = i * 2 + 1;
        const r = l + 1;
        let smallest = i;
        if (l < n && this.compare(this.data[l]!, this.data[smallest]!) < 0) smallest = l;
        if (r < n && this.compare(this.data[r]!, this.data[smallest]!) < 0) smallest = r;
        if (smallest === i) break;
        const tmp = this.data[i]!;
        this.data[i] = this.data[smallest]!;
        this.data[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  }

  private compare(a: HeapNode, b: HeapNode): number {
    if (a.f !== b.f) return a.f - b.f;
    return a.idx - b.idx;
  }
}

const DIRS: readonly (readonly [number, number, number])[] = [
  [1, 0, 1],
  [-1, 0, 1],
  [0, 1, 1],
  [0, -1, 1],
  [1, 1, SQRT2],
  [1, -1, SQRT2],
  [-1, 1, SQRT2],
  [-1, -1, SQRT2],
];

/**
 * Computes an A* path across the 93x93 navigation grid, followed by raycast string-pulling smoothing.
 */
export function findPath(
  nav: NavGrid,
  startX: number,
  startZ: number,
  goalX: number,
  goalZ: number,
  bodyRadius = 0.55,
  buildings?: readonly DynamicObstacleCircle[],
): Vec2[] {
  const safeGoal = resolveSafePosition(nav, goalX, goalZ, bodyRadius, buildings);
  if (hasWalkableLine(nav, startX, startZ, safeGoal.x, safeGoal.z, bodyRadius, buildings)) {
    return [safeGoal];
  }

  const [sx, sz] = findNearestWalkableCell(nav, worldToGrid(startX), worldToGrid(startZ), buildings);
  const [gx, gz] = findNearestWalkableCell(nav, worldToGrid(safeGoal.x), worldToGrid(safeGoal.z), buildings);

  const startIdx = sz * NAV_GRID_SIZE + sx;
  const goalIdx = gz * NAV_GRID_SIZE + gx;
  if (startIdx === goalIdx) {
    return [safeGoal];
  }

  const total = NAV_GRID_SIZE * NAV_GRID_SIZE;
  const gScore = new Float32Array(total);
  gScore.fill(1e9);
  const cameFrom = new Int32Array(total);
  cameFrom.fill(-1);
  const closed = new Uint8Array(total);

  const heap = new MinHeap();
  gScore[startIdx] = 0;
  heap.push({ idx: startIdx, f: Math.hypot(gx - sx, gz - sz) });

  let bestIdx = startIdx;
  let bestH = Math.hypot(gx - sx, gz - sz);
  let expanded = 0;
  const maxExpand = 2600;

  while (heap.length > 0 && expanded < maxExpand) {
    const cur = heap.pop()!;
    const idx = cur.idx;
    if (closed[idx] === 1) continue;
    closed[idx] = 1;
    expanded++;

    if (idx === goalIdx) {
      bestIdx = goalIdx;
      break;
    }

    const cx = idx % NAV_GRID_SIZE;
    const cz = (idx - cx) / NAV_GRID_SIZE;
    const curG = gScore[idx]!;

    const curH = Math.hypot(gx - cx, gz - cz);
    if (curH < bestH) {
      bestH = curH;
      bestIdx = idx;
    }

    for (let d = 0; d < DIRS.length; d++) {
      const [dx, dz, cost] = DIRS[d]!;
      const nx = cx + dx;
      const nz = cz + dz;
      if (isCellBlocked(nav, nx, nz, buildings)) continue;
      // Prevent corner cutting on diagonal moves
      if (
        dx !== 0 &&
        dz !== 0 &&
        (isCellBlocked(nav, cx + dx, cz, buildings) || isCellBlocked(nav, cx, cz + dz, buildings))
      ) {
        continue;
      }
      const nIdx = nz * NAV_GRID_SIZE + nx;
      if (closed[nIdx] === 1) continue;
      const tentativeG = curG + cost;
      if (tentativeG < gScore[nIdx]!) {
        cameFrom[nIdx] = idx;
        gScore[nIdx] = tentativeG;
        const h = Math.hypot(gx - nx, gz - nz);
        heap.push({ idx: nIdx, f: tentativeG + h });
      }
    }
  }

  const rawPoints: Vec2[] = [];
  let trace = bestIdx;
  while (trace !== -1 && trace !== startIdx) {
    const tx = trace % NAV_GRID_SIZE;
    const tz = (trace - tx) / NAV_GRID_SIZE;
    rawPoints.push({ x: gridToWorld(tx), z: gridToWorld(tz) });
    trace = cameFrom[trace]!;
  }
  rawPoints.reverse();
  if (bestIdx === goalIdx && rawPoints.length > 0) {
    rawPoints[rawPoints.length - 1] = safeGoal;
  } else if (rawPoints.length === 0) {
    return [safeGoal];
  }

  return smoothPath(nav, { x: startX, z: startZ }, rawPoints, bodyRadius, buildings);
}

/**
 * Raycast string-pulling smoothing to remove zigzag grid artifacts.
 */
export function smoothPath(
  nav: NavGrid,
  origin: Vec2,
  waypoints: readonly Vec2[],
  bodyRadius = 0.55,
  buildings?: readonly DynamicObstacleCircle[],
): Vec2[] {
  if (waypoints.length <= 1) return [...waypoints];
  const smoothed: Vec2[] = [];
  let anchor = origin;
  let i = 0;

  while (i < waypoints.length) {
    let farthest = i;
    for (let j = waypoints.length - 1; j > i; j--) {
      const candidate = waypoints[j]!;
      if (hasWalkableLine(nav, anchor.x, anchor.z, candidate.x, candidate.z, bodyRadius, buildings)) {
        farthest = j;
        break;
      }
    }
    const nextPt = waypoints[farthest]!;
    smoothed.push(nextPt);
    anchor = nextPt;
    i = farthest + 1;
  }

  return smoothed;
}

/**
 * Resolves any target position (from blinks, dashes, knockbacks, summons) to a valid non-overlapping point.
 */
export function resolveSafePosition(
  nav: NavGrid,
  x: number,
  z: number,
  radius: number,
  buildings?: readonly DynamicObstacleCircle[],
): Vec2 {
  const limit = nav.halfExtent - radius;
  let cx = clamp(Number.isFinite(x) ? x : 0, -limit, limit);
  let cz = clamp(Number.isFinite(z) ? z : 0, -limit, limit);

  if (!isPositionBlocked(nav, cx, cz, radius, buildings)) {
    return { x: cx, z: cz };
  }

  // Iterative circle pushout first for minimal displacement
  for (let iter = 0; iter < 4; iter++) {
    let pushed = false;
    const minCx = treeCellCoord(cx - radius - 1.2);
    const maxCx = treeCellCoord(cx + radius + 1.2);
    const minCz = treeCellCoord(cz - radius - 1.2);
    const maxCz = treeCellCoord(cz + radius + 1.2);

    for (let czIdx = minCz; czIdx <= maxCz; czIdx++) {
      for (let cxIdx = minCx; cxIdx <= maxCx; cxIdx++) {
        const bucket = nav.treeCells[czIdx * TREE_GRID_DIM + cxIdx]!;
        for (let i = 0; i < bucket.length; i++) {
          const tree = bucket[i]!;
          const minDist = radius + tree.radius * 0.88 + 0.04;
          const dx = cx - tree.x;
          const dz = cz - tree.z;
          const dSq = dx * dx + dz * dz;
          if (dSq < minDist * minDist) {
            const d = Math.sqrt(dSq);
            const nx = d > 1e-5 ? dx / d : 1;
            const nz = d > 1e-5 ? dz / d : 0;
            cx = clamp(tree.x + nx * minDist, -limit, limit);
            cz = clamp(tree.z + nz * minDist, -limit, limit);
            pushed = true;
          }
        }
      }
    }

    if (buildings) {
      for (let i = 0; i < buildings.length; i++) {
        const b = buildings[i]!;
        if (!b.alive) continue;
        const minDist = radius + b.radius + 0.04;
        const dx = cx - b.x;
        const dz = cz - b.z;
        const dSq = dx * dx + dz * dz;
        if (dSq < minDist * minDist) {
          const d = Math.sqrt(dSq);
          const nx = d > 1e-5 ? dx / d : 1;
          const nz = d > 1e-5 ? dz / d : 0;
          cx = clamp(b.x + nx * minDist, -limit, limit);
          cz = clamp(b.z + nz * minDist, -limit, limit);
          pushed = true;
        }
      }
    }

    if (!pushed || !isPositionBlocked(nav, cx, cz, radius, buildings)) {
      return { x: cx, z: cz };
    }
  }

  // Spiral search fallback
  for (let dist = 0.6; dist <= 6.0; dist += 0.6) {
    for (let a = 0; a < 12; a++) {
      const ang = (a / 12) * Math.PI * 2;
      const tx = clamp(x + Math.cos(ang) * dist, -limit, limit);
      const tz = clamp(z + Math.sin(ang) * dist, -limit, limit);
      if (!isPositionBlocked(nav, tx, tz, radius, buildings)) {
        return { x: tx, z: tz };
      }
    }
  }

  return { x: cx, z: cz };
}

const SLIDE_ANGLES_RAD: readonly number[] = [
  0.42,
  -0.42,
  0.84,
  -0.84,
  1.22,
  -1.22,
  1.52,
  -1.52,
  1.72,
  -1.72,
];

function computeCircularBypassDirection(
  unit: MovableBody,
  startX: number,
  startZ: number,
  dirX: number,
  dirZ: number,
  buildings: readonly DynamicObstacleCircle[],
  ignoreObstacleId?: number | null,
  keepBypassMemory = false,
): { readonly dirX: number; readonly dirZ: number; readonly altDirX: number; readonly altDirZ: number; readonly obstacleId: number } | null {
  const r = unit.bodyRadius;
  const perpX = -dirZ;
  const perpZ = dirX;

  let nearest: DynamicObstacleCircle | null = null;
  let nearestFwd = Infinity;
  let nearestObsSide = 0;
  let nearestToX = 0;
  let nearestToZ = 0;
  let nearestDist = 0;
  let nearestAvoidR = 0;

  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]!;
    if (!b.alive) continue;
    if (ignoreObstacleId !== undefined && ignoreObstacleId !== null && b.id === ignoreObstacleId) {
      continue;
    }
    const toX = b.x - startX;
    const toZ = b.z - startZ;
    const distSq = toX * toX + toZ * toZ;
    const maxLook = r + b.radius + 4.2;
    if (distSq > maxLook * maxLook) continue;

    const fwd = dirX * toX + dirZ * toZ;
    if (fwd <= 0.02) continue;

    const avoidR = r + b.radius + 0.24;
    const obsSide = perpX * toX + perpZ * toZ;
    if (Math.abs(obsSide) >= avoidR) continue;

    if (fwd < nearestFwd) {
      nearestFwd = fwd;
      nearest = b;
      nearestObsSide = obsSide;
      nearestToX = toX;
      nearestToZ = toZ;
      nearestDist = Math.sqrt(distSq);
      nearestAvoidR = avoidR;
    }
  }

  if (!nearest) {
    // Clear cached bypass once no obstacle lies ahead
    if (unit.bypassObstacleId !== undefined && unit.bypassObstacleId !== null) {
      unit.bypassObstacleId = null;
      unit.bypassSide = 0;
      unit.bypassDirX = 0;
      unit.bypassDirZ = 0;
    }
    return null;
  }

  const d = Math.max(0.01, nearestDist);
  const uX = nearestToX / d;
  const uZ = nearestToZ / d;

  const buildTangent = (sign: number): { x: number; z: number } => {
    if (d > nearestAvoidR) {
      const sinA = Math.min(1, nearestAvoidR / d);
      const cosA = Math.sqrt(Math.max(0, 1 - sinA * sinA));
      return {
        x: uX * cosA - uZ * (sign * sinA),
        z: uZ * cosA + uX * (sign * sinA),
      };
    }
    // Already hugging the obstacle rim: glide purely tangentially with slight outward clearance
    const tx = -uZ * sign - uX * 0.22;
    const tz = uX * sign - uZ * 0.22;
    const tLen = Math.hypot(tx, tz) || 1;
    return { x: tx / tLen, z: tz / tLen };
  };

  const posTangent = buildTangent(1);
  const negTangent = buildTangent(-1);
  const posDot = posTangent.x * dirX + posTangent.z * dirZ;
  const negDot = negTangent.x * dirX + negTangent.z * dirZ;

  const hasCommitted =
    unit.bypassObstacleId === nearest.id &&
    (unit.bypassSide === 1 || unit.bypassSide === -1);
  const prevDirDot =
    hasCommitted &&
    typeof unit.bypassDirX === "number" &&
    typeof unit.bypassDirZ === "number" &&
    Math.hypot(unit.bypassDirX, unit.bypassDirZ) > 0.5
      ? unit.bypassDirX * dirX + unit.bypassDirZ * dirZ
      : 1;
  const committedDot = hasCommitted ? (unit.bypassSide === 1 ? posDot : negDot) : -Infinity;
  const otherDot = hasCommitted ? (unit.bypassSide === 1 ? negDot : posDot) : Infinity;

  // Only reuse committed bypass side when lane-marching in a steady direction AND the cached side
  // still makes non-negative forward progress along the desired direction.
  let steerSign: number;
  if (
    keepBypassMemory &&
    hasCommitted &&
    prevDirDot >= 0.85 &&
    committedDot >= -0.02 &&
    committedDot >= otherDot - 0.35
  ) {
    steerSign = unit.bypassSide!;
  } else if (Math.abs(posDot - negDot) > 0.04) {
    steerSign = posDot > negDot ? 1 : -1;
  } else if (Math.abs(nearestObsSide) > 0.08) {
    steerSign = nearestObsSide > 0 ? -1 : 1;
  } else if (hasCommitted && prevDirDot >= 0.92 && committedDot >= -0.02) {
    steerSign = unit.bypassSide!;
  } else {
    steerSign = ((unit.id ?? 0) & 1) === 0 ? 1 : -1;
  }

  unit.bypassObstacleId = nearest.id;
  unit.bypassSide = steerSign;
  unit.bypassDirX = dirX;
  unit.bypassDirZ = dirZ;

  const primary = steerSign === 1 ? posTangent : negTangent;
  const alt = steerSign === 1 ? negTangent : posTangent;
  return {
    dirX: primary.x,
    dirZ: primary.z,
    altDirX: alt.x,
    altDirZ: alt.z,
    obstacleId: nearest.id,
  };
}

function findBlockingCircle(
  nav: NavGrid,
  x: number,
  z: number,
  radius: number,
  buildings?: readonly DynamicObstacleCircle[],
): { readonly x: number; readonly z: number; readonly minDist: number } | null {
  let best: { x: number; z: number; minDist: number } | null = null;
  let bestPen = -Infinity;

  if (buildings) {
    for (let i = 0; i < buildings.length; i++) {
      const b = buildings[i]!;
      if (!b.alive) continue;
      const minDist = radius + b.radius;
      const d = Math.hypot(x - b.x, z - b.z);
      const pen = minDist - d;
      if (pen > 0 && pen > bestPen) {
        bestPen = pen;
        best = { x: b.x, z: b.z, minDist };
      }
    }
  }

  const minCx = treeCellCoord(x - radius - 1.2);
  const maxCx = treeCellCoord(x + radius + 1.2);
  const minCz = treeCellCoord(z - radius - 1.2);
  const maxCz = treeCellCoord(z + radius + 1.2);
  for (let cz = minCz; cz <= maxCz; cz++) {
    for (let cx = minCx; cx <= maxCx; cx++) {
      const bucket = nav.treeCells[cz * TREE_GRID_DIM + cx]!;
      for (let i = 0; i < bucket.length; i++) {
        const tree = bucket[i]!;
        const minDist = radius + tree.radius * 0.88;
        const d = Math.hypot(x - tree.x, z - tree.z);
        const pen = minDist - d;
        if (pen > 0 && pen > bestPen) {
          bestPen = pen;
          best = { x: tree.x, z: tree.z, minDist };
        }
      }
    }
  }

  return best;
}

/**
 * King-of-Glory style 360-degree continuous joystick movement with smooth obstacle sliding:
 * 1. Proactive deterministic tangent bypass around static circular towers/cores
 * 2. Instant 360° facing alignment
 * 3. Full step test -> X/Z axis slide -> tangent angular & exact circle-tangent slide
 * 4. Safe playable bounds clamping without NaN or wall/tower sticking
 */
export function applyContinuousMove(
  nav: NavGrid,
  unit: MovableBody,
  vx: number,
  vz: number,
  speed: number,
  dt: number,
  buildings?: readonly DynamicObstacleCircle[],
  ignoreOrOptions?: number | null | ContinuousMoveOptions,
): boolean {
  if (!Number.isFinite(vx) || !Number.isFinite(vz) || !Number.isFinite(speed) || dt <= 0) {
    unit.currentSpeed = 0;
    return false;
  }

  const rawMag = Math.hypot(vx, vz);
  if (rawMag < 1e-4 || speed <= 0) {
    unit.currentSpeed = 0;
    return false;
  }

  const ignoreBypassObstacleId =
    typeof ignoreOrOptions === "object" && ignoreOrOptions !== null
      ? ignoreOrOptions.ignoreBypassObstacleId
      : ignoreOrOptions;
  const keepBypassMemory =
    typeof ignoreOrOptions === "object" && ignoreOrOptions !== null
      ? Boolean(ignoreOrOptions.keepBypassMemory)
      : false;

  const baseDirX = vx / rawMag;
  const baseDirZ = vz / rawMag;
  const throttle = Math.min(1, rawMag);
  const stepDist = speed * throttle * dt;

  const r = unit.bodyRadius;
  const limit = nav.halfExtent - r;
  const startX = unit.x;
  const startZ = unit.z;

  // For manual heroes, chases, and neutrals (`!keepBypassMemory`):
  // 1. Always try the direct raw input direction FIRST so unobstructed turns never deflect or reverse.
  if (!keepBypassMemory) {
    unit.yaw = Math.atan2(baseDirX, baseDirZ);
    const rawFullX = clamp(startX + baseDirX * stepDist, -limit, limit);
    const rawFullZ = clamp(startZ + baseDirZ * stepDist, -limit, limit);
    if (!isPositionBlocked(nav, rawFullX, rawFullZ, r, buildings)) {
      unit.x = rawFullX;
      unit.z = rawFullZ;
      unit.currentSpeed = Math.hypot(rawFullX - startX, rawFullZ - startZ) / dt;
      // Clear stale bypass memory once moving freely along a new direction
      if (
        typeof unit.bypassDirX === "number" &&
        typeof unit.bypassDirZ === "number" &&
        unit.bypassDirX * baseDirX + unit.bypassDirZ * baseDirZ < 0.85
      ) {
        unit.bypassObstacleId = null;
        unit.bypassSide = 0;
        unit.bypassDirX = 0;
        unit.bypassDirZ = 0;
      }
      return true;
    }
  }

  let dirX = baseDirX;
  let dirZ = baseDirZ;
  const bypass =
    keepBypassMemory && buildings && buildings.length > 0
      ? computeCircularBypassDirection(
          unit,
          startX,
          startZ,
          baseDirX,
          baseDirZ,
          buildings,
          ignoreBypassObstacleId,
          true,
        )
      : null;
  if (bypass) {
    dirX = bypass.dirX;
    dirZ = bypass.dirZ;
  }

  const stepX = dirX * stepDist;
  const stepZ = dirZ * stepDist;

  // Instant 360° yaw alignment
  unit.yaw = Math.atan2(dirX, dirZ);

  // 1. Try full step along desired / lane-bypass tangent direction (must not move backward vs baseDir)
  const fullX = clamp(startX + stepX, -limit, limit);
  const fullZ = clamp(startZ + stepZ, -limit, limit);
  if (
    !isPositionBlocked(nav, fullX, fullZ, r, buildings) &&
    (fullX - startX) * baseDirX + (fullZ - startZ) * baseDirZ >= -1e-5
  ) {
    unit.x = fullX;
    unit.z = fullZ;
    unit.currentSpeed = Math.hypot(fullX - startX, fullZ - startZ) / dt;
    return true;
  }

  // 1b. If preferred bypass side was blocked (e.g. adjacent tree/wall), try opposite bypass tangent
  if (bypass) {
    const altX = clamp(startX + bypass.altDirX * stepDist, -limit, limit);
    const altZ = clamp(startZ + bypass.altDirZ * stepDist, -limit, limit);
    if (
      !isPositionBlocked(nav, altX, altZ, r, buildings) &&
      (altX - startX) * baseDirX + (altZ - startZ) * baseDirZ >= -1e-5
    ) {
      unit.bypassSide = -(unit.bypassSide || 1);
      unit.yaw = Math.atan2(bypass.altDirX, bypass.altDirZ);
      unit.x = altX;
      unit.z = altZ;
      unit.currentSpeed = Math.hypot(altX - startX, altZ - startZ) / dt;
      return true;
    }
  }

  // 2. Try X-only and Z-only sliding components, pick best forward progress along `baseDir`
  let bestX = startX;
  let bestZ = startZ;
  let bestProj = 0;

  const tryCandidate = (cx: number, cz: number): void => {
    const clampedX = clamp(cx, -limit, limit);
    const clampedZ = clamp(cz, -limit, limit);
    if (isPositionBlocked(nav, clampedX, clampedZ, r, buildings)) return;
    const dx = clampedX - startX;
    const dz = clampedZ - startZ;
    const proj = dx * baseDirX + dz * baseDirZ;
    if (proj > bestProj + 1e-5) {
      bestProj = proj;
      bestX = clampedX;
      bestZ = clampedZ;
    }
  };

  tryCandidate(startX + baseDirX * stepDist, startZ);
  tryCandidate(startX, startZ + baseDirZ * stepDist);

  // 3. Try tangent angular deflections around `baseDir` to smoothly glide around circular trunks/towers
  for (let i = 0; i < SLIDE_ANGLES_RAD.length; i++) {
    const ang = SLIDE_ANGLES_RAD[i]!;
    const c = Math.cos(ang);
    const s = Math.sin(ang);
    const rx = (baseDirX * c - baseDirZ * s) * stepDist * 0.92;
    const rz = (baseDirX * s + baseDirZ * c) * stepDist * 0.92;
    tryCandidate(startX + rx, startZ + rz);
  }

  if (bestProj > 1e-5) {
    unit.x = bestX;
    unit.z = bestZ;
    unit.currentSpeed = Math.hypot(bestX - startX, bestZ - startZ) / dt;
    return true;
  }

  // 4. Exact circle-tangent glide for dead-center head-on collision with a circular tower/tree
  const blocker = findBlockingCircle(nav, startX + baseDirX * stepDist, startZ + baseDirZ * stepDist, r, buildings);
  if (blocker) {
    const radX = startX - blocker.x;
    const radZ = startZ - blocker.z;
    const radD = Math.hypot(radX, radZ) || 1;
    const nX = radX / radD;
    const nZ = radZ / radD;

    const buildGlide = (sign: number) => {
      const tX = -nZ * sign + nX * 0.14;
      const tZ = nX * sign + nZ * 0.14;
      const tLen = Math.hypot(tX, tZ) || 1;
      const ux = tX / tLen;
      const uz = tZ / tLen;
      return { sign, ux, uz, dot: ux * baseDirX + uz * baseDirZ };
    };

    const gPos = buildGlide(1);
    const gNeg = buildGlide(-1);

    // Order tangent candidates by highest alignment with desired `baseDir`.
    // Only use cached `bypassSide` as a tie-breaker when both sides are nearly symmetric and direction is unchanged.
    let ordered: readonly [typeof gPos, typeof gNeg];
    if (Math.abs(gPos.dot - gNeg.dot) > 0.04) {
      ordered = gPos.dot > gNeg.dot ? [gPos, gNeg] : [gNeg, gPos];
    } else {
      const prevDirDot =
        typeof unit.bypassDirX === "number" &&
        typeof unit.bypassDirZ === "number" &&
        Math.hypot(unit.bypassDirX, unit.bypassDirZ) > 0.5
          ? unit.bypassDirX * baseDirX + unit.bypassDirZ * baseDirZ
          : 1;
      const prefSign =
        (unit.bypassSide === 1 || unit.bypassSide === -1) && prevDirDot >= 0.92
          ? unit.bypassSide
          : ((unit.id ?? 0) & 1) === 0
            ? 1
            : -1;
      ordered = prefSign === 1 ? [gPos, gNeg] : [gNeg, gPos];
    }

    for (const cand of ordered) {
      // Never step sharply backward relative to `baseDir`
      if (cand.dot < -0.25) continue;
      const candX = clamp(startX + cand.ux * stepDist * 0.9, -limit, limit);
      const candZ = clamp(startZ + cand.uz * stepDist * 0.9, -limit, limit);
      if (!isPositionBlocked(nav, candX, candZ, r, buildings)) {
        unit.bypassSide = cand.sign;
        unit.bypassDirX = baseDirX;
        unit.bypassDirZ = baseDirZ;
        unit.yaw = Math.atan2(candX - startX, candZ - startZ);
        unit.x = candX;
        unit.z = candZ;
        unit.currentSpeed = Math.hypot(candX - startX, candZ - startZ) / dt;
        return true;
      }
    }
  }

  // If unit was already slightly overlapping (e.g. from knockback), gently push out
  if (isPositionBlocked(nav, startX, startZ, r, buildings)) {
    const safe = resolveSafePosition(nav, startX + baseDirX * stepDist * 0.25, startZ + baseDirZ * stepDist * 0.25, r, buildings);
    unit.x = safe.x;
    unit.z = safe.z;
    unit.currentSpeed = Math.hypot(safe.x - startX, safe.z - startZ) / dt;
    return true;
  }

  unit.currentSpeed = 0;
  return false;
}
