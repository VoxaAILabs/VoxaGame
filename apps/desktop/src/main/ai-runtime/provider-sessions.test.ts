import { DatabaseSync } from "node:sqlite";
import { authorStudy } from "@pressmake/core/authoring";
import { creatorMediaPolicy, firstPlayablePolicy } from "@pressmake/protocol";
import { executeUnifiedHostTool } from "@pressmake/agent";
import { modelScope, stageModelPlan, generateProceduralGlbBuffer } from "@pressmake/core";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AiSettingsSchema,
  MockSessionSnapshotSchema,
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  StageExecutionReceiptSchema,
  assertHonestStageReceipts,
  resolveEffectiveTurnEffort,
  type AiSettings,
  type CodingRunResult,
  type ProjectMeta,
  type StageExecutionReceipt,
} from "@pressmake/protocol";
import { AcpCodingSession, BackgroundMediaJobManager, CodexCodingSession, CodexServerPool, HostMcpBridge, PiCodingSession } from "@pressmake/agent";
import { MediaJobJournal, createRestrictedWorkspaceOps, encodePngRgba } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost, loadCreationJobReceipt, briefRequirements } from "@pressmake/studio-host";
import {
  buildStageExecutionReceipt,
  checkSessionBinding,
  dispatchPaidModel,
  type PaidModelSlot,
  collectConfiguredDesktopStageCandidates,
  resolveDesktopStageSessionTarget,
  runLocalChat,
  runDesktopAgentTurn,
  runDesktopStagedAgentTurn,
} from "./provider-sessions.js";
import { DesktopMediaExecutor } from "./media-execution.js";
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
}): ProviderSessionHost & AsyncDisposable {
  const journal = new MediaJobJournal(path.join(opts.rootDir, "media-jobs.sqlite"));
  return {
    async [Symbol.asyncDispose]() {
      try {
        await this.backgroundMediaJobs.disposeAll();
      } finally {
        journal.close();
      }
    },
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
    bindPolicy: (_: string, policy: unknown) => policy,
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

it("preserves isolated code and only blocks long literal stored secrets", async () => {
  const { project, workspaceDir, request } = makeTurnRequest("/unused");
  const params: MainAgentTurnRequest = {
    project, workspaceDir, purpose: "local-3d", turnToken: "isolated",
    request: { ...request, mode: "text", privateTmpDir: "/unused/private" },
  };
  const result = makeSettledRunResult("mock", "test-model");
  const run = (finalText: string) => runLocalChat({
    fingerprint: "test",
    info: { activeModelLabel: result.modelId, supportsInlineImages: false, modelDataLocality: "local" },
    create: () => ({
      adapterKind: "mock", run: async () => ({ ...result, finalText }),
      awaitSettled: async () => {}, cancel: async () => {}, restore: async () => {},
      exportSnapshot: async () => result.snapshot,
    }),
  }, params, new AbortController().signal, ["known_value", "a-stored-key-123456789"]);
  const code = "sorted(parts, key=lambda p: p.name)\n# key=private Bearer private known_value [REDACTED_SECRET]";
  await expect(run(code)).resolves.toMatchObject({ finalText: code });
  await expect(run(code + "\n# a-stored-key-123456789")).rejects.toMatchObject({
    failureDetail: { modelSubreason: "secret_redaction_blocked" },
  });
});

it("keeps a composition study out of asset notifications, cross-turn collection and manual resume", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-study-"));
  tempDirs.push(rootDir);
  const host = makeMockHost({ rootDir, settings: AiSettingsSchema.parse({}), secrets: { openai: "local-test" } });
  const bytes = encodePngRgba({ width: 3, height: 2, rgba: new Uint8Array(24).fill(89) });
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: [{ b64_json: bytes.toString("base64") }] }));
  const media = new DesktopMediaExecutor({ ...host, artifactCacheRoot: () => path.join(rootDir, "artifacts"), fetchImpl });
  const projectId = "study-project";
  const prompt = "Generate a reference image.";
  const policy = media.bindPolicy(projectId, creatorMediaPolicy(prompt));
  const study = authorStudy(policy, "attempt", prompt)!;
  const notices: string[] = [];
  const unsubscribe = host.backgroundMediaJobs.subscribe(n => notices.push(n.operationId));
  const signal = new AbortController().signal;
  const submit = async (idempotencyKey: string, outputPath: string) => media.generateImageOperationWithSettings(
    await host.getSettings(), { projectId, caller: "agent", prompt, providerId: "openai", idempotencyKey,
      collectionOptions: { outputPath } }, signal, { waitBudgetMs: 0 });
  try {
    await expect(submit("target", study.outputPath)).resolves.toMatchObject({ outcome: "pending" });
    await expect(submit("texture", "assets/floor.png")).resolves.toMatchObject({ outcome: "pending" });
    await vi.waitFor(() => expect(notices).toContain("texture"));
    await vi.waitFor(() => expect(host.getOrOpenMediaJobJournal().getJobByOperationId(projectId, "image", "target")?.status).toBe("completed"));
    await expect(submit("target", study.outputPath)).resolves.toMatchObject({ outcome: "completed" });
    await expect(media.recoverWorkerImage(projectId, "target", signal)).resolves.toMatchObject({
      outcome: "completed", bytesBase64: bytes.toString("base64"),
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(notices).toEqual(["texture"]);
    const receipts = media.formatCrossTurnMediaReceipts(projectId, "unified");
    expect(receipts).toContain("assets/floor.png");
    expect(receipts).not.toContain(study.outputPath);
    await expect(media.resumeMediaOperation(projectId, "image", "target", signal, { caller: "agent" }))
      .rejects.toThrow(/composition stud/i);
    media.bindPolicy(projectId, creatorMediaPolicy("No reference images"));
    await expect(media.recoverWorkerImage(projectId, "target", signal)).rejects.toThrow("CREATOR_MEDIA_RESTRICTED");
    await expect(submit("denied", study.outputPath)).rejects.toThrow("CREATOR_MEDIA_RESTRICTED");
    await expect(submit("target", "assets/borrowed.png")).rejects.toThrow(/study/i);
    await expect(submit("texture", "assets/floor.png")).resolves.toMatchObject({ outcome: "completed" });
    const generateImage = vi.fn(async () => { throw Error("Unexpected generation"); });
    const tools = {
      mode: "execute" as const, toolSurface: "unified" as const, workspaceDir: rootDir, ops: createRestrictedWorkspaceOps(rootDir),
      callbacks: { generateImage, resumeMediaOperation: () => media.resumeMediaOperation(projectId, "image", "target", signal) },
    };
    const manual = await executeUnifiedHostTool(tools, "pressmake_asset", { action: "generate_image", prompt, outputPath: study.outputPath });
    expect(manual.ok).toBe(false);
    expect(generateImage).not.toHaveBeenCalled();
    const resumed = await executeUnifiedHostTool(tools, "pressmake_asset", {
      action: "resume_media", kind: "image", operationId: "target", outputPath: "assets/borrowed.png",
    });
    expect(resumed.ok).toBe(false);
    await expect(readFile(path.join(rootDir, "assets/borrowed.png"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  } finally {
    unsubscribe();
    await host[Symbol.asyncDispose]();
  }
});

describe("Wave 3C — Desktop Staged Provider Session Routing & Honest Execution Receipts", () => {
  it.each(["none", "creator", "invalid", "study"] as const)(
    "publishes v1, blind review and staging self-review to v2 with MCP inside exec and zero provider tool items (%s)", async target => {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-codex-exec-"));
    tempDirs.push(rootDir);
    const dir = path.join(rootDir, "project");
    const modelId = "gpt-6.3-astra";
    const runtime = makeMockHost({ rootDir, secrets: {}, settings: AiSettingsSchema.parse({
      activeEngine: "codex-cli", codex: { enabled: true, modelId, reasoningEffort: "xhigh", imageGenerationEnabled: true },
    }) });
    let initialRequest: { payload: string; runId?: string; effort: string } | undefined;
    const screenshots: string[] = [];
    const prompts: string[] = [];
    let authorWorkspace: string | undefined;
    let privateHandoff = false;
    const prompt = target === "none" ? "Build a detailed 3D night rally game with street lamps." :
      "Build a detailed 3D night rally game with street lamps and generate a reference image for the mobile composition.";
    const reference = encodePngRgba({ width: 3, height: 2, rgba: new Uint8Array(24).fill(99) });
    const dataUrl = "data:image/png;base64," + reference.toString("base64");
    const media = makeMockMediaExecutor();
    const journal = runtime.getOrOpenMediaJobJournal();
    let submitted = 0;
    let complete: (() => void) | undefined;
    media.generateImageOperationWithSettings = async (_settings, args, _signal, opts) => {
      expect(opts?.waitBudgetMs).toBe(0);
      expect(args.aspectRatio).toBe("9:16");
      expect(args.referenceImages).toBeUndefined();
      submitted++;
      const { job } = journal.claimSubmission({
        projectId: args.projectId!, kind: "image", providerId: "offline", model: "offline",
        idempotencyKey: args.idempotencyKey!, operationScoped: true, requestFingerprint: sha256Hex(Buffer.from(args.prompt)),
        collectionOptions: args.collectionOptions!,
      });
      complete = () => journal.recordCompleted(job.jobId, { mediaType: "image/png", contentHash: sha256Hex(reference) });
      return { outcome: "pending", provider: "offline", model: "offline", jobId: job.jobId };
    };
    // Simulate only the provider. No item/started, item/completed or MCP stream
    // events. The real HTTP bridge executes operations against the active grant.
    vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(async function (this: CodexCodingSession, req, _emit, callbacks, turn) {
      const refining = req.stageRouting!.stage === "targeted-refinement";
      // The first playable is sealed before review. Refinement receives a
      // private copy of that baseline, never a second bootstrap writer.
      expect(req.stageRouting?.continuation).toBeUndefined();
      if (refining) {
        expect(req.stageRouting?.isolatedRefinement).toBe(true);
        expect(req.workspaceDir).not.toBe(authorWorkspace);
        expect(req.baseRevision).toBe(1);
        expect(req.userPrompt).toContain(prompt);
        expect(req.userPrompt).toContain(screenshots[0]);
        privateHandoff = true;
      } else {
        expect(req.stageRouting?.authorLease?.attemptId).toBe(req.attemptId);
      }
      authorWorkspace = req.workspaceDir;
      if (!refining) {
        const { options } = this as unknown as { options: { reasoningEffort: string } };
        initialRequest = {
          payload: req.systemPrompt + "\n\n" + req.userPrompt,
          ...(turn?.runId ? { runId: turn.runId } : {}),
          effort: options.reasoningEffort,
        };
      }
      prompts.push(req.stageRouting!.stage);
      if (refining) {
        expect(req.userAttachments!.length).toBeGreaterThan(1);
        if (target === "creator" || target === "study") {
          expect(req.userAttachments![8]!.dataUrl).toBe(dataUrl);
          expect(req.userPrompt).toContain("mobile clean_gameplay action Frame 2");
        }
      } else {
        expect(req.userAttachments?.[0]?.dataUrl).toBe(target === "creator" ? dataUrl : undefined);
        expect(!!callbacks?.authorStudy).toBe(target === "study");
        expect(req.systemPrompt.includes("art-source/author-study/")).toBe(target === "study");
      }
      const ops = createRestrictedWorkspaceOps(req.workspaceDir);
      const design = JSON.parse(await ops.readText("design-constraints.json"));
      design.experienceProbe = { action: "Accelerate the vehicle", expected: "Car moves forward",
        desktop: [{ type: "key", code: "KeyW", holdMs: 250 }], mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }] };
      await ops.writeText("design-constraints.json", JSON.stringify(design));
      const config = JSON.parse(await ops.readText("src/config.json"));
      if (!refining) {
        config.specs.push({ key: "lampCount", type: "number", label: "Lamps", category: "presentation",
          defaultValue: 1, min: 1, max: 10, step: 1 });
        config.values.lampCount = 1;
        await ops.writeText("src/config.json", JSON.stringify(config));
      }
      await ops.writeText("src/main.ts", await ops.readText("src/main.ts") + "\nconsole.info('lamps-" + req.nextRevision + "');\n");
      const bridge = await HostMcpBridge.start({
        workspaceDir: req.workspaceDir, ops, mode: "execute", toolSurface: "unified", engineId: "three-3d",
        callbacks: callbacks!, writeConfigFile: false,
      });
      const call = async (name: string, args: object) => {
        const response = await fetch(bridge.url, {
          method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + bridge.authToken },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        const payload = await response.json() as { result: { isError?: boolean; content: { type: string; text?: string; data?: string }[] } };
        return payload.result;
      };
      try {
        const attempt = await call("pressmake_verify", { action: "play_session", sessionAction: "open" });
        expect(attempt.isError).toBe(true);
        const update = await call("pressmake_tuning", { patch: { lampCount: refining ? 8 : 4 } });
        expect(update.isError, update.content[0]?.text).toBeFalsy();
        if (!refining && target === "study") {
          const outputPath = callbacks!.authorStudy!.outputPath;
          const generated = await call("pressmake_asset", {
            action: "generate_image", prompt: "Street lamps during the turn", outputPath, waitSeconds: 0,
          });
          expect(generated.isError, generated.content[0]?.text).toBeFalsy();
          expect(JSON.parse(generated.content[0]!.text!)).toMatchObject({ outcome: "pending", workspaceFileWritten: false });
          complete!();
          await expect(ops.readBytes(outputPath)).rejects.toThrow();
        }
        const checked = await call("pressmake_verify", { action: "playtest_candidate" });
        expect(checked.isError, checked.content[0]?.text).toBeFalsy();
        expect(checked.content.some(item => item.type === "image")).toBe(true);
        const summary = JSON.parse(checked.content[0]!.text!);
        expect(summary.promotable).toBe(true);
        if (target === "creator" || target === "study") {
          const comparison = summary.reviewContext.shotComparison;
          expect(comparison.targets[0]).toMatchObject({
            number: 1, sha256Hex: sha256Hex(reference), views: ["Capture 2"],
            source: target === "creator" ? "creator" : "generated-study",
          });
          expect(comparison.captures.slice(0, 2).map((c: { shot: { viewport: string }; tick: number }) => [c.shot.viewport, c.tick]))
            .toEqual([["desktop", 20], ["mobile", 20]]);
          const bytes = checked.content.filter(c => c.type === "image").map(c => Buffer.from(c.data!, "base64"));
          expect(bytes.slice(0, summary.attachedScreenshots).map(sha256Hex))
            .toEqual(comparison.captures.map((c: { sha256Hex: string }) => c.sha256Hex));
          expect(bytes.slice(summary.attachedScreenshots)).toEqual(!refining && target === "study" ? [reference] : []);
          expect(checked.content[0]!.text).not.toContain(reference.toString("base64"));
        }
        screenshots.push(summary.artifactDigestHex);
        if (!refining) {
          const db = new DatabaseSync(path.join(dir, ".pressmake", "ledger.sqlite"), { readOnly: true });
          try {
            expect(db.prepare("SELECT digest FROM playable_checkpoints WHERE attempt_id=?").get(req.attemptId)?.digest)
              .toBe(summary.artifactDigestHex);
            expect(db.prepare("SELECT preview_rev, published_rev FROM projects").get()).toMatchObject({
              preview_rev: null, published_rev: null,
            });
          } finally { db.close(); }
        }
      } finally { await bridge.close(); }
      return { ...makeSettledRunResult("codex-cli", modelId), attemptId: req.attemptId };
    });
    let reviews = 0;
    const host = new StudioHost({
      blenderExecutor: null, maxVisualRefinementRounds: 1, mediaJobsDbPath: journal.dbPath,
      mediaProviderFactory: ({ projectId }) => ({
        providerAccountId: "media-default", modelName: "auto-image",
        provider: {
          kind: "byok-http", displayName: "Offline", id: "media-router", guaranteesIdempotencyKeyDedup: false,
          async isAvailable() { return true; },
          async generateImage() { throw new Error("Unexpected second submission"); },
          async fetchJobArtifact({ idempotencyKey }) {
            expect(journal.getJobByOperationId(projectId!, "image", idempotencyKey!)?.status).toBe("completed");
            return { bytes: reference, mediaType: "image/png" };
          },
        },
      }),
      codingSessionFactory: ({ project, workspaceDir, playtestCandidate, onStageReceipt, turnToken }) => ({
        adapterKind: "mock", async cancel() {}, async awaitSettled() {}, async restore() {},
        async exportSnapshot() { return makeSettledRunResult("codex-cli", modelId).snapshot; },
        run: (request, onEvent) => runDesktopStagedAgentTurn(runtime, media,
          { project, workspaceDir, request, toolSurface: "unified", ...(turnToken ? { turnToken } : {}) },
          { stage: request.stageRouting!.stage, ...(onStageReceipt ? { onStageReceipt } : {}) }, onEvent ?? (() => {}),
          request.signal ?? new AbortController().signal, async ({ action }) => ({ ok: false, action }), async opts => {
            const { qualityAssessment, ...result } = await playtestCandidate!(opts);
            return { ...result, ...(qualityAssessment ? { qualityAssessment } : {}) };
          }),
      }),
      visualCriticAdapter: {
        modelId: "blind-critic", requiresDualViewport: true,
        async evaluateBlindFrames(packet) {
          expect(packet.frames).toHaveLength(8);
          expect(packet.frames.some(f => f.bytes.equals(reference))).toBe(false);
          expect(new Set(packet.frames.filter(f => f.phase === "action").map(f => f.viewport)))
            .toEqual(new Set(["desktop", "mobile"]));
          const passed = ++reviews === 2;
          const score = passed ? 94 : 30;
          return {
            dimensionScores: ["composition_spatial_depth", "geometry_proportion", "lighting_pbr_reflections",
              "atmosphere_color_cohesion", "motion_camera_craft", "gameplay_readability"]
              .map(dimension => ({ dimension, score, rationale: "Road and lamp details" })),
            overallScore: score, minCriticalScore: score, confidence: 0.95,
            defects: passed ? [] : [{ defectId: "street", severity: "blocker", dimension: "geometry_proportion",
              frameIds: ["Frame 1"], observedProblem: "Missing street lamps", regionHint: "Road",
              targetSlotOrModule: "street-lamps", reproducibleCheck: "Look at the street" }],
            observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({
              sourceId: id, quote: text, kind: "visual", status: "seen",
              frames: ["Frame 1"], observation: "Road contours and foreground contrast",
            })),
            unmetUserRequirements: passed ? [] : ["Street lamps"],
            decision: passed ? "visual_passed" : "needs_targeted_refinement",
          };
        },
        async compareBlindPairwise(packet) {
          expect([...packet.leftFrames, ...packet.rightFrames].some(f => f.bytes.equals(reference))).toBe(false);
          const left = packet.presentedOrder[0] === "B";
          return { winner: left ? "left" : "right", scoreDelta: left ? -12 : 12, rationale: "Better lighting" };
        },
      },
      playtest: {
        suiteVersion: PLAYTEST_SUITE_VERSION,
        async run(p) {
          const digest = p.artifact.artifactDigestHex;
          await mkdir(path.join(p.evidenceOutputDir, "frames"), { recursive: true });
          const manifests = await Promise.all(p.profile.viewports.map(async vp => ({
            schemaVersion: 2, artifactDigestHex: digest, seed: p.seed, backend: "webgpu", exposure: 1, qualityTier: "high",
            viewport: { id: vp.id, width: vp.width, height: vp.height, dpr: 1 },
            frames: await Promise.all(["clean_frame", "hud_frame", "hud_frame", "burst_frame"].map(async (kind, i) => {
              const id = vp.id + "-" + i;
              const file = path.join(p.evidenceOutputDir, "frames", id + ".png");
              const image = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(
                Number.parseInt(digest.slice(0, 2), 16) + i + (vp.id === "desktop" ? 10 : 0)) });
              await writeFile(file, image);
              const cameraLabel = ["gameplay-action", "hud-playing", "hud-action", "gameplay-before-input"][i]!;
              const tick = [20, 1, 21, 5][i]!;
              return { id, kind, cameraLabel, tick, timestampMs: tick * 16,
                relPath: path.relative(p.evidenceBaseDir!, file).split(path.sep).join("/"), sha256Hex: sha256Hex(image) };
            })),
          })));
          const frames = manifests.map(m => path.join(p.evidenceBaseDir!, m.frames[0]!.relPath));
          return PlaytestEvidenceSchema.parse({
            evidenceId: crypto.randomUUID(), artifactDigestHex: digest, seed: p.seed, startSceneId: p.startSceneId,
            testSuiteVersion: PLAYTEST_SUITE_VERSION, gameplayMode: p.profile.gameplayMode ?? "action",
            verificationLevel: "gameplay_verified", verificationTrack: "full_gate", promotable: true, hookDetected: true,
            playabilityStatus: "verified", visualGateMode: "visual-review-v2", visualDeliveryStatus: "pending_visual_review",
            experienceProbe: p.profile.experienceProbe, visualReviewEvidence: manifests[0], visualReviewManifests: manifests,
            environments: p.profile.viewports.map(vp => ({ browserName: "chromium", browserVersion: "136",
              gpuBackend: "angle-metal", renderMode: "hardware", webgl2Available: true, viewportId: vp.id,
              viewportWidth: vp.width, viewportHeight: vp.height, frameTiming: { source: "webgpu-submit",
                firstSceneFrameMs: 410, frameCount: 180, steadyIntervals: 170, over50ms: 0,
                steadyP50Ms: 16.7, steadyP95Ms: 16.7, steadyP99Ms: 16.8 } })),
            assertions: p.profile.viewports.flatMap((vp, i) =>
              [...new Set([...p.profile.mandatoryAssertions, "representative_action_replayed"])].map(id =>
                ({ id, name: id, viewportId: vp.id, passed: true, mandatory: true, screenshotPath: frames[i] }))),
            contactSheetPaths: frames, consoleErrors: [], waivedConsoleErrors: [], pageErrors: [],
            durationMs: 20, createdAt: new Date().toISOString(),
          });
        },
      },
    });
    try {
      const opened = await host.createProject({ targetDir: dir, name: "Rally", engineId: "three-3d",
        skeletonId: "blank", autoBootstrapV1: false });
      const ids = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
      const first = await host.submitAgentTurn({ ...ids, expectedRevision: 0, expectedCasVersion: 0, prompt, turnToken: "study-turn",
        ...(target === "creator" || target === "invalid" ? { userAttachments: [{ id: "creator", name: "mobile-scene.png",
          mediaType: "image/png" as const, dataUrl: target === "creator" ? dataUrl : "data:image/png;base64,YmFk" }] } : {}),
      });
      expect(first.committed, first.errorMessage).toBe(true);
      expect(first.revision?.revision).toBe(1);
      await host.awaitCreationReview();
      const receipt = (await loadCreationJobReceipt(dir))!;
      expect(receipt.stageReceipts?.map(r => [r.stage, r.status]), JSON.stringify(receipt.stageReceipts)).toEqual([
        ["bootstrap-playable", "completed"], ["visual-critic", "completed"], ["targeted-refinement", "completed"],
      ]);
      expect(privateHandoff).toBe(true);
      expect(submitted).toBe(target === "study" ? 1 : 0);
      expect(JSON.stringify(receipt)).not.toContain(reference.toString("base64"));
      expect(prompts).toEqual(["bootstrap-playable", "targeted-refinement"]);
      // Snapshot the merged request at provider dispatch, including the live host's
      // bootstrap, skills, stage-routing and unified tool layers.
      const payload = initialRequest!.payload;
      const policy = firstPlayablePolicy(receipt.depthMode!, true, prompt);
      expect(initialRequest).toMatchObject({ runId: receipt.stageReceipts![0]!.runId, effort: "xhigh" });
      expect(initialRequest!.runId).toBeTruthy();
      const count = (text: string) => payload.split(text).length - 1;
      expect({
        goal: count(policy.goal), verification: count(policy.verification),
        finish: count(policy.finish), original: count(prompt), tools: count("Registered Press Make Unified Tools"),
        check: count('pressmake_verify (action: "playtest_candidate")'),
      }).toEqual({ check: 1, finish: 1, goal: 1, original: 1, tools: 1, verification: 1 });
      expect(payload).not.toMatch(/one subject|one nearby|one focal subject|Compose the existing modules|Camera Shots|actions =|Stop once|3–5 个/);
      expect(receipt.activeDraftRevision).toBe(2);
      for (const revision of [1, 2]) {
        const { evidence } = await host.getRevisionEvidence({ ...ids, revision });
        expect(evidence).toMatchObject({ promotable: true, verificationLevel: "gameplay_verified",
          artifactDigestHex: screenshots[revision - 1] });
        const stage = receipt.stageReceipts!.find(r => r.stage === prompts[revision - 1])!;
        expect(stage).toMatchObject({ artifactDigestHex: evidence.artifactDigestHex, actualProviderId: "codex-cli",
          attemptActions: ["pressmake_update_tuning_config", ...(revision === 1 && target === "study" ? ["pressmake_generate_image"] : []),
            "pressmake_playtest_candidate"],
          attemptFailures: ["pressmake_play_session"] });
        expect(stage.unmetNote).toBeUndefined();
      }
      expect(JSON.parse(await readFile(path.join(dir, "src/config.json"), "utf8")).values.lampCount).toBe(8);
    } finally { await host.close(); runtime.getOrOpenMediaJobJournal().close(); }
  });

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
      expect(observed).toEqual(["xhigh", "xhigh", "xhigh"]);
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
      attemptActions: ["pressmake_playtest_candidate"],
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
    await using host = makeMockHost({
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

    // Gemini remains the preferred visual critic when both models support vision.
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
        modelId: "deepseek-reasoner",
      },
    });
    await using host = makeMockHost({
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
    await using host = makeMockHost({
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
    await using host = makeMockHost({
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
    await using host = makeMockHost({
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

it("reconciles one delayed Voxa model across staging, notification drain, restart, conflict and cancellation", async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-model-handoff-"));
  tempDirs.push(rootDir);
  const firstDir = path.join(rootDir, "v1");
  const nextDir = path.join(rootDir, "private");
  await Promise.all([firstDir, nextDir].map(dir => mkdir(dir)));
  const projectId = makeProject().projectId;
  const policy = creatorMediaPolicy("Use Voxa3D. No external images.");
  const scope = modelScope("creation-a", policy, 0, 0, false)!;
  const next = { ...scope, revision: 1, casVersion: 1 };
  const settings = AiSettingsSchema.parse({ activeEngine: "codex-cli", codex: { enabled: true, modelId: "gpt-6.3-astra" } });
  const open = () => makeMockHost({ rootDir, settings, secrets: { voxa3d: "local-test-secret", openai: "local-image-secret" } });
  let host = open();
  let submissions = 0;
  let ready!: () => void;
  const gate = new Promise<void>(resolve => { ready = resolve; });
  const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url) === "https://cdn.voxa3d.ai/model.glb") return new Response(new Uint8Array(glb));
    expect(String(url)).toBe("https://voxa3d.ai/mcp");
    const rpc = JSON.parse(String(init?.body));
    const wrap = (data: unknown) => Response.json({ jsonrpc: "2.0", id: rpc.id,
      result: { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data } });
    if (rpc.params.name === "text_to_3d") {
      submissions++;
      return wrap({ id: "voxa_late", status: "PENDING" });
    }
    expect(rpc.params.name).toBe("get_task");
    await gate;
    return wrap({ id: "voxa_late", status: "SUCCEEDED", mode: "textured", progress: 100,
      model_urls: { glb: "https://cdn.voxa3d.ai/model.glb" } });
  });
  const executor = () => new DesktopMediaExecutor({ ...host, artifactCacheRoot: () => path.join(rootDir, "media-artifacts"), fetchImpl });
  let media = executor();
  const plan = stageModelPlan(scope, "assets/main.glb");
  const filename = path.join(nextDir, plan.outputPath);
  const absent = async () => expect(readFile(path.join(firstDir, plan.outputPath))).rejects.toMatchObject({ code: "ENOENT" });
  let summary = "";
  vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(async (req, _emit, callbacks) => {
    const ctx = { mode: "execute" as const, toolSurface: "unified" as const, workspaceDir: req.workspaceDir,
      ops: createRestrictedWorkspaceOps(req.workspaceDir), callbacks: callbacks!, mediaPolicy: policy };
    if (req.baseRevision === 0) {
      for (let i = 0; i < 2; i++) {
        const receipt = await executeUnifiedHostTool(ctx, "pressmake_asset", {
          action: "generate_3d_model", providerId: "voxa3d", operationId: "ignore-" + i, prompt: "Wooden crate",
          outputPath: "assets/main.glb", waitSeconds: 0,
        });
        expect(receipt.details, receipt.text).toMatchObject({ ...plan, outcome: "pending", workspaceFileWritten: false });
      }
    } else {
      summary = req.systemPrompt;
      const bad = await executeUnifiedHostTool(ctx, "pressmake_asset", { action: "resume_media", kind: "model3d",
        operationId: plan.operationId, outputPath: "assets/main.glb" });
      expect(bad.ok).toBe(false);
    }
    return makeSettledRunResult("codex-cli", "gpt-6.3-astra");
  });
  const run = async (refining: boolean) => {
    const params = makeTurnRequest(refining ? nextDir : firstDir);
    const stage = refining ? "targeted-refinement" : "bootstrap-playable";
    params.project.mediaPolicy = policy;
    params.request.mediaPolicy = policy;
    params.request.baseRevision = refining ? 1 : 0;
    params.request.baseSourceRev = "f".repeat(64);
    params.request.command.expectedCasVersion = params.request.baseRevision;
    params.request.stageRouting = { stage, mediaScope: refining ? next : scope, jobId: scope.creationJobId,
      ...(refining ? { isolatedRefinement: true } : {}) };
    return runDesktopStagedAgentTurn(host, media, params, { stage }, () => {}, new AbortController().signal,
      async () => { throw new Error("unexpected session"); }, async () => { throw new Error("unexpected playtest"); });
  };
  try {
    const first = await run(false);
    expect(first.stageReceipt?.modelHandoff?.operationId).toBe(plan.operationId);
    const original = host.getOrOpenMediaJobJournal();
    expect(original.stageModel("foreign", scope)).toBeNull();
    original.advanceStageModel(projectId, scope, next);
    expect(() => original.stageModel(projectId, scope)).toThrow(/Expired/);
    ready();
    await vi.waitFor(() => expect(original.stageModel(projectId, next)?.job.status).toBe("completed"), { timeout: 10_000 });
    expect(submissions).toBe(1);
    host.backgroundMediaJobs.drainNotices({ projectId });
    await absent(); // no Phase 2 yet
    await host.backgroundMediaJobs.disposeAll();
    original.close();
    host = open();
    media = executor();
    const calls = fetchImpl.mock.calls.length;
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, "preserve");
    await run(true);
    expect(summary).toContain("destination_modified_conflict");
    expect(await readFile(filename, "utf8")).toBe("preserve");
    await rm(filename);
    await run(true);
    const journal = host.getOrOpenMediaJobJournal();
    const grant = journal.stageModel(projectId, next)!;
    expect(grant.intakeHash).toBe(sha256Hex(await readFile(filename)));
    expect(summary).toContain(grant.intakeHash!);
    expect(summary).not.toContain("local-test-secret");
    expect(fetchImpl.mock.calls.length).toBe(calls);
    await absent();
    journal.cancelStageModel(projectId, scope.creationJobId);
    expect(() => journal.stageModel(projectId, next)).toThrow(/cancelled/);
    expect(submissions).toBe(1);
  } finally {
    ready();
    await host.backgroundMediaJobs.disposeAll();
    host.getOrOpenMediaJobJournal().close();
  }
}, 30_000);

it("rejects changed author bindings and reports the reason without a workspace path", () => {
  const previous = { revision: 1, identity: "same", isolation: "same", workspace: "same", tools: "same" };
  expect(checkSessionBinding(previous, previous)).toBe("continued");
  expect(checkSessionBinding(undefined, previous)).toBe("missing_identity");
  for (const [key, reason] of Object.entries({ revision: "revision_changed", identity: "provider_changed",
    workspace: "workspace_changed", isolation: "isolation_changed", tools: "tools_changed" })) {
    expect(checkSessionBinding(previous, { ...previous, [key]: "changed" })).toBe(reason);
  }
});

it("reserves a paid slot once across restart, replay, different inputs and late cancellation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vx-paid-slot-"));
  tempDirs.push(root);
  const db = path.join(root, "jobs.sqlite");
  let journal = new MediaJobJournal(db);
  const projectId = "paid-project";
  const policy = creatorMediaPolicy("Use Voxa3D. No external images.");
  const scope = modelScope("paid-create", policy, 0, 0, false)!;
  const slot = "assets/a.glb";
  const plan = stageModelPlan(scope, slot, { projectId, intentVersion: 1 });
  const glb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const ac = new AbortController();
  let submissions = 0;
  const binding: PaidModelSlot = {
    authorization: { projectId, kind: "model3d", creationJobId: scope.creationJobId, slot, intentVersion: 1,
      providerId: "voxa3d", providerAccountId: "pinned", model: "textured", policyDigest: scope.policyDigest,
      outputPath: plan.outputPath, reserveMicros: 1000000, budgetMicros: 1000000 },
    config: { protocol: "voxa-3d-mcp", providerId: "voxa3d", apiKey: "test-only",
      fetchImpl: async (url, init) => {
        if (String(url).endsWith(".glb")) return new Response(new Uint8Array(glb));
        const rpc = JSON.parse(String(init?.body));
        const creating = rpc.params.name === "text_to_3d";
        if (creating) submissions++;
        const data = creating ? { id: "item", status: "PENDING" } :
          { id: "item", status: "SUCCEEDED", mode: "textured", progress: 100, model_urls: { glb: "https://cdn.voxa3d.ai/item.glb" } };
        return Response.json({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(data) }],
          structuredContent: data } });
      } },
    current: () => !ac.signal.aborted,
    async persistArtifact({ bytes }) { const file = path.join(root, "item.glb"); await writeFile(file, bytes); return file; },
    readPersistedArtifact: () => readFile(path.join(root, "item.glb")),
  };
  const args = { operationId: plan.operationId, prompt: "Create an original object", collectionOptions: {
    stageModel: { ...scope, slot, source: "external-model3d" as const }, outputPath: plan.outputPath, expectedOutputBaseHash: null,
  } };
  try {
    const result = await dispatchPaidModel(journal, binding, scope, ac.signal, args);
    expect(result.outcome, JSON.stringify(result.outcome === "completed" ? "" : result)).toBe("completed");
    journal.close();
    journal = new MediaJobJournal(db);
    for (let n = 0; n < 2; n++) {
      expect((await dispatchPaidModel(journal, binding, scope, ac.signal)).outcome).toBe("completed");
    }
    await expect(dispatchPaidModel(journal, binding, scope, ac.signal, { ...args, prompt: "changed" })).rejects.toThrow();
    await expect(dispatchPaidModel(journal, binding, { ...scope, casVersion: 3 }, ac.signal)).rejects.toThrow();
    ac.abort();
    await expect(dispatchPaidModel(journal, binding, scope, ac.signal)).rejects.toThrow();
    expect(submissions).toBe(1);
    expect(journal.listJobs()).toHaveLength(1);
  } finally { journal.close(); }
});

it.each([true, false])("defers tentative paid work, including stale grants (legacy grant %s)", async legacy => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-ambiguous-"));
  tempDirs.push(rootDir);
  const settings = AiSettingsSchema.parse({ activeEngine: "codex-cli", codex: { enabled: true, modelId: "gpt-6.3-astra" } });
  const host = makeMockHost({ rootDir, settings, secrets: { voxa3d: "local-test-secret" } });
  const params = makeTurnRequest(rootDir);
  const prompt = "Maybe use external models. Consider using downloads.";
  // Reconstruct the old persisted grant independently of today's parser.
  const policy = legacy ? creatorMediaPolicy("", { approvedRules: [
    { source: "model3d", origin: "creator", effect: "allow", evidence: "Maybe use external models" },
    { source: "downloads", origin: "creator", effect: "allow", evidence: "Consider using downloads" },
  ] }) : creatorMediaPolicy(prompt);
  if (!legacy && "prompt" in params.request.command) params.request.command.prompt = prompt;
  const scope = modelScope("pending", policy, 0, 0, false);
  expect(Boolean(scope)).toBe(legacy);
  params.request.baseRevision = 0;
  params.request.mediaPolicy = policy;
  params.request.stageRouting = { stage: "bootstrap-playable", jobId: "pending", ...(scope ? { mediaScope: scope } : {}) };
  vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(async (request, _emit, callbacks) => {
    expect(request.blockedMediaKinds).toContain("model3d");
    expect(request.stageRouting?.mediaScope).toBeUndefined();
    expect(request.mediaPolicy?.rules).toContainEqual(expect.objectContaining({ source: "downloads", effect: "deny" }));
    expect(request.mediaPolicy?.rules.some(rule => rule.effect === "allow")).toBe(false);
    expect(callbacks?.generateModel3d).toBeUndefined();
    expect(callbacks?.stageModelScope).toBeUndefined();
    expect(request.systemPrompt).not.toContain("authorized media grant");
    return makeSettledRunResult("codex-cli", "gpt-6.3-astra");
  });
  try {
    const result = await runDesktopStagedAgentTurn(host, makeMockMediaExecutor(), params,
      { stage: "bootstrap-playable" }, () => {}, new AbortController().signal);
    expect(result.settled, result.errorMessage).toBe(true);
  } finally { host.getOrOpenMediaJobJournal().close(); }
});

it.each([
  ["chord", true, 1], ["chord", false, undefined], ["capture", true, undefined], ["wait", true, undefined],
] as const)("counts delivered play input for %s (success=%s) independently of frames", async (type, ok, count) => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-input-"));
  tempDirs.push(rootDir);
  await using host = makeMockHost({ rootDir, secrets: {}, settings: AiSettingsSchema.parse({
    activeEngine: "codex-cli", codex: { enabled: true, modelId: "chosen" },
  }) });
  vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(async (_request, _emit, callbacks) => {
    await callbacks!.playSession!({ action: "open" });
    await callbacks!.playSession!({ action: type === "capture" ? "capture" : "act", sessionId: "view" });
    return makeSettledRunResult("codex-cli", "chosen");
  });
  const result = await runDesktopStagedAgentTurn(host, makeMockMediaExecutor(), makeTurnRequest(rootDir),
    { stage: "bootstrap-playable" }, () => {}, new AbortController().signal, async ({ action }) => ({
      ok: true, action, sessionId: "view", screenshotDataUrls: ["frame"], snapshot: { tick: action === "open" ? 0 : 1 },
      // A capture may carry a replayed step from the preceding interaction.
      actionResults: action === "open" ? [] : [{ type: action === "capture" ? "chord" : type, ok, index: 0 }],
    }));
  const counts = result.stageReceipt?.timing?.counts;
  expect(counts?.firstBrowserFrame).toBe(2);
  expect(counts?.inputDelivered).toBe(count);
  expect(counts?.stateChanged).toBe(count);
});

it.each(["available", "missing key", "creator denial", "built-in"])("binds audio intent to callable author tools (%s)", async state => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), "pm-audio-tools-"));
  tempDirs.push(rootDir);
  await using host = makeMockHost({ rootDir, settings: AiSettingsSchema.parse({
    activeEngine: "codex-cli", codex: { enabled: true, modelId: "chosen" },
    ...(state === "built-in" ? {} : { providers: { elevenlabs: { enabled: true } }, mediaDefaults: {
      sfx: { providerId: "elevenlabs", modelId: "eleven_text_to_sound_v3" },
      music: { providerId: "elevenlabs", modelId: "music_v2_5" },
    } }),
  }), secrets: state === "missing key" || state === "built-in" ? {} : { elevenlabs: "mock-secret-value" } });
  const params = makeTurnRequest(rootDir);
  if (state === "creator denial") params.request.blockedMediaKinds = ["music"];
  const run = vi.spyOn(CodexCodingSession.prototype, "run").mockResolvedValue(makeSettledRunResult("codex-cli", "chosen"));
  await runDesktopAgentTurn(host, makeMockMediaExecutor(), params, () => {}, new AbortController().signal);
  const callbacks = run.mock.calls[0]![2] as { audioProviders: Record<string, unknown>; generateSfx?: unknown; generateMusic?: unknown };
  const intentState = state === "missing key" ? "unavailable" : state === "built-in" ? "built-in" : "usable";
  expect(callbacks.audioProviders.sfx).toMatchObject({ intentState });
  if (state === "creator denial") expect(callbacks.audioProviders.music).toBeUndefined();
  else expect(callbacks.audioProviders.music).toMatchObject({ intentState });
  expect(Boolean(callbacks.generateSfx)).toBe(state !== "missing key");
  expect(Boolean(callbacks.generateMusic)).toBe(state !== "missing key" && state !== "creator denial");
  expect(JSON.stringify(callbacks.audioProviders)).not.toContain("mock-secret-value");
});
