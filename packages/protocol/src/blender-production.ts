import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import {
  AssetOriginModeSchema,
  EnvironmentSlotManifestEntrySchema,
  type AssetOriginMode,
} from "./asset-production.js";
import { assertSafeRelativePosixPath, canonicalJson, isValidSha256Hex } from "./codec.js";

const SafeRelativePosixPathSchema = z.string().refine((value) => {
  try {
    return assertSafeRelativePosixPath(value) === value;
  } catch {
    return false;
  }
}, "Expected a safe workspace-relative POSIX path");

const SafeSeedSchema = z
  .number()
  .int()
  .refine(Number.isSafeInteger, "Seed must be a safe integer");

export const DEFAULT_BLENDER_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
export const MAX_BLENDER_OUTPUT_BYTES = 512 * 1024 * 1024;
export const DEFAULT_BLENDER_WALL_CLOCK_SEC = 600;
export const MAX_BLENDER_WALL_CLOCK_SEC = 600;
export const DEFAULT_BLENDER_LOD0_MAX_TRIS = 100_000;
export const DEFAULT_BLENDER_LOD1_MAX_TRIS = 35_000;
export const DEFAULT_BLENDER_LOD2_MAX_TRIS = 10_000;

export const BlenderSandboxModeSchema = z.enum([
  "library-only",
  "os-sandbox-verified",
  "unavailable",
]);
export type BlenderSandboxMode = z.infer<typeof BlenderSandboxModeSchema>;

export const BlenderSandboxEngineSchema = z.enum([
  "macos-seatbelt",
  "linux-bwrap",
  "windows-appcontainer",
  "container-runner",
  "none",
]);
export type BlenderSandboxEngine = z.infer<typeof BlenderSandboxEngineSchema>;

export const BlenderSandboxVerificationSchema = z
  .object({
    verifiedAtIso: z.string().datetime(),
    platform: z.string().trim().min(1).max(64),
    engine: BlenderSandboxEngineSchema,
    denyHomeRead: z.boolean(),
    denyNetwork: z.boolean(),
    denySubprocess: z.boolean(),
    writeScopedToOutput: z.boolean(),
    details: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();
export type BlenderSandboxVerification = z.infer<typeof BlenderSandboxVerificationSchema>;

export const BlenderLibraryRecipeIdSchema = z.enum([
  "hero-sports-car-lod0",
  "hero-character-rigged",
  "architectural-facade-block",
  "street-prop-hero",
  "terrain-cliff-setpiece",
]);
export type BlenderLibraryRecipeId = z.infer<typeof BlenderLibraryRecipeIdSchema>;

export const BlenderCapabilityReportSchema = z
  .object({
    available: z.boolean(),
    executablePath: z.string().trim().min(1).max(1024).optional(),
    version: z.string().trim().min(1).max(120).optional(),
    gltfExporterAvailable: z.boolean(),
    sandboxMode: BlenderSandboxModeSchema,
    sandboxVerification: BlenderSandboxVerificationSchema.optional(),
    verificationStatus: z.enum(["pending", "verifying", "verified", "failed", "unsupported"]).optional(),
    sandboxPolicyHash: z.string().refine(isValidSha256Hex).optional(),
    supportedRecipes: z.array(BlenderLibraryRecipeIdSchema).max(32),
    maxConcurrency: z.number().int().min(1).max(4),
    defaultWallClockSec: z.number().int().min(30).max(MAX_BLENDER_WALL_CLOCK_SEC),
    reason: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type BlenderCapabilityReport = z.infer<typeof BlenderCapabilityReportSchema>;

export const BlenderJobModeSchema = z.enum(["parametric-library", "sandboxed-script"]);
export type BlenderJobMode = z.infer<typeof BlenderJobModeSchema>;

export const BlenderLodTargetsSchema = z
  .object({
    lod0MaxTris: z.number().int().positive().max(200_000).default(DEFAULT_BLENDER_LOD0_MAX_TRIS),
    lod1MaxTris: z.number().int().positive().max(200_000).optional(),
    lod2MaxTris: z.number().int().positive().max(200_000).optional(),
    preserveArticulatedNodes: z.boolean().default(true),
  })
  .strict()
  .transform(targets => {
    const lod1MaxTris = targets.lod1MaxTris ?? Math.min(targets.lod0MaxTris, DEFAULT_BLENDER_LOD1_MAX_TRIS);
    const lod2MaxTris = targets.lod2MaxTris ?? Math.min(lod1MaxTris, DEFAULT_BLENDER_LOD2_MAX_TRIS);
    return { ...targets, lod1MaxTris, lod2MaxTris };
  })
  .superRefine((targets, ctx) => {
    if (targets.lod0MaxTris < targets.lod1MaxTris) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "lod0MaxTris must be >= lod1MaxTris",
      });
    }
    if (targets.lod1MaxTris < targets.lod2MaxTris) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "lod1MaxTris must be >= lod2MaxTris",
      });
    }
  });
export type BlenderLodTargets = z.infer<typeof BlenderLodTargetsSchema>;

export const BlenderAssetJobOrderSchema = z
  .object({
    jobId: z.string().trim().min(1).max(120),
    slotId: z.string().trim().min(1).max(120),
    mode: BlenderJobModeSchema,
    originMode: AssetOriginModeSchema,
    seed: SafeSeedSchema,
    recipeId: BlenderLibraryRecipeIdSchema.optional(),
    recipeParams: z.record(z.string(), z.unknown()).optional(),
    scriptSourceSha256: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
    inputAssetHashes: z.record(z.string().min(1), z.string().min(1)).optional(),
    lodTargets: BlenderLodTargetsSchema.optional(),
    preserveNodes: z.array(z.string().trim().min(1).max(200)).max(256).optional(),
    wallClockLimitSec: z
      .number()
      .int()
      .min(30)
      .max(MAX_BLENDER_WALL_CLOCK_SEC)
      .default(DEFAULT_BLENDER_WALL_CLOCK_SEC),
    maxOutputBytes: z
      .number()
      .int()
      .positive()
      .max(MAX_BLENDER_OUTPUT_BYTES)
      .default(DEFAULT_BLENDER_MAX_OUTPUT_BYTES),
    offlineOnly: z.boolean().default(true),
  })
  .strict()
  .superRefine((order, ctx) => {
    if (order.mode === "parametric-library" && order.recipeId === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["recipeId"],
        message: 'BlenderAssetJobOrder with mode="parametric-library" requires recipeId',
      });
    }
    if (order.mode === "sandboxed-script" && order.scriptSourceSha256 === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["scriptSourceSha256"],
        message: 'BlenderAssetJobOrder with mode="sandboxed-script" requires scriptSourceSha256',
      });
    }
  });
export type BlenderAssetJobOrder = z.infer<typeof BlenderAssetJobOrderSchema>;

export const BlenderAssetValidationSummarySchema = z
  .object({
    zeroExternalUris: z.boolean(),
    zeroSymlinkEscapes: z.boolean(),
    boundsFinite: z.boolean(),
    dracoVerified: z.boolean(),
    preservedNodeNames: z.array(z.string().trim().min(1).max(200)),
    animationClipsVerified: z.boolean(),
    licenseProvenance: z.string().trim().min(1).max(400),
  })
  .strict();
export type BlenderAssetValidationSummary = z.infer<typeof BlenderAssetValidationSummarySchema>;

export const BlenderAssetJobStatusSchema = z.enum([
  "completed",
  "failed",
  "cancelled",
  "timed_out",
  "sandbox_rejected",
]);
export type BlenderAssetJobStatus = z.infer<typeof BlenderAssetJobStatusSchema>;

export const Local3dFailureStageSchema = z.enum([
  "capability",
  "model_generation",
  "static_check",
  "blender_exec",
  "output_scan",
  "pbr_bake",
  "lod_optimize",
  "intake",
  "publish",
  "cleanup",
]);
export type Local3dFailureStage = z.infer<typeof Local3dFailureStageSchema>;

export const Local3dFailureReasonCodeSchema = z.enum([
  "NO_BLENDER",
  "NO_GLTF_EXPORTER",
  "PROBING",
  "SANDBOX_UNSUPPORTED",
  "SANDBOX_UNVERIFIED",
  "NO_CHAT_MODEL",
  "POLICY_BLOCKED",
  "POLICY_CHANGED",
  "SESSION_CHANGED",
  "IMAGE_UNSUPPORTED",
  "INVALID_REFERENCE",
  "REFERENCE_CONFLICT",
  "INVALID_PARENT",
  "PARAMS_ONLY_SOURCE",
  "SOURCE_REF_EXPIRED",
  "PARENT_CONFLICT",
  "MISSING_RECIPE",
  "UNTRUSTED_RECIPE",
  "UNKNOWN_PARAMETER",
  "INVALID_PARAMETER",
  "MODEL_FAILED",
  "LOCAL_3D_MODEL_FAILED",
  "MODEL_TIMEOUT",
  "RESPONSE_LIMIT",
  "REPEATED_OUTPUT",
  "INVALID_JSON",
  "INVALID_RECIPE",
  "INVALID_EDIT",
  "PATCH_BASE_CONFLICT",
  "MISSING_EDITABLE_PARTS",
  "SANDBOX_MODE_REJECTED",
  "SANDBOX_ENFORCEMENT_FAILED",
  "MISSING_SCRIPT_SOURCE",
  "SCRIPT_SECURITY_REJECTED",
  "SANDBOX_VIOLATION",
  "SANDBOX_REJECTED",
  "BLENDER_EXIT_NONZERO",
  "BLENDER_TIMEOUT",
  "BLENDER_IN_PROGRESS_TIMEOUT",
  "BLENDER_SCRIPT_REPAIR_EXHAUSTED",
  "BLENDER_FAILED",
  "OUTPUT_SCAN_REJECTED",
  "MAX_OUTPUT_BYTES_EXCEEDED",
  "MISSING_RAW_GLB",
  "MISSING_UV",
  "MISSING_PRESERVED_NODE",
  "INVALID_LOD",
  "GLB_HASH_MISMATCH",
  "EMPTY_GEOMETRY",
  "UNCHANGED_OUTPUT",
  "BLENDER_RUNNER_ERROR",
  "TIMEOUT",
  "LOCAL_3D_CONNECTION_LOST",
  "CLEANUP_FAILED",
  "LOCAL_3D_FAILED",
]);
export type Local3dFailureReasonCode = z.infer<typeof Local3dFailureReasonCodeSchema>;

export const Local3dModelFailureSubreasonSchema = z.enum([
  "stream_disconnected", "process_exited", "response_limit", "empty_response",
  "secret_redaction_blocked", "forbidden_tool_item", "route_pin_changed", "auth_or_rate_limit",
  "invalid_isolated_request", "model_timeout", "provider_error",
]);
export type Local3dModelFailureSubreason = z.infer<typeof Local3dModelFailureSubreasonSchema>;

export const Local3dFailureRuleIdSchema = z.enum([
  "ast_forbidden_attr_link",
  "ast_forbidden_import",
  "ast_forbidden_call",
  "ast_forbidden_attr",
  "ast_forbidden_dunder",
  "ast_forbidden_abs_path",
  "ast_forbidden_workshop_operation",
  "script_sha256_mismatch",
  "empty_script",
  "sandbox_os_permission_denied",
  "workshop_forbidden_import",
  "workshop_forbidden_builtin",
  "workshop_forbidden_attr",
  "workshop_forbidden_dunder",
  "workshop_forbidden_host_var",
  "workshop_forbidden_ops",
  "workshop_forbidden_filepath",
  "deprecated_use_auto_smooth",
  "deprecated_calc_normals_split",
  "operator_context_error",
  "gltf_export_failed",
  "output_symlink_escape",
  "output_path_escape",
  "output_non_regular_file",
  "output_files_exceeded",
  "output_bytes_exceeded",
  "output_external_gltf_uri",
  "output_invalid_glb",
  "missing_raw_glb",
  "missing_uv",
  "missing_preserved_node",
  "non_finite_bounds",
  "empty_geometry",
  "unchanged_output",
  "repair_budget_exhausted",
  "repair_duplicate_error",
  "temp_dir_cleanup_failed",
]);
export type Local3dFailureRuleId = z.infer<typeof Local3dFailureRuleIdSchema>;

export const Local3dPythonExceptionTypeSchema = z.enum([
  "SyntaxError",
  "IndentationError",
  "TypeError",
  "NameError",
  "AttributeError",
  "KeyError",
  "IndexError",
  "ZeroDivisionError",
  "ValueError",
  "RuntimeError",
  "ImportError",
  "ModuleNotFoundError",
  "PermissionError",
  "MemoryError",
]);
export type Local3dPythonExceptionType = z.infer<typeof Local3dPythonExceptionTypeSchema>;

export const Local3dBlockedModuleSchema = z.string().regex(/^[a-zA-Z0-9_.]{1,40}$/);
export type Local3dBlockedModule = z.infer<typeof Local3dBlockedModuleSchema>;

export const BlenderFailureDetailSchema = z
  .object({
    stage: Local3dFailureStageSchema,
    reasonCode: Local3dFailureReasonCodeSchema,
    ruleId: Local3dFailureRuleIdSchema.optional(),
    blockedModule: Local3dBlockedModuleSchema.optional(),
    exceptionType: Local3dPythonExceptionTypeSchema.optional(),
    lineNumber: z.number().int().positive().max(1_000_000).optional(),
    exitCode: z.number().int().min(-1024).max(1024).optional(),
  })
  .strict();
export type BlenderFailureDetail = z.infer<typeof BlenderFailureDetailSchema>;

export const BlenderAssetJobReceiptSchema = z
  .object({
    receiptVersion: z.literal(1),
    jobKey: z.string().trim().min(1).max(200),
    jobId: z.string().trim().min(1).max(120),
    slotId: z.string().trim().min(1).max(120),
    status: BlenderAssetJobStatusSchema,
    mode: BlenderJobModeSchema,
    sandboxMode: BlenderSandboxModeSchema,
    originMode: AssetOriginModeSchema,
    blenderVersion: z.string().trim().min(1).max(120).optional(),
    platform: z.string().trim().min(1).max(64),
    seed: SafeSeedSchema,
    optimizerVersion: z.string().trim().min(1).max(120),
    rawBlendRelPath: SafeRelativePosixPathSchema.refine(
      (value) => /\.blend$/i.test(value),
      "Expected a relative .blend path",
    ).optional(),
    rawGlbRelPath: SafeRelativePosixPathSchema.refine(
      (value) => /\.glb$/i.test(value),
      "Expected a relative .glb path",
    ).optional(),
    lodEntries: z.array(EnvironmentSlotManifestEntrySchema).max(64),
    totalBytes: SafeNonNegativeIntSchema,
    validation: BlenderAssetValidationSummarySchema,
    wallTimeMs: SafeNonNegativeIntSchema,
    reusedFromCache: z.boolean(),
    warnings: z.array(z.string()),
    errorCode: z.string().trim().min(1).max(120).optional(),
    errorMessage: z.string().trim().min(1).max(1000).optional(),
    failureDetail: BlenderFailureDetailSchema.optional(),
    completedAtIso: z.string().datetime(),
  })
  .strict()
  .superRefine((receipt, ctx) => {
    if (receipt.status === "completed") {
      if (receipt.lodEntries.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'BlenderAssetJobReceipt with status="completed" requires at least one lodEntry',
        });
      }
      if (!receipt.validation.zeroExternalUris) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'BlenderAssetJobReceipt with status="completed" requires validation.zeroExternalUris=true',
        });
      }
      if (!receipt.validation.zeroSymlinkEscapes) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'BlenderAssetJobReceipt with status="completed" requires validation.zeroSymlinkEscapes=true',
        });
      }
      if (!receipt.validation.boundsFinite) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'BlenderAssetJobReceipt with status="completed" requires validation.boundsFinite=true',
        });
      }
    }
    const seenKeys = new Set<string>();
    for (const entry of receipt.lodEntries) {
      const key = `${entry.slotId}:${entry.lodTier}:${entry.glbRelPath}`;
      if (seenKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate blender LOD manifest entry: ${key}`,
        });
      }
      seenKeys.add(key);
    }
  });
export type BlenderAssetJobReceipt = z.infer<typeof BlenderAssetJobReceiptSchema>;

/** The full LOD records bind geometry, PBR hashes, bounds and provenance to one output digest. */
export const AssetStageReceiptSchema = z.object({
  slotId: z.string().min(1),
  jobKey: z.string().refine(isValidSha256Hex),
  inputSha256Hex: z.string().refine(isValidSha256Hex),
  outputSha256Hex: z.string().refine(isValidSha256Hex),
  inputAssetHashes: z.record(z.string(), z.string()),
  scriptSourceSha256: z.string().refine(isValidSha256Hex).optional(),
  lodEntries: z.array(EnvironmentSlotManifestEntrySchema).min(1).max(64),
  placeholderDimensionsMeters: z.object({
    width: z.number().nonnegative(), height: z.number().nonnegative(), depth: z.number().nonnegative(),
  }),
  stages: z.union([
    z.tuple([z.literal("produced")]),
    z.tuple([z.literal("produced"), z.literal("staged")]),
    z.tuple([z.literal("produced"), z.literal("staged"), z.literal("adopted")]),
  ]),
  adoptedCasVersion: z.number().int().nonnegative().optional(),
}).strict();
export type AssetStageReceipt = z.infer<typeof AssetStageReceiptSchema>;

export interface BlenderAssetExecutor {
  warmSandboxVerification?(opts?: { signal?: AbortSignal; forceRefresh?: boolean }): Promise<BlenderCapabilityReport>;
  probeCapabilities(opts?: {
    verifySandbox?: boolean;
    forceRefresh?: boolean;
    signal?: AbortSignal;
  }): Promise<BlenderCapabilityReport>;
  runAssetJob(
    order: BlenderAssetJobOrder,
    ctx: {
      workspaceDir: string;
      outputRelDir: string;
      scriptSource?: string;
      scriptPath?: string;
      /** Private ephemeral workspace. Release its owned journal after the last run. */
      previewScope?: boolean;
      signal?: AbortSignal;
      onProgress?: (stage: string, detail: string) => void;
    },
  ): Promise<BlenderAssetJobReceipt>;
}

export interface BlenderJobKeyInput {
  order: Pick<
    BlenderAssetJobOrder,
    | "slotId"
    | "mode"
    | "originMode"
    | "seed"
    | "recipeId"
    | "recipeParams"
    | "scriptSourceSha256"
    | "inputAssetHashes"
    | "lodTargets"
    | "preserveNodes"
    | "offlineOnly"
  >;
  platform: string;
  blenderVersion: string;
  optimizerVersion: string;
}

export interface BlenderJobKeyPayload {
  keyVersion: 1;
  slotId: string;
  mode: BlenderJobMode;
  originMode: AssetOriginMode;
  seed: number;
  platform: string;
  blenderVersion: string;
  optimizerVersion: string;
  offlineOnly: boolean;
  lodTargets: BlenderLodTargets;
  preserveNodes: string[];
  inputAssetHashes: Record<string, string>;
  recipeId?: BlenderLibraryRecipeId;
  recipeParams?: Record<string, unknown>;
  scriptSourceSha256?: string;
}

function normalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Cannot normalize non-finite number in Blender job key: ${String(value)}`);
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeJsonValue(item));
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error("Blender job key payload only supports plain JSON objects");
    }
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        normalized[key] = normalizeJsonValue(entry);
      }
    }
    return normalized;
  }
  throw new Error(`Unsupported value type in Blender job key payload: ${typeof value}`);
}

/**
 * Produces a normalized, RFC 8785 `canonicalJson`-ready payload for deterministic
 * cross-platform / Blender-version / seed / optimizer-version cache keying.
 * Omits volatile per-run fields such as `jobId`, `wallClockLimitSec`, and `maxOutputBytes`.
 */
export function computeBlenderJobKeyPayload(input: BlenderJobKeyInput): BlenderJobKeyPayload {
  const platform = input.platform.trim();
  const blenderVersion = input.blenderVersion.trim();
  const optimizerVersion = input.optimizerVersion.trim();
  if (!platform) throw new Error("platform must be a non-empty string");
  if (!blenderVersion) throw new Error("blenderVersion must be a non-empty string");
  if (!optimizerVersion) throw new Error("optimizerVersion must be a non-empty string");

  const slotId = input.order.slotId.trim();
  if (!slotId) throw new Error("order.slotId must be a non-empty string");
  const seed = SafeSeedSchema.parse(input.order.seed);
  const mode = BlenderJobModeSchema.parse(input.order.mode);
  const originMode = AssetOriginModeSchema.parse(input.order.originMode);
  const lodTargets = BlenderLodTargetsSchema.parse(input.order.lodTargets ?? {});
  const preserveNodes = [
    ...new Set((input.order.preserveNodes ?? []).map((name) => name.trim()).filter(Boolean)),
  ].sort();

  const sortedInputAssetHashes: Record<string, string> = {};
  if (input.order.inputAssetHashes) {
    for (const key of Object.keys(input.order.inputAssetHashes).sort()) {
      const hash = input.order.inputAssetHashes[key];
      if (hash !== undefined) {
        sortedInputAssetHashes[key] = hash;
      }
    }
  }

  const payload: BlenderJobKeyPayload = {
    keyVersion: 1,
    slotId,
    mode,
    originMode,
    seed,
    platform,
    blenderVersion,
    optimizerVersion,
    offlineOnly: input.order.offlineOnly ?? true,
    lodTargets,
    preserveNodes,
    inputAssetHashes: sortedInputAssetHashes,
  };

  // Sandbox scripts can also consume PM_PARAMS. They must not alias a previous job.
  if (input.order.recipeParams !== undefined) payload.recipeParams = normalizeJsonValue(input.order.recipeParams) as Record<string, unknown>;
  if (mode === "parametric-library") {
    if (input.order.recipeId === undefined) {
      throw new Error('computeBlenderJobKeyPayload requires order.recipeId for mode="parametric-library"');
    }
    payload.recipeId = BlenderLibraryRecipeIdSchema.parse(input.order.recipeId);
  } else {
    if (input.order.scriptSourceSha256 === undefined || !isValidSha256Hex(input.order.scriptSourceSha256)) {
      throw new Error(
        'computeBlenderJobKeyPayload requires valid 64-char hex order.scriptSourceSha256 for mode="sandboxed-script"',
      );
    }
    payload.scriptSourceSha256 = input.order.scriptSourceSha256;
  }

  // Assert the payload is strictly RFC 8785 canonicalizable before returning.
  canonicalJson(payload);
  return payload;
}

/**
 * Strict fail-closed gate for executing a Blender job mode against probed host capabilities:
 * - Unavailable Blender, missing glTF exporter, or `sandboxMode === "unavailable"` -> always `false`
 * - `"parametric-library"` -> allowed only in `"library-only"` or `"os-sandbox-verified"`
 * - `"sandboxed-script"` -> allowed strictly in `"os-sandbox-verified"` with a passing verification record
 */
export function canRunBlenderJobMode(
  capability: BlenderCapabilityReport,
  mode: BlenderJobMode,
): boolean {
  if (!capability.available || !capability.gltfExporterAvailable) {
    return false;
  }
  if (capability.sandboxMode === "unavailable") {
    return false;
  }
  if (mode === "parametric-library") {
    return (
      capability.sandboxMode === "library-only" ||
      capability.sandboxMode === "os-sandbox-verified"
    );
  }
  if (mode === "sandboxed-script") {
    if (capability.sandboxMode !== "os-sandbox-verified") {
      return false;
    }
    const verification = capability.sandboxVerification;
    if (verification && (!capability.verificationStatus || capability.verificationStatus === "verified")) {
      return (
        verification.engine !== "none" &&
        verification.denyHomeRead &&
        verification.denyNetwork &&
        verification.denySubprocess &&
        verification.writeScopedToOutput
      );
    }
  }
  return false;
}
