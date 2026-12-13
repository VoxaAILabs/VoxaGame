/**
 * Runespire Vale (圣符峡谷) — Forged-Iron & Antique-Bronze 9-Slice Overlays
 *
 * Implements all heavy in-match panels without SaaS card slop or Unicode Emoji:
 *  1. 50-Item Runespire Armory (`shop`): category filters, interactive recipe tree,
 *     click-to-buy components, active relic specs, 12s full-refund Undo, 65% Sell, Wards
 *  2. Growth, Builds & Level 10/15/20/25 Dual Talent Selection (`growth`)
 *  3. 5v5 Real-Time Scoreboard Scroll (`scoreboard`)
 *  4. Match Pause (`pause`) & Controls/Tactics Guide (`guide`)
 *  5. Epic Victory / Defeat Result Scroll (auto-shown on `snapshot.winner !== null`)
 */

import { HEROES } from "../data/heroes.ts";
import { ITEMS, ITEMS_BY_ID, MAX_INVENTORY_SLOTS } from "../data/items.ts";
import { WARDS } from "../data/utilities.ts";
import { getUiStrings, pickText } from "../i18n.ts";
import type {
  HeroEntity,
  HudSnapshot,
  ItemCategory,
  ItemDef,
  Locale,
  SimCommand,
  SkillSlotIndex,
  TargetPriorityStrategy,
} from "../types.ts";
import { canLevelUpSkillSlot } from "../input/skill-wheel.ts";
import {
  applyAtlasStyle,
  getHeroPortraitStyle,
  getItemDefStyle,
  getSkillDefStyle,
  getUtilityAtlasStyle,
} from "./atlas-style.ts";
import {
  computeEffectiveItemCost,
  formatGold,
  formatItemStatLines,
  formatMatchClock,
  getUpgradeTargetsForItem,
  hasInventorySpaceForItem,
  isBlockedByBootsLimit,
} from "./item-helpers.ts";

export type OverlayPanelId = "shop" | "growth" | "scoreboard" | "pause" | "guide" | null;

export interface OverlaysCallbacks {
  readonly onCommand: (cmd: SimCommand) => void;
  readonly onClose: () => void;
  readonly onPlayAgain?: () => void;
  readonly onBackToLobby?: () => void;
  readonly onRestartMatch?: () => void;
  readonly onToggleSmartCast?: (enabled: boolean) => void;
}

type ShopFilterTab = "recommended" | ItemCategory | "all" | "wards";

const SHOP_TABS: readonly ShopFilterTab[] = [
  "recommended",
  "all",
  "attack",
  "magic",
  "defense",
  "mobility",
  "sustain",
  "wards",
];

const PRIORITY_MODES: readonly TargetPriorityStrategy[] = [
  "nearest",
  "lowest_hp",
  "lowest_pct",
];

export class RunespireOverlays {
  private readonly hostEl: HTMLElement;
  private readonly backdropEl: HTMLDivElement;
  private readonly callbacks: OverlaysCallbacks;

  private locale: Locale;
  private activePanel: OverlayPanelId = null;
  private shopTab: ShopFilterTab = "recommended";
  private selectedItemId: string = ITEMS[0]!.id;
  private smartCast = true;
  private lastSnapshot: HudSnapshot | null = null;
  private lastRenderSignature = "";
  private resultShownForWinner: string | null = null;
  private shopGoldPillEl: HTMLSpanElement | null = null;

  constructor(
    hostEl: HTMLElement,
    locale: Locale,
    callbacks: OverlaysCallbacks,
  ) {
    this.hostEl = hostEl;
    this.locale = locale;
    this.callbacks = callbacks;

    this.backdropEl = document.createElement("div");
    this.backdropEl.className = "rs-overlay-backdrop is-hidden";
    this.backdropEl.addEventListener("pointerdown", (ev) => {
      if (ev.target === this.backdropEl && !this.isShowingResult()) {
        this.openPanel(null);
      }
    });
    this.hostEl.appendChild(this.backdropEl);
  }

  public setLocale(locale: Locale): void {
    this.locale = locale;
    this.lastRenderSignature = "";
    if (this.lastSnapshot) {
      this.renderNow(this.lastSnapshot);
    }
  }

  public setSmartCastState(enabled: boolean): void {
    this.smartCast = enabled;
    if (this.activePanel === "pause" && this.lastSnapshot) {
      this.lastRenderSignature = "";
      this.renderNow(this.lastSnapshot);
    }
  }

  public openPanel(panel: OverlayPanelId): void {
    this.activePanel = panel;
    this.lastRenderSignature = "";
    if (panel === null && !this.isShowingResult()) {
      this.backdropEl.classList.add("is-hidden");
      this.backdropEl.innerHTML = "";
      this.callbacks.onClose();
      return;
    }
    if (this.lastSnapshot) {
      this.renderNow(this.lastSnapshot);
    }
  }

  public getActivePanel(): OverlayPanelId {
    return this.activePanel;
  }

  public update(snapshot: HudSnapshot): void {
    this.lastSnapshot = snapshot;

    // Auto-present Victory / Defeat result scroll when match ends
    if (snapshot.winner !== null) {
      const resultSig = `result:${this.locale}:${snapshot.winner}:${snapshot.scores.join(":")}`;
      if (this.resultShownForWinner !== snapshot.winner || this.lastRenderSignature !== resultSig) {
        this.resultShownForWinner = snapshot.winner;
        this.lastRenderSignature = resultSig;
        this.renderNow(snapshot);
      }
      return;
    }

    if (this.resultShownForWinner !== null) {
      this.resultShownForWinner = null;
      this.lastRenderSignature = "";
    }

    if (this.activePanel === null) {
      if (!this.backdropEl.classList.contains("is-hidden")) {
        this.backdropEl.classList.add("is-hidden");
        this.backdropEl.innerHTML = "";
        this.shopGoldPillEl = null;
      }
      return;
    }

    if (this.activePanel === "shop" && this.shopGoldPillEl) {
      const ui = getUiStrings(this.locale);
      this.shopGoldPillEl.textContent = `${ui.shop.goldBalance}: ${formatGold(snapshot.player.gold, this.locale)}`;
    }

    const sig = this.computeRenderSignature(snapshot);
    if (sig !== this.lastRenderSignature) {
      this.lastRenderSignature = sig;
      this.renderNow(snapshot);
    }
  }

  public destroy(): void {
    if (this.backdropEl.parentElement) {
      this.backdropEl.parentElement.removeChild(this.backdropEl);
    }
  }

  private isShowingResult(): boolean {
    return this.lastSnapshot?.winner !== null && this.lastSnapshot !== null;
  }

  private computeRenderSignature(snapshot: HudSnapshot): string {
    const p = snapshot.player;
    if (this.activePanel === "shop") {
      // Only rebuild shop DOM when inventory, selection, tab, undo, or item affordability threshold changes
      let affordableMask = 0;
      for (let i = 0; i < ITEMS.length; i++) {
        if (ITEMS[i]!.cost <= p.gold) affordableMask += 1;
      }
      const selected = ITEMS_BY_ID.get(this.selectedItemId);
      const selectedCraftable = selected
        ? computeEffectiveItemCost(selected, p.itemIds).craftCost <= p.gold
        : false;
      return `shop:${this.locale}:${this.shopTab}:${this.selectedItemId}:${affordableMask}:${selectedCraftable ? 1 : 0}:${p.itemIds.join(",")}:${p.wardCharges.join(",")}:${snapshot.canUndoPurchase}`;
    }
    if (this.activePanel === "growth") {
      return `growth:${this.locale}:${p.level}:${p.skillPoints}:${p.trainingPoints}:${p.skillRanks.join(",")}:${p.buildIndex}:${p.talents.join(",")}`;
    }
    if (this.activePanel === "scoreboard") {
      const kda = snapshot.heroes
        .map((h) => `${h.id}:${h.level}:${h.kills}/${h.deaths}/${h.assists}:${h.cs}:${h.itemIds.join(".")}`)
        .join("|");
      return `score:${this.locale}:${Math.floor(snapshot.timeSec)}:${snapshot.scores.join(":")}:${kda}`;
    }
    if (this.activePanel === "pause") {
      return `pause:${this.locale}:${snapshot.targetPriority}:${snapshot.autoPlay}:${this.smartCast}`;
    }
    if (this.activePanel === "guide") {
      return `guide:${this.locale}`;
    }
    return `none`;
  }

  private renderNow(snapshot: HudSnapshot): void {
    this.backdropEl.classList.remove("is-hidden");
    this.backdropEl.innerHTML = "";
    this.shopGoldPillEl = null;

    if (snapshot.winner !== null) {
      this.backdropEl.appendChild(this.buildResultPanel(snapshot));
      return;
    }

    switch (this.activePanel) {
      case "shop":
        this.backdropEl.appendChild(this.buildShopPanel(snapshot));
        break;
      case "growth":
        this.backdropEl.appendChild(this.buildGrowthPanel(snapshot));
        break;
      case "scoreboard":
        this.backdropEl.appendChild(this.buildScoreboardPanel(snapshot));
        break;
      case "pause":
        this.backdropEl.appendChild(this.buildPausePanel(snapshot));
        break;
      case "guide":
        this.backdropEl.appendChild(this.buildGuidePanel());
        break;
      default:
        this.backdropEl.classList.add("is-hidden");
        break;
    }
  }

  private createModalShell(
    title: string,
    extraClass: string,
    showClose = true,
  ): { readonly panel: HTMLDivElement; readonly headerRight: HTMLDivElement; readonly body: HTMLDivElement } {
    const panel = document.createElement("div");
    panel.className = `rs-panel-frame rs-modal ${extraClass}`;

    const head = document.createElement("div");
    head.className = "rs-modal-head";

    const h2 = document.createElement("h2");
    h2.className = "rs-modal-title";
    h2.textContent = title;

    const headerRight = document.createElement("div");
    headerRight.className = "rs-modal-head-actions";

    if (showClose) {
      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "rs-close-btn";
      closeBtn.setAttribute("aria-label", getUiStrings(this.locale).scoreboard.closeButton);
      closeBtn.textContent = "×";
      closeBtn.addEventListener("click", () => this.openPanel(null));
      headerRight.appendChild(closeBtn);
    }

    head.append(h2, headerRight);

    const body = document.createElement("div");
    body.className = "rs-modal-body";

    panel.append(head, body);
    return { panel, headerRight, body };
  }

  // =========================================================================
  // 1. 50-Item Runespire Armory (`shop`)
  // =========================================================================
  private buildShopPanel(snapshot: HudSnapshot): HTMLDivElement {
    const ui = getUiStrings(this.locale);
    const player = snapshot.player;
    const heroDef = HEROES[player.heroIndex] ?? HEROES[0]!;
    const { panel, headerRight, body } = this.createModalShell(ui.shop.title, "rs-modal--shop");

    // Gold balance + Undo button in header
    const goldPill = document.createElement("span");
    goldPill.className = "rs-gold-pill";
    goldPill.textContent = `${ui.shop.goldBalance}: ${formatGold(player.gold, this.locale)}`;
    this.shopGoldPillEl = goldPill;

    const undoBtn = document.createElement("button");
    undoBtn.type = "button";
    undoBtn.className = "rs-bronze-btn rs-bronze-btn--sm";
    undoBtn.textContent = ui.shop.undoPurchase;
    undoBtn.disabled = !snapshot.canUndoPurchase;
    undoBtn.addEventListener("click", () => {
      this.callbacks.onCommand({ type: "undo_purchase" });
    });

    headerRight.prepend(goldPill, undoBtn);

    // Category filter tabs
    const tabBar = document.createElement("div");
    tabBar.className = "rs-shop-tabs";
    for (const tab of SHOP_TABS) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `rs-chip-btn${this.shopTab === tab ? " is-active" : ""}`;
      btn.textContent =
        tab === "recommended"
          ? ui.shop.recommended
          : ui.itemCategories[tab];
      btn.addEventListener("click", () => {
        this.shopTab = tab;
        this.lastRenderSignature = "";
        this.renderNow(snapshot);
      });
      tabBar.appendChild(btn);
    }
    body.appendChild(tabBar);

    const shopColumns = document.createElement("div");
    shopColumns.className = "rs-shop-columns";

    // Left: Item Grid OR Wards Supply
    const leftPane = document.createElement("div");
    leftPane.className = "rs-shop-catalog";

    if (this.shopTab === "wards") {
      const wardsWrap = document.createElement("div");
      wardsWrap.className = "rs-wards-grid";
      for (const ward of WARDS) {
        const carried = player.wardCharges[ward.index] ?? 0;
        const canBuy = player.gold >= ward.cost && carried < ward.maxCarry;
        const wCard = document.createElement("div");
        wCard.className = "rs-ward-card";

        const wIcon = document.createElement("div");
        wIcon.className = "rs-item-icon-lg";
        applyAtlasStyle(wIcon, getUtilityAtlasStyle(ward.kind));

        const wInfo = document.createElement("div");
        wInfo.className = "rs-ward-info";
        const wTitle = document.createElement("strong");
        wTitle.textContent = `${pickText(ward.nameZh, ward.nameEn, this.locale)} (${carried}/${ward.maxCarry})`;
        const wDesc = document.createElement("p");
        wDesc.textContent = pickText(ward.descZh, ward.descEn, this.locale);

        const wBuy = document.createElement("button");
        wBuy.type = "button";
        wBuy.className = "rs-bronze-btn rs-bronze-btn--gold";
        wBuy.disabled = !canBuy;
        wBuy.textContent = `${ui.shop.buy} · ${formatGold(ward.cost, this.locale)}`;
        wBuy.addEventListener("click", () => {
          this.callbacks.onCommand({ type: "buy_ward", wardKind: ward.kind });
        });

        wInfo.append(wTitle, wDesc, wBuy);
        wCard.append(wIcon, wInfo);
        wardsWrap.appendChild(wCard);
      }
      leftPane.appendChild(wardsWrap);
    } else {
      const filteredItems: readonly ItemDef[] =
        this.shopTab === "recommended"
          ? heroDef.recommendedItemIds
              .map((id) => ITEMS_BY_ID.get(id))
              .filter((it): it is ItemDef => it !== undefined)
          : this.shopTab === "all"
            ? ITEMS
            : ITEMS.filter((it) => it.category === this.shopTab);

      const grid = document.createElement("div");
      grid.className = "rs-item-grid";

      for (const item of filteredItems) {
        const eff = computeEffectiveItemCost(item, player.itemIds);
        const affordable =
          player.gold >= eff.craftCost &&
          !isBlockedByBootsLimit(item, player.itemIds) &&
          hasInventorySpaceForItem(item, player.itemIds);
        const isOwned = player.itemIds.includes(item.id);
        const isSelected = this.selectedItemId === item.id;

        const cell = document.createElement("button");
        cell.type = "button";
        cell.className = `rs-item-tile${isSelected ? " is-selected" : ""}${affordable ? " is-affordable" : ""}${isOwned ? " is-owned" : ""}`;

        const icon = document.createElement("div");
        icon.className = "rs-item-icon";
        applyAtlasStyle(icon, getItemDefStyle(item));

        if (item.active) {
          const actPip = document.createElement("span");
          actPip.className = "rs-item-active-pip";
          actPip.textContent = pickText("主", "A", this.locale);
          icon.appendChild(actPip);
        }

        const name = document.createElement("span");
        name.className = "rs-item-tile-name";
        name.textContent = pickText(item.nameZh, item.nameEn, this.locale);

        const cost = document.createElement("span");
        cost.className = "rs-item-tile-cost";
        cost.textContent = formatGold(eff.craftCost, this.locale);

        cell.append(icon, name, cost);
        cell.addEventListener("click", () => {
          this.selectedItemId = item.id;
          this.lastRenderSignature = "";
          this.renderNow(snapshot);
        });
        cell.addEventListener("dblclick", () => {
          if (affordable) {
            this.callbacks.onCommand({ type: "buy_item", itemId: item.id });
          }
        });
        grid.appendChild(cell);
      }
      leftPane.appendChild(grid);
    }

    // Right: Selected Item Inspector & Interactive Recipe Tree
    const inspector = document.createElement("aside");
    inspector.className = "rs-shop-inspector";
    const selectedItem = ITEMS_BY_ID.get(this.selectedItemId) ?? ITEMS[0]!;
    const eff = computeEffectiveItemCost(selectedItem, player.itemIds);
    const bootsBlocked = isBlockedByBootsLimit(selectedItem, player.itemIds);
    const spaceOk = hasInventorySpaceForItem(selectedItem, player.itemIds);
    const canBuySelected = player.gold >= eff.craftCost && !bootsBlocked && spaceOk;

    const inspHead = document.createElement("div");
    inspHead.className = "rs-inspector-head";
    const inspIcon = document.createElement("div");
    inspIcon.className = "rs-item-icon-lg";
    applyAtlasStyle(inspIcon, getItemDefStyle(selectedItem));

    const inspMeta = document.createElement("div");
    inspMeta.className = "rs-inspector-meta";
    const inspName = document.createElement("h3");
    inspName.textContent = pickText(selectedItem.nameZh, selectedItem.nameEn, this.locale);
    const inspCat = document.createElement("span");
    inspCat.className = "rs-inspector-cat";
    inspCat.textContent = `${pickText(selectedItem.categoryLabelZh, selectedItem.categoryLabelEn, this.locale)} · ${formatGold(eff.craftCost, this.locale)}${eff.craftCost < eff.fullCost ? ` (${pickText("原价", "Total", this.locale)} ${formatGold(eff.fullCost, this.locale)})` : ""}`;
    inspMeta.append(inspName, inspCat);
    inspHead.append(inspIcon, inspMeta);

    const statsList = document.createElement("ul");
    statsList.className = "rs-item-stats-list";
    for (const line of formatItemStatLines(selectedItem.stats, this.locale)) {
      const li = document.createElement("li");
      li.textContent = line;
      statsList.appendChild(li);
    }

    inspector.append(inspHead, statsList);

    if (selectedItem.active) {
      const actBox = document.createElement("div");
      actBox.className = "rs-item-active-box";
      const actHead = document.createElement("div");
      actHead.className = "rs-item-active-head";
      actHead.textContent = `${ui.shop.activeSkillBadge} · ${pickText(selectedItem.active.titleZh, selectedItem.active.titleEn, this.locale)} (${ui.growth.cooldownLabel(selectedItem.active.cooldownSec)})`;
      const actDesc = document.createElement("p");
      actDesc.textContent = pickText(selectedItem.active.descZh, selectedItem.active.descEn, this.locale);
      actBox.append(actHead, actDesc);
      inspector.appendChild(actBox);
    }

    // Recipe Components Tree (clickable to inspect OR direct-buy!)
    if (selectedItem.components && selectedItem.components.length > 0) {
      const compSec = document.createElement("div");
      compSec.className = "rs-recipe-section";
      const compTitle = document.createElement("span");
      compTitle.className = "rs-recipe-title";
      compTitle.textContent = ui.shop.components;
      const compRow = document.createElement("div");
      compRow.className = "rs-recipe-row";

      const ownedPool = [...player.itemIds];
      for (const compId of selectedItem.components) {
        const compDef = ITEMS_BY_ID.get(compId);
        if (!compDef) continue;
        const ownedIdx = ownedPool.indexOf(compId);
        const owned = ownedIdx !== -1;
        if (owned) ownedPool.splice(ownedIdx, 1);

        const compEff = computeEffectiveItemCost(compDef, player.itemIds);
        const compAffordable =
          !owned &&
          player.gold >= compEff.craftCost &&
          !isBlockedByBootsLimit(compDef, player.itemIds) &&
          hasInventorySpaceForItem(compDef, player.itemIds);

        const chip = document.createElement("div");
        chip.className = `rs-recipe-chip${owned ? " is-owned" : ""}${compAffordable ? " is-affordable" : ""}`;

        const cBtn = document.createElement("button");
        cBtn.type = "button";
        cBtn.className = "rs-recipe-chip-main";
        const cIcon = document.createElement("span");
        cIcon.className = "rs-item-icon-xs";
        applyAtlasStyle(cIcon, getItemDefStyle(compDef));
        const cText = document.createElement("span");
        cText.textContent = `${pickText(compDef.nameZh, compDef.nameEn, this.locale)} (${owned ? ui.shop.owned : formatGold(compEff.craftCost, this.locale)})`;
        cBtn.append(cIcon, cText);
        cBtn.addEventListener("click", () => {
          this.selectedItemId = compDef.id;
          this.lastRenderSignature = "";
          this.renderNow(snapshot);
        });
        chip.appendChild(cBtn);

        if (!owned && compAffordable) {
          const quickBuyComp = document.createElement("button");
          quickBuyComp.type = "button";
          quickBuyComp.className = "rs-recipe-buy-btn";
          quickBuyComp.textContent = ui.shop.buy;
          quickBuyComp.addEventListener("click", () => {
            this.callbacks.onCommand({ type: "buy_item", itemId: compDef.id });
          });
          chip.appendChild(quickBuyComp);
        }

        compRow.appendChild(chip);
      }
      compSec.append(compTitle, compRow);
      inspector.appendChild(compSec);
    }

    // Upgrades Into
    const upgrades = getUpgradeTargetsForItem(selectedItem.id);
    if (upgrades.length > 0) {
      const upSec = document.createElement("div");
      upSec.className = "rs-recipe-section";
      const upTitle = document.createElement("span");
      upTitle.className = "rs-recipe-title";
      upTitle.textContent = ui.shop.buildsInto;
      const upRow = document.createElement("div");
      upRow.className = "rs-recipe-row";
      for (const target of upgrades) {
        const uBtn = document.createElement("button");
        uBtn.type = "button";
        uBtn.className = "rs-recipe-chip-main rs-recipe-upgrade-pill";
        const uIcon = document.createElement("span");
        uIcon.className = "rs-item-icon-xs";
        applyAtlasStyle(uIcon, getItemDefStyle(target));
        const uLbl = document.createElement("span");
        uLbl.textContent = pickText(target.nameZh, target.nameEn, this.locale);
        uBtn.append(uIcon, uLbl);
        uBtn.addEventListener("click", () => {
          this.selectedItemId = target.id;
          this.lastRenderSignature = "";
          this.renderNow(snapshot);
        });
        upRow.appendChild(uBtn);
      }
      upSec.append(upTitle, upRow);
      inspector.appendChild(upSec);
    }

    // Buy / Craft Action Button + Hint
    const buyAction = document.createElement("button");
    buyAction.type = "button";
    buyAction.className = "rs-bronze-btn rs-bronze-btn--gold rs-shop-buy-cta";
    buyAction.disabled = !canBuySelected;
    const actionWord = eff.ownedComponentIds.length > 0 ? ui.shop.craft : ui.shop.buy;
    if (bootsBlocked) {
      buyAction.textContent = ui.shop.bootsLimitHint;
    } else if (!spaceOk) {
      buyAction.textContent = ui.shop.inventoryFull;
    } else if (player.gold < eff.craftCost) {
      buyAction.textContent = `${ui.shop.insufficientGold} · ${formatGold(eff.craftCost, this.locale)}`;
    } else {
      buyAction.textContent = `${actionWord} · ${formatGold(eff.craftCost, this.locale)}`;
    }
    buyAction.addEventListener("click", () => {
      this.callbacks.onCommand({ type: "buy_item", itemId: selectedItem.id });
    });
    inspector.appendChild(buyAction);

    shopColumns.append(leftPane, inspector);
    body.appendChild(shopColumns);

    // Bottom 6-Slot Inventory Strip with Sell Button (65% refund)
    const invStrip = document.createElement("div");
    invStrip.className = "rs-shop-inventory";
    const invHead = document.createElement("div");
    invHead.className = "rs-shop-inv-head";
    const invTitle = document.createElement("span");
    invTitle.textContent = `${ui.shop.inventoryTitle} (${player.itemIds.length}/${MAX_INVENTORY_SLOTS})`;
    const sellHint = document.createElement("span");
    sellHint.className = "rs-muted-note";
    sellHint.textContent = ui.shop.sellRefundHint;
    invHead.append(invTitle, sellHint);

    const invSlots = document.createElement("div");
    invSlots.className = "rs-shop-inv-slots";
    for (let slot = 0; slot < MAX_INVENTORY_SLOTS; slot++) {
      const itemId = player.itemIds[slot];
      const def = itemId ? ITEMS_BY_ID.get(itemId) : undefined;
      const cell = document.createElement("div");
      cell.className = `rs-inv-slot${def ? " is-filled" : ""}`;
      if (def) {
        const icon = document.createElement("div");
        icon.className = "rs-item-icon-sm";
        applyAtlasStyle(icon, getItemDefStyle(def));
        icon.addEventListener("click", () => {
          this.selectedItemId = def.id;
          this.lastRenderSignature = "";
          this.renderNow(snapshot);
        });
        const name = document.createElement("span");
        name.className = "rs-inv-slot-name";
        name.textContent = pickText(def.nameZh, def.nameEn, this.locale);
        const sellBtn = document.createElement("button");
        sellBtn.type = "button";
        sellBtn.className = "rs-inv-sell-btn";
        sellBtn.textContent = `${ui.shop.sell} ${formatGold(def.sellValue, this.locale)}`;
        sellBtn.addEventListener("click", () => {
          this.callbacks.onCommand({ type: "sell_item", invSlot: slot });
        });
        cell.append(icon, name, sellBtn);
      } else {
        const empty = document.createElement("span");
        empty.className = "rs-inv-empty";
        empty.textContent = ui.shop.emptySlot;
        cell.appendChild(empty);
      }
      invSlots.appendChild(cell);
    }

    invStrip.append(invHead, invSlots);
    body.appendChild(invStrip);

    return panel;
  }

  // =========================================================================
  // 2. Growth, Builds & Level 10/15/20/25 Dual Talent Selection (`growth`)
  // =========================================================================
  private buildGrowthPanel(snapshot: HudSnapshot): HTMLDivElement {
    const ui = getUiStrings(this.locale);
    const player = snapshot.player;
    const heroDef = HEROES[player.heroIndex] ?? HEROES[0]!;
    const { panel, headerRight, body } = this.createModalShell(ui.growth.title, "rs-modal--growth");

    const spBadge = document.createElement("span");
    spBadge.className = "rs-gold-pill";
    spBadge.textContent = `${ui.growth.skillPoints}: ${player.skillPoints}`;

    const tpBadge = document.createElement("span");
    tpBadge.className = "rs-gold-pill";
    tpBadge.textContent = `${ui.growth.trainingPoints}: ${player.trainingPoints}`;

    headerRight.prepend(spBadge, tpBadge);

    if (player.trainingPoints > 0) {
      const trainBtn = document.createElement("button");
      trainBtn.type = "button";
      trainBtn.className = "rs-bronze-btn rs-bronze-btn--gold rs-bronze-btn--sm";
      trainBtn.textContent = `${ui.growth.trainStats} (+1)`;
      trainBtn.addEventListener("click", () => {
        this.callbacks.onCommand({ type: "level_up_skill", slot: 4 });
      });
      headerRight.prepend(trainBtn);
    }

    // 4-Tier Dual Talent Selection (Lv 10 / 15 / 20 / 25) — featured at top!
    const talentTitle = document.createElement("h3");
    talentTitle.className = "rs-subsection-title";
    talentTitle.textContent = ui.growth.talentsSectionTitle;

    const talentList = document.createElement("div");
    talentList.className = "rs-talent-tiers";

    for (const tier of heroDef.talents) {
      const chosen = player.talents[tier.tierIndex] ?? -1;
      const unlocked = player.level >= tier.unlockLevel;
      const ready = unlocked && chosen === -1;

      const row = document.createElement("div");
      row.className = `rs-talent-row${ready ? " is-ready" : ""}${!unlocked ? " is-locked" : ""}`;

      const lvBadge = document.createElement("div");
      lvBadge.className = "rs-talent-level-badge";
      lvBadge.textContent = ui.growth.talentUnlockAt(tier.unlockLevel);

      const choicesWrap = document.createElement("div");
      choicesWrap.className = "rs-talent-choices";

      for (const choice of tier.choices) {
        const isPicked = chosen === choice.choiceIndex;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `rs-talent-card${isPicked ? " is-chosen" : ""}${ready ? " is-selectable" : ""}`;
        btn.disabled = !ready;

        const cHead = document.createElement("div");
        cHead.className = "rs-talent-card-head";
        const cTitle = document.createElement("strong");
        cTitle.textContent = pickText(choice.titleZh, choice.titleEn, this.locale);
        const cTag = document.createElement("span");
        cTag.className = "rs-talent-status";
        cTag.textContent = isPicked
          ? ui.growth.talentChosenBadge
          : ready
            ? ui.growth.talentReadyBadge
            : "";
        cHead.append(cTitle, cTag);

        const cDesc = document.createElement("p");
        cDesc.textContent = pickText(choice.descZh, choice.descEn, this.locale);

        btn.append(cHead, cDesc);
        btn.addEventListener("click", () => {
          this.callbacks.onCommand({
            type: "select_talent",
            tierIndex: tier.tierIndex,
            choiceIndex: choice.choiceIndex,
          });
        });
        choicesWrap.appendChild(btn);
      }

      row.append(lvBadge, choicesWrap);
      talentList.appendChild(row);
    }

    // Build Specialization Switcher
    const buildTitle = document.createElement("h3");
    buildTitle.className = "rs-subsection-title";
    buildTitle.textContent = ui.growth.buildSectionTitle;

    const buildGrid = document.createElement("div");
    buildGrid.className = "rs-build-grid";
    for (const b of heroDef.builds) {
      const active = player.buildIndex === b.index;
      const bBtn = document.createElement("button");
      bBtn.type = "button";
      bBtn.className = `rs-build-card${active ? " is-active" : ""}`;
      const bh = document.createElement("div");
      bh.className = "rs-build-head";
      const bn = document.createElement("strong");
      bn.textContent = pickText(b.nameZh, b.nameEn, this.locale);
      const bb = document.createElement("span");
      bb.className = "rs-build-badge";
      bb.textContent = active ? ui.growth.buildActiveBadge : ui.growth.buildLockedBadge;
      bh.append(bn, bb);
      const bd = document.createElement("p");
      bd.className = "rs-build-desc";
      bd.textContent = pickText(b.descZh, b.descEn, this.locale);
      bBtn.append(bh, bd);
      bBtn.addEventListener("click", () => {
        if (!active) {
          this.callbacks.onCommand({ type: "select_build", buildIndex: b.index });
        }
      });
      buildGrid.appendChild(bBtn);
    }

    // 4 Skills Upgrade List
    const skillsTitle = document.createElement("h3");
    skillsTitle.className = "rs-subsection-title";
    skillsTitle.textContent = ui.lobby.heroSkills;

    const skillsGrid = document.createElement("div");
    skillsGrid.className = "rs-growth-skills";
    for (let i = 0; i < 4; i++) {
      const slot = i as SkillSlotIndex;
      const skill = heroDef.skills[slot];
      const rank = player.skillRanks[slot] ?? 0;
      const canUp = canLevelUpSkillSlot(heroDef, player, slot);

      const card = document.createElement("div");
      card.className = "rs-growth-skill-card";

      const icon = document.createElement("div");
      icon.className = "rs-lobby-skill-icon";
      applyAtlasStyle(icon, getSkillDefStyle(skill));

      const info = document.createElement("div");
      info.className = "rs-growth-skill-info";
      const sHead = document.createElement("div");
      sHead.className = "rs-growth-skill-head";
      const sName = document.createElement("strong");
      sName.textContent = `[${skill.keyLabel}] ${pickText(skill.nameZh, skill.nameEn, this.locale)}`;
      const sRank = document.createElement("span");
      sRank.textContent = ui.growth.rankLabel(rank, skill.maxRank);
      sHead.append(sName, sRank);

      const sDesc = document.createElement("p");
      sDesc.textContent = pickText(skill.descZh, skill.descEn, this.locale);

      const sVals = document.createElement("span");
      sVals.className = "rs-muted-note";
      sVals.textContent = `${pickText(skill.measureLabelZh, skill.measureLabelEn, this.locale)}: ${skill.values.join(" / ")}`;

      info.append(sHead, sDesc, sVals);

      const upBtn = document.createElement("button");
      upBtn.type = "button";
      upBtn.className = "rs-bronze-btn rs-bronze-btn--sm rs-bronze-btn--gold";
      upBtn.disabled = !canUp;
      upBtn.textContent = ui.growth.learnSkill;
      upBtn.addEventListener("click", () => {
        this.callbacks.onCommand({ type: "level_up_skill", slot });
      });

      card.append(icon, info, upBtn);
      skillsGrid.appendChild(card);
    }

    body.append(talentTitle, talentList, buildTitle, buildGrid, skillsTitle, skillsGrid);
    return panel;
  }

  // =========================================================================
  // 3. 5v5 Real-Time Scoreboard Scroll (`scoreboard`)
  // =========================================================================
  private buildScoreboardPanel(snapshot: HudSnapshot): HTMLDivElement {
    const ui = getUiStrings(this.locale);
    const { panel, headerRight, body } = this.createModalShell(ui.scoreboard.title, "rs-modal--scoreboard");

    const clockBadge = document.createElement("span");
    clockBadge.className = "rs-gold-pill";
    clockBadge.textContent = `${ui.scoreboard.matchTimeLabel} ${formatMatchClock(snapshot.timeSec)}`;
    headerRight.prepend(clockBadge);

    const azureTowers = snapshot.towers.filter((t) => t.team === "azure" && !t.dead).length;
    const vermilionTowers = snapshot.towers.filter((t) => t.team === "vermilion" && !t.dead).length;

    const summaryBar = document.createElement("div");
    summaryBar.className = "rs-score-banner";
    summaryBar.innerHTML = "";

    const azBlock = document.createElement("div");
    azBlock.className = "rs-score-team-summary is-azure";
    azBlock.textContent = `${ui.factions.azure} · ${ui.scoreboard.killsLabel} ${snapshot.scores[0]} · ${ui.scoreboard.towersLabel} ${azureTowers}/6`;

    const vmBlock = document.createElement("div");
    vmBlock.className = "rs-score-team-summary is-vermilion";
    vmBlock.textContent = `${ui.factions.vermilion} · ${ui.scoreboard.killsLabel} ${snapshot.scores[1]} · ${ui.scoreboard.towersLabel} ${vermilionTowers}/6`;

    summaryBar.append(azBlock, vmBlock);
    body.appendChild(summaryBar);

    const teamsWrap = document.createElement("div");
    teamsWrap.className = "rs-scoreboard-teams";

    const buildTeamTable = (team: "azure" | "vermilion"): HTMLDivElement => {
      const wrap = document.createElement("div");
      wrap.className = `rs-team-table-wrap is-${team}`;

      const heading = document.createElement("div");
      heading.className = "rs-team-table-title";
      heading.textContent = ui.factions[team];
      wrap.appendChild(heading);

      const headerRow = document.createElement("div");
      headerRow.className = "rs-score-row rs-score-row--head";
      for (const colText of [
        ui.scoreboard.heroColumn,
        ui.scoreboard.levelColumn,
        ui.scoreboard.kdaColumn,
        ui.scoreboard.csColumn,
        ui.scoreboard.goldColumn,
        ui.scoreboard.itemsColumn,
      ]) {
        const c = document.createElement("span");
        c.textContent = colText;
        headerRow.appendChild(c);
      }
      wrap.appendChild(headerRow);

      const teamHeroes = snapshot.heroes.filter((h) => h.team === team);
      for (const h of teamHeroes) {
        const def = HEROES[h.heroIndex] ?? HEROES[0]!;
        const row = document.createElement("div");
        row.className = `rs-score-row${h.isPlayer ? " is-player" : ""}${h.dead ? " is-dead" : ""}`;

        const heroCell = document.createElement("div");
        heroCell.className = "rs-score-hero-cell";
        const portrait = document.createElement("div");
        portrait.className = "rs-score-portrait";
        applyAtlasStyle(portrait, getHeroPortraitStyle(def));
        const hName = document.createElement("span");
        hName.className = "rs-score-hero-name";
        hName.textContent = pickText(def.nameZh, def.nameEn, this.locale);
        heroCell.append(portrait, hName);

        const lvCell = document.createElement("span");
        lvCell.textContent = String(h.level);

        const kdaCell = document.createElement("span");
        kdaCell.textContent = `${h.kills}/${h.deaths}/${h.assists}`;

        const csCell = document.createElement("span");
        csCell.textContent = `${h.cs}/${h.denies}`;

        const goldCell = document.createElement("span");
        goldCell.className = "rs-gold-text";
        goldCell.textContent = formatGold(h.gold, this.locale);

        const itemsCell = document.createElement("div");
        itemsCell.className = "rs-score-items";
        for (let s = 0; s < MAX_INVENTORY_SLOTS; s++) {
          const id = h.itemIds[s];
          const itemDef = id ? ITEMS_BY_ID.get(id) : undefined;
          const slotEl = document.createElement("span");
          slotEl.className = `rs-mini-item${itemDef ? " is-filled" : ""}`;
          if (itemDef) {
            applyAtlasStyle(slotEl, getItemDefStyle(itemDef));
            slotEl.title = pickText(itemDef.nameZh, itemDef.nameEn, this.locale);
          }
          itemsCell.appendChild(slotEl);
        }

        row.append(heroCell, lvCell, kdaCell, csCell, goldCell, itemsCell);
        wrap.appendChild(row);
      }
      return wrap;
    };

    teamsWrap.append(buildTeamTable("azure"), buildTeamTable("vermilion"));
    body.appendChild(teamsWrap);

    return panel;
  }

  // =========================================================================
  // 4. Match Pause (`pause`) & Guide (`guide`)
  // =========================================================================
  private buildPausePanel(snapshot: HudSnapshot): HTMLDivElement {
    const ui = getUiStrings(this.locale);
    const { panel, body } = this.createModalShell(ui.pause.title, "rs-modal--pause");

    const sub = document.createElement("p");
    sub.className = "rs-modal-subtitle";
    sub.textContent = ui.pause.subtitle;

    // Target priority selector
    const prioGroup = document.createElement("div");
    prioGroup.className = "rs-setup-group";
    const prioLabel = document.createElement("span");
    prioLabel.className = "rs-setup-label";
    prioLabel.textContent = ui.pause.targetPriorityLabel;
    const prioChips = document.createElement("div");
    prioChips.className = "rs-setup-chips";
    for (const mode of PRIORITY_MODES) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `rs-chip-btn${snapshot.targetPriority === mode ? " is-active" : ""}`;
      btn.textContent = ui.targetPriorities[mode];
      btn.addEventListener("click", () => {
        this.callbacks.onCommand({ type: "set_target_priority", strategy: mode });
      });
      prioChips.appendChild(btn);
    }
    prioGroup.append(prioLabel, prioChips);

    // Quick cast & Auto-pilot toggles
    const toggleWrap = document.createElement("div");
    toggleWrap.className = "rs-setup-toggles";

    const smartBtn = document.createElement("button");
    smartBtn.type = "button";
    smartBtn.className = `rs-chip-btn${this.smartCast ? " is-active" : ""}`;
    smartBtn.textContent = `${ui.pause.smartCastLabel}: ${pickText(this.smartCast ? "开" : "关", this.smartCast ? "ON" : "OFF", this.locale)}`;
    smartBtn.addEventListener("click", () => {
      this.smartCast = !this.smartCast;
      this.callbacks.onToggleSmartCast?.(this.smartCast);
      this.lastRenderSignature = "";
      this.renderNow(snapshot);
    });

    const autoBtn = document.createElement("button");
    autoBtn.type = "button";
    autoBtn.className = `rs-chip-btn${snapshot.autoPlay ? " is-active" : ""}`;
    autoBtn.textContent = snapshot.autoPlay ? ui.hud.autoPlayOn : ui.hud.autoPlayOff;
    autoBtn.addEventListener("click", () => {
      this.callbacks.onCommand({ type: "set_auto", enabled: !snapshot.autoPlay });
    });

    toggleWrap.append(smartBtn, autoBtn);

    // Action buttons
    const actions = document.createElement("div");
    actions.className = "rs-modal-actions";

    const resumeBtn = document.createElement("button");
    resumeBtn.type = "button";
    resumeBtn.className = "rs-bronze-btn rs-bronze-btn--gold";
    resumeBtn.textContent = ui.pause.resume;
    resumeBtn.addEventListener("click", () => this.openPanel(null));

    const restartBtn = document.createElement("button");
    restartBtn.type = "button";
    restartBtn.className = "rs-bronze-btn";
    restartBtn.textContent = ui.pause.restart;
    restartBtn.addEventListener("click", () => {
      this.openPanel(null);
      this.callbacks.onRestartMatch?.();
    });

    const lobbyBtn = document.createElement("button");
    lobbyBtn.type = "button";
    lobbyBtn.className = "rs-bronze-btn";
    lobbyBtn.textContent = ui.pause.backToLobby;
    lobbyBtn.addEventListener("click", () => {
      this.openPanel(null);
      this.callbacks.onBackToLobby?.();
    });

    actions.append(resumeBtn, restartBtn, lobbyBtn);
    body.append(sub, prioGroup, toggleWrap, actions);
    return panel;
  }

  private buildGuidePanel(): HTMLDivElement {
    const ui = getUiStrings(this.locale);
    const { panel, body } = this.createModalShell(ui.guide.title, "rs-modal--guide");

    const addSection = (heading: string, lines: readonly string[]): void => {
      const sec = document.createElement("div");
      sec.className = "rs-guide-section";
      const h3 = document.createElement("h3");
      h3.className = "rs-subsection-title";
      h3.textContent = heading;
      const ul = document.createElement("ul");
      ul.className = "rs-guide-list";
      for (const text of lines) {
        const li = document.createElement("li");
        li.textContent = text;
        ul.appendChild(li);
      }
      sec.append(h3, ul);
      body.appendChild(sec);
    };

    addSection(ui.guide.desktopControlsTitle, [
      ui.guide.desktopMove,
      ui.guide.desktopAttack,
      ui.guide.desktopSkills,
      ui.guide.desktopUtilities,
      ui.guide.desktopItems,
      ui.guide.desktopCamera,
      ui.guide.desktopPanels,
    ]);

    addSection(ui.guide.mobileControlsTitle, [
      ui.guide.mobileMove,
      ui.guide.mobileCast,
      ui.guide.mobileTargetLock,
    ]);

    addSection(ui.guide.tacticsTitle, [
      ui.guide.tacticHighGround,
      ui.guide.tacticTowers,
      ui.guide.tacticBoss,
      ui.guide.tacticWards,
    ]);

    const okBtn = document.createElement("button");
    okBtn.type = "button";
    okBtn.className = "rs-bronze-btn rs-bronze-btn--gold";
    okBtn.textContent = ui.guide.closeButton;
    okBtn.addEventListener("click", () => this.openPanel(null));

    const footer = document.createElement("div");
    footer.className = "rs-modal-actions";
    footer.appendChild(okBtn);
    body.appendChild(footer);

    return panel;
  }

  // =========================================================================
  // 5. Victory / Defeat Epic Result Scroll
  // =========================================================================
  private buildResultPanel(snapshot: HudSnapshot): HTMLDivElement {
    const ui = getUiStrings(this.locale);
    const player = snapshot.player;
    const victory = snapshot.winner === player.team;
    const heroDef = HEROES[player.heroIndex] ?? HEROES[0]!;

    const { panel, body } = this.createModalShell(
      victory ? ui.result.victoryTitle : ui.result.defeatTitle,
      `rs-modal--result ${victory ? "is-victory" : "is-defeat"}`,
      false,
    );

    const subtitle = document.createElement("p");
    subtitle.className = "rs-result-subtitle";
    subtitle.textContent = victory ? ui.result.victorySubtitle : ui.result.defeatSubtitle;

    const metaRow = document.createElement("div");
    metaRow.className = "rs-result-meta-row";

    const durBox = document.createElement("div");
    durBox.className = "rs-result-stat-box";
    durBox.innerHTML = "";
    const durL = document.createElement("span");
    durL.textContent = ui.result.matchDuration;
    const durV = document.createElement("strong");
    durV.textContent = formatMatchClock(snapshot.timeSec);
    durBox.append(durL, durV);

    const scoreBox = document.createElement("div");
    scoreBox.className = "rs-result-stat-box";
    const scL = document.createElement("span");
    scL.textContent = ui.result.finalScore;
    const scV = document.createElement("strong");
    scV.textContent = `${snapshot.scores[0]} : ${snapshot.scores[1]}`;
    scoreBox.append(scL, scV);

    metaRow.append(durBox, scoreBox);

    // Compute MVP on player's team
    const allies = snapshot.heroes.filter((h) => h.team === player.team);
    const scoreOf = (h: HeroEntity): number => h.kills * 3 + h.assists * 1.5 - h.deaths * 1.2 + h.cs * 0.04;
    const topAlly = [...allies].sort((a, b) => scoreOf(b) - scoreOf(a))[0];
    const isMvp = topAlly?.id === player.id;

    // Player performance highlight
    const perfBox = document.createElement("div");
    perfBox.className = "rs-result-player-card";
    const portrait = document.createElement("div");
    portrait.className = "rs-detail-portrait";
    applyAtlasStyle(portrait, getHeroPortraitStyle(heroDef));

    const perfInfo = document.createElement("div");
    perfInfo.className = "rs-result-player-info";
    const pHead = document.createElement("div");
    pHead.className = "rs-result-player-head";
    const pName = document.createElement("strong");
    pName.textContent = `${pickText(heroDef.nameZh, heroDef.nameEn, this.locale)} · ${this.locale === "zh-CN" ? `${player.level}${ui.hud.levelShort}` : `${ui.hud.levelShort}${player.level}`}`;
    pHead.appendChild(pName);
    if (isMvp) {
      const mvp = document.createElement("span");
      mvp.className = "rs-mvp-badge";
      mvp.textContent = ui.result.mvpBadge;
      pHead.appendChild(mvp);
    }

    const pLine = document.createElement("div");
    pLine.className = "rs-result-player-kda";
    pLine.textContent = `${ui.scoreboard.kdaColumn}: ${player.kills}/${player.deaths}/${player.assists} · ${ui.scoreboard.csColumn}: ${player.cs}/${player.denies} · ${formatGold(player.gold, this.locale)}`;

    const pItems = document.createElement("div");
    pItems.className = "rs-score-items";
    for (let s = 0; s < MAX_INVENTORY_SLOTS; s++) {
      const id = player.itemIds[s];
      const def = id ? ITEMS_BY_ID.get(id) : undefined;
      const el = document.createElement("span");
      el.className = `rs-mini-item${def ? " is-filled" : ""}`;
      if (def) applyAtlasStyle(el, getItemDefStyle(def));
      pItems.appendChild(el);
    }

    perfInfo.append(pHead, pLine, pItems);
    perfBox.append(portrait, perfInfo);

    // Actions: Play Again & Change Champion
    const actions = document.createElement("div");
    actions.className = "rs-modal-actions";

    const againBtn = document.createElement("button");
    againBtn.type = "button";
    againBtn.className = "rs-start-cta rs-start-cta--sm";
    againBtn.textContent = pickText("再战一局", ui.result.playAgain, this.locale);
    againBtn.addEventListener("click", () => {
      this.callbacks.onPlayAgain?.();
    });

    const changeBtn = document.createElement("button");
    changeBtn.type = "button";
    changeBtn.className = "rs-bronze-btn";
    changeBtn.textContent = pickText("重选英雄", "Change Champion", this.locale);
    changeBtn.addEventListener("click", () => {
      this.callbacks.onBackToLobby?.();
    });

    actions.append(againBtn, changeBtn);
    body.append(subtitle, metaRow, perfBox, actions);
    return panel;
  }
}
