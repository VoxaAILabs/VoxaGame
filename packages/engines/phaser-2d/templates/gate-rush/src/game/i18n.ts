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

export interface GameCopy {
  readonly docTitle: string;
  readonly canvasAria: string;
  readonly menuAria: string;
  readonly stageSelectorAria: string;
  readonly hudAria: string;
  readonly upgradesStripAria: string;
  readonly stageProgressAria: string;
  readonly skillDockAria: string;
  readonly touchSteerAria: string;
  readonly upgradeDialogAria: string;
  readonly upgradeCardsAria: string;
  readonly endDialogAria: string;
  readonly eyebrow: string;
  readonly gameTitle: string;
  readonly gameLead: string;
  readonly deployCta: string;
  readonly controlsHintDesktop: string;
  readonly controlsHintMobile: string;
  readonly dragHintMobile: string;
  readonly dragHintDesktop: string;
  readonly muteTitle: string;
  readonly muteAria: string;
  readonly restartTitle: string;
  readonly restartAria: string;
  readonly skillVolley: string;
  readonly skillOrbital: string;
  readonly skillAegis: string;
  readonly upgradeTitle: string;
  readonly upgradeSubtitle: string;
  readonly upgradeHint: string;
  readonly stackLabel: (n: number) => string;
  readonly scoreLabel: (score: number) => string;
  readonly weaponLabel: (tier: number, name: string) => string;
  readonly stageBanner: (num: number, total: number, name: string) => string;
  readonly bossPhase: (phase: number, total: number) => string;
  readonly bossVulnerable: string;
  readonly bossEnraged: string;
  readonly victoryEyebrow: string;
  readonly victoryTitle: string;
  readonly defeatEyebrow: string;
  readonly defeatTitle: string;
  readonly statScore: string;
  readonly statSquad: string;
  readonly statPeak: string;
  readonly statStage: string;
  readonly unitTroopers: (n: number) => string;
  readonly retryStageCta: string;
  readonly restartCampaignCta: string;
  readonly victorySummary: (weapon: string, barrels: number, gates: number, skills: number) => string;
  readonly defeatSummary: string;
  readonly stageLockedToast: string;
  readonly eventToast: (detail: string | undefined, event: string, fallback?: string) => string | undefined;
  readonly calloutLabel: (detail: string | undefined, event: string, fallback?: string, value?: number) => string | undefined;
}

const ZH_COPY: GameCopy = {
  docTitle: "星门战团",
  canvasAria: "星门战团 9:16 游戏画布",
  menuAria: "开始菜单",
  stageSelectorAria: "战役关卡选择",
  hudAria: "游戏状态栏",
  upgradesStripAria: "已装备战地强化",
  stageProgressAria: "关卡进度",
  skillDockAria: "战术技能栏",
  touchSteerAria: "单指滑屏走位区",
  upgradeDialogAria: "战地强化选择",
  upgradeCardsAria: "圣物强化卡牌",
  endDialogAria: "战役结算",
  eyebrow: "天桥防线 · 三幕战团战役",
  gameTitle: "星门战团",
  gameLead: "滑屏统御瓷甲战团 · 射击养门进化 · 三大战术技能破阵",
  deployCta: "出击冲锋",
  controlsHintDesktop: "A D / 拖动走位 · 1 2 3 释放战术技能",
  controlsHintMobile: "单指滑屏走位 · 点击右侧释放技能",
  dragHintMobile: "左右滑动率领战团",
  dragHintDesktop: "A D / 拖动走位 · 1 2 3 战术技能",
  muteTitle: "静音切换 (M)",
  muteAria: "静音切换",
  restartTitle: "重开战役 (R)",
  restartAria: "重开战役",
  skillVolley: "齐射超载",
  skillOrbital: "苍穹轰炸",
  skillAegis: "圣盾冲锋",
  upgradeTitle: "战地强化",
  upgradeSubtitle: "择一铭刻",
  upgradeHint: "轻触圣物牌即可铭刻",
  stackLabel: (n) => `${n} 阶`,
  scoreLabel: (score) => `${score.toLocaleString("en-US")} 分`,
  weaponLabel: (tier, name) => `${tier + 1}阶 · ${name}`,
  stageBanner: (num, total, name) => `第 ${num}/${total} 关 · ${name}`,
  bossPhase: (phase, total) => `阶段 ${phase}/${total}`,
  bossVulnerable: "易伤爆发",
  bossEnraged: "核心过载",
  victoryEyebrow: "黑曜要塞告破 · 战役凯旋",
  victoryTitle: "黑曜王座已攻破！",
  defeatEyebrow: "战团阵线失守",
  defeatTitle: "战团阵线失守",
  statScore: "总战绩",
  statSquad: "残存战团",
  statPeak: "巅峰兵力",
  statStage: "抵达战区",
  unitTroopers: (n) => `${n} 人`,
  retryStageCta: "重战本关（保留构筑）",
  restartCampaignCta: "重开战役",
  victorySummary: (weapon, barrels, gates, skills) =>
    `武器 ${weapon} · 引爆 ${barrels} 座战术桶 · 充能星门 ${gates} 次 · 释放技能 ${skills} 次`,
  defeatSummary: "持续射击红门与锁门可翻转增益；用 [2] 苍穹轰炸打断巨神激光，[3] 圣盾稳吃爆发！",
  stageLockedToast: "通关前置战区解锁",
  eventToast: (detail, _event, fallback) => {
    if (detail === "boss_laser_warn") return "警告：巨神激光充能中——闪避或按 [2] 苍穹轰炸打断！";
    if (detail === "boss_interrupt") return "苍穹轰炸成功打断巨神激光！";
    if (detail === "boss_shield_break") return "巨神护盾击破——进入易伤爆发窗口！";
    if (detail === "boss_phase_shift") return "巨神阶段切换——注意天桥火力！";
    if (detail === "boss_defeat") return "守关巨神已击破！";
    return fallback?.replace(/\bSTAGE\b/g, "第").replace(/\bBoss\b/gi, "巨神");
  },
  calloutLabel: (detail, event, fallback, value) => {
    switch (detail) {
      case "barrel_explode":
        return "爆燃!!";
      case "cryo_explode":
        return "寒冰冻结!";
      case "skill_orbital":
        return "苍穹轰炸!";
      case "skill_volley":
        return "齐射超载!";
      case "skill_aegis":
        return typeof value === "number" && value > 0 ? `圣盾增援 +${value}!` : "圣盾冲锋!";
      case "aegis_block":
        return "圣盾格挡!";
      case "boss_interrupt":
        return "激光打断!";
      case "boss_shield_break":
        return "护盾击破!";
      case "boss_laser_warn":
        return "激光预警!";
      case "boss_laser_fire":
        return "激光扫射!";
      case "boss_summon":
        return "敌军增援!";
      case "boss_phase_shift":
        if (fallback?.includes("PHASE 3")) return "三阶段 · 核心过载!";
        if (fallback?.includes("PHASE 2")) return "二阶段 · 裂隙激光!";
        return "阶段转换!";
      case "boss_defeat":
        return "巨神击破!!";
      case "weapon_upgrade":
      case "gate_weapon":
        return "武器进化!";
      case "gate_unlock":
        return "星门解锁!";
      case "gate_flip":
        return "星门充能!";
      case "gate_buff":
        return typeof value === "number" && value > 0 ? `+${value}` : "兵力增援!";
      case "stage_clear":
        return "战区攻克!";
      default:
        if (event === "boost") return "齐射超载!";
        if (event === "run_clear") return "战役凯旋!!";
        return fallback;
    }
  },
};

const EN_COPY: GameCopy = {
  docTitle: "Gatefront Legion",
  canvasAria: "Gatefront Legion 9:16 game canvas",
  menuAria: "Start Menu",
  stageSelectorAria: "Campaign Stages",
  hudAria: "Gameplay HUD",
  upgradesStripAria: "Active Field Upgrades",
  stageProgressAria: "Stage Progress",
  skillDockAria: "Tactical Skills",
  touchSteerAria: "One-thumb drag steering zone",
  upgradeDialogAria: "Field Upgrade",
  upgradeCardsAria: "Relic Upgrades",
  endDialogAria: "Run Summary",
  eyebrow: "GATEFRONT LEGION · SKYBRIDGE CAMPAIGN",
  gameTitle: "Gatefront Legion",
  gameLead: "Command the phalanx · Shoot-to-charge gates · Evolve weapons & 3 tactical skills",
  deployCta: "Deploy Legion",
  controlsHintDesktop: "A D / Drag to Steer · 1 2 3 Tactical Skills",
  controlsHintMobile: "Slide to Steer · Tap Orbs for Skills",
  dragHintMobile: "Slide left or right to steer",
  dragHintDesktop: "A D / Drag to Steer · 1 2 3 Skills",
  muteTitle: "Toggle Mute (M)",
  muteAria: "Toggle Mute",
  restartTitle: "Restart Campaign (R)",
  restartAria: "Restart Campaign",
  skillVolley: "Volley Overdrive",
  skillOrbital: "Orbital Strike",
  skillAegis: "Aegis Surge",
  upgradeTitle: "FIELD UPGRADE",
  upgradeSubtitle: "CHOOSE ONE RELIC",
  upgradeHint: "Tap a relic card to forge",
  stackLabel: (n) => `LV.${n}`,
  scoreLabel: (score) => `${score.toLocaleString("en-US")} PTS`,
  weaponLabel: (tier, name) => `T${tier + 1} · ${name}`,
  stageBanner: (num, total, name) => `STAGE ${num}/${total} · ${name.toUpperCase()}`,
  bossPhase: (phase, total) => `P${phase}/${total}`,
  bossVulnerable: "VULNERABLE",
  bossEnraged: "CORE OVERHEAT",
  victoryEyebrow: "CITADEL CONQUERED · CAMPAIGN CLEAR",
  victoryTitle: "Obsidian Citadel Cleared!",
  defeatEyebrow: "LEGION FALLEN",
  defeatTitle: "Phalanx Overwhelmed",
  statScore: "Total Score",
  statSquad: "Survivors",
  statPeak: "Peak Squad",
  statStage: "Sector",
  unitTroopers: (n) => `${n}`,
  retryStageCta: "Retry Stage (Keep Perks)",
  restartCampaignCta: "Restart Campaign",
  victorySummary: (weapon, barrels, gates, skills) =>
    `${weapon} · ${barrels} barrels detonated · ${gates} gate charges · ${skills} skills used`,
  defeatSummary: "Shoot red & locked gates to flip them green; interrupt Boss beams with [2] Orbital Strike!",
  stageLockedToast: "Clear previous stage to unlock",
  eventToast: (detail, event, fallback) => {
    switch (detail) {
      case "boss_laser_warn":
        return "WARNING: Boss laser charging — dodge or cast [2] Orbital Strike!";
      case "boss_interrupt":
        return "Orbital Strike interrupted Boss laser!";
      case "boss_shield_break":
        return "Boss shield shattered — vulnerable burst!";
      case "boss_phase_shift":
        return "Boss phase shift — watch the skybridge!";
      case "skill_volley":
        return "Volley Overdrive active!";
      case "skill_orbital":
        return "Orbital Strike inbound!";
      case "skill_aegis":
        return "Aegis Surge shield + reinforcements!";
      case "aegis_block":
        return "Aegis Shield absorbed impact!";
      case "cryo_explode":
        return "Cryo Barrel shattered — enemies slowed!";
      case "barrel_explode":
        return "Fuel Barrel chain blast!";
      case "gate_unlock":
        return "Locked Stargate shattered & flipped!";
      case "gate_weapon":
      case "weapon_upgrade":
        return "Weapon evolved!";
      case "stage_clear":
        return "Sector cleared — choose a Field Upgrade!";
      case "upgrade_pick":
        return "Field Upgrade equipped!";
      case "boss_defeat":
        return "Boss neutralized!";
      case "enemy_defeat":
        return "Enemy line breached!";
      default:
        if (event === "run_clear") return "Obsidian Citadel conquered!";
        return fallback && /^[\x20-\x7E]+$/.test(fallback) ? fallback : undefined;
    }
  },
  calloutLabel: (detail, event, fallback, value) => {
    switch (detail) {
      case "barrel_explode":
        return "BOOM!!";
      case "cryo_explode":
        return "CRYO FREEZE!";
      case "skill_orbital":
        return "ORBITAL STRIKE!";
      case "skill_volley":
        return "OVERDRIVE!";
      case "skill_aegis":
        return typeof value === "number" && value > 0 ? `AEGIS +${value}!` : "AEGIS SURGE!";
      case "aegis_block":
        return "BLOCKED!";
      case "boss_interrupt":
        return "INTERRUPT!";
      case "boss_shield_break":
        return "SHIELD BREAK!";
      case "boss_laser_warn":
        return "WARNING!";
      case "boss_laser_fire":
        return "LASER!";
      case "boss_summon":
        return "REINFORCEMENTS!";
      case "boss_phase_shift":
        return fallback && /^[\x20-\x7E]+$/.test(fallback) ? fallback : "PHASE SHIFT!";
      case "boss_defeat":
        return "BOSS DEFEATED!!";
      case "weapon_upgrade":
      case "gate_weapon":
        return "WEAPON EVOLVED!";
      case "gate_unlock":
        return "UNLOCKED!";
      case "gate_flip":
        return "CHARGED!";
      case "gate_buff":
        return typeof value === "number" && value > 0 ? `+${value}` : "SURGE!";
      case "stage_clear":
        return "STAGE CLEAR!";
      default:
        if (event === "boost") return "OVERDRIVE!";
        if (event === "run_clear") return "VICTORY!!";
        return fallback && /^[\x20-\x7E]+$/.test(fallback) ? fallback : undefined;
    }
  },
};

export function getGameCopy(locale: GameLocale | "en-US"): GameCopy {
  return locale === "en" || locale === "en-US" ? EN_COPY : ZH_COPY;
}
