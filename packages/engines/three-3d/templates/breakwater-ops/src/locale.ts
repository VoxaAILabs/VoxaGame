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

  return "zh-CN";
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

export type RetryKind = "paused" | "cleared" | "checkpoint" | "failed";

export interface BreakwaterStrings {
  readonly docTitle: string;
  readonly canvasAria: string;
  readonly startBtn: string;
  readonly restartAria: string;
  readonly hudTitle: string;
  readonly hudTitleCompact: string;
  readonly tasks: readonly [string, string, string, string, string];
  readonly sectors: readonly [string, string, string, string, string];
  readonly subAdvancePump: string;
  readonly subApproachConsole: string;
  readonly subReachFlare: string;
  readonly hostilesRemaining: (count: number) => string;
  readonly hintResupply: string;
  readonly hintCutJammerDesktop: string;
  readonly hintCutJammerTouch: string;
  readonly hintReloading: string;
  readonly hintLowAmmoDesktop: string;
  readonly hintLowAmmoTouch: string;
  readonly crouchTag: string;
  readonly weaponModeTag: string;
  readonly controlsHintDesktop: string;
  readonly touchReload: string;
  readonly touchUse: string;
  readonly dialogStageTag: (stageIndex: number) => string;
  readonly dialogTitlePaused: string;
  readonly dialogTitleCleared: string;
  readonly dialogTitleFailed: string;
  readonly clearedLead: string;
  readonly dialogStats: (statusText: string, kills: number, accuracyPct: number) => string;
  readonly retryBtn: (kind: RetryKind) => string;
  readonly newMissionBtn: string;
  readonly outcomeClearedTitle: string;
  readonly outcomeFailedTitle: string;
  readonly outcomeSummary: (kills: number) => string;
  readonly toastJammerDisabled: string;
  readonly toastAmmoResupplied: string;
  readonly toastMagFull: string;
  readonly toastYardClear: string;
  readonly toastPumpClear: string;
  readonly toastCounterRepelled: string;
  readonly toastHeadshot: string;
  readonly toastKill: string;
}

const STRINGS: Record<Locale, BreakwaterStrings> = {
  "zh-CN": {
    docTitle: "断潮行动",
    canvasAria: "断潮行动 雨夜突入",
    startBtn: "开始行动   〉",
    restartAria: "重开任务",
    hudTitle: "断 潮 行 动",
    hudTitleCompact: "断 潮 行 动",
    tasks: ["肃清集装箱区", "突入 07 号泵房", "切断干扰器", "抵御反击", "赶到海堤撤离"],
    sectors: ["东区货栈", "排水站", "排水站", "北侧闸口", "外海防波堤"],
    subAdvancePump: "前往泵房入口",
    subApproachConsole: "靠近控制台",
    subReachFlare: "进入绿色信号区",
    hostilesRemaining: (count) => `敌军剩余   ${String(count).padStart(2, "0")}`,
    hintResupply: "靠近军用箱补充弹药",
    hintCutJammerDesktop: "[ E ]   切断干扰器",
    hintCutJammerTouch: "操作   切断干扰器",
    hintReloading: "更换弹匣",
    hintLowAmmoDesktop: "弹量低   [ R ] 换弹",
    hintLowAmmoTouch: "弹量低   换弹",
    crouchTag: "蹲伏",
    weaponModeTag: "DT-4   /   全自动",
    controlsHintDesktop: "WASD  移动     SHIFT  冲刺     C  蹲伏     左键  开火     右键  瞄准     R  换弹     P  暂停",
    touchReload: "换弹",
    touchUse: "操作",
    dialogStageTag: (stageIndex) => `断 潮 行 动     /     0${stageIndex + 1}`,
    dialogTitlePaused: "行动暂停",
    dialogTitleCleared: "撤离成功",
    dialogTitleFailed: "行动失败",
    clearedLead: "干扰已解除，海堤接应完成",
    dialogStats: (statusText, kills, accuracyPct) =>
      `${statusText}　·　击倒 ${kills}　·　命中 ${accuracyPct}%`,
    retryBtn: (kind) => {
      const label =
        kind === "paused"
          ? "返回行动"
          : kind === "cleared"
            ? "再次行动"
            : kind === "checkpoint"
              ? "从泵房重试"
              : "重试任务";
      return `${label}　 ↵`;
    },
    newMissionBtn: "重新开局　 N",
    outcomeClearedTitle: "撤离成功",
    outcomeFailedTitle: "行动失败",
    outcomeSummary: (kills) => `击倒 ${kills}`,
    toastJammerDisabled: "干扰已解除   /   闸门开启",
    toastAmmoResupplied: "补充弹药   +90",
    toastMagFull: "弹匣已满",
    toastYardClear: "货栈安全   /   向泵房推进",
    toastPumpClear: "泵房安全   /   寻找干扰器",
    toastCounterRepelled: "反击已击退   /   前往信号区",
    toastHeadshot: "精准击倒",
    toastKill: "击倒",
  },
  en: {
    docTitle: "Operation Breakwater",
    canvasAria: "Operation Breakwater rain-night harbor assault",
    startBtn: "DEPLOY   〉",
    restartAria: "Restart Mission",
    hudTitle: "OPERATION BREAKWATER",
    hudTitleCompact: "BREAKWATER OPS",
    tasks: [
      "Clear Container Yard",
      "Breach Pump House 07",
      "Disable Jammer",
      "Hold Against Counterattack",
      "Extract at Seawall",
    ],
    sectors: ["EAST QUAY", "PUMP HOUSE 07", "PUMP HOUSE 07", "NORTH GATE", "OUTER SEAWALL"],
    subAdvancePump: "Advance to Pump House",
    subApproachConsole: "Approach Console",
    subReachFlare: "Reach Green Flare Zone",
    hostilesRemaining: (count) => `HOSTILES   ${String(count).padStart(2, "0")}`,
    hintResupply: "Approach Ammo Crate to Resupply",
    hintCutJammerDesktop: "[ E ]   Disable Jammer",
    hintCutJammerTouch: "USE   Disable Jammer",
    hintReloading: "RELOADING",
    hintLowAmmoDesktop: "LOW AMMO   [ R ] RELOAD",
    hintLowAmmoTouch: "LOW AMMO   RELOAD",
    crouchTag: "CROUCH",
    weaponModeTag: "DT-4   /   AUTO",
    controlsHintDesktop: "WASD  MOVE     SHIFT  SPRINT     C  CROUCH     LMB  FIRE     RMB  AIM     R  RELOAD     P  PAUSE",
    touchReload: "RELOAD",
    touchUse: "USE",
    dialogStageTag: (stageIndex) => `OPERATION BREAKWATER   /   0${stageIndex + 1}`,
    dialogTitlePaused: "MISSION PAUSED",
    dialogTitleCleared: "EXTRACTION COMPLETE",
    dialogTitleFailed: "MISSION FAILED",
    clearedLead: "Jammer disabled, seawall extraction confirmed",
    dialogStats: (statusText, kills, accuracyPct) =>
      `${statusText}  ·  Kills ${kills}  ·  Accuracy ${accuracyPct}%`,
    retryBtn: (kind) => {
      const label =
        kind === "paused"
          ? "Resume Mission"
          : kind === "cleared"
            ? "Deploy Again"
            : kind === "checkpoint"
              ? "Retry from Pump House"
              : "Retry Mission";
      return `${label}\u00a0\u00a0\u00a0↵`;
    },
    newMissionBtn: "New Mission\u00a0\u00a0\u00a0N",
    outcomeClearedTitle: "Extraction Complete",
    outcomeFailedTitle: "Mission Failed",
    outcomeSummary: (kills) => `Kills ${kills}`,
    toastJammerDisabled: "JAMMER OFFLINE   /   NORTH GATE OPENING",
    toastAmmoResupplied: "AMMO RESUPPLIED   +90",
    toastMagFull: "MAGAZINE FULL",
    toastYardClear: "YARD CLEAR   /   BREACH PUMP HOUSE 07",
    toastPumpClear: "PUMP HOUSE CLEAR   /   LOCATE JAMMER",
    toastCounterRepelled: "COUNTERATTACK REPELLED   /   EXTRACT AT SEAWALL",
    toastHeadshot: "HEADSHOT",
    toastKill: "ELIMINATED",
  },
};

export function getStrings(locale: Locale): BreakwaterStrings {
  return STRINGS[locale];
}
