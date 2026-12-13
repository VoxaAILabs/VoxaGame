import type { ItemKind } from "./race";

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

export interface WarehouseCopy {
  readonly docTitle: string;
  readonly canvasAria: string;
  readonly brandMain: string;
  readonly brandEdition: string;
  readonly lapLabel: string;
  readonly muteAria: string;
  readonly muteTitle: string;
  readonly restartAria: string;
  readonly menuEyebrow: string;
  readonly menuTitleHtml: string;
  readonly menuSubtitle: string;
  readonly menuFeaturesAria: string;
  readonly menuFeatures: readonly [string, string, string];
  readonly startBtn: string;
  readonly mapAria: string;
  readonly itemSlotAria: string;
  readonly itemSlotEmpty: string;
  readonly itemRolling: string;
  readonly itemTapKey: string;
  readonly itemActiveTag: string;
  readonly items: Record<ItemKind, { readonly label: string; readonly shortLabel: string }>;
  readonly controlsHint: string;
  readonly touchLeftAria: string;
  readonly touchRightAria: string;
  readonly touchBrake: string;
  readonly touchItem: string;
  readonly touchNitro: string;
  readonly touchDrift: string;
  readonly touchGas: string;
  readonly statTotalTimeLabel: string;
  readonly statBestLapLabel: string;
  readonly resultRestartBtn: string;
  readonly resultRestartHint: string;
  readonly unavailableText: string;
  readonly finishLineLabel: string;
  readonly worldSigns: {
    readonly blocksTitle: string;
    readonly sprintTitle: string;
    readonly toyBoxSub: string;
    readonly zoneASub: string;
    readonly zoneBSub: string;
    readonly archTitle: string;
    readonly archSub: string;
  };
  readonly countdownStage1: string;
  readonly countdownWait: string;
  readonly countdownGo: string;
  readonly countdownPerfect: string;
  readonly bannerPerfectTitle: string;
  readonly bannerPerfectSub: string;
  readonly toastGoodStart: string;
  readonly driftReleaseLabels: readonly [string, string, string, string];
  readonly toastShieldBlock: string;
  readonly bannerNitroTitle: string;
  readonly bannerNitroSub: string;
  readonly toastPulseFired: string;
  readonly bannerShieldTitle: string;
  readonly bannerShieldSub: string;
  readonly pulseHitSub: string;
  readonly toastBoostPad: string;
  readonly toastDriftNitro: string;
  readonly toastWallCrash: string;
  readonly toastWallGraze: string;
  readonly toastDriftNeedSpeed: string;
  readonly wrongWayHint: string;
  readonly driftTags: {
    readonly nitro: string;
    readonly rocket: string;
    readonly ultra: string;
    readonly superTurbo: string;
    readonly turbo: string;
    readonly lv3: string;
    readonly lv2: string;
    readonly lv1: string;
    readonly charging: string;
    readonly shield: string;
  };
  readonly racerNames: Record<string, string>;
  rankOrdinal(rank: number): { num: string; suffix: string; badgeText: string; badgeClass: string };
  lapClock(time: string): string;
  activeNitro(sec: string): string;
  activeShield(sec: string): string;
  nitroSlots(count: number): string;
  releaseDriftHint(tier: number): string;
  finalLapBanner(completedLap: number, lapTime: string, isBest: boolean): { title: string; sub: string };
  nextLapBanner(nextLap: number, totalLaps: number, completedLap: number, lapTime: string, isBest: boolean): { title: string; sub: string };
  itemReadyToast(itemLabel: string): string;
  pulseHitTitle(targetName: string, blocked: boolean): string;
  resultTitle(rank: number): string;
  recordFirst(): string;
  recordNewBest(deltaSec: string): string;
  recordHistory(bestTime: string): string;
  lapSplit(lapNum: number, time: string): string;
}

const COPY: Record<Locale, WarehouseCopy> = {
  "zh-CN": {
    docTitle: "玩具仓库夜赛",
    canvasAria: "玩具仓库卡丁车赛道",
    brandMain: "玩具仓库",
    brandEdition: "夜赛",
    lapLabel: "圈数",
    muteAria: "静音",
    muteTitle: "音效开关",
    restartAria: "重新比赛",
    menuEyebrow: "玩具总仓 · 三圈街机大奖赛",
    menuTitleHtml: "玩具仓库<br/><em>夜赛</em>",
    menuSubtitle: "赛博卡丁车 · 三圈霓虹竞速",
    menuFeaturesAria: "赛道亮点",
    menuFeatures: [
      "3-2-1 完美起步 · 三段漂移火花小喷",
      "霓虹加速带 · 氮气 / 脉冲弹 / 护盾道具",
      "3 圈缠斗竞速 · 最快圈速与个人纪录",
    ],
    startBtn: "开始比赛",
    mapAria: "赛道小地图",
    itemSlotAria: "道具槽",
    itemSlotEmpty: "道具槽",
    itemRolling: "抽取中",
    itemTapKey: "点击",
    itemActiveTag: "生效中",
    items: {
      nitro: { label: "氮气罐", shortLabel: "氮气" },
      pulse: { label: "玩具脉冲弹", shortLabel: "脉冲弹" },
      shield: { label: "能量护盾", shortLabel: "护盾" },
    },
    controlsHint: "WASD / ↑↓←→ 驾驶 · Shift 漂移蓄力 · Space 道具",
    touchLeftAria: "左转",
    touchRightAria: "右转",
    touchBrake: "刹车",
    touchItem: "道具",
    touchNitro: "氮气",
    touchDrift: "漂移",
    touchGas: "油门",
    statTotalTimeLabel: "总用时",
    statBestLapLabel: "最快单圈",
    resultRestartBtn: "再来一局",
    resultRestartHint: "按 Enter 或 R 立刻开始新赛局",
    unavailableText: "当前设备无法开启 3D。请在支持 WebGL 2 的浏览器中打开。",
    finishLineLabel: "起点 / 终点",
    worldSigns: {
      blocksTitle: "积木",
      sprintTitle: "冲刺",
      toyBoxSub: "发条  /  玩具",
      zoneASub: "打包    •    装车",
      zoneBSub: "仓储    •    货区",
      archTitle: "玩具总仓",
      archSub: "起点  /  终点",
    },
    countdownStage1: "立刻踩油门 · 冲刺起步！",
    countdownWait: "准备发车 · 倒数到 1 踩油门触发完美起步",
    countdownGo: "出发!",
    countdownPerfect: "完美起步！",
    bannerPerfectTitle: "完美起步！",
    bannerPerfectSub: "火箭喷射加速",
    toastGoodStart: "顺利起步！",
    driftReleaseLabels: ["", "一阶蓝火小喷！", "二阶橙金强喷！", "三阶紫金超喷！"],
    toastShieldBlock: "能量护盾抵挡攻击！",
    bannerNitroTitle: "氮气全开！",
    bannerNitroSub: "涡轮冲刺加速",
    toastPulseFired: "发射玩具脉冲弹！",
    bannerShieldTitle: "能量护盾",
    bannerShieldSub: "护盾激活 · 免疫减速",
    pulseHitSub: "对手打转失速！",
    toastBoostPad: "踏中加速带 · 涡轮冲刺！",
    toastDriftNitro: "氮气加速！",
    toastWallCrash: "撞击护栏 · 反打回正",
    toastWallGraze: "轻擦护栏",
    toastDriftNeedSpeed: "先加速，再按住 Shift 转向漂移",
    wrongWayHint: "方向反了 · 请掉头",
    driftTags: {
      nitro: "氮气冲刺",
      rocket: "火箭起步",
      ultra: "三阶超喷",
      superTurbo: "二阶强喷",
      turbo: "一阶小喷",
      lv3: "三阶紫金",
      lv2: "二阶橙金",
      lv1: "一阶蓝火",
      charging: "蓄力中",
      shield: "护盾",
    },
    racerNames: {
      "player-kart": "你",
      "rival-22": "薄荷",
      "rival-36": "果冻",
      "rival-51": "蓝莓",
    },
    rankOrdinal: (rank) => {
      if (rank === 1) return { num: "1", suffix: "名", badgeText: "第 1 名 · 冠军", badgeClass: "medal-1" };
      if (rank === 2) return { num: "2", suffix: "名", badgeText: "第 2 名 · 亚军", badgeClass: "medal-2" };
      if (rank === 3) return { num: "3", suffix: "名", badgeText: "第 3 名 · 季军", badgeClass: "medal-3" };
      return { num: "4", suffix: "名", badgeText: "第 4 名", badgeClass: "medal-4" };
    },
    lapClock: (time) => `圈速 ${time}`,
    activeNitro: (sec) => `氮气加速 ${sec}s`,
    activeShield: (sec) => `能量护盾 ${sec}s`,
    nitroSlots: (count) => `氮气 ×${count}`,
    releaseDriftHint: (tier) => `松开 Shift 释放 ${tier} 阶小喷`,
    finalLapBanner: (completedLap, lapTime, isBest) => ({
      title: "最后一圈！",
      sub: `第 ${completedLap} 圈 ${lapTime}${isBest ? " · 最快圈速！" : ""}`,
    }),
    nextLapBanner: (nextLap, totalLaps, completedLap, lapTime, isBest) => ({
      title: `第 ${nextLap} / ${totalLaps} 圈`,
      sub: `第 ${completedLap} 圈 ${lapTime}${isBest ? " · 最快圈速" : ""}`,
    }),
    itemReadyToast: (itemLabel) => `获得道具 · ${itemLabel}（按 Space 使用）`,
    pulseHitTitle: (targetName, blocked) =>
      blocked ? `${targetName} 的护盾挡下了脉冲弹` : `脉冲弹命中 ${targetName}！`,
    resultTitle: (rank) => (rank === 1 ? "制霸夜赛！" : rank <= 3 ? `登上领奖台 · 第 ${rank} 名` : "完赛冲线"),
    recordFirst: () => "★ 首次完赛纪录",
    recordNewBest: (deltaSec) => `★ 刷新个人最佳 (-${deltaSec}s)`,
    recordHistory: (bestTime) => `历史最佳 ${bestTime}`,
    lapSplit: (lapNum, time) => `第${lapNum}圈 ${time}`,
  },
  en: {
    docTitle: "Toy Warehouse Night Race",
    canvasAria: "Toy Warehouse kart circuit",
    brandMain: "Toy Warehouse",
    brandEdition: "Night Race",
    lapLabel: "LAP",
    muteAria: "Mute",
    muteTitle: "Toggle audio",
    restartAria: "Restart race",
    menuEyebrow: "TOY DEPOT · 3-LAP ARCADE GRAND PRIX",
    menuTitleHtml: "Toy Warehouse<br/><em>Night Race</em>",
    menuSubtitle: "Cyber Kart · 3-Lap Neon Circuit",
    menuFeaturesAria: "Circuit highlights",
    menuFeatures: [
      "3-2-1 Rocket Start & 3-Tier Drift Mini-Turbos",
      "Neon Boost Pads & Nitro / Pulse / Shield Items",
      "3-Lap Pack Racing · Best Lap & Personal Records",
    ],
    startBtn: "Start Race",
    mapAria: "Circuit minimap",
    itemSlotAria: "Item slot",
    itemSlotEmpty: "Item Slot",
    itemRolling: "Rolling…",
    itemTapKey: "TAP",
    itemActiveTag: "ACTIVE",
    items: {
      nitro: { label: "Nitro Canister", shortLabel: "Nitro" },
      pulse: { label: "Toy Pulse", shortLabel: "Pulse" },
      shield: { label: "Plasma Shield", shortLabel: "Shield" },
    },
    controlsHint: "WASD / Arrows Drive · Shift Drift · Space Item",
    touchLeftAria: "Steer left",
    touchRightAria: "Steer right",
    touchBrake: "Brake",
    touchItem: "Item",
    touchNitro: "Nitro",
    touchDrift: "Drift",
    touchGas: "Gas",
    statTotalTimeLabel: "TOTAL TIME",
    statBestLapLabel: "BEST LAP",
    resultRestartBtn: "Race Again",
    resultRestartHint: "Press Enter or R to start a new race",
    unavailableText: "3D graphics are unavailable on this device. Please open in a browser with WebGL 2 support.",
    finishLineLabel: "Start / Finish",
    worldSigns: {
      blocksTitle: "BLOCKS",
      sprintTitle: "SPRINT",
      toyBoxSub: "WIND-UP  /  TOYS",
      zoneASub: "PACKING    •    LOADING",
      zoneBSub: "STOCK    •    STORAGE",
      archTitle: "TOY DEPOT",
      archSub: "START  /  FINISH",
    },
    countdownStage1: "Throttle now for a Rocket Start!",
    countdownWait: "Get ready · Hit throttle at 1→GO for Rocket Start",
    countdownGo: "GO!",
    countdownPerfect: "PERFECT START!",
    bannerPerfectTitle: "PERFECT START!",
    bannerPerfectSub: "Rocket launch boost!",
    toastGoodStart: "Clean launch!",
    driftReleaseLabels: ["", "MINI-TURBO!", "SUPER TURBO!", "ULTRA TURBO!"],
    toastShieldBlock: "Plasma shield blocked the attack!",
    bannerNitroTitle: "NITRO BOOST!",
    bannerNitroSub: "Full-throttle turbo surge!",
    toastPulseFired: "Toy pulse fired!",
    bannerShieldTitle: "PLASMA SHIELD",
    bannerShieldSub: "Shield active · Slowdown immunity",
    pulseHitSub: "Rival spun out!",
    toastBoostPad: "Boost pad hit · Turbo surge!",
    toastDriftNitro: "Nitro boost!",
    toastWallCrash: "Barrier impact · Counter-steer!",
    toastWallGraze: "Wall graze",
    toastDriftNeedSpeed: "Build speed, then hold Shift to drift",
    wrongWayHint: "Wrong way · Turn around!",
    driftTags: {
      nitro: "NITRO!",
      rocket: "ROCKET",
      ultra: "ULTRA!",
      superTurbo: "SUPER!",
      turbo: "TURBO",
      lv3: "LV3 ULTRA",
      lv2: "LV2 SUPER",
      lv1: "LV1 MINI",
      charging: "CHARGING",
      shield: "SHIELD",
    },
    racerNames: {
      "player-kart": "You",
      "rival-22": "Mint",
      "rival-36": "Jelly",
      "rival-51": "Berry",
    },
    rankOrdinal: (rank) => {
      if (rank === 1) return { num: "1", suffix: "ST", badgeText: "1ST · CHAMPION", badgeClass: "medal-1" };
      if (rank === 2) return { num: "2", suffix: "ND", badgeText: "2ND · RUNNER-UP", badgeClass: "medal-2" };
      if (rank === 3) return { num: "3", suffix: "RD", badgeText: "3RD · PODIUM", badgeClass: "medal-3" };
      return { num: "4", suffix: "TH", badgeText: "4TH PLACE", badgeClass: "medal-4" };
    },
    lapClock: (time) => `LAP ${time}`,
    activeNitro: (sec) => `Nitro Boost ${sec}s`,
    activeShield: (sec) => `Plasma Shield ${sec}s`,
    nitroSlots: (count) => `NITRO ×${count}`,
    releaseDriftHint: (tier) => `Release Shift for LV${tier} boost`,
    finalLapBanner: (completedLap, lapTime, isBest) => ({
      title: "FINAL LAP!",
      sub: `Lap ${completedLap} ${lapTime}${isBest ? " · BEST LAP!" : ""}`,
    }),
    nextLapBanner: (nextLap, totalLaps, completedLap, lapTime, isBest) => ({
      title: `LAP ${nextLap} / ${totalLaps}`,
      sub: `Lap ${completedLap} ${lapTime}${isBest ? " · BEST LAP" : ""}`,
    }),
    itemReadyToast: (itemLabel) => `Item ready · ${itemLabel} (Press Space)`,
    pulseHitTitle: (targetName, blocked) =>
      blocked ? `${targetName}'s shield blocked the pulse` : `Direct hit on ${targetName}!`,
    resultTitle: (rank) => (rank === 1 ? "Night Race Champion!" : rank <= 3 ? `Podium Finish · #${rank}` : "Race Complete"),
    recordFirst: () => "★ First Finish Record",
    recordNewBest: (deltaSec) => `★ New Personal Best (-${deltaSec}s)`,
    recordHistory: (bestTime) => `Best Time ${bestTime}`,
    lapSplit: (lapNum, time) => `L${lapNum} ${time}`,
  },
};

export function getWarehouseCopy(locale: Locale): WarehouseCopy {
  return COPY[locale];
}
