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
