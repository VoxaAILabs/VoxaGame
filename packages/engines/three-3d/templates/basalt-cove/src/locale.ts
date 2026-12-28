export type Locale = "en" | "zh-CN";

export function normalizeLocale(value: unknown): Locale | null {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim().toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

export function resolveInitialLocale(): Locale {
  return normalizeLocale(new URLSearchParams(location.search).get("lang"))
    ?? normalizeLocale((window as Window & { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__)
    ?? normalizeLocale(navigator.language)
    ?? "en";
}

export function subscribeLocaleChange(apply: (locale: Locale) => void, signal: AbortSignal) {
  window.addEventListener("message", event => {
    if (event.data?.type !== "pressmake:set-locale") return;
    const locale = normalizeLocale(event.data.locale);
    if (!locale) return;
    (window as Window & { __PRESSMAKE_LOCALE__?: Locale }).__PRESSMAKE_LOCALE__ = locale;
    apply(locale);
  }, { signal });
}

const en = {
  docTitle: "Basalt Cove", trail: "COASTAL TRAIL", loading: "Loading coast", credits: "Credits and licences",
  start: "Start", demo: "Demo", stopDemo: "Stop demo", drop: "Drop Boulder", camera: "Camera",
  reset: "Reset", soundOff: "Sound off", soundOn: "Sound on", winch: "Winch", free: "Free roam",
  trial: "Trail run", retry: "Retry", controls: "Controls", close: "Close",
  reverse: "Rev", stop: "Stop", drive: "Go", left: "Steer left", right: "Steer right",
  hint: "WASD　Drive　 Space　Handbrake　 L　Range　 Q　Winch　 T　Trail / Free　 G　Rock　 C　View　 P　Demo　 M　Audio　 F　Right truck　 H　Hide　 R　Reset",
  gates: ["Arch narrows", "North reef", "Shingle spit", "East ford", "Cape ridge", "South ford", "Overlook"],
  righting: "RIGHTING", recover: "F  RIGHT TRUCK", cable: "CABLE", intake: "INTAKE  /  BACK OUT",
  lowRange: "L   4L  ·  Q   WINCH", locked: "LOW  /  LOCKED", best: "NEW BEST", finish: "FINISH",
  split: "SPLIT", personal: "PB", target: "PAR", pitch: "P", roll: "R",
};

export type CoveCopy = typeof en;

const zh: CoveCopy = {
  docTitle: "玄武岩海湾", trail: "海岸越野", loading: "正在加载海岸", credits: "制作与授权声明",
  start: "开始", demo: "演示", stopDemo: "结束演示", drop: "投下巨石", camera: "视角",
  reset: "重置", soundOff: "声音关", soundOn: "声音开", winch: "绞盘", free: "自由探索",
  trial: "计时赛", retry: "重试", controls: "操作", close: "关闭",
  reverse: "倒车", stop: "刹车", drive: "油门", left: "向左转", right: "向右转",
  hint: "WASD　驾驶　 空格　手刹　 L　换挡　 Q　绞盘　 T　切换模式　 G　落石　 C　视角　 P　演示　 M　声音　 F　扶正　 H　隐藏　 R　重置",
  gates: ["石拱隘口", "北礁", "砾石岬", "东浅滩", "海岬山脊", "南浅滩", "观景台"],
  righting: "正在扶正", recover: "F  扶正车辆", cable: "绞索拉力", intake: "进气口涉水，请倒车",
  lowRange: "L   低速四驱  ·  Q   绞盘", locked: "低速四驱已锁定", best: "新纪录", finish: "完赛",
  split: "分段", personal: "最佳", target: "目标", pitch: "俯仰", roll: "侧倾",
};

export function getCoveCopy(locale: Locale): CoveCopy {
  return locale === "zh-CN" ? zh : en;
}
