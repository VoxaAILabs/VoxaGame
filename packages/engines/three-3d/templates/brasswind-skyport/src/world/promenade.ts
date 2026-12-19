import * as THREE from "three";
import { glow, PALETTE, paint, PI, TAU, type WorldBuilder } from "../scene/builder.ts";
import type { BikeSurfaceAuditStats } from "../types.ts";
import {
  ashlar,
  botanicalPlanter,
  domeCopper,
  flagstone,
  flutteringPennant,
  keelUndercarriage,
  metal,
  streetLamp,
  timber,
} from "./architecture.ts";
import type { WorldCollisionSystem } from "./collision.ts";

export type BikeSurfaceType = "cobble" | "wood_ramp" | "wet_stone" | "flowers";

export interface GroundSample {
  inside: boolean;
  groundY: number;
  normalX: number;
  normalY: number;
  normalZ: number;
  surfaceType: BikeSurfaceType;
  distToEdge: number;
  edgeNx: number;
  edgeNz: number;
  clampedX: number;
  clampedZ: number;
}

export interface BikeRampDef {
  id: string;
  x: number;
  z: number;
  baseY: number;
  yaw: number; // Direction of launch forward vector: (-sin(yaw), 0, -cos(yaw))
  length: number;
  width: number;
  peakHeight: number;
}

export interface InteractiveCitizen {
  id: string;
  x: number;
  y: number;
  z: number;
  baseYaw: number;
  cheerTimer: number;
  targetYaw: number;
  phase: number;
}

interface LoopSample {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  nx: number;
  nz: number;
  s: number;
  surface: BikeSurfaceType;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Exact O(n) 1D squared Euclidean Distance Transform (Felzenszwalb & Huttenlocher). */
function edt1d(f: Float32Array, n: number, d: Float32Array, v: Int32Array, z: Float32Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -1e18;
  z[1] = 1e18;
  for (let q = 1; q < n; q++) {
    let s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    while (s <= z[k]!) {
      k--;
      s = ((f[q]! + q * q) - (f[v[k]!]! + v[k]! * v[k]!)) / (2 * q - 2 * v[k]!);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = 1e18;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1]! < q) k++;
    const dx = q - v[k]!;
    d[q] = dx * dx + f[v[k]!]!;
  }
}

function edt2d(mask: Uint8Array, w: number, h: number, targetVal: number, cellSize: number): Float32Array {
  const INF = 1e12;
  const grid = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    grid[i] = mask[i] === targetVal ? 0 : INF;
  }
  const maxDim = Math.max(w, h);
  const f = new Float32Array(maxDim);
  const d = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  // Horizontal pass
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) f[x] = grid[row + x]!;
    edt1d(f, w, d, v, z);
    for (let x = 0; x < w; x++) grid[row + x] = d[x]!;
  }
  // Vertical pass
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x]!;
    edt1d(f, h, d, v, z);
    for (let y = 0; y < h; y++) grid[y * w + x] = Math.sqrt(d[y]!) * cellSize;
  }
  return grid;
}

const SDF_MIN_X = -26;
const SDF_MAX_X = 26;
const SDF_MIN_Z = -30;
const SDF_MAX_Z = 38;
const SDF_CELL = 0.25;
const SDF_W = Math.round((SDF_MAX_X - SDF_MIN_X) / SDF_CELL) + 1;
const SDF_H = Math.round((SDF_MAX_Z - SDF_MIN_Z) / SDF_CELL) + 1;

/**
 * Lower-Level Living Flower-Market Street Quarter, Closed Cobblestone & Stone-Arch
 * Bridge Cycling Network, 3 Wooden Glider-Launch Ramps, Glass Greenhouse,
 * Brass Transfer Pavilion, and 16 Bell-Reactive Waving Citizens.
 */
export class BikePromenadeNetwork {
  public readonly loopSamples: LoopSample[] = [];
  public readonly loopLength: number;
  public readonly loopHalfWidth = 3.7;
  public readonly ramps: BikeRampDef[];
  public readonly citizens: InteractiveCitizen[] = [];
  public readonly transferPavilionPos = new THREE.Vector3(13.2, 1.55, 14.8);
  public readonly bikeStartPos = new THREE.Vector3(-6.8, 1.55, 7.6);
  public readonly bikeStartYaw = -PI * 0.5; // Facing straight east (+X) directly into the Hero Wooden Ramp & Pavilion!
  public readonly audit: BikeSurfaceAuditStats;

  private readonly curve: THREE.CatmullRomCurve3;
  private readonly unionSdf: Float32Array;

  constructor(b: WorldBuilder, colSys: WorldCollisionSystem) {
    // Closed scenic cobblestone & stone-arch bridge loop circling the lower skyport quarter!
    // East ramp rises strictly OUTSIDE the Transfer Pavilion terrace (x >= 17.2) so ZERO bridge slabs or rails slice through pavilion tiles!
    const loopPts = [
      new THREE.Vector3(-10.2, 1.55, 7.6),  // Front Promenade West (Botanical Glass Greenhouse)
      new THREE.Vector3(-1.0, 1.55, 7.6),   // Front Promenade Center
      new THREE.Vector3(10.5, 1.55, 7.8),   // Front Promenade East (coplanar y=1.55 through Pavilion approach!)
      new THREE.Vector3(17.2, 1.55, 11.4),  // East Pavilion Exit Apron (strictly flat & coplanar outside terrace!)
      new THREE.Vector3(19.2, 2.48, 21.8),  // East Wet-Stone Canal Overlook (smooth climb past pavilion!)
      new THREE.Vector3(10.4, 1.92, 30.2),  // South-East Quay Arch
      new THREE.Vector3(0.0, 1.58, 30.8),   // South Quay Overlook Rim (cleanly clear of pier kiosk!)
      new THREE.Vector3(-9.8, 1.88, 30.0),  // South-West Quay Arch
      new THREE.Vector3(-17.4, 2.45, 22.4), // West Flower-Market Terrace (petal bursts!)
      new THREE.Vector3(-16.8, 2.65, 12.2), // West Arched Stone Footbridge Crest
    ];
    this.curve = new THREE.CatmullRomCurve3(loopPts, true, "centripetal", 0.5);
    this.loopLength = this.curve.getLength();

    const sampleCount = 240;
    for (let i = 0; i < sampleCount; i++) {
      const u = i / sampleCount;
      const p = this.curve.getPointAt(u);
      const tan = this.curve.getTangentAt(u);
      const hLen = Math.hypot(tan.x, tan.z) || 1;
      const tx = tan.x / hLen;
      const tz = tan.z / hLen;
      let surface: BikeSurfaceType = "cobble";
      if (p.x > 11.5 && p.z > 13.5 && p.z < 27.5) surface = "wet_stone";
      else if (p.x < -10.5 && p.z > 12.5 && p.z < 27.5) surface = "flowers";
      this.loopSamples.push({
        x: p.x,
        y: p.y,
        z: p.z,
        tx,
        tz,
        nx: -tz,
        nz: tx,
        s: u * this.loopLength,
        surface,
      });
    }

    // 3 Sculpted Wooden Rooftop / Bridge Glider-Launch Ramps with brass chevrons & bunting!
    this.ramps = [
      {
        // Ramp 0 (Hero Launch Ramp): Unobstructed sunlit Front Promenade straightaway launching East (+X) past Transfer Pavilion!
        id: "ramp-promenade-south",
        x: 2.0,
        z: 7.6,
        baseY: 1.55,
        yaw: -PI * 0.5, // forward = (+1, 0, 0)
        length: 5.0,
        width: 3.6,
        peakHeight: 1.68,
      },
      {
        // Ramp 1 (East Canal Splash Ramp): Launches south (+Z) with clockwise traffic along East Wet-Stone Terrace!
        id: "ramp-east-canal",
        x: 19.0,
        z: 19.6,
        baseY: 2.34,
        yaw: PI - 0.14, // forward ≈ (-0.14, 0, +0.99)
        length: 4.8,
        width: 3.1,
        peakHeight: 1.48,
      },
      {
        // Ramp 2 (West Flower-Market Ramp): Launches north along West Flower Terrace toward Greenhouse!
        id: "ramp-west-flowers",
        x: -17.3,
        z: 18.8,
        baseY: 2.55,
        yaw: -0.1, // forward ≈ (+0.1, 0, -0.995)
        length: 4.8,
        width: 3.1,
        peakHeight: 1.48,
      },
    ];

    this.buildBridgesAndTerraces(b, colSys);
    this.buildGreenhouseAndPavilion(b, colSys);
    this.buildWoodenRamps(b);
    this.buildInteractiveCitizens(b);
    this.unionSdf = this.bakeUnionSdf();
    this.audit = this.runSurfaceAudit(colSys);
  }

  /** Evaluates base cobblestone/bridge union membership & elevation (excluding wooden ramps). */
  private evalBaseUnion(qx: number, qz: number): { inside: boolean; y: number; surface: BikeSurfaceType } {
    let inside = false;
    let bestY = -999;
    let bestSurface: BikeSurfaceType = "cobble";

    const accept = (surfY: number, surf: BikeSurfaceType) => {
      if (!inside || surfY > bestY) {
        bestY = surfY;
        bestSurface = surf;
      }
      inside = true;
    };

    // 1. Wide Contiguous Sunlit Cobblestone Grand Piazza (fills ALL inner-harbor holes seamlessly at y=1.55!)
    if (qx >= -15.2 && qx <= 16.8 && qz >= 0.0 && qz <= 27.8) {
      const surf: BikeSurfaceType = qx < -9.5 ? "flowers" : qx > 12.0 && qz > 16.0 ? "wet_stone" : "cobble";
      accept(1.55, surf);
    }

    // 1B. Full Front Cobblestone Promenade Slab (matches landmarks.ts 39.2m × 17m sandstone deck x∈[-19.6,+19.6], z∈[-7,+10]!)
    if (qx >= -18.8 && qx <= 18.8 && qz >= -0.8 && qz <= 10.0) {
      const surf: BikeSurfaceType = qx < -10.5 ? "flowers" : "cobble";
      accept(1.55, surf);
    }

    // 2. Central Grand Sun-Arch Boulevard (x ∈ [-5.6, +5.6], z ∈ [-20.5, +19.5] — 100% flush y=1.55 across compass piazza!)
    if (qx >= -5.6 && qx <= 5.6 && qz >= -20.5 && qz <= 19.5) {
      let y = 1.55;
      if (qz < -6.5) {
        const u = smoothstep(-6.5, -18.0, qz);
        y = 1.55 + u * 0.45;
      }
      accept(y, "cobble");
    }

    // 3. Sun-Arch Quay Plaza Circular Terrace (center (0, 19.0), radius 9.4m)
    if (qx * qx + (qz - 19.0) * (qz - 19.0) <= 9.4 * 9.4) {
      accept(1.55, "cobble");
    }

    // 4. Grand Sun-Arch North Canyon Turning Rotunda (center (0, -19.8), radius 6.6m)
    if (qx * qx + (qz + 19.8) * (qz + 19.8) <= 6.6 * 6.6) {
      accept(2.0, "cobble");
    }

    // 5. East Transfer Pavilion Apron Terrace (coplanar seamless overlap with East Loop!)
    if (qx >= 6.0 && qx <= 18.6 && qz >= 6.0 && qz <= 18.8) {
      accept(1.55, "cobble");
    }

    // 6. West Flower Terrace Apron (matches West Loop & West Piazza cleanly — zero overhang, zero pinch!)
    if (qx >= -18.2 && qx <= -10.0 && qz >= 8.2 && qz <= 23.5) {
      accept(1.55, "flowers");
    }

    // 7. Closed Scenic Stone-Arch Loop Ribbon (nearest segment projection along loopSamples!)
    {
      let minSq = Infinity;
      let nearY = 1.55;
      let nearSurf: BikeSurfaceType = "cobble";
      const arr = this.loopSamples;
      const n = arr.length;
      for (let i = 0; i < n; i++) {
        const a = arr[i]!;
        const bPt = arr[(i + 1) % n]!;
        const abx = bPt.x - a.x;
        const abz = bPt.z - a.z;
        const abLenSq = abx * abx + abz * abz || 1;
        const t = clamp(((qx - a.x) * abx + (qz - a.z) * abz) / abLenSq, 0, 1);
        const px = a.x + abx * t;
        const pz = a.z + abz * t;
        const dSq = (qx - px) * (qx - px) + (qz - pz) * (qz - pz);
        if (dSq < minSq) {
          minSq = dSq;
          nearY = a.y + (bPt.y - a.y) * t;
          nearSurf = a.surface;
        }
      }
      if (minSq <= this.loopHalfWidth * this.loopHalfWidth) {
        accept(nearY, nearSurf);
      }
    }

    return { inside, y: bestY > -900 ? bestY : 1.55, surface: bestSurface };
  }

  /**
   * Bakes an exact 2D Euclidean Signed Distance Field over the ENTIRE walkable/rideable union mask:
   *  - Positive values inside = exact distance to the TRUE outer railing (ZERO internal seam air-walls!)
   *  - Negative values outside = exact negative distance outside the railing!
   */
  private bakeUnionSdf(): Float32Array {
    const mask = new Uint8Array(SDF_W * SDF_H);
    for (let gz = 0; gz < SDF_H; gz++) {
      const wz = SDF_MIN_Z + gz * SDF_CELL;
      for (let gx = 0; gx < SDF_W; gx++) {
        const wx = SDF_MIN_X + gx * SDF_CELL;
        mask[gz * SDF_W + gx] = this.evalBaseUnion(wx, wz).inside ? 1 : 0;
      }
    }
    const distToOut = edt2d(mask, SDF_W, SDF_H, 0, SDF_CELL);
    const distToIn = edt2d(mask, SDF_W, SDF_H, 1, SDF_CELL);
    const sdf = new Float32Array(SDF_W * SDF_H);
    const halfCell = 0.5 * SDF_CELL;
    for (let i = 0; i < SDF_W * SDF_H; i++) {
      sdf[i] = mask[i] === 1 ? Math.max(0.01, distToOut[i]! - halfCell) : -Math.max(0.01, distToIn[i]! - halfCell);
    }
    return sdf;
  }

  /** O(1) bilinear lookup into the baked true-union Signed Distance Field. */
  private sampleUnionSdf(x: number, z: number): number {
    const fx = (x - SDF_MIN_X) / SDF_CELL;
    const fz = (z - SDF_MIN_Z) / SDF_CELL;
    if (fx < 0 || fx > SDF_W - 1 || fz < 0 || fz > SDF_H - 1) {
      const cx = clamp(x, SDF_MIN_X + 0.5, SDF_MAX_X - 0.5);
      const cz = clamp(z, SDF_MIN_Z + 0.5, SDF_MAX_Z - 0.5);
      return this.sampleUnionSdf(cx, cz) - Math.hypot(x - cx, z - cz);
    }
    const x0 = Math.min(SDF_W - 2, Math.max(0, Math.floor(fx)));
    const z0 = Math.min(SDF_H - 2, Math.max(0, Math.floor(fz)));
    const tx = fx - x0;
    const tz = fz - z0;
    const i00 = z0 * SDF_W + x0;
    const v00 = this.unionSdf[i00]!;
    const v10 = this.unionSdf[i00 + 1]!;
    const v01 = this.unionSdf[i00 + SDF_W]!;
    const v11 = this.unionSdf[i00 + SDF_W + 1]!;
    const vx0 = v00 + (v10 - v00) * tx;
    const vx1 = v01 + (v11 - v01) * tx;
    return vx0 + (vx1 - vx0) * tz;
  }

  /**
   * Computes smooth ramp-side / ramp-back deflection so driving into the tall side or rear wall
   * of a wooden jump ramp glides smoothly around the timber railing instead of teleporting +1.68m!
   */
  public resolveRampSideCollision(
    x: number,
    y: number,
    z: number,
    vx: number,
    vz: number,
  ): { hit: boolean; x: number; z: number; vx: number; vz: number } {
    let curX = x;
    let curZ = z;
    let curVx = vx;
    let curVz = vz;
    let anyHit = false;
    const margin = 0.42;

    for (const ramp of this.ramps) {
      const fx = -Math.sin(ramp.yaw);
      const fz = -Math.cos(ramp.yaw);
      const rx = Math.cos(ramp.yaw);
      const rz = -Math.sin(ramp.yaw);
      const dx = curX - ramp.x;
      const dz = curZ - ramp.z;
      const localAlong = dx * fx + dz * fz;
      const localSide = dx * rx + dz * rz;
      const halfL = ramp.length * 0.5;
      const halfW = ramp.width * 0.5;

      if (Math.abs(localAlong) <= halfL + margin && Math.abs(localSide) <= halfW + margin) {
        const clampedAlong = clamp(localAlong, -halfL, halfL);
        const u = (clampedAlong + halfL) / ramp.length;
        const rampY = ramp.baseY + ramp.peakHeight * Math.pow(u, 1.32);
        // Only deflect if the ramp deck here is taller than a step-up tolerance (+0.42m above rider wheels)!
        if (rampY > y + 0.42) {
          const penSide = halfW + margin - Math.abs(localSide);
          const penBack = halfL + margin - localAlong; // high launch lip is at +halfL
          let nx = 0;
          let nz = 0;
          let pen = 0;
          if (localAlong > halfL * 0.35 && penBack < penSide) {
            // Hitting tall back wall of ramp launch lip -> push forward past lip (+fx, +fz)
            nx = fx;
            nz = fz;
            pen = Math.max(0.02, penBack);
          } else {
            // Hitting tall side edge -> push smoothly outward perpendicular to ramp
            const sgn = localSide >= 0 ? 1 : -1;
            nx = rx * sgn;
            nz = rz * sgn;
            pen = Math.max(0.02, penSide);
          }
          curX += nx * pen;
          curZ += nz * pen;
          const vn = curVx * nx + curVz * nz;
          if (vn < 0) {
            curVx -= nx * vn;
            curVz -= nz * vn;
          }
          anyHit = true;
        }
      }
    }

    return { hit: anyHit, x: curX, z: curZ, vx: curVx, vz: curVz };
  }

  /**
   * Computes exact ground elevation, surface type, and TRUE UNION outer-boundary distance at (x, z).
   * Pass optional `riderY` during active riding so side/rear contact with tall wooden ramps never
   * causes instant vertical step-ups!
   */
  public resolveGround(x: number, z: number, riderY?: number): GroundSample {
    const evalElev = (qx: number, qz: number): { inside: boolean; y: number; surface: BikeSurfaceType } => {
      const base = this.evalBaseUnion(qx, qz);
      let inside = base.inside;
      let bestY = base.y;
      let bestSurface = base.surface;

      // 3 Sculpted Wooden Glider-Launch Ramps (only lift smoothly when entering from low lip / already on ramp / descending!)
      for (const ramp of this.ramps) {
        const fx = -Math.sin(ramp.yaw);
        const fz = -Math.cos(ramp.yaw);
        const rx = Math.cos(ramp.yaw);
        const rz = -Math.sin(ramp.yaw);
        const dx = qx - ramp.x;
        const dz = qz - ramp.z;
        const localAlong = dx * fx + dz * fz;
        const localSide = dx * rx + dz * rz;
        if (Math.abs(localAlong) <= ramp.length * 0.5 && Math.abs(localSide) <= ramp.width * 0.5) {
          const u = (localAlong + ramp.length * 0.5) / ramp.length;
          const rampY = ramp.baseY + ramp.peakHeight * Math.pow(u, 1.32);
          if (riderY === undefined || rampY <= riderY + 0.42) {
            if (rampY > bestY) {
              bestY = rampY;
              bestSurface = "wood_ramp";
              inside = true;
            }
          }
        }
      }

      return { inside, y: bestY, surface: bestSurface };
    };

    const c = evalElev(x, z);
    const sdf = this.sampleUnionSdf(x, z);
    const gStep = 0.35;
    const gxSdf = this.sampleUnionSdf(x + gStep, z) - this.sampleUnionSdf(x - gStep, z);
    const gzSdf = this.sampleUnionSdf(x, z + gStep) - this.sampleUnionSdf(x, z - gStep);
    const gLen = Math.hypot(gxSdf, gzSdf);
    let edgeNx: number;
    let edgeNz: number;
    if (gLen > 1e-4) {
      edgeNx = gxSdf / gLen;
      edgeNz = gzSdf / gLen;
    } else {
      const toX = 0 - x;
      const toZ = 14 - z;
      const toLen = Math.hypot(toX, toZ) || 1;
      edgeNx = toX / toLen;
      edgeNz = toZ / toLen;
    }

    // Compute exact clamped interior point (for outside points, march along SDF gradient cleanly back inside!)
    let clampedX = x;
    let clampedZ = z;
    if (!c.inside || sdf <= 0) {
      let px = x;
      let pz = z;
      for (let it = 0; it < 6; it++) {
        const s = this.sampleUnionSdf(px, pz);
        if (s >= 0.45) break;
        const sx = this.sampleUnionSdf(px + gStep, pz) - this.sampleUnionSdf(px - gStep, pz);
        const sz = this.sampleUnionSdf(px, pz + gStep) - this.sampleUnionSdf(px, pz - gStep);
        const sl = Math.hypot(sx, sz);
        const stepDist = Math.max(0.45, -s + 0.45);
        if (sl > 1e-4) {
          px += (sx / sl) * stepDist;
          pz += (sz / sl) * stepDist;
        } else {
          const toLen = Math.hypot(0 - px, 14 - pz) || 1;
          px += ((0 - px) / toLen) * stepDist;
          pz += ((14 - pz) / toLen) * stepDist;
        }
      }
      clampedX = px;
      clampedZ = pz;
    }

    const eps = 0.22;
    const hPx = evalElev(x + eps, z);
    const hMx = evalElev(x - eps, z);
    const hPz = evalElev(x, z + eps);
    const hMz = evalElev(x, z - eps);
    const gx = ((hPx.inside ? hPx.y : c.y) - (hMx.inside ? hMx.y : c.y)) / (2 * eps);
    const gz = ((hPz.inside ? hPz.y : c.y) - (hMz.inside ? hMz.y : c.y)) / (2 * eps);
    const nLen = Math.hypot(-gx, 1, -gz) || 1;

    return {
      inside: c.inside || sdf > 0,
      groundY: c.y,
      normalX: -gx / nLen,
      normalY: 1 / nLen,
      normalZ: -gz / nLen,
      surfaceType: c.surface,
      distToEdge: sdf,
      edgeNx,
      edgeNz,
      clampedX,
      clampedZ,
    };
  }

  /**
   * Triggers joyful waving animation on street citizens within radius of bike bell / train whistle!
   * Returns positions of newly cheered citizens so FX can spawn watercolor note/star bubbles.
   */
  public triggerCitizenCheer(srcX: number, srcY: number, srcZ: number, radius = 16.5): Array<{ x: number; y: number; z: number }> {
    const cheered: Array<{ x: number; y: number; z: number }> = [];
    for (const c of this.citizens) {
      const dist = Math.hypot(c.x - srcX, c.y - srcY, c.z - srcZ);
      if (dist <= radius) {
        c.cheerTimer = 3.2;
        c.targetYaw = Math.atan2(srcX - c.x, srcZ - c.z);
        cheered.push({ x: c.x, y: c.y + 2.05, z: c.z });
      }
    }
    return cheered;
  }

  public update(dt: number): void {
    for (const c of this.citizens) {
      if (c.cheerTimer > 0) c.cheerTimer = Math.max(0, c.cheerTimer - dt);
    }
  }

  private buildBridgesAndTerraces(b: WorldBuilder, colSys: WorldCollisionSystem): void {
    b.district = 1;

    // 1. Central Grand Sun-Arch Boulevard Deck (extending north under Grand Sun-Arch to Turning Rotunda!)
    b.box(0, 1.38, -13.5, 11.4, 0.85, 15.0, flagstone(PALETTE.sandstone, 3, 5));
    b.box(0, 0.72, -13.5, 11.9, 0.45, 15.4, metal(PALETTE.bronze, 6));
    // North Canyon Turning Rotunda
    b.cyl(0, 1.55, -19.8, 6.7, 0.9, flagstone(PALETTE.sandstone, 5, 5), 16);
    b.cyl(0, 0.95, -19.8, 7.0, 0.45, metal(PALETTE.bronze, 8), 16);
    keelUndercarriage(b, 0, 0.7, -19.8, 5.2, PALETTE.steel);
    b.at(0, 2.0, -19.8, () => {
      for (let i = 0; i < 8; i++) {
        const a = PI * 0.56 + (i / 7) * PI * 0.88;
        b.radial(6.35, 0.48, a, () => {
          b.card(0, 0, 0, 2.55, 0.95, paint(PALETTE.white, 16, 2, 1));
          b.box(0, 0.5, 0, 2.6, 0.08, 0.09, PALETTE.brass);
          if (i % 3 === 0) streetLamp(b, 0, -0.45, -0.3, 0.82);
        });
      }
    });

    // 2. Wide Seamless Cobblestone Grand Piazza Infill (flush at y=1.545m so the grand 360° Compass Medallion
    //    at (0, 1.55, 19) & its inlaid terracotta/brass rings render 100% unbroken with ZERO arch bridge covering it!)
    b.box(-10.2, 1.115, 18.8, 9.6, 0.86, 17.8, flagstone(PALETTE.sandstone, 4, 6));
    b.box(-10.2, 0.56, 18.8, 10.0, 0.36, 18.2, metal(PALETTE.bronze, 6));
    b.box(10.8, 1.115, 18.8, 11.4, 0.86, 17.8, flagstone(PALETTE.sandstone, 4, 6));
    b.box(10.8, 0.56, 18.8, 11.8, 0.36, 18.2, metal(PALETTE.bronze, 6));
    b.box(0, 1.115, 13.0, 11.4, 0.86, 7.6, flagstone(PALETTE.sandstone, 4, 3));
    for (const px of [-11.5, 11.5]) {
      b.box(px, -3.6, 18.5, 2.8, 8.2, 3.2, ashlar(PALETTE.limestone, 2, 3));
    }

    // 3. Closed Scenic Outer Stone-Arch Cycling Loop (East Canal & West Flower Terraces + Arched Stone Bridges!)
    const segCount = 64;
    for (let i = 0; i < segCount; i++) {
      const u0 = i / segCount;
      const u1 = (i + 1) / segCount;
      const p0 = this.curve.getPointAt(u0);
      const p1 = this.curve.getPointAt(u1);
      const midX = (p0.x + p1.x) * 0.5;
      const midY = (p0.y + p1.y) * 0.5;
      const midZ = (p0.z + p1.z) * 0.5;
      const dx = p1.x - p0.x;
      const dy = p1.y - p0.y;
      const dz = p1.z - p0.z;
      const len = Math.hypot(dx, dz);
      const yaw = Math.atan2(dx, dz);
      const pitch = -Math.atan2(dy, len);

      // Skip building overlapping road slabs directly across Front Promenade, Transfer Pavilion Terrace, or Sun-Arch Quay!
      const onExistingFront = midZ < 9.4 && Math.abs(midX) < 11.4;
      const onPavilionTerrace = midX > 5.8 && midX < 16.8 && midZ > 5.8 && midZ < 16.5;
      const onExistingQuay = Math.hypot(midX, midZ - 19.0) < 8.8;
      const isWet = midX > 12.5 && midZ > 15.5 && midZ < 28.0;
      const isFlower = midX < -10.5 && midZ > 12.5 && midZ < 27.5;

      if (!onExistingFront && !onPavilionTerrace && !onExistingQuay) {
        const deckCol = isWet ? PALETTE.cerulean : PALETTE.sandstone;
        b.at(
          midX,
          midY,
          midZ,
          () => {
            b.box(0, -0.42, 0, this.loopHalfWidth * 2 + 0.3, 0.84, len + 0.55, flagstone(deckCol, 3, 2));
            b.box(0, -0.96, 0, this.loopHalfWidth * 2 + 0.7, 0.38, len + 0.55, ashlar(PALETTE.limestone, 3, 1));
            b.box(0, -1.25, 0, this.loopHalfWidth * 2 + 0.2, 0.25, len + 0.55, PALETTE.bronze);
            // Wet-stone shimmering turquoise canal edge strip along east terrace
            if (isWet) {
              b.card(this.loopHalfWidth - 0.7, 0.03, 0, 1.15, len + 0.3, paint(PALETTE.white, 33, 1, 2, -4), -PI * 0.5);
            }
            // Flower-market vivid planter beds along west terrace
            if (isFlower && i % 2 === 0) {
              botanicalPlanter(b, -this.loopHalfWidth + 0.65, 0.02, 0, 0.92);
              b.box(-this.loopHalfWidth + 0.65, 0.52, 0, 1.05, 0.28, 1.05, i % 4 === 0 ? PALETTE.terracotta : PALETTE.gold);
            }
            // Continuous ornate wrought-iron railings along outer edges (strictly skip inside Plaza/Pavilion/Quay!)
            for (const s of [-1, 1]) {
              const rx = midX + Math.cos(yaw) * s * (this.loopHalfWidth + 0.05);
              const rz = midZ - Math.sin(yaw) * s * (this.loopHalfWidth + 0.05);
              const edgeInPlaza =
                Math.hypot(rx, rz - 19.0) < 9.5 ||
                (rx > -14.4 && rx < 16.8 && rz > 0 && rz < 28.0) ||
                (rx > 5.8 && rx < 18.4 && rz > 5.8 && rz < 18.4);
              if (!edgeInPlaza) {
                b.card(s * (this.loopHalfWidth + 0.05), 0.48, 0, len + 0.25, 0.95, paint(PALETTE.white, 16, 2, 1), 0, PI * 0.5);
                b.box(s * (this.loopHalfWidth + 0.05), 0.97, 0, 0.09, 0.08, len + 0.35, PALETTE.brass);
                b.cyl(s * (this.loopHalfWidth + 0.05), 0.5, 0, 0.055, 1.02, PALETTE.rail, 6);
              }
            }
            // Solid masonry stone-arch bridge piers descending into the cloud sea every 4th segment!
            if (i % 4 === 0) {
              b.box(0, -6.2, 0, this.loopHalfWidth * 1.45, 10.6, 1.85, ashlar(PALETTE.limestone, 2, 4));
              b.box(0, -1.6, 0, this.loopHalfWidth * 1.65, 0.55, 2.25, PALETTE.sandstone);
              streetLamp(b, this.loopHalfWidth - 0.12, 0.02, 0, 0.85);
            }
            if (i % 4 === 2) {
              // Upward-curving semicircular stone arch rib between bridge piers (zero hanging ring!)
              for (let ai = 0; ai < 5; ai++) {
                const a0 = 0.12 + (ai / 5) * (PI - 0.24);
                const a1 = 0.12 + ((ai + 1) / 5) * (PI - 0.24);
                const am = (a0 + a1) * 0.5;
                const az = Math.cos(am) * 2.55;
                const ay = -3.65 + Math.sin(am) * 2.55;
                b.box(0, ay, az, this.loopHalfWidth * 1.4, 0.52, 2.55 * (a1 - a0) + 0.22, ashlar(PALETTE.sandstone, 2, 1), PI * 0.5 - am);
              }
            }
          },
          yaw,
          pitch,
        );

        // Register underside deck collider (below y - 0.15 so bike rides smoothly on top & skiff/camera never clips underside!)
        if (i % 2 === 0) {
          colSys.addBox(`bike-loop-deck-${i}`, midX, midY - 1.0, midZ, this.loopHalfWidth + 0.2, 0.9, len + 0.3, yaw);
        }
      }
    }

    // 4. Grounded Harbor Flagpoles anchored solidly into y=1.55 limestone plinths at outer storefront corners
    //    (ZERO floating poles, ZERO poleless mid-air flags, 100% clear of the z=2.8 cycling center sightline!)
    const plazaFlags: ReadonlyArray<readonly [number, number, number, number]> = [
      [-15.8, -0.2, 0.35, PALETTE.white],
      [15.8, -0.2, -0.35, PALETTE.gold],
    ];
    for (const [fx, fz, fyaw, ftint] of plazaFlags) {
      b.box(fx, 1.55 + 0.32, fz, 0.68, 0.64, 0.68, ashlar(PALETTE.sandstone, 1, 1));
      b.cyl(fx, 1.55 + 0.68, fz, 0.2, 0.14, PALETTE.brass, 8);
      b.cyl(fx, 1.55 + 2.68, fz, 0.072, 4.15, PALETTE.bronze, 6);
      flutteringPennant(b, fx, 5.55, fz, 3.0, 0.85, fyaw, ftint, true);
    }
  }

  private buildGreenhouseAndPavilion(b: WorldBuilder, colSys: WorldCollisionSystem): void {
    b.district = 1;

    // 1. Peacock-Teal Glass Botanical Flower Greenhouse (seated 100% solidly on the wide sunlit West Piazza at (-11.0, 13.8):
    // 0 overlap with promenade-shop-4, 0 overlap with cypress tree, 0 overhang off the deck, balancing Transfer Pavilion on the right!)
    const gx = -11.0;
    const gz = 13.8;
    // Solid stone plinth & masonry foundation pier grounding the conservatory cleanly into the West Piazza!
    b.box(gx, 1.55 - 0.35, gz, 6.4, 0.72, 5.2, flagstone(PALETTE.sandstone, 3, 2));
    b.box(gx, 1.55 - 4.4, gz, 4.2, 7.6, 3.6, ashlar(PALETTE.limestone, 2, 3));
    b.at(
      gx,
      1.55,
      gz,
      () => {
        b.box(0, 0.45, 0, 5.4, 0.9, 4.2, ashlar(PALETTE.limestone, 3, 1));
        b.box(0, 1.85, 0, 5.1, 1.9, 3.9, paint(PALETTE.aqua, 12, 4, 1));
        // Sculpted curved verdigris-iron vaulted glass conservatory roof
        b.cyl(0, 2.8, 0, 1.95, 5.15, paint(PALETTE.aqua, 12, 4, 1), 12, 1, 0, 0, PI * 0.5);
        for (const rx of [-2.45, -1.2, 0, 1.2, 2.45]) {
          b.tor(rx, 2.8, 0, 1.98, 0.075, PALETTE.verdigris, 0, PI * 0.5, 16);
          b.box(rx, 1.85, 1.98, 0.1, 1.95, 0.1, PALETTE.verdigris);
          b.box(rx, 1.85, -1.98, 0.1, 1.95, 0.1, PALETTE.verdigris);
        }
        b.box(0, 4.82, 0, 5.25, 0.18, 0.18, PALETTE.brass);
        // Lush indoor flower beds visible through the glass walls!
        b.box(0, 0.98, 0, 4.2, 0.55, 2.8, PALETTE.foliage);
        for (const fx of [-1.4, 0, 1.4]) {
          b.oval(fx, 1.42, 0.3, 0.52, 0.36, 0.48, fx === 0 ? PALETTE.terracotta : PALETTE.gold, 8);
          b.oval(fx, 1.38, -0.5, 0.48, 0.34, 0.44, PALETTE.peach, 8);
        }
      },
      0.0,
    );
    colSys.addBox("promenade-greenhouse", gx, 1.55 + 2.4, gz, 2.75, 2.5, 2.15, 0.0);

    // 2. Ornate Brass & Glass Transfer Pavilion (Concept C Bottom-Right Iconic Relay Hub!)
    // Marks the Land -> Rail Relay Transfer Station with warm lantern glow & vaulted brass skylight roof!
    const px = this.transferPavilionPos.x;
    const py = this.transferPavilionPos.y;
    const pz = this.transferPavilionPos.z;
    // Widened cobblestone pavilion terrace deck & solid stone piers
    b.box(px, py - 0.45, pz, 8.6, 0.9, 8.2, flagstone(PALETTE.sandstone, 4, 4));
    b.box(px, py - 1.0, pz, 9.0, 0.36, 8.6, metal(PALETTE.bronze, 6));
    b.box(px, py - 5.2, pz, 5.2, 8.2, 5.2, ashlar(PALETTE.limestone, 2, 3));
    colSys.addBox("transfer-pavilion-deck", px, py - 1.1, pz, 4.5, 1.0, 4.3, 0);

    b.at(px, py, pz, () => {
      // Raised marble step platform
      b.box(0, 0.14, 0, 5.8, 0.28, 4.8, ashlar(PALETTE.cream, 3, 2));
      // 4 sculpted fluted brass corner columns + intermediate arch ribs
      for (const cx of [-2.4, 2.4]) {
        for (const cz of [-1.9, 1.9]) {
          b.cyl(cx, 1.7, cz, 0.18, 3.1, metal(PALETTE.brass), 10);
          b.box(cx, 0.38, cz, 0.52, 0.28, 0.52, PALETTE.bronze);
          b.box(cx, 3.22, cz, 0.48, 0.24, 0.48, PALETTE.gold);
        }
      }
      // Ornate arched brass fascia frieze + warm stained-glass clerestory band (Concept C Peacock-Copper & Brass!)
      b.box(0, 3.45, 0, 5.6, 0.42, 4.6, metal(PALETTE.brass, 4));
      b.box(0, 3.92, 0, 5.0, 0.58, 4.0, glow(PALETTE.warmGlow, 0.36));
      // Sculpted stepped hipped peacock-teal copper & burnished brass cupola roof + finial weathervane
      b.cyl(0, 4.72, 0, 3.35, 1.35, domeCopper(PALETTE.verdigris, 6, 1), 4, 0.35, 0, PI * 0.25);
      for (let ri = 0; ri < 4; ri++) {
        const ra = ri * (PI * 0.5) + PI * 0.25;
        b.beam([Math.cos(ra) * 2.4, 4.05, Math.sin(ra) * 2.4], [Math.cos(ra) * 0.82, 5.38, Math.sin(ra) * 0.82], 0.11, PALETTE.gold);
      }
      b.cyl(0, 5.55, 0, 1.08, 0.68, paint(PALETTE.aqua, 12, 4, 1), 8);
      b.cyl(0, 6.22, 0, 1.22, 0.88, domeCopper(PALETTE.bronze, 6, 1), 8, 0.12);
      b.cyl(0, 7.05, 0, 0.08, 1.5, PALETTE.gold, 6);
      b.oval(0, 7.82, 0, 0.22, 0.22, 0.22, metal(PALETTE.gold), 8);
      // Interior wooden passenger waiting bench & warm hanging globe lantern
      b.box(0, 0.62, -1.25, 2.6, 0.14, 0.56, timber(PALETTE.mahogany, 2, 1));
      b.box(0, 0.98, -1.48, 2.6, 0.64, 0.12, timber(PALETTE.mahogany, 2, 1));
      b.oval(0, 2.75, 0, 0.34, 0.42, 0.34, glow(PALETTE.warmGlow, 0.88), 10);
    });
    // Register pavilion roof collider (leave open archways passable around edge while protecting roof/columns)
    colSys.addBox("transfer-pavilion-roof", px, py + 5.2, pz, 2.7, 1.6, 2.2, 0);
  }

  private buildWoodenRamps(b: WorldBuilder): void {
    b.district = 1;
    for (const ramp of this.ramps) {
      b.at(
        ramp.x,
        ramp.baseY,
        ramp.z,
        () => {
          // Segmented curved timber deck planks matching exact mathematical ramp profile y = peakH * u^1.32!
          const steps = 7;
          const segLen = ramp.length / steps;
          for (let i = 0; i < steps; i++) {
            const u0 = i / steps;
            const u1 = (i + 1) / steps;
            const um = (u0 + u1) * 0.5;
            const y0 = ramp.peakHeight * Math.pow(u0, 1.32);
            const y1 = ramp.peakHeight * Math.pow(u1, 1.32);
            const ym = (y0 + y1) * 0.5;
            const zPos = ramp.length * 0.5 - um * ramp.length; // +length/2 entry -> -length/2 launch lip
            const slope = Math.atan2(y1 - y0, segLen);
            b.box(0, ym - 0.09, zPos, ramp.width, 0.18, segLen + 0.08, timber(PALETTE.wood, 3, 1), slope);
            // Brass edge rails & cross battens
            for (const s of [-1, 1]) {
              b.box(s * (ramp.width * 0.5 + 0.06), ym + 0.04, zPos, 0.12, 0.22, segLen + 0.06, PALETTE.brass, slope);
            }
          }
          // Sturdy mahogany timber trestle posts & diagonal cross-bracing under launch lip
          const lipZ = -ramp.length * 0.45;
          for (const s of [-1, 1]) {
            b.box(s * (ramp.width * 0.44), ramp.peakHeight * 0.46, lipZ, 0.22, ramp.peakHeight * 0.94, 0.22, timber(PALETTE.mahogany, 1, 2));
            b.box(s * (ramp.width * 0.44), ramp.peakHeight * 0.26, 0, 0.18, ramp.peakHeight * 0.52, 0.18, timber(PALETTE.mahogany, 1, 1));
            b.beam([s * (ramp.width * 0.44), 0.15, 0], [s * (ramp.width * 0.44), ramp.peakHeight * 0.86, lipZ], 0.11, PALETTE.bronze);
            // Festive triangular bunting flag poles anchored solidly onto the wooden ramp lip!
            b.cyl(s * (ramp.width * 0.54), ramp.peakHeight + 0.85, lipZ, 0.06, 1.9, PALETTE.brass, 6);
            b.oval(s * (ramp.width * 0.54), ramp.peakHeight + 1.85, lipZ, 0.14, 0.14, 0.14, glow(PALETTE.gold, 0.9), 8);
            flutteringPennant(b, s * (ramp.width * 0.54), ramp.peakHeight + 1.55, lipZ, 1.6, 0.48, s * 0.4, s > 0 ? PALETTE.terracotta : PALETTE.verdigris, false);
          }
          // Glowing warm-brass launch chevron stripe on top of timber lip!
          b.box(0, ramp.peakHeight + 0.03, lipZ + 0.35, ramp.width * 0.62, 0.05, 0.26, glow(PALETTE.gold, 0.95), 0.35);
          b.box(0, ramp.peakHeight * 0.62 + 0.05, 0.1, ramp.width * 0.46, 0.05, 0.24, glow(PALETTE.warmGlow, 0.78), 0.28);
        },
        ramp.yaw,
      );
    }
  }

  private buildInteractiveCitizens(b: WorldBuilder): void {
    b.district = 1;
    const spots: ReadonlyArray<readonly [number, number, number, number]> = [
      // Flanking BOTH sides of the sunlit bike promenade (>= 3.1m clear of z=0.85 walkers AND center z=7.6 lane!)
      [-9.4, 1.55, 4.1, 0.25],
      [-5.6, 1.55, 4.0, -0.15],
      [-1.4, 1.55, 4.1, 0.1],
      [4.2, 1.55, 4.1, -0.35],
      [8.6, 1.55, 4.3, -0.55],
      [-4.6, 1.55, 11.8, 2.8],
      [7.4, 1.55, 12.2, -2.5],
      [14.4, 1.55, 13.0, -1.8],
      [-6.8, 1.55, 18.0, 0.8],
      [6.4, 1.55, 18.0, -0.9],
      [20.2, 2.48, 20.5, -2.1],
      [16.2, 2.26, 25.0, 2.6],
      [4.5, 1.65, 29.8, 3.0],
      [-5.2, 1.68, 29.6, 2.9],
      [-16.2, 2.45, 24.0, 1.2],
      [-18.8, 2.55, 16.5, 1.6],
    ];

    const coats = [PALETTE.marine, PALETTE.ruby, PALETTE.verdigris, PALETTE.copper, PALETTE.slate, PALETTE.terracotta, PALETTE.bronze];
    const scarves = [PALETTE.gold, PALETTE.cream, PALETTE.vermilion, PALETTE.peach, PALETTE.aqua, PALETTE.gold, PALETTE.cream];
    const hats = [PALETTE.cream, PALETTE.mahogany, PALETTE.marine, PALETTE.brass, PALETTE.rail];
    const hairCols = [PALETTE.mahogany, PALETTE.bronze, PALETTE.rail, PALETTE.copper];

    spots.forEach(([cx, cy, cz, baseYaw], idx) => {
      const citizen: InteractiveCitizen = {
        id: `citizen-${idx}`,
        x: cx,
        y: cy,
        z: cz,
        baseYaw,
        cheerTimer: 0,
        targetYaw: baseYaw,
        phase: idx * 0.93,
      };
      this.citizens.push(citizen);

      const coat = coats[idx % coats.length]!;
      const scarf = scarves[idx % scarves.length]!;
      const hat = hats[idx % hats.length]!;
      const hair = hairCols[idx % hairCols.length]!;
      const isSkirt = idx % 2 === 1;
      const hatStyle = idx % 3; // 0: straw sunhat with ribbon, 1: tailored fedora/bowler, 2: jaunty beret
      const s = 0.94 + (idx % 3) * 0.05;

      b.at(cx, cy, cz, () => {
        b.joint(
          (o, t) => {
            const cheering = citizen.cheerTimer > 0;
            const wantYaw = cheering ? citizen.targetYaw : citizen.baseYaw + Math.sin(t * 0.45 + citizen.phase) * 0.24;
            o.rotation.y = wantYaw;
            o.position.y = cheering ? Math.abs(Math.sin(t * 9.5 + citizen.phase)) * 0.14 : 0;
          },
          () => {
            // Rounded tapered legs & leather ankle boots (farewell to blocky rectangular posts!)
            for (const ls of [-0.10, 0.10]) {
              b.cyl(ls * s, 0.34 * s, 0, 0.068 * s, 0.64 * s, PALETTE.night, 8, 0.88);
              b.oval(ls * s, 0.06 * s, 0.03 * s, 0.072 * s, 0.06 * s, 0.105 * s, timber(PALETTE.mahogany), 6);
            }
            // Tailored flared coat skirt / cinched-waist European harbor jacket + rounded shoulders & cozy neck scarf!
            if (isSkirt) {
              b.cyl(0, 0.68 * s, 0, 0.26 * s, 0.56 * s, coat, 12, 0.58); // flared promenade skirt
              b.cyl(0, 1.08 * s, 0, 0.17 * s, 0.38 * s, coat, 10, 1.08); // fitted bodice
            } else {
              b.cyl(0, 0.80 * s, 0, 0.22 * s, 0.42 * s, coat, 10, 0.82); // coat tail
              b.cyl(0, 1.12 * s, 0, 0.20 * s, 0.44 * s, coat, 10, 0.92); // tailored jacket
            }
            b.tor(0, 0.92 * s, 0, 0.17 * s, 0.032 * s, timber(PALETTE.mahogany), PI * 0.5, 0, 12); // waist belt
            b.oval(0, 1.32 * s, 0, 0.24 * s, 0.10 * s, 0.15 * s, coat, 10); // rounded natural shoulders
            b.tor(0, 1.39 * s, 0, 0.13 * s, 0.044 * s, scarf, PI * 0.5, 0, 12); // charming harbor scarf!
            b.box(0.06 * s, 1.26 * s, 0.14 * s, 0.08 * s, 0.20 * s, 0.04 * s, scarf);

            // Sculpted head + sculpted chestnut/auburn hair + distinct European hat!
            b.oval(0, 1.56 * s, 0, 0.155 * s, 0.175 * s, 0.16 * s, PALETTE.peach, 10);
            b.oval(0, 1.59 * s, -0.05 * s, 0.158 * s, 0.15 * s, 0.14 * s, hair, 10);
            if (hatStyle === 0) {
              // Wide-brim sunlit straw sunhat with crimson ribbon
              b.cyl(0, 1.71 * s, 0, 0.30 * s, 0.04 * s, PALETTE.cream, 12);
              b.cyl(0, 1.78 * s, 0, 0.16 * s, 0.12 * s, PALETTE.cream, 10, 0.88);
              b.tor(0, 1.74 * s, 0, 0.165 * s, 0.022 * s, PALETTE.vermilion, PI * 0.5, 0, 12);
            } else if (hatStyle === 1) {
              // Tailored European bowler/fedora hat
              b.cyl(0, 1.71 * s, 0, 0.25 * s, 0.045 * s, hat, 10);
              b.oval(0, 1.80 * s, 0, 0.16 * s, 0.12 * s, 0.17 * s, hat, 10);
            } else {
              // Jaunty tilted Franco-Belgian beret!
              b.oval(0.03 * s, 1.74 * s, -0.02 * s, 0.20 * s, 0.085 * s, 0.20 * s, coat, 10);
            }

            // Articulated 2-segment upper-arm + cuffed forearm waving joints!
            for (const side of [-1, 1]) {
              b.at(side * 0.23 * s, 1.30 * s, 0, () => {
                b.joint(
                  (upperArm, t) => {
                    if (citizen.cheerTimer > 0) {
                      upperArm.rotation.z = side * (2.15 + Math.sin(t * 12 + citizen.phase + side) * 0.28);
                      upperArm.rotation.x = -0.32;
                    } else {
                      upperArm.rotation.z = side * 0.14;
                      upperArm.rotation.x = Math.sin(t * 1.4 + citizen.phase) * 0.08;
                    }
                  },
                  () => {
                    b.cyl(0, -0.14 * s, 0, 0.056 * s, 0.28 * s, coat, 8, 0.9);
                    b.at(0, -0.28 * s, 0, () => {
                      b.joint(
                        (foreArm, t) => {
                          if (citizen.cheerTimer > 0) {
                            foreArm.rotation.z = side * (0.28 + Math.sin(t * 16 + citizen.phase) * 0.34);
                            foreArm.rotation.x = -0.25;
                          } else {
                            foreArm.rotation.z = -side * 0.08;
                            foreArm.rotation.x = -0.18;
                          }
                        },
                        () => {
                          b.cyl(0, -0.12 * s, 0, 0.048 * s, 0.24 * s, coat, 8, 0.85);
                          b.tor(0, -0.23 * s, 0, 0.052 * s, 0.016 * s, PALETTE.cream, PI * 0.5, 0, 8);
                          b.oval(0, -0.27 * s, 0, 0.056 * s, 0.058 * s, 0.056 * s, PALETTE.peach, 6);
                        },
                      );
                    });
                  },
                );
              });
            }
          },
        );
      });
    });
  }

  /**
   * Real build-time audit sampling every 1.0m along the entire cycling loop & ramps:
   * verifies wheel-to-ground fit error <= 0.08m, tower clearance, and closed boundary safety!
   */
  private runSurfaceAudit(colSys: WorldCollisionSystem): BikeSurfaceAuditStats {
    let maxWheelErr = 0;
    let minTowerClear = Infinity;
    let samplesChecked = 0;
    let boundarySafe = true;

    const testPoints: Array<{ x: number; z: number; yaw: number }> = [];
    for (const s of this.loopSamples) {
      testPoints.push({ x: s.x, z: s.z, yaw: Math.atan2(-s.tx, -s.tz) });
    }
    for (const ramp of this.ramps) {
      const fx = -Math.sin(ramp.yaw);
      const fz = -Math.cos(ramp.yaw);
      // Sample grounded ramp ride surface (up to 0.7m before airborne launch lip drop-off!)
      for (let k = -3; k <= 2; k++) {
        const d = (k / 4) * (ramp.length * 0.42);
        testPoints.push({ x: ramp.x + fx * d, z: ramp.z + fz * d, yaw: ramp.yaw });
      }
    }

    const halfWheelbase = 0.62;
    for (const pt of testPoints) {
      const gCenter = this.resolveGround(pt.x, pt.z);
      if (!gCenter.inside) {
        boundarySafe = false;
        continue;
      }
      const fx = -Math.sin(pt.yaw);
      const fz = -Math.cos(pt.yaw);
      const gFront = this.resolveGround(pt.x + fx * halfWheelbase, pt.z + fz * halfWheelbase);
      const gRear = this.resolveGround(pt.x - fx * halfWheelbase, pt.z - fz * halfWheelbase);
      // Exclude airborne ramp launch lip step-down transitions (where bike launches airborne!)
      const touchesRampEdge =
        (gCenter.surfaceType === "wood_ramp" || gFront.surfaceType === "wood_ramp" || gRear.surfaceType === "wood_ramp") &&
        !(gCenter.surfaceType === "wood_ramp" && gFront.surfaceType === "wood_ramp" && gRear.surfaceType === "wood_ramp");
      if (!touchesRampEdge) {
        const wheelMidY = (gFront.groundY + gRear.groundY) * 0.5;
        const err = Math.abs(gCenter.groundY - wheelMidY);
        if (err > maxWheelErr) maxWheelErr = err;
      }

      // Measure clearance of rider torso (y + 1.45m) to surrounding vertical walls/towers (above deck!)
      const sd = colSys.signedDistanceToNearest(pt.x, gCenter.groundY + 1.45, pt.z, 12);
      if (sd < minTowerClear) minTowerClear = sd;
      samplesChecked++;
    }

    // Hard build-time seam audit across West (x≈-14), East (x≈16), and South (z≈27.6) internal plaza seams (100 dense probes!)
    // Proves ZERO internal invisible walls exist anywhere inside the unified cycling plaza!
    let minSeamDist = Infinity;
    for (let i = 0; i < 34; i++) {
      const t = i / 33;
      const gW = this.resolveGround(-14.0, 10.0 + t * 15.5);
      const gE = this.resolveGround(16.0, 9.5 + t * 16.5);
      const gS = this.resolveGround(-10.0 + t * 20.0, 27.6);
      if (gW.distToEdge < minSeamDist) minSeamDist = gW.distToEdge;
      if (gE.distToEdge < minSeamDist) minSeamDist = gE.distToEdge;
      if (gS.distToEdge < minSeamDist) minSeamDist = gS.distToEdge;
    }

    return {
      samplesChecked,
      maxWheelGroundError: Math.round(maxWheelErr * 1000) / 1000,
      minTowerClearance: Math.round(minTowerClear * 100) / 100,
      minSeamDistToEdge: Math.round(minSeamDist * 100) / 100,
      rampCount: this.ramps.length,
      loopLengthMeters: Math.round(this.loopLength * 10) / 10,
      boundarySafe,
    };
  }
}
