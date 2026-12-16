import { z } from "zod";
import type { GlbRuntimeProfile, Model3dAssetTier } from "./media.js";

/** Rule version stamped onto every `Resolved3dAssetIntent` output for auditability and replay. */
export const MODEL3D_INTENT_RULE_VERSION = "3d-intent-v1";

const STANDARD_POLYCOUNT = 50_000 as const;
const HERO_POLYCOUNT = 100_000 as const;
const HERO_POLYCOUNT_THRESHOLD = 75_000;

export const MODEL3D_ASSET_STRUCTURES = ["static", "humanoid-tpose", "articulated-wheels"] as const;
export const Model3dAssetStructureSchema = z.enum(MODEL3D_ASSET_STRUCTURES);
export type Model3dAssetStructure = z.infer<typeof Model3dAssetStructureSchema>;

export const MODEL3D_ASSET_CATEGORIES = ["prop", "character", "vehicle"] as const;
export const Model3dAssetCategorySchema = z.enum(MODEL3D_ASSET_CATEGORIES);
export type Model3dAssetCategory = z.infer<typeof Model3dAssetCategorySchema>;

export const MODEL3D_INTENT_MANUAL_OVERRIDES = [
  "auto",
  "preserve_shape",
  "humanoid_tpose",
  "articulated_wheels",
] as const;
export const Model3dIntentManualOverrideSchema = z.enum(MODEL3D_INTENT_MANUAL_OVERRIDES);
export type Model3dIntentManualOverride = z.infer<typeof Model3dIntentManualOverrideSchema>;

export const MODEL3D_WHEEL_POLICIES = [
  "four_detached",
  "preserve_wheel_count",
  "none",
] as const;
export const Model3dWheelPolicySchema = z.enum(MODEL3D_WHEEL_POLICIES);
export type Model3dWheelPolicy = z.infer<typeof Model3dWheelPolicySchema>;

export const MODEL3D_INTENT_POSES = ["t-pose", "none"] as const;
export const Model3dIntentPoseSchema = z.enum(MODEL3D_INTENT_POSES);
export type Model3dIntentPose = z.infer<typeof Model3dIntentPoseSchema>;

export interface Resolve3dAssetIntentInput {
  readonly prompt?: string | undefined;
  readonly hasReferenceImage?: boolean | undefined;
  readonly slotRole?: string | undefined;
  readonly slotProfile?: string | undefined;
  readonly parentCategory?: Model3dAssetCategory | undefined;
  readonly manualOverride?: Model3dIntentManualOverride | undefined;
  readonly explicitPolycount?: number | undefined;
  readonly explicitTier?: Model3dAssetTier | undefined;
}

export const Resolved3dAssetIntentSchema = z
  .object({
    structure: Model3dAssetStructureSchema,
    mappedCategory: Model3dAssetCategorySchema,
    assetProfile: z.enum(["static", "animated-humanoid", "articulated-vehicle"]),
    assetTier: z.enum(["standard", "hero"]),
    targetPolycount: z.union([z.literal(STANDARD_POLYCOUNT), z.literal(HERO_POLYCOUNT)]),
    pose: Model3dIntentPoseSchema,
    preserveBaseOrShape: z.boolean(),
    wheelPolicy: Model3dWheelPolicySchema,
    reasons: z.array(z.string()),
    isManualOverride: z.boolean(),
    needsUserNotice: z.boolean(),
    ruleVersion: z.string().min(1),
  })
  .strict();

export interface Resolved3dAssetIntent {
  readonly structure: Model3dAssetStructure;
  readonly mappedCategory: Model3dAssetCategory;
  readonly assetProfile: GlbRuntimeProfile;
  readonly assetTier: Model3dAssetTier;
  readonly targetPolycount: 50_000 | 100_000;
  readonly pose: Model3dIntentPose;
  readonly preserveBaseOrShape: boolean;
  readonly wheelPolicy: Model3dWheelPolicy;
  readonly reasons: readonly string[];
  readonly isManualOverride: boolean;
  readonly needsUserNotice: boolean;
  readonly ruleVersion: string;
}

// ---------------------------------------------------------------------------
// Reference-image placeholder detection (never guess structure from UI fallback text)
// ---------------------------------------------------------------------------

const REFERENCE_PLACEHOLDER_PATTERNS: readonly RegExp[] = [
  /^(?:please\s+)?(?:generate|create|make|build|produce)\s+(?:a\s+|an\s+|the\s+)?(?:clean\s+)?(?:game[- ]?ready\s+)?3d\s+(?:model|asset)(?:\s+(?:matching|from|based\s+on|using)\s+(?:the\s+|this\s+|my\s+|uploaded\s+)?reference(?:\s+image)?)?(?:[\s,.;:!。，；！]*)$/i,
  /^(?:请)?(?:根据|按照|基于|用|使用)?(?:这张|该|上传的)?参考图(?:片)?(?:来)?(?:生成|制作|创建|建模)(?:一个|一款|干净的|游戏可用的)?\s*(?:3d|3D)?\s*(?:模型|素材|资产)?(?:[\s,.;:!。，；！]*)$/i,
];

const BOILERPLATE_NOISE_PATTERNS: readonly RegExp[] = [
  /,?\s*\bno\s+base,\s*no\s+pedestal,\s*no\s+stand\b/gi,
  /,?\s*\bgame[- ]?ready\s+clean\s+mid[- ]?poly\s+pbr\s+asset\b/gi,
  /,?\s*\bnatural\s+(?:upright|standing)\s+[at]-?pose(?:\s+facing\s+forward)?\b/gi,
];

export function isReferenceImagePlaceholderPrompt(prompt: string | undefined): boolean {
  const raw = (prompt ?? "").trim();
  if (!raw) return true;
  let stripped = raw;
  for (const re of BOILERPLATE_NOISE_PATTERNS) {
    stripped = stripped.replace(re, " ");
  }
  stripped = stripped.replace(/^[\s,.;:，。；：]+|[\s,.;:，。；：]+$/g, "").trim();
  if (!stripped) return true;
  return REFERENCE_PLACEHOLDER_PATTERNS.some((re) => re.test(stripped));
}

// ---------------------------------------------------------------------------
// Bilingual negation stripping (EN + CJK + mixed CN/EN)
// ---------------------------------------------------------------------------

const NEGATED_BASE_RE =
  /\b(?:no|without|sans|remove|removing|excluding)\s+(?:a\s+|an\s+|any\s+|the\s+)?(?:stone\s+|marble\s+|wooden\s+|wood\s+|metal\s+|display\s+)?(?:base|pedestal|plinth|stand|platform)s?\b|(?:不要|无|没有|没|不带|不含|去掉|去除|移除)(?:任何|石质|木质|展示)?(?:石座|底座|基座|台座|展台|支架)/gi;

const NEGATED_CHARACTER_RE =
  /\b(?:no|without|sans|excluding|exclude|minus|empty|unoccupied|vacant|not\s+(?:a|an|any|with))\s+(?:a\s+|an\s+|any\s+|the\s+|seated\s+|standing\s+|inside\s+|onboard\s+)?(?:(?:kart|go-?kart|car|race|racing|vehicle|ship|bike|moto)\s+)?(?:driver|racer|pilot|rider|character|person|human|figure|occupant|passenger|crew|humanoid|hero|man|woman|boy|girl)s?\b|\b(?:driverless|unmanned|pilotless|riderless|characterless)\b|(?:no|without)\s*(?:任何|一名|一个|坐着的)?\s*(?:卡丁车|赛车|汽车)?(?:车手|赛车手|驾驶员|司机|骑手|角色|人物|人形|乘客|乘员|主角|人)|(?:不要|不含|不包含|没有|没|无|非|勿带|不带|去掉|去除|移除|空着)\s*(?:任何|一名|一个|坐着的|里面的)?\s*(?:卡丁车|赛车|汽车)?(?:车手|赛车手|驾驶员|司机|骑手|角色|人物|人形|乘客|乘员|驾驶者|driver|racer|pilot|rider|character|person|human|occupant|passenger)|无人(?:驾驶|乘坐)?|空座舱|空驾驶舱|座舱无人|驾驶舱无人/gi;

const NEGATED_VEHICLE_RE =
  /\b(?:no|without|sans|excluding|exclude|minus|outside(?:\s+of)?|out\s+of|separate(?:d)?\s+from|not\s+(?:in|inside|on)(?:\s+(?:a|an|the))?)\s+(?:a\s+|an\s+|any\s+|the\s+|his\s+|her\s+|their\s+|racing\s+|toy\s+|player\s+)?(?:kart|go-?kart|car|race\s*car|racing\s*car|vehicle|truck|van|bus|jeep|suv|buggy|bike|motorcycle|motorbike|scooter|ship|spaceship|boat|plane|jet|tank|cockpit|mount|horse)s?\b|(?:no|without)\s*(?:一辆|一台|一架|这个|那个|这辆|那辆|这台|那台)?\s*(?:卡丁车|赛车|汽车|跑车|载具|车子|车辆|车|摩托|摩托车|飞船|船|战车|坐骑|马)|(?:不要|不含|不包含|没有|没|无|非|勿带|不带|去掉|去除|移除|脱离|离开)\s*(?:任何|一辆|一台|一架|这个|那个|这辆|那辆|这台|那台|他的|她的)?\s*(?:卡丁车|赛车|汽车|跑车|载具|车子|车辆|车|摩托|摩托车|飞船|快艇|船|战车|坐骑|战马|马|kart|go-?kart|car|vehicle|truck|bike|motorcycle|ship|boat|horse)/gi;

function stripNegations(prompt: string): {
  readonly cleanPrompt: string;
  readonly strippedNegatedCharacter: boolean;
  readonly strippedNegatedVehicle: boolean;
  readonly explicitNoBase: boolean;
} {
  const explicitNoBase = NEGATED_BASE_RE.test(prompt);
  NEGATED_BASE_RE.lastIndex = 0;

  let text = prompt.replace(NEGATED_BASE_RE, " ");

  const afterChar = text.replace(NEGATED_CHARACTER_RE, " ");
  const strippedNegatedCharacter = afterChar !== text;
  text = afterChar;

  const afterVeh = text.replace(NEGATED_VEHICLE_RE, " ");
  const strippedNegatedVehicle = afterVeh !== text;
  text = afterVeh;

  return {
    cleanPrompt: text.replace(/\s+/g, " ").trim(),
    strippedNegatedCharacter,
    strippedNegatedVehicle,
    explicitNoBase,
  };
}

// ---------------------------------------------------------------------------
// Preserve-shape / decorative / static / composite-pose detectors
// ---------------------------------------------------------------------------

const STATUE_OR_FIGURINE_RE =
  /\b(?:statue|sculpture|figurine|miniature|bust|monument|memorial|trophy|award|plaque|relief|totem|idol|gargoyle|mannequin|snow\s*globe|diorama|display\s+model|scale\s+model|collectible\s+figure|bobblehead|chess\s+piece|paperweight|bookend|plush(?:ie)?|stuffed\s+toy|dollhouse)\b|雕像|雕塑|石像|铜像|塑像|半身像|胸像|纪念碑|奖杯|手办|模型摆件|摆件|小摆件|桌面摆件|微缩模型|微缩景观|沙盘|图腾|神像|佛像|石狮|假人|模特架|水晶球|棋子|镇纸|书立|玩偶摆件|毛绒公仔|公仔摆件|盲盒摆件/i;

const ORNAMENT_OR_KEYCHAIN_RE =
  /\b(?:keychain|key\s*ring|keyring|key\s*fob|charm|pendant|necklace|earring|brooch|locket|amulet|talisman|badge|emblem|medallion|medal|coin|token|pin|magnet|fridge\s+magnet|ornament|trinket|souvenir|hanging\s+decor|bag\s+charm|phone\s+charm|backpack\s+charm)\b|挂件|钥匙扣|钥匙链|挂饰|吊坠|项链|耳环|胸针|徽章|勋章|奖牌|纪念币|硬币|冰箱贴|装饰挂件|包挂|手机挂绳|吊饰|小饰品|饰品|平安符|护身符|车挂|摆饰/i;

const EXPLICIT_BASE_OR_PEDESTAL_RE =
  /\b(?:(?:with|on|atop|mounted\s+on|standing\s+on|sitting\s+on)\s+(?:a\s+|an\s+|its\s+|the\s+)?(?:stone\s+|marble\s+|wooden\s+|wood\s+|metal\s+|bronze\s+|round\s+|square\s+|octagonal\s+|display\s+|carved\s+|rocky\s+)?(?:base|pedestal|plinth|stand|platform|diorama\s+base|mounting\s+base)|pedestal|plinth)\b|(?:带|带有|配有|附带|坐在|立在|站在|置于|放在|含|连带)(?:一块|一个|圆形|方形|石质|大理石|木质|金属|展示)?(?:石座|底座|基座|台座|展台|支架|托盘|托座)|石座|石质底座|大理石底座|展示底座|木质底座|雕刻底座|带底座|连底座|有底座/i;

const NON_STANDING_OR_ARTISTIC_POSE_RE =
  /\b(?:arms\s+crossed|crossed\s+arms|folding\s+arms|folded\s+arms|sitting|seated|kneeling|crouching|squatting|lying\s+down|reclining|prone|leaning|praying|meditating|lotus\s+pose|saluting|hugging|embracing|sleeping|curled\s+up|perched|action\s+pose|dynamic\s+pose|battle\s+pose|combat\s+pose|heroic\s+pose|victory\s+pose|dramatic\s+pose|mid-?air|jumping\s+pose)\b|双臂抱胸|抱胸|交叉双臂|双手抱胸|抱臂|坐姿|盘腿|打坐|跪姿|单膝跪|蹲姿|躺姿|卧姿|侧卧|斜靠|倚靠|祈祷姿势|敬礼|拥抱|动态姿势|战斗姿势|动作姿势|挥剑姿势|攻击姿势|腾空|跳跃姿势|半蹲|俯身|叉腰|托腮|背手/i;

const COMPOSITE_OR_MOUNTED_SUBJECT_RE =
  /\b(?:riding\s+(?:a\s+|an\s+|the\s+|his\s+|her\s+|their\s+|on\s+)?(?:horse|steed|warhorse|charger|dragon|wolf|lion|tiger|bear|unicorn|griffin|broomstick|broom|motorcycle|motorbike|bike|bicycle|scooter|mount|beast|creature|bull|elephant|camel|bird|eagle|kart|car|vehicle)|mounted\s+on|astride|on\s+horseback|horseback\s+(?:knight|warrior|archer|soldier|rider|hero)|(?:knight|warrior|archer|soldier|character|hero|girl|boy|man|woman|wizard|witch|rider|driver)\s+(?:on|riding|mounted\s+on|sitting\s+on|seated\s+(?:on|in)|inside)\s+(?:a\s+|an\s+|the\s+)?(?:horse|steed|warhorse|charger|dragon|wolf|lion|tiger|bear|unicorn|griffin|broomstick|motorcycle|motorbike|bike|bicycle|car|kart|vehicle|mount|beast|creature|throne|chair|bench|rock|pumpkin)|with\s+(?:a\s+|the\s+)?(?:driver|racer|pilot|rider|character)\s+(?:inside|seated|sitting|driving)|occupied\s+cockpit|seated\s+driver\s+inside|(?:two|three|pair\s+of|group\s+of)\s+(?:knights|warriors|soldiers|characters|people|figures|cars|karts)|dueling|fighting\s+each\s+other|back\s+to\s+back)\b|骑(?:着|在)?(?:马|战马|龙|飞龙|狼|狮|虎|熊|鹿|象|独角兽|扫帚|摩托|机车|自行车|单车|牛|羊|鸟|鹰|坐骑)|马背上的|龙背上的|骑马(?:的)?|骑龙(?:的)?|骑车(?:的)?|骑摩托(?:的)?|骑乘|策马|驾马|坐在(?:马|龙|椅子|王座|座椅|石头|车|卡丁车|驾驶座)(?:上|里|里面|内)|内置车手|车手坐在里面|含车手|坐着车手|(?:两个|两名|两位|一对|双人|一群)(?:骑士|战士|角色|人物|士兵)|对决|拥抱在一起|背靠背/i;

// ---------------------------------------------------------------------------
// Vehicle & Character subject classifiers
// ---------------------------------------------------------------------------

/** Air, space, water, hover, rail, and tracked craft that NEVER take 4 rotating road wheels. */
const NON_WHEELED_CRAFT_RE =
  /\b(?:spaceship|starship|spacecraft|starfighter|space\s+shuttle|shuttle|rocket|ufo|flying\s+saucer|drone|quadcopter|airplane|aeroplane|plane|aircraft|biplane|glider|jet|fighter\s*jet|bomber|helicopter|chopper|blimp|airship|zeppelin|dirigible|hovercraft|hover\s*bike|hoverbike|hover\s*car|hovercar|speeder|landspeeder|podracer|boat|speedboat|motorboat|powerboat|sailboat|sailing\s+ship|yacht|ship|warship|battleship|frigate|destroyer|cruiser|aircraft\s+carrier|flagship|pirate\s+ship|galleon|canoe|kayak|raft|rowboat|ferry|tugboat|trawler|catamaran|jet\s*ski|jetski|submarine|submersible|u-boat|hydrofoil|vessel|snowmobile|sled|sleigh|train|locomotive|tram|trolley|tank|panzer|half-?track|bulldozer|excavator|tracked\s+vehicle)\b|飞船|太空船|宇宙飞船|星舰|星际战舰|穿梭机|航天飞机|火箭|飞碟|无人机|飞机|客机|战机|战斗机|轰炸机|滑翔机|直升机|飞艇|气垫船|悬浮车|悬浮摩托|反重力车|反重力飞艇|飞行器|摩托艇|水上摩托|快艇|小船|帆船|游艇|轮船|货船|渔船|海盗船|战舰|军舰|驱逐舰|巡洋舰|航母|旗舰|主舰|独木舟|皮划艇|木筏|渡轮|潜艇|潜水艇|水翼船|龙舟|画舫|舢板|船|雪地摩托|雪橇|火车|列车|高铁|地铁|有轨电车|履带车|履带战车|推土机|挖掘机|坦克/i;

/** Explicit wheeled override for e.g. "轮式坦克" / "wheeled tank" / "八轮装甲车". */
const EXPLICIT_WHEELED_OVERRIDE_RE =
  /\b(?:wheeled\s+tank|wheeled\s+armored|wheel\s+drive|spinning\s+wheels|rotating\s+wheels|steerable\s+wheels|independent\s+wheels)\b|轮式坦克|轮式装甲|车轮可转|轮子可转|独立车轮|可转向车轮/i;

/** Wheeled vehicles whose natural wheel count is NOT 4 (1, 2, 3, 6, 8, 10+, multi-wheel). */
const NON_FOUR_WHEEL_VEHICLE_RE =
  /\b(?:motorcycle|motorbike|superbike|dirt\s*bike|chopper\s*bike|cruiser\s*bike|scooter|vespa|moped|bicycle|e-?bike|mountain\s+bike|road\s+bike|bmx|bike|tricycle|trike|tuk[- ]?tuk|rickshaw|unicycle|monowheel|(?:one|two|three|six|eight|ten|multi)[- ]?wheel(?:ed|er)?|(?:1|2|3|6|8|10|12|18)[- ]?wheel(?:ed|er)?|6x6|6×6|6wd|8x8|8×8|8wd|semi[- ]?truck|tractor[- ]?trailer|big\s+rig|mars\s+rover|lunar\s+rover)\b|(?<!水上|雪地)摩托车|(?<!水上|雪地)摩托(?!艇)|重机车|越野摩托|赛摩|机车|踏板车|电瓶车|电动车|自行车|单车|山地车|公路车|两轮车|双轮车|二轮车|三轮车|三轮摩托|侉子|蹦蹦车|黄包车|人力车|独轮车|单轮车|六轮|6轮|6x6|6×6|八轮|8轮|8x8|8×8|十轮|多轮|重型挂车|半挂卡车|半挂车|拖挂车|火星车|月球车/i;

/** Standard 4-wheel road / off-road / racing vehicles. */
const FOUR_WHEEL_VEHICLE_RE =
  /\b(?:kart|go-?kart|car|race\s*car|racing\s*car|sports\s*car|supercar|hypercar|formula\s*1|formula\s*one|f1\s*car|f1\s*racer|grand\s+prix\s+car|sedan|coupe|hatchback|convertible|roadster|limousine|taxi|cab|police\s*car|ambulance|fire\s*truck|firetruck|truck|pickup(?:\s*truck)?|monster\s*truck|dump\s*truck|van|minivan|camper\s*van|bus|school\s*bus|jeep|suv|off-?road(?:er|\s+vehicle|\s+car)?|buggy|dune\s*buggy|atv|quad\s*bike|rover|rally\s*car|drift\s*car|muscle\s*car|hot\s*rod|vintage\s*car|classic\s*car|armored\s+car|vehicle|automobile|wagon|carriage|golf\s*cart|forklift|tractor|four[- ]?wheel(?:ed|er)?|4[- ]?wheel(?:ed|er)?|4x4|4wd)\b|卡丁车|赛车|跑车|超跑|轿跑|方程式赛车|汽车|轿车|小汽车|出租车|警车|救护车|消防车|卡车|皮卡|货车|大脚车|泥头车|面包车|房车|巴士|公交车|校车|吉普车?|越野车|沙滩车|全地形车|拉力赛车|老爷车|装甲车|(?<!履带)战车|载具|四轮(?:车|越野车|摩托|赛车|驱动)|车模|车子|车辆|座驾|(?:这|那|一|某|每|整)(?:辆|台|部|个)车(?![库站道棚位牌手长挂间床厢轮胎灯窗门镜顶标漆辙轨票费祸队流距速展险龄])|(?:改|改装|新|旧|好|豪|神|快|小|飞|漂移|肌肉|概念|科幻|未来|复古|经典|街|主|爱)车(?![库站道棚位牌手长挂间床厢轮胎灯窗门镜顶标漆辙轨票费祸队流距速展险龄])|(?:我的|你的|主角的|玩家的|把)车(?![库站道棚位牌手长挂间床厢轮胎灯窗门镜顶标漆辙轨票费祸队流距速展险龄])/i;

/** Vehicle interior words and non-humanoid role modifiers that shouldn't falsely trigger humanoid detection. */
const VEHICLE_INTERIOR_FALSE_CHAR_RE =
  /\b(?:driver'?s\s+seat|driver\s+cockpit|steering\s+wheel|(?:hero|player|boss|protagonist)\s+(?:prop|asset|weapon|sword|shield|gun|rifle|bow|staff|car|race\s*car|racing\s*car|kart|go-?kart|vehicle|truck|bike|motorcycle|ship|spaceship|starship|boat|speedboat|plane|jet|tank|craft|dragon|beast|mount|statue|building|crate|chest)|(?:f1|formula\s*1|formula\s*one|pod|street|drift|rally)\s+racer)\b|驾驶座|驾驶位|驾驶舱|驾驶室|(?:主角|英雄|玩家|主控)(?:之)?(?:车|赛车|跑车|卡丁车|越野车|载具|摩托|摩托车|飞船|星舰|战舰|快艇|船|战机|飞机|坦克|战车|坐骑|武器|剑|刀|盾|枪|道具|装备|宝剑)|(?:巨龙|飞龙|蜘蛛|怪物|野兽|战舰|飞船|战车)BOSS|BOSS(?:战舰|飞船|战车|巨龙|载具)/gi;

/** Compound phrases whose syntactic head is a humanoid character despite naming a vehicle modifier. */
const COMPOUND_VEHICLE_HUMAN_HEAD_RE =
  /\b(?:kart|go-?kart|car|race|racing|formula\s*1|f1|rally|drift|ship|spaceship|starship|fighter|jet|plane|boat|truck|bus|taxi|mech|mecha|bike|moto|motorcycle|tank)\s+(?:driver|racer|pilot|rider|captain|commander|operator|mechanic|crew(?:man|member)?)\b|(?:卡丁车|赛车|跑车|汽车|飞船|星舰|战机|飞机|机甲|摩托|摩托车|卡车|货车|巴士|出租车|火车|坦克|船)?(?:赛车手|车手|驾驶员|飞行员|机师|船长|舰长|司机|骑手|车长)/i;

const NON_HUMANOID_ROBOT_OR_CREATURE_RE =
  /\b(?:vacuum\s+robot|robot\s+vacuum|robotic\s+arm|robot\s+arm|spider\s+robot|quadruped\s+robot|robot\s+dog|robot\s+cat|turret|sentry\s+gun)\b|扫地机器人|机械臂|四足机器人|蜘蛛机器人|机械狗|机器狗|机器猫|炮台|机枪塔/i;

const HUMANOID_SUBJECT_RE =
  /\b(?:humanoid|character|driver|racer|pilot|hero|heroine|protagonist|avatar|warrior|knight|paladin|barbarian|berserker|fighter|brawler|monk|martial\s+artist|samurai|ninja|shinobi|assassin|rogue|thief|ranger|archer|hunter|mage|wizard|sorcerer|sorceress|witch|warlock|priest|cleric|healer|necromancer|druid|soldier|trooper|marine|commando|sniper|guard|mercenary|pirate|captain|sailor|astronaut|cosmonaut|spaceman|adventurer|explorer|villager|npc|citizen|merchant|shopkeeper|blacksmith|chef|doctor|nurse|scientist|engineer|mechanic|police\s+officer|firefighter|detective|cowboy|sheriff|bandit|gangster|boss|champion|valkyrie|angel|demon|elf|dwarf|orc|goblin|skeleton|zombie|vampire|cyborg|android|humanoid\s+robot|biped(?:al)?\s+robot|battle\s+robot|mecha\s+pilot|person|human|man|woman|boy|girl|kid|child|teen|princess|prince|king|queen|emperor|empress|mascot|chibi|superhero|villain)\b|角色|人形|人物|车手|赛车手|驾驶员|飞行员|机师|主角|主人公|英雄|战姬|战士|骑士|圣骑士|武士|忍者|刺客|游侠|弓箭手|猎人|法师|魔法师|巫师|女巫|牧师|士兵|特种兵|卫兵|守卫|雇佣兵|海盗|船长|舰长|宇航员|航天员|冒险者|探险家|格斗家|拳击手|武僧|村民|路人|商人|铁匠|厨师|医生|护士|科学家|工程师|警察|消防员|侦探|牛仔|强盗|反派|天使|恶魔|精灵|矮人|兽人|哥布林|骷髅兵|僵尸|吸血鬼|仿生人|生化人|人形机器人|战斗机器人|少女|少年|女孩|男孩|男人|女人|公主|王子|国王|女王|皇帝|吉祥物|超级英雄|小怪|敌兵|杂兵|小兵/i;

// ---------------------------------------------------------------------------
// Slot constraint classifiers (Priority 1)
// ---------------------------------------------------------------------------

const SLOT_ROLE_STATIC_RE =
  /(?:^|[/_\s.-])(?:prop|props|static|static[-_]?prop|env|environment|environment[-_]?prop|obstacle|barrier|barricade|crate|barrel|decor|decoration|statue|sculpture|building|house|tree|rock|weapon|sword|item|pickup|collectible|furniture|turret|debris|wreck)(?:$|[/_\s.-])|道具|静态|环境|场景|摆件|雕像|建筑|障碍|武器|收集物/i;

const SLOT_ROLE_CHARACTER_RE =
  /(?:^|[/_\s.-])(?:character|humanoid|avatar|humanoid[-_]?actor|actor[-_]?humanoid|driver|racer|pilot|fighter|warrior|knight|soldier|villager|protagonist|player[-_]?character|hero[-_]?character|npc[-_]?character)(?:$|[/_\s.-])|角色|人物|人形|车手|赛车手|驾驶员/i;

const SLOT_ROLE_WHEELED_VEHICLE_RE =
  /(?:^|[/_\s.-])(?:articulated[-_]?vehicle|wheeled[-_]?vehicle|vehicle|kart|go[-_]?kart|car|race[-_]?car|racing[-_]?car|sports[-_]?car|truck|buggy|jeep|suv|van|bus|rover|motorcycle|motorbike|bike)(?:$|[/_\s.-])|载具|赛车|卡丁车|汽车|越野车|摩托|车辆/i;

const SLOT_ROLE_NON_WHEELED_CRAFT_RE =
  /(?:^|[/_\s.-])(?:spaceship|starship|spacecraft|starfighter|boat|speedboat|ship|yacht|plane|airplane|jet|fighter[-_]?jet|helicopter|hovercraft|submarine|tank)(?:$|[/_\s.-])|飞船|星舰|快艇|战舰|飞机|战机|直升机|潜艇|坦克/i;

// ---------------------------------------------------------------------------
// Asset tier (50k standard vs 100k hero) classifiers
// ---------------------------------------------------------------------------

const STRONG_MOB_OR_FODDER_RE =
  /(?:^|[^a-z0-9])(?:minion|minions|mob|mobs|creep|creeps|grunt|grunts|goblin|goblins|slime|slimes|zombie|zombies|skeleton|skeletons|bandit|bandits|fodder|trash[-_\s]?mob|npc|villager|bystander|pedestrian)(?:$|[^a-z0-9])|敌兵|小怪|杂兵|喽啰|小兵|炮灰|路人|村民|普通(?:敌人|怪|NPC)/i;

const TRAFFIC_OR_WRECK_RE =
  /(?:^|[^a-z0-9])(?:traffic|parked|wreck|wrecked|wreckage|debris|ruin|ruins|obstacle|barrier|barricade|background|backdrop|env|environment)(?:$|[^a-z0-9])|路障|障碍物?|残骸|废墟|沉船|路边|停放|背景|交通流|路人车/i;

const ENEMY_PREFIX_RE = /(?:^|[^a-z0-9])(?:enemy|foe|hostile|rival)(?:$|[^a-z0-9])|敌方|敌人|敌军|反派/i;

const EXPLICIT_PLAYER_OR_HERO_RE =
  /(?:^|[^a-z0-9])(?:hero|heroes|player|protagonist|avatar|main[-_\s]?character|playable|player[-_\s]?controlled|champion|valkyrie|moba[-_\s]?hero|boss)(?:$|[^a-z0-9])|主角|主人公|玩家|自己开的|主载具|玩家载具|可操控|自机|主控|亲手驾驶|玩家驾驶|英雄|战姬|主车|首领|BOSS/i;

const PLAYABLE_RACER_OR_PILOT_RE =
  /\b(?:kart\s+driver|racing\s+driver|race\s+driver|f1\s+driver|fighter\s+pilot|starfighter\s+pilot|mech\s+pilot)\b|卡丁车(?:车手|赛车手|驾驶员)|赛车手|车手/i;

const CLOSEUP_OR_HERO_DETAIL_RE =
  /\b(?:close[- ]?up|closeup|hero[- ]?prop|hero[- ]?asset|centerpiece|focal\s+point|showcase\s+(?:piece|model|statue|asset)|museum[- ]?quality|highly\s+detailed|ultra[- ]?detailed|high[- ]?detail|intricately\s+(?:carved|sculpted|detailed)|fine\s+sculpt(?:ing|ed)?|finely\s+carved|masterpiece\s+sculpture)\b|近景|特写|精雕|精细雕刻|精雕细琢|高精度|高精|精细主体|精细展示|展示级|收藏级|博物馆级|主视觉|核心地标|焦点主体|近距展示/i;

const HERO_CRAFT_OR_VEHICLE_RE =
  /(?:^|[^a-z0-9])(?:f1|formula[-_\s]?1|formula[-_\s]?one|grand[-_\s]?prix|race[-_\s]?car|racing[-_\s]?car|sports[-_\s]?car|supercar|hypercar|kart|go[-_\s]?kart|racer|starfighter|spaceship|starship|spacecraft|battleship|warship|flagship|speedboat|sailboat|yacht|pirate[-_\s]?ship|mecha|mech|fighter[-_\s]?jet|chariot|hovercraft|tank|motorcycle|motorbike|superbike|off[-_\s]?road(?:er|\s+vehicle|\s+car|\s+truck)?|6x6|8x8|player[-_\s]?(?:car|vehicle|ship|boat|craft|bike|tank)|hero[-_\s]?(?:car|vehicle|ship|boat|craft|bike|tank))(?:$|[^a-z0-9])|方程式|赛车|跑车|超跑|卡丁车|战车|坦克|飞船|太空船|星舰|战机|战舰|旗舰|帆船|快艇|海盗船|机甲|座驾|摩托艇|主舰|摩托车|越野车/i;

function categoryToStructure(category: Model3dAssetCategory): Model3dAssetStructure {
  if (category === "character") return "humanoid-tpose";
  if (category === "vehicle") return "articulated-wheels";
  return "static";
}

function structureToCategory(structure: Model3dAssetStructure): Model3dAssetCategory {
  if (structure === "humanoid-tpose") return "character";
  if (structure === "articulated-wheels") return "vehicle";
  return "prop";
}

function structureToProfile(structure: Model3dAssetStructure): GlbRuntimeProfile {
  if (structure === "humanoid-tpose") return "animated-humanoid";
  if (structure === "articulated-wheels") return "articulated-vehicle";
  return "static";
}

function parseSlotProfile(slotProfile: string | undefined): Model3dAssetStructure | undefined {
  const normalized = (slotProfile ?? "").trim().toLowerCase();
  if (!normalized) return undefined;
  if (
    normalized === "animated-humanoid" ||
    normalized === "humanoid" ||
    normalized === "humanoid-tpose" ||
    normalized === "humanoid_tpose" ||
    normalized === "character"
  ) {
    return "humanoid-tpose";
  }
  if (
    normalized === "articulated-vehicle" ||
    normalized === "articulated-wheels" ||
    normalized === "articulated_wheels" ||
    normalized === "vehicle"
  ) {
    return "articulated-wheels";
  }
  if (
    normalized === "static" ||
    normalized === "prop" ||
    normalized === "preserve_shape" ||
    normalized === "preserve-shape"
  ) {
    return "static";
  }
  return undefined;
}

function parseSlotRoleConstraint(slotRole: string | undefined): {
  readonly structure: Model3dAssetStructure;
  readonly reason: string;
  readonly nonWheeledCraft?: boolean;
} | undefined {
  const raw = (slotRole ?? "").trim();
  if (!raw) return undefined;
  const hasStatic = SLOT_ROLE_STATIC_RE.test(raw);
  const hasCharacter = SLOT_ROLE_CHARACTER_RE.test(raw);
  const hasWheeled = SLOT_ROLE_WHEELED_VEHICLE_RE.test(raw);
  const hasNonWheeled = SLOT_ROLE_NON_WHEELED_CRAFT_RE.test(raw);

  if (hasStatic && !hasCharacter && !hasWheeled && !hasNonWheeled) {
    return { structure: "static", reason: "slot_role_static" };
  }
  if (hasNonWheeled && !hasCharacter && !hasWheeled) {
    return { structure: "static", reason: "slot_role_non_wheeled_craft", nonWheeledCraft: true };
  }
  if (hasCharacter && !hasWheeled) {
    return { structure: "humanoid-tpose", reason: "slot_role_character" };
  }
  if (hasWheeled && !hasCharacter) {
    return { structure: "articulated-wheels", reason: "slot_role_vehicle" };
  }
  if (hasCharacter && hasWheeled) {
    // Disambiguate e.g. "kart_driver" vs "driverless_kart"
    if (COMPOUND_VEHICLE_HUMAN_HEAD_RE.test(raw)) {
      return { structure: "humanoid-tpose", reason: "slot_role_character" };
    }
    return { structure: "articulated-wheels", reason: "slot_role_vehicle" };
  }
  return undefined;
}

function detectWheelPolicyForWheeledVehicle(cleanPrompt: string, slotRole?: string): Model3dWheelPolicy {
  const combined = `${slotRole ?? ""} ${cleanPrompt}`.trim();
  if (NON_FOUR_WHEEL_VEHICLE_RE.test(combined)) {
    return "preserve_wheel_count";
  }
  return "four_detached";
}

function detectPreserveShapeSignals(cleanPrompt: string, explicitNoBase: boolean): {
  readonly hasStatueOrFigurine: boolean;
  readonly hasOrnamentOrKeychain: boolean;
  readonly hasExplicitBase: boolean;
  readonly hasNonStandingPose: boolean;
  readonly hasCompositeOrMounted: boolean;
  readonly preserveBaseOrShape: boolean;
  readonly reasons: string[];
} {
  const hasStatueOrFigurine = STATUE_OR_FIGURINE_RE.test(cleanPrompt);
  const hasOrnamentOrKeychain = ORNAMENT_OR_KEYCHAIN_RE.test(cleanPrompt);
  const hasExplicitBase = !explicitNoBase && EXPLICIT_BASE_OR_PEDESTAL_RE.test(cleanPrompt);
  const hasNonStandingPose = NON_STANDING_OR_ARTISTIC_POSE_RE.test(cleanPrompt);
  const hasCompositeOrMounted = COMPOSITE_OR_MOUNTED_SUBJECT_RE.test(cleanPrompt);
  const reasons: string[] = [];
  if (hasStatueOrFigurine) reasons.push("decorative_statue_or_figurine");
  if (hasOrnamentOrKeychain) reasons.push("ornament_or_keychain");
  if (hasExplicitBase) reasons.push("explicit_base_or_pedestal");
  if (hasNonStandingPose) reasons.push("non_standing_or_artistic_pose");
  if (hasCompositeOrMounted) reasons.push("composite_or_mounted_subject");
  return {
    hasStatueOrFigurine,
    hasOrnamentOrKeychain,
    hasExplicitBase,
    hasNonStandingPose,
    hasCompositeOrMounted,
    preserveBaseOrShape: reasons.length > 0,
    reasons,
  };
}

function resolveTierAndPolycount(params: {
  readonly explicitTier?: Model3dAssetTier | undefined;
  readonly explicitPolycount?: number | undefined;
  readonly structure: Model3dAssetStructure;
  readonly cleanPrompt: string;
  readonly slotRole?: string | undefined;
  readonly isOrnamentOrKeychain: boolean;
  readonly isStatueOrFigurine: boolean;
  readonly isNonWheeledCraft: boolean;
  readonly isReferenceOnly: boolean;
}): {
  readonly assetTier: Model3dAssetTier;
  readonly targetPolycount: 50_000 | 100_000;
  readonly tierReason: string;
} {
  if (params.explicitTier === "hero") {
    return { assetTier: "hero", targetPolycount: HERO_POLYCOUNT, tierReason: "explicit_tier_hero" };
  }
  if (params.explicitTier === "standard") {
    return { assetTier: "standard", targetPolycount: STANDARD_POLYCOUNT, tierReason: "explicit_tier_standard" };
  }
  if (
    typeof params.explicitPolycount === "number" &&
    Number.isFinite(params.explicitPolycount) &&
    params.explicitPolycount > 0
  ) {
    const isHero = params.explicitPolycount >= HERO_POLYCOUNT_THRESHOLD;
    return {
      assetTier: isHero ? "hero" : "standard",
      targetPolycount: isHero ? HERO_POLYCOUNT : STANDARD_POLYCOUNT,
      tierReason: isHero ? "explicit_polycount_hero" : "explicit_polycount_standard",
    };
  }
  if (params.isReferenceOnly) {
    return { assetTier: "standard", targetPolycount: STANDARD_POLYCOUNT, tierReason: "reference_only_standard" };
  }

  const slotText = (params.slotRole ?? "").trim();
  const promptText = params.cleanPrompt;
  const combined = `${slotText} ${promptText}`.trim();

  const hasCloseupOrHeroDetail = CLOSEUP_OR_HERO_DETAIL_RE.test(combined);
  const hasExplicitPlayerOrHero = EXPLICIT_PLAYER_OR_HERO_RE.test(combined);
  const hasPlayableRacer = PLAYABLE_RACER_OR_PILOT_RE.test(combined);
  const hasStrongMob = STRONG_MOB_OR_FODDER_RE.test(combined);
  const hasTrafficOrWreck = TRAFFIC_OR_WRECK_RE.test(combined);
  const hasEnemyPrefix = ENEMY_PREFIX_RE.test(combined);

  // Closeup / finely sculpted centerpiece props (including statues) can promote to hero 100k.
  if (hasCloseupOrHeroDetail && !hasStrongMob) {
    return { assetTier: "hero", targetPolycount: HERO_POLYCOUNT, tierReason: "closeup_or_high_detail_hero" };
  }

  // Player-owned slot (non-prop, non-mob, non-enemy) promotes to hero 100k.
  if (
    slotText &&
    EXPLICIT_PLAYER_OR_HERO_RE.test(slotText) &&
    !SLOT_ROLE_STATIC_RE.test(slotText) &&
    !STRONG_MOB_OR_FODDER_RE.test(slotText) &&
    !ENEMY_PREFIX_RE.test(slotText)
  ) {
    return { assetTier: "hero", targetPolycount: HERO_POLYCOUNT, tierReason: "player_or_hero_slot" };
  }

  // Small ornaments/keychains and decorative statues stay 50k standard unless closeup/player-hero.
  if ((params.isOrnamentOrKeychain || params.isStatueOrFigurine) && !hasExplicitPlayerOrHero) {
    return { assetTier: "standard", targetPolycount: STANDARD_POLYCOUNT, tierReason: "decorative_prop_standard" };
  }

  // Fodder mobs / NPCs stay 50k standard.
  if (hasStrongMob) {
    return { assetTier: "standard", targetPolycount: STANDARD_POLYCOUNT, tierReason: "mob_or_npc_standard" };
  }

  // Enemy-prefixed assets stay 50k standard unless explicitly champion/boss/hero.
  if (hasEnemyPrefix && !hasExplicitPlayerOrHero) {
    return { assetTier: "standard", targetPolycount: STANDARD_POLYCOUNT, tierReason: "enemy_unit_standard" };
  }

  // Traffic / parked / wrecked / obstacle vehicles stay 50k standard unless explicitly player-driven.
  if (hasTrafficOrWreck && !hasExplicitPlayerOrHero) {
    return { assetTier: "standard", targetPolycount: STANDARD_POLYCOUNT, tierReason: "traffic_or_obstacle_standard" };
  }

  if (hasExplicitPlayerOrHero || hasPlayableRacer) {
    return { assetTier: "hero", targetPolycount: HERO_POLYCOUNT, tierReason: "hero_character_or_player_cue" };
  }

  if (params.structure === "articulated-wheels") {
    return { assetTier: "hero", targetPolycount: HERO_POLYCOUNT, tierReason: "articulated_vehicle_hero" };
  }

  if (params.isNonWheeledCraft && HERO_CRAFT_OR_VEHICLE_RE.test(combined)) {
    return { assetTier: "hero", targetPolycount: HERO_POLYCOUNT, tierReason: "hero_craft_vehicle" };
  }

  return { assetTier: "standard", targetPolycount: STANDARD_POLYCOUNT, tierReason: "default_standard" };
}

/**
 * Shared pure 3D asset intent resolver used across workbench, concept reference image
 * generation, and 3D provider execution so all stages share a single authoritative decision.
 *
 * Priority order:
 * 1. Explicit `parentCategory` or mandatory slot constraint (`slotProfile` / constrained `slotRole`)
 *    strictly inherits target structure and is never overridden by prompt text.
 * 2. Explicit `manualOverride` (other than `"auto"`) respects the user's manual correction.
 * 3. Free creation analyzes bilingual subjects, negations, decorative/static modifiers,
 *    composite/mounted subjects, and wheeled vs. non-wheeled vehicles.
 */
export function resolve3dAssetIntent(input: Resolve3dAssetIntentInput = {}): Resolved3dAssetIntent {
  const rawPrompt = (input.prompt ?? "").trim();
  const hasReferenceImage = input.hasReferenceImage === true;
  const isPlaceholderPrompt = isReferenceImagePlaceholderPrompt(rawPrompt);
  const { cleanPrompt, strippedNegatedCharacter, strippedNegatedVehicle, explicitNoBase } =
    stripNegations(rawPrompt);
  const preserveSignals = detectPreserveShapeSignals(cleanPrompt, explicitNoBase);
  const isNonWheeledCraftPrompt =
    NON_WHEELED_CRAFT_RE.test(cleanPrompt) &&
    !EXPLICIT_WHEELED_OVERRIDE_RE.test(cleanPrompt) &&
    !NON_FOUR_WHEEL_VEHICLE_RE.test(cleanPrompt);

  // -------------------------------------------------------------------------
  // Priority 1: parentCategory or mandatory slot constraint
  // -------------------------------------------------------------------------
  const slotProfileStructure = parseSlotProfile(input.slotProfile);
  const slotRoleConstraint = parseSlotRoleConstraint(input.slotRole);

  if (input.parentCategory || slotProfileStructure || slotRoleConstraint) {
    const structure: Model3dAssetStructure = input.parentCategory
      ? categoryToStructure(input.parentCategory)
      : (slotProfileStructure ?? slotRoleConstraint!.structure);
    const reasons: string[] = [];
    if (input.parentCategory) {
      reasons.push(`inherited_parent_category:${input.parentCategory}`);
    } else if (slotProfileStructure) {
      reasons.push(`slot_profile:${input.slotProfile!.trim()}`);
    } else if (slotRoleConstraint) {
      reasons.push(slotRoleConstraint.reason);
    }

    const wheelPolicy: Model3dWheelPolicy =
      structure === "articulated-wheels"
        ? detectWheelPolicyForWheeledVehicle(cleanPrompt, input.slotRole)
        : "none";
    const preserveBaseOrShape =
      structure === "static" &&
      (preserveSignals.preserveBaseOrShape ||
        (hasReferenceImage && isPlaceholderPrompt) ||
        input.slotProfile?.trim().toLowerCase() === "preserve_shape" ||
        input.slotProfile?.trim().toLowerCase() === "preserve-shape");
    if (preserveBaseOrShape) {
      reasons.push(...(preserveSignals.reasons.length > 0 ? preserveSignals.reasons : ["preserve_shape_static"]));
    }
    if (wheelPolicy === "preserve_wheel_count") {
      reasons.push("non_four_wheel_count_preserved");
    }

    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure,
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: preserveSignals.hasOrnamentOrKeychain,
      isStatueOrFigurine: preserveSignals.hasStatueOrFigurine,
      isNonWheeledCraft: Boolean(slotRoleConstraint?.nonWheeledCraft) || isNonWheeledCraftPrompt,
      isReferenceOnly: hasReferenceImage && isPlaceholderPrompt && !input.parentCategory && !slotProfileStructure,
    });
    reasons.push(tier.tierReason);

    return {
      structure,
      mappedCategory: structureToCategory(structure),
      assetProfile: structureToProfile(structure),
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: structure === "humanoid-tpose" ? "t-pose" : "none",
      preserveBaseOrShape,
      wheelPolicy,
      reasons,
      isManualOverride: false,
      needsUserNotice: false,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // -------------------------------------------------------------------------
  // Priority 2: Explicit user manual override (non-"auto")
  // -------------------------------------------------------------------------
  if (input.manualOverride && input.manualOverride !== "auto") {
    let structure: Model3dAssetStructure;
    let preserveBaseOrShape = false;
    let wheelPolicy: Model3dWheelPolicy = "none";
    const reasons: string[] = [`manual_override:${input.manualOverride}`];

    if (input.manualOverride === "preserve_shape") {
      structure = "static";
      preserveBaseOrShape = true;
    } else if (input.manualOverride === "humanoid_tpose") {
      structure = "humanoid-tpose";
    } else {
      structure = "articulated-wheels";
      wheelPolicy = detectWheelPolicyForWheeledVehicle(cleanPrompt, input.slotRole);
      if (wheelPolicy === "preserve_wheel_count") {
        reasons.push("non_four_wheel_count_preserved");
      }
    }

    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure,
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: preserveSignals.hasOrnamentOrKeychain,
      isStatueOrFigurine: preserveSignals.hasStatueOrFigurine,
      isNonWheeledCraft: isNonWheeledCraftPrompt,
      isReferenceOnly: hasReferenceImage && isPlaceholderPrompt,
    });
    reasons.push(tier.tierReason);

    return {
      structure,
      mappedCategory: structureToCategory(structure),
      assetProfile: structureToProfile(structure),
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: structure === "humanoid-tpose" ? "t-pose" : "none",
      preserveBaseOrShape,
      wheelPolicy,
      reasons,
      isManualOverride: true,
      needsUserNotice: false,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // -------------------------------------------------------------------------
  // Priority 3: Free creation semantic analysis
  // -------------------------------------------------------------------------

  // 3a. Reference image only (empty or UI placeholder prompt) -> NEVER guess pose/wheels!
  if (hasReferenceImage && isPlaceholderPrompt) {
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "static",
      cleanPrompt: "",
      slotRole: input.slotRole,
      isOrnamentOrKeychain: false,
      isStatueOrFigurine: false,
      isNonWheeledCraft: false,
      isReferenceOnly: true,
    });
    return {
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "none",
      preserveBaseOrShape: true,
      wheelPolicy: "none",
      reasons: ["reference_image_only_preserve_shape", tier.tierReason],
      isManualOverride: false,
      needsUserNotice: false,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // 3b. Empty prompt with no reference image -> neutral static default
  if (!cleanPrompt) {
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "static",
      cleanPrompt: "",
      slotRole: input.slotRole,
      isOrnamentOrKeychain: false,
      isStatueOrFigurine: false,
      isNonWheeledCraft: false,
      isReferenceOnly: false,
    });
    return {
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "none",
      preserveBaseOrShape: false,
      wheelPolicy: "none",
      reasons: ["empty_prompt_default_static", tier.tierReason],
      isManualOverride: false,
      needsUserNotice: false,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // 3c. Decorative statues, keychains/ornaments, explicit bases, non-standing poses,
  //     and composite/mounted subjects MUST stay static and preserve shape/base!
  if (preserveSignals.preserveBaseOrShape) {
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "static",
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: preserveSignals.hasOrnamentOrKeychain,
      isStatueOrFigurine: preserveSignals.hasStatueOrFigurine,
      isNonWheeledCraft: isNonWheeledCraftPrompt,
      isReferenceOnly: false,
    });
    return {
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "none",
      preserveBaseOrShape: true,
      wheelPolicy: "none",
      reasons: [...preserveSignals.reasons, tier.tierReason],
      isManualOverride: false,
      needsUserNotice: false,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // 3d. Subject classification after negation stripping
  const charPrompt = cleanPrompt.replace(VEHICLE_INTERIOR_FALSE_CHAR_RE, " ");
  const hasCompoundVehicleHumanHead = COMPOUND_VEHICLE_HUMAN_HEAD_RE.test(charPrompt);
  const hasNonHumanoidRobot = NON_HUMANOID_ROBOT_OR_CREATURE_RE.test(charPrompt);
  const hasHumanoidSubject = !hasNonHumanoidRobot && HUMANOID_SUBJECT_RE.test(charPrompt);

  const hasNonFourWheelVehicle = NON_FOUR_WHEEL_VEHICLE_RE.test(cleanPrompt);
  const hasFourWheelVehicle = FOUR_WHEEL_VEHICLE_RE.test(cleanPrompt);
  const hasExplicitWheeledCue = EXPLICIT_WHEELED_OVERRIDE_RE.test(cleanPrompt);
  const hasNonWheeledCraft = NON_WHEELED_CRAFT_RE.test(cleanPrompt);

  const reasons: string[] = [];
  if (strippedNegatedCharacter) reasons.push("negated_character_excluded");
  if (strippedNegatedVehicle) reasons.push("negated_vehicle_excluded");

  // Compound human-head subject (e.g. "kart driver，无车", "卡丁车赛车手", "spaceship pilot")
  if (hasCompoundVehicleHumanHead) {
    reasons.push("compound_humanoid_head_detected");
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "humanoid-tpose",
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: false,
      isStatueOrFigurine: false,
      isNonWheeledCraft: false,
      isReferenceOnly: false,
    });
    reasons.push(tier.tierReason);
    return {
      structure: "humanoid-tpose",
      mappedCategory: "character",
      assetProfile: "animated-humanoid",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "t-pose",
      preserveBaseOrShape: false,
      wheelPolicy: "none",
      reasons,
      isManualOverride: false,
      needsUserNotice: true,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // Non-wheeled craft (spaceship, speedboat, airplane, helicopter, submarine, jet ski, tracked tank)
  // NEVER receives 4 wheels — stays static with wheelPolicy="none" (while still eligible for hero 100k!).
  if (hasNonWheeledCraft && !hasNonFourWheelVehicle && !hasFourWheelVehicle && !hasExplicitWheeledCue && !hasHumanoidSubject) {
    reasons.push("non_wheeled_craft_no_wheels");
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "static",
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: false,
      isStatueOrFigurine: false,
      isNonWheeledCraft: true,
      isReferenceOnly: false,
    });
    reasons.push(tier.tierReason);
    return {
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "none",
      preserveBaseOrShape: false,
      wheelPolicy: "none",
      reasons,
      isManualOverride: false,
      needsUserNotice: false,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // Non-4-wheel wheeled vehicles (motorcycle, 6x6 off-road truck, 8x8, tricycle, scooter, bicycle)
  if (hasNonFourWheelVehicle && !hasHumanoidSubject) {
    reasons.push("non_four_wheel_vehicle_detected");
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "articulated-wheels",
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: false,
      isStatueOrFigurine: false,
      isNonWheeledCraft: false,
      isReferenceOnly: false,
    });
    reasons.push(tier.tierReason);
    return {
      structure: "articulated-wheels",
      mappedCategory: "vehicle",
      assetProfile: "articulated-vehicle",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "none",
      preserveBaseOrShape: false,
      wheelPolicy: "preserve_wheel_count",
      reasons,
      isManualOverride: false,
      needsUserNotice: true,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // Standard 4-wheel vehicles (car, kart, racing car, SUV, truck, buggy, jeep)
  if ((hasFourWheelVehicle || hasExplicitWheeledCue) && !hasHumanoidSubject) {
    const wheelPolicy: Model3dWheelPolicy = hasNonFourWheelVehicle ? "preserve_wheel_count" : "four_detached";
    reasons.push(
      wheelPolicy === "preserve_wheel_count"
        ? "non_four_wheel_vehicle_detected"
        : "four_wheel_vehicle_detected",
    );
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "articulated-wheels",
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: false,
      isStatueOrFigurine: false,
      isNonWheeledCraft: false,
      isReferenceOnly: false,
    });
    reasons.push(tier.tierReason);
    return {
      structure: "articulated-wheels",
      mappedCategory: "vehicle",
      assetProfile: "articulated-vehicle",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "none",
      preserveBaseOrShape: false,
      wheelPolicy,
      reasons,
      isManualOverride: false,
      needsUserNotice: true,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // Standalone humanoid character
  if (hasHumanoidSubject && !hasFourWheelVehicle && !hasNonFourWheelVehicle && !hasExplicitWheeledCue) {
    reasons.push("humanoid_character_detected");
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "humanoid-tpose",
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: false,
      isStatueOrFigurine: false,
      isNonWheeledCraft: false,
      isReferenceOnly: false,
    });
    reasons.push(tier.tierReason);
    return {
      structure: "humanoid-tpose",
      mappedCategory: "character",
      assetProfile: "animated-humanoid",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "t-pose",
      preserveBaseOrShape: false,
      wheelPolicy: "none",
      reasons,
      isManualOverride: false,
      needsUserNotice: true,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // Both humanoid AND vehicle mentioned without negation or compound human-head
  // (e.g. "player kart with sporty decals" where "player" matched humanoid? Wait: "player" is NOT in HUMANOID_SUBJECT_RE!
  // If an explicit character AND explicit vehicle appear together, treat as composite scene -> preserve shape unless explicit wheeled cue.)
  if (hasHumanoidSubject && (hasFourWheelVehicle || hasNonFourWheelVehicle || hasExplicitWheeledCue)) {
    if (hasExplicitWheeledCue) {
      const wheelPolicy: Model3dWheelPolicy = hasNonFourWheelVehicle ? "preserve_wheel_count" : "four_detached";
      reasons.push("explicit_wheeled_vehicle_priority");
      const tier = resolveTierAndPolycount({
        explicitTier: input.explicitTier,
        explicitPolycount: input.explicitPolycount,
        structure: "articulated-wheels",
        cleanPrompt,
        slotRole: input.slotRole,
        isOrnamentOrKeychain: false,
        isStatueOrFigurine: false,
        isNonWheeledCraft: false,
        isReferenceOnly: false,
      });
      reasons.push(tier.tierReason);
      return {
        structure: "articulated-wheels",
        mappedCategory: "vehicle",
        assetProfile: "articulated-vehicle",
        assetTier: tier.assetTier,
        targetPolycount: tier.targetPolycount,
        pose: "none",
        preserveBaseOrShape: false,
        wheelPolicy,
        reasons,
        isManualOverride: false,
        needsUserNotice: true,
        ruleVersion: MODEL3D_INTENT_RULE_VERSION,
      };
    }
    reasons.push("ambiguous_humanoid_vehicle_composite_preserve_shape");
    const tier = resolveTierAndPolycount({
      explicitTier: input.explicitTier,
      explicitPolycount: input.explicitPolycount,
      structure: "static",
      cleanPrompt,
      slotRole: input.slotRole,
      isOrnamentOrKeychain: false,
      isStatueOrFigurine: false,
      isNonWheeledCraft: false,
      isReferenceOnly: false,
    });
    reasons.push(tier.tierReason);
    return {
      structure: "static",
      mappedCategory: "prop",
      assetProfile: "static",
      assetTier: tier.assetTier,
      targetPolycount: tier.targetPolycount,
      pose: "none",
      preserveBaseOrShape: true,
      wheelPolicy: "none",
      reasons,
      isManualOverride: false,
      needsUserNotice: false,
      ruleVersion: MODEL3D_INTENT_RULE_VERSION,
    };
  }

  // Fallback: static prop / environment / creature / object
  reasons.push("default_static_prop");
  const tier = resolveTierAndPolycount({
    explicitTier: input.explicitTier,
    explicitPolycount: input.explicitPolycount,
    structure: "static",
    cleanPrompt,
    slotRole: input.slotRole,
    isOrnamentOrKeychain: false,
    isStatueOrFigurine: false,
    isNonWheeledCraft: false,
    isReferenceOnly: false,
  });
  reasons.push(tier.tierReason);
  return {
    structure: "static",
    mappedCategory: "prop",
    assetProfile: "static",
    assetTier: tier.assetTier,
    targetPolycount: tier.targetPolycount,
    pose: "none",
    preserveBaseOrShape: false,
    wheelPolicy: "none",
    reasons,
    isManualOverride: false,
    needsUserNotice: false,
    ruleVersion: MODEL3D_INTENT_RULE_VERSION,
  };
}
