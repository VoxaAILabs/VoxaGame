/**
 * Runespire Vale (圣符峡谷) — Item Recipe, Quick-Buy & Bilingual Formatting Helpers
 *
 * Shared pure helpers for Armory Shop, Quick-Buy plaques, and Scoreboard/HUD strips.
 * Enforces strict zh-CN / en bilingual purity (zero cross-language leakage, zero Emoji).
 */

import {
  BOOTS_ITEM_IDS,
  ITEMS,
  ITEMS_BY_ID,
  MAX_INVENTORY_SLOTS,
} from "../data/items.ts";
import { pickText } from "../i18n.ts";
import type {
  HeroDef,
  ItemDef,
  ItemStatBonus,
  Locale,
} from "../types.ts";

export interface EffectiveItemCost {
  readonly fullCost: number;
  readonly craftCost: number;
  readonly ownedComponentIds: readonly string[];
  readonly missingComponentIds: readonly string[];
  readonly consumesSlots: number;
}

/**
 * Computes effective gold cost after recursively deducting owned components from inventory
 * (1:1 aligned with original `Ns` recursive synthesis deduction).
 */
export function computeEffectiveItemCost(
  item: ItemDef,
  inventoryIds: readonly string[],
): EffectiveItemCost {
  if (!item.components || item.components.length === 0) {
    return {
      fullCost: item.cost,
      craftCost: item.cost,
      ownedComponentIds: [],
      missingComponentIds: [],
      consumesSlots: 1,
    };
  }

  const pool = [...inventoryIds];
  const ownedComponentIds: string[] = [];
  const missingComponentIds: string[] = [];
  let deduction = 0;

  const consumeRecursive = (compId: string, isDirect: boolean): boolean => {
    const idx = pool.indexOf(compId);
    if (idx !== -1) {
      pool.splice(idx, 1);
      ownedComponentIds.push(compId);
      const compDef = ITEMS_BY_ID.get(compId);
      if (compDef) deduction += compDef.cost;
      return true;
    }
    const compDef = ITEMS_BY_ID.get(compId);
    if (compDef?.components && compDef.components.length > 0) {
      let anyMatched = false;
      for (const subId of compDef.components) {
        if (consumeRecursive(subId, false)) anyMatched = true;
      }
      if (isDirect) missingComponentIds.push(compId);
      return anyMatched;
    }
    if (isDirect) missingComponentIds.push(compId);
    return false;
  };

  for (const compId of item.components) {
    consumeRecursive(compId, true);
  }

  const craftCost = Math.max(0, item.cost - deduction);
  const consumesSlots = 1 - ownedComponentIds.length;
  return {
    fullCost: item.cost,
    craftCost,
    ownedComponentIds,
    missingComponentIds,
    consumesSlots,
  };
}

/**
 * Checks whether buying `item` violates the single-boots rule (allowing upgrades from owned boots).
 */
export function isBlockedByBootsLimit(
  item: ItemDef,
  inventoryIds: readonly string[],
): boolean {
  if (!item.isBoots) return false;
  const eff = computeEffectiveItemCost(item, inventoryIds);
  const remainingBoots = inventoryIds.filter((id) => BOOTS_ITEM_IDS.has(id)).length;
  const consumedBoots = eff.ownedComponentIds.filter((id) => BOOTS_ITEM_IDS.has(id)).length;
  return remainingBoots - consumedBoots >= 1;
}

/**
 * Checks whether player has inventory space to acquire `item`.
 */
export function hasInventorySpaceForItem(
  item: ItemDef,
  inventoryIds: readonly string[],
): boolean {
  const eff = computeEffectiveItemCost(item, inventoryIds);
  return inventoryIds.length + eff.consumesSlots <= MAX_INVENTORY_SLOTS;
}

/**
 * Returns items that directly list `itemId` in their recipe components.
 */
export function getUpgradeTargetsForItem(itemId: string): readonly ItemDef[] {
  return ITEMS.filter((candidate) => candidate.components?.includes(itemId));
}

export interface QuickBuyCandidate {
  readonly item: ItemDef;
  readonly craftCost: number;
  readonly affordable: boolean;
  readonly isComponentOfTarget: boolean;
}

/**
 * Selects up to `limit` (default 2) smart Quick-Buy suggestions for the player:
 * prioritizes missing components or direct crafts of the hero's recommended build order,
 * avoiding duplicate boots and already-completed recommended relics.
 */
export function computeQuickBuyCandidates(
  hero: HeroDef,
  inventoryIds: readonly string[],
  gold: number,
  limit = 2,
): readonly QuickBuyCandidate[] {
  const ownedSet = new Set(inventoryIds);
  const candidates: QuickBuyCandidate[] = [];
  const seenIds = new Set<string>();

  const tryPush = (item: ItemDef, isComponentOfTarget: boolean): void => {
    if (seenIds.has(item.id)) return;
    if (isBlockedByBootsLimit(item, inventoryIds)) return;
    if (!hasInventorySpaceForItem(item, inventoryIds)) return;
    const eff = computeEffectiveItemCost(item, inventoryIds);
    seenIds.add(item.id);
    candidates.push({
      item,
      craftCost: eff.craftCost,
      affordable: gold >= eff.craftCost,
      isComponentOfTarget,
    });
  };

  for (const recId of hero.recommendedItemIds) {
    if (ownedSet.has(recId)) continue;
    const recItem = ITEMS_BY_ID.get(recId);
    if (!recItem) continue;

    const eff = computeEffectiveItemCost(recItem, inventoryIds);
    // If full recommended item is affordable now, suggest it first.
    if (gold >= eff.craftCost) {
      tryPush(recItem, false);
    } else if (eff.missingComponentIds.length > 0) {
      // Otherwise suggest affordable missing components first, or cheapest missing component.
      const missingDefs = eff.missingComponentIds
        .map((cid) => ITEMS_BY_ID.get(cid))
        .filter((d): d is ItemDef => d !== undefined);
      const affordableComp = missingDefs.find((comp) => {
        const compEff = computeEffectiveItemCost(comp, inventoryIds);
        return gold >= compEff.craftCost;
      });
      if (affordableComp) {
        tryPush(affordableComp, true);
      } else if (missingDefs[0]) {
        // Check one tier deeper if missing component itself has components
        const subEff = computeEffectiveItemCost(missingDefs[0], inventoryIds);
        const subFirst = subEff.missingComponentIds[0]
          ? ITEMS_BY_ID.get(subEff.missingComponentIds[0])
          : undefined;
        if (subFirst) {
          tryPush(subFirst, true);
        } else {
          tryPush(missingDefs[0], true);
        }
      }
      tryPush(recItem, false);
    } else {
      tryPush(recItem, false);
    }

    if (candidates.length >= limit * 2) break;
  }

  // Sort affordable items first, preserving recommendation priority
  candidates.sort((a, b) => Number(b.affordable) - Number(a.affordable));
  return candidates.slice(0, limit);
}

/**
 * Formats gold amounts cleanly without cross-language leakage.
 */
export function formatGold(amount: number, locale: Locale): string {
  const n = Math.max(0, Math.floor(amount));
  return locale === "zh-CN" ? `${n} 金` : `${n}g`;
}

/**
 * Formats short cooldown seconds cleanly without cross-language leakage.
 */
export function formatCooldownShort(sec: number, locale: Locale): string {
  if (sec <= 0) return "";
  if (sec < 1) return sec.toFixed(1);
  if (sec < 10) return locale === "zh-CN" ? `${sec.toFixed(1)}` : `${sec.toFixed(1)}`;
  return `${Math.ceil(sec)}`;
}

/**
 * Formats match timer MM:SS.
 */
export function formatMatchClock(timeSec: number): string {
  const clamped = Math.max(0, Math.floor(timeSec));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * Produces localized stat chips for an ItemStatBonus object.
 */
export function formatItemStatLines(
  stats: ItemStatBonus,
  locale: Locale,
): readonly string[] {
  const lines: string[] = [];
  const push = (zh: string, en: string): void => {
    lines.push(pickText(zh, en, locale));
  };

  if (stats.damage) push(`攻击 +${stats.damage}`, `+${stats.damage} Attack`);
  if (stats.power) push(`法术强度 +${Math.round(stats.power * 100)}%`, `+${Math.round(stats.power * 100)}% Spell Power`);
  if (stats.hp) push(`生命 +${stats.hp}`, `+${stats.hp} Health`);
  if (stats.mp) push(`法力 +${stats.mp}`, `+${stats.mp} Mana`);
  if (stats.armor) push(`护甲 +${stats.armor}`, `+${stats.armor} Armor`);
  if (stats.resist) push(`法术抗性 +${Math.round(stats.resist * 100)}%`, `+${Math.round(stats.resist * 100)}% Magic Resist`);
  if (stats.haste) push(`攻击速度 +${Math.round(stats.haste * 100)}%`, `+${Math.round(stats.haste * 100)}% Attack Speed`);
  if (stats.crit) push(`暴击率 +${Math.round(stats.crit * 100)}%`, `+${Math.round(stats.crit * 100)}% Crit Chance`);
  if (stats.pierce) push(`护甲穿透 +${stats.pierce}`, `+${stats.pierce} Armor Pierce`);
  if (stats.lifesteal) push(`物理吸血 +${Math.round(stats.lifesteal * 100)}%`, `+${Math.round(stats.lifesteal * 100)}% Lifesteal`);
  if (stats.speed) push(`移动速度 +${stats.speed.toFixed(2)}`, `+${stats.speed.toFixed(2)} Move Speed`);
  if (stats.cdr) push(`冷却缩减 +${Math.round(stats.cdr * 100)}%`, `+${Math.round(stats.cdr * 100)}% Cooldown Reduction`);
  if (stats.regen) push(`生命回复 +${stats.regen}/秒`, `+${stats.regen} HP/s`);
  if (stats.focus) push(`法力回复 +${stats.focus}/秒`, `+${stats.focus} MP/s`);
  if (stats.renew) push(`治疗增幅 +${Math.round(stats.renew * 100)}%`, `+${Math.round(stats.renew * 100)}% Healing Power`);
  if (stats.range) push(`攻击射程 +${stats.range}`, `+${stats.range} Attack Range`);
  if (stats.tenacity) push(`控制韧性 +${Math.round(stats.tenacity * 100)}%`, `+${Math.round(stats.tenacity * 100)}% Tenacity`);

  return lines;
}
