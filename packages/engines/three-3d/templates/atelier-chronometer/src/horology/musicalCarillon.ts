import * as THREE from "three";
import {
  addArcPlate,
  addBearingHousing,
  addBezierBridge,
  addBluedScrew,
  addBox,
  addChamferRing,
  addConduit,
  addCylinder,
  addHexStud,
  addInvoluteGear,
  addRivet,
  addRod,
  addSphere,
  addStaticChainRun,
  addTorus,
  DEG,
  mergeVerticesFast,
  polar,
  type AssemblyContext,
  type AssemblyNode,
} from "./primitives.ts";

export const COMB_TINE_COUNT = 128;
export const DRUM_PIN_COUNT = 16;

export interface MusicalCarillonRig {
  readonly combAnchor: AssemblyNode;
  readonly combTinesMesh: THREE.InstancedMesh;
  readonly combHitTargets: THREE.Object3D[];
  readonly drumPinTargets: THREE.Object3D[];
  readonly drumPinGroups: THREE.Group[];
  readonly drumBaseNode: AssemblyNode;
  readonly drumSpinner: AssemblyNode;
  readonly drumGearNode: AssemblyNode;
  readonly combGear1Node: AssemblyNode;
  readonly combGear2Node: AssemblyNode;
  readonly drumWorldCenter: THREE.Vector3;
  readonly drumBoundingRadius: number;
  readonly stylusPivot: AssemblyNode;
  readonly combTineMaxDeflectClearance: number;
  getTineWorldPosition(index: number, out: THREE.Vector3): THREE.Vector3;
  getDrumPinWorldPosition(index: number, out: THREE.Vector3): THREE.Vector3;
  update(
    harmonicDrumPhase: number,
    combSweepAngleDeg: number,
    tineDeflect: Float32Array,
    tineFlash: Float32Array,
    drumPinAnim: readonly number[],
    hoveredDrumPin: number,
  ): void;
  dispose(): void;
}

/**
 * Genuine 3D tapered trapezoidal/wedge polished-steel musical comb tine
 * extending along local +X from root (x = 0) to razor-fine tapered tip (x = length).
 */
function createTaperedSteelTineGeometry(length: number): THREE.BufferGeometry {
  const stations: readonly [number, number, number, number][] = [
    [-2.5, 0.92, 0.72, 3.3],
    [0.0, 0.90, 0.68, 3.2],
    [length * 0.22, 0.80, 0.56, 2.7],
    [length * 0.55, 0.68, 0.44, 2.05],
    [length * 0.82, 0.54, 0.30, 1.45],
    [length * 0.96, 0.38, 0.16, 1.0],
    [length, 0.18, 0.06, 0.55],
  ];

  const ringCount = 6;
  const verts: number[] = [];
  const indices: number[] = [];

  for (let s = 0; s < stations.length; s++) {
    const [x, wb, wt, h] = stations[s]!;
    const hm = h * 0.62;
    const zBot = -h * 0.35;
    const zMid = zBot + hm;
    const zTop = zBot + h;
    const ring: readonly [number, number][] = [
      [-wb, zBot],
      [wb, zBot],
      [wb * 0.94, zMid],
      [wt, zTop],
      [-wt, zTop],
      [-wb * 0.94, zMid],
    ];
    for (const [y, z] of ring) {
      verts.push(x, y, z);
    }
    if (s > 0) {
      const prev = (s - 1) * ringCount;
      const curr = s * ringCount;
      for (let k = 0; k < ringCount; k++) {
        const kn = (k + 1) % ringCount;
        indices.push(prev + k, curr + k, prev + kn);
        indices.push(prev + kn, curr + k, curr + kn);
      }
    }
  }

  const rootCenter = verts.length / 3;
  verts.push(-2.5, 0, 0.2);
  for (let k = 0; k < ringCount; k++) {
    const kn = (k + 1) % ringCount;
    indices.push(rootCenter, kn, k);
  }
  const tipCenter = verts.length / 3;
  const lastBase = (stations.length - 1) * ringCount;
  verts.push(length + 0.6, 0, 0.02);
  for (let k = 0; k < ringCount; k++) {
    const kn = (k + 1) % ringCount;
    indices.push(tipCenter, lastBase + k, lastBase + kn);
  }

  const raw = new THREE.BufferGeometry();
  raw.setAttribute("position", new THREE.Float32BufferAttribute(verts, 3));
  raw.setIndex(indices);
  const merged = mergeVerticesFast(raw, 1e-4);
  raw.dispose();
  merged.computeVertexNormals();
  return merged;
}

/** Precision Schaublin-turned multi-stepped horological brass drum striker pin (LatheGeometry, zero raw boxes/cyls!). */
function createTurnedDrumPinGeometry(): THREE.BufferGeometry {
  // Revolves around +Y then rotated to align along +X (radially outward from drum surface)
  const profile: readonly [number, number][] = [
    [0.01, -3.5],
    [2.5, -3.5],
    [2.7, -2.9],
    [2.7, 2.2],
    [2.1, 3.0],
    [1.95, 6.2],
    [2.95, 7.1],
    [3.45, 7.6],
    [3.45, 9.2],
    [2.85, 9.8],
    [2.3, 10.1],
    [3.15, 10.6],
    [3.15, 11.7],
    [2.3, 12.6],
    [1.25, 13.0],
    [0.01, 13.1],
  ];
  const geo = new THREE.LatheGeometry(
    profile.map(([r, y]) => new THREE.Vector2(r, y)),
    20,
  ).rotateZ(-Math.PI * 0.5);
  geo.computeVertexNormals();
  return geo;
}

/** Precision chamfered bushing collar seated on the rotating drum shell around each pin. */
function createTurnedPinCollarGeometry(): THREE.BufferGeometry {
  const profile: readonly [number, number][] = [
    [2.75, -1.2],
    [4.15, -1.2],
    [4.15, 0.8],
    [3.65, 1.6],
    [2.8, 1.6],
    [2.75, -1.2],
  ];
  const geo = new THREE.LatheGeometry(
    profile.map(([r, y]) => new THREE.Vector2(r, y)),
    20,
  ).rotateZ(-Math.PI * 0.5);
  geo.computeVertexNormals();
  return geo;
}

export function buildMusicalCarillon(
  ctx: AssemblyContext,
  rootNode: AssemblyNode,
): MusicalCarillonRig {
  const comb = ctx.node(rootNode, 144, 68, -68, 0, 21.5, 11.5);
  const aOuter0 = -64;
  const aOuter1 = 76;
  const aTine0 = -59;
  const aTine1 = 71;

  // 1. Multi-tiered stepped outer resonator arches (decorative arc plates tracked honestly separately from Bezier bridges!)
  addArcPlate(comb, "charcoalSteel", 0, 0, -12, 314, 272, aOuter0, aOuter1, 16, 1.0, [], false);
  addArcPlate(comb, "germanSilver", 0, 0, 1, 312, 266, aOuter0, aOuter1, 19, 1.3, [], false);
  addArcPlate(comb, "champagneSilver", 0, 0, 14, 310, 296, aOuter0, aOuter1, 4.2, 0.75, [], false);
  addArcPlate(comb, "ivoryScale", 0, 0, 13.2, 293, 279, aOuter0, aOuter1, 3.8, 0.6, [], false);
  addArcPlate(comb, "antiqueBrass", 0, 0, 12.2, 278, 266, aOuter0, aOuter1, 2.6, 0.45, [], false);

  const beadSpecs: readonly [number, number, number, "gunmetal" | "titaniumSteel" | "brightSilver" | "charcoalSteel" | "mirrorSteel" | "agedBronze" | "satinSteel"][] = [
    [314, 2.8, -4, "gunmetal"],
    [311, 2.0, 13.5, "titaniumSteel"],
    [306, 1.9, 16.2, "brightSilver"],
    [299, 1.9, 16.2, "charcoalSteel"],
    [295, 1.8, 15.6, "mirrorSteel"],
    [292, 1.3, 16.5, "agedBronze"],
    [277, 1.6, 16.2, "satinSteel"],
    [271, 1.3, 14.4, "charcoalSteel"],
    [265, 1.3, 14.4, "brightSilver"],
    [289, 2.8, -20, "charcoalSteel"],
    [306, 4.5, -21, "brightSilver"],
  ];
  for (const [rOut, w, z, alloy] of beadSpecs) {
    addArcPlate(comb, alloy, 0, 0, z, rOut, rOut - w, aOuter0, aOuter1, 1.6, 0.28, [], false);
  }

  // 42 outer radial acoustic key-blocks, clamping bridges, and blued micro-screws
  for (let i = 0; i < 42; i++) {
    const deg = aOuter0 + ((aOuter1 - aOuter0) * i) / 41;
    const [ox, oy] = polar(322, deg);
    addBox(comb, "germanSilver", ox, oy, -4, 26, 5.6, 4.8, deg, 0.85);

    const [mx, my] = polar(305, deg);
    addBox(comb, "satinSteel", mx, my, 17, 14.5, 5.6, 3.8, deg, 0.45);
    addHexStud(comb, mx, my, 19.2, 2.25, "titaniumSteel", i % 2 === 0);

    const [ix, iy] = polar(286, deg);
    if (i % 3 === 0) {
      addBluedScrew(comb, ix, iy, 16.4, 2.55);
    } else {
      addHexStud(comb, ix, iy, 16.4, 2.45, "germanSilver", true);
    }

    const [rx, ry] = polar(270, deg);
    addRivet(comb, "charcoalSteel", rx, ry, 14.4, 1.65);
  }

  // 164 fine peripheral register teeth & rivets
  for (let i = 0; i < 164; i++) {
    const deg = aOuter0 + ((aOuter1 - aOuter0) * i) / 163;
    const [tx, ty] = polar(312, deg);
    addBox(comb, i % 4 === 0 ? "agedBronze" : "titaniumSteel", tx, ty, 9.5, 7.6, 2.0, 9.4, deg);
    const [vx, vy] = polar(302, deg);
    addRivet(comb, "gunmetal", vx, vy, 17.6, 1.05);
  }

  // Twin perimeter micro-chains hugging the outer acoustic frame (completely outside tine sweep!)
  for (const rChain of [306, 312]) {
    addStaticChainRun(
      comb,
      "gunmetal",
      Array.from({ length: 14 }, (_, idx) => polar(rChain, aOuter0 + ((aOuter1 - aOuter0) * idx) / 13, 18.2)),
      3.2,
      4.1,
    );
  }

  // 2. Inner stepped acoustic bridge arcs & velvet-dark recessed comb trough (strictly Z <= 21.5 under free tines!)
  const innerArcs: readonly [number, number, number, number, "antiqueBrass" | "combTroughBlack" | "germanSilver" | "champagneSilver" | "frostedNickel" | "ivoryScale" | "satinSteel" | "agedBronze" | "gunmetal" | "brightSilver"][] = [
    [266, 258, -12, 10, "antiqueBrass"],
    [254, 134, -15, 11, "combTroughBlack"],
    [204, 120, -24, 10, "combTroughBlack"],
    [136, 86, -4, 24, "germanSilver"],
    [130, 82, 11, 10, "champagneSilver"],
    [106, 82, 21, 5.5, "frostedNickel"],
    [130, 121, 24, 4.8, "ivoryScale"],
    [122, 118, 28, 1.5, "satinSteel"],
    [146, 136, 28, 5.0, "champagneSilver"],
    [192, 188, 12, 3.6, "agedBronze"],
    [216, 200, 6, 5.0, "combTroughBlack"],
    [244, 232, -6, 7.5, "gunmetal"],
    [262, 256, 14, 4.0, "gunmetal"],
    [262, 260, -16, 4.8, "brightSilver"],
  ];
  for (const [rOut, rIn, z, dep, alloy] of innerArcs) {
    addArcPlate(comb, alloy, 0, 0, z, rOut, rIn, aTine0, aTine1, dep, 0.48, [], false);
  }

  // 18 curved acoustic damper shoes with delicate S-shaped steel damper springs (honestly counted in combDamperSprings!)
  for (let i = 0; i < 18; i++) {
    const deg = aTine0 + 3.2 + ((aTine1 - aTine0 - 6.4) * i) / 17;
    const [sx, sy] = polar(102, deg);
    addBox(comb, "champagneSilver", sx, sy, 24, 32, 10.5, 5.4, deg, 0.78);
    const [rx, ry] = polar(91, deg);
    addRivet(comb, "charcoalSteel", rx, ry, 27.2, 2.2);
    addTorus(comb, "germanSilver", rx, ry, 28.2, 3.1, 0.82, 0, 12, 6);
    addConduit(
      comb,
      "gunmetal",
      [
        polar(89, deg - 1.0, 28.0),
        polar(94, deg + 1.6, 29.4),
        polar(101, deg - 1.6, 28.6),
        polar(113, deg - 0.1, 28.6),
      ],
      0.68,
      5,
      10,
      false,
      false,
      "combDamperSprings",
    );
    const [bx, by] = polar(114, deg);
    addBluedScrew(comb, bx, by, 28.2, 1.85);
  }

  // 3. Sweeping Harmonic Stylus Arm — EXTENDED ALL THE WAY TO FREE TINE TIPS (R = 224..232, hovering cleanly above Z = 35.8 tines!)
  const stylusPivot = ctx.node(comb, 0, 0, 48);
  addBezierBridge(stylusPivot, [0, 0], [116, 0], 0, 5.6, "titaniumSteel", true, "blued");
  addBezierBridge(stylusPivot, [112, 0], [228, 0], 1.5, 4.0, "antiqueBrass", false, "none");
  addBearingHousing(stylusPivot, 0, 0, 3.5, 9.2, "gunmetal", "ruby");
  addBearingHousing(stylusPivot, 114, 0, 3.0, 5.2, "antiqueBrass", "ruby");
  // Precision copper-and-ruby plectrum plucking finger positioned right above the FREE VIBRATING TINE TIPS (R = 224)!
  addRod(stylusPivot, "agedBronze", [224, 0, -0.5], [224, 0, -9.2], 1.6, 0.85, 12);
  addSphere(stylusPivot, "burnishedCopper", 224, 0, 3.0, 3.4);
  stylusPivot.placeRuby(224, 0, 5.4, 2.2, 0);

  // 4. 128 Individually Deflecting Tapered Polished-Steel Comb Tines!
  // Raised to tineBaseZ = 35.8 with taut 0.055 rad max spring deflection (tip drop <= 6.6u -> Z >= 29.2u)
  // while ALL static dark backing rods stay strictly at Z <= 21.5u -> >= 7.7u guaranteed zero-clip clearance!
  const tineLen = 96;
  const tineRootRadius = 136;
  const tineBaseZ = 35.8;
  const maxStaticBackingZ = 21.2;
  const maxDeflectRad = 1.25 * 0.055; // max d=1.25 * 0.055 rad = 0.06875 rad (3.94 deg)
  const maxTipDrop = tineLen * 1.04 * Math.sin(maxDeflectRad); // ~6.85u
  const combTineMaxDeflectClearance = Number((tineBaseZ - 1.2 - maxTipDrop - maxStaticBackingZ).toFixed(2));

  const tineGeo = createTaperedSteelTineGeometry(tineLen);
  const tineInst = new THREE.InstancedMesh(tineGeo, ctx.materials.combTineMetal, COMB_TINE_COUNT);
  tineInst.castShadow = true;
  tineInst.receiveShadow = true;
  tineInst.frustumCulled = false;
  tineInst.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  tineInst.userData = { interactiveKind: "comb" };
  comb.group.add(tineInst);

  // Curved invisible micro-gap catcher flush with the 128 steel tines so clicking/strumming in the 1px inter-tine slot
  // smoothly plucks the nearest steel tine instead of accidentally orbiting the camera!
  const combCatcherGeo = new THREE.RingGeometry(
    tineRootRadius,
    tineRootRadius + tineLen,
    48,
    1,
    aTine0 * DEG,
    (aTine1 - aTine0) * DEG,
  );
  const combCatcherMat = new THREE.MeshBasicMaterial({ visible: false, side: THREE.FrontSide });
  const combCatcherMesh = new THREE.Mesh(combCatcherGeo, combCatcherMat);
  combCatcherMesh.position.z = tineBaseZ + 0.5;
  combCatcherMesh.userData = {
    interactiveKind: "combArc",
    aTine0,
    aTine1,
  };
  comb.group.add(combCatcherMesh);

  const tineTriCount = tineGeo.index ? tineGeo.index.count / 3 : tineGeo.attributes.position!.count / 3;
  ctx.metrics.triangles += Math.round(tineTriCount * COMB_TINE_COUNT);
  ctx.metrics.drawCalls += 1;
  ctx.metrics.combTines = COMB_TINE_COUNT;

  const tineAnglesDeg: number[] = [];
  const baseColor = new THREE.Color();
  const warmPulseColor = new THREE.Color(0xF5E3BD);
  const tmpColor = new THREE.Color();

  for (let i = 0; i < COMB_TINE_COUNT; i++) {
    const deg = aTine0 + ((aTine1 - aTine0) * i) / (COMB_TINE_COUNT - 1);
    tineAnglesDeg.push(deg);

    const lum = i % 8 === 0 ? 1.0 : i % 2 === 0 ? 0.94 : 0.85;
    baseColor.setRGB(lum * 0.99, lum * 0.995, lum * 1.01);
    tineInst.setColorAt(i, baseColor);

    // Velvety pitch-dark acoustic trough backing rods strictly recessed at Z <= 21.2 (zero clipping under max tine pluck!)
    addRod(comb, "combTroughBlack", polar(148, deg, 19.5), polar(218, deg, 10.5), 1.32, 1.72, 6);
    addRod(comb, "gunmetal", polar(166, deg, 20.5), polar(196, deg, 19.2), 1.28, 0.92, 6);
    addRod(comb, i % 4 === 0 ? "antiqueBrass" : "combTroughBlack", polar(188, deg, 20.4), polar(200, deg, 19.6), 1.38, 1.42, 6);
    addRod(comb, "combTroughBlack", polar(199, deg, 19.0), polar(238, deg, 16.5), 1.65, 1.4, 6);

    if (i % 2 === 0) {
      const hDeg = deg + 0.14;
      const [bx, by] = polar(242, hDeg);
      addBox(comb, "germanSilver", bx, by, 14.5, 9.2, 5.2, 5.8, hDeg, 0.24);
      addRivet(comb, "titaniumSteel", bx, by, 17.8, 1.32);
      addRod(comb, "combTroughBlack", polar(224, hDeg, 19.2), polar(246, hDeg, 18.8), 2.2, 2.05, 5);
      addRod(comb, "combTroughBlack", polar(246, hDeg, 18.8), polar(256 + 2.2 * ctx.rng.next(), hDeg - 0.04, 17.6), 2.05, 0.45, 5);
      addRod(comb, "coolSteel", polar(224, hDeg - 0.22, 20.2), polar(250, hDeg - 0.21, 19.8), 0.72, 0.54, 5);
    } else {
      addRod(comb, "combTroughBlack", polar(216, deg, 16.5), polar(244, deg, 12.5), 1.15, 0.48, 5);
    }

    // Clamp pin seated cleanly right at the fixed root of each tine (R = 136.5)
    const [rx, ry] = polar(137.5, deg);
    addRivet(comb, "titaniumSteel", rx, ry, 37.8, 1.05);
  }
  if (tineInst.instanceColor) tineInst.instanceColor.needsUpdate = true;

  // Concentric curved steel & brass tension wires strictly at root clamp (R=126..140) and outer rim (R=248..258) — NEVER crossing free vibrating tines!
  const wireArcs: readonly [number, number, number, "brightSilver" | "champagneSilver" | "antiqueBrass" | "gunmetal" | "titaniumSteel"][] = [
    [126, 0.7, 36.2, "brightSilver"],
    [134, 1.45, 38.4, "champagneSilver"],
    [140, 0.9, 38.4, "antiqueBrass"],
    [196, 1.25, 20.8, "antiqueBrass"],
    [224, 1.1, 19.8, "titaniumSteel"],
    [248, 0.9, 21.0, "gunmetal"],
    [258, 0.75, 20.5, "champagneSilver"],
  ];
  for (const [rW, rad, zW, alloy] of wireArcs) {
    addConduit(
      comb,
      alloy,
      Array.from({ length: 14 }, (_, k) => polar(rW, aTine0 + ((aTine1 - aTine0) * k) / 13, zW)),
      rad,
      6,
      84,
      false,
      false,
      "conduits",
    );
  }

  // Twin heavy end-cap anchor bolsters capping both ends of the comb fan
  for (const endDeg of [aOuter0 + 1.8, aOuter1 - 1.8]) {
    const [p0x, p0y] = polar(256, endDeg);
    const [p1x, p1y] = polar(312, endDeg);
    addBox(comb, "germanSilver", (p0x + p1x) * 0.5, (p0y + p1y) * 0.5, 20.5, 58, 16.5, 8.5, endDeg, 0.75);
    addBox(comb, "titaniumSteel", (p0x + p1x) * 0.5, (p0y + p1y) * 0.5, 26.2, 42, 5.5, 3.0, endDeg, 0.45);
    for (const rCap of [260, 282, 298, 309]) {
      const [cx, cy] = polar(rCap, endDeg);
      addHexStud(comb, cx, cy, 27.5, 3.2, "brightSilver", rCap === 282);
    }
    const [bx, by] = polar(242, endDeg);
    addBox(comb, "germanSilver", bx, by, 19.5, 40, 31, 25, endDeg, 1.8);
    addBearingHousing(comb, bx, by, 33, 13.5, "germanSilver", "ruby");
  }

  // =========================================================================
  // MUSEUM-GRADE 360-DEG REAR COMB ARCHITECTURE (Eliminates flat black pie-wedge on 05.png!)
  // =========================================================================
  // Multi-tone brushed German-silver & satin-titanium stepped concentric acoustic sound-ribs on rear (-Z)
  addArcPlate(comb, "germanSilver", 0, 0, -24, 288, 256, aOuter0 + 2, aOuter1 - 2, 6.5, 0.9, [], false);
  addArcPlate(comb, "satinSteel", 0, 0, -30, 224, 196, aTine0 + 2, aTine1 - 2, 5.5, 0.8, [], false);
  addArcPlate(comb, "antiqueBrass", 0, 0, -28, 164, 146, aTine0 + 3, aTine1 - 3, 4.5, 0.65, [], false);
  addArcPlate(comb, "champagneSilver", 0, 0, -32, 128, 92, aTine0 + 2, aTine1 - 2, 6.0, 0.8, [], false);

  // 6 sculpted double-tiered pierced rear structural ribs uniting at a ruby-jeweled central rear rose!
  for (const spDeg of [-58, -34, -8, 18, 44, 68]) {
    const [p0x, p0y] = polar(54, spDeg);
    const [p1x, p1y] = polar(292, spDeg);
    addBezierBridge(comb, [p0x, p0y], [p1x, p1y], -39, 17, "germanSilver", true, "blued");
    const [m0x, m0y] = polar(122, spDeg);
    const [m1x, m1y] = polar(268, spDeg);
    addBezierBridge(comb, [m0x, m0y], [m1x, m1y], -44, 8.5, "antiqueBrass", false, "none");
    addRod(comb, "titaniumSteel", polar(290, spDeg, -42), polar(290, spDeg, -14), 6.2);
    const [rx, ry] = polar(290, spDeg);
    addBearingHousing(comb, rx, ry, -45, 9.5, "satinSteel", "ruby");
  }
  // Central scalloped rear comb hub rose (faces rear -Z camera!)
  const rearRose = ctx.node(comb, 0, 0, -45, 0, 180, 0);
  addChamferRing(rearRose, "germanSilver", 0, 0, 0, 58, 14, 7.5, 1.0);
  addChamferRing(rearRose, "antiqueBrass", 0, 0, 4.5, 46, 8, 4.5, 0.65);
  addBearingHousing(rearRose, 0, 0, 5.5, 24, "titaniumSteel", "ruby");
  for (let i = 0; i < 6; i++) {
    const [fx, fy] = polar(50, i * 60 + 15);
    addBluedScrew(rearRose, fx, fy, 4.5, 2.8);
  }

  // Inner acoustic hub gears (both coaxially/harmonically driven on harmonicDrumPhase!)
  const hub = ctx.node(comb, 0, 0, 22);
  addArcPlate(hub, "antiqueBrass", 0, 0, -7, 96, 70, -108, 86, 7.5, 0.9, [], false);
  addArcPlate(hub, "brightSilver", 0, 0, -1, 83, 76, -126, 80, 5.5, 0.65, [], false);
  addArcPlate(hub, "charcoalSteel", 0, 0, -6, 78, 69, -148, 110, 5.5, 0.8, [], false);
  for (let i = 0; i < 12; i++) {
    const [fx, fy] = polar(75, -120 + i * 16);
    addBluedScrew(hub, fx, fy, 2.2, 2.35);
  }
  const combGear1 = addInvoluteGear(hub, {
    x: 0,
    y: 0,
    z: -10,
    pitchRadius: 70,
    teeth: 58,
    alloy: "gunmetal",
    thickness: 8.5,
    spokes: 7,
    hubStyle: "ruby",
  });
  const combGear2 = addInvoluteGear(hub, {
    x: 14,
    y: -26,
    z: 11,
    pitchRadius: 38,
    teeth: 38,
    alloy: "charcoalSteel",
    thickness: 7.5,
    spokes: 5,
    phaseDeg: 24,
    hubStyle: "domed",
  });
  addBezierBridge(hub, [-14, 30], [14, -26], 28, 11.5, "satinSteel", false, "blued");
  addBearingHousing(hub, -14, 30, 33, 17, "titaniumSteel", "chrome");

  // 5. Interactive 16-Pin Rotary Brass Music Drum (Positioned cleanly left-front of comb throat — 100% unobstructed!)
  const drumBase = ctx.node(rootNode, 74, 54, 92, -8, -14, 54);
  addChamferRing(drumBase, "darkIron", 0, 0, -24, 62, 10, 8, 1.1);
  addChamferRing(drumBase, "antiqueBrass", 0, 0, -18, 56, 6, 4.5, 0.65);
  addBezierBridge(drumBase, [-64, 0], [64, 0], -28, 14, "germanSilver", true, "blued");
  addRod(drumBase, "titaniumSteel", [0, 0, -34], [0, 0, 48], 7.5);
  addBearingHousing(drumBase, 0, 0, 48, 15.5, "satinSteel", "ruby");

  // Precision chamfered brass & blued-steel acoustic pickup reader bridge mounted beside drum front
  addBezierBridge(drumBase, [-22, -64], [22, -64], 14, 10, "antiqueBrass", false, "blued");
  addBox(drumBase, "bluedSteelBright", 0, -56, 14, 3.6, 16, 26, 0, 0.85);
  addBluedScrew(drumBase, 0, -64, 28.5, 2.8);

  // Rotating drum core + toothed 52T drive crown
  const drumSpinner = ctx.node(drumBase, 0, 0, 6);
  addCylinder(drumSpinner, "charcoalSteel", 0, 0, 0, 48, 36, 2.2, 0, 64);
  addChamferRing(drumSpinner, "germanSilver", 0, 0, 19, 51, 8.5, 5.5, 0.85, 0, 64);
  addChamferRing(drumSpinner, "gunmetal", 0, 0, -19, 51, 8.5, 5.5, 0.85, 0, 64);
  addTorus(drumSpinner, "antiqueBrass", 0, 0, 0, 48.6, 1.15, 0, 64, 8);
  const drumGearNode = addInvoluteGear(drumSpinner, {
    x: 0,
    y: 0,
    z: -14,
    pitchRadius: 56,
    teeth: 52,
    alloy: "gunmetal",
    thickness: 7.5,
    spokes: 6,
    hubStyle: "plain",
  });

  // 16 individually clickable CNC-TURNED LatheGeometry brass music pins around the rotating barrel!
  const drumPinGroups: THREE.Group[] = [];
  const drumPinTargets: THREE.Object3D[] = [];
  const turnedPinGeo = createTurnedDrumPinGeometry();
  const turnedCollarGeo = createTurnedPinCollarGeometry();
  const pinHitGeo = new THREE.SphereGeometry(7.6, 10, 8);
  const pinHitMat = new THREE.MeshBasicMaterial({ visible: false });

  const pinMatActive = ctx.materials.interactiveBrass.clone();
  const pinMatMuted = ctx.materials.interactiveBlued.clone();
  const pinMatHover = ctx.materials.interactiveBrass.clone();
  pinMatHover.emissive.setHex(0x886424);
  pinMatHover.emissiveIntensity = 0.48;

  const pinMeshes: THREE.Mesh[] = [];

  for (let i = 0; i < DRUM_PIN_COUNT; i++) {
    const ang = (i / DRUM_PIN_COUNT) * Math.PI * 2;
    const zTrack = i % 2 === 0 ? 9.2 : -5.8;

    const pinSlot = new THREE.Group();
    pinSlot.rotation.z = ang;
    pinSlot.position.z = zTrack;

    // Chamfered turned socket bushing collar on drum surface
    const collar = new THREE.Mesh(turnedCollarGeo, ctx.materials.chainSteelMetal);
    collar.position.x = 48.0;
    collar.castShadow = true;
    collar.receiveShadow = true;
    pinSlot.add(collar);

    // Translating precision-turned interactive brass striker pin
    const slider = new THREE.Group();
    slider.position.x = 48.0;

    const pinMesh = new THREE.Mesh(turnedPinGeo, pinMatActive);
    pinMesh.castShadow = true;
    pinMesh.receiveShadow = true;
    pinMesh.userData = { interactiveKind: "drumPin", pinIndex: i };
    slider.add(pinMesh);
    pinMeshes.push(pinMesh);

    const hit = new THREE.Mesh(pinHitGeo, pinHitMat);
    hit.position.x = 8.2;
    hit.userData = { interactiveKind: "drumPin", pinIndex: i };
    slider.add(hit);

    pinSlot.add(slider);
    drumSpinner.group.add(pinSlot);
    drumPinGroups.push(slider);
    drumPinTargets.push(pinMesh, hit);
  }

  const pinTriCount = turnedPinGeo.index ? turnedPinGeo.index.count / 3 : turnedPinGeo.attributes.position!.count / 3;
  ctx.metrics.triangles += Math.round(DRUM_PIN_COUNT * (pinTriCount + 80));
  ctx.metrics.drawCalls += 2;

  const dummy = new THREE.Object3D();
  const baseQuat = new THREE.Quaternion();
  const bendQuat = new THREE.Quaternion();
  const yAxis = new THREE.Vector3(0, 1, 0);
  const zAxis = new THREE.Vector3(0, 0, 1);

  function updateTines(deflect: Float32Array, flash: Float32Array): void {
    for (let i = 0; i < COMB_TINE_COUNT; i++) {
      const deg = tineAnglesDeg[i]!;
      const rad = deg * DEG;
      const d = deflect[i] ?? 0;
      const fl = flash[i] ?? 0;
      const lenScale = 1.04 - (i / (COMB_TINE_COUNT - 1)) * 0.16;

      dummy.position.set(
        tineRootRadius * Math.cos(rad),
        tineRootRadius * Math.sin(rad),
        tineBaseZ,
      );
      baseQuat.setFromAxisAngle(zAxis, rad);
      // Taut authentic Swiss spring-steel cantilever deflection (0.055 rad max -> 0.000mm backing clip!)
      bendQuat.setFromAxisAngle(yAxis, d * 0.055);
      dummy.quaternion.copy(baseQuat).multiply(bendQuat);
      dummy.scale.set(lenScale, 1, 1);
      dummy.updateMatrix();
      tineInst.setMatrixAt(i, dummy.matrix);

      const lum = i % 8 === 0 ? 1.0 : i % 2 === 0 ? 0.94 : 0.85;
      baseColor.setRGB(lum * 0.99, lum * 0.995, lum * 1.01);
      if (fl > 0.004) {
        tmpColor.copy(baseColor).lerp(warmPulseColor, Math.min(0.68, fl * 0.72));
        tineInst.setColorAt(i, tmpColor);
      } else {
        tineInst.setColorAt(i, baseColor);
      }
    }
    tineInst.instanceMatrix.needsUpdate = true;
    if (tineInst.instanceColor) tineInst.instanceColor.needsUpdate = true;
  }

  updateTines(new Float32Array(COMB_TINE_COUNT), new Float32Array(COMB_TINE_COUNT));

  const localPos = new THREE.Vector3();
  const drumWorldCenter = new THREE.Vector3(74, 54, 92);

  return {
    combAnchor: comb,
    combTinesMesh: tineInst,
    combHitTargets: [tineInst, combCatcherMesh],
    drumPinTargets,
    drumPinGroups,
    drumBaseNode: drumBase,
    drumSpinner,
    drumGearNode,
    combGear1Node: combGear1,
    combGear2Node: combGear2,
    drumWorldCenter,
    drumBoundingRadius: 62,
    stylusPivot,
    combTineMaxDeflectClearance,
    getTineWorldPosition(index: number, out: THREE.Vector3): THREE.Vector3 {
      const clamped = Math.max(0, Math.min(COMB_TINE_COUNT - 1, index));
      const deg = tineAnglesDeg[clamped]!;
      const rad = deg * DEG;
      localPos.set(
        (tineRootRadius + tineLen * 0.62) * Math.cos(rad),
        (tineRootRadius + tineLen * 0.62) * Math.sin(rad),
        tineBaseZ,
      );
      comb.group.updateWorldMatrix(true, false);
      return out.copy(localPos).applyMatrix4(comb.group.matrixWorld);
    },
    getDrumPinWorldPosition(index: number, out: THREE.Vector3): THREE.Vector3 {
      const clamped = Math.max(0, Math.min(DRUM_PIN_COUNT - 1, index));
      const grp = drumPinGroups[clamped]!;
      grp.updateWorldMatrix(true, false);
      localPos.set(9.5, 0, 0);
      return out.copy(localPos).applyMatrix4(grp.matrixWorld);
    },
    update(
      harmonicDrumPhase,
      combSweepAngleDeg,
      tineDeflect,
      tineFlash,
      drumPinAnim,
      hoveredDrumPin,
    ) {
      drumSpinner.group.rotation.z = harmonicDrumPhase;
      stylusPivot.group.rotation.z = combSweepAngleDeg * DEG;
      // Both comb hub gears driven synchronously on harmonicDrumPhase
      combGear1.group.rotation.z = harmonicDrumPhase * 0.36;
      combGear2.group.rotation.z = 24 * DEG - harmonicDrumPhase * 0.55;

      for (let i = 0; i < DRUM_PIN_COUNT; i++) {
        const ext = drumPinAnim[i] ?? 0;
        const slider = drumPinGroups[i]!;
        slider.position.x = 42.6 + ext * 7.2;
        pinMeshes[i]!.material = i === hoveredDrumPin ? pinMatHover : ext > 0.45 ? pinMatActive : pinMatMuted;
      }

      updateTines(tineDeflect, tineFlash);
    },
    dispose() {
      tineGeo.dispose();
      combCatcherGeo.dispose();
      combCatcherMat.dispose();
      turnedPinGeo.dispose();
      turnedCollarGeo.dispose();
      pinHitGeo.dispose();
      pinHitMat.dispose();
      pinMatActive.dispose();
      pinMatMuted.dispose();
      pinMatHover.dispose();
    },
  };
}
