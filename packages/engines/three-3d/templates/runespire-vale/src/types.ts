/**
 * Runespire Vale (圣符峡谷) — Frozen Wave 0 Core Contracts
 *
 * Single source of truth for Simulation (Wave 1A), 3D Renderer (Wave 1B),
 * Input + Diegetic HUD (Wave 1C), Bilingual i18n (zh-CN / en), and Art Atlas pipelines.
 */

// ---------------------------------------------------------------------------
// 1. Locale, Math & Spatial Primitives
// ---------------------------------------------------------------------------

export type Locale = "zh-CN" | "en";

export interface Vec2 {
  readonly x: number;
  readonly z: number;
}

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export type LaneId = 0 | 1 | 2; // 0 = top (上路), 1 = mid (中路), 2 = bot (下路)
export type LaneKey = "top" | "mid" | "bot";
/**
 * Faction team literals preserved as "azure" | "vermilion" for Wave 1A sim compatibility:
 * - "azure"     => Order Spire (秩序圣殿)
 * - "vermilion" => Crimson Citadel (烈焰军团)
 */
export type TeamId = "azure" | "vermilion";
export type FactionId = TeamId | "neutral";
export type ElevationTier = 0 | 1 | 2; // 0 = river bed, 1 = highland/jungle, 2 = fortress high ground

// ---------------------------------------------------------------------------
// 2. Theme & Visual Configuration Contracts (Scheme W1 — Runespire Vale)
// ---------------------------------------------------------------------------

export interface ThemePalette {
  readonly highlandGrassBase: string;
  readonly highlandForestDeep: string;
  readonly highlandSunlit: string;
  readonly cobbleRoadPrimary: string;
  readonly cobbleRoadEdge: string;
  readonly runeStoneInlay: string;
  readonly valeRiverDeep: string;
  readonly valeRiverShallow: string;
  readonly valeRiverFoam: string;
  readonly azurePrimary: string;
  readonly azureGlow: string;
  readonly azureBanner: string;
  readonly vermilionPrimary: string;
  readonly vermilionGlow: string;
  readonly vermilionBanner: string;
  readonly forgedGold: string;
  readonly gildedWarm: string;
  readonly obsidianSlate: string;
  readonly inkOutline: string;
  readonly valeMist: string;
  readonly cancelDangerRed: string;
  readonly allyHealEmerald: string;
  readonly neutralAmber: string;
}

export interface LightingTheme {
  readonly sunColor: string;
  readonly sunIntensity: number;
  readonly sunDirection: Vec3;
  readonly skyHemisphereColor: string;
  readonly groundHemisphereColor: string;
  readonly hemisphereIntensity: number;
  readonly fillLightColor: string;
  readonly fillLightIntensity: number;
  readonly fillLightDirection: Vec3;
  readonly fogColor: string;
  readonly fogNear: number;
  readonly fogFar: number;
  readonly duskAmbientTint: string;
  readonly duskSunScale: number;
  readonly duskFogColor: string;
  readonly exposure: number;
  readonly shadowBias: number;
  readonly shadowMapSize: number;
}

export interface TerrainTheme {
  readonly riverBedColor: string;
  readonly bankTerraceColor: string;
  readonly highGroundColor: string;
  readonly lanePavingColor: string;
  readonly laneInlayColor: string;
  readonly mossAccentColor: string;
  readonly cliffRockColor: string;
  readonly cliffSlateTint: string;
  readonly waterSurfaceTint: string;
  readonly waterCausticColor: string;
  readonly waterOpacity: number;
  readonly oakCanopyPrimary: string;
  readonly oakCanopyHighlight: string;
  readonly oakBarkColor: string;
  readonly pineNeedleColor: string;
  readonly runeStoneColor: string;
}

export interface StructureTheme {
  readonly alabasterBody: string;
  readonly stoneShadow: string;
  readonly forgedGoldTrim: string;
  readonly darkBronzeTrim: string;
  readonly spireCrestAzure: string;
  readonly spireCrestVermilion: string;
  readonly crystalCoreAzure: string;
  readonly crystalCoreVermilion: string;
  readonly plinthGranite: string;
  readonly brazierWarmGlow: string;
}

export interface VfxStyleToken {
  readonly aimRangeRing: string;
  readonly aimArrowFill: string;
  readonly aimArrowStroke: string;
  readonly aimAoeFill: string;
  readonly aimAoeStroke: string;
  readonly aimAllyFill: string;
  readonly aimAllyStroke: string;
  readonly aimEnemyTarget: string;
  readonly aimCancelFill: string;
  readonly aimCancelStroke: string;
  readonly slashSteelCore: string;
  readonly slashGoldEdge: string;
  readonly shieldArcaneRim: string;
  readonly healEmeraldMist: string;
  readonly stunGoldRing: string;
  readonly silenceVioletRing: string;
  readonly rootVineEmerald: string;
  readonly critGoldSpark: string;
  readonly bossSlamTelegraph: string;
}

export interface DiegeticUiTokens {
  readonly surfaceParchment: string;
  readonly surfaceVellum: string;
  readonly surfaceObsidianGlass: string;
  readonly borderForgedGold: string;
  readonly borderSapphire: string;
  readonly crestCrimson: string;
  readonly textInkPrimary: string;
  readonly textInkMuted: string;
  readonly textVellumLight: string;
  readonly shadowObsidian: string;
  readonly hpBarAzure: string;
  readonly hpBarVermilion: string;
  readonly hpBarNeutral: string;
  readonly mpBarArcane: string;
  readonly shieldBarGold: string;
  readonly xpBarAmber: string;
}

export interface RunespireTheme {
  readonly id: "runespire-vale";
  readonly nameZh: string;
  readonly nameEn: string;
  readonly palette: ThemePalette;
  readonly lighting: LightingTheme;
  readonly terrain: TerrainTheme;
  readonly structures: StructureTheme;
  readonly vfx: VfxStyleToken;
  readonly ui: DiegeticUiTokens;
}

export type ProceduralWeaponArchetype =
  | "frost_staff"
  | "dragon_greataxe"
  | "elven_longbow"
  | "shadow_daggers"
  | "paladin_hammer_shield"
  | "tide_trident_orb"
  | "crimson_lance"
  | "rune_handcannon"
  | "oak_root_gauntlets"
  | "storm_scepter"
  | "astral_astrolabe"
  | "iron_colossus_fists"
  | "sun_glaives"
  | "runeblade_rapier"
  | "seraphic_harp";

export type ProceduralHeadgearHint =
  | "frost_archmage_circlet"
  | "drake_horned_helm"
  | "emerald_ranger_hood"
  | "nightblade_cowl_mask"
  | "dawn_winged_helm"
  | "oceanic_coral_tiara"
  | "dragoon_plumed_helm"
  | "runesmith_brass_goggles"
  | "archdruid_antler_crown"
  | "stormlord_horned_crown"
  | "astral_halo_diadem"
  | "runeforged_iron_visor"
  | "solaris_winged_diadem"
  | "duelist_arcane_crest"
  | "seraphic_laurel_halo";

export type ProceduralDrapeStyle =
  | "archmage_frost_mantle"
  | "dragonscale_war_cape"
  | "woodland_ranger_cloak"
  | "shadow_assassin_scarf"
  | "crusader_tabard_cape"
  | "seafoam_priestess_shawl"
  | "crimson_dragoon_cloak"
  | "artificer_rune_pack"
  | "ancient_moss_mantle"
  | "floating_storm_halo"
  | "orbiting_chrono_rings"
  | "colossus_pauldron_plates"
  | "sunlit_dancer_ribbons"
  | "duelist_shoulder_cape"
  | "seraphic_wing_mantle";

export interface ProceduralRigPartHint {
  readonly bodyScale: number;
  readonly shoulderWidthScale: number;
  readonly weapon: ProceduralWeaponArchetype;
  readonly headgear: ProceduralHeadgearHint;
  readonly drape: ProceduralDrapeStyle;
  readonly floatingSigil: boolean;
  readonly hoverHeightOffset: number;
  readonly groundDecalKey: string;
}

export interface HeroVisualSpec {
  readonly primaryColor: string;
  readonly secondaryColor: string;
  readonly accentColor: string;
  readonly darkClothHex: string;
  readonly coatHex: string;
  readonly plateHex: string;
  readonly trimHex: string;
  readonly glowHex: string;
  readonly rig: ProceduralRigPartHint;
}

// ---------------------------------------------------------------------------
// 3. Map Topology, Objectives, Camps, Runes, Pace & AI Presets
// ---------------------------------------------------------------------------

export type TowerTier = 1 | 2; // 1 = outer (外塔), 2 = inner (内塔)

export interface TowerDef {
  readonly id: string;
  readonly team: TeamId;
  readonly lane: LaneId;
  readonly tier: TowerTier;
  readonly position: Vec2;
  readonly baseHp: number;
  readonly damage: number;
  readonly range: number;
  readonly armor: number;
  readonly attackPeriod: number;
  readonly bodyRadius: number;
  readonly visionRadius: number;
  readonly bountyGoldTeam: number;
  readonly bountyXpTeam: number;
}

export interface CoreDef {
  readonly id: string;
  readonly team: TeamId;
  readonly position: Vec2;
  readonly baseHp: number;
  readonly damage: number;
  readonly range: number;
  readonly armor: number;
  readonly attackPeriod: number;
  readonly bodyRadius: number;
  readonly visionRadius: number;
}

export interface FountainDef {
  readonly team: TeamId;
  readonly position: Vec2;
  readonly healRadius: number;
  readonly hpRegenPctPerSec: number;
  readonly mpRegenPctPerSec: number;
}

export type NeutralKindIndex = 0 | 1 | 2 | 3;

export interface NeutralCreepDef {
  readonly kind: NeutralKindIndex;
  readonly id: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly isBoss: boolean;
  readonly hp: number;
  readonly damage: number;
  readonly armor: number;
  readonly range: number;
  readonly attackPeriod: number;
  readonly moveSpeed: number;
  readonly bodyRadius: number;
  readonly leashRadius: number;
  readonly bountyGold: number;
  readonly bountyXp: number;
  readonly primaryColor: string;
  readonly accentColor: string;
}

export interface JungleCampDef {
  readonly id: number;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly position: Vec2;
  readonly kind: 0 | 1 | 2;
  readonly maxStacks: number;
  readonly stackCheckRadius: number;
}

export interface BossPitDef {
  readonly id: -1;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly position: Vec2;
  readonly kind: 3;
  readonly slamRadius: number;
  readonly slamWindupSec: number;
  readonly slamIntervalSec: number;
  readonly slamStunSec: number;
  readonly slamDamageMultiplier: number;
  readonly teamSiegeBuffSec: number;
  readonly killerRebirthBuffSec: number;
}

export type RuneKind = "gale" | "spring" | "edge" | "hourglass" | "mist" | "bounty";

export interface RuneDef {
  readonly index: number;
  readonly kind: RuneKind;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly descZh: string;
  readonly descEn: string;
  readonly color: string;
  readonly durationSec: number;
}

export interface RuneSpawnDef {
  readonly id: number;
  readonly position: Vec2;
  readonly initialKind: RuneKind;
  readonly firstSpawnSec: number;
  readonly pickupRadius: number;
  readonly personalLockSec: number;
}

export interface ObstacleTreeDef {
  readonly x: number;
  readonly z: number;
  readonly radius: number;
  readonly height: number;
}

export interface TerrainZoneDef {
  readonly id: string;
  readonly kind: "river" | "brush_corridor" | "high_ground" | "boss_pit";
  readonly center: Vec2;
  readonly radius: number;
  readonly elevationTier: ElevationTier;
}

export interface LanePathDef {
  readonly id: LaneId;
  readonly key: LaneKey;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly waypoints: readonly Vec2[];
  readonly totalLength: number;
}

export type PacePresetId = "blitz" | "rapid" | "standard";

export interface PacePreset {
  readonly id: PacePresetId;
  readonly index: 0 | 1 | 2;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly lengthLabelZh: string;
  readonly lengthLabelEn: string;
  readonly pace: number;
  readonly waveIntervalSec: number;
  readonly openSec: number;
  readonly dayCycleSec: number;
  readonly buybackCdSec: number;
  readonly respawnScale: number;
  readonly campIntervalSec: number;
  readonly bossFirstSpawnSec: number;
  readonly runeIntervalSec: number;
  readonly xpScale: number;
  readonly goldScale: number;
  readonly passiveGoldPerSec: number;
}

export type AiDifficultyId = "novice" | "normal" | "hard" | "master";

export interface AiDifficulty {
  readonly id: AiDifficultyId;
  readonly index: 0 | 1 | 2 | 3;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly reactionSec: number;
  readonly aimSpread: number;
  readonly skillChance: number;
  readonly objectiveWeight: number;
  readonly retreatHpRatio: number;
  readonly detailZh: string;
  readonly detailEn: string;
}

export interface MapTopology {
  readonly worldHalfExtent: number; // 50 => [-50, 50]
  readonly playableHalfExtent: number; // 46 => [-46, 46]
  readonly lanes: readonly [LanePathDef, LanePathDef, LanePathDef];
  readonly cores: readonly [CoreDef, CoreDef];
  readonly fountains: readonly [FountainDef, FountainDef];
  readonly towers: readonly TowerDef[]; // 12 towers
  readonly jungleCamps: readonly JungleCampDef[]; // 8 camps
  readonly bossPit: BossPitDef;
  readonly runeSpawns: readonly [RuneSpawnDef, RuneSpawnDef];
  readonly runes: readonly RuneDef[]; // 6 river runes
  readonly neutrals: readonly NeutralCreepDef[]; // 3 camp types + 1 boss
  readonly terrainZones: readonly TerrainZoneDef[];
  readonly trees: readonly ObstacleTreeDef[];
  readonly pacePresets: readonly [PacePreset, PacePreset, PacePreset];
  readonly aiDifficulties: readonly [AiDifficulty, AiDifficulty, AiDifficulty, AiDifficulty];
  readonly sampleGroundHeight: (x: number, z: number) => number;
  readonly sampleElevationTier: (x: number, z: number) => ElevationTier;
}

// ---------------------------------------------------------------------------
// 4. Heroes, Skills, Builds & Talents
// ---------------------------------------------------------------------------

export type HeroRole =
  | "warrior"
  | "assassin"
  | "mage"
  | "marksman"
  | "tank"
  | "support";

export type SkillCastKind =
  | "circle_aoe"
  | "line_skillshot"
  | "cone"
  | "dash_jump"
  | "unit_target"
  | "self_instant"
  | "delayed_zone";

export type TargetFilter = "enemy" | "ally" | "any" | "none";

export type SkillSlotIndex = 0 | 1 | 2 | 3;

export type SkillAtlasIndex = 0 | 1 | 2;

export interface SkillDef {
  readonly slot: SkillSlotIndex;
  readonly keyLabel: "Q" | "W" | "E" | "R";
  readonly id: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly descZh: string;
  readonly descEn: string;
  readonly measureLabelZh: string;
  readonly measureLabelEn: string;
  readonly effectKey: string;
  readonly castKind: SkillCastKind;
  readonly targetFilter: TargetFilter;
  readonly isPassive: boolean;
  readonly isUltimate: boolean;
  readonly maxRank: 3 | 4;
  readonly learnLevels: readonly number[];
  readonly values: readonly number[]; // length 4 for Q/W/E, length 3 for R
  readonly cooldownSec: number;
  readonly manaCost: number;
  readonly range: number;
  readonly radius: number;
  readonly width?: number;
  readonly coneAngleDeg?: number;
  readonly windupSec: number;
  readonly aiWeight: number;
  readonly atlas: SkillAtlasIndex;
  readonly atlasSlot: number; // 0..24 (row * 5 + col, col in 0..3)
}

export interface BuildDef {
  readonly index: 0 | 1;
  readonly id: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly descZh: string;
  readonly descEn: string;
  readonly affectedSkillSlot: 0 | 1;
  readonly effectOverrideKey: string;
  readonly modifierTags: readonly string[];
}

export interface TalentStatBonus {
  readonly hp?: number;
  readonly mp?: number;
  readonly damage?: number;
  readonly armor?: number;
  readonly speed?: number;
  readonly haste?: number;
  readonly power?: number;
  readonly resist?: number;
  readonly focus?: number;
  readonly pierce?: number;
  readonly tenacity?: number;
  readonly rangePct?: number;
  readonly qDamagePct?: number;
  readonly wCooldownPct?: number;
  readonly passiveBoostPct?: number;
  readonly ultPowerPct?: number;
  readonly ultCooldownPct?: number;
}

export interface TalentChoice {
  readonly choiceIndex: 0 | 1;
  readonly id: string;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly descZh: string;
  readonly descEn: string;
  readonly bonus: TalentStatBonus;
}

export interface TalentTier {
  readonly tierIndex: 0 | 1 | 2 | 3;
  readonly unlockLevel: 10 | 15 | 20 | 25;
  readonly choices: readonly [TalentChoice, TalentChoice];
}

export interface HeroBaseStats {
  readonly hp: number;
  readonly mp: number;
  readonly damage: number;
  readonly armor: number;
  readonly moveSpeed: number;
  readonly attackRange: number;
  readonly attackPeriod: number;
  readonly attackWindupSec: number;
  readonly projectileSpeed: number; // 0 for melee
  readonly bodyRadius: number;
  readonly visionRadius: number;
}

export interface HeroGrowthStats {
  readonly hpPerLevel: number;
  readonly mpPerLevel: number;
  readonly damagePerLevel: number;
  readonly armorPerLevel: number;
  readonly hastePerLevel: number;
  readonly hpPerTraining: number;
  readonly mpPerTraining: number;
  readonly damagePerTraining: number;
  readonly armorPerTraining: number;
}

export interface HeroDef {
  readonly index: number; // 0..14
  readonly id: string;
  readonly nameZh: string;
  readonly titleZh: string;
  readonly nameEn: string;
  readonly titleEn: string;
  readonly role: HeroRole;
  readonly roleTagZh: string;
  readonly roleTagEn: string;
  readonly mottoZh: string;
  readonly mottoEn: string;
  readonly archetypeGroup: 0 | 1 | 2 | 3 | 4; // 5 drafting pods of 3 heroes
  readonly portraitAtlas: 0 | 1 | 2;
  readonly portraitSlot: 0 | 1 | 2 | 3 | 4;
  readonly stats: HeroBaseStats;
  readonly growth: HeroGrowthStats;
  readonly skills: readonly [SkillDef, SkillDef, SkillDef, SkillDef];
  readonly builds: readonly [BuildDef, BuildDef];
  readonly talents: readonly [TalentTier, TalentTier, TalentTier, TalentTier];
  readonly recommendedItemIds: readonly string[];
  readonly defaultSkillOrder: readonly [number, number, number];
  readonly visual: HeroVisualSpec;
}

// ---------------------------------------------------------------------------
// 5. Items & Utilities
// ---------------------------------------------------------------------------

export type ItemCategory = "attack" | "magic" | "defense" | "mobility" | "sustain";

export interface ItemStatBonus {
  readonly hp?: number;
  readonly mp?: number;
  readonly damage?: number;
  readonly armor?: number;
  readonly speed?: number;
  readonly haste?: number;
  readonly lifesteal?: number;
  readonly power?: number;
  readonly resist?: number;
  readonly cdr?: number;
  readonly regen?: number;
  readonly focus?: number;
  readonly crit?: number;
  readonly pierce?: number;
  readonly renew?: number;
  readonly range?: number;
  readonly tenacity?: number;
}

export type ItemActiveEffectKey =
  | "tide"
  | "flame"
  | "reflect"
  | "shock"
  | "freeze"
  | "march"
  | "blink"
  | "heal"
  | "frenzy"
  | "shroud"
  | "execute"
  | "guard"
  | "reset"
  | "silence"
  | "meteor"
  | "cleanse"
  | "bloom";

export interface ItemActiveDef {
  readonly activeEffectKey: ItemActiveEffectKey;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly descZh: string;
  readonly descEn: string;
  readonly castKind: SkillCastKind;
  readonly targetFilter: TargetFilter;
  readonly cooldownSec: number;
  readonly range: number;
  readonly radius: number;
  readonly delaySec: number;
  readonly usableWhileStunned?: boolean;
  readonly blockedByHeroDamageSec?: number;
  readonly isUpgradedTier: boolean;
}

export interface ItemDef {
  readonly index: number; // 0..49
  readonly id: string;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly category: ItemCategory;
  readonly categoryLabelZh: string;
  readonly categoryLabelEn: string;
  readonly cost: number;
  readonly sellValue: number;
  readonly stats: ItemStatBonus;
  readonly components?: readonly string[];
  readonly active?: ItemActiveDef;
  readonly isBoots?: boolean;
  readonly itemAtlas: 0 | 1;
  readonly itemSlot: number; // 0..24
}

export type UtilityKind = "recall" | "heal" | "flash" | "ward_obs" | "ward_sentry";

export type HudActionIconKind =
  | UtilityKind
  | "attack_auto"
  | "attack_hero"
  | "attack_minion"
  | "attack_tower"
  | "march_lane"
  | "stop_hold"
  | "shop_open"
  | "growth_open"
  | "buyback"
  | "camera_center";

export interface UtilityDef {
  readonly kind: UtilityKind;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly descZh: string;
  readonly descEn: string;
  readonly hotkey: string;
  readonly castKind: SkillCastKind;
  readonly targetFilter: TargetFilter;
  readonly cooldownSec: number;
  readonly channelSec: number;
  readonly range: number;
  readonly radius: number;
  readonly costGold: number;
  readonly maxCharges: number;
  readonly atlas: SkillAtlasIndex;
  readonly atlasSlot: number; // col = 4 => 4, 9, 14, 19, 24
}

export interface WardDef {
  readonly kind: "ward_obs" | "ward_sentry";
  readonly index: 0 | 1;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly hotkey: "Z" | "X";
  readonly cost: number;
  readonly maxCarry: number;
  readonly sightRadius: number;
  readonly trueSightRadius: number;
  readonly lifetimeSec: number;
  readonly placeRange: number;
  readonly hitsToDestroy: number;
  readonly killBountyGold: number;
  readonly color: string;
  readonly descZh: string;
  readonly descEn: string;
}

export interface UtilityAtlasEntry {
  readonly id: HudActionIconKind;
  readonly nameZh: string;
  readonly nameEn: string;
  readonly atlas: SkillAtlasIndex;
  readonly atlasSlot: number; // col = 4 => 4, 9, 14, 19, 24
  readonly visualPromptEn: string;
}

// ---------------------------------------------------------------------------
// 6. Control, Aiming & Target-Lock Contracts
// ---------------------------------------------------------------------------

export type TargetLockMode = "auto" | "hero" | "minion" | "tower";

export type TargetPriorityStrategy = "nearest" | "lowest_hp" | "lowest_pct";

export interface SkillAimPayload {
  readonly kind: SkillCastKind;
  readonly dirX: number;
  readonly dirZ: number;
  readonly targetX: number;
  readonly targetZ: number;
  readonly targetEntityId?: number;
  readonly canceled?: boolean;
}

export interface ActiveAimPreview {
  readonly active: boolean;
  readonly sourceKind: "skill" | "item" | "utility";
  readonly slotIndex: number;
  readonly castKind: SkillCastKind;
  readonly targetFilter: TargetFilter;
  readonly originX: number;
  readonly originZ: number;
  readonly targetX: number;
  readonly targetZ: number;
  readonly dirX: number;
  readonly dirZ: number;
  readonly range: number;
  readonly radius: number;
  readonly width: number;
  readonly coneAngleDeg: number;
  readonly lockedEntityId: number | null;
  readonly isOutOfRange: boolean;
  readonly isBlocked: boolean;
  readonly isCanceling: boolean;
  readonly colorHex: string;
}

// ---------------------------------------------------------------------------
// 7. Simulation Entity & Event Snapshots
// ---------------------------------------------------------------------------

export type UnitKind =
  | "hero"
  | "creep"
  | "ranged"
  | "tower"
  | "core"
  | "beast"
  | "ward"
  | "turret"
  | "guardian";

export interface UnitEntity {
  readonly id: number;
  readonly kind: UnitKind;
  readonly team: FactionId;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly shield: number;
  readonly damage: number;
  readonly armor: number;
  readonly range: number;
  readonly moveSpeed: number;
  readonly currentSpeed: number;
  readonly bodyRadius: number;
  readonly visionRadius: number;
  readonly dead: boolean;
  readonly visibleToPlayer: boolean;
  readonly elevationTier: ElevationTier;
  readonly stunned: boolean;
  readonly slowed: boolean;
  readonly silenced: boolean;
  readonly rooted: boolean;
  readonly taunted: boolean;
  readonly invisible: boolean;
  readonly ccImmune: boolean;
  readonly attackAnimProgress: number; // -1 when idle, 0..1 during swing
  readonly castAnimProgress: number; // -1 when idle, 0..1 during cast
  readonly castAnimSlot: number;
  readonly hitFlash: number; // 0..1
  readonly deathProgress: number; // 0..1
}

export interface HeroEntity extends UnitEntity {
  readonly kind: "hero";
  readonly heroId: string;
  readonly heroIndex: number;
  readonly isPlayer: boolean;
  readonly lane: LaneId;
  readonly mp: number;
  readonly maxMp: number;
  readonly level: number;
  readonly xp: number;
  readonly nextXp: number;
  readonly gold: number;
  readonly kills: number;
  readonly deaths: number;
  readonly assists: number;
  readonly cs: number;
  readonly denies: number;
  readonly streak: number;
  readonly respawnRemainingSec: number;
  readonly buybackCooldownSec: number;
  readonly buybackCost: number;
  readonly skillPoints: number;
  readonly trainingPoints: number;
  readonly skillRanks: readonly [number, number, number, number];
  readonly skillCooldowns: readonly [number, number, number, number];
  readonly buildIndex: 0 | 1;
  readonly talents: readonly [-1 | 0 | 1, -1 | 0 | 1, -1 | 0 | 1, -1 | 0 | 1];
  readonly itemIds: readonly string[];
  readonly itemCooldowns: readonly number[];
  readonly wardCharges: readonly [number, number];
  readonly recallRemainingSec: number;
  readonly hasRebirth: boolean;
  readonly hasBossSiegeBuff: boolean;
  readonly hasTimeAnchor: boolean;
  readonly timeAnchorPos: Vec2 | null;
  readonly timeAnchorRemainingSec: number;
  /** Arcane Duelist Mark (Lucian Q); field name preserved for Wave 1A sim compatibility. */
  readonly hasInkMark: boolean;
  readonly hasTimeTrail: boolean;
  readonly timeTrailPos: Vec2 | null;
  readonly utilityCooldowns: Readonly<Record<UtilityKind, number>>;
  readonly targetId?: number | null;
  readonly aiStateLabel: string;
}

export interface MinionEntity extends UnitEntity {
  readonly kind: "creep" | "ranged" | "turret" | "guardian";
  readonly lane: LaneId;
  readonly ownerId: number | null;
  readonly expiresInSec: number | null;
}

export interface TowerEntity extends UnitEntity {
  readonly kind: "tower";
  readonly lane: LaneId;
  readonly tier: TowerTier;
  readonly protectedByOuter: boolean;
  readonly escortedByEnemyMinions: boolean;
  readonly siegeReductionPct: number;
  readonly targetId: number | null;
}

export interface CoreEntity extends UnitEntity {
  readonly kind: "core";
  readonly protectedByTowers: boolean;
  readonly targetId: number | null;
}

export interface NeutralEntity extends UnitEntity {
  readonly kind: "beast";
  readonly neutralKind: NeutralKindIndex;
  readonly campId: number;
  readonly isBoss: boolean;
}

export interface RuneEntity {
  readonly id: number;
  readonly kind: RuneKind;
  readonly nameZh: string;
  readonly nameEn?: string;
  readonly color: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly active: boolean;
  readonly readyInSec: number;
  readonly visibleToPlayer?: boolean;
}

export interface WardEntity extends UnitEntity {
  readonly kind: "ward";
  readonly wardKind: "ward_obs" | "ward_sentry";
  readonly ownerId: number;
  readonly expiresInSec: number;
  readonly trueSightRadius: number;
}

export interface ProjectileEntity {
  readonly id: number;
  readonly sourceId: number;
  readonly targetId: number | null;
  readonly team: FactionId;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly targetX: number;
  readonly targetZ: number;
  readonly progress: number;
  readonly colorHex: string;
  readonly radius: number;
  readonly isSpell: boolean;
}

export interface ZoneEffectEntity {
  readonly id: number;
  readonly sourceId: number;
  readonly team: FactionId;
  readonly decalKey: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly remainingSec: number;
  readonly durationSec: number;
  readonly colorHex: string;
  readonly isHostileToPlayer: boolean;
}

export type VfxEventKind =
  | "attack"
  | "hit"
  | "cast"
  | "beam"
  | "pulse"
  | "field"
  | "slam"
  | "item"
  | "parry"
  | "echo"
  | "frost_trail"
  | "heal"
  | "level_up"
  | "spawn"
  | "recall"
  | "ward"
  | "summon"
  | "rune"
  | "buyback"
  | "rebirth"
  | "death"
  | "kill"
  | "miss";

export interface VfxEvent {
  readonly id: number;
  readonly kind: VfxEventKind;
  readonly time: number;
  readonly sourceId: number;
  readonly targetId: number | null;
  readonly team: FactionId;
  readonly heroIndex: number | null;
  readonly x: number;
  readonly z: number;
  readonly fromX: number;
  readonly fromZ: number;
  readonly radius: number;
  readonly durationSec: number;
  readonly colorHex: string;
  readonly slotIndex?: number;
  readonly isLine?: boolean;
  readonly isJump?: boolean;
  readonly isCrit?: boolean;
  readonly itemEffectKey?: ItemActiveEffectKey;
  readonly buildIndex?: 0 | 1;
  readonly absorbed?: number;
  readonly isMajorUnit?: boolean;
  readonly sourceKind?: UnitKind;
  readonly targetKind?: UnitKind;
}

export type DamagePopupKind = "phys" | "magic" | "crit" | "heal" | "shield" | "gold" | "miss" | "deny";

export interface DamagePopupEvent {
  readonly id: number;
  readonly kind: DamagePopupKind;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly text: string;
  readonly colorHex: string;
  readonly createdAt: number;
}

export type AudioEventKind =
  | "attack_melee"
  | "attack_ranged"
  | "hit"
  | "crit"
  | "skill_cast"
  | "ult_cast"
  | "item_use"
  | "heal"
  | "level_up"
  | "kill"
  | "shutdown"
  | "tower_fall"
  | "boss_awaken"
  | "boss_slain"
  | "rune_pickup"
  | "gold_coin"
  | "buy_item"
  | "recall"
  | "ward_place"
  | "ui_click"
  | "victory"
  | "defeat";

export interface AudioEvent {
  readonly id: number;
  readonly kind: AudioEventKind;
  readonly x: number;
  readonly z: number;
  readonly own: boolean;
  readonly incoming: boolean;
  readonly intensity: number;
  readonly heroIndex?: number | null;
  readonly slotIndex?: number;
  readonly durationSec?: number;
  readonly amount?: number;
  readonly isCrit?: boolean;
  readonly absorbed?: number;
  readonly rawType?: string;
  readonly sourceKind?: UnitKind;
  readonly targetKind?: UnitKind;
  readonly killerTeam?: FactionId;
  readonly victimTeam?: FactionId;
  readonly itemEffectKey?: string;
  readonly streak?: number;
  readonly multiKill?: number;
  readonly firstBlood?: boolean;
  readonly isShutdown?: boolean;
}

export interface KillFeedEvent {
  readonly id: number;
  readonly time: number;
  readonly killerNameZh: string;
  readonly killerNameEn?: string;
  readonly killerTeam: FactionId;
  readonly killerHeroIndex: number | null;
  readonly victimNameZh: string;
  readonly victimNameEn?: string;
  readonly victimTeam: FactionId;
  readonly victimHeroIndex: number | null;
  readonly bountyGold: number;
  readonly streak: number;
  readonly isShutdown: boolean;
  readonly isObjective: boolean;
  readonly summaryZh: string;
  readonly summaryEn?: string;
}

// ---------------------------------------------------------------------------
// 8. Simulation Commands & Engine Interface (Wave 1A Contract)
// ---------------------------------------------------------------------------

export type SimCommand =
  | { readonly type: "set_move_vector"; readonly vx: number; readonly vz: number }
  | { readonly type: "clear_move_vector" }
  | { readonly type: "move_to"; readonly x: number; readonly z: number; readonly attackMove?: boolean }
  | { readonly type: "basic_attack"; readonly filter: TargetLockMode; readonly targetEntityId?: number }
  | { readonly type: "cast_skill"; readonly slot: SkillSlotIndex; readonly aim: SkillAimPayload }
  | { readonly type: "cast_utility"; readonly kind: UtilityKind; readonly aim?: SkillAimPayload }
  | { readonly type: "use_active_item"; readonly invSlot: number; readonly aim?: SkillAimPayload }
  | { readonly type: "buy_item"; readonly itemId: string }
  | { readonly type: "sell_item"; readonly invSlot: number }
  | { readonly type: "undo_purchase" }
  | { readonly type: "buy_ward"; readonly wardKind: "ward_obs" | "ward_sentry" }
  | { readonly type: "reorder_item"; readonly fromSlot: number; readonly toSlot: number }
  | { readonly type: "level_up_skill"; readonly slot: SkillSlotIndex | 4 }
  | { readonly type: "select_build"; readonly buildIndex: 0 | 1 }
  | { readonly type: "select_talent"; readonly tierIndex: 0 | 1 | 2 | 3; readonly choiceIndex: 0 | 1 }
  | { readonly type: "buyback" }
  | { readonly type: "stop" }
  | { readonly type: "march_lane" }
  | { readonly type: "set_auto"; readonly enabled: boolean }
  | { readonly type: "set_target_priority"; readonly strategy: TargetPriorityStrategy };

export interface SimActionResult {
  readonly ok: boolean;
  readonly reasonZh?: string;
  readonly reasonEn?: string;
}

export interface MatchInitOptions {
  readonly playerHeroId: string;
  readonly playerLane: LaneId;
  readonly playerBuildIndex: 0 | 1;
  readonly paceId: PacePresetId;
  readonly difficultyId: AiDifficultyId;
  readonly seed: number;
  readonly autoPlay?: boolean;
  readonly autoLearn?: boolean;
  readonly mirrorMatch?: boolean;
  readonly locale?: Locale;
}

export interface HudSnapshot {
  readonly timeSec: number;
  readonly phaseSec: number;
  readonly duskFactor: number; // 0 = bright afternoon day, 1 = twilight dusk
  readonly winner: TeamId | null;
  readonly scores: readonly [number, number]; // [azure (Order Spire), vermilion (Crimson Citadel)]
  readonly autoPlay: boolean;
  readonly autoLearn: boolean;
  readonly targetLockMode: TargetLockMode;
  readonly targetPriority: TargetPriorityStrategy;
  readonly paceId: PacePresetId;
  readonly difficultyId: AiDifficultyId;
  readonly player: HeroEntity;
  readonly heroes: readonly HeroEntity[];
  readonly towers: readonly TowerEntity[];
  readonly cores: readonly [CoreEntity, CoreEntity];
  readonly runes: readonly RuneEntity[];
  readonly bossAlive: boolean;
  readonly bossRespawnInSec: number;
  readonly canUndoPurchase: boolean;
  readonly killFeed: readonly KillFeedEvent[];
  readonly inspectedUnit: UnitEntity | null;
}

export interface CampOverlayInfo {
  readonly id: number;
  readonly x: number;
  readonly z: number;
  readonly stacks: number;
  readonly spawnInSec: number;
  readonly visible: boolean;
}

export interface RenderSnapshot {
  readonly timeSec: number;
  readonly duskFactor: number;
  readonly winner: TeamId | null;
  readonly playerId: number;
  readonly heroes: readonly HeroEntity[];
  readonly minions: readonly MinionEntity[];
  readonly towers: readonly TowerEntity[];
  readonly cores: readonly [CoreEntity, CoreEntity];
  readonly neutrals: readonly NeutralEntity[];
  readonly wards: readonly WardEntity[];
  readonly runes: readonly RuneEntity[];
  readonly projectiles: readonly ProjectileEntity[];
  readonly zones: readonly ZoneEffectEntity[];
  readonly vfxEvents: readonly VfxEvent[];
  readonly damagePopups: readonly DamagePopupEvent[];
  readonly audioEvents: readonly AudioEvent[];
  readonly camps?: readonly CampOverlayInfo[];
  readonly bossRespawnInSec?: number;
  readonly bossAlive?: boolean;
  readonly playerRuneLockSec?: number;
  readonly inspectedUnitId?: number | null;
  readonly orderTargetId?: number | null;
  readonly fogGrid?: Uint8Array | null;
  readonly exploredGrid?: Uint8Array | null;
}

export interface ISimEngine {
  readonly topology: MapTopology;
  reset(options: MatchInitOptions): void;
  setMoveVector(vx: number, vz: number): void;
  clearMoveVector(): void;
  issueMoveTo(x: number, z: number, attackMove?: boolean): SimActionResult;
  issueBasicAttack(filter: TargetLockMode, targetEntityId?: number): SimActionResult;
  castSkill(slot: SkillSlotIndex, aim: SkillAimPayload): SimActionResult;
  castUtility(kind: UtilityKind, aim?: SkillAimPayload): SimActionResult;
  useActiveItem(invSlot: number, aim?: SkillAimPayload): SimActionResult;
  buyItem(itemId: string): SimActionResult;
  sellItem(invSlot: number): SimActionResult;
  undoLastPurchase(): SimActionResult;
  buyWard(wardKind: "ward_obs" | "ward_sentry"): SimActionResult;
  reorderItem(fromSlot: number, toSlot: number): SimActionResult;
  levelUpSkill(slot: SkillSlotIndex | 4): SimActionResult;
  selectBuild(buildIndex: 0 | 1): SimActionResult;
  selectTalent(tierIndex: 0 | 1 | 2 | 3, choiceIndex: 0 | 1): SimActionResult;
  buyback(): SimActionResult;
  stop(): SimActionResult;
  marchLane(): SimActionResult;
  setAutoPlay(enabled: boolean): void;
  setAutoLearn(enabled: boolean): void;
  setTargetLockMode(mode: TargetLockMode): void;
  setTargetPriority(strategy: TargetPriorityStrategy): void;
  step(dt: number): void;
  getHudSnapshot(): HudSnapshot;
  getRenderSnapshot(): RenderSnapshot;
  consumeEvents(): {
    readonly vfx: readonly VfxEvent[];
    readonly popups: readonly DamagePopupEvent[];
    readonly audio: readonly AudioEvent[];
  };
}

// ---------------------------------------------------------------------------
// 9. Renderer, Input, HUD & Template Config Contracts (Wave 1B / 1C)
// ---------------------------------------------------------------------------

export interface ScreenPoint {
  readonly x: number;
  readonly y: number;
  readonly visible: boolean;
}

export interface IRendererHost {
  mount(container: HTMLElement, theme: RunespireTheme, topology: MapTopology): Promise<void>;
  resize(width: number, height: number): void;
  render(snapshot: RenderSnapshot, dt: number, aimPreview: ActiveAimPreview | null): void;
  setCameraFocus(x: number, z: number): void;
  setCameraFollow(enabled: boolean): void;
  adjustCameraZoom(delta: number): void;
  panCamera(dxWorld: number, dzWorld: number): void;
  screenToWorld(clientX: number, clientY: number): Vec2 | null;
  worldToScreen(x: number, y: number, z: number): ScreenPoint;
  pickEntityAtScreen(clientX: number, clientY: number, filter?: (u: UnitEntity) => boolean): UnitEntity | null;
  dispose(): void;
}

export interface InputCallbacks {
  readonly onCommand: (cmd: SimCommand) => void;
  readonly onAimPreviewChange: (preview: ActiveAimPreview | null) => void;
  readonly onInspectUnit: (unitId: number | null) => void;
  readonly onTogglePanel: (panel: "shop" | "growth" | "scoreboard" | "pause" | "guide" | null) => void;
  readonly onCameraRecenter: () => void;
  readonly onCameraPan: (dxWorld: number, dzWorld: number) => void;
  readonly onCameraZoom: (delta: number) => void;
}

export interface IInputController {
  attach(viewportEl: HTMLElement, renderer: IRendererHost, sim: ISimEngine, callbacks: InputCallbacks): void;
  setAimingSkill(slot: SkillSlotIndex | null): void;
  setAimingItem(invSlot: number | null): void;
  setAimingUtility(kind: UtilityKind | null): void;
  cancelAiming(): void;
  update(dt: number): void;
  getActiveAimPreview(): ActiveAimPreview | null;
  detach(): void;
}

export type ToastTone = "info" | "warn" | "emerald" | "gold" | "danger";

export interface IHudView {
  mount(rootEl: HTMLElement, theme: RunespireTheme, locale?: Locale): void;
  setLocale?(locale: Locale): void;
  update(snapshot: HudSnapshot, aimPreview: ActiveAimPreview | null): void;
  showToast(message: string, tone?: ToastTone): void;
  openPanel(panel: "shop" | "growth" | "scoreboard" | "pause" | "guide" | null): void;
  getActivePanel(): "shop" | "growth" | "scoreboard" | "pause" | "guide" | null;
  dispose(): void;
}

export interface TemplateConfigSpec {
  readonly key: string;
  readonly label: string;
  readonly labelZh?: string;
  readonly labelEn?: string;
  readonly type: "number" | "boolean" | "string";
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly defaultValue: number | boolean | string;
  readonly category: "feel" | "presentation" | "gameplay";
}

export interface TemplateConfig {
  readonly schemaVersion: 1;
  readonly specs: readonly TemplateConfigSpec[];
  readonly values: {
    readonly cameraDistance: number;
    readonly cameraPitchDeg: number;
    readonly paceIndex: number;
    readonly difficultyIndex: number;
    readonly fogDensity: number;
    readonly vfxIntensity: number;
    readonly smartCast: boolean;
  };
}
