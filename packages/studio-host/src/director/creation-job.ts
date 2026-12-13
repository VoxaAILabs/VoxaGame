import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  CreationJobReceiptSchema,
  TargetedRefinementPlanSchema,
  VisualCriticVerdictSchema,
  canonicalJson,
  deriveVisualDeliveryState,
  evaluateVisualCriticGate,
  isCreationJobDeliverable,
  shouldStopRefinementLoop,
  type CreationJobReceipt,
  type CreationStageId,
  type TargetedRefinementPlan,
  type TargetedRefinementStopReason,
  type VisualCriticDefect,
  type VisualCriticDimensionId,
  type VisualCriticPairwiseResult,
  type VisualCriticVerdict,
  type VisualDeliveryState,
  type VisualReviewBackend,
  type VisualReviewDefect,
  type VisualReviewDefectCategory,
  type VisualReviewStatus,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";

export const CREATION_JOB_RECEIPT_REL_PATH = ".pressmake/creation-job.json";
export const DEFAULT_MAX_REFINEMENT_ROUNDS = 3;

const WEBGPU_REQUIREMENT_RE = /\bwebgpu\b|\btsl\b/i;
const BLENDER_REQUIREMENT_RE = /\bblender\b/i;

export interface HostCapabilitySnapshot {
  /** Active rendering backend actually observed/available (e.g. "webgl2" vs "webgpu"). */
  readonly activeBackend?: VisualReviewBackend;
  /** Whether an isolated Blender asset-generation runner is available for this job. */
  readonly blenderAvailable?: boolean;
  /** Additional known host gaps to record verbatim. */
  readonly extraGaps?: readonly string[];
}

export interface CreateCreationJobParams {
  readonly projectId: string;
  /** Verbatim original creator prompt (never truncated). */
  readonly originalPrompt: string;
  readonly jobId?: string;
  readonly hardConstraints?: readonly string[];
  readonly unmetRequirements?: readonly string[];
  readonly maxRefinementRounds?: number;
  readonly now?: string;
}

export interface MarkPlayableDraftParams {
  readonly activeDraftRevision?: number;
  readonly unmetRequirements?: readonly string[];
  readonly now?: string;
}

export interface EnterVisualReviewParams {
  readonly activeDraftRevision?: number;
  readonly unmetRequirements?: readonly string[];
  readonly now?: string;
}

export interface RecordVisualReviewOutcomeParams {
  readonly passed: boolean;
  readonly defects?: readonly VisualReviewDefect[];
  readonly unmetRequirements?: readonly string[];
  readonly deliverableRevision?: number;
  readonly now?: string;
}

export interface AdvanceRefinementRoundParams {
  readonly activeDraftRevision?: number;
  readonly openDefects?: readonly VisualReviewDefect[];
  readonly unmetRequirements?: readonly string[];
  readonly now?: string;
}

export interface StopWithGapsParams {
  readonly unmetRequirements?: readonly string[];
  readonly openDefects?: readonly VisualReviewDefect[];
  readonly reason?: string;
  readonly stopReason?: TargetedRefinementStopReason;
  readonly now?: string;
}

export interface MarkVisualPassedParams {
  readonly deliverableRevision?: number;
  readonly openDefects?: readonly VisualReviewDefect[];
  readonly unmetRequirements?: readonly string[];
  readonly latestCriticVerdictHash?: string;
  readonly refinementRoundsCompleted?: number;
  readonly now?: string;
}

export interface RecordVisualCriticVerdictOptions {
  readonly verdict: VisualCriticVerdict;
  readonly plan?: TargetedRefinementPlan;
  readonly verdictHistory?: readonly VisualCriticVerdict[];
  readonly activeDraftRevision?: number;
  readonly deliverableRevision?: number;
  readonly refinementRoundsCompleted?: number;
  readonly userCancelled?: boolean;
  readonly budgetExhausted?: boolean;
  readonly criticUnavailable?: boolean;
  readonly minOverallScore?: number;
  readonly minCriticalScore?: number;
  readonly minGainPoints?: number;
  readonly now?: string;
}

export interface CandidateAdoptionHardGates {
  readonly gameplayHardGatePassed: boolean;
  readonly performanceHardGatePassed: boolean;
  readonly hardConstraintsRegressed: boolean;
}

export interface ShouldAdoptRefinedCandidateInput {
  readonly baseline: VisualCriticVerdict;
  readonly candidate: VisualCriticVerdict;
  readonly pairwise?: VisualCriticPairwiseResult;
  /** Required real hard-gate proof bound to the candidate artifact. */
  readonly hardGates: CandidateAdoptionHardGates;
  readonly minOverallScore?: number;
  readonly minCriticalScore?: number;
}

export interface CandidateAdoptionDecision {
  readonly adopt: boolean;
  readonly reason: string;
  readonly scoreDelta: number;
}

export interface CreationJobStatusSummary {
  readonly stage: CreationStageId;
  readonly deliveryState: VisualDeliveryState;
  readonly deliverable: boolean;
  readonly playabilityVerified: boolean;
  readonly visualReviewStatus: VisualReviewStatus;
  readonly refinementRound: number;
  readonly maxRefinementRounds: number;
  readonly unmetRequirements: readonly string[];
  readonly openDefects: readonly VisualReviewDefect[];
  readonly summaryZh: string;
  readonly summaryEn: string;
}

function dedupeStrings(items: readonly (string | undefined | null)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of items) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function timestamp(now?: string): string {
  return now ?? new Date().toISOString();
}

const DEFECT_SEVERITY_RANK: Record<VisualCriticDefect["severity"], number> = {
  blocker: 3,
  major: 2,
  minor: 1,
};

const DIMENSION_TO_REVIEW_CATEGORY: Record<VisualCriticDimensionId, VisualReviewDefectCategory> = {
  composition_spatial_depth: "composition_depth",
  geometry_proportion: "geometry_scale",
  lighting_pbr_reflections: "lighting_pbr_reflection",
  atmosphere_color_cohesion: "atmosphere_palette",
  motion_camera_craft: "motion_camera",
  gameplay_readability: "gameplay_readability",
};

/**
 * Selects at most `maxCount` (default 2, hard-capped at 2) highest-leverage defects from a
 * VisualCriticVerdict, prioritizing `blocker > major > minor` and defects targeting the lowest
 * scoring dimensions with explicit `targetSlotOrModule` and `reproducibleCheck`.
 */
export function selectTopVisualDefects(
  verdict: VisualCriticVerdict,
  maxCount = 2,
): VisualCriticDefect[] {
  const parsed = VisualCriticVerdictSchema.parse(verdict);
  const cap = Math.max(0, Math.min(2, Math.floor(maxCount)));
  if (cap === 0 || parsed.defects.length === 0) return [];

  const dimScoreById = new Map<VisualCriticDimensionId, number>();
  for (const entry of parsed.dimensionScores) {
    dimScoreById.set(entry.dimension, entry.score);
  }

  return parsed.defects
    .map((defect, originalIndex) => ({
      defect,
      originalIndex,
      severityRank: DEFECT_SEVERITY_RANK[defect.severity],
      actionableScore:
        (defect.targetSlotOrModule.trim().length > 0 ? 1 : 0) +
        (defect.reproducibleCheck.trim().length > 0 ? 1 : 0),
      dimScore: dimScoreById.get(defect.dimension) ?? parsed.overallScore,
    }))
    .sort((a, b) => {
      if (b.severityRank !== a.severityRank) return b.severityRank - a.severityRank;
      if (b.actionableScore !== a.actionableScore) return b.actionableScore - a.actionableScore;
      if (a.dimScore !== b.dimScore) return a.dimScore - b.dimScore;
      return a.originalIndex - b.originalIndex;
    })
    .slice(0, cap)
    .map((item) => item.defect);
}

/**
 * Converts multimodal visual critic defects into CreationJobReceipt `VisualReviewDefect[]`.
 */
export function convertCriticDefectsToReviewDefects(
  defects: readonly VisualCriticDefect[],
  confidence = 0.85,
): VisualReviewDefect[] {
  const boundedConfidence = Math.min(1, Math.max(0, Number.isFinite(confidence) ? confidence : 0.85));
  return defects.map((defect) => ({
    id: defect.defectId,
    severity: defect.severity === "blocker" ? "critical" : defect.severity,
    category: DIMENSION_TO_REVIEW_CATEGORY[defect.dimension],
    frameRef: defect.frameIds[0] ?? "Frame 1",
    regionHint: defect.regionHint,
    reproducibleCheck: defect.reproducibleCheck,
    confidence: boundedConfidence,
    summary: defect.observedProblem.slice(0, 400),
  }));
}

/**
 * Builds a focused `TargetedRefinementPlan` targeting ONLY the top 1-2 highest-impact defects
 * (never dumping a noisy backlog of minor complaints onto the repair agent).
 */
export function buildTargetedRefinementPlan(params: {
  readonly verdict: VisualCriticVerdict;
  readonly roundIndex: number;
  readonly maxRounds?: number;
  readonly maxDefects?: number;
  readonly stopReason?: TargetedRefinementStopReason;
}): TargetedRefinementPlan {
  const parsed = VisualCriticVerdictSchema.parse(params.verdict);
  const clampedMaxRounds = Math.min(3, Math.max(1, Math.floor(params.maxRounds ?? DEFAULT_MAX_REFINEMENT_ROUNDS)));
  const clampedRoundIndex = Math.min(clampedMaxRounds, Math.max(1, Math.floor(params.roundIndex)));
  const topDefects = selectTopVisualDefects(parsed, params.maxDefects ?? 2);

  const fixPromptDirectives: string[] = [];
  for (const defect of topDefects) {
    const budgetPart = defect.fixBudgetHint ? ` (budget: ${defect.fixBudgetHint})` : "";
    const directive =
      `[${defect.severity.toUpperCase()}/${defect.dimension}] Fix ${defect.targetSlotOrModule} (${defect.regionHint}): ` +
      `${defect.observedProblem}. Reproducible check: ${defect.reproducibleCheck}${budgetPart}`;
    fixPromptDirectives.push(directive.slice(0, 600));
  }
  for (const req of parsed.unmetUserRequirements) {
    if (fixPromptDirectives.length >= 16) break;
    fixPromptDirectives.push(`Satisfy unmet user requirement: ${req}`.slice(0, 600));
  }

  return TargetedRefinementPlanSchema.parse({
    roundIndex: clampedRoundIndex,
    maxRounds: clampedMaxRounds,
    selectedDefectIds: topDefects.map((d) => d.defectId),
    fixPromptDirectives,
    baselineArtifactDigestHex: parsed.artifactDigestHex,
    baselineOverallScore: parsed.overallScore,
    ...(params.stopReason ? { stopReason: params.stopReason } : {}),
  });
}

/**
 * Regression rollback adjudication: adopts a refined candidate ONLY when gameplay hard gates,
 * performance hard gates, and user hard constraints have ZERO regression AND either the critic's
 * net score improved or blind A/B pairwise comparison decisively chose Candidate B.
 * Otherwise rejects the candidate and preserves the previous best playable candidate.
 */
export function shouldAdoptRefinedCandidate(
  input: ShouldAdoptRefinedCandidateInput,
): CandidateAdoptionDecision {
  const baseline = VisualCriticVerdictSchema.parse(input.baseline);
  const candidate = VisualCriticVerdictSchema.parse(input.candidate);
  const scoreDelta = Number((candidate.overallScore - baseline.overallScore).toFixed(2));
  const hardGates = input.hardGates;

  if (
    !hardGates ||
    typeof hardGates.gameplayHardGatePassed !== "boolean" ||
    typeof hardGates.performanceHardGatePassed !== "boolean" ||
    typeof hardGates.hardConstraintsRegressed !== "boolean"
  ) {
    return {
      adopt: false,
      reason: "Rejected refined candidate: explicit hard-gate attestation (gameplay, performance, hard constraints) is required.",
      scoreDelta,
    };
  }
  if (hardGates.gameplayHardGatePassed !== true) {
    return {
      adopt: false,
      reason: "Rejected refined candidate: gameplay hard gate regressed.",
      scoreDelta,
    };
  }
  if (hardGates.performanceHardGatePassed !== true) {
    return {
      adopt: false,
      reason: "Rejected refined candidate: performance hard gate regressed.",
      scoreDelta,
    };
  }
  if (hardGates.hardConstraintsRegressed !== false) {
    return {
      adopt: false,
      reason: "Rejected refined candidate: user hard constraints regressed.",
      scoreDelta,
    };
  }
  if (candidate.unmetUserRequirements.length > baseline.unmetUserRequirements.length) {
    return {
      adopt: false,
      reason: `Rejected refined candidate: unmet user requirements increased (${baseline.unmetUserRequirements.length} -> ${candidate.unmetUserRequirements.length}).`,
      scoreDelta,
    };
  }
  if (!candidate.blindIsolationVerified || candidate.decision === "pending_visual_review") {
    return {
      adopt: false,
      reason: "Rejected refined candidate: blind visual critique was unavailable or unverified.",
      scoreDelta,
    };
  }
  if (candidate.decision === "rejected_regression") {
    return {
      adopt: false,
      reason: "Rejected refined candidate: critic flagged visual regression.",
      scoreDelta,
    };
  }

  const baselineGate = evaluateVisualCriticGate(baseline, {
    ...(input.minOverallScore !== undefined ? { minOverallScore: input.minOverallScore } : {}),
    ...(input.minCriticalScore !== undefined ? { minCriticalScore: input.minCriticalScore } : {}),
  });
  const candidateGate = evaluateVisualCriticGate(candidate, {
    ...(input.minOverallScore !== undefined ? { minOverallScore: input.minOverallScore } : {}),
    ...(input.minCriticalScore !== undefined ? { minCriticalScore: input.minCriticalScore } : {}),
  });

  const baselineBlockers = baseline.defects.filter((d) => d.severity === "blocker").length;
  const candidateBlockers = candidate.defects.filter((d) => d.severity === "blocker").length;
  if (!candidateGate.passed && candidateBlockers > baselineBlockers) {
    return {
      adopt: false,
      reason: `Rejected refined candidate: blocker visual defects increased (${baselineBlockers} -> ${candidateBlockers}).`,
      scoreDelta,
    };
  }

  const pairwise = input.pairwise ?? candidate.pairwise;
  if (pairwise) {
    if (pairwise.winner === "A" || pairwise.scoreDelta < 0) {
      return {
        adopt: false,
        reason: `Rejected refined candidate: blind A/B preferred baseline A (delta ${pairwise.scoreDelta}).`,
        scoreDelta,
      };
    }
    if (pairwise.winner === "B" && pairwise.scoreDelta > 0) {
      if (candidate.minCriticalScore < baseline.minCriticalScore - 5 && !candidateGate.passed) {
        return {
          adopt: false,
          reason: `Rejected refined candidate: critical dimension score regressed (${baseline.minCriticalScore} -> ${candidate.minCriticalScore}).`,
          scoreDelta,
        };
      }
      return {
        adopt: true,
        reason: `Adopted refined candidate: blind A/B preferred B (+${pairwise.scoreDelta}) with zero hard-gate regression.`,
        scoreDelta,
      };
    }
  }

  if (candidateGate.passed && !baselineGate.passed) {
    return {
      adopt: true,
      reason: "Adopted refined candidate: cleared formal visual critic gate with zero hard-gate regression.",
      scoreDelta,
    };
  }

  if (scoreDelta > 0 && candidate.minCriticalScore >= baseline.minCriticalScore) {
    return {
      adopt: true,
      reason: `Adopted refined candidate: critic score improved by +${scoreDelta} with non-regressing critical dimensions.`,
      scoreDelta,
    };
  }

  return {
    adopt: false,
    reason: `Rejected refined candidate: no net visual improvement (score delta ${scoreDelta}).`,
    scoreDelta,
  };
}

/**
 * Extracts explicit hard technical/pipeline requirements from a verbatim creator prompt
 * and compares them against observed host/runtime capabilities so unmet requirements
 * (such as WebGPU or Blender) are explicitly tracked and never silently dropped or falsely
 * marked as delivered.
 */
export function detectHardRequirementGaps(
  originalPrompt: string,
  capabilities: HostCapabilitySnapshot = {},
): {
  readonly hardConstraints: string[];
  readonly unmetRequirements: string[];
} {
  const hardConstraints: string[] = [];
  const unmetRequirements: string[] = [];

  if (WEBGPU_REQUIREMENT_RE.test(originalPrompt)) {
    hardConstraints.push("WebGPU rendering backend requested in creator prompt");
    if (capabilities.activeBackend && capabilities.activeBackend !== "webgpu") {
      unmetRequirements.push(
        `WebGPU backend gap: requested WebGPU, active runtime backend is "${capabilities.activeBackend}"`,
      );
    }
  }

  if (BLENDER_REQUIREMENT_RE.test(originalPrompt)) {
    hardConstraints.push("Blender asset pipeline requested in creator prompt");
    if (capabilities.blenderAvailable === false) {
      unmetRequirements.push(
        "Blender pipeline gap: requested Blender asset workflow is unavailable in the current host environment",
      );
    }
  }

  if (capabilities.extraGaps?.length) {
    for (const gap of capabilities.extraGaps) {
      const trimmed = gap.trim();
      if (trimmed) unmetRequirements.push(trimmed);
    }
  }

  return {
    hardConstraints: dedupeStrings(hardConstraints),
    unmetRequirements: dedupeStrings(unmetRequirements),
  };
}

/**
 * Initializes a new CreationJobReceipt at `workspace_ready` with verbatim prompt custody.
 */
export function createCreationJobReceipt(params: CreateCreationJobParams): CreationJobReceipt {
  if (!params.originalPrompt || params.originalPrompt.length === 0) {
    throw new Error("CreationJob requires a non-empty verbatim originalPrompt");
  }
  return CreationJobReceiptSchema.parse({
    schemaVersion: 1,
    jobId: params.jobId?.trim() || `job-${randomUUID().slice(0, 12)}`,
    projectId: params.projectId,
    promptSha256: sha256Hex(params.originalPrompt),
    originalPrompt: params.originalPrompt,
    hardConstraints: dedupeStrings(params.hardConstraints ?? []),
    stage: "workspace_ready",
    playabilityVerified: false,
    visualReviewStatus: "not_captured",
    refinementRound: 0,
    maxRefinementRounds: params.maxRefinementRounds ?? DEFAULT_MAX_REFINEMENT_ROUNDS,
    unmetRequirements: dedupeStrings(params.unmetRequirements ?? []),
    openDefects: [],
    updatedAt: timestamp(params.now),
  });
}

/**
 * Advances a job to `playable_draft` once technical playability is verified (preserving the <=60s
 * first-playable SLO clock) without conflating playable preview with formal visual delivery.
 */
export function markCreationJobPlayableDraft(
  receipt: CreationJobReceipt,
  params: MarkPlayableDraftParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDraftRevision = params.activeDraftRevision ?? parsed.activeDraftRevision;
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "playable_draft",
    playabilityVerified: true,
    visualReviewStatus:
      parsed.visualReviewStatus === "visual_passed"
        ? "pending_visual_review"
        : parsed.visualReviewStatus,
    ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Advances a verified playable draft into `visual_review` (`visual_review_pending`), waiting
 * for multimodal visual critique / human blind review or targeted refinement.
 */
export function enterCreationJobVisualReview(
  receipt: CreationJobReceipt,
  params: EnterVisualReviewParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  if (!parsed.playabilityVerified) {
    throw new Error(
      `Cannot enter visual_review before playability is verified (current stage: ${parsed.stage})`,
    );
  }
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDraftRevision = params.activeDraftRevision ?? parsed.activeDraftRevision;
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "visual_review",
    playabilityVerified: true,
    visualReviewStatus: "pending_visual_review",
    ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Records a formal visual review outcome.
 * - Transitions to `deliverable` ONLY when playability is verified, formal visual review passed,
 *   `unmetRequirements` is empty, AND there are zero critical open defects.
 * - When visual review passes but hard `unmetRequirements` (e.g. WebGPU/Blender) or critical
 *   defects remain, transitions honestly to `stopped_with_gaps` (NEVER falsely claiming deliverable).
 * - When visual review fails, transitions to `refining` (if rounds remain) or `stopped_with_gaps`.
 */
export function recordCreationJobVisualReviewOutcome(
  receipt: CreationJobReceipt,
  params: RecordVisualReviewOutcomeParams,
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  if (!parsed.playabilityVerified) {
    throw new Error(
      `Cannot record visual review outcome before playability is verified (current stage: ${parsed.stage})`,
    );
  }
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDefects = params.defects ? [...params.defects] : [...parsed.openDefects];
  const hasCriticalDefect = nextDefects.some((defect) => defect.severity === "critical");

  if (params.passed) {
    if (nextUnmet.length === 0 && !hasCriticalDefect) {
      const deliverableRevision = params.deliverableRevision ?? parsed.activeDraftRevision;
      return CreationJobReceiptSchema.parse({
        ...parsed,
        stage: "deliverable",
        playabilityVerified: true,
        visualReviewStatus: "visual_passed",
        ...(deliverableRevision !== undefined ? { deliverableRevision } : {}),
        unmetRequirements: [],
        openDefects: nextDefects,
        updatedAt: timestamp(params.now),
      });
    }
    // Visual frames passed review, but explicit user hard requirements or critical defects remain unmet.
    return CreationJobReceiptSchema.parse({
      ...parsed,
      stage: "stopped_with_gaps",
      playabilityVerified: true,
      visualReviewStatus: "visual_passed",
      deliverableRevision: undefined,
      unmetRequirements: nextUnmet,
      openDefects: nextDefects,
      updatedAt: timestamp(params.now),
    });
  }

  const canRefine = parsed.refinementRound < parsed.maxRefinementRounds;
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: canRefine ? "refining" : "stopped_with_gaps",
    playabilityVerified: true,
    visualReviewStatus: "visual_needs_refinement",
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    openDefects: nextDefects,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Starts the next targeted refinement round. If the job has already hit `maxRefinementRounds`,
 * transitions cleanly to `stopped_with_gaps` rather than silently looping past budget.
 */
export function advanceCreationJobRefinementRound(
  receipt: CreationJobReceipt,
  params: AdvanceRefinementRoundParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDefects = params.openDefects ? [...params.openDefects] : [...parsed.openDefects];
  const nextDraftRevision = params.activeDraftRevision ?? parsed.activeDraftRevision;

  if (parsed.refinementRound >= parsed.maxRefinementRounds) {
    return CreationJobReceiptSchema.parse({
      ...parsed,
      stage: "stopped_with_gaps",
      ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
      deliverableRevision: undefined,
      unmetRequirements: nextUnmet,
      openDefects: nextDefects,
      updatedAt: timestamp(params.now),
    });
  }

  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "refining",
    refinementRound: parsed.refinementRound + 1,
    visualReviewStatus: "visual_needs_refinement",
    ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
    deliverableRevision: undefined,
    unmetRequirements: nextUnmet,
    openDefects: nextDefects,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Marks a creation job as having passed formal visual review.
 * Transitions to `deliverable` ONLY when playability is verified, unmet requirements are empty,
 * and zero critical defects remain; otherwise honestly transitions to `stopped_with_gaps`.
 */
export function markCreationJobVisualPassed(
  receipt: CreationJobReceipt,
  params: MarkVisualPassedParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const next = recordCreationJobVisualReviewOutcome(parsed, {
    passed: true,
    ...(params.deliverableRevision !== undefined ? { deliverableRevision: params.deliverableRevision } : {}),
    ...(params.openDefects ? { defects: params.openDefects } : {}),
    ...(params.unmetRequirements ? { unmetRequirements: params.unmetRequirements } : {}),
    ...(params.now ? { now: params.now } : {}),
  });
  return CreationJobReceiptSchema.parse({
    ...next,
    ...(params.latestCriticVerdictHash ? { latestCriticVerdictHash: params.latestCriticVerdictHash } : {}),
    ...(params.refinementRoundsCompleted !== undefined
      ? { refinementRoundsCompleted: params.refinementRoundsCompleted }
      : {}),
  });
}

/**
 * Records a formal multimodal VisualCriticVerdict onto a CreationJobReceipt, enforcing:
 * - Independent `evaluateVisualCriticGate` checks
 * - Focused top 1-2 defect `TargetedRefinementPlan` generation
 * - Strict `shouldStopRefinementLoop` stopping bounds (max 3 rounds, 2-round <3pt plateau,
 *   user cancellation, budget exhaustion, or unavailable critic)
 * - Persistent `latestCriticVerdictHash` and `refinementRoundsCompleted` receipts
 */
export function recordCreationJobVisualCriticVerdict(
  receipt: CreationJobReceipt,
  options: RecordVisualCriticVerdictOptions,
): {
  readonly receipt: CreationJobReceipt;
  readonly stopReason?: TargetedRefinementStopReason;
  readonly selectedDefects: VisualCriticDefect[];
} {
  const parsedReceipt = CreationJobReceiptSchema.parse(receipt);
  if (!parsedReceipt.playabilityVerified) {
    throw new Error(
      `Cannot record visual critic verdict before playability is verified (current stage: ${parsedReceipt.stage})`,
    );
  }
  const verdict = VisualCriticVerdictSchema.parse(options.verdict);
  const verdictHash = sha256Hex(canonicalJson(verdict));
  const history = options.verdictHistory?.length ? options.verdictHistory : [verdict];
  const inferredRoundsCompleted =
    options.refinementRoundsCompleted ??
    Math.max(parsedReceipt.refinementRoundsCompleted ?? 0, Math.max(0, history.length - 1));
  const cappedMaxRounds = Math.min(3, Math.max(0, parsedReceipt.maxRefinementRounds));
  const selectedDefects = selectTopVisualDefects(verdict, 2);
  const reviewDefects = convertCriticDefectsToReviewDefects(verdict.defects, verdict.confidence);
  const nextUnmet = dedupeStrings([
    ...parsedReceipt.unmetRequirements,
    ...verdict.unmetUserRequirements,
  ]);
  const nextDraftRevision = options.activeDraftRevision ?? parsedReceipt.activeDraftRevision;

  // 1. Pending / unavailable critic: preserve active playable draft without faking pass.
  if (options.criticUnavailable || verdict.decision === "pending_visual_review" || !verdict.blindIsolationVerified) {
    const updated = CreationJobReceiptSchema.parse({
      ...parsedReceipt,
      stage: options.criticUnavailable ? "stopped_with_gaps" : "visual_review",
      playabilityVerified: true,
      visualReviewStatus: "pending_visual_review",
      ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
      deliverableRevision: undefined,
      refinementRoundsCompleted: inferredRoundsCompleted,
      latestCriticVerdictHash: verdictHash,
      unmetRequirements: nextUnmet,
      openDefects: reviewDefects,
      ...(options.plan ? { targetedRefinementPlan: TargetedRefinementPlanSchema.parse(options.plan) } : {}),
      updatedAt: timestamp(options.now),
    });
    return {
      receipt: updated,
      ...(options.criticUnavailable ? { stopReason: "critic_unavailable" as const } : {}),
      selectedDefects,
    };
  }

  // 2. User cancellation or budget exhaustion: stop cleanly while keeping active best draft.
  if (options.userCancelled || options.budgetExhausted) {
    const stopReason: TargetedRefinementStopReason = options.userCancelled
      ? "user_cancelled"
      : "budget_exhausted";
    const stopPlan =
      options.plan ??
      (cappedMaxRounds > 0
        ? buildTargetedRefinementPlan({
            verdict,
            roundIndex: Math.max(1, inferredRoundsCompleted),
            maxRounds: cappedMaxRounds,
            stopReason,
          })
        : undefined);
    const updated = CreationJobReceiptSchema.parse({
      ...parsedReceipt,
      stage: "stopped_with_gaps",
      playabilityVerified: true,
      visualReviewStatus: "visual_needs_refinement",
      ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
      deliverableRevision: undefined,
      refinementRoundsCompleted: inferredRoundsCompleted,
      latestCriticVerdictHash: verdictHash,
      ...(stopPlan ? { targetedRefinementPlan: stopPlan } : {}),
      unmetRequirements: nextUnmet,
      openDefects: reviewDefects,
      updatedAt: timestamp(options.now),
    });
    return { receipt: updated, stopReason, selectedDefects };
  }

  // 3. Formal pass gate check
  const gate = evaluateVisualCriticGate(verdict, {
    ...(options.minOverallScore !== undefined ? { minOverallScore: options.minOverallScore } : {}),
    ...(options.minCriticalScore !== undefined ? { minCriticalScore: options.minCriticalScore } : {}),
  });
  if (verdict.decision === "visual_passed" && gate.passed) {
    const resolvedDeliverableRevision = options.deliverableRevision ?? nextDraftRevision;
    const passedReceipt = markCreationJobVisualPassed(
      {
        ...parsedReceipt,
        ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
      },
      {
        ...(resolvedDeliverableRevision !== undefined
          ? { deliverableRevision: resolvedDeliverableRevision }
          : {}),
        openDefects: reviewDefects,
        unmetRequirements: nextUnmet,
        latestCriticVerdictHash: verdictHash,
        refinementRoundsCompleted: inferredRoundsCompleted,
        ...(options.now ? { now: options.now } : {}),
      },
    );
    const finalReceipt = CreationJobReceiptSchema.parse({
      ...passedReceipt,
      ...(options.plan
        ? {
            targetedRefinementPlan: TargetedRefinementPlanSchema.parse({
              ...options.plan,
              stopReason: "visual_passed",
            }),
          }
        : {}),
    });
    return { receipt: finalReceipt, stopReason: "visual_passed", selectedDefects: [] };
  }

  // 4. Evaluate loop stopping criteria (max rounds, 2-round plateau / A/B non-win)
  const loopStop = shouldStopRefinementLoop(history, {
    maxRounds: cappedMaxRounds,
    ...(options.minGainPoints !== undefined ? { minGainPoints: options.minGainPoints } : {}),
    ...(options.minOverallScore !== undefined ? { minOverallScore: options.minOverallScore } : {}),
    ...(options.minCriticalScore !== undefined ? { minCriticalScore: options.minCriticalScore } : {}),
  });

  if (loopStop.stop || cappedMaxRounds === 0) {
    const reason: TargetedRefinementStopReason = loopStop.stop ? loopStop.reason : "max_rounds_reached";
    const finalPlan =
      options.plan ??
      (cappedMaxRounds > 0
        ? buildTargetedRefinementPlan({
            verdict,
            roundIndex: Math.max(1, Math.min(cappedMaxRounds, inferredRoundsCompleted || 1)),
            maxRounds: cappedMaxRounds,
            stopReason: reason,
          })
        : undefined);
    const stopped = CreationJobReceiptSchema.parse({
      ...parsedReceipt,
      stage: "stopped_with_gaps",
      playabilityVerified: true,
      visualReviewStatus: "visual_needs_refinement",
      ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
      deliverableRevision: undefined,
      refinementRound: Math.min(parsedReceipt.maxRefinementRounds, Math.max(parsedReceipt.refinementRound, inferredRoundsCompleted)),
      refinementRoundsCompleted: inferredRoundsCompleted,
      latestCriticVerdictHash: verdictHash,
      ...(finalPlan ? { targetedRefinementPlan: finalPlan } : {}),
      unmetRequirements: nextUnmet,
      openDefects: reviewDefects,
      updatedAt: timestamp(options.now),
    });
    return { receipt: stopped, stopReason: reason, selectedDefects };
  }

  // 5. Continue into targeted refinement with a focused 1-2 defect plan
  const nextRoundIndex = Math.min(cappedMaxRounds, inferredRoundsCompleted + 1);
  const plan =
    options.plan !== undefined
      ? TargetedRefinementPlanSchema.parse(options.plan)
      : buildTargetedRefinementPlan({
          verdict,
          roundIndex: nextRoundIndex,
          maxRounds: cappedMaxRounds,
        });
  const refining = CreationJobReceiptSchema.parse({
    ...parsedReceipt,
    stage: "refining",
    playabilityVerified: true,
    visualReviewStatus: "visual_needs_refinement",
    ...(nextDraftRevision !== undefined ? { activeDraftRevision: nextDraftRevision } : {}),
    deliverableRevision: undefined,
    refinementRound: Math.min(parsedReceipt.maxRefinementRounds, Math.max(parsedReceipt.refinementRound, inferredRoundsCompleted)),
    refinementRoundsCompleted: inferredRoundsCompleted,
    latestCriticVerdictHash: verdictHash,
    targetedRefinementPlan: plan,
    unmetRequirements: nextUnmet,
    openDefects: reviewDefects,
    updatedAt: timestamp(options.now),
  });
  return { receipt: refining, selectedDefects };
}

/**
 * Explicitly stops a creation job while preserving the current playable draft and surfacing
 * every unmet user hard requirement / open visual defect honestly.
 */
export function stopCreationJobWithGaps(
  receipt: CreationJobReceipt,
  params: StopWithGapsParams = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const nextUnmet = dedupeStrings([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
    ...(params.reason ? [params.reason] : []),
  ]);
  const nextDefects = params.openDefects ? [...params.openDefects] : [...parsed.openDefects];
  const nextPlan =
    params.stopReason && parsed.targetedRefinementPlan
      ? TargetedRefinementPlanSchema.parse({
          ...parsed.targetedRefinementPlan,
          stopReason: params.stopReason,
        })
      : parsed.targetedRefinementPlan;
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "stopped_with_gaps",
    deliverableRevision: undefined,
    ...(nextPlan ? { targetedRefinementPlan: nextPlan } : {}),
    unmetRequirements: nextUnmet,
    openDefects: nextDefects,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Produces an honest, user-facing stage/delivery summary separating playable drafts
 * from formal visual delivery and explicitly naming unmet hard requirements.
 */
export function describeCreationJobStatus(receipt: CreationJobReceipt): CreationJobStatusSummary {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const deliveryState = deriveVisualDeliveryState(parsed);
  const deliverable = isCreationJobDeliverable(parsed);
  const gapSuffixZh =
    parsed.unmetRequirements.length > 0
      ? `；未满足硬需求：${parsed.unmetRequirements.join("；")}`
      : "";
  const gapSuffixEn =
    parsed.unmetRequirements.length > 0
      ? `; unmet requirements: ${parsed.unmetRequirements.join("; ")}`
      : "";

  let summaryZh: string;
  let summaryEn: string;
  switch (parsed.stage) {
    case "workspace_ready":
      summaryZh = `工作台已就绪，正在构建首版可玩草稿${gapSuffixZh}`;
      summaryEn = `Workspace ready; building first playable draft${gapSuffixEn}`;
      break;
    case "playable_draft":
      summaryZh = `首版草稿已可玩（等待正式视觉评审）${gapSuffixZh}`;
      summaryEn = `Playable draft verified (pending formal visual review)${gapSuffixEn}`;
      break;
    case "visual_review":
      summaryZh = `可玩草稿已进入正式视觉评审（visual_review_pending）${gapSuffixZh}`;
      summaryEn = `Playable draft entered formal visual review (visual_review_pending)${gapSuffixEn}`;
      break;
    case "refining":
      summaryZh = `正在进行第 ${parsed.refinementRound}/${parsed.maxRefinementRounds} 轮视觉精修（待修复缺陷 ${parsed.openDefects.length} 项）${gapSuffixZh}`;
      summaryEn = `Refining candidate (round ${parsed.refinementRound}/${parsed.maxRefinementRounds}, ${parsed.openDefects.length} open defect(s))${gapSuffixEn}`;
      break;
    case "deliverable":
      summaryZh = `可玩性与正式视觉评审均已通过，可正式交付`;
      summaryEn = `Playability and formal visual review passed; ready for delivery`;
      break;
    case "stopped_with_gaps":
      summaryZh = `已保留当前可玩草稿并停止（存在未闭环缺口${parsed.unmetRequirements.length}项、未解决缺陷${parsed.openDefects.length}项）${gapSuffixZh}`;
      summaryEn = `Stopped with gaps while preserving active draft (${parsed.unmetRequirements.length} unmet requirement(s), ${parsed.openDefects.length} open defect(s))${gapSuffixEn}`;
      break;
  }

  return {
    stage: parsed.stage,
    deliveryState,
    deliverable,
    playabilityVerified: parsed.playabilityVerified,
    visualReviewStatus: parsed.visualReviewStatus,
    refinementRound: parsed.refinementRound,
    maxRefinementRounds: parsed.maxRefinementRounds,
    unmetRequirements: parsed.unmetRequirements,
    openDefects: parsed.openDefects,
    summaryZh,
    summaryEn,
  };
}

export function resolveCreationJobReceiptPath(projectDir: string): string {
  return path.join(projectDir, CREATION_JOB_RECEIPT_REL_PATH);
}

/**
 * Atomically persists a validated CreationJobReceipt to `<projectDir>/.pressmake/creation-job.json`.
 */
export async function saveCreationJobReceipt(
  projectDir: string,
  receipt: CreationJobReceipt,
): Promise<CreationJobReceipt> {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const receiptPath = resolveCreationJobReceiptPath(projectDir);
  await mkdir(path.dirname(receiptPath), { recursive: true });
  const tmpPath = `${receiptPath}.tmp-${randomUUID()}`;
  try {
    await writeFile(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
    });
    await rename(tmpPath, receiptPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return parsed;
}

/**
 * Loads and validates `<projectDir>/.pressmake/creation-job.json`, returning `null` if absent.
 */
export async function loadCreationJobReceipt(
  projectDir: string,
): Promise<CreationJobReceipt | null> {
  const receiptPath = resolveCreationJobReceiptPath(projectDir);
  try {
    const raw = await readFile(receiptPath, "utf8");
    return CreationJobReceiptSchema.parse(JSON.parse(raw));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Stateful, disk-persisted lifecycle manager for a project's active CreationJob receipt.
 */
export class CreationJobManager {
  private receipt: CreationJobReceipt;

  private constructor(
    private readonly projectDir: string,
    initial: CreationJobReceipt,
  ) {
    this.receipt = initial;
  }

  static async start(
    projectDir: string,
    params: CreateCreationJobParams,
  ): Promise<CreationJobManager> {
    const initial = createCreationJobReceipt(params);
    const saved = await saveCreationJobReceipt(projectDir, initial);
    return new CreationJobManager(projectDir, saved);
  }

  static async load(projectDir: string): Promise<CreationJobManager | null> {
    const loaded = await loadCreationJobReceipt(projectDir);
    return loaded ? new CreationJobManager(projectDir, loaded) : null;
  }

  getReceipt(): CreationJobReceipt {
    return this.receipt;
  }

  getStatus(): CreationJobStatusSummary {
    return describeCreationJobStatus(this.receipt);
  }

  async markPlayableDraft(params: MarkPlayableDraftParams = {}): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      markCreationJobPlayableDraft(this.receipt, params),
    );
    return this.receipt;
  }

  async enterVisualReview(params: EnterVisualReviewParams = {}): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      enterCreationJobVisualReview(this.receipt, params),
    );
    return this.receipt;
  }

  async recordVisualReviewOutcome(
    params: RecordVisualReviewOutcomeParams,
  ): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      recordCreationJobVisualReviewOutcome(this.receipt, params),
    );
    return this.receipt;
  }

  async advanceRefinementRound(
    params: AdvanceRefinementRoundParams = {},
  ): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      advanceCreationJobRefinementRound(this.receipt, params),
    );
    return this.receipt;
  }

  async stopWithGaps(params: StopWithGapsParams = {}): Promise<CreationJobReceipt> {
    this.receipt = await saveCreationJobReceipt(
      this.projectDir,
      stopCreationJobWithGaps(this.receipt, params),
    );
    return this.receipt;
  }

  async markVisualPassed(
    params: MarkVisualPassedParams & {
      readonly casGuard?: () => boolean;
      readonly withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
    } = {},
  ): Promise<CreationJobReceipt | null> {
    const run = async (): Promise<CreationJobReceipt | null> => {
      if (params.casGuard && !params.casGuard()) return null;
      this.receipt = await saveCreationJobReceipt(
        this.projectDir,
        markCreationJobVisualPassed(this.receipt, params),
      );
      return this.receipt;
    };
    return params.withLock ? params.withLock(run) : run();
  }

  async recordVisualCriticVerdict(
    verdict: VisualCriticVerdict,
    plan?: TargetedRefinementPlan,
    options?: Omit<RecordVisualCriticVerdictOptions, "verdict" | "plan"> & {
      readonly casGuard?: () => boolean;
      readonly withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
    },
  ): Promise<{
    readonly persisted: boolean;
    readonly receipt: CreationJobReceipt;
    readonly stopReason?: TargetedRefinementStopReason;
    readonly selectedDefects: VisualCriticDefect[];
  }> {
    const run = async () => {
      const computed = recordCreationJobVisualCriticVerdict(this.receipt, {
        ...options,
        verdict,
        ...(plan ? { plan } : {}),
      });
      if (options?.casGuard && !options.casGuard()) {
        return {
          persisted: false,
          receipt: this.receipt,
          ...(computed.stopReason ? { stopReason: computed.stopReason } : {}),
          selectedDefects: computed.selectedDefects,
        };
      }
      this.receipt = await saveCreationJobReceipt(this.projectDir, computed.receipt);
      return {
        persisted: true,
        receipt: this.receipt,
        ...(computed.stopReason ? { stopReason: computed.stopReason } : {}),
        selectedDefects: computed.selectedDefects,
      };
    };
    return options?.withLock ? options.withLock(run) : run();
  }
}
