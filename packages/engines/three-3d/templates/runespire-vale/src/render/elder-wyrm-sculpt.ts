/**
 * Arcane Elder Wyrm (秘法古龙) — 100% Original Sculpted Boss Rig & Animator
 *
 * Built from scratch on `@pressmake/three-runtime/procedural-sculpt` & `@pressmake/three-runtime/rig`:
 * - Dark-Epic Western High-Fantasy × Black Myth: Wukong chiaroscuro silhouette & material hierarchy
 * - Proportions: ~5.4m body+tail length, ~6.5m articulated wingspan, ~3.5m reared crown height
 * - Full articulated skeleton (25 bones): root -> pelvis -> chest -> neck1 -> neck2 -> head -> jaw,
 *   chest -> halo (floating gilded rune ring), chest -> wingBase/Mid/Tip L/R,
 *   foreLeg/forePaw L/R, hindLeg/hindPaw L/R, tail1 -> tail2 -> tail3
 * - 11 integrated obsidian+sapphire dorsal crystal spines, arcane sapphire dragon heart in forged-gold
 *   bezel, sweeping antique-gold horns, deep velvety storm-obsidian scalloped wing membranes with
 *   razor-crisp glowing sapphire arcane veins, muscular 4-limbed stance with 3-toed claws,
 *   crescent twin-bladed sapphire tail halberd, and 64×64×96 voxel AO baking
 */

import * as THREE from "three";
import {
  createProceduralSculptBuilder,
  instantiateSculptedRig,
  type CompiledSculptTemplate,
  type ProceduralSculptBuilder,
  type SculptRibbonPoint,
  type SculptSweepPointSpec,
  type SculptedRigHandle,
} from "@pressmake/three-runtime/procedural-sculpt";
import {
  createSecondaryBoneDynamics,
  type SecondaryBoneDynamicsController,
} from "@pressmake/three-runtime/rig";

const PI = Math.PI;
const TAU = PI * 2;
const sin = Math.sin;
const cos = Math.cos;
const SIDES = [-1, 1] as const;

// ---------------------------------------------------------------------------
// Dark-Epic Chiaroscuro Palette (Weathered Obsidian, Patinated Antique Gold, Arcane Sapphire)
// ---------------------------------------------------------------------------

const OBSIDIAN_ABYSS = 0x141b27;
const OBSIDIAN_DEEP = 0x1d2636;
const OBSIDIAN_MID = 0x2c394d;
const OBSIDIAN_LIGHT = 0x43546e;
const OBSIDIAN_CREST = 0x576b88;

const BRONZE_DARK = 0x6b4b28;
const BRONZE_MID = 0xb0803d;
const GOLD_FORGED = 0xe0b358;
const GOLD_BRIGHT = 0xf9de8a;

const SAPPHIRE_DEEP = 0x124782;
const SAPPHIRE_MID = 0x2ca2f0;
const SAPPHIRE_CORE = 0x76e6ff;
const SAPPHIRE_WHITE = 0xdff9ff;

const MEMBRANE_ABYSS = 0x0f1826;
const MEMBRANE_DEEP = 0x162438;
const MEMBRANE_MID = 0x1e3452;
const MEMBRANE_EDGE = 0x2c5686;

const FANG_IVORY = 0xefe5d2;
const CLAW_BASE = 0x1c2330;
const CLAW_TIP = 0x8ea0b8;

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function makeTransformMatrix(
  pos: readonly [number, number, number],
  rotEuler: readonly [number, number, number],
): THREE.Matrix4 {
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(rotEuler[0], rotEuler[1], rotEuler[2], "YXZ"),
  );
  m.compose(new THREE.Vector3(pos[0], pos[1], pos[2]), q, new THREE.Vector3(1, 1, 1));
  return m;
}

/**
 * Sculpted obsidian dorsal crest fin with a deeply embedded luminous sapphire crystal spine
 * sweeping cleanly along the exact same back-pitch axis (zero floating detachment).
 */
function addDorsalSpine(
  b: ProceduralSculptBuilder,
  x: number,
  y: number,
  z: number,
  height: number,
  length: number,
  thick: number,
  pitchBack: number,
  glowIntensity = 1.0,
): void {
  const mat = makeTransformMatrix([x, y, z], [pitchBack, 0, 0]);
  b.plate(
    [
      [-length * 0.56, -height * 0.16],
      [length * 0.44, -height * 0.14],
      [length * 0.10, height * 0.52],
      [-length * 0.34, height * 0.96],
      [-length * 0.66, height * 0.40],
    ],
    0,
    thick,
    OBSIDIAN_MID,
    BRONZE_MID,
    OBSIDIAN_LIGHT,
    0,
    { axis: "x", matrix: mat, polish: 0.74 },
  );

  // Sweeping sapphire crystal core embedded directly inside the obsidian fin crest
  const upY = cos(pitchBack);
  const upZ = sin(pitchBack);
  const fwdY = -sin(pitchBack);
  const fwdZ = cos(pitchBack);
  const pt = (alongUp: number, alongFwd: number): [number, number, number] => [
    x,
    y + alongUp * upY + alongFwd * fwdY,
    z + alongUp * upZ + alongFwd * fwdZ,
  ];
  const p0 = pt(height * 0.02, -length * 0.12);
  const p1 = pt(height * 0.58, -length * 0.24);
  const p2 = pt(height * 1.14, -length * 0.44);
  b.sweep(
    [
      [p0[0], p0[1], p0[2], thick * 0.92, SAPPHIRE_DEEP, glowIntensity * 0.65],
      [p1[0], p1[1], p1[2], thick * 0.76, SAPPHIRE_MID, glowIntensity],
      [p2[0], p2[1], p2[2], 0.006, SAPPHIRE_CORE, glowIntensity * 1.25],
    ],
    SAPPHIRE_CORE,
    5,
    glowIntensity,
    { polish: 0.92 },
  );
}

/**
 * Curved hugging ventral bronze-and-gold chest/neck/belly armor scute.
 */
function addCurvedScute(
  b: ProceduralSculptBuilder,
  y: number,
  z: number,
  halfW: number,
  radius: number,
  curveBackZ: number,
  dropY: number,
  colorMain = BRONZE_MID,
  colorTrim = GOLD_FORGED,
): void {
  b.sweep(
    [
      [-halfW, y + dropY, z - curveBackZ, radius * 0.48, BRONZE_DARK],
      [-halfW * 0.58, y + dropY * 0.25, z - curveBackZ * 0.28, radius * 0.88, colorMain],
      [0, y, z, radius, colorTrim],
      [halfW * 0.58, y + dropY * 0.25, z - curveBackZ * 0.28, radius * 0.88, colorMain],
      [halfW, y + dropY, z - curveBackZ, radius * 0.48, BRONZE_DARK],
    ],
    colorMain,
    6,
    0.04,
    { aspect: 0.58, polish: 0.82 },
  );
}

function addTalon(
  b: ProceduralSculptBuilder,
  x: number,
  y: number,
  z: number,
  dirX: number,
  dirZ: number,
  length: number,
  radius: number,
): void {
  const pts: SculptSweepPointSpec[] = [
    [x, y + radius * 0.9, z, radius, CLAW_BASE],
    [x + dirX * length * 0.46, y + radius * 1.18, z + dirZ * length * 0.46, radius * 0.80, OBSIDIAN_LIGHT],
    [x + dirX * length * 0.84, y + radius * 0.44, z + dirZ * length * 0.84, radius * 0.42, CLAW_TIP],
    [x + dirX * length, y + 0.012, z + dirZ * length, 0.008, GOLD_BRIGHT],
  ];
  b.sweep(pts, CLAW_BASE, 6, 0, { polish: 0.82 });
}

/**
 * Builds a high-density curved, cambered, deeply scalloped dragon wing membrane bay
 * in velvety dark storm-obsidian with crisp branching sapphire arcane rune veins.
 */
function addWingMembraneBay(
  b: ProceduralSculptBuilder,
  sparA: readonly (readonly [number, number, number])[],
  sparB: readonly (readonly [number, number, number])[],
  secondaryBone: number,
  secWeightA: readonly [number, number],
  secWeightB: readonly [number, number],
  camberDir: readonly [number, number, number],
  camberAmp: number,
  scallopDepth: number,
  withGlowingVeins: boolean,
): void {
  const sampleSpar = (
    spar: readonly (readonly [number, number, number])[],
    t: number,
  ): [number, number, number] => {
    const u = Math.max(0, Math.min(1, t));
    const n = spar.length - 1;
    const scaled = u * n;
    const idx = Math.min(n - 1, Math.floor(scaled));
    const f = scaled - idx;
    const p0 = spar[idx]!;
    const p1 = spar[idx + 1]!;
    return [lerp(p0[0], p1[0], f), lerp(p0[1], p1[1], f), lerp(p0[2], p1[2], f)];
  };

  const rows = 7;
  const cols = 10;
  const grid: SculptRibbonPoint[][] = [];

  for (let r = 0; r <= rows; r++) {
    const vr = r / rows;
    const rowPts: SculptRibbonPoint[] = [];
    const pA = sampleSpar(sparA, vr);
    const pB = sampleSpar(sparB, vr);
    const wA = lerp(secWeightA[0], secWeightA[1], vr);
    const wB = lerp(secWeightB[0], secWeightB[1], vr);

    for (let c = 0; c <= cols; c++) {
      const vc = c / cols;
      const arch = sin(vc * PI);
      const scallopPull = vr * vr * arch * scallopDepth;
      const effVr = Math.max(0.04, vr - scallopPull);
      const qA = sampleSpar(sparA, effVr);
      const qB = sampleSpar(sparB, effVr);

      const billow = arch * sin(vr * PI * 0.88) * camberAmp;
      const pleat = sin(vc * PI * 4) * 0.012 * vr;
      const px = lerp(qA[0], qB[0], vc) + camberDir[0] * (billow + pleat);
      const py = lerp(qA[1], qB[1], vc) + camberDir[1] * (billow + pleat);
      const pz = lerp(qA[2], qB[2], vc) + camberDir[2] * (billow + pleat);

      // Velvety dark storm-obsidian leather transitioning to subtle arcane-blue rim at the scallop edge
      let color = vr < 0.32 ? MEMBRANE_ABYSS : vr < 0.68 ? MEMBRANE_DEEP : vr < 0.90 ? MEMBRANE_MID : MEMBRANE_EDGE;
      let glimmer = 0;

      if (withGlowingVeins) {
        // Subtle luminous sapphire sheen along the extreme scalloped edge & thin center rune line
        const isTrailingRim = r === rows && c >= 2 && c <= cols - 2;
        const isThinCenter = c === cols / 2 && r >= 2 && r <= rows - 1;
        if (isTrailingRim) {
          color = SAPPHIRE_MID;
          glimmer = 0.42;
        } else if (isThinCenter) {
          color = SAPPHIRE_DEEP;
          glimmer = 0.24;
        }
      }

      const finalPos: [number, number, number] =
        c === 0 ? pA : c === cols ? pB : [px, py, pz];

      rowPts.push({
        position: finalPos,
        color,
        glimmer,
        secondaryBone,
        secondaryWeight: lerp(wA, wB, vc),
      });
    }
    grid.push(rowPts);
  }

  b.membraneGrid(grid, { polish: 0.16, doubleSided: true });

  // Crisp glowing sapphire rune filament & forked arcane branches sculpted across the dark leather
  if (withGlowingVeins) {
    const evalMembranePt = (vr: number, vc: number, lift = 0.016): [number, number, number] => {
      const arch = sin(vc * PI);
      const effVr = Math.max(0.04, vr - vr * vr * arch * scallopDepth);
      const a = sampleSpar(sparA, effVr);
      const bPt = sampleSpar(sparB, effVr);
      const billow = arch * sin(vr * PI * 0.88) * camberAmp + lift;
      return [
        lerp(a[0], bPt[0], vc) + camberDir[0] * billow,
        lerp(a[1], bPt[1], vc) + camberDir[1] * billow,
        lerp(a[2], bPt[2], vc) + camberDir[2] * billow,
      ];
    };

    const mainVein: SculptSweepPointSpec[] = [];
    for (let k = 0; k <= 5; k++) {
      const vr = 0.14 + (k / 5) * 0.74;
      const vc = 0.5 + sin(k * 1.4) * 0.045;
      const p = evalMembranePt(vr, vc, 0.015);
      mainVein.push([
        p[0],
        p[1],
        p[2],
        k === 0 || k === 5 ? 0.007 : 0.018,
        k === 2 || k === 3 ? SAPPHIRE_CORE : SAPPHIRE_MID,
        k === 2 || k === 3 ? 1.15 : 0.85,
      ]);
    }
    b.sweep(mainVein, SAPPHIRE_MID, 4, 0.9, {
      polish: 0.9,
      secondaryBone,
      secondaryWeight: lerp(secWeightA[1], secWeightB[1], 0.5) * 0.75,
    });

    // Two delicate diagonal arcane sub-branches for intricate draconic wing filigree
    for (const side of SIDES) {
      const pStart = evalMembranePt(0.42, 0.5, 0.014);
      const pMid = evalMembranePt(0.62, 0.5 + side * 0.17, 0.013);
      const pEnd = evalMembranePt(0.80, 0.5 + side * 0.28, 0.010);
      b.sweep(
        [
          [pStart[0], pStart[1], pStart[2], 0.013, SAPPHIRE_CORE, 0.95],
          [pMid[0], pMid[1], pMid[2], 0.011, SAPPHIRE_MID, 0.82],
          [pEnd[0], pEnd[1], pEnd[2], 0.005, SAPPHIRE_MID, 0.62],
        ],
        SAPPHIRE_MID,
        4,
        0.8,
        {
          polish: 0.88,
          secondaryBone,
          secondaryWeight: lerp(secWeightA[1], secWeightB[1], 0.5 + side * 0.2) * 0.75,
        },
      );
    }
  }
}

/**
 * Compiles the 100% original Arcane Elder Wyrm sculptural template with full 64×64×96 voxel AO.
 */
export function createArcaneElderWyrmTemplate(): CompiledSculptTemplate {
  const b = createProceduralSculptBuilder({
    smoothNormalBlend: 0.86,
    heightReferenceY: 3.45,
    verticalShading: true,
    bakeAO: true,
    voxelAO: {
      resolution: [64, 64, 96],
      strength: 0.54,
      intensity: 0.135,
      shadowChannelWeights: [1.0, 0.96, 0.78],
      glimmerThreshold: 0.35,
    },
  });

  // =========================================================================
  // 1. Articulated Dragon Skeleton Hierarchy (25 Bones)
  // =========================================================================
  const root = b.joint("root", -1, 0, 1.38, 0);
  const pelvis = b.joint("pelvis", root, 0, 1.24, -0.62);
  const chest = b.joint("chest", root, 0, 1.62, 0.36);
  const neck1 = b.joint("neck1", chest, 0, 2.02, 0.92);
  const neck2 = b.joint("neck2", neck1, 0, 2.52, 1.26);
  const head = b.joint("head", neck2, 0, 2.92, 1.60);
  const jaw = b.joint("jaw", head, 0, 2.78, 1.66);
  const halo = b.joint("halo", chest, 0, 2.66, 0.06);

  const wingBaseL = b.joint("wingBaseL", chest, -0.46, 2.06, 0.24);
  const wingMidL = b.joint("wingMidL", wingBaseL, -1.62, 2.74, -0.06);
  const wingTipL = b.joint("wingTipL", wingMidL, -2.76, 2.98, -0.34);

  const wingBaseR = b.joint("wingBaseR", chest, 0.46, 2.06, 0.24);
  const wingMidR = b.joint("wingMidR", wingBaseR, 1.62, 2.74, -0.06);
  const wingTipR = b.joint("wingTipR", wingMidR, 2.76, 2.98, -0.34);

  const foreLegL = b.joint("foreLegL", chest, -0.58, 1.44, 0.58);
  const forePawL = b.joint("forePawL", foreLegL, -0.74, 0.68, 0.74);
  const foreLegR = b.joint("foreLegR", chest, 0.58, 1.44, 0.58);
  const forePawR = b.joint("forePawR", foreLegR, 0.74, 0.68, 0.74);

  const hindLegL = b.joint("hindLegL", pelvis, -0.56, 1.22, -0.62);
  const hindPawL = b.joint("hindPawL", hindLegL, -0.72, 0.54, -0.80);
  const hindLegR = b.joint("hindLegR", pelvis, 0.56, 1.22, -0.62);
  const hindPawR = b.joint("hindPawR", hindLegR, 0.72, 0.54, -0.80);

  const tail1 = b.joint("tail1", pelvis, 0, 1.08, -1.10);
  const tail2 = b.joint("tail2", tail1, 0.12, 0.84, -1.90);
  const tail3 = b.joint("tail3", tail2, -0.14, 0.74, -2.54);

  // =========================================================================
  // 2. Broad Muscular Chest, Contoured Obsidian/Gold Armor & Arcane Dragon Heart
  // =========================================================================
  b.use(chest);

  // Sculpted muscular ribcage sloping powerfully upward from lean waist to proud broad breast
  b.sweep(
    [
      [0, 1.24, -0.56, 0.44, OBSIDIAN_DEEP],
      [0, 1.38, -0.14, 0.56, OBSIDIAN_MID],
      [0, 1.58, 0.28, 0.66, OBSIDIAN_MID],
      [0, 1.80, 0.62, 0.58, OBSIDIAN_LIGHT],
      [0, 2.02, 0.88, 0.39, OBSIDIAN_MID],
    ],
    OBSIDIAN_MID,
    12,
    0,
    { aspect: 0.90, polish: 0.36, initialNormal: [1, 0, 0] },
  );

  // Smooth high-segment thoracic breast volume
  b.loft(
    0,
    0.40,
    [
      [1.16, 0.44, 0.44, -0.08, 0, OBSIDIAN_DEEP],
      [1.44, 0.68, 0.58, 0.04, 0, OBSIDIAN_MID],
      [1.74, 0.74, 0.60, 0.12, 0, OBSIDIAN_LIGHT],
      [2.00, 0.58, 0.48, 0.06, 0, OBSIDIAN_MID],
      [2.16, 0.30, 0.34, 0.02, 0, OBSIDIAN_DEEP],
    ],
    OBSIDIAN_MID,
    14,
    0,
    PI / 14,
    true,
  );

  // Hug-fitted curved antique-bronze ventral chest & sternum armor scutes
  addCurvedScute(b, 1.97, 1.07, 0.30, 0.066, 0.16, -0.05, BRONZE_MID, GOLD_FORGED);
  addCurvedScute(b, 1.44, 1.03, 0.40, 0.080, 0.22, 0.06, BRONZE_MID, GOLD_FORGED);
  addCurvedScute(b, 1.22, 0.84, 0.42, 0.082, 0.24, 0.08, BRONZE_MID, GOLD_FORGED);
  addCurvedScute(b, 1.07, 0.44, 0.38, 0.078, 0.20, 0.10, BRONZE_DARK, BRONZE_MID);
  addCurvedScute(b, 1.01, -0.02, 0.34, 0.070, 0.16, 0.10, BRONZE_DARK, BRONZE_MID);

  // Contoured layered shoulder armor & sculpted bronze rib bands hugging the torso
  for (const s of SIDES) {
    // Bulging deltoid muscle cushion bridging chest to forelimb cleanly
    b.ball(s * 0.56, 1.50, 0.56, 0.28, 0.30, 0.28, OBSIDIAN_MID, 10);

    // Sculpted curved shoulder-cap armor ridges wrapping tightly over the shoulder & wing root
    b.sweep(
      [
        [s * 0.22, 1.88, 0.94, 0.062, GOLD_FORGED],
        [s * 0.56, 1.92, 0.74, 0.095, OBSIDIAN_LIGHT],
        [s * 0.76, 1.82, 0.42, 0.105, BRONZE_MID],
        [s * 0.68, 1.72, 0.04, 0.068, OBSIDIAN_MID],
        [s * 0.48, 1.66, -0.26, 0.024, BRONZE_DARK],
      ],
      OBSIDIAN_LIGHT,
      7,
      0,
      { aspect: 0.68, polish: 0.78 },
    );
    // Secondary upper gold trim crest along the pauldron curve
    b.sweep(
      [
        [s * 0.26, 1.98, 0.86, 0.042, GOLD_FORGED],
        [s * 0.58, 2.04, 0.60, 0.056, GOLD_FORGED, 0.08],
        [s * 0.68, 1.96, 0.24, 0.046, BRONZE_MID],
        [s * 0.54, 1.88, -0.08, 0.022, BRONZE_DARK],
      ],
      GOLD_FORGED,
      6,
      0.06,
      { polish: 0.88 },
    );

    // Sculpted flanking rib armor arches along sides of chest
    for (let k = 0; k < 2; k++) {
      const zOff = 0.20 - k * 0.34;
      b.sweep(
        [
          [s * 0.42, 1.82 - k * 0.10, zOff, 0.048, OBSIDIAN_LIGHT],
          [s * 0.62 - k * 0.06, 1.54 - k * 0.08, zOff + 0.04, 0.064, BRONZE_MID],
          [s * 0.38 - k * 0.04, 1.20 - k * 0.04, zOff + 0.08, 0.042, BRONZE_DARK],
        ],
        BRONZE_MID,
        6,
        0,
        { polish: 0.76 },
      );
    }
  }

  // ARCANE SAPPHIRE DRAGON HEART (embedded in sculpted chest cavity with forged-gold bezel claws)
  const heartX = 0;
  const heartY = 1.72;
  const heartZ = 0.99;
  b.ball(heartX, heartY, heartZ - 0.06, 0.26, 0.31, 0.14, OBSIDIAN_ABYSS, 10);
  b.setPolish(0.95);
  b.gem(heartX, heartY, heartZ + 0.04, 0.17, 0.27, 0.13, SAPPHIRE_CORE, 1.25, 6);
  b.gem(heartX, heartY + 0.02, heartZ + 0.11, 0.09, 0.15, 0.07, SAPPHIRE_WHITE, 1.55, 5);
  const bezelPts: SculptSweepPointSpec[] = [];
  for (let i = 0; i <= 16; i++) {
    const a = (i * TAU) / 16;
    bezelPts.push([
      heartX + sin(a) * 0.22,
      heartY + cos(a) * 0.28,
      heartZ + 0.01,
      0.034,
      i % 2 === 0 ? GOLD_FORGED : BRONZE_MID,
    ]);
  }
  b.sweep(bezelPts, GOLD_FORGED, 6, 0.14, { polish: 0.90 });
  for (let k = 0; k < 6; k++) {
    const a = (k * TAU) / 6 + PI / 6;
    b.sweep(
      [
        [heartX + sin(a) * 0.28, heartY + cos(a) * 0.34, heartZ - 0.04, 0.036, BRONZE_MID],
        [heartX + sin(a) * 0.16, heartY + cos(a) * 0.21, heartZ + 0.10, 0.024, GOLD_FORGED],
        [heartX + sin(a) * 0.11, heartY + cos(a) * 0.14, heartZ + 0.12, 0.008, GOLD_BRIGHT],
      ],
      GOLD_FORGED,
      5,
      0.12,
      { polish: 0.92 },
    );
  }
  b.setPolish(null);

  // Dorsal spines #4, #5, #6 along upper chest & back (tallest crest over shoulders)
  addDorsalSpine(b, 0, 2.08, 0.54, 0.44, 0.30, 0.050, -0.34, 1.05);
  addDorsalSpine(b, 0, 1.96, 0.12, 0.50, 0.34, 0.054, -0.44, 1.10);
  addDorsalSpine(b, 0, 1.76, -0.30, 0.44, 0.30, 0.048, -0.52, 1.00);

  // =========================================================================
  // 3. Floating Rotating Gilded Arcane Rune Halo (`halo`)
  // =========================================================================
  b.use(halo);
  const hx = 0;
  const hy = 2.66;
  const hz = 0.06;

  const haloPoint = (rad: number, angle: number, zOff = 0): [number, number, number] => [
    hx + sin(angle) * rad,
    hy + cos(angle) * rad,
    hz + zOff,
  ];

  const innerHalo: SculptSweepPointSpec[] = [];
  const outerHalo: SculptSweepPointSpec[] = [];
  for (let i = 0; i <= 32; i++) {
    const a = (i * TAU) / 32;
    const pIn = haloPoint(0.76, a, 0);
    const pOut = haloPoint(0.96, a, 0);
    innerHalo.push([pIn[0], pIn[1], pIn[2], 0.036, i % 4 === 0 ? GOLD_BRIGHT : GOLD_FORGED, 0.38]);
    outerHalo.push([pOut[0], pOut[1], pOut[2], 0.024, i % 2 === 0 ? GOLD_FORGED : BRONZE_MID, 0.28]);
  }
  b.sweep(innerHalo, GOLD_FORGED, 6, 0.36, { polish: 0.92 });
  b.sweep(outerHalo, BRONZE_MID, 5, 0.25, { polish: 0.88 });

  for (let k = 0; k < 8; k++) {
    const a = (k * TAU) / 8;
    const p0 = haloPoint(0.68, a, 0);
    const p1 = haloPoint(k % 2 === 0 ? 1.24 : 1.09, a, 0);
    b.sweep(
      [
        [p0[0], p0[1], p0[2], 0.032, BRONZE_MID, 0.22],
        [lerp(p0[0], p1[0], 0.55), lerp(p0[1], p1[1], 0.55), lerp(p0[2], p1[2], 0.55), 0.038, GOLD_FORGED, 0.42],
        [p1[0], p1[1], p1[2], 0.006, GOLD_BRIGHT, 0.72],
      ],
      GOLD_FORGED,
      5,
      0.4,
      { polish: 0.92 },
    );

    const pGem = haloPoint(0.86, a + PI / 8, 0.02);
    b.gem(pGem[0], pGem[1], pGem[2], 0.048, 0.088, 0.036, SAPPHIRE_CORE, 1.2, 5);
  }

  // =========================================================================
  // 4. Muscular S-Curved Dragon Neck (`neck1`, `neck2`) + Spines #1..#3
  // =========================================================================
  b.use(neck1);
  b.sweep(
    [
      [0, 1.92, 0.76, 0.40, OBSIDIAN_MID],
      [0, 2.18, 1.00, 0.34, OBSIDIAN_MID],
      [0, 2.40, 1.16, 0.30, OBSIDIAN_LIGHT],
      [0, 2.58, 1.28, 0.27, OBSIDIAN_MID],
    ],
    OBSIDIAN_MID,
    10,
    0,
    { aspect: 0.94, polish: 0.36, initialNormal: [1, 0, 0] },
  );
  addCurvedScute(b, 2.13, 1.32, 0.26, 0.058, 0.14, 0.04, BRONZE_MID, GOLD_FORGED);
  addCurvedScute(b, 2.34, 1.46, 0.23, 0.054, 0.12, 0.04, BRONZE_MID, GOLD_FORGED);
  for (const s of SIDES) {
    b.sweep(
      [
        [s * 0.32, 2.02, 0.86, 0.068, OBSIDIAN_LIGHT],
        [s * 0.29, 2.28, 1.08, 0.058, BRONZE_DARK],
        [s * 0.25, 2.54, 1.24, 0.044, OBSIDIAN_LIGHT],
      ],
      OBSIDIAN_LIGHT,
      6,
      0,
      { polish: 0.65 },
    );
  }
  addDorsalSpine(b, 0, 2.36, 0.90, 0.34, 0.24, 0.044, -0.78, 0.96); // Spine #3

  b.use(neck2);
  b.sweep(
    [
      [0, 2.50, 1.22, 0.28, OBSIDIAN_MID],
      [0, 2.74, 1.36, 0.26, OBSIDIAN_LIGHT],
      [0, 2.90, 1.54, 0.25, OBSIDIAN_MID],
    ],
    OBSIDIAN_MID,
    10,
    0,
    { aspect: 0.94, polish: 0.38, initialNormal: [1, 0, 0] },
  );
  addCurvedScute(b, 2.55, 1.54, 0.20, 0.048, 0.10, 0.04, BRONZE_MID, GOLD_FORGED);
  addCurvedScute(b, 2.74, 1.62, 0.16, 0.042, 0.08, 0.03, BRONZE_DARK, BRONZE_MID);
  addDorsalSpine(b, 0, 2.66, 1.12, 0.28, 0.20, 0.038, -0.96, 0.95); // Spine #2
  addDorsalSpine(b, 0, 2.94, 1.30, 0.24, 0.18, 0.034, -1.12, 0.95); // Spine #1

  // =========================================================================
  // 5. Regal Sculpted Western Dragon Skull, Sweeping Horns, Deep-Set Eyes & Roaring Jaw
  // =========================================================================
  b.use(head);

  // Broad muscular cranium dome seamlessly flowing into a tapered angular dragon snout
  b.ball(0, 2.96, 1.64, 0.30, 0.24, 0.32, OBSIDIAN_MID, 12);
  b.sweep(
    [
      [0, 2.98, 1.48, 0.27, OBSIDIAN_DEEP],
      [0, 3.00, 1.72, 0.30, OBSIDIAN_MID],
      [0, 2.96, 1.98, 0.24, OBSIDIAN_MID],
      [0, 2.90, 2.24, 0.175, OBSIDIAN_LIGHT],
      [0, 2.86, 2.44, 0.125, OBSIDIAN_LIGHT],
      [0, 2.83, 2.54, 0.068, BRONZE_MID],
    ],
    OBSIDIAN_MID,
    10,
    0,
    { aspect: 0.78, polish: 0.58, initialNormal: [1, 0, 0] },
  );

  // Sculpted nasal bridge ridge & crowned forehead sapphire diadem
  b.sweep(
    [
      [0, 3.16, 1.56, 0.072, OBSIDIAN_LIGHT],
      [0, 3.14, 1.84, 0.068, BRONZE_MID],
      [0, 3.06, 2.12, 0.056, OBSIDIAN_LIGHT],
      [0, 2.97, 2.40, 0.044, GOLD_FORGED],
      [0, 2.92, 2.52, 0.022, GOLD_BRIGHT],
    ],
    BRONZE_MID,
    6,
    0,
    { aspect: 0.72, polish: 0.84 },
  );
  b.gem(0, 3.14, 1.86, 0.048, 0.072, 0.044, SAPPHIRE_CORE, 1.35, 5);

  for (const s of SIDES) {
    // Sculpted overhanging brow crest hugging the cranium and sweeping cleanly into horn root
    b.sweep(
      [
        [s * 0.08, 2.98, 2.34, 0.042, OBSIDIAN_LIGHT],
        [s * 0.16, 3.04, 2.08, 0.064, OBSIDIAN_CREST],
        [s * 0.23, 3.08, 1.82, 0.076, BRONZE_MID],
        [s * 0.20, 3.08, 1.56, 0.074, BRONZE_DARK],
      ],
      OBSIDIAN_LIGHT,
      7,
      0,
      { polish: 0.76 },
    );

    // Sculpted upper maxilla / cheek armor hugging the side of the snout
    b.sweep(
      [
        [s * 0.10, 2.85, 2.42, 0.062, OBSIDIAN_LIGHT],
        [s * 0.18, 2.86, 2.12, 0.088, OBSIDIAN_MID],
        [s * 0.26, 2.88, 1.78, 0.105, OBSIDIAN_DEEP],
        [s * 0.25, 2.90, 1.50, 0.082, BRONZE_DARK],
      ],
      OBSIDIAN_MID,
      7,
      0,
      { aspect: 0.72, polish: 0.62 },
    );

    // Flared nostril ridges + subtle gold rim
    b.ball(s * 0.095, 2.91, 2.40, 0.058, 0.046, 0.078, OBSIDIAN_LIGHT, 8);

    // Deep-set armored eye socket + fiercely blazing sapphire almond dragon eye
    b.ball(s * 0.205, 2.97, 1.98, 0.058, 0.048, 0.074, OBSIDIAN_ABYSS, 8);
    b.ball(s * 0.232, 2.975, 2.01, 0.042, 0.034, 0.062, SAPPHIRE_CORE, 8, 1.45);
    b.ball(s * 0.252, 2.978, 2.03, 0.022, 0.018, 0.036, SAPPHIRE_WHITE, 6, 1.75);

    // PRIMARY SWEEPING ANTIQUE-GOLD DRAGON HORNS (grand regal S-curve soaring to y=3.64!)
    b.sweep(
      [
        [s * 0.15, 3.07, 1.66, 0.094, BRONZE_DARK],
        [s * 0.27, 3.23, 1.38, 0.082, BRONZE_MID],
        [s * 0.45, 3.39, 1.06, 0.066, GOLD_FORGED],
        [s * 0.59, 3.51, 0.74, 0.044, GOLD_FORGED, 0.18],
        [s * 0.64, 3.66, 0.42, 0.012, GOLD_BRIGHT, 0.36],
      ],
      BRONZE_MID,
      9,
      0,
      { polish: 0.88 },
    );
    // Decorative gilded horn collar rings
    for (const [hx0, hy0, hz0, hr0] of [
      [s * 0.18, 3.11, 1.58, 0.106],
      [s * 0.32, 3.28, 1.28, 0.090],
    ] as const) {
      b.ball(hx0, hy0, hz0, hr0, hr0 * 0.85, hr0 * 0.62, GOLD_FORGED, 8, 0.14);
    }

    // SECONDARY CHEEK / JAW HORNS sweeping back cleanly from the rear skull
    b.sweep(
      [
        [s * 0.24, 2.86, 1.58, 0.062, OBSIDIAN_LIGHT],
        [s * 0.42, 2.90, 1.30, 0.046, BRONZE_MID],
        [s * 0.54, 3.02, 1.02, 0.012, GOLD_FORGED, 0.2],
      ],
      BRONZE_MID,
      7,
      0,
      { polish: 0.84 },
    );

    // Sleek predatory upper jaw fangs tucked neatly under the maxilla lip
    b.sweep(
      [
        [s * 0.092, 2.80, 2.36, 0.024, FANG_IVORY],
        [s * 0.088, 2.71, 2.34, 0.005, FANG_IVORY, 0.15],
      ],
      FANG_IVORY,
      5,
      0.1,
    );
    b.sweep(
      [
        [s * 0.132, 2.81, 2.18, 0.019, FANG_IVORY],
        [s * 0.128, 2.74, 2.16, 0.004, FANG_IVORY, 0.12],
      ],
      FANG_IVORY,
      5,
      0.1,
    );
    b.sweep(
      [
        [s * 0.155, 2.83, 2.00, 0.016, FANG_IVORY],
        [s * 0.152, 2.77, 1.98, 0.004, FANG_IVORY, 0.10],
      ],
      FANG_IVORY,
      5,
      0.08,
    );
  }

  // Glowing arcane throat fire deep inside the open roaring mouth
  b.ball(0, 2.82, 1.90, 0.12, 0.08, 0.17, SAPPHIRE_CORE, 8, 1.15);

  // HINGED ROARING LOWER JAW (`jaw`) — welded cleanly with zero floating parts!
  b.use(jaw);
  b.sweep(
    [
      [0, 2.77, 1.62, 0.18, OBSIDIAN_DEEP],
      [0, 2.72, 1.94, 0.145, OBSIDIAN_MID],
      [0, 2.69, 2.24, 0.11, OBSIDIAN_LIGHT],
      [0, 2.71, 2.44, 0.068, BRONZE_MID],
    ],
    OBSIDIAN_MID,
    8,
    0,
    { aspect: 0.64, polish: 0.56, initialNormal: [1, 0, 0] },
  );
  // Welded sculpted antique-gold dragon chin beard-spur sweeping smoothly back from the jaw tip
  b.sweep(
    [
      [0, 2.68, 2.38, 0.062, BRONZE_MID],
      [0, 2.61, 2.26, 0.048, GOLD_FORGED],
      [0, 2.53, 2.08, 0.012, GOLD_BRIGHT, 0.22],
    ],
    GOLD_FORGED,
    6,
    0.08,
    { polish: 0.86 },
  );
  for (const s of SIDES) {
    // Sleek lower jaw fangs
    b.sweep(
      [
        [s * 0.072, 2.74, 2.34, 0.019, FANG_IVORY],
        [s * 0.068, 2.81, 2.35, 0.004, FANG_IVORY, 0.14],
      ],
      FANG_IVORY,
      5,
      0.1,
    );
    b.sweep(
      [
        [s * 0.110, 2.75, 2.14, 0.016, FANG_IVORY],
        [s * 0.106, 2.81, 2.15, 0.004, FANG_IVORY, 0.12],
      ],
      FANG_IVORY,
      5,
      0.1,
    );
  }
  b.sweep(
    [
      [0, 2.75, 1.84, 0.060, SAPPHIRE_MID, 0.95],
      [0, 2.74, 2.14, 0.046, SAPPHIRE_CORE, 1.15],
      [0, 2.73, 2.32, 0.016, SAPPHIRE_WHITE, 1.3],
    ],
    SAPPHIRE_CORE,
    5,
    1.1,
  );

  // =========================================================================
  // 6. MONUMENTAL ARTICULATED DRAGON WINGS (~6.5m Wingspan, Swept Broadly for Hero & MOBA Readability!)
  // =========================================================================
  for (const s of SIDES) {
    const wBase = s < 0 ? wingBaseL : wingBaseR;
    const wMid = s < 0 ? wingMidL : wingMidR;
    const wTip = s < 0 ? wingTipL : wingTipR;

    const pShoulder: [number, number, number] = [s * 0.46, 2.06, 0.24];
    const pElbow: [number, number, number] = [s * 1.00, 2.36, 0.08];
    const pWrist: [number, number, number] = [s * 1.62, 2.74, -0.06];
    const pOuterKnuckle: [number, number, number] = [s * 2.76, 2.98, -0.34];
    const pWingTip: [number, number, number] = [s * 3.28, 2.78, -0.62];

    // 4 Radiating Wing Finger Spars fanned gracefully outward & backward for rich top-down + 3/4 silhouette
    const sparFlank: readonly (readonly [number, number, number])[] = [
      [s * 0.50, 2.02, 0.14],
      [s * 0.50, 1.62, -0.24],
      [s * 0.46, 1.24, -0.64],
    ];
    const spar4: readonly (readonly [number, number, number])[] = [
      pWrist,
      [s * 1.46, 1.98, -0.78],
      [s * 1.42, 1.24, -1.32],
    ];
    const spar3: readonly (readonly [number, number, number])[] = [
      pWrist,
      [s * 2.08, 2.16, -0.92],
      [s * 2.32, 1.46, -1.62],
    ];
    const spar2: readonly (readonly [number, number, number])[] = [
      pWrist,
      [s * 2.66, 2.52, -0.84],
      [s * 3.08, 2.02, -1.46],
    ];
    const spar1: readonly (readonly [number, number, number])[] = [
      pWrist,
      pOuterKnuckle,
      pWingTip,
    ];

    b.use(wBase);
    b.ball(pShoulder[0], pShoulder[1], pShoulder[2], 0.21, 0.20, 0.20, OBSIDIAN_MID, 8);
    b.sweep(
      [
        [pShoulder[0], pShoulder[1], pShoulder[2], 0.185, OBSIDIAN_MID],
        [pElbow[0], pElbow[1], pElbow[2], 0.145, OBSIDIAN_LIGHT],
        [pWrist[0], pWrist[1], pWrist[2], 0.138, BRONZE_MID],
      ],
      OBSIDIAN_MID,
      9,
      0,
      { polish: 0.60, secondaryBone: wMid, secondaryWeight: 0.35 },
    );
    // Streamlined gilded leading-edge ridge along humerus (hugs the wing arm tightly!)
    b.sweep(
      [
        [pShoulder[0] + s * 0.12, pShoulder[1] + 0.10, pShoulder[2] + 0.10, 0.048, BRONZE_MID],
        [pElbow[0], pElbow[1] + 0.11, pElbow[2] + 0.08, 0.056, GOLD_FORGED],
        [pWrist[0] - s * 0.08, pWrist[1] + 0.06, pWrist[2] + 0.06, 0.046, GOLD_FORGED],
      ],
      GOLD_FORGED,
      6,
      0.06,
      { polish: 0.86, secondaryBone: wMid, secondaryWeight: 0.35 },
    );

    b.use(wMid);
    // Ornate gilded wing wrist cuff + forward-curved wing thumb-claw + sapphire socket gem
    b.ball(pWrist[0], pWrist[1], pWrist[2], 0.15, 0.15, 0.15, GOLD_FORGED, 9, 0.12);
    b.sweep(
      [
        [pWrist[0], pWrist[1] + 0.04, pWrist[2] + 0.04, 0.068, GOLD_FORGED],
        [pWrist[0] + s * 0.06, pWrist[1] + 0.26, pWrist[2] + 0.26, 0.046, BRONZE_MID],
        [pWrist[0] + s * 0.02, pWrist[1] + 0.36, pWrist[2] + 0.44, 0.010, GOLD_BRIGHT, 0.25],
      ],
      GOLD_FORGED,
      7,
      0,
      { polish: 0.88 },
    );
    b.gem(pWrist[0], pWrist[1] + 0.02, pWrist[2] + 0.135, 0.054, 0.080, 0.044, SAPPHIRE_CORE, 1.2, 5);

    // Leading metacarpal bone
    b.sweep(
      [
        [pWrist[0], pWrist[1], pWrist[2], 0.118, OBSIDIAN_LIGHT],
        [lerp(pWrist[0], pOuterKnuckle[0], 0.52), lerp(pWrist[1], pOuterKnuckle[1], 0.52) + 0.06, lerp(pWrist[2], pOuterKnuckle[2], 0.52), 0.096, OBSIDIAN_MID],
        [pOuterKnuckle[0], pOuterKnuckle[1], pOuterKnuckle[2], 0.084, GOLD_FORGED],
      ],
      OBSIDIAN_LIGHT,
      8,
      0,
      { polish: 0.66, secondaryBone: wTip, secondaryWeight: 0.4 },
    );

    // Radiating Wing Finger Bones 4, 3, 2
    b.sweep(
      [
        [spar4[0]![0], spar4[0]![1], spar4[0]![2], 0.066, OBSIDIAN_LIGHT],
        [spar4[1]![0], spar4[1]![1], spar4[1]![2], 0.044, OBSIDIAN_MID],
        [spar4[2]![0], spar4[2]![1], spar4[2]![2], 0.014, BRONZE_MID],
      ],
      OBSIDIAN_MID,
      6,
      0,
      { polish: 0.62 },
    );
    b.sweep(
      [
        [spar3[0]![0], spar3[0]![1], spar3[0]![2], 0.072, OBSIDIAN_LIGHT],
        [spar3[1]![0], spar3[1]![1], spar3[1]![2], 0.048, OBSIDIAN_MID],
        [spar3[2]![0], spar3[2]![1], spar3[2]![2], 0.015, GOLD_FORGED],
      ],
      OBSIDIAN_MID,
      6,
      0,
      { polish: 0.64, secondaryBone: wTip, secondaryWeight: 0.28 },
    );
    b.sweep(
      [
        [spar2[0]![0], spar2[0]![1], spar2[0]![2], 0.072, OBSIDIAN_LIGHT],
        [spar2[1]![0], spar2[1]![1], spar2[1]![2], 0.048, OBSIDIAN_MID],
        [spar2[2]![0], spar2[2]![1], spar2[2]![2], 0.015, GOLD_FORGED],
      ],
      OBSIDIAN_MID,
      6,
      0,
      { polish: 0.66, secondaryBone: wTip, secondaryWeight: 0.55 },
    );

    b.use(wTip);
    b.ball(pOuterKnuckle[0], pOuterKnuckle[1], pOuterKnuckle[2], 0.092, 0.092, 0.092, GOLD_FORGED, 8);
    b.sweep(
      [
        [pOuterKnuckle[0], pOuterKnuckle[1], pOuterKnuckle[2], 0.080, OBSIDIAN_LIGHT],
        [lerp(pOuterKnuckle[0], pWingTip[0], 0.55), lerp(pOuterKnuckle[1], pWingTip[1], 0.55) + 0.02, lerp(pOuterKnuckle[2], pWingTip[2], 0.55), 0.048, BRONZE_MID],
        [pWingTip[0], pWingTip[1], pWingTip[2], 0.012, GOLD_BRIGHT, 0.3],
      ],
      OBSIDIAN_LIGHT,
      7,
      0,
      { polish: 0.80 },
    );

    // High-density velvety dark storm-obsidian wing membranes with crisp glowing sapphire veins
    const camberVec: [number, number, number] = [0, 0.72, 0.70];
    b.use(wBase);
    addWingMembraneBay(b, sparFlank, spar4, wMid, [0.05, 0.15], [0.45, 0.78], camberVec, 0.16, 0.20, true);

    b.use(wMid);
    addWingMembraneBay(b, spar4, spar3, wTip, [0.05, 0.15], [0.15, 0.35], camberVec, 0.18, 0.25, true);
    addWingMembraneBay(b, spar3, spar2, wTip, [0.15, 0.35], [0.35, 0.68], camberVec, 0.17, 0.25, true);
    addWingMembraneBay(b, spar2, spar1, wTip, [0.35, 0.68], [0.65, 0.96], camberVec, 0.14, 0.22, true);
  }

  // =========================================================================
  // 7. Pelvis, Muscular Articulated Forelimbs & Digitigrade Hindlimbs (Zero Joint Seams!)
  // =========================================================================
  b.use(pelvis);
  b.sweep(
    [
      [0, 1.32, -0.30, 0.46, OBSIDIAN_MID],
      [0, 1.24, -0.68, 0.50, OBSIDIAN_MID],
      [0, 1.12, -1.14, 0.38, OBSIDIAN_DEEP],
    ],
    OBSIDIAN_MID,
    12,
    0,
    { aspect: 0.88, polish: 0.36, initialNormal: [1, 0, 0] },
  );
  addCurvedScute(b, 0.96, -0.52, 0.28, 0.062, 0.16, 0.08, BRONZE_DARK, BRONZE_MID);
  addDorsalSpine(b, 0, 1.56, -0.74, 0.38, 0.28, 0.046, -0.58, 0.96); // Spine #7

  // MUSCULAR ATHLETIC FORELIMBS (natural bent elbow, bulging bicep/forearm, zero seam rings!)
  for (const s of SIDES) {
    const leg = s < 0 ? foreLegL : foreLegR;
    const paw = s < 0 ? forePawL : forePawR;

    b.use(leg);
    // Muscular upper arm angling back-outward to a powerful dragon elbow at (s*0.74, 0.88, 0.44)
    b.sweep(
      [
        [s * 0.58, 1.48, 0.56, 0.26, OBSIDIAN_MID],
        [s * 0.72, 1.18, 0.48, 0.22, OBSIDIAN_LIGHT],
        [s * 0.75, 0.86, 0.46, 0.19, OBSIDIAN_MID],
        [s * 0.74, 0.68, 0.74, 0.175, OBSIDIAN_LIGHT],
      ],
      OBSIDIAN_MID,
      10,
      0,
      { polish: 0.44, secondaryBone: paw, secondaryWeight: 0.35 },
    );
    // Sculpted bronze elbow joint cap & swept-back elbow talon spur
    b.ball(s * 0.75, 0.86, 0.46, 0.19, 0.18, 0.18, OBSIDIAN_LIGHT, 8);
    b.sweep(
      [
        [s * 0.76, 0.88, 0.38, 0.078, BRONZE_MID],
        [s * 0.82, 0.92, 0.16, 0.048, GOLD_FORGED],
        [s * 0.85, 0.98, 0.00, 0.010, GOLD_BRIGHT],
      ],
      BRONZE_MID,
      6,
      0,
      { polish: 0.86 },
    );

    b.use(paw);
    // Seamless overlapping forearm joint + sculpted bronze forearm armor ridge down to planted paw
    b.ball(s * 0.74, 0.70, 0.72, 0.168, 0.165, 0.165, OBSIDIAN_MID, 9);
    b.sweep(
      [
        [s * 0.74, 0.74, 0.68, 0.174, OBSIDIAN_LIGHT],
        [s * 0.73, 0.44, 0.88, 0.156, OBSIDIAN_MID],
        [s * 0.72, 0.20, 0.98, 0.148, OBSIDIAN_MID],
        [s * 0.72, 0.10, 1.06, 0.185, OBSIDIAN_DEEP],
      ],
      OBSIDIAN_MID,
      10,
      0,
      { polish: 0.50 },
    );
    // Sculpted gilded forearm ridge & wrist bracer cuff
    b.sweep(
      [
        [s * 0.80, 0.64, 0.66, 0.048, BRONZE_MID],
        [s * 0.80, 0.36, 0.84, 0.042, GOLD_FORGED],
        [s * 0.76, 0.22, 0.95, 0.032, GOLD_FORGED],
      ],
      GOLD_FORGED,
      5,
      0,
      { polish: 0.86 },
    );
    b.loft(
      s * 0.72,
      0.97,
      [
        [0.20, 0.165, 0.165, 0, 0, BRONZE_MID],
        [0.32, 0.176, 0.176, -0.02, 0, GOLD_FORGED],
      ],
      GOLD_FORGED,
      10,
      0.08,
    );
    b.ball(s * 0.72, 0.12, 1.08, 0.21, 0.11, 0.23, OBSIDIAN_MID, 9);
    addTalon(b, s * 0.72, 0.05, 1.20, s * 0.05, 1.0, 0.36, 0.056);
    addTalon(b, s * 0.85, 0.05, 1.14, s * 0.58, 0.82, 0.32, 0.050);
    addTalon(b, s * 0.57, 0.05, 1.14, -s * 0.42, 0.90, 0.30, 0.048);
    addTalon(b, s * 0.72, 0.08, 0.92, 0, -1.0, 0.22, 0.040);
  }

  // POWERFUL DIGITIGRADE HINDLIMBS (smooth hip-knee-hock musculature, zero angular kinks!)
  for (const s of SIDES) {
    const leg = s < 0 ? hindLegL : hindLegR;
    const paw = s < 0 ? hindPawL : hindPawR;

    b.use(leg);
    // Lush sculpted dragon thigh haunch
    b.ball(s * 0.56, 1.22, -0.60, 0.30, 0.32, 0.34, OBSIDIAN_MID, 10);
    b.sweep(
      [
        [s * 0.56, 1.24, -0.60, 0.30, OBSIDIAN_MID],
        [s * 0.70, 0.88, -0.44, 0.24, OBSIDIAN_LIGHT],
        [s * 0.72, 0.56, -0.82, 0.175, OBSIDIAN_MID],
      ],
      OBSIDIAN_MID,
      10,
      0,
      { polish: 0.42, secondaryBone: paw, secondaryWeight: 0.30 },
    );
    // Contoured bronze thigh armor ridge hugging the haunch
    b.sweep(
      [
        [s * 0.62, 1.34, -0.66, 0.068, BRONZE_MID],
        [s * 0.79, 1.06, -0.46, 0.082, GOLD_FORGED],
        [s * 0.78, 0.78, -0.58, 0.052, BRONZE_DARK],
      ],
      BRONZE_MID,
      6,
      0,
      { polish: 0.82 },
    );
    b.ball(s * 0.70, 0.88, -0.44, 0.22, 0.21, 0.21, OBSIDIAN_LIGHT, 8);

    b.use(paw);
    b.ball(s * 0.72, 0.56, -0.82, 0.175, 0.175, 0.175, OBSIDIAN_LIGHT, 8);
    b.sweep(
      [
        [s * 0.72, 0.58, -0.82, 0.165, OBSIDIAN_LIGHT],
        [s * 0.70, 0.20, -0.66, 0.150, OBSIDIAN_MID],
        [s * 0.70, 0.10, -0.56, 0.178, OBSIDIAN_DEEP],
      ],
      OBSIDIAN_MID,
      10,
      0,
      { polish: 0.50 },
    );
    b.sweep(
      [
        [s * 0.72, 0.56, -0.88, 0.062, BRONZE_MID],
        [s * 0.74, 0.60, -1.10, 0.012, GOLD_FORGED],
      ],
      BRONZE_MID,
      6,
      0,
      { polish: 0.86 },
    );
    b.ball(s * 0.70, 0.11, -0.54, 0.20, 0.105, 0.22, OBSIDIAN_MID, 9);
    addTalon(b, s * 0.70, 0.05, -0.39, s * 0.06, 1.0, 0.34, 0.054);
    addTalon(b, s * 0.83, 0.05, -0.45, s * 0.56, 0.82, 0.30, 0.048);
    addTalon(b, s * 0.56, 0.05, -0.45, -s * 0.44, 0.88, 0.28, 0.046);
  }

  // =========================================================================
  // 8. Seamless 3-Segment S-Curved Dragon Tail + Spines #8..#11 + Crescent Sapphire Tail Halberd
  // =========================================================================
  b.use(tail1);
  b.ball(0, 1.12, -1.04, 0.38, 0.35, 0.36, OBSIDIAN_MID, 10);
  b.sweep(
    [
      [0, 1.12, -1.00, 0.38, OBSIDIAN_MID],
      [0.06, 0.98, -1.46, 0.30, OBSIDIAN_MID],
      [0.12, 0.84, -1.94, 0.23, OBSIDIAN_LIGHT],
    ],
    OBSIDIAN_MID,
    10,
    0,
    { aspect: 0.88, polish: 0.42 },
  );
  addCurvedScute(b, 0.79, -1.42, 0.21, 0.044, 0.12, 0.05, BRONZE_DARK, BRONZE_MID);
  addCurvedScute(b, 0.67, -1.78, 0.17, 0.038, 0.10, 0.04, BRONZE_DARK, BRONZE_MID);
  addDorsalSpine(b, 0.05, 1.30, -1.32, 0.32, 0.24, 0.040, -0.65, 0.92); // Spine #8
  addDorsalSpine(b, 0.11, 1.08, -1.78, 0.26, 0.20, 0.035, -0.68, 0.90); // Spine #9

  b.use(tail2);
  // Seamless obsidian joint blend + crisp gilded armor band ring bridging tail1 -> tail2
  b.ball(0.12, 0.84, -1.90, 0.232, 0.215, 0.22, OBSIDIAN_MID, 10);
  b.sweep(
    [
      [0.12, 0.85, -1.87, 0.244, GOLD_FORGED],
      [0.11, 0.84, -1.95, 0.240, BRONZE_MID],
    ],
    GOLD_FORGED,
    10,
    0.06,
    { aspect: 0.90, polish: 0.86 },
  );
  b.sweep(
    [
      [0.12, 0.84, -1.86, 0.24, OBSIDIAN_MID],
      [0.01, 0.76, -2.24, 0.185, OBSIDIAN_LIGHT],
      [-0.14, 0.74, -2.58, 0.145, OBSIDIAN_MID],
    ],
    OBSIDIAN_MID,
    10,
    0,
    { aspect: 0.88, polish: 0.46 },
  );
  addDorsalSpine(b, 0.00, 0.94, -2.22, 0.22, 0.17, 0.030, -0.72, 0.88); // Spine #10

  b.use(tail3);
  // Sculpted gilded armor cuff bridging tail2 -> tail3 cleanly
  b.ball(-0.14, 0.74, -2.54, 0.16, 0.15, 0.15, GOLD_FORGED, 8, 0.10);
  b.sweep(
    [
      [-0.14, 0.74, -2.50, 0.15, OBSIDIAN_MID],
      [-0.25, 0.82, -2.84, 0.105, BRONZE_MID],
      [-0.36, 0.99, -3.12, 0.062, GOLD_FORGED],
    ],
    OBSIDIAN_MID,
    8,
    0,
    { polish: 0.68 },
  );
  addDorsalSpine(b, -0.22, 0.92, -2.72, 0.18, 0.14, 0.024, -0.82, 0.86); // Spine #11

  // CRESCENT TWIN-BLADED ARCANE SAPPHIRE TAIL HALBERD
  const halberdMat = makeTransformMatrix([-0.36, 0.99, -3.12], [0.40, -0.30, 0]);
  for (const s of SIDES) {
    b.plate(
      [
        [s * 0.03, 0.22],
        [s * 0.44, 0.02],
        [s * 0.56, -0.28],
        [s * 0.28, -0.52],
        [s * 0.04, -0.20],
      ],
      0,
      0.038,
      OBSIDIAN_LIGHT,
      GOLD_FORGED,
      OBSIDIAN_CREST,
      0,
      { axis: "y", matrix: halberdMat, polish: 0.88 },
    );
  }
  b.gem(-0.43, 1.09, -3.32, 0.10, 0.11, 0.28, SAPPHIRE_CORE, 1.3, 5);
  b.gem(-0.48, 1.15, -3.46, 0.052, 0.06, 0.14, SAPPHIRE_WHITE, 1.55, 5);

  return b.compile();
}

// ---------------------------------------------------------------------------
// Arcane Elder Wyrm Animation Controller
// ---------------------------------------------------------------------------

export type ElderWyrmPoseMode = "idle" | "roar" | "attack" | "combat";

export interface ElderWyrmAnimInput {
  readonly timeSec: number;
  readonly mode?: ElderWyrmPoseMode;
  /** Optional roaring / attack intensity in [0, 1]. */
  readonly intensity?: number;
  /** Optional forward speed for tail & wingtip secondary inertia. */
  readonly forwardSpeed?: number;
  /** Optional turn rate for sinuous tail follow-through. */
  readonly turnRate?: number;
}

export interface ElderWyrmHandle {
  readonly rig: SculptedRigHandle;
  readonly root: THREE.Group;
  readonly stats: SculptedRigHandle["stats"];
  update(input: ElderWyrmAnimInput, dt: number): void;
  dispose(): void;
}

let cachedWyrmTemplate: CompiledSculptTemplate | null = null;

export interface BuildArcaneElderWyrmOptions {
  readonly name?: string;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly materialMode?: "pbr" | "rim";
  readonly scale?: number;
}

/**
 * Instantiates a live, articulated Arcane Elder Wyrm boss with breathing, roaring jaw,
 * rotating arcane halo, multi-joint feathered wing beats, and spring-damped tail dynamics.
 */
export function buildArcaneElderWyrm(
  options: BuildArcaneElderWyrmOptions = {},
): ElderWyrmHandle {
  if (!cachedWyrmTemplate) {
    cachedWyrmTemplate = createArcaneElderWyrmTemplate();
  }

  const rig = instantiateSculptedRig(
    cachedWyrmTemplate,
    {
      name: options.name ?? "ArcaneElderWyrm",
      castShadow: options.castShadow ?? true,
      receiveShadow: options.receiveShadow ?? true,
      materialMode: options.materialMode ?? "rim",
      boundsRadiusScale: 2.2,
      materialOptions: {
        specular: 0xd8e0f0,
        shininess: 42,
        minRoughness: 0.20,
        maxRoughness: 0.80,
        minMetalness: 0.06,
        maxMetalness: 0.78,
        rimColor: 0x4ca8e8,
        rimStrength: 0.56,
        rimAlbedoEcho: 0.36,
        glimmerStrength: 0.96,
        ambientLift: 0.088,
        highlightThreshold: 0.74,
        highlightRolloff: 2.8,
      },
    },
    false,
  );

  if (options.scale !== undefined && options.scale !== 1) {
    rig.root.scale.setScalar(options.scale);
  }

  const b = rig.bones;
  const tailChain: THREE.Object3D[] = [b.tail1, b.tail2, b.tail3].filter(
    (bone): bone is THREE.Bone => bone !== undefined,
  );
  const tailDynamics: SecondaryBoneDynamicsController = createSecondaryBoneDynamics({
    bones: tailChain,
    stiffness: 26,
    damping: 7.0,
    inertiaGain: 0.75,
    flutterAmp: 0.11,
    flutterFreq: 1.85,
    wavePhaseLag: 0.80,
    maxDeflection: 0.45,
  });

  const restRootY = (b.root?.userData.rest as THREE.Vector3 | undefined)?.y ?? 1.38;

  function update(input: ElderWyrmAnimInput, dt: number): void {
    const t = Number.isFinite(input.timeSec) ? input.timeSec : 0;
    const mode = input.mode ?? "idle";
    const intensity = Math.max(0, Math.min(1, input.intensity ?? (mode === "roar" ? 1 : 0.4)));

    const breath = sin(t * 2.05);
    const wingCycle = sin(t * (mode === "roar" ? 3.2 : 1.75));
    const wingLag1 = sin(t * (mode === "roar" ? 3.2 : 1.75) - 0.55);
    const wingLag2 = sin(t * (mode === "roar" ? 3.2 : 1.75) - 1.10);

    const roarFactor = mode === "roar" ? 0.65 + 0.35 * intensity : mode === "attack" ? 0.45 * intensity : 0.12;

    if (b.root) {
      b.root.position.y = restRootY + breath * 0.042 + roarFactor * 0.04;
    }
    if (b.chest) {
      b.chest.rotation.set(
        -0.05 * roarFactor + breath * 0.04,
        sin(t * 0.9) * 0.045,
        sin(t * 0.7) * 0.02,
      );
    }
    if (b.neck1) {
      b.neck1.rotation.set(-0.07 * roarFactor + breath * 0.045, sin(t * 1.1) * 0.06, 0);
    }
    if (b.neck2) {
      b.neck2.rotation.set(0.05 - 0.09 * roarFactor + breath * 0.035, sin(t * 1.1 - 0.4) * 0.05, 0);
    }
    if (b.head) {
      b.head.rotation.set(
        0.10 - 0.22 * roarFactor + breath * 0.025,
        sin(t * 1.3) * 0.07,
        sin(t * 0.85) * 0.025,
      );
    }
    if (b.jaw) {
      b.jaw.rotation.x = 0.08 + 0.04 * (0.5 + 0.5 * breath) + 0.30 * roarFactor;
    }

    // Floating gilded arcane rune halo tilts back (-0.28 rad) and spins cleanly in-plane ("XYZ")
    if (b.halo) {
      b.halo.rotation.order = "XYZ";
      b.halo.rotation.set(-0.28, 0, t * 0.52);
    }

    // Articulated 3-segment feathered dragon wing beats (slightly swept open & arched for rich MOBA + 3/4 silhouette)
    for (const s of SIDES) {
      const wBase = s < 0 ? b.wingBaseL : b.wingBaseR;
      const wMid = s < 0 ? b.wingMidL : b.wingMidR;
      const wTip = s < 0 ? b.wingTipL : b.wingTipR;
      const spreadLift = 0.08 * roarFactor + 0.13 * wingCycle;
      if (wBase) {
        wBase.rotation.set(
          0.18 + 0.06 * wingCycle,
          s * (-0.14 - 0.08 * roarFactor + 0.07 * wingCycle),
          s * spreadLift,
        );
      }
      if (wMid) {
        wMid.rotation.set(0.08, s * (-0.06 + 0.07 * wingLag1), s * (0.11 * wingLag1 - 0.05));
      }
      if (wTip) {
        wTip.rotation.set(0.06, s * (0.05 * wingLag2), s * (0.13 * wingLag2));
      }
    }

    // Subtle weight shift in planted limbs
    for (const s of SIDES) {
      const fl = s < 0 ? b.foreLegL : b.foreLegR;
      const fp = s < 0 ? b.forePawL : b.forePawR;
      if (fl) fl.rotation.x = -breath * 0.03;
      if (fp) fp.rotation.x = breath * 0.03;
    }

    if (dt > 0) {
      tailDynamics.update(
        {
          forwardSpeed: input.forwardSpeed ?? 0,
          lateralRate: input.turnRate ?? sin(t * 0.75) * 0.55,
          verticalSpeed: breath * 0.22,
          timeSec: t,
        },
        dt,
      );
    }
  }

  return {
    rig,
    root: rig.root,
    stats: rig.stats,
    update,
    dispose(): void {
      rig.dispose();
    },
  };
}
