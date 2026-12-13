/**
 * Runespire Vale (圣符峡谷) — Stats, Combat Math, Damage Pipeline, Economy & Shop
 *
 * Implements all formulas from riftfall-mechanics-spec.md Section 1 & Section 2.1.
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import {
  MAX_HERO_LEVEL,
  TALENT_UNLOCK_LEVELS,
  xpRequiredForLevel,
} from "../data/heroes.ts";
import {
  BOOTS_ITEM_IDS,
  ITEM_UNDO_WINDOW_SEC,
  ITEMS_BY_ID,
  MAX_INVENTORY_SLOTS,
} from "../data/items.ts";
import { WARDS } from "../data/utilities.ts";
import type {
  SimActionResult,
  SkillSlotIndex,
  TeamId,
} from "../types.ts";
import {
  emitAudio,
  emitKillFeed,
  emitPopup,
  emitVfx,
  getAllUnits,
  getPlayerHero,
  getUnitDisplayNameEn,
  getUnitDisplayNameZh,
  isBuildingUnit,
  isMinionUnit,
  opposingTeam,
  type InternalCore,
  type InternalHero,
  type InternalNeutral,
  type InternalTower,
  type InternalUnit,
  type QuickBuySuggestion,
  type WorldState,
} from "./state.ts";
import {
  isCoreProtectedCheck,
  isTowerProtectedCheck,
  isUnitProtected,
} from "./targeting.ts";
import { isUnitVisibleToTeam, UPHILL_VISION_RADIUS_SQ } from "./vision.ts";

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export interface ComputedSkillStats {
  readonly rank: number;
  readonly value: number;
  readonly cooldownSec: number;
  readonly range: number;
  readonly radius: number;
  readonly manaCost: number;
}

/**
 * Recomputes all derived stats on a hero from base stats, level, training points,
 * equipped items, and selected talents.
 */
export function recomputeHeroStats(hero: InternalHero): void {
  const def = hero.heroDef;
  const base = def.stats;
  const g = def.growth;
  const lvlDelta = hero.level - 1;
  const tr = hero.trainingPoints;

  let bonusHp = 0;
  let bonusMp = 0;
  let bonusDmg = 0;
  let bonusArmor = 0;
  let bonusSpeed = 0;
  let bonusHaste = 0;
  let bonusLifesteal = 0;
  let bonusPower = 0;
  let bonusResist = 0;
  let bonusCdr = 0;
  let bonusRegen = 0;
  let bonusFocus = 0;
  let bonusCrit = 0;
  let bonusPierce = 0;
  let bonusRenew = 0;
  let bonusRange = 0;
  let bonusTenacity = 0;

  for (let i = 0; i < hero.itemIds.length; i++) {
    const item = ITEMS_BY_ID.get(hero.itemIds[i]!);
    if (!item) continue;
    const s = item.stats;
    if (s.hp) bonusHp += s.hp;
    if (s.mp) bonusMp += s.mp;
    if (s.damage) bonusDmg += s.damage;
    if (s.armor) bonusArmor += s.armor;
    if (s.speed) bonusSpeed += s.speed;
    if (s.haste) bonusHaste += s.haste;
    if (s.lifesteal) bonusLifesteal += s.lifesteal;
    if (s.power) bonusPower += s.power;
    if (s.resist) bonusResist += s.resist;
    if (s.cdr) bonusCdr += s.cdr;
    if (s.regen) bonusRegen += s.regen;
    if (s.focus) bonusFocus += s.focus;
    if (s.crit) bonusCrit += s.crit;
    if (s.pierce) bonusPierce += s.pierce;
    if (s.renew) bonusRenew += s.renew;
    if (s.range) bonusRange += s.range;
    if (s.tenacity) bonusTenacity += s.tenacity;
  }

  for (let tier = 0; tier < 4; tier++) {
    const choiceIdx = hero.talents[tier]!;
    if (choiceIdx !== 0 && choiceIdx !== 1) continue;
    const bonus = def.talents[tier]!.choices[choiceIdx]!.bonus;
    if (bonus.hp) bonusHp += bonus.hp;
    if (bonus.mp) bonusMp += bonus.mp;
    if (bonus.damage) bonusDmg += bonus.damage;
    if (bonus.armor) bonusArmor += bonus.armor;
    if (bonus.speed) bonusSpeed += bonus.speed;
    if (bonus.haste) bonusHaste += bonus.haste;
    if (bonus.power) bonusPower += bonus.power;
    if (bonus.resist) bonusResist += bonus.resist;
    if (bonus.focus) bonusFocus += bonus.focus;
    if (bonus.pierce) bonusPierce += bonus.pierce;
    if (bonus.tenacity) bonusTenacity += bonus.tenacity;
  }

  const prevMaxHp = Math.max(1, hero.maxHp);
  const prevMaxMp = Math.max(1, hero.maxMp);

  const newMaxHp = Math.round(base.hp + lvlDelta * g.hpPerLevel + tr * g.hpPerTraining + bonusHp);
  const newMaxMp = Math.round(base.mp + lvlDelta * g.mpPerLevel + tr * g.mpPerTraining + bonusMp);

  hero.maxHp = newMaxHp;
  hero.maxMp = newMaxMp;
  if (!hero.dead) {
    const hpGain = newMaxHp - prevMaxHp;
    const mpGain = newMaxMp - prevMaxMp;
    hero.hp = clamp(hero.hp + (hpGain > 0 ? hpGain : 0), 1, newMaxHp);
    hero.mp = clamp(hero.mp + (mpGain > 0 ? mpGain : 0), 0, newMaxMp);
  }

  hero.damage = Math.round(
    base.damage +
      lvlDelta * g.damagePerLevel +
      tr * g.damagePerTraining +
      bonusDmg +
      (hero.solar > 0 ? hero.solarBonusDmg : 0),
  );
  hero.armor = Math.round((base.armor + lvlDelta * g.armorPerLevel + tr * g.armorPerTraining + bonusArmor) * 100) / 100;
  hero.moveSpeed = Math.min(9.8, base.moveSpeed + bonusSpeed);
  hero.haste = lvlDelta * g.hastePerLevel + bonusHaste;
  hero.basePeriod = base.attackPeriod / (1 + Math.min(hero.haste, 2.0));
  hero.range = base.attackRange >= 4 ? base.attackRange + bonusRange : base.attackRange;

  hero.lifesteal = Math.min(0.58, bonusLifesteal);
  hero.power = bonusPower;
  hero.resist = Math.min(0.65, bonusResist);
  hero.cdr = Math.min(0.38, bonusCdr);
  hero.regen = 1.6 + bonusRegen;
  hero.focus = 1.8 + bonusFocus;
  hero.crit = bonusCrit;
  hero.pierce = bonusPierce;
  hero.renew = Math.min(1.0, bonusRenew);
  hero.tenacity = Math.min(0.6, bonusTenacity);
}

/**
 * Computes scaled skill numbers for a hero's skill slot at its current or specified rank.
 */
export function computeSkillStats(
  hero: InternalHero,
  slot: SkillSlotIndex,
  overrideRank?: number,
): ComputedSkillStats {
  const skill = hero.heroDef.skills[slot]!;
  const rank = overrideRank ?? hero.skillRanks[slot]!;
  const effectiveRank = Math.max(1, Math.min(skill.maxRank, rank));
  const a = effectiveRank - 1;
  const isUlt = slot === 3;

  let talentMult = 1;
  if (slot === 0 && hero.talents[0] === 0) talentMult = 1.28;
  else if (slot === 2 && hero.talents[2] === 0) talentMult = 1.45;
  else if (slot === 3 && hero.talents[3] === 0) talentMult = 1.45;

  const rawVal = skill.values[a] ?? skill.values[0] ?? 0;
  const value = rawVal * talentMult;

  const cdTalentMult =
    isUlt && hero.talents[3] === 1
      ? 0.62
      : slot === 1 && hero.talents[0] === 1
        ? 0.7
        : 1;
  const cooldownSec =
    skill.cooldownSec *
    (1 - hero.cdr) *
    (1 - a * (isUlt ? 0.12 : 0.08)) *
    cdTalentMult *
    (hero.timeWarp > 0 ? 0.7 : 1);

  const isJump = skill.castKind === "dash_jump";
  const isLine = skill.castKind === "line_skillshot";
  const range =
    skill.range > 0
      ? (skill.range + (isJump ? 0.52 : 0.23) * a) * (hero.talents[2] === 1 ? 1.18 : 1)
      : 0;
  const radius = skill.radius * (1 + (isLine ? 0.07 : 0.036) * a);
  const manaCost = skill.isPassive
    ? 0
    : Math.round(skill.manaCost * (1 + a * (isUlt ? 0.24 : 0.08)));

  return { rank, value, cooldownSec, range, radius, manaCost };
}

export function getHeroPassiveValue(hero: InternalHero): number {
  const rank = hero.skillRanks[2]!;
  if (rank <= 0) return 0;
  return computeSkillStats(hero, 2, rank).value;
}

export function getEffectiveMoveSpeed(unit: InternalUnit): number {
  return (
    unit.moveSpeed *
    (unit.slow > 0 ? 0.52 : 1) *
    (1 +
      (unit.wind > 0 ? 0.25 : 0) +
      (unit.hurry > 0 ? 0.28 : 0) +
      (unit.banner > 0 ? 0.15 : 0))
  );
}

export function getEffectiveAttackPeriod(unit: InternalUnit): number {
  const hasteBonus =
    (unit.wind > 0 ? 0.3 : 0) +
    (unit.frenzy > 0 ? 0.53 : 0) +
    (unit.banner > 0 ? unit.bannerHaste : 0) +
    (unit.feather > 0 ? unit.featherHaste : 0);
  return Math.max(0.24, unit.basePeriod / (1 + hasteBonus));
}

export function isEscortedByMinions(
  world: WorldState,
  attackerTeam: TeamId,
  building: InternalUnit,
): boolean {
  const rSq = 12 * 12;
  for (let i = 0; i < world.minions.length; i++) {
    const m = world.minions[i]!;
    if (m.dead || m.team !== attackerTeam) continue;
    if (m.kind !== "creep" && m.kind !== "ranged" && m.kind !== "guardian") continue;
    const dx = m.x - building.x;
    const dz = m.z - building.z;
    if (dx * dx + dz * dz <= rSq) return true;
  }
  return false;
}

export function computeSiegeFactor(world: WorldState, building: InternalUnit): number {
  const phase = world.phase;
  let base = 0.044;
  let start = 272;
  let span = 88;
  if (building.kind === "tower") {
    const t = building as InternalTower;
    if (t.tier === 1) {
      base = 0.32;
      start = 100;
      span = 110;
    } else {
      base = 0.151;
      start = 201;
      span = 104;
    }
  }
  const ramp = base + (1 - base) * clamp((phase - start) / span, 0, 1);
  const late1 = 1 + Math.max(0, phase - 314) / 55;
  const late2 = 1 + Math.max(0, phase - 397) / 52;
  return ramp * late1 * late2;
}

export function applyShield(unit: InternalUnit, amount: number, durationSec: number): void {
  if (unit.dead || amount <= 0 || durationSec <= 0) return;
  unit.shields.push({ amount, remaining: durationSec });
  recalcShieldTotal(unit);
}

export function recalcShieldTotal(unit: InternalUnit): void {
  let total = 0;
  for (let i = 0; i < unit.shields.length; i++) {
    total += unit.shields[i]!.amount;
  }
  unit.shield = Math.round(total);
}

export function tickShields(unit: InternalUnit, dt: number): void {
  if (unit.shields.length === 0) {
    unit.shield = 0;
    return;
  }
  let writeIdx = 0;
  let total = 0;
  for (let i = 0; i < unit.shields.length; i++) {
    const layer = unit.shields[i]!;
    layer.remaining -= dt;
    if (layer.remaining > 0 && layer.amount > 0.5) {
      unit.shields[writeIdx++] = layer;
      total += layer.amount;
    }
  }
  unit.shields.length = writeIdx;
  unit.shield = Math.round(total);
}

export function applyHeal(
  world: WorldState,
  healer: InternalUnit | null,
  target: InternalUnit,
  rawAmount: number,
  showVfx = true,
): number {
  if (target.dead || rawAmount <= 0) return 0;
  const renewAmp = healer && healer.kind === "hero" ? 1 + healer.renew : 1;
  const amount = Math.round(rawAmount * renewAmp);
  const before = target.hp;
  target.hp = Math.min(target.maxHp, target.hp + amount);
  const actual = target.hp - before;
  if (actual > 0 && showVfx) {
    emitPopup(world, {
      kind: "heal",
      x: target.x,
      y: target.y,
      z: target.z,
      text: `+${actual}`,
      colorHex: "#55D999",
    });
    emitVfx(world, {
      kind: "heal",
      sourceId: healer?.id ?? target.id,
      targetId: target.id,
      team: target.team,
      heroIndex: healer?.kind === "hero" ? (healer as InternalHero).heroIndex : null,
      x: target.x,
      z: target.z,
      radius: target.bodyRadius + 0.9,
      durationSec: 0.45,
      colorHex: "#55D999",
    });
    if (target.id === world.playerId || healer?.id === world.playerId) {
      emitAudio(world, {
        kind: "heal",
        x: target.x,
        z: target.z,
        own: healer?.id === world.playerId,
        incoming: target.id === world.playerId,
        intensity: 0.7,
      });
    }
  }
  return actual;
}

export type CcKind = "stun" | "slow" | "silence" | "root" | "taunt";

export function applyCC(
  target: InternalUnit,
  kind: CcKind,
  durationSec: number,
  sourceId?: number,
): boolean {
  if (target.dead || isBuildingUnit(target) || target.kind === "ward" || durationSec <= 0) {
    return false;
  }
  if (target.ccImmune > 0) return false;
  const effDur = target.kind === "hero" ? durationSec * (1 - target.tenacity) : durationSec;
  if (effDur <= 0.02) return false;

  if (kind === "stun") target.stun = Math.max(target.stun, effDur);
  else if (kind === "slow") target.slow = Math.max(target.slow, effDur);
  else if (kind === "silence") target.silence = Math.max(target.silence, effDur);
  else if (kind === "root") target.root = Math.max(target.root, effDur);
  else if (kind === "taunt") {
    target.taunt = Math.max(target.taunt, effDur);
    target.tauntTargetId = sourceId ?? null;
  }

  if (target.kind === "hero" && (kind === "stun" || kind === "silence" || kind === "taunt")) {
    (target as InternalHero).recallRemainingSec = 0;
  }
  return true;
}

export function cleanseUnit(target: InternalUnit, hardOnly = false): void {
  target.slow = 0;
  target.root = 0;
  if (!hardOnly) {
    target.stun = 0;
    target.silence = 0;
    target.taunt = 0;
    target.tauntTargetId = null;
  }
}

export interface DamageOptions {
  readonly isSpell?: boolean;
  readonly isCrit?: boolean;
  readonly isReflected?: boolean;
  readonly slotIndex?: number;
}

/**
 * Full damage pipeline matching riftfall-mechanics-spec.md Section 1.3.
 */
export function applyDamage(
  world: WorldState,
  attacker: InternalUnit,
  target: InternalUnit,
  rawDamage: number,
  opts?: DamageOptions,
): number {
  if (world.winner !== null || target.dead || rawDamage <= 0) return 0;
  if (isUnitProtected(world, target)) return 0;

  const isSpell = opts?.isSpell ?? false;
  const isCrit = opts?.isCrit ?? false;
  const isReflected = opts?.isReflected ?? false;

  // Friendly fire guard: only denying ally minions below 50% HP is permitted
  const isFriendly = attacker.team === target.team;
  if (isFriendly) {
    const canDeny =
      !isSpell &&
      attacker.kind === "hero" &&
      (target.kind === "creep" || target.kind === "ranged") &&
      target.hp < target.maxHp * 0.5;
    if (!canDeny) return 0;
  }

  // Wards only take 1 hit damage from hero basic attacks
  if (target.kind === "ward") {
    if (isSpell || attacker.kind !== "hero" || isFriendly) return 0;
    target.hp = Math.max(0, target.hp - 1);
    target.hitFlash = 1;
    if (target.hp <= 0) {
      handleUnitDeath(world, attacker, target);
    }
    return 1;
  }

  // Yan Feng W Parry check
  if (
    target.kind === "hero" &&
    target.parry > 0 &&
    !isBuildingUnit(attacker) &&
    !isReflected &&
    !isFriendly
  ) {
    const defender = target as InternalHero;
    defender.parry = 0;
    if (defender.buildIndex === 1) {
      defender.skillCooldowns[0] = 0;
    }
    emitVfx(world, {
      kind: "parry",
      sourceId: defender.id,
      targetId: attacker.id,
      team: defender.team,
      heroIndex: defender.heroIndex,
      x: defender.x,
      z: defender.z,
      radius: 4.2,
      durationSec: 0.45,
      colorHex: "#F2D17B",
    });
    const counterDmg = defender.parryCounterDmg;
    const allUnits = getAllUnits(world);
    for (let i = 0; i < allUnits.length; i++) {
      const u = allUnits[i]!;
      if (u.dead || u.team === defender.team || isBuildingUnit(u) || u.kind === "ward") continue;
      const dx = u.x - defender.x;
      const dz = u.z - defender.z;
      if (dx * dx + dz * dz <= 4.2 * 4.2) {
        applyCC(u, "stun", 0.92, defender.id);
        applyDamage(world, defender, u, counterDmg, { isSpell: true });
      }
    }
    return 0;
  }

  let dmg = rawDamage;

  if (!isReflected) {
    if (isSpell && attacker.kind === "hero") {
      dmg *= 1 + attacker.power;
    }
    if (attacker.fury > 0) {
      dmg *= 1.32;
    }
    if (attacker.tide > 0) {
      dmg *= isBuildingUnit(target) ? 1.48 : 1.14;
    }
    if (attacker.frenzy > 0 && !isSpell) {
      dmg *= 1.28;
    }

    if (isSpell) {
      dmg *= 1 - target.resist;
    }

    const effArmor = Math.max(0, target.armor - (isSpell ? 0 : attacker.pierce));
    dmg /= 1 + effArmor * (isSpell ? 0.012 : 0.051);

    // Hero damage-reduction passives
    if (target.kind === "hero") {
      const th = target as InternalHero;
      const passiveVal = getHeroPassiveValue(th);
      if (th.heroIndex === 4 && passiveVal > 0) {
        // Ming Xuan E: flat % reduction
        dmg *= 1 - passiveVal * 0.01;
      } else if (th.heroIndex === 11 && passiveVal > 0 && !isSpell && !isBuildingUnit(attacker)) {
        // Pan Zhong E: flat physical block capped at 45%
        dmg -= Math.min(passiveVal, dmg * 0.45);
      }
    }

    // Friendly building aura: 0.84x when within 8m of allied living tower/core
    if (!isBuildingUnit(attacker) && (target.team === "azure" || target.team === "vermilion")) {
      const nearTower = hasFriendlyBuildingAura(world, target.team, target.x, target.z);
      if (nearTower) {
        dmg *= 0.84;
      }
    }

    // Building backdoor protection & siege factor
    if (isBuildingUnit(target)) {
      if (attacker.team === "azure" || attacker.team === "vermilion") {
        if (!isMinionUnit(attacker) && !isEscortedByMinions(world, attacker.team, target)) {
          dmg *= 0.18;
        }
      }
      if (isMinionUnit(attacker)) {
        dmg *= 1.16 + world.phase / 280;
      }
      dmg *= computeSiegeFactor(world, target);
    }
  }

  dmg = Math.max(0, dmg);

  // Absorb with shields FIFO
  let remaining = dmg;
  if (target.shields.length > 0 && remaining > 0) {
    for (let i = 0; i < target.shields.length && remaining > 0; i++) {
      const layer = target.shields[i]!;
      const used = Math.min(layer.amount, remaining);
      layer.amount -= used;
      remaining -= used;
    }
    recalcShieldTotal(target);
  }

  const hpLoss = Math.min(target.hp, Math.max(0, Math.round(remaining)));
  target.hp -= hpLoss;
  target.hitFlash = 1;
  target.lastHitTime = world.time;

  // Popups & VFX
  if (hpLoss > 0 || dmg >= 1) {
    const shown = Math.max(1, Math.round(dmg));
    const popupKind = isCrit ? "crit" : isSpell ? "magic" : "phys";
    const popupColor = isCrit ? "#FFD56B" : isSpell ? "#82D8FF" : "#FFF3E0";
    if (
      target.kind === "hero" ||
      attacker.id === world.playerId ||
      target.id === world.playerId ||
      isCrit
    ) {
      emitPopup(world, {
        kind: popupKind,
        x: target.x,
        y: target.y,
        z: target.z,
        text: isCrit ? `${shown}!` : `${shown}`,
        colorHex: popupColor,
      });
    }
    emitVfx(world, {
      kind: "hit",
      sourceId: attacker.id,
      targetId: target.id,
      team: attacker.team,
      heroIndex: attacker.kind === "hero" ? (attacker as InternalHero).heroIndex : null,
      x: target.x,
      z: target.z,
      radius: target.bodyRadius + 0.4,
      durationSec: 0.22,
      colorHex: popupColor,
      isCrit,
    });
    if (attacker.id === world.playerId || target.id === world.playerId) {
      emitAudio(world, {
        kind: isCrit ? "crit" : "hit",
        x: target.x,
        z: target.z,
        own: attacker.id === world.playerId,
        incoming: target.id === world.playerId,
        intensity: isCrit ? 1 : 0.7,
      });
    }
  }

  // Hero damage side effects: interrupt recall, clear undo, assist tracking, aggro pull
  if (target.kind === "hero" && !isFriendly) {
    const victimHero = target as InternalHero;
    victimHero.recallRemainingSec = 0;
    victimHero.undoRecord = null;
    if (attacker.kind === "hero") {
      victimHero.lastHeroHitTime = world.time;
      victimHero.lastHits.set(attacker.id, world.time);
      pullAlliedAggro(world, attacker, victimHero);
    }
  }

  // Neutral camp retaliation aggro
  if (target.kind === "beast" && !isFriendly) {
    const neutral = target as InternalNeutral;
    neutral.aggroTargetId = attacker.id;
    neutral.aggroTimer = 4.5;
  }

  // Basic-attack lifesteal for heroes vs non-building enemies
  if (!isSpell && !isReflected && !isFriendly && attacker.kind === "hero" && !isBuildingUnit(target) && hpLoss > 0) {
    const ah = attacker as InternalHero;
    const yanYuePassive = ah.heroIndex === 1 ? getHeroPassiveValue(ah) * 0.01 : 0;
    const effLs = Math.min(0.85, ah.lifesteal + yanYuePassive + (ah.frenzy > 0 ? 0.28 : 0));
    if (effLs > 0) {
      applyHeal(world, ah, ah, hpLoss * effLs, false);
    }
  }

  // Thorns reflection
  if (
    !isReflected &&
    !isFriendly &&
    target.mirror > 0 &&
    target.thorns > 0 &&
    !isBuildingUnit(attacker) &&
    !attacker.dead &&
    dmg > 0
  ) {
    const reflected = Math.min(800, dmg * target.thorns);
    applyDamage(world, target, attacker, reflected, { isSpell: true, isReflected: true });
  }

  if (target.hp <= 0) {
    handleUnitDeath(world, attacker, target);
  }

  return hpLoss;
}

function hasFriendlyBuildingAura(
  world: WorldState,
  team: TeamId,
  x: number,
  z: number,
): boolean {
  const rSq = 8 * 8;
  for (let i = 0; i < world.towers.length; i++) {
    const t = world.towers[i]!;
    if (t.dead || t.team !== team) continue;
    const dx = t.x - x;
    const dz = t.z - z;
    if (dx * dx + dz * dz <= rSq) return true;
  }
  const core = team === "azure" ? world.cores[0] : world.cores[1];
  if (!core.dead) {
    const dx = core.x - x;
    const dz = core.z - z;
    if (dx * dx + dz * dz <= rSq) return true;
  }
  return false;
}

function pullAlliedAggro(world: WorldState, attacker: InternalUnit, victim: InternalHero): void {
  const rVicSq = 9 * 9;
  const rAtkSq = 12 * 12;
  for (let i = 0; i < world.minions.length; i++) {
    const m = world.minions[i]!;
    if (m.dead || m.team !== victim.team) continue;
    const dVic = (m.x - victim.x) ** 2 + (m.z - victim.z) ** 2;
    const dAtk = (m.x - attacker.x) ** 2 + (m.z - attacker.z) ** 2;
    if (dVic <= rVicSq && dAtk <= rAtkSq) {
      m.aggroTargetId = attacker.id;
      m.aggroTimer = 2.4;
    }
  }
  for (let i = 0; i < world.towers.length; i++) {
    const t = world.towers[i]!;
    if (t.dead || t.team !== victim.team) continue;
    const dVic = (t.x - victim.x) ** 2 + (t.z - victim.z) ** 2;
    const dAtk = (t.x - attacker.x) ** 2 + (t.z - attacker.z) ** 2;
    if (dVic <= rVicSq && dAtk <= rAtkSq) {
      t.aggroTargetId = attacker.id;
      t.aggroTimer = 2.4;
    }
  }
}

/**
 * Resolves a basic attack impact, including uphill 23% miss, crits, and hero on-hit passives.
 */
export function resolveBasicAttackHit(
  world: WorldState,
  attacker: InternalUnit,
  target: InternalUnit,
): void {
  if (attacker.dead || target.dead || world.winner !== null) return;

  // Uphill ranged 23% miss check
  if (
    !isBuildingUnit(attacker) &&
    attacker.range > 4 &&
    attacker.elevationTier < target.elevationTier
  ) {
    const dSq = (target.x - attacker.x) ** 2 + (target.z - attacker.z) ** 2;
    if (dSq > UPHILL_VISION_RADIUS_SQ && world.rng.chance(0.23)) {
      emitPopup(world, {
        kind: "miss",
        x: target.x,
        y: target.y,
        z: target.z,
        text: "失手",
        colorHex: "#D4CFC4",
      });
      emitVfx(world, {
        kind: "miss",
        sourceId: attacker.id,
        targetId: target.id,
        team: attacker.team,
        x: target.x,
        z: target.z,
        radius: 0.7,
        durationSec: 0.3,
        colorHex: "#D4CFC4",
      });
      return;
    }
  }

  let rawDmg = attacker.damage;
  let isCrit = false;
  const isEnemy = attacker.team !== target.team;

  if (attacker.kind === "hero" && isEnemy && !isBuildingUnit(target) && target.kind !== "ward") {
    const hero = attacker as InternalHero;
    const passiveVal = getHeroPassiveValue(hero);

    // Zhu Ling Build 1 empowered shots
    if (hero.heroIndex === 2 && hero.empoweredShots > 0) {
      rawDmg *= 1.6;
      hero.empoweredShots--;
    }

    // Mo Ying E: bonus damage vs <45% HP
    if (hero.heroIndex === 3 && passiveVal > 0 && target.hp < target.maxHp * 0.45) {
      rawDmg *= 1 + passiveVal * 0.01;
    }

    // Crit check (Zhu Ling E adds crit chance)
    const critChance = Math.min(0.8, hero.crit + (hero.heroIndex === 2 ? passiveVal * 0.01 : 0));
    if (critChance > 0 && world.rng.chance(critChance)) {
      rawDmg *= 1.84;
      isCrit = true;
    }
  }

  const dealt = applyDamage(world, attacker, target, rawDmg, { isSpell: false, isCrit });

  // Hero on-hit passives (trigger against non-building enemy units)
  if (
    attacker.kind === "hero" &&
    isEnemy &&
    !isBuildingUnit(target) &&
    target.kind !== "ward" &&
    dealt > 0
  ) {
    const hero = attacker as InternalHero;
    const passiveVal = getHeroPassiveValue(hero);
    hero.autoHitCount++;

    if (passiveVal > 0) {
      switch (hero.heroIndex) {
        case 0: {
          // Su Xue E: restore mana on auto hit
          hero.mp = Math.min(hero.maxMp, hero.mp + passiveVal);
          break;
        }
        case 5: {
          // Bi Xi E: every 3rd hit shields lowest-HP% ally within 11m (4s)
          if (hero.autoHitCount % 3 === 0) {
            const ally = findLowestPctAllyHero(world, hero.team, hero.x, hero.z, 11);
            if (ally) {
              applyShield(ally, passiveVal, 4);
              emitPopup(world, {
                kind: "shield",
                x: ally.x,
                y: ally.y,
                z: ally.z,
                text: `+${Math.round(passiveVal)}盾`,
                colorHex: "#7AE8DF",
              });
            }
          }
          break;
        }
        case 6: {
          // Yan Feng E: every 3rd hit cleaves 3.25m for val% of ATK
          if (hero.autoHitCount % 3 === 0) {
            const cleaveDmg = hero.damage * (passiveVal * 0.01);
            const allUnits = getAllUnits(world);
            for (let i = 0; i < allUnits.length; i++) {
              const u = allUnits[i]!;
              if (u.dead || u.id === target.id || u.team === hero.team || isBuildingUnit(u) || u.kind === "ward") {
                continue;
              }
              const dSq = (u.x - target.x) ** 2 + (u.z - target.z) ** 2;
              if (dSq <= 3.25 * 3.25) {
                applyDamage(world, hero, u, cleaveDmg, { isSpell: false });
              }
            }
            emitVfx(world, {
              kind: "pulse",
              sourceId: hero.id,
              targetId: target.id,
              team: hero.team,
              heroIndex: hero.heroIndex,
              x: target.x,
              z: target.z,
              radius: 3.25,
              durationSec: 0.3,
              colorHex: "#FF8F7A",
            });
          }
          break;
        }
        case 7: {
          // Lu Qiao E: reduce Q & W remaining CD by val sec
          hero.skillCooldowns[0] = Math.max(0, hero.skillCooldowns[0] - passiveVal);
          hero.skillCooldowns[1] = Math.max(0, hero.skillCooldowns[1] - passiveVal);
          break;
        }
        case 9: {
          // Lei Xing E: every 4th hit AOE 3.25m magic zap
          if (hero.autoHitCount % 4 === 0) {
            const allUnits = getAllUnits(world);
            for (let i = 0; i < allUnits.length; i++) {
              const u = allUnits[i]!;
              if (u.dead || u.team === hero.team || isBuildingUnit(u) || u.kind === "ward") continue;
              const dSq = (u.x - target.x) ** 2 + (u.z - target.z) ** 2;
              if (dSq <= 3.25 * 3.25) {
                applyDamage(world, hero, u, passiveVal, { isSpell: true });
              }
            }
            emitVfx(world, {
              kind: "pulse",
              sourceId: hero.id,
              targetId: target.id,
              team: hero.team,
              heroIndex: hero.heroIndex,
              x: target.x,
              z: target.z,
              radius: 3.25,
              durationSec: 0.32,
              colorHex: "#A8C0FF",
            });
          }
          break;
        }
        case 10: {
          // Ci Heng E: every 4th hit bonus magic dmg + restore 20% as MP
          if (hero.autoHitCount % 4 === 0 && !target.dead) {
            applyDamage(world, hero, target, passiveVal, { isSpell: true });
            hero.mp = Math.min(hero.maxMp, hero.mp + passiveVal * 0.2);
          }
          break;
        }
        case 12: {
          // Xi Wu E: ricochet 6.8m to visible enemy (2 bounces during R solar buff)
          const maxBounces = hero.solar > 0 ? 2 : 1;
          const bounced = new Set<number>([target.id]);
          let originX = target.x;
          let originZ = target.z;
          const bounceDmg = rawDmg * (passiveVal * 0.01);
          const allUnits = getAllUnits(world);
          const visionList = allUnits.map((u) => ({
            id: u.id,
            kind: u.kind,
            team: u.team,
            x: u.x,
            z: u.z,
            visionRadius: u.visionRadius,
            elevationTier: u.elevationTier,
            dead: u.dead,
            invisible: u.veil > 0,
          }));
          for (let b = 0; b < maxBounces; b++) {
            let nextTarget: InternalUnit | null = null;
            let bestDistSq = 6.8 * 6.8;
            for (let i = 0; i < allUnits.length; i++) {
              const cand = allUnits[i]!;
              if (
                cand.dead ||
                bounced.has(cand.id) ||
                cand.team === hero.team ||
                isBuildingUnit(cand) ||
                cand.kind === "ward"
              ) {
                continue;
              }
              const dSq = (cand.x - originX) ** 2 + (cand.z - originZ) ** 2;
              if (dSq > bestDistSq) continue;
              if (
                !isUnitVisibleToTeam(
                  world.treeGrid,
                  visionList[i]!,
                  hero.team,
                  visionList,
                  world.duskFactor,
                )
              ) {
                continue;
              }
              bestDistSq = dSq;
              nextTarget = cand;
            }
            if (!nextTarget) break;
            bounced.add(nextTarget.id);
            emitVfx(world, {
              kind: "beam",
              sourceId: hero.id,
              targetId: nextTarget.id,
              team: hero.team,
              heroIndex: hero.heroIndex,
              fromX: originX,
              fromZ: originZ,
              x: nextTarget.x,
              z: nextTarget.z,
              radius: 0.4,
              durationSec: 0.2,
              colorHex: "#FFE07D",
              isLine: true,
            });
            applyDamage(world, hero, nextTarget, bounceDmg, { isSpell: false });
            originX = nextTarget.x;
            originZ = nextTarget.z;
          }
          break;
        }
        case 13: {
          // Shu Jian E: 5s ICD bonus magic dmg + heal self 45% of bonus
          if (hero.shuJianPassiveCd <= 0 && !target.dead) {
            hero.shuJianPassiveCd = 5.0;
            applyDamage(world, hero, target, passiveVal, { isSpell: true });
            applyHeal(world, hero, hero, passiveVal * 0.45, true);
          }
          break;
        }
        case 14: {
          // Yu Sheng E: every 3rd hit heals lowest-HP% ally within 11m
          if (hero.autoHitCount % 3 === 0) {
            const ally = findLowestPctAllyHero(world, hero.team, hero.x, hero.z, 11);
            if (ally) {
              applyHeal(world, hero, ally, passiveVal, true);
            }
          }
          break;
        }
      }
    }
  }
}

export function findLowestPctAllyHero(
  world: WorldState,
  team: TeamId,
  x: number,
  z: number,
  radius: number,
): InternalHero | null {
  const rSq = radius * radius;
  let best: InternalHero | null = null;
  let bestPct = Infinity;
  for (let i = 0; i < world.heroes.length; i++) {
    const h = world.heroes[i]!;
    if (h.dead || h.team !== team) continue;
    const dSq = (h.x - x) ** 2 + (h.z - z) ** 2;
    if (dSq > rSq) continue;
    const pct = h.hp / Math.max(1, h.maxHp);
    if (pct < bestPct) {
      bestPct = pct;
      best = h;
    }
  }
  return best;
}

/**
 * Initiates a basic attack swing/projectile from `attacker` onto `target`.
 */
export function launchBasicAttack(
  world: WorldState,
  attacker: InternalUnit,
  target: InternalUnit,
): void {
  const dx = target.x - attacker.x;
  const dz = target.z - attacker.z;
  if (dx * dx + dz * dz > 1e-6) {
    attacker.yaw = Math.atan2(dx, dz);
  }

  attacker.veil = 0; // Attacking breaks invisibility
  if (attacker.kind === "hero") {
    const h = attacker as InternalHero;
    h.recallRemainingSec = 0;
    h.undoRecord = null;
  }

  const period = getEffectiveAttackPeriod(attacker);
  attacker.attackLeft = period;
  attacker.attackAnimDur = Math.min(0.45, period * 0.65);
  attacker.attackAnim = attacker.attackAnimDur;

  const isRanged = attacker.range > 4 && attacker.projectileSpeed > 0;
  const dist = Math.hypot(dx, dz);
  const colorHex =
    attacker.kind === "hero"
      ? (attacker as InternalHero).heroDef.visual.glowHex
      : attacker.team === "azure"
        ? "#6CE8DE"
        : attacker.team === "vermilion"
          ? "#FF7F5C"
          : "#F2C76E";

  emitVfx(world, {
    kind: "attack",
    sourceId: attacker.id,
    targetId: target.id,
    team: attacker.team,
    heroIndex: attacker.kind === "hero" ? (attacker as InternalHero).heroIndex : null,
    fromX: attacker.x,
    fromZ: attacker.z,
    x: target.x,
    z: target.z,
    radius: isRanged ? 0.35 : attacker.range * 0.65,
    durationSec: 0.22,
    colorHex,
  });

  if (attacker.id === world.playerId || target.id === world.playerId) {
    emitAudio(world, {
      kind: isRanged ? "attack_ranged" : "attack_melee",
      x: attacker.x,
      z: attacker.z,
      own: attacker.id === world.playerId,
      incoming: target.id === world.playerId,
      intensity: 0.65,
    });
  }

  if (isRanged) {
    const travelDur = Math.max(0.105, 0.105 + dist / Math.max(10, attacker.projectileSpeed));
    world.projectiles.push({
      id: world.nextEventId++,
      sourceId: attacker.id,
      targetId: target.id,
      team: attacker.team,
      startX: attacker.x,
      startZ: attacker.z,
      x: attacker.x,
      y: attacker.y + 1.15,
      z: attacker.z,
      targetX: target.x,
      targetZ: target.z,
      elapsed: 0,
      duration: travelDur,
      colorHex,
      radius: attacker.kind === "tower" || attacker.kind === "core" ? 0.34 : 0.22,
      isSpell: false,
      onHit: (w) => {
        resolveBasicAttackHit(w, attacker, target);
      },
    });
  } else {
    // Melee impact after windup (0.19s)
    const windup = attacker.attackWindupSec > 0 ? attacker.attackWindupSec : 0.19;
    world.delayedEffects.push({
      id: world.nextEventId++,
      triggerAt: world.time + windup,
      execute: (w) => {
        resolveBasicAttackHit(w, attacker, target);
      },
    });
  }
}

/**
 * Handles unit death, Boss rebirth, denies, bounties, assists, XP sharing, tower/core victory.
 */
export function handleUnitDeath(
  world: WorldState,
  killer: InternalUnit,
  victim: InternalUnit,
): void {
  if (victim.dead) return;

  // Boss Rebirth check for heroes
  if (victim.kind === "hero" && victim.rebirth > 0) {
    const vh = victim as InternalHero;
    vh.rebirth = 0;
    vh.dead = true;
    vh.hp = 0;
    vh.shield = 0;
    vh.shields.length = 0;
    vh.rising = true;
    vh.risingX = vh.x;
    vh.risingZ = vh.z;
    vh.respawnRemainingSec = 3.2;
    vh.recallRemainingSec = 0;
    vh.stun = vh.slow = vh.silence = vh.root = vh.taunt = 0;
    emitVfx(world, {
      kind: "rebirth",
      sourceId: vh.id,
      team: vh.team,
      heroIndex: vh.heroIndex,
      x: vh.x,
      z: vh.z,
      radius: 2.8,
      durationSec: 3.2,
      colorHex: "#E8C468",
    });
    return;
  }

  victim.dead = true;
  victim.hp = 0;
  victim.shield = 0;
  victim.shields.length = 0;
  victim.deathProgress = 0;
  victim.stun = victim.slow = victim.silence = victim.root = victim.taunt = 0;
  victim.currentSpeed = 0;

  emitVfx(world, {
    kind: "death",
    sourceId: killer.id,
    targetId: victim.id,
    team: victim.team,
    heroIndex: victim.kind === "hero" ? (victim as InternalHero).heroIndex : null,
    x: victim.x,
    z: victim.z,
    radius: victim.bodyRadius + 1.0,
    durationSec: 0.65,
    colorHex: victim.team === "azure" ? "#5CD6CC" : "#E86C54",
  });

  const goldScale = world.pace.goldScale;
  const xpScale = world.pace.xpScale;

  // 1. Deny (friendly hero kills ally minion)
  if (killer.team === victim.team && killer.kind === "hero" && (victim.kind === "creep" || victim.kind === "ranged")) {
    const kh = killer as InternalHero;
    kh.denies++;
    emitPopup(world, {
      kind: "deny",
      x: victim.x,
      y: victim.y,
      z: victim.z,
      text: "反补!",
      colorHex: "#9BE5FF",
    });
    const enemyTeam = opposingTeam(kh.team);
    grantAreaXp(world, enemyTeam, victim.x, victim.z, 15, 30 * xpScale);
    return;
  }

  // 2. Minion death
  if (victim.kind === "creep" || victim.kind === "ranged") {
    const baseGold = victim.kind === "creep" ? 73 : 98;
    if (killer.kind === "hero") {
      const kh = killer as InternalHero;
      const g = Math.round(baseGold * goldScale);
      kh.gold += g;
      kh.cs++;
      if (kh.id === world.playerId) {
        emitPopup(world, {
          kind: "gold",
          x: victim.x,
          y: victim.y,
          z: victim.z,
          text: `+${g}金`,
          colorHex: "#F5D77A",
        });
      }
    }
    if (killer.team === "azure" || killer.team === "vermilion") {
      grantAreaXp(world, killer.team, victim.x, victim.z, 15, 69 * xpScale);
    }
    return;
  }

  // 3. Ward death
  if (victim.kind === "ward") {
    if (killer.kind === "hero") {
      const kh = killer as InternalHero;
      const g = Math.round(112 * goldScale);
      kh.gold += g;
      if (kh.id === world.playerId) {
        emitPopup(world, {
          kind: "gold",
          x: victim.x,
          y: victim.y,
          z: victim.z,
          text: `+${g}金`,
          colorHex: "#F5D77A",
        });
      }
    }
    return;
  }

  // 4. Summon (turret / guardian) death
  if (victim.kind === "turret" || victim.kind === "guardian") {
    if (killer.kind === "hero") {
      const kh = killer as InternalHero;
      const g = Math.round(62 * goldScale);
      kh.gold += g;
      kh.cs++;
    }
    return;
  }

  // 5. Neutral / Boss death
  if (victim.kind === "beast") {
    const n = victim as InternalNeutral;
    if (n.isBoss) {
      const killerTeam: TeamId =
        killer.team === "azure" || killer.team === "vermilion" ? killer.team : "azure";
      const gTeam = Math.round(n.bountyGold * goldScale);
      const xpTeam = n.bountyXp * xpScale;
      for (let i = 0; i < world.heroes.length; i++) {
        const h = world.heroes[i]!;
        if (h.team !== killerTeam) continue;
        h.gold += gTeam;
        grantXp(world, h, xpTeam);
        if (!h.dead) {
          h.tide = world.topology.bossPit.teamSiegeBuffSec;
        }
      }
      if (killer.kind === "hero") {
        const kh = killer as InternalHero;
        kh.cs++;
        kh.rebirth = world.topology.bossPit.killerRebirthBuffSec;
      }
      world.bossRespawnAt = world.time + Math.max(100, world.pace.campIntervalSec * 2.7);
      emitAudio(world, { kind: "boss_slain", x: n.x, z: n.z, own: killerTeam === getPlayerHero(world).team, intensity: 1 });
      emitKillFeed(world, {
        killerNameZh: getUnitDisplayNameZh(killer),
        killerNameEn: getUnitDisplayNameEn(killer),
        killerTeam,
        killerHeroIndex: killer.kind === "hero" ? (killer as InternalHero).heroIndex : null,
        victimNameZh: "秘法古龙",
        victimNameEn: "Arcane Elder Wyrm",
        victimTeam: "neutral",
        victimHeroIndex: null,
        bountyGold: gTeam,
        streak: 0,
        isShutdown: false,
        isObjective: true,
        summaryZh: `${getUnitDisplayNameZh(killer)} 击杀秘法古龙！全队获得攻城强化`,
        summaryEn: `${getUnitDisplayNameEn(killer)} slew the Arcane Elder Wyrm! Team siege fury granted.`,
      });
    } else if (killer.kind === "hero") {
      const kh = killer as InternalHero;
      const g = Math.round(n.bountyGold * goldScale);
      kh.gold += g;
      kh.cs++;
      grantXp(world, kh, n.bountyXp * xpScale);
      if (kh.id === world.playerId) {
        emitPopup(world, {
          kind: "gold",
          x: n.x,
          y: n.y,
          z: n.z,
          text: `+${g}金`,
          colorHex: "#F5D77A",
        });
      }
    }
    return;
  }

  // 6. Tower death
  if (victim.kind === "tower") {
    const t = victim as InternalTower;
    const killerTeam = opposingTeam(t.team);
    const gTeam = Math.round(t.bountyGoldTeam * goldScale);
    const xpTeam = t.bountyXpTeam * xpScale;
    for (let i = 0; i < world.heroes.length; i++) {
      const h = world.heroes[i]!;
      if (h.team !== killerTeam) continue;
      h.gold += gTeam;
      grantXp(world, h, xpTeam);
    }
    emitAudio(world, { kind: "tower_fall", x: t.x, z: t.z, own: killerTeam === getPlayerHero(world).team, intensity: 1 });
    emitKillFeed(world, {
      killerNameZh: getUnitDisplayNameZh(killer),
      killerNameEn: getUnitDisplayNameEn(killer),
      killerTeam,
      killerHeroIndex: killer.kind === "hero" ? (killer as InternalHero).heroIndex : null,
      victimNameZh: getUnitDisplayNameZh(t),
      victimNameEn: getUnitDisplayNameEn(t),
      victimTeam: t.team,
      victimHeroIndex: null,
      bountyGold: gTeam,
      streak: 0,
      isShutdown: false,
      isObjective: true,
      summaryZh: `${getUnitDisplayNameZh(t)} 已被摧毁！`,
      summaryEn: `${getUnitDisplayNameEn(t)} has been destroyed!`,
    });
    return;
  }

  // 7. Core death -> match victory!
  if (victim.kind === "core") {
    const c = victim as InternalCore;
    const winTeam = opposingTeam(c.team);
    world.winner = winTeam;
    const playerWon = winTeam === getPlayerHero(world).team;
    emitAudio(world, {
      kind: playerWon ? "victory" : "defeat",
      x: c.x,
      z: c.z,
      own: playerWon,
      intensity: 1,
    });
    emitKillFeed(world, {
      killerNameZh: getUnitDisplayNameZh(killer),
      killerNameEn: getUnitDisplayNameEn(killer),
      killerTeam: winTeam,
      killerHeroIndex: killer.kind === "hero" ? (killer as InternalHero).heroIndex : null,
      victimNameZh: getUnitDisplayNameZh(c),
      victimNameEn: getUnitDisplayNameEn(c),
      victimTeam: c.team,
      victimHeroIndex: null,
      bountyGold: 0,
      streak: 0,
      isShutdown: false,
      isObjective: true,
      summaryZh: `${winTeam === "azure" ? "秩序圣殿" : "烈焰军团"} 摧毁敌方圣符核心，获得胜利！`,
      summaryEn: `${winTeam === "azure" ? "Order Spire" : "Crimson Citadel"} shattered the enemy Runespire Core!`,
    });
    return;
  }

  // 8. Hero death
  if (victim.kind === "hero") {
    const vh = victim as InternalHero;
    vh.deaths++;
    vh.recallRemainingSec = 0;
    vh.undoRecord = null;
    vh.timeAnchorRemainingSec = 0;
    vh.joyVx = 0;
    vh.joyVz = 0;
    vh.joyActive = false;

    const killerTeam = opposingTeam(vh.team);
    if (killerTeam === "azure") world.scores[0]++;
    else world.scores[1]++;

    // Resolve credited hero killer (direct hero or most recent enemy hero hitter within 9s)
    let creditHero: InternalHero | null = killer.kind === "hero" ? (killer as InternalHero) : null;
    if (!creditHero) {
      let latestTime = -1;
      for (const [hid, t] of vh.lastHits.entries()) {
        if (world.time - t <= 9 && t > latestTime) {
          const found = world.heroes.find((h) => h.id === hid && h.team === killerTeam);
          if (found) {
            latestTime = t;
            creditHero = found;
          }
        }
      }
    }

    const streakAtDeath = vh.streak;
    let bountyGold = 0;
    if (creditHero) {
      creditHero.kills++;
      creditHero.streak++;
      const rawGold =
        204 +
        vh.level * 19 +
        Math.min(800, Math.max(0, streakAtDeath - 1) * 130) +
        Math.min(95, creditHero.streak * 11);
      bountyGold = Math.round(rawGold * goldScale);
      creditHero.gold += bountyGold;

      const rawXp = 161 + vh.level * 16 + Math.max(0, vh.level - creditHero.level) * 40;
      grantXp(world, creditHero, rawXp * xpScale);

      if (creditHero.id === world.playerId) {
        emitPopup(world, {
          kind: "gold",
          x: vh.x,
          y: vh.y,
          z: vh.z,
          text: `+${bountyGold}金`,
          colorHex: "#FFD56B",
        });
      }
    }

    // Assists
    for (const [hid, hitTime] of vh.lastHits.entries()) {
      if (world.time - hitTime > 9) continue;
      if (creditHero && hid === creditHero.id) continue;
      const assister = world.heroes.find((h) => h.id === hid && h.team === killerTeam);
      if (assister) {
        assister.assists++;
        assister.gold += Math.round(108 * goldScale);
        grantXp(world, assister, 113 * xpScale);
      }
    }

    const isShutdown = streakAtDeath >= 3;
    const killerLabel = creditHero ? creditHero.heroDef.nameZh : getUnitDisplayNameZh(killer);
    const killerLabelEn = creditHero ? creditHero.heroDef.nameEn : getUnitDisplayNameEn(killer);
    emitVfx(world, {
      kind: "kill",
      sourceId: creditHero?.id ?? killer.id,
      targetId: vh.id,
      team: killerTeam,
      heroIndex: creditHero?.heroIndex ?? null,
      x: vh.x,
      z: vh.z,
      radius: 2.2,
      durationSec: 0.7,
      colorHex: isShutdown ? "#FFD56B" : "#FF6B57",
    });
    emitAudio(world, {
      kind: isShutdown ? "shutdown" : "kill",
      x: vh.x,
      z: vh.z,
      own: creditHero?.id === world.playerId,
      incoming: vh.id === world.playerId,
      intensity: 1,
    });
    emitKillFeed(world, {
      killerNameZh: killerLabel,
      killerNameEn: killerLabelEn,
      killerTeam,
      killerHeroIndex: creditHero?.heroIndex ?? null,
      victimNameZh: vh.heroDef.nameZh,
      victimNameEn: vh.heroDef.nameEn,
      victimTeam: vh.team,
      victimHeroIndex: vh.heroIndex,
      bountyGold,
      streak: creditHero?.streak ?? 0,
      isShutdown,
      isObjective: false,
      summaryZh: isShutdown
        ? `${killerLabel} 终结了 ${vh.heroDef.nameZh} 的连胜！`
        : `${killerLabel} 击败了 ${vh.heroDef.nameZh}`,
      summaryEn: isShutdown
        ? `${killerLabelEn} shut down ${vh.heroDef.nameEn}'s streak!`
        : `${killerLabelEn} has slain ${vh.heroDef.nameEn}`,
    });

    // Gold loss & respawn timer
    const goldLoss = Math.round(Math.min(355, 33 + vh.level * 12) * goldScale);
    vh.gold = Math.max(0, vh.gold - goldLoss);
    vh.streak = 0;
    vh.lastHits.clear();
    vh.respawnRemainingSec = Math.min(33, 6 + vh.level * 0.86) * world.pace.respawnScale;
  }
}

function grantAreaXp(
  world: WorldState,
  team: TeamId,
  x: number,
  z: number,
  radius: number,
  amount: number,
): void {
  const rSq = radius * radius;
  for (let i = 0; i < world.heroes.length; i++) {
    const h = world.heroes[i]!;
    if (h.dead || h.team !== team) continue;
    const dSq = (h.x - x) ** 2 + (h.z - z) ** 2;
    if (dSq <= rSq) {
      grantXp(world, h, amount);
    }
  }
}

export function grantXp(world: WorldState, hero: InternalHero, amount: number): void {
  if (amount <= 0 || hero.level >= MAX_HERO_LEVEL) return;
  hero.xp += amount;
  let leveled = false;
  while (hero.level < MAX_HERO_LEVEL && hero.xp >= hero.nextXp) {
    hero.xp -= hero.nextXp;
    hero.level++;
    hero.skillPoints++;
    hero.nextXp = xpRequiredForLevel(hero.level);
    leveled = true;
  }
  if (hero.level >= MAX_HERO_LEVEL) {
    hero.xp = 0;
  }
  if (leveled) {
    recomputeHeroStats(hero);
    emitVfx(world, {
      kind: "level_up",
      sourceId: hero.id,
      team: hero.team,
      heroIndex: hero.heroIndex,
      x: hero.x,
      z: hero.z,
      radius: 1.9,
      durationSec: 0.8,
      colorHex: "#F5D77A",
    });
    if (hero.id === world.playerId) {
      emitAudio(world, { kind: "level_up", x: hero.x, z: hero.z, own: true, intensity: 0.9 });
    }
    if (!hero.isPlayer || world.autoLearn) {
      autoLearnSkillsAndTalents(world, hero);
    }
  }
}

export function levelUpHeroSkill(
  world: WorldState,
  hero: InternalHero,
  slot: SkillSlotIndex | 4,
): SimActionResult {
  if (hero.skillPoints <= 0) {
    return { ok: false, reasonZh: "当前没有可用技能点" };
  }
  if (slot === 4) {
    if (hero.level < 9) {
      return { ok: false, reasonZh: "9 级起方可进行属性修炼", reasonEn: "Stat training unlocks at Lv.9" };
    }
    if (hero.trainingPoints >= 15) {
      return { ok: false, reasonZh: "属性修炼已达上限", reasonEn: "Stat training maxed" };
    }
    hero.trainingPoints++;
    hero.skillPoints--;
    recomputeHeroStats(hero);
    return { ok: true };
  }

  const skill = hero.heroDef.skills[slot]!;
  const curRank = hero.skillRanks[slot]!;
  if (curRank >= skill.maxRank) {
    return { ok: false, reasonZh: "该技能已达最高等级" };
  }
  const reqLevel = skill.learnLevels[curRank] ?? 99;
  if (hero.level < reqLevel) {
    return { ok: false, reasonZh: `需达到 ${reqLevel} 级方可升级` };
  }
  hero.skillRanks[slot] = curRank + 1;
  hero.skillPoints--;
  if (slot === 2) {
    recomputeHeroStats(hero);
  }
  return { ok: true };
}

export function selectHeroTalent(
  hero: InternalHero,
  tierIndex: 0 | 1 | 2 | 3,
  choiceIndex: 0 | 1,
): SimActionResult {
  const reqLevel = TALENT_UNLOCK_LEVELS[tierIndex]!;
  if (hero.level < reqLevel) {
    return { ok: false, reasonZh: `需达到 ${reqLevel} 级方可解锁该层天赋` };
  }
  if (hero.talents[tierIndex] !== -1) {
    return { ok: false, reasonZh: "该层天赋已选择" };
  }
  hero.talents[tierIndex] = choiceIndex;
  recomputeHeroStats(hero);
  return { ok: true };
}

export function autoLearnSkillsAndTalents(world: WorldState, hero: InternalHero): void {
  // Always try ultimate first, then defaultSkillOrder, then training
  let safety = 12;
  while (hero.skillPoints > 0 && safety-- > 0) {
    if (levelUpHeroSkill(world, hero, 3).ok) continue;
    let learned = false;
    for (let i = 0; i < hero.heroDef.defaultSkillOrder.length; i++) {
      const slot = hero.heroDef.defaultSkillOrder[i] as SkillSlotIndex;
      if (levelUpHeroSkill(world, hero, slot).ok) {
        learned = true;
        break;
      }
    }
    if (!learned) {
      if (!levelUpHeroSkill(world, hero, 4).ok) break;
    }
  }

  // Auto-select unlocked talents deterministically using hero build affinity
  for (let tier = 0; tier < 4; tier++) {
    const tIdx = tier as 0 | 1 | 2 | 3;
    if (hero.talents[tIdx] === -1 && hero.level >= TALENT_UNLOCK_LEVELS[tIdx]!) {
      const choice: 0 | 1 = (tier + hero.buildIndex) % 2 === 0 ? 0 : 1;
      selectHeroTalent(hero, tIdx, choice);
    }
  }
}

export interface ItemPurchasePlan {
  readonly ok: boolean;
  readonly reasonZh?: string;
  readonly effectiveCost: number;
  readonly consumedSlotIndices: readonly number[];
}

/**
 * Calculates effective gold cost after synthesis component deduction & single-boots check.
 */
export function planItemPurchase(hero: InternalHero, itemId: string): ItemPurchasePlan {
  const item = ITEMS_BY_ID.get(itemId);
  if (!item) {
    return { ok: false, reasonZh: "未找到该装备", effectiveCost: 0, consumedSlotIndices: [] };
  }

  const usedSlots = new Set<number>();
  const consumed: number[] = [];
  let deductedGold = 0;

  if (item.components) {
    for (let c = 0; c < item.components.length; c++) {
      const compId = item.components[c]!;
      const compDef = ITEMS_BY_ID.get(compId);
      if (!compDef) continue;
      for (let slot = 0; slot < hero.itemIds.length; slot++) {
        if (!usedSlots.has(slot) && hero.itemIds[slot] === compId) {
          usedSlots.add(slot);
          consumed.push(slot);
          deductedGold += compDef.cost;
          break;
        }
      }
    }
  }

  // Single-boots enforcement: disallow holding 2 different boots at once
  if (item.isBoots) {
    for (let slot = 0; slot < hero.itemIds.length; slot++) {
      if (usedSlots.has(slot)) continue;
      if (BOOTS_ITEM_IDS.has(hero.itemIds[slot]!)) {
        return {
          ok: false,
          reasonZh: "已穿戴战靴装备，请先出售原战靴",
          effectiveCost: Math.max(0, item.cost - deductedGold),
          consumedSlotIndices: consumed,
        };
      }
    }
  }

  const resultingSlots = hero.itemIds.length - consumed.length + 1;
  if (resultingSlots > MAX_INVENTORY_SLOTS) {
    return {
      ok: false,
      reasonZh: "行囊已满（最多 6 件装备）",
      effectiveCost: Math.max(0, item.cost - deductedGold),
      consumedSlotIndices: consumed,
    };
  }

  const effectiveCost = Math.max(0, item.cost - deductedGold);
  if (hero.gold < effectiveCost) {
    return {
      ok: false,
      reasonZh: `金币不足（还差 ${Math.ceil(effectiveCost - hero.gold)} 金）`,
      effectiveCost,
      consumedSlotIndices: consumed,
    };
  }

  return { ok: true, effectiveCost, consumedSlotIndices: consumed };
}

export function buyHeroItem(world: WorldState, hero: InternalHero, itemId: string): SimActionResult {
  const plan = planItemPurchase(hero, itemId);
  if (!plan.ok) {
    return { ok: false, ...(plan.reasonZh ? { reasonZh: plan.reasonZh } : {}) };
  }

  const prevItems = [...hero.itemIds];
  const consumedSet = new Set(plan.consumedSlotIndices);
  const nextItems: string[] = [];
  for (let i = 0; i < hero.itemIds.length; i++) {
    if (!consumedSet.has(i)) nextItems.push(hero.itemIds[i]!);
  }
  nextItems.push(itemId);

  hero.gold -= plan.effectiveCost;
  hero.itemIds = nextItems;
  hero.undoRecord = {
    itemId,
    goldSpent: plan.effectiveCost,
    prevItems,
    boughtAt: world.time,
  };
  recomputeHeroStats(hero);

  if (hero.id === world.playerId) {
    emitAudio(world, { kind: "buy_item", x: hero.x, z: hero.z, own: true, intensity: 0.75 });
  }
  return { ok: true };
}

export function sellHeroItem(hero: InternalHero, invSlot: number): SimActionResult {
  if (invSlot < 0 || invSlot >= hero.itemIds.length) {
    return { ok: false, reasonZh: "装备栏位无效" };
  }
  const item = ITEMS_BY_ID.get(hero.itemIds[invSlot]!);
  if (!item) {
    return { ok: false, reasonZh: "装备不存在" };
  }
  hero.itemIds.splice(invSlot, 1);
  hero.gold += item.sellValue;
  hero.undoRecord = null;
  recomputeHeroStats(hero);
  return { ok: true };
}

export function undoHeroPurchase(world: WorldState, hero: InternalHero): SimActionResult {
  if (!hero.undoRecord) {
    return { ok: false, reasonZh: "当前无可撤回的购买记录" };
  }
  if (world.time - hero.undoRecord.boughtAt > ITEM_UNDO_WINDOW_SEC) {
    hero.undoRecord = null;
    return { ok: false, reasonZh: "已超过 12 秒撤回时限" };
  }
  hero.gold += hero.undoRecord.goldSpent;
  hero.itemIds = [...hero.undoRecord.prevItems];
  hero.undoRecord = null;
  recomputeHeroStats(hero);
  return { ok: true };
}

export function buyHeroWard(
  world: WorldState,
  hero: InternalHero,
  wardKind: "ward_obs" | "ward_sentry",
): SimActionResult {
  const idx = wardKind === "ward_obs" ? 0 : 1;
  const wardDef = WARDS[idx]!;
  if (hero.wardCharges[idx]! >= wardDef.maxCarry) {
    return { ok: false, reasonZh: `${wardDef.nameZh}携带已达上限` };
  }
  if (hero.gold < wardDef.cost) {
    return { ok: false, reasonZh: "金币不足" };
  }
  hero.gold -= wardDef.cost;
  hero.wardCharges[idx] = hero.wardCharges[idx]! + 1;
  if (hero.id === world.playerId) {
    emitAudio(world, { kind: "buy_item", x: hero.x, z: hero.z, own: true, intensity: 0.6 });
  }
  return { ok: true };
}

export function getHeroBuybackCost(hero: InternalHero): number {
  let itemWorth = 0;
  for (let i = 0; i < hero.itemIds.length; i++) {
    const item = ITEMS_BY_ID.get(hero.itemIds[i]!);
    if (item) itemWorth += item.cost;
  }
  return Math.floor(145 + hero.level * 31 + itemWorth * 0.045);
}

export function executeHeroBuyback(world: WorldState, hero: InternalHero): SimActionResult {
  if (!hero.dead || hero.rising) {
    return { ok: false, reasonZh: "英雄存活或正在复生中" };
  }
  if (hero.buybackCooldownSec > 0) {
    return { ok: false, reasonZh: `圣光买活冷却中（${Math.ceil(hero.buybackCooldownSec)} 秒）`, reasonEn: `Buyback on cooldown (${Math.ceil(hero.buybackCooldownSec)}s)` };
  }
  const cost = getHeroBuybackCost(hero);
  if (hero.gold < cost) {
    return { ok: false, reasonZh: `金币不足（需要 ${cost} 金）` };
  }
  hero.gold -= cost;
  hero.buybackCooldownSec = world.pace.buybackCdSec;
  respawnHeroAtFountain(world, hero);
  emitVfx(world, {
    kind: "buyback",
    sourceId: hero.id,
    team: hero.team,
    heroIndex: hero.heroIndex,
    x: hero.x,
    z: hero.z,
    radius: 2.4,
    durationSec: 0.9,
    colorHex: "#FFD56B",
  });
  return { ok: true };
}

export function respawnHeroAtFountain(world: WorldState, hero: InternalHero): void {
  const fountain = hero.team === "azure" ? world.topology.fountains[0] : world.topology.fountains[1];
  const angle = (hero.heroIndex % 5) * ((Math.PI * 2) / 5);
  hero.x = fountain.position.x + Math.cos(angle) * 2.2;
  hero.z = fountain.position.z + Math.sin(angle) * 2.2;
  hero.y = world.topology.sampleGroundHeight(hero.x, hero.z);
  hero.elevationTier = world.topology.sampleElevationTier(hero.x, hero.z);
  hero.dead = false;
  hero.rising = false;
  hero.respawnRemainingSec = 0;
  hero.hp = hero.maxHp;
  hero.mp = hero.maxMp;
  hero.shield = 0;
  hero.shields.length = 0;
  hero.deathProgress = 0;
  hero.hasMoveGoal = false;
  hero.targetId = null;
  emitVfx(world, {
    kind: "spawn",
    sourceId: hero.id,
    team: hero.team,
    heroIndex: hero.heroIndex,
    x: hero.x,
    z: hero.z,
    radius: 1.8,
    durationSec: 0.65,
    colorHex: hero.team === "azure" ? "#6CE8DE" : "#FF8A65",
  });
}

export function getHeroQuickBuySuggestions(hero: InternalHero): readonly QuickBuySuggestion[] {
  const suggestions: QuickBuySuggestion[] = [];
  const seen = new Set<string>();
  const ownedCounts = new Map<string, number>();
  for (let i = 0; i < hero.itemIds.length; i++) {
    const id = hero.itemIds[i]!;
    ownedCounts.set(id, (ownedCounts.get(id) ?? 0) + 1);
  }

  for (let i = 0; i < hero.heroDef.recommendedItemIds.length && suggestions.length < 4; i++) {
    const recId = hero.heroDef.recommendedItemIds[i]!;
    if ((ownedCounts.get(recId) ?? 0) > 0) continue;
    const recDef = ITEMS_BY_ID.get(recId);
    if (!recDef) continue;

    // Skip boots recommendations if hero already owns upgraded boots not used as component
    const fullPlan = planItemPurchase(hero, recId);
    if (fullPlan.ok && !seen.has(recId)) {
      seen.add(recId);
      suggestions.push({
        itemId: recId,
        nameZh: recDef.nameZh,
        effectiveCost: fullPlan.effectiveCost,
        affordable: true,
        isComponentOf: null,
      });
      continue;
    }

    // Suggest first unowned component if full item is not yet affordable
    if (recDef.components && fullPlan.effectiveCost > hero.gold) {
      let addedComp = false;
      for (let c = 0; c < recDef.components.length; c++) {
        const compId = recDef.components[c]!;
        if ((ownedCounts.get(compId) ?? 0) > 0 || seen.has(compId)) continue;
        const compDef = ITEMS_BY_ID.get(compId);
        if (!compDef) continue;
        const compPlan = planItemPurchase(hero, compId);
        if (compPlan.ok || compPlan.effectiveCost > hero.gold) {
          seen.add(compId);
          suggestions.push({
            itemId: compId,
            nameZh: compDef.nameZh,
            effectiveCost: compPlan.effectiveCost,
            affordable: compPlan.ok,
            isComponentOf: recId,
          });
          addedComp = true;
          break;
        }
      }
      if (addedComp) continue;
    }

    if (!seen.has(recId) && fullPlan.reasonZh !== "已穿戴战靴装备，请先出售原战靴") {
      seen.add(recId);
      suggestions.push({
        itemId: recId,
        nameZh: recDef.nameZh,
        effectiveCost: fullPlan.effectiveCost,
        affordable: fullPlan.ok,
        isComponentOf: null,
      });
    }
  }

  return suggestions;
}

export function isTowerProtected(world: WorldState, tower: InternalTower): boolean {
  return isTowerProtectedCheck(world, tower);
}

export function isCoreProtected(world: WorldState, core: InternalCore): boolean {
  return isCoreProtectedCheck(world, core);
}
