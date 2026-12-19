import { describe, expect, it } from "vitest";
import { createCreationJobReceipt } from "./creation-job.js";
import { observeIteration, startIterationPlan } from "./iteration-plan.js";
import type { PlaytestEvidence } from "@pressmake/protocol";

describe("iteration plans", () => {
  const base = { attemptId: "old", baseRevision: 0, baseCasVersion: 3, baseSourceRev: "a".repeat(64) };
  const receipt = createCreationJobReceipt({
    projectId: "project", originalPrompt: "Keep the quiet opening", depthMode: "deep-aaa",
  });
  const plan = startIterationPlan({ receipt, base, approved: {
    landmarksAndLife: [], distinctSilhouettes: [], verificationChecklist: ["Try the other route"],
    progressionArc: { beats: ["Learn the rule", "Invert the rule"] },
  } })!;

  it("keeps small work light and follows the chosen budget", () => {
    for (const depthMode of ["fast-prototype", "auto-refine"] as const) {
      expect(startIterationPlan({ receipt: { ...receipt, depthMode }, base })).toBeUndefined();
    }
    expect(receipt.budget?.maxWallClockMinutes).toBeUndefined();
  });

  it("retains only intent and unresolved work on an exact recovery", () => {
    const observation = observeIteration(plan, { sourceRev: "b".repeat(64), gaps: ["Check input"], evidence: {
      seed: 9, artifactDigestHex: "c".repeat(64), startSceneId: "start", assertions: [], environments: [],
    } as unknown as PlaytestEvidence });
    const previous = { ...receipt, iterationPlan: observation };
    const next = { ...base, attemptId: "new" };
    const recovery = { previous, baseline: base };
    const restored = startIterationPlan({ receipt, base: next, recovery });
    expect(restored).toMatchObject({ openIssues: ["Check input"], next: "exercise", attemptId: "new", beats: plan.beats });
    expect(restored?.observation).toBeUndefined();
    for (const change of [{ baseSourceRev: "d".repeat(64) }, { baseRevision: 1 }, { baseCasVersion: 4 }]) {
      expect(startIterationPlan({ receipt, base: { ...next, ...change }, recovery })?.openIssues).toEqual([]);
    }
    expect(startIterationPlan({ receipt, base: next, recovery: { previous, baseline: next } })?.beats).toEqual([]);
    expect(startIterationPlan({ receipt: { ...receipt, originalPrompt: "Different goal" }, base: next, recovery })?.beats).toEqual([]);
  });
});
