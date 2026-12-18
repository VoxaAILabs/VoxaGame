import * as THREE from "three";
import { ALLOYS, type MaterialLibrary } from "../studio/alloyMaterials.ts";
import { AlloyBatchBuilder } from "./geometryBuilders.ts";

const DEG = Math.PI / 180;
const COMB_START_DEG = -36;
const COMB_END_DEG = 56;
const TINE_COUNT = 96;
export const COMB_PIN_COUNT = 8;

export function getCombPinAngleDeg(pinIndex: number): number {
  const margin = 6.5;
  return COMB_START_DEG + margin + ((COMB_END_DEG - COMB_START_DEG - margin * 2) * pinIndex) / (COMB_PIN_COUNT - 1);
}

export interface CombPinVisual {
  readonly index: number;
  readonly angleDeg: number;
  readonly pivotGroup: THREE.Group;
  readonly hitMesh: THREE.Mesh;
  readonly capMat: THREE.MeshStandardMaterial;
  readonly targetHalo: THREE.Mesh;
  readonly targetHaloMat: THREE.MeshBasicMaterial;
}

export interface MusicalCombRig {
  readonly root: THREE.Group;
  readonly pinHitMeshes: THREE.Mesh[];
  update(
    stylusAngleDeg: number,
    combPins: readonly boolean[],
    targetPins: readonly number[],
    pinFlash: readonly number[],
    hoveredPin: number | null,
    elapsed: number,
  ): void;
  dispose(): void;
}

/**
 * Builds the signature Swiss Reuge-inspired 96-tine curved steel musical comb
 * anchored along the upper-right observatory crescent, complete with:
 * - 96 tapered individual steel tines that physically deflect & flare amber-gold when struck
 * - 8 interactive clickable chamfered brass chime pins with glowing sapphire target rings
 * - Sweeping flame-blued steel & synthetic-ruby reader stylus arm
 */
export function createMusicalComb(materials: MaterialLibrary): MusicalCombRig {
  const root = new THREE.Group();
  const disposables: Array<{ dispose(): void }> = [];

  // Multi-tiered architectural comb crescent mount (Story 1 -> Story 3 depth Z = -22..+38!)
  const baseB = new AlloyBatchBuilder();
  const zBack = 6;

  // Deep rear anthracite structural soundboard spine (creates dramatic oblique depth!)
  baseB.addArcPlate(ALLOYS.midnightIron, 0, 0, zBack - 26, 332, 286, COMB_START_DEG - 4, COMB_END_DEG + 4, 20, 1.5);
  baseB.addArcPlate(ALLOYS.anthracite, 0, 0, zBack - 8, 336, 294, COMB_START_DEG - 4, COMB_END_DEG + 4, 22, 1.6);
  baseB.addArcPlate(ALLOYS.antiqueBrass, 0, 0, zBack + 6, 335, 304, COMB_START_DEG - 3, COMB_END_DEG + 3, 12, 1.3);
  // Mid-dark brushed rhodium-plated scale plate (eliminates harsh white glare in Obsidian Noir!)
  baseB.addArcPlate(ALLOYS.rhodiumBrushed, 0, 0, zBack + 13, 326, 310, COMB_START_DEG - 2, COMB_END_DEG + 2, 4.0, 0.6);
  baseB.addArcPlate(ALLOYS.burnishedCopper, 0, 0, zBack + 12, 303, 294, COMB_START_DEG - 2, COMB_END_DEG + 2, 6.2, 0.7);

  // Inner resonator comb anchor track bolted cleanly to the main chronometer bezel (R = 258..274)
  baseB.addArcPlate(ALLOYS.gunmetal, 0, 0, zBack + 14, 276, 256, COMB_START_DEG - 2, COMB_END_DEG + 2, 9, 0.9);
  baseB.addArcPlate(ALLOYS.satinGold, 0, 0, zBack + 19.5, 272, 261, COMB_START_DEG - 1, COMB_END_DEG + 1, 3.8, 0.5);

  // Heavy stepped structural anchor bridges & pillars bolting comb soundboard across front/rear rings
  for (const angDeg of [COMB_START_DEG - 1.5, 10, COMB_END_DEG + 1.5]) {
    const a = angDeg * DEG;
    baseB.addBridgeLink(
      ALLOYS.champagneBrass,
      Math.cos(a) * 238,
      Math.sin(a) * 238,
      Math.cos(a) * 324,
      Math.sin(a) * 324,
      zBack - 2,
      16,
      11,
      true,
    );
    baseB.addRod(
      ALLOYS.mirrorSteel,
      [Math.cos(a) * 316, Math.sin(a) * 316, zBack - 34],
      [Math.cos(a) * 316, Math.sin(a) * 316, zBack + 14],
      4.5,
      4.5,
      20,
    );
    baseB.addSlottedScrew(ALLOYS.flameBluedSteel, Math.cos(a) * 320, Math.sin(a) * 320, zBack + 16, 3.4, angDeg + 20);
  }

  // 34 exterior comb mounting micro-screws & curved S-spring retainers (dense macro craft!)
  for (let i = 0; i < 34; i++) {
    const aDeg = COMB_START_DEG + ((COMB_END_DEG - COMB_START_DEG) * i) / 33;
    const a = aDeg * DEG;
    const rx = Math.cos(a) * 318;
    const ry = Math.sin(a) * 318;
    baseB.addSlottedScrew(i % 2 === 0 ? ALLOYS.flameBluedSteel : ALLOYS.mirrorSteel, rx, ry, zBack + 16, 2.25, aDeg + 45);
    const lx = Math.cos(a) * 340;
    const ly = Math.sin(a) * 340;
    baseB.addBox(ALLOYS.champagneBrass, lx, ly, zBack + 4, 14, 3.4, 5.4, aDeg, 0.55);
    if (i % 2 === 0) {
      const spPts: Array<[number, number, number]> = [
        [Math.cos((aDeg - 0.8) * DEG) * 268, Math.sin((aDeg - 0.8) * DEG) * 268, zBack + 22.0],
        [Math.cos((aDeg + 0.9) * DEG) * 275, Math.sin((aDeg + 0.9) * DEG) * 275, zBack + 22.8],
        [Math.cos((aDeg - 0.8) * DEG) * 283, Math.sin((aDeg - 0.8) * DEG) * 283, zBack + 22.4],
        [Math.cos((aDeg + 0.4) * DEG) * 290, Math.sin((aDeg + 0.4) * DEG) * 290, zBack + 21.8],
      ];
      baseB.addTube(ALLOYS.mirrorSteel, spPts, 0.78, 12, 6, false);
    }
  }

  // Fine continuous resonator stabilizer wires curving across the tine bed
  for (const [wireR, wireZ, fin] of [
    [282, zBack + 22.5, ALLOYS.polishedGold],
    [306, zBack + 16.5, ALLOYS.watchSteel],
    [329, zBack + 16.0, ALLOYS.roseCopper],
  ] as const) {
    const pts: Array<[number, number, number]> = [];
    for (let k = 0; k <= 24; k++) {
      const a = (COMB_START_DEG + ((COMB_END_DEG - COMB_START_DEG) * k) / 24) * DEG;
      pts.push([Math.cos(a) * wireR, Math.sin(a) * wireR, wireZ]);
    }
    baseB.addTube(fin, pts, 1.15, 64, 8, false);
  }

  const baseMesh = baseB.compile(materials.alloyMaterial);
  root.add(baseMesh);
  disposables.push(baseMesh.geometry);

  // =========================================================================
  // 96 INDIVIDUAL TAPERED STEEL MUSICAL COMB TINES (Instanced + Per-Tine Glow!)
  // =========================================================================
  // Using InstancedMesh with per-instance color gives 96 crisp gleaming steel tines
  // in ONE draw call while animating exact spring deflection & warm amber glow!
  // Tapered mirror-lapped steel comb tines with crisp crevice spacing for razor-dark HBAO!
  const tineGeo = new THREE.BoxGeometry(1, 1.32, 3.15);
  // Shift pivot to outer clamped root (x = 0 -> extends inward along -X)
  tineGeo.translate(-0.5, 0, 0);
  const tineMat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.10,
    metalness: 0.98,
    emissive: new THREE.Color(0xF5A830),
    emissiveIntensity: 0.0,
  });
  // Allow per-instance color to drive warm amber strike luminescence cleanly
  tineMat.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      "#include <emissivemap_fragment>",
      `#include <emissivemap_fragment>
#ifdef USE_INSTANCING_COLOR
float strikeBoost = max(0.0, vColor.r - 0.92) * 18.0;
totalEmissiveRadiance += vec3(1.45, 0.86, 0.24) * strikeBoost;
#endif`,
    );
  };

  const tineInstanced = new THREE.InstancedMesh(tineGeo, tineMat, TINE_COUNT);
  tineInstanced.castShadow = true;
  tineInstanced.receiveShadow = true;
  tineInstanced.frustumCulled = false;
  tineInstanced.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
  root.add(tineInstanced);
  disposables.push(tineGeo, tineMat);

  const tineAngles: number[] = [];
  const tineLengths: number[] = [];
  const tineDeflect = new Float32Array(TINE_COUNT);
  const tineGlow = new Float32Array(TINE_COUNT);
  const tineDummy = new THREE.Object3D();
  const baseSteelColor = new THREE.Color(0xD2D7E0);
  const glowAmberColor = new THREE.Color(1.06, 0.94, 0.72);
  const tempColor = new THREE.Color();

  for (let i = 0; i < TINE_COUNT; i++) {
    const t = i / (TINE_COUNT - 1);
    const angDeg = COMB_START_DEG + (COMB_END_DEG - COMB_START_DEG) * t;
    tineAngles.push(angDeg);
    // Graduated musical length (longer bass at lower angle, crisper treble at upper angle)
    tineLengths.push(48 - t * 14);
    tineInstanced.setColorAt(i, baseSteelColor);
  }
  if (tineInstanced.instanceColor) {
    tineInstanced.instanceColor.needsUpdate = true;
  }

  // =========================================================================
  // 8 INTERACTIVE CLICKABLE BRASS CHIME PINS ALONG THE COMB BARREL
  // =========================================================================
  const pins: CombPinVisual[] = [];
  const pinHitMeshes: THREE.Mesh[] = [];
  const pinShaftGeo = new THREE.CylinderGeometry(3.4, 4.0, 14, 24);
  pinShaftGeo.rotateX(Math.PI * 0.5);
  const pinHeadGeo = new THREE.CylinderGeometry(5.8, 5.2, 5.4, 28);
  pinHeadGeo.rotateX(Math.PI * 0.5);
  const pinHitGeo = new THREE.CylinderGeometry(12.5, 12.5, 22, 16);
  pinHitGeo.rotateX(Math.PI * 0.5);
  const haloGeo = new THREE.RingGeometry(8.2, 11.4, 36);
  const hitMat = new THREE.MeshBasicMaterial({ visible: false });
  disposables.push(pinShaftGeo, pinHeadGeo, pinHitGeo, haloGeo, hitMat);

  for (let i = 0; i < COMB_PIN_COUNT; i++) {
    const angleDeg = getCombPinAngleDeg(i);
    const a = angleDeg * DEG;
    const pinR = 266;
    const px = Math.cos(a) * pinR;
    const py = Math.sin(a) * pinR;

    const pivotGroup = new THREE.Group();
    pivotGroup.position.set(px, py, zBack + 21);

    const capMat = new THREE.MeshStandardMaterial({
      color: 0xDFBC74,
      roughness: 0.18,
      metalness: 0.94,
      emissive: new THREE.Color(0xF6B33D),
      emissiveIntensity: 0.0,
    });
    disposables.push(capMat);

    const shaft = new THREE.Mesh(pinShaftGeo, capMat);
    shaft.castShadow = true;
    pivotGroup.add(shaft);

    const head = new THREE.Mesh(pinHeadGeo, capMat);
    head.position.z = 7.5;
    head.castShadow = true;
    pivotGroup.add(head);

    // Tiny ruby jewel dot inset in center of each brass chime pin
    const dotGeo = new THREE.SphereGeometry(2.1, 14, 10);
    dotGeo.scale(1, 1, 0.5);
    disposables.push(dotGeo);
    const dotMesh = new THREE.Mesh(dotGeo, materials.rubyMaterial);
    dotMesh.position.z = 10.2;
    pivotGroup.add(dotMesh);

    // Target harmonic sapphire halo ring (visible when this pin is a puzzle target!)
    const targetHaloMat = new THREE.MeshBasicMaterial({
      color: 0x4EA3FF,
      transparent: true,
      opacity: 0.0,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    disposables.push(targetHaloMat);
    const targetHalo = new THREE.Mesh(haloGeo, targetHaloMat);
    targetHalo.position.set(px, py, zBack + 23.5);
    root.add(targetHalo);

    const hitMesh = new THREE.Mesh(pinHitGeo, hitMat);
    hitMesh.position.set(px, py, zBack + 28);
    hitMesh.userData = { interactKind: "combPin", pinIndex: i };
    root.add(hitMesh);
    pinHitMeshes.push(hitMesh);

    root.add(pivotGroup);
    pins.push({ index: i, angleDeg, pivotGroup, hitMesh, capMat, targetHalo, targetHaloMat });
  }

  // =========================================================================
  // SWEEPING FLAME-BLUED STEEL & RUBY-TIPPED READER STYLUS ARM
  // =========================================================================
  const stylusGroup = new THREE.Group();
  stylusGroup.position.set(0, 0, zBack + 28);
  const stB = new AlloyBatchBuilder();
  // Graceful curved peripheral stylus arm riding along the comb inner track
  stB.addBridgeLink(ALLOYS.flameBluedSteel, 244, 0, 278, 0, 2, 6.2, 3.6, false, ALLOYS.polishedGold);
  stB.addRod(ALLOYS.polishedGold, [274, 0, 2], [292, 0, -4], 1.7, 0.85, 16);
  stB.addDisc(ALLOYS.satinGold, 256, 0, 3, 6.5, 4.5, 0.7, 0, 24);
  const stMesh = stB.compile(materials.alloyMaterial);
  stylusGroup.add(stMesh);
  disposables.push(stMesh.geometry);

  const stylusTipGeo = new THREE.SphereGeometry(3.1, 18, 12);
  const stylusTip = new THREE.Mesh(stylusTipGeo, materials.rubyMaterial);
  stylusTip.position.set(278, 0, 4.2);
  stylusGroup.add(stylusTip);
  disposables.push(stylusTipGeo);
  root.add(stylusGroup);

  return {
    root,
    pinHitMeshes,
    update(stylusAngleDeg, combPins, targetPins, pinFlash, hoveredPin, elapsed) {
      stylusGroup.rotation.z = stylusAngleDeg * DEG;

      // Update the 8 interactive brass chime pins
      for (let i = 0; i < COMB_PIN_COUNT; i++) {
        const pin = pins[i]!;
        const active = combPins[i] ?? false;
        const flash = pinFlash[i] ?? 0;
        const isTarget = targetPins.includes(i);
        const hovered = hoveredPin === i;

        const targetZ = zBack + (active ? 25.5 : 17.8);
        pin.pivotGroup.position.z += (targetZ - pin.pivotGroup.position.z) * 0.25;
        pin.capMat.color.setHex(active ? 0xF2D388 : hovered ? 0xD2A95D : 0x7A6648);
        pin.capMat.emissiveIntensity = active
          ? 0.28 + flash * 1.9 + (hovered ? 0.35 : 0)
          : hovered
            ? 0.45
            : 0.02;

        if (isTarget) {
          const pulse = 0.55 + 0.45 * Math.sin(elapsed * 4.2 + i);
          pin.targetHaloMat.color.setHex(active ? 0xFFCE59 : 0x4EA6FF);
          pin.targetHaloMat.opacity = active ? 0.55 + flash * 0.45 : 0.42 + pulse * 0.48;
          const sc = active ? 1.04 + flash * 0.2 : 0.96 + pulse * 0.14;
          pin.targetHalo.scale.set(sc, sc, 1);
        } else {
          pin.targetHaloMat.opacity = hovered ? 0.45 : 0.0;
          pin.targetHaloMat.color.setHex(0xF0C96E);
        }
      }

      // Update all 96 tapered steel comb tines: Gaussian deflection ripple + amber strike glow!
      for (let i = 0; i < TINE_COUNT; i++) {
        const angDeg = tineAngles[i]!;
        const a = angDeg * DEG;
        const len = tineLengths[i]!;

        // Subtle continuous ripple from sweeping stylus + dramatic deflection near active flashing pins
        const dStylus = (stylusAngleDeg - angDeg) * 0.85;
        let targetDeflect = Math.abs(dStylus) < 2.6 ? -0.14 * Math.exp(-dStylus * dStylus) : 0;
        let strikeBoost = 0;

        for (let p = 0; p < COMB_PIN_COUNT; p++) {
          const fl = pinFlash[p] ?? 0;
          if (fl <= 0.01) continue;
          const dp = (angDeg - pins[p]!.angleDeg) * 0.38;
          if (Math.abs(dp) < 2.6) {
            const env = Math.exp(-dp * dp) * fl;
            targetDeflect -= env * 0.24 * Math.cos(elapsed * 46 + i);
            strikeBoost = Math.max(strikeBoost, env);
          }
        }

        tineDeflect[i] = tineDeflect[i]! * 0.72 + targetDeflect * 0.28;
        tineGlow[i] = Math.max(strikeBoost, tineGlow[i]! * 0.88);

        const rootR = 315;
        tineDummy.position.set(Math.cos(a) * rootR, Math.sin(a) * rootR, zBack + 18.2);
        tineDummy.rotation.set(0, tineDeflect[i]!, a, "ZXY");
        tineDummy.scale.set(len, 1, 1);
        tineDummy.updateMatrix();
        tineInstanced.setMatrixAt(i, tineDummy.matrix);

        tempColor.copy(baseSteelColor).lerp(glowAmberColor, Math.min(1, tineGlow[i]!));
        tineInstanced.setColorAt(i, tempColor);
      }

      tineInstanced.instanceMatrix.needsUpdate = true;
      if (tineInstanced.instanceColor) {
        tineInstanced.instanceColor.needsUpdate = true;
      }
    },
    dispose() {
      for (const d of disposables) d.dispose();
    },
  };
}
