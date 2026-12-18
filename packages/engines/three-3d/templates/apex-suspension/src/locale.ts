import type { CameraMode, LiveryId, TuningConfig } from "./types.ts";

export type Locale = "zh-CN" | "en";

export function normalizeLocale(raw: unknown): Locale | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.startsWith("zh") ? "zh-CN" : "en";
}

export function resolveInitialLocale(): Locale {
  if (typeof window !== "undefined") {
    const fromQuery = normalizeLocale(new URLSearchParams(window.location.search).get("lang"));
    if (fromQuery) return fromQuery;
    const fromGlobal = normalizeLocale((window as Window & { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__);
    if (fromGlobal) return fromGlobal;
  }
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

export interface ApexStrings {
  readonly docTitle: string;
  readonly stageAria: string;
  readonly kicker: string;
  readonly title: string;
  readonly tagline: string;
  readonly modeTrial: string;
  readonly modeFreeroam: string;
  readonly modeTagTrial: string;
  readonly modeTagFreeroam: string;
  readonly startBtn: string;
  readonly titleHints: string;
  readonly hudKeys: string;
  readonly lapLabel: string;
  readonly cpLabel: string;
  readonly scoreLabel: string;
  readonly speedUnit: string;
  readonly turboLabel: string;
  readonly diffLockLabel: string;
  readonly suspLabel: string;
  readonly flexLabel: string;
  readonly tuneTitle: string;
  readonly tuneBtn: string;
  readonly sfxOn: string;
  readonly sfxOff: string;
  readonly modeBtnToRoam: string;
  readonly modeBtnToTrial: string;
  readonly touchGas: string;
  readonly touchBrake: string;
  readonly touchTurbo: string;
  readonly touchDiff: string;
  readonly endKicker: string;
  readonly endTitle: string;
  readonly endRestart: string;
  readonly endFreeroam: string;
  readonly statTime: string;
  readonly statScore: string;
  readonly statMaxFlex: string;
  readonly statBestAir: string;
  readonly statGrade: string;
  readonly serviceGantryText: string;
  readonly serviceGantrySub: string;
  readonly startGantryTitle: string;
  readonly startGantrySub: string;
  readonly liveryPrefix: string;
  readonly wheelLabels: readonly [string, string, string, string, string, string];
  readonly camNames: Record<CameraMode, string>;
  readonly liveryNames: Record<LiveryId, string>;
  readonly liveryShort: Record<LiveryId, string>;
  readonly tuningLabels: Record<keyof TuningConfig, string>;
  readonly sectorNames: Record<string, string>;
  airBadge(sec: string): string;
  cpBanner(cp: number, total: number, split: string): string;
  lapBanner(lap: number, total: number): string;
  airStuntBanner(mult: number, pts: number, sec: string): string;
  flexBonusBanner(deg: number, pts: number): string;
  serviceBanner(): string;
  uprightBanner(): string;
  diffLockBanner(enabled: boolean): string;
  tuningBounceBanner(label: string, val: string): string;
  gantryLabel(cpNumber: number): string;
}

const STRINGS: Record<Locale, ApexStrings> = {
  en: {
    docTitle: "Apex Suspension",
    stageAria: "Apex Suspension 3D proving ground",
    kicker: "AX-08 EXPEDITION PROVING GROUND",
    title: "APEX SUSPENSION",
    tagline:
      "Command a long-travel 6x6 expedition crawler over stratified rock steps, corduroy timber ravines, a live tilting seesaw bridge, and a turquoise canyon river ford.",
    modeTrial: "Expedition Trial",
    modeFreeroam: "Free-Roam",
    modeTagTrial: "TRIAL",
    modeTagFreeroam: "ROAM",
    startBtn: "LAUNCH EXPEDITION",
    titleHints: "WASD Drive · Shift Turbo · Space Diff-Lock · 1-4 Cam (2 Suspension) · P Paint · R Upright",
    hudKeys: "W/S Drive · A/D Steer · Shift Turbo · Space Diff-Lock · 1-4 / C Cam · T Tune · P Paint · R Reset",
    lapLabel: "LAP",
    cpLabel: "CP",
    scoreLabel: "SCORE",
    speedUnit: "KM/H",
    turboLabel: "TURBO",
    diffLockLabel: "DIFF-LOCK",
    suspLabel: "6×6 TRAVEL",
    flexLabel: "FLEX",
    tuneTitle: "LIVE SUSPENSION TUNING",
    tuneBtn: "TUNE",
    sfxOn: "SFX",
    sfxOff: "MUTE",
    modeBtnToRoam: "ROAM",
    modeBtnToTrial: "TRIAL",
    touchGas: "GAS",
    touchBrake: "BRK",
    touchTurbo: "BOOST",
    touchDiff: "LOCK",
    endKicker: "EXPEDITION COMPLETE",
    endTitle: "STAGE CLEARED",
    endRestart: "RUN AGAIN",
    endFreeroam: "FREE-ROAM",
    statTime: "TOTAL TIME",
    statScore: "EXPEDITION SCORE",
    statMaxFlex: "MAX AXLE FLEX",
    statBestAir: "BEST AIRTIME",
    statGrade: "PILOT RANK",
    serviceGantryText: "SERVICE ARCH · REPAIR + TURBO",
    serviceGantrySub: "AX-08 SERVICE BAY",
    startGantryTitle: "APEX PROVING CIRCUIT",
    startGantrySub: "START // FINISH",
    liveryPrefix: "Livery",
    wheelLabels: ["FL", "FR", "ML", "MR", "RL", "RR"],
    camNames: {
      chase: "CHASE",
      suspension: "SUSPENSION",
      hood: "HOOD",
      orbit: "ORBIT",
    },
    liveryNames: {
      chalk: "Dakar Chalk",
      rust: "Canyon Rust",
      cobalt: "Glacier Cobalt",
      gold: "Apex Gold",
    },
    liveryShort: {
      chalk: "CHALK",
      rust: "RUST",
      cobalt: "COBALT",
      gold: "GOLD",
    },
    tuningLabels: {
      rideHeight: "Ride Height",
      springStiffness: "Spring Stiffness",
      damperRebound: "Damper Rebound",
      turboBoost: "Turbo Thrust",
      tireGrip: "Tire Grip",
    },
    sectorNames: {
      overlook: "CANYON OVERLOOK START",
      rocksteps: "ROCK-STEP STAIRCASE",
      corduroy: "CORDUROY LOG RAVINE",
      seesaw: "TILTING SEESAW SPAN",
      riverford: "TURQUOISE RIVER FORD",
      service: "EXPEDITION SERVICE ARCH",
      megajump: "RED-ROCK MEGA JUMP",
      switchback: "ALPINE RIDGE SWITCHBACK",
    },
    airBadge: (sec) => `AIR ${sec}s`,
    cpBanner: (cp, total, split) => `CHECKPOINT ${cp}/${total} · ${split}`,
    lapBanner: (lap, total) => (lap >= total ? `FINAL LAP · ${lap}/${total}` : `LAP ${lap}/${total}`),
    airStuntBanner: (mult, pts, sec) => `CLEAN LANDING ×${mult} · +${pts} (${sec}s AIR +TURBO)`,
    flexBonusBanner: (deg, pts) => `ARTICULATION FLEX ${deg}° · +${pts}`,
    serviceBanner: () => "SERVICE ARCH · CHASSIS REPAIRED + TURBO REFILLED",
    uprightBanner: () => "RIG UPRIGHTED ON TRAIL",
    diffLockBanner: (enabled) => (enabled ? "LOW-RANGE DIFF-LOCK ENGAGED" : "HIGH-RANGE 6×6 DRIVE"),
    tuningBounceBanner: (label, val) => `${label.toUpperCase()} ${val} · DROP TEST`,
    gantryLabel: (cpNumber) => `SECTOR 0${cpNumber}`,
  },
  "zh-CN": {
    docTitle: "极限悬架",
    stageAria: "极限悬架三维试炼场",
    kicker: "AX-08 极限越野试炼场",
    title: "极限悬架",
    tagline: "驾驭长行程六驱重型越野战车，碾过层岩台阶、圆木沟壑、实时跷跷板木桥与碧绿浅溪，见证每一根螺旋弹簧与液压软管的真实形变。",
    modeTrial: "峡谷计时赛",
    modeFreeroam: "自由试炼场",
    modeTagTrial: "计时赛",
    modeTagFreeroam: "自由模式",
    startBtn: "启程越野",
    titleHints: "WASD 驾驶 · Shift 涡轮 · 空格 差速锁 · 1-4 镜头（2 悬架特写） · P 涂装 · R 扶正",
    hudKeys: "W/S 驾驶 · A/D 转向 · Shift 涡轮 · 空格 差速锁 · 1-4 / C 镜头 · T 调校 · P 涂装 · R 复位",
    lapLabel: "圈数",
    cpLabel: "路标",
    scoreLabel: "积分",
    speedUnit: "KM/H",
    turboLabel: "涡轮",
    diffLockLabel: "差速锁",
    suspLabel: "六轮行程",
    flexLabel: "扭转",
    tuneTitle: "实时悬架调校",
    tuneBtn: "调校",
    sfxOn: "音效",
    sfxOff: "静音",
    modeBtnToRoam: "自由",
    modeBtnToTrial: "计时",
    touchGas: "油门",
    touchBrake: "刹车",
    touchTurbo: "涡轮",
    touchDiff: "锁止",
    endKicker: "试炼完成",
    endTitle: "峡谷征服",
    endRestart: "再跑一趟",
    endFreeroam: "自由探索",
    statTime: "总耗时",
    statScore: "越野积分",
    statMaxFlex: "最大轴扭转",
    statBestAir: "最长滞空",
    statGrade: "车手评级",
    serviceGantryText: "整备龙门 · 车体修复 + 涡轮补给",
    serviceGantrySub: "AX-08 整备区",
    startGantryTitle: "极限悬架试炼赛道",
    startGantrySub: "起点 // 终点",
    liveryPrefix: "涂装",
    wheelLabels: ["前左", "前右", "中左", "中右", "后左", "后右"],
    camNames: {
      chase: "追随",
      suspension: "悬架特写",
      hood: "车头",
      orbit: "环绕",
    },
    liveryNames: {
      chalk: "沙丘白",
      rust: "峡谷铁锈红",
      cobalt: "冰川钴蓝",
      gold: "极限曜金",
    },
    liveryShort: {
      chalk: "沙丘白",
      rust: "铁锈红",
      cobalt: "钴蓝",
      gold: "曜金",
    },
    tuningLabels: {
      rideHeight: "悬架举升",
      springStiffness: "弹簧刚度",
      damperRebound: "阻尼回弹",
      turboBoost: "涡轮推力",
      tireGrip: "轮胎抓地",
    },
    sectorNames: {
      overlook: "峡谷崖顶起点",
      rocksteps: "错阶巨石攀爬段",
      corduroy: "圆木沟壑颠簸阵",
      seesaw: "动态跷跷板木桥",
      riverford: "碧溪涉水河滩",
      service: "钢桁架整备龙门",
      megajump: "红岩大飞跃跳台",
      switchback: "高山花岗岩发卡弯",
    },
    airBadge: (sec) => `滞空 ${sec}秒`,
    cpBanner: (cp, total, split) => `通过路标 ${cp}/${total} · ${split}`,
    lapBanner: (lap, total) => (lap >= total ? `最后一圈 · ${lap}/${total}` : `第 ${lap}/${total} 圈`),
    airStuntBanner: (mult, pts, sec) => `完美落地 ×${mult} · +${pts}（滞空 ${sec}秒 +涡轮）`,
    flexBonusBanner: (deg, pts) => `极限轴扭转 ${deg}° · +${pts}`,
    serviceBanner: () => "整备龙门 · 车体已修复并补充涡轮",
    uprightBanner: () => "车辆已扶正复位至赛道",
    diffLockBanner: (enabled) => (enabled ? "低速差速锁已接合 · 攀岩高扭矩" : "高速六驱模式"),
    tuningBounceBanner: (label, val) => `${label} ${val} · 实车落振测试`,
    gantryLabel: (cpNumber) => `第 0${cpNumber} 赛段`,
  },
};

export function getStrings(locale: Locale): ApexStrings {
  return STRINGS[locale];
}
