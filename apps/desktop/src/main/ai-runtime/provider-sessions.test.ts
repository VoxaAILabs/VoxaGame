import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiSettingsSchema,
  MockSessionSnapshotSchema,
  StageExecutionReceiptSchema,
  assertHonestStageReceipts,
  resolveEffectiveTurnEffort,
  type AiSettings,
  type CodingRunResult,
  type ProjectMeta,
  type StageExecutionReceipt,
} from "@pressmake/protocol";
import { AcpCodingSession, BackgroundMediaJobManager, CodexServerPool, PiCodingSession } from "@pressmake/agent";
import { MediaJobJournal } from "@pressmake/core";
import {
  buildStageExecutionReceipt,
  collectConfiguredDesktopStageCandidates,
  resolveDesktopStageSessionTarget,
  runDesktopAgentTurn,
  runDesktopStagedAgentTurn,
} from "./provider-sessions.js";
import type { DesktopMediaExecutor } from "./media-execution.js";
import type { MainAgentTurnRequest, ProviderSessionHost } from "./types.js";

vi.mock("electron", () => ({ app: { getPath: () => os.tmpdir() } }));

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function makeProject(): ProjectMeta {
  return {
    projectId: "proj-stage-router",
    name: "Stage Router Test Game",
    engineId: "three-3d",
    skeletonId: "blank",
    archetypeId: "custom-3d-runtime",
    servingProfile: "standard-static",
    createdAt: "2026-12-14T00:00:00.000Z",
  };
}

function makeTurnRequest(workspaceDir: string): MainAgentTurnRequest {
  const ts = new Date().toISOString();
  return {
    project: makeProject(),
    workspaceDir,
    toolSurface: "unified",
    request: {
      attemptId: "att-stage-1",
      workspaceDir,
      userPrompt: "Build a crisp 3D prototype",
      systemPrompt: "Base system prompt",
      mode: "execute",
      command: {
        commandId: "cmd-stage-1",
        kind: "create",
        projectId: "proj-stage-router",
        expectedCasVersion: 0,
        expectedRevision: 0,
        workerEpoch: 1,
        createdAt: ts,
        expiresAt: "2099-01-01T00:00:00.000Z",
        prompt: "Build a crisp 3D prototype",
      },
    },
  };
}

function makeMockHost(opts: {
  rootDir: string;
  settings: AiSettings;
  secrets: Record<string, string>;
}): ProviderSessionHost {
  const journal = new MediaJobJournal(path.join(opts.rootDir, "media-jobs.sqlite"));
  return {
    settingsPath: path.join(opts.rootDir, "ai-settings.json"),
    libraryRoots: [],
    pinnedTurnSettings: new Map(),
    codexAttempts: new Map(),
    codexPool: new CodexServerPool(),
    backgroundMediaJobs: new BackgroundMediaJobManager(),
    byokModelsCache: new Map(),
    async getSettings() {
      return opts.settings;
    },
    async getAiSecret(providerId: string) {
      return opts.secrets[providerId] ?? null;
    },
    async listAiCredentialIds() {
      return Object.keys(opts.secrets);
    },
    async listUnreadableAiCredentialIds() {
      return [];
    },
    async collectAllStoredSecrets() {
      return Object.values(opts.secrets);
    },
    getOrOpenMediaJobJournal() {
      return journal;
    },
  };
}

function makeMockMediaExecutor(): DesktopMediaExecutor {
  return {
    getAudioIntentNotices: () => [],
    formatCrossTurnMediaReceipts: () => "",
  } as unknown as DesktopMediaExecutor;
}

function makeSettledRunResult(provider: string, modelId: string): CodingRunResult {
  return {
    attemptId: "att-stage-1",
    disposition: "settled",
    settled: true,
    cancelled: false,
    finalText: `Executed by ${provider}/${modelId}`,
    inputTokens: 1200,
    outputTokens: 450,
    costUsd: 0.012,
    provider,
    modelId,
    snapshot: MockSessionSnapshotSchema.parse({
      formatVersion: 1,
      adapterKind: "mock",
      provider,
      modelId,
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: null,
      savedAt: new Date().toISOString(),
    }),
  };
}

describe("Wave 3C — Desktop Staged Provider Session Routing & Honest Execution Receipts", () => {
  it("forwards separately routed stages to ACP and keeps the creator's configured xhigh tier intact", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-stage-effort-"));
    tempDirs.push(rootDir);
    const settings = AiSettingsSchema.parse({ activeEngine: "acp-cli", acp: {
      activeAgentId: "antigravity", agents: { antigravity: { enabled: true, modelId: "gemini-4-neon", effort: "xhigh" } },
    } });
    const host = makeMockHost({ rootDir, settings, secrets: {} });
    const observed: string[] = [];
    vi.spyOn(AcpCodingSession.prototype, "run").mockImplementation(async function (this: AcpCodingSession, req) {
      const { options } = this as unknown as { options: { effort: string; deepCreationStage: string } };
      expect(req.stageRouting?.stage).toBe(options.deepCreationStage);
      observed.push(resolveEffectiveTurnEffort(options.effort, { stage: req.stageRouting?.stage, effortMode: req.effortMode! }));
      return makeSettledRunResult("antigravity-cli", "gemini-4-neon");
    });
    try {
      for (const stage of ["bootstrap-playable", "asset-production", "targeted-refinement"] as const) {
        const params = makeTurnRequest(rootDir);
        params.request.effortMode = "auto";
        const result = await runDesktopStagedAgentTurn(host, makeMockMediaExecutor(), params,
          { stage }, () => {}, new AbortController().signal);
        expect(result.settled, result.errorMessage).toBe(true);
      }
      expect(observed).toEqual(["medium", "xhigh", "xhigh"]);
      expect(settings.acp?.agents.antigravity?.effort).toBe("xhigh");
    } finally { host.getOrOpenMediaJobJournal().close(); }
  });

  it.each(["bootstrap-playable", "targeted-refinement"] as const)("audits recovered %s tool failures pending Host publication", async stage => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-stage-recovery-"));
    tempDirs.push(rootDir);
    const host = makeMockHost({ rootDir, settings: AiSettingsSchema.parse({ activeEngine: "pi-byok",
      byok: { presetId: "google", modelId: "gemini-4-neon" } }), secrets: { google: "test-key" } });
    vi.spyOn(PiCodingSession.prototype, "run").mockImplementation(async function (this: PiCodingSession) {
      const cb = (this as unknown as { options: { hostToolCallbacks: { onStageAction: (a: string, ok: boolean) => void } } })
        .options.hostToolCallbacks;
      cb.onStageAction("pressmake_playtest_candidate", false);
      cb.onStageAction("pressmake_playtest_candidate", true);
      return makeSettledRunResult("google", "gemini-4-neon");
    });
    const result = await runDesktopStagedAgentTurn(host, makeMockMediaExecutor(), makeTurnRequest(rootDir),
      { stage }, () => {}, new AbortController().signal);
    expect(result.stageReceipt).toMatchObject({ status: "pending", attemptId: "att-stage-1",
      attemptFailures: ["pressmake_playtest_candidate"], inputTokens: 1200, estimatedCostUsd: 0.012 });
    host.getOrOpenMediaJobJournal().close();
  });

  it("collects only real configured & enabled LLM providers and routes stages to matching capabilities", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-desktop-stage-"));
    tempDirs.push(rootDir);

    const settings = AiSettingsSchema.parse({
      activeEngine: "pi-byok",
      byok: {
        presetId: "deepseek",
        providerId: "deepseek",
        modelId: "deepseek-v4-pro",
        providerProfiles: {
          deepseek: { modelId: "deepseek-v4-pro" },
          google: { modelId: "gemini-4-hydrogen" },
        },
      },
      providers: {
        openai: { enabled: false }, // explicitly disabled even if secret exists
      },
    });
    const host = makeMockHost({
      rootDir,
      settings,
      secrets: {
        deepseek: "sk-deepseek-real",
        google: "AIza-google-real",
        openai: "sk-openai-disabled",
      },
    });

    const candidates = collectConfiguredDesktopStageCandidates({
      settings,
      configuredProviders: ["deepseek", "google", "openai"],
      byokModelsCache: host.byokModelsCache,
    });
    expect(candidates.map((c) => c.providerId)).toEqual(["google", "deepseek"]);
    expect(candidates.some((c) => c.providerId === "openai")).toBe(false);
    expect(candidates.some((c) => c.providerId === "anthropic")).toBe(false);

    // visual-critic MUST route to Google Gemini (multimodalVision: true), NEVER text-only DeepSeek
    const criticRes = await resolveDesktopStageSessionTarget({
      host,
      settings,
      stage: "visual-critic",
      configuredProviders: ["deepseek", "google", "openai"],
    });
    expect(criticRes.ok).toBe(true);
    if (criticRes.ok) {
      expect(criticRes.target.engine).toBe("pi-byok");
      expect(criticRes.target.providerId).toBe("google");
      expect(criticRes.target.modelId).toBe("gemini-4-hydrogen");
      expect(criticRes.target.byokApiKey).toBe("AIza-google-real");
      expect(criticRes.target.assignment.capabilities.multimodalVision).toBe(true);
    }

    // bootstrap-playable honors active DeepSeek coder or Google
    const bootstrapRes = await resolveDesktopStageSessionTarget({
      host,
      settings,
      stage: "bootstrap-playable",
      configuredProviders: ["deepseek", "google", "openai"],
    });
    expect(bootstrapRes.ok).toBe(true);
    if (bootstrapRes.ok) {
      expect(["deepseek", "google"]).toContain(bootstrapRes.target.providerId);
      expect(bootstrapRes.target.assignment.capabilities.coding).toBe(true);
    }
  });

  it("refuses silent fallback to text-only provider on visual-critic and emits skipped_unmet receipt", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-desktop-unmet-"));
    tempDirs.push(rootDir);

    const settings = AiSettingsSchema.parse({
      activeEngine: "pi-byok",
      byok: {
        presetId: "deepseek",
        providerId: "deepseek",
        modelId: "deepseek-v4-pro",
      },
    });
    const host = makeMockHost({
      rootDir,
      settings,
      secrets: { deepseek: "sk-deepseek-only" },
    });

    const piRunSpy = vi.spyOn(PiCodingSession.prototype, "run");
    const receipts: StageExecutionReceipt[] = [];

    const turnResult = await runDesktopStagedAgentTurn(
      host,
      makeMockMediaExecutor(),
      makeTurnRequest(rootDir),
      {
        stage: "visual-critic",
        onStageReceipt: (r) => receipts.push(r),
      },
      () => {},
      new AbortController().signal,
    );

    expect(piRunSpy).not.toHaveBeenCalled();
    expect(turnResult.settled).toBe(false);
    expect(turnResult.disposition).toBe("failed");
    expect(turnResult.stageReceipt).toBeDefined();
    expect(turnResult.stageReceipt!.status).toBe("skipped_unmet");
    expect(turnResult.stageReceipt!.stage).toBe("visual-critic");
    expect(turnResult.stageReceipt!.unmetNote).toContain("多模态视觉");
    expect(receipts).toHaveLength(1);
    expect(() => assertHonestStageReceipts(receipts)).not.toThrow();
  });

  it("preserves 100% backward-compatible single-provider turns and records honest assigned vs actual model telemetry on staged turns", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-desktop-compat-"));
    tempDirs.push(rootDir);

    const settings = AiSettingsSchema.parse({
      activeEngine: "pi-byok",
      byok: {
        presetId: "deepseek",
        providerId: "deepseek",
        modelId: "deepseek-v4-pro",
        providerProfiles: {
          deepseek: { modelId: "deepseek-v4-pro" },
          google: { modelId: "gemini-4-hydrogen" },
        },
      },
    });
    const host = makeMockHost({
      rootDir,
      settings,
      secrets: {
        deepseek: "sk-deepseek-secret-123",
        google: "AIza-google-secret-456",
      },
    });

    const invokedConfigs: Array<{ provider: string; modelId: string }> = [];
    vi.spyOn(PiCodingSession.prototype, "run").mockImplementation(async function (this: PiCodingSession) {
      const opts = (this as unknown as { options: { provider: string; modelId: string } }).options;
      invokedConfigs.push({ provider: opts.provider, modelId: opts.modelId });
      await new Promise((r) => setTimeout(r, 5));
      return makeSettledRunResult(opts.provider, opts.modelId);
    });

    // 1. Default single-provider call (no stageRouting) runs exact active BYOK provider (deepseek)
    const defaultRes = await runDesktopAgentTurn(
      host,
      makeMockMediaExecutor(),
      makeTurnRequest(rootDir),
      () => {},
      new AbortController().signal,
    );
    expect(defaultRes.settled).toBe(true);
    expect(defaultRes.provider).toBe("deepseek");
    expect(defaultRes.modelId).toBe("deepseek-v4-pro");
    expect(defaultRes.stageReceipt).toBeUndefined();

    // 2. Staged visual-critic call routes to configured Google Gemini and records honest receipt
    //    ONLY when real verification / artifact evidence is produced
    const recorded: StageExecutionReceipt[] = [];
    const verifiedDigest = "c".repeat(64);
    const stagedRes = await runDesktopStagedAgentTurn(
      host,
      makeMockMediaExecutor(),
      makeTurnRequest(rootDir),
      {
        stage: "visual-critic",
        verifyStageCompletion: () => ({
          artifactDigestHex: verifiedDigest,
          verificationPassed: true,
        }),
        onStageReceipt: (r) => recorded.push(r),
      },
      () => {},
      new AbortController().signal,
    );

    expect(stagedRes.settled).toBe(true);
    expect(invokedConfigs).toEqual([
      { provider: "deepseek", modelId: "deepseek-v4-pro" },
      { provider: "google", modelId: "gemini-4-hydrogen" },
    ]);
    expect(recorded).toHaveLength(1);
    const receipt = StageExecutionReceiptSchema.parse(stagedRes.stageReceipt);
    expect(receipt).toMatchObject({
      stage: "visual-critic",
      status: "completed",
      assignedProviderId: "google",
      assignedModelId: "gemini-4-hydrogen",
      actualProviderId: "google",
      actualModelId: "gemini-4-hydrogen",
      artifactDigestHex: verifiedDigest,
      inputTokens: 1200,
      outputTokens: 450,
    });
    expect(receipt.wallTimeMs).toBeGreaterThanOrEqual(0);
    expect(() => assertHonestStageReceipts([receipt])).not.toThrow();

    // 3. buildStageExecutionReceipt never emits a dishonest "completed" receipt when modelId is missing and wallTimeMs=0
    //    and never backfills actualProviderId/actualModelId from planned assignment
    const dishonestAttempt = buildStageExecutionReceipt({
      stage: "asset-production",
      assignment: {
        stage: "asset-production",
        providerId: "google",
        modelId: "gemini-4-hydrogen",
        capabilities: {
          coding: true,
          toolCalling: true,
          multimodalVision: true,
          blenderScripting: true,
        },
      },
      result: {
        ...makeSettledRunResult("google", "gemini-4-hydrogen"),
        provider: "",
        modelId: "",
      },
      evidence: {
        artifactDigestHex: verifiedDigest,
        verificationPassed: true,
      },
      wallTimeMs: 0,
    });
    expect(dishonestAttempt.status).toBe("failed");
    expect(dishonestAttempt.actualProviderId).toBeUndefined();
    expect(dishonestAttempt.actualModelId).toBeUndefined();
    expect(() => assertHonestStageReceipts([dishonestAttempt])).not.toThrow();
  });

  it("emits a failed receipt via onStageReceipt when the stage provider throws Provider disconnected (P1-2 regression)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-desktop-provider-err-"));
    tempDirs.push(rootDir);

    const settings = AiSettingsSchema.parse({
      activeEngine: "pi-byok",
      byok: {
        presetId: "google",
        providerId: "google",
        modelId: "gemini-4-hydrogen",
      },
    });
    const host = makeMockHost({
      rootDir,
      settings,
      secrets: { google: "AIza-google-live-secret" },
    });

    vi.spyOn(PiCodingSession.prototype, "run").mockImplementation(async function (this: PiCodingSession) {
      const { options } = this as unknown as { options: { hostToolCallbacks: { onStageAction: (a: string, ok: boolean) => void } } };
      options.hostToolCallbacks.onStageAction("read_file", false);
      await new Promise((r) => setTimeout(r, 5));
      throw new Error("Provider disconnected");
    });

    const receipts: StageExecutionReceipt[] = [];
    await expect(
      runDesktopStagedAgentTurn(
        host,
        makeMockMediaExecutor(),
        makeTurnRequest(rootDir),
        {
          stage: "asset-production",
          onStageReceipt: (r) => receipts.push(r),
        },
        () => {},
        new AbortController().signal,
      ),
    ).rejects.toThrow("Provider disconnected");

    expect(receipts).toHaveLength(1);
    const failedReceipt = StageExecutionReceiptSchema.parse(receipts[0]);
    expect(failedReceipt).toMatchObject({
      stage: "asset-production",
      status: "failed",
      attemptId: "att-stage-1",
      attemptFailures: ["read_file"],
      assignedProviderId: "google",
      assignedModelId: "gemini-4-hydrogen",
    });
    expect(failedReceipt.actualProviderId).toBeUndefined();
    expect(failedReceipt.actualModelId).toBeUndefined();
    expect(failedReceipt.wallTimeMs).toBeGreaterThanOrEqual(0);
    expect(failedReceipt.unmetNote).toContain("Provider disconnected");
    expect(() => assertHonestStageReceipts(receipts)).not.toThrow();

    // AbortSignal cancellation emits a cancelled receipt before throwing
    const abortCtrl = new AbortController();
    vi.spyOn(PiCodingSession.prototype, "run").mockImplementation(async () => {
      abortCtrl.abort(new Error("User stopped stage"));
      const abortErr = new Error("Aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    });
    const cancelReceipts: StageExecutionReceipt[] = [];
    await expect(
      runDesktopStagedAgentTurn(
        host,
        makeMockMediaExecutor(),
        makeTurnRequest(rootDir),
        {
          stage: "asset-production",
          onStageReceipt: (r) => cancelReceipts.push(r),
        },
        () => {},
        abortCtrl.signal,
      ),
    ).rejects.toThrow("Aborted");
    expect(cancelReceipts).toHaveLength(1);
    expect(cancelReceipts[0]?.status).toBe("cancelled");
    expect(cancelReceipts[0]?.actualProviderId).toBeUndefined();
    expect(cancelReceipts[0]?.actualModelId).toBeUndefined();
  });

  it("never marks asset-production as completed when the provider only returns plain plan text without artifacts or tool evidence (P1-2 regression)", async () => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-desktop-plan-text-"));
    tempDirs.push(rootDir);

    const settings = AiSettingsSchema.parse({
      activeEngine: "pi-byok",
      byok: {
        presetId: "google",
        providerId: "google",
        modelId: "gemini-4-hydrogen",
      },
    });
    const host = makeMockHost({
      rootDir,
      settings,
      secrets: { google: "AIza-google-plan-secret" },
    });

    vi.spyOn(PiCodingSession.prototype, "run").mockImplementation(async function (this: PiCodingSession) {
      const opts = (this as unknown as { options: { provider: string; modelId: string } }).options;
      return {
        ...makeSettledRunResult(opts.provider, opts.modelId),
        finalText: "Plan: 1) Build sports car LOD0. 2) Compile wet street block.",
      };
    });

    // (a) Plan-mode text reply on asset-production MUST NOT be marked completed
    const planReceipts: StageExecutionReceipt[] = [];
    const planReq = makeTurnRequest(rootDir);
    planReq.request.mode = "plan";
    const planRes = await runDesktopStagedAgentTurn(
      host,
      makeMockMediaExecutor(),
      planReq,
      {
        stage: "asset-production",
        onStageReceipt: (r) => planReceipts.push(r),
      },
      () => {},
      new AbortController().signal,
    );
    expect(planReceipts).toHaveLength(1);
    expect(planRes.stageReceipt?.status).not.toBe("completed");
    expect(planRes.stageReceipt?.status).toBe("pending");
    expect(planRes.stageReceipt?.unmetNote).toBeTruthy();
    expect(planRes.stageReceipt?.artifactDigestHex).toBeUndefined();

    // (b) Execute-mode plain text reply with zero artifacts / zero stage tools MUST NOT be marked completed either
    const execTextReceipts: StageExecutionReceipt[] = [];
    const execTextRes = await runDesktopStagedAgentTurn(
      host,
      makeMockMediaExecutor(),
      makeTurnRequest(rootDir),
      {
        stage: "asset-production",
        onStageReceipt: (r) => execTextReceipts.push(r),
      },
      () => {},
      new AbortController().signal,
    );
    expect(execTextReceipts).toHaveLength(1);
    expect(execTextRes.stageReceipt?.status).not.toBe("completed");
    expect(execTextRes.stageReceipt?.status).toBe("pending");
    expect(execTextRes.stageReceipt?.unmetNote).toBeTruthy();
    expect(() => assertHonestStageReceipts([...planReceipts, ...execTextReceipts])).not.toThrow();
  });

  it("refuses a requested completion based on tool names, counts, or a failed result", () => {
    const input = {
      stage: "asset-production" as const,
      assignment: {
        stage: "asset-production" as const, providerId: "google", modelId: "gemini-4-hydrogen",
        capabilities: { coding: true, toolCalling: true, multimodalVision: true, blenderScripting: true },
      },
      status: "completed" as const, wallTimeMs: 25,
      evidence: { verifiedToolNames: ["pressmake_asset", "unknown"], verifiedToolCount: 2 },
      result: makeSettledRunResult("google", "gemini-4-hydrogen"),
    };
    expect(buildStageExecutionReceipt(input).status).toBe("pending");
    expect(buildStageExecutionReceipt({
      ...input, result: { ...input.result, errorMessage: "Denied" },
    }).status).toBe("failed");
  });
});
