import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  ActiveAssetJobSnapshotSchema,
  ActiveAssetJobStatusSchema,
  CreationDepthModeSchema,
  DeepCreationBudgetSchema,
  DeepCreationStageIdSchema,
  DeepCreationStageStatusSchema,
  LiveStageProgressSnapshotSchema,
  ProviderStageCapabilitiesSchema,
  StageExecutionReceiptSchema,
  StageModelAssignmentSchema,
  StageShadowScoreRecordSchema,
  assertHonestStageReceipts,
  defaultDeepCreationBudget,
} from "./index.js";

const DIGEST = "c".repeat(64);

describe("deep-creation protocol contracts", () => {
  it("stays browser-safe with zero node:* imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "deep-creation.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("enumerates depth modes, stage IDs, stage statuses, and active asset job statuses", () => {
    expect(CreationDepthModeSchema.options).toEqual([
      "fast-prototype",
      "auto-refine",
      "deep-aaa",
    ]);
    expect(DeepCreationStageIdSchema.options).toEqual([
      "bootstrap-playable",
      "asset-production",
      "visual-critic",
      "targeted-refinement",
      "final-ship-gate",
    ]);
    expect(DeepCreationStageStatusSchema.options).toEqual([
      "pending",
      "running",
      "completed",
      "paused",
      "cancelled",
      "failed",
      "skipped_unmet",
    ]);
    expect(ActiveAssetJobStatusSchema.options).toEqual([
      "queued",
      "running",
      "completed",
      "failed",
      "cancelled",
      "reused_cache",
    ]);
  });

  it("returns exact defaultDeepCreationBudget values without default wall-clock limits and keeps legacy budgets parseable", () => {
    const fast = DeepCreationBudgetSchema.parse(defaultDeepCreationBudget("fast-prototype"));
    expect(fast).toEqual({
      mode: "fast-prototype",
      maxRefinementRounds: 0,
      maxConcurrentAssetJobs: 1,
      allowPauseResume: false,
    });
    expect(fast.maxWallClockMinutes).toBeUndefined();

    const auto = DeepCreationBudgetSchema.parse(defaultDeepCreationBudget("auto-refine"));
    expect(auto).toEqual({
      mode: "auto-refine",
      maxRefinementRounds: 3,
      maxConcurrentAssetJobs: 2,
      allowPauseResume: false,
    });
    expect(auto.maxWallClockMinutes).toBeUndefined();

    const deep = DeepCreationBudgetSchema.parse(defaultDeepCreationBudget("deep-aaa"));
    expect(deep).toEqual({
      mode: "deep-aaa",
      maxRefinementRounds: 6,
      maxConcurrentAssetJobs: 2,
      allowPauseResume: true,
    });
    expect(deep.maxWallClockMinutes).toBeUndefined();

    // Accepts up to 10 refinement rounds for deep refinement
    expect(
      DeepCreationBudgetSchema.parse({ ...deep, maxRefinementRounds: 10 }).maxRefinementRounds,
    ).toBe(10);

    // Legacy persisted creation-job.json budgets with maxWallClockMinutes remain valid
    expect(
      DeepCreationBudgetSchema.parse({ ...deep, maxWallClockMinutes: 65 }).maxWallClockMinutes,
    ).toBe(65);
    expect(
      DeepCreationBudgetSchema.parse({ ...auto, maxWallClockMinutes: 15 }).maxWallClockMinutes,
    ).toBe(15);

    // Reject out-of-range budget fields
    expect(
      DeepCreationBudgetSchema.safeParse({ ...deep, maxWallClockMinutes: 181 }).success,
    ).toBe(false);
    expect(
      DeepCreationBudgetSchema.safeParse({ ...deep, maxRefinementRounds: 11 }).success,
    ).toBe(false);
    expect(
      DeepCreationBudgetSchema.safeParse({ ...deep, maxConcurrentAssetJobs: 5 }).success,
    ).toBe(false);
  });

  it("validates ProviderStageCapabilities, StageModelAssignment, ShadowScore, and LiveStageProgressSnapshot", () => {
    const capabilities = ProviderStageCapabilitiesSchema.parse({
      coding: true,
      toolCalling: true,
      multimodalVision: true,
      blenderScripting: true,
      supportsShadowScoring: true,
    });
    expect(capabilities.blenderScripting).toBe(true);

    const assignment = StageModelAssignmentSchema.parse({
      stage: "visual-critic",
      providerId: "google",
      modelId: "gemini-2.5-pro",
      capabilities,
      fallbackProviderId: "anthropic",
      fallbackModelId: "claude-sonnet-4-5",
    });
    expect(assignment.stage).toBe("visual-critic");

    // Partial fallback (provider without model) must fail
    expect(
      StageModelAssignmentSchema.safeParse({
        ...assignment,
        fallbackModelId: undefined,
      }).success,
    ).toBe(false);

    const shadow = StageShadowScoreRecordSchema.parse({
      stage: "visual-critic",
      primaryProviderId: "google",
      primaryModelId: "gemini-2.5-pro",
      shadowProviderId: "openai",
      shadowModelId: "gpt-5",
      scoreDelta: -2.5,
      wallTimeDeltaMs: 1450,
      costDeltaUsd: 0.04,
      recordedAtIso: "2026-12-14T00:10:00.000Z",
    });
    expect(shadow.scoreDelta).toBe(-2.5);

    const assetJob = ActiveAssetJobSnapshotSchema.parse({
      jobId: "bjob-car-01",
      slotId: "hero/cyber-coupe",
      track: "blender-managed",
      status: "running",
      label: "Hero Sports Car LOD0-LOD2",
      progressPct: 62.5,
    });
    expect(assetJob.progressPct).toBe(62.5);

    const stageReceipt = StageExecutionReceiptSchema.parse({
      stage: "bootstrap-playable",
      status: "completed",
      assignedProviderId: "anthropic",
      assignedModelId: "claude-sonnet-4-5",
      actualProviderId: "anthropic",
      actualModelId: "claude-sonnet-4-5",
      inputTokens: 18_400,
      outputTokens: 6_200,
      estimatedCostUsd: 0.148,
      wallTimeMs: 42_100,
      artifactDigestHex: DIGEST,
      updatedAtIso: "2026-12-14T00:02:00.000Z",
    });

    const snapshot = LiveStageProgressSnapshotSchema.parse({
      jobId: "job-deep-01",
      depthMode: "deep-aaa",
      activeStage: "asset-production",
      stageReceipts: [stageReceipt],
      activeAssetJobs: [assetJob],
      elapsedMs: 95_000,
      estimatedCostUsd: 0.28,
      paused: false,
      resumable: true,
      unmetRequirements: [],
    });
    expect(snapshot.activeStage).toBe("asset-production");
  });

  it("enforces assertHonestStageReceipts to reject unexecuted completed stages", () => {
    const executedModelStage = StageExecutionReceiptSchema.parse({
      stage: "bootstrap-playable",
      status: "completed",
      assignedProviderId: "anthropic",
      assignedModelId: "claude-sonnet-4-5",
      actualProviderId: "anthropic",
      actualModelId: "claude-sonnet-4-5",
      wallTimeMs: 18_500,
      updatedAtIso: "2026-12-14T00:01:00.000Z",
    });

    const deterministicGateStage = StageExecutionReceiptSchema.parse({
      stage: "final-ship-gate",
      status: "completed",
      assignedProviderId: "local-host",
      assignedModelId: "ship-gate-v1",
      wallTimeMs: 850,
      updatedAtIso: "2026-12-14T00:05:00.000Z",
    });

    const pendingStage = StageExecutionReceiptSchema.parse({
      stage: "visual-critic",
      status: "pending",
      assignedProviderId: "google",
      assignedModelId: "gemini-2.5-pro",
      wallTimeMs: 0,
      updatedAtIso: "2026-12-14T00:01:00.000Z",
    });

    const skippedStage = StageExecutionReceiptSchema.parse({
      stage: "targeted-refinement",
      status: "skipped_unmet",
      assignedProviderId: "anthropic",
      assignedModelId: "claude-sonnet-4-5",
      wallTimeMs: 0,
      unmetNote: "Skipped in fast-prototype mode",
      updatedAtIso: "2026-12-14T00:01:00.000Z",
    });

    expect(() =>
      assertHonestStageReceipts([
        executedModelStage,
        deterministicGateStage,
        pendingStage,
        skippedStage,
      ]),
    ).not.toThrow();

    // Dishonest auto-checked completed stage (no actualModelId AND wallTimeMs === 0) MUST throw
    const dishonestCompleted = StageExecutionReceiptSchema.parse({
      stage: "visual-critic",
      status: "completed",
      assignedProviderId: "google",
      assignedModelId: "gemini-2.5-pro",
      wallTimeMs: 0,
      updatedAtIso: "2026-12-14T00:02:00.000Z",
    });
    expect(() => assertHonestStageReceipts([executedModelStage, dishonestCompleted])).toThrow(
      /Dishonest stage receipt/,
    );
  });
});
