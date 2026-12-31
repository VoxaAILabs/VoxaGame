import type { GlbBounds } from "./glb.js";

export type CanonicalForwardAxis = "+Z" | "-Z" | "+X" | "-X";

type Point = readonly [number, number, number];

export interface AssetBoundsMeters {
  readonly min: Point;
  readonly max: Point;
  readonly size?: Point;
}

/**
 * Right-handed, Y-up, in meters. Keep the original forward axis for provenance.
 * Bounds describe the decoded asset as stored. If the yaw is baked into the
 * asset, record yawApplied: true and leave zero rotation for the consumer.
 */
export type AssetOrientationContract = {
  readonly rawForwardAxis: CanonicalForwardAxis;
  readonly boundsMeters: AssetBoundsMeters;
} & (
  | { readonly yawApplied: false; readonly yawToMinusZRadians: number }
  | { readonly yawApplied: true; readonly yawToMinusZRadians: 0 }
);

export function yawRadiansToMinusZ(rawForwardAxis: CanonicalForwardAxis): number {
  switch (rawForwardAxis) {
    case "-Z": return 0;
    case "+Z": return Math.PI;
    case "+X": return Math.PI / 2;
    case "-X": return -Math.PI / 2;
    default: throw new Error("Invalid rawForwardAxis");
  }
}

function finitePoint(point: Point): boolean {
  return Array.isArray(point) && point.length === 3 &&
    Number.isFinite(point[0]) && Number.isFinite(point[1]) && Number.isFinite(point[2]);
}

function dimensions(min: Point, max: Point): GlbBounds["size"] {
  const size: GlbBounds["size"] = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  if (!size.every(value => Number.isFinite(value) && value > 0)) {
    throw new Error("Asset bounds must have finite positive dimensions");
  }
  return size;
}

/** Rotate the supplied AABB about the world Y axis through the origin. */
export function rotateBoundsYaw(bounds: AssetBoundsMeters, yawRadians: number): GlbBounds {
  if (!Number.isFinite(yawRadians)) throw new Error("Expected finite yaw radians");
  if (!bounds || !finitePoint(bounds.min) || !finitePoint(bounds.max)) throw new Error("Invalid asset bounds");
  const { min, max, size } = bounds;
  const measured = dimensions(min, max);
  // The GLB inspector rounds each endpoint and size independently to four decimals.
  if (size !== undefined && (!finitePoint(size) ||
      size.some((n, i) => n <= 0 || Math.abs(n - measured[i]!) > 0.000100001))) {
    throw new Error("Asset bounds size disagrees with min/max");
  }

  // Avoid tiny residuals (including on off-origin boxes) at exact quarter turns.
  const cardinal = yawRadians % (Math.PI / 2) === 0;
  const c = cardinal ? Math.round(Math.cos(yawRadians)) : Math.cos(yawRadians);
  const s = cardinal ? Math.round(Math.sin(yawRadians)) : Math.sin(yawRadians);
  const lo: GlbBounds["min"] = [Infinity, min[1], Infinity];
  const hi: GlbBounds["max"] = [-Infinity, max[1], -Infinity];
  for (const x of [min[0], max[0]]) {
    for (const z of [min[2], max[2]]) {
      const rx = c * x + s * z;
      const rz = c * z - s * x;
      lo[0] = Math.min(lo[0], rx);
      hi[0] = Math.max(hi[0], rx);
      lo[2] = Math.min(lo[2], rz);
      hi[2] = Math.max(hi[2], rz);
    }
  }
  return { min: lo, max: hi, size: dimensions(lo, hi) };
}

/**
 * Validate serialized metadata and derive the aligned AABB. Consumers apply
 * only yawToMinusZRadians. Never re-derive a second yaw from the original axis.
 */
export function validateAssetOrientationContract(value: unknown): AssetOrientationContract & {
  readonly canonicalBoundsMeters: GlbBounds;
} {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid asset orientation");
  const contract = value as AssetOrientationContract;
  const { rawForwardAxis, boundsMeters, yawApplied, yawToMinusZRadians } = contract;
  const requiredYaw = yawRadiansToMinusZ(rawForwardAxis);
  if (typeof yawApplied !== "boolean") throw new Error("Missing or invalid yawApplied marker");
  if (!Number.isFinite(yawToMinusZRadians)) throw new Error("Expected finite yawToMinusZRadians");
  if (yawApplied && yawToMinusZRadians !== 0) throw new Error("Cannot apply a baked yaw twice");
  if (!yawApplied && yawToMinusZRadians !== requiredYaw) throw new Error("Yaw does not match rawForwardAxis");
  const canonicalBoundsMeters = rotateBoundsYaw(boundsMeters, yawToMinusZRadians);
  if (Math.abs(canonicalBoundsMeters.min[1]) > 0.002) throw new Error("Asset must be grounded within 2 mm of Y=0");
  return { ...contract, canonicalBoundsMeters };
}
