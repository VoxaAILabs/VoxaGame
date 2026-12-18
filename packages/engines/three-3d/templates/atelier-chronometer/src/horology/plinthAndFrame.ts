import * as THREE from "three";
import { RoundedBoxGeometry } from "three/addons/geometries/RoundedBoxGeometry.js";
import { ALLOYS, type MaterialLibrary } from "../studio/alloyMaterials.ts";
import {
  AlloyBatchBuilder,
  buildInvoluteGearGroup,
  computeMeshedPhase,
  gearPitchRadius,
} from "./geometryBuilders.ts";

const DEG = Math.PI / 180;
const TWO_PI = Math.PI * 2;

export interface ChronometerFrameRig {
  readonly root: THREE.Group;
  update(windPhase: number, balancePhase: number, pendulumAngle: number, driveVelocity?: number): void;
  dispose(): void;
}

/**
 * 4-Story Architectural Swiss Grand Complication Chronometer seated on a deep
 * American Dark Walnut & Honed Belgian Slate Horologist's Exhibition Plinth:
 * - Story 1 (Z = -114..-68): Deep Rear Observatory Barrel, Pierced Mainplate, 3 Rear Celestial Gears & Pagoda Pinion
 * - Story 2 (Z = -52..+12): Openworked Annular Guilloche Dial (revealing rear clockwork!), Tight-Fit Roller Chain, Cross-Layer Crank-Slider
 * - Story 3 (Z = +18..+64): Elevated Cantilevered Balance Wheel Cock, Curved Skeleton Front Bridges & Dense Flame-Blued Micro-Screws
 * - Story 4 (Z = +44..+86): Raised Iris Vault Turret (in vaultIris.ts) + Crystal-Clear Optical Fresnel Sapphire Bezel Glint
 */
export function createPlinthAndFrame(materials: MaterialLibrary): ChronometerFrameRig {
  const root = new THREE.Group();
  const disposables: Array<{ dispose(): void }> = [];

  // =========================================================================
  // 1. DEEP GROUNDED HOROLOGIST'S EXHIBITION PLINTH (Walnut + Honed Slate)
  // =========================================================================
  const shadowFloorGeo = new THREE.PlaneGeometry(920, 520);
  shadowFloorGeo.rotateX(-Math.PI * 0.5);
  const shadowFloor = new THREE.Mesh(shadowFloorGeo, materials.shadowCatcherMaterial);
  shadowFloor.position.set(0, -396, -24);
  root.add(shadowFloor);
  disposables.push(shadowFloorGeo);

  // Hand-rubbed American Dark Walnut base slab (deepened to cradle 4-story movement!)
  const walnutGeo = new RoundedBoxGeometry(608, 44, 282, 4, 6.5);
  const walnutMesh = new THREE.Mesh(walnutGeo, materials.walnutMaterial);
  walnutMesh.position.set(0, -361, -24);
  walnutMesh.castShadow = true;
  walnutMesh.receiveShadow = true;
  root.add(walnutMesh);
  disposables.push(walnutGeo);

  // Honed Belgian Black Slate upper plinth deck (y = -339..-321)
  const slateGeo = new RoundedBoxGeometry(554, 18, 240, 4, 4.0);
  const slateMesh = new THREE.Mesh(slateGeo, materials.slateMaterial);
  slateMesh.position.set(0, -330, -24);
  slateMesh.castShadow = true;
  slateMesh.receiveShadow = true;
  root.add(slateMesh);
  disposables.push(slateGeo);

  // =========================================================================
  // 2. STATIC 4-STORY HOROLOGICAL ARCHITECTURE, CRADLE TRUSSES & BRIDGES
  // =========================================================================
  const frameBuilder = new AlloyBatchBuilder();

  // Four turned champagne-brass leveling feet with knurled collars & dark pads
  for (const fx of [-254, 254]) {
    for (const fz of [-124, 76]) {
      frameBuilder.addRod(ALLOYS.champagneBrass, [fx, -395, fz], [fx, -383, fz], 16, 19.5, 44);
      frameBuilder.addRod(ALLOYS.polishedGold, [fx, -389, fz], [fx, -386, fz], 21, 21, 44);
      frameBuilder.addRod(ALLOYS.midnightIron, [fx, -396, fz], [fx, -393.5, fz], 14.5, 15.5, 32);
    }
  }

  // Inlaid champagne-brass gallery fillet belt + micro-rivets wrapping walnut plinth
  frameBuilder.addBox(ALLOYS.satinGold, 0, -361, 117.5, 600, 4.6, 2.8, 0, 0.9);
  frameBuilder.addBox(ALLOYS.satinGold, 0, -361, -165.5, 600, 4.6, 2.8, 0, 0.9);
  frameBuilder.addBox(ALLOYS.satinGold, -304.5, -361, -24, 2.8, 4.6, 274, 0, 0.9);
  frameBuilder.addBox(ALLOYS.satinGold, 304.5, -361, -24, 2.8, 4.6, 274, 0, 0.9);
  // Crisp top chamfer trim rail framing the slate slab perimeter
  frameBuilder.addBox(ALLOYS.champagneBrass, 0, -339, 97, 558, 2.6, 2.4, 0, 0.5);
  frameBuilder.addBox(ALLOYS.champagneBrass, 0, -339, -145, 558, 2.6, 2.4, 0, 0.5);

  // Machined brass maker's plaque on front center of walnut plinth with blued micro-screws
  frameBuilder.addBox(ALLOYS.satinGold, 0, -361, 118.8, 136, 21, 3.8, 0, 1.1);
  frameBuilder.addBox(ALLOYS.midnightIron, 0, -361, 120.2, 124, 14, 1.8, 0, 0.45);
  frameBuilder.addBox(ALLOYS.polishedGold, 0, -361, 121.2, 82, 1.6, 0.9, 0, 0.2);
  for (const px of [-57, 57]) {
    frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, px, -361, 120.6, 2.3, 42);
  }

  // Twin 4-Bayonet Architectural Cradle Trusses spanning front bezel (+34) to rear barrel (-102)!
  for (const side of [-1, 1]) {
    const bx = side * 148;
    // Heavy chamfered brass & gunmetal base shoe bolted to slate slab
    frameBuilder.addBox(ALLOYS.champagneBrass, bx, -314, -28, 76, 14, 184, 0, 2.2);
    frameBuilder.addBox(ALLOYS.anthracite, bx, -304, -28, 58, 10, 162, 0, 1.8);
    for (const sz of [-96, -28, 40]) {
      frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, bx - 25, -307, sz, 3.0, 28);
      frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, bx + 25, -307, sz, 3.0, 118);
    }

    // Front, Mid & Rear structural angled columns clamping ALL 3 main case rings!
    for (const [cz, rad] of [
      [-98, 11.5],
      [-34, 9.5],
      [28, 12.0],
    ] as const) {
      frameBuilder.addRod(
        ALLOYS.anthracite,
        [bx, -302, cz],
        [side * 168, -206, cz],
        rad,
        rad * 0.86,
        36,
      );
      frameBuilder.addRod(
        ALLOYS.satinGold,
        [bx + side * 14, -302, cz],
        [side * 184, -196, cz],
        5.8,
        5.0,
        28,
      );
      frameBuilder.addDisc(ALLOYS.polishedGold, side * 168, -206, cz, 15.5, 16, 1.8, 0, 36);
      frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, side * 168, -206, cz + 8.6, 4.0, side * 38);
    }

    // Longitudinal tie rods locking front-to-rear cradle trusses into a rigid architectural frame
    frameBuilder.addRod(ALLOYS.roseCopper, [bx, -264, -98], [bx, -264, 28], 5.6, 5.6, 24);
    frameBuilder.addRod(ALLOYS.mirrorSteel, [side * 158, -234, -98], [side * 158, -234, 28], 4.4, 4.4, 24);
    frameBuilder.addRod(ALLOYS.champagneBrass, [bx + side * 14, -278, -98], [bx + side * 14, -278, 28], 3.4, 3.4, 20);
  }

  // Central lower regulator arch & pendulum housing above slate slab
  frameBuilder.addBox(ALLOYS.champagneBrass, 0, -315, -26, 218, 8.5, 86, 0, 1.8);
  frameBuilder.addArcPlate(ALLOYS.anthracite, 0, -252, -52, 120, 96, 198, 342, 14, 1.3);
  frameBuilder.addArcPlate(ALLOYS.satinGold, 0, -252, -42, 114, 102, 202, 338, 7, 0.9);
  for (let i = 0; i < 7; i++) {
    const a = (212 + i * 19.3) * DEG;
    frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, Math.cos(a) * 108, -252 + Math.sin(a) * 108, -37.5, 2.2, i * 31);
  }

  // =========================================================================
  // 3. 4-STORY 128-SEGMENT OBSERVATORY BARREL RINGS (Z = -106 .. +40!)
  // =========================================================================
  // Deep Rear Observatory Barrel Ring (Story 1, Z = -102)
  frameBuilder.addChamferedRing(ALLOYS.anthracite, 0, 0, -104, 266, 22, 26, 2.2, 128);
  frameBuilder.addChamferedRing(ALLOYS.champagneBrass, 0, 0, -90, 262, 13, 12, 1.5, 128);
  frameBuilder.addChamferedRing(ALLOYS.roseCopper, 0, 0, -78, 254, 9, 10, 1.1, 128);

  // Mid Structural Observatory Ring (Story 2, Z = -42)
  frameBuilder.addChamferedRing(ALLOYS.gunmetal, 0, 0, -44, 265, 18, 22, 2.0, 128);
  frameBuilder.addChamferedRing(ALLOYS.satinGold, 0, 0, -28, 263, 10, 10, 1.3, 128);

  // Front Stepped Satin Champagne-Brass Bezel & Grand Feu Bottle-Green Chapter Ring (Story 3, Z = +10..+38)
  frameBuilder.addChamferedRing(ALLOYS.champagneBrass, 0, 0, 12, 266, 18, 42, 2.4, 128);
  frameBuilder.addChamferedRing(ALLOYS.polishedGold, 0, 0, 34, 262, 11, 12, 1.6, 128);
  frameBuilder.addChamferedRing(ALLOYS.bottleGreenEnamel, 0, 0, 34, 250, 18, 9, 1.1, 128);
  frameBuilder.addChamferedRing(ALLOYS.polishedGold, 0, 0, 38.5, 251, 2.5, 3.2, 0.45, 128);
  frameBuilder.addChamferedRing(ALLOYS.polishedGold, 0, 0, 38.5, 232, 2.5, 3.2, 0.45, 128);

  // 12 raised champagne-brass hour baton indices + 24 uniformly arrayed blued perimeter micro-screws!
  for (let i = 0; i < 12; i++) {
    const a = i * 30 * DEG;
    const isCardinal = i % 3 === 0;
    frameBuilder.addBox(
      ALLOYS.polishedGold,
      Math.cos(a) * 241,
      Math.sin(a) * 241,
      39.5,
      isCardinal ? 14 : 9.5,
      isCardinal ? 3.8 : 2.3,
      2.6,
      i * 30,
      0.55,
    );
  }
  for (let i = 0; i < 24; i++) {
    const a = (i * 15 + 7.5) * DEG;
    frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, Math.cos(a) * 256.5, Math.sin(a) * 256.5, 39.8, 2.35, i * 27);
    // Matching rear barrel blued micro-screws visible on oblique orbit!
    frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, Math.cos(a) * 256, Math.sin(a) * 256, -83.2, 2.4, i * 19);
  }

  // Fluted Observatory Winding Crown at 12 o'clock (top apex)
  frameBuilder.addRod(ALLOYS.champagneBrass, [0, 264, -22], [0, 296, -22], 13, 15, 40);
  frameBuilder.addDisc(ALLOYS.satinGold, 0, 302, -22, 23, 16, 2.4, 0, 56);
  for (let k = 0; k < 24; k++) {
    const a = (k / 24) * TWO_PI;
    frameBuilder.addBox(
      ALLOYS.polishedGold,
      Math.cos(a) * 22.6,
      302,
      -22 + Math.sin(a) * 22.6,
      1.7,
      12.5,
      2.1,
      0,
      0.3,
    );
  }

  // =========================================================================
  // 4. OPENWORKED 4-STORY SKELETON MAINPLATES, PILLARS & RAISED BRIDGES
  // =========================================================================
  // Story 1: Pierced Anthracite Rear Mainplate (Z = -102)
  const rearPlate = new THREE.Shape();
  rearPlate.absarc(0, 0, 244, 0, TWO_PI, false);
  for (const [hx, hy, hr] of [
    [-112, 82, 56],
    [110, 76, 54],
    [-108, -94, 54],
    [108, -96, 56],
    [0, -14, 72],
    [0, 132, 48],
  ] as const) {
    const hole = new THREE.Path();
    hole.absarc(hx, hy, hr, 0, TWO_PI, true);
    rearPlate.holes.push(hole);
  }
  frameBuilder.addExtrudedShape(ALLOYS.anthracite, rearPlate, 0, 0, -102, 12, 1.5, 0, 64);

  // Inner chamfered gold aperture collar framing the central openworked dial cutout (R = 132)
  frameBuilder.addChamferedRing(ALLOYS.satinGold, 0, 0, -44, 138, 9, 10, 1.2, 96);
  frameBuilder.addChamferedRing(ALLOYS.anthracite, 0, 0, -52, 134, 8, 12, 1.0, 96);
  for (let i = 0; i < 12; i++) {
    const a = i * 30 * DEG;
    frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, Math.cos(a) * 133.5, Math.sin(a) * 133.5, -38.5, 2.0, i * 35);
  }

  // 16 Tall Architectural Spacer Pillars spanning ALL 4 stories (Z = -104 .. +34)!
  for (let i = 0; i < 16; i++) {
    const a = (i * 22.5 + 11.25) * DEG;
    const px = Math.cos(a) * 220;
    const py = Math.sin(a) * 220;
    frameBuilder.addRod(ALLOYS.mirrorSteel, [px, py, -104], [px, py, 32], 4.2, 4.2, 24);
    frameBuilder.addDisc(ALLOYS.champagneBrass, px, py, -66, 8.0, 9, 1.2, 0, 28);
    frameBuilder.addDisc(ALLOYS.roseCopper, px, py, -16, 7.6, 8, 1.1, 0, 28);
    frameBuilder.addDisc(ALLOYS.satinGold, px, py, 16, 7.2, 7, 1.0, 0, 28);
    frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, px, py, 33.5, 2.8, i * 39);
  }

  // Story 2 Mid-Level Skeleton Bridges (Z = -22..-8) — burnished copper & anthracite prevent lower-left glare flare
  frameBuilder.addArcPlate(ALLOYS.burnishedCopper, 0, 0, -20, 226, 204, -162, -22, 10, 1.1);
  frameBuilder.addArcPlate(ALLOYS.champagneBrass, 0, 0, -16, 226, 206, 108, 218, 9, 1.1);
  frameBuilder.addBridgeLink(ALLOYS.gunmetal, -214, 0, -134, 0, -8, 18, 9, true);
  frameBuilder.addBridgeLink(ALLOYS.gunmetal, 214, -18, 126, -18, -8, 18, 9, true);
  frameBuilder.addBridgeLink(ALLOYS.roseCopper, -136, 94, -60, 146, 4, 16, 8, true);

  // Story 3 Elevated Front Skeletonized Horology Bridges (Z = +26..+36) — satin-brushed gunmetal arcs + antique brass struts
  frameBuilder.addArcPlate(ALLOYS.anthracite, 0, 0, 26, 224, 208, -148, -118, 7.5, 0.8);
  frameBuilder.addArcPlate(ALLOYS.anthracite, 0, 0, 26, 224, 208, -62, -32, 7.5, 0.8);
  frameBuilder.addBridgeLink(ALLOYS.antiqueBrass, -154, -114, -36, -180, 35, 14, 7.0, true);
  frameBuilder.addBridgeLink(ALLOYS.antiqueBrass, 154, -114, 36, -180, 35, 14, 7.0, true);
  frameBuilder.addRod(ALLOYS.mirrorSteel, [-36, -180, -52], [-36, -180, 39], 4.8, 4.8, 24);
  frameBuilder.addRod(ALLOYS.mirrorSteel, [36, -180, -52], [36, -180, 39], 4.8, 4.8, 24);
  // Decorative cross-bridge arching behind the upper turret
  frameBuilder.addBridgeLink(ALLOYS.anthracite, -110, 178, 110, 178, 22, 14, 8, true, ALLOYS.polishedGold);
  frameBuilder.addRod(ALLOYS.champagneBrass, [-110, 178, -96], [-110, 178, 26], 4.6, 4.6, 24);
  frameBuilder.addRod(ALLOYS.champagneBrass, [110, 178, -96], [110, 178, 26], 4.6, 4.6, 24);

  // =========================================================================
  // 5. STORY 3 ELEVATED MAINSPRING DRUM & CANTILEVERED BALANCE WHEEL BRIDGE
  // =========================================================================
  // Raised Mainspring Barrel Cage at (-124, +94, Z = +12..+32)
  frameBuilder.addChamferedRing(ALLOYS.champagneBrass, -124, 94, 22, 48, 7.5, 16, 1.3, 72);
  frameBuilder.addChamferedRing(ALLOYS.anthracite, -124, 94, 12, 43, 8, 14, 1.0, 72);
  frameBuilder.addRod(ALLOYS.mirrorSteel, [-124, 94, -96], [-124, 94, 34], 5.2, 5.2, 28);

  // Elevated Cantilevered Balance Wheel Cock standing proud at Z = +58 on twin turned gold pillars!
  frameBuilder.addRod(ALLOYS.satinGold, [-124, 94, 24], [-124, 94, 58], 5.6, 4.8, 28);
  frameBuilder.addRod(ALLOYS.satinGold, [-182, 114, -44], [-182, 114, 58], 4.8, 4.2, 24);
  frameBuilder.addBridgeLink(ALLOYS.satinGold, -124, 94, -160, 146, 58, 13.5, 6.2, true);
  frameBuilder.addBridgeLink(ALLOYS.roseCopper, -182, 114, -160, 146, 54, 10.5, 5.2, false);
  frameBuilder.addJewelChaton(-160, 146, 62.5, 6.0, ALLOYS.brassChaton);

  // Lower-left regulator bridge
  frameBuilder.addBridgeLink(ALLOYS.champagneBrass, -206, -68, -158, -116, 18, 15, 7.5, true);
  frameBuilder.addBridgeLink(ALLOYS.gunmetal, -158, -116, -102, -164, 12, 13, 6.5, true);
  frameBuilder.addJewelChaton(-158, -116, 24.5, 6.2, ALLOYS.brassChaton);

  // Upper-Right Engraved Power-Reserve Sector Sub-Dial (+124, +86, raised to Z = +6..+14!)
  frameBuilder.addArcPlate(ALLOYS.bottleGreenEnamel, 124, 86, 4, 56, 34, -40, 132, 6, 0.7);
  frameBuilder.addArcPlate(ALLOYS.champagneBrass, 124, 86, 8, 58, 53.5, -44, 136, 5.2, 0.65);
  frameBuilder.addArcPlate(ALLOYS.roseCopper, 124, 86, 8, 35.5, 31.5, -42, 134, 5.2, 0.55);
  for (let tick = 0; tick <= 8; tick++) {
    const a = (-36 + (tick * 164) / 8) * DEG;
    const major = tick % 2 === 0;
    frameBuilder.addBox(
      major ? ALLOYS.polishedGold : ALLOYS.mirrorSteel,
      124 + Math.cos(a) * 45,
      86 + Math.sin(a) * 45,
      8.5,
      major ? 8.5 : 5.2,
      major ? 2.2 : 1.35,
      2.4,
      -36 + (tick * 164) / 8,
      0.28,
    );
  }
  frameBuilder.addBridgeLink(ALLOYS.champagneBrass, 124, 86, 188, 124, 12, 12, 6.2, true);
  frameBuilder.addJewelChaton(124, 86, 16.5, 5.6, ALLOYS.brassChaton);
  frameBuilder.addRod(ALLOYS.mirrorSteel, [124, 86, -96], [124, 86, 16], 4.2, 4.2, 24);

  // Blued-steel mainspring coil inside elevated barrel (-124, +94, Z = +26)
  const springPts: Array<[number, number, number]> = [];
  for (let i = 0; i <= 84; i++) {
    const t = i / 84;
    const ang = t * TWO_PI * 4.0;
    const rad = 10 + t * 27;
    springPts.push([-124 + Math.cos(ang) * rad, 94 + Math.sin(ang) * rad, 26]);
  }
  frameBuilder.addTube(ALLOYS.flameBluedSteel, springPts, 1.65, 92, 8, false);

  // =========================================================================
  // 6. CROSS-LAYER CRANK-SLIDER GOVERNOR RAIL MOUNT (Lower-Right Flank Z = +14..+26)
  // =========================================================================
  const crankX = 86;
  const crankY = -132;
  const slideAngle = 22 * DEG;
  const railZ = 18;
  for (const offset of [-7.5, 7.5]) {
    const nx = -Math.sin(slideAngle) * offset;
    const ny = Math.cos(slideAngle) * offset;
    const r0x = crankX + Math.cos(slideAngle) * 44 + nx;
    const r0y = crankY + Math.sin(slideAngle) * 44 + ny;
    const r1x = crankX + Math.cos(slideAngle) * 116 + nx;
    const r1y = crankY + Math.sin(slideAngle) * 116 + ny;
    frameBuilder.addRod(ALLOYS.mirrorSteel, [r0x, r0y, railZ], [r1x, r1y, railZ], 2.0, 2.0, 16);
  }
  // End stanchion brackets anchoring the twin slide rails solidly into the chronometer frame
  for (const dist of [44, 116]) {
    const sx = crankX + Math.cos(slideAngle) * dist;
    const sy = crankY + Math.sin(slideAngle) * dist;
    frameBuilder.addBox(ALLOYS.anthracite, sx, sy, railZ - 2, 10, 24, 10, slideAngle / DEG, 1.2);
    frameBuilder.addSlottedScrew(ALLOYS.flameBluedSteel, sx, sy, railZ + 3.5, 2.6, 35);
    frameBuilder.addRod(ALLOYS.champagneBrass, [sx, sy, -44], [sx, sy, railZ - 4], 3.2, 3.2, 16);
  }

  const staticFrameMesh = frameBuilder.compile(materials.alloyMaterial);
  root.add(staticFrameMesh);
  disposables.push(staticFrameMesh.geometry);

  // Synthetic ruby & sapphire cap jewels on elevated bridges
  const capJewelGeo = new THREE.SphereGeometry(5.2, 24, 16);
  capJewelGeo.scale(1, 1, 0.52);
  disposables.push(capJewelGeo);
  for (const [jx, jy, jz, isSapphire] of [
    [-160, 146, 65.0, false],
    [-158, -116, 27.0, false],
    [124, 86, 19.0, true],
  ] as const) {
    const jm = new THREE.Mesh(capJewelGeo, isSapphire ? materials.sapphireMaterial : materials.rubyMaterial);
    jm.position.set(jx, jy, jz);
    root.add(jm);
  }

  // =========================================================================
  // 7. OPENWORKED ANNULAR GUILLOCHE MAIN DIAL (Reveals Deep Rear Gearbox!)
  // =========================================================================
  // Ring geometry (R = 132..230) instead of solid flat disc so spinning rear bronze/steel
  // celestial gears, pillars & deep HBAO shadows shine cleanly through the skeleton center!
  const dialRingGeo = new THREE.RingGeometry(132, 230, 128, 1);
  // Map planar polar UVs to match our 1024x1024 guilloche & Roman numeral canvas cleanly (XII at 12 o'clock!)
  const posAttr = dialRingGeo.attributes.position as THREE.BufferAttribute;
  const uvAttr = dialRingGeo.attributes.uv as THREE.BufferAttribute;
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    uvAttr.setXY(i, 0.5 + x / 460, 0.5 + y / 460);
  }
  uvAttr.needsUpdate = true;
  const dialMesh = new THREE.Mesh(dialRingGeo, materials.guillocheMaterial);
  dialMesh.position.set(0, 0, -45);
  dialMesh.receiveShadow = true;
  root.add(dialMesh);
  disposables.push(dialRingGeo);

  // Subtle beveled optical Fresnel sapphire crystal bezel highlight (ZERO milky fog!)
  const crystalProfile = [
    new THREE.Vector2(236, 0),
    new THREE.Vector2(252, 0),
    new THREE.Vector2(256, 4.8),
    new THREE.Vector2(250, 9.2),
    new THREE.Vector2(239, 7.0),
  ];
  const crystalGeo = new THREE.LatheGeometry(crystalProfile, 128);
  crystalGeo.rotateX(Math.PI * 0.5);
  const crystalRing = new THREE.Mesh(crystalGeo, materials.crystalRingMaterial);
  crystalRing.position.set(0, 0, 39);
  root.add(crystalRing);
  disposables.push(crystalGeo);

  // =========================================================================
  // 8. ANIMATED 4-STORY HOROLOGICAL ASSEMBLIES
  // =========================================================================
  const animatedSpinners: Array<{ obj: THREE.Object3D; ratio: number; phase: number }> = [];

  // Story 1 Deep Rear Celestial Gearbox (Z = -78) — clearly visible through skeleton dial & oblique orbit!
  const rearBig = buildInvoluteGearGroup(materials, {
    teeth: 44,
    module: 3.4,
    thickness: 12,
    spokes: 6,
    rimFinish: ALLOYS.agedBronze,
    hubFinish: ALLOYS.anthracite,
    jewel: "ruby",
  });
  rearBig.group.position.set(-28, -16, -78);
  root.add(rearBig.group);
  animatedSpinners.push({ obj: rearBig.group, ratio: 0.42, phase: 0 });

  const rearRight = buildInvoluteGearGroup(materials, {
    teeth: 30,
    module: 3.4,
    thickness: 11,
    spokes: 5,
    rimFinish: ALLOYS.gunmetal,
    hubFinish: ALLOYS.champagneBrass,
    jewel: "sapphire",
  });
  const rrDist = (3.4 * (44 + 30)) * 0.5;
  const rrAng = -14 * DEG;
  const rrx = -28 + Math.cos(rrAng) * rrDist;
  const rry = -16 + Math.sin(rrAng) * rrDist;
  rearRight.group.position.set(rrx, rry, -78);
  root.add(rearRight.group);
  animatedSpinners.push({
    obj: rearRight.group,
    ratio: -0.42 * (44 / 30),
    phase: computeMeshedPhase(-28, -16, 44, 0, rrx, rry, 30),
  });

  // Third meshed rear rose-copper wheel visible in upper-left/center skeleton cutaway!
  const rearUpper = buildInvoluteGearGroup(materials, {
    teeth: 26,
    module: 3.4,
    thickness: 10,
    spokes: 5,
    rimFinish: ALLOYS.roseCopper,
    hubFinish: ALLOYS.watchSteel,
    jewel: "amber",
  });
  const ruDist = (3.4 * (44 + 26)) * 0.5;
  const ruAng = 76 * DEG;
  const rux = -28 + Math.cos(ruAng) * ruDist;
  const ruy = -16 + Math.sin(ruAng) * ruDist;
  rearUpper.group.position.set(rux, ruy, -78);
  root.add(rearUpper.group);
  animatedSpinners.push({
    obj: rearUpper.group,
    ratio: -0.42 * (44 / 26),
    phase: computeMeshedPhase(-28, -16, 44, 0, rux, ruy, 26),
  });

  // Stepped Twin-Tier Coaxial Pagoda Pinion Column rising from Story 1 (-62) -> Story 2 (-26)
  const pagodaGroup = new THREE.Group();
  pagodaGroup.position.set(-28, -16, -48);
  const pagTier1 = buildInvoluteGearGroup(materials, {
    teeth: 28,
    module: 2.6,
    thickness: 9,
    spokes: 5,
    rimFinish: ALLOYS.champagneBrass,
    hubFinish: ALLOYS.gunmetal,
    jewel: "none",
  });
  pagTier1.group.position.z = -12;
  const pagTier2 = buildInvoluteGearGroup(materials, {
    teeth: 18,
    module: 2.6,
    thickness: 8,
    spokes: 4,
    rimFinish: ALLOYS.watchSteel,
    hubFinish: ALLOYS.polishedGold,
    jewel: "ruby",
  });
  pagTier2.group.position.z = 10;
  pagodaGroup.add(pagTier1.group, pagTier2.group);
  root.add(pagodaGroup);
  animatedSpinners.push({ obj: pagodaGroup, ratio: 0.42, phase: 0.15 });

  // Upper-left Elevated Mainspring Barrel Gear (-124, +94, Z = +16)
  const barrelGear = buildInvoluteGearGroup(materials, {
    teeth: 26,
    module: 3.0,
    thickness: 10,
    spokes: 6,
    rimFinish: ALLOYS.champagneBrass,
    hubFinish: ALLOYS.roseCopper,
    jewel: "ruby",
  });
  barrelGear.group.position.set(-124, 94, 16);
  root.add(barrelGear.group);
  animatedSpinners.push({ obj: barrelGear.group, ratio: 0.65, phase: 0.2 });

  // Meshed Swiss Escape Wheel cleanly inside upper-left bezel (Z = +32)
  const escTeeth = 16;
  const escDist = gearPitchRadius(26) + gearPitchRadius(escTeeth);
  const escAng = 124 * DEG;
  const escX = -124 + Math.cos(escAng) * escDist;
  const escY = 94 + Math.sin(escAng) * escDist;
  const escapeWheel = buildInvoluteGearGroup(materials, {
    teeth: escTeeth,
    module: 3.0,
    thickness: 7.5,
    spokes: 5,
    rimFinish: ALLOYS.satinGold,
    hubFinish: ALLOYS.mirrorSteel,
    jewel: "ruby",
  });
  escapeWheel.group.position.set(escX, escY, 32);
  root.add(escapeWheel.group);
  animatedSpinners.push({
    obj: escapeWheel.group,
    ratio: -0.65 * (26 / escTeeth),
    phase: computeMeshedPhase(-124, 94, 26, 0.2, escX, escY, escTeeth),
  });

  // Recessed upper-right auxiliary planetary gear behind the Power-Reserve sub-dial (Z = -14)
  const auxGear = buildInvoluteGearGroup(materials, {
    teeth: 22,
    module: 2.6,
    thickness: 7,
    spokes: 5,
    rimFinish: ALLOYS.antiqueBrass,
    hubFinish: ALLOYS.gunmetal,
    jewel: "sapphire",
  });
  auxGear.group.position.set(124, 86, -14);
  root.add(auxGear.group);
  animatedSpinners.push({ obj: auxGear.group, ratio: -0.52, phase: 0.4 });

  // Flame-Blued Breguet Power-Reserve Needle at (+124, +86, Z = +15)
  const reserveHand = new THREE.Group();
  reserveHand.position.set(124, 86, 15);
  const rhB = new AlloyBatchBuilder();
  rhB.addRod(ALLOYS.flameBluedSteel, [-10, 0, 0], [42, 0, 0], 1.7, 0.45, 16);
  rhB.addChamferedRing(ALLOYS.flameBluedSteel, 28, 0, 0.2, 4.4, 1.3, 1.8, 0.25, 24);
  rhB.addDisc(ALLOYS.polishedGold, 0, 0, 0.6, 4.2, 2.8, 0.4, 0, 24);
  const rhMesh = rhB.compile(materials.alloyMaterial);
  reserveHand.add(rhMesh);
  disposables.push(rhMesh.geometry);
  root.add(reserveHand);

  // Story 3 Suspended Swiss Balance Wheel under Cantilevered Cock (-160, +146, Z = +48)
  const balanceGroup = new THREE.Group();
  balanceGroup.position.set(-160, 146, 48);
  const balB = new AlloyBatchBuilder();
  balB.addChamferedRing(ALLOYS.polishedGold, 0, 0, 0, 25, 3.6, 5.2, 0.65, 64);
  balB.addBox(ALLOYS.satinGold, 0, 0, 0, 46, 3.2, 3.2, 0, 0.4);
  balB.addBox(ALLOYS.satinGold, 0, 0, 0, 3.2, 46, 3.2, 0, 0.4);
  balB.addDisc(ALLOYS.mirrorSteel, 0, 0, 0, 6.5, 9.5, 0.6, 0, 32);
  for (let i = 0; i < 12; i++) {
    const a = (i / 12) * TWO_PI;
    balB.addRod(
      ALLOYS.polishedGold,
      [Math.cos(a) * 24.5, Math.sin(a) * 24.5, 0],
      [Math.cos(a) * 28.6, Math.sin(a) * 28.6, 0],
      1.15,
      1.45,
      12,
    );
  }
  const hairPts: Array<[number, number, number]> = [];
  for (let i = 0; i <= 54; i++) {
    const t = i / 54;
    const ang = t * TWO_PI * 3.2;
    const rad = 6 + t * 11.5;
    hairPts.push([Math.cos(ang) * rad, Math.sin(ang) * rad, 3.8]);
  }
  balB.addTube(ALLOYS.flameBluedSteel, hairPts, 0.68, 60, 6, false);
  const balMesh = balB.compile(materials.alloyMaterial);
  balanceGroup.add(balMesh);
  disposables.push(balMesh.geometry);
  root.add(balanceGroup);

  // Rocking Swiss Lever Pallet Fork with twin synthetic ruby impulse stones (Z = +40)
  const palletGroup = new THREE.Group();
  palletGroup.position.set(-160, 122, 40);
  const palB = new AlloyBatchBuilder();
  palB.addBridgeLink(ALLOYS.watchSteel, -14, -4, 14, -4, 0, 5.2, 3.8, false);
  palB.addBridgeLink(ALLOYS.watchSteel, 0, -4, 0, 19, 0, 4.4, 3.6, false);
  const palMesh = palB.compile(materials.alloyMaterial);
  palletGroup.add(palMesh);
  disposables.push(palMesh.geometry);
  const stoneGeo = new THREE.BoxGeometry(3.2, 5.2, 4.0);
  disposables.push(stoneGeo);
  for (const sx of [-12, 12]) {
    const st = new THREE.Mesh(stoneGeo, materials.rubyMaterial);
    st.position.set(sx, -6, 0.5);
    palletGroup.add(st);
  }
  root.add(palletGroup);

  // =========================================================================
  // 9. ANIMATED CROSS-LAYER CRANK-SLIDER LINKAGE (Lower-Right Bay Z = +16..+26)
  // =========================================================================
  const crankRadius = 15.5;
  const rodLength = 78;

  const crankDiscGroup = new THREE.Group();
  crankDiscGroup.position.set(crankX, crankY, railZ - 2);
  const cdB = new AlloyBatchBuilder();
  cdB.addDisc(ALLOYS.champagneBrass, 0, 0, 0, 21, 7.5, 1.3, 0, 48);
  cdB.addChamferedRing(ALLOYS.gunmetal, 0, 0, 4.0, 19.5, 3.2, 3.0, 0.45, 48);
  cdB.addDisc(ALLOYS.mirrorSteel, 0, 0, 4.8, 6.2, 4.5, 0.6, 0, 24);
  cdB.addRod(ALLOYS.polishedGold, [crankRadius, 0, 0], [crankRadius, 0, 10], 3.4, 3.4, 20);
  const cdMesh = cdB.compile(materials.alloyMaterial);
  crankDiscGroup.add(cdMesh);
  disposables.push(cdMesh.geometry);
  root.add(crankDiscGroup);

  const conRodGroup = new THREE.Group();
  conRodGroup.position.set(crankX, crankY, railZ + 6);
  const crB = new AlloyBatchBuilder();
  crB.addBridgeLink(ALLOYS.watchSteel, 0, 0, rodLength, 0, 0, 7.2, 4.2, true, ALLOYS.flameBluedSteel);
  crB.addRod(ALLOYS.polishedGold, [14, 0, 2.2], [rodLength - 14, 0, 2.2], 1.1, 1.1, 12);
  const crMesh = crB.compile(materials.alloyMaterial);
  conRodGroup.add(crMesh);
  disposables.push(crMesh.geometry);
  root.add(conRodGroup);

  const sliderBlock = new THREE.Group();
  sliderBlock.position.set(crankX + rodLength, crankY, railZ + 1);
  const sbB = new AlloyBatchBuilder();
  sbB.addBox(ALLOYS.anthracite, 0, 0, 0, 20, 19, 10, slideAngle / DEG, 1.4);
  sbB.addDisc(ALLOYS.satinGold, 0, 0, 5.2, 6.4, 4.2, 0.7, 0, 24);
  sbB.addSlottedScrew(ALLOYS.flameBluedSteel, 0, 0, 7.6, 2.6, 20);
  const sbMesh = sbB.compile(materials.alloyMaterial);
  sliderBlock.add(sbMesh);
  disposables.push(sbMesh.geometry);
  root.add(sliderBlock);

  // =========================================================================
  // 10. TIGHT PITCH-MATCHED CLOSED-LOOP ROSE-COPPER ROLLER CHAIN (Z = -10)
  // =========================================================================
  const sprockets: readonly [number, number][] = [
    [-190, 44],
    [-202, -56],
    [-156, -118],
  ];
  const spTeeth = 14;
  const spMod = 2.25;
  const spR = (spTeeth * spMod) * 0.5; // Exact pitch radius = 15.75 — hugs sprocket teeth cleanly!
  const chainZ = -10;
  interface ChainSeg {
    start: number;
    arc: boolean;
    x: number;
    y: number;
    a: number;
  }
  const spAngles = sprockets.map(([x, y], idx) => {
    const [nx, ny] = sprockets[(idx + 1) % sprockets.length]!;
    return Math.atan2(ny - y, nx - x);
  });
  const chainSegs: ChainSeg[] = [];
  let chainLen = 0;

  sprockets.forEach(([sx, sy], idx) => {
    const [nx, ny] = sprockets[(idx + 1) % sprockets.length]!;
    const a0 = spAngles[(idx + sprockets.length - 1) % sprockets.length]! - Math.PI * 0.5;
    const dirA = spAngles[idx]!;
    let a1 = dirA - Math.PI * 0.5;
    while (a1 < a0) a1 += TWO_PI;
    chainSegs.push({ start: chainLen, arc: true, x: sx, y: sy, a: a0 });
    chainLen += spR * (a1 - a0);
    chainSegs.push({
      start: chainLen,
      arc: false,
      x: sx + spR * Math.cos(a1),
      y: sy + spR * Math.sin(a1),
      a: dirA,
    });
    chainLen += Math.hypot(nx - sx, ny - sy);

    const spGroup = buildInvoluteGearGroup(materials, {
      teeth: spTeeth,
      module: spMod,
      thickness: 6.5,
      spokes: 4,
      rimFinish: ALLOYS.burnishedCopper,
      hubFinish: ALLOYS.watchSteel,
      jewel: "amber",
    });
    spGroup.group.position.set(sx, sy, chainZ);
    root.add(spGroup.group);
    animatedSpinners.push({ obj: spGroup.group, ratio: 1.15, phase: idx * 0.5 });
  });

  const linkCount = Math.max(28, Math.round(chainLen / 6.8) * 2);
  const linkPitch = chainLen / linkCount;
  const linkCurve = new THREE.CatmullRomCurve3(
    ([
      [0, 0.68],
      [0.7, 0.52],
      [1, 0.18],
      [1, -0.18],
      [0.7, -0.52],
      [0, -0.68],
      [-0.7, -0.52],
      [-1, -0.18],
      [-1, 0.18],
      [-0.7, 0.52],
    ] as const).map(([lx, ly]) => new THREE.Vector3(lx * 1.9, ly * linkPitch * 0.84, 0)),
    true,
  );
  const linkGeo = new THREE.TubeGeometry(linkCurve, 14, 0.65, 6, true);
  const linkMat = new THREE.MeshStandardMaterial({
    color: 0xCF835A,
    roughness: 0.16,
    metalness: 0.96,
  });
  const chainInstanced = new THREE.InstancedMesh(linkGeo, linkMat, linkCount);
  chainInstanced.castShadow = true;
  chainInstanced.receiveShadow = true;
  chainInstanced.frustumCulled = false;
  chainInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  root.add(chainInstanced);
  disposables.push(linkGeo, linkMat);
  const linkDummy = new THREE.Object3D();

  // =========================================================================
  // 11. CONTAINED REGULATOR PENDULUM & PERIPHERAL FLAME-BLUED BREGUET HANDS
  // =========================================================================
  const pendulumGroup = new THREE.Group();
  pendulumGroup.position.set(0, -162, -30);
  const pendB = new AlloyBatchBuilder();
  pendB.addRod(ALLOYS.mirrorSteel, [-4.5, 0, 0], [-4.5, -118, 0], 1.5, 1.5, 16);
  pendB.addRod(ALLOYS.champagneBrass, [0, 0, 0], [0, -124, 0], 1.85, 1.85, 16);
  pendB.addRod(ALLOYS.mirrorSteel, [4.5, 0, 0], [4.5, -118, 0], 1.5, 1.5, 16);
  pendB.addBox(ALLOYS.polishedGold, 0, -56, 0, 16, 4.5, 4.5, 0, 0.6);
  pendB.addDisc(ALLOYS.satinGold, 0, -116, 0, 22, 11, 4.2, 0, 48);
  pendB.addChamferedRing(ALLOYS.roseCopper, 0, -116, 0, 23.5, 3.2, 6, 1.0, 48);
  pendB.addJewelChaton(0, -116, 5.2, 5.2, ALLOYS.brassChaton);
  pendB.addRod(ALLOYS.polishedGold, [0, -138, 0], [0, -148, 0], 2.2, 0.5, 16);
  const pendMesh = pendB.compile(materials.alloyMaterial);
  pendulumGroup.add(pendMesh);
  disposables.push(pendMesh.geometry);

  const bobJewel = new THREE.Mesh(capJewelGeo, materials.rubyMaterial);
  bobJewel.scale.set(0.85, 0.85, 0.85);
  bobJewel.position.set(0, -116, 7.6);
  pendulumGroup.add(bobJewel);
  root.add(pendulumGroup);

  // Peripheral Flame-Blued Breguet Chronometer Pointers riding cleanly around chapter ring (Z = +41)
  const minuteHandGroup = new THREE.Group();
  minuteHandGroup.position.set(0, 0, 41);
  const mhB = new AlloyBatchBuilder();
  mhB.addChamferedRing(ALLOYS.flameBluedSteel, 0, 214, 0, 8.5, 2.2, 2.6, 0.35, 32);
  mhB.addRod(ALLOYS.flameBluedSteel, [0, 222, 0], [0, 242, 0], 2.1, 0.4, 16);
  mhB.addBox(ALLOYS.polishedGold, 0, 204, 0, 2.2, 7.5, 2.2, 0, 0.3);
  const mhMesh = mhB.compile(materials.alloyMaterial);
  minuteHandGroup.add(mhMesh);
  disposables.push(mhMesh.geometry);
  root.add(minuteHandGroup);

  const hourHandGroup = new THREE.Group();
  hourHandGroup.position.set(0, 0, 40);
  const hhB = new AlloyBatchBuilder();
  hhB.addChamferedRing(ALLOYS.roseCopper, 0, 218, 0, 7.2, 2.1, 2.4, 0.35, 32);
  hhB.addRod(ALLOYS.roseCopper, [0, 225, 0], [0, 238, 0], 2.4, 0.5, 16);
  const hhMesh = hhB.compile(materials.alloyMaterial);
  hourHandGroup.add(hhMesh);
  disposables.push(hhMesh.geometry);
  root.add(hourHandGroup);

  return {
    root,
    update(windPhase: number, balancePhase: number, pendulumAngle: number, driveVelocity = 1) {
      for (const s of animatedSpinners) {
        s.obj.rotation.z = -(s.phase + windPhase * s.ratio);
      }

      // Live Breguet Power-Reserve indicator needle responds smoothly to winding torque!
      const normTorque = Math.max(0, Math.min(1, Math.abs(driveVelocity) / 3.8));
      reserveHand.rotation.z = (-34 + normTorque * 158) * DEG;

      // Crisp Swiss balance wheel harmonic oscillation & escapement pallet rock
      balanceGroup.rotation.z = Math.sin(balancePhase) * 0.92;
      palletGroup.rotation.z = Math.tanh(Math.sin(balancePhase) * 3.2) * 0.16;

      // Working Cross-Layer Crank-Slider Kinematics (exact trigonometric linkage!)
      const crankTheta = windPhase * 1.45 + 0.6;
      crankDiscGroup.rotation.z = crankTheta;
      const relTheta = crankTheta - slideAngle;
      const pinX = crankX + Math.cos(crankTheta) * crankRadius;
      const pinY = crankY + Math.sin(crankTheta) * crankRadius;
      const slideDist =
        crankRadius * Math.cos(relTheta) +
        Math.sqrt(Math.max(1, rodLength * rodLength - (crankRadius * Math.sin(relTheta)) ** 2));
      const blockX = crankX + Math.cos(slideAngle) * slideDist;
      const blockY = crankY + Math.sin(slideAngle) * slideDist;
      conRodGroup.position.set(pinX, pinY, railZ + 6);
      conRodGroup.rotation.z = Math.atan2(blockY - pinY, blockX - pinX);
      sliderBlock.position.set(blockX, blockY, railZ + 1);

      // Damped regulator pendulum swing
      pendulumGroup.rotation.z = pendulumAngle * 0.72;

      // Peripheral Breguet pointers glide serenely along the Roman chapter ring
      minuteHandGroup.rotation.z = -windPhase * 0.18;
      hourHandGroup.rotation.z = -windPhase * 0.03 - 0.85;

      // Update tight pitch-matched instanced rose-copper roller chain
      for (let i = 0; i < linkCount; i++) {
        const dist = (((i * linkPitch + windPhase * 1.15 * spR) % chainLen) + chainLen) % chainLen;
        let segIdx = chainSegs.length - 1;
        while (segIdx > 0 && dist < chainSegs[segIdx]!.start) {
          segIdx--;
        }
        const seg = chainSegs[segIdx]!;
        const local = dist - seg.start;
        let px = seg.x;
        let py = seg.y;
        let angle = seg.a;
        if (seg.arc) {
          angle += local / spR;
          px += spR * Math.cos(angle);
          py += spR * Math.sin(angle);
          angle += Math.PI * 0.5;
        } else {
          px += local * Math.cos(angle);
          py += local * Math.sin(angle);
        }
        linkDummy.position.set(px, py, chainZ);
        linkDummy.rotation.set(0, (i % 2) * (Math.PI * 0.5) + 0.34, angle - Math.PI * 0.5, "ZXY");
        linkDummy.updateMatrix();
        chainInstanced.setMatrixAt(i, linkDummy.matrix);
      }
      chainInstanced.instanceMatrix.needsUpdate = true;
    },
    dispose() {
      for (const d of disposables) d.dispose();
    },
  };
}
