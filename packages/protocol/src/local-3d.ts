import { z } from "zod";
import type { GlbRuntimeIntake } from "./media.js";
import { AssetOriginModeSchema } from "./asset-production.js";
import {
  BlenderAssetJobStatusSchema,
  BlenderFailureDetailSchema,
  BlenderLibraryRecipeIdSchema,
  BlenderSandboxModeSchema,
  Local3dBlockedModuleSchema,
  Local3dFailureReasonCodeSchema,
  Local3dFailureRuleIdSchema,
  Local3dModelFailureSubreasonSchema,
  Local3dFailureStageSchema,
  Local3dPythonExceptionTypeSchema,
} from "./blender-production.js";
import { assertSafeRelativePosixPath, isOfflineArtSourcePath } from "./codec.js";

const id = z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/);
export const Local3dSlotIdSchema = z.string().max(120).regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/)
  .refine(value => !value.includes("..") && !value.endsWith("."))
  .refine(value => { try { return assertSafeRelativePosixPath(value) === value; } catch { return false; } });
const nodeName = z.string().min(1).max(200).regex(/^\P{Cc}+$/u);
export const Local3dPreserveNodesSchema = z.array(nodeName).max(256)
  .refine(names => new Set(names).size === names.length);
const uuid = z.string().uuid();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const sourceRefToken = z.string().regex(/^sr_[A-Za-z0-9_-]{16,64}$/);
const previewToken = z.string().regex(/^sp_[A-Za-z0-9_-]{16,64}$/);
const undoToken = z.string().regex(/^su_[A-Za-z0-9_-]{16,64}$/);
const session = z.object({ projectId: id, sessionId: id }).strict();
const category = z.enum(["prop", "character", "vehicle"]);
const number = z.number().finite().min(-1e6).max(1e6);
const color = z.string().regex(/^#[a-fA-F0-9]{6}$/);
const safePosixRelPath = z.string().min(1).max(400).refine(p => {
  try { return assertSafeRelativePosixPath(p) === p; } catch { return false; }
});
const safeArtSourceRelPath = safePosixRelPath.refine(p => isOfflineArtSourcePath(p));
const safeModelRelPath = safePosixRelPath.refine(p => /\.glb$/i.test(p));
const key = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/)
  .refine(value => !Object.hasOwn(Object.prototype, value) && value !== "prototype");
export const Local3dOverridesSchema = z.record(key, z.union([number, color, z.boolean()]))
  .refine(values => Object.keys(values).length > 0 && Object.keys(values).length <= 48);
export const Local3dParamsSchema = z.record(key, z.discriminatedUnion("type", [
  z.object({ type: z.literal("number"), value: number, min: number, max: number }).strict(),
  z.object({ type: z.literal("color"), value: color }).strict(),
  z.object({ type: z.literal("boolean"), value: z.boolean() }).strict(),
])).refine(params => Object.keys(params).length > 0 && Object.keys(params).length <= 48 &&
  Object.values(params).every(p => p.type !== "number" || (p.min < p.max && p.value >= p.min && p.value <= p.max)));
export type Local3dParams = z.infer<typeof Local3dParamsSchema>;

export const ModelSourceOriginSchema = z.enum(["blender", "voxa3d", "cloud", "user-upload", "unknown"]);
export type ModelSourceOrigin = z.infer<typeof ModelSourceOriginSchema>;
export const ModelSourceEditKindSchema = z.enum(["script_refine", "params_only", "visual_remake_only", "none"]);
export type ModelSourceEditKind = z.infer<typeof ModelSourceEditKindSchema>;
export const ModelSourceReasonCodeSchema = z.enum([
  "verified_workshop_recipe",
  "verified_blender_provenance",
  "verified_blender_library_recipe",
  "verified_legacy_blender_script",
  "blend_only_no_script",
  "inline_script_missing",
  "script_tampered",
  "script_incompatible",
  "script_too_large_for_text_edit",
  "unverified_duplicate_or_copy",
  "snapshot_disk_mismatch",
  "missing_file",
  "policy_blocked",
  "cloud_generated",
  "user_uploaded",
  "conflicting_evidence",
  "no_verified_evidence",
]);
export type ModelSourceReasonCode = z.infer<typeof ModelSourceReasonCodeSchema>;

export const BlenderSourceProvenanceSchema = z.object({
  schemaVersion: z.literal(1),
  assetId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
  version: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/),
  origin: z.literal("blender"),
  track: z.literal("blender-managed"),
  jobId: z.string().min(1).max(120),
  jobKey: sha256,
  slotId: Local3dSlotIdSchema,
  mode: z.enum(["sandboxed-script", "parametric-library"]),
  originMode: AssetOriginModeSchema,
  seed: z.number().int().refine(Number.isSafeInteger),
  recipeId: BlenderLibraryRecipeIdSchema.optional(),
  recipeVersion: z.string().min(1).max(120).optional(),
  scriptRelPath: safeArtSourceRelPath.optional(),
  scriptSourceSha256: sha256.optional(),
  originalScriptPath: safePosixRelPath.optional(),
  params: z.object({
    actual: z.record(z.string(), z.unknown()),
    supported: z.record(z.string(), z.unknown()).optional(),
    ignored: z.array(z.string()).optional(),
    editable: Local3dParamsSchema.optional(),
  }).strict(),
  inputs: z.array(z.object({
    name: z.string().min(1).max(80),
    relPath: safeArtSourceRelPath,
    sha256Hex: sha256,
    originalPath: safePosixRelPath.optional(),
    bytes: z.number().int().nonnegative(),
  }).strict()).max(32),
  preserveNodes: Local3dPreserveNodesSchema,
  coordinateConvention: z.object({
    upAxis: z.enum(["Z", "Y"]),
    forwardAxis: z.enum(["-Y", "-Z", "+Y", "+Z"]),
    units: z.literal("meters"),
    groundedAtZ0: z.boolean(),
  }).strict(),
  toolVersions: z.object({
    blenderVersion: z.string().min(1).max(120),
    optimizerVersion: z.string().min(1).max(120),
    runnerVersion: z.string().min(1).max(120),
    platform: z.string().min(1).max(64),
  }).strict(),
  category,
  purpose: z.object({
    role: z.string().min(1).max(64),
    profile: z.string().min(1).max(64),
    archetype: z.string().min(1).max(64).optional(),
  }).strict(),
  budget: z.object({
    lod0MaxTris: z.number().int().positive(),
    lod1MaxTris: z.number().int().positive(),
    lod2MaxTris: z.number().int().positive(),
    maxOutputBytes: z.number().int().positive(),
    preserveArticulatedNodes: z.boolean(),
  }).strict(),
  policy: z.object({
    policyDigest: z.string().min(1).max(256).nullable(),
    sandboxMode: BlenderSandboxModeSchema,
    offlineOnly: z.boolean(),
  }).strict(),
  source: z.object({
    licenseProvenance: z.string().min(1).max(400),
    originMode: AssetOriginModeSchema,
  }).strict(),
  artifacts: z.object({
    primaryGlbRelPath: safePosixRelPath,
    primaryGlbSha256Hex: sha256,
    rawGlbRelPath: safePosixRelPath.optional(),
    rawGlbSha256Hex: sha256.optional(),
    rawBlendRelPath: safePosixRelPath.optional(),
    rawBlendSha256Hex: sha256.optional(),
    lodEntries: z.array(z.object({
      lodTier: z.string().min(1).max(64),
      glbRelPath: safePosixRelPath,
      glbSha256Hex: sha256,
      triangleCount: z.number().int().nonnegative(),
      materialCount: z.number().int().nonnegative(),
    }).strict()).min(1).max(64),
    runtimeDerivatives: z.array(z.object({
      glbRelPath: safePosixRelPath,
      glbSha256Hex: sha256,
      actorContractRelPath: safePosixRelPath.optional(),
      transformSteps: z.array(z.string().min(1).max(120)).max(32).optional(),
    }).strict()).max(32).optional(),
    artifactDigestHex: sha256,
  }).strict(),
  createdAtIso: z.string().datetime(),
}).strict();
export type BlenderSourceProvenance = z.infer<typeof BlenderSourceProvenanceSchema>;

export const Local3dCapabilityRequestSchema = session.optional();
export const Local3dProjectIdSchema = id;
export const ResolveModelSourceRequestSchema = session.extend({
  relPath: safeModelRelPath,
  sourceRev: sha256.optional(),
}).strict();
export type ResolveModelSourceRequest = z.infer<typeof ResolveModelSourceRequestSchema>;

const snapshot = z.object({ workspaceRelPath: z.string().max(256).regex(/^assets\/.+\.(png|jpe?g|webp)$/i)
  .refine(p => { try { return assertSafeRelativePosixPath(p) === p; } catch { return false; } }) }).strict();
const local = z.object({ sourceFilePath: z.string().min(1).max(1024).regex(/\.(png|jpe?g|webp)$/i)
  .refine(p => !p.includes("\0") && !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(p)) }).strict();
const inlineDataUrl = z.object({
  dataUrl: z.string().min(22).max(14_000_000).regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/i),
}).strict();
const slotContext = z.object({ slotId: Local3dSlotIdSchema }).strict().optional();
export const Local3dReferenceCheckSchema = session.extend({ slotContext });
const base = session.extend({
  idempotencyKey: id, category, prompt: z.string().max(8000),
  parentCandidateId: uuid.optional(),
  parentAssetRelPath: z.string().regex(/^assets\/models\/local-[a-f0-9]{32}-v1\.glb$/).optional(),
  parentSourceRef: sourceRefToken.optional(),
  editInstruction: z.string().trim().min(1).max(4000).optional(),
  paramOverrides: Local3dOverridesSchema.optional(),
  slotContext,
});
function validEdit(r: z.infer<typeof base> & { referenceImage?: unknown }) {
  const parentCount =
    Number(Boolean(r.parentCandidateId)) +
    Number(Boolean(r.parentAssetRelPath)) +
    Number(Boolean(r.parentSourceRef));
  if (parentCount > 1) return false;
  if (parentCount === 1) return Boolean(r.editInstruction) !== Boolean(r.paramOverrides) &&
    !(r.referenceImage && r.paramOverrides);
  return !r.editInstruction && !r.paramOverrides && Boolean(r.prompt.trim() || r.referenceImage);
}
export const StartLocal3dRequestSchema = base.extend({ referenceImage: z.union([snapshot, local, inlineDataUrl]).optional() }).refine(validEdit);
export const Local3dWorkerStartSchema = base.extend({ referenceImage: z.union([snapshot,
  z.object({ dataBase64: z.string().max(14_000_000).regex(/^[A-Za-z0-9+/]+={0,2}$/) }).strict(),
]).optional() }).refine(validEdit);
export const ReadLocal3dRequestSchema = session.extend({ candidateId: uuid, includeGlb: z.boolean().optional() });
export const ReadLocal3dOriginalRequestSchema = session.extend({ candidateId: uuid, includeGlb: z.boolean().optional() }).strict();
export const PrepareLocal3dSlotPreviewRequestSchema = session.extend({
  candidateId: uuid,
  slotId: Local3dSlotIdSchema,
  expectedRootGlbSha256: sha256,
  sourceRev: sha256.optional(),
}).strict();
export const CancelLocal3dRequestSchema = session.extend({ jobId: uuid });
export const DiscardLocal3dRequestSchema = session.extend({ candidateId: uuid });
export const AdoptLocal3dDispositionSchema = z.enum(["save_new", "replace_slot"]);
export type AdoptLocal3dDisposition = z.infer<typeof AdoptLocal3dDispositionSchema>;
export const AdoptLocal3dRequestSchema = DiscardLocal3dRequestSchema.extend({
  expectedRevision: z.number().int().safe().nonnegative(), expectedCasVersion: z.number().int().safe().nonnegative(),
  writeToken: id, category, saveAsNew: z.boolean().optional(), saveAsStatic: z.boolean().optional(),
  disposition: AdoptLocal3dDispositionSchema.optional(),
  slotId: Local3dSlotIdSchema.optional(),
  previewToken: previewToken.optional(),
}).strict().refine(r => {
  const mode = r.disposition ?? "save_new";
  if (mode === "replace_slot") {
    return Boolean(r.slotId && r.previewToken && !r.saveAsNew && !r.saveAsStatic);
  }
  return !r.previewToken && !r.slotId;
});
export const UndoLocal3dSlotReplaceRequestSchema = session.extend({
  undoToken,
  expectedRevision: z.number().int().safe().nonnegative(),
  expectedCasVersion: z.number().int().safe().nonnegative(),
  writeToken: id,
}).strict();
export type StartLocal3dRequest = z.infer<typeof StartLocal3dRequestSchema>;
export type Local3dWorkerStart = z.infer<typeof Local3dWorkerStartSchema>;
export type ReadLocal3dRequest = z.infer<typeof ReadLocal3dRequestSchema>;
export type ReadLocal3dOriginalRequest = z.infer<typeof ReadLocal3dOriginalRequestSchema>;
export type PrepareLocal3dSlotPreviewRequest = z.infer<typeof PrepareLocal3dSlotPreviewRequestSchema>;
export type CancelLocal3dRequest = z.infer<typeof CancelLocal3dRequestSchema>;
export type DiscardLocal3dRequest = z.infer<typeof DiscardLocal3dRequestSchema>;
export type AdoptLocal3dRequest = z.infer<typeof AdoptLocal3dRequestSchema>;
export type UndoLocal3dSlotReplaceRequest = z.infer<typeof UndoLocal3dSlotReplaceRequestSchema>;

export interface ResolveModelSourceResult {
  readonly relPath: string;
  readonly sourceRev: string | null;
  readonly glbSha256?: string;
  readonly origin: ModelSourceOrigin;
  readonly providerName?: string;
  readonly editKind: ModelSourceEditKind;
  readonly sourceRef?: string;
  readonly params?: Local3dParams;
  readonly category?: StartLocal3dRequest["category"];
  readonly slotIds: readonly string[];
  readonly canReplaceSlot: boolean;
  readonly reasonCode?: ModelSourceReasonCode;
  readonly editLimitBytes?: number;
  readonly recipeId?: string;
}

export interface Local3dRootTarget {
  readonly assetRelPath: string;
  readonly glbSha256: string;
  readonly sourceRev: string;
  readonly category: StartLocal3dRequest["category"];
  readonly slotIds: readonly string[];
  readonly canReplaceSlot: boolean;
  readonly editKind: ModelSourceEditKind;
  readonly recipeId?: string;
}

export interface Local3dOriginalResult {
  readonly projectId: string;
  readonly sessionId: string;
  readonly candidateId: string;
  readonly rootAssetRelPath: string;
  readonly rootGlbSha256: string;
  readonly rootSourceRev: string;
  readonly category: StartLocal3dRequest["category"];
  readonly slotIds: readonly string[];
  readonly canReplaceSlot: boolean;
  readonly stats?: Local3dStats;
  readonly glbBase64?: string;
}

export interface Local3dModel {
  activeModelLabel?: string;
  modelDataLocality: "remote" | "local" | "unknown";
  supportsInlineImages: boolean;
}
export interface Local3dCapabilities extends Local3dModel {
  eligible: boolean;
  reasonCode: "ready" | "probing" | "no_blender" | "no_gltf_exporter" | "sandbox_unsupported" |
    "sandbox_unverified" | "no_chat_model" | "policy_blocked";
  blenderVersion?: string;
  sandboxMode?: string;
  canConvertBlend: boolean;
}
export const Local3dDiagnosticIdSchema = z.string().regex(/^l3d_[a-f0-9]{8}$/);
export type Local3dDiagnosticId = z.infer<typeof Local3dDiagnosticIdSchema>;

const STRICT_LOCAL_3D_VERSION_RE =
  /^(?:unknown|\d{1,4}(?:\.\d{1,4}){1,3}(?:-(?:alpha|beta|rc|dev|preview|nightly)(?:[.-]?\d{1,4})?)?)$/i;
export const Local3dStrictVersionSchema = z.string().min(1).max(48).regex(STRICT_LOCAL_3D_VERSION_RE);

export const Local3dIntakeIssueSchema = z.enum([
  "not-self-contained",
  "no-drawable-geometry",
  "triangle-budget",
  "byte-budget",
  "texture-dimension-budget",
  "missing-humanoid-rig",
  "missing-independent-wheels",
  "unverified-compressed-geometry",
  "invalid-skinning",
  "unsupported-skinning-influences",
]);
export type Local3dIntakeIssue = z.infer<typeof Local3dIntakeIssueSchema>;

const durationMs = z.number().int().nonnegative().max(86_400_000);
export const Local3dStageDurationsSchema = z.object({
  capability: durationMs.optional(),
  model_generation: durationMs.optional(),
  static_check: durationMs.optional(),
  blender_exec: durationMs.optional(),
  output_scan: durationMs.optional(),
  pbr_bake: durationMs.optional(),
  lod_optimize: durationMs.optional(),
  intake: durationMs.optional(),
  publish: durationMs.optional(),
  cleanup: durationMs.optional(),
}).strict();
export type Local3dStageDurations = z.infer<typeof Local3dStageDurationsSchema>;

export const Local3dResourceCountsSchema = z.object({
  modelCalls: z.number().int().nonnegative().max(64).optional(),
  repairRounds: z.number().int().nonnegative().max(16).optional(),
  outputFiles: z.number().int().nonnegative().max(1024).optional(),
  totalBytes: z.number().int().nonnegative().max(2_147_483_647).optional(),
  triangles: z.number().int().nonnegative().max(10_000_000).optional(),
  materials: z.number().int().nonnegative().max(4096).optional(),
}).strict();
export type Local3dResourceCounts = z.infer<typeof Local3dResourceCountsSchema>;

/** One UTF-8 budget for isolated model responses, patches and verified workshop scripts. */
export const LOCAL_3D_RESPONSE_LIMIT_BYTES = 1024 * 1024;

// Only configuration identifiers may be included. Omit custom labels, paths and URLs.
export const Local3dModelFailureSchema = z.object({
  modelSubreason: Local3dModelFailureSubreasonSchema,
  modelProvider: z.enum(["codex-cli", "claude-code", "acp-cli", "pi-byok"]).optional(),
  modelId: z.string().max(96).regex(/^(?:gpt|o[134]|codex|claude|sonnet|opus|haiku|gemini|deepseek|qwen|glm|llama|mistral|grok)[a-z0-9]*(?:[._-][a-z0-9]+)*$/i).optional(),
  reasoningEffort: z.enum(["off", "none", "minimal", "low", "medium", "high", "xhigh", "max"]).optional(),
  timedOut: z.boolean().optional(),
  timeoutMs: durationMs.optional(),
  httpStatus: z.number().int().min(100).max(599).optional(),
  outputBytes: z.number().int().nonnegative().safe().optional(),
  signalName: z.enum(["SIGABRT", "SIGALRM", "SIGBUS", "SIGFPE", "SIGHUP", "SIGILL", "SIGINT",
    "SIGKILL", "SIGPIPE", "SIGQUIT", "SIGSEGV", "SIGTERM", "SIGTRAP", "SIGXCPU", "SIGXFSZ",
    "SIGUSR1", "SIGUSR2", "SIGSYS", "SIGBREAK"]).optional(),
  exitCode: BlenderFailureDetailSchema.shape.exitCode,
}).strict();
export type Local3dModelFailure = z.infer<typeof Local3dModelFailureSchema>;

/** Reconstruct at the IPC boundary. Never transport the provider exception or its message. */
export class Local3dModelError extends Error {
  readonly failureDetail: Local3dFailureDetail;
  readonly errorCode: "MODEL_TIMEOUT" | "RESPONSE_LIMIT" | "LOCAL_3D_MODEL_FAILED";
  constructor(readonly modelFailure: Local3dModelFailure) {
    const reasonCode = modelFailure.modelSubreason === "response_limit" ? "RESPONSE_LIMIT"
      : modelFailure.modelSubreason === "model_timeout" ? "MODEL_TIMEOUT" : "LOCAL_3D_MODEL_FAILED";
    super(reasonCode);
    this.name = "Local3dModelError";
    this.errorCode = reasonCode;
    this.failureDetail = { stage: "model_generation", reasonCode, ...modelFailure };
  }
}

const modelFields = Local3dModelFailureSchema.partial().shape;
// Preserve only the last redacted cause sent for repair, never the script or repair prompt.
const repairCause = BlenderFailureDetailSchema.extend({
  editField: z.enum(["params", "baseHash", "old", "replacement", "conflict", "object"]).optional(),
  receiptStatus: BlenderAssetJobStatusSchema.optional(),
  intakeIssues: z.array(Local3dIntakeIssueSchema).max(16).optional(),
}).strict();
export const Local3dFailureDetailSchema = repairCause.extend({
  ...modelFields,
  diagnosticId: Local3dDiagnosticIdSchema.optional(),
  repairCause: repairCause.optional(),
  attempt: z.number().int().positive().max(16).optional(),
  category: category.optional(),
  blenderVersion: Local3dStrictVersionSchema.optional(),
  elapsedMs: durationMs.optional(),
  remainingBudgetMs: durationMs.optional(),
  stageDurationsMs: Local3dStageDurationsSchema.optional(),
  resourceCounts: Local3dResourceCountsSchema.optional(),
  cleanupFailed: z.boolean().optional(),
}).strict();
export type Local3dFailureDetail = z.infer<typeof Local3dFailureDetailSchema>;

export const Local3dLastFailureRecordSchema = z.object({
  schemaVersion: z.literal(1),
  diagnosticId: Local3dDiagnosticIdSchema,
  recordedAt: z.string().datetime(),
  expiresAt: z.string().datetime(),
  appVersion: Local3dStrictVersionSchema,
  blenderVersion: Local3dStrictVersionSchema,
  category: z.union([category, z.literal("unknown")]),
  errorCode: z.string().regex(/^[A-Z0-9_]{1,80}$/),
  stage: Local3dFailureStageSchema,
  reasonCode: Local3dFailureReasonCodeSchema,
  repairCause: repairCause.optional(),
  ruleId: Local3dFailureRuleIdSchema.optional(),
  blockedModule: Local3dBlockedModuleSchema.optional(),
  receiptStatus: BlenderAssetJobStatusSchema.optional(),
  exceptionType: Local3dPythonExceptionTypeSchema.optional(),
  lineNumber: z.number().int().positive().max(1_000_000).optional(),
  ...modelFields,
  attempt: z.number().int().positive().max(16).optional(),
  elapsedMs: durationMs.optional(),
  remainingBudgetMs: durationMs.optional(),
  stageDurationsMs: Local3dStageDurationsSchema.optional(),
  resourceCounts: Local3dResourceCountsSchema.optional(),
  intakeIssues: z.array(Local3dIntakeIssueSchema).max(16).optional(),
  cleanupFailed: z.boolean().optional(),
}).strict();
export type Local3dLastFailureRecord = z.infer<typeof Local3dLastFailureRecordSchema>;

export const Local3dProgressSchema = session.extend({
  jobId: uuid, candidateId: uuid, sequence: z.number().int().positive(),
  stage: z.enum(["probing", "queued", "authoring_script", "running_blender", "baking_pbr",
    "optimizing_lods", "repairing", "inspecting_mesh", "preview_ready", "failed", "cancelled"]),
  errorCode: z.string().regex(/^[A-Z0-9_]{1,80}$/).optional(),
  failureDetail: Local3dFailureDetailSchema.optional(),
}).strict();
export type Local3dProgress = z.infer<typeof Local3dProgressSchema>;

const vec3Tuple = z.tuple([number, number, number]);
export const Local3dMeshChecksSchema = z.object({
  zeroAreaFaces: z.number().int().nonnegative(),
  invalidNormals: z.number().int().nonnegative(),
  mirroredPrimitives: z.number().int().nonnegative(),
  inconsistentEdges: z.number().int().nonnegative(),
  inwardClosedComponents: z.number().int().nonnegative(),
  openComponents: z.number().int().nonnegative(),
}).strict();
export const Local3dStatsSchema = z.object({
  sha256,
  intake: z.object({
    profile: z.enum(["static", "animated-humanoid", "articulated-vehicle"]),
    status: z.enum(["eligible-for-scene-review", "source-only"]),
    issues: z.array(Local3dIntakeIssueSchema),
    actual: z.object({
      triangles: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
      textures: z.number().int().nonnegative(),
      mappedHumanoidCoverage: z.number().finite().nonnegative(),
      jointCount: z.number().int().nonnegative(),
      animationClips: z.number().int().nonnegative(),
      wheelNodes: z.number().int().nonnegative(),
      hasUsableHumanoidRig: z.boolean(),
      animationReadiness: z.enum(["clips", "rigged-no-clips", "static"]).optional(),
    }).strict(),
    budget: z.object({
      triangles: z.number().int().nonnegative(),
      bytes: z.number().int().nonnegative(),
      maxTextureDimension: z.number().int().positive().optional(),
    }).strict(),
    sceneReviewRequired: z.literal(true),
  }).strict(),
  mesh: Local3dMeshChecksSchema,
  size: vec3Tuple,
  grounded: z.boolean(),
  materials: z.number().int().nonnegative(),
  playableClips: z.number().int().nonnegative(),
  nodeNames: Local3dPreserveNodesSchema,
  nodes: z.array(z.object({
    name: nodeName,
    translation: vec3Tuple,
    scale: vec3Tuple,
  }).strict()).max(256),
  pose: z.enum(["t-pose", "other", "unknown"]).optional(),
}).strict();
export const Local3dRootTargetSchema = z.object({
  assetRelPath: safeModelRelPath,
  glbSha256: sha256,
  sourceRev: sha256,
  category,
  slotIds: z.array(Local3dSlotIdSchema).max(32),
  canReplaceSlot: z.boolean(),
  editKind: ModelSourceEditKindSchema,
  recipeId: z.string().min(1).max(120).optional(),
}).strict();
export const Local3dCandidateSchema = Local3dProgressSchema.extend({
  activeModelLabel: z.string().min(1).max(160).optional(),
  modelDataLocality: z.enum(["remote", "local", "unknown"]),
  supportsInlineImages: z.boolean(),
  category,
  expectedRevision: z.number().int().safe().nonnegative(),
  expectedCasVersion: z.number().int().safe().nonnegative(),
  modelCalls: z.number().int().nonnegative(),
  adoptable: z.boolean(),
  staticAdoptable: z.boolean().optional(),
  params: Local3dParamsSchema.optional(),
  stats: Local3dStatsSchema.optional(),
  before: Local3dStatsSchema.optional(),
  original: Local3dStatsSchema.optional(),
  parentCandidateId: uuid.optional(),
  parentAssetRelPath: z.string().regex(/^assets\/models\/local-[a-f0-9]{32}-v1\.glb$/).optional(),
  parentSourceRef: sourceRefToken.optional(),
  rootTarget: Local3dRootTargetSchema.optional(),
  glbBase64: z.string().optional(),
}).strict();
export interface Local3dMeshChecks {
  zeroAreaFaces: number;
  invalidNormals: number;
  mirroredPrimitives: number;
  inconsistentEdges: number;
  inwardClosedComponents: number;
  openComponents: number;
}
export interface Local3dStats {
  sha256: string;
  intake: GlbRuntimeIntake;
  mesh: Local3dMeshChecks;
  size: [number, number, number];
  grounded: boolean;
  materials: number;
  playableClips: number;
  nodeNames: string[];
  nodes: Array<{ name: string; translation: [number, number, number]; scale: [number, number, number] }>;
  pose?: "t-pose" | "other" | "unknown";
}
export interface Local3dCandidate extends Local3dProgress, Local3dModel {
  category: StartLocal3dRequest["category"];
  expectedRevision: number;
  expectedCasVersion: number;
  modelCalls: number;
  /** Geometry and pose eligibility. Host still checks preview receipt, policy and version on adoption. */
  adoptable: boolean;
  /** Save a separate static model without satisfying or modifying a bound slot. */
  staticAdoptable?: boolean;
  params?: Local3dParams;
  stats?: Local3dStats;
  before?: Local3dStats;
  original?: Local3dStats;
  parentCandidateId?: string;
  parentAssetRelPath?: string;
  parentSourceRef?: string;
  rootTarget?: Local3dRootTarget;
  glbBase64?: string;
}
export const Local3dSlotPreviewStatusSchema = z.enum(["compatible", "incompatible"]);
export type Local3dSlotPreviewStatus = z.infer<typeof Local3dSlotPreviewStatusSchema>;

export const Local3dSlotPreviewIssueSchema = z.enum([
  "slot_not_found",
  "slot_path_shared",
  "root_target_mismatch",
  "root_hash_mismatch",
  "source_rev_mismatch",
  "candidate_not_ready",
  "missing_independent_wheels",
  "missing_humanoid_rig",
  "pose_not_t_pose",
  "missing_required_animations",
  "bounds_aspect_mismatch",
  "grounding_mismatch",
  "triangle_budget",
  "byte_budget",
  "intake_not_eligible",
  "policy_blocked",
]);
export type Local3dSlotPreviewIssue = z.infer<typeof Local3dSlotPreviewIssueSchema>;

export interface Local3dSlotPreviewMetrics {
  readonly beforeSize?: readonly [number, number, number];
  readonly afterSize: readonly [number, number, number];
  readonly scaleRatio?: readonly [number, number, number];
  readonly beforeTriangles?: number;
  readonly afterTriangles: number;
  readonly triangleDelta?: number;
  readonly beforeGrounded?: boolean;
  readonly afterGrounded: boolean;
  readonly orientationChecked: boolean;
  readonly wheelNodesBefore?: number;
  readonly wheelNodesAfter?: number;
  readonly pose?: "t-pose" | "other" | "unknown";
}

export interface Local3dSlotPreviewResult {
  readonly projectId: string;
  readonly sessionId: string;
  readonly candidateId: string;
  readonly slotId: string;
  readonly slotLabel?: string;
  readonly targetRelPath: string;
  readonly compatible: boolean;
  readonly status: Local3dSlotPreviewStatus;
  readonly previewToken?: string;
  readonly issues: readonly Local3dSlotPreviewIssue[];
  readonly metrics: Local3dSlotPreviewMetrics;
  readonly rootGlbSha256: string;
  readonly candidateGlbSha256: string;
  readonly sourceRev: string;
  readonly expiresAtIso?: string;
}

export interface StartLocal3dResult { jobId: string; candidateId: string; queued: boolean }
export interface AdoptLocal3dResult {
  committed: boolean;
  revision?: number;
  workspaceSyncPending: boolean;
  assetRelPath?: string;
  adoptedRelPath?: string;
  sha256?: string;
  disposition?: AdoptLocal3dDisposition;
  replacedSlotId?: string;
  undoToken?: string;
}
export interface UndoLocal3dSlotReplaceResult {
  committed: boolean;
  revision?: number;
  workspaceSyncPending: boolean;
  restoredSlotId?: string;
  restoredRelPath?: string;
  restoredSha256?: string;
}
export interface Local3dApi {
  getLocal3dCapabilities(projectId?: string): Promise<Local3dCapabilities>;
  resolveModelSource(req: ResolveModelSourceRequest): Promise<ResolveModelSourceResult>;
  startLocal3d(req: StartLocal3dRequest): Promise<StartLocal3dResult>;
  readLocal3d(req: ReadLocal3dRequest): Promise<Local3dCandidate>;
  readLocal3dOriginal(req: ReadLocal3dOriginalRequest): Promise<Local3dOriginalResult>;
  prepareLocal3dSlotPreview(req: PrepareLocal3dSlotPreviewRequest): Promise<Local3dSlotPreviewResult>;
  cancelLocal3d(req: CancelLocal3dRequest): Promise<void>;
  discardLocal3d(req: DiscardLocal3dRequest): Promise<void>;
  adoptLocal3d(req: AdoptLocal3dRequest): Promise<AdoptLocal3dResult>;
  undoLocal3dSlotReplace(req: UndoLocal3dSlotReplaceRequest): Promise<UndoLocal3dSlotReplaceResult>;
  onLocal3dProgress(listener: (progress: Local3dProgress) => void): () => void;
}
