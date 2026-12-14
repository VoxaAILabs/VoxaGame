/**
 * Runespire Vale (圣符峡谷) — 1:1 Port of Battle-Tested MOBA Simulation Engine (`_p` + `rm`)
 * with Honor-of-Kings Dual-Thumb Controls Layered Cleanly on Top
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import {
  HERO_DRAFT_PODS,
  HEROES,
  HEROES_BY_ID,
  xpRequiredForLevel,
} from "../data/heroes.ts";
import { ITEMS, ITEMS_BY_ID } from "../data/items.ts";
import {
  AI_DIFFICULTIES,
  BOSS_PIT,
  JUNGLE_CAMPS,
  LANE_PATHS,
  MAP_TOPOLOGY,
  NEUTRAL_CREEPS,
  PACE_PRESETS,
  projectOntoLane,
  RIVER_RUNES,
  sampleElevationTier,
  sampleGroundHeight,
  sampleLanePoint,
} from "../data/map-topology.ts";
import { WARDS } from "../data/utilities.ts";
import type {
  AudioEvent,
  AudioEventKind,
  CampOverlayInfo,
  CoreEntity,
  DamagePopupEvent,
  HeroEntity,
  HudSnapshot,
  ISimEngine,
  ItemActiveEffectKey,
  KillFeedEvent,
  LaneId,
  Locale,
  MapTopology,
  MatchInitOptions,
  MinionEntity,
  NeutralEntity,
  NeutralKindIndex,
  RenderSnapshot,
  RuneEntity,
  SimActionResult,
  SimCommand,
  SkillAimPayload,
  SkillSlotIndex,
  TargetLockMode,
  TargetPriorityStrategy,
  TowerEntity,
  TowerTier,
  UnitEntity,
  UnitKind,
  UtilityKind,
  Vec2,
  VfxEvent,
  VfxEventKind,
  WardEntity,
} from "../types.ts";
import { botCleanse, tickHeroAi, type AiCallbacks } from "./ai.ts";
import {
  applyDamage,
  applyDisable,
  applyHeal,
  autoLearnSkillsAndTalents,
  awardExperience,
  awardGold,
  buyHeroItem,
  buyHeroWard,
  computeSiegeFactor,
  executeHeroBuyback,
  forEachWithin,
  getHeroBuybackCost,
  getHeroPassiveValue,
  getHeroQuickBuySuggestions,
  initHeroProgression,
  isEscortedByMinions,
  launchBasicAttack,
  levelUpHeroSkill,
  respawnUnit,
  selectHeroTalent,
  sellHeroItem,
  undoHeroPurchase,
  useHeroActiveItem,
} from "./combat.ts";
import {
  applyContinuousMove,
  canUnitSeePoint,
  createNavGrid,
  dist2,
  distSq2,
  hitsTree,
  isNearTree,
  pushOutOfTrees,
  resolveNavStep,
  snapSafePoint,
  type DynamicObstacleCircle,
  type MovableBody,
} from "./nav.ts";
import {
  applyRuneEffect,
  executeHeroSkill,
  executeUtility,
  triggerHeroPassive,
} from "./skills-exec.ts";
import {
  BASE_VISION,
  BODY_RADII,
  effectiveMoveSpeed,
  HERO_BUFF_TIMERS,
  inAttackRange,
  isAlive,
  isBuilding,
  isHero,
  isLaneCreep,
  isStaticUnit,
  teamIdxToId,
  teamIdxToTeamId,
  type CampState,
  type QuickBuySuggestion,
  type RuneState,
  type SimUnit,
  type SimWorldState,
  UNIT_STATUS_TIMERS,
} from "./state.ts";
import {
  acquireOriginalTarget,
  findBasicAttackTarget,
  isAttackableTarget,
  resolveSmartAim,
} from "./targeting.ts";
import {
  computeFogGrid,
  FOG_GRID_SIZE,
  type TreeSpatialGrid,
  type VisionUnitLike,
} from "./vision.ts";

export const FIXED_DT = 1 / 30;
const EPS = 1e-8;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function decTimer(v: number, dt: number): number {
  return v - dt < EPS ? 0 : v - dt;
}

function defaultInitOptions(): MatchInitOptions {
  return {
    playerHeroId: HEROES[0]!.id,
    playerLane: 1,
    playerBuildIndex: 0,
    paceId: "blitz",
    difficultyId: "novice",
    seed: 20260401,
    autoPlay: false,
    autoLearn: false,
    mirrorMatch: false,
    locale: "zh-CN",
  };
}

/**
 * Original `Y0(playerRole, playerLane, seed, mirror)`:
 * Deterministic 5v5 draft from the 5 balanced role pods.
 */
function draftMatchTeams(
  playerRole: number,
  playerLane: LaneId,
  seed: number,
  mirror = false,
): [Array<{ role: number; lane: LaneId; side: number }>, Array<{ role: number; lane: LaneId; side: number }>] {
  let state = (seed ^ 614773815) >>> 0;
  const nextBit = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 31;
  };
  nextBit();
  nextBit();

  const lanes: LaneId[] = [1, 0, 2, 0, 2];
  const playerPodIdx = HERO_DRAFT_PODS.findIndex((pod) => pod.includes(playerRole));
  if (playerPodIdx >= 0 && lanes[playerPodIdx] !== playerLane) {
    const swapIdx = lanes.indexOf(playerLane);
    if (swapIdx >= 0) {
      lanes[swapIdx] = lanes[playerPodIdx]!;
      lanes[playerPodIdx] = playerLane;
    }
  }

  const teams: [
    Array<{ role: number; lane: LaneId; side: number }>,
    Array<{ role: number; lane: LaneId; side: number }>,
  ] = [[], []];

  for (let podIdx = 0; podIdx < HERO_DRAFT_PODS.length; podIdx++) {
    const pod = HERO_DRAFT_PODS[podIdx]!;
    nextBit();
    const azurePick = podIdx === playerPodIdx ? pod.indexOf(playerRole) : (state >>> 0) % 3;
    const vermPick = (azurePick + 1 + nextBit()) % 3;
    const lane = lanes[podIdx]!;
    const side = lane === 1 ? 0 : lanes.indexOf(lane) === podIdx ? 1 : -1;
    teams[0].push({ role: pod[azurePick]!, lane, side });
    teams[1].push({ role: pod[mirror ? azurePick : vermPick]!, lane, side });
  }

  return teams;
}

export class RunespireSimEngine implements ISimEngine {
  readonly topology: MapTopology;
  private world!: SimWorldState;
  private readonly cb: AiCallbacks;

  constructor(options?: MatchInitOptions, topology: MapTopology = MAP_TOPOLOGY) {
    this.topology = topology;
    this.cb = {
      random: () => this.random(),
      after: (delay, fn) => this.after(delay, fn),
      emit: (type, src, tgt, extra) => this.emit(type, src, tgt, extra),
      visible: (u, team = 0) => this.visible(u, team),
      defenses: () => this.defenses(),
      expire: (u) => this.expire(u),
      aggroMonster: (m, a) => this.aggroMonster(m, a),
      neutralReward: (k, v) => this.neutralReward(k, v),
      triggerPassive: (a, t) => triggerHeroPassive(this.world, a, t, this.cb),
      spawnHelper: (o, pos, isTurret, dmg) => this.spawnHelper(o, pos, isTurret, dmg),
      beginRecall: (h) => this.beginRecall(h),
      placeWard: (wIdx, x, z, actor) => this.placeWard(wIdx, x, z, actor),
      walk: (u, goal, dt, maxSpd) => this.walk(u, goal, dt, maxSpd),
      shoot: (a, t) => launchBasicAttack(this.world, a, t, this.cb),
      route: (u) => this.route(u),
      front: (u) => this.front(u),
      lanePoint: (u, d, s) => this.lanePoint(u, d, s),
      nearestLane: (pt) => this.nearestLane(pt),
    };
    this.reset(options ?? defaultInitOptions());
  }

  // -------------------------------------------------------------------------
  // Match Lifecycle & Initialization (`_p` constructor + `rm.initMap`)
  // -------------------------------------------------------------------------

  reset(options: MatchInitOptions): void {
    const nav = createNavGrid(this.topology);
    const treeGrid: TreeSpatialGrid = {
      trees: nav.trees,
      buckets: nav.treeBuckets,
    };
    const mode =
      this.topology.pacePresets.find((p) => p.id === options.paceId) ?? PACE_PRESETS[0];
    const diff =
      this.topology.aiDifficulties.find((d) => d.id === options.difficultyId) ??
      AI_DIFFICULTIES[0];
    const playerDef = HEROES_BY_ID.get(options.playerHeroId) ?? HEROES[0]!;
    const playerRole = playerDef.index;
    const playerLane = options.playerLane;
    const playerBuild = options.playerBuildIndex;

    const world: SimWorldState = {
      seed: (options.seed >>> 0) || 42,
      topology: this.topology,
      nav,
      treeGrid,
      modeId: mode.index,
      mode,
      difficultyIdx: diff.index,
      difficulty: diff,
      locale: options.locale ?? "zh-CN",
      wave: 0,
      frame: 0,
      time: 0,
      nextWave: 0,
      winner: null,
      scores: [0, 0],
      events: [],
      queue: [],
      units: [],
      heroes: [],
      towers: [],
      cores: null as unknown as [SimUnit, SimUnit],
      buildings: [],
      wards: [],
      camps: [],
      pit: null as unknown as CampState,
      boss: null,
      runes: null as unknown as [RuneState, RuneState],
      runeCycle: 0,
      nextId: 1,
      nextEventId: 1,
      byId: new Map(),
      player: null as unknown as SimUnit,
      order: null,
      hold: false,
      auto: Boolean(options.autoPlay),
      dusk: 0,
      plans: null,
      joyVx: 0,
      joyVz: 0,
      joyActive: false,
      targetLockMode: "auto",
      targetPriority: "lowest_hp",
      inspectedUnitId: null,
      vfxEvents: [],
      damagePopups: [],
      audioEvents: [],
      killFeed: [],
      zones: [],
      fogBuffer: new Uint8Array(FOG_GRID_SIZE * FOG_GRID_SIZE),
      exploredBuffer: new Uint8Array(FOG_GRID_SIZE * FOG_GRID_SIZE),
      fogDirty: true,
      fogLastComputedTime: -1,
      lastExploredSampleTime: -1,
    };
    this.world = world;

    const draft = draftMatchTeams(playerRole, playerLane, world.seed, Boolean(options.mirrorMatch));
    const paceHpScale = Math.pow(mode.pace, 0.64);
    const cores: SimUnit[] = [];

    for (let teamIdx = 0; teamIdx < 2; teamIdx++) {
      const team = teamIdx as 0 | 1;
      const corePos = sampleLanePoint(1, teamIdxToTeamId(team), 0);
      const core = this.addUnit(
        "core",
        team,
        corePos,
        Math.round(8150 * paceHpScale),
        240,
        10,
        12,
        0.94,
        0,
      );
      cores.push(core);

      for (let lane = 0; lane < 3; lane++) {
        const laneId = lane as LaneId;
        const laneLen = LANE_PATHS[laneId]!.totalLength;
        for (const tier of [1, 2] as const) {
          const dist = laneLen * (tier === 1 ? 0.335 : 0.159);
          const pos = sampleLanePoint(laneId, teamIdxToTeamId(team), dist);
          const tower = this.addUnit(
            "tower",
            team,
            pos,
            Math.round((tier === 1 ? 3800 : 4750) * paceHpScale),
            tier === 1 ? 166 : 201,
            9.6,
            7,
            0.94,
            0,
          );
          tower.tier = tier;
          tower.lane = laneId;
          world.towers.push(tower);
        }
      }

      for (const slot of draft[team]) {
        const heroDef = HEROES[slot.role]!;
        const spawnPos = sampleLanePoint(slot.lane, teamIdxToTeamId(team), 4.8, slot.side * 1.1);
        const hero = this.addUnit(
          "hero",
          team,
          spawnPos,
          heroDef.stats.hp,
          heroDef.stats.damage,
          heroDef.stats.attackRange,
          heroDef.stats.armor,
          heroDef.stats.attackPeriod,
          heroDef.stats.moveSpeed,
        );
        const isPlayer = team === 0 && slot.role === playerRole;
        hero.role = slot.role;
        hero.lane = slot.lane;
        hero.startLane = slot.lane;
        hero.side = slot.side;
        hero.isPlayer = isPlayer;
        hero.path =
          isPlayer || (Boolean(options.mirrorMatch) && slot.role === playerRole)
            ? playerBuild
            : (Math.floor(this.random() * 2) as 0 | 1);
        hero.home = { x: spawnPos.x, z: spawnPos.z };
        hero.gold = 650;
        hero.earned = 650;
        hero.wards = [1, 1];
        hero.lastWard = -10;
        hero.nextShop = 1 + this.random() * 2;
        hero.roamAt = 23 + this.random() * 30;
        hero.brain = AI_DIFFICULTIES[team === 1 ? diff.index : 1]!;
        hero.thinking = isPlayer ? "" : "对线";

        initHeroProgression(hero);
        if (isPlayer) {
          world.player = hero;
          hero.autolearn = Boolean(options.autoLearn);
        }
        if (!isPlayer || world.auto || hero.autolearn) {
          autoLearnSkillsAndTalents(world, hero, !isPlayer || world.auto);
        }
        world.heroes.push(hero);
      }
    }

    world.cores = [cores[0]!, cores[1]!];
    world.buildings = [...world.cores, ...world.towers];
    this.defenses();
    this.initMap();
    this.spawnWave();
    this.refreshFogGrids(true);
  }

  private random(): number {
    this.world.seed = (Math.imul(this.world.seed, 1664525) + 1013904223) >>> 0;
    return this.world.seed / 4294967296;
  }

  private after(delaySec: number, run: () => void): void {
    this.world.queue.push({ at: this.world.time + delaySec, run });
  }

  private addUnit(
    type: UnitKind,
    team: 0 | 1 | 2,
    pos: Vec2,
    hp: number,
    damage: number,
    range: number,
    armor: number,
    period: number,
    moveSpeed: number,
  ): SimUnit {
    const unit: SimUnit = {
      id: this.world.nextId++,
      type,
      team,
      role: 0,
      x: pos.x,
      z: pos.z,
      angle: team === 1 ? -Math.PI / 4 : (3 * Math.PI) / 4,
      hp,
      maxHp: hp,
      damage,
      range,
      armor,
      period,
      moveSpeed,
      speed: 0,
      body: BODY_RADII[type],
      vision: BASE_VISION[type],
      dead: false,
      deadAt: -999,
      respawn: 0,
      protected: false,
      stun: 0,
      slow: 0,
      silence: 0,
      rooted: 0,
      immune: 0,
      veil: 0,
      banner: 0,
      bleed: 0,
      taunt: 0,
      ink: 0,
      challenged: 0,
      shieldTime: 0,
      attackLeft: 0,
      shield: 0,
      wind: 0,
      runeLock: 0,
      fury: 0,
      timeWarp: 0,
      tide: 0,
      rebirth: 0,
      hurry: 0,
      buyback: 0,
      parry: 0,
      mirror: 0,
      frenzy: 0,
      feather: 0,
      solar: 0,
      target: null,
      threat: null,
      challenger: null,
      painter: null,
      owner: null,
      camp: null,
      home: { x: pos.x, z: pos.z },
      goal: null,
      nav: null,
      bypass: null,
      lastHurt: -100,
      lastMove: -100,
      retreat: false,
      turnAt: 0,
      expires: Infinity,
      lane: 1,
      startLane: 1,
      side: 0,
      tier: 0,
      kind: 0,
      boss: false,
      pulse: 0,
      leash: 17.5,
      isPlayer: false,
      path: 0,
      level: 1,
      xp: 0,
      nextXp: xpRequiredForLevel(1),
      ranks: [0, 0, 0, 0],
      points: 0,
      training: 0,
      talents: [-1, -1, -1, -1],
      autolearn: false,
      cd: [0, 0, 0, 0],
      gearCD: {},
      items: [],
      revision: 0,
      undo: null,
      mp: 0,
      maxMp: 0,
      haste: 0,
      lifesteal: 0,
      power: 0,
      resist: 0,
      cdr: 0,
      regen: 0,
      focus: 0,
      crit: 0,
      pierce: 0,
      renew: 0,
      tenacity: 0,
      gold: 0,
      earned: 0,
      kills: 0,
      assists: 0,
      deaths: 0,
      neutralDeaths: 0,
      cs: 0,
      denies: 0,
      streak: 0,
      streakAtDeath: 0,
      best: 0,
      hits: 0,
      lastHits: new Map(),
      lastHeroHit: -100,
      recall: 0,
      charges: 0,
      resetAt: 0,
      wards: [0, 0],
      lastWard: -10,
      done: 0,
      restored: 0,
      damageTaken: 0,
      wardsKilled: 0,
      buildingsDestroyed: 0,
      nextShop: 0,
      roamAt: 0,
      castAfter: 0,
      mission: null,
      brain: AI_DIFFICULTIES[1]!,
      thinking: "",
      rising: false,
      bonusHaste: 0,
      counter: 0,
      thorns: 0,
      featherHaste: 0,
      solarPower: 0,
      anchor: null,
      trail: null,
      utilityCd: { recall: 0, heal: 0, flash: 0, ward_obs: 0, ward_sentry: 0 },
      shotAt: -10,
      castAt: -10,
      castSlot: 0,
      hitAt: -10,
    };
    this.world.units.push(unit);
    this.world.byId.set(unit.id, unit);
    return unit;
  }

  // -------------------------------------------------------------------------
  // Map Subsystems (`rm`: Camps, Boss Pit, River Runes, Wards, Summons)
  // -------------------------------------------------------------------------

  private initMap(): void {
    const w = this.world;
    const r0Def = RIVER_RUNES[0]!;
    const r1Def = RIVER_RUNES[1]!;
    w.runes = [
      {
        id: 0,
        x: -9,
        z: -9,
        kindIdx: 0,
        kind: r0Def.kind,
        nameZh: r0Def.nameZh,
        nameEn: r0Def.nameEn,
        color: r0Def.color,
        readyAt: 18,
        active: false,
      },
      {
        id: 1,
        x: 9,
        z: 9,
        kindIdx: 1,
        kind: r1Def.kind,
        nameZh: r1Def.nameZh,
        nameEn: r1Def.nameEn,
        color: r1Def.color,
        readyAt: 18,
        active: false,
      },
    ];
    w.camps = JUNGLE_CAMPS.map((c) => ({
      id: c.id,
      x: c.position.x,
      z: c.position.z,
      kind: c.kind,
      spawnAt: w.mode.campIntervalSec,
      stacks: 0,
    }));
    w.pit = {
      id: -1,
      x: BOSS_PIT.position.x,
      z: BOSS_PIT.position.z,
      kind: 3,
      spawnAt: w.mode.bossFirstSpawnSec,
      stacks: 0,
    };
    w.boss = null;
    w.wards = [];
    w.runeCycle = 0;

    // Original `_p`: all 8 jungle camps spawn immediately at match start!
    for (let i = 0; i < w.camps.length; i++) {
      this.spawnCamp(w.camps[i]!);
    }
  }

  private spawnCamp(camp: CampState): SimUnit {
    const w = this.world;
    const phase = w.time / w.mode.pace;
    const isBoss = camp.id === -1;
    const kind = camp.kind;
    const def = NEUTRAL_CREEPS[kind]!;
    const scale = 1 + Math.min(phase / 420, 1.65);
    const beast = this.addUnit(
      "beast",
      2,
      camp,
      Math.round(def.hp * scale),
      Math.round(def.damage * scale),
      def.range,
      def.armor,
      def.attackPeriod,
      def.moveSpeed,
    );
    beast.camp = camp;
    beast.home = { x: camp.x, z: camp.z };
    beast.kind = kind;
    beast.boss = isBoss;
    beast.role = kind;
    beast.body = isBoss ? 1.38 : ([0.8, 0.98, 0.72][kind] ?? 0.8);
    beast.angle = this.random() * Math.PI * 2;
    beast.pulse = w.time + 4;
    beast.retreat = false;
    beast.leash = isBoss ? 12 : 17.5;
    camp.stacks += 1;
    if (isBoss) {
      w.boss = beast;
      camp.spawnAt = Infinity;
      this.emit("awakening", beast, beast);
    }
    return beast;
  }

  private tickMap(): void {
    const w = this.world;
    for (let i = 0; i < w.camps.length; i++) {
      const camp = w.camps[i]!;
      if (w.time + EPS < camp.spawnAt) continue;
      camp.spawnAt += w.mode.campIntervalSec;
      if (camp.stacks >= 3) continue;
      const occupied = w.units.some(
        (u) => !u.dead && u.type !== "ward" && distSq2(camp, u) < 3.65 * 3.65,
      );
      if (!occupied) {
        const stacked = camp.stacks > 0;
        const beast = this.spawnCamp(camp);
        if (stacked) {
          this.emit("stack", beast, beast, { amount: camp.stacks });
        }
      }
    }
    if (w.pit.spawnAt <= w.time + EPS && !isAlive(w.boss)) {
      this.spawnCamp(w.pit);
    }
    this.checkRunes();
  }

  private checkRunes(): void {
    const w = this.world;
    for (let i = 0; i < w.runes.length; i++) {
      const rune = w.runes[i]!;
      if (!rune.active && w.time + EPS >= rune.readyAt) {
        rune.active = true;
        this.emit("runeReady", w.player, null, {
          x: rune.x,
          z: rune.z,
          slot: rune.id,
          kind: rune.kindIdx,
        });
      }
      if (!rune.active) continue;

      let picker: SimUnit | null = null;
      let bestD2 = 1.55 * 1.55;
      for (let h = 0; h < w.heroes.length; h++) {
        const hero = w.heroes[h]!;
        if (hero.dead || hero.runeLock > 0) continue;
        const d2 = distSq2(hero, rune);
        if (d2 < bestD2) {
          bestD2 = d2;
          picker = hero;
        }
      }
      if (!picker) continue;

      const claimedIdx = rune.kindIdx;
      rune.active = false;
      rune.readyAt = w.time + w.mode.runeIntervalSec;
      applyRuneEffect(w, picker, claimedIdx, this.cb);
      this.emit("rune", picker, picker, { slot: rune.id, kind: claimedIdx });

      const nextIdx = (claimedIdx + 2) % RIVER_RUNES.length;
      const nextDef = RIVER_RUNES[nextIdx]!;
      rune.kindIdx = nextIdx;
      rune.kind = nextDef.kind;
      rune.nameZh = nextDef.nameZh;
      rune.nameEn = nextDef.nameEn;
      rune.color = nextDef.color;
    }
  }

  private placeWard(wardIdx: 0 | 1, x: number, z: number, actor: SimUnit): SimActionResult {
    const w = this.world;
    const def = WARDS[wardIdx];
    if (!def || actor.dead || w.winner !== null || !Number.isFinite(x + z)) {
      return { ok: false, reasonZh: "请选择落点", reasonEn: "Invalid ward location" };
    }
    if (actor.stun > 0) return { ok: false, reasonZh: "眩晕中", reasonEn: "Stunned" };
    if (actor.challenged > 0) return { ok: false, reasonZh: "嘲讽中", reasonEn: "Taunted" };
    if (!actor.wards[wardIdx]) {
      return {
        ok: false,
        reasonZh: `请到装备库补给${def.nameZh}`,
        reasonEn: `Purchase ${def.nameEn} in the Armory`,
      };
    }
    const pt: Vec2 = { x, z };
    if (distSq2(pt, actor) > 81.001) {
      return { ok: false, reasonZh: "超出布眼距离", reasonEn: "Out of ward placement range" };
    }
    if (
      Math.max(Math.abs(x), Math.abs(z)) > 46 ||
      hitsTree(w.nav, x, z, 0.32) ||
      w.buildings.some((b) => !b.dead && distSq2(b, pt) < (b.body + 0.35) ** 2)
    ) {
      return { ok: false, reasonZh: "请选择开阔地面", reasonEn: "Choose open ground" };
    }
    if (
      w.wards.some(
        (existing) => !existing.dead && existing.team === actor.team && existing.kind === wardIdx && distSq2(pt, existing) < 4,
      )
    ) {
      return { ok: false, reasonZh: "附近已有同类晶灯", reasonEn: "Same ward type already nearby" };
    }

    actor.wards[wardIdx] -= 1;
    actor.undo = null;
    actor.veil = 0;
    actor.recall = 0;

    const ward = this.addUnit("ward", actor.team, pt, 3, 0, 0, 0, 1, 0);
    ward.owner = actor;
    ward.kind = wardIdx;
    ward.role = wardIdx;
    ward.expires = w.time + def.lifetimeSec;
    ward.vision = def.sightRadius;
    w.wards.push(ward);
    w.fogDirty = true;
    this.emit("ward", actor, ward, { slot: wardIdx });
    return { ok: true };
  }

  private detected(target: SimUnit, viewerTeam: 0 | 1): boolean {
    const w = this.world;
    return (
      w.wards.some(
        (wd) => wd.team === viewerTeam && wd.kind === 1 && !wd.dead && distSq2(target, wd) <= 100,
      ) ||
      w.buildings.some((b) => b.team === viewerTeam && !b.dead && distSq2(target, b) < 8.5 * 8.5)
    );
  }

  private spawnHelper(owner: SimUnit, pos: Vec2, isTurret: boolean, damage: number): SimUnit {
    const w = this.world;
    const type: UnitKind = isTurret ? "turret" : "guardian";
    const cap = isTurret ? 2 : 4;
    const existing = w.units.filter((u) => !u.dead && u.type === type && u.owner === owner);
    if (existing.length >= cap) {
      this.expire(existing[0]!);
    }
    const safe = snapSafePoint(w.nav, pos.x, pos.z);
    const helper = this.addUnit(
      type,
      owner.team,
      safe,
      Math.round(isTurret ? 300 + owner.level * 18 : 520 + owner.level * 28),
      Math.round(damage),
      isTurret ? 8.7 : 2.4,
      isTurret ? 3 : 6,
      isTurret ? 0.86 : 1.02,
      isTurret ? 0 : 4.6,
    );
    helper.owner = owner;
    helper.expires = w.time + (isTurret ? 13 : 23);
    helper.lane = this.nearestLane(safe);
    helper.side = 0;
    helper.role = owner.role;
    this.emit("summon", owner, helper);
    return helper;
  }

  private expire(u: SimUnit): void {
    u.dead = true;
    u.hp = 0;
    u.deadAt = this.world.time;
    u.speed = 0;
    if (u.type === "ward") {
      this.world.wards = this.world.wards.filter((wd) => wd !== u);
    }
    if (u.team === 0) {
      this.world.fogDirty = true;
    }
  }

  private aggroMonster(victim: SimUnit, attacker: SimUnit): void {
    for (let i = 0; i < this.world.units.length; i++) {
      const u = this.world.units[i]!;
      if (!u.dead && u.type === "beast" && u.camp === victim.camp && !u.retreat) {
        u.threat = attacker;
        u.taunt = u.boss ? 9 : 6;
      }
    }
  }

  private monster(beast: SimUnit, dt: number): void {
    const w = this.world;
    const homeDist = dist2(beast, beast.home);
    if (homeDist > beast.leash) beast.retreat = true;
    if (beast.retreat && homeDist < 1) beast.retreat = false;

    if (!beast.retreat && beast.taunt > 0) {
      if (!beast.boss && homeDist > 3.7 && (w.time >= beast.turnAt || !isAlive(beast.threat))) {
        const pulledCreep = w.units.find(
          (u) => isLaneCreep(u) && !u.dead && distSq2(beast, u) < 32.49 && canUnitSeePoint(w.nav, u, beast),
        );
        if (pulledCreep) {
          beast.threat = pulledCreep;
          pulledCreep.threat = beast;
          pulledCreep.taunt = 3;
          pulledCreep.turnAt = 0;
        }
        beast.turnAt = w.time + 0.3;
      }

      if (
        isAlive(beast.threat) &&
        distSq2(beast.threat, beast.home) < (beast.leash + 3) ** 2 &&
        beast.threat.veil <= 0
      ) {
        const tgt = beast.threat;
        // Arcane Elder Wyrm 0.8s telegraphed AoE slam!
        if (beast.boss && w.time >= beast.pulse && distSq2(beast, tgt) < 49) {
          beast.pulse = w.time + 5;
          const slamPos: Vec2 = { x: beast.x, z: beast.z };
          this.emit("slam", beast, null, {
            x: slamPos.x,
            z: slamPos.z,
            radius: 6,
            duration: 0.8,
          });
          this.after(0.8, () => {
            if (beast.dead) return;
            forEachWithin(w, slamPos, 6, (other) => {
              if (other.team !== 2) {
                applyDisable(other, "stun", 0.8);
                applyDamage(w, beast, other, beast.damage * 1.62, true, false, false, this.cb);
              }
            });
          });
        }
        if (inAttackRange(beast, tgt)) {
          launchBasicAttack(w, beast, tgt, this.cb);
        } else {
          this.walk(beast, tgt, dt);
        }
        return;
      }
    }

    beast.threat = null;
    if (homeDist > 0.28) {
      this.walk(beast, beast.home, dt);
    }
    if ((homeDist < 2.4 || beast.retreat) && w.time - beast.lastHurt > 0.85) {
      applyHeal(beast, beast, beast.maxHp * (beast.boss ? 0.06 : 0.13) * dt, true, this.cb);
    }
  }

  private neutralReward(killer: SimUnit, victim: SimUnit): void {
    const w = this.world;
    if (victim.camp) {
      victim.camp.stacks = Math.max(0, victim.camp.stacks - 1);
    }
    const def = NEUTRAL_CREEPS[victim.kind]!;
    if (victim.boss) {
      w.pit.spawnAt = w.time + Math.max(100, w.mode.campIntervalSec * 2.7);
      w.boss = null;
      if (killer.team !== 2) {
        for (let i = 0; i < w.heroes.length; i++) {
          const ally = w.heroes[i]!;
          if (ally.team === killer.team) {
            awardGold(w, ally, def.bountyGold);
            awardExperience(w, ally, def.bountyXp, this.cb);
            ally.tide = 55; // All allies including dead receive 55s Elder Wyrm siege fury
          }
        }
        if (isHero(killer) && !killer.dead) {
          killer.rebirth = 90;
        }
        this.emit("bossDown", killer, victim);
      }
    } else {
      if (isHero(killer)) awardGold(w, killer, def.bountyGold);
      for (let i = 0; i < w.heroes.length; i++) {
        const ally = w.heroes[i]!;
        if (!ally.dead && ally.team === killer.team && (ally === killer || distSq2(ally, victim) < 225)) {
          awardExperience(w, ally, def.bountyXp, this.cb);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Lanes, Waves, Vision, Movement & Collision (`_p`)
  // -------------------------------------------------------------------------

  private nearestLane(pt: Vec2): LaneId {
    let bestLane: LaneId = 1;
    let bestD2 = Infinity;
    for (let i = 0; i < 3; i++) {
      const laneId = i as LaneId;
      const proj = projectOntoLane(laneId, pt);
      const onLane = sampleLanePoint(laneId, "azure", proj);
      const d2 = distSq2(pt, onLane);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestLane = laneId;
      }
    }
    return bestLane;
  }

  private front(u: SimUnit): number {
    const laneLen = LANE_PATHS[u.lane]!.totalLength;
    const proj = projectOntoLane(u.lane, u);
    return u.team === 1 ? laneLen - proj : proj;
  }

  private lanePoint(u: SimUnit, dist: number, lateral = 0): Vec2 {
    return sampleLanePoint(u.lane, teamIdxToTeamId(u.team as 0 | 1), dist, lateral);
  }

  private spawnWave(): void {
    const w = this.world;
    const waveIdx = w.wave++;
    const phase = w.time / w.mode.pace;
    const count = phase < 165 ? 3 : 4;
    const hpScale = 1 + phase / 155 + Math.max(0, phase - 280) / 90;
    const dmgScale = 1 + phase / 203;
    const creepSpeed = 3.55 + Math.min(1.1, waveIdx * 0.047);

    for (let team = 0; team < 2; team++) {
      const teamId = teamIdxToTeamId(team as 0 | 1);
      for (let lane = 0; lane < 3; lane++) {
        const laneId = lane as LaneId;
        for (let idx = 0; idx < count; idx++) {
          const isRanged = idx === count - 1;
          const lateral = idx === 0 ? -0.78 : idx === 1 ? 0.78 : 0;
          const dist = (waveIdx === 0 ? 11 : 6) - Math.max(0, idx - 1) * 1.35;
          const pos = sampleLanePoint(laneId, teamId, dist, lateral);
          const creep = this.addUnit(
            isRanged ? "ranged" : "creep",
            team as 0 | 1,
            pos,
            Math.round((isRanged ? 218 : 338) * hpScale),
            Math.round((isRanged ? 31 : 25) * dmgScale),
            isRanged ? 5.9 : 1.35,
            1,
            isRanged ? 1.36 : 1.17,
            creepSpeed,
          );
          creep.lane = laneId;
          creep.side = lateral;
        }
      }
    }
    w.nextWave = w.time + w.mode.waveIntervalSec * (phase > 260 ? 0.82 : 1);
  }

  private defenses(): void {
    const w = this.world;
    for (let i = 0; i < w.towers.length; i++) {
      const t = w.towers[i]!;
      t.protected =
        t.tier === 2 &&
        w.towers.some((o) => o.team === t.team && o.lane === t.lane && o.tier === 1 && !o.dead);
    }
    for (let i = 0; i < w.cores.length; i++) {
      const c = w.cores[i]!;
      c.protected = [0, 1, 2].every((lane) =>
        w.towers.some((t) => t.team === c.team && t.lane === lane && !t.dead),
      );
    }
  }

  public visible(target: SimUnit | null | undefined, viewerTeam: 0 | 1 = 0): boolean {
    if (!target) return false;
    if (target.team === viewerTeam || isBuilding(target)) return true;
    if (target.dead) return target.wasSeen?.[viewerTeam] ?? false;
    if ((target.veil > 0 || target.type === "ward") && !this.detected(target, viewerTeam)) {
      return false;
    }
    const list = this.world.units;
    for (let i = 0; i < list.length; i++) {
      const u = list[i]!;
      if (u.team === viewerTeam && !u.dead && canUnitSeePoint(this.world.nav, u, target)) {
        return true;
      }
    }
    return false;
  }

  private beginRecall(hero: SimUnit): void {
    hero.recall = 3;
    hero.speed = 0;
    this.emit("recall", hero, hero, { duration: 3 });
  }

  /**
   * Original `_p.walk(unit, goal, dt, maxSpeed)`:
   * Uses cached A* route (`im`) + smooth tangent building bypass (`bypass`).
   */
  private walk(u: SimUnit, goal: Vec2, dt: number, maxSpeed = Infinity): boolean {
    if (u.rooted > 0 || !u.moveSpeed) return false;
    if (distSq2(u, goal) < 0.0064) return true;
    const stepTarget = resolveNavStep(this.world.nav, u, goal, this.world.time);
    const dist = dist2(u, stepTarget);
    if (dist < 0.05) return distSq2(u, goal) < 0.04;

    const spd = Math.min(maxSpeed, effectiveMoveSpeed(u));
    const step = Math.min(dist, spd * dt);
    let dx = (stepTarget.x - u.x) / dist;
    let dz = (stepTarget.z - u.z) / dist;

    for (let i = 0; i < this.world.buildings.length; i++) {
      const b = this.world.buildings[i]!;
      if (b.dead || distSq2(u, b) > 25) continue;
      const hx = b.x - u.x;
      const hz = b.z - u.z;
      const proj = dx * hx + dz * hz;
      const cross = dz * hx - dx * hz;
      const minR = (u.body + b.body) * 0.94;
      if (proj <= 0 || Math.abs(cross) >= minR) continue;
      const bDist = Math.hypot(hx, hz) || 0.01;
      if (distSq2(b, stepTarget) < minR * minR) {
        if (bDist < minR + 0.05) return true;
        continue;
      }
      if (proj > dist) continue;
      const prev = u.bypass;
      const side =
        prev && prev.id === b.id && prev.until > this.world.time && distSq2(goal, prev) < 9
          ? prev.side
          : cross < 0
            ? -1
            : 1;
      u.bypass = { id: b.id, side, until: this.world.time + 0.42, x: goal.x, z: goal.z };
      const sinA = Math.min(1, minR / bDist) * side;
      const cosA = Math.sqrt(Math.max(0, 1 - sinA * sinA));
      dx = (hx * cosA - hz * sinA) / bDist;
      dz = (hz * cosA + hx * sinA) / bDist;
      break;
    }

    u.angle = Math.atan2(dx, dz);
    u.x += dx * step;
    u.z += dz * step;
    u.speed = step / dt;
    u.lastMove = this.world.time;
    return distSq2(u, goal) < 0.008;
  }

  private route(u: SimUnit): Vec2 {
    const laneLen = LANE_PATHS[u.lane]!.totalLength;
    const proj = projectOntoLane(u.lane, u);
    const dir = u.team === 0 ? 1 : -1;
    let lateral = u.side;
    for (let i = 0; i < this.world.towers.length; i++) {
      const t = this.world.towers[i]!;
      if (t.team === u.team && !t.dead && distSq2(t, u) < 36) {
        lateral = (lateral < 0 ? -1 : 1) * 2.35;
        break;
      }
    }
    const nextArc = clamp(proj + dir * 5.5, 0, laneLen);
    return sampleLanePoint(u.lane, "azure", nextArc, lateral * dir);
  }

  private soldier(u: SimUnit, dt: number): void {
    const isStatic = isStaticUnit(u);
    const w = this.world;
    if (
      w.time >= u.turnAt ||
      u.target?.dead ||
      (u.target && u.target.veil > 0 && !this.detected(u.target, u.team as 0 | 1))
    ) {
      u.turnAt = w.time + 0.23 + this.random() * 0.11;
      u.target = acquireOriginalTarget(w, u, isStatic ? u.range : 7.3, isStatic, this.cb.visible);
      if (!u.target && !isStatic) {
        u.goal = this.route(u);
      }
    }
    if (u.target) {
      if (inAttackRange(u, u.target)) {
        launchBasicAttack(w, u, u.target, this.cb);
      } else if (!isStatic) {
        this.walk(u, u.target, dt);
      }
    } else if (u.goal && !isStatic) {
      this.walk(u, u.goal, dt);
    }
  }

  private forcedAttack(u: SimUnit, dt: number): boolean {
    const challenger = u.challenger;
    if (!isAlive(challenger) || !this.visible(challenger, u.team as 0 | 1)) {
      u.challenged = 0;
      u.challenger = null;
      return false;
    }
    if (inAttackRange(u, challenger)) {
      launchBasicAttack(this.world, u, challenger, this.cb);
    } else {
      this.walk(u, challenger, dt);
    }
    return true;
  }

  private getBuildingCircles(): DynamicObstacleCircle[] {
    const out: DynamicObstacleCircle[] = [];
    for (let i = 0; i < this.world.buildings.length; i++) {
      const b = this.world.buildings[i]!;
      if (!b.dead) {
        out.push({ id: b.id, x: b.x, z: b.z, radius: b.body, alive: true });
      }
    }
    return out;
  }

  private validatePlayerFocusTarget(player: SimUnit): void {
    const w = this.world;
    if (player !== w.player || w.auto) return;
    if (w.order?.kind === "focus") {
      const tgt = w.order.target;
      if (!isAttackableTarget(w, player, tgt, this.cb.visible)) {
        w.order = null;
        player.target = null;
        player.nav = null;
      }
    }
  }

  /**
   * Honor-of-Kings player control layered on top of original `_p.control`:
   * 1. Active left-joystick / WASD vector (`joyActive`) drives smooth 360° movement with zero backward slide.
   * 2. Focus target lock (`order.kind === "focus"`) attacks immediately if in range, or chases when joystick is released.
   * 3. Explicit `issueMoveTo` / `marchLane` orders work cleanly when invoked programmatically.
   * 4. Idle player auto-attacks ONLY inside attack range (zero unwanted drift on joystick release!).
   */
  private control(player: SimUnit, dt: number): void {
    const w = this.world;

    if (w.joyActive && Math.hypot(w.joyVx, w.joyVz) > 1e-4) {
      if (player.rooted <= 0) {
        const body: MovableBody = {
          id: player.id,
          x: player.x,
          z: player.z,
          yaw: player.angle,
          bodyRadius: player.body,
          currentSpeed: player.speed,
        };
        applyContinuousMove(
          w.nav,
          body,
          w.joyVx,
          w.joyVz,
          effectiveMoveSpeed(player),
          dt,
          this.getBuildingCircles(),
        );
        player.x = body.x;
        player.z = body.z;
        player.angle = body.yaw;
        player.speed = body.currentSpeed;
        player.lastMove = w.time;
      }
      // Walk-A: if player tapped Basic Attack while moving and target is still visible & inside attack range, fire!
      if (
        w.order?.kind === "focus" &&
        isAlive(w.order.target) &&
        inAttackRange(player, w.order.target) &&
        this.visible(w.order.target, player.team as 0 | 1)
      ) {
        launchBasicAttack(w, player, w.order.target, this.cb);
      }
      return;
    }

    const order = w.order;
    let target: SimUnit | null = null;
    if (order?.kind === "focus") {
      target = order.target ?? null;
      if (!isAttackableTarget(w, player, target, this.cb.visible)) {
        w.order = null;
        player.target = null;
        player.nav = null;
        return;
      }
    } else if (order?.march !== undefined) {
      target = acquireOriginalTarget(w, player, player.range, true, this.cb.visible);
    } else if (order?.kind === "advance") {
      target = acquireOriginalTarget(w, player, Math.max(7.5, player.range), false, this.cb.visible);
    } else if (!order && !w.hold && player.veil <= 0) {
      target = acquireOriginalTarget(w, player, player.range, true, this.cb.visible);
    }

    if (target) {
      if (order?.march !== undefined) w.order = null;
      if (inAttackRange(player, target)) {
        launchBasicAttack(w, player, target, this.cb);
      } else {
        this.walk(player, target, dt);
      }
    } else if (order) {
      if (order.march !== undefined) {
        const laneLen = LANE_PATHS[order.march]!.totalLength;
        const proj = projectOntoLane(order.march, player);
        const stopArc = laneLen * 0.52;
        if (proj >= stopArc - 0.15) {
          w.order = null;
          return;
        }
        let frontCreep = 0;
        for (let i = 0; i < w.units.length; i++) {
          const u = w.units[i]!;
          if (isLaneCreep(u) && u.team === player.team && !u.dead && u.lane === player.lane) {
            frontCreep = Math.max(frontCreep, projectOntoLane(order.march, u));
          }
        }
        const escortArc = frontCreep - (player.range > 4 ? 3.2 : 1.1);
        if (proj > escortArc + 8) {
          w.order = null;
          return;
        }
        const nextPt = sampleLanePoint(order.march, "azure", Math.min(proj + 6, stopArc), 0);
        order.x = nextPt.x;
        order.z = nextPt.z;
        if (proj > escortArc - 2) {
          this.walk(player, order, dt, Math.max(0, 3.55 + (escortArc - proj) * 1.5));
          return;
        }
      }
      if (this.walk(player, order, dt)) {
        w.order = null;
      }
    }
  }

  private tickHero(hero: SimUnit, dt: number): void {
    const w = this.world;
    if (hero.anchor && hero.anchor.until <= w.time + EPS) {
      hero.anchor = null;
    }

    // Validate player target lock BEFORE stun/challenged early-return (prevents stale chase path leak)
    this.validatePlayerFocusTarget(hero);

    // Fountain healing vs passive HP/MP regen (including Oakveil tree 2x regen)
    const ownCore = w.cores[hero.team as 0 | 1];
    if (distSq2(hero, ownCore) < 7.8 * 7.8) {
      applyHeal(hero, hero, hero.maxHp * 0.19 * dt, true, this.cb);
      hero.mp = Math.min(hero.maxMp, hero.mp + hero.maxMp * 0.25 * dt);
    } else {
      const oakRegen =
        hero.role === 8 ? getHeroPassiveValue(hero) * (isNearTree(w.nav, hero) ? 2 : 1) : 0;
      applyHeal(
        hero,
        hero,
        (hero.regen + oakRegen + (w.time - hero.lastHurt > 6 ? 10 : 1.8)) * dt,
        true,
        this.cb,
      );
      hero.mp = Math.min(hero.maxMp, hero.mp + (3.2 + hero.focus + hero.level * 0.22) * dt);
    }

    if (hero.recall > 0) {
      hero.recall = decTimer(hero.recall, dt);
      if (!hero.recall) {
        hero.x = hero.home.x;
        hero.z = hero.home.z;
        hero.goal = null;
        hero.target = null;
        hero.mission = null;
        hero.nav = null;
        hero.anchor = null;
        hero.turnAt = 0;
        this.emit("spawn", hero, hero);
      }
      return;
    }

    if ((hero.stun > 0 || hero.challenged > 0) && (hero !== w.player || w.auto)) {
      botCleanse(w, hero, this.cb);
    }
    if (hero.stun > 0) return;
    if (hero.challenged > 0 && this.forcedAttack(hero, dt)) return;

    if (hero === w.player && !w.auto) {
      this.control(hero, dt);
    } else {
      tickHeroAi(w, hero, dt, this.cb);
    }
  }

  /**
   * Original `_p.separate()`: unit-unit separation, unit-building pushout, tree pushout (`em`), map bounds clamp.
   */
  private separate(): void {
    const w = this.world;
    const list = w.units;
    for (let i = 0; i < list.length; i++) {
      const a = list[i]!;
      if (a.dead || isStaticUnit(a)) continue;

      for (let j = i + 1; j < list.length; j++) {
        const b = list[j]!;
        if (b.dead || isStaticUnit(b)) continue;
        let dx = a.x - b.x;
        let dz = a.z - b.z;
        const minDist = (a.body + b.body) * (isHero(a) && isHero(b) ? 1.16 : 1.025);
        if (Math.abs(dx) > minDist || Math.abs(dz) > minDist) continue;
        const dist = Math.sqrt(dx * dx + dz * dz);
        if (dist >= minDist) continue;
        if (dist === 0) {
          dx = 0.001;
          dz = 0;
        }
        const push = ((minDist - dist) / (dist || 0.001)) * 0.325;
        const playerMoving = !w.auto && (Boolean(w.order) || w.joyActive) && a.team === b.team;
        const weight =
          playerMoving && a === w.player && isLaneCreep(b)
            ? 0.12
            : playerMoving && b === w.player && isLaneCreep(a)
              ? 1.88
              : 1;
        a.x += dx * push * weight;
        a.z += dz * push * weight;
        b.x -= dx * push * (2 - weight);
        b.z -= dz * push * (2 - weight);
      }

      for (let k = 0; k < w.buildings.length; k++) {
        const bld = w.buildings[k]!;
        if (bld.dead) continue;
        const d2 = distSq2(a, bld);
        const minR = (a.body + bld.body) * 0.94;
        if (d2 >= minR * minR) continue;
        const d = Math.sqrt(d2);
        a.x = bld.x + (d ? (a.x - bld.x) / d : 1) * minR;
        a.z = bld.z + (d ? (a.z - bld.z) / d : 0) * minR;
      }

      pushOutOfTrees(w.nav, a);
      a.x = clamp(a.x, -46, 46);
      a.z = clamp(a.z, -46, 46);
    }
  }

  private tick(dt: number): void {
    const w = this.world;
    const prevTime = w.time;
    w.time += dt;
    if (w.time + EPS >= w.nextWave) {
      this.spawnWave();
    }

    const passiveGold =
      Math.floor(w.time * w.mode.passiveGoldPerSec + EPS) -
      Math.floor(prevTime * w.mode.passiveGoldPerSec + EPS);
    w.dusk = 0.5 - 0.5 * Math.cos((w.time * 2 * Math.PI) / w.mode.dayCycleSec);
    const visionScale = 1 - 0.23 * w.dusk;

    // Drain due scheduled callbacks (`after`)
    for (let i = 0; i < w.queue.length && w.winner === null; ) {
      if (w.queue[i]!.at > w.time + EPS) {
        i++;
      } else {
        const task = w.queue.splice(i, 1)[0]!;
        task.run();
      }
    }
    if (w.winner !== null) return;

    // Every 4s passive + catch-up XP
    if (Math.floor((prevTime + EPS) / 4) !== Math.floor((w.time + EPS) / 4)) {
      const sortedLevels = w.heroes.map((h) => h.level).sort((a, b) => b - a);
      const refLevel = sortedLevels[3] ?? 1;
      for (let i = 0; i < w.heroes.length; i++) {
        const h = w.heroes[i]!;
        const gap = Math.max(0, refLevel - h.level - 1);
        awardExperience(w, h, 18 + Math.min(gap * 9, 90), this.cb);
      }
    }

    // Alternate iteration direction every tick for team symmetry fairness
    const reverse = w.frame++ % 2 === 1;
    const count = w.units.length;
    for (let idx = 0; idx < count; idx++) {
      const u = w.units[reverse ? count - idx - 1 : idx]!;
      u.speed = 0;

      if (isHero(u)) {
        for (let s = 0; s < 4; s++) {
          u.cd[s] = decTimer(u.cd[s]!, dt);
        }
        for (let b = 0; b < HERO_BUFF_TIMERS.length; b++) {
          const key = HERO_BUFF_TIMERS[b]!;
          if (u[key] > 0) u[key] = decTimer(u[key], dt);
        }
        for (const k in u.gearCD) {
          if (u.gearCD[k]! > 0) u.gearCD[k] = decTimer(u.gearCD[k]!, dt);
        }
        for (const k of ["recall", "heal", "flash", "ward_obs", "ward_sentry"] as const) {
          if (u.utilityCd[k] > 0) u.utilityCd[k] = decTimer(u.utilityCd[k], dt);
        }
        u.gold += passiveGold;
        u.earned += passiveGold;
      }

      if (!isBuilding(u) && u.type !== "ward") {
        u.vision = BASE_VISION[u.type] * visionScale;
      }

      if (u.dead) {
        if (isHero(u)) {
          u.respawn -= dt;
          if (u.respawn <= 0) {
            respawnUnit(w, u, this.cb);
          } else if (
            !u.rising &&
            (u !== w.player || w.auto) &&
            u.respawn > 5 &&
            u.gold >= getHeroBuybackCost(u) &&
            u.buyback <= 0 &&
            u.brain.objectiveWeight > 0.5 &&
            w.time - w.cores[u.team as 0 | 1].lastHurt < 3
          ) {
            executeHeroBuyback(w, u, this.cb);
          }
        }
        continue;
      }

      if (u.expires <= w.time) {
        this.expire(u);
        continue;
      }

      if (u.type !== "ward") {
        for (let s = 0; s < UNIT_STATUS_TIMERS.length; s++) {
          const key = UNIT_STATUS_TIMERS[s]!;
          if (u[key] > 0) u[key] = decTimer(u[key], dt);
        }
        if (!u.taunt) u.threat = null;
        if (!u.challenged) u.challenger = null;
        if (!u.ink) u.painter = null;
        if (!u.shieldTime) u.shield = 0;

        if (isHero(u)) {
          this.tickHero(u, dt);
        } else if (u.stun <= 0) {
          if (u.challenged > 0 && this.forcedAttack(u, dt)) continue;
          if (u.team === 2) this.monster(u, dt);
          else this.soldier(u, dt);
        }
      }
    }

    this.separate();
    this.tickMap();

    // Expire dead non-hero/non-building corpses after 1.6s (allowing 1.2s death fall-over animation!)
    for (let i = w.units.length - 1; i >= 0; i--) {
      const u = w.units[i]!;
      if (!isHero(u) && !isBuilding(u) && u.dead && w.time - u.deadAt > 1.6) {
        w.byId.delete(u.id);
        w.units.splice(i, 1);
      }
    }

    // Periodically accumulate explored fog coverage at 4Hz (or immediately when fogDirty)
    if (w.fogDirty || w.lastExploredSampleTime < 0 || w.time - w.lastExploredSampleTime >= 0.25) {
      this.refreshFogGrids(true);
    }
  }

  step(dt = FIXED_DT): void {
    if (!Number.isFinite(dt) || dt <= 0) return;
    let rem = dt;
    while (rem > 1e-9 && this.world.winner === null) {
      const slice = rem + 1e-9 >= FIXED_DT ? FIXED_DT : rem;
      this.tick(slice);
      rem -= FIXED_DT;
    }
  }

  // -------------------------------------------------------------------------
  // Event Translation Bridge (Original `_p.emit` -> VFX, Popups, Audio, KillFeed)
  // -------------------------------------------------------------------------

  private unitNamePair(u: SimUnit): { zh: string; en: string } {
    if (u.type === "hero") {
      const def = HEROES[u.role] ?? HEROES[0]!;
      return { zh: def.nameZh, en: def.nameEn };
    }
    if (u.type === "tower") {
      return u.tier === 2
        ? { zh: "内塔", en: "Inner Spire" }
        : { zh: "外塔", en: "Outer Spire" };
    }
    if (u.type === "core") return { zh: "圣符核心", en: "Runespire Core" };
    if (u.type === "beast") {
      const def = NEUTRAL_CREEPS[u.kind] ?? NEUTRAL_CREEPS[0]!;
      return { zh: def.nameZh, en: def.nameEn };
    }
    if (u.type === "ward") {
      const def = WARDS[u.kind] ?? WARDS[0]!;
      return { zh: def.nameZh, en: def.nameEn };
    }
    if (u.type === "turret") return { zh: "符文哨塔", en: "Rune Turret" };
    if (u.type === "guardian") return { zh: "古林守卫", en: "Forest Guardian" };
    if (u.type === "ranged") return { zh: "远程小兵", en: "Ranged Minion" };
    return { zh: "近战小兵", en: "Melee Minion" };
  }

  private emit(
    type: string,
    source: SimUnit,
    target: SimUnit | null,
    extra: Record<string, unknown> = {},
  ): void {
    const w = this.world;
    const anchor = target ?? source;
    const x = typeof extra.x === "number" ? extra.x : anchor.x;
    const z = typeof extra.z === "number" ? extra.z : anchor.z;
    const fromX = typeof extra.fromX === "number" ? extra.fromX : source.x;
    const fromZ = typeof extra.fromZ === "number" ? extra.fromZ : source.z;
    const id = w.nextEventId++;

    if (w.events.length > 4096) w.events.splice(0, 2048);
    w.events.push({
      id,
      type,
      source: source.id,
      ...(target ? { target: target.id } : {}),
      x,
      z,
      ...(extra as Record<string, never>),
    });

    const srcVisible = this.visible(source, 0);
    const tgtVisible = target ? this.visible(target, 0) : false;
    const isTargetAnchoredVfx =
      type === "hit" ||
      type === "miss" ||
      type === "heal" ||
      type === "death" ||
      type === "kill" ||
      type === "buyback" ||
      type === "rebirth";
    const vfxVisible = isTargetAnchoredVfx ? tgtVisible : srcVisible;
    const audioGlobalVisible =
      type === "kill" ||
      type === "awakening" ||
      type === "bossDown" ||
      type === "buyback" ||
      type === "rebirth" ||
      (type === "death" && Boolean(target && isBuilding(target)));
    const audioVisible = vfxVisible || audioGlobalVisible;

    const isOwn = source === w.player;
    const isIncoming = target === w.player;
    const heroColor = isHero(source)
      ? HEROES[source.role]?.visual.glowHex ?? "#72e5f0"
      : source.team === 0
        ? "#72e5f0"
        : "#ff8451";

    // 1. VFX Event mapping (100% lossless for `Zv()`)
    const vfxKindMap: Readonly<Record<string, VfxEventKind>> = {
      attack: "attack",
      hit: "hit",
      cast: "cast",
      beam: "beam",
      pulse: "pulse",
      field: "field",
      slam: "slam",
      item: "item",
      parry: "parry",
      echo: "echo",
      frostTrail: "frost_trail",
      heal: "heal",
      level: "level_up",
      spawn: "spawn",
      recall: "recall",
      ward: "ward",
      summon: "summon",
      rune: "rune",
      buyback: "buyback",
      rebirth: "rebirth",
      death: "death",
      kill: "kill",
      miss: "miss",
    };

    const mappedVfx = vfxKindMap[type];
    if (mappedVfx && vfxVisible) {
      const slotIndex = typeof extra.slot === "number" ? extra.slot : undefined;
      const radius = typeof extra.radius === "number" ? extra.radius : 1.5;
      const durationSec = typeof extra.duration === "number" ? extra.duration : 0.3;
      const itemEffectKey =
        type === "item" && typeof extra.kind === "string"
          ? (extra.kind as ItemActiveEffectKey)
          : undefined;
      const isMajor =
        Boolean(target?.boss) ||
        target?.type === "hero" ||
        target?.type === "tower" ||
        target?.type === "core";

      w.vfxEvents.push({
        id,
        kind: mappedVfx,
        time: w.time,
        sourceId: source.id,
        targetId: target ? target.id : null,
        team: teamIdxToId(source.team),
        heroIndex: isHero(source) ? source.role : null,
        x,
        z,
        fromX,
        fromZ,
        radius,
        durationSec,
        colorHex: heroColor,
        ...(slotIndex !== undefined ? { slotIndex } : {}),
        ...(typeof extra.line === "boolean" ? { isLine: extra.line } : {}),
        ...(typeof extra.jump === "boolean" ? { isJump: extra.jump } : {}),
        ...(typeof extra.crit === "boolean" ? { isCrit: extra.crit } : {}),
        ...(itemEffectKey ? { itemEffectKey } : {}),
        ...(isHero(source) ? { buildIndex: source.path } : {}),
        ...(typeof extra.absorbed === "number" ? { absorbed: extra.absorbed } : {}),
        isMajorUnit: isMajor,
        sourceKind: source.type,
        ...(target ? { targetKind: target.type } : {}),
      });
      if (w.vfxEvents.length > 320) w.vfxEvents.splice(0, 120);
    }

    // 2. Floating Damage / Heal / Gold / Miss / Deny Popups (strictly localized!)
    const pushPopup = (
      kind: DamagePopupEvent["kind"],
      unit: SimUnit,
      text: string,
      colorHex: string,
    ): void => {
      w.damagePopups.push({
        id: w.nextEventId++,
        kind,
        x: unit.x,
        y: Math.max(0, sampleGroundHeight(unit.x, unit.z)),
        z: unit.z,
        text,
        colorHex,
        createdAt: w.time,
      });
      if (w.damagePopups.length > 160) w.damagePopups.splice(0, 60);
    };

    const isZh = w.locale === "zh-CN";
    if (type === "hit" && target && tgtVisible && (isOwn || isIncoming)) {
      const amount = typeof extra.amount === "number" ? extra.amount : 0;
      if (amount > 0 && !(target.dead && !isIncoming && !isHero(target))) {
        const crit = Boolean(extra.crit);
        const spell = Boolean(extra.spell);
        const text = `${isIncoming ? "−" : ""}${amount}${crit ? "!" : ""}`;
        const color = isIncoming ? "#ff8867" : spell ? "#a7eaff" : "#fff2b5";
        pushPopup(crit ? "crit" : spell ? "magic" : "phys", target, text, color);
      }
    } else if (type === "heal" && target && tgtVisible && (isOwn || isIncoming)) {
      const amount = typeof extra.amount === "number" ? extra.amount : 0;
      if (amount >= 36) pushPopup("heal", target, `+${amount}`, "#9bff90");
    } else if (type === "miss" && target && tgtVisible && (isOwn || isIncoming)) {
      pushPopup("miss", target, isZh ? "仰攻未命中" : "MISS", "#e8e5de");
    } else if (type === "level" && target === w.player) {
      const lv = typeof extra.amount === "number" ? extra.amount : target.level;
      pushPopup("gold", target, isZh ? `等级 ${lv}` : `Lv.${lv}`, "#ffdd79");
    } else if (type === "death" && isOwn && target && tgtVisible && !isHero(target) && !isBuilding(target)) {
      const denied = Boolean(extra.denied);
      const amt = typeof extra.amount === "number" ? extra.amount : 0;
      const text = denied
        ? isZh
          ? "反补"
          : "DENY"
        : target.type === "ward"
          ? isZh
            ? `排眼 +${amt}`
            : `WARD +${amt}`
          : `+${amt}G`;
      pushPopup(denied ? "deny" : "gold", target, text, "#ffd356");
    }

    // 3. Spatial Audio Events (carrying full hero, team, item & objective metadata!)
    const pushAudio = (kind: AudioEventKind, intensity: number): void => {
      w.audioEvents.push({
        id: w.nextEventId++,
        kind,
        x,
        z,
        own: isOwn,
        incoming: isIncoming,
        intensity,
        heroIndex: isHero(source) ? source.role : null,
        sourceKind: source.type,
        ...(target ? { targetKind: target.type, victimTeam: teamIdxToId(target.team) } : {}),
        killerTeam: teamIdxToId(source.team),
        ...(typeof extra.kind === "string" ? { itemEffectKey: extra.kind } : {}),
        ...(typeof extra.slot === "number" ? { slotIndex: extra.slot } : {}),
        ...(typeof extra.duration === "number" ? { durationSec: extra.duration } : {}),
        ...(typeof extra.amount === "number" ? { amount: extra.amount } : {}),
        ...(typeof extra.crit === "boolean" ? { isCrit: extra.crit } : {}),
        ...(typeof extra.absorbed === "number" ? { absorbed: extra.absorbed } : {}),
        ...(typeof extra.streak === "number" ? { streak: extra.streak } : {}),
        ...(typeof extra.shutdown === "boolean" ? { isShutdown: extra.shutdown } : {}),
        rawType: type,
      });
      if (w.audioEvents.length > 160) w.audioEvents.splice(0, 60);
    };

    if (audioVisible) {
      if (type === "attack") {
        pushAudio(source.range > 4 ? "attack_ranged" : "attack_melee", isOwn ? 0.96 : isHero(source) ? 0.59 : 0.25);
      } else if (type === "hit") {
        pushAudio(extra.crit ? "crit" : "hit", isOwn || isIncoming ? 0.96 : isHero(source) ? 0.58 : 0.25);
      } else if (type === "cast") {
        pushAudio(extra.slot === 3 ? "ult_cast" : "skill_cast", isOwn ? 1.0 : 0.65);
      } else if (type === "echo" || type === "frostTrail" || type === "beam") {
        pushAudio("skill_cast", isOwn ? 0.9 : 0.58);
      } else if (type === "item" || type === "parry") {
        pushAudio("item_use", isOwn ? 0.95 : 0.6);
      } else if (type === "slam") {
        pushAudio("ult_cast", 1.05);
      } else if (type === "heal" && isIncoming) {
        pushAudio("heal", 0.72);
      } else if (type === "level" && isIncoming) {
        pushAudio("level_up", 1.0);
      } else if (type === "buy" && isOwn) {
        pushAudio("buy_item", 0.9);
      } else if (type === "recall" && isOwn) {
        pushAudio("recall", 0.85);
      } else if (type === "ward" && isOwn) {
        pushAudio("ward_place", 0.85);
      } else if (type === "rune" && isOwn) {
        pushAudio("rune_pickup", 0.95);
      } else if (type === "kill") {
        pushAudio(extra.shutdown ? "shutdown" : "kill", 1.0);
      } else if (type === "death" && isOwn && target && !isHero(target) && !isBuilding(target) && !extra.denied) {
        pushAudio("gold_coin", 0.82);
      } else if (type === "death" && target && isBuilding(target)) {
        if (target.type === "core") {
          pushAudio(target.team === w.player.team ? "defeat" : "victory", 1.15);
        } else {
          pushAudio("tower_fall", 1.1);
        }
      } else if (type === "awakening") {
        pushAudio("boss_awaken", 1.0);
      } else if (type === "bossDown") {
        pushAudio("boss_slain", 1.1);
      }
    }

    // 4. Kill Feed & Objective Announcements (strictly bilingual zh-CN / en!)
    if (type === "kill" && target) {
      const kName = this.unitNamePair(source);
      const vName = this.unitNamePair(target);
      const bounty = typeof extra.amount === "number" ? extra.amount : 0;
      const streak = typeof extra.streak === "number" ? extra.streak : 0;
      const shutdown = Boolean(extra.shutdown);
      w.killFeed.push({
        id: w.nextEventId++,
        time: w.time,
        killerNameZh: kName.zh,
        killerNameEn: kName.en,
        killerTeam: teamIdxToId(source.team),
        killerHeroIndex: isHero(source) ? source.role : null,
        victimNameZh: vName.zh,
        victimNameEn: vName.en,
        victimTeam: teamIdxToId(target.team),
        victimHeroIndex: isHero(target) ? target.role : null,
        bountyGold: bounty,
        streak,
        isShutdown: shutdown,
        isObjective: false,
        summaryZh: shutdown
          ? `${kName.zh} 终结了 ${vName.zh}（+${bounty} 金）`
          : `${kName.zh} 击败了 ${vName.zh}`,
        summaryEn: shutdown
          ? `${kName.en} shut down ${vName.en} (+${bounty}g)`
          : `${kName.en} slew ${vName.en}`,
      });
      if (w.killFeed.length > 24) w.killFeed.shift();
    } else if (type === "bossDown" && target) {
      const kName = this.unitNamePair(source);
      const teamZh = source.team === 0 ? "秩序圣殿" : "烈焰军团";
      const teamEn = source.team === 0 ? "Order Spire" : "Crimson Citadel";
      w.killFeed.push({
        id: w.nextEventId++,
        time: w.time,
        killerNameZh: kName.zh,
        killerNameEn: kName.en,
        killerTeam: teamIdxToId(source.team),
        killerHeroIndex: isHero(source) ? source.role : null,
        victimNameZh: "秘法古龙",
        victimNameEn: "Arcane Elder Wyrm",
        victimTeam: "neutral",
        victimHeroIndex: null,
        bountyGold: NEUTRAL_CREEPS[3]!.bountyGold,
        streak: 0,
        isShutdown: false,
        isObjective: true,
        summaryZh: `${teamZh} 击杀了秘法古龙！`,
        summaryEn: `${teamEn} slew the Arcane Elder Wyrm!`,
      });
      if (w.killFeed.length > 24) w.killFeed.shift();
    } else if (type === "death" && target && isBuilding(target)) {
      const kName = this.unitNamePair(source);
      const vName = this.unitNamePair(target);
      w.killFeed.push({
        id: w.nextEventId++,
        time: w.time,
        killerNameZh: kName.zh,
        killerNameEn: kName.en,
        killerTeam: teamIdxToId(source.team),
        killerHeroIndex: isHero(source) ? source.role : null,
        victimNameZh: vName.zh,
        victimNameEn: vName.en,
        victimTeam: teamIdxToId(target.team),
        victimHeroIndex: null,
        bountyGold: target.type === "tower" ? 180 : 0,
        streak: 0,
        isShutdown: false,
        isObjective: true,
        summaryZh: `${kName.zh} 摧毁了${vName.zh}`,
        summaryEn: `${kName.en} destroyed ${vName.en}`,
      });
      if (w.killFeed.length > 24) w.killFeed.shift();
    }
  }

  // -------------------------------------------------------------------------
  // Public Control & ISimEngine API
  // -------------------------------------------------------------------------

  setMoveVector(vx: number, vz: number): void {
    const w = this.world;
    const player = w.player;
    if (player.dead || w.winner !== null) return;
    const fx = Number.isFinite(vx) ? vx : 0;
    const fz = Number.isFinite(vz) ? vz : 0;
    if (Math.hypot(fx, fz) < 1e-4) {
      this.clearMoveVector();
      return;
    }
    w.joyVx = fx;
    w.joyVz = fz;
    w.joyActive = true;
    w.hold = false;
    w.order = null;
    player.recall = 0;
    player.nav = null;
  }

  clearMoveVector(): void {
    const w = this.world;
    w.joyVx = 0;
    w.joyVz = 0;
    w.joyActive = false;
    w.player.speed = 0;
  }

  issueMoveTo(x: number, z: number, attackMove = false): SimActionResult {
    const w = this.world;
    if (w.player.dead || w.winner !== null || !Number.isFinite(x + z)) {
      return { ok: false, reasonZh: "当前无法移动", reasonEn: "Cannot move right now" };
    }
    const safe = snapSafePoint(w.nav, x, z);
    w.joyActive = false;
    w.joyVx = 0;
    w.joyVz = 0;
    w.hold = false;
    w.order = {
      kind: attackMove ? "advance" : "move",
      x: safe.x,
      z: safe.z,
    };
    w.player.recall = 0;
    w.player.nav = null;
    return { ok: true };
  }

  issueBasicAttack(filter: TargetLockMode, targetEntityId?: number): SimActionResult {
    const w = this.world;
    const player = w.player;
    if (w.winner !== null) return { ok: false, reasonZh: "对局已结束", reasonEn: "Match ended" };
    if (player.dead) return { ok: false, reasonZh: "阵亡期间无法攻击", reasonEn: "Cannot attack while dead" };
    if (player.stun > 0) return { ok: false, reasonZh: "眩晕中", reasonEn: "Stunned" };
    if (player.challenged > 0) return { ok: false, reasonZh: "嘲讽中", reasonEn: "Taunted" };

    // Explicit target click/tap: strict validation, preserves existing lock on failure!
    const target = findBasicAttackTarget(
      w,
      player,
      filter,
      w.targetPriority,
      targetEntityId,
      this.cb.visible,
    );
    if (!target) {
      return { ok: false, reasonZh: "没有符合条件的可见目标", reasonEn: "No valid target in range" };
    }

    w.hold = false;
    player.recall = 0;
    player.target = target;
    w.order = {
      kind: "focus",
      x: target.x,
      z: target.z,
      target,
    };

    if (inAttackRange(player, target)) {
      launchBasicAttack(w, player, target, this.cb);
    }
    return { ok: true };
  }

  castSkill(slot: SkillSlotIndex, aim: SkillAimPayload): SimActionResult {
    return executeHeroSkill(this.world, this.world.player, slot, aim, this.cb);
  }

  castUtility(kind: UtilityKind, aim?: SkillAimPayload): SimActionResult {
    return executeUtility(this.world, this.world.player, kind, aim, this.cb);
  }

  useActiveItem(invSlot: number, aim?: SkillAimPayload): SimActionResult {
    const w = this.world;
    const p = w.player;
    const itemIdx = p.items[invSlot];
    const active = itemIdx !== undefined ? ITEMS[itemIdx]?.active : undefined;
    let tx = aim?.targetX;
    let tz = aim?.targetZ;
    if (active?.range && (tx === undefined || tz === undefined || !Number.isFinite(tx + tz))) {
      // Smart target fallback for active items like shock/freeze/meteor/execute/blink
      const enemy = findBasicAttackTarget(w, p, "auto", w.targetPriority, undefined, this.cb.visible);
      if (enemy && dist2(p, enemy) <= active.range) {
        tx = enemy.x;
        tz = enemy.z;
      } else {
        const d = active.range * 0.72;
        tx = p.x + Math.sin(p.angle) * d;
        tz = p.z + Math.cos(p.angle) * d;
      }
    }
    return useHeroActiveItem(w, p, invSlot, tx, tz, this.cb);
  }

  buyItem(itemId: string): SimActionResult {
    return buyHeroItem(this.world, this.world.player, itemId, this.cb);
  }

  sellItem(invSlot: number): SimActionResult {
    return sellHeroItem(this.world, this.world.player, invSlot);
  }

  undoLastPurchase(): SimActionResult {
    return undoHeroPurchase(this.world, this.world.player);
  }

  buyWard(wardKind: "ward_obs" | "ward_sentry"): SimActionResult {
    return buyHeroWard(this.world, this.world.player, wardKind === "ward_sentry" ? 1 : 0, this.cb);
  }

  reorderItem(fromSlot: number, toSlot: number): SimActionResult {
    const p = this.world.player;
    if (
      this.world.winner !== null ||
      !Number.isInteger(fromSlot) ||
      !Number.isInteger(toSlot) ||
      p.items[fromSlot] === undefined ||
      toSlot < 0 ||
      toSlot >= 6 ||
      fromSlot === toSlot
    ) {
      return { ok: false, reasonZh: "装备栏位无效", reasonEn: "Invalid inventory slot" };
    }
    if (toSlot >= p.items.length) {
      const moved = p.items.splice(fromSlot, 1)[0]!;
      p.items.push(moved);
    } else {
      const tmp = p.items[fromSlot]!;
      p.items[fromSlot] = p.items[toSlot]!;
      p.items[toSlot] = tmp;
    }
    p.revision += 1;
    p.undo = null;
    return { ok: true };
  }

  levelUpSkill(slot: SkillSlotIndex | 4): SimActionResult {
    return levelUpHeroSkill(this.world, this.world.player, slot);
  }

  selectBuild(buildIndex: 0 | 1): SimActionResult {
    if (this.world.winner !== null) {
      return { ok: false, reasonZh: "对局已结束", reasonEn: "Match ended" };
    }
    this.world.player.path = buildIndex;
    return { ok: true };
  }

  selectTalent(tierIndex: 0 | 1 | 2 | 3, choiceIndex: 0 | 1): SimActionResult {
    return selectHeroTalent(this.world, this.world.player, tierIndex, choiceIndex);
  }

  buyback(): SimActionResult {
    return executeHeroBuyback(this.world, this.world.player, this.cb);
  }

  stop(): SimActionResult {
    const w = this.world;
    w.hold = true;
    w.order = null;
    w.joyActive = false;
    w.joyVx = 0;
    w.joyVz = 0;
    w.player.speed = 0;
    w.player.recall = 0;
    w.player.target = null;
    return { ok: true };
  }

  marchLane(): SimActionResult {
    const w = this.world;
    const p = w.player;
    if (p.dead || w.auto || w.winner !== null) {
      return { ok: false, reasonZh: "当前无法推线", reasonEn: "Cannot march lane" };
    }
    const laneLen = LANE_PATHS[p.lane]!.totalLength;
    const proj = projectOntoLane(p.lane, p);
    if (proj >= laneLen * 0.52) {
      return { ok: false, reasonZh: "已到达河道前线", reasonEn: "Already at river frontline" };
    }
    const pt = sampleLanePoint(p.lane, "azure", Math.min(proj + 6, laneLen * 0.52), 0);
    w.joyActive = false;
    w.hold = false;
    p.recall = 0;
    p.nav = null;
    w.order = { kind: "advance", x: pt.x, z: pt.z, march: p.lane };
    return { ok: true };
  }

  setAutoPlay(enabled: boolean): void {
    const w = this.world;
    w.auto = Boolean(enabled);
    const p = w.player;
    p.turnAt = 0;
    p.target = null;
    p.goal = null;
    p.mission = null;
    p.retreat = false;
    w.hold = false;
    w.order = null;
    w.joyActive = false;
    if (w.auto) {
      autoLearnSkillsAndTalents(w, p, true);
    }
  }

  setAutoLearn(enabled: boolean): void {
    const p = this.world.player;
    p.autolearn = Boolean(enabled);
    if (p.autolearn) {
      autoLearnSkillsAndTalents(this.world, p, false);
    }
  }

  setTargetLockMode(mode: TargetLockMode): void {
    this.world.targetLockMode = mode;
  }

  setTargetPriority(strategy: TargetPriorityStrategy): void {
    this.world.targetPriority = strategy;
  }

  setInspectedUnit(unitId: number | null): void {
    this.world.inspectedUnitId = unitId;
  }

  setLocale(locale: Locale): void {
    this.world.locale = locale;
  }

  resolvePlayerSmartAim(slot: SkillSlotIndex): SkillAimPayload {
    return resolveSmartAim(this.world, this.world.player, slot, this.cb.visible);
  }

  getQuickBuySuggestions(limit = 2): QuickBuySuggestion[] {
    return getHeroQuickBuySuggestions(this.world, this.world.player, limit);
  }

  private refreshFogGrids(force = false): void {
    const w = this.world;
    if (
      !force &&
      !w.fogDirty &&
      w.fogLastComputedTime >= 0 &&
      Math.abs(w.time - w.fogLastComputedTime) < 0.1
    ) {
      return;
    }
    const visionList: VisionUnitLike[] = [];
    for (let i = 0; i < w.units.length; i++) {
      const u = w.units[i]!;
      if (u.dead || u.team !== 0) continue;
      visionList.push({
        id: u.id,
        kind: u.type,
        team: "azure",
        x: u.x,
        z: u.z,
        visionRadius: u.vision,
        effectiveVisionRadius: u.vision,
        elevationTier: sampleElevationTier(u.x, u.z),
        dead: false,
        invisible: u.veil > 0,
        ...(u.type === "ward" ? { wardKind: u.kind === 1 ? "ward_sentry" : "ward_obs" } : {}),
      });
    }
    computeFogGrid(w.treeGrid, visionList, "azure", w.dusk, w.fogBuffer, w.exploredBuffer);
    w.fogLastComputedTime = w.time;
    w.lastExploredSampleTime = w.time;
    w.fogDirty = false;
  }

  getFogOfWarGrid(force = true): Uint8Array {
    this.refreshFogGrids(force);
    return this.world.fogBuffer;
  }

  getExploredFogGrid(): Uint8Array {
    this.refreshFogGrids(false);
    return this.world.exploredBuffer;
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

  consumeEvents(): {
    readonly vfx: readonly VfxEvent[];
    readonly popups: readonly DamagePopupEvent[];
    readonly audio: readonly AudioEvent[];
  } {
    const w = this.world;
    const vfx = w.vfxEvents.splice(0, w.vfxEvents.length);
    const popups = w.damagePopups.splice(0, w.damagePopups.length);
    const audio = w.audioEvents.splice(0, w.audioEvents.length);
    return { vfx, popups, audio };
  }

  // -------------------------------------------------------------------------
  // Snapshot Serialization (`HudSnapshot` & `RenderSnapshot`)
  // -------------------------------------------------------------------------

  private toUnitEntityBase(u: SimUnit): UnitEntity {
    const w = this.world;
    const atkDur = Math.min(0.48, u.period * 0.87);
    const atkProg = (w.time - u.shotAt) / (atkDur || 0.4);
    const castProg = (w.time - u.castAt) / 0.55;
    const hitFlash = clamp(1 - (w.time - u.hitAt) * 6, 0, 1);
    const deathProgress = u.dead ? clamp((w.time - u.deadAt) / 0.85, 0, 1) : 0;

    return {
      id: u.id,
      kind: u.type,
      team: teamIdxToId(u.team),
      x: u.x,
      y: Math.max(0, sampleGroundHeight(u.x, u.z)),
      z: u.z,
      yaw: u.angle,
      hp: u.hp,
      maxHp: u.maxHp,
      shield: u.shield,
      damage: u.damage,
      armor: u.armor,
      range: u.range,
      moveSpeed: effectiveMoveSpeed(u),
      currentSpeed: u.speed,
      bodyRadius: u.body,
      visionRadius: u.vision,
      dead: u.dead,
      visibleToPlayer: this.visible(u, 0),
      elevationTier: sampleElevationTier(u.x, u.z),
      stunned: u.stun > 0,
      slowed: u.slow > 0,
      silenced: u.silence > 0,
      rooted: u.rooted > 0,
      taunted: u.challenged > 0,
      invisible: u.veil > 0,
      ccImmune: u.immune > 0,
      attackAnimProgress: atkProg >= 0 && atkProg <= 1 ? atkProg : -1,
      castAnimProgress: castProg >= 0 && castProg <= 1 ? castProg : -1,
      castAnimSlot: u.castSlot,
      hitFlash,
      deathProgress,
    };
  }

  private toHeroEntity(h: SimUnit): HeroEntity {
    const w = this.world;
    const def = HEROES[h.role] ?? HEROES[0]!;
    const itemIds = h.items.map((idx) => ITEMS[idx]?.id ?? "");
    const itemCooldowns = h.items.map((idx) => {
      const act = ITEMS[idx]?.active;
      return act ? (h.gearCD[act.activeEffectKey] ?? 0) : 0;
    });
    const playerFocusId =
      h === w.player && !w.auto
        ? w.order?.kind === "focus" && isAlive(w.order.target)
          ? w.order.target.id
          : null
        : isAlive(h.target)
          ? h.target.id
          : null;

    return {
      ...this.toUnitEntityBase(h),
      kind: "hero",
      heroId: def.id,
      heroIndex: h.role,
      isPlayer: h.isPlayer,
      lane: h.lane,
      mp: h.mp,
      maxMp: h.maxMp,
      level: h.level,
      xp: h.xp,
      nextXp: h.nextXp,
      gold: h.gold,
      kills: h.kills,
      deaths: h.deaths,
      assists: h.assists,
      cs: h.cs,
      denies: h.denies,
      streak: h.streak,
      respawnRemainingSec: h.dead ? Math.max(0, h.respawn) : 0,
      buybackCooldownSec: h.buyback,
      buybackCost: getHeroBuybackCost(h),
      skillPoints: h.points,
      trainingPoints: h.training,
      skillRanks: [h.ranks[0], h.ranks[1], h.ranks[2], h.ranks[3]],
      skillCooldowns: [h.cd[0], h.cd[1], h.cd[2], h.cd[3]],
      buildIndex: h.path,
      talents: [h.talents[0], h.talents[1], h.talents[2], h.talents[3]],
      itemIds,
      itemCooldowns,
      wardCharges: [h.wards[0], h.wards[1]],
      recallRemainingSec: h.recall,
      hasRebirth: h.rebirth > 0,
      hasBossSiegeBuff: h.tide > 0,
      hasTimeAnchor: Boolean(h.anchor),
      timeAnchorPos: h.anchor ? { x: h.anchor.x, z: h.anchor.z } : null,
      timeAnchorRemainingSec: h.anchor ? Math.max(0, h.anchor.until - w.time) : 0,
      hasInkMark: h.ink > 0,
      hasTimeTrail: Boolean(h.trail),
      timeTrailPos: h.trail ? { x: h.trail.x, z: h.trail.z } : null,
      utilityCooldowns: { ...h.utilityCd },
      targetId: playerFocusId,
      aiStateLabel: h.thinking,
    };
  }

  private toTowerEntity(t: SimUnit): TowerEntity {
    const w = this.world;
    const enemyTeam = (1 - t.team) as 0 | 1;
    const escorted = isEscortedByMinions(w, enemyTeam, t);
    const siege = computeSiegeFactor(w, t);
    return {
      ...this.toUnitEntityBase(t),
      kind: "tower",
      lane: t.lane,
      tier: (t.tier || 1) as TowerTier,
      protectedByOuter: t.protected,
      escortedByEnemyMinions: escorted,
      siegeReductionPct: Math.max(0, Math.round((1 - siege) * 100)),
      targetId: isAlive(t.target) ? t.target.id : null,
    };
  }

  private toCoreEntity(c: SimUnit): CoreEntity {
    return {
      ...this.toUnitEntityBase(c),
      kind: "core",
      protectedByTowers: c.protected,
      targetId: isAlive(c.target) ? c.target.id : null,
    };
  }

  private toRuneEntity(r: RuneState): RuneEntity {
    const w = this.world;
    const visibleToPlayer = w.units.some(
      (u) => !u.dead && u.team === 0 && canUnitSeePoint(w.nav, u, r),
    );
    return {
      id: r.id,
      kind: r.kind,
      nameZh: r.nameZh,
      nameEn: r.nameEn,
      color: r.color,
      x: r.x,
      y: Math.max(0, sampleGroundHeight(r.x, r.z)),
      z: r.z,
      active: r.active,
      readyInSec: r.active ? 0 : Math.max(0, r.readyAt - w.time),
      visibleToPlayer,
    };
  }

  getHudSnapshot(): HudSnapshot {
    const w = this.world;
    const heroes = w.heroes.map((h) => this.toHeroEntity(h));
    const player = heroes.find((h) => h.isPlayer) ?? heroes[0]!;
    const towers = w.towers.map((t) => this.toTowerEntity(t));
    const cores: [CoreEntity, CoreEntity] = [
      this.toCoreEntity(w.cores[0]),
      this.toCoreEntity(w.cores[1]),
    ];
    const runes = w.runes.map((r) => this.toRuneEntity(r));
    const bossAlive = isAlive(w.boss);
    const bossRespawnInSec = bossAlive ? 0 : Math.max(0, w.pit.spawnAt - w.time);
    const undo = w.player.undo;
    const canUndoPurchase = Boolean(
      w.winner === null &&
        undo &&
        w.time - undo.time <= 12 &&
        undo.revision === w.player.revision,
    );
    const inspectedRaw =
      w.inspectedUnitId !== null ? w.byId.get(w.inspectedUnitId) ?? null : null;
    const inspectedUnit =
      inspectedRaw && !inspectedRaw.dead && this.visible(inspectedRaw, 0)
        ? this.toUnitEntityBase(inspectedRaw)
        : null;

    return {
      timeSec: w.time,
      phaseSec: w.time / w.mode.pace,
      duskFactor: w.dusk,
      winner: w.winner === null ? null : teamIdxToTeamId(w.winner),
      scores: [w.scores[0], w.scores[1]],
      autoPlay: w.auto,
      autoLearn: w.player.autolearn,
      targetLockMode: w.targetLockMode,
      targetPriority: w.targetPriority,
      paceId: w.mode.id,
      difficultyId: w.difficulty.id,
      player,
      heroes,
      towers,
      cores,
      runes,
      bossAlive,
      bossRespawnInSec,
      canUndoPurchase,
      killFeed: [...w.killFeed],
      inspectedUnit,
    };
  }

  getRenderSnapshot(): RenderSnapshot {
    const w = this.world;
    const heroes = w.heroes.map((h) => this.toHeroEntity(h));
    const towers = w.towers.map((t) => this.toTowerEntity(t));
    const cores: [CoreEntity, CoreEntity] = [
      this.toCoreEntity(w.cores[0]),
      this.toCoreEntity(w.cores[1]),
    ];
    const minions: MinionEntity[] = [];
    const neutrals: NeutralEntity[] = [];
    const wards: WardEntity[] = [];

    for (let i = 0; i < w.units.length; i++) {
      const u = w.units[i]!;
      // Retain dead non-hero/non-building units up to 1.2s so renderer plays death fall-over & sink!
      if (u.dead && !isHero(u) && !isBuilding(u) && w.time - u.deadAt > 1.2) continue;

      if (u.type === "creep" || u.type === "ranged" || u.type === "turret" || u.type === "guardian") {
        minions.push({
          ...this.toUnitEntityBase(u),
          kind: u.type,
          lane: u.lane,
          ownerId: u.owner ? u.owner.id : null,
          expiresInSec: Number.isFinite(u.expires) ? Math.max(0, u.expires - w.time) : null,
        });
      } else if (u.type === "beast") {
        neutrals.push({
          ...this.toUnitEntityBase(u),
          kind: "beast",
          neutralKind: u.kind as NeutralKindIndex,
          campId: u.camp ? u.camp.id : -1,
          isBoss: u.boss,
        });
      } else if (u.type === "ward" && !u.dead) {
        wards.push({
          ...this.toUnitEntityBase(u),
          kind: "ward",
          wardKind: u.kind === 1 ? "ward_sentry" : "ward_obs",
          ownerId: u.owner ? u.owner.id : 0,
          expiresInSec: Math.max(0, u.expires - w.time),
          trueSightRadius: u.kind === 1 ? 10 : 0,
        });
      }
    }

    const camps: CampOverlayInfo[] = w.camps.map((c) => ({
      id: c.id,
      x: c.x,
      z: c.z,
      stacks: c.stacks,
      spawnInSec: Math.max(0, c.spawnAt - w.time),
      visible: w.units.some((u) => !u.dead && u.team === 0 && canUnitSeePoint(w.nav, u, c)),
    }));
    const bossAlive = isAlive(w.boss);
    this.refreshFogGrids(false);

    return {
      timeSec: w.time,
      duskFactor: w.dusk,
      winner: w.winner === null ? null : teamIdxToTeamId(w.winner),
      playerId: w.player.id,
      heroes,
      minions,
      towers,
      cores,
      neutrals,
      wards,
      runes: w.runes.map((r) => this.toRuneEntity(r)),
      projectiles: [],
      zones: [...w.zones],
      vfxEvents: [],
      damagePopups: [],
      audioEvents: [],
      camps,
      bossAlive,
      bossRespawnInSec: bossAlive ? 0 : Math.max(0, w.pit.spawnAt - w.time),
      playerRuneLockSec: w.player.runeLock,
      inspectedUnitId: w.inspectedUnitId,
      orderTargetId:
        w.order?.kind === "focus" && isAlive(w.order.target) ? w.order.target.id : null,
      fogGrid: w.fogBuffer,
      exploredGrid: w.exploredBuffer,
    };
  }
}

export function createRunespireSim(
  options?: MatchInitOptions,
  topology: MapTopology = MAP_TOPOLOGY,
): RunespireSimEngine {
  return new RunespireSimEngine(options, topology);
}
