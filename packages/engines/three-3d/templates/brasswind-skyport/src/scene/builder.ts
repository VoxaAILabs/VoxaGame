import * as THREE from "three";

export const PI = Math.PI;
export const TAU = PI * 2;

export const PALETTE = {
  ink: 0x1a1518,
  rail: 0x322b35,
  night: 0x1f3548,
  steel: 0x4b5c69,
  pewter: 0x899599,
  slate: 0x4b4a62,
  limestone: 0xefe6d2,
  cream: 0xf7e7c8,
  sandstone: 0xe6cfa8,
  peach: 0xeab494,
  terracotta: 0xc93b28,
  vermilion: 0xdf4b2a,
  ruby: 0xa42426,
  wine: 0x763231,
  brass: 0xe89d24,
  gold: 0xffc656,
  copper: 0xc46b38,
  bronze: 0x7d4932,
  verdigris: 0x2f8b8a,
  jade: 0x216863,
  aqua: 0x6dc7bd,
  cerulean: 0x2c6f94,
  marine: 0x28516d,
  glass: 0x22414f,
  amber: 0xffb63e,
  warmGlow: 0xffda78,
  hotGlow: 0xfff0b2,
  wood: 0x8f5439,
  mahogany: 0x6b3828,
  foliage: 0x4f7c46,
  olive: 0x769844,
  sage: 0x3b6c54,
  white: 0xffffff,
  cloudWarm: 0xfff4de,
} as const;

export type PaintStyle = readonly [color: number, cell: number, repeatU: number, repeatV: number, classMode: number];

export function paint(color: number, cell = 0, u = 1, v = 1, classMode = 0): PaintStyle {
  return [color, cell, u, v, classMode];
}

export function glow(color: number, intensity = 0.85, cell = 0, u = 1, v = 1): PaintStyle {
  return [color, cell, u, v, intensity];
}

export interface JointEntry {
  parent: number;
  rest: THREE.Matrix4;
  world: THREE.Matrix4;
  obj: THREE.Object3D;
  animate: (obj: THREE.Object3D, t: number) => void;
}

interface BatchBucket {
  shape: THREE.BufferGeometry;
  matrices: number[];
  colors: number[];
  styles: number[];
  isMoving: boolean;
}

const UP = new THREE.Vector3(0, 1, 0);
const TMP_EULER = new THREE.Euler(0, 0, 0, "YXZ");
const TMP_QUAT = new THREE.Quaternion();
const TMP_SCALE = new THREE.Vector3();

/**
 * Deterministic seeded PRNG + instanced geometry & GPU pose-atlas builder.
 * Mirrors & extends the ultra-high-density instancing technique to 3D gameplay worlds.
 */
export class WorldBuilder {
  private rngState = 20261219;
  private readonly shapes = new Map<string, THREE.BufferGeometry>();
  private readonly batches = new Map<string, BatchBucket>();
  private readonly cube = new THREE.BoxGeometry(1, 1, 1);
  private readonly plane = new THREE.PlaneGeometry(1, 1);

  public readonly maxJoints = 4096;
  public readonly poseData = new Float32Array(4 * 4096 * 4);
  public readonly poseMap: THREE.DataTexture;
  public readonly joints: JointEntry[] = [];

  private frame = new THREE.Matrix4();
  private currentBone = 0;
  public district = 0;
  public pieceCount = 0;

  constructor(seed = 20261219) {
    this.rngState = seed >>> 0;
    this.poseMap = new THREE.DataTexture(this.poseData, 4, this.maxJoints, THREE.RGBAFormat, THREE.FloatType);
    this.poseMap.minFilter = THREE.NearestFilter;
    this.poseMap.magFilter = THREE.NearestFilter;
    this.poseMap.generateMipmaps = false;

    const rootWorld = new THREE.Matrix4();
    rootWorld.toArray(this.poseData, 0);
    this.joints.push({
      parent: 0,
      rest: new THREE.Matrix4(),
      world: rootWorld,
      obj: new THREE.Object3D(),
      animate: () => {},
    });
  }

  public random(): number {
    this.rngState = (Math.imul(1664525, this.rngState) + 1013904223) >>> 0;
    return this.rngState / 4294967296;
  }

  public rand(minVal: number, maxVal: number): number {
    return minVal + (maxVal - minVal) * this.random();
  }

  public pick<T>(arr: readonly T[]): T {
    return arr[Math.floor(this.random() * arr.length)]!;
  }

  public loop(n: number, fn: (i: number, u: number) => void): void {
    for (let i = 0; i < n; i++) fn(i, i / n);
  }

  public geo(key: string, make: () => THREE.BufferGeometry): THREE.BufferGeometry {
    let g = this.shapes.get(key);
    if (!g) {
      g = make();
      this.shapes.set(key, g);
    }
    return g;
  }

  public ballGeom(segments: number): THREE.BufferGeometry {
    return this.geo(`ball_${segments}`, () => new THREE.SphereGeometry(1, segments, Math.max(5, Math.floor(0.65 * segments))));
  }

  public cylGeom(segments: number, topRatio = 1, openEnded = false): THREE.BufferGeometry {
    const rKey = Math.round(topRatio * 1000) / 1000;
    return this.geo(`cyl_${segments}_${rKey}_${openEnded ? 1 : 0}`, () => new THREE.CylinderGeometry(rKey, 1, 1, segments, 1, openEnded));
  }

  public torusGeom(tubeRatio: number, radialSegs: number): THREE.BufferGeometry {
    const quantized = [0.009, 0.015, 0.024, 0.036, 0.052, 0.078, 0.105, 0.15, 0.21, 0.3].reduce((a, b) =>
      Math.abs(a - tubeRatio) < Math.abs(b - tubeRatio) ? a : b,
    );
    return this.geo(`tor_${quantized}_${radialSegs}`, () => new THREE.TorusGeometry(1, quantized, 7, radialSegs));
  }

  /**
   * Sculpted painterly cumulus cloud shelf geometry (smooth multi-lobe billowing dome +
   * softly contoured undercut bottom — ZERO stacked sphere chains!).
   */
  public cloudBankGeom(variant: number): THREE.BufferGeometry {
    return this.geo(`cloud_bank_${variant}`, () => {
      const g = new THREE.SphereGeometry(1, 28, 18);
      const pos = g.attributes.position as THREE.BufferAttribute;
      const v = new THREE.Vector3();
      const s = variant * 2.137 + 0.7;
      for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i);
        const nx = v.x;
        const ny = v.y;
        const nz = v.z;
        // Cohesive multi-octave cumulus billows (smooth continuous heightfield lobes)
        const billow1 = Math.sin(nx * 2.8 + s) * Math.cos(nz * 2.4 - s * 0.7);
        const billow2 = Math.sin((nx + nz) * 4.3 + s * 1.6) * Math.cos((nx - nz) * 3.8);
        const billow3 = Math.cos(nx * 6.2 - nz * 5.1 + s * 2.1);
        const topMask = Math.max(0, ny * 0.65 + 0.45);
        const radialBoost = 1 + topMask * (0.24 * billow1 + 0.13 * billow2 + 0.055 * billow3);
        let y = ny;
        if (y < 0) {
          // Gently flattened painterly cloud-sea base with soft sculpted pillowing
          y = y * 0.42 + 0.06 * billow1;
        } else {
          // Billowing sunlit cumulus crown peaks
          y = Math.pow(y, 0.84) * (1.05 + 0.34 * Math.max(0, billow1 + 0.28) + 0.16 * billow2);
        }
        pos.setXYZ(i, nx * radialBoost * 1.45, y * 0.78, nz * radialBoost * 1.12);
      }
      g.computeVertexNormals();
      return g;
    });
  }

  /**
   * Smooth tapering curled-ribbon steam plume mesh (ZERO stacked sphere caterpillars!).
   */
  public steamRibbonGeom(variant: number): THREE.BufferGeometry {
    return this.geo(`steam_ribbon_${variant}`, () => {
      const pts: THREE.Vector3[] = [];
      const steps = 16;
      const phase = variant * 1.7;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const curl = Math.sin(u * PI * 2.4 + phase) * (0.14 + u * 0.55);
        const driftZ = Math.cos(u * PI * 1.8 - phase) * (0.1 + u * 0.36);
        pts.push(new THREE.Vector3(-u * 1.45 + curl, u * 1.9 + Math.sin(u * PI) * 0.15, driftZ));
      }
      const curve = new THREE.CatmullRomCurve3(pts);
      const tubular = 28;
      const radial = 8;
      const g = new THREE.TubeGeometry(curve, tubular, 0.24, radial, false);
      const pos = g.attributes.position as THREE.BufferAttribute;
      const uv = g.attributes.uv as THREE.BufferAttribute;
      const center = new THREE.Vector3();
      const vert = new THREE.Vector3();
      for (let i = 0; i < pos.count; i++) {
        const u = uv.getX(i);
        curve.getPointAt(Math.min(1, Math.max(0, u)), center);
        vert.fromBufferAttribute(pos, i).sub(center);
        // Taper sharply at chimney mouth, swell gracefully into billowing curl, feather out at tip
        const profile = Math.sin(Math.pow(u, 0.65) * PI) * (0.55 + 0.95 * u) + 0.08 * (1 - u);
        vert.multiplyScalar(profile);
        vert.x *= 1.25;
        vert.z *= 0.85;
        pos.setXYZ(i, center.x + vert.x, center.y + vert.y, center.z + vert.z);
      }
      g.computeVertexNormals();
      return g;
    });
  }

  /**
   * Precision involute-profile toothed brass gear rim (both mechanical gears & giant navigable Gear-Rings).
   */
  public gearRimGeom(teeth: number, hollowInner = 0.66, thickness = 0.175): THREE.BufferGeometry {
    const innerKey = Math.round(hollowInner * 100);
    const thickKey = Math.round(thickness * 1000);
    return this.geo(`gear_${teeth}_${innerKey}_${thickKey}`, () => {
      const pitch = 0.94;
      const mod = (2 * pitch) / teeth;
      const root = pitch - 1.08 * mod;
      const tip = pitch + 0.84 * mod;
      const inner = Math.min(hollowInner, root - 0.08);
      const outline = new THREE.Shape();
      const hole = new THREE.Path();
      const profile: ReadonlyArray<readonly [number, number]> = [
        [-0.47, root],
        [-0.37, root],
        [-0.31, root + mod * 0.22],
        [-0.22, pitch],
        [-0.135, tip],
        [0.135, tip],
        [0.22, pitch],
        [0.31, root + mod * 0.22],
        [0.37, root],
        [0.47, root],
      ];
      for (let i = 0; i < teeth; i++) {
        for (const [f, R] of profile) {
          const a = ((i + f) * TAU) / teeth;
          const px = Math.cos(a) * R;
          const py = Math.sin(a) * R;
          if (i === 0 && f === -0.47) outline.moveTo(px, py);
          else outline.lineTo(px, py);
        }
      }
      outline.closePath();
      hole.absarc(0, 0, inner, 0, TAU, true);
      outline.holes.push(hole);
      const g = new THREE.ExtrudeGeometry(outline, { depth: thickness, bevelEnabled: false, curveSegments: 36 });
      g.translate(0, 0, -thickness * 0.5);
      return g;
    });
  }

  /** Subdivided swallowtail pennant cloth mesh (UV.x = 0 at mast, 1 at fluttering tip). */
  public pennantGeom(): THREE.BufferGeometry {
    return this.geo("pennant_cloth", () => {
      const segX = 10;
      const segY = 3;
      const g = new THREE.PlaneGeometry(1, 1, segX, segY);
      g.translate(0.5, 0, 0);
      const pos = g.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i); // 0..1
        let y = pos.getY(i);   // -0.5..0.5
        // Taper into elegant swallowtail streamer
        const taper = 1 - x * 0.62;
        y *= taper;
        const notch = x > 0.82 ? (1 - Math.abs(y) / Math.max(0.05, 0.5 * taper)) * (x - 0.82) * 0.85 : 0;
        pos.setXYZ(i, x - notch, y, 0);
      }
      g.computeVertexNormals();
      return g;
    });
  }

  /** Curved cascading waterfall ribbon mesh descending from the hanging aqueduct. */
  public waterfallRibbonGeom(): THREE.BufferGeometry {
    return this.geo("waterfall_ribbon", () => {
      const g = new THREE.PlaneGeometry(1, 1, 6, 20);
      const pos = g.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i); // 0.5 top .. -0.5 bottom
        const fall = 0.5 - y;  // 0 top .. 1 bottom
        // Parabolic gravity waterfall arc forward in +Z
        const z = Math.sin(Math.min(1, fall * 1.15) * PI * 0.5) * 0.42 + fall * fall * 0.2;
        const spread = 1 + fall * 0.48;
        pos.setXYZ(i, x * spread, y, z);
      }
      g.computeVertexNormals();
      return g;
    });
  }

  /** Helical golden wind-ribbon geometry for Thermal Updraft Spirals. */
  public thermalHelixGeom(turns = 2.4): THREE.BufferGeometry {
    return this.geo(`thermal_helix_${turns}`, () => {
      const pts: THREE.Vector3[] = [];
      const steps = 44;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const a = u * TAU * turns;
        const r = 0.72 + Math.sin(u * PI) * 0.34;
        pts.push(new THREE.Vector3(Math.cos(a) * r, u, Math.sin(a) * r));
      }
      const curve = new THREE.CatmullRomCurve3(pts);
      const g = new THREE.TubeGeometry(curve, 52, 0.045, 5, false);
      return g;
    });
  }

  public gableGeom(): THREE.BufferGeometry {
    return this.geo("gable_prism", () => {
      const s = new THREE.Shape();
      s.moveTo(-0.5, 0);
      s.lineTo(0.5, 0);
      s.lineTo(0, 1);
      s.closePath();
      return new THREE.ExtrudeGeometry(s, { depth: 1, bevelEnabled: false }).translate(0, 0, -0.5);
    });
  }

  public matrix(x: number, y: number, z: number, rx = 0, ry = 0, rz = 0): THREE.Matrix4 {
    TMP_EULER.set(rx, ry, rz, "YXZ");
    return new THREE.Matrix4().makeRotationFromEuler(TMP_EULER).setPosition(x, y, z);
  }

  public group(m: THREE.Matrix4, fn: () => void): void {
    const prev = this.frame;
    this.frame = new THREE.Matrix4().multiplyMatrices(prev, m);
    fn();
    this.frame = prev;
  }

  public at(x: number, y: number, z: number, fn: () => void, ry = 0, rx = 0, rz = 0): void {
    this.group(this.matrix(x, y, z, rx, ry, rz), fn);
  }

  public radial(r: number, y: number, angle: number, fn: () => void): void {
    this.at(Math.sin(angle) * r, y, Math.cos(angle) * r, fn, angle);
  }

  public joint(animate: (obj: THREE.Object3D, t: number) => void, draw: () => void): number {
    const prevFrame = this.frame;
    const parent = this.currentBone;
    const id = this.joints.length;
    if (id >= this.maxJoints) throw new Error("Pose atlas capacity exceeded");
    this.currentBone = id;
    this.joints.push({
      parent,
      rest: prevFrame.clone(),
      world: new THREE.Matrix4(),
      obj: new THREE.Object3D(),
      animate,
    });
    this.frame = new THREE.Matrix4();
    draw();
    this.frame = prevFrame;
    this.currentBone = parent;
    return id;
  }

  public animateJoints(t: number): void {
    const joints = this.joints;
    const data = this.poseData;
    for (let i = 1; i < joints.length; i++) {
      const j = joints[i]!;
      j.animate(j.obj, t);
      j.obj.updateMatrix();
      j.world.multiplyMatrices(joints[j.parent]!.world, j.rest).multiply(j.obj.matrix);
      j.world.toArray(data, i * 16);
    }
    this.poseMap.needsUpdate = true;
  }

  public instance(
    shape: THREE.BufferGeometry,
    m: THREE.Matrix4,
    sx: number,
    sy: number,
    sz: number,
    style: number | PaintStyle,
  ): void {
    const isMoving = this.currentBone > 0;
    const key = `${shape.id}_${isMoving ? "m" : this.district}`;
    let bucket = this.batches.get(key);
    if (!bucket) {
      bucket = { shape, matrices: [], colors: [], styles: [], isMoving };
      this.batches.set(key, bucket);
    }
    TMP_SCALE.set(sx, sy, sz);
    const world = new THREE.Matrix4().multiplyMatrices(this.frame, m).scale(TMP_SCALE);
    const baseLen = bucket.matrices.length;
    world.toArray(bucket.matrices, baseLen);

    const p: PaintStyle = typeof style === "number" ? [style, 0, 1, 1, 0] : style;
    const color = p[0];
    bucket.colors.push(
      ((color >>> 16) & 255) / 255,
      ((color >>> 8) & 255) / 255,
      (color & 255) / 255,
      this.currentBone,
    );
    bucket.styles.push(p[1], p[2], p[3], p[4]);
  }

  public box(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    style: number | PaintStyle,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    this.instance(this.cube, this.matrix(x, y, z, rx, ry, rz), w, h, d, style);
  }

  public card(
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    style: number | PaintStyle,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    this.instance(this.plane, this.matrix(x, y, z, rx, ry, rz), w, h, 1, style);
  }

  public cyl(
    x: number,
    y: number,
    z: number,
    r: number,
    h: number,
    style: number | PaintStyle,
    segs = 20,
    topRatio = 1,
    rx = 0,
    ry = 0,
    rz = 0,
  ): void {
    this.instance(this.cylGeom(segs, topRatio, false), this.matrix(x, y, z, rx, ry, rz), r, h, r, style);
  }

  public sleeve(r: number, y: number, h: number, style: number | PaintStyle, segs = 36, ry = 0): void {
    this.instance(this.cylGeom(segs, 1, true), this.matrix(0, y, 0, 0, ry, 0), r, h, r, style);
  }

  public disc(x: number, y: number, z: number, r: number, depth: number, style: number | PaintStyle, segs = 20): void {
    this.cyl(x, y, z, r, depth, style, segs, 1, PI * 0.5);
  }

  public tor(
    x: number,
    y: number,
    z: number,
    r: number,
    tube: number,
    style: number | PaintStyle,
    rx = 0,
    ry = 0,
    segs = 28,
  ): void {
    this.instance(this.torusGeom(tube / Math.max(0.001, r), segs), this.matrix(x, y, z, rx, ry, 0), r, r, r, style);
  }

  public oval(
    x: number,
    y: number,
    z: number,
    sx: number,
    sy: number,
    sz: number,
    style: number | PaintStyle,
    segs = 14,
  ): void {
    this.instance(this.ballGeom(segs), this.matrix(x, y, z), sx, sy, sz, style);
  }

  public beam(
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    radius: number,
    style: number | PaintStyle,
    depth = 0,
    segs = 6,
  ): void {
    const start = new THREE.Vector3(a[0], a[1], a[2]);
    const end = new THREE.Vector3(b[0], b[1], b[2]);
    const delta = end.clone().sub(start);
    const len = delta.length();
    if (len < 0.0002) return;
    TMP_QUAT.setFromUnitVectors(UP, delta.normalize());
    const mid = start.lerp(end, 0.5);
    const m = new THREE.Matrix4().makeRotationFromQuaternion(TMP_QUAT).setPosition(mid);
    this.instance(depth > 0 ? this.cube : this.cylGeom(segs, 1, false), m, radius, len, depth || radius, style);
  }

  public cable(
    a: readonly [number, number, number],
    b: readonly [number, number, number],
    sag: number,
    radius: number,
    style: number | PaintStyle,
    steps = 12,
    onPoint?: (x: number, y: number, z: number, idx: number) => void,
  ): void {
    let prev: readonly [number, number, number] = a;
    for (let i = 1; i <= steps; i++) {
      const u = i / steps;
      const p: [number, number, number] = [
        a[0] + (b[0] - a[0]) * u,
        a[1] + (b[1] - a[1]) * u - 4 * sag * u * (1 - u),
        a[2] + (b[2] - a[2]) * u,
      ];
      this.beam(prev, p, radius, style);
      if (onPoint) onPoint(p[0], p[1], p[2], i);
      prev = p;
    }
  }

  public commitToScene(scene: THREE.Scene, material: THREE.Material): THREE.InstancedMesh[] {
    const meshes: THREE.InstancedMesh[] = [];
    for (const bucket of this.batches.values()) {
      const geom = new THREE.InstancedBufferGeometry().copy(bucket.shape as THREE.InstancedBufferGeometry);
      geom.setAttribute("tint", new THREE.InstancedBufferAttribute(new Float32Array(bucket.colors), 4));
      geom.setAttribute("style", new THREE.InstancedBufferAttribute(new Float32Array(bucket.styles), 4));
      const count = bucket.colors.length / 4;
      const mesh = new THREE.InstancedMesh(geom, material, count);
      mesh.instanceMatrix.array.set(bucket.matrices);
      mesh.instanceMatrix.needsUpdate = true;
      mesh.frustumCulled = !bucket.isMoving;
      if (!bucket.isMoving) mesh.computeBoundingSphere();
      mesh.layers.set(bucket.isMoving ? 1 : 0);
      scene.add(mesh);
      meshes.push(mesh);
      this.pieceCount += count;
    }
    this.batches.clear();
    return meshes;
  }
}
