/**
 * Runespire Vale (圣符峡谷) — Four-Tier AI State Machine
 *
 * Implements Novice / Normal / Hard / Master AI with:
 * - Team macro planning (Base Defense, Boss Raid, Lane Push)
 * - Hero mission selection (Defend, Boss, Rune, Group Push, Assist, Rotate, Gank, Jungle, Lane)
 * - Retreat, recall, tower safety & diving rules
 * - Last-hitting, creep denying, ranged kiting
 * - Predictive skill casting, active item usage, CC cleanse, adaptive shopping, warding & buyback
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import { ITEMS_BY_ID } from "../data/items.ts";
import { AI_DIFFICULTIES, sampleLanePoint } from "../data/map-topology.ts";
import type {
  AiDifficulty,
  LaneId,
  SkillAimPayload,
  SkillSlotIndex,
  TeamId,
} from "../types.ts";
import {
  autoLearnSkillsAndTalents,
  buyHeroItem,
  buyHeroWard,
  computeSkillStats,
  executeHeroBuyback,
  getHeroBuybackCost,
  isEscortedByMinions,
  launchBasicAttack,
  planItemPurchase,
} from "./combat.ts";
import {
  findPath,
  type DynamicObstacleCircle,
} from "./nav.ts";
import {
  executeActiveItem,
  executeHeroSkill,
  executeUtility,
} from "./skills-exec.ts";
import {
  findUnitById,
  getAllUnits,
  isBuildingUnit,
  opposingTeam,
  type InternalHero,
  type InternalNeutral,
  type InternalUnit,
  type WorldState,
} from "./state.ts";
import { isAttackableTarget } from "./targeting.ts";
import { isUnitVisibleToTeam, type VisionUnitLike } from "./vision.ts";

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function getHeroBrain(world: WorldState, hero: InternalHero): AiDifficulty {
  if (hero.team === "vermilion") {
    return world.difficulty;
  }
  return AI_DIFFICULTIES[1]; // Azure allies use Normal brain (index 1)
}

function toVisionLike(u: InternalUnit): VisionUnitLike {
  if (u.kind === "ward") {
    const w = u as InternalUnit & { readonly wardKind: "ward_obs" | "ward_sentry" };
    return {
      id: u.id,
      kind: u.kind,
      team: u.team,
      x: u.x,
      z: u.z,
      visionRadius: u.visionRadius,
      elevationTier: u.elevationTier,
      dead: u.dead,
      invisible: u.veil > 0,
      wardKind: w.wardKind,
    };
  }
  return {
    id: u.id,
    kind: u.kind,
    team: u.team,
    x: u.x,
    z: u.z,
    visionRadius: u.visionRadius,
    elevationTier: u.elevationTier,
    dead: u.dead,
    invisible: u.veil > 0,
  };
}

function findBoss(world: WorldState): InternalNeutral | null {
  for (let i = 0; i < world.neutrals.length; i++) {
    const n = world.neutrals[i]!;
    if (n.isBoss && !n.dead) return n;
  }
  return null;
}

/**
 * Team Macro Planner (refreshes every 2.6s per team).
 */
export function updateTeamMacro(
  world: WorldState,
  team: TeamId,
  dt: number,
  allUnits: readonly InternalUnit[],
  visionList: readonly VisionUnitLike[],
): void {
  const macro = world.teamMacro[team];
  macro.refreshTimer -= dt;
  if (macro.refreshTimer > 0) return;
  macro.refreshTimer = 2.6;

  const core = team === "azure" ? world.cores[0] : world.cores[1];
  const enemyTeam = opposingTeam(team);
  const teamBrain = team === "vermilion" ? world.difficulty : AI_DIFFICULTIES[1];

  // 1. Base Defense check
  let enemiesNearCore = 0;
  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i]!;
    if (u.dead || u.team !== enemyTeam || isBuildingUnit(u) || u.kind === "ward") continue;
    const dSq = (u.x - core.x) ** 2 + (u.z - core.z) ** 2;
    if (dSq <= 17 * 17) {
      if (isUnitVisibleToTeam(world.treeGrid, visionList[i]!, team, visionList, world.duskFactor)) {
        enemiesNearCore++;
      }
    }
  }
  macro.defendCore = enemiesNearCore >= 2 || world.time - core.lastHitTime <= 3.0;

  // 2. Boss Raid check
  macro.bossRaiderIds = [];
  const boss = findBoss(world);
  if (boss && !macro.defendCore && world.phase < 315) {
    const bossContested = world.time - boss.lastHitTime <= 3.0;
    const shouldRaid =
      bossContested || world.rng.chance(0.13 * teamBrain.objectiveWeight);
    if (shouldRaid) {
      const maxRange = bossContested ? 65 : 48;
      const candidates: Array<{ hero: InternalHero; dist: number }> = [];
      for (let i = 0; i < world.heroes.length; i++) {
        const h = world.heroes[i]!;
        if (h.dead || h.team !== team || h.aiRetreating) continue;
        if (h.isPlayer && !world.autoPlay) continue;
        const hpRatio = (h.hp + h.shield) / Math.max(1, h.maxHp);
        if (h.level < 5 || hpRatio <= 0.54) continue;
        const dist = Math.hypot(h.x - boss.x, h.z - boss.z);
        if (dist <= maxRange) {
          candidates.push({ hero: h, dist });
        }
      }
      candidates.sort((a, b) => a.dist - b.dist);
      for (let i = 0; i < Math.min(3, candidates.length); i++) {
        macro.bossRaiderIds.push(candidates[i]!.hero.id);
      }
    }
  }

  // 3. Push Lane selection
  let bestLane: LaneId = 1;
  let fewestTowers = 3;
  for (let lane = 0; lane < 3; lane++) {
    let alive = 0;
    for (let i = 0; i < world.towers.length; i++) {
      const t = world.towers[i]!;
      if (t.team === enemyTeam && t.lane === lane && !t.dead) alive++;
    }
    if (alive < fewestTowers) {
      fewestTowers = alive;
      bestLane = lane as LaneId;
    }
  }
  if (fewestTowers >= 2 && world.phase > 175) {
    bestLane = 1;
  }
  macro.pushLane = bestLane;
}

/**
 * Main AI tick for a single AI-controlled hero (or player when `autoPlay` is active).
 */
export function tickHeroAi(
  world: WorldState,
  hero: InternalHero,
  dt: number,
  allUnits: readonly InternalUnit[],
  visionList: readonly VisionUnitLike[],
  buildings: readonly DynamicObstacleCircle[],
): void {
  const brain = getHeroBrain(world, hero);

  // Dead hero: check auto-buyback
  if (hero.dead) {
    if (!hero.rising) {
      hero.aiStateLabel = "阵亡";
      botBuyback(world, hero, brain);
    }
    return;
  }

  // Always check CC cleanse item even while stunned/taunted
  botCleanse(world, hero);

  // If stunned or taunted, cannot issue AI actions
  if (hero.stun > 0 || hero.taunt > 0) {
    hero.aiStateLabel = "受控";
    return;
  }

  // Auto-learn skills & talents
  if (hero.skillPoints > 0 || hero.level >= 10) {
    autoLearnSkillsAndTalents(world, hero);
  }

  // Periodic adaptive shopping
  hero.aiShopTimer -= dt;
  if (hero.aiShopTimer <= 0) {
    hero.aiShopTimer = world.rng.range(1.8, 4.5);
    shopBot(world, hero);
  }

  // Periodic tactical warding
  hero.aiWardTimer -= dt;
  if (hero.aiWardTimer <= 0 && brain.objectiveWeight >= 0.3) {
    hero.aiWardTimer = world.rng.range(31, 46);
    botWard(world, hero);
  }

  // If currently channeling recall and safe, stay still
  if (hero.recallRemainingSec > 0) {
    hero.aiStateLabel = "回城";
    return;
  }

  // Throttle decision frequency by AI difficulty reaction time
  hero.aiDecisionTimer -= dt;
  if (hero.aiDecisionTimer > 0) {
    return;
  }
  hero.aiDecisionTimer = brain.reactionSec;

  const hpPct = (hero.hp + hero.shield) / Math.max(1, hero.maxHp);
  const mpPct = hero.mp / Math.max(1, hero.maxMp);
  const retreatThresh =
    brain.retreatHpRatio + (hero.heroDef.role === "assassin" ? 0.076 : 0);

  // Retreat / recovery hysteresis
  if (hero.aiRetreating) {
    if (hpPct > 0.85 && mpPct > 0.5) {
      hero.aiRetreating = false;
    }
  } else if (
    hero.rebirth <= 0 &&
    (hpPct < retreatThresh || (hero.mp < 36 && hpPct < 0.55))
  ) {
    hero.aiRetreating = true;
  }

  const ownCore = hero.team === "azure" ? world.cores[0] : world.cores[1];
  const ownFountain =
    hero.team === "azure" ? world.topology.fountains[0] : world.topology.fountains[1];

  if (hero.aiRetreating) {
    hero.aiMission = "retreat";
    hero.aiStateLabel = "撤退";
    const distToCore = Math.hypot(hero.x - ownCore.x, hero.z - ownCore.z);
    const enemyHeroClose = hasEnemyHeroWithin(world, hero, 11);
    if (
      distToCore > 26 &&
      !enemyHeroClose &&
      world.time - hero.lastHitTime > 2.5
    ) {
      executeUtility(world, hero, "recall");
      hero.aiStateLabel = "回城";
      return;
    }
    // Use heal utility or healing active item when retreating low
    if (hpPct < 0.35) {
      executeUtility(world, hero, "heal");
      botItem(world, hero, null, brain, true);
    }
    setAiMoveTarget(world, hero, ownFountain.position.x, ownFountain.position.z, buildings);
    hero.targetId = null;
    return;
  }

  // Decide high-level mission
  decideMission(world, hero, brain, allUnits, visionList);

  // Acquire combat target in proximity
  const target = acquireAiTarget(world, hero, brain, allUnits, visionList);

  // Tower safety check: avoid diving enemy towers without minion escort
  const divingDanger = isTowerDiveUnsafe(world, hero, target);
  if (divingDanger) {
    hero.aiStateLabel = "防越塔";
    const safeBackX = hero.x + (ownCore.x - hero.x) * 0.25;
    const safeBackZ = hero.z + (ownCore.z - hero.z) * 0.25;
    setAiMoveTarget(world, hero, safeBackX, safeBackZ, buildings);
    hero.targetId = null;
    return;
  }

  // Cast active items and hero skills
  botItem(world, hero, target, brain, false);
  botMagic(world, hero, target, brain);

  if (target) {
    const dist = Math.hypot(target.x - hero.x, target.z - hero.z);
    const effAttackDist = hero.range + target.bodyRadius + 0.25;

    // Ranged kiting while attack on cooldown
    if (
      hero.range > 5 &&
      target.kind === "hero" &&
      target.range <= 3.8 &&
      dist < 5.3 &&
      hero.attackLeft > 0.26 &&
      brain.aimSpread < 1.1
    ) {
      const dx = hero.x - target.x;
      const dz = hero.z - target.z;
      const mag = Math.max(0.01, Math.hypot(dx, dz));
      const kiteX = clamp(hero.x + (dx / mag) * 3.2, -45, 45);
      const kiteZ = clamp(hero.z + (dz / mag) * 3.2, -45, 45);
      setAiMoveTarget(world, hero, kiteX, kiteZ, buildings);
      hero.targetId = target.id;
      return;
    }

    if (dist <= effAttackDist) {
      hero.targetId = target.id;
      hero.hasMoveGoal = false;
      if (hero.attackLeft <= 0) {
        launchBasicAttack(world, hero, target);
      }
      return;
    }

    // Approach target if reasonably close or actively fighting
    if (dist <= 13.5 || hero.aiMission === "boss_raid" || hero.aiMission === "gank") {
      hero.targetId = target.id;
      setAiMoveTarget(world, hero, target.x, target.z, buildings);
      return;
    }
  }

  // Move along mission waypoint
  hero.targetId = null;
  setAiMoveTarget(world, hero, hero.aiMissionX, hero.aiMissionZ, buildings);
}

function decideMission(
  world: WorldState,
  hero: InternalHero,
  brain: AiDifficulty,
  allUnits: readonly InternalUnit[],
  visionList: readonly VisionUnitLike[],
): void {
  const macro = world.teamMacro[hero.team];
  const ownCore = hero.team === "azure" ? world.cores[0] : world.cores[1];
  const enemyTeam = opposingTeam(hero.team);

  // 1. Defend Core
  if (macro.defendCore) {
    hero.aiMission = "defend_core";
    hero.aiStateLabel = "守家";
    hero.aiMissionX = ownCore.x;
    hero.aiMissionZ = ownCore.z;
    return;
  }

  // 2. Boss Raid
  const boss = findBoss(world);
  if (boss && macro.bossRaiderIds.includes(hero.id)) {
    hero.aiMission = "boss_raid";
    hero.aiStateLabel = "争古龙";
    hero.aiMissionX = boss.x;
    hero.aiMissionZ = boss.z;
    hero.aiMissionTargetId = boss.id;
    return;
  }

  // 3. Collect Active River Rune within 20m
  for (let i = 0; i < world.runes.length; i++) {
    const r = world.runes[i]!;
    if (!r.active) continue;
    const dist = Math.hypot(r.x - hero.x, r.z - hero.z);
    if (dist <= 20) {
      hero.aiMission = "rune";
      hero.aiStateLabel = "控符";
      hero.aiMissionX = r.x;
      hero.aiMissionZ = r.z;
      return;
    }
  }

  // 4. Group Push when Master-level & >= 2 enemy heroes dead
  let deadEnemies = 0;
  for (let i = 0; i < world.heroes.length; i++) {
    const h = world.heroes[i]!;
    if (h.team === enemyTeam && h.dead) deadEnemies++;
  }
  if (brain.objectiveWeight > 0.9 && deadEnemies >= 2) {
    hero.aiMission = "group_push";
    hero.aiStateLabel = "集结推线";
    const pt = getLaneFrontPoint(world, macro.pushLane, hero.team);
    hero.aiMissionX = pt.x;
    hero.aiMissionZ = pt.z;
    return;
  }

  // 5. Assist Ally under fire (11m..39m, <80% HP)
  for (let i = 0; i < world.heroes.length; i++) {
    const ally = world.heroes[i]!;
    if (ally.dead || ally.team !== hero.team || ally.id === hero.id) continue;
    if (world.time - ally.lastHeroHitTime > 3.0) continue;
    if (ally.hp / Math.max(1, ally.maxHp) >= 0.8) continue;
    const dist = Math.hypot(ally.x - hero.x, ally.z - hero.z);
    if (dist >= 11 && dist <= 39) {
      hero.aiMission = "assist_ally";
      hero.aiStateLabel = "支援";
      hero.aiMissionX = ally.x;
      hero.aiMissionZ = ally.z;
      return;
    }
  }

  // 6. Rotate to Push Lane after opening phase
  if (world.phase > 165 && macro.pushLane !== hero.lane && brain.objectiveWeight > 0.5) {
    hero.aiMission = "push_lane";
    hero.aiStateLabel = "推进";
    const pt = getLaneFrontPoint(world, macro.pushLane, hero.team);
    hero.aiMissionX = pt.x;
    hero.aiMissionZ = pt.z;
    return;
  }

  // 7. Roam / Gank visible low-HP enemy hero in another lane (phase >= 40)
  if (world.phase >= 40 && brain.objectiveWeight >= 0.5) {
    for (let i = 0; i < allUnits.length; i++) {
      const u = allUnits[i]!;
      if (u.dead || u.kind !== "hero" || u.team !== enemyTeam) continue;
      if (u.hp / Math.max(1, u.maxHp) >= 0.7) continue;
      const dist = Math.hypot(u.x - hero.x, u.z - hero.z);
      if (dist > 34) continue;
      if (!isUnitVisibleToTeam(world.treeGrid, visionList[i]!, hero.team, visionList, world.duskFactor)) {
        continue;
      }
      hero.aiMission = "gank";
      hero.aiStateLabel = "游走";
      hero.aiMissionX = u.x;
      hero.aiMissionZ = u.z;
      return;
    }
  }

  // 8. Farm Jungle Camp within 21m (level >= 2, 57% roll)
  if (hero.level >= 2 && world.rng.chance(0.57)) {
    let nearestNeutral: InternalNeutral | null = null;
    let bestDist = 21;
    for (let i = 0; i < world.neutrals.length; i++) {
      const n = world.neutrals[i]!;
      if (n.dead || n.isBoss) continue;
      const d = Math.hypot(n.x - hero.x, n.z - hero.z);
      if (d < bestDist) {
        bestDist = d;
        nearestNeutral = n;
      }
    }
    if (nearestNeutral) {
      hero.aiMission = "farm_jungle";
      hero.aiStateLabel = "打野";
      hero.aiMissionX = nearestNeutral.x;
      hero.aiMissionZ = nearestNeutral.z;
      return;
    }
  }

  // 9. Default: Lane farming & pushing
  hero.aiMission = "lane";
  hero.aiStateLabel = "对线";
  const pt = getLaneFrontPoint(world, hero.lane, hero.team);
  hero.aiMissionX = pt.x;
  hero.aiMissionZ = pt.z;
}

function getLaneFrontPoint(world: WorldState, lane: LaneId, team: TeamId): { x: number; z: number } {
  const laneLen = world.topology.lanes[lane]!.totalLength;
  const enemyTeam = opposingTeam(team);

  // Follow the farthest living allied minion on this lane, or meet halfway
  let maxArc = laneLen * 0.42;
  for (let i = 0; i < world.minions.length; i++) {
    const m = world.minions[i]!;
    if (m.dead || m.team !== team || m.lane !== lane) continue;
    if (m.kind !== "creep" && m.kind !== "ranged") continue;
    if (m.laneArcDist > maxArc) {
      maxArc = m.laneArcDist;
    }
  }

  // Cap slightly before first standing enemy tower if no escort minions nearby
  let capDist = laneLen * 0.88;
  for (let i = 0; i < world.towers.length; i++) {
    const t = world.towers[i]!;
    if (t.dead || t.team !== enemyTeam || t.lane !== lane) continue;
    const towerArcFromUs = laneLen * (1 - (t.tier === 1 ? 0.335 : 0.159));
    if (!isEscortedByMinions(world, team, t)) {
      capDist = Math.min(capDist, towerArcFromUs - 10.5);
    }
  }

  const targetDist = clamp(Math.min(maxArc - 2.0, capDist), laneLen * 0.14, laneLen * 0.92);
  return sampleLanePoint(lane, team, targetDist, 0);
}

function acquireAiTarget(
  world: WorldState,
  hero: InternalHero,
  brain: AiDifficulty,
  allUnits: readonly InternalUnit[],
  visionList: readonly VisionUnitLike[],
): InternalUnit | null {
  const searchR = hero.aiMission === "boss_raid" ? 18 : 13.5;
  const searchRSq = searchR * searchR;
  let bestUnit: InternalUnit | null = null;
  let bestScore = Infinity;
  let enemyHeroNearby = false;

  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i]!;
    if (u.dead || u.team === hero.team) continue;
    if (u.kind === "beast" && hero.aiMission !== "farm_jungle" && hero.aiMission !== "boss_raid") {
      // Only engage neutral camps if already aggroed or on jungle/boss mission
      if (u.aggroTargetId !== hero.id) continue;
    }
    const dSq = (u.x - hero.x) ** 2 + (u.z - hero.z) ** 2;
    if (dSq > searchRSq) continue;
    if (!isAttackableTarget(world, hero, u, visionList)) continue;

    if (u.kind === "hero") enemyHeroNearby = true;
    const dist = Math.sqrt(dSq);
    let score = dist;

    if (u.kind === "creep" || u.kind === "ranged") {
      if (u.hp <= hero.damage * 1.12) {
        score -= brain.aimSpread < 0.65 ? 7.0 : 4.8;
      }
    } else if (u.kind === "hero") {
      const pct = u.hp / Math.max(1, u.maxHp);
      score -= pct < 0.33 ? 5.7 : 2.3;
    } else if (u.kind === "core") {
      score -= 4.6;
    } else if (u.kind === "ward") {
      score -= 2.4;
    } else if (u.kind === "beast" && (u as InternalNeutral).isBoss && hero.aiMission === "boss_raid") {
      score -= 6.0;
    }

    if (hero.targetId === u.id) {
      score -= 0.7;
    }

    if (score < bestScore) {
      bestScore = score;
      bestUnit = u;
    }
  }

  // Creep denying when high-tier AI & no enemy hero nearby
  if (!enemyHeroNearby && brain.objectiveWeight > 0.43) {
    for (let i = 0; i < world.minions.length; i++) {
      const m = world.minions[i]!;
      if (m.dead || m.team !== hero.team) continue;
      if (m.kind !== "creep" && m.kind !== "ranged") continue;
      if (m.hp < m.maxHp * 0.48 && m.hp < hero.damage * 0.94) {
        const dist = Math.hypot(m.x - hero.x, m.z - hero.z);
        if (dist <= hero.range + 2.5) {
          return m;
        }
      }
    }
  }

  return bestUnit;
}

function isTowerDiveUnsafe(
  world: WorldState,
  hero: InternalHero,
  target: InternalUnit | null,
): boolean {
  if (world.phase >= 365 || hero.tide > 0 || hero.rebirth > 0) return false;
  const enemyTeam = opposingTeam(hero.team);

  const checkBuilding = (b: InternalUnit): boolean => {
    if (b.dead || b.team !== enemyTeam) return false;
    if (b.hp < 2.8 * hero.damage) return false;
    const dist = Math.hypot(hero.x - b.x, hero.z - b.z);
    if (dist > 11.0) return false;
    // Check allied minions within 10.1m of building
    for (let i = 0; i < world.minions.length; i++) {
      const m = world.minions[i]!;
      if (m.dead || m.team !== hero.team) continue;
      if ((m.x - b.x) ** 2 + (m.z - b.z) ** 2 <= 10.1 * 10.1) {
        return false;
      }
    }
    // Allow brief kill finish if enemy hero is almost dead
    if (target && target.kind === "hero" && target.hp < hero.damage * 1.5 && hero.hp > hero.maxHp * 0.6) {
      return false;
    }
    return true;
  };

  for (let i = 0; i < world.towers.length; i++) {
    if (checkBuilding(world.towers[i]!)) return true;
  }
  const enemyCore = enemyTeam === "azure" ? world.cores[0] : world.cores[1];
  if (checkBuilding(enemyCore)) return true;
  return false;
}

function hasEnemyHeroWithin(world: WorldState, hero: InternalHero, radius: number): boolean {
  const rSq = radius * radius;
  for (let i = 0; i < world.heroes.length; i++) {
    const other = world.heroes[i]!;
    if (other.dead || other.team === hero.team) continue;
    if ((other.x - hero.x) ** 2 + (other.z - hero.z) ** 2 <= rSq) return true;
  }
  return false;
}

function makePredictiveAim(
  world: WorldState,
  hero: InternalHero,
  target: InternalUnit,
  castKind: SkillAimPayload["kind"],
  isUlt: boolean,
  brain: AiDifficulty,
): SkillAimPayload {
  const leadTime =
    brain.aimSpread < 0.8 ? (isUlt ? 0.33 : hero.heroIndex === 7 ? 0.45 : 0.17) : 0;
  const vx = Math.sin(target.yaw) * target.currentSpeed;
  const vz = Math.cos(target.yaw) * target.currentSpeed;
  const jx = (world.rng.next() - 0.5) * brain.aimSpread * 2;
  const jz = (world.rng.next() - 0.5) * brain.aimSpread * 2;
  const tx = clamp(target.x + vx * leadTime + jx, -45, 45);
  const tz = clamp(target.z + vz * leadTime + jz, -45, 45);
  const dx = tx - hero.x;
  const dz = tz - hero.z;
  const d = Math.max(1e-4, Math.hypot(dx, dz));
  return {
    kind: castKind,
    dirX: dx / d,
    dirZ: dz / d,
    targetX: tx,
    targetZ: tz,
    targetEntityId: target.id,
  };
}

function botMagic(
  world: WorldState,
  hero: InternalHero,
  target: InternalUnit | null,
  brain: AiDifficulty,
): void {
  if (hero.silence > 0 || hero.stun > 0 || hero.taunt > 0) return;

  // Special hero-specific triggers first:
  // 1. Yu Sheng R (global team heal): >=2 allies <58% HP or any ally <28% under fire
  if (hero.heroIndex === 14 && hero.skillRanks[3] > 0 && hero.skillCooldowns[3] <= 0) {
    let lowCount = 0;
    let critical = false;
    for (let i = 0; i < world.heroes.length; i++) {
      const a = world.heroes[i]!;
      if (a.dead || a.team !== hero.team) continue;
      const pct = a.hp / Math.max(1, a.maxHp);
      if (pct < 0.58) lowCount++;
      if (pct < 0.28 && world.time - a.lastHitTime < 3.0) critical = true;
    }
    if (lowCount >= 2 || critical) {
      executeHeroSkill(world, hero, 3, {
        kind: "self_instant",
        dirX: Math.sin(hero.yaw),
        dirZ: Math.cos(hero.yaw),
        targetX: hero.x,
        targetZ: hero.z,
      });
      return;
    }
  }

  // 2. Ci Heng W recast when losing > min(20% maxHp, 68% anchorHeal)
  if (hero.heroIndex === 10 && hero.timeAnchorRemainingSec > 0 && hero.timeAnchorRecastLock <= 0) {
    const lost = hero.timeAnchorHp - hero.hp;
    if (lost > Math.min(hero.maxHp * 0.2, hero.timeAnchorMaxHeal * 0.68)) {
      executeHeroSkill(world, hero, 1, {
        kind: "self_instant",
        dirX: 0,
        dirZ: 1,
        targetX: hero.x,
        targetZ: hero.z,
      });
      return;
    }
  }

  // 3. Yu Sheng W cleanse on CC'd or low-HP ally
  if (hero.heroIndex === 14 && hero.skillRanks[1] > 0 && hero.skillCooldowns[1] <= 0) {
    const wStats = computeSkillStats(hero, 1);
    for (let i = 0; i < world.heroes.length; i++) {
      const a = world.heroes[i]!;
      if (a.dead || a.team !== hero.team) continue;
      const d = Math.hypot(a.x - hero.x, a.z - hero.z);
      if (d > wStats.range) continue;
      if (a.stun > 0 || a.root > 0 || a.silence > 0 || a.taunt > 0 || a.hp < a.maxHp * 0.55) {
        executeHeroSkill(world, hero, 1, {
          kind: "unit_target",
          dirX: 0,
          dirZ: 1,
          targetX: a.x,
          targetZ: a.z,
          targetEntityId: a.id,
        });
        return;
      }
    }
  }

  if (!target || !world.rng.chance(brain.skillChance)) return;

  const dist = Math.hypot(target.x - hero.x, target.z - hero.z);

  // Order slots: Ultimate (3) -> Q (0) -> W (1)
  const slotOrder: readonly SkillSlotIndex[] =
    hero.heroIndex === 13
      ? [0, 1, 3] // Shu Jian Q -> W -> R ink-mark combo
      : [3, 0, 1];

  for (let i = 0; i < slotOrder.length; i++) {
    const slot = slotOrder[i]!;
    const skill = hero.heroDef.skills[slot]!;
    if (skill.isPassive) continue;
    if (hero.skillRanks[slot]! <= 0 || hero.skillCooldowns[slot]! > 0) continue;

    const stats = computeSkillStats(hero, slot);
    if (hero.mp < stats.manaCost) continue;

    // Don't waste ultimate on non-hero / non-boss (except Song Bo R / Lu Qiao R siege)
    if (
      slot === 3 &&
      target.kind !== "hero" &&
      !(target.kind === "beast" && (target as InternalNeutral).isBoss) &&
      !(isBuildingUnit(target) && (hero.heroIndex === 8 || hero.heroIndex === 7))
    ) {
      continue;
    }

    // Hero-specific checks
    if (hero.heroIndex === 11 && slot === 1 && dist > 4.65) continue; // Pan Zhong taunt range
    if (skill.effectKey === "unit_blink_consume_mark" && target.kind !== "hero") continue;
    if (
      skill.castKind === "self_instant" &&
      skill.targetFilter === "enemy" &&
      dist > Math.max(3.6, stats.radius)
    ) {
      continue;
    }
    if (skill.castKind === "self_instant" && skill.targetFilter === "ally") {
      if (hero.hp > hero.maxHp * 0.72) continue;
    }
    if (
      skill.castKind === "dash_jump" &&
      skill.targetFilter === "none" &&
      target.kind !== "hero"
    ) {
      continue;
    }

    const effRange = stats.range > 0 ? stats.range : Math.max(stats.radius, hero.range);
    if (dist > effRange + 0.8) continue;

    const aim = makePredictiveAim(world, hero, target, skill.castKind, slot === 3, brain);
    const res = executeHeroSkill(world, hero, slot, aim);
    if (res.ok) return;
  }
}

function botCleanse(world: WorldState, hero: InternalHero): void {
  if (Math.max(hero.stun, hero.taunt) < 0.22) return;
  for (let i = 0; i < hero.itemIds.length; i++) {
    const item = ITEMS_BY_ID.get(hero.itemIds[i]!);
    if (item?.active?.activeEffectKey === "cleanse") {
      executeActiveItem(world, hero, i);
      return;
    }
  }
}

function botItem(
  world: WorldState,
  hero: InternalHero,
  target: InternalUnit | null,
  brain: AiDifficulty,
  retreating: boolean,
): void {
  if (hero.stun > 0 || hero.taunt > 0) return;
  const hpPct = hero.hp / Math.max(1, hero.maxHp);
  const mpPct = hero.mp / Math.max(1, hero.maxMp);

  for (let i = 0; i < hero.itemIds.length; i++) {
    const item = ITEMS_BY_ID.get(hero.itemIds[i]!);
    const active = item?.active;
    if (!active) continue;
    if ((hero.gearCd[active.activeEffectKey] ?? 0) > 0) continue;

    const key = active.activeEffectKey;
    if (key === "bloom" || key === "heal" || key === "flame") {
      if (hpPct < 0.55) {
        executeActiveItem(world, hero, i);
        return;
      }
    } else if (key === "tide") {
      if (mpPct < 0.5) {
        executeActiveItem(world, hero, i);
        return;
      }
    } else if (key === "guard" || key === "reflect") {
      if (world.time - hero.lastHeroHitTime < 2.0 && hpPct < 0.78) {
        executeActiveItem(world, hero, i);
        return;
      }
    } else if (key === "shroud") {
      if (retreating && hpPct < 0.4) {
        executeActiveItem(world, hero, i);
        return;
      }
    } else if (key === "reset") {
      if (hero.skillCooldowns[0] > 2 && hero.skillCooldowns[1] > 2 && target?.kind === "hero") {
        executeActiveItem(world, hero, i);
        return;
      }
    } else if (!retreating && target && target.kind === "hero") {
      const dist = Math.hypot(target.x - hero.x, target.z - hero.z);
      if (key === "march" || key === "frenzy") {
        if (dist <= hero.range + 2) {
          executeActiveItem(world, hero, i);
          return;
        }
      } else if (
        (key === "shock" || key === "freeze" || key === "execute" || key === "silence" || key === "meteor") &&
        dist <= active.range
      ) {
        const aim = makePredictiveAim(world, hero, target, active.castKind, false, brain);
        executeActiveItem(world, hero, i, aim);
        return;
      }
    }
  }
}

function shopBot(world: WorldState, hero: InternalHero): void {
  // Build adaptive recommended list
  const recList = [...hero.heroDef.recommendedItemIds];
  if (hero.deaths >= 2 || hero.level >= 11) {
    // Detect enemy team top threat (caster vs physical)
    let topEnemy: InternalHero | null = null;
    for (let i = 0; i < world.heroes.length; i++) {
      const e = world.heroes[i]!;
      if (e.team === hero.team) continue;
      if (!topEnemy || e.kills > topEnemy.kills) topEnemy = e;
    }
    const counterItem =
      topEnemy && (topEnemy.heroDef.role === "mage" || topEnemy.heroDef.role === "support")
        ? "purifying_bell"
        : "lionheart_helm";
    if (!recList.includes(counterItem)) {
      recList.splice(Math.min(3, recList.length), 0, counterItem);
    }
  }

  for (let i = 0; i < recList.length; i++) {
    const itemId = recList[i]!;
    if (hero.itemIds.includes(itemId)) continue;
    const itemDef = ITEMS_BY_ID.get(itemId);
    if (!itemDef) continue;

    // Try buying full item first
    if (planItemPurchase(hero, itemId).ok) {
      buyHeroItem(world, hero, itemId);
      return;
    }

    // Try buying next unowned component
    if (itemDef.components) {
      for (let c = 0; c < itemDef.components.length; c++) {
        const compId = itemDef.components[c]!;
        if (hero.itemIds.includes(compId)) continue;
        if (planItemPurchase(hero, compId).ok) {
          buyHeroItem(world, hero, compId);
          return;
        }
      }
    }
  }
}

function botWard(world: WorldState, hero: InternalHero): void {
  const spots = [
    world.topology.runeSpawns[0].position,
    world.topology.runeSpawns[1].position,
    world.topology.bossPit.position,
  ];
  for (let i = 0; i < spots.length; i++) {
    const spot = spots[i]!;
    const dist = Math.hypot(spot.x - hero.x, spot.z - hero.z);
    if (dist > 8.5) continue;

    // Check if an allied ward is already nearby
    let alreadyWarded = false;
    for (let w = 0; w < world.wards.length; w++) {
      const ward = world.wards[w]!;
      if (ward.dead || ward.team !== hero.team) continue;
      if ((ward.x - spot.x) ** 2 + (ward.z - spot.z) ** 2 <= 9 * 9) {
        alreadyWarded = true;
        break;
      }
    }
    if (alreadyWarded) continue;

    if (hero.wardCharges[0] === 0 && hero.gold >= 65) {
      buyHeroWard(world, hero, "ward_obs");
    }
    if (hero.wardCharges[0] > 0) {
      executeUtility(world, hero, "ward_obs", {
        kind: "circle_aoe",
        dirX: 0,
        dirZ: 1,
        targetX: spot.x,
        targetZ: spot.z,
      });
      return;
    }
  }
}

function botBuyback(world: WorldState, hero: InternalHero, brain: AiDifficulty): void {
  if (brain.objectiveWeight <= 0.5) return;
  if (hero.respawnRemainingSec <= 5.0 || hero.buybackCooldownSec > 0) return;
  const ownCore = hero.team === "azure" ? world.cores[0] : world.cores[1];
  if (world.time - ownCore.lastHitTime > 3.0) return;
  if (hero.gold >= getHeroBuybackCost(hero)) {
    executeHeroBuyback(world, hero);
  }
}

function setAiMoveTarget(
  world: WorldState,
  hero: InternalHero,
  goalX: number,
  goalZ: number,
  buildings: readonly DynamicObstacleCircle[],
): void {
  const gx = clamp(goalX, -45, 45);
  const gz = clamp(goalZ, -45, 45);
  const movedGoal = Math.hypot(gx - hero.moveGoalX, gz - hero.moveGoalZ);
  hero.moveGoalX = gx;
  hero.moveGoalZ = gz;
  hero.hasMoveGoal = true;
  hero.attackMove = false;

  if (hero.path.length === 0 || hero.pathRepathTimer <= 0 || movedGoal > 3.5) {
    hero.path = findPath(world.nav, hero.x, hero.z, gx, gz, hero.bodyRadius, buildings);
    hero.pathIndex = 0;
    hero.pathRepathTimer = 0.75;
  }
}
