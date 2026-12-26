import { CreatorMediaPolicySchema } from "./creator-media.js";
import type { PlaytestEvidence } from "./playtest.js";
import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";
import {
  CreationDepthModeSchema,
  DeepCreationBudgetSchema,
  StageExecutionReceiptSchema,
  StageShadowScoreRecordSchema,
} from "./deep-creation.js";
import { VisualTargetSchema } from "./visual-coverage.js";
import { TargetedRefinementPlanSchema, VisualCriticPairwiseResultSchema } from "./visual-critic.js";

const SafeRelativePosixPathSchema = z.string().refine((value) => {
  try {
    return assertSafeRelativePosixPath(value) === value;
  } catch {
    return false;
  }
}, "Expected a safe workspace-relative POSIX path");

/**
 * Lifecycle stage for a single creation job.
 * Explicitly separates technical playable preview (`playable_draft`) from formal
 * visual delivery (`deliverable`) and incomplete termination (`stopped_with_gaps`).
 */
export const CreationStageIdSchema = z.enum([
  "workspace_ready",
  "playable_draft",
  "visual_review",
  "refining",
  "deliverable",
  "stopped_with_gaps",
]);
export type CreationStageId = z.infer<typeof CreationStageIdSchema>;

/**
 * Formal visual review status attached to a creation job or playtest evidence record.
 * `legacy_proxy_only` records historical proxy-score evaluations that MUST NOT be
 * promoted as formal visual delivery under `visual-review-v2`.
 */
export const VisualReviewStatusSchema = z.enum([
  "not_captured",
  "pending_visual_review",
  "visual_passed",
  "visual_needs_refinement",
  "legacy_proxy_only",
]);
export type VisualReviewStatus = z.infer<typeof VisualReviewStatusSchema>;

/**
 * High-level delivery state separating technical playability from visual delivery.
 */
export const VisualDeliveryStateSchema = z.enum([
  "not_playable",
  "playable_draft",
  "visual_review_pending",
  "visual_reviewed",
  "visual_deliverable",
  "visual_needs_refinement",
]);
export type VisualDeliveryState = z.infer<typeof VisualDeliveryStateSchema>;

export const VisualReviewDefectSeveritySchema = z.enum(["critical", "major", "minor"]);
export type VisualReviewDefectSeverity = z.infer<typeof VisualReviewDefectSeveritySchema>;

export const VisualReviewDefectCategorySchema = z.enum([
  "composition_depth",
  "geometry_scale",
  "lighting_pbr_reflection",
  "atmosphere_palette",
  "motion_camera",
  "gameplay_readability",
  "brief_requirement_gap",
]);
export type VisualReviewDefectCategory = z.infer<typeof VisualReviewDefectCategorySchema>;

export const VisualReviewDefectSchema = z
  .object({
    id: z.string().trim().min(1).max(120).optional(),
    severity: VisualReviewDefectSeveritySchema,
    category: VisualReviewDefectCategorySchema,
    frameRef: z.string().trim().min(1).max(200),
    regionHint: z.string().trim().min(1).max(320),
    reproducibleCheck: z.string().trim().min(1).max(500),
    requirementGap: z.string().trim().min(1).max(500).optional(),
    confidence: z.number().finite().min(0).max(1),
    summary: z.string().trim().min(1).max(400).optional(),
  })
  .strict();
export type VisualReviewDefect = z.infer<typeof VisualReviewDefectSchema>;

export const VisualReviewFrameKindSchema = z.enum(["clean_frame", "hud_frame", "burst_frame"]);
export type VisualReviewFrameKind = z.infer<typeof VisualReviewFrameKindSchema>;

export const VisualReviewEvidenceFrameSchema = z
  .object({
    id: z.string().trim().min(1).max(120),
    kind: VisualReviewFrameKindSchema,
    tick: SafeNonNegativeIntSchema,
    timestampMs: SafeNonNegativeIntSchema,
    relPath: SafeRelativePosixPathSchema,
    sha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    cameraLabel: z.string().trim().min(1).max(120).optional(),
    weatherLabel: z.string().trim().min(1).max(120).optional(),
  })
  .strict();
export type VisualReviewEvidenceFrame = z.infer<typeof VisualReviewEvidenceFrameSchema>;

export const VisualReviewBackendSchema = z.enum([
  "webgpu",
  "webgl2",
  "webgl",
  "canvas2d",
  "software",
  "unknown",
]);
export type VisualReviewBackend = z.infer<typeof VisualReviewBackendSchema>;

export const VisualReviewViewportSchema = z
  .object({
    id: z.enum(["desktop", "mobile", "mobile-landscape"]),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    dpr: z.number().finite().positive().max(8).optional(),
  })
  .strict();
export type VisualReviewViewport = z.infer<typeof VisualReviewViewportSchema>;

export const VisualReviewEvidenceManifestSchema = z
  .object({
    schemaVersion: z.literal(2),
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    seed: z.number().int().refine(Number.isSafeInteger, "Seed must be a safe integer"),
    backend: VisualReviewBackendSchema,
    viewport: VisualReviewViewportSchema,
    exposure: z.number().finite().positive().max(16),
    qualityTier: z.string().trim().min(1).max(64),
    frames: z.array(VisualReviewEvidenceFrameSchema).min(1).max(128),
    shortClipRef: SafeRelativePosixPathSchema.optional(),
    shortClipSha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
    inputTraceDigest: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
    createdAt: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((manifest, ctx) => {
    const seenIds = new Set<string>();
    const seenPaths = new Set<string>();
    for (const frame of manifest.frames) {
      if (seenIds.has(frame.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate visual review frame id: ${frame.id}`,
        });
      }
      seenIds.add(frame.id);
      if (seenPaths.has(frame.relPath)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate visual review frame relPath: ${frame.relPath}`,
        });
      }
      seenPaths.add(frame.relPath);
    }
  });
export type VisualReviewEvidenceManifest = z.infer<typeof VisualReviewEvidenceManifestSchema>;

/** An advisory projection of the current design and last retained, verified source.
 * The verbatim goal lives in the parent receipt. This is never a grant or a release proof. */
export const IterationPlanSchema = z.object({
  version: z.literal(1),
  attemptId: z.string().min(1),
  promptSha256: z.string().refine(isValidSha256Hex),
  baseSourceRev: z.string().refine(isValidSha256Hex),
  baseRevision: SafeNonNegativeIntSchema,
  baseCasVersion: SafeNonNegativeIntSchema,
  coreLoop: z.string().optional(),
  keyChoices: z.array(z.string()),
  beats: z.array(z.string()),
  signatureMoment: z.string().optional(),
  checks: z.array(z.string()),
  /** Only visible outcomes from a host-approved plan. Never project-authored instructions. */
  approvedVisualSources: z.array(z.string()).optional(),
  visualTargets: z.array(VisualTargetSchema).optional(),
  /** A projection for scheduling only. A previous observation never proves a new revision. */
  pendingActionQuotes: z.array(z.string().min(1)).optional(),
  openIssues: z.array(z.string()),
  next: z.enum(["design", "exercise", "revise", "review", "complete"]),
  observation: z.object({
    sourceRev: z.string().refine(isValidSha256Hex),
    artifactDigestHex: z.string().refine(isValidSha256Hex),
    scene: z.string(), seed: z.number().int(),
    action: z.string().optional(), expected: z.string().optional(),
    views: z.array(z.string()), findings: z.array(z.string()),
  }).strict().optional(),
}).strict();
export type IterationPlan = z.infer<typeof IterationPlanSchema>;

export const CreationJobReceiptSchema = z
  .object({
    mediaPolicy: CreatorMediaPolicySchema.optional(),
    schemaVersion: z.literal(1).default(1),
    jobId: z.string().trim().min(1).max(120),
    projectId: z.string().trim().min(1).max(120),
    promptSha256: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    /** Verbatim original creator prompt (never truncated). */
    originalPrompt: z.string().min(1),
    hardConstraints: z.array(z.string().trim().min(1)).default([]),
    stage: CreationStageIdSchema,
    playabilityVerified: z.boolean(),
    visualReviewStatus: VisualReviewStatusSchema,
    activeDraftRevision: SafeNonNegativeIntSchema.optional(),
    deliverableRevision: SafeNonNegativeIntSchema.optional(),
    refinementRound: SafeNonNegativeIntSchema.default(0),
    maxRefinementRounds: z.number().int().min(0).max(20).default(3),
    unmetRequirements: z.array(z.string().trim().min(1)).default([]),
    openDefects: z.array(VisualReviewDefectSchema).default([]),
    refinementRoundsCompleted: SafeNonNegativeIntSchema.optional(),
    latestCriticVerdictHash: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
    targetedRefinementPlan: TargetedRefinementPlanSchema.optional(),
    iterationPlan: IterationPlanSchema.optional(),
    environmentOrderReceipts: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
    /** Persisted at creation, before the author can write files or incur costs.
     * Older receipts only identify attempts through plans and stage receipts. */
    initialAttemptId: z.string().min(1).optional(),
    depthMode: CreationDepthModeSchema.optional(),
    budget: DeepCreationBudgetSchema.optional(),
    stageReceipts: z.array(StageExecutionReceiptSchema).max(32).optional(),
    startedAtIso: z.string().datetime().optional(),
    endedAtIso: z.string().datetime().optional(),
    pausedAtIso: z.string().datetime().optional(),
    pausedMs: SafeNonNegativeIntSchema.optional(),
    runs: z.array(StageExecutionReceiptSchema).max(64).optional(),
    /** Consumed once under the project lock. A restart must not replay an uncertain retry. */
    refinementRetryRunId: z.string().min(1).optional(),
    checkpoint: z.object({
      revision: SafeNonNegativeIntSchema, casVersion: SafeNonNegativeIntSchema,
      artifactDigestHex: z.string().refine(isValidSha256Hex),
      attemptId: z.string().min(1),
    }).strict().optional(),
    /** Retention only. Neither a playable revision nor authority to sign or publish a build. */
    refinementDraft: z.object({
      kind: z.enum(["visual_improvement", "perf_repair", "gameplay_repair"]),
      ruleQuote: z.string().min(1).max(320).optional(),
      baselineRevision: SafeNonNegativeIntSchema, casVersion: SafeNonNegativeIntSchema,
      baselineSourceRev: z.string().refine(isValidSha256Hex),
      baselineArtifactDigestHex: z.string().refine(isValidSha256Hex),
      sourceRev: z.string().refine(isValidSha256Hex),
      artifactDigestHex: z.string().refine(isValidSha256Hex),
      authorRound: SafeNonNegativeIntSchema,
    }).strict().optional(),
    /** Immutable tracked-source snapshots, never published by recovery. */
    refinementFailures: z.array(z.object({
      baselineRevision: SafeNonNegativeIntSchema, casVersion: SafeNonNegativeIntSchema,
      baselineSourceRev: z.string().refine(isValidSha256Hex),
      baselineArtifactDigestHex: z.string().refine(isValidSha256Hex),
      candidateSourceRev: z.string().refine(isValidSha256Hex).optional(),
      comparison: VisualCriticPairwiseResultSchema.optional(),
      assetJobKeys: z.array(z.string().min(1).max(200)).max(64),
      outcome: StageExecutionReceiptSchema.shape.outcome.unwrap(),
      error: z.string().min(1).max(1000),
      recordedAt: z.string().datetime(),
    }).strict()).max(16).optional(),
    machineChecks: z.array(z.object({
      revision: SafeNonNegativeIntSchema, artifactDigestHex: z.string().refine(isValidSha256Hex),
      webgpu: z.enum(["pending", "satisfied", "unmet"]).optional(),
      blender: z.enum(["pending", "satisfied", "unmet"]).optional(),
    }).strict()).max(128).optional(),
    shadowScores: z.array(StageShadowScoreRecordSchema).max(64).optional(),
    blenderJobReceipts: z.array(z.string().trim().min(1).max(200)).max(64).optional(),
    paused: z.boolean().optional(),
    totalEstimatedCostUsd: z.number().finite().nonnegative().optional(),
    updatedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((receipt, ctx) => {
    if (receipt.refinementRound > receipt.maxRefinementRounds) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `refinementRound (${receipt.refinementRound}) exceeds maxRefinementRounds (${receipt.maxRefinementRounds})`,
      });
    }
    const hasCriticalDefect = receipt.openDefects.some((defect) => defect.severity === "critical");
    if (receipt.stage === "deliverable") {
      if (!receipt.playabilityVerified) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'CreationJobReceipt stage "deliverable" requires playabilityVerified=true',
        });
      }
      if (receipt.visualReviewStatus !== "visual_passed") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `CreationJobReceipt stage "deliverable" requires visualReviewStatus="visual_passed" (got "${receipt.visualReviewStatus}")`,
        });
      }
      if (receipt.unmetRequirements.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'CreationJobReceipt stage "deliverable" cannot have unmetRequirements',
        });
      }
      if (hasCriticalDefect) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'CreationJobReceipt stage "deliverable" cannot have critical openDefects',
        });
      }
    }
    if (receipt.deliverableRevision !== undefined) {
      if (!receipt.playabilityVerified || receipt.visualReviewStatus !== "visual_passed") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "deliverableRevision requires playabilityVerified=true and visualReviewStatus='visual_passed'",
        });
      }
    }
    if (receipt.stageReceipts) {
      for (const stageReceipt of receipt.stageReceipts) {
        const hasActualModel =
          typeof stageReceipt.actualModelId === "string" &&
          stageReceipt.actualModelId.trim().length > 0;
        if (stageReceipt.status === "completed" && !hasActualModel && stageReceipt.wallTimeMs === 0) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `Dishonest stage receipt in CreationJobReceipt: stage "${stageReceipt.stage}" is marked "completed" without actualModelId and with wallTimeMs=0`,
          });
        }
      }
    }
  });
export type CreationJobReceipt = z.infer<typeof CreationJobReceiptSchema>;

/**
 * Returns true strictly when a creation job has passed BOTH technical playability
 * and formal visual review with zero unmet requirements and zero critical open defects.
 */
export function isCreationJobDeliverable(receipt: CreationJobReceipt): boolean {
  return (
    receipt.playabilityVerified === true &&
    receipt.visualReviewStatus === "visual_passed" &&
    receipt.unmetRequirements.length === 0 &&
    !receipt.openDefects.some((defect) => defect.severity === "critical")
  );
}

/**
 * Classifies a CreationJobReceipt into the explicit delivery state separating
 * technical playable previews from formal visual review and final delivery.
 */
export function deriveVisualDeliveryState(receipt: CreationJobReceipt): VisualDeliveryState {
  if (!receipt.playabilityVerified) return "not_playable";
  if (receipt.visualReviewStatus === "visual_passed") {
    return isCreationJobDeliverable(receipt) ? "visual_deliverable" : "visual_reviewed";
  }
  if (receipt.visualReviewStatus === "visual_needs_refinement") {
    return "visual_needs_refinement";
  }
  if (receipt.visualReviewStatus === "pending_visual_review") {
    return "visual_review_pending";
  }
  return "playable_draft";
}

/** Optional on legacy bundles. Dual captures are reviewed and hashed as one ordered set. */
export function reviewManifestForEvidence(
  ev: Pick<PlaytestEvidence, "artifactDigestHex" | "seed" | "visualReviewEvidence" |
    "visualAssessment" | "visualReviewManifests" | "environments">,
  requireDual = false,
) {
  const primary = ev.visualReviewEvidence ?? ev.visualAssessment?.visualReviewEvidence;
  if (primary && (primary.artifactDigestHex !== ev.artifactDigestHex || primary.seed !== ev.seed)) return undefined;
  const captures = ev.visualReviewManifests;
  if (!captures?.length) return requireDual ? undefined : primary;
  const desktop = captures.find(m => m.viewport.id === "desktop");
  // A landscape-only phone profile still provides dual-viewport evidence.
  // Never substitute landscape for a missing portrait capture on a profile that ran both.
  const mobile = captures.find(m => m.viewport.id === "mobile") ??
    (!ev.environments.some(env => env.viewportId === "mobile") &&
      captures.find(m => m.viewport.id === "mobile-landscape"));
  if (!desktop || !mobile || new Set(captures.map(m => m.viewport.id)).size !== captures.length ||
      captures.some(m => m.artifactDigestHex !== ev.artifactDigestHex || m.seed !== ev.seed ||
        m.inputTraceDigest !== desktop.inputTraceDigest ||
        !ev.environments.some(env => env.viewportId === m.viewport.id &&
          env.viewportWidth === m.viewport.width && env.viewportHeight === m.viewport.height)) ||
      (primary && (primary.viewport.id !== "desktop" ||
        primary.frames.length !== desktop.frames.length ||
        primary.frames.some((f, i) => f.sha256Hex !== desktop.frames[i]?.sha256Hex ||
          f.relPath !== desktop.frames[i]?.relPath)))) return undefined;
  const frames: VisualReviewEvidenceFrame[] = [];
  for (let i = 0; i < Math.max(...captures.map(m => m.frames.length)); i++) {
    for (const m of captures) {
      const frame = m.frames[i];
      if (!frame) continue;
      const { id, width, height } = m.viewport;
      frames.push({ ...frame, id: [id, width, height, m.backend, i, frame.id].join("-").slice(0, 120) });
    }
  }
  const result = VisualReviewEvidenceManifestSchema.safeParse({ ...desktop, frames });
  return result.success ? result.data : undefined;
}
