export type Locale = "zh-CN" | "en";

export function normalizeLocale(raw: unknown): Locale | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.startsWith("zh") ? "zh-CN" : "en";
}

export function resolveInitialLocale(): Locale {
  const fromQuery = normalizeLocale(new URLSearchParams(window.location.search).get("lang"));
  if (fromQuery) return fromQuery;
  const fromGlobal = normalizeLocale((window as Window & { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__);
  if (fromGlobal) return fromGlobal;
  return normalizeLocale(typeof navigator !== "undefined" ? navigator.language : "") ?? "en";
}

export function subscribeLocaleChange(onChange: (locale: Locale) => void): () => void {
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

export interface StopCopy {
  readonly name: string;
  readonly label: string;
}

export interface ReedlightCopy {
  readonly docTitle: string;
  readonly stageAria: string;
  readonly canvasAria: string;
  readonly title: string;
  readonly subtitle: string;
  readonly welcomeNote: string;
  readonly loadError: string;
  readonly startBtn: string;
  readonly berthLabel: string;
  readonly pierSign: string;
  readonly skiffLabel: string;
  readonly balanceAria: string;
  readonly glowText: string;
  readonly glowAria: string;
  readonly pauseAria: string;
  readonly resumeAria: string;
  readonly restartAria: string;
  readonly keysHtml: string;
  readonly paddlesAria: string;
  readonly rudderAria: string;
  readonly touchForward: string;
  readonly touchReverse: string;
  readonly touchLeft: string;
  readonly touchRight: string;
  readonly pausedTitle: string;
  readonly pausedDesc: string;
  readonly pausedBtn: string;
  readonly clearedBtn: string;
  readonly toastDrop: string;
  readonly toastAllAboard: string;
  readonly contacts: {
    readonly fence: string;
    readonly bank: string;
    readonly pier: string;
  };
  readonly stops: readonly StopCopy[];
  countText(current: number, total: number): string;
  rescueLabel(name: string): string;
  clearedTitle(total: number): string;
  clearedDesc(time: string): string;
  toastRescued(name: string): string;
  toastBoarded(name: string): string;
}

const COPY: Record<Locale, ReedlightCopy> = {
  "zh-CN": {
    docTitle: "苇灯邮航",
    stageAria: "苇灯邮航游戏画面",
    canvasAria: "苇灯邮航三维水面",
    title: "苇灯邮航",
    subtitle: "河湾水豚邮递",
    welcomeNote: "沿河湾接上八只水豚，再到上游邮站靠泊。浅滩绕行，转弯前松桨能稳住堆叠。",
    loadError: "小水豚模型还没加载好。请重新打开这一版试玩。",
    startBtn: "开始邮航",
    berthLabel: "苇灯邮站",
    pierSign: "苇灯邮站",
    skiffLabel: "水豚渡船",
    balanceAria: "堆叠晃动程度",
    glowText: "焦散",
    glowAria: "水底焦散",
    pauseAria: "暂停",
    resumeAria: "继续",
    restartAria: "重开邮航",
    keysHtml: "↑／空格　划桨 <span>← →　转向</span> ↓　倒划",
    paddlesAria: "前进和后退",
    rudderAria: "转向",
    touchForward: "前进",
    touchReverse: "后退",
    touchLeft: "左转",
    touchRight: "右转",
    pausedTitle: "邮航暂停",
    pausedDesc: "小船在水上等你。",
    pausedBtn: "继续划船",
    clearedBtn: "再跑一趟",
    toastDrop: "有水豚落水了，掉头接它！",
    toastAllAboard: "全部上船了，去上游木栈桥",
    contacts: {
      fence: "到外缘护栏了，倒划一点再转向",
      bank: "前面水太浅，倒划一点绕过岸滩",
      pier: "船头碰到栈桥了，倒划一点",
    },
    stops: [
      { name: "栗栗", label: "暖沙汀" },
      { name: "豆包", label: "青苇转角" },
      { name: "圆仔", label: "回水弯" },
      { name: "糯糯", label: "西风浅滩" },
      { name: "团团", label: "风铃汊口" },
      { name: "皮皮", label: "芦花湾" },
      { name: "米粒", label: "苇影汀" },
      { name: "饼饼", label: "南边小埠" },
    ],
    countText: (current, total) => `${current} / ${total} 水豚`,
    rescueLabel: (name) => `接回${name}`,
    clearedTitle: (total) => `${total} 只水豚都到站了`,
    clearedDesc: (time) => `这一趟用了 ${time}。`,
    toastRescued: (name) => `${name}接回来了`,
    toastBoarded: (name) => `${name}上船了`,
  },
  en: {
    docTitle: "Reedlight Post",
    stageAria: "Reedlight Post game canvas",
    canvasAria: "Reedlight Post 3D river surface",
    title: "Reedlight Post",
    subtitle: "Riverbend Capybara Ferry",
    welcomeNote: "Pick up all eight capybaras along the riverbend, then dock at the upstream wharf. Skirt the shallows and ease off before turns to keep the stack steady.",
    loadError: "The capybara model failed to load. Please reopen this playable build.",
    startBtn: "Set Sail",
    berthLabel: "Reedlight Wharf",
    pierSign: "REEDLIGHT POST",
    skiffLabel: "Capybara Skiff",
    balanceAria: "Stack sway meter",
    glowText: "Caustics",
    glowAria: "Water caustics",
    pauseAria: "Pause",
    resumeAria: "Resume",
    restartAria: "Restart voyage",
    keysHtml: "↑ / Space Paddle <span>← → Steer</span> ↓ Reverse",
    paddlesAria: "Forward and reverse",
    rudderAria: "Steer",
    touchForward: "Paddle",
    touchReverse: "Back",
    touchLeft: "Left",
    touchRight: "Right",
    pausedTitle: "Voyage Paused",
    pausedDesc: "Your skiff is waiting on the water.",
    pausedBtn: "Resume",
    clearedBtn: "Sail Again",
    toastDrop: "A capybara fell overboard — turn back to rescue!",
    toastAllAboard: "All aboard! Head for the upstream wharf.",
    contacts: {
      fence: "Edge rail ahead — reverse slightly to turn.",
      bank: "Too shallow ahead — reverse around the sandbank.",
      pier: "Bow bumped the wharf — back up a little.",
    },
    stops: [
      { name: "Chestnut", label: "Warm Sandbar" },
      { name: "Mochi", label: "Green Reed Bend" },
      { name: "Dumpling", label: "Eddy Cove" },
      { name: "Nori", label: "Westwind Shallows" },
      { name: "Pebble", label: "Windchime Fork" },
      { name: "Pip", label: "Plume Bay" },
      { name: "Millet", label: "Reedshadow Spit" },
      { name: "Biscuit", label: "South Landing" },
    ],
    countText: (current, total) => `${current} / ${total} Capybaras`,
    rescueLabel: (name) => `Rescue ${name}`,
    clearedTitle: (total) => `All ${total} Capybaras Delivered`,
    clearedDesc: (time) => `Completed in ${time}.`,
    toastRescued: (name) => `${name} is back aboard!`,
    toastBoarded: (name) => `${name} hopped aboard!`,
  },
};

export function getReedlightCopy(locale: Locale): ReedlightCopy {
  return COPY[locale];
}
