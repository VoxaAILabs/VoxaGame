import { describe, expect, it } from "vitest";
import { createCreationJobReceipt } from "./creation-job.js";
import { observeIteration, startIterationPlan } from "./iteration-plan.js";
import type { ActionProbe, PlaytestEvidence, VisualCriticVerdict } from "@pressmake/protocol";
import { selectActionBatches } from "../host/turn-helpers/experience-review.js";

describe("iteration plans", () => {
  const base = { attemptId: "old", baseRevision: 0, baseCasVersion: 3, baseSourceRev: "a".repeat(64) };
  const receipt = createCreationJobReceipt({
    projectId: "project", originalPrompt: "Keep the quiet opening", depthMode: "deep-aaa",
  });
  const plan = startIterationPlan({ receipt, base, approved: {
    landmarksAndLife: [], distinctSilhouettes: [], verificationChecklist: ["Try the other route"],
    progressionArc: { beats: ["Learn the rule", "Invert the rule"] },
  } })!;

  it("includes approved visible progression and payoff but never implementation notes", () => {
    const approved = { landmarksAndLife: [], distinctSilhouettes: [], verificationChecklist: [],
      genreAnchor: { firstGlance: "A hinged screen", outcome: "Unfold the wings" },
      progressionArc: { beats: ["Lift the latch"] }, moduleContract: "private source layout" };
    expect(startIterationPlan({ receipt, base, approved })?.approvedVisualSources?.sort()).toEqual(
      ["A hinged screen", "Lift the latch", "Unfold the wings"]);
  });

  it("keeps small work light and follows the chosen budget", () => {
    for (const depthMode of ["fast-prototype", "auto-refine"] as const) {
      expect(startIterationPlan({ receipt: { ...receipt, depthMode }, base })).toBeUndefined();
    }
    expect(receipt.budget?.maxWallClockMinutes).toBeUndefined();
  });

  it("prioritizes missing contact beyond the run limit while retaining every earlier goal", () => {
    const catalog = Array.from({ length: 10 }, (_, i): ActionProbe => ({
      id: String(i), action: "Select [" + i + "]", expected: "Selection changes", observeMs: 200,
      desktop: [{ type: "key", code: "Digit" + i }], mobile: [{ type: "tap", at: { target: "key-" + i } }],
      outcome: { operator: "eq", metric: "selection", value: i },
    }));
    const intent = catalog.map(p => p.action).join("; ");
    const selected = (p: typeof plan) => {
      const batch = selectActionBatches(catalog, intent, p);
      return [...batch.actionProbes!, ...batch.actionBatches!.flat()].map(probe => probe.id);
    };
    const items = catalog.map(({ id, action }) => ({
      sourceId: id, kind: "action", quote: action, status: "seen", observation: "Moved",
    }));
    const sourceRev = "b".repeat(64), artifactDigestHex = "c".repeat(64);
    const evidence = { seed: 3, artifactDigestHex, startSceneId: "scene", assertions: [], environments: [] } as unknown as PlaytestEvidence;
    const coverage = { sourceRev, items: [...items, { sourceId: "9", kind: "subject", quote: "clip",
      during: catalog[9]!.action, aspect: "contact", status: "unobserved", observation: "Check latch" }] };
    const verdict = { artifactDigestHex, coverage } as unknown as VisualCriticVerdict;
    expect(selected(plan)).not.toContain("9");
    const next = observeIteration(plan, { sourceRev, evidence, verdict, gaps: [] });
    expect(next.visualTargets).toHaveLength(11);
    expect(selected(next)).toEqual(["9","0","1","2","3","4","5","6","7"]);
    expect(selected(observeIteration(plan, { sourceRev: "d".repeat(64), evidence, verdict, gaps: [] }))).not.toContain("9");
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
