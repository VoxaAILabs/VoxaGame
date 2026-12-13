/**
 * Runespire Vale (圣符峡谷) — Analytical 2-Bone IK & Per-Archetype Rig Animator
 *
 * 100% faithful TypeScript port of `Zu()` (analytical 2-bone arm IK for Lyra's bow draw & aim)
 * and `jv()`'s `P()` (analytical 2-bone leg gait IK, per-hero 0..14 combat & cast choreography,
 * cape/hair secondary motion, floating sigils, astrolabe dial, spinning solar glaives, lance
 * thrusts, beast/boss animations, and ward/turret hover/recoil).
 */

import * as THREE from "three";
import type { InstantiatedRig } from "./procedural-rig.ts";

const PI = Math.PI;
const TAU = PI * 2;
const sin = Math.sin;
const cos = Math.cos;
const atan2 = Math.atan2;
const acos = Math.acos;
const max = Math.max;
const min = Math.min;
const SIDES = [-1, 1] as const;

function clamp01(v: number): number {
  return min(1, max(0, v));
}

function smooth(x: number): number {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
}

function bell(x: number, t0: number, peak: number, t1: number): number {
  return smooth((x - t0) / (peak - t0)) * (1 - smooth((x - peak) / (t1 - peak)));
}

// Reusable scratch objects for zero-GC analytical 2-bone arm IK (`Zu`)
const DOWN_AXIS = new THREE.Vector3(0, -1, 0);
const tmpTarget = new THREE.Vector3();
const tmpPole = new THREE.Vector3();
const tmpDir = new THREE.Vector3();
const tmpUpper = new THREE.Vector3();
const tmpLower = new THREE.Vector3();
const tmpQUpper = new THREE.Quaternion();
const tmpQLower = new THREE.Quaternion();
const tmpQHand = new THREE.Quaternion();
const tmpEuler = new THREE.Euler();

function solveBowArmIK(
  side: -1 | 1,
  armBone: THREE.Bone,
  elbowBone: THREE.Bone,
  handBone: THREE.Bone,
  blend: number,
  drawBack: number,
  torsoYaw: number,
  pitchBias = 0,
): void {
  const isDrawHand = side < 0;
  tmpQHand.setFromEuler(tmpEuler.set(-0.103 - pitchBias, -torsoYaw, -0.32, "YXZ"));
  tmpTarget.set(0.317, 1.916 + 0.815 * sin(pitchBias), 0.815 * cos(pitchBias));
  if (isDrawHand) {
    tmpDir.set(0, 0, -0.39).applyQuaternion(tmpQHand);
    tmpTarget.add(tmpDir);
    tmpTarget.x -= 0.256 * drawBack;
    tmpTarget.z -= 0.116 * drawBack;
  }
  tmpTarget.sub(armBone.userData.origin as THREE.Vector3);

  const reach = min(0.838, tmpTarget.length());
  if (reach < 1e-4) return;
  tmpDir.copy(tmpTarget).normalize();
  tmpPole.set(side, -0.42, isDrawHand ? -0.73 : -0.126);
  tmpPole.addScaledVector(tmpDir, -tmpDir.dot(tmpPole)).normalize();

  const upperLen = 0.433;
  const lowerLen = 0.406;
  const proj = (upperLen * upperLen - lowerLen * lowerLen + reach * reach) / (2 * reach);
  tmpUpper
    .copy(tmpDir)
    .multiplyScalar(proj)
    .addScaledVector(tmpPole, Math.sqrt(max(0, upperLen * upperLen - proj * proj)));
  tmpLower.copy(tmpTarget).sub(tmpUpper).normalize();

  tmpQUpper.setFromUnitVectors(DOWN_AXIS, tmpUpper.normalize());
  tmpQLower.setFromUnitVectors(DOWN_AXIS, tmpLower);

  armBone.quaternion.slerp(tmpQUpper, blend);
  elbowBone.quaternion.slerp(tmpQUpper.invert().multiply(tmpQLower), blend);
  handBone.quaternion.slerp(tmpQLower.invert().multiply(tmpQHand), blend);
}

export type RigActorCategory = "hero" | "creep" | "ranged" | "beast" | "ward" | "turret" | "guardian";

export interface RigAnimInput {
  readonly speed: number;
  readonly attack: number; // -1 idle, 0..1 swing
  readonly cast: number; // -1 idle, 0..1 cast
  readonly slot: number; // 0..3
  readonly dead: number; // 0..1 deathProgress
  readonly hit: number; // 0..1 hitFlash
  readonly stun: boolean;
}

export interface RigAnimatorState {
  readonly category: RigActorCategory;
  readonly variant: number; // heroIndex 0..14, neutralKind 0..3, or 0
  readonly phaseOffset: number;
  readonly baseScale: number;
  strideCycle: number;
  strideBlend: number;
}

let animatorSeedCounter = 0;

export function createRigAnimatorState(category: RigActorCategory, variant: number): RigAnimatorState {
  const phaseOffset = ((animatorSeedCounter++) * 0.61803398875) % 1;
  const baseScale =
    category === "beast"
      ? ([0.81, 1.03, 0.745, 1.56][variant] ?? 1)
      : category === "guardian"
        ? 1.24
        : 1;
  return {
    category,
    variant,
    phaseOffset,
    baseScale,
    strideCycle: phaseOffset,
    strideBlend: 0,
  };
}

export function updateRigAnimation(
  rig: InstantiatedRig,
  state: RigAnimatorState,
  elapsedSec: number,
  dt: number,
  input: RigAnimInput,
): void {
  const b = rig.bones;
  const hip = b.hip;
  if (!hip) return;

  const isHero = state.category === "hero";
  const isBeast = state.category === "beast";
  const isRangedMinion = state.category === "ranged";
  const isStaticProp = state.category === "ward" || state.category === "turret";
  const role = state.variant;

  const isCaster = isHero && [0, 5, 9, 10, 14].includes(role);
  const isArcher = isHero && role === 2;
  const isAssassin = isHero && role === 3;
  const isHeavyMelee = isHero && [1, 4, 8, 11].includes(role);
  const isDancer = isHero && role === 12;
  const isDuelist = isHero && role === 13;
  const isColossus = isHero && role === 11;
  const isDragoon = isHero && role === 6;
  const isArtificer = isHero && role === 7;
  const isTreant = isHero && role === 8;

  const duty = isHero ? 0.341 : 0.362;
  const bodyMul = isHero ? 1 : isBeast ? 1.05 : 0.64;
  const stepLen = bodyMul * (isHero ? 0.46 : 0.467);
  const thighLen = isHero ? 0.53 : 0.231;
  const shinLen = isHero ? 0.499 : 0.293;
  const ankleH = isHero ? 0.161 : 0.017;
  const restHipY = (hip.userData.rest as THREE.Vector3).y;
  const restHipZ = (hip.userData.rest as THREE.Vector3).z;

  const at = elapsedSec + state.phaseOffset * 9;
  const deadEase = smooth(input.dead * 1.58);
  const shrinkEase = smooth((input.dead - 0.76) / 0.24);
  const targetStride = input.dead > 0 || input.stun ? 0 : clamp01(input.speed / (isHero ? 4.5 : 3.2));
  state.strideBlend += (targetStride - state.strideBlend) * (1 - Math.exp(-max(0, dt) * (targetStride > state.strideBlend ? 29 : 21)));

  const stride = state.strideBlend * (1 - deadEase);
  const breathSlow = sin(at * 2.85);
  const breathFast = sin(at * 3.89);

  if (targetStride > 0) {
    state.strideCycle = (state.strideCycle + (max(0, dt) * input.speed * duty) / (2 * stepLen * targetStride)) % 1;
  }

  const cycleRad = state.strideCycle * TAU;
  const sway = cos(cycleRad + 0.43) * stride;
  const bounce = stride * (0.5 + 0.5 * cos(cycleRad * 2 - duty * TAU));

  const isSlotW = input.slot === 1;
  const isUlt = input.slot === 3;
  const isDashW = isSlotW && ((isHero && [0, 9, 12, 13].includes(role)) || isArcher);
  const isLeapW = isSlotW && (role === 1 || isAssassin || isTreant || isDragoon || isColossus);
  const castWindupFrac =
    (isDashW || (isDuelist && isUlt) || (role === 1 && input.slot === 0) || (isAssassin && !isSlotW) || (isDragoon && isUlt)
      ? 0.12
      : isUlt
        ? 0.36
        : isSlotW
          ? 0.1
          : 0.23) / 0.55;
  const castEnvelope = bell(input.cast, 0, castWindupFrac * 0.61, 0.98) * (1 - deadEase);
  const isRangedStyle = isCaster || isArcher || isRangedMinion || isArtificer || isDancer;
  const atkApex = isRangedStyle ? 0.219 : 0.396;
  const atkMask = 1 - max(castEnvelope, input.stun ? 1 : 0, deadEase);
  const atkWindup = bell(input.attack, 0, atkApex * 0.53, atkApex) * atkMask;
  const atkStrike = smooth((input.attack - atkApex * 0.54) / (atkApex * 0.46)) * (1 - smooth((input.attack - atkApex - 0.089) / 0.46)) * atkMask;
  const atkFollow = bell(input.attack, atkApex, atkApex + 0.215, 1) * atkMask;
  const castWindup = bell(input.cast, 0, castWindupFrac * 0.55, castWindupFrac);
  const castStrike = smooth((input.cast - castWindupFrac * 0.55) / (castWindupFrac * 0.45)) * (1 - smooth((input.cast - castWindupFrac - 0.057) / (1 - castWindupFrac - 0.057)));
  const strike = max(atkStrike, castStrike);
  const windup = max(atkWindup, castWindup);

  const hitClamp = clamp01(input.hit) * (1 - deadEase);
  const stunWobble = input.stun ? sin(7 * at) : 0;
  const hitSq = hitClamp * hitClamp;
  const hitRecoil = hitClamp * sin((1 - hitClamp) * PI * 1.46);
  const lunge = (isRangedStyle ? 0.043 : isHeavyMelee ? 0.16 : 0.125) * atkStrike - 0.079 * atkWindup - 0.06 * atkFollow;
  const hipZOff = bodyMul * (lunge - (isHeavyMelee ? 0.068 : 0.119) * hitRecoil) * (1 - deadEase);
  const hipYOff = (0.014 * breathSlow - 0.064 * bounce - 0.083 * stride - 0.059 * windup - 0.072 * hitRecoil - 0.036 * atkFollow) * bodyMul;
  const stunDip = input.stun ? 0.22 : 0;
  const crouchOff = (isAssassin ? 0.109 : isHeavyMelee ? 0.048 : 0) + (isDashW || isLeapW ? 0.176 : role === 1 ? 0.123 : 0) * castStrike;

  hip.position.y = (restHipY + hipYOff - crouchOff) * (1 - deadEase) + (isBeast ? 0.346 : isHero ? 0.292 : 0.151) * deadEase;
  hip.position.z = restHipZ + hipZOff;
  hip.position.x = (0.034 * sway - 0.036 * windup + 0.048 * strike) * bodyMul * (1 - deadEase);
  hip.rotation.set(-(isBeast ? 0.485 : 1.45) * deadEase, 0.085 * sway, 0.023 * sway + 0.13 * stunWobble + 0.41 * deadEase);

  if (isUlt && input.cast >= 0 && (isCaster || isAssassin || role === 4)) {
    hip.position.y += (isCaster ? 0.276 : isAssassin ? 0.325 : 0.131) * castEnvelope;
    if (isAssassin) hip.rotation.y += TAU * smooth(input.cast / 0.78);
  }

  rig.mesh.scale.setScalar(max(0.001, 1 - shrinkEase) * state.baseScale);
  rig.mesh.visible = shrinkEase < 0.999;
  rig.material.emissive.setRGB(0.218 * hitSq, 0.056 * hitSq, 0.017 * hitSq + (input.stun ? 0.046 : 0));
  if (!rig.mesh.visible) return;

  // Static props: Wards & Artificer Turrets
  if (isStaticProp) {
    hip.rotation.set(-1.18 * deadEase + 0.127 * hitSq, 0, stunWobble * 0.13);
    hip.position.copy(hip.userData.rest as THREE.Vector3);
    const head = b.head;
    if (head) {
      const hr = head.userData.rest as THREE.Vector3;
      head.rotation.set(state.category === "ward" ? 0 : -0.17 * atkStrike, state.category === "ward" ? at * 1.3 : 0.27 * breathFast * (1 - strike), 0);
      head.position.y = hr.y + (state.category === "ward" ? 0.085 * breathSlow : -0.07 * atkStrike);
      head.position.z = hr.z - 0.071 * atkStrike;
    }
    return;
  }

  // Quadruped Neutral Beasts & Arcane Elder Wyrm Boss
  if (isBeast) {
    if (role === 2) hip.position.y += 0.18 + 0.095 * breathSlow;
    b.chest?.rotation.set(0.044 * breathSlow - 0.381 * windup + 0.436 * strike - 0.2 * hitSq, 0.136 * sway, 0.091 * sway);
    b.head?.rotation.set(0.067 * breathFast - 0.28 * strike + 0.61 * deadEase + stunDip, 0.105 * breathSlow, -0.162 * sway + 0.122 * stunWobble);
    if (b.jaw) b.jaw.rotation.x = 0.075 + 0.062 * breathFast + 0.486 * windup + 0.277 * strike;
    for (const s of SIDES) {
      const ph = sway * s;
      const arm = b["arm" + s];
      const elbow = b["elbow" + s];
      const thigh = b["thigh" + s];
      const shin = b["shin" + s];
      if (arm) arm.rotation.x = 0.49 * ph - 1.156 * windup - 0.39 * strike - 0.09 * deadEase;
      if (elbow) elbow.rotation.x = -0.075 - 0.233 * max(0, -ph) + 0.458 * windup;
      if (thigh) thigh.rotation.x = -0.51 * ph - 0.089;
      if (shin) shin.rotation.x = 0.193 + 0.324 * max(0, ph);
    }
    return;
  }

  // Analytical 2-Bone Leg Gait IK for Heroes, Minions & Forest Guardian
  for (const s of SIDES) {
    const legPhase = (state.strideCycle + (s > 0 ? 0.5 : 0)) % 1;
    const swingFrac = clamp01((legPhase - duty) / (1 - duty));
    const liftArc = sin(swingFrac * PI);
    const footFwd = legPhase < duty ? 1 - (2 * legPhase) / duty : -cos(swingFrac * PI);
    const footY = hip.position.y - ankleH - stride * liftArc * bodyMul * (0.182 + 0.205 * (1 - swingFrac));
    const thigh = b["thigh" + s];
    const shin = b["shin" + s];
    const ankle = b["ankle" + s];
    if (!thigh || !shin) continue;
    const restX = (thigh.userData.rest as THREE.Vector3).x + s * 0.079 * bodyMul;
    const footZ = stepLen * stride * footFwd + s * (0.104 + 0.066 * strike) * bodyMul * (1 - stride) - hipZOff + restX * 0.085 * sway;
    const kneeBend = acos(max(-1, min(1, (footY * footY + footZ * footZ - thighLen * thighLen - shinLen * shinLen) / (2 * thighLen * shinLen))));
    const hipPitch = -atan2(footZ, footY) - atan2(shinLen * sin(kneeBend), thighLen + shinLen * cos(kneeBend));
    thigh.rotation.set(hipPitch * (1 - deadEase) + 0.113 * deadEase, 0, s * (isHero ? 0.098 : 0.071) * (1 + deadEase));
    shin.rotation.x = kneeBend * (1 - deadEase) + 0.21 * deadEase;
    if (isHero && ankle) {
      ankle.rotation.set(-(hipPitch + kneeBend) * (1 - deadEase) + 0.689 * liftArc * (1 - swingFrac) * stride, s * 0.14, 0);
    }
  }

  // Non-hero bipedal units (Minions & Forest Guardian)
  if (!isHero) {
    b.head?.rotation.set(0.043 * breathSlow + 0.152 * stride + 0.23 * atkStrike + stunDip, 0.136 * breathFast + 0.11 * sway, 0.12 * stunWobble);
    hip.rotation.x += 0.135 * stride + 0.19 * atkStrike - 0.168 * hitSq;
    for (const s of SIDES) {
      b["arm" + s]?.rotation.set(
        -0.347 * s * sway - (s < 0 ? 1.32 * atkWindup + 0.157 * atkStrike : 0.292 * atkWindup + 0.42 * atkStrike) - 0.389 * castStrike - (isRangedMinion ? 0.113 : 0),
        -s * 0.17 * atkStrike,
        0.145 * s + 0.21 * s * atkWindup,
      );
    }
    return;
  }

  // Full 15-Champion Hero Upper-Body, Cape, Hair, Weapon & 2-Bone Arm IK Choreography
  const chest = b.chest!;
  const head = b.head!;
  const hem = b.hem!;
  const locks = b.locks!;

  const torsoTwist =
    (isArcher
      ? -0.28 - 0.214 * atkWindup - 0.144 * atkStrike
      : (isAssassin ? 0.107 : 0) + 0.535 * atkStrike - 0.529 * atkWindup + 0.163 * atkFollow) +
    (isAssassin && !isLeapW
      ? 0.78 * castStrike - 0.93 * castWindup
      : isArcher
        ? -castEnvelope * 0.23
        : role === 1
          ? 0.32 * castStrike
          : 0);
  const calmFactor = 1 - 0.8 * max(strike, windup);

  chest.rotation.set(
    0.024 * breathSlow + (isCaster ? 0.091 : 0.172) * stride * calmFactor + (isRangedStyle ? 0.072 : 0.271) * atkStrike + 0.114 * atkFollow - 0.152 * windup - (0.122 * hitSq + 0.151 * hitRecoil) + stunDip + (isAssassin ? 0.15 : 0),
    torsoTwist - 0.226 * sway * calmFactor,
    0.046 * sway + 0.114 * atkWindup - 0.128 * atkStrike + 0.066 * stunWobble + 0.086 * hitRecoil,
  );
  head.rotation.set(
    -0.089 - 0.147 * stride * calmFactor - 0.084 * strike - 0.114 * hitRecoil + 0.14 * stunWobble + 0.174 * deadEase,
    -0.764 * torsoTwist + 0.115 * sway * calmFactor + 0.05 * breathFast,
    0.041 * breathSlow - 0.076 * sway,
  );

  if (castEnvelope > 0) {
    chest.rotation.x += isDashW ? 0.62 * castStrike : isLeapW ? 0.245 * castStrike : role === 1 ? 0.438 * castStrike : isUlt ? -0.183 * castEnvelope : 0;
    head.rotation.x -= isDashW ? 0.42 * castStrike : isArcher ? 0.51 * castEnvelope : isUlt ? 0.19 * castEnvelope : 0;
  }

  if (isDragoon && b.standard) {
    chest.rotation.y += 0.42 * atkWindup - 0.34 * atkStrike + (isLeapW ? -0.68 * castEnvelope : 0);
    hip.position.z += 0.123 * strike - 0.112 * windup;
    b.standard.rotation.x = 0.17 - 0.16 * breathSlow + 0.13 * sway + 0.69 * strike - 0.264 * windup - (isLeapW ? 0.496 * castEnvelope : 0);
    b.standard.rotation.z = isLeapW ? 1.028 * castEnvelope : 0.153 * windup + 0.02 * sway;
  }
  if (isTreant) {
    chest.rotation.x += 0.093 + 0.232 * atkStrike - (isUlt ? 0.373 * castEnvelope : 0);
    head.rotation.x -= 0.082;
  }
  if (isArtificer && b.lantern) {
    b.lantern.rotation.z = 0.083 * breathFast + 0.519 * strike;
    hip.position.y -= 0.092 * strike;
  }
  if (isCaster && role !== 0) {
    hip.position.y += (role === 9 ? 0.168 : 0.068) + 0.048 * breathFast - 0.083 * stride;
    chest.rotation.y += role === 5 ? 0.216 * breathFast + 0.269 * castStrike : -0.339 * castStrike;
  }
  if (role === 10 && b.dial) {
    b.dial.rotation.z = -0.105 * at + 0.269 * castStrike - (isUlt ? 1.48 * castEnvelope : 0);
    head.rotation.y += 0.099 * breathFast + 0.231 * castStrike;
  }
  if (role === 14) {
    chest.rotation.z += 0.081 * breathFast + 0.258 * castWindup - 0.169 * castStrike;
    head.rotation.x -= 0.145 * strike;
  }
  if (isColossus) {
    chest.rotation.x += 0.174 * atkStrike + (isLeapW ? -0.364 * castEnvelope : isUlt ? 0.616 * castStrike - 0.437 * castWindup : 0.209 * castStrike);
    head.rotation.x -= 0.118 * strike;
    hip.position.y += isUlt ? 0.258 * castWindup - 0.175 * castStrike : 0;
  }
  if (isDancer) {
    chest.rotation.y += 0.531 * atkWindup - 0.342 * atkStrike + 0.344 * castWindup - 0.676 * castStrike;
    hip.rotation.z += 0.17 * stride * sway - (isDashW ? 0.963 * castEnvelope : 0.241 * castStrike);
    hip.position.y += isDashW ? 0.366 * castEnvelope : isUlt ? 0.189 * castEnvelope : 0;
    if (isUlt && input.cast >= 0) hip.rotation.y += TAU * smooth(input.cast / 0.85);
    for (const s of SIDES) {
      b["sunwheel" + s]?.rotation.set(0.149 * breathFast + 0.58 * castStrike, s * (0.872 + 0.386 * atkWindup), s * (at * 1.97 + 3 * castStrike + 2.61 * atkStrike));
    }
  }
  if (isDuelist && b.brush) {
    hip.position.z += 0.164 * atkStrike + 0.139 * castStrike;
    chest.rotation.y += 0.35 * atkWindup - 0.64 * atkStrike + (isUlt ? -1.149 : 0.98) * castStrike;
    b.brush.rotation.x = 0.275 * sway - 0.678 * atkWindup + 0.711 * atkStrike - (isUlt ? 1.4 : 0.639) * castWindup + 0.531 * castStrike;
    b.brush.rotation.z = 0.346 - 0.665 * castStrike + 0.25 * breathFast;
  }

  // Flowing cape/hem & hair secondary motion
  const trailLag = cos(cycleRad - 0.91) * stride;
  const hemLift = isAssassin ? -0.121 - 0.13 * stride : 0.023 + 0.31 * stride + 0.099 * atkFollow;
  hem.rotation.set(hemLift + 0.046 * breathFast + 0.077 * trailLag - 0.461 * deadEase, 0.081 * sin(at * 4.11) + 0.164 * trailLag - 0.278 * torsoTwist, 0.054 * breathSlow + 0.061 * sway);
  locks.rotation.set(0.069 + 0.036 * sin(at * 4.57) + 0.184 * stride + 0.079 * atkFollow, 0.094 * breathFast + 0.117 * trailLag, 0.061 * breathSlow);

  // Floating arcane sigil orbit for casters (Elara, Serina, Torvin, Vesper, Aurelia)
  if (isCaster && b.sigil) {
    const sig = b.sigil;
    sig.position.copy(sig.userData.rest as THREE.Vector3);
    sig.position.x += 0.398 * strike - 0.074 * windup + (isUlt ? 0.31 * castEnvelope : 0);
    sig.position.y += 0.072 * breathFast + 0.568 * windup + 0.361 * strike + (isUlt ? 0.746 * castEnvelope : 0);
    sig.position.z += 0.48 * strike - 0.285 * windup - (isDashW ? 0.74 * castEnvelope : 0);
    if (role === 10 || role === 14) {
      sig.rotation.set(0.149 * breathFast, 0.68 * at, 0.179 * breathSlow + (role === 10 ? 3.142 : 0.751) * castStrike);
    } else {
      sig.rotation.set(0.61 * at, 1.104 * at, 0.389 * at);
    }
    sig.scale.setScalar(1 + 0.051 * breathSlow + 0.246 * castWindup - 0.137 * atkStrike + (isUlt ? 0.31 * castEnvelope : 0));
  }

  // Arms, shoulder guards, wrists & Lyra's analytical 2-bone bow IK
  for (const s of SIDES) {
    const isRight = s > 0;
    let pitch = 0.032 + 0.044 * breathSlow - (isHeavyMelee ? 0.324 : isAssassin ? 0.634 : 0.484) * sway * s * calmFactor - 0.41 * castWindup - 0.785 * castStrike;
    let spread = 0.228 + 0.037 * breathFast + 0.189 * castStrike + 0.122 * atkWindup;
    let elbowFlex = -0.487 - 0.426 * stride - 0.221 * windup - 0.148 * breathSlow;
    let wristX = 0.032 * breathFast;
    let yaw = 0;
    let wristY = 0;

    if (isCaster) {
      pitch += isRight ? -0.097 - 0.44 * atkStrike - 0.768 * castWindup : -0.321 - 0.912 * atkStrike - 0.763 * atkWindup;
      spread += isRight ? 0.149 + 0.4 * windup : 0.185 + 0.02 * atkWindup;
      elbowFlex -= isRight ? 0.061 : 0.81 - 0.693 * strike;
      yaw = isRight ? 0.18 * strike : 0.058 + 0.398 * strike;
    } else if (isArcher) {
      pitch -= isRight ? 0.362 : 0.142;
      elbowFlex -= isRight ? 0.056 : 0.354;
      yaw = isRight ? -0.16 : 0.561;
      wristY = isRight ? 0.386 : 0;
    } else if (isAssassin) {
      pitch += 0.314 - (isRight ? 1.201 * atkWindup + 0.19 * atkFollow : 1.694 * atkStrike + 0.448 * atkFollow);
      elbowFlex += -0.364 + (isRight ? 0.338 * atkWindup : 0.671 * atkStrike);
      spread += 0.214 + 0.251 * atkWindup - 0.37 * atkStrike;
      yaw = -0.211 * atkStrike - 0.227 * atkFollow;
      wristX = -0.143 + 0.269 * strike;
      wristY = s * (0.472 * windup - 0.511 * strike + 0.157);
    } else if (isDragoon) {
      pitch -= isRight ? 0.179 + 0.42 * windup : 0.451 + 0.774 * strike;
      yaw += isRight ? -0.193 + 0.51 * strike : -0.264 + 0.38 * strike;
      elbowFlex -= isRight ? 0.268 + 0.41 * strike : 0.763 - 0.91 * strike;
      wristX = isRight ? 0.182 : 0.294 - 0.32 * windup + 0.248 * strike;
      spread += isRight ? 0.29 * atkStrike : 0.117 + 0.269 * atkWindup;
    } else if (isArtificer) {
      pitch -= isRight ? 0.584 * windup + 0.231 * strike : 0.333 + 0.928 * atkStrike + 0.583 * castWindup;
      elbowFlex -= isRight ? 0.169 * strike : 0.346 - 0.491 * atkStrike;
      wristX += isRight ? 0.03 : 0.251 + 0.544 * atkStrike;
      spread += isUlt ? 0.443 * castStrike : 0.05;
    } else if (isDancer) {
      pitch -= isRight ? 0.281 + 0.641 * atkWindup : 0.426 + 1.041 * atkStrike;
      spread += 0.486 + (isRight ? 0.514 * atkStrike : 0.516 * atkWindup);
      elbowFlex -= 0.23 * castWindup + 0.245 * atkWindup;
      yaw += s * (0.512 * atkWindup - 0.836 * atkStrike);
    } else if (isDuelist) {
      pitch -= isRight ? 0.349 * strike : 0.323 + 0.754 * atkWindup + 1.421 * atkStrike;
      elbowFlex -= isRight ? 0.224 * atkWindup : 0.296 + 0.536 * windup - 0.713 * strike;
      spread += isRight ? 0.151 * castStrike : 0.125 + 0.457 * atkWindup - 0.163 * atkStrike;
      yaw += isRight ? 0.122 * atkWindup : -0.363 * atkWindup + 0.688 * atkStrike;
    } else if (isHeavyMelee) {
      spread += 0.119;
      if (isRight) {
        pitch -= 0.204 + 0.311 * atkStrike;
        elbowFlex -= 0.467;
        yaw = -0.192;
        wristY = 0.203 + 0.068 * breathSlow;
      } else {
        pitch -= 0.18 + 1.914 * atkWindup + 1.05 * atkStrike;
        elbowFlex -= 0.24 + 0.45 * atkWindup - 0.426 * atkStrike;
        wristX = 0.138 - 1.164 * atkWindup + 1.212 * atkStrike + 0.418 * atkFollow - 0.592 * castWindup + 0.61 * castStrike;
        wristY = 0.241;
        yaw = 0.555 * atkStrike - 0.216 * atkWindup + 0.284 * atkFollow;
      }
    }

    if (castEnvelope > 0) {
      if (isDashW) {
        pitch += 1.21 * castStrike;
        spread += 0.39 * castEnvelope;
        elbowFlex += 0.26 * castStrike;
      } else if (isLeapW) {
        spread -= 0.377 * castEnvelope;
        yaw -= s * 0.669 * castStrike;
        wristY -= s * 0.598 * castStrike;
      } else if (isCaster) {
        pitch -= (isUlt ? 0.763 : 0.314) * castEnvelope;
        spread += (isUlt ? 0.63 : 0.081) * castStrike;
        yaw += s * 0.26 * castWindup;
      } else if (isColossus) {
        pitch -= (isUlt ? 1.769 : 0.362) * castWindup + (isUlt ? 0.278 : 1.37) * castStrike;
        spread += (isUlt ? 0.519 : 0.112) * castEnvelope;
        yaw -= s * 0.43 * castStrike;
      } else if (isDuelist || isDancer) {
        pitch -= (isUlt ? 1.153 : 0.251) * castEnvelope;
        yaw += s * (0.95 * castStrike - 0.62 * castWindup);
        spread += isDancer ? (isUlt ? 1.42 : 0.349) * castStrike : (isRight ? 0.751 : 0.135) * castEnvelope;
        wristX += isRight ? 0.221 * castEnvelope : 0.943 * castStrike;
      } else if (isTreant) {
        pitch -= (isUlt ? 1.466 : 0.332) * castWindup + (isUlt ? 1.736 : 0.751) * castStrike;
        spread += 0.39 * castEnvelope;
        elbowFlex += 0.34 * castStrike;
      } else if (isDragoon) {
        spread += s * (isUlt ? 0.411 : 0.186) * castEnvelope;
        yaw -= 0.579 * castWindup;
      } else if (role === 1 || (role === 4 && input.slot === 0)) {
        pitch -= isRight ? 0.389 * castWindup : 1.559 * castWindup + 0.221 * castStrike;
        if (!isRight) {
          elbowFlex += 0.55 * castStrike;
          wristX += 0.773 * castStrike - 0.522 * castWindup;
          yaw += 0.61 * castStrike;
        }
        spread += isUlt ? 0.336 * castStrike : 0;
      } else if (isAssassin) {
        spread += isUlt ? 0.962 * castEnvelope : 0.661 * castStrike;
        yaw += s * (0.94 * castStrike - 0.835 * castWindup);
        wristY += s * 0.593 * castStrike;
      } else if (role === 4) {
        pitch -= isRight ? 0.334 * castEnvelope : (isUlt ? 1.478 : 0.936) * castEnvelope;
        spread += (isUlt ? 0.481 : 0.172) * castStrike;
        wristX -= 0.599 * castStrike;
      }
    }

    const alive = 1 - deadEase;
    const arm = b["arm" + s]!;
    const elbow = b["elbow" + s]!;
    const hand = b["hand" + s]!;
    const guard = b["guard" + s]!;

    guard.rotation.set(0.183 * pitch * alive, 0.208 * yaw * alive, s * 0.283 * spread * alive);
    guard.position.y = (guard.userData.rest as THREE.Vector3).y + 0.051 * max(0, -pitch - 0.32) * alive;
    arm.rotation.set(pitch * alive + 0.151 * deadEase, yaw * alive, s * (spread * alive + 0.591 * deadEase), "YXZ");
    elbow.rotation.set(elbowFlex * alive - 0.247 * deadEase, 0, 0);
    hand.rotation.set((wristX - pitch - elbowFlex) * alive, wristY, -s * spread * 0.671, "XYZ");

    // Lyra analytical 2-bone bow-draw & aim IK
    if (isArcher && castEnvelope > 0 && !isDashW) {
      solveBowArmIK(s, arm, elbow, hand, castEnvelope, smooth((input.cast - castWindupFrac) / 0.19), torsoTwist, isUlt ? 1.072 : 0.747);
    } else if (isArcher && input.attack >= 0) {
      solveBowArmIK(s, arm, elbow, hand, bell(input.attack, 0, atkApex * 0.79, 0.901) * alive * (1 - castEnvelope), smooth((input.attack - atkApex) / 0.107), torsoTwist);
    }
  }
}
