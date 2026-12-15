import {
  CANONICAL_ARTICULATED_VEHICLE_CLAUSE,
  CANONICAL_ARTICULATED_VEHICLE_PRESERVE_WHEELS_CLAUSE,
  CANONICAL_HUMANOID_APOSE_CLAUSE,
  CANONICAL_HUMANOID_TPOSE_CLAUSE,
  CANONICAL_HUMANOID_TPOSE_CLAUSE_V1,
  resolve3dAssetIntent,
  type ArtDirection,
  type GlbRuntimeProfile,
  type HumanoidPosePreset,
  type Model3dAdapterProtocol,
  type Model3dAssetCategory,
  type Model3dAssetStructure,
  type Model3dIntentManualOverride,
  type Model3dWheelPolicy,
  type Resolved3dAssetIntent,
} from "@pressmake/protocol";

export type Voxa3dReferenceAssetCategory = "character" | "vehicle" | "prop";

export const VOXA_3D_REFERENCE_IMAGE_PHASE_MESSAGE = "正在生成 3D 概念参考图…";
export const VOXA_3D_REFERENCE_TO_3D_MESSAGE = "正在基于参考图调用 Voxa3D 生成 3D 模型…";

export interface InferVoxa3dReferenceCategoryInput {
  readonly prompt: string;
  readonly assetProfile?: GlbRuntimeProfile | undefined;
  readonly rig?: boolean | undefined;
  readonly outputPath?: string | undefined;
  /** Upstream resolved 3D intent — authoritative when passed (never re-guessed). */
  readonly intent?: Resolved3dAssetIntent | undefined;
  /** Explicit resolved structure override (e.g. `"static"` forbids re-guessing T-pose/wheels). */
  readonly structure?: Model3dAssetStructure | undefined;
  /** Explicit preserve-shape/base flag — forbids T-pose, 4-wheel, and `"no pedestal"` clauses. */
  readonly preserveBaseOrShape?: boolean | undefined;
  /** Explicit wheel policy (`"four_detached"` | `"preserve_wheel_count"` | `"none"`). */
  readonly wheelPolicy?: Model3dWheelPolicy | undefined;
  /** Optional user manual override (`"preserve_shape"` etc.) when calling without full `intent`. */
  readonly manualOverride?: Model3dIntentManualOverride | undefined;
  /** Optional inherited parent category when regenerating an existing asset. */
  readonly parentCategory?: Model3dAssetCategory | undefined;
}

export interface BuildVoxa3dReferenceImagePromptInput extends InferVoxa3dReferenceCategoryInput {
  readonly posePreset?: HumanoidPosePreset | undefined;
  readonly artDirection?: ArtDirection | null | undefined;
}

export interface BuildVoxa3dReferenceImagePromptResult {
  readonly prompt: string;
  readonly category: Voxa3dReferenceAssetCategory;
  readonly structure: Model3dAssetStructure;
  readonly preserveBaseOrShape: boolean;
  readonly wheelPolicy: Model3dWheelPolicy;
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
  /** Optional upstream resolved 3D intent reused verbatim for concept image construction. */
  readonly intent?: Resolved3dAssetIntent | undefined;
  /** Platform image generator invoked when `available` is true and no user reference image was supplied. */
  readonly generate?: Voxa3dReferenceImageGenerator | undefined;
}

const OPEN_COCKPIT_OR_KART_RE =
  /\b(?:kart|go-?kart|open[- ]?cockpit|open[- ]?top|convertible|buggy|roadster|cockpit|empty\s+seat|no\s+driver|without\s+driver|unoccupied)\b|卡丁车|开放座舱|开放驾驶舱|敞篷|空座舱|空驾驶舱|无车手|无人/i;

const EXPLICIT_OCCUPIED_VEHICLE_RE =
  /\b(?:with\s+(?:a\s+|the\s+)?(?:driver|racer|pilot|rider|character)\s+(?:inside|seated|sitting|driving)|occupied\s+cockpit|seated\s+driver\s+inside)\b|内置车手|车手坐在里面|含车手/i;

const REDUNDANT_SUBJECT_POSE_RE =
  /(?:^|[,，;；]\s*|\s+)(?:natural\s+(?:upright|standing)\s+(?:t-?pose|a-?pose)(?:\s+facing\s+forward)?|symmetric\s+(?:frontal\s+)?(?:t-?pose|a-?pose)(?:\s+facing\s+forward)?)(?=$|[,，;；.\s])/gi;

function structureToReferenceCategory(structure: Model3dAssetStructure): Voxa3dReferenceAssetCategory {
  if (structure === "humanoid-tpose") return "character";
  if (structure === "articulated-wheels") return "vehicle";
  return "prop";
}

interface ResolvedReferenceIntent {
  readonly structure: Model3dAssetStructure;
  readonly category: Voxa3dReferenceAssetCategory;
  readonly preserveBaseOrShape: boolean;
  readonly wheelPolicy: Model3dWheelPolicy;
}

function resolveReferenceIntent(input: InferVoxa3dReferenceCategoryInput): ResolvedReferenceIntent {
  // 1. Authoritative upstream Resolved3dAssetIntent — never re-guess via prompt keywords.
  if (input.intent) {
    const preserveBaseOrShape = input.preserveBaseOrShape ?? input.intent.preserveBaseOrShape;
    const structure: Model3dAssetStructure = preserveBaseOrShape
      ? "static"
      : (input.structure ?? input.intent.structure);
    const wheelPolicy: Model3dWheelPolicy =
      structure === "articulated-wheels"
        ? (input.wheelPolicy ?? input.intent.wheelPolicy)
        : "none";
    return {
      structure,
      category: structureToReferenceCategory(structure),
      preserveBaseOrShape,
      wheelPolicy,
    };
  }

  // 2. Explicit static / preserve-shape caller constraint — forbid secondary guessing.
  if (
    input.preserveBaseOrShape === true ||
    input.manualOverride === "preserve_shape" ||
    input.structure === "static"
  ) {
    const staticPreserve =
      input.preserveBaseOrShape ??
      (input.manualOverride === "preserve_shape" ||
        resolve3dAssetIntent({
          prompt: input.prompt,
          slotProfile: "static",
          ...(input.outputPath ? { slotRole: input.outputPath } : {}),
        }).preserveBaseOrShape);
    return {
      structure: "static",
      category: "prop",
      preserveBaseOrShape: staticPreserve,
      wheelPolicy: "none",
    };
  }

  // 3. Explicit non-static structure override without full intent object.
  if (input.structure === "humanoid-tpose") {
    return {
      structure: "humanoid-tpose",
      category: "character",
      preserveBaseOrShape: false,
      wheelPolicy: "none",
    };
  }
  if (input.structure === "articulated-wheels") {
    const wheelPolicy =
      input.wheelPolicy ??
      resolve3dAssetIntent({
        prompt: input.prompt,
        manualOverride: "articulated_wheels",
        ...(input.outputPath ? { slotRole: input.outputPath } : {}),
      }).wheelPolicy;
    return {
      structure: "articulated-wheels",
      category: "vehicle",
      preserveBaseOrShape: false,
      wheelPolicy,
    };
  }

  // 4. Legacy signature compatibility: delegate to the single shared `resolve3dAssetIntent`.
  //    Note: explicit `assetProfile: "static"` passes `slotProfile: "static"`, preventing
  //    any secondary re-guessing into humanoid T-pose or 4-wheel vehicle!
  const effectiveSlotProfile =
    input.rig === true
      ? "animated-humanoid"
      : input.assetProfile;
  const resolved = resolve3dAssetIntent({
    prompt: input.prompt,
    ...(effectiveSlotProfile !== undefined ? { slotProfile: effectiveSlotProfile } : {}),
    ...(input.outputPath ? { slotRole: input.outputPath } : {}),
    ...(input.parentCategory ? { parentCategory: input.parentCategory } : {}),
    ...(input.manualOverride ? { manualOverride: input.manualOverride } : {}),
  });
  const preserveBaseOrShape = input.preserveBaseOrShape ?? resolved.preserveBaseOrShape;
  const structure: Model3dAssetStructure = preserveBaseOrShape ? "static" : resolved.structure;
  const wheelPolicy: Model3dWheelPolicy =
    structure === "articulated-wheels"
      ? (input.wheelPolicy ?? resolved.wheelPolicy)
      : "none";

  return {
    structure,
    category: structureToReferenceCategory(structure),
    preserveBaseOrShape,
    wheelPolicy,
  };
}

function sanitizeReferenceSubject(rawPrompt: string, structure: Model3dAssetStructure): string {
  let subject = rawPrompt
    .replaceAll(CANONICAL_HUMANOID_APOSE_CLAUSE, " ")
    .replaceAll(CANONICAL_HUMANOID_TPOSE_CLAUSE, " ")
    .replaceAll(CANONICAL_HUMANOID_TPOSE_CLAUSE_V1, " ")
    .replaceAll(CANONICAL_ARTICULATED_VEHICLE_CLAUSE, " ")
    .replaceAll(CANONICAL_ARTICULATED_VEHICLE_PRESERVE_WHEELS_CLAUSE, " ");
  if (structure === "humanoid-tpose") {
    subject = subject.replace(REDUNDANT_SUBJECT_POSE_RE, " ");
  }
  return subject
    .replace(/\s+/g, " ")
    .replace(/\s*([,，;；])\s*([,，;；])+/g, "$1")
    .replace(/^[,，;；\s]+|[,，;；\s]+$/g, "")
    .trim();
}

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
  return resolveReferenceIntent(input).category;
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
 * Consumes the upstream `Resolved3dAssetIntent` (or delegates to the exact same shared
 * `resolve3dAssetIntent` pure function) so concept image framing and downstream 3D generation
 * never disagree, never re-guess static/preserve-shape subjects into T-pose or 4-wheel cars,
 * and never force `"no pedestal"` when `preserveBaseOrShape === true`.
 */
export function buildVoxa3dReferenceImagePrompt(
  input: BuildVoxa3dReferenceImagePromptInput,
): BuildVoxa3dReferenceImagePromptResult {
  const resolved = resolveReferenceIntent(input);
  const { structure, category, preserveBaseOrShape, wheelPolicy } = resolved;
  const subject = sanitizeReferenceSubject(input.prompt, structure);
  const posePreset: HumanoidPosePreset | undefined =
    structure === "humanoid-tpose" ? (input.posePreset ?? "t-pose") : undefined;

  const studioFraming = preserveBaseOrShape
    ? "3D game asset concept turnaround reference render, complete single subject centered in frame with generous safe margin on all four sides, nothing cropped (no clipped limbs, head, feet, wheels, wings, or spoilers). " +
      "Solid plain light-neutral studio background, no floor clutter, no unrelated extra props, no scenery, no text, no watermark, no UI overlay. " +
      "Preserve the subject's exact described pose, silhouette, attachments, and any base, pedestal, stand, mount, or hanging loop intact. " +
      "Even soft diffused studio lighting, no harsh black shadows, no blown-out specular highlights, no depth-of-field blur, crisp clean silhouette and distinct PBR material separation."
    : "3D game asset concept turnaround reference render, complete single subject centered in frame with generous safe margin on all four sides, nothing cropped (no clipped limbs, head, feet, wheels, wings, or spoilers). " +
      "Solid plain light-neutral studio background, no floor clutter, no pedestal, no extra props, no scenery, no text, no watermark, no UI overlay. " +
      "Even soft diffused studio lighting, no harsh black shadows, no blown-out specular highlights, no depth-of-field blur, crisp clean silhouette and distinct PBR material separation.";

  let categoryClause: string;
  let emptyCockpitEnforced = false;

  if (structure === "humanoid-tpose") {
    categoryClause =
      posePreset === "a-pose"
        ? "Full-body character facing straight forward toward camera in a strict symmetric frontal A-pose: both arms straight at 35 degrees below horizontal, open empty hands with palms facing inward, legs straight and slightly apart, feet flat, clear gaps between arms, torso, and legs, no held weapons or large accessories touching or fused to the body."
        : "Full-body character facing straight forward toward camera in a strict symmetric frontal T-pose: both arms extended straight out horizontally at shoulder height, open empty hands with palms facing down, legs straight and slightly apart, feet flat, clear separation between arms, torso, and legs, no held weapons or large accessories touching or fused to the body.";
  } else if (structure === "articulated-wheels") {
    const wantsEmptyCockpit =
      OPEN_COCKPIT_OR_KART_RE.test(subject) && !EXPLICIT_OCCUPIED_VEHICLE_RE.test(subject);
    emptyCockpitEnforced = wantsEmptyCockpit;
    const cockpitClause = wantsEmptyCockpit
      ? " Open cockpit must be completely unoccupied and empty with a clearly visible molded seat and steering wheel, no driver or character inside."
      : "";
    if (wheelPolicy === "preserve_wheel_count") {
      categoryClause =
        "Clean 3/4 front-side full view of the single vehicle showing the entire body completely uncropped; symmetric chassis design, preserve the exact described wheel count with each wheel cleanly separated from wheel arches and fenders, smooth watertight 3D surfaces with crisp panel lines and material contrast." +
        cockpitClause;
    } else if (wheelPolicy === "none") {
      categoryClause =
        "Clean 3/4 full showcase view of the single vehicle completely uncropped, smooth watertight 3D surfaces with crisp panel lines and material contrast." +
        cockpitClause;
    } else {
      categoryClause =
        "Clean 3/4 front-side full view of the single vehicle showing the entire body from nose to rear spoiler completely uncropped; symmetric chassis design, four distinct well-separated wheels clearly detached from wheel arches and fenders, smooth watertight 3D surfaces with crisp panel lines and material contrast." +
        cockpitClause;
    }
  } else if (preserveBaseOrShape) {
    categoryClause =
      "Clean 3/4 full showcase view of the single 3D subject completely uncropped, strictly preserving its described pose, attachments, and any base, pedestal, mount, or hanging loop, clear volumetric silhouette, crisp edges, and well-separated surface materials.";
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
    structure,
    preserveBaseOrShape,
    wheelPolicy,
    ...(posePreset ? { posePreset } : {}),
    appliedArtDirection: artBible.applied,
    emptyCockpitEnforced,
  };
}
