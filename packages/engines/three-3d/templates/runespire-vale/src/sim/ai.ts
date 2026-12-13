/**
 * Runespire Vale (圣符峡谷) — 1:1 Port of Original 4-Tier MOBA AI (`am`)
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import { ITEMS } from "../data/items.ts";
import type { LaneId, SimActionResult, SkillSlotIndex, Vec2 } from "../types.ts";
import {
  buyHeroItemByIndex,
  buyHeroWard,
  computeSkillStats,
  getActiveItemError,
  getRecommendedItemIndices,
  isEscortedByMinions,
  ITEM_PART_INDICES,
  planItemPurchaseByIndex,
  useHeroActiveItem,
} from "./combat.ts";
import { dist2, distSq2 } from "./nav.ts";
import {
  executeHeroSkillRaw,
  getSkillCastError,
  type SkillExecCallbacks,
} from "./skills-exec.ts";
import {
  inAttackRange,
  isAlive,
  isBuilding,
  isHero,
  isLaneCreep,
  type AiMissionState,
  type SimUnit,
  type SimWorldState,
  type TeamPlanState,
} from "./state.ts";
import { acquireOriginalTarget } from "./targeting.ts";

export interface AiCallbacks extends SkillExecCallbacks {
  walk(u: SimUnit, goal: Vec2, dt: number, maxSpeed?: number): boolean;
  shoot(attacker: SimUnit, target: SimUnit): void;
  route(u: SimUnit): Vec2;
  front(u: SimUnit): number;
  lanePoint(u: SimUnit, dist: number, side?: number): Vec2;
  nearestLane(pt: Vec2): LaneId;
}

const DASH_ESCAPE_ROLES = [0, 2, 9, 12, 13];
const LEAP_Q_ROLES = [1, 3];

const hpFrac = (u: SimUnit): number => u.hp / u.maxHp;
const ehpFrac = (u: SimUnit): number => (u.hp + u.shield) / u.maxHp;

function nearestTo<T extends Vec2>(list: readonly T[], origin: Vec2): T | null {
  let best: T | null = null;
  let bestD2 = Infinity;
  for (let i = 0; i < list.length; i++) {
    const item = list[i]!;
    const d2 = distSq2(item, origin);
    if (d2 < bestD2) {
      bestD2 = d2;
      best = item;
    }
  }
  return best;
}

function stepToward(from: Vec2, to: Vec2, dist: number): Vec2 {
  const d = dist2(from, to) || 1;
  return {
    x: from.x + ((to.x - from.x) * dist) / d,
    z: from.z + ((to.z - from.z) * dist) / d,
  };
}

function setMission(
  hero: SimUnit,
  now: number,
  kind: AiMissionState["kind"],
  goal: AiMissionState["goal"],
  duration: number,
  extra?: Partial<AiMissionState>,
): void {
  hero.mission = {
    kind,
    goal,
    until: now + duration,
    ...extra,
  };
}

/**
 * Original `am.shopBot(hero)`.
 */
export function shopBot(world: SimWorldState, hero: SimUnit, cb: AiCallbacks): void {
  hero.nextShop = world.time + 1.8 + cb.random() * 2.7;
  const targetIdx = getRecommendedItemIndices(hero, world.heroes)[0];
  if (targetIdx === undefined) return;
  const plan = planItemPurchaseByIndex(hero.items, targetIdx);
  if (!plan) return;
  if (hero.gold >= plan.cost) {
    buyHeroItemByIndex(world, hero, targetIdx, cb);
    return;
  }
  if (hero.items.length >= 5 || hero.gold < 225) return;
  const parts = ITEM_PART_INDICES[targetIdx] ?? [];
  for (let i = 0; i < parts.length; i++) {
    const pPlan = planItemPurchaseByIndex(hero.items, parts[i]!);
    if (
      pPlan &&
      !pPlan.blockedZh &&
      hero.gold >= pPlan.cost &&
      !pPlan.parts.some((c) => plan.parts.includes(c) && c !== pPlan.id)
    ) {
      buyHeroItemByIndex(world, hero, pPlan.id, cb);
      return;
    }
  }
}

/**
 * Original `am.teamIntent(team)`.
 */
export function updateTeamMacro(
  world: SimWorldState,
  team: 0 | 1,
  cb: AiCallbacks,
): TeamPlanState {
  if (!world.plans) {
    const empty = (): TeamPlanState => ({
      until: -1,
      defend: null,
      visible: [],
      push: -1,
      raiders: [],
      gatherUntil: 0,
      contest: false,
    });
    world.plans = [empty(), empty()];
  }
  const cur = world.plans[team];
  if (cur.until > world.time) return cur;

  const phase = world.time / world.mode.pace;
  const allies = world.heroes.filter((h) => h.team === team && !h.dead);
  const ownCore = world.cores[team];
  const visibleEnemies = world.heroes.filter(
    (h) => h.team !== team && !h.dead && cb.visible(h, team),
  );
  const coreThreats = world.units.filter(
    (u) =>
      u.team === 1 - team &&
      !u.dead &&
      distSq2(u, ownCore) < 17 * 17 &&
      (isHero(u) || isLaneCreep(u)) &&
      cb.visible(u, team),
  );
  const underSiege = coreThreats.length >= 2 || world.time - ownCore.lastHurt < 3;
  const defendPt = underSiege ? nearestTo(coreThreats, ownCore) ?? ownCore : null;

  const enemyTowersPerLane = [0, 1, 2].map(
    (lane) => world.towers.filter((t) => t.team !== team && !t.dead && t.lane === lane).length,
  );
  const bossAvailable = isAlive(world.boss) && !underSiege && phase < 315;
  const bossContested =
    bossAvailable &&
    cb.visible(world.boss, team) &&
    world.time - world.boss!.lastHurt < 3;
  const bossCandidates = bossAvailable
    ? allies
        .filter(
          (h) =>
            !h.retreat &&
            h.level >= 5 &&
            ehpFrac(h) > 0.54 &&
            dist2(h, world.pit) < (bossContested ? 65 : 48),
        )
        .sort((a, b) => dist2(a, world.pit) - dist2(b, world.pit))
        .slice(0, 3)
    : [];

  const shouldRaid =
    bossCandidates.length >= 2 &&
    (bossContested ||
      cur.gatherUntil > world.time ||
      cb.random() < 0.13 * bossCandidates[0]!.brain.objectiveWeight);
  const gatherUntil = shouldRaid
    ? Math.max(
        cur.gatherUntil || 0,
        bossContested
          ? world.time + 6
          : cur.gatherUntil > world.time
            ? cur.gatherUntil
            : world.time + 22,
      )
    : 0;

  const weakestLane = enemyTowersPerLane.indexOf(Math.min(...enemyTowersPerLane));
  const pushLane = enemyTowersPerLane[weakestLane]! < 2 ? weakestLane : phase > 175 ? 1 : -1;

  const next: TeamPlanState = {
    until: world.time + 2.6,
    defend: defendPt ? { x: defendPt.x, z: defendPt.z } : null,
    visible: visibleEnemies,
    push: pushLane,
    raiders: shouldRaid ? bossCandidates : [],
    gatherUntil,
    contest: bossContested,
  };
  world.plans[team] = next;
  return next;
}

function decideMission(
  world: SimWorldState,
  hero: SimUnit,
  plan: TeamPlanState,
  cb: AiCallbacks,
): void {
  const now = world.time;
  const phase = now / world.mode.pace;
  const objWeight = hero.brain.objectiveWeight;

  if (plan.defend && (phase > 65 || distSq2(hero, plan.defend) < 32 * 32) && objWeight > 0.25) {
    setMission(hero, now, "defend", { x: plan.defend.x, z: plan.defend.z }, 3.5);
    return;
  }

  const m = hero.mission;
  if (
    m &&
    (m.until < now ||
      (m.kind === "rune" && !m.goal.active) ||
      (m.kind === "hunt" && Boolean(m.victim?.dead)) ||
      (m.kind === "boss" && !isAlive(world.boss)) ||
      (m.kind === "assist" && Boolean(m.goal.dead)))
  ) {
    hero.mission = null;
  }

  if (plan.raiders.includes(hero) && hpFrac(hero) > 0.38 && now - hero.lastHeroHit > 0.65) {
    setMission(hero, now, "boss", world.pit, 8);
    return;
  }

  if (hero.mission || now < hero.roamAt) return;
  hero.roamAt = now + 5 + cb.random() * 10;
  if (cb.random() > objWeight || hpFrac(hero) < 0.51) return;

  const nearRune = nearestTo(
    world.runes.filter((r) => r.active && distSq2(hero, r) < 400),
    hero,
  );
  if (nearRune && hero.runeLock <= 0) {
    setMission(hero, now, "rune", nearRune, 6);
    return;
  }

  if (
    objWeight > 0.9 &&
    plan.push >= 0 &&
    phase > 143 &&
    now - hero.lastHeroHit > 2 &&
    world.heroes.filter((h) => h.team !== hero.team && h.dead).length >= 2
  ) {
    hero.lane = plan.push as LaneId;
    hero.roamAt = now + 12;
    return;
  }

  const hurtAllies = world.heroes.filter(
    (h) =>
      h.team === hero.team &&
      h !== hero &&
      !h.dead &&
      now - h.lastHeroHit < 3 &&
      distSq2(hero, h) > 121 &&
      distSq2(hero, h) < 1521 &&
      hpFrac(h) < 0.8,
  );
  const allyNeedHelp = nearestTo(hurtAllies, hero);
  if (allyNeedHelp) {
    setMission(hero, now, "assist", allyNeedHelp, 8.5);
    return;
  }

  if (plan.push >= 0 && phase >= 95 && (hero.tide > 0 || phase > 195 || cb.random() < 0.5)) {
    hero.lane = plan.push as LaneId;
    hero.roamAt = now + 18;
    return;
  }

  if (phase < 40) return;

  const gankTarget = nearestTo(
    plan.visible.filter(
      (h) =>
        isAlive(h) &&
        cb.visible(h, hero.team as 0 | 1) &&
        h.lane !== hero.lane &&
        hpFrac(h) < 0.7 &&
        distSq2(hero, h) < 2116,
    ),
    hero,
  );
  if (gankTarget) {
    const lane = cb.nearestLane(gankTarget);
    setMission(hero, now, "roam", { x: gankTarget.x, z: gankTarget.z }, 10, { lane });
    hero.lane = lane;
    return;
  }

  if (hero.lane !== hero.startLane && plan.push < 0) {
    hero.lane = hero.startLane;
  }
  if (phase > 215 || hero.level < 2 || now - hero.lastHeroHit < 4) return;
  const nearCamp = nearestTo(
    world.camps.filter((c) => distSq2(c, hero) < 441),
    hero,
  );
  if (nearCamp && cb.random() < 0.57) {
    setMission(hero, now, "hunt", nearCamp, 12);
  }
}

function botWard(world: SimWorldState, hero: SimUnit, cb: AiCallbacks): void {
  const phase = world.time / world.mode.pace;
  if (
    world.time - hero.lastWard < 31 ||
    phase < 16 ||
    hero.brain.objectiveWeight < 0.3 ||
    Math.abs(hero.z - hero.x) > 18
  ) {
    return;
  }
  hero.lastWard = world.time;
  const anchor = nearestTo<Vec2>([...world.runes, world.pit], hero);
  if (!anchor || distSq2(hero, anchor) > 256) return;
  const wardIdx: 0 | 1 = cb.random() < 0.4 ? 1 : 0;
  if (!hero.wards[wardIdx] && hero.gold > 550) {
    buyHeroWard(world, hero, wardIdx, cb);
  }
  if (!hero.wards[wardIdx]) return;
  const spot = stepToward(hero, anchor, Math.min(7, dist2(hero, anchor)));
  if (world.wards.some((w) => w.team === hero.team && w.kind === wardIdx && distSq2(w, spot) < 49)) {
    return;
  }
  cb.placeWard(wardIdx, spot.x, spot.z, hero);
}

function botItem(
  world: SimWorldState,
  hero: SimUnit,
  target: SimUnit | null,
  hurtAlly: SimUnit | null,
  escapePoint: Vec2 | null,
  cb: AiCallbacks,
): void {
  const isPriorityTarget = Boolean(target && (isHero(target) || target.boss));
  const selfLow = hpFrac(hero) < 0.56;

  for (let i = 0; i < hero.items.length; i++) {
    const item = ITEMS[hero.items[i]!];
    const active = item?.active;
    if (!active || getActiveItemError(world, hero, i)) continue;
    const kind = active.activeEffectKey;
    let aimPt: Vec2 | null = target;

    switch (kind) {
      case "tide":
        if (hero.mp > hero.maxMp - 148) continue;
        break;
      case "bloom":
      case "flame":
        if (!selfLow) continue;
        break;
      case "heal":
        if (!selfLow && !hurtAlly) continue;
        break;
      case "guard":
        if (!selfLow && !isPriorityTarget) continue;
        break;
      case "march":
        if (!isPriorityTarget && !isBuilding(target)) continue;
        break;
      case "blink":
        if (escapePoint) aimPt = escapePoint;
        else if (!isPriorityTarget || !target || dist2(hero, target) < hero.range + 3 || hero.range > 5) {
          continue;
        }
        break;
      case "shroud":
        if (!escapePoint) continue;
        break;
      case "frenzy":
        if (!isPriorityTarget || !target || !inAttackRange(hero, target) || !hero.cd[0] || (!hero.cd[3] && hero.ranks[3])) {
          continue;
        }
        break;
      case "reflect":
        if (!isPriorityTarget || !target || dist2(hero, target) > 9 || (!selfLow && world.time - hero.lastHurt > 1)) {
          continue;
        }
        break;
      case "reset":
        if (!isPriorityTarget || !hero.cd[0] || !hero.cd[1]) continue;
        break;
      case "cleanse":
        if (!hero.stun && !hero.challenged && !hero.silence && !hero.rooted) continue;
        break;
      case "execute":
        if (!isPriorityTarget || !target || hpFrac(target) > 0.4) continue;
        break;
      default:
        if (!isPriorityTarget || !target || escapePoint || (!target.boss && target.immune > 0)) continue;
    }

    const res: SimActionResult = useHeroActiveItem(world, hero, i, aimPt?.x, aimPt?.z, cb);
    if (res.ok) return;
  }
}

function botMagic(
  world: SimWorldState,
  hero: SimUnit,
  target: SimUnit | null,
  escapePoint: Vec2 | null,
  cb: AiCallbacks,
): void {
  const role = hero.role;
  const brain = hero.brain;
  const selfHp = hpFrac(hero);
  const isPriorityTarget = Boolean(target && (isHero(target) || target.boss));

  const hurtAlly =
    world.heroes
      .filter((h) => h.team === hero.team && !h.dead && distSq2(hero, h) < 49 && hpFrac(h) < 0.69)
      .sort((a, b) => hpFrac(a) - hpFrac(b))[0] ?? null;

  if (hero.items.length > 0 && cb.random() < brain.skillChance) {
    botItem(world, hero, target, hurtAlly, escapePoint, cb);
  }
  if (hero.silence > 0 || hero.castAfter > world.time || cb.random() > brain.skillChance) {
    return;
  }

  const tryCast = (slot: SkillSlotIndex, aim: Vec2 & { id?: number } = hero): boolean => {
    if (getSkillCastError(world, hero, slot)) return false;
    const res = executeHeroSkillRaw(world, hero, slot, aim.x, aim.z, aim.id, cb);
    if (!res.ok) return false;
    hero.castAfter = world.time + 0.17 + brain.reactionSec * 0.34;
    return true;
  };

  // Aurelia (14): global rescue ult & ally cleanse/shield
  if (role === 14) {
    const aliveAllies = world.heroes.filter((h) => !h.dead && h.team === hero.team);
    const endangered = aliveAllies.filter(
      (h) => hpFrac(h) < 0.58 || h.challenged > 0 || h.stun > 0 || h.silence > 0 || h.rooted > 0,
    );
    if (
      (endangered.filter((h) => hpFrac(h) < 0.58).length >= 2 ||
        aliveAllies.some((h) => hpFrac(h) < 0.28 && world.time - h.lastHeroHit < 2)) &&
      tryCast(3)
    ) {
      return;
    }
    const cleanseTarget = endangered
      .filter((h) => distSq2(hero, h) < 144)
      .sort((a, b) => hpFrac(a) - hpFrac(b))[0];
    if (cleanseTarget && tryCast(1, cleanseTarget)) return;
  }

  // Vesper anchor recall, support heals, and retreat escapes
  if (
    (role === 10 &&
      hero.anchor &&
      hero.anchor.hp - hero.hp > Math.min(hero.maxHp * 0.2, hero.anchor.value * 0.68) &&
      tryCast(1)) ||
    (hurtAlly && role === 4 && dist2(hero, hurtAlly) < 6 && tryCast(1)) ||
    (hurtAlly && role === 5 && tryCast(1, hurtAlly)) ||
    (hurtAlly && role === 8 && hero.path === 1 && tryCast(1)) ||
    (escapePoint &&
      ((DASH_ESCAPE_ROLES.includes(role) && tryCast(1, escapePoint)) ||
        (LEAP_Q_ROLES.includes(role) && tryCast(0, escapePoint)) ||
        ([1, 3, 6, 8, 11].includes(role) && tryCast(1)))) ||
    !isAlive(target) ||
    target.type === "ward" ||
    target.team === hero.team
  ) {
    return;
  }

  const dist = dist2(hero, target);
  if (isBuilding(target)) {
    if (dist < 11) {
      if (role === 8) tryCast(3, stepToward(hero, target, Math.min(7, dist * 0.55)));
      if (role === 7) tryCast(1, stepToward(hero, target, Math.min(6, dist * 0.48)));
    }
    return;
  }

  const isCreepTarget = !isPriorityTarget && target.type !== "beast";
  if (!isPriorityTarget && hero.mp / hero.maxMp < 0.44) return;

  const predictPos = (slot: SkillSlotIndex): Vec2 => {
    const stats = computeSkillStats(hero, slot);
    const spread = brain.aimSpread;
    const lead = spread < 0.8 ? (slot === 3 ? 0.33 : role === 7 ? 0.45 : 0.17) : 0;
    const spd = target.speed || 0;
    const pt: Vec2 = {
      x: target.x + Math.sin(target.angle) * spd * lead + (cb.random() - 0.5) * spread * 2,
      z: target.z + Math.cos(target.angle) * spd * lead + (cb.random() - 0.5) * spread * 2,
    };
    return stats.range && dist2(hero, pt) > stats.range
      ? stepToward(hero, pt, stats.range - 0.01)
      : pt;
  };

  const castPredicted = (slot: SkillSlotIndex): boolean => {
    if (getSkillCastError(world, hero, slot)) return false;
    const stats = computeSkillStats(hero, slot);
    if (dist > stats.range + stats.radius * 0.5) return false;
    return tryCast(slot, predictPos(slot));
  };

  if (
    role === 10 &&
    isPriorityTarget &&
    ((!hero.anchor && dist < 10 && selfHp > 0.4 && tryCast(1)) || (!target.trail && castPredicted(0)))
  ) {
    return;
  }
  if (role === 11 && dist < 4.65 && isHero(target) && tryCast(1)) return;
  if (role === 12 && isPriorityTarget && dist < 9 && !escapePoint && tryCast(3)) return;
  if (
    role === 12 &&
    isPriorityTarget &&
    dist < 8 &&
    !escapePoint &&
    hero.attackLeft > 0.14 &&
    tryCast(1, stepToward(target, hero, 8.3))
  ) {
    return;
  }

  if (role === 13 && isHero(target) && !escapePoint) {
    const marked = target.ink > 0 && target.painter === hero;
    if (
      ((hpFrac(target) < 0.29 || (marked && hero.cd[1] > 0 && hpFrac(target) < 0.8)) && tryCast(3, target)) ||
      (marked && castPredicted(1)) ||
      (marked && tryCast(3, target)) ||
      (!marked && hero.cd[3] > 0 && selfHp < 0.48 && tryCast(1, world.cores[hero.team as 0 | 1]))
    ) {
      return;
    }
  }

  if (role === 6 && dist < 4.5 && isPriorityTarget && tryCast(1)) return;
  if ([1, 3, 8].includes(role) && dist < (role === 8 ? 7 : 3.85) && (isPriorityTarget || selfHp < 0.76) && tryCast(1)) {
    return;
  }
  if (role === 7 && dist < 12 && tryCast(1, stepToward(hero, target, Math.min(5.7, dist * 0.48)))) return;
  if (role === 5 && isPriorityTarget && castPredicted(1)) return;
  if (
    isPriorityTarget &&
    !escapePoint &&
    role < 12 &&
    hero.ranks[3] > 0 &&
    target.stun < 0.48 &&
    (role !== 3 || hpFrac(target) < 0.7 || hero.cd[0] > 0) &&
    (role !== 4 || hurtAlly !== null || hpFrac(target) < 0.62) &&
    castPredicted(3)
  ) {
    return;
  }
  if (isCreepTarget && dist > 8.5 && LEAP_Q_ROLES.includes(role)) return;
  if (!(role === 3 && isPriorityTarget && selfHp < 0.43 && hpFrac(target) > 0.35) && castPredicted(0)) {
    return;
  }
  if (!escapePoint && DASH_ESCAPE_ROLES.includes(role) && isPriorityTarget && dist < 3.6 && selfHp < 0.85) {
    tryCast(1, stepToward(target, hero, 8));
  }
}

function botThink(world: SimWorldState, hero: SimUnit, cb: AiCallbacks): void {
  const team = hero.team as 0 | 1;
  const plan = updateTeamMacro(world, team, cb);
  const brain = hero.brain;
  const ownCore = world.cores[team];
  const phase = world.time / world.mode.pace;

  const nearbyEnemies = world.heroes.filter(
    (h) => h.team !== team && !h.dead && distSq2(hero, h) < 14.5 * 14.5 && cb.visible(h, team),
  );
  let focusEnemy = nearestTo(nearbyEnemies, hero);
  if (brain.objectiveWeight > 0.9 && nearbyEnemies.length > 1) {
    const lowEnemy = nearbyEnemies
      .filter((h) => ehpFrac(h) < 0.58 && distSq2(h, hero) < 100)
      .sort((a, b) => ehpFrac(a) - ehpFrac(b))[0];
    if (lowEnemy) focusEnemy = lowEnemy;
  }

  const effHp = ehpFrac(hero);
  if (
    (effHp < brain.retreatHpRatio + (hero.role === 3 ? 0.076 : 0) ||
      (!focusEnemy && hero.mp < 36 && effHp < 0.55)) &&
    !hero.rebirth
  ) {
    hero.retreat = true;
  }
  if (hero.retreat && hpFrac(hero) > 0.85 && hero.mp / hero.maxMp > 0.5) {
    hero.retreat = false;
  }

  hero.target = null;
  hero.goal = null;

  if (hero.retreat) {
    hero.mission = null;
    if (distSq2(hero, ownCore) < 7.2 * 7.2) {
      hero.thinking = "恢复";
      return;
    }
    const safeToRecall =
      (!focusEnemy || dist2(hero, focusEnemy) > 11) && world.time - hero.lastHurt > 2.5;
    if (safeToRecall && distSq2(hero, ownCore) > 26 * 26) {
      cb.beginRecall(hero);
      hero.thinking = "回城";
      return;
    }
    hero.goal = ownCore;
    hero.thinking = "撤退";
    if (!safeToRecall) botMagic(world, hero, focusEnemy, ownCore, cb);
    return;
  }

  decideMission(world, hero, plan, cb);
  botWard(world, hero, cb);

  const mission = hero.mission;
  let target = acquireOriginalTarget(world, hero, Math.max(hero.range + 1.8, 9.4), false, cb.visible);

  if (mission) {
    const goalPt = mission.goal;
    const distToGoal = dist2(hero, goalPt);
    if (mission.kind === "boss" || mission.kind === "hunt") {
      const beast =
        goalPt === world.pit
          ? world.boss
          : world.units.find((u) => u.type === "beast" && u.camp === goalPt && !u.dead) ?? null;
      if (distToGoal < 10 && isAlive(beast) && cb.visible(beast, team)) {
        if (!focusEnemy || (beast.boss && hpFrac(beast) < 0.22)) {
          target = beast;
        }
        mission.victim = beast;
      } else if (distToGoal < 2) {
        hero.mission = null;
      } else if (!focusEnemy) {
        target = null;
      }
    } else if (mission.kind === "rune") {
      if (!focusEnemy || hpFrac(hero) > 0.7 || distToGoal < 5) target = null;
    } else if (distToGoal < 4) {
      hero.mission = null;
    } else if (!focusEnemy && distToGoal > 8) {
      target = null;
    }
  }

  // Wait for creeps before tanking enemy towers (unless boss siege buff / low tower / rebirth)
  const unescortedTower = world.buildings.find(
    (b) =>
      b.team !== team &&
      !b.dead &&
      (distSq2(b, hero) < 121 ||
        (target && distSq2(b, target) < 9.4 * 9.4 && distSq2(b, hero) < (hero.range + 12) ** 2)) &&
      !world.units.some((u) => !u.dead && isLaneCreep(u) && u.team === team && distSq2(u, b) < 10.1 * 10.1),
  );
  if (
    unescortedTower &&
    phase < 365 &&
    !(hero.tide > 0 || unescortedTower.hp < 2.8 * hero.damage || hero.rebirth > 0)
  ) {
    const holdPt = stepToward(unescortedTower, hero, 12.4);
    if (!target || !inAttackRange(hero, target) || dist2(hero, unescortedTower) < 10.7 || isHero(target)) {
      hero.thinking = "等兵线";
      hero.goal = holdPt;
      if (focusEnemy && !LEAP_Q_ROLES.includes(hero.role)) {
        botMagic(world, hero, focusEnemy, dist2(hero, unescortedTower) < 9 ? ownCore : null, cb);
      }
      return;
    }
  }

  // Master-tier objective & low-HP execution focus
  if (brain.objectiveWeight > 0.9) {
    const enemyCore = world.cores[1 - team];
    const canFinishCore =
      !enemyCore.protected && dist2(enemyCore, hero) < 13 && isEscortedByMinions(world, team, enemyCore);
    const lowTower = world.towers.find(
      (t) =>
        !t.dead &&
        t.team !== team &&
        !t.protected &&
        t.hp < t.maxHp * 0.33 &&
        dist2(t, hero) < 11.5 &&
        isEscortedByMinions(world, team, t),
    );
    if (canFinishCore && (phase > 256 || !focusEnemy || enemyCore.hp < enemyCore.maxHp * 0.34)) {
      target = enemyCore;
    } else if (lowTower && (!focusEnemy || hpFrac(lowTower) < 0.19)) {
      target = lowTower;
    } else if (focusEnemy && ehpFrac(focusEnemy) < 0.46 && dist2(hero, focusEnemy) < hero.range + 2.9) {
      target = focusEnemy;
    }
  }

  botMagic(world, hero, focusEnemy || target, null, cb);

  // Opportunistic creep deny
  if (!hero.dead && !focusEnemy && !mission && brain.objectiveWeight > 0.43 && hero.attackLeft < 0.18) {
    const denyCreep = world.units.find(
      (u) =>
        u.team === team &&
        !u.dead &&
        isLaneCreep(u) &&
        inAttackRange(hero, u) &&
        u.hp < u.maxHp * 0.48 &&
        u.hp < hero.damage * 0.94,
    );
    if (denyCreep && (!target || target.hp > hero.damage)) {
      target = denyCreep;
    }
  }

  if (target) {
    hero.thinking =
      target.team === team
        ? "反补"
        : isHero(target)
          ? "交战"
          : isBuilding(target)
            ? "攻城"
            : target.type === "beast"
              ? target.boss
                ? "争夺古龙"
                : "打野"
              : "补刀";
    hero.target = target;
    if (
      hero.range > 5 &&
      focusEnemy &&
      focusEnemy.range < 5 &&
      hero.attackLeft > 0.26 &&
      distSq2(hero, focusEnemy) < 5.3 * 5.3 &&
      brain.aimSpread < 1.1
    ) {
      hero.goal = stepToward(focusEnemy, hero, 6.6);
    }
  } else if (mission) {
    hero.thinking =
      mission.kind === "defend"
        ? "回防"
        : mission.kind === "boss"
          ? "争夺古龙"
          : mission.kind === "rune"
            ? "采符"
            : mission.kind === "assist"
              ? "支援"
              : mission.kind === "roam"
                ? "游走"
                : "打野";
    hero.goal = mission.goal;
  } else {
    hero.thinking = plan.push === hero.lane ? "推进" : "对线";
    hero.goal = cb.route(hero);
    if (distSq2(ownCore, hero) < 400) {
      hero.goal = cb.lanePoint(hero, Math.max(11, cb.front(hero) + 6), hero.side * 1.9);
    }
  }
}

/**
 * Original `am.botCleanse(hero)`: AI tries to use Purifying Bell while stunned/taunted.
 */
export function botCleanse(world: SimWorldState, hero: SimUnit, cb: AiCallbacks): void {
  if (world.time < hero.turnAt || Math.max(hero.stun, hero.challenged) < 0.22) return;
  hero.turnAt = world.time + hero.brain.reactionSec;
  const idx = hero.items.findIndex((itemIdx) => ITEMS[itemIdx]?.active?.activeEffectKey === "cleanse");
  if (idx >= 0 && cb.random() < hero.brain.skillChance) {
    useHeroActiveItem(world, hero, idx, hero.x, hero.z, cb);
  }
}

/**
 * Original `am.bot(hero, dt)`.
 */
export function tickHeroAi(
  world: SimWorldState,
  hero: SimUnit,
  dt: number,
  cb: AiCallbacks,
): void {
  if (world.time >= hero.nextShop) {
    shopBot(world, hero, cb);
  }
  if (world.time >= hero.turnAt || hero.target?.dead) {
    hero.turnAt = world.time + hero.brain.reactionSec * (0.85 + cb.random() * 0.3);
    botThink(world, hero, cb);
  }
  if (hero.recall > 0 || hero.dead) return;
  if (hero.goal) {
    cb.walk(hero, hero.goal, dt);
    return;
  }
  const target = hero.target;
  if (isAlive(target)) {
    if ((isHero(target) || target.type === "ward") && !cb.visible(target, hero.team as 0 | 1)) {
      hero.target = null;
      hero.turnAt = 0;
      return;
    }
    if (inAttackRange(hero, target)) {
      cb.shoot(hero, target);
    } else {
      cb.walk(hero, target, dt);
    }
  }
}
