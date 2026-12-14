import { describe, expect, it, vi } from "vitest";
import type {
  DeepCreationStageId,
  StageExecutionReceipt,
  StageModelAssignment,
  VisualCriticDefect,
} from "@pressmake/protocol";
import {
  DEEP_CREATION_STAGE_ORDER,
  HARD_MAX_STAGE_CONTEXT_CHARS,
  StageModelRouter,
  buildStageBoundedContext,
  inferCreationDepthMode,
} from "./stage-model-router.js";

function makeFullAssignments(
  overrides: Partial<Record<DeepCreationStageId, Partial<StageModelAssignment>>> = {},
): StageModelAssignment[] {
  const base: Record<DeepCreationStageId, StageModelAssignment> = {
    "bootstrap-playable": {
      stage: "bootstrap-playable",
      providerId: "anthropic",
      modelId: "claude-sonnet-4.5",
      capabilities: {
        coding: true,
        toolCalling: true,
        multimodalVision: true,
        blenderScripting: false,
      },
      fallbackProviderId: "openai",
      fallbackModelId: "gpt-5.2-codex",
    },
    "asset-production": {
      stage: "asset-production",
      providerId: "openai",
      modelId: "gpt-5.2-codex",
      capabilities: {
        coding: true,
        toolCalling: true,
        multimodalVision: false,
        blenderScripting: true,
      },
    },
    "visual-critic": {
      stage: "visual-critic",
      providerId: "google",
      modelId: "gemini-3.1-pro",
      capabilities: {
        coding: true,
        toolCalling: true,
        multimodalVision: true,
        blenderScripting: false,
        supportsShadowScoring: true,
      },
    },
    "targeted-refinement": {
      stage: "targeted-refinement",
      providerId: "anthropic",
      modelId: "claude-opus-4.5",
      capabilities: {
        coding: true,
        toolCalling: true,
        multimodalVision: true,
        blenderScripting: false,
      },
      fallbackProviderId: "openai",
      fallbackModelId: "gpt-5.2-codex",
    },
    "final-ship-gate": {
      stage: "final-ship-gate",
      providerId: "google",
      modelId: "gemini-3.1-pro",
      capabilities: {
        coding: true,
        toolCalling: true,
        multimodalVision: true,
        blenderScripting: false,
      },
    },
  };
  return DEEP_CREATION_STAGE_ORDER.map((stage) => ({
    ...base[stage],
    ...(overrides[stage] ?? {}),
  }));
}

function makeDefect(id: string, severity: VisualCriticDefect["severity"]): VisualCriticDefect {
  return {
    defectId: id,
    severity,
    dimension: "lighting_pbr_reflections",
    frameIds: ["Frame 1"],
    regionHint: `Region ${id}`,
    observedProblem: `Observed visual defect ${id} on rain-slicked road`,
    targetSlotOrModule: `src/render/${id}.ts`,
    reproducibleCheck: `Inspect clean frame for ${id}`,
  };
}

describe("StageModelRouter — Wave 3D multi-stage model routing & bounded context", () => {
  it("applies canonical budgets for fast-prototype, auto-refine, and deep-aaa and early-stops fast-prototype with continue-refining entry", async () => {
    expect(inferCreationDepthMode("Make a quick Pong clone")).toBe("auto-refine");
    expect(inferCreationDepthMode("Build a photorealistic AAA Forza Horizon Blender racer")).toBe("deep-aaa");
    expect(inferCreationDepthMode("Anything", "fast-prototype")).toBe("fast-prototype");

    const fastRouter = new StageModelRouter({
      depthMode: "fast-prototype",
      assignments: makeFullAssignments(),
    });
    expect(fastRouter.budget).toEqual({
      mode: "fast-prototype",
      maxWallClockMinutes: 3,
      maxRefinementRounds: 0,
      maxConcurrentAssetJobs: 1,
      allowPauseResume: false,
    });

    const autoRouter = new StageModelRouter({
      depthMode: "auto-refine",
      assignments: makeFullAssignments(),
    });
    expect(autoRouter.budget).toEqual({
      mode: "auto-refine",
      maxWallClockMinutes: 15,
      maxRefinementRounds: 3,
      maxConcurrentAssetJobs: 2,
      allowPauseResume: false,
    });

    const deepRouter = new StageModelRouter({
      depthMode: "deep-aaa",
      assignments: makeFullAssignments(),
    });
    expect(deepRouter.budget).toEqual({
      mode: "deep-aaa",
      maxWallClockMinutes: 65,
      maxRefinementRounds: 3,
      maxConcurrentAssetJobs: 2,
      allowPauseResume: true,
    });

    const executedStages: DeepCreationStageId[] = [];
    const res = await fastRouter.runPlan({
      originalPrompt: "Build a crisp 3D arcade drift prototype.",
      executeStage: async (req) => {
        executedStages.push(req.stage);
        return {
          status: "completed",
          wallTimeMs: 420,
          estimatedCostUsd: 0.04,
          artifactDigestHex: "a".repeat(64),
        };
      },
    });

    expect(executedStages).toEqual(["bootstrap-playable"]);
    expect(res.stopReason).toBe("fast_prototype_early_stop");
    expect(res.completedStages).toEqual(["bootstrap-playable"]);
    expect(res.canContinueRefining).toBe(true);
    expect(res.nextResumeStage).toBe("asset-production");
    // Unexecuted stages are NEVER marked completed
    expect(res.stageReceipts).toHaveLength(1);
    expect(res.stageReceipts[0]?.actualModelId).toBe("claude-sonnet-4.5");
  });

  it("strictly packs lean bounded context (prompt + constraints + sealed artifact digest + <=2 defects) preventing 500k transcript bloat", () => {
    const hugeSummary = "A".repeat(600_000); // Simulate accidental 600KB blob
    const defects: VisualCriticDefect[] = [
      makeDefect("minor-1", "minor"),
      makeDefect("major-1", "major"),
      makeDefect("blocker-1", "blocker"),
      makeDefect("major-2", "major"),
    ];

    const ctx = buildStageBoundedContext({
      stage: "targeted-refinement",
      originalPrompt: "Rainy neon Kyoto street racer with real reflections.",
      hardConstraints: ["Keep WebGPU reflections", "Maintain 60fps", "Keep WebGPU reflections"],
      sealedArtifact: {
        revision: 2,
        artifactDigestHex: "c".repeat(64),
        summary: hugeSummary,
        keyAssets: Array.from({ length: 30 }, (_, i) => `assets/prop-${i}.glb`),
      },
      targetDefects: defects,
      maxContextChars: 500_000, // Even if caller tries 500k, hard cap enforces <= 32k!
    });

    expect(ctx.charLength).toBeLessThanOrEqual(HARD_MAX_STAGE_CONTEXT_CHARS);
    expect(ctx.promptText).toContain("Rainy neon Kyoto street racer with real reflections.");
    expect(ctx.promptText).toContain("Keep WebGPU reflections");
    expect(ctx.promptText).toContain("c".repeat(64));
    expect(ctx.hardConstraints).toEqual(["Keep WebGPU reflections", "Maintain 60fps"]);
    // Strictly at most 2 highest-severity defects (blocker first, then major-1)
    expect(ctx.targetDefectIds).toEqual(["blocker-1", "major-1"]);
    expect(ctx.droppedDefectCount).toBe(2);
    expect(ctx.promptText).not.toContain("minor-1");
    expect(ctx.promptText).not.toContain("major-2");
  });

  it("records shadow scoring deltas without altering primary receipts and survives shadow failures gracefully", async () => {
    const assignments: StageModelAssignment[] = [
      ...makeFullAssignments(),
      {
        stage: "visual-critic",
        providerId: "openai",
        modelId: "gpt-5.2-vision-shadow",
        capabilities: {
          coding: false,
          toolCalling: false,
          multimodalVision: true,
          blenderScripting: false,
        },
        shadowOnly: true,
      },
    ];

    const router = new StageModelRouter({
      depthMode: "auto-refine",
      assignments,
    });

    const res = await router.runPlan({
      originalPrompt: "Neon drift game with puddles.",
      stages: ["bootstrap-playable", "visual-critic"],
      executeStage: async (req) => ({
        status: "completed",
        wallTimeMs: req.stage === "visual-critic" ? 1200 : 800,
        inputTokens: 1500,
        outputTokens: 400,
        estimatedCostUsd: req.stage === "visual-critic" ? 0.08 : 0.05,
        qualityScore: 84,
        artifactDigestHex: "d".repeat(64),
      }),
      executeShadowStage: async (req) => {
        expect(req.isShadow).toBe(true);
        expect(req.providerId).toBe("openai");
        expect(req.modelId).toBe("gpt-5.2-vision-shadow");
        return {
          status: "completed",
          wallTimeMs: 1450,
          estimatedCostUsd: 0.11,
          qualityScore: 87.5,
        };
      },
    });

    expect(res.stopReason).toBe("completed");
    expect(res.shadowScores).toHaveLength(1);
    expect(res.shadowScores[0]).toMatchObject({
      stage: "visual-critic",
      primaryProviderId: "google",
      primaryModelId: "gemini-3.1-pro",
      shadowProviderId: "openai",
      shadowModelId: "gpt-5.2-vision-shadow",
      scoreDelta: 3.5,
      wallTimeDeltaMs: 250,
      costDeltaUsd: 0.03,
    });
    // Primary receipt still records real primary provider/model
    const criticReceipt = res.stageReceipts.find((r) => r.stage === "visual-critic");
    expect(criticReceipt?.actualProviderId).toBe("google");
    expect(criticReceipt?.actualModelId).toBe("gemini-3.1-pro");
  });

  it("falls back to fallbackProviderId on primary failure, pauses cleanly at stage boundary, and resumes from receipt without re-running completed stages", async () => {
    const router1 = new StageModelRouter({
      depthMode: "deep-aaa",
      assignments: makeFullAssignments(),
    });

    const run1Calls: Array<{ stage: DeepCreationStageId; providerId: string; isFallback: boolean }> = [];

    const res1 = await router1.runPlan({
      originalPrompt: "Photorealistic AAA rain-soaked mountain pass drift racer.",
      executeStage: async (req) => {
        run1Calls.push({ stage: req.stage, providerId: req.providerId, isFallback: req.isFallback });
        if (req.stage === "bootstrap-playable" && !req.isFallback) {
          throw new Error("Anthropic 503 overloaded");
        }
        if (req.stage === "asset-production") {
          // Simulate user clicking Pause while asset-production completes -> pauses cleanly before visual-critic
          router1.pause("User paused to playtest draft");
        }
        return {
          status: "completed",
          wallTimeMs: 300,
          estimatedCostUsd: 0.1,
          artifactDigestHex: "e".repeat(64),
        };
      },
    });

    // Bootstrap fell back to openai/gpt-5.2-codex automatically!
    expect(run1Calls).toEqual([
      { stage: "bootstrap-playable", providerId: "anthropic", isFallback: false },
      { stage: "bootstrap-playable", providerId: "openai", isFallback: true },
      { stage: "asset-production", providerId: "openai", isFallback: false },
    ]);
    expect(res1.stopReason).toBe("paused");
    expect(res1.paused).toBe(true);
    expect(res1.completedStages).toEqual(["bootstrap-playable", "asset-production"]);
    expect(res1.nextResumeStage).toBe("visual-critic");

    const bootstrapReceipt = res1.stageReceipts.find((r) => r.stage === "bootstrap-playable");
    expect(bootstrapReceipt?.assignedProviderId).toBe("anthropic");
    expect(bootstrapReceipt?.actualProviderId).toBe("openai");
    expect(bootstrapReceipt?.actualModelId).toBe("gpt-5.2-codex");

    // Brand-new router resumes from persisted stageReceipts without re-running bootstrap or asset-production!
    const router2 = new StageModelRouter({
      depthMode: "deep-aaa",
      assignments: makeFullAssignments(),
    });
    const restored = router2.resumeFromReceipt({
      stageReceipts: [...res1.stageReceipts],
      shadowScores: [...res1.shadowScores],
      totalEstimatedCostUsd: res1.totalEstimatedCostUsd,
      paused: true,
    });
    expect(restored.completedStages).toEqual(["bootstrap-playable", "asset-production"]);
    expect(restored.nextResumeStage).toBe("visual-critic");

    const run2Stages: DeepCreationStageId[] = [];
    const res2 = await router2.runPlan({
      originalPrompt: "Photorealistic AAA rain-soaked mountain pass drift racer.",
      executeStage: async (req) => {
        run2Stages.push(req.stage);
        return {
          status: "completed",
          wallTimeMs: 250,
          estimatedCostUsd: 0.05,
          artifactDigestHex: "f".repeat(64),
        };
      },
    });

    expect(run2Stages).toEqual(["visual-critic", "targeted-refinement", "final-ship-gate"]);
    expect(res2.stopReason).toBe("completed");
    expect(res2.completedStages).toEqual([...DEEP_CREATION_STAGE_ORDER]);
    expect(res2.nextResumeStage).toBeUndefined();
    expect(res2.totalEstimatedCostUsd).toBeCloseTo(0.35, 5);
  });

  it("enforces wall-clock and cost budgets, stops on stage failure without checking off later stages, and rejects dishonest completed receipts", async () => {
    // 1. Cost budget cap stops before next stage
    const costRouter = new StageModelRouter({
      depthMode: "auto-refine",
      budget: { maxCostUsd: 0.2 },
      assignments: makeFullAssignments(),
    });

    const costRes = await costRouter.runPlan({
      originalPrompt: "Build a 3D rally racer.",
      executeStage: async () => ({
        status: "completed",
        wallTimeMs: 500,
        estimatedCostUsd: 0.25,
      }),
    });
    expect(costRes.stopReason).toBe("cost_budget_exceeded");
    expect(costRes.completedStages).toEqual(["bootstrap-playable"]);
    const assetReceipt = costRes.stageReceipts.find((r) => r.stage === "asset-production");
    expect(assetReceipt?.status).toBe("skipped_unmet");
    expect(assetReceipt?.unmetNote).toContain("Cost budget");

    // 2. Wall-clock budget cap using deterministic clock
    let clock = 1_000_000;
    const wallRouter = new StageModelRouter({
      depthMode: "auto-refine",
      budget: { maxWallClockMinutes: 1 },
      assignments: makeFullAssignments(),
      nowMs: () => clock,
    });
    const wallRes = await wallRouter.runPlan({
      originalPrompt: "Build a 3D rally racer.",
      executeStage: async () => {
        clock += 65_000; // Exceeds 1-minute wall clock
        return { status: "completed", wallTimeMs: 65_000 };
      },
    });
    expect(wallRes.stopReason).toBe("wall_clock_budget_exceeded");
    expect(wallRes.completedStages).toEqual(["bootstrap-playable"]);

    // 3. Dishonest stage receipt (completed with missing actualModelId and wallTimeMs=0) MUST throw
    const dishonest: StageExecutionReceipt[] = [
      {
        stage: "visual-critic",
        status: "completed",
        assignedProviderId: "google",
        assignedModelId: "gemini-3.1-pro",
        wallTimeMs: 0,
        updatedAtIso: new Date().toISOString(),
      },
    ];
    const strictRouter = new StageModelRouter({
      depthMode: "deep-aaa",
      assignments: makeFullAssignments(),
    });
    expect(() => strictRouter.resumeFromReceipt(dishonest)).toThrow(/Dishonest stage receipt/);

    // 4. Primary failure without fallback stops cleanly at boundary without auto-checking later stages
    const noFallbackRouter = new StageModelRouter({
      depthMode: "deep-aaa",
      assignments: makeFullAssignments({
        "asset-production": {
          providerId: "openai",
          modelId: "gpt-5.2-codex",
          fallbackProviderId: undefined,
          fallbackModelId: undefined,
        },
      }),
    });
    const stageSpy = vi.fn(async (req: { stage: DeepCreationStageId }) => {
      if (req.stage === "asset-production") {
        throw new Error("OpenAI connection reset");
      }
      return { status: "completed" as const, wallTimeMs: 200 };
    });
    const failRes = await noFallbackRouter.runPlan({
      originalPrompt: "AAA racing",
      executeStage: stageSpy,
    });
    expect(failRes.stopReason).toBe("stage_failed");
    expect(failRes.completedStages).toEqual(["bootstrap-playable"]);
    expect(failRes.stageReceipts.find((r) => r.stage === "asset-production")?.status).toBe("failed");
    expect(failRes.stageReceipts.find((r) => r.stage === "visual-critic")).toBeUndefined();
  });
});
