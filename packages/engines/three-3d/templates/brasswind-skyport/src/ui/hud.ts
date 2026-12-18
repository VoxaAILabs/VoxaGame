import { getStrings, type Locale, type SkyportStrings } from "../locale.ts";
import type { FlightMode, PierDef, RunState } from "../types.ts";

export interface HudCallbacks {
  onStart: () => void;
  onRestart: () => void;
  onTogglePause: () => void;
  onToggleCamera: () => void;
  onToggleMute: () => boolean;
  onSetMode: (mode: FlightMode) => void;
  onTouchChange: (control: string, pressed: boolean) => void;
  onStickChange: (x: number, y: number, active: boolean) => void;
}

export class SkyportHud {
  private readonly shell: HTMLElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly titleOverlay: HTMLElement;
  private readonly flightHud: HTMLElement;
  private readonly modalOverlay: HTMLElement;

  private readonly titleHeading: HTMLElement;
  private readonly subtitleText: HTMLElement;
  private readonly welcomeNote: HTMLElement;
  private readonly btnStartLabel: HTMLElement;
  private readonly btnModeExpress: HTMLButtonElement;
  private readonly btnModeScenic: HTMLButtonElement;

  private readonly lblScore: HTMLElement;
  private readonly lblCrates: HTMLElement;
  private readonly lblTimer: HTMLElement;
  private readonly lblSteam: HTMLElement;
  private readonly lblSteamMobile: HTMLElement;
  private readonly valScore: HTMLElement;
  private readonly valCrates: HTMLElement;
  private readonly valTimer: HTMLElement;
  private readonly valCombo: HTMLElement;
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

  private readonly modalTitle: HTMLElement;
  private readonly modalDesc: HTMLElement;
  private readonly btnModalPrimary: HTMLButtonElement;
  private readonly btnModalSecondary: HTMLButtonElement;

  private readonly touchBoost: HTMLButtonElement;
  private readonly touchDrop: HTMLButtonElement;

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
    this.flightHud = get("flight-hud");
    this.modalOverlay = get("modal-overlay");

    this.titleHeading = get("title-heading");
    this.subtitleText = get("subtitle-text");
    this.welcomeNote = get("welcome-note");
    this.btnStartLabel = get("btn-start-label");
    this.btnModeExpress = get("mode-express");
    this.btnModeScenic = get("mode-scenic");

    this.lblScore = get("lbl-score");
    this.lblCrates = get("lbl-crates");
    this.lblTimer = get("lbl-timer");
    this.lblSteam = get("lbl-steam");
    this.lblSteamMobile = get("lbl-steam-mobile");
    this.valScore = get("val-score");
    this.valCrates = get("val-crates");
    this.valTimer = get("val-timer");
    this.valCombo = get("val-combo");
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

    this.modalTitle = get("modal-title");
    this.modalDesc = get("modal-desc");
    this.btnModalPrimary = get("btn-modal-primary");
    this.btnModalSecondary = get("btn-modal-secondary");

    this.touchBoost = get("touch-boost");
    this.touchDrop = get("touch-drop");

    get<HTMLButtonElement>("btn-start").addEventListener("click", () => cb.onStart());
    this.btnModeExpress.addEventListener("click", () => cb.onSetMode("express"));
    this.btnModeScenic.addEventListener("click", () => cb.onSetMode("scenic"));
    this.btnCamera.addEventListener("click", () => cb.onToggleCamera());
    this.btnModeHud.addEventListener("click", () => {
      const next: FlightMode = this.btnModeExpress.classList.contains("active") ? "scenic" : "express";
      cb.onSetMode(next);
    });
    this.btnMute.addEventListener("click", () => {
      const muted = cb.onToggleMute();
      this.btnMute.setAttribute("aria-pressed", String(muted));
      this.btnMute.textContent = muted ? "×" : "♪";
    });
    this.btnPause.addEventListener("click", () => cb.onTogglePause());
    this.btnRestart.addEventListener("click", () => cb.onRestart());
    this.btnModalPrimary.addEventListener("click", () => {
      if (this.shell.dataset.phase === "paused") cb.onTogglePause();
      else cb.onRestart();
    });
    this.btnModalSecondary.addEventListener("click", () => {
      cb.onSetMode("scenic");
      cb.onRestart();
    });

    // Translucent virtual mobile stick (smooth steer + altitude + forward cruise)
    const stickEl = get("virtual-stick");
    const stickKnob = get("stick-knob");
    const maxR = 32;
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

    for (const [key, btn] of [
      ["boost", this.touchBoost],
      ["drop", this.touchDrop],
    ] as const) {
      const release = () => {
        btn.classList.remove("active");
        cb.onTouchChange(key, false);
      };
      btn.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        btn.setPointerCapture(e.pointerId);
        btn.classList.add("active");
        cb.onTouchChange(key, true);
      });
      btn.addEventListener("pointerup", release);
      btn.addEventListener("pointercancel", release);
      btn.addEventListener("lostpointercapture", release);
    }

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
    this.subtitleText.textContent = s.subtitle;
    this.welcomeNote.textContent = s.welcomeNote;
    this.btnStartLabel.textContent = s.startBtn;
    this.btnModeExpress.textContent = s.modeExpress;
    this.btnModeScenic.textContent = s.modeScenic;

    this.lblScore.textContent = s.scoreLabel;
    this.lblCrates.textContent = s.cratesLabel;
    this.lblSteam.textContent = s.steamLabel;
    this.lblSteamMobile.textContent = s.steamLabel;
    this.dropPrompt.textContent = s.dropReadyPrompt;
    this.controlsHint.textContent = s.controlsHint;

    this.btnCamera.setAttribute("aria-label", s.camAria);
    this.btnModeHud.setAttribute("aria-label", s.modeAria);
    this.btnMute.setAttribute("aria-label", s.muteAria);
    this.btnRestart.setAttribute("aria-label", s.restartAria);

    this.touchBoost.textContent = s.boostBtn;
    this.touchDrop.textContent = s.dropBtn;

    // Immediately re-localize any currently visible toast banner so ZERO English leaks into zh-CN!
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

  public sync(state: RunState, activePier: PierDef): void {
    const s = this.strings;
    this.shell.dataset.phase = state.phase;

    const isMenu = state.phase === "menu";
    const isPlaying = state.phase === "playing";
    const isPaused = state.phase === "paused";
    const isEnded = state.phase === "cleared" || state.phase === "failed";

    this.titleOverlay.hidden = !isMenu;
    this.flightHud.hidden = isMenu;
    this.modalOverlay.hidden = !(isPaused || isEnded);

    const expressActive = state.mode === "express";
    this.btnModeExpress.classList.toggle("active", expressActive);
    this.btnModeExpress.setAttribute("aria-pressed", String(expressActive));
    this.btnModeScenic.classList.toggle("active", !expressActive);
    this.btnModeScenic.setAttribute("aria-pressed", String(!expressActive));

    this.btnModeHud.textContent = expressActive ? s.modeExpress : s.modeScenic;
    this.btnCamera.textContent = state.cameraMode === "chase" ? s.camChase : s.camOrbit;
    this.btnPause.setAttribute("aria-label", isPaused ? s.resumeAria : s.pauseAria);
    this.btnPause.textContent = isPaused ? "▸" : "Ⅱ";

    this.valScore.textContent = String(state.score);
    this.valCrates.textContent = String(state.deliveries);

    if (state.mode === "express") {
      const sec = Math.max(0, Math.ceil(state.timeRemaining));
      const m = Math.floor(sec / 60);
      const rem = sec % 60;
      this.lblTimer.textContent = this.locale === "zh-CN" ? "计时" : "TIME";
      this.valTimer.textContent = `${m}:${String(rem).padStart(2, "0")}`;
      this.valTimer.classList.toggle("low", sec <= 15);
    } else {
      this.lblTimer.textContent = this.locale === "zh-CN" ? "模式" : "MODE";
      this.valTimer.textContent = s.scenicInfinite;
      this.valTimer.classList.remove("low");
    }

    this.valCombo.hidden = state.combo <= 1;
    if (state.combo > 1) {
      this.valCombo.textContent = s.comboText(state.combo);
    }

    const pierName = s.piers[activePier.nameKey];
    this.waypointLabel.textContent = s.waypointText(pierName, state.distanceToPier);
    this.dropPrompt.hidden = !(isPlaying && state.inDropZone);

    // Rotate vintage brass compass needle smoothly toward active pier relative to skiff heading
    const dx = activePier.x - state.skiffX;
    const dz = activePier.z - state.skiffZ;
    const targetYaw = Math.atan2(-dx, -dz);
    const relDeg = ((state.yaw - targetYaw) * 180) / Math.PI;
    this.compassNeedle.style.transform = `rotate(${relDeg.toFixed(1)}deg)`;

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
      this.modalDesc.textContent = s.resultsSummary(state.score, state.deliveries, state.ringsThreaded, state.maxCombo);
      this.btnModalPrimary.textContent = s.playAgainBtn;
      this.btnModalSecondary.textContent = s.switchScenicBtn;
      this.btnModalSecondary.hidden = false;
    }
  }
}
