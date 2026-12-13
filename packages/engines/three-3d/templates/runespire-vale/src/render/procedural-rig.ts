/**
 * Runespire Vale (圣符峡谷) — Sculptural Procedural SkinnedMesh Builder & Voxel AO
 *
 * 100% faithful TypeScript port of the original `gv()`, `Oo()`, `Xv()`, and `$v()` rig core:
 * - Sculptural primitives: `joint`, `use`, `ball`, `sweep`, `loft`, `plate`, `drape` (double-sided
 *   flowing cloth with secondary bone weights & heraldic inlays), and `gem`
 * - Smooth normal blending (83%) & vertical directional bounce shading
 * - 64×64×96 voxel ambient occlusion baker (`bakeVoxelAO`, 393,216 voxels)
 * - Custom `MeshPhongMaterial` (`createHeroRigMaterial`) with per-vertex `polish` specular,
 *   per-vertex `glimmer` emissive glow, crisp Fresnel rim edge highlight, and jewel-preserving
 *   highlight rolloff
 */

import * as THREE from "three";

const TAU = Math.PI * 2;
const colorCache = new Map<number, THREE.Color>();

function resolveColor(hex: number): THREE.Color {
  let c = colorCache.get(hex);
  if (!c) {
    c = new THREE.Color(hex);
    colorCache.set(hex, c);
  }
  return c;
}

export interface BoneDef {
  readonly name: string;
  readonly parent: number | string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface CompiledRigTemplate {
  readonly geo: THREE.BufferGeometry;
  readonly bones: readonly BoneDef[];
}

export interface InstantiatedRig {
  readonly root: THREE.Group;
  readonly mesh: THREE.SkinnedMesh;
  readonly material: THREE.MeshPhongMaterial;
  readonly bones: Record<string, THREE.Bone>;
  dispose(): void;
}

export type LoftRingSpec = readonly [
  y: number,
  rx: number,
  rz?: number,
  zOff?: number,
  xOff?: number,
  color?: number,
];

export type SweepPointSpec = readonly [
  x: number,
  y: number,
  z: number,
  radius: number,
  color?: number,
  glimmer?: number,
];

export type DrapeRowSpec = readonly [
  x: number,
  y: number,
  z: number,
  halfWidth: number,
  arch: number,
  weight: number,
  fillColor: number,
  edgeColor: number,
];

export type DrapeInlaySpec = readonly [
  poly: readonly (readonly [number, number])[],
  color: number,
];

interface RigVertex {
  readonly p: THREE.Vector3;
  readonly c: number;
  readonly g: number;
  readonly n: THREE.Vector3 | null;
  readonly k: number;
  readonly w: number;
}

/**
 * 64×64×96 voxel ambient occlusion baker (`gv`) — carves deep sculptural shadows into
 * armor plates, under-cloaks, pauldrons, and limbs with cool sky bounce tinting.
 */
function bakeVoxelAO(
  pos: number[],
  norm: number[],
  col: number[],
  glimmer: number[],
): void {
  const grid = new Uint8Array(393216); // 64 * 64 * 96
  const voxelIdx = (vx: number, vy: number, vz: number): number =>
    ((vx + 32) | 0) + 64 * ((vy + 10) | 0) + 4096 * ((vz + 48) | 0);
  const scale = 14;

  for (let i = 0; i < pos.length; i += 3) {
    const next = i % 9 === 6 ? i - 6 : i + 3;
    const x0 = pos[i]!;
    const y0 = pos[i + 1]!;
    const z0 = pos[i + 2]!;
    const x1 = pos[next]!;
    const y1 = pos[next + 1]!;
    const z1 = pos[next + 2]!;
    const idxA = voxelIdx(x0 * scale, y0 * scale, z0 * scale);
    if (idxA >= 0 && idxA < 393216) grid[idxA] = 1;
    const idxM = voxelIdx((x0 + x1) * scale * 0.5, (y0 + y1) * scale * 0.5, (z0 + z1) * scale * 0.5);
    if (idxM >= 0 && idxM < 393216) grid[idxM] = 1;
  }

  for (let i = 0; i < pos.length; i += 3) {
    if (glimmer[i / 3]! > 0.3) continue;
    const vx = pos[i]! * scale;
    const vy = pos[i + 1]! * scale;
    const vz = pos[i + 2]! * scale;
    const nx = norm[i]!;
    const ny = norm[i + 1]!;
    const nz = norm[i + 2]!;
    let occ = 0;
    for (let step = 1.25; step < 4; step += 1.25) {
      const idx = voxelIdx(vx + nx * step, vy + ny * step, vz + nz * step);
      if (idx >= 4096 && idx < 393216 - 4096) {
        const hits =
          grid[idx]! +
          grid[idx + 1]! +
          grid[idx - 1]! +
          grid[idx + 64]! +
          grid[idx - 64]! +
          grid[idx + 4096]! +
          grid[idx - 4096]!;
        occ += hits / (2 + step);
      }
    }
    const shadow = Math.min(0.58, 0.135 * occ);
    col[i] = col[i]! * (1 - shadow);
    col[i + 1] = col[i + 1]! * (1 - 0.96 * shadow);
    col[i + 2] = col[i + 2]! * (1 - 0.76 * shadow);
  }
}

export interface ProceduralRigBuilder {
  joint(name: string, parent: number | string, x: number, y: number, z: number): number;
  use(boneIndex: number): void;
  ball(
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    color: number,
    segs?: number,
    glimmer?: number,
  ): void;
  sweep(points: readonly SweepPointSpec[], color: number, sides?: number, glimmer?: number): void;
  loft(
    x: number,
    z: number,
    rings: readonly LoftRingSpec[],
    color: number,
    sides?: number,
    glimmer?: number,
    phase?: number,
    smoothNormals?: boolean,
  ): void;
  plate(
    poly: readonly (readonly [number, number])[],
    zCenter: number,
    halfThick: number,
    faceColor: number,
    rimColor?: number,
    apexColor?: number,
    glimmer?: number,
  ): void;
  drape(
    rows: readonly DrapeRowSpec[],
    secondaryBone: number,
    cols?: number,
    inlays?: readonly DrapeInlaySpec[] | null,
  ): void;
  gem(
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    color: number,
    glimmer?: number,
  ): void;
  finish(): CompiledRigTemplate;
}

export function createRigBuilder(): ProceduralRigBuilder {
  const pos: number[] = [];
  const norm: number[] = [];
  const col: number[] = [];
  const skinIdx: number[] = [];
  const skinWgt: number[] = [];
  const glimmerAttr: number[] = [];
  const polishAttr: number[] = [];
  const bones: BoneDef[] = [];

  let activeBone = 0;
  let activePolish = 0.12;

  const tmpE1 = new THREE.Vector3();
  const tmpE2 = new THREE.Vector3();
  const tmpFaceN = new THREE.Vector3();
  const tmpVertN = new THREE.Vector3();

  function joint(name: string, parent: number | string, x: number, y: number, z: number): number {
    activeBone = bones.length;
    bones.push({ name, parent, x, y, z });
    return activeBone;
  }

  function use(boneIndex: number): void {
    activeBone = boneIndex;
  }

  function makeVert(
    coords: readonly number[],
    color: number,
    glimmer = 0,
    customNormal: THREE.Vector3 | null = null,
  ): RigVertex {
    return {
      p: new THREE.Vector3(coords[0]!, coords[1]!, coords[2]!),
      c: color,
      g: glimmer,
      n: customNormal,
      k: coords[3] ?? 0,
      w: coords[4] ?? 0,
    };
  }

  function emitTri(a: RigVertex, b: RigVertex, c: RigVertex): void {
    tmpFaceN.crossVectors(tmpE1.subVectors(b.p, a.p), tmpE2.subVectors(c.p, a.p));
    if (tmpFaceN.lengthSq() < 1e-14) return;
    tmpFaceN.normalize();
    const hipY = bones[0]?.y ?? 1;
    const verts = [a, b, c] as const;
    for (let i = 0; i < 3; i++) {
      const v = verts[i]!;
      tmpVertN.copy(tmpFaceN);
      if (v.n) tmpVertN.lerp(v.n, 0.83).normalize();
      const rgb = resolveColor(v.c);
      pos.push(v.p.x, v.p.y, v.p.z);
      norm.push(tmpVertN.x, tmpVertN.y, tmpVertN.z);
      const heightFrac = Math.min(1, v.p.y / (hipY * 1.91));
      const shade = v.g > 0.5 ? 1 : (0.827 + 0.173 * tmpVertN.y) * (0.63 + 0.37 * heightFrac);
      const warm = 0.94 + 0.06 * heightFrac;
      col.push(rgb.r * shade * warm, rgb.g * shade, rgb.b * shade * (1.09 - 0.09 * heightFrac));
      glimmerAttr.push(v.g);
      polishAttr.push(activePolish);
      skinIdx.push(activeBone, v.k, 0, 0);
      skinWgt.push(1 - v.w, v.w, 0, 0);
    }
  }

  function emitQuad(a: RigVertex, b: RigVertex, c: RigVertex, d: RigVertex, flip = false): void {
    if (flip) {
      emitTri(d, c, b);
      emitTri(d, b, a);
    } else {
      emitTri(a, b, c);
      emitTri(a, c, d);
    }
  }

  function emitBand(r0: readonly RigVertex[], r1: readonly RigVertex[]): void {
    const len = r1.length;
    for (let i = 0; i < len; i++) {
      const next = (i + 1) % len;
      emitQuad(r0[i]!, r0[next]!, r1[next]!, r1[i]!);
    }
  }

  function emitCap(ring: readonly RigVertex[], flip: boolean): void {
    for (let i = 1; i < ring.length - 1; i++) {
      if (flip) emitTri(ring[0]!, ring[i]!, ring[i + 1]!);
      else emitTri(ring[0]!, ring[i + 1]!, ring[i]!);
    }
  }

  function loft(
    x: number,
    z: number,
    rings: readonly LoftRingSpec[],
    color: number,
    sides = 8,
    glimmer = 0,
    phase = 0,
    smoothNormals = false,
  ): void {
    activePolish = smoothNormals ? 0.05 : rings.length === 2 ? 0.85 : 0.3;
    let prev: RigVertex[] | null = null;
    for (let r = 0; r < rings.length; r++) {
      const spec = rings[r]!;
      const py = spec[0];
      const rx = spec[1];
      const rz = spec[2] ?? rx;
      const zOff = spec[3] ?? 0;
      const xOff = spec[4] ?? 0;
      const colHex = spec[5] ?? color;
      const cur: RigVertex[] = [];
      for (let k = 0; k < sides; k++) {
        const a = (TAU * k) / sides + phase;
        const sa = Math.sin(a);
        const ca = Math.cos(a);
        cur.push(
          makeVert(
            [x + xOff + rx * sa, py, z + zOff + rz * ca],
            colHex,
            glimmer,
            smoothNormals ? new THREE.Vector3(sa, 0, ca) : null,
          ),
        );
      }
      if (prev) emitBand(prev, cur);
      else emitCap(cur, false);
      prev = cur;
    }
    if (prev) emitCap(prev, true);
  }

  function ball(
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    color: number,
    segs = 8,
    glimmer = 0,
  ): void {
    activePolish = 0.08;
    let prev: RigVertex[] | null = null;
    const rings = Math.max(4, Math.round(segs * 0.6));
    for (let r = 0; r <= rings; r++) {
      const phi = Math.PI * (r / rings - 0.5);
      const sp = Math.sin(phi);
      const cp = Math.cos(phi);
      const cur: RigVertex[] = [];
      for (let k = 0; k < segs; k++) {
        const a = (TAU * k) / segs;
        const dx = cp * Math.sin(a);
        const dz = cp * Math.cos(a);
        cur.push(
          makeVert(
            [x + dx * rx, y + sp * ry, z + dz * rz],
            color,
            glimmer,
            new THREE.Vector3(dx / rx, sp / ry, dz / rz).normalize(),
          ),
        );
      }
      if (prev) emitBand(prev, cur);
      prev = cur;
    }
  }

  function sweep(points: readonly SweepPointSpec[], color: number, sides = 6, glimmer = 0): void {
    activePolish = sides >= 7 ? 0.18 : 0.4;
    let refFrame: THREE.Vector3 | null = null;
    let prev: RigVertex[] | null = null;
    for (let i = 0; i < points.length; i++) {
      const pt = points[i]!;
      const center = new THREE.Vector3(pt[0], pt[1], pt[2]);
      const rad = pt[3];
      const colHex = pt[4] ?? color;
      const glim = pt[5] ?? glimmer;
      const pNext = points[Math.min(points.length - 1, i + 1)]!;
      const pPrev = points[Math.max(0, i - 1)]!;
      const tangent = new THREE.Vector3(pNext[0] - pPrev[0], pNext[1] - pPrev[1], pNext[2] - pPrev[2]).normalize();
      if (!refFrame) {
        refFrame = Math.abs(tangent.z) < 0.92 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0);
      }
      refFrame.addScaledVector(tangent, -refFrame.dot(tangent)).normalize();
      const binorm = tangent.clone().cross(refFrame);
      const cur: RigVertex[] = [];
      for (let k = 0; k < sides; k++) {
        const a = (TAU * k) / sides;
        const dir = refFrame.clone().multiplyScalar(Math.cos(a)).addScaledVector(binorm, Math.sin(a));
        const wp = center.clone().addScaledVector(dir, rad);
        cur.push(makeVert([wp.x, wp.y, wp.z], colHex, glim, sides >= 6 ? dir : null));
      }
      if (prev) emitBand(prev, cur);
      else emitCap(cur, false);
      prev = cur;
    }
    if (prev) emitCap(prev, true);
  }

  function gem(
    x: number,
    y: number,
    z: number,
    rx: number,
    ry: number,
    rz: number,
    color: number,
    glimmer = 0.65,
  ): void {
    loft(
      x,
      z,
      [
        [y - ry, 0],
        [y, rx, rz],
        [y + ry, 0],
      ],
      color,
      5,
      glimmer,
    );
  }

  function plate(
    poly: readonly (readonly [number, number])[],
    zCenter: number,
    halfThick: number,
    faceColor: number,
    rimColor = faceColor,
    apexColor = faceColor,
    glimmer = 0,
  ): void {
    activePolish = 0.77;
    let cx = 0;
    let cy = 0;
    let area2 = 0;
    for (let i = 0; i < poly.length; i++) {
      const [x0, y0] = poly[i]!;
      const [x1, y1] = poly[(i + 1) % poly.length]!;
      cx += x0;
      cy += y0;
      area2 += x0 * y1 - y0 * x1;
    }
    cx /= poly.length;
    cy /= poly.length;
    const ordered = area2 < 0 ? poly.slice().reverse() : poly;
    const frontApex = makeVert([cx, cy, zCenter + halfThick], apexColor, glimmer);
    const backApex = makeVert([cx, cy, zCenter - halfThick], apexColor, glimmer);

    let firstEdge: RigVertex[] | null = null;
    for (const side of [-1, 1] as const) {
      const outer = ordered.map(([px, py]) => makeVert([px, py, zCenter + side * halfThick * 0.38], rimColor, glimmer));
      const inner = ordered.map(([px, py]) =>
        makeVert([cx + (px - cx) * 0.87, cy + (py - cy) * 0.87, zCenter + side * halfThick * 0.64], faceColor, glimmer),
      );
      for (let i = 0; i < outer.length; i++) {
        const next = (i + 1) % outer.length;
        if (side > 0) emitTri(inner[i]!, inner[next]!, frontApex);
        else emitTri(inner[next]!, inner[i]!, backApex);
        emitQuad(outer[i]!, outer[next]!, inner[next]!, inner[i]!, side < 0);
      }
      if (firstEdge) emitBand(firstEdge, outer);
      firstEdge = outer;
    }
  }

  function drape(
    rows: readonly DrapeRowSpec[],
    secondaryBone: number,
    cols = 8,
    inlays: readonly DrapeInlaySpec[] | null = null,
  ): void {
    activePolish = 0.025;
    let prevRow: RigVertex[] | null = null;
    const grid: RigVertex[][] = [];
    for (let r = 0; r < rows.length; r++) {
      const [ox, oy, oz, halfW, arch, wgt, fillCol, edgeCol] = rows[r]!;
      const curRow: RigVertex[] = [];
      for (let k = 0; k <= cols; k++) {
        const u = (k * 2) / cols - 1;
        curRow.push(
          makeVert(
            [
              ox + halfW * u,
              oy + wgt * (0.11 * Math.abs(u) + 0.031 * Math.cos(4 * Math.PI * u)),
              oz + arch * u * u + 0.04 * Math.cos(3 * Math.PI * u),
              secondaryBone,
              wgt,
            ],
            k === 0 || k === cols ? edgeCol : fillCol,
          ),
        );
      }
      if (prevRow) {
        for (let k = 0; k < cols; k++) {
          emitQuad(prevRow[k]!, prevRow[k + 1]!, curRow[k + 1]!, curRow[k]!);
          emitQuad(prevRow[k]!, prevRow[k + 1]!, curRow[k + 1]!, curRow[k]!, true);
        }
      }
      grid.push(curRow);
      prevRow = curRow;
    }

    if (!inlays) return;
    const sampleInlayVert = (u: number, rowCoord: number, color: number): RigVertex => {
      const colCoord = ((u + 1) * cols) / 2;
      const ci = Math.min(cols - 1, Math.max(0, Math.floor(colCoord)));
      const cf = colCoord - ci;
      const ri = Math.min(grid.length - 2, Math.max(0, Math.floor(rowCoord)));
      const rf = rowCoord - ri;
      const v00 = grid[ri]![ci]!;
      const v10 = grid[ri]![ci + 1]!;
      const v01 = grid[ri + 1]![ci]!;
      const v11 = grid[ri + 1]![ci + 1]!;
      const tri = cf >= rf ? [v00, v10, v11] : [v00, v01, v11];
      const bary = [1 - Math.max(cf, rf), Math.abs(cf - rf), Math.min(cf, rf)];
      const pt = new THREE.Vector3(0, 0, -0.032);
      let wAcc = 0;
      for (let t = 0; t < 3; t++) {
        pt.addScaledVector(tri[t]!.p, bary[t]!);
        wAcc += tri[t]!.w * bary[t]!;
      }
      return makeVert([pt.x, pt.y, pt.z, secondaryBone, wAcc], color, 0.31);
    };

    for (const [poly, color] of inlays) {
      const verts = poly.map(([u, rc]) => sampleInlayVert(u, rc, color));
      for (let i = 2; i < verts.length; i++) {
        emitTri(verts[0]!, verts[i - 1]!, verts[i]!);
        emitTri(verts[0]!, verts[i]!, verts[i - 1]!);
      }
    }
  }

  function finish(): CompiledRigTemplate {
    if ((bones[0]?.y ?? 0) > 1) {
      bakeVoxelAO(pos, norm, col, glimmerAttr);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("polish", new THREE.Float32BufferAttribute(polishAttr, 1));
    geo.setAttribute("position", new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute("normal", new THREE.Float32BufferAttribute(norm, 3));
    geo.setAttribute("color", new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute("glimmer", new THREE.Float32BufferAttribute(glimmerAttr, 1));
    geo.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(skinIdx, 4));
    geo.setAttribute("skinWeight", new THREE.Float32BufferAttribute(skinWgt, 4));
    geo.computeBoundingSphere();
    return { geo, bones };
  }

  return { joint, use, ball, sweep, loft, plate, drape, gem, finish };
}

/**
 * Custom sculptural character shader (`Xv`) with per-vertex `polish` specular,
 * `glimmer` emissive glow, dramatic Fresnel rim lighting, and highlight rolloff.
 */
export function createHeroRigMaterial(): THREE.MeshPhongMaterial {
  const mat = new THREE.MeshPhongMaterial({
    vertexColors: true,
    shininess: 32,
    specular: 0xb8bccc,
  });
  mat.onBeforeCompile = (shader) => {
    shader.vertexShader =
      "attribute float glimmer, polish; varying vec2 vFinish;\n" +
      shader.vertexShader.replace(
        "#include <color_vertex>",
        `#include <color_vertex>
        vFinish = vec2(glimmer, polish);`,
      );
    shader.fragmentShader =
      "varying vec2 vFinish;\n" +
      shader.fragmentShader
        .replace(
          "#include <lights_phong_fragment>",
          `#include <lights_phong_fragment>
          material.specularStrength *= 0.035 + 0.52 * vFinish.y;
          material.specularShininess = mix(13.0, 56.0, vFinish.y);
          material.specularColor *= mix(vec3(1.0), vColor.rgb * 1.9, 0.39 * vFinish.y);`,
        )
        .replace(
          "#include <emissivemap_fragment>",
          `#include <emissivemap_fragment>
          float rim = 1.0 - clamp(dot(normal, normalize(vViewPosition)), 0.0, 1.0);
          float edge = rim * rim;
          totalEmissiveRadiance *= (0.55 + 2.8 * edge);
          totalEmissiveRadiance += vColor.rgb * (0.065 + vFinish.x * 0.80);
          totalEmissiveRadiance += edge * (vec3(0.022, 0.034, 0.056) + 0.34 * vColor.rgb);`,
        )
        .replace(
          "#include <opaque_fragment>",
          `// Roll off specular highlights while preserving jewel hues.
          float peak = max(max(outgoingLight.r, outgoingLight.g), outgoingLight.b);
          float hot = max(0.0, peak - 0.68);
          outgoingLight *= (peak - hot + hot / (1.0 + hot * 3.1)) / max(peak, 0.00001);
          #include <opaque_fragment>`,
        );
  };
  return mat;
}

/**
 * Instantiates a live `THREE.SkinnedMesh` + `THREE.Bone` hierarchy from a compiled template (`$v`).
 */
export function instantiateRig(
  template: CompiledRigTemplate,
  name: string,
  castShadows: boolean,
): InstantiatedRig {
  const material = createHeroRigMaterial();
  const mesh = new THREE.SkinnedMesh(template.geo, material);
  mesh.name = name;
  const boneMap: Record<string, THREE.Bone> = {};
  const boneList: THREE.Bone[] = [];

  for (const def of template.bones) {
    const bone = new THREE.Bone();
    bone.name = def.name;
    boneMap[def.name] = bone;
    boneList.push(bone);
    const parentBone =
      typeof def.parent === "string"
        ? boneMap[def.parent]
        : def.parent >= 0
          ? boneList[def.parent]
          : undefined;
    bone.position.set(def.x, def.y, def.z);
    if (parentBone) {
      bone.position.sub(parentBone.userData.origin as THREE.Vector3);
      parentBone.add(bone);
    } else {
      mesh.add(bone);
    }
    bone.userData.origin = new THREE.Vector3(def.x, def.y, def.z);
    bone.userData.rest = bone.position.clone();
  }

  mesh.bind(new THREE.Skeleton(boneList));
  if (template.geo.boundingSphere) {
    mesh.boundingSphere = new THREE.Sphere(
      template.geo.boundingSphere.center.clone(),
      template.geo.boundingSphere.radius * 1.9,
    );
  }
  mesh.castShadow = castShadows;
  mesh.receiveShadow = true;

  const root = new THREE.Group();
  root.name = name;
  root.add(mesh);

  return {
    root,
    mesh,
    material,
    bones: boneMap,
    dispose(): void {
      mesh.skeleton.dispose();
      material.dispose();
      root.removeFromParent();
    },
  };
}
