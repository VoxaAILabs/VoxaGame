import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { AssetProductionTrackSchema } from "./asset-production.js";
import type { BlenderCapabilityReport } from "./blender-production.js";
import { isValidSha256Hex } from "./codec.js";
import type { VisualReviewStatus } from "./creative-job.js";

export const CREATION_HEARTBEAT_MS = 1_000;
export const CREATION_LEASE_MS = 2 * CREATION_HEARTBEAT_MS;

/** Match Zod's UTF-16 length limit without cutting a surrogate pair in half. */
export function truncateCreationDiagnostic(message: string): string {
  const text = message.trim();
  if (text.length <= 500) return text;
  return text.slice(0, 499).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

export const CreationDepthModeSchema = z.enum([
  "fast-prototype",
  "auto-refine",
  "deep-aaa",
]);
export type CreationDepthMode = z.infer<typeof CreationDepthModeSchema>;

export const DeepCreationStageIdSchema = z.enum([
  "bootstrap-playable",
  "asset-production",
  "visual-critic",
  "targeted-refinement",
  "final-ship-gate",
]);
export type DeepCreationStageId = z.infer<typeof DeepCreationStageIdSchema>;

export const DeepCreationStageStatusSchema = z.enum([
  "pending",
  "running",
  "completed",
  "paused",
  "cancelled",
  "failed",
  "skipped_unmet",
]);
export type DeepCreationStageStatus = z.infer<typeof DeepCreationStageStatusSchema>;

export const ProviderStageCapabilitiesSchema = z
  .object({
    coding: z.boolean(),
    toolCalling: z.boolean(),
    multimodalVision: z.boolean(),
    blenderScripting: z.boolean(),
    supportsShadowScoring: z.boolean().optional(),
  })
  .strict();
export type ProviderStageCapabilities = z.infer<typeof ProviderStageCapabilitiesSchema>;

export const StageModelAssignmentSchema = z
  .object({
    stage: DeepCreationStageIdSchema,
    providerId: z.string().trim().min(1).max(120),
    modelId: z.string().trim().min(1).max(160),
    capabilities: ProviderStageCapabilitiesSchema,
    shadowOnly: z.boolean().optional(),
    fallbackProviderId: z.string().trim().min(1).max(120).optional(),
    fallbackModelId: z.string().trim().min(1).max(160).optional(),
  })
  .strict()
  .superRefine((assignment, ctx) => {
    const hasFallbackProvider = assignment.fallbackProviderId !== undefined;
    const hasFallbackModel = assignment.fallbackModelId !== undefined;
    if (hasFallbackProvider !== hasFallbackModel) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "fallbackProviderId and fallbackModelId must be provided together",
      });
    }
  });
export type StageModelAssignment = z.infer<typeof StageModelAssignmentSchema>;

export interface AuthorLease {
  readonly projectId: string;
  readonly sessionId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly workerEpoch: number;
  readonly baseRevision: number;
  readonly casVersion: number;
}

export interface PlayableCheckpoint extends AuthorLease {
  readonly sourceRev: string;
  readonly artifactDigestHex: string;
  readonly evidenceId: string;
  readonly evidenceDigest: string;
  readonly policyDigest: string;
}

export interface CreationPointers {
  workingHead: (AuthorLease & { sourceRev: string }) | null;
  playableCheckpoint: PlayableCheckpoint | null;
  approvedRevision: number | null;
  publishedRevision: number | null;
}

export const CreationMilestoneSchema = z.enum([
  "writeEnd", "stableSnapshot", "compileStart", "compileEnd", "firstBrowserFrame",
  "inputDelivered", "stateChanged", "imageSent", "providerReceipt", "reopen", "verify", "critic", "promote",
]);
export type CreationMilestone = z.infer<typeof CreationMilestoneSchema>;

// Missing observations stay absent. Clocks are host wall times in milliseconds.
export const CreationTimingSchema = z.object({
  marks: z.record(CreationMilestoneSchema, SafeNonNegativeIntSchema),
  counts: z.record(CreationMilestoneSchema, SafeNonNegativeIntSchema),
  modelWaitMs: SafeNonNegativeIntSchema,
  toolRoundTripMs: SafeNonNegativeIntSchema,
  buildMs: SafeNonNegativeIntSchema,
  queueMs: SafeNonNegativeIntSchema,
  reviewWaitMs: SafeNonNegativeIntSchema,
}).strict();
export type CreationTiming = z.infer<typeof CreationTimingSchema>;

export class CreationTimer {
  readonly summary: CreationTiming = {
    marks: {}, counts: {}, modelWaitMs: 0, toolRoundTripMs: 0, buildMs: 0, queueMs: 0, reviewWaitMs: 0,
  };

  mark(name: CreationMilestone, time = Date.now()) {
    this.summary.marks[name] ??= time;
    this.summary.counts[name] = (this.summary.counts[name] ?? 0) + 1;
  }

  include(other: CreationTiming) {
    for (const name of CreationMilestoneSchema.options) {
      const time = other.marks[name];
      if (time === undefined) continue;
      this.summary.marks[name] = Math.min(time, this.summary.marks[name] ?? time);
      this.summary.counts[name] = (this.summary.counts[name] ?? 0) + (other.counts[name] ?? 1);
    }
    for (const key of ["modelWaitMs", "toolRoundTripMs", "buildMs", "queueMs", "reviewWaitMs"] as const) {
      this.summary[key] += other[key];
    }
  }
}

export const StageExecutionReceiptSchema = z
  .object({
    refinementDispatch: z.enum(["codex_isolation_unavailable", "unconfirmed"]).optional(),
    timing: CreationTimingSchema.optional(),
    continuity: z.enum(["continued", "fresh", "revision_changed", "isolation_changed", "tools_changed",
      "workspace_changed", "provider_changed", "fork_declined", "missing_identity"]).optional(),
    modelHandoff: z.object({
      operationId: z.string().min(1).max(128), status: z.string().min(1).max(32),
      outputPath: z.string().min(1).max(320), required: z.boolean(),
    }).strict().optional(),
    stage: DeepCreationStageIdSchema,
    attemptId: z.string().min(1).optional(),
    runId: z.string().min(1).optional(),
    repairIndex: SafeNonNegativeIntSchema.optional(),
    /** Count before the diagnostic action lists are capped. */
    stepCount: SafeNonNegativeIntSchema.optional(),
    /** Successful host dispatches, independent of the provider's outer event stream. */
    attemptActions: z.array(z.string().min(1).max(160)).max(128).optional(),
    attemptFailures: z.array(z.string().min(1).max(160)).max(128).optional(),
    outcome: z.enum(["visual_passed", "needs_targeted_refinement", "critic_unavailable",
      "refinement_author_failed", "refinement_verification_failed", "refinement_regressed",
      "refinement_build_failed", "refinement_timeout", "evidence_invalid", "performance_regressed",
      "hard_gate_failed", "comparison_unavailable", "comparison_tied", "rebase_required",
      "pending_visual_review", "rejected_regression", "budget_exhausted", "user_cancelled"]).optional(),
    status: DeepCreationStageStatusSchema,
    assignedProviderId: z.string().trim().min(1).max(120),
    assignedModelId: z.string().trim().min(1).max(160),
    actualProviderId: z.string().trim().min(1).max(120).optional(),
    actualModelId: z.string().trim().min(1).max(160).optional(),
    inputTokens: SafeNonNegativeIntSchema.optional(),
    outputTokens: SafeNonNegativeIntSchema.optional(),
    estimatedCostUsd: z.number().finite().nonnegative().optional(),
    wallTimeMs: SafeNonNegativeIntSchema,
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
    unmetNote: z.string().trim().min(1).max(500).optional(),
    updatedAtIso: z.string().datetime(),
  })
  .strict();
export type StageExecutionReceipt = z.infer<typeof StageExecutionReceiptSchema>;

export const DeepCreationBudgetSchema = z
  .object({
    mode: CreationDepthModeSchema,
    /** Optional explicit wall-clock limit in minutes; omitted means unlimited (no automatic wall-clock abort). */
    maxWallClockMinutes: z.number().int().min(1).max(180).optional(),
    maxCostUsd: z.number().finite().nonnegative().optional(),
    maxRefinementRounds: z.number().int().min(0).max(10),
    maxConcurrentAssetJobs: z.number().int().min(1).max(4),
    allowPauseResume: z.boolean(),
  })
  .strict();
export type DeepCreationBudget = z.infer<typeof DeepCreationBudgetSchema>;

export const StageShadowScoreRecordSchema = z
  .object({
    stage: DeepCreationStageIdSchema,
    primaryProviderId: z.string().trim().min(1).max(120),
    primaryModelId: z.string().trim().min(1).max(160),
    shadowProviderId: z.string().trim().min(1).max(120),
    shadowModelId: z.string().trim().min(1).max(160),
    scoreDelta: z.number().finite(),
    wallTimeDeltaMs: z
      .number()
      .int()
      .refine(Number.isSafeInteger, "wallTimeDeltaMs must be a safe integer"),
    costDeltaUsd: z.number().finite().optional(),
    recordedAtIso: z.string().datetime(),
  })
  .strict();
export type StageShadowScoreRecord = z.infer<typeof StageShadowScoreRecordSchema>;

export const ActiveAssetJobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
  "reused_cache",
]);
export type ActiveAssetJobStatus = z.infer<typeof ActiveAssetJobStatusSchema>;

export const ActiveAssetJobSnapshotSchema = z
  .object({
    jobId: z.string().trim().min(1).max(120),
    slotId: z.string().trim().min(1).max(120),
    track: AssetProductionTrackSchema,
    status: ActiveAssetJobStatusSchema,
    label: z.string().trim().min(1).max(200),
    progressPct: z.number().finite().min(0).max(100).optional(),
  })
  .strict();
export type ActiveAssetJobSnapshot = z.infer<typeof ActiveAssetJobSnapshotSchema>;

export const LiveStageProgressSnapshotSchema = z
  .object({
    refinementBlocker: z.literal("codex_isolation_unavailable").optional(),
    jobId: z.string().trim().min(1).max(120),
    depthMode: CreationDepthModeSchema,
    activeStage: DeepCreationStageIdSchema.optional(),
    heartbeatAtIso: z.string().datetime().optional(),
    hasOwner: z.boolean().optional(),
    terminal: z.boolean().optional(),
    waitingFor: z.enum(["entry", "verification", "assets", "frames", "review", "refinement", "commit"]).optional(),
    bestRevision: SafeNonNegativeIntSchema.optional(),
    gameplayRepair: z.object({
      sourceRev: z.string().refine(isValidSha256Hex),
      localRetest: z.literal(true).optional(),
      baselineRevision: SafeNonNegativeIntSchema, quote: z.string().min(1).max(320),
    }).strict().optional(),
    deliverableRevision: SafeNonNegativeIntSchema.optional(),
    approvedRevision: SafeNonNegativeIntSchema.nullable().optional(),
    artifactDigestHex: z.string().refine(isValidSha256Hex).optional(),
    casVersion: SafeNonNegativeIntSchema.optional(),
    evidenceId: z.string().min(1).optional(),
    playabilityStatus: z.enum(["verified", "failed"]).optional(),
    verificationLevel: z.enum(["gameplay_verified", "boot_smoke_only", "failed"]).optional(),
    verificationTrack: z.enum(["fast_tweak", "full_gate"]).optional(),
    needsFullShipCheck: z.boolean().optional(),
    gameTitle: z.string().min(1).optional(),
    visualDeliveryStatus: z.enum(["not_captured", "pending_visual_review", "visual_passed",
      "visual_needs_refinement", "legacy_proxy_only"] satisfies [VisualReviewStatus, ...VisualReviewStatus[]]).optional(),
    stepCount: SafeNonNegativeIntSchema.optional(),
    inputTokens: SafeNonNegativeIntSchema.optional(),
    outputTokens: SafeNonNegativeIntSchema.optional(),
    totalTokens: SafeNonNegativeIntSchema.optional(),
    stageReceipts: z.array(StageExecutionReceiptSchema).max(32),
    activeAssetJobs: z.array(ActiveAssetJobSnapshotSchema).max(64),
    /** Ephemeral observations. Neither grants preview access nor denotes a saved revision. */
    previewActivity: z.object({
      testing: z.boolean(),
      // Absent before freeze, null if the frozen artifact has no live preview handle.
      checkpointCandidateId: z.string().uuid().nullable().optional(),
    }).strict().optional(),
    elapsedMs: SafeNonNegativeIntSchema,
    estimatedCostUsd: z.number().finite().nonnegative(),
    paused: z.boolean(),
    resumable: z.boolean(),
    unmetRequirements: z.array(z.string().trim().min(1).max(500)).max(128),
  })
  .strict();
export type LiveStageProgressSnapshot = z.infer<typeof LiveStageProgressSnapshotSchema>;

/**
 * Serializable per-stage routing context forwarded across Worker <-> Desktop Main boundaries
 * when executing deep-creation turns (`auto-refine` / `deep-aaa`).
 */
export interface CodingStageRoutingContext {
  /** Host identity only. This carries no credentials or workspace paths. */
  readonly authorLease?: AuthorLease;
  readonly continuation?: boolean;
  readonly mediaScope?: import("./media.js").StageModelScope;
  readonly mediaBudgetAvailable?: boolean;
  readonly stage: DeepCreationStageId;
  readonly jobId?: string;
  readonly projectSessionId?: string;
  /** Host-owned private workspace materialized from the checkpoint, eligible for a verified fork. */
  readonly isolatedRefinement?: true;
  readonly blenderProbePending?: boolean;
  readonly depthMode?: CreationDepthMode;
  readonly stageAssignment?: StageModelAssignment;
  readonly stageAssignments?: Partial<Record<DeepCreationStageId, StageModelAssignment>>;
  readonly preferredProviderId?: string;
  readonly preferredModelId?: string;
  readonly deepCreationBudget?: DeepCreationBudget;
  readonly blenderCapability?: BlenderCapabilityReport;
  readonly boundedContextPrompt?: string;
}

/**
 * Returns the canonical default execution budget for each creation depth mode.
 * Default budgets omit `maxWallClockMinutes` so active AI creation is never aborted
 * by an artificial wall-clock deadline; callers may still pass an explicit override.
 */
export function defaultDeepCreationBudget(mode: CreationDepthMode): DeepCreationBudget {
  switch (mode) {
    case "fast-prototype":
      return {
        mode: "fast-prototype",
        maxRefinementRounds: 0,
        maxConcurrentAssetJobs: 1,
        allowPauseResume: false,
      };
    case "auto-refine":
      return {
        mode: "auto-refine",
        maxRefinementRounds: 3,
        maxConcurrentAssetJobs: 2,
        allowPauseResume: false,
      };
    case "deep-aaa":
      return {
        mode: "deep-aaa",
        maxRefinementRounds: 6,
        maxConcurrentAssetJobs: 2,
        allowPauseResume: true,
      };
  }
}

/**
 * Enforces honest stage receipts: rejects any receipt marked `"completed"` that never actually
 * executed (missing real `actualModelId` AND `wallTimeMs === 0`), preventing deep-mode timelines
 * from auto-checking unexecuted steps.
 */
export function assertHonestStageReceipts(receipts: readonly StageExecutionReceipt[]): void {
  for (const receipt of receipts) {
    const hasActualModel =
      typeof receipt.actualModelId === "string" && receipt.actualModelId.trim().length > 0;
    if (receipt.status === "completed" && !hasActualModel && receipt.wallTimeMs === 0) {
      throw new Error(
        `Dishonest stage receipt: stage "${receipt.stage}" is marked "completed" without actualModelId and with wallTimeMs=0`,
      );
    }
  }
}
