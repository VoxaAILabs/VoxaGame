import { samplePlaytestSimulationTick } from "@pressmake/game-sdk";
import {
  createVoxaPlayRuntime,
  loseCanvasWebGLContext,
  type PlayDeclarations,
} from "@pressmake/game-sdk/voxa-play";
import config from "./config.json";
import { SCENE, STEP, clamp, createRun, lerp, tickRun, type Drive, type Phase, type Pose, type Tuning } from "./game/state.ts";
import { BERTH } from "./game/river.ts";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.ts";
import { createView } from "./game/view.ts";
import { DECK_PILE, RIDER_STOPS } from "./game/stack.ts";
import { getReedlightCopy, resolveInitialLocale, subscribeLocaleChange, type Locale } from "./game/locale.ts";

function find<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing game control #${id}`);
  return node as T;
}

const shell = find("game-shell");
const stage = find("three-root");
const view = createView(stage);
const welcome = find("welcome"), dash = find("playing-ui"), end = find("end");
const titleEl = find("title"), subtitleEl = find("subtitle"), welcomeNote = find("welcome-note");
const startBtnLabel = find("btn-start-label");
const touchPad = find("touch-pad"), keysHint = find("keys-hint");
const touchPaddles = find("touch-paddles"), touchRudder = find("touch-rudder");
const touchForward = find("touch-forward"), touchReverse = find("touch-reverse");
const touchLeft = find("touch-left"), touchRight = find("touch-right");
const endTitle = find("end-title"), endDesc = find("end-desc"), replay = find<HTMLButtonElement>("continue");
const count = find("count"), direction = find("direction"), clock = find<HTMLTimeElement>("clock"), toast = find("toast");
const startButton = find<HTMLButtonElement>("btn-start"), balance = find("balance");
const glowButton = find<HTMLButtonElement>("glow"), pauseButton = find<HTMLButtonElement>("pause"), restartButton = find<HTMLButtonElement>("restart");
const passengerIcons = find("passenger-icons");
const parcelIcons = RIDER_STOPS.map(() => passengerIcons.appendChild(document.createElement("i")));
const prefs = new URLSearchParams(location.search);
const initialSeed = Number(prefs.get("seed") ?? 42);
const initialScene = prefs.get("scene") || SCENE;
const base: Tuning = { ...config.values };
const pressed = new Set<string>(), held = new Map<number,string>();
const actionCodes = new Set(["ArrowUp","ArrowLeft","ArrowDown","ArrowRight","KeyW","KeyA","KeyS","KeyD","Space","KeyR","Escape"]);
let run = createRun(Number.isSafeInteger(initialSeed) ? initialSeed : 42, initialScene);
const previous: Pose = { ...run };
const renderPose: Pose = { ...run };
const neutral: Drive = { gas: 0, steer: 0 };
let scripted: Drive | null = null;
let alertUntil = 0;
let activeToast:
  | { kind: "drop" }
  | { kind: "allAboard" }
  | { kind: "rescued"; riderId: number }
  | { kind: "boarded"; riderId: number }
  | { kind: "contact"; contact: "fence" | "bank" | "pier" }
  | null = null;
let loadFailed = false;
let currentLocale: Locale = resolveInitialLocale();
let causticOn = true;
let automatic = true;
let accumulator = 0;
let audio: AudioContext | null = null;
let audioOutput: AnalyserNode | null = null;
const audioSamples = new Float32Array(1024);
let audioCueCount = 0;
let audioMuted = false;
let nextStrokeTick = 0;
let shownPhase: Phase | null = null;
let shownCargo = -1;
let updateAfter = 0;
let externalPaused = false;
let isTornDown = false;

const isEmbeddedPlay =
  window.parent !== window ||
  prefs.has("voxa_mount_id") ||
  prefs.has("voxa_challenge") ||
  prefs.has("voxa_release_id") ||
  prefs.has("voxa_build_id");

const VOXA_PLAY_DECLARATIONS: PlayDeclarations = {
  viewportMode: "responsive",
  minViewport: { width: 360, height: 640 },
  safeArea: true,
  fit: "contain",
  inputCapabilities: [
    { devices: ["touch"], touchPoints: 2, gestures: ["tap", "hold"] },
    { devices: ["keyboard", "pointer"], touchPoints: 0, gestures: [] },
  ],
  graphics: { backend: "webgl2", verifiedFallback: "canvas2d", memoryRisk: "medium" },
  audio: { required: false, supportsMute: true },
  requiredFeatures: [],
  lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 5000 },
  replay: { mode: "native" },
  experience: {
    start: "Tap Start Delivery on the river cove title screen",
    coreAction: "Steer the wooden skiff to pick up capybaras and dock at the post",
    observableResult: "The boat glides through reeds while capybaras stack onboard",
    restart: "Tap Restart to launch a fresh river delivery",
  },
};

function formatToast(): string {
  if (!activeToast) return "";
  const copy = getReedlightCopy(currentLocale);
  switch (activeToast.kind) {
    case "drop": return copy.toastDrop;
    case "allAboard": return copy.toastAllAboard;
    case "rescued": return copy.toastRescued(copy.stops[activeToast.riderId]?.name ?? RIDER_STOPS[activeToast.riderId]!.name);
    case "boarded": return copy.toastBoarded(copy.stops[activeToast.riderId]?.name ?? RIDER_STOPS[activeToast.riderId]!.name);
    case "contact": return copy.contacts[activeToast.contact];
  }
}

function applyLocale(locale: Locale): void {
  currentLocale = locale;
  const copy = getReedlightCopy(locale);
  document.documentElement.lang = locale;
  document.title = copy.docTitle;
  stage.setAttribute("aria-label", copy.stageAria);
  titleEl.textContent = copy.title;
  subtitleEl.textContent = copy.subtitle;
  welcomeNote.textContent = loadFailed ? copy.loadError : copy.welcomeNote;
  startBtnLabel.textContent = copy.startBtn;
  balance.setAttribute("aria-label", copy.balanceAria);
  glowButton.textContent = copy.glowText;
  glowButton.setAttribute("aria-label", copy.glowAria);
  restartButton.setAttribute("aria-label", copy.restartAria);
  keysHint.innerHTML = copy.keysHtml;
  touchPaddles.setAttribute("aria-label", copy.paddlesAria);
  touchRudder.setAttribute("aria-label", copy.rudderAria);
  touchForward.textContent = copy.touchForward;
  touchReverse.textContent = copy.touchReverse;
  touchLeft.textContent = copy.touchLeft;
  touchRight.textContent = copy.touchRight;
  view.setLocale(locale);
  toast.textContent = run.tick < alertUntil ? formatToast() : "";
  ui(true);
}

void view.ready.then(() => {
  startButton.disabled = false;
  voxaPlay.notifyInputReady();
}).catch(() => {
  loadFailed = true;
  welcomeNote.textContent = getReedlightCopy(currentLocale).loadError;
  voxaPlay.notifyError("ASSET_LOAD_FAILED", false);
});

function cue(notes: readonly number[], volume = .105, duration = .24): boolean {
  if (audioMuted || !audio || !audioOutput || audio.state !== "running") return false;
  for (let i = 0; i < notes.length; i++) {
    const source = audio.createOscillator();
    const gain = audio.createGain();
    const start = audio.currentTime + .064 * i;
    source.type = "sine";
    source.frequency.value = notes[i]!;
    gain.gain.setValueAtTime(.0001, start);
    gain.gain.exponentialRampToValueAtTime(volume / (i + 1), start + .016);
    gain.gain.exponentialRampToValueAtTime(.0001, start + duration - .01);
    source.connect(gain);
    gain.connect(audioOutput);
    source.start(start);
    source.stop(start + duration);
  }
  audioCueCount += 1;
  return true;
}

function enableAudio(): Promise<boolean> {
  if (audioMuted || !window.AudioContext) return Promise.resolve(false);
  if (!audio) {
    audio = new AudioContext();
    audioOutput = audio.createAnalyser();
    audioOutput.fftSize = audioSamples.length;
    audioOutput.connect(audio.destination);
  }
  return audio.resume().then(() => audio?.state === "running").catch(() => false);
}

function clearControls(): void {
  pressed.clear();
  held.clear();
  scripted = null;
  for (const button of touchPad.querySelectorAll(".is-held")) button.classList.remove("is-held");
}

function timeLabel(seconds: number): string {
  const tenths = Math.floor(seconds * 10 + .000001);
  return Math.floor(tenths / 600) + ":" + ((tenths % 600) / 10).toFixed(1).padStart(4, "0");
}

function ui(force = false): void {
  const copy = getReedlightCopy(currentLocale);
  const passengers = run.pile.order.length;
  if (shownPhase !== run.phase || force) {
    shell.dataset.phase = run.phase;
    welcome.hidden = run.phase !== "menu";
    dash.hidden = run.phase === "menu";
    end.hidden = run.phase !== "paused" && run.phase !== "cleared";
    pauseButton.setAttribute("aria-label", run.phase === "paused" ? copy.resumeAria : copy.pauseAria);
    if (run.phase === "paused") {
      endTitle.textContent = copy.pausedTitle;
      endDesc.textContent = copy.pausedDesc;
      replay.textContent = copy.pausedBtn;
    } else if (run.phase === "cleared") {
      endTitle.textContent = copy.clearedTitle(RIDER_STOPS.length);
      endDesc.textContent = copy.clearedDesc(timeLabel(run.tick * STEP));
      replay.textContent = copy.clearedBtn;
    }
    shownPhase = run.phase;
  }
  if (shownCargo !== passengers || force) {
    count.textContent = copy.countText(passengers, RIDER_STOPS.length);
    parcelIcons.forEach((icon, index) => icon.classList.toggle("filled", index < passengers));
    shownCargo = passengers;
  }
  if (run.phase === "menu" || run.tick < updateAfter && !force) return;
  updateAfter = run.tick + 6;
  let closest = BERTH as {x:number;z:number};
  let label = copy.berthLabel;
  let distance = Infinity;
  const hasSwimmer = run.pile.riders.some((rider) => rider.mode === "swimming");
  run.pile.riders.forEach((rider, index) => {
    if (rider.mode !== (hasSwimmer ? "swimming" : "waiting")) return;
    const d = Math.hypot(run.x-rider.x, run.z-rider.z);
    if (d < distance) {
      closest = rider;
      const stopCopy = copy.stops[index] ?? RIDER_STOPS[index]!;
      label = hasSwimmer ? copy.rescueLabel(stopCopy.name) : stopCopy.label;
      distance = d;
    }
  });
  const dx = closest.x-run.x, dz = closest.z-run.z;
  const azimuth = Math.atan2(-dx,-dz)-run.yaw;
  const bearing = Math.atan2(Math.sin(azimuth),Math.cos(azimuth));
  const arrow = Math.abs(bearing) < .54 ? "↑" : Math.abs(bearing) > 2.65 ? "↓" : bearing > 0 ? "←" : "→";
  direction.textContent = `${arrow} ${label} · ${Math.ceil(Math.hypot(dx,dz))} m`;
  const sway = Math.round(clamp(stackSway() * 100, 0, 100));
  balance.style.setProperty("--sway", sway + "%");
  balance.setAttribute("aria-valuenow", String(sway));
  const seconds = run.tick * STEP;
  clock.textContent = timeLabel(seconds);
  clock.dateTime = `PT${seconds.toFixed(1)}S`;
  if (run.tick >= alertUntil) {
    activeToast = null;
    toast.textContent = "";
  }
}

type Start = { seed?: number; sceneId?: string; startSceneId?: string };
function restart(start?: Start | number, play = true) {
  const options = typeof start === "number" ? { seed: start } : (start ?? {});
  run = createRun(typeof options.seed === "number" && Number.isSafeInteger(options.seed) ? options.seed : run.seed,
    options.startSceneId || options.sceneId || run.sceneId, play ? "playing" : "menu");
  Object.assign(previous, run);
  accumulator = 0;
  updateAfter = 0;
  alertUntil = 0;
  activeToast = null;
  nextStrokeTick = 0;
  toast.textContent = "";
  view.reset();
  clearControls();
  ui(true);
  if (play) voxaPlay.notifyStarted();
  return snapshot();
}

function togglePause(): void {
  if (run.phase !== "playing" && run.phase !== "paused") return;
  run.phase = run.phase === "paused" ? "playing" : "paused";
  accumulator = 0;
  Object.assign(previous, run);
  clearControls();
  ui(true);
}

startButton.addEventListener("click", (event) => {
  void voxaPlay.notifyUserGesture(event);
  if (!audioMuted) void enableAudio();
  restart();
});
restartButton.addEventListener("click", () => restart());
pauseButton.addEventListener("click", togglePause);
replay.addEventListener("click", () => { if (run.phase === "paused") togglePause(); else restart(); });
glowButton.addEventListener("click", () => {
  causticOn = !causticOn;
  glowButton.setAttribute("aria-pressed", String(causticOn));
});
window.addEventListener("keydown", (event) => {
  if (externalPaused || isTornDown) return;
  if (!actionCodes.has(event.code)) return;
  if (run.phase !== "menu") event.preventDefault();
  if (event.code === "KeyR" && !event.repeat && run.phase !== "menu") { restart(); return; }
  if (event.code === "Escape" && !event.repeat) { togglePause(); return; }
  pressed.add(event.code);
});
window.addEventListener("keyup", (event) => pressed.delete(event.code));
window.addEventListener("blur", clearControls);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) clearControls();
});

// WebKit can open a selection callout during a long touch even after pointerdown is canceled.
const cancelTouchDefault = (event: Event) => {
  if (event.cancelable) event.preventDefault();
};
touchPad.addEventListener("touchstart", cancelTouchDefault, { passive: false });
touchPad.addEventListener("contextmenu", cancelTouchDefault);
touchPad.addEventListener("selectstart", cancelTouchDefault);
for (const button of touchPad.querySelectorAll<HTMLButtonElement>("[data-move]")) {
  button.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || run.phase !== "playing") return;
    event.preventDefault();
    held.set(event.pointerId, button.dataset.move!);
    button.classList.add("is-held");
    button.setPointerCapture(event.pointerId);
  });
  const release = (event: PointerEvent) => {
    held.delete(event.pointerId);
    if (![...held.values()].includes(button.dataset.move!)) button.classList.remove("is-held");
  };
  button.addEventListener("pointerup", release);
  button.addEventListener("pointercancel", release);
  button.addEventListener("lostpointercapture", release);
}

function drive(): Drive {
  if (scripted) return scripted;
  const touching = [...held.values()];
  const moving = (move: string, ...keys: string[]) => Number(touching.includes(move) || keys.some((key) => pressed.has(key)));
  return { gas: moving("gas", "KeyW", "ArrowUp", "Space") - moving("reverse", "KeyS", "ArrowDown"),
    steer: moving("right", "KeyD", "ArrowRight") - moving("left", "KeyA", "ArrowLeft") };
}

function step(input: Drive): void {
  const count = run.pile.order.length;
  const dropped = run.pile.drops;
  const rescued = run.pile.recoveries;
  Object.assign(previous, run);
  tickRun(run,input,base);
  if (input.gas !== 0 && run.tick >= nextStrokeTick && cue([196, 246.94], .075, .23)) {
    nextStrokeTick = run.tick + 31;
  }
  if (run.pile.drops > dropped) {
    activeToast = { kind: "drop" };
    toast.textContent = formatToast();
    alertUntil = run.tick + 152;
    cue([349.23,277.18]);
    updateAfter = 0;
  } else if (run.pile.order.length > count) {
    const riderId = run.pile.order.at(-1)!;
    activeToast = run.pile.order.length === RIDER_STOPS.length
      ? { kind: "allAboard" }
      : run.pile.recoveries > rescued
        ? { kind: "rescued", riderId }
        : { kind: "boarded", riderId };
    toast.textContent = formatToast();
    alertUntil = run.tick + 112;
    cue([523.25,698.46]);
    updateAfter = 0;
  } else if (run.lastContactTick === run.tick && run.contact && run.tick >= alertUntil - 45) {
    activeToast = { kind: "contact", contact: run.contact };
    toast.textContent = formatToast();
    alertUntil = run.tick + 100;
  }
  if (run.phase === "cleared") {
    cue([523.25,659.26,783.99,1046.5]);
    clearControls();
    voxaPlay.notifyGameOver();
  }
  samplePlaytestSimulationTick();
}

function stackSway(): number {
  return run.pile.order.reduce((max, id) => {
    const rider = run.pile.riders[id]!;
    return Math.max(max, Math.abs(rider.roll) * 1.68, Math.abs(rider.x-DECK_PILE.x) / .93, Math.abs(rider.vx) *.24);
  }, 0);
}

function snapshot() {
  const packed = run.pile.order.length;
  const top = run.pile.riders[run.pile.order.at(-1) ?? -1];
  const swimmers = run.pile.riders.filter((rider) => rider.mode === "swimming");
  let audioOutputPeak = 0;
  if (audio?.state === "running" && audioOutput) {
    audioOutput.getFloatTimeDomainData(audioSamples);
    for (const sample of audioSamples) audioOutputPeak = Math.max(audioOutputPeak, Math.abs(sample));
  }
  return {
    schemaVersion: 1 as const, phase: run.phase, sceneId: run.sceneId, seed: run.seed, tick: run.tick,
    metrics: { playerX: run.x*48, playerY: run.z*48, hull: 100, maxHull: 100, boostCharge: 1, upgradeCount: 0,
      score: packed, ringsPassed: packed, cargo: packed, stackHeight: packed, stackSway: stackSway(),
      topOffset: Math.abs((top?.x ?? DECK_PILE.x)-DECK_PILE.x), topRoll: top?.roll ?? 0, topHeight: top?.y ?? 0,
      drops: run.pile.drops, recoveries: run.pile.recoveries, swimming: swimmers.length, fenceContacts: run.fenceContacts,
      swimmerX: swimmers[0]?.x ?? 0, swimmerZ: swimmers[0]?.z ?? 0,
      speed: run.speed, yaw: run.yaw, timeSeconds: run.tick*STEP, renderer: view.renderer,
      audioContextState: audio?.state ?? "unavailable", audioUnlocked: audio?.state === "running",
      audioMuted, audioCueCount, audioOutputPeak },
    recentEvents: [...run.events], objects: view.objects(run),
  };
}

function applyConfigPatch(patch: Record<string, unknown>) {
  for (const spec of config.specs) {
    const key = spec.key as keyof Tuning;
    const val = patch[key];
    if (typeof val !== "number" || !Number.isFinite(val)) continue;
    base[key] = Number((spec.min + Math.round((clamp(val, spec.min, spec.max) - spec.min) / spec.step) * spec.step).toFixed(2));
  }
  return { ...base };
}

const hook = {
  schemaVersion: 1,
  isReady: () => !startButton.disabled,
  getSnapshot: snapshot,
  getState: snapshot,
  restart,
  start: restart,
  reset: (start?: Start | number) => restart(start, false),
  setStartConfig: (start: Start) => restart(start, false),
  setSeed: (seed: number) => restart(seed, run.phase === "playing"),
  setSceneId: (sceneId: string) => restart({ sceneId }, run.phase === "playing"),
  setAutomaticStep(enabled: boolean) { automatic = enabled; accumulator = 0; },
  applyConfigPatch,
  setConfig: (next: Record<string, unknown>) => applyConfigPatch(next.values && typeof next.values === "object" ? next.values as Record<string,unknown> : next),
  step(ticks = 1, input: Partial<Drive> = {}) {
    const count = Number.isFinite(ticks) ? clamp(Math.floor(ticks), 0, 3600) : 0;
    for (let frame = 0; frame < count; frame++) if (run.phase === "playing") step({ ...neutral, ...input });
    Object.assign(previous,run);
    ui(true);
    return snapshot();
  },
  setInput(input?: Partial<Drive>) { scripted = input ? { ...neutral, ...input } : null; },
  getProjectionObjects: () => [...view.objects(run), view.getArtRecipeDescriptor(run.sceneId)],
  applyObjectPatch: (
    objectId: string,
    patch: Readonly<Record<string, unknown>>,
    meta?: { documentRevision?: number; operationId?: string; applyPolicy?: "live" | "next_restart" },
  ) => view.applyObjectPatch(objectId, patch, meta),
};
(window as Window & { __PRESSMAKE__?: typeof hook }).__PRESSMAKE__ = hook;

const cleanupBridge = initDormantPreviewBridge({
  getRun: () => run,
  getTuning: () => ({ ...base }),
  applyTuningPatch: (patch) => { applyConfigPatch({ ...patch }); },
  specs: config.specs as readonly TuningSpecLike[],
  isReady: () => !startButton.disabled,
  projectObjects: () => [...view.objects(run), view.getArtRecipeDescriptor(run.sceneId)],
  applyObjectPatch: (objectId, patch, meta) => view.applyObjectPatch(objectId, patch, meta),
  clearInputs: clearControls,
  suspendAudio: () => { void audio?.suspend().catch(() => {}); },
  restartRun: (seed, autoPlay) => { restart(seed, autoPlay); },
});

const cleanupLocale = subscribeLocaleChange((nextLocale) => {
  applyLocale(nextLocale);
});

let animation = 0;

const voxaPlay = createVoxaPlayRuntime({
  declarations: VOXA_PLAY_DECLARATIONS,
  canvas: view.canvas,
  audio: {
    hasAudio: true,
    initialMuted: isEmbeddedPlay,
    getAudioContext: () => audio,
    onMuteChange: (muted) => {
      audioMuted = muted;
      if (muted && audio?.state === "running") {
        void audio.suspend().catch(() => {});
      }
    },
    onUnlockInGesture: () => enableAudio(),
    onSuspend: () => {
      if (audio?.state === "running") void audio.suspend().catch(() => {});
    },
    onClose: () => {
      if (audio && audio.state !== "closed") void audio.close().catch(() => {});
      audio = null;
      audioOutput = null;
    },
  },
  hooks: {
    onStart: (mode) => {
      if (mode === "instant" && run.phase === "menu" && !startButton.disabled) {
        restart();
        return { started: true };
      }
    },
    onPause: () => {
      externalPaused = true;
      accumulator = 0;
      if (animation) {
        cancelAnimationFrame(animation);
        animation = 0;
      }
    },
    onResume: () => {
      if (isTornDown) return;
      externalPaused = false;
      accumulator = 0;
      Object.assign(previous, run);
      if (!animation) animation = requestAnimationFrame(frame);
    },
    onClearInputs: clearControls,
    onReplay: () => {
      restart(run.seed, true);
    },
    onTeardown: () => {
      isTornDown = true;
      externalPaused = true;
      if (animation) {
        cancelAnimationFrame(animation);
        animation = 0;
      }
      cleanupLocale();
      cleanupBridge();
      view.dispose();
      loseCanvasWebGLContext(view.canvas);
    },
  },
});

window.addEventListener("pagehide", event => {
  if (event.persisted) return;
  voxaPlay.dispose();
});

function frame(now: number): void {
  if (isTornDown || externalPaused) return;
  const dt = voxaPlay.stepClock(now, .09);
  if (automatic && run.phase === "playing") {
    accumulator += dt;
    const input = drive();
    while (accumulator >= STEP && run.phase === "playing") { step(input); accumulator -= STEP; }
  }
  const alpha = run.phase === "playing" && automatic ? accumulator / STEP : 1;
  renderPose.x = lerp(previous.x, run.x, alpha);
  renderPose.z = lerp(previous.z, run.z, alpha);
  renderPose.yaw = lerp(previous.yaw, run.yaw, alpha);
  renderPose.speed = lerp(previous.speed, run.speed, alpha);
  renderPose.turn = lerp(previous.turn, run.turn, alpha);
  const presentation = { ...base, glow: causticOn ? base.glow : 0 };
  view.render(run,renderPose,dt,presentation);
  voxaPlay.afterRenderFrame(view.canvas);
  voxaPlay.notifyFirstFrame(view.canvas.clientWidth || window.innerWidth, view.canvas.clientHeight || window.innerHeight, view.canvas);
  ui();
  animation = requestAnimationFrame(frame);
}
applyLocale(currentLocale);
animation = requestAnimationFrame(frame);
