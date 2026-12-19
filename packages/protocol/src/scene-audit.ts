import { z } from "zod";
import { PartStudySchema } from "./part-study.js";
export * from "./part-study.js";
import type { PlaytestProfile } from "./engine.js";
import {
  SceneAuditCameraStyleSchema,
  resolveCameraStyleForPrompt,
  type LookPresetId,
  type SceneAuditCameraStyle,
  type SceneAuditPolicy,
} from "./look-spec.js";

/** Minimum downward pitch (degrees) to corroborate legacy top-down arena scene cues. */
export const TOP_DOWN_ARENA_MEASURED_PITCH_MIN_DEG = 38;
/** Minimum downward camera pitch (deg) required when a live scene/camera explicitly declares `"top-down-arena"` (covers classic 35.264° isometric). */
export const TOP_DOWN_ARENA_DECLARED_PITCH_MIN_DEG = 32;

export const SCENE_AUDIT_THRESHOLDS = Object.freeze({
  minShadowReceiverDeltaRatio: 0.005,
  maxUnlitOpaqueWorldTriangleRatio: 0.25,
  maxUnlitOpaqueWorldMeshRatio: 0.35,
  maxRepeatedPrimitiveDressingInstances: 24,
  maxForegroundBoxRatio: 0.35,
  minHeroViewportWidthRatio: 0.08,
  topDownArenaMinHeroViewportWidthRatio: 0.055,
  maxHeroViewportWidthRatio: 0.72,
  blockingMinHeroViewportWidthRatio: 0.04,
  blockingMaxHeroViewportWidthRatio: 0.85,
  blockingMinWorldLuminanceSpread: 0.08,
  warningMinWorldLuminanceSpread: 0.14,
  /** Camera→hero rays (center + 8 corners) blocked by opaque world geometry. */
  blockingMinHeroOcclusionRatio: 0.75,
  warningMinHeroOcclusionRatio: 0.5,
});

export const SceneAuditDefectCodeSchema = z.enum([
  "SHADOWLESS_SUNLIT_WORLD",
  "UNLIT_WORLD_MATERIALS",
  "PRIMITIVE_DRESSING_SPAM",
  "UNTEXTURED_WORLD_SURFACES",
  "HERO_FRAMING_OFF",
  "LOW_WORLD_CONTRAST",
  "OFF_BRIEF_THEME_KIT",
  "HERO_OR_FLEET_COHESION",
  "HERO_OCCLUDED",
  "HERO_SAFE_AREA_CLIPPED",
]);
export type SceneAuditDefectCode = z.infer<typeof SceneAuditDefectCodeSchema>;

export const SceneAuditFindingSeveritySchema = z.enum(["blocking", "warning"]);
export type SceneAuditFindingSeverity = z.infer<typeof SceneAuditFindingSeveritySchema>;

export const SceneAuditMetricRoleSchema = z.enum(["hard_technical_defect", "diagnostic_telemetry"]);
export type SceneAuditMetricRole = z.infer<typeof SceneAuditMetricRoleSchema>;

export const SceneAuditDefectClassificationSchema = SceneAuditMetricRoleSchema;
export type SceneAuditDefectClassification = z.infer<typeof SceneAuditDefectClassificationSchema>;

export const HardTechnicalDefectCategorySchema = z.enum([
  "black_or_blank_canvas",
  "fully_transparent_or_missing_subject",
  "unresponsive_input",
  "camera_clipping_or_occlusion",
  "hud_overflow_or_safe_area",
]);
export type HardTechnicalDefectCategory = z.infer<typeof HardTechnicalDefectCategorySchema>;

export interface SceneAuditMetricClassificationInfo {
  readonly role: SceneAuditMetricRole;
  /** When false, this metric MUST NOT act as an aesthetic veto or anti-box topology gate. */
  readonly aestheticVetoAllowed: boolean;
  readonly hardTechnicalCategory?: HardTechnicalDefectCategory;
  readonly description: string;
}

/**
 * Authoritative metadata distinguishing hard technical defect signals
 * (black/missing subject, camera clipping/occlusion, HUD safe-area overlap)
 * from diagnostic telemetry (box coverage, primitive counts, surface heuristics)
 * that must never be used as an aesthetic veto or anti-box topology pressure.
 */
export const SCENE_AUDIT_METRIC_CLASSIFICATIONS = Object.freeze({
  probeDetected: Object.freeze({
    role: "hard_technical_defect",
    aestheticVetoAllowed: false,
    hardTechnicalCategory: "fully_transparent_or_missing_subject",
    description: "Confirms a live rendered 3D scene probe is attached and observable.",
  }),
  focalGeometry: Object.freeze({
    role: "hard_technical_defect",
    aestheticVetoAllowed: false,
    hardTechnicalCategory: "fully_transparent_or_missing_subject",
    description: "Missing focal geometry is a hard technical defect; plain-box classification is diagnostic telemetry only.",
  }),
  heroClipped: Object.freeze({
    role: "hard_technical_defect",
    aestheticVetoAllowed: false,
    hardTechnicalCategory: "camera_clipping_or_occlusion",
    description: "Camera frustum clipping of the playable subject is a hard technical defect.",
  }),
  heroOcclusionRatio: Object.freeze({
    role: "hard_technical_defect",
    aestheticVetoAllowed: false,
    hardTechnicalCategory: "camera_clipping_or_occlusion",
    description: "Opaque geometry hiding the playable subject from the camera is a hard technical defect.",
  }),
  heroInSafeArea: Object.freeze({
    role: "hard_technical_defect",
    aestheticVetoAllowed: false,
    hardTechnicalCategory: "hud_overflow_or_safe_area",
    description: "Playable subject placement inside canvas safe area.",
  }),
  heroSafeAreaClipped: Object.freeze({
    role: "hard_technical_defect",
    aestheticVetoAllowed: false,
    hardTechnicalCategory: "hud_overflow_or_safe_area",
    description: "HUD or touch controls covering the playable subject is a hard technical defect.",
  }),
  foregroundBoxScreenCoverage: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic telemetry only: box screen coverage must not trigger aesthetic vetoes or anti-box topology pressure.",
  }),
  repeatedPrimitiveDressingInstances: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic telemetry only: primitive instance counts inform review context without acting as an aesthetic veto.",
  }),
  verifiedTrackStructureInstances: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic telemetry for batched track/arena structure counts.",
  }),
  texturedWorldSurfaceCount: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic telemetry for textured world surface counts (supports minimalist/monochrome/voxel styles).",
  }),
  unlitOpaqueWorldMeshRatio: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic telemetry for unlit opaque mesh ratio.",
  }),
  unlitOpaqueWorldTriangleRatio: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic telemetry for unlit opaque triangle ratio.",
  }),
  worldLuminanceSpreadP95P10: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic luminance spread telemetry (black/blank canvas is enforced by dedicated hard canvas gates).",
  }),
  heroLuminanceSpreadP95P10: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic hero luminance spread telemetry.",
  }),
  shadowReceiverDeltaRatio: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic shadow lighting delta telemetry.",
  }),
  detectedCoastalKitInstances: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic theme-kit provenance telemetry.",
  }),
  visibleDriverDetected: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic seated-driver check telemetry.",
  }),
  rivalPrimitiveBlobCount: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic rival mesh cohesion telemetry.",
  }),
  rivalGlbCount: Object.freeze({
    role: "diagnostic_telemetry",
    aestheticVetoAllowed: false,
    description: "Diagnostic rival GLB count telemetry.",
  }),
} as const satisfies Record<string, SceneAuditMetricClassificationInfo>);
export type ClassifiedSceneAuditMetric = keyof typeof SCENE_AUDIT_METRIC_CLASSIFICATIONS;

export const SCENE_AUDIT_DEFECT_CLASSIFICATIONS: Readonly<
  Record<SceneAuditDefectCode, SceneAuditDefectClassification>
> = Object.freeze({
  HERO_FRAMING_OFF: "hard_technical_defect",
  HERO_OCCLUDED: "hard_technical_defect",
  HERO_SAFE_AREA_CLIPPED: "hard_technical_defect",
  PRIMITIVE_DRESSING_SPAM: "diagnostic_telemetry",
  SHADOWLESS_SUNLIT_WORLD: "diagnostic_telemetry",
  UNLIT_WORLD_MATERIALS: "diagnostic_telemetry",
  UNTEXTURED_WORLD_SURFACES: "diagnostic_telemetry",
  LOW_WORLD_CONTRAST: "diagnostic_telemetry",
  OFF_BRIEF_THEME_KIT: "diagnostic_telemetry",
  HERO_OR_FLEET_COHESION: "diagnostic_telemetry",
});

export function classifySceneAuditMetric(
  metric: ClassifiedSceneAuditMetric,
): SceneAuditMetricClassificationInfo {
  return SCENE_AUDIT_METRIC_CLASSIFICATIONS[metric];
}

export function isDiagnosticSceneAuditMetric(metric: ClassifiedSceneAuditMetric): boolean {
  return SCENE_AUDIT_METRIC_CLASSIFICATIONS[metric].role === "diagnostic_telemetry";
}

export const SceneAuditFindingSchema = z
  .object({
    code: SceneAuditDefectCodeSchema,
    severity: SceneAuditFindingSeveritySchema,
    classification: SceneAuditDefectClassificationSchema.optional(),
    message: z.string().min(1),
    metric: z.number().finite().optional(),
  })
  .strict();
export type SceneAuditFinding = z.infer<typeof SceneAuditFindingSchema>;

const MISSING_FOCAL_GEOMETRY_RE = /no registered focal object has rendered geometry/i;

/**
 * Classifies a SceneAuditFinding into a hard technical defect (camera clipping,
 * occlusion, HUD safe-area overlap, missing rendered focal object) vs diagnostic
 * telemetry (anti-box coverage, primitive counts, surface/lighting heuristics).
 */
export function classifySceneAuditFinding(
  finding: Pick<SceneAuditFinding, "code" | "message" | "classification">,
): SceneAuditDefectClassification {
  if (finding.classification) return finding.classification;
  if (finding.code === "HERO_OR_FLEET_COHESION" && MISSING_FOCAL_GEOMETRY_RE.test(finding.message)) {
    return "hard_technical_defect";
  }
  return SCENE_AUDIT_DEFECT_CLASSIFICATIONS[finding.code];
}

export function isHardTechnicalSceneAuditDefect(
  finding: Pick<SceneAuditFinding, "code" | "message" | "classification">,
): boolean {
  return classifySceneAuditFinding(finding) === "hard_technical_defect";
}

export function partitionSceneAuditFindings<T extends Pick<SceneAuditFinding, "code" | "message" | "classification">>(
  findings: readonly T[],
): {
  hardTechnicalDefects: T[];
  diagnosticTelemetry: T[];
} {
  const hardTechnicalDefects: T[] = [];
  const diagnosticTelemetry: T[] = [];
  for (const finding of findings) {
    if (isHardTechnicalSceneAuditDefect(finding)) {
      hardTechnicalDefects.push(finding);
    } else {
      diagnosticTelemetry.push(finding);
    }
  }
  return { hardTechnicalDefects, diagnosticTelemetry };
}

const ModelSurfaceMapChannelSchema = z.enum(["map", "normalMap", "roughnessMap", "metalnessMap"]);
export type ModelSurfaceMapChannel = z.infer<typeof ModelSurfaceMapChannelSchema>;

/** Optional observations. Never used for scoring, acceptance gates, or penalizing stylized materials. */
export const ModelSurfaceEvidenceSchema = z
  .array(
    z
      .object({
        mesh: z.string().max(80),
        material: z.string().max(80),
        triangles: z.number().int().nonnegative(),
        positionSample: z.string().regex(/^[a-f0-9]{1,8}$/),
        modelHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        // Top-left normalized bounds for finding a native-pixel crop across device scales.
        bounds: z
          .tuple([z.number(), z.number(), z.number(), z.number()])
          .refine((v) => v.every((n) => Number.isFinite(n) && n >= 0 && n <= 1)),
        sourceMaps: z.array(ModelSurfaceMapChannelSchema).max(4),
        missingMaps: z.array(ModelSurfaceMapChannelSchema).max(4),
        intent: z.enum(["unspecified", "stylized", "procedural", "custom"]),
      })
      .strict(),
  )
  .max(12);
export type ModelSurfaceEvidence = z.infer<typeof ModelSurfaceEvidenceSchema>;

export const SceneAuditArtStyleSchema = z.enum([
  "voxel",
  "minimalist-geometric",
  "cel-cartoon",
  "neon-vector",
  "stylized-unlit",
]);
export type SceneAuditArtStyle = z.infer<typeof SceneAuditArtStyleSchema>;

export function normalizeSceneAuditArtStyle(raw: unknown): SceneAuditArtStyle | undefined {
  if (typeof raw !== "string") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  if (/^(?:voxel|voxel[-_]?art|blocky|pixel[-_]?diorama(?:[-_]?3d)?)$/.test(normalized)) {
    return "voxel";
  }
  if (/^(?:minimalist|minimalist[-_]?geometric|minimal[-_]?geometric|geometric|monument[-_]?valley|low[-_]?poly|lowpoly|flat[-_]?geometric)$/.test(normalized)) {
    return "minimalist-geometric";
  }
  if (/^(?:cel|cel[-_]?cartoon|cel[-_]?shaded|cartoon|toon|anime[-_]?cel)$/.test(normalized)) {
    return "cel-cartoon";
  }
  if (/^(?:neon|neon[-_]?vector|vector[-_]?neon|wireframe[-_]?neon|synthwave[-_]?vector|tron|vector)$/.test(normalized)) {
    return "neon-vector";
  }
  if (/^(?:stylized[-_]?unlit|unlit|flat[-_]?unlit|flat[-_]?shaded|stylized)$/.test(normalized)) {
    return "stylized-unlit";
  }
  return undefined;
}

const STYLIZED_NEGATED_CLAUSES_RE =
  /\b(?:avoid|without|exclude|never\s+use|no|not)\b[^.!?;|\n。！？；]{0,120}/gi;
const STYLIZED_NEGATED_ZH_RE = /(?:不要做|不要|别做|避免|不含|排除)[^，,。！？；|\n的]{0,24}/g;
const VOXEL_STYLE_CUE =
  /体素|方块风|像素立体|像素微缩|像素沙盘|\bvoxel(?:s|ized)?\b|\bblocky\s+(?:art|style|world|aesthetic)\b|\bminecraft[- ]?style\b/i;
const MINIMALIST_GEOMETRIC_STYLE_CUE =
  /极简几何|几何极简|极简风|纪念碑谷|低多边形|低模风|扁平几何|\bminimalist(?:ic)?(?:\s+(?:geometric|geometry|art|style|3d|world|aesthetic))?\b|\bgeometric\s+(?:minimalis[mt]|art|style|world|aesthetic)\b|\bmonument\s+valley\b|\blow[- ]?poly\b|\bflat[- ]?shaded\b/i;
const NEON_VECTOR_STYLE_CUE =
  /霓虹矢量|矢量霓虹|霓虹线框|矢量线框|赛博矢量|电子线框|\bneon[- ]?(?:vector|wireframe|grid|arcade|line[- ]?art)\b|\bvector[- ]?(?:neon|arcade|wireframe|art|style|3d)\b|\bwireframe\s+(?:neon|vector|arcade|style)\b|\btron[- ]?(?:style|aesthetic|grid)\b/i;
const CEL_CARTOON_STYLE_CUE =
  /赛璐璐|卡通渲染|卡通风|二次元渲染|三渲二|\bcel[- ]?(?:shaded?|shading|cartoon|art|style)\b|\btoon[- ]?(?:shaded?|shading|style)\b|\bcartoon\s+(?:art|style|shaded?|rendering|world|circuit)\b/i;
const STYLIZED_UNLIT_STYLE_CUE =
  /无光风格|风格化无光|纯色无光|扁平无光|\bstylized[- ]?unlit\b|\bunlit[- ]?(?:style|aesthetic|flat|cel|toon|vector|voxel)\b|\bflat[- ]?unlit\b/i;

function stripNegatedStyleClauses(text: string): string {
  return text
    .replace(/[,，]\s*(?=(?:use|choose|prefer|make)\b|改用|选用|采用)/gi, "； ")
    .replace(STYLIZED_NEGATED_CLAUSES_RE, " ")
    .replace(STYLIZED_NEGATED_ZH_RE, " ");
}

/**
 * Resolves whether a scene explicitly declares or matches a stylized unlit / voxel /
 * minimalist-geometric / cel-cartoon / neon-vector aesthetic where primitive counts and
 * unlit opaque material ratios are diagnostic telemetry rather than hard defects.
 */
export function resolveStylizedSceneAuditStyle(
  audit: Pick<SceneAuditMetricsInput, "artStyle"> | undefined,
  lookPreset?: LookPresetId | string,
  policy?: SceneAuditPolicy,
  context?: SceneAuditCameraContext,
): SceneAuditArtStyle | undefined {
  const declared = normalizeSceneAuditArtStyle(audit?.artStyle);
  if (declared) return declared;
  if (lookPreset === "pixel-diorama-3d") return "voxel";
  if (policy?.artMedium === "low-poly" || policy?.artMedium === "paper") {
    return "minimalist-geometric";
  }
  if (policy?.worldTheme === "cartoon-circuit") return "cel-cartoon";
  const combined = [context?.prompt, context?.artDirectionHint, context?.sceneId]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n");
  if (!combined) return undefined;
  const affirmative = stripNegatedStyleClauses(combined);
  if (VOXEL_STYLE_CUE.test(affirmative)) return "voxel";
  if (MINIMALIST_GEOMETRIC_STYLE_CUE.test(affirmative)) return "minimalist-geometric";
  if (NEON_VECTOR_STYLE_CUE.test(affirmative)) return "neon-vector";
  if (CEL_CARTOON_STYLE_CUE.test(affirmative)) return "cel-cartoon";
  if (STYLIZED_UNLIT_STYLE_CUE.test(affirmative)) return "stylized-unlit";
  return undefined;
}

export const SceneAuditViewportReportSchema = z
  .object({
    schemaVersion: z.literal(2),
    viewportId: z.enum(["desktop", "mobile", "mobile-landscape"]).optional(),
    actionFrame: z.object({
      sha256Hex: z.string().regex(/^[a-f0-9]{64}$/),
      tick: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    }).strict().optional(),
    probeDetected: z.boolean(),
    webgpuSubmittedFrames: z.number().int().min(2).optional(),
    shadowMapEnabled: z.boolean(),
    activeShadowLightCount: z.number().int().min(0),
    activeLightCount: z.number().int().min(0).optional(),
    environmentActive: z.boolean().optional(),
    // Measured on the action view. Material paths identify blind spots in
    // standard light telemetry and cannot themselves certify visual quality.
    shadingSample: z.object({
      custom: z.boolean(), bakedOrTextured: z.boolean(),
      interiorGradientRatio: z.number().finite().min(0).max(1).optional(),
    }).strict().optional(),
    roughnessLayers: z.number().int().min(0).optional(),
    contactShadowObserved: z.boolean().optional(),
    modelSurfaces: ModelSurfaceEvidenceSchema.optional(),
    partStudy: PartStudySchema.optional(),
    visibleModelSlots: z.array(z.object({
      slotId: z.string().min(1).max(120),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
    }).strict()).max(32).optional(),
    visibleModelHashes: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(16).optional(),
    visibleShadowCasterCount: z.number().int().min(0),
    visibleShadowReceiverCount: z.number().int().min(0),
    shadowReceiverDeltaRatio: z.number().finite().min(0).max(1).optional(),
    unlitOpaqueWorldMeshRatio: z.number().finite().min(0).max(1),
    unlitOpaqueWorldTriangleRatio: z.number().finite().min(0).max(1),
    repeatedPrimitiveDressingInstances: z.number().int().min(0),
    /** Verified lit, textured, thin/elongated, cleanly batched track/arena structure instances separated from primitive spam. */
    verifiedTrackStructureInstances: z.number().int().min(0).optional(),
    texturedWorldSurfaceCount: z.number().int().min(0),
    heroViewportWidthRatio: z.number().finite().min(0).max(1).optional(),
    focalGeometry: z.enum(["detailed", "plain-box", "missing"]).optional(),
    foregroundBoxScreenCoverage: z.number().finite().min(0).max(1).optional(),
    heroClipped: z.boolean().optional(),
    worldLuminanceSpreadP95P10: z.number().finite().min(0).max(1).optional(),
    heroLuminanceSpreadP95P10: z.number().finite().min(0).max(1).optional(),
    detectedCoastalKitInstances: z.number().int().min(0).optional(),
    visibleDriverDetected: z.boolean().optional(),
    rivalPrimitiveBlobCount: z.number().int().min(0).optional(),
    rivalGlbCount: z.number().int().min(0).optional(),
    /** Hero screen rect lies inside the canvas and outside visible HUD / touch overlays. */
    heroInSafeArea: z.boolean().optional(),
    /** A substantial part of the hero screen rect is covered by visible HUD / touch overlays. */
    heroSafeAreaClipped: z.boolean().optional(),
    /** Fraction (0..1) of camera→hero rays blocked by opaque world geometry. */
    heroOcclusionRatio: z.number().finite().min(0).max(1).optional(),
    /** Optional framing style hint declared by the live scene probe (e.g. top-down MOBA arena). */
    cameraStyle: SceneAuditCameraStyleSchema.optional(),
    /** Measured downward camera pitch below horizontal in degrees from `camera.matrixWorld`. */
    cameraPitchDeg: z.number().finite().min(-90).max(90).optional(),
    /** Optional stylized visual-style declaration from the live scene probe (exempts primitive/unlit heuristics from hard blocking). */
    artStyle: SceneAuditArtStyleSchema.optional(),
    defects: z.array(SceneAuditFindingSchema).default([]),
  })
  .strict();
export type SceneAuditViewportReport = z.infer<typeof SceneAuditViewportReportSchema>;

export function sceneAuditMatchesFrame(
  audit: SceneAuditViewportReport | undefined,
  viewportId: SceneAuditViewportReport["viewportId"],
  frame: SceneAuditViewportReport["actionFrame"],
): boolean {
  return Boolean(frame && audit?.probeDetected && audit.viewportId === viewportId &&
    audit.worldLuminanceSpreadP95P10 !== undefined && audit.actionFrame?.tick === frame.tick &&
    audit.actionFrame.sha256Hex === frame.sha256Hex);
}

export type SceneAuditMetricsInput = Omit<SceneAuditViewportReport, "schemaVersion" | "defects"> & {
  schemaVersion?: 2;
  defects?: readonly SceneAuditFinding[];
};

export const SceneAuditSummarySchema = z
  .object({
    schemaVersion: z.literal(2),
    probeDetected: z.boolean(),
    viewports: z.array(SceneAuditViewportReportSchema).max(3),
    blockingDefectCodes: z.array(SceneAuditDefectCodeSchema),
    warningDefectCodes: z.array(SceneAuditDefectCodeSchema),
    defects: z.array(SceneAuditFindingSchema),
    passed: z.boolean(),
  })
  .strict();
export type SceneAuditSummary = z.infer<typeof SceneAuditSummarySchema>;

function roundMetric(value: number): number {
  return Number(value.toFixed(4));
}

export function sceneAuditContrast(audit: SceneAuditMetricsInput, policy?: SceneAuditPolicy) {
  const nocturnal = policy?.lighting === "nocturnal";
  return {
    spread: nocturnal
      ? audit.heroLuminanceSpreadP95P10 ?? audit.worldLuminanceSpreadP95P10
      : audit.worldLuminanceSpreadP95P10,
    blockingMin: nocturnal ? 0.035 : SCENE_AUDIT_THRESHOLDS.blockingMinWorldLuminanceSpread,
    warningMin: nocturnal ? 0.07 : SCENE_AUDIT_THRESHOLDS.warningMinWorldLuminanceSpread,
  };
}

export interface SceneAuditCameraContext {
  readonly prompt?: string | undefined;
  readonly artDirectionHint?: string | undefined;
  readonly sceneId?: string | undefined;
  readonly lookSpecCameraStyle?: SceneAuditCameraStyle | undefined;
}

export function sceneAuditCameraContextForProfile(profile: PlaytestProfile): SceneAuditCameraContext {
  return {
    sceneId: profile.defaultSceneId,
    artDirectionHint: [profile.archetypeId, profile.skeletonId].filter(Boolean).join(" "),
  };
}

/**
 * Resolves the effective camera framing style for scene-audit hero-width checks:
 * 1. Explicit `policy.cameraStyle` always wins (including explicit `"third-person"` override).
 * 2. Trusted `lookSpecCameraStyle` when policy omits `cameraStyle`.
 * 3. A measured downward angle must corroborate an arena camera declaration or legacy scene cue.
 *    Each viewport is evaluated independently. Third-person orbit cameras can also look steeply down.
 */
export function resolveEffectiveSceneAuditCameraStyle(
  audit: Pick<SceneAuditMetricsInput, "cameraStyle" | "cameraPitchDeg"> | undefined,
  policy?: SceneAuditPolicy,
  context?: SceneAuditCameraContext,
): SceneAuditCameraStyle {
  if (policy?.cameraStyle) return policy.cameraStyle;
  if (context?.lookSpecCameraStyle) return context.lookSpecCameraStyle;

  const pitch = audit?.cameraPitchDeg;
  if (audit?.cameraStyle === "third-person" || pitch === undefined || !Number.isFinite(pitch) || pitch > 90) return "third-person";
  if (audit?.cameraStyle === "top-down-arena" && pitch >= TOP_DOWN_ARENA_DECLARED_PITCH_MIN_DEG) return "top-down-arena";
  if (context && pitch >= TOP_DOWN_ARENA_MEASURED_PITCH_MIN_DEG) {
    const combinedPrompt = [context.prompt, context.sceneId].filter(Boolean).join("\n");
    return resolveCameraStyleForPrompt(combinedPrompt, context.artDirectionHint) ?? "third-person";
  }
  return "third-person";
}

export interface EvaluateSceneAuditOptions {
  /**
   * `"legacy-proxy"` (default) preserves historical blocking severities for legacy archives & tests.
   * `"visual-review-v2"` attaches explicit `classification` and downgrades diagnostic telemetry
   * (`foregroundBoxScreenCoverage`, `repeatedPrimitiveDressingInstances`, aesthetic heuristics)
   * to non-blocking warnings while keeping hard technical defects blocking.
   */
  readonly mode?: "legacy-proxy" | "visual-review-v2";
}

/**
 * Deterministically evaluates measured live scene-graph & pixel metrics into actionable
 * blocking/warning visual craft defects.
 */
export function evaluateSceneAuditFindings(
  audit: SceneAuditMetricsInput,
  lookPreset?: LookPresetId | string,
  policy?: SceneAuditPolicy,
  cameraContext?: SceneAuditCameraContext,
  options?: EvaluateSceneAuditOptions,
): SceneAuditFinding[] {
  if (!audit.probeDetected) return [];

  const findings: SceneAuditFinding[] = [];
  const isCel = lookPreset === "stylized-cel";
  const isPixelDiorama = lookPreset === "pixel-diorama-3d";
  const isUnboundNeon = lookPreset === "unbound-neon";
  const isCraftPreset = isCel || isPixelDiorama || isUnboundNeon || lookPreset === "standard-pbr";
  const openWater = policy?.setting === "open-water";
  const stylizedStyle = resolveStylizedSceneAuditStyle(audit, lookPreset, policy, cameraContext);
  const downgradeStylizedHeuristics = options?.mode === "visual-review-v2" || Boolean(stylizedStyle);
  const stylizedTag = stylizedStyle ? ` [diagnostic_telemetry: ${stylizedStyle}]` : "";

  // 1. Real cast shadows required for sunlit stylized-cel & pixel-diorama-3d scenes (unbound-neon allows contact/glowing lighting).
  if ((isCel || isPixelDiorama) && !openWater && policy?.lighting !== "nocturnal") {
    const shadowProblems: string[] = [];
    if (!audit.shadowMapEnabled) shadowProblems.push("shadowMapEnabled=false");
    if (audit.activeShadowLightCount < 1) shadowProblems.push(`activeShadowLightCount=${audit.activeShadowLightCount}`);
    if (audit.visibleShadowCasterCount < 1) shadowProblems.push(`visibleShadowCasterCount=${audit.visibleShadowCasterCount}`);
    if (audit.visibleShadowReceiverCount < 1) shadowProblems.push(`visibleShadowReceiverCount=${audit.visibleShadowReceiverCount}`);
    if (policy && audit.shadowReceiverDeltaRatio === undefined) shadowProblems.push("missing shadow pixel comparison");
    if (
      audit.shadowReceiverDeltaRatio !== undefined &&
      audit.shadowReceiverDeltaRatio < SCENE_AUDIT_THRESHOLDS.minShadowReceiverDeltaRatio
    ) {
      shadowProblems.push(
        `shadowReceiverDeltaRatio=${roundMetric(audit.shadowReceiverDeltaRatio)} < ${SCENE_AUDIT_THRESHOLDS.minShadowReceiverDeltaRatio}`,
      );
    }
    if (shadowProblems.length > 0) {
      const metric =
        audit.shadowReceiverDeltaRatio !== undefined &&
        audit.shadowReceiverDeltaRatio < SCENE_AUDIT_THRESHOLDS.minShadowReceiverDeltaRatio
          ? roundMetric(audit.shadowReceiverDeltaRatio)
          : audit.visibleShadowCasterCount;
      findings.push({
        code: "SHADOWLESS_SUNLIT_WORLD",
        severity: "blocking",
        message: `Sunlit stylized-cel world lacks active cast shadows (${shadowProblems.join(", ")})`,
        metric,
      });
    }
  }

  // 2. Ban unlit MeshBasicMaterial dominating opaque world terrain/structures (diagnostic telemetry for stylized/unlit/voxel/minimalist/neon-vector styles or visual-review-v2).
  if (
    isCraftPreset &&
    (audit.unlitOpaqueWorldTriangleRatio > SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldTriangleRatio ||
      audit.unlitOpaqueWorldMeshRatio > SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldMeshRatio)
  ) {
    const triPct = roundMetric(audit.unlitOpaqueWorldTriangleRatio);
    const meshPct = roundMetric(audit.unlitOpaqueWorldMeshRatio);
    findings.push({
      code: "UNLIT_WORLD_MATERIALS",
      severity: downgradeStylizedHeuristics ? "warning" : "blocking",
      ...(downgradeStylizedHeuristics ? { classification: "diagnostic_telemetry" as const } : {}),
      message: `Unlit MeshBasicMaterial dominates opaque world geometry (triangleRatio=${triPct} > ${SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldTriangleRatio} or meshRatio=${meshPct} > ${SCENE_AUDIT_THRESHOLDS.maxUnlitOpaqueWorldMeshRatio})${stylizedTag}`,
      metric: Math.max(triPct, meshPct),
    });
  }

  // 3. Ban repeated low-poly primitive dressing spam (e.g. 505 icosahedron bushes); downgrade to diagnostic warning for voxel/minimalist/cel/neon-vector/stylized styles or visual-review-v2.
  if (audit.repeatedPrimitiveDressingInstances >= SCENE_AUDIT_THRESHOLDS.maxRepeatedPrimitiveDressingInstances) {
    findings.push({
      code: "PRIMITIVE_DRESSING_SPAM",
      severity: isPixelDiorama || downgradeStylizedHeuristics ? "warning" : "blocking",
      ...(downgradeStylizedHeuristics ? { classification: "diagnostic_telemetry" as const } : {}),
      message: `Repeated low-poly primitive scenery spam detected (${audit.repeatedPrimitiveDressingInstances} instances >= ${SCENE_AUDIT_THRESHOLDS.maxRepeatedPrimitiveDressingInstances})${stylizedTag}`,
      metric: audit.repeatedPrimitiveDressingInstances,
    });
  }
  if (isCraftPreset && audit.foregroundBoxScreenCoverage !== undefined &&
      audit.foregroundBoxScreenCoverage > SCENE_AUDIT_THRESHOLDS.maxForegroundBoxRatio) {
    findings.push({
      code: "PRIMITIVE_DRESSING_SPAM",
      severity: downgradeStylizedHeuristics ? "warning" : "blocking",
      ...(downgradeStylizedHeuristics ? { classification: "diagnostic_telemetry" as const } : {}),
      message: `Plain box geometry covers too much of the gameplay frame (coverage=${audit.foregroundBoxScreenCoverage})${stylizedTag}`,
      metric: audit.foregroundBoxScreenCoverage,
    });
  }
  if (isCraftPreset && (audit.focalGeometry === "missing" || audit.focalGeometry === "plain-box")) {
    const plainBoxStylizedExempt =
      audit.focalGeometry === "plain-box" &&
      (options?.mode === "visual-review-v2" ||
        stylizedStyle === "voxel" ||
        stylizedStyle === "minimalist-geometric");
    findings.push({
      code: "HERO_OR_FLEET_COHESION",
      severity: plainBoxStylizedExempt ? "warning" : "blocking",
      ...(audit.focalGeometry === "missing"
        ? { classification: "hard_technical_defect" as const }
        : plainBoxStylizedExempt
          ? { classification: "diagnostic_telemetry" as const }
          : {}),
      message: audit.focalGeometry === "missing"
        ? "No registered focal object has rendered geometry in the gameplay frame"
        : `The registered focal object is dominated by plain box geometry${plainBoxStylizedExempt ? stylizedTag : ""}`,
    });
  }

  // 4. Require textured lit world surfaces (blocking for wet-asphalt unbound-neon, warning for stylized-cel; pixel-diorama-3d intentionally uses vertex-colored/quantized voxel palettes).
  if (!openWater && !isPixelDiorama && audit.texturedWorldSurfaceCount === 0 && isCraftPreset) {
    findings.push({
      code: "UNTEXTURED_WORLD_SURFACES",
      severity: isUnboundNeon ? "blocking" : "warning",
      message: isUnboundNeon
        ? "Unbound-neon scene has zero textured lit world surfaces (wet asphalt/facades require active texture maps)"
        : "Scene has zero textured lit world surfaces (bind PBR or stylized surface textures to road/terrain/props)",
      metric: 0,
    });
  }

  // 5. Hero framing check (clipped hero or tiny/oversized hero silhouette in camera frustum).
  const isTopDownArena = resolveEffectiveSceneAuditCameraStyle(audit, policy, cameraContext) === "top-down-arena";
  const minHeroWidth = openWater
    ? 0.05
    : isTopDownArena
      ? SCENE_AUDIT_THRESHOLDS.topDownArenaMinHeroViewportWidthRatio
      : SCENE_AUDIT_THRESHOLDS.minHeroViewportWidthRatio;
  if (audit.heroClipped === true) {
    findings.push({
      code: "HERO_FRAMING_OFF",
      severity: "blocking",
      message: `Registered hero bounding box is clipped by camera frustum${audit.heroViewportWidthRatio !== undefined ? ` (widthRatio=${roundMetric(audit.heroViewportWidthRatio)})` : ""}`,
      ...(audit.heroViewportWidthRatio !== undefined ? { metric: roundMetric(audit.heroViewportWidthRatio) } : {}),
    });
  } else if (
    audit.heroViewportWidthRatio !== undefined &&
    (audit.heroViewportWidthRatio < minHeroWidth ||
      audit.heroViewportWidthRatio > SCENE_AUDIT_THRESHOLDS.maxHeroViewportWidthRatio)
  ) {
    const ratio = roundMetric(audit.heroViewportWidthRatio);
    const extreme =
      ratio < (openWater ? 0.025 : SCENE_AUDIT_THRESHOLDS.blockingMinHeroViewportWidthRatio) ||
      ratio > SCENE_AUDIT_THRESHOLDS.blockingMaxHeroViewportWidthRatio;
    findings.push({
      code: "HERO_FRAMING_OFF",
      severity: extreme ? "blocking" : "warning",
      message: `Hero viewport width ratio ${ratio} is outside target framing range [${minHeroWidth}, ${SCENE_AUDIT_THRESHOLDS.maxHeroViewportWidthRatio}]`,
      metric: ratio,
    });
  }

  // 6. Pure 3D gameplay canvas luminance spread (immune to bright HTML HUD spoofing).
  const contrast = sceneAuditContrast(audit, policy);
  if (contrast.spread !== undefined && contrast.spread < contrast.warningMin) {
    const spread = roundMetric(contrast.spread);
    const blocking = spread < contrast.blockingMin;
    findings.push({
      code: "LOW_WORLD_CONTRAST",
      severity: blocking ? "blocking" : "warning",
      message: `Gameplay luminance spread P95-P10 is too flat (${spread} < ${blocking ? contrast.blockingMin : contrast.warningMin})`,
      metric: spread,
    });
  }

  // 7. Off-brief coastal kit check (fail-closed when trusted briefFidelity excludes coastal kit).
  if (policy?.briefFidelity?.excludeCoastalKit && audit.detectedCoastalKitInstances === undefined) {
    findings.push({
      code: "OFF_BRIEF_THEME_KIT",
      severity: "blocking",
      message: `Non-coastal "${policy.briefFidelity.worldTheme}" policy requires coastal-kit audit verification, but detectedCoastalKitInstances was omitted`,
      metric: 0,
    });
  } else {
    const coastalCount = audit.detectedCoastalKitInstances ?? 0;
    if (coastalCount > 0) {
      if (policy?.briefFidelity?.excludeCoastalKit) {
        findings.push({
          code: "OFF_BRIEF_THEME_KIT",
          severity: "blocking",
          message: `Off-brief Mediterranean coastal_kit assets (${coastalCount}) detected in non-coastal "${policy.briefFidelity.worldTheme}" project`,
          metric: coastalCount,
        });
      } else if (policy?.worldTheme && policy.worldTheme !== "coastal") {
        findings.push({
          code: "OFF_BRIEF_THEME_KIT",
          severity: "warning",
          message: `Coastal kit assets (${coastalCount}) detected in "${policy.worldTheme}" scene; verify scenery matches creator brief`,
          metric: coastalCount,
        });
      }
    }
  }

  // 8. Visible seated driver (fail-closed when required) & player/opponent fleet visual cohesion.
  if (policy?.briefFidelity?.requiresVisibleDriver && audit.visibleDriverDetected !== true) {
    findings.push({
      code: "HERO_OR_FLEET_COHESION",
      severity: "blocking",
      message:
        audit.visibleDriverDetected === false
          ? "Creator brief requires a visible driver/character, but no mounted visible driver was detected on the hero vehicle"
          : "Creator brief requires a visible driver/character, but live scene audit did not confirm a visible mounted driver",
      metric: 0,
    });
  }
  // 9. Camera→hero line of sight: opaque world geometry must not hide the player character.
  if (audit.heroOcclusionRatio !== undefined && audit.heroOcclusionRatio >= SCENE_AUDIT_THRESHOLDS.warningMinHeroOcclusionRatio) {
    const ratio = roundMetric(audit.heroOcclusionRatio);
    const blocking = ratio >= SCENE_AUDIT_THRESHOLDS.blockingMinHeroOcclusionRatio;
    findings.push({
      code: "HERO_OCCLUDED",
      severity: blocking ? "blocking" : "warning",
      message: `Hero is hidden behind opaque world geometry (camera→hero ray occlusion ratio=${ratio} >= ${blocking ? SCENE_AUDIT_THRESHOLDS.blockingMinHeroOcclusionRatio : SCENE_AUDIT_THRESHOLDS.warningMinHeroOcclusionRatio}); pull the camera in, raise it, or fade occluders`,
      metric: ratio,
    });
  }
  // 10. HUD / touch-control safe area must not cover the hero.
  if (audit.heroSafeAreaClipped === true) {
    findings.push({
      code: "HERO_SAFE_AREA_CLIPPED",
      severity: "blocking",
      message: "Hero screen silhouette is covered by visible HUD or touch-control overlays; reframe the camera or move HUD into the safe area",
      metric: 1,
    });
  }

  const rivalPrimitiveBlobs = audit.rivalPrimitiveBlobCount ?? 0;
  if (rivalPrimitiveBlobs > 0) {
    const blocking = Boolean(policy?.briefFidelity?.requiresCohesiveFleet);
    findings.push({
      code: "HERO_OR_FLEET_COHESION",
      severity: blocking ? "blocking" : "warning",
      message: `Detected ${rivalPrimitiveBlobs} untextured primitive-style rival vehicle(s); clone the shared vehicle asset with distinct livery so fleet art stays cohesive`,
      metric: rivalPrimitiveBlobs,
    });
  }

  if (options?.mode === "visual-review-v2") {
    return findings.map((finding) => {
      const classification = classifySceneAuditFinding(finding);
      return {
        ...finding,
        classification,
        severity: classification === "diagnostic_telemetry" ? "warning" : finding.severity,
      };
    });
  }

  return findings;
}

/**
 * Normalizes a scene audit viewport report and deterministically recomputes its defects.
 */
export function normalizeSceneAuditViewportReport(
  audit: SceneAuditMetricsInput,
  lookPreset?: LookPresetId | string,
  policy?: SceneAuditPolicy,
  cameraContext?: SceneAuditCameraContext,
  options?: EvaluateSceneAuditOptions,
): SceneAuditViewportReport {
  const defects = evaluateSceneAuditFindings(audit, lookPreset, policy, cameraContext, options);
  return SceneAuditViewportReportSchema.parse({
    schemaVersion: 2,
    ...(audit.viewportId !== undefined ? { viewportId: audit.viewportId } : {}),
    ...(audit.actionFrame !== undefined ? { actionFrame: audit.actionFrame } : {}),
    probeDetected: audit.probeDetected,
    ...(audit.webgpuSubmittedFrames !== undefined ? { webgpuSubmittedFrames: audit.webgpuSubmittedFrames } : {}),
    shadowMapEnabled: audit.shadowMapEnabled,
    activeShadowLightCount: audit.activeShadowLightCount,
    ...(audit.activeLightCount === undefined ? {} : { activeLightCount: audit.activeLightCount }),
    ...(audit.environmentActive === undefined ? {} : { environmentActive: audit.environmentActive }),
    ...(audit.shadingSample ? { shadingSample: audit.shadingSample } : {}),
    ...(audit.roughnessLayers === undefined ? {} : { roughnessLayers: audit.roughnessLayers }),
    ...(audit.contactShadowObserved === undefined ? {} : { contactShadowObserved: audit.contactShadowObserved }),
    ...(audit.modelSurfaces ? { modelSurfaces: audit.modelSurfaces } : {}),
    ...(audit.partStudy ? { partStudy: audit.partStudy } : {}),
    ...(audit.visibleModelSlots ? { visibleModelSlots: audit.visibleModelSlots } : {}),
    ...(audit.visibleModelHashes ? { visibleModelHashes: audit.visibleModelHashes } : {}),
    visibleShadowCasterCount: audit.visibleShadowCasterCount,
    visibleShadowReceiverCount: audit.visibleShadowReceiverCount,
    ...(audit.shadowReceiverDeltaRatio !== undefined
      ? { shadowReceiverDeltaRatio: audit.shadowReceiverDeltaRatio }
      : {}),
    unlitOpaqueWorldMeshRatio: audit.unlitOpaqueWorldMeshRatio,
    unlitOpaqueWorldTriangleRatio: audit.unlitOpaqueWorldTriangleRatio,
    repeatedPrimitiveDressingInstances: audit.repeatedPrimitiveDressingInstances,
    ...(audit.verifiedTrackStructureInstances !== undefined
      ? { verifiedTrackStructureInstances: audit.verifiedTrackStructureInstances }
      : {}),
    texturedWorldSurfaceCount: audit.texturedWorldSurfaceCount,
    ...(audit.focalGeometry !== undefined ? { focalGeometry: audit.focalGeometry } : {}),
    ...(audit.foregroundBoxScreenCoverage !== undefined ? { foregroundBoxScreenCoverage: audit.foregroundBoxScreenCoverage } : {}),
    ...(audit.heroViewportWidthRatio !== undefined
      ? { heroViewportWidthRatio: audit.heroViewportWidthRatio }
      : {}),
    ...(audit.heroClipped !== undefined ? { heroClipped: audit.heroClipped } : {}),
    ...(audit.worldLuminanceSpreadP95P10 !== undefined
      ? { worldLuminanceSpreadP95P10: audit.worldLuminanceSpreadP95P10 }
      : {}),
    ...(audit.heroLuminanceSpreadP95P10 !== undefined
      ? { heroLuminanceSpreadP95P10: audit.heroLuminanceSpreadP95P10 }
      : {}),
    ...(audit.detectedCoastalKitInstances !== undefined
      ? { detectedCoastalKitInstances: audit.detectedCoastalKitInstances }
      : {}),
    ...(audit.visibleDriverDetected !== undefined
      ? { visibleDriverDetected: audit.visibleDriverDetected }
      : {}),
    ...(audit.rivalPrimitiveBlobCount !== undefined
      ? { rivalPrimitiveBlobCount: audit.rivalPrimitiveBlobCount }
      : {}),
    ...(audit.rivalGlbCount !== undefined
      ? { rivalGlbCount: audit.rivalGlbCount }
      : {}),
    ...(audit.heroInSafeArea !== undefined ? { heroInSafeArea: audit.heroInSafeArea } : {}),
    ...(audit.heroSafeAreaClipped !== undefined ? { heroSafeAreaClipped: audit.heroSafeAreaClipped } : {}),
    ...(audit.heroOcclusionRatio !== undefined ? { heroOcclusionRatio: audit.heroOcclusionRatio } : {}),
    ...(audit.cameraStyle !== undefined ? { cameraStyle: audit.cameraStyle } : {}),
    ...(audit.cameraPitchDeg !== undefined ? { cameraPitchDeg: audit.cameraPitchDeg } : {}),
    ...(audit.artStyle !== undefined ? { artStyle: audit.artStyle } : {}),
    defects,
  });
}

/**
 * Aggregates per-viewport scene audit reports into an authoritative SceneAuditSummary.
 */
export function summarizeSceneAudits(
  reports: readonly SceneAuditMetricsInput[],
  lookPreset?: LookPresetId | string,
  policy?: SceneAuditPolicy,
  cameraContext?: SceneAuditCameraContext,
  options?: EvaluateSceneAuditOptions,
): SceneAuditSummary {
  const viewports = reports.slice(0, 3).map((report) => normalizeSceneAuditViewportReport(report, lookPreset, policy, cameraContext, options));
  const probeDetected = viewports.some((vp) => vp.probeDetected);
  const blockingCodes = new Set<SceneAuditDefectCode>();
  const warningCodes = new Set<SceneAuditDefectCode>();
  const defects: SceneAuditFinding[] = [];
  const seenDefectKeys = new Set<string>();

  for (const vp of viewports) {
    for (const finding of vp.defects) {
      if (finding.severity === "blocking") blockingCodes.add(finding.code);
      else warningCodes.add(finding.code);
      const key = `${vp.viewportId ?? "scene"}:${finding.code}:${finding.severity}:${finding.message}`;
      if (!seenDefectKeys.has(key)) {
        seenDefectKeys.add(key);
        defects.push({
          ...finding,
          message: vp.viewportId ? `[${vp.viewportId}] ${finding.message}` : finding.message,
        });
      }
    }
  }

  return SceneAuditSummarySchema.parse({
    schemaVersion: 2,
    probeDetected,
    viewports,
    blockingDefectCodes: [...blockingCodes],
    warningDefectCodes: [...warningCodes],
    defects,
    passed: blockingCodes.size === 0,
  });
}
