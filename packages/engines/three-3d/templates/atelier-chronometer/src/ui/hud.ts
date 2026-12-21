import { createPausableTimer } from "@pressmake/game-sdk/voxa-play";
import { getStrings, type Locale } from "../locale.ts";
import {
  CALIBRATION_TRIALS,
  evaluateTrialConditions,
  getActiveTrial,
} from "../simulation/chronometerSim.ts";
import type {
  CameraPresetId,
  MelodyPresetId,
  PlayMode,
  SimulationState,
  Tuning,
} from "../types.ts";

export interface HudActions {
  onStart(mode: PlayMode): void;
  onModeChange(mode: PlayMode): void;
  onSelectMelody(preset: MelodyPresetId): void;
  onTogglePlay(): void;
  onCycleTempoClutch(): void;
  onToggleSound(): void;
  onToggleMood(): void;
  onToggleLocale(): void;
  onResetView(): void;
  onSelectPreset(preset: CameraPresetId): void;
  onNextTrial(): void;
  onWindStart(clientX: number, pointerId: number, timeStamp: number): void;
  onWindMove(clientX: number, pointerId: number, timeStamp: number): void;
  onWindEnd(pointerId: number, timeStamp: number): void;
  onWindClick(): void;
}

export interface HudController {
  applyLocale(locale: Locale): void;
  sync(state: SimulationState, tuning: Tuning, soundOn: boolean, activePreset: CameraPresetId): void;
  toastTimer: ReturnType<typeof createPausableTimer>;
  showToast(text: string): void;
  toggleHelp(force?: boolean): void;
  setCleanCover(hidden: boolean): void;
  setWindKnurlOffset(px: number): void;
  dispose(): void;
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing DOM element #${id}`);
  return el as T;
}

export function createHudController(actions: HudActions): HudController {
  const shell = byId<HTMLElement>("game-shell");
  const canvas = byId<HTMLCanvasElement>("stage-canvas");
  const welcomeOverlay = byId<HTMLElement>("welcome-overlay");
  const hudLayer = byId<HTMLElement>("hud-layer");
  const titleHeading = byId<HTMLElement>("title-heading");
  const titleSubtitle = byId<HTMLElement>("title-subtitle");
  const welcomeNote = byId<HTMLElement>("welcome-note");
  const btnStartPerform = byId<HTMLButtonElement>("btn-start-perform");
  const btnStartPerformLabel = byId<HTMLElement>("btn-start-perform-label");
  const btnStartCalibrate = byId<HTMLButtonElement>("btn-start-calibrate");
  const btnStartCalibrateLabel = byId<HTMLElement>("btn-start-calibrate-label");

  const btnModePerform = byId<HTMLButtonElement>("btn-mode-perform");
  const btnModeCalibrate = byId<HTMLButtonElement>("btn-mode-calibrate");
  const melodyBar = byId<HTMLElement>("melody-bar");
  const trialCard = byId<HTMLElement>("trial-card");
  const trialRoman = byId<HTMLElement>("trial-roman");
  const trialTitle = byId<HTMLElement>("trial-title");
  const trialCount = byId<HTMLElement>("trial-count");
  const trialGoal = byId<HTMLElement>("trial-goal");
  const trialBarFill = byId<HTMLElement>("trial-bar-fill");

  const btnLang = byId<HTMLButtonElement>("btn-lang");
  const btnSound = byId<HTMLButtonElement>("btn-sound");
  const btnMood = byId<HTMLButtonElement>("btn-mood");
  const btnHome = byId<HTMLButtonElement>("btn-home");
  const btnHelp = byId<HTMLButtonElement>("btn-help");

  const hudToast = byId<HTMLElement>("hud-toast");
  const climaxBanner = byId<HTMLElement>("climax-banner");
  const climaxTitle = byId<HTMLElement>("climax-title");
  const climaxSub = byId<HTMLElement>("climax-sub");
  const btnNextTrial = byId<HTMLButtonElement>("btn-next-trial");
  const btnReturnPerform = byId<HTMLButtonElement>("btn-return-perform");

  const helpPopover = byId<HTMLElement>("help-popover");
  const helpTitle = byId<HTMLElement>("help-title");
  const helpLine1 = byId<HTMLElement>("help-line-1");
  const helpLine2 = byId<HTMLElement>("help-line-2");
  const helpLine3 = byId<HTMLElement>("help-line-3");
  const helpViewsLabel = byId<HTMLElement>("help-views-label");

  const btnPlay = byId<HTMLButtonElement>("btn-play");
  const btnRatio = byId<HTMLButtonElement>("btn-ratio");
  const btnWind = byId<HTMLButtonElement>("btn-wind");
  const windLabel = byId<HTMLElement>("wind-label");
  const tensionPct = byId<HTMLElement>("tension-pct");
  const tensionFill = byId<HTMLElement>("tension-fill");

  const melodyButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-melody]"));
  const presetButtons = Array.from(document.querySelectorAll<HTMLButtonElement>("[data-preset]"));

  let locale: Locale = "en";
  const toastTimer = createPausableTimer();
  let lastState: SimulationState | null = null;

  const setPresetLabels = () => {
    const t = getStrings(locale);
    const map: Record<CameraPresetId, string> = {
      home: t.viewHome,
      comb: t.viewComb,
      tourbillon: t.viewTourbillon,
      geartrain: t.viewGearTrain,
      back: t.viewBack,
      whole: t.viewWhole,
    };
    for (const btn of presetButtons) {
      const id = btn.dataset.preset as CameraPresetId | undefined;
      if (id && map[id]) btn.textContent = map[id];
    }
  };

  function applyLocale(next: Locale): void {
    locale = next;
    const t = getStrings(locale);
    // Clear any transient previous-locale toast so live language switching leaves zero stale text
    hudToast.textContent = "";
    hudToast.classList.remove("visible");
    document.documentElement.lang = locale === "zh-CN" ? "zh-CN" : "en";
    document.title = t.docTitle;
    shell.setAttribute("aria-label", t.stageAria);
    canvas.setAttribute("aria-label", t.canvasAria);

    titleHeading.textContent = t.title;
    titleSubtitle.textContent = t.subtitle;
    welcomeNote.textContent = t.welcomeNote;
    btnStartPerformLabel.textContent = t.startPerformBtn;
    btnStartCalibrateLabel.textContent = t.startCalibrateBtn;

    btnModePerform.textContent = t.modePerform;
    btnModeCalibrate.textContent = t.modeCalibrate;
    btnLang.textContent = t.langToggleLabel;
    btnLang.title = t.langToggleAria;
    btnLang.setAttribute("aria-label", t.langToggleAria);

    btnHome.title = t.homeAria;
    btnHome.setAttribute("aria-label", t.homeAria);
    btnHelp.title = t.helpAria;
    btnHelp.setAttribute("aria-label", t.helpAria);
    btnRatio.setAttribute("aria-label", t.ratioBtnAria);
    windLabel.textContent = t.windLabel;
    btnWind.setAttribute("aria-label", t.windAria);

    helpTitle.textContent = t.helpTitle;
    helpLine1.textContent = t.helpLine1;
    helpLine2.textContent = t.helpLine2;
    helpLine3.textContent = t.helpLine3;
    helpViewsLabel.textContent = t.helpViewsLabel;

    btnNextTrial.textContent = t.nextTrialBtn;
    btnReturnPerform.textContent = t.returnPerformBtn;
    climaxSub.textContent = t.trialLockedSub;

    for (const btn of melodyButtons) {
      const id = btn.dataset.melody as MelodyPresetId | undefined;
      if (id && t.melodies[id]) btn.textContent = t.melodies[id];
    }
    setPresetLabels();
    if (lastState) {
      updateTrialText(lastState);
    }
  }

  function updateTrialText(state: SimulationState): void {
    const t = getStrings(locale);
    const trial = getActiveTrial(state);
    const copy = t.trials[trial.index] ?? t.trials[0]!;
    trialRoman.textContent = trial.roman;
    trialTitle.textContent = copy.title;
    trialCount.textContent = t.trialProgress(trial.index + 1, CALIBRATION_TRIALS.length);
    trialGoal.textContent = copy.goal;
    climaxTitle.textContent = t.trialLockedTitle(trial.roman);
    btnNextTrial.hidden = trial.index + 1 >= CALIBRATION_TRIALS.length;
  }

  function sync(
    state: SimulationState,
    tuning: Tuning,
    soundOn: boolean,
    activePreset: CameraPresetId,
  ): void {
    lastState = state;
    const t = getStrings(locale);
    const isMenu = state.phase === "menu";
    const isObsidian = tuning.studioBackdrop >= 0.5;

    document.body.dataset.phase = state.phase;
    document.body.dataset.mood = isObsidian ? "obsidian" : "gallery";
    shell.dataset.phase = state.phase;

    welcomeOverlay.hidden = !isMenu;
    hudLayer.hidden = isMenu;

    btnModePerform.setAttribute("aria-pressed", String(state.mode === "perform"));
    btnModeCalibrate.setAttribute("aria-pressed", String(state.mode === "calibrate"));
    melodyBar.hidden = state.mode !== "perform";
    trialCard.hidden = state.mode !== "calibrate";

    if (state.mode === "calibrate") {
      updateTrialText(state);
      const cond = evaluateTrialConditions(state);
      const fillPct = state.climaxActive
        ? 100
        : Math.round(Math.max(cond.progress * 45, state.resonanceCharge * 100));
      trialBarFill.style.width = `${fillPct}%`;
    }

    climaxBanner.hidden = !(state.mode === "calibrate" && state.climaxActive && state.climaxTimer > 0.6);

    for (const btn of melodyButtons) {
      btn.setAttribute("aria-pressed", String(btn.dataset.melody === state.melodyPreset));
    }

    for (const btn of presetButtons) {
      btn.classList.toggle("active", btn.dataset.preset === activePreset);
    }

    btnPlay.dataset.playing = String(state.driveRunning);
    btnPlay.setAttribute("aria-label", state.driveRunning ? t.pauseAria : t.playAria);

    const ratioShort = ["1:1", "3:2", "2:1"][state.tempoDetent] ?? "1:1";
    btnRatio.textContent = ratioShort;
    btnRatio.title = t.tempoDetentLabels[state.tempoDetent] ?? ratioShort;

    const pct = Math.round(state.springTension * 100);
    tensionPct.textContent = `${pct}%`;
    tensionFill.style.width = `${pct}%`;

    btnSound.setAttribute("aria-pressed", String(soundOn));
    btnSound.title = soundOn ? t.soundOnAria : t.soundOffAria;
    btnSound.setAttribute("aria-label", btnSound.title);

    btnMood.setAttribute("aria-pressed", String(isObsidian));
    btnMood.title = isObsidian ? t.moodGalleryAria : t.moodObsidianAria;
    btnMood.setAttribute("aria-label", btnMood.title);
  }

  function showToast(text: string): void {
    hudToast.textContent = text;
    hudToast.classList.add("visible");
    toastTimer.schedule(() => {
      hudToast.classList.remove("visible");
    }, 2200);
  }

  function toggleHelp(force?: boolean): void {
    const nextOpen = force !== undefined ? force : helpPopover.hidden;
    helpPopover.hidden = !nextOpen;
    btnHelp.setAttribute("aria-expanded", String(nextOpen));
  }

  function setCleanCover(hidden: boolean): void {
    document.body.classList.toggle("clean-cover", hidden);
  }

  function setWindKnurlOffset(px: number): void {
    btnWind.style.setProperty("--w", `${((px % 4) + 4) % 4}px`);
  }

  // Event listeners
  btnStartPerform.addEventListener("click", () => actions.onStart("perform"));
  btnStartCalibrate.addEventListener("click", () => actions.onStart("calibrate"));
  btnModePerform.addEventListener("click", () => actions.onModeChange("perform"));
  btnModeCalibrate.addEventListener("click", () => actions.onModeChange("calibrate"));
  btnPlay.addEventListener("click", () => actions.onTogglePlay());
  btnRatio.addEventListener("click", () => actions.onCycleTempoClutch());
  btnSound.addEventListener("click", () => actions.onToggleSound());
  btnMood.addEventListener("click", () => actions.onToggleMood());
  btnLang.addEventListener("click", () => actions.onToggleLocale());
  btnHome.addEventListener("click", () => {
    toggleHelp(false);
    actions.onResetView();
  });
  btnHelp.addEventListener("click", () => toggleHelp());
  btnNextTrial.addEventListener("click", () => actions.onNextTrial());
  btnReturnPerform.addEventListener("click", () => actions.onModeChange("perform"));

  for (const btn of melodyButtons) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.melody as MelodyPresetId | undefined;
      if (id) actions.onSelectMelody(id);
    });
  }
  for (const btn of presetButtons) {
    btn.addEventListener("click", () => {
      const id = btn.dataset.preset as CameraPresetId | undefined;
      if (id) {
        toggleHelp(false);
        actions.onSelectPreset(id);
      }
    });
  }

  // Tactile knurled brass WIND roller pointer events
  btnWind.addEventListener("pointerdown", (ev) => {
    ev.preventDefault();
    btnWind.setPointerCapture(ev.pointerId);
    toggleHelp(false);
    actions.onWindStart(ev.clientX, ev.pointerId, ev.timeStamp);
  });
  btnWind.addEventListener("pointermove", (ev) => {
    actions.onWindMove(ev.clientX, ev.pointerId, ev.timeStamp);
  });
  const endWind = (ev: PointerEvent) => actions.onWindEnd(ev.pointerId, ev.timeStamp);
  btnWind.addEventListener("pointerup", endWind);
  btnWind.addEventListener("pointercancel", endWind);
  btnWind.addEventListener("lostpointercapture", endWind);
  btnWind.addEventListener("click", (ev) => {
    if (ev.detail === 0) actions.onWindClick();
  });

  return {
    applyLocale,
    sync,
    showToast,
    toastTimer,
    toggleHelp,
    setCleanCover,
    setWindKnurlOffset,
    dispose() {
      toastTimer.cancel();
    },
  };
}
