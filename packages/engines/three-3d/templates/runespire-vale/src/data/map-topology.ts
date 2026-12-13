/**
 * Runespire Vale (圣符峡谷) — 5v5 Three-Lane Map Topology & Presets
 *
 * World bounds: [-50, 50], playable bounds: [-46, 46].
 * Analytic heightfield with 3 elevation tiers (river bed, highland lanes, fortress high ground),
 * 12 spire towers, 2 cores, 2 fountains, 8 jungle camps, 1 Elder Wyrm Sanctum Boss pit,
 * 2 river rune shrines, 6 arcane river runes, deterministic symmetric woodland oak/pine obstacles,
 * 3 match pace presets, and 4 AI difficulty tiers.
 */

import type {
  AiDifficulty,
  BossPitDef,
  CoreDef,
  ElevationTier,
  FountainDef,
  JungleCampDef,
  LaneId,
  LanePathDef,
  MapTopology,
  NeutralCreepDef,
  ObstacleTreeDef,
  PacePreset,
  RuneDef,
  RuneSpawnDef,
  TeamId,
  TerrainZoneDef,
  TowerDef,
  TowerTier,
  Vec2,
} from "../types.ts";

const SQRT1_2 = Math.SQRT1_2;

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/**
 * Signed distance to the winding cerulean river centerline (SW-NE diagonal).
 */
export function sampleRiverSignedDist(x: number, z: number): number {
  return (
    (z - x) * SQRT1_2 -
    0.72 * Math.sin((x + z) * SQRT1_2 * 0.21) -
    0.27 * Math.sin((x + z) * SQRT1_2 * 0.54)
  );
}

/**
 * Discrete elevation tier used for high-ground vision occlusion and 23% uphill ranged miss.
 * 0 = river bed, 1 = mid highland & lanes, 2 = fortress high ground.
 */
export function sampleElevationTier(x: number, z: number): ElevationTier {
  const baseDist = Math.hypot(x + (z > x ? 39 : -39), z + (z > x ? -39 : 39));
  if (baseDist < 11.45) return 2;
  if (Math.abs(sampleRiverSignedDist(x, z)) < 4.55) return 0;
  return 1;
}

/**
 * Smooth analytic terrain heightfield (in world meters).
 */
export function sampleGroundHeight(x: number, z: number): number {
  const riverDist = Math.abs(sampleRiverSignedDist(x, z));
  const edgeDist = Math.max(Math.abs(x), Math.abs(z));
  const baseFactor =
    1 -
    smoothstep(
      7,
      14,
      Math.hypot(x + (z > x ? 39 : -39), z + (z > x ? -39 : 39)),
    );
  const terrace =
    0.57 +
    0.095 * Math.sin(0.33 * x + 0.15 * z) +
    0.08 * Math.cos(0.23 * z) +
    0.046 * Math.sin(0.88 * x) * Math.sin(0.74 * z);
  return (
    -0.135 +
    smoothstep(3.4, 7.8, riverDist) * (terrace + (1.29 - terrace) * baseFactor) +
    smoothstep(46.1, 62, edgeDist) * (2.5 + 1.8 * Math.cos(0.34 * x) * Math.sin(0.39 * z))
  );
}

// ---------------------------------------------------------------------------
// Lane Polylines & Parametric Helpers
// ---------------------------------------------------------------------------

interface PolySegment {
  readonly a: Vec2;
  readonly start: number;
  readonly end: number;
  readonly dx: number;
  readonly dz: number;
}

function buildLanePath(
  id: LaneId,
  key: "top" | "mid" | "bot",
  nameZh: string,
  nameEn: string,
  coords: readonly (readonly [number, number])[],
): LanePathDef {
  const waypoints: Vec2[] = coords.map(([x, z]) => ({ x, z }));
  let totalLength = 0;
  for (let i = 1; i < waypoints.length; i++) {
    const prev = waypoints[i - 1]!;
    const curr = waypoints[i]!;
    totalLength += Math.hypot(curr.x - prev.x, curr.z - prev.z);
  }
  return { id, key, nameZh, nameEn, waypoints, totalLength };
}

export const LANE_PATHS: readonly [LanePathDef, LanePathDef, LanePathDef] = [
  buildLanePath(0, "top", "上路", "Top Lane", [
    [-39, 39],
    [-39, -27],
    [-35, -35],
    [-27, -39],
    [39, -39],
  ]),
  buildLanePath(1, "mid", "中路", "Mid Lane", [
    [-39, 39],
    [39, -39],
  ]),
  buildLanePath(2, "bot", "下路", "Bot Lane", [
    [-39, 39],
    [27, 39],
    [35, 35],
    [39, 27],
    [39, -39],
  ]),
];

function compileSegments(waypoints: readonly Vec2[]): { readonly length: number; readonly segs: readonly PolySegment[] } {
  const segs: PolySegment[] = [];
  let total = 0;
  for (let i = 1; i < waypoints.length; i++) {
    const a = waypoints[i - 1]!;
    const b = waypoints[i]!;
    const len = Math.hypot(b.x - a.x, b.z - a.z);
    if (len > 0) {
      segs.push({ a, start: total, end: total + len, dx: (b.x - a.x) / len, dz: (b.z - a.z) / len });
      total += len;
    }
  }
  return { length: total, segs };
}

const COMPILED_LANES = LANE_PATHS.map((lane) => compileSegments(lane.waypoints));

/**
 * Samples a point along a lane at distance `dist` from `team`'s base with optional lateral offset.
 */
export function sampleLanePoint(laneId: LaneId, team: TeamId, dist: number, lateralOffset = 0): Vec2 {
  const compiled = COMPILED_LANES[laneId]!;
  const isVermilion = team === "vermilion";
  const s = clamp(isVermilion ? compiled.length - dist : dist, 0, compiled.length);
  const lat = isVermilion ? -lateralOffset : lateralOffset;
  const seg = compiled.segs.find((candidate) => candidate.end >= s) ?? compiled.segs[compiled.segs.length - 1]!;
  const t = s - seg.start;
  return {
    x: seg.a.x + t * seg.dx - lat * seg.dz,
    z: seg.a.z + t * seg.dz + lat * seg.dx,
  };
}

/**
 * Projects a world position onto the given lane polyline, returning arc-length from Order Spire base.
 */
export function projectOntoLane(laneId: LaneId, pos: Vec2): number {
  const compiled = COMPILED_LANES[laneId]!;
  let bestDistSq = Infinity;
  let bestArc = 0;
  for (const seg of compiled.segs) {
    const vx = pos.x - seg.a.x;
    const vz = pos.z - seg.a.z;
    const t = clamp(vx * seg.dx + vz * seg.dz, 0, seg.end - seg.start);
    const dx = vx - t * seg.dx;
    const dz = vz - t * seg.dz;
    const d2 = dx * dx + dz * dz;
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestArc = seg.start + t;
    }
  }
  return bestArc;
}

// ---------------------------------------------------------------------------
// Cores, Fountains & 12 Defensive Runespire Towers
// ---------------------------------------------------------------------------

export const CORES: readonly [CoreDef, CoreDef] = [
  {
    id: "core_azure",
    team: "azure",
    position: { x: -39, z: 39 },
    baseHp: 8150,
    damage: 240,
    range: 10,
    armor: 12,
    attackPeriod: 0.94,
    bodyRadius: 2.4,
    visionRadius: 15,
  },
  {
    id: "core_vermilion",
    team: "vermilion",
    position: { x: 39, z: -39 },
    baseHp: 8150,
    damage: 240,
    range: 10,
    armor: 12,
    attackPeriod: 0.94,
    bodyRadius: 2.4,
    visionRadius: 15,
  },
];

export const FOUNTAINS: readonly [FountainDef, FountainDef] = [
  {
    team: "azure",
    position: { x: -39, z: 39 },
    healRadius: 7.8,
    hpRegenPctPerSec: 0.19,
    mpRegenPctPerSec: 0.25,
  },
  {
    team: "vermilion",
    position: { x: 39, z: -39 },
    healRadius: 7.8,
    hpRegenPctPerSec: 0.19,
    mpRegenPctPerSec: 0.25,
  },
];

function buildTowers(): readonly TowerDef[] {
  const list: TowerDef[] = [];
  const teams: readonly TeamId[] = ["azure", "vermilion"];
  const lanes: readonly LaneId[] = [0, 1, 2];
  const tiers: readonly TowerTier[] = [1, 2];

  for (const team of teams) {
    for (const lane of lanes) {
      const laneLen = LANE_PATHS[lane]!.totalLength;
      for (const tier of tiers) {
        const dist = laneLen * (tier === 1 ? 0.335 : 0.159);
        const pos = sampleLanePoint(lane, team, dist, 0);
        list.push({
          id: `tower_${team}_lane${lane}_t${tier}`,
          team,
          lane,
          tier,
          position: pos,
          baseHp: tier === 1 ? 3800 : 4750,
          damage: tier === 1 ? 166 : 201,
          range: 9.6,
          armor: 7,
          attackPeriod: 0.94,
          bodyRadius: 1.35,
          visionRadius: 14,
          bountyGoldTeam: 180,
          bountyXpTeam: 83,
        });
      }
    }
  }
  return list;
}

export const TOWERS: readonly TowerDef[] = buildTowers();

// ---------------------------------------------------------------------------
// 8 Jungle Camps, 3 High-Fantasy Neutral Species & Boss Pit (秘法古龙)
// ---------------------------------------------------------------------------

export const NEUTRAL_CREEPS: readonly NeutralCreepDef[] = [
  {
    kind: 0,
    id: "elder_stag",
    nameZh: "幽林雄鹿",
    nameEn: "Elder Stag",
    isBoss: false,
    hp: 710,
    damage: 62,
    armor: 3,
    range: 2.25,
    attackPeriod: 1.18,
    moveSpeed: 4.7,
    bodyRadius: 0.8,
    leashRadius: 17.5,
    bountyGold: 155,
    bountyXp: 148,
    primaryColor: "#5DA669",
    accentColor: "#D9A74A",
  },
  {
    kind: 1,
    id: "runestone_golem",
    nameZh: "符石傀儡",
    nameEn: "Runestone Golem",
    isBoss: false,
    hp: 1170,
    damage: 93,
    armor: 8,
    range: 2.65,
    attackPeriod: 1.28,
    moveSpeed: 4.3,
    bodyRadius: 0.98,
    leashRadius: 17.5,
    bountyGold: 215,
    bountyXp: 213,
    primaryColor: "#6B788C",
    accentColor: "#6EC6FF",
  },
  {
    kind: 2,
    id: "sylvan_sprite",
    nameZh: "林精斥候",
    nameEn: "Sylvan Sprite",
    isBoss: false,
    hp: 630,
    damage: 73,
    armor: 2,
    range: 5.7,
    attackPeriod: 1.15,
    moveSpeed: 4.8,
    bodyRadius: 0.72,
    leashRadius: 17.5,
    bountyGold: 172,
    bountyXp: 165,
    primaryColor: "#6EE09A",
    accentColor: "#EAEFF5",
  },
  {
    kind: 3,
    id: "arcane_elder_wyrm",
    nameZh: "秘法古龙",
    nameEn: "Arcane Elder Wyrm",
    isBoss: true,
    hp: 6370,
    damage: 160,
    armor: 8,
    range: 3.8,
    attackPeriod: 1.06,
    moveSpeed: 3.75,
    bodyRadius: 1.38,
    leashRadius: 12,
    bountyGold: 440,
    bountyXp: 580,
    primaryColor: "#3D56A6",
    accentColor: "#F2CF7E",
  },
];

export const JUNGLE_CAMPS: readonly JungleCampDef[] = [
  { id: 0, nameZh: "圣殿西林鹿野", nameEn: "Order West Stag Glade", position: { x: -26, z: 4 }, kind: 0, maxStacks: 3, stackCheckRadius: 3.65 },
  { id: 1, nameZh: "圣殿南林鹿野", nameEn: "Order South Stag Glade", position: { x: -4, z: 26 }, kind: 0, maxStacks: 3, stackCheckRadius: 3.65 },
  { id: 2, nameZh: "烈焰东林鹿野", nameEn: "Crimson East Stag Glade", position: { x: 26, z: -4 }, kind: 0, maxStacks: 3, stackCheckRadius: 3.65 },
  { id: 3, nameZh: "烈焰北林鹿野", nameEn: "Crimson North Stag Glade", position: { x: 4, z: -26 }, kind: 0, maxStacks: 3, stackCheckRadius: 3.65 },
  { id: 4, nameZh: "北境符石营地", nameEn: "Northern Runestone Quarry", position: { x: -14, z: -24 }, kind: 1, maxStacks: 3, stackCheckRadius: 3.65 },
  { id: 5, nameZh: "南境符石营地", nameEn: "Southern Runestone Quarry", position: { x: 14, z: 24 }, kind: 1, maxStacks: 3, stackCheckRadius: 3.65 },
  { id: 6, nameZh: "西崖林精圣林", nameEn: "Western Sylvan Grove", position: { x: -28, z: -12 }, kind: 2, maxStacks: 3, stackCheckRadius: 3.65 },
  { id: 7, nameZh: "东崖林精圣林", nameEn: "Eastern Sylvan Grove", position: { x: 28, z: 12 }, kind: 2, maxStacks: 3, stackCheckRadius: 3.65 },
];

export const BOSS_PIT: BossPitDef = {
  id: -1,
  nameZh: "古龙秘巢",
  nameEn: "Elder Wyrm Sanctum",
  position: { x: -20, z: -20 },
  kind: 3,
  slamRadius: 6,
  slamWindupSec: 0.8,
  slamIntervalSec: 5,
  slamStunSec: 0.8,
  slamDamageMultiplier: 1.62,
  teamSiegeBuffSec: 55,
  killerRebirthBuffSec: 90,
};

// ---------------------------------------------------------------------------
// 6 Arcane River Runes & 2 River Shrines
// ---------------------------------------------------------------------------

export const RIVER_RUNES: readonly RuneDef[] = [
  {
    index: 0,
    kind: "gale",
    nameZh: "疾风符文",
    nameEn: "Rune of Haste",
    descZh: "移速 +25% · 攻速 +30% · 持续 20 秒",
    descEn: "+25% Move Speed & +30% Attack Speed for 20s",
    color: "#5CE3D4",
    durationSec: 20,
  },
  {
    index: 1,
    kind: "spring",
    nameZh: "魔泉符文",
    nameEn: "Rune of Arcane",
    descZh: "回复 35% 生命与法力 · 获得 250 护盾（8 秒）",
    descEn: "Restores 35% HP & Mana and grants a 250 shield for 8s",
    color: "#6EC6FF",
    durationSec: 8,
  },
  {
    index: 2,
    kind: "edge",
    nameZh: "狂战符文",
    nameEn: "Rune of Fury",
    descZh: "普攻与技能伤害提高 32% · 持续 22 秒",
    descEn: "+32% attack and ability damage for 22s",
    color: "#FF7A45",
    durationSec: 22,
  },
  {
    index: 3,
    kind: "hourglass",
    nameZh: "时砂符文",
    nameEn: "Rune of Chrono",
    descZh: "重置 Q/W 冷却 · 18 秒内技能冷却缩短 30%",
    descEn: "Resets Q/W cooldowns and grants 30% cooldown reduction for 18s",
    color: "#F2CF7E",
    durationSec: 18,
  },
  {
    index: 4,
    kind: "mist",
    nameZh: "隐雾符文",
    nameEn: "Rune of Veil",
    descZh: "隐匿身形 18 秒 · 攻击或施法后显形",
    descEn: "Grants stealth for 18s until attacking or casting",
    color: "#A4B8F5",
    durationSec: 18,
  },
  {
    index: 5,
    kind: "bounty",
    nameZh: "丰饶符文",
    nameEn: "Rune of Bounty",
    descZh: "全队立即获得 124 金币与 113 经验",
    descEn: "Grants the entire team 124 Gold and 113 XP immediately",
    color: "#D9A74A",
    durationSec: 0,
  },
];

export const RUNE_SPAWNS: readonly [RuneSpawnDef, RuneSpawnDef] = [
  {
    id: 0,
    position: { x: -9, z: -9 },
    initialKind: "gale",
    firstSpawnSec: 18,
    pickupRadius: 1.55,
    personalLockSec: 20,
  },
  {
    id: 1,
    position: { x: 9, z: 9 },
    initialKind: "spring",
    firstSpawnSec: 18,
    pickupRadius: 1.55,
    personalLockSec: 20,
  },
];

// ---------------------------------------------------------------------------
// Terrain Zones & Deterministic Symmetric Highland Oak/Pine Obstacles
// ---------------------------------------------------------------------------

export const TERRAIN_ZONES: readonly TerrainZoneDef[] = [
  { id: "high_azure", kind: "high_ground", center: { x: -39, z: 39 }, radius: 11.45, elevationTier: 2 },
  { id: "high_vermilion", kind: "high_ground", center: { x: 39, z: -39 }, radius: 11.45, elevationTier: 2 },
  { id: "river_north", kind: "river", center: { x: -16, z: -16 }, radius: 7.5, elevationTier: 0 },
  { id: "river_mid", kind: "river", center: { x: 0, z: 0 }, radius: 7.5, elevationTier: 0 },
  { id: "river_south", kind: "river", center: { x: 16, z: 16 }, radius: 7.5, elevationTier: 0 },
  { id: "boss_basin", kind: "boss_pit", center: { x: -20, z: -20 }, radius: 6.5, elevationTier: 0 },
  { id: "brush_nw", kind: "brush_corridor", center: { x: -26, z: -4 }, radius: 6, elevationTier: 1 },
  { id: "brush_se", kind: "brush_corridor", center: { x: 26, z: 4 }, radius: 6, elevationTier: 1 },
];

function pointToSegmentDistSq(px: number, pz: number, a: Vec2, b: Vec2): number {
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const lenSq = dx * dx + dz * dz;
  const t = lenSq < 1e-6 ? 0 : clamp(((px - a.x) * dx + (pz - a.z) * dz) / lenSq, 0, 1);
  const rx = px - a.x - dx * t;
  const rz = pz - a.z - dz * t;
  return rx * rx + rz * rz;
}

function generateSymmetricTrees(): readonly ObstacleTreeDef[] {
  let seed = 8001;
  const rand = (): number => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const laneSegs: readonly (readonly [Vec2, Vec2])[] = LANE_PATHS.flatMap((lane) =>
    lane.waypoints.slice(1).map((pt, idx) => [lane.waypoints[idx]!, pt] as const),
  );

  const rawCorridors: readonly (readonly (readonly [number, number])[])[] = [
    [[-39, 3], [-26, 4], [-15, 15], [-4, 26], [3, 39]],
    [[-39, -11], [-28, -12], [-20, -20], [-14, -24], [-10, -39]],
    [[-26, 4], [-28, -12]],
    [[-26, 4], [-9, -9]],
    [[-4, 26], [9, 9]],
    [[-12, 12], [-9, -9]],
    [[-26, 26], [-28, -12]],
    [[-26, 26], [-4, 26]],
  ];

  const corridorSegs: readonly (readonly [Vec2, Vec2])[] = rawCorridors.flatMap((chain) =>
    chain.slice(1).map(([x, z], idx) => [{ x: chain[idx]![0], z: chain[idx]![1] }, { x, z }] as const),
  );

  const trees: ObstacleTreeDef[] = [];
  for (let gx = -44; gx <= 44; gx += 2.25) {
    for (let gz = -44; gz <= 44; gz += 2.25) {
      const ax = gx + rand() * 1.5 - 0.75;
      const az = gz + rand() * 1.5 - 0.75;
      if (
        ax > az ||
        Math.abs(sampleRiverSignedDist(ax, az)) < 5.5 ||
        Math.abs(sampleRiverSignedDist(-ax, -az)) < 5.5 ||
        laneSegs.some(([p, q]) => pointToSegmentDistSq(ax, az, p, q) < 4.05 * 4.05) ||
        corridorSegs.some(([p, q]) => pointToSegmentDistSq(ax, az, p, q) < 2.5 * 2.5) ||
        JUNGLE_CAMPS.some((camp) => (camp.position.x - ax) ** 2 + (camp.position.z - az) ** 2 < 4.7 * 4.7) ||
        Math.hypot(ax + 39, az - 39) < 9.3
      ) {
        continue;
      }
      const densityWave =
        Math.sin(0.46 * ax + 0.85) +
        Math.cos(0.36 * az - 0.5) +
        Math.sin(0.33 * (ax + az));
      const threshold = densityWave > 0.3 ? 0.91 : densityWave < -0.75 ? 0.36 : 0.69;
      if (rand() > threshold) continue;

      const radius = 0.62 + rand() * 0.35;
      const height = 3.45 + rand() * 1.25;
      trees.push({ x: -ax, z: -az, radius, height });
      trees.push({ x: ax, z: az, radius, height });
    }
  }
  return trees;
}

export const MAP_TREES: readonly ObstacleTreeDef[] = generateSymmetricTrees();

// ---------------------------------------------------------------------------
// 3 Match Pace Presets & 4 AI Difficulty Tiers
// ---------------------------------------------------------------------------

export const PACE_PRESETS: readonly [PacePreset, PacePreset, PacePreset] = [
  {
    id: "blitz",
    index: 0,
    nameZh: "闪电战",
    nameEn: "Blitz",
    lengthLabelZh: "5–8 分钟",
    lengthLabelEn: "5–8 min",
    pace: 1,
    waveIntervalSec: 14,
    openSec: 65,
    dayCycleSec: 166,
    buybackCdSec: 95,
    respawnScale: 1,
    campIntervalSec: 38,
    bossFirstSpawnSec: 56,
    runeIntervalSec: 45,
    xpScale: 0.83,
    goldScale: 0.98,
    passiveGoldPerSec: 8.5,
  },
  {
    id: "rapid",
    index: 1,
    nameZh: "快节奏",
    nameEn: "Rapid",
    lengthLabelZh: "12–18 分钟",
    lengthLabelEn: "12–18 min",
    pace: 2.4,
    waveIntervalSec: 19,
    openSec: 160,
    dayCycleSec: 250,
    buybackCdSec: 155,
    respawnScale: 1.28,
    campIntervalSec: 50,
    bossFirstSpawnSec: 145,
    runeIntervalSec: 64,
    xpScale: 0.48,
    goldScale: 0.53,
    passiveGoldPerSec: 4.3,
  },
  {
    id: "standard",
    index: 2,
    nameZh: "经典对局",
    nameEn: "Standard",
    lengthLabelZh: "25–40 分钟",
    lengthLabelEn: "25–40 min",
    pace: 5.2,
    waveIntervalSec: 26,
    openSec: 335,
    dayCycleSec: 400,
    buybackCdSec: 220,
    respawnScale: 1.58,
    campIntervalSec: 60,
    bossFirstSpawnSec: 300,
    runeIntervalSec: 80,
    xpScale: 0.248,
    goldScale: 0.32,
    passiveGoldPerSec: 2.6,
  },
];

export const AI_DIFFICULTIES: readonly [AiDifficulty, AiDifficulty, AiDifficulty, AiDifficulty] = [
  {
    id: "novice",
    index: 0,
    nameZh: "新兵",
    nameEn: "Novice",
    reactionSec: 0.8,
    aimSpread: 1.72,
    skillChance: 0.62,
    objectiveWeight: 0.28,
    retreatHpRatio: 0.19,
    detailZh: "对手出手节奏舒缓，适合演练走位与技能衔接。",
    detailEn: "Relaxed enemy reactions — ideal for practicing positioning and combos.",
  },
  {
    id: "normal",
    index: 1,
    nameZh: "老兵",
    nameEn: "Normal",
    reactionSec: 0.42,
    aimSpread: 0.84,
    skillChance: 0.82,
    objectiveWeight: 0.57,
    retreatHpRatio: 0.24,
    detailZh: "对手懂得对线消耗、回城补给与跨路支援。",
    detailEn: "Balanced opponents that trade in lane, recall to heal, and rotate to help allies.",
  },
  {
    id: "hard",
    index: 2,
    nameZh: "骑士长",
    nameEn: "Hard",
    reactionSec: 0.27,
    aimSpread: 0.37,
    skillChance: 0.96,
    objectiveWeight: 0.81,
    retreatHpRatio: 0.3,
    detailZh: "对手会预判走位、争夺河道符文与秘法古龙，并主动包抄。",
    detailEn: "Sharp foes that lead skillshots, contest runes and the Elder Wyrm, and flank.",
  },
  {
    id: "master",
    index: 3,
    nameZh: "传奇领主",
    nameEn: "Master",
    reactionSec: 0.16,
    aimSpread: 0.13,
    skillChance: 1,
    objectiveWeight: 1,
    retreatHpRatio: 0.27,
    detailZh: "高频应变、精准连招、反补控线与集结强攻。",
    detailEn: "Relentless micro, crisp ability chains, lane denies, and coordinated sieges.",
  },
];

export const MAP_TOPOLOGY: MapTopology = {
  worldHalfExtent: 50,
  playableHalfExtent: 46,
  lanes: LANE_PATHS,
  cores: CORES,
  fountains: FOUNTAINS,
  towers: TOWERS,
  jungleCamps: JUNGLE_CAMPS,
  bossPit: BOSS_PIT,
  runeSpawns: RUNE_SPAWNS,
  runes: RIVER_RUNES,
  neutrals: NEUTRAL_CREEPS,
  terrainZones: TERRAIN_ZONES,
  trees: MAP_TREES,
  pacePresets: PACE_PRESETS,
  aiDifficulties: AI_DIFFICULTIES,
  sampleGroundHeight,
  sampleElevationTier,
};
