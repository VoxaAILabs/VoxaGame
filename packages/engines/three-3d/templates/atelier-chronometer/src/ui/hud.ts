import { getStrings, type Locale } from "../locale.ts";
import { CHAMBERS } from "../puzzles/chambers.ts";
import type { CameraPresetId, GearTeeth, SimulationState, Tuning } from "../types.ts";

export interface HudCallbacks {
  onStart(mode: "puzzle" | "zen"): void;
  onSelectGear(teeth: GearTeeth): void;
  onTogglePlay(): void;
  onCyclePace(): void;
  onToggleSound(): void;
  onToggleMood(): void;
  onSelectPreset(preset: CameraPresetId): void;
  onRestart(): void;
  onToggleMode(): void;
  onJumpChamber(index: number): void;
  onNextChamber(): void;
  onWindDragStart(): void;
  onWindDragDelta(deltaPhase: number, velocity: number): void;
  onWindDragEnd(releaseVelocity: number): void;
  onWindTapSurge(): void;
}

export interface HudController {
  setLocale(locale: Locale): void;
  sync(state: SimulationState, tuning: Tuning, soundOn: boolean): void;
  showToast(message: string): void;
  toggleHelp(force?: boolean): void;
  setCleanCover(hidden: boolean): void;
}

function getEl<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing HUD element #${id}`);
  return el as T;
}

export function createHudController(cb: HudCallbacks): HudController {
  const shell = getEl<HTMLElement>("game-shell");
  const canvas = getEl<HTMLCanvasElement>("stage-canvas");
  const welcomeOverlay = getEl<HTMLElement>("welcome-overlay");
  const titleHeading = getEl<HTMLElement>("title-heading");
  const titleSubtitle = getEl<HTMLElement>("title-subtitle");
  const welcomeNote = getEl<HTMLElement>("welcome-note");
  const btnStart = getEl<HTMLButtonElement>("btn-start");
  const btnStartLabel = getEl<HTMLElement>("btn-start-label");
  const btnStartZen = getEl<HTMLButtonElement>("btn-start-zen");
  const btnStartZenLabel = getEl<HTMLElement>("btn-start-zen-label");

  const hudLayer = getEl<HTMLElement>("hud-layer");
  const chamberRoman = getEl<HTMLElement>("chamber-roman");
  const chamberTitle = getEl<HTMLElement>("chamber-title");
  const chamberCount = getEl<HTMLElement>("chamber-count");
  const chamberHint = getEl<HTMLElement>("chamber-hint");
  const chamberPips = getEl<HTMLElement>("chamber-pips");
  const btnModeToggle = getEl<HTMLButtonElement>("btn-mode-toggle");

  const btnSound = getEl<HTMLButtonElement>("btn-sound");
  const btnMood = getEl<HTMLButtonElement>("btn-mood");
  const btnHome = getEl<HTMLButtonElement>("btn-home");
  const btnRestart = getEl<HTMLButtonElement>("btn-restart");
  const btnHelp = getEl<HTMLButtonElement>("btn-help");
  const helpPopover = getEl<HTMLElement>("help-popover");
  const helpTitle = getEl<HTMLElement>("help-title");
  const helpLine1 = getEl<HTMLElement>("help-line-1");
  const helpLine2 = getEl<HTMLElement>("help-line-2");
  const helpLine3 = getEl<HTMLElement>("help-line-3");
  const helpViewsLabel = getEl<HTMLElement>("help-views-label");

  const toastEl = getEl<HTMLElement>("hud-toast");
  const solvedBanner = getEl<HTMLElement>("solved-banner");
  const solvedTitle = getEl<HTMLElement>("solved-title");
  const solvedSub = getEl<HTMLElement>("solved-sub");
  const btnNextChamber = getEl<HTMLButtonElement>("btn-next-chamber");
  const btnEnterZen = getEl<HTMLButtonElement>("btn-enter-zen");
  const btnReplayAll = getEl<HTMLButtonElement>("btn-replay-all");

  const gearTray = getEl<HTMLElement>("gear-tray");
  const gearButtons = Array.from(gearTray.querySelectorAll<HTMLButtonElement>(".gear-token"));
  const btnPlay = getEl<HTMLButtonElement>("btn-play");
  const btnPace = getEl<HTMLButtonElement>("btn-pace");
  const btnWind = getEl<HTMLButtonElement>("btn-wind");
  const windLabel = getEl<HTMLElement>("wind-label");

  // Build 6 engraved diamond chamber selector pips
  const pipButtons: HTMLButtonElement[] = [];
  for (let i = 0; i < CHAMBERS.length; i++) {
    const pip = document.createElement("button");
    pip.type = "button";
    pip.className = "chamber-pip";
    pip.setAttribute("aria-label", `Chamber ${CHAMBERS[i]!.roman}`);
    pip.addEventListener("click", () => cb.onJumpChamber(i));
    chamberPips.appendChild(pip);
    pipButtons.push(pip);
  }

  let locale: Locale = "en";
  let toastTimer: number | null = null;
  let lastPhase = "";
  let lastChamberKey = "";

  // Wire buttons
  btnStart.addEventListener("click", () => cb.onStart("puzzle"));
  btnStartZen.addEventListener("click", () => cb.onStart("zen"));
  btnModeToggle.addEventListener("click", () => cb.onToggleMode());
  btnSound.addEventListener("click", () => cb.onToggleSound());
  btnMood.addEventListener("click", () => cb.onToggleMood());
  btnHome.addEventListener("click", () => {
    cb.onSelectPreset("home");
    toggleHelp(false);
  });
  btnRestart.addEventListener("click", () => cb.onRestart());
  btnHelp.addEventListener("click", () => toggleHelp());
  btnPlay.addEventListener("click", () => cb.onTogglePlay());
  btnPace.addEventListener("click", () => cb.onCyclePace());
  btnNextChamber.addEventListener("click", () => cb.onNextChamber());
  btnEnterZen.addEventListener("click", () => cb.onToggleMode());
  btnReplayAll.addEventListener("click", () => cb.onJumpChamber(0));

  for (const btn of gearButtons) {
    btn.addEventListener("click", () => {
      const teeth = Number(btn.dataset.teeth) as GearTeeth;
      cb.onSelectGear(teeth);
    });
  }

  for (const presetBtn of Array.from(helpPopover.querySelectorAll<HTMLButtonElement>("[data-preset]"))) {
    presetBtn.addEventListener("click", () => {
      const preset = presetBtn.dataset.preset as CameraPresetId;
      cb.onSelectPreset(preset);
      toggleHelp(false);
    });
  }

  // Tactile Knurled-Brass WIND Roller pointer drag + tap surge
  let windDrag: { id: number; lastX: number; lastT: number; rate: number; moved: number } | null = null;
  btnWind.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    btnWind.setPointerCapture(ev.pointerId);
    windDrag = { id: ev.pointerId, lastX: ev.clientX, lastT: ev.timeStamp, rate: 0, moved: 0 };
    toggleHelp(false);
    cb.onWindDragStart();
  });

  btnWind.addEventListener("pointermove", (ev) => {
    if (!windDrag || ev.pointerId !== windDrag.id) return;
    const dx = ev.clientX - windDrag.lastX;
    const dt = Math.max(0.008, Math.min(0.085, (ev.timeStamp - windDrag.lastT) * 0.001));
    const deltaPhase = Math.max(-0.55, Math.min(0.55, dx * 0.028));
    windDrag.rate = windDrag.rate * 0.45 + Math.max(-6, Math.min(6, deltaPhase / dt)) * 0.55;
    windDrag.moved += Math.abs(dx);
    windDrag.lastX = ev.clientX;
    windDrag.lastT = ev.timeStamp;
    cb.onWindDragDelta(deltaPhase, windDrag.rate);
  });

  const endWindDrag = (ev: PointerEvent) => {
    if (!windDrag || ev.pointerId !== windDrag.id) return;
    const moved = windDrag.moved;
    const decay = Math.exp(-(ev.timeStamp - windDrag.lastT) * 0.008);
    const releaseVel = windDrag.rate * decay;
    windDrag = null;
    if (moved < 5) {
      cb.onWindTapSurge();
    } else {
      cb.onWindDragEnd(releaseVel);
    }
  };
  btnWind.addEventListener("pointerup", endWindDrag);
  btnWind.addEventListener("pointercancel", endWindDrag);
  btnWind.addEventListener("click", (ev) => {
    // Support keyboard activation & programmatic playtest click on data-pm-action="move-forward"
    if (ev.detail === 0) cb.onWindTapSurge();
  });

  function toggleHelp(force?: boolean): void {
    const nextOpen = force !== undefined ? force : helpPopover.hidden;
    helpPopover.hidden = !nextOpen;
    btnHelp.setAttribute("aria-expanded", String(nextOpen));
  }

  function applyStaticStrings(): void {
    const s = getStrings(locale);
    document.documentElement.lang = locale;
    document.title = s.docTitle;
    shell.setAttribute("aria-label", s.stageAria);
    canvas.setAttribute("aria-label", s.canvasAria);

    titleHeading.textContent = s.title;
    titleSubtitle.textContent = s.subtitle;
    welcomeNote.textContent = s.welcomeNote;
    btnStartLabel.textContent = s.startBtn;
    btnStartZenLabel.textContent = s.zenModeBtn;

    btnHome.title = s.homeAria;
    btnHome.setAttribute("aria-label", s.homeAria);
    btnRestart.title = s.restartAria;
    btnRestart.setAttribute("aria-label", s.restartAria);
    btnHelp.title = s.helpAria;
    btnHelp.setAttribute("aria-label", s.helpAria);
    btnPace.title = s.paceAria;
    btnPace.setAttribute("aria-label", s.paceAria);
    btnWind.title = s.windAria;
    btnWind.setAttribute("aria-label", s.windAria);
    windLabel.textContent = s.windLabel;
    gearTray.setAttribute("aria-label", s.trayAria);

    helpTitle.textContent = s.helpTitle;
    helpLine1.textContent = s.helpLine1;
    helpLine2.textContent = s.helpLine2;
    helpLine3.textContent = s.helpLine3;
    helpViewsLabel.textContent = s.helpViewsLabel;

    getEl("preset-home").textContent = s.viewHome;
    getEl("preset-comb").textContent = s.viewComb;
    getEl("preset-escapement").textContent = s.viewEscapement;
    getEl("preset-vault").textContent = s.viewVault;
    getEl("preset-whole").textContent = s.viewWhole;

    btnNextChamber.textContent = s.nextChamberBtn;
    btnEnterZen.textContent = s.enterZenBtn;
    btnReplayAll.textContent = s.replayAllBtn;

    for (const teeth of [12, 18, 24] as const) {
      const span = gearTray.querySelector<HTMLElement>(`[data-gear-label="${teeth}"]`);
      if (span) span.textContent = s.gearLabel(teeth);
    }
    lastChamberKey = "";
  }

  return {
    setLocale(nextLocale: Locale) {
      locale = nextLocale;
      // Clear any lingering previous-language transient toast on hot locale switch
      if (toastTimer !== null) {
        window.clearTimeout(toastTimer);
        toastTimer = null;
      }
      toastEl.textContent = "";
      toastEl.classList.remove("is-visible");
      applyStaticStrings();
    },
    sync(state: SimulationState, tuning: Tuning, soundOn: boolean) {
      const s = getStrings(locale);
      const isNoir = tuning.studioBackdrop >= 0.5;
      document.body.dataset.mood = isNoir ? "noir" : "ivory";
      document.body.dataset.phase = state.phase;
      shell.dataset.phase = state.phase;

      if (lastPhase !== state.phase) {
        lastPhase = state.phase;
        welcomeOverlay.hidden = state.phase !== "menu";
        hudLayer.hidden = state.phase === "menu";
      }

      // Scroll tactile knurled-brass WIND roller texture with live mechanical phase!
      btnWind.style.setProperty("--w", `${((state.windPhase * 22) % 4).toFixed(2)}px`);

      // Sync Play/Pause, Pace, Sound, Mood buttons
      btnPlay.dataset.playing = String(state.driveRunning);
      btnPlay.setAttribute("aria-label", state.driveRunning ? s.pauseAria : s.playAria);
      btnPlay.title = state.driveRunning ? s.pauseAria : s.playAria;
      btnPace.textContent = `${state.paceMultiplier}×`;

      btnSound.setAttribute("aria-pressed", String(soundOn));
      btnSound.setAttribute("aria-label", soundOn ? s.soundOnAria : s.soundOffAria);
      btnSound.title = soundOn ? s.soundOnAria : s.soundOffAria;

      btnMood.setAttribute("aria-pressed", String(isNoir));
      btnMood.setAttribute("aria-label", isNoir ? s.moodIvoryAria : s.moodNoirAria);
      btnMood.title = isNoir ? s.moodIvoryAria : s.moodNoirAria;

      // Sync gear tray selection
      for (const btn of gearButtons) {
        btn.setAttribute("aria-pressed", String(Number(btn.dataset.teeth) === state.selectedTeeth));
      }

      // Update chamber plaque & diamond pips when state/mode/locale changes
      const key = `${locale}|${state.mode}|${state.chamberIndex}|${state.solvedChambers}|${state.chamberSolved}`;
      if (key !== lastChamberKey) {
        lastChamberKey = key;
        if (state.mode === "zen") {
          chamberRoman.textContent = "∞";
          chamberTitle.textContent = s.zenTitle;
          chamberCount.textContent = s.zenModeBtn;
          chamberHint.textContent = s.zenHint;
          btnModeToggle.textContent = s.puzzleModeBtn;
          chamberPips.hidden = true;
        } else {
          const def = CHAMBERS[state.chamberIndex]!;
          const copy = s.chambers[state.chamberIndex]!;
          chamberRoman.textContent = def.roman;
          chamberTitle.textContent = copy.title;
          chamberCount.textContent = s.chamberProgress(state.chamberIndex + 1, CHAMBERS.length);
          chamberHint.textContent = copy.hint;
          btnModeToggle.textContent = s.zenModeBtn;
          chamberPips.hidden = false;
          for (let i = 0; i < pipButtons.length; i++) {
            const pip = pipButtons[i]!;
            pip.classList.toggle("is-active", i === state.chamberIndex);
            pip.classList.toggle("is-solved", i < state.solvedChambers);
          }
        }

        // Solved Vault Bloom celebration banner replaces bottom dock in-place (zero double-stacking!)
        const showSolved = state.mode === "puzzle" && state.chamberSolved;
        hudLayer.classList.toggle("is-chamber-solved", showSolved);
        solvedBanner.hidden = !showSolved;
        if (showSolved) {
          const isFinal = state.chamberIndex >= CHAMBERS.length - 1;
          const def = CHAMBERS[state.chamberIndex]!;
          solvedTitle.textContent = isFinal ? s.grandClearedTitle : s.solvedBannerTitle(def.roman);
          solvedSub.textContent = isFinal ? s.grandClearedDesc(state.score) : s.solvedBannerSub;
          btnNextChamber.hidden = isFinal;
          btnEnterZen.hidden = !isFinal;
          btnReplayAll.hidden = !isFinal;
        }
      }
    },
    showToast(message: string) {
      toastEl.textContent = message;
      toastEl.classList.add("is-visible");
      if (toastTimer !== null) window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => {
        toastEl.classList.remove("is-visible");
        toastTimer = null;
      }, 2400);
    },
    toggleHelp,
    setCleanCover(hidden: boolean) {
      document.body.classList.toggle("clean-cover", hidden);
    },
  };
}
