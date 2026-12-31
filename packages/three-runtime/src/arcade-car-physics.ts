import { ContactBus, type Vec3Tuple } from "./contact-bus.js";
import { FIXED_DT, safeVehicleTimeStep, validateGeometryCount, type TerrainSample, type TerrainSampler } from "./physics.js";

export interface RoadControlPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly bank?: number;
}

export interface RoadSample {
  /** Longitudinal distance along track centerline (meters). */
  readonly s: number;
  /** Signed lateral offset from road centerline (+ = right, - = left). */
  readonly lateral: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly centerZ: number;
  readonly tangentX: number;
  readonly tangentZ: number;
  readonly rightX: number;
  readonly rightZ: number;
  readonly heading: number;
  readonly bank: number;
  readonly curvature: number;
  readonly roadHeight: number;
  readonly normal: Vec3Tuple;
  readonly onRoad: boolean;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function catmullRom(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

interface TrackFrame {
  readonly s: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly tx: number;
  readonly tz: number;
  readonly rx: number;
  readonly rz: number;
  readonly heading: number;
  readonly bank: number;
  readonly curvature: number;
}

const PROJECTION_TOLERANCE = 1e-8;
const PROJECTION_LEAF_SIZE = 12;

interface ProjectionNode {
  readonly minX: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxZ: number;
  readonly first: number;
  readonly end: number;
  readonly children?: readonly [ProjectionNode, ProjectionNode];
}

function buildProjectionTree(frames: readonly TrackFrame[], first: number, end: number): ProjectionNode {
  if (end - first > PROJECTION_LEAF_SIZE) {
    const mid = Math.floor((first + end) / 2);
    const left = buildProjectionTree(frames, first, mid);
    const right = buildProjectionTree(frames, mid, end);
    return {
      first, end, children: [left, right],
      minX: Math.min(left.minX, right.minX), minZ: Math.min(left.minZ, right.minZ),
      maxX: Math.max(left.maxX, right.maxX), maxZ: Math.max(left.maxZ, right.maxZ),
    };
  }
  let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
  for (let i = first; i < end; i++) {
    const a = frames[i]!;
    const b = frames[(i + 1) % frames.length]!;
    // Bound the actual rounded interpolation at t=0 and t=1. It is monotone
    // between them, but cancellation can put a + (b - a) outside [a, b].
    const x = a.x + (b.x - a.x);
    const z = a.z + (b.z - a.z);
    minX = Math.min(minX, a.x, b.x, x);
    maxX = Math.max(maxX, a.x, b.x, x);
    minZ = Math.min(minZ, a.z, b.z, z);
    maxZ = Math.max(maxZ, a.z, b.z, z);
  }
  return { first, end, minX, minZ, maxX, maxZ };
}

function boxDistanceSq(node: ProjectionNode, x: number, z: number): number {
  const dx = x - clamp(x, node.minX, node.maxX);
  const dz = z - clamp(z, node.minZ, node.maxZ);
  return dx * dx + dz * dz;
}

/**
 * Deterministic 3D Catmull-Rom closed or sprint highway spline with elevation hills,
 * banked drift sweepers, fast spatial lookup, and TerrainSampler compatibility.
 */
export class SplineRoadTrack implements TerrainSampler {
  readonly roadHalfWidth: number;
  readonly closed: boolean;
  readonly totalLength: number;
  private readonly frames: readonly TrackFrame[];
  private projectionTree?: ProjectionNode;

  constructor(opts: {
    readonly points: readonly RoadControlPoint[];
    readonly roadHalfWidth?: number;
    readonly closed?: boolean;
    readonly samplesPerSegment?: number;
  }) {
    if (opts.points.length < 4) {
      throw new Error("SplineRoadTrack requires at least 4 control points");
    }
    this.roadHalfWidth = opts.roadHalfWidth ?? 11.5;
    if (!Number.isFinite(this.roadHalfWidth) || this.roadHalfWidth <= 0 ||
        !opts.points.every(p => [p.x, p.y, p.z, p.bank ?? 0].every(Number.isFinite))) {
      throw new RangeError("SplineRoadTrack requires a positive width and finite control points");
    }
    this.closed = opts.closed ?? true;
    const pts = opts.points;
    const n = pts.length;
    const steps = Math.max(8, validateGeometryCount(opts.samplesPerSegment ?? 24, "samplesPerSegment", 1, 4096));
    const raw: Array<{ x: number; y: number; z: number; bank: number }> = [];

    const segCount = this.closed ? n : n - 1;
    const getPt = (idx: number): RoadControlPoint => {
      if (this.closed) {
        return pts[((idx % n) + n) % n]!;
      }
      return pts[clamp(idx, 0, n - 1)]!;
    };

    for (let seg = 0; seg < segCount; seg++) {
      const p0 = getPt(seg - 1);
      const p1 = getPt(seg);
      const p2 = getPt(seg + 1);
      const p3 = getPt(seg + 2);
      const maxJ = seg === segCount - 1 && !this.closed ? steps : steps - 1;
      for (let j = 0; j <= maxJ; j++) {
        const t = j / steps;
        raw.push({
          x: catmullRom(p0.x, p1.x, p2.x, p3.x, t),
          y: catmullRom(p0.y, p1.y, p2.y, p3.y, t),
          z: catmullRom(p0.z, p1.z, p2.z, p3.z, t),
          bank: catmullRom(p0.bank ?? 0, p1.bank ?? 0, p2.bank ?? 0, p3.bank ?? 0, t),
        });
      }
    }

    const frames: TrackFrame[] = [];
    let accumS = 0;
    for (let i = 0; i < raw.length; i++) {
      const cur = raw[i]!;
      const prev = raw[this.closed ? (i - 1 + raw.length) % raw.length : Math.max(0, i - 1)]!;
      const next = raw[this.closed ? (i + 1) % raw.length : Math.min(raw.length - 1, i + 1)]!;
      if (i > 0) {
        accumS += Math.hypot(cur.x - prev.x, cur.y - prev.y, cur.z - prev.z);
      }
      const dx = next.x - prev.x;
      const dz = next.z - prev.z;
      const len = Math.max(1e-5, Math.hypot(dx, dz));
      const tx = dx / len;
      const tz = dz / len;
      // Three.js forward is (-sin(h), -cos(h)) -> heading = atan2(-tx, -tz), right = (-tz, tx)
      const heading = Math.atan2(-tx, -tz);
      const rx = -tz;
      const rz = tx;

      const prevPrev = raw[this.closed ? (i - 2 + raw.length) % raw.length : Math.max(0, i - 2)]!;
      const nextNext = raw[this.closed ? (i + 2) % raw.length : Math.min(raw.length - 1, i + 2)]!;
      const hPrev = Math.atan2(-(cur.x - prevPrev.x), -(cur.z - prevPrev.z));
      const hNext = Math.atan2(-(nextNext.x - cur.x), -(nextNext.z - cur.z));
      let dh = hNext - hPrev;
      while (dh > Math.PI) dh -= Math.PI * 2;
      while (dh < -Math.PI) dh += Math.PI * 2;
      const stepDist = Math.max(0.5, Math.hypot(next.x - prev.x, next.z - prev.z));

      frames.push({
        s: accumS,
        x: cur.x,
        y: cur.y,
        z: cur.z,
        tx,
        tz,
        rx,
        rz,
        heading,
        bank: cur.bank,
        curvature: clamp(dh / stepDist, -0.08, 0.08),
      });
    }

    if (this.closed && raw.length > 1) {
      const first = raw[0]!;
      const last = raw[raw.length - 1]!;
      accumS += Math.hypot(first.x - last.x, first.y - last.y, first.z - last.z);
    }

    if (!Number.isFinite(accumS) || accumS <= 0) throw new RangeError("SplineRoadTrack requires nonzero track length");
    this.totalLength = accumS;
    this.frames = frames;
  }

  getFrames(): readonly TrackFrame[] {
    return this.frames;
  }

  private normalizeS(s: number): number {
    if (s >= 0 && s < this.totalLength) return s;
    if (!this.closed) return clamp(s, 0, this.totalLength);
    const remainder = s % this.totalLength;
    return remainder < 0 ? remainder + this.totalLength : remainder;
  }

  private segmentAtS(s: number): number {
    const last = this.frames.length - 1;
    if (this.closed && s >= this.frames[last]!.s) return last;
    let lo = 0;
    let hi = last;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (this.frames[mid]!.s <= s) lo = mid;
      else hi = mid;
    }
    return lo;
  }

  sampleAtS(rawS: number, lateral = 0): RoadSample {
    const wrappedS = this.normalizeS(Number.isFinite(rawS) ? rawS : 0);
    const idx = this.segmentAtS(wrappedS);
    const f0 = this.frames[idx]!;
    const f1 = this.frames[(idx + 1) % this.frames.length]!;
    const span = (f1.s === 0 && idx > 0 ? this.totalLength : f1.s) - f0.s;
    const alpha = span > 0 ? clamp((wrappedS - f0.s) / span, 0, 1) : 0;

    const cx = f0.x + (f1.x - f0.x) * alpha;
    const cy = f0.y + (f1.y - f0.y) * alpha;
    const cz = f0.z + (f1.z - f0.z) * alpha;
    const tx = f0.tx + (f1.tx - f0.tx) * alpha;
    const tz = f0.tz + (f1.tz - f0.tz) * alpha;
    const tLen = Math.max(1e-5, Math.hypot(tx, tz));
    const ntx = tx / tLen;
    const ntz = tz / tLen;
    const rx = -ntz;
    const rz = ntx;
    const bank = f0.bank + (f1.bank - f0.bank) * alpha;
    const curvature = f0.curvature + (f1.curvature - f0.curvature) * alpha;
    const roadHeight = cy + Math.sin(bank) * lateral;
    const nx = -rx * Math.sin(bank);
    const ny = Math.cos(bank);
    const nz = -rz * Math.sin(bank);

    return {
      s: wrappedS,
      lateral,
      centerX: cx,
      centerY: cy,
      centerZ: cz,
      tangentX: ntx,
      tangentZ: ntz,
      rightX: rx,
      rightZ: rz,
      heading: Math.atan2(-ntx, -ntz),
      bank,
      curvature,
      roadHeight,
      normal: [nx, ny, nz],
      onRoad: Math.abs(lateral) <= this.roadHalfWidth,
    };
  }

  private projectXZ(x: number, z: number, segmentCount: number): number | undefined {
    const root = this.projectionTree ??= buildProjectionTree(this.frames, 0, segmentCount);
    let seed = root;
    while (seed.children) {
      const [left, right] = seed.children;
      seed = boxDistanceSq(left, x, z) <= boxDistanceSq(right, x, z) ? left : right;
    }

    let upper = Infinity, bestDistance = Infinity, bestS = 0;
    const visit = (node: ProjectionNode): boolean => {
      const lower = boxDistanceSq(node, x, z);
      if (lower > bestDistance || lower - PROJECTION_TOLERANCE > upper) return true;
      if (node.children) return visit(node.children[0]) && visit(node.children[1]);
      for (let i = node.first; i < node.end; i++) {
        const a = this.frames[i]!;
        const b = this.frames[(i + 1) % this.frames.length]!;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const lengthSq = dx * dx + dz * dz;
        if (lengthSq < 1e-12) continue;
        const t = clamp(((x - a.x) * dx + (z - a.z) * dz) / lengthSq, 0, 1);
        const px = x - (a.x + dx * t);
        const pz = z - (a.z + dz * t);
        const distance = px * px + pz * pz;
        if (distance > upper) {
          // Tolerance ties are not transitive. Until the first winner at or
          // below upper, a near miss could depend on a pruned predecessor.
          if (bestDistance === Infinity && distance - PROJECTION_TOLERANCE <= upper) return false;
        } else if (distance < bestDistance - PROJECTION_TOLERANCE) {
          bestDistance = distance;
          const endS = i + 1 === this.frames.length ? this.totalLength : b.s;
          bestS = a.s + (endS - a.s) * t;
        }
      }
      return true;
    };

    // The seed supplies only a bound. Resolve all ties in segment order.
    visit(seed);
    if (!Number.isFinite(bestDistance)) return undefined;
    upper = bestDistance;
    bestDistance = Infinity;
    return visit(root) ? bestS : undefined;
  }

  projectPoint(x: number, z: number, hintS?: number, y?: number): RoadSample {
    const segmentCount = this.frames.length - (this.closed ? 0 : 1);
    const hint = hintS !== undefined && Number.isFinite(hintS) ? this.normalizeS(hintS) : undefined;
    const height = y !== undefined && Number.isFinite(y) ? y : hint === undefined ? undefined : this.sampleAtS(hint).centerY;
    let bestS = hint ?? 0;
    let bestDistance = Infinity;
    let bestArcGap = Infinity;
    const search = (first: number, count: number) => {
      for (let offset = 0; offset < count; offset++) {
        const index = (first + offset) % segmentCount;
        const a = this.frames[index]!;
        const b = this.frames[(index + 1) % this.frames.length]!;
        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const lengthSq = dx * dx + dz * dz;
        if (lengthSq < 1e-12) continue;
        const t = clamp(((x - a.x) * dx + (z - a.z) * dz) / lengthSq, 0, 1);
        const px = x - (a.x + dx * t);
        const pz = z - (a.z + dz * t);
        const endS = index + 1 === this.frames.length ? this.totalLength : b.s;
        const s = a.s + (endS - a.s) * t;
        const arcGap = hint === undefined ? 0 : Math.abs(s - hint);
        const gap = this.closed ? Math.min(arcGap, this.totalLength - arcGap) : arcGap;
        const lateral = (-dz * px + dx * pz) / Math.sqrt(lengthSq);
        const bank = a.bank + (b.bank - a.bank) * t;
        const deckY = a.y + (b.y - a.y) * t + Math.sin(bank) * lateral;
        const distance = px * px + pz * pz + (height === undefined ? 0 : (height - deckY) ** 2);
        if (distance < bestDistance - PROJECTION_TOLERANCE ||
            (Math.abs(distance - bestDistance) <= PROJECTION_TOLERANCE && gap < bestArcGap)) {
          bestS = s;
          bestDistance = distance;
          bestArcGap = gap;
        }
      }
    };
    const window = Math.max(30, this.roadHalfWidth * 2 + 6.5);
    if (hint !== undefined && (!this.closed || window * 2 < this.totalLength)) {
      const first = this.segmentAtS(this.normalizeS(hint - window));
      const last = this.segmentAtS(this.normalizeS(hint + window));
      const count = last >= first ? last - first + 1 : segmentCount - first + last + 1;
      search(first, count);
    }
    if (bestDistance > window * window) {
      const projected = hint === undefined && height === undefined && segmentCount > PROJECTION_LEAF_SIZE * 2
        ? this.projectXZ(x, z, segmentCount) : undefined;
      if (projected === undefined) search(0, segmentCount);
      else bestS = projected;
    }

    const road = this.sampleAtS(bestS);
    const lateral = (x - road.centerX) * road.rightX + (z - road.centerZ) * road.rightZ;
    return this.sampleAtS(bestS, lateral);
  }

  heightAt(x: number, z: number): number {
    return this.projectPoint(x, z).roadHeight;
  }

  sample(x: number, z: number): TerrainSample {
    const r = this.projectPoint(x, z);
    return {
      height: r.roadHeight,
      normal: r.normal,
      surface: "asphalt",
    };
  }
}

export interface ArcadeCarTuning {
  readonly topSpeed: number;
  readonly driftGrip: number;
  readonly nitroThrust: number;
  readonly accelRate: number;
}

export const DEFAULT_ARCADE_CAR_TUNING: ArcadeCarTuning = {
  topSpeed: 1.0,
  driftGrip: 1.0,
  nitroThrust: 1.0,
  accelRate: 1.0,
};

export interface ArcadeCarInput {
  readonly steer: number;
  readonly throttle: number;
  readonly brake: number;
  readonly drift: boolean;
  readonly nitro: boolean;
}

/** Continuous world-space accelerations (m/s²), independent of the car's heading. */
export interface ArcadeCarExternalForces {
  readonly fx?: number;
  readonly fz?: number;
  readonly radial?: {
    readonly x: number;
    readonly z: number;
    readonly radius: number;
    /** Inward acceleration falls linearly to zero at the radius. */
    readonly acceleration: number;
    /** Launch once per entry into the unshielded inner radius. */
    readonly lift?: { readonly radius: number; readonly seconds: number };
  };
}

export interface ArcadeCarWorldImpulse {
  /** Total additive world-space velocity change (m/s), independent of steering and nitro. */
  readonly dvx: number;
  readonly dvz: number;
  /** Distribute the kick evenly over this interval. Zero or omitted delivers it on the next step. */
  readonly durationSeconds?: number;
  /** Suppress radial pull and new radial launches only. Overlapping windows keep the later expiry. */
  readonly suctionImmunitySeconds?: number;
  /** Start a ballistic hop if grounded. Steering and nitro remain available in the air. */
  readonly airborneSeconds?: number;
}

export interface ArcadeCarForwardBoost {
  /** Minimum forward speed gain in m/s on the next step, independent of the nitro meter. */
  readonly deltaSpeed: number;
  /** Suppress wind, suction and new radial lifts for 0–2 s. Default 0. */
  readonly immunitySeconds?: number;
  /** Delay the normal speed cap for 0–2 s while drag and braking still apply. Default 0.4. */
  readonly headroomSeconds?: number;
}

export interface ArcadeCarSideSlam {
  /** Direction to push in the recipient's frame, -1 left or +1 right. */
  readonly side: -1 | 1;
  /** Positive lateral speed gain in m/s. */
  readonly deltaSpeed: number;
  /** Reduce lateral tire grip for up to one second. Default 0.3. */
  readonly looseSeconds?: number;
  /** Multiply exposed wind and radial acceleration while loose. Default 1. */
  readonly hazardMultiplier?: number;
}

export interface ArcadeCarState {
  tick: number;
  time: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  heading: number;
  visualSlipAngle: number;
  pitch: number;
  roll: number;
  speed: number;
  speedKmh: number;
  carveAngle: number;
  /** True while the tires are in contact with the road. */
  grounded: boolean;
  drifting: boolean;
  driftChargeRate: number;
  driftPoints: number;
  nitro: number;
  boosting: boolean;
  wheelSpin: number;
  steerAngle: number;
  trackS: number;
  lateralOffset: number;
  lapProgress: number;
  lap: number;
  distance: number;
  surface: "asphalt";
  normal: Vec3Tuple;
  wallHitCooldown: number;
  cumulativeYawDelta: number;
}

// Snap roundoff at an exact step boundary without losing the last fractional step.
function remainingSeconds(seconds: number, dt: number): number {
  return seconds - dt < 1e-10 ? 0 : seconds - dt;
}

/** Per-car transients. Only allocated on an explicit boost or slam. */
class ArcadeCarCombat {
  forward = 0;
  lateral = 0;
  windImmunity = 0;
  headroom = 0;
  loose = 0;
  private hazardMultiplier = 1;

  boost({ deltaSpeed, immunitySeconds = 0, headroomSeconds = 0.4 }: ArcadeCarForwardBoost): void {
    if (![deltaSpeed, immunitySeconds, headroomSeconds].every(Number.isFinite) || deltaSpeed <= 0 ||
        immunitySeconds < 0 || immunitySeconds > 2 || headroomSeconds < 0 || headroomSeconds > 2) {
      throw new RangeError("Expected positive boost speed and windows within 0–2 seconds");
    }
    this.forward = Math.max(this.forward, deltaSpeed);
    this.windImmunity = Math.max(this.windImmunity, immunitySeconds);
    this.headroom = Math.max(this.headroom, headroomSeconds);
  }

  slam({ side, deltaSpeed, looseSeconds = 0.3, hazardMultiplier = 1 }: ArcadeCarSideSlam): void {
    if ((side !== -1 && side !== 1) || ![deltaSpeed, looseSeconds, hazardMultiplier].every(Number.isFinite) ||
        deltaSpeed <= 0 || looseSeconds <= 0 || looseSeconds > 1 || hazardMultiplier < 1) {
      throw new RangeError("Expected a side, positive slam speed, up to 1 second loose and multiplier >= 1");
    }
    this.lateral += side * deltaSpeed;
    this.loose = looseSeconds;
    this.hazardMultiplier = hazardMultiplier;
  }

  /** Only the exposed part of the loose interval amplifies acceleration, never lift duration. */
  exposure(dt: number, shield: number): number {
    return remainingSeconds(dt, shield) + remainingSeconds(Math.min(dt, this.loose), shield) * (this.hazardMultiplier - 1);
  }

  apply(s: ArcadeCarState, forwardX: number, forwardZ: number, before: number, dt: number): void {
    if (this.forward) {
      // Cancel reverse motion or a cap loss along the steered axis only. Keep all sideways momentum.
      const after = s.vx * forwardX + s.vz * forwardZ;
      const kick = this.forward + Math.max(0, Math.max(0, before) - after);
      s.vx += forwardX * kick;
      s.vz += forwardZ * kick;
      this.forward = 0;
    }
    if (this.lateral) {
      s.vx -= forwardZ * this.lateral;
      s.vz += forwardX * this.lateral;
      this.lateral = 0;
    }
    this.windImmunity = remainingSeconds(this.windImmunity, dt);
    this.headroom = remainingSeconds(this.headroom, dt);
    this.loose = remainingSeconds(this.loose, dt);
  }
}

/** Allocated only for cars that opt into external motion. */
class ExternalMotion {
  forces: ArcadeCarExternalForces | undefined;
  combat: ArcadeCarCombat | undefined;
  private inLiftZone = false;
  readonly impulses: Array<{ dvx: number; dvz: number; duration: number; remaining: number }> = [];
  immunity = 0;
  airRemaining = 0;
  private airDuration = 0;
  altitude = 0;
  dvx = 0;
  dvz = 0;

  launch(seconds: number): void {
    if (seconds > 0 && this.airRemaining === 0) this.airDuration = this.airRemaining = seconds;
  }

  /** Accumulate velocity deltas and return the part of this step without tire contact. */
  sample(s: ArcadeCarState, dt: number): number {
    let flightDt = dt;
    const windDt = this.combat?.exposure(dt, this.combat.windImmunity) ?? dt;
    this.dvx = (this.forces?.fx ?? 0) * windDt;
    this.dvz = (this.forces?.fz ?? 0) * windDt;
    const radial = this.forces?.radial;
    const exposed = remainingSeconds(dt, this.immunity);
    const pullDt = this.combat?.exposure(dt, this.immunity) ?? exposed;
    this.immunity = remainingSeconds(this.immunity, dt);
    let inside = false;
    if (radial && exposed > 0) {
      const dx = radial.x - s.x;
      const dz = radial.z - s.z;
      const distance = Math.hypot(dx, dz);
      if (distance > 0 && distance < radial.radius) {
        const pull = radial.acceleration * (1 - distance / radial.radius) * pullDt;
        this.dvx += dx / distance * pull;
        this.dvz += dz / distance * pull;
      }
      if (radial.lift && distance < radial.lift.radius) {
        inside = true;
        if (!this.inLiftZone && this.airRemaining === 0) {
          this.launch(radial.lift.seconds);
          flightDt = exposed;
        }
      }
    }
    this.inLiftZone = inside;

    for (let i = this.impulses.length - 1; i >= 0; i--) {
      const kick = this.impulses[i]!;
      const next = remainingSeconds(kick.remaining, dt);
      const fraction = kick.duration === 0 ? 1 : (kick.remaining - next) / kick.duration;
      this.dvx += kick.dvx * fraction;
      this.dvz += kick.dvz * fraction;
      kick.remaining = next;
      if (next === 0) this.impulses.splice(i, 1);
    }
    return Math.min(flightDt, this.airRemaining);
  }

  updateFlight(s: ArcadeCarState, dt: number, bus: ContactBus): void {
    const wasGrounded = s.grounded;
    this.airRemaining = remainingSeconds(this.airRemaining, dt);
    const elapsed = this.airDuration - this.airRemaining;
    // A gravity arc relative to the sampled deck also lands cleanly on banks and hills.
    this.altitude = 0.5 * 9.81 * elapsed * this.airRemaining;
    s.grounded = this.airRemaining === 0;
    s.y += this.altitude;
    s.vy = s.grounded ? 0 : 0.5 * 9.81 * (this.airRemaining - elapsed);
    if (wasGrounded !== s.grounded) {
      bus.emit({
        kind: s.grounded ? "land" : "air_takeoff",
        tick: s.tick, position: [s.x, s.y, s.z], normal: s.normal,
        velocity: [s.vx, s.vy, s.vz], speed: s.speed, surface: s.surface,
        intensity: clamp(this.airDuration, 0.25, 1.5),
      });
    }
  }
}

/**
 * Need-for-Speed-style arcade street drift & nitro vehicle physics controller.
 * Features controlled rear-slip drift initiation (building nitro continuously from slip × speed),
 * explosive cobalt-nitro surge, banked guardrail reflection without sticky stalls,
 * wheel rotation/steering telemetry, and ContactBus emission for dual tire skids & sparks.
 */
export class ArcadeCarController {
  readonly state: ArcadeCarState;
  private tuning: ArcadeCarTuning;
  private track: SplineRoadTrack;
  private readonly bus: ContactBus;
  private prevNitro = false;
  private nitroLocked = false;
  private spawnS: number;
  private spawnLateral: number;
  private unwrappedTrackS: number;
  private motion: ExternalMotion | undefined;

  constructor(opts: {
    track: SplineRoadTrack;
    bus: ContactBus;
    tuning?: Partial<ArcadeCarTuning>;
    spawnS?: number;
    spawnLateral?: number;
  }) {
    this.track = opts.track;
    this.bus = opts.bus;
    this.tuning = { ...DEFAULT_ARCADE_CAR_TUNING, ...opts.tuning };
    this.spawnS = opts.spawnS ?? 0;
    this.spawnLateral = opts.spawnLateral ?? 0;
    const r0 = this.track.sampleAtS(this.spawnS, this.spawnLateral);
    this.unwrappedTrackS = r0.s;
    this.state = {
      tick: 0,
      time: 0,
      x: r0.centerX + r0.rightX * this.spawnLateral,
      y: r0.roadHeight,
      z: r0.centerZ + r0.rightZ * this.spawnLateral,
      vx: 0,
      vy: 0,
      vz: 0,
      heading: r0.heading,
      visualSlipAngle: 0,
      pitch: 0,
      roll: r0.bank,
      speed: 0,
      speedKmh: 0,
      carveAngle: 0,
      grounded: true,
      drifting: false,
      driftChargeRate: 0,
      driftPoints: 0,
      nitro: 1,
      boosting: false,
      wheelSpin: 0,
      steerAngle: 0,
      trackS: r0.s,
      lateralOffset: this.spawnLateral,
      lapProgress: r0.s / this.track.totalLength,
      lap: 1,
      distance: 0,
      surface: "asphalt",
      normal: r0.normal,
      wallHitCooldown: 0,
      cumulativeYawDelta: 0,
    };
  }

  setTrack(track: SplineRoadTrack): void {
    if (this.track === track) return;
    this.track = track;
    const s = this.state;
    const road = track.projectPoint(s.x, s.z, undefined, s.y - (this.motion?.altitude ?? 0));
    if (!track.closed) s.lap = 1;
    s.trackS = road.s;
    s.lapProgress = road.s / track.totalLength;
    this.unwrappedTrackS = road.s + (s.lap - 1) * track.totalLength;
  }

  setTuning(patch: Partial<ArcadeCarTuning>): ArcadeCarTuning {
    this.tuning = {
      ...this.tuning,
      ...(patch.topSpeed !== undefined ? { topSpeed: clamp(patch.topSpeed, 0.55, 1.8) } : {}),
      ...(patch.driftGrip !== undefined ? { driftGrip: clamp(patch.driftGrip, 0.45, 2.0) } : {}),
      ...(patch.nitroThrust !== undefined ? { nitroThrust: clamp(patch.nitroThrust, 0.5, 2.2) } : {}),
      ...(patch.accelRate !== undefined ? { accelRate: clamp(patch.accelRate, 0.5, 2.0) } : {}),
    };
    return { ...this.tuning };
  }

  getTuning(): ArcadeCarTuning {
    return { ...this.tuning };
  }

  /** Replace the field (e.g. each step for a moving center). Omit to clear it without cancelling kicks. */
  setExternalForces(forces?: ArcadeCarExternalForces): void {
    const { fx = 0, fz = 0, radial } = forces ?? {};
    if (!Number.isFinite(fx) || !Number.isFinite(fz)) throw new RangeError("Expected finite world accelerations");
    if (fx === 0 && fz === 0 && !radial) {
      if (this.motion) this.motion.forces = undefined;
      return;
    }
    let field: ArcadeCarExternalForces = { fx, fz };
    if (radial) {
      const { x, z, radius, acceleration, lift } = radial;
      if (![x, z, radius, acceleration].every(Number.isFinite) || radius <= 0 || acceleration < 0) {
        throw new RangeError("Expected a finite center, positive radius and non-negative radial acceleration");
      }
      if (lift && (!Number.isFinite(lift.radius) || lift.radius <= 0 || lift.radius > radius ||
          !Number.isFinite(lift.seconds) || lift.seconds <= 0)) {
        throw new RangeError("Expected a positive lift duration and an inner radius within the field");
      }
      field = { fx, fz, radial: lift ? { ...radial, lift: { ...lift } } : { ...radial } };
    }
    (this.motion ??= new ExternalMotion()).forces = field;
  }

  /** Queue an additive kick. It can overlap other kicks, continuous forces and normal driving. */
  applyWorldImpulse(impulse: ArcadeCarWorldImpulse): void {
    const { dvx, dvz, durationSeconds: duration = 0, suctionImmunitySeconds = 0, airborneSeconds = 0 } = impulse;
    if (![dvx, dvz, duration, suctionImmunitySeconds, airborneSeconds].every(Number.isFinite) ||
        duration < 0 || suctionImmunitySeconds < 0 || airborneSeconds < 0) {
      throw new RangeError("Expected a finite world impulse and non-negative durations");
    }
    const motion = this.motion ??= new ExternalMotion();
    motion.impulses.push({ dvx, dvz, duration, remaining: duration });
    motion.immunity = Math.max(motion.immunity, suctionImmunitySeconds);
    motion.launch(airborneSeconds);
  }

  get suctionImmunitySecondsRemaining(): number {
    return this.motion?.immunity ?? 0;
  }

  get airborneSecondsRemaining(): number {
    return this.motion?.airRemaining ?? 0;
  }

  /** Queue once per activation. The strongest boost this tick fires along the steered heading before collisions. */
  applyForwardBoost(options: ArcadeCarForwardBoost): void {
    const combat = this.motion?.combat ?? new ArcadeCarCombat();
    combat.boost(options);
    const motion = this.motion ??= new ExternalMotion();
    motion.combat = combat;
    motion.immunity = Math.max(motion.immunity, combat.windImmunity);
  }

  /** Call on the struck car at contact onset. Kicks add, the latest hit replaces the loose window. */
  applySideSlam(options: ArcadeCarSideSlam): void {
    const combat = this.motion?.combat ?? new ArcadeCarCombat();
    combat.slam(options);
    (this.motion ??= new ExternalMotion()).combat = combat;
  }

  get windImmunitySecondsRemaining(): number {
    return this.motion?.combat?.windImmunity ?? 0;
  }

  get looseSecondsRemaining(): number {
    return this.motion?.combat?.loose ?? 0;
  }

  reset(opts?: { spawnS?: number; spawnLateral?: number }): void {
    if (opts?.spawnS !== undefined) this.spawnS = opts.spawnS;
    if (opts?.spawnLateral !== undefined) this.spawnLateral = opts.spawnLateral;
    this.prevNitro = false;
    this.nitroLocked = false;
    this.motion = undefined;
    const r0 = this.track.sampleAtS(this.spawnS, this.spawnLateral);
    this.unwrappedTrackS = r0.s;
    Object.assign(this.state, {
      tick: 0,
      time: 0,
      x: r0.centerX + r0.rightX * this.spawnLateral,
      y: r0.roadHeight,
      z: r0.centerZ + r0.rightZ * this.spawnLateral,
      vx: 0,
      vy: 0,
      vz: 0,
      heading: r0.heading,
      visualSlipAngle: 0,
      pitch: 0,
      roll: r0.bank,
      speed: 0,
      speedKmh: 0,
      carveAngle: 0,
      grounded: true,
      drifting: false,
      driftChargeRate: 0,
      driftPoints: 0,
      nitro: 1,
      boosting: false,
      wheelSpin: 0,
      steerAngle: 0,
      trackS: r0.s,
      lateralOffset: this.spawnLateral,
      lapProgress: r0.s / this.track.totalLength,
      lap: 1,
      distance: 0,
      surface: "asphalt" as const,
      normal: r0.normal,
      wallHitCooldown: 0,
      cumulativeYawDelta: 0,
    });
  }

  step(input: ArcadeCarInput, dt = FIXED_DT): ArcadeCarState {
    dt = safeVehicleTimeStep(dt);
    const s = this.state;
    const t = this.tuning;
    s.tick += 1;
    s.time += dt;
    if (s.wallHitCooldown > 0) s.wallHitCooldown = Math.max(0, s.wallHitCooldown - dt);

    const motion = this.motion;
    const combat = motion?.combat;
    const airDt = motion?.sample(s, dt) ?? 0;
    const tireDt = airDt > 0 ? remainingSeconds(dt, airDt) : dt;

    const steer = clamp(input.steer, -1, 1);
    const throttle = clamp(input.throttle, 0, 1);
    const brake = clamp(input.brake, 0, 1);

    // Hysteresis nitro management
    if (s.nitro <= 0.02) this.nitroLocked = true;
    else if (s.nitro >= 0.2 || !input.nitro) this.nitroLocked = false;

    const canNitro = input.nitro && !this.nitroLocked && s.nitro > 0.02;
    s.boosting = canNitro || !!combat?.forward;

    // Arcade drift initiates cleanly at speed when holding drift + steering, or strong cornering
    const speedFactor = clamp(s.speed / 28, 0, 1.3);
    const driftRequested = input.drift && s.speed > 10 && Math.abs(steer) > 0.1;
    s.drifting = airDt === 0 && (driftRequested ||
      (Math.abs(s.visualSlipAngle) > 0.22 && s.speed > 12 && Math.abs(steer) > 0.15));

    const baseSteerRate = (1.58 + (s.drifting ? 0.56 : 0)) * (0.65 + 0.35 * t.driftGrip);
    const speedSteerScale = clamp(0.42 + s.speed / 16, 0.35, 1.15);
    const yawDelta = -steer * baseSteerRate * speedSteerScale * dt;
    s.heading += yawDelta;
    s.cumulativeYawDelta += Math.abs(yawDelta);

    // Visual drift slip angle swings the tail out dramatically like NFS
    const targetSlip = s.drifting ? steer * clamp(0.46 / Math.max(0.6, t.driftGrip * 0.85), 0.26, 0.62) : steer * 0.09;
    s.visualSlipAngle += (targetSlip - s.visualSlipAngle) * clamp(dt * (s.drifting ? 6.5 : 8.5), 0, 1);
    s.steerAngle += (-steer * 0.48 - s.steerAngle) * clamp(dt * 14, 0, 1);
    s.carveAngle += ((steer + s.visualSlipAngle * 0.9) - s.carveAngle) * clamp(dt * 9, 0, 1);

    const fwdX = -Math.sin(s.heading);
    const fwdZ = -Math.cos(s.heading);
    const rightX = Math.cos(s.heading);
    const rightZ = -Math.sin(s.heading);

    const baseMaxSpeed = 48 * t.topSpeed;
    const nitroMaxSpeed = 66 * t.topSpeed * (0.85 + 0.15 * t.nitroThrust);
    const speedLimit = canNitro ? nitroMaxSpeed : baseMaxSpeed;
    const before = combat ? s.vx * fwdX + s.vz * fwdZ : 0;
    const activeMaxSpeed = combat?.headroom ? Math.max(speedLimit, before) : speedLimit;

    let accel = (22 * throttle + 6.5) * t.accelRate * t.topSpeed;
    if (airDt > 0) accel *= tireDt / dt;
    if (canNitro) {
      accel += 28 * t.nitroThrust;
      s.nitro = clamp(s.nitro - dt * 0.32, 0, 1);
      if (!this.prevNitro) {
        this.bus.emit({
          kind: "boost_ignite",
          tick: s.tick,
          position: [s.x, s.y + 0.45, s.z],
          normal: s.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: "asphalt",
          intensity: clamp(t.nitroThrust * 0.95, 0.4, 1.6),
        });
      } else if (s.tick % 3 === 0) {
        this.bus.emit({
          kind: "boost_tick",
          tick: s.tick,
          position: [s.x, s.y + 0.45, s.z],
          normal: s.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: "asphalt",
          intensity: clamp(t.nitroThrust * 0.78, 0.3, 1.4),
        });
      }
    }

    s.vx += fwdX * accel * dt;
    s.vz += fwdZ * accel * dt;

    // Decompose into forward & lateral tire grip (lower lateral grip while drifting = juicy power slide!)
    const vLat = s.vx * rightX + s.vz * rightZ;
    if (tireDt > 0) {
      const vFwd = s.vx * fwdX + s.vz * fwdZ;
      const latDampRate = (s.drifting ? 2.15 : 7.8) * t.driftGrip;
      const looseDt = combat?.loose ? remainingSeconds(Math.min(dt, combat.loose), airDt) : 0;
      const nextLat = vLat * Math.exp(-latDampRate * (tireDt - 0.65 * looseDt));
      const dragRate = 0.24 + brake * 3.4 + (s.drifting ? 0.22 : 0);
      const nextFwd = clamp(vFwd * Math.exp(-dragRate * tireDt), -10, activeMaxSpeed);

      s.vx = fwdX * nextFwd + rightX * nextLat;
      s.vz = fwdZ * nextFwd + rightZ * nextLat;
    }
    // Apply in world axes after tire damping/speed limits, before collision resolution.
    if (motion) {
      s.vx += motion.dvx;
      s.vz += motion.dvz;
      if (combat) {
        combat.apply(s, fwdX, fwdZ, before, dt);
        if (!combat.windImmunity && !combat.headroom && !combat.loose) motion.combat = undefined;
      }
    }

    // Drift earns Nitro & drift points!
    if (s.drifting && s.speed > 12) {
      const slipStrength = clamp(Math.abs(s.visualSlipAngle) * 2.0 + Math.abs(vLat) / 18, 0.25, 1.5);
      s.driftChargeRate = slipStrength;
      if (!canNitro) {
        s.nitro = clamp(s.nitro + dt * 0.22 * slipStrength, 0, 1);
      }
      s.driftPoints += Math.round(slipStrength * s.speed * dt * 2.6);
      if (s.tick % 2 === 0) {
        this.bus.emit({
          kind: "ground_carve",
          tick: s.tick,
          position: [s.x, s.y + 0.08, s.z],
          normal: s.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: "asphalt",
          intensity: clamp(0.45 + slipStrength * 0.65, 0.3, 1.5),
        });
      }
    } else {
      s.driftChargeRate = 0;
      if (!canNitro) {
        s.nitro = clamp(s.nitro + dt * 0.045, 0, 1);
      }
      if (airDt === 0 && s.speed > 16 && Math.abs(steer) > 0.35 && s.tick % 4 === 0) {
        this.bus.emit({
          kind: "ground_carve",
          tick: s.tick,
          position: [s.x, s.y + 0.06, s.z],
          normal: s.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: "asphalt",
          intensity: clamp(0.25 + Math.abs(steer) * 0.35, 0.2, 0.7),
        });
      }
    }

    const prevX = s.x;
    const prevZ = s.z;
    const prevS = s.trackS;
    s.x += s.vx * dt;
    s.z += s.vz * dt;
    const projectedX = s.x;
    const projectedZ = s.z;

    // Project onto spline road & smoothly guide along guardrails on contact
    let road = this.track.projectPoint(s.x, s.z, prevS, motion ? s.y - motion.altitude : s.y);
    const maxLat = Math.max(0, this.track.roadHalfWidth - 1.35);
    if (Math.abs(road.lateral) > maxLat) {
      const sign = Math.sign(road.lateral);
      const clampedLat = sign * maxLat;
      road = this.track.sampleAtS(road.s, clampedLat);
      s.x = road.centerX + road.rightX * clampedLat;
      s.z = road.centerZ + road.rightZ * clampedLat;
      // Reflect outward velocity gently along road tangent so wall-scraping never traps the player
      const vAlong = Math.max(8, s.vx * road.tangentX + s.vz * road.tangentZ) * 0.88;
      s.vx = road.tangentX * vAlong - road.rightX * sign * 3.5;
      s.vz = road.tangentZ * vAlong - road.rightZ * sign * 3.5;
      let headingDiff = road.heading - s.heading;
      while (headingDiff > Math.PI) headingDiff -= Math.PI * 2;
      while (headingDiff < -Math.PI) headingDiff += Math.PI * 2;
      s.heading += headingDiff * 0.22;
      if (s.wallHitCooldown <= 0) {
        s.wallHitCooldown = 0.65;
        this.bus.emit({
          kind: "hazard_hit",
          tick: s.tick,
          position: [s.x, road.roadHeight + 0.55, s.z],
          normal: road.normal,
          velocity: [s.vx, s.vy, s.vz],
          speed: s.speed,
          surface: "asphalt",
          intensity: clamp(s.speed / 35, 0.35, 1.2),
        });
      }
    }

    if (!this.track.closed && (road.s === 0 || road.s === this.track.totalLength)) {
      const end = road.s === 0 ? -1 : 1;
      const roadX = road.centerX + road.rightX * road.lateral;
      const roadZ = road.centerZ + road.rightZ * road.lateral;
      const beyondEnd = ((projectedX - roadX) * road.tangentX + (projectedZ - roadZ) * road.tangentZ) * end;
      if (beyondEnd > 0) {
        s.x = roadX;
        s.z = roadZ;
        const speedOut = (s.vx * road.tangentX + s.vz * road.tangentZ) * end;
        if (speedOut > 0) {
          s.vx -= road.tangentX * speedOut * end;
          s.vz -= road.tangentZ * speedOut * end;
        }
      }
    }

    let deltaS = road.s - prevS;
    if (this.track.closed) {
      const length = this.track.totalLength;
      if (deltaS < -length * 0.5) deltaS += length;
      else if (deltaS > length * 0.5) deltaS -= length;
      this.unwrappedTrackS += deltaS;
      s.lap = Math.max(s.lap, 1 + Math.floor(this.unwrappedTrackS / length));
      s.lapProgress = clamp(this.unwrappedTrackS / length - (s.lap - 1), 0, 1);
    } else {
      s.lapProgress = road.s / this.track.totalLength;
    }

    s.trackS = road.s;
    s.lateralOffset = road.lateral;
    s.y = road.roadHeight;
    s.normal = road.normal;
    s.speed = Math.hypot(s.vx, s.vz);
    s.speedKmh = Math.round(s.speed * 4.8);
    s.distance += Math.hypot(s.x - prevX, s.z - prevZ);
    s.wheelSpin += (s.speed / 0.36) * dt;
    if (motion && airDt > 0) motion.updateFlight(s, airDt, this.bus);
    else s.grounded = true;
    if (motion && !motion.combat && !motion.forces && !motion.airRemaining && !motion.immunity && !motion.impulses.length) {
      this.motion = undefined;
    }

    const targetRoll = road.bank - s.carveAngle * 0.065;
    const targetPitch = (canNitro ? 0.045 : 0) - brake * 0.045;
    s.roll += (targetRoll - s.roll) * clamp(dt * 10, 0, 1);
    s.pitch += (targetPitch - s.pitch) * clamp(dt * 10, 0, 1);

    this.prevNitro = canNitro;
    return s;
  }
}
