import * as THREE from "three";
import type { CheckpointDef, SurfaceKind, TerrainSample } from "../types.ts";

export interface SplinePoint {
  readonly s: number;
  readonly x: number;
  readonly z: number;
  readonly y: number;
  readonly tx: number;
  readonly tz: number;
  readonly rx: number;
  readonly rz: number;
  readonly yaw: number;
  readonly halfWidth: number;
}

export interface RockStepDef {
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly halfX: number;
  readonly halfZ: number;
  readonly height: number;
  readonly bevel: number;
}

export interface CorduroyLogDef {
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly length: number;
  readonly radius: number;
  readonly yOffset: number;
}

export interface SeesawBridgeState {
  readonly pivotX: number;
  readonly pivotY: number;
  readonly pivotZ: number;
  readonly yaw: number; // direction from approach (-localZ) to exit (+localZ)
  readonly halfLen: number;
  readonly halfWidth: number;
  readonly deckThickness: number;
  angle: number; // radians: positive lifts approach (-localZ), lowers exit (+localZ)
  angVel: number;
  torqueAccum: number;
}

export interface MegaJumpRampDef {
  readonly x: number;
  readonly z: number;
  readonly yaw: number; // launch direction (+localZ)
  readonly length: number;
  readonly halfWidth: number;
  readonly baseHeight: number;
  readonly lipHeight: number;
}

export interface ServicePadDef {
  readonly x: number;
  readonly z: number;
  readonly yaw: number;
  readonly halfWidth: number;
  readonly halfLength: number;
  readonly baseY: number;
}

export interface RiverFordDef {
  readonly centerX: number;
  readonly centerZ: number;
  readonly radiusX: number;
  readonly radiusZ: number;
  readonly waterY: number;
}

const WORLD_LIMIT = 185;
export const WATER_LEVEL = 0.85;

// Fast deterministic 2D value noise for smooth canyon formations & micro-undulations
const NOISE_SIZE = 256;
const NOISE_GRID = new Float32Array(NOISE_SIZE * NOISE_SIZE);
{
  let s = 1337908;
  for (let i = 0; i < NOISE_GRID.length; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    NOISE_GRID[i] = (s / 4294967296) * 2 - 1;
  }
}

export function noise2D(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  let fx = x - ix;
  let fz = z - iz;
  fx = fx * fx * (3 - 2 * fx);
  fz = fz * fz * (3 - 2 * fz);
  const x0 = ix & 255;
  const x1 = (ix + 1) & 255;
  const z0 = (iz & 255) << 8;
  const z1 = ((iz + 1) & 255) << 8;
  const a = NOISE_GRID[z0 + x0]!;
  const b = NOISE_GRID[z0 + x1]!;
  const c = NOISE_GRID[z1 + x0]!;
  const d = NOISE_GRID[z1 + x1]!;
  return a + (b - a) * fx + (c - a + (a - b - c + d) * fx) * fz;
}

export function fbm2D(x: number, z: number, octaves = 4): number {
  let sum = 0;
  let amp = 0.5;
  let freq = 1;
  for (let i = 0; i < octaves; i++) {
    sum += amp * noise2D(x * freq, z * freq);
    freq *= 2.03;
    amp *= 0.5;
  }
  return sum;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Simple closed 100% non-self-intersecting Canyon-to-Alpine Expedition Proving Circuit (~940m).
 * Each control point defines [x, z, elevation, trailHalfWidth].
 */
const CIRCUIT_WAYPOINTS: ReadonlyArray<readonly [number, number, number, number]> = [
  [-116, -78, 5.2, 10.5], // 0: Start Overlook (facing +Z)
  [-116, -24, 5.6, 10.5], // 1: Rock-Step Boulder Staircase
  [-112, 36, 7.2, 10.2],  // 2: CP1 Rock-Step Exit
  [-78, 102, 10.0, 10.5], // 3: Alpine Pine Crest
  [-12, 122, 9.2, 10.5],  // 4: Corduroy Log Ravine
  [54, 114, 8.2, 10.5],   // 5: CP2 Pine Ridge Exit
  [108, 72, 6.8, 10.2],   // 6: East Gorge Approach
  [118, 10, 6.4, 9.5],    // 7: Dynamic Tilting Seesaw Plank Bridge
  [114, -52, 4.4, 10.5],  // 8: CP3 Gorge Exit
  [88, -108, 2.1, 11.5],  // 9: Canyon Wash Descent
  [40, -124, 0.25, 13.0], // 10: Shallow Turquoise River Ford
  [12, -88, 2.8, 10.8],   // 11: CP4 River Exit Climb
  [30, -34, 4.6, 11.0],   // 12: CP5 & Diegetic Service Arch
  [26, 26, 6.2, 10.5],    // 13: Inner Canyon Mesa Bend
  [-20, 44, 6.8, 10.5],   // 14: CP6 Alpine Switchback
  [-54, 6, 5.8, 10.8],    // 15: Mega Jump Run-Up
  [-54, -46, 4.4, 11.8],  // 16: Red-Rock Mega Jump + Landing Bowl
  [-68, -106, 4.6, 10.8], // 17: CP7 Canyon Sweeper
  [-104, -118, 5.0, 10.5],// 18: Overlook Final Approach
];

export class ProvingGroundCircuit {
  readonly samples: SplinePoint[] = [];
  readonly totalLength: number;
  readonly checkpoints: CheckpointDef[] = [];
  readonly rockSteps: RockStepDef[] = [];
  readonly corduroyLogs: CorduroyLogDef[] = [];
  readonly seesaw: SeesawBridgeState;
  readonly megaJump: MegaJumpRampDef;
  readonly servicePad: ServicePadDef;
  readonly riverFord: RiverFordDef;
  readonly startPose: { x: number; z: number; yaw: number; y: number };

  // Spatial lookup grid for O(1) distance-to-trail queries during 65-pt tire sampling!
  private readonly gridRes = 180;
  private readonly gridExtent = 210;
  private readonly trailDistGrid: Float32Array;
  private readonly trailElevGrid: Float32Array;
  private readonly trailWidthGrid: Float32Array;
  private readonly trailSGrid: Float32Array;

  constructor() {
    const pts3 = CIRCUIT_WAYPOINTS.map(([x, z, y]) => new THREE.Vector3(x, y, z));
    const curve = new THREE.CatmullRomCurve3(pts3, true, "centripetal", 0.5);
    const widthPts = CIRCUIT_WAYPOINTS.map(([, , , w]) => w);

    const N = 420;
    const rawPts = curve.getSpacedPoints(N);
    let accumS = 0;
    for (let i = 0; i < N; i++) {
      const p = rawPts[i]!;
      const pNext = rawPts[(i + 1) % N]!;
      const pPrev = rawPts[(i - 1 + N) % N]!;
      if (i > 0) accumS += Math.hypot(p.x - pPrev.x, p.z - pPrev.z);
      const dx = pNext.x - pPrev.x;
      const dz = pNext.z - pPrev.z;
      const len = Math.hypot(dx, dz) || 1;
      const tx = dx / len;
      const tz = dz / len;
      const rx = -tz;
      const rz = tx;
      const yaw = Math.atan2(tx, tz);
      const u = (i / N) * widthPts.length;
      const wIdx = Math.floor(u) % widthPts.length;
      const wNext = (wIdx + 1) % widthPts.length;
      const wFrac = u - Math.floor(u);
      const halfWidth = widthPts[wIdx]! * (1 - wFrac) + widthPts[wNext]! * wFrac;
      this.samples.push({ s: accumS, x: p.x, z: p.z, y: p.y, tx, tz, rx, rz, yaw, halfWidth });
    }
    const last = rawPts[N - 1]!;
    const first = rawPts[0]!;
    this.totalLength = accumS + Math.hypot(first.x - last.x, first.z - last.z);

    // Precompute fast spatial grid for trail proximity + base elevation
    const cells = this.gridRes * this.gridRes;
    this.trailDistGrid = new Float32Array(cells);
    this.trailElevGrid = new Float32Array(cells);
    this.trailWidthGrid = new Float32Array(cells);
    this.trailSGrid = new Float32Array(cells);

    const step = (this.gridExtent * 2) / (this.gridRes - 1);
    for (let gz = 0; gz < this.gridRes; gz++) {
      const wz = -this.gridExtent + gz * step;
      for (let gx = 0; gx < this.gridRes; gx++) {
        const wx = -this.gridExtent + gx * step;
        let bestDistSq = 1e12;
        let bestSample = this.samples[0]!;
        for (let k = 0; k < this.samples.length; k += 2) {
          const sp = this.samples[k]!;
          const d2 = (wx - sp.x) * (wx - sp.x) + (wz - sp.z) * (wz - sp.z);
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            bestSample = sp;
          }
        }
        // Refine around bestSample
        const idx0 = this.samples.indexOf(bestSample);
        for (let off = -2; off <= 2; off++) {
          const sp = this.samples[(idx0 + off + this.samples.length) % this.samples.length]!;
          const d2 = (wx - sp.x) * (wx - sp.x) + (wz - sp.z) * (wz - sp.z);
          if (d2 < bestDistSq) {
            bestDistSq = d2;
            bestSample = sp;
          }
        }
        const cell = gz * this.gridRes + gx;
        this.trailDistGrid[cell] = Math.sqrt(bestDistSq);
        this.trailElevGrid[cell] = bestSample.y;
        this.trailWidthGrid[cell] = bestSample.halfWidth;
        this.trailSGrid[cell] = bestSample.s;
      }
    }

    // --- Define 5 Signature Physical Articulated Obstacles + Service Arch ---

    // 1. Rock-Step Boulder Staircase along West straight (-116, z=-58..-6)
    const rockSpecs: Array<[number, number, number, number, number, number, number]> = [
      [-2.8, -56, 0.14, 2.3, 1.9, 0.56, 1.15],
      [2.6, -50, -0.18, 2.4, 2.0, 0.68, 1.15],
      [-2.7, -43, 0.22, 2.5, 2.1, 0.82, 1.2],
      [2.8, -36, -0.11, 2.4, 2.2, 0.88, 1.25],
      [-2.5, -29, 0.16, 2.6, 2.1, 0.78, 1.2],
      [2.4, -22, -0.24, 2.5, 2.0, 0.92, 1.25],
      [-2.9, -15, 0.12, 2.4, 2.1, 0.72, 1.15],
      [2.6, -8, -0.16, 2.3, 1.9, 0.62, 1.15],
      [0.2, -32, 0.08, 1.8, 1.6, 0.48, 1.0],
    ];
    for (const [ox, z, yaw, hx, hz, h, bevel] of rockSpecs) {
      const sp = this.findNearestSample(-116, z);
      this.rockSteps.push({
        x: sp.x + sp.rx * ox,
        z: sp.z + sp.rz * ox,
        yaw: sp.yaw + yaw,
        halfX: hx,
        halfZ: hz,
        height: h,
        bevel,
      });
    }

    // 2. Corduroy Log Ravine along North ridge (-32..+18, z ≈ +122)
    const logCount = 14;
    for (let i = 0; i < logCount; i++) {
      const lx = -34 + i * 3.85;
      const sp = this.findNearestSample(lx, 122);
      const skew = ((i % 3) - 1) * 0.11;
      const rad = 0.26 + (i % 4) * 0.032;
      this.corduroyLogs.push({
        x: sp.x,
        z: sp.z,
        yaw: sp.yaw + skew,
        length: 13.2,
        radius: rad,
        yOffset: 0.06 + ((i * 7) % 3) * 0.055,
      });
    }

    // 3. Dynamic Tilting Seesaw Plank Bridge on East canyon gorge (+118, z=+10)
    const seesawSp = this.findNearestSample(118, 10);
    this.seesaw = {
      pivotX: seesawSp.x,
      pivotY: seesawSp.y + 0.18,
      pivotZ: seesawSp.z,
      yaw: seesawSp.yaw,
      halfLen: 12.2,
      halfWidth: 4.5,
      deckThickness: 0.34,
      angle: 0.08, // slightly tilted down toward approach so it looks inviting!
      angVel: 0,
      torqueAccum: 0,
    };

    // 4. Shallow Turquoise Canyon River Ford in South wash (+40, -124)
    this.riverFord = {
      centerX: 46,
      centerZ: -120,
      radiusX: 34,
      radiusZ: 22,
      waterY: WATER_LEVEL,
    };

    // 5. Diegetic Steel-Truss Service Arch (+30, -34)
    const svcSp = this.findNearestSample(30, -34);
    this.servicePad = {
      x: svcSp.x,
      z: svcSp.z,
      yaw: svcSp.yaw,
      halfWidth: 6.4,
      halfLength: 8.6,
      baseY: svcSp.y,
    };

    // 6. Red-Rock Mega Jump Canyon Ramp (-54, -20 launching south toward -54, -56)
    const jumpSp = this.findNearestSample(-54, -18);
    this.megaJump = {
      x: jumpSp.x,
      z: jumpSp.z,
      yaw: jumpSp.yaw,
      length: 19.5,
      halfWidth: 5.4,
      baseHeight: jumpSp.y - 0.1,
      lipHeight: jumpSp.y + 4.05,
    };

    // 8 Rally Checkpoints distributed cleanly around the circuit
    const cpTargets: Array<[number, number, string]> = [
      [-113, 30, "rocksteps"],   // CP 1: After Rock-Step Staircase
      [48, 114, "corduroy"],     // CP 2: After Corduroy Log Ravine
      [115, -34, "seesaw"],      // CP 3: After Seesaw Plank Bridge
      [10, -90, "riverford"],    // CP 4: After Turquoise River Ford
      [30, -24, "service"],      // CP 5: Through Service Arch
      [-18, 44, "switchback"],   // CP 6: Alpine Switchback Crest
      [-64, -96, "megajump"],    // CP 7: After Mega Jump Bowl
      [-116, -78, "overlook"],   // CP 8: Start / Finish Overlook Gantry
    ];
    cpTargets.forEach(([cx, cz, sectorKey], idx) => {
      const sp = this.findNearestSample(cx, cz);
      this.checkpoints.push({
        index: idx,
        x: sp.x,
        z: sp.z,
        yaw: sp.yaw,
        halfWidth: sp.halfWidth + 2.5,
        sectorKey,
      });
    });

    const startSp = this.findNearestSample(-116, -78);
    const startH = this.sampleTerrain(startSp.x, startSp.z).height;
    this.startPose = { x: startSp.x, z: startSp.z, yaw: startSp.yaw, y: startH };
  }

  findNearestSample(x: number, z: number): SplinePoint {
    let bestD2 = 1e12;
    let best = this.samples[0]!;
    for (let i = 0; i < this.samples.length; i++) {
      const sp = this.samples[i]!;
      const d2 = (x - sp.x) * (x - sp.x) + (z - sp.z) * (z - sp.z);
      if (d2 < bestD2) {
        bestD2 = d2;
        best = sp;
      }
    }
    return best;
  }

  getSampleAtArcLength(s: number): SplinePoint {
    const wrapped = ((s % this.totalLength) + this.totalLength) % this.totalLength;
    const approxIdx = Math.floor((wrapped / this.totalLength) * this.samples.length) % this.samples.length;
    return this.samples[approxIdx]!;
  }

  private sampleGridBilinear(x: number, z: number): { dist: number; elev: number; halfWidth: number } {
    const gx = clamp(((x + this.gridExtent) / (this.gridExtent * 2)) * (this.gridRes - 1), 0, this.gridRes - 1.001);
    const gz = clamp(((z + this.gridExtent) / (this.gridExtent * 2)) * (this.gridRes - 1), 0, this.gridRes - 1.001);
    const ix = Math.floor(gx);
    const iz = Math.floor(gz);
    const fx = gx - ix;
    const fz = gz - iz;
    const i00 = iz * this.gridRes + ix;
    const i10 = i00 + 1;
    const i01 = i00 + this.gridRes;
    const i11 = i01 + 1;

    const bilerp = (arr: Float32Array): number => {
      const a = arr[i00]! + (arr[i10]! - arr[i00]!) * fx;
      const b = arr[i01]! + (arr[i11]! - arr[i01]!) * fx;
      return a + (b - a) * fz;
    };

    return {
      dist: bilerp(this.trailDistGrid),
      elev: bilerp(this.trailElevGrid),
      halfWidth: bilerp(this.trailWidthGrid),
    };
  }

  /**
   * Samples the sculpted ground terrain ONLY (excluding dynamic seesaw bridge, logs, rock slabs, jump deck),
   * used for building the continuous 240x240 canyon terrain mesh.
   */
  sampleBaseGroundHeight(x: number, z: number): { height: number; trailMask: number; riverMask: number } {
    const g = this.sampleGridBilinear(x, z);
    const trailT = smoothstep(g.halfWidth * 0.85, g.halfWidth + 13.5, g.dist);

    // Sculpted layered canyon mesa & alpine ridge backdrop outside the trail
    const broad = fbm2D(x * 0.011 + 4.1, z * 0.011 - 2.3, 4);
    const detail = fbm2D(x * 0.038 - 1.7, z * 0.038 + 3.4, 3);

    // Terraced sandstone mesa stepping for natural desert canyon silhouette
    const rawHill = Math.max(0, broad * 15.5 + 7.2);
    const terraced = rawHill + Math.sin(rawHill * 0.85) * 0.65;

    // Perimeter amphitheater canyon cliffs + tall alpine granite ridges in north/northwest
    const radial = Math.hypot(x * 0.96, z * 0.96);
    const rimRise = smoothstep(142, 206, radial) * (24 + Math.max(0, fbm2D(x * 0.02, z * 0.02, 3)) * 22);
    const alpineBoost = smoothstep(25, 165, z) * smoothstep(118, 195, radial) * 14;

    // Dramatic central red-rock mesa tower between East Seesaw and Inner Service Arch bay (+76, +12)
    const dCentralMesa = Math.hypot((x - 75) / 26, (z - 8) / 36);
    const centralMesa = (1 - smoothstep(0.45, 1.15, dCentralMesa)) * (14.5 + Math.sin(dCentralMesa * 5) * 0.8);

    // Sculpted sandstone fin ridge between West straight (-116) and Mega Jump (-54)
    const dWestFin = Math.hypot((x + 86) / 15, (z + 24) / 48);
    const westFin = (1 - smoothstep(0.4, 1.15, dWestFin)) * 9.8;

    // Micro-undulation along trail so suspension is ALWAYS alive even on straights!
    const trailRipples =
      Math.sin(x * 0.28 + z * 0.19) * 0.14 +
      noise2D(x * 0.16, z * 0.16) * 0.24 +
      noise2D(x * 0.42, z * 0.42) * 0.07;

    let h = g.elev + trailRipples * (1 - trailT * 0.5) + trailT * (terraced + detail * 2.4) + rimRise + alpineBoost + centralMesa + westFin;

    // Carve rocky ravine underneath the Dynamic Tilting Seesaw Plank Bridge (+118, +10)
    {
      const dx = x - this.seesaw.pivotX;
      const dz = z - this.seesaw.pivotZ;
      const sYaw = Math.sin(this.seesaw.yaw);
      const cYaw = Math.cos(this.seesaw.yaw);
      const along = dx * sYaw + dz * cYaw;
      const across = dx * cYaw - dz * sYaw;
      const gorgeAlong = 1 - smoothstep(8.2, 13.4, Math.abs(along));
      const gorgeAcross = 1 - smoothstep(5.5, 18.0, Math.abs(across));
      h -= gorgeAlong * gorgeAcross * 4.55;
    }

    // Carve slight rocky chasm dip right after the Red-Rock Mega Jump lip!
    {
      const dx = x - this.megaJump.x;
      const dz = z - this.megaJump.z;
      const sYaw = Math.sin(this.megaJump.yaw);
      const cYaw = Math.cos(this.megaJump.yaw);
      const along = dx * sYaw + dz * cYaw;
      const across = dx * cYaw - dz * sYaw;
      // Dip sits from along = +10.5 to +26m past center of ramp
      const dipAlong = smoothstep(8.5, 13.5, along) * (1 - smoothstep(22.0, 29.5, along));
      const dipAcross = 1 - smoothstep(7.0, 14.5, Math.abs(across));
      h -= dipAlong * dipAcross * 2.2;
    }

    // Carve shallow Turquoise Canyon River Ford channel across south wash
    const rdx = (x - this.riverFord.centerX) / this.riverFord.radiusX;
    const rdz = (z - this.riverFord.centerZ) / this.riverFord.radiusZ;
    const riverDist = Math.hypot(rdx, rdz);
    const riverMask = 1 - smoothstep(0.42, 1.05, riverDist);
    if (riverMask > 0.001) {
      const cobble = noise2D(x * 0.55, z * 0.55) * 0.1 + noise2D(x * 1.1, z * 1.1) * 0.04;
      const bedH = 0.18 + cobble;
      h = h * (1 - riverMask) + bedH * riverMask;
    }

    // Flatten service pad ground gently so concrete bay sits flush
    {
      const dx = x - this.servicePad.x;
      const dz = z - this.servicePad.z;
      const sYaw = Math.sin(this.servicePad.yaw);
      const cYaw = Math.cos(this.servicePad.yaw);
      const along = Math.abs(dx * sYaw + dz * cYaw);
      const across = Math.abs(dx * cYaw - dz * sYaw);
      const padMask = (1 - smoothstep(this.servicePad.halfLength, this.servicePad.halfLength + 4, along)) *
        (1 - smoothstep(this.servicePad.halfWidth, this.servicePad.halfWidth + 4, across));
      if (padMask > 0.001) {
        h = h * (1 - padMask) + this.servicePad.baseY * padMask;
      }
    }

    // Flatten Dakar Start Overlook Bivouac Camp terrace at (-133, -84) flush with start trail level (y=5.12m)
    // so every canopy stanchion, supply crate, and fuel drum rests solidly on level canyon dirt!
    {
      const bDistX = Math.abs(x - -133);
      const bDistZ = Math.abs(z - -84);
      const campPadMask = (1 - smoothstep(7.2, 13.5, bDistX)) * (1 - smoothstep(6.2, 12.0, bDistZ));
      if (campPadMask > 0.001) {
        h = h * (1 - campPadMask) + 5.12 * campPadMask;
      }
    }

    return { height: h, trailMask: 1 - trailT, riverMask };
  }

  /**
   * Full physics height + surface sampler evaluated at every cylindrical tire contact point!
   */
  sampleTerrain(x: number, z: number): TerrainSample {
    const base = this.sampleBaseGroundHeight(x, z);
    let h = base.height;
    let surface: SurfaceKind = base.trailMask > 0.45 ? "dirt" : "rock";
    let waterDepth = 0;

    // 1. Check River Ford water depth
    if (base.riverMask > 0.18 && h < this.riverFord.waterY) {
      waterDepth = this.riverFord.waterY - h;
      surface = "water";
    }

    // 2. Check Rock-Step Boulder Staircase (bounding box cull first for speed!)
    if (x < -94 && x > -138 && z > -68 && z < 8) {
      for (let i = 0; i < this.rockSteps.length; i++) {
        const r = this.rockSteps[i]!;
        const dx = x - r.x;
        const dz = z - r.z;
        if (dx * dx + dz * dz > (r.halfX + r.bevel + 1) ** 2 + (r.halfZ + r.bevel + 1) ** 2) continue;
        const c = Math.cos(-r.yaw);
        const s = Math.sin(-r.yaw);
        const lx = Math.abs(dx * c - dz * s);
        const lz = Math.abs(dx * s + dz * c);
        const tx = 1 - smoothstep(r.halfX - 0.35, r.halfX + r.bevel, lx);
        const tz = 1 - smoothstep(r.halfZ - 0.35, r.halfZ + r.bevel, lz);
        const m = tx * tz;
        if (m > 0.01) {
          const rockH = base.height + r.height * m + noise2D(x * 0.9, z * 0.9) * 0.06 * m;
          if (rockH > h) {
            h = rockH;
            surface = "rock";
          }
        }
      }
    }

    // 3. Check Corduroy Log Ravine (bounding box cull)
    if (x > -46 && x < 34 && z > 106 && z < 138) {
      for (let i = 0; i < this.corduroyLogs.length; i++) {
        const log = this.corduroyLogs[i]!;
        const dx = x - log.x;
        const dz = z - log.z;
        const sYaw = Math.sin(log.yaw);
        const cYaw = Math.cos(log.yaw);
        // Log runs perpendicular to trail tangent (along right vector)
        const along = dx * sYaw + dz * cYaw; // perpendicular to log axis
        const across = dx * cYaw - dz * sYaw; // along log length
        if (Math.abs(across) <= log.length * 0.5 && Math.abs(along) < log.radius * 1.15) {
          const t = clamp(Math.abs(along) / (log.radius * 1.15), 0, 1);
          const arch = Math.sqrt(Math.max(0, 1 - t * t));
          const logH = base.height + log.yOffset + log.radius * arch;
          if (logH > h) {
            h = logH;
            surface = "timber";
          }
        }
      }
    }

    // 4. Check Dynamic Tilting Seesaw Plank Bridge (bounding box cull)
    if (x > 98 && x < 138 && z > -14 && z < 34) {
      const sw = this.seesaw;
      const dx = x - sw.pivotX;
      const dz = z - sw.pivotZ;
      const sYaw = Math.sin(sw.yaw);
      const cYaw = Math.cos(sw.yaw);
      const along = dx * sYaw + dz * cYaw;
      const across = dx * cYaw - dz * sYaw;
      if (Math.abs(across) <= sw.halfWidth + 0.15 && Math.abs(along) <= sw.halfLen + 0.8) {
        // Taper ramp lip cleanly at both ends so tires climb smoothly even when tilted
        const endBlend = 1 - smoothstep(sw.halfLen - 0.4, sw.halfLen + 0.8, Math.abs(along));
        const deckY = sw.pivotY - along * Math.sin(sw.angle) + sw.deckThickness * 0.5;
        const finalDeckY = base.height * (1 - endBlend) + deckY * endBlend;
        if (finalDeckY > h) {
          h = finalDeckY;
          surface = "timber";
        }
      }
    }

    // 5. Check Red-Rock Mega Jump Canyon Ramp (bounding box cull)
    if (x > -72 && x < -36 && z > -42 && z < 6) {
      const mj = this.megaJump;
      const dx = x - mj.x;
      const dz = z - mj.z;
      const sYaw = Math.sin(mj.yaw);
      const cYaw = Math.cos(mj.yaw);
      const along = dx * sYaw + dz * cYaw; // -halfLen .. +halfLen (launch lip at +halfLen)
      const across = dx * cYaw - dz * sYaw;
      const halfL = mj.length * 0.5;
      if (Math.abs(across) <= mj.halfWidth + 1.2 && along >= -halfL - 1.5 && along <= halfL + 0.35) {
        const u = clamp((along + halfL) / mj.length, 0, 1);
        // Smooth concave kicker curve for crisp airborne launch!
        const profile = u * u * (0.42 + 0.58 * u);
        const sideBlend = 1 - smoothstep(mj.halfWidth - 0.4, mj.halfWidth + 1.2, Math.abs(across));
        const rampY = mj.baseHeight + (mj.lipHeight - mj.baseHeight) * profile;
        const blendedY = base.height * (1 - sideBlend) + rampY * sideBlend;
        if (blendedY > h) {
          h = blendedY;
          surface = Math.abs(across) < mj.halfWidth - 0.6 ? "timber" : "rock";
        }
      }
    }

    // 6. Check Diegetic Service Pad surface tag
    if (x > 16 && x < 46 && z > -50 && z < -18) {
      const sp = this.servicePad;
      const dx = x - sp.x;
      const dz = z - sp.z;
      const sYaw = Math.sin(sp.yaw);
      const cYaw = Math.cos(sp.yaw);
      const along = Math.abs(dx * sYaw + dz * cYaw);
      const across = Math.abs(dx * cYaw - dz * sYaw);
      if (along <= sp.halfLength && across <= sp.halfWidth) {
        const padH = sp.baseY + 0.08;
        if (padH >= h - 0.15) {
          h = Math.max(h, padH);
          surface = "service";
        }
      }
    }

    // Alpine gravel tag on elevated northern ridges
    if (surface === "dirt" && h > 8.6) {
      surface = "gravel";
    }

    return { height: h, surface, waterDepth };
  }

  /**
   * Checks if world coordinates are on the seesaw deck and returns signed lever arm (-halfLen..+halfLen)
   * so vehiclePhysics can apply authentic weight-induced tilting torque!
   */
  getSeesawLeverArm(x: number, z: number): number | null {
    const sw = this.seesaw;
    const dx = x - sw.pivotX;
    const dz = z - sw.pivotZ;
    const sYaw = Math.sin(sw.yaw);
    const cYaw = Math.cos(sw.yaw);
    const along = dx * sYaw + dz * cYaw;
    const across = dx * cYaw - dz * sYaw;
    if (Math.abs(across) <= sw.halfWidth + 0.4 && Math.abs(along) <= sw.halfLen) {
      return along;
    }
    return null;
  }

  stepDynamicObstacles(dt: number): void {
    const sw = this.seesaw;
    // Gravitational weight torque from rig axles + gentle restoring torsion spring + hydraulic pivot damping
    const restoring = -sw.angle * 2.4;
    const damping = -sw.angVel * 3.1;
    const alpha = (sw.torqueAccum * 0.0155 + restoring + damping);
    sw.angVel += alpha * dt;
    sw.angle += sw.angVel * dt;
    const maxTilt = 0.195;
    if (sw.angle > maxTilt) {
      sw.angle = maxTilt;
      if (sw.angVel > 0) sw.angVel *= -0.18;
    } else if (sw.angle < -maxTilt) {
      sw.angle = -maxTilt;
      if (sw.angVel < 0) sw.angVel *= -0.18;
    }
    sw.torqueAccum = 0;
  }

  isInsideServicePad(x: number, z: number): boolean {
    const sp = this.servicePad;
    const dx = x - sp.x;
    const dz = z - sp.z;
    const sYaw = Math.sin(sp.yaw);
    const cYaw = Math.cos(sp.yaw);
    return Math.abs(dx * sYaw + dz * cYaw) <= sp.halfLength && Math.abs(dx * cYaw - dz * sYaw) <= sp.halfWidth;
  }

  clampToWorldBounds(x: number, z: number): { x: number; z: number; clamped: boolean } {
    const r = Math.hypot(x, z);
    if (r <= WORLD_LIMIT) return { x, z, clamped: false };
    const s = WORLD_LIMIT / r;
    return { x: x * s, z: z * s, clamped: true };
  }

  getSectorKeyAt(x: number, z: number): string {
    // Check specific signature obstacle zones first for crisp live sector telemetry!
    if (x < -94 && z > -66 && z < 10) return "rocksteps";
    if (x > -46 && x < 34 && z > 102 && z < 142) return "corduroy";
    if (x > 96 && z > -18 && z < 38) return "seesaw";
    if (Math.hypot((x - this.riverFord.centerX) / 36, (z - this.riverFord.centerZ) / 24) < 1.0) return "riverford";
    if (this.isInsideServicePad(x, z)) return "service";
    if (x > -76 && x < -34 && z > -76 && z < 12) return "megajump";
    if (x > -46 && x < 46 && z > 18 && z < 74) return "switchback";
    return "overlook";
  }
}
