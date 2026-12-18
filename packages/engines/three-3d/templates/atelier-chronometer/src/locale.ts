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

export interface ChamberCopy {
  readonly title: string;
  readonly hint: string;
}

export interface AtelierStrings {
  readonly docTitle: string;
  readonly stageAria: string;
  readonly canvasAria: string;
  readonly title: string;
  readonly subtitle: string;
  readonly welcomeNote: string;
  readonly startBtn: string;
  readonly zenModeBtn: string;
  readonly puzzleModeBtn: string;
  readonly zenTitle: string;
  readonly zenHint: string;
  readonly nextChamberBtn: string;
  readonly enterZenBtn: string;
  readonly replayAllBtn: string;
  readonly windLabel: string;
  readonly windAria: string;
  readonly windForwardBtn: string;
  readonly playAria: string;
  readonly pauseAria: string;
  readonly paceAria: string;
  readonly soundOnAria: string;
  readonly soundOffAria: string;
  readonly moodIvoryAria: string;
  readonly moodNoirAria: string;
  readonly restartAria: string;
  readonly homeAria: string;
  readonly helpAria: string;
  readonly trayAria: string;
  readonly viewHome: string;
  readonly viewComb: string;
  readonly viewEscapement: string;
  readonly viewVault: string;
  readonly viewWhole: string;
  readonly helpTitle: string;
  readonly helpLine1: string;
  readonly helpLine2: string;
  readonly helpLine3: string;
  readonly helpViewsLabel: string;
  readonly toastGearPlaced: (teeth: number) => string;
  readonly toastGearRemoved: string;
  readonly toastGearOversize: string;
  readonly toastClutchReversed: string;
  readonly toastClutchDirect: string;
  readonly toastPinActive: (pin: number) => string;
  readonly toastPinMuted: (pin: number) => string;
  readonly toastVaultUnlocked: (roman: string) => string;
  readonly toastAllSolved: string;
  readonly solvedBannerTitle: (roman: string) => string;
  readonly solvedBannerSub: string;
  readonly grandClearedTitle: string;
  readonly grandClearedDesc: (score: number) => string;
  readonly gearLabel: (teeth: number) => string;
  readonly chamberProgress: (current: number, total: number) => string;
  readonly chambers: readonly ChamberCopy[];
}

const STRINGS: Record<Locale, AtelierStrings> = {
  "zh-CN": {
    docTitle: "星晷工坊",
    stageAria: "星晷工坊三维精密钟表舞台",
    canvasAria: "星晷工坊三维可交互机芯：点击轴位装配齿轮、拨动离合器、编排音梳针或拖拽旋转观察",
    title: "星晷工坊",
    subtitle: "高阶机械钟表解谜与音律自动机",
    welcomeNote: "在胡桃木与石板大师底座上调试精密黄铜机芯：嵌合渐开线齿轮、拨动逆旋离合器、点亮音梳和弦并上链驱动表冠星穹光圈绽放。",
    startBtn: "步入工坊",
    zenModeBtn: "禅意工坊",
    puzzleModeBtn: "六关解谜",
    zenTitle: "禅意音律工坊",
    zenHint: "自由更换齿比、拨动离合器、点按黄铜音梳针并手摇发条演奏。",
    nextChamberBtn: "下一关",
    enterZenBtn: "进入禅意工坊",
    replayAllBtn: "重头再试",
    windLabel: "上弦",
    windAria: "左右拖拽黄铜滚轮给发条上弦",
    windForwardBtn: "上弦驱动",
    playAria: "运转机芯",
    pauseAria: "暂停机芯",
    paceAria: "切换运转倍率",
    soundOnAria: "关闭钟表音律",
    soundOffAria: "开启钟表音律",
    moodIvoryAria: "切换至象牙石影棚",
    moodNoirAria: "切换至黑曜夜展影棚",
    restartAria: "重置当前机关",
    homeAria: "恢复标准视角",
    helpAria: "操作说明与微距机位",
    trayAria: "黄铜齿轮托盘",
    viewHome: "标准",
    viewComb: "音梳",
    viewEscapement: "擒纵",
    viewVault: "光圈",
    viewWhole: "全景",
    helpTitle: "工坊操作指南",
    helpLine1: "点击发光的黄铜轴位即可嵌合所选齿轮（12齿 / 18齿 / 24齿），再次点击可替换或取下。",
    helpLine2: "点击机械离合拨杆可反转下游转向；点击弯曲钢制音梳上的黄铜针可编排和弦节拍。",
    helpLine3: "拖拽底部滚花上弦轮（或按左右方向键）可加速发条；拖拽画布环绕观察，滚轮缩放，按数字键 1-4 切换微距机位。",
    helpViewsLabel: "微距机位",
    toastGearPlaced: (teeth) => `已嵌合 ${teeth} 齿黄铜轮`,
    toastGearRemoved: "已取下齿轮",
    toastGearOversize: "该齿轮过大，请选用较小齿数",
    toastClutchReversed: "离合拨杆已切至逆旋",
    toastClutchDirect: "离合拨杆已切至直驱",
    toastPinActive: (pin) => `第 ${pin} 号音梳针已升起`,
    toastPinMuted: (pin) => `第 ${pin} 号音梳针已收起`,
    toastVaultUnlocked: (roman) => `第 ${roman} 机匣星穹光圈已绽放`,
    toastAllSolved: "六重精密机匣全部共鸣解锁！",
    solvedBannerTitle: (roman) => `机匣 ${roman} · 共鸣贯通`,
    solvedBannerSub: "表冠星穹光圈已绽放，陀飞轮星核锁定同步。",
    grandClearedTitle: "大复杂星穹圆满贯通",
    grandClearedDesc: (score) => `六重精密机匣全部解锁，工坊积分 ${score}。欢迎进入禅意工坊自由编曲。`,
    gearLabel: (teeth) => `${teeth}齿`,
    chamberProgress: (current, total) => `机匣 ${current} / ${total}`,
    chambers: [
      {
        title: "初鸣擒纵",
        hint: "选用 24 齿大轮点按中央发光轴位，连通主发条与红宝石星核。",
      },
      {
        title: "双律齿比",
        hint: "上支路嵌合 18 齿中轮、下支路嵌合 24 齿大轮，令双星核同频运转。",
      },
      {
        title: "逆旋离合",
        hint: "以 18 齿与 24 齿连通传动链，并拨动蓝宝石离合杆切换至逆时针旋向。",
      },
      {
        title: "音梳和弦",
        hint: "以 12 齿与 24 齿桥接传动，再点击音梳上带蓝光环的黄铜针点亮三音和弦。",
      },
      {
        title: "星轮分频",
        hint: "中枢装入 18 齿分流，上路配 12 齿并拨动离合逆旋，下路配 24 齿驱动双核。",
      },
      {
        title: "大复杂星穹",
        hint: "贯通三路齿轮、校准双离合旋向并点亮全部蓝光音梳针，绽放终极星穹。",
      },
    ],
  },
  en: {
    docTitle: "Atelier Chronometer",
    stageAria: "Atelier Chronometer 3D horological stage",
    canvasAria: "Interactive 3D chronometer mechanism: click brass sockets to mount gears, flip reverser clutches, set comb pins, or drag to orbit",
    title: "Atelier Chronometer",
    subtitle: "Haute-Horlogerie Puzzle & Musical Automaton",
    welcomeNote: "Assemble a precision Swiss chronometer seated on walnut and honed slate: snap involute brass gears, flip reverser clutches, set comb chime pins, and wind the mainspring to bloom the crown iris vault.",
    startBtn: "Enter Atelier",
    zenModeBtn: "Zen Automaton",
    puzzleModeBtn: "6 Chambers",
    zenTitle: "Zen Musical Automaton",
    zenHint: "Swap gear ratios, flip clutches, toggle brass comb pins, and crank the wind roller freely.",
    nextChamberBtn: "Next Chamber",
    enterZenBtn: "Open Zen Automaton",
    replayAllBtn: "Replay Chambers",
    windLabel: "WIND",
    windAria: "Drag brass roller left or right to wind the mainspring",
    windForwardBtn: "Wind Surge",
    playAria: "Run mechanism",
    pauseAria: "Pause mechanism",
    paceAria: "Cycle mechanism pace",
    soundOnAria: "Mute horology audio",
    soundOffAria: "Enable horology audio",
    moodIvoryAria: "Switch to Ivory Atelier studio",
    moodNoirAria: "Switch to Obsidian Noir showcase",
    restartAria: "Reset chamber",
    homeAria: "Restore opening view",
    helpAria: "Controls and macro views",
    trayAria: "Brass gear tray",
    viewHome: "Home",
    viewComb: "Comb",
    viewEscapement: "Escapement",
    viewVault: "Vault",
    viewWhole: "Plinth",
    helpTitle: "Watchmaker Controls",
    helpLine1: "Click highlighted brass axle sockets to mount the selected gear (12T / 18T / 24T). Click again to swap or remove.",
    helpLine2: "Click physical brass clutch levers to invert downstream spin. Click brass pins on the curved steel comb to compose harmonic beats.",
    helpLine3: "Drag the knurled WIND roller (or press A/D, Left/Right) to surge torque. Drag canvas to orbit, scroll to zoom, 1-4 for macro views, R to reset view.",
    helpViewsLabel: "Macro Presets",
    toastGearPlaced: (teeth) => `Mounted ${teeth}T brass gear`,
    toastGearRemoved: "Removed gear from axle",
    toastGearOversize: "Gear exceeds clearance — pick a smaller tooth count",
    toastClutchReversed: "Clutch engaged: Reverse spin",
    toastClutchDirect: "Clutch engaged: Direct drive",
    toastPinActive: (pin) => `Comb pin #${pin} raised`,
    toastPinMuted: (pin) => `Comb pin #${pin} recessed`,
    toastVaultUnlocked: (roman) => `Chamber ${roman} Iris Vault unlocked`,
    toastAllSolved: "All six chronometer chambers synchronized!",
    solvedBannerTitle: (roman) => `Chamber ${roman} · Synchronized`,
    solvedBannerSub: "The crown iris vault has bloomed around the tourbillon star.",
    grandClearedTitle: "Grand Complication Mastered",
    grandClearedDesc: (score) => `All six precision chambers synchronized with ${score} atelier points. Continue freely in Zen Automaton mode.`,
    gearLabel: (teeth) => `${teeth}T`,
    chamberProgress: (current, total) => `Chamber ${current} / ${total}`,
    chambers: [
      {
        title: "First Escapement",
        hint: "Select the 24T brass gear and click the glowing center axle to bridge torque to the ruby core.",
      },
      {
        title: "Twin Harmonic Ratio",
        hint: "Mount 18T on the upper axle and 24T on the lower axle to energize both jeweled vault cores.",
      },
      {
        title: "Counter-Spin Clutch",
        hint: "Bridge torque with 18T and 24T gears, then click the sapphire clutch lever to invert final spin to CCW.",
      },
      {
        title: "Harmonic Comb Lock",
        hint: "Bridge the train with 12T and 24T gears, then click the sapphire-ringed comb pins to chime the triad.",
      },
      {
        title: "Astronomic Split",
        hint: "Mount 18T on the hub, 12T + reversed clutch on the upper arc, and 24T on the lower arc.",
      },
      {
        title: "Grand Complication",
        hint: "Synchronize all three vault cores, align both clutches, and raise all four ringed comb pins.",
      },
    ],
  },
};

export function getStrings(locale: Locale): AtelierStrings {
  return STRINGS[locale];
}

export const getAtelierCopy = getStrings;
