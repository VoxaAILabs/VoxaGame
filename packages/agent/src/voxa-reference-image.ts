import type {
  ArtDirection,
  GlbRuntimeProfile,
  HumanoidPosePreset,
  Model3dAdapterProtocol,
} from "@pressmake/protocol";

export type Voxa3dReferenceAssetCategory = "character" | "vehicle" | "prop";

export const VOXA_3D_REFERENCE_IMAGE_PHASE_MESSAGE = "正在生成 3D 概念参考图…";
export const VOXA_3D_REFERENCE_TO_3D_MESSAGE = "正在基于参考图调用 Voxa3D 生成 3D 模型…";

export interface InferVoxa3dReferenceCategoryInput {
  readonly prompt: string;
  readonly assetProfile?: GlbRuntimeProfile | undefined;
  readonly rig?: boolean | undefined;
  readonly outputPath?: string | undefined;
}

export interface BuildVoxa3dReferenceImagePromptInput extends InferVoxa3dReferenceCategoryInput {
  readonly posePreset?: HumanoidPosePreset | undefined;
  readonly artDirection?: ArtDirection | null | undefined;
}

export interface BuildVoxa3dReferenceImagePromptResult {
  readonly prompt: string;
  readonly category: Voxa3dReferenceAssetCategory;
  readonly posePreset?: HumanoidPosePreset;
  readonly appliedArtDirection: boolean;
  readonly emptyCockpitEnforced: boolean;
}

export interface ShouldUseVoxa3dReferenceImageInput {
  readonly protocol: Model3dAdapterProtocol;
  readonly mode?: "text-to-3d" | "image-to-3d" | undefined;
  readonly hasReferenceImage: boolean;
  readonly skipReferenceImage?: boolean | undefined;
  readonly hasImageProvider: boolean;
}

export interface ShouldUseVoxa3dReferenceImageDecision {
  readonly useReferenceFirst: boolean;
  readonly reason:
    | "user_reference"
    | "skip_requested"
    | "non_voxa_provider"
    | "no_image_provider"
    | "auto_reference_first";
}

export interface GeneratedVoxa3dReferenceImage {
  readonly bytesBase64: string;
  readonly mediaType: "image/png" | "image/jpeg" | "image/webp";
  readonly provider: string;
  readonly model: string;
  readonly localPath?: string;
  readonly costUsd?: number;
}

export type Voxa3dReferenceImageGenerator = (input: {
  readonly prompt: string;
  readonly aspectRatio: "1:1";
  readonly jobId: string;
  readonly operationId: string;
  readonly category: Voxa3dReferenceAssetCategory;
  readonly signal?: AbortSignal;
}) => Promise<GeneratedVoxa3dReferenceImage>;

export interface Voxa3dReferenceImageOptions {
  /** Whether a usable image generation provider is currently configured. */
  readonly available: boolean;
  /** Optional project Art Style Bible injected into the 3D concept reference image prompt. */
  readonly artDirection?: ArtDirection | null | undefined;
  /** Platform image generator invoked when `available` is true and no user reference image was supplied. */
  readonly generate?: Voxa3dReferenceImageGenerator | undefined;
}

const NEGATED_CHARACTER_RE =
  /\b(?:no|without|empty|unoccupied)\s+(?:a\s+|an\s+|any\s+|seated\s+)?(?:driver|racer|pilot|rider|character|person|human|figure|occupant|passenger)s?\b|无人(?:驾驶|乘坐)?|无车手|没有车手|空座舱|空驾驶舱/gi;

const CHARACTER_SUBJECT_RE =
  /\b(?:humanoid|character|driver|racer|pilot|hero|heroine|warrior|knight|mage|wizard|archer|soldier|adventurer|fighter|ninja|samurai|pirate|astronaut|avatar|npc|person|man|woman|boy|girl|chibi|mascot|villager|boss|protagonist)\b|角色|人形|人物|车手|赛车手|驾驶员|主角|英雄|战士|骑士|法师|士兵|冒险者|格斗家|宇航员/i;

const VEHICLE_SUBJECT_RE =
  /\b(?:kart|go-?kart|car|race\s*car|racing\s*car|vehicle|truck|van|bus|jeep|suv|buggy|rover|motorcycle|motorbike|bike|scooter|ship|spaceship|starship|spacecraft|boat|yacht|speedboat|airplane|plane|jet|fighter\s*jet|helicopter|tank|hovercraft|train|locomotive)\b|卡丁车|赛车|载具|汽车|跑车|越野车|卡车|摩托|飞船|太空船|战舰|小船|快艇|飞机|直升机|坦克|火车/i;

const OPEN_COCKPIT_OR_KART_RE =
  /\b(?:kart|go-?kart|open[- ]?cockpit|open[- ]?top|convertible|buggy|roadster|cockpit|empty\s+seat|no\s+driver|without\s+driver|unoccupied)\b|卡丁车|开放座舱|开放驾驶舱|敞篷|空座舱|空驾驶舱|无车手|无人/i;

const EXPLICIT_OCCUPIED_VEHICLE_RE =
  /\b(?:with\s+(?:a\s+|the\s+)?(?:driver|racer|pilot|rider|character)\s+(?:inside|seated|sitting|driving)|occupied\s+cockpit|seated\s+driver\s+inside)\b|内置车手|车手坐在里面|含车手/i;

const OUTPUT_PATH_CHARACTER_RE =
  /(?:^|[/._-])(?:character|humanoid|driver|racer|pilot|hero|avatar|fighter|knight|warrior|npc|player)(?:[/._-]|$)/i;

const OUTPUT_PATH_VEHICLE_RE =
  /(?:^|[/._-])(?:kart|car|vehicle|ship|spaceship|boat|truck|buggy|bike|rover|plane|jet|tank)(?:[/._-]|$)/i;

export function shouldUseVoxa3dReferenceImageFirst(
  input: ShouldUseVoxa3dReferenceImageInput,
): ShouldUseVoxa3dReferenceImageDecision {
  if (input.hasReferenceImage || input.mode === "image-to-3d") {
    return { useReferenceFirst: false, reason: "user_reference" };
  }
  if (input.skipReferenceImage === true) {
    return { useReferenceFirst: false, reason: "skip_requested" };
  }
  if (input.protocol !== "voxa-3d-mcp") {
    return { useReferenceFirst: false, reason: "non_voxa_provider" };
  }
  if (!input.hasImageProvider) {
    return { useReferenceFirst: false, reason: "no_image_provider" };
  }
  return { useReferenceFirst: true, reason: "auto_reference_first" };
}

export function inferVoxa3dReferenceAssetCategory(
  input: InferVoxa3dReferenceCategoryInput,
): Voxa3dReferenceAssetCategory {
  if (input.assetProfile === "animated-humanoid" || input.rig === true) {
    return "character";
  }
  if (input.assetProfile === "articulated-vehicle") {
    return "vehicle";
  }
  const cleanPrompt = input.prompt.replace(NEGATED_CHARACTER_RE, " ").trim();
  const hasCharacterPrompt = CHARACTER_SUBJECT_RE.test(cleanPrompt);
  const hasVehiclePrompt = VEHICLE_SUBJECT_RE.test(cleanPrompt);

  if (hasCharacterPrompt && !hasVehiclePrompt) return "character";
  if (hasVehiclePrompt && !hasCharacterPrompt) return "vehicle";

  // Disambiguate combined prompts like "kart driver in striped helmet" vs "racing kart"
  if (hasCharacterPrompt && hasVehiclePrompt) {
    if (/\b(?:kart|car|race|racing|ship|mech)\s+(?:driver|racer|pilot)\b|卡丁车(?:车手|赛车手|驾驶员)|赛车手|驾驶员/i.test(cleanPrompt)) {
      return "character";
    }
    if (input.outputPath) {
      if (OUTPUT_PATH_CHARACTER_RE.test(input.outputPath) && !OUTPUT_PATH_VEHICLE_RE.test(input.outputPath)) {
        return "character";
      }
      if (OUTPUT_PATH_VEHICLE_RE.test(input.outputPath) && !OUTPUT_PATH_CHARACTER_RE.test(input.outputPath)) {
        return "vehicle";
      }
    }
    return "character";
  }

  if (input.outputPath) {
    if (OUTPUT_PATH_CHARACTER_RE.test(input.outputPath)) return "character";
    if (OUTPUT_PATH_VEHICLE_RE.test(input.outputPath)) return "vehicle";
  }
  return "prop";
}

function formatArtDirectionFor3dReference(artDirection?: ArtDirection | null): {
  clause: string;
  applied: boolean;
} {
  if (!artDirection) return { clause: "", applied: false };
  const segments: string[] = [];
  if (artDirection.stylePrompt.trim()) {
    segments.push(`Art style: ${artDirection.stylePrompt.trim()}`);
  }
  if (artDirection.paletteHex.length > 0) {
    segments.push(`Color palette: ${artDirection.paletteHex.join(", ")}`);
  }
  if (artDirection.lighting.trim()) {
    segments.push(`Surface material mood: ${artDirection.lighting.trim()}`);
  }
  if (artDirection.avoidList.length > 0) {
    segments.push(`Avoid: ${artDirection.avoidList.join(", ")}`);
  }
  if (segments.length === 0) return { clause: "", applied: false };
  return {
    clause:
      `[Project Art Style Bible] ${segments.join(". ")}. ` +
      "Apply this color palette and surface finish to the subject only while strictly preserving the solid plain light-neutral studio background and uncropped 3D concept framing.",
    applied: true,
  };
}

/**
 * Pure 3D studio concept reference image prompt builder tailored for Voxa3D `image_to_3d`.
 * Wraps the user/Agent 3D subject description + optional project Art Style Bible into an
 * uncropped, evenly lit, single-subject studio reference render optimized for clean 3D geometry
 * reconstruction, humanoid T-pose cloud rigging, or articulated vehicle wheel separation.
 */
export function buildVoxa3dReferenceImagePrompt(
  input: BuildVoxa3dReferenceImagePromptInput,
): BuildVoxa3dReferenceImagePromptResult {
  const subject = input.prompt.trim();
  const category = inferVoxa3dReferenceAssetCategory(input);
  const posePreset: HumanoidPosePreset | undefined =
    category === "character" ? (input.posePreset ?? "t-pose") : undefined;

  const studioFraming =
    "3D game asset concept turnaround reference render, complete single subject centered in frame with generous safe margin on all four sides, nothing cropped (no clipped limbs, head, feet, wheels, wings, or spoilers). " +
    "Solid plain light-neutral studio background, no floor clutter, no pedestal, no extra props, no scenery, no text, no watermark, no UI overlay. " +
    "Even soft diffused studio lighting, no harsh black shadows, no blown-out specular highlights, no depth-of-field blur, crisp clean silhouette and distinct PBR material separation.";

  let categoryClause: string;
  let emptyCockpitEnforced = false;

  if (category === "character") {
    categoryClause =
      posePreset === "a-pose"
        ? "Full-body character facing straight forward toward camera in a strict symmetric frontal A-pose: both arms straight at 35 degrees below horizontal, open empty hands with palms facing inward, legs straight and slightly apart, feet flat, clear gaps between arms, torso, and legs, no held weapons or large accessories touching or fused to the body."
        : "Full-body character facing straight forward toward camera in a strict symmetric frontal T-pose: both arms extended straight out horizontally at shoulder height, open empty hands with palms facing down, legs straight and slightly apart, feet flat, clear separation between arms, torso, and legs, no held weapons or large accessories touching or fused to the body.";
  } else if (category === "vehicle") {
    const wantsEmptyCockpit =
      OPEN_COCKPIT_OR_KART_RE.test(subject) && !EXPLICIT_OCCUPIED_VEHICLE_RE.test(subject);
    emptyCockpitEnforced = wantsEmptyCockpit;
    const cockpitClause = wantsEmptyCockpit
      ? " Open cockpit must be completely unoccupied and empty with a clearly visible molded seat and steering wheel, no driver or character inside."
      : "";
    categoryClause =
      "Clean 3/4 front-side full view of the single vehicle showing the entire body from nose to rear spoiler completely uncropped; symmetric chassis design, four distinct well-separated wheels clearly detached from wheel arches and fenders, smooth watertight 3D surfaces with crisp panel lines and material contrast." +
      cockpitClause;
  } else {
    categoryClause =
      "Clean 3/4 full showcase view of the single 3D object completely uncropped, clear volumetric silhouette, crisp edges, and well-separated surface materials.";
  }

  const artBible = formatArtDirectionFor3dReference(input.artDirection);
  const parts = [
    subject ? `Subject: ${subject}.` : "Subject: Game-ready 3D asset.",
    categoryClause,
    studioFraming,
    ...(artBible.applied ? [artBible.clause] : []),
  ];

  return {
    prompt: parts.join("\n\n"),
    category,
    ...(posePreset ? { posePreset } : {}),
    appliedArtDirection: artBible.applied,
    emptyCockpitEnforced,
  };
}
