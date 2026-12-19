import type { PierId, RelayLeg, VehicleMode } from "./types.ts";

export type Locale = "zh-CN" | "en";

export function normalizeLocale(raw: unknown): Locale | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.startsWith("zh") ? "zh-CN" : "en";
}

export function resolveInitialLocale(): Locale {
  if (typeof window === "undefined") return "en";
  const fromQuery = normalizeLocale(new URLSearchParams(window.location.search).get("lang"));
  if (fromQuery) return fromQuery;
  const fromGlobal = normalizeLocale((window as Window & { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__);
  if (fromGlobal) return fromGlobal;
  return normalizeLocale(typeof navigator !== "undefined" ? navigator.language : "") ?? "en";
}

export function subscribeLocaleChange(onChange: (locale: Locale) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const handler = (ev: MessageEvent): void => {
    const data = ev.data as { type?: unknown; locale?: unknown } | null | undefined;
    if (!data || data.type !== "pressmake:set-locale" || typeof data.locale !== "string") return;
    const next = normalizeLocale(data.locale);
    if (!next) return;
    (window as Window & { __PRESSMAKE_LOCALE__?: Locale }).__PRESSMAKE_LOCALE__ = next;
    onChange(next);
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}

export interface SkyportStrings {
  readonly docTitle: string;
  readonly stageAria: string;
  readonly canvasAria: string;
  readonly title: string;
  readonly subtitle: string;
  readonly welcomeNote: string;
  readonly modeRelay: string;
  readonly modeExplore: string;
  readonly startBtn: string;
  readonly scoreLabel: string;
  readonly cratesLabel: string;
  readonly legLabel: string;
  readonly modeLabel: string;
  readonly steamLabel: string;
  readonly exploreTag: string;
  readonly vehicleNames: Record<VehicleMode, string>;
  readonly relayLegTags: Record<RelayLeg, string>;
  readonly relayBadgeText: (active: VehicleMode, leg: RelayLeg) => string;
  readonly trainDeliverPrompt: string;
  readonly trainDeliverPromptTouch: string;
  readonly touchActionLabels: Record<VehicleMode, readonly [string, string, string]>;
  readonly camTight: string;
  readonly camWide: string;
  readonly camRoam: string;
  readonly camCabin: string;
  readonly camExterior: string;
  readonly camAria: string;
  readonly modeAria: string;
  readonly muteAria: string;
  readonly pauseAria: string;
  readonly resumeAria: string;
  readonly restartAria: string;
  readonly controlsHintByVehicle: Record<VehicleMode, string>;
  readonly touchUp: string;
  readonly touchDown: string;
  readonly pausedTitle: string;
  readonly pausedDesc: string;
  readonly resumeBtn: string;
  readonly resultsTitle: string;
  readonly playAgainBtn: string;
  readonly switchExploreBtn: string;
  readonly piers: Record<PierId, string>;
  readonly bannerSwitchBike: string;
  readonly bannerSwitchTrain: string;
  readonly bannerSwitchSkiff: string;
  readonly bannerWingGlide: string;
  readonly bannerBellCheer: (count: number) => string;
  readonly bannerRelayBikeDone: string;
  readonly bannerRelayTrainDone: string;
  readonly bannerRelayGrandSlam: (loops: number, pts: number) => string;
  readonly bannerTrainCruiseOn: string;
  readonly bannerTrainCruiseOff: string;
  readonly bannerTrainWhistle: string;
  readonly bannerTrainDelivery: (stationName: string, pts: number) => string;
  readonly bannerCabinOn: string;
  readonly bannerCabinOff: string;
  readonly bannerScenicVista: (name: string, pts: number) => string;
  readonly bannerBump: string;
  readonly waypointText: (name: string, distMeters: number) => string;
  readonly resultsSummary: (score: number, deliveries: number, vistas: number) => string;
}

const STRINGS: Record<Locale, SkyportStrings> = {
  en: {
    docTitle: "Brasswind Skyport",
    stageAria: "Brasswind Skyport 3D Tri-Mode Playground",
    canvasAria: "Brasswind Skyport interactive three-tier city",
    title: "Brasswind Skyport",
    subtitle: "Land · Rail · Sky Tri-Mode Playground",
    welcomeNote: "Pedal a folding-wing bicycle through flower plazas, steer a 3-car steam train over waterfall arches, and pilot a brass skiff across the clouds.",
    modeRelay: "Relay Express",
    modeExplore: "Free Explore",
    startBtn: "Begin Journey",
    scoreLabel: "SCORE",
    cratesLabel: "MAIL",
    legLabel: "RELAY",
    modeLabel: "MODE",
    steamLabel: "STEAM",
    exploreTag: "ROAM",
    vehicleNames: {
      bike: "1 Bike",
      train: "2 Train",
      skiff: "3 Skiff",
    },
    relayLegTags: {
      bike: "LAND",
      train: "RAIL",
      skiff: "SKY",
    },
    relayBadgeText: (active, leg) => {
      const legNum = leg === "bike" ? "1" : leg === "train" ? "2" : "3";
      const legShort = leg === "bike" ? "BIKE" : leg === "train" ? "TRAIN" : "SKIFF";
      if (active === leg) return `L${legNum}·${legShort}`;
      const actShort = active === "bike" ? "BIKE" : active === "train" ? "TRAIN" : "SKIFF";
      return `${actShort} · L${legNum}:${legShort}`;
    },
    trainDeliverPrompt: "STATION MAILBOX · PRESS E TO LAUNCH MAIL",
    trainDeliverPromptTouch: "STATION REACHED · TAP [MAIL]",
    touchActionLabels: {
      bike: ["BELL", "SPRINT", "JUMP"],
      train: ["WHISTLE", "CRUISE", "MAIL"],
      skiff: ["HOVER", "BOOST", "BOOST"],
    },
    camTight: "Chase",
    camWide: "Cinema",
    camRoam: "Orbit",
    camCabin: "Cabin",
    camExterior: "Track",
    camAria: "Switch camera view",
    modeAria: "Switch play mode",
    muteAria: "Toggle sound",
    pauseAria: "Pause",
    resumeAria: "Resume",
    restartAria: "Restart",
    controlsHintByVehicle: {
      bike: "WASD Ride · Shift Sprint · Space Jump/Glide · Drag Look · H Bell · 1/2/3",
      train: "W/S Speed · Space Auto-Cruise · Drag Look · E Mail · H Whistle · Tab Cabin",
      skiff: "WASD Fly · Space/E Up · Q/C Down · Shift Boost · Drag Free-Look · 1/2/3",
    },
    touchUp: "Climb",
    touchDown: "Dive",
    pausedTitle: "Skyport Paused",
    pausedDesc: "Clockwork gears idling above the clouds.",
    resumeBtn: "Resume Journey",
    resultsTitle: "Relay Run Complete",
    playAgainBtn: "Play Again",
    switchExploreBtn: "Free Explore",
    piers: {
      sunArch: "Sun-Arch Quay",
      astrolabe: "Astrolabe Terrace",
      aqueduct: "Aqueduct Market",
      drydock: "Drydock Wharf",
      windmill: "Windmill Beacon",
    },
    bannerSwitchBike: "Lower Quarter · Brass Wing-Bike",
    bannerSwitchTrain: "Mid Viaduct · 3-Car Steam Sky-Train",
    bannerSwitchSkiff: "Upper Sky · Brass Airship Skiff",
    bannerWingGlide: "Glider Wings Deployed!",
    bannerBellCheer: (count) => `Ring-Ring! ${count} Citizens Cheering!`,
    bannerRelayBikeDone: "Land Leg Complete! Press 2 to Board Steam Train",
    bannerRelayTrainDone: "Rail Leg Complete! Press 3 to Launch Brass Skiff",
    bannerRelayGrandSlam: (loops, pts) => `TRI-MODE RELAY #${loops} GRAND SLAM!  +${pts}`,
    bannerTrainCruiseOn: "Scenic Auto-Cruise ON · Touring the Full Skyport Loop!",
    bannerTrainCruiseOff: "Manual Steam Throttle · W/S Speed Control",
    bannerTrainWhistle: "Steam Whistle Echoing Across the Harbor!",
    bannerTrainDelivery: (name, pts) => `Express Mail Delivered to ${name}!  +${pts}`,
    bannerCabinOn: "Observation Coach · First-Person Window",
    bannerCabinOff: "Viaduct Exterior Tracking View",
    bannerScenicVista: (name, pts) => `Sky Vista Reached · ${name}!  +${pts}`,
    bannerBump: "Brass Hull Grazed Stonework",
    waypointText: (name, distMeters) => `${name} · ${Math.max(1, Math.round(distMeters))}m`,
    resultsSummary: (score, deliveries, vistas) =>
      `${score} pts · ${deliveries} deliveries · ${vistas} sky vistas`,
  },
  "zh-CN": {
    docTitle: "铜风浮港",
    stageAria: "铜风浮港陆轨空三态三维游乐场",
    canvasAria: "铜风浮港三层立体浮空城",
    title: "铜风浮港",
    subtitle: "陆 · 轨 · 空 三态秒切游乐场",
    welcomeNote: "下层骑黄铜发条单车穿花市展翼飞跃，中层乘三节蒸汽小火车漫游千米全城环线，上层驾黄铜飞艇海阔天空翱翔。",
    modeRelay: "三段接力",
    modeExplore: "自由漫游",
    startBtn: "开始畅游",
    scoreLabel: "积分",
    cratesLabel: "送达",
    legLabel: "接力",
    modeLabel: "模式",
    steamLabel: "蒸汽",
    exploreTag: "漫游",
    vehicleNames: {
      bike: "1 单车",
      train: "2 小火车",
      skiff: "3 飞艇",
    },
    relayLegTags: {
      bike: "陆·单车",
      train: "轨·火车",
      skiff: "空·飞艇",
    },
    relayBadgeText: (active, leg) => {
      const legNum = leg === "bike" ? "1" : leg === "train" ? "2" : "3";
      const legShort = leg === "bike" ? "单车" : leg === "train" ? "火车" : "飞艇";
      if (active === leg) return `${legNum}棒·${legShort}`;
      const actShort = active === "bike" ? "单车" : active === "train" ? "火车" : "飞艇";
      return `${actShort}·待${legNum}棒${legShort}`;
    },
    trainDeliverPrompt: "抵达高架站台 · 按 E 弹射邮包",
    trainDeliverPromptTouch: "抵达高架站台 · 点击【投邮】弹射邮包",
    touchActionLabels: {
      bike: ["按铃", "冲刺", "跳跃"],
      train: ["汽笛", "巡航", "投邮"],
      skiff: ["悬停", "加速", "加速"],
    },
    camTight: "跟拍",
    camWide: "电影",
    camRoam: "环绕",
    camCabin: "观景窗",
    camExterior: "外景",
    camAria: "切换镜头视角",
    modeAria: "切换游玩模式",
    muteAria: "开关音效",
    pauseAria: "暂停",
    resumeAria: "继续",
    restartAria: "重开",
    controlsHintByVehicle: {
      bike: "WASD 骑行 · Shift 冲刺 · 空格 跳/展翼 · 拖拽上下观景 · H 按铃 · 1/2/3",
      train: "W/S 变速 · 空格 自动巡航漫游 · 拖拽环视 · E 投邮 · H 汽笛 · Tab 观景窗",
      skiff: "WASD 飞行 · 空格/E 上升 · Q/C 下降 · Shift 加速 · 拖拽环视 · 1/2/3",
    },
    touchUp: "攀升",
    touchDown: "俯冲",
    pausedTitle: "浮港小憩",
    pausedDesc: "铜风浮港的巨型齿轮正在云端缓缓转动。",
    resumeBtn: "继续畅游",
    resultsTitle: "接力航次完成",
    playAgainBtn: "再来一趟",
    switchExploreBtn: "自由漫游模式",
    piers: {
      sunArch: "日拱主码头",
      astrolabe: "星盘观象露台",
      aqueduct: "悬渠花市码头",
      drydock: "飞艇船坞栈桥",
      windmill: "风车灯塔高台",
    },
    bannerSwitchBike: "切入下层 · 复古黄铜发条单车",
    bannerSwitchTrain: "切入中层 · 三节红漆蒸汽小火车",
    bannerSwitchSkiff: "切入上层 · 云端黄铜飞艇",
    bannerWingGlide: "折叠布翼唰然展开 · 滑翔腾空！",
    bannerBellCheer: (count) => `叮铃铃！${count} 位街坊向你挥手欢呼！`,
    bannerRelayBikeDone: "陆段送达完成！按 2 登上中层蒸汽小火车",
    bannerRelayTrainDone: "轨段送达完成！按 3 驾驶黄铜飞艇升空",
    bannerRelayGrandSlam: (loops, pts) => `陆·轨·空三段接力第 ${loops} 轮大满贯！ +${pts}`,
    bannerTrainCruiseOn: "开启自动巡航赏景 · 环游千米浮空全城！",
    bannerTrainCruiseOff: "手动蒸汽控制 · W/S 自由加减速",
    bannerTrainWhistle: "蒸汽汽笛鸣响 · 白汽漫过云港！",
    bannerTrainDelivery: (name, pts) => `弹簧臂精准投递至${name}！ +${pts}`,
    bannerCabinOn: "1 号玻璃观光车厢 · 第一人称观景窗",
    bannerCabinOff: "高架石桥外景跟拍视角",
    bannerScenicVista: (name, pts) => `云端观景打卡 · ${name}！ +${pts}`,
    bannerBump: "铜壳擦碰石壁 — 顺势滑行避障",
    waypointText: (name, distMeters) => `${name} · ${Math.max(1, Math.round(distMeters))}米`,
    resultsSummary: (score, deliveries, vistas) =>
      `总分 ${score} · 送达 ${deliveries} 单 · 云端观景 ${vistas} 处`,
  },
};

export function getStrings(locale: Locale): SkyportStrings {
  return STRINGS[locale];
}
