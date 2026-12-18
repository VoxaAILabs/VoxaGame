import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { ALLOYS, type AlloyFinish, type MaterialLibrary } from "../studio/alloyMaterials.ts";

export const GEAR_MODULE = 3.0;
const DEG = Math.PI / 180;
const TWO_PI = Math.PI * 2;
const Z_AXIS = new THREE.Vector3(0, 0, 1);
const Y_AXIS = new THREE.Vector3(0, 1, 0);

/** High-subdivision curve resolution table — zero low-poly polygonal chord faceting! */
export function radialSegs(radius: number): number {
  if (radius > 160) return 128;
  if (radius > 90) return 96;
  if (radius > 42) return 72;
  if (radius > 18) return 48;
  if (radius > 8) return 32;
  return 20;
}

export function gearPitchRadius(teeth: number): number {
  return (GEAR_MODULE * teeth) * 0.5;
}

/**
 * Computes exact phase rotation (radians) for gear 2 centered at (x2, y2) with z2 teeth
 * so its teeth mesh cleanly into the valleys of gear 1 at (x1, y1) with z1 teeth and angle1Rad.
 */
export function computeMeshedPhase(
  x1: number,
  y1: number,
  z1: number,
  angle1Rad: number,
  x2: number,
  y2: number,
  z2: number,
): number {
  const line = Math.atan2(y2 - y1, x2 - x1);
  const toothPhase1 = ((line - angle1Rad) * z1) / TWO_PI;
  const phase2 = line + Math.PI - ((0.5 - toothPhase1) * TWO_PI) / z2;
  return phase2;
}

interface PlacedItem {
  readonly geo: THREE.BufferGeometry;
  readonly finish: AlloyFinish;
  readonly matrix: THREE.Matrix4;
  readonly variation: number;
}

/**
 * Merges hundreds of machined horological sub-components into a single indexed
 * BufferGeometry with per-vertex color & alloy(roughness, metalness) attributes.
 */
export class AlloyBatchBuilder {
  private readonly items: PlacedItem[] = [];
  private vertCount = 0;
  private idxCount = 0;
  private seed = 918273;
  private readonly cache = new Map<string, THREE.BufferGeometry>();

  private rand(): number {
    this.seed = (this.seed * 1664525 + 1013904223) >>> 0;
    return this.seed / 4294967296;
  }

  cached(key: string, create: () => THREE.BufferGeometry): THREE.BufferGeometry {
    let geo = this.cache.get(key);
    if (!geo) {
      geo = create();
      this.cache.set(key, geo);
    }
    return geo;
  }

  place(
    geo: THREE.BufferGeometry,
    finish: AlloyFinish,
    x = 0,
    y = 0,
    z = 0,
    rotZRad = 0,
    sx = 1,
    sy = 1,
    sz = 1,
    quat?: THREE.Quaternion,
  ): void {
    const q = quat ?? new THREE.Quaternion().setFromAxisAngle(Z_AXIS, rotZRad);
    const mat = new THREE.Matrix4().compose(
      new THREE.Vector3(x, y, z),
      q,
      new THREE.Vector3(sx, sy, sz),
    );
    const pos = geo.attributes.position;
    if (!pos) return;
    this.items.push({ geo, finish, matrix: mat, variation: 0.955 + this.rand() * 0.055 });
    this.vertCount += pos.count;
    this.idxCount += geo.index ? geo.index.count : pos.count;
  }

  addBox(
    finish: AlloyFinish,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    rotZDeg = 0,
    bevel = 0,
  ): void {
    if (bevel > 0) {
      const r = Math.min(bevel, w * 0.42, h * 0.42, d * 0.42);
      const key = `rb:${w.toFixed(2)},${h.toFixed(2)},${d.toFixed(2)},${r.toFixed(2)}`;
      const geo = this.cached(key, () => new RoundedBoxGeometry(w, h, d, 2, r));
      this.place(geo, finish, x, y, z, rotZDeg * DEG);
    } else {
      const geo = this.cached("unitBox", () => new THREE.BoxGeometry(1, 1, 1));
      this.place(geo, finish, x, y, z, rotZDeg * DEG, w, h, d);
    }
  }

  addDisc(
    finish: AlloyFinish,
    x: number,
    y: number,
    z: number,
    radius: number,
    depth: number,
    bevel = 0,
    rotZDeg = 0,
    segs = radialSegs(radius),
  ): void {
    const halfD = depth * 0.5;
    if (bevel > 0) {
      const b = Math.min(bevel, halfD * 0.92, radius * 0.45);
      const key = `disc:${radius.toFixed(2)},${depth.toFixed(2)},${b.toFixed(2)},${segs}`;
      const geo = this.cached(key, () => {
        const pts = [
          new THREE.Vector2(0, -halfD),
          new THREE.Vector2(radius - b, -halfD),
          new THREE.Vector2(radius - b * 0.28, -halfD + b * 0.28),
          new THREE.Vector2(radius, -halfD + b),
          new THREE.Vector2(radius, halfD - b),
          new THREE.Vector2(radius - b * 0.28, halfD - b * 0.28),
          new THREE.Vector2(radius - b, halfD),
          new THREE.Vector2(0, halfD),
        ];
        const g = new THREE.LatheGeometry(pts, segs);
        g.rotateX(Math.PI * 0.5);
        g.computeVertexNormals();
        return g;
      });
      this.place(geo, finish, x, y, z, rotZDeg * DEG);
    } else {
      const geo = this.cached(`cyl:${segs}`, () => {
        const g = new THREE.CylinderGeometry(1, 1, 1, segs);
        g.rotateX(Math.PI * 0.5);
        return g;
      });
      this.place(geo, finish, x, y, z, rotZDeg * DEG, radius, radius, depth);
    }
  }

  addChamferedRing(
    finish: AlloyFinish,
    x: number,
    y: number,
    z: number,
    outerR: number,
    wallWidth: number,
    depth: number,
    bevel = 0.8,
    segs = radialSegs(outerR),
  ): void {
    const innerR = Math.max(0.5, outerR - wallWidth);
    const halfD = depth * 0.5;
    const b = Math.min(bevel, wallWidth * 0.42, halfD * 0.9);
    const key = `ring:${outerR.toFixed(2)},${innerR.toFixed(2)},${depth.toFixed(2)},${b.toFixed(2)},${segs}`;
    const geo = this.cached(key, () => {
      const pts = [
        new THREE.Vector2(innerR, -halfD + b),
        new THREE.Vector2(innerR + b, -halfD),
        new THREE.Vector2(outerR - b, -halfD),
        new THREE.Vector2(outerR, -halfD + b),
        new THREE.Vector2(outerR, halfD - b),
        new THREE.Vector2(outerR - b, halfD),
        new THREE.Vector2(innerR + b, halfD),
        new THREE.Vector2(innerR, halfD - b),
        new THREE.Vector2(innerR, -halfD + b),
      ];
      const g = new THREE.LatheGeometry(pts, segs);
      g.rotateX(Math.PI * 0.5);
      g.computeVertexNormals();
      return g;
    });
    this.place(geo, finish, x, y, z);
  }

  addTorus(
    finish: AlloyFinish,
    x: number,
    y: number,
    z: number,
    radius: number,
    tube: number,
    segs = radialSegs(radius),
    radialTubeSegs = 12,
  ): void {
    const key = `torus:${radius.toFixed(2)},${tube.toFixed(2)},${segs},${radialTubeSegs}`;
    const geo = this.cached(key, () => new THREE.TorusGeometry(radius, tube, radialTubeSegs, segs));
    this.place(geo, finish, x, y, z);
  }

  addRod(
    finish: AlloyFinish,
    p1: readonly [number, number, number],
    p2: readonly [number, number, number],
    rBottom: number,
    rTop = rBottom,
    segs = radialSegs(Math.max(rBottom, rTop)),
  ): void {
    const v1 = new THREE.Vector3(p1[0], p1[1], p1[2]);
    const v2 = new THREE.Vector3(p2[0], p2[1], p2[2]);
    const dir = v2.clone().sub(v1);
    const len = dir.length();
    if (len < 0.001) return;
    const mid = v1.clone().add(v2).multiplyScalar(0.5);
    const q = new THREE.Quaternion().setFromUnitVectors(Y_AXIS, dir.normalize());
    const ratio = rTop / Math.max(0.001, rBottom);
    const key = `rod:${segs},${ratio.toFixed(3)}`;
    const geo = this.cached(key, () => new THREE.CylinderGeometry(ratio, 1, 1, segs));
    this.place(geo, finish, mid.x, mid.y, mid.z, 0, rBottom, len, rBottom, q);
  }

  addTube(
    finish: AlloyFinish,
    points: readonly (readonly [number, number, number])[],
    radius: number,
    tubularSegs = 40,
    radialTubeSegs = 10,
    closed = false,
  ): void {
    const curve = new THREE.CatmullRomCurve3(
      points.map(([px, py, pz]) => new THREE.Vector3(px, py, pz)),
      closed,
    );
    const geo = new THREE.TubeGeometry(curve, tubularSegs, radius, radialTubeSegs, closed);
    this.place(geo, finish);
  }

  addExtrudedShape(
    finish: AlloyFinish,
    shape: THREE.Shape,
    x: number,
    y: number,
    z: number,
    depth: number,
    bevel = 0.65,
    rotZDeg = 0,
    curveSegments = 28,
  ): void {
    const geo = new THREE.ExtrudeGeometry(shape, {
      depth,
      curveSegments,
      bevelEnabled: bevel > 0,
      bevelSize: bevel,
      bevelThickness: bevel,
      bevelSegments: bevel > 0 ? 2 : 1,
    });
    geo.translate(0, 0, -depth * 0.5);
    geo.computeVertexNormals();
    this.place(geo, finish, x, y, z, rotZDeg * DEG);
  }

  addArcPlate(
    finish: AlloyFinish,
    cx: number,
    cy: number,
    z: number,
    rOuter: number,
    rInner: number,
    startDeg: number,
    endDeg: number,
    depth: number,
    bevel = 0.65,
  ): void {
    const span = Math.abs(endDeg - startDeg);
    const steps = Math.max(24, Math.ceil(span * 0.72));
    const shape = new THREE.Shape();
    for (let i = 0; i <= steps; i++) {
      const a = (startDeg + ((endDeg - startDeg) * i) / steps) * DEG;
      const px = Math.cos(a) * rOuter;
      const py = Math.sin(a) * rOuter;
      if (i === 0) shape.moveTo(px, py);
      else shape.lineTo(px, py);
    }
    for (let i = steps; i >= 0; i--) {
      const a = (startDeg + ((endDeg - startDeg) * i) / steps) * DEG;
      shape.lineTo(Math.cos(a) * rInner, Math.sin(a) * rInner);
    }
    shape.closePath();
    this.addExtrudedShape(finish, shape, cx, cy, z, depth, bevel, 0, 12);
  }

  /** Pierced tapered horology bridge strut between two 2D centers with rounded collars & screws. */
  addBridgeLink(
    finish: AlloyFinish,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    z: number,
    width: number,
    depth: number,
    pierced = true,
    screwFinish: AlloyFinish = ALLOYS.flameBluedSteel,
  ): void {
    const dx = x2 - x1;
    const dy = y2 - y1;
    const len = Math.hypot(dx, dy);
    if (len < 1) return;
    const angleDeg = Math.atan2(dy, dx) / DEG;

    const rEnd = width * 0.56;
    const waist = width * 0.38;
    const shape = new THREE.Shape();
    shape.moveTo(0, -rEnd);
    shape.bezierCurveTo(len * 0.25, -waist, len * 0.75, -waist, len, -rEnd);
    shape.absarc(len, 0, rEnd, -Math.PI * 0.5, Math.PI * 0.5, false);
    shape.bezierCurveTo(len * 0.75, waist, len * 0.25, waist, 0, rEnd);
    shape.absarc(0, 0, rEnd, Math.PI * 0.5, Math.PI * 1.5, false);
    shape.closePath();

    if (pierced && len > width * 2.1) {
      const count = Math.min(4, Math.floor(len / (width * 1.35)));
      for (let i = 1; i < count; i++) {
        const hole = new THREE.Path();
        hole.absarc((len * i) / count, 0, width * 0.21, 0, TWO_PI, true);
        shape.holes.push(hole);
      }
    }

    this.addExtrudedShape(finish, shape, x1, y1, z, depth, Math.min(0.6, depth * 0.18), angleDeg, 20);
    this.addSlottedScrew(screwFinish, x1, y1, z + depth * 0.52, width * 0.34, angleDeg + 35);
    this.addSlottedScrew(screwFinish, x2, y2, z + depth * 0.52, width * 0.34, angleDeg - 28);
  }

  /** Precision watchmaker slotted screw (flame-blued steel or polished gold/steel). */
  addSlottedScrew(
    finish: AlloyFinish,
    x: number,
    y: number,
    z: number,
    radius: number,
    slotAngleDeg = 35,
  ): void {
    const h = Math.max(1.2, radius * 0.7);
    this.addDisc(ALLOYS.anthracite, x, y, z, radius * 1.12, h * 0.38, 0, 0, 18);
    this.addDisc(finish, x, y, z + h * 0.25, radius, h * 0.65, radius * 0.18, 0, 20);
    this.addBox(
      ALLOYS.midnightIron,
      x,
      y,
      z + h * 0.59,
      radius * 1.56,
      Math.max(0.45, radius * 0.22),
      Math.max(0.35, h * 0.18),
      slotAngleDeg,
    );
  }

  /** Stepped horological chaton jewel setting collar with 3 blued micro-screws. */
  addJewelChaton(
    x: number,
    y: number,
    z: number,
    radius: number,
    collarFinish: AlloyFinish = ALLOYS.brassChaton,
  ): void {
    this.addChamferedRing(collarFinish, x, y, z, radius * 1.36, radius * 0.42, radius * 0.44, radius * 0.1, 32);
    if (radius >= 4.2) {
      for (let i = 0; i < 3; i++) {
        const a = (i * 120 + 25) * DEG;
        this.addSlottedScrew(
          ALLOYS.flameBluedSteel,
          x + Math.cos(a) * radius * 1.15,
          y + Math.sin(a) * radius * 1.15,
          z + radius * 0.14,
          Math.max(1.1, radius * 0.19),
          i * 53,
        );
      }
    }
  }

  compile(material: THREE.Material, castShadow = true, receiveShadow = true): THREE.Mesh {
    const geo = new THREE.BufferGeometry();
    const positions = new Float32Array(this.vertCount * 3);
    const normals = new Float32Array(this.vertCount * 3);
    const colors = new Uint8Array(this.vertCount * 3);
    const alloys = new Uint8Array(this.vertCount * 2);
    const indices =
      this.vertCount > 65535
        ? new Uint32Array(this.idxCount)
        : new Uint16Array(this.idxCount);

    let vCursor = 0;
    let pCursor = 0;
    let iCursor = 0;
    const vec = new THREE.Vector3();
    const normMat = new THREE.Matrix3();

    for (const item of this.items) {
      const posAttr = item.geo.attributes.position as THREE.BufferAttribute;
      let normAttr = item.geo.attributes.normal as THREE.BufferAttribute | undefined;
      if (!normAttr) {
        item.geo.computeVertexNormals();
        normAttr = item.geo.attributes.normal as THREE.BufferAttribute;
      }
      normMat.getNormalMatrix(item.matrix);

      const baseVert = vCursor;
      const c = item.finish.color;
      const rByte = Math.min(255, Math.round(c.r * 255 * item.variation));
      const gByte = Math.min(255, Math.round(c.g * 255 * item.variation));
      const bByte = Math.min(255, Math.round(c.b * 255 * item.variation));
      const roughByte = Math.min(255, Math.max(0, Math.round(item.finish.roughness * 255)));
      const metalByte = Math.min(255, Math.max(0, Math.round(item.finish.metalness * 255)));

      for (let i = 0; i < posAttr.count; i++, vCursor++, pCursor += 3) {
        vec.fromBufferAttribute(posAttr, i).applyMatrix4(item.matrix);
        positions[pCursor] = vec.x;
        positions[pCursor + 1] = vec.y;
        positions[pCursor + 2] = vec.z;

        vec.fromBufferAttribute(normAttr, i).applyNormalMatrix(normMat);
        normals[pCursor] = vec.x;
        normals[pCursor + 1] = vec.y;
        normals[pCursor + 2] = vec.z;

        colors[pCursor] = rByte;
        colors[pCursor + 1] = gByte;
        colors[pCursor + 2] = bByte;

        alloys[vCursor * 2] = roughByte;
        alloys[vCursor * 2 + 1] = metalByte;
      }

      const idxAttr = item.geo.index;
      if (idxAttr) {
        const arr = idxAttr.array;
        for (let i = 0; i < arr.length; i++) {
          indices[iCursor++] = baseVert + arr[i]!;
        }
      } else {
        for (let i = 0; i < posAttr.count; i++) {
          indices[iCursor++] = baseVert + i;
        }
      }
    }

    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    geo.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
    geo.setAttribute("color", new THREE.BufferAttribute(colors, 3, true));
    geo.setAttribute("alloy", new THREE.BufferAttribute(alloys, 2, true));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeBoundingSphere();

    // Dispose temporary uncached geometries
    const cachedSet = new Set(this.cache.values());
    for (const item of this.items) {
      if (!cachedSet.has(item.geo)) {
        item.geo.dispose();
      }
    }
    for (const g of this.cache.values()) g.dispose();
    this.cache.clear();
    this.items.length = 0;

    const mesh = new THREE.Mesh(geo, material);
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
    return mesh;
  }
}

export interface BuiltGearOptions {
  readonly teeth: number;
  readonly thickness?: number;
  readonly spokes?: number;
  readonly rimFinish?: AlloyFinish;
  readonly hubFinish?: AlloyFinish;
  readonly jewel?: "ruby" | "sapphire" | "amber" | "none";
  readonly module?: number;
}

/**
 * Constructs a museum-grade Swiss involute gear with chamfered teeth, hollowed spokes,
 * stepped boss, chaton collar, flame-blued micro-screws, and a polished synthetic jewel bearing.
 */
export function buildInvoluteGearGroup(
  materials: MaterialLibrary,
  opts: BuiltGearOptions,
): { group: THREE.Group; jewelMesh: THREE.Mesh | null } {
  const teeth = opts.teeth;
  const mod = opts.module ?? GEAR_MODULE;
  const thickness = opts.thickness ?? 8.5;
  const rimFinish = opts.rimFinish ?? ALLOYS.champagneBrass;
  const hubFinish = opts.hubFinish ?? ALLOYS.satinGold;
  const spokes = opts.spokes ?? (teeth >= 24 ? 6 : teeth >= 16 ? 5 : 4);

  const pitchR = (mod * teeth) * 0.5;
  const rootR = pitchR - mod * 0.98;
  const addendum = mod * 0.86;
  const dedendum = mod * 0.98;
  const totalH = addendum + dedendum;
  const pitchCirc = TWO_PI * pitchR / teeth;

  const builder = new AlloyBatchBuilder();

  // Outer chamfered rim (high radial smoothness + crisp polished bevel lip)
  const rimWall = Math.max(3.2, Math.min(rootR * 0.27, mod * 2.15));
  builder.addChamferedRing(
    rimFinish,
    0,
    0,
    0,
    rootR + 0.45,
    rimWall,
    thickness,
    Math.min(0.85, thickness * 0.20),
    Math.max(56, teeth * 3),
  );
  // Crisp mirror-chamfered specular rim accent ring on front face
  builder.addChamferedRing(
    ALLOYS.polishedGold,
    0,
    0,
    thickness * 0.44,
    rootR - 0.5,
    1.15,
    1.2,
    0.28,
    Math.max(48, teeth * 2),
  );

  // Tight-tension involute tooth template (crisp beveled flanks catching razor softbox ribbons!)
  const toothShape = new THREE.Shape();
  toothShape.moveTo(-dedendum * 0.94, -pitchCirc * 0.355);
  toothShape.lineTo(addendum * 0.28, -pitchCirc * 0.235);
  toothShape.lineTo(addendum * 0.98, -pitchCirc * 0.13);
  toothShape.lineTo(addendum * 0.98, pitchCirc * 0.13);
  toothShape.lineTo(addendum * 0.28, pitchCirc * 0.235);
  toothShape.lineTo(-dedendum * 0.94, pitchCirc * 0.355);
  toothShape.closePath();

  const toothGeo = builder.cached(`tooth:${mod}:${teeth}:${thickness}`, () => {
    const g = new THREE.ExtrudeGeometry(toothShape, {
      depth: thickness - 0.62,
      curveSegments: 2,
      bevelEnabled: true,
      bevelSize: 0.28,
      bevelThickness: 0.31,
      bevelSegments: 2,
    });
    g.translate(0, 0, -(thickness - 0.62) * 0.5);
    g.computeVertexNormals();
    return g;
  });

  for (let i = 0; i < teeth; i++) {
    const a = (i / teeth) * TWO_PI;
    builder.place(toothGeo, rimFinish, Math.cos(a) * pitchR, Math.sin(a) * pitchR, 0, a);
  }

  // Sculpted crossing spokes & decorative fillet ring
  const innerRimR = rootR - rimWall + 0.5;
  const hubR = Math.max(5.5, Math.min(innerRimR * 0.52, pitchR * 0.34));
  if (spokes > 0 && innerRimR > hubR + 3.5) {
    const spokeLen = innerRimR - hubR + 2.2;
    const spokeW = Math.max(2.4, pitchR * (spokes >= 6 ? 0.105 : 0.135));
    const spokeDepth = thickness * 0.64;
    for (let i = 0; i < spokes; i++) {
      const a = (i / spokes) * TWO_PI;
      const midR = hubR + spokeLen * 0.45;
      builder.addBox(
        rimFinish,
        Math.cos(a) * midR,
        Math.sin(a) * midR,
        0,
        spokeLen,
        spokeW,
        spokeDepth,
        a / DEG,
        Math.min(0.45, spokeDepth * 0.18),
      );
    }
    // Delicate bevel accent ring along inside of rim
    if (pitchR > 22) {
      builder.addTorus(ALLOYS.polishedGold, 0, 0, thickness * 0.42, innerRimR + 0.6, 0.55, 64, 8);
    }
  } else {
    builder.addDisc(rimFinish, 0, 0, 0, innerRimR + 0.8, thickness * 0.66, 0.35, 0, 48);
  }

  // Stepped central brass boss + jewel chaton collar + micro blued screws
  builder.addDisc(hubFinish, 0, 0, 0, hubR, thickness * 1.24, 0.55, 0, 48);
  builder.addDisc(ALLOYS.watchSteel, 0, 0, thickness * 0.52, hubR * 0.72, thickness * 0.38, 0.3, 0, 36);
  const jewelR = Math.max(2.6, hubR * 0.44);
  builder.addJewelChaton(0, 0, thickness * 0.66, jewelR, ALLOYS.brassChaton);

  const group = new THREE.Group();
  const alloyMesh = builder.compile(materials.alloyMaterial);
  group.add(alloyMesh);

  let jewelMesh: THREE.Mesh | null = null;
  const jewelKind = opts.jewel ?? "ruby";
  if (jewelKind !== "none") {
    const jewelGeo = new THREE.SphereGeometry(jewelR * 0.92, 24, 16);
    jewelGeo.scale(1, 1, 0.55);
    const mat =
      jewelKind === "sapphire"
        ? materials.sapphireMaterial
        : jewelKind === "amber"
          ? materials.amberJewelMaterial
          : materials.rubyMaterial;
    jewelMesh = new THREE.Mesh(jewelGeo, mat);
    jewelMesh.position.set(0, 0, thickness * 0.76);
    group.add(jewelMesh);
  }

  // Unused helper reference guard
  void totalH;
  return { group, jewelMesh };
}
