import {
  MIN_VISUAL_CRITIC_CONFIDENCE, VisualCriticDimensionIdSchema, VisualCriticPairwiseResultSchema,
  VisualCriticVerdictSchema, canonicalJson, openVisualTargets,
  type VisualCoverage, type VisualCriticDefect, type VisualCriticPairwiseResult,
  type VisualCriticVerdict, type VisualTarget,
} from "@pressmake/protocol";

export function visualTargetIdentity({ sourceId, quote, kind, during, aspect }: VisualTarget): VisualTarget {
  return { sourceId, quote, kind, ...(during ? { during } : {}), ...(aspect ? { aspect } : {}) };
}

export type ActionDeclaration = { quote: string; views: readonly string[]; mode?: string | undefined };

export interface CandidateActionEvidenceSummary {
  readonly catalog?: readonly ActionDeclaration[];
  /** Verified failures after resolving retries on exactly the same device and mode. */
  readonly failedBindings?: readonly ActionDeclaration[];
  readonly declaredQuotes?: readonly string[];
  readonly observedQuotes?: readonly string[];
  readonly observedViewportsByQuote?: Readonly<Record<string, readonly string[]>>;
  readonly failedQuotes?: readonly string[];
  readonly failedViewportsByQuote?: Readonly<Record<string, readonly string[]>>;
  readonly reviewedQuotes?: readonly string[];
}

export interface CoverageRegressionCheckResult {
  readonly regressed: boolean;
  readonly reason?: string;
}

const DUPLICATE_KEY_IMAGE_OBSERVATION = "The same key image was used for distinct actions.";

/**
 * Distinguishes real visual/action regressions and coverage integrity breaks from
 * non-regressive sampling variance across independently reviewed frame packets:
 * - Always rejects missing coverage, intentDigestHex drift, or dropped baseline targets.
 * - Always rejects any previously `seen` target that becomes a confirmed `defect` (or `irrelevant`).
 * - Always rejects previously `seen` actions that become `unverifiable`, fail replay, were
 *   dropped from declared action probes, were reviewed in-packet yet remained `unobserved`,
 *   or failed duplicate-frame validation.
 * - Always rejects total observability collapse (baseline had `seen` items/actions, candidate has 0).
 * - Permits unsampled fine-grained `seen -> unobserved/unverifiable` fluctuations (and unsampled
 *   actions outside the current packet/playtest budget when not failed or dropped) so a blind
 *   A/B winner with passing hard gates and non-regressing scores is not vetoed by packet variance.
 */
export function assessCoverageRegression(
  baseline?: VisualCoverage,
  candidate?: VisualCoverage,
  actionEvidence?: CandidateActionEvidenceSummary,
): CoverageRegressionCheckResult {
  if (!baseline) return { regressed: false };
  if (!candidate || baseline.intentDigestHex !== candidate.intentDigestHex) {
    return { regressed: true, reason: "previously established visual requirement lost or regressed." };
  }
  const candidateById = new Map(candidate.items.map(item => [item.id, item]));
  const candidateDuringSequenceQuotes = new Set(
    candidate.items.filter(item => item.during && item.sequence).map(item => item.during!),
  );
  const declaredSet = actionEvidence?.declaredQuotes ? new Set(actionEvidence.declaredQuotes) : undefined;
  const observedSet = new Set(actionEvidence?.observedQuotes ?? []);
  const failedSet = new Set(actionEvidence?.failedQuotes ?? []);
  const reviewedSet = actionEvidence?.reviewedQuotes ? new Set(actionEvidence.reviewedQuotes) : undefined;

  let baselineSeenCount = 0;
  let baselineSeenActions = 0;
  for (const old of baseline.items) {
    if (old.kind === "context") continue;
    const next = candidateById.get(old.id);
    if (!next || canonicalJson(visualTargetIdentity(old)) !== canonicalJson(visualTargetIdentity(next))) {
      return { regressed: true, reason: "previously established visual requirement lost or regressed." };
    }
    if (old.status !== "seen") continue;
    baselineSeenCount += 1;
    if (old.kind === "action") baselineSeenActions += 1;
    if (next.status === "defect" || next.status === "irrelevant") {
      return { regressed: true, reason: `previously established visual requirement regressed to ${next.status} (${old.quote}).` };
    }
    if (old.kind === "action") {
      if (next.status === "unverifiable") {
        return { regressed: true, reason: `previously verified action became unverifiable (${old.quote}).` };
      }
      // A fresh observation may come from another device. Check the original
      // declaration and replay independently of which image won packet space.
      const original = old.sequence;
      const matches = (entry: ActionDeclaration) => entry.quote === old.quote && (!original ||
        (entry.views.includes(original.viewport) && (!entry.mode || entry.mode === original.mode)));
      if ((declaredSet && !declaredSet.has(old.quote)) ||
          (actionEvidence?.catalog && !actionEvidence.catalog.some(matches))) {
        return { regressed: true, reason: `previously verified action probe removed (${old.quote}).` };
      }
      if (actionEvidence?.failedBindings?.some(matches) ||
          (failedSet.has(old.quote) && !observedSet.has(old.quote))) {
        return { regressed: true, reason: `previously verified action failed replay (${old.quote}).` };
      }
      const priorViewport = old.sequence?.viewport;
      const failedViews = priorViewport ? actionEvidence?.failedViewportsByQuote?.[old.quote] : undefined;
      const observedViews = priorViewport ? actionEvidence?.observedViewportsByQuote?.[old.quote] : undefined;
      if (priorViewport && Array.isArray(failedViews) && failedViews.includes(priorViewport) &&
          !(Array.isArray(observedViews) && observedViews.includes(priorViewport))) {
        return { regressed: true, reason: `previously verified action failed on ${priorViewport} (${old.quote}).` };
      }
      if (next.status === "seen") continue;
      if (!declaredSet || next.observation.includes(DUPLICATE_KEY_IMAGE_OBSERVATION) || candidateDuringSequenceQuotes.has(old.quote)) {
        return { regressed: true, reason: `previously verified action lost valid observation (${old.quote}).` };
      }
      if (reviewedSet?.has(old.quote)) {
        return { regressed: true, reason: `previously verified action was not observed in reviewed frames (${old.quote}).` };
      }
    }
  }

  const candidateSeenCount = candidate.items.filter(item => item.kind !== "context" && item.status === "seen").length;
  const candidateSeenActions = candidate.items.filter(item => item.kind === "action" && item.status === "seen").length;
  if ((baselineSeenCount > 0 && candidateSeenCount === 0) ||
      (baselineSeenActions > 0 && candidateSeenActions === 0)) {
    return { regressed: true, reason: "previously established visual requirement lost or regressed." };
  }
  return { regressed: false };
}

export const DEFECT_SEVERITY_RANK: Readonly<Record<VisualCriticDefect["severity"], number>> = Object.freeze({
  blocker: 3,
  major: 2,
  minor: 1,
});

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
