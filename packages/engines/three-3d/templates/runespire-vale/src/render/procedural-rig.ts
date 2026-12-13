/**
 * Runespire Vale (圣符峡谷) — Procedural SkinnedMesh Rig Builder & Chiaroscuro Shader
 *
 * Implements the geometry + skinning pipeline from the mechanics spec:
 * - Primitives: joint, loft, sweep, ball, plate, drape (dual-bone cloth), gem
 * - Custom vertex attributes: position, normal, color, glimmer, polish, skinIndex, skinWeight
 * - Analytic smooth normal blend + vertical hemisphere gradient bake
 * - 64x64x96 voxel-occupancy vertex AO (`bakeVoxelAO`)
 * - Dark-epic chiaroscuro high-contrast Fresnel rim-lit metallic & cloth material
 */

import * as THREE from "three";

export interface BoneDef {
  readonly name: string;
  readonly parentIndex: number;
  readonly originX: number;
  readonly originY: number;
  readonly originZ: number;
}

export interface LoftRing {
  readonly y: number;
  readonly rx: number;
  readonly rz?: number;
  readonly dz?: number;
  readonly dx?: number;
  readonly color?: string;
}

export interface SweepPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly r: number;
  readonly color?: string;
  readonly glimmer?: number;
}

export interface DrapeRow {
  readonly y: number;
  readonly z: number;
  readonly halfWidth: number;
  readonly curveZ: number;
  readonly hemWeight: number;
  readonly color: string;
  readonly glimmer?: number;
}

export interface BuiltRigBlueprint {
  readonly geometry: THREE.BufferGeometry;
  readonly boneDefs: readonly BoneDef[];
  readonly boundingRadius: number;
  readonly defaultRimHex: string;
}

export interface ChiaroscuroMaterialUniforms {
  readonly uRimTint: THREE.IUniform<THREE.Color>;
  readonly uHitFlash: THREE.IUniform<number>;
  readonly uRimStrength: THREE.IUniform<number>;
}

export interface ChiaroscuroCharacterMaterial extends THREE.MeshPhongMaterial {
  readonly heroUniforms: ChiaroscuroMaterialUniforms;
}

export interface InstantiatedRig {
  readonly root: THREE.Group;
  readonly mesh: THREE.SkinnedMesh;
  readonly skeleton: THREE.Skeleton;
  readonly bones: Readonly<Record<string, THREE.Bone>>;
  readonly boneRestQuats: Readonly<Record<string, THREE.Quaternion>>;
  readonly boneRestPos: Readonly<Record<string, THREE.Vector3>>;
  readonly material: ChiaroscuroCharacterMaterial;
  dispose(): void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

const tmpColor = new THREE.Color();

export class ProceduralRigBuilder {
  private readonly boneDefs: BoneDef[] = [];
  private readonly boneIndexByName = new Map<string, number>();
  private activeBone = 0;
  private activePolish = 0.25;
  private readonly hipY: number;

  private readonly positions: number[] = [];
  private readonly normals: number[] = [];
  private readonly colors: number[] = [];
  private readonly glimmers: number[] = [];
  private readonly polishes: number[] = [];
  private readonly skinIndices: number[] = [];
  private readonly skinWeights: number[] = [];

  constructor(hipY = 1.19) {
    this.hipY = hipY;
  }

  public joint(name: string, parentName: string | null, x: number, y: number, z: number): number {
    const parentIndex = parentName === null ? -1 : (this.boneIndexByName.get(parentName) ?? -1);
    const idx = this.boneDefs.length;
    this.boneDefs.push({ name, parentIndex, originX: x, originY: y, originZ: z });
    this.boneIndexByName.set(name, idx);
    this.activeBone = idx;
    return idx;
  }

  public useBone(name: string): number {
    const idx = this.boneIndexByName.get(name);
    if (idx !== undefined) {
      this.activeBone = idx;
      return idx;
    }
    return this.activeBone;
  }

  public getBoneIndex(name: string): number {
    return this.boneIndexByName.get(name) ?? 0;
  }

  public setPolish(polish: number): void {
    this.activePolish = clamp(polish, 0, 1);
  }

  private pushTri(
    ax: number,
    ay: number,
    az: number,
    anx: number,
    any: number,
    anz: number,
    bx: number,
    by: number,
    bz: number,
    bnx: number,
    bny: number,
    bnz: number,
    cx: number,
    cy: number,
    cz: number,
    cnx: number,
    cny: number,
    cnz: number,
    colorHex: string,
    glimmer: number,
    boneA: number,
    wA: number,
    boneB = 0,
    wB = 0,
    boneA2 = boneA,
    wA2 = wA,
    boneB2 = boneB,
    wB2 = wB,
    boneA3 = boneA,
    wA3 = wA,
    boneB3 = boneB,
    wB3 = wB,
  ): void {
    // Compute face normal for smooth-normal blend (0.83 analytic + 0.17 face)
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    let fx = uy * vz - uz * vy;
    let fy = uz * vx - ux * vz;
    let fz = ux * vy - uy * vx;
    const fl = Math.hypot(fx, fy, fz) || 1;
    fx /= fl;
    fy /= fl;
    fz /= fl;

    tmpColor.set(colorHex);
    const cr = tmpColor.r;
    const cg = tmpColor.g;
    const cb = tmpColor.b;
    const pol = this.activePolish;

    const emitVert = (
      x: number,
      y: number,
      z: number,
      nx: number,
      ny: number,
      nz: number,
      b0: number,
      wt0: number,
      b1: number,
      wt1: number,
    ): void => {
      let sx = fx * 0.17 + nx * 0.83;
      let sy = fy * 0.17 + ny * 0.83;
      let sz = fz * 0.17 + nz * 0.83;
      const sl = Math.hypot(sx, sy, sz) || 1;
      sx /= sl;
      sy /= sl;
      sz /= sl;

      const p = clamp(y / Math.max(0.4, this.hipY * 1.91), 0, 1);
      const shade = glimmer > 0.5 ? 1.0 : (0.827 + 0.173 * sy) * (0.63 + 0.37 * p);

      this.positions.push(x, y, z);
      this.normals.push(sx, sy, sz);
      this.colors.push(cr * shade, cg * shade, cb * shade);
      this.glimmers.push(glimmer);
      this.polishes.push(pol);
      this.skinIndices.push(b0, b1, 0, 0);
      this.skinWeights.push(wt0, wt1, 0, 0);
    };

    emitVert(ax, ay, az, anx, any, anz, boneA, wA, boneB, wB);
    emitVert(bx, by, bz, bnx, bny, bnz, boneA2, wA2, boneB2, wB2);
    emitVert(cx, cy, cz, cnx, cny, cnz, boneA3, wA3, boneB3, wB3);
  }

  /**
   * Stacks elliptical cross-section rings with top & bottom end caps.
   */
  public loft(
    cx: number,
    cz: number,
    rings: readonly LoftRing[],
    defaultColor: string,
    segs = 8,
    glimmer = 0,
    rotOffset = 0,
  ): void {
    if (rings.length < 2) return;
    const b = this.activeBone;

    const ringPts: Array<Array<{ x: number; y: number; z: number; nx: number; nz: number; col: string }>> = [];
    for (let r = 0; r < rings.length; r++) {
      const ring = rings[r]!;
      const rx = Math.max(0.004, ring.rx);
      const rz = Math.max(0.004, ring.rz ?? ring.rx);
      const ox = cx + (ring.dx ?? 0);
      const oz = cz + (ring.dz ?? 0);
      const col = ring.color ?? defaultColor;
      const pts: Array<{ x: number; y: number; z: number; nx: number; nz: number; col: string }> = [];
      for (let s = 0; s < segs; s++) {
        const a = rotOffset + (s / segs) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        pts.push({
          x: ox + ca * rx,
          y: ring.y,
          z: oz + sa * rz,
          nx: ca / rx,
          nz: sa / rz,
          col,
        });
      }
      ringPts.push(pts);
    }

    for (let r = 0; r < rings.length - 1; r++) {
      const rowA = ringPts[r]!;
      const rowB = ringPts[r + 1]!;
      for (let s = 0; s < segs; s++) {
        const sNext = (s + 1) % segs;
        const p0 = rowA[s]!;
        const p1 = rowA[sNext]!;
        const p2 = rowB[sNext]!;
        const p3 = rowB[s]!;
        const col = p3.col;
        const n0l = Math.hypot(p0.nx, p0.nz) || 1;
        const n1l = Math.hypot(p1.nx, p1.nz) || 1;
        const n2l = Math.hypot(p2.nx, p2.nz) || 1;
        const n3l = Math.hypot(p3.nx, p3.nz) || 1;

        this.pushTri(
          p0.x, p0.y, p0.z, p0.nx / n0l, 0, p0.nz / n0l,
          p1.x, p1.y, p1.z, p1.nx / n1l, 0, p1.nz / n1l,
          p2.x, p2.y, p2.z, p2.nx / n2l, 0, p2.nz / n2l,
          col, glimmer, b, 1,
        );
        this.pushTri(
          p0.x, p0.y, p0.z, p0.nx / n0l, 0, p0.nz / n0l,
          p2.x, p2.y, p2.z, p2.nx / n2l, 0, p2.nz / n2l,
          p3.x, p3.y, p3.z, p3.nx / n3l, 0, p3.nz / n3l,
          col, glimmer, b, 1,
        );
      }
    }

    // Bottom & top caps
    const botRing = rings[0]!;
    const botPts = ringPts[0]!;
    const botCx = cx + (botRing.dx ?? 0);
    const botCz = cz + (botRing.dz ?? 0);
    for (let s = 0; s < segs; s++) {
      const p0 = botPts[s]!;
      const p1 = botPts[(s + 1) % segs]!;
      this.pushTri(
        botCx, botRing.y, botCz, 0, -1, 0,
        p1.x, p1.y, p1.z, 0, -1, 0,
        p0.x, p0.y, p0.z, 0, -1, 0,
        p0.col, glimmer, b, 1,
      );
    }

    const topRing = rings[rings.length - 1]!;
    const topPts = ringPts[rings.length - 1]!;
    const topCx = cx + (topRing.dx ?? 0);
    const topCz = cz + (topRing.dz ?? 0);
    for (let s = 0; s < segs; s++) {
      const p0 = topPts[s]!;
      const p1 = topPts[(s + 1) % segs]!;
      this.pushTri(
        topCx, topRing.y, topCz, 0, 1, 0,
        p0.x, p0.y, p0.z, 0, 1, 0,
        p1.x, p1.y, p1.z, 0, 1, 0,
        p0.col, glimmer, b, 1,
      );
    }
  }

  /**
   * Parallel-transport tube sweep along a 3D polyline (weapons, antlers, horns, staves, bows).
   */
  public sweep(
    points: readonly SweepPoint[],
    defaultColor: string,
    segs = 6,
    defaultGlimmer = 0,
  ): void {
    if (points.length < 2) return;
    const b = this.activeBone;

    const tangents: THREE.Vector3[] = [];
    for (let i = 0; i < points.length; i++) {
      const prev = points[Math.max(0, i - 1)]!;
      const next = points[Math.min(points.length - 1, i + 1)]!;
      const t = new THREE.Vector3(next.x - prev.x, next.y - prev.y, next.z - prev.z);
      if (t.lengthSq() < 1e-8) t.set(0, 1, 0);
      else t.normalize();
      tangents.push(t);
    }

    const t0 = tangents[0]!;
    const upRef = Math.abs(t0.y) > 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    const right = new THREE.Vector3().crossVectors(upRef, t0).normalize();
    const binorm = new THREE.Vector3();

    const rings: Array<Array<{ x: number; y: number; z: number; nx: number; ny: number; nz: number }>> = [];
    for (let i = 0; i < points.length; i++) {
      const pt = points[i]!;
      const t = tangents[i]!;
      // Parallel transport right frame
      const dot = right.dot(t);
      right.addScaledVector(t, -dot);
      if (right.lengthSq() < 1e-6) {
        right.set(1, 0, 0).addScaledVector(t, -t.x);
      }
      right.normalize();
      binorm.crossVectors(t, right).normalize();

      const ring: Array<{ x: number; y: number; z: number; nx: number; ny: number; nz: number }> = [];
      for (let s = 0; s < segs; s++) {
        const a = (s / segs) * Math.PI * 2;
        const ca = Math.cos(a);
        const sa = Math.sin(a);
        const nx = right.x * ca + binorm.x * sa;
        const ny = right.y * ca + binorm.y * sa;
        const nz = right.z * ca + binorm.z * sa;
        ring.push({
          x: pt.x + nx * pt.r,
          y: pt.y + ny * pt.r,
          z: pt.z + nz * pt.r,
          nx,
          ny,
          nz,
        });
      }
      rings.push(ring);
    }

    for (let i = 0; i < points.length - 1; i++) {
      const rA = rings[i]!;
      const rB = rings[i + 1]!;
      const col = points[i + 1]!.color ?? points[i]!.color ?? defaultColor;
      const gl = points[i + 1]!.glimmer ?? points[i]!.glimmer ?? defaultGlimmer;
      for (let s = 0; s < segs; s++) {
        const sn = (s + 1) % segs;
        const p0 = rA[s]!;
        const p1 = rA[sn]!;
        const p2 = rB[sn]!;
        const p3 = rB[s]!;
        this.pushTri(
          p0.x, p0.y, p0.z, p0.nx, p0.ny, p0.nz,
          p1.x, p1.y, p1.z, p1.nx, p1.ny, p1.nz,
          p2.x, p2.y, p2.z, p2.nx, p2.ny, p2.nz,
          col, gl, b, 1,
        );
        this.pushTri(
          p0.x, p0.y, p0.z, p0.nx, p0.ny, p0.nz,
          p2.x, p2.y, p2.z, p2.nx, p2.ny, p2.nz,
          p3.x, p3.y, p3.z, p3.nx, p3.ny, p3.nz,
          col, gl, b, 1,
        );
      }
    }
  }

  /**
   * Smooth UV ellipsoid with analytic surface normals.
   */
  public ball(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    color: string,
    segs = 8,
    glimmer = 0,
  ): void {
    const b = this.activeBone;
    const stacks = Math.max(4, Math.floor(segs * 0.75));
    for (let st = 0; st < stacks; st++) {
      const phi0 = (st / stacks) * Math.PI;
      const phi1 = ((st + 1) / stacks) * Math.PI;
      const sin0 = Math.sin(phi0);
      const cos0 = Math.cos(phi0);
      const sin1 = Math.sin(phi1);
      const cos1 = Math.cos(phi1);

      for (let sl = 0; sl < segs; sl++) {
        const th0 = (sl / segs) * Math.PI * 2;
        const th1 = ((sl + 1) / segs) * Math.PI * 2;
        const c0 = Math.cos(th0);
        const s0 = Math.sin(th0);
        const c1 = Math.cos(th1);
        const s1 = Math.sin(th1);

        const p00 = [cx + rx * sin0 * c0, cy + ry * cos0, cz + rz * sin0 * s0, sin0 * c0, cos0, sin0 * s0] as const;
        const p01 = [cx + rx * sin0 * c1, cy + ry * cos0, cz + rz * sin0 * s1, sin0 * c1, cos0, sin0 * s1] as const;
        const p11 = [cx + rx * sin1 * c1, cy + ry * cos1, cz + rz * sin1 * s1, sin1 * c1, cos1, sin1 * s1] as const;
        const p10 = [cx + rx * sin1 * c0, cy + ry * cos1, cz + rz * sin1 * s0, sin1 * c0, cos1, sin1 * s0] as const;

        if (st > 0) {
          this.pushTri(
            p00[0], p00[1], p00[2], p00[3], p00[4], p00[5],
            p10[0], p10[1], p10[2], p10[3], p10[4], p10[5],
            p01[0], p01[1], p01[2], p01[3], p01[4], p01[5],
            color, glimmer, b, 1,
          );
        }
        if (st < stacks - 1) {
          this.pushTri(
            p01[0], p01[1], p01[2], p01[3], p01[4], p01[5],
            p10[0], p10[1], p10[2], p10[3], p10[4], p10[5],
            p11[0], p11[1], p11[2], p11[3], p11[4], p11[5],
            color, glimmer, b, 1,
          );
        }
      }
    }
  }

  /**
   * Beveled 2.5D armor plate, kite shield, axe head, or blade extrusion.
   * Polygon vertices are in the XY plane around (0,0) shifted by (offsetX, offsetY, zCenter).
   */
  public plate(
    poly2D: readonly (readonly [number, number])[],
    zCenter: number,
    thickness: number,
    faceCol: string,
    bevelCol: string,
    glimmer = 0,
    offsetX = 0,
    offsetY = 0,
  ): void {
    const n = poly2D.length;
    if (n < 3) return;
    const b = this.activeBone;

    let avgX = 0;
    let avgY = 0;
    for (let i = 0; i < n; i++) {
      avgX += poly2D[i]![0];
      avgY += poly2D[i]![1];
    }
    avgX = offsetX + avgX / n;
    avgY = offsetY + avgY / n;

    const halfT = thickness * 0.5;
    const frontPeak = zCenter + thickness * 0.85;
    const backPeak = zCenter - thickness * 0.85;

    for (let i = 0; i < n; i++) {
      const a = poly2D[i]!;
      const c = poly2D[(i + 1) % n]!;
      const ax = offsetX + a[0];
      const ay = offsetY + a[1];
      const cx = offsetX + c[0];
      const cy = offsetY + c[1];

      // Front pyramid face
      this.pushTri(
        avgX, avgY, frontPeak, 0, 0, 1,
        ax, ay, zCenter + halfT, 0, 0, 1,
        cx, cy, zCenter + halfT, 0, 0, 1,
        faceCol, glimmer, b, 1,
      );
      // Back pyramid face
      this.pushTri(
        avgX, avgY, backPeak, 0, 0, -1,
        cx, cy, zCenter - halfT, 0, 0, -1,
        ax, ay, zCenter - halfT, 0, 0, -1,
        faceCol, glimmer, b, 1,
      );
      // Bevel side edge
      const ex = cy - ay;
      const ey = -(cx - ax);
      const el = Math.hypot(ex, ey) || 1;
      const enx = ex / el;
      const eny = ey / el;
      this.pushTri(
        ax, ay, zCenter + halfT, enx, eny, 0,
        ax, ay, zCenter - halfT, enx, eny, 0,
        cx, cy, zCenter - halfT, enx, eny, 0,
        bevelCol, glimmer, b, 1,
      );
      this.pushTri(
        ax, ay, zCenter + halfT, enx, eny, 0,
        cx, cy, zCenter - halfT, enx, eny, 0,
        cx, cy, zCenter + halfT, enx, eny, 0,
        bevelCol, glimmer, b, 1,
      );
    }
  }

  /**
   * Double-sided skinned cape / robe / cloak drape blending between activeBone (chest)
   * and secondaryBoneIdx (hem) with sinusoidal cloth pleating.
   */
  public drape(rows: readonly DrapeRow[], secondaryBoneIdx: number, cols = 8): void {
    if (rows.length < 2) return;
    const primary = this.activeBone;

    const grid: Array<Array<{ x: number; y: number; z: number; w: number; col: string; gl: number }>> = [];
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r]!;
      const pts: Array<{ x: number; y: number; z: number; w: number; col: string; gl: number }> = [];
      for (let c = 0; c <= cols; c++) {
        const u = (c / cols) * 2 - 1; // -1..1
        const pleat = 0.04 * Math.cos(3 * Math.PI * u) * row.hemWeight;
        const x = u * row.halfWidth;
        const z = row.z + row.curveZ * (1 - u * u) + pleat;
        pts.push({
          x,
          y: row.y,
          z,
          w: clamp(row.hemWeight, 0, 1),
          col: row.color,
          gl: row.glimmer ?? 0,
        });
      }
      grid.push(pts);
    }

    for (let r = 0; r < rows.length - 1; r++) {
      const gA = grid[r]!;
      const gB = grid[r + 1]!;
      for (let c = 0; c < cols; c++) {
        const p0 = gA[c]!;
        const p1 = gA[c + 1]!;
        const p2 = gB[c + 1]!;
        const p3 = gB[c]!;

        // Outer face
        this.pushTri(
          p0.x, p0.y, p0.z, 0, 0.1, -1,
          p1.x, p1.y, p1.z, 0, 0.1, -1,
          p2.x, p2.y, p2.z, 0, 0.1, -1,
          p3.col, p3.gl,
          primary, 1 - p0.w, secondaryBoneIdx, p0.w,
          primary, 1 - p1.w, secondaryBoneIdx, p1.w,
          primary, 1 - p2.w, secondaryBoneIdx, p2.w,
        );
        this.pushTri(
          p0.x, p0.y, p0.z, 0, 0.1, -1,
          p2.x, p2.y, p2.z, 0, 0.1, -1,
          p3.x, p3.y, p3.z, 0, 0.1, -1,
          p3.col, p3.gl,
          primary, 1 - p0.w, secondaryBoneIdx, p0.w,
          primary, 1 - p2.w, secondaryBoneIdx, p2.w,
          primary, 1 - p3.w, secondaryBoneIdx, p3.w,
        );

        // Inner lining face
        this.pushTri(
          p0.x, p0.y, p0.z, 0, -0.1, 1,
          p2.x, p2.y, p2.z, 0, -0.1, 1,
          p1.x, p1.y, p1.z, 0, -0.1, 1,
          p0.col, p0.gl * 0.6,
          primary, 1 - p0.w, secondaryBoneIdx, p0.w,
          primary, 1 - p2.w, secondaryBoneIdx, p2.w,
          primary, 1 - p1.w, secondaryBoneIdx, p1.w,
        );
        this.pushTri(
          p0.x, p0.y, p0.z, 0, -0.1, 1,
          p3.x, p3.y, p3.z, 0, -0.1, 1,
          p2.x, p2.y, p2.z, 0, -0.1, 1,
          p0.col, p0.gl * 0.6,
          primary, 1 - p0.w, secondaryBoneIdx, p0.w,
          primary, 1 - p3.w, secondaryBoneIdx, p3.w,
          primary, 1 - p2.w, secondaryBoneIdx, p2.w,
        );
      }
    }
  }

  /**
   * 5-sided faceted bipyramid arcane crystal gem.
   */
  public gem(
    cx: number,
    cy: number,
    cz: number,
    rx: number,
    ry: number,
    rz: number,
    color: string,
    glimmer = 0.72,
  ): void {
    this.loft(
      cx,
      cz,
      [
        { y: cy - ry, rx: 0.005, rz: 0.005 },
        { y: cy, rx, rz },
        { y: cy + ry, rx: 0.005, rz: 0.005 },
      ],
      color,
      5,
      glimmer,
    );
  }

  /**
   * 64x64x96 bit-occupancy voxel ambient occlusion bake along vertex normals.
   */
  private bakeVoxelAO(): void {
    const W = 64;
    const H = 96;
    const scale = 14; // voxels per meter
    const halfW = W * 0.5;
    const occ = new Uint8Array(W * W * H);

    const mark = (x: number, y: number, z: number): void => {
      const ix = Math.floor(x * scale + halfW);
      const iy = Math.floor(y * scale);
      const iz = Math.floor(z * scale + halfW);
      if (ix >= 0 && ix < W && iy >= 0 && iy < H && iz >= 0 && iz < W) {
        occ[(iy * W + iz) * W + ix] = 1;
      }
    };

    const vertCount = this.positions.length / 3;
    for (let i = 0; i < vertCount; i += 3) {
      const ax = this.positions[i * 3]!;
      const ay = this.positions[i * 3 + 1]!;
      const az = this.positions[i * 3 + 2]!;
      const bx = this.positions[(i + 1) * 3]!;
      const by = this.positions[(i + 1) * 3 + 1]!;
      const bz = this.positions[(i + 1) * 3 + 2]!;
      const cx = this.positions[(i + 2) * 3]!;
      const cy = this.positions[(i + 2) * 3 + 1]!;
      const cz = this.positions[(i + 2) * 3 + 2]!;

      mark(ax, ay, az);
      mark(bx, by, bz);
      mark(cx, cy, cz);
      mark((ax + bx) * 0.5, (ay + by) * 0.5, (az + bz) * 0.5);
      mark((bx + cx) * 0.5, (by + cy) * 0.5, (bz + cz) * 0.5);
      mark((cx + ax) * 0.5, (cy + ay) * 0.5, (cz + az) * 0.5);
    }

    const sample = (ix: number, iy: number, iz: number): number => {
      if (ix < 0 || ix >= W || iy < 0 || iy >= H || iz < 0 || iz >= W) return 0;
      return occ[(iy * W + iz) * W + ix]!;
    };

    const steps: readonly number[] = [1.25, 2.5, 3.75];
    for (let i = 0; i < vertCount; i++) {
      if (this.glimmers[i]! > 0.3) continue;
      const vx = this.positions[i * 3]! * scale + halfW;
      const vy = this.positions[i * 3 + 1]! * scale;
      const vz = this.positions[i * 3 + 2]! * scale + halfW;
      const nx = this.normals[i * 3]!;
      const ny = this.normals[i * 3 + 1]!;
      const nz = this.normals[i * 3 + 2]!;

      let ao = 0;
      for (let s = 0; s < steps.length; s++) {
        const u = steps[s]!;
        const ix = Math.round(vx + nx * u);
        const iy = Math.round(vy + ny * u);
        const iz = Math.round(vz + nz * u);
        const hit =
          sample(ix, iy, iz) +
          sample(ix + 1, iy, iz) +
          sample(ix - 1, iy, iz) +
          sample(ix, iy + 1, iz) +
          sample(ix, iy - 1, iz) +
          sample(ix, iy, iz + 1) +
          sample(ix, iy, iz - 1);
        ao += hit / (2 + u);
      }
      const dark = Math.min(0.56, 0.132 * ao);
      // Cool dark-obsidian crease shadow tint
      this.colors[i * 3] = this.colors[i * 3]! * (1 - dark);
      this.colors[i * 3 + 1] = this.colors[i * 3 + 1]! * (1 - 0.94 * dark);
      this.colors[i * 3 + 2] = this.colors[i * 3 + 2]! * (1 - 0.78 * dark);
    }
  }

  public build(defaultRimHex: string): BuiltRigBlueprint {
    if (this.boneDefs.length === 0) {
      this.joint("root", null, 0, 0, 0);
    }
    this.bakeVoxelAO();

    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.Float32BufferAttribute(this.positions, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(this.normals, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(this.colors, 3));
    geo.setAttribute("glimmer", new THREE.Float32BufferAttribute(this.glimmers, 1));
    geo.setAttribute("polish", new THREE.Float32BufferAttribute(this.polishes, 1));
    geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(this.skinIndices, 4));
    geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(this.skinWeights, 4));
    geo.computeBoundingSphere();

    return {
      geometry: geo,
      boneDefs: [...this.boneDefs],
      boundingRadius: geo.boundingSphere?.radius ?? 1.6,
      defaultRimHex,
    };
  }
}

/**
 * High-contrast dark-epic rim-lit metallic & cloth material (WebGL2 & SwiftShader safe).
 */
export function createHeroChiaroscuroMaterial(
  rimHex: string,
  rimStrength = 0.78,
): ChiaroscuroCharacterMaterial {
  const mat = new THREE.MeshPhongMaterial({
    vertexColors: true,
    shininess: 32,
    specular: new THREE.Color("#2a2620"),
    transparent: false,
    opacity: 1,
  }) as ChiaroscuroCharacterMaterial;

  const heroUniforms: ChiaroscuroMaterialUniforms = {
    uRimTint: { value: new THREE.Color(rimHex) },
    uHitFlash: { value: 0 },
    uRimStrength: { value: rimStrength },
  };
  Object.defineProperty(mat, "heroUniforms", { value: heroUniforms, enumerable: true });

  mat.customProgramCacheKey = () => "runespire-chiaroscuro-rig-v1";
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uRimTint = heroUniforms.uRimTint;
    shader.uniforms.uHitFlash = heroUniforms.uHitFlash;
    shader.uniforms.uRimStrength = heroUniforms.uRimStrength;

    shader.vertexShader = shader.vertexShader
      .replace(
        "#include <common>",
        `#include <common>
attribute float glimmer;
attribute float polish;
varying float vGlimmer;
varying float vPolish;`,
      )
      .replace(
        "#include <begin_vertex>",
        `#include <begin_vertex>
vGlimmer = glimmer;
vPolish = polish;`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        "#include <common>",
        `#include <common>
uniform vec3 uRimTint;
uniform float uHitFlash;
uniform float uRimStrength;
varying float vGlimmer;
varying float vPolish;`,
      )
      .replace(
        "#include <dithering_fragment>",
        `vec3 nView = normalize(vNormal);
vec3 vDir = normalize(vViewPosition);
float ndv = clamp(dot(nView, vDir), 0.0, 1.0);
float rim = pow(1.0 - ndv, 2.15);
#ifdef USE_COLOR
vec3 baseCol = vColor.rgb;
#else
vec3 baseCol = diffuseColor.rgb;
#endif
vec3 halfVec = normalize(vDir + normalize(vec3(0.45, 0.72, 0.52)));
float specPow = mix(14.0, 56.0, clamp(vPolish, 0.0, 1.0));
float specAmt = pow(max(dot(nView, halfVec), 0.0), specPow) * (0.04 + 0.52 * vPolish);
vec3 rimGlow = rim * uRimStrength * (uRimTint * 0.62 + baseCol * 0.44);
vec3 emissiveLift = baseCol * (0.075 + vGlimmer * 0.92);
vec3 lit = gl_FragColor.rgb + rimGlow + emissiveLift + vec3(1.0, 0.93, 0.80) * specAmt;
float peak = max(lit.r, max(lit.g, lit.b));
if (peak > 0.90) {
  lit *= (0.90 + (peak - 0.90) * 0.35) / peak;
}
lit = mix(lit, vec3(1.0, 0.95, 0.86), clamp(uHitFlash, 0.0, 1.0) * 0.74);
gl_FragColor.rgb = lit;
#include <dithering_fragment>`,
      );
  };

  return mat;
}

/**
 * Instantiates a fresh SkinnedMesh + Skeleton instance from a shared BuiltRigBlueprint.
 */
export function instantiateRig(
  blueprint: BuiltRigBlueprint,
  rimHexOverride?: string,
  enableShadow = true,
): InstantiatedRig {
  const root = new THREE.Group();
  const boneArray: THREE.Bone[] = [];
  const boneMap: Record<string, THREE.Bone> = {};
  const restQuats: Record<string, THREE.Quaternion> = {};
  const restPos: Record<string, THREE.Vector3> = {};

  for (let i = 0; i < blueprint.boneDefs.length; i++) {
    const def = blueprint.boneDefs[i]!;
    const bone = new THREE.Bone();
    bone.name = def.name;
    if (def.parentIndex >= 0) {
      const parentDef = blueprint.boneDefs[def.parentIndex]!;
      bone.position.set(
        def.originX - parentDef.originX,
        def.originY - parentDef.originY,
        def.originZ - parentDef.originZ,
      );
      boneArray[def.parentIndex]!.add(bone);
    } else {
      bone.position.set(def.originX, def.originY, def.originZ);
    }
    boneArray.push(bone);
    boneMap[def.name] = bone;
    restQuats[def.name] = bone.quaternion.clone();
    restPos[def.name] = bone.position.clone();
  }

  const material = createHeroChiaroscuroMaterial(rimHexOverride ?? blueprint.defaultRimHex, 0.8);
  const mesh = new THREE.SkinnedMesh(blueprint.geometry, material);
  mesh.castShadow = enableShadow;
  mesh.receiveShadow = false;
  mesh.frustumCulled = false;

  if (boneArray.length > 0) {
    mesh.add(boneArray[0]!);
  }
  const skeleton = new THREE.Skeleton(boneArray);
  mesh.bind(skeleton);
  root.add(mesh);

  return {
    root,
    mesh,
    skeleton,
    bones: boneMap,
    boneRestQuats: restQuats,
    boneRestPos: restPos,
    material,
    dispose(): void {
      skeleton.dispose();
      material.dispose();
    },
  };
}
