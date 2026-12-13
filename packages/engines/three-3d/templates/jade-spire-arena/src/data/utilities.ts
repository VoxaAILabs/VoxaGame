/**
 * Jade Spire Arena (青阙演武) — Universal Utilities, Wards & Col-4 Skill Atlas Slots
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
    nameZh: "侦察符灯",
    nameEn: "Scout Talisman Lantern",
    hotkey: "Z",
    cost: 65,
    maxCarry: 3,
    sightRadius: 12,
    trueSightRadius: 0,
    lifetimeSec: 100,
    placeRange: 9,
    hitsToDestroy: 3,
    killBountyGold: 112,
    color: "#F0CD78",
    descZh: "提供 12 范围昼夜视野，可窥探高地，树林会遮挡视线。",
  },
  {
    kind: "ward_sentry",
    index: 1,
    nameZh: "破妄真灯",
    nameEn: "Truth-Sight Lantern",
    hotkey: "X",
    cost: 90,
    maxCarry: 3,
    sightRadius: 5,
    trueSightRadius: 10,
    lifetimeSec: 80,
    placeRange: 9,
    hitsToDestroy: 3,
    killBountyGold: 112,
    color: "#76D8F5",
    descZh: "揭露 10 范围内的隐身单位与敌方符灯，普攻 3 次可排灯。",
  },
];

export const UTILITIES: readonly UtilityDef[] = [
  {
    kind: "recall",
    nameZh: "归墟回城",
    nameEn: "Jade Recall",
    descZh: "引导 3 秒返回己方泉水恢复状态，受到伤害或施法会中断。",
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
    nameZh: "灵愈甘霖",
    nameEn: "Spirit Mend",
    descZh: "立即回复自身及身旁一名低血友军 15% 最大生命，并短暂提速 2 秒。",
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
    nameZh: "缩地闪现",
    nameEn: "Jade Flash",
    descZh: "向指向方向瞬间跨越短距离障碍与地形，最大距离 7.5。",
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
    nameZh: "侦察符灯",
    nameEn: "Scout Talisman Lantern",
    descZh: "在指定位置放置侦察符灯，提供 12 范围视野，持续 100 秒。",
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
    nameZh: "破妄真灯",
    nameEn: "Truth-Sight Lantern",
    descZh: "在指定位置放置破妄真灯，揭露 10 范围隐身与敌灯，持续 80 秒。",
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
    nameZh: "归墟回城",
    nameEn: "Jade Recall",
    atlas: 0,
    atlasSlot: 4,
    visualPromptEn: "glowing celadon lotus teleport formation swirling upward with gilded rune rings on dark ink jade",
  },
  {
    id: "heal",
    nameZh: "灵愈甘霖",
    nameEn: "Spirit Mend",
    atlas: 0,
    atlasSlot: 9,
    visualPromptEn: "luminous jade-green spirit lotus droplet radiating soft golden healing mist",
  },
  {
    id: "flash",
    nameZh: "缩地闪现",
    nameEn: "Jade Flash",
    atlas: 0,
    atlasSlot: 14,
    visualPromptEn: "swift golden-cyan crane silhouette dashing through a shimmering space-fold streak",
  },
  {
    id: "ward_obs",
    nameZh: "侦察符灯",
    nameEn: "Scout Lantern",
    atlas: 0,
    atlasSlot: 19,
    visualPromptEn: "warm gilded porcelain palace lantern glowing with amber vision eye sigil",
  },
  {
    id: "ward_sentry",
    nameZh: "破妄真灯",
    nameEn: "Truth Lantern",
    atlas: 0,
    atlasSlot: 24,
    visualPromptEn: "celadon-blue crystal truesight lantern revealing hidden mist with piercing azure eye beam",
  },

  // skills-1 col 4: 5 basic attack & target-lock control icons (mobile/MOBA wheel)
  {
    id: "attack_auto",
    nameZh: "普攻",
    nameEn: "Basic Attack",
    atlas: 1,
    atlasSlot: 4,
    visualPromptEn: "crossed gilded celadon jade jian swords with bright gold ink-brush slash arc",
  },
  {
    id: "attack_hero",
    nameZh: "锁敌英雄",
    nameEn: "Lock Hero",
    atlas: 1,
    atlasSlot: 9,
    visualPromptEn: "cinnabar-red and gold calligraphic reticle locking onto a warrior helmet crest",
  },
  {
    id: "attack_minion",
    nameZh: "补兵",
    nameEn: "Last-Hit Minion",
    atlas: 1,
    atlasSlot: 14,
    visualPromptEn: "precise jade dagger slicing a coin and straw-soldier crest for clean last-hit farming",
  },
  {
    id: "attack_tower",
    nameZh: "推塔",
    nameEn: "Siege Tower",
    atlas: 1,
    atlasSlot: 19,
    visualPromptEn: "gilded battering shockwave striking a white porcelain pagoda spire",
  },
  {
    id: "march_lane",
    nameZh: "随兵推进",
    nameEn: "March Lane",
    atlas: 1,
    atlasSlot: 24,
    visualPromptEn: "celadon war pennant pointing forward along a golden mountain causeway",
  },

  // skills-2 col 4: 5 tactical HUD & growth action icons
  {
    id: "stop_hold",
    nameZh: "定身停手",
    nameEn: "Hold Position",
    atlas: 2,
    atlasSlot: 4,
    visualPromptEn: "upright carved jade palm seal radiating a calm concentric stop ripple",
  },
  {
    id: "shop_open",
    nameZh: "百宝阁",
    nameEn: "Armory Shop",
    atlas: 2,
    atlasSlot: 9,
    visualPromptEn: "ornate gilded celadon treasure pavilion coffer overflowing with jade ingots",
  },
  {
    id: "growth_open",
    nameZh: "修为天赋",
    nameEn: "Growth & Talents",
    atlas: 2,
    atlasSlot: 14,
    visualPromptEn: "glowing celadon lotus tree of meridians with gilded star nodes ascending",
  },
  {
    id: "buyback",
    nameZh: "金丹返魂",
    nameEn: "Elixir Buyback",
    atlas: 2,
    atlasSlot: 19,
    visualPromptEn: "radiant golden phoenix elixir pill breaking rebirth chains with vermilion sparks",
  },
  {
    id: "camera_center",
    nameZh: "镜头归中",
    nameEn: "Recenter Camera",
    atlas: 2,
    atlasSlot: 24,
    visualPromptEn: "brass celestial astrolabe compass ring centering on a glowing celadon jade bead",
  },
];
