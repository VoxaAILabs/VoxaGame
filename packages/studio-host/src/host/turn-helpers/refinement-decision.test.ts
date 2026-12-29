import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { encodePngRgba, LedgerConflictError, LocalCasStore } from "@pressmake/core";
import {
  PlaytestEvidenceSchema,
  VisualCriticVerdictSchema,
  type PlaytestEvidence,
  type RuntimeEnvironmentInfo,
  type VisualCoverage,
  type VisualCriticVerdict,
  type VisualReviewEvidenceManifest,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildBlindVisualCriticPacket } from "../../verification/visual-critic.js";
import type { OpenProjectSession } from "../types.js";
import {
  assessRefinementPerformance,
  decideAfterCandidateReview,
  decideOnPairwiseComparisonFailure,
  decideOnVerificationFailure,
  evaluateExplicitFrameRateGaps,
  parseExplicitFrameRateRequirements,
  resolveActionComparison,
  selectNextRefinementStep,
  type PerformanceEvidence,
} from "./refinement-decision.js";
import { sealRefinementDraft } from "./refinement-draft.js";

const DIMENSIONS = [
  "composition_spatial_depth",
  "geometry_proportion",
  "lighting_pbr_reflections",
  "atmosphere_color_cohesion",
  "motion_camera_craft",
  "gameplay_readability",
] as const;

function makeVerdict(opts: {
  artifactDigestHex?: string;
  overallScore?: number;
  minCriticalScore?: number;
  decision?: VisualCriticVerdict["decision"];
  pairwise?: VisualCriticVerdict["pairwise"];
  defects?: VisualCriticVerdict["defects"];
  unmetUserRequirements?: string[];
  unmetRequirementIds?: string[];
  evidenceManifestHash?: string;
}): VisualCriticVerdict {
  const overall = opts.overallScore ?? 72;
  const minCritical = opts.minCriticalScore ?? overall;
  return VisualCriticVerdictSchema.parse({
    reviewVersion: 1,
    artifactDigestHex: opts.artifactDigestHex ?? "a".repeat(64),
    evidenceManifestHash: opts.evidenceManifestHash ?? "b".repeat(64),
    reviewerModelId: "blind-critic",
    blindIsolationVerified: true,
    dimensionScores: DIMENSIONS.map((dimension, idx) => ({
      dimension,
      score: idx === 1 ? minCritical : overall,
      rationale: "Structured visual review.",
    })),
    overallScore: overall,
    minCriticalScore: minCritical,
    defects: opts.defects ?? [],
    unmetUserRequirements: opts.unmetUserRequirements ?? [],
    ...(opts.unmetRequirementIds ? { unmetRequirementIds: opts.unmetRequirementIds } : {}),
    confidence: 0.95,
    decision: opts.decision ?? (overall >= 80 && minCritical >= 70 ? "visual_passed" : "needs_targeted_refinement"),
    reviewedAtIso: "2026-12-16T00:00:00.000Z",
    ...(opts.pairwise ? { pairwise: opts.pairwise } : {}),
  });
}

function makePerf(overrides: Partial<NonNullable<RuntimeEnvironmentInfo["frameTiming"]>> = {}): PerformanceEvidence {
  return {
    environments: (["desktop", "mobile"] as const).map((viewportId) => ({
      viewportId,
      viewportWidth: viewportId === "desktop" ? 1280 : 390,
      viewportHeight: viewportId === "desktop" ? 720 : 844,
      browserName: "chromium",
      browserVersion: "156",
      webgl2Available: true,
      renderMode: "hardware",
      gpuBackend: "apple metal-3",
      gameplayCanvasBackend: "webgpu",
      frameTiming: {
        source: "webgpu-submit",
        firstSceneFrameMs: 410,
        frameCount: 180,
        steadyIntervals: 170,
        steadyP50Ms: 16.7,
        steadyP95Ms: 16.7,
        steadyP99Ms: 16.8,
        over50ms: 0,
        ...overrides,
      },
    })),
  };
}

const PASSING_GATES = {
  gameplayHardGatePassed: true,
  performanceHardGatePassed: true,
  hardConstraintsRegressed: false,
} as const;

const PASSING_PERF = assessRefinementPerformance(makePerf(), makePerf(), []);

describe("refinement-decision pure state machine", () => {
  it("never promotes from a local detail win without the full-frame win, gameplay and independent review", () => {
    const baseline = makeVerdict({ overallScore: 72 });
    const patch = {
      candidateAId: "rev-1", candidateBId: "round-2", presentedOrder: ["B", "A"],
      winner: "B", scoreDelta: 90, rationale: "Cleaner contact in the native patch.",
    } satisfies NonNullable<VisualCriticVerdict["pairwise"]>;
    const primary = { ...patch, scoreDelta: 4, rationale: "Better full-frame readability." };
    const review = (winner: "A" | "B" | "tie", gameplay = true, score = 88) =>
      decideAfterCandidateReview({
        isWorkingHead: true, authorRound: 0, configuredMaxRounds: 1, canInvokeAuthor: false,
        canRepairBaseline: false, baselineVerdict: baseline, history: [baseline], performance: PASSING_PERF,
        hardGates: { ...PASSING_GATES, gameplayHardGatePassed: gameplay },
        candidateVerdict: makeVerdict({
          artifactDigestHex: "c".repeat(64), overallScore: score,
          pairwise: resolveActionComparison({
            ...primary, winner, scoreDelta: winner === "B" ? 4 : winner === "tie" ? 0 : -4,
          }, patch),
        }),
      });
    expect(review("A").action).toBe("reject_and_stop");
    expect(review("tie").action).toBe("reject_and_stop");
    expect(review("B", false).action).toBe("reject_and_stop");
    expect(review("B", true, 75).action).not.toBe("promote");
    expect(review("B").action).toBe("promote");
    expect(resolveActionComparison(primary, patch)).toMatchObject({ winner: "B", scoreDelta: 4 });
    expect(resolveActionComparison(primary, { ...patch, winner: "A", scoreDelta: -5 })).toMatchObject({
      winner: "A", scoreDelta: -5,
    });
  });

  it("retains a measured gameplay repair privately on a visual tie or win without granting publication", () => {
    const baseline = makeVerdict({ overallScore: 87 });
    const candidate = makeVerdict({ artifactDigestHex: "c".repeat(64), overallScore: 87, pairwise: {
      candidateAId: "rev-1", candidateBId: "working-head", presentedOrder: ["A", "B"],
      winner: "tie", scoreDelta: 0, rationale: "Equal appearance.",
    } });
    const options = { isWorkingHead: true, authorRound: 0, configuredMaxRounds: 1, canInvokeAuthor: true,
      canRepairBaseline: false, baselineVerdict: baseline, candidateVerdict: candidate, performance: PASSING_PERF,
      hardGates: PASSING_GATES, history: [baseline], gameplayRepair: "No overdraft" };
    expect(decideAfterCandidateReview(options)).toMatchObject({
      action: "seal_private_draft", draftKind: "gameplay_repair", continueLoop: false,
    });
    expect(decideAfterCandidateReview({ ...options, candidateVerdict: {
      ...candidate, pairwise: { ...candidate.pairwise!, winner: "B", scoreDelta: 1 },
    } })).toMatchObject({ action: "seal_private_draft", draftKind: "gameplay_repair" });
    for (const override of [{ hardGates: { ...PASSING_GATES, gameplayHardGatePassed: false } },
      { hardGates: { ...PASSING_GATES, hardConstraintsRegressed: true } },
      { candidateVerdict: { ...candidate, dimensionScores: candidate.dimensionScores.map((d, i) =>
        i === 2 ? { ...d, score: d.score - 1 } : d) } },
      { candidateVerdict: { ...candidate, overallScore: 55 } }]) {
      expect(decideAfterCandidateReview({ ...options, ...override }).action).toBe("reject_and_stop");
    }
  });
  it("decouples pending working-head review from author edit rounds and respects 0-round and 6-round deep budgets", () => {
    // Working head review consumes 0 author rounds even when maxRounds = 0.
    expect(
      selectNextRefinementStep({
        pendingHeadSourceRev: "head-rev",
        completedAuthorRounds: 0,
        configuredMaxRounds: 0,
        canInvokeAuthor: true,
        canRepairBaseline: true,
        hasPrivateDraft: false,
      }),
    ).toEqual({
      action: "review_working_head",
      sourceRev: "head-rev",
      authorRound: 0,
      consumesAuthorRound: false,
    });

    // Zero budget stops author edits once working head is cleared.
    expect(
      selectNextRefinementStep({
        pendingHeadSourceRev: null,
        completedAuthorRounds: 0,
        configuredMaxRounds: 0,
        canInvokeAuthor: true,
        canRepairBaseline: true,
        hasPrivateDraft: true,
      }),
    ).toEqual({ action: "stop", reason: "max_rounds_reached" });

    // Deep-AAA 6-round budget runs rounds 1..6 against the sealed private draft, then stops.
    for (let completed = 0; completed < 6; completed += 1) {
      expect(
        selectNextRefinementStep({
          pendingHeadSourceRev: null,
          completedAuthorRounds: completed,
          configuredMaxRounds: 6,
          canInvokeAuthor: true,
          canRepairBaseline: true,
          hasPrivateDraft: true,
        }),
      ).toEqual({
        action: "author_edit",
        authorRound: completed + 1,
        source: "private_draft",
        consumesAuthorRound: true,
      });
    }
    expect(
      selectNextRefinementStep({
        pendingHeadSourceRev: null,
        completedAuthorRounds: 6,
        configuredMaxRounds: 6,
        canInvokeAuthor: true,
        canRepairBaseline: true,
        hasPrivateDraft: true,
      }),
    ).toEqual({ action: "stop", reason: "max_rounds_reached" });

    // Already-passed baseline with no private draft stops cleanly instead of invoking author.
    expect(
      selectNextRefinementStep({
        pendingHeadSourceRev: null,
        completedAuthorRounds: 0,
        configuredMaxRounds: 3,
        canInvokeAuthor: true,
        canRepairBaseline: false,
        hasPrivateDraft: false,
      }),
    ).toEqual({ action: "stop", reason: "baseline_complete" });
  });

  it("seals a blind-winning improvement scoring 79/62 as a private draft instead of promoting publicly", () => {
    const baseline = makeVerdict({ artifactDigestHex: "1".repeat(64), overallScore: 60, minCriticalScore: 55 });
    const candidate = makeVerdict({
      artifactDigestHex: "2".repeat(64),
      overallScore: 79,
      minCriticalScore: 62,
      decision: "needs_targeted_refinement",
      pairwise: {
        candidateAId: "rev-1",
        candidateBId: "working-head",
        presentedOrder: ["A", "B"],
        winner: "B",
        scoreDelta: 19,
        rationale: "Clear lighting and silhouette upgrade.",
      },
    });

    const decision = decideAfterCandidateReview({
      isWorkingHead: true,
      authorRound: 0,
      configuredMaxRounds: 3,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      candidateVerdict: candidate,
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: [baseline],
    });

    expect(decision).toMatchObject({
      action: "seal_private_draft",
      draftKind: "visual_improvement",
      replaceDraft: true,
      continueLoop: true,
      outcome: "needs_targeted_refinement",
    });
    expect(decision.nextHistory).toHaveLength(1);
    expect(decision.nextHistory[0]!.overallScore).toBe(79);
  });

  it("never seals a tied or losing working head as a private draft, falling back to public baseline only when repairable", () => {
    const baseline = makeVerdict({ artifactDigestHex: "1".repeat(64), overallScore: 60, minCriticalScore: 55 });
    for (const [winner, expectedOutcome] of [
      ["tie", "comparison_tied"],
      ["A", "refinement_regressed"],
    ] as const) {
      const candidate = makeVerdict({
        artifactDigestHex: "2".repeat(64),
        overallScore: winner === "tie" ? 60 : 54,
        minCriticalScore: 54,
        pairwise: {
          candidateAId: "rev-1",
          candidateBId: "working-head",
          presentedOrder: ["A", "B"],
          winner,
          scoreDelta: winner === "tie" ? 0 : -6,
          rationale: "Did not beat baseline.",
        },
      });

      const repairableDecision = decideAfterCandidateReview({
        isWorkingHead: true,
        authorRound: 0,
        configuredMaxRounds: 3,
        canInvokeAuthor: true,
        canRepairBaseline: true,
        baselineVerdict: baseline,
        candidateVerdict: candidate,
        performance: PASSING_PERF,
        hardGates: PASSING_GATES,
        history: [baseline],
      });
      expect(repairableDecision).toMatchObject({
        action: "reject_and_continue",
        fallbackToBaseline: true,
        recordInHistory: false,
        outcome: expectedOutcome,
      });

      const alreadyPassedDecision = decideAfterCandidateReview({
        isWorkingHead: true,
        authorRound: 0,
        configuredMaxRounds: 3,
        canInvokeAuthor: true,
        canRepairBaseline: false,
        baselineVerdict: baseline,
        candidateVerdict: candidate,
        performance: PASSING_PERF,
        hardGates: PASSING_GATES,
        history: [baseline],
      });
      expect(alreadyPassedDecision).toMatchObject({
        action: "reject_and_stop",
        recordInHistory: false,
        outcome: expectedOutcome,
      });
    }
  });

  it("stops immediately on duplicate A -> B -> A author artifact digests while allowing duplicate working heads to fall back", () => {
    expect(
      decideOnVerificationFailure({
        isWorkingHead: false,
        canRepairBaseline: true,
        canInvokeAuthor: true,
        completedAuthorRounds: 1,
        configuredMaxRounds: 3,
        failure: "refinement_verification_failed",
        repairable: false,
        isDuplicateDigest: true,
        reason: "Refinement artifact unchanged from an already reviewed version.",
      }),
    ).toEqual({
      action: "stop",
      outcome: "refinement_verification_failed",
      reason: "Refinement artifact unchanged from an already reviewed version.",
    });

    expect(
      decideOnVerificationFailure({
        isWorkingHead: true,
        canRepairBaseline: true,
        canInvokeAuthor: true,
        completedAuthorRounds: 0,
        configuredMaxRounds: 3,
        failure: "refinement_verification_failed",
        repairable: false,
        isDuplicateDigest: true,
        reason: "Refinement artifact unchanged from an already reviewed version.",
      }),
    ).toEqual({
      action: "fallback_to_baseline",
      outcome: "refinement_verification_failed",
      reason: "Refinement artifact unchanged from an already reviewed version.",
    });
  });

  it("preserves the 2-consecutive-round <3pt plateau policy without brutally stopping after a single flat private-draft round", () => {
    const baseline = makeVerdict({ artifactDigestHex: "1".repeat(64), overallScore: 60, minCriticalScore: 55 });
    const round1 = makeVerdict({
      artifactDigestHex: "2".repeat(64),
      overallScore: 74,
      minCriticalScore: 66,
      pairwise: {
        candidateAId: "rev-1",
        candidateBId: "round-1",
        presentedOrder: ["A", "B"],
        winner: "B",
        scoreDelta: 14,
        rationale: "Solid round 1 jump.",
      },
    });
    const round2Flat = makeVerdict({
      artifactDigestHex: "3".repeat(64),
      overallScore: 74,
      minCriticalScore: 66,
      pairwise: {
        candidateAId: "rev-1",
        candidateBId: "round-2",
        presentedOrder: ["A", "B"],
        winner: "B",
        scoreDelta: 14,
        rationale: "Still beats public v1, flat vs private draft 1.",
      },
    });
    const round3Plateau = makeVerdict({
      artifactDigestHex: "4".repeat(64),
      overallScore: 76,
      minCriticalScore: 68,
      pairwise: {
        candidateAId: "rev-1",
        candidateBId: "round-3",
        presentedOrder: ["A", "B"],
        winner: "B",
        scoreDelta: 16,
        rationale: "Only +2pt gain on second consecutive low-gain round.",
      },
    });

    const d1 = decideAfterCandidateReview({
      isWorkingHead: false,
      authorRound: 1,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      candidateVerdict: round1,
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: [baseline],
    });
    expect(d1).toMatchObject({ action: "seal_private_draft", replaceDraft: true, continueLoop: true });

    // Single flat round (74 -> 74) MUST continue (only 1 non-improving transition so far).
    const d2 = decideAfterCandidateReview({
      isWorkingHead: false,
      authorRound: 2,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: round1,
      candidateVerdict: round2Flat,
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: d1.nextHistory,
    });
    expect(d2).toMatchObject({ action: "seal_private_draft", continueLoop: true });
    expect("stopReason" in d2 ? d2.stopReason : undefined).toBeUndefined();

    // Second consecutive <3pt round (74 -> 76, +2pt) stops cleanly with no_improvement_plateau.
    const d3 = decideAfterCandidateReview({
      isWorkingHead: false,
      authorRound: 3,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: round2Flat,
      candidateVerdict: round3Plateau,
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: d2.nextHistory,
    });
    expect(d3).toMatchObject({
      action: "seal_private_draft",
      continueLoop: false,
      stopReason: "no_improvement_plateau",
    });
  });

  it("applies the same targeted defect and critical dimension checks to the retained draft and public baseline", () => {
    const problem = {
      defectId: "d1", severity: "minor" as const, dimension: "geometry_proportion" as const,
      frameIds: ["Frame 1"], regionHint: "center", observedProblem: "Offset joint",
      targetSlotOrModule: "arm", reproducibleCheck: "Bend the joint",
    };
    const baseline = makeVerdict({ overallScore: 60, minCriticalScore: 55 });
    const draft = makeVerdict({ artifactDigestHex: "2".repeat(64), overallScore: 77, minCriticalScore: 74, defects: [problem] });
    const review = (candidateVerdict: VisualCriticVerdict, anchor = baseline) => decideAfterCandidateReview({
      isWorkingHead: false, authorRound: 2, configuredMaxRounds: 6, canInvokeAuthor: true, canRepairBaseline: true,
      baselineVerdict: anchor, ...(anchor === baseline ? { currentDraftVerdict: draft } : {}),
      candidateVerdict, performance: PASSING_PERF, hardGates: PASSING_GATES, history: [baseline, draft],
    });
    const worse = makeVerdict({
      artifactDigestHex: "3".repeat(64), overallScore: 81, minCriticalScore: 73,
      decision: "needs_targeted_refinement", defects: [{ ...problem, defectId: "relabeled", severity: "major" }],
      pairwise: { candidateAId: "a", candidateBId: "b", winner: "B", scoreDelta: 6, presentedOrder: ["A", "B"], rationale: "Cleaner" },
    });
    expect(review(worse, draft)).toMatchObject({ action: "reject_and_continue", outcome: "refinement_regressed" });
    expect(review(worse)).toMatchObject({ action: "reject_and_continue", outcome: "refinement_regressed" });
    const pass = { ...worse, decision: "visual_passed" as const, defects: [] };
    expect(review(pass).action).toBe("promote");
    pass.dimensionScores[0]!.score = 70;
    expect(review(pass)).toMatchObject({ action: "reject_and_continue", outcome: "refinement_regressed" });
  });

  it("does not downgrade the sealed private draft when a later round beats v1 but scores below the current private draft", () => {
    const baseline = makeVerdict({ artifactDigestHex: "1".repeat(64), overallScore: 60, minCriticalScore: 55 });
    const draft1 = makeVerdict({ artifactDigestHex: "2".repeat(64), overallScore: 76, minCriticalScore: 68 });
    const round2Lower = makeVerdict({
      artifactDigestHex: "3".repeat(64),
      overallScore: 73,
      minCriticalScore: 66,
      pairwise: {
        candidateAId: "rev-1",
        candidateBId: "round-2",
        presentedOrder: ["A", "B"],
        winner: "B",
        scoreDelta: 13,
        rationale: "Better than v1, slightly below draft 1.",
      },
    });

    const d = decideAfterCandidateReview({
      isWorkingHead: false,
      authorRound: 2,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: draft1,
      candidateVerdict: round2Lower,
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: [baseline, draft1],
    });
    expect(d).toMatchObject({
      action: "seal_private_draft",
      replaceDraft: false,
      continueLoop: true,
    });
    // Returning from 73 to 76 is still no progress against the retained 76-point draft.
    const recovered = decideAfterCandidateReview({
      isWorkingHead: false,
      authorRound: 3,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: draft1,
      candidateVerdict: { ...round2Lower, artifactDigestHex: "4".repeat(64), overallScore: 76 },
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: d.nextHistory,
    });
    expect(recovered).toMatchObject({ continueLoop: false, stopReason: "no_improvement_plateau" });
  });

  it("preserves a slow measured working head as a perf_repair draft, refuses unverified timing drafts, and promotes once independent gate passes", () => {
    const baseline = makeVerdict({ artifactDigestHex: "1".repeat(64), overallScore: 60, minCriticalScore: 55 });
    const headVerdict = makeVerdict({ artifactDigestHex: "2".repeat(64), overallScore: 75, minCriticalScore: 70 });

    const slowPerf = assessRefinementPerformance(makePerf(), makePerf({ steadyP50Ms: 33.3, steadyP95Ms: 35 }), []);
    expect(slowPerf).toMatchObject({ status: "regressed", blocked: true, repairDraft: true });

    const slowDecision = decideAfterCandidateReview({
      isWorkingHead: true,
      authorRound: 0,
      configuredMaxRounds: 2,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      candidateVerdict: headVerdict,
      performance: slowPerf,
      hardGates: { ...PASSING_GATES, performanceHardGatePassed: false },
      history: [baseline],
    });
    expect(slowDecision).toMatchObject({
      action: "seal_private_draft",
      draftKind: "perf_repair",
      continueLoop: true,
      outcome: "performance_regressed",
    });
    for (const changes of [{ gameplayHardGatePassed: false }, { hardConstraintsRegressed: true }]) {
      expect(decideAfterCandidateReview({
        isWorkingHead: true, authorRound: 0, configuredMaxRounds: 2, canInvokeAuthor: true,
        canRepairBaseline: true, baselineVerdict: baseline, candidateVerdict: headVerdict,
        performance: slowPerf,
        hardGates: { ...PASSING_GATES, performanceHardGatePassed: false, ...changes },
        history: [baseline],
      }).action).toBe("reject_and_stop");
    }

    // Unverified (missing) timing must NEVER be sealed as a private draft or promoted.
    const missingTiming = makePerf();
    delete missingTiming.environments[1]!.frameTiming;
    const unverifiedPerf = assessRefinementPerformance(makePerf(), missingTiming, []);
    expect(unverifiedPerf).toMatchObject({ status: "unverified", blocked: true, unverified: true, repairDraft: false });

    const unverifiedDecision = decideAfterCandidateReview({
      isWorkingHead: true,
      authorRound: 0,
      configuredMaxRounds: 2,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      candidateVerdict: headVerdict,
      performance: unverifiedPerf,
      hardGates: { ...PASSING_GATES, performanceHardGatePassed: false },
      history: [baseline],
    });
    expect(unverifiedDecision).toMatchObject({
      action: "reject_and_stop",
      outcome: "evidence_invalid",
    });

    // Independent visual pass + blind A/B win -> promote once!
    const passingCandidate = makeVerdict({
      artifactDigestHex: "3".repeat(64),
      overallScore: 88,
      minCriticalScore: 84,
      decision: "visual_passed",
      pairwise: {
        candidateAId: "rev-1",
        candidateBId: "round-1",
        presentedOrder: ["A", "B"],
        winner: "B",
        scoreDelta: 28,
        rationale: "High-craft result.",
      },
    });
    const promoteDecision = decideAfterCandidateReview({
      isWorkingHead: false,
      authorRound: 1,
      configuredMaxRounds: 2,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: headVerdict,
      candidateVerdict: passingCandidate,
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: [headVerdict],
    });
    expect(promoteDecision).toMatchObject({ action: "promote", outcome: "visual_passed" });
  });

  it("parses structured per-viewport FPS requirements accurately including multi-target clauses", () => {
    expect(parseExplicitFrameRateRequirements(["Maintain 60 FPS"])).toEqual({
      required: { desktop: 60, mobile: 60 },
      preferred: {},
    });
    expect(parseExplicitFrameRateRequirements(["desktop 60 fps and mobile 30 fps"])).toEqual({
      required: { desktop: 60, mobile: 30 },
      preferred: {},
    });
    expect(parseExplicitFrameRateRequirements(["Maintain 60 fps on desktop and mobile"])).toEqual({
      required: { desktop: 60, mobile: 60 },
      preferred: {},
    });
    expect(parseExplicitFrameRateRequirements(["60 fps on desktop and ideally 60 fps on mobile"])).toEqual({
      required: { desktop: 60 },
      preferred: { mobile: 60 },
    });
    expect(parseExplicitFrameRateRequirements(["desktop 60 fps mobile 30 fps"])).toEqual({
      required: { desktop: 60, mobile: 30 },
      preferred: {},
    });
    expect(parseExplicitFrameRateRequirements(["30fps mobile / 60fps desktop"])).toEqual({
      required: { desktop: 60, mobile: 30 },
      preferred: {},
    });
    expect(parseExplicitFrameRateRequirements(["桌面保持60帧，手机每秒30帧"])).toEqual({
      required: { desktop: 60, mobile: 30 },
      preferred: {},
    });
    expect(parseExplicitFrameRateRequirements(["桌面端60fps且移动端30fps"])).toEqual({
      required: { desktop: 60, mobile: 30 },
      preferred: {},
    });
    for (const brief of ["桌面60fps 手机30fps", "桌面60帧/秒和手机30帧/秒", "桌面60帧，手机30帧"]) {
      expect(parseExplicitFrameRateRequirements([brief]), brief).toEqual({
        required: { desktop: 60, mobile: 30 }, preferred: {},
      });
    }
    expect(parseExplicitFrameRateRequirements(["Prefer rich colors and maintain desktop 60 fps"])).toEqual({
      required: { desktop: 60 }, preferred: {},
    });
    expect(parseExplicitFrameRateRequirements(["desktop 59.94 fps and mobile 30 fps"])).toEqual({
      required: { desktop: 59.94, mobile: 30 }, preferred: {},
    });
    expect(parseExplicitFrameRateRequirements(["60 fps if possible", "up to 60 fps", "每秒60个粒子", "播放60帧动画"])).toEqual({
      required: {},
      preferred: { desktop: 60, mobile: 60 },
    });

    const splitPerf = makePerf();
    splitPerf.environments[1]!.frameTiming = {
      ...splitPerf.environments[1]!.frameTiming!,
      steadyP50Ms: 33.3,
      steadyP95Ms: 34,
      steadyP99Ms: 35,
    };
    expect(evaluateExplicitFrameRateGaps(splitPerf, ["desktop 60 fps and mobile 30 fps"])).toEqual([]);
    expect(evaluateExplicitFrameRateGaps(splitPerf, ["desktop 60 fps and mobile 60 fps"])).toMatchObject([
      { viewport: "mobile", requestedFps: 60, status: "below_target", measuredFps: 30 },
    ]);
  });

  it("distinguishes single-round pairwise pairing_mismatch (continues remaining rounds without adopting) from fatal integrity/critic failures", () => {
    const baseline = makeVerdict({ artifactDigestHex: "1".repeat(64), overallScore: 79, minCriticalScore: 66 });
    const round1Draft = makeVerdict({ artifactDigestHex: "2".repeat(64), overallScore: 84, minCriticalScore: 74 });

    // Round 2 hits single-round pairing_mismatch after Round 1 improved (+5pt) in a 6-round deep budget -> skip Round 2 & continue to Round 3!
    const r2Skip = decideOnPairwiseComparisonFailure({
      isWorkingHead: false,
      authorRound: 2,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: round1Draft,
      history: [baseline, round1Draft],
      failure: "evidence_invalid",
      failureKind: "pairing_mismatch",
      reason: "Insufficient matched A/B evidence: missing, ambiguous or mismatched viewport, phase, camera or tick.",
    });
    expect(r2Skip).toMatchObject({
      action: "reject_and_continue",
      fallbackToBaseline: false,
      recordInHistory: true,
      outcome: "evidence_invalid",
    });
    expect(r2Skip.nextHistory).toHaveLength(3);
    expect(r2Skip.nextHistory[2]).toBe(round1Draft);

    // Second consecutive non-improving round after Round 2 skip -> stops cleanly with no_improvement_plateau.
    const r3Plateau = decideOnPairwiseComparisonFailure({
      isWorkingHead: false,
      authorRound: 3,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: round1Draft,
      history: r2Skip.nextHistory,
      failure: "evidence_invalid",
      failureKind: "pairing_mismatch",
      reason: "Insufficient matched A/B evidence.",
    });
    expect(r3Plateau).toMatchObject({
      action: "reject_and_stop",
      recordInHistory: true,
      outcome: "evidence_invalid",
      stopReason: "no_improvement_plateau",
    });

    // Final round pairing_mismatch -> stops cleanly with max_rounds_reached.
    expect(decideOnPairwiseComparisonFailure({
      isWorkingHead: false,
      authorRound: 6,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: round1Draft,
      history: [baseline, round1Draft],
      failure: "evidence_invalid",
      failureKind: "pairing_mismatch",
      reason: "Insufficient matched A/B evidence.",
    })).toMatchObject({
      action: "reject_and_stop",
      recordInHistory: true,
      outcome: "evidence_invalid",
      stopReason: "max_rounds_reached",
    });

    // Working head pairing_mismatch falls back cleanly to public baseline when repairable.
    expect(decideOnPairwiseComparisonFailure({
      isWorkingHead: true,
      authorRound: 0,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      history: [baseline],
      failure: "evidence_invalid",
      failureKind: "pairing_mismatch",
      reason: "Insufficient matched A/B evidence.",
    })).toMatchObject({
      action: "reject_and_continue",
      fallbackToBaseline: true,
      recordInHistory: false,
      outcome: "evidence_invalid",
    });

    // Fatal integrity failure (tampered/missing frame) and critic_unavailable MUST stop immediately without consuming history.
    expect(decideOnPairwiseComparisonFailure({
      isWorkingHead: false,
      authorRound: 1,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      history: [baseline],
      failure: "evidence_invalid",
      failureKind: "evidence_integrity",
      reason: "Candidate B blind packet failed: SHA-256 mismatch",
    })).toMatchObject({
      action: "reject_and_stop",
      recordInHistory: false,
      outcome: "evidence_invalid",
    });
    expect(decideOnPairwiseComparisonFailure({
      isWorkingHead: false,
      authorRound: 1,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      history: [baseline],
      reason: "Comparison authorization expired",
    })).toMatchObject({
      action: "reject_and_stop",
      recordInHistory: false,
      outcome: "critic_unavailable",
    });
  });

  it("allows replacing a sealed private draft despite unsampled seen->unobserved variance, while blocking real defect regressions", () => {
    const intentDigestHex = sha256Hex("draft-cov-intent");
    const makeCov = (sourceSeed: string, weaponStatus: "seen" | "defect", extraStatus: "seen" | "unobserved"): VisualCoverage => ({
      sourceRev: sha256Hex(sourceSeed),
      intentDigestHex,
      items: [
        {
          id: "goal-weapon",
          sourceId: "req-1",
          quote: "weapon",
          kind: "subject",
          status: weaponStatus,
          frames: ["Frame 1"],
          digests: [sha256Hex(`${sourceSeed}-w`)],
          observation: weaponStatus === "seen" ? "Crisp weapon." : "Broken weapon.",
        },
        {
          id: "goal-extra",
          sourceId: "req-1",
          quote: "rain",
          kind: "visual",
          status: extraStatus,
          frames: extraStatus === "seen" ? ["Frame 1"] : [],
          digests: extraStatus === "seen" ? [sha256Hex(`${sourceSeed}-e`)] : [],
          observation: extraStatus === "seen" ? "Rain visible." : "Not sampled.",
        },
      ],
    });
    const baseline = { ...makeVerdict({ artifactDigestHex: "1".repeat(64), overallScore: 76, minCriticalScore: 68 }), coverage: makeCov("v1", "seen", "seen") };
    const draft1 = { ...makeVerdict({ artifactDigestHex: "2".repeat(64), overallScore: 80, minCriticalScore: 72 }), coverage: makeCov("r1", "seen", "seen") };
    const round2Improved: VisualCriticVerdict = {
      ...makeVerdict({
        artifactDigestHex: "3".repeat(64),
        overallScore: 84,
        minCriticalScore: 75,
        decision: "needs_targeted_refinement",
        pairwise: { candidateAId: "rev-1", candidateBId: "round-2", presentedOrder: ["B", "A"], winner: "B", scoreDelta: 8, rationale: "Cleaner." },
      }),
      coverage: makeCov("r2", "seen", "unobserved"),
    };
    const replaced = decideAfterCandidateReview({
      isWorkingHead: false,
      authorRound: 2,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: draft1,
      candidateVerdict: round2Improved,
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: [baseline, draft1],
    });
    expect(replaced).toMatchObject({ action: "seal_private_draft", replaceDraft: true });

    // Real defect regression on `goal-weapon` MUST block adoption/replacement even with higher score and +8 blind win!
    const round2Defect: VisualCriticVerdict = { ...round2Improved, coverage: makeCov("r2-bad", "defect", "seen") };
    const rejected = decideAfterCandidateReview({
      isWorkingHead: false,
      authorRound: 2,
      configuredMaxRounds: 6,
      canInvokeAuthor: true,
      canRepairBaseline: true,
      baselineVerdict: baseline,
      currentDraftVerdict: draft1,
      candidateVerdict: round2Defect,
      performance: PASSING_PERF,
      hardGates: PASSING_GATES,
      history: [baseline, draft1],
    });
    expect(rejected).toMatchObject({ action: "reject_and_continue", outcome: "refinement_regressed" });
  });
});

describe("sealRefinementDraft integrity verification", () => {
  it("verifies frame digests and sourceRev before sealing, and rejects tampered frames or drifted sources", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-seal-draft-"));
    try {
      const casDir = path.join(root, "cas");
      const workspaceDir = path.join(root, "ws");
      const evidenceBaseDir = path.join(root, "ev");
      const framesDir = path.join(evidenceBaseDir, "frames");
      await Promise.all([
        import("node:fs/promises").then((fs) => fs.mkdir(workspaceDir, { recursive: true })),
        import("node:fs/promises").then((fs) => fs.mkdir(framesDir, { recursive: true })),
      ]);
      await writeFile(path.join(workspaceDir, "src-main.ts"), "export const v = 1;\n");

      const store = new LocalCasStore(casDir);
      const { sourceRev } = await store.snapshotSource(workspaceDir);
      const digest = "d".repeat(64);
      const png = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(120) });
      const frameFile = path.join(framesDir, "desktop-0.png");
      await writeFile(frameFile, png);

      const manifest: VisualReviewEvidenceManifest = {
        schemaVersion: 2,
        artifactDigestHex: digest,
        seed: 7,
        backend: "webgpu",
        viewport: { id: "desktop", width: 1280, height: 720, dpr: 1 },
        exposure: 1,
        qualityTier: "high",
        frames: [
          {
            id: "desktop-0",
            kind: "clean_frame",
            cameraLabel: "gameplay-action",
            tick: 0,
            timestampMs: 0,
            relPath: "frames/desktop-0.png",
            sha256Hex: sha256Hex(png),
          },
        ],
      };
      const packet = await buildBlindVisualCriticPacket({
        manifest,
        evidenceBaseDir,
        originalPrompt: "Make a stylized 3D experience",
      });
      if (!packet.ok) throw new Error(packet.reason);

      const verdict = makeVerdict({
        artifactDigestHex: digest,
        evidenceManifestHash: packet.packet.evidenceManifestHash,
        overallScore: 76,
        minCriticalScore: 68,
      });
      const evidence: PlaytestEvidence = PlaytestEvidenceSchema.parse({
        evidenceId: "ev-1",
        artifactDigestHex: digest,
        testSuiteVersion: "test-1",
        seed: 7,
        startSceneId: "main",
        gameplayMode: "action",
        hookDetected: true,
        promotable: true,
        verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate",
        visualReviewEvidence: manifest,
        environments: makePerf().environments,
        assertions: [
          { id: "boot_zero_errors", viewportId: "desktop", name: "boot_zero_errors", mandatory: true, passed: true },
        ],
        contactSheetPaths: [],
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 100,
        createdAt: new Date().toISOString(),
      });
      const ctx = { store } as unknown as OpenProjectSession;
      const signal = new AbortController().signal;

      const sealed = await sealRefinementDraft({
        ctx,
        workspace: workspaceDir,
        expectedSourceRev: sourceRev,
        kind: "visual_improvement",
        verdict,
        evidence,
        evidenceBaseDir,
        fallbackEvidenceDir: evidenceBaseDir,
        originalPrompt: "Make a stylized 3D experience",
        requiresDualViewport: false,
        signal,
      });
      expect(sealed.sourceRev).toBe(sourceRev);
      expect(sealed.artifactDigestHex).toBe(digest);
      expect(sealed.manifest).toEqual(manifest);
      expect(sealed.frames).toHaveLength(1);
      expect(sealed.frames[0]!.bytes).toEqual(png);

      // Source drift after verification MUST throw LedgerConflictError.
      await writeFile(path.join(workspaceDir, "src-main.ts"), "export const v = 2;\n");
      await expect(
        sealRefinementDraft({
          ctx,
          workspace: workspaceDir,
          expectedSourceRev: sourceRev,
          kind: "visual_improvement",
          verdict,
          evidence,
          evidenceBaseDir,
          fallbackEvidenceDir: evidenceBaseDir,
          originalPrompt: "Make a stylized 3D experience",
          requiresDualViewport: false,
          signal,
        }),
      ).rejects.toThrow(LedgerConflictError);

      // Restore source, then tamper frame bytes -> MUST reject sealing!
      await writeFile(path.join(workspaceDir, "src-main.ts"), "export const v = 1;\n");
      await writeFile(frameFile, Buffer.from("tampered-frame"));
      await expect(
        sealRefinementDraft({
          ctx,
          workspace: workspaceDir,
          expectedSourceRev: sourceRev,
          kind: "visual_improvement",
          verdict,
          evidence,
          evidenceBaseDir,
          fallbackEvidenceDir: evidenceBaseDir,
          originalPrompt: "Make a stylized 3D experience",
          requiresDualViewport: false,
          signal,
        }),
      ).rejects.toThrow(/changed after review/i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
