import { describe, expect, it } from "vitest";
import { runStage1HardGates } from "./stage1-gates.js";

describe("@pressmake/evals — Stage 1 Hard Gates + 3 Mutation Faults + 10-Turn Compound Loop", () => {
  // The ten-turn Linux run can take eight minutes. Keep per-build and child timeouts intact.
  it("passes all 5 Stage 1 reliability & quality gates end-to-end", async () => {
    const report = await runStage1HardGates();
    expect(report.gate1CreateV1Passed).toBe(true);
    expect(report.gate2Details.v2Committed).toBe(true);
    expect(report.gate2Details.strafeSpeedUpdated).toBe(true);
    expect(report.gate2Details.i18nSubtitleUpdated).toBe(true);
    expect(report.gate2Details.piActiveLeafInParentChain).toBe(true);
    expect(report.gate2Details.contextIncludesTurn1).toBe(true);
    expect(report.gate2Details.contextIncludesTurn2).toBe(true);
    expect(report.gate2ChildProcessRestartAndLineagePassed).toBe(true);
    expect(report.gate3BadFixRejectedAndFullTreeRestored).toBe(true);
    expect(report.gate4MutationBrokenRestartCaught).toBe(true);
    expect(report.gate4MutationMissingHookCaught).toBe(true);
    expect(report.gate4MutationDisconnectedControlsCaught).toBe(true);
    expect(report.gate5Compound10TurnAndAssetVisiblePassed).toBe(true);
    expect(report.allPassed).toBe(true);
    expect(report.finalRevision).toBeGreaterThanOrEqual(6);
  }, 720_000);
});
