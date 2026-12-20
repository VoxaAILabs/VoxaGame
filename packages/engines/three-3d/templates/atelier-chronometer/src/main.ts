import * as THREE from "three";
import { createFixedStepPresentation, samplePlaytestSimulationTick } from "@pressmake/game-sdk";
import {
  createVoxaPlayRuntime,
  loseCanvasWebGLContext,
  type PlayDeclarations,
} from "@pressmake/game-sdk/voxa-play";
import config from "./config.json";
import { createHorologyAudio } from "./audio/horologyAudio.ts";
import { createChronometerSculpture } from "./horology/chronometerSculpture.ts";
import { DRUM_PIN_COUNT } from "./horology/musicalCarillon.ts";
import {
  getStrings,
  normalizeLocale,
  resolveInitialLocale,
  subscribeLocaleChange,
  type Locale,
} from "./locale.ts";
import { initAtelierPreviewBridge, type TuningSpecLike } from "./previewBridge.ts";
import {
  advanceTrial,
  applyManualWindDelta,
  applyMelodyPreset,
  clamp,
  createInitialSimulation,
  FIXED_DT,
  getActiveTrial,
  pluckCombTine,
  setPlayMode,
  shiftClutch,
  stepMicrometer,
  stepSimulation,
  toggleDrumPin,
} from "./simulation/chronometerSim.ts";
import { createStudioMaterialLibrary } from "./studio/alloyMaterials.ts";
import { createPostPipeline } from "./studio/postPipeline.ts";
import { createStudioSoftboxIbl } from "./studio/studioIbl.ts";
import type {
  CameraPresetId,
  ClutchId,
  InteractiveTargetScreenPos,
  MelodyPresetId,
  PlayMode,
  SimCallbacks,
  Tuning,
} from "./types.ts";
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
  // Hero front museum portrait framing the full 49-gear cantilevered sculpture + monolithic slate plinth with clean space above bottom dock
  home: { x: 24, y: -38, z: 0, yaw: -0.05, pitch: 0.04, zoom: 1.15 },
  // Extreme Leica 100mm APO-Macro of the 128-tine tapered steel comb, free-tip stylus & turned 16-pin brass music drum
  comb: { x: 224, y: 74, z: 22, yaw: 0.28, pitch: 0.12, zoom: 2.38 },
  // Macro of the twin-axis flying tourbillon, blued balance wheel, turned micrometer & crank-slider
  tourbillon: { x: -16, y: -162, z: 118, yaw: -0.22, pitch: 0.15, zoom: 2.62 },
  // Macro of the central meshed involute gear cascade, copper roller chains & 3 clutch levers
  geartrain: { x: -64, y: 24, z: 72, yaw: -0.18, pitch: 0.10, zoom: 2.15 },
  // Rear 180-deg exhibition architecture showing stepped German-silver rear bridges, conduits & rear comb ribs
  back: { x: 6, y: -32, z: -64, yaw: Math.PI - 0.16, pitch: 0.08, zoom: 1.12 },
  // Dramatic 3/4 gallery perspective highlighting 5-layer Z-depth & monolithic slate pedestal
  whole: { x: 18, y: -36, z: -12, yaw: -0.44, pitch: 0.16, zoom: 1.09 },
};

const MENU_POSE: CameraPose = { x: -46, y: -34, z: 0, yaw: -0.08, pitch: 0.04, zoom: 1.12 };

interface RenderPoseSnapshot {
  masterPhase: number;
  ratioTrainPhase: number;
  harmonicDrumPhase: number;
  tourbillonPhase: number;
  crankPhase: number;
  balancePhase: number;
  pendulumAngle: number;
  combSweepAngleDeg: number;
}

const canvas = document.getElementById("stage-canvas") as HTMLCanvasElement | null;
if (!canvas) throw new Error("Missing #stage-canvas");

// =========================================================================
// 1. RENDERER, ORTHOGRAPHIC LEICA MACRO CAMERA, 10-SOFTBOX HDRI & LIGHTS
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
const camera = new THREE.OrthographicCamera(-512, 512, 512, -512, 20, 4800);

const galleryIbl = createStudioSoftboxIbl("gallery");
const obsidianIbl = createStudioSoftboxIbl("obsidian");
scene.environment = galleryIbl;
scene.environmentIntensity = 0.80;

// Primary Leica key softbox directional light with 3072x3072 razor-crisp PCFSoft shadow map
const keyLight = new THREE.DirectionalLight(0xFFF6EC, 1.98);
keyLight.position.set(1180, 920, 1480);
keyLight.target.position.set(20, -20, 0);
keyLight.castShadow = true;
keyLight.shadow.mapSize.set(3072, 3072);
keyLight.shadow.bias = -0.00011;
keyLight.shadow.normalBias = 0.56;
keyLight.shadow.camera.left = -580;
keyLight.shadow.camera.right = 580;
keyLight.shadow.camera.top = 520;
keyLight.shadow.camera.bottom = -520;
keyLight.shadow.camera.near = 320;
keyLight.shadow.camera.far = 3600;
keyLight.shadow.camera.updateProjectionMatrix();
scene.add(keyLight, keyLight.target);

// Subtle cool lens-side studio fill
const fillLight = new THREE.DirectionalLight(0xEDF3FA, 0.22);
fillLight.position.set(-760, 120, 1180);
scene.add(fillLight);

// Dual-side razor architectural rim lights (boost smoothly in Obsidian Dark Gallery mode!)
const rimLightRight = new THREE.DirectionalLight(0xEAF2FF, 0.36);
rimLightRight.position.set(920, 420, -1080);
scene.add(rimLightRight);

const rimLightLeft = new THREE.DirectionalLight(0xFFF0DB, 0.24);
rimLightLeft.position.set(-960, 260, -960);
scene.add(rimLightLeft);

// =========================================================================
// 2. MATERIALS, 49-GEAR SCULPTURE & 36-TAP HBAO POST PIPELINE
// =========================================================================
const materials = createStudioMaterialLibrary();
const postPipeline = createPostPipeline(renderer, camera.far - camera.near);
const sculpture = createChronometerSculpture(materials);
scene.add(sculpture.root);

// =========================================================================
// 3. STATE, TUNING, AUDIO & BILINGUAL LOCALE
// =========================================================================
const params = new URLSearchParams(window.location.search);
const initialSeed = Number(params.get("seed") ?? 42);
const initialSceneId = params.get("scene") || "main";

const tuning: Tuning = { ...config.values };
let currentLocale: Locale = resolveInitialLocale();
let automaticStep = true;
let accumulator = 0;
let ready = true;
let smoothedFps = 60;
let activePreset: CameraPresetId = "home";
let currentObsidianMix = clamp(tuning.studioBackdrop, 0, 1);

const audio = createHorologyAudio();
const isEmbeddedPlay =
  window.parent !== window ||
  params.has("voxa_mount_id") ||
  params.has("voxa_challenge") ||
  params.has("voxa_release_id") ||
  params.has("voxa_build_id");

const VOXA_PLAY_DECLARATIONS: PlayDeclarations = {
  viewportMode: "responsive",
  minViewport: { width: 360, height: 640 },
  safeArea: true,
  fit: "contain",
  inputCapabilities: [
    { devices: ["touch"], touchPoints: 2, gestures: ["tap", "drag", "pinch"] },
    { devices: ["keyboard", "pointer"], touchPoints: 0, gestures: [] },
  ],
  graphics: { backend: "webgl2", memoryRisk: "medium" },
  audio: { required: false, supportsMute: true },
  requiredFeatures: [],
  lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 5000 },
  replay: { mode: "native" },
  experience: {
    start: "Tap Enter Atelier on the museum title screen",
    coreAction: "Wind the crown, shift brass clutches, toggle drum pins, and strum steel comb tines",
    observableResult: "The horological gear train accelerates and plays carillon harmonics",
    restart: "Trigger Replay to reset the chronometer simulation",
  },
};

const state = createInitialSimulation(
  Number.isSafeInteger(initialSeed) ? initialSeed : 42,
  initialSceneId,
);

function captureRenderPose(): RenderPoseSnapshot {
  return {
    masterPhase: state.masterPhase,
    ratioTrainPhase: state.ratioTrainPhase,
    harmonicDrumPhase: state.harmonicDrumPhase,
    tourbillonPhase: state.tourbillonPhase,
    crankPhase: state.crankPhase,
    balancePhase: state.balancePhase,
    pendulumAngle: state.pendulumAngle,
    combSweepAngleDeg: state.combSweepAngleDeg,
  };
}

const presentation = createFixedStepPresentation<RenderPoseSnapshot>(
  captureRenderPose(),
  (s) => ({ ...s }),
  (a, b, alpha) => ({
    masterPhase: a.masterPhase + (b.masterPhase - a.masterPhase) * alpha,
    ratioTrainPhase: a.ratioTrainPhase + (b.ratioTrainPhase - a.ratioTrainPhase) * alpha,
    harmonicDrumPhase: a.harmonicDrumPhase + (b.harmonicDrumPhase - a.harmonicDrumPhase) * alpha,
    tourbillonPhase: a.tourbillonPhase + (b.tourbillonPhase - a.tourbillonPhase) * alpha,
    crankPhase: a.crankPhase + (b.crankPhase - a.crankPhase) * alpha,
    balancePhase: a.balancePhase + (b.balancePhase - a.balancePhase) * alpha,
    pendulumAngle: a.pendulumAngle + (b.pendulumAngle - a.pendulumAngle) * alpha,
    combSweepAngleDeg: a.combSweepAngleDeg + (b.combSweepAngleDeg - a.combSweepAngleDeg) * alpha,
  }),
);

// =========================================================================
// 4. CAMERA STATE & VIEWPORT SIZING (Retina Macro Studio Pixel Budget)
// =========================================================================
const camCurrent: CameraPose = { ...MENU_POSE };
const camTarget: CameraPose = { ...MENU_POSE };
let renderW = 1;
let renderH = 1;

function resizeViewport(): void {
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  const pixelBudget = w < 700 ? 2.4e6 : 4.4e6;
  const dpr = Math.min(
    Math.max(window.devicePixelRatio || 1, 1.35),
    Math.sqrt(pixelBudget / (w * h)),
  );
  renderW = Math.max(1, Math.round(w * dpr));
  renderH = Math.max(1, Math.round(h * dpr));
  renderer.setSize(renderW, renderH, false);
  postPipeline.setSize(renderW, renderH);
}
resizeViewport();
window.addEventListener("resize", resizeViewport);

function setCameraPreset(preset: CameraPresetId, instant = false): void {
  const p = CAMERA_PRESETS[preset];
  if (!p) return;
  activePreset = preset;
  camTarget.x = p.x;
  camTarget.y = p.y;
  camTarget.z = p.z;
  camTarget.pitch = p.pitch;
  camTarget.zoom = p.zoom;
  // Shortest-arc yaw unwrap so orbiting back -> home never spins wildly
  camCurrent.yaw =
    p.yaw + Math.atan2(Math.sin(camCurrent.yaw - p.yaw), Math.cos(camCurrent.yaw - p.yaw));
  camTarget.yaw = p.yaw;
  if (instant) {
    Object.assign(camCurrent, camTarget);
  }
}

function setCameraPose(pose: Partial<CameraPose>, instant = false): void {
  if (typeof pose.x === "number") camTarget.x = pose.x;
  if (typeof pose.y === "number") camTarget.y = pose.y;
  if (typeof pose.z === "number") camTarget.z = pose.z;
  if (typeof pose.yaw === "number") camTarget.yaw = pose.yaw;
  if (typeof pose.pitch === "number") camTarget.pitch = clamp(pose.pitch, -1.5, 1.5);
  if (typeof pose.zoom === "number") camTarget.zoom = clamp(pose.zoom, 0.45, 7.5);
  if (instant) {
    Object.assign(camCurrent, camTarget);
  }
}

// =========================================================================
// 5. SIMULATION CALLBACKS & HUD CONTROLLER
// =========================================================================
let hud: ReturnType<typeof createHudController>;

const simCallbacks: SimCallbacks = {
  onEscapementTick(isTock, speed) {
    audio.playEscapementTick(isTock, speed);
  },
  onWindRatchet(intensity, dir) {
    audio.playWindRatchet(intensity, dir);
  },
  onClutchShift(id, detent) {
    audio.playClutchShift(id, detent);
    const t = getStrings(currentLocale);
    const label =
      id === "tempo"
        ? t.tempoDetentLabels[detent] ?? ""
        : id === "harmony"
          ? t.harmonyDetentLabels[detent] ?? ""
          : t.tourbillonDetentLabels[detent] ?? "";
    hud.showToast(t.toastClutch(id, label));
  },
  onMicrometerClick(step) {
    audio.playMicrometerClick(step);
    const t = getStrings(currentLocale);
    hud.showToast(t.toastMicrometer(t.micrometerLabels[step]));
  },
  onDrumPinToggle(pinIndex, active) {
    audio.playDrumPinToggle(pinIndex, active);
    const t = getStrings(currentLocale);
    hud.showToast(t.toastDrumPin(pinIndex, active));
  },
  onCombPluck(tineIndex, velocity, fromUser) {
    audio.playCombTine(tineIndex, velocity, fromUser);
  },
  onTrialLocked(trialIndex) {
    const t = getStrings(currentLocale);
    const trial = getActiveTrial(state);
    void trialIndex;
    hud.showToast(t.toastResonanceUnlocked(trial.roman));
  },
  onClimaxTrigger() {
    audio.playClimaxFanfare();
  },
};

// Wind roller drag state
let windDrag: { pointerId: number; x: number; t: number; rate: number } | null = null;
let holdingWind = false;
let windRate = 0;
let manualDeltaPending = 0;

function startSession(mode: PlayMode = "perform"): void {
  if (!voxaPlay.audio.muted) audio.unlock();
  state.phase = "playing";
  setPlayMode(state, mode, 0);
  setCameraPreset("home", false);
  hud.sync(state, tuning, audio.isEnabled(), activePreset);
  voxaPlay.notifyStarted();
}

function restartSession(seed?: number, autoPlay = true): void {
  const nextSeed = typeof seed === "number" && Number.isSafeInteger(seed) ? seed : state.seed;
  const fresh = createInitialSimulation(nextSeed, state.sceneId);
  Object.assign(state, fresh);
  state.phase = autoPlay ? "playing" : "menu";
  setCameraPreset("home", true);
  if (!autoPlay) Object.assign(camTarget, MENU_POSE);
  presentation.reset(captureRenderPose());
  hud.sync(state, tuning, audio.isEnabled(), activePreset);
}

function applyConfigPatch(patch: Record<string, unknown>): Tuning {
  if (typeof patch.windingTorque === "number" && Number.isFinite(patch.windingTorque)) {
    tuning.windingTorque = clamp(patch.windingTorque, 0.5, 2.0);
  }
  if (typeof patch.chimeResonance === "number" && Number.isFinite(patch.chimeResonance)) {
    tuning.chimeResonance = clamp(patch.chimeResonance, 0, 1.6);
    audio.setResonance(tuning.chimeResonance);
  }
  if (typeof patch.studioBackdrop === "number" && Number.isFinite(patch.studioBackdrop)) {
    tuning.studioBackdrop = clamp(patch.studioBackdrop, 0, 1);
  }
  if (typeof patch.mechanismPace === "number" && Number.isFinite(patch.mechanismPace)) {
    tuning.mechanismPace = clamp(patch.mechanismPace, 0.25, 2.0);
  }
  if (typeof patch.ambientOcclusion === "number" && Number.isFinite(patch.ambientOcclusion)) {
    tuning.ambientOcclusion = clamp(patch.ambientOcclusion, 0, 1.6);
  }
  hud.sync(state, tuning, audio.isEnabled(), activePreset);
  return { ...tuning };
}

function setLocale(next: Locale): void {
  currentLocale = next;
  hud.applyLocale(currentLocale);
  hud.sync(state, tuning, audio.isEnabled(), activePreset);
}

hud = createHudController({
  onStart(mode) {
    startSession(mode);
  },
  onModeChange(mode) {
    audio.unlock();
    setPlayMode(state, mode, 0);
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
  },
  onSelectMelody(preset: MelodyPresetId) {
    audio.unlock();
    applyMelodyPreset(state, preset);
    const t = getStrings(currentLocale);
    hud.showToast(t.toastMelody(t.melodies[preset]));
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
  },
  onTogglePlay() {
    audio.unlock();
    state.driveRunning = !state.driveRunning;
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
  },
  onCycleTempoClutch() {
    audio.unlock();
    shiftClutch(state, "tempo", simCallbacks);
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
  },
  onToggleSound() {
    const nextMuted = audio.isEnabled();
    void voxaPlay.audio.setMuted(nextMuted);
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
  },
  onToggleMood() {
    const next = tuning.studioBackdrop >= 0.5 ? 0 : 1;
    applyConfigPatch({ studioBackdrop: next });
  },
  onToggleLocale() {
    setLocale(currentLocale === "zh-CN" ? "en" : "zh-CN");
  },
  onResetView() {
    setCameraPreset("home", false);
  },
  onSelectPreset(preset) {
    setCameraPreset(preset, false);
  },
  onNextTrial() {
    audio.unlock();
    advanceTrial(state);
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
  },
  onWindStart(clientX, pointerId, timeStamp) {
    audio.unlock();
    windDrag = { pointerId, x: clientX, t: timeStamp, rate: 0 };
    holdingWind = true;
    windRate = 0;
  },
  onWindMove(clientX, pointerId, timeStamp) {
    if (!windDrag || windDrag.pointerId !== pointerId) return;
    const dx = clientX - windDrag.x;
    const dtSec = clamp((timeStamp - windDrag.t) * 0.001, 0.008, 0.085);
    const delta = clamp(dx * 0.028 * tuning.windingTorque, -0.55, 0.55);
    windDrag.rate = 0.48 * windDrag.rate + 0.52 * clamp(delta / dtSec, -5.5, 5.5);
    windDrag.x = clientX;
    windDrag.t = timeStamp;
    windRate = windDrag.rate;
    manualDeltaPending += delta;
    applyManualWindDelta(state, delta, windRate, simCallbacks);
  },
  onWindEnd(pointerId, timeStamp) {
    if (!windDrag || windDrag.pointerId !== pointerId) return;
    const decay = Math.exp(-(timeStamp - windDrag.t) * 0.008);
    state.driveVelocity = clamp(windDrag.rate * decay, -5.5, 5.5);
    windDrag = null;
    holdingWind = false;
    windRate = 0;
  },
  onWindClick() {
    audio.unlock();
    applyManualWindDelta(state, 0.45, 2.4, simCallbacks);
  },
});

hud.applyLocale(currentLocale);
audio.setResonance(tuning.chimeResonance);
hud.sync(state, tuning, audio.isEnabled(), activePreset);

// =========================================================================
// 6. DIRECT 3D RAYCAST INTERACTION ON CANVAS (Zero JS Backdoors!)
//    - Click 3D Clutch Levers -> Shift gear ratios / carillon / tourbillon
//    - Click or Drag across 128 Tapered Steel Comb Tines -> Live glissando strum!
//    - Click 16 Rotary Drum Brass Pins -> Program repeating carillon beats!
//    - Click Balance Micrometer Screw -> Trim escapement frequency (-1 / 0 / +1)
//    - Drag 3D Knurled Winding Crown -> Direct physical winding with flywheel inertia
//    - Drag empty canvas / chassis -> Smooth 3D orbit (Shift/Right-drag pan, wheel zoom)
// =========================================================================
const raycaster = new THREE.Raycaster();
const ndc = new THREE.Vector2();

interface RayHitInfo {
  readonly kind: "clutch" | "crown" | "micrometer" | "comb" | "drumPin";
  readonly id?: string;
  readonly pinIndex?: number;
  readonly tineIndex?: number;
  readonly point: THREE.Vector3;
}

function raycastInteractive(clientX: number, clientY: number): RayHitInfo | null {
  const rect = canvas!.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  ndc.set(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    1 - ((clientY - rect.top) / rect.height) * 2,
  );
  raycaster.setFromCamera(ndc, camera);

  // Depth-occlusion guard: find nearest visible opaque movement surface so rear views NEVER click through solid plates!
  let nearestOpaqueDist = Infinity;
  const allHits = raycaster.intersectObject(sculpture.root, true);
  for (const ah of allHits) {
    const mesh = ah.object as THREE.Mesh;
    const mat = mesh.material as THREE.Material | undefined;
    if (!mat || !mat.visible) continue;
    if (mat === materials.floorShadowMat || mat === materials.obsidianReflectMat) continue;
    nearestOpaqueDist = ah.distance;
    break;
  }

  const hits = raycaster.intersectObjects(sculpture.interactiveObjects, false);
  for (const h of hits) {
    // Reject any interactive control occluded behind solid front/rear chassis geometry!
    if (h.distance > nearestOpaqueDist + 16.0) continue;
    const u = h.object.userData as {
      interactiveKind?: string;
      clutchId?: ClutchId;
      pinIndex?: number;
      aTine0?: number;
      aTine1?: number;
    };
    if (!u?.interactiveKind) continue;
    if (u.interactiveKind === "clutch" && u.clutchId) {
      return { kind: "clutch", id: u.clutchId, point: h.point };
    }
    if (u.interactiveKind === "drumPin" && typeof u.pinIndex === "number") {
      return { kind: "drumPin", pinIndex: u.pinIndex, point: h.point };
    }
    if (u.interactiveKind === "comb" && typeof h.instanceId === "number") {
      return { kind: "comb", tineIndex: h.instanceId, point: h.point };
    }
    if (u.interactiveKind === "combArc" && typeof u.aTine0 === "number" && typeof u.aTine1 === "number") {
      const localPt = h.object.worldToLocal(h.point.clone());
      const deg = (Math.atan2(localPt.y, localPt.x) * 180) / Math.PI;
      const tNorm = clamp((deg - u.aTine0) / (u.aTine1 - u.aTine0), 0, 1);
      return { kind: "comb", tineIndex: Math.round(tNorm * 127), point: h.point };
    }
    if (u.interactiveKind === "crown") {
      return { kind: "crown", point: h.point };
    }
    if (u.interactiveKind === "micrometer") {
      return { kind: "micrometer", point: h.point };
    }
  }
  return null;
}

function panCameraPixels(dx: number, dy: number): void {
  const scale = 1024 / Math.min(window.innerWidth, window.innerHeight) / camTarget.zoom;
  const e = camera.matrixWorld.elements;
  camTarget.x += (-dx * e[0]! + dy * e[4]!) * scale;
  camTarget.y += (-dx * e[1]! + dy * e[5]!) * scale;
  camTarget.z += (-dx * e[2]! + dy * e[6]!) * scale;
}

function zoomCameraAt(clientX: number, clientY: number, factor: number): void {
  const prevZoom = camTarget.zoom;
  camTarget.zoom = clamp(camTarget.zoom * factor, 0.45, 7.5);
  const ratio = 1 - camTarget.zoom / prevZoom;
  panCameraPixels(
    (clientX - window.innerWidth * 0.5) * ratio,
    (clientY - window.innerHeight * 0.5) * ratio,
  );
}

function focusDoubleClick(clientX: number, clientY: number): void {
  const rect = canvas!.getBoundingClientRect();
  ndc.set(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    1 - ((clientY - rect.top) / rect.height) * 2,
  );
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(sculpture.root, true)[0];
  if (!hit) return;
  camTarget.x = hit.point.x;
  camTarget.y = hit.point.y;
  camTarget.z = hit.point.z;
  camTarget.zoom = clamp(camCurrent.zoom * 1.8, 1.8, 6.8);
}

interface PointerTrack {
  x: number;
  y: number;
  lastT: number;
  dragDist: number;
  mode: "orbit" | "pan" | "strum" | "crownWind" | "pendingClick";
  pendingHit: RayHitInfo | null;
  lastStrumTine: number;
}

const activePointers = new Map<number, PointerTrack>();
let hoveredTarget: { kind: string; id?: string; pinIndex?: number } | null = null;
let lastClickAt = 0;
let lastClickPos = { x: 0, y: 0 };

function pinchCenter(): { x: number; y: number; dist: number } {
  const pts = Array.from(activePointers.values());
  const a = pts[0]!;
  const b = pts[1]!;
  return {
    x: (a.x + b.x) * 0.5,
    y: (a.y + b.y) * 0.5,
    dist: Math.hypot(a.x - b.x, a.y - b.y),
  };
}

canvas.addEventListener("contextmenu", (ev) => ev.preventDefault());

canvas.addEventListener("pointerdown", (ev) => {
  audio.unlock();
  canvas.setPointerCapture(ev.pointerId);
  hud.toggleHelp(false);

  const isPan = ev.button !== 0 || ev.shiftKey;
  let mode: PointerTrack["mode"] = isPan ? "pan" : "orbit";
  let pendingHit: RayHitInfo | null = null;
  let lastStrumTine = -1;

  if (!isPan && activePointers.size === 0) {
    const hit = raycastInteractive(ev.clientX, ev.clientY);
    if (hit) {
      if (state.phase === "menu") {
        // Interacting directly with the 3D sculpture enters Free Performance immediately!
        startSession("perform");
      }
      if (hit.kind === "comb" && hit.tineIndex !== undefined) {
        mode = "strum";
        lastStrumTine = hit.tineIndex;
        pluckCombTine(state, hit.tineIndex, 0.92, true, simCallbacks);
      } else if (hit.kind === "crown") {
        mode = "crownWind";
        holdingWind = true;
      } else {
        mode = "pendingClick";
        pendingHit = hit;
      }
    }
  }

  activePointers.set(ev.pointerId, {
    x: ev.clientX,
    y: ev.clientY,
    lastT: ev.timeStamp,
    dragDist: 0,
    mode,
    pendingHit,
    lastStrumTine,
  });

  if (activePointers.size > 1) {
    for (const p of activePointers.values()) {
      p.mode = "orbit";
      p.dragDist = 24;
    }
  }
});

canvas.addEventListener("pointermove", (ev) => {
  const track = activePointers.get(ev.pointerId);
  if (!track) {
    // Passive hover raycast for tactile cursor & metallic highlight feedback
    const hit = raycastInteractive(ev.clientX, ev.clientY);
    if (hit) {
      hoveredTarget = { kind: hit.kind, id: hit.id, pinIndex: hit.pinIndex };
      canvas.dataset.cursor =
        hit.kind === "comb" ? "strum" : hit.kind === "crown" ? "wind" : "pointer";
    } else {
      hoveredTarget = null;
      canvas.dataset.cursor = "";
    }
    return;
  }

  const prevPinch = activePointers.size === 2 ? pinchCenter() : null;
  const dx = ev.clientX - track.x;
  const dy = ev.clientY - track.y;
  const dtSec = clamp((ev.timeStamp - track.lastT) * 0.001, 0.008, 0.085);
  track.x = ev.clientX;
  track.y = ev.clientY;
  track.lastT = ev.timeStamp;
  track.dragDist += Math.hypot(dx, dy);

  if (prevPinch) {
    const cur = pinchCenter();
    zoomCameraAt(cur.x, cur.y, cur.dist / Math.max(prevPinch.dist, 1));
    panCameraPixels(cur.x - prevPinch.x, cur.y - prevPinch.y);
    return;
  }

  if (track.mode === "strum") {
    const hit = raycastInteractive(ev.clientX, ev.clientY);
    if (hit?.kind === "comb" && hit.tineIndex !== undefined && hit.tineIndex !== track.lastStrumTine) {
      // Smoothly interpolate across any skipped tines during fast glissando sweeps!
      const prev = track.lastStrumTine >= 0 ? track.lastStrumTine : hit.tineIndex;
      const stepDir = hit.tineIndex > prev ? 1 : -1;
      const span = Math.min(8, Math.abs(hit.tineIndex - prev));
      for (let s = 1; s <= span; s++) {
        const ti = prev + stepDir * s;
        pluckCombTine(state, ti, s === span ? 0.92 : 0.62, true, simCallbacks);
      }
      track.lastStrumTine = hit.tineIndex;
    }
    return;
  }

  if (track.mode === "crownWind") {
    const delta = clamp((dx - dy * 0.5) * 0.026 * tuning.windingTorque, -0.5, 0.5);
    const rate = clamp(delta / dtSec, -5.5, 5.5);
    windRate = rate;
    applyManualWindDelta(state, delta, rate, simCallbacks);
    return;
  }

  if (track.mode === "pendingClick" && track.dragDist > 10) {
    // Allow dragging from a mechanism to gracefully become camera orbit if user drags far
    track.mode = "orbit";
    track.pendingHit = null;
  }

  if (track.mode === "pan" || ev.shiftKey) {
    panCameraPixels(dx, dy);
  } else if (track.mode === "orbit") {
    const sensitivity = 3.6 / Math.max(540, Math.min(window.innerWidth, window.innerHeight));
    camTarget.yaw -= dx * sensitivity;
    camTarget.pitch = clamp(camTarget.pitch + dy * sensitivity, -1.48, 1.48);
  }
});

function finishCanvasPointer(ev: PointerEvent): void {
  const track = activePointers.get(ev.pointerId);
  if (!track) return;

  if (track.mode === "crownWind") {
    holdingWind = false;
    windRate = 0;
  } else if (track.mode === "pendingClick" && track.pendingHit && track.dragDist <= 10) {
    const hit = track.pendingHit;
    if (hit.kind === "clutch" && hit.id) {
      shiftClutch(state, hit.id as ClutchId, simCallbacks);
    } else if (hit.kind === "drumPin" && hit.pinIndex !== undefined) {
      toggleDrumPin(state, hit.pinIndex, simCallbacks);
    } else if (hit.kind === "micrometer") {
      stepMicrometer(state, simCallbacks);
    }
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
  } else if (track.mode === "orbit" && track.dragDist < 6) {
    // Double-click empty surface to zoom-focus in Leica macro
    if (
      ev.timeStamp - lastClickAt < 360 &&
      Math.hypot(ev.clientX - lastClickPos.x, ev.clientY - lastClickPos.y) < 24
    ) {
      focusDoubleClick(ev.clientX, ev.clientY);
      lastClickAt = 0;
    } else {
      lastClickAt = ev.timeStamp;
      lastClickPos = { x: ev.clientX, y: ev.clientY };
    }
  }

  activePointers.delete(ev.pointerId);
}

canvas.addEventListener("pointerup", finishCanvasPointer);
canvas.addEventListener("pointercancel", finishCanvasPointer);
canvas.addEventListener("lostpointercapture", finishCanvasPointer);

canvas.addEventListener(
  "wheel",
  (ev) => {
    ev.preventDefault();
    const dy = ev.deltaY * (ev.deltaMode === 1 ? 15 : 1);
    zoomCameraAt(ev.clientX, ev.clientY, Math.exp(clamp(-dy * (ev.ctrlKey ? 0.0085 : 0.0014), -0.45, 0.45)));
  },
  { passive: false },
);

// Keyboard shortcuts (Space, R, H, S, M, Arrows, 1-5 macro presets)
const pressedKeys = new Set<string>();
window.addEventListener("keydown", (ev) => {
  if (externalPaused || isTornDown) return;
  if (ev.ctrlKey || ev.altKey || ev.metaKey) return;
  const k = ev.key.toLowerCase();
  pressedKeys.add(k);

  if (k === " " && document.activeElement?.tagName !== "BUTTON") {
    ev.preventDefault();
    audio.unlock();
    state.driveRunning = !state.driveRunning;
  } else if (k === "r" || k === "home") {
    ev.preventDefault();
    setCameraPreset("home", false);
  } else if (k === "h" || k === "?") {
    ev.preventDefault();
    hud.toggleHelp();
  } else if (k === "s") {
    ev.preventDefault();
    audio.setEnabled(!audio.isEnabled());
  } else if (k === "escape") {
    hud.toggleHelp(false);
  } else if (k === "1") {
    setCameraPreset("home", false);
  } else if (k === "2") {
    setCameraPreset("comb", false);
  } else if (k === "3") {
    setCameraPreset("tourbillon", false);
  } else if (k === "4") {
    setCameraPreset("geartrain", false);
  } else if (k === "5") {
    setCameraPreset("back", false);
  }
  hud.sync(state, tuning, audio.isEnabled(), activePreset);
});

window.addEventListener("keyup", (ev) => {
  pressedKeys.delete(ev.key.toLowerCase());
});

function readKeyboardWindInput(): number {
  let dir = 0;
  if (pressedKeys.has("arrowright") || pressedKeys.has("d")) dir += 1;
  if (pressedKeys.has("arrowleft") || pressedKeys.has("a")) dir -= 1;
  return dir;
}

// =========================================================================
// 7. READ-ONLY TELEMETRY & PRESSMAKE BRIDGE (Zero JS Click Backdoors!)
// =========================================================================
function projectWorldToCss(world: THREE.Vector3): { x: number; y: number; visible: boolean } {
  const proj = world.clone().project(camera);
  const rect = canvas!.getBoundingClientRect();
  const x = rect.left + (proj.x * 0.5 + 0.5) * rect.width;
  const y = rect.top + (-proj.y * 0.5 + 0.5) * rect.height;
  const visible =
    proj.z >= -1 &&
    proj.z <= 1 &&
    x >= rect.left + 4 &&
    x <= rect.right - 4 &&
    y >= rect.top + 4 &&
    y <= rect.bottom - 4;
  return { x: Number(x.toFixed(1)), y: Number(y.toFixed(1)), visible };
}

/**
 * Purely read-only viewport coordinate projection of 3D mechanisms so automated tests
 * know where to aim REAL `page.mouse` clicks/drags onto the canvas without any JS bypass!
 */
function getInteractiveScreenTargets(): InteractiveTargetScreenPos[] {
  const out: InteractiveTargetScreenPos[] = [];
  const tmp = new THREE.Vector3();

  for (const id of ["tempo", "harmony", "tourbillon"] as const) {
    sculpture.getTargetWorldPosition("clutch", id, tmp);
    const p = projectWorldToCss(tmp);
    out.push({ id: `clutch:${id}`, kind: "clutch", ...p });
  }
  sculpture.getTargetWorldPosition("crown", "crown", tmp);
  out.push({ id: "crown", kind: "crown", ...projectWorldToCss(tmp) });

  sculpture.getTargetWorldPosition("micrometer", "micrometer", tmp);
  out.push({ id: "micrometer", kind: "micrometer", ...projectWorldToCss(tmp) });

  // Sample 5 evenly-spaced comb tines along the 128-tine arc
  for (const ti of [16, 40, 64, 88, 112]) {
    sculpture.getTargetWorldPosition("comb", ti, tmp);
    out.push({ id: `comb:${ti}`, kind: "comb", ...projectWorldToCss(tmp) });
  }

  // Project all 16 rotary drum pins (choose front-most visible pins for real mouse clicks)
  for (let pi = 0; pi < DRUM_PIN_COUNT; pi++) {
    sculpture.getTargetWorldPosition("drumPin", pi, tmp);
    out.push({ id: `drumPin:${pi}`, kind: "drumPin", ...projectWorldToCss(tmp) });
  }

  return out;
}

function getGpuInfo(): { renderer: string; vendor: string } {
  const gl = renderer.getContext();
  const ext = gl.getExtension("WEBGL_debug_renderer_info");
  if (!ext) {
    return {
      renderer: String(gl.getParameter(gl.RENDERER) ?? "unknown"),
      vendor: String(gl.getParameter(gl.VENDOR) ?? "unknown"),
    };
  }
  return {
    renderer: String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? "unknown"),
    vendor: String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) ?? "unknown"),
  };
}

function getSnapshot() {
  const audioTel = audio.getTelemetry();
  return {
    schemaVersion: 1,
    phase: state.phase,
    mode: state.mode,
    tick: state.tick,
    seed: state.seed,
    sceneId: state.sceneId,
    locale: currentLocale,
    score: state.score,
    metrics: {
      fps: Math.round(smoothedFps),
      masterPhase: Number(state.masterPhase.toFixed(4)),
      driveVelocity: Number(state.driveVelocity.toFixed(3)),
      springTension: Number(state.springTension.toFixed(3)),
      tempoDetent: state.tempoDetent,
      harmonyDetent: state.harmonyDetent,
      tourbillonDetent: state.tourbillonDetent,
      micrometer: state.micrometer,
      melodyPreset: state.melodyPreset,
      activeDrumPins: state.drumPins.filter(Boolean).length,
      totalCombPlucks: state.totalCombPlucks,
      totalClutchShifts: state.totalClutchShifts,
      totalDrumPinToggles: state.totalDrumPinToggles,
      totalWindDragEvents: state.totalWindDragEvents,
      trialIndex: state.trialIndex,
      completedTrials: state.completedTrials,
      resonanceCharge: Number(state.resonanceCharge.toFixed(3)),
      climaxActive: state.climaxActive,
      studioBackdrop: tuning.studioBackdrop,
      audioContextState: audioTel.audioContextState,
      audioUnlocked: audioTel.audioUnlocked,
      audioCueCount: audioTel.audioCueCount,
      audioOutputPeak: audioTel.audioOutputPeak,
    },
    geometry: sculpture.metrics,
    recentEvents: [...state.events],
  };
}

const pressmakeHook = {
  schemaVersion: 1,
  isReady: () => ready,
  getSnapshot,
  getState: getSnapshot,
  getGeometryMetrics: () => ({ ...sculpture.metrics }),
  getInteractiveScreenTargets,
  start: (mode: PlayMode = "perform") => startSession(mode),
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
        { windInput, holdingWind: false, manualDelta: 0 },
        simCallbacks,
      );
      samplePlaytestSimulationTick();
    }
    presentation.reset(captureRenderPose());
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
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
  setCameraPreset,
  setCameraPose,
  enterCleanCover: () => hud.setCleanCover(true),
  restoreCleanCover: () => hud.setCleanCover(false),
  getGpuInfo,
};

(window as Window & { __PRESSMAKE__?: typeof pressmakeHook }).__PRESSMAKE__ = pressmakeHook;

const unsubLocale = subscribeLocaleChange((next) => setLocale(next));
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
    holdingWind = false;
    windDrag = null;
    manualDeltaPending = 0;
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
let hudSyncTimer = 0;
let externalPaused = false;
let isTornDown = false;
const lookTarget = new THREE.Vector3();

function clearAtelierInputs(): void {
  pressedKeys.clear();
  activePointers.clear();
  holdingWind = false;
  windDrag = null;
  manualDeltaPending = 0;
}

const voxaPlay = createVoxaPlayRuntime({
  declarations: VOXA_PLAY_DECLARATIONS,
  canvas,
  audio: {
    hasAudio: true,
    initialMuted: isEmbeddedPlay,
    getAudioContext: () => audio.getAudioContext(),
    onMuteChange: (muted) => {
      audio.setEnabled(!muted);
      hud.sync(state, tuning, audio.isEnabled(), activePreset);
    },
    onUnlockInGesture: () => {
      audio.unlock();
      return audio.getAudioContext()?.state === "running";
    },
    onSuspend: () => audio.suspend(),
    onClose: () => audio.dispose(),
  },
  hooks: {
    onStart: (mode) => {
      if (mode === "instant" && state.phase === "menu") {
        startSession("perform");
        return { started: true };
      }
    },
    onPause: () => {
      externalPaused = true;
      accumulator = 0;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
    },
    onResume: () => {
      if (isTornDown) return;
      externalPaused = false;
      accumulator = 0;
      presentation.reset(captureRenderPose());
      if (!rafId) rafId = requestAnimationFrame(renderFrame);
    },
    onClearInputs: clearAtelierInputs,
    onReplay: () => {
      restartSession(state.seed, true);
    },
    onTeardown: () => {
      isTornDown = true;
      externalPaused = true;
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      window.removeEventListener("resize", resizeViewport);
      unsubLocale();
      cleanupBridge();
      hud.dispose();
      audio.dispose();
      sculpture.dispose();
      postPipeline.dispose();
      materials.dispose();
      galleryIbl.dispose();
      obsidianIbl.dispose();
      loseCanvasWebGLContext(canvas);
      renderer.dispose();
    },
  },
});

function renderFrame(nowMs: number): void {
  if (isTornDown || externalPaused) return;
  const rawDt = voxaPlay.stepClock(nowMs, 0.08);
  const dt = rawDt > 0 ? clamp(rawDt, 0.001, 0.08) : 0;
  if (dt > 0) smoothedFps = smoothedFps * 0.9 + (1 / dt) * 0.1;

  if (automaticStep && !document.hidden) {
    accumulator += dt;
    const kbWind = readKeyboardWindInput();
    while (accumulator >= FIXED_DT) {
      const mDelta = manualDeltaPending;
      manualDeltaPending = 0;
      stepSimulation(
        state,
        FIXED_DT,
        tuning,
        {
          windInput: holdingWind ? windRate : kbWind * 1.4,
          holdingWind,
          manualDelta: mDelta,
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

  // Smooth Leica Gallery <-> Obsidian Dark Gallery studio crossfade
  const targetObsidian = clamp(tuning.studioBackdrop, 0, 1);
  currentObsidianMix += (targetObsidian - currentObsidianMix) * (1 - Math.exp(-dt * 8));
  const useObsidianIbl = currentObsidianMix >= 0.5;
  if (scene.environment !== (useObsidianIbl ? obsidianIbl : galleryIbl)) {
    scene.environment = useObsidianIbl ? obsidianIbl : galleryIbl;
  }
  scene.environmentIntensity = 0.80 + currentObsidianMix * 0.16;
  keyLight.intensity = 1.98 - currentObsidianMix * 0.24;
  fillLight.intensity = 0.22 - currentObsidianMix * 0.08;
  rimLightRight.intensity = 0.36 + currentObsidianMix * 0.95;
  rimLightLeft.intensity = 0.24 + currentObsidianMix * 0.72;
  materials.setObsidianMix(currentObsidianMix);

  // Smooth damped orthographic studio camera
  const camLerp = 1 - Math.exp(-dt * (activePointers.size > 0 ? 24 : 9.5));
  camCurrent.x += (camTarget.x - camCurrent.x) * camLerp;
  camCurrent.y += (camTarget.y - camCurrent.y) * camLerp;
  camCurrent.z += (camTarget.z - camCurrent.z) * camLerp;
  camCurrent.yaw += (camTarget.yaw - camCurrent.yaw) * camLerp;
  camCurrent.pitch += (camTarget.pitch - camCurrent.pitch) * camLerp;
  camCurrent.zoom += (camTarget.zoom - camCurrent.zoom) * camLerp;

  // Portrait mobile compensation (e.g. 390x844): balanced museum scale + gentle downward shift leaving airy top headroom!
  const isPortrait = renderH > renderW;
  const portraitZoomScale = isPortrait ? 1.12 : 1.0;
  const portraitYOffset = isPortrait ? 26 : 0;

  lookTarget.set(camCurrent.x, camCurrent.y + portraitYOffset, camCurrent.z);
  camera.position
    .setFromSphericalCoords(2200, Math.PI * 0.5 - camCurrent.pitch, camCurrent.yaw)
    .add(lookTarget);
  camera.lookAt(lookTarget);

  const worldUnitsPerPixel = 1024 / Math.min(renderW, renderH) / (camCurrent.zoom * portraitZoomScale);
  camera.left = (-renderW * worldUnitsPerPixel) * 0.5;
  camera.right = -camera.left;
  camera.top = (renderH * worldUnitsPerPixel) * 0.5;
  camera.bottom = -camera.top;
  camera.updateProjectionMatrix();

  // Apply interpolated render poses onto the 3D sculpture
  const savedMaster = state.masterPhase;
  const savedRatio = state.ratioTrainPhase;
  const savedDrum = state.harmonicDrumPhase;
  const savedTourb = state.tourbillonPhase;
  const savedCrank = state.crankPhase;
  const savedBal = state.balancePhase;
  const savedPend = state.pendulumAngle;
  const savedSweep = state.combSweepAngleDeg;

  state.masterPhase = pose.masterPhase;
  state.ratioTrainPhase = pose.ratioTrainPhase;
  state.harmonicDrumPhase = pose.harmonicDrumPhase;
  state.tourbillonPhase = pose.tourbillonPhase;
  state.crankPhase = pose.crankPhase;
  state.balancePhase = pose.balancePhase;
  state.pendulumAngle = pose.pendulumAngle;
  state.combSweepAngleDeg = pose.combSweepAngleDeg;

  const climaxBloom = state.climaxActive
    ? clamp(state.climaxTimer * 1.4, 0, 1) * (0.85 + 0.15 * Math.sin(state.climaxTimer * 3.5))
    : state.resonanceCharge * 0.35;

  sculpture.update(state, hoveredTarget, climaxBloom);

  state.masterPhase = savedMaster;
  state.ratioTrainPhase = savedRatio;
  state.harmonicDrumPhase = savedDrum;
  state.tourbillonPhase = savedTourb;
  state.crankPhase = savedCrank;
  state.balancePhase = savedBal;
  state.pendulumAngle = savedPend;
  state.combSweepAngleDeg = savedSweep;

  // Render scene through 4x MSAA HalfFloat + 36-tap spiral HBAO pipeline
  postPipeline.render(
    renderer,
    scene,
    camera,
    worldUnitsPerPixel,
    tuning.ambientOcclusion,
    currentObsidianMix,
    0,
  );
  voxaPlay.afterRenderFrame(canvas);
  voxaPlay.notifyFirstFrame(canvas?.clientWidth || window.innerWidth, canvas?.clientHeight || window.innerHeight, canvas);
  if (ready) voxaPlay.notifyInputReady();

  hud.setWindKnurlOffset(pose.masterPhase * 22);
  hudSyncTimer += dt;
  if (hudSyncTimer >= 0.08) {
    hudSyncTimer = 0;
    hud.sync(state, tuning, audio.isEnabled(), activePreset);
  }

  rafId = requestAnimationFrame(renderFrame);
}

rafId = requestAnimationFrame(renderFrame);

window.addEventListener("pagehide", (event) => {
  if (event.persisted) return;
  voxaPlay.dispose();
});
window.addEventListener("beforeunload", () => {
  voxaPlay.dispose();
});
