import type { ClutchId, MelodyPresetId, MicrometerStep } from "./types.ts";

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
  const fromGlobal = normalizeLocale(
    (window as Window & { __PRESSMAKE_LOCALE__?: unknown }).__PRESSMAKE_LOCALE__,
  );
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

export interface TrialCopy {
  readonly title: string;
  readonly goal: string;
}

export interface AtelierStrings {
  readonly docTitle: string;
  readonly stageAria: string;
  readonly canvasAria: string;
  readonly title: string;
  readonly subtitle: string;
  readonly welcomeNote: string;
  readonly startPerformBtn: string;
  readonly startCalibrateBtn: string;
  readonly modePerform: string;
  readonly modeCalibrate: string;
  readonly langToggleLabel: string;
  readonly langToggleAria: string;
  readonly windLabel: string;
  readonly windAria: string;
  readonly playAria: string;
  readonly pauseAria: string;
  readonly ratioBtnAria: string;
  readonly soundOnAria: string;
  readonly soundOffAria: string;
  readonly moodGalleryAria: string;
  readonly moodObsidianAria: string;
  readonly homeAria: string;
  readonly helpAria: string;
  readonly viewHome: string;
  readonly viewComb: string;
  readonly viewTourbillon: string;
  readonly viewGearTrain: string;
  readonly viewBack: string;
  readonly viewWhole: string;
  readonly helpTitle: string;
  readonly helpLine1: string;
  readonly helpLine2: string;
  readonly helpLine3: string;
  readonly helpViewsLabel: string;
  readonly melodies: Record<MelodyPresetId, string>;
  readonly tempoDetentLabels: readonly [string, string, string];
  readonly harmonyDetentLabels: readonly [string, string, string];
  readonly tourbillonDetentLabels: readonly [string, string];
  readonly micrometerLabels: Record<MicrometerStep, string>;
  readonly trialProgress: (current: number, total: number) => string;
  readonly trialLockedTitle: (roman: string) => string;
  readonly trialLockedSub: string;
  readonly nextTrialBtn: string;
  readonly returnPerformBtn: string;
  readonly toastClutch: (id: ClutchId, label: string) => string;
  readonly toastMicrometer: (label: string) => string;
  readonly toastDrumPin: (index: number, active: boolean) => string;
  readonly toastMelody: (name: string) => string;
  readonly toastResonanceUnlocked: (roman: string) => string;
  readonly trials: readonly TrialCopy[];
}

const STRINGS: Record<Locale, AtelierStrings> = {
  "zh-CN": {
    docTitle: "星晷工坊",
    stageAria: "星晷工坊三维开放式机械雕塑与乐器舞台",
    canvasAria:
      "星晷工坊三维机械雕塑：直接点击实体离合拨杆变速、划拨128齿钢制音梳演奏、点按滚筒黄铜音钉编曲、拖拽冠轮上弦或环绕微距鉴赏",
    title: "星晷工坊",
    subtitle: "高定开放式机械雕塑与触感八音盒",
    welcomeNote:
      "49 组啮合渐开线齿轮、128 根独立颤动锥形钢音梳齿与悬浮陀飞轮。直接点击拨动实体离合杆、划拨钢齿演奏、编排滚筒音钉，或步入大师谐振调校。",
    startPerformBtn: "自由演奏",
    startCalibrateBtn: "大师调校",
    modePerform: "自由演奏",
    modeCalibrate: "大师调校",
    langToggleLabel: "EN",
    langToggleAria: "切换至英文界面",
    windLabel: "上弦",
    windAria: "左右拖拽滚花黄铜滚轮给发条上弦",
    playAria: "运转机芯",
    pauseAria: "暂停机芯",
    ratioBtnAria: "切换主轮系齿比离合",
    soundOnAria: "关闭钟表与音梳声音",
    soundOffAria: "开启钟表与音梳声音",
    moodGalleryAria: "切换至徕卡暖灰博物馆展厅",
    moodObsidianAria: "切换至黑曜石低凋暗黑展厅",
    homeAria: "恢复标准构图 (R)",
    helpAria: "机械交互指南与微距机位 (H)",
    viewHome: "全景",
    viewComb: "音梳",
    viewTourbillon: "陀飞轮",
    viewGearTrain: "轮系",
    viewBack: "背面",
    viewWhole: "基座",
    helpTitle: "机械直控指南",
    helpLine1:
      "点击画布上 3 组黄铜烤蓝离合拨杆可实时切换 1:1 / 3:2 / 2:1 齿比、音律分频与逆行陀飞轮；点击陀飞轮旁微调螺钉可精校摆频。",
    helpLine2:
      "直接点击或按住划过右侧 128 根抛光钢音梳齿即可实时拨弦弹奏；点击音鼓滚筒上的 16 枚黄铜音钉可开关节拍编曲。",
    helpLine3:
      "拖拽左上角滚花黄铜冠轮或底部上弦滚轮可手摇发条；拖拽空白处环绕观察，Shift+拖拽平移，滚轮微距缩放，双击任意部件聚焦。",
    helpViewsLabel: "微距机位",
    melodies: {
      baroque: "巴洛克赋格",
      pentatonic: "极简五声",
      waltz: "星穹华尔兹",
      free: "自由编曲",
    },
    tempoDetentLabels: ["1:1 慢板", "3:2 五度", "2:1 疾速"],
    harmonyDetentLabels: ["1× 正序", "3:2 切分", "-1× 逆行"],
    tourbillonDetentLabels: ["顺行陀飞轮", "逆行陀飞轮"],
    micrometerLabels: {
      [-1]: "微调 -1 慢摆",
      [0]: "微调 0 基准",
      [1]: "微调 +1 高频",
    },
    trialProgress: (current, total) => `调校 ${current} / ${total}`,
    trialLockedTitle: (roman) => `谐振 ${roman} · 同步锁定`,
    trialLockedSub: "双联陀飞轮展开，128 齿钢音梳全幅扫奏共鸣。",
    nextTrialBtn: "下一项调校",
    returnPerformBtn: "进入自由演奏",
    toastClutch: (id, label) =>
      id === "tempo"
        ? `主齿比离合 · ${label}`
        : id === "harmony"
          ? `音鼓分频离合 · ${label}`
          : `行星陀飞轮离合 · ${label}`,
    toastMicrometer: (label) => `摆轮微调螺钉 · ${label}`,
    toastDrumPin: (index, active) =>
      active ? `滚筒第 ${index + 1} 号音钉已升起` : `滚筒第 ${index + 1} 号音钉已收起`,
    toastMelody: (name) => `星律曲谱 · ${name}`,
    toastResonanceUnlocked: (roman) => `大师调校 ${roman} 谐振同步达成！`,
    trials: [
      {
        title: "黄金五度同步",
        goal: "拨动左侧齿比离合杆至「3:2 五度」，并上弦令发条张力超过 62%。",
      },
      {
        title: "逆行陀飞轮平衡",
        goal: "拨动左下陀飞轮离合至「逆行」，并将微调螺钉校准至「0 基准」。",
      },
      {
        title: "复调星律共鸣",
        goal: "拨动上方音鼓离合至「3:2 切分」，点亮至少 8 枚音钉并亲手拨响钢音梳。",
      },
      {
        title: "大复杂星穹谐振",
        goal: "三组离合切至 2:1 / 逆行 / 逆行陀飞轮，微调 +1，发条上弦超 72%。",
      },
    ],
  },
  en: {
    docTitle: "Atelier Chronometer",
    stageAria: "Atelier Chronometer 3D open-architecture mechanical sculpture and musical instrument",
    canvasAria:
      "Interactive 3D horological sculpture: click physical clutch levers to shift ratios, strum the 128-tine steel musical comb, toggle 16 rotary brass drum pins, drag the winding crown, or orbit in macro",
    title: "Atelier Chronometer",
    subtitle: "Open-Architecture Horological Sculpture & Carillon",
    welcomeNote:
      "49 meshed involute gears, 128 individually deflecting tapered steel comb tines, and a cantilevered flying tourbillon. Shift physical clutches, strum steel tines, program drum pins, or enter Master Calibration.",
    startPerformBtn: "Free Performance",
    startCalibrateBtn: "Master Calibration",
    modePerform: "Perform",
    modeCalibrate: "Calibrate",
    langToggleLabel: "中文",
    langToggleAria: "Switch interface to Chinese",
    windLabel: "WIND",
    windAria: "Drag knurled brass roller left or right to wind mainspring",
    playAria: "Run movement",
    pauseAria: "Pause movement",
    ratioBtnAria: "Cycle main gear train clutch ratio",
    soundOnAria: "Mute horology & carillon audio",
    soundOffAria: "Enable horology & carillon audio",
    moodGalleryAria: "Switch to Leica Warm-Gray Gallery",
    moodObsidianAria: "Switch to Obsidian Dark Gallery",
    homeAria: "Restore opening framing (R)",
    helpAria: "Direct 3D controls & macro views (H)",
    viewHome: "Hero",
    viewComb: "Comb",
    viewTourbillon: "Tourbillon",
    viewGearTrain: "Gears",
    viewBack: "Rear",
    viewWhole: "Plinth",
    helpTitle: "Direct 3D Controls",
    helpLine1:
      "Click the 3 brass-and-blued clutch levers on the movement to shift 1:1 / 3:2 / 2:1 tempo, harmonic drive, and retrograde tourbillon; click the regulator screw to fine-trim balance beat.",
    helpLine2:
      "Click or drag directly across the 128 tapered steel comb tines to strum live celesta phrases; click any of the 16 brass pins on the rotating drum to compose repeating beats.",
    helpLine3:
      "Drag the upper-left knurled winding crown or bottom WIND roller to surge torque; drag empty space to orbit, Shift-drag to pan, scroll to zoom, double-click any mechanism to focus.",
    helpViewsLabel: "Macro Presets",
    melodies: {
      baroque: "Baroque Fugue",
      pentatonic: "Pentatonic",
      waltz: "Celestial Waltz",
      free: "Free Compose",
    },
    tempoDetentLabels: ["1:1 Adagio", "3:2 Fifth", "2:1 Allegro"],
    harmonyDetentLabels: ["1x Direct", "3:2 Syncopated", "-1x Retrograde"],
    tourbillonDetentLabels: ["Prograde CW", "Retrograde CCW"],
    micrometerLabels: {
      [-1]: "Trim -1 Slow",
      [0]: "Trim 0 Zero",
      [1]: "Trim +1 Fast",
    },
    trialProgress: (current, total) => `Trial ${current} / ${total}`,
    trialLockedTitle: (roman) => `Resonance ${roman} · Locked`,
    trialLockedSub: "Tourbillon petals expanded; 128-tine steel comb sweeping in unison.",
    nextTrialBtn: "Next Trial",
    returnPerformBtn: "Free Performance",
    toastClutch: (id, label) =>
      id === "tempo"
        ? `Tempo Clutch · ${label}`
        : id === "harmony"
          ? `Carillon Clutch · ${label}`
          : `Tourbillon Clutch · ${label}`,
    toastMicrometer: (label) => `Balance Regulator · ${label}`,
    toastDrumPin: (index, active) =>
      active ? `Drum Pin #${index + 1} Engaged` : `Drum Pin #${index + 1} Recessed`,
    toastMelody: (name) => `Carillon Score · ${name}`,
    toastResonanceUnlocked: (roman) => `Calibration Trial ${roman} Resonance Locked!`,
    trials: [
      {
        title: "Golden Fifth Synchrony",
        goal: "Shift left Tempo Clutch to 3:2 Fifth and wind mainspring tension above 62%.",
      },
      {
        title: "Retrograde Tourbillon",
        goal: "Flip lower-left Tourbillon Clutch to Retrograde CCW and set Regulator Trim to 0.",
      },
      {
        title: "Counterpoint Carillon",
        goal: "Shift upper Carillon Clutch to 3:2, keep 8+ drum pins engaged, and strum the comb.",
      },
      {
        title: "Grand Astronomic Resonance",
        goal: "Align clutches (2:1 / -1x / CCW), set Regulator +1, and wind tension past 72%.",
      },
    ],
  },
};

export function getStrings(locale: Locale): AtelierStrings {
  return STRINGS[locale];
}

export const getAtelierCopy = getStrings;
