import { getStrings, type Locale, type SkyportStrings } from "../locale.ts";
import type { FlightMode, PierDef, RunState, VehicleMode } from "../types.ts";

export interface HudCallbacks {
  onStart: () => void;
  onRestart: () => void;
  onTogglePause: () => void;
  onToggleCamera: () => void;
  onToggleMute: () => boolean;
  onToggleLocale: () => void;
  onSetMode: (mode: FlightMode) => void;
  onSelectVehicle: (vehicle: VehicleMode) => void;
  onTouchChange: (control: string, pressed: boolean) => void;
  onStickChange: (x: number, y: number, active: boolean) => void;
}

export class SkyportHud {
  private readonly shell: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly titleOverlay: HTMLElement;
  private readonly posterCornerTools: HTMLElement;
  private readonly flightHud: HTMLElement;
  private readonly modalOverlay: HTMLElement;

  private readonly titleHeading: HTMLElement;
  private readonly welcomeNote: HTMLElement;
  private readonly btnStartLabel: HTMLElement;
  private readonly btnModeToggle: HTMLButtonElement;
  private readonly btnModeToggleLabel: HTMLElement;
  private readonly btnTitleLang: HTMLButtonElement;
  private readonly btnTitleMute: HTMLButtonElement;

  private readonly lblScore: HTMLElement;
  private readonly lblCrates: HTMLElement;
  private readonly lblLeg: HTMLElement;
  private readonly lblSteam: HTMLElement;
  private readonly lblSteamMobile: HTMLElement;
  private readonly valScore: HTMLElement;
  private readonly valCrates: HTMLElement;
  private readonly valLeg: HTMLElement;
  private readonly waypointLabel: HTMLElement;
  private readonly compassNeedle: HTMLElement;
  private readonly dropPrompt: HTMLElement;
  private readonly eventBanner: HTMLElement;
  private readonly steamFill: HTMLElement;
  private readonly steamFillMobile: HTMLElement;
  private readonly controlsHint: HTMLElement;

  private readonly btnCamera: HTMLButtonElement;
  private readonly btnModeHud: HTMLButtonElement;
  private readonly btnMute: HTMLButtonElement;
  private readonly btnPause: HTMLButtonElement;
  private readonly btnRestart: HTMLButtonElement;

  private readonly vehBtns: Record<VehicleMode, HTMLButtonElement>;
  private readonly vehLabels: Record<VehicleMode, HTMLElement>;

  private readonly modalTitle: HTMLElement;
  private readonly modalDesc: HTMLElement;
  private readonly btnModalPrimary: HTMLButtonElement;
  private readonly btnModalSecondary: HTMLButtonElement;

  private readonly touchAux: HTMLButtonElement;
  private readonly touchBoost: HTMLButtonElement;
  private readonly touchDrop: HTMLButtonElement;
  private readonly touchClimb: HTMLButtonElement;
  private readonly touchDive: HTMLButtonElement;

  private locale: Locale = "en";
  private strings: SkyportStrings;
  private bannerTimer: number | null = null;
  private activeBannerProducer: ((s: SkyportStrings) => string) | null = null;
  private hintFaded = false;

  constructor(initialLocale: Locale, cb: HudCallbacks) {
    const get = <T extends HTMLElement>(id: string): T => {
      const el = document.getElementById(id);
      if (!el) throw new Error(`Missing HUD element #${id}`);
      return el as T;
    };

    this.shell = get("game-shell");
    this.canvas = get("world-canvas");
    this.titleOverlay = get("title-overlay");
    this.posterCornerTools = get("poster-corner-tools");
    this.flightHud = get("flight-hud");
    this.modalOverlay = get("modal-overlay");

    this.titleHeading = get("title-heading");
    this.welcomeNote = get("welcome-note");
    this.btnStartLabel = get("btn-start-label");
    this.btnModeToggle = get("btn-mode-toggle");
    this.btnModeToggleLabel = get("btn-mode-toggle-label");
    this.btnTitleLang = get("btn-title-lang");
    this.btnTitleMute = get("btn-title-mute");

    this.lblScore = get("lbl-score");
    this.lblCrates = get("lbl-crates");
    this.lblLeg = get("lbl-leg");
    this.lblSteam = get("lbl-steam");
    this.lblSteamMobile = get("lbl-steam-mobile");
    this.valScore = get("val-score");
    this.valCrates = get("val-crates");
    this.valLeg = get("val-leg");
    this.waypointLabel = get("waypoint-label");
    this.compassNeedle = get("compass-needle");
    this.dropPrompt = get("drop-prompt");
    this.eventBanner = get("event-banner");
    this.steamFill = get("steam-fill");
    this.steamFillMobile = get("steam-fill-mobile");
    this.controlsHint = get("controls-hint");

    this.btnCamera = get("btn-camera");
    this.btnModeHud = get("btn-mode-hud");
    this.btnMute = get("btn-mute");
    this.btnPause = get("btn-pause");
    this.btnRestart = get("btn-restart");

    this.vehBtns = {
      bike: get("btn-veh-bike"),
      train: get("btn-veh-train"),
      skiff: get("btn-veh-skiff"),
    };
    this.vehLabels = {
      bike: get("lbl-veh-bike"),
      train: get("lbl-veh-train"),
      skiff: get("lbl-veh-skiff"),
    };

    this.modalTitle = get("modal-title");
    this.modalDesc = get("modal-desc");
    this.btnModalPrimary = get("btn-modal-primary");
    this.btnModalSecondary = get("btn-modal-secondary");

    this.touchAux = get("touch-aux");
    this.touchBoost = get("touch-boost");
    this.touchDrop = get("touch-drop");
    this.touchClimb = get("touch-climb");
    this.touchDive = get("touch-dive");

    get<HTMLButtonElement>("btn-start").addEventListener("click", () => cb.onStart());
    const toggleMode = () => {
      const next: FlightMode = this.btnModeToggle.dataset.mode === "relay" ? "explore" : "relay";
      cb.onSetMode(next);
    };
    this.btnModeToggle.addEventListener("click", toggleMode);
    this.btnTitleLang.addEventListener("click", () => cb.onToggleLocale());
    this.btnCamera.addEventListener("click", () => cb.onToggleCamera());
    this.btnModeHud.addEventListener("click", toggleMode);
    const handleMuteToggle = () => {
      const muted = cb.onToggleMute();
      const label = muted ? "×" : "♪";
      this.btnMute.setAttribute("aria-pressed", String(muted));
      this.btnMute.textContent = label;
      this.btnTitleMute.setAttribute("aria-pressed", String(muted));
      this.btnTitleMute.textContent = label;
    };
    this.btnMute.addEventListener("click", handleMuteToggle);
    this.btnTitleMute.addEventListener("click", handleMuteToggle);
    this.btnPause.addEventListener("click", () => cb.onTogglePause());
    this.btnRestart.addEventListener("click", () => cb.onRestart());
    this.btnModalPrimary.addEventListener("click", () => {
      if (this.shell.dataset.phase === "paused") cb.onTogglePause();
      else cb.onRestart();
    });
    this.btnModalSecondary.addEventListener("click", () => {
      cb.onSetMode("explore");
      cb.onRestart();
    });

    for (const v of ["bike", "train", "skiff"] as const) {
      this.vehBtns[v].addEventListener("click", () => cb.onSelectVehicle(v));
    }

    // Translucent virtual mobile stick
    const stickEl = get("virtual-stick");
    const stickKnob = get("stick-knob");
    const maxR = 30;
    const updateStickFromEvent = (ev: PointerEvent) => {
      const rect = stickEl.getBoundingClientRect();
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.5;
      let dx = ev.clientX - cx;
      let dy = ev.clientY - cy;
      const mag = Math.hypot(dx, dy);
      if (mag > maxR) {
        dx = (dx / mag) * maxR;
        dy = (dy / mag) * maxR;
      }
      stickKnob.style.transform = `translate(${dx}px, ${dy}px)`;
      cb.onStickChange(dx / maxR, -dy / maxR, true);
    };
    const releaseStick = () => {
      stickKnob.style.transform = "translate(0px, 0px)";
      cb.onStickChange(0, 0, false);
    };
    stickEl.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      stickEl.setPointerCapture(e.pointerId);
      updateStickFromEvent(e);
    });
    stickEl.addEventListener("pointermove", (e) => {
      if (stickEl.hasPointerCapture(e.pointerId)) updateStickFromEvent(e);
    });
    stickEl.addEventListener("pointerup", releaseStick);
    stickEl.addEventListener("pointercancel", releaseStick);
    stickEl.addEventListener("lostpointercapture", releaseStick);

    const bindTouchBtn = (btn: HTMLButtonElement, resolveKey: () => string) => {
      let activeKey = "";
      const release = () => {
        btn.classList.remove("active");
        if (activeKey) cb.onTouchChange(activeKey, false);
        activeKey = "";
      };
      btn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        btn.setPointerCapture(e.pointerId);
        btn.classList.add("active");
        activeKey = resolveKey();
        cb.onTouchChange(activeKey, true);
      });
      btn.addEventListener("pointerup", release);
      btn.addEventListener("pointercancel", release);
      btn.addEventListener("lostpointercapture", release);
    };

    bindTouchBtn(this.touchAux, () => (this.shell.dataset.vehicle === "skiff" ? "brake" : "horn"));
    bindTouchBtn(this.touchBoost, () => (this.shell.dataset.vehicle === "train" ? "cruise" : "boost"));
    bindTouchBtn(this.touchDrop, () => "drop");
    bindTouchBtn(this.touchClimb, () => "climb");
    bindTouchBtn(this.touchDive, () => "dive");

    this.strings = getStrings(initialLocale);
    this.setLocale(initialLocale);
  }

  public setLocale(locale: Locale): void {
    this.locale = locale;
    this.strings = getStrings(locale);
    const s = this.strings;
    document.documentElement.lang = locale;
    document.title = s.docTitle;
    this.shell.setAttribute("aria-label", s.stageAria);
    this.canvas.setAttribute("aria-label", s.canvasAria);

    this.titleHeading.textContent = s.title;
    this.welcomeNote.textContent = s.welcomeNote;
    this.btnStartLabel.textContent = s.startBtn;
    this.btnTitleLang.textContent = locale === "zh-CN" ? "EN" : "\u4e2d\u6587";
    this.btnTitleLang.setAttribute("aria-label", locale === "zh-CN" ? "Switch to English" : "\u5207\u6362\u4e3a\u4e2d\u6587");
    this.btnTitleMute.setAttribute("aria-label", s.muteAria);
    this.btnModeToggle.setAttribute("aria-label", s.modeAria);

    for (const v of ["bike", "train", "skiff"] as const) {
      this.vehLabels[v].textContent = s.vehicleNames[v];
    }

    this.lblScore.textContent = s.scoreLabel;
    this.lblCrates.textContent = s.cratesLabel;
    this.lblSteam.textContent = s.steamLabel;
    this.lblSteamMobile.textContent = s.steamLabel;

    this.btnCamera.setAttribute("aria-label", s.camAria);
    this.btnModeHud.setAttribute("aria-label", s.modeAria);
    this.btnMute.setAttribute("aria-label", s.muteAria);
    this.btnRestart.setAttribute("aria-label", s.restartAria);
    this.touchClimb.setAttribute("aria-label", s.touchUp);
    this.touchDive.setAttribute("aria-label", s.touchDown);

    if (this.activeBannerProducer && this.eventBanner.classList.contains("visible")) {
      this.eventBanner.textContent = this.activeBannerProducer(s);
    }
  }

  public getLocale(): Locale {
    return this.locale;
  }

  public getStrings(): SkyportStrings {
    return this.strings;
  }

  public setCleanCover(hidden: boolean): void {
    if (hidden) this.shell.dataset.cleanCover = "true";
    else delete this.shell.dataset.cleanCover;
  }

  public showBanner(producer: (s: SkyportStrings) => string, durationMs = 2100): void {
    this.activeBannerProducer = producer;
    this.eventBanner.textContent = producer(this.strings);
    this.eventBanner.classList.add("visible");
    if (this.bannerTimer !== null) window.clearTimeout(this.bannerTimer);
    this.bannerTimer = window.setTimeout(() => {
      this.eventBanner.classList.remove("visible");
      this.activeBannerProducer = null;
      this.bannerTimer = null;
    }, durationMs);
  }

  public clearBanner(): void {
    if (this.bannerTimer !== null) {
      window.clearTimeout(this.bannerTimer);
      this.bannerTimer = null;
    }
    this.activeBannerProducer = null;
    this.eventBanner.classList.remove("visible");
    this.eventBanner.textContent = "";
  }

  public fadeControlsHint(): void {
    if (this.hintFaded) return;
    this.hintFaded = true;
    this.controlsHint.classList.add("faded");
  }

  public resetHint(): void {
    this.hintFaded = false;
    this.controlsHint.classList.remove("faded");
  }

  public setMutedState(muted: boolean): void {
    const label = muted ? "×" : "♪";
    this.btnMute.setAttribute("aria-pressed", String(muted));
    this.btnMute.textContent = label;
    this.btnTitleMute.setAttribute("aria-pressed", String(muted));
    this.btnTitleMute.textContent = label;
  }

  public sync(
    state: RunState,
    _activePier: PierDef,
    waypoint?: { nameEn: string; nameZh: string; x: number; y: number; z: number },
    activePose?: { x: number; y: number; z: number; yaw: number },
  ): void {
    const s = this.strings;
    this.shell.dataset.phase = state.phase;
    this.shell.dataset.vehicle = state.activeVehicle;
    this.shell.dataset.cabin = String(state.activeVehicle === "train" && state.trainCabinView && state.phase === "playing");

    const isMenu = state.phase === "menu";
    const isPlaying = state.phase === "playing";
    const isPaused = state.phase === "paused";
    const isEnded = state.phase === "cleared" || state.phase === "failed";

    this.titleOverlay.hidden = !isMenu;
    this.posterCornerTools.hidden = !isMenu;
    this.flightHud.hidden = isMenu;
    this.modalOverlay.hidden = !(isPaused || isEnded);

    const relayActive = state.mode === "relay";
    this.btnModeToggle.dataset.mode = state.mode;
    this.btnModeToggle.setAttribute("aria-pressed", String(!relayActive));
    this.btnModeToggleLabel.textContent = relayActive ? s.modeRelay : s.modeExplore;

    this.btnModeHud.textContent = relayActive ? s.modeRelay : s.modeExplore;

    for (const v of ["bike", "train", "skiff"] as const) {
      const on = state.activeVehicle === v;
      this.vehBtns[v].classList.toggle("active", on);
      this.vehBtns[v].setAttribute("aria-pressed", String(on));
    }

    if (state.activeVehicle === "train") {
      this.btnCamera.textContent = state.trainCabinView ? s.camExterior : s.camCabin;
    } else {
      this.btnCamera.textContent =
        state.cameraMode === "tight" ? s.camTight : state.cameraMode === "wide" ? s.camWide : s.camRoam;
    }
    this.btnPause.setAttribute("aria-label", isPaused ? s.resumeAria : s.pauseAria);
    this.btnPause.textContent = isPaused ? "▸" : "Ⅱ";

    this.valScore.textContent = String(state.score);
    this.valCrates.textContent = String(state.deliveries);

    if (relayActive) {
      this.lblLeg.textContent = s.legLabel;
      this.valLeg.textContent = s.relayBadgeText(state.activeVehicle, state.relayLeg);
    } else {
      this.lblLeg.textContent = s.modeLabel;
      this.valLeg.textContent = s.exploreTag;
    }

    // Dynamic concise vehicle control strip & context-aware mobile touch pill labels!
    this.controlsHint.textContent = s.controlsHintByVehicle[state.activeVehicle];
    const [auxLbl, midLbl, priLbl] = s.touchActionLabels[state.activeVehicle];
    this.touchAux.textContent = auxLbl;
    this.touchBoost.textContent = midLbl;
    this.touchDrop.textContent = priLbl;

    if (waypoint) {
      const wpName = this.locale === "zh-CN" ? waypoint.nameZh : waypoint.nameEn;
      this.waypointLabel.textContent = s.waypointText(wpName, state.distanceToPier);
      if (activePose) {
        const dx = waypoint.x - activePose.x;
        const dz = waypoint.z - activePose.z;
        const targetYaw = Math.atan2(-dx, -dz);
        const relDeg = ((activePose.yaw - targetYaw) * 180) / Math.PI;
        this.compassNeedle.style.transform = `rotate(${relDeg.toFixed(1)}deg)`;
      }
    }

    // Prompt pill for Train Station Mailbox Proximity (auto-switches to touch copy on mobile/coarse pointer!)
    const isTouchUi =
      typeof window !== "undefined" &&
      (window.innerWidth <= 920 || (typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches));
    const showTrainMail = isPlaying && state.activeVehicle === "train" && state.distanceToPier <= 28;
    this.dropPrompt.hidden = !showTrainMail;
    if (showTrainMail) {
      this.dropPrompt.textContent = isTouchUi ? s.trainDeliverPromptTouch : s.trainDeliverPrompt;
      this.dropPrompt.classList.add("bullseye");
    }

    const steamPct = `${Math.round(Math.max(0, Math.min(1, state.boostCharge)) * 100)}%`;
    this.steamFill.style.width = steamPct;
    this.steamFillMobile.style.width = steamPct;

    if (isPaused) {
      this.modalTitle.textContent = s.pausedTitle;
      this.modalDesc.textContent = s.pausedDesc;
      this.btnModalPrimary.textContent = s.resumeBtn;
      this.btnModalSecondary.hidden = true;
    } else if (isEnded) {
      this.modalTitle.textContent = s.resultsTitle;
      this.modalDesc.textContent = s.resultsSummary(state.score, state.deliveries, state.vistasVisited);
      this.btnModalPrimary.textContent = s.playAgainBtn;
      this.btnModalSecondary.textContent = s.switchExploreBtn;
      this.btnModalSecondary.hidden = false;
    }
  }
}
