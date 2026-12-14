/** World XZ coordinates in metres. Right is +X when travelling towards -Z. */
export interface RoadFrame {
  readonly x: number;
  readonly z: number;
  readonly tx: number;
  readonly tz: number;
}

export interface RoadFootprint {
  readonly id: string;
  readonly s: number;
  readonly offset: number;
  /** Full dimensions including projecting arms, foundations and animated reach. */
  readonly length: number;
  readonly width: number;
  /** Additional heading in radians relative to the road. */
  readonly yaw?: number;
  /** Extra clearance on every side. */
  readonly margin?: number;
  /** Additional longitudinal approach clearance on this side of the road. */
  readonly keepOut?: number;
}

export interface RoadPlacement extends RoadFootprint, RoadFrame {
  readonly halfLength: number;
  readonly halfWidth: number;
}

function positive(n: number) {
  if (!Number.isFinite(n) || n <= 0) throw new RangeError("Expected a positive finite distance");
  return n;
}

/** Separating axes of both rectangles, including distant s values on hairpins. */
export function overlapsRoadFootprints(a: RoadPlacement, b: RoadPlacement): boolean {
  const dx = b.x - a.x, dz = b.z - a.z;
  const radius = (p: RoadPlacement, x: number, z: number) =>
    Math.abs(x * p.tx + z * p.tz) * p.halfLength + Math.abs(x * p.tz - z * p.tx) * p.halfWidth;
  const separates = (x: number, z: number) =>
    Math.abs(dx * x + dz * z) > radius(a, x, z) + radius(b, x, z);
  return !separates(a.tx, a.tz) && !separates(-a.tz, a.tx) &&
    !separates(b.tx, b.tz) && !separates(-b.tz, b.tx);
}

export function createLayoutClearance(options: {
  readonly length: number;
  readonly sampleAtS: (s: number) => RoadFrame;
  readonly closed?: boolean;
  /** Includes shoulders and guardrails. Omit for a route without a reserved lane. */
  readonly roadHalfWidth?: number;
  readonly sampleSpacing?: number;
}) {
  const length = positive(options.length);
  const closed = options.closed ?? true;
  const normalize = (s: number) => closed ? ((s % length) + length) % length : s;
  const placements: RoadPlacement[] = [];
  const lane: RoadPlacement[] = [];
  const pose = (p: RoadFootprint): RoadPlacement => {
    const s = normalize(p.s);
    if (!Number.isFinite(s) || s < 0 || s > length) throw new RangeError("Invalid road distance");
    const { x, z, tx, tz } = options.sampleAtS(s);
    const norm = positive(Math.hypot(tx, tz));
    const { yaw = 0, margin = 0, keepOut = 0 } = p;
    if (![x, z, yaw, p.offset, margin, keepOut].every(Number.isFinite) ||
        margin < 0 || keepOut < 0) throw new RangeError("Invalid road placement");
    const c = Math.cos(yaw) / norm, r = Math.sin(yaw) / norm;
    return Object.freeze({ ...p, s, x: x - tz * p.offset / norm, z: z + tx * p.offset / norm,
      tx: tx * c - tz * r, tz: tz * c + tx * r,
      halfLength: positive(p.length) / 2 + margin, halfWidth: positive(p.width) / 2 + margin });
  };
  if (options.roadHalfWidth !== undefined) {
    const width = positive(options.roadHalfWidth) * 2;
    const n = Math.ceil(length / positive(options.sampleSpacing ?? 2));
    for (let i = 0; i < n; i++) {
      // Enclose the four corners of each sampled road strip, even on the outside of a turn.
      const s = length * (i + 0.5) / n;
      const mid = pose({ id: "road", s, offset: 0, width, length: length / n });
      let { halfWidth, halfLength } = mid;
      for (const endpoint of [i, i + 1]) {
        for (const side of [-1, 1]) {
          const edge = pose({ ...mid, s: length * endpoint / n, offset: side * width / 2 });
          const dx = edge.x - mid.x, dz = edge.z - mid.z;
          halfWidth = Math.max(halfWidth, Math.abs(dx * mid.tz - dz * mid.tx));
          halfLength = Math.max(halfLength, Math.abs(dx * mid.tx + dz * mid.tz));
        }
      }
      lane.push({ ...mid, halfWidth, halfLength });
    }
  }
  const interval = (p: RoadPlacement) => {
    const c = Math.abs(Math.cos(p.yaw ?? 0)), r = Math.abs(Math.sin(p.yaw ?? 0));
    return { along: c * p.halfLength + r * p.halfWidth + (p.keepOut ?? 0),
      across: c * p.halfWidth + r * p.halfLength };
  };
  const blocking = (p: RoadPlacement) => {
    const a = interval(p);
    if (!closed && (p.s < a.along || p.s + a.along > length)) return "end";
    if (lane.some(strip => overlapsRoadFootprints(p, strip))) return "road";
    return placements.find(other => {
      const d = Math.abs(other.s - p.s);
      const b = interval(other);
      return ((closed ? Math.min(d, length - d) : d) <= a.along + b.along &&
        Math.abs(p.offset - other.offset) <= a.across + b.across) || overlapsRoadFootprints(p, other);
    })?.id;
  };
  const reserve = (footprint: RoadFootprint) => {
    const p = pose(footprint);
    const conflict = blocking(p);
    if (conflict !== undefined) throw new Error(`${p.id} conflicts with ${conflict}`);
    placements.push(p);
    return p;
  };
  function placeWithClearance(footprint: RoadFootprint, shifts: readonly number[] = [0, 1, -1, 2, -2, 4, -4, 6, -6]) {
    for (const shift of shifts) {
      const s = footprint.s + shift;
      if (!closed && (s < 0 || s > length)) continue;
      const p = pose({ ...footprint, s });
      if (blocking(p) !== undefined) continue;
      placements.push(p);
      return p;
    }
    return null;
  }
  return { reserve, placeWithClearance, get placements() { return placements.slice(); },
    get roadStrips() { return lane.map(strip => ({ ...strip })); } };
}
