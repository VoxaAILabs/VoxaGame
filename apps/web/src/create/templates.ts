import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";

export interface OfficialStudioTemplate {
  readonly templateId: string;
  readonly templateVersion: string;
  readonly title: string;
  readonly engine: "phaser-2d" | "three-3d";
  readonly description: string;
  readonly gradient: string;
  readonly starterPrompt: string;
}

export const OFFICIAL_STUDIO_TEMPLATES: readonly OfficialStudioTemplate[] = Object.freeze([
  {
    templateId: "pixel-dash",
    templateVersion: "7a2fc94a",
    title: "Pixel Dash",
    engine: "phaser-2d",
    description: "Crisp rooftop platformer with coyote time, jump buffering, and air dash.",
    gradient: "linear-gradient(135deg, #1d2238 0%, #263d5a 55%, #37617a 100%)",
    starterPrompt: "Add golden star routes with a live speedrun timer and bouncy rooftop spring pads.",
  },
  {
    templateId: "gate-rush", templateVersion: "7a2fc94a", title: "Gate Rush", engine: "phaser-2d",
    description: "Steer a marching squad through gates and take down the titan.",
    gradient: "linear-gradient(135deg,#152439,#177284)",
    starterPrompt: "Add a risky route with shield gates and a faster boss charge.",
  },
  {
    templateId: "atelier-chronometer", templateVersion: "7a2fc94a", title: "Atelier Chronometer", engine: "three-3d",
    description: "Wind a clockwork instrument and compose a tune with its pins.",
    gradient: "linear-gradient(135deg,#34211a,#93653d)",
    starterPrompt: "Add a second drum with a slower bass pattern.",
  },
  {
    templateId: "reedlight-post", templateVersion: "7a2fc94a", title: "Reedlight Post", engine: "three-3d",
    description: "Pilot a river skiff and deliver passengers through the reeds.",
    gradient: "linear-gradient(135deg,#112f37,#377460)",
    starterPrompt: "Add a moonlit delivery route with glowing buoys.",
  },
  {
    templateId: "brasswind-skyport",
    templateVersion: "7a2fc94a",
    title: "Brasswind Skyport",
    engine: "three-3d",
    description: "Sunlit 3D glider flight through floating brass rings and wind updrafts.",
    gradient: "linear-gradient(135deg, #27221d 0%, #5c4632 55%, #8a6c48 100%)",
    starterPrompt: "Shift the skyport to golden sunset and add thermal tailwind rings for speed chains.",
  },
  {
    templateId: "toy-warehouse-night-race",
    templateVersion: "7a2fc94a",
    title: "Toy Warehouse Night Race",
    engine: "three-3d",
    description: "Miniature 3D arcade kart racing across glowing warehouse aisles.",
    gradient: "linear-gradient(135deg, #171b28 0%, #2d3550 55%, #4a4566 100%)",
    starterPrompt: "Add drift boost pads on the warehouse corners and a ghost lap timer.",
  },
]);

export function resolveFallbackRemixProvenance(releaseId: string) {
  const matched = starterManifests.find((item) => item.releaseId === releaseId);
  if (!matched) return null;
  const tpl = OFFICIAL_STUDIO_TEMPLATES.find((item) => item.templateId === matched.projectId);
  const title = tpl?.title ?? matched.projectId ?? matched.releaseId;
  return {
    releaseId: matched.releaseId,
    title,
    attribution: matched.remix.attribution ?? "Voxa Official",
    engine: matched.engine,
    expectedManifestDigest: matched.artifactDigest,
    allowed: matched.remix.allowed,
    editableSnapshot: matched.remix.editableSnapshot,
    contextualPromptStarter:
      tpl?.starterPrompt ??
      `Keep ${title}'s core ${matched.experience.coreAction.toLowerCase()} loop and add a new scoring twist.`,
  };
}
