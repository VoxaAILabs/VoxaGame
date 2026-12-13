/**
 * Runespire Vale (圣符峡谷) — Dark Epic Chiaroscuro Western High-Fantasy Theme
 *
 * Weathered mossy basalt dark floor (#1F272B / #324436), ancient cracked stone
 * three-lane avenues (#4B4F54) with gilded arcane rune inlays, cool twilight mist,
 * dramatic golden-eclipse directional sunlight, flickering iron braziers,
 * radiant sapphire Order Spire (#2D8CE8 / #63DAFF) vs blazing crimson Citadel
 * (#D93829 / #FF5E3A), high-contrast molten gold / arcane blue / crimson spell
 * bursts, and forged dark-iron & antique-bronze Diegetic UI tokens.
 */

import type { RunespireTheme } from "../types.ts";

export const RUNESPIRE_THEME: RunespireTheme = {
  id: "runespire-vale",
  nameZh: "圣符峡谷",
  nameEn: "Runespire Vale",

  palette: {
    // Rain-washed mossy highland & dark basalt forest ridges (dark, never muddy)
    highlandGrassBase: "#28382D",
    highlandForestDeep: "#18241E",
    highlandSunlit: "#3D5540",

    // Weathered basalt flagstone three-lane avenues & gilded runestone inlays
    cobbleRoadPrimary: "#4B4F54",
    cobbleRoadEdge: "#31363C",
    runeStoneInlay: "#C8A054",

    // Dark reflective arcane river bisecting the canyon
    valeRiverDeep: "#0E1E30",
    valeRiverShallow: "#1C4063",
    valeRiverFoam: "#72C8FF",

    // Factions: Order Spire (秩序圣殿) vs Crimson Citadel (烈焰军团)
    azurePrimary: "#2D8CE8",
    azureGlow: "#63DAFF",
    azureBanner: "#19528E",
    vermilionPrimary: "#D93829",
    vermilionGlow: "#FF6240",
    vermilionBanner: "#8F221A",

    // Forged antique gold metalwork, weathered basalt slate, dramatic twilight mist
    forgedGold: "#D9A443",
    gildedWarm: "#FFD475",
    obsidianSlate: "#1F272B",
    inkOutline: "#0C1015",
    valeMist: "#24354A",

    // High-contrast semantic combat accents
    cancelDangerRed: "#FF333E",
    allyHealEmerald: "#3DE68D",
    neutralAmber: "#E8AE42",
  },

  lighting: {
    // Dramatic golden-eclipse oblique sunlight carving sculptural rim & terrain relief
    sunColor: "#FFD79C",
    sunIntensity: 2.38,
    sunDirection: { x: 0.56, y: 0.68, z: 0.42 },
    // Cool slate-azure twilight sky fill over dark mossy earth bounce
    skyHemisphereColor: "#638BC0",
    groundHemisphereColor: "#1E2822",
    hemisphereIntensity: 0.92,
    // Crisp cold-azure opposite rim light to pop hero silhouettes on dark basalt
    fillLightColor: "#62AEEC",
    fillLightIntensity: 0.62,
    fillLightDirection: { x: -0.62, y: 0.44, z: -0.64 },
    // Atmospheric twilight mist framing outer cliffs without darkening combat center
    fogColor: "#1A2534",
    fogNear: 56,
    fogFar: 138,
    // Deepening midnight-eclipse dusk cycle (maintains crisp readability)
    duskAmbientTint: "#31496E",
    duskSunScale: 0.58,
    duskFogColor: "#111A28",
    exposure: 1.18,
    shadowBias: -0.00042,
    shadowMapSize: 2048,
  },

  terrain: {
    riverBedColor: "#101E2E",
    bankTerraceColor: "#26362C",
    highGroundColor: "#324436",
    lanePavingColor: "#4B4F54",
    laneInlayColor: "#B8934B",
    mossAccentColor: "#3A543E",
    cliffRockColor: "#1F272B",
    cliffSlateTint: "#2E3942",
    waterSurfaceTint: "#183B5C",
    waterCausticColor: "#78D2FF",
    waterOpacity: 0.86,
    oakCanopyPrimary: "#1D382B",
    oakCanopyHighlight: "#2F543D",
    oakBarkColor: "#2B221D",
    pineNeedleColor: "#162E24",
    runeStoneColor: "#4D5A68",
  },

  structures: {
    // Obsidian carved basalt towers with antique bronze & forged-gold filigree
    alabasterBody: "#2A313C",
    stoneShadow: "#161B23",
    forgedGoldTrim: "#D9A443",
    darkBronzeTrim: "#6B4529",
    spireCrestAzure: "#2D8CE8",
    spireCrestVermilion: "#D93829",
    crystalCoreAzure: "#63DAFF",
    crystalCoreVermilion: "#FF5E3A",
    plinthGranite: "#363F4B",
    brazierWarmGlow: "#FF9638",
  },

  vfx: {
    // Luminous sapphire-gold ground skill wheels, molten slashes, crimson cancel alert
    aimRangeRing: "#5FD4FF",
    aimArrowFill: "#2584E8",
    aimArrowStroke: "#F5CA63",
    aimAoeFill: "#3DA8FF",
    aimAoeStroke: "#F5CA63",
    aimAllyFill: "#3DE68D",
    aimAllyStroke: "#CCFFE2",
    aimEnemyTarget: "#FFBE42",
    aimCancelFill: "#FF2E38",
    aimCancelStroke: "#FFA8AD",
    slashSteelCore: "#12161E",
    slashGoldEdge: "#FFD870",
    shieldArcaneRim: "#7AE2FF",
    healEmeraldMist: "#4CF09C",
    stunGoldRing: "#FFD659",
    silenceVioletRing: "#B28CFF",
    rootVineEmerald: "#49D47C",
    critGoldSpark: "#FFE56E",
    bossSlamTelegraph: "#FF3842",
  },

  ui: {
    // Dark forged-iron & antique-bronze Diegetic HUD tokens with high-contrast parchment ink
    surfaceParchment: "rgba(24, 29, 38, 0.93)",
    surfaceVellum: "rgba(33, 40, 52, 0.96)",
    surfaceObsidianGlass: "rgba(12, 16, 23, 0.92)",
    borderForgedGold: "#C99A44",
    borderSapphire: "#3C96E8",
    crestCrimson: "#D93829",
    textInkPrimary: "#EFE7D6",
    textInkMuted: "#9BA7BA",
    textVellumLight: "#FAF3E4",
    shadowObsidian: "rgba(5, 8, 13, 0.64)",
    hpBarAzure: "#2D8CE8",
    hpBarVermilion: "#D93829",
    hpBarNeutral: "#E5AA3E",
    mpBarArcane: "#3CA6F2",
    shieldBarGold: "#FFD475",
    xpBarAmber: "#E8AE42",
  },
};

/**
 * Generates CSS custom properties for Wave 1C Dark-Iron & Antique-Bronze Diegetic HUD styling.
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
