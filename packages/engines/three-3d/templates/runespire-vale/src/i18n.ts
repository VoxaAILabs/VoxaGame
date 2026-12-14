/**
 * Runespire Vale (圣符峡谷) — Strict Bilingual Localization (zh-CN / en)
 *
 * Implements the VoxaGame / PressMake Workbench unified runtime locale contract:
 *  - Query params: `?locale=` or `?lang=`
 *  - Global injection: `window.__PRESSMAKE_LOCALE__`
 *  - Document/Browser fallback: `document.documentElement.lang` -> `navigator.language`
 *  - Live hot-switch via `window.addEventListener("message", ...)` (`pressmake:set-locale`)
 *
 * Strict purity rule:
 *  - "zh-CN" copy is 100% natural Simplified Chinese (no English prose leakage)
 *  - "en" copy is 100% natural Western high-fantasy English (zero CJK characters)
 */

import type {
  FactionId,
  HeroRole,
  ItemCategory,
  LaneKey,
  Locale,
  TargetLockMode,
  TargetPriorityStrategy,
} from "./types.ts";

export type { Locale };

interface LocaleWindow extends Window {
  __PRESSMAKE_LOCALE__?: unknown;
}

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

    const fromGlobal = normalizeLocale((window as LocaleWindow).__PRESSMAKE_LOCALE__);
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

export function subscribeLocaleChange(cb: (locale: Locale) => void): () => void {
  if (typeof window === "undefined") {
    return () => {};
  }

  const handler = (ev: MessageEvent): void => {
    const data = ev.data as { type?: unknown; locale?: unknown; lang?: unknown } | null | undefined;
    if (!data || typeof data.type !== "string") return;
    if (
      data.type !== "pressmake:set-locale" &&
      data.type !== "voxa:set-locale" &&
      data.type !== "pm:set-locale"
    ) {
      return;
    }

    const next = normalizeLocale(data.locale ?? data.lang);
    if (!next) return;

    (window as LocaleWindow).__PRESSMAKE_LOCALE__ = next;
    if (typeof document !== "undefined" && document.documentElement) {
      document.documentElement.lang = next;
    }
    cb(next);
  };

  window.addEventListener("message", handler);
  return () => window.removeEventListener("message", handler);
}

export function pickText(zh: string, en: string, locale: Locale): string {
  return locale === "zh-CN" ? zh : en;
}

export function pickLocalizedName(
  entry: { readonly nameZh: string; readonly nameEn: string },
  locale: Locale,
): string {
  return locale === "zh-CN" ? entry.nameZh : entry.nameEn;
}

export interface UiStrings {
  readonly meta: {
    readonly docTitle: string;
    readonly title: string;
    readonly subtitle: string;
    readonly tagline: string;
    readonly stageAria: string;
    readonly canvasAria: string;
  };
  readonly factions: Readonly<Record<FactionId, string>>;
  readonly roles: Readonly<Record<HeroRole | "all", string>>;
  readonly lanes: Readonly<Record<LaneKey, string>>;
  readonly itemCategories: Readonly<Record<ItemCategory | "all" | "wards", string>>;
  readonly targetLockModes: Readonly<Record<TargetLockMode, string>>;
  readonly targetPriorities: Readonly<Record<TargetPriorityStrategy, string>>;
  readonly lobby: {
    readonly startMatch: string;
    readonly randomHero: string;
    readonly selectHero: string;
    readonly selectLane: string;
    readonly selectBuild: string;
    readonly matchPace: string;
    readonly aiDifficulty: string;
    readonly mirrorMatch: string;
    readonly autoPlay: string;
    readonly autoLearn: string;
    readonly heroStats: string;
    readonly heroSkills: string;
    readonly heroBuilds: string;
    readonly heroTalents: string;
    readonly statHp: string;
    readonly statMp: string;
    readonly statAttack: string;
    readonly statArmor: string;
    readonly statRange: string;
    readonly statSpeed: string;
    readonly buildBadge: string;
    readonly meleeTag: string;
    readonly rangedTag: string;
  };
  readonly hud: {
    readonly attackBasic: string;
    readonly lockHero: string;
    readonly lastHitMinion: string;
    readonly siegeTower: string;
    readonly marchLane: string;
    readonly holdPosition: string;
    readonly recall: string;
    readonly heal: string;
    readonly flash: string;
    readonly observerWard: string;
    readonly sentryWard: string;
    readonly cancelCastZone: string;
    readonly releaseToCast: string;
    readonly dragToCancel: string;
    readonly outOfRange: string;
    readonly silencedWarning: string;
    readonly insufficientMana: string;
    readonly onCooldown: string;
    readonly shopButton: string;
    readonly growthButton: string;
    readonly scoreboardButton: string;
    readonly guideButton: string;
    readonly pauseButton: string;
    readonly recenterCamera: string;
    readonly buybackButton: string;
    readonly buybackReady: string;
    readonly buybackCooldown: string;
    readonly autoPlayOn: string;
    readonly autoPlayOff: string;
    readonly daytimeLabel: string;
    readonly duskLabel: string;
    readonly bossAlive: string;
    readonly bossRespawning: string;
    readonly levelShort: string;
    readonly goldLabel: string;
    readonly respawnIn: (seconds: number) => string;
    readonly recallChanneling: (seconds: string) => string;
    readonly towerProtected: string;
    readonly audioButton: string;
    readonly audioMutedButton: string;
    readonly audioPopoverTitle: string;
    readonly audioSfxLabel: string;
    readonly audioBgmLabel: string;
    readonly audioVoiceLabel: string;
    readonly audioOnLabel: string;
    readonly audioOffLabel: string;
  };
  readonly shop: {
    readonly title: string;
    readonly goldBalance: string;
    readonly buy: string;
    readonly craft: string;
    readonly sell: string;
    readonly sellRefundHint: string;
    readonly undoPurchase: string;
    readonly owned: string;
    readonly recommended: string;
    readonly components: string;
    readonly buildsInto: string;
    readonly activeSkillBadge: string;
    readonly passiveStatsBadge: string;
    readonly bootsLimitHint: string;
    readonly inventoryTitle: string;
    readonly wardsSection: string;
    readonly emptySlot: string;
    readonly insufficientGold: string;
    readonly inventoryFull: string;
    readonly purchasedToast: (itemName: string) => string;
    readonly soldToast: (itemName: string, gold: number) => string;
    readonly undoneToast: string;
  };
  readonly growth: {
    readonly title: string;
    readonly skillPoints: string;
    readonly trainingPoints: string;
    readonly learnSkill: string;
    readonly trainStats: string;
    readonly passiveTag: string;
    readonly activeTag: string;
    readonly ultimateTag: string;
    readonly rankLabel: (rank: number, maxRank: number) => string;
    readonly cooldownLabel: (sec: number) => string;
    readonly manaCostLabel: (mana: number) => string;
    readonly rangeLabel: (range: number) => string;
    readonly buildSectionTitle: string;
    readonly buildActiveBadge: string;
    readonly buildLockedBadge: string;
    readonly talentsSectionTitle: string;
    readonly talentUnlockAt: (level: number) => string;
    readonly talentChosenBadge: string;
    readonly talentReadyBadge: string;
  };
  readonly scoreboard: {
    readonly title: string;
    readonly heroColumn: string;
    readonly levelColumn: string;
    readonly kdaColumn: string;
    readonly csColumn: string;
    readonly goldColumn: string;
    readonly itemsColumn: string;
    readonly towersLabel: string;
    readonly killsLabel: string;
    readonly matchTimeLabel: string;
    readonly closeButton: string;
  };
  readonly announcements: {
    readonly matchStart: string;
    readonly firstBlood: (killer: string, victim: string) => string;
    readonly heroSlain: (killer: string, victim: string) => string;
    readonly shutdown: (killer: string, victim: string, gold: number) => string;
    readonly streakMulti: (killer: string, streak: number) => string;
    readonly towerDestroyed: (teamName: string) => string;
    readonly coreUnderAttack: (teamName: string) => string;
    readonly bossAwakened: string;
    readonly bossSlain: (teamName: string) => string;
    readonly runeSpawned: string;
    readonly runePickedUp: (heroName: string, runeName: string) => string;
    readonly buybackUsed: (heroName: string) => string;
    readonly rebirthTriggered: (heroName: string) => string;
  };
  readonly result: {
    readonly victoryTitle: string;
    readonly defeatTitle: string;
    readonly victorySubtitle: string;
    readonly defeatSubtitle: string;
    readonly matchDuration: string;
    readonly finalScore: string;
    readonly playerStats: string;
    readonly mvpBadge: string;
    readonly playAgain: string;
    readonly backToLobby: string;
  };
  readonly pause: {
    readonly title: string;
    readonly subtitle: string;
    readonly resume: string;
    readonly restart: string;
    readonly backToLobby: string;
    readonly targetPriorityLabel: string;
    readonly smartCastLabel: string;
  };
  readonly guide: {
    readonly title: string;
    readonly desktopControlsTitle: string;
    readonly desktopMove: string;
    readonly desktopAttack: string;
    readonly desktopSkills: string;
    readonly desktopUtilities: string;
    readonly desktopItems: string;
    readonly desktopCamera: string;
    readonly desktopPanels: string;
    readonly mobileControlsTitle: string;
    readonly mobileMove: string;
    readonly mobileCast: string;
    readonly mobileTargetLock: string;
    readonly tacticsTitle: string;
    readonly tacticHighGround: string;
    readonly tacticTowers: string;
    readonly tacticBoss: string;
    readonly tacticWards: string;
    readonly closeButton: string;
  };
}

export const UI_STRINGS: Readonly<Record<Locale, UiStrings>> = {
  "zh-CN": {
    meta: {
      docTitle: "圣符峡谷",
      title: "圣符峡谷",
      subtitle: "西方史诗高魔五对五峡谷竞技",
      tagline: "十五位传奇英雄 · 三十种流派构筑 · 五十件圣物装备",
      stageAria: "圣符峡谷战场画面",
      canvasAria: "圣符峡谷三维战场",
    },
    factions: {
      azure: "秩序圣殿",
      vermilion: "烈焰军团",
      neutral: "中立生灵",
    },
    roles: {
      all: "全部职业",
      warrior: "战士",
      assassin: "刺客",
      mage: "法师",
      marksman: "射手",
      tank: "坦克",
      support: "辅助",
    },
    lanes: {
      top: "上路",
      mid: "中路",
      bot: "下路",
    },
    itemCategories: {
      all: "全部装备",
      attack: "武器",
      magic: "法器",
      defense: "防具",
      mobility: "战靴与移速",
      sustain: "圣物与恢复",
      wards: "视野晶灯",
    },
    targetLockModes: {
      auto: "自动锁敌",
      hero: "优先英雄",
      minion: "优先补兵",
      tower: "优先推塔",
    },
    targetPriorities: {
      nearest: "距离最近",
      lowest_hp: "血量最低",
      lowest_pct: "血量比例最低",
    },
    lobby: {
      startMatch: "踏入峡谷",
      randomHero: "随机英雄",
      selectHero: "选择出战英雄",
      selectLane: "分路选择",
      selectBuild: "流派分支",
      matchPace: "对局节奏",
      aiDifficulty: "对手强度",
      mirrorMatch: "镜像对决",
      autoPlay: "托管代打",
      autoLearn: "自动加点",
      heroStats: "基础属性",
      heroSkills: "英雄技能",
      heroBuilds: "双流派构筑",
      heroTalents: "四阶天赋树",
      statHp: "生命值",
      statMp: "法力值",
      statAttack: "攻击力",
      statArmor: "护甲",
      statRange: "攻击距离",
      statSpeed: "移动速度",
      buildBadge: "流派",
      meleeTag: "近战",
      rangedTag: "远程",
    },
    hud: {
      attackBasic: "普攻",
      lockHero: "锁敌",
      lastHitMinion: "补兵",
      siegeTower: "推塔",
      marchLane: "推线",
      holdPosition: "停手",
      recall: "回城",
      heal: "圣愈",
      flash: "闪现",
      observerWard: "守望灯",
      sentryWard: "真视灯",
      cancelCastZone: "拖至此处取消施法",
      releaseToCast: "松手立即施放",
      dragToCancel: "拖出取消",
      outOfRange: "超出施法距离",
      silencedWarning: "沉默状态无法施法",
      insufficientMana: "法力不足",
      onCooldown: "冷却中",
      shopButton: "装备库",
      growthButton: "天赋与流派",
      scoreboardButton: "战绩表",
      guideButton: "操作指引",
      pauseButton: "暂停",
      recenterCamera: "镜头归中",
      buybackButton: "圣光买活",
      buybackReady: "可买活",
      buybackCooldown: "买活冷却中",
      autoPlayOn: "自动战斗：开",
      autoPlayOff: "自动战斗：关",
      daytimeLabel: "白昼",
      duskLabel: "暮色",
      bossAlive: "秘法古龙已苏醒",
      bossRespawning: "古龙复活倒计时",
      levelShort: "级",
      goldLabel: "金币",
      respawnIn: (seconds) => `${Math.ceil(seconds)} 秒后复活`,
      recallChanneling: (seconds) => `圣殿回城引导中 ${seconds} 秒`,
      towerProtected: "外塔健在，防御塔获得高额减伤",
      audioButton: "音效",
      audioMutedButton: "已静音",
      audioPopoverTitle: "声场混音",
      audioSfxLabel: "战斗音效",
      audioBgmLabel: "战场配乐",
      audioVoiceLabel: "战场播报",
      audioOnLabel: "开",
      audioOffLabel: "关",
    },
    shop: {
      title: "圣符装备库",
      goldBalance: "当前金币",
      buy: "购买",
      craft: "合成",
      sell: "出售",
      sellRefundHint: "出售返还 65% 金币",
      undoPurchase: "撤回购买",
      owned: "已拥有",
      recommended: "推荐出装",
      components: "合成配件",
      buildsInto: "可合成为",
      activeSkillBadge: "主动技能",
      passiveStatsBadge: "被动属性",
      bootsLimitHint: "每位英雄仅可装备一双战靴",
      inventoryTitle: "当前行囊",
      wardsSection: "晶灯补给",
      emptySlot: "空槽位",
      insufficientGold: "金币不足",
      inventoryFull: "装备栏已满",
      purchasedToast: (itemName) => `已购入 ${itemName}`,
      soldToast: (itemName, gold) => `已出售 ${itemName}，返还 ${gold} 金币`,
      undoneToast: "已撤回上一笔购买并全额退还金币",
    },
    growth: {
      title: "技能成长与天赋",
      skillPoints: "可用技能点",
      trainingPoints: "可用修炼点",
      learnSkill: "升级技能",
      trainStats: "属性修炼",
      passiveTag: "被动",
      activeTag: "主动",
      ultimateTag: "终极技能",
      rankLabel: (rank, maxRank) => `等级 ${rank}/${maxRank}`,
      cooldownLabel: (sec) => `冷却 ${sec} 秒`,
      manaCostLabel: (mana) => `耗蓝 ${mana}`,
      rangeLabel: (range) => `射程 ${range}`,
      buildSectionTitle: "流派专精",
      buildActiveBadge: "已激活",
      buildLockedBadge: "选择此流派",
      talentsSectionTitle: "四阶天赋选择",
      talentUnlockAt: (level) => `${level} 级解锁`,
      talentChosenBadge: "已习得",
      talentReadyBadge: "可选择",
    },
    scoreboard: {
      title: "实时战绩表",
      heroColumn: "英雄",
      levelColumn: "等级",
      kdaColumn: "击杀/阵亡/助攻",
      csColumn: "补刀/反补",
      goldColumn: "经济",
      itemsColumn: "装备",
      towersLabel: "防御塔",
      killsLabel: "总击杀",
      matchTimeLabel: "对局时长",
      closeButton: "关闭",
    },
    announcements: {
      matchStart: "圣符峡谷大门开启，全军出击！",
      firstBlood: (killer, victim) => `第一滴血！${killer} 击败了 ${victim}`,
      heroSlain: (killer, victim) => `${killer} 击败了 ${victim}`,
      shutdown: (killer, victim, gold) => `终结连杀！${killer} 终结了 ${victim}（+${gold} 金币）`,
      streakMulti: (killer, streak) => `${killer} 已达成 ${streak} 连杀，势不可挡！`,
      towerDestroyed: (teamName) => `${teamName} 摧毁了一座敌方防御塔！`,
      coreUnderAttack: (teamName) => `${teamName} 的圣符核心正在遭受攻击！`,
      bossAwakened: "秘法古龙已在北河秘巢苏醒！",
      bossSlain: (teamName) => `${teamName} 击杀了秘法古龙，获得全队攻城强化与不朽护符！`,
      runeSpawned: "河道圣符祭坛刷新了新的魔力符文！",
      runePickedUp: (heroName, runeName) => `${heroName} 拾取了 ${runeName}`,
      buybackUsed: (heroName) => `${heroName} 消耗金币圣光买活重返战场！`,
      rebirthTriggered: (heroName) => `${heroName} 的古龙不朽护符生效，浴火重生！`,
    },
    result: {
      victoryTitle: "圣殿凯旋",
      defeatTitle: "惜败退守",
      victorySubtitle: "敌方圣符核心已然崩碎，荣耀归于秩序圣殿！",
      defeatSubtitle: "我方圣符核心失守，整顿旗鼓再战峡谷！",
      matchDuration: "对局用时",
      finalScore: "最终比分",
      playerStats: "个人战绩",
      mvpBadge: "本场最佳",
      playAgain: "再来一局",
      backToLobby: "返回选人",
    },
    pause: {
      title: "对局暂停",
      subtitle: "峡谷时间已静止，随时可以重返战斗。",
      resume: "继续战斗",
      restart: "重新开局",
      backToLobby: "返回大厅",
      targetPriorityLabel: "锁敌优先级",
      smartCastLabel: "快捷施法",
    },
    guide: {
      title: "圣符峡谷操作与战术指引",
      desktopControlsTitle: "键鼠操作",
      desktopMove: "左手虚拟摇杆或键盘 WASD / 方向键自由走位与拉扯",
      desktopAttack: "右侧主普攻键（空格 / J）优先锁定敌方英雄，Z 补兵、X 推塔，也可直接点中敌方单位手动锁敌",
      desktopSkills: "右侧技能轮盘或键盘 1/2/3/4（Q/E/R）施放技能，拖至取消区或按 Esc 取消瞄准",
      desktopUtilities: "辅助键使用圣殿回城（B）、圣光愈合（U）、奥术闪现（F）与双视野晶灯（V / N）",
      desktopItems: "数字键 5 / 6 或点击主动圣物槽触发装备主动技能",
      desktopCamera: "C / Home 键镜头归中，滚轮缩放视野，拖曳小地图查看全局",
      desktopPanels: "随时呼出装备库（P）、天赋面板（T）与实时战绩表（Tab）",
      mobileControlsTitle: "触屏操作",
      mobileMove: "左下虚拟摇杆精准控制英雄走位与拉扯（点击空地不会误触移动）",
      mobileCast: "按住右侧技能轮盘拖动瞄准方向，拖至取消区松手即可中断施法",
      mobileTargetLock: "右下主普攻键优先锁定敌方英雄，旁侧设有补兵、推塔专用快捷键",
      tacticsTitle: "核心战术要点",
      tacticHighGround: "高地压制：低地远程攻击高地目标有 23% 失手率，善用视野压制",
      tacticTowers: "防御塔护盾：外塔存活时内塔与核心受保护，需随己方兵线推进破塔",
      tacticBoss: "秘法古龙：击杀古龙可为全队提供强力攻城增益，并赋予击杀者一次重生机会",
      tacticWards: "晶灯控图：守望晶灯提供大范围视野，真视晶灯可反隐并排查敌方晶灯",
      closeButton: "我明白了",
    },
  },

  en: {
    meta: {
      docTitle: "Runespire Vale",
      title: "Runespire Vale",
      subtitle: "Epic High-Fantasy 5v5 Arcane Arena",
      tagline: "15 Legendary Champions · 30 Arcane Builds · 50 Relics & Artifacts",
      stageAria: "Runespire Vale battle stage",
      canvasAria: "Runespire Vale 3D battlefield",
    },
    factions: {
      azure: "Order Spire",
      vermilion: "Crimson Citadel",
      neutral: "Neutral",
    },
    roles: {
      all: "All Roles",
      warrior: "Warrior",
      assassin: "Assassin",
      mage: "Mage",
      marksman: "Marksman",
      tank: "Tank",
      support: "Support",
    },
    lanes: {
      top: "Top Lane",
      mid: "Mid Lane",
      bot: "Bot Lane",
    },
    itemCategories: {
      all: "All Items",
      attack: "Weapons",
      magic: "Arcane",
      defense: "Armor",
      mobility: "Boots & Speed",
      sustain: "Relics & Sustain",
      wards: "Vision Wards",
    },
    targetLockModes: {
      auto: "Auto Target",
      hero: "Lock Hero",
      minion: "Last-Hit Minion",
      tower: "Siege Tower",
    },
    targetPriorities: {
      nearest: "Nearest Enemy",
      lowest_hp: "Lowest HP",
      lowest_pct: "Lowest HP %",
    },
    lobby: {
      startMatch: "Enter the Vale",
      randomHero: "Random Hero",
      selectHero: "Choose Your Champion",
      selectLane: "Starting Lane",
      selectBuild: "Specialization Build",
      matchPace: "Match Pace",
      aiDifficulty: "AI Difficulty",
      mirrorMatch: "Mirror Match",
      autoPlay: "Auto-Pilot",
      autoLearn: "Auto-Level Skills",
      heroStats: "Base Attributes",
      heroSkills: "Abilities",
      heroBuilds: "Dual Build Paths",
      heroTalents: "4-Tier Talent Tree",
      statHp: "Health",
      statMp: "Mana",
      statAttack: "Attack",
      statArmor: "Armor",
      statRange: "Range",
      statSpeed: "Move Speed",
      buildBadge: "Build",
      meleeTag: "Melee",
      rangedTag: "Ranged",
    },
    hud: {
      attackBasic: "Attack",
      lockHero: "Hero",
      lastHitMinion: "Creep",
      siegeTower: "Tower",
      marchLane: "Push",
      holdPosition: "Hold",
      recall: "Recall",
      heal: "Heal",
      flash: "Flash",
      observerWard: "Observer",
      sentryWard: "Sentry",
      cancelCastZone: "Drag Here to Cancel Cast",
      releaseToCast: "Release to Cast",
      dragToCancel: "Drag to Cancel",
      outOfRange: "Out of Range",
      silencedWarning: "Silenced — Cannot Cast",
      insufficientMana: "Not Enough Mana",
      onCooldown: "On Cooldown",
      shopButton: "Armory",
      growthButton: "Talents",
      scoreboardButton: "Scoreboard",
      guideButton: "Guide",
      pauseButton: "Pause",
      recenterCamera: "Center Camera",
      buybackButton: "Buyback",
      buybackReady: "Buyback Ready",
      buybackCooldown: "Buyback on Cooldown",
      autoPlayOn: "Auto-Pilot: ON",
      autoPlayOff: "Auto-Pilot: OFF",
      daytimeLabel: "Daylight",
      duskLabel: "Twilight",
      bossAlive: "Elder Wyrm Awakened",
      bossRespawning: "Elder Wyrm Respawn",
      levelShort: "Lv.",
      goldLabel: "Gold",
      respawnIn: (seconds) => `Respawning in ${Math.ceil(seconds)}s`,
      recallChanneling: (seconds) => `Channeling Recall (${seconds}s)`,
      towerProtected: "Backdoor protection active while outer spire stands",
      audioButton: "Audio",
      audioMutedButton: "Muted",
      audioPopoverTitle: "Audio Mixer",
      audioSfxLabel: "Combat SFX",
      audioBgmLabel: "Arena Music",
      audioVoiceLabel: "Announcer",
      audioOnLabel: "ON",
      audioOffLabel: "OFF",
    },
    shop: {
      title: "Runespire Armory",
      goldBalance: "Gold",
      buy: "Buy",
      craft: "Craft",
      sell: "Sell",
      sellRefundHint: "Sells for 65% gold value",
      undoPurchase: "Undo",
      owned: "Owned",
      recommended: "Recommended",
      components: "Recipe Components",
      buildsInto: "Upgrades Into",
      activeSkillBadge: "Active",
      passiveStatsBadge: "Passive",
      bootsLimitHint: "Limit one pair of boots per champion",
      inventoryTitle: "Inventory",
      wardsSection: "Vision Wards",
      emptySlot: "Empty",
      insufficientGold: "Not enough gold",
      inventoryFull: "Inventory is full",
      purchasedToast: (itemName) => `Purchased ${itemName}`,
      soldToast: (itemName, gold) => `Sold ${itemName} for ${gold}g`,
      undoneToast: "Last purchase undone for full refund",
    },
    growth: {
      title: "Abilities & Talents",
      skillPoints: "Skill Points",
      trainingPoints: "Training Points",
      learnSkill: "Upgrade",
      trainStats: "Train Stats",
      passiveTag: "Passive",
      activeTag: "Active",
      ultimateTag: "Ultimate",
      rankLabel: (rank, maxRank) => `Rank ${rank}/${maxRank}`,
      cooldownLabel: (sec) => `CD ${sec}s`,
      manaCostLabel: (mana) => `Mana ${mana}`,
      rangeLabel: (range) => `Range ${range}`,
      buildSectionTitle: "Build Specialization",
      buildActiveBadge: "Active",
      buildLockedBadge: "Select Build",
      talentsSectionTitle: "Talent Tiers",
      talentUnlockAt: (level) => `Unlocks at Lv.${level}`,
      talentChosenBadge: "Chosen",
      talentReadyBadge: "Available",
    },
    scoreboard: {
      title: "Battle Scoreboard",
      heroColumn: "Champion",
      levelColumn: "Lv",
      kdaColumn: "K / D / A",
      csColumn: "CS / DN",
      goldColumn: "Gold",
      itemsColumn: "Items",
      towersLabel: "Towers",
      killsLabel: "Kills",
      matchTimeLabel: "Time",
      closeButton: "Close",
    },
    announcements: {
      matchStart: "The gates of Runespire Vale open — march to battle!",
      firstBlood: (killer, victim) => `First Blood! ${killer} has slain ${victim}`,
      heroSlain: (killer, victim) => `${killer} has slain ${victim}`,
      shutdown: (killer, victim, gold) => `Shutdown! ${killer} ended ${victim}'s spree (+${gold}g)`,
      streakMulti: (killer, streak) => `${killer} is unstoppable on a ${streak}-kill streak!`,
      towerDestroyed: (teamName) => `${teamName} destroyed an enemy spire tower!`,
      coreUnderAttack: (teamName) => `${teamName}'s Runespire Core is under attack!`,
      bossAwakened: "The Arcane Elder Wyrm has awakened in the northern sanctum!",
      bossSlain: (teamName) => `${teamName} slew the Arcane Elder Wyrm, claiming siege power and rebirth!`,
      runeSpawned: "New arcane runes have manifested on the river shrines!",
      runePickedUp: (heroName, runeName) => `${heroName} claimed the ${runeName}`,
      buybackUsed: (heroName) => `${heroName} bought back into the fray!`,
      rebirthTriggered: (heroName) => `${heroName} rises anew through the Wyrm's Aegis!`,
    },
    result: {
      victoryTitle: "Victory",
      defeatTitle: "Defeat",
      victorySubtitle: "The enemy Runespire Core lies shattered — glory to Order Spire!",
      defeatSubtitle: "Our Runespire Core has fallen — rally and fight again!",
      matchDuration: "Duration",
      finalScore: "Final Score",
      playerStats: "Your Performance",
      mvpBadge: "MVP",
      playAgain: "Play Again",
      backToLobby: "Champion Select",
    },
    pause: {
      title: "Match Paused",
      subtitle: "Time stands still across the Vale. Resume whenever ready.",
      resume: "Resume Battle",
      restart: "Restart Match",
      backToLobby: "Return to Lobby",
      targetPriorityLabel: "Target Priority",
      smartCastLabel: "Quick Cast",
    },
    guide: {
      title: "Runespire Vale Controls & Tactics",
      desktopControlsTitle: "Keyboard & Mouse",
      desktopMove: "Move with the left virtual joystick or WASD / Arrow keys",
      desktopAttack: "Main Attack (Space / J) prioritizes enemy heroes; Z for Creep, X for Tower, or click an enemy to lock on",
      desktopSkills: "Cast with the right skill wheel or keys 1–4 (Q/E/R); drag to Cancel Zone or press Esc to abort",
      desktopUtilities: "B to Recall, U to Heal, F to Flash, V / N for Observer & Sentry Wards",
      desktopItems: "Keys 5 / 6 or tap active relic slots to trigger item abilities",
      desktopCamera: "C / Home centers camera, scroll zooms, drag minimap to scout",
      desktopPanels: "Open Armory (P), Talents (T), and Scoreboard (Tab) anytime",
      mobileControlsTitle: "Touch Controls",
      mobileMove: "Use the left thumbstick for smooth movement and kiting (tapping empty ground never mis-moves)",
      mobileCast: "Press and drag right skill wheel buttons to aim; slide into Cancel Zone to abort",
      mobileTargetLock: "Main Attack prioritizes enemy heroes; use dedicated Creep and Tower buttons beside it",
      tacticsTitle: "Battlefield Tactics",
      tacticHighGround: "High-Ground Advantage: Ranged attacks uphill suffer a 23% miss chance",
      tacticTowers: "Spire Protection: Escort lane minions to strip tower backdoor armor",
      tacticBoss: "Arcane Elder Wyrm: Slaying the Wyrm grants team-wide siege fury and a Rebirth Aegis",
      tacticWards: "Vision Control: Observer Wards illuminate fog; Sentry Wards reveal stealth and enemy wards",
      closeButton: "Got It",
    },
  },
};

export function getUiStrings(locale: Locale): UiStrings {
  return UI_STRINGS[locale];
}
