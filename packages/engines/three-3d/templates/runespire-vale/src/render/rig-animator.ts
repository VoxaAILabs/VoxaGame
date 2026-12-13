/**
 * Runespire Vale (圣符峡谷) — Analytical 2-Bone Leg/Arm IK & Character Animation State Machine
 *
 * Implements the exact analytical 2-Bone IK formulas from the spec:
 * - Leg Stride 2-Bone IK (L1=0.53, L2=0.499, S=0.161, D=0.341, L=0.46)
 * - 2-Bone Arm IK (upper a=0.433, forearm b=0.406, maxReach=0.838) for bow draw,
 *   greataxe/hammer/lance swings, handcannon aim, and arcane spellcasting
 * - Cloth cape/drape trailing, floating sigil orbit, hover levitation, Elder Wyrm wing flap
 * - Full state machine: idle / run / attack / cast / recall / stun / dead
 */

import * as THREE from "three";
import type { HeroEntity, ProceduralWeaponArchetype, UnitEntity } from "../types.ts";
import type { InstantiatedRig } from "./procedural-rig.ts";

export interface RigAnimContext {
  strideCycle: number;
  strideWeight: number;
  hoverHeightOffset: number;
  weapon: ProceduralWeaponArchetype | "minion_sword" | "minion_bow" | "wyrm" | "beast";
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

const DOWN_AXIS = new THREE.Vector3(0, -1, 0);
const tmpTarget = new THREE.Vector3();
const tmpDir = new THREE.Vector3();
const tmpPole = new THREE.Vector3();
const tmpElbow = new THREE.Vector3();
const tmpLower = new THREE.Vector3();
const tmpQUpper = new THREE.Quaternion();
const tmpQLowerWorld = new THREE.Quaternion();
const tmpQLowerLocal = new THREE.Quaternion();
const tmpQHandTarget = new THREE.Quaternion();
const tmpQHandLocal = new THREE.Quaternion();
const tmpEuler = new THREE.Euler();

/**
 * Exact 2-Bone Arm IK solver (upper a=0.433, forearm b=0.406, max reach 0.838).
 */
function solveArmIK(
  armBone: THREE.Bone | undefined,
  elbowBone: THREE.Bone | undefined,
  handBone: THREE.Bone | undefined,
  localTargetFromShoulder: THREE.Vector3,
  poleHint: THREE.Vector3,
  handPitch: number,
  handYaw: number,
  blendWeight: number,
): void {
  if (!armBone || !elbowBone || !handBone || blendWeight <= 0.001) return;

  const a = 0.433;
  const b = 0.406;
  const maxReach = 0.838;

  tmpTarget.copy(localTargetFromShoulder);
  const len = tmpTarget.length();
  if (len < 1e-4) return;
  if (len > maxReach) {
    tmpTarget.multiplyScalar(maxReach / len);
  }
  const d = tmpTarget.length();
  tmpDir.copy(tmpTarget).divideScalar(d);

  // Orthogonalized pole vector
  tmpPole.copy(poleHint).addScaledVector(tmpDir, -tmpDir.dot(poleHint));
  if (tmpPole.lengthSq() < 1e-6) tmpPole.set(0, 0, -1);
  tmpPole.normalize();

  const f = (a * a - b * b + d * d) / (2 * d);
  const h = Math.sqrt(Math.max(0, a * a - f * f));
  tmpElbow.copy(tmpDir).multiplyScalar(f).addScaledVector(tmpPole, h);

  const upperDir = tmpElbow.clone().normalize();
  tmpQUpper.setFromUnitVectors(DOWN_AXIS, upperDir);

  tmpLower.copy(tmpTarget).sub(tmpElbow).normalize();
  tmpQLowerWorld.setFromUnitVectors(DOWN_AXIS, tmpLower);

  tmpQLowerLocal.copy(tmpQUpper).invert().multiply(tmpQLowerWorld);
  tmpEuler.set(handPitch, handYaw, 0);
  tmpQHandTarget.setFromEuler(tmpEuler);
  tmpQHandLocal.copy(tmpQLowerWorld).invert().multiply(tmpQHandTarget);

  const s = clamp(blendWeight, 0, 1);
  armBone.quaternion.slerp(tmpQUpper, s);
  elbowBone.quaternion.slerp(tmpQLowerLocal, s);
  handBone.quaternion.slerp(tmpQHandLocal, s);
}

/**
 * Exact analytical 2-Bone Leg Stride IK solver from mechanics spec §4.3.
 */
function solveLegStrideIK(
  rig: InstantiatedRig,
  side: -1 | 1,
  cycle: number,
  strideWeight: number,
  hipY: number,
  actionAmp: number,
  hipShiftZ: number,
): void {
  const suffix = side < 0 ? "-1" : "1";
  const thigh = rig.bones[`thigh${suffix}`];
  const shin = rig.bones[`shin${suffix}`];
  const ankle = rig.bones[`ankle${suffix}`];
  if (!thigh || !shin || !ankle) return;

  const L1 = 0.53;
  const L2 = 0.499;
  const S = 0.161;
  const D = 0.341;
  const L = 0.46;

  const phi = (cycle + (side > 0 ? 0.5 : 0)) % 1;
  const kt = clamp((phi - D) / (1 - D), 0, 1);
  const de = Math.sin(kt * Math.PI);
  const ye = phi < D ? 1 - (2 * phi) / D : -Math.cos(kt * Math.PI);

  const dy = Math.max(0.24, hipY - S - strideWeight * de * (0.182 + 0.205 * (1 - kt)));
  const dz = L * strideWeight * ye + side * (0.104 + 0.066 * actionAmp) * (1 - strideWeight) - hipShiftZ;

  const cosKnee = clamp((dy * dy + dz * dz - L1 * L1 - L2 * L2) / (2 * L1 * L2), -1, 1);
  const kneeAngle = Math.acos(cosKnee);
  const hipPitch =
    -Math.atan2(dz, dy) - Math.atan2(L2 * Math.sin(kneeAngle), L1 + L2 * Math.cos(kneeAngle));
  const anklePitch = -(hipPitch + kneeAngle) + 0.689 * de * (1 - kt) * strideWeight;

  thigh.rotation.set(hipPitch, 0, side * 0.04 * (1 - strideWeight));
  shin.rotation.set(kneeAngle, 0, 0);
  ankle.rotation.set(anklePitch, 0, 0);
}

/**
 * Updates a humanoid rig (15 heroes or Western minions) for the current frame.
 */
export function updateHumanoidRigAnimation(
  rig: InstantiatedRig,
  ctx: RigAnimContext,
  unit: UnitEntity,
  dt: number,
  elapsedSec: number,
): void {
  const safeDt = clamp(dt, 0, 0.1);
  const hero = unit.kind === "hero" ? (unit as HeroEntity) : null;
  const isRecalling = Boolean(hero && hero.recallRemainingSec > 0.02);

  // Material feedback: hit flash & stealth opacity
  rig.material.heroUniforms.uHitFlash.value = clamp(unit.hitFlash, 0, 1);
  const targetOpacity = unit.invisible ? 0.38 : 1.0;
  if (rig.material.opacity !== targetOpacity) {
    rig.material.transparent = targetOpacity < 0.99;
    rig.material.opacity = targetOpacity;
  }

  const hip = rig.bones.hip;
  const chest = rig.bones.chest;
  const head = rig.bones.head;
  const hem = rig.bones.hem;
  const locks = rig.bones.locks;
  const sigil = rig.bones.sigil;
  const armL = rig.bones["arm-1"];
  const elbowL = rig.bones["elbow-1"];
  const handL = rig.bones["hand-1"];
  const armR = rig.bones["arm1"];
  const elbowR = rig.bones["elbow1"];
  const handR = rig.bones["hand1"];
  const guardL = rig.bones["guard-1"];
  const guardR = rig.bones["guard1"];
  const weaponBone = rig.bones.weapon;

  if (!hip || !chest) return;
  const restHip = rig.boneRestPos.hip!;

  // -------------------------------------------------------------------------
  // State 1: Death collapse
  // -------------------------------------------------------------------------
  if (unit.dead || unit.deathProgress > 0.01) {
    const p = clamp(unit.deathProgress > 0 ? unit.deathProgress : 1, 0, 1);
    const ease = 1 - (1 - p) * (1 - p);
    hip.position.set(restHip.x, restHip.y * (1 - 0.78 * ease), restHip.z - 0.3 * ease);
    hip.rotation.set(-Math.PI * 0.48 * ease, 0, 0.18 * ease);
    chest.rotation.set(0.25 * ease, 0, 0);
    if (armL) armL.rotation.set(0.3 * ease, 0, -0.75 * ease);
    if (armR) armR.rotation.set(0.3 * ease, 0, 0.75 * ease);
    if (head) head.rotation.set(0.4 * ease, 0, 0.2 * ease);
    return;
  }

  // -------------------------------------------------------------------------
  // State 2: Stride cycle integration & hover offset
  // -------------------------------------------------------------------------
  const speedRatio = clamp(unit.currentSpeed / Math.max(1.5, unit.moveSpeed || 5.5), 0, 1.4);
  const targetWeight = unit.stunned || isRecalling ? 0 : clamp(speedRatio * 1.15, 0, 1);
  ctx.strideWeight += (targetWeight - ctx.strideWeight) * Math.min(1, safeDt * 12);
  ctx.strideCycle = (ctx.strideCycle + safeDt * (1.25 + speedRatio * 1.15) * (0.25 + 0.75 * ctx.strideWeight)) % 1;

  const isAttacking = unit.attackAnimProgress >= 0 && unit.attackAnimProgress <= 1;
  const isCasting = unit.castAnimProgress >= 0 && unit.castAnimProgress <= 1;
  const actionAmp = isAttacking ? Math.sin(unit.attackAnimProgress * Math.PI) : isCasting ? Math.sin(unit.castAnimProgress * Math.PI) : 0;

  const breath = Math.sin(elapsedSec * 2.6 + unit.id * 0.7) * 0.025;
  const runBob = Math.abs(Math.sin(ctx.strideCycle * Math.PI * 2)) * 0.075 * ctx.strideWeight;
  const hoverBob =
    ctx.hoverHeightOffset > 0
      ? ctx.hoverHeightOffset + Math.sin(elapsedSec * 3.1 + unit.id) * 0.07
      : 0;
  const recallLift = isRecalling ? 0.34 + Math.sin(elapsedSec * 6.5) * 0.08 : 0;

  const hipY = restHip.y - 0.04 * ctx.strideWeight + runBob + breath + hoverBob + recallLift;
  const hipShiftZ = 0.08 * ctx.strideWeight + 0.1 * actionAmp;
  hip.position.set(restHip.x, hipY, restHip.z + hipShiftZ);

  // Stunned wobble or recalling spin
  if (unit.stunned) {
    hip.rotation.set(0.18, Math.sin(elapsedSec * 9) * 0.14, Math.cos(elapsedSec * 7) * 0.12);
    chest.rotation.set(0.28, Math.sin(elapsedSec * 8) * 0.18, 0);
    if (head) head.rotation.set(0.32, Math.sin(elapsedSec * 11) * 0.25, 0.18);
  } else if (isRecalling) {
    hip.rotation.set(-0.08, elapsedSec * 3.6, 0);
    chest.rotation.set(-0.15, 0, 0);
    if (head) head.rotation.set(-0.2, 0, 0);
  } else {
    const twistRun = Math.sin(ctx.strideCycle * Math.PI * 2) * 0.13 * ctx.strideWeight;
    const attackTwist = isAttacking ? Math.sin((unit.attackAnimProgress - 0.25) * Math.PI * 1.4) * 0.58 : 0;
    const castPitch = isCasting ? -0.22 * Math.sin(unit.castAnimProgress * Math.PI) : 0;
    hip.rotation.set(0.08 * ctx.strideWeight, -twistRun * 0.45, Math.sin(ctx.strideCycle * Math.PI * 2) * 0.03 * ctx.strideWeight);
    chest.rotation.set(0.1 * ctx.strideWeight + castPitch + 0.14 * actionAmp, twistRun + attackTwist, 0);
    if (head) {
      head.rotation.set(-0.06 * ctx.strideWeight - castPitch * 0.4, -attackTwist * 0.55, 0);
    }
  }

  // -------------------------------------------------------------------------
  // State 3: Analytical 2-Bone Leg IK (reduced stride for hovering mages)
  // -------------------------------------------------------------------------
  const effectiveStride = ctx.hoverHeightOffset > 0.05 ? ctx.strideWeight * 0.35 : ctx.strideWeight;
  solveLegStrideIK(rig, -1, ctx.strideCycle, effectiveStride, restHip.y, actionAmp, hipShiftZ * 0.6);
  solveLegStrideIK(rig, 1, ctx.strideCycle, effectiveStride, restHip.y, actionAmp, hipShiftZ * 0.6);

  // -------------------------------------------------------------------------
  // State 4: Arms & Weapon IK / Pose Blending
  // -------------------------------------------------------------------------
  const swingRun = Math.sin(ctx.strideCycle * Math.PI * 2) * 0.56 * ctx.strideWeight;
  if (armL && elbowL && handL) {
    armL.rotation.set(-swingRun - 0.12, 0, -0.14 - 0.06 * breath);
    elbowL.rotation.set(-0.28 - 0.22 * ctx.strideWeight, 0, 0);
    handL.rotation.set(0, 0, 0);
  }
  if (armR && elbowR && handR) {
    armR.rotation.set(swingRun - 0.12, 0, 0.14 + 0.06 * breath);
    elbowR.rotation.set(-0.28 - 0.22 * ctx.strideWeight, 0, 0);
    handR.rotation.set(0, 0, 0);
  }

  if (isRecalling) {
    if (armL && armR) {
      armL.rotation.set(-1.1, 0, -0.65);
      armR.rotation.set(-1.1, 0, 0.65);
    }
  } else if (isCasting) {
    const p = Math.sin(unit.castAnimProgress * Math.PI);
    solveArmIK(
      armL,
      elbowL,
      handL,
      new THREE.Vector3(0.08, 0.12 * p, 0.68),
      new THREE.Vector3(-0.7, -0.3, -0.5),
      -0.4,
      0.2,
      p,
    );
    solveArmIK(
      armR,
      elbowR,
      handR,
      new THREE.Vector3(-0.08, 0.24 * p, 0.72),
      new THREE.Vector3(0.7, -0.3, -0.5),
      -0.4,
      -0.2,
      p,
    );
  } else if (isAttacking) {
    const t = unit.attackAnimProgress;
    const isBow = ctx.weapon === "elven_longbow" || ctx.weapon === "minion_bow";
    const isGun = ctx.weapon === "rune_handcannon";
    const isHeavy =
      ctx.weapon === "dragon_greataxe" ||
      ctx.weapon === "paladin_hammer_shield" ||
      ctx.weapon === "crimson_lance" ||
      ctx.weapon === "iron_colossus_fists" ||
      ctx.weapon === "oak_root_gauntlets";

    if (isBow) {
      // Exact 2-bone bow draw IK: left arm extends forward, right hand draws string back to cheek
      const draw = t < 0.62 ? t / 0.62 : Math.max(0, 1 - (t - 0.62) / 0.38);
      solveArmIK(
        armL,
        elbowL,
        handL,
        new THREE.Vector3(0.04, 0.08, 0.76),
        new THREE.Vector3(-0.8, -0.2, -0.3),
        0,
        0,
        0.95,
      );
      solveArmIK(
        armR,
        elbowR,
        handR,
        new THREE.Vector3(-0.14, 0.14, 0.22 - draw * 0.26),
        new THREE.Vector3(0.9, 0.25, -0.4),
        0,
        -0.3,
        0.95,
      );
    } else if (isGun) {
      const recoil = t > 0.45 ? Math.sin(((t - 0.45) / 0.55) * Math.PI) * 0.24 : 0;
      solveArmIK(
        armR,
        elbowR,
        handR,
        new THREE.Vector3(-0.04, 0.04 + recoil * 0.7, 0.72 - recoil),
        new THREE.Vector3(0.6, -0.5, -0.4),
        -recoil,
        0,
        0.92,
      );
      solveArmIK(
        armL,
        elbowL,
        handL,
        new THREE.Vector3(0.28, -0.02 + recoil * 0.5, 0.54 - recoil),
        new THREE.Vector3(-0.6, -0.6, -0.3),
        0,
        0.4,
        0.75,
      );
    } else if (isHeavy) {
      // Overhead windup -> heavy sweeping cleave down-forward
      const swing = t < 0.35 ? -t / 0.35 : (t - 0.35) / 0.65;
      const targetY = swing < 0 ? 0.52 * -swing : 0.45 - swing * 0.92;
      const targetZ = swing < 0 ? 0.15 : 0.78;
      const targetX = swing < 0 ? 0.22 : -0.32 * swing;
      solveArmIK(
        armR,
        elbowR,
        handR,
        new THREE.Vector3(targetX, targetY, targetZ),
        new THREE.Vector3(0.7, 0.2, -0.5),
        swing * 0.85,
        0,
        0.95,
      );
      if (ctx.weapon === "paladin_hammer_shield") {
        solveArmIK(
          armL,
          elbowL,
          handL,
          new THREE.Vector3(0.12, 0.02, 0.52),
          new THREE.Vector3(-0.7, -0.3, -0.4),
          0,
          0.35,
          0.7,
        );
      }
    } else {
      // Crisp slash / cast flick for daggers, rapier, glaives, staves, harp
      const arc = Math.sin(t * Math.PI);
      solveArmIK(
        armR,
        elbowR,
        handR,
        new THREE.Vector3(-0.28 * arc + 0.12, 0.18 * arc, 0.74),
        new THREE.Vector3(0.8, -0.2, -0.4),
        -0.35 * arc,
        0,
        0.9,
      );
      if (ctx.weapon === "shadow_daggers" || ctx.weapon === "sun_glaives") {
        solveArmIK(
          armL,
          elbowL,
          handL,
          new THREE.Vector3(0.28 * arc - 0.12, 0.12 * arc, 0.68),
          new THREE.Vector3(-0.8, -0.2, -0.4),
          -0.25 * arc,
          0,
          0.85,
        );
      }
    }
  } else {
    // Combat-ready idle weapon stance
    if (ctx.weapon === "paladin_hammer_shield" && armL && elbowL) {
      armL.rotation.x = -0.38;
      elbowL.rotation.x = -0.65;
    } else if (ctx.weapon === "elven_longbow" && armL && elbowL) {
      armL.rotation.x = -0.45;
      elbowL.rotation.x = -0.35;
    } else if (ctx.weapon === "rune_handcannon" && armR && elbowR) {
      armR.rotation.x = -0.58;
      elbowR.rotation.x = -0.42;
    }
  }

  // -------------------------------------------------------------------------
  // State 5: Secondary Motion (Capes, Hair/Plumes, Floating Sigils, Pauldrons)
  // -------------------------------------------------------------------------
  if (hem) {
    const trail = 0.22 + 0.58 * ctx.strideWeight + 0.18 * actionAmp;
    const flutter = Math.sin(elapsedSec * (3.6 + 4.2 * ctx.strideWeight) + unit.id) * (0.08 + 0.12 * ctx.strideWeight);
    hem.rotation.set(trail + flutter, Math.cos(elapsedSec * 2.4 + unit.id) * 0.08, 0);
  }
  if (locks) {
    locks.rotation.set(0.12 + 0.25 * ctx.strideWeight + Math.sin(elapsedSec * 4.5 + unit.id) * 0.07, 0, 0);
  }
  if (sigil) {
    const restSigil = rig.boneRestPos.sigil;
    if (restSigil) {
      sigil.position.set(
        restSigil.x + Math.cos(elapsedSec * 2.2 + unit.id) * 0.09,
        restSigil.y + Math.sin(elapsedSec * 3.1 + unit.id) * 0.12,
        restSigil.z + Math.sin(elapsedSec * 2.2 + unit.id) * 0.09,
      );
    }
    sigil.rotation.set(elapsedSec * 0.8, elapsedSec * 1.9, 0);
  }
  if (guardL && armL) {
    guardL.rotation.x = armL.rotation.x * 0.35;
  }
  if (guardR && armR) {
    guardR.rotation.x = armR.rotation.x * 0.35;
  }
  if (weaponBone && ctx.weapon === "astral_astrolabe") {
    weaponBone.rotation.y = elapsedSec * 2.4;
    weaponBone.rotation.x = Math.sin(elapsedSec * 1.6) * 0.25;
  }
}

/**
 * Animates the Arcane Elder Wyrm Boss & Jungle Neutral Beasts.
 */
export function updateBeastRigAnimation(
  rig: InstantiatedRig,
  unit: UnitEntity,
  isBoss: boolean,
  elapsedSec: number,
): void {
  rig.material.heroUniforms.uHitFlash.value = clamp(unit.hitFlash, 0, 1);
  const body = rig.bones.hip;
  if (!body) return;
  const rest = rig.boneRestPos.hip!;

  if (unit.dead || unit.deathProgress > 0.01) {
    const p = clamp(unit.deathProgress > 0 ? unit.deathProgress : 1, 0, 1);
    body.position.set(rest.x, rest.y * (1 - 0.72 * p), rest.z);
    body.rotation.set(-Math.PI * 0.44 * p, 0, 0.22 * p);
    return;
  }

  const attack = unit.attackAnimProgress >= 0 ? Math.sin(unit.attackAnimProgress * Math.PI) : 0;
  const move = clamp(unit.currentSpeed / 4.5, 0, 1);

  if (isBoss) {
    const wingL = rig.bones["wing-1"];
    const wingR = rig.bones["wing1"];
    const head = rig.bones.head;
    const tail = rig.bones.tail;
    const flap = Math.sin(elapsedSec * (3.2 + attack * 3.5)) * (0.42 + attack * 0.35);

    body.position.set(rest.x, rest.y + Math.sin(elapsedSec * 2.4) * 0.16 + attack * 0.25, rest.z);
    body.rotation.set(attack * 0.28, 0, 0);
    if (wingL) wingL.rotation.set(0.15, 0.18, flap + 0.22);
    if (wingR) wingR.rotation.set(0.15, -0.18, -flap - 0.22);
    if (head) head.rotation.set(-0.1 + attack * 0.45 + Math.sin(elapsedSec * 2.1) * 0.08, Math.sin(elapsedSec * 1.4) * 0.14, 0);
    if (tail) tail.rotation.set(-0.15, Math.sin(elapsedSec * 2.8) * 0.38, 0);
  } else {
    body.position.set(rest.x, rest.y + Math.abs(Math.sin(elapsedSec * 5.2 + unit.id)) * 0.09 * move, rest.z);
    body.rotation.set(attack * 0.34 + 0.08 * move, Math.sin(elapsedSec * 3.5 + unit.id) * 0.07 * move, 0);
    const head = rig.bones.head;
    if (head) head.rotation.set(-0.08 + attack * 0.32, Math.sin(elapsedSec * 2 + unit.id) * 0.12, 0);
  }
}
