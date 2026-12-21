import { VisualCriticVerdictSchema } from "@pressmake/protocol";
import { shouldAdoptRefinedCandidate, type ShouldAdoptRefinedCandidateInput } from "./adoption.js";

export interface ProjectVersionInput {
  /** Version IDs projected by the host. Published is independent of review and preview. */
  active: string | null;
  candidate: string | null;
  best: string | null;
  published: string | null;
  mounted: string | null;
  acknowledged: string | null;
  inputBusy: boolean;
  archived: boolean;
  generation: number;
  /** Current digests from the host snapshot, independent of the review receipt. */
  candidateDigest?: string;
  bestDigest?: string;
  review?: {
    generation: number;
    expectedActive: string | null;
    expectedBest: string | null;
    candidate: string;
    matchedActionsAndViewports: boolean;
    trustedHardware: boolean;
    comparison: ShouldAdoptRefinedCandidateInput;
  };
}

/** Advisory only. The host rechecks authority and performs compare-and-swap.
 * A switch, best update or publish is never inferred from a review or mount request. */
export function projectVersionDecision(state: ProjectVersionInput) {
  const { active, candidate, best, published, review } = state;
  const playing = state.mounted && state.acknowledged === state.mounted ? state.mounted : null;
  const result = (reason: string, canAdopt = false) => ({
    active, candidate, best, published, playing,
    canContinuePlaying: Boolean(playing) && !state.archived,
    waitingForSwitch: Boolean(active && playing !== active) && !state.archived,
    canAdopt, reason,
  });
  if (state.archived) return result("archived");
  if (!candidate || candidate === best) return result("no-candidate");
  if (state.inputBusy) return result("input-busy");
  if (active && playing !== active) return result("awaiting-mount-ack");
  if (!review || !best) return result("missing-review");
  if (review.generation !== state.generation || review.expectedActive !== active ||
      review.expectedBest !== best || review.candidate !== candidate) return result("stale-review");
  if (review.trustedHardware !== true || review.matchedActionsAndViewports !== true) return result("unverified-evidence");
  const { comparison } = review;
  if (!VisualCriticVerdictSchema.safeParse(comparison?.baseline).success ||
      !VisualCriticVerdictSchema.safeParse(comparison?.candidate).success) return result("invalid-evidence");
  const pair = comparison.pairwise ?? comparison.candidate.pairwise;
  if (pair?.candidateAId !== best || pair.candidateBId !== candidate ||
      comparison.baseline.artifactDigestHex !== state.bestDigest ||
      comparison.candidate.artifactDigestHex !== state.candidateDigest) return result("unbound-comparison");
  const decision = shouldAdoptRefinedCandidate(comparison);
  return result(decision.reason, decision.adopt);
}
