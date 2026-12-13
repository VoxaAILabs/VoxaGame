/**
 * Runespire Vale (圣符峡谷) — Complete 60-Skill, 30-Build, 24-Active-Item & 5-Utility Executor
 *
 * Implements 100% of riftfall-mechanics-spec.md Section 2.2 & Section 2.3.
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import { ITEMS_BY_ID } from "../data/items.ts";
import { projectOntoLane } from "../data/map-topology.ts";
import { UTILITIES_BY_KIND, WARDS } from "../data/utilities.ts";
import type {
  ItemDef,
  LaneId,
  SimActionResult,
  SkillAimPayload,
  SkillSlotIndex,
  TeamId,
  UtilityKind,
} from "../types.ts";
import {
  applyCC,
  applyDamage,
  applyHeal,
  applyShield,
  cleanseUnit,
  computeSkillStats,
  findLowestPctAllyHero,
  getHeroPassiveValue,
  grantXp,
  recomputeHeroStats,
} from "./combat.ts";
import { resolveSafePosition } from "./nav.ts";
import {
  addZoneEffect,
  createBaseUnitFields,
  emitAudio,
  emitPopup,
  emitVfx,
  findUnitById,
  getAllUnits,
  getBuildingObstacles,
  isBuildingUnit,
  scheduleDelayedEffect,
  syncUnitTerrain,
  type InternalHero,
  type InternalMinion,
  type InternalUnit,
  type InternalWard,
  type WorldState,
} from "./state.ts";
import { resolveSmartAim } from "./targeting.ts";
import { isNearAnyTree } from "./vision.ts";

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function pointToSegDistSq(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
): number {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  const t = lenSq < 1e-6 ? 0 : clamp(((px - ax) * dx + (pz - az) * dz) / lenSq, 0, 1);
  const rx = px - (ax + dx * t);
  const rz = pz - (az + dz * t);
  return rx * rx + rz * rz;
}

function collectEnemiesInCircle(
  world: WorldState,
  team: TeamId,
  cx: number,
  cz: number,
  radius: number,
): InternalUnit[] {
  const out: InternalUnit[] = [];
  const all = getAllUnits(world);
  for (let i = 0; i < all.length; i++) {
    const u = all[i]!;
    if (u.dead || u.team === team || isBuildingUnit(u) || u.kind === "ward") continue;
    const r = radius + u.bodyRadius * 0.45;
    const dx = u.x - cx;
    const dz = u.z - cz;
    if (dx * dx + dz * dz <= r * r) {
      out.push(u);
    }
  }
  return out;
}

function collectAlliesInCircle(
  world: WorldState,
  team: TeamId,
  cx: number,
  cz: number,
  radius: number,
  heroesOnly = false,
): InternalUnit[] {
  const out: InternalUnit[] = [];
  for (let i = 0; i < world.heroes.length; i++) {
    const h = world.heroes[i]!;
    if (h.dead || h.team !== team) continue;
    const r = radius + h.bodyRadius * 0.45;
    if ((h.x - cx) ** 2 + (h.z - cz) ** 2 <= r * r) out.push(h);
  }
  if (!heroesOnly) {
    for (let i = 0; i < world.minions.length; i++) {
      const m = world.minions[i]!;
      if (m.dead || m.team !== team) continue;
      const r = radius + m.bodyRadius * 0.45;
      if ((m.x - cx) ** 2 + (m.z - cz) ** 2 <= r * r) out.push(m);
    }
  }
  return out;
}

function collectEnemiesAlongLine(
  world: WorldState,
  team: TeamId,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  halfWidth: number,
): InternalUnit[] {
  const out: InternalUnit[] = [];
  const all = getAllUnits(world);
  for (let i = 0; i < all.length; i++) {
    const u = all[i]!;
    if (u.dead || u.team === team || isBuildingUnit(u) || u.kind === "ward") continue;
    const r = halfWidth + u.bodyRadius * 0.5;
    if (pointToSegDistSq(u.x, u.z, ax, az, bx, bz) <= r * r) {
      out.push(u);
    }
  }
  return out;
}

function collectAlliesAlongLine(
  world: WorldState,
  team: TeamId,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  halfWidth: number,
): InternalUnit[] {
  const out: InternalUnit[] = [];
  for (let i = 0; i < world.heroes.length; i++) {
    const h = world.heroes[i]!;
    if (h.dead || h.team !== team) continue;
    const r = halfWidth + h.bodyRadius * 0.5;
    if (pointToSegDistSq(h.x, h.z, ax, az, bx, bz) <= r * r) out.push(h);
  }
  for (let i = 0; i < world.minions.length; i++) {
    const m = world.minions[i]!;
    if (m.dead || m.team !== team) continue;
    const r = halfWidth + m.bodyRadius * 0.5;
    if (pointToSegDistSq(m.x, m.z, ax, az, bx, bz) <= r * r) out.push(m);
  }
  return out;
}

function resolveAimPointAndDir(
  hero: InternalHero,
  aim: SkillAimPayload,
  maxRange: number,
  limit: number,
): { targetX: number; targetZ: number; dirX: number; dirZ: number } {
  let dx = aim.targetX - hero.x;
  let dz = aim.targetZ - hero.z;
  let dist = Math.hypot(dx, dz);

  let dirX = aim.dirX;
  let dirZ = aim.dirZ;
  const dirMag = Math.hypot(dirX, dirZ);
  if (dirMag > 1e-4) {
    dirX /= dirMag;
    dirZ /= dirMag;
  } else if (dist > 1e-4) {
    dirX = dx / dist;
    dirZ = dz / dist;
  } else {
    dirX = Math.sin(hero.yaw);
    dirZ = Math.cos(hero.yaw);
  }

  if (maxRange <= 0) {
    return { targetX: hero.x, targetZ: hero.z, dirX, dirZ };
  }

  if (!Number.isFinite(aim.targetX) || !Number.isFinite(aim.targetZ)) {
    dist = maxRange;
    dx = dirX * maxRange;
    dz = dirZ * maxRange;
  }

  const clampedDist = Math.min(dist, maxRange);
  const tx = clamp(hero.x + (dist > 1e-4 ? (dx / dist) * clampedDist : dirX * maxRange), -limit, limit);
  const tz = clamp(hero.z + (dist > 1e-4 ? (dz / dist) * clampedDist : dirZ * maxRange), -limit, limit);
  return { targetX: tx, targetZ: tz, dirX, dirZ };
}

function relocateHeroSafely(world: WorldState, hero: InternalHero, tx: number, tz: number): void {
  const safe = resolveSafePosition(
    world.nav,
    tx,
    tz,
    hero.bodyRadius,
    getBuildingObstacles(world),
  );
  hero.x = safe.x;
  hero.z = safe.z;
  hero.hasMoveGoal = false;
  syncUnitTerrain(world, hero);
}

function findNearestLaneId(world: WorldState, x: number, z: number): LaneId {
  let bestLane: LaneId = 1;
  let bestDistSq = Infinity;
  for (let laneIdx = 0; laneIdx < 3; laneIdx++) {
    const lane = world.topology.lanes[laneIdx]!;
    for (let i = 0; i < lane.waypoints.length; i++) {
      const wp = lane.waypoints[i]!;
      const dSq = (wp.x - x) ** 2 + (wp.z - z) ** 2;
      if (dSq < bestDistSq) {
        bestDistSq = dSq;
        bestLane = lane.id;
      }
    }
  }
  return bestLane;
}

function enforceSummonCap(
  world: WorldState,
  ownerId: number,
  kind: "turret" | "guardian",
  maxCount: number,
): void {
  const owned: InternalMinion[] = [];
  for (let i = 0; i < world.minions.length; i++) {
    const m = world.minions[i]!;
    if (!m.dead && m.ownerId === ownerId && m.kind === kind) {
      owned.push(m);
    }
  }
  while (owned.length >= maxCount) {
    const oldest = owned.shift()!;
    oldest.dead = true;
    oldest.hp = 0;
  }
}

/**
 * Ticks continuous hero passives (such as Song Bo E tree-proximity HP regeneration).
 */
export function tickHeroPassives(world: WorldState, hero: InternalHero, dt: number): void {
  if (hero.dead) return;
  if (hero.heroIndex === 8) {
    const passiveVal = getHeroPassiveValue(hero);
    if (passiveVal > 0) {
      const nearTree = isNearAnyTree(world.treeGrid, hero.x, hero.z, 2.2);
      const rate = nearTree ? passiveVal * 2 : passiveVal;
      hero.hp = Math.min(hero.maxHp, hero.hp + rate * dt);
    }
  }
  if (hero.qResetIcd > 0) hero.qResetIcd = Math.max(0, hero.qResetIcd - dt);
  if (hero.shuJianPassiveCd > 0) hero.shuJianPassiveCd = Math.max(0, hero.shuJianPassiveCd - dt);
  if (hero.timeAnchorRecastLock > 0) {
    hero.timeAnchorRecastLock = Math.max(0, hero.timeAnchorRecastLock - dt);
  }
  if (hero.timeAnchorRemainingSec > 0) {
    hero.timeAnchorRemainingSec = Math.max(0, hero.timeAnchorRemainingSec - dt);
    if (hero.timeAnchorRemainingSec <= 0) {
      const wStats = computeSkillStats(hero, 1);
      hero.skillCooldowns[1] = wStats.cooldownSec;
    }
  }
}

/**
 * Executes any of the 60 hero skills (with 30 build overrides and talent scaling).
 */
export function executeHeroSkill(
  world: WorldState,
  hero: InternalHero,
  slot: SkillSlotIndex,
  rawAim: SkillAimPayload,
): SimActionResult {
  if (world.winner !== null) return { ok: false, reasonZh: "对局已结束" };
  if (hero.dead) return { ok: false, reasonZh: "阵亡期间无法施法" };
  if (rawAim.canceled) return { ok: false, reasonZh: "已取消施法" };

  const skill = hero.heroDef.skills[slot]!;
  if (skill.isPassive) return { ok: false, reasonZh: "被动技能无需主动施放" };

  const rank = hero.skillRanks[slot]!;
  if (rank <= 0) return { ok: false, reasonZh: "尚未学习该技能" };

  if (hero.stun > 0 || hero.taunt > 0) return { ok: false, reasonZh: "受控期间无法施法" };
  if (hero.silence > 0) return { ok: false, reasonZh: "沉默期间无法施法" };

  // Special two-stage recast for Ci Heng W (`time_anchor_recall`)
  if (skill.effectKey === "time_anchor_recall" && hero.timeAnchorRemainingSec > 0) {
    if (hero.timeAnchorRecastLock > 0) {
      return { ok: false, reasonZh: "时序锚点回溯准备中" };
    }
    const fromX = hero.x;
    const fromZ = hero.z;
    const lostHp = Math.max(0, hero.timeAnchorHp - hero.hp);
    const healAmt = Math.min(lostHp, hero.timeAnchorMaxHeal);
    relocateHeroSafely(world, hero, hero.timeAnchorX, hero.timeAnchorZ);
    if (healAmt > 0) {
      applyHeal(world, hero, hero, healAmt, true);
    }
    if (hero.buildIndex === 1) {
      applyShield(hero, 210, 3.5);
    }
    hero.timeAnchorRemainingSec = 0;
    const stats = computeSkillStats(hero, slot, rank);
    hero.skillCooldowns[slot] = stats.cooldownSec;
    hero.veil = 0;
    hero.recallRemainingSec = 0;
    hero.undoRecord = null;
    emitVfx(world, {
      kind: "cast",
      sourceId: hero.id,
      team: hero.team,
      heroIndex: hero.heroIndex,
      fromX,
      fromZ,
      x: hero.x,
      z: hero.z,
      radius: 1.8,
      durationSec: 0.45,
      colorHex: hero.heroDef.visual.glowHex,
      slotIndex: slot,
      isJump: true,
    });
    return { ok: true };
  }

  if (hero.skillCooldowns[slot]! > 0.01) {
    return { ok: false, reasonZh: `${skill.nameZh}冷却中` };
  }

  const stats = computeSkillStats(hero, slot, rank);
  if (hero.mp < stats.manaCost) {
    return { ok: false, reasonZh: "法力不足" };
  }

  if (skill.castKind === "dash_jump" && hero.root > 0) {
    return { ok: false, reasonZh: "被定身期间无法位移" };
  }

  const limit = world.topology.playableHalfExtent - 0.6;
  const resolved = resolveAimPointAndDir(hero, rawAim, stats.range, limit);
  const { targetX, targetZ, dirX, dirZ } = resolved;

  // Validate unit-target hero skills before spending mana
  let unitTarget: InternalUnit | null = null;
  if (skill.effectKey === "unit_blink_consume_mark") {
    if (hero.root > 0) return { ok: false, reasonZh: "被定身期间无法瞬移" };
    const candidate = findUnitById(world, rawAim.targetEntityId);
    if (candidate && !candidate.dead && candidate.kind === "hero" && candidate.team !== hero.team) {
      const dist = Math.hypot(candidate.x - hero.x, candidate.z - hero.z);
      if (dist <= stats.range + 1.5) unitTarget = candidate;
    }
    if (!unitTarget) {
      const smart = resolveSmartAim(world, hero, {
        castKind: skill.castKind,
        targetFilter: skill.targetFilter,
        range: stats.range,
        radius: stats.radius,
        effectKey: skill.effectKey,
      });
      const fallback = findUnitById(world, smart.targetEntityId);
      if (fallback && !fallback.dead && fallback.kind === "hero" && fallback.team !== hero.team) {
        unitTarget = fallback;
      }
    }
    if (!unitTarget) {
      return { ok: false, reasonZh: "射程内无可选敌方英雄" };
    }
  } else if (skill.effectKey === "ally_cleanse_shield") {
    const candidate = findUnitById(world, rawAim.targetEntityId);
    if (candidate && !candidate.dead && candidate.kind === "hero" && candidate.team === hero.team) {
      const dist = Math.hypot(candidate.x - hero.x, candidate.z - hero.z);
      if (dist <= stats.range + 1.5) unitTarget = candidate;
    }
    if (!unitTarget) {
      unitTarget = findLowestPctAllyHero(world, hero.team, hero.x, hero.z, stats.range) ?? hero;
    }
  }

  // Commit cast: pay mana, set cooldown, trigger animations & audio
  hero.mp = Math.max(0, hero.mp - stats.manaCost);
  if (skill.effectKey !== "time_anchor_recall") {
    hero.skillCooldowns[slot] = stats.cooldownSec;
  }
  hero.yaw = Math.atan2(dirX, dirZ);
  hero.veil = 0;
  hero.recallRemainingSec = 0;
  hero.undoRecord = null;
  hero.castAnimDur = Math.max(0.24, skill.windupSec + 0.16);
  hero.castAnim = hero.castAnimDur;
  hero.castAnimSlot = slot;

  const colorHex = hero.heroDef.visual.glowHex;
  const decalKey = hero.heroDef.visual.rig.groundDecalKey;
  const val = stats.value;
  const radius = stats.radius;
  const range = stats.range;
  const build = hero.buildIndex;
  const originX = hero.x;
  const originZ = hero.z;

  emitVfx(world, {
    kind: "cast",
    sourceId: hero.id,
    targetId: unitTarget?.id ?? null,
    team: hero.team,
    heroIndex: hero.heroIndex,
    fromX: originX,
    fromZ: originZ,
    x: targetX,
    z: targetZ,
    radius: Math.max(1, radius),
    durationSec: Math.max(0.35, skill.windupSec + 0.2),
    colorHex,
    slotIndex: slot,
    isLine: skill.castKind === "line_skillshot",
    isJump: skill.castKind === "dash_jump",
  });

  if (hero.id === world.playerId || slot === 3) {
    emitAudio(world, {
      kind: slot === 3 ? "ult_cast" : "skill_cast",
      x: hero.x,
      z: hero.z,
      own: hero.id === world.playerId,
      intensity: slot === 3 ? 1 : 0.8,
    });
  }

  switch (skill.effectKey) {
    // ================= 0: Su Xue (素雪) =================
    case "frost_orb_burst": {
      const slowDur = 1.8 + 0.24 * rank;
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "slow", slowDur, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: build === 0 ? 0.65 : 0.4,
        colorHex,
      });
      if (build === 0) {
        scheduleDelayedEffect(world, 0.65, (w) => {
          const echoHits = collectEnemiesInCircle(w, hero.team, targetX, targetZ, radius);
          for (let i = 0; i < echoHits.length; i++) {
            applyDamage(w, hero, echoHits[i]!, val * 0.55, { isSpell: true, slotIndex: slot });
          }
          emitVfx(w, {
            kind: "echo",
            sourceId: hero.id,
            team: hero.team,
            heroIndex: hero.heroIndex,
            x: targetX,
            z: targetZ,
            radius,
            durationSec: 0.4,
            colorHex,
            slotIndex: slot,
          });
        });
      }
      break;
    }

    case "frost_blink_shield": {
      if (build === 1) {
        const originHits = collectEnemiesInCircle(world, hero.team, originX, originZ, 3.1);
        for (let i = 0; i < originHits.length; i++) {
          applyCC(originHits[i]!, "stun", 1.0, hero.id);
        }
        emitVfx(world, {
          kind: "frost_trail",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: originX,
          z: originZ,
          radius: 3.1,
          durationSec: 0.6,
          colorHex,
          slotIndex: slot,
        });
      }
      relocateHeroSafely(world, hero, targetX, targetZ);
      applyShield(hero, val, 3.5);
      break;
    }

    case "blizzard_freeze_zone": {
      const stunDur = 1.58 + 0.26 * rank;
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "stun", stunDur, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.9,
        colorHex,
      });
      break;
    }

    // ================= 1: Yan Yue (炎岳) =================
    case "leap_slam_aoe": {
      relocateHeroSafely(world, hero, targetX, targetZ);
      const hit = collectEnemiesInCircle(world, hero.team, hero.x, hero.z, radius);
      for (let i = 0; i < hit.length; i++) {
        if (build === 0) applyCC(hit[i]!, "stun", 0.75, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "slam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius,
        durationSec: 0.45,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    case "furnace_shield_burn": {
      applyShield(hero, val, 4.2);
      const hit = collectEnemiesInCircle(world, hero.team, hero.x, hero.z, radius);
      let heroHits = 0;
      for (let i = 0; i < hit.length; i++) {
        if (hit[i]!.kind === "hero") heroHits++;
        applyDamage(world, hero, hit[i]!, val * 0.61, { isSpell: true, slotIndex: slot });
      }
      if (build === 1 && heroHits > 0) {
        applyHeal(world, hero, hero, hero.maxHp * 0.12 * heroHits, true);
      }
      emitVfx(world, {
        kind: "pulse",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius,
        durationSec: 0.45,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    case "magma_eruption_stun": {
      const stunDur = 1.35 + 0.29 * rank;
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "stun", stunDur, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "slam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.6,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    // ================= 2: Zhu Ling (竹翎) =================
    case "arrow_rain_aoe": {
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        if (build === 0) applyCC(hit[i]!, "slow", 2.0, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.5,
        colorHex,
      });
      break;
    }

    case "wind_dash_reposition": {
      const dashDist = Math.max(range, val);
      const dx = clamp(originX + dirX * dashDist, -limit, limit);
      const dz = clamp(originZ + dirZ * dashDist, -limit, limit);
      relocateHeroSafely(world, hero, dx, dz);
      if (build === 1) {
        hero.empoweredShots = 3;
      }
      break;
    }

    case "vine_entangle_stun": {
      const stunDur = 1.51 + 0.31 * rank;
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "stun", stunDur, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.85,
        colorHex,
      });
      break;
    }

    // ================= 3: Mo Ying (墨影) =================
    case "shadow_dash_aoe": {
      relocateHeroSafely(world, hero, targetX, targetZ);
      const hit = collectEnemiesInCircle(world, hero.team, hero.x, hero.z, radius);
      let triggerReset = false;
      for (let i = 0; i < hit.length; i++) {
        const u = hit[i]!;
        const wasLow = u.kind === "hero" && u.hp < u.maxHp * 0.45;
        applyDamage(world, hero, u, val, { isSpell: true, slotIndex: slot });
        const nowLow = u.kind === "hero" && (u.dead || u.hp < u.maxHp * 0.45);
        if (build === 0 && (wasLow || nowLow)) {
          triggerReset = true;
        }
      }
      if (triggerReset && hero.qResetIcd <= 0) {
        hero.skillCooldowns[0] = 0;
        hero.qResetIcd = 6.0;
      }
      break;
    }

    case "shadow_shield_nova": {
      const shieldVal = build === 1 ? val * 1.5 : val;
      applyShield(hero, shieldVal, 3.7);
      const hit = collectEnemiesInCircle(world, hero.team, hero.x, hero.z, radius);
      for (let i = 0; i < hit.length; i++) {
        if (build === 1) applyCC(hit[i]!, "slow", 2.5, hero.id);
        applyDamage(world, hero, hit[i]!, val * 0.77, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "pulse",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius,
        durationSec: 0.4,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    case "shadow_execute_blink": {
      relocateHeroSafely(world, hero, targetX, targetZ);
      const hit = collectEnemiesInCircle(world, hero.team, hero.x, hero.z, radius);
      for (let i = 0; i < hit.length; i++) {
        const u = hit[i]!;
        const missingRatio = clamp(1 - u.hp / Math.max(1, u.maxHp), 0, 1);
        const execDmg = val * (1 + 0.86 * missingRatio);
        applyDamage(world, hero, u, execDmg, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "slam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius,
        durationSec: 0.5,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    // ================= 4: Ming Xuan (明轩) =================
    case "radiant_seal_stun": {
      const stunDur = 1.0 + 0.13 * rank;
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "stun", stunDur, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      if (build === 0) {
        const allies = collectAlliesInCircle(world, hero.team, targetX, targetZ, radius, true);
        for (let i = 0; i < allies.length; i++) {
          applyShield(allies[i]!, 180, 4.0);
        }
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.45,
        colorHex,
      });
      break;
    }

    case "radiant_aoe_heal": {
      const allies = collectAlliesInCircle(world, hero.team, hero.x, hero.z, radius, false);
      for (let i = 0; i < allies.length; i++) {
        applyHeal(world, hero, allies[i]!, val, true);
      }
      if (build === 1) {
        const enemies = collectEnemiesInCircle(world, hero.team, hero.x, hero.z, radius);
        for (let i = 0; i < enemies.length; i++) {
          applyDamage(world, hero, enemies[i]!, 150, { isSpell: true, slotIndex: slot });
        }
      }
      emitVfx(world, {
        kind: "pulse",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius,
        durationSec: 0.5,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    case "dawn_sanctuary_heal_dmg": {
      const allies = collectAlliesInCircle(world, hero.team, targetX, targetZ, radius, false);
      for (let i = 0; i < allies.length; i++) {
        applyHeal(world, hero, allies[i]!, val, true);
      }
      const enemies = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < enemies.length; i++) {
        applyDamage(world, hero, enemies[i]!, val, { isSpell: true, slotIndex: slot });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.9,
        colorHex,
      });
      break;
    }

    // ================= 5: Bi Xi (碧汐) =================
    case "tidal_wave_boomerang": {
      const endX = clamp(originX + dirX * range, -limit, limit);
      const endZ = clamp(originZ + dirZ * range, -limit, limit);
      const outHits = collectEnemiesAlongLine(world, hero.team, originX, originZ, endX, endZ, radius);
      for (let i = 0; i < outHits.length; i++) {
        applyCC(outHits[i]!, "slow", 1.8, hero.id);
        applyDamage(world, hero, outHits[i]!, val, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "beam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        fromX: originX,
        fromZ: originZ,
        x: endX,
        z: endZ,
        radius,
        durationSec: 0.45,
        colorHex,
        slotIndex: slot,
        isLine: true,
      });
      scheduleDelayedEffect(world, 0.58, (w) => {
        const retToX = hero.dead ? originX : hero.x;
        const retToZ = hero.dead ? originZ : hero.z;
        const allies = collectAlliesAlongLine(w, hero.team, endX, endZ, retToX, retToZ, radius);
        for (let i = 0; i < allies.length; i++) {
          applyHeal(w, hero, allies[i]!, val * 0.72, true);
        }
        if (build === 0) {
          const enemies = collectEnemiesAlongLine(w, hero.team, endX, endZ, retToX, retToZ, radius);
          for (let i = 0; i < enemies.length; i++) {
            applyDamage(w, hero, enemies[i]!, val * 0.45, { isSpell: true, slotIndex: slot });
          }
        }
        emitVfx(w, {
          kind: "echo",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          fromX: endX,
          fromZ: endZ,
          x: retToX,
          z: retToZ,
          radius,
          durationSec: 0.4,
          colorHex,
          slotIndex: slot,
          isLine: true,
        });
      });
      break;
    }

    case "healing_pool_dot_hot": {
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 4.0,
        colorHex,
      });
      for (let tick = 0; tick < 4; tick++) {
        scheduleDelayedEffect(world, tick * 1.0, (w) => {
          const allies = collectAlliesInCircle(w, hero.team, targetX, targetZ, radius, false);
          for (let i = 0; i < allies.length; i++) {
            applyHeal(w, hero, allies[i]!, val, tick === 0);
          }
          const enemies = collectEnemiesInCircle(w, hero.team, targetX, targetZ, radius);
          for (let i = 0; i < enemies.length; i++) {
            if (build === 1) applyCC(enemies[i]!, "slow", 1.18, hero.id);
            applyDamage(w, hero, enemies[i]!, val * 0.68, { isSpell: true, slotIndex: slot });
          }
        });
      }
      break;
    }

    case "vortex_pull_stun": {
      const stunDur = 1.2 + 0.3 * rank;
      const buildings = getBuildingObstacles(world);
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        const u = hit[i]!;
        if (u.ccImmune <= 0) {
          const pullX = u.x + (targetX - u.x) * 0.71;
          const pullZ = u.z + (targetZ - u.z) * 0.71;
          const safe = resolveSafePosition(world.nav, pullX, pullZ, u.bodyRadius, buildings);
          u.x = safe.x;
          u.z = safe.z;
          syncUnitTerrain(world, u);
        }
        applyCC(u, "stun", stunDur, hero.id);
        applyDamage(world, hero, u, val, { isSpell: true, slotIndex: slot });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.9,
        colorHex,
      });
      break;
    }

    // ================= 6: Yan Feng (燕锋) =================
    case "lance_thrust_bleed": {
      const endX = clamp(originX + dirX * range, -limit, limit);
      const endZ = clamp(originZ + dirZ * range, -limit, limit);
      const hit = collectEnemiesAlongLine(world, hero.team, originX, originZ, endX, endZ, radius);
      for (let i = 0; i < hit.length; i++) {
        const u = hit[i]!;
        const alreadyBleeding = u.bleedTimer > 0;
        const hitDmg = build === 0 && alreadyBleeding ? val * 1.5 : val;
        applyDamage(world, hero, u, hitDmg, { isSpell: true, slotIndex: slot });
        if (!u.dead) {
          u.bleedTimer = Math.max(u.bleedTimer, 3.2);
          for (let t = 1; t <= 3; t++) {
            scheduleDelayedEffect(world, t, (w) => {
              if (!u.dead) {
                applyDamage(w, hero, u, val * 0.2, { isSpell: true, slotIndex: slot });
              }
            });
          }
        }
      }
      emitVfx(world, {
        kind: "beam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        fromX: originX,
        fromZ: originZ,
        x: endX,
        z: endZ,
        radius,
        durationSec: 0.35,
        colorHex,
        slotIndex: slot,
        isLine: true,
      });
      break;
    }

    case "parry_counter_stun": {
      hero.parry = 1.6;
      hero.parryCounterDmg = val;
      emitVfx(world, {
        kind: "parry",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius: 1.5,
        durationSec: 1.6,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    case "lance_charge_shield_stun": {
      const endX = clamp(originX + dirX * range, -limit, limit);
      const endZ = clamp(originZ + dirZ * range, -limit, limit);
      relocateHeroSafely(world, hero, endX, endZ);
      applyShield(hero, val * 0.82, 5.0);
      const stunDur = 1.15 + 0.34 * rank;
      const hit = collectEnemiesAlongLine(world, hero.team, originX, originZ, hero.x, hero.z, radius);
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "stun", stunDur, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "beam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        fromX: originX,
        fromZ: originZ,
        x: hero.x,
        z: hero.z,
        radius,
        durationSec: 0.45,
        colorHex,
        slotIndex: slot,
        isLine: true,
        isJump: true,
      });
      break;
    }

    // ================= 7: Lu Qiao (鲁巧) =================
    case "delayed_bomb_slow": {
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: build === 0 ? 1.32 : 0.52,
        colorHex,
      });
      scheduleDelayedEffect(world, 0.52, (w) => {
        const hit = collectEnemiesInCircle(w, hero.team, targetX, targetZ, radius);
        for (let i = 0; i < hit.length; i++) {
          applyCC(hit[i]!, "slow", 1.3, hero.id);
          applyDamage(w, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
        }
        emitVfx(w, {
          kind: "slam",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: targetX,
          z: targetZ,
          radius,
          durationSec: 0.4,
          colorHex,
          slotIndex: slot,
        });
      });
      if (build === 0) {
        scheduleDelayedEffect(world, 1.32, (w) => {
          const hit = collectEnemiesInCircle(w, hero.team, targetX, targetZ, radius);
          for (let i = 0; i < hit.length; i++) {
            applyDamage(w, hero, hit[i]!, val * 0.45, { isSpell: true, slotIndex: slot });
          }
          emitVfx(w, {
            kind: "echo",
            sourceId: hero.id,
            team: hero.team,
            heroIndex: hero.heroIndex,
            x: targetX,
            z: targetZ,
            radius,
            durationSec: 0.4,
            colorHex,
            slotIndex: slot,
          });
        });
      }
      break;
    }

    case "deploy_auto_turret": {
      enforceSummonCap(world, hero.id, "turret", 2);
      const safe = resolveSafePosition(world.nav, targetX, targetZ, 0.49, getBuildingObstacles(world));
      const turretHp = Math.round(300 + 18 * hero.level);
      const turretAtk = Math.round(val * (build === 1 ? 1.4 : 1));
      const base = createBaseUnitFields({
        id: world.nextEntityId++,
        kind: "turret",
        team: hero.team,
        x: safe.x,
        y: world.topology.sampleGroundHeight(safe.x, safe.z),
        z: safe.z,
        elevationTier: world.topology.sampleElevationTier(safe.x, safe.z),
        hp: turretHp,
        damage: turretAtk,
        armor: 4,
        range: 8.7,
        moveSpeed: 0,
        bodyRadius: 0.49,
        visionRadius: 10,
        basePeriod: 0.86,
        attackWindupSec: 0.1,
        projectileSpeed: 28,
      });
      const turret: InternalMinion = {
        ...base,
        kind: "turret",
        team: hero.team,
        lane: hero.lane,
        ownerId: hero.id,
        expiresInSec: 13.0,
        laneArcDist: 0,
        laneLateral: 0,
      };
      world.minions.push(turret);
      emitVfx(world, {
        kind: "summon",
        sourceId: hero.id,
        targetId: turret.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: turret.x,
        z: turret.z,
        radius: 1.4,
        durationSec: 0.5,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    case "four_wave_artillery": {
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 2.3,
        colorHex,
      });
      for (let wave = 0; wave < 4; wave++) {
        const isFinal = wave === 3;
        scheduleDelayedEffect(world, 0.4 + wave * 0.58, (w) => {
          const hit = collectEnemiesInCircle(w, hero.team, targetX, targetZ, radius);
          for (let i = 0; i < hit.length; i++) {
            if (isFinal) applyCC(hit[i]!, "stun", 0.78, hero.id);
            applyDamage(w, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
          }
          emitVfx(w, {
            kind: "slam",
            sourceId: hero.id,
            team: hero.team,
            heroIndex: hero.heroIndex,
            x: targetX,
            z: targetZ,
            radius,
            durationSec: 0.42,
            colorHex,
            slotIndex: slot,
          });
        });
      }
      break;
    }

    // ================= 8: Song Bo (松伯) =================
    case "root_zone_dmg": {
      const rootDur = 1.24 + 0.19 * rank + (build === 0 ? 0.8 : 0);
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "root", rootDur, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.75,
        colorHex,
      });
      break;
    }

    case "bark_shield_thorns": {
      applyShield(hero, val, 5.0);
      hero.mirror = Math.max(hero.mirror, 5.0);
      hero.thorns = Math.max(hero.thorns, (18 + 4.5 * rank) * 0.01);
      if (build === 1) {
        const allies = collectAlliesInCircle(world, hero.team, hero.x, hero.z, 6.0, false);
        for (let i = 0; i < allies.length; i++) {
          applyHeal(world, hero, allies[i]!, val * 0.7, true);
        }
      }
      break;
    }

    case "summon_two_guardians_heal": {
      const allies = collectAlliesInCircle(world, hero.team, targetX, targetZ, radius, false);
      for (let i = 0; i < allies.length; i++) {
        applyHeal(world, hero, allies[i]!, val, true);
      }
      const laneId = findNearestLaneId(world, targetX, targetZ);
      const laneLen = world.topology.lanes[laneId]!.totalLength;
      const gHp = Math.round(520 + 28 * hero.level);
      const gAtk = Math.round(58 + 33 * rank);
      const buildings = getBuildingObstacles(world);
      for (let idx = 0; idx < 2; idx++) {
        enforceSummonCap(world, hero.id, "guardian", 4);
        const offset = idx === 0 ? -1.1 : 1.1;
        const safe = resolveSafePosition(world.nav, targetX + offset, targetZ - offset, 0.57, buildings);
        const rawArc = projectOntoLane(laneId, safe);
        const laneArcDist = hero.team === "azure" ? rawArc : laneLen - rawArc;
        const base = createBaseUnitFields({
          id: world.nextEntityId++,
          kind: "guardian",
          team: hero.team,
          x: safe.x,
          y: world.topology.sampleGroundHeight(safe.x, safe.z),
          z: safe.z,
          elevationTier: world.topology.sampleElevationTier(safe.x, safe.z),
          hp: gHp,
          damage: gAtk,
          armor: 5,
          range: 2.4,
          moveSpeed: 4.9,
          bodyRadius: 0.57,
          visionRadius: 9,
          basePeriod: 1.05,
          attackWindupSec: 0.19,
          projectileSpeed: 0,
        });
        const guardian: InternalMinion = {
          ...base,
          kind: "guardian",
          team: hero.team,
          lane: laneId,
          ownerId: hero.id,
          expiresInSec: 23.0,
          laneArcDist,
          laneLateral: 0,
        };
        world.minions.push(guardian);
        emitVfx(world, {
          kind: "summon",
          sourceId: hero.id,
          targetId: guardian.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: guardian.x,
          z: guardian.z,
          radius: 1.5,
          durationSec: 0.55,
          colorHex,
          slotIndex: slot,
        });
      }
      break;
    }

    // ================= 9: Lei Xing (雷行) =================
    case "chain_lightning_bounce": {
      const initialCandidates = collectEnemiesInCircle(world, hero.team, targetX, targetZ, Math.max(radius, 2.4));
      let first: InternalUnit | null = null;
      let bestDistSq = Infinity;
      for (let i = 0; i < initialCandidates.length; i++) {
        const u = initialCandidates[i]!;
        const dSq = (u.x - targetX) ** 2 + (u.z - targetZ) ** 2;
        if (dSq < bestDistSq) {
          bestDistSq = dSq;
          first = u;
        }
      }
      if (first) {
        const visited = new Set<number>([first.id]);
        applyDamage(world, hero, first, val, { isSpell: true, slotIndex: slot });
        emitVfx(world, {
          kind: "beam",
          sourceId: hero.id,
          targetId: first.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          fromX: originX,
          fromZ: originZ,
          x: first.x,
          z: first.z,
          radius: 0.5,
          durationSec: 0.25,
          colorHex,
          slotIndex: slot,
          isLine: true,
        });

        const maxJumps = 2 + rank;
        let lastX = first.x;
        let lastZ = first.z;
        const doJump = (jumpNum: number): void => {
          if (jumpNum > maxJumps) return;
          scheduleDelayedEffect(world, 0.12, (w) => {
            const nearby = collectEnemiesInCircle(w, hero.team, lastX, lastZ, 5.8);
            let next: InternalUnit | null = null;
            let bestSq = Infinity;
            for (let i = 0; i < nearby.length; i++) {
              const cand = nearby[i]!;
              if (visited.has(cand.id)) continue;
              const dSq = (cand.x - lastX) ** 2 + (cand.z - lastZ) ** 2;
              if (dSq < bestSq) {
                bestSq = dSq;
                next = cand;
              }
            }
            if (!next) return;
            visited.add(next.id);
            const decay = build === 0 ? 1 : Math.pow(0.82, jumpNum);
            emitVfx(w, {
              kind: "beam",
              sourceId: hero.id,
              targetId: next.id,
              team: hero.team,
              heroIndex: hero.heroIndex,
              fromX: lastX,
              fromZ: lastZ,
              x: next.x,
              z: next.z,
              radius: 0.45,
              durationSec: 0.24,
              colorHex,
              slotIndex: slot,
              isLine: true,
            });
            applyDamage(w, hero, next, val * decay, { isSpell: true, slotIndex: slot });
            lastX = next.x;
            lastZ = next.z;
            doJump(jumpNum + 1);
          });
        };
        doJump(1);
      }
      break;
    }

    case "blink_delayed_origin_strike": {
      relocateHeroSafely(world, hero, targetX, targetZ);
      if (build === 1) {
        applyShield(hero, val, 3.5);
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: originX,
        z: originZ,
        radius: 2.8,
        durationSec: 0.6,
        colorHex,
      });
      scheduleDelayedEffect(world, 0.6, (w) => {
        const hit = collectEnemiesInCircle(w, hero.team, originX, originZ, 2.8);
        for (let i = 0; i < hit.length; i++) {
          applyCC(hit[i]!, "slow", 1.5, hero.id);
          applyDamage(w, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
        }
        emitVfx(w, {
          kind: "pulse",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: originX,
          z: originZ,
          radius: 2.8,
          durationSec: 0.35,
          colorHex,
          slotIndex: slot,
        });
      });
      break;
    }

    case "long_beam_silence": {
      const endX = clamp(originX + dirX * range, -limit, limit);
      const endZ = clamp(originZ + dirZ * range, -limit, limit);
      const silenceDur = 1.85 + 0.35 * rank;
      scheduleDelayedEffect(world, 0.62, (w) => {
        const hit = collectEnemiesAlongLine(w, hero.team, originX, originZ, endX, endZ, radius);
        for (let i = 0; i < hit.length; i++) {
          applyCC(hit[i]!, "silence", silenceDur, hero.id);
          applyDamage(w, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
        }
        emitVfx(w, {
          kind: "beam",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          fromX: originX,
          fromZ: originZ,
          x: endX,
          z: endZ,
          radius,
          durationSec: 0.55,
          colorHex,
          slotIndex: slot,
          isLine: true,
        });
      });
      break;
    }

    // ================= 10: Ci Heng (瓷衡) =================
    case "time_mark_snapback": {
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      const marked: Array<{ unit: InternalUnit; markX: number; markZ: number }> = [];
      for (let i = 0; i < hit.length; i++) {
        const u = hit[i]!;
        applyCC(u, "slow", 1.25, hero.id);
        u.timeTrail = 1.25;
        u.timeTrailX = u.x;
        u.timeTrailZ = u.z;
        marked.push({ unit: u, markX: u.x, markZ: u.z });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 1.25,
        colorHex,
      });
      scheduleDelayedEffect(world, 1.25, (w) => {
        const buildings = getBuildingObstacles(w);
        for (let i = 0; i < marked.length; i++) {
          const entry = marked[i]!;
          if (entry.unit.dead) continue;
          if (entry.unit.ccImmune <= 0) {
            const safe = resolveSafePosition(w.nav, entry.markX, entry.markZ, entry.unit.bodyRadius, buildings);
            entry.unit.x = safe.x;
            entry.unit.z = safe.z;
            syncUnitTerrain(w, entry.unit);
          }
          if (build === 0) applyCC(entry.unit, "silence", 1.2, hero.id);
          applyDamage(w, hero, entry.unit, val, { isSpell: true, slotIndex: slot });
        }
        emitVfx(w, {
          kind: "echo",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: targetX,
          z: targetZ,
          radius,
          durationSec: 0.4,
          colorHex,
          slotIndex: slot,
        });
      });
      break;
    }

    case "time_anchor_recall": {
      hero.timeAnchorRemainingSec = 4.0;
      hero.timeAnchorX = hero.x;
      hero.timeAnchorZ = hero.z;
      hero.timeAnchorHp = hero.hp;
      hero.timeAnchorMaxHeal = val;
      hero.timeAnchorRecastLock = 0.25;
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: hero.x,
        z: hero.z,
        radius: 1.2,
        durationSec: 4.0,
        colorHex,
      });
      break;
    }

    case "chrono_cage_root_silence_pop": {
      const initialHits = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < initialHits.length; i++) {
        applyCC(initialHits[i]!, "root", 2.0, hero.id);
        applyCC(initialHits[i]!, "silence", 2.0, hero.id);
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 2.0,
        colorHex,
      });
      scheduleDelayedEffect(world, 2.0, (w) => {
        const popHits = collectEnemiesInCircle(w, hero.team, targetX, targetZ, radius);
        for (let i = 0; i < popHits.length; i++) {
          applyDamage(w, hero, popHits[i]!, val, { isSpell: true, slotIndex: slot });
        }
        emitVfx(w, {
          kind: "slam",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: targetX,
          z: targetZ,
          radius,
          durationSec: 0.5,
          colorHex,
          slotIndex: slot,
        });
      });
      break;
    }

    // ================= 11: Pan Zhong (磐钟) =================
    case "shockwave_knockback": {
      const endX = clamp(originX + dirX * range, -limit, limit);
      const endZ = clamp(originZ + dirZ * range, -limit, limit);
      const buildings = getBuildingObstacles(world);
      const hit = collectEnemiesAlongLine(world, hero.team, originX, originZ, endX, endZ, radius);
      for (let i = 0; i < hit.length; i++) {
        const u = hit[i]!;
        if (u.ccImmune <= 0) {
          const safe = resolveSafePosition(world.nav, u.x + dirX * 2.8, u.z + dirZ * 2.8, u.bodyRadius, buildings);
          u.x = safe.x;
          u.z = safe.z;
          syncUnitTerrain(world, u);
        }
        if (build === 0) applyCC(u, "stun", 0.75, hero.id);
        applyDamage(world, hero, u, val, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "beam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        fromX: originX,
        fromZ: originZ,
        x: endX,
        z: endZ,
        radius,
        durationSec: 0.4,
        colorHex,
        slotIndex: slot,
        isLine: true,
      });
      break;
    }

    case "shield_aoe_taunt": {
      applyShield(hero, val, 4.0);
      const tauntDur = build === 1 ? 1.75 : 1.1;
      const hit = collectEnemiesInCircle(world, hero.team, hero.x, hero.z, Math.max(radius, 4.85));
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "taunt", tauntDur, hero.id);
      }
      emitVfx(world, {
        kind: "pulse",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius: Math.max(radius, 4.85),
        durationSec: 0.5,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    case "three_pulse_seismic_zone": {
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 1.7,
        colorHex,
      });
      for (let pulse = 0; pulse < 3; pulse++) {
        scheduleDelayedEffect(world, pulse * 0.71, (w) => {
          const hit = collectEnemiesInCircle(w, hero.team, targetX, targetZ, radius);
          for (let i = 0; i < hit.length; i++) {
            if (pulse === 0) applyCC(hit[i]!, "stun", 0.85, hero.id);
            else applyCC(hit[i]!, "slow", 1.1, hero.id);
            applyDamage(w, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
          }
          emitVfx(w, {
            kind: "slam",
            sourceId: hero.id,
            team: hero.team,
            heroIndex: hero.heroIndex,
            x: targetX,
            z: targetZ,
            radius,
            durationSec: 0.4,
            colorHex,
            slotIndex: slot,
          });
        });
      }
      break;
    }

    // ================= 12: Xi Wu (曦舞) =================
    case "chakram_boomerang": {
      const endX = clamp(originX + dirX * range, -limit, limit);
      const endZ = clamp(originZ + dirZ * range, -limit, limit);
      const outHits = collectEnemiesAlongLine(world, hero.team, originX, originZ, endX, endZ, radius);
      for (let i = 0; i < outHits.length; i++) {
        applyDamage(world, hero, outHits[i]!, val, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "beam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        fromX: originX,
        fromZ: originZ,
        x: endX,
        z: endZ,
        radius,
        durationSec: 0.4,
        colorHex,
        slotIndex: slot,
        isLine: true,
      });
      scheduleDelayedEffect(world, 0.65, (w) => {
        const retX = hero.dead ? originX : hero.x;
        const retZ = hero.dead ? originZ : hero.z;
        const retHits = collectEnemiesAlongLine(w, hero.team, endX, endZ, retX, retZ, radius);
        for (let i = 0; i < retHits.length; i++) {
          if (build === 0) applyCC(retHits[i]!, "slow", 2.0, hero.id);
          applyDamage(w, hero, retHits[i]!, val, { isSpell: true, slotIndex: slot });
        }
        emitVfx(w, {
          kind: "echo",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          fromX: endX,
          fromZ: endZ,
          x: retX,
          z: retZ,
          radius,
          durationSec: 0.4,
          colorHex,
          slotIndex: slot,
          isLine: true,
        });
      });
      break;
    }

    case "dash_attack_speed_buff": {
      relocateHeroSafely(world, hero, targetX, targetZ);
      hero.feather = 4.0;
      hero.featherHaste = val * 0.01;
      if (build === 1) {
        hero.hurry = Math.max(hero.hurry, 3.0);
      }
      break;
    }

    case "solar_buff_extra_bounce": {
      hero.solar = 7.0;
      hero.solarBonusDmg = val;
      recomputeHeroStats(hero);
      emitVfx(world, {
        kind: "pulse",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius: 2.4,
        durationSec: 0.6,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    // ================= 13: Shu Jian (书剑) =================
    case "ink_splash_mark_slow": {
      const markDur = build === 0 ? 8.0 : 5.0;
      const hit = collectEnemiesInCircle(world, hero.team, targetX, targetZ, radius);
      for (let i = 0; i < hit.length; i++) {
        const u = hit[i]!;
        applyCC(u, "slow", 1.55, hero.id);
        u.inkMark = Math.max(u.inkMark, markDur);
        u.inkMarkSourceId = hero.id;
        applyDamage(world, hero, u, val, { isSpell: true, slotIndex: slot });
      }
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey,
        x: targetX,
        z: targetZ,
        radius,
        durationSec: 0.55,
        colorHex,
      });
      break;
    }

    case "line_dash_root_marked": {
      const endX = clamp(originX + dirX * range, -limit, limit);
      const endZ = clamp(originZ + dirZ * range, -limit, limit);
      relocateHeroSafely(world, hero, endX, endZ);
      const hit = collectEnemiesAlongLine(world, hero.team, originX, originZ, hero.x, hero.z, radius);
      let markedHeroHits = 0;
      for (let i = 0; i < hit.length; i++) {
        const u = hit[i]!;
        if (u.inkMark > 0) {
          applyCC(u, "root", 1.4, hero.id);
          if (u.kind === "hero") markedHeroHits++;
        }
        applyDamage(world, hero, u, val, { isSpell: true, slotIndex: slot });
      }
      if (build === 1 && markedHeroHits > 0) {
        applyHeal(world, hero, hero, 180 * markedHeroHits, true);
      }
      break;
    }

    case "unit_blink_consume_mark": {
      if (unitTarget && !unitTarget.dead) {
        const offsetAngle = Math.atan2(originX - unitTarget.x, originZ - unitTarget.z);
        const blinkX = unitTarget.x + Math.sin(offsetAngle) * 1.1;
        const blinkZ = unitTarget.z + Math.cos(offsetAngle) * 1.1;
        relocateHeroSafely(world, hero, blinkX, blinkZ);
        let dmg = val;
        if (unitTarget.inkMark > 0) {
          unitTarget.inkMark = 0;
          dmg = val * 1.55;
          hero.skillCooldowns[1] = 0;
        }
        applyDamage(world, hero, unitTarget, dmg, { isSpell: true, slotIndex: slot });
        emitVfx(world, {
          kind: "slam",
          sourceId: hero.id,
          targetId: unitTarget.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: unitTarget.x,
          z: unitTarget.z,
          radius: 2.2,
          durationSec: 0.45,
          colorHex,
          slotIndex: slot,
        });
      }
      break;
    }

    // ================= 14: Yu Sheng (玉笙) =================
    case "sonic_line_silence": {
      const endX = clamp(originX + dirX * range, -limit, limit);
      const endZ = clamp(originZ + dirZ * range, -limit, limit);
      const silenceDur = build === 0 ? 2.5 : 1.6;
      const hit = collectEnemiesAlongLine(world, hero.team, originX, originZ, endX, endZ, radius);
      for (let i = 0; i < hit.length; i++) {
        applyCC(hit[i]!, "silence", silenceDur, hero.id);
        applyDamage(world, hero, hit[i]!, val, { isSpell: true, slotIndex: slot });
      }
      emitVfx(world, {
        kind: "beam",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        fromX: originX,
        fromZ: originZ,
        x: endX,
        z: endZ,
        radius,
        durationSec: 0.4,
        colorHex,
        slotIndex: slot,
        isLine: true,
      });
      break;
    }

    case "ally_cleanse_shield": {
      const targetAlly = unitTarget ?? hero;
      cleanseUnit(targetAlly, false);
      applyShield(targetAlly, val, 4.0);
      if (build === 1) {
        applyHeal(world, hero, targetAlly, 185, true);
      }
      emitVfx(world, {
        kind: "heal",
        sourceId: hero.id,
        targetId: targetAlly.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: targetAlly.x,
        z: targetAlly.z,
        radius: 1.8,
        durationSec: 0.5,
        colorHex,
        slotIndex: slot,
      });
      break;
    }

    case "global_team_heal_haste": {
      for (let i = 0; i < world.heroes.length; i++) {
        const ally = world.heroes[i]!;
        if (ally.dead || ally.team !== hero.team) continue;
        applyHeal(world, hero, ally, val, true);
        ally.hurry = Math.max(ally.hurry, 5.0);
      }
      break;
    }

    default:
      return { ok: false, reasonZh: `未识别的技能效果: ${skill.effectKey}` };
  }

  return { ok: true };
}

/**
 * Executes any of the 24 active items across the 17 shared cooldown buckets.
 */
export function executeActiveItem(
  world: WorldState,
  hero: InternalHero,
  invSlot: number,
  rawAim?: SkillAimPayload,
): SimActionResult {
  if (world.winner !== null) return { ok: false, reasonZh: "对局已结束" };
  if (hero.dead) return { ok: false, reasonZh: "阵亡期间无法使用装备" };
  if (invSlot < 0 || invSlot >= hero.itemIds.length) {
    return { ok: false, reasonZh: "装备栏位无效" };
  }
  const item: ItemDef | undefined = ITEMS_BY_ID.get(hero.itemIds[invSlot]!);
  if (!item || !item.active) {
    return { ok: false, reasonZh: "该装备没有主动技能" };
  }

  const active = item.active;
  const key = active.activeEffectKey;

  if (!active.usableWhileStunned && (hero.stun > 0 || hero.taunt > 0)) {
    return { ok: false, reasonZh: "受控期间无法使用该装备" };
  }
  if ((hero.gearCd[key] ?? 0) > 0.01) {
    return { ok: false, reasonZh: `${active.titleZh}冷却中` };
  }
  if (active.blockedByHeroDamageSec && world.time - hero.lastHeroHitTime < active.blockedByHeroDamageSec) {
    return { ok: false, reasonZh: `受英雄伤害后 ${active.blockedByHeroDamageSec} 秒内不可使用` };
  }
  if (key === "blink" && hero.root > 0) {
    return { ok: false, reasonZh: "被定身期间无法瞬移" };
  }
  if (key === "reset" && hero.skillCooldowns[0] <= 0.01 && hero.skillCooldowns[1] <= 0.01) {
    return { ok: false, reasonZh: "Q/W 均未处于冷却中" };
  }

  const aim =
    rawAim ??
    resolveSmartAim(world, hero, {
      castKind: active.castKind,
      targetFilter: active.targetFilter,
      range: active.range,
      radius: active.radius,
    });
  if (aim.canceled) return { ok: false, reasonZh: "已取消使用" };

  const limit = world.topology.playableHalfExtent - 0.6;
  const { targetX, targetZ } = resolveAimPointAndDir(hero, aim, active.range, limit);
  const up = active.isUpgradedTier;

  hero.gearCd[key] = active.cooldownSec;
  hero.recallRemainingSec = 0;
  hero.undoRecord = null;
  if (key !== "shroud") {
    hero.veil = 0;
  }

  const colorHex = "#E8C468";
  emitVfx(world, {
    kind: "item",
    sourceId: hero.id,
    team: hero.team,
    heroIndex: hero.heroIndex,
    fromX: hero.x,
    fromZ: hero.z,
    x: targetX,
    z: targetZ,
    radius: Math.max(1.2, active.radius),
    durationSec: 0.45,
    colorHex,
    itemEffectKey: key,
  });

  if (hero.id === world.playerId) {
    emitAudio(world, { kind: "item_use", x: hero.x, z: hero.z, own: true, intensity: 0.85 });
  }

  switch (key) {
    case "tide": {
      const allies = collectAlliesInCircle(world, hero.team, hero.x, hero.z, active.radius, true);
      for (let i = 0; i < allies.length; i++) {
        const ally = allies[i] as InternalHero;
        ally.mp = Math.min(ally.maxMp, ally.mp + 155);
      }
      break;
    }

    case "flame": {
      applyHeal(world, hero, hero, 310, true);
      const enemies = collectEnemiesInCircle(world, hero.team, hero.x, hero.z, active.radius);
      for (let i = 0; i < enemies.length; i++) {
        applyDamage(world, hero, enemies[i]!, 174, { isSpell: true });
      }
      break;
    }

    case "reflect": {
      hero.mirror = Math.max(hero.mirror, up ? 5.0 : 4.0);
      hero.thorns = Math.max(hero.thorns, up ? 0.55 : 0.34);
      break;
    }

    case "shock": {
      const dmg = up ? 480 : 270;
      const enemies = collectEnemiesInCircle(world, hero.team, targetX, targetZ, active.radius);
      for (let i = 0; i < enemies.length; i++) {
        if (up) applyCC(enemies[i]!, "stun", 0.6, hero.id);
        applyDamage(world, hero, enemies[i]!, dmg, { isSpell: true });
      }
      break;
    }

    case "freeze": {
      const enemies = collectEnemiesInCircle(world, hero.team, targetX, targetZ, active.radius);
      for (let i = 0; i < enemies.length; i++) {
        applyCC(enemies[i]!, "root", 1.45, hero.id);
      }
      break;
    }

    case "march": {
      const dur = up ? 8.0 : 6.0;
      const hasteBonus = up ? 0.55 : 0.35;
      const allies = collectAlliesInCircle(world, hero.team, hero.x, hero.z, active.radius, false);
      for (let i = 0; i < allies.length; i++) {
        const a = allies[i]!;
        a.banner = Math.max(a.banner, dur);
        a.bannerHaste = Math.max(a.bannerHaste, hasteBonus);
      }
      break;
    }

    case "blink": {
      relocateHeroSafely(world, hero, targetX, targetZ);
      break;
    }

    case "heal": {
      const healAmt = up ? 495 : 280;
      const allies = collectAlliesInCircle(world, hero.team, hero.x, hero.z, active.radius, false);
      for (let i = 0; i < allies.length; i++) {
        const a = allies[i]!;
        applyHeal(world, hero, a, healAmt, true);
        if (up) {
          cleanseUnit(a, true);
        }
      }
      break;
    }

    case "frenzy": {
      hero.frenzy = Math.max(hero.frenzy, 6.0);
      hero.silence = Math.max(hero.silence, 6.0);
      break;
    }

    case "shroud": {
      hero.veil = Math.max(hero.veil, 7.0);
      hero.hurry = Math.max(hero.hurry, 7.0);
      break;
    }

    case "execute": {
      const enemies = collectEnemiesInCircle(world, hero.team, targetX, targetZ, active.radius);
      for (let i = 0; i < enemies.length; i++) {
        const u = enemies[i]!;
        const bonus = Math.min(700, 0.14 * Math.max(0, u.maxHp - u.hp));
        applyDamage(world, hero, u, 175 + bonus, { isSpell: true });
      }
      break;
    }

    case "guard": {
      const allies = collectAlliesInCircle(world, hero.team, hero.x, hero.z, active.radius, true);
      for (let i = 0; i < allies.length; i++) {
        applyShield(allies[i]!, 530, 7.0);
      }
      break;
    }

    case "reset": {
      hero.skillCooldowns[0] = 0;
      hero.skillCooldowns[1] = 0;
      break;
    }

    case "silence": {
      const enemies = collectEnemiesInCircle(world, hero.team, targetX, targetZ, active.radius);
      for (let i = 0; i < enemies.length; i++) {
        applyCC(enemies[i]!, "silence", 2.8, hero.id);
      }
      break;
    }

    case "meteor": {
      addZoneEffect(world, {
        sourceId: hero.id,
        team: hero.team,
        decalKey: "crack",
        x: targetX,
        z: targetZ,
        radius: active.radius,
        durationSec: active.delaySec,
        colorHex: "#FF8B52",
      });
      scheduleDelayedEffect(world, active.delaySec, (w) => {
        const enemies = collectEnemiesInCircle(w, hero.team, targetX, targetZ, active.radius);
        for (let i = 0; i < enemies.length; i++) {
          applyCC(enemies[i]!, "stun", 1.1, hero.id);
          applyDamage(w, hero, enemies[i]!, 590, { isSpell: true });
        }
        emitVfx(w, {
          kind: "slam",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: targetX,
          z: targetZ,
          radius: active.radius,
          durationSec: 0.55,
          colorHex: "#FF8B52",
          itemEffectKey: "meteor",
        });
      });
      break;
    }

    case "cleanse": {
      cleanseUnit(hero, false);
      hero.ccImmune = Math.max(hero.ccImmune, 3.0);
      break;
    }

    case "bloom": {
      applyHeal(world, hero, hero, hero.maxHp * 0.32, true);
      break;
    }
  }

  return { ok: true };
}

/**
 * Executes any of the 5 universal utilities (`recall`, `heal`, `flash`, `ward_obs`, `ward_sentry`).
 */
export function executeUtility(
  world: WorldState,
  hero: InternalHero,
  kind: UtilityKind,
  rawAim?: SkillAimPayload,
): SimActionResult {
  if (world.winner !== null) return { ok: false, reasonZh: "对局已结束" };
  if (hero.dead) return { ok: false, reasonZh: "阵亡期间无法使用" };
  if (hero.stun > 0 || hero.taunt > 0) return { ok: false, reasonZh: "受控期间无法使用" };

  const def = UTILITIES_BY_KIND[kind];
  if (hero.utilityCooldowns[kind] > 0.01) {
    return { ok: false, reasonZh: `${def.nameZh}冷却中` };
  }

  const limit = world.topology.playableHalfExtent - 0.6;

  switch (kind) {
    case "recall": {
      if (hero.recallRemainingSec > 0) {
        return { ok: true };
      }
      hero.recallRemainingSec = def.channelSec;
      hero.hasMoveGoal = false;
      hero.targetId = null;
      hero.marchLaneActive = false;
      hero.joyVx = 0;
      hero.joyVz = 0;
      hero.joyActive = false;
      emitVfx(world, {
        kind: "recall",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: hero.x,
        z: hero.z,
        radius: 1.5,
        durationSec: def.channelSec,
        colorHex: "#6CE8DE",
      });
      if (hero.id === world.playerId) {
        emitAudio(world, { kind: "recall", x: hero.x, z: hero.z, own: true, intensity: 0.8 });
      }
      return { ok: true };
    }

    case "heal": {
      hero.utilityCooldowns.heal = def.cooldownSec;
      hero.recallRemainingSec = 0;
      hero.undoRecord = null;
      applyHeal(world, hero, hero, hero.maxHp * 0.15, true);
      hero.hurry = Math.max(hero.hurry, 2.0);
      let bestAlly: InternalHero | null = null;
      let bestPct = Infinity;
      const rSq = def.radius * def.radius;
      for (let i = 0; i < world.heroes.length; i++) {
        const a = world.heroes[i]!;
        if (a.dead || a.team !== hero.team || a.id === hero.id) continue;
        if ((a.x - hero.x) ** 2 + (a.z - hero.z) ** 2 > rSq) continue;
        const pct = a.hp / Math.max(1, a.maxHp);
        if (pct < bestPct) {
          bestPct = pct;
          bestAlly = a;
        }
      }
      if (bestAlly) {
        applyHeal(world, hero, bestAlly, bestAlly.maxHp * 0.15, true);
        bestAlly.hurry = Math.max(bestAlly.hurry, 2.0);
      }
      return { ok: true };
    }

    case "flash": {
      if (hero.root > 0) return { ok: false, reasonZh: "被定身期间无法闪现" };
      const aim =
        rawAim ??
        resolveSmartAim(world, hero, {
          castKind: def.castKind,
          targetFilter: def.targetFilter,
          range: def.range,
          radius: def.radius,
        });
      if (aim.canceled) return { ok: false, reasonZh: "已取消施法" };
      const { targetX, targetZ } = resolveAimPointAndDir(hero, aim, def.range, limit);
      const fromX = hero.x;
      const fromZ = hero.z;
      relocateHeroSafely(world, hero, targetX, targetZ);
      hero.utilityCooldowns.flash = def.cooldownSec;
      hero.recallRemainingSec = 0;
      hero.undoRecord = null;
      hero.veil = 0;
      emitVfx(world, {
        kind: "cast",
        sourceId: hero.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        fromX,
        fromZ,
        x: hero.x,
        z: hero.z,
        radius: 1.2,
        durationSec: 0.35,
        colorHex: "#F5D77A",
        isJump: true,
      });
      if (hero.id === world.playerId) {
        emitAudio(world, { kind: "skill_cast", x: hero.x, z: hero.z, own: true, intensity: 0.85 });
      }
      return { ok: true };
    }

    case "ward_obs":
    case "ward_sentry": {
      const idx = kind === "ward_obs" ? 0 : 1;
      const wardDef = WARDS[idx]!;
      if (hero.wardCharges[idx]! <= 0) {
        return { ok: false, reasonZh: `未携带${wardDef.nameZh}` };
      }
      const aim =
        rawAim ??
        resolveSmartAim(world, hero, {
          castKind: def.castKind,
          targetFilter: def.targetFilter,
          range: wardDef.placeRange,
          radius: 0.46,
        });
      if (aim.canceled) return { ok: false, reasonZh: "已取消插灯" };
      const { targetX, targetZ } = resolveAimPointAndDir(hero, aim, wardDef.placeRange, limit);
      const safe = resolveSafePosition(world.nav, targetX, targetZ, 0.28, getBuildingObstacles(world));

      hero.wardCharges[idx] = hero.wardCharges[idx]! - 1;
      hero.utilityCooldowns[kind] = def.cooldownSec;
      hero.recallRemainingSec = 0;

      const base = createBaseUnitFields({
        id: world.nextEntityId++,
        kind: "ward",
        team: hero.team,
        x: safe.x,
        y: world.topology.sampleGroundHeight(safe.x, safe.z),
        z: safe.z,
        elevationTier: world.topology.sampleElevationTier(safe.x, safe.z),
        hp: wardDef.hitsToDestroy,
        damage: 0,
        armor: 0,
        range: 0,
        moveSpeed: 0,
        bodyRadius: 0.28,
        visionRadius: wardDef.sightRadius,
        basePeriod: 1,
        attackWindupSec: 0,
        projectileSpeed: 0,
      });
      const ward: InternalWard = {
        ...base,
        kind: "ward",
        team: hero.team,
        wardKind: kind,
        ownerId: hero.id,
        expiresInSec: wardDef.lifetimeSec,
        trueSightRadius: wardDef.trueSightRadius,
      };
      world.wards.push(ward);

      emitVfx(world, {
        kind: "ward",
        sourceId: hero.id,
        targetId: ward.id,
        team: hero.team,
        heroIndex: hero.heroIndex,
        x: ward.x,
        z: ward.z,
        radius: wardDef.sightRadius * 0.25,
        durationSec: 0.5,
        colorHex: wardDef.color,
      });
      if (hero.id === world.playerId) {
        emitAudio(world, { kind: "ward_place", x: ward.x, z: ward.z, own: true, intensity: 0.7 });
      }
      return { ok: true };
    }
  }
}

/**
 * Triggers river rune pickup effects for the picking hero and their team.
 */
export function applyRuneEffect(world: WorldState, hero: InternalHero, runeKind: string): void {
  switch (runeKind) {
    case "gale":
      hero.wind = Math.max(hero.wind, 20);
      break;
    case "spring":
      applyHeal(world, hero, hero, hero.maxHp * 0.35, true);
      hero.mp = Math.min(hero.maxMp, hero.mp + hero.maxMp * 0.35);
      applyShield(hero, 250, 8);
      break;
    case "edge":
      hero.fury = Math.max(hero.fury, 22);
      break;
    case "hourglass":
      hero.skillCooldowns[0] = 0;
      hero.skillCooldowns[1] = 0;
      hero.timeWarp = Math.max(hero.timeWarp, 18);
      break;
    case "mist":
      hero.veil = Math.max(hero.veil, 18);
      break;
    case "bounty": {
      const g = Math.round(124 * world.pace.goldScale);
      const xp = 113 * world.pace.xpScale;
      for (let i = 0; i < world.heroes.length; i++) {
        const ally = world.heroes[i]!;
        if (ally.team !== hero.team) continue;
        ally.gold += g;
        grantXp(world, ally, xp);
      }
      if (hero.id === world.playerId) {
        emitPopup(world, {
          kind: "gold",
          x: hero.x,
          y: hero.y,
          z: hero.z,
          text: `全队+${g}金`,
          colorHex: "#E8C468",
        });
      }
      break;
    }
  }
}
