/**
 * Runespire Vale (圣符峡谷) — Universal Utilities, Vision Wards & Col-4 Skill Atlas Slots
 *
 * Maps all 5 universal battle utilities (recall, heal, flash, ward_obs, ward_sentry)
 * and 10 tactical combat/HUD action icons onto Column 4 (slot = 4, 9, 14, 19, 24)
 * across the 3 skill atlases (skills-0, skills-1, skills-2) — 15 slots total, zero overlap.
 */

import type {
  UtilityAtlasEntry,
  UtilityDef,
  UtilityKind,
  WardDef,
} from "../types.ts";

export const WARDS: readonly [WardDef, WardDef] = [
  {
    kind: "ward_obs",
    index: 0,
    nameZh: "守望晶灯",
    nameEn: "Observer Ward",
    hotkey: "Z",
    cost: 65,
    maxCarry: 3,
    sightRadius: 12,
    trueSightRadius: 0,
    lifetimeSec: 100,
    placeRange: 9,
    hitsToDestroy: 3,
    killBountyGold: 112,
    color: "#F2CF7E",
    descZh: "提供 12 范围昼夜视野，可侦察高地动向，树林会遮挡视线。",
    descEn: "Grants 12-unit day and night vision; reveals high ground unless blocked by trees.",
  },
  {
    kind: "ward_sentry",
    index: 1,
    nameZh: "真视晶灯",
    nameEn: "Sentry Ward",
    hotkey: "X",
    cost: 90,
    maxCarry: 3,
    sightRadius: 5,
    trueSightRadius: 10,
    lifetimeSec: 80,
    placeRange: 9,
    hitsToDestroy: 3,
    killBountyGold: 112,
    color: "#6EC6FF",
    descZh: "揭露 10 范围内的隐身单位与敌方晶灯，普攻 3 次可摧毁敌灯。",
    descEn: "Reveals stealthed units and enemy wards within 10 units; wards break in 3 hits.",
  },
];

export const UTILITIES: readonly UtilityDef[] = [
  {
    kind: "recall",
    nameZh: "圣殿回城",
    nameEn: "Recall",
    descZh: "引导 3 秒返回己方泉水恢复状态，受到伤害或施法会中断。",
    descEn: "Channel for 3s to teleport back to your fountain; interrupted by damage or casting.",
    hotkey: "B",
    castKind: "self_instant",
    targetFilter: "none",
    cooldownSec: 4,
    channelSec: 3,
    range: 0,
    radius: 1.5,
    costGold: 0,
    maxCharges: 1,
    atlas: 0,
    atlasSlot: 4, // skills-0 row 0, col 4
  },
  {
    kind: "heal",
    nameZh: "圣光愈合",
    nameEn: "Heal",
    descZh: "立即回复自身及身旁一名低血友军 15% 最大生命，并短暂提速 2 秒。",
    descEn: "Instantly restores 15% max HP to yourself and one nearby injured ally, granting 2s haste.",
    hotkey: "D",
    castKind: "self_instant",
    targetFilter: "ally",
    cooldownSec: 45,
    channelSec: 0,
    range: 0,
    radius: 6.5,
    costGold: 0,
    maxCharges: 1,
    atlas: 0,
    atlasSlot: 9, // skills-0 row 1, col 4
  },
  {
    kind: "flash",
    nameZh: "奥术闪现",
    nameEn: "Flash",
    descZh: "向指向方向瞬间跨越短距离障碍与地形，最大距离 7.5。",
    descEn: "Instantly blink toward the target direction across obstacles up to 7.5 units.",
    hotkey: "F",
    castKind: "dash_jump",
    targetFilter: "none",
    cooldownSec: 60,
    channelSec: 0,
    range: 7.5,
    radius: 0.9,
    costGold: 0,
    maxCharges: 1,
    atlas: 0,
    atlasSlot: 14, // skills-0 row 2, col 4
  },
  {
    kind: "ward_obs",
    nameZh: "守望晶灯",
    nameEn: "Observer Ward",
    descZh: "在指定位置放置守望晶灯，提供 12 范围视野，持续 100 秒。",
    descEn: "Place an Observer Ward at the target point for 12-unit vision lasting 100s.",
    hotkey: "Z",
    castKind: "circle_aoe",
    targetFilter: "none",
    cooldownSec: 1.5,
    channelSec: 0,
    range: 9,
    radius: 0.46,
    costGold: 65,
    maxCharges: 3,
    atlas: 0,
    atlasSlot: 19, // skills-0 row 3, col 4
  },
  {
    kind: "ward_sentry",
    nameZh: "真视晶灯",
    nameEn: "Sentry Ward",
    descZh: "在指定位置放置真视晶灯，揭露 10 范围隐身与敌灯，持续 80 秒。",
    descEn: "Place a Sentry Ward at the target point revealing stealth and wards within 10 units for 80s.",
    hotkey: "X",
    castKind: "circle_aoe",
    targetFilter: "none",
    cooldownSec: 1.5,
    channelSec: 0,
    range: 9,
    radius: 0.46,
    costGold: 90,
    maxCharges: 3,
    atlas: 0,
    atlasSlot: 24, // skills-0 row 4, col 4
  },
];

export const UTILITIES_BY_KIND: Readonly<Record<UtilityKind, UtilityDef>> = {
  recall: UTILITIES[0]!,
  heal: UTILITIES[1]!,
  flash: UTILITIES[2]!,
  ward_obs: UTILITIES[3]!,
  ward_sentry: UTILITIES[4]!,
};

/**
 * Full 15-slot mapping for Column 4 across skills-0, skills-1, and skills-2.
 * Each atlas is a 5x5 grid: columns 0..3 hold 5 heroes' Q/W/E/R skills;
 * column 4 (slots 4, 9, 14, 19, 24) holds universal utility & combat HUD icons.
 */
export const UTILITY_ATLAS_SLOTS: readonly UtilityAtlasEntry[] = [
  // skills-0 col 4: 5 core utilities
  {
    id: "recall",
    nameZh: "圣殿回城",
    nameEn: "Recall",
    atlas: 0,
    atlasSlot: 4,
    visualPromptEn: "glowing sapphire arcane teleportation rune circle rising in golden light beams on dark slate",
  },
  {
    id: "heal",
    nameZh: "圣光愈合",
    nameEn: "Heal",
    atlas: 0,
    atlasSlot: 9,
    visualPromptEn: "radiant golden-emerald holy cross halo pouring warm divine healing sparkles",
  },
  {
    id: "flash",
    nameZh: "奥术闪现",
    nameEn: "Flash",
    atlas: 0,
    atlasSlot: 14,
    visualPromptEn: "swift hooded arcane silhouette blinking forward in a dazzling golden-blue burst streak",
  },
  {
    id: "ward_obs",
    nameZh: "守望晶灯",
    nameEn: "Observer Ward",
    atlas: 0,
    atlasSlot: 19,
    visualPromptEn: "forged-gold medieval crystal ward totem glowing with a bright amber watchful eye",
  },
  {
    id: "ward_sentry",
    nameZh: "真视晶灯",
    nameEn: "Sentry Ward",
    atlas: 0,
    atlasSlot: 24,
    visualPromptEn: "sapphire-blue arcane truesight crystal totem projecting a piercing azure revelation beam",
  },

  // skills-1 col 4: 5 basic attack & target-lock control icons (mobile/MOBA wheel)
  {
    id: "attack_auto",
    nameZh: "普攻",
    nameEn: "Basic Attack",
    atlas: 1,
    atlasSlot: 4,
    visualPromptEn: "crossed medieval knights broadswords with bright forged-gold steel slash arc",
  },
  {
    id: "attack_hero",
    nameZh: "锁敌英雄",
    nameEn: "Lock Hero",
    atlas: 1,
    atlasSlot: 9,
    visualPromptEn: "crimson and forged-gold runic crosshair locking onto a knight helmet visor",
  },
  {
    id: "attack_minion",
    nameZh: "补兵",
    nameEn: "Last-Hit Minion",
    atlas: 1,
    atlasSlot: 14,
    visualPromptEn: "sharp steel shortsword striking a golden coin and footman shield emblem for last-hitting",
  },
  {
    id: "attack_tower",
    nameZh: "推塔",
    nameEn: "Siege Tower",
    atlas: 1,
    atlasSlot: 19,
    visualPromptEn: "blazing siege hammer impact cracking a medieval stone fortress spire tower",
  },
  {
    id: "march_lane",
    nameZh: "随兵推进",
    nameEn: "March Lane",
    atlas: 1,
    atlasSlot: 24,
    visualPromptEn: "royal sapphire heraldic war banner charging forward along a cobblestone avenue",
  },

  // skills-2 col 4: 5 tactical HUD & growth action icons
  {
    id: "stop_hold",
    nameZh: "停手原地",
    nameEn: "Hold Position",
    atlas: 2,
    atlasSlot: 4,
    visualPromptEn: "iron knight gauntlet raised upright inside a glowing golden stop-ward rune ring",
  },
  {
    id: "shop_open",
    nameZh: "装备库",
    nameEn: "Armory Shop",
    atlas: 2,
    atlasSlot: 9,
    visualPromptEn: "ornate medieval oak and forged-gold treasure chest overflowing with gold coins and gems",
  },
  {
    id: "growth_open",
    nameZh: "天赋树",
    nameEn: "Growth & Talents",
    atlas: 2,
    atlasSlot: 14,
    visualPromptEn: "luminous arcane constellation tree of golden star nodes rising from an open spellbook",
  },
  {
    id: "buyback",
    nameZh: "圣光买活",
    nameEn: "Buyback",
    atlas: 2,
    atlasSlot: 19,
    visualPromptEn: "radiant golden phoenix wings shattering dark chains above a pile of gold sovereigns",
  },
  {
    id: "camera_center",
    nameZh: "镜头归中",
    nameEn: "Recenter Camera",
    atlas: 2,
    atlasSlot: 24,
    visualPromptEn: "forged-brass medieval astrolabe compass ring centering on a glowing sapphire crystal",
  },
];
