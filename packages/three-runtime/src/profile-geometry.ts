import * as THREE from "three";
import type { SculptLoftRingSpec } from "./procedural-sculpt.js";

export interface ProfileOptions {
  /** Exponent of each superellipse. 2 is elliptical, larger values give broader flats.
   * A list varies the cross section along the form. */
  readonly power?: number | readonly number[];
  readonly sides?: number;
  /** Refine the angular sampling until the midpoint sag in model units fits this tolerance. */
  readonly maxChordError?: number;
  /** Optional refinement budget. Explicit sides are never reduced. */
  readonly maxSides?: number;
  readonly phase?: number;
  readonly capStart?: boolean;
  readonly capEnd?: boolean;
}

/**
 * Indexed UV surface for standard materials, custom shaders or static batching.
 * Rings share the sculpt loft layout [y, rx, rz?, zOffset?, xOffset?] in local units.
 * Use strictly monotone stations with positive radii. Add stations for shoulders,
 * bevels and folds. End caps have separate planar normals and UVs.
 */
export function createProfileGeometry(rings: readonly SculptLoftRingSpec[], options: ProfileOptions = {}) {
  return buildProfile(rings, options).geometry;
}

export function buildProfile(rings: readonly SculptLoftRingSpec[], options: ProfileOptions) {
  const { power = 2, phase = 0, maxChordError, sides = 12, maxSides = Math.max(256, sides) } = options;
  if (rings.length < 2 || !Number.isSafeInteger(sides) || sides < 3 || !Number.isSafeInteger(maxSides) ||
      maxSides < sides || !Number.isFinite(phase) ||
      (maxChordError !== undefined && !(maxChordError > 0 && Number.isFinite(maxChordError))) ||
      (typeof power !== "number" && power.length !== rings.length)) throw new RangeError("Invalid profile sampling");
  const direction = Math.sign(rings[1]![0] - rings[0]![0]);
  const rows = rings.map(([y, rx, rz = rx, z = 0, x = 0], i) => {
    const p = typeof power === "number" ? power : power[i]!;
    if (!(rx > 0 && rz > 0 && p >= 1 && Number.isFinite(x + y + z + rx + rz + p)) ||
        (i && !((y - rings[i - 1]![0]) * direction > 0))) throw new RangeError("Invalid profile station");
    return { x, y, z, rx, rz, exponent: 2 / p };
  });
  function signedPower(value: number, e: number) {
    return Math.abs(value) < 1e-14 ? 0 : Math.sign(value) * Math.pow(Math.abs(value), e);
  }
  const point = (row: typeof rows[number], angle: number, out: THREE.Vector3) => out.set(
    row.x + row.rx * signedPower(Math.sin(angle), row.exponent), row.y,
    row.z + row.rz * signedPower(Math.cos(angle), row.exponent),
  );
  const a = new THREE.Vector3(), b = a.clone(), c = a.clone();
  const chord = new THREE.Line3(a, b), closest = a.clone();
  function refine(n: number, tolerance: number) {
    const step = 2 * Math.PI / n;
    for (const row of rows) for (let j = 0; j < n; j++) {
      point(row, phase + step * j, a);
      point(row, phase + step * (j + 1), b);
      point(row, phase + step * (j + 0.5), c);
      if (chord.closestPointToPoint(c, true, closest).distanceTo(c) > tolerance) return true;
    }
    return false;
  }
  let n = sides;
  while (maxChordError && n < maxSides && refine(n, maxChordError)) n = Math.min(2 * n, maxSides);
  const stride = n + 1, last = rows.length - 1;
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [], stations: number[] = [];
  const u = new Float64Array(stride), v = new Float64Array(rows.length);
  function vertex(i: number, p: THREE.Vector3) {
    positions.push(Math.fround(p.x), Math.fround(p.y), Math.fround(p.z));
    stations.push(i);
  }
  function tri(x: number, y: number, z: number, reverse: boolean) {
    indices.push(x, reverse ? z : y, reverse ? y : z);
  }
  for (const [i, row] of rows.entries()) {
    for (let j = 0; j <= n; j++) {
      const k = i * stride + j;
      point(row, phase + 2 * Math.PI * (j % n) / n, a);
      vertex(i, a);
      if (j) u[j] = u[j]! + a.distanceTo(b.fromArray(positions, 3 * (k - 1)));
      if (i && j) {
        v[i] = v[i]! + a.distanceTo(b.fromArray(positions, 3 * (k - stride)));
        tri(k - stride - 1, k - stride, k, direction < 0);
        tri(k - stride - 1, k, k - 1, direction < 0);
      }
    }
  }
  // Arc-length coordinates shared by all rows avoid twisting stripes across a taper.
  for (let j = 1; j <= n; j++) u[j] = u[j - 1]! + u[j]!;
  for (let i = 1; i <= last; i++) v[i] = v[i - 1]! + v[i]!;
  for (const distance of v) for (const arc of u) uvs.push(arc / u[n]!, distance / v[last]!);
  function cap(i: number, top: boolean) {
    const row = rows[i]!, center = stations.length;
    vertex(i, a.set(row.x, row.y, row.z));
    uvs.push(0.5, 0.5);
    for (let j = 0; j < n; j++) {
      vertex(i, a.fromArray(positions, (i * stride + j) * 3));
      uvs.push(0.5 + (a.x - row.x) / (2 * row.rx), 0.5 + (a.z - row.z) / (top ? -2 * row.rz : 2 * row.rz));
      tri(center, center + 1 + j, center + 1 + (j + 1) % n, !top);
    }
  }
  if (options.capStart !== false) cap(0, direction < 0);
  if (options.capEnd !== false) cap(last, direction > 0);
  // Average by corner angle, not by triangle count or area. Narrow bevel rows
  // and the duplicated UV seam then have the same influence on both sides.
  const normals = new Float64Array(positions.length);
  const face = a.clone(), edge = a.clone(), tangent = a.clone();
  function add(i: number, p: THREE.Vector3, q: THREE.Vector3, r: THREE.Vector3) {
    const angle = edge.subVectors(q, p).angleTo(tangent.subVectors(r, p));
    const k = i < stride * rows.length && i % stride === n ? i - n : i;
    normals[k * 3] = normals[k * 3]! + angle * face.x;
    normals[k * 3 + 1] = normals[k * 3 + 1]! + angle * face.y;
    normals[k * 3 + 2] = normals[k * 3 + 2]! + angle * face.z;
  }
  for (let k = 0; k < indices.length; k += 3) {
    const x = indices[k]!, y = indices[k + 1]!, z = indices[k + 2]!;
    a.fromArray(positions, 3 * x); b.fromArray(positions, 3 * y); c.fromArray(positions, 3 * z);
    face.crossVectors(edge.subVectors(b, a), tangent.subVectors(c, a));
    if (!face.lengthSq() || !Number.isFinite(face.lengthSq())) throw new RangeError("Collapsed profile at Float32 precision");
    face.normalize();
    add(x, a, b, c); add(y, b, c, a); add(z, c, a, b);
  }
  for (let i = 0; i < stations.length; i++) {
    const k = i < stride * rows.length && i % stride === n ? i - n : i;
    a.fromArray(normals, 3 * k).normalize().toArray(normals, i * 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.Float32BufferAttribute(normals, 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  return { geometry, stations };
}
