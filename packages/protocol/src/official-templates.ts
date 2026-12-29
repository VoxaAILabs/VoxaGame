// Keep this module dependency-free so operators can sync source assets before building.
export const OFFICIAL_WEB_TEMPLATES = Object.freeze([
  {
    templateId: "pixel-dash",
    featuredRank: 7,
    templateVersion: "wave-c2-v2",
    title: "Pixel Dash",
    engine: "phaser-2d",
    description: "Crisp rooftop platformer with coyote time, jump buffering, and air dash.",
    gradient: "linear-gradient(135deg, #1d2238 0%, #263d5a 55%, #37617a 100%)",
    starterPrompt: "Add golden star routes with a live speedrun timer and bouncy rooftop spring pads.",
  },
  {
    templateId: "gate-rush",
    featuredRank: 6,
    templateVersion: "wave-c2-v1",
    title: "Gate Rush",
    engine: "phaser-2d",
    description: "Steer a marching squad through gates and take down the titan.",
    gradient: "linear-gradient(135deg,#152439,#177284)",
    starterPrompt: "Add a risky route with shield gates and a faster boss charge.",
  },
  {
    templateId: "atelier-chronometer",
    featuredRank: 4,
    templateVersion: "wave-c2-v1",
    title: "Atelier Chronometer",
    engine: "three-3d",
    description: "Wind a clockwork instrument and compose a tune with its pins.",
    gradient: "linear-gradient(135deg,#34211a,#93653d)",
    starterPrompt: "Add a second drum with a slower bass pattern.",
  },
  {
    templateId: "reedlight-post",
    featuredRank: 5,
    templateVersion: "wave-c2-v3",
    title: "Reedlight Post",
    engine: "three-3d",
    description: "Pilot a river skiff and deliver passengers through the reeds.",
    gradient: "linear-gradient(135deg,#112f37,#377460)",
    starterPrompt: "Add a moonlit delivery route with glowing buoys.",
  },
  {
    templateId: "brasswind-skyport",
    featuredRank: 3,
    templateVersion: "wave-c2-v1",
    title: "Brasswind Skyport",
    engine: "three-3d",
    description: "Sunlit 3D glider flight through floating brass rings and wind updrafts.",
    gradient: "linear-gradient(135deg, #27221d 0%, #5c4632 55%, #8a6c48 100%)",
    starterPrompt: "Shift the skyport to golden sunset and add thermal tailwind rings for speed chains.",
  },
  {
    templateId: "breakwater-ops",
    featuredRank: 0,
    templateVersion: "wave-c2-v2",
    title: "Operation Breakwater",
    engine: "three-3d",
    description: "3v3 tactical deathmatch in sunlit Tidal Bay plus a five-stage rain-night harbor campaign.",
    gradient: "linear-gradient(135deg,#8d1c15,#be271b 55%,#14283c)",
    starterPrompt: "Add a rooftop zipline flanking route and a capture-the-beacon overtime round.",
  },
  {
    templateId: "runespire-vale",
    featuredRank: 2,
    templateVersion: "wave-c2-v1",
    title: "Aegis of Glory",
    engine: "three-3d",
    description: "5v5 high-fantasy 3D MOBA arena with 15 champions, dual builds, and river Elder Wyrm sieges.",
    gradient: "linear-gradient(135deg, #1f272b 0%, #2b79c2 55%, #d9a74a 100%)",
    starterPrompt: "Add a frost-wraith assassin champion with blink strikes and restyle the vale into a volcanic sanctum.",
  },
  {
    templateId: "open-world-racing",
    featuredRank: 1,
    templateVersion: "wave-c2-v1",
    title: "Open-World Racing",
    engine: "three-3d",
    description: "Neon rain-soaked Shinmachi open-world street racing with free roam, three cars, and dynamic weather.",
    gradient: "linear-gradient(135deg, #121a2a 0%, #e64663 55%, #4fd1ff 100%)",
    starterPrompt: "Add a midnight coastal highway tunnel with neon checkpoint gates and a fourth widebody drift coupe.",
  },
  {
    templateId: "basalt-cove",
    featuredRank: 8,
    templateVersion: "wave-c2-v4",
    title: "Basalt Cove",
    engine: "three-3d",
    description: "Drive a survey truck over wet basalt and through the Atlantic surf.",
    gradient: "linear-gradient(135deg, #13232b 0%, #36636a 52%, #b88b55 100%)",
    starterPrompt: "Add a trail of rescue flares along the coast and a stranded crew to reach before the tide rises.",
  },
] as const);

export type WebFlagshipId = typeof OFFICIAL_WEB_TEMPLATES[number]["templateId"];
export const WEB_FLAGSHIP_TEMPLATES = Object.freeze(OFFICIAL_WEB_TEMPLATES.map(t => t.templateId));
export const FEATURED_WEB_TEMPLATES = Object.freeze(
  [...OFFICIAL_WEB_TEMPLATES].sort((a, b) => a.featuredRank - b.featuredRank),
);

export function templateCoverFile(id: string) {
  return `tpl-${id}.webp`;
}
