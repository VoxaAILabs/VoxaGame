/**
 * Runespire Vale (圣符峡谷) — 1:1 Port of All 15 Heroes × 60 Skills × 30 Builds (`sm`) & Utilities
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import { HEROES } from "../data/heroes.ts";
import { RIVER_RUNES } from "../data/map-topology.ts";
import { UTILITIES_BY_KIND } from "../data/utilities.ts";
import type {
  SimActionResult,
  SkillAimPayload,
  SkillSlotIndex,
  UtilityKind,
  Vec2,
} from "../types.ts";
import {
  applyDamage,
  applyDisable,
  applyHeal,
  applyShield,
  awardExperience,
  awardGold,
  computeSkillStats,
  forEachWithin,
  getHeroPassiveValue,
  purifyUnit,
  type CombatCallbacks,
  type ComputedSkillStats,
} from "./combat.ts";
import {
  dist2,
  distSq2,
  findDashDestination,
  pointToSegmentDistSq,
  snapSafePoint,
} from "./nav.ts";
import {
  isBuilding,
  isHero,
  type SimUnit,
  type SimWorldState,
} from "./state.ts";

export interface SkillExecCallbacks extends CombatCallbacks {
  spawnHelper(owner: SimUnit, pos: Vec2, isTurret: boolean, dmg: number): SimUnit;
  beginRecall(hero: SimUnit): void;
  placeWard(wardIdx: 0 | 1, x: number, z: number, actor: SimUnit): SimActionResult;
}

export interface ResolvedCastPoint {
  readonly point: Vec2;
  readonly jumps: boolean;
  readonly tooFar: boolean;
  readonly skill: ComputedSkillStats;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Original `Df(hero, slot, targetX, targetZ)`: computes clamped/directed/dash cast destination.
 */
export function resolveCastDestination(
  world: SimWorldState,
  hero: SimUnit,
  slot: SkillSlotIndex,
  tx: number,
  tz: number,
): ResolvedCastPoint {
  const skill = computeSkillStats(hero, slot);
  const rawDist = Math.hypot(tx - hero.x, tz - hero.z);
  const dir: Vec2 =
    rawDist > 0.001
      ? { x: (tx - hero.x) / rawDist, z: (tz - hero.z) / rawDist }
      : { x: Math.sin(hero.angle), z: Math.cos(hero.angle) };
  const tooFarRaw = Boolean(skill.range && !skill.directed && !skill.jump && rawDist > skill.range + 0.01);
  const castLen = skill.directed ? skill.range : Math.min(skill.range, rawDist);

  let point: Vec2 = {
    x: hero.x + dir.x * castLen,
    z: hero.z + dir.z * castLen,
  };
  if (skill.jump) {
    point = findDashDestination(world.nav, hero, { x: tx, z: tz }, skill.range);
  } else if (skill.range && !skill.directed) {
    point = {
      x: clamp(point.x, -46, 46),
      z: clamp(point.z, -46, 46),
    };
    if ((hero.role === 7 && slot === 1) || (hero.role === 8 && slot === 3)) {
      point = snapSafePoint(world.nav, point.x, point.z);
    }
  } else if (!skill.range) {
    point = { x: hero.x, z: hero.z };
  }

  return {
    point,
    jumps: skill.jump,
    tooFar: tooFarRaw || (!skill.directed && dist2(point, hero) > skill.range + 0.03),
    skill,
  };
}

export function getUnitTargetError(
  hero: SimUnit,
  filter: "enemy" | "ally" | null,
  target: SimUnit | null | undefined,
  cb: CombatCallbacks,
): SimActionResult | null {
  if (!filter) return null;
  if (!isHero(target) || target!.dead || (target!.team === hero.team) !== (filter === "ally")) {
    return filter === "ally"
      ? { ok: false, reasonZh: "点选自己或友方英雄", reasonEn: "Target self or an allied champion" }
      : { ok: false, reasonZh: "点选一名敌方英雄", reasonEn: "Target an enemy champion" };
  }
  if (!cb.visible(target, hero.team as 0 | 1)) {
    return { ok: false, reasonZh: "目标不在视野内", reasonEn: "Target is not in vision" };
  }
  return null;
}

export function getSkillCastError(
  world: SimWorldState,
  hero: SimUnit,
  slot: SkillSlotIndex,
): SimActionResult | null {
  if (hero.dead || world.winner !== null) {
    return { ok: false, reasonZh: "英雄无法施法", reasonEn: "Champion cannot cast right now" };
  }
  if (slot !== 0 && slot !== 1 && slot !== 3) {
    return { ok: false, reasonZh: "被动技能自动生效", reasonEn: "Passive ability triggers automatically" };
  }
  if (!hero.ranks[slot]) {
    return slot === 3 && hero.level < 6
      ? { ok: false, reasonZh: "6 级可学习大招", reasonEn: "Ultimate unlocks at Lv.6" }
      : { ok: false, reasonZh: "尚未学习此技能", reasonEn: "Ability not learned yet" };
  }
  if (hero.stun > 0) return { ok: false, reasonZh: "眩晕中", reasonEn: "Stunned" };
  if (hero.challenged > 0) return { ok: false, reasonZh: "嘲讽中，无法施法", reasonEn: "Taunted — cannot cast" };
  if (hero.silence > 0) return { ok: false, reasonZh: "沉默中，无法施法", reasonEn: "Silenced — cannot cast" };
  if (slot === 1 && hero.anchor) {
    return hero.rooted > 0
      ? { ok: false, reasonZh: "定身中，无法回溯", reasonEn: "Rooted — cannot recall to anchor" }
      : null;
  }
  if (hero.cd[slot] > 0.001) {
    return { ok: false, reasonZh: "技能冷却中", reasonEn: "Ability on cooldown" };
  }
  const stats = computeSkillStats(hero, slot);
  if ((stats.jump || stats.target === "enemy") && hero.rooted > 0) {
    return { ok: false, reasonZh: "定身中，无法位移", reasonEn: "Rooted — cannot dash" };
  }
  if (hero.mp < stats.cost) {
    return { ok: false, reasonZh: "法力不足", reasonEn: "Not enough mana" };
  }
  return null;
}

export function relocateUnit(
  world: SimWorldState,
  u: SimUnit,
  dest: Vec2,
  clearPlayerOrder = false,
): void {
  u.x = dest.x;
  u.z = dest.z;
  u.nav = null;
  u.bypass = null;
  u.speed = 0;
  u.recall = 0;
  if (clearPlayerOrder && u === world.player) {
    world.order = null;
  }
}

export function forEachAlong(
  world: SimWorldState,
  from: Vec2,
  to: Vec2,
  radius: number,
  fn: (u: SimUnit) => void,
): void {
  for (let i = 0; i < world.units.length; i++) {
    const u = world.units[i]!;
    if (
      !u.dead &&
      !isBuilding(u) &&
      u.type !== "ward" &&
      pointToSegmentDistSq(u.x, u.z, from, to) <= (radius + u.body * 0.45) ** 2
    ) {
      fn(u);
    }
  }
}

/**
 * 1:1 port of original `sm.skill(hero, slot, tx, tz, targetId)`.
 */
export function executeHeroSkillRaw(
  world: SimWorldState,
  hero: SimUnit,
  slot: SkillSlotIndex,
  txInput: number,
  tzInput: number,
  targetId: number | undefined,
  cb: SkillExecCallbacks,
): SimActionResult {
  const err = getSkillCastError(world, hero, slot);
  if (err) return err;

  const role = hero.role;
  const isQ = slot === 0;
  const isW = slot === 1;
  const isR = slot === 3;
  const build0 = isQ && hero.path === 0;
  const build1 = isW && hero.path === 1;
  const targetFilter = computeSkillStats(hero, slot).target;
  let targetUnit: SimUnit | null = targetFilter && targetId !== undefined ? (world.byId.get(targetId) ?? null) : null;

  // Smart fallback for unit-targeted skills if caller passed coordinates instead of exact entity ID
  if (targetFilter && !targetUnit) {
    const candidates = world.heroes.filter(
      (h) =>
        !h.dead &&
        (h.team === hero.team) === (targetFilter === "ally") &&
        cb.visible(h, hero.team as 0 | 1),
    );
    let best: SimUnit | null = null;
    let bestD2 = Infinity;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i]!;
      const d2 = (c.x - txInput) ** 2 + (c.z - tzInput) ** 2;
      if (d2 < bestD2) {
        bestD2 = d2;
        best = c;
      }
    }
    if (best) targetUnit = best;
  }

  let tx = txInput;
  let tz = tzInput;
  if (targetFilter) {
    const uErr = getUnitTargetError(hero, targetFilter, targetUnit, cb);
    if (uErr) return uErr;
    tx = targetUnit!.x;
    tz = targetUnit!.z;
  }

  const baseDef = HEROES[role]!.skills[slot];
  if (!baseDef.range) {
    tx = hero.x;
    tz = hero.z;
  }
  if (!Number.isFinite(tx) || !Number.isFinite(tz)) {
    return { ok: false, reasonZh: "请选择施法位置", reasonEn: "Invalid cast position" };
  }

  const { point: dest, jumps, tooFar, skill } = resolveCastDestination(world, hero, slot, tx, tz);
  if (tooFar) {
    return { ok: false, reasonZh: "超出施法距离", reasonEn: "Target out of cast range" };
  }
  if (jumps && dist2(hero, dest) < 0.12 && !(role === 1 || role === 3)) {
    return { ok: false, reasonZh: "请选择可到达的落点", reasonEn: "Choose a reachable landing spot" };
  }

  const origin: Vec2 = { x: hero.x, z: hero.z };
  const rad = skill.radius;
  const val = skill.value;
  const rank = skill.rank;
  const windup = jumps
    ? 0.12
    : isR
      ? role === 9
        ? 0.62
        : 0.4
      : isQ
        ? role === 7
          ? 0.52
          : 0.23
        : 0.1;

  const isEnemy = (u: SimUnit): boolean => u.team !== hero.team;
  const dealSpell = (u: SimUnit, dmg: number): void =>
    applyDamage(world, hero, u, dmg, true, false, false, cb);
  const healUnit = (u: SimUnit, amount: number): void =>
    applyHeal(hero, u, amount, false, cb);
  const ccUnit = (
    u: SimUnit,
    kind: "stun" | "slow" | "silence" | "rooted" | "challenged",
    dur: number,
  ): boolean => applyDisable(u, kind, dur);

  // Vesper (role 10) W second-stage anchor recast
  if (isW && hero.anchor) {
    const anchor = hero.anchor;
    hero.anchor = null;
    hero.undo = null;
    hero.veil = 0;
    hero.castAt = world.time;
    hero.castSlot = slot;
    relocateUnit(world, hero, anchor, true);
    cb.emit("cast", hero, null, {
      x: hero.x,
      z: hero.z,
      slot,
      fromX: origin.x,
      fromZ: origin.z,
      duration: 0.12,
      radius: rad,
      jump: true,
    });
    healUnit(hero, Math.min(anchor.value, anchor.hp - hero.hp) / (1 + hero.renew));
    if (build1) applyShield(hero, 210, 3.5);
    cb.emit("pulse", hero, null, { x: origin.x, z: origin.z, radius: 1.4, slot });
    return { ok: true };
  }

  // Spend mana, start CD, face target, trigger jump if dash/blink
  hero.mp -= skill.cost;
  hero.cd[slot] = skill.cd;
  hero.veil = 0;
  hero.undo = null;
  hero.recall = 0;
  hero.castAt = world.time;
  hero.castSlot = slot;
  if (distSq2(hero, dest) > 0.01) {
    hero.angle = Math.atan2(dest.x - hero.x, dest.z - hero.z);
  }
  if (jumps) {
    relocateUnit(world, hero, dest, true);
  }
  if (hero === world.player) {
    world.hold = false;
  }

  cb.emit("cast", hero, null, {
    x: dest.x,
    z: dest.z,
    slot,
    fromX: origin.x,
    fromZ: origin.z,
    duration: windup,
    radius: rad,
    line: skill.line,
    jump: jumps,
  });

  const delayedWithin = (
    center: Vec2,
    r: number,
    fn: (u: SimUnit) => void,
    delay = windup,
  ): void => {
    cb.after(delay, () => forEachWithin(world, center, r, fn));
  };

  const hitEnemy = (u: SimUnit, dmg: number, stunSec = 0, slowSec = 0): void => {
    if (!isEnemy(u)) return;
    if (stunSec > 0) ccUnit(u, "stun", stunSec);
    if (slowSec > 0) ccUnit(u, "slow", slowSec);
    dealSpell(u, dmg);
  };

  const emitPulse = (pt: Vec2, r: number, type = "pulse"): void => {
    cb.emit(type, hero, null, { x: pt.x, z: pt.z, slot, radius: r });
  };

  const delayedEcho = (mult: number, extraDelay: number): void => {
    cb.after(windup + extraDelay, () => {
      emitPulse(dest, rad, role === 0 ? "echo" : "pulse");
      forEachWithin(world, dest, rad, (u) => hitEnemy(u, val * mult));
    });
  };

  switch (role) {
    // 0: Elara — Frost Archmage
    case 0:
      if (isQ) {
        delayedWithin(dest, rad, (u) => hitEnemy(u, val, 0, 1.8 + 0.24 * rank));
        if (build0) delayedEcho(0.55, 0.65);
      } else if (isW) {
        applyShield(hero, val, 3.5);
        if (build1) {
          emitPulse(origin, 3.1, "frostTrail");
          forEachWithin(world, origin, 3.1, (u) => {
            if (isEnemy(u)) ccUnit(u, "stun", 1);
          });
        }
      } else {
        delayedWithin(dest, rad, (u) => hitEnemy(u, val, 1.58 + rank * 0.26));
      }
      break;

    // 1: Theron — Dragon-Knight
    case 1:
      if (isQ) {
        delayedWithin(dest, rad, (u) => hitEnemy(u, val, build0 ? 0.75 : 0));
      } else if (isW) {
        applyShield(hero, val, 4.2);
        delayedWithin(dest, rad, (u) => {
          if (isEnemy(u) && build1 && isHero(u)) {
            healUnit(hero, hero.maxHp * 0.12);
          }
          hitEnemy(u, val * 0.61);
        });
      } else {
        delayedWithin(dest, rad, (u) => hitEnemy(u, val, 1.35 + rank * 0.29));
      }
      break;

    // 2: Lyra — Woodland Ranger
    case 2:
      if (isQ) {
        delayedWithin(dest, rad, (u) => hitEnemy(u, val, 0, build0 ? 2 : 0));
      } else if (isW) {
        if (build1) hero.charges = 3;
      } else {
        delayedWithin(dest, rad, (u) => hitEnemy(u, val, 1.51 + rank * 0.31));
      }
      break;

    // 3: Kael — Shadow Assassin
    case 3:
      if (isW) {
        applyShield(hero, val, 3.7);
        if (build1) applyShield(hero, val * 1.5, 3.7);
      }
      delayedWithin(dest, rad, (u) => {
        if (!isEnemy(u)) return;
        if (build0 && isHero(u) && u.hp < u.maxHp * 0.45 && world.time >= hero.resetAt) {
          hero.resetAt = world.time + 6;
          hero.cd[0] = 0;
          cb.emit("refresh", hero, hero);
        }
        const dmg = isR ? val * (1 + (1 - u.hp / u.maxHp) * 0.86) : isW ? val * 0.77 : val;
        hitEnemy(u, dmg, 0, build1 ? 2.5 : 0);
      });
      break;

    // 4: Aldric — Dawn Paladin
    case 4:
      delayedWithin(dest, rad, (u) => {
        if (isEnemy(u)) {
          if (isW) {
            if (build1) hitEnemy(u, 150);
          } else {
            hitEnemy(u, val, isQ ? 1 + rank * 0.13 : 0);
          }
        } else {
          if (build0 && isHero(u)) applyShield(u, 180, 4);
          if (!isQ) healUnit(u, val);
        }
      });
      break;

    // 5: Serina — Tide Priestess
    case 5:
      if (isQ) {
        cb.after(windup, () => forEachAlong(world, origin, dest, rad, (u) => hitEnemy(u, val, 0, 1.8)));
        cb.after(windup + 0.58, () => {
          cb.emit("beam", hero, null, {
            x: origin.x,
            z: origin.z,
            fromX: dest.x,
            fromZ: dest.z,
            radius: rad,
            slot,
          });
          forEachAlong(world, origin, dest, rad, (u) => {
            if (isEnemy(u)) {
              if (build0) dealSpell(u, val * 0.45);
            } else {
              healUnit(u, val * 0.72);
            }
          });
        });
      } else if (isW) {
        for (let tickIdx = 0; tickIdx < 4; tickIdx++) {
          cb.after(windup + tickIdx, () => {
            emitPulse(dest, rad);
            forEachWithin(world, dest, rad, (u) => {
              if (isEnemy(u)) hitEnemy(u, val * 0.68, 0, build1 ? 1.18 : 0);
              else healUnit(u, val);
            });
          });
        }
      } else {
        delayedWithin(dest, rad, (u) => {
          if (!isEnemy(u)) return;
          if (!u.boss && !u.immune && !u.parry && u.type !== "turret") {
            relocateUnit(world, u, findDashDestination(world.nav, u, dest, dist2(u, dest) * 0.71));
          }
          hitEnemy(u, val, 1.2 + 0.3 * rank);
        });
      }
      break;

    // 6: Valerian — Crimson Lancer
    case 6:
      if (isQ) {
        cb.after(windup, () =>
          forEachAlong(world, origin, dest, rad, (u) => {
            if (!isEnemy(u)) return;
            const freshBleed = u.bleed <= 0;
            u.bleed = 3.2;
            hitEnemy(u, val * (!freshBleed && build0 ? 1.5 : 1));
            for (let bTick = 1; bTick <= 3; bTick++) {
              cb.after(bTick, () => {
                if (!u.dead && u.bleed > 0) dealSpell(u, val * 0.2);
              });
            }
          }),
        );
      } else if (isW) {
        hero.parry = 1.6;
        hero.counter = val;
      } else {
        applyShield(hero, val * 0.82, 5);
        cb.after(windup, () =>
          forEachAlong(world, origin, dest, rad, (u) => hitEnemy(u, val, 1.15 + rank * 0.34)),
        );
      }
      break;

    // 7: Garrick — Runesmith Artificer
    case 7:
      if (isQ) {
        delayedWithin(dest, rad, (u) => hitEnemy(u, val, 0, 1.3));
        if (build0) delayedEcho(0.45, 0.8);
      } else if (isW) {
        cb.spawnHelper(hero, dest, true, val * (build1 ? 1.4 : 1));
      } else {
        for (let waveIdx = 0; waveIdx < 4; waveIdx++) {
          cb.after(windup + waveIdx * 0.58, () => {
            emitPulse(dest, rad);
            forEachWithin(world, dest, rad, (u) => hitEnemy(u, val, waveIdx === 3 ? 0.78 : 0));
          });
        }
      }
      break;

    // 8: Oakveil — Elder Archdruid
    case 8:
      if (isQ) {
        delayedWithin(dest, rad, (u) => {
          if (!isEnemy(u)) return;
          ccUnit(u, "rooted", 1.24 + 0.19 * rank + (build0 ? 0.8 : 0));
          dealSpell(u, val);
        });
      } else if (isW) {
        applyShield(hero, val, 5);
        hero.mirror = 5;
        hero.thorns = 0.18 + 0.045 * rank;
        if (build1) {
          forEachWithin(world, origin, 6, (u) => {
            if (!isEnemy(u)) healUnit(u, val * 0.7);
          });
        }
      } else {
        delayedWithin(dest, rad, (u) => {
          if (!isEnemy(u)) healUnit(u, val);
        });
        for (const ox of [-1, 1] as const) {
          cb.spawnHelper(hero, { x: dest.x + ox, z: dest.z }, false, 58 + 33 * rank);
        }
      }
      break;

    // 9: Torvin — Stormlord
    case 9:
      if (isQ) {
        const hitSet = new Set<SimUnit>();
        const bounce = (fromPt: Vec2, searchCenter: Vec2, searchRad: number, hop: number): void => {
          let best: SimUnit | null = null;
          let bestD2 = Infinity;
          forEachWithin(world, searchCenter, searchRad, (u) => {
            if (isEnemy(u) && !hitSet.has(u) && distSq2(u, searchCenter) < bestD2) {
              best = u;
              bestD2 = distSq2(u, searchCenter);
            }
          });
          if (!best) return;
          const target: SimUnit = best;
          hitSet.add(target);
          cb.emit("beam", hero, target, {
            fromX: fromPt.x,
            fromZ: fromPt.z,
            radius: 0.32,
            slot,
          });
          dealSpell(target, val * (build0 ? 1 : 0.82 ** hop));
          if (hop < 2 + rank) {
            cb.after(0.12, () => bounce(target, target, 5.8, hop + 1));
          }
        };
        cb.after(windup, () => bounce(origin, dest, rad, 0));
      } else if (isW) {
        if (build1) applyShield(hero, val, 3.5);
        cb.after(0.6, () => {
          emitPulse(origin, rad);
          forEachWithin(world, origin, rad, (u) => hitEnemy(u, val, 0, 1.5));
        });
      } else {
        cb.after(windup, () =>
          forEachAlong(world, origin, dest, rad, (u) => {
            if (isEnemy(u)) {
              ccUnit(u, "silence", 1.85 + 0.35 * rank);
              dealSpell(u, val);
            }
          }),
        );
      }
      break;

    // 10: Vesper — Astral Chronomancer
    case 10:
      if (isQ) {
        delayedWithin(dest, rad, (u) => {
          if (!isEnemy(u)) return;
          const markPt: Vec2 = { x: u.x, z: u.z };
          ccUnit(u, "slow", 1.25);
          u.trail = { x: markPt.x, z: markPt.z, until: world.time + 1.25 };
          cb.after(1.25, () => {
            if (u.dead || !u.trail) return;
            u.trail = null;
            if (!u.boss && !u.immune && !u.parry && u.type !== "turret") {
              relocateUnit(world, u, markPt);
            }
            if (build0) ccUnit(u, "silence", 1.2);
            emitPulse(markPt, 1.45);
            dealSpell(u, val);
          });
        });
      } else if (isW) {
        hero.anchor = {
          x: origin.x,
          z: origin.z,
          hp: hero.hp,
          value: val,
          until: world.time + 4,
        };
      } else {
        delayedWithin(dest, rad, (u) => {
          if (isEnemy(u)) {
            ccUnit(u, "rooted", 2);
            ccUnit(u, "silence", 2);
          }
        });
        cb.after(windup, () =>
          cb.emit("field", hero, null, { x: dest.x, z: dest.z, slot, radius: rad, duration: 2 }),
        );
        delayedEcho(1, 2);
      }
      break;

    // 11: Bastian — Iron Colossus
    case 11:
      if (isQ) {
        cb.after(windup, () =>
          forEachAlong(world, origin, dest, rad, (u) => {
            if (!isEnemy(u)) return;
            const scale = 2.8 / (skill.range || 1);
            if (!u.boss && !u.immune && !u.parry && u.type !== "turret") {
              relocateUnit(
                world,
                u,
                findDashDestination(
                  world.nav,
                  u,
                  {
                    x: u.x + (dest.x - origin.x) * scale,
                    z: u.z + (dest.z - origin.z) * scale,
                  },
                  2.8,
                ),
              );
            }
            hitEnemy(u, val, build0 ? 0.75 : 0);
          }),
        );
      } else if (isW) {
        applyShield(hero, val, 4);
        forEachWithin(world, origin, rad, (u) => {
          if (!isEnemy(u) || u.type === "turret") return;
          if (ccUnit(u, "challenged", build1 ? 1.75 : 1.1)) {
            u.challenger = hero;
            u.turnAt = 0;
          }
        });
      } else {
        cb.emit("field", hero, null, {
          x: dest.x,
          z: dest.z,
          slot,
          radius: rad,
          duration: windup + 1.42,
        });
        for (let k = 0; k < 3; k++) {
          cb.after(windup + 0.71 * k, () => {
            emitPulse(dest, rad);
            forEachWithin(world, dest, rad, (u) => hitEnemy(u, val, k === 0 ? 0.85 : 0, k > 0 ? 1.1 : 0));
          });
        }
      }
      break;

    // 12: Soraya — Solaris Dancer
    case 12:
      if (isQ) {
        cb.after(windup, () => forEachAlong(world, origin, dest, rad, (u) => hitEnemy(u, val)));
        cb.after(0.65, () => {
          const cur: Vec2 = { x: hero.x, z: hero.z };
          cb.emit("beam", hero, null, {
            x: cur.x,
            z: cur.z,
            fromX: dest.x,
            fromZ: dest.z,
            radius: rad,
            slot,
          });
          forEachAlong(world, dest, cur, rad, (u) => hitEnemy(u, val, 0, build0 ? 2 : 0));
        });
      } else if (isW) {
        hero.feather = 4;
        hero.featherHaste = val / 100;
        if (build1) hero.hurry = Math.max(hero.hurry, 3);
      } else {
        hero.solar = 7;
        hero.solarPower = val;
      }
      break;

    // 13: Lucian — Arcane Duelist
    case 13:
      if (isQ) {
        delayedWithin(dest, rad, (u) => {
          if (!isEnemy(u)) return;
          u.ink = build0 ? 8 : 5;
          u.painter = hero;
          hitEnemy(u, val, 0, 1.55);
        });
      } else if (isW) {
        cb.after(windup, () =>
          forEachAlong(world, origin, dest, rad, (u) => {
            if (!isEnemy(u)) return;
            if (u.ink > 0 && u.painter === hero) {
              ccUnit(u, "rooted", 1.4);
              if (build1 && isHero(u)) healUnit(hero, 180);
            }
            dealSpell(u, val);
          }),
        );
      } else if (targetUnit) {
        const hasMark = targetUnit.ink > 0 && targetUnit.painter === hero;
        if (dist2(hero, targetUnit) > 1.2) {
          relocateUnit(world, hero, findDashDestination(world.nav, targetUnit, hero, 1.2), true);
        }
        if (hasMark) {
          targetUnit.ink = 0;
          if (hero.cd[1] > 0) {
            hero.cd[1] = 0;
            cb.emit("refresh", hero, hero, { slot: 1 });
          }
        }
        cb.emit("beam", hero, targetUnit, {
          fromX: origin.x,
          fromZ: origin.z,
          radius: 0.66,
          slot,
        });
        dealSpell(targetUnit, val * (hasMark ? 1.55 : 1));
      }
      break;

    // 14: Aurelia — Seraphic Harpist
    case 14:
      if (isQ) {
        cb.after(windup, () =>
          forEachAlong(world, origin, dest, rad, (u) => {
            if (isEnemy(u)) {
              ccUnit(u, "silence", build0 ? 2.5 : 1.6);
              dealSpell(u, val);
            }
          }),
        );
      } else if (isW && targetUnit) {
        purifyUnit(targetUnit);
        applyShield(targetUnit, val, 4);
        if (build1) healUnit(targetUnit, 185);
        cb.emit("beam", hero, targetUnit, {
          fromX: origin.x,
          fromZ: origin.z,
          radius: 0.34,
          slot,
        });
      } else {
        for (let i = 0; i < world.heroes.length; i++) {
          const ally = world.heroes[i]!;
          if (!ally.dead && !isEnemy(ally)) {
            healUnit(ally, val);
            ally.hurry = Math.max(ally.hurry, 5);
            emitPulse({ x: ally.x, z: ally.z }, 1.9);
          }
        }
      }
      break;
  }

  return { ok: true };
}

/**
 * Wrapper converting `SkillAimPayload` into `executeHeroSkillRaw`.
 */
export function executeHeroSkill(
  world: SimWorldState,
  hero: SimUnit,
  slot: SkillSlotIndex,
  aim: SkillAimPayload,
  cb: SkillExecCallbacks,
): SimActionResult {
  if (aim.canceled) {
    return { ok: false, reasonZh: "已取消施法", reasonEn: "Cast canceled" };
  }
  const stats = computeSkillStats(hero, slot);
  let tx = aim.targetX;
  let tz = aim.targetZ;
  if (!Number.isFinite(tx) || !Number.isFinite(tz)) {
    const dLen = Math.hypot(aim.dirX, aim.dirZ) || 1;
    const dist = stats.range || 0;
    tx = hero.x + (aim.dirX / dLen) * dist;
    tz = hero.z + (aim.dirZ / dLen) * dist;
  }
  return executeHeroSkillRaw(world, hero, slot, tx, tz, aim.targetEntityId, cb);
}

/**
 * 1:1 port of original `sm.triggerPassive(attacker, target)`.
 */
export function triggerHeroPassive(
  world: SimWorldState,
  attacker: SimUnit,
  target: SimUnit,
  cb: CombatCallbacks,
): void {
  const val = getHeroPassiveValue(attacker);
  if (!val || target.team === attacker.team || isBuilding(target) || target.type === "ward") {
    return;
  }
  attacker.hits += 1;

  switch (attacker.role) {
    case 0:
      if (!attacker.dead) attacker.mp = Math.min(attacker.maxMp, attacker.mp + val);
      break;
    case 5:
    case 14:
      if (attacker.hits % 3 === 0) {
        let lowest: SimUnit | null = null;
        let lowestRatio = 2;
        for (let i = 0; i < world.heroes.length; i++) {
          const ally = world.heroes[i]!;
          if (
            !ally.dead &&
            ally.team === attacker.team &&
            distSq2(ally, attacker) <= 121 &&
            ally.hp / ally.maxHp < lowestRatio
          ) {
            lowestRatio = ally.hp / ally.maxHp;
            lowest = ally;
          }
        }
        if (lowest) {
          if (attacker.role === 5) applyShield(lowest, val, 4);
          else applyHeal(attacker, lowest, val, false, cb);
        }
      }
      break;
    case 6:
    case 9:
      if (attacker.hits % (attacker.role === 6 ? 3 : 4) === 0) {
        const dmg = attacker.role === 6 ? val * 0.01 * attacker.damage : val;
        cb.emit("pulse", attacker, target, { radius: 3.25, slot: 2 });
        forEachWithin(world, target, 3.25, (u) => {
          if (u.team !== attacker.team) {
            applyDamage(world, attacker, u, dmg, true, false, false, cb);
          }
        });
      }
      break;
    case 10:
      if (attacker.hits % 4 === 0) {
        applyDamage(world, attacker, target, val, true, false, false, cb);
        attacker.mp = Math.min(attacker.maxMp, attacker.mp + val * 0.2);
        cb.emit("pulse", attacker, target, { radius: 1.4, slot: 2 });
      }
      break;
    case 12: {
      const bounced = new Set<SimUnit>([target]);
      let cur = target;
      const hops = attacker.solar > 0 ? 2 : 1;
      for (let h = 0; h < hops; h++) {
        let next: SimUnit | null = null;
        let bestD2 = Infinity;
        forEachWithin(world, cur, 6.8, (u) => {
          if (
            u.team !== attacker.team &&
            !bounced.has(u) &&
            distSq2(cur, u) < bestD2 &&
            cb.visible(u, attacker.team as 0 | 1)
          ) {
            next = u;
            bestD2 = distSq2(cur, u);
          }
        });
        if (!next) break;
        const nextUnit: SimUnit = next;
        cb.emit("beam", attacker, nextUnit, {
          fromX: cur.x,
          fromZ: cur.z,
          radius: 0.27,
          slot: 2,
        });
        applyDamage(
          world,
          attacker,
          nextUnit,
          (attacker.damage + (attacker.solar > 0 ? attacker.solarPower : 0)) * val * 0.01,
          false,
          false,
          false,
          cb,
        );
        bounced.add(nextUnit);
        cur = nextUnit;
      }
      break;
    }
    case 13:
      if (world.time >= attacker.resetAt) {
        attacker.resetAt = world.time + 5;
        applyDamage(world, attacker, target, val, true, false, false, cb);
        applyHeal(attacker, attacker, val * 0.45, false, cb);
        cb.emit("pulse", attacker, target, { radius: 1.5, slot: 2 });
      }
      break;
    case 7:
      attacker.cd[0] = Math.max(0, attacker.cd[0] - val);
      attacker.cd[1] = Math.max(0, attacker.cd[1] - val);
      break;
  }
}

/**
 * Honor-of-Kings Universal Utilities (`recall`, `heal`, `flash`, `ward_obs`, `ward_sentry`).
 */
export function executeUtility(
  world: SimWorldState,
  hero: SimUnit,
  kind: UtilityKind,
  aim: SkillAimPayload | undefined,
  cb: SkillExecCallbacks,
): SimActionResult {
  if (world.winner !== null || hero.dead) {
    return { ok: false, reasonZh: "等待复活", reasonEn: "Wait for respawn" };
  }
  if (hero.stun > 0) return { ok: false, reasonZh: "眩晕中", reasonEn: "Stunned" };
  if (hero.challenged > 0) return { ok: false, reasonZh: "嘲讽中", reasonEn: "Taunted" };

  if (kind === "recall") {
    if (hero.recall > 0) {
      hero.recall = 0;
      return { ok: true };
    }
    world.hold = false;
    world.order = null;
    world.joyActive = false;
    cb.beginRecall(hero);
    return { ok: true };
  }

  if (kind === "ward_obs" || kind === "ward_sentry") {
    const wardIdx: 0 | 1 = kind === "ward_sentry" ? 1 : 0;
    const def = UTILITIES_BY_KIND[kind];
    let wx = aim?.targetX;
    let wz = aim?.targetZ;
    if (wx === undefined || wz === undefined || !Number.isFinite(wx + wz)) {
      const ang = hero.angle;
      const cand = snapSafePoint(world.nav, hero.x + Math.sin(ang) * Math.min(4.2, def.range), hero.z + Math.cos(ang) * Math.min(4.2, def.range), 0.35);
      wx = cand.x;
      wz = cand.z;
    }
    return cb.placeWard(wardIdx, wx, wz, hero);
  }

  const def = UTILITIES_BY_KIND[kind];
  if ((hero.utilityCd[kind] ?? 0) > 0.05) {
    return { ok: false, reasonZh: "冷却中", reasonEn: "On cooldown" };
  }

  if (kind === "heal") {
    hero.utilityCd.heal = def.cooldownSec;
    hero.undo = null;
    hero.recall = 0;
    const healAmt = 140 + hero.level * 18;
    forEachWithin(world, hero, def.radius || 6.5, (u) => {
      if (u.team === hero.team && isHero(u)) {
        applyHeal(hero, u, healAmt, false, cb);
        u.hurry = Math.max(u.hurry, 2.0);
      }
    });
    cb.emit("item", hero, hero, { x: hero.x, z: hero.z, fromX: hero.x, fromZ: hero.z, radius: 3.5, kind: "heal", duration: 0.25 });
    return { ok: true };
  }

  if (kind === "flash") {
    if (hero.rooted > 0) {
      return { ok: false, reasonZh: "定身中，无法闪现", reasonEn: "Rooted — cannot flash" };
    }
    const dx = aim ? (Number.isFinite(aim.targetX) ? aim.targetX - hero.x : aim.dirX * def.range) : Math.sin(hero.angle) * def.range;
    const dz = aim ? (Number.isFinite(aim.targetZ) ? aim.targetZ - hero.z : aim.dirZ * def.range) : Math.cos(hero.angle) * def.range;
    const rawDest: Vec2 = { x: hero.x + dx, z: hero.z + dz };
    const dest = findDashDestination(world.nav, hero, rawDest, def.range);
    const fromX = hero.x;
    const fromZ = hero.z;
    hero.utilityCd.flash = def.cooldownSec;
    hero.undo = null;
    hero.veil = 0;
    relocateUnit(world, hero, dest, true);
    cb.emit("item", hero, null, {
      x: dest.x,
      z: dest.z,
      fromX,
      fromZ,
      radius: 1.2,
      kind: "blink",
      duration: 0.14,
    });
    return { ok: true };
  }

  return { ok: false, reasonZh: "未知技能", reasonEn: "Unknown utility" };
}

/**
 * Applies river rune effect (original `checkRunes` body).
 */
export function applyRuneEffect(
  world: SimWorldState,
  hero: SimUnit,
  runeKindIdx: number,
  cb: CombatCallbacks,
): void {
  const idx = ((runeKindIdx % RIVER_RUNES.length) + RIVER_RUNES.length) % RIVER_RUNES.length;
  hero.runeLock = 20;
  if (idx === 0) {
    hero.wind = 20;
  } else if (idx === 1) {
    applyHeal(hero, hero, hero.maxHp * 0.35, false, cb);
    hero.mp = Math.min(hero.maxMp, hero.mp + hero.maxMp * 0.35);
    applyShield(hero, 250, 8);
  } else if (idx === 2) {
    hero.fury = 22;
  } else if (idx === 3) {
    hero.cd[0] = 0;
    hero.cd[1] = 0;
    hero.timeWarp = 18;
  } else if (idx === 4) {
    hero.veil = 18;
  } else if (idx === 5) {
    for (let i = 0; i < world.heroes.length; i++) {
      const ally = world.heroes[i]!;
      if (ally.team === hero.team) {
        awardGold(world, ally, 124);
        awardExperience(world, ally, 113, cb);
      }
    }
  }
}
