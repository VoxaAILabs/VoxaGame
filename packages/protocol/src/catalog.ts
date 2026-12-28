import { LOCAL_HARBOR_POST_SKELETON_ID } from "./local-playable-pilots.js";
import { OFFICIAL_WEB_TEMPLATES, templateCoverFile, type WebFlagshipId } from "./official-templates.js";
import { resolveLookSpecForPrompt, type LookPresetId } from "./look-spec.js";

export * from "./official-templates.js";

export type StudioEngineId = "phaser-2d" | "three-3d" | "godot-4";

export type ArchetypeId =
  | "slope-glide-3d"
  | "ocean-skiff-3d"
  | "street-racer-3d"
  | "sky-flight-3d"
  | "clockwork-puzzle-3d"
  | "tactical-fps-3d"
  | "cozy-ferry-3d"
  | "arena-defense-3d"
  | "moba-arena-3d"
  | "sailing-race-2d"
  | "topdown-roguelike-2d"
  | "platformer-3c-2d"
  | "vertical-runner-9x16"
  | "cozy-sandbox-2d"
  | "godot-action-2d"
  | "godot-puzzle-3d"
  | "godot-forward-plus-3d"
  | "custom-3d-runtime"
  | "custom-2d-runtime";

export interface CanonicalTemplateSpec {
  readonly skeletonId: string;
  readonly engineId: StudioEngineId;
  readonly archetypeId: ArchetypeId;
  readonly name: string;
  readonly nameZh: string;
  readonly genre: string;
  readonly genreEn?: string;
  readonly aspect: "16:9" | "9:16";
  readonly tagline: string;
  readonly taglineEn?: string;
  readonly defaultSceneId: string;
  readonly coverImage?: string;
  readonly palette: readonly [string, string, string];
  readonly highlights: readonly string[];
  readonly highlightsEn?: readonly string[];
  readonly starterPromptRecipes: readonly string[];
  readonly starterPromptRecipesEn?: readonly string[];
  readonly runtimePackages: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly coreVerbs: readonly string[];
  readonly cameraStyle: string;
  readonly requiresSurfaceTrails?: boolean;
  readonly requiresAnimatedRig?: boolean;
  readonly minimumGodotVersion?: string;
}

function flagshipSpec(skeletonId: WebFlagshipId) {
  const { engine, title } = OFFICIAL_WEB_TEMPLATES.find(t => t.templateId === skeletonId)!;
  return {
    skeletonId,
    engineId: engine,
    name: title,
    ...(engine === "three-3d" ? { coverImage: "./media/" + templateCoverFile(skeletonId) } : {}),
  };
}

/**
 * Single authoritative catalog consumed by BOTH Studio Host (`engine-catalog.ts`)
 * and Quiet Workbench (`template-catalog.ts`), plus the One-Sentence Prompt Router
 * and Agent Skill Injector. Zero catalog drift across packages.
 */
export const CANONICAL_TEMPLATE_CATALOG: readonly CanonicalTemplateSpec[] = [
  {
    ...flagshipSpec("pixel-dash"),
    archetypeId: "platformer-3c-2d",
    nameZh: "像素跃迁",
    genre: "横版跳跃",
    genreEn: "Side-Scrolling Platformer",
    aspect: "16:9",
    tagline: "土狼时间 + 跳跃缓冲 + 空中冲刺的 3C 手感横版跑酷平台",
    taglineEn: "Crisp 3C rooftop platformer with coyote time, jump buffering, and mid-air dash.",
    defaultSceneId: "rooftop-run",
    palette: ["#1E1B4B", "#34D399", "#FBBF24"],
    highlights: ["土狼时间 & 输入缓冲", "空中冲刺穿障", "屋顶霓虹视差"],
    highlightsEn: ["Coyote Time & Jump Buffering", "8-Way Air Dash", "Neon Rooftop Parallax"],
    starterPromptRecipes: [
      "加入二段跳残影与踩踏弹跳弹簧垫，让屋顶连跳更流畅",
      "增加可收集的隐藏金色星币路线，并加入实时速通计时器与 S 级评价",
      "把视觉主题改成赛博雨夜像素都市，加入雨滴粒子和霓虹招牌",
    ],
    starterPromptRecipesEn: [
      "Add double-jump afterimages and bouncy rooftop spring pads for smoother aerial chains",
      "Add hidden golden star-coin routes with a live speedrun timer and S-rank grading",
      "Restyle the skyline into a rainy cyber-pixel city with rain particles and neon billboards",
    ],
    runtimePackages: ["phaser"],
    recommendedSkills: ["game-studio", "phaser-2d", "platformer-3c", "sprite-2d-pipeline", "game-playtest-qa"],
    coreVerbs: ["run", "jump", "air-dash", "platform"],
    cameraStyle: "side-scrolling parallax",
  },
  {
    ...flagshipSpec("gate-rush"),
    archetypeId: "vertical-runner-9x16",
    name: "Gatefront Legion",
    nameZh: "星门战团",
    genre: "9:16 战团战役",
    genreEn: "9:16 Legion Campaign",
    aspect: "9:16",
    tagline: "3 关战役 · 射击养门进化武器 · 3 大战术技能与过关战地构筑，率领瓷甲战团决战黑曜巨神",
    taglineEn: "3-stage 9:16 campaign with charge-shooting multiplier gates, 4-tier weapon evolution, tactical skills, and boss clashes.",
    defaultSceneId: "gate-highway",
    palette: ["#0F172A", "#38BDF8", "#F5B95B"],
    highlights: ["3 关战役 · 多阶段机制 Boss", "射击养门 · 4 阶武器进化", "3 槽战术技能 · 战地三选一"],
    highlightsEn: ["3-Stage Boss Campaign", "Shoot-to-Charge Gates & 4 Weapon Tiers", "3 Tactical Skills & Field Upgrades"],
    starterPromptRecipes: [
      "新增第 4 关「星穹圣殿」与双子巨像 Boss，加入电浆迫击炮支援技能",
      "为战地强化池新增「纳米修复」与「激光折射」词条，提升高难战役构筑深度",
      "把视觉主题改成极昼浮空雪峰天桥，加入暴风雪粒子与寒冰星门特效",
    ],
    starterPromptRecipesEn: [
      "Add Stage 4 Celestial Sanctum with a Twin Colossus boss and a plasma mortar support skill",
      "Add Nano-Repair and Laser Refraction relics to the field upgrade pool for deeper campaign builds",
      "Restyle the skybridge into a sunlit snow-peak citadel with blizzard particles and frost gates",
    ],
    runtimePackages: ["phaser"],
    recommendedSkills: ["game-studio", "phaser-2d", "playable-ad-9x16", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["swipe", "shoot-charge", "tactical-skills", "boss-clash"],
    cameraStyle: "9:16 vertical runner",
  },
  {
    ...flagshipSpec("reedlight-post"),
    archetypeId: "cozy-ferry-3d",
    nameZh: "苇灯邮航",
    genre: "3D 休闲摆渡",
    genreEn: "Cozy River Ferry",
    aspect: "16:9",
    tagline: "划船接上八只水豚，稳住摇晃的堆叠，把它们送到上游邮站",
    taglineEn: "Row eight balancing capybaras upriver to the reedlight mail post.",
    defaultSceneId: "main",
    palette: ["#246F98", "#49A9C5", "#DBC49A"],
    highlights: ["水豚惯性堆叠与落水救援", "浅滩折射、倒影与柔光焦散", "键盘与触屏划船"],
    highlightsEn: ["Capybara Inertia Stacking & Rescue", "Shallow Water Caustics & Reflections", "Keyboard & Touch Rowing"],
    starterPromptRecipes: [
      "在上游加一条浅水支流，布置新的接客浮台和一段需要慢划的弯道",
      "增加黄昏场景，让码头灯笼点亮，并在水面留下暖色倒影",
      "为水豚设计不同的性格和重量，让接客顺序影响堆叠与转弯",
    ],
    starterPromptRecipesEn: [
      "Add a shallow upstream tributary with a new pickup dock and a gentle bend requiring careful rowing",
      "Add a sunset mode where pier lanterns glow and cast warm reflections across the river",
      "Give each capybara distinct weight and personality so pickup order affects balance and turning",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "game-playtest-qa"],
    coreVerbs: ["row", "balance", "pickup", "deliver"],
    cameraStyle: "3rd-person river follow",
  },
  {
    skeletonId: "alpine-drift",
    engineId: "three-3d",
    archetypeId: "slope-glide-3d",
    name: "Alpine Drift",
    nameZh: "极雪御行",
    genre: "3D 雪山滑雪动作",
    genreEn: "Alpine Ski Action",
    aspect: "16:9",
    tagline: "驾驭六位原创滑手与专属载具，在环形山谷滑过整片草甸、融雪河与粉雪脊",
    taglineEn: "Carve meadows, meltwater creeks, and powder ridges with six original riders and signature boards.",
    defaultSceneId: "alpine-ridge",
    coverImage: "./media/tpl-alpine-drift.webp",
    palette: ["#E8F4FF", "#668631", "#DDA469"],
    highlights: ["六位原创 3D 滑手与专属载具", "整片草甸、雪脊与沙坡自由走线", "喷气飞跃与空中特技"],
    highlightsEn: ["Six Original 3D Riders & Boards", "Free-Carve Meadows, Snow Ridges & Sand", "Jetpack Boosts & Air Tricks"],
    starterPromptRecipes: [
      "加入雪崩追逐与连续跳台空翻加分机制，落地连击越高喷气充能越快",
      "新增极光夜滑天气模式，让雪面反射角色能量光晕并点亮沿途雪岭灯塔",
      "加入计时竞速幽灵回放与第 7 位原创机甲滑手，自定义他的专属浮空坐骑与特效",
    ],
    starterPromptRecipesEn: [
      "Add an avalanche chase and ramp-flip combo scoring that recharges the jetpack faster on clean landings",
      "Add an aurora night-run weather mode where snow reflects rider energy glow and lights ridge beacons",
      "Add a time-trial ghost replay and a 7th original mecha rider with a custom hoverboard and VFX",
    ],
    runtimePackages: ["three", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["carve", "ski", "jetpack", "air-trick"],
    cameraStyle: "3rd-person speed chase",
    requiresSurfaceTrails: true,
    requiresAnimatedRig: true,
  },
  {
    skeletonId: "unbound-nightline",
    engineId: "three-3d",
    archetypeId: "custom-3d-runtime",
    name: "Unbound Nightline",
    nameZh: "午夜赛线",
    genre: "街头竞速 · 闭合赛道",
    genreEn: "Street Racing · Closed Circuit",
    aspect: "16:9",
    tagline: "在霓虹雨夜闭合街道赛道与三辆对手超跑同场竞速，漂移蓄氮气、喷射超车冲线夺冠",
    taglineEn: "Drift through rain-slick neon streets, build nitro, and outrace three rivals on a closed circuit.",
    defaultSceneId: "nightline",
    coverImage: "./media/tpl-unbound-nightline.webp",
    palette: ["#121B2D", "#FA3188", "#C8FF2E"],
    highlights: ["2.2km 闭合霓虹赛道", "四车同场漂移竞速", "湿路镜面反射", "漫画氮气光翼"],
    highlightsEn: ["2.2km Closed Neon Circuit", "4-Car Drift Racing", "Wet-Road Specular Reflections", "Comic Nitro Wings"],
    starterPromptRecipes: [
      "把赛道夜景改为午夜霓虹暴雨氛围，加大雨丝密度和湿路水花反光，保留四车竞速与漂移蓄氮气",
      "把对手车速度再拉快一档并增加一条隧道捷径岔路，保持湿路倒影和漫画光翼特效",
      "增加夜晚警察追缉警灯闪烁氛围和更多加速垫，保留两圈冲线排名与小地图",
    ],
    starterPromptRecipesEn: [
      "Intensify the midnight neon storm with denser rain streaks and wet-road spray while keeping 4-car drift nitro",
      "Boost rival pace and add a tunnel shortcut split while preserving wet reflections and comic nitro wings",
      "Add midnight pursuit lightbar ambience and extra boost pads while keeping two-lap rankings and minimap",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["steer", "accelerate", "drift", "boost"],
    cameraStyle: "third-person street racing chase",
  },
  {
    ...flagshipSpec("runespire-vale"),
    archetypeId: "moba-arena-3d",
    nameZh: "圣符峡谷",
    genre: "3D 5v5 峡谷竞技",
    genreEn: "5v5 High-Fantasy MOBA",
    aspect: "16:9",
    tagline: "西方暗黑史诗高魔 5v5 峡谷竞技，十五位传奇英雄、双流派构筑、五十件圣物装备与河道古龙推塔决胜",
    taglineEn: "Dark-epic high-fantasy 5v5 MOBA with 15 champions, dual build paths, 50 relics, and river Elder Wyrm sieges.",
    defaultSceneId: "runespire-vale",
    palette: ["#1F272B", "#2B79C2", "#D9A74A"],
    highlights: ["15 位传奇英雄 · 30 种流派构筑", "50 件圣物合成 · 四阶双天赋树", "双拇指技能轮盘 · 河道古龙争夺"],
    highlightsEn: ["15 Champions & 30 Build Paths", "50 Craftable Relics & 4-Tier Talents", "Dual-Thumb Skill Wheel & Elder Wyrm"],
    starterPromptRecipes: [
      "新增一位操控寒冰结界与冰晶瞬移的西方暗黑刺客英雄，并为其设计双流派与四阶天赋树",
      "把河道秘法古龙升级为三阶段暴怒形态，击杀后召唤强力攻城巨像协助中路推塔",
      "把峡谷氛围改为熔岩暮光圣殿，加入火山灰烬粒子与绯红符文祭坛特效",
    ],
    starterPromptRecipesEn: [
      "Add a frost-wraith assassin champion with blink strikes, dual build paths, and a 4-tier talent tree",
      "Upgrade the river Elder Wyrm into a three-phase raid boss that summons a mid-lane siege colossus on defeat",
      "Restyle the vale into a volcanic twilight sanctum with ember ash particles and crimson rune shrines",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["move", "cast", "siege", "craft"],
    cameraStyle: "tactical 3D top-down MOBA follow",
  },
  {
    ...flagshipSpec("brasswind-skyport"),
    archetypeId: "sky-flight-3d",
    nameZh: "铜风浮港",
    genre: "3D 单车·小火车·飞艇",
    genreEn: "3D Bike, Train & Skyship",
    aspect: "16:9",
    tagline: "单车逛城 · 城内蒸汽小火车观景投邮 · 极简自由飞艇，在手绘水彩三层浮空机械港间 1/2/3 无缝秒切",
    taglineEn: "Wing-Bike city roaming, scenic city-center steam train mail delivery, and pure free-flight brass skiff across a hand-inked three-tier floating skyport.",
    defaultSceneId: "main",
    palette: ["#EFE6D2", "#C93B28", "#2F8B8A"],
    highlights: ["陆·轨·空三层手绘水彩浮空机械港", "折叠翼单车逛城 · 城内蒸汽小火车观景投邮 · 极简自由飞艇", "三段接力大满贯、自动巡航观景窗与自由漫游"],
    highlightsEn: ["Three-Tier Hand-Inked Watercolor Skyport", "Wing-Bike City Roaming, Steam Train Mail Loop & Free-Flight Skiff", "Tri-Mode Relay Express, Auto-Cruise Cabin View & Free Explore"],
    starterPromptRecipes: [
      "新增黄昏灯火庆典与 360° 罗盘广场巡游，飞艇抵达云端观景台时点亮金色灯笼烟花",
      "为城内蒸汽小火车加设新观景站台与金色烟花邮筒，并为单车广场增添可互动喷泉",
      "把云港气候改为极光暮色灯火，点亮所有市集暖光橱窗与空中灯塔航标",
    ],
    starterPromptRecipesEn: [
      "Add a dusk lantern festival around the 360-degree compass plaza with golden fireworks at sky vistas",
      "Add a new scenic train station with golden firework mailboxes and an interactive fountain on the bike plaza",
      "Shift the skyport to twilight aurora lantern lighting with glowing market windows and aerial beacon towers",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["ride", "drive-train", "fly", "relay"],
    cameraStyle: "3rd-person tri-mode chase, train cabin window & scenic orbit",
  },
  {
    ...flagshipSpec("atelier-chronometer"),
    archetypeId: "clockwork-puzzle-3d",
    nameZh: "星晷工坊",
    genre: "3D 精密机械雕塑",
    genreEn: "3D Horological Sculpture",
    aspect: "16:9",
    tagline: "开放式五层精密机械雕塑 · 实体离合变速、128 齿独立颤动钢音梳、滚筒编曲与大师谐振调校",
    taglineEn: "Open-architecture 5-layer horological sculpture with physical ratio clutches, a 128-tine strummed steel comb, rotary drum pins, and Master Calibration.",
    defaultSceneId: "main",
    palette: ["#D9B66F", "#262C35", "#D61F4B"],
    highlights: ["开放式五层精密机械雕塑与双展厅光影", "实体离合杆实时变速与 128 齿独立颤动八音梳", "16 枚滚筒黄铜音钉编曲与四重大师谐振调校"],
    highlightsEn: ["Open 5-Layer Macro Sculpture & Dual Gallery Lighting", "Physical Ratio Clutches & 128-Tine Steel Carillon", "16 Rotary Drum Pins & 4 Master Calibration Trials"],
    starterPromptRecipes: [
      "新增第 5 项月相双摆轮谐振调校，加入可切换齿比的行星齿轮组与新和弦音阶",
      "为基座与机板增加玫瑰金与深邃翡翠珐琅双材质主题，并加入蓝宝石透视微距机位",
      "在自由演奏模式中加入节拍速度滑块与三段预设古典八音盒曲谱，支持一键演奏",
    ],
    starterPromptRecipesEn: [
      "Add a 5th moonphase dual-balance calibration trial with planetary gear ratios and a new chord scale",
      "Add rose-gold and emerald-enamel chassis finishes along with a sapphire exhibition macro preset",
      "Add tempo presets and three playable classic carillon scores inside Free Performance mode",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "game-playtest-qa"],
    coreVerbs: ["shift-clutch", "strum-comb", "compose-pins", "wind"],
    cameraStyle: "orthographic macro gallery orbit",
  },
  {
    ...flagshipSpec("breakwater-ops"),
    archetypeId: "tactical-fps-3d",
    nameZh: "断潮行动",
    genre: "3D 战术射击",
    genreEn: "3D Tactical FPS",
    aspect: "16:9",
    tagline: "潮汐湾 3V3 战术竞技与雨夜海港突入双模式 · 操控 DT-4 突击步枪全息瞄准、滑铲对枪、盾血协同与移动端专属触控体验",
    taglineEn: "Sunlit Tidal Bay 3v3 tactical deathmatch plus the five-stage rain-night harbor assault with the DT-4 carbine, reflex ADS, tactical slides, and mobile touch controls.",
    defaultSceneId: "main",
    palette: ["#BE271B", "#FFCF50", "#3BE6FF"],
    highlights: ["默认 3V3 潮汐湾团队竞技 · 可一键切换雨夜海港战役", "Apex 风格三人小队封面 · 高对比度战术光影与材质重制", "DT-4 突击步枪全息举枪、滑铲机动与三项移动端体验优化"],
    highlightsEn: ["Default 3v3 Tidal Bay Team Deathmatch + Rain-Night Campaign", "Apex-Style Tactical Squad Poster & Remastered 3D Rendering", "DT-4 Carbine, Reflex ADS, Tactical Slide & Mobile Touch Polish"],
    starterPromptRecipes: [
      "新增第二把消音冲锋枪并支持按 1/2 快速切枪，为潮汐湾中路加入可引爆红色油桶与烟雾掩体",
      "为 3V3 模式新增据点占领规则与滑索高台通道，并加入三连杀播报与终结慢镜",
      "新增武器迷彩切换与战后 MVP 展示界面，并扩展雨夜海港战役的雷暴闪电天气",
    ],
    starterPromptRecipesEn: [
      "Add a suppressed SMG secondary weapon with 1/2 quick-swap plus explosive fuel barrels and smoke cover in Tidal Bay",
      "Add a King-of-the-Hill control point and rooftop zipline lanes to 3v3 with triple-kill callouts and final-kill slow-mo",
      "Add weapon livery presets, a post-match MVP showcase, and thunderstorm lightning flashes in Rain-Night Campaign",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["aim", "shoot", "reload", "extract"],
    cameraStyle: "1st-person tactical FPS with smooth ADS transition",
  },
  {
    ...flagshipSpec("open-world-racing"),
    archetypeId: "custom-3d-runtime",
    nameZh: "开放世界赛车",
    genre: "3D 街头赛车",
    genreEn: "3D Street Racing",
    aspect: "16:9",
    tagline: "霓虹雨夜新町开放世界街头竞速，自由巡航、三车切换、雨晴动态天气与新町环线街头赛",
    taglineEn: "Neon rain-soaked Shinmachi open-world street racing with free roam, three drivable cars, dynamic weather, and the Shinmachi Loop circuit.",
    defaultSceneId: "main",
    palette: ["#121A2A", "#E64663", "#4FD1FF"],
    highlights: ["日本新町开放街道 · 湿滑沥青实时反射", "三辆原创 3D 超跑自由切换 · 漂移计分", "自由漫游与新町环线街头竞速 · 动态雨晴天气"],
    highlightsEn: ["Open Shinmachi Streets & Wet-Asphalt Reflections", "Three Original 3D Sports Cars & Drift Scoring", "Free Roam, Shinmachi Loop Race & Dynamic Weather"],
    starterPromptRecipes: [
      "新增一条午夜海岸高速隧道与霓虹检查点赛道，并加入第四辆宽体漂移跑车",
      "增加夜晚雨雾氛围与路口霓虹樱花飘落特效，并在环线竞速中加入三圈计时排行榜",
      "为三辆超跑加入氮气加速条、尾焰粒子与漂移连击倍率结算面板",
    ],
    starterPromptRecipesEn: [
      "Add a midnight coastal highway tunnel with neon checkpoint gates and a fourth widebody drift coupe",
      "Enhance rainy-night atmosphere with drifting sakura petals and add a 3-lap time-trial leaderboard to the loop race",
      "Add a nitro boost meter, exhaust flame particles, and a drift-combo multiplier panel for all three cars",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["drive", "drift", "explore", "race"],
    cameraStyle: "third-person open-world street racing chase",
  },
  {
    ...flagshipSpec("basalt-cove"),
    archetypeId: "custom-3d-runtime",
    nameZh: "玄武岩海湾",
    genre: "3D 海岸越野",
    genreEn: "3D Coastal Off-Road Driving",
    aspect: "16:9",
    tagline: "驾驶四驱勘探车穿越七道旗门，在潮池和陡坡间切换低速挡，用绞盘脱困。",
    taglineEn: "Drive a survey truck through seven gates, ford tidal pools and winch your way up the basalt cliffs.",
    defaultSceneId: "main",
    palette: ["#13232B", "#36636A", "#B88B55"],
    highlights: ["七道旗门计时赛与自由探索", "独立悬挂、低速四驱与绞盘", "车轮涉水与落石激浪"],
    highlightsEn: ["Seven-gate time trial and free roam", "Independent suspension, low range and winch", "Tyre wakes and boulder splashes"],
    starterPromptRecipes: [
      "在海岸沿线布置救援信号弹，在涨潮前找到被困的勘探队",
      "为陡坡新增一条需要绞盘接力攀登的支线，标出可挂钩的锚点",
      "把计时赛改成黄昏越野，点亮车灯和旗门上的反光条",
    ],
    starterPromptRecipesEn: [
      "Add rescue flares along the coast and a stranded survey team to reach before the tide rises",
      "Add a steep detour with marked anchors that require a sequence of winch climbs",
      "Move the time trial to dusk and light up the headlights and reflective gate markers",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "3d-asset-pipeline", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["drive", "steer", "ford", "winch"],
    cameraStyle: "third-person chase with wheel, roof and orbit views",
  },
  {
    skeletonId: "citrus-circuit",
    engineId: "three-3d",
    archetypeId: "custom-3d-runtime",
    name: "Citrus Circuit",
    nameZh: "橘风冲线",
    genre: "3D 卡丁车竞速",
    genreEn: "3D Kart Racing",
    aspect: "16:9",
    tagline: "驾驶浣熊卡丁车挑战三位对手，沿海岸漂移两圈，出弯松手强喷超车。",
    taglineEn: "Race three rivals around the coast for two laps. Drift into each bend and release for a burst of speed.",
    defaultSceneId: "main",
    coverImage: "./media/tpl-citrus-circuit.webp",
    palette: ["#FF8205", "#018E91", "#FFDF22"],
    highlights: ["海滨小镇双圈赛", "跟弯漂移与出弯强喷", "四款车身涂装"],
    highlightsEn: ["Two-lap coastal race", "Drift and boost out of corners", "Four kart colors"],
    starterPromptRecipes: [
      "把赛道改成黄昏海岸，点亮灯塔和沿街的橘子摊",
      "增加一个计时模式，第二圈显示第一圈的赛车残影",
      "让连续强喷点亮车身星纹，冲线后显示最长连击",
    ],
    starterPromptRecipesEn: [
      "Set the race at sunset and light up the lighthouse and fruit stalls",
      "Add a time trial with a ghost of the first lap to chase on lap two",
      "Light up stars on the kart for consecutive boosts and show the longest streak at the finish",
    ],
    runtimePackages: ["three", "@pressmake/game-sdk", "@pressmake/three-runtime"],
    recommendedSkills: ["game-studio", "three-3d-creator", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["steer", "drift", "boost", "overtake"],
    cameraStyle: "third-person kart chase",
  },
  {
    skeletonId: "lantern-hopper",
    engineId: "godot-4",
    archetypeId: "godot-action-2d",
    name: "Lantern Hopper",
    nameZh: "灯笼跳跃",
    genre: "Godot 4 动作",
    genreEn: "Godot 4 Action",
    aspect: "16:9",
    tagline: "原生 Godot 4.3+ GDScript 示例，支持本地 Godot 编辑器双向协作",
    taglineEn: "Native Godot 4.3+ GDScript sample with two-way local Godot editor workflow.",
    defaultSceneId: "lantern-main",
    palette: ["#1E1B4B", "#F59E0B", "#EC4899"],
    highlights: ["纯 GDScript 原生工程", "17 MB 精简 Web 导出", "无缝切本地 Godot 编辑"],
    highlightsEn: ["Pure GDScript Native Project", "17 MB Compact Web Export", "Seamless Local Godot Editing"],
    starterPromptRecipes: [
      "给灯笼主角增加跳跃蓄力缩放动画与落地萤火虫粒子特效",
      "新增移动浮木平台与高分连跳奖励机制",
      "加入夜空渐变背景与收集灯笼时的清脆风铃音阶递增",
    ],
    starterPromptRecipesEn: [
      "Add charge-jump squash animations and landing firefly particles to the lantern hero",
      "Add moving driftwood platforms and a high-score chain-hop bonus",
      "Add a twilight gradient sky and ascending wind-chime tones when collecting lanterns",
    ],
    runtimePackages: ["godot-4"],
    recommendedSkills: ["game-studio", "godot-4-creator", "platformer-3c", "sprite-2d-pipeline", "game-playtest-qa"],
    coreVerbs: ["hop", "charge-jump", "collect"],
    cameraStyle: "2D follow",
  },
  {
    skeletonId: "puzzle-room-3d",
    engineId: "godot-4",
    archetypeId: "godot-puzzle-3d",
    name: "Puzzle Room 3D",
    nameZh: "符文密室 3D",
    genre: "Godot 4 3D解谜",
    genreEn: "Godot 4 3D Puzzle",
    aspect: "16:9",
    tagline: "Godot 4.3+ Compatibility 等距 3D 推箱解谜，点击拖拽或键盘推石激活符文压力板唤醒水晶",
    taglineEn: "Isometric 3D block-pushing puzzle in Godot 4.3+ Compatibility renderer.",
    defaultSceneId: "puzzle-room-main",
    palette: ["#182236", "#38BDF8", "#FBBF24"],
    highlights: ["GL Compatibility 3D 渲染", "免虚拟摇杆直触拖拽", "镜头缩放与符文辉光调参"],
    highlightsEn: ["GL Compatibility 3D Renderer", "Direct Touch & Drag Controls", "Camera Zoom & Rune Glow Tuning"],
    starterPromptRecipes: [
      "新增第 2 间双层升降机关密室与激光折射棱镜，并加入通关步数星级评价",
      "给推动符文石箱加上石屑扬尘粒子、压板激光连线与清脆水晶共振音效",
      "加入撤销上一步（Z 键）按钮与 3D 视角旋转微调，让解谜观察更顺手",
    ],
    starterPromptRecipesEn: [
      "Add a second multi-level lift puzzle chamber with laser prisms and star-rated step scoring",
      "Add stone dust particles, pressure-plate beam links, and crystal resonance audio when pushing crates",
      "Add an Undo Step (Z) button and subtle 3D camera orbit for easier puzzle inspection",
    ],
    runtimePackages: ["godot-4"],
    recommendedSkills: ["game-studio", "godot-4-creator", "3d-asset-pipeline", "game-playtest-qa"],
    coreVerbs: ["push", "activate", "solve"],
    cameraStyle: "isometric 3D room",
  },
  {
    skeletonId: "forward-plus-3d",
    engineId: "godot-4",
    archetypeId: "godot-forward-plus-3d",
    name: "Forward+ High-Craft 3D",
    nameZh: "霓虹夜行 3D",
    genre: "Godot 4 3D 驾驶",
    genreEn: "Godot 4 3D Driving",
    aspect: "16:9",
    tagline: "Godot 4.7+ 雨夜驾驶，原生 Forward+ 渲染和 WebGL2 试玩",
    taglineEn: "Rainy-night driving in Godot 4.7+ with native Forward+ rendering and WebGL2 play.",
    defaultSceneId: "forward-plus-main",
    minimumGodotVersion: "4.7",
    palette: ["#081120", "#38BDF8", "#F59E0B"],
    highlights: ["雨夜与金色海岸光照", "氮气加速与追车镜头", "原生 Forward+ 截帧"],
    highlightsEn: ["Rainy-Night & Golden Coast Lighting", "Nitro Boost & Chase Camera", "Native Forward+ Capture"],
    starterPromptRecipes: [
      "给雨夜高速路加入弯道与计时赛",
      "为氮气超车加入路段计时和奖励",
      "加一段由霓虹灯标记的沿海捷径",
    ],
    starterPromptRecipesEn: [
      "Add sweeping corners and time-trial splits to the rainy-night highway",
      "Add sector timers and rewards for nitro overtakes",
      "Add a neon-lit coastal shortcut section",
    ],
    runtimePackages: ["godot-4"],
    recommendedSkills: ["game-studio", "godot-4-creator", "visual-juice-vfx", "game-playtest-qa"],
    coreVerbs: ["steer", "drift", "boost"],
    cameraStyle: "chase camera",
  },
] as const;

export interface PromptRouteDecision {
  readonly archetypeId: ArchetypeId;
  readonly engineId: StudioEngineId;
  readonly skeletonId: string;
  readonly lookPreset?: LookPresetId;
  readonly confidence: number;
  readonly matchedCues: readonly string[];
  readonly runtimePackages: readonly string[];
  readonly recommendedSkills: readonly string[];
  readonly directorHint: string;
}

interface RouteRule {
  readonly skeletonId: string;
  readonly patterns: readonly RegExp[];
  readonly bonusPatterns?: readonly RegExp[];
  readonly directorHint: string;
}

const THREE_RUNTIME_ROUTES = {
  "street-racer-3d": {
    archetypeId: "street-racer-3d",
    requiresAnimatedRig: false,
    requiresSurfaceTrails: true,
    directorHint:
      "For driving, consider SplineRoadTrack and ArcadeCarController from @pressmake/three-runtime. Choose camera, road surface, vehicle type, rivals and feedback from the creator’s request.",
  },
  "ocean-skiff-3d": {
    archetypeId: "ocean-skiff-3d",
    requiresAnimatedRig: true,
    requiresSurfaceTrails: true,
    directorHint:
      "For watercraft, consider OceanWaveField, HydrofoilSkiffController, createOceanSurface and createRibbonWakeSystem from @pressmake/three-runtime. Design the environment, craft and objectives for this brief.",
  },
} as const;

export function findThreeRuntimeArchetype(archetypeId?: string) {
  if (archetypeId === "street-racer-3d" || archetypeId === "ocean-skiff-3d") return THREE_RUNTIME_ROUTES[archetypeId];
  return undefined;
}

function makeRuntimeRoute(
  archetype: NonNullable<ReturnType<typeof findThreeRuntimeArchetype>>,
  matchedCues: string[],
  confidence: number,
  lookPreset?: LookPresetId,
): PromptRouteDecision {
  return {
    archetypeId: archetype.archetypeId,
    engineId: "three-3d",
    skeletonId: "blank",
    ...(lookPreset ? { lookPreset } : {}),
    confidence,
    matchedCues,
    runtimePackages: ["three", "@pressmake/three-runtime"],
    recommendedSkills: withUniversalUiSkill([
      "game-studio",
      "three-3d-creator",
      "3d-asset-pipeline",
      "visual-juice-vfx",
      "game-playtest-qa",
    ]),
    directorHint: archetype.directorHint,
  };
}

const PROMPT_ROUTE_RULES: readonly RouteRule[] = [
  {
    skeletonId: "runespire-vale",
    patterns: [/圣符峡谷|推塔.*兵线|兵线.*推塔|三路.*竞技|五对五.*峡谷|5v5.*(?:峡谷|推塔|moba)|王者荣耀|英雄联盟|刀塔|\baegis\s+of\s+glory\b|\brunespire\s*vale\b|\bmoba\b|\bleague\s+of\s+legends\b|\bdota\s*2?\b|\bhonor\s+of\s+kings\b|\barena\s+of\s+valor\b/i],
    bonusPatterns: [/英雄|技能|防御塔|古龙|打野|\b3d\b|\bchampion\b|\bturret\b|\blane\b/i],
    directorHint:
      "Use the 3D 5v5 MOBA arena archetype with fixed-step simulation, three-lane towers/minions, skill-wheel aiming, and forged-bronze diegetic HUD.",
  },
  {
    skeletonId: "alpine-drift",
    patterns: [/滑雪|雪场计时赛|雪山速降|粉雪|单板|速降|雪岭|\bsnowboard(?:ing|s)?\b|\bski(?:ing|s)?\b|\balpine\b|\bdownhill\b/i],
    bonusPatterns: [/喷气|英雄|切换|\b3d\b|\bwebgpu\b/i],
    directorHint:
      "Use Alpine Drift's high-speed carving and jetpack archetype. Keep terrain transitions, tuning sliders, and live telemetry.",
  },
  {
    skeletonId: "reedlight-post",
    patterns: [/划船|摆渡|漂流|船夫|灯笼.*船|\bferry\b|\bcapybara\b|\briver.*boat\b|\bcanoe\b/i],
    bonusPatterns: [/治愈|堆叠|水面|\b3d\b|邮站/i],
    directorHint:
      "Use the 3D river-ferry & inertia-stacking archetype with stylized water reflections and warm lighting.",
  },
  {
    skeletonId: "puzzle-room-3d",
    patterns: [/密室.*解谜|\b3d.*推箱|推箱子.*3d\b|符文.*密室|\bsokoban.*3d\b|\bpuzzle.*room\b/i],
    directorHint: "Use the Godot 4 3D isometric puzzle room archetype.",
  },
  {
    skeletonId: "lantern-hopper",
    patterns: [/平台跳跃|横版跳跃|灯笼.*跳跃|\bplatformer\b/i],
    directorHint: "Use the native Godot 4 2D action platformer archetype.",
  },
  {
    skeletonId: "gate-rush",
    patterns: [/星门战团|星门.*战团|试玩广告|买量|算术门|军团.*跑酷|单指.*滑动|\bgatefront\s*legion\b|\bplayable\s*ad\b|\bgate\s*rush\b|\bcrowd\s*runner\b/i],
    directorHint: "Use the 9:16 Gatefront Legion campaign runner archetype with shoot-to-charge gates, 3 tactical skills, and post-boss field upgrades.",
  },
  {
    skeletonId: "pixel-dash",
    patterns: [/横版|平台跳跃|像素.*跑酷|跑酷|跳跃.*冲刺|\bplatformer\b|\bside[ -]?scroll(?:er|ing)?\b|\bpixel.*dash\b|\brooftop\b/i],
    directorHint: "Use the 2D 3C platformer archetype with coyote time, jump buffering, and air dash.",
  },
];

const ROUTING_BACKGROUND_REF_RE =
  /(?:墙上|海报|挂画|贴着|背景里|类似.*但不是|只是比喻|\b(?:poster|wallpaper|on the wall|metaphor)\b)/iu;

const NEGATED_ENGINE_OR_DIM_CUE_RE =
  /(?:不要|不用|不是|别用|别做|无需|不需|不想要|非)\s*(?:做?成?|用)?\s*(?:2d|3d|二维|三维|立体|phaser(?:\s*2d)?|three(?:\.?js)?(?:\s*3d)?|godot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?)|\b(?:not|no|without|avoid|instead\s+of|rather\s+than|don't\s+use|do\s+not\s+use|never\s+use)\s+(?:a\s+|an\s+|in\s+)?(?:2d|3d|phaser(?:\s*2d)?|three(?:\.?js)?(?:\s*3d)?|godot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?)\b/giu;

const NEGATED_3D_CUE_RE =
  /(?:不要|不用|不是|别用|别做|不做|无需|不需|不想要|非)\s*(?:做?成?|用)?\s*(?:3d|三维|立体)(?!\s*(?:模型|素材|资产|图片|贴图))|\b(?:not|no|without|avoid|instead\s+of|rather\s+than|(?:do not|don't) (?:make|use|build))\s+(?:a\s+|an\s+|in\s+)?3d\b(?!\s+(?:models?|assets?|images?|textures?))/iu;

const EXPLICIT_GODOT_ENGINE_RE = /\bgodot(?:\s*4(?:\.\d+)?)?(?:\s*[23]d)?\b|\bgdscript\b/iu;
const EXPLICIT_PHASER_ENGINE_RE = /\bphaser(?:\s*2d)?\b/iu;
const EXPLICIT_THREE_ENGINE_RE =
  /\bthree\.js\b|\bthreejs\b|\bthree-3d\b|\bwebgpu\b|(?:使用|用|选用|基于|引擎\s*[:：])\s*three\b|\b(?:use|using|build\s+(?:it\s+)?(?:with|in))\s+three\b(?:\s*3d\b|\s*engine\b|$)/iu;

export const EXPLICIT_2D_DIMENSION_RE = /\b(?:godot4?\s*)?2d\b|二维/iu;
export const EXPLICIT_3D_DIMENSION_RE = /\b(?:godot4?\s*)?3d\b|三维|立体/iu;

/**
 * Style, perspective, and classic 2D gameplay cues that strongly imply 2D (`phaser-2d`)
 * whenever the creator did not explicitly ask for 3D or another engine.
 */
export const IMPLICIT_2D_STYLE_OR_GENRE_RE =
  /像素|横版|竖屏|俯视|侧视|平面(?:游戏|视角|风格|卡通|插画|矢量)|版画|水墨|剪纸|绘本|图像小说|视觉小说|文字冒险|互动小说|书信|账簿|账册|平台跳跃|横版跳跃|肉鸽|卡牌|牌组构筑|构筑卡牌|吸血鬼幸存者|幸存者割草|弹幕|清版动作|银河恶魔城|俄罗斯方块|贪吃蛇|推箱子|消消乐|三消|连连看|扫雷|拼图|数独|华容道|合成大西瓜|棋盘|战棋|象棋|围棋|五子棋|跳棋|井字棋|国际象棋|飞行棋|桌游|大富翁|纸牌|扑克|麻将|斗地主|打砖块|弹球|接水果|找茬|塔防|放置挂机|点击放置|下落式音游|试玩广告|星门战团|\b2048\b|\bpixel(?:[ -]art)?\b|\bside[ -]?scroll(?:er|ing)?\b|\btop[ -]?down\b|\bvisual\s+novels?\b|\btext\s+adventures?\b|\binteractive\s+fiction\b|\bwatercolor\b|\bpaper[- ]cut\b|\bwoodblock\b|\bplatformer\b|\bmetroidvania\b|\broguelike\b|\broguelite\b|\bdeck[- ]?builder\b|\bcard\s+(?:games?|battlers?|roguelikes?)\b|\bbullet\s*(?:heaven|hell)\b|\bvampire\s+survivors?\b|\bsurvivors?[- ]like\b|\bshmup\b|\btetris\b|\bsnake\s+game\b|\bsokoban\b|\bmatch[- ]?3\b|\bminesweeper\b|\bjigsaw\b|\bsudoku\b|\bchess\b|\bcheckers\b|\bboard\s+games?\b|\btabletop\b|\btic[- ]?tac[- ]?toe\b|\bbreakout\b|\barkanoid\b|\bpong\b|\bpinball\b|\bsolitaire\b|\bmahjong\b|\btower\s+defense\b|\bidle\s+(?:clicker|games?)\b|\bclicker\b|\bplayable\s+ad\b|\bgatefront\s+legion\b/iu;

/** Car-soccer & vehicular arena combat cues (3D arena, never closed-circuit road track). */
const VEHICLE_ARENA_3D_RE =
  /火箭联盟|车球|汽车足球|赛车足球|战车足球|足球赛车|撞车大赛|碰碰车(?:竞技场|大赛|对战)|载具(?:对战|竞技|格斗|战斗)|战车对战|坦克对战|坦克世界|装甲车对战|(?:汽车|赛车|载具|竞速)竞技场|\brocket\s+league\b|\bcar\s+(?:soccer|football)\b|\bsoccer\s+cars?\b|\bvehic(?:le|ular)\s+(?:combat|arena|battle|soccer)\b|\bdemolition\s+derby\b|\bbumper\s+cars?\s+arena\b|\btank\s+(?:battle|arena|combat)\b|\bworld\s+of\s+tanks\b|\bbattle\s+cars?\b|\barena\s+(?:racer|racing|soccer|derby|combat)\b/iu;

/**
 * Authoritative bilingual natural-3D genre, perspective, and iconic 3D IP cues shared by BOTH
 * `routePromptToArchetype` (`@pressmake/protocol`) and `planFastFirstPlayable` (`@pressmake/studio-host`).
 */
export const NATURAL_3D_CUE_PATTERNS: readonly RegExp[] = [
  // Camera / 3D perspective
  /第一人称|第三人称|追尾视角|越肩视角|驾驶舱视角|环绕视角|\b(?:first|third|1st|3rd)[- ]person\b|\bover[- ]the[- ]shoulder\b|\bchase\s*cam(?:era)?\b|\bcockpit\s*view\b|\bfree[- ]cam\b/iu,
  // Car soccer & vehicular arena combat
  VEHICLE_ARENA_3D_RE,
  // Racing, driving, extreme snow/skate, and watercraft
  /滑雪|滑沙|滑翔|单板|雪山速降|速降|翼装飞行|极限滑板|滑板公园|赛车|飙车|超跑|极品飞车|跑跑卡丁车|马里奥赛车|卡丁车|卡丁|极限竞速|地平线.*(?:赛车|竞速)|方程式赛车|拉力赛|越野(?:车|赛|竞速|驾驶)?|漂移|摩托车|机车竞速|摩托竞速|竞速|计时赛|公路赛|街头赛|驾驶模拟|模拟驾驶|卡车模拟|公交模拟|水翼(?:艇|竞速)?|快艇|摩托艇|赛艇|皮划艇|冲浪|划船|摆渡|小艇|\bkart\s*rider\b|\bkartrider\b|\bmario\s*kart\b|\bgo[- ]?karts?\b|\bkart(?:ing|s)?\b|\bneed\s+for\s+speed\b|\bforza\b|\bgran\s+turismo\b|\bformula\s*1\b|\b(?:street|drift|car|circuit|rally|arcade|off[- ]?road|moto|motorcycle|bike|boat|jet[- ]?ski|speed[- ]?boat)\s*rac(?:e[rs]?|ing)\b|\brace\s*cars?\b|\bdrifting\b|\bdrift\s+(?:game|challenge|king|arena)\b|\boff[- ]?road\s+(?:driving|truck|jeep|sim(?:ulator)?)\b|\bmotorcycle\b|\bmotocross\b|\bsuperbike\b|\bdriving\s+sim(?:ulator)?\b|\btruck\s+sim(?:ulator)?\b|\bsnowboard(?:ing|s)?\b|\bski(?:ing|s)?\b|\bdownhill\b|\bskateboard(?:ing)?\s+(?:park|sim|game)\b|\bhydrofoils?\b|\bspeedboats?\b|\bjet[- ]?skis?\b|\bpowerboats?\b|\bocean\s+surf(?:ing)?\b/iu,
  // Ball sports & stadium / arena venues
  /足球|篮球|网球|羽毛球|乒乓球|排球|棒球|橄榄球|冰球|高尔夫|保龄球|台球|桌球|斯诺克|点球大战|街头篮球|球场|体育场|体育馆|竞技场|角斗场|\bsoccer\b|\bfootball\b|\bbasketball\b|\btennis\b|\bbadminton\b|\bping[- ]?pong\b|\btable\s+tennis\b|\bvolleyball\b|\bbaseball\b|\brugby\b|\bhockey\b|\bgolf\b|\bbowling\b|\bbilliards?\b|\bsnooker\b|\bpool\s+(?:table|hall|game|cue)\b|\bstadium\b|\bballpark\b|\bsports?\s+arena\b|\bcolosseum\b|\bgladiator\s+arena\b|\bfifa\b|\bnba\b/iu,
  // Shooters (FPS/TPS/Battle Royale), mecha, flight & air/space combat
  /吃鸡|大逃杀|绝地求生|和平精英|第一人称射击|第三人称射击|战术射击|英雄射击|枪战|狙击手|狙击精英|反恐精英|穿越火线|守望先锋|无畏契约|使命召唤|彩虹六号|逃离塔科夫|暗区突围|三角洲行动|喷射战士|斯普拉遁|堡垒之夜|机甲|高达|装甲核心|泰坦陨落|空战|飞行模拟|模拟飞行|飞行(?:游戏|竞速|特技|驾驶)|战斗机|战机空战|太空战机|星际战机|太空狗斗|无人机竞速|穿越机|直升机|开飞机|驾驶飞机|皇牌空战|战争雷霆|\bfps\b|\btps\b|\bfirst[- ]person\s+shoot(?:er|ing)\b|\bthird[- ]person\s+shoot(?:er|ing)\b|\btactical\s+shoot(?:er|ing)\b|\bhero\s+shoot(?:er|ing)\b|\bbattle\s+royale\b|\bpubg\b|\bfortnite\b|\bapex\s+legends\b|\bvalorant\b|\boverwatch\b|\bcounter[- ]?strike\b|\bcs2\b|\bcsgo\b|\bcall\s+of\s+duty\b|\bdoom\b|\bhalo\b|\bquake\b|\bsplatoon\b|\bsniper\s+(?:game|sim(?:ulator)?|elite|mission|shooter)\b|\bextraction\s+shooter\b|\bmecha?\b|\bgundam\b|\barmored\s+core\b|\btitanfall\b|\bdogfight(?:ing|s)?\b|\bair\s+combat\b|\baerial\s+combat\b|\bflight\s+sim(?:ulator|ulation)?\b|\bfighter\s+jet\b|\bspace\s+(?:fighter|combat|dogfight|sim(?:ulator)?)\b|\bstarfighter\b|\bdrone\s+rac(?:e[rs]?|ing)\b|\bfpv\s+drone\b|\bace\s+combat\b|\bhelicopter\s+(?:sim(?:ulator)?|combat|flight)\b/iu,
  // 3D runners, MOBA, action RPG / soulslike, open-world & voxel sandbox IPs
  /地铁跑酷|神庙逃亡|镜之边缘|糖豆人|蛋仔派对|人类一败涂地|猛兽派对|动物派对|王者荣耀|英雄联盟|刀塔|原神|鸣潮|塞尔达|旷野之息|王国之泪|黑神话|艾尔登法环|黑暗之魂|黑魂|只狼|魂类|类魂|怪物猎人|鬼泣|战神|刺客信条|侠盗猎车|赛博朋克\s*2077|荒野大镖客|开放世界|沙盒建造|方块建造|体素(?:世界|沙盒|建造|竞技场)|我的世界|迷你世界|罗布乐思|乐高世界|生存建造|无人深空|深海迷航|幻兽帕鲁|太空工程师|城市天际线|\bsubway\s+surfers?\b|\btemple\s+run\b|\bmirror'?s\s+edge\b|\bfall\s+guys\b|\bhuman\s+fall\s+flat\b|\bparty\s+animals\b|\bgang\s+beasts\b|\bmoba\b|\bleague\s+of\s+legends\b|\bdota\s*2?\b|\bhonor\s+of\s+kings\b|\barena\s+of\s+valor\b|\bgenshin(?:\s+impact)?\b|\bzelda\b|\bsouls[- ]?like\b|\bdark\s+souls\b|\belden\s+ring\b|\bsekiro\b|\bmonster\s+hunter\b|\bcyberpunk\s*2077\b|\bopen[- ]world\b|\bminecraft\b|\broblox\b|\bvoxel\s+(?:sandbox|world|builder|craft(?:ing)?|arena|game)\b|\bsandbox\s+(?:builder|building|survival|world)\b|\bsubnautica\b|\bpalworld\b|\bgta\b|\bgrand\s+theft\s+auto\b|\bcities\s+skylines\b/iu,
  // Tactile 3D craft & miniature diorama genres (parity with FastFirstPlayableDirector)
  /座钟|陶轮|陶艺|黏土|粘土|金缮|高架|屋顶.*送信|月面|星轨|折纸.*小岛|机关盒|\bpottery\b|\bclay\s+wheel\b|\bkintsugi\b|\bclockwork\b|\bpuzzle\s+box\b|\bmoon\s+rover\b/iu,
];

export function matchesNatural3DCue(text: string): boolean {
  return NATURAL_3D_CUE_PATTERNS.some((pattern) => pattern.test(text));
}

export function detectPromptExplicitEngine(text: string): StudioEngineId | undefined {
  if (EXPLICIT_GODOT_ENGINE_RE.test(text)) return "godot-4";
  if (EXPLICIT_PHASER_ENGINE_RE.test(text)) return "phaser-2d";
  if (EXPLICIT_THREE_ENGINE_RE.test(text)) return "three-3d";
  return undefined;
}

const ROUTING_EXCLUSION_CLAUSE_RE = /^(?:明确\s*)?(?:不要|不(?:使用|用|做|是|想要)|别(?:用|做)|禁止|无需)|^(?:please\s+)?(?:no|not|without|avoid|exclude|do not|don't|instead of|rather than)\b/iu;

function extractPositiveRoutingClauses(prompt: string): string[] {
  return prompt
    .split(/[，。；！？,;!?\n]+|\.(?=\s|$)/u)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0 && !ROUTING_BACKGROUND_REF_RE.test(clause) && !ROUTING_EXCLUSION_CLAUSE_RE.test(clause))
    .map((clause) => clause.replace(NEGATED_ENGINE_OR_DIM_CUE_RE, " "));
}

const KART_CUE = /卡丁车|\bkart\s*rider\b|\bkartrider\b|\bmario\s+kart\b|\b(?:go[- ]?)?karts?\b|\bkarting\b/iu;
const EXCLUDED_KART = /(?:不要|不用|不是|别做|禁止|不想要|只是)\s*(?:做(?:成)?\s*)?(?:卡丁车|\bkart)|\b(?:no|not|without|avoid|instead of|rather than|don't (?:make|use)|do not (?:make|use))\s+(?:a\s+|an\s+)?(?:mario\s+|go[- ]?)?kart/iu;
const KART_COMPARISON = /(?:像|类比|类似|比喻)\s*(?:跑跑)?卡丁车|\b(?:like|inspired by)\s+(?:a\s+|an\s+)?(?:mario\s+|go[- ]?)?kart/iu;

function isKartGameplayClause(clause: string): boolean {
  return KART_CUE.test(clause) && !EXCLUDED_KART.test(clause) &&
    (!KART_COMPARISON.test(clause) || /竞速|赛道|\brac(?:e|er|ing)\b/iu.test(clause)) &&
    !/(?:摆设|装饰|贴纸|只出现在|作为背景|(?:^|\s)(?:decor(?:ation)?|sticker|backdrop)(?:\s|$))/iu.test(clause);
}

export function hasPositiveKartGameplay(prompt: string): boolean {
  return extractPositiveRoutingClauses(prompt).some(isKartGameplayClause);
}

export interface PromptEngineDimensionIntent {
  readonly explicitEngine?: StudioEngineId;
  readonly explicitDimension?: "2d" | "3d";
  readonly excludes3D: boolean;
  readonly implicit2D: boolean;
  readonly natural3D: boolean;
  readonly dimension: "2d" | "3d";
  readonly engineId: StudioEngineId;
}

/**
 * Single authoritative 2D/3D engine & dimension classifier shared by both
 * `routePromptToArchetype` (`@pressmake/protocol`) and `planFastFirstPlayable` (`@pressmake/studio-host`).
 *
 * Priority:
 * 1. Explicit engine (`preferredEngineId` / `explicitEngine` / Godot / Phaser / Three.js)
 * 2. Explicit dimension (`2D`/`二维` vs `3D`/`三维`/`立体`, honoring explicit 3D negation)
 * 3. `force3D` (e.g. verified 3D offline pilot match)
 * 4. Implicit 2D style, perspective, or classic 2D genre (`像素`, `横版`, `俯视`, `卡牌`, `消消乐`, ...)
 * 5. Natural 3D genre, perspective, or iconic 3D IP (`火箭联盟`, `Rocket League`, `地铁跑酷`, `空战`, `MOBA`, ...)
 * 6. Fallback `"2d"` / `"phaser-2d"` for unspecified abstract/UI/2D prompts
 */
export function classifyPromptEngineAndDimension(
  prompt: string,
  opts?: {
    readonly preferredEngineId?: StudioEngineId;
    readonly explicitEngine?: StudioEngineId;
    readonly rawPrompt?: string;
    readonly force3D?: boolean;
  },
): PromptEngineDimensionIntent {
  const rawSource = opts?.rawPrompt ?? prompt;
  const effectiveText = opts?.rawPrompt !== undefined ? prompt.trim() : extractPositiveRoutingClauses(prompt).join("，");

  const detectedEngine = detectPromptExplicitEngine(effectiveText);
  const explicitEngine = opts?.preferredEngineId ?? opts?.explicitEngine ?? detectedEngine;

  const hasExplicit2D = EXPLICIT_2D_DIMENSION_RE.test(effectiveText);
  const hasExplicit3D = EXPLICIT_3D_DIMENSION_RE.test(effectiveText);
  const excludes3D = NEGATED_3D_CUE_RE.test(rawSource) && !hasExplicit3D;
  const explicitDimension: "2d" | "3d" | undefined =
    hasExplicit2D && !hasExplicit3D ? "2d"
    : hasExplicit3D && !hasExplicit2D ? "3d"
    : hasExplicit2D ? "2d"
    : undefined;

  const implicit2D = IMPLICIT_2D_STYLE_OR_GENRE_RE.test(effectiveText);
  const natural3D = matchesNatural3DCue(effectiveText);

  const dimension: "2d" | "3d" = (() => {
    if (explicitEngine === "phaser-2d") return "2d";
    if (explicitEngine === "three-3d") return "3d";
    if (explicitDimension) return explicitDimension;
    if (excludes3D) return "2d";
    if (opts?.force3D) return "3d";
    if (implicit2D) return "2d";
    if (natural3D) return "3d";
    return "2d";
  })();

  const engineId: StudioEngineId = explicitEngine ?? (dimension === "3d" ? "three-3d" : "phaser-2d");

  return {
    ...(explicitEngine ? { explicitEngine } : {}),
    ...(explicitDimension ? { explicitDimension } : {}),
    excludes3D,
    implicit2D,
    natural3D,
    dimension,
    engineId,
  };
}

/**
 * Deterministic one-sentence prompt router: maps a creator's natural-language prompt
 * to a potentially useful mechanic and engine. Project initialization independently resolves original versus remix.
 */
export function routePromptToArchetype(
  prompt: string,
  opts?: { preferredEngineId?: StudioEngineId; preferIndependent3DRuntime?: boolean; preferThreeRuntime?: boolean },
): PromptRouteDecision {
  const text = extractPositiveRoutingClauses(prompt).filter(clause => !KART_CUE.test(clause) || isKartGameplayClause(clause)).join("，");
  const intent = classifyPromptEngineAndDimension(text, {
    rawPrompt: prompt,
    ...(opts?.preferredEngineId ? { preferredEngineId: opts.preferredEngineId } : {}),
  });
  const dimension = intent.explicitDimension === "2d" ? 2 : intent.explicitDimension === "3d" ? 3 : undefined;
  const engine =
    intent.explicitEngine ??
    (intent.dimension === "3d" ? "three-3d" : intent.explicitDimension === "2d" || intent.excludes3D || intent.implicit2D ? "phaser-2d" : undefined);
  const wants3D = intent.dimension === "3d";
  const wantsPortrait = /9:16|竖屏|试玩广告|单指/i.test(text);

  if ((!engine || engine === "three-3d") && dimension !== 2 && !VEHICLE_ARENA_3D_RE.test(text)) {
    const street = text.match(/跑跑卡丁车|卡丁车|马里奥赛车|极品飞车|赛车|飙车|漂移.*氮气|氮气.*漂移|\bkart\s*rider\b|\bkartrider\b|\bmario\s*kart\b|\bgo[- ]?karts?\b|\bkart(?:ing|s)?\s*(?:rac(?:e[rs]?|ing)|drift|game)?\b|\bneed\s*for\s*speed\b|\b(?:street|drift|car)\s*rac(?:e[rs]?|ing)\b|\brace\s*cars?\b/gi) ?? [];
    const streetDetails = text.match(/超跑|卡丁|\bnfs\b|\bsupercars?\b|\bnitro\b|\basphalt\b|\bkarts?\b/gi) ?? [];
    const ocean = text.match(/水翼(?:艇|竞速)?|海上.*冲浪|\bhydrofoils?\b|\btidebreaker\b|\bocean\s*surf(?:ing)?\b|\bwave[ -]rid(?:e[rs]?|ing)\b/gi) ?? [];
    const oceanDetails = text.match(/海蚀拱门|点亮灯塔|灯塔|\bsea\s*arch\b|\blighthouses?\b/gi) ?? [];
    const runtimeMatch = (
      id: keyof typeof THREE_RUNTIME_ROUTES, strong: string[], details: string[], corroboration: RegExp,
    ) => {
      const supportingCue = corroboration.exec(text)?.[0];
      if (!strong.length && !(details.length && supportingCue)) return undefined;
      const cues = [...new Set([...strong, ...details, ...(supportingCue ? [supportingCue] : [])])];
      return makeRuntimeRoute(
        THREE_RUNTIME_ROUTES[id],
        cues,
        Math.min(96, 72 + cues.length * 8) / 100,
        resolveLookSpecForPrompt(text, "three-3d").presetId,
      );
    };
    const streetRoute = runtimeMatch("street-racer-3d", street, streetDetails, /漂移|\b(?:drift|drifting|racing|roadster)\b/i);
    const oceanRoute = runtimeMatch("ocean-skiff-3d", ocean, oceanDetails, /海浪|海上|快艇|\b(?:ocean|waves?|skiff|motorboat)\b/i);
    if (streetRoute && (!oceanRoute || street.length >= ocean.length)) return streetRoute;
    if (oceanRoute) return oceanRoute;
  }

  let best: { tpl: CanonicalTemplateSpec; score: number } | null = null;

  for (const rule of PROMPT_ROUTE_RULES) {
    const tpl = CANONICAL_TEMPLATE_CATALOG.find((t) => t.skeletonId === rule.skeletonId);
    if (!tpl) continue;
    if (engine && tpl.engineId !== engine) continue;
    if (!engine && tpl.engineId === "godot-4") continue;
    if (engine === "godot-4" && dimension && !tpl.archetypeId.endsWith(dimension + "d")) continue;

    let score = 0;
    for (const pat of rule.patterns) {
      const m = pat.exec(text);
      if (m) {
        score += 3;
      }
    }
    if (score === 0) continue;
    for (const pat of rule.bonusPatterns ?? []) {
      const m = pat.exec(text);
      if (m) {
        score += 1;
      }
    }
    if (wants3D && tpl.engineId === "three-3d") score += 1.5;
    if (wantsPortrait && tpl.aspect === "9:16") score += 2;

    if (!best || score > best.score) {
      best = { tpl, score };
    }
  }

  if (!best) {
    const engineId = engine ?? (wants3D ? "three-3d" : "phaser-2d");
    const is3d = engineId === "three-3d" || (engineId === "godot-4" && dimension === 3);
    return {
      engineId, skeletonId: "blank", archetypeId: is3d ? "custom-3d-runtime" : "custom-2d-runtime",
      ...(is3d ? { lookPreset: resolveLookSpecForPrompt(text, engineId).presetId } : {}),
      confidence: 0, matchedCues: [],
      runtimePackages: engineId === "three-3d" ? ["three", "@pressmake/three-runtime"] : engineId === "phaser-2d" ? ["phaser"] : [],
      recommendedSkills: withUniversalUiSkill(withEngineCoreSkill(engineId, [
        "game-studio",
        ...(is3d ? ["3d-asset-pipeline"] : ["sprite-2d-pipeline", "game-juice-tuning"]),
        "game-playtest-qa",
      ])),
      directorHint: "Derive the player interaction, camera, art and acceptance criteria from the creator’s brief.",
    };
  }
  const tpl = best.tpl;
  const rule = PROMPT_ROUTE_RULES.find(item => item.skeletonId === tpl.skeletonId)!;
  const matchedCues = [...rule.patterns, ...(rule.bonusPatterns ?? [])].flatMap(pattern => {
    const match = pattern.exec(text);
    return match ? [match[0]] : [];
  });
  const confidence = Math.min(0.98, 0.55 + best.score * 0.1);
  const is3dTemplate = tpl.engineId === "three-3d" || (tpl.engineId === "godot-4" && tpl.archetypeId.endsWith("3d"));
  return {
    archetypeId: tpl.archetypeId, engineId: tpl.engineId, skeletonId: tpl.skeletonId,
    ...(is3dTemplate ? { lookPreset: resolveLookSpecForPrompt(text, tpl.engineId).presetId } : {}),
    confidence: Number(confidence.toFixed(2)),
    matchedCues, runtimePackages: tpl.runtimePackages,
    recommendedSkills: withUniversalUiSkill(tpl.recommendedSkills), directorHint: rule.directorHint,
  };
}

export interface PromptStartDecision {
  readonly engineId: StudioEngineId;
  readonly skeletonId: string;
  readonly archetypeId?: ArchetypeId;
  readonly lookPreset?: LookPresetId;
}

/** A typed original brief borrows capabilities, never an example game's locked rules. */
export function resolvePromptStart(prompt: string, preferredEngineId?: StudioEngineId): PromptStartDecision {
  const route = routePromptToArchetype(prompt, preferredEngineId ? { preferredEngineId } : {});
  const text = prompt.trim().toLowerCase();
  const namedRemix = CANONICAL_TEMPLATE_CATALOG.find(template => {
    if (preferredEngineId && template.engineId !== preferredEngineId) return false;
    return [template.skeletonId, template.name.toLowerCase(), template.nameZh].some(name => {
      const index = text.indexOf(name);
      if (index < 0) return false;
      const prefix = text.slice(0, index).trimEnd();
      const suffix = text.slice(index + name.length).trimStart();
      return text === name || /^(?:请)?(?:使用|选用|改编|基于|从|在)\s*[《「【]?$/u.test(prefix) &&
        /^(?:[》」】]?\s*(?:模板|示例|二创|改编|的基础上))/u.test(suffix) ||
        /^(?:(?:please )?(?:remix|adapt)|(?:please )?(?:use|start from|build on)(?: the)?)\s*$/.test(prefix) &&
          (!suffix || /^(?:template\b|starter\b|and\b|into\b|with\b|[,，.])/i.test(suffix)) ||
        !prefix && /^(?:模板| template)\s*(?:$|[，,。])/i.test(text.slice(index + name.length));
    });
  });
  if (namedRemix) return { engineId: namedRemix.engineId, skeletonId: namedRemix.skeletonId };
  const is3d = route.engineId === "three-3d" || (route.engineId === "godot-4" && route.archetypeId.endsWith("3d")) ||
    route.archetypeId === "custom-3d-runtime";
  const archetypeId = findThreeRuntimeArchetype(route.archetypeId)?.archetypeId ??
    (is3d ? "custom-3d-runtime" : "custom-2d-runtime");
  const lookPreset = is3d ? (route.lookPreset ?? resolveLookSpecForPrompt(prompt, route.engineId).presetId) : undefined;
  return { engineId: route.engineId, skeletonId: "blank", archetypeId, ...(lookPreset ? { lookPreset } : {}) };
}

/** The engine-owned core skill every project on that engine must receive (template, blank or routed). */
export const ENGINE_CORE_SKILL: Readonly<Record<StudioEngineId, string>> = {
  "phaser-2d": "phaser-2d",
  "three-3d": "three-3d-creator",
  "godot-4": "godot-4-creator",
};

/** Universal Game UI & mobile-native controls skill promoted across all creation paths. */
export const UNIVERSAL_UI_SKILL = "game-ui-frontend";

/** Returns `skills` with `game-ui-frontend` inserted right before `game-playtest-qa` (or at end) when missing. */
export function withUniversalUiSkill(skills: readonly string[]): readonly string[] {
  if (skills.includes(UNIVERSAL_UI_SKILL)) return skills;
  const next = [...skills];
  const qaIdx = next.indexOf("game-playtest-qa");
  if (qaIdx >= 0) next.splice(qaIdx, 0, UNIVERSAL_UI_SKILL);
  else next.push(UNIVERSAL_UI_SKILL);
  return next;
}

/** Returns `skills` with the engine core skill inserted right after `game-studio` (or first) when missing. */
export function withEngineCoreSkill(engineId: string | undefined, skills: readonly string[]): readonly string[] {
  const core = engineId ? ENGINE_CORE_SKILL[engineId as StudioEngineId] : undefined;
  if (!core || skills.includes(core)) return skills;
  const next = [...skills];
  const studioIdx = next.indexOf("game-studio");
  next.splice(studioIdx >= 0 ? studioIdx + 1 : 0, 0, core);
  return next;
}

export interface SkillSelectionResult {
  readonly route: PromptRouteDecision;
  readonly skillSlugs: readonly string[];
  readonly runtimePackages: readonly string[];
}

// These named archetypes have no starter. A conflicting prompt must not
// turn them into an unrelated template. Generic custom runtimes still route by intent.
const independentArchetypes: readonly ArchetypeId[] = [
  "topdown-roguelike-2d", "sailing-race-2d", "cozy-sandbox-2d", "arena-defense-3d",
];

/**
 * Selects the exact set of Studio + Engine skills to inject for a given user prompt or skeleton,
 * while preserving any explicitly user-invoked skills (`/skill-slug`).
 */
export function resolveArchetypeSkills(params: {
  prompt?: string;
  engineId?: StudioEngineId;
  skeletonId?: string;
  archetypeId?: string;
  lookPreset?: LookPresetId;
  explicitSkills?: readonly string[];
}): SkillSelectionResult {
  const skeleton = CANONICAL_TEMPLATE_CATALOG.find(t => t.skeletonId === params.skeletonId);
  const runtimeArchetype = !skeleton && (params.engineId === undefined || params.engineId === "three-3d")
    ? findThreeRuntimeArchetype(params.archetypeId)
    : undefined;
  const matchedTemplate = skeleton ?? (!params.archetypeId?.startsWith("custom-")
    ? CANONICAL_TEMPLATE_CATALOG.find(t => t.archetypeId === params.archetypeId &&
        (!params.engineId || t.engineId === params.engineId))
    : undefined);
  const independent = !skeleton && independentArchetypes.find(id => id === params.archetypeId);
  const is3dTemplate = matchedTemplate
    ? matchedTemplate.engineId === "three-3d" || (matchedTemplate.engineId === "godot-4" && matchedTemplate.archetypeId.endsWith("3d"))
    : false;
  let route: PromptRouteDecision = runtimeArchetype
    ? makeRuntimeRoute(
        runtimeArchetype,
        [runtimeArchetype.archetypeId],
        1,
        params.lookPreset ?? resolveLookSpecForPrompt(params.prompt ?? "", "three-3d").presetId,
      )
    : matchedTemplate
    ? {
        archetypeId: matchedTemplate.archetypeId,
        engineId: matchedTemplate.engineId,
        skeletonId: matchedTemplate.skeletonId,
        ...(is3dTemplate
          ? { lookPreset: params.lookPreset ?? resolveLookSpecForPrompt(params.prompt ?? matchedTemplate.name, matchedTemplate.engineId).presetId }
          : {}),
        confidence: 1,
        matchedCues: [matchedTemplate.skeletonId],
        runtimePackages: matchedTemplate.runtimePackages,
        recommendedSkills: matchedTemplate.recommendedSkills,
        directorHint: `Follow ${matchedTemplate.name} (${matchedTemplate.archetypeId}) vertical-slice architecture.`,
      }
    : routePromptToArchetype(independent ? "" : params.prompt ?? "", {
        ...(params.engineId ? { preferredEngineId: params.engineId }
          : independent ? { preferredEngineId: independent.endsWith("3d") ? "three-3d" : "phaser-2d" } : {}),
      });
  if (independent) route = { ...route, archetypeId: independent, confidence: 1, matchedCues: [independent] };
  if (route.archetypeId === "topdown-roguelike-2d" ||
      (route.archetypeId === "custom-2d-runtime" && extractPositiveRoutingClauses(params.prompt ?? "")
        .some(clause => /\u8089\u9e3d|\brogue[- ]?(?:like|lite)\b/i.test(clause)))) {
    route = { ...route, recommendedSkills: [...route.recommendedSkills, "roguelike-balance"] };
  }

  const recommendedSkills = withUniversalUiSkill(withEngineCoreSkill(route.engineId, route.recommendedSkills));
  if (recommendedSkills !== route.recommendedSkills) route = { ...route, recommendedSkills };

  const merged = new Set<string>();
  for (const slug of params.explicitSkills ?? []) {
    if (slug.trim()) merged.add(slug.trim().toLowerCase());
  }

  for (const slug of route.recommendedSkills) merged.add(slug);
  return {
    route,
    skillSlugs: [...merged],
    runtimePackages: route.runtimePackages,
  };
}

export type StudioTemplateCatalogItem = CanonicalTemplateSpec;

export interface StudioEngineCatalogItem {
  engineId: "phaser-2d" | "three-3d" | "godot-4";
  displayName: string;
  tagline: string;
  defaultSkeletonId: string;
  defaultProjectName: string;
  blankSkeletonId: string;
  blankProjectName: string;
  blankTagline: string;
  requiresLocalRuntime: boolean;
  templates: readonly StudioTemplateCatalogItem[];
}

export const KNOWN_TEMPLATE_COVER_FILES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries([...CANONICAL_TEMPLATE_CATALOG.map(t => t.skeletonId), LOCAL_HARBOR_POST_SKELETON_ID]
    .map(id => [id, templateCoverFile(id)])),
);

export const STUDIO_TEMPLATE_CATALOG: readonly StudioTemplateCatalogItem[] = CANONICAL_TEMPLATE_CATALOG;

export function findStudioTemplate(skeletonId?: string): StudioTemplateCatalogItem | undefined {
  if (!skeletonId) return undefined;
  return STUDIO_TEMPLATE_CATALOG.find((t) => t.skeletonId === skeletonId);
}

export function minimumGodotVersionForTemplate(skeletonId?: string): string {
  return findStudioTemplate(skeletonId)?.minimumGodotVersion ?? "4.3";
}

export function meetsGodotMinimumVersion(version: string | undefined, minimum: string): boolean {
  const installed = /^(\d+)\.(\d+)/.exec(version ?? "");
  const [major, minor] = minimum.split(".").map(Number);
  if (!installed || major === undefined || minor === undefined) return false;
  return Number(installed[1]) > major || (Number(installed[1]) === major && Number(installed[2]) >= minor);
}

export const STUDIO_ENGINE_CATALOG: readonly StudioEngineCatalogItem[] = [
  {
    engineId: "phaser-2d",
    displayName: "Phaser 2D",
    tagline: "内置 2 款可玩 2D 旗舰模板（像素跃迁 / 星门战团），免 Key 试玩调参",
    defaultSkeletonId: "pixel-dash",
    defaultProjectName: "Pixel Dash",
    blankSkeletonId: "blank",
    blankProjectName: "My 2D Game",
    blankTagline: "纯净 2D 空白画布，轻快流畅，适合横竖屏与像素游戏",
    requiresLocalRuntime: false,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "phaser-2d"),
  },
  {
    engineId: "three-3d",
    displayName: "Three.js 3D",
    tagline: "内置 9 款 3D 可玩模板（断潮行动 / 开放世界赛车 / 圣符峡谷 / 铜风浮港 / 星晷工坊 / 苇灯邮航 / 午夜赛线 / 极雪御行 / 橘风冲线），支持 @pressmake/three-runtime 底座与实时调参",
    defaultSkeletonId: "reedlight-post",
    defaultProjectName: "Reedlight Post",
    blankSkeletonId: "blank",
    blankProjectName: "My 3D Game",
    blankTagline: "纯净 3D 立体场景，开箱即用，适合赛车、探索与动作游戏",
    requiresLocalRuntime: false,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "three-3d"),
  },
  {
    engineId: "godot-4",
    displayName: "Godot 4",
    tagline: "灯笼跳跃 2D、符文密室 3D（Godot 4.3+）及霓虹夜行 3D（Godot 4.7+），均需对应的单线程 Web 模板",
    defaultSkeletonId: "lantern-hopper",
    defaultProjectName: "Lantern Hopper",
    blankSkeletonId: "blank",
    blankProjectName: "My Godot Game",
    blankTagline: "纯净 Godot 4 空白工程，随时用 AI 或本机 Godot 编辑",
    requiresLocalRuntime: true,
    templates: STUDIO_TEMPLATE_CATALOG.filter((t) => t.engineId === "godot-4"),
  },
] as const;

