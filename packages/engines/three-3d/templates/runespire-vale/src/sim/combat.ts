/**
 * Runespire Vale (圣符峡谷) — 1:1 Port of Original Hero Growth, Items (`Ns`/`K0`) & Combat Core
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import {
  BASIC_SKILL_LEARN_LEVELS,
  HEROES,
  MAX_HERO_LEVEL,
  TALENT_UNLOCK_LEVELS,
  ULT_SKILL_LEARN_LEVELS,
  xpRequiredForLevel,
} from "../data/heroes.ts";
import { ITEMS, ITEMS_BY_ID } from "../data/items.ts";
import { NEUTRAL_CREEPS, sampleElevationTier } from "../data/map-topology.ts";
import { WARDS } from "../data/utilities.ts";
import type {
  ItemDef,
  SimActionResult,
  SkillSlotIndex,
  Vec2,
} from "../types.ts";
import { dist2, distSq2, findDashDestination } from "./nav.ts";
import {
  attackReach,
  BOOTS_ITEM_INDICES,
  effectiveMoveSpeed,
  HERO_BUFF_TIMERS,
  isAlive,
  isBuilding,
  isHero,
  isLaneCreep,
  type QuickBuySuggestion,
  type SimUnit,
  type SimWorldState,
  UNIT_STATUS_TIMERS,
} from "./state.ts";

// ---------------------------------------------------------------------------
// Exact Original Constants (`H0`, `G0`, `q0`, `Mo`, `Cf`)
// ---------------------------------------------------------------------------

export const HERO_RECOMMENDED_ITEM_INDICES: readonly (readonly number[])[] = [
  [18, 27, 21, 42, 44, 43, 45, 41],
  [17, 20, 29, 39, 38, 46, 40, 37],
  [16, 22, 19, 35, 33, 47, 48, 36],
  [16, 32, 19, 36, 34, 47, 45, 33],
  [17, 30, 20, 41, 40, 38, 49, 45],
  [18, 30, 21, 41, 43, 40, 49, 42],
  [16, 19, 25, 34, 39, 47, 37, 38],
  [18, 21, 26, 42, 37, 44, 43, 49],
  [17, 25, 24, 39, 46, 40, 49, 38],
  [18, 27, 21, 44, 42, 43, 45, 41],
  [18, 21, 27, 42, 44, 41, 45, 43],
  [17, 20, 25, 38, 39, 40, 46, 49],
  [16, 22, 19, 35, 33, 47, 48, 36],
  [16, 32, 19, 34, 36, 47, 45, 48],
  [18, 30, 21, 41, 42, 49, 40, 45],
];

export const SKILL_MAX_RANKS: readonly [4, 4, 4, 3] = [4, 4, 4, 3];

export const SKILL_LEARN_LEVELS: readonly (readonly number[])[] = [
  BASIC_SKILL_LEARN_LEVELS,
  BASIC_SKILL_LEARN_LEVELS,
  BASIC_SKILL_LEARN_LEVELS,
  ULT_SKILL_LEARN_LEVELS,
];

export const ITEM_PART_INDICES: readonly (readonly number[])[] = ITEMS.map((item) =>
  (item.components ?? [])
    .map((cid) => ITEMS_BY_ID.get(cid)?.index ?? -1)
    .filter((idx) => idx >= 0),
);

function roundDec(v: number, digits = 1): number {
  const m = 10 ** digits;
  return Math.round(v * m) / m;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export interface ComputedSkillStats {
  readonly slot: SkillSlotIndex;
  readonly rank: number;
  readonly jump: boolean;
  readonly line: boolean;
  readonly directed: boolean;
  readonly target: "enemy" | "ally" | null;
  readonly range: number;
  readonly radius: number;
  readonly cd: number;
  readonly cost: number;
  readonly value: number;
}

export interface ItemPurchasePlan {
  readonly id: number;
  readonly item: ItemDef;
  readonly parts: number[];
  readonly cost: number;
  readonly remaining: number[];
  readonly blockedZh: string;
  readonly blockedEn: string;
}

/**
 * Callback bridge to `RunespireSimEngine` methods (avoids circular module imports).
 */
export interface CombatCallbacks {
  random(): number;
  after(delaySec: number, fn: () => void): void;
  emit(
    type: string,
    source: SimUnit,
    target: SimUnit | null,
    extra?: Record<string, unknown>,
  ): void;
  visible(target: SimUnit | null | undefined, viewerTeam?: 0 | 1): boolean;
  defenses(): void;
  expire(u: SimUnit): void;
  aggroMonster(monster: SimUnit, attacker: SimUnit): void;
  neutralReward(killer: SimUnit, victim: SimUnit): void;
  triggerPassive(attacker: SimUnit, target: SimUnit): void;
}

// ---------------------------------------------------------------------------
// 1. Hero Growth, Skill Value & Stat Recomputation (`Aa`, `Cd`, `hp`, `qs`, `pi`)
// ---------------------------------------------------------------------------

export function initHeroProgression(hero: SimUnit): void {
  hero.level = 1;
  hero.xp = 0;
  hero.nextXp = xpRequiredForLevel(1);
  hero.ranks = [0, 0, 0, 0];
  hero.points = 1;
  hero.training = 0;
  hero.talents = [-1, -1, -1, -1];
  hero.cd = [0, 0, 0, 0];
  hero.gearCD = {};
  hero.items = [];
  hero.revision = 0;
  hero.undo = null;
  recomputeHeroStats(hero, true);
}

/**
 * Original `Aa(hero, fullReset)`: exact hero attribute recomputation from base + level + training + items + talents.
 */
export function recomputeHeroStats(hero: SimUnit, fullReset = false): void {
  const def = HEROES[hero.role] ?? HEROES[0]!;
  const lvDelta = hero.level - 1;
  const tr = hero.training;
  const stats = {
    hp: def.stats.hp + lvDelta * 76 + tr * 30,
    mp: def.stats.mp + lvDelta * 22 + tr * 12,
    damage: def.stats.damage + lvDelta * 5 + tr * 2,
    armor: def.stats.armor + lvDelta * 0.34 + tr * 0.18,
    speed: def.stats.moveSpeed,
    haste: lvDelta * 0.008,
    lifesteal: 0,
    power: 0,
    resist: 0,
    cdr: 0,
    regen: 0,
    focus: 0,
    crit: 0,
    pierce: 0,
    renew: 0,
    range: def.stats.attackRange,
    tenacity: 0,
  };

  const addBonus = (b: Record<string, number | undefined>): void => {
    for (const k of Object.keys(stats) as (keyof typeof stats)[]) {
      const val = b[k];
      if (typeof val === "number") stats[k] += val;
    }
  };

  for (let i = 0; i < hero.items.length; i++) {
    const item = ITEMS[hero.items[i]!];
    if (item) addBonus(item.stats as Record<string, number | undefined>);
  }
  for (let tier = 0; tier < 4; tier++) {
    const choice = hero.talents[tier]!;
    if (choice !== -1) {
      const talent = def.talents[tier]?.choices[choice];
      if (talent) {
        addBonus(talent.bonus as Record<string, number | undefined>);
      }
    }
  }

  const missingHp = fullReset ? 0 : hero.maxHp - hero.hp;
  const missingMp = fullReset ? 0 : hero.maxMp - hero.mp;

  hero.maxHp = stats.hp;
  hero.maxMp = stats.mp;
  hero.damage = stats.damage;
  hero.armor = roundDec(stats.armor, 2);
  hero.moveSpeed = Math.min(9.8, stats.speed);
  hero.haste = stats.haste;
  hero.lifesteal = Math.min(0.58, stats.lifesteal);
  hero.power = stats.power;
  hero.resist = Math.min(0.65, stats.resist);
  hero.cdr = Math.min(0.38, stats.cdr);
  hero.regen = stats.regen;
  hero.focus = stats.focus;
  hero.crit = stats.crit;
  hero.pierce = stats.pierce;
  hero.renew = Math.min(1, stats.renew);
  hero.range = def.stats.attackRange < 4 ? def.stats.attackRange : stats.range;
  hero.tenacity = Math.min(0.6, stats.tenacity);
  hero.period = def.stats.attackPeriod / (1 + Math.min(stats.haste, 2));

  hero.hp = hero.dead ? 0 : Math.max(1, Math.min(hero.maxHp, hero.maxHp - missingHp));
  hero.mp = Math.max(0, Math.min(hero.maxMp, hero.maxMp - missingMp));
  hero.revision += 1;
}

/**
 * Original `Cd(hero)`: recompute stats preserving HP/MP percentage (used on buy/sell).
 */
export function recomputePreserveRatio(hero: SimUnit): void {
  const hpPct = hero.maxHp > 0 ? hero.hp / hero.maxHp : 1;
  const mpPct = hero.maxMp > 0 ? hero.mp / hero.maxMp : 1;
  recomputeHeroStats(hero, false);
  hero.hp = hero.dead ? 0 : Math.max(1, hpPct * hero.maxHp);
  hero.mp = mpPct * hero.maxMp;
}

/**
 * Original `hp(hero, slot, rank)`: computes numeric skill/passive value with talent scaling.
 */
export function getSkillValue(hero: SimUnit, slot: SkillSlotIndex, rank = hero.ranks[slot]): number {
  if (!rank) return 0;
  const def = HEROES[hero.role] ?? HEROES[0]!;
  const values = def.skills[slot].values;
  const base = values[Math.min(values.length - 1, Math.max(0, rank - 1))] ?? 0;
  const mult =
    slot === 2
      ? hero.talents[2] === 0
        ? 1.45
        : 1
      : slot === 0 && hero.talents[0] === 0
        ? 1.28
        : slot === 3 && hero.talents[3] === 0
          ? 1.45
          : 1;
  return roundDec(base * mult, hero.role === 7 && slot === 2 ? 2 : 0);
}

/**
 * Original `qs(hero)`: passive E value.
 */
export function getHeroPassiveValue(hero: SimUnit): number {
  return getSkillValue(hero, 2, hero.ranks[2]);
}

/**
 * Original `pi(hero, slot, rank)`: exact skill range, radius, CD, mana cost, value & flags.
 */
export function computeSkillStats(
  hero: SimUnit,
  slot: SkillSlotIndex,
  rank = Math.max(1, hero.ranks[slot]),
): ComputedSkillStats {
  const def = HEROES[hero.role] ?? HEROES[0]!;
  const skillDef = def.skills[slot];
  const isUlt = slot === 3;
  const r = hero.role;
  const a = rank - 1;
  const jump =
    (slot === 0 && (r === 1 || r === 3)) ||
    (slot === 1 && (r === 0 || r === 2 || r === 9 || r === 12 || r === 13)) ||
    (isUlt && (r === 3 || r === 6));
  const line =
    ((r === 5 || r === 11 || r === 12 || r === 14) && slot === 0) ||
    (r === 6 && (slot === 0 || slot === 3)) ||
    (r === 9 && isUlt) ||
    (r === 13 && slot === 1);
  const directed = line && !jump;
  const target: "enemy" | "ally" | null =
    r === 13 && isUlt ? "enemy" : r === 14 && slot === 1 ? "ally" : null;
  const cd = roundDec(
    skillDef.cooldownSec *
      (1 - hero.cdr) *
      (1 - a * (isUlt ? 0.12 : 0.08)) *
      (isUlt && hero.talents[3] === 1 ? 0.62 : slot === 1 && hero.talents[0] === 1 ? 0.7 : 1) *
      (hero.timeWarp > 0 ? 0.7 : 1),
  );
  const range = skillDef.range
    ? roundDec((skillDef.range + (jump ? 0.52 : 0.23) * a) * (hero.talents[2] === 1 ? 1.18 : 1), 2)
    : 0;
  const radius = roundDec(skillDef.radius * (1 + (line ? 0.07 : 0.036) * a), 2);
  const value = r === 2 && slot === 1 ? range : getSkillValue(hero, slot, rank);
  const cost = slot === 2 ? 0 : Math.round(skillDef.manaCost * (1 + a * (isUlt ? 0.24 : 0.08)));

  return {
    slot,
    rank,
    jump,
    line,
    directed,
    target,
    range,
    radius,
    cd,
    cost,
    value,
  };
}

export function getEffectiveMoveSpeed(u: SimUnit): number {
  return effectiveMoveSpeed(u);
}

export function getEffectiveAttackPeriod(u: SimUnit): number {
  return (
    u.period /
    (1 +
      (u.wind > 0 ? 0.3 : 0) +
      (u.frenzy > 0 ? 0.53 : 0) +
      (u.banner > 0 ? u.bonusHaste || 0 : 0) +
      (u.feather > 0 ? u.featherHaste : 0))
  );
}

// ---------------------------------------------------------------------------
// 2. Skill Learning, Talents & XP (`Zi`, `lp`, `cp`, `Bh`, `Tl`, `$0`)
// ---------------------------------------------------------------------------

export function canLearnSkillReason(hero: SimUnit, slot: SkillSlotIndex | 4): SimActionResult | null {
  if (slot === 4) {
    if (hero.level < 9) {
      return { ok: false, reasonZh: "9 级可修炼属性", reasonEn: "Training unlocks at Lv.9" };
    }
    if (hero.training >= 15) {
      return { ok: false, reasonZh: "属性已满", reasonEn: "Attribute training maxed" };
    }
  } else {
    if (!Number.isInteger(slot) || slot < 0 || slot > 3) {
      return { ok: false, reasonZh: "请选择技能", reasonEn: "Invalid ability slot" };
    }
    const curRank = hero.ranks[slot]!;
    if (curRank >= SKILL_MAX_RANKS[slot]!) {
      return { ok: false, reasonZh: "技能已满级", reasonEn: "Ability already at max rank" };
    }
    const reqLevel = SKILL_LEARN_LEVELS[slot]![curRank]!;
    if (hero.level < reqLevel) {
      return {
        ok: false,
        reasonZh: `英雄 ${reqLevel} 级可学`,
        reasonEn: `Requires hero Lv.${reqLevel}`,
      };
    }
  }
  if (hero.points <= 0) {
    return { ok: false, reasonZh: "没有可用技能点", reasonEn: "No skill points available" };
  }
  return null;
}

export function levelUpHeroSkill(
  world: SimWorldState,
  hero: SimUnit,
  slot: SkillSlotIndex | 4,
): SimActionResult {
  if (world.winner !== null) {
    return { ok: false, reasonZh: "对局已结束", reasonEn: "Match has ended" };
  }
  const err = canLearnSkillReason(hero, slot);
  if (err) return err;
  hero.points -= 1;
  if (slot === 4) {
    hero.training += 1;
    recomputeHeroStats(hero);
  } else {
    hero.ranks[slot] = (hero.ranks[slot] ?? 0) + 1;
    hero.revision += 1;
  }
  return { ok: true };
}

export function selectHeroTalent(
  world: SimWorldState,
  hero: SimUnit,
  tier: 0 | 1 | 2 | 3,
  choice: 0 | 1,
): SimActionResult {
  if (world.winner !== null) {
    return { ok: false, reasonZh: "对局已结束", reasonEn: "Match has ended" };
  }
  if (!Number.isInteger(tier) || tier < 0 || tier >= 4 || (choice !== 0 && choice !== 1)) {
    return { ok: false, reasonZh: "天赋无效", reasonEn: "Invalid talent selection" };
  }
  const reqLv = TALENT_UNLOCK_LEVELS[tier]!;
  if (hero.level < reqLv) {
    return { ok: false, reasonZh: `${reqLv} 级可选`, reasonEn: `Unlocks at Lv.${reqLv}` };
  }
  if (hero.talents[tier] !== -1) {
    return { ok: false, reasonZh: "本层天赋已选", reasonEn: "Talent tier already chosen" };
  }
  hero.talents[tier] = choice;
  recomputeHeroStats(hero);
  return { ok: true };
}

function nextAutoLearnSlot(hero: SimUnit): SkillSlotIndex | 4 | -1 {
  if (!hero.points) return -1;
  if (!canLearnSkillReason(hero, 3)) return 3;
  const def = HEROES[hero.role] ?? HEROES[0]!;
  const order = [...new Set<number>([hero.path, ...def.defaultSkillOrder, 0, 1, 2])] as SkillSlotIndex[];
  for (const s of order) {
    if (!hero.ranks[s] && !canLearnSkillReason(hero, s)) return s;
  }
  for (const s of order) {
    if (!canLearnSkillReason(hero, s)) return s;
  }
  return canLearnSkillReason(hero, 4) ? -1 : 4;
}

export function autoLearnSkillsAndTalents(
  world: SimWorldState,
  hero: SimUnit,
  pickTalents = true,
): void {
  let slot: SkillSlotIndex | 4 | -1;
  while ((slot = nextAutoLearnSlot(hero)) >= 0) {
    levelUpHeroSkill(world, hero, slot as SkillSlotIndex | 4);
  }
  if (!pickTalents) return;
  let tierIdx: number;
  while (
    (tierIdx = TALENT_UNLOCK_LEVELS.findIndex((lv, idx) => lv <= hero.level && hero.talents[idx]! < 0)) >= 0
  ) {
    const choices: readonly [0 | 1, 0 | 1, 0 | 1, 0 | 1] = [
      hero.path,
      hero.deaths > hero.kills ? 1 : 0,
      hero.role === 0 || hero.role === 5 || hero.role === 7 || hero.role === 8 ? 1 : 0,
      ((hero.role + hero.path) % 2) as 0 | 1,
    ];
    selectHeroTalent(world, hero, tierIdx as 0 | 1 | 2 | 3, choices[tierIdx]!);
  }
}

export function grantXp(
  world: SimWorldState,
  hero: SimUnit,
  rawXp: number,
  onLevelUp?: () => void,
): void {
  if (hero.level >= MAX_HERO_LEVEL) return;
  const autoAll = !hero.isPlayer || world.auto;
  hero.xp += Math.round(rawXp);
  while (hero.xp >= hero.nextXp && hero.level < MAX_HERO_LEVEL) {
    hero.xp -= hero.nextXp;
    hero.level += 1;
    hero.points += 1;
    hero.nextXp = xpRequiredForLevel(hero.level);
    if (hero.level === MAX_HERO_LEVEL) {
      hero.xp = hero.nextXp;
    }
    recomputeHeroStats(hero);
    if (autoAll || hero.autolearn) {
      autoLearnSkillsAndTalents(world, hero, autoAll);
    }
    onLevelUp?.();
  }
}

// ---------------------------------------------------------------------------
// 3. Items, Recursive Synthesis, 12s Exact Undo, Sell & Buyback (`Ns`, `np`, `K0`)
// ---------------------------------------------------------------------------

/**
 * Original `Ns(ownedIndices, targetIdx)`: recursive component deduction + single-boots + duplicate + 6-slot check.
 */
export function planItemPurchaseByIndex(
  ownedIndices: readonly number[],
  targetIdx: number,
): ItemPurchasePlan | null {
  const item = ITEMS[targetIdx];
  if (!item) return null;
  const ownedSet = new Set<number>(ownedIndices);
  const consumed: number[] = [];

  function collectRecursive(idx: number): void {
    if (ownedSet.delete(idx)) {
      consumed.push(idx);
      return;
    }
    const subParts = ITEM_PART_INDICES[idx] ?? [];
    for (let i = 0; i < subParts.length; i++) {
      collectRecursive(subParts[i]!);
    }
  }

  const rootParts = ITEM_PART_INDICES[targetIdx] ?? [];
  for (let i = 0; i < rootParts.length; i++) {
    collectRecursive(rootParts[i]!);
  }

  const remaining = ownedIndices.filter((c) => !consumed.includes(c));
  const deducted = consumed.reduce((acc, idx) => acc + (ITEMS[idx]?.cost ?? 0), 0);
  const cost = Math.max(0, item.cost - deducted);

  let blockedZh = "";
  let blockedEn = "";
  if (ownedIndices.includes(targetIdx)) {
    blockedZh = "已装备";
    blockedEn = "Already owned";
  } else if (BOOTS_ITEM_INDICES.has(targetIdx) && remaining.some((c) => BOOTS_ITEM_INDICES.has(c))) {
    blockedZh = "只能装备一双鞋";
    blockedEn = "Only one pair of boots allowed";
  } else if (remaining.length >= 6) {
    blockedZh = "装备栏已满";
    blockedEn = "Inventory full";
  }

  return {
    id: targetIdx,
    item,
    parts: consumed,
    cost,
    remaining,
    blockedZh,
    blockedEn,
  };
}

export function planItemPurchase(
  ownedItemIds: readonly string[],
  itemId: string,
): ItemPurchasePlan | null {
  const def = ITEMS_BY_ID.get(itemId);
  if (!def) return null;
  const indices = ownedItemIds
    .map((id) => ITEMS_BY_ID.get(id)?.index ?? -1)
    .filter((idx) => idx >= 0);
  return planItemPurchaseByIndex(indices, def.index);
}

/**
 * Original `np(hero, allHeroes)`: dynamic recommended item indices (adds counter-defense item when behind).
 */
export function getRecommendedItemIndices(hero: SimUnit, allHeroes: readonly SimUnit[]): number[] {
  const topEnemy = allHeroes
    .filter((h) => h.team !== hero.team && !h.dead)
    .sort((a, b) => b.kills * 3 + b.level - (a.kills * 3 + a.level))[0];
  const counterIdx =
    topEnemy && [0, 5, 7, 9, 10, 14].includes(topEnemy.role) ? 45 : 38;
  const list = [...(HERO_RECOMMENDED_ITEM_INDICES[hero.role] ?? HERO_RECOMMENDED_ITEM_INDICES[0]!)];
  if (hero.deaths >= 2 || hero.level >= 11) {
    list.splice(3, 0, counterIdx);
  }
  const covered = new Set<number>();
  function markCovered(idx: number): void {
    covered.add(idx);
    const parts = ITEM_PART_INDICES[idx] ?? [];
    for (let i = 0; i < parts.length; i++) markCovered(parts[i]!);
  }
  for (let i = 0; i < hero.items.length; i++) markCovered(hero.items[i]!);

  const unique = [...new Set(list)];
  return unique.filter((idx) => {
    if (covered.has(idx)) return false;
    const plan = planItemPurchaseByIndex(hero.items, idx);
    return Boolean(plan && !plan.blockedZh);
  });
}

export function getHeroNetWorth(hero: SimUnit): number {
  return hero.items.reduce((sum, idx) => sum + (ITEMS[idx]?.cost ?? 0), 0);
}

export function getItemSellValue(itemIdx: number): number {
  return Math.floor((ITEMS[itemIdx]?.cost ?? 0) * 0.65);
}

export function getHeroBuybackCost(hero: SimUnit): number {
  return Math.floor(145 + hero.level * 31 + getHeroNetWorth(hero) * 0.045);
}

export function buyHeroItemByIndex(
  world: SimWorldState,
  hero: SimUnit,
  itemIdx: number,
  cb: CombatCallbacks,
): SimActionResult {
  if (world.winner !== null || !Number.isInteger(itemIdx) || !ITEMS[itemIdx]) {
    return { ok: false, reasonZh: "无法购买", reasonEn: "Cannot purchase item" };
  }
  const plan = planItemPurchaseByIndex(hero.items, itemIdx);
  if (!plan) {
    return { ok: false, reasonZh: "无法购买", reasonEn: "Cannot purchase item" };
  }
  if (plan.blockedZh) {
    return { ok: false, reasonZh: plan.blockedZh, reasonEn: plan.blockedEn };
  }
  if (hero.gold < plan.cost) {
    const lack = plan.cost - hero.gold;
    return {
      ok: false,
      reasonZh: `还差 ${lack} 金币`,
      reasonEn: `Need ${lack} more gold`,
    };
  }

  const before = [...hero.items];
  const prevHp = hero.hp;
  const prevMp = hero.mp;
  const insertPos = plan.parts.length
    ? before.findIndex((c) => plan.parts.includes(c))
    : before.length;
  plan.remaining.splice(insertPos < 0 ? plan.remaining.length : insertPos, 0, itemIdx);
  hero.items = plan.remaining;
  hero.gold -= plan.cost;
  recomputePreserveRatio(hero);
  hero.undo = {
    before,
    id: itemIdx,
    cost: plan.cost,
    time: world.time,
    hp: prevHp,
    mp: prevMp,
    revision: hero.revision,
  };
  cb.emit("buy", hero, hero, { slot: itemIdx, amount: plan.cost });
  return { ok: true };
}

export function buyHeroItem(
  world: SimWorldState,
  hero: SimUnit,
  itemId: string,
  cb: CombatCallbacks,
): SimActionResult {
  const def = ITEMS_BY_ID.get(itemId);
  if (!def) return { ok: false, reasonZh: "未知装备", reasonEn: "Unknown item" };
  return buyHeroItemByIndex(world, hero, def.index, cb);
}

/**
 * Original `undoBuy()`: restores exact pre-purchase HP & MP (0 free HP exploit) within 12s out of combat.
 */
export function undoHeroPurchase(world: SimWorldState, hero: SimUnit): SimActionResult {
  const undo = hero.undo;
  if (
    world.winner !== null ||
    !undo ||
    world.time - undo.time > 12 ||
    undo.revision !== hero.revision
  ) {
    return {
      ok: false,
      reasonZh: "仅可撤销 12 秒内未参与战斗的上次购买",
      reasonEn: "Can only undo last purchase within 12s out of combat",
    };
  }
  hero.gold += undo.cost;
  hero.items = [...undo.before];
  hero.undo = null;
  recomputeHeroStats(hero);
  hero.hp = hero.dead ? 0 : Math.min(hero.maxHp, undo.hp);
  hero.mp = Math.min(hero.maxMp, undo.mp);
  return { ok: true };
}

export function sellHeroItem(
  world: SimWorldState,
  hero: SimUnit,
  invSlot: number,
): SimActionResult {
  const itemIdx = hero.items[invSlot];
  if (world.winner !== null || !Number.isInteger(invSlot) || itemIdx === undefined || !ITEMS[itemIdx]) {
    return {
      ok: false,
      reasonZh: "请先选中一件已装备的物品",
      reasonEn: "Select an equipped item to sell",
    };
  }
  hero.undo = null;
  hero.items.splice(invSlot, 1);
  hero.gold += getItemSellValue(itemIdx);
  recomputePreserveRatio(hero);
  return { ok: true };
}

export function buyHeroWard(
  world: SimWorldState,
  hero: SimUnit,
  wardIdx: 0 | 1,
  cb: CombatCallbacks,
): SimActionResult {
  const wardDef = WARDS[wardIdx];
  if (!wardDef || world.winner !== null) {
    return { ok: false, reasonZh: "无法购买", reasonEn: "Cannot purchase ward" };
  }
  if (hero.wards[wardIdx] >= 3) {
    return { ok: false, reasonZh: "每种晶灯最多携带 3 个", reasonEn: "Max 3 charges per ward type" };
  }
  if (hero.gold < wardDef.cost) {
    return { ok: false, reasonZh: "金币不足", reasonEn: "Not enough gold" };
  }
  hero.wards[wardIdx] += 1;
  hero.gold -= wardDef.cost;
  hero.undo = null;
  cb.emit("buyWard", hero, hero, { slot: wardIdx, amount: wardDef.cost });
  return { ok: true };
}

export function executeHeroBuyback(
  world: SimWorldState,
  hero: SimUnit,
  cb: CombatCallbacks,
): SimActionResult {
  const cost = getHeroBuybackCost(hero);
  if (world.winner !== null || !hero.dead) {
    return { ok: false, reasonZh: "仅阵亡期间可买活", reasonEn: "Buyback is only available while dead" };
  }
  if (hero.rising) {
    return { ok: false, reasonZh: "古龙不朽护符生效中，无需买活", reasonEn: "Rebirth Aegis active" };
  }
  if (hero.buyback > 0) {
    return { ok: false, reasonZh: "买活冷却中", reasonEn: "Buyback on cooldown" };
  }
  if (hero.gold < cost) {
    const lack = cost - hero.gold;
    return { ok: false, reasonZh: `还差 ${lack} 金币`, reasonEn: `Need ${lack} more gold` };
  }
  hero.gold -= cost;
  hero.buyback = world.mode.buybackCdSec;
  hero.undo = null;
  respawnUnit(world, hero, cb);
  cb.emit("buyback", hero, hero, { amount: cost });
  return { ok: true };
}

export function getHeroQuickBuySuggestions(
  world: SimWorldState,
  hero: SimUnit,
  limit = 2,
): QuickBuySuggestion[] {
  const rec = getRecommendedItemIndices(hero, world.heroes);
  const out: QuickBuySuggestion[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < rec.length && out.length < limit; i++) {
    const idx = rec[i]!;
    const plan = planItemPurchaseByIndex(hero.items, idx);
    if (!plan || plan.blockedZh) continue;
    if (hero.gold >= plan.cost) {
      if (!seen.has(idx)) {
        seen.add(idx);
        out.push({
          itemId: plan.item.id,
          effectiveCost: plan.cost,
          affordable: true,
          isComponent: false,
        });
      }
      continue;
    }
    const subParts = ITEM_PART_INDICES[idx] ?? [];
    for (let k = 0; k < subParts.length && out.length < limit; k++) {
      const pid = subParts[k]!;
      const pPlan = planItemPurchaseByIndex(hero.items, pid);
      if (
        pPlan &&
        !pPlan.blockedZh &&
        !pPlan.parts.some((c) => plan.parts.includes(c) && c !== pid) &&
        !seen.has(pid)
      ) {
        seen.add(pid);
        out.push({
          itemId: pPlan.item.id,
          effectiveCost: pPlan.cost,
          affordable: hero.gold >= pPlan.cost,
          isComponent: true,
        });
      }
    }
    if (out.length < limit && !seen.has(idx)) {
      seen.add(idx);
      out.push({
        itemId: plan.item.id,
        effectiveCost: plan.cost,
        affordable: false,
        isComponent: false,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 4. Active Item Validation & Execution (`activeError`, `useItem`)
// ---------------------------------------------------------------------------

export function getActiveItemError(
  world: SimWorldState,
  hero: SimUnit,
  invSlot: number,
): SimActionResult | null {
  const itemIdx = hero.items[invSlot];
  const item = itemIdx !== undefined ? ITEMS[itemIdx] : undefined;
  if (!item) {
    return { ok: false, reasonZh: "该栏位尚未装备物品", reasonEn: "Empty inventory slot" };
  }
  const active = item.active;
  if (!active) {
    return { ok: false, reasonZh: "这件装备只有被动效果", reasonEn: "This item has no active ability" };
  }
  if (hero.dead || world.winner !== null) {
    return { ok: false, reasonZh: "当前不可使用装备", reasonEn: "Cannot use item right now" };
  }
  const kind = active.activeEffectKey;
  if (hero.challenged > 0 && kind !== "cleanse") {
    return { ok: false, reasonZh: "嘲讽中", reasonEn: "Taunted" };
  }
  if (hero.stun > 0 && kind !== "cleanse") {
    return { ok: false, reasonZh: "眩晕中", reasonEn: "Stunned" };
  }
  if ((hero.gearCD[kind] ?? 0) > 0) {
    return { ok: false, reasonZh: "装备冷却中", reasonEn: "Item on cooldown" };
  }
  if (kind === "blink" && hero.rooted > 0) {
    return { ok: false, reasonZh: "定身中", reasonEn: "Rooted" };
  }
  if (kind === "blink" && world.time - hero.lastHeroHit < 3) {
    return {
      ok: false,
      reasonZh: "受英雄攻击后 3 秒内不能闪烁",
      reasonEn: "Blink disabled for 3s after taking hero damage",
    };
  }
  return null;
}

export function useHeroActiveItem(
  world: SimWorldState,
  hero: SimUnit,
  invSlot: number,
  targetX: number | undefined,
  targetZ: number | undefined,
  cb: CombatCallbacks,
): SimActionResult {
  const err = getActiveItemError(world, hero, invSlot);
  if (err) return err;

  const itemIdx = hero.items[invSlot]!;
  const active = ITEMS[itemIdx]!.active!;
  const kind = active.activeEffectKey;

  let tx = active.range ? (targetX ?? hero.x) : hero.x;
  let tz = active.range ? (targetZ ?? hero.z) : hero.z;
  if (!Number.isFinite(tx) || !Number.isFinite(tz)) {
    return { ok: false, reasonZh: "请选择施放位置", reasonEn: "Invalid target position" };
  }

  const dist = Math.hypot(tx - hero.x, tz - hero.z);
  let dest: Vec2 = { x: tx, z: tz };
  if (active.range && dist > active.range + 0.01 && kind !== "blink") {
    return { ok: false, reasonZh: "超出使用距离", reasonEn: "Target out of range" };
  }
  if (kind === "blink") {
    dest = findDashDestination(world.nav, hero, dest, active.range);
  }
  if (kind === "reset" && !hero.cd[0] && !hero.cd[1]) {
    return { ok: false, reasonZh: "Q 和 W 均已就绪", reasonEn: "Q and W are already ready" };
  }

  hero.undo = null;
  hero.recall = 0;
  hero.veil = 0;
  hero.gearCD[kind] = active.cooldownSec;

  const isUpgraded = itemIdx >= 33;
  const delay = kind === "meteor" ? 0.9 : 0.1;
  const fromX = hero.x;
  const fromZ = hero.z;

  switch (kind) {
    case "blink":
      hero.x = dest.x;
      hero.z = dest.z;
      hero.speed = 0;
      hero.nav = null;
      if (hero === world.player) {
        world.order = null;
        world.hold = false;
      }
      break;
    case "reset":
      hero.cd[0] = 0;
      hero.cd[1] = 0;
      break;
    case "cleanse":
      purifyUnit(hero);
      hero.immune = 3;
      break;
    case "frenzy":
      hero.frenzy = 6;
      hero.silence = Math.max(6, hero.silence);
      break;
    case "shroud":
      hero.veil = 7;
      hero.hurry = 7;
      break;
    case "reflect":
      hero.mirror = isUpgraded ? 5 : 4;
      hero.thorns = isUpgraded ? 0.55 : 0.34;
      break;
    case "bloom":
      applyHeal(hero, hero, hero.maxHp * 0.32, false, cb);
      break;
    case "flame":
      applyHeal(hero, hero, 310, false, cb);
      break;
  }

  cb.emit("item", hero, null, {
    x: dest.x,
    z: dest.z,
    fromX,
    fromZ,
    slot: itemIdx,
    radius: active.radius,
    kind,
    duration: delay,
  });

  if (active.radius && kind !== "blink") {
    cb.after(delay, () => {
      forEachWithin(world, dest, active.radius, (u) => {
        if (u.team === hero.team) {
          if (kind === "guard" && u.type === "hero") applyShield(u, 530, 7);
          else if (kind === "heal") {
            applyHeal(hero, u, isUpgraded ? 495 : 280, false, cb);
            if (isUpgraded) {
              u.slow = 0;
              u.rooted = 0;
            }
          } else if (kind === "tide" && u.type === "hero") {
            u.mp = Math.min(u.maxMp, u.mp + 155);
          } else if (kind === "march") {
            u.banner = isUpgraded ? 8 : 6;
            u.bonusHaste = isUpgraded ? 0.55 : 0.35;
          }
        } else {
          if (kind === "shock") {
            if (isUpgraded) applyDisable(u, "stun", 0.6);
            applyDamage(world, hero, u, isUpgraded ? 480 : 270, true, false, false, cb);
          } else if (kind === "meteor") {
            applyDisable(u, "stun", 1.1);
            applyDamage(world, hero, u, 590, true, false, false, cb);
          } else if (kind === "execute") {
            applyDamage(
              world,
              hero,
              u,
              175 + Math.min(700, 0.14 * (u.maxHp - u.hp)),
              true,
              false,
              false,
              cb,
            );
          } else if (kind === "flame") {
            applyDamage(world, hero, u, 174, true, false, false, cb);
          } else if (kind === "freeze") {
            applyDisable(u, "rooted", 1.45);
          } else if (kind === "silence") {
            applyDisable(u, "silence", 2.8);
          }
        }
      });
    });
  }

  return { ok: true };
}

// ---------------------------------------------------------------------------
// 5. Core Combat Primitives (`shield`, `disable`, `purify`, `heal`, `shoot`, `hurt`, `die`, `respawn`)
// ---------------------------------------------------------------------------

export function purifyUnit(u: SimUnit): void {
  u.stun = 0;
  u.slow = 0;
  u.rooted = 0;
  u.silence = 0;
  u.challenged = 0;
  u.challenger = null;
}

/**
 * Original `shield(unit, amount, duration)`: max-stack model (`Math.max`).
 */
export function applyShield(u: SimUnit, amount: number, duration: number): void {
  if (u.dead) return;
  u.shield = Math.max(u.shield, Math.round(amount));
  u.shieldTime = Math.max(u.shieldTime, duration);
}

/**
 * Original `disable(unit, kind, duration)`: tenacity-reduced CC with immunity/parry/boss/building guards.
 */
export function applyDisable(
  u: SimUnit,
  kind: "stun" | "slow" | "silence" | "rooted" | "challenged",
  duration: number,
): boolean {
  if (u.dead || u.parry > 0 || u.immune > 0 || u.boss || isBuilding(u) || u.type === "ward") {
    return false;
  }
  const effective = duration * (1 - (u.tenacity || 0));
  u[kind] = Math.max(u[kind] || 0, effective);
  if (kind === "stun" || kind === "challenged") {
    u.recall = 0;
  }
  return true;
}

export function applyHeal(
  source: SimUnit,
  target: SimUnit,
  amount: number,
  silent: boolean,
  cb: CombatCallbacks,
): void {
  if (!isAlive(target) || target.hp >= target.maxHp || amount <= 0) return;
  const gain = Math.min(target.maxHp - target.hp, amount * (silent ? 1 : 1 + (source.renew || 0)));
  target.hp += gain;
  if (!silent && isHero(source)) {
    source.restored += gain;
  }
  if (!silent && gain >= 1) {
    cb.emit("heal", source, target, { amount: Math.round(gain) });
  }
}

export function forEachWithin(
  world: SimWorldState,
  center: Vec2,
  radius: number,
  fn: (u: SimUnit) => void,
): void {
  const list = world.units;
  for (let i = 0; i < list.length; i++) {
    const u = list[i]!;
    if (!u.dead && !isBuilding(u) && u.type !== "ward" && distSq2(u, center) <= (radius + u.body * 0.45) ** 2) {
      fn(u);
    }
  }
}

export function isEscortedByMinions(world: SimWorldState, team: 0 | 1 | 2, structure: SimUnit): boolean {
  for (let i = 0; i < world.units.length; i++) {
    const u = world.units[i]!;
    if (!u.dead && isLaneCreep(u) && u.team === team && distSq2(u, structure) < 12 * 12) {
      return true;
    }
  }
  return false;
}

export function computeSiegeFactor(world: SimWorldState, structure: SimUnit): number {
  const phase = world.time / world.mode.pace;
  const isT1 = structure.tier === 1;
  const isT2 = structure.tier === 2;
  const base = isT1 ? 0.32 : isT2 ? 0.151 : 0.044;
  const start = isT1 ? 100 : isT2 ? 201 : 272;
  const span = isT1 ? 110 : isT2 ? 104 : 88;
  return (
    (base + (1 - base) * clamp((phase - start) / span, 0, 1)) *
    (1 + Math.max(0, phase - 314) / 55) *
    (1 + Math.max(0, phase - 397) / 52)
  );
}

export function awardGold(world: SimWorldState, hero: SimUnit, rawGold: number): number {
  const gained = Math.round(rawGold * world.mode.goldScale);
  hero.gold += gained;
  hero.earned += gained;
  return gained;
}

export function awardExperience(
  world: SimWorldState,
  hero: SimUnit,
  rawXp: number,
  cb: CombatCallbacks,
): void {
  grantXp(world, hero, rawXp * world.mode.xpScale, () => {
    cb.emit("level", hero, hero, { amount: hero.level });
  });
}

/**
 * Original `shoot(attacker, target)`:
 * - Melee 0.19s windup (misses if dead or target moves > range + body + 1.8m)
 * - Ranged 0.105 + dist/30 flight (still lands even if attacker dies)
 * - 23% uphill ranged miss when attacker tier < target tier and dist > 5.35m
 */
export function launchBasicAttack(
  world: SimWorldState,
  attacker: SimUnit,
  target: SimUnit,
  cb: CombatCallbacks,
): void {
  attacker.angle = Math.atan2(target.x - attacker.x, target.z - attacker.z);
  if (attacker.attackLeft > 0 || attacker.dead || target.dead) return;

  const isRanged = attacker.range > 4;
  attacker.attackLeft = getEffectiveAttackPeriod(attacker);
  attacker.veil = 0;
  if (isHero(attacker)) attacker.undo = null;

  let dmg = attacker.damage + (attacker.solar > 0 ? attacker.solarPower : 0);
  let isCrit = false;

  if (
    attacker.charges > 0 &&
    attacker.team !== target.team &&
    !isBuilding(target) &&
    target.type !== "ward"
  ) {
    dmg *= 1.6;
    attacker.charges -= 1;
  }

  if (isHero(attacker) && attacker.team !== target.team && !isBuilding(target)) {
    const critChance = attacker.crit + (attacker.role === 2 ? getHeroPassiveValue(attacker) * 0.01 : 0);
    if (critChance > 0 && cb.random() < Math.min(0.8, critChance)) {
      dmg *= 1.84;
      isCrit = true;
    }
    if (attacker.role === 3 && target.hp < target.maxHp * 0.45) {
      dmg *= 1 + getHeroPassiveValue(attacker) * 0.01;
    }
  }

  const delay = isRanged ? 0.105 + dist2(attacker, target) / 30 : 0.19;
  attacker.shotAt = world.time;
  cb.emit("attack", attacker, target, { duration: delay, crit: isCrit });

  const uphillMissEligible =
    isRanged &&
    !isBuilding(attacker) &&
    sampleElevationTier(attacker.x, attacker.z) < sampleElevationTier(target.x, target.z) &&
    distSq2(attacker, target) > 5.35 * 5.35;

  cb.after(delay, () => {
    if (target.dead) return;
    if (!isRanged && (attacker.dead || dist2(attacker, target) > attackReach(attacker, target) + 1.8)) {
      return;
    }
    if (uphillMissEligible && cb.random() < 0.23) {
      cb.emit("miss", attacker, target);
      return;
    }
    applyDamage(world, attacker, target, dmg, false, isCrit, false, cb);
    if (isHero(attacker) && !attacker.dead) {
      cb.triggerPassive(attacker, target);
    }
  });
}

/**
 * Original `hurt(attacker, victim, rawDmg, isSpell, isCrit, isReflected)`.
 */
export function applyDamage(
  world: SimWorldState,
  attacker: SimUnit,
  victim: SimUnit,
  rawDmg: number,
  isSpell = false,
  isCrit = false,
  isReflected = false,
  cb: CombatCallbacks,
): void {
  if (
    !isAlive(victim) ||
    victim.protected ||
    world.winner !== null ||
    (victim.team === attacker.team && (!isLaneCreep(victim) || victim.hp > victim.maxHp * 0.5)) ||
    (victim.type === "ward" && (!isHero(attacker) || isSpell))
  ) {
    return;
  }

  const creditOwner = attacker.owner ?? attacker;

  // Valerian W parry stance blocks next non-building attack/spell and counter-stuns
  if (victim.parry > 0 && !isBuilding(attacker) && !isReflected) {
    victim.parry = 0;
    if (victim.path === 1) victim.cd[0] = 0;
    cb.emit("parry", victim, victim, { radius: 4.2 });
    forEachWithin(world, victim, 4.2, (other) => {
      if (other.team !== victim.team) {
        applyDisable(other, "stun", 0.92);
        applyDamage(world, victim, other, victim.counter, true, false, true, cb);
      }
    });
    return;
  }

  let dmg = rawDmg;
  if (!isReflected) {
    if (isSpell) dmg *= 1 + (attacker.power || 0);
    if (attacker.fury > 0) dmg *= 1.32;
    if (attacker.tide > 0) dmg *= isBuilding(victim) ? 1.48 : 1.14;
    if (attacker.frenzy > 0 && !isSpell) dmg *= 1.28;
    if (isSpell) dmg *= 1 - (victim.resist || 0);

    const effArmor = Math.max(0, victim.armor - (isSpell ? 0 : attacker.pierce || 0));
    dmg /= 1 + effArmor * (isSpell ? 0.012 : 0.051);

    if (isHero(victim)) {
      if (victim.role === 4) {
        dmg *= 1 - getHeroPassiveValue(victim) * 0.01;
      }
      if (victim.role === 11 && !isSpell && !isBuilding(attacker)) {
        dmg -= Math.min(getHeroPassiveValue(victim), dmg * 0.45);
      }
      if (
        !isBuilding(attacker) &&
        world.buildings.some((b) => b.team === victim.team && !b.dead && distSq2(b, victim) < 64)
      ) {
        dmg *= 0.84;
      }
    }
  }

  if (isBuilding(victim)) {
    if (!isLaneCreep(attacker) && !isEscortedByMinions(world, attacker.team, victim)) {
      dmg *= 0.18;
    }
    if (isLaneCreep(attacker)) {
      const phase = world.time / world.mode.pace;
      dmg *= 1.16 + phase / 280;
    }
    dmg *= computeSiegeFactor(world, victim);
  }
  if (victim.type === "ward") {
    dmg = 1;
  }

  const absorbed = Math.min(victim.shield, dmg);
  victim.shield -= absorbed;
  const hpLoss = Math.min(victim.hp, Math.max(0, Math.round(dmg - absorbed)));
  victim.hp -= hpLoss;
  victim.lastHurt = world.time;
  victim.hitAt = world.time;

  if (isHero(victim)) {
    victim.undo = null;
    victim.recall = 0;
    victim.damageTaken += hpLoss;
    if (isHero(creditOwner)) {
      victim.lastHeroHit = world.time;
      victim.lastHits.set(creditOwner, world.time);
      creditOwner.done += hpLoss;
      if (!isReflected) {
        for (let i = 0; i < world.units.length; i++) {
          const ally = world.units[i]!;
          if (
            ally.team !== victim.team ||
            ally.dead ||
            isHero(ally) ||
            ally.type === "ward" ||
            distSq2(ally, victim) > 81 ||
            distSq2(ally, attacker) > 144
          ) {
            continue;
          }
          ally.threat = attacker;
          ally.taunt = 2.4;
        }
      }
    }
  }

  if (victim.type === "beast" && !victim.retreat) {
    cb.aggroMonster(victim, attacker);
  }

  if (
    hpLoss > 0 &&
    isHero(attacker) &&
    !isSpell &&
    !isReflected &&
    !isBuilding(victim) &&
    attacker.team !== victim.team &&
    victim.type !== "ward"
  ) {
    const ls = Math.min(
      0.85,
      attacker.lifesteal +
        (attacker.role === 1 ? getHeroPassiveValue(attacker) * 0.01 : 0) +
        (attacker.frenzy > 0 ? 0.28 : 0),
    );
    if (ls > 0) {
      applyHeal(attacker, attacker, hpLoss * ls, true, cb);
    }
  }

  cb.emit("hit", attacker, victim, {
    amount: Math.round(hpLoss),
    crit: isCrit,
    spell: isSpell,
    absorbed,
  });

  const shouldReflect =
    !isReflected &&
    victim.mirror > 0 &&
    !isBuilding(attacker) &&
    isAlive(attacker) &&
    attacker.team !== victim.team;

  if (victim.hp <= 0) {
    killUnit(world, creditOwner, victim, cb);
  }
  if (shouldReflect) {
    applyDamage(world, victim, attacker, Math.min(800, dmg * victim.thorns), true, false, true, cb);
  }
}

/**
 * Original `die(killer, victim)`.
 */
export function killUnit(
  world: SimWorldState,
  killer: SimUnit,
  victim: SimUnit,
  cb: CombatCallbacks,
): void {
  const isDeny = killer.team === victim.team;
  victim.wasSeen = [cb.visible(victim, 0), cb.visible(victim, 1)];
  let finalKiller = killer;
  let goldReward = 0;
  const hasRebirth = isHero(victim) && victim.rebirth > 0;

  cb.expire(victim);
  victim.shield = 0;
  victim.stun = 0;
  victim.slow = 0;
  victim.recall = 0;
  victim.challenged = 0;
  victim.nav = null;
  victim.challenger = null;
  victim.anchor = null;
  victim.trail = null;

  if (isHero(victim)) {
    if (victim === world.player) {
      world.order = null;
      world.hold = false;
    }
    victim.undo = null;
    if (hasRebirth) {
      victim.rebirth = 0;
      victim.rising = true;
      victim.respawn = 3.2;
      victim.lastHits.clear();
      cb.emit("rebirth", victim, victim);
      return;
    }

    victim.deaths += 1;
    victim.streakAtDeath = victim.streak;
    victim.streak = 0;
    victim.gold = Math.max(0, victim.gold - Math.min(355, 33 + victim.level * 12));
    victim.respawn = Math.min(33, 6 + victim.level * 0.86) * world.mode.respawnScale;

    const recentDamagers = [...victim.lastHits.entries()]
      .filter(([, t]) => world.time - t <= 9)
      .sort((a, b) => b[1] - a[1]);
    if (!isHero(finalKiller) && recentDamagers.length > 0) {
      finalKiller = recentDamagers[0]![0];
    }
    if (finalKiller.team !== 2) {
      world.scores[finalKiller.team] += 1;
    } else {
      victim.neutralDeaths += 1;
    }
    if (isHero(finalKiller)) {
      finalKiller.kills += 1;
      finalKiller.streak += 1;
      finalKiller.best = Math.max(finalKiller.best, finalKiller.streak);
      goldReward = awardGold(
        world,
        finalKiller,
        204 +
          victim.level * 19 +
          Math.min(800, Math.max(0, victim.streakAtDeath - 1) * 130) +
          Math.min(95, finalKiller.streak * 11),
      );
      awardExperience(
        world,
        finalKiller,
        161 + victim.level * 16 + Math.max(0, victim.level - finalKiller.level) * 40,
        cb,
      );
    }
    for (const [assister] of recentDamagers) {
      if (assister !== finalKiller) {
        assister.assists += 1;
        awardGold(world, assister, 108);
        awardExperience(world, assister, 113, cb);
      }
    }
    victim.lastHits.clear();
    cb.emit("kill", finalKiller, victim, {
      amount: goldReward,
      shutdown: victim.streakAtDeath >= 3,
      streak: finalKiller.streak || 0,
    });
  } else if (isBuilding(victim)) {
    cb.defenses();
    if (isHero(killer)) killer.buildingsDestroyed += 1;
    if (victim.type === "core") {
      world.winner = (1 - victim.team) as 0 | 1;
    } else {
      for (const h of world.heroes) {
        if (h.team !== victim.team) {
          awardGold(world, h, 180);
          awardExperience(world, h, 83, cb);
        }
      }
    }
  } else if (victim.type === "ward") {
    if (isHero(killer)) {
      killer.wardsKilled += 1;
      goldReward = awardGold(world, killer, 112);
    }
  } else if (victim.type === "beast") {
    if (isHero(killer)) killer.cs += 1;
    const prevGold = killer.gold;
    cb.neutralReward(killer, victim);
    if (isHero(killer)) goldReward = killer.gold - prevGold;
  } else if (isLaneCreep(victim)) {
    if (isHero(killer)) {
      if (isDeny) {
        killer.denies += 1;
      } else {
        killer.cs += 1;
        goldReward = awardGold(world, killer, victim.type === "ranged" ? 98 : 73);
      }
    }
    for (const h of world.heroes) {
      if (!h.dead && h.team !== victim.team && (h === killer || distSq2(h, victim) < 225)) {
        awardExperience(world, h, isDeny ? 30 : 69, cb);
      }
    }
  } else if (isHero(killer)) {
    goldReward = awardGold(world, killer, 62);
  }

  cb.emit("death", finalKiller, victim, { denied: isDeny, amount: goldReward });
}

/**
 * Original `respawnUnit(hero)`: clears all temporary statuses while preserving `buyback`, `tide`, `runeLock`.
 */
export function respawnUnit(
  _world: SimWorldState,
  hero: SimUnit,
  cb: CombatCallbacks,
): void {
  if (!hero.rising) {
    hero.x = hero.home.x;
    hero.z = hero.home.z;
  }
  hero.rising = false;
  hero.hp = hero.maxHp;
  hero.mp = hero.maxMp;
  hero.dead = false;
  hero.retreat = false;
  hero.respawn = 0;
  hero.turnAt = 0;
  hero.charges = 0;
  for (let i = 0; i < UNIT_STATUS_TIMERS.length; i++) {
    hero[UNIT_STATUS_TIMERS[i]!] = 0;
  }
  for (let i = 0; i < HERO_BUFF_TIMERS.length; i++) {
    const key = HERO_BUFF_TIMERS[i]!;
    if (key !== "buyback" && key !== "tide" && key !== "runeLock") {
      hero[key] = 0;
    }
  }
  hero.shield = 0;
  hero.target = null;
  hero.threat = null;
  hero.mission = null;
  hero.goal = null;
  hero.nav = null;
  hero.bypass = null;
  hero.undo = null;
  hero.challenger = null;
  hero.painter = null;
  hero.anchor = null;
  hero.trail = null;
  hero.angle = hero.team === 1 ? -Math.PI / 4 : (3 * Math.PI) / 4;
  cb.emit("spawn", hero, hero);
}

/**
 * Helper to look up neutral creep definition cleanly.
 */
export function getNeutralDef(kind: number) {
  return NEUTRAL_CREEPS[kind] ?? NEUTRAL_CREEPS[0]!;
}
