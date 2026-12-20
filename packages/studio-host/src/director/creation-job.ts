import { creationMediaPolicy, parseCreationConstraints, restrictCreationMediaPolicy, type CreatorMediaPolicy } from "@pressmake/protocol";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  ActiveAssetJobSnapshotSchema,
  CreationDepthModeSchema,
  CreationJobReceiptSchema,
  DeepCreationBudgetSchema,
  LiveStageProgressSnapshotSchema,
  MIN_VISUAL_CRITIC_CONFIDENCE,
  VisualCriticDimensionIdSchema,
  StageExecutionReceiptSchema,
  StageShadowScoreRecordSchema,
  TargetedRefinementPlanSchema,
  VisualCriticPairwiseResultSchema,
  VisualCriticVerdictSchema,
  assertHonestStageReceipts,
  truncateCreationDiagnostic,
  canonicalJson,
  defaultDeepCreationBudget,
  deriveVisualDeliveryState,
  evaluateVisualCriticGate,
  openVisualTargets,
  isCreationJobDeliverable,
  shouldStopRefinementLoop,
  type ActiveAssetJobSnapshot,
  type CreationDepthMode,
  type CreationJobReceipt,
  type CreationStageId,
  type DeepCreationBudget,
  type DeepCreationStageId,
  type LiveStageProgressSnapshot,
  type StageExecutionReceipt,
  type StageShadowScoreRecord,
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
import { inferCreationDepthMode } from "./stage-model-router.js";
import {
  assessCoverageRegression,
  type CandidateActionEvidenceSummary,
} from "../verification/visual-coverage.js";

export const CREATION_JOB_RECEIPT_REL_PATH = ".pressmake/creation-job.json";
export const DEFAULT_MAX_REFINEMENT_ROUNDS = 3;
export const MAX_REFINEMENT_ROUNDS = 10;

export interface HostCapabilitySnapshot {
  /** Active rendering backend actually observed/available (e.g. "webgl2" vs "webgpu"). */
  readonly activeBackend?: VisualReviewBackend;
  /** Whether an isolated Blender asset-generation runner is available for this job. */
  readonly blenderAvailable?: boolean;
  /** Additional known host gaps to record verbatim. */
  readonly extraGaps?: readonly string[];
}

export interface CreateCreationJobParams {
  readonly mediaPolicy?: CreatorMediaPolicy;
  readonly projectId: string;
  /** Verbatim original creator prompt (never truncated). */
  readonly originalPrompt: string;
  readonly jobId?: string;
  readonly initialAttemptId?: string;
  readonly hardConstraints?: readonly string[];
  readonly unmetRequirements?: readonly string[];
  readonly maxRefinementRounds?: number;
  readonly depthMode?: CreationDepthMode;
  readonly budget?: Partial<Omit<DeepCreationBudget, "mode">>;
  readonly now?: string;
}

export interface CreationJobMutationGuard {
  readonly casGuard?: () => boolean;
  readonly withLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly now?: string;
}

export interface ConfigureCreationJobDepthModeParams {
  readonly depthMode: CreationDepthMode;
  readonly budget?: Partial<Omit<DeepCreationBudget, "mode">>;
  readonly now?: string;
}

export interface BuildLiveStageProgressOptions {
  readonly elapsedMs?: number;
  readonly hasOwner?: boolean;
  readonly waitingFor?: LiveStageProgressSnapshot["waitingFor"];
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
  /** A sealed author head still needs its independent comparison against this verdict. */
  readonly pendingComparison?: boolean;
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
  /** Optional host-verified replay/packet summary for candidate declared actions. */
  readonly candidateActionEvidence?: CandidateActionEvidenceSummary;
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

function boundedRequirements(items: readonly string[]): string[] {
  return dedupeStrings(items.map(truncateCreationDiagnostic));
}

function boundedStageNote(stage: StageExecutionReceipt): StageExecutionReceipt {
  return stage.unmetNote ? { ...stage, unmetNote: truncateCreationDiagnostic(stage.unmetNote) } : stage;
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
 * Selects up to `maxCount` highest-leverage defects from a
 * VisualCriticVerdict, prioritizing `blocker > major > minor` and defects targeting the lowest
 * scoring dimensions with explicit `targetSlotOrModule` and `reproducibleCheck`.
 */
export function selectTopVisualDefects(
  verdict: VisualCriticVerdict,
  maxCount = verdict.defects.length,
): VisualCriticDefect[] {
  const parsed = VisualCriticVerdictSchema.parse(verdict);
  const cap = Math.max(0, Math.min(parsed.defects.length, Math.floor(maxCount)));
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
 * Preserve ranked evidence across the scene. Directives are a short action list,
 * independent of the full defect index supplied to the author.
 */
export function buildTargetedRefinementPlan(params: {
  readonly verdict: VisualCriticVerdict;
  readonly roundIndex: number;
  readonly maxRounds?: number;
  readonly maxDefects?: number;
  readonly machineGaps?: readonly string[];
  readonly stopReason?: TargetedRefinementStopReason;
}): TargetedRefinementPlan {
  const parsed = VisualCriticVerdictSchema.parse(params.verdict);
  const clampedMaxRounds = Math.min(
    MAX_REFINEMENT_ROUNDS,
    Math.max(1, Math.floor(params.maxRounds ?? DEFAULT_MAX_REFINEMENT_ROUNDS)),
  );
  const clampedRoundIndex = Math.min(clampedMaxRounds, Math.max(1, Math.floor(params.roundIndex)));
  const topDefects = selectTopVisualDefects(parsed, params.maxDefects);

  const gaps = params.machineGaps ?? [];
  const machineTasks = gaps.map(text => ({
    id: /^WebGPU backend/.test(text) ? "backend.webgpu" : /^Blender pipeline/.test(text)
      ? "pipeline.blender" : /^Frame rate/.test(text) ? "performance.frame_rate" : "constraint-" + sha256Hex(text).slice(0, 16), text,
  }));
  const targets = openVisualTargets(parsed.coverage);
  const fixPromptDirectives = targets.slice(0, 8).map(t => {
    const next = t.status === "defect" ? "Repair the visible defect, then repeat the original check" :
      t.during ? "Inspect " + t.aspect + " at the peak of " + t.during + ". Repair the responsible geometry, materials or motion as appropriate, then repeat the same input" :
      t.kind === "action" ? "Replay first. Add or correct actionProbes with this exact action quote and a verifiable outcome. Fix implementation if needed" :
        "Capture a clear native view before deciding whether to change the subject";
    return ("[" + t.id + "] " + next + ". " + t.quote + " — " + t.observation).slice(0, 600);
  });
  fixPromptDirectives.push(...machineTasks.slice(0, Math.min(12, 16 - fixPromptDirectives.length))
    .map(({ id, text }) => ("[" + id + "] " + text).slice(0, 600)));
  for (const defect of topDefects) {
    if (fixPromptDirectives.length >= 16) break;
    const budgetPart = defect.fixBudgetHint ? ` (budget: ${defect.fixBudgetHint})` : "";
    const directive =
      `[${defect.severity.toUpperCase()}/${defect.dimension}] Fix ${defect.targetSlotOrModule} (${defect.regionHint}): ` +
      `${defect.observedProblem}. Reproducible check: ${defect.reproducibleCheck}${budgetPart}`;
    fixPromptDirectives.push(directive.slice(0, 600));
  }
  for (const [index, req] of parsed.unmetUserRequirements.entries()) {
    if (fixPromptDirectives.length >= 16) break;
    fixPromptDirectives.push(`Satisfy unmet user requirement [${parsed.unmetRequirementIds?.[index] ?? "legacy"}]: ${req}`.slice(0, 600));
  }

  return TargetedRefinementPlanSchema.parse({
    roundIndex: clampedRoundIndex,
    maxRounds: clampedMaxRounds,
    unmetRequirementIds: dedupeStrings([...targets.map(t => t.id), ...machineTasks.map(r => r.id), ...(parsed.unmetRequirementIds ?? [])]).slice(0, 128),
    selectedDefectIds: topDefects.map((d) => d.defectId),
    fixPromptDirectives,
    baselineArtifactDigestHex: parsed.artifactDigestHex,
    baselineOverallScore: parsed.overallScore,
    ...(params.stopReason ? { stopReason: params.stopReason } : {}),
  });
}

/**
 * Switching the active draft requires both independent absolute scores and a real
 * A/B win. Only the separate release gate can sign a draft for delivery.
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
  const reject = (reason: string) => ({ adopt: false, reason: "Rejected refined candidate: " + reason, scoreDelta });
  if ([baseline, candidate].some(v => !v.blindIsolationVerified || v.confidence < MIN_VISUAL_CRITIC_CONFIDENCE ||
      v.decision === "pending_visual_review" || v.decision === "rejected_regression")) {
    return reject("blind visual critique unavailable, uncertain or rejected.");
  }
  const comparison = VisualCriticPairwiseResultSchema.safeParse(input.pairwise ?? candidate.pairwise);
  const pairwise = comparison.data;
  if (candidate.artifactDigestHex === baseline.artifactDigestHex || !pairwise || pairwise.candidateAId === pairwise.candidateBId || pairwise.winner !== "B" ||
      !(pairwise.scoreDelta > 0) || candidate.overallScore < baseline.overallScore) {
    return reject("no blind A/B win with a non-decreasing score.");
  }
  const regression = visualRegressionReason(baseline, candidate, input.candidateActionEvidence, input.minCriticalScore);
  if (regression) return reject(regression);
  return { adopt: true, reason: "Blind A/B preferred B with verified hard gates and no critical regression.", scoreDelta };
}

/** Apply the same evidence and quality floors to the public anchor and the retained
 * source. A comparison against the public anchor is never a second A/B win over a draft. */
export function visualRegressionReason(
  baseline: VisualCriticVerdict,
  candidate: VisualCriticVerdict,
  actionEvidence?: CandidateActionEvidenceSummary,
  floor = 70,
): string | undefined {
  const coverageCheck = assessCoverageRegression(baseline.coverage, candidate.coverage, actionEvidence);
  if (coverageCheck.regressed) {
    return coverageCheck.reason ?? "previously established visual requirement lost or regressed.";
  }
  // A legacy observation has no stable identity. Never infer equivalence from the number of lines.
  const previous = new Set([
    ...(baseline.unmetRequirementIds ?? []),
    ...openVisualTargets(baseline.coverage).map(t => t.sourceId),
  ]);
  if (candidate.unmetUserRequirements.length && (!candidate.unmetRequirementIds ||
      candidate.unmetRequirementIds.some(id => !previous.has(id)))) {
    return "new or unverified unmet requirement ID.";
  }
  if (candidate.defects.filter(d => d.severity === "blocker").length >
      baseline.defects.filter(d => d.severity === "blocker").length) {
    return "blocker visual defects increased.";
  }
  // Review-local defect IDs can change. Compare the worst severity at the
  // same named target in the same dimension, independent of ordering.
  for (const issue of candidate.defects) {
    const prior = baseline.defects.filter(d => d.dimension === issue.dimension &&
      d.targetSlotOrModule === issue.targetSlotOrModule);
    if (!prior.length) continue;
    const severity = Math.max(...prior.map(d => DEFECT_SEVERITY_RANK[d.severity]));
    const score = (v: VisualCriticVerdict) => v.dimensionScores.find(d => d.dimension === issue.dimension)?.score ?? 0;
    const current = DEFECT_SEVERITY_RANK[issue.severity];
    if (current > severity || (current === severity && score(candidate) < score(baseline))) {
      return "Persistent visual defect worsened at " + issue.targetSlotOrModule + ".";
    }
  }
  const regressed = (before: number, after: number) => before - after > 5 || (before >= floor && after < floor);
  for (const dimension of VisualCriticDimensionIdSchema.options) {
    const before = baseline.dimensionScores.find(d => d.dimension === dimension)?.score;
    const after = candidate.dimensionScores.find(d => d.dimension === dimension)?.score;
    if (before === undefined || after === undefined || regressed(before, after)) {
      return dimension + " missing or regressed (" + before + " -> " + after + ").";
    }
  }
  if (regressed(baseline.minCriticalScore, candidate.minCriticalScore)) return "critical minimum regressed.";
  return undefined;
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
  readonly constraints: ReturnType<typeof parseCreationConstraints>;
} {
  const hardConstraints: string[] = [];
  const unmetRequirements: string[] = [];

  const constraints = parseCreationConstraints(originalPrompt);
  if (constraints.webgpu.state === "required") {
    hardConstraints.push("WebGPU rendering backend requested in creator prompt");
    if (capabilities.activeBackend && capabilities.activeBackend !== "webgpu") {
      unmetRequirements.push(
        `WebGPU backend gap: requested WebGPU, active runtime backend is "${capabilities.activeBackend}"`,
      );
    }
  }

  if (constraints.blender.state === "required") {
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
    constraints,
    hardConstraints: dedupeStrings(hardConstraints),
    unmetRequirements: boundedRequirements(unmetRequirements),
  };
}

/**
 * Initializes a new CreationJobReceipt at `workspace_ready` with verbatim prompt custody.
 */
export function createCreationJobReceipt(params: CreateCreationJobParams): CreationJobReceipt {
  if (!params.originalPrompt || params.originalPrompt.length === 0) {
    throw new Error("CreationJob requires a non-empty verbatim originalPrompt");
  }
  const resolvedDepthMode = params.depthMode ?? inferCreationDepthMode(params.originalPrompt);
  const baseBudget = defaultDeepCreationBudget(resolvedDepthMode);
  const resolvedBudget = DeepCreationBudgetSchema.parse({
    ...baseBudget,
    ...(params.budget ?? {}),
    mode: resolvedDepthMode,
    ...(params.maxRefinementRounds !== undefined && params.budget?.maxRefinementRounds === undefined
      ? { maxRefinementRounds: Math.min(MAX_REFINEMENT_ROUNDS, Math.max(0, Math.floor(params.maxRefinementRounds))) }
      : {}),
  });
  const maxRefinementRounds = Math.min(
    resolvedBudget.maxRefinementRounds,
    Math.max(0, Math.floor(params.maxRefinementRounds ?? resolvedBudget.maxRefinementRounds)),
  );

  return CreationJobReceiptSchema.parse({
    schemaVersion: 1,
    jobId: params.jobId?.trim() || `job-${randomUUID().slice(0, 12)}`,
    projectId: params.projectId,
    ...(params.initialAttemptId ? { initialAttemptId: params.initialAttemptId } : {}),
    promptSha256: sha256Hex(params.originalPrompt),
    mediaPolicy: restrictCreationMediaPolicy(creationMediaPolicy(params.originalPrompt, { prior: params.mediaPolicy })),
    originalPrompt: params.originalPrompt,
    hardConstraints: dedupeStrings([...(params.hardConstraints ?? []),
      ...(parseCreationConstraints(params.originalPrompt).paidAssets.state === "forbidden" ? ["Paid assets forbidden"] : [])]),
    startedAtIso: timestamp(params.now),
    stage: "workspace_ready",
    playabilityVerified: false,
    visualReviewStatus: "not_captured",
    refinementRound: 0,
    maxRefinementRounds,
    unmetRequirements: boundedRequirements(params.unmetRequirements ?? []),
    openDefects: [],
    depthMode: resolvedDepthMode,
    budget: resolvedBudget,
    stageReceipts: [],
    shadowScores: [],
    blenderJobReceipts: [],
    paused: false,
    totalEstimatedCostUsd: 0,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Initializes or upgrades a CreationJobReceipt's `depthMode` and `budget`, keeping
 * `maxRefinementRounds` safely >= any already completed `refinementRound`.
 */
export function configureCreationJobDepthMode(
  receipt: CreationJobReceipt,
  params: ConfigureCreationJobDepthModeParams,
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const nextMode = CreationDepthModeSchema.parse(params.depthMode);
  const defaults = defaultDeepCreationBudget(nextMode);
  const nextBudget = DeepCreationBudgetSchema.parse({
    ...defaults,
    ...(params.budget ?? {}),
    mode: nextMode,
  });
  const nextMaxRounds = Math.max(parsed.refinementRound, nextBudget.maxRefinementRounds);
  return CreationJobReceiptSchema.parse({
    ...parsed,
    depthMode: nextMode,
    budget: nextBudget,
    maxRefinementRounds: nextMaxRounds,
    updatedAt: timestamp(params.now),
  });
}

/**
 * Upserts a validated, honest `StageExecutionReceipt` onto a CreationJobReceipt and
 * recomputes `totalEstimatedCostUsd` without double-counting replaced stage entries.
 */
export function recordCreationJobStageReceipt(
  receipt: CreationJobReceipt,
  stageReceipt: StageExecutionReceipt,
  now?: string,
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const validatedStage = StageExecutionReceiptSchema.parse(boundedStageNote(stageReceipt));
  assertHonestStageReceipts([validatedStage]);

  const existing = [...(parsed.stageReceipts ?? [])];
  const idx = existing.findIndex((item) => item.stage === validatedStage.stage);
  const prevCostForStage = idx >= 0 ? (existing[idx]!.estimatedCostUsd ?? 0) : 0;
  if (idx >= 0) {
    existing[idx] = validatedStage;
  } else {
    existing.push(validatedStage);
  }
  assertHonestStageReceipts(existing);

  const prevTotal = parsed.totalEstimatedCostUsd ?? 0;
  const nextCostForStage = validatedStage.estimatedCostUsd ?? prevCostForStage;
  const nextTotal = Math.max(0, Number((prevTotal - prevCostForStage + nextCostForStage).toFixed(6)));

  return CreationJobReceiptSchema.parse({
    ...parsed,
    stageReceipts: existing.slice(-32),
    totalEstimatedCostUsd: nextTotal,
    updatedAt: timestamp(now),
  });
}

/**
 * Appends a validated `StageShadowScoreRecord` onto a CreationJobReceipt.
 */
export function recordCreationJobShadowScore(
  receipt: CreationJobReceipt,
  shadowScore: StageShadowScoreRecord,
  now?: string,
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const validated = StageShadowScoreRecordSchema.parse(shadowScore);
  const nextScores = [...(parsed.shadowScores ?? []), validated].slice(-64);
  return CreationJobReceiptSchema.parse({
    ...parsed,
    shadowScores: nextScores,
    updatedAt: timestamp(now),
  });
}

/**
 * Appends a deduplicated Blender asset job receipt key onto a CreationJobReceipt.
 */
export function recordCreationJobBlenderReceipt(
  receipt: CreationJobReceipt,
  blenderReceiptKey: string,
  now?: string,
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const trimmed = blenderReceiptKey.trim();
  if (!trimmed) {
    throw new Error("blenderReceiptKey must be a non-empty string");
  }
  const nextKeys = dedupeStrings([...(parsed.blenderJobReceipts ?? []), trimmed]).slice(-64);
  return CreationJobReceiptSchema.parse({
    ...parsed,
    blenderJobReceipts: nextKeys,
    updatedAt: timestamp(now),
  });
}

/** The old single-artifact stop never attempted a refinement. Do not revive real cancellations or A/B defeats. */
export function isLegacySingleReviewStop(receipt: CreationJobReceipt): boolean {
  const stages = receipt.stageReceipts ?? [];
  return receipt.stage === "stopped_with_gaps" && receipt.playabilityVerified && !receipt.paused &&
    receipt.checkpoint?.revision === 1 && receipt.activeDraftRevision === 1 && !receipt.refinementRoundsCompleted &&
    receipt.targetedRefinementPlan?.stopReason === undefined && receipt.maxRefinementRounds > 0 &&
    stages.some(s => s.stage === "visual-critic" && s.outcome === "rejected_regression" && s.status === "completed") &&
    stages.every(s => s.stage !== "targeted-refinement" && s.status !== "cancelled");
}

export function isTerminalCreationJob(receipt: CreationJobReceipt): boolean {
  return receipt.stage === "deliverable" || receipt.stage === "stopped_with_gaps" ||
    receipt.targetedRefinementPlan?.stopReason === "user_cancelled";
}

/**
 * Pauses a deep-mode creation job cleanly at the current stage boundary while preserving
 * `activeDraftRevision` and all completed stage receipts for lossless resume.
 */
export function pauseCreationJob(
  receipt: CreationJobReceipt,
  params: { readonly reason?: string; readonly now?: string } = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  if (isTerminalCreationJob(parsed)) throw new Error("Creation job has ended");
  const updatedAt = timestamp(params.now);
  const note = params.reason?.trim();
  const nextStageReceipts = (parsed.stageReceipts ?? []).map((entry) =>
    entry.status === "running"
      ? StageExecutionReceiptSchema.parse({
          ...entry,
          status: "paused",
          ...(note ? { unmetNote: truncateCreationDiagnostic(note) } : {}),
          updatedAtIso: updatedAt,
        })
      : entry,
  );
  assertHonestStageReceipts(nextStageReceipts);
  return CreationJobReceiptSchema.parse({
    ...parsed,
    paused: true,
    pausedAtIso: parsed.pausedAtIso ?? updatedAt,
    stageReceipts: nextStageReceipts,
    updatedAt,
  });
}

/**
 * Resumes a previously paused creation job without discarding completed stage receipts or
 * the active playable draft.
 */
export function resumeCreationJob(
  receipt: CreationJobReceipt,
  params: { readonly now?: string } = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  if (isTerminalCreationJob(parsed)) throw new Error("Creation job has ended");
  const updatedAt = timestamp(params.now);
  const nextStageReceipts = (parsed.stageReceipts ?? []).map((entry) =>
    entry.status === "paused"
      ? StageExecutionReceiptSchema.parse({
          ...entry,
          status: "pending",
          updatedAtIso: updatedAt,
        })
      : entry,
  );
  assertHonestStageReceipts(nextStageReceipts);
  return CreationJobReceiptSchema.parse({
    ...parsed,
    paused: false,
    pausedMs: (parsed.pausedMs ?? 0) + Math.max(0, Date.parse(updatedAt) - Date.parse(parsed.pausedAtIso ?? updatedAt)),
    pausedAtIso: undefined,
    stageReceipts: nextStageReceipts,
    updatedAt,
  });
}

/**
 * Explicitly re-enters `visual_review` after an unavailable or interrupted visual review
 * without auto-retrying outbound requests or losing prior stage receipts.
 */
export function resumeVisualReview(
  receipt: CreationJobReceipt,
  params: { readonly now?: string } = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  if (!parsed.playabilityVerified || !parsed.checkpoint || parsed.deliverableRevision || parsed.paused) {
    throw new Error("Visual review cannot be resumed for this creation job");
  }
  const updatedAt = timestamp(params.now);
  const downtimeMs = Math.max(0, Date.parse(updatedAt) - Date.parse(parsed.endedAtIso ?? parsed.updatedAt));
  const nextStageReceipts = (parsed.stageReceipts ?? []).map((entry) => {
    if (entry.stage !== "visual-critic") return entry;
    const { outcome: _outcome, unmetNote: _note, ...rest } = entry;
    return StageExecutionReceiptSchema.parse({
      ...rest,
      status: "pending",
      updatedAtIso: updatedAt,
    });
  });
  assertHonestStageReceipts(nextStageReceipts);
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "visual_review",
    paused: false,
    pausedMs: (parsed.pausedMs ?? 0) + downtimeMs,
    pausedAtIso: undefined,
    endedAtIso: undefined,
    visualReviewStatus: "pending_visual_review",
    unmetRequirements: parsed.unmetRequirements.filter(reason => reason !== "critic_unavailable"),
    stageReceipts: nextStageReceipts,
    updatedAt,
  });
}

/**
 * Cancels an in-flight or paused creation job cleanly while preserving the current playable draft,
 * marking active/paused stage receipts as `"cancelled"` (never falsely `"completed"`).
 */
export function cancelCreationJob(
  receipt: CreationJobReceipt,
  params: { readonly reason?: string; readonly now?: string } = {},
): CreationJobReceipt {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const updatedAt = timestamp(params.now);
  const reason = params.reason?.trim();
  const nextStageReceipts = (parsed.stageReceipts ?? []).map((entry) =>
    entry.status === "running" || entry.status === "paused"
      ? StageExecutionReceiptSchema.parse({
          ...entry,
          status: "cancelled",
          ...(reason ? { unmetNote: truncateCreationDiagnostic(reason) } : {}),
          updatedAtIso: updatedAt,
        })
      : entry,
  );
  assertHonestStageReceipts(nextStageReceipts);
  const stopped = stopCreationJobWithGaps(parsed, {
    ...(reason ? { reason } : {}),
    stopReason: "user_cancelled",
    now: updatedAt,
  });
  return CreationJobReceiptSchema.parse({
    ...stopped,
    paused: false,
    stageReceipts: nextStageReceipts,
    updatedAt,
  });
}

export function creationElapsedMs(receipt: CreationJobReceipt, now = Date.now()): number {
  const start = Date.parse(receipt.startedAtIso ?? receipt.updatedAt);
  const end = receipt.pausedAtIso ?? receipt.endedAtIso ?? (isTerminalCreationJob(receipt) ? receipt.updatedAt : undefined);
  return Math.max(0, (end ? Date.parse(end) : now) - start - (receipt.pausedMs ?? 0));
}

/**
 * Projects a persisted `CreationJobReceipt` + live `ActiveAssetJobSnapshot[]` into the canonical
 * `@pressmake/protocol` `LiveStageProgressSnapshot` consumed by Workbench timelines.
 */
export function buildLiveStageProgressSnapshot(
  receipt: CreationJobReceipt,
  activeAssetJobs: readonly ActiveAssetJobSnapshot[] = [],
  opts: BuildLiveStageProgressOptions = {},
): LiveStageProgressSnapshot {
  const parsed = CreationJobReceiptSchema.parse(receipt);
  const validatedAssetJobs = activeAssetJobs.map((job) => ActiveAssetJobSnapshotSchema.parse(job));
  const stageReceipts = [...(parsed.stageReceipts ?? [])];
  assertHonestStageReceipts(stageReceipts);

  const depthMode = parsed.depthMode ?? inferCreationDepthMode(parsed.originalPrompt);
  const budget = parsed.budget ?? defaultDeepCreationBudget(depthMode);
  const terminal = isTerminalCreationJob(parsed);
  const paused = !terminal && Boolean(parsed.paused);
  const hasOwner = !terminal && !paused && opts.hasOwner === true;
  const activeStage = stageReceipts.find(e => (hasOwner && e.status === "running") ||
    (paused && e.status === "paused"))?.stage;
  const resumable = !terminal && !parsed.refinementRetryRunId && (paused || (hasOwner && budget.allowPauseResume));
  const elapsedMs = opts.elapsedMs ?? creationElapsedMs(parsed,
    hasOwner ? Date.now() : Date.parse(parsed.updatedAt));
  // Stage entries are replaced on every round. Count each recorded run once, including repairs.
  const runs = parsed.runs ?? [];
  const usage = [...runs, ...stageReceipts.filter(stage => !runs.some(run => run.stage === stage.stage))];
  const inputTokens = usage.reduce((sum, run) => sum + (run.inputTokens ?? 0), 0);
  const outputTokens = usage.reduce((sum, run) => sum + (run.outputTokens ?? 0), 0);
  const stepCount = usage.reduce((sum, run) => sum + (run.stepCount ??
    (run.attemptActions?.length ?? 0) + (run.attemptFailures?.length ?? 0)), 0);

  return LiveStageProgressSnapshotSchema.parse({
    jobId: parsed.jobId,
    depthMode, hasOwner, terminal,
    visualDeliveryStatus: parsed.visualReviewStatus,
    inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, stepCount,
    ...(hasOwner ? { heartbeatAtIso: new Date().toISOString(), waitingFor: opts.waitingFor } : {}),
    ...(parsed.activeDraftRevision ? { bestRevision: parsed.activeDraftRevision } : {}),
    ...(parsed.stage === "deliverable" && isCreationJobDeliverable(parsed) && parsed.deliverableRevision
      ? { deliverableRevision: parsed.deliverableRevision } : {}),
    ...(activeStage ? { activeStage } : {}),
    stageReceipts,
    activeAssetJobs: validatedAssetJobs,
    elapsedMs,
    estimatedCostUsd: parsed.totalEstimatedCostUsd ?? 0,
    paused,
    resumable,
    // Older receipts can still contain unbounded diagnostics.
    unmetRequirements: parsed.unmetRequirements.slice(0, 128).map(truncateCreationDiagnostic),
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
  const nextUnmet = boundedRequirements([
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
  const nextUnmet = boundedRequirements([
    ...parsed.unmetRequirements,
    ...(params.unmetRequirements ?? []),
  ]);
  const nextDraftRevision = params.activeDraftRevision ?? parsed.activeDraftRevision;
  return CreationJobReceiptSchema.parse({
    ...parsed,
    stage: "visual_review",
    ...(isLegacySingleReviewStop(parsed) ? {
      endedAtIso: undefined,
      pausedMs: (parsed.pausedMs ?? 0) + Math.max(0, Date.parse(timestamp(params.now)) - Date.parse(parsed.endedAtIso ?? parsed.updatedAt)),
    } : {}),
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
  const nextUnmet = boundedRequirements([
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
  const nextUnmet = boundedRequirements([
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
      ? {
          refinementRoundsCompleted: params.refinementRoundsCompleted,
          refinementRound: Math.min(parsed.maxRefinementRounds, Math.max(parsed.refinementRound, params.refinementRoundsCompleted)),
        }
      : {}),
  });
}

export function creationMachineGaps(receipt: CreationJobReceipt): string[] {
  return receipt.machineChecks?.length
    ? receipt.unmetRequirements.filter(gap => /^(WebGPU backend|Blender pipeline|Lighting|External model|Frame rate) (gap|pending)/.test(gap))
    : receipt.unmetRequirements;
}

/**
 * Records a formal multimodal VisualCriticVerdict onto a CreationJobReceipt, enforcing:
 * - Independent `evaluateVisualCriticGate` checks
 * - Ranked defect `TargetedRefinementPlan` generation
 * - Strict `shouldStopRefinementLoop` stopping bounds (up to 10 rounds, 2-round <3pt plateau,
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
  const cappedMaxRounds = Math.min(MAX_REFINEMENT_ROUNDS, Math.max(0, parsedReceipt.maxRefinementRounds));
  const selectedDefects = selectTopVisualDefects(verdict);
  const reviewDefects = convertCriticDefectsToReviewDefects(verdict.defects, verdict.confidence);
  const machineGaps = creationMachineGaps(parsedReceipt);
  const nextUnmet = boundedRequirements([...machineGaps, ...openVisualTargets(verdict.coverage).map(t =>
    [t.status === "defect" ? "需修正" : t.status === "unverifiable" ? "无法验证" : "未观察", t.quote, t.observation].join(" ")),
    ...verdict.unmetUserRequirements]);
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
  if (options.pendingComparison) {
    // Keep the baseline usable and recoverable without ending the job clock early.
    return { receipt: CreationJobReceiptSchema.parse({
      ...parsedReceipt, stage: "refining", latestCriticVerdictHash: verdictHash,
      visualReviewStatus: verdict.decision === "visual_passed" && gate.passed ? "visual_passed" : "visual_needs_refinement",
      deliverableRevision: undefined, unmetRequirements: nextUnmet, openDefects: reviewDefects, updatedAt: timestamp(options.now),
    }), selectedDefects };
  }
  if (verdict.decision === "visual_passed" && gate.passed && !nextUnmet.length) {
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
  // A visual pass cannot close a machine task (including on a subsequent improved draft).
  const loopHistory = machineGaps.length ? history.map(v => v.decision === "visual_passed"
    ? { ...v, decision: "needs_targeted_refinement" as const } : v) : history;
  const loopStop = shouldStopRefinementLoop(loopHistory, {
    maxRounds: cappedMaxRounds,
    ...(options.minGainPoints !== undefined ? { minGainPoints: options.minGainPoints } : {}),
    ...(options.minOverallScore !== undefined ? { minOverallScore: options.minOverallScore } : {}),
    ...(options.minCriticalScore !== undefined ? { minCriticalScore: options.minCriticalScore } : {}),
  });

  const explicitStop = options.plan?.stopReason;
  if (loopStop.stop || explicitStop || inferredRoundsCompleted >= cappedMaxRounds) {
    const reason: TargetedRefinementStopReason = loopStop.stop
      ? loopStop.reason
      : explicitStop ?? "max_rounds_reached";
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
      ...(finalPlan
        ? { targetedRefinementPlan: TargetedRefinementPlanSchema.parse({ ...finalPlan, stopReason: reason }) }
        : {}),
      unmetRequirements: nextUnmet,
      openDefects: reviewDefects,
      updatedAt: timestamp(options.now),
    });
    return { receipt: stopped, stopReason: reason, selectedDefects };
  }

  // 5. Continue into targeted refinement with a ranked plan
  const nextRoundIndex = Math.min(cappedMaxRounds, inferredRoundsCompleted + 1);
  const plan =
    options.plan !== undefined
      ? TargetedRefinementPlanSchema.parse(options.plan)
      : buildTargetedRefinementPlan({
          verdict,
          machineGaps,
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
  const nextUnmet = boundedRequirements([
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
  const parsed = CreationJobReceiptSchema.parse({
    ...receipt,
    unmetRequirements: boundedRequirements(receipt.unmetRequirements),
    ...(receipt.stageReceipts ? { stageReceipts: receipt.stageReceipts.map(boundedStageNote) } : {}),
    ...(receipt.runs ? { runs: receipt.runs.map(boundedStageNote) } : {}),
    ...(isTerminalCreationJob(receipt) ? { endedAtIso: receipt.endedAtIso ?? receipt.updatedAt } : {}),
  });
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

  async recordVerifiedEdit(revision: number, passed: boolean) {
    // Old completed receipts can name their own publication without identifying
    // an author lease. A later edit must not inherit that creation timeline.
    const unbound = !this.receipt.initialAttemptId && !this.receipt.checkpoint &&
      !this.receipt.iterationPlan && !this.receipt.stageReceipts?.some(stage => stage.attemptId) &&
      !this.receipt.runs?.some(run => run.attemptId);
    const { checkpoint: _old, deliverableRevision: _prior, targetedRefinementPlan: _plan,
      refinementRetryRunId: _retry,
      refinementDraft: _private, iterationPlan: _iteration, pausedAtIso: _pause, latestCriticVerdictHash: _verdict, ...job } = this.receipt;
    this.receipt = await saveCreationJobReceipt(this.projectDir, {
      ...job, stage: "stopped_with_gaps", paused: false,
      activeDraftRevision: unbound ? job.activeDraftRevision : revision, updatedAt: timestamp(),
      endedAtIso: job.endedAtIso ?? timestamp(), visualReviewStatus: passed ? "visual_passed" : "pending_visual_review",
      playabilityVerified: true, unmetRequirements: [], openDefects: [],
    });
  }

  async checkpoint(patch: Pick<Partial<CreationJobReceipt>, "iterationPlan" | "checkpoint" | "refinementDraft" | "refinementFailures" | "targetedRefinementPlan" | "refinementRoundsCompleted" | "machineChecks" | "unmetRequirements" | "runs" | "blenderJobReceipts">) {
    const draft = patch.refinementDraft ?? this.receipt.refinementDraft;
    const anchor = patch.checkpoint ?? this.receipt.checkpoint;
    this.receipt = await saveCreationJobReceipt(this.projectDir, {
      ...this.receipt, ...patch,
      ...(draft && (!anchor || anchor.revision !== draft.baselineRevision || anchor.casVersion !== draft.casVersion ||
        anchor.artifactDigestHex !== draft.baselineArtifactDigestHex) ? { refinementDraft: undefined } : {}),
      ...(patch.refinementRoundsCompleted !== undefined ? {
        refinementRound: Math.min(this.receipt.maxRefinementRounds, Math.max(this.receipt.refinementRound, patch.refinementRoundsCompleted)),
      } : {}),
      updatedAt: timestamp(),
    });
  }

  private async runGuardedMutation(
    mutate: (current: CreationJobReceipt) => CreationJobReceipt,
    guard: CreationJobMutationGuard = {},
  ): Promise<CreationJobReceipt | null> {
    const run = async (): Promise<CreationJobReceipt | null> => {
      if (guard.casGuard && !guard.casGuard()) return null;
      const next = mutate(this.receipt);
      this.receipt = await saveCreationJobReceipt(this.projectDir, next);
      return this.receipt;
    };
    return guard.withLock ? guard.withLock(run) : run();
  }

  async configureDepthMode(
    params: ConfigureCreationJobDepthModeParams & CreationJobMutationGuard,
  ): Promise<CreationJobReceipt | null> {
    return this.runGuardedMutation(
      (current) => configureCreationJobDepthMode(current, params),
      params,
    );
  }

  async recordStageReceipt(
    stageReceipt: StageExecutionReceipt,
    opts: CreationJobMutationGuard = {},
  ): Promise<CreationJobReceipt | null> {
    return this.runGuardedMutation(
      (current) => recordCreationJobStageReceipt(current, stageReceipt, opts.now),
      opts,
    );
  }

  async recordShadowScore(
    shadowScore: StageShadowScoreRecord,
    opts: CreationJobMutationGuard = {},
  ): Promise<CreationJobReceipt | null> {
    return this.runGuardedMutation(
      (current) => recordCreationJobShadowScore(current, shadowScore, opts.now),
      opts,
    );
  }

  async recordBlenderJobReceipt(
    blenderReceiptKey: string,
    opts: CreationJobMutationGuard = {},
  ): Promise<CreationJobReceipt | null> {
    return this.runGuardedMutation(
      (current) => recordCreationJobBlenderReceipt(current, blenderReceiptKey, opts.now),
      opts,
    );
  }

  async pauseJob(
    reason?: string,
    opts: CreationJobMutationGuard = {},
  ): Promise<CreationJobReceipt | null> {
    return this.runGuardedMutation(
      (current) =>
        pauseCreationJob(current, {
          ...(reason ? { reason } : {}),
          ...(opts.now ? { now: opts.now } : {}),
        }),
      opts,
    );
  }

  /** The caller has rechecked the ledger, files, permissions and limits under the writer lock. */
  async claimRefinementRetry(runId: string) {
    const now = timestamp();
    return this.runGuardedMutation(job => {
      if (job.stage !== "stopped_with_gaps" || job.runs?.at(-1)?.runId !== runId || job.refinementRetryRunId) {
        throw new Error("Refinement retry is no longer current");
      }
      return CreationJobReceiptSchema.parse({
        ...job, stage: "refining", refinementRetryRunId: runId,
        pausedMs: (job.pausedMs ?? 0) + Math.max(0, Date.parse(now) - Date.parse(job.endedAtIso ?? job.updatedAt)),
        endedAtIso: undefined, updatedAt: now,
        unmetRequirements: job.unmetRequirements.filter(reason => reason !== "refinement_author_failed"),
      });
    }, {});
  }

  async resumeJob(opts: CreationJobMutationGuard = {}): Promise<CreationJobReceipt | null> {
    return this.runGuardedMutation(
      (current) => resumeCreationJob(current, opts.now ? { now: opts.now } : {}),
      opts,
    );
  }

  async resumeVisualReview(opts: CreationJobMutationGuard = {}): Promise<CreationJobReceipt | null> {
    return this.runGuardedMutation(
      (current) => resumeVisualReview(current, opts.now ? { now: opts.now } : {}),
      opts,
    );
  }

  async cancelJob(
    reason?: string,
    opts: CreationJobMutationGuard = {},
  ): Promise<CreationJobReceipt | null> {
    return this.runGuardedMutation(
      (current) =>
        cancelCreationJob(current, {
          ...(reason ? { reason } : {}),
          ...(opts.now ? { now: opts.now } : {}),
        }),
      opts,
    );
  }

  buildLiveStageProgressSnapshot(
    activeAssetJobs: readonly ActiveAssetJobSnapshot[] = [],
    opts: BuildLiveStageProgressOptions = {},
  ): LiveStageProgressSnapshot {
    return buildLiveStageProgressSnapshot(this.receipt, activeAssetJobs, opts);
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
