import type { PierId } from "./types.ts";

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
  readonly modeExpress: string;
  readonly modeScenic: string;
  readonly startBtn: string;
  readonly scoreLabel: string;
  readonly cratesLabel: string;
  readonly ringsLabel: string;
  readonly steamLabel: string;
  readonly scenicInfinite: string;
  readonly dropReadyPrompt: string;
  readonly dropBtn: string;
  readonly boostBtn: string;
  readonly camChase: string;
  readonly camOrbit: string;
  readonly camAria: string;
  readonly modeAria: string;
  readonly muteAria: string;
  readonly pauseAria: string;
  readonly resumeAria: string;
  readonly restartAria: string;
  readonly controlsHint: string;
  readonly touchUp: string;
  readonly touchDown: string;
  readonly touchLeft: string;
  readonly touchRight: string;
  readonly touchForward: string;
  readonly pausedTitle: string;
  readonly pausedDesc: string;
  readonly resumeBtn: string;
  readonly resultsTitle: string;
  readonly playAgainBtn: string;
  readonly switchScenicBtn: string;
  readonly piers: Record<PierId, string>;
  readonly bannerGearRing: (combo: number, pts: number) => string;
  readonly bannerDelivery: (pierName: string, pts: number, bonusSec: number) => string;
  readonly bannerScenicDelivery: (pierName: string) => string;
  readonly bannerThermal: string;
  readonly bannerBump: string;
  readonly waypointText: (pierName: string, distMeters: number) => string;
  readonly comboText: (combo: number) => string;
  readonly resultsSummary: (score: number, deliveries: number, rings: number, maxCombo: number) => string;
}

const STRINGS: Record<Locale, SkyportStrings> = {
  en: {
    docTitle: "Brasswind Skyport",
    stageAria: "Brasswind Skyport 3D viewport",
    canvasAria: "Brasswind Skyport interactive skyport scene",
    title: "Brasswind Skyport",
    subtitle: "Express Brass-Skiff Courier",
    welcomeNote: "Thread giant brass gear-rings, ride golden thermals, and air-drop express parcels onto floating market piers.",
    modeExpress: "Express 90s",
    modeScenic: "Scenic Flight",
    startBtn: "Launch Skiff",
    scoreLabel: "SCORE",
    cratesLabel: "CRATES",
    ringsLabel: "RINGS",
    steamLabel: "STEAM",
    scenicInfinite: "SCENIC",
    dropReadyPrompt: "SPACE · DROP PARCEL",
    dropBtn: "DROP",
    boostBtn: "BOOST",
    camChase: "Chase",
    camOrbit: "Orbit",
    camAria: "Toggle camera mode",
    modeAria: "Switch flight mode",
    muteAria: "Toggle sound",
    pauseAria: "Pause flight",
    resumeAria: "Resume flight",
    restartAria: "Restart flight",
    controlsHint: "WASD / Arrows Fly · Q/E Altitude · Shift Steam-Boost · Space Air-Drop · C Camera",
    touchUp: "Climb",
    touchDown: "Dive",
    touchLeft: "Left",
    touchRight: "Right",
    touchForward: "Fly",
    pausedTitle: "Skiff Moored",
    pausedDesc: "Propellers idling above the harbor.",
    resumeBtn: "Resume Flight",
    resultsTitle: "Courier Run Complete",
    playAgainBtn: "Fly Again",
    switchScenicBtn: "Scenic Free-Flight",
    piers: {
      sunArch: "Sun-Arch Quay",
      astrolabe: "Astrolabe Terrace",
      aqueduct: "Aqueduct Market",
      drydock: "Drydock Wharf",
      windmill: "Windmill Beacon",
    },
    bannerGearRing: (combo, pts) => `SLIPSTREAM ×${combo}  +${pts}`,
    bannerDelivery: (pierName, pts, bonusSec) => `${pierName} Delivered!  +${pts}  +${bonusSec}s`,
    bannerScenicDelivery: (pierName) => `${pierName} Express Parcel Delivered!`,
    bannerThermal: "Golden Thermal Updraft!",
    bannerBump: "Hull Glanced — Watch the Stonework",
    waypointText: (pierName, distMeters) => `${pierName} · ${Math.max(1, Math.round(distMeters))}m`,
    comboText: (combo) => `×${combo}`,
    resultsSummary: (score, deliveries, rings, maxCombo) =>
      `${score} pts · ${deliveries} deliveries · ${rings} gear-rings · max ×${maxCombo} combo`,
  },
  "zh-CN": {
    docTitle: "铜风浮港",
    stageAria: "铜风浮港三维画面",
    canvasAria: "铜风浮港可驾驶飞艇空域",
    title: "铜风浮港",
    subtitle: "云港铜翼快递航线",
    welcomeNote: "驾驭黄铜飞艇穿过巨型齿轮环与金色热气流，向云端浮空市集码头精准空投特快邮包。",
    modeExpress: "速递 90秒",
    modeScenic: "漫游观景",
    startBtn: "起航飞艇",
    scoreLabel: "积分",
    cratesLabel: "送达",
    ringsLabel: "穿环",
    steamLabel: "蒸汽",
    scenicInfinite: "漫游",
    dropReadyPrompt: "空格 · 空投邮包",
    dropBtn: "空投",
    boostBtn: "蒸汽",
    camChase: "追随",
    camOrbit: "环视",
    camAria: "切换镜头视角",
    modeAria: "切换飞行模式",
    muteAria: "开关音效",
    pauseAria: "暂停飞行",
    resumeAria: "继续飞行",
    restartAria: "重新起航",
    controlsHint: "WASD/方向键 飞行 · Q/E 升降 · Shift 蒸汽推进 · 空格 空投邮包 · C 切换视角",
    touchUp: "攀升",
    touchDown: "俯冲",
    touchLeft: "左转",
    touchRight: "右转",
    touchForward: "前飞",
    pausedTitle: "浮港系泊",
    pausedDesc: "铜翼飞艇正在港湾上空悬停待命。",
    resumeBtn: "继续航行",
    resultsTitle: "特快航次完成",
    playAgainBtn: "再飞一趟",
    switchScenicBtn: "自由漫游模式",
    piers: {
      sunArch: "日拱主码头",
      astrolabe: "星盘观象露台",
      aqueduct: "悬渠花市码头",
      drydock: "飞艇船坞栈桥",
      windmill: "风车灯塔高台",
    },
    bannerGearRing: (combo, pts) => `滑流连击 ×${combo}  +${pts}`,
    bannerDelivery: (pierName, pts, bonusSec) => `${pierName} 送达！ +${pts}  +${bonusSec}秒`,
    bannerScenicDelivery: (pierName) => `${pierName} 特快邮包已精准投递！`,
    bannerThermal: "金色热气流攀升！",
    bannerBump: "轻擦石壁 — 注意楼塔航道",
    waypointText: (pierName, distMeters) => `${pierName} · ${Math.max(1, Math.round(distMeters))}米`,
    comboText: (combo) => `×${combo}`,
    resultsSummary: (score, deliveries, rings, maxCombo) =>
      `总分 ${score} · 送达 ${deliveries} 单 · 穿环 ${rings} 次 · 最高 ×${maxCombo} 连击`,
  },
};

export function getStrings(locale: Locale): SkyportStrings {
  return STRINGS[locale];
}
