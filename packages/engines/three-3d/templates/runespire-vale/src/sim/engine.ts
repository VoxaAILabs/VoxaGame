/**
 * Runespire Vale (圣符峡谷) — Pure Deterministic 5v5 MOBA Simulation Engine
 *
 * Implements `ISimEngine` from frozen Wave 0 contracts (`src/types.ts`).
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import {
  HERO_DRAFT_PODS,
  HEROES,
  HEROES_BY_ID,
  xpRequiredForLevel,
} from "../data/heroes.ts";
import { ITEM_UNDO_WINDOW_SEC, ITEMS_BY_ID } from "../data/items.ts";
import {
  AI_DIFFICULTIES,
  MAP_TOPOLOGY,
  PACE_PRESETS,
  projectOntoLane,
  RIVER_RUNES,
  sampleLanePoint,
} from "../data/map-topology.ts";
import type {
  AudioEvent,
  CoreEntity,
  DamagePopupEvent,
  HeroDef,
  HeroEntity,
  HudSnapshot,
  ISimEngine,
  LaneId,
  MapTopology,
  MatchInitOptions,
  MinionEntity,
  NeutralEntity,
  ProjectileEntity,
  RenderSnapshot,
  RuneEntity,
  SimActionResult,
  SimCommand,
  SkillAimPayload,
  SkillSlotIndex,
  TargetLockMode,
  TargetPriorityStrategy,
  TeamId,
  TowerEntity,
  UnitEntity,
  UtilityKind,
  VfxEvent,
  WardEntity,
  ZoneEffectEntity,
} from "../types.ts";
import { tickHeroAi, updateTeamMacro } from "./ai.ts";
import {
  applyCC,
  applyDamage,
  autoLearnSkillsAndTalents,
  buyHeroItem,
  buyHeroWard,
  computeSiegeFactor,
  computeSkillStats,
  executeHeroBuyback,
  getEffectiveMoveSpeed,
  getHeroBuybackCost,
  getHeroQuickBuySuggestions,
  grantXp,
  isCoreProtected,
  isEscortedByMinions,
  isTowerProtected,
  launchBasicAttack,
  levelUpHeroSkill,
  recomputeHeroStats,
  respawnHeroAtFountain,
  selectHeroTalent,
  sellHeroItem,
  tickShields,
  undoHeroPurchase,
  type ComputedSkillStats,
} from "./combat.ts";
import {
  applyContinuousMove,
  createNavGrid,
  findPath,
  resolveSafePosition,
  type DynamicObstacleCircle,
} from "./nav.ts";
import { createRng } from "./rng.ts";
import {
  applyRuneEffect,
  executeActiveItem,
  executeHeroSkill,
  executeUtility,
  tickHeroPassives,
} from "./skills-exec.ts";
import {
  createBaseUnitFields,
  emitAudio,
  emitVfx,
  findUnitById,
  getAllUnits,
  getBuildingObstacles,
  getPlayerHero,
  isBuildingUnit,
  opposingTeam,
  syncUnitTerrain,
  type InternalCore,
  type InternalHero,
  type InternalMinion,
  type InternalNeutral,
  type InternalRune,
  type InternalTower,
  type InternalUnit,
  type InternalWard,
  type QuickBuySuggestion,
  type WorldState,
} from "./state.ts";
import {
  findBasicAttackTarget,
  isAttackableTarget,
  resolveSmartAim,
} from "./targeting.ts";
import {
  computeFogGrid,
  createTreeSpatialGrid,
  FOG_GRID_SIZE,
  isUnitVisibleToTeam,
  type VisionUnitLike,
} from "./vision.ts";

export const FIXED_DT = 1 / 30;
const STARTING_GOLD = 650;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function toVisionLike(u: InternalUnit): VisionUnitLike {
  if (u.kind === "ward") {
    const w = u as InternalWard;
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

function defaultInitOptions(): MatchInitOptions {
  return {
    playerHeroId: HEROES[0]!.id,
    playerLane: 1,
    playerBuildIndex: 0,
    paceId: "blitz",
    difficultyId: "normal",
    seed: 20260401,
    autoPlay: false,
    autoLearn: false,
    mirrorMatch: false,
  };
}

export class RunespireSimEngine implements ISimEngine {
  readonly topology: MapTopology;
  private world!: WorldState;
  private stepAccum = 0;

  constructor(options?: MatchInitOptions, topology: MapTopology = MAP_TOPOLOGY) {
    this.topology = topology;
    this.reset(options ?? defaultInitOptions());
  }

  reset(options: MatchInitOptions): void {
    const nav = createNavGrid(this.topology);
    const treeGrid = createTreeSpatialGrid(this.topology.trees);
    const rng = createRng(options.seed);
    const pace =
      this.topology.pacePresets.find((p) => p.id === options.paceId) ?? PACE_PRESETS[0];
    const difficulty =
      this.topology.aiDifficulties.find((d) => d.id === options.difficultyId) ??
      AI_DIFFICULTIES[1];

    const world: WorldState = {
      topology: this.topology,
      nav,
      treeGrid,
      rng,
      pace,
      difficulty,
      time: 0,
      phase: 0,
      duskFactor: 0,
      winner: null,
      scores: [0, 0],
      autoPlay: options.autoPlay ?? false,
      autoLearn: options.autoLearn ?? false,
      targetLockMode: "auto",
      targetPriority: "lowest_hp",
      nextEntityId: 1,
      nextEventId: 1,
      playerId: 1,
      inspectedUnitId: null,
      heroes: [],
      minions: [],
      towers: [],
      cores: null as unknown as [InternalCore, InternalCore],
      neutrals: [],
      wards: [],
      runes: null as unknown as [InternalRune, InternalRune],
      projectiles: [],
      zones: [],
      delayedEffects: [],
      vfxEvents: [],
      damagePopups: [],
      audioEvents: [],
      killFeed: [],
      waveCount: 0,
      nextWaveTime: 1.0,
      nextXpTickTime: 4.0,
      nextCampTickTime: 14.0,
      bossRespawnAt: pace.bossFirstSpawnSec,
      bossAwakenedOnce: false,
      teamMacro: {
        azure: { refreshTimer: 0.5, defendCore: false, bossRaiderIds: [], pushLane: 1 },
        vermilion: { refreshTimer: 0.5, defendCore: false, bossRaiderIds: [], pushLane: 1 },
      },
      fogBuffer: new Uint8Array(FOG_GRID_SIZE * FOG_GRID_SIZE),
    };

    // 1. Spawn 2 Cores
    const azureCoreDef = this.topology.cores[0];
    const vermCoreDef = this.topology.cores[1];
    world.cores = [
      this.createCoreEntity(world, azureCoreDef),
      this.createCoreEntity(world, vermCoreDef),
    ];

    // 2. Spawn 12 Towers
    for (let i = 0; i < this.topology.towers.length; i++) {
      world.towers.push(this.createTowerEntity(world, this.topology.towers[i]!));
    }

    // 3. Initialize 2 River Rune Altars
    const r0 = this.topology.runeSpawns[0];
    const r1 = this.topology.runeSpawns[1];
    const r0Def = RIVER_RUNES.find((r) => r.kind === r0.initialKind) ?? RIVER_RUNES[0]!;
    const r1Def = RIVER_RUNES.find((r) => r.kind === r1.initialKind) ?? RIVER_RUNES[1]!;
    world.runes = [
      {
        id: r0.id,
        kind: r0Def.kind,
        nameZh: r0Def.nameZh,
        nameEn: r0Def.nameEn,
        color: r0Def.color,
        x: r0.position.x,
        y: this.topology.sampleGroundHeight(r0.position.x, r0.position.z),
        z: r0.position.z,
        pickupRadius: r0.pickupRadius,
        active: false,
        readyInSec: r0.firstSpawnSec,
        rotationIndex: r0Def.index,
      },
      {
        id: r1.id,
        kind: r1Def.kind,
        nameZh: r1Def.nameZh,
        nameEn: r1Def.nameEn,
        color: r1Def.color,
        x: r1.position.x,
        y: this.topology.sampleGroundHeight(r1.position.x, r1.position.z),
        z: r1.position.z,
        pickupRadius: r1.pickupRadius,
        active: false,
        readyInSec: r1.firstSpawnSec,
        rotationIndex: r1Def.index,
      },
    ];

    // 4. Draft 5v5 Heroes from HERO_DRAFT_PODS
    const playerDef = HEROES_BY_ID.get(options.playerHeroId) ?? HEROES[0]!;
    const usedIds = new Set<string>([playerDef.id]);
    const azureDefs: HeroDef[] = [playerDef];
    const vermDefs: HeroDef[] = [];

    for (let podIdx = 0; podIdx < HERO_DRAFT_PODS.length; podIdx++) {
      if (podIdx === playerDef.archetypeGroup) continue;
      const pod = HERO_DRAFT_PODS[podIdx]!;
      const available = pod
        .map((idx) => HEROES[idx]!)
        .filter((h) => !usedIds.has(h.id));
      const picked = available.length > 0 ? rng.pick(available) : HEROES[pod[0]!]!;
      usedIds.add(picked.id);
      azureDefs.push(picked);
    }

    for (let podIdx = 0; podIdx < HERO_DRAFT_PODS.length; podIdx++) {
      const pod = HERO_DRAFT_PODS[podIdx]!;
      const candidates = options.mirrorMatch
        ? pod.map((idx) => HEROES[idx]!)
        : pod.map((idx) => HEROES[idx]!).filter((h) => !usedIds.has(h.id));
      const picked =
        candidates.length > 0 ? rng.pick(candidates) : HEROES[pod[0]!]!;
      usedIds.add(picked.id);
      vermDefs.push(picked);
    }

    const azureLanes = this.assignTeamLanes(options.playerLane);
    const vermLanes: readonly LaneId[] = [0, 0, 1, 2, 2];

    for (let i = 0; i < 5; i++) {
      const def = azureDefs[i]!;
      const isPlayer = i === 0;
      const buildIdx: 0 | 1 = isPlayer ? options.playerBuildIndex : (rng.chance(0.5) ? 0 : 1);
      const hero = this.createHeroEntity(world, def, "azure", azureLanes[i]!, isPlayer, buildIdx, i);
      if (isPlayer) world.playerId = hero.id;
      world.heroes.push(hero);
    }

    for (let i = 0; i < 5; i++) {
      const def = vermDefs[i]!;
      const buildIdx: 0 | 1 = rng.chance(0.5) ? 0 : 1;
      const hero = this.createHeroEntity(world, def, "vermilion", vermLanes[i]!, false, buildIdx, i);
      world.heroes.push(hero);
    }

    for (let i = 0; i < world.heroes.length; i++) {
      const h = world.heroes[i]!;
      if (!h.isPlayer || world.autoLearn) {
        autoLearnSkillsAndTalents(world, h);
      }
    }

    this.world = world;
    this.stepAccum = 0;
    this.updateVisibility();
  }

  private assignTeamLanes(playerLane: LaneId): readonly LaneId[] {
    const base: LaneId[] = [0, 0, 1, 2, 2];
    const idx = base.indexOf(playerLane);
    if (idx !== -1) base.splice(idx, 1);
    return [playerLane, ...base];
  }

  private createCoreEntity(world: WorldState, def: MapTopology["cores"][number]): InternalCore {
    const base = createBaseUnitFields({
      id: world.nextEntityId++,
      kind: "core",
      team: def.team,
      x: def.position.x,
      y: this.topology.sampleGroundHeight(def.position.x, def.position.z),
      z: def.position.z,
      elevationTier: this.topology.sampleElevationTier(def.position.x, def.position.z),
      hp: def.baseHp,
      damage: def.damage,
      armor: def.armor,
      range: def.range,
      moveSpeed: 0,
      bodyRadius: def.bodyRadius,
      visionRadius: def.visionRadius,
      basePeriod: def.attackPeriod,
      attackWindupSec: 0.1,
      projectileSpeed: 28,
    });
    return { ...base, kind: "core", team: def.team, defId: def.id };
  }

  private createTowerEntity(world: WorldState, def: MapTopology["towers"][number]): InternalTower {
    const base = createBaseUnitFields({
      id: world.nextEntityId++,
      kind: "tower",
      team: def.team,
      x: def.position.x,
      y: this.topology.sampleGroundHeight(def.position.x, def.position.z),
      z: def.position.z,
      elevationTier: this.topology.sampleElevationTier(def.position.x, def.position.z),
      hp: def.baseHp,
      damage: def.damage,
      armor: def.armor,
      range: def.range,
      moveSpeed: 0,
      bodyRadius: def.bodyRadius,
      visionRadius: def.visionRadius,
      basePeriod: def.attackPeriod,
      attackWindupSec: 0.1,
      projectileSpeed: 28,
    });
    return {
      ...base,
      kind: "tower",
      team: def.team,
      defId: def.id,
      lane: def.lane,
      tier: def.tier,
      bountyGoldTeam: def.bountyGoldTeam,
      bountyXpTeam: def.bountyXpTeam,
    };
  }

  private createHeroEntity(
    world: WorldState,
    def: HeroDef,
    team: TeamId,
    lane: LaneId,
    isPlayer: boolean,
    buildIndex: 0 | 1,
    slotInTeam: number,
  ): InternalHero {
    const fountain = team === "azure" ? this.topology.fountains[0] : this.topology.fountains[1];
    const angle = (slotInTeam / 5) * Math.PI * 2 + (team === "azure" ? 0.4 : 3.5);
    const sx = fountain.position.x + Math.cos(angle) * 3.2;
    const sz = fountain.position.z + Math.sin(angle) * 3.2;
    const safe = resolveSafePosition(world.nav, sx, sz, def.stats.bodyRadius, getBuildingObstacles(world));

    const base = createBaseUnitFields({
      id: world.nextEntityId++,
      kind: "hero",
      team,
      x: safe.x,
      y: this.topology.sampleGroundHeight(safe.x, safe.z),
      z: safe.z,
      elevationTier: this.topology.sampleElevationTier(safe.x, safe.z),
      hp: def.stats.hp,
      damage: def.stats.damage,
      armor: def.stats.armor,
      range: def.stats.attackRange,
      moveSpeed: def.stats.moveSpeed,
      bodyRadius: def.stats.bodyRadius,
      visionRadius: def.stats.visionRadius,
      basePeriod: def.stats.attackPeriod,
      attackWindupSec: def.stats.attackWindupSec,
      projectileSpeed: def.stats.projectileSpeed,
    });

    const hero: InternalHero = {
      ...base,
      kind: "hero",
      team,
      heroDef: def,
      heroId: def.id,
      heroIndex: def.index,
      isPlayer,
      lane,
      mp: def.stats.mp,
      maxMp: def.stats.mp,
      level: 1,
      xp: 0,
      nextXp: xpRequiredForLevel(1),
      gold: STARTING_GOLD,
      kills: 0,
      deaths: 0,
      assists: 0,
      cs: 0,
      denies: 0,
      streak: 0,
      respawnRemainingSec: 0,
      rising: false,
      risingX: safe.x,
      risingZ: safe.z,
      buybackCooldownSec: 0,
      skillPoints: 1,
      trainingPoints: 0,
      skillRanks: [0, 0, 0, 0],
      skillCooldowns: [0, 0, 0, 0],
      buildIndex,
      talents: [-1, -1, -1, -1],
      itemIds: [],
      gearCd: {},
      wardCharges: [0, 0],
      recallRemainingSec: 0,
      utilityCooldowns: {
        recall: 0,
        heal: 0,
        flash: 0,
        ward_obs: 0,
        ward_sentry: 0,
      },
      autoHitCount: 0,
      empoweredShots: 0,
      qResetIcd: 0,
      shuJianPassiveCd: 0,
      timeAnchorRemainingSec: 0,
      timeAnchorX: safe.x,
      timeAnchorZ: safe.z,
      timeAnchorHp: def.stats.hp,
      timeAnchorMaxHeal: 0,
      timeAnchorRecastLock: 0,
      undoRecord: null,
      joyVx: 0,
      joyVz: 0,
      joyActive: false,
      chaseTarget: false,
      moveGoalFromTargetLock: false,
      marchLaneActive: false,
      aiStateLabel: isPlayer ? "手操" : "对线",
      aiDecisionTimer: world.rng.range(0.05, 0.35),
      aiShopTimer: world.rng.range(0.8, 2.2),
      aiWardTimer: world.rng.range(18, 34),
      aiRetreating: false,
      aiMission: "lane",
      aiMissionX: safe.x,
      aiMissionZ: safe.z,
      aiMissionTargetId: null,
    };

    recomputeHeroStats(hero);
    hero.hp = hero.maxHp;
    hero.mp = hero.maxMp;
    return hero;
  }

  private clearTargetLockChaseGoal(hero: InternalHero): void {
    if (hero.moveGoalFromTargetLock) {
      hero.hasMoveGoal = false;
      hero.path = [];
      hero.pathIndex = 0;
      hero.moveGoalFromTargetLock = false;
    }
  }

  private validateHeroTargetLock(
    hero: InternalHero,
    visionList: readonly VisionUnitLike[],
  ): void {
    const w = this.world;
    if (hero.dead) {
      if (hero.targetId !== null || hero.chaseTarget || hero.moveGoalFromTargetLock) {
        hero.targetId = null;
        hero.chaseTarget = false;
        this.clearTargetLockChaseGoal(hero);
      }
      return;
    }
    if (hero.targetId === null) return;
    const locked = findUnitById(w, hero.targetId);
    const isManualPlayer = hero.isPlayer && !w.autoPlay;
    const keepRadius = Math.max(hero.range + 9.0, 16.0);
    const outOfKeepRange =
      isManualPlayer &&
      !hero.chaseTarget &&
      locked !== null &&
      Math.hypot(locked.x - hero.x, locked.z - hero.z) > keepRadius;

    if (
      !locked ||
      locked.dead ||
      !isAttackableTarget(w, hero, locked, visionList) ||
      outOfKeepRange
    ) {
      hero.targetId = null;
      hero.chaseTarget = false;
      this.clearTargetLockChaseGoal(hero);
    }
  }

  // -------------------------------------------------------------------------
  // Public Control & Player Action API (ISimEngine)
  // -------------------------------------------------------------------------

  setMoveVector(vx: number, vz: number): void {
    const player = getPlayerHero(this.world);
    if (player.dead) return;
    const fx = Number.isFinite(vx) ? vx : 0;
    const fz = Number.isFinite(vz) ? vz : 0;
    const mag = Math.hypot(fx, fz);
    if (mag < 1e-4) {
      this.clearMoveVector();
      return;
    }
    const prevMag = Math.hypot(player.joyVx, player.joyVz);
    if (prevMag > 1e-4) {
      const dot = (player.joyVx * fx + player.joyVz * fz) / (prevMag * mag);
      if (dot < 0.85) {
        player.bypassObstacleId = null;
        player.bypassSide = 0;
        player.bypassDirX = 0;
        player.bypassDirZ = 0;
      }
    }
    player.joyVx = fx;
    player.joyVz = fz;
    player.joyActive = true;
    player.chaseTarget = false;
    player.moveGoalFromTargetLock = false;
    player.hasMoveGoal = false;
    player.path = [];
    player.marchLaneActive = false;
    player.recallRemainingSec = 0;
  }

  clearMoveVector(): void {
    const player = getPlayerHero(this.world);
    player.joyVx = 0;
    player.joyVz = 0;
    player.joyActive = false;
    player.bypassObstacleId = null;
    player.bypassSide = 0;
    player.bypassDirX = 0;
    player.bypassDirZ = 0;
  }

  issueMoveTo(x: number, z: number, attackMove = false): SimActionResult {
    const player = getPlayerHero(this.world);
    if (player.dead) return { ok: false, reasonZh: "阵亡期间无法移动" };
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      return { ok: false, reasonZh: "目标坐标无效" };
    }
    const limit = this.topology.playableHalfExtent - player.bodyRadius;
    const gx = clamp(x, -limit, limit);
    const gz = clamp(z, -limit, limit);

    player.joyActive = false;
    player.joyVx = 0;
    player.joyVz = 0;
    player.chaseTarget = false;
    player.moveGoalFromTargetLock = false;
    player.marchLaneActive = false;
    player.recallRemainingSec = 0;
    player.moveGoalX = gx;
    player.moveGoalZ = gz;
    player.hasMoveGoal = true;
    player.attackMove = attackMove;
    if (!attackMove) {
      player.targetId = null;
    }
    player.path = findPath(
      this.world.nav,
      player.x,
      player.z,
      gx,
      gz,
      player.bodyRadius,
      getBuildingObstacles(this.world),
    );
    player.pathIndex = 0;
    player.pathRepathTimer = 0.7;
    return { ok: true };
  }

  issueBasicAttack(filter: TargetLockMode, targetEntityId?: number): SimActionResult {
    const player = getPlayerHero(this.world);
    if (this.world.winner !== null) return { ok: false, reasonZh: "对局已结束" };
    if (player.dead) return { ok: false, reasonZh: "阵亡期间无法攻击" };
    if (player.stun > 0) return { ok: false, reasonZh: "眩晕期间无法攻击" };

    // Do NOT overwrite world.targetLockMode permanently with transient minion/tower taps:
    // main attack (`auto`), last-hit (`minion`), and siege (`tower`) remain strictly independent.
    const target = findBasicAttackTarget(
      this.world,
      player,
      filter,
      this.world.targetPriority,
      targetEntityId,
    );
    if (!target) {
      return { ok: false, reasonZh: "附近没有符合条件的目标" };
    }

    player.targetId = target.id;
    player.chaseTarget = !player.joyActive;
    player.recallRemainingSec = 0;
    player.marchLaneActive = false;

    const dist = Math.hypot(target.x - player.x, target.z - player.z);
    if (dist <= player.range + target.bodyRadius + 0.35) {
      player.hasMoveGoal = false;
      player.path = [];
      player.moveGoalFromTargetLock = false;
      if (player.attackLeft <= 0) {
        launchBasicAttack(this.world, player, target);
      }
    } else if (!player.joyActive) {
      player.moveGoalX = target.x;
      player.moveGoalZ = target.z;
      player.hasMoveGoal = true;
      player.moveGoalFromTargetLock = true;
      player.path = findPath(
        this.world.nav,
        player.x,
        player.z,
        target.x,
        target.z,
        player.bodyRadius,
        getBuildingObstacles(this.world),
      );
      player.pathIndex = 0;
      player.pathRepathTimer = 0.45;
    }
    return { ok: true };
  }

  castSkill(slot: SkillSlotIndex, aim: SkillAimPayload): SimActionResult {
    const player = getPlayerHero(this.world);
    return executeHeroSkill(this.world, player, slot, aim);
  }

  castUtility(kind: UtilityKind, aim?: SkillAimPayload): SimActionResult {
    const player = getPlayerHero(this.world);
    return executeUtility(this.world, player, kind, aim);
  }

  useActiveItem(invSlot: number, aim?: SkillAimPayload): SimActionResult {
    const player = getPlayerHero(this.world);
    return executeActiveItem(this.world, player, invSlot, aim);
  }

  buyItem(itemId: string): SimActionResult {
    return buyHeroItem(this.world, getPlayerHero(this.world), itemId);
  }

  sellItem(invSlot: number): SimActionResult {
    return sellHeroItem(getPlayerHero(this.world), invSlot);
  }

  undoLastPurchase(): SimActionResult {
    return undoHeroPurchase(this.world, getPlayerHero(this.world));
  }

  buyWard(wardKind: "ward_obs" | "ward_sentry"): SimActionResult {
    return buyHeroWard(this.world, getPlayerHero(this.world), wardKind);
  }

  reorderItem(fromSlot: number, toSlot: number): SimActionResult {
    const player = getPlayerHero(this.world);
    if (
      fromSlot < 0 ||
      fromSlot >= player.itemIds.length ||
      toSlot < 0 ||
      toSlot >= player.itemIds.length
    ) {
      return { ok: false, reasonZh: "装备栏位无效" };
    }
    const tmp = player.itemIds[fromSlot]!;
    player.itemIds[fromSlot] = player.itemIds[toSlot]!;
    player.itemIds[toSlot] = tmp;
    return { ok: true };
  }

  levelUpSkill(slot: SkillSlotIndex | 4): SimActionResult {
    return levelUpHeroSkill(this.world, getPlayerHero(this.world), slot);
  }

  selectBuild(buildIndex: 0 | 1): SimActionResult {
    const player = getPlayerHero(this.world);
    player.buildIndex = buildIndex;
    return { ok: true };
  }

  selectTalent(tierIndex: 0 | 1 | 2 | 3, choiceIndex: 0 | 1): SimActionResult {
    return selectHeroTalent(getPlayerHero(this.world), tierIndex, choiceIndex);
  }

  buyback(): SimActionResult {
    return executeHeroBuyback(this.world, getPlayerHero(this.world));
  }

  stop(): SimActionResult {
    const player = getPlayerHero(this.world);
    player.joyActive = false;
    player.joyVx = 0;
    player.joyVz = 0;
    player.chaseTarget = false;
    player.moveGoalFromTargetLock = false;
    player.hasMoveGoal = false;
    player.path = [];
    player.marchLaneActive = false;
    player.targetId = null;
    player.recallRemainingSec = 0;
    player.currentSpeed = 0;
    return { ok: true };
  }

  marchLane(): SimActionResult {
    const player = getPlayerHero(this.world);
    if (player.dead) return { ok: false, reasonZh: "阵亡期间无法推进" };
    player.joyActive = false;
    player.recallRemainingSec = 0;
    player.marchLaneActive = true;
    const laneLen = this.topology.lanes[player.lane]!.totalLength;
    const dest = sampleLanePoint(player.lane, player.team, laneLen * 0.92, 0);
    return this.issueMoveTo(dest.x, dest.z, true);
  }

  setAutoPlay(enabled: boolean): void {
    this.world.autoPlay = enabled;
    const player = getPlayerHero(this.world);
    if (!enabled) {
      player.aiStateLabel = "手操";
    }
  }

  setAutoLearn(enabled: boolean): void {
    this.world.autoLearn = enabled;
    if (enabled) {
      autoLearnSkillsAndTalents(this.world, getPlayerHero(this.world));
    }
  }

  setTargetLockMode(mode: TargetLockMode): void {
    this.world.targetLockMode = mode;
  }

  setTargetPriority(strategy: TargetPriorityStrategy): void {
    this.world.targetPriority = strategy;
  }

  getQuickBuySuggestions(): readonly QuickBuySuggestion[] {
    return getHeroQuickBuySuggestions(getPlayerHero(this.world));
  }

  getFogOfWarGrid(): Uint8Array {
    const player = getPlayerHero(this.world);
    const allVision = getAllUnits(this.world).map(toVisionLike);
    return computeFogGrid(
      this.world.treeGrid,
      this.topology,
      player.team,
      allVision,
      this.world.duskFactor,
      this.world.fogBuffer,
    );
  }

  setInspectedUnit(unitId: number | null): void {
    this.world.inspectedUnitId = unitId;
  }

  getPlayerSkillStats(slot: SkillSlotIndex): ComputedSkillStats {
    return computeSkillStats(getPlayerHero(this.world), slot);
  }

  resolvePlayerSmartAim(slot: SkillSlotIndex): SkillAimPayload {
    const player = getPlayerHero(this.world);
    const skill = player.heroDef.skills[slot]!;
    const stats = computeSkillStats(player, slot);
    return resolveSmartAim(
      this.world,
      player,
      {
        castKind: skill.castKind,
        targetFilter: skill.targetFilter,
        range: stats.range,
        radius: stats.radius,
        effectKey: skill.effectKey,
      },
      player.joyActive ? { x: player.joyVx, z: player.joyVz } : undefined,
    );
  }

  dispatchCommand(cmd: SimCommand): SimActionResult {
    switch (cmd.type) {
      case "set_move_vector":
        this.setMoveVector(cmd.vx, cmd.vz);
        return { ok: true };
      case "clear_move_vector":
        this.clearMoveVector();
        return { ok: true };
      case "move_to":
        return this.issueMoveTo(cmd.x, cmd.z, cmd.attackMove);
      case "basic_attack":
        return this.issueBasicAttack(cmd.filter, cmd.targetEntityId);
      case "cast_skill":
        return this.castSkill(cmd.slot, cmd.aim);
      case "cast_utility":
        return this.castUtility(cmd.kind, cmd.aim);
      case "use_active_item":
        return this.useActiveItem(cmd.invSlot, cmd.aim);
      case "buy_item":
        return this.buyItem(cmd.itemId);
      case "sell_item":
        return this.sellItem(cmd.invSlot);
      case "undo_purchase":
        return this.undoLastPurchase();
      case "buy_ward":
        return this.buyWard(cmd.wardKind);
      case "reorder_item":
        return this.reorderItem(cmd.fromSlot, cmd.toSlot);
      case "level_up_skill":
        return this.levelUpSkill(cmd.slot);
      case "select_build":
        return this.selectBuild(cmd.buildIndex);
      case "select_talent":
        return this.selectTalent(cmd.tierIndex, cmd.choiceIndex);
      case "buyback":
        return this.buyback();
      case "stop":
        return this.stop();
      case "march_lane":
        return this.marchLane();
      case "set_auto":
        this.setAutoPlay(cmd.enabled);
        return { ok: true };
      case "set_target_priority":
        this.setTargetPriority(cmd.strategy);
        return { ok: true };
    }
  }

  // -------------------------------------------------------------------------
  // Fixed-Timestep Simulation Loop
  // -------------------------------------------------------------------------

  step(dt: number): void {
    if (!Number.isFinite(dt) || dt <= 0 || this.world.winner !== null) return;
    this.stepAccum += dt;
    while (this.stepAccum + 1e-7 >= FIXED_DT && this.world.winner === null) {
      this.stepAccum = Math.max(0, this.stepAccum - FIXED_DT);
      this.tick(FIXED_DT);
    }
  }

  private tick(dt: number): void {
    const w = this.world;
    w.time += dt;
    w.phase = w.time / w.pace.pace;
    w.duskFactor = 0.5 - 0.5 * Math.cos((w.time * 2 * Math.PI) / w.pace.dayCycleSec);

    this.tickSpawners(dt);
    this.tickDelayedEffects();
    this.tickZones(dt);
    this.tickProjectiles(dt);

    const allUnits = getAllUnits(w);
    const visionList = allUnits.map(toVisionLike);
    const buildings = getBuildingObstacles(w);

    updateTeamMacro(w, "azure", dt, allUnits, visionList);
    updateTeamMacro(w, "vermilion", dt, allUnits, visionList);

    for (let i = 0; i < w.heroes.length; i++) {
      this.tickHero(w.heroes[i]!, dt, allUnits, visionList, buildings);
    }

    this.tickMinions(dt, allUnits, visionList, buildings);
    this.tickStructures(dt, allUnits, visionList);
    this.tickNeutrals(dt, allUnits, buildings);
    this.tickWards(dt);
    this.tickRunes(dt);
    this.cleanupEntities();
    this.updateVisibility();
  }

  private tickSpawners(_dt: number): void {
    const w = this.world;

    if (w.time >= w.nextXpTickTime) {
      w.nextXpTickTime += 4.0;
      const sortedLevels = w.heroes.map((h) => h.level).sort((a, b) => b - a);
      const refLevel = sortedLevels[3] ?? sortedLevels[0] ?? 1;
      for (let i = 0; i < w.heroes.length; i++) {
        const h = w.heroes[i]!;
        const deficit = Math.max(0, refLevel - h.level - 1);
        const xpGain = (18 + Math.min(deficit * 9, 90)) * w.pace.xpScale;
        grantXp(w, h, xpGain);
      }
    }

    if (w.time >= w.nextWaveTime) {
      this.spawnMinionWaves();
      const interval = w.pace.waveIntervalSec * (w.phase > 260 ? 0.82 : 1);
      w.nextWaveTime += interval;
    }

    if (w.time >= w.nextCampTickTime) {
      this.spawnJungleCamps();
      w.nextCampTickTime += w.pace.campIntervalSec;
    }

    if (w.time >= w.bossRespawnAt) {
      const hasLiveBoss = w.neutrals.some((n) => n.isBoss && !n.dead);
      if (!hasLiveBoss) {
        this.spawnBoss();
        w.bossRespawnAt = Number.POSITIVE_INFINITY;
      }
    }
  }

  private spawnMinionWaves(): void {
    const w = this.world;
    w.waveCount++;
    const phase = w.phase;
    const meleeCount = phase < 165 ? 2 : 3;
    const hpScale = 1 + phase / 155 + Math.max(0, phase - 280) / 90;
    const dmgScale = 1 + phase / 203;
    const speed = 3.55 + Math.min(1.1, w.waveCount * 0.047);
    const teams: readonly TeamId[] = ["azure", "vermilion"];

    for (let tIdx = 0; tIdx < teams.length; tIdx++) {
      const team = teams[tIdx]!;
      for (let laneIdx = 0; laneIdx < 3; laneIdx++) {
        const lane = laneIdx as LaneId;
        const total = meleeCount + 1;
        for (let mIdx = 0; mIdx < total; mIdx++) {
          const isRanged = mIdx === total - 1;
          const lateral = (mIdx - (total - 1) * 0.5) * 0.9;
          const startDist = isRanged ? 6.5 : 8.2;
          const pos = sampleLanePoint(lane, team, startDist, lateral);
          const base = createBaseUnitFields({
            id: w.nextEntityId++,
            kind: isRanged ? "ranged" : "creep",
            team,
            x: pos.x,
            y: this.topology.sampleGroundHeight(pos.x, pos.z),
            z: pos.z,
            elevationTier: this.topology.sampleElevationTier(pos.x, pos.z),
            hp: Math.round((isRanged ? 218 : 338) * hpScale),
            damage: Math.round((isRanged ? 31 : 25) * dmgScale),
            armor: isRanged ? 1 : 2,
            range: isRanged ? 6.2 : 2.1,
            moveSpeed: speed,
            bodyRadius: 0.39,
            visionRadius: 9,
            basePeriod: 1.05,
            attackWindupSec: isRanged ? 0.1 : 0.19,
            projectileSpeed: isRanged ? 26 : 0,
          });
          w.minions.push({
            ...base,
            kind: isRanged ? "ranged" : "creep",
            team,
            lane,
            ownerId: null,
            expiresInSec: null,
            laneArcDist: startDist,
            laneLateral: lateral,
          });
        }
      }
    }
  }

  private spawnJungleCamps(): void {
    const w = this.world;
    const scale = 1 + Math.min(w.phase / 420, 1.65);
    const allUnits = getAllUnits(w);

    for (let c = 0; c < this.topology.jungleCamps.length; c++) {
      const camp = this.topology.jungleCamps[c]!;
      let aliveInCamp = 0;
      for (let i = 0; i < w.neutrals.length; i++) {
        const n = w.neutrals[i]!;
        if (!n.dead && n.campId === camp.id) aliveInCamp++;
      }
      if (aliveInCamp >= camp.maxStacks) continue;

      const checkRSq = camp.stackCheckRadius * camp.stackCheckRadius;
      let blocked = false;
      for (let i = 0; i < allUnits.length; i++) {
        const u = allUnits[i]!;
        if (u.dead || u.kind === "ward") continue;
        if ((u.x - camp.position.x) ** 2 + (u.z - camp.position.z) ** 2 <= checkRSq) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;

      const def = this.topology.neutrals[camp.kind]!;
      const ox = (w.rng.next() - 0.5) * 1.4;
      const oz = (w.rng.next() - 0.5) * 1.4;
      const sx = camp.position.x + ox;
      const sz = camp.position.z + oz;
      const base = createBaseUnitFields({
        id: w.nextEntityId++,
        kind: "beast",
        team: "neutral",
        x: sx,
        y: this.topology.sampleGroundHeight(sx, sz),
        z: sz,
        elevationTier: this.topology.sampleElevationTier(sx, sz),
        hp: Math.round(def.hp * scale),
        damage: Math.round(def.damage * scale),
        armor: def.armor,
        range: def.range,
        moveSpeed: def.moveSpeed,
        bodyRadius: def.bodyRadius,
        visionRadius: 9,
        basePeriod: def.attackPeriod,
        attackWindupSec: def.range > 4 ? 0.1 : 0.19,
        projectileSpeed: def.range > 4 ? 24 : 0,
      });
      w.neutrals.push({
        ...base,
        kind: "beast",
        team: "neutral",
        neutralKind: def.kind,
        campId: camp.id,
        isBoss: false,
        homeX: camp.position.x,
        homeZ: camp.position.z,
        leashRadius: def.leashRadius,
        bountyGold: def.bountyGold,
        bountyXp: def.bountyXp,
        slamCooldown: 0,
        slamWindup: 0,
        leashing: false,
      });
    }
  }

  private spawnBoss(): void {
    const w = this.world;
    const pit = this.topology.bossPit;
    const def = this.topology.neutrals[pit.kind]!;
    const scale = 1 + Math.min(w.phase / 420, 1.65);
    const base = createBaseUnitFields({
      id: w.nextEntityId++,
      kind: "beast",
      team: "neutral",
      x: pit.position.x,
      y: this.topology.sampleGroundHeight(pit.position.x, pit.position.z),
      z: pit.position.z,
      elevationTier: this.topology.sampleElevationTier(pit.position.x, pit.position.z),
      hp: Math.round(def.hp * scale),
      damage: Math.round(def.damage * scale),
      armor: def.armor,
      range: def.range,
      moveSpeed: def.moveSpeed,
      bodyRadius: def.bodyRadius,
      visionRadius: 9,
      basePeriod: def.attackPeriod,
      attackWindupSec: 0.19,
      projectileSpeed: 0,
    });
    w.neutrals.push({
      ...base,
      kind: "beast",
      team: "neutral",
      neutralKind: 3,
      campId: pit.id,
      isBoss: true,
      homeX: pit.position.x,
      homeZ: pit.position.z,
      leashRadius: def.leashRadius,
      bountyGold: def.bountyGold,
      bountyXp: def.bountyXp,
      slamCooldown: pit.slamIntervalSec,
      slamWindup: 0,
      leashing: false,
    });
    w.bossAwakenedOnce = true;
    emitAudio(w, { kind: "boss_awaken", x: pit.position.x, z: pit.position.z, intensity: 1 });
  }

  private tickDelayedEffects(): void {
    const w = this.world;
    let i = 0;
    while (i < w.delayedEffects.length) {
      const fx = w.delayedEffects[i]!;
      if (w.time >= fx.triggerAt) {
        w.delayedEffects.splice(i, 1);
        fx.execute(w);
      } else {
        i++;
      }
    }
  }

  private tickZones(dt: number): void {
    const w = this.world;
    let write = 0;
    for (let i = 0; i < w.zones.length; i++) {
      const z = w.zones[i]!;
      z.remainingSec -= dt;
      if (z.remainingSec > 0) {
        w.zones[write++] = z;
      }
    }
    w.zones.length = write;
  }

  private tickProjectiles(dt: number): void {
    const w = this.world;
    let write = 0;
    for (let i = 0; i < w.projectiles.length; i++) {
      const p = w.projectiles[i]!;
      p.elapsed += dt;
      if (p.targetId !== null) {
        const target = findUnitById(w, p.targetId);
        if (target && !target.dead) {
          p.targetX = target.x;
          p.targetZ = target.z;
        }
      }
      const t = clamp(p.elapsed / Math.max(0.01, p.duration), 0, 1);
      p.x = p.startX + (p.targetX - p.startX) * t;
      p.z = p.startZ + (p.targetZ - p.startZ) * t;
      p.y = this.topology.sampleGroundHeight(p.x, p.z) + 1.15;

      if (p.elapsed >= p.duration) {
        p.onHit(w);
      } else {
        w.projectiles[write++] = p;
      }
    }
    w.projectiles.length = write;
  }

  private tickCommonUnitTimers(u: InternalUnit, dt: number): void {
    if (u.attackLeft > 0) u.attackLeft = Math.max(0, u.attackLeft - dt);
    if (u.attackAnim >= 0) {
      u.attackAnim -= dt;
      if (u.attackAnim <= 0) u.attackAnim = -1;
    }
    if (u.castAnim >= 0) {
      u.castAnim -= dt;
      if (u.castAnim <= 0) {
        u.castAnim = -1;
        u.castAnimSlot = -1;
      }
    }
    if (u.hitFlash > 0) u.hitFlash = Math.max(0, u.hitFlash - dt * 4.5);

    if (u.stun > 0) u.stun = Math.max(0, u.stun - dt);
    if (u.slow > 0) u.slow = Math.max(0, u.slow - dt);
    if (u.silence > 0) u.silence = Math.max(0, u.silence - dt);
    if (u.root > 0) u.root = Math.max(0, u.root - dt);
    if (u.taunt > 0) {
      u.taunt = Math.max(0, u.taunt - dt);
      if (u.taunt <= 0) u.tauntTargetId = null;
    }
    if (u.veil > 0) u.veil = Math.max(0, u.veil - dt);
    if (u.ccImmune > 0) u.ccImmune = Math.max(0, u.ccImmune - dt);

    if (u.wind > 0) u.wind = Math.max(0, u.wind - dt);
    if (u.fury > 0) u.fury = Math.max(0, u.fury - dt);
    if (u.timeWarp > 0) u.timeWarp = Math.max(0, u.timeWarp - dt);
    if (u.hurry > 0) u.hurry = Math.max(0, u.hurry - dt);
    if (u.banner > 0) {
      u.banner = Math.max(0, u.banner - dt);
      if (u.banner <= 0) u.bannerHaste = 0;
    }
    if (u.frenzy > 0) u.frenzy = Math.max(0, u.frenzy - dt);
    if (u.mirror > 0) {
      u.mirror = Math.max(0, u.mirror - dt);
      if (u.mirror <= 0) u.thorns = 0;
    }
    if (u.parry > 0) u.parry = Math.max(0, u.parry - dt);
    if (u.tide > 0) u.tide = Math.max(0, u.tide - dt);
    if (u.rebirth > 0) u.rebirth = Math.max(0, u.rebirth - dt);
    if (u.feather > 0) {
      u.feather = Math.max(0, u.feather - dt);
      if (u.feather <= 0) u.featherHaste = 0;
    }
    if (u.inkMark > 0) u.inkMark = Math.max(0, u.inkMark - dt);
    if (u.bleedTimer > 0) u.bleedTimer = Math.max(0, u.bleedTimer - dt);
    if (u.timeTrail > 0) u.timeTrail = Math.max(0, u.timeTrail - dt);
    if (u.aggroTimer > 0) {
      u.aggroTimer = Math.max(0, u.aggroTimer - dt);
      if (u.aggroTimer <= 0) u.aggroTargetId = null;
    }
    if (u.pathRepathTimer > 0) u.pathRepathTimer = Math.max(0, u.pathRepathTimer - dt);

    tickShields(u, dt);
  }

  private tickHero(
    hero: InternalHero,
    dt: number,
    allUnits: readonly InternalUnit[],
    visionList: readonly VisionUnitLike[],
    buildings: readonly DynamicObstacleCircle[],
  ): void {
    const w = this.world;

    hero.gold += w.pace.passiveGoldPerSec * dt;

    for (let s = 0; s < 4; s++) {
      if (hero.skillCooldowns[s]! > 0) {
        hero.skillCooldowns[s] = Math.max(0, hero.skillCooldowns[s]! - dt);
      }
    }
    for (const key of Object.keys(hero.gearCd) as Array<keyof typeof hero.gearCd>) {
      const rem = hero.gearCd[key];
      if (rem !== undefined && rem > 0) {
        hero.gearCd[key] = Math.max(0, rem - dt);
      }
    }
    for (const uKey of Object.keys(hero.utilityCooldowns) as UtilityKind[]) {
      if (hero.utilityCooldowns[uKey] > 0) {
        hero.utilityCooldowns[uKey] = Math.max(0, hero.utilityCooldowns[uKey] - dt);
      }
    }
    if (hero.buybackCooldownSec > 0) {
      hero.buybackCooldownSec = Math.max(0, hero.buybackCooldownSec - dt);
    }
    if (hero.undoRecord && w.time - hero.undoRecord.boughtAt > ITEM_UNDO_WINDOW_SEC) {
      hero.undoRecord = null;
    }

    if (hero.dead) {
      this.validateHeroTargetLock(hero, visionList);
      hero.deathProgress = Math.min(1, hero.deathProgress + dt * 1.4);
      hero.respawnRemainingSec = Math.max(0, hero.respawnRemainingSec - dt);
      if (hero.respawnRemainingSec <= 0) {
        if (hero.rising) {
          hero.dead = false;
          hero.rising = false;
          hero.x = hero.risingX;
          hero.z = hero.risingZ;
          syncUnitTerrain(w, hero);
          hero.hp = hero.maxHp;
          hero.mp = hero.maxMp;
          hero.deathProgress = 0;
          emitVfx(w, {
            kind: "spawn",
            sourceId: hero.id,
            team: hero.team,
            heroIndex: hero.heroIndex,
            x: hero.x,
            z: hero.z,
            radius: 2.2,
            durationSec: 0.7,
            colorHex: "#FFD56B",
          });
        } else {
          respawnHeroAtFountain(w, hero);
        }
      } else if (!hero.isPlayer || w.autoPlay) {
        tickHeroAi(w, hero, dt, allUnits, visionList, buildings);
      }
      return;
    }

    const hadSolar = hero.solar > 0;
    this.tickCommonUnitTimers(hero, dt);
    if (hero.solar > 0) {
      hero.solar = Math.max(0, hero.solar - dt);
      if (hero.solar <= 0 && hadSolar) {
        hero.solarBonusDmg = 0;
        recomputeHeroStats(hero);
      }
    }

    tickHeroPassives(w, hero, dt);

    hero.hp = Math.min(hero.maxHp, hero.hp + hero.regen * dt);
    hero.mp = Math.min(hero.maxMp, hero.mp + hero.focus * dt);

    const fountain =
      hero.team === "azure" ? this.topology.fountains[0] : this.topology.fountains[1];
    const fDistSq = (hero.x - fountain.position.x) ** 2 + (hero.z - fountain.position.z) ** 2;
    if (fDistSq <= fountain.healRadius * fountain.healRadius) {
      hero.hp = Math.min(hero.maxHp, hero.hp + hero.maxHp * fountain.hpRegenPctPerSec * dt);
      hero.mp = Math.min(hero.maxMp, hero.mp + hero.maxMp * fountain.mpRegenPctPerSec * dt);
    }

    this.validateHeroTargetLock(hero, visionList);

    if (hero.recallRemainingSec > 0) {
      hero.recallRemainingSec = Math.max(0, hero.recallRemainingSec - dt);
      hero.currentSpeed = 0;
      if (hero.recallRemainingSec <= 0) {
        const safe = resolveSafePosition(
          w.nav,
          fountain.position.x,
          fountain.position.z,
          hero.bodyRadius,
          buildings,
        );
        hero.x = safe.x;
        hero.z = safe.z;
        syncUnitTerrain(w, hero);
        hero.utilityCooldowns.recall = 4.0;
        emitVfx(w, {
          kind: "spawn",
          sourceId: hero.id,
          team: hero.team,
          heroIndex: hero.heroIndex,
          x: hero.x,
          z: hero.z,
          radius: 1.8,
          durationSec: 0.5,
          colorHex: "#6CE8DE",
        });
      }
      return;
    }

    if (hero.taunt > 0 && hero.tauntTargetId !== null) {
      const taunter = findUnitById(w, hero.tauntTargetId);
      if (taunter && !taunter.dead) {
        const dx = taunter.x - hero.x;
        const dz = taunter.z - hero.z;
        const dist = Math.hypot(dx, dz);
        if (dist <= hero.range + taunter.bodyRadius + 0.25) {
          hero.currentSpeed = 0;
          if (hero.attackLeft <= 0) launchBasicAttack(w, hero, taunter);
        } else if (hero.root <= 0 && hero.stun <= 0) {
          applyContinuousMove(w.nav, hero, dx, dz, getEffectiveMoveSpeed(hero), dt, buildings);
          syncUnitTerrain(w, hero);
        }
        return;
      }
    }

    if (hero.stun > 0) {
      hero.currentSpeed = 0;
      return;
    }

    if (!hero.isPlayer || w.autoPlay) {
      tickHeroAi(w, hero, dt, allUnits, visionList, buildings);
    }

    const effSpeed = getEffectiveMoveSpeed(hero);

    const isManualPlayer = hero.isPlayer && !w.autoPlay;

    if (isManualPlayer && hero.joyActive) {
      if (hero.root <= 0) {
        applyContinuousMove(w.nav, hero, hero.joyVx, hero.joyVz, effSpeed, dt, buildings);
        syncUnitTerrain(w, hero);
      } else {
        hero.currentSpeed = 0;
      }
      return;
    }

    if (hero.targetId !== null) {
      const target = findUnitById(w, hero.targetId);
      if (target && !target.dead && isAttackableTarget(w, hero, target, visionList)) {
        const dx = target.x - hero.x;
        const dz = target.z - hero.z;
        const dist = Math.hypot(dx, dz);
        if (isManualPlayer && !hero.chaseTarget) {
          // Player intentionally interrupted chase via joystick and released stick:
          // stay stopped without snapping back.
        } else {
          if (dist <= hero.range + target.bodyRadius + 0.35) {
            hero.currentSpeed = 0;
            this.clearTargetLockChaseGoal(hero);
            if (hero.attackLeft <= 0) {
              launchBasicAttack(w, hero, target);
            }
            return;
          }
          if (hero.root <= 0) {
            applyContinuousMove(
              w.nav,
              hero,
              dx,
              dz,
              effSpeed,
              dt,
              buildings,
              { ignoreBypassObstacleId: isBuildingUnit(target) ? target.id : null, keepBypassMemory: false },
            );
            syncUnitTerrain(w, hero);
          }
          return;
        }
      } else {
        hero.targetId = null;
        hero.chaseTarget = false;
        this.clearTargetLockChaseGoal(hero);
      }
    }

    if (hero.attackMove || hero.marchLaneActive) {
      const found = findBasicAttackTarget(w, hero, w.targetLockMode, w.targetPriority, undefined, hero.range + 4.5);
      if (found) {
        const dist = Math.hypot(found.x - hero.x, found.z - hero.z);
        if (dist <= hero.range + found.bodyRadius + 0.35) {
          hero.targetId = found.id;
          hero.currentSpeed = 0;
          if (hero.attackLeft <= 0) launchBasicAttack(w, hero, found);
          return;
        }
      }
    }

    if (hero.hasMoveGoal && hero.root <= 0) {
      this.followPath(hero, effSpeed, dt, buildings);
      syncUnitTerrain(w, hero);
    } else {
      hero.currentSpeed = 0;
    }
  }

  private followPath(
    unit: InternalUnit,
    speed: number,
    dt: number,
    buildings: readonly DynamicObstacleCircle[],
  ): void {
    const w = this.world;
    if (unit.path.length === 0) {
      const dx = unit.moveGoalX - unit.x;
      const dz = unit.moveGoalZ - unit.z;
      if (dx * dx + dz * dz <= 0.35 * 0.35) {
        unit.hasMoveGoal = false;
        unit.currentSpeed = 0;
        return;
      }
      applyContinuousMove(w.nav, unit, dx, dz, speed, dt, buildings);
      return;
    }

    const wp = unit.path[unit.pathIndex];
    if (!wp) {
      unit.hasMoveGoal = false;
      unit.path = [];
      unit.currentSpeed = 0;
      return;
    }
    const dx = wp.x - unit.x;
    const dz = wp.z - unit.z;
    if (dx * dx + dz * dz <= 0.65 * 0.65) {
      unit.pathIndex++;
      if (unit.pathIndex >= unit.path.length) {
        unit.hasMoveGoal = false;
        unit.path = [];
        unit.currentSpeed = 0;
        return;
      }
      const nextWp = unit.path[unit.pathIndex]!;
      applyContinuousMove(w.nav, unit, nextWp.x - unit.x, nextWp.z - unit.z, speed, dt, buildings);
      return;
    }

    applyContinuousMove(w.nav, unit, dx, dz, speed, dt, buildings);
  }

  private tickMinions(
    dt: number,
    allUnits: readonly InternalUnit[],
    visionList: readonly VisionUnitLike[],
    buildings: readonly DynamicObstacleCircle[],
  ): void {
    const w = this.world;
    for (let i = 0; i < w.minions.length; i++) {
      const m = w.minions[i]!;
      if (m.dead) {
        m.deathProgress = Math.min(1, m.deathProgress + dt * 2.2);
        continue;
      }

      if (m.expiresInSec !== null) {
        m.expiresInSec -= dt;
        if (m.expiresInSec <= 0) {
          m.dead = true;
          m.hp = 0;
          continue;
        }
      }

      this.tickCommonUnitTimers(m, dt);
      if (m.stun > 0) {
        m.currentSpeed = 0;
        continue;
      }

      let target: InternalUnit | null = null;
      if (m.aggroTargetId !== null) {
        const aggro = findUnitById(w, m.aggroTargetId);
        if (aggro && !aggro.dead && aggro.team !== m.team && !isBuildingUnit(aggro) && aggro.kind !== "ward") {
          if ((aggro.x - m.x) ** 2 + (aggro.z - m.z) ** 2 <= 10.5 * 10.5) {
            target = aggro;
          }
        }
      }

      if (!target) {
        const acquireR = m.kind === "turret" ? m.range : 8.5;
        let bestDistSq = acquireR * acquireR;
        for (let j = 0; j < allUnits.length; j++) {
          const cand = allUnits[j]!;
          if (cand.dead || cand.team === m.team || cand.team === "neutral" || cand.kind === "ward") {
            continue;
          }
          const dSq = (cand.x - m.x) ** 2 + (cand.z - m.z) ** 2;
          if (dSq > bestDistSq) continue;
          if (!isAttackableTarget(w, m, cand, visionList)) continue;
          bestDistSq = dSq;
          target = cand;
        }
      }

      if (target) {
        const dx = target.x - m.x;
        const dz = target.z - m.z;
        const dist = Math.hypot(dx, dz);
        if (dist <= m.range + target.bodyRadius + 0.25) {
          m.currentSpeed = 0;
          if (m.attackLeft <= 0) launchBasicAttack(w, m, target);
          continue;
        }
        if (m.kind !== "turret" && m.root <= 0) {
          applyContinuousMove(
            w.nav,
            m,
            dx,
            dz,
            getEffectiveMoveSpeed(m),
            dt,
            buildings,
            isBuildingUnit(target) ? target.id : null,
          );
          syncUnitTerrain(w, m);
          continue;
        }
      }

      if (m.kind === "turret") {
        m.currentSpeed = 0;
        continue;
      }

      if (m.root <= 0) {
        const laneLen = this.topology.lanes[m.lane]!.totalLength;
        const effSpeed = getEffectiveMoveSpeed(m);
        const rawArc = projectOntoLane(m.lane, m);
        const curDist = m.team === "vermilion" ? laneLen - rawArc : rawArc;
        m.laneArcDist = curDist;

        let lookAhead = Math.min(laneLen, curDist + 5.0);
        let wp = sampleLanePoint(m.lane, m.team, lookAhead, m.laneLateral);

        // If the look-ahead waypoint falls inside a living tower/core footprint, push look-ahead past it
        // so the waypoint always pulls the minion around and beyond the structure rather than into its center.
        for (let bIdx = 0; bIdx < buildings.length; bIdx++) {
          const b = buildings[bIdx]!;
          if (!b.alive) continue;
          const padR = b.radius + m.bodyRadius + 0.55;
          if ((wp.x - b.x) ** 2 + (wp.z - b.z) ** 2 < padR * padR) {
            lookAhead = Math.min(laneLen, curDist + 8.0);
            wp = sampleLanePoint(m.lane, m.team, lookAhead, m.laneLateral);
            break;
          }
        }

        const dx = wp.x - m.x;
        const dz = wp.z - m.z;
        if (applyContinuousMove(w.nav, m, dx, dz, effSpeed, dt, buildings, { keepBypassMemory: true })) {
          const updatedArc = projectOntoLane(m.lane, m);
          m.laneArcDist = m.team === "vermilion" ? laneLen - updatedArc : updatedArc;
          syncUnitTerrain(w, m);
        }
      }
    }
  }

  private tickStructures(
    dt: number,
    allUnits: readonly InternalUnit[],
    visionList: readonly VisionUnitLike[],
  ): void {
    const w = this.world;
    const structures: InternalUnit[] = [...w.towers, w.cores[0], w.cores[1]];

    for (let i = 0; i < structures.length; i++) {
      const b = structures[i]!;
      if (b.dead) {
        b.deathProgress = Math.min(1, b.deathProgress + dt * 1.1);
        continue;
      }
      this.tickCommonUnitTimers(b, dt);

      let target: InternalUnit | null = null;
      if (b.aggroTargetId !== null) {
        const aggro = findUnitById(w, b.aggroTargetId);
        if (
          aggro &&
          !aggro.dead &&
          aggro.team !== b.team &&
          (aggro.x - b.x) ** 2 + (aggro.z - b.z) ** 2 <= (b.range + aggro.bodyRadius) ** 2
        ) {
          target = aggro;
        }
      }

      if (!target && b.targetId !== null) {
        const cur = findUnitById(w, b.targetId);
        if (
          cur &&
          !cur.dead &&
          cur.team !== b.team &&
          (cur.x - b.x) ** 2 + (cur.z - b.z) ** 2 <= (b.range + cur.bodyRadius) ** 2 &&
          isAttackableTarget(w, b, cur, visionList)
        ) {
          target = cur;
        }
      }

      if (!target) {
        let bestMinion: InternalUnit | null = null;
        let bestMinionDist = Infinity;
        let bestHero: InternalUnit | null = null;
        let bestHeroDist = Infinity;
        const enemyTeam = opposingTeam(b.team as TeamId);

        for (let j = 0; j < allUnits.length; j++) {
          const u = allUnits[j]!;
          if (u.dead || u.team !== enemyTeam || isBuildingUnit(u) || u.kind === "ward") continue;
          const dist = Math.hypot(u.x - b.x, u.z - b.z);
          if (dist > b.range + u.bodyRadius) continue;
          if (!isAttackableTarget(w, b, u, visionList)) continue;
          if (u.kind === "hero") {
            if (dist < bestHeroDist) {
              bestHeroDist = dist;
              bestHero = u;
            }
          } else if (dist < bestMinionDist) {
            bestMinionDist = dist;
            bestMinion = u;
          }
        }
        target = bestMinion ?? bestHero;
      }

      b.targetId = target?.id ?? null;
      if (target && b.attackLeft <= 0) {
        launchBasicAttack(w, b, target);
      }
    }
  }

  private tickNeutrals(
    dt: number,
    allUnits: readonly InternalUnit[],
    buildings: readonly DynamicObstacleCircle[],
  ): void {
    const w = this.world;
    const pit = this.topology.bossPit;

    for (let i = 0; i < w.neutrals.length; i++) {
      const n = w.neutrals[i]!;
      if (n.dead) {
        n.deathProgress = Math.min(1, n.deathProgress + dt * 1.5);
        continue;
      }
      this.tickCommonUnitTimers(n, dt);

      const distHome = Math.hypot(n.x - n.homeX, n.z - n.homeZ);
      if (distHome > n.leashRadius) {
        if (!n.leashing) {
          n.bypassObstacleId = null;
          n.bypassSide = 0;
          n.bypassDirX = 0;
          n.bypassDirZ = 0;
        }
        n.leashing = true;
        n.aggroTargetId = null;
      }
      if (n.leashing) {
        n.hp = Math.min(n.maxHp, n.hp + n.maxHp * 0.14 * dt);
        if (distHome < 1.2) {
          n.leashing = false;
        } else if (n.stun <= 0 && n.root <= 0) {
          applyContinuousMove(w.nav, n, n.homeX - n.x, n.homeZ - n.z, n.moveSpeed * 1.25, dt, buildings);
          syncUnitTerrain(w, n);
        }
        continue;
      }

      if (n.stun > 0) {
        n.currentSpeed = 0;
        continue;
      }

      let target: InternalUnit | null = null;
      if (n.aggroTargetId !== null) {
        const aggro = findUnitById(w, n.aggroTargetId);
        if (aggro && !aggro.dead && aggro.team !== "neutral") {
          const dHome = Math.hypot(aggro.x - n.homeX, aggro.z - n.homeZ);
          if (dHome <= n.leashRadius + 1.5) target = aggro;
        }
      }

      if (!target) {
        if (distHome > 1.4 && n.root <= 0) {
          applyContinuousMove(w.nav, n, n.homeX - n.x, n.homeZ - n.z, n.moveSpeed, dt, buildings);
          syncUnitTerrain(w, n);
        } else {
          n.currentSpeed = 0;
          n.hp = Math.min(n.maxHp, n.hp + n.maxHp * 0.04 * dt);
        }
        continue;
      }

      if (n.isBoss) {
        if (n.slamWindup > 0) {
          n.slamWindup -= dt;
          if (n.slamWindup <= 0) {
            const slamRSq = pit.slamRadius * pit.slamRadius;
            for (let j = 0; j < allUnits.length; j++) {
              const u = allUnits[j]!;
              if (u.dead || u.team === "neutral" || isBuildingUnit(u) || u.kind === "ward") continue;
              if ((u.x - n.x) ** 2 + (u.z - n.z) ** 2 <= slamRSq) {
                applyCC(u, "stun", pit.slamStunSec, n.id);
                applyDamage(w, n, u, n.damage * pit.slamDamageMultiplier, { isSpell: true });
              }
            }
            emitVfx(w, {
              kind: "slam",
              sourceId: n.id,
              team: "neutral",
              x: n.x,
              z: n.z,
              radius: pit.slamRadius,
              durationSec: 0.65,
              colorHex: "#E8C468",
            });
          }
          continue;
        }
        n.slamCooldown = Math.max(0, n.slamCooldown - dt);
        if (n.slamCooldown <= 0 && (target.x - n.x) ** 2 + (target.z - n.z) ** 2 <= pit.slamRadius * pit.slamRadius) {
          n.slamWindup = pit.slamWindupSec;
          n.slamCooldown = pit.slamIntervalSec;
          continue;
        }
      }

      const dx = target.x - n.x;
      const dz = target.z - n.z;
      const dist = Math.hypot(dx, dz);
      if (dist <= n.range + target.bodyRadius + 0.25) {
        n.currentSpeed = 0;
        if (n.attackLeft <= 0) launchBasicAttack(w, n, target);
      } else if (n.root <= 0) {
        applyContinuousMove(w.nav, n, dx, dz, getEffectiveMoveSpeed(n), dt, buildings);
        syncUnitTerrain(w, n);
      }
    }
  }

  private tickWards(dt: number): void {
    const w = this.world;
    let write = 0;
    for (let i = 0; i < w.wards.length; i++) {
      const ward = w.wards[i]!;
      if (ward.dead) continue;
      ward.expiresInSec -= dt;
      if (ward.expiresInSec > 0) {
        w.wards[write++] = ward;
      }
    }
    w.wards.length = write;
  }

  private tickRunes(dt: number): void {
    const w = this.world;
    for (let i = 0; i < w.runes.length; i++) {
      const rune = w.runes[i]!;
      if (!rune.active) {
        rune.readyInSec = Math.max(0, rune.readyInSec - dt);
        if (rune.readyInSec <= 0) {
          rune.active = true;
          rune.rotationIndex = (rune.rotationIndex + 1) % RIVER_RUNES.length;
          const nextDef = RIVER_RUNES[rune.rotationIndex]!;
          rune.kind = nextDef.kind;
          rune.nameZh = nextDef.nameZh;
          rune.nameEn = nextDef.nameEn;
          rune.color = nextDef.color;
        }
        continue;
      }

      const rSq = (rune.pickupRadius + 0.6) ** 2;
      for (let hIdx = 0; hIdx < w.heroes.length; hIdx++) {
        const hero = w.heroes[hIdx]!;
        if (hero.dead) continue;
        if ((hero.x - rune.x) ** 2 + (hero.z - rune.z) ** 2 <= rSq) {
          applyRuneEffect(w, hero, rune.kind);
          rune.active = false;
          rune.readyInSec = w.pace.runeIntervalSec;
          emitVfx(w, {
            kind: "rune",
            sourceId: hero.id,
            team: hero.team,
            heroIndex: hero.heroIndex,
            x: rune.x,
            z: rune.z,
            radius: 2.0,
            durationSec: 0.6,
            colorHex: rune.color,
          });
          if (hero.id === w.playerId) {
            emitAudio(w, { kind: "rune_pickup", x: rune.x, z: rune.z, own: true, intensity: 0.9 });
          }
          break;
        }
      }
    }
  }

  private cleanupEntities(): void {
    const w = this.world;
    let writeM = 0;
    for (let i = 0; i < w.minions.length; i++) {
      const m = w.minions[i]!;
      if (!m.dead || m.deathProgress < 1) {
        w.minions[writeM++] = m;
      }
    }
    w.minions.length = writeM;

    let writeN = 0;
    for (let i = 0; i < w.neutrals.length; i++) {
      const n = w.neutrals[i]!;
      if (!n.dead || n.deathProgress < 1) {
        w.neutrals[writeN++] = n;
      }
    }
    w.neutrals.length = writeN;
  }

  private updateVisibility(): void {
    const w = this.world;
    const player = getPlayerHero(w);
    const allUnits = getAllUnits(w);
    const visionList = allUnits.map(toVisionLike);
    for (let i = 0; i < allUnits.length; i++) {
      const u = allUnits[i]!;
      u.visibleToPlayer = isUnitVisibleToTeam(
        w.treeGrid,
        visionList[i]!,
        player.team,
        visionList,
        w.duskFactor,
      );
    }
    // Keep player target lock strictly synchronized with end-of-tick visibility & liveness
    this.validateHeroTargetLock(player, visionList);
  }

  // -------------------------------------------------------------------------
  // Snapshot Serializers (ISimEngine)
  // -------------------------------------------------------------------------

  private serializeUnitBase(u: InternalUnit): UnitEntity {
    return {
      id: u.id,
      kind: u.kind,
      team: u.team,
      x: u.x,
      y: u.y,
      z: u.z,
      yaw: u.yaw,
      hp: Math.round(u.hp),
      maxHp: Math.round(u.maxHp),
      shield: Math.round(u.shield),
      damage: Math.round(u.damage),
      armor: u.armor,
      range: u.range,
      moveSpeed: getEffectiveMoveSpeed(u),
      currentSpeed: u.currentSpeed,
      bodyRadius: u.bodyRadius,
      visionRadius: u.visionRadius,
      dead: u.dead,
      visibleToPlayer: u.visibleToPlayer,
      elevationTier: u.elevationTier,
      stunned: u.stun > 0,
      slowed: u.slow > 0,
      silenced: u.silence > 0,
      rooted: u.root > 0,
      taunted: u.taunt > 0,
      invisible: u.veil > 0,
      ccImmune: u.ccImmune > 0,
      attackAnimProgress:
        u.attackAnim >= 0 ? clamp(1 - u.attackAnim / Math.max(0.01, u.attackAnimDur), 0, 1) : -1,
      castAnimProgress:
        u.castAnim >= 0 ? clamp(1 - u.castAnim / Math.max(0.01, u.castAnimDur), 0, 1) : -1,
      castAnimSlot: u.castAnimSlot,
      hitFlash: u.hitFlash,
      deathProgress: u.deathProgress,
    };
  }

  private serializeHero(h: InternalHero): HeroEntity {
    const itemCooldowns = h.itemIds.map((id) => {
      const def = ITEMS_BY_ID.get(id);
      if (!def?.active) return 0;
      return h.gearCd[def.active.activeEffectKey] ?? 0;
    });
    return {
      ...this.serializeUnitBase(h),
      kind: "hero",
      heroId: h.heroId,
      heroIndex: h.heroIndex,
      isPlayer: h.isPlayer,
      lane: h.lane,
      mp: Math.round(h.mp),
      maxMp: Math.round(h.maxMp),
      level: h.level,
      xp: Math.round(h.xp),
      nextXp: h.nextXp,
      gold: Math.floor(h.gold),
      kills: h.kills,
      deaths: h.deaths,
      assists: h.assists,
      cs: h.cs,
      denies: h.denies,
      streak: h.streak,
      respawnRemainingSec: h.respawnRemainingSec,
      buybackCooldownSec: h.buybackCooldownSec,
      buybackCost: getHeroBuybackCost(h),
      skillPoints: h.skillPoints,
      trainingPoints: h.trainingPoints,
      skillRanks: [h.skillRanks[0], h.skillRanks[1], h.skillRanks[2], h.skillRanks[3]],
      skillCooldowns: [
        h.skillCooldowns[0],
        h.skillCooldowns[1],
        h.skillCooldowns[2],
        h.skillCooldowns[3],
      ],
      buildIndex: h.buildIndex,
      talents: [h.talents[0], h.talents[1], h.talents[2], h.talents[3]],
      itemIds: [...h.itemIds],
      itemCooldowns,
      wardCharges: [h.wardCharges[0], h.wardCharges[1]],
      recallRemainingSec: h.recallRemainingSec,
      hasRebirth: h.rebirth > 0,
      hasBossSiegeBuff: h.tide > 0,
      hasTimeAnchor: h.timeAnchorRemainingSec > 0,
      timeAnchorPos:
        h.timeAnchorRemainingSec > 0 ? { x: h.timeAnchorX, z: h.timeAnchorZ } : null,
      timeAnchorRemainingSec: h.timeAnchorRemainingSec,
      hasInkMark: h.inkMark > 0,
      hasTimeTrail: h.timeTrail > 0,
      timeTrailPos: h.timeTrail > 0 ? { x: h.timeTrailX, z: h.timeTrailZ } : null,
      utilityCooldowns: { ...h.utilityCooldowns },
      targetId: h.targetId,
      aiStateLabel: h.aiStateLabel,
    };
  }

  private serializeTower(t: InternalTower): TowerEntity {
    const enemyTeam = opposingTeam(t.team);
    const siegeFactor = computeSiegeFactor(this.world, t);
    return {
      ...this.serializeUnitBase(t),
      kind: "tower",
      lane: t.lane,
      tier: t.tier,
      protectedByOuter: isTowerProtected(this.world, t),
      escortedByEnemyMinions: isEscortedByMinions(this.world, enemyTeam, t),
      siegeReductionPct: Math.round(clamp(1 - siegeFactor, 0, 1) * 100),
      targetId: t.targetId,
    };
  }

  private serializeCore(c: InternalCore): CoreEntity {
    return {
      ...this.serializeUnitBase(c),
      kind: "core",
      protectedByTowers: isCoreProtected(this.world, c),
      targetId: c.targetId,
    };
  }

  private serializeMinion(m: InternalMinion): MinionEntity {
    return {
      ...this.serializeUnitBase(m),
      kind: m.kind,
      lane: m.lane,
      ownerId: m.ownerId,
      expiresInSec: m.expiresInSec,
    };
  }

  private serializeNeutral(n: InternalNeutral): NeutralEntity {
    return {
      ...this.serializeUnitBase(n),
      kind: "beast",
      neutralKind: n.neutralKind,
      campId: n.campId,
      isBoss: n.isBoss,
    };
  }

  private serializeWard(ward: InternalWard): WardEntity {
    return {
      ...this.serializeUnitBase(ward),
      kind: "ward",
      wardKind: ward.wardKind,
      ownerId: ward.ownerId,
      expiresInSec: ward.expiresInSec,
      trueSightRadius: ward.trueSightRadius,
    };
  }

  private serializeRune(r: InternalRune): RuneEntity {
    return {
      id: r.id,
      kind: r.kind,
      nameZh: r.nameZh,
      nameEn: r.nameEn,
      color: r.color,
      x: r.x,
      y: r.y,
      z: r.z,
      active: r.active,
      readyInSec: r.readyInSec,
    };
  }

  getHudSnapshot(): HudSnapshot {
    const w = this.world;
    const playerInternal = getPlayerHero(w);
    const heroes = w.heroes.map((h) => this.serializeHero(h));
    const player = heroes.find((h) => h.id === playerInternal.id) ?? heroes[0]!;
    const boss = w.neutrals.find((n) => n.isBoss && !n.dead);
    const inspected = findUnitById(w, w.inspectedUnitId);

    return {
      timeSec: w.time,
      phaseSec: w.phase,
      duskFactor: w.duskFactor,
      winner: w.winner,
      scores: [w.scores[0], w.scores[1]],
      autoPlay: w.autoPlay,
      autoLearn: w.autoLearn,
      targetLockMode: w.targetLockMode,
      targetPriority: w.targetPriority,
      paceId: w.pace.id,
      difficultyId: w.difficulty.id,
      player,
      heroes,
      towers: w.towers.map((t) => this.serializeTower(t)),
      cores: [this.serializeCore(w.cores[0]), this.serializeCore(w.cores[1])],
      runes: w.runes.map((r) => this.serializeRune(r)),
      bossAlive: boss !== undefined,
      bossRespawnInSec: boss
        ? 0
        : Number.isFinite(w.bossRespawnAt)
          ? Math.max(0, w.bossRespawnAt - w.time)
          : 0,
      canUndoPurchase:
        playerInternal.undoRecord !== null &&
        w.time - playerInternal.undoRecord.boughtAt <= ITEM_UNDO_WINDOW_SEC,
      killFeed: [...w.killFeed],
      inspectedUnit: inspected ? this.serializeUnitBase(inspected) : null,
    };
  }

  getRenderSnapshot(): RenderSnapshot {
    const w = this.world;
    const playerTeam = getPlayerHero(w).team;
    const projectiles: ProjectileEntity[] = w.projectiles.map((p) => ({
      id: p.id,
      sourceId: p.sourceId,
      targetId: p.targetId,
      team: p.team,
      x: p.x,
      y: p.y,
      z: p.z,
      targetX: p.targetX,
      targetZ: p.targetZ,
      progress: clamp(p.elapsed / Math.max(0.01, p.duration), 0, 1),
      colorHex: p.colorHex,
      radius: p.radius,
      isSpell: p.isSpell,
    }));
    const zones: ZoneEffectEntity[] = w.zones.map((z) => ({
      id: z.id,
      sourceId: z.sourceId,
      team: z.team,
      decalKey: z.decalKey,
      x: z.x,
      y: z.y,
      z: z.z,
      radius: z.radius,
      remainingSec: z.remainingSec,
      durationSec: z.durationSec,
      colorHex: z.colorHex,
      isHostileToPlayer: z.team !== playerTeam,
    }));

    return {
      timeSec: w.time,
      duskFactor: w.duskFactor,
      winner: w.winner,
      playerId: w.playerId,
      heroes: w.heroes.map((h) => this.serializeHero(h)),
      minions: w.minions.map((m) => this.serializeMinion(m)),
      towers: w.towers.map((t) => this.serializeTower(t)),
      cores: [this.serializeCore(w.cores[0]), this.serializeCore(w.cores[1])],
      neutrals: w.neutrals.map((n) => this.serializeNeutral(n)),
      wards: w.wards.map((ward) => this.serializeWard(ward)),
      runes: w.runes.map((r) => this.serializeRune(r)),
      projectiles,
      zones,
      vfxEvents: [...w.vfxEvents],
      damagePopups: [...w.damagePopups],
      audioEvents: [...w.audioEvents],
    };
  }

  consumeEvents(): {
    readonly vfx: readonly VfxEvent[];
    readonly popups: readonly DamagePopupEvent[];
    readonly audio: readonly AudioEvent[];
  } {
    const vfx = this.world.vfxEvents;
    const popups = this.world.damagePopups;
    const audio = this.world.audioEvents;
    this.world.vfxEvents = [];
    this.world.damagePopups = [];
    this.world.audioEvents = [];
    return { vfx, popups, audio };
  }
}

export function createRunespireSim(
  options?: MatchInitOptions,
  topology: MapTopology = MAP_TOPOLOGY,
): RunespireSimEngine {
  return new RunespireSimEngine(options, topology);
}
