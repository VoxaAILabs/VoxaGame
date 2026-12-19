import * as THREE from "three";
import { ALLOYS, type AlloyKey, type AlloySpec, type StudioMaterialLibrary } from "../studio/alloyMaterials.ts";

export const DEG = Math.PI / 180;
export const TAU = Math.PI * 2;
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const Y_AXIS = new THREE.Vector3(0, 1, 0);

export interface MetricsCounter {
  gears: number;
  bezierBridges: number;
  decorativeArcPlates: number;
  conduits: number;
  combDamperSprings: number;
  closedChains: number;
  hangingChains: number;
  combTines: number;
  bluedScrews: number;
  rubyJewels: number;
  superellipseShells: number;
  triangles: number;
  drawCalls: number;
}

export function createMetricsCounter(): MetricsCounter {
  return {
    gears: 0,
    bezierBridges: 0,
    decorativeArcPlates: 0,
    conduits: 0,
    combDamperSprings: 0,
    closedChains: 0,
    hangingChains: 0,
    combTines: 0,
    bluedScrews: 0,
    rubyJewels: 0,
    superellipseShells: 0,
    triangles: 0,
    drawCalls: 0,
  };
}

/** Deterministic PRNG for repeatable per-part alloy patina & screw angles. */
export class SeededRng {
  private s: number;
  constructor(seed = 21847) {
    this.s = seed >>> 0;
  }
  next(): number {
    this.s = (this.s * 1664525 + 1013904223) >>> 0;
    return this.s / 4294967296;
  }
  pick<T>(list: readonly T[]): T {
    return list[Math.floor(this.next() * list.length)]!;
  }
}

export function polar(r: number, deg: number, z = 0): [number, number, number] {
  const rad = deg * DEG;
  return [r * Math.cos(rad), r * Math.sin(rad), z];
}

export function radialSegs(r: number): number {
  return r > 130 ? 128 : r > 62 ? 88 : r > 24 ? 56 : r > 12 ? 36 : r > 5 ? 22 : r > 2 ? 14 : 10;
}

/** Merge duplicate vertices for smooth bevel normals & compact GPU buffers. */
export function mergeVerticesFast(geo: THREE.BufferGeometry, tolerance = 1e-4): THREE.BufferGeometry {
  const tol = Math.max(tolerance, Number.EPSILON);
  const index = geo.getIndex();
  const posAttr = geo.getAttribute("position");
  const vertexCount = index ? index.count : posAttr.count;
  const attrNames = Object.keys(geo.attributes);
  const newArrays: Record<string, { arr: Float32Array; itemSize: number }> = {};

  for (const name of attrNames) {
    const attr = geo.getAttribute(name);
    newArrays[name] = {
      arr: new Float32Array(attr.count * attr.itemSize),
      itemSize: attr.itemSize,
    };
  }

  const invTol = 1 / tol;
  const hashMap = new Map<string, number>();
  const newIndices: number[] = [];
  let nextIdx = 0;

  for (let i = 0; i < vertexCount; i++) {
    const srcIdx = index ? index.getX(i) : i;
    let key = "";
    for (let a = 0; a < attrNames.length; a++) {
      const name = attrNames[a]!;
      const attr = geo.getAttribute(name);
      const sz = attr.itemSize;
      for (let c = 0; c < sz; c++) {
        const v = c === 0 ? attr.getX(srcIdx) : c === 1 ? attr.getY(srcIdx) : attr.getZ(srcIdx);
        key += `${Math.round(v * invTol)},`;
      }
    }
    const existing = hashMap.get(key);
    if (existing !== undefined) {
      newIndices.push(existing);
    } else {
      for (let a = 0; a < attrNames.length; a++) {
        const name = attrNames[a]!;
        const attr = geo.getAttribute(name);
        const dest = newArrays[name]!;
        const base = nextIdx * dest.itemSize;
        for (let c = 0; c < dest.itemSize; c++) {
          dest.arr[base + c] =
            c === 0 ? attr.getX(srcIdx) : c === 1 ? attr.getY(srcIdx) : attr.getZ(srcIdx);
        }
      }
      hashMap.set(key, nextIdx);
      newIndices.push(nextIdx);
      nextIdx++;
    }
  }

  const out = new THREE.BufferGeometry();
  for (const name of attrNames) {
    const dest = newArrays[name]!;
    out.setAttribute(name, new THREE.BufferAttribute(dest.arr.slice(0, nextIdx * dest.itemSize), dest.itemSize));
  }
  out.setIndex(newIndices);
  return out;
}

/** Smooth chamfered RoundedBoxGeometry (replaces harsh raw boxes everywhere). */
export function createRoundedBoxGeometry(
  width: number,
  height: number,
  depth: number,
  radius: number,
  segments = 1,
): THREE.BufferGeometry {
  const seg = segments * 2 + 1;
  const r = Math.min(width * 0.48, height * 0.48, depth * 0.48, radius);
  const base = new THREE.BoxGeometry(1, 1, 1, seg, seg, seg).toNonIndexed();
  const pos = base.attributes.position as THREE.BufferAttribute;
  const norm = base.attributes.normal as THREE.BufferAttribute;
  const half = new THREE.Vector3(width * 0.5 - r, height * 0.5 - r, depth * 0.5 - r);
  const v = new THREE.Vector3();
  const n = new THREE.Vector3();
  const g = 0.5 / seg;

  for (let i = 0; i < pos.count; i++) {
    v.fromBufferAttribute(pos, i);
    n.copy(v);
    n.x -= Math.sign(n.x) * g;
    n.y -= Math.sign(n.y) * g;
    n.z -= Math.sign(n.z) * g;
    n.normalize();
    pos.setXYZ(
      i,
      half.x * Math.sign(v.x) + n.x * r,
      half.y * Math.sign(v.y) + n.y * r,
      half.z * Math.sign(v.z) + n.z * r,
    );
    norm.setXYZ(i, n.x, n.y, n.z);
  }
  const merged = mergeVerticesFast(base, 1e-4);
  base.dispose();
  return merged;
}

/** Faceted 12-side brilliant-cut watchmaker corundum ruby jewel geometry (centered at Z=0, table at +Z). */
export function createFacetedRubyGeometry(): THREE.BufferGeometry {
  const sides = 12;
  const pts: number[] = [];
  const idx: number[] = [];

  const addV = (x: number, y: number, z: number): number => {
    pts.push(x, y, z);
    return pts.length / 3 - 1;
  };

  const culet = addV(0, 0, -0.44);
  const lowerGirdle: number[] = [];
  const upperGirdle: number[] = [];
  const starCrown: number[] = [];
  const table: number[] = [];

  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * TAU;
    const aMid = ((i + 0.5) / sides) * TAU;
    lowerGirdle.push(addV(Math.cos(a) * 0.96, Math.sin(a) * 0.96, -0.02));
    upperGirdle.push(addV(Math.cos(a) * 1.0, Math.sin(a) * 1.0, 0.08));
    starCrown.push(addV(Math.cos(aMid) * 0.72, Math.sin(aMid) * 0.72, 0.36));
    table.push(addV(Math.cos(a) * 0.44, Math.sin(a) * 0.44, 0.48));
  }
  const topCenter = addV(0, 0, 0.48);

  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    // Deep reflective pavilion facets
    idx.push(culet, lowerGirdle[next]!, lowerGirdle[i]!);
    // Crisp chamfered girdle band
    idx.push(lowerGirdle[i]!, lowerGirdle[next]!, upperGirdle[next]!);
    idx.push(lowerGirdle[i]!, upperGirdle[next]!, upperGirdle[i]!);
    // Lower bezel star facets
    idx.push(upperGirdle[i]!, upperGirdle[next]!, starCrown[i]!);
    // Upper kite crown facets
    idx.push(upperGirdle[next]!, starCrown[next]!, starCrown[i]!);
    idx.push(starCrown[i]!, starCrown[next]!, table[next]!);
    idx.push(starCrown[i]!, table[next]!, table[i]!);
    // Flat mirror table
    idx.push(topCenter, table[i]!, table[next]!);
  }

  const raw = new THREE.BufferGeometry();
  raw.setAttribute("position", new THREE.Float32BufferAttribute(pts, 3));
  raw.setIndex(idx);
  const nonIdx = raw.toNonIndexed();
  raw.dispose();
  nonIdx.computeVertexNormals();
  return nonIdx;
}

interface PlacedItem {
  readonly geo: THREE.BufferGeometry;
  readonly alloy: AlloySpec;
  readonly matrix: THREE.Matrix4;
}

interface PlacedRuby {
  readonly matrix: THREE.Matrix4;
}

export class AssemblyContext {
  readonly root = new THREE.Group();
  readonly materials: StudioMaterialLibrary;
  readonly metrics: MetricsCounter;
  readonly rng: SeededRng;
  readonly nodes: AssemblyNode[] = [];
  private readonly cache = new Map<string, THREE.BufferGeometry>();
  private readonly rubyGeo: THREE.BufferGeometry;

  constructor(materials: StudioMaterialLibrary, seed = 21847) {
    this.materials = materials;
    this.metrics = createMetricsCounter();
    this.rng = new SeededRng(seed);
    this.rubyGeo = createFacetedRubyGeometry();
  }

  cached(key: string, factory: () => THREE.BufferGeometry): THREE.BufferGeometry {
    let g = this.cache.get(key);
    if (!g) {
      g = factory();
      this.cache.set(key, g);
    }
    return g;
  }

  node(
    parent: AssemblyNode | null,
    x = 0,
    y = 0,
    z = 0,
    rotZDeg = 0,
    rotYDeg = 0,
    rotXDeg = 0,
  ): AssemblyNode {
    const n = new AssemblyNode(this, parent, x, y, z, rotZDeg, rotYDeg, rotXDeg);
    this.nodes.push(n);
    return n;
  }

  compileAll(): void {
    for (const n of this.nodes) {
      n.compile(this.rubyGeo);
    }
    for (const g of this.cache.values()) {
      g.dispose();
    }
    this.cache.clear();
    this.rubyGeo.dispose();
  }
}

export class AssemblyNode {
  readonly group = new THREE.Group();
  readonly ctx: AssemblyContext;
  private readonly items: PlacedItem[] = [];
  private readonly rubies: PlacedRuby[] = [];
  private vertCount = 0;
  private idxCount = 0;

  constructor(
    ctx: AssemblyContext,
    parent: AssemblyNode | null,
    x = 0,
    y = 0,
    z = 0,
    rotZDeg = 0,
    rotYDeg = 0,
    rotXDeg = 0,
  ) {
    this.ctx = ctx;
    this.group.position.set(x, y, z);
    this.group.rotation.set(rotXDeg * DEG, rotYDeg * DEG, rotZDeg * DEG, "YXZ");
    (parent ? parent.group : ctx.root).add(this.group);
  }

  place(
    geo: THREE.BufferGeometry,
    alloyKeyOrSpec: AlloyKey | AlloySpec,
    x = 0,
    y = 0,
    z = 0,
    rot: number | THREE.Quaternion = 0,
    sx = 1,
    sy = 1,
    sz = 1,
  ): void {
    const spec = typeof alloyKeyOrSpec === "string" ? ALLOYS[alloyKeyOrSpec] : alloyKeyOrSpec;
    const q =
      rot instanceof THREE.Quaternion
        ? rot
        : new THREE.Quaternion().setFromAxisAngle(Z_AXIS, (rot || 0) * DEG);
    const mat = new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      q,
      new THREE.Vector3(sx, sy, sz),
    );
    this.items.push({ geo, alloy: spec, matrix: mat });
    this.vertCount += geo.attributes.position!.count;
    this.idxCount += geo.index ? geo.index.count : geo.attributes.position!.count;
  }

  placeRuby(x: number, y: number, z: number, radius: number, rotZDeg = 0): void {
    const q = new THREE.Quaternion().setFromAxisAngle(Z_AXIS, rotZDeg * DEG);
    const mat = new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      q,
      new THREE.Vector3(radius, radius, radius * 1.15),
    );
    this.rubies.push({ matrix: mat });
    this.ctx.metrics.rubyJewels++;
  }

  compile(rubyGeo: THREE.BufferGeometry): void {
    if (this.vertCount > 0) {
      const geo = new THREE.BufferGeometry();
      const pos = new Float32Array(this.vertCount * 3);
      const norm = new Float32Array(this.vertCount * 3);
      const col = new Uint8Array(this.vertCount * 3);
      const alloyAttr = new Uint8Array(this.vertCount * 2);
      const indices =
        this.vertCount > 65535
          ? new Uint32Array(this.idxCount)
          : new Uint16Array(this.idxCount);

      let vOff = 0;
      let fOff = 0;
      let iOff = 0;
      const tmpV = new THREE.Vector3();
      const normalMat = new THREE.Matrix3();

      for (const item of this.items) {
        const srcPos = item.geo.attributes.position as THREE.BufferAttribute;
        const srcNorm = item.geo.attributes.normal as THREE.BufferAttribute;
        const srcIdx = item.geo.index?.array;
        const baseV = vOff;
        normalMat.getNormalMatrix(item.matrix);

        // Subtle photographic per-part tonal & roughness variance (0.94..1.00)
        const shadeJitter = 0.94 + this.ctx.rng.next() * 0.06;
        const rByte = Math.min(255, Math.round(item.alloy.color.r * 255 * shadeJitter));
        const gByte = Math.min(255, Math.round(item.alloy.color.g * 255 * shadeJitter));
        const bByte = Math.min(255, Math.round(item.alloy.color.b * 255 * shadeJitter));
        const roughByte = Math.min(
          255,
          Math.round(255 * (item.alloy.roughness + this.ctx.rng.next() * 0.014)),
        );
        const metalByte = Math.min(255, Math.round(255 * item.alloy.metalness));

        for (let k = 0; k < srcPos.count; k++, vOff++, fOff += 3) {
          tmpV.fromBufferAttribute(srcPos, k).applyMatrix4(item.matrix);
          pos[fOff] = tmpV.x;
          pos[fOff + 1] = tmpV.y;
          pos[fOff + 2] = tmpV.z;

          tmpV.fromBufferAttribute(srcNorm, k).applyNormalMatrix(normalMat).normalize();
          norm[fOff] = tmpV.x;
          norm[fOff + 1] = tmpV.y;
          norm[fOff + 2] = tmpV.z;

          col[fOff] = rByte;
          col[fOff + 1] = gByte;
          col[fOff + 2] = bByte;

          alloyAttr[vOff * 2] = roughByte;
          alloyAttr[vOff * 2 + 1] = metalByte;
        }

        if (srcIdx) {
          for (let k = 0; k < srcIdx.length; k++) {
            indices[iOff++] = baseV + srcIdx[k]!;
          }
        } else {
          for (let k = 0; k < srcPos.count; k++) {
            indices[iOff++] = baseV + k;
          }
        }
      }

      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      geo.setAttribute("normal", new THREE.BufferAttribute(norm, 3));
      geo.setAttribute("color", new THREE.BufferAttribute(col, 3, true));
      geo.setAttribute("alloy", new THREE.BufferAttribute(alloyAttr, 2, true));
      geo.setIndex(new THREE.BufferAttribute(indices, 1));
      geo.computeBoundingSphere();

      const mesh = new THREE.Mesh(geo, this.ctx.materials.batchedMetal);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.group.add(mesh);

      this.ctx.metrics.triangles += Math.round(this.idxCount / 3);
      this.ctx.metrics.drawCalls += 1;
      this.items.length = 0;
    }

    if (this.rubies.length > 0) {
      const srcPos = rubyGeo.attributes.position as THREE.BufferAttribute;
      const srcNorm = rubyGeo.attributes.normal as THREE.BufferAttribute;
      const perV = srcPos.count;
      const totalV = perV * this.rubies.length;
      const pos = new Float32Array(totalV * 3);
      const norm = new Float32Array(totalV * 3);
      const tmpV = new THREE.Vector3();
      const normalMat = new THREE.Matrix3();
      let fOff = 0;

      for (const r of this.rubies) {
        normalMat.getNormalMatrix(r.matrix);
        for (let k = 0; k < perV; k++, fOff += 3) {
          tmpV.fromBufferAttribute(srcPos, k).applyMatrix4(r.matrix);
          pos[fOff] = tmpV.x;
          pos[fOff + 1] = tmpV.y;
          pos[fOff + 2] = tmpV.z;

          tmpV.fromBufferAttribute(srcNorm, k).applyNormalMatrix(normalMat).normalize();
          norm[fOff] = tmpV.x;
          norm[fOff + 1] = tmpV.y;
          norm[fOff + 2] = tmpV.z;
        }
      }

      const geo = new THREE.BufferGeometry();
      geo.setAttribute("position", new THREE.BufferAttribute(pos, 3));
      geo.setAttribute("normal", new THREE.BufferAttribute(norm, 3));
      geo.computeBoundingSphere();

      const mesh = new THREE.Mesh(geo, this.ctx.materials.rubyCorundum);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      this.group.add(mesh);

      this.ctx.metrics.triangles += Math.round(totalV / 3);
      this.ctx.metrics.drawCalls += 1;
      this.rubies.length = 0;
    }
  }
}

// =========================================================================
// HIGH-PRECISION HOROLOGICAL GEOMETRY PRIMITIVES
// =========================================================================

export function addBox(
  node: AssemblyNode,
  alloy: AlloyKey,
  x: number,
  y: number,
  z: number,
  w: number,
  h: number,
  d: number,
  rot: number | THREE.Quaternion = 0,
  bevel = 0,
): void {
  if (bevel > 0) {
    const key = `rb:${w.toFixed(2)},${h.toFixed(2)},${d.toFixed(2)},${bevel.toFixed(2)}`;
    const geo = node.ctx.cached(key, () => createRoundedBoxGeometry(w, h, d, bevel, 1));
    node.place(geo, alloy, x, y, z, rot);
  } else {
    const geo = node.ctx.cached("unitBox", () => new THREE.BoxGeometry(1, 1, 1));
    node.place(geo, alloy, x, y, z, rot, w, h, d);
  }
}

export function addSphere(
  node: AssemblyNode,
  alloy: AlloyKey,
  x: number,
  y: number,
  z: number,
  rx: number,
  ry = rx,
  rz = ry,
  rot: number | THREE.Quaternion = 0,
): void {
  const segs = Math.min(radialSegs(rx), 28);
  const geo = node.ctx.cached(`sp:${segs}`, () => new THREE.SphereGeometry(1, segs, Math.max(6, segs >> 1)));
  node.place(geo, alloy, x, y, z, rot, rx, ry, rz);
}

export function addLathe(
  node: AssemblyNode,
  alloy: AlloyKey,
  x: number,
  y: number,
  z: number,
  profile: readonly [number, number][],
  rot: number | THREE.Quaternion = 0,
  segs = 32,
): void {
  const key = `la:${segs}:${profile.map((p) => `${p[0].toFixed(2)},${p[1].toFixed(2)}`).join(";")}`;
  const geo = node.ctx.cached(key, () =>
    new THREE.LatheGeometry(
      profile.map(([r, zz]) => new THREE.Vector2(Math.max(0, r), zz)),
      segs,
    ).rotateX(Math.PI * 0.5),
  );
  node.place(geo, alloy, x, y, z, rot);
}

export function addCylinder(
  node: AssemblyNode,
  alloy: AlloyKey,
  x: number,
  y: number,
  z: number,
  radius: number,
  depth: number,
  bevel = 0,
  rot: number | THREE.Quaternion = 0,
  segs = radialSegs(radius),
): void {
  const half = depth * 0.5;
  if (bevel > 0) {
    const b = Math.min(bevel, half * 0.94, radius * 0.7);
    addLathe(
      node,
      alloy,
      x,
      y,
      z,
      [
        [0, -half],
        [radius - b, -half],
        [radius - b * 0.28, -half + b * 0.28],
        [radius, -half + b],
        [radius, half - b],
        [radius - b * 0.28, half - b * 0.28],
        [radius - b, half],
        [0, half],
      ],
      rot,
      segs,
    );
  } else {
    const geo = node.ctx.cached(`cyl:${segs}`, () =>
      new THREE.CylinderGeometry(1, 1, 1, segs).rotateX(Math.PI * 0.5),
    );
    node.place(geo, alloy, x, y, z, rot, radius, radius, depth);
  }
}

export function addChamferRing(
  node: AssemblyNode,
  alloy: AlloyKey,
  x: number,
  y: number,
  z: number,
  outerR: number,
  ringWidth: number,
  depth: number,
  bevel = 0.65,
  rot: number | THREE.Quaternion = 0,
  segs = radialSegs(outerR),
): void {
  const innerR = Math.max(0.2, outerR - ringWidth);
  const half = depth * 0.5;
  const b = Math.min(bevel, ringWidth * 0.45, half * 0.94);
  addLathe(
    node,
    alloy,
    x,
    y,
    z,
    [
      [innerR, -half + b],
      [innerR + b, -half],
      [outerR - b, -half],
      [outerR, -half + b],
      [outerR, half - b],
      [outerR - b, half],
      [innerR + b, half],
      [innerR, half - b],
      [innerR, -half + b],
    ],
    rot,
    segs,
  );
}

export function addTorus(
  node: AssemblyNode,
  alloy: AlloyKey,
  x: number,
  y: number,
  z: number,
  radius: number,
  tube: number,
  rot: number | THREE.Quaternion = 0,
  tubularSegs = radialSegs(radius),
  radialSeg = 8,
): void {
  const key = `tor:${radius.toFixed(2)},${tube.toFixed(2)},${tubularSegs},${radialSeg}`;
  const geo = node.ctx.cached(key, () => new THREE.TorusGeometry(radius, tube, radialSeg, tubularSegs));
  node.place(geo, alloy, x, y, z, rot);
}

export function addRod(
  node: AssemblyNode,
  alloy: AlloyKey,
  p0: readonly [number, number, number],
  p1: readonly [number, number, number],
  r0: number,
  r1 = r0,
  segs = radialSegs(Math.max(r0, r1)),
): void {
  const a = new THREE.Vector3(p0[0], p0[1], p0[2]);
  const b = new THREE.Vector3(p1[0], p1[1], p1[2]);
  const len = a.distanceTo(b);
  if (len < 0.001) return;
  const mid = a.clone().lerp(b, 0.5);
  const dir = b.clone().sub(a).normalize();
  const q = new THREE.Quaternion().setFromUnitVectors(Y_AXIS, dir);
  const ratio = r1 / Math.max(0.001, r0);
  const key = `rod:${segs}:${ratio.toFixed(3)}`;
  const geo = node.ctx.cached(key, () => new THREE.CylinderGeometry(ratio, 1, 1, segs));
  node.place(geo, alloy, mid.x, mid.y, mid.z, q, r0, len, r0);
}

export function addConduit(
  node: AssemblyNode,
  alloy: AlloyKey,
  points: readonly (readonly [number, number, number])[],
  radius: number,
  radialSeg = 8,
  tubularSegs = Math.max(16, points.length * 7),
  closed = false,
  endFlanges = false,
  metricBucket: "conduits" | "combDamperSprings" = "conduits",
): void {
  const curve = new THREE.CatmullRomCurve3(
    points.map(([x, y, z]) => new THREE.Vector3(x, y, z)),
    closed,
  );
  const geo = new THREE.TubeGeometry(curve, tubularSegs, radius, radialSeg, closed);
  node.place(geo, alloy);
  geo.dispose();
  if (metricBucket === "combDamperSprings") {
    node.ctx.metrics.combDamperSprings++;
  } else {
    node.ctx.metrics.conduits++;
  }

  if (endFlanges && !closed && points.length >= 2) {
    const flangeR = Math.max(2.6, radius * 2.15);
    const flangeDepth = Math.max(2.6, radius * 1.6);
    for (const u of [0, 1] as const) {
      const p = curve.getPoint(u);
      const tan = curve.getTangent(u).normalize();
      const qAlign = new THREE.Quaternion().setFromUnitVectors(Z_AXIS, tan);
      // Machined antique-brass & gunmetal flanged compression collar
      addCylinder(node, "gunmetal", p.x, p.y, p.z, flangeR, flangeDepth, flangeR * 0.16, qAlign, 16);
      addChamferRing(
        node,
        "antiqueBrass",
        p.x + tan.x * (u === 0 ? 1 : -1) * flangeDepth * 0.42,
        p.y + tan.y * (u === 0 ? 1 : -1) * flangeDepth * 0.42,
        p.z + tan.z * (u === 0 ? 1 : -1) * flangeDepth * 0.42,
        flangeR * 0.88,
        flangeR * 0.34,
        flangeDepth * 0.55,
        flangeR * 0.1,
        qAlign,
        16,
      );
      // Precision slotted flame-blued retaining micro-screw seated on front face of flange
      addBluedScrew(node, p.x, p.y, p.z + flangeR * 0.72, Math.max(1.5, radius * 0.95));
    }
  }
}

export type PathCmd =
  | readonly [number, number]
  | readonly [number, number, number, number]
  | readonly [number, number, number, number, number, number];

function buildShapeOrPath(cmds: readonly PathCmd[], asHole = false): THREE.Shape | THREE.Path {
  const p = asHole ? new THREE.Path() : new THREE.Shape();
  for (let i = 0; i < cmds.length; i++) {
    const c = cmds[i]!;
    if (i === 0) {
      p.moveTo(c[0], c[1]);
    } else if (c.length === 6) {
      p.bezierCurveTo(c[0], c[1], c[2], c[3], c[4], c[5]);
    } else if (c.length === 4) {
      p.quadraticCurveTo(c[0], c[1], c[2], c[3]);
    } else {
      p.lineTo(c[0], c[1]);
    }
  }
  p.closePath();
  return p;
}

export function extrudeBeveled(shape: THREE.Shape, depth: number, bevel: number): THREE.BufferGeometry {
  const raw = new THREE.ExtrudeGeometry(shape, {
    depth,
    curveSegments: 7,
    bevelEnabled: bevel > 0,
    bevelSize: bevel,
    bevelThickness: bevel,
    bevelSegments: 1,
  }).translate(0, 0, -depth * 0.5);
  const merged = mergeVerticesFast(raw, 1e-4);
  raw.dispose();
  return merged;
}

export type HoleSpec = readonly [number, number, number] | readonly PathCmd[];

export function addPiercedPlate(
  node: AssemblyNode,
  alloy: AlloyKey,
  z: number,
  depth: number,
  outline: readonly PathCmd[],
  bevel = 0.75,
  holes: readonly HoleSpec[] = [],
  rotZDeg = 0,
  ox = 0,
  oy = 0,
  countAsBridge = true,
): void {
  const shape = buildShapeOrPath(outline, false) as THREE.Shape;
  for (const h of holes) {
    if (h.length === 3 && typeof h[0] === "number" && typeof h[1] === "number" && typeof h[2] === "number") {
      const circle = new THREE.Path();
      circle.absarc(h[0], h[1], h[2], 0, TAU, true);
      shape.holes.push(circle);
    } else {
      shape.holes.push(buildShapeOrPath(h as readonly PathCmd[], true));
    }
  }
  const geo = extrudeBeveled(shape, depth, bevel);
  node.place(geo, alloy, ox, oy, z, rotZDeg);
  geo.dispose();
  if (countAsBridge) {
    node.ctx.metrics.bezierBridges++;
  } else {
    node.ctx.metrics.decorativeArcPlates++;
  }
}

export function addArcPlate(
  node: AssemblyNode,
  alloy: AlloyKey,
  x: number,
  y: number,
  z: number,
  rOuter: number,
  rInner: number,
  a0Deg: number,
  a1Deg: number,
  depth: number,
  bevel = 0.6,
  holes: readonly HoleSpec[] = [],
  countAsBridge = false,
): void {
  const steps = Math.max(6, Math.ceil(Math.abs(a1Deg - a0Deg) * Math.min(0.65, rOuter * 0.0055)));
  const outline: PathCmd[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (a0Deg + ((a1Deg - a0Deg) * i) / steps) * DEG;
    outline.push([rOuter * Math.cos(a), rOuter * Math.sin(a)]);
  }
  for (let i = steps; i >= 0; i--) {
    const a = (a0Deg + ((a1Deg - a0Deg) * i) / steps) * DEG;
    outline.push([rInner * Math.cos(a), rInner * Math.sin(a)]);
  }
  addPiercedPlate(node, alloy, z, depth, outline, bevel, holes, 0, x, y, countAsBridge);
}

/**
 * Superellipse variable-profile structural sweep (organic curved skeleton shell/arch).
 * Profile point: [x, y, z, rx, ry, twistDeg?]
 */
export function addSuperellipseSweep(
  node: AssemblyNode,
  alloy: AlloyKey,
  profilePoints: readonly (readonly [number, number, number, number, number, number?])[],
  steps = 48,
  radialSeg = 16,
): void {
  const posCurve = new THREE.CatmullRomCurve3(
    profilePoints.map(([x, y, z]) => new THREE.Vector3(x, y, z)),
  );
  const sizeCurve = new THREE.CatmullRomCurve3(
    profilePoints.map((p) => new THREE.Vector3(p[3], p[4], p[5] ?? 0)),
  );
  const verts: number[] = [];
  const indices: number[] = [];

  for (let k = 0; k <= steps; k++) {
    const t = k / steps;
    const p = posCurve.getPoint(t);
    const tangent = posCurve.getTangent(t).normalize();
    const sz = sizeCurve.getPoint(t);
    const ref = Math.abs(tangent.z) > 0.92 ? Y_AXIS : Z_AXIS;
    const u = tangent.clone().cross(ref).normalize().applyAxisAngle(tangent, sz.z * DEG);
    const v = u.clone().cross(tangent).normalize();

    for (let j = 0; j < radialSeg; j++) {
      const ang = (j * TAU) / radialSeg;
      const ca = Math.cos(ang);
      const sa = Math.sin(ang);
      const fx = Math.sign(ca) * Math.pow(Math.abs(ca), 0.54) * sz.x;
      const fy = Math.sign(sa) * Math.pow(Math.abs(sa), 0.54) * sz.y;
      const pt = p.clone().addScaledVector(u, fx).addScaledVector(v, fy);
      verts.push(pt.x, pt.y, pt.z);
      if (k > 0) {
        const a = (k - 1) * radialSeg + j;
        const b = (k - 1) * radialSeg + ((j + 1) % radialSeg);
        indices.push(a, a + radialSeg, b, b, a + radialSeg, b + radialSeg);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  node.place(geo, alloy);
  geo.dispose();
  node.ctx.metrics.superellipseShells++;
}

export function addRivet(
  node: AssemblyNode,
  alloy: AlloyKey,
  x: number,
  y: number,
  z: number,
  radius: number,
  slotDeg = 0,
): void {
  addCylinder(node, alloy, x, y, z, radius, radius * 1.05, 0, 0, radius < 2 ? 8 : 14);
  if (slotDeg !== 0) {
    addBox(node, "oxideBlack", x, y, z + radius * 0.54, radius * 1.4, radius * 0.22, 0.25, slotDeg);
  }
}

/** Genuine multi-piece slotted midnight flame-blued watchmaker micro-screw. */
export function addBluedScrew(
  node: AssemblyNode,
  x: number,
  y: number,
  z: number,
  radius = 3.2,
  slotDeg?: number,
): void {
  const angle = slotDeg ?? node.ctx.rng.next() * 180;
  // Recessed dark seat collar
  addCylinder(node, "darkIron", x, y, z, radius * 1.15, radius * 0.34, 0, 0, 14);
  // Chamfered flame-blued screw head
  addCylinder(node, "bluedSteelBright", x, y, z + radius * 0.24, radius, radius * 0.44, radius * 0.14, 0, 16);
  // Razor-crisp dark screwdriver slot
  addBox(node, "oxideBlack", x, y, z + radius * 0.47, radius * 1.56, radius * 0.22, radius * 0.18, angle);
  node.ctx.metrics.bluedScrews++;
}

/** Stepped watchmaker hex bolt / bearing fastener with washer collar. */
export function addHexStud(
  node: AssemblyNode,
  x: number,
  y: number,
  z: number,
  radius = 4.6,
  alloy: AlloyKey = "brightSilver",
  slotted = false,
): void {
  addCylinder(node, "charcoalSteel", x, y, z, radius * 1.12, radius * 0.32, 0, 0, 14);
  if (radius < 2.8) {
    addRivet(node, alloy, x, y, z + radius * 0.24, radius * 0.85, node.ctx.rng.next() * 180);
    return;
  }
  addChamferRing(node, alloy, x, y, z + radius * 0.2, radius, radius * 0.48, radius * 0.44, radius * 0.11, 0, 16);
  addCylinder(node, slotted ? "titaniumSteel" : alloy, x, y, z + radius * 0.52, radius * 0.68, radius * 0.46, radius * 0.11, 30, 6);
  if (slotted) {
    addBox(node, "oxideBlack", x, y, z + radius * 0.77, radius * 0.92, radius * 0.18, radius * 0.09, node.ctx.rng.next() * 180);
  } else {
    addCylinder(node, "oxideBlack", x, y, z + radius * 0.76, radius * 0.3, radius * 0.08, 0, 15, 6);
  }
}

export function addFastenerRing(
  node: AssemblyNode,
  cx: number,
  cy: number,
  z: number,
  radius: number,
  count: number,
  alloy: AlloyKey = "titaniumSteel",
  screwR = 2.4,
  startDeg = 0,
  blued = false,
): void {
  for (let i = 0; i < count; i++) {
    const a = startDeg + (360 * i) / count;
    const [px, py] = polar(radius, a);
    if (blued) {
      addBluedScrew(node, cx + px, cy + py, z, screwR);
    } else {
      addHexStud(node, cx + px, cy + py, z, screwR, alloy, i % 3 === 0);
    }
  }
}

export type BearingStyle = "plain" | "domed" | "ruby" | "chrome";

/** Multi-stepped Swiss horological bearing housing with optional faceted ruby jewel in brass chaton. */
export function addBearingHousing(
  node: AssemblyNode,
  x: number,
  y: number,
  z: number,
  radius: number,
  alloy: AlloyKey = "satinSteel",
  style: BearingStyle = "plain",
): void {
  addCylinder(node, "charcoalSteel", x, y, z, radius, 0.46 * radius, 0.08 * radius);
  addChamferRing(node, alloy, x, y, z + 0.2 * radius, 1.02 * radius, 0.29 * radius, 0.36 * radius, 0.06 * radius);
  addCylinder(node, alloy, x, y, z + 0.34 * radius, radius * 0.78, 0.34 * radius, 0.12 * radius);
  addTorus(node, "machinedSteel", x, y, z + 0.52 * radius, radius * 0.48, radius * 0.05);

  if (style === "ruby") {
    // Chamfered antique brass chaton cradling faceted pigeon-blood corundum ruby!
    addChamferRing(node, "antiqueBrass", x, y, z + 0.5 * radius, radius * 0.56, radius * 0.14, radius * 0.22, radius * 0.04, 0, 20);
    node.placeRuby(x, y, z + 0.52 * radius, radius * 0.42, node.ctx.rng.next() * 360);
    // Tiny steel endstone retainer bridge dot
    addCylinder(node, "mirrorSteel", x, y, z + 0.74 * radius, radius * 0.11, radius * 0.09, 0, 0, 12);
  } else if (style === "domed") {
    addSphere(node, alloy, x, y, z + 0.44 * radius, 0.72 * radius, 0.72 * radius, 0.32 * radius);
    addHexStud(node, x, y, z + 0.72 * radius, radius * 0.36, "titaniumSteel", true);
  } else if (style === "chrome") {
    addSphere(node, "mirrorSteel", x, y, z + 0.44 * radius, 0.58 * radius, 0.58 * radius, 0.34 * radius);
    addHexStud(node, x, y, z + 0.72 * radius, radius * 0.34, "charcoalSteel", false);
  } else {
    addHexStud(node, x, y, z + 0.55 * radius, radius * 0.38, "titaniumSteel", false);
  }
}

/**
 * Organic tapered-waist Bezier watchmaker bridge connecting two XY bearing points
 * with chamfered bevels, optional circular weight-relief perforations, and end fasteners.
 */
export function addBezierBridge(
  node: AssemblyNode,
  p0: readonly [number, number],
  p1: readonly [number, number],
  z: number,
  width: number,
  alloy: AlloyKey = "germanSilver",
  pierced = false,
  endCaps: "studs" | "blued" | "none" = "studs",
): void {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const dist = Math.hypot(dx, dy);
  if (dist < 1) return;
  const angDeg = Math.atan2(dy, dx) / DEG;

  const holes: HoleSpec[] = [];
  if (pierced && dist > width * 2.1) {
    const count = Math.max(2, Math.floor(dist / (width * 1.32)));
    for (let i = 1; i < count; i++) {
      holes.push([(i * dist) / count, 0, width * 0.23]);
    }
  }

  addPiercedPlate(
    node,
    alloy,
    z,
    width * 0.37,
    [
      [0, -width * 0.58],
      [width * 0.8, -width * 0.4, dist * 0.72, -width * 0.35, dist, -width * 0.62],
      [dist + width * 0.8, -width * 0.52, dist + width * 0.8, width * 0.52, dist, width * 0.62],
      [dist * 0.66, width * 0.35, width * 0.8, width * 0.42, 0, width * 0.59],
      [-width * 0.88, width * 0.5, -width * 0.88, -width * 0.5, 0, -width * 0.58],
    ],
    Math.min(0.68, width * 0.06),
    holes,
    angDeg,
    p0[0],
    p0[1],
    true,
  );

  if (endCaps === "blued") {
    addBluedScrew(node, p0[0], p0[1], z + width * 0.22, Math.max(2.1, width * 0.25));
    addBluedScrew(node, p1[0], p1[1], z + width * 0.22, Math.max(2.1, width * 0.25));
  } else if (endCaps === "studs") {
    const capAlloy: AlloyKey = node.ctx.rng.next() < 0.38 ? "antiqueBrass" : "titaniumSteel";
    addHexStud(node, p0[0], p0[1], z + width * 0.22, width * 0.36, capAlloy, false);
    addHexStud(node, p1[0], p1[1], z + width * 0.22, width * 0.36, capAlloy, false);
  }
}

/** Exact involute tooth interlock phase solver (degrees) so meshed teeth NEVER clip. */
export function computeMeshPhase(
  x1: number,
  y1: number,
  teeth1: number,
  phase1Deg: number,
  x2: number,
  y2: number,
  teeth2: number,
  preferredDeg = 0,
): number {
  const lineAngle = Math.atan2(y2 - y1, x2 - x1) / DEG;
  const ideal = lineAngle + 180 - (0.5 - ((lineAngle - phase1Deg) * teeth1) / 360) * (360 / teeth2);
  return ideal + Math.round(((preferredDeg - ideal) * teeth2) / 360) * (360 / teeth2);
}

export interface InvoluteGearSpec {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly pitchRadius: number;
  readonly teeth: number;
  readonly alloy: AlloyKey;
  readonly thickness?: number;
  readonly spokes?: number;
  readonly phaseDeg?: number;
  readonly hubStyle?: BearingStyle;
  readonly rimRing?: boolean;
}

/** Precision chamfered involute gear with spoked arms, rim rivets, and stepped hub bearing. */
export function addInvoluteGear(parent: AssemblyNode, spec: InvoluteGearSpec): AssemblyNode {
  const {
    x,
    y,
    z,
    pitchRadius: R,
    teeth,
    alloy,
    thickness = 6.5,
    spokes = 5,
    phaseDeg = 0,
    hubStyle,
    rimRing = true,
  } = spec;

  const gearNode = parent.ctx.node(parent, x, y, z, phaseDeg);
  const pitch = (TAU * R) / teeth;
  const toothH = pitch * 0.66;
  const rootR = Math.max(3, R - toothH * 0.56);
  const hubR = Math.max(3.5, rootR * 0.25);
  const rimW = Math.min(rootR * 0.27, Math.max(R * 0.095, toothH * 0.92));

  // Chamfered outer rim ring
  addChamferRing(gearNode, alloy, 0, 0, 0, rootR + 0.28, rimW, thickness, Math.min(0.65, thickness / 5));

  // Cached single involute tooth profile extruded to exact thickness
  const toothKey = `invTooth:${pitch.toFixed(2)},${thickness.toFixed(2)}`;
  const toothGeo = parent.ctx.cached(toothKey, () => {
    const shape = buildShapeOrPath(
      [
        [-toothH * 0.56, -pitch * 0.32],
        [toothH * 0.36, -pitch * 0.19],
        [toothH * 0.54, -pitch * 0.11],
        [toothH * 0.54, pitch * 0.11],
        [toothH * 0.36, pitch * 0.19],
        [-toothH * 0.56, pitch * 0.32],
      ],
      false,
    ) as THREE.Shape;
    return extrudeBeveled(shape, thickness, 0);
  });

  for (let i = 0; i < teeth; i++) {
    const angDeg = (360 * i) / teeth;
    const [tx, ty] = polar(rootR + toothH * 0.42, angDeg);
    gearNode.place(toothGeo, alloy, tx, ty, 0, angDeg);
  }

  // Spoked arms or solid recessed web
  if (spokes > 0 && rootR > 12) {
    for (let s = 0; s < spokes; s++) {
      const angDeg = (360 * s) / spokes;
      const [sx, sy] = polar(rootR * 0.51, angDeg);
      addBox(
        gearNode,
        alloy,
        sx,
        sy,
        0,
        rootR * 0.9,
        Math.max(2.2, R * (spokes > 6 ? 0.105 : 0.15)),
        thickness * 0.7,
        angDeg,
        Math.min(0.48, thickness * 0.08),
      );
      if (R > 32) {
        const [rx, ry] = polar(rootR * 0.84, angDeg);
        addRivet(gearNode, "gunmetal", rx, ry, thickness * 0.38, 1.35);
      }
    }
    addCylinder(gearNode, alloy, 0, 0, 0, hubR, thickness * 1.26, 0.45);
  } else {
    addCylinder(gearNode, alloy, 0, 0, 0, Math.max(2, rootR - rimW * 0.65), thickness * 0.72, 0.4);
  }

  if (rimRing && R > 34) {
    const accent = parent.ctx.rng.pick<AlloyKey>(["gunmetal", "machinedSteel", "agedBronze"]);
    addTorus(gearNode, accent, 0, 0, thickness * 0.44, Math.max(4, rootR - rimW + 0.4), 0.65);
  }

  const chosenHub: BearingStyle = hubStyle ?? (R > 42 ? "ruby" : R > 26 ? "domed" : "plain");
  const hubAlloy = parent.ctx.rng.pick<AlloyKey>(["titaniumSteel", "charcoalSteel", "germanSilver"]);
  addBearingHousing(gearNode, 0, 0, thickness * 0.56, Math.max(4.5, hubR * 0.9), hubAlloy, chosenHub);

  parent.ctx.metrics.gears++;
  return gearNode;
}

/** Static curved roller/oval-link chain (ideal for hanging counterweight chains & static tension chains). */
export function addStaticChainRun(
  node: AssemblyNode,
  alloy: AlloyKey,
  points: readonly (readonly [number, number, number])[],
  linkWidth = 3.2,
  linkPitch = 5.0,
  alternate = true,
  closed = false,
): void {
  const curve = new THREE.CatmullRomCurve3(
    points.map(([x, y, z]) => new THREE.Vector3(x, y, z)),
    closed,
  );
  curve.arcLengthDivisions = 400;
  const count = Math.max(3, Math.round(curve.getLength() / linkPitch));
  const linkKey = `chainLink:${linkWidth.toFixed(2)},${linkPitch.toFixed(2)}`;
  const linkGeo = node.ctx.cached(linkKey, () => {
    const loop = new THREE.CatmullRomCurve3(
      [
        [0, 0.7],
        [0.72, 0.54],
        [1, 0.17],
        [1, -0.17],
        [0.72, -0.54],
        [0, -0.7],
        [-0.72, -0.54],
        [-1, -0.17],
        [-1, 0.17],
        [-0.72, 0.54],
      ].map(([lx, ly]) => new THREE.Vector3(lx * linkWidth * 0.42, ly * linkPitch, 0)),
      true,
    );
    return new THREE.TubeGeometry(loop, 12, linkWidth * 0.115, 5, true);
  });

  for (let i = 0; i < count; i++) {
    const u = i / count;
    const pt = curve.getPointAt(u);
    const tan = curve.getTangentAt(u).normalize();
    const q = new THREE.Quaternion().setFromUnitVectors(Y_AXIS, tan);
    q.multiply(
      new THREE.Quaternion().setFromAxisAngle(
        Y_AXIS,
        alternate ? i * Math.PI * 0.5 : i * Math.PI * 0.5 + 0.34,
      ),
    );
    node.place(linkGeo, alloy, pt.x, pt.y, pt.z, q);
  }
  node.ctx.metrics.hangingChains++;
}

export interface AnimatedChainLoopHandle {
  readonly sprockets: AssemblyNode[];
  readonly radius: number;
  update(travelDistance: number): void;
  dispose(): void;
}

/**
 * True animated closed-loop roller chain wrapping N toothed sprockets in a plane at Z.
 * Each link moves continuously along exact circular wrap arcs & tangent runs!
 */
export function createAnimatedChainLoop(
  ctx: AssemblyContext,
  parent: AssemblyNode,
  verticesXY: readonly (readonly [number, number])[],
  z: number,
  sprocketRadius: number,
  linkPitch: number,
  linkWidth: number,
  material: THREE.MeshStandardMaterial,
  sprocketAlloy: AlloyKey = "antiqueBrass",
  shaftZ = -5.5,
  shaftLen = 11,
): AnimatedChainLoopHandle {
  const n = verticesXY.length;
  // Determine winding so wrap arcs curve outward around convex loop
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const [x0, y0] = verticesXY[i]!;
    const [x1, y1] = verticesXY[(i + 1) % n]!;
    area2 += x0 * y1 - x1 * y0;
  }
  const ordered = area2 < 0 ? [...verticesXY].reverse() : [...verticesXY];

  const edgeAngles = ordered.map(([x0, y0], idx) => {
    const [x1, y1] = ordered[(idx + 1) % n]!;
    return Math.atan2(y1 - y0, x1 - x0);
  });

  interface Segment {
    start: number;
    arc: boolean;
    x: number;
    y: number;
    angle: number;
  }

  const segments: Segment[] = [];
  const sprockets: AssemblyNode[] = [];
  let perimeter = 0;

  for (let i = 0; i < n; i++) {
    const [x0, y0] = ordered[i]!;
    const [x1, y1] = ordered[(i + 1) % n]!;
    const prevOutNormal = edgeAngles[(i + n - 1) % n]! - Math.PI * 0.5;
    const edgeAngle = edgeAngles[i]!;
    const rawCurrOutNormal = edgeAngle - Math.PI * 0.5;
    let sweep = (((rawCurrOutNormal - prevOutNormal) % TAU) + TAU) % TAU;
    if (sweep < 1e-4) sweep = 0;

    segments.push({ start: perimeter, arc: true, x: x0, y: y0, angle: prevOutNormal });
    perimeter += sprocketRadius * sweep;

    segments.push({
      start: perimeter,
      arc: false,
      x: x0 + sprocketRadius * Math.cos(rawCurrOutNormal),
      y: y0 + sprocketRadius * Math.sin(rawCurrOutNormal),
      angle: edgeAngle,
    });
    perimeter += Math.hypot(x1 - x0, y1 - y0);

    // Build genuine U-channel grooved toothed sprocket so 100% of chain links seat deep in the root channel (0.0mm float!)
    const sp = ctx.node(parent, x0, y0, z);
    addCylinder(sp, "gunmetal", 0, 0, shaftZ, 5.0, shaftLen, 0.9);
    // Recessed inner chain-bed root drum flush with link inner wall (sprocketRadius - 0.55)
    addChamferRing(sp, "charcoalSteel", 0, 0, 0, sprocketRadius - 0.55, 4.2, 4.4, 0.38);
    // Twin raised beveled side guide cheeks cradling the roller chain snugly on both sides
    addChamferRing(sp, sprocketAlloy, 0, 0, -2.5, sprocketRadius + 1.35, 4.4, 1.9, 0.36);
    addChamferRing(sp, "agedBronze", 0, 0, 2.5, sprocketRadius + 1.35, 3.8, 1.9, 0.36);
    // Sprocket engagement teeth meshing directly into the chain links
    const toothCount = Math.max(8, Math.round((TAU * sprocketRadius) / linkPitch));
    for (let t = 0; t < toothCount; t++) {
      const aDeg = (360 * t) / toothCount;
      const [tx, ty] = polar(sprocketRadius + 0.45, aDeg);
      addBox(sp, sprocketAlloy, tx, ty, 0, 3.6, 1.85, 2.5, aDeg, 0.32);
    }
    for (let k = 0; k < 5; k++) {
      const aDeg = k * 72;
      const [sx, sy] = polar((sprocketRadius - 2.0) * 0.5, aDeg);
      addBox(sp, "charcoalSteel", sx, sy, 0, (sprocketRadius - 2.0) * 0.88, 2.7, 2.6, aDeg, 0.32);
    }
    addBearingHousing(sp, 0, 0, 1.6, Math.max(6.5, sprocketRadius * 0.48), "titaniumSteel", "ruby");
    sprockets.push(sp);
  }

  const linkCount = Math.max(12, Math.round(perimeter / linkPitch) * 2);
  const actualPitch = perimeter / linkCount;
  const linkLoop = new THREE.CatmullRomCurve3(
    [
      [0, 0.68],
      [0.72, 0.54],
      [1, 0.2],
      [1, -0.2],
      [0.72, -0.54],
      [0, -0.68],
      [-0.72, -0.54],
      [-1, -0.2],
      [-1, 0.2],
      [-0.72, 0.54],
    ].map(([lx, ly]) => new THREE.Vector3(lx * linkWidth * 0.43, ly * actualPitch, 0)),
    true,
  );
  const linkGeo = new THREE.TubeGeometry(linkLoop, 14, linkWidth * 0.135, 6, true);
  const inst = new THREE.InstancedMesh(linkGeo, material, linkCount);
  inst.castShadow = true;
  inst.receiveShadow = true;
  inst.frustumCulled = false;
  inst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  parent.group.add(inst);

  const linkTriCount = linkGeo.index ? linkGeo.index.count / 3 : linkGeo.attributes.position!.count / 3;
  ctx.metrics.triangles += Math.round(linkTriCount * linkCount);
  ctx.metrics.drawCalls += 1;
  ctx.metrics.closedChains += 1;

  const dummy = new THREE.Object3D();

  function update(travelDistance: number): void {
    const sprocketRad = travelDistance / sprocketRadius;
    for (const sp of sprockets) {
      sp.group.rotation.z = sprocketRad;
    }

    for (let i = 0; i < linkCount; i++) {
      const s = (((i * actualPitch + travelDistance) % perimeter) + perimeter) % perimeter;
      let segIdx = segments.length - 1;
      while (segIdx > 0 && s < segments[segIdx]!.start) {
        segIdx--;
      }
      const seg = segments[segIdx]!;
      const local = s - seg.start;
      let px = seg.x;
      let py = seg.y;
      let tangentAngle = seg.angle;

      if (seg.arc) {
        const theta = seg.angle + local / sprocketRadius;
        px += sprocketRadius * Math.cos(theta);
        py += sprocketRadius * Math.sin(theta);
        tangentAngle = theta + Math.PI * 0.5;
      } else {
        px += local * Math.cos(seg.angle);
        py += local * Math.sin(seg.angle);
      }

      dummy.position.set(px, py, z);
      dummy.rotation.set(0, (i % 2) * Math.PI * 0.5 + 0.34, tangentAngle - Math.PI * 0.5, "ZXY");
      dummy.updateMatrix();
      inst.setMatrixAt(i, dummy.matrix);
    }
    inst.instanceMatrix.needsUpdate = true;
  }

  update(0);

  return {
    sprockets,
    radius: sprocketRadius,
    update,
    dispose() {
      linkGeo.dispose();
    },
  };
}
