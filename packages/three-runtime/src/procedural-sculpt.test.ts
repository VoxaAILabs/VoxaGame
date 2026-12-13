import * as THREE from "three";
import { describe, expect, it } from "vitest";
import {
  ProceduralSculptBuilder,
  bakeVoxelAO,
  createProceduralSculptBuilder,
  createSculptedPbrMaterial,
  createSculptedRimMaterial,
} from "./procedural-sculpt.js";
import {
  FOLIAGE_THEME_PALETTES,
  addOrganicTree,
  bakeTerrainVertexAO,
  createFoliageAtlasTexture,
  createOrganicFoliageMaterial,
  createPainterlyTerrainShaderMaterial,
  createPaperNoiseTexture,
  createProceduralFoliageBuilder,
} from "./procedural-foliage.js";
import {
  createSecondaryBoneDynamics,
  solveTwoBoneArmAimIk,
  solveTwoBoneLegGaitIk,
} from "./rig-ik.js";

function assertFiniteAttribute(attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute, label: string): void {
  for (let i = 0; i < attr.count; i++) {
    for (let k = 0; k < attr.itemSize; k++) {
      const val =
        k === 0 ? attr.getX(i) : k === 1 ? attr.getY(i) : k === 2 ? attr.getZ(i) : attr.getW(i);
      expect(Number.isFinite(val), `${label}[${i}].${k} should be finite`).toBe(true);
    }
  }
}

function computeSignedVolume(geo: THREE.BufferGeometry): number {
  const pos = geo.getAttribute("position")!;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const cross = new THREE.Vector3();
  let volume6 = 0;
  for (let i = 0; i + 2 < pos.count; i += 3) {
    a.fromBufferAttribute(pos, i);
    b.fromBufferAttribute(pos, i + 1);
    c.fromBufferAttribute(pos, i + 2);
    cross.crossVectors(b, c);
    volume6 += a.dot(cross);
  }
  return volume6 / 6;
}

function assertOutwardConvexNormals(geo: THREE.BufferGeometry, center: THREE.Vector3, label: string): void {
  const pos = geo.getAttribute("position")!;
  const norm = geo.getAttribute("normal")!;
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const faceN = new THREE.Vector3();
  const triCenter = new THREE.Vector3();
  const outward = new THREE.Vector3();
  const vN = new THREE.Vector3();

  for (let i = 0; i + 2 < pos.count; i += 3) {
    a.fromBufferAttribute(pos, i);
    b.fromBufferAttribute(pos, i + 1);
    c.fromBufferAttribute(pos, i + 2);
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    faceN.crossVectors(e1, e2).normalize();
    triCenter.copy(a).add(b).add(c).multiplyScalar(1 / 3);
    outward.subVectors(triCenter, center);
    expect(faceN.dot(outward), `${label} tri ${i / 3} geometric normal should face outward`).toBeGreaterThan(0);

    for (let k = 0; k < 3; k++) {
      vN.fromBufferAttribute(norm, i + k);
      expect(vN.dot(outward), `${label} vert ${i + k} normal should face outward`).toBeGreaterThan(0);
    }
  }
}

function interpolateSurfaceZAtXY(
  tris: readonly { a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3 }[],
  qx: number,
  qy: number,
): number {
  for (const { a, b, c } of tris) {
    const v0x = b.x - a.x;
    const v0y = b.y - a.y;
    const v1x = c.x - a.x;
    const v1y = c.y - a.y;
    const v2x = qx - a.x;
    const v2y = qy - a.y;
    const det = v0x * v1y - v1x * v0y;
    if (Math.abs(det) < 1e-12) continue;
    const u = (v2x * v1y - v1x * v2y) / det;
    const v = (v0x * v2y - v2x * v0y) / det;
    const w = 1 - u - v;
    if (u >= -1e-6 && v >= -1e-6 && w >= -1e-6) {
      return w * a.z + u * b.z + v * c.z;
    }
  }
  throw new Error(`Point (${qx}, ${qy}) did not fall inside any triangle`);
}

function percentile(values: readonly number[], p: number): number {
  const sorted = values.slice().sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor((sorted.length - 1) * p)));
  return sorted[idx]!;
}

describe("@pressmake/three-runtime/procedural-sculpt", () => {
  it("builds all 6 sculptural primitives + membraneGrid into a normalized SkinnedMesh with zero NaNs", () => {
    const b = createProceduralSculptBuilder({ bakeAO: true });
    const root = b.joint("root", -1, 0, 1.0, 0);
    const chest = b.joint("chest", "root", 0, 1.5, 0);
    const cape = b.joint("cape", chest, 0, 1.4, -0.25);

    b.use(root);
    b.loft(0, 0, [[0.5, 0.35], [1.0, 0.48], [1.45, 0.3]], 0x263244, 8, 0, 0, true);
    b.ball(0, 1.55, 0, 0.32, 0.28, 0.3, 0x3b4a5e, 10);

    b.use(chest);
    b.sweep(
      [
        [0, 1.55, 0.1, 0.14],
        [0.35, 1.85, 0.25, 0.11],
        [0.7, 2.05, 0.1, 0.04],
      ],
      0xc99642,
      7,
    );
    b.plate(
      [
        [-0.25, 1.2],
        [0.25, 1.2],
        [0.32, 1.75],
        [0, 1.9],
        [-0.32, 1.75],
      ],
      0.28,
      0.06,
      0x1a2230,
      0xd9a74c,
      0x2c3b50,
    );
    b.drape(
      [
        [0, 1.6, -0.22, 0.32, 0.04, 0, 0x16385c, 0xd8a84a],
        [0, 1.0, -0.45, 0.45, 0.08, 0.5, 0x102845, 0xd8a84a],
        [0, 0.4, -0.68, 0.55, 0.1, 1.0, 0x0c1e36, 0x62d4ff],
      ],
      cape,
      6,
      [[[[0, 0.5], [0.25, 1.2], [0, 1.7], [-0.25, 1.2]], 0x64dcff, 0.75]],
    );
    b.gem(0, 1.55, 0.36, 0.1, 0.16, 0.08, 0x4ad8ff, 0.95);
    b.membraneGrid([
      [
        { position: [0.3, 1.6, 0], color: 0x122030, secondaryBone: cape, secondaryWeight: 0.2 },
        { position: [1.1, 1.9, -0.2], color: 0x1e3858, glimmer: 0.4, secondaryBone: cape, secondaryWeight: 0.8 },
      ],
      [
        { position: [0.3, 1.2, -0.2], color: 0x101824, secondaryBone: cape, secondaryWeight: 0.3 },
        { position: [1.0, 1.3, -0.5], color: 0x264c78, glimmer: 0.5, secondaryBone: cape, secondaryWeight: 0.9 },
      ],
    ]);

    const rig = b.build({ name: "TestSculpt", materialMode: "rim" });
    expect(rig.mesh).toBeInstanceOf(THREE.SkinnedMesh);
    expect(rig.skeleton.bones).toHaveLength(3);
    expect(rig.stats.bones).toBe(3);
    expect(rig.stats.vertices).toBeGreaterThan(300);
    expect(rig.stats.triangles).toBe(Math.floor(rig.stats.vertices / 3));
    expect(rig.bones.root).toBeInstanceOf(THREE.Bone);
    expect(rig.bones.chest?.parent).toBe(rig.bones.root);

    const geo = rig.mesh.geometry;
    const posAttr = geo.getAttribute("position")!;
    const normAttr = geo.getAttribute("normal")!;
    const colAttr = geo.getAttribute("color")!;
    const skinIdxAttr = geo.getAttribute("skinIndex")!;
    const skinWgtAttr = geo.getAttribute("skinWeight")!;
    const glimAttr = geo.getAttribute("glimmer")!;
    const polAttr = geo.getAttribute("polish")!;

    assertFiniteAttribute(posAttr, "position");
    assertFiniteAttribute(normAttr, "normal");
    assertFiniteAttribute(colAttr, "color");
    assertFiniteAttribute(skinWgtAttr, "skinWeight");
    assertFiniteAttribute(glimAttr, "glimmer");
    assertFiniteAttribute(polAttr, "polish");

    // Verify normalized skin weights & valid bone indices on every vertex
    for (let i = 0; i < skinWgtAttr.count; i++) {
      const sum =
        skinWgtAttr.getX(i) + skinWgtAttr.getY(i) + skinWgtAttr.getZ(i) + skinWgtAttr.getW(i);
      expect(sum).toBeCloseTo(1, 5);
      expect(skinIdxAttr.getX(i)).toBeGreaterThanOrEqual(0);
      expect(skinIdxAttr.getX(i)).toBeLessThan(3);
      expect(skinIdxAttr.getY(i)).toBeGreaterThanOrEqual(0);
      expect(skinIdxAttr.getY(i)).toBeLessThan(3);
    }

    rig.dispose();
  });

  it("bakes non-zero voxel AO shading in crevices across large scales while keeping glowing glimmer bright", () => {
    const b = new ProceduralSculptBuilder({ bakeAO: false });
    b.joint("root", -1, 0, 1.6, 0);
    // Large creature span (>6m) with two closely facing plates forming a recessed crevice
    b.plate(
      [
        [-3.0, 0.2],
        [3.0, 0.2],
        [3.0, 3.0],
        [-3.0, 3.0],
      ],
      0,
      0.12,
      0xc0c0c0,
    );
    b.plate(
      [
        [-2.2, 0.5],
        [2.2, 0.5],
        [2.2, 2.5],
        [-2.2, 2.5],
      ],
      0.34,
      0.12,
      0xc0c0c0,
    );
    b.gem(0, 1.5, 0.45, 0.2, 0.3, 0.2, 0x64dcff, 0.95);

    const unbaked = b.compile();
    const pos = Array.from(unbaked.geometry.getAttribute("position")!.array as Float32Array);
    const norm = Array.from(unbaked.geometry.getAttribute("normal")!.array as Float32Array);
    const colBefore = Array.from(unbaked.geometry.getAttribute("color")!.array as Float32Array);
    const colAfter = colBefore.slice();
    const glim = Array.from(unbaked.geometry.getAttribute("glimmer")!.array as Float32Array);

    bakeVoxelAO(pos, norm, colAfter, glim, { resolution: [64, 64, 96], strength: 0.58 });

    let darkenedVerts = 0;
    let glowVertsPreserved = 0;
    for (let i = 0; i < glim.length; i++) {
      const r0 = colBefore[i * 3]!;
      const r1 = colAfter[i * 3]!;
      if (glim[i]! > 0.3) {
        expect(r1).toBeCloseTo(r0, 6);
        glowVertsPreserved++;
      } else if (r1 < r0 - 1e-4) {
        darkenedVerts++;
      }
    }
    expect(darkenedVerts).toBeGreaterThan(10);
    expect(glowVertsPreserved).toBeGreaterThan(0);
    unbaked.geometry.dispose();
  });

  it("compiles custom rim and PBR sculptural shaders cleanly without syntax errors", () => {
    const rimMat = createSculptedRimMaterial({ rimColor: 0x38bdf8, rimStrength: 0.5 });
    const pbrMat = createSculptedPbrMaterial({ rimColor: 0x60a5fa, minRoughness: 0.2, maxMetalness: 0.8 });

    const mockPhongShader = {
      uniforms: {},
      vertexShader: "#include <color_vertex>",
      fragmentShader: "#include <lights_phong_fragment>\n#include <emissivemap_fragment>\n#include <opaque_fragment>",
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    rimMat.onBeforeCompile(mockPhongShader, {} as THREE.WebGLRenderer);
    expect(mockPhongShader.vertexShader).toContain("vSculptFinish");
    expect(mockPhongShader.fragmentShader).toContain("uSculptRimColor");
    expect(mockPhongShader.fragmentShader).toContain("scPeak");

    const mockPbrShader = {
      uniforms: {},
      vertexShader: "#include <color_vertex>",
      fragmentShader:
        "#include <roughnessmap_fragment>\n#include <metalnessmap_fragment>\n#include <emissivemap_fragment>\n#include <opaque_fragment>",
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    pbrMat.onBeforeCompile(mockPbrShader, {} as THREE.WebGLRenderer);
    expect(mockPbrShader.vertexShader).toContain("vSculptFinish");
    expect(mockPbrShader.fragmentShader).toContain("uSculptMinRough");
    expect(mockPbrShader.fragmentShader).toContain("uSculptMaxMetal");

    rimMat.dispose();
    pbrMat.dispose();
  });

  it("emits positive signed volume and strictly outward normals for plate() across x/y/z axes and mirrored matrices", () => {
    const poly: readonly (readonly [number, number])[] = [
      [-0.6, -0.4],
      [0.8, -0.5],
      [0.9, 0.7],
      [0.0, 1.0],
      [-0.7, 0.5],
    ];
    const centerOffset = 0.25;
    const halfThick = 0.3;
    const cx = poly.reduce((s, p) => s + p[0], 0) / poly.length;
    const cy = poly.reduce((s, p) => s + p[1], 0) / poly.length;

    const mirrorX = new THREE.Matrix4().makeScale(-1, 1, 1);
    const mirrorRotateTranslate = new THREE.Matrix4()
      .makeTranslation(1.2, -0.4, 0.8)
      .multiply(new THREE.Matrix4().makeRotationZ(0.45))
      .multiply(new THREE.Matrix4().makeScale(1, -1, 1));

    const cases: readonly {
      label: string;
      axis: "z" | "x" | "y";
      matrix?: THREE.Matrix4;
    }[] = [
      { label: "axis=z", axis: "z" },
      { label: "axis=x", axis: "x" },
      { label: "axis=y", axis: "y" },
      { label: "axis=z mirrored", axis: "z", matrix: mirrorX },
      { label: "axis=x mirrored", axis: "x", matrix: mirrorX },
      { label: "axis=y mirrored+rotated", axis: "y", matrix: mirrorRotateTranslate },
    ];

    let refVolume: number | null = null;
    for (const tc of cases) {
      const b = createProceduralSculptBuilder({ bakeAO: false });
      b.joint("root", -1, 0, 0, 0);
      b.plate(poly, centerOffset, halfThick, 0x3b4a5e, 0xd9a74c, 0x2c3b50, 0, {
        axis: tc.axis,
        matrix: tc.matrix,
      });
      const compiled = b.compile();
      const vol = computeSignedVolume(compiled.geometry);
      expect(vol, `${tc.label} signed volume must be strictly positive`).toBeGreaterThan(0.5);
      if (refVolume === null) {
        refVolume = vol;
      } else {
        expect(vol, `${tc.label} volume magnitude should match axis=z`).toBeCloseTo(refVolume, 5);
      }

      const center =
        tc.axis === "x"
          ? new THREE.Vector3(centerOffset, cy, cx)
          : tc.axis === "y"
            ? new THREE.Vector3(cx, centerOffset, cy)
            : new THREE.Vector3(cx, cy, centerOffset);
      if (tc.matrix) center.applyMatrix4(tc.matrix);
      assertOutwardConvexNormals(compiled.geometry, center, tc.label);
      compiled.geometry.dispose();
    }
  });

  it("keeps double-sided emitQuad diagonals identical on non-coplanar membraneGrid and drape surfaces", () => {
    const b = createProceduralSculptBuilder({ bakeAO: false, verticalShading: false });
    b.joint("root", -1, 0, 0, 0);
    // Strongly non-coplanar twisted quad: a=(0,0,0), b=(1,0,0), c=(1,1,1), d=(0,1,0)
    b.membraneGrid(
      [
        [
          { position: [0, 0, 0], color: 0x336699 },
          { position: [1, 0, 0], color: 0x336699 },
        ],
        [
          { position: [0, 1, 0], color: 0x336699 },
          { position: [1, 1, 1], color: 0x336699 },
        ],
      ],
      { doubleSided: true },
    );

    const compiled = b.compile();
    const pos = compiled.geometry.getAttribute("position")!;
    const norm = compiled.geometry.getAttribute("normal")!;
    expect(compiled.triangleCount).toBe(4);

    const frontTris: { a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3; n: THREE.Vector3 }[] = [];
    const backTris: { a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3; n: THREE.Vector3 }[] = [];
    for (let i = 0; i < pos.count; i += 3) {
      const a = new THREE.Vector3().fromBufferAttribute(pos, i);
      const bV = new THREE.Vector3().fromBufferAttribute(pos, i + 1);
      const c = new THREE.Vector3().fromBufferAttribute(pos, i + 2);
      const n = new THREE.Vector3().fromBufferAttribute(norm, i);
      if (n.z >= 0) frontTris.push({ a, b: bV, c, n });
      else backTris.push({ a, b: bV, c, n });
    }
    expect(frontTris).toHaveLength(2);
    expect(backTris).toHaveLength(2);

    const zFront = interpolateSurfaceZAtXY(frontTris, 0.5, 0.5);
    const zBack = interpolateSurfaceZAtXY(backTris, 0.5, 0.5);
    expect(zFront).toBeCloseTo(0.5, 6);
    expect(Math.abs(zFront - zBack)).toBeLessThan(1e-6);

    // Every front triangle must pair with a back triangle having strictly opposite normal
    for (let t = 0; t < frontTris.length; t++) {
      expect(frontTris[t]!.n.dot(backTris[t]!.n)).toBeCloseTo(-1, 6);
    }
    compiled.geometry.dispose();

    // Verify double-sided drape() also pairs front and back triangles with strictly opposite normals
    const db = createProceduralSculptBuilder({ bakeAO: false, verticalShading: false });
    const root = db.joint("root", -1, 0, 1.2, 0);
    const tail = db.joint("tail", root, 0, 0.6, -0.3);
    db.use(root);
    db.drape(
      [
        [0, 1.4, -0.2, 0.4, 0.12, 0.0, 0x16385c, 0xd8a84a],
        [0, 0.6, -0.5, 0.6, 0.28, 1.0, 0x102845, 0xd8a84a],
      ],
      tail,
      3,
      null,
      { doubleSided: true },
    );
    const dComp = db.compile();
    const dPos = dComp.geometry.getAttribute("position")!;
    const dNorm = dComp.geometry.getAttribute("normal")!;
    // Emitted in pairs per quad: 2 front tris followed by 2 back tris
    expect(dComp.triangleCount % 4).toBe(0);
    for (let q = 0; q < dComp.triangleCount; q += 4) {
      for (let sub = 0; sub < 2; sub++) {
        const fIdx = (q + sub) * 3;
        const bIdx = (q + 2 + sub) * 3;
        const nFront = new THREE.Vector3().fromBufferAttribute(dNorm, fIdx);
        const nBack = new THREE.Vector3().fromBufferAttribute(dNorm, bIdx);
        expect(nFront.dot(nBack)).toBeCloseTo(-1, 6);
        // Same centroid proves coincident triangles along the same diagonal
        const cF = new THREE.Vector3()
          .fromBufferAttribute(dPos, fIdx)
          .add(new THREE.Vector3().fromBufferAttribute(dPos, fIdx + 1))
          .add(new THREE.Vector3().fromBufferAttribute(dPos, fIdx + 2))
          .multiplyScalar(1 / 3);
        const cB = new THREE.Vector3()
          .fromBufferAttribute(dPos, bIdx)
          .add(new THREE.Vector3().fromBufferAttribute(dPos, bIdx + 1))
          .add(new THREE.Vector3().fromBufferAttribute(dPos, bIdx + 2))
          .multiplyScalar(1 / 3);
        expect(cF.distanceTo(cB)).toBeLessThan(1e-6);
      }
    }
    dComp.geometry.dispose();
  });

  it("emits exact planar face normals on smooth loft() and sweep() end caps and supports openEnds", () => {
    const sides = 8;

    // 1. Smooth loft with default caps
    const loftCapped = createProceduralSculptBuilder({ bakeAO: false });
    loftCapped.joint("root", -1, 0, 1.0, 0);
    loftCapped.loft(0, 0, [[0, 0.5], [1, 0.6], [2, 0.4]], 0x3b4a5e, sides, 0, 0, true);
    const lcComp = loftCapped.compile();
    const lcPos = lcComp.geometry.getAttribute("position")!;
    const lcNorm = lcComp.geometry.getAttribute("normal")!;
    const expectedSideTris = sides * 2 * 2;
    const expectedCapTris = (sides - 2) * 2;
    expect(lcComp.triangleCount).toBe(expectedSideTris + expectedCapTris);

    let bottomCapVerts = 0;
    let topCapVerts = 0;
    for (let i = 0; i < lcPos.count; i += 3) {
      const y0 = lcPos.getY(i);
      const y1 = lcPos.getY(i + 1);
      const y2 = lcPos.getY(i + 2);
      if (Math.abs(y0) < 1e-6 && Math.abs(y1) < 1e-6 && Math.abs(y2) < 1e-6) {
        for (let k = 0; k < 3; k++) {
          expect(lcNorm.getX(i + k)).toBeCloseTo(0, 6);
          expect(lcNorm.getY(i + k)).toBeCloseTo(-1, 6);
          expect(lcNorm.getZ(i + k)).toBeCloseTo(0, 6);
          bottomCapVerts++;
        }
      } else if (Math.abs(y0 - 2) < 1e-6 && Math.abs(y1 - 2) < 1e-6 && Math.abs(y2 - 2) < 1e-6) {
        for (let k = 0; k < 3; k++) {
          expect(lcNorm.getX(i + k)).toBeCloseTo(0, 6);
          expect(lcNorm.getY(i + k)).toBeCloseTo(1, 6);
          expect(lcNorm.getZ(i + k)).toBeCloseTo(0, 6);
          topCapVerts++;
        }
      }
    }
    expect(bottomCapVerts).toBe((sides - 2) * 3);
    expect(topCapVerts).toBe((sides - 2) * 3);
    lcComp.geometry.dispose();

    // 2. Smooth loft with openEnds: true omits all end caps
    const loftOpen = createProceduralSculptBuilder({ bakeAO: false });
    loftOpen.joint("root", -1, 0, 1.0, 0);
    loftOpen.loft(0, 0, [[0, 0.5], [1, 0.6], [2, 0.4]], 0x3b4a5e, sides, 0, 0, true, {
      openEnds: true,
    });
    const loComp = loftOpen.compile();
    expect(loComp.triangleCount).toBe(expectedSideTris);
    loComp.geometry.dispose();

    // 3. Smooth sweep along +X with default caps emits exact (-1,0,0) / (+1,0,0) cap normals
    const sweepCapped = createProceduralSculptBuilder({ bakeAO: false });
    sweepCapped.joint("root", -1, 0, 1.0, 0);
    sweepCapped.sweep(
      [
        [0, 1, 0, 0.3],
        [1, 1, 0, 0.28],
        [2, 1, 0, 0.22],
      ],
      0xc99642,
      sides,
      0,
      { smoothNormals: true },
    );
    const scComp = sweepCapped.compile();
    const scPos = scComp.geometry.getAttribute("position")!;
    const scNorm = scComp.geometry.getAttribute("normal")!;
    expect(scComp.triangleCount).toBe(expectedSideTris + expectedCapTris);

    let startCapVerts = 0;
    let endCapVerts = 0;
    for (let i = 0; i < scPos.count; i += 3) {
      const x0 = scPos.getX(i);
      const x1 = scPos.getX(i + 1);
      const x2 = scPos.getX(i + 2);
      if (Math.abs(x0) < 1e-6 && Math.abs(x1) < 1e-6 && Math.abs(x2) < 1e-6) {
        for (let k = 0; k < 3; k++) {
          expect(scNorm.getX(i + k)).toBeCloseTo(-1, 6);
          expect(scNorm.getY(i + k)).toBeCloseTo(0, 6);
          expect(scNorm.getZ(i + k)).toBeCloseTo(0, 6);
          startCapVerts++;
        }
      } else if (Math.abs(x0 - 2) < 1e-6 && Math.abs(x1 - 2) < 1e-6 && Math.abs(x2 - 2) < 1e-6) {
        for (let k = 0; k < 3; k++) {
          expect(scNorm.getX(i + k)).toBeCloseTo(1, 6);
          expect(scNorm.getY(i + k)).toBeCloseTo(0, 6);
          expect(scNorm.getZ(i + k)).toBeCloseTo(0, 6);
          endCapVerts++;
        }
      }
    }
    expect(startCapVerts).toBe((sides - 2) * 3);
    expect(endCapVerts).toBe((sides - 2) * 3);
    scComp.geometry.dispose();

    // 4. Smooth sweep with openEnds: true omits all end caps cleanly
    const sweepOpen = createProceduralSculptBuilder({ bakeAO: false });
    sweepOpen.joint("root", -1, 0, 1.0, 0);
    sweepOpen.sweep(
      [
        [0, 1, 0, 0.3],
        [1, 1, 0, 0.28],
        [2, 1, 0, 0.22],
      ],
      0xc99642,
      sides,
      0,
      { smoothNormals: true, openEnds: true },
    );
    const soComp = sweepOpen.compile();
    expect(soComp.triangleCount).toBe(expectedSideTris);
    soComp.geometry.dispose();
  });

  it("handles descending loft() ring order with positive signed volume, outward FrontSide winding, and capStart/capEnd semantics", () => {
    const sides = 9;
    const ascRings = [
      [0.0, 0.45, 0.38, 0.06, -0.04],
      [1.0, 0.68, 0.52, -0.05, 0.08],
      [2.0, 0.34, 0.29, 0.04, 0.02],
    ] as const;
    const descRings = [...ascRings].reverse();

    const buildLoft = (
      rings: readonly (readonly [number, number, number, number, number])[],
      options?: { capStart?: boolean; capEnd?: boolean; openEnds?: boolean },
    ) => {
      const b = createProceduralSculptBuilder({ bakeAO: false });
      b.joint("root", -1, 0, 1.0, 0);
      b.loft(0, 0, rings, 0x3b4a5e, sides, 0, 0, true, options);
      return b.compile();
    };

    const ascComp = buildLoft(ascRings);
    const descComp = buildLoft(descRings);
    const ascVol = computeSignedVolume(ascComp.geometry);
    const descVol = computeSignedVolume(descComp.geometry);

    expect(ascVol).toBeGreaterThan(0.5);
    expect(descVol).toBeGreaterThan(0.5);
    expect(descVol).toBeCloseTo(ascVol, 5);

    const inspectCaps = (geo: THREE.BufferGeometry) => {
      const pos = geo.getAttribute("position")!;
      const norm = geo.getAttribute("normal")!;
      const a = new THREE.Vector3();
      const bV = new THREE.Vector3();
      const c = new THREE.Vector3();
      const faceN = new THREE.Vector3();
      let topCapTris = 0;
      let bottomCapTris = 0;
      let sideTris = 0;

      for (let i = 0; i < pos.count; i += 3) {
        a.fromBufferAttribute(pos, i);
        bV.fromBufferAttribute(pos, i + 1);
        c.fromBufferAttribute(pos, i + 2);
        faceN.crossVectors(bV.clone().sub(a), c.clone().sub(a)).normalize();

        if (Math.abs(a.y - 2.0) < 1e-6 && Math.abs(bV.y - 2.0) < 1e-6 && Math.abs(c.y - 2.0) < 1e-6) {
          expect(faceN.y).toBeCloseTo(1, 6);
          for (let k = 0; k < 3; k++) {
            expect(norm.getY(i + k)).toBeCloseTo(1, 6);
          }
          topCapTris++;
        } else if (Math.abs(a.y) < 1e-6 && Math.abs(bV.y) < 1e-6 && Math.abs(c.y) < 1e-6) {
          expect(faceN.y).toBeCloseTo(-1, 6);
          for (let k = 0; k < 3; k++) {
            expect(norm.getY(i + k)).toBeCloseTo(-1, 6);
          }
          bottomCapTris++;
        } else {
          // Side triangle: geometric face normal must agree with outward radial normal from loft centerline
          const centerY = (a.y + bV.y + c.y) / 3;
          const triCenter = a.clone().add(bV).add(c).multiplyScalar(1 / 3);
          const radial = new THREE.Vector3(triCenter.x, 0, triCenter.z);
          if (radial.lengthSq() > 1e-6) {
            expect(faceN.dot(radial), `side tri at y=${centerY.toFixed(2)} must face outward`).toBeGreaterThan(0);
          }
          sideTris++;
        }
      }
      return { topCapTris, bottomCapTris, sideTris };
    };

    const ascCaps = inspectCaps(ascComp.geometry);
    const descCaps = inspectCaps(descComp.geometry);
    expect(ascCaps).toEqual({ topCapTris: sides - 2, bottomCapTris: sides - 2, sideTris: sides * 4 });
    expect(descCaps).toEqual({ topCapTris: sides - 2, bottomCapTris: sides - 2, sideTris: sides * 4 });

    // In descending order, rings[0] is top (y=2) and rings[last] is bottom (y=0):
    // capStart: false omits ONLY top; capEnd: false omits ONLY bottom.
    const descNoStart = buildLoft(descRings, { capStart: false });
    expect(inspectCaps(descNoStart.geometry)).toEqual({
      topCapTris: 0,
      bottomCapTris: sides - 2,
      sideTris: sides * 4,
    });
    const descNoEnd = buildLoft(descRings, { capEnd: false });
    expect(inspectCaps(descNoEnd.geometry)).toEqual({
      topCapTris: sides - 2,
      bottomCapTris: 0,
      sideTris: sides * 4,
    });

    ascComp.geometry.dispose();
    descComp.geometry.dispose();
    descNoStart.geometry.dispose();
    descNoEnd.geometry.dispose();
  });

  it("supports stylized-classic rim preset, guards shininess finiteness/runtime mutation, and removes view epsilon bias", () => {
    const compileMock = (mat: THREE.MeshPhongMaterial) => {
      const shader = {
        uniforms: {} as Record<string, { value: unknown }>,
        vertexShader: "#include <color_vertex>",
        fragmentShader:
          "#include <lights_phong_fragment>\n#include <emissivemap_fragment>\n#include <opaque_fragment>",
      } as unknown as THREE.WebGLProgramParametersWithUniforms;
      mat.onBeforeCompile(shader, {} as THREE.WebGLRenderer);
      return shader;
    };

    const classicMat = createSculptedRimMaterial({ preset: "stylized-classic" });
    expect(classicMat.specular.getHex()).toBe(0xb4bbca);
    expect(classicMat.shininess).toBe(31);
    const classicShader = compileMock(classicMat);
    const cu = classicShader.uniforms as Record<string, { value: unknown }>;
    expect(cu.uSculptSpecularSlope?.value).toBeCloseTo(0.51, 6);
    expect(cu.uSculptBaseShininess?.value).toBeCloseTo(31.0, 6);
    expect(cu.uSculptShininessMin?.value).toBeCloseTo(13.0, 6);
    expect(cu.uSculptShininessMax?.value).toBeCloseTo(54.0, 6);
    expect(cu.uSculptSpecularColorMix?.value).toBeCloseTo(0.39, 6);
    const rimColor = cu.uSculptRimColor?.value as THREE.Color;
    expect(rimColor.r).toBeCloseTo(0.016, 6);
    expect(rimColor.g).toBeCloseTo(0.027, 6);
    expect(rimColor.b).toBeCloseTo(0.047, 6);
    expect(cu.uSculptRimStrength?.value).toBeCloseTo(1.0, 6);
    expect(cu.uSculptRimEcho?.value).toBeCloseTo(0.32, 6);
    expect(cu.uSculptAmbientLift?.value).toBeCloseTo(0.055, 6);
    expect(cu.uSculptGlimmerStrength?.value).toBeCloseTo(0.78, 6);
    expect(cu.uSculptHighlightThresh?.value).toBeCloseTo(0.68, 6);
    expect(cu.uSculptHighlightRolloff?.value).toBeCloseTo(3.1, 6);

    // Classic preset uses exact zero-guarded normalize(vViewPosition) without additive + vec3(1e-5) bias
    expect(classicShader.fragmentShader).not.toContain("vViewPosition + vec3(1e-5)");
    expect(classicShader.fragmentShader).toContain("length(vViewPosition) > 0.0");
    expect(classicShader.fragmentShader).toContain("normalize(vViewPosition)");

    // Dynamic shininess scaling uses Three.js built-in `shininess` uniform + safe upper clamp
    expect(classicShader.fragmentShader).toContain("min(max(shininess, 1.0), 1024.0)");
    expect(classicShader.fragmentShader).toContain("scSafeShininess / uSculptBaseShininess");
    expect(classicShader.fragmentShader).toContain(
      "clamp(mix(uSculptShininessMin, uSculptShininessMax, vSculptFinish.y) * scShininessScale, 1.0, 2048.0)",
    );

    // Default preset retains backward-compatible view expression
    const defaultMat = createSculptedRimMaterial();
    const defaultShader = compileMock(defaultMat);
    expect(defaultShader.fragmentShader).toContain("vViewPosition + vec3(1e-5)");

    // Extreme, non-finite, negative, and valid shininess inputs across both presets stay finite and clamped
    for (const preset of ["default", "stylized-classic"] as const) {
      const base = preset === "stylized-classic" ? 31 : 32;
      const cases: readonly [number, number][] = [
        [0, 1],
        [-4, 1],
        [Number.NaN, base],
        [Number.POSITIVE_INFINITY, base],
        [Number.NEGATIVE_INFINITY, base],
        [2e38, 1024],
        [Number.MAX_VALUE, 1024],
        [16, 16],
        [64, 64],
      ];
      for (const [input, expected] of cases) {
        const m = createSculptedRimMaterial({ preset, shininess: input });
        expect(m.shininess, `${preset} shininess=${String(input)}`).toBe(expected);
        expect(Number.isFinite(m.shininess)).toBe(true);
        const s = compileMock(m);
        for (const [uKey, uObj] of Object.entries(s.uniforms)) {
          if (typeof uObj.value === "number") {
            expect(Number.isFinite(uObj.value), `${preset} uniform ${uKey}`).toBe(true);
          }
        }
        m.dispose();
      }
    }

    // Runtime mutation of `mat.shininess` updates safely and matches constructor-configured material
    const mutatedMat = createSculptedRimMaterial();
    const constructed64 = createSculptedRimMaterial({ shininess: 64 });
    mutatedMat.shininess = 64;
    expect(mutatedMat.shininess).toBe(constructed64.shininess);
    expect(compileMock(mutatedMat).fragmentShader).toBe(compileMock(constructed64).fragmentShader);

    mutatedMat.shininess = 2e38;
    expect(mutatedMat.shininess).toBe(1024);
    mutatedMat.shininess = Number.NaN;
    expect(mutatedMat.shininess).toBe(32);
    mutatedMat.shininess = -10;
    expect(mutatedMat.shininess).toBe(1);

    classicMat.dispose();
    defaultMat.dispose();
    mutatedMat.dispose();
    constructed64.dispose();
  });

  it("calibrates default sparse bakeVoxelAO scale cap (14 vox/u) on boss-scale mesh vs dense with zero NaNs", () => {
    // Representative ~2.6 x 3.0 x 2.0 multi-part articulated boss fixture
    const b = createProceduralSculptBuilder({ bakeAO: false });
    b.joint("root", -1, 0, 1.35, 0);
    b.loft(
      0,
      0,
      [
        [0.15, 0.52, 0.44],
        [0.95, 0.77, 0.62],
        [1.65, 0.74, 0.58],
        [2.25, 0.42, 0.4],
      ],
      0x8899aa,
      9,
    );
    b.loft(
      0,
      0.14,
      [
        [0.65, 0.68, 0.55],
        [1.35, 0.82, 0.64],
        [1.95, 0.66, 0.52],
      ],
      0x8899aa,
      9,
    );
    b.loft(0, 0.16, [[2.05, 0.44, 0.42], [2.42, 0.48, 0.46], [2.68, 0.32, 0.34]], 0x8899aa, 8);
    b.ball(0, 0.45, 0.05, 0.52, 0.34, 0.44, 0x8899aa, 10);
    b.ball(0, 2.02, 0.25, 0.34, 0.26, 0.32, 0x8899aa, 10);
    for (const side of [-1, 1] as const) {
      b.ball(side * 0.72, 1.75, 0.06, 0.36, 0.32, 0.34, 0x8899aa, 10);
      b.ball(side * 0.42, 0.65, 0.04, 0.32, 0.34, 0.32, 0x8899aa, 10);
      b.sweep(
        [
          [side * 0.45, 0.68, 0.05, 0.26],
          [side * 0.52, 0.32, 0.14, 0.24],
          [side * 0.55, 0.02, 0.22, 0.28],
        ],
        0x8899aa,
        7,
      );
      b.sweep(
        [
          [side * 0.68, 1.78, 0.05, 0.3],
          [side * 0.96, 1.25, 0.2, 0.27],
          [side * 1.05, 0.52, 0.34, 0.24],
        ],
        0x8899aa,
        7,
      );
      b.sweep(
        [
          [side * 0.65, 1.88, -0.05, 0.24],
          [side * 1.05, 1.55, -0.15, 0.2],
          [side * 1.18, 1.1, -0.05, 0.15],
        ],
        0x8899aa,
        7,
      );
      b.plate(
        [
          [side * 0.22, 0.85],
          [side * 1.05, 0.98],
          [side * 0.98, 1.92],
          [side * 0.22, 1.85],
        ],
        0.52,
        0.1,
        0x8899aa,
      );
      b.plate(
        [
          [side * 0.22, 0.85],
          [side * 1.05, 0.98],
          [side * 0.98, 1.92],
          [side * 0.22, 1.85],
        ],
        -0.52,
        0.1,
        0x8899aa,
      );
      for (let h = 0; h < 3; h++) {
        b.sweep(
          [
            [side * (0.28 + h * 0.14), 2.15 + h * 0.08, -0.08 - h * 0.06, 0.16],
            [side * (0.72 + h * 0.18), 2.55 + h * 0.06, -0.22 - h * 0.08, 0.11],
            [side * (1.05 + h * 0.12), 2.88 - h * 0.05, -0.15 - h * 0.08, 0.04],
          ],
          0x8899aa,
          7,
        );
      }
    }
    for (let s = 0; s < 3; s++) {
      b.sweep(
        [
          [0, 0.95 + s * 0.42, -0.46, 0.18],
          [0, 1.22 + s * 0.42, -0.88, 0.12],
          [0, 1.48 + s * 0.42, -1.18, 0.04],
        ],
        0x8899aa,
        5,
      );
    }

    const compiled = b.compile();
    const pos = Array.from(compiled.geometry.getAttribute("position")!.array as Float32Array);
    const norm = Array.from(compiled.geometry.getAttribute("normal")!.array as Float32Array);
    const colBase = Array.from(compiled.geometry.getAttribute("color")!.array as Float32Array);
    const glim = Array.from(compiled.geometry.getAttribute("glimmer")!.array as Float32Array);

    const colDefault = colBase.slice();
    const colSparse = colBase.slice();
    const colSparse14 = colBase.slice();
    const colSparseUncapped = colBase.slice();
    const colDense = colBase.slice();

    bakeVoxelAO(pos, norm, colDefault, glim);
    bakeVoxelAO(pos, norm, colSparse, glim, { sampling: "sparse" });
    bakeVoxelAO(pos, norm, colSparse14, glim, { sampling: "sparse", voxelScale: 14 });
    bakeVoxelAO(pos, norm, colSparseUncapped, glim, { sampling: "sparse", voxelScale: 19.4 });
    bakeVoxelAO(pos, norm, colDense, glim, { sampling: "dense" });

    // Default must match explicit "sparse"
    expect(colDefault).toEqual(colSparse);

    const sparseRedDrop: number[] = [];
    const sparse14RedDrop: number[] = [];
    const sparseUncappedRedDrop: number[] = [];
    const denseRedDrop: number[] = [];
    for (let i = 0; i < glim.length; i++) {
      const r0 = colBase[i * 3]!;
      const rS = colSparse[i * 3]!;
      const rS14 = colSparse14[i * 3]!;
      const rSU = colSparseUncapped[i * 3]!;
      const rD = colDense[i * 3]!;
      expect(Number.isFinite(rS)).toBe(true);
      expect(Number.isFinite(rS14)).toBe(true);
      expect(Number.isFinite(rD)).toBe(true);
      expect(Number.isFinite(colSparse[i * 3 + 1]!)).toBe(true);
      expect(Number.isFinite(colDense[i * 3 + 2]!)).toBe(true);
      if (r0 > 1e-6) {
        sparseRedDrop.push((r0 - rS) / r0);
        sparse14RedDrop.push((r0 - rS14) / r0);
        sparseUncappedRedDrop.push((r0 - rSU) / r0);
        denseRedDrop.push((r0 - rD) / r0);
      }
    }

    const p90Sparse = percentile(sparseRedDrop, 0.9);
    const p90Sparse14 = percentile(sparse14RedDrop, 0.9);
    const p90SparseUncapped = percentile(sparseUncappedRedDrop, 0.9);
    const p90Dense = percentile(denseRedDrop, 0.9);

    // Default sparse caps auto-fit at 14 vox/u so P90 aligns with classic ~17.8% target & explicit voxelScale=14
    expect(p90Sparse).toBeGreaterThan(0.15);
    expect(p90Sparse).toBeLessThan(0.21);
    expect(Math.abs(p90Sparse - p90Sparse14)).toBeLessThan(0.015);
    expect(p90Sparse - p90SparseUncapped).toBeGreaterThan(0.05);
    expect(p90Dense - p90Sparse).toBeGreaterThan(0.05);

    // Extreme fixed voxelScale out-of-bounds coordinates must remain finite (per-axis skip preserved)
    for (const sampling of ["sparse", "dense"] as const) {
      const colOob = colBase.slice();
      bakeVoxelAO(pos, norm, colOob, glim, { voxelScale: 120, sampling });
      for (const v of colOob) {
        expect(Number.isFinite(v)).toBe(true);
      }
    }

    compiled.geometry.dispose();
  });
});

describe("@pressmake/three-runtime/rig — analytical 2-bone gait/arm IK & secondary bone dynamics", () => {
  it("solves 2-bone leg gait IK with flat-ground ankle counter-rotation and zero NaN", () => {
    const stanceResult = solveTwoBoneLegGaitIk({
      stridePhase: 0.15,
      strideBlend: 0.9,
      dutyFactor: 0.35,
      hipToAnkleY: 0.92,
      thighLength: 0.53,
      shinLength: 0.5,
      stepLength: 0.45,
    });
    expect(stanceResult.stance).toBe(true);
    expect(stanceResult.liftArc).toBe(0);
    // During stance, anklePitch exactly counter-rotates hipPitch + kneeBend to keep sole flat
    expect(stanceResult.hipPitch + stanceResult.kneeBend + stanceResult.anklePitch).toBeCloseTo(0, 6);
    expect(Number.isFinite(stanceResult.hipPitch)).toBe(true);
    expect(Number.isFinite(stanceResult.kneeBend)).toBe(true);

    const swingResult = solveTwoBoneLegGaitIk({
      stridePhase: 0.68,
      strideBlend: 1.0,
      hipToAnkleY: 0.92,
      thighLength: 0.53,
      shinLength: 0.5,
      stepLength: 0.45,
    });
    expect(swingResult.stance).toBe(false);
    expect(swingResult.liftArc).toBeGreaterThan(0.5);
    expect(swingResult.footY).toBeLessThan(0.92);

    // Extreme unreachable / degenerate inputs must still produce 0 NaNs
    const extreme = solveTwoBoneLegGaitIk({
      stridePhase: Number.NaN,
      strideBlend: 5,
      hipToAnkleY: 99,
      thighLength: 0.2,
      shinLength: 0.2,
      stepLength: 10,
    });
    expect(Number.isFinite(extreme.hipPitch)).toBe(true);
    expect(Number.isFinite(extreme.kneeBend)).toBe(true);
    expect(Number.isFinite(extreme.anklePitch)).toBe(true);
  });

  it("solves 2-bone arm aim IK accurately with pole vector & slerp blend", () => {
    const shoulder = new THREE.Bone();
    const elbow = new THREE.Bone();
    const hand = new THREE.Bone();
    shoulder.position.set(0.3, 1.6, 0);
    shoulder.userData.origin = shoulder.position.clone();
    elbow.position.set(0, -0.43, 0);
    hand.position.set(0, -0.4, 0);
    shoulder.add(elbow);
    elbow.add(hand);

    const target = new THREE.Vector3(0.45, 1.55, 0.62);
    const handGoal = new THREE.Quaternion().setFromEuler(new THREE.Euler(-0.1, 0.2, 0));
    const solved = solveTwoBoneArmAimIk(shoulder, elbow, hand, {
      targetLocal: target,
      upperLength: 0.43,
      lowerLength: 0.4,
      poleHint: [1, -0.4, -0.5],
      handOrientation: handGoal,
      blend: 1.0,
    });

    expect(solved.reachable).toBe(true);
    shoulder.updateMatrixWorld(true);
    const endPos = new THREE.Vector3();
    hand.getWorldPosition(endPos);
    expect(endPos.distanceTo(target)).toBeLessThan(0.015);
    expect(Number.isFinite(shoulder.quaternion.x)).toBe(true);
    expect(Number.isFinite(elbow.quaternion.w)).toBe(true);
    expect(Number.isFinite(hand.quaternion.z)).toBe(true);

    // Unreachable target clamps cleanly without NaN
    const far = solveTwoBoneArmAimIk(shoulder, elbow, hand, {
      targetLocal: [10, 10, 10],
      upperLength: 0.43,
      lowerLength: 0.4,
      blend: 0.5,
    });
    expect(far.reachable).toBe(false);
    expect(far.reachDistance).toBeLessThanOrEqual(0.83);
    expect(Number.isFinite(far.upperQuat.w)).toBe(true);
  });

  it("updates spring-damped secondary bone chains smoothly and resets cleanly", () => {
    const tail1 = new THREE.Bone();
    const tail2 = new THREE.Bone();
    const tail3 = new THREE.Bone();
    tail1.rotation.set(0.1, 0, 0);
    const ctrl = createSecondaryBoneDynamics({
      bones: [tail1, tail2, tail3],
      stiffness: 42,
      damping: 8,
      flutterAmp: 0.08,
    });

    for (let step = 0; step < 30; step++) {
      ctrl.update({ forwardSpeed: 5, lateralRate: 1.2, timeSec: step * (1 / 60) }, 1 / 60);
    }
    expect(Math.abs(tail1.rotation.x - 0.1)).toBeGreaterThan(0.02);
    expect(Math.abs(tail3.rotation.y)).toBeGreaterThan(Math.abs(tail1.rotation.y));
    expect(Number.isFinite(tail3.rotation.z)).toBe(true);

    ctrl.reset();
    expect(tail1.rotation.x).toBeCloseTo(0.1, 6);
    expect(tail2.rotation.y).toBeCloseTo(0, 6);
    expect(tail3.rotation.z).toBeCloseTo(0, 6);
  });
});

describe("@pressmake/three-runtime/procedural-foliage", () => {
  it("constructs organic trees, flagstones, rocks, ground AO, and wind/occluder shaders cleanly", () => {
    const atlas = createFoliageAtlasTexture({ seed: 42, anisotropy: 4 });
    const paper = createPaperNoiseTexture(99);
    expect(atlas).toBeInstanceOf(THREE.Texture);
    expect(paper).toBeInstanceOf(THREE.DataTexture);

    const trunks = createProceduralFoliageBuilder();
    const leaves = createProceduralFoliageBuilder();
    addOrganicTree(trunks, leaves, {
      x: 0,
      y: 0,
      z: 0,
      radius: 1.8,
      height: 5.0,
      kind: "pine",
      palette: FOLIAGE_THEME_PALETTES.deepPine,
    });
    addOrganicTree(trunks, leaves, {
      x: 5,
      y: 0,
      z: 2,
      radius: 2.0,
      height: 4.6,
      kind: "broadleaf",
      palette: FOLIAGE_THEME_PALETTES.highlandBroadleaf,
    });
    trunks.addBeveledFlagstone(2, 2, 0.4, 0.5, 0.35, 0x6b7785);
    trunks.addSculptedRock(-3, 0, 1, 0.9, 1.1, 0x455358);
    leaves.addShrubOrGrassTuft(1, 0, -2, 0.5, 0x80a85c, 0x264226, undefined, true);

    const trunkGeo = trunks.toGeometry();
    const leafGeo = leaves.toGeometry();
    expect(trunkGeo.getAttribute("position")!.count).toBeGreaterThan(100);
    expect(leafGeo.getAttribute("uv")!.count).toBe(leafGeo.getAttribute("position")!.count);
    assertFiniteAttribute(trunkGeo.getAttribute("position")!, "trunk.position");
    assertFiniteAttribute(leafGeo.getAttribute("position")!, "leaf.position");

    // Verify terrain vertex AO stamping darkens nearby vertices
    const terrainGeo = new THREE.PlaneGeometry(10, 10, 10, 10);
    terrainGeo.rotateX(-Math.PI / 2);
    const vCount = terrainGeo.getAttribute("position")!.count;
    const white = new Float32Array(vCount * 3).fill(1);
    terrainGeo.setAttribute("color", new THREE.BufferAttribute(white, 3));
    const affected = bakeTerrainVertexAO(terrainGeo, [{ x: 0, z: 0, radius: 3.0, strength: 0.7 }]);
    expect(affected).toBeGreaterThan(5);

    // Verify foliage & terrain shader hooks compile cleanly
    const foliageHandle = createOrganicFoliageMaterial({
      atlas,
      paperNoise: paper,
      enableOccluderFade: true,
    });
    foliageHandle.update(1.5, [2, 1.2, -1]);
    expect(foliageHandle.uniforms.uTime.value).toBe(1.5);
    expect(foliageHandle.uniforms.uHeroCenter.value.x).toBe(2);

    const mockLeafShader = {
      uniforms: {},
      vertexShader: "#include <begin_vertex>\n#include <project_vertex>",
      fragmentShader: "#include <color_fragment>",
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    foliageHandle.material.onBeforeCompile(mockLeafShader, {} as THREE.WebGLRenderer);
    expect(mockLeafShader.vertexShader).toContain("uFoliageTime");
    expect(mockLeafShader.vertexShader).toContain("vOccluderHeroDelta");
    expect(mockLeafShader.fragmentShader).toContain("discard");

    const terrainMat = createPainterlyTerrainShaderMaterial({ paperNoise: paper });
    const mockTerrainShader = {
      uniforms: {},
      vertexShader: "#include <begin_vertex>",
      fragmentShader: "#include <color_fragment>",
    } as unknown as THREE.WebGLProgramParametersWithUniforms;
    terrainMat.onBeforeCompile(mockTerrainShader, {} as THREE.WebGLRenderer);
    expect(mockTerrainShader.fragmentShader).toContain("uTerrainPaper");

    trunkGeo.dispose();
    leafGeo.dispose();
    terrainGeo.dispose();
    foliageHandle.dispose();
    terrainMat.dispose();
    atlas.dispose();
    paper.dispose();
  });
});
