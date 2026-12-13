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
import { BOSS_PIT, LANE_PATHS, MAP_TOPOLOGY } from "../data/map-topology.ts";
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
import { type OverlayPanelId, RunespireOverlays } from "./overlays.ts";

export interface HudViewCallbacks {
  readonly onCommand?: (cmd: SimCommand) => void;
  readonly onAimPreviewChange?: (preview: ActiveAimPreview | null) => void;
  readonly onPlayAgain?: () => void;
  readonly onBackToLobby?: () => void;
  readonly onRestartMatch?: () => void;
  readonly onToggleMute?: (muted: boolean) => void;
  readonly onToggleSmartCast?: (enabled: boolean) => void;
  readonly onRecenterCamera?: () => void;
  readonly getGroundBasis?: () => ScreenGroundBasis;
  readonly getUnits?: () => readonly UnitEntity[];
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

  private joystick: VirtualJoystick | null = null;
  private skillWheel: SkillWheel | null = null;
  private overlays: RunespireOverlays | null = null;

  // Key DOM refs
  private minimapCanvas: HTMLCanvasElement | null = null;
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

    const minimapFrame = document.createElement("div");
    minimapFrame.className = "rs-minimap-frame";
    const minimapCanvas = document.createElement("canvas");
    minimapCanvas.className = "rs-minimap-canvas";
    minimapCanvas.width = 240;
    minimapCanvas.height = 240;
    this.minimapCanvas = minimapCanvas;

    const recenterBtn = document.createElement("button");
    recenterBtn.type = "button";
    recenterBtn.className = "rs-minimap-recenter";
    applyAtlasStyle(recenterBtn, getUtilityAtlasStyle("camera_center"));
    recenterBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.callbacks.onRecenterCamera?.();
    });
    minimapFrame.append(minimapCanvas, recenterBtn);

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

    topLeft.append(minimapFrame, quickBuyWrap, shopBtn);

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
    muteBtn.type = "button";
    muteBtn.className = "rs-hud-pill-btn";
    muteBtn.addEventListener("click", () => {
      this.muted = !this.muted;
      this.updateMuteLabel();
      this.callbacks.onToggleMute?.(this.muted);
    });
    this.muteBtn = muteBtn;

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
    topRightBar.append(kdaPlaque, actionStrip);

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
      this.talentReadyBtn.textContent = hasPendingTalent
        ? `${ui.hud.growthButton} · ${ui.growth.talentReadyBadge}`
        : `${ui.growth.trainStats} (${player.trainingPoints})`;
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

  public showToast(message: string, tone: ToastTone = "info"): void {
    if (!this.toastStackEl) return;
    const item = document.createElement("div");
    item.className = `rs-toast rs-toast--${tone}`;
    item.textContent = message;
    this.toastStackEl.appendChild(item);

    while (this.toastStackEl.children.length > 3) {
      this.toastStackEl.firstElementChild?.remove();
    }

    window.setTimeout(() => {
      item.classList.add("is-leaving");
      window.setTimeout(() => item.remove(), 220);
    }, 2400);
  }

  public clearToasts(): void {
    if (this.toastStackEl) {
      this.toastStackEl.innerHTML = "";
    }
  }

  public openPanel(panel: OverlayPanelId): void {
    this.overlays?.openPanel(panel);
  }

  public getActivePanel(): OverlayPanelId {
    return this.overlays?.getActivePanel() ?? null;
  }

  public dispose(): void {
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
    this.updateMuteLabel();
  }

  private updateMuteLabel(): void {
    if (!this.muteBtn) return;
    this.muteBtn.classList.toggle("is-muted", this.muted);
    this.muteBtn.textContent = this.muted
      ? pickText("已静音", "Muted", this.locale)
      : pickText("音效", "Audio", this.locale);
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
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    const extent = MAP_TOPOLOGY.worldHalfExtent;
    const toX = (wx: number): number => ((wx + extent) / (extent * 2)) * w;
    const toY = (wz: number): number => ((wz + extent) / (extent * 2)) * h;

    // Obsidian emerald highland ground
    ctx.fillStyle = "#18241E";
    ctx.fillRect(0, 0, w, h);

    // Subtle forest canopy shading
    ctx.fillStyle = "#213328";
    ctx.fillRect(w * 0.08, h * 0.08, w * 0.84, h * 0.84);

    // Diagonal cerulean valley river (NW to SE across center)
    ctx.strokeStyle = "#225B89";
    ctx.lineWidth = w * 0.08;
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(toX(-36), toY(-36));
    ctx.lineTo(toX(36), toY(36));
    ctx.stroke();

    // 3 sandstone cobble lanes
    ctx.strokeStyle = "#8C7A56";
    ctx.lineWidth = w * 0.042;
    ctx.lineJoin = "round";
    for (const lane of LANE_PATHS) {
      ctx.beginPath();
      lane.waypoints.forEach((pt, idx) => {
        const px = toX(pt.x);
        const py = toY(pt.z);
        if (idx === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      });
      ctx.stroke();
    }

    // Elder Wyrm pit marker
    const bx = toX(BOSS_PIT.position.x);
    const by = toY(BOSS_PIT.position.z);
    ctx.fillStyle = snapshot.bossAlive ? "#E6A845" : "rgba(230, 168, 69, 0.28)";
    ctx.beginPath();
    ctx.arc(bx, by, 5.5, 0, Math.PI * 2);
    ctx.fill();

    // Active river runes
    for (const rune of snapshot.runes) {
      if (!rune.active) continue;
      ctx.fillStyle = rune.color;
      ctx.beginPath();
      ctx.arc(toX(rune.x), toY(rune.z), 3.6, 0, Math.PI * 2);
      ctx.fill();
    }

    // Towers & Cores
    for (const tower of snapshot.towers) {
      if (tower.dead) continue;
      const tx = toX(tower.x);
      const ty = toY(tower.z);
      ctx.fillStyle = tower.team === "azure" ? "#4FA8E8" : "#DF4D42";
      ctx.fillRect(tx - 3.5, ty - 3.5, 7, 7);
      ctx.strokeStyle = "#12151C";
      ctx.lineWidth = 1;
      ctx.strokeRect(tx - 3.5, ty - 3.5, 7, 7);
    }

    for (const core of snapshot.cores) {
      if (core.dead) continue;
      const cx = toX(core.x);
      const cy = toY(core.z);
      ctx.fillStyle = core.team === "azure" ? "#7AD0FF" : "#FF7A45";
      ctx.beginPath();
      ctx.arc(cx, cy, 6.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#E6A845";
      ctx.lineWidth = 1.6;
      ctx.stroke();
    }

    // Visible heroes
    for (const hero of snapshot.heroes) {
      if (hero.dead) continue;
      if (!hero.isPlayer && hero.team !== snapshot.player.team && !hero.visibleToPlayer) {
        continue;
      }
      const hx = toX(hero.x);
      const hy = toY(hero.z);
      ctx.fillStyle = hero.isPlayer
        ? "#F8E7B4"
        : hero.team === "azure"
          ? "#5AC4FF"
          : "#F0564A";
      ctx.beginPath();
      ctx.arc(hx, hy, hero.isPlayer ? 5.6 : 4.2, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = hero.isPlayer ? "#E6A845" : "#0F1218";
      ctx.lineWidth = hero.isPlayer ? 2 : 1.2;
      ctx.stroke();
    }
  }
}

export function createRunespireHudView(
  callbacks?: HudViewCallbacks,
): RunespireHudView {
  return new RunespireHudView(callbacks);
}
