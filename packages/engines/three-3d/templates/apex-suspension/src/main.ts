import * as THREE from "three";
import { createFixedStepPresentation, lerpPresentationAngle, lerpPresentationValue } from "@pressmake/game-sdk";
import { ApexAudioEngine } from "./audio/engineAudio.ts";
import rawConfig from "./config.json";
import { getStrings, resolveInitialLocale, type Locale } from "./locale.ts";
import { ExpeditionVehiclePhysics } from "./physics/vehiclePhysics.ts";
import { initPlatformBridge, type ProjectedObjectRef } from "./previewBridge.ts";
import { ExpeditionRigVisual } from "./rig/expeditionRig.ts";
import { ProvingGroundCircuit } from "./terrain/circuit.ts";
import { buildProvingGroundScenery } from "./terrain/scenery.ts";
import { createGoldenHourEnvMap, LIVERIES, LIVERY_ORDER } from "./textures.ts";
import type {
  CameraMode,
  ControlInput,
  GameMode,
  LiveryId,
  RunStats,
  TuningConfig,
  TuningSpec,
  VehiclePoseSnapshot,
} from "./types.ts";
import { SurfaceVfxSystem } from "./vfx/surfaceVfx.ts";

const FIXED_DT = 1 / 60;
const TOTAL_LAPS = 2;
const CAMERA_ORDER: readonly CameraMode[] = ["chase", "suspension", "hood", "orbit"];

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function formatClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s < 10 ? "0" : ""}${s.toFixed(1)}`;
}

function clonePose(p: VehiclePoseSnapshot): VehiclePoseSnapshot {
  return {
    ...p,
    wheelHubY: p.wheelHubY.slice(),
    wheelSteer: p.wheelSteer.slice(),
    wheelSpin: p.wheelSpin.slice(),
    wheelCamber: p.wheelCamber.slice(),
  };
}

function blendPose(a: Readonly<VehiclePoseSnapshot>, b: Readonly<VehiclePoseSnapshot>, alpha: number): VehiclePoseSnapshot {
  const len = a.wheelHubY.length;
  const wheelHubY = new Array<number>(len);
  const wheelSteer = new Array<number>(len);
  const wheelSpin = new Array<number>(len);
  const wheelCamber = new Array<number>(len);
  for (let i = 0; i < len; i++) {
    wheelHubY[i] = lerpPresentationValue(a.wheelHubY[i]!, b.wheelHubY[i]!, alpha);
    wheelSteer[i] = lerpPresentationValue(a.wheelSteer[i]!, b.wheelSteer[i]!, alpha);
    wheelSpin[i] = lerpPresentationValue(a.wheelSpin[i]!, b.wheelSpin[i]!, alpha);
    wheelCamber[i] = lerpPresentationValue(a.wheelCamber[i]!, b.wheelCamber[i]!, alpha);
  }
  return {
    x: lerpPresentationValue(a.x, b.x, alpha),
    y: lerpPresentationValue(a.y, b.y, alpha),
    z: lerpPresentationValue(a.z, b.z, alpha),
    yaw: lerpPresentationAngle(a.yaw, b.yaw, alpha),
    pitch: lerpPresentationValue(a.pitch, b.pitch, alpha),
    roll: lerpPresentationValue(a.roll, b.roll, alpha),
    wheelHubY,
    wheelSteer,
    wheelSpin,
    wheelCamber,
    seesawAngle: lerpPresentationValue(a.seesawAngle, b.seesawAngle, alpha),
    antennaPitch: lerpPresentationValue(a.antennaPitch, b.antennaPitch, alpha),
    antennaRoll: lerpPresentationValue(a.antennaRoll, b.antennaRoll, alpha),
  };
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el as T;
}

class PaceRivalDriver {
  readonly visual: ExpeditionRigVisual;
  private arcS = 14;
  private speed = 15.8;
  private spin = 0;
  private readonly circuit: ProvingGroundCircuit;

  constructor(circuit: ProvingGroundCircuit, wheelSpecs: ExpeditionVehiclePhysics["wheelSpecs"]) {
    this.circuit = circuit;
    this.visual = new ExpeditionRigVisual(wheelSpecs, "cobalt", true);
  }

  reset(startOffset = 14): void {
    this.arcS = startOffset;
    this.speed = 15.6;
    this.spin = 0;
  }

  step(dt: number, visible: boolean): void {
    this.visual.root.visible = visible;
    if (!visible) return;

    this.arcS = (this.arcS + this.speed * dt) % this.circuit.totalLength;
    const sp = this.circuit.getSampleAtArcLength(this.arcS);
    const spAhead = this.circuit.getSampleAtArcLength(this.arcS + 4.5);
    const spBehind = this.circuit.getSampleAtArcLength(this.arcS - 4.5);
    const hCenter = this.circuit.sampleTerrain(sp.x, sp.z).height;
    const hAhead = this.circuit.sampleTerrain(spAhead.x, spAhead.z).height;
    const hBehind = this.circuit.sampleTerrain(spBehind.x, spBehind.z).height;
    const pitch = clamp(Math.atan2(hAhead - hBehind, 9.0), -0.35, 0.35);

    this.spin += (this.speed * dt) / 0.76;
    const wheelHubY: number[] = [];
    const wheelSteer: number[] = [];
    const wheelSpin: number[] = [];
    const wheelCamber: number[] = [];
    const sinY = Math.sin(sp.yaw);
    const cosY = Math.cos(sp.yaw);

    for (const w of this.visual.wheels) {
      const wx = sp.x + w.spec.localX * cosY + w.spec.localZ * sinY;
      const wz = sp.z - w.spec.localX * sinY + w.spec.localZ * cosY;
      const wh = this.circuit.sampleTerrain(wx, wz).height;
      wheelHubY.push(wh + w.spec.radius);
      wheelSteer.push(0);
      wheelSpin.push(this.spin);
      wheelCamber.push(0);
    }

    this.visual.updateFromPose(
      {
        x: sp.x,
        y: hCenter + 1.48,
        z: sp.z,
        yaw: sp.yaw,
        pitch,
        roll: 0,
        wheelHubY,
        wheelSteer,
        wheelSpin,
        wheelCamber,
        seesawAngle: this.circuit.seesaw.angle,
        antennaPitch: -0.22,
        antennaRoll: 0,
      },
      { turboActive: false, braking: false, dt },
    );
  }
}

function boot(): void {
  const shell = getEl<HTMLElement>("game-shell");
  const threeRoot = getEl<HTMLDivElement>("three-root");

  // Parse query overrides (seed / sceneId / lang)
  const query = new URLSearchParams(window.location.search);
  const initialSeed = Number.parseInt(query.get("seed") ?? "808", 10) || 808;
  const sceneId = query.get("sceneId") || "main";
  let locale: Locale = resolveInitialLocale();

  const specs = rawConfig.specs as readonly TuningSpec[];
  const tuning: TuningConfig = {
    rideHeight: rawConfig.values.rideHeight,
    springStiffness: rawConfig.values.springStiffness,
    damperRebound: rawConfig.values.damperRebound,
    turboBoost: rawConfig.values.turboBoost,
    tireGrip: rawConfig.values.tireGrip,
  };

  // =========================================================================
  // THREE.JS RENDERER, SCENE, GOLDEN-HOUR LIGHTING & ENVIRONMENT
  // =========================================================================
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.06;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  threeRoot.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0xd8935b, 0.00175);
  scene.environment = createGoldenHourEnvMap(renderer);

  const camera = new THREE.PerspectiveCamera(54, window.innerWidth / window.innerHeight, 0.2, 900);

  // World circuit, terrain, props, obstacles & sky
  const circuit = new ProvingGroundCircuit();
  const scenery = buildProvingGroundScenery(circuit, getStrings(locale));
  scene.add(scenery.root);

  // Golden-hour raking key sun light + cool-sky/terracotta hemisphere fill!
  const hemiLight = new THREE.HemisphereLight(0x88c2f4, 0x995830, 0.96);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xffdfb0, 3.05);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 10;
  sunLight.shadow.camera.far = 230;
  const shadowHalf = 54;
  sunLight.shadow.camera.left = -shadowHalf;
  sunLight.shadow.camera.right = shadowHalf;
  sunLight.shadow.camera.top = shadowHalf;
  sunLight.shadow.camera.bottom = -shadowHalf;
  sunLight.shadow.bias = -0.00035;
  sunLight.shadow.normalBias = 0.032;
  scene.add(sunLight);
  scene.add(sunLight.target);

  // Subtle opposing canyon rim fill light to reveal underbody mechanical detail in shadows!
  const rimLight = new THREE.DirectionalLight(0x9bc4ec, 0.72);
  rimLight.position.set(80, 42, -90);
  scene.add(rimLight);

  // Physics, Hero 6x6 Rig, Pace Rival Rig, Surface VFX & 5-Channel Web Audio
  const physics = new ExpeditionVehiclePhysics(circuit, tuning);
  const rigVisual = new ExpeditionRigVisual(physics.wheelSpecs, "chalk", false);
  scene.add(rigVisual.root);

  const rival = new PaceRivalDriver(circuit, physics.wheelSpecs);
  scene.add(rival.visual.root);

  const vfx = new SurfaceVfxSystem(6);
  scene.add(vfx.root);

  const audio = new ApexAudioEngine();

  // Fixed-step presentation interpolator (@pressmake/game-sdk)
  const presentation = createFixedStepPresentation(physics.capturePose(), clonePose, blendPose);

  // =========================================================================
  // RUN STATE, CONTROLS & CAMERA STATE
  // =========================================================================
  const stats: RunStats = {
    phase: "menu",
    mode: "trial",
    seed: initialSeed,
    sceneId,
    tick: 0,
    elapsedSec: 0,
    lap: 1,
    totalLaps: TOTAL_LAPS,
    checkpoint: 0,
    totalCheckpoints: circuit.checkpoints.length,
    score: 0,
    comboMult: 1,
    maxFlexDeg: 0,
    bestAirtimeSec: 0,
    cameraMode: "chase",
    livery: "chalk",
  };

  let automaticStep = true;
  let cleanCoverActive = false;
  let simClock = 0;
  let accumulator = 0;
  let lastFrameMs = performance.now();
  let bannerTimer = 0;
  let cameraShake = 0;
  let orbitAngle = 0.72;
  let orbitPitch = 0.24;
  let orbitDragging = false;
  let orbitLastX = 0;
  let orbitLastY = 0;
  let diffLockToggle = false;
  let lastCpIndex = -1;

  // Smooth camera tracking state
  const camPosSmoothed = new THREE.Vector3();
  const camLookSmoothed = new THREE.Vector3();
  let camInitialized = false;

  const heldKeys = new Set<string>();
  const touchInput = { left: false, right: false, gas: false, brake: false, turbo: false, difflock: false };

  // =========================================================================
  // DOM ELEMENTS & BILINGUAL UI SYNCHRONIZATION
  // =========================================================================
  const hudRoot = getEl<HTMLDivElement>("hud-root");
  const endOverlay = getEl<HTMLElement>("end-overlay");
  const tuneDrawer = getEl<HTMLElement>("tune-drawer");
  const tuneSlidersEl = getEl<HTMLDivElement>("tune-sliders");
  const hudBanner = getEl<HTMLDivElement>("hud-banner");

  const btnStart = getEl<HTMLButtonElement>("btn-start");
  const btnModeTrial = getEl<HTMLButtonElement>("mode-trial");
  const btnModeFreeroam = getEl<HTMLButtonElement>("mode-freeroam");
  const btnTitleLivery = getEl<HTMLButtonElement>("btn-title-livery");
  const btnCam = getEl<HTMLButtonElement>("btn-cam");
  const btnLivery = getEl<HTMLButtonElement>("btn-livery");
  const btnTune = getEl<HTMLButtonElement>("btn-tune");
  const btnTuneClose = getEl<HTMLButtonElement>("btn-tune-close");
  const btnModeToggle = getEl<HTMLButtonElement>("btn-mode-toggle");
  const btnAudio = getEl<HTMLButtonElement>("btn-audio");
  const btnReset = getEl<HTMLButtonElement>("btn-reset");
  const btnEndRestart = getEl<HTMLButtonElement>("btn-end-restart");
  const btnEndFreeroam = getEl<HTMLButtonElement>("btn-end-freeroam");

  const suspBarEls = [0, 1, 2, 3, 4, 5].map((i) => getEl<HTMLElement>(`susp-bar-${i}`));
  const suspWheelLabelEls = [0, 1, 2, 3, 4, 5].map((i) => getEl<HTMLElement>(`susp-wl-${i}`));
  const titleLiverySwatch = getEl<HTMLElement>("title-livery-swatch");

  function showBanner(text: string, durationSec = 2.4): void {
    hudBanner.textContent = text;
    hudBanner.classList.add("visible");
    bannerTimer = durationSec;
  }

  function buildTuningDrawer(): void {
    const str = getStrings(locale);
    tuneSlidersEl.innerHTML = "";
    for (const spec of specs) {
      const row = document.createElement("div");
      row.className = "tune-row";

      const top = document.createElement("div");
      top.className = "tune-row-top";
      const label = document.createElement("label");
      label.htmlFor = `tune-input-${spec.key}`;
      label.textContent = str.tuningLabels[spec.key];
      const valEl = document.createElement("span");
      valEl.id = `tune-val-${spec.key}`;
      valEl.textContent = tuning[spec.key].toFixed(2);
      top.append(label, valEl);

      const input = document.createElement("input");
      input.type = "range";
      input.id = `tune-input-${spec.key}`;
      input.min = String(spec.min);
      input.max = String(spec.max);
      input.step = String(spec.step);
      input.value = String(tuning[spec.key]);
      input.addEventListener("input", () => {
        audio.unlock();
        const num = Number.parseFloat(input.value);
        applyTuningPatch({ [spec.key]: num }, true);
        valEl.textContent = tuning[spec.key].toFixed(2);
      });

      row.append(top, input);
      tuneSlidersEl.appendChild(row);
    }
  }

  function syncTuningDrawerValues(): void {
    for (const spec of specs) {
      const inp = document.getElementById(`tune-input-${spec.key}`) as HTMLInputElement | null;
      const val = document.getElementById(`tune-val-${spec.key}`);
      if (inp) inp.value = String(tuning[spec.key]);
      if (val) val.textContent = tuning[spec.key].toFixed(2);
    }
  }

  function applyLocaleToDom(): void {
    const str = getStrings(locale);
    document.documentElement.lang = locale;
    document.title = str.docTitle;
    threeRoot.setAttribute("aria-label", str.stageAria);

    getEl("title-kicker").textContent = str.kicker;
    getEl("game-title").textContent = str.title;
    getEl("title-tagline").textContent = str.tagline;
    btnModeTrial.textContent = str.modeTrial;
    btnModeFreeroam.textContent = str.modeFreeroam;
    getEl("btn-start-label").textContent = str.startBtn;
    getEl("btn-title-livery-label").textContent = `${str.liveryPrefix} · ${str.liveryNames[stats.livery]}`;
    titleLiverySwatch.style.background = LIVERIES[stats.livery].swatchHex;
    getEl("title-hints").textContent = str.titleHints;

    for (let i = 0; i < 6; i++) {
      suspWheelLabelEls[i]!.textContent = str.wheelLabels[i]!;
    }

    getEl("hud-mode-tag").textContent = stats.mode === "trial" ? str.modeTagTrial : str.modeTagFreeroam;
    getEl("hud-lap-label").textContent = str.lapLabel;
    getEl("hud-cp-label").textContent = str.cpLabel;
    getEl("hud-score-label").textContent = str.scoreLabel;
    getEl("hud-speed-unit").textContent = str.speedUnit;
    getEl("hud-turbo-label").textContent = str.turboLabel;
    getEl("hud-difflock").textContent = str.diffLockLabel;
    getEl("hud-susp-label").textContent = str.suspLabel;
    getEl("hud-flex-label").textContent = str.flexLabel;
    getEl("hud-keys").textContent = str.hudKeys;

    getEl("btn-cam-label").textContent = str.camNames[stats.cameraMode];
    getEl("btn-livery-label").textContent = str.liveryShort[stats.livery];
    getEl("btn-tune-label").textContent = str.tuneBtn;
    getEl("btn-mode-label").textContent = stats.mode === "trial" ? str.modeBtnToRoam : str.modeBtnToTrial;
    getEl("btn-audio-label").textContent = audio.isMuted() ? str.sfxOff : str.sfxOn;
    getEl("tune-title").textContent = str.tuneTitle;

    getEl("touch-gas").textContent = str.touchGas;
    getEl("touch-brake").textContent = str.touchBrake;
    getEl("touch-turbo").textContent = str.touchTurbo;
    getEl("touch-diff").textContent = str.touchDiff;

    getEl("end-kicker").textContent = str.endKicker;
    getEl("end-title").textContent = str.endTitle;
    getEl("btn-end-restart-label").textContent = str.endRestart;
    getEl("btn-end-freeroam-label").textContent = str.endFreeroam;

    buildTuningDrawer();
    scenery.updateLocale(str);
    // Clear any transient banner from previous locale & immediately refresh dynamic HUD text!
    hudBanner.textContent = "";
    hudBanner.classList.remove("visible");
    bannerTimer = 0;
    updateHud(0);
  }

  function syncPhaseUi(): void {
    shell.dataset.phase = stats.phase;
    hudRoot.hidden = stats.phase !== "playing";
    endOverlay.hidden = stats.phase !== "cleared";
    btnModeTrial.classList.toggle("active", stats.mode === "trial");
    btnModeTrial.setAttribute("aria-pressed", String(stats.mode === "trial"));
    btnModeFreeroam.classList.toggle("active", stats.mode === "freeroam");
    btnModeFreeroam.setAttribute("aria-pressed", String(stats.mode === "freeroam"));
    const str = getStrings(locale);
    getEl("hud-mode-tag").textContent = stats.mode === "trial" ? str.modeTagTrial : str.modeTagFreeroam;
    getEl("btn-mode-label").textContent = stats.mode === "trial" ? str.modeBtnToRoam : str.modeBtnToTrial;
  }

  function showClearedModal(): void {
    const str = getStrings(locale);
    const grade = stats.elapsedSec < 95 && stats.score >= 2200 ? "S" : stats.score >= 1200 ? "A" : "B";
    const el = getEl("end-stats");
    el.innerHTML = "";
    const cells: Array<[string, string]> = [
      [str.statTime, formatClock(stats.elapsedSec)],
      [str.statScore, String(stats.score)],
      [str.statMaxFlex, `${Math.round(stats.maxFlexDeg)}°`],
      [str.statBestAir, `${stats.bestAirtimeSec.toFixed(2)}s`],
      [str.statGrade, grade],
    ];
    for (const [label, val] of cells) {
      const box = document.createElement("div");
      box.className = "stat-cell";
      const sp = document.createElement("span");
      sp.textContent = label;
      const st = document.createElement("strong");
      st.textContent = val;
      box.append(sp, st);
      el.appendChild(box);
    }
    syncPhaseUi();
  }

  function applyTuningPatch(patch: Partial<TuningConfig>, bounce = true): void {
    let changedKey: keyof TuningConfig | null = null;
    for (const spec of specs) {
      const val = patch[spec.key];
      if (typeof val === "number" && Number.isFinite(val)) {
        const clamped = clamp(Math.round(val / spec.step) * spec.step, spec.min, spec.max);
        if (Math.abs(clamped - tuning[spec.key]) > 1e-4) {
          tuning[spec.key] = Number(clamped.toFixed(3));
          changedKey = spec.key;
        }
      }
    }
    physics.setTuning(tuning, bounce);
    syncTuningDrawerValues();
    if (bounce && changedKey && stats.phase === "playing") {
      const str = getStrings(locale);
      showBanner(str.tuningBounceBanner(str.tuningLabels[changedKey], tuning[changedKey].toFixed(2)), 1.5);
      audio.playSuspensionThump(0.48);
    }
  }

  function setCameraMode(mode: CameraMode): void {
    stats.cameraMode = mode;
    camInitialized = false;
    getEl("btn-cam-label").textContent = getStrings(locale).camNames[mode];
  }

  function setLivery(livery: LiveryId): void {
    stats.livery = livery;
    rigVisual.setLivery(livery);
    const str = getStrings(locale);
    getEl("btn-title-livery-label").textContent = `${str.liveryPrefix} · ${str.liveryNames[livery]}`;
    titleLiverySwatch.style.background = LIVERIES[livery].swatchHex;
    getEl("btn-livery-label").textContent = str.liveryShort[livery];
  }

  function startRun(mode?: GameMode): void {
    if (mode) stats.mode = mode;
    audio.unlock();
    stats.phase = "playing";
    stats.elapsedSec = 0;
    stats.lap = 1;
    stats.checkpoint = 0;
    stats.score = 0;
    stats.comboMult = 1;
    stats.maxFlexDeg = 0;
    stats.bestAirtimeSec = 0;
    lastCpIndex = -1;
    diffLockToggle = false;
    scenery.setActiveCheckpoint(0);
    syncPhaseUi();
    // Kick off crisp audio feedback cue on launch!
    audio.playCheckpointChime(false);
  }

  function restartRun(seed?: number, autoPlay = true): void {
    if (typeof seed === "number" && Number.isSafeInteger(seed)) stats.seed = seed;
    physics.reset(circuit.startPose.x, circuit.startPose.z, circuit.startPose.yaw);
    rival.reset(16);
    vfx.reset();
    presentation.reset(physics.capturePose());
    camInitialized = false;
    stats.tick = 0;
    stats.elapsedSec = 0;
    stats.lap = 1;
    stats.checkpoint = 0;
    stats.score = 0;
    stats.comboMult = 1;
    stats.maxFlexDeg = 0;
    stats.bestAirtimeSec = 0;
    lastCpIndex = -1;
    diffLockToggle = false;
    scenery.setActiveCheckpoint(0);
    stats.phase = autoPlay ? "playing" : "menu";
    syncPhaseUi();
  }

  function teleportToZone(zone: string): void {
    const s = physics.state;
    const place = (x: number, z: number, yawOverride?: number, speedMs = 0) => {
      const sp = circuit.findNearestSample(x, z);
      physics.reset(x, z, yawOverride ?? sp.yaw);
      s.forwardSpeed = speedMs;
      presentation.reset(physics.capturePose());
      camInitialized = false;
    };
    if (zone === "rocksteps") place(-116, -46, 0, 11);
    else if (zone === "corduroy") place(-22, 122, Math.PI * 0.5, 13);
    else if (zone === "seesaw") place(118, 13, Math.PI, 9.5);
    else if (zone === "riverford") place(52, -121, -Math.PI * 0.62, 16);
    else if (zone === "service") place(30, -34, 0, 12);
    else if (zone === "megajump") place(-54, -14, Math.PI, 31);
    else place(circuit.startPose.x, circuit.startPose.z, circuit.startPose.yaw, 0);
  }

  function clearInputs(): void {
    heldKeys.clear();
    touchInput.left = touchInput.right = touchInput.gas = touchInput.brake = touchInput.turbo = touchInput.difflock = false;
  }

  function sampleControlInput(): ControlInput {
    let throttle = 0;
    if (heldKeys.has("KeyW") || heldKeys.has("ArrowUp") || touchInput.gas) throttle += 1;
    if (heldKeys.has("KeyS") || heldKeys.has("ArrowDown") || touchInput.brake) throttle -= 1;

    let steer = 0;
    if (heldKeys.has("KeyA") || heldKeys.has("ArrowLeft") || touchInput.left) steer += 1;
    if (heldKeys.has("KeyD") || heldKeys.has("ArrowRight") || touchInput.right) steer -= 1;

    const turbo = heldKeys.has("ShiftLeft") || heldKeys.has("ShiftRight") || touchInput.turbo;
    const diffLock = heldKeys.has("Space") || touchInput.difflock || diffLockToggle;
    const brake = (throttle < 0 && physics.state.forwardSpeed > 2.2) || heldKeys.has("KeyB");

    return { throttle, steer, brake, turbo, diffLock };
  }

  // =========================================================================
  // CHECKPOINT & PROGRESSION EVALUATION
  // =========================================================================
  function evaluateCheckpoints(): void {
    if (stats.mode !== "trial" || stats.phase !== "playing") return;
    const nextIdx = stats.checkpoint % circuit.checkpoints.length;
    const cp = circuit.checkpoints[nextIdx]!;
    const dist = Math.hypot(physics.state.x - cp.x, physics.state.z - cp.z);
    if (dist <= cp.halfWidth + 3.5 && nextIdx !== lastCpIndex) {
      lastCpIndex = nextIdx;
      stats.checkpoint++;
      stats.score += 250;
      const str = getStrings(locale);

      if (stats.checkpoint >= circuit.checkpoints.length) {
        if (stats.lap >= stats.totalLaps) {
          stats.phase = "cleared";
          stats.score += 1000;
          audio.playCheckpointChime(true);
          showClearedModal();
        } else {
          stats.lap++;
          stats.checkpoint = 0;
          lastCpIndex = -1;
          scenery.setActiveCheckpoint(0);
          audio.playCheckpointChime(true);
          showBanner(str.lapBanner(stats.lap, stats.totalLaps), 2.8);
        }
      } else {
        scenery.setActiveCheckpoint(stats.checkpoint);
        audio.playCheckpointChime(false);
        showBanner(str.cpBanner(stats.checkpoint, stats.totalCheckpoints, formatClock(stats.elapsedSec)), 2.0);
      }
    }
  }

  // =========================================================================
  // FIXED SIMULATION STEP
  // =========================================================================
  function runFixedStep(): void {
    stats.tick++;
    simClock += FIXED_DT;
    const activeDriving = stats.phase === "playing";
    if (activeDriving) {
      stats.elapsedSec += FIXED_DT;
    }

    const input = sampleControlInput();
    const events = physics.step(FIXED_DT, input, activeDriving);
    rival.step(FIXED_DT, stats.phase === "playing" && stats.mode === "trial");

    stats.maxFlexDeg = Math.max(stats.maxFlexDeg, physics.state.maxFlexDeg);
    stats.bestAirtimeSec = Math.max(stats.bestAirtimeSec, physics.state.bestAirtimeSec);

    const str = getStrings(locale);

    if (events.landingImpact > 0.22) {
      cameraShake = Math.max(cameraShake, events.landingImpact * 0.55);
      vfx.emitLandingShockRing(physics.state.x, physics.state.y - 1.1, physics.state.z, events.landingImpact);
      audio.playSuspensionThump(events.landingImpact);
    } else if (events.bottomOutImpact > 0.32) {
      cameraShake = Math.max(cameraShake, events.bottomOutImpact * 0.34);
      audio.playSuspensionThump(events.bottomOutImpact * 0.85);
    }

    if (events.airStuntAwarded) {
      stats.score += events.airStuntAwarded.points;
      stats.comboMult = events.airStuntAwarded.mult;
      showBanner(
        str.airStuntBanner(
          events.airStuntAwarded.mult,
          events.airStuntAwarded.points,
          events.airStuntAwarded.airtimeSec.toFixed(1),
        ),
        2.6,
      );
      audio.playStuntCombo(events.airStuntAwarded.mult);
    } else if (events.flexBonusAwarded) {
      stats.score += events.flexBonusAwarded.points;
      showBanner(str.flexBonusBanner(events.flexBonusAwarded.deg, events.flexBonusAwarded.points), 1.9);
      audio.playStuntCombo(1);
    }

    if (events.serviceRefilled) {
      stats.score += 150;
      showBanner(str.serviceBanner(), 2.2);
      audio.playServiceRepair();
    }

    evaluateCheckpoints();

    audio.update(FIXED_DT, physics.state, activeDriving, events.gravelIntensity, events.waterSplashIntensity);
    presentation.capture(physics.capturePose());
  }

  // =========================================================================
  // 4-MODE CINEMATIC CAMERA RIG (INCLUDING HERO SUSPENSION WHEEL-CAM!)
  // =========================================================================
  const tmpTargetPos = new THREE.Vector3();
  const tmpLookAt = new THREE.Vector3();

  function updateCamera(pose: VehiclePoseSnapshot, frameDt: number): void {
    const v = physics.state;
    const sinY = Math.sin(pose.yaw);
    const cosY = Math.cos(pose.yaw);
    // Rig local +X (left) = (cosY, 0, -sinY); local +Z (forward) = (sinY, 0, cosY)
    const speedRatio = clamp(Math.abs(v.forwardSpeed) / 36, 0, 1);

    let desiredFov = 54;

    if (stats.phase === "menu") {
      // Hero Title Overlook framing: puts the parked AX-08 rig slightly to the right so
      // yellow coilovers, beadlock rims, A-arms, knobby tires & sunlit terracotta cliffs shine unimpeded!
      const sway = Math.sin(simClock * 0.35) * 0.11;
      const az = pose.yaw + 0.56 + sway;
      const dist = 9.7;
      tmpTargetPos.set(pose.x + Math.sin(az) * dist, pose.y + 1.28, pose.z + Math.cos(az) * dist);
      tmpLookAt.set(pose.x - cosY * 1.15 + sinY * 0.25, pose.y + 0.45, pose.z + sinY * 1.15 + cosY * 0.25);
      desiredFov = 45;
    } else if (stats.cameraMode === "suspension") {
      // KEY 2 — THE SIGNATURE HERO SUSPENSION WHEEL-CAM!
      // Pulled back ~22% so the ENTIRE AX-08 (front red tow hooks + front-right wheel through all 6 big wheels)
      // AND the ENTIRE uncropped APEX PROVING CIRCUIT steel-truss gantry sit inside golden-thirds framing!
      const sideDist = 5.95;
      const fwdDist = 7.85;
      tmpTargetPos.set(
        pose.x + cosY * sideDist + sinY * fwdDist,
        pose.y + 0.3,
        pose.z - sinY * sideDist + cosY * fwdDist,
      );
      tmpLookAt.set(
        pose.x + cosY * 0.55 - sinY * 1.45,
        pose.y + 0.44,
        pose.z - sinY * 0.55 - cosY * 1.45,
      );
      desiredFov = 50 + speedRatio * 4;
    } else if (stats.cameraMode === "hood") {
      // KEY 3 — Armored Hood / Expedition Cab Cam
      tmpTargetPos.set(
        pose.x + sinY * 1.45,
        pose.y + 1.88 + Math.sin(pose.pitch) * 1.45,
        pose.z + cosY * 1.45,
      );
      tmpLookAt.set(
        pose.x + sinY * 18.0,
        pose.y + 1.2 + Math.sin(pose.pitch) * 10.0,
        pose.z + cosY * 18.0,
      );
      desiredFov = 62 + (v.turboActive ? 6 : 0);
    } else if (stats.cameraMode === "orbit") {
      // KEY 4 — Showcase Orbit Cam (interactive mouse drag or smooth gentle showcase spin!)
      if (!orbitDragging) orbitAngle += frameDt * 0.32;
      const r = 9.8;
      const h = Math.sin(orbitPitch) * r;
      const horiz = Math.cos(orbitPitch) * r;
      tmpTargetPos.set(
        pose.x + Math.sin(pose.yaw + orbitAngle) * horiz,
        pose.y + 0.8 + h,
        pose.z + Math.cos(pose.yaw + orbitAngle) * horiz,
      );
      tmpLookAt.set(pose.x, pose.y + 0.45, pose.z);
      desiredFov = 48;
    } else {
      // KEY 1 — Dynamic Motorsport Chase Cam (heroic quarter-angle swing on Mega Jumps + portrait-safe lift!)
      const isPortrait = camera.aspect < 0.85;
      const airSwing = v.airborne ? clamp(v.airtimeSec * 14, 0, 4.6) : 0;
      const chaseDist = (isPortrait ? 11.4 : 10.6) + speedRatio * 1.8 + (v.turboActive ? 0.9 : 0) - airSwing * 0.2;
      const chaseHeight = (isPortrait ? 4.95 : 4.2) + (v.airborne ? 0.35 : 0);
      const steerOffset = -v.steerSmoothed * 1.8 + airSwing;
      tmpTargetPos.set(
        pose.x - sinY * chaseDist + cosY * steerOffset,
        pose.y + chaseHeight,
        pose.z - cosY * chaseDist - sinY * steerOffset,
      );
      tmpLookAt.set(
        pose.x + sinY * (5.0 + speedRatio * 3.2),
        pose.y + (isPortrait ? 0.52 : 1.0),
        pose.z + cosY * (5.0 + speedRatio * 3.2),
      );
      desiredFov = (isPortrait ? 58 : 54) + speedRatio * 5 + (v.turboActive ? 4.5 : 0);
    }

    // Clamp camera above sculpted terrain so it NEVER clips underground!
    const groundAtCam = circuit.sampleTerrain(tmpTargetPos.x, tmpTargetPos.z).height;
    const minCamY = groundAtCam + (stats.cameraMode === "suspension" ? 0.72 : 1.35);
    if (tmpTargetPos.y < minCamY) tmpTargetPos.y = minCamY;

    const smoothRate = stats.cameraMode === "hood" ? 24 : stats.cameraMode === "suspension" ? 16 : 9.5;
    if (!camInitialized) {
      camPosSmoothed.copy(tmpTargetPos);
      camLookSmoothed.copy(tmpLookAt);
      camInitialized = true;
    } else {
      const k = 1 - Math.exp(-frameDt * smoothRate);
      camPosSmoothed.lerp(tmpTargetPos, k);
      camLookSmoothed.lerp(tmpLookAt, k);
    }

    // Subtle chassis-impact camera shake decay
    cameraShake = Math.max(0, cameraShake - frameDt * 2.2);
    const sx = cameraShake > 0.005 ? (Math.random() - 0.5) * cameraShake * 0.45 : 0;
    const sy = cameraShake > 0.005 ? (Math.random() - 0.5) * cameraShake * 0.45 : 0;

    camera.position.set(camPosSmoothed.x + sx, camPosSmoothed.y + sy, camPosSmoothed.z);
    camera.lookAt(camLookSmoothed);
    if (Math.abs(camera.fov - desiredFov) > 0.05) {
      camera.fov += (desiredFov - camera.fov) * (1 - Math.exp(-frameDt * 6));
      camera.updateProjectionMatrix();
    }
  }

  // =========================================================================
  // LIVE HUD & 6-WHEEL SUSPENSION TELEMETRY RENDERER
  // =========================================================================
  function updateHud(frameDt: number): void {
    if (bannerTimer > 0) {
      bannerTimer -= frameDt;
      if (bannerTimer <= 0) hudBanner.classList.remove("visible");
    }
    if (stats.phase !== "playing") return;

    const v = physics.state;
    const str = getStrings(locale);
    const speedKmh = Math.round(Math.abs(v.forwardSpeed) * 3.6);

    getEl("hud-lap").textContent = stats.mode === "trial" ? `${stats.lap}/${stats.totalLaps}` : "∞";
    getEl("hud-cp").textContent = `${stats.checkpoint}/${stats.totalCheckpoints}`;
    getEl("hud-clock").textContent = formatClock(stats.elapsedSec);
    getEl("hud-score").textContent = String(stats.score);

    const sectorKey = circuit.getSectorKeyAt(v.x, v.z);
    getEl("hud-sector").textContent = str.sectorNames[sectorKey] ?? "";

    getEl("hud-speed").textContent = String(speedKmh);
    getEl("hud-gear").textContent = v.gear === 0 ? "L" : v.gear < 0 ? "R" : String(v.gear);

    const diffEl = getEl("hud-difflock");
    diffEl.dataset.active = String(v.diffLockActive);

    const airEl = getEl("hud-airborne");
    airEl.dataset.active = String(v.airborne && v.airtimeSec > 0.12);
    airEl.textContent = str.airBadge(v.airtimeSec.toFixed(1));

    const turboPct = Math.round(v.turboCharge * 100);
    getEl("hud-turbo-pct").textContent = `${turboPct}%`;
    getEl<HTMLDivElement>("hud-turbo-fill").style.width = `${turboPct}%`;

    // Live 6-Wheel Suspension Travel Telemetry Bars!
    for (let i = 0; i < 6; i++) {
      const w = v.wheels[i]!;
      const bar = suspBarEls[i]!;
      const pct = Math.round(clamp(w.travelNorm, 0.06, 1) * 100);
      bar.style.height = `${pct}%`;
      if (w.travelNorm > 0.78 || w.impactFlash > 0.25) {
        bar.style.background = "#ff4524"; // Heavy compression / bumpstop!
      } else if (w.travelNorm < 0.22) {
        bar.style.background = "#39c6ca"; // Deep full droop!
      } else {
        bar.style.background = "#ffd000"; // Nominal electric-yellow active stroke
      }
    }
    getEl("hud-flex").textContent = `${Math.round(v.currentFlexDeg)}°`;
  }

  // =========================================================================
  // MAIN RENDER LOOP
  // =========================================================================
  function renderFrame(nowMs: number): void {
    requestAnimationFrame(renderFrame);
    const frameDt = Math.min(0.05, Math.max(0.001, (nowMs - lastFrameMs) / 1000));
    lastFrameMs = nowMs;

    if (automaticStep) {
      accumulator += frameDt;
      let steps = 0;
      while (accumulator >= FIXED_DT && steps < 4) {
        runFixedStep();
        accumulator -= FIXED_DT;
        steps++;
      }
    }

    const pose = presentation.sample(accumulator, FIXED_DT);

    // Update Hero 6x6 Articulated Rig
    rigVisual.updateFromPose(pose, {
      turboActive: physics.state.turboActive,
      braking: physics.state.braking,
      dt: frameDt,
      engineIdlePulse: stats.phase === "menu" ? simClock : 0,
    });

    // Update dynamic shadows tightly around player rig
    sunLight.target.position.set(pose.x, pose.y, pose.z);
    sunLight.position.set(
      pose.x + scenery.sunDirection.x * 115,
      pose.y + scenery.sunDirection.y * 115,
      pose.z + scenery.sunDirection.z * 115,
    );

    updateCamera(pose, frameDt);
    scenery.update(simClock, pose.seesawAngle, camera.position);
    vfx.update(frameDt, simClock, physics.state, camera);
    updateHud(frameDt);

    renderer.render(scene, camera);
  }

  // =========================================================================
  // INPUT LISTENERS, BUTTONS & PLATFORM BRIDGE
  // =========================================================================
  btnStart.addEventListener("click", () => startRun());
  btnModeTrial.addEventListener("click", () => {
    stats.mode = "trial";
    syncPhaseUi();
  });
  btnModeFreeroam.addEventListener("click", () => {
    stats.mode = "freeroam";
    syncPhaseUi();
  });
  btnTitleLivery.addEventListener("click", () => {
    const nextIdx = (LIVERY_ORDER.indexOf(stats.livery) + 1) % LIVERY_ORDER.length;
    setLivery(LIVERY_ORDER[nextIdx]!);
  });
  btnCam.addEventListener("click", () => {
    const nextIdx = (CAMERA_ORDER.indexOf(stats.cameraMode) + 1) % CAMERA_ORDER.length;
    setCameraMode(CAMERA_ORDER[nextIdx]!);
  });
  btnLivery.addEventListener("click", () => {
    const nextIdx = (LIVERY_ORDER.indexOf(stats.livery) + 1) % LIVERY_ORDER.length;
    setLivery(LIVERY_ORDER[nextIdx]!);
  });
  btnTune.addEventListener("click", () => {
    const nextOpen = tuneDrawer.hidden;
    tuneDrawer.hidden = !nextOpen;
    btnTune.setAttribute("aria-expanded", String(nextOpen));
  });
  btnTuneClose.addEventListener("click", () => {
    tuneDrawer.hidden = true;
    btnTune.setAttribute("aria-expanded", "false");
  });
  btnModeToggle.addEventListener("click", () => {
    stats.mode = stats.mode === "trial" ? "freeroam" : "trial";
    syncPhaseUi();
  });
  btnAudio.addEventListener("click", () => {
    audio.unlock();
    audio.setMuted(!audio.isMuted());
    const str = getStrings(locale);
    getEl("btn-audio-label").textContent = audio.isMuted() ? str.sfxOff : str.sfxOn;
    btnAudio.setAttribute("aria-pressed", String(!audio.isMuted()));
  });
  btnReset.addEventListener("click", () => {
    audio.unlock();
    physics.uprightInPlace();
    presentation.reset(physics.capturePose());
    showBanner(getStrings(locale).uprightBanner(), 1.8);
  });
  btnEndRestart.addEventListener("click", () => restartRun(undefined, true));
  btnEndFreeroam.addEventListener("click", () => {
    stats.mode = "freeroam";
    restartRun(undefined, true);
  });

  // Touch buttons
  const bindTouch = (id: string, key: keyof typeof touchInput) => {
    const el = getEl<HTMLButtonElement>(id);
    const down = (ev: PointerEvent) => {
      ev.preventDefault();
      audio.unlock();
      touchInput[key] = true;
      el.classList.add("held");
      el.setPointerCapture?.(ev.pointerId);
    };
    const up = () => {
      touchInput[key] = false;
      el.classList.remove("held");
    };
    el.addEventListener("pointerdown", down);
    el.addEventListener("pointerup", up);
    el.addEventListener("pointercancel", up);
    el.addEventListener("lostpointercapture", up);
  };
  bindTouch("touch-left", "left");
  bindTouch("touch-right", "right");
  bindTouch("touch-gas", "gas");
  bindTouch("touch-brake", "brake");
  bindTouch("touch-turbo", "turbo");
  bindTouch("touch-diff", "difflock");

  // Mouse drag in Showcase Orbit Cam (Key 4)
  renderer.domElement.addEventListener("pointerdown", (ev) => {
    audio.unlock();
    if (stats.cameraMode === "orbit") {
      orbitDragging = true;
      orbitLastX = ev.clientX;
      orbitLastY = ev.clientY;
    }
  });
  window.addEventListener("pointermove", (ev) => {
    if (!orbitDragging) return;
    orbitAngle -= (ev.clientX - orbitLastX) * 0.008;
    orbitPitch = clamp(orbitPitch + (ev.clientY - orbitLastY) * 0.005, 0.04, 0.85);
    orbitLastX = ev.clientX;
    orbitLastY = ev.clientY;
  });
  window.addEventListener("pointerup", () => {
    orbitDragging = false;
  });

  // Keyboard bindings
  window.addEventListener("keydown", (ev) => {
    if (ev.target instanceof HTMLInputElement || ev.target instanceof HTMLTextAreaElement) return;
    audio.unlock();
    if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space"].includes(ev.code)) {
      ev.preventDefault();
    }
    heldKeys.add(ev.code);

    if (ev.repeat) return;
    if (ev.code === "Enter" && stats.phase === "menu") {
      startRun();
      return;
    }
    if (ev.code === "Digit1") setCameraMode("chase");
    else if (ev.code === "Digit2") setCameraMode("suspension");
    else if (ev.code === "Digit3") setCameraMode("hood");
    else if (ev.code === "Digit4") setCameraMode("orbit");
    else if (ev.code === "KeyC") {
      const idx = (CAMERA_ORDER.indexOf(stats.cameraMode) + 1) % CAMERA_ORDER.length;
      setCameraMode(CAMERA_ORDER[idx]!);
    } else if (ev.code === "KeyP") {
      const idx = (LIVERY_ORDER.indexOf(stats.livery) + 1) % LIVERY_ORDER.length;
      setLivery(LIVERY_ORDER[idx]!);
    } else if (ev.code === "KeyT" && stats.phase === "playing") {
      const nextOpen = tuneDrawer.hidden;
      tuneDrawer.hidden = !nextOpen;
      btnTune.setAttribute("aria-expanded", String(nextOpen));
    } else if (ev.code === "KeyR" && stats.phase === "playing") {
      physics.uprightInPlace();
      presentation.reset(physics.capturePose());
      showBanner(getStrings(locale).uprightBanner(), 1.8);
    } else if (ev.code === "KeyM") {
      audio.setMuted(!audio.isMuted());
      const str = getStrings(locale);
      getEl("btn-audio-label").textContent = audio.isMuted() ? str.sfxOff : str.sfxOn;
      btnAudio.setAttribute("aria-pressed", String(!audio.isMuted()));
    } else if (ev.code === "Space" && stats.phase === "playing") {
      audio.playDiffLockClunk(true);
      showBanner(getStrings(locale).diffLockBanner(true), 1.4);
    }
  });

  window.addEventListener("keyup", (ev) => {
    heldKeys.delete(ev.code);
    if (ev.code === "Space" && stats.phase === "playing") {
      audio.playDiffLockClunk(false);
    }
  });
  window.addEventListener("blur", clearInputs);

  window.addEventListener("resize", () => {
    const w = window.innerWidth;
    const h = window.innerHeight;
    camera.aspect = w / Math.max(1, h);
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
  });

  // Project player rig screen bounds for Workbench direct-edit selection
  const projectObjects = (): ReadonlyArray<ProjectedObjectRef> => {
    const v = physics.state;
    const center = new THREE.Vector3(v.x, v.y + 0.6, v.z).project(camera);
    if (center.z > 1) return [];
    const nx = center.x * 0.5 + 0.5;
    const ny = -center.y * 0.5 + 0.5;
    return [
      {
        sceneId: stats.sceneId,
        objectId: "hero-rig-ax08",
        kind: "player",
        label: "AX-08 Expedition Rig",
        screenBounds: { x: clamp(nx - 0.12, 0, 1), y: clamp(ny - 0.1, 0, 1), w: 0.24, h: 0.2 },
      },
    ];
  };

  initPlatformBridge({
    specs,
    getStats: () => stats,
    getVehicle: () => physics.state,
    getTuning: () => tuning,
    getAudioTelemetry: () => audio.getTelemetry(),
    getLocale: () => locale,
    setLocale: (next) => {
      locale = next;
      applyLocaleToDom();
    },
    isReady: () => true,
    startRun: () => startRun(),
    restartRun: (seed, autoPlay) => restartRun(seed, autoPlay),
    resetRig: () => {
      physics.uprightInPlace();
      presentation.reset(physics.capturePose());
    },
    setAutomaticStep: (enabled) => {
      automaticStep = enabled;
    },
    stepTicks: (ticks) => {
      for (let i = 0; i < ticks; i++) runFixedStep();
    },
    applyTuningPatch,
    setTuning: (next) => applyTuningPatch(next, true),
    setCameraMode,
    setLivery,
    teleportToZone,
    projectObjects,
    clearInputs,
    suspendAudio: () => audio.suspend(),
    enterCleanCover: () => {
      cleanCoverActive = true;
      shell.dataset.cleanCover = "true";
    },
    restoreCleanCover: () => {
      cleanCoverActive = false;
      shell.dataset.cleanCover = "false";
    },
    isCleanCoverActive: () => cleanCoverActive,
  });

  // Initial sync & kick off RAF loop
  applyLocaleToDom();
  syncPhaseUi();
  requestAnimationFrame(renderFrame);
}

boot();
