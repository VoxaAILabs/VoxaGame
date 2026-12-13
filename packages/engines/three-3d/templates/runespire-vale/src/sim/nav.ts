/**
 * Runespire Vale (圣符峡谷) — 1:1 Port of Original Spatial Tree Grid, LOS, 93×93 Nav Graph & Movement
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import { sampleElevationTier } from "../data/map-topology.ts";
import type { MapTopology, ObstacleTreeDef, Vec2 } from "../types.ts";

export const NAV_GRID_SIZE = 93;
export const NAV_HALF_EXTENT = 46;
const NAV_CELL_COUNT = NAV_GRID_SIZE * NAV_GRID_SIZE;
const TREE_CELL_SIZE = 4;
const TREE_GRID_DIM = 26;

export interface DynamicObstacleCircle {
  readonly id?: number;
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
  bodyRadius: number;
  currentSpeed: number;
  bypassObstacleId?: number | null;
  bypassSide?: number;
  bypassDirX?: number;
  bypassDirZ?: number;
}

export interface NavRouteCache {
  x: number;
  z: number;
  until: number;
  route: Vec2[];
}

export interface NavUnitLike {
  x: number;
  z: number;
  body: number;
  nav: NavRouteCache | null;
}

export interface NavGrid {
  readonly topology: MapTopology;
  readonly trees: readonly ObstacleTreeDef[];
  readonly treeBuckets: readonly (readonly ObstacleTreeDef[])[];
  readonly nodes: readonly Vec2[];
  readonly walkable: Uint8Array;
  readonly reachable: Uint8Array;
  readonly neighbors: readonly (readonly number[])[];
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function distSq2(a: Vec2, b: Vec2): number {
  return (a.x - b.x) ** 2 + (a.z - b.z) ** 2;
}

export function dist2(a: Vec2, b: Vec2): number {
  return Math.hypot(a.x - b.x, a.z - b.z);
}

/**
 * Squared distance from point (px, pz) to line segment [a, b].
 */
export function pointToSegmentDistSq(px: number, pz: number, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lenSq = dx * dx + dz * dz;
  const t = lenSq < 1e-6 ? 0 : clamp(((px - a.x) * dx + (pz - a.z) * dz) / lenSq, 0, 1);
  return (px - a.x - dx * t) ** 2 + (pz - a.z - dz * t) ** 2;
}

function treeBucketCoord(v: number): number {
  return clamp(Math.floor((v + 50) / TREE_CELL_SIZE), 0, TREE_GRID_DIM - 1);
}

export function getTreesAt(nav: NavGrid, x: number, z: number): readonly ObstacleTreeDef[] {
  return nav.treeBuckets[treeBucketCoord(x) + TREE_GRID_DIM * treeBucketCoord(z)]!;
}

/**
 * Original `xa(x, z, pad)`: tests whether point overlaps any tree trunk (+ padding).
 */
export function hitsTree(nav: NavGrid, x: number, z: number, pad = 0): boolean {
  const list = getTreesAt(nav, x, z);
  for (let i = 0; i < list.length; i++) {
    const t = list[i]!;
    if ((x - t.x) ** 2 + (z - t.z) ** 2 < (t.radius + pad) ** 2) return true;
  }
  return false;
}

/**
 * Original `tm(pt)`: checks whether a unit is near woodland trees (Oakveil E passive 2x regen).
 */
export function isNearTree(nav: NavGrid, pt: Vec2): boolean {
  const list = getTreesAt(nav, pt.x, pt.z);
  for (let i = 0; i < list.length; i++) {
    const t = list[i]!;
    if (distSq2(pt, t) < (t.radius + 2.2) ** 2) return true;
  }
  return false;
}

/**
 * Original `em(unit)`: 3-iteration tree collision pushout.
 */
export function pushOutOfTrees(nav: NavGrid, unit: { x: number; z: number; body: number }): void {
  const capBody = Math.min(unit.body, 0.72);
  for (let iter = 0; iter < 6; iter++) {
    let pushed = false;
    const list = getTreesAt(nav, unit.x, unit.z);
    for (let i = 0; i < list.length; i++) {
      const t = list[i]!;
      const dx = unit.x - t.x;
      const dz = unit.z - t.z;
      const minD = t.radius + capBody;
      const d2 = dx * dx + dz * dz;
      if (d2 >= minD * minD - 1e-4) continue;
      const scale = (minD + 1e-3) / (Math.sqrt(d2) || 1);
      unit.x = t.x + (dx || 1e-4) * scale;
      unit.z = t.z + dz * scale;
      pushed = true;
    }
    if (!pushed) break;
  }
}

/**
 * Original `mr(a, b, pad)`: exact segment line-of-sight / clearance check against trees.
 */
export function hasTreeClearance(nav: NavGrid, a: Vec2, b: Vec2, pad = 0): boolean {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const steps = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dz)) / 3));
  let prevBucket: readonly ObstacleTreeDef[] | null = null;
  for (let i = 0; i <= steps; i++) {
    const bucket = getTreesAt(nav, a.x + (dx * i) / steps, a.z + (dz * i) / steps);
    if (bucket !== prevBucket) {
      prevBucket = bucket;
      for (let k = 0; k < bucket.length; k++) {
        const t = bucket[k]!;
        if (pointToSegmentDistSq(t.x, t.z, a, b) < (t.radius + pad) ** 2 - 2e-4) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Original `yo(viewer, target)`: elevation-aware + tree-LOS vision test.
 */
export function canUnitSeePoint(
  nav: NavGrid,
  viewer: { x: number; z: number; vision: number; type: string },
  target: Vec2,
): boolean {
  const d2 = distSq2(viewer, target);
  if (d2 > viewer.vision * viewer.vision) return false;
  if (d2 < 2.8 * 2.8) return true;
  if (
    d2 > 5.35 * 5.35 &&
    viewer.type !== "ward" &&
    viewer.type !== "tower" &&
    viewer.type !== "core" &&
    sampleElevationTier(viewer.x, viewer.z) < sampleElevationTier(target.x, target.z)
  ) {
    return false;
  }
  return hasTreeClearance(nav, viewer, target, 0);
}

function navNodeIdx(x: number, z: number): number {
  const gx = clamp(Math.round(x), -NAV_HALF_EXTENT, NAV_HALF_EXTENT) + NAV_HALF_EXTENT;
  const gz = clamp(Math.round(z), -NAV_HALF_EXTENT, NAV_HALF_EXTENT) + NAV_HALF_EXTENT;
  return gx + NAV_GRID_SIZE * gz;
}

const navCache = new WeakMap<MapTopology, NavGrid>();

/**
 * Builds (and caches per topology) the exact 93×93 connected nav graph (`Xn`, `If`, `gp`, `aa`).
 */
export function createNavGrid(topology: MapTopology): NavGrid {
  const cached = navCache.get(topology);
  if (cached) return cached;

  const treeBuckets: ObstacleTreeDef[][] = Array.from(
    { length: TREE_GRID_DIM * TREE_GRID_DIM },
    () => [],
  );
  for (let i = 0; i < topology.trees.length; i++) {
    const t = topology.trees[i]!;
    const x0 = treeBucketCoord(t.x - 2.4);
    const x1 = treeBucketCoord(t.x + 2.4);
    const z0 = treeBucketCoord(t.z - 2.4);
    const z1 = treeBucketCoord(t.z + 2.4);
    for (let bx = x0; bx <= x1; bx++) {
      for (let bz = z0; bz <= z1; bz++) {
        treeBuckets[bx + TREE_GRID_DIM * bz]!.push(t);
      }
    }
  }

  const nodes: Vec2[] = Array.from({ length: NAV_CELL_COUNT }, (_, idx) => ({
    x: (idx % NAV_GRID_SIZE) - NAV_HALF_EXTENT,
    z: Math.floor(idx / NAV_GRID_SIZE) - NAV_HALF_EXTENT,
  }));

  const stubNav: NavGrid = {
    topology,
    trees: topology.trees,
    treeBuckets,
    nodes,
    walkable: new Uint8Array(NAV_CELL_COUNT),
    reachable: new Uint8Array(NAV_CELL_COUNT),
    neighbors: [],
  };

  for (let i = 0; i < NAV_CELL_COUNT; i++) {
    const n = nodes[i]!;
    stubNav.walkable[i] = hitsTree(stubNav, n.x, n.z, 0.78) ? 0 : 1;
  }

  const offsets = [-1, 1, NAV_GRID_SIZE, -NAV_GRID_SIZE, NAV_GRID_SIZE + 1, NAV_GRID_SIZE - 1, 1 - NAV_GRID_SIZE, -NAV_GRID_SIZE - 1];
  const neighbors: number[][] = nodes.map((n, idx) => {
    if (!stubNav.walkable[idx]) return [];
    const list: number[] = [];
    for (let k = 0; k < offsets.length; k++) {
      const nb = idx + offsets[k]!;
      if (nb < 0 || nb >= NAV_CELL_COUNT || !stubNav.walkable[nb]) continue;
      const rn = nodes[nb]!;
      if (Math.abs(n.x - rn.x) <= 1 && hasTreeClearance(stubNav, n, rn, 0.74)) {
        list.push(nb);
      }
    }
    return list;
  });

  // BFS flood-fill from (0, 0) to guarantee a single connected navigable component (`aa`)
  const reachable = stubNav.reachable;
  const centerIdx = navNodeIdx(0, 0);
  const queue: number[] = [centerIdx];
  reachable[centerIdx] = 1;
  for (let q = 0; q < queue.length; q++) {
    const cur = queue[q]!;
    const adj = neighbors[cur]!;
    for (let k = 0; k < adj.length; k++) {
      const nb = adj[k]!;
      if (!reachable[nb]) {
        reachable[nb] = 1;
        queue.push(nb);
      }
    }
  }

  const grid: NavGrid = {
    topology,
    trees: topology.trees,
    treeBuckets,
    nodes,
    walkable: stubNav.walkable,
    reachable,
    neighbors,
  };
  navCache.set(topology, grid);
  return grid;
}

/**
 * Original `Gl(pt, needLos, clearance)`: nearest reachable nav node.
 */
export function findNearestNavNode(
  nav: NavGrid,
  pt: Vec2,
  needLos = false,
  clearance = 0.58,
): number {
  let bestIdx = -1;
  let bestDistSq = Infinity;
  const rx = Math.round(pt.x);
  const rz = Math.round(pt.z);
  for (let ring = 0; ring <= 14; ring++) {
    const xLo = Math.max(-NAV_HALF_EXTENT, rx - ring);
    const xHi = Math.min(NAV_HALF_EXTENT, rx + ring);
    const zLo = Math.max(-NAV_HALF_EXTENT, rz - ring);
    const zHi = Math.min(NAV_HALF_EXTENT, rz + ring);
    for (let gx = xLo; gx <= xHi; gx++) {
      for (let gz = zLo; gz <= zHi; gz++) {
        if (Math.max(Math.abs(gx - rx), Math.abs(gz - rz)) !== ring) continue;
        const idx = gx + NAV_HALF_EXTENT + NAV_GRID_SIZE * (gz + NAV_HALF_EXTENT);
        if (!nav.reachable[idx]) continue;
        const node = nav.nodes[idx]!;
        const d2 = distSq2(pt, node);
        if (d2 < bestDistSq && (!needLos || hasTreeClearance(nav, pt, node, clearance))) {
          bestIdx = idx;
          bestDistSq = d2;
        }
      }
    }
    if (bestDistSq <= (ring + 0.5) ** 2) break;
  }
  return bestIdx;
}

/**
 * Original `hc(x, z, pad)`: snaps a world point to the nearest reachable open position.
 */
export function snapSafePoint(nav: NavGrid, x: number, z: number, pad = 0.61): Vec2 {
  const pt: Vec2 = { x: clamp(x, -NAV_HALF_EXTENT, NAV_HALF_EXTENT), z: clamp(z, -NAV_HALF_EXTENT, NAV_HALF_EXTENT) };
  const idx = navNodeIdx(pt.x, pt.z);
  if (
    (!hitsTree(nav, pt.x, pt.z, pad) &&
      nav.reachable[idx] &&
      hasTreeClearance(nav, pt, nav.nodes[idx]!, pad)) ||
    (!hitsTree(nav, pt.x, pt.z, pad) && findNearestNavNode(nav, pt, true, pad) >= 0)
  ) {
    return pt;
  }
  const near = findNearestNavNode(nav, pt, false, pad);
  return near >= 0 ? nav.nodes[near]! : pt;
}

/**
 * Original `ea(from, to, maxDist)`: furthest valid dash/blink/knockback landing spot.
 */
export function findDashDestination(nav: NavGrid, from: Vec2, to: Vec2, maxDist: number): Vec2 {
  const dist = Math.hypot(to.x - from.x, to.z - from.z);
  if (dist < 1e-6) return { x: from.x, z: from.z };
  const ux = (to.x - from.x) / dist;
  const uz = (to.z - from.z) / dist;
  for (let d = Math.min(maxDist, dist); d > 0.05; d -= 0.2) {
    const px = clamp(from.x + ux * d, -NAV_HALF_EXTENT, NAV_HALF_EXTENT);
    const pz = clamp(from.z + uz * d, -NAV_HALF_EXTENT, NAV_HALF_EXTENT);
    if (!hitsTree(nav, px, pz, 0.62) && nav.reachable[navNodeIdx(px, pz)]) {
      return { x: px, z: pz };
    }
  }
  return { x: from.x, z: from.z };
}

// Reusable A* scratch buffers (zero allocations per pathfind)
const aStarF = new Float64Array(NAV_CELL_COUNT);
const aStarG = new Float64Array(NAV_CELL_COUNT);
const aStarParent = new Int32Array(NAV_CELL_COUNT);
const aStarState = new Uint8Array(NAV_CELL_COUNT);

/**
 * Original `nm(from, to, clearance)`: A* on 93×93 connected graph + greedy string-pulling.
 */
export function findNavRoute(nav: NavGrid, from: Vec2, to: Vec2, clearance: number): Vec2[] {
  const start = findNearestNavNode(nav, from, true, clearance);
  const goal = findNearestNavNode(nav, to, true, clearance);
  if (start < 0 || goal < 0) return [];

  const open: number[] = [start];
  aStarState.fill(0);
  aStarState[start] = 1;
  aStarParent[start] = -1;
  aStarG[start] = 0;
  aStarF[start] = 0;

  while (open.length > 0) {
    let bestPos = 0;
    for (let i = 1; i < open.length; i++) {
      if (aStarF[open[i]!]! < aStarF[open[bestPos]!]!) bestPos = i;
    }
    const cur = open[bestPos]!;
    open[bestPos] = open[open.length - 1]!;
    open.pop();
    aStarState[cur] = 2;

    if (cur === goal) {
      const rev: Vec2[] = [to];
      for (let p = cur; p >= 0; p = aStarParent[p]!) {
        rev.push(nav.nodes[p]!);
      }
      const smoothed: Vec2[] = [];
      let anchor = from;
      for (let p = rev.length - 1; p >= 0; ) {
        let furthest = 0;
        while (furthest < p && !hasTreeClearance(nav, anchor, rev[furthest]!, clearance)) {
          furthest++;
        }
        anchor = rev[furthest]!;
        smoothed.push(anchor);
        p = furthest - 1;
      }
      return smoothed;
    }

    const adj = nav.neighbors[cur]!;
    const curNode = nav.nodes[cur]!;
    const goalNode = nav.nodes[goal]!;
    for (let k = 0; k < adj.length; k++) {
      const nb = adj[k]!;
      if (aStarState[nb] === 2) continue;
      const nbNode = nav.nodes[nb]!;
      const stepCost = distSq2(curNode, nbNode) === 2 ? Math.SQRT2 : 1;
      const nextG = aStarG[cur]! + stepCost;
      if (aStarState[nb] && aStarG[nb]! <= nextG + 1e-4) continue;
      aStarParent[nb] = cur;
      aStarG[nb] = nextG;
      aStarF[nb] = nextG + Math.sqrt(distSq2(nbNode, goalNode));
      if (!aStarState[nb]) {
        aStarState[nb] = 1;
        open.push(nb);
      }
    }
  }
  return [];
}

/**
 * Original `im(unit, goal, time)`: cached waypoint navigation with shortcut shifting.
 */
export function resolveNavStep(nav: NavGrid, unit: NavUnitLike, goal: Vec2, time: number): Vec2 {
  const clearance = Math.min(0.69, unit.body);
  if (hasTreeClearance(nav, unit, goal, clearance)) {
    unit.nav = null;
    return goal;
  }
  const cached = unit.nav;
  if (!cached || distSq2(goal, cached) > 2.25 || time >= cached.until) {
    const safeGoal = snapSafePoint(nav, goal.x, goal.z, clearance + 0.01);
    const route = findNavRoute(nav, unit, safeGoal, clearance);
    unit.nav = {
      x: goal.x,
      z: goal.z,
      until: time + (route.length > 0 ? 1.6 : 0.36),
      route,
    };
  }
  const activeNav = unit.nav;
  if (!activeNav) return goal;
  const route = activeNav.route;
  while (
    route.length > 1 &&
    (distSq2(unit, route[0]!) < 0.14 || hasTreeClearance(nav, unit, route[1]!, clearance))
  ) {
    route.shift();
  }
  return route[0] ?? goal;
}

// ---------------------------------------------------------------------------
// Backward-compatible public helpers exported from `src/sim/index.ts`
// ---------------------------------------------------------------------------

export function isPositionBlocked(
  nav: NavGrid,
  x: number,
  z: number,
  bodyRadius: number,
  buildings: readonly DynamicObstacleCircle[] = [],
): boolean {
  const limit = nav.topology.playableHalfExtent;
  if (Math.abs(x) > limit || Math.abs(z) > limit) return true;
  if (hitsTree(nav, x, z, Math.min(bodyRadius, 0.72) - 0.02)) return true;
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]!;
    if (!b.alive) continue;
    const minD = b.radius + bodyRadius - 0.02;
    if ((x - b.x) ** 2 + (z - b.z) ** 2 < minD * minD) return true;
  }
  return false;
}

export function hasWalkableLine(
  nav: NavGrid,
  x0: number,
  z0: number,
  x1: number,
  z1: number,
  bodyRadius: number,
  buildings: readonly DynamicObstacleCircle[] = [],
): boolean {
  const a: Vec2 = { x: x0, z: z0 };
  const b: Vec2 = { x: x1, z: z1 };
  if (!hasTreeClearance(nav, a, b, Math.min(bodyRadius, 0.69))) return false;
  for (let i = 0; i < buildings.length; i++) {
    const o = buildings[i]!;
    if (!o.alive) continue;
    const r = o.radius + bodyRadius * 0.85;
    if (pointToSegmentDistSq(o.x, o.z, a, b) < r * r) return false;
  }
  return true;
}

export function findPath(
  nav: NavGrid,
  startX: number,
  startZ: number,
  goalX: number,
  goalZ: number,
  bodyRadius: number,
  _buildings: readonly DynamicObstacleCircle[] = [],
): Vec2[] {
  const clearance = Math.min(0.69, Math.max(0.45, bodyRadius));
  const safeGoal = snapSafePoint(nav, goalX, goalZ, clearance + 0.01);
  if (hasTreeClearance(nav, { x: startX, z: startZ }, safeGoal, clearance)) {
    return [safeGoal];
  }
  const route = findNavRoute(nav, { x: startX, z: startZ }, safeGoal, clearance);
  return route.length > 0 ? route : [safeGoal];
}

export function smoothPath(
  nav: NavGrid,
  path: readonly Vec2[],
  bodyRadius: number,
  buildings: readonly DynamicObstacleCircle[] = [],
): Vec2[] {
  if (path.length <= 2) return [...path];
  const out: Vec2[] = [path[0]!];
  let idx = 0;
  while (idx < path.length - 1) {
    let furthest = path.length - 1;
    while (furthest > idx + 1) {
      const a = path[idx]!;
      const b = path[furthest]!;
      if (hasWalkableLine(nav, a.x, a.z, b.x, b.z, bodyRadius, buildings)) break;
      furthest--;
    }
    out.push(path[furthest]!);
    idx = furthest;
  }
  return out;
}

export function resolveSafePosition(
  nav: NavGrid,
  x: number,
  z: number,
  bodyRadius: number,
  buildings: readonly DynamicObstacleCircle[] = [],
): Vec2 {
  const pt = snapSafePoint(nav, x, z, Math.min(0.61, bodyRadius));
  const tmp = { x: pt.x, z: pt.z, body: bodyRadius };
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]!;
    if (!b.alive) continue;
    const minD = b.radius + bodyRadius;
    const dx = tmp.x - b.x;
    const dz = tmp.z - b.z;
    const d2 = dx * dx + dz * dz;
    if (d2 < minD * minD) {
      const d = Math.sqrt(d2);
      tmp.x = b.x + (d > 1e-5 ? dx / d : 1) * (minD + 0.02);
      tmp.z = b.z + (d > 1e-5 ? dz / d : 0) * (minD + 0.02);
    }
  }
  pushOutOfTrees(nav, tmp);
  return {
    x: clamp(tmp.x, -NAV_HALF_EXTENT, NAV_HALF_EXTENT),
    z: clamp(tmp.z, -NAV_HALF_EXTENT, NAV_HALF_EXTENT),
  };
}

/**
 * Smooth 360-degree continuous joystick/WASD movement with zero backward sliding
 * around towers/cores and woodland trees.
 */
export function applyContinuousMove(
  nav: NavGrid,
  body: MovableBody,
  dirX: number,
  dirZ: number,
  moveSpeed: number,
  dt: number,
  buildings: readonly DynamicObstacleCircle[] = [],
): boolean {
  const mag = Math.hypot(dirX, dirZ);
  if (mag < 1e-4 || moveSpeed <= 0 || dt <= 0) {
    body.currentSpeed = 0;
    return false;
  }
  const ux = dirX / mag;
  const uz = dirZ / mag;
  const stepDist = moveSpeed * dt;
  const prevX = body.x;
  const prevZ = body.z;

  let mx = ux;
  let mz = uz;

  // Tangent bypass if moving directly into a building circle (never moves backward!)
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]!;
    if (!b.alive) continue;
    const minD = b.radius + body.bodyRadius;
    const toBx = b.x - body.x;
    const toBz = b.z - body.z;
    const dist = Math.hypot(toBx, toBz);
    if (dist > minD + stepDist + 0.85) continue;
    const nx = dist > 1e-5 ? toBx / dist : 1;
    const nz = dist > 1e-5 ? toBz / dist : 0;
    const into = mx * nx + mz * nz;
    if (into <= 0) continue;

    // Cross product picks the natural forward tangent side so dot(tangent, desired) >= 0
    const cross = mx * nz - mz * nx;
    const side = Math.abs(cross) > 0.04 ? (cross >= 0 ? 1 : -1) : ((body.id ?? 0) % 2 === 0 ? 1 : -1);
    // Tangent perpendicular to normal: (-nz, nx) or (nz, -nx)
    const tx = -nz * side;
    const tz = nx * side;
    // Ensure tangent has non-negative projection onto desired direction
    const tSign = tx * ux + tz * uz >= 0 ? 1 : -1;
    const ftx = tx * tSign;
    const ftz = tz * tSign;
    const proximity = clamp(1 - (dist - minD) / (stepDist + 0.75), 0, 1);
    const bx = mx * (1 - proximity * 0.85) + ftx * (proximity * 0.85 + 0.25);
    const bz = mz * (1 - proximity * 0.85) + ftz * (proximity * 0.85 + 0.25);
    const bLen = Math.hypot(bx, bz) || 1;
    mx = bx / bLen;
    mz = bz / bLen;
    break;
  }

  body.x += mx * stepDist;
  body.z += mz * stepDist;

  // Exact building circle pushout (guarantees zero overlap)
  for (let i = 0; i < buildings.length; i++) {
    const b = buildings[i]!;
    if (!b.alive) continue;
    const minD = b.radius + body.bodyRadius;
    const dx = body.x - b.x;
    const dz = body.z - b.z;
    const d2 = dx * dx + dz * dz;
    if (d2 < minD * minD) {
      const d = Math.sqrt(d2);
      if (d > 1e-5) {
        body.x = b.x + (dx / d) * minD;
        body.z = b.z + (dz / d) * minD;
      } else {
        body.x = b.x + ux * minD;
        body.z = b.z + uz * minD;
      }
    }
  }

  // Tree pushout (`em` style)
  const treeTmp = { x: body.x, z: body.z, body: body.bodyRadius };
  pushOutOfTrees(nav, treeTmp);
  body.x = clamp(treeTmp.x, -NAV_HALF_EXTENT, NAV_HALF_EXTENT);
  body.z = clamp(treeTmp.z, -NAV_HALF_EXTENT, NAV_HALF_EXTENT);

  // Guard against tight 3-tree wedges: never leave body inside an obstacle
  if (isPositionBlocked(nav, body.x, body.z, body.bodyRadius, buildings)) {
    body.x = prevX;
    body.z = prevZ;
  }

  const movedX = body.x - prevX;
  const movedZ = body.z - prevZ;
  const movedDist = Math.hypot(movedX, movedZ);
  if (movedDist > 1e-5) {
    body.yaw = Math.atan2(movedX, movedZ);
    body.currentSpeed = movedDist / dt;
    return true;
  }
  body.currentSpeed = 0;
  return false;
}
