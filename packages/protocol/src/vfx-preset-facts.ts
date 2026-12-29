export const VFX_RECIPE_PRESET_IDS = [
  "arcane-comet",
  "crescent-slash",
  "flame-pillar",
  "thunder-strike",
  "mending-aura",
  "toon-blast",
  "rift-portal",
  "spiral-ward",
  "frost-nova",
  "nova-beam",
  "meteor-strike",
  "petal-storm",
  "holy-smite",
  "hex-barrier",
  "toxic-cloud",
  "triple-slash",
  "level-up",
  "black-hole",
  "dash-trail",
  "tidal-geyser",
  "manga-impact",
  "speed-rush",
  "menace-aura",
  "ink-slash",
  "fury-mark",
  "heart-flutter",
] as const;

export type VfxPresetId = (typeof VFX_RECIPE_PRESET_IDS)[number];

interface VfxPresetFacts {
  readonly durationSec: number;
  readonly pathPoints: Readonly<Record<string, number>>;
  readonly layers: Readonly<Record<"particles" | "ribbon" | "mesh" | "screen" | "manga", number>>;
  readonly totalParticles: number;
  readonly totalRibbonStrands: number;
}

/**
 * Generated from VFX_PRESET_REGISTRY in three-runtime/src/vfx-lab/presets.ts.
 * The registry contract in vfx-lab.test.ts checks every field, including
 * particle tails beyond the preset duration and point counts by path ID.
 */
export const VFX_PRESET_FACTS: Readonly<Record<VfxPresetId, VfxPresetFacts>> = {
  "arcane-comet": {
    durationSec: 2.4, pathPoints: { arcane_comet_p0: 5 },
    layers: { particles: 4, ribbon: 2, mesh: 3, screen: 1, manga: 0 },
    totalParticles: 524, totalRibbonStrands: 3,
  },
  "crescent-slash": {
    durationSec: 1.5, pathPoints: { crescent_slash_p0: 7 },
    layers: { particles: 3, ribbon: 2, mesh: 0, screen: 1, manga: 0 },
    totalParticles: 310, totalRibbonStrands: 2,
  },
  "flame-pillar": {
    durationSec: 4.8, pathPoints: {},
    layers: { particles: 3, ribbon: 0, mesh: 4, screen: 0, manga: 0 },
    totalParticles: 404, totalRibbonStrands: 0,
  },
  "thunder-strike": {
    durationSec: 1.9, pathPoints: { thunder_strike_p0: 5 },
    layers: { particles: 2, ribbon: 4, mesh: 3, screen: 1, manga: 0 },
    totalParticles: 230, totalRibbonStrands: 7,
  },
  "mending-aura": {
    durationSec: 5.4, pathPoints: { mending_aura_p0: 2 },
    layers: { particles: 2, ribbon: 1, mesh: 3, screen: 0, manga: 0 },
    totalParticles: 196, totalRibbonStrands: 3,
  },
  "toon-blast": {
    durationSec: 2.3, pathPoints: {},
    layers: { particles: 3, ribbon: 0, mesh: 4, screen: 1, manga: 0 },
    totalParticles: 304, totalRibbonStrands: 0,
  },
  "rift-portal": {
    durationSec: 5.7, pathPoints: { rift_portal_p0: 6 },
    layers: { particles: 2, ribbon: 1, mesh: 3, screen: 0, manga: 0 },
    totalParticles: 390, totalRibbonStrands: 3,
  },
  "spiral-ward": {
    durationSec: 6.2, pathPoints: { spiral_ward_p0: 2 },
    layers: { particles: 1, ribbon: 2, mesh: 2, screen: 0, manga: 0 },
    totalParticles: 150, totalRibbonStrands: 7,
  },
  "frost-nova": {
    durationSec: 2.7, pathPoints: {},
    layers: { particles: 3, ribbon: 0, mesh: 4, screen: 1, manga: 0 },
    totalParticles: 306, totalRibbonStrands: 0,
  },
  "nova-beam": {
    durationSec: 3.25, pathPoints: { nova_beam_p0: 2 },
    layers: { particles: 3, ribbon: 3, mesh: 7, screen: 1, manga: 0 },
    totalParticles: 780, totalRibbonStrands: 5,
  },
  "meteor-strike": {
    durationSec: 3.2, pathPoints: { meteor_strike_p0: 3 },
    layers: { particles: 4, ribbon: 2, mesh: 6, screen: 1, manga: 0 },
    totalParticles: 506, totalRibbonStrands: 2,
  },
  "petal-storm": {
    durationSec: 7.4, pathPoints: { petal_storm_p0: 15 },
    layers: { particles: 3, ribbon: 2, mesh: 1, screen: 0, manga: 0 },
    totalParticles: 410, totalRibbonStrands: 4,
  },
  "holy-smite": {
    durationSec: 3.35, pathPoints: { holy_smite_p0: 2 },
    layers: { particles: 3, ribbon: 1, mesh: 6, screen: 1, manga: 0 },
    totalParticles: 306, totalRibbonStrands: 1,
  },
  "hex-barrier": {
    durationSec: 5, pathPoints: { hex_barrier_p0: 2 },
    layers: { particles: 3, ribbon: 0, mesh: 8, screen: 0, manga: 0 },
    totalParticles: 240, totalRibbonStrands: 0,
  },
  "toxic-cloud": {
    durationSec: 6.2, pathPoints: {},
    layers: { particles: 3, ribbon: 0, mesh: 3, screen: 0, manga: 0 },
    totalParticles: 206, totalRibbonStrands: 0,
  },
  "triple-slash": {
    durationSec: 1.9, pathPoints: { triple_slash_p0: 7, triple_slash_p1: 7, triple_slash_p2: 7 },
    layers: { particles: 4, ribbon: 6, mesh: 1, screen: 3, manga: 0 },
    totalParticles: 580, totalRibbonStrands: 6,
  },
  "level-up": {
    durationSec: 2.83, pathPoints: { level_up_p0: 2 },
    layers: { particles: 3, ribbon: 0, mesh: 7, screen: 1, manga: 0 },
    totalParticles: 304, totalRibbonStrands: 0,
  },
  "black-hole": {
    durationSec: 5.6, pathPoints: {},
    layers: { particles: 1, ribbon: 0, mesh: 6, screen: 0, manga: 0 },
    totalParticles: 280, totalRibbonStrands: 0,
  },
  "dash-trail": {
    durationSec: 1.7, pathPoints: { dash_trail_p0: 3 },
    layers: { particles: 3, ribbon: 4, mesh: 3, screen: 1, manga: 0 },
    totalParticles: 238, totalRibbonStrands: 4,
  },
  "tidal-geyser": {
    durationSec: 4, pathPoints: {},
    layers: { particles: 3, ribbon: 0, mesh: 7, screen: 0, manga: 0 },
    totalParticles: 434, totalRibbonStrands: 0,
  },
  "manga-impact": {
    durationSec: 1.9, pathPoints: {},
    layers: { particles: 4, ribbon: 0, mesh: 3, screen: 1, manga: 3 },
    totalParticles: 306, totalRibbonStrands: 0,
  },
  "speed-rush": {
    durationSec: 2.11, pathPoints: { speed_rush_p0: 3 },
    layers: { particles: 4, ribbon: 4, mesh: 2, screen: 0, manga: 1 },
    totalParticles: 244, totalRibbonStrands: 4,
  },
  "menace-aura": {
    durationSec: 6.2, pathPoints: {},
    layers: { particles: 2, ribbon: 0, mesh: 2, screen: 1, manga: 2 },
    totalParticles: 116, totalRibbonStrands: 0,
  },
  "ink-slash": {
    durationSec: 1.7, pathPoints: { ink_slash_p0: 7 },
    layers: { particles: 2, ribbon: 2, mesh: 0, screen: 1, manga: 2 },
    totalParticles: 128, totalRibbonStrands: 2,
  },
  "fury-mark": {
    durationSec: 3.5, pathPoints: {},
    layers: { particles: 4, ribbon: 0, mesh: 0, screen: 1, manga: 1 },
    totalParticles: 48, totalRibbonStrands: 0,
  },
  "heart-flutter": {
    durationSec: 5.5, pathPoints: {},
    layers: { particles: 3, ribbon: 0, mesh: 1, screen: 0, manga: 2 },
    totalParticles: 110, totalRibbonStrands: 0,
  },
};
