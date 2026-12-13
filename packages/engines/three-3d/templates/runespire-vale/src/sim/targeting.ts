/**
 * Runespire Vale (圣符峡谷) — Smart Target-Locking & Quick-Cast Aim Resolution
 *
 * Implements King-of-Glory style target filtering (`auto | hero | minion | tower`),
 * priority strategies (`nearest | lowest_hp | lowest_pct`), and smart skill aiming.
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import type {
  SkillAimPayload,
  SkillCastKind,
  TargetFilter,
  TargetLockMode,
  TargetPriorityStrategy,
  Vec2,
} from "../types.ts";
import {
  findUnitById,
  getAllUnits,
  type InternalCore,
  type InternalHero,
  type InternalTower,
  type InternalUnit,
  type WorldState,
} from "./state.ts";
import { isUnitVisibleToTeam, type VisionUnitLike } from "./vision.ts";

export interface SmartAimSpec {
  readonly castKind: SkillCastKind;
  readonly targetFilter: TargetFilter;
  readonly range: number;
  readonly radius: number;
  readonly effectKey?: string;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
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

export function isTowerProtectedCheck(world: WorldState, tower: InternalTower): boolean {
  if (tower.tier === 1) return false;
  for (let i = 0; i < world.towers.length; i++) {
    const other = world.towers[i]!;
    if (other.team === tower.team && other.lane === tower.lane && other.tier === 1 && !other.dead) {
      return true;
    }
  }
  return false;
}

export function isCoreProtectedCheck(world: WorldState, core: InternalCore): boolean {
  let aliveInner = 0;
  for (let i = 0; i < world.towers.length; i++) {
    const t = world.towers[i]!;
    if (t.team === core.team && t.tier === 2 && !t.dead) {
      aliveInner++;
    }
  }
  return aliveInner >= 3;
}

export function isUnitProtected(world: WorldState, target: InternalUnit): boolean {
  if (target.kind === "tower") return isTowerProtectedCheck(world, target as InternalTower);
  if (target.kind === "core") return isCoreProtectedCheck(world, target as InternalCore);
  return false;
}

/**
 * Checks whether `attacker` can legally target `target` with a basic attack.
 */
export function isAttackableTarget(
  world: WorldState,
  attacker: InternalUnit,
  target: InternalUnit,
  allVision?: readonly VisionUnitLike[],
): boolean {
  if (target.dead || target.id === attacker.id) return false;
  if (isUnitProtected(world, target)) return false;

  // Friendly target: only allow denying own lane minions below 50% HP by heroes
  if (target.team === attacker.team) {
    return (
      attacker.kind === "hero" &&
      (target.kind === "creep" || target.kind === "ranged") &&
      target.hp < target.maxHp * 0.5
    );
  }

  // Wards can only be attacked by heroes
  if (target.kind === "ward" && attacker.kind !== "hero") {
    return false;
  }

  // Visibility check for team units
  if (attacker.team === "azure" || attacker.team === "vermilion") {
    const visionList = allVision ?? getAllUnits(world).map(toVisionLike);
    if (!isUnitVisibleToTeam(world.treeGrid, toVisionLike(target), attacker.team, visionList, world.duskFactor)) {
      return false;
    }
  }

  return true;
}

function matchesLockFilter(target: InternalUnit, filter: TargetLockMode): boolean {
  if (filter === "auto") return true;
  if (filter === "hero") return target.kind === "hero";
  if (filter === "tower") return target.kind === "tower" || target.kind === "core";
  // "minion": lane creeps, jungle neutrals, turrets, guardians
  return (
    target.kind === "creep" ||
    target.kind === "ranged" ||
    target.kind === "beast" ||
    target.kind === "turret" ||
    target.kind === "guardian"
  );
}

function compareByStrategy(
  a: InternalUnit,
  b: InternalUnit,
  distA: number,
  distB: number,
  strategy: TargetPriorityStrategy,
): number {
  if (strategy === "lowest_hp") {
    const hpA = a.hp + a.shield;
    const hpB = b.hp + b.shield;
    if (Math.abs(hpA - hpB) > 1) return hpA - hpB;
    return distA - distB;
  }
  if (strategy === "lowest_pct") {
    const pctA = (a.hp + a.shield) / Math.max(1, a.maxHp);
    const pctB = (b.hp + b.shield) / Math.max(1, b.maxHp);
    if (Math.abs(pctA - pctB) > 0.01) return pctA - pctB;
    return distA - distB;
  }
  return distA - distB;
}

/**
 * King-of-Glory style smart target lock for basic attacks.
 *
 * - `auto` (Main Attack): STRICTLY prioritizes visible, attackable enemy heroes within the
 *   hero-lock pursuit radius (`Math.max(range + 4.5, 10.5)`), respecting `strategy`
 *   (`lowest_hp` | `lowest_pct` | `nearest`), regardless of closer minions/towers/neutrals.
 *   Only when ZERO enemy heroes exist in that radius does it fall back cleanly in order:
 *   enemy lane minions/summons/wards -> attackable enemy towers/core -> aggroed or nearby neutrals.
 * - `hero`: strictly locks visible enemy heroes using `strategy`.
 * - `minion` (Creep / Last-Hit): strictly locks creeps/summons/neutrals, prioritizing last-hittable minions.
 * - `tower` (Siege Tower): strictly locks attackable enemy towers/core.
 */
export function findBasicAttackTarget(
  world: WorldState,
  attacker: InternalHero,
  filter: TargetLockMode,
  strategy: TargetPriorityStrategy,
  explicitTargetId?: number,
  searchRadius?: number,
): InternalUnit | null {
  const allUnits = getAllUnits(world);
  const visionList = allUnits.map(toVisionLike);

  if (explicitTargetId !== undefined) {
    const explicit = findUnitById(world, explicitTargetId);
    if (
      explicit &&
      isAttackableTarget(world, attacker, explicit, visionList) &&
      (filter === "auto" || matchesLockFilter(explicit, filter))
    ) {
      return explicit;
    }
    // Explicit target was invalid/protected/invisible: do NOT fall back to auto-searching nearby heroes.
    return null;
  }

  // Main Attack (`auto`): absolute priority for visible enemy heroes within pursuit/lock radius
  if (filter === "auto") {
    const heroLockRadius = searchRadius ?? Math.max(attacker.range + 4.5, 10.5);
    const heroLockRadiusSq = heroLockRadius * heroLockRadius;

    const heroCandidates: Array<{ unit: InternalUnit; dist: number }> = [];
    for (let i = 0; i < world.heroes.length; i++) {
      const h = world.heroes[i]!;
      if (h.dead || h.team === attacker.team) continue;
      const dx = h.x - attacker.x;
      const dz = h.z - attacker.z;
      const dSq = dx * dx + dz * dz;
      if (dSq > heroLockRadiusSq) continue;
      if (!isAttackableTarget(world, attacker, h, visionList)) continue;
      heroCandidates.push({ unit: h, dist: Math.sqrt(dSq) });
    }

    if (heroCandidates.length > 0) {
      heroCandidates.sort((a, b) =>
        compareByStrategy(a.unit, b.unit, a.dist, b.dist, strategy),
      );
      return heroCandidates[0]!.unit;
    }

    // No visible enemy hero in lock radius: fallback order ->
    // 0: enemy lane minions / summons / wards
    // 1: enemy attackable towers / core
    // 2: aggroed or close-proximity neutral beasts
    const fallbackRadius = searchRadius ?? Math.max(attacker.range + 4.5, 10.0);
    const fallbackRadiusSq = fallbackRadius * fallbackRadius;
    const neutralProximityLimit = Math.max(attacker.range + 1.8, 5.5);

    const fallbackCandidates: Array<{
      unit: InternalUnit;
      dist: number;
      inRange: boolean;
      tierPriority: number;
    }> = [];

    for (let i = 0; i < allUnits.length; i++) {
      const u = allUnits[i]!;
      if (u.dead || u.team === attacker.team || u.kind === "hero") continue;
      const dx = u.x - attacker.x;
      const dz = u.z - attacker.z;
      const dSq = dx * dx + dz * dz;
      if (dSq > fallbackRadiusSq) continue;
      if (!isAttackableTarget(world, attacker, u, visionList)) continue;

      const dist = Math.sqrt(dSq);
      let tierPriority: number;
      if (u.team === "neutral") {
        const isAggroed =
          u.aggroTargetId !== null || (u.lastHitTime > -100 && world.time - u.lastHitTime <= 6.0);
        if (!isAggroed && dist > neutralProximityLimit + u.bodyRadius) {
          continue;
        }
        tierPriority = 2;
      } else if (u.kind === "tower" || u.kind === "core") {
        tierPriority = 1;
      } else {
        tierPriority = 0;
      }

      const inRange = dist <= attacker.range + u.bodyRadius + 0.35;
      fallbackCandidates.push({ unit: u, dist, inRange, tierPriority });
    }

    if (fallbackCandidates.length === 0) return null;

    fallbackCandidates.sort((a, b) => {
      if (a.tierPriority !== b.tierPriority) return a.tierPriority - b.tierPriority;
      if (a.inRange !== b.inRange) return a.inRange ? -1 : 1;
      return compareByStrategy(a.unit, b.unit, a.dist, b.dist, strategy);
    });
    return fallbackCandidates[0]!.unit;
  }

  const maxSearch = searchRadius ?? Math.max(attacker.range + 6.5, 14.5);
  const maxSearchSq = maxSearch * maxSearch;

  const candidates: Array<{
    unit: InternalUnit;
    dist: number;
    inRange: boolean;
    tierPriority: number;
  }> = [];

  for (let i = 0; i < allUnits.length; i++) {
    const u = allUnits[i]!;
    if (u.team === attacker.team) continue; // player smart-lock targets enemies only (explicit click can deny)
    if (!matchesLockFilter(u, filter)) continue;
    if (!isAttackableTarget(world, attacker, u, visionList)) continue;

    const dx = u.x - attacker.x;
    const dz = u.z - attacker.z;
    const dSq = dx * dx + dz * dz;
    if (dSq > maxSearchSq) continue;

    const dist = Math.sqrt(dSq);
    const inRange = dist <= attacker.range + u.bodyRadius + 0.35;

    let tierPriority = 0;
    if (filter === "minion") {
      // Prioritize last-hittable enemy lane creeps, then lane creeps/summons, then neutrals
      const lastHittable = u.hp <= attacker.damage * 1.18;
      const isNeutral = u.team === "neutral";
      if (!isNeutral && lastHittable) tierPriority = 0;
      else if (!isNeutral) tierPriority = 1;
      else if (lastHittable) tierPriority = 2;
      else tierPriority = 3;
    }

    candidates.push({ unit: u, dist, inRange, tierPriority });
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    if (filter === "hero") {
      return compareByStrategy(a.unit, b.unit, a.dist, b.dist, strategy);
    }
    // 1. Targets currently inside attack range come before approach targets
    if (a.inRange !== b.inRange) return a.inRange ? -1 : 1;
    // 2. Category / last-hit tier priority
    if (a.tierPriority !== b.tierPriority) return a.tierPriority - b.tierPriority;
    // 3. For last-hit minion mode, prefer lowest HP among minions
    if (filter === "minion") {
      return compareByStrategy(
        a.unit,
        b.unit,
        a.dist,
        b.dist,
        strategy === "nearest" ? "lowest_hp" : strategy,
      );
    }
    // 4. Configured priority strategy
    return compareByStrategy(a.unit, b.unit, a.dist, b.dist, strategy);
  });

  return candidates[0]!.unit;
}

/**
 * Resolves quick-tap / smart-cast skill target coordinates, direction, and locked unit.
 */
export function resolveSmartAim(
  world: WorldState,
  caster: InternalHero,
  spec: SmartAimSpec,
  preferredDir?: Vec2,
): SkillAimPayload {
  const defaultDirX =
    preferredDir && Math.hypot(preferredDir.x, preferredDir.z) > 1e-4
      ? preferredDir.x / Math.hypot(preferredDir.x, preferredDir.z)
      : Math.sin(caster.yaw);
  const defaultDirZ =
    preferredDir && Math.hypot(preferredDir.x, preferredDir.z) > 1e-4
      ? preferredDir.z / Math.hypot(preferredDir.x, preferredDir.z)
      : Math.cos(caster.yaw);

  if (spec.castKind === "self_instant") {
    return {
      kind: spec.castKind,
      dirX: defaultDirX,
      dirZ: defaultDirZ,
      targetX: caster.x,
      targetZ: caster.z,
      targetEntityId: caster.id,
    };
  }

  const effRange = Math.max(0.5, spec.range);
  const limit = world.topology.playableHalfExtent - 0.5;

  // Mobility dash / blink with no enemy/ally filter (e.g. Su Xue W, Zhu Ling W, Flash, Blink)
  if (spec.castKind === "dash_jump" && spec.targetFilter === "none") {
    const tx = clamp(caster.x + defaultDirX * effRange, -limit, limit);
    const tz = clamp(caster.z + defaultDirZ * effRange, -limit, limit);
    return {
      kind: spec.castKind,
      dirX: defaultDirX,
      dirZ: defaultDirZ,
      targetX: tx,
      targetZ: tz,
    };
  }

  // Ally-targeted skills (e.g. Yu Sheng W, Song Bo R)
  if (spec.targetFilter === "ally") {
    let bestAlly: InternalHero | null = null;
    let bestScore = Infinity;
    for (let i = 0; i < world.heroes.length; i++) {
      const ally = world.heroes[i]!;
      if (ally.dead || ally.team !== caster.team) continue;
      const dist = Math.hypot(ally.x - caster.x, ally.z - caster.z);
      if (dist > effRange + 0.5) continue;
      const hpPct = (ally.hp + ally.shield) / Math.max(1, ally.maxHp);
      const isCCed = ally.stun > 0 || ally.root > 0 || ally.silence > 0 || ally.taunt > 0;
      const score = hpPct - (isCCed ? 0.5 : 0);
      if (score < bestScore) {
        bestScore = score;
        bestAlly = ally;
      }
    }
    const chosen = bestAlly ?? caster;
    const dx = chosen.x - caster.x;
    const dz = chosen.z - caster.z;
    const d = Math.hypot(dx, dz);
    return {
      kind: spec.castKind,
      dirX: d > 1e-4 ? dx / d : defaultDirX,
      dirZ: d > 1e-4 ? dz / d : defaultDirZ,
      targetX: chosen.x,
      targetZ: chosen.z,
      targetEntityId: chosen.id,
    };
  }

  // Enemy or Any filter: search visible enemy heroes first, then creeps/neutrals
  const allUnits = getAllUnits(world);
  const visionList = allUnits.map(toVisionLike);
  const searchLimit = effRange + Math.max(0, spec.radius * 0.45);

  let bestEnemyHero: InternalHero | null = null;
  let bestHeroDist = Infinity;
  for (let i = 0; i < world.heroes.length; i++) {
    const enemy = world.heroes[i]!;
    if (enemy.dead || enemy.team === caster.team) continue;
    const dist = Math.hypot(enemy.x - caster.x, enemy.z - caster.z);
    if (dist > searchLimit) continue;
    if (!isUnitVisibleToTeam(world.treeGrid, toVisionLike(enemy), caster.team, visionList, world.duskFactor)) {
      continue;
    }
    if (!bestEnemyHero) {
      bestEnemyHero = enemy;
      bestHeroDist = dist;
    } else {
      // Shu Jian R strongly prefers ink-marked targets
      if (spec.effectKey === "unit_blink_consume_mark") {
        if ((enemy.inkMark > 0) !== (bestEnemyHero.inkMark > 0)) {
          if (enemy.inkMark > 0) {
            bestEnemyHero = enemy;
            bestHeroDist = dist;
          }
          continue;
        }
      }
      if (compareByStrategy(enemy, bestEnemyHero, dist, bestHeroDist, world.targetPriority) < 0) {
        bestEnemyHero = enemy;
        bestHeroDist = dist;
      }
    }
  }

  let targetUnit: InternalUnit | null = bestEnemyHero;

  // Fallback to enemy minions / neutrals / turrets when no enemy hero in range (except hero-only unit_target R)
  if (!targetUnit && spec.castKind !== "unit_target") {
    let bestOtherDist = Infinity;
    for (let i = 0; i < allUnits.length; i++) {
      const u = allUnits[i]!;
      if (u.dead || u.team === caster.team || u.kind === "ward" || u.kind === "tower" || u.kind === "core") {
        continue;
      }
      const dist = Math.hypot(u.x - caster.x, u.z - caster.z);
      if (dist > searchLimit) continue;
      if (!isUnitVisibleToTeam(world.treeGrid, toVisionLike(u), caster.team, visionList, world.duskFactor)) {
        continue;
      }
      if (dist < bestOtherDist) {
        bestOtherDist = dist;
        targetUnit = u;
      }
    }
  }

  if (targetUnit) {
    const dx = targetUnit.x - caster.x;
    const dz = targetUnit.z - caster.z;
    const dist = Math.hypot(dx, dz);
    const dirX = dist > 1e-4 ? dx / dist : defaultDirX;
    const dirZ = dist > 1e-4 ? dz / dist : defaultDirZ;
    const clampedDist = Math.min(dist, effRange);
    return {
      kind: spec.castKind,
      dirX,
      dirZ,
      targetX: clamp(caster.x + dirX * clampedDist, -limit, limit),
      targetZ: clamp(caster.z + dirZ * clampedDist, -limit, limit),
      targetEntityId: targetUnit.id,
    };
  }

  // Fallback along preferredDir / facing
  const fallbackDist = spec.castKind === "line_skillshot" ? effRange : Math.min(effRange, effRange * 0.78);
  return {
    kind: spec.castKind,
    dirX: defaultDirX,
    dirZ: defaultDirZ,
    targetX: clamp(caster.x + defaultDirX * fallbackDist, -limit, limit),
    targetZ: clamp(caster.z + defaultDirZ * fallbackDist, -limit, limit),
  };
}
