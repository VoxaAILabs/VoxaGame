/**
 * Runespire Vale (圣符峡谷) — Dark-Epic Forged-Bronze Diegetic Battle HUD
 *
 * Implements `IHudView` matching the Runespire Vale visual layout:
 *  - Top-Left     : Forged-bronze square Minimap <canvas> + 1-2 Quick-Buy plaques
 *                   (glows gold when affordable, 1-click buy) + Armory shortcut
 *  - Top-Center   : Forged-iron heraldic Score Crest (Order Spire vs Crimson Citadel,
 *                   match clock, daylight/twilight phase, Elder Wyrm status)
 *  - Top-Right    : Compact K/D/A & CS plaque + Scoreboard, Mute, Guide, Pause + Kill Feed
 *  - Bottom-Left  : Virtual Joystick mount (forged-bronze rune ring & sapphire crystal)
 *  - Bottom-Center: Compact Champion Status Bar (portrait, level, HP/Shield/MP/XP,
 *                   6 mini items, glowing Talent Ready button, Buyback button, Lock chip)
 *  - Bottom-Right : Dual-thumb Skill Wheel mount (basic attack, minion/tower, QWER,
 *                   crimson cancel zone, Recall/Heal/Flash/Wards, active relics 5/6)
 *  - Overlays     : 50-item Armory, Dual Talents/Growth, 5v5 Scoreboard, Pause, Guide, Result
 */

import { HEROES } from "../data/heroes.ts";
import { ITEMS_BY_ID, MAX_INVENTORY_SLOTS } from "../data/items.ts";
import {
  getUiStrings,
  pickText,
  resolveInitialLocale,
  subscribeLocaleChange,
} from "../i18n.ts";
import { buildThemeCssVariables, RUNESPIRE_THEME } from "../theme/runespire-theme.ts";
import type {
  ActiveAimPreview,
  HudSnapshot,
  IHudView,
  Locale,
  RenderSnapshot,
  RunespireTheme,
  SimCommand,
  ToastTone,
  UnitEntity,
} from "../types.ts";
import {
  createVirtualJoystick,
  sampleScreenGroundBasis,
  type ScreenGroundBasis,
  type VirtualJoystick,
} from "../input/joystick.ts";
import { createSkillWheel, type SkillWheel } from "../input/skill-wheel.ts";
import {
  applyAtlasStyle,
  getHeroPortraitStyle,
  getItemDefStyle,
  getUtilityAtlasStyle,
} from "./atlas-style.ts";
import {
  computeQuickBuyCandidates,
  formatGold,
  formatMatchClock,
  type QuickBuyCandidate,
} from "./item-helpers.ts";
import {
  MINIMAP_RESOLUTION,
  RunespireMinimapRenderer,
  type CameraWorldBounds,
} from "./minimap.ts";
import type { AudioBusKind, AudioMixerSettings } from "../audio/game-audio-mixer.ts";
import { type OverlayPanelId, RunespireOverlays } from "./overlays.ts";

export interface HudViewCallbacks {
  readonly onPause?: () => void;
  readonly onCommand?: (cmd: SimCommand) => void;
  readonly onAimPreviewChange?: (preview: ActiveAimPreview | null) => void;
  readonly onPlayAgain?: () => void;
  readonly onBackToLobby?: () => void;
  readonly onRestartMatch?: () => void;
  readonly onToggleMute?: (muted: boolean) => void;
  readonly getAudioSettings?: () => AudioMixerSettings;
  readonly onSetAudioBusEnabled?: (bus: AudioBusKind, enabled: boolean) => void;
  readonly onSetAudioBusVolume?: (bus: AudioBusKind, volume: number) => void;
  readonly onUiClick?: () => void;
  readonly onToggleSmartCast?: (enabled: boolean) => void;
  readonly onRecenterCamera?: () => void;
  readonly getGroundBasis?: () => ScreenGroundBasis;
  readonly getUnits?: () => readonly UnitEntity[];
  readonly getFogOfWarGrid?: () => Uint8Array | null;
  readonly getExploredFogGrid?: () => Uint8Array | null;
  readonly getMinimapRenderSnapshot?: () => RenderSnapshot | null;
  readonly getCameraWorldBounds?: () => CameraWorldBounds | null;
}

export class RunespireHudView implements IHudView {
  private hudEl: HTMLDivElement | null = null;
  private locale: Locale = resolveInitialLocale();
  private callbacks: HudViewCallbacks = {};
  private unsubscribeLocale: (() => void) | null = null;

  private lastSnapshot: HudSnapshot | null = null;
  private lastHeroId = "";
  private lastQuickBuySig = "";
  private lastMiniItemsSig = "";
  private lastKillFeedSig = "";
  private muted = false;
  private audioPopoverOpen = false;
  private audioPopoverEl: HTMLDivElement | null = null;
  private audioPopoverTitleEl: HTMLSpanElement | null = null;
  private audioBusRows: Partial<
    Record<
      AudioBusKind,
      {
        readonly labelEl: HTMLSpanElement;
        readonly toggleBtn: HTMLButtonElement;
        readonly sliderEl: HTMLInputElement;
        readonly pctEl: HTMLSpanElement;
      }
    >
  > = {};
  private outsideAudioClickHandler: ((ev: PointerEvent) => void) | null = null;
  private audioKeydownHandler: ((ev: KeyboardEvent) => void) | null = null;

  private joystick: VirtualJoystick | null = null;
  private skillWheel: SkillWheel | null = null;
  private overlays: RunespireOverlays | null = null;
  private readonly minimapRenderer = new RunespireMinimapRenderer(MINIMAP_RESOLUTION);

  // Key DOM refs
  private minimapCanvas: HTMLCanvasElement | null = null;
  private recenterBtn: HTMLButtonElement | null = null;
  private quickBuyWrap: HTMLDivElement | null = null;
  private shopGoldEl: HTMLSpanElement | null = null;
  private shopLabelEl: HTMLSpanElement | null = null;

  private scoreAzureEl: HTMLSpanElement | null = null;
  private scoreVermilionEl: HTMLSpanElement | null = null;
  private clockEl: HTMLSpanElement | null = null;
  private phaseEl: HTMLSpanElement | null = null;
  private bossEl: HTMLSpanElement | null = null;

  private kdaValueEl: HTMLSpanElement | null = null;
  private csValueEl: HTMLSpanElement | null = null;
  private muteBtn: HTMLButtonElement | null = null;
  private scoreboardBtn: HTMLButtonElement | null = null;
  private guideBtn: HTMLButtonElement | null = null;
  private restartBtn: HTMLButtonElement | null = null;
  private pauseBtn: HTMLButtonElement | null = null;
  private killFeedEl: HTMLDivElement | null = null;
  private toastStackEl: HTMLDivElement | null = null;
  private toastsPaused = false;
  private activeToasts = new Set<{
    item: HTMLDivElement;
    phase: "show" | "leave";
    remainingMs: number;
    startedAtMs: number;
    timerId: number | null;
  }>();

  private statusPortraitEl: HTMLDivElement | null = null;
  private statusLevelEl: HTMLSpanElement | null = null;
  private hpFillEl: HTMLDivElement | null = null;
  private shieldFillEl: HTMLDivElement | null = null;
  private hpTextEl: HTMLSpanElement | null = null;
  private mpFillEl: HTMLDivElement | null = null;
  private mpTextEl: HTMLSpanElement | null = null;
  private xpFillEl: HTMLDivElement | null = null;
  private miniItemsEl: HTMLDivElement | null = null;
  private talentReadyBtn: HTMLButtonElement | null = null;
  private buybackBtn: HTMLButtonElement | null = null;
  private lockChipBtn: HTMLButtonElement | null = null;
  private channelBarEl: HTMLDivElement | null = null;
  private channelFillEl: HTMLDivElement | null = null;
  private channelTextEl: HTMLSpanElement | null = null;

  constructor(callbacks?: HudViewCallbacks) {
    if (callbacks) {
      this.callbacks = callbacks;
    }
  }

  public setCallbacks(callbacks: HudViewCallbacks): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public mount(
    rootEl: HTMLElement,
    theme: RunespireTheme = RUNESPIRE_THEME,
    locale?: Locale,
  ): void {
    this.dispose();
    this.locale = locale ?? resolveInitialLocale();

    const vars = buildThemeCssVariables(theme);
    for (const [k, v] of Object.entries(vars)) {
      rootEl.style.setProperty(k, v);
    }

    const hud = document.createElement("div");
    hud.className = "rs-hud";
    this.hudEl = hud;

    // ---- TOP-LEFT: Forged-Bronze Minimap + Quick-Buy Plaques + Armory Button ----
    const topLeft = document.createElement("div");
    topLeft.className = "rs-hud-top-left";

    const minimapWrap = document.createElement("div");
    minimapWrap.className = "rs-minimap-wrap";

    const minimapFrame = document.createElement("div");
    minimapFrame.className = "rs-minimap-frame";
    const minimapCanvas = document.createElement("canvas");
    minimapCanvas.className = "rs-minimap-canvas";
    minimapCanvas.width = MINIMAP_RESOLUTION;
    minimapCanvas.height = MINIMAP_RESOLUTION;
    this.minimapCanvas = minimapCanvas;
    minimapFrame.appendChild(minimapCanvas);

    const recenterBtn = document.createElement("button");
    recenterBtn.type = "button";
    recenterBtn.className = "rs-minimap-recenter";
    applyAtlasStyle(recenterBtn, getUtilityAtlasStyle("camera_center"));
    recenterBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.callbacks.onRecenterCamera?.();
    });
    this.recenterBtn = recenterBtn;
    minimapWrap.append(minimapFrame, recenterBtn);
    this.minimapRenderer.ensureBaked();

    const quickBuyWrap = document.createElement("div");
    quickBuyWrap.className = "rs-quickbuy-stack";
    this.quickBuyWrap = quickBuyWrap;

    const shopBtn = document.createElement("button");
    shopBtn.type = "button";
    shopBtn.className = "rs-shop-trigger";
    const shopIcon = document.createElement("span");
    shopIcon.className = "rs-shop-trigger-icon";
    applyAtlasStyle(shopIcon, getUtilityAtlasStyle("shop_open"));
    const shopLabelEl = document.createElement("span");
    shopLabelEl.className = "rs-shop-trigger-label";
    const shopGoldEl = document.createElement("strong");
    shopGoldEl.className = "rs-shop-trigger-gold";
    shopBtn.append(shopIcon, shopLabelEl, shopGoldEl);
    shopBtn.addEventListener("click", () => {
      const next = this.getActivePanel() === "shop" ? null : "shop";
      this.openPanel(next);
    });
    this.shopLabelEl = shopLabelEl;
    this.shopGoldEl = shopGoldEl;

    const shopRail = document.createElement("div");
    shopRail.className = "rs-shop-rail";
    shopRail.append(quickBuyWrap, shopBtn);

    topLeft.append(minimapWrap, shopRail);

    // ---- TOP-CENTER: Forged-Iron Heraldic Score Crest ----
    const topCenter = document.createElement("div");
    topCenter.className = "rs-hud-top-center";

    const scoreCrest = document.createElement("div");
    scoreCrest.className = "rs-score-crest";

    const azDot = document.createElement("span");
    azDot.className = "rs-faction-gem is-azure";
    const scoreAzureEl = document.createElement("strong");
    scoreAzureEl.className = "rs-crest-score is-azure";
    scoreAzureEl.textContent = "0";
    this.scoreAzureEl = scoreAzureEl;

    const crestMid = document.createElement("div");
    crestMid.className = "rs-crest-mid";
    const clockEl = document.createElement("span");
    clockEl.className = "rs-crest-clock";
    clockEl.textContent = "00:00";
    this.clockEl = clockEl;
    const phaseEl = document.createElement("span");
    phaseEl.className = "rs-crest-phase";
    this.phaseEl = phaseEl;
    crestMid.append(clockEl, phaseEl);

    const scoreVermilionEl = document.createElement("strong");
    scoreVermilionEl.className = "rs-crest-score is-vermilion";
    scoreVermilionEl.textContent = "0";
    this.scoreVermilionEl = scoreVermilionEl;
    const vmDot = document.createElement("span");
    vmDot.className = "rs-faction-gem is-vermilion";

    scoreCrest.append(azDot, scoreAzureEl, crestMid, scoreVermilionEl, vmDot);

    const bossEl = document.createElement("div");
    bossEl.className = "rs-boss-chip is-hidden";
    this.bossEl = bossEl;

    topCenter.append(scoreCrest, bossEl);

    // ---- TOP-RIGHT: Compact K/D/A Plaque + Action Buttons + Kill Feed ----
    const topRight = document.createElement("div");
    topRight.className = "rs-hud-top-right";

    const topRightBar = document.createElement("div");
    topRightBar.className = "rs-topright-bar";

    const kdaPlaque = document.createElement("div");
    kdaPlaque.className = "rs-kda-plaque";
    const kdaValueEl = document.createElement("span");
    kdaValueEl.className = "rs-kda-val";
    kdaValueEl.textContent = "0 / 0 / 0";
    this.kdaValueEl = kdaValueEl;
    const csValueEl = document.createElement("span");
    csValueEl.className = "rs-cs-val";
    this.csValueEl = csValueEl;
    kdaPlaque.append(kdaValueEl, csValueEl);

    const actionStrip = document.createElement("div");
    actionStrip.className = "rs-hud-icon-actions";

    const scoreboardBtn = document.createElement("button");
    scoreboardBtn.type = "button";
    scoreboardBtn.className = "rs-hud-pill-btn";
    scoreboardBtn.addEventListener("click", () => {
      this.openPanel(this.getActivePanel() === "scoreboard" ? null : "scoreboard");
    });
    this.scoreboardBtn = scoreboardBtn;

    const muteBtn = document.createElement("button");
    muteBtn.id = "btn-hud-audio";
    muteBtn.type = "button";
    muteBtn.className = "rs-hud-pill-btn";
    muteBtn.setAttribute("aria-haspopup", "dialog");
    muteBtn.setAttribute("aria-expanded", "false");
    muteBtn.setAttribute("aria-controls", "rs-audio-popover");
    muteBtn.addEventListener("pointerdown", (ev) => {
      ev.stopPropagation();
    });
    muteBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.callbacks.onUiClick?.();
      this.setAudioPopoverOpen(!this.audioPopoverOpen);
    });
    this.muteBtn = muteBtn;

    const audioPopover = this.buildAudioPopover();
    this.audioPopoverEl = audioPopover;

    const guideBtn = document.createElement("button");
    guideBtn.type = "button";
    guideBtn.className = "rs-hud-pill-btn";
    guideBtn.addEventListener("click", () => {
      this.openPanel(this.getActivePanel() === "guide" ? null : "guide");
    });
    this.guideBtn = guideBtn;

    const restartBtn = document.createElement("button");
    restartBtn.id = "btn-hud-restart";
    restartBtn.type = "button";
    restartBtn.className = "rs-hud-pill-btn";
    restartBtn.setAttribute("data-pm-action", "restart");
    restartBtn.setAttribute("data-pressmake-restart", "true");
    restartBtn.addEventListener("click", () => {
      this.openPanel(null);
      this.callbacks.onRestartMatch?.();
    });
    this.restartBtn = restartBtn;

    const pauseBtn = document.createElement("button");
    pauseBtn.type = "button";
    pauseBtn.className = "rs-hud-pill-btn";
    pauseBtn.addEventListener("click", () => {
      this.openPanel(this.getActivePanel() === "pause" ? null : "pause");
    });
    this.pauseBtn = pauseBtn;

    actionStrip.append(scoreboardBtn, muteBtn, guideBtn, restartBtn, pauseBtn);
    topRightBar.append(kdaPlaque, actionStrip, audioPopover);

    const killFeedEl = document.createElement("div");
    killFeedEl.className = "rs-kill-feed";
    this.killFeedEl = killFeedEl;

    topRight.append(topRightBar, killFeedEl);

    // ---- CENTER TOAST STACK ----
    const toastStackEl = document.createElement("div");
    toastStackEl.className = "rs-toast-stack";
    this.toastStackEl = toastStackEl;

    // ---- BOTTOM-LEFT: Virtual Joystick Mount ----
    const joystickMount = document.createElement("div");
    joystickMount.className = "rs-hud-bottom-left";
    this.joystick = createVirtualJoystick({
      zoneEl: joystickMount,
      getBasis: () =>
        this.callbacks.getGroundBasis?.() ?? sampleScreenGroundBasis(null, null),
      onMoveVector: (vx, vz) => {
        this.callbacks.onCommand?.({ type: "set_move_vector", vx, vz });
      },
      onRelease: () => {
        this.callbacks.onCommand?.({ type: "clear_move_vector" });
      },
    });

    // ---- BOTTOM-CENTER: Compact Champion Status Bar ----
    const bottomCenter = document.createElement("div");
    bottomCenter.className = "rs-hud-bottom-center";

    // Channel / Respawn banner above status bar
    const channelBarEl = document.createElement("div");
    channelBarEl.className = "rs-channel-bar is-hidden";
    const channelFillEl = document.createElement("div");
    channelFillEl.className = "rs-channel-fill";
    const channelTextEl = document.createElement("span");
    channelTextEl.className = "rs-channel-text";
    channelBarEl.append(channelFillEl, channelTextEl);
    this.channelBarEl = channelBarEl;
    this.channelFillEl = channelFillEl;
    this.channelTextEl = channelTextEl;

    const statusBar = document.createElement("div");
    statusBar.className = "rs-status-bar";

    const portraitWrap = document.createElement("div");
    portraitWrap.className = "rs-status-portrait-wrap";
    const statusPortraitEl = document.createElement("div");
    statusPortraitEl.className = "rs-status-portrait";
    this.statusPortraitEl = statusPortraitEl;
    const statusLevelEl = document.createElement("span");
    statusLevelEl.className = "rs-status-level";
    statusLevelEl.textContent = "1";
    this.statusLevelEl = statusLevelEl;
    portraitWrap.append(statusPortraitEl, statusLevelEl);

    const barsWrap = document.createElement("div");
    barsWrap.className = "rs-status-bars";

    const hpTrack = document.createElement("div");
    hpTrack.className = "rs-bar-track rs-bar-track--hp";
    const hpFillEl = document.createElement("div");
    hpFillEl.className = "rs-bar-fill rs-bar-fill--hp";
    const shieldFillEl = document.createElement("div");
    shieldFillEl.className = "rs-bar-fill rs-bar-fill--shield";
    const hpTextEl = document.createElement("span");
    hpTextEl.className = "rs-bar-text";
    hpTrack.append(hpFillEl, shieldFillEl, hpTextEl);
    this.hpFillEl = hpFillEl;
    this.shieldFillEl = shieldFillEl;
    this.hpTextEl = hpTextEl;

    const mpTrack = document.createElement("div");
    mpTrack.className = "rs-bar-track rs-bar-track--mp";
    const mpFillEl = document.createElement("div");
    mpFillEl.className = "rs-bar-fill rs-bar-fill--mp";
    const mpTextEl = document.createElement("span");
    mpTextEl.className = "rs-bar-text";
    mpTrack.append(mpFillEl, mpTextEl);
    this.mpFillEl = mpFillEl;
    this.mpTextEl = mpTextEl;

    const xpTrack = document.createElement("div");
    xpTrack.className = "rs-bar-track rs-bar-track--xp";
    const xpFillEl = document.createElement("div");
    xpFillEl.className = "rs-bar-fill rs-bar-fill--xp";
    xpTrack.appendChild(xpFillEl);
    this.xpFillEl = xpFillEl;

    barsWrap.append(hpTrack, mpTrack, xpTrack);

    // Mini 6-slot items + utility chips row
    const statusRight = document.createElement("div");
    statusRight.className = "rs-status-right";

    const miniItemsEl = document.createElement("div");
    miniItemsEl.className = "rs-status-items";
    this.miniItemsEl = miniItemsEl;

    const statusChips = document.createElement("div");
    statusChips.className = "rs-status-chips";

    const talentReadyBtn = document.createElement("button");
    talentReadyBtn.type = "button";
    talentReadyBtn.className = "rs-talent-alert-btn is-hidden";
    talentReadyBtn.addEventListener("click", () => this.openPanel("growth"));
    this.talentReadyBtn = talentReadyBtn;

    const buybackBtn = document.createElement("button");
    buybackBtn.type = "button";
    buybackBtn.className = "rs-buyback-btn is-hidden";
    buybackBtn.addEventListener("click", () => {
      this.callbacks.onCommand?.({ type: "buyback" });
    });
    this.buybackBtn = buybackBtn;

    const lockChipBtn = document.createElement("button");
    lockChipBtn.type = "button";
    lockChipBtn.className = "rs-lock-chip";
    lockChipBtn.addEventListener("click", () => {
      const prioOrder = ["nearest", "lowest_hp", "lowest_pct"] as const;
      const curPrio = this.lastSnapshot?.targetPriority ?? "nearest";
      const nextPrio = prioOrder[(prioOrder.indexOf(curPrio) + 1) % prioOrder.length] ?? "nearest";
      this.callbacks.onCommand?.({ type: "set_target_priority", strategy: nextPrio });
    });
    this.lockChipBtn = lockChipBtn;

    statusChips.append(talentReadyBtn, buybackBtn, lockChipBtn);
    statusRight.append(miniItemsEl, statusChips);

    statusBar.append(portraitWrap, barsWrap, statusRight);
    bottomCenter.append(channelBarEl, statusBar);

    // ---- BOTTOM-RIGHT: Dual-Thumb Skill Wheel Mount ----
    const wheelMount = document.createElement("div");
    wheelMount.className = "rs-hud-bottom-right";
    this.skillWheel = createSkillWheel({
      containerEl: wheelMount,
      locale: this.locale,
      getSnapshot: () => this.lastSnapshot,
      getUnits: () => this.callbacks.getUnits?.() ?? this.fallbackUnitsFromHud(),
      getBasis: () =>
        this.callbacks.getGroundBasis?.() ?? sampleScreenGroundBasis(null, null),
      onCommand: (cmd) => this.callbacks.onCommand?.(cmd),
      onAimPreviewChange: (preview) => this.callbacks.onAimPreviewChange?.(preview),
      onToast: (msg, tone) => this.showToast(msg, tone),
    });

    // ---- OVERLAYS HOST ----
    const overlayHost = document.createElement("div");
    overlayHost.className = "rs-overlay-host";
    this.overlays = new RunespireOverlays(overlayHost, this.locale, {
      onCommand: (cmd) => this.callbacks.onCommand?.(cmd),
      onClose: () => {},
      ...(this.callbacks.onPlayAgain ? { onPlayAgain: this.callbacks.onPlayAgain } : {}),
      ...(this.callbacks.onBackToLobby ? { onBackToLobby: this.callbacks.onBackToLobby } : {}),
      ...(this.callbacks.onRestartMatch ? { onRestartMatch: this.callbacks.onRestartMatch } : {}),
      ...(this.callbacks.onToggleSmartCast ? { onToggleSmartCast: this.callbacks.onToggleSmartCast } : {}),
    });

    hud.append(
      topLeft,
      topCenter,
      topRight,
      toastStackEl,
      joystickMount,
      bottomCenter,
      wheelMount,
      overlayHost,
    );
    rootEl.appendChild(hud);

    this.applyLocaleStrings();
    this.syncAudioPopoverState();

    this.outsideAudioClickHandler = (ev: PointerEvent) => {
      if (!this.audioPopoverOpen) return;
      const target = ev.target as Node | null;
      if (
        target &&
        (this.audioPopoverEl?.contains(target) || this.muteBtn?.contains(target))
      ) {
        return;
      }
      this.setAudioPopoverOpen(false);
    };
    this.audioKeydownHandler = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && this.audioPopoverOpen) {
        this.setAudioPopoverOpen(false);
      }
    };
    window.addEventListener("pointerdown", this.outsideAudioClickHandler, true);
    window.addEventListener("keydown", this.audioKeydownHandler, true);

    this.unsubscribeLocale = subscribeLocaleChange((nextLocale) => {
      this.setLocale(nextLocale);
    });
  }

  public getVirtualJoystick(): VirtualJoystick | null {
    return this.joystick;
  }

  public getSkillWheel(): SkillWheel | null {
    return this.skillWheel;
  }

  public getMinimapCanvas(): HTMLCanvasElement | null {
    return this.minimapCanvas;
  }

  public setLocale(locale: Locale): void {
    if (this.locale === locale) return;
    this.locale = locale;
    this.lastQuickBuySig = "";
    this.lastKillFeedSig = "";
    this.applyLocaleStrings();
    this.skillWheel?.setLocale(locale);
    this.overlays?.setLocale(locale);
    if (this.lastSnapshot) {
      this.update(this.lastSnapshot, null);
    }
  }

  public update(snapshot: HudSnapshot, aimPreview: ActiveAimPreview | null): void {
    if (this.toastsPaused) return;
    this.lastSnapshot = snapshot;
    const ui = getUiStrings(this.locale);
    const player = snapshot.player;
    const heroDef = HEROES[player.heroIndex] ?? HEROES[0]!;

    // Score crest
    if (this.scoreAzureEl) this.scoreAzureEl.textContent = String(snapshot.scores[0]);
    if (this.scoreVermilionEl) this.scoreVermilionEl.textContent = String(snapshot.scores[1]);
    if (this.clockEl) this.clockEl.textContent = formatMatchClock(snapshot.timeSec);
    if (this.phaseEl) {
      this.phaseEl.textContent = snapshot.duskFactor >= 0.45 ? ui.hud.duskLabel : ui.hud.daytimeLabel;
    }
    if (this.bossEl) {
      if (snapshot.bossAlive) {
        this.bossEl.classList.remove("is-hidden");
        this.bossEl.classList.add("is-alive");
        this.bossEl.textContent = ui.hud.bossAlive;
      } else if (snapshot.bossRespawnInSec > 0 && snapshot.bossRespawnInSec < 90) {
        this.bossEl.classList.remove("is-hidden", "is-alive");
        this.bossEl.textContent = `${ui.hud.bossRespawning} ${Math.ceil(snapshot.bossRespawnInSec)}${pickText("秒", "s", this.locale)}`;
      } else {
        this.bossEl.classList.add("is-hidden");
      }
    }

    // Top-right K/D/A & CS
    if (this.kdaValueEl) {
      this.kdaValueEl.textContent = `${player.kills} / ${player.deaths} / ${player.assists}`;
    }
    if (this.csValueEl) {
      this.csValueEl.textContent = `${pickText("补刀", "CS", this.locale)} ${player.cs}`;
    }

    // Armory gold pill
    if (this.shopGoldEl) {
      this.shopGoldEl.textContent = formatGold(player.gold, this.locale);
    }

    // Quick-buy plaques
    this.updateQuickBuy(heroDef, player.itemIds, player.gold);

    // Kill feed
    this.updateKillFeed(snapshot);

    // Champion status bar
    if (this.lastHeroId !== heroDef.id && this.statusPortraitEl) {
      this.lastHeroId = heroDef.id;
      applyAtlasStyle(this.statusPortraitEl, getHeroPortraitStyle(heroDef));
    }
    if (this.statusLevelEl) {
      this.statusLevelEl.textContent = String(player.level);
    }

    const hpPct = Math.min(100, Math.max(0, (player.hp / Math.max(1, player.maxHp)) * 100));
    const shieldPct = Math.min(100, Math.max(0, (player.shield / Math.max(1, player.maxHp)) * 100));
    if (this.hpFillEl) this.hpFillEl.style.width = `${hpPct.toFixed(1)}%`;
    if (this.shieldFillEl) this.shieldFillEl.style.width = `${shieldPct.toFixed(1)}%`;
    if (this.hpTextEl) {
      const shTxt = player.shield > 1 ? ` +${Math.round(player.shield)}` : "";
      this.hpTextEl.textContent = `${Math.round(player.hp)} / ${Math.round(player.maxHp)}${shTxt}`;
    }

    const mpPct = Math.min(100, Math.max(0, (player.mp / Math.max(1, player.maxMp)) * 100));
    if (this.mpFillEl) this.mpFillEl.style.width = `${mpPct.toFixed(1)}%`;
    if (this.mpTextEl) {
      this.mpTextEl.textContent = `${Math.round(player.mp)} / ${Math.round(player.maxMp)}`;
    }

    const xpPct = Math.min(100, Math.max(0, (player.xp / Math.max(1, player.nextXp)) * 100));
    if (this.xpFillEl) this.xpFillEl.style.width = `${xpPct.toFixed(1)}%`;

    // Mini 6-slot items (active relics directly clickable with per-slot cooldown overlay!)
    this.updateMiniItems(player.itemIds, player.itemCooldowns);

    // Talent ready badge (check if any unlocked tier 10/15/20/25 is unchosen)
    const hasPendingTalent = heroDef.talents.some(
      (tier) => player.level >= tier.unlockLevel && player.talents[tier.tierIndex] === -1,
    );
    if (this.talentReadyBtn) {
      this.talentReadyBtn.classList.toggle("is-hidden", !hasPendingTalent && player.trainingPoints <= 0);
      this.talentReadyBtn.title = hasPendingTalent
        ? `${ui.hud.growthButton} · ${ui.growth.talentReadyBadge}`
        : `${ui.growth.trainStats} (${player.trainingPoints})`;
      this.talentReadyBtn.textContent = hasPendingTalent
        ? pickText("天赋可选", "Talents!", this.locale)
        : pickText(`修炼(${player.trainingPoints})`, `Train(${player.trainingPoints})`, this.locale);
    }

    // Buyback button when dead
    if (this.buybackBtn) {
      const showBuyback = player.dead && player.respawnRemainingSec > 1;
      const canBuyback =
        showBuyback && player.buybackCooldownSec <= 0.05 && player.gold >= player.buybackCost;
      this.buybackBtn.classList.toggle("is-hidden", !showBuyback);
      this.buybackBtn.disabled = !canBuyback;
      this.buybackBtn.textContent =
        player.buybackCooldownSec > 0.05
          ? `${ui.hud.buybackCooldown} (${Math.ceil(player.buybackCooldownSec)}${pickText("秒", "s", this.locale)})`
          : `${ui.hud.buybackButton} ${formatGold(player.buybackCost, this.locale)}`;
    }

    // Target priority chip
    if (this.lockChipBtn) {
      this.lockChipBtn.textContent = ui.targetPriorities[snapshot.targetPriority];
    }

    // Respawn / Recall channel progress bar
    if (this.channelBarEl && this.channelFillEl && this.channelTextEl) {
      if (player.dead && player.respawnRemainingSec > 0.05) {
        this.channelBarEl.classList.remove("is-hidden");
        this.channelBarEl.classList.add("is-respawn");
        this.channelFillEl.style.width = "100%";
        this.channelTextEl.textContent = ui.hud.respawnIn(player.respawnRemainingSec);
      } else if (player.recallRemainingSec > 0.05) {
        this.channelBarEl.classList.remove("is-hidden", "is-respawn");
        const pct = Math.min(100, Math.max(0, ((3 - player.recallRemainingSec) / 3) * 100));
        this.channelFillEl.style.width = `${pct.toFixed(1)}%`;
        this.channelTextEl.textContent = ui.hud.recallChanneling(player.recallRemainingSec.toFixed(1));
      } else {
        this.channelBarEl.classList.add("is-hidden");
      }
    }

    // Minimap live canvas render
    this.drawMinimap(snapshot);

    // Skill Wheel & Overlays sync
    this.skillWheel?.update(snapshot, aimPreview);
    this.overlays?.update(snapshot);
  }

  public setPaused(paused: boolean): void {
    const next = Boolean(paused);
    if (this.toastsPaused === next) return;
    this.toastsPaused = next;
    const now = performance.now();
    for (const entry of this.activeToasts) {
      if (next) {
        if (entry.timerId !== null) {
          window.clearTimeout(entry.timerId);
          entry.timerId = null;
          entry.remainingMs = Math.max(0, entry.remainingMs - (now - entry.startedAtMs));
        }
      } else {
        this.scheduleToastStep(entry);
      }
    }
  }

  private scheduleToastStep(entry: {
    item: HTMLDivElement;
    phase: "show" | "leave";
    remainingMs: number;
    startedAtMs: number;
    timerId: number | null;
  }): void {
    if (this.toastsPaused) return;
    entry.startedAtMs = performance.now();
    entry.timerId = window.setTimeout(() => {
      entry.timerId = null;
      if (this.toastsPaused) return;
      if (entry.phase === "show") {
        entry.item.classList.add("is-leaving");
        entry.phase = "leave";
        entry.remainingMs = 220;
        this.scheduleToastStep(entry);
      } else {
        entry.item.remove();
        this.activeToasts.delete(entry);
      }
    }, Math.max(0, entry.remainingMs));
  }

  public showToast(message: string, tone: ToastTone = "info"): void {
    if (!this.toastStackEl) return;
    const item = document.createElement("div");
    item.className = `rs-toast rs-toast--${tone}`;
    item.textContent = message;
    this.toastStackEl.appendChild(item);

    while (this.toastStackEl.children.length > 3) {
      const oldest = this.toastStackEl.firstElementChild;
      if (oldest) {
        for (const entry of this.activeToasts) {
          if (entry.item === oldest) {
            if (entry.timerId !== null) window.clearTimeout(entry.timerId);
            this.activeToasts.delete(entry);
            break;
          }
        }
        oldest.remove();
      }
    }

    const entry = {
      item,
      phase: "show" as const,
      remainingMs: 2400,
      startedAtMs: performance.now(),
      timerId: null as number | null,
    };
    this.activeToasts.add(entry);
    this.scheduleToastStep(entry);
  }

  public clearToasts(): void {
    for (const entry of this.activeToasts) {
      if (entry.timerId !== null) window.clearTimeout(entry.timerId);
    }
    this.activeToasts.clear();
    if (this.toastStackEl) {
      this.toastStackEl.innerHTML = "";
    }
  }

  public openPanel(panel: OverlayPanelId): void {
    if (panel !== null) {
      this.setAudioPopoverOpen(false);
    }
    this.overlays?.openPanel(panel);
    if (panel === "pause") this.callbacks.onPause?.();
  }

  public setAudioPopoverOpen(open: boolean): void {
    this.audioPopoverOpen = Boolean(open);
    if (this.audioPopoverEl) {
      this.audioPopoverEl.classList.toggle("is-hidden", !this.audioPopoverOpen);
      this.audioPopoverEl.dataset.audioPopover = this.audioPopoverOpen ? "open" : "closed";
    }
    if (this.muteBtn) {
      this.muteBtn.classList.toggle("is-popover-open", this.audioPopoverOpen);
      this.muteBtn.setAttribute("aria-expanded", this.audioPopoverOpen ? "true" : "false");
    }
    if (this.audioPopoverOpen) {
      this.syncAudioPopoverState();
    }
  }

  public syncAudioSettings(settings?: AudioMixerSettings): void {
    const cur = settings ?? this.callbacks.getAudioSettings?.();
    if (cur) {
      this.muted =
        cur.masterMuted || (!cur.sfxEnabled && !cur.bgmEnabled && !cur.voiceEnabled);
    }
    this.updateMuteLabel();
    this.syncAudioPopoverState(cur);
  }

  public getActivePanel(): OverlayPanelId {
    return this.overlays?.getActivePanel() ?? null;
  }

  public resetMatchState(): void {
    this.minimapRenderer.resetFogCache();
  }

  public dispose(): void {
    this.clearToasts();
    if (this.outsideAudioClickHandler) {
      window.removeEventListener("pointerdown", this.outsideAudioClickHandler, true);
      this.outsideAudioClickHandler = null;
    }
    if (this.audioKeydownHandler) {
      window.removeEventListener("keydown", this.audioKeydownHandler, true);
      this.audioKeydownHandler = null;
    }
    this.audioPopoverOpen = false;
    this.audioPopoverEl = null;
    this.audioPopoverTitleEl = null;
    this.audioBusRows = {};
    if (this.unsubscribeLocale) {
      this.unsubscribeLocale();
      this.unsubscribeLocale = null;
    }
    this.joystick?.destroy();
    this.joystick = null;
    this.skillWheel?.destroy();
    this.skillWheel = null;
    this.overlays?.destroy();
    this.overlays = null;
    if (this.hudEl && this.hudEl.parentElement) {
      this.hudEl.parentElement.removeChild(this.hudEl);
    }
    this.hudEl = null;
    this.minimapCanvas = null;
    this.recenterBtn = null;
    this.minimapRenderer.resetFogCache();
  }

  public destroy(): void {
    this.dispose();
  }

  private fallbackUnitsFromHud(): readonly UnitEntity[] {
    if (!this.lastSnapshot) return [];
    return [
      ...this.lastSnapshot.heroes,
      ...this.lastSnapshot.towers,
      ...this.lastSnapshot.cores,
    ];
  }

  private applyLocaleStrings(): void {
    const ui = getUiStrings(this.locale);
    if (typeof document !== "undefined") {
      document.documentElement.lang = this.locale;
      document.title = ui.meta.docTitle;
    }
    if (this.shopLabelEl) this.shopLabelEl.textContent = ui.hud.shopButton;
    if (this.scoreboardBtn) this.scoreboardBtn.textContent = ui.hud.scoreboardButton;
    if (this.guideBtn) this.guideBtn.textContent = ui.hud.guideButton;
    if (this.restartBtn) this.restartBtn.textContent = this.locale === "zh-CN" ? "重开" : "Restart";
    if (this.pauseBtn) this.pauseBtn.textContent = ui.hud.pauseButton;
    if (this.recenterBtn) {
      this.recenterBtn.title = pickText("视角回中 (C)", "Center Camera (C)", this.locale);
      this.recenterBtn.setAttribute(
        "aria-label",
        pickText("视角回中", "Center Camera", this.locale),
      );
    }
    this.updateMuteLabel();
    this.syncAudioPopoverState();
  }

  private buildAudioPopover(): HTMLDivElement {
    const pop = document.createElement("div");
    pop.id = "rs-audio-popover";
    pop.className = "rs-audio-popover is-hidden";
    pop.setAttribute("role", "dialog");
    pop.dataset.audioPopover = "closed";
    pop.addEventListener("pointerdown", (ev) => {
      ev.stopPropagation();
    });
    pop.addEventListener("click", (ev) => {
      ev.stopPropagation();
    });

    const header = document.createElement("div");
    header.className = "rs-audio-popover-head";
    const titleEl = document.createElement("span");
    titleEl.className = "rs-audio-popover-title";
    this.audioPopoverTitleEl = titleEl;
    header.appendChild(titleEl);
    pop.appendChild(header);

    const buses: readonly AudioBusKind[] = ["sfx", "bgm", "voice"];
    for (const bus of buses) {
      const row = document.createElement("div");
      row.className = "rs-audio-bus-row";
      row.dataset.audioBus = bus;

      const topLine = document.createElement("div");
      topLine.className = "rs-audio-bus-top";

      const labelEl = document.createElement("span");
      labelEl.className = "rs-audio-bus-label";

      const toggleBtn = document.createElement("button");
      toggleBtn.type = "button";
      toggleBtn.className = "rs-audio-bus-toggle";
      toggleBtn.dataset.audioToggle = bus;
      toggleBtn.addEventListener("click", () => {
        const cur = this.getResolvedAudioSettings();
        const curEnabled =
          bus === "sfx" ? cur.sfxEnabled : bus === "bgm" ? cur.bgmEnabled : cur.voiceEnabled;
        const nextEnabled = cur.masterMuted ? true : !curEnabled;
        if (this.callbacks.onSetAudioBusEnabled) {
          this.callbacks.onSetAudioBusEnabled(bus, nextEnabled);
        } else {
          this.muted = !nextEnabled;
          this.callbacks.onToggleMute?.(this.muted);
        }
        this.syncAudioSettings();
        if (nextEnabled) {
          this.callbacks.onUiClick?.();
        }
      });

      topLine.append(labelEl, toggleBtn);

      const sliderLine = document.createElement("div");
      sliderLine.className = "rs-audio-bus-slider-row";

      const sliderEl = document.createElement("input");
      sliderEl.type = "range";
      sliderEl.min = "0";
      sliderEl.max = "100";
      sliderEl.step = "5";
      sliderEl.className = "rs-audio-bus-slider";
      sliderEl.dataset.audioSlider = bus;
      sliderEl.addEventListener("input", () => {
        const pct = Number(sliderEl.value);
        const vol = Math.max(0, Math.min(1, pct / 100));
        this.callbacks.onSetAudioBusVolume?.(bus, vol);
        if (vol > 0) {
          const cur = this.getResolvedAudioSettings();
          const curEnabled =
            bus === "sfx" ? cur.sfxEnabled : bus === "bgm" ? cur.bgmEnabled : cur.voiceEnabled;
          if (!curEnabled || cur.masterMuted) {
            this.callbacks.onSetAudioBusEnabled?.(bus, true);
          }
        }
        this.syncAudioSettings();
      });

      const pctEl = document.createElement("span");
      pctEl.className = "rs-audio-bus-pct";
      pctEl.textContent = "85%";

      sliderLine.append(sliderEl, pctEl);
      row.append(topLine, sliderLine);
      pop.appendChild(row);

      this.audioBusRows[bus] = { labelEl, toggleBtn, sliderEl, pctEl };
    }

    return pop;
  }

  private getResolvedAudioSettings(): AudioMixerSettings {
    return (
      this.callbacks.getAudioSettings?.() ?? {
        sfxEnabled: !this.muted,
        bgmEnabled: !this.muted,
        voiceEnabled: !this.muted,
        sfxVolume: 0.88,
        bgmVolume: 0.56,
        voiceVolume: 0.96,
        masterMuted: this.muted,
      }
    );
  }

  private syncAudioPopoverState(explicit?: AudioMixerSettings): void {
    const ui = getUiStrings(this.locale);
    const s = explicit ?? this.getResolvedAudioSettings();
    if (this.audioPopoverTitleEl) {
      this.audioPopoverTitleEl.textContent = ui.hud.audioPopoverTitle;
    }
    const labelMap: Record<AudioBusKind, string> = {
      sfx: ui.hud.audioSfxLabel,
      bgm: ui.hud.audioBgmLabel,
      voice: ui.hud.audioVoiceLabel,
    };
    const buses: readonly AudioBusKind[] = ["sfx", "bgm", "voice"];
    for (const bus of buses) {
      const refs = this.audioBusRows[bus];
      if (!refs) continue;
      const enabled =
        !s.masterMuted &&
        (bus === "sfx" ? s.sfxEnabled : bus === "bgm" ? s.bgmEnabled : s.voiceEnabled);
      const vol = bus === "sfx" ? s.sfxVolume : bus === "bgm" ? s.bgmVolume : s.voiceVolume;
      const pct = Math.round(Math.max(0, Math.min(1, vol)) * 100);
      refs.labelEl.textContent = labelMap[bus];
      refs.toggleBtn.textContent = enabled ? ui.hud.audioOnLabel : ui.hud.audioOffLabel;
      refs.toggleBtn.classList.toggle("is-active", enabled);
      refs.toggleBtn.setAttribute("aria-pressed", enabled ? "true" : "false");
      refs.sliderEl.value = String(pct);
      refs.sliderEl.disabled = !enabled;
      refs.sliderEl.setAttribute("aria-label", labelMap[bus]);
      refs.pctEl.textContent = `${pct}%`;
      refs.pctEl.classList.toggle("is-dim", !enabled);
    }
  }

  private updateMuteLabel(): void {
    if (!this.muteBtn) return;
    const ui = getUiStrings(this.locale);
    this.muteBtn.classList.toggle("is-muted", this.muted);
    this.muteBtn.textContent = this.muted ? ui.hud.audioMutedButton : ui.hud.audioButton;
  }

  private updateQuickBuy(
    heroDef: (typeof HEROES)[number],
    inventoryIds: readonly string[],
    gold: number,
  ): void {
    if (!this.quickBuyWrap) return;
    const candidates: readonly QuickBuyCandidate[] = computeQuickBuyCandidates(
      heroDef,
      inventoryIds,
      gold,
      2,
    );
    const sig = `${this.locale}:${candidates.map((c) => `${c.item.id}:${c.craftCost}:${c.affordable ? 1 : 0}`).join("|")}`;
    if (sig === this.lastQuickBuySig) return;
    this.lastQuickBuySig = sig;

    this.quickBuyWrap.innerHTML = "";
    for (const c of candidates) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `rs-quickbuy-plaque${c.affordable ? " is-affordable" : ""}`;
      btn.disabled = !c.affordable;
      btn.title = pickText(c.item.nameZh, c.item.nameEn, this.locale);

      const icon = document.createElement("span");
      icon.className = "rs-quickbuy-icon";
      applyAtlasStyle(icon, getItemDefStyle(c.item));

      const meta = document.createElement("span");
      meta.className = "rs-quickbuy-meta";
      const name = document.createElement("span");
      name.className = "rs-quickbuy-name";
      name.textContent = pickText(c.item.nameZh, c.item.nameEn, this.locale);
      const cost = document.createElement("strong");
      cost.className = "rs-quickbuy-cost";
      cost.textContent = formatGold(c.craftCost, this.locale);
      meta.append(name, cost);

      btn.append(icon, meta);
      btn.addEventListener("click", () => {
        if (c.affordable) {
          this.callbacks.onCommand?.({ type: "buy_item", itemId: c.item.id });
        }
      });
      this.quickBuyWrap.appendChild(btn);
    }
  }

  private updateMiniItems(
    itemIds: readonly string[],
    itemCooldowns: readonly number[],
  ): void {
    if (!this.miniItemsEl) return;
    const sig = itemIds.join(",");
    const needsRebuild =
      sig !== this.lastMiniItemsSig || this.miniItemsEl.childElementCount !== MAX_INVENTORY_SLOTS;

    if (needsRebuild) {
      this.lastMiniItemsSig = sig;
      this.miniItemsEl.innerHTML = "";
      for (let i = 0; i < MAX_INVENTORY_SLOTS; i++) {
        const id = itemIds[i];
        const def = id ? ITEMS_BY_ID.get(id) : undefined;
        const hasActive = Boolean(def?.active);
        const slotIdx = i;
        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = `rs-mini-item${def ? " is-filled" : ""}${hasActive ? " is-active-relic" : ""}`;
        cell.dataset.invSlot = String(slotIdx);
        if (def) {
          applyAtlasStyle(cell, getItemDefStyle(def));
          const name = pickText(def.nameZh, def.nameEn, this.locale);
          cell.title = def.active
            ? `${name} — ${pickText(def.active.titleZh, def.active.titleEn, this.locale)}`
            : name;
        }
        const cdMask = document.createElement("span");
        cdMask.className = "rs-mini-item-cd";
        cell.appendChild(cdMask);

        cell.addEventListener("pointerdown", (ev) => {
          ev.stopPropagation();
        });
        cell.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (hasActive) {
            this.callbacks.onCommand?.({ type: "use_active_item", invSlot: slotIdx });
          } else {
            this.openPanel("shop");
          }
        });
        this.miniItemsEl.appendChild(cell);
      }
    }

    // Live cooldown updates on all 6 slots without DOM thrashing
    for (let i = 0; i < MAX_INVENTORY_SLOTS; i++) {
      const cell = this.miniItemsEl.children[i] as HTMLElement | undefined;
      if (!cell) continue;
      const cd = itemCooldowns[i] ?? 0;
      const cdMask = cell.firstElementChild as HTMLElement | null;
      const onCd = cd > 0.05;
      cell.classList.toggle("is-on-cd", onCd);
      if (cdMask) {
        cdMask.textContent = onCd ? `${Math.ceil(cd)}` : "";
      }
    }
  }

  private updateKillFeed(snapshot: HudSnapshot): void {
    if (!this.killFeedEl) return;
    const recent = snapshot.killFeed.slice(-3);
    const sig = `${this.locale}:${recent.map((e) => e.id).join(",")}`;
    if (sig === this.lastKillFeedSig) return;
    this.lastKillFeedSig = sig;

    this.killFeedEl.innerHTML = "";
    for (const ev of recent) {
      const pill = document.createElement("div");
      pill.className = `rs-kill-pill is-${ev.killerTeam}`;
      pill.textContent =
        this.locale === "zh-CN"
          ? ev.summaryZh
          : (ev.summaryEn ?? `${ev.killerNameEn ?? ev.killerNameZh} -> ${ev.victimNameEn ?? ev.victimNameZh}`);
      this.killFeedEl.appendChild(pill);
    }
  }

  private drawMinimap(snapshot: HudSnapshot): void {
    const canvas = this.minimapCanvas;
    if (!canvas) return;
    this.minimapRenderer.render(canvas, {
      snapshot,
      renderSnapshot: this.callbacks.getMinimapRenderSnapshot?.() ?? null,
      fogGrid: this.callbacks.getFogOfWarGrid?.() ?? null,
      exploredGrid: this.callbacks.getExploredFogGrid?.() ?? null,
      cameraBounds: this.callbacks.getCameraWorldBounds?.() ?? null,
      locale: this.locale,
    });
  }
}

export function createRunespireHudView(
  callbacks?: HudViewCallbacks,
): RunespireHudView {
  return new RunespireHudView(callbacks);
}
