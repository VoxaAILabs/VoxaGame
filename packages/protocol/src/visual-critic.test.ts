import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  TargetedRefinementPlanSchema,
  TargetedRefinementStopReasonSchema,
  SingleVisualCriticDecisionSchema,
  VisualCriticDecisionSchema,
  VisualCriticDefectSchema,
  VisualCriticDimensionIdSchema,
  VisualCriticPairwiseResultSchema,
  VisualCriticVerdictSchema,
  VisualDefectSeveritySchema,
  evaluateVisualCriticGate,
  reviewFailure,
  shouldStopRefinementLoop,
  type VisualCriticVerdict,
} from "./index.js";

const DIGEST = "a".repeat(64);
const MANIFEST_HASH = "b".repeat(64);

function makeVerdict(overrides: Partial<VisualCriticVerdict> = {}): VisualCriticVerdict {
  return VisualCriticVerdictSchema.parse({
    reviewVersion: 1,
    artifactDigestHex: DIGEST,
    evidenceManifestHash: MANIFEST_HASH,
    reviewerModelId: "gemini-2.5-pro-blind-critic",
    blindIsolationVerified: true,
    dimensionScores: [
      { dimension: "composition_spatial_depth", score: 84, rationale: "Clear horizon layering and foreground depth" },
      { dimension: "geometry_proportion", score: 82, rationale: "Coherent street widths and car scale" },
      { dimension: "lighting_pbr_reflections", score: 86, rationale: "Crisp wet road reflections with Fresnel falloff" },
      { dimension: "atmosphere_color_cohesion", score: 85, rationale: "Balanced rain mist and warm/cool contrast" },
      { dimension: "motion_camera_craft", score: 81, rationale: "Stable chase camera during drift cornering" },
      { dimension: "gameplay_readability", score: 88, rationale: "Lane edges and obstacles remain distinct" },
    ],
    overallScore: 84,
    minCriticalScore: 81,
    defects: [],
    unmetUserRequirements: [],
    confidence: 0.91,
    decision: "visual_passed",
    reviewedAtIso: "2026-12-14T00:00:00.000Z",
    ...overrides,
  });
}

describe("visual-critic protocol contracts", () => {
  it("stays browser-safe with zero node:* imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "visual-critic.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("enumerates all critic dimensions, severities, decisions, and stop reasons", () => {
    expect(VisualCriticDimensionIdSchema.options).toEqual([
      "composition_spatial_depth",
      "geometry_proportion",
      "lighting_pbr_reflections",
      "atmosphere_color_cohesion",
      "motion_camera_craft",
      "gameplay_readability",
    ]);
    expect(VisualDefectSeveritySchema.options).toEqual(["blocker", "major", "minor"]);
    expect(SingleVisualCriticDecisionSchema.safeParse("rejected_regression").success).toBe(false);
    expect(VisualCriticDecisionSchema.options).toEqual([
      "visual_passed",
      "needs_targeted_refinement",
      "pending_visual_review",
      "rejected_regression",
    ]);
    expect(TargetedRefinementStopReasonSchema.options).toEqual([
      "visual_passed",
      "max_rounds_reached",
      "no_improvement_plateau",
      "user_cancelled",
      "budget_exhausted",
      "critic_unavailable",
      "no_actionable_evidence",
    ]);
  });

  it("validates defects, pairwise ordering, and targeted refinement plans", () => {
    const defect = VisualCriticDefectSchema.parse({
      defectId: "def-wet-puddle-01",
      severity: "blocker",
      dimension: "lighting_pbr_reflections",
      frameIds: ["desktop-clean-t46", "desktop-burst-t60"],
      regionHint: "lower-center wet road lane",
      observedProblem: "Road reflections are flat IBL without real-time puddle reflections",
      targetSlotOrModule: "src/world/wet-road.ts",
      reproducibleCheck: "Drive under cyan neon overpass at tick 46 and inspect road mirror reflection",
      fixBudgetHint: "1 targeted pass",
    });
    expect(defect.defectId).toBe("def-wet-puddle-01");

    const pairwise = VisualCriticPairwiseResultSchema.parse({
      candidateAId: "rev-1",
      candidateBId: "rev-2",
      presentedOrder: ["B", "A"],
      winner: "B",
      scoreDelta: 7,
      rationale: "Candidate B adds authentic wet reflections and storefront depth",
    });
    expect(pairwise.presentedOrder).toEqual(["B", "A"]);

    // Reject invalid duplicate presentedOrder like ["A", "A"]
    expect(
      VisualCriticPairwiseResultSchema.safeParse({
        ...pairwise,
        presentedOrder: ["A", "A"],
      }).success,
    ).toBe(false);

    const plan = TargetedRefinementPlanSchema.parse({
      roundIndex: 1,
      maxRounds: 3,
      selectedDefectIds: ["def-wet-puddle-01", "def-fog-02"],
      fixPromptDirectives: ["Enable planar wet road reflection", "Add layered rain fog depth"],
      baselineArtifactDigestHex: DIGEST,
      baselineOverallScore: 68,
    });
    expect(plan.selectedDefectIds).toHaveLength(2);

    // A scene-wide repair may cover the entire bounded verdict.
    expect(
      TargetedRefinementPlanSchema.safeParse({
        ...plan,
        selectedDefectIds: ["d1", "d2", "d3"],
      }).success,
    ).toBe(true);
    expect(
      TargetedRefinementPlanSchema.safeParse({
        ...plan,
        selectedDefectIds: Array.from({ length: 65 }, (_, i) => String(i)),
      }).success,
    ).toBe(false);
    expect(
      TargetedRefinementPlanSchema.safeParse({
        ...plan,
        roundIndex: 3,
        maxRounds: 2,
      }).success,
    ).toBe(false);

    // Supports deep-aaa multi-round plans up to 10 rounds and rejects > 10
    expect(
      TargetedRefinementPlanSchema.parse({
        ...plan,
        roundIndex: 6,
        maxRounds: 6,
      }),
    ).toMatchObject({ roundIndex: 6, maxRounds: 6 });
    expect(
      TargetedRefinementPlanSchema.parse({
        ...plan,
        roundIndex: 10,
        maxRounds: 10,
      }),
    ).toMatchObject({ roundIndex: 10, maxRounds: 10 });
    expect(
      TargetedRefinementPlanSchema.safeParse({
        ...plan,
        roundIndex: 10,
        maxRounds: 11,
      }).success,
    ).toBe(false);
    expect(
      TargetedRefinementPlanSchema.safeParse({
        ...plan,
        roundIndex: 11,
        maxRounds: 10,
      }).success,
    ).toBe(false);
  });

  it("enforces evaluateVisualCriticGate defaults (overall>=80, minCritical>=70, blindIsolation, no blockers/unmet)", () => {
    expect(evaluateVisualCriticGate(makeVerdict())).toEqual({ passed: true, reasons: [] });

    expect(evaluateVisualCriticGate(makeVerdict({ overallScore: 96, confidence: 0 })).passed).toBe(false);
    const unblind = evaluateVisualCriticGate(makeVerdict({ blindIsolationVerified: false }));
    expect(unblind.passed).toBe(false);
    expect(unblind.reasons.join(" ")).toMatch(/blind isolation/i);

    const lowOverall = evaluateVisualCriticGate(makeVerdict({ overallScore: 79 }));
    expect(lowOverall.passed).toBe(false);
    expect(lowOverall.reasons.join(" ")).toMatch(/overallScore/i);

    const lowCritical = evaluateVisualCriticGate(makeVerdict({ minCriticalScore: 69 }));
    expect(lowCritical.passed).toBe(false);
    expect(lowCritical.reasons.join(" ")).toMatch(/minCriticalScore/i);

    // Even if minCriticalScore field claims 80, a dimension score < 70 fails the gate
    const spoofedMinCritical = evaluateVisualCriticGate(
      makeVerdict({
        minCriticalScore: 80,
        dimensionScores: [
          { dimension: "lighting_pbr_reflections", score: 65, rationale: "Flat specular response" },
        ],
      }),
    );
    expect(spoofedMinCritical.passed).toBe(false);

    const withBlocker = evaluateVisualCriticGate(
      makeVerdict({
        defects: [
          {
            defectId: "b1",
            severity: "blocker",
            dimension: "geometry_proportion",
            frameIds: ["f1"],
            regionHint: "center",
            observedProblem: "Box building",
            targetSlotOrModule: "env/block",
            reproducibleCheck: "inspect frame f1",
          },
        ],
      }),
    );
    expect(withBlocker.passed).toBe(false);
    expect(withBlocker.reasons.join(" ")).toMatch(/blocker/i);

    const withUnmet = evaluateVisualCriticGate(
      makeVerdict({ unmetUserRequirements: ["Missing rain-slicked reflections"] }),
    );
    expect(withUnmet.passed).toBe(false);
    expect(withUnmet.reasons.join(" ")).toMatch(/unmet/i);

    // Minor/major non-blocker defects with passing scores still pass
    const withMinor = evaluateVisualCriticGate(
      makeVerdict({
        defects: [
          {
            defectId: "m1",
            severity: "minor",
            dimension: "atmosphere_color_cohesion",
            frameIds: ["f1"],
            regionHint: "far sky",
            observedProblem: "Subtle banding",
            targetSlotOrModule: "sky",
            reproducibleCheck: "inspect horizon",
          },
        ],
      }),
    );
    expect(withMinor).toEqual({ passed: true, reasons: [] });
  });

  it("evaluates shouldStopRefinementLoop for visual_passed, max_rounds_reached, and no_improvement_plateau", () => {
    expect(shouldStopRefinementLoop([])).toEqual({ stop: false });

    const baseline = makeVerdict({ overallScore: 62, minCriticalScore: 60, decision: "needs_targeted_refinement" });
    expect(shouldStopRefinementLoop([baseline])).toEqual({ stop: false });

    // Latest passing stops immediately with visual_passed
    const passed = makeVerdict({ overallScore: 84, minCriticalScore: 76, decision: "visual_passed" });
    expect(shouldStopRefinementLoop([baseline, passed])).toEqual({ stop: true, reason: "visual_passed" });

    // Steady improvement (< maxRounds) keeps going
    const r1Good = makeVerdict({ overallScore: 68, minCriticalScore: 64, decision: "needs_targeted_refinement" });
    const r2Good = makeVerdict({ overallScore: 74, minCriticalScore: 70, decision: "needs_targeted_refinement" });
    expect(shouldStopRefinementLoop([baseline, r1Good, r2Good])).toEqual({ stop: false });

    // Reaching maxRounds (3 completed refinement rounds after baseline) stops with max_rounds_reached
    const r3StillBelow = makeVerdict({ overallScore: 78, minCriticalScore: 72, decision: "needs_targeted_refinement" });
    expect(shouldStopRefinementLoop([baseline, r1Good, r2Good, r3StillBelow])).toEqual({
      stop: true,
      reason: "max_rounds_reached",
    });

    // Passing on the 3rd refinement round still returns visual_passed
    expect(shouldStopRefinementLoop([baseline, r1Good, r2Good, passed])).toEqual({
      stop: true,
      reason: "visual_passed",
    });

    // With maxRounds: 6, steady improvement continues past round 3 and caps at round 6
    const r4Good = makeVerdict({ overallScore: 71, minCriticalScore: 68, decision: "needs_targeted_refinement" });
    const r5Good = makeVerdict({ overallScore: 75, minCriticalScore: 71, decision: "needs_targeted_refinement" });
    const r6StillBelow = makeVerdict({ overallScore: 79, minCriticalScore: 74, decision: "needs_targeted_refinement" });
    const baseLow = makeVerdict({ overallScore: 55, minCriticalScore: 52, decision: "needs_targeted_refinement" });
    const d1 = makeVerdict({ overallScore: 59, minCriticalScore: 56, decision: "needs_targeted_refinement" });
    const d2 = makeVerdict({ overallScore: 63, minCriticalScore: 60, decision: "needs_targeted_refinement" });
    const d3 = makeVerdict({ overallScore: 67, minCriticalScore: 64, decision: "needs_targeted_refinement" });
    expect(shouldStopRefinementLoop([baseLow, d1, d2, d3], { maxRounds: 6 })).toEqual({ stop: false });
    expect(shouldStopRefinementLoop([baseLow, d1, d2, d3, r4Good, r5Good, r6StillBelow], { maxRounds: 6 })).toEqual({
      stop: true,
      reason: "max_rounds_reached",
    });

    // Two consecutive rounds with gain < 3 trigger no_improvement_plateau
    const r1Tiny = makeVerdict({ overallScore: 64, minCriticalScore: 60, decision: "needs_targeted_refinement" });
    const r2Tiny = makeVerdict({ overallScore: 65, minCriticalScore: 61, decision: "needs_targeted_refinement" });
    expect(shouldStopRefinementLoop([baseline, r1Tiny, r2Tiny])).toEqual({
      stop: true,
      reason: "no_improvement_plateau",
    });

    // Two consecutive rounds with pairwise tie (no net win) also trigger no_improvement_plateau
    const r1Tie = makeVerdict({
      overallScore: 68,
      minCriticalScore: 65,
      decision: "needs_targeted_refinement",
      pairwise: {
        candidateAId: "v0",
        candidateBId: "v1",
        presentedOrder: ["A", "B"],
        winner: "tie",
        scoreDelta: 0,
        rationale: "No visible net improvement",
      },
    });
    const r2Tie = makeVerdict({
      overallScore: 74,
      minCriticalScore: 70,
      decision: "needs_targeted_refinement",
      pairwise: {
        candidateAId: "v1",
        candidateBId: "v2",
        presentedOrder: ["B", "A"],
        winner: "tie",
        scoreDelta: 0,
        rationale: "Still indistinguishable in side-by-side comparison",
      },
    });
    expect(shouldStopRefinementLoop([baseline, r1Tie, r2Tie])).toEqual({
      stop: true,
      reason: "no_improvement_plateau",
    });
  });

  it("classifies nested transport causes, undici timeouts and real cancellation honestly", () => {
    const started = Date.now() - 50;
    const reset = new TypeError("fetch failed", { cause: Object.assign(new Error("socket closed"), { code: "ECONNRESET" }) });
    expect(reviewFailure(reset, "provider", started).diagnostic).toMatchObject({
      phase: "provider", errno: "ECONNRESET", retryable: false,
    });
    const undiciTimeout = new TypeError("fetch failed", { cause: Object.assign(new Error("headers timeout"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
    expect(reviewFailure(undiciTimeout, "provider", started).diagnostic).toMatchObject({
      phase: "provider", errno: "ETIMEDOUT", retryable: false,
    });
    const undiciSocket = new TypeError("fetch failed", { cause: Object.assign(new Error("closed"), { code: "UND_ERR_SOCKET" }) });
    expect(reviewFailure(undiciSocket, "provider", started).diagnostic).toMatchObject({
      phase: "provider", errno: "ECONNRESET", retryable: false,
    });
    const timeoutErr = new DOMException("stalled", "TimeoutError");
    expect(reviewFailure(timeoutErr, "provider", started).diagnostic).toMatchObject({
      phase: "provider", errno: "ETIMEDOUT", retryable: false,
    });
    const abortErr = new DOMException("aborted", "AbortError");
    expect(reviewFailure(abortErr, "provider", started).diagnostic).toMatchObject({
      phase: "provider", errno: "UNKNOWN", retryable: false,
    });
    expect(reviewFailure(abortErr, "cancelled", started).diagnostic).toMatchObject({
      phase: "cancelled", errno: "UNKNOWN", retryable: false,
    });
  });
});
