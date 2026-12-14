/**
 * Runespire Vale (圣符峡谷) — 1:1 Port of Original `_p` Simulation State & Data Types
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

import type {
  AiDifficulty,
  AudioEvent,
  DamagePopupEvent,
  FactionId,
  ItemActiveEffectKey,
  KillFeedEvent,
  LaneId,
  Locale,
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
  ZoneEffectEntity,
} from "../types.ts";
import type { NavGrid, NavRouteCache } from "./nav.ts";
import type { TreeSpatialGrid } from "./vision.ts";

export interface ScheduledTask {
  readonly at: number;
  readonly run: () => void;
}

export interface PurchaseUndoRecord {
  readonly before: number[];
  readonly id: number;
  readonly cost: number;
  readonly time: number;
  readonly hp: number;
  readonly mp: number;
  readonly revision: number;
}

export interface TimeAnchorState {
  readonly x: number;
  readonly z: number;
  readonly hp: number;
  readonly value: number;
  readonly until: number;
}

export interface TimeTrailState {
  readonly x: number;
  readonly z: number;
  readonly until: number;
}

export interface BypassState {
  readonly id: number;
  readonly side: number;
  readonly until: number;
  readonly x: number;
  readonly z: number;
}

export interface AiMissionState {
  readonly kind: "defend" | "boss" | "rune" | "assist" | "roam" | "hunt";
  readonly goal: Vec2 & { active?: boolean; dead?: boolean; id?: number };
  readonly until: number;
  readonly lane?: LaneId;
  victim?: SimUnit | null;
}

export interface TeamPlanState {
  until: number;
  defend: Vec2 | null;
  visible: SimUnit[];
  push: number;
  raiders: SimUnit[];
  gatherUntil: number;
  contest: boolean;
}

export interface CampState {
  readonly id: number;
  readonly x: number;
  readonly z: number;
  readonly kind: NeutralKindIndex;
  spawnAt: number;
  stacks: number;
}

export interface RuneState {
  readonly id: number;
  readonly x: number;
  readonly z: number;
  kindIdx: number;
  kind: RuneKind;
  nameZh: string;
  nameEn: string;
  color: string;
  readyAt: number;
  active: boolean;
}

export interface PlayerOrder {
  kind: "move" | "advance" | "focus";
  x: number;
  z: number;
  target?: SimUnit | null;
  march?: LaneId;
}

export interface QuickBuySuggestion {
  readonly itemId: string;
  readonly effectiveCost: number;
  readonly affordable: boolean;
  readonly isComponent: boolean;
}

/**
 * Unified unit entity matching original `_p` 1:1 (0=azure, 1=vermilion, 2=neutral)
 * with strongly typed properties.
 */
export interface SimUnit {
  readonly id: number;
  readonly type: UnitKind;
  readonly team: 0 | 1 | 2;
  role: number; // heroIndex (0..14), neutral kind (0..3), or ward kind (0..1)
  x: number;
  z: number;
  angle: number;
  hp: number;
  maxHp: number;
  damage: number;
  range: number;
  armor: number;
  period: number;
  moveSpeed: number;
  speed: number;
  body: number;
  vision: number;
  dead: boolean;
  deadAt: number;
  wasSeen?: [boolean, boolean];
  respawn: number;
  protected: boolean;

  // Combat & CC timers (`Pc`)
  stun: number;
  slow: number;
  silence: number;
  rooted: number;
  immune: number;
  veil: number;
  banner: number;
  bleed: number;
  taunt: number;
  ink: number;
  challenged: number;
  shieldTime: number;
  attackLeft: number;
  shield: number;

  // Hero-specific buff/ability timers (`Cc`)
  wind: number;
  runeLock: number;
  fury: number;
  timeWarp: number;
  tide: number;
  rebirth: number;
  hurry: number;
  buyback: number;
  parry: number;
  mirror: number;
  frenzy: number;
  feather: number;
  solar: number;

  // Dynamic pointers & navigation
  target: SimUnit | null;
  threat: SimUnit | null;
  challenger: SimUnit | null;
  painter: SimUnit | null;
  owner: SimUnit | null;
  camp: CampState | null;
  home: Vec2;
  goal: Vec2 | null;
  nav: NavRouteCache | null;
  bypass: BypassState | null;
  lastHurt: number;
  lastMove: number;
  retreat: boolean;
  turnAt: number;
  expires: number;

  // Building / lane / neutral metadata
  lane: LaneId;
  startLane: LaneId;
  side: number;
  tier: TowerTier | 0;
  kind: number; // neutralKind or wardKind (0/1)
  boss: boolean;
  pulse: number;
  leash: number;

  // Hero progression, economy, items, AI & animation
  isPlayer: boolean;
  path: 0 | 1; // buildIndex
  level: number;
  xp: number;
  nextXp: number;
  ranks: [number, number, number, number];
  points: number;
  training: number;
  talents: [-1 | 0 | 1, -1 | 0 | 1, -1 | 0 | 1, -1 | 0 | 1];
  autolearn: boolean;
  cd: [number, number, number, number];
  gearCD: Record<string, number>;
  items: number[]; // indices 0..49 into ITEMS
  revision: number;
  undo: PurchaseUndoRecord | null;
  mp: number;
  maxMp: number;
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
  gold: number;
  earned: number;
  kills: number;
  assists: number;
  deaths: number;
  neutralDeaths: number;
  cs: number;
  denies: number;
  streak: number;
  streakAtDeath: number;
  best: number;
  hits: number;
  lastHits: Map<SimUnit, number>;
  lastHeroHit: number;
  recall: number;
  charges: number;
  resetAt: number;
  wards: [number, number];
  lastWard: number;
  done: number;
  restored: number;
  damageTaken: number;
  wardsKilled: number;
  buildingsDestroyed: number;
  nextShop: number;
  roamAt: number;
  castAfter: number;
  mission: AiMissionState | null;
  brain: AiDifficulty;
  thinking: string;
  rising: boolean;
  bonusHaste: number;
  counter: number;
  thorns: number;
  featherHaste: number;
  solarPower: number;
  anchor: TimeAnchorState | null;
  trail: TimeTrailState | null;

  // Honor-of-Kings utility cooldowns (heal / flash; recall & wards map to core timers)
  utilityCd: Record<UtilityKind, number>;

  // Visual presentation animation trackers
  shotAt: number;
  castAt: number;
  castSlot: number;
  hitAt: number;
}

export interface SimEventRecord {
  readonly id: number;
  readonly type: string;
  readonly source: number;
  readonly target?: number;
  readonly x: number;
  readonly z: number;
  readonly fromX?: number;
  readonly fromZ?: number;
  readonly radius?: number;
  readonly duration?: number;
  readonly slot?: number;
  readonly amount?: number;
  readonly crit?: boolean;
  readonly spell?: boolean;
  readonly absorbed?: number;
  readonly line?: boolean;
  readonly jump?: boolean;
  readonly kind?: string | number;
  readonly denied?: boolean;
  readonly shutdown?: boolean;
  readonly streak?: number;
}

export interface SimWorldState {
  seed: number;
  topology: MapTopology;
  nav: NavGrid;
  treeGrid: TreeSpatialGrid;
  modeId: 0 | 1 | 2;
  mode: PacePreset;
  difficultyIdx: 0 | 1 | 2 | 3;
  difficulty: AiDifficulty;
  locale: Locale;
  wave: number;
  frame: number;
  time: number;
  nextWave: number;
  winner: 0 | 1 | null;
  scores: [number, number];
  events: SimEventRecord[];
  queue: ScheduledTask[];
  units: SimUnit[];
  heroes: SimUnit[];
  towers: SimUnit[];
  cores: [SimUnit, SimUnit];
  buildings: SimUnit[];
  wards: SimUnit[];
  camps: CampState[];
  pit: CampState;
  boss: SimUnit | null;
  runes: [RuneState, RuneState];
  runeCycle: number;
  nextId: number;
  nextEventId: number;
  byId: Map<number, SimUnit>;
  player: SimUnit;
  order: PlayerOrder | null;
  hold: boolean;
  auto: boolean;
  dusk: number;
  plans: [TeamPlanState, TeamPlanState] | null;

  // Honor-of-Kings continuous movement & targeting state
  joyVx: number;
  joyVz: number;
  joyActive: boolean;
  targetLockMode: TargetLockMode;
  targetPriority: TargetPriorityStrategy;
  inspectedUnitId: number | null;

  // Output queues for renderer / audio / HUD
  vfxEvents: VfxEvent[];
  damagePopups: DamagePopupEvent[];
  audioEvents: AudioEvent[];
  killFeed: KillFeedEvent[];
  zones: ZoneEffectEntity[];
  fogBuffer: Uint8Array;
  exploredBuffer: Uint8Array;
  fogDirty: boolean;
  fogLastComputedTime: number;
  lastExploredSampleTime: number;
}

export function teamIdxToId(team: 0 | 1 | 2): FactionId {
  return team === 0 ? "azure" : team === 1 ? "vermilion" : "neutral";
}

export function teamIdxToTeamId(team: 0 | 1): TeamId {
  return team === 0 ? "azure" : "vermilion";
}

export function isBuilding(u: SimUnit | null | undefined): boolean {
  return u?.type === "tower" || u?.type === "core";
}

export function isHero(u: SimUnit | null | undefined): boolean {
  return u?.type === "hero";
}

export function isLaneCreep(u: SimUnit | null | undefined): boolean {
  return u?.type === "creep" || u?.type === "ranged";
}

export function isAlive(u: SimUnit | null | undefined): u is SimUnit {
  return Boolean(u && !u.dead);
}

export function isStaticUnit(u: SimUnit): boolean {
  return isBuilding(u) || u.type === "ward" || u.type === "turret";
}

export function attackReach(attacker: SimUnit, target: SimUnit): number {
  return attacker.range + target.body;
}

export function inAttackRange(attacker: SimUnit, target: SimUnit): boolean {
  const r = attacker.range + target.body;
  return (attacker.x - target.x) ** 2 + (attacker.z - target.z) ** 2 <= r * r;
}

export function effectiveMoveSpeed(u: SimUnit): number {
  return (
    u.moveSpeed *
    (u.slow > 0 ? 0.52 : 1) *
    (1 + (u.wind > 0 ? 0.25 : 0) + (u.hurry > 0 ? 0.28 : 0) + (u.banner > 0 ? 0.15 : 0))
  );
}

export const HERO_BUFF_TIMERS = [
  "wind",
  "runeLock",
  "fury",
  "timeWarp",
  "tide",
  "rebirth",
  "hurry",
  "buyback",
  "parry",
  "mirror",
  "frenzy",
  "feather",
  "solar",
] as const;

export const UNIT_STATUS_TIMERS = [
  "stun",
  "slow",
  "silence",
  "rooted",
  "immune",
  "veil",
  "banner",
  "bleed",
  "taunt",
  "ink",
  "challenged",
  "shieldTime",
  "attackLeft",
] as const;

export const BODY_RADII: Readonly<Record<UnitKind, number>> = {
  core: 2.4,
  tower: 1.35,
  hero: 0.6,
  creep: 0.39,
  ranged: 0.39,
  beast: 0.8,
  ward: 0.28,
  turret: 0.49,
  guardian: 0.57,
};

export const BASE_VISION: Readonly<Record<UnitKind, number>> = {
  core: 15,
  tower: 14,
  hero: 15,
  creep: 9,
  ranged: 9,
  beast: 9,
  ward: 12,
  turret: 10,
  guardian: 9,
};

export const BOOTS_ITEM_INDICES = new Set<number>([0, 16, 17, 18, 47]);

export type ActiveEffectMapKey = ItemActiveEffectKey;
