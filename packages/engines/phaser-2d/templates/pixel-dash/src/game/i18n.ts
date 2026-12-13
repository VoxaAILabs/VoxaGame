export type GameLocale = "zh-CN" | "en";

export function normalizeGameLocale(raw: unknown): GameLocale | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return null;
  if (normalized.startsWith("zh")) return "zh-CN";
  return "en";
}

/**
 * Unified PressMake runtime locale resolution order:
 * 1. URL query parameter `?lang=` (`zh*` -> "zh-CN", any other non-empty -> "en")
 * 2. `window.__PRESSMAKE_LOCALE__` (same normalization)
 * 3. `navigator.language` (`zh*` -> "zh-CN", otherwise "en")
 */
export function detectGameLocale(): GameLocale {
  if (typeof window === "undefined") return "zh-CN";
  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = normalizeGameLocale(params.get("lang"));
    if (fromQuery) return fromQuery;

    const fromGlobal = normalizeGameLocale(
      (window as unknown as { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__,
    );
    if (fromGlobal) return fromGlobal;

    const fromNav = normalizeGameLocale(navigator.language);
    if (fromNav) return fromNav;
  } catch {
    // fallback below
  }
  return "en";
}

export function subscribeLocaleChanges(onChange: (locale: GameLocale) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const listener = (ev: MessageEvent): void => {
    const data = ev.data as { type?: unknown; locale?: unknown } | null;
    if (!data || typeof data !== "object" || data.type !== "pressmake:set-locale") return;
    const next = normalizeGameLocale(data.locale);
    if (next) onChange(next);
  };
  window.addEventListener("message", listener);
  return () => window.removeEventListener("message", listener);
}

export interface PixelDashCopy {
  readonly docTitle: string;
  readonly canvasAria: string;
  readonly menuAria: string;
  readonly menuEyebrow: string;
  readonly menuTitle: string;
  readonly menuLead: string;
  readonly startCta: string;
  readonly hintMove: string;
  readonly hintJumpKey: string;
  readonly hintJump: string;
  readonly hintDash: string;
  readonly hintRestart: string;
  readonly hudAria: string;
  readonly starsAria: string;
  readonly timerAria: string;
  readonly comboText: (combo: number) => string;
  readonly hullAria: string;
  readonly dashAria: string;
  readonly dashLabel: string;
  readonly muteTitle: string;
  readonly muteAria: string;
  readonly restartTitle: string;
  readonly restartAria: string;
  readonly upgradeAria: string;
  readonly upgradeEyebrow: string;
  readonly upgradeTitle: string;
  readonly upgrades: Readonly<Record<string, { readonly title: string; readonly desc: string }>>;
  readonly endAria: string;
  readonly clearedEyebrow: string;
  readonly clearedTitle: string;
  readonly clearedStats: (score: number, grade: string) => string;
  readonly failedEyebrow: string;
  readonly failedTitle: string;
  readonly failedStats: (score: number, collected: number, total: number) => string;
  readonly metricTime: string;
  readonly metricCoins: string;
  readonly metricDeaths: string;
  readonly restartCta: string;
  readonly touchHint: string;
  readonly touchLeftAria: string;
  readonly touchRightAria: string;
  readonly touchDashLabel: string;
  readonly touchJumpLabel: string;
  readonly toastRestart: string;
  readonly toastUpgradeSelected: (title: string) => string;
  readonly toastCrystal: string;
  readonly toastCheckpoint: string;
  readonly toastHazardTrap: string;
  readonly toastHazardFall: string;
  readonly toastUpgradeOffered: string;
  readonly toastPortalClear: (grade: string) => string;
  readonly objectLabels: {
    readonly scene: string;
    readonly hero: string;
    readonly bonusCoin: string;
    readonly coin: string;
    readonly jumpPad: string;
    readonly crystal: string;
    readonly portal: string;
    readonly scarfAccent: string;
    readonly trailGlow: string;
  };
}

const ZH_COPY: PixelDashCopy = {
  docTitle: "像素跃迁",
  canvasAria: "像素跃迁游戏画布",
  menuAria: "开始菜单",
  menuEyebrow: "像素跃迁 · 霓虹天台",
  menuTitle: "像素跃迁",
  menuLead: "在雨夜霓虹天际线间飞跃冲刺——串联充能水晶、弹跳弹簧与蹬墙反跃，冲破终点漩涡传送门。",
  startCta: "跃入霓虹夜空",
  hintMove: "奔跑·贴壁",
  hintJumpKey: "空格",
  hintJump: "跳跃·蹬墙",
  hintDash: "八向冲刺",
  hintRestart: "重开",
  hudAria: "游戏状态栏",
  starsAria: "星币进度",
  timerAria: "速通计时",
  comboText: (combo) => `×${combo} 连击`,
  hullAria: "生命",
  dashAria: "冲刺能量",
  dashLabel: "冲刺",
  muteTitle: "音效开关 (M)",
  muteAria: "静音",
  restartTitle: "极速重开 (R)",
  restartAria: "重开",
  upgradeAria: "选择强化",
  upgradeEyebrow: "天际中继 · 选择强化模块",
  upgradeTitle: "赛博轻功芯片",
  upgrades: {
    "wind-stride": {
      title: "疾风步法",
      desc: "跳跃高度 +14%，空中转向与蹬墙加速全面强化",
    },
    "lantern-aura": {
      title: "星币磁吸",
      desc: "自动吸附周围 96px 的数据星币，并立刻恢复 1 点护盾",
    },
  },
  endAria: "本局结算",
  clearedEyebrow: "传送门突破 · 速通通关",
  clearedTitle: "冲破霓虹传送门",
  clearedStats: (score, grade) => `最终得分 ${score} · 评级 ${grade} 级 — 按 R 立即刷新个人速通纪录。`,
  failedEyebrow: "信号中断 · 重新挑战",
  failedTitle: "护盾耗尽 · 连接中断",
  failedStats: (score, collected, total) =>
    `本局得分 ${score} · 收集 ${collected}/${total} 枚星光，调整冲刺节奏再冲一局。`,
  metricTime: "速通时间",
  metricCoins: "星光收集",
  metricDeaths: "失误次数",
  restartCta: "极速刷榜 (R)",
  touchHint: "轻触移动 · 右侧跳跃或冲刺",
  touchLeftAria: "向左",
  touchRightAria: "向右",
  touchDashLabel: "冲刺",
  touchJumpLabel: "跳跃",
  toastRestart: "已秒回霓虹起点",
  toastUpgradeSelected: (title) => `装载模块：${title}`,
  toastCrystal: "冲刺充能刷新！",
  toastCheckpoint: "已激活霓虹检查点",
  toastHazardTrap: "触碰脉冲陷阱！秒速重构…",
  toastHazardFall: "坠入霓虹深渊！秒速重构…",
  toastUpgradeOffered: "抵达中继站 · 选择霓虹芯片强化",
  toastPortalClear: (grade) => `冲破霓虹传送门 · ${grade} 级速通！`,
  objectLabels: {
    scene: "像素跃迁",
    hero: "赛博赤狐跑酷侠",
    bonusCoin: "隐藏霓虹星币",
    coin: "金色星币",
    jumpPad: "霓虹弹跳垫",
    crystal: "冲刺充能水晶",
    portal: "霓虹传送门",
    scarfAccent: "围巾色调",
    trailGlow: "冲刺拖尾",
  },
};

const EN_COPY: PixelDashCopy = {
  docTitle: "Pixel Dash",
  canvasAria: "Pixel Dash game canvas",
  menuAria: "Start Menu",
  menuEyebrow: "PIXEL DASH // NEON ROOFTOP",
  menuTitle: "Pixel Dash",
  menuLead:
    "Sprint and air-dash across rain-slick neon rooftops — chain recharge crystals, spring pads, and wall kicks to breach the vortex portal.",
  startCta: "Start Run",
  hintMove: "Run · Wall Slide",
  hintJumpKey: "Space",
  hintJump: "Jump · Wall Kick",
  hintDash: "8-Way Dash",
  hintRestart: "Restart",
  hudAria: "Gameplay HUD",
  starsAria: "Star Coins",
  timerAria: "Speedrun Timer",
  comboText: (combo) => `×${combo} CHAIN`,
  hullAria: "Health",
  dashAria: "Dash Energy",
  dashLabel: "DASH",
  muteTitle: "Toggle Audio (M)",
  muteAria: "Mute",
  restartTitle: "Quick Restart (R)",
  restartAria: "Restart",
  upgradeAria: "Choose Upgrade",
  upgradeEyebrow: "SKYLINE RELAY // CHOOSE MODULE",
  upgradeTitle: "Cyber Movement Chip",
  upgrades: {
    "wind-stride": {
      title: "Wind Stride",
      desc: "+14% jump height with sharper air control and faster wall-kicks",
    },
    "lantern-aura": {
      title: "Star Magnet",
      desc: "Pulls data coins within 96px and restores +1 shield immediately",
    },
  },
  endAria: "Run Summary",
  clearedEyebrow: "PORTAL BREACHED // SPEEDRUN CLEAR",
  clearedTitle: "Neon Portal Breached",
  clearedStats: (score, grade) => `Final Score ${score} · Grade ${grade} — Press R to beat your best time.`,
  failedEyebrow: "SIGNAL LOST // RETRY",
  failedTitle: "Shield Depleted",
  failedStats: (score, collected, total) =>
    `Score ${score} · Collected ${collected}/${total} coins — dial in your dash rhythm and retry.`,
  metricTime: "Clear Time",
  metricCoins: "Star Coins",
  metricDeaths: "Falls",
  restartCta: "Run Again (R)",
  touchHint: "Tap to move · Jump or Dash on the right",
  touchLeftAria: "Move Left",
  touchRightAria: "Move Right",
  touchDashLabel: "Dash",
  touchJumpLabel: "Jump",
  toastRestart: "Reset to rooftop start",
  toastUpgradeSelected: (title) => `Module equipped: ${title}`,
  toastCrystal: "Dash crystal recharged!",
  toastCheckpoint: "Neon checkpoint activated",
  toastHazardTrap: "Pulse hazard hit! Reforming…",
  toastHazardFall: "Fell into the neon abyss! Reforming…",
  toastUpgradeOffered: "Relay reached — choose a movement chip",
  toastPortalClear: (grade) => `Portal breached — Grade ${grade} clear!`,
  objectLabels: {
    scene: "Pixel Dash",
    hero: "Cyber Fox Runner",
    bonusCoin: "Hidden Neon Coin",
    coin: "Star Coin",
    jumpPad: "Neon Jump Pad",
    crystal: "Dash Recharge Crystal",
    portal: "Neon Vortex Portal",
    scarfAccent: "Scarf Accent",
    trailGlow: "Dash Trail Glow",
  },
};

export function getPixelDashCopy(locale: GameLocale): PixelDashCopy {
  return locale === "en" ? EN_COPY : ZH_COPY;
}
