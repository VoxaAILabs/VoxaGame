/**
 * Runespire Vale (圣符峡谷) — Scheme W1 Classical Western High-Fantasy Theme
 *
 * Bright, sun-drenched afternoon high-fantasy canyon:
 * Sunlit emerald highlands, weathered grey-slate runestones, golden-sandstone
 * three-lane avenues with inlaid arcane forged-gold sigils, crystal-clear
 * cerulean valley river, Order Spire (Sapphire #2B79C2 / Alabaster #EAEFF5 /
 * Forged Gold #D9A74A) vs Crimson Citadel (Ruby #C83B32 / Warm Flame #FF7A45 /
 * Dark Bronze #7A3E2A), and forged-gold parchment Diegetic UI tokens.
 */

import type { RunespireTheme } from "../types.ts";

export const RUNESPIRE_THEME: RunespireTheme = {
  id: "runespire-vale",
  nameZh: "圣符峡谷",
  nameEn: "Runespire Vale",

  palette: {
    // Sunlit emerald alpine meadows & deep woodland ridges
    highlandGrassBase: "#4C8C58",
    highlandForestDeep: "#2D5A3E",
    highlandSunlit: "#7AB86A",

    // Carved cobblestone three-lane avenues & inlaid forged-gold runestones
    cobbleRoadPrimary: "#D4BE92",
    cobbleRoadEdge: "#B49B6E",
    runeStoneInlay: "#E8E2D4",

    // Crystal cerulean valley river bisecting the canyon
    valeRiverDeep: "#1F5685",
    valeRiverShallow: "#3E92CC",
    valeRiverFoam: "#D6F0FF",

    // Factions: Order Spire (秩序圣殿) vs Crimson Citadel (烈焰军团)
    azurePrimary: "#2B79C2",
    azureGlow: "#6EC6FF",
    azureBanner: "#1F5A96",
    vermilionPrimary: "#C83B32",
    vermilionGlow: "#FF7A45",
    vermilionBanner: "#9A2922",

    // Forged gold metalwork, obsidian slate shadows, crisp sky haze
    forgedGold: "#D9A74A",
    gildedWarm: "#F2CF7E",
    obsidianSlate: "#1A2130",
    inkOutline: "#121722",
    valeMist: "#CFE3F5",

    // Semantic feedback accents
    cancelDangerRed: "#E5484D",
    allyHealEmerald: "#4CD98B",
    neutralAmber: "#E5B24C",
  },

  lighting: {
    // Bright crisp afternoon western-fantasy sunlight — luminous silhouette readability
    sunColor: "#FFF3D8",
    sunIntensity: 2.45,
    sunDirection: { x: 0.54, y: 0.77, z: 0.34 },
    skyHemisphereColor: "#B8DCF5",
    groundHemisphereColor: "#8EA66B",
    hemisphereIntensity: 1.08,
    fillLightColor: "#92C5F2",
    fillLightIntensity: 0.52,
    fillLightDirection: { x: -0.6, y: 0.46, z: -0.64 },
    fogColor: "#C8DFF0",
    fogNear: 60,
    fogFar: 142,
    // Luminous royal-blue twilight dusk cycle
    duskAmbientTint: "#5E79A8",
    duskSunScale: 0.6,
    duskFogColor: "#506992",
    exposure: 1.12,
    shadowBias: -0.00045,
    shadowMapSize: 2048,
  },

  terrain: {
    riverBedColor: "#1B466E",
    bankTerraceColor: "#468352",
    highGroundColor: "#5E9B63",
    lanePavingColor: "#D4BE92",
    laneInlayColor: "#E8E2D4",
    mossAccentColor: "#6EA968",
    cliffRockColor: "#536073",
    cliffSlateTint: "#6E7F94",
    waterSurfaceTint: "#3589C4",
    waterCausticColor: "#A6E2FF",
    waterOpacity: 0.84,
    oakCanopyPrimary: "#356F46",
    oakCanopyHighlight: "#67A95E",
    oakBarkColor: "#5A4232",
    pineNeedleColor: "#2C5944",
    runeStoneColor: "#7F8D9E",
  },

  structures: {
    // Alabaster stone spires with forged-gold trim & Order sapphire / Crimson ruby crystal cores
    alabasterBody: "#EAEFF5",
    stoneShadow: "#B8C3D1",
    forgedGoldTrim: "#D9A74A",
    darkBronzeTrim: "#7A3E2A",
    spireCrestAzure: "#2B79C2",
    spireCrestVermilion: "#C83B32",
    crystalCoreAzure: "#6EC6FF",
    crystalCoreVermilion: "#FF7A45",
    plinthGranite: "#7A8596",
    brazierWarmGlow: "#FFB85C",
  },

  vfx: {
    // Arcane sapphire aim arrows, forged-gold rings, emerald heals, crimson cancel zone
    aimRangeRing: "#6EC6FF",
    aimArrowFill: "#2B79C2",
    aimArrowStroke: "#D9A74A",
    aimAoeFill: "#4BA8EB",
    aimAoeStroke: "#D9A74A",
    aimAllyFill: "#4CD98B",
    aimAllyStroke: "#D6FBE6",
    aimEnemyTarget: "#F2C04E",
    aimCancelFill: "#E5484D",
    aimCancelStroke: "#FFB3B6",
    slashSteelCore: "#1A2130",
    slashGoldEdge: "#F2CF7E",
    shieldArcaneRim: "#85D6FF",
    healEmeraldMist: "#63E6A0",
    stunGoldRing: "#F5CF5B",
    silenceVioletRing: "#9A8CFF",
    rootVineEmerald: "#52BD6F",
    critGoldSpark: "#FFE173",
    bossSlamTelegraph: "#E5484D",
  },

  ui: {
    // Forged-gold & parchment-vellum Diegetic HUD with obsidian slate contrast anchors
    surfaceParchment: "rgba(244, 238, 224, 0.93)",
    surfaceVellum: "rgba(250, 246, 236, 0.97)",
    surfaceObsidianGlass: "rgba(20, 27, 40, 0.88)",
    borderForgedGold: "#D9A74A",
    borderSapphire: "#3A88CF",
    crestCrimson: "#C83B32",
    textInkPrimary: "#1A2130",
    textInkMuted: "#4B586E",
    textVellumLight: "#F5F1E6",
    shadowObsidian: "rgba(15, 21, 34, 0.28)",
    hpBarAzure: "#2B79C2",
    hpBarVermilion: "#C83B32",
    hpBarNeutral: "#D9A74A",
    mpBarArcane: "#3C9CE8",
    shieldBarGold: "#F2CF7E",
    xpBarAmber: "#E5B24C",
  },
};

/**
 * Generates CSS custom properties for Wave 1C Forged-Gold & Parchment Diegetic HUD styling.
 */
export function buildThemeCssVariables(theme: RunespireTheme = RUNESPIRE_THEME): Record<string, string> {
  return {
    "--rs-highland-base": theme.palette.highlandGrassBase,
    "--rs-highland-deep": theme.palette.highlandForestDeep,
    "--rs-highland-hi": theme.palette.highlandSunlit,
    "--rs-road-cobble": theme.palette.cobbleRoadPrimary,
    "--rs-runestone": theme.palette.runeStoneInlay,
    "--rs-river-blue": theme.palette.valeRiverShallow,
    "--rs-order": theme.palette.azurePrimary,
    "--rs-order-glow": theme.palette.azureGlow,
    "--rs-crimson": theme.palette.vermilionPrimary,
    "--rs-crimson-glow": theme.palette.vermilionGlow,
    "--rs-gold": theme.palette.forgedGold,
    "--rs-obsidian": theme.palette.obsidianSlate,
    "--rs-cancel-red": theme.palette.cancelDangerRed,
    "--rs-ui-parchment": theme.ui.surfaceParchment,
    "--rs-ui-vellum": theme.ui.surfaceVellum,
    "--rs-ui-obsidian-glass": theme.ui.surfaceObsidianGlass,
    "--rs-ui-border-gold": theme.ui.borderForgedGold,
    "--rs-ui-border-sapphire": theme.ui.borderSapphire,
    "--rs-ui-crest-crimson": theme.ui.crestCrimson,
    "--rs-ui-text": theme.ui.textInkPrimary,
    "--rs-ui-muted": theme.ui.textInkMuted,
    "--rs-ui-light": theme.ui.textVellumLight,
    "--rs-ui-shadow": theme.ui.shadowObsidian,
    "--rs-hp-order": theme.ui.hpBarAzure,
    "--rs-hp-crimson": theme.ui.hpBarVermilion,
    "--rs-hp-neutral": theme.ui.hpBarNeutral,
    "--rs-mp-arcane": theme.ui.mpBarArcane,
    "--rs-shield-gold": theme.ui.shieldBarGold,
    "--rs-xp-amber": theme.ui.xpBarAmber,
  };
}
