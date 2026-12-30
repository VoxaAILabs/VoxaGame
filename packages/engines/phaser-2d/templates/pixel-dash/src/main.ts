import playDeclarations from "./voxa-play.json";
import Phaser from "phaser";
import { createStageRetry } from "@pressmake/game-sdk/recent-play";
import {
  createVoxaPlayRuntime,
  createPausableTimer,
  disposePhaserGame,
  type PlayDeclarations,
} from "@pressmake/game-sdk/voxa-play";
import assetsManifest from "./assets.manifest.json";
import configFile from "./config.json";
import { DashAudio } from "./game/audio.js";
import {
  detectGameLocale,
  getPixelDashCopy,
  subscribeLocaleChanges,
  type GameLocale,
} from "./game/i18n.js";
import { PixelDashScene, type PixelDashAssetUrls } from "./game/phaserScene.js";
import { initDormantPreviewBridge, type TuningSpecLike } from "./game/previewBridge.js";
import {
  DASH_UPGRADES,
  FIXED_DT,
  PixelDashSim,
  getJumpPadVisualState,
  type DashTuningValues,
  type SimEvent,
  type SimInput,
} from "./game/sim.js";

const initialValues = configFile.values as DashTuningValues;
const params = new URLSearchParams(window.location.search);
const rawSeed = params.get("seed");
const parsedSeed = rawSeed !== null && /^-?\d+$/.test(rawSeed.trim()) ? Number.parseInt(rawSeed.trim(), 10) : 42;
const initialSeed = Number.isSafeInteger(parsedSeed) ? parsedSeed : 42;

const requestedScene = params.get("scene");
if (requestedScene !== null && requestedScene !== "rooftop-run") {
  throw new Error(`Unknown Pixel Dash scene "${requestedScene}" (expected "rooftop-run")`);
}

const findSlot = (slotId: string) => assetsManifest.slots.find((s) => s.slotId === slotId);
const heroSlot = findSlot("hero-fox");
const heroIdle1Slot = findSlot("hero-fox-idle-1");
const heroRunSlots = [0, 1, 2, 3, 4, 5].map((i) => findSlot(`hero-fox-run-${i}`));
const heroJumpSlot = findSlot("hero-fox-jump");
const heroFallSlot = findSlot("hero-fox-fall");
const heroDashSlot = findSlot("hero-fox-dash");
const skylineSlot = findSlot("skyline-bg");
const crystalSlot = findSlot("dash-crystal");
const jumpPadSlot = findSlot("jump-pad");
const jumpPadCompressedSlot = findSlot("jump-pad-compressed");
const jumpPadExtendedSlot = findSlot("jump-pad-extended");
const portalSlot = findSlot("neon-portal");
const backdropSlot = findSlot("title-backdrop");

const sceneAssetUrls: PixelDashAssetUrls = {
  ...(heroSlot ? { heroUrl: `./${heroSlot.adoptedPath}` } : {}),
  ...(heroIdle1Slot ? { heroIdle1Url: `./${heroIdle1Slot.adoptedPath}` } : {}),
  ...(heroRunSlots.every(Boolean)
    ? { heroRunUrls: heroRunSlots.map((slot) => `./${slot!.adoptedPath}`) }
    : {}),
  ...(heroJumpSlot ? { heroJumpUrl: `./${heroJumpSlot.adoptedPath}` } : {}),
  ...(heroFallSlot ? { heroFallUrl: `./${heroFallSlot.adoptedPath}` } : {}),
  ...(heroDashSlot ? { heroDashUrl: `./${heroDashSlot.adoptedPath}` } : {}),
  ...(skylineSlot ? { skylineUrl: `./${skylineSlot.adoptedPath}` } : {}),
  ...(crystalSlot ? { crystalUrl: `./${crystalSlot.adoptedPath}` } : {}),
  ...(jumpPadSlot ? { jumpPadUrl: `./${jumpPadSlot.adoptedPath}` } : {}),
  ...(jumpPadCompressedSlot ? { jumpPadCompressedUrl: `./${jumpPadCompressedSlot.adoptedPath}` } : {}),
  ...(jumpPadExtendedSlot ? { jumpPadExtendedUrl: `./${jumpPadExtendedSlot.adoptedPath}` } : {}),
  ...(portalSlot ? { portalUrl: `./${portalSlot.adoptedPath}` } : {}),
};

const sim = new PixelDashSim(initialValues, initialSeed);
const audio = new DashAudio();
const isEmbeddedPlay =
  window.parent !== window ||
  params.has("voxa_mount_id") ||
  params.has("voxa_challenge") ||
  params.has("voxa_release_id") ||
  params.has("voxa_build_id");

const VOXA_PLAY_DECLARATIONS = playDeclarations as PlayDeclarations;

const keyState = {
  left: false,
  right: false,
  up: false,
  down: false,
  space: false,
  touchLeft: false,
  touchRight: false,
  touchJump: false,
  queuedDash: false,
};

function clearInputs(): void {
  keyState.left = false;
  keyState.right = false;
  keyState.up = false;
  keyState.down = false;
  keyState.space = false;
  keyState.touchLeft = false;
  keyState.touchRight = false;
  keyState.touchJump = false;
  keyState.queuedDash = false;
}

function readInputs(): Required<SimInput> {
  const dash = keyState.queuedDash;
  if (dash) keyState.queuedDash = false;
  return {
    left: keyState.left || keyState.touchLeft,
    right: keyState.right || keyState.touchRight,
    jump: keyState.space || keyState.up || keyState.touchJump,
    dash,
    up: keyState.up,
    down: keyState.down,
  };
}

function queueDash(): void {
  if (sim.state.phase === "playing") keyState.queuedDash = true;
}

function formatSpeedrunTime(ms: number): string {
  const totalCs = Math.floor(Math.max(0, ms) / 10);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const sec = totalSec % 60;
  const min = Math.floor(totalSec / 60);
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}.${String(cs).padStart(2, "0")}`;
}

const shellEl = document.getElementById("game-shell")!;
const menuEl = document.getElementById("overlay-menu")!;
const hudEl = document.getElementById("hud")!;
const upgradeEl = document.getElementById("overlay-upgrade")!;
const upgradeListEl = document.getElementById("upgrade-list")!;
const endEl = document.getElementById("overlay-end")!;
const touchEl = document.getElementById("touch-controls")!;
const touchHintEl = document.getElementById("touch-hint")!;

const lanternsNumEl = document.getElementById("hud-lanterns-num")!;
const lanternsTotalEl = document.getElementById("hud-lanterns-total")!;
const timerEl = document.getElementById("hud-timer")!;
const comboEl = document.getElementById("hud-combo")!;
const heartEls = Array.from(document.querySelectorAll<SVGElement>("#hud-hull .pd-heart"));
const boostFillEl = document.getElementById("hud-boost-fill")!;
const toastEl = document.getElementById("hud-toast")!;
const muteBtnEl = document.getElementById("btn-mute")!;
const muteWavesEl = document.getElementById("mute-waves") as SVGElement | null;
const muteSlashEl = document.getElementById("mute-slash") as SVGElement | null;

const endEyebrowEl = document.getElementById("end-eyebrow")!;
const endTitleEl = document.getElementById("end-title")!;
const endGradeEl = document.getElementById("end-grade")!;
const endTimeEl = document.getElementById("end-time")!;
const endCoinsEl = document.getElementById("end-coins")!;
const endDeathsEl = document.getElementById("end-deaths")!;
const endStatsEl = document.getElementById("end-stats")!;

let locale: GameLocale = detectGameLocale();
let copy = getPixelDashCopy(locale);

function applyStaticLocaleChrome(): void {
  document.documentElement.lang = locale;
  document.title = copy.docTitle;
  shellEl.setAttribute("data-locale", locale);
  document.getElementById("phaser-root")?.setAttribute("aria-label", copy.canvasAria);
  menuEl.setAttribute("aria-label", copy.menuAria);
  const setText = (id: string, text: string) => {
    const node = document.getElementById(id);
    if (node) node.textContent = text;
  };
  setText("menu-eyebrow", copy.menuEyebrow);
  setText("menu-title", copy.menuTitle);
  setText("menu-lead", copy.menuLead);
  setText("btn-start-label", copy.startCta);
  setText("hint-move-label", copy.hintMove);
  setText("hint-jump-key", copy.hintJumpKey);
  setText("hint-jump-label", copy.hintJump);
  setText("hint-dash-label", copy.hintDash);
  setText("hint-restart-label", copy.hintRestart);
  hudEl.setAttribute("aria-label", copy.hudAria);
  document.getElementById("hud-stars")?.setAttribute("aria-label", copy.starsAria);
  timerEl.setAttribute("aria-label", copy.timerAria);
  document.getElementById("hud-hull")?.setAttribute("aria-label", copy.hullAria);
  document.getElementById("hud-dash")?.setAttribute("aria-label", copy.dashAria);
  setText("hud-dash-label", copy.dashLabel);
  muteBtnEl.title = copy.muteTitle;
  muteBtnEl.setAttribute("aria-label", copy.muteAria);
  const hudRestartBtn = document.getElementById("btn-hud-restart");
  if (hudRestartBtn) {
    hudRestartBtn.title = copy.restartTitle;
    hudRestartBtn.setAttribute("aria-label", copy.restartAria);
  }
  upgradeEl.setAttribute("aria-label", copy.upgradeAria);
  setText("upgrade-eyebrow", copy.upgradeEyebrow);
  setText("upgrade-title", copy.upgradeTitle);
  endEl.setAttribute("aria-label", copy.endAria);
  setText("end-lbl-time", copy.metricTime);
  setText("end-lbl-coins", copy.metricCoins);
  setText("end-lbl-deaths", copy.metricDeaths);
  setText("btn-restart-label", copy.restartCta);
  touchHintEl.textContent = copy.touchHint;
  document.getElementById("touch-left")?.setAttribute("aria-label", copy.touchLeftAria);
  document.getElementById("touch-right")?.setAttribute("aria-label", copy.touchRightAria);
  document.getElementById("touch-dash")?.setAttribute("aria-label", copy.touchDashLabel);
  setText("touch-dash-label", copy.touchDashLabel);
  document.getElementById("touch-boost")?.setAttribute("aria-label", copy.touchJumpLabel);
  setText("touch-jump-label", copy.touchJumpLabel);
}

const toastTimer = createPausableTimer();
function showToast(msg: string): void {
  toastEl.textContent = msg;
  toastEl.hidden = false;
  toastTimer.schedule(() => { toastEl.hidden = true; }, 1400);
}

const touchHintTimer = createPausableTimer();
let touchHintDismissed = false;
function dismissTouchHint(): void {
  touchHintDismissed = true;
  touchHintTimer.cancel();
  touchHintEl.hidden = true;
  touchHintEl.classList.remove("is-fading");
}

function triggerTouchHint(): void {
  const isTouchViewport = window.innerWidth <= 768 || navigator.maxTouchPoints > 0;
  if (!isTouchViewport) return;
  touchHintDismissed = false;
  touchHintEl.classList.remove("is-fading");
  touchHintEl.hidden = false;
  touchHintTimer.schedule(() => {
    touchHintEl.classList.add("is-fading");
    touchHintTimer.schedule(() => {
      touchHintEl.hidden = true;
      touchHintEl.classList.remove("is-fading");
    }, 320);
  }, 2000);
}

function syncMuteUI(): void {
  const muted = audio.isMuted();
  muteBtnEl.dataset.muted = String(muted);
  muteBtnEl.setAttribute("aria-pressed", String(muted));
  if (muteWavesEl) muteWavesEl.style.display = muted ? "none" : "";
  if (muteSlashEl) muteSlashEl.style.display = muted ? "" : "none";
}

let lastPhase = sim.state.phase;

function syncUI(): void {
  const s = sim.state;
  const phaseChanged = s.phase !== lastPhase;
  lastPhase = s.phase;

  shellEl.setAttribute("data-phase", s.phase);
  menuEl.hidden = s.phase !== "menu";
  hudEl.hidden = s.phase === "menu";
  upgradeEl.hidden = s.phase !== "upgrade";
  endEl.hidden = s.phase !== "cleared" && s.phase !== "failed";
  const showTouch = s.phase === "playing" && (window.innerWidth <= 768 || navigator.maxTouchPoints > 0);
  touchEl.hidden = !showTouch;

  if (phaseChanged && s.phase === "playing") {
    triggerTouchHint();
  } else if (!showTouch && !touchHintDismissed) {
    touchHintEl.hidden = true;
  }

  lanternsNumEl.textContent = String(s.lanternsCollected);
  lanternsTotalEl.textContent = `/ ${s.totalLanterns}`;
  timerEl.textContent = formatSpeedrunTime(s.speedrunMs);

  if (s.combo > 1) {
    comboEl.textContent = copy.comboText(s.combo);
    comboEl.hidden = false;
  } else {
    comboEl.hidden = true;
  }

  for (let i = 0; i < heartEls.length; i++) {
    heartEls[i]!.classList.toggle("is-empty", i >= s.hull);
  }
  boostFillEl.style.width = `${Math.round(sim.boostCharge * 100)}%`;

  if (s.phase === "cleared") {
    const grade = s.grade ?? "B";
    endEyebrowEl.textContent = copy.clearedEyebrow;
    endTitleEl.textContent = copy.clearedTitle;
    endGradeEl.textContent = grade;
    endGradeEl.dataset.grade = grade;
    endTimeEl.textContent = formatSpeedrunTime(s.speedrunMs);
    endCoinsEl.textContent = `${s.lanternsCollected} / ${s.totalLanterns}`;
    endDeathsEl.textContent = String(s.deaths);
    endStatsEl.textContent = copy.clearedStats(s.score, grade);
  } else if (s.phase === "failed") {
    endEyebrowEl.textContent = copy.failedEyebrow;
    endTitleEl.textContent = copy.failedTitle;
    endGradeEl.textContent = "F";
    endGradeEl.dataset.grade = "F";
    endTimeEl.textContent = formatSpeedrunTime(s.speedrunMs);
    endCoinsEl.textContent = `${s.lanternsCollected} / ${s.totalLanterns}`;
    endDeathsEl.textContent = String(s.deaths);
    endStatsEl.textContent = copy.failedStats(s.score, s.lanternsCollected, s.totalLanterns);
  }
}

function renderUpgradeChoices(): void {
  upgradeListEl.innerHTML = "";
  for (const up of DASH_UPGRADES) {
    const localized = copy.upgrades[up.id];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "upgrade-btn";
    btn.dataset.upgradeId = up.id;
    const title = document.createElement("strong");
    title.textContent = localized?.title ?? up.title;
    const desc = document.createElement("span");
    desc.textContent = localized?.desc ?? up.desc;
    btn.append(title, desc);
    upgradeListEl.appendChild(btn);
  }
}

function resolveEventToast(ev: SimEvent): string | undefined {
  if (ev.event === "game_start") return undefined;
  if (ev.event === "game_restart") return copy.toastRestart;
  if (ev.event === "upgrade_offered") return copy.toastUpgradeOffered;
  if (ev.event === "upgrade_selected") {
    const lastId = sim.state.activeUpgradeIds[sim.state.activeUpgradeIds.length - 1];
    const localized = lastId ? copy.upgrades[lastId] : undefined;
    const fallbackTitle = DASH_UPGRADES.find((u) => u.id === lastId)?.title ?? "";
    return copy.toastUpgradeSelected(localized?.title ?? fallbackTitle);
  }
  if (ev.cue === "crystal") return copy.toastCrystal;
  if (ev.cue === "checkpoint") return copy.toastCheckpoint;
  if (ev.event === "hazard_hit") {
    return ev.message?.includes("\u6df1\u6e0a") ? copy.toastHazardFall : copy.toastHazardTrap;
  }
  if (ev.event === "run_clear") return copy.toastPortalClear(sim.state.grade ?? "B");
  return locale === "zh-CN" ? ev.message : undefined;
}

function handleEvents(events: SimEvent[]): void {
  for (const ev of events) {
    if (ev.event === "game_start" || ev.event === "game_restart" || ev.event === "upgrade_offered") {
      recent.clear();
    }
    audio.playEvent(ev);
    const toastMsg = resolveEventToast(ev);
    if (toastMsg) showToast(toastMsg);
    if (ev.event === "upgrade_offered") renderUpgradeChoices();
    if (ev.event === "game_start") voxaPlay.notifyStarted();
    if (ev.event === "run_clear" || ev.event === "run_fail") voxaPlay.notifyGameOver();
  }
  syncUI();
}

const recent = createStageRetry<typeof sim.state, SimInput>(1 / FIXED_DT, state => {
  clearInputs();
  sim.state = state;
  phaserScene.handleJuiceEvents([{ event: "game_restart", tick: state.tick }]);
  syncUI();
});

const phaserScene = new PixelDashScene(
  sim,
  () => {
    const input = readInputs();
    if (sim.state.phase !== "playing") return input;
    return recent.next(sim.state, input, Boolean(input.jump || input.dash || input.left || input.right || input.down));
  },
  handleEvents,
  sceneAssetUrls,
  locale,
);

function applyLocale(nextLocale: GameLocale): void {
  locale = nextLocale;
  copy = getPixelDashCopy(locale);
  phaserScene.setLocale(locale);
  applyStaticLocaleChrome();
  if (sim.state.phase === "upgrade") {
    renderUpgradeChoices();
  }
  syncUI();
}
applyLocale(locale);
const unsubscribeLocale = subscribeLocaleChanges(applyLocale);

if (backdropSlot) {
  menuEl.dataset.backdropHash = backdropSlot.adoptedHash;
  // Let the live animated rain-night rooftop world shine on the curated template,
  // while immediately adopting any custom creator-replaced poster from Assets Workshop.
  const isBuiltInCurated =
    backdropSlot.provenance?.source === "procedural" ||
    backdropSlot.provenance?.provider === "pressmake-curated";
  if (!isBuiltInCurated) {
    menuEl.style.backgroundImage = `linear-gradient(96deg, rgba(8, 10, 24, 0.84), rgba(14, 14, 42, 0.25)), url("./${backdropSlot.adoptedPath}")`;
    menuEl.style.backgroundSize = "cover";
    menuEl.style.backgroundPosition = "center";
  }
}

// Phaser 3's default start installs an anonymous visibility listener and replaces
// window.onblur/onfocus. Keep the same loop and events with mount-owned listeners.
class PixelDashGame extends Phaser.Game {
  override isRunning = false;

  protected override start(): void {
    this.isRunning = true;
    this.config.postBoot(this);
    this.loop.start(this.step.bind(this));
    const events = Phaser.Core.Events;
    this.events.on(events.HIDDEN, this.onHidden, this);
    this.events.on(events.VISIBLE, this.onVisible, this);
    this.events.on(events.BLUR, this.onBlur, this);
    this.events.on(events.FOCUS, this.onFocus, this);
    const { resources } = voxaPlay;
    resources.addListener(document, "visibilitychange", () => {
      if (document.hidden) clearInputs();
      this.events.emit(document.hidden ? events.HIDDEN : events.VISIBLE);
    });
    resources.addListener(window, "blur", () => {
      clearInputs();
      this.events.emit(events.BLUR);
    });
    resources.addListener(window, "focus", () => this.events.emit(events.FOCUS));
  }
}

const game = new PixelDashGame({
  // The game owns its Web Audio graph. Avoid a second Phaser context.
  audio: { noAudio: true },
  type: Phaser.AUTO,
  parent: "phaser-root",
  width: window.innerWidth,
  height: window.innerHeight,
  backgroundColor: "#121329",
  pixelArt: true,
  scale: { mode: Phaser.Scale.RESIZE, autoCenter: Phaser.Scale.CENTER_BOTH },
  scene: [phaserScene],
});

let hudRafId = 0;
let gameDestroyed = false;
let isExternallyPaused = false;

function hudRaf(): void {
  if (voxaPlay.disposed) return;
  if (!isExternallyPaused && sim.state.phase === "playing") syncUI();
  if (!isExternallyPaused) {
    hudRafId = window.requestAnimationFrame(hudRaf);
  }
}

const doRestart = () => {
  (document.activeElement as HTMLElement | null)?.blur?.();
  if (!voxaPlay.audio.muted) void audio.unlock();
  clearInputs();
  const evs = sim.restart(sim.state.seed, true);
  phaserScene.handleJuiceEvents(evs);
  handleEvents(evs);
};

function pausePlay(): void {
  isExternallyPaused = true;
  window.cancelAnimationFrame(hudRafId);
  hudRafId = 0;
  toastTimer.pause();
  touchHintTimer.pause();
  phaserScene.setExternalPaused(true);
}

function resumePlay(): void {
  if (!isExternallyPaused || voxaPlay.disposed) return;
  isExternallyPaused = false;
  toastTimer.resume();
  touchHintTimer.resume();
  phaserScene.setExternalPaused(false);
  hudRafId = window.requestAnimationFrame(hudRaf);
}

function startRun(): void {
  const events = sim.start();
  phaserScene.handleJuiceEvents(events);
  handleEvents(events);
}

const voxaPlay = createVoxaPlayRuntime({
  declarations: VOXA_PLAY_DECLARATIONS,
  canvas: () => game.canvas,
  audio: {
    hasAudio: true,
    initialMuted: isEmbeddedPlay,
    getAudioContext: () => audio.getAudioContext(),
    onMuteChange: (muted) => {
      audio.setMuted(muted);
      syncMuteUI();
    },
    onUnlockInGesture: () => audio.unlock(),
    onSuspend: () => audio.suspendAll(),
    onClose: () => audio.close(),
  },
  hooks: {
    onStart: (mode) => {
      resumePlay();
      if (mode === "instant" && sim.state.phase === "menu") {
        startRun();
        return { started: true };
      }
    },
    onPause: pausePlay,
    onContextLost: pausePlay,
    onResume: resumePlay,
    onClearInputs: () => {
      clearInputs();
      if (voxaPlay.disposed) pausePlay();
    },
    onReplay: () => {
      resumePlay();
      doRestart();
    },
    onTeardown: () => {
      toastTimer.cancel();
      touchHintTimer.cancel();
      if (gameDestroyed) return;
      disposePhaserGame(game, { forceLoseContext: true, removeCanvas: true });
      // Phaser defers destroy to the start of its next step. A hidden mount
      // may never get another RAF, so drain that step before DISPOSED.
      if (game.isRunning && !gameDestroyed) game.step(performance.now(), 0);
    },
  },
});

const { resources } = voxaPlay;
resources.addCleanup(unsubscribeLocale);
game.events.once(Phaser.Core.Events.READY, () => {
  // Begin after core scene creation without waiting for a render or any optional image.
  phaserScene.events.once(Phaser.Scenes.Events.CREATE, () => phaserScene.loadEnhancements(resources));
});
game.events.once(Phaser.Core.Events.DESTROY, () => {
  gameDestroyed = true;
  voxaPlay.dispose();
});

game.events.on(Phaser.Core.Events.POST_RENDER, () => {
  if (voxaPlay.disposed) return;
  if (!phaserScene.isSceneReady()) return;
  const canvas = game.canvas;
  voxaPlay.afterRenderFrame(canvas);
  voxaPlay.notifyFirstFrame(canvas?.clientWidth || window.innerWidth, canvas?.clientHeight || window.innerHeight, canvas);
  voxaPlay.notifyInputReady();
});

hudRafId = window.requestAnimationFrame(hudRaf);

function bindInput<K extends keyof WindowEventMap>(
  target: EventTarget,
  type: K,
  listener: (event: WindowEventMap[K]) => void,
  options?: AddEventListenerOptions,
): void {
  resources.addListener(target, type, event => {
    if (!voxaPlay.paused && !voxaPlay.disposed) listener(event as WindowEventMap[K]);
  }, options);
}

bindInput(upgradeListEl, "click", e => {
  const id = e.target instanceof Element ? e.target.closest<HTMLElement>(".upgrade-btn")?.dataset.upgradeId : null;
  const upgrade = DASH_UPGRADES.find(up => up.id === id);
  if (!upgrade || sim.state.phase !== "upgrade") return;
  void voxaPlay.notifyUserGesture(e);
  if (!voxaPlay.audio.muted) void audio.unlock();
  handleEvents(sim.selectUpgrade(upgrade.id));
});

bindInput(document.getElementById("btn-start")!, "click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  void voxaPlay.notifyUserGesture(e);
  if (!voxaPlay.audio.muted) void audio.unlock();
  startRun();
});

bindInput(document.getElementById("btn-restart")!, "click", doRestart);
bindInput(document.getElementById("btn-hud-restart")!, "click", doRestart);

const toggleMute = (ev?: Event) => {
  const nextMuted = !audio.isMuted();
  void voxaPlay.audio.setMuted(nextMuted, ev);
  syncMuteUI();
};
bindInput(muteBtnEl, "click", (e) => {
  (e.currentTarget as HTMLElement | null)?.blur();
  toggleMute(e);
});

bindInput(window, "keydown", (e) => {
  void voxaPlay.notifyUserGesture(e);
  if (!voxaPlay.audio.muted) void audio.unlock();
  if (e.code === "ArrowLeft" || e.code === "KeyA") { e.preventDefault(); keyState.left = true; }
  if (e.code === "ArrowRight" || e.code === "KeyD") { e.preventDefault(); keyState.right = true; }
  if (e.code === "ArrowDown" || e.code === "KeyS") { e.preventDefault(); keyState.down = true; }
  if (e.code === "ArrowUp" || e.code === "KeyW") {
    e.preventDefault();
    keyState.up = true;
    if (sim.state.phase === "menu") startRun();
  }
  if (e.code === "Space") {
    e.preventDefault();
    keyState.space = true;
    if (sim.state.phase === "menu") startRun();
  }
  if (e.code === "ShiftLeft" || e.code === "ShiftRight" || e.code === "KeyX" || e.code === "KeyK") {
    e.preventDefault();
    if (!e.repeat) queueDash();
  }
  if (e.code === "KeyM" && !e.repeat) {
    toggleMute();
  }
  if (e.code === "KeyR" && sim.state.phase !== "menu") doRestart();
  if (sim.state.phase === "upgrade") {
    const idx = Number(e.key) - 1;
    if (idx >= 0 && idx < DASH_UPGRADES.length) handleEvents(sim.selectUpgrade(DASH_UPGRADES[idx]!.id));
  }
});

bindInput(window, "keyup", (e) => {
  if (e.code === "ArrowLeft" || e.code === "KeyA") keyState.left = false;
  if (e.code === "ArrowRight" || e.code === "KeyD") keyState.right = false;
  if (e.code === "ArrowDown" || e.code === "KeyS") keyState.down = false;
  if (e.code === "ArrowUp" || e.code === "KeyW") keyState.up = false;
  if (e.code === "Space") keyState.space = false;
});

function bindTouch(id: string, key: "touchLeft" | "touchRight" | "touchJump"): void {
  const el = document.getElementById(id)!;
  const on = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    void voxaPlay.notifyUserGesture(e);
    if (!voxaPlay.audio.muted) void audio.unlock();
    dismissTouchHint();
    keyState[key] = true;
  };
  const off = (e: Event) => {
    if (e.cancelable) e.preventDefault();
    keyState[key] = false;
  };
  bindInput(el, "pointerdown", on);
  bindInput(el, "pointerup", off);
  bindInput(el, "pointercancel", off);
  bindInput(el, "pointerleave", off);
  bindInput(el, "touchstart", on, { passive: false });
  bindInput(el, "touchend", off, { passive: false });
  bindInput(el, "touchcancel", off, { passive: false });
}
bindTouch("touch-left", "touchLeft");
bindTouch("touch-right", "touchRight");
bindTouch("touch-boost", "touchJump");

bindInput(document.getElementById("touch-dash")!, "pointerdown", (e) => {
  if (e.cancelable) e.preventDefault();
  void voxaPlay.notifyUserGesture(e);
  if (!voxaPlay.audio.muted) void audio.unlock();
  dismissTouchHint();
  queueDash();
});

// Clean-cover hook for Studio cover captures
resources.addListener(window, "pressmake:capture-clean-cover", (ev: Event) => {
  const detail = (ev as CustomEvent<{ active?: boolean }>).detail;
  const active = Boolean(detail?.active);
  if (active) {
    shellEl.dataset.cleanCover = "true";
  } else {
    delete shellEl.dataset.cleanCover;
  }
});

resources.addListener(window, "resize", syncUI);
syncMuteUI();
syncUI();

resources.addListener(window, "pagehide", (event) => {
  if ((event as PageTransitionEvent).persisted) return;
  voxaPlay.dispose();
});

resources.addCleanup(initDormantPreviewBridge({
  sim,
  recent,
  specs: configFile.specs as readonly TuningSpecLike[],
  isReady: () => phaserScene.isSceneReady(),
  projectObjects: () => phaserScene.projectObjects(),
  setSelectedObjectId: (objectId) => phaserScene.setSelectedObjectId(objectId),
  onObjectPropPatch: (objectId, patch) => phaserScene.applyObjectPropOverride(objectId, patch),
  clearInputs,
  suspendAudio: () => audio.suspendAll(),
  recordingAudio: audio,
  restartRun: (seed, autoPlay = true) => {
    const evs = sim.restart(seed ?? sim.state.seed, autoPlay);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
}));

declare global {
  interface Window {
    __PRESSMAKE__?: {
      schemaVersion: 1;
      getSnapshot(): unknown;
      reset(seed?: number): void;
      step(ticks: number, simInput?: Partial<SimInput>): void;
      applyConfigPatch(patch: Partial<DashTuningValues>): void;
    };
  }
}

const hook: NonNullable<Window["__PRESSMAKE__"]> = {
  schemaVersion: 1,
  getSnapshot() {
    const s = sim.state;
    const heroAnim = phaserScene.getHeroAnimResolution();
    const activePad = s.jumpPads.find((pad) => pad.compressTicks > 0);
    return {
      schemaVersion: 1,
      phase: s.phase,
      sceneId: s.sceneId,
      tick: s.tick,
      seed: s.seed,
      metrics: {
        score: s.score,
        dtMs: phaserScene.frameDeltaMs,
        ringsPassed: s.lanternsCollected,
        lanternsCollected: s.lanternsCollected,
        totalLanterns: s.totalLanterns,
        hull: s.hull,
        maxHull: s.maxHull,
        playerX: Math.round(s.player.x * 10) / 10,
        playerY: Math.round(s.player.y * 10) / 10,
        playerVy: Math.round(s.player.vy * 10) / 10,
        upgradeCount: s.activeUpgradeIds.length,
        boostCharge: sim.boostCharge,
        speedrunMs: s.speedrunMs,
        deaths: s.deaths,
        wallSliding: s.player.wallSlideDir !== 0,
        heroTextureLoaded: phaserScene.isHeroTextureLoaded(),
        skylineLoaded: phaserScene.isSkylineLoaded(),
        heroAnimState: heroAnim.state,
        heroTextureKey: heroAnim.textureKey,
        heroRotationRad: Math.round(heroAnim.rotationRad * 1000) / 1000,
        activeSpringState: activePad ? getJumpPadVisualState(activePad) : "idle",
        backdropAssetHash: backdropSlot?.adoptedHash ?? "",
        rendererType: game.renderer?.type === Phaser.WEBGL ? "webgl" : "canvas",
      },
      recentEvents: s.recentEvents.map((e) => e.event),
      objects: phaserScene.projectObjects()
        .filter((object) => object.kind === "player" || object.screenBounds)
        .map(({ sceneId, objectId, label, kind, screenBounds }) => ({
          sceneId, objectId, label, kind, ...(screenBounds ? { screenBounds } : {}),
        })),
    };
  },
  reset(seed?: number) {
    if (voxaPlay.paused || voxaPlay.disposed) return;
    clearInputs();
    const evs = sim.restart(seed ?? initialSeed, false);
    phaserScene.handleJuiceEvents(evs);
    handleEvents(evs);
  },
  step(ticks: number, simInput?: Partial<SimInput>) {
    if (voxaPlay.paused || voxaPlay.disposed) return;
    const held = readInputs();
    const merged: SimInput = {
      left: simInput?.left ?? held.left,
      right: simInput?.right ?? held.right,
      jump: simInput?.jump ?? held.jump,
      dash: simInput?.dash ?? held.dash,
      up: simInput?.up ?? held.up,
      down: simInput?.down ?? held.down,
    };
    const count = Math.max(0, Math.min(600, Math.floor(ticks)));
    for (let i = 0; i < count; i++) {
      const evs = sim.step(merged);
      phaserScene.syncAfterExternalStep();
      if (evs.length) {
        phaserScene.handleJuiceEvents(evs);
        handleEvents(evs);
      }
    }
    syncUI();
  },
  applyConfigPatch(patch: Partial<DashTuningValues>) {
    if (voxaPlay.paused || voxaPlay.disposed) return;
    sim.applyTuningPatch(patch);
  },
};

window.__PRESSMAKE__ = hook;
resources.addCleanup(() => {
  if (window.__PRESSMAKE__ === hook) delete window.__PRESSMAKE__;
});
