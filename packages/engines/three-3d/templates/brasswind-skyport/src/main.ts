import * as THREE from "three";
import { createFixedStepPresentation, lerpPresentationAngle, lerpPresentationValue } from "@pressmake/game-sdk";
import { SkyportSoundEngine } from "./audio/soundEngine.ts";
import configData from "./config.json";
import { normalizeLocale, resolveInitialLocale, subscribeLocaleChange, type Locale } from "./locale.ts";
import { initDormantPreviewBridge, type ProjectedObjectRef, type TuningSpecLike } from "./previewBridge.ts";
import { WorldBuilder } from "./scene/builder.ts";
import { SkyportRenderer } from "./scene/renderer.ts";
import type { BoxCollider, CameraMode, CylinderCollider, FlightInput, FlightMode, GameMetrics, RunState, TuningValues } from "./types.ts";
import { SkyportHud } from "./ui/hud.ts";
import { SkyportCourse } from "./world/course.ts";
import { buildSkyportWorld } from "./world/landmarks.ts";
import { SkySkiffRig } from "./world/skiff.ts";

const FIXED_DT = 1 / 60;
const EXPRESS_RUN_SECONDS = 90;
const DEFAULT_SCENE_ID = "main";
const DEFAULT_SEED = 20261219;

const tuning: TuningValues = {
  cruiseSpeed: Number(configData.values.cruiseSpeed) || 24,
  turnAgility: Number(configData.values.turnAgility) || 1.15,
  boostPower: Number(configData.values.boostPower) || 1.75,
  inkWeight: Number(configData.values.inkWeight) || 1.0,
  sunMood: Number(configData.values.sunMood) || 0.14,
};

function clampTuningValue(key: keyof TuningValues, raw: number): number {
  const spec = configData.specs.find((s) => s.key === key);
  if (!spec) return raw;
  return THREE.MathUtils.clamp(raw, spec.min, spec.max);
}

const canvas = document.getElementById("world-canvas") as HTMLCanvasElement | null;
if (!canvas) throw new Error("Missing #world-canvas");

const builder = new WorldBuilder(DEFAULT_SEED);
const skyRenderer = new SkyportRenderer(canvas, builder);
const layout = buildSkyportWorld(builder);
const course = new SkyportCourse(builder, layout.piers, skyRenderer.fx);
const skiff = new SkySkiffRig(builder);
const sound = new SkyportSoundEngine();

// Commit instanced architecture & wire outline-free FX (waterfalls, watercolor steam, sun-shafts)
builder.commitToScene(skyRenderer.scene, skyRenderer.surfaceMaterial);
skyRenderer.fx.addVolumetricShafts(layout.volumetricShafts, skyRenderer.sunDir);
skyRenderer.fx.addWaterfalls(layout.waterfalls);
skyRenderer.fx.addChimneyEmitters(layout.chimneyEmitters);
skyRenderer.setTuningVisuals(tuning.inkWeight, tuning.sunMood);
builder.animateJoints(0);
skyRenderer.bakeStaticShadows();

const state: RunState = createInitialState(DEFAULT_SEED, "express");

interface SkiffPresentationPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  bank: number;
  worldTime: number;
}

function captureSkiffPose(): SkiffPresentationPose {
  return {
    x: state.skiffX,
    y: state.skiffY,
    z: state.skiffZ,
    yaw: state.yaw,
    pitch: state.pitch,
    bank: state.bank,
    worldTime: state.worldTime,
  };
}

function cloneSkiffPose(pose: SkiffPresentationPose): SkiffPresentationPose {
  return { ...pose };
}

function blendSkiffPose(prev: SkiffPresentationPose, curr: SkiffPresentationPose, alpha: number): SkiffPresentationPose {
  return {
    x: lerpPresentationValue(prev.x, curr.x, alpha),
    y: lerpPresentationValue(prev.y, curr.y, alpha),
    z: lerpPresentationValue(prev.z, curr.z, alpha),
    yaw: lerpPresentationAngle(prev.yaw, curr.yaw, alpha),
    pitch: lerpPresentationAngle(prev.pitch, curr.pitch, alpha),
    bank: lerpPresentationAngle(prev.bank, curr.bank, alpha),
    worldTime: lerpPresentationValue(prev.worldTime, curr.worldTime, alpha),
  };
}

const skiffPresentation = createFixedStepPresentation(captureSkiffPose(), cloneSkiffPose, blendSkiffPose);

function createInitialState(seed: number, mode: FlightMode): RunState {
  return {
    phase: "menu",
    mode,
    cameraMode: "chase",
    seed,
    sceneId: DEFAULT_SCENE_ID,
    tick: 0,
    simTime: 0,
    worldTime: 0,
    score: 0,
    bestScore: 0,
    deliveries: 0,
    ringsThreaded: 0,
    combo: 1,
    maxCombo: 1,
    comboTimer: 0,
    timeRemaining: EXPRESS_RUN_SECONDS,
    boostCharge: 1.0,
    isBoosting: false,
    inThermal: false,
    activePierIndex: 1,
    inDropZone: false,
    distanceToPier: 80,
    skiffX: 0,
    skiffY: 13.6,
    skiffZ: 24,
    vx: 0,
    vy: 0,
    vz: -14,
    yaw: 0,
    pitch: 0.02,
    bank: 0,
    speed: 14,
    parcelReload: 0,
    bumpFlash: 0,
    deliverFlash: 0,
  };
}

// ============================================================================
// INPUT STATE (KEYBOARD + SLIM VIRTUAL STICK + ORBIT DRAG)
// ============================================================================
const keysDown = new Set<string>();
const touchDown = new Set<string>();
const stickInput = { x: 0, y: 0, active: false };
let dropQueued = false;
let scriptedInput: Partial<FlightInput> | null = null;
let orbitYawOffset = 0.65;
let orbitPitchOffset = 0.34;
let isPointerDragging = false;
let lastPointerX = 0;
let lastPointerY = 0;
let showcaseOverride: { pos: THREE.Vector3; target: THREE.Vector3 } | null = null;
let keepShowcaseTrails = false;

function clearAllInputs(): void {
  keysDown.clear();
  touchDown.clear();
  stickInput.x = 0;
  stickInput.y = 0;
  stickInput.active = false;
  dropQueued = false;
  scriptedInput = null;
}

function readLiveInput(): FlightInput {
  if (scriptedInput) {
    return {
      throttle: scriptedInput.throttle ?? 0,
      steer: scriptedInput.steer ?? 0,
      climb: scriptedInput.climb ?? 0,
      boost: Boolean(scriptedInput.boost),
      drop: Boolean(scriptedInput.drop),
    };
  }
  const fwd = keysDown.has("KeyW") || keysDown.has("ArrowUp") || stickInput.active ? 1 : 0;
  const back = keysDown.has("KeyS") || keysDown.has("ArrowDown") ? 1 : 0;
  const left = keysDown.has("KeyA") || keysDown.has("ArrowLeft") ? 1 : 0;
  const right = keysDown.has("KeyD") || keysDown.has("ArrowRight") ? 1 : 0;
  const up = keysDown.has("KeyE") || keysDown.has("KeyR") ? 1 : 0;
  const down = keysDown.has("KeyQ") || keysDown.has("KeyF") ? 1 : 0;
  const boost = keysDown.has("ShiftLeft") || keysDown.has("ShiftRight") || touchDown.has("boost");
  const drop = dropQueued || keysDown.has("Space") || touchDown.has("drop");
  dropQueued = false;

  const steer = THREE.MathUtils.clamp(left - right - stickInput.x, -1, 1);
  const climb = THREE.MathUtils.clamp(up - down + stickInput.y, -1, 1);

  return {
    throttle: fwd - back,
    steer,
    climb,
    boost,
    drop,
  };
}

// ============================================================================
// HUD & LOCALE WIRING
// ============================================================================
const hud = new SkyportHud(resolveInitialLocale(), {
  onStart: () => startGame(),
  onRestart: () => restartGame(state.seed, true),
  onTogglePause: () => togglePause(),
  onToggleCamera: () => toggleCameraMode(),
  onToggleMute: () => {
    sound.unlock();
    return sound.toggleMute();
  },
  onSetMode: (mode) => setFlightMode(mode),
  onTouchChange: (control, pressed) => {
    sound.unlock();
    if (pressed) {
      touchDown.add(control);
      if (control === "drop") dropQueued = true;
      if (state.phase === "playing") hud.fadeControlsHint();
    } else {
      touchDown.delete(control);
    }
  },
  onStickChange: (x, y, active) => {
    sound.unlock();
    stickInput.x = x;
    stickInput.y = y;
    stickInput.active = active;
    if (active && state.phase === "playing") hud.fadeControlsHint();
  },
});

const unsubLocale = subscribeLocaleChange((nextLocale) => {
  applyLocale(nextLocale);
});

function applyLocale(next: Locale): void {
  hud.setLocale(next);
  const pier = layout.piers[state.activePierIndex] ?? layout.piers[0]!;
  hud.sync(state, pier);
}

// ============================================================================
// GAMEPLAY LIFECYCLE ACTIONS
// ============================================================================
function resetRun(seed = state.seed, autoPlay = false, mode = state.mode): void {
  const best = state.bestScore;
  const camMode = state.cameraMode;
  keepShowcaseTrails = false;
  Object.assign(state, createInitialState(seed, mode));
  state.bestScore = best;
  state.cameraMode = camMode;
  state.phase = autoPlay ? "playing" : "menu";
  course.reset();
  const activePier = layout.piers[state.activePierIndex]!;
  course.setActivePier(activePier, skyRenderer.fx);
  skiff.resetVisuals(skyRenderer.fx);
  skiff.applyPresentationPose(state.skiffX, state.skiffY, state.skiffZ, state.yaw, state.pitch, state.bank);
  skiffPresentation.reset(captureSkiffPose());
  hud.clearBanner();
  hud.resetHint();
  hud.sync(state, activePier);
}

function startGame(): void {
  sound.unlock();
  sound.playUiClick();
  if (state.phase === "menu" || state.phase === "cleared" || state.phase === "failed") {
    resetRun(state.seed, true, state.mode);
  } else if (state.phase === "paused") {
    state.phase = "playing";
  }
  const activePier = layout.piers[state.activePierIndex]!;
  hud.sync(state, activePier);
}

function restartGame(seed = state.seed, autoPlay = true): void {
  sound.unlock();
  sound.playUiClick();
  resetRun(seed, autoPlay, state.mode);
}

function togglePause(): void {
  sound.unlock();
  sound.playUiClick();
  if (state.phase === "playing") state.phase = "paused";
  else if (state.phase === "paused") state.phase = "playing";
  hud.sync(state, layout.piers[state.activePierIndex]!);
}

function toggleCameraMode(): void {
  sound.unlock();
  sound.playUiClick();
  state.cameraMode = state.cameraMode === "chase" ? "orbit" : "chase";
  hud.sync(state, layout.piers[state.activePierIndex]!);
}

function setFlightMode(mode: FlightMode): void {
  sound.unlock();
  sound.playUiClick();
  state.mode = mode;
  if (mode === "express" && state.timeRemaining <= 0) {
    state.timeRemaining = EXPRESS_RUN_SECONDS;
  }
  hud.sync(state, layout.piers[state.activePierIndex]!);
}

function applyConfigPatch(patch: Record<string, unknown>): TuningValues {
  const src = patch.values && typeof patch.values === "object" ? (patch.values as Record<string, unknown>) : patch;
  for (const key of ["cruiseSpeed", "turnAgility", "boostPower", "inkWeight", "sunMood"] as const) {
    const raw = src[key];
    if (typeof raw === "number" && Number.isFinite(raw)) {
      tuning[key] = clampTuningValue(key, raw);
    }
  }
  skyRenderer.setTuningVisuals(tuning.inkWeight, tuning.sunMood);
  return { ...tuning };
}

// ============================================================================
// COLLISION DEFLECTION (REAL SOLID LANDMARKS — ZERO GHOST CLIPPING!)
// ============================================================================
function resolveCollisions(): boolean {
  const shipR = 2.5;
  let bumped = false;

  for (const col of layout.cylinders as readonly CylinderCollider[]) {
    if (state.skiffY < col.yMin - shipR || state.skiffY > col.yMax + shipR) continue;
    const dx = state.skiffX - col.x;
    const dz = state.skiffZ - col.z;
    const dist = Math.hypot(dx, dz);
    const minDist = col.radius + shipR;
    if (dist < minDist) {
      const nx = dist > 0.001 ? dx / dist : 1;
      const nz = dist > 0.001 ? dz / dist : 0;
      state.skiffX = col.x + nx * minDist;
      state.skiffZ = col.z + nz * minDist;
      const vn = state.vx * nx + state.vz * nz;
      if (vn < 0) {
        state.vx -= nx * vn * 1.45;
        state.vz -= nz * vn * 1.45;
      }
      state.vx += nx * 5.5;
      state.vz += nz * 5.5;
      bumped = true;
    }
  }

  for (const box of layout.boxes as readonly BoxCollider[]) {
    const cy = Math.cos(-box.yaw);
    const sy = Math.sin(-box.yaw);
    const rx = state.skiffX - box.x;
    const ry = state.skiffY - box.y;
    const rz = state.skiffZ - box.z;
    const lx = rx * cy - rz * sy;
    const lz = rx * sy + rz * cy;
    const ex = box.hx + shipR;
    const ey = box.hy + shipR;
    const ez = box.hz + shipR;
    if (Math.abs(lx) < ex && Math.abs(ry) < ey && Math.abs(lz) < ez) {
      const penX = ex - Math.abs(lx);
      const penY = ey - Math.abs(ry);
      const penZ = ez - Math.abs(lz);
      if (penY <= penX && penY <= penZ) {
        state.skiffY += ry >= 0 ? penY : -penY;
        state.vy = ry >= 0 ? Math.max(4, Math.abs(state.vy) * 0.5) : Math.min(-3, -Math.abs(state.vy) * 0.5);
      } else if (penX <= penZ) {
        const pushLx = lx >= 0 ? penX : -penX;
        const wx = pushLx * Math.cos(box.yaw);
        const wz = pushLx * Math.sin(box.yaw);
        state.skiffX += wx;
        state.skiffZ += wz;
        const len = Math.max(0.01, Math.hypot(wx, wz));
        state.vx += (wx / len) * 6;
        state.vz += (wz / len) * 6;
      } else {
        const pushLz = lz >= 0 ? penZ : -penZ;
        const wx = -pushLz * Math.sin(box.yaw);
        const wz = pushLz * Math.cos(box.yaw);
        state.skiffX += wx;
        state.skiffZ += wz;
        const len = Math.max(0.01, Math.hypot(wx, wz));
        state.vx += (wx / len) * 6;
        state.vz += (wz / len) * 6;
      }
      bumped = true;
    }
  }

  if (state.skiffY < -11) {
    state.skiffY = -11;
    state.vy = Math.max(state.vy, 5.5);
  } else if (state.skiffY > 102) {
    state.skiffY = 102;
    state.vy = Math.min(state.vy, -3.0);
  }
  const harborDist = Math.hypot(state.skiffX, state.skiffZ);
  if (harborDist > 142) {
    const pull = (harborDist - 142) * 0.45;
    state.skiffX -= (state.skiffX / harborDist) * pull;
    state.skiffZ -= (state.skiffZ / harborDist) * pull;
  }

  return bumped;
}

// ============================================================================
// CORE SIMULATION STEP
// ============================================================================
function onParcelTouchdown(deliveredPierIdx: number): void {
  const pier = layout.piers[deliveredPierIdx] ?? layout.piers[0]!;
  const pierKey = pier.nameKey;

  state.deliveries++;
  state.deliverFlash = 1.0;
  state.boostCharge = 1.0;
  sound.playDeliveryFireworks();

  if (state.mode === "express") {
    const pts = 500 * state.combo;
    const bonusSec = 10;
    state.score += pts;
    state.bestScore = Math.max(state.bestScore, state.score);
    state.timeRemaining = Math.min(120, state.timeRemaining + bonusSec);
    state.comboTimer = Math.max(state.comboTimer, 9.0);
    hud.showBanner((s) => s.bannerDelivery(s.piers[pierKey], pts, bonusSec), 2500);
  } else {
    state.score += 500 * state.combo;
    hud.showBanner((s) => s.bannerScenicDelivery(s.piers[pierKey]), 2400);
  }

  const nextOrder = [2, 3, 4, 0, 1];
  state.activePierIndex = nextOrder[deliveredPierIdx % nextOrder.length]!;
  course.setActivePier(layout.piers[state.activePierIndex]!, skyRenderer.fx);
}

function stepSimulation(dt: number, input: FlightInput): void {
  state.worldTime += dt;
  state.bumpFlash = Math.max(0, state.bumpFlash - dt * 2.5);
  state.deliverFlash = Math.max(0, state.deliverFlash - dt * 1.8);
  state.parcelReload = Math.max(0, state.parcelReload - dt);

  if (state.phase === "menu") {
    // Heroic 3/4 front-side showcase pose: soaring gracefully out of the Grand Sun-Arch bathed in sunlight!
    state.skiffX = 3.2 + Math.sin(state.worldTime * 0.55) * 0.65;
    state.skiffY = 12.2 + Math.sin(state.worldTime * 1.3) * 0.34;
    state.skiffZ = 10.5 + Math.cos(state.worldTime * 0.48) * 0.4;
    state.yaw = 2.55 + Math.sin(state.worldTime * 0.42) * 0.05; // Facing 3/4 forward-right toward viewer!
    state.pitch = 0.09 + Math.sin(state.worldTime * 1.05) * 0.025;
    state.bank = 0.24 + Math.cos(state.worldTime * 0.55) * 0.05;
    state.speed = 18;
    state.isBoosting = false;
    skiff.update(dt, state, 0, skyRenderer.fx, onParcelTouchdown, true);
    skyRenderer.fx.seedShowcaseContrails(skiff.position, skiff.getOrientationQuat(), 0.58);
    skyRenderer.fx.update(dt, state.worldTime);
    return;
  }

  if (state.phase !== "playing") {
    skiff.update(dt, state, 0, skyRenderer.fx, onParcelTouchdown, keepShowcaseTrails);
    skyRenderer.fx.update(dt, state.worldTime);
    return;
  }

  state.tick++;
  state.simTime += dt;

  if (state.mode === "express") {
    state.timeRemaining = Math.max(0, state.timeRemaining - dt);
    if (state.timeRemaining <= 0) {
      state.phase = "cleared";
      state.bestScore = Math.max(state.bestScore, state.score);
      sound.playDeliveryFireworks();
      hud.sync(state, layout.piers[state.activePierIndex]!);
      return;
    }
  }

  if (state.combo > 1) {
    state.comboTimer -= dt;
    if (state.comboTimer <= 0) {
      state.combo = 1;
      state.comboTimer = 0;
    }
  }

  const wantsBoost = input.boost && state.boostCharge > 0.05;
  if (wantsBoost && !state.isBoosting) {
    sound.playBoost();
  }
  state.isBoosting = wantsBoost;
  if (state.isBoosting) {
    state.boostCharge = Math.max(0, state.boostCharge - dt * 0.36);
  } else {
    state.boostCharge = Math.min(1, state.boostCharge + dt * 0.12);
  }

  const yawRate = 1.55 * tuning.turnAgility;
  state.yaw += input.steer * yawRate * dt;
  const targetBank = input.steer * 0.52;
  state.bank = THREE.MathUtils.lerp(state.bank, targetBank, 1 - Math.exp(-8.5 * dt));

  const targetPitch = THREE.MathUtils.clamp(input.climb * 0.42 + (state.inThermal ? 0.14 : 0), -0.48, 0.52);
  state.pitch = THREE.MathUtils.lerp(state.pitch, targetPitch, 1 - Math.exp(-7.0 * dt));

  const baseCruise = tuning.cruiseSpeed;
  const targetSpeed =
    input.throttle > 0.05
      ? baseCruise * (state.isBoosting ? tuning.boostPower : 1.0)
      : input.throttle < -0.05
        ? Math.max(3.5, baseCruise * 0.22)
        : state.isBoosting
          ? baseCruise * tuning.boostPower * 0.92
          : baseCruise * 0.54;

  const fxDir = -Math.sin(state.yaw);
  const fzDir = -Math.cos(state.yaw);
  const desiredVx = fxDir * targetSpeed;
  const desiredVz = fzDir * targetSpeed;
  const desiredVy = input.climb * 15.5 + (state.inThermal ? 16.5 : 0);

  const response = 1 - Math.exp(-5.4 * dt);
  state.vx = THREE.MathUtils.lerp(state.vx, desiredVx, response);
  state.vz = THREE.MathUtils.lerp(state.vz, desiredVz, response);
  state.vy = THREE.MathUtils.lerp(state.vy, desiredVy, 1 - Math.exp(-4.8 * dt));

  state.skiffX += state.vx * dt;
  state.skiffY += state.vy * dt;
  state.skiffZ += state.vz * dt;

  const bumped = resolveCollisions();
  if (bumped && state.bumpFlash <= 0.1) {
    state.bumpFlash = 1.0;
    sound.playBump();
    hud.showBanner((s) => s.bannerBump, 1400);
  }

  state.speed = Math.hypot(state.vx, state.vy, state.vz);

  const activePier = layout.piers[state.activePierIndex]!;
  const horizPierDist = Math.hypot(state.skiffX - activePier.x, state.skiffZ - activePier.z);
  const altAbovePier = state.skiffY - activePier.y;
  state.distanceToPier = Math.hypot(horizPierDist, Math.max(0, altAbovePier - 6));
  state.inDropZone = horizPierDist <= 22 && altAbovePier >= -2 && altAbovePier <= 36;

  const events = course.update(dt, state.skiffX, state.skiffY, state.skiffZ, state.inDropZone, skyRenderer.fx);
  if (events.ringPassed) {
    state.ringsThreaded++;
    state.combo = Math.min(5, state.combo + 1);
    state.maxCombo = Math.max(state.maxCombo, state.combo);
    state.comboTimer = 8.5;
    state.boostCharge = Math.min(1, state.boostCharge + 0.45);
    const pts = 150 * state.combo;
    const comboNow = state.combo;
    state.score += pts;
    state.bestScore = Math.max(state.bestScore, state.score);
    sound.playGearRing(comboNow);
    hud.showBanner((s) => s.bannerGearRing(comboNow, pts), 1850);
  }

  if (events.thermalActive) {
    if (!state.inThermal) {
      sound.playThermal();
      hud.showBanner((s) => s.bannerThermal, 1600);
    }
    state.inThermal = true;
    state.boostCharge = Math.min(1, state.boostCharge + dt * 0.34);
  } else {
    state.inThermal = false;
  }

  if (input.drop) {
    let targetPier = activePier;
    let targetIdx = state.activePierIndex;
    let canDrop = horizPierDist <= 28 && altAbovePier >= -2 && altAbovePier <= 40;
    if (!canDrop && state.mode === "scenic") {
      for (let i = 0; i < layout.piers.length; i++) {
        const p = layout.piers[i]!;
        if (Math.hypot(state.skiffX - p.x, state.skiffZ - p.z) <= 26) {
          targetPier = p;
          targetIdx = i;
          canDrop = true;
          break;
        }
      }
    }
    if (canDrop) {
      state.activePierIndex = targetIdx;
      if (skiff.launchParcel(state, targetPier)) {
        sound.playParcelDrop();
      }
    }
  }

  skiff.update(dt, state, input.steer, skyRenderer.fx, onParcelTouchdown, keepShowcaseTrails);
  skyRenderer.fx.update(dt, state.worldTime);
}

// ============================================================================
// CINEMATIC CAMERA CONTROLLER (HEROIC 3/4 MENU VISTA / CHASE / SCENIC ORBIT)
// ============================================================================
const camPosSmooth = new THREE.Vector3(14, 11.5, 25);
const camTargetSmooth = new THREE.Vector3(-2, 16.5, -18);
const desiredCamPos = new THREE.Vector3();
const desiredCamTarget = new THREE.Vector3();

function updateCamera(dt: number, snap = false, pose: SkiffPresentationPose = captureSkiffPose()): void {
  if (showcaseOverride) {
    skyRenderer.camera.position.copy(showcaseOverride.pos);
    skyRenderer.camera.lookAt(showcaseOverride.target);
    skyRenderer.camera.fov = 55;
    skyRenderer.camera.updateProjectionMatrix();
    return;
  }

  if (state.phase === "menu") {
    // Rule-of-thirds heroic low-angle diagonal vista: Skiff sweeping 3/4 front-right out of the Grand Sun-Arch,
    // framed by giant crimson/brass gears, hanging lantern, gliding tram & towering multi-layer sky-city behind!
    const sway = Math.sin(pose.worldTime * 0.22);
    desiredCamPos.set(13.2 + sway * 1.5, 10.6 + Math.cos(pose.worldTime * 0.18) * 0.6, 23.8);
    desiredCamTarget.set(-2.2, 16.2, -16);
    if (snap) {
      camPosSmooth.copy(desiredCamPos);
      camTargetSmooth.copy(desiredCamTarget);
    } else {
      const f = 1 - Math.exp(-3.5 * dt);
      camPosSmooth.lerp(desiredCamPos, f);
      camTargetSmooth.lerp(desiredCamTarget, f);
    }
    skyRenderer.camera.position.copy(camPosSmooth);
    skyRenderer.camera.lookAt(camTargetSmooth);
    skyRenderer.camera.fov = THREE.MathUtils.lerp(skyRenderer.camera.fov, 55, 1 - Math.exp(-5 * dt));
    skyRenderer.camera.updateProjectionMatrix();
    return;
  }

  const fxDir = -Math.sin(pose.yaw);
  const fzDir = -Math.cos(pose.yaw);

  if (state.cameraMode === "orbit") {
    if (!isPointerDragging) orbitYawOffset += dt * 0.18;
    const dist = 34;
    desiredCamPos.set(
      pose.x + Math.sin(pose.yaw + orbitYawOffset) * Math.cos(orbitPitchOffset) * dist,
      pose.y + Math.sin(orbitPitchOffset) * dist + 4,
      pose.z + Math.cos(pose.yaw + orbitYawOffset) * Math.cos(orbitPitchOffset) * dist,
    );
    desiredCamTarget.set(pose.x, pose.y + 1.5, pose.z);
  } else {
    const chaseDist = state.isBoosting ? 12.6 : 11.2;
    const chaseHeight = 4.0 - pose.pitch * 2.4;
    desiredCamPos.set(
      pose.x - fxDir * chaseDist - Math.sin(pose.bank) * 1.4,
      pose.y + chaseHeight,
      pose.z - fzDir * chaseDist,
    );
    desiredCamTarget.set(
      pose.x + fxDir * 16,
      pose.y + 1.5 + pose.pitch * 6.0,
      pose.z + fzDir * 16,
    );
  }

  const smoothPos = snap ? 1 : 1 - Math.exp(-6.5 * dt);
  const smoothLook = snap ? 1 : 1 - Math.exp(-9.0 * dt);
  camPosSmooth.lerp(desiredCamPos, smoothPos);
  camTargetSmooth.lerp(desiredCamTarget, smoothLook);
  skyRenderer.camera.position.copy(camPosSmooth);
  skyRenderer.camera.lookAt(camTargetSmooth);

  const targetFov = state.isBoosting ? 67 : 57;
  skyRenderer.camera.fov = THREE.MathUtils.lerp(skyRenderer.camera.fov, targetFov, snap ? 1 : 1 - Math.exp(-6.5 * dt));
  skyRenderer.camera.updateProjectionMatrix();
}

// ============================================================================
// KEYBOARD & POINTER LISTENERS
// ============================================================================
window.addEventListener("keydown", (ev) => {
  if (ev.metaKey || ev.ctrlKey) return;
  const code = ev.code;
  if (code === "Space" || code.startsWith("Arrow")) ev.preventDefault();
  sound.unlock();
  if (!ev.repeat) {
    if (code === "KeyC" && state.phase === "playing") toggleCameraMode();
    else if (code === "KeyM") sound.toggleMute();
    else if ((code === "KeyP" || code === "Escape") && (state.phase === "playing" || state.phase === "paused")) {
      togglePause();
    } else if (code === "Space" && state.phase === "playing") {
      dropQueued = true;
    } else if (code === "Enter" && state.phase === "menu") {
      startGame();
    }
  }
  if (["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "KeyQ", "KeyE"].includes(code)) {
    if (state.phase === "playing") hud.fadeControlsHint();
  }
  keysDown.add(code);
});

window.addEventListener("keyup", (ev) => {
  keysDown.delete(ev.code);
});

window.addEventListener("blur", () => {
  clearAllInputs();
});

canvas.addEventListener("pointerdown", (ev) => {
  sound.unlock();
  if (state.cameraMode === "orbit") {
    isPointerDragging = true;
    lastPointerX = ev.clientX;
    lastPointerY = ev.clientY;
    canvas.setPointerCapture(ev.pointerId);
  }
});

canvas.addEventListener("pointermove", (ev) => {
  if (!isPointerDragging) return;
  const dx = ev.clientX - lastPointerX;
  const dy = ev.clientY - lastPointerY;
  lastPointerX = ev.clientX;
  lastPointerY = ev.clientY;
  orbitYawOffset -= dx * 0.006;
  orbitPitchOffset = THREE.MathUtils.clamp(orbitPitchOffset + dy * 0.005, 0.06, 1.15);
});

canvas.addEventListener("pointerup", () => {
  isPointerDragging = false;
});

window.addEventListener("resize", () => {
  skyRenderer.resize(window.innerWidth, window.innerHeight);
});

// ============================================================================
// PROJECTION OBJECTS + DORMANT PREVIEW BRIDGE + window.__PRESSMAKE__ HOOK
// ============================================================================
const tmpProj = new THREE.Vector3();

function projectWorldBox(id: string, kind: string, label: string, x: number, y: number, z: number, radius: number): ProjectedObjectRef {
  tmpProj.set(x, y, z).project(skyRenderer.camera);
  const nx = (tmpProj.x + 1) * 0.5;
  const ny = (1 - tmpProj.y) * 0.5;
  const dist = Math.max(8, skyRenderer.camera.position.distanceTo(new THREE.Vector3(x, y, z)));
  const size = THREE.MathUtils.clamp((radius / dist) * 0.9, 0.04, 0.34);
  return {
    objectId: id,
    kind,
    label,
    screenBounds: {
      x: THREE.MathUtils.clamp(nx - size * 0.5, 0, 1),
      y: THREE.MathUtils.clamp(ny - size * 0.5, 0, 1),
      w: size,
      h: size,
    },
  };
}

function projectObjects(): ProjectedObjectRef[] {
  const activePier = layout.piers[state.activePierIndex]!;
  return [
    projectWorldBox("brass-sky-skiff", "player", "Brass Sky-Skiff", state.skiffX, state.skiffY, state.skiffZ, 3.2),
    projectWorldBox("grand-sun-arch", "landmark", "Grand Sun-Arch", 0, 16, -14, 18),
    projectWorldBox("astrolabe-observatory", "landmark", "Astrolabe Observatory", -58, 56, -52, 16),
    projectWorldBox("aqueduct-market", "landmark", "Hanging Aqueduct", 56, 14, 18, 16),
    projectWorldBox("airship-drydock", "landmark", "Airship Drydock", -52, 22, 46, 16),
    projectWorldBox(activePier.id, "goal", activePier.nameKey, activePier.x, activePier.y + 4, activePier.z, 10),
  ];
}

function getMetrics(): GameMetrics {
  const audioTel = sound.getTelemetry();
  return {
    playerX: Math.round(state.skiffX * 100) / 100,
    playerY: Math.round(state.skiffY * 100) / 100,
    playerZ: Math.round(state.skiffZ * 100) / 100,
    speed: Math.round(state.speed * 100) / 100,
    score: state.score,
    deliveries: state.deliveries,
    ringsThreaded: state.ringsThreaded,
    combo: state.combo,
    boostCharge: Math.round(state.boostCharge * 1000) / 1000,
    timeRemaining: Math.round(state.timeRemaining * 10) / 10,
    inDropZone: state.inDropZone,
    mode: state.mode,
    cameraMode: state.cameraMode,
    ...audioTel,
  };
}

function getSnapshot() {
  return {
    schemaVersion: 1 as const,
    phase: state.phase,
    seed: state.seed,
    sceneId: state.sceneId,
    tick: state.tick,
    locale: hud.getLocale(),
    tuning: { ...tuning },
    metrics: getMetrics(),
  };
}

let automaticStep = true;
let boostPulse = 0;

function renderOnce(worldTime = state.worldTime): void {
  const activePier = layout.piers[state.activePierIndex]!;
  builder.animateJoints(worldTime);
  const skiffGlowPower = 0.42 + (state.isBoosting ? 0.95 : 0);
  skyRenderer.renderFrame(
    worldTime,
    skiff.position,
    skiffGlowPower,
    new THREE.Vector3(activePier.x, activePier.y, activePier.z),
    boostPulse,
  );
}

const pressmakeHook = {
  schemaVersion: 1 as const,
  isReady: () => true,
  getSnapshot,
  getState: getSnapshot,
  start: () => {
    startGame();
    return getSnapshot();
  },
  restart: (seed?: number, autoPlay = true) => {
    restartGame(typeof seed === "number" ? seed : state.seed, autoPlay);
    return getSnapshot();
  },
  reset: () => {
    resetRun(state.seed, false, state.mode);
    return getSnapshot();
  },
  setAutomaticStep: (enabled: boolean) => {
    automaticStep = Boolean(enabled);
  },
  step: (ticks = 1, input?: Partial<FlightInput>) => {
    const count = Number.isFinite(ticks) ? Math.max(0, Math.min(3600, Math.floor(ticks))) : 0;
    const prev = scriptedInput;
    if (input) scriptedInput = input;
    for (let i = 0; i < count; i++) {
      stepSimulation(FIXED_DT, readLiveInput());
      skiffPresentation.capture(captureSkiffPose());
      sound.update(FIXED_DT, state.speed, state.isBoosting, state.inThermal, state.phase === "playing");
    }
    scriptedInput = prev;
    skiffPresentation.reset(captureSkiffPose());
    updateCamera(FIXED_DT, true);
    hud.sync(state, layout.piers[state.activePierIndex]!);
    renderOnce();
    return getSnapshot();
  },
  applyConfigPatch: (patch: Record<string, unknown>) => {
    const next = applyConfigPatch(patch);
    renderOnce();
    return next;
  },
  setConfig: (next: Record<string, unknown>) => {
    const applied = applyConfigPatch(next);
    renderOnce();
    return applied;
  },
  setLocale: (raw: unknown) => {
    const loc = normalizeLocale(raw);
    if (loc) applyLocale(loc);
    return hud.getLocale();
  },
  getLocale: () => hud.getLocale(),
  setMode: (mode: FlightMode) => {
    setFlightMode(mode);
    return state.mode;
  },
  setCameraMode: (mode: CameraMode) => {
    state.cameraMode = mode;
    updateCamera(FIXED_DT, true);
    hud.sync(state, layout.piers[state.activePierIndex]!);
    renderOnce();
    return state.cameraMode;
  },
  setShowcaseCamera: (pos: [number, number, number] | null, target?: [number, number, number]) => {
    if (!pos || !target) {
      showcaseOverride = null;
      keepShowcaseTrails = false;
    } else {
      showcaseOverride = {
        pos: new THREE.Vector3(pos[0], pos[1], pos[2]),
        target: new THREE.Vector3(target[0], target[1], target[2]),
      };
    }
    updateCamera(FIXED_DT, true);
    renderOnce();
  },
  setSkiffPose: (x: number, y: number, z: number, yaw = 0, pitch = 0, bank = 0, seedContrails = false) => {
    state.skiffX = x;
    state.skiffY = y;
    state.skiffZ = z;
    state.yaw = yaw;
    state.pitch = pitch;
    state.bank = bank;
    keepShowcaseTrails = seedContrails;
    skiff.update(FIXED_DT, state, 0, skyRenderer.fx, onParcelTouchdown, seedContrails);
    skiffPresentation.reset(captureSkiffPose());
    if (seedContrails) {
      skyRenderer.fx.seedShowcaseContrails(skiff.position, skiff.getOrientationQuat(), 0.72);
    }
    updateCamera(FIXED_DT, true);
    renderOnce();
  },
  clearFireworks: () => {
    skyRenderer.fx.clearFireworks();
    renderOnce();
  },
  getProjectionObjects: projectObjects,
};

(window as Window & { __PRESSMAKE__?: typeof pressmakeHook }).__PRESSMAKE__ = pressmakeHook;

const cleanupBridge = initDormantPreviewBridge({
  getRun: () => state,
  getTuning: () => ({ ...tuning }),
  applyTuningPatch: (patch) => {
    applyConfigPatch(patch as Record<string, unknown>);
  },
  specs: configData.specs as readonly TuningSpecLike[],
  isReady: () => true,
  projectObjects,
  clearInputs: clearAllInputs,
  suspendAudio: () => sound.suspend(),
  restartRun: (seed, autoPlay) => restartGame(seed ?? state.seed, autoPlay ?? true),
  enterCleanCover: () => {
    hud.setCleanCover(true);
    renderOnce();
  },
  restoreCleanCover: () => {
    hud.setCleanCover(false);
    renderOnce();
  },
});

// ============================================================================
// MAIN RAF LOOP WITH ADAPTIVE RESOLUTION HYGIENE
// ============================================================================
skyRenderer.resize(window.innerWidth, window.innerHeight);
updateCamera(FIXED_DT, true);
hud.sync(state, layout.piers[state.activePierIndex]!);
renderOnce();

let lastMs = 0;
let accum = 0;
let fpsFrames = 0;
let fpsElapsed = 0;
let rafId = 0;

function frame(nowMs: number): void {
  const dt = lastMs > 0 ? Math.min(0.06, (nowMs - lastMs) / 1000) : FIXED_DT;
  lastMs = nowMs;

  if (automaticStep) {
    accum += dt;
    while (accum >= FIXED_DT) {
      stepSimulation(FIXED_DT, readLiveInput());
      skiffPresentation.capture(captureSkiffPose());
      accum -= FIXED_DT;
    }
    const pose = skiffPresentation.sample(accum, FIXED_DT);
    skiff.applyPresentationPose(pose.x, pose.y, pose.z, pose.yaw, pose.pitch, pose.bank);
    boostPulse = THREE.MathUtils.lerp(boostPulse, state.isBoosting ? 1 : 0, 1 - Math.exp(-7 * dt));
    sound.update(dt, state.speed, state.isBoosting, state.inThermal, state.phase === "playing");
    updateCamera(dt, false, pose);
    hud.sync(state, layout.piers[state.activePierIndex]!);
    renderOnce(pose.worldTime);
  } else {
    renderOnce();
  }

  fpsFrames++;
  fpsElapsed += dt;
  if (fpsElapsed >= 2.5) {
    const fps = fpsFrames / fpsElapsed;
    const curDensity = skyRenderer.getDensity();
    if (fps < 36 && curDensity > 0.72) {
      skyRenderer.setDensity(curDensity - 0.1, window.innerWidth, window.innerHeight);
    } else if (fps > 54 && curDensity < 1.0) {
      skyRenderer.setDensity(curDensity + 0.06, window.innerWidth, window.innerHeight);
    }
    fpsFrames = 0;
    fpsElapsed = 0;
  }

  rafId = requestAnimationFrame(frame);
}

rafId = requestAnimationFrame(frame);

window.addEventListener("pagehide", () => {
  cancelAnimationFrame(rafId);
  cleanupBridge();
  unsubLocale();
  sound.suspend();
  skyRenderer.dispose();
});
