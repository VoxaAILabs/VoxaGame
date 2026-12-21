import { expect, it } from "vitest";
import { VisualCriticVerdictSchema } from "@pressmake/protocol";
import { buildVisualCriticContext, projectVersionDecision, type ProjectVersionInput } from "./index.js";

function verdict(hex: string, score: number) {
  return VisualCriticVerdictSchema.parse({
    reviewVersion: 1, artifactDigestHex: hex.repeat(64), evidenceManifestHash: "d".repeat(64),
    reviewerModelId: "reviewer", blindIsolationVerified: true, confidence: 0.97, decision: "visual_passed",
    dimensionScores: buildVisualCriticContext().dimensions.map(dimension => ({ dimension, score, rationale: "Visible" })),
    overallScore: score, minCriticalScore: score, defects: [], unmetUserRequirements: [],
    reviewedAtIso: "2026-01-01T00:00:00.000Z",
  });
}

function state(): ProjectVersionInput {
  const baseline = verdict("a", 83);
  const candidate = verdict("b", 90);
  return {
    active: "v3", mounted: "v3", acknowledged: "v3", candidate: "v4", best: "v2", published: "v1",
    generation: 5, inputBusy: false, archived: false,
    candidateDigest: candidate.artifactDigestHex, bestDigest: baseline.artifactDigestHex,
    review: {
      expectedActive: "v3", expectedBest: "v2", generation: 5, candidate: "v4",
      trustedHardware: true, matchedActionsAndViewports: true,
      comparison: {
        baseline, candidate,
        pairwise: { candidateAId: "v2", candidateBId: "v4", winner: "B", scoreDelta: 7,
          presentedOrder: ["B", "A"], rationale: "Better readability" },
        hardGates: { gameplayHardGatePassed: true, performanceHardGatePassed: true, hardConstraintsRegressed: false },
      },
    },
  };
}

it("allows only a bound, verified win without changing any authoritative version", () => {
  const current = state();
  const before = structuredClone(current);
  expect(projectVersionDecision(current)).toMatchObject({
    active: "v3", candidate: "v4", best: "v2", published: "v1", playing: "v3",
    canAdopt: true, waitingForSwitch: false, canContinuePlaying: true,
  });
  expect(current).toEqual(before);
});

it("reports the acknowledged mount while a different active version is pending", () => {
  expect(projectVersionDecision({ ...state(), mounted: "v2", acknowledged: "v2" })).toMatchObject({
    playing: "v2", canContinuePlaying: true, waitingForSwitch: true, canAdopt: false,
  });
  expect(projectVersionDecision({ ...state(), acknowledged: "v2" })).toMatchObject({
    playing: null, canContinuePlaying: false, waitingForSwitch: true, canAdopt: false,
  });
});

it.each([
  { candidateDigest: "a".repeat(64) }, { bestDigest: "b".repeat(64) },
  { inputBusy: true }, { archived: true }, { generation: 6 }, { best: "v0" }, { candidate: "v5" },
])("defers a stale or busy candidate %o", patch => {
  expect(projectVersionDecision({ ...state(), ...patch }).canAdopt).toBe(false);
});

it.each([
  { trustedHardware: false }, { matchedActionsAndViewports: false }, { expectedActive: "v2" },
])("keeps unverified candidates private %o", patch => {
  const current = state();
  expect(projectVersionDecision({ ...current, review: { ...current.review!, ...patch } }).canAdopt).toBe(false);
});

it("rejects missing proof, ties, invalid comparisons and regressed hard gates", () => {
  const current = state();
  const { comparison } = current.review!;
  current.review!.comparison = { ...comparison, pairwise: { ...comparison.pairwise!, winner: "tie", scoreDelta: 0 } };
  expect(projectVersionDecision(current).canAdopt).toBe(false);
  const failed = state();
  failed.review!.comparison = { ...comparison, hardGates: { ...comparison.hardGates, hardConstraintsRegressed: true } };
  expect(projectVersionDecision(failed).canAdopt).toBe(false);
  const unbound = state();
  delete unbound.candidateDigest;
  expect(projectVersionDecision(unbound).canAdopt).toBe(false);
  const invalid = state();
  invalid.review!.comparison.candidate.evidenceManifestHash = "invalid";
  expect(projectVersionDecision(invalid)).toMatchObject({ canAdopt: false, reason: "invalid-evidence" });
  delete failed.review;
  expect(projectVersionDecision(failed).canAdopt).toBe(false);
});
