import * as THREE from "three";
import { createFixedStepPresentation, samplePlaytestSimulationTick } from "@pressmake/game-sdk";
import config from "./config.json";
import { createHorologyAudio } from "./audio/horologyAudio.ts";
import { createGearTrainRig } from "./horology/gearTrainRig.ts";
import { createMusicalComb } from "./horology/musicalComb.ts";
import { createPlinthAndFrame } from "./horology/plinthAndFrame.ts";
import { createVaultIris } from "./horology/vaultIris.ts";
import {
  getStrings,
  normalizeLocale,
  resolveInitialLocale,
  subscribeLocaleChange,
  type Locale,
} from "./locale.ts";
import { initAtelierPreviewBridge, type TuningSpecLike } from "./previewBridge.ts";
import { CHAMBERS, getActiveChamber } from "./puzzles/chambers.ts";
import {
  FIXED_DT,
  canFitGearOnSocket,
  clamp,
  createInitialSimulation,
  loadChamber,
  placeOrToggleSocketGear,
  stepSimulation,
  toggleClutch,
  toggleCombPin,
  wouldMeshOnSocket,
} from "./puzzles/simulation.ts";
import { createMaterialLibrary } from "./studio/alloyMaterials.ts";
import { createPostPipeline } from "./studio/postPipeline.ts";
import { createStudioSoftboxIbl } from "./studio/studioIbl.ts";
import type { CameraPresetId, GearTeeth, PlayMode, SimCallbacks, Tuning } from "./types.ts";
import { createHudController } from "./ui/hud.ts";

interface CameraPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  zoom: number;
}

const CAMERA_PRESETS: Record<CameraPresetId, CameraPose> = {
  home: { x: 24, y: -42, z: 0, yaw: -0.09, pitch: 0.06, zoom: 1.04 },
  comb: { x: 248, y: 122, z: 6, yaw: 0.34, pitch: 0.14, zoom: 2.35 },
  escapement: { x: -168, y: 92, z: 14, yaw: -0.28, pitch: 0.14, zoom: 2.55 },
  vault: { x: 0, y: 118, z: 24, yaw: 0.06, pitch: 0.09, zoom: 2.65 },
  whole: { x: 18, y: -56, z: -8, yaw: -0.44, pitch: 0.19, zoom: 0.94 },
};

const MENU_POSE: CameraPose = { x: -64, y: -42, z: 0, yaw: -0.14, pitch: 0.07, zoom: 1.02 };

interface RenderSnapshotPose {
  windPhase: number;
  balancePhase: number;
  pendulumAngle: number;
  stylusAngleDeg: number;
  vaultBloom: number;
  vaultCharge: number;
}

const canvas = document.getElementById("stage-canvas") as HTMLCanvasElement | null;
if (!canvas) throw new Error("Missing #stage-canvas");

// =========================================================================
// 1. RENDERER, ORTHOGRAPHIC STUDIO CAMERA, 10-SOFTBOX HDRI & LIGHTS
// =========================================================================
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: false,
  alpha: false,
  powerPreference: "high-performance",
  preserveDrawingBuffer: true,
});
renderer.setClearColor(0x000000, 0);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;

const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-512, 512, 512, -512, 40, 4600);

const ivoryIbl = createStudioSoftboxIbl("ivory");
const noirIbl = createStudioSoftboxIbl("noir");
scene.environment = ivoryIbl;
scene.environmentIntensity = 0.86;

// High-res 3072x3072 warm museum studio key directional light casting razor-crisp PCFSoft shadows
const keyLight = new THREE.DirectionalLight(0xFFF6E8, 2.28);
keyLight.position.set(1120, 960, 1460);
keyLight.target.position.set(0, -45, 0);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(3072, 3072);
keyLight.shadow.bias = -0.00010;
keyLight.shadow.normalBias = 0.45;
keyLight.shadow.camera.left = -480;
keyLight.shadow.camera.right = 480;
keyLight.shadow.camera.top = 440;
keyLight.shadow.camera.bottom = -460;
keyLight.shadow.camera.near = 480;
keyLight.shadow.camera.far = 3200;
keyLight.shadow.camera.updateProjectionMatrix();
scene.add(keyLight, keyLight.target);

// Subtle cool gallery fill light
const fillLight = new THREE.DirectionalLight(0xDCE9FA, 0.20);
fillLight.position.set(-960, 240, 1180);
scene.add(fillLight);

// Razor-crisp upper-right golden rim accent light catching brass bevels & ruby facets
const rimLight = new THREE.DirectionalLight(0xFFE7BD, 0.72);
rimLight.position.set(680, 720, -980);
scene.add(rimLight);

// Cool-silver lower plinth edge kicker sculpting dark walnut & honed Belgian slate bevels!
const plinthKicker = new THREE.DirectionalLight(0xD6E4F7, 0.56);
plinthKicker.position.set(-760, -240, 960);
plinthKicker.target.position.set(0, -352, -20);
scene.add(plinthKicker, plinthKicker.target);

// =========================================================================
// 2. MATERIALS, HOROLOGY ASSEMBLIES & 36-TAP HBAO POST PIPELINE
// =========================================================================
const materials = createMaterialLibrary();
const postPipeline = createPostPipeline(renderer, camera.far - camera.near);

const chronometerRoot = new THREE.Group();
scene.add(chronometerRoot);

const plinthRig = createPlinthAndFrame(materials);
const combRig = createMusicalComb(materials);
const vaultRig = createVaultIris(materials);
const gearRig = createGearTrainRig(materials);

chronometerRoot.add(plinthRig.root, combRig.root, vaultRig.root, gearRig.root);

// =========================================================================
// 3. STATE, TUNING, AUDIO & LOCALE
// =========================================================================
const params = new URLSearchParams(window.location.search);
const initialSeed = Number(params.get("seed") ?? 42);
const initialSceneId = params.get("scene") || "main";

const tuning: Tuning = { ...config.values };
let currentLocale: Locale = resolveInitialLocale();
let automaticStep = true;
let accumulator = 0;
let ready = true;
let elapsedTime = 0;

const audio = createHorologyAudio();
const state = createInitialSimulation(Number.isSafeInteger(initialSeed) ? initialSeed : 42, initialSceneId);

const presentation = createFixedStepPresentation<RenderSnapshotPose>(
  {
    windPhase: state.windPhase,
    balancePhase: state.balancePhase,
    pendulumAngle: state.pendulumAngle,
    stylusAngleDeg: state.stylusAngleDeg,
    vaultBloom: state.vaultBloom,
    vaultCharge: state.vaultCharge,
  },
  (src) => ({ ...src }),
  (a, b, t) => ({
    windPhase: a.windPhase + (b.windPhase - a.windPhase) * t,
    balancePhase: a.balancePhase + (b.balancePhase - a.balancePhase) * t,
    pendulumAngle: a.pendulumAngle + (b.pendulumAngle - a.pendulumAngle) * t,
    stylusAngleDeg: a.stylusAngleDeg + (b.stylusAngleDeg - a.stylusAngleDeg) * t,
    vaultBloom: a.vaultBloom + (b.vaultBloom - a.vaultBloom) * t,
    vaultCharge: a.vaultCharge + (b.vaultCharge - a.vaultCharge) * t,
  }),
);

function captureRenderPose(): RenderSnapshotPose {
  return {
    windPhase: state.windPhase,
    balancePhase: state.balancePhase,
    pendulumAngle: state.pendulumAngle,
    stylusAngleDeg: state.stylusAngleDeg,
    vaultBloom: state.vaultBloom,
    vaultCharge: state.vaultCharge,
  };
}

function rebuildChamberVisuals(): void {
  const def = getActiveChamber(state.chamberIndex, state.mode);
  const reqDirs = new Map<string, number>();
  const jewels = new Map<string, "ruby" | "sapphire" | "amber">();
  for (const n of def.nodes) {
    if (n.requiredDir !== undefined) reqDirs.set(n.id, n.requiredDir);
    if (n.jewel) jewels.set(n.id, n.jewel);
  }
  gearRig.rebuildForState(state, reqDirs, jewels);
}
rebuildChamberVisuals();

// =========================================================================
// 4. CAMERA CONTROLLER (Orthographic Studio Orbit, Zoom, Presets & Damping)
// =========================================================================
const camCurrent: CameraPose = { ...MENU_POSE };
const camTarget: CameraPose = { ...MENU_POSE };
let pixelW = 1280;
let pixelH = 720;

function updateViewportSize(): void {
  const budget = window.innerWidth < 700 ? 2_200_000 : 4_200_000;
  const maxDpr = Math.sqrt(budget / Math.max(1, window.innerWidth * window.innerHeight));
  const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1.25), Math.min(2.0, maxDpr));
  pixelW = Math.max(1, Math.round(window.innerWidth * dpr));
  pixelH = Math.max(1, Math.round(window.innerHeight * dpr));
  renderer.setSize(pixelW, pixelH, false);
  postPipeline.setSize(pixelW, pixelH);
}
updateViewportSize();
window.addEventListener("resize", updateViewportSize);

function setCameraPreset(preset: CameraPresetId, instant = false): void {
  const target = CAMERA_PRESETS[preset];
  Object.assign(camTarget, target);
  // Shortest angular path for yaw
  camCurrent.yaw =
    target.yaw + Math.atan2(Math.sin(camCurrent.yaw - target.yaw), Math.cos(camCurrent.yaw - target.yaw));
  if (instant) {
    Object.assign(camCurrent, target);
  }
}

function setCameraPose(pose: Partial<CameraPose>, instant = false): void {
  Object.assign(camTarget, pose);
  if (instant) Object.assign(camCurrent, camTarget);
}

function panCamera(dxPx: number, dyPx: number): void {
  const worldPerPx = 860 / Math.min(window.innerWidth, window.innerHeight) / camTarget.zoom;
  const m = camera.matrixWorld.elements;
  camTarget.x += (-dxPx * m[0]! + dyPx * m[4]!) * worldPerPx;
  camTarget.y += (-dxPx * m[1]! + dyPx * m[5]!) * worldPerPx;
  camTarget.z += (-dxPx * m[2]! + dyPx * m[6]!) * worldPerPx;
  camTarget.x = clamp(camTarget.x, -340, 340);
  camTarget.y = clamp(camTarget.y, -320, 260);
  camTarget.z = clamp(camTarget.z, -180, 180);
}

function zoomCameraAt(clientX: number, clientY: number, factor: number): void {
  const prevZoom = camTarget.zoom;
  camTarget.zoom = clamp(prevZoom * factor, 0.52, 4.8);
  const ratio = 1 - camTarget.zoom / prevZoom;
  panCamera((clientX - window.innerWidth * 0.5) * ratio, (clientY - window.innerHeight * 0.5) * ratio);
}

function applyStudioMood(): void {
  const noir = clamp(tuning.studioBackdrop, 0, 1);
  materials.setNoirMix(noir);
  scene.environment = noir >= 0.5 ? noirIbl : ivoryIbl;
  scene.environmentIntensity = THREE.MathUtils.lerp(0.94, 1.06, noir);
  // In Obsidian Noir: lower front diffuse fill while sharpening dual cool-gold & silver side rim lights!
  keyLight.intensity = THREE.MathUtils.lerp(2.22, 1.92, noir);
  fillLight.intensity = THREE.MathUtils.lerp(0.19, 0.06, noir);
  rimLight.intensity = THREE.MathUtils.lerp(0.72, 1.38, noir);
  plinthKicker.intensity = THREE.MathUtils.lerp(0.56, 0.92, noir);
  audio.setResonance(tuning.chimeResonance);
}
applyStudioMood();

// =========================================================================
// 5. HUD & INTERACTION CALLBACKS
// =========================================================================
let holdingWindRoller = false;
let manualPhaseDelta = 0;
let windRollerRate = 0;
const pressedKeys = new Set<string>();

const simCallbacks: SimCallbacks = {
  onEscapementTick(isTock, speed) {
    audio.playEscapementTick(isTock, speed);
  },
  onWindRatchet(intensity, dir) {
    audio.playWindRatchet(intensity, dir);
  },
  onCombStrike(_pinIndex, noteIndex, isTarget) {
    audio.playCombChime(noteIndex, isTarget);
  },
  onVaultCoreLocked() {
    audio.playVaultCoreLocked();
  },
  onChamberSolved(idx) {
    audio.playVaultBloomFanfare();
    const s = getStrings(currentLocale);
    const roman = CHAMBERS[idx]?.roman ?? "I";
    hud.showToast(idx >= CHAMBERS.length - 1 ? s.toastAllSolved : s.toastVaultUnlocked(roman));
  },
  onGearSnap(teeth, meshed) {
    audio.playGearSnap(teeth, meshed);
    hud.showToast(getStrings(currentLocale).toastGearPlaced(teeth));
  },
  onGearRemove() {
    audio.playGearRemove();
    hud.showToast(getStrings(currentLocale).toastGearRemoved);
  },
  onGearReject() {
    audio.playGearReject();
    hud.showToast(getStrings(currentLocale).toastGearOversize);
  },
  onClutchFlip(reversed) {
    audio.playClutchFlip(reversed);
    const s = getStrings(currentLocale);
    hud.showToast(reversed ? s.toastClutchReversed : s.toastClutchDirect);
  },
  onPinToggle(pinIndex, active) {
    audio.playPinToggle(pinIndex, active);
    const s = getStrings(currentLocale);
    hud.showToast(active ? s.toastPinActive(pinIndex + 1) : s.toastPinMuted(pinIndex + 1));
  },
};

function startSession(mode: PlayMode = "puzzle", chamberIdx = 0): void {
  audio.unlock();
  state.phase = "playing";
  state.driveRunning = true;
  loadChamber(state, chamberIdx, mode);
  rebuildChamberVisuals();
  presentation.reset(captureRenderPose());
  setCameraPreset("home");
  audio.playCombChime(3, true);
}

function restartSession(seed?: number, autoPlay = true): void {
  if (typeof seed === "number" && Number.isSafeInteger(seed)) {
    state.seed = seed;
  }
  state.tick = 0;
  state.windPhase = 0;
  state.driveVelocity = 1.0;
  state.driveRunning = true;
  state.paceMultiplier = 1.0;
  state.pendulumAngle = 0;
  state.pendulumVel = 0;
  state.balancePhase = 0;
  state.placedGears = 0;
  state.score = 0;
  state.solvedChambers = 0;
  state.events.length = 0;
  state.phase = autoPlay ? "playing" : "menu";
  loadChamber(state, 0, "puzzle");
  rebuildChamberVisuals();
  presentation.reset(captureRenderPose());
  if (autoPlay) {
    setCameraPreset("home");
  } else {
    setCameraPose(MENU_POSE);
  }
}

const hud = createHudController({
  onStart(mode) {
    startSession(mode, 0);
  },
  onSelectGear(teeth) {
    audio.unlock();
    state.selectedTeeth = teeth;
  },
  onTogglePlay() {
    audio.unlock();
    state.driveRunning = !state.driveRunning;
  },
  onCyclePace() {
    audio.unlock();
    const steps = [0.5, 1, 1.75];
    const nextIdx = (steps.indexOf(state.paceMultiplier) + 1) % steps.length;
    state.paceMultiplier = steps[nextIdx]!;
  },
  onToggleSound() {
    audio.setEnabled(!audio.isEnabled());
  },
  onToggleMood() {
    audio.unlock();
    tuning.studioBackdrop = tuning.studioBackdrop >= 0.5 ? 0.0 : 1.0;
    applyStudioMood();
  },
  onSelectPreset(preset) {
    audio.unlock();
    setCameraPreset(preset);
  },
  onRestart() {
    audio.unlock();
    if (state.mode === "zen") {
      loadChamber(state, 0, "zen");
    } else {
      loadChamber(state, state.chamberIndex, "puzzle");
    }
    rebuildChamberVisuals();
    presentation.reset(captureRenderPose());
  },
  onToggleMode() {
    audio.unlock();
    if (state.mode === "puzzle") {
      loadChamber(state, state.chamberIndex, "zen");
    } else {
      loadChamber(state, Math.min(state.solvedChambers, CHAMBERS.length - 1), "puzzle");
    }
    rebuildChamberVisuals();
    presentation.reset(captureRenderPose());
  },
  onJumpChamber(index) {
    audio.unlock();
    loadChamber(state, index, "puzzle");
    rebuildChamberVisuals();
    presentation.reset(captureRenderPose());
    setCameraPreset("home");
  },
  onNextChamber() {
    audio.unlock();
    if (state.chamberIndex < CHAMBERS.length - 1) {
      loadChamber(state, state.chamberIndex + 1, "puzzle");
      rebuildChamberVisuals();
      presentation.reset(captureRenderPose());
      setCameraPreset("home");
    }
  },
  onWindDragStart() {
    audio.unlock();
    holdingWindRoller = true;
    windRollerRate = 0;
  },
  onWindDragDelta(deltaPhase, velocity) {
    manualPhaseDelta += deltaPhase;
    windRollerRate = velocity;
  },
  onWindDragEnd(releaseVelocity) {
    holdingWindRoller = false;
    state.driveVelocity = clamp(releaseVelocity, -6, 6);
  },
  onWindTapSurge() {
    audio.unlock();
    state.driveVelocity = clamp(state.driveVelocity + 2.6 * tuning.windingTorque, -6, 6);
    audio.playWindRatchet(0.85, 1);
  },
});

function setLocale(next: Locale): void {
  currentLocale = next;
  hud.setLocale(next);
}
setLocale(currentLocale);

// =========================================================================
// 6. DIRECT 3D RAYCAST INTERACTION, POINTER ORBIT & KEYBOARD CONTROLS
// =========================================================================
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();
let hoveredNodeId: string | null = null;
let hoveredPinIndex: number | null = null;

function pickInteractive(clientX: number, clientY: number): {
  kind: "socket" | "clutch" | "combPin";
  nodeId?: string;
  pinIndex?: number;
} | null {
  const rect = canvas!.getBoundingClientRect();
  ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);

  const targets = [...gearRig.interactMeshes, ...combRig.pinHitMeshes];
  const hits = raycaster.intersectObjects(targets, false);
  if (hits.length === 0) return null;
  const ud = hits[0]!.object.userData as {
    interactKind?: "socket" | "clutch" | "combPin";
    nodeId?: string;
    pinIndex?: number;
  };
  if (!ud.interactKind) return null;
  return { kind: ud.interactKind, nodeId: ud.nodeId, pinIndex: ud.pinIndex };
}

function handleInteractiveClick(clientX: number, clientY: number): boolean {
  if (state.phase !== "playing") return false;
  const hit = pickInteractive(clientX, clientY);
  if (!hit) return false;
  audio.unlock();
  if (hit.kind === "socket" && hit.nodeId) {
    placeOrToggleSocketGear(state, hit.nodeId, state.selectedTeeth, simCallbacks);
    return true;
  }
  if (hit.kind === "clutch" && hit.nodeId) {
    toggleClutch(state, hit.nodeId, simCallbacks);
    return true;
  }
  if (hit.kind === "combPin" && typeof hit.pinIndex === "number") {
    toggleCombPin(state, hit.pinIndex, simCallbacks);
    return true;
  }
  return false;
}

function focusDoubleClick(clientX: number, clientY: number): void {
  const rect = canvas!.getBoundingClientRect();
  ndc.x = ((clientX - rect.left) / rect.width) * 2 - 1;
  ndc.y = -((clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(ndc, camera);
  const hits = raycaster.intersectObject(chronometerRoot, true);
  if (hits.length === 0) return;
  const p = hits[0]!.point;
  camTarget.x = clamp(p.x, -300, 300);
  camTarget.y = clamp(p.y, -280, 240);
  camTarget.z = clamp(p.z, -140, 140);
  camTarget.zoom = clamp(camCurrent.zoom * 1.75, 1.55, 4.4);
}

interface PointerTrack {
  x: number;
  y: number;
  pan: boolean;
  drag: number;
}
const activePointers = new Map<number, PointerTrack>();
let lastTapTime = 0;
let lastTapPos: { x: number; y: number } | null = null;

function twoFingerMetrics(): { x: number; y: number; dist: number } {
  const [a, b] = activePointers.values();
  return {
    x: (a!.x + b!.x) * 0.5,
    y: (a!.y + b!.y) * 0.5,
    dist: Math.hypot(a!.x - b!.x, a!.y - b!.y),
  };
}

canvas.addEventListener("contextmenu", (ev) => ev.preventDefault());

canvas.addEventListener("pointerdown", (ev) => {
  audio.unlock();
  canvas.setPointerCapture(ev.pointerId);
  hud.toggleHelp(false);
  activePointers.set(ev.pointerId, {
    x: ev.clientX,
    y: ev.clientY,
    pan: ev.button !== 0 || ev.shiftKey,
    drag: 0,
  });
  if (activePointers.size > 1) {
    for (const p of activePointers.values()) p.drag = 20;
  }
});

canvas.addEventListener("pointermove", (ev) => {
  const ptr = activePointers.get(ev.pointerId);
  if (!ptr) {
    if (state.phase === "playing") {
      const hit = pickInteractive(ev.clientX, ev.clientY);
      hoveredNodeId = hit && (hit.kind === "socket" || hit.kind === "clutch") ? (hit.nodeId ?? null) : null;
      hoveredPinIndex = hit && hit.kind === "combPin" ? (hit.pinIndex ?? null) : null;
      canvas.classList.toggle("is-hover-interactive", Boolean(hit));
    } else {
      hoveredNodeId = null;
      hoveredPinIndex = null;
      canvas.classList.remove("is-hover-interactive");
    }
    return;
  }

  const prevPinch = activePointers.size === 2 ? twoFingerMetrics() : null;
  const dx = ev.clientX - ptr.x;
  const dy = ev.clientY - ptr.y;
  ptr.x = ev.clientX;
  ptr.y = ev.clientY;
  ptr.drag += Math.hypot(dx, dy);

  if (prevPinch) {
    const nextPinch = twoFingerMetrics();
    zoomCameraAt(nextPinch.x, nextPinch.y, nextPinch.dist / Math.max(1, prevPinch.dist));
    panCamera(nextPinch.x - prevPinch.x, nextPinch.y - prevPinch.y);
  } else if (ptr.pan || ev.shiftKey) {
    panCamera(dx, dy);
  } else {
    const sens = 3.6 / Math.max(520, Math.min(window.innerWidth, window.innerHeight));
    camTarget.yaw -= dx * sens;
    camTarget.pitch = clamp(camTarget.pitch + dy * sens, -1.28, 1.28);
  }
});

canvas.addEventListener("pointerup", (ev) => {
  const ptr = activePointers.get(ev.pointerId);
  activePointers.delete(ev.pointerId);
  if (!ptr || ptr.drag >= 6 || ptr.pan) return;

  // Priority 1: direct 3D interaction with Brass Axle Sockets, Clutch Levers, or Comb Chime Pins!
  if (handleInteractiveClick(ev.clientX, ev.clientY)) {
    lastTapTime = 0;
    lastTapPos = null;
    return;
  }

  // Priority 2: double-click anywhere on the chronometer to zoom-focus
  if (
    ev.timeStamp - lastTapTime < 380 &&
    lastTapPos &&
    Math.hypot(lastTapPos.x - ev.clientX, lastTapPos.y - ev.clientY) < 26
  ) {
    focusDoubleClick(ev.clientX, ev.clientY);
    lastTapTime = 0;
    lastTapPos = null;
  } else {
    lastTapTime = ev.timeStamp;
    lastTapPos = { x: ev.clientX, y: ev.clientY };
  }
});

canvas.addEventListener("pointercancel", (ev) => activePointers.delete(ev.pointerId));
canvas.addEventListener("lostpointercapture", (ev) => activePointers.delete(ev.pointerId));

canvas.addEventListener(
  "wheel",
  (ev) => {
    ev.preventDefault();
    const dy = ev.deltaY * (ev.deltaMode === 1 ? 15 : 1);
    zoomCameraAt(ev.clientX, ev.clientY, Math.exp(clamp(-dy * (ev.ctrlKey ? 0.008 : 0.0014), -0.45, 0.45)));
  },
  { passive: false },
);

window.addEventListener("keydown", (ev) => {
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return;
  audio.unlock();
  pressedKeys.add(ev.code);
  const key = ev.key.toLowerCase();

  if (key === " " && document.activeElement?.tagName !== "BUTTON") {
    if (state.phase === "menu") startSession("puzzle", 0);
    else state.driveRunning = !state.driveRunning;
    ev.preventDefault();
  } else if (key === "r" || key === "home") {
    setCameraPreset("home");
    hud.toggleHelp(false);
    ev.preventDefault();
  } else if (key === "1") {
    setCameraPreset("comb");
  } else if (key === "2") {
    setCameraPreset("escapement");
  } else if (key === "3") {
    setCameraPreset("vault");
  } else if (key === "4") {
    setCameraPreset("whole");
  } else if (key === "h" || key === "?") {
    hud.toggleHelp();
  } else if (key === "s") {
    audio.setEnabled(!audio.isEnabled());
  } else if (key === "n") {
    tuning.studioBackdrop = tuning.studioBackdrop >= 0.5 ? 0.0 : 1.0;
    applyStudioMood();
  } else if (key === "z") {
    state.selectedTeeth = 12;
  } else if (key === "x") {
    state.selectedTeeth = 18;
  } else if (key === "c") {
    state.selectedTeeth = 24;
  } else if (key === "q" || key === "e") {
    const order: GearTeeth[] = [12, 18, 24];
    const idx = order.indexOf(state.selectedTeeth);
    state.selectedTeeth = order[(idx + (key === "e" ? 1 : 2)) % 3]!;
  } else if (key === "escape") {
    hud.toggleHelp(false);
  }
});

window.addEventListener("keyup", (ev) => {
  pressedKeys.delete(ev.code);
});

function readKeyboardWindInput(): number {
  let w = 0;
  if (pressedKeys.has("ArrowRight") || pressedKeys.has("KeyD") || pressedKeys.has("KeyW") || pressedKeys.has("ArrowUp")) {
    w += 1;
  }
  if (pressedKeys.has("ArrowLeft") || pressedKeys.has("KeyA") || pressedKeys.has("ArrowDown")) {
    w -= 1;
  }
  return w;
}

// =========================================================================
// 7. CONFIG PATCHING, WORKBENCH BRIDGE & window.__PRESSMAKE__ HOOK
// =========================================================================
function applyConfigPatch(patch: Record<string, unknown>): Tuning {
  for (const spec of config.specs) {
    const key = spec.key as keyof Tuning;
    const raw = patch[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) continue;
    const snapped = spec.min + Math.round((clamp(raw, spec.min, spec.max) - spec.min) / spec.step) * spec.step;
    tuning[key] = Number(snapped.toFixed(2));
  }
  applyStudioMood();
  return { ...tuning };
}

function getGpuInfo(): { renderer: string; vendor: string } {
  const gl = renderer.getContext();
  const dbg = gl.getExtension("WEBGL_debug_renderer_info");
  return {
    renderer: dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER)),
    vendor: dbg ? String(gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL)) : String(gl.getParameter(gl.VENDOR)),
  };
}

let smoothedFps = 60;

function getSnapshot() {
  const audioTel = audio.getTelemetry();
  return {
    schemaVersion: 1 as const,
    phase: state.phase,
    seed: state.seed,
    sceneId: state.sceneId,
    tick: state.tick,
    metrics: {
      playerX: Number((state.windPhase * 42).toFixed(3)),
      playerY: Number((state.pendulumAngle * 24 + state.chamberIndex * 18).toFixed(3)),
      chamber: state.chamberIndex + 1,
      solvedChambers: state.solvedChambers,
      placedGears: state.placedGears,
      windPhase: Number(state.windPhase.toFixed(4)),
      vaultCharge: Number(state.vaultCharge.toFixed(3)),
      vaultBloom: Number(state.vaultBloom.toFixed(3)),
      score: state.score,
      mode: state.mode,
      fps: Math.round(smoothedFps),
      audioContextState: audioTel.audioContextState,
      audioUnlocked: audioTel.audioUnlocked,
      audioCueCount: audioTel.audioCueCount,
      audioOutputPeak: audioTel.audioOutputPeak,
    },
    recentEvents: [...state.events],
  };
}

const pressmakeHook = {
  schemaVersion: 1,
  isReady: () => ready,
  getSnapshot,
  getState: getSnapshot,
  start: () => startSession("puzzle", 0),
  restart: (seed?: number | { seed?: number; sceneId?: string }, autoPlay = true) => {
    if (typeof seed === "object" && seed !== null) {
      if (typeof seed.sceneId === "string" && seed.sceneId.trim()) state.sceneId = seed.sceneId.trim();
      restartSession(seed.seed, autoPlay);
    } else {
      restartSession(seed, autoPlay);
    }
    return getSnapshot();
  },
  reset: (seed?: number) => {
    restartSession(seed, false);
    return getSnapshot();
  },
  setAutomaticStep(enabled: boolean) {
    automaticStep = Boolean(enabled);
    accumulator = 0;
  },
  step(ticks = 1, windInput = 0) {
    const count = Number.isFinite(ticks) ? clamp(Math.floor(ticks), 0, 3600) : 0;
    for (let i = 0; i < count; i++) {
      presentation.capture(captureRenderPose());
      stepSimulation(
        state,
        FIXED_DT,
        tuning,
        { windInput, holdingWindRoller: false, manualPhaseDelta: 0 },
        simCallbacks,
      );
      samplePlaytestSimulationTick();
    }
    presentation.reset(captureRenderPose());
    hud.sync(state, tuning, audio.isEnabled());
    return getSnapshot();
  },
  applyConfigPatch,
  setConfig(next: Record<string, unknown>) {
    const values =
      next && typeof next.values === "object" && next.values !== null
        ? (next.values as Record<string, unknown>)
        : next;
    return applyConfigPatch(values);
  },
  setLocale(loc: string) {
    const normalized = normalizeLocale(loc);
    if (normalized) setLocale(normalized);
    return currentLocale;
  },
  getLocale: () => currentLocale,
  // Curated studio & verification helpers
  setCameraPreset,
  setCameraPose,
  selectGear(teeth: GearTeeth) {
    state.selectedTeeth = teeth;
  },
  clickSocket(nodeId: string, teeth?: GearTeeth) {
    audio.unlock();
    return placeOrToggleSocketGear(state, nodeId, teeth ?? state.selectedTeeth, simCallbacks);
  },
  clickClutch(nodeId: string) {
    audio.unlock();
    return toggleClutch(state, nodeId, simCallbacks);
  },
  clickCombPin(pinIndex: number) {
    audio.unlock();
    return toggleCombPin(state, pinIndex, simCallbacks);
  },
  setChamber(index: number) {
    loadChamber(state, index, "puzzle");
    rebuildChamberVisuals();
    presentation.reset(captureRenderPose());
  },
  setMode(mode: PlayMode) {
    loadChamber(state, state.chamberIndex, mode);
    rebuildChamberVisuals();
    presentation.reset(captureRenderPose());
  },
  enterCleanCover: () => hud.setCleanCover(true),
  restoreCleanCover: () => hud.setCleanCover(false),
  getGpuInfo,
};

(window as Window & { __PRESSMAKE__?: typeof pressmakeHook }).__PRESSMAKE__ = pressmakeHook;

const unsubLocale = subscribeLocaleChange((nextLocale) => setLocale(nextLocale));
const cleanupBridge = initAtelierPreviewBridge({
  getState: () => state,
  getTuning: () => ({ ...tuning }),
  applyTuningPatch: (patch) => {
    applyConfigPatch({ ...patch });
  },
  specs: config.specs as readonly TuningSpecLike[],
  isReady: () => ready,
  clearInputs: () => {
    pressedKeys.clear();
    holdingWindRoller = false;
    manualPhaseDelta = 0;
  },
  suspendAudio: () => audio.suspend(),
  restartRun: (seed, autoPlay) => restartSession(seed, autoPlay),
  enterCleanCover: () => hud.setCleanCover(true),
  restoreCleanCover: () => hud.setCleanCover(false),
});

// =========================================================================
// 8. MAIN FIXED-STEP INTERPOLATED RENDER LOOP
// =========================================================================
let rafId = 0;
let lastFrameMs = 0;
const lookTarget = new THREE.Vector3();

function renderFrame(nowMs: number): void {
  const dt = lastFrameMs ? clamp((nowMs - lastFrameMs) * 0.001, 0.001, 0.08) : FIXED_DT;
  lastFrameMs = nowMs;
  smoothedFps = smoothedFps * 0.9 + (1 / dt) * 0.1;
  elapsedTime += dt;

  if (automaticStep && !document.hidden) {
    accumulator += dt;
    const kbWind = readKeyboardWindInput();
    while (accumulator >= FIXED_DT) {
      const stepManualDelta = manualPhaseDelta;
      manualPhaseDelta = 0;
      stepSimulation(
        state,
        FIXED_DT,
        tuning,
        {
          windInput: holdingWindRoller ? windRollerRate : kbWind * 1.4,
          holdingWindRoller,
          manualPhaseDelta: stepManualDelta,
        },
        simCallbacks,
      );
      presentation.capture(captureRenderPose());
      samplePlaytestSimulationTick();
      accumulator -= FIXED_DT;
    }
  }

  const pose = automaticStep
    ? presentation.sample(accumulator, FIXED_DT)
    : captureRenderPose();

  // Smooth orthographic studio camera damping
  const camLerp = 1 - Math.exp(-dt * (activePointers.size > 0 ? 24 : 9.5));
  camCurrent.x += (camTarget.x - camCurrent.x) * camLerp;
  camCurrent.y += (camTarget.y - camCurrent.y) * camLerp;
  camCurrent.z += (camTarget.z - camCurrent.z) * camLerp;
  camCurrent.yaw += (camTarget.yaw - camCurrent.yaw) * camLerp;
  camCurrent.pitch += (camTarget.pitch - camCurrent.pitch) * camLerp;
  camCurrent.zoom += (camTarget.zoom - camCurrent.zoom) * camLerp;

  lookTarget.set(camCurrent.x, camCurrent.y, camCurrent.z);
  camera.position
    .setFromSphericalCoords(2100, Math.PI * 0.5 - camCurrent.pitch, camCurrent.yaw)
    .add(lookTarget);
  camera.lookAt(lookTarget);

  // Portrait mobile gets tighter framing so the chronometer dominates the 390x844 screen!
  const baseOrthoExtent = pixelH > pixelW ? 720 : 850;
  const worldPerPixel = baseOrthoExtent / Math.min(pixelW, pixelH) / camCurrent.zoom;
  camera.left = -pixelW * worldPerPixel * 0.5;
  camera.right = -camera.left;
  camera.top = pixelH * worldPerPixel * 0.5;
  camera.bottom = -camera.top;
  camera.updateProjectionMatrix();

  // Update 3D horological rigs
  const activeDef = getActiveChamber(state.chamberIndex, state.mode);
  plinthRig.update(pose.windPhase, pose.balancePhase, pose.pendulumAngle, state.driveVelocity);
  combRig.update(
    pose.stylusAngleDeg,
    state.combPins,
    activeDef.targetCombPins,
    state.combPinFlash,
    hoveredPinIndex,
    elapsedTime,
  );
  vaultRig.update(pose.vaultBloom, pose.vaultCharge, pose.windPhase, elapsedTime);
  const canFitHover = hoveredNodeId ? canFitGearOnSocket(state, hoveredNodeId, state.selectedTeeth) : false;
  const wouldMeshHover = hoveredNodeId ? wouldMeshOnSocket(state, hoveredNodeId, state.selectedTeeth) : false;
  gearRig.update(state, hoveredNodeId, state.selectedTeeth, canFitHover, wouldMeshHover, elapsedTime);

  // Render through 4x MSAA HalfFloat -> 36-tap spiral HBAO + selective HDR bloom + filmic post-pass
  postPipeline.render(
    renderer,
    scene,
    camera,
    worldPerPixel,
    tuning.ambientOcclusion,
    tuning.studioBackdrop,
    (elapsedTime * 0.13) % 1,
  );

  hud.sync(state, tuning, audio.isEnabled());
  rafId = requestAnimationFrame(renderFrame);
}

window.addEventListener("pagehide", (ev) => {
  if (ev.persisted) return;
  cancelAnimationFrame(rafId);
  unsubLocale();
  cleanupBridge();
  audio.dispose();
  plinthRig.dispose();
  combRig.dispose();
  vaultRig.dispose();
  gearRig.dispose();
  postPipeline.dispose();
  materials.dispose();
  ivoryIbl.dispose();
  noirIbl.dispose();
  renderer.dispose();
});

rafId = requestAnimationFrame(renderFrame);
