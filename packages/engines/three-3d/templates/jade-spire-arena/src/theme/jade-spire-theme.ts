/**
 * Jade Spire Arena (青阙演武) — Direction A Visual Theme
 *
 * "青绿云阙 · 新中式岩彩青瓷峡谷"
 * Mineral-pigment blue-green mountains, warm golden-sandstone three lanes
 * with inlaid white porcelain patterns, shallow jade creek, celadon-turquoise
 * Azure Cloud (青霄宗) vs cinnabar Vermilion Sun (朱明阁), warm golden daylight.
 */

import type { JadeSpireTheme } from "../types.ts";

export const JADE_SPIRE_THEME: JadeSpireTheme = {
  id: "jade-spire-arena",
  nameZh: "青阙演武",
  nameEn: "Jade Spire Arena",

  palette: {
    // Mineral-pigment (石青/石绿) mountain terraces
    mineralMountainBase: "#3B8A75",
    mineralMountainDeep: "#2E6F5E",
    mineralMountainHighlight: "#5FA783",

    // Warm golden sandstone three-lane avenues + porcelain inlay
    sandstoneRoadPrimary: "#D9B87A",
    sandstoneRoadEdge: "#C8A464",
    porcelainInlay: "#F2EFE6",

    // Shallow jade creek river bisecting the valley
    jadeRiverDeep: "#2A5C6B",
    jadeRiverShallow: "#47A7B2",
    jadeRiverFoam: "#CFF3F0",

    // Factions: Azure Cloud (青霄宗) vs Vermilion Sun (朱明阁)
    azurePrimary: "#36B5B0",
    azureGlow: "#7DF2E6",
    azureBanner: "#2A8E90",
    vermilionPrimary: "#C84632",
    vermilionGlow: "#FF8666",
    vermilionBanner: "#A83625",

    // Gilded gold trims & deep ink-jade shadow anchors
    gildedGold: "#E8C468",
    gildedWarm: "#F4D98C",
    inkJadeDark: "#1B2A2B",
    inkOutline: "#162426",
    celadonMist: "#CBE7E0",

    // Semantic feedback accents
    cancelDangerRed: "#E5484D",
    allyHealJade: "#62E3A8",
    neutralAmber: "#E5B55A",
  },

  lighting: {
    // Bright warm oblique golden daylight — clean readability, zero murky gloom
    sunColor: "#FFF0D1",
    sunIntensity: 2.35,
    sunDirection: { x: 0.52, y: 0.76, z: 0.39 },
    skyHemisphereColor: "#BCE8E6",
    groundHemisphereColor: "#C9A874",
    hemisphereIntensity: 1.05,
    fillLightColor: "#8EDAD6",
    fillLightIntensity: 0.48,
    fillLightDirection: { x: -0.62, y: 0.44, z: -0.65 },
    fogColor: "#C5E3DC",
    fogNear: 58,
    fogFar: 138,
    // Gentle twilight cycle (still luminous, preserves celadon contrast)
    duskAmbientTint: "#6D97A6",
    duskSunScale: 0.62,
    duskFogColor: "#638A96",
    exposure: 1.12,
    shadowBias: -0.00045,
    shadowMapSize: 2048,
  },

  terrain: {
    riverBedColor: "#245462",
    bankTerraceColor: "#3E8B74",
    highGroundColor: "#50987D",
    lanePavingColor: "#D9B87A",
    laneInlayColor: "#F2EFE6",
    mossAccentColor: "#63AE84",
    cliffRockColor: "#2E6F5E",
    cliffMineralTint: "#4A9686",
    waterSurfaceTint: "#3E98A6",
    waterCausticColor: "#9CF0EB",
    waterOpacity: 0.84,
    brushCanopyPrimary: "#327D68",
    brushCanopyHighlight: "#6EB88D",
    pineBarkColor: "#574337",
    bambooCulmColor: "#5DA674",
    mossStoneColor: "#6C8B84",
  },

  structures: {
    // White-porcelain & gilded lotus-pedestal towers + floating glaze lotus cores
    porcelainBody: "#F2EFE6",
    porcelainShadow: "#C8D1CC",
    gildedTrim: "#E8C468",
    lotusPetalAzure: "#36B5B0",
    lotusPetalVermilion: "#C84632",
    crystalCoreAzure: "#7DF2E6",
    crystalCoreVermilion: "#FF8666",
    plinthStone: "#8EA49E",
    lanternWarmGlow: "#FFE29A",
  },

  vfx: {
    // Jade-glowing directional arrow, celadon-lotus AOE circle, ink-gold slash, cinnabar cancel state
    aimRangeRing: "#7DF2E6",
    aimArrowFill: "#36B5B0",
    aimArrowStroke: "#E8C468",
    aimAoeFill: "#4AD6CC",
    aimAoeStroke: "#E8C468",
    aimAllyFill: "#62E3A8",
    aimAllyStroke: "#DDFCEB",
    aimEnemyTarget: "#F2C45A",
    aimCancelFill: "#E5484D",
    aimCancelStroke: "#FFB3B6",
    slashInkCore: "#1B2A2B",
    slashGoldEdge: "#E8C468",
    shieldLotusRim: "#8EF5EE",
    healJadeMist: "#6EE8B4",
    stunGoldRing: "#F4D16A",
    silenceIndigoRing: "#8C9CFF",
    rootVineJade: "#58C287",
    critGoldSpark: "#FFDF7D",
    bossSlamTelegraph: "#E5484D",
  },

  ui: {
    // Diegetic porcelain & rice-paper HUD with gilded borders & cinnabar seal accents
    surfacePorcelain: "rgba(242, 239, 230, 0.92)",
    surfaceRicePaper: "rgba(248, 245, 236, 0.96)",
    surfaceInkGlass: "rgba(27, 42, 43, 0.86)",
    borderGilded: "#D7B257",
    borderCeladon: "#4DA89F",
    sealVermilion: "#C84632",
    textInkPrimary: "#1B2A2B",
    textInkMuted: "#4B6466",
    textPorcelainLight: "#F2EFE6",
    shadowCeladon: "rgba(27, 42, 43, 0.24)",
    hpBarAzure: "#36B5B0",
    hpBarVermilion: "#D44D38",
    hpBarNeutral: "#D9A443",
    mpBarJade: "#4AA6C9",
    shieldBarGold: "#F0D37D",
    xpBarAmber: "#E5B454",
  },
};

/**
 * Generates CSS custom properties for Wave 1C Diegetic HUD styling.
 */
export function buildThemeCssVariables(theme: JadeSpireTheme = JADE_SPIRE_THEME): Record<string, string> {
  return {
    "--js-mountain-base": theme.palette.mineralMountainBase,
    "--js-mountain-deep": theme.palette.mineralMountainDeep,
    "--js-mountain-hi": theme.palette.mineralMountainHighlight,
    "--js-road-sand": theme.palette.sandstoneRoadPrimary,
    "--js-porcelain": theme.palette.porcelainInlay,
    "--js-river-jade": theme.palette.jadeRiverShallow,
    "--js-azure": theme.palette.azurePrimary,
    "--js-azure-glow": theme.palette.azureGlow,
    "--js-vermilion": theme.palette.vermilionPrimary,
    "--js-vermilion-glow": theme.palette.vermilionGlow,
    "--js-gold": theme.palette.gildedGold,
    "--js-ink-dark": theme.palette.inkJadeDark,
    "--js-cancel-red": theme.palette.cancelDangerRed,
    "--js-ui-porcelain": theme.ui.surfacePorcelain,
    "--js-ui-paper": theme.ui.surfaceRicePaper,
    "--js-ui-ink-glass": theme.ui.surfaceInkGlass,
    "--js-ui-border-gold": theme.ui.borderGilded,
    "--js-ui-border-celadon": theme.ui.borderCeladon,
    "--js-ui-seal": theme.ui.sealVermilion,
    "--js-ui-text": theme.ui.textInkPrimary,
    "--js-ui-muted": theme.ui.textInkMuted,
    "--js-ui-light": theme.ui.textPorcelainLight,
    "--js-ui-shadow": theme.ui.shadowCeladon,
    "--js-hp-azure": theme.ui.hpBarAzure,
    "--js-hp-vermilion": theme.ui.hpBarVermilion,
    "--js-hp-neutral": theme.ui.hpBarNeutral,
    "--js-mp-jade": theme.ui.mpBarJade,
    "--js-shield-gold": theme.ui.shieldBarGold,
    "--js-xp-amber": theme.ui.xpBarAmber,
  };
}
