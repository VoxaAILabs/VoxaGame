/**
 * Runespire Vale (圣符峡谷) — Internal Mutable Simulation State & Event Helpers
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import type {
  AiDifficulty,
  AudioEvent,
  AudioEventKind,
  DamagePopupEvent,
  DamagePopupKind,
  ElevationTier,
  FactionId,
  HeroDef,
  ItemActiveEffectKey,
  KillFeedEvent,
  LaneId,
  MapTopology,
  NeutralKindIndex,
  PacePreset,
  RuneKind,
  TargetLockMode,
  TargetPriorityStrategy,
  TeamId,
  TowerTier,
  UnitKind,
  UtilityKind,
  Vec2,
  VfxEvent,
  VfxEventKind,
} from "../types.ts";
import type { DynamicObstacleCircle, NavGrid } from "./nav.ts";
import type { SeededRng } from "./rng.ts";
import type { TreeSpatialGrid } from "./vision.ts";

export interface ShieldLayer {
  amount: number;
  remaining: number;
}

export interface InternalUnit {
  readonly id: number;
  readonly kind: UnitKind;
  readonly team: FactionId;
  x: number;
  y: number;
  z: number;
  yaw: number;
  hp: number;
  maxHp: number;
  shield: number;
  readonly shields: ShieldLayer[];
  damage: number;
  armor: number;
  range: number;
  moveSpeed: number;
  currentSpeed: number;
  readonly bodyRadius: number;
  readonly visionRadius: number;
  dead: boolean;
  visibleToPlayer: boolean;
  elevationTier: ElevationTier;

  // Combat & attack cadence
  basePeriod: number;
  attackWindupSec: number;
  projectileSpeed: number;
  attackLeft: number;
  attackAnim: number;
  attackAnimDur: number;
  castAnim: number;
  castAnimDur: number;
  castAnimSlot: number;
  hitFlash: number;
  deathProgress: number;

  // CC & status timers (seconds)
  stun: number;
  slow: number;
  silence: number;
  root: number;
  taunt: number;
  tauntTargetId: number | null;
  veil: number; // invisible timer
  ccImmune: number;

  // Buff & debuff timers
  wind: number; // Gale rune (+25% MS, +30% AS)
  fury: number; // Edge rune (+32% dmg)
  timeWarp: number; // Hourglass rune (-30% CD)
  hurry: number; // +28% MS
  banner: number; // March item buff (+15% MS, +bannerHaste AS)
  bannerHaste: number;
  frenzy: number; // +53% AS, +28% auto dmg, +28% lifesteal
  mirror: number; // Damage reflection duration
  thorns: number; // Reflection ratio
  parry: number; // Yan Feng W parry duration
  parryCounterDmg: number;
  tide: number; // Boss siege buff (55s)
  rebirth: number; // Boss killer rebirth buff (90s)
  feather: number; // Xi Wu W AS buff
  featherHaste: number;
  solar: number; // Xi Wu R buff
  solarBonusDmg: number;
  inkMark: number; // Shu Jian Q mark
  inkMarkSourceId: number | null;
  bleedTimer: number; // Yan Feng Q bleed status
  timeTrail: number; // Ci Heng Q snapback mark
  timeTrailX: number;
  timeTrailZ: number;

  // Derived combat modifiers (populated on heroes; 0 defaults on non-heroes)
  haste: number;
  lifesteal: number;
  power: number;
  resist: number;
  cdr: number;
  regen: number;
  focus: number;
  crit: number;
  pierce: number;
  renew: number;
  tenacity: number;

  // Combat history & aggro
  lastHitTime: number;
  lastHeroHitTime: number;
  readonly lastHits: Map<number, number>;
  aggroTargetId: number | null;
  aggroTimer: number;
  targetId: number | null;

  // Movement & navigation
  moveGoalX: number;
  moveGoalZ: number;
  hasMoveGoal: boolean;
  attackMove: boolean;
  path: Vec2[];
  pathIndex: number;
  pathRepathTimer: number;
  bypassObstacleId: number | null;
  bypassSide: number;
  bypassDirX: number;
  bypassDirZ: number;
}

export interface PurchaseUndoRecord {
  readonly itemId: string;
  readonly goldSpent: number;
  readonly prevItems: readonly string[];
  readonly boughtAt: number;
}

export interface InternalHero extends InternalUnit {
  readonly kind: "hero";
  readonly team: TeamId;
  readonly heroDef: HeroDef;
  readonly heroId: string;
  readonly heroIndex: number;
  readonly isPlayer: boolean;
  lane: LaneId;
  mp: number;
  maxMp: number;
  level: number;
  xp: number;
  nextXp: number;
  gold: number;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  denies: number;
  streak: number;
  respawnRemainingSec: number;
  rising: boolean;
  risingX: number;
  risingZ: number;
  buybackCooldownSec: number;
  skillPoints: number;
  trainingPoints: number;
  readonly skillRanks: [number, number, number, number];
  readonly skillCooldowns: [number, number, number, number];
  buildIndex: 0 | 1;
  readonly talents: [-1 | 0 | 1, -1 | 0 | 1, -1 | 0 | 1, -1 | 0 | 1];
  itemIds: string[];
  readonly gearCd: Partial<Record<ItemActiveEffectKey, number>>;
  readonly wardCharges: [number, number];
  recallRemainingSec: number;
  readonly utilityCooldowns: Record<UtilityKind, number>;

  // Hero-specific passive/skill trackers
  autoHitCount: number;
  empoweredShots: number; // Zhu Ling Build 1
  qResetIcd: number; // Mo Ying Build 0 (6s ICD)
  shuJianPassiveCd: number; // Shu Jian E (5s ICD)
  timeAnchorRemainingSec: number; // Ci Heng W
  timeAnchorX: number;
  timeAnchorZ: number;
  timeAnchorHp: number;
  timeAnchorMaxHeal: number;
  timeAnchorRecastLock: number;

  undoRecord: PurchaseUndoRecord | null;

  // Player continuous joystick & lane-march state
  joyVx: number;
  joyVz: number;
  joyActive: boolean;
  chaseTarget: boolean;
  moveGoalFromTargetLock: boolean;
  marchLaneActive: boolean;

  // AI state
  aiStateLabel: string;
  aiDecisionTimer: number;
  aiShopTimer: number;
  aiWardTimer: number;
  aiRetreating: boolean;
  aiMission:
    | "lane"
    | "defend_core"
    | "boss_raid"
    | "rune"
    | "group_push"
    | "assist_ally"
    | "push_lane"
    | "gank"
    | "farm_jungle"
    | "retreat";
  aiMissionX: number;
  aiMissionZ: number;
  aiMissionTargetId: number | null;
}

export interface InternalMinion extends InternalUnit {
  readonly kind: "creep" | "ranged" | "turret" | "guardian";
  readonly team: TeamId;
  readonly lane: LaneId;
  readonly ownerId: number | null;
  expiresInSec: number | null;
  laneArcDist: number;
  laneLateral: number;
}

export interface InternalTower extends InternalUnit {
  readonly kind: "tower";
  readonly team: TeamId;
  readonly defId: string;
  readonly lane: LaneId;
  readonly tier: TowerTier;
  readonly bountyGoldTeam: number;
  readonly bountyXpTeam: number;
}

export interface InternalCore extends InternalUnit {
  readonly kind: "core";
  readonly team: TeamId;
  readonly defId: string;
}

export interface InternalNeutral extends InternalUnit {
  readonly kind: "beast";
  readonly team: "neutral";
  readonly neutralKind: NeutralKindIndex;
  readonly campId: number;
  readonly isBoss: boolean;
  readonly homeX: number;
  readonly homeZ: number;
  readonly leashRadius: number;
  readonly bountyGold: number;
  readonly bountyXp: number;
  slamCooldown: number;
  slamWindup: number;
  leashing: boolean;
}

export interface InternalWard extends InternalUnit {
  readonly kind: "ward";
  readonly team: TeamId;
  readonly wardKind: "ward_obs" | "ward_sentry";
  readonly ownerId: number;
  expiresInSec: number;
  readonly trueSightRadius: number;
}

export interface InternalRune {
  readonly id: number;
  kind: RuneKind;
  nameZh: string;
  nameEn: string;
  color: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly pickupRadius: number;
  active: boolean;
  readyInSec: number;
  rotationIndex: number;
}

export interface InternalProjectile {
  readonly id: number;
  readonly sourceId: number;
  readonly targetId: number | null;
  readonly team: FactionId;
  readonly startX: number;
  readonly startZ: number;
  x: number;
  y: number;
  z: number;
  targetX: number;
  targetZ: number;
  elapsed: number;
  readonly duration: number;
  readonly colorHex: string;
  readonly radius: number;
  readonly isSpell: boolean;
  readonly onHit: (world: WorldState) => void;
}

export interface InternalZone {
  readonly id: number;
  readonly sourceId: number;
  readonly team: FactionId;
  readonly decalKey: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  remainingSec: number;
  readonly durationSec: number;
  readonly colorHex: string;
}

export interface DelayedEffect {
  readonly id: number;
  readonly triggerAt: number;
  readonly execute: (world: WorldState) => void;
}

export interface TeamMacroState {
  refreshTimer: number;
  defendCore: boolean;
  bossRaiderIds: number[];
  pushLane: LaneId;
}

export interface QuickBuySuggestion {
  readonly itemId: string;
  readonly nameZh: string;
  readonly effectiveCost: number;
  readonly affordable: boolean;
  readonly isComponentOf: string | null;
}

export interface WorldState {
  readonly topology: MapTopology;
  readonly nav: NavGrid;
  readonly treeGrid: TreeSpatialGrid;
  rng: SeededRng;
  pace: PacePreset;
  difficulty: AiDifficulty;

  time: number;
  phase: number;
  duskFactor: number;
  winner: TeamId | null;
  readonly scores: [number, number];
  autoPlay: boolean;
  autoLearn: boolean;
  targetLockMode: TargetLockMode;
  targetPriority: TargetPriorityStrategy;

  nextEntityId: number;
  nextEventId: number;
  playerId: number;
  inspectedUnitId: number | null;

  heroes: InternalHero[];
  minions: InternalMinion[];
  towers: InternalTower[];
  cores: [InternalCore, InternalCore];
  neutrals: InternalNeutral[];
  wards: InternalWard[];
  runes: [InternalRune, InternalRune];
  projectiles: InternalProjectile[];
  zones: InternalZone[];
  delayedEffects: DelayedEffect[];

  vfxEvents: VfxEvent[];
  damagePopups: DamagePopupEvent[];
  audioEvents: AudioEvent[];
  killFeed: KillFeedEvent[];

  waveCount: number;
  nextWaveTime: number;
  nextXpTickTime: number;
  nextCampTickTime: number;
  bossRespawnAt: number;
  bossAwakenedOnce: boolean;

  readonly teamMacro: Record<TeamId, TeamMacroState>;
  readonly fogBuffer: Uint8Array;
}

export function createBaseUnitFields(params: {
  id: number;
  kind: UnitKind;
  team: FactionId;
  x: number;
  y: number;
  z: number;
  elevationTier: ElevationTier;
  hp: number;
  damage: number;
  armor: number;
  range: number;
  moveSpeed: number;
  bodyRadius: number;
  visionRadius: number;
  basePeriod: number;
  attackWindupSec: number;
  projectileSpeed: number;
}): InternalUnit {
  return {
    id: params.id,
    kind: params.kind,
    team: params.team,
    x: params.x,
    y: params.y,
    z: params.z,
    yaw: params.team === "azure" ? Math.PI * 0.25 : -Math.PI * 0.75,
    hp: params.hp,
    maxHp: params.hp,
    shield: 0,
    shields: [],
    damage: params.damage,
    armor: params.armor,
    range: params.range,
    moveSpeed: params.moveSpeed,
    currentSpeed: 0,
    bodyRadius: params.bodyRadius,
    visionRadius: params.visionRadius,
    dead: false,
    visibleToPlayer: true,
    elevationTier: params.elevationTier,

    basePeriod: params.basePeriod,
    attackWindupSec: params.attackWindupSec,
    projectileSpeed: params.projectileSpeed,
    attackLeft: 0,
    attackAnim: -1,
    attackAnimDur: Math.max(0.25, params.basePeriod * 0.55),
    castAnim: -1,
    castAnimDur: 0.3,
    castAnimSlot: -1,
    hitFlash: 0,
    deathProgress: 0,

    stun: 0,
    slow: 0,
    silence: 0,
    root: 0,
    taunt: 0,
    tauntTargetId: null,
    veil: 0,
    ccImmune: 0,

    wind: 0,
    fury: 0,
    timeWarp: 0,
    hurry: 0,
    banner: 0,
    bannerHaste: 0,
    frenzy: 0,
    mirror: 0,
    thorns: 0,
    parry: 0,
    parryCounterDmg: 0,
    tide: 0,
    rebirth: 0,
    feather: 0,
    featherHaste: 0,
    solar: 0,
    solarBonusDmg: 0,
    inkMark: 0,
    inkMarkSourceId: null,
    bleedTimer: 0,
    timeTrail: 0,
    timeTrailX: params.x,
    timeTrailZ: params.z,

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

    lastHitTime: -999,
    lastHeroHitTime: -999,
    lastHits: new Map(),
    aggroTargetId: null,
    aggroTimer: 0,
    targetId: null,

    moveGoalX: params.x,
    moveGoalZ: params.z,
    hasMoveGoal: false,
    attackMove: false,
    path: [],
    pathIndex: 0,
    pathRepathTimer: 0,
    bypassObstacleId: null,
    bypassSide: 0,
    bypassDirX: 0,
    bypassDirZ: 0,
  };
}

export function isBuildingUnit(unit: InternalUnit): boolean {
  return unit.kind === "tower" || unit.kind === "core";
}

export function isMinionUnit(unit: InternalUnit): boolean {
  return unit.kind === "creep" || unit.kind === "ranged" || unit.kind === "guardian";
}

export function isEnemyTeam(a: FactionId, b: FactionId): boolean {
  return a !== b;
}

export function opposingTeam(team: TeamId): TeamId {
  return team === "azure" ? "vermilion" : "azure";
}

export function getAllUnits(world: WorldState): InternalUnit[] {
  const result: InternalUnit[] = [];
  for (let i = 0; i < world.heroes.length; i++) result.push(world.heroes[i]!);
  for (let i = 0; i < world.minions.length; i++) result.push(world.minions[i]!);
  for (let i = 0; i < world.towers.length; i++) result.push(world.towers[i]!);
  result.push(world.cores[0], world.cores[1]);
  for (let i = 0; i < world.neutrals.length; i++) result.push(world.neutrals[i]!);
  for (let i = 0; i < world.wards.length; i++) result.push(world.wards[i]!);
  return result;
}

export function findUnitById(world: WorldState, id: number | null | undefined): InternalUnit | null {
  if (id === null || id === undefined) return null;
  for (let i = 0; i < world.heroes.length; i++) {
    if (world.heroes[i]!.id === id) return world.heroes[i]!;
  }
  for (let i = 0; i < world.minions.length; i++) {
    if (world.minions[i]!.id === id) return world.minions[i]!;
  }
  for (let i = 0; i < world.towers.length; i++) {
    if (world.towers[i]!.id === id) return world.towers[i]!;
  }
  if (world.cores[0].id === id) return world.cores[0];
  if (world.cores[1].id === id) return world.cores[1];
  for (let i = 0; i < world.neutrals.length; i++) {
    if (world.neutrals[i]!.id === id) return world.neutrals[i]!;
  }
  for (let i = 0; i < world.wards.length; i++) {
    if (world.wards[i]!.id === id) return world.wards[i]!;
  }
  return null;
}

export function getPlayerHero(world: WorldState): InternalHero {
  for (let i = 0; i < world.heroes.length; i++) {
    if (world.heroes[i]!.id === world.playerId) return world.heroes[i]!;
  }
  return world.heroes[0]!;
}

export function getBuildingObstacles(world: WorldState): DynamicObstacleCircle[] {
  const out: DynamicObstacleCircle[] = [];
  for (let i = 0; i < world.towers.length; i++) {
    const t = world.towers[i]!;
    out.push({ id: t.id, x: t.x, z: t.z, radius: t.bodyRadius, alive: !t.dead });
  }
  out.push(
    { id: world.cores[0].id, x: world.cores[0].x, z: world.cores[0].z, radius: world.cores[0].bodyRadius, alive: !world.cores[0].dead },
    { id: world.cores[1].id, x: world.cores[1].x, z: world.cores[1].z, radius: world.cores[1].bodyRadius, alive: !world.cores[1].dead },
  );
  return out;
}

export function syncUnitTerrain(world: WorldState, unit: InternalUnit): void {
  unit.y = world.topology.sampleGroundHeight(unit.x, unit.z);
  unit.elevationTier = world.topology.sampleElevationTier(unit.x, unit.z);
}

export function scheduleDelayedEffect(
  world: WorldState,
  delaySec: number,
  execute: (w: WorldState) => void,
): void {
  world.delayedEffects.push({
    id: world.nextEventId++,
    triggerAt: world.time + Math.max(0, delaySec),
    execute,
  });
}

export function addZoneEffect(
  world: WorldState,
  params: {
    sourceId: number;
    team: FactionId;
    decalKey: string;
    x: number;
    z: number;
    radius: number;
    durationSec: number;
    colorHex: string;
  },
): void {
  world.zones.push({
    id: world.nextEventId++,
    sourceId: params.sourceId,
    team: params.team,
    decalKey: params.decalKey,
    x: params.x,
    y: world.topology.sampleGroundHeight(params.x, params.z),
    z: params.z,
    radius: params.radius,
    remainingSec: params.durationSec,
    durationSec: params.durationSec,
    colorHex: params.colorHex,
  });
}

export function emitVfx(
  world: WorldState,
  params: {
    kind: VfxEventKind;
    sourceId: number;
    targetId?: number | null;
    team: FactionId;
    heroIndex?: number | null;
    x: number;
    z: number;
    fromX?: number;
    fromZ?: number;
    radius?: number;
    durationSec?: number;
    colorHex: string;
    slotIndex?: number;
    isLine?: boolean;
    isJump?: boolean;
    isCrit?: boolean;
    itemEffectKey?: ItemActiveEffectKey;
  },
): void {
  world.vfxEvents.push({
    id: world.nextEventId++,
    kind: params.kind,
    time: world.time,
    sourceId: params.sourceId,
    targetId: params.targetId ?? null,
    team: params.team,
    heroIndex: params.heroIndex ?? null,
    x: params.x,
    z: params.z,
    fromX: params.fromX ?? params.x,
    fromZ: params.fromZ ?? params.z,
    radius: params.radius ?? 1,
    durationSec: params.durationSec ?? 0.35,
    colorHex: params.colorHex,
    ...(params.slotIndex !== undefined ? { slotIndex: params.slotIndex } : {}),
    ...(params.isLine !== undefined ? { isLine: params.isLine } : {}),
    ...(params.isJump !== undefined ? { isJump: params.isJump } : {}),
    ...(params.isCrit !== undefined ? { isCrit: params.isCrit } : {}),
    ...(params.itemEffectKey !== undefined ? { itemEffectKey: params.itemEffectKey } : {}),
  });
}

export function emitPopup(
  world: WorldState,
  params: {
    kind: DamagePopupKind;
    x: number;
    y: number;
    z: number;
    text: string;
    colorHex: string;
  },
): void {
  world.damagePopups.push({
    id: world.nextEventId++,
    kind: params.kind,
    x: params.x,
    y: params.y + 1.6,
    z: params.z,
    text: params.text,
    colorHex: params.colorHex,
    createdAt: world.time,
  });
}

export function emitAudio(
  world: WorldState,
  params: {
    kind: AudioEventKind;
    x: number;
    z: number;
    own?: boolean;
    incoming?: boolean;
    intensity?: number;
  },
): void {
  world.audioEvents.push({
    id: world.nextEventId++,
    kind: params.kind,
    x: params.x,
    z: params.z,
    own: params.own ?? false,
    incoming: params.incoming ?? false,
    intensity: params.intensity ?? 1,
  });
}

export function emitKillFeed(
  world: WorldState,
  params: {
    killerNameZh: string;
    killerNameEn?: string;
    killerTeam: FactionId;
    killerHeroIndex: number | null;
    victimNameZh: string;
    victimNameEn?: string;
    victimTeam: FactionId;
    victimHeroIndex: number | null;
    bountyGold: number;
    streak: number;
    isShutdown: boolean;
    isObjective: boolean;
    summaryZh: string;
    summaryEn?: string;
  },
): void {
  world.killFeed.push({
    id: world.nextEventId++,
    time: world.time,
    ...params,
  });
  if (world.killFeed.length > 24) {
    world.killFeed.splice(0, world.killFeed.length - 24);
  }
}

export function getUnitDisplayNameZh(unit: InternalUnit): string {
  if (unit.kind === "hero") return (unit as InternalHero).heroDef.nameZh;
  if (unit.kind === "tower") {
    const t = unit as InternalTower;
    const teamZh = t.team === "azure" ? "秩序" : "烈焰";
    const laneZh = t.lane === 0 ? "上路" : t.lane === 1 ? "中路" : "下路";
    return `${teamZh}${laneZh}${t.tier === 1 ? "外塔" : "内塔"}`;
  }
  if (unit.kind === "core") {
    return unit.team === "azure" ? "秩序圣符核心" : "烈焰圣符核心";
  }
  if (unit.kind === "beast") {
    const n = unit as InternalNeutral;
    return n.isBoss ? "秘法古龙" : "峡谷野怪";
  }
  if (unit.kind === "turret") return "圣符箭塔";
  if (unit.kind === "guardian") return "古树守卫";
  if (unit.kind === "ward") return "视野晶灯";
  return unit.team === "azure" ? "秩序小兵" : "烈焰小兵";
}

export function getUnitDisplayNameEn(unit: InternalUnit): string {
  if (unit.kind === "hero") return (unit as InternalHero).heroDef.nameEn;
  if (unit.kind === "tower") {
    const t = unit as InternalTower;
    const teamEn = t.team === "azure" ? "Order" : "Crimson";
    const laneEn = t.lane === 0 ? "Top" : t.lane === 1 ? "Mid" : "Bot";
    return `${teamEn} ${laneEn} ${t.tier === 1 ? "Outer" : "Inner"} Tower`;
  }
  if (unit.kind === "core") {
    return unit.team === "azure" ? "Order Runespire Core" : "Crimson Runespire Core";
  }
  if (unit.kind === "beast") {
    const n = unit as InternalNeutral;
    return n.isBoss ? "Arcane Elder Wyrm" : "Vale Beast";
  }
  if (unit.kind === "turret") return "Rune Turret";
  if (unit.kind === "guardian") return "Ancient Treant";
  if (unit.kind === "ward") return "Vision Ward";
  return unit.team === "azure" ? "Order Minion" : "Crimson Minion";
}
