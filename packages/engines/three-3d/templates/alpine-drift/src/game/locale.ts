import type { AlpineSurface } from "./terrain.js";
import type { RiderId } from "./types.js";

export type Locale = "zh-CN" | "en";

export function normalizeLocale(raw: unknown): Locale | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.startsWith("zh") ? "zh-CN" : "en";
}

export function resolveInitialLocale(): Locale {
  const win = window as Window & {
    __PRESSMAKE_ACTIVE_LOCALE__?: unknown;
    __PRESSMAKE_LOCALE__?: unknown;
  };
  const fromActive = normalizeLocale(win.__PRESSMAKE_ACTIVE_LOCALE__);
  if (fromActive) return fromActive;
  const fromQuery = normalizeLocale(new URLSearchParams(window.location.search).get("lang"));
  if (fromQuery) return fromQuery;
  const fromGlobal = normalizeLocale(win.__PRESSMAKE_LOCALE__);
  if (fromGlobal) return fromGlobal;
  return normalizeLocale(typeof navigator !== "undefined" ? navigator.language : "") ?? "en";
}

export function subscribeLocaleChange(onChange: (locale: Locale) => void): () => void {
  const handler = (ev: MessageEvent): void => {
    const data = ev.data as { type?: unknown; locale?: unknown } | null | undefined;
    if (!data || data.type !== "pressmake:set-locale" || typeof data.locale !== "string") return;
    const next = normalizeLocale(data.locale);
    if (!next) return;
    const win = window as Window & {
      __PRESSMAKE_ACTIVE_LOCALE__?: Locale;
      __PRESSMAKE_LOCALE__?: Locale;
    };
    win.__PRESSMAKE_ACTIVE_LOCALE__ = next;
    win.__PRESSMAKE_LOCALE__ = next;
    onChange(next);
  };
  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}

export interface RiderLocaleCopy {
  readonly displayName: string;
  readonly callsign: string;
  readonly rideName: string;
  readonly packName: string;
}

export interface AlpineCopy {
  readonly docTitle: string;
  readonly stageAria: string;
  readonly welcomeAria: string;
  readonly wordmarkHtml: string;
  readonly gameSubtitle: string;
  readonly settingSound: string;
  readonly settingSoundOn: string;
  readonly settingSoundOff: string;
  readonly settingQuality: string;
  readonly qualityLevels: readonly [string, string, string, string];
  readonly settingFullscreen: string;
  readonly controlsSummary: string;
  readonly ctrlCarve: string;
  readonly ctrlJump: string;
  readonly ctrlBoost: string;
  readonly ctrlSwitchRider: string;
  readonly ctrlPauseRestart: string;
  readonly keySpace: string;
  readonly sectionSelectRider: string;
  readonly labelBoard: string;
  readonly labelPack: string;
  readonly startBtn: string;
  readonly statusPreparing: string;
  readonly statusLoadingRider: string;
  readonly statusRiderLoadFailed: string;
  readonly rosterNavAria: string;
  readonly hudBrand: string;
  readonly terrainAria: string;
  readonly surfaces: Record<AlpineSurface, string>;
  readonly hudScoreLabel: string;
  readonly pauseAria: string;
  readonly pauseTitle: string;
  readonly hudFuelLabel: string;
  readonly hudSwapLabel: string;
  readonly touchSteerAria: string;
  readonly touchLeftAria: string;
  readonly touchRightAria: string;
  readonly touchActionAria: string;
  readonly touchJump: string;
  readonly touchBoost: string;
  readonly rosterDrawerTitle: string;
  readonly rosterDrawerCloseAria: string;
  readonly endPausedTitle: string;
  readonly endClearedTitle: string;
  readonly endStatTopSpeed: string;
  readonly endStatScore: string;
  readonly endStatTime: string;
  readonly endResumeBtn: string;
  readonly endReplayBtn: string;
  readonly endRestartBtn: string;
  readonly endBackRosterBtn: string;
  readonly graphicsRecovering: string;
  readonly graphicsUnavailable: string;
  readonly graphicsRestored: string;
  readonly graphicsFallbackBtn: string;
  readonly riders: Record<RiderId, RiderLocaleCopy>;
  qualityLabel(level: number): string;
  ringComboToast(combo: number): string;
}

const COPY: Record<Locale, AlpineCopy> = {
  "zh-CN": {
    docTitle: "极雪御行",
    stageAria: "极雪御行游戏画面",
    welcomeAria: "极雪御行 · 选择角色",
    wordmarkHtml: "极雪<br>御行<span>.</span>",
    gameSubtitle: "雪岭速降",
    settingSound: "声音",
    settingSoundOn: "声音开",
    settingSoundOff: "声音关",
    settingQuality: "画质",
    qualityLevels: ["低", "中", "高", "极高"],
    settingFullscreen: "全屏",
    controlsSummary: "操作",
    ctrlCarve: "切弯",
    ctrlJump: "跳跃",
    ctrlBoost: "喷气",
    ctrlSwitchRider: "换角色",
    ctrlPauseRestart: "暂停 / 重开",
    keySpace: "空格",
    sectionSelectRider: "选择滑手",
    labelBoard: "载具",
    labelPack: "推进器",
    startBtn: "开始速降",
    statusPreparing: "正在准备赛道",
    statusLoadingRider: "正在装载角色",
    statusRiderLoadFailed: "角色加载失败，已保留当前滑手",
    rosterNavAria: "角色列表",
    hudBrand: "极雪御行",
    terrainAria: "地形",
    surfaces: { snow: "雪地", grass: "草地", sand: "沙地", ice: "冰面", rock: "岩地" },
    hudScoreLabel: "积分",
    pauseAria: "暂停",
    pauseTitle: "暂停 · Esc",
    hudFuelLabel: "喷气燃料",
    hudSwapLabel: "换角色",
    touchSteerAria: "转向",
    touchLeftAria: "向左切弯",
    touchRightAria: "向右切弯",
    touchActionAria: "跳跃与喷气",
    touchJump: "跳跃",
    touchBoost: "喷气",
    rosterDrawerTitle: "切换滑手",
    rosterDrawerCloseAria: "关闭选人",
    endPausedTitle: "已暂停",
    endClearedTitle: "抵达终点",
    endStatTopSpeed: "最高速度",
    endStatScore: "积分",
    endStatTime: "用时",
    endResumeBtn: "继续速降",
    endReplayBtn: "再滑一趟",
    endRestartBtn: "重开",
    endBackRosterBtn: "返回选人",
    graphicsRecovering: "正在恢复画面…",
    graphicsUnavailable: "图形设备暂时无法使用。",
    graphicsRestored: "画面已恢复",
    graphicsFallbackBtn: "用兼容模式重新开始",
    riders: {
      "corvus-x": { displayName: "黑曜鸦影", callsign: "代号 · 鸦影一号", rideName: "黑曜绯红巨剑", packName: "机械鸦翼推进器" },
      "oni-zero": { displayName: "鬼面浪人", callsign: "代号 · 零式雷鬼", rideName: "双叉浮空滑板", packName: "赛博雷神鼓环" },
      "eclipse-00": { displayName: "星蚀圣骑", callsign: "代号 · 日蚀零号", rideName: "液态金弯月舟", packName: "同心日蚀光环" },
      "kitsune-zero": { displayName: "霓虹赤狐", callsign: "代号 · 绯狐零式", rideName: "神社御札浮板", packName: "鸟居灯笼喷口" },
      "beat-frog": { displayName: "潮酷音浪蛙", callsign: "代号 · 音浪节拍", rideName: "复古霓虹磁带", packName: "双低音炮音箱" },
      pressmake: { displayName: "街机黄滑手", callsign: "代号 · 街机极速", rideName: "街机黄竞速板", packName: "双罐竞速推进" },
    },
    qualityLabel: (level) => `画质 ${(["低", "中", "高", "极高"][level] ?? "高")}`,
    ringComboToast: (combo) => `穿过光环 · ${combo} 连击`,
  },
  en: {
    docTitle: "Alpine Drift",
    stageAria: "Alpine Drift game canvas",
    welcomeAria: "Alpine Drift — Choose Rider",
    wordmarkHtml: "ALPINE<br>DRIFT<span>.</span>",
    gameSubtitle: "PEAK DESCENT",
    settingSound: "Sound",
    settingSoundOn: "Sound On",
    settingSoundOff: "Sound Off",
    settingQuality: "Quality",
    qualityLevels: ["Low", "Med", "High", "Ultra"],
    settingFullscreen: "Fullscreen",
    controlsSummary: "Controls",
    ctrlCarve: "Carve",
    ctrlJump: "Jump",
    ctrlBoost: "Jetpack",
    ctrlSwitchRider: "Switch Rider",
    ctrlPauseRestart: "Pause / Restart",
    keySpace: "Space",
    sectionSelectRider: "SELECT RIDER",
    labelBoard: "Board",
    labelPack: "Jetpack",
    startBtn: "Drop In",
    statusPreparing: "Preparing slope…",
    statusLoadingRider: "Loading rider…",
    statusRiderLoadFailed: "Failed to load rider — keeping current rider",
    rosterNavAria: "Rider roster",
    hudBrand: "ALPINE DRIFT",
    terrainAria: "Terrain",
    surfaces: { snow: "SNOW", grass: "GRASS", sand: "SAND", ice: "ICE", rock: "ROCK" },
    hudScoreLabel: "SCORE",
    pauseAria: "Pause",
    pauseTitle: "Pause · Esc",
    hudFuelLabel: "JETPACK FUEL",
    hudSwapLabel: "Swap",
    touchSteerAria: "Steer",
    touchLeftAria: "Carve left",
    touchRightAria: "Carve right",
    touchActionAria: "Jump and Jetpack",
    touchJump: "Jump",
    touchBoost: "Boost",
    rosterDrawerTitle: "Switch Rider",
    rosterDrawerCloseAria: "Close roster",
    endPausedTitle: "Paused",
    endClearedTitle: "Run Complete",
    endStatTopSpeed: "Top Speed",
    endStatScore: "Score",
    endStatTime: "Time",
    endResumeBtn: "Resume",
    endReplayBtn: "Ride Again",
    endRestartBtn: "Restart",
    endBackRosterBtn: "Change Rider",
    graphicsRecovering: "Restoring graphics…",
    graphicsUnavailable: "Graphics device is currently unavailable.",
    graphicsRestored: "Graphics restored",
    graphicsFallbackBtn: "Restart in Compatibility Mode",
    riders: {
      "corvus-x": { displayName: "CORVUS-X", callsign: "OBSIDIAN RAVEN", rideName: "Crimson Obsidian Blade", packName: "Mecha Raven-Wing Pack" },
      "oni-zero": { displayName: "ONI-ZERO", callsign: "CYBER RONIN", rideName: "Twin-Fork Hoverboard", packName: "Cyber Raijin Drum Ring" },
      "eclipse-00": { displayName: "ECLIPSE-00", callsign: "SOLAR PALADIN", rideName: "Liquid-Gold Crescent", packName: "Concentric Eclipse Halo" },
      "kitsune-zero": { displayName: "KITSUNE ZERO", callsign: "NEON FOX", rideName: "Shrine Talisman Board", packName: "Torii Lantern Thrusters" },
      "beat-frog": { displayName: "BEAT-FROG", callsign: "BASS GROOVE", rideName: "Retro Neon Cassette", packName: "Dual Subwoofer Boosters" },
      pressmake: { displayName: "PRESSMAKE", callsign: "ARCADE ACE", rideName: "Arcade Speedboard", packName: "Twin-Canister Booster" },
    },
    qualityLabel: (level) => `Quality ${(["Low", "Med", "High", "Ultra"][level] ?? "High")}`,
    ringComboToast: (combo) => `Ring Cleared · ${combo}x Combo`,
  },
};

export function getAlpineCopy(locale: Locale): AlpineCopy {
  return COPY[locale];
}
