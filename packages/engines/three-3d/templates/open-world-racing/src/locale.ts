export type Locale = "zh-CN" | "en";

export function normalizeLocale(raw: unknown): Locale | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.startsWith("zh") ? "zh-CN" : "en";
}

export function resolveInitialLocale(): Locale {
  if (typeof window !== "undefined") {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = normalizeLocale(params.get("locale") ?? params.get("lang"));
    if (fromQuery) return fromQuery;

    const fromGlobal = normalizeLocale(
      (window as Window & { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__,
    );
    if (fromGlobal) return fromGlobal;
  }

  if (typeof document !== "undefined" && document.documentElement) {
    const fromDoc = normalizeLocale(document.documentElement.lang);
    if (fromDoc) return fromDoc;
  }

  if (typeof navigator !== "undefined") {
    const fromNavigator = normalizeLocale(navigator.language);
    if (fromNavigator) return fromNavigator;
  }

  return "en";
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

export interface OpenWorldRacingStrings {
  readonly docTitle: string;
  readonly canvasAria: string;
  readonly startSectionAria: string;
  readonly originCity: string;
  readonly originCountry: string;
  readonly loading: string;
  readonly startEngine: string;
  readonly eventName: string;
  readonly eventSub: string;
  readonly raceMode: (place: number, gate: number) => string;
  readonly finishMode: (place: number, best: string) => string;
  readonly raceStart: string;
  readonly raceLeave: string;
  readonly raceAgain: string;
  readonly weatherTitle: string;
  readonly audioAria: string;
  readonly pauseAria: string;
  readonly tipDrive: string;
  readonly tipDrift: string;
  readonly tipCar: string;
  readonly tipReset: string;
  readonly brakeAria: string;
  readonly brakeLabel: string;
  readonly gasAria: string;
  readonly gasLabel: string;
  readonly gasHint: string;
  readonly driftLabel: string;
  readonly pausedTitle: string;
  readonly resumeBtn: string;
  readonly recoverBtn: string;
  readonly switchCarBtn: string;
  readonly restartBtn: string;
  readonly weatherBtn: (weatherIndex: number) => string;
  readonly soundBtn: (muted: boolean) => string;
  readonly pauseHelpHtml: string;
  readonly weatherAnnounce: readonly [string, string, string];
  readonly driftScore: (points: number) => string;
  readonly announceGo: string;
  readonly announceRecover: string;
  readonly announceCheckpoint: (gate: number) => string;
  readonly announceFinish: (rank: number, clock: string) => string;
  readonly northLabel: string;
  readonly kmhUnit: string;
}

const STRINGS: Record<Locale, OpenWorldRacingStrings> = {
  "zh-CN": {
    docTitle: "开放世界竞速",
    canvasAria: "开放世界竞速 3D 街道画布",
    startSectionAria: "开始游戏",
    originCity: "新町",
    originCountry: "日本",
    loading: "加载中",
    startEngine: "启动引擎",
    eventName: "新町环线",
    eventSub: "街头竞速   /   0.90 KM",
    raceMode: (place, gate) => `第 ${place} / 3 名   ·   检查点 ${Math.min(gate + 1, 9)} / 9`,
    finishMode: (place, best) => `完赛   第 ${place} / 3 名   ·   最佳 ${best}`,
    raceStart: "开始比赛",
    raceLeave: "退出比赛",
    raceAgain: "再来一局",
    weatherTitle: "切换天气 (T)",
    audioAria: "切换音效",
    pauseAria: "暂停",
    tipDrive: "驾驶",
    tipDrift: "漂移",
    tipCar: "换车",
    tipReset: "重置",
    brakeAria: "刹车或倒车",
    brakeLabel: "刹车",
    gasAria: "加速，左右滑动转向",
    gasLabel: "油门",
    gasHint: "滑动转向",
    driftLabel: "漂移",
    pausedTitle: "已暂停",
    resumeBtn: "继续驾驶",
    recoverBtn: "回到赛道",
    switchCarBtn: "切换车辆",
    restartBtn: "重新开始",
    weatherBtn: (weatherIndex) => `天气 · ${["动态", "暴雨", "晴空"][weatherIndex] ?? "动态"}`,
    soundBtn: (muted) => `音效 · ${muted ? "关" : "开"}`,
    pauseHelpHtml:
      "拖动画面可环顾四周<br>按住踏板左右滑动可转向<br>WASD 或方向键驾驶 · 空格键漂移<br>停车时按刹车可倒车",
    weatherAnnounce: ["动态天气", "暴雨", "晴空"],
    driftScore: (points) => `漂移  +${Math.round(points)}`,
    announceGo: "出发",
    announceRecover: "已回到赛道",
    announceCheckpoint: (gate) => `检查点  ${gate} / 9`,
    announceFinish: (rank, clock) =>
      `${rank === 1 ? "冠军" : `完赛  第 ${rank} 名`}   ${clock}`,
    northLabel: "北",
    kmhUnit: "KM/H",
  },
  en: {
    docTitle: "Open-World Racing",
    canvasAria: "Open-World Racing 3D street canvas",
    startSectionAria: "Start game",
    originCity: "SHINMACHI",
    originCountry: "JAPAN",
    loading: "Loading",
    startEngine: "Start engine",
    eventName: "Shinmachi Loop",
    eventSub: "STREET RACE   /   0.90 KM",
    raceMode: (place, gate) => `P${place} / 3   ·   GATE ${Math.min(gate + 1, 9)} / 9`,
    finishMode: (place, best) => `FINISH   P${place} / 3   ·   BEST ${best}`,
    raceStart: "Start race",
    raceLeave: "Leave race",
    raceAgain: "Race again",
    weatherTitle: "Change weather (T)",
    audioAria: "Toggle audio",
    pauseAria: "Pause",
    tipDrive: "Drive",
    tipDrift: "Drift",
    tipCar: "Car",
    tipReset: "Reset",
    brakeAria: "Brake or reverse",
    brakeLabel: "BRAKE",
    gasAria: "Accelerate, drag to steer",
    gasLabel: "GAS",
    gasHint: "Slide to steer",
    driftLabel: "DRIFT",
    pausedTitle: "Paused",
    resumeBtn: "Resume",
    recoverBtn: "Return to road",
    switchCarBtn: "Switch car",
    restartBtn: "Restart",
    weatherBtn: (weatherIndex) => `Weather · ${["Dynamic", "Rain", "Clear"][weatherIndex] ?? "Dynamic"}`,
    soundBtn: (muted) => `Sound · ${muted ? "Off" : "On"}`,
    pauseHelpHtml:
      "Drag the view to look around<br>Slide on a pedal to steer<br>WASD or arrows to drive · Space to drift<br>Brake at a stop to reverse",
    weatherAnnounce: ["DYNAMIC WEATHER", "HEAVY RAIN", "CLEAR SKIES"],
    driftScore: (points) => `DRIFT  +${Math.round(points)}`,
    announceGo: "GO",
    announceRecover: "BACK ON ROAD",
    announceCheckpoint: (gate) => `CHECKPOINT  ${gate} / 9`,
    announceFinish: (rank, clock) => `${rank === 1 ? "VICTORY" : `FINISH  P${rank}`}   ${clock}`,
    northLabel: "N",
    kmhUnit: "KM/H",
  },
};

export function getStrings(locale: Locale): OpenWorldRacingStrings {
  return STRINGS[locale];
}
