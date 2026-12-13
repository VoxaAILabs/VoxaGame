/**
 * Runespire Vale (圣符峡谷) — Original `acquire` + Honor-of-Kings Smart Target Locking
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import { HEROES } from "../data/heroes.ts";
import type {
  SkillAimPayload,
  SkillSlotIndex,
  TargetLockMode,
  TargetPriorityStrategy,
} from "../types.ts";
import { computeSkillStats } from "./combat.ts";
import { canUnitSeePoint, dist2, distSq2 } from "./nav.ts";
import {
  inAttackRange,
  isAlive,
  isBuilding,
  isHero,
  isLaneCreep,
  type SimUnit,
  type SimWorldState,
} from "./state.ts";

export type VisibilityCheckFn = (target: SimUnit, viewerTeam?: 0 | 1) => boolean;

export function isTowerProtectedCheck(world: SimWorldState, tower: SimUnit): boolean {
  if (tower.type !== "tower" || tower.tier !== 2) return false;
  return world.towers.some(
    (other) => other.team === tower.team && other.lane === tower.lane && other.tier === 1 && !other.dead,
  );
}

export function isCoreProtectedCheck(world: SimWorldState, core: SimUnit): boolean {
  if (core.type !== "core") return false;
  return [0, 1, 2].every((lane) =>
    world.towers.some((t) => t.team === core.team && t.lane === lane && !t.dead),
  );
}

export function isUnitProtected(world: SimWorldState, u: SimUnit): boolean {
  if (u.type === "tower") return isTowerProtectedCheck(world, u);
  if (u.type === "core") return isCoreProtectedCheck(world, u);
  return false;
}

/**
 * Validates whether `attacker` is allowed to basic-attack `target` right now.
 * Allows enemy visible non-protected units AND friendly <=50% HP lane creeps (manual deny).
 */
export function isAttackableTarget(
  _world: SimWorldState,
  attacker: SimUnit,
  target: SimUnit | null | undefined,
  visibleFn: VisibilityCheckFn,
): boolean {
  if (!isAlive(target) || target.id === attacker.id) return false;
  if (target.protected) return false;
  if (!visibleFn(target, attacker.team as 0 | 1)) return false;
  if (target.team === attacker.team) {
    return isLaneCreep(target) && target.hp <= target.maxHp * 0.5;
  }
  if (target.type === "ward" && !isHero(attacker)) return false;
  return true;
}

/**
 * Original `_p.acquire(unit, searchRange, inRangeOnly)`:
 * Used for creeps, towers, AI heroes, and player passive idle auto-attack.
 */
export function acquireOriginalTarget(
  world: SimWorldState,
  unit: SimUnit,
  searchRange: number,
  inRangeOnly: boolean,
  visibleFn: VisibilityCheckFn,
): SimUnit | null {
  if (
    unit.taunt > 0 &&
    isAlive(unit.threat) &&
    distSq2(unit, unit.threat) <= searchRange * searchRange &&
    (!inRangeOnly || inAttackRange(unit, unit.threat)) &&
    visibleFn(unit.threat, unit.team as 0 | 1)
  ) {
    return unit.threat;
  }

  let bestScore = Infinity;
  let bestTarget: SimUnit | null = null;
  const list = world.units;

  for (let i = 0; i < list.length; i++) {
    const cand = list[i]!;
    if (cand.team === unit.team || cand.dead || cand.protected) continue;
    const d2 = distSq2(unit, cand);
    if (d2 > (searchRange + cand.body) ** 2) continue;
    if (inRangeOnly && !inAttackRange(unit, cand)) continue;
    if (cand.type === "ward" && (!isHero(unit) || (unit === world.player && !world.auto))) continue;
    if (
      cand.team === 2 &&
      (!isLaneCreep(unit) || cand.taunt <= 0 || d2 > 5.5 * 5.5 || cand.boss)
    ) {
      continue;
    }
    if (
      !isBuilding(cand) &&
      (!canUnitSeePoint(world.nav, unit, cand) || cand.veil > 0 || cand.type === "ward") &&
      !visibleFn(cand, unit.team as 0 | 1)
    ) {
      continue;
    }

    let score = Math.sqrt(d2) - cand.body;
    if (isHero(unit)) {
      if (isLaneCreep(cand) && cand.hp <= unit.damage * 0.96) {
        score -= unit.brain.aimSpread < 0.65 ? 7 : 4.8;
      }
      if (isHero(cand)) {
        score -= cand.hp / cand.maxHp < 0.33 ? 5.7 : 2.3;
      }
      if (isBuilding(cand)) {
        score += cand.type === "core" ? -4.6 : 2.1;
      }
      if (cand.type === "ward") {
        score -= 2.4;
      }
    } else {
      if (isLaneCreep(cand)) score -= 2.2;
      if (isHero(cand)) score += 0.9;
      if (cand.team === 2) score -= 2.6;
      if (isBuilding(cand)) score -= 1;
    }
    if (cand === unit.target) score -= 0.7;
    if (score < bestScore) {
      bestScore = score;
      bestTarget = cand;
    }
  }

  return bestTarget;
}

function compareByPriority(
  player: SimUnit,
  a: SimUnit,
  b: SimUnit,
  priority: TargetPriorityStrategy,
): number {
  if (priority === "lowest_hp") {
    if (Math.abs(a.hp - b.hp) > 1) return a.hp - b.hp;
  } else if (priority === "lowest_pct") {
    const pa = a.hp / Math.max(1, a.maxHp);
    const pb = b.hp / Math.max(1, b.maxHp);
    if (Math.abs(pa - pb) > 0.01) return pa - pb;
  }
  return distSq2(player, a) - distSq2(player, b);
}

/**
 * Honor-of-Kings basic-attack targeting:
 * - Explicit target ID: strictly validates legality (enemy OR friendly <=50% HP creep); returns null on invalid (NEVER falls back to nearby hero!).
 * - `"auto"` / `"hero"`: strictly prioritizes visible enemy heroes within `max(range + 4.5, 9.5)` sorted by `priority`,
 *   overriding any stale creep/tower lock. Only `"auto"` falls back to minions -> towers/cores -> neutrals/wards.
 * - `"minion"`: targets enemy lane creeps (preferring last-hittable low HP) -> fallback neutrals.
 * - `"tower"`: targets attackable enemy towers/cores.
 */
export function findBasicAttackTarget(
  world: SimWorldState,
  player: SimUnit,
  filter: TargetLockMode,
  priority: TargetPriorityStrategy,
  explicitTargetId: number | undefined,
  visibleFn: VisibilityCheckFn,
): SimUnit | null {
  if (explicitTargetId !== undefined) {
    const explicit = world.byId.get(explicitTargetId);
    return isAttackableTarget(world, player, explicit, visibleFn) ? explicit! : null;
  }

  const lockRadius = Math.max(player.range + 4.5, 9.5);
  const towerLockRadius = Math.max(player.range + 6.5, 11.5);

  const pickBestHero = (): SimUnit | null => {
    const candidates: SimUnit[] = [];
    for (let i = 0; i < world.heroes.length; i++) {
      const h = world.heroes[i]!;
      if (h.dead || h.team === player.team) continue;
      if (!visibleFn(h, player.team as 0 | 1)) continue;
      if (dist2(player, h) <= lockRadius + h.body) {
        candidates.push(h);
      }
    }
    if (candidates.length === 0) return null;
    candidates.sort((a, b) => compareByPriority(player, a, b, priority));
    return candidates[0]!;
  };

  const pickBestMinion = (): SimUnit | null => {
    const creeps: SimUnit[] = [];
    const neutrals: SimUnit[] = [];
    for (let i = 0; i < world.units.length; i++) {
      const u = world.units[i]!;
      if (u.dead || u.team === player.team) continue;
      if (!visibleFn(u, player.team as 0 | 1)) continue;
      if (dist2(player, u) > lockRadius + u.body) continue;
      if (isLaneCreep(u) || u.type === "turret" || u.type === "guardian") {
        creeps.push(u);
      } else if (u.type === "beast") {
        neutrals.push(u);
      }
    }
    if (creeps.length > 0) {
      creeps.sort((a, b) => {
        const aKill = a.hp <= player.damage * 1.15 ? 0 : 1;
        const bKill = b.hp <= player.damage * 1.15 ? 0 : 1;
        if (aKill !== bKill) return aKill - bKill;
        if (Math.abs(a.hp - b.hp) > 15) return a.hp - b.hp;
        return distSq2(player, a) - distSq2(player, b);
      });
      return creeps[0]!;
    }
    if (neutrals.length > 0) {
      neutrals.sort((a, b) => distSq2(player, a) - distSq2(player, b));
      return neutrals[0]!;
    }
    return null;
  };

  const pickBestStructure = (rad: number): SimUnit | null => {
    const structs: SimUnit[] = [];
    for (let i = 0; i < world.buildings.length; i++) {
      const b = world.buildings[i]!;
      if (b.dead || b.team === player.team || b.protected) continue;
      if (dist2(player, b) <= rad + b.body) {
        structs.push(b);
      }
    }
    if (structs.length === 0) return null;
    structs.sort((a, b) => {
      if (a.type === "core" && b.type !== "core") return -1;
      if (b.type === "core" && a.type !== "core") return 1;
      return distSq2(player, a) - distSq2(player, b);
    });
    return structs[0]!;
  };

  const pickBestWard = (): SimUnit | null => {
    let best: SimUnit | null = null;
    let bestD2 = Infinity;
    for (let i = 0; i < world.wards.length; i++) {
      const w = world.wards[i]!;
      if (w.dead || w.team === player.team) continue;
      if (!visibleFn(w, player.team as 0 | 1)) continue;
      const d2 = distSq2(player, w);
      if (d2 <= (lockRadius + w.body) ** 2 && d2 < bestD2) {
        bestD2 = d2;
        best = w;
      }
    }
    return best;
  };

  if (filter === "hero") {
    return pickBestHero();
  }
  if (filter === "minion") {
    return pickBestMinion();
  }
  if (filter === "tower") {
    return pickBestStructure(towerLockRadius);
  }

  // Main Attack (`auto`): strictly Hero > Minion/Creep > Tower/Core > Neutral/Ward
  return (
    pickBestHero() ??
    pickBestMinion() ??
    pickBestStructure(lockRadius) ??
    pickBestWard()
  );
}

export interface SmartAimSpec {
  readonly slot: SkillSlotIndex;
}

/**
 * Resolves smart-cast `SkillAimPayload` for a player skill slot.
 */
export function resolveSmartAim(
  world: SimWorldState,
  hero: SimUnit,
  slot: SkillSlotIndex,
  visibleFn: VisibilityCheckFn,
): SkillAimPayload {
  const heroDef = HEROES[hero.role] ?? HEROES[0]!;
  const skillDef = heroDef.skills[slot];
  const stats = computeSkillStats(hero, slot);

  if (!stats.range || skillDef.castKind === "self_instant") {
    return {
      kind: skillDef.castKind,
      dirX: Math.sin(hero.angle),
      dirZ: Math.cos(hero.angle),
      targetX: hero.x,
      targetZ: hero.z,
    };
  }

  if (stats.target === "ally") {
    let bestAlly: SimUnit = hero;
    let bestRatio = hero.hp / Math.max(1, hero.maxHp);
    for (let i = 0; i < world.heroes.length; i++) {
      const a = world.heroes[i]!;
      if (a.dead || a.team !== hero.team) continue;
      if (dist2(hero, a) > stats.range) continue;
      const ratio = a.hp / Math.max(1, a.maxHp);
      if (ratio < bestRatio) {
        bestRatio = ratio;
        bestAlly = a;
      }
    }
    const dx = bestAlly.x - hero.x;
    const dz = bestAlly.z - hero.z;
    const len = Math.hypot(dx, dz) || 1;
    return {
      kind: skillDef.castKind,
      dirX: len > 0.01 ? dx / len : Math.sin(hero.angle),
      dirZ: len > 0.01 ? dz / len : Math.cos(hero.angle),
      targetX: bestAlly.x,
      targetZ: bestAlly.z,
      targetEntityId: bestAlly.id,
    };
  }

  // Prefer enemy hero in range, then any enemy unit in range
  let bestTarget: SimUnit | null = null;
  let bestScore = Infinity;
  for (let i = 0; i < world.units.length; i++) {
    const u = world.units[i]!;
    if (u.dead || u.team === hero.team || isBuilding(u) || u.type === "ward") continue;
    if (stats.target === "enemy" && !isHero(u)) continue;
    if (!visibleFn(u, hero.team as 0 | 1)) continue;
    const d = dist2(hero, u);
    if (d > stats.range) continue;
    const score = d + (isHero(u) ? -100 : 0);
    if (score < bestScore) {
      bestScore = score;
      bestTarget = u;
    }
  }

  if (bestTarget) {
    const dx = bestTarget.x - hero.x;
    const dz = bestTarget.z - hero.z;
    const len = Math.hypot(dx, dz) || 1;
    return {
      kind: skillDef.castKind,
      dirX: dx / len,
      dirZ: dz / len,
      targetX: bestTarget.x,
      targetZ: bestTarget.z,
      targetEntityId: bestTarget.id,
    };
  }

  const dirX = Math.sin(hero.angle);
  const dirZ = Math.cos(hero.angle);
  const castDist = stats.range * 0.72;
  return {
    kind: skillDef.castKind,
    dirX,
    dirZ,
    targetX: hero.x + dirX * castDist,
    targetZ: hero.z + dirZ * castDist,
  };
}
