import { openVisualTargets, VisualCoverageSchema } from "./visual-coverage.js";
export * from "./visual-coverage.js";
import { z } from "zod";
import { isValidSha256Hex } from "./codec.js";

/** One visual review request. The transport must allow time for the provider to settle. */
export const VISUAL_REVIEW_TIMEOUT_MS = 300_000;
export const MAX_VISUAL_REVIEW_BYTES = 32 * 1024 * 1024;
export const MAX_VISUAL_REVIEW_FRAMES = 24;

export const VisualCriticDimensionIdSchema = z.enum([
  "composition_spatial_depth",
  "geometry_proportion",
  "lighting_pbr_reflections",
  "atmosphere_color_cohesion",
  "motion_camera_craft",
  "gameplay_readability",
]);
export type VisualCriticDimensionId = z.infer<typeof VisualCriticDimensionIdSchema>;

export const VisualDefectSeveritySchema = z.enum(["blocker", "major", "minor"]);
export type VisualDefectSeverity = z.infer<typeof VisualDefectSeveritySchema>;

export const VisualCriticDefectSchema = z
  .object({
    defectId: z.string().trim().min(1).max(120),
    severity: VisualDefectSeveritySchema,
    dimension: VisualCriticDimensionIdSchema,
    frameIds: z.array(z.string().trim().min(1).max(120)).min(1).max(32),
    regionHint: z.string().trim().min(1).max(320),
    observedProblem: z.string().trim().min(1).max(600),
    targetSlotOrModule: z.string().trim().min(1).max(200),
    reproducibleCheck: z.string().trim().min(1).max(500),
    fixBudgetHint: z.string().trim().min(1).max(240).optional(),
  })
  .strict();
export type VisualCriticDefect = z.infer<typeof VisualCriticDefectSchema>;

export const VisualCriticDimensionScoreSchema = z
  .object({
    dimension: VisualCriticDimensionIdSchema,
    score: z.number().finite().min(0).max(100),
    rationale: z.string().trim().min(1).max(600),
  })
  .strict();
export type VisualCriticDimensionScore = z.infer<typeof VisualCriticDimensionScoreSchema>;

const CandidateSlotSchema = z.enum(["A", "B"]);

export const VisualCriticPairwiseResultSchema = z
  .object({
    candidateAId: z.string().trim().min(1).max(120),
    candidateBId: z.string().trim().min(1).max(120),
    presentedOrder: z
      .tuple([CandidateSlotSchema, CandidateSlotSchema])
      .refine(([first, second]) => first !== second, "presentedOrder must include both A and B"),
    winner: z.enum(["A", "B", "tie"]),
    scoreDelta: z.number().finite().min(-100).max(100),
    rationale: z.string().trim().min(1).max(600),
  })
  .strict();
export type VisualCriticPairwiseResult = z.infer<typeof VisualCriticPairwiseResultSchema>;

export const VisualCriticDecisionSchema = z.enum([
  "visual_passed",
  "needs_targeted_refinement",
  "pending_visual_review",
  "rejected_regression",
]);
// Historical receipts retain the fourth value. Model replies for one artifact never may.
export const SingleVisualCriticDecisionSchema = VisualCriticDecisionSchema.exclude(["rejected_regression"]);
export type VisualCriticDecision = z.infer<typeof VisualCriticDecisionSchema>;

const verdictFields = z
  .object({
    reviewVersion: z.literal(1),
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    coverage: VisualCoverageSchema.optional(),
    experienceReviewHash: z.string().refine(isValidSha256Hex).optional(),
    evidenceManifestHash: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    reviewerModelId: z.string().trim().min(1).max(160),
    blindIsolationVerified: z.boolean(),
    /** Only the host binds observations to bytes shown to the independent reviewer. */
    lightingObservations: z.array(z.object({
      frame: z.string().regex(/^Frame [1-9]\d*$/),
      sha256Hex: z.string().refine(isValidSha256Hex),
      shading: z.string().trim().min(1).max(500),
      contact: z.string().trim().min(1).max(500),
      surface: z.string().trim().min(1).max(500),
    }).strict()).optional(),
    dimensionScores: z.array(VisualCriticDimensionScoreSchema).min(1).max(6),
    overallScore: z.number().finite().min(0).max(100),
    minCriticalScore: z.number().finite().min(0).max(100),
    defects: z.array(VisualCriticDefectSchema).max(64),
    unmetUserRequirements: z.array(z.string().trim().min(1).max(500)).max(64),
    /** One reference per observation. Several observations can concern the same brief clause. */
    unmetRequirementIds: z.array(z.string().trim().min(1).max(120)).max(64).optional(),
    reportedDecision: VisualCriticDecisionSchema.optional(),
    normalizationReason: z.enum(["single_artifact", "gate_failed", "invalid_evidence"]).optional(),
    confidence: z.number().finite().min(0).max(1),
    decision: VisualCriticDecisionSchema,
    pairwise: VisualCriticPairwiseResultSchema.optional(),
    reviewedAtIso: z.string().datetime(),
  })
  .strict();

/** Only the model-authored fields. Evidence hashes and reviewer identity belong to the host. */
export const VisualCriticResponseSchema = verdictFields.pick({
  overallScore: true, minCriticalScore: true, defects: true,
  unmetUserRequirements: true, unmetRequirementIds: true, confidence: true,
}).extend({
  dimensionScores: verdictFields.shape.dimensionScores.length(VisualCriticDimensionIdSchema.options.length)
    .refine(scores => new Set(scores.map(score => score.dimension)).size === scores.length, "Duplicate dimension"),
  lightingObservations: z.array(verdictFields.shape.lightingObservations.unwrap().element.omit({ sha256Hex: true })).optional(),
  decision: SingleVisualCriticDecisionSchema,
}).superRefine((reply, ctx) => {
  if ((reply.unmetRequirementIds?.length ?? 0) !== reply.unmetUserRequirements.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Each unmet observation must reference a requirement" });
  }
});
export type VisualCriticResponse = z.infer<typeof VisualCriticResponseSchema>;

export const VisualCriticVerdictSchema = verdictFields
  .superRefine((verdict, ctx) => {
    if (verdict.unmetRequirementIds && verdict.unmetRequirementIds.length !== verdict.unmetUserRequirements.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Each unmet observation must reference a requirement" });
    }
    const seenDims = new Set<string>();
    for (const entry of verdict.dimensionScores) {
      if (seenDims.has(entry.dimension)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate visual critic dimension score: ${entry.dimension}`,
        });
      }
      seenDims.add(entry.dimension);
    }
    const seenDefects = new Set<string>();
    for (const defect of verdict.defects) {
      if (seenDefects.has(defect.defectId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate visual critic defectId: ${defect.defectId}`,
        });
      }
      seenDefects.add(defect.defectId);
    }
  });
export type VisualCriticVerdict = z.infer<typeof VisualCriticVerdictSchema>;

export const TargetedRefinementStopReasonSchema = z.enum([
  "visual_passed",
  "max_rounds_reached",
  "no_improvement_plateau",
  "user_cancelled",
  "budget_exhausted",
  "critic_unavailable",
  "no_actionable_evidence",
]);
export type TargetedRefinementStopReason = z.infer<typeof TargetedRefinementStopReasonSchema>;

export const TargetedRefinementPlanSchema = z
  .object({
    roundIndex: z.number().int().min(1).max(10),
    maxRounds: z.number().int().min(1).max(10),
    unmetRequirementIds: z.array(z.string().min(1).max(120)).max(128).optional(),
    selectedDefectIds: z.array(z.string().trim().min(1).max(120)).max(64),
    fixPromptDirectives: z.array(z.string().trim().min(1).max(600)).max(16),
    baselineArtifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    baselineOverallScore: z.number().finite().min(0).max(100).optional(),
    stopReason: TargetedRefinementStopReasonSchema.optional(),
  })
  .strict()
  .superRefine((plan, ctx) => {
    if (plan.roundIndex > plan.maxRounds) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `roundIndex (${plan.roundIndex}) exceeds maxRounds (${plan.maxRounds})`,
      });
    }
    if (new Set(plan.selectedDefectIds).size !== plan.selectedDefectIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "selectedDefectIds must be unique",
      });
    }
  });
export type TargetedRefinementPlan = z.infer<typeof TargetedRefinementPlanSchema>;

export interface VisualCriticGateOptions {
  minOverallScore?: number;
  minCriticalScore?: number;
}

export interface VisualCriticGateResult {
  passed: boolean;
  reasons: string[];
}

// Below even odds the critic must review again before a release or a comparison.
export const MIN_VISUAL_CRITIC_CONFIDENCE = 0.5;
export const DEFAULT_VISUAL_CRITIC_MIN_OVERALL_SCORE = 80;
export const DEFAULT_VISUAL_CRITIC_MIN_CRITICAL_SCORE = 70;

/**
 * Evaluates whether a host visual critic verdict satisfies the formal Wave 2 visual release gate:
 * - `blindIsolationVerified === true`
 * - `overallScore >= minOverallScore` (default 80)
 * - `minCriticalScore >= minCriticalScore` (default 70) and no dimension score below threshold
 * - zero `blocker` defects
 * - zero `unmetUserRequirements`
 */
export function evaluateVisualCriticGate(
  verdict: VisualCriticVerdict,
  opts?: VisualCriticGateOptions,
): VisualCriticGateResult {
  const minOverallScore = opts?.minOverallScore ?? DEFAULT_VISUAL_CRITIC_MIN_OVERALL_SCORE;
  const minCriticalScore = opts?.minCriticalScore ?? DEFAULT_VISUAL_CRITIC_MIN_CRITICAL_SCORE;
  const reasons: string[] = [];

  if (verdict.coverage) {
    const open = openVisualTargets(verdict.coverage);
    if (open.length || !verdict.coverage.items.some(item => item.status === "seen")) {
      reasons.push("Visual requirements still need evidence or correction: " + open.map(t => t.id).join(", "));
    }
  }
  if (!(verdict.confidence >= MIN_VISUAL_CRITIC_CONFIDENCE)) {
    reasons.push("Visual critic confidence is too low for delivery");
  }
  if (verdict.dimensionScores.length !== VisualCriticDimensionIdSchema.options.length) {
    reasons.push("Visual critic did not score all dimensions");
  }
  if (verdict.blindIsolationVerified !== true) {
    reasons.push("Visual critic blind isolation was not verified");
  }
  if (verdict.overallScore < minOverallScore) {
    reasons.push(
      `Visual critic overallScore ${verdict.overallScore} is below threshold ${minOverallScore}`,
    );
  }
  const minDimensionScore =
    verdict.dimensionScores.length > 0
      ? Math.min(...verdict.dimensionScores.map((entry) => entry.score))
      : verdict.minCriticalScore;
  const effectiveMinCritical = Math.min(verdict.minCriticalScore, minDimensionScore);
  if (effectiveMinCritical < minCriticalScore) {
    reasons.push(
      `Visual critic minCriticalScore ${effectiveMinCritical} is below threshold ${minCriticalScore}`,
    );
  }
  const blockers = verdict.defects.filter((defect) => defect.severity === "blocker");
  if (blockers.length > 0) {
    reasons.push(
      `Visual critic reported ${blockers.length} blocker defect(s): ${blockers
        .slice(0, 3)
        .map((d) => d.defectId)
        .join(", ")}`,
    );
  }
  if (verdict.unmetUserRequirements.length > 0) {
    reasons.push(
      `Visual critic reported ${verdict.unmetUserRequirements.length} unmet user requirement(s)`,
    );
  }

  return {
    passed: reasons.length === 0,
    reasons,
  };
}

export interface RefinementLoopStopOptions {
  maxRounds?: number;
  minGainPoints?: number;
  minOverallScore?: number;
  minCriticalScore?: number;
}

export type RefinementLoopStopDecision =
  | { stop: false }
  | { stop: true; reason: TargetedRefinementStopReason };

function isNonImprovingTransition(
  previous: VisualCriticVerdict,
  current: VisualCriticVerdict,
  minGainPoints: number,
): boolean {
  if (current.decision === "rejected_regression") return true;
  if (previous.coverage && current.coverage) {
    const gaps = openVisualTargets(previous.coverage);
    if (gaps.length && gaps.some(g => current.coverage!.items.some(t => t.id === g.id && t.status === "seen")) &&
        current.overallScore >= previous.overallScore) return false;
    if (gaps.length && gaps.every(g => current.coverage!.items.some(t => t.id === g.id && t.status === g.status))) return true;
  }
  const scoreGain = current.overallScore - previous.overallScore;
  if (scoreGain < minGainPoints) return true;
  if (
    current.pairwise &&
    (current.pairwise.winner === "tie" || current.pairwise.scoreDelta <= 0)
  ) {
    return true;
  }
  return false;
}

/**
 * Determines whether the targeted visual refinement loop should stop based on chronological
 * verdict history `[baseline, round1, round2, ...]`:
 * - Latest verdict passed gate with `decision === "visual_passed"` -> `visual_passed`
 * - Completed refinement rounds (`history.length - 1`) >= `maxRounds` (default 3) -> `max_rounds_reached`
 * - Two consecutive refinement rounds gained `< minGainPoints` (default 3) or failed to achieve a pairwise net win -> `no_improvement_plateau`
 */
export function shouldStopRefinementLoop(
  history: readonly VisualCriticVerdict[],
  opts?: RefinementLoopStopOptions,
): RefinementLoopStopDecision {
  if (history.length === 0) {
    return { stop: false };
  }

  const maxRounds = opts?.maxRounds ?? 3;
  const minGainPoints = opts?.minGainPoints ?? 3;
  const latest = history[history.length - 1]!;

  const gate = evaluateVisualCriticGate(latest, {
    ...(opts?.minOverallScore !== undefined ? { minOverallScore: opts.minOverallScore } : {}),
    ...(opts?.minCriticalScore !== undefined ? { minCriticalScore: opts.minCriticalScore } : {}),
  });
  if (latest.decision === "visual_passed" && gate.passed) {
    return { stop: true, reason: "visual_passed" };
  }

  const completedRounds = Math.max(0, history.length - 1);
  if (completedRounds >= maxRounds) {
    return { stop: true, reason: "max_rounds_reached" };
  }

  if (history.length >= 3) {
    const prev2 = history[history.length - 3]!;
    const prev1 = history[history.length - 2]!;
    if (
      isNonImprovingTransition(prev2, prev1, minGainPoints) &&
      isNonImprovingTransition(prev1, latest, minGainPoints)
    ) {
      return { stop: true, reason: "no_improvement_plateau" };
    }
  }

  return { stop: false };
}

/** Shared wire format for the desktop SecretStore and test-only HTTP adapters. */
export function visualCriticRequestBody(protocol: "openai-completions" | "google-generative-ai" | "openai-responses" | "anthropic-messages",
  model: string, system: string, user: string,
  frames: readonly { slotLabel: string; role: string; mimeType: string; base64: string }[]) {
  if (protocol === "openai-responses") {
    const content = [{ type: "input_text", text: user }, ...frames.map(f => ({
      type: "input_image", image_url: "data:" + f.mimeType + ";base64," + f.base64,
    }))];
    return { model, instructions: system, store: false, tools: [], input: [{ role: "user", content }],
      text: { format: { type: "json_object" } } };
  }
  if (protocol === "anthropic-messages") {
    const content = [{ type: "text", text: user }, ...frames.map(f => ({
      type: "image", source: { type: "base64", media_type: f.mimeType, data: f.base64 },
    }))];
    return { model, system, max_tokens: 4096, messages: [{ role: "user", content }] };
  }
  if (protocol === "google-generative-ai") {
    const parts = [{ text: user }, ...frames.flatMap(f => [
      { text: f.slotLabel + " (" + f.role + ")" },
      { inlineData: { mimeType: f.mimeType, data: f.base64 } },
    ])];
    return { systemInstruction: { parts: [{ text: system }] }, contents: [{ role: "user", parts }],
      generationConfig: { temperature: 0, responseMimeType: "application/json" } };
  }
  const content = [{ type: "text", text: user }, ...frames.flatMap(f => [
    { type: "text", text: f.slotLabel + " (" + f.role + ")" },
    { type: "image_url", image_url: { url: "data:" + f.mimeType + ";base64," + f.base64 } },
  ])];
  return { model, temperature: 0, response_format: { type: "json_object" },
    messages: [{ role: "system", content: system }, { role: "user", content }] };
}
