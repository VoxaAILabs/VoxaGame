/**
 * Runespire Vale (圣符峡谷) — Main Entry Point & Fixed-Step Runtime Orchestrator
 *
 * Connects:
 *  - Deterministic 30Hz Simulation Engine (`src/sim/index.ts`)
 *  - Dark-Epic Chiaroscuro 3D Renderer + World Overlay (`src/render/renderer-host.ts`)
 *  - WebAudio mixer, bilingual announcer and procedural fallback (`src/audio/sound-director.ts`)
 *  - Dual-Thumb Touch Joystick / Skill Wheel + Desktop KB+M (`src/input/controller.ts`)
 *  - Dark-Eclipse Lobby + Forged-Bronze Diegetic HUD + 50-Item Armory / Talents / Scoreboard (`src/ui/*`)
 *  - PressMake Bilingual, Dormant Preview, Clean-Cover & Capture Bridge (`src/bridge/pressmake.ts`)
 */

import { samplePlaytestSimulationTick } from "@pressmake/game-sdk";
import {
  createVoxaPlayRuntime,
  loseCanvasWebGLContext,
  type PlayDeclarations,
  type VoxaPlayClientRuntime,
} from "@pressmake/game-sdk/voxa-play";
import configJson from "./config.json";
import playDeclarations from "./voxa-play.json";
import { createRunespireSoundDirector } from "./audio/sound-director.ts";
import {
  mountPressMakeBridge,
  parseUrlOptions,
  type GameMode,
  type RunespireTuningValues,
  type TuningSpecLike,
} from "./bridge/pressmake.ts";
import { HEROES, HEROES_BY_ID } from "./data/heroes.ts";
import { AI_DIFFICULTIES, MAP_TOPOLOGY, PACE_PRESETS } from "./data/map-topology.ts";
import { getUiStrings } from "./i18n.ts";
import { RunespireInputController } from "./input/controller.ts";
import { buildAimPreview, type AimSpec } from "./input/skill-wheel.ts";
import { createRunespireRenderer } from "./render/renderer-host.ts";
import { createRunespireSim, FIXED_DT } from "./sim/index.ts";
import { buildThemeCssVariables, RUNESPIRE_THEME } from "./theme/runespire-theme.ts";
import type {
  ActiveAimPreview,
  AudioEvent,
  DamagePopupEvent,
  HeroDef,
  Locale,
  MatchInitOptions,
  RenderSnapshot,
  SimActionResult,
  SimCommand,
  SkillSlotIndex,
  TargetPriorityStrategy,
  VfxEvent,
} from "./types.ts";
import { awaitPreloadedUiAtlases, preloadAllUiAtlases } from "./ui/atlas-style.ts";
import { createRunespireHudView } from "./ui/hud-view.ts";
import { createLobbyView } from "./ui/lobby-view.ts";

const PRIORITY_ORDER: readonly TargetPriorityStrategy[] = ["nearest", "lowest_hp", "lowest_pct"];

function findRequiredElement<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing required DOM container #${id}`);
  return el as T;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function lerpNumber(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngle(a: number, b: number, t: number): number {
  let diff = ((b - a + Math.PI) % (Math.PI * 2)) - Math.PI;
  if (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

/**
 * Interpolates prevSnapshot -> currSnapshot using fixed-step remainder alpha in [0, 1]
 * while attaching drained per-frame VFX/Popup/Audio events once.
 */
function buildInterpolatedRenderSnapshot(
  prev: RenderSnapshot,
  curr: RenderSnapshot,
  alpha: number,
  vfxEvents: readonly VfxEvent[],
  damagePopups: readonly DamagePopupEvent[],
  audioEvents: readonly AudioEvent[],
): RenderSnapshot {
  const t = clamp(alpha, 0, 1);
  if (t >= 0.999 || prev === curr) {
    return {
      ...curr,
      vfxEvents,
      damagePopups,
      audioEvents,
    };
  }

  const prevHeroById = new Map(prev.heroes.map((h) => [h.id, h] as const));
  const heroes = curr.heroes.map((h) => {
    const p = prevHeroById.get(h.id);
    if (!p || Math.hypot(h.x - p.x, h.z - p.z) > 4.5) return h;
    return {
      ...h,
      x: lerpNumber(p.x, h.x, t),
      y: lerpNumber(p.y, h.y, t),
      z: lerpNumber(p.z, h.z, t),
      yaw: lerpAngle(p.yaw, h.yaw, t),
    };
  });

  const prevMinionById = new Map(prev.minions.map((m) => [m.id, m] as const));
  const minions = curr.minions.map((m) => {
    const p = prevMinionById.get(m.id);
    if (!p || Math.hypot(m.x - p.x, m.z - p.z) > 3.5) return m;
    return {
      ...m,
      x: lerpNumber(p.x, m.x, t),
      y: lerpNumber(p.y, m.y, t),
      z: lerpNumber(p.z, m.z, t),
      yaw: lerpAngle(p.yaw, m.yaw, t),
    };
  });

  return {
    ...curr,
    heroes,
    minions,
    vfxEvents,
    damagePopups,
    audioEvents,
  };
}

async function bootstrap(): Promise<void> {
  preloadAllUiAtlases();
  const atlasesDecodedPromise = awaitPreloadedUiAtlases();
  const urlOpts = parseUrlOptions();
  const shellEl = findRequiredElement<HTMLElement>("game-shell");
  const stageRootEl = findRequiredElement<HTMLElement>("stage-root");
  const uiRootEl = findRequiredElement<HTMLElement>("ui-root");

  // Apply Runespire theme CSS variables to root
  const themeVars = buildThemeCssVariables(RUNESPIRE_THEME);
  for (const [k, v] of Object.entries(themeVars)) {
    document.documentElement.style.setProperty(k, v);
  }

  // Dedicated HUD host inside #ui-root so Lobby and HUD visibility toggle cleanly
  const hudRootEl = document.createElement("div");
  hudRootEl.id = "hud-root";
  hudRootEl.className = "is-hidden";
  uiRootEl.appendChild(hudRootEl);

  // Runtime tuning state backed by src/config.json
  const tuning: RunespireTuningValues = {
    cameraPitchDeg: configJson.values.cameraPitchDeg,
    cameraDistance: configJson.values.cameraDistance,
    paceIndex: configJson.values.paceIndex,
    difficultyIndex: configJson.values.difficultyIndex,
    floatingJoystick: configJson.values.floatingJoystick,
    targetPriorityIndex: configJson.values.targetPriorityIndex,
    highShadows: configJson.values.highShadows,
    smartCast: configJson.values.smartCast,
  };

  const launchParams =
    typeof window !== "undefined"
      ? new URLSearchParams(window.location.search)
      : new URLSearchParams();
  const hasVoxaPlayBootstrap =
    typeof window !== "undefined" &&
    (window.location.hash.startsWith("#voxaPlay=") ||
      launchParams.has("voxa_mount_id") ||
      launchParams.has("voxa_challenge") ||
      launchParams.has("voxa_release_id") ||
      launchParams.has("voxa_build_id"));

  let locale: Locale = urlOpts.locale;
  let mode: GameMode = "lobby";
  let seed = urlOpts.seed;
  let tick = 0;
  let ready = false;
  let automaticStep = !urlOpts.captureMode;
  let frozen = false;
  let externalPaused = false;
  let disposed = false;
  let accumulator = 0;
  let lastFrameNow = 0;
  let rafId = 0;
  let voxaPlay: VoxaPlayClientRuntime | null = null;

  let overrideAimPreview: ActiveAimPreview | null = null;
  let lastAimPreview: ActiveAimPreview | null = null;
  let cleanCoverActive = false;
  let cleanCoverSavedMode: GameMode | null = null;
  let cleanCoverSavedFrozen = false;
  let cleanCoverSavedMatchOpts: MatchInitOptions | null = null;

  let pendingVfx: VfxEvent[] = [];
  let pendingPopups: DamagePopupEvent[] = [];
  let pendingAudio: AudioEvent[] = [];

  let activeMatchOptions: MatchInitOptions = {
    playerHeroId: urlOpts.heroId && HEROES_BY_ID.has(urlOpts.heroId) ? urlOpts.heroId : HEROES[0]!.id,
    playerLane: 1,
    playerBuildIndex: 0,
    paceId: PACE_PRESETS[clamp(Math.round(tuning.paceIndex), 0, PACE_PRESETS.length - 1)]!.id,
    difficultyId:
      AI_DIFFICULTIES[clamp(Math.round(tuning.difficultyIndex), 0, AI_DIFFICULTIES.length - 1)]!.id,
    seed,
    autoPlay: false,
    autoLearn: false,
    mirrorMatch: false,
    locale,
  };

  // Instantiate core subsystems
  const audioSynth = createRunespireSoundDirector({
    locale,
    ...(hasVoxaPlayBootstrap
      ? { initialMuted: true, storage: null, autoAttachUnlock: false }
      : {}),
  });
  if (typeof window !== "undefined") {
    (window as unknown as Record<string, unknown>).__RUNESPIRE_AUDIO__ = audioSynth;
  }
  const unlockAudioIfAllowed = () => {
    if (voxaPlay ? voxaPlay.audio.muted : hasVoxaPlayBootstrap) return;
    audioSynth.unlock();
  };
  const sim = createRunespireSim(activeMatchOptions, MAP_TOPOLOGY);
  let prevSnapshot: RenderSnapshot = sim.getRenderSnapshot();
  let currSnapshot: RenderSnapshot = prevSnapshot;

  const renderer = createRunespireRenderer({
    audioSynth,
    cameraDistance: tuning.cameraDistance,
    cameraPitchDeg: tuning.cameraPitchDeg,
    locale,
  });

  const input = new RunespireInputController({
    smartCast: tuning.smartCast,
  });

  const drainSimEvents = () => {
    const drained = sim.consumeEvents();
    if (drained.vfx.length > 0) pendingVfx.push(...drained.vfx);
    if (drained.popups.length > 0) pendingPopups.push(...drained.popups);
    if (drained.audio.length > 0) pendingAudio.push(...drained.audio);
  };

  const flushPendingEvents = () => {
    const vfx = pendingVfx;
    const popups = pendingPopups;
    const audio = pendingAudio;
    pendingVfx = [];
    pendingPopups = [];
    pendingAudio = [];
    return { vfx, popups, audio };
  };

  const clearPendingEvents = () => {
    pendingVfx = [];
    pendingPopups = [];
    pendingAudio = [];
    sim.consumeEvents();
  };

  const updateShellMode = (nextMode: GameMode) => {
    mode = nextMode;
    shellEl.dataset.mode = nextMode;
    if (nextMode === "lobby") {
      lobby.show();
      hudRootEl.classList.add("is-hidden");
    } else {
      lobby.hide();
      hudRootEl.classList.remove("is-hidden");
    }
  };

  const showResultFeedback = (res: SimActionResult) => {
    if (res.ok) return;
    const msg = locale === "zh-CN" ? res.reasonZh : (res.reasonEn ?? res.reasonZh);
    if (msg) {
      hud.showToast(msg, "warn");
    }
  };

  const dispatchCommand = (cmd: SimCommand) => {
    if (disposed || externalPaused) return;
    unlockAudioIfAllowed();
    if (mode !== "playing") return;
    if (hud.getActivePanel() === "pause") return;

    const res = sim.dispatchCommand(cmd);
    if (
      cmd.type === "cast_skill" ||
      cmd.type === "buy_item" ||
      cmd.type === "sell_item" ||
      cmd.type === "undo_purchase" ||
      cmd.type === "buy_ward" ||
      cmd.type === "buyback" ||
      cmd.type === "use_active_item" ||
      cmd.type === "cast_utility"
    ) {
      showResultFeedback(res);
    }

    if (cmd.type === "buy_item" && res.ok) {
      const ui = getUiStrings(locale);
      const hudSnap = sim.getHudSnapshot();
      const boughtId = cmd.itemId;
      const boughtName = boughtId;
      const latestItem = hudSnap.player.itemIds.find((id) => id === boughtId);
      if (latestItem) {
        // Toast handled subtly; avoid spamming if shop already shows owned state
        void ui;
        void boughtName;
      }
    } else if (cmd.type === "undo_purchase" && res.ok) {
      hud.showToast(getUiStrings(locale).shop.undoneToast, "info");
    } else if (cmd.type === "move_to" && res.ok) {
      renderer.spawnClickRipple(cmd.x, cmd.z, cmd.attackMove ? "#E85C50" : "#5AB8FF");
    }

    drainSimEvents();
    currSnapshot = sim.getRenderSnapshot();
    hud.update(sim.getHudSnapshot(), getEffectiveAimPreview());
  };

  const getEffectiveAimPreview = (): ActiveAimPreview | null => {
    if (overrideAimPreview) return overrideAimPreview;
    if (lastAimPreview?.active) return lastAimPreview;
    return input.getActiveAimPreview();
  };

  const startMatchFromOptions = (
    opts: MatchInitOptions,
    learnInitialSkill = true,
    notifyVoxaStart = false,
  ) => {
    overrideAimPreview = null;
    lastAimPreview = null;
    input.clearInputs();
    hud.openPanel(null);
    hud.clearToasts();

    const resolvedHeroId = HEROES_BY_ID.has(opts.playerHeroId) ? opts.playerHeroId : HEROES[0]!.id;
    seed = Number.isSafeInteger(opts.seed) && opts.seed > 0 ? opts.seed : seed;
    activeMatchOptions = {
      ...opts,
      playerHeroId: resolvedHeroId,
      seed,
      locale,
    };

    sim.reset(activeMatchOptions);
    sim.setTargetPriority(PRIORITY_ORDER[clamp(Math.round(tuning.targetPriorityIndex), 0, 2)]!);
    if (learnInitialSkill) {
      // Unlock Q rank 1 immediately so the player can drag-aim and cast from frame 1
      sim.levelUpSkill(0);
    }
    clearPendingEvents();

    tick = 0;
    accumulator = 0;
    lastFrameNow = 0;
    prevSnapshot = sim.getRenderSnapshot();
    currSnapshot = prevSnapshot;

    const player = sim.getHudSnapshot().player;
    renderer.setCameraFollow(true);
    renderer.snapCameraTo(player.x, player.z);
    renderer.resetInterpolation();
    hud.resetMatchState();

    hud.update(sim.getHudSnapshot(), null);
    updateShellMode("playing");
    audioSynth.onMatchStart();
    renderer.renderWithInterpolation(currSnapshot, 0, null, 1);
    if (notifyVoxaStart) {
      voxaPlay?.notifyStarted();
    }
  };

  const startMatchWithHero = (heroId?: string, notifyVoxaStart = false) => {
    const baseOpts = lobby.getMatchOptions();
    const chosenHeroId = heroId && HEROES_BY_ID.has(heroId) ? heroId : baseOpts.playerHeroId;
    startMatchFromOptions(
      {
        ...baseOpts,
        playerHeroId: chosenHeroId,
        seed,
        locale,
      },
      true,
      notifyVoxaStart,
    );
  };

  const returnToLobby = () => {
    overrideAimPreview = null;
    lastAimPreview = null;
    input.cancelAiming();
    hud.openPanel(null);
    hud.clearToasts();
    accumulator = 0;
    audioSynth.onReturnToLobby();
    updateShellMode("lobby");
  };

  // Mount Lobby View
  const lobby = createLobbyView({
    onStartMatch: (opts) => {
      if (disposed || externalPaused) return;
      unlockAudioIfAllowed();
      startMatchFromOptions({ ...opts, seed, locale }, true, true);
    },
    onSelectionChange: (opts) => {
      activeMatchOptions = { ...opts, seed, locale };
    },
    onUiClick: () => {
      if (disposed || externalPaused) return;
      unlockAudioIfAllowed();
      audioSynth.playKind("ui_click", 0.55, 0);
    },
  });
  lobby.mount(uiRootEl, RUNESPIRE_THEME, locale);

  // Mount Battle HUD View inside #hud-root
  const hud = createRunespireHudView({
    onPause: () => audioSynth.mixer.invalidateRecordingTap(),
    onCommand: dispatchCommand,
    onAimPreviewChange: (preview) => {
      if (disposed || externalPaused) return;
      lastAimPreview = preview;
      if (mode === "playing") {
        hud.update(sim.getHudSnapshot(), getEffectiveAimPreview());
      }
    },
    onPlayAgain: () => {
      if (disposed || externalPaused) return;
      unlockAudioIfAllowed();
      startMatchFromOptions({ ...activeMatchOptions, seed: seed + 1 }, true, false);
    },
    onRestartMatch: () => {
      if (disposed || externalPaused) return;
      unlockAudioIfAllowed();
      startMatchFromOptions({ ...activeMatchOptions, seed }, true, false);
    },
    onBackToLobby: () => {
      if (disposed || externalPaused) return;
      returnToLobby();
    },
    onToggleMute: (muted) => {
      if (voxaPlay && voxaPlay.connected) {
        void voxaPlay.audio.setMuted(muted).then(() => {
          hud.syncAudioSettings(audioSynth.getSettings());
        });
      } else {
        audioSynth.setMuted(muted);
        hud.syncAudioSettings(audioSynth.getSettings());
      }
    },
    getAudioSettings: () => audioSynth.getSettings(),
    onSetAudioBusEnabled: (bus, enabled) => {
      unlockAudioIfAllowed();
      audioSynth.setBusEnabled(bus, enabled);
      hud.syncAudioSettings(audioSynth.getSettings());
    },
    onSetAudioBusVolume: (bus, volume) => {
      unlockAudioIfAllowed();
      audioSynth.setBusVolume(bus, volume);
      hud.syncAudioSettings(audioSynth.getSettings());
    },
    onUiClick: () => {
      if (disposed || externalPaused) return;
      if (voxaPlay ? voxaPlay.audio.muted : hasVoxaPlayBootstrap) return;
      audioSynth.playUiClick();
    },
    onToggleSmartCast: (enabled) => {
      tuning.smartCast = enabled;
      input.setSmartCast(enabled);
    },
    onRecenterCamera: () => {
      const p = sim.getHudSnapshot().player;
      renderer.setCameraFollow(true);
      renderer.setCameraFocus(p.x, p.z);
      renderer.setCameraFollow(true);
    },
    getGroundBasis: () => input.getGroundBasis(),
    getUnits: () => input.getAllUnits(),
    getFogOfWarGrid: () => currSnapshot.fogGrid ?? sim.getFogOfWarGrid(false),
    getExploredFogGrid: () => currSnapshot.exploredGrid ?? sim.getExploredFogGrid(),
    getMinimapRenderSnapshot: () => currSnapshot,
    getCameraWorldBounds: () => {
      const rect = stageRootEl.getBoundingClientRect();
      if (rect.width <= 16 || rect.height <= 16) return null;
      const tl = renderer.screenToWorld(rect.left, rect.top);
      const br = renderer.screenToWorld(rect.right, rect.bottom);
      if (!tl || !br) return null;
      return {
        minX: Math.min(tl.x, br.x),
        maxX: Math.max(tl.x, br.x),
        minZ: Math.min(tl.z, br.z),
        maxZ: Math.max(tl.z, br.z),
      };
    },
  });
  hud.mount(hudRootEl, RUNESPIRE_THEME, locale);

  // Mount 3D WebGL2 Renderer + World Overlay into #stage-root
  await renderer.mount(stageRootEl, RUNESPIRE_THEME, MAP_TOPOLOGY);
  renderer.setShadowsEnabled(tuning.highShadows);

  // Bind input controller to 3D viewport, virtual joystick, skill wheel, and minimap
  input.attach(stageRootEl, renderer, sim, {
    onCommand: dispatchCommand,
    onAimPreviewChange: (preview) => {
      if (disposed || externalPaused) return;
      lastAimPreview = preview;
      if (mode === "playing") {
        hud.update(sim.getHudSnapshot(), getEffectiveAimPreview());
      }
    },
    onInspectUnit: (unitId) => {
      sim.setInspectedUnit(unitId);
    },
    onTogglePanel: (panel) => {
      if (mode !== "playing") return;
      hud.openPanel(panel);
    },
    onCameraRecenter: () => {
      const p = sim.getHudSnapshot().player;
      renderer.setCameraFollow(true);
      renderer.snapCameraTo(p.x, p.z);
    },
    onCameraPan: (dx, dz) => {
      renderer.panCamera(dx, dz);
    },
    onCameraZoom: (delta) => {
      renderer.adjustCameraZoom(delta);
    },
  });
  input.bindJoystick(hud.getVirtualJoystick());
  input.bindSkillWheel(hud.getSkillWheel());
  input.bindMinimap(hud.getMinimapCanvas());
  input.setPanelStateGetter(() => hud.getActivePanel());

  // Apply live locale changes cleanly across all layers
  const applyLocale = (nextLocale: Locale) => {
    locale = nextLocale;
    const ui = getUiStrings(locale);
    document.documentElement.lang = locale;
    document.title = ui.meta.docTitle;
    stageRootEl.setAttribute("aria-label", ui.meta.stageAria);
    const canvas = renderer.getCanvas();
    if (canvas) canvas.setAttribute("aria-label", ui.meta.canvasAria);
    lobby.setLocale(locale);
    hud.setLocale(locale);
    renderer.setLocale(locale);
    sim.setLocale(locale);
    audioSynth.setLocale(locale);
  };
  applyLocale(locale);

  // Apply live tuning patch (from config.json / Workbench direct-edit bridge)
  const applyTuningPatch = (patch: Record<string, unknown>): RunespireTuningValues => {
    for (const spec of configJson.specs) {
      const val = patch[spec.key];
      if (val === undefined) continue;
      if (spec.type === "number" && typeof val === "number" && Number.isFinite(val)) {
        const min = spec.min ?? val;
        const max = spec.max ?? val;
        const step = spec.step ?? 1;
        const snapped = Number(
          (min + Math.round((clamp(val, min, max) - min) / step) * step).toFixed(3),
        );
        (tuning as unknown as Record<string, number | boolean>)[spec.key] = snapped;
      } else if (spec.type === "boolean" && typeof val === "boolean") {
        (tuning as unknown as Record<string, number | boolean>)[spec.key] = val;
      }
    }

    renderer.setCameraPitchDeg(tuning.cameraPitchDeg);
    renderer.setCameraDistance(tuning.cameraDistance);
    renderer.setShadowsEnabled(tuning.highShadows);
    input.setSmartCast(tuning.smartCast);
    sim.setTargetPriority(PRIORITY_ORDER[clamp(Math.round(tuning.targetPriorityIndex), 0, 2)]!);
    if (patch.difficultyIndex !== undefined) {
      const nextDiff =
        AI_DIFFICULTIES[clamp(Math.round(tuning.difficultyIndex), 0, AI_DIFFICULTIES.length - 1)]!;
      activeMatchOptions = {
        ...activeMatchOptions,
        difficultyId: nextDiff.id,
      };
      lobby.setDifficultyId(nextDiff.id);
    }
    return { ...tuning };
  };

  // Single deterministic sim step helper
  const stepOneTick = () => {
    prevSnapshot = currSnapshot;
    sim.step(FIXED_DT);
    tick += 1;
    drainSimEvents();
    currSnapshot = sim.getRenderSnapshot();
    samplePlaytestSimulationTick();
    if (currSnapshot.winner !== null && mode === "playing") {
      mode = "ended";
      shellEl.dataset.mode = "ended";
      audioSynth.onMatchEnd(currSnapshot.winner === "azure");
      voxaPlay?.notifyGameOver();
    }
  };

  // Deterministic seek for QA / teamfight showcase / clean cover
  const seekToTime = (targetSec: number, autoPlayForSeek = true) => {
    const clampedSec = clamp(Number.isFinite(targetSec) ? targetSec : 0, 0, 600);
    const targetTicks = Math.max(0, Math.round(clampedSec / FIXED_DT));

    overrideAimPreview = null;
    lastAimPreview = null;
    input.cancelAiming();
    hud.openPanel(null);
    hud.clearToasts();

    if (mode === "lobby") {
      updateShellMode("playing");
    }

    sim.reset({
      ...activeMatchOptions,
      seed,
      autoPlay: autoPlayForSeek,
      autoLearn: true,
      locale,
    });
    sim.setTargetPriority(PRIORITY_ORDER[clamp(Math.round(tuning.targetPriorityIndex), 0, 2)]!);
    clearPendingEvents();

    tick = 0;
    accumulator = 0;

    // Step quickly up to 1.2s before target without keeping stale VFX, then keep final 1.2s of VFX/popups!
    const vfxTailTicks = Math.min(targetTicks, 36);
    const fastTicks = Math.max(0, targetTicks - vfxTailTicks);

    for (let i = 0; i < fastTicks; i++) {
      sim.step(FIXED_DT);
      tick += 1;
      if (i % 30 === 29) {
        sim.consumeEvents();
      }
      if (sim.getHudSnapshot().winner !== null) break;
    }
    clearPendingEvents();

    for (let i = 0; i < vfxTailTicks; i++) {
      stepOneTick();
      if (currSnapshot.winner !== null) break;
    }

    // Return player control to user after deterministic seek
    sim.setAutoPlay(false);
    prevSnapshot = currSnapshot;

    const hudSnap = sim.getHudSnapshot();
    const player = hudSnap.player;
    // Focus camera on the hottest midlane engagement if player is dead, otherwise player
    let focusX = player.x;
    let focusZ = player.z;
    if (player.dead) {
      const aliveHero = hudSnap.heroes.find((h) => !h.dead && h.lane === 1) ?? hudSnap.heroes.find((h) => !h.dead);
      if (aliveHero) {
        focusX = aliveHero.x;
        focusZ = aliveHero.z;
      } else {
        focusX = 0;
        focusZ = 0;
      }
    }

    renderer.setCameraFollow(!player.dead);
    renderer.snapCameraTo(focusX, focusZ);
    renderer.resetInterpolation();
    hud.resetMatchState();

    const events = flushPendingEvents();
    const renderSnap = buildInterpolatedRenderSnapshot(
      prevSnapshot,
      currSnapshot,
      1,
      events.vfx,
      events.popups,
      [], // keep silent during programmatic seek
    );
    renderer.renderWithInterpolation(renderSnap, FIXED_DT, getEffectiveAimPreview(), 1);
    hud.update(hudSnap, getEffectiveAimPreview());
  };

  // Programmatic Aim Preview helper for `window.capture.setAimPreview`
  const setProgrammaticAimPreview = (
    slot: number,
    dirX: number,
    dirZ: number,
    canceling = false,
  ) => {
    if (slot < 0 || slot > 3) {
      overrideAimPreview = null;
      hud.update(sim.getHudSnapshot(), getEffectiveAimPreview());
      return;
    }
    const hudSnap = sim.getHudSnapshot();
    const player = hudSnap.player;
    const heroDef: HeroDef = HEROES[player.heroIndex] ?? HEROES[0]!;
    const skillDef = heroDef.skills[slot as SkillSlotIndex]!;
    const spec: AimSpec = {
      sourceKind: "skill",
      slotIndex: slot,
      castKind: skillDef.castKind,
      targetFilter: skillDef.targetFilter,
      range: Math.max(4.5, skillDef.range || 8.5),
      radius: Math.max(1.2, skillDef.radius || 2.2),
      width: skillDef.width ?? 1.4,
      coneAngleDeg: skillDef.coneAngleDeg ?? 60,
    };
    const len = Math.hypot(dirX, dirZ) || 1;
    const nx = dirX / len;
    const nz = dirZ / len;
    const preview = buildAimPreview(
      spec,
      player,
      input.getAllUnits(),
      hudSnap.targetPriority,
      {
        manualDir: { x: nx, z: nz },
        manualMag: 0.85,
        isCanceling: Boolean(canceling),
      },
    );
    overrideAimPreview = {
      ...preview,
      isCanceling: Boolean(canceling),
    };
    hud.update(hudSnap, overrideAimPreview);
    const renderSnap = buildInterpolatedRenderSnapshot(prevSnapshot, currSnapshot, 1, [], [], []);
    renderer.renderWithInterpolation(renderSnap, 0.016, overrideAimPreview, 1);
  };

  const focusMidlaneClash = () => {
    const renSnap = sim.getRenderSnapshot();
    const visibleHeroes = renSnap.heroes.filter((h) => !h.dead && h.visibleToPlayer);
    const visibleUnits = [
      ...visibleHeroes,
      ...renSnap.minions.filter((m) => !m.dead && m.visibleToPlayer),
    ];

    // Score each visible opposing hero pair (or visible combat cluster) by density of visible allies+enemies+towers
    let bestX = 0;
    let bestZ = 0;
    let bestScore = -Infinity;

    for (let i = 0; i < visibleHeroes.length; i++) {
      const a = visibleHeroes[i]!;
      for (let j = i + 1; j < visibleHeroes.length; j++) {
        const b = visibleHeroes[j]!;
        if (a.team === b.team) continue;
        const pairDist = Math.hypot(a.x - b.x, a.z - b.z);
        if (pairDist > 22) continue;
        const mx = (a.x + b.x) * 0.5;
        const mz = (a.z + b.z) * 0.5;
        let nearHeroes = 0;
        let nearMinions = 0;
        for (const u of visibleUnits) {
          if (Math.hypot(u.x - mx, u.z - mz) <= 14) {
            if (u.kind === "hero") nearHeroes += 1;
            else nearMinions += 1;
          }
        }
        const nearTower = renSnap.towers.some((t) => !t.dead && Math.hypot(t.x - mx, t.z - mz) <= 15) ? 1 : 0;
        const score = nearHeroes * 14 + nearMinions * 2.5 + nearTower * 6 - pairDist * 1.1 - Math.hypot(mx, mz) * 0.12;
        if (score > bestScore) {
          bestScore = score;
          bestX = mx;
          bestZ = mz;
        }
      }
    }

    if (bestScore === -Infinity) {
      // Fallback: pick densest visible unit cluster (preferring both factions or active hero+tower combat)
      for (const u of visibleUnits) {
        let allies = 0;
        let enemies = 0;
        let heroesNear = 0;
        for (const o of visibleUnits) {
          if (Math.hypot(o.x - u.x, o.z - u.z) <= 14) {
            if (o.team === "azure") allies += 1;
            else if (o.team === "vermilion") enemies += 1;
            if (o.kind === "hero") heroesNear += 1;
          }
        }
        const score =
          (allies > 0 && enemies > 0 ? 40 : 0) +
          heroesNear * 12 +
          (allies + enemies) * 3 -
          Math.hypot(u.x, u.z) * 0.1;
        if (score > bestScore) {
          bestScore = score;
          bestX = u.x;
          bestZ = u.z;
        }
      }
    }

    renderer.setCameraFollow(false);
    renderer.snapCameraTo(bestX, bestZ);
    const snap = buildInterpolatedRenderSnapshot(prevSnapshot, currSnapshot, 1, [], [], []);
    renderer.renderWithInterpolation(snap, 0.016, getEffectiveAimPreview(), 1);
  };

  // Clean-Cover Handshake (hides all HUD/Lobby/2D overlays & presents crisp 3D midlane combat)
  const enterCleanCover = () => {
    if (cleanCoverActive) return;
    cleanCoverActive = true;
    cleanCoverSavedMode = mode;
    cleanCoverSavedFrozen = frozen;
    cleanCoverSavedMatchOpts = { ...activeMatchOptions };

    frozen = true;
    overrideAimPreview = null;
    lastAimPreview = null;
    uiRootEl.style.visibility = "hidden";
    uiRootEl.style.opacity = "0";
    renderer.setWorldOverlayVisible(false);

    if (cleanCoverSavedMode === "lobby" || sim.getHudSnapshot().timeSec < 25) {
      seekToTime(92, true);
    }
    focusMidlaneClash();
  };

  const restoreCleanCover = () => {
    if (!cleanCoverActive) return;
    cleanCoverActive = false;
    uiRootEl.style.visibility = "";
    uiRootEl.style.opacity = "";
    renderer.setWorldOverlayVisible(true);
    frozen = cleanCoverSavedFrozen;

    if (cleanCoverSavedMode === "lobby") {
      if (cleanCoverSavedMatchOpts) {
        activeMatchOptions = cleanCoverSavedMatchOpts;
      }
      updateShellMode("lobby");
    } else {
      const p = sim.getHudSnapshot().player;
      renderer.setCameraFollow(true);
      renderer.snapCameraTo(p.x, p.z);
    }
    cleanCoverSavedMode = null;
    cleanCoverSavedMatchOpts = null;
  };

  // Mount PressMake / Capture Bridge
  const cleanupBridge = mountPressMakeBridge({
    getMode: () => mode,
    getSceneId: () => urlOpts.sceneId,
    getSeed: () => seed,
    getTick: () => tick,
    getLocale: () => locale,
    setLocale: applyLocale,
    isReady: () => ready,
    isPaused: () => hud.getActivePanel() === "pause",
    getHudSnapshot: () => sim.getHudSnapshot(),
    getRenderSnapshot: () => currSnapshot,
    getActiveAimPreview: () => getEffectiveAimPreview(),
    getActivePanel: () => hud.getActivePanel(),
    getAudioTelemetry: () => renderer.getAudioTelemetry(),
    worldToScreen: (x, y, z) => renderer.worldToScreen(x, y, z),
    getTuning: () => ({ ...tuning }),
    applyTuningPatch,
    tuningSpecs: configJson.specs as readonly TuningSpecLike[],
    restart: (opts) => {
      if (opts?.seed !== undefined && Number.isSafeInteger(opts.seed)) {
        seed = opts.seed;
      }
      if (opts?.toLobby) {
        returnToLobby();
        return;
      }
      startMatchFromOptions(
        {
          ...activeMatchOptions,
          ...(opts?.heroId && HEROES_BY_ID.has(opts.heroId) ? { playerHeroId: opts.heroId } : {}),
          ...(opts?.autoPlay !== undefined ? { autoPlay: opts.autoPlay } : {}),
          seed,
          locale,
        },
        true,
      );
    },
    startMatch: startMatchWithHero,
    setAutomaticStep: (enabled) => {
      automaticStep = Boolean(enabled);
      accumulator = 0;
    },
    stepTicks: (count) => {
      const n = clamp(Math.floor(Number.isFinite(count) ? count : 0), 0, 3600);
      for (let i = 0; i < n; i++) {
        stepOneTick();
      }
      const events = flushPendingEvents();
      const renderSnap = buildInterpolatedRenderSnapshot(
        prevSnapshot,
        currSnapshot,
        1,
        events.vfx,
        events.popups,
        events.audio,
      );
      renderer.renderWithInterpolation(renderSnap, FIXED_DT, getEffectiveAimPreview(), 1);
      hud.update(sim.getHudSnapshot(), getEffectiveAimPreview());
    },
    advanceSec: (sec) => {
      const steps = clamp(Math.round((Number.isFinite(sec) ? sec : 0) / FIXED_DT), 0, 3600);
      const tailTicks = Math.min(steps, 15);
      const fastTicks = Math.max(0, steps - tailTicks);
      for (let i = 0; i < fastTicks; i++) {
        sim.step(FIXED_DT);
        tick += 1;
        if (i % 30 === 29) {
          sim.consumeEvents();
        }
      }
      if (fastTicks > 0) {
        clearPendingEvents();
        currSnapshot = sim.getRenderSnapshot();
        prevSnapshot = currSnapshot;
      }
      for (let i = 0; i < tailTicks; i++) {
        stepOneTick();
      }
      const events = flushPendingEvents();
      const renderSnap = buildInterpolatedRenderSnapshot(
        prevSnapshot,
        currSnapshot,
        1,
        events.vfx,
        events.popups,
        fastTicks > 0 ? [] : events.audio,
      );
      renderer.renderWithInterpolation(renderSnap, FIXED_DT, getEffectiveAimPreview(), 1);
      hud.update(sim.getHudSnapshot(), getEffectiveAimPreview());
    },
    seekSec: (sec) => seekToTime(sec, true),
    freeze: () => {
      frozen = true;
      accumulator = 0;
    },
    unfreeze: () => {
      frozen = false;
      lastFrameNow = 0;
    },
    setAimPreview: setProgrammaticAimPreview,
    openShop: () => {
      if (mode === "playing") hud.openPanel("shop");
    },
    closeOverlays: () => {
      hud.openPanel(null);
    },
    openScoreboard: () => {
      if (mode === "playing") hud.openPanel("scoreboard");
    },
    focusMidlaneClash,
    focusCamera: (x, z, zoom) => {
      renderer.setCameraFollow(false);
      if (typeof zoom === "number" && Number.isFinite(zoom)) {
        renderer.setCameraDistance(24.5 * zoom);
      }
      renderer.snapCameraTo(x, z);
      const snap = buildInterpolatedRenderSnapshot(prevSnapshot, currSnapshot, 1, [], [], []);
      renderer.renderWithInterpolation(snap, 0.016, getEffectiveAimPreview(), 1);
    },
    enterCleanCover,
    restoreCleanCover,
    clearInputs: () => {
      overrideAimPreview = null;
      lastAimPreview = null;
      input.clearInputs();
    },
    recordingAudio: {
      isMuted: () => audioSynth.isMuted(),
      getRecordingTapNode: () => disposed || externalPaused || hud.getActivePanel() === "pause"
        ? null : audioSynth.mixer.getRecordingTapNode(),
      onRecordingTapInvalidated: listener => audioSynth.mixer.onRecordingTapInvalidated(listener),
    },
    suspendAudio: () => {
      audioSynth.setMuted(true);
      void audioSynth.suspend();
    },
    isCleanCoverActive: () => cleanCoverActive,
    getRenderedHeroModels: () => renderer.getRenderedHeroModels(),
    getRendererMemoryInfo: () => renderer.getRendererMemoryInfo(),
  });

  // Responsive viewport resize handling
  const handleResize = () => {
    if (disposed) return;
    const w = Math.max(1, stageRootEl.clientWidth || window.innerWidth || 1280);
    const h = Math.max(1, stageRootEl.clientHeight || window.innerHeight || 720);
    renderer.resize(w, h);
  };
  window.addEventListener("resize", handleResize);
  handleResize();

  const clearAllInputs = () => {
    overrideAimPreview = null;
    lastAimPreview = null;
    input.clearInputs();
  };

  const pauseRuntime = () => {
    externalPaused = true;
    frozen = true;
    accumulator = 0;
    lastFrameNow = 0;
    input.setInputDisabled(true);
    clearAllInputs();
    hud.setPaused(true);
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  const resumeRuntime = () => {
    if (disposed) return;
    externalPaused = false;
    frozen = cleanCoverActive;
    accumulator = 0;
    lastFrameNow = 0;
    input.setInputDisabled(false);
    hud.setPaused(false);
    if (!rafId) {
      rafId = requestAnimationFrame(frameLoop);
    }
  };

  const performTeardown = () => {
    if (disposed) return;
    disposed = true;
    externalPaused = true;
    frozen = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    window.removeEventListener("resize", handleResize);
    window.removeEventListener("pagehide", handlePageHide);
    voxaPlay?.attachCanvas(null);
    renderer.setAfterRenderCallback(null);
    clearAllInputs();
    cleanupBridge();
    input.detach();
    hud.dispose();
    lobby.dispose();
    const canvas = renderer.getCanvas();
    renderer.dispose();
    loseCanvasWebGLContext(canvas);
    audioSynth.dispose();
    if (typeof window !== "undefined") {
      delete (window as unknown as Record<string, unknown>).__RUNESPIRE_AUDIO__;
    }
  };

  const handlePageHide = (ev: PageTransitionEvent) => {
    if (ev.persisted) return;
    if (voxaPlay) {
      voxaPlay.dispose();
    } else {
      performTeardown();
    }
  };
  window.addEventListener("pagehide", handlePageHide, { once: true });

  await atlasesDecodedPromise;
  if (disposed) return;

  // Defer audio preloading until UI atlases finish decoding so HTTP/1.1 connections never starve sprites.
  void audioSynth.preloadCore();

  voxaPlay = createVoxaPlayRuntime({
    declarations: playDeclarations as PlayDeclarations,
    canvas: () => renderer.getCanvas(),
    audio: {
      hasAudio: true,
      initialMuted: hasVoxaPlayBootstrap,
      getAudioContexts: () => audioSynth.getAudioContexts(),
      onMuteChange(muted) {
        audioSynth.setMuted(muted);
        if (muted) {
          void audioSynth.suspend();
        }
        hud.syncAudioSettings(audioSynth.getSettings());
      },
      onUnlockInGesture() {
        audioSynth.unlock();
        return audioSynth.getAudioContexts().some((c) => c.state === "running");
      },
      onSuspend: () => audioSynth.suspend(),
      onClose: () => audioSynth.dispose(),
    },
    hooks: {
      onStart(startMode) {
        if (startMode === "instant" && mode === "lobby") {
          startMatchWithHero(undefined, true);
          return { started: true };
        }
      },
      onClearInputs: clearAllInputs,
      onPause: pauseRuntime,
      onResume: resumeRuntime,
      onContextLost: pauseRuntime,
      onReplay: () => {
        if (disposed) return;
        externalPaused = false;
        frozen = false;
        input.setInputDisabled(false);
        hud.setPaused(false);
        startMatchFromOptions({ ...activeMatchOptions, seed }, true, false);
        lastFrameNow = 0;
        if (!rafId) {
          rafId = requestAnimationFrame(frameLoop);
        }
      },
      onTeardown: performTeardown,
    },
  });

  voxaPlay.attachCanvas(renderer.getCanvas());
  renderer.setAfterRenderCallback((canvas) => {
    voxaPlay?.afterRenderFrame(canvas);
  });
  hud.syncAudioSettings(audioSynth.getSettings());

  // Render an initial warm canyon preview frame behind the lobby
  renderer.snapCameraTo(0, 0);
  renderer.renderWithInterpolation(currSnapshot, 0, null, 1);

  if (urlOpts.autoStart) {
    startMatchWithHero(urlOpts.heroId ?? undefined, false);
  }

  ready = true;
  voxaPlay.notifyFirstFrame(
    stageRootEl.clientWidth || window.innerWidth || 1280,
    stageRootEl.clientHeight || window.innerHeight || 720,
    renderer.getCanvas(),
  );
  voxaPlay.notifyInputReady();

  // Main Fixed-Step Accumulator + Render Interpolation Loop (60-120Hz smooth)
  const frameLoop = (now: number) => {
    if (disposed || externalPaused) {
      rafId = 0;
      return;
    }
    const rawDt = lastFrameNow > 0 ? (now - lastFrameNow) / 1000 : 1 / 60;
    lastFrameNow = now;
    const dt = clamp(rawDt, 0, 0.05);

    const isPaused = hud.getActivePanel() === "pause";
    if (mode === "playing" && !frozen && !isPaused) {
      input.update(dt);
      if (automaticStep) {
        accumulator += dt;
        let maxSubSteps = 4;
        while (accumulator >= FIXED_DT && maxSubSteps > 0 && mode === "playing") {
          stepOneTick();
          accumulator -= FIXED_DT;
          maxSubSteps -= 1;
        }
        if (accumulator > FIXED_DT) {
          accumulator = FIXED_DT;
        }
      }
    }

    const alpha =
      mode === "playing" && automaticStep && !frozen && !isPaused
        ? clamp(accumulator / FIXED_DT, 0, 1)
        : 1;

    const events = flushPendingEvents();
    const interpolatedSnapshot = buildInterpolatedRenderSnapshot(
      prevSnapshot,
      currSnapshot,
      alpha,
      events.vfx,
      events.popups,
      events.audio,
    );
    const activePreview = getEffectiveAimPreview();

    if (mode !== "lobby" || cleanCoverActive) {
      renderer.renderWithInterpolation(interpolatedSnapshot, dt, activePreview, alpha);
      if (!cleanCoverActive) {
        hud.update(sim.getHudSnapshot(), activePreview);
      }
    }

    rafId = requestAnimationFrame(frameLoop);
  };

  rafId = requestAnimationFrame(frameLoop);
}

void bootstrap();
