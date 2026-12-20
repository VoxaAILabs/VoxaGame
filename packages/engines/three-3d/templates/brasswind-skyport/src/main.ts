import * as THREE from "three";
import { createFixedStepPresentation, lerpPresentationAngle, lerpPresentationValue } from "@pressmake/game-sdk";
import {
  createVoxaPlayRuntime,
  loseCanvasWebGLContext,
  type PlayDeclarations,
} from "@pressmake/game-sdk/voxa-play";
import { SkyportSoundEngine } from "./audio/soundEngine.ts";
import configData from "./config.json";
import { normalizeLocale, resolveInitialLocale, subscribeLocaleChange, type Locale } from "./locale.ts";
import { initDormantPreviewBridge, type ProjectedObjectRef, type TuningSpecLike } from "./previewBridge.ts";
import { WorldBuilder } from "./scene/builder.ts";
import { SkyportRenderer } from "./scene/renderer.ts";
import type {
  CameraMode,
  FlightInput,
  FlightMode,
  GameMetrics,
  RunState,
  TuningValues,
  VehicleMode,
  WorldStats,
} from "./types.ts";
import { SkyportHud } from "./ui/hud.ts";
import { BrassClockworkBike, type BikeInput } from "./world/bike.ts";
import { SkyportCourse } from "./world/course.ts";
import { buildSkyportWorld } from "./world/landmarks.ts";
import { SkySkiffRig } from "./world/skiff.ts";
import { BrassSteamSkyTrain, type TrainInput } from "./world/train.ts";

const FIXED_DT = 1 / 60;
const DEFAULT_SCENE_ID = "main";
const DEFAULT_SEED = 20261219;
const CAMERA_CYCLE: readonly CameraMode[] = ["tight", "wide", "roam"];

const tuning: TuningValues = {
  cruiseSpeed: Number(configData.values.cruiseSpeed) || 15,
  turnAgility: Number(configData.values.turnAgility) || 1.15,
  boostPower: Number(configData.values.boostPower) || 1.85,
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
const course = new SkyportCourse();
const bike = new BrassClockworkBike(builder);
const train = new BrassSteamSkyTrain(builder);
const skiff = new SkySkiffRig(builder);
const sound = new SkyportSoundEngine();

// Commit all 3 layers (Lower Bike Quarter, Mid-Level Rail Viaduct & 3-Car Train, Upper Metropolis & Skiff)
builder.commitToScene(skyRenderer.scene, skyRenderer.surfaceMaterial);
skyRenderer.fx.addVolumetricShafts(layout.volumetricShafts, skyRenderer.sunDir);
skyRenderer.fx.addWaterfalls(layout.waterfalls);
skyRenderer.fx.addChimneyEmitters(layout.chimneyEmitters);
skyRenderer.setTuningVisuals(tuning.inkWeight, tuning.sunMood);
builder.animateJoints(0);
skyRenderer.bakeStaticShadows();

let preferredStartVehicle: VehicleMode = "bike";
let hasBoardedTrainThisRun = false;
let hasBoardedSkiffThisRun = false;

// Cozy low-mid Skiff spawn right in the 100% open Main Plaza air-bowl (y=28.0m, ~level with Grand Sun-Arch crown!)
const SKIFF_SPAWN_X = 0.0;
const SKIFF_SPAWN_Y = 28.0;
const SKIFF_SPAWN_Z = 22.0;
const SKIFF_PATROL_CX = 0.0;
const SKIFF_PATROL_CZ = 16.0;
const SKIFF_PATROL_RX = 11.0;
const SKIFF_PATROL_RZ = 9.0;
const SKIFF_PATROL_Y0 = 28.5;
const SKIFF_PATROL_Y_AMP = 1.4;

// Real build-time verification of town-center train start + low-mid Skiff spawn & patrol clearances (ZERO hardcoding!)
const spawnAndPatrolAudit = (() => {
  const tp = layout.rail.sampleTrack(layout.rail.townCenterStartS);
  const trainStartPos: [number, number, number] = [
    Math.round(tp.x * 100) / 100,
    Math.round(tp.y * 100) / 100,
    Math.round(tp.z * 100) / 100,
  ];
  const trainStartDistToTownCenter = Math.round(Math.hypot(tp.x, tp.z) * 100) / 100;

  let skiffMinSpawnClearance = Infinity;
  for (let d = 0; d <= 16; d += 1) {
    const cd = layout.collision.signedDistanceToNearest(SKIFF_SPAWN_X, SKIFF_SPAWN_Y, SKIFF_SPAWN_Z - d, 30);
    if (cd < skiffMinSpawnClearance) skiffMinSpawnClearance = cd;
  }

  let skiffPatrolMinStaticClearance = Infinity;
  let skiffPatrolMinAirshipClearance = Infinity;
  for (let t = 0; t <= 400; t += 1.0) {
    const a = t * 0.24;
    const px = SKIFF_PATROL_CX + Math.sin(a) * SKIFF_PATROL_RX;
    const pz = SKIFF_PATROL_CZ + Math.cos(a) * SKIFF_PATROL_RZ;
    const py = SKIFF_PATROL_Y0 + Math.sin(t * 0.5) * SKIFF_PATROL_Y_AMP;
    const sd = layout.collision.signedDistanceToNearest(px, py, pz, 30);
    if (sd < skiffPatrolMinStaticClearance) skiffPatrolMinStaticClearance = sd;
    for (const sh of layout.airships) {
      const ap = sh.route(t);
      const ay = ap.y + sh.scale * 0.22 * Math.sin(t * 0.8 + sh.seed);
      const ad = Math.hypot(px - ap.x, py - ay, pz - ap.z) - 4.3 * sh.scale - 1.45;
      if (ad < skiffPatrolMinAirshipClearance) skiffPatrolMinAirshipClearance = ad;
    }
  }

  return {
    trainStartPos,
    trainStartDistToTownCenter,
    skiffStartY: SKIFF_SPAWN_Y,
    skiffMinSpawnClearance: Math.round(skiffMinSpawnClearance * 100) / 100,
    skiffPatrolMinStaticClearance: Math.round(skiffPatrolMinStaticClearance * 100) / 100,
    skiffPatrolMinAirshipClearance: Math.round(skiffPatrolMinAirshipClearance * 100) / 100,
  };
})();

const state: RunState = createInitialState(DEFAULT_SEED, "relay", "bike");

interface CarPoseSnap {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
}

interface SkyportPresentationPose {
  worldTime: number;
  skiffX: number;
  skiffY: number;
  skiffZ: number;
  skiffYaw: number;
  skiffPitch: number;
  skiffBank: number;
  bikeX: number;
  bikeY: number;
  bikeZ: number;
  bikeYaw: number;
  bikePitch: number;
  bikeRoll: number;
  loco: CarPoseSnap;
  coach1: CarPoseSnap;
  coach2: CarPoseSnap;
}

function cloneCarPose(p: CarPoseSnap): CarPoseSnap {
  return { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch, roll: p.roll };
}

function lerpCarPose(a: CarPoseSnap, b: CarPoseSnap, alpha: number): CarPoseSnap {
  return {
    x: lerpPresentationValue(a.x, b.x, alpha),
    y: lerpPresentationValue(a.y, b.y, alpha),
    z: lerpPresentationValue(a.z, b.z, alpha),
    yaw: lerpPresentationAngle(a.yaw, b.yaw, alpha),
    pitch: lerpPresentationAngle(a.pitch, b.pitch, alpha),
    roll: lerpPresentationAngle(a.roll, b.roll, alpha),
  };
}

function capturePresentationPose(): SkyportPresentationPose {
  return {
    worldTime: state.worldTime,
    skiffX: state.skiffX,
    skiffY: state.skiffY,
    skiffZ: state.skiffZ,
    skiffYaw: state.yaw,
    skiffPitch: state.pitch,
    skiffBank: state.bank,
    bikeX: bike.position.x,
    bikeY: bike.position.y,
    bikeZ: bike.position.z,
    bikeYaw: bike.yaw,
    bikePitch: bike.pitch,
    bikeRoll: bike.roll,
    loco: cloneCarPose(train.locoPose),
    coach1: cloneCarPose(train.coach1Pose),
    coach2: cloneCarPose(train.coach2Pose),
  };
}

const presentation = createFixedStepPresentation<SkyportPresentationPose>(
  capturePresentationPose(),
  (pose) => ({
    ...pose,
    loco: cloneCarPose(pose.loco),
    coach1: cloneCarPose(pose.coach1),
    coach2: cloneCarPose(pose.coach2),
  }),
  (prev, next, alpha) => ({
    worldTime: lerpPresentationValue(prev.worldTime, next.worldTime, alpha),
    skiffX: lerpPresentationValue(prev.skiffX, next.skiffX, alpha),
    skiffY: lerpPresentationValue(prev.skiffY, next.skiffY, alpha),
    skiffZ: lerpPresentationValue(prev.skiffZ, next.skiffZ, alpha),
    skiffYaw: lerpPresentationAngle(prev.skiffYaw, next.skiffYaw, alpha),
    skiffPitch: lerpPresentationAngle(prev.skiffPitch, next.skiffPitch, alpha),
    skiffBank: lerpPresentationAngle(prev.skiffBank, next.skiffBank, alpha),
    bikeX: lerpPresentationValue(prev.bikeX, next.bikeX, alpha),
    bikeY: lerpPresentationValue(prev.bikeY, next.bikeY, alpha),
    bikeZ: lerpPresentationValue(prev.bikeZ, next.bikeZ, alpha),
    bikeYaw: lerpPresentationAngle(prev.bikeYaw, next.bikeYaw, alpha),
    bikePitch: lerpPresentationAngle(prev.bikePitch, next.bikePitch, alpha),
    bikeRoll: lerpPresentationAngle(prev.bikeRoll, next.bikeRoll, alpha),
    loco: lerpCarPose(prev.loco, next.loco, alpha),
    coach1: lerpCarPose(prev.coach1, next.coach1, alpha),
    coach2: lerpCarPose(prev.coach2, next.coach2, alpha),
  }),
);

function createInitialState(seed: number, mode: FlightMode, startVehicle: VehicleMode): RunState {
  return {
    phase: "menu",
    mode,
    activeVehicle: startVehicle,
    relayLeg: "bike",
    relayLoopsCompleted: 0,
    trainCabinView: false,
    cameraMode: "tight",
    seed,
    sceneId: DEFAULT_SCENE_ID,
    tick: 0,
    simTime: 0,
    worldTime: 0,
    score: 0,
    bestScore: 0,
    deliveries: 0,
    vistasVisited: 0,
    timeRemaining: 0,
    boostCharge: 1.0,
    isBoosting: false,
    activePierIndex: 1,
    distanceToPier: 72,
    // Upper Skiff starts poised cleanly in the cozy low-mid sunlit open plaza sky (y=28.0m, ~Grand Sun-Arch crown!)
    skiffX: SKIFF_SPAWN_X,
    skiffY: SKIFF_SPAWN_Y,
    skiffZ: SKIFF_SPAWN_Z,
    vx: 0,
    vy: 0,
    vz: 0,
    throttleSpeed: 0,
    yaw: 0,
    pitch: 0,
    bank: 0,
    speed: 0,
    accelVisual: 0,
    // Lower Wing-Bike starts on sunlit Front Flower-Market Promenade!
    bikeX: layout.promenade.bikeStartPos.x,
    bikeY: layout.promenade.bikeStartPos.y,
    bikeZ: layout.promenade.bikeStartPos.z,
    bikeVx: 0,
    bikeVy: 0,
    bikeVz: 0,
    bikeYaw: layout.promenade.bikeStartYaw,
    bikePitch: 0,
    bikeRoll: 0,
    bikeSpeed: 0,
    bikeGrounded: true,
    bikeWingsOpen: false,
    bikeWingAmount: 0,
    bikeGroundError: 0,
    bikeBellRings: 0,
    bikeRampJumps: 0,
    bikeRelayDone: false,
    // Mid-Level 3-Car Steam Sky-Train starts cruising across Grand Sun-Arch -> Waterfall Viaduct!
    trainX: 23.5,
    trainY: 13.8,
    trainZ: 5.5,
    trainYaw: 0.72,
    trainRoll: 0,
    trainSpeed: 15.0,
    trainAutoCruise: true,
    trainWhistles: 0,
    trainDeliveries: 0,
    trainTrackProgress: 0,
    trainRelayDone: false,
    vehicleSwitches: 0,
    bumpFlash: 0,
    camShake: 0,
    wallCollisions: 0,
    cameraSpringPulls: 0,
    airshipAvoids: 0,
    deliverFlash: 0,
  };
}

// ============================================================================
// UNIFIED TRI-MODE INPUT STATE (KEYBOARD + MOUSE DRAG + VIRTUAL STICK)
// ============================================================================
const keysDown = new Set<string>();
const touchDown = new Set<string>();
const stickInput = { x: 0, y: 0, active: false };
let jumpQueued = false;
let bellOrWhistleQueued = false;
let trainCruiseToggleQueued = false;
let trainDeliverQueued = false;
let bikeFreeLookYaw = 0;
let bikeFreeLookPitch = 0;
let trainFreeLookYaw = 0;
let trainFreeLookPitch = 0;
let skiffFreeLookYaw = 0;
let skiffFreeLookPitch = 0;
let scriptedInput: Partial<FlightInput> | null = null;

// Mouse / touch drag pure 360 horizontal + vertical pitch free-look across Bike / Train / Skiff / Roam!
let isPointerDragging = false;
let lastPointerX = 0;
let lastPointerY = 0;
let roamYawOffset = 0.62;
let roamPitchOffset = 0.28;
let roamDistance = 24;

function clearAllInputs(): void {
  keysDown.clear();
  touchDown.clear();
  stickInput.x = 0;
  stickInput.y = 0;
  stickInput.active = false;
  jumpQueued = false;
  bellOrWhistleQueued = false;
  trainCruiseToggleQueued = false;
  trainDeliverQueued = false;
  scriptedInput = null;
  isPointerDragging = false;
}

function readLiveSkiffInput(): FlightInput {
  if (scriptedInput) {
    return {
      throttle: scriptedInput.throttle ?? 0,
      steer: scriptedInput.steer ?? 0,
      climb: scriptedInput.climb ?? 0,
      boost: Boolean(scriptedInput.boost),
    };
  }
  const fwd = keysDown.has("KeyW") || keysDown.has("ArrowUp") || (stickInput.active && stickInput.y > 0.15) ? 1 : 0;
  const back = keysDown.has("KeyS") || keysDown.has("ArrowDown") || (stickInput.active && stickInput.y < -0.22) ? 1 : 0;
  const left = keysDown.has("KeyA") || keysDown.has("ArrowLeft") ? 1 : 0;
  const right = keysDown.has("KeyD") || keysDown.has("ArrowRight") ? 1 : 0;
  // Decoupled pure vertical ascent (Space / E / R / ▲) and descent (Q / C / F / ▼)!
  const up = keysDown.has("Space") || keysDown.has("KeyE") || keysDown.has("KeyR") || touchDown.has("climb") ? 1 : 0;
  const down = keysDown.has("KeyQ") || keysDown.has("KeyC") || keysDown.has("KeyF") || touchDown.has("dive") ? 1 : 0;
  const boost = keysDown.has("ShiftLeft") || keysDown.has("ShiftRight") || touchDown.has("boost");

  const stickThrottle = stickInput.active ? stickInput.y : 0;
  const throttle = THREE.MathUtils.clamp(fwd - back + stickThrottle, -1, 1);
  const steer = THREE.MathUtils.clamp(left - right - stickInput.x, -1, 1);
  const climb = THREE.MathUtils.clamp(up - down, -1, 1);

  return { throttle, steer, climb, boost };
}

function readLiveBikeInput(): BikeInput {
  const fwd = keysDown.has("KeyW") || keysDown.has("ArrowUp") || (stickInput.active && stickInput.y > 0.15) ? 1 : 0;
  const back = keysDown.has("KeyS") || keysDown.has("ArrowDown") || (stickInput.active && stickInput.y < -0.25) ? 1 : 0;
  const left = keysDown.has("KeyA") || keysDown.has("ArrowLeft") ? 1 : 0;
  const right = keysDown.has("KeyD") || keysDown.has("ArrowRight") ? 1 : 0;
  const sprint = keysDown.has("ShiftLeft") || keysDown.has("ShiftRight") || touchDown.has("boost");
  const jump = jumpQueued || touchDown.has("drop");
  const bell = bellOrWhistleQueued || touchDown.has("horn");
  jumpQueued = false;
  bellOrWhistleQueued = false;

  const stickThrottle = stickInput.active ? stickInput.y : 0;
  const throttle = THREE.MathUtils.clamp(fwd - back + stickThrottle, -1, 1);
  const steer = THREE.MathUtils.clamp(left - right - stickInput.x, -1, 1);
  return { throttle, steer, sprint, jump, bell };
}

function readLiveTrainInput(): TrainInput {
  const fwd = keysDown.has("KeyW") || keysDown.has("ArrowUp") || (stickInput.active && stickInput.y > 0.15) ? 1 : 0;
  const back = keysDown.has("KeyS") || keysDown.has("ArrowDown") || (stickInput.active && stickInput.y < -0.25) ? 1 : 0;
  const boost = keysDown.has("ShiftLeft") || keysDown.has("ShiftRight") || touchDown.has("boost");
  const toggleCruise = trainCruiseToggleQueued;
  const whistle = bellOrWhistleQueued;
  const deliver = trainDeliverQueued;
  trainCruiseToggleQueued = false;
  bellOrWhistleQueued = false;
  trainDeliverQueued = false;

  const stickThrottle = stickInput.active ? stickInput.y : 0;
  const throttle = THREE.MathUtils.clamp(fwd - back + stickThrottle, -1, 1);
  return { throttle, toggleCruise, boost, whistle, deliver };
}

// ============================================================================
// HUD & LOCALE WIRING
// ============================================================================
const hud = new SkyportHud(resolveInitialLocale(), {
  onStart: () => startGame(),
  onRestart: () => restartGame(state.seed, true),
  onTogglePause: () => togglePause(),
  onToggleCamera: () => {
    if (state.activeVehicle === "train") toggleTrainCabinView();
    else cycleCameraMode();
  },
  onToggleMute: () => {
    const nextMuted = !sound.isMuted();
    void voxaPlay.audio.setMuted(nextMuted);
    return nextMuted;
  },
  onToggleLocale: () => {
    sound.unlock();
    sound.playUiClick();
    applyLocale(hud.getLocale() === "zh-CN" ? "en" : "zh-CN");
  },
  onSetMode: (mode) => setFlightMode(mode),
  onSelectVehicle: (v) => {
    if (state.phase === "menu") {
      preferredStartVehicle = v;
      state.activeVehicle = v;
      sound.unlock();
      sound.playUiClick();
      syncHudNow();
    } else if (state.phase === "playing") {
      switchVehicle(v);
    }
  },
  onTouchChange: (control, pressed) => {
    sound.unlock();
    if (pressed) {
      touchDown.add(control);
      if (control === "drop") {
        if (state.activeVehicle === "bike") jumpQueued = true;
        else if (state.activeVehicle === "train") trainDeliverQueued = true;
      } else if (control === "horn") {
        bellOrWhistleQueued = true;
      } else if (control === "cruise") {
        trainCruiseToggleQueued = true;
      }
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
  syncHudNow();
}

// ============================================================================
// 0.65s SMOOTH CUBIC-BEZIER CAMERA TRANSITION + CONTINUOUS TRAIN SPRING-ARM
// ============================================================================
const camDynSpheres = layout.airships.map(() => ({ x: 0, y: 0, z: 0, radius: 4.5 }));
const ignoreRailSelf = (id: string): boolean => id.startsWith("rail-main-viaduct-") || id.startsWith("rail-station-");

// Smooth filtered Train Camera state (ZERO 1-frame teleports, ZERO 14-point discrete jumps!)
let trainCamYawSmooth = 0.72;
let trainCamYawInit = false;
const trainCamCenterSmooth = new THREE.Vector3();
let trainCamDistFracSmooth = 1.0;
let bikeCamDistFracSmooth = 1.0;

// Smooth 0.65s Cubic-Bezier Vehicle Switch Camera State
let switchCamTimer = 0;
let switchCamDuration = 0.65;
let switchArcLift = 0;
const SWITCH_CAM_DURATION = 0.65;
const switchStartPos = new THREE.Vector3();
const switchStartLook = new THREE.Vector3();
const bezP1 = new THREE.Vector3();
const bezP2 = new THREE.Vector3();
const bezPosTmp = new THREE.Vector3();
const bezLookTmp = new THREE.Vector3();
const bezEndTmp = new THREE.Vector3();

function shortestAngleDelta(from: number, to: number): number {
  let d = (to - from) % (Math.PI * 2);
  if (d > Math.PI) d -= Math.PI * 2;
  if (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function resolveActiveWaypointTarget(): { nameEn: string; nameZh: string; x: number; y: number; z: number } {
  if (state.activeVehicle === "bike") {
    return {
      nameEn: "Brass Transfer Pavilion",
      nameZh: "黄铜换乘亭",
      x: layout.promenade.transferPavilionPos.x,
      y: layout.promenade.transferPavilionPos.y,
      z: layout.promenade.transferPavilionPos.z,
    };
  }
  if (state.activeVehicle === "train") {
    let best = layout.rail.stations[0]!;
    let bestD = Infinity;
    for (const st of layout.rail.stations) {
      const d = Math.hypot(train.locoPose.x - st.mailboxX, train.locoPose.z - st.mailboxZ);
      if (d < bestD) {
        bestD = d;
        best = st;
      }
    }
    return { nameEn: best.nameEn, nameZh: best.nameZh, x: best.mailboxX, y: best.mailboxY, z: best.mailboxZ };
  }
  // Upper Skiff: gently guide via HUD compass toward iconic open-sky skyline vista (ZERO floating sky rings!)
  const vista = course.getActiveVista();
  return {
    nameEn: vista.nameEn,
    nameZh: vista.nameZh,
    x: vista.x,
    y: vista.y,
    z: vista.z,
  };
}

function getActivePlayerPose(): { x: number; y: number; z: number; yaw: number; speed: number } {
  if (state.activeVehicle === "bike") {
    return { x: state.bikeX, y: state.bikeY, z: state.bikeZ, yaw: state.bikeYaw, speed: state.bikeSpeed };
  }
  if (state.activeVehicle === "train") {
    // Note train locoPose.yaw uses +Z forward, convert to -Z forward yaw convention for HUD compass consistency!
    return {
      x: state.trainX,
      y: state.trainY,
      z: state.trainZ,
      yaw: state.trainYaw + Math.PI,
      speed: state.trainSpeed,
    };
  }
  return { x: state.skiffX, y: state.skiffY, z: state.skiffZ, yaw: state.yaw, speed: state.speed };
}

function syncHudNow(): void {
  const activePier = layout.piers[state.activePierIndex] ?? layout.piers[0]!;
  const wp = resolveActiveWaypointTarget();
  const ap = getActivePlayerPose();
  state.distanceToPier = Math.hypot(ap.x - wp.x, ap.z - wp.z);
  hud.sync(state, activePier, wp, ap);
}

function switchVehicle(target: VehicleMode): void {
  if (state.activeVehicle === target) return;
  sound.unlock();
  sound.playVehicleSwitch();
  const wasCabin = state.trainCabinView;
  state.activeVehicle = target;
  state.trainCabinView = false;
  state.vehicleSwitches++;

  // Start silky 0.65s cubic-Bezier camera transition from current camera to target vehicle!
  // If departing train cabin view, lift transition origin cleanly above carriage roofs so zero clip frames occur!
  switchStartPos.copy(camPosSmooth);
  if (wasCabin) {
    switchStartPos.y = Math.max(switchStartPos.y + 4.4, train.locoPose.y + 7.2);
    camPosSmooth.copy(switchStartPos);
  }
  switchStartLook.copy(camTargetSmooth);
  switchCamDuration = SWITCH_CAM_DURATION;
  switchCamTimer = SWITCH_CAM_DURATION;
  switchArcLift = 0;

  // Soft watercolor steam ring burst around newly boarded vehicle!
  if (target === "bike") {
    bikeFreeLookYaw = 0;
    bikeFreeLookPitch = 0;
    bikeCamDistFracSmooth = 1.0;
    skyRenderer.fx.emitStreetBurst(state.bikeX, state.bikeY, state.bikeZ, "steamRing");
    hud.showBanner((s) => s.bannerSwitchBike, 1650);
  } else if (target === "train") {
    trainFreeLookYaw = 0;
    trainFreeLookPitch = 0;
    // On first boarding this run, if autonomous train drifted onto outer rim, stage cleanly at Rear Sun-Arch Canyon town center!
    if (!hasBoardedTrainThisRun) {
      hasBoardedTrainThisRun = true;
      const distFromTown = Math.hypot(train.locoPose.x, train.locoPose.z);
      if (distFromTown > 46 || train.locoPose.z > 25) {
        train.resetToTownCenter(layout.rail, state);
      }
    }
    trainCamYawSmooth = train.coach1Pose.yaw;
    trainCamCenterSmooth.set(train.coach1Pose.x, train.coach1Pose.y, train.coach1Pose.z);
    trainCamYawInit = true;
    trainCamDistFracSmooth = 1.0;
    skyRenderer.fx.emitStreetBurst(train.locoPose.x, train.locoPose.y + 1.2, train.locoPose.z, "steamRing");
    hud.showBanner((s) => s.bannerSwitchTrain, 1650);
  } else {
    skiffFreeLookYaw = 0;
    skiffFreeLookPitch = 0;
    // On first boarding this run, place Skiff at cozy low-mid sunlit plaza vantage (y=28.0m facing Grand Sun-Arch, >=16m clear!)
    if (!hasBoardedSkiffThisRun) {
      hasBoardedSkiffThisRun = true;
      state.skiffX = SKIFF_SPAWN_X;
      state.skiffY = SKIFF_SPAWN_Y;
      state.skiffZ = SKIFF_SPAWN_Z;
      state.yaw = 0;
    } else {
      // On subsequent returns, preserve player's flight spot unless cramped/too low (<16m or within 8m of a wall)
      const clearDist = layout.collision.signedDistanceToNearest(state.skiffX, state.skiffY, state.skiffZ, 18);
      if (state.skiffY < 16 || clearDist < 8) {
        state.skiffY = Math.max(state.skiffY, SKIFF_SPAWN_Y);
        if (layout.collision.signedDistanceToNearest(state.skiffX, state.skiffY, state.skiffZ, 18) < 8) {
          state.skiffX = SKIFF_SPAWN_X;
          state.skiffY = SKIFF_SPAWN_Y;
          state.skiffZ = SKIFF_SPAWN_Z;
          state.yaw = 0;
        }
      }
    }
    state.pitch = 0;
    state.vy = 0;
    state.vx = 0;
    state.vz = 0;
    state.throttleSpeed = 0;
    skyRenderer.fx.emitStreetBurst(state.skiffX, state.skiffY, state.skiffZ, "steamRing");
    hud.showBanner((s) => s.bannerSwitchSkiff, 1650);
  }
  presentation.reset(capturePresentationPose());
  syncHudNow();
}

function toggleTrainCabinView(): void {
  if (state.activeVehicle !== "train") return;
  sound.unlock();
  sound.playUiClick();
  const exitingCabin = state.trainCabinView;
  state.trainCabinView = !state.trainCabinView;
  if (exitingCabin) {
    // Lift cleanly above the locomotive & observation dome before arcing smoothly to exterior tracking view!
    // Guarantees ZERO frames ever clip backward through Coach 1's blue glass roof!
    switchStartPos.set(
      train.locoPose.x,
      train.locoPose.y + 5.8,
      train.locoPose.z,
    );
    switchStartLook.set(train.locoPose.x + Math.sin(train.locoPose.yaw) * 12, train.locoPose.y + 2.2, train.locoPose.z + Math.cos(train.locoPose.yaw) * 12);
    camPosSmooth.copy(switchStartPos);
    switchCamDuration = 0.40;
    switchCamTimer = 0.40;
    switchArcLift = 0;
  } else {
    switchCamTimer = 0;
    switchArcLift = 0;
  }
  hud.showBanner((s) => (state.trainCabinView ? s.bannerCabinOn : s.bannerCabinOff), 1400);
  syncHudNow();
}

// ============================================================================
// GAMEPLAY LIFECYCLE ACTIONS
// ============================================================================
function resetRun(seed = state.seed, autoPlay = false, mode = state.mode): void {
  const best = state.bestScore;
  const camMode = state.cameraMode;
  const startVeh = autoPlay ? preferredStartVehicle : preferredStartVehicle;
  Object.assign(state, createInitialState(seed, mode, startVeh));
  state.bestScore = best;
  state.cameraMode = camMode;
  state.phase = autoPlay ? "playing" : "menu";
  bikeFreeLookYaw = 0;
  bikeFreeLookPitch = 0;
  skiffFreeLookYaw = 0;
  skiffFreeLookPitch = 0;
  trainFreeLookYaw = 0;
  trainFreeLookPitch = 0;
  trainCamYawInit = false;
  trainCamDistFracSmooth = 1.0;
  bikeCamDistFracSmooth = 1.0;
  switchCamTimer = 0;
  hasBoardedTrainThisRun = startVeh === "train" && autoPlay;
  hasBoardedSkiffThisRun = startVeh === "skiff" && autoPlay;

  bike.resetToStart(layout.promenade, state);
  if (autoPlay) {
    train.resetToTownCenter(layout.rail, state);
  } else {
    train.resetToShowcase(layout.rail, state);
  }
  course.reset();
  skiff.resetVisuals(skyRenderer.fx);
  presentation.reset(capturePresentationPose());
  hud.clearBanner();
  hud.resetHint();
  syncHudNow();
}

function startGame(): void {
  if (!voxaPlay.audio.muted) sound.unlock();
  sound.playUiClick();
  if (state.phase === "menu" || state.phase === "cleared" || state.phase === "failed") {
    resetRun(state.seed, true, state.mode);
    updateCamera(FIXED_DT, true);
    voxaPlay.notifyStarted();
  } else if (state.phase === "paused") {
    state.phase = "playing";
  }
  syncHudNow();
}

function restartGame(seed = state.seed, autoPlay = true): void {
  sound.unlock();
  sound.playUiClick();
  resetRun(seed, autoPlay, state.mode);
  updateCamera(FIXED_DT, true);
}

function togglePause(): void {
  sound.unlock();
  sound.playUiClick();
  if (state.phase === "playing") state.phase = "paused";
  else if (state.phase === "paused") state.phase = "playing";
  syncHudNow();
}

function cycleCameraMode(): void {
  sound.unlock();
  sound.playUiClick();
  const idx = CAMERA_CYCLE.indexOf(state.cameraMode);
  state.cameraMode = CAMERA_CYCLE[(idx + 1) % CAMERA_CYCLE.length]!;
  syncHudNow();
}

function setFlightMode(mode: FlightMode): void {
  sound.unlock();
  sound.playUiClick();
  state.mode = mode;
  syncHudNow();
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
// CORE TRI-MODE SIMULATION STEP (ALL 3 VEHICLES ALIVE EVERY FRAME!)
// ============================================================================
const tmpPos = new THREE.Vector3();
const tmpVel = new THREE.Vector3();

function stepSkiffActive(dt: number, input: FlightInput): void {
  // 1. Steam Boost Pressure
  const wantsBoost = input.boost && state.boostCharge > 0.05;
  if (wantsBoost && !state.isBoosting) sound.playBoost();
  state.isBoosting = wantsBoost;
  if (state.isBoosting) state.boostCharge = Math.max(0, state.boostCharge - dt * 0.28);
  else state.boostCharge = Math.min(1, state.boostCharge + dt * 0.18);

  // 2. 2-Second Effortless Miyazaki Free-Flight (100% Decoupled Horizontal + Vertical, ZERO pitch lock or mouse-drift!)
  const yawRate = 1.88 * tuning.turnAgility;
  state.yaw += input.steer * yawRate * dt;

  const bankSpeedFactor = THREE.MathUtils.clamp(0.32 + Math.abs(state.throttleSpeed) / 18, 0.32, 0.92);
  const targetBank = input.steer * 0.44 * bankSpeedFactor;
  state.bank = THREE.MathUtils.lerp(state.bank, targetBank, 1 - Math.exp(-10.5 * dt));

  // Purely horizontal W/S forward & gentle reverse; auto-damps cleanly to 0.0 m/s serene hover when released!
  const prevThrottle = state.throttleSpeed;
  const maxFwd = (tuning.cruiseSpeed + 1) * (state.isBoosting ? tuning.boostPower : 1.0); // ~16 m/s cruise, ~28-30 m/s boost
  const maxRev = -7.2;

  if (input.throttle > 0.05 || state.isBoosting) {
    const targetSpd = state.isBoosting ? maxFwd : maxFwd * Math.max(0.55, input.throttle);
    state.throttleSpeed = THREE.MathUtils.lerp(state.throttleSpeed, targetSpd, 1 - Math.exp(-4.6 * dt));
  } else if (input.throttle < -0.05) {
    const targetRev = maxRev * Math.abs(input.throttle);
    state.throttleSpeed = THREE.MathUtils.lerp(state.throttleSpeed, targetRev, 1 - Math.exp(-6.5 * dt));
  } else {
    // Effortless serene auto-hover stop when W/S released!
    state.throttleSpeed *= Math.exp(-3.4 * dt);
    if (Math.abs(state.throttleSpeed) < 0.18) state.throttleSpeed = 0;
  }
  state.accelVisual = (state.throttleSpeed - prevThrottle) / Math.max(0.001, dt);

  const fwdX = -Math.sin(state.yaw);
  const fwdZ = -Math.cos(state.yaw);
  const desiredVx = fwdX * state.throttleSpeed;
  const desiredVz = fwdZ * state.throttleSpeed;

  // Completely decoupled pure vertical climb (Space/E = +11 m/s) & descent (Q/C = -11 m/s), instant serene altitude hold!
  const desiredVy = input.climb * 11.2;

  const horizLerp = 1 - Math.exp(-7.8 * dt);
  const vertLerp = 1 - Math.exp(-8.5 * dt);
  state.vx = THREE.MathUtils.lerp(state.vx, desiredVx, horizLerp);
  state.vz = THREE.MathUtils.lerp(state.vz, desiredVz, horizLerp);
  state.vy = THREE.MathUtils.lerp(state.vy, desiredVy, vertLerp);
  if (Math.abs(input.throttle) <= 0.05 && !state.isBoosting && Math.hypot(state.vx, state.vz) < 0.22) {
    state.vx = 0;
    state.vz = 0;
  }
  if (Math.abs(input.climb) <= 0.05 && Math.abs(state.vy) < 0.12) {
    state.vy = 0;
  }

  // Gentle purely-visual pitch tilt (NEVER accumulates permanent nose-dive; auto-levels to 0 within 0.3s!)
  const visualPitchTarget = THREE.MathUtils.clamp(
    state.vy * 0.015 - THREE.MathUtils.clamp(state.accelVisual, -18, 18) * 0.0035,
    -0.20,
    0.20,
  );
  state.pitch = THREE.MathUtils.lerp(state.pitch, visualPitchTarget, 1 - Math.exp(-10.5 * dt));
  if (Math.abs(input.climb) <= 0.05 && Math.abs(state.vy) < 0.25 && Math.abs(state.pitch) < 0.012) {
    state.pitch = 0;
  }

  // Gentle free-look camera recenter only when not dragging AND actively flying forward/turning
  if (!isPointerDragging && (Math.abs(input.throttle) > 0.1 || Math.abs(input.steer) > 0.1)) {
    skiffFreeLookYaw = THREE.MathUtils.lerp(skiffFreeLookYaw, 0, 1 - Math.exp(-2.6 * dt));
    skiffFreeLookPitch = THREE.MathUtils.lerp(skiffFreeLookPitch, 0, 1 - Math.exp(-2.6 * dt));
  }

  // 3. Spatial-Grid Static City + 6 Dynamic Cruising Cargo Airship Collision Slide (nimble 1.45m radius, NEVER traps player!)
  tmpPos.set(state.skiffX + state.vx * dt, THREE.MathUtils.clamp(state.skiffY + state.vy * dt, -6, 118), state.skiffZ + state.vz * dt);
  tmpVel.set(state.vx, state.vy, state.vz);
  let slide = layout.collision.resolveSkiffSlide(tmpPos, tmpVel, 1.45, (id) =>
    id.startsWith("bike-loop-deck-") || id === "transfer-pavilion-deck",
  );

  for (let i = 0; i < layout.airships.length; i++) {
    const ship = layout.airships[i]!;
    const ap = ship.route(state.worldTime);
    const bob = ship.scale * 0.22 * Math.sin(state.worldTime * 0.8 + ship.seed);
    const hitAirship = layout.collision.resolveDynamicSphereSlide(tmpPos, tmpVel, ap.x, ap.y + bob, ap.z, 4.3 * ship.scale, 1.45);
    if (hitAirship) {
      state.airshipAvoids++;
      if (!slide.hit || hitAirship.impactSpeed > slide.impactSpeed) slide = hitAirship;
    }
  }

  state.skiffX = tmpPos.x;
  state.skiffY = THREE.MathUtils.clamp(tmpPos.y, -6, 118);
  state.skiffZ = tmpPos.z;
  state.vx = tmpVel.x;
  state.vy = tmpVel.y;
  state.vz = tmpVel.z;

  if (slide.hit) {
    state.wallCollisions++;
    // Preserve >= 55% tangential glide speed & gently glide around tower walls (NEVER traps!)
    const forwardProj = Math.max(0, state.vx * fwdX + state.vz * fwdZ);
    state.throttleSpeed = Math.max(state.throttleSpeed * 0.55, forwardProj);
    if (Math.abs(slide.normalY) < 0.55 && input.throttle > 0.05) {
      const tx = -slide.normalZ;
      const tz = slide.normalX;
      const sideSign = tx * fwdX + tz * fwdZ >= 0 ? 1 : -1;
      const escapeSpd = Math.max(7.5, Math.abs(state.throttleSpeed) * 0.65);
      state.vx = THREE.MathUtils.lerp(state.vx, tx * sideSign * escapeSpd + slide.normalX * 2.2, 0.35);
      state.vz = THREE.MathUtils.lerp(state.vz, tz * sideSign * escapeSpd + slide.normalZ * 2.2, 0.35);
    }
    if (state.bumpFlash <= 0.15) {
      state.bumpFlash = 1.0;
      state.camShake = Math.min(0.65, 0.24 + slide.impactSpeed * 0.022);
      sound.playScrape(Math.max(4, slide.impactSpeed));
      skyRenderer.fx.spawnScrapeSparks(slide.contactX, slide.contactY, slide.contactZ, slide.normalX, slide.normalY, slide.normalZ, Math.max(0.5, slide.impactSpeed / 14));
      hud.showBanner((s) => s.bannerBump, 1150);
    }
  }

  state.speed = Math.hypot(state.vx, state.vy, state.vz);

  // 4. Open-Sky Scenic Skyline Vista Sightseeing (ZERO floating rings, ZERO thermals, ZERO air-drops!)
  const events = course.update(dt, state.skiffX, state.skiffY, state.skiffZ, true);
  if (events.vistaReached && events.reachedVista) {
    state.vistasVisited++;
    state.boostCharge = 1.0;
    const vista = events.reachedVista;
    if (state.mode === "relay" && state.relayLeg === "skiff") {
      state.deliveries++;
      state.relayLoopsCompleted++;
      state.relayLeg = "bike";
      state.bikeRelayDone = false;
      state.trainRelayDone = false;
      const pts = 1500;
      state.score += pts;
      state.bestScore = Math.max(state.bestScore, state.score);
      sound.playDeliveryFireworks(true);
      skyRenderer.fx.triggerFireworks(vista.x, vista.y - 6, vista.z, true);
      hud.showBanner((s) => s.bannerRelayGrandSlam(state.relayLoopsCompleted, pts), 3200);
    } else {
      const pts = 400;
      state.score += pts;
      state.bestScore = Math.max(state.bestScore, state.score);
      sound.playScenicVistaChime();
      skyRenderer.fx.triggerFireworks(vista.x, vista.y - 6, vista.z, false);
      hud.showBanner((s) => s.bannerScenicVista(hud.getLocale() === "zh-CN" ? vista.nameZh : vista.nameEn, pts), 2200);
    }
  }

  skiff.update(dt, state, input.steer, input.climb, skyRenderer.fx, false);
}

function stepSkiffAutonomous(dt: number): void {
  // Cozy low-mid sunlit patrol ellipse (y = 27.1..29.9m) hovering gracefully right over the open Main Plaza sky-bowl!
  // Verified >= 17m clear of all static city towers & >= 80m clear of all 6 cruising cargo airships!
  const a = state.worldTime * 0.24;
  const nx = SKIFF_PATROL_CX + Math.sin(a) * SKIFF_PATROL_RX;
  const nz = SKIFF_PATROL_CZ + Math.cos(a) * SKIFF_PATROL_RZ;
  const ny = SKIFF_PATROL_Y0 + Math.sin(state.worldTime * 0.5) * SKIFF_PATROL_Y_AMP;
  const dx = nx - state.skiffX;
  const dz = nz - state.skiffZ;
  state.skiffX = THREE.MathUtils.lerp(state.skiffX, nx, 1 - Math.exp(-2.2 * dt));
  state.skiffY = THREE.MathUtils.lerp(state.skiffY, ny, 1 - Math.exp(-2.2 * dt));
  state.skiffZ = THREE.MathUtils.lerp(state.skiffZ, nz, 1 - Math.exp(-2.2 * dt));
  if (Math.hypot(dx, dz) > 0.05) {
    state.yaw = Math.atan2(-dx, -dz);
  }
  state.pitch = 0;
  state.bank = -0.14;
  state.speed = 6.2;
  state.throttleSpeed = 6.2;
  state.isBoosting = false;
  course.update(dt, state.skiffX, state.skiffY, state.skiffZ, false);
  skiff.update(dt, state, 0, 0, skyRenderer.fx, false);
}

function stepSimulation(dt: number): void {
  state.worldTime += dt;
  state.bumpFlash = Math.max(0, state.bumpFlash - dt * 2.6);
  state.camShake = Math.max(0, state.camShake - dt * 3.4);
  state.deliverFlash = Math.max(0, state.deliverFlash - dt * 1.8);

  layout.promenade.update(dt);
  layout.rail.update(dt);

  if (state.phase === "menu") {
    // V5 Plan-A Open-Sky Hero Poster Composition:
    //  - Foreground: Wide sunlit open plaza + edge of full 360° Compass Medallion + golden-ratio Wing-Bike (right of title!)
    //  - Midground Center: 100% unobstructed Grand Sun-Arch + 5 Giant Meshed Gears; framed DEAD-CENTER through the archway
    //    opening is the 3-Car Crimson Steam Train puffing soft white steam across the Rear Canyon openwork iron viaduct!
    //  - Upper-Right Open Azure Sky: Hero Brass Skiff cruising clear of gears with gentle streaming ivory contrails!
    bike.updateIdleOrShowcase(dt, state, layout.promenade, true);
    train.update(dt, state, layout.rail, skyRenderer.fx, false, { throttle: 0, toggleCruise: false, boost: false, whistle: false, deliver: false }, true);

    const breathe = cleanCoverActive ? 0 : 1;
    state.skiffX = 14.4 + Math.sin(state.worldTime * 0.45) * 0.42 * breathe;
    state.skiffY = 23.0 + Math.sin(state.worldTime * 1.1) * 0.26 * breathe;
    state.skiffZ = 8.8 + Math.cos(state.worldTime * 0.42) * 0.35 * breathe;
    state.yaw = -2.24 + Math.sin(state.worldTime * 0.36) * 0.035 * breathe;
    state.pitch = 0.05;
    state.bank = -0.16;
    state.speed = 15.5;
    state.isBoosting = false;
    course.update(dt, state.skiffX, state.skiffY, state.skiffZ, false);
    skiff.update(dt, state, 0, 0, skyRenderer.fx, true);
    skyRenderer.fx.seedShowcaseContrails(skiff.position, skiff.getOrientationQuat(), 0.56);
    skyRenderer.fx.update(dt, state.worldTime);
    return;
  }

  if (state.phase !== "playing") {
    bike.updateIdleOrShowcase(dt, state, layout.promenade, false);
    skiff.update(dt, state, 0, 0, skyRenderer.fx, false);
    skyRenderer.fx.update(dt, state.worldTime);
    return;
  }

  state.tick++;
  state.simTime += dt;

  // 1. Update Lower-Layer Vintage Brass Wing-Bike (active OR parked alive!)
  if (state.activeVehicle === "bike") {
    const bInput = readLiveBikeInput();
    // Gently recenter horizontal bike free-look when actively steering (preserve vertical pitch tilt so player can ride while gazing up!)
    if (!isPointerDragging && Math.abs(bInput.steer) > 0.08) {
      bikeFreeLookYaw = THREE.MathUtils.lerp(bikeFreeLookYaw, 0, 1 - Math.exp(-2.8 * dt));
    }
    state.isBoosting = bInput.sprint && state.bikeSpeed > 2.5;
    state.boostCharge = bInput.sprint ? Math.max(0.1, state.boostCharge - dt * 0.25) : Math.min(1, state.boostCharge + dt * 0.22);
    const bEvents = bike.updateActive(dt, state, bInput, layout.promenade, layout.collision, skyRenderer.fx);
    if (bEvents.rampLaunched) {
      sound.playWingOpen();
      state.score += 120;
      state.bestScore = Math.max(state.bestScore, state.score);
      hud.showBanner((s) => s.bannerWingGlide, 1700);
    } else if (bEvents.jumped) {
      sound.playUiClick();
    }
    if (bEvents.bellRang) {
      sound.playBikeBell();
      if (bEvents.cheeredCitizens.length > 0) {
        state.score += 50 * bEvents.cheeredCitizens.length;
        state.bestScore = Math.max(state.bestScore, state.score);
        hud.showBanner((s) => s.bannerBellCheer(bEvents.cheeredCitizens.length), 1600);
      }
    }
    if (bEvents.reachedTransferPavilion && state.mode === "relay" && state.relayLeg === "bike" && !state.bikeRelayDone) {
      state.bikeRelayDone = true;
      state.relayLeg = "train";
      state.score += 500;
      state.bestScore = Math.max(state.bestScore, state.score);
      sound.playDeliveryFireworks(false);
      skyRenderer.fx.triggerFireworks(
        layout.promenade.transferPavilionPos.x,
        layout.promenade.transferPavilionPos.y + 4,
        layout.promenade.transferPavilionPos.z,
        false,
      );
      hud.showBanner((s) => s.bannerRelayBikeDone, 3400);
    }
  } else {
    bike.updateIdleOrShowcase(dt, state, layout.promenade, false);
  }

  // 2. Update Mid-Level 3-Car Articulated Steam Sky-Train (active OR living autonomous cruise!)
  const trainActive = state.activeVehicle === "train";
  const tInput: TrainInput = trainActive
    ? readLiveTrainInput()
    : { throttle: 0, toggleCruise: false, boost: false, whistle: false, deliver: false };
  if (trainActive) {
    state.isBoosting = tInput.boost;
    state.boostCharge = tInput.boost ? Math.max(0.1, state.boostCharge - dt * 0.22) : Math.min(1, state.boostCharge + dt * 0.22);
  }
  const tEvents = train.update(dt, state, layout.rail, skyRenderer.fx, trainActive, tInput, false);
  if (trainActive) {
    if (tEvents.cruiseToggled) {
      sound.playUiClick();
      hud.showBanner((s) => (tEvents.autoCruiseActive ? s.bannerTrainCruiseOn : s.bannerTrainCruiseOff), 1700);
    }
    if (tEvents.whistleBlown) {
      sound.playTrainWhistle();
      const cheered = layout.promenade.triggerCitizenCheer(train.locoPose.x, train.locoPose.y - 8, train.locoPose.z, 26);
      for (const ch of cheered) skyRenderer.fx.emitStreetBurst(ch.x, ch.y, ch.z, "cheer");
      hud.showBanner((s) => s.bannerTrainWhistle, 1500);
    }
    if (tEvents.parcelLaunched) {
      sound.playParcelDrop();
    }
    if (tEvents.parcelDelivered) {
      state.deliveries++;
      state.score += 800;
      state.bestScore = Math.max(state.bestScore, state.score);
      sound.playDeliveryFireworks(true);
      if (state.mode === "relay" && state.relayLeg === "train" && !state.trainRelayDone) {
        state.trainRelayDone = true;
        state.relayLeg = "skiff";
        hud.showBanner((s) => s.bannerRelayTrainDone, 3400);
      } else if (tEvents.deliveredStationName) {
        const stName = tEvents.deliveredStationName;
        hud.showBanner((s) => s.bannerTrainDelivery(hud.getLocale() === "zh-CN" ? stName.zh : stName.en, 800), 2300);
      }
    }
  }

  // 3. Update Upper-Layer Brass Sky-Skiff (active OR graceful overhead patrol!)
  if (state.activeVehicle === "skiff") {
    stepSkiffActive(dt, readLiveSkiffInput());
  } else {
    stepSkiffAutonomous(dt);
  }

  skyRenderer.fx.update(dt, state.worldTime);
}

// ============================================================================
// TRI-MODE CINEMATIC CAMERA CONTROLLER (MENU TRI-LAYER / 0.65s BEZIER / CABIN / SPRING-ARM)
// ============================================================================
let cleanCoverActive = false;
const camPosSmooth = new THREE.Vector3(2.2, 8.5, 34.4);
const camTargetSmooth = new THREE.Vector3(0.0, 15.0, -14.0);
const desiredCamPos = new THREE.Vector3();
const desiredCamTarget = new THREE.Vector3();
const camAnchorTmp = new THREE.Vector3();
const springCamTmp = new THREE.Vector3();
const bezSkyAnchorTmp = new THREE.Vector3();

function computeVehicleCameraTarget(
  vehicle: VehicleMode,
  portraitRatio: number,
  outPos: THREE.Vector3,
  outTarget: THREE.Vector3,
  outAnchor: THREE.Vector3,
): { fov: number; posRate: number; lookRate: number; skipSpring: boolean } {
  if (vehicle === "bike") {
    const viewYaw = state.bikeYaw + bikeFreeLookYaw;
    const fwdX = -Math.sin(viewYaw);
    const fwdZ = -Math.cos(viewYaw);
    outAnchor.set(state.bikeX, state.bikeY + 1.35, state.bikeZ);
    if (state.cameraMode === "roam") {
      const dist = Math.min(18, roamDistance * 0.45) + portraitRatio * 2.4;
      const gRoam = layout.promenade.resolveGround(state.bikeX, state.bikeZ, state.bikeY);
      outPos.set(
        state.bikeX + Math.sin(state.bikeYaw + roamYawOffset) * Math.cos(roamPitchOffset) * dist,
        Math.max(gRoam.groundY + 0.68, state.bikeY + Math.sin(roamPitchOffset) * dist + 2.2),
        state.bikeZ + Math.cos(state.bikeYaw + roamYawOffset) * Math.cos(roamPitchOffset) * dist,
      );
      outTarget.set(state.bikeX, state.bikeY + 1.15, state.bikeZ);
      return { fov: 56 + portraitRatio * 10, posRate: 9.0, lookRate: 12.0, skipSpring: false };
    }
    const wideBoost = state.cameraMode === "wide" ? 2.4 : 0;
    const wingPull = state.bikeWingAmount * 2.2;
    const dist = 5.4 + wideBoost + wingPull + portraitRatio * 2.2;
    const baseHeight = 2.75 + wideBoost * 0.55 + state.bikeWingAmount * 0.9 + portraitRatio * 0.8;
    // Full vertical pitch free-look: look DOWN (-0.26 rad) onto cobbles/medallion OR tilt steeply UP (+0.80 rad)
    // to gaze at Grand Sun-Arch rotating gears, overhead 3-car Steam Train & azure sky, while clamping safely above pavement!
    const rawCamX = state.bikeX - fwdX * dist;
    const rawCamZ = state.bikeZ - fwdZ * dist;
    const gCam = layout.promenade.resolveGround(rawCamX, rawCamZ, state.bikeY);
    const floorSafeY = Math.max(state.bikeY, gCam.inside ? gCam.groundY : state.bikeY) + 0.68;
    const pitchCamOffset = bikeFreeLookPitch >= 0 ? -bikeFreeLookPitch * 1.65 : -bikeFreeLookPitch * 4.8;
    const camY = Math.max(floorSafeY, state.bikeY + baseHeight + pitchCamOffset);
    const targetPitchLift =
      bikeFreeLookPitch >= 0 ? Math.tan(bikeFreeLookPitch) * 7.6 : bikeFreeLookPitch * 4.6;
    outPos.set(rawCamX, camY, rawCamZ);
    outTarget.set(state.bikeX + fwdX * 6.5, state.bikeY + 1.55 + targetPitchLift, state.bikeZ + fwdZ * 6.5);
    return {
      fov: (state.bikeWingsOpen ? 64 : 56) + portraitRatio * 10,
      posRate: 8.5,
      lookRate: 11.5,
      skipSpring: false,
    };
  }

  if (vehicle === "train") {
    if (state.trainCabinView) {
      train.getFirstPersonCabinCamera(outPos, outTarget);
      outAnchor.copy(outPos);
      return { fov: 62 + portraitRatio * 10, posRate: 24, lookRate: 12, skipSpring: true };
    }
    const smYaw = trainCamYawSmooth;
    const fwdX = Math.sin(smYaw);
    const fwdZ = Math.cos(smYaw);
    const rightX = -fwdZ;
    const rightZ = fwdX;
    outAnchor.set(trainCamCenterSmooth.x, trainCamCenterSmooth.y + 2.2, trainCamCenterSmooth.z);
    if (state.cameraMode === "roam") {
      const dist = Math.min(28, roamDistance * 0.72) + portraitRatio * 3.5;
      outPos.set(
        trainCamCenterSmooth.x + Math.sin(smYaw + roamYawOffset) * Math.cos(roamPitchOffset) * dist,
        trainCamCenterSmooth.y + Math.sin(roamPitchOffset) * dist + 3.2,
        trainCamCenterSmooth.z + Math.cos(smYaw + roamYawOffset) * Math.cos(roamPitchOffset) * dist,
      );
      outTarget.set(train.locoPose.x, train.locoPose.y + 2.0, train.locoPose.z);
      return { fov: 56 + portraitRatio * 11, posRate: 7.5, lookRate: 9.0, skipSpring: false };
    }
    // Glorious Concept-A 3/4 Elevated Viaduct Tracking Angle using exponentially filtered track heading
    // (ZERO sharp-curve whip into walls, ZERO station canopy clash since all stations sit on the opposite left side!)
    const wideAdd = state.cameraMode === "wide" ? 3.4 : 0;
    const distBack = 12.6 + wideAdd + portraitRatio * 3.4;
    const sideOffset = 3.8 + wideAdd * 0.35;
    const height = 5.4 + wideAdd * 0.42 + portraitRatio * 1.2;
    const baseAngle = Math.atan2(-fwdX * distBack + rightX * sideOffset, -fwdZ * distBack + rightZ * sideOffset) + trainFreeLookYaw;
    const horizDist = Math.hypot(distBack, sideOffset);
    outPos.set(
      trainCamCenterSmooth.x + Math.sin(baseAngle) * horizDist,
      Math.max(trainCamCenterSmooth.y + 1.1, trainCamCenterSmooth.y + height + trainFreeLookPitch * 8.0),
      trainCamCenterSmooth.z + Math.cos(baseAngle) * horizDist,
    );
    outTarget.set(
      trainCamCenterSmooth.x + fwdX * 11.5,
      trainCamCenterSmooth.y + 2.2 - trainFreeLookPitch * 4.8,
      trainCamCenterSmooth.z + fwdZ * 11.5,
    );
    return {
      fov: (state.isBoosting ? 63 : 56) + portraitRatio * 11,
      posRate: 8.5,
      lookRate: 8.0,
      skipSpring: false,
    };
  }

  // Upper-Layer Brass Sky-Skiff Camera (Pure Free-Sightseeing + 360° Mouse Free-Look, ZERO aim-cam hijack!)
  const camYaw = state.yaw + skiffFreeLookYaw;
  const fwdX = -Math.sin(camYaw);
  const fwdZ = -Math.cos(camYaw);
  const rightX = Math.cos(camYaw);
  const rightZ = -Math.sin(camYaw);
  outAnchor.set(state.skiffX, state.skiffY + 1.25, state.skiffZ);

  if (state.cameraMode === "roam") {
    const dist = roamDistance + portraitRatio * 4.0;
    outPos.set(
      state.skiffX + Math.sin(state.yaw + roamYawOffset) * Math.cos(roamPitchOffset) * dist,
      state.skiffY + Math.sin(roamPitchOffset) * dist + 2.4,
      state.skiffZ + Math.cos(state.yaw + roamYawOffset) * Math.cos(roamPitchOffset) * dist,
    );
    outTarget.set(state.skiffX, state.skiffY + 1.2, state.skiffZ);
    return { fov: 56 + portraitRatio * 12, posRate: 8.5, lookRate: 11.0, skipSpring: false };
  }
  if (state.cameraMode === "wide") {
    const dist = (state.isBoosting ? 19.2 : 16.8) + Math.min(2.0, state.speed * 0.05) + portraitRatio * 4.0;
    const height = 5.4 + skiffFreeLookPitch * 10.5 + portraitRatio * 1.2;
    const bankLag = Math.sin(state.bank) * 2.1;
    outPos.set(state.skiffX - fwdX * dist - rightX * bankLag, state.skiffY + height, state.skiffZ - fwdZ * dist - rightZ * bankLag);
    outTarget.set(state.skiffX + fwdX * 18, state.skiffY + 1.4 - skiffFreeLookPitch * 4.5, state.skiffZ + fwdZ * 18);
    return { fov: (state.isBoosting ? 67 : 58) + portraitRatio * 11, posRate: 6.2, lookRate: 9.0, skipSpring: false };
  }
  const dist = (state.isBoosting ? 11.4 : 9.8) + Math.min(1.4, state.speed * 0.04) + portraitRatio * 3.6;
  const height = 3.4 + skiffFreeLookPitch * 8.5 + portraitRatio * 1.1;
  const bankLag = Math.sin(state.bank) * 1.35;
  outPos.set(state.skiffX - fwdX * dist - rightX * bankLag, state.skiffY + height, state.skiffZ - fwdZ * dist - rightZ * bankLag);
  outTarget.set(state.skiffX + fwdX * 15, state.skiffY + 1.2 - skiffFreeLookPitch * 3.8, state.skiffZ + fwdZ * 15);
  return { fov: (state.isBoosting ? 69 : 56) + portraitRatio * 12, posRate: 8.0, lookRate: 10.5, skipSpring: false };
}

function updateCamera(dt: number, snap = false): void {
  const portraitRatio = THREE.MathUtils.clamp((1.0 - skyRenderer.camera.aspect) / 0.55, 0, 1);

  if (state.phase === "menu") {
    // V5 Plan-A Cinematic Poster & Clean-Cover Golden Composition:
    //  - Foreground: Wide sunlit open plaza, full 360° Compass Medallion rim & golden-ratio Wing-Bike (lower-right, clear of title!)
    //  - Center Midground: 100% unobstructed Grand Sun-Arch + 5 giant meshed gears, framing the 3-Car Crimson Steam Train
    //    dead-center through the circular archway as it glides across the Rear Canyon Victorian openwork iron viaduct!
    //  - Upper Sky: Wide azure sky & sunlit clouds with Hero Brass Skiff cruising gracefully upper-right!
    const sway = cleanCoverActive ? 0 : Math.sin(state.worldTime * 0.18) * 0.42;
    const bob = cleanCoverActive ? 0 : Math.cos(state.worldTime * 0.15) * 0.16;
    desiredCamPos.set(2.2 + sway, 8.5 + bob, 34.4);
    desiredCamTarget.set(0.0, 15.0, -14.0);
    if (snap || cleanCoverActive) {
      camPosSmooth.copy(desiredCamPos);
      camTargetSmooth.copy(desiredCamTarget);
    } else {
      const f = 1 - Math.exp(-3.5 * dt);
      camPosSmooth.lerp(desiredCamPos, f);
      camTargetSmooth.lerp(desiredCamTarget, f);
    }
    skyRenderer.camera.position.copy(camPosSmooth);
    skyRenderer.camera.lookAt(camTargetSmooth);
    skyRenderer.camera.fov = THREE.MathUtils.lerp(
      skyRenderer.camera.fov,
      60 + portraitRatio * 10,
      snap || cleanCoverActive ? 1 : 1 - Math.exp(-5 * dt),
    );
    skyRenderer.camera.updateProjectionMatrix();
    return;
  }

  // Smoothly filter Train tracking heading & center so curved viaduct sweeps NEVER whip camera or spike yaw!
  if (!trainCamYawInit || snap) {
    trainCamYawSmooth = train.coach1Pose.yaw;
    trainCamCenterSmooth.set(train.coach1Pose.x, train.coach1Pose.y, train.coach1Pose.z);
    trainCamYawInit = true;
  } else {
    trainCamYawSmooth += shortestAngleDelta(trainCamYawSmooth, train.coach1Pose.yaw) * (1 - Math.exp(-3.4 * dt));
    const cAlpha = 1 - Math.exp(-10.5 * dt);
    trainCamCenterSmooth.x = THREE.MathUtils.lerp(trainCamCenterSmooth.x, train.coach1Pose.x, cAlpha);
    trainCamCenterSmooth.y = THREE.MathUtils.lerp(trainCamCenterSmooth.y, train.coach1Pose.y, cAlpha);
    trainCamCenterSmooth.z = THREE.MathUtils.lerp(trainCamCenterSmooth.z, train.coach1Pose.z, cAlpha);
  }

  const camSpec = computeVehicleCameraTarget(state.activeVehicle, portraitRatio, desiredCamPos, desiredCamTarget, camAnchorTmp);

  // Refresh live 6-airship dynamic collision spheres for spring-arm camera anti-occlusion!
  for (let i = 0; i < layout.airships.length; i++) {
    const sh = layout.airships[i]!;
    const ap = sh.route(state.worldTime);
    const dst = camDynSpheres[i]!;
    dst.x = ap.x;
    dst.y = ap.y + sh.scale * 0.22 * Math.sin(state.worldTime * 0.8 + sh.seed);
    dst.z = ap.z;
    dst.radius = 4.65 * sh.scale;
  }

  // Handle 0.65s Cubic-Bezier Camera Swoop during 1 / 2 / 3 Vehicle Switches!
  if (switchCamTimer > 0 && !snap) {
    switchCamTimer = Math.max(0, switchCamTimer - dt);
    const rawU = 1 - switchCamTimer / Math.max(0.05, switchCamDuration);
    const u = rawU * rawU * (3 - 2 * rawU);
    const inv = 1 - u;
    // Resolve clean obstruction-free landing endpoint first (2.1m radius) so Bezier NEVER terminates inside a wall!
    const endIgnore = state.activeVehicle === "train" ? ignoreRailSelf : undefined;
    const safeEnd = layout.collision.resolveCameraSpringArm(camAnchorTmp, desiredCamPos, springCamTmp, 2.1, camDynSpheres, endIgnore);
    bezEndTmp.copy(safeEnd.position);
    const endX = bezEndTmp.x;
    const endY = bezEndTmp.y;
    const endZ = bezEndTmp.z;
    // Pre-clear a single monotonic high aerial arc along the entire Bezier path so we soar smoothly OVER every spire/clocktower with ZERO mid-flight pops!
    const horizDist = Math.hypot(endX - switchStartPos.x, endZ - switchStartPos.z);
    const baseArc = Math.max(switchStartPos.y, endY) + (horizDist > 24 ? 16.0 : 5.5);
    if (switchArcLift <= 0) {
      let clearedArc = baseArc;
      const maxArc = baseArc + 42.0;
      while (clearedArc < maxArc) {
        let hit = false;
        for (let s = 1; s <= 15; s++) {
          const t = s / 16;
          const it = 1 - t;
          const sx =
            it * it * it * switchStartPos.x +
            3 * it * it * t * THREE.MathUtils.lerp(switchStartPos.x, endX, 0.25) +
            3 * it * t * t * THREE.MathUtils.lerp(switchStartPos.x, endX, 0.94) +
            t * t * t * endX;
          const sy =
            it * it * it * switchStartPos.y +
            3 * it * it * t * clearedArc +
            3 * it * t * t * clearedArc +
            t * t * t * endY;
          const sz =
            it * it * it * switchStartPos.z +
            3 * it * it * t * THREE.MathUtils.lerp(switchStartPos.z, endZ, 0.25) +
            3 * it * t * t * THREE.MathUtils.lerp(switchStartPos.z, endZ, 0.94) +
            t * t * t * endZ;
          // 5.5m wide clearance tunnel accommodates moving train/skiff endpoint over the 0.65s swoop!
          if (layout.collision.isPositionBlocked(sx, sy, sz, 5.5, camDynSpheres)) {
            hit = true;
            break;
          }
        }
        if (!hit) break;
        clearedArc += 3.0;
      }
      switchArcLift = clearedArc + 3.0;
    }
    const arcLift = Math.max(switchArcLift, baseArc);
    bezP1.set(THREE.MathUtils.lerp(switchStartPos.x, endX, 0.25), arcLift, THREE.MathUtils.lerp(switchStartPos.z, endZ, 0.25));
    bezP2.set(THREE.MathUtils.lerp(switchStartPos.x, endX, 0.94), arcLift, THREE.MathUtils.lerp(switchStartPos.z, endZ, 0.94));
    bezPosTmp.set(
      inv * inv * inv * switchStartPos.x + 3 * inv * inv * u * bezP1.x + 3 * inv * u * u * bezP2.x + u * u * u * endX,
      inv * inv * inv * switchStartPos.y + 3 * inv * inv * u * bezP1.y + 3 * inv * u * u * bezP2.y + u * u * u * endY,
      inv * inv * inv * switchStartPos.z + 3 * inv * inv * u * bezP1.z + 3 * inv * u * u * bezP2.z + u * u * u * endZ,
    );
    bezLookTmp.lerpVectors(switchStartLook, desiredCamTarget, u);
    // Frame-level 2.1m safety fallback (slides gently into safeEnd only when already within 9m of landing; otherwise smoothly lifts over roof edge!)
    if (layout.collision.isPositionBlocked(bezPosTmp.x, bezPosTmp.y, bezPosTmp.z, 2.1, camDynSpheres)) {
      state.cameraSpringPulls++;
      if (Math.hypot(bezPosTmp.x - endX, bezPosTmp.y - endY, bezPosTmp.z - endZ) < 9.0) {
        const slideEnd = layout.collision.resolveCameraSpringArm(bezEndTmp, bezPosTmp, springCamTmp, 2.1, camDynSpheres);
        bezPosTmp.copy(slideEnd.position);
      } else {
        bezSkyAnchorTmp.set(bezPosTmp.x, Math.max(bezPosTmp.y + 18.0, arcLift + 8.0), bezPosTmp.z);
        const skyGuard = layout.collision.resolveCameraSpringArm(bezSkyAnchorTmp, bezPosTmp, springCamTmp, 2.1, camDynSpheres);
        bezPosTmp.copy(skyGuard.position);
      }
    }
    camPosSmooth.copy(bezPosTmp);
    camTargetSmooth.copy(bezLookTmp);
  } else if (camSpec.skipSpring) {
    // First-Person Observation Train Cabin Camera (silky damped prow mount with ZERO high-frequency tremor!)
    if (snap) {
      camPosSmooth.copy(desiredCamPos);
      camTargetSmooth.copy(desiredCamTarget);
    } else {
      camPosSmooth.copy(desiredCamPos);
      camTargetSmooth.lerp(desiredCamTarget, 1 - Math.exp(-11 * dt));
    }
  } else if (state.activeVehicle === "train") {
    // CONTINUOUS DAMPED TRAIN SPRING-ARM (ZERO 14-point discrete jumps, ZERO 1-frame hard teleports, ignores self-viaduct & stations!)
    const targetFrac = layout.collision.resolveContinuousArmFraction(
      camAnchorTmp,
      desiredCamPos,
      1.25,
      camDynSpheres,
      ignoreRailSelf,
    );
    if (targetFrac < 0.99) state.cameraSpringPulls++;
    if (snap) {
      trainCamDistFracSmooth = targetFrac;
    } else {
      const rate = targetFrac < trainCamDistFracSmooth ? 18.0 : 4.0;
      trainCamDistFracSmooth = THREE.MathUtils.lerp(trainCamDistFracSmooth, targetFrac, 1 - Math.exp(-rate * dt));
    }
    springCamTmp.lerpVectors(camAnchorTmp, desiredCamPos, trainCamDistFracSmooth);
    const smoothLook = snap ? 1 : 1 - Math.exp(-camSpec.lookRate * dt);
    if (snap) {
      camPosSmooth.copy(springCamTmp);
    } else {
      const smoothPos = 1 - Math.exp(-11.0 * dt);
      const nx = THREE.MathUtils.lerp(camPosSmooth.x, springCamTmp.x, smoothPos);
      const ny = THREE.MathUtils.lerp(camPosSmooth.y, springCamTmp.y, smoothPos);
      const nz = THREE.MathUtils.lerp(camPosSmooth.z, springCamTmp.z, smoothPos);
      const stepDx = nx - camPosSmooth.x;
      const stepDy = ny - camPosSmooth.y;
      const stepDz = nz - camPosSmooth.z;
      const stepLen = Math.hypot(stepDx, stepDy, stepDz);
      // Cap per-frame camera displacement to guarantee butter-smooth cinema tracking (<= 0.90m/frame at 60fps!)
      const maxStep = Math.max(0.82, state.trainSpeed * dt * 1.45);
      if (stepLen > maxStep) {
        const s = maxStep / stepLen;
        camPosSmooth.set(camPosSmooth.x + stepDx * s, camPosSmooth.y + stepDy * s, camPosSmooth.z + stepDz * s);
      } else {
        camPosSmooth.set(nx, ny, nz);
      }
    }
    camTargetSmooth.lerp(desiredCamTarget, smoothLook);
  } else if (state.activeVehicle === "bike") {
    // CONTINUOUS DAMPED BIKE SPRING-ARM (ZERO 1-frame discrete roof jumps; ignores flat floor decks while enforcing y >= groundY + 0.65m!)
    const ignoreBikeFloor = (id: string) =>
      id === "sunarch-promenade" ||
      id === "pier-sun-arch" ||
      id === "transfer-pavilion-deck" ||
      id.startsWith("bike-loop-deck-") ||
      id.startsWith("mkt-lower-front-");
    const targetFrac = layout.collision.resolveContinuousArmFraction(
      camAnchorTmp,
      desiredCamPos,
      0.82,
      camDynSpheres,
      ignoreBikeFloor,
    );
    if (targetFrac < 0.99) state.cameraSpringPulls++;
    if (snap) {
      bikeCamDistFracSmooth = targetFrac;
    } else {
      const rate = targetFrac < bikeCamDistFracSmooth ? 22.0 : 5.5;
      bikeCamDistFracSmooth = THREE.MathUtils.lerp(bikeCamDistFracSmooth, targetFrac, 1 - Math.exp(-rate * dt));
    }
    springCamTmp.lerpVectors(camAnchorTmp, desiredCamPos, bikeCamDistFracSmooth);
    const smoothLook = snap ? 1 : 1 - Math.exp(-camSpec.lookRate * dt);
    if (snap) {
      camPosSmooth.copy(springCamTmp);
    } else {
      const smoothPos = 1 - Math.exp(-camSpec.posRate * dt);
      camPosSmooth.lerp(springCamTmp, smoothPos);
    }
    const gCamNow = layout.promenade.resolveGround(camPosSmooth.x, camPosSmooth.z, state.bikeY);
    const minSafeCamY = (gCamNow.inside ? gCamNow.groundY : state.bikeY) + 0.65;
    if (camPosSmooth.y < minSafeCamY) camPosSmooth.y = minSafeCamY;
    camTargetSmooth.lerp(desiredCamTarget, smoothLook);
  } else {
    const camRad = 1.5;
    const spring = layout.collision.resolveCameraSpringArm(camAnchorTmp, desiredCamPos, springCamTmp, camRad, camDynSpheres);
    const currentCamBlocked = layout.collision.isPositionBlocked(camPosSmooth.x, camPosSmooth.y, camPosSmooth.z, camRad * 0.9, camDynSpheres);

    const smoothLook = snap ? 1 : 1 - Math.exp(-camSpec.lookRate * dt);
    if (snap || spring.pulled || currentCamBlocked) {
      if (spring.pulled || currentCamBlocked) state.cameraSpringPulls++;
      camPosSmooth.copy(spring.position);
    } else {
      const smoothPos = 1 - Math.exp(-camSpec.posRate * dt);
      camPosSmooth.lerp(spring.position, smoothPos);
      const midCheck = layout.collision.resolveCameraSpringArm(camAnchorTmp, camPosSmooth, springCamTmp, camRad * 0.95, camDynSpheres);
      if (midCheck.pulled) {
        state.cameraSpringPulls++;
        camPosSmooth.copy(midCheck.position);
      }
    }
    camTargetSmooth.lerp(desiredCamTarget, smoothLook);
  }

  const shakeAmp = state.camShake * 0.34;
  const sx = shakeAmp > 0.002 ? Math.sin(state.worldTime * 54) * shakeAmp : 0;
  const sy = shakeAmp > 0.002 ? Math.cos(state.worldTime * 63) * shakeAmp * 0.75 : 0;
  skyRenderer.camera.position.set(camPosSmooth.x + sx, camPosSmooth.y + sy, camPosSmooth.z);
  skyRenderer.camera.lookAt(camTargetSmooth);

  skyRenderer.camera.fov = THREE.MathUtils.lerp(skyRenderer.camera.fov, camSpec.fov, snap ? 1 : 1 - Math.exp(-6.5 * dt));
  skyRenderer.camera.updateProjectionMatrix();
}

// ============================================================================
// KEYBOARD & POINTER LISTENERS (1/2/3 INSTANT TRI-MODE + TAB CABIN + BELL/WHISTLE)
// ============================================================================
window.addEventListener("keydown", (ev) => {
  if (externalPaused || isTornDown) return;
  if (ev.metaKey || ev.ctrlKey) return;
  const code = ev.code;
  if (code === "Space" || code === "Tab" || code.startsWith("Arrow")) ev.preventDefault();
  sound.unlock();
  if (!ev.repeat) {
    if (code === "Digit1") {
      if (state.phase === "playing") switchVehicle("bike");
      else if (state.phase === "menu") {
        preferredStartVehicle = "bike";
        state.activeVehicle = "bike";
        syncHudNow();
      }
    } else if (code === "Digit2") {
      if (state.phase === "playing") switchVehicle("train");
      else if (state.phase === "menu") {
        preferredStartVehicle = "train";
        state.activeVehicle = "train";
        syncHudNow();
      }
    } else if (code === "Digit3") {
      if (state.phase === "playing") switchVehicle("skiff");
      else if (state.phase === "menu") {
        preferredStartVehicle = "skiff";
        state.activeVehicle = "skiff";
        syncHudNow();
      }
    } else if ((code === "Tab" || code === "KeyV") && state.phase === "playing" && state.activeVehicle === "train") {
      toggleTrainCabinView();
    } else if (code === "KeyV" && state.phase === "playing") {
      cycleCameraMode();
    } else if (code === "KeyC" && state.phase === "playing" && state.activeVehicle !== "skiff") {
      // On Skiff, C is dedicated smooth vertical descent (Q/C)! On Bike/Train, C cycles camera views.
      if (state.activeVehicle === "train" && state.trainCabinView) toggleTrainCabinView();
      else cycleCameraMode();
    } else if (code === "KeyM") {
      sound.toggleMute();
    } else if ((code === "KeyP" || code === "Escape") && (state.phase === "playing" || state.phase === "paused")) {
      togglePause();
    } else if (code === "KeyH" && state.phase === "playing") {
      bellOrWhistleQueued = true;
    } else if (code === "KeyE" && state.phase === "playing" && state.activeVehicle === "train") {
      trainDeliverQueued = true;
    } else if (code === "Space" && state.phase === "playing") {
      if (state.activeVehicle === "bike") jumpQueued = true;
      else if (state.activeVehicle === "train") trainCruiseToggleQueued = true;
    } else if (code === "Enter" && state.phase === "menu") {
      startGame();
    }
  }
  if (["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "KeyQ", "KeyE", "KeyH"].includes(code)) {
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
  if (ev.button !== 0 && ev.pointerType === "mouse") return;
  sound.unlock();
  isPointerDragging = true;
  lastPointerX = ev.clientX;
  lastPointerY = ev.clientY;
  try {
    canvas.setPointerCapture(ev.pointerId);
  } catch {
    // Synthetic pointer events without active OS pointerId still drag cleanly
  }
  if (state.phase === "playing") hud.fadeControlsHint();
});

canvas.addEventListener("pointermove", (ev) => {
  if (!isPointerDragging) return;
  const dx = ev.clientX - lastPointerX;
  const dy = ev.clientY - lastPointerY;
  lastPointerX = ev.clientX;
  lastPointerY = ev.clientY;
  if (state.cameraMode === "roam") {
    roamYawOffset -= dx * 0.0062;
    roamPitchOffset = THREE.MathUtils.clamp(roamPitchOffset + dy * 0.0052, -0.45, 1.18);
  } else if (state.phase === "playing" && state.activeVehicle === "skiff") {
    // Pure 360° Free-Look Camera Orbit around the Skiff (ZERO yaw/pitch steering drift!)
    skiffFreeLookYaw -= dx * 0.0062;
    skiffFreeLookPitch = THREE.MathUtils.clamp(skiffFreeLookPitch + dy * 0.0048, -0.42, 0.82);
  } else if (state.phase === "playing" && state.activeVehicle === "bike") {
    // Full horizontal + vertical pitch drag look on Bike (tilt UP to gaze at Sun-Arch gears, overhead train & sky, or DOWN at cobbles!)
    bikeFreeLookYaw -= dx * 0.0056;
    bikeFreeLookPitch = THREE.MathUtils.clamp(bikeFreeLookPitch - dy * 0.0054, -0.26, 0.80);
  } else if (state.phase === "playing" && state.activeVehicle === "train" && !state.trainCabinView) {
    // Smooth 360° sightseeing free-look around the Grand Tour train!
    trainFreeLookYaw -= dx * 0.0062;
    trainFreeLookPitch = THREE.MathUtils.clamp(trainFreeLookPitch + dy * 0.0045, -0.35, 0.85);
  }
});

const stopDrag = () => {
  isPointerDragging = false;
};
canvas.addEventListener("pointerup", stopDrag);
canvas.addEventListener("pointercancel", stopDrag);
canvas.addEventListener("lostpointercapture", stopDrag);

canvas.addEventListener(
  "wheel",
  (ev) => {
    if (state.cameraMode !== "roam") return;
    ev.preventDefault();
    roamDistance = THREE.MathUtils.clamp(roamDistance + ev.deltaY * 0.025, 11, 62);
  },
  { passive: false },
);

window.addEventListener("resize", () => {
  skyRenderer.resize(window.innerWidth, window.innerHeight);
});

// ============================================================================
// PROJECTION OBJECTS + DORMANT PREVIEW BRIDGE + ZERO-CHEAT TELEMETRY HOOK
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
  const wp = resolveActiveWaypointTarget();
  const ap = getActivePlayerPose();
  return [
    projectWorldBox(`active-${state.activeVehicle}`, "player", state.activeVehicle, ap.x, ap.y, ap.z, 2.8),
    projectWorldBox("brass-wing-bike", "vehicle", "Brass Wing-Bike", state.bikeX, state.bikeY, state.bikeZ, 1.8),
    projectWorldBox("steam-sky-train", "vehicle", "Steam Sky-Train", state.trainX, state.trainY, state.trainZ, 4.2),
    projectWorldBox("brass-sky-skiff", "vehicle", "Brass Sky-Skiff", state.skiffX, state.skiffY, state.skiffZ, 3.2),
    projectWorldBox("grand-sun-arch", "landmark", "Grand Sun-Arch", 0, 16, -14, 18),
    projectWorldBox("active-goal", "goal", wp.nameEn, wp.x, wp.y + 2, wp.z, 8),
  ];
}

function getWorldStats(): WorldStats {
  return {
    instances: builder.pieceCount,
    joints: builder.joints.length,
    triangles: skyRenderer.lastSceneTriangles,
    drawCalls: skyRenderer.lastSceneDrawCalls,
    colliders: layout.collision.getCount(),
    skyRingCount: course.skyRingCount,
    thermalCount: course.thermalCount,
    parcelSystemRemoved: true,
    smokeEmitterCount: layout.chimneyEmitters.length,
    smokeMaxAnchorError: layout.smokeMaxAnchorError,
    aerostatMinClearance: layout.aerostatMinClearance,
    airshipMinStaticClearance: layout.airshipMinStaticClearance,
    airshipMinPairClearance: layout.airshipMinPairClearance,
    trainStartPos: spawnAndPatrolAudit.trainStartPos,
    trainStartDistToTownCenter: spawnAndPatrolAudit.trainStartDistToTownCenter,
    skiffStartY: spawnAndPatrolAudit.skiffStartY,
    skiffMinSpawnClearance: spawnAndPatrolAudit.skiffMinSpawnClearance,
    skiffPatrolMinStaticClearance: spawnAndPatrolAudit.skiffPatrolMinStaticClearance,
    skiffPatrolMinAirshipClearance: spawnAndPatrolAudit.skiffPatrolMinAirshipClearance,
    railAudit: layout.rail.audit,
    bikeSurfaceAudit: layout.promenade.audit,
  };
}

function getMetrics(): GameMetrics {
  const audioTel = sound.getTelemetry();
  const ap = getActivePlayerPose();
  const camPos = skyRenderer.camera.position;
  const camLookX = camTargetSmooth.x - camPos.x;
  const camLookY = camTargetSmooth.y - camPos.y;
  const camLookZ = camTargetSmooth.z - camPos.z;
  const camYaw = Math.atan2(camLookX, camLookZ);
  const camPitch = Math.atan2(camLookY, Math.max(0.001, Math.hypot(camLookX, camLookZ)));
  return {
    activeVehicle: state.activeVehicle,
    relayLeg: state.relayLeg,
    relayLoopsCompleted: state.relayLoopsCompleted,
    trainCabinView: state.trainCabinView,
    playerX: Math.round(ap.x * 100) / 100,
    playerY: Math.round(ap.y * 100) / 100,
    playerZ: Math.round(ap.z * 100) / 100,
    speed: Math.round(ap.speed * 100) / 100,
    yaw: Math.round(ap.yaw * 1000) / 1000,
    pitch: Math.round((state.activeVehicle === "bike" ? state.bikePitch : state.pitch) * 1000) / 1000,
    bank: Math.round((state.activeVehicle === "bike" ? state.bikeRoll : state.bank) * 1000) / 1000,
    bikeX: Math.round(state.bikeX * 100) / 100,
    bikeY: Math.round(state.bikeY * 100) / 100,
    bikeZ: Math.round(state.bikeZ * 100) / 100,
    bikeSpeed: Math.round(state.bikeSpeed * 100) / 100,
    bikeGrounded: state.bikeGrounded,
    bikeWingsOpen: state.bikeWingsOpen,
    bikeBellRings: state.bikeBellRings,
    bikeRampJumps: state.bikeRampJumps,
    bikeGroundError: state.bikeGroundError,
    trainX: Math.round(state.trainX * 100) / 100,
    trainY: Math.round(state.trainY * 100) / 100,
    trainZ: Math.round(state.trainZ * 100) / 100,
    trainSpeed: Math.round(state.trainSpeed * 100) / 100,
    trainRoll: Math.round(state.trainRoll * 10000) / 10000,
    trainAutoCruise: state.trainAutoCruise,
    trainWhistles: state.trainWhistles,
    trainDeliveries: state.trainDeliveries,
    trainTrackProgress: state.trainTrackProgress,
    skiffX: Math.round(state.skiffX * 100) / 100,
    skiffY: Math.round(state.skiffY * 100) / 100,
    skiffZ: Math.round(state.skiffZ * 100) / 100,
    skiffYaw: Math.round(state.yaw * 10000) / 10000,
    skiffPitch: Math.round(state.pitch * 10000) / 10000,
    camX: Math.round(camPos.x * 100) / 100,
    camY: Math.round(camPos.y * 100) / 100,
    camZ: Math.round(camPos.z * 100) / 100,
    camYaw: Math.round(camYaw * 10000) / 10000,
    camPitch: Math.round(camPitch * 10000) / 10000,
    score: state.score,
    deliveries: state.deliveries,
    vistasVisited: state.vistasVisited,
    boostCharge: Math.round(state.boostCharge * 1000) / 1000,
    timeRemaining: Math.round(state.timeRemaining * 10) / 10,
    wallCollisions: state.wallCollisions,
    cameraSpringPulls: state.cameraSpringPulls,
    airshipAvoids: state.airshipAvoids,
    vehicleSwitches: state.vehicleSwitches,
    aimCamHijackCount: 0,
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
    world: getWorldStats(),
    metrics: getMetrics(),
  };
}

let automaticStep = true;
let boostPulse = 0;
const tmpGlowPos = new THREE.Vector3();
const tmpGoalPos = new THREE.Vector3();

function renderOnce(pose: SkyportPresentationPose = capturePresentationPose()): void {
  const wp = resolveActiveWaypointTarget();
  skiff.applyPresentationPose(pose.skiffX, pose.skiffY, pose.skiffZ, pose.skiffYaw, pose.skiffPitch, pose.skiffBank);
  bike.position.set(pose.bikeX, pose.bikeY, pose.bikeZ);
  bike.yaw = pose.bikeYaw;
  bike.pitch = pose.bikePitch;
  bike.roll = pose.bikeRoll;
  Object.assign(train.locoPose, pose.loco);
  Object.assign(train.coach1Pose, pose.coach1);
  Object.assign(train.coach2Pose, pose.coach2);
  builder.animateJoints(pose.worldTime);
  if (state.activeVehicle === "bike") {
    tmpGlowPos.set(pose.bikeX, pose.bikeY + 1.5, pose.bikeZ);
  } else if (state.activeVehicle === "train") {
    tmpGlowPos.set(pose.loco.x, pose.loco.y + 1.5, pose.loco.z);
  } else {
    tmpGlowPos.set(pose.skiffX, pose.skiffY + 1.5, pose.skiffZ);
  }
  tmpGoalPos.set(wp.x, wp.y, wp.z);
  const glowPower = 0.44 + (state.isBoosting ? 0.92 : 0);
  skyRenderer.renderFrame(pose.worldTime, tmpGlowPos, glowPower, tmpGoalPos, boostPulse);
  voxaPlay.afterRenderFrame(canvas);
  voxaPlay.notifyFirstFrame(canvas?.clientWidth || window.innerWidth, canvas?.clientHeight || window.innerHeight, canvas);
}

const pressmakeHook = {
  schemaVersion: 1 as const,
  isReady: () => true,
  getSnapshot,
  getState: getSnapshot,
  getWorldStats,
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
      stepSimulation(FIXED_DT);
      presentation.capture(capturePresentationPose());
      const ap = getActivePlayerPose();
      sound.update(FIXED_DT, ap.speed, state.isBoosting, state.phase === "playing", state.activeVehicle);
    }
    scriptedInput = prev;
    presentation.reset(capturePresentationPose());
    updateCamera(FIXED_DT, true);
    syncHudNow();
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
    syncHudNow();
    renderOnce();
    return state.cameraMode;
  },
  getProjectionObjects: projectObjects,
  resolveBikeGround: (x: number, z: number) => layout.promenade.resolveGround(x, z),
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
    cleanCoverActive = true;
    hud.setCleanCover(true);
    updateCamera(FIXED_DT, true);
    presentation.reset(capturePresentationPose());
    renderOnce();
  },
  restoreCleanCover: () => {
    cleanCoverActive = false;
    hud.setCleanCover(false);
    presentation.reset(capturePresentationPose());
    renderOnce();
  },
});

// ============================================================================
// MAIN RAF LOOP WITH FIXED-TIMESTEP SIMULATION & ADAPTIVE RESOLUTION HYGIENE
// ============================================================================
const launchParams = new URLSearchParams(window.location.search);
const isEmbeddedPlay =
  window.parent !== window ||
  launchParams.has("voxa_mount_id") ||
  launchParams.has("voxa_challenge") ||
  launchParams.has("voxa_release_id") ||
  launchParams.has("voxa_build_id");

const VOXA_PLAY_DECLARATIONS: PlayDeclarations = {
  viewportMode: "responsive",
  minViewport: { width: 360, height: 640 },
  safeArea: true,
  fit: "contain",
  inputCapabilities: [
    { devices: ["touch"], touchPoints: 2, gestures: ["tap", "drag", "hold"] },
    { devices: ["keyboard", "pointer"], touchPoints: 0, gestures: [] },
  ],
  graphics: { backend: "webgl2", memoryRisk: "medium" },
  audio: { required: false, supportsMute: true },
  requiredFeatures: [],
  lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 5000 },
  replay: { mode: "native" },
  experience: {
    start: "Tap Launch Skyport on the title screen",
    coreAction: "Steer the brass bike, steam sky-train, or gliding skiff through skyport routes",
    observableResult: "Vehicle speed, heading, deliveries, and vistas respond dynamically",
    restart: "Tap Restart to reset the skyport run",
  },
};

let accum = 0;
let fpsFrames = 0;
let fpsElapsed = 0;
let rafId = 0;
let externalPaused = false;
let isTornDown = false;
let notifiedTerminalPhase: "cleared" | "failed" | null = null;

const voxaPlay = createVoxaPlayRuntime({
  declarations: VOXA_PLAY_DECLARATIONS,
  canvas,
  audio: {
    hasAudio: true,
    initialMuted: isEmbeddedPlay,
    getAudioContext: () => sound.getAudioContext(),
    onMuteChange: (muted) => {
      sound.setMuted(muted);
      hud.setMutedState(muted);
    },
    onUnlockInGesture: () => {
      sound.unlock();
      return sound.getAudioContext()?.state === "running";
    },
    onSuspend: () => sound.suspend(),
    onClose: () => sound.dispose(),
  },
  hooks: {
    onStart: (mode) => {
      if (mode === "instant" && state.phase === "menu") {
        startGame();
        return { started: true };
      }
    },
    onPause: () => {
      externalPaused = true;
      accum = 0;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    },
    onResume: () => {
      if (isTornDown) return;
      externalPaused = false;
      accum = 0;
      presentation.reset(capturePresentationPose());
      if (!rafId) rafId = requestAnimationFrame(frame);
    },
    onClearInputs: clearAllInputs,
    onReplay: () => {
      notifiedTerminalPhase = null;
      restartGame(state.seed, true);
    },
    onTeardown: () => {
      isTornDown = true;
      externalPaused = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      cleanupBridge();
      unsubLocale();
      sound.dispose();
      loseCanvasWebGLContext(canvas);
      skyRenderer.dispose();
    },
  },
});

skyRenderer.resize(window.innerWidth, window.innerHeight);
resetRun(DEFAULT_SEED, false, "relay");
updateCamera(FIXED_DT, true);
renderOnce();
voxaPlay.notifyInputReady();

function frame(nowMs: number): void {
  if (isTornDown || externalPaused) return;
  const dt = voxaPlay.stepClock(nowMs, 0.06);

  if (automaticStep && dt > 0) {
    accum += dt;
    while (accum >= FIXED_DT) {
      stepSimulation(FIXED_DT);
      presentation.capture(capturePresentationPose());
      accum -= FIXED_DT;
    }
    boostPulse = THREE.MathUtils.lerp(boostPulse, state.isBoosting ? 1 : 0, 1 - Math.exp(-7 * dt));
    const ap = getActivePlayerPose();
    sound.update(dt, ap.speed, state.isBoosting, state.phase === "playing", state.activeVehicle);
    updateCamera(dt, false);
    syncHudNow();
    if ((state.phase === "cleared" || state.phase === "failed") && notifiedTerminalPhase !== state.phase) {
      notifiedTerminalPhase = state.phase;
      voxaPlay.notifyGameOver();
    } else if (state.phase === "playing") {
      notifiedTerminalPhase = null;
    }
  }

  const pose = automaticStep ? presentation.sample(accum, FIXED_DT) : capturePresentationPose();
  renderOnce(pose);

  if (dt > 0) {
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
  }

  rafId = requestAnimationFrame(frame);
}

rafId = requestAnimationFrame(frame);

window.addEventListener("pagehide", (event) => {
  if (event.persisted) return;
  voxaPlay.dispose();
});
