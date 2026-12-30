import { chmod, mkdir, mkdtemp, lstat, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  AcpCodingSession, CodexCodingSession, PiCodingSession, executeUnifiedHostTool, type UnifiedHostToolCallbacks,
} from "@pressmake/agent";
import { PlaytestSessionManager } from "@pressmake/playtest";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { createRestrictedWorkspaceOps, decodePngRgba } from "@pressmake/core";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Local3dModelError, ExternalCliSnapshotSchema, PLAYTEST_SUITE_VERSION, PlaytestEvidenceSchema, ReviewUnavailable } from "@pressmake/protocol";
import {
  CasVerificationEvidenceStore,
  makeInitialEmptySessionSnapshot,
  StudioHost,
  VERIFICATION_SUITE_REL_PATH,
  type SharedBrowserVerificationTransport,
  type StudioProjectSnapshot,
} from "@pressmake/studio-host";
import { LocalCasStore } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { utilityProcess } from "electron";
import { expect, it, onTestFinished, vi } from "vitest";
import { attachStudioHost } from "../worker/studio-worker.js";
import type { MainToWorkerRpcRequest, VisualReviewRequest } from "../shared/ipc-contract.js";
import { DesktopAiRuntime, type MainAgentTurnRequest } from "./ai-runtime.js";
import { LOCAL_3D_LAST_FAILURE_FILENAME } from "./diagnostics.js";
import { StudioWorkerBridge, resolveExternalStagingBaseDir } from "./worker-bridge.js";

const fixture = vi.hoisted(() => ({
  root: "",
  attach: undefined as typeof attachStudioHost | undefined,
  exit: undefined as (() => void) | undefined,
}));

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class Port extends EventEmitter {
    peer?: Port;
    postMessage(message: unknown) {
      queueMicrotask(() => this.peer?.emit("message", { data: structuredClone(message) }));
    }
    start() {}
    close() { this.removeAllListeners(); }
  }
  class Channel {
    port1 = new Port();
    port2 = new Port();
    constructor() {
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  }
  class Process extends EventEmitter {
    pid = process.pid;
    postMessage(
      input: {
        externalStagingBaseDir?: string;
        hasNativePlaySessions?: boolean;
        mediaJobsDbPath?: string;
        sharedVerification?: {
          driverKind: "browser_electron" | "browser_playwright";
          driverVersion: string;
        };
      },
      [port]: [Port],
    ) {
      fixture.attach!(
        port,
        undefined,
        undefined,
        undefined,
        input.externalStagingBaseDir,
        undefined,
        undefined,
        input.hasNativePlaySessions,
        input.sharedVerification,
        input.mediaJobsDbPath,
      );
    }
    kill() { this.emit("exit", 0); }
  }
  return {
    app: { getPath: () => fixture.root, getVersion: () => "0.2.0" },
    utilityProcess: { fork: () => {
      const child = new Process();
      fixture.exit = () => child.emit("exit", 1);
      return child;
    } },
    MessageChannelMain: Channel,
  };
});

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function makeFoxSlotPng(color: readonly [number, number, number, number]): Buffer {
  const width = 192;
  const height = 128;
  const rgba = Buffer.alloc(width * height * 4, Buffer.from(color));
  return encodePngRgba({ width, height, rgba });
}

it("ends local progress with the same identity and next sequence when the worker exits unexpectedly", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-workshop-exit-"));
  const progress = { projectId: "p", sessionId: "s", jobId: crypto.randomUUID(), candidateId: crypto.randomUUID(),
    sequence: 2, stage: "authoring_script" };
  fixture.attach = port => {
    port.postMessage({ type: "worker_ready", pid: process.pid });
    port.postMessage({ type: "local_3d_progress", progress });
  };
  const bridge = new StudioWorkerBridge({ workerEntryPath: "fixture", engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("unexpected"); } } });
  const listener = vi.fn();
  bridge.onLocal3dProgress(listener);
  try {
    await bridge.start();
    expect(listener).toHaveBeenCalledWith(progress);
    fixture.exit!();
    expect(listener).toHaveBeenLastCalledWith(expect.objectContaining({
      ...progress,
      sequence: 3,
      stage: "failed",
      errorCode: "LOCAL_3D_CONNECTION_LOST",
      failureDetail: expect.objectContaining({
        diagnosticId: expect.stringMatching(/^l3d_[a-f0-9]{8}$/),
        stage: "model_generation",
        reasonCode: "LOCAL_3D_CONNECTION_LOST",
      }),
    }));
    expect(bridge.hasActiveCreationWork()).toBe(false);
    await bridge.flushLocal3dDiagnostics();
    const persisted = JSON.parse(await readFile(path.join(fixture.root, LOCAL_3D_LAST_FAILURE_FILENAME), "utf8"));
    expect(persisted).toMatchObject({
      schemaVersion: 1,
      appVersion: "0.2.0",
      errorCode: "LOCAL_3D_CONNECTION_LOST",
      stage: "model_generation",
      reasonCode: "LOCAL_3D_CONNECTION_LOST",
    });
  } finally {
    fixture.attach = attachStudioHost;
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("forwards failureDetail intact and persists local-3d-last-failure.json atomically (0600, <=4KiB) without failing on write errors", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-workshop-diag-"));
  const jobId = crypto.randomUUID();
  const candidateId = crypto.randomUUID();
  const failureDetail = {
    diagnosticId: "l3d_deadbeef",
    stage: "blender_exec" as const,
    reasonCode: "BLENDER_EXIT_NONZERO" as const,
    ruleId: "deprecated_use_auto_smooth" as const,
    receiptStatus: "failed" as const,
    exceptionType: "AttributeError" as const,
    lineNumber: 4,
    exitCode: 1,
    attempt: 2,
    category: "vehicle" as const,
    blenderVersion: "5.3.0",
    elapsedMs: 1193,
    remainingBudgetMs: 898807,
    stageDurationsMs: { capability: 20, model_generation: 500, blender_exec: 673 },
    resourceCounts: { modelCalls: 2, repairRounds: 1, outputFiles: 0, totalBytes: 0 },
  };
  const failedProgress = {
    projectId: "proj-diag",
    sessionId: "sess-diag",
    jobId,
    candidateId,
    sequence: 4,
    stage: "failed" as const,
    errorCode: "BLENDER_SCRIPT_REPAIR_EXHAUSTED",
    failureDetail,
  };
  let workerPort: { postMessage: (msg: unknown) => void } | undefined;
  fixture.attach = port => {
    workerPort = port;
    port.on("message", ({ data }) => {
      const req = data as MainToWorkerRpcRequest;
      if (req.type === "rpc_request") {
        port.postMessage({ type: "rpc_response", id: req.id, ok: true, result: {} });
      }
    });
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
    port.postMessage({ type: "local_3d_progress", progress: failedProgress });
  };
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture",
    engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("unexpected"); } },
  });
  const received: unknown[] = [];
  bridge.onLocal3dProgress(ev => received.push(ev));
  try {
    await bridge.start();
    await vi.waitFor(() => expect(received).toHaveLength(1));
    expect(received[0]).toEqual(failedProgress);
    await bridge.flushLocal3dDiagnostics();
    const receiptPath = path.join(fixture.root, LOCAL_3D_LAST_FAILURE_FILENAME);
    const st = await lstat(receiptPath);
    expect(st.isFile()).toBe(true);
    expect(st.size).toBeLessThanOrEqual(4096);
    if (process.platform !== "win32") {
      expect(st.mode & 0o777).toBe(0o600);
    }
    const saved = JSON.parse(await readFile(receiptPath, "utf8"));
    expect(saved).toMatchObject({
      schemaVersion: 1,
      diagnosticId: "l3d_deadbeef",
      appVersion: "0.2.0",
      blenderVersion: "5.3.0",
      category: "vehicle",
      errorCode: "BLENDER_SCRIPT_REPAIR_EXHAUSTED",
      stage: "blender_exec",
      reasonCode: "BLENDER_EXIT_NONZERO",
      ruleId: "deprecated_use_auto_smooth",
      receiptStatus: "failed",
      exceptionType: "AttributeError",
      lineNumber: 4,
      exitCode: 1,
      attempt: 2,
    });

    // Replace receipt with a symlink -> write MUST refuse symlink escape and NEVER alter business event delivery!
    await rm(receiptPath, { force: true });
    const outsideTarget = path.join(fixture.root, "outside.txt");
    await writeFile(outsideTarget, "untouched", "utf8");
    await symlink(outsideTarget, receiptPath);
    const secondFailed = {
      ...failedProgress,
      jobId: crypto.randomUUID(),
      candidateId: crypto.randomUUID(),
      sequence: 1,
      errorCode: "MISSING_UV",
      failureDetail: {
        diagnosticId: "l3d_12345678",
        stage: "pbr_bake" as const,
        reasonCode: "MISSING_UV" as const,
        ruleId: "missing_uv" as const,
      },
    };
    workerPort!.postMessage({ type: "local_3d_progress", progress: secondFailed });
    await vi.waitFor(() => expect(received).toHaveLength(2));
    expect(received[1]).toEqual(secondFailed);
    await bridge.flushLocal3dDiagnostics();
    expect(await readFile(outsideTarget, "utf8")).toBe("untouched");
    if (process.platform !== "win32") {
      await chmod(fixture.root, 0o700).catch(() => {});
    }
  } finally {
    fixture.attach = attachStudioHost;
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("propagates a typed provider failure across both utility port directions, backfill and disk", async t => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-model-port-"));
  fixture.attach = attachStudioHost;
  const fields = { modelSubreason: "process_exited", modelProvider: "codex-cli", modelId: "gpt-6.3-astra",
    reasoningEffort: "xhigh", exitCode: 134, outputBytes: 370 } as const;
  const runtime = {
    releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}),
    probeLocal3dModel: async () => ({ activeModelLabel: fields.modelId, supportsInlineImages: false, modelDataLocality: "remote" }),
    async runAgentTurn() {
      const failure = new Local3dModelError(fields);
      failure.message = "private /Users/test prompt";
      throw failure;
    },
  } as unknown as DesktopAiRuntime;
  const bridge = new StudioWorkerBridge({ workerEntryPath: "fixture", engineOptions: {}, aiRuntime: runtime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("unexpected"); } } });
  const progress: import("@pressmake/protocol").Local3dProgress[] = [];
  bridge.onLocal3dProgress(ev => progress.push(ev));
  try {
    await bridge.start();
    const created = await bridge.call<StudioProjectSnapshot>("createProject", { name: "Isolated", engineId: "three-3d",
      targetDir: path.join(fixture.root, "project"), skeletonId: "reedlight-post", autoBootstrapV1: false });
    const identity = { projectId: created.project.projectId, sessionId: created.projectSessionId };
    const caps = await bridge.call<import("@pressmake/protocol").Local3dCapabilities>("getLocal3dCapabilities", identity);
    if (!caps.eligible) return t.skip();
    const { candidateId } = await bridge.call<import("@pressmake/protocol").StartLocal3dResult>("startLocal3d",
      { ...identity, idempotencyKey: "port", category: "prop", prompt: "private" });
    await vi.waitFor(() => expect(progress.at(-1)?.stage).toBe("failed"), { timeout: 5000 });
    const snapshot = await bridge.call<import("@pressmake/protocol").Local3dCandidate>("readLocal3d", { ...identity, candidateId });
    expect(snapshot.failureDetail).toEqual(progress.at(-1)?.failureDetail);
    expect(snapshot.failureDetail).toMatchObject({ ...fields, stage: "model_generation", reasonCode: "LOCAL_3D_MODEL_FAILED" });
    await bridge.flushLocal3dDiagnostics();
    const raw = await readFile(path.join(fixture.root, LOCAL_3D_LAST_FAILURE_FILENAME), "utf8");
    expect(raw).not.toMatch(/private|\/Users|prompt/);
    expect(JSON.parse(raw)).toMatchObject({ ...fields, diagnosticId: snapshot.failureDetail!.diagnosticId,
      errorCode: "LOCAL_3D_MODEL_FAILED" });
  } finally { await bridge.stop(); await rm(fixture.root, { recursive: true, force: true }); }
}, 60_000);

it("isolates local workshop cancellation from a concurrent main session across the actual utility port", async t => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-local-worker-"));
  fixture.attach = attachStudioHost;
  const signals = new Map<string, AbortSignal>();
  const progress: string[] = [];
  const release = vi.fn();
  let drained = false;
  const runtime = {
    releaseTurnPin: release, disposeAll: vi.fn(async () => {}),
    probeLocal3dModel: async () => ({ activeModelLabel: "test", supportsInlineImages: false, modelDataLocality: "remote" }),
    async runAgentTurn(params: MainAgentTurnRequest, emit: unknown, signal: AbortSignal) {
      signals.set(params.turnToken!, signal);
      if (params.purpose) {
        expect(params.request.mode).toBe("text");
        expect(params.initialSnapshot).toBeUndefined();
        try { await untilAborted(signal); }
        finally { await new Promise(resolve => setTimeout(resolve, 25)); drained = true; }
      }
      return untilAborted(signal);
    },
  } as unknown as DesktopAiRuntime;
  const bridge = new StudioWorkerBridge({ workerEntryPath: "fixture", engineOptions: {}, aiRuntime: runtime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("unexpected"); } } });
  bridge.onLocal3dProgress(ev => progress.push(ev.stage));
  try {
    await bridge.start();
    const created = await bridge.call<StudioProjectSnapshot>("createProject", { name: "Isolated", engineId: "three-3d",
      targetDir: path.join(fixture.root, "project"), skeletonId: "reedlight-post", autoBootstrapV1: false });
    const identity = { projectId: created.project.projectId, sessionId: created.projectSessionId };
    const caps = await bridge.call<import("@pressmake/protocol").Local3dCapabilities>("getLocal3dCapabilities", identity);
    if (!caps.eligible) return t.skip();
    const plan = bridge.call("submitPlanTurn", { projectId: identity.projectId, projectSessionId: identity.sessionId,
      prompt: "continue", expectedRevision: 0, expectedCasVersion: 0, turnToken: "main" }).catch(error => error);
    await vi.waitFor(() => expect(signals.has("main")).toBe(true), { timeout: 5000 });
    const result = await bridge.call<import("@pressmake/protocol").StartLocal3dResult>("startLocal3d",
      { ...identity, idempotencyKey: "first", category: "prop", prompt: "model" });
    await vi.waitFor(() => expect(signals.has(result.jobId)).toBe(true), { timeout: 5000 });
    expect(bridge.hasActiveCreationWork()).toBe(true);
    await bridge.call("cancelLocal3d", { ...identity, jobId: result.jobId });
    expect(drained).toBe(true);
    expect(progress.at(-1)).toBe("cancelled");
    expect(signals.get("main")!.aborted).toBe(false);
    expect(release).toHaveBeenCalledWith(result.jobId);
    await bridge.call("cancelActiveTurn", { projectId: identity.projectId, projectSessionId: identity.sessionId, turnToken: "main" });
    await plan;
    expect(bridge.hasActiveCreationWork()).toBe(false);
  } finally { await bridge.stop(); await rm(fixture.root, { recursive: true, force: true }); }
}, 60_000);

it("cancels the Worker build by candidate run ID and binds concurrent planning RPCs to their own token", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-cancel-"));
  fixture.attach = attachStudioHost;
  const runs = new Map<string, AbortSignal>();
  let finishSecondPlan!: () => void;
  const holdSecondPlan = new Promise<void>((resolve) => { finishSecondPlan = resolve; });
  const playtest = vi.fn<PlaytestExecutor["run"]>(async () => { throw new Error("Unexpected Playtest"); });
  const runtime = {
    releaseTurnPin: vi.fn(),
    disposeAll: vi.fn(async () => {}),
    runAgentTurn: async (
      params: MainAgentTurnRequest, _emit: unknown, signal: AbortSignal,
      _playSession?: UnifiedHostToolCallbacks["playSession"],
      playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
    ) => {
      expect(playtestCandidate).toBeUndefined();
      runs.set(params.turnToken!, signal);
      if (params.request.userPrompt === "first plan") await untilAborted(signal);
      else await holdSecondPlan;
      signal.throwIfAborted();
      return {
        attemptId: params.request.attemptId, disposition: "settled", settled: true, cancelled: false,
        finalText: "Finished", provider: "mock", modelId: "mock", inputTokens: 0, outputTokens: 0,
        costUsd: 0, snapshot: makeInitialEmptySessionSnapshot(),
      };
    },
  } as unknown as DesktopAiRuntime;
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {}, aiRuntime: runtime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtest },
  });
  const orphan = path.join(fixture.root, "candidate-staging", "run-old");
  let buildSignal: AbortSignal | undefined;
  const build = vi.spyOn(Phaser2DEngineAdapter.prototype, "build");
  try {
    await mkdir(orphan, { recursive: true });
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(orphan, old, old);
    await bridge.start();
    await expect(lstat(orphan)).rejects.toMatchObject({ code: "ENOENT" });
    const workspaceDir = path.join(fixture.root, "project");
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: workspaceDir, name: "Worker fixture", engineId: "phaser-2d", autoBootstrapV1: false,
    });
    build.mockImplementationOnce(async (_work, _out, limits) => {
      buildSignal = limits.signal;
      return untilAborted(limits.signal!);
    });
    const candidateAbort = new AbortController();
    const candidate = bridge.call("playtestCandidateWorkspace", {
      candidateWorkspaceDir: workspaceDir, turnToken: "candidate",
    }, 60_000, candidateAbort.signal);
    const cancelled = candidate.catch(error => error);
    await vi.waitFor(() => expect(buildSignal).toBeDefined(), { timeout: 30_000 });
    candidateAbort.abort();
    expect(await cancelled).toMatchObject({ name: "AbortError" });
    expect(buildSignal?.aborted).toBe(true);
    expect(playtest).not.toHaveBeenCalled();

    let playtestSignal: AbortSignal | undefined;
    playtest.mockImplementationOnce(async (params) => {
      playtestSignal = params.signal;
      return untilAborted(params.signal!);
    });
    const playingAbort = new AbortController();
    const playing = bridge.call("playtestCandidateWorkspace", {
      candidateWorkspaceDir: workspaceDir, turnToken: "candidate-playing",
    }, 60_000, playingAbort.signal);
    const stoppedPlaytest = playing.catch(error => error);
    await vi.waitFor(() => expect(playtestSignal).toBeDefined(), { timeout: 30_000 });
    playingAbort.abort();
    expect(await stoppedPlaytest).toMatchObject({ name: "AbortError" });
    expect(playtestSignal?.aborted).toBe(true);

    const reuse = {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId,
      expectedRevision: 0, expectedCasVersion: 0,
    };
    const first = bridge.call("submitPlanTurn", { ...reuse, prompt: "first plan", turnToken: "plan-one" }, 10_000);
    const firstRejected = first.catch(error => error);
    const second = bridge.call("submitPlanTurn", { ...reuse, prompt: "second plan", turnToken: "plan-two" }, 10_000);
    await vi.waitFor(() => expect([...runs.keys()].sort()).toEqual(["plan-one", "plan-two"]), { timeout: 5_000 });
    const stop = await bridge.call("cancelActiveTurn", {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId, turnToken: "plan-one",
    });
    expect(stop).toMatchObject({ outcome: "cancelled" });
    expect(await firstRejected).toMatchObject({ name: "AbortError" });
    expect(runs.get("plan-one")?.aborted).toBe(true);
    expect(runs.get("plan-two")?.aborted).toBe(false);
    finishSecondPlan();
    await expect(second).resolves.toMatchObject({ ok: true, baseRevision: 0 });
  } finally {
    finishSecondPlan();
    build.mockRestore();
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
}, 120_000);

it("routes an editing agent's play session through the worker using its staging workspace", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-play-session-"));
  fixture.attach = attachStudioHost;
  const handle = vi.spyOn(StudioHost.prototype, "handlePlaySessionAction").mockResolvedValue({
    ok: true, action: "open", sessionId: "ps-worker",
  });
  const run = vi.fn(async (
    params: MainAgentTurnRequest, _emit: unknown, _signal: AbortSignal, playSession?: UnifiedHostToolCallbacks["playSession"],
  ) => {
    expect(playSession).toBeTypeOf("function");
    const result = await playSession!({ action: "open", candidateWorkspaceDir: "/outside-the-staging-workspace" });
    expect(result).toMatchObject({ ok: true, sessionId: "ps-worker" });
    expect(handle.mock.calls[0]?.[0].candidateWorkspaceDir).toBe(params.request.workspaceDir);
    expect(handle.mock.calls[0]?.[1]?.sessionIds).toBeInstanceOf(Set);
    throw new Error("stop after exercising play session");
  });
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    aiRuntime: { releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}), runAgentTurn: run } as unknown as DesktopAiRuntime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected Playtest"); } },
  });
  try {
    await bridge.start();
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: path.join(fixture.root, "project"), name: "Session fixture", engineId: "phaser-2d", autoBootstrapV1: false,
    });
    await expect(bridge.call("submitAgentTurn", {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId,
      expectedRevision: 0, expectedCasVersion: 0, prompt: "Test interaction",
    })).resolves.toMatchObject({ committed: false, errorMessage: "stop after exercising play session" });
    expect(run).toHaveBeenCalledOnce();
    expect(handle).toHaveBeenCalledOnce();
  } finally {
    handle.mockRestore();
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("reuses the desktop agent's full candidate playtest when committing the same artifact", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-verify-reuse-"));
  fixture.attach = attachStudioHost;
  const playtest = vi.fn<PlaytestExecutor["run"]>(async (params) => {
    await mkdir(params.evidenceOutputDir, { recursive: true });
    const tracePath = path.join(params.evidenceOutputDir, "trace.json");
    await writeFile(tracePath, "{}");
    const relative = (file: string) => path.relative(params.evidenceBaseDir!, file).split(path.sep).join("/");
    const frame = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([30, 170, 240, 255]) });
    const frames = await Promise.all(params.profile.viewports.map(async ({ id }) => {
      const file = path.join(params.evidenceOutputDir, `${id}-frame.png`);
      await writeFile(file, frame);
      return relative(file);
    }));
    return PlaytestEvidenceSchema.parse({
      evidenceId: "ev-desktop-fixture",
      artifactDigestHex: params.artifact.artifactDigestHex,
      testSuiteVersion: PLAYTEST_SUITE_VERSION,
      seed: params.seed,
      startSceneId: params.startSceneId,
      gameplayMode: params.profile.gameplayMode ?? "action",
      hookDetected: true,
      verificationLevel: "gameplay_verified",
      promotable: true,
      environments: params.profile.viewports.map((vp) => ({
        browserName: "chromium",
        browserVersion: "136.0.0.0",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: vp.id,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      })),
      assertions: params.profile.viewports.flatMap((vp, index) => params.profile.mandatoryAssertions.map((id) => ({
        id, viewportId: vp.id, name: id, mandatory: true, passed: true, screenshotPath: frames[index]!,
      }))),
      contactSheetPaths: frames,
      tracePath: relative(tracePath),
      consoleErrors: [],
      pageErrors: [],
      durationMs: 25,
      createdAt: new Date().toISOString(),
    });
  });
  const run = vi.fn(async (
    params: MainAgentTurnRequest, _emit: unknown, _signal: AbortSignal,
    _playSession?: UnifiedHostToolCallbacks["playSession"],
    playtestCandidate?: UnifiedHostToolCallbacks["playtestCandidate"],
  ) => {
    const evidence = await playtestCandidate?.({
      candidateWorkspaceDir: path.join(fixture.root, "nonexistent"),
      viewports: ["desktop", "mobile"],
    });
    expect(evidence?.promotable, evidence?.gateReasons?.join("\n") || evidence?.summary).toBe(true);
    return {
      attemptId: params.request.attemptId, disposition: "settled", settled: true, cancelled: false,
      finalText: "Verified", provider: "mock", modelId: "mock", inputTokens: 0, outputTokens: 0,
      costUsd: 0, snapshot: makeInitialEmptySessionSnapshot(),
    };
  });
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    aiRuntime: { releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}), runAgentTurn: run } as unknown as DesktopAiRuntime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtest },
  });
  try {
    await bridge.start();
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: path.join(fixture.root, "project"), name: "Desktop evidence", engineId: "phaser-2d",
      skeletonId: "pixel-dash", autoBootstrapV1: false,
    });
    const result = await bridge.call<{ committed: boolean; errorMessage?: string; reusedCandidatePlaytest?: boolean }>("submitAgentTurn", {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId,
      expectedRevision: 0, expectedCasVersion: 0, prompt: "Verify the game and save the first version",
    });
    expect(result.committed, result.errorMessage).toBe(true);
    expect(result.reusedCandidatePlaytest).toBe(true);
    expect(run).toHaveBeenCalledOnce();
    expect(playtest).toHaveBeenCalledOnce();
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it.each([
  { method: "generateTitlePoster", payload: {} },
  { method: "submitManualFileEdit", payload: {} },
  { method: "processWorkspaceImage", payload: {} },
  { method: "convertBlendToGlb", payload: {} },
  { method: "useAssetFromLibrary", payload: {} },
  { method: "synthesizeProceduralAudio", payload: { adoptIntoProject: true } },
  { method: "generateProcedural3DProp", payload: { adoptIntoProject: true } },
] as const)("cancels a timed-out $method using its own turn token", async ({ method, payload }) => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-write-timeout-"));
  const received: MainToWorkerRpcRequest[] = [];
  fixture.attach = (port) => {
    port.on("message", ({ data }) => {
      const req = data as MainToWorkerRpcRequest;
      if (req.type !== "rpc_request") return;
      received.push(req);
      if (req.method !== method) {
        port.postMessage({ type: "rpc_response", id: req.id, ok: true, result: {} });
      }
    });
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
  };
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected Playtest"); } },
  });
  try {
    await bridge.start();
    await expect(bridge.call(method, { ...payload, turnToken: "explicit-token" }, 25)).rejects.toThrow(/timed out/);
    await expect(bridge.call(method, payload, 25)).rejects.toThrow(/timed out/);
    expect(received.map((req) => req.method)).toEqual([
      method, "cancelActiveTurn", method, "cancelActiveTurn",
    ]);
    expect(received[0]?.params).toEqual({ ...payload, turnToken: "explicit-token" });
    expect(received[1]?.params).toEqual({ turnToken: "explicit-token" });
    expect(received[2]?.params).toEqual({ ...payload, turnToken: received[2]?.id });
    expect(received[3]?.params).toEqual({ turnToken: received[2]?.id });
    if (method === "synthesizeProceduralAudio" || method === "generateProcedural3DProp") {
      await expect(bridge.call(method, { adoptIntoProject: false, turnToken: "unrelated-write-token" }, 25))
        .rejects.toThrow(/timed out/);
      expect(received.slice(4).map((req) => req.method)).toEqual([method]);
    }
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it.each(["processWorkspaceImage", "synthesizeProceduralAudio"] as const)(
  "stops the real Worker build on a $method timeout before any promotion",
  async (method) => {
    fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-workshop-timeout-"));
    fixture.attach = attachStudioHost;
    const playtest = vi.fn<PlaytestExecutor["run"]>(async () => { throw new Error("Unexpected Playtest"); });
    const bridge = new StudioWorkerBridge({
      workerEntryPath: "fixture", engineOptions: {}, playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtest },
    });
    const build = vi.spyOn(Phaser2DEngineAdapter.prototype, "build");
    try {
      await bridge.start();
      const workspaceDir = path.join(fixture.root, "project");
      const project = await bridge.call<StudioProjectSnapshot>("createProject", {
        targetDir: workspaceDir, name: "Workshop timeout", skeletonId: "pixel-dash", autoBootstrapV1: false,
      });
      let reportBuild!: (signal: AbortSignal) => void;
      const building = new Promise<AbortSignal>((resolve) => { reportBuild = resolve; });
      build.mockImplementationOnce(async (_work, _out, limits) => {
        reportBuild(limits.signal!);
        return untilAborted(limits.signal!);
      });
      const op = method === "processWorkspaceImage"
        ? { op: "trim", inputPath: "assets/hero-fox.png", outputPath: "assets/new.png" }
        : { adoptIntoProject: true, preset: "coin", outputPath: "assets/new.wav" };
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const call = bridge.call(method, {
        ...op, projectId: project.project.projectId, projectSessionId: project.projectSessionId,
        expectedRevision: 0, expectedCasVersion: project.pointers.casVersion,
      }, 300_000);
      const signal = await Promise.race([
        building,
        call.then(() => { throw new Error("Workshop RPC settled before the build started"); }),
      ]);
      const rejected = expect(call).rejects.toThrow(/timed out/);
      await vi.advanceTimersByTimeAsync(300_000);
      await rejected;
      vi.useRealTimers();
      expect(signal.aborted).toBe(true);
      await vi.waitFor(async () => {
        const latest = await bridge.call<StudioProjectSnapshot>("getProjectState");
        expect(latest.activeTurn).toBeNull();
        expect(latest.pointers).toMatchObject({ previewRev: null, casVersion: project.pointers.casVersion });
      });
      expect(playtest).not.toHaveBeenCalled();
      await expect(lstat(path.join(workspaceDir, op.outputPath))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.useRealTimers();
      build.mockRestore();
      await bridge.stop();
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);

it("M5: bridges run_tts_gen, LAN preview RPCs, and chat session reset/compact between Worker and Main", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-m5-"));
  fixture.attach = attachStudioHost;
  const generateTts = vi.fn(async (params: { text: string; voice?: string }, _signal: AbortSignal) => {
    const buf = Buffer.alloc(44 + 480);
    buf.write("RIFF", 0, "ascii");
    buf.writeUInt32LE(36 + 480, 4);
    buf.write("WAVE", 8, "ascii");
    buf.write("fmt ", 12, "ascii");
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(24_000, 24);
    buf.writeUInt32LE(48_000, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write("data", 36, "ascii");
    buf.writeUInt32LE(480, 40);
    return {
      bytesBase64: buf.toString("base64"),
      mediaType: "audio/wav" as const,
      sampleRate: 24_000,
      durationSec: 0.01,
      provider: "gemini-tts",
      model: "gemini-3.1-flash-tts-preview",
      voice: params.voice ?? "Sadaltager",
      costUsd: 0.001,
    };
  });
  const runtime = {
    releaseTurnPin: vi.fn(),
    disposeAll: vi.fn(async () => {}),
    generateTts,
    generateImage: vi.fn(async (params: {
      prompt: string;
      aspectRatio?: string;
      transparentBackground?: boolean;
    }) => {
      void params;
      throw new Error("expected-image-call-observed");
    }),
  } as unknown as DesktopAiRuntime;
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture",
    engineOptions: {},
    aiRuntime: runtime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected Playtest"); } },
  });
  try {
    await bridge.start();
    const workspaceDir = path.join(fixture.root, "proj");
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: workspaceDir,
      name: "M5 Bridge",
      engineId: "phaser-2d",
      autoBootstrapV1: false,
    });
    const ids = {
      projectId: project.project.projectId,
      projectSessionId: project.projectSessionId,
    };

    const ttsRes = await bridge.call<{ tts: { voice: string; mediaType: string } }>("generateTtsAsset", {
      ...ids,
      text: "Bridge voice test",
      providerId: "openai",
      model: "gpt-4o-mini-tts",
      voice: "coral",
      stylePrompt: "Calm narrator",
      adoptIntoProject: false,
    });
    expect(ttsRes.tts).toMatchObject({ voice: "coral", mediaType: "audio/wav" });
    expect(generateTts).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Bridge voice test",
        providerId: "openai",
        model: "gpt-4o-mini-tts",
        voice: "coral",
        stylePrompt: "Calm narrator",
      }),
      expect.any(AbortSignal),
    );

    const lan = await bridge.call<{ active: boolean; qrSvg: string; port: number }>("startLanPreview", ids);
    expect(lan.active).toBe(true);
    expect(lan.qrSvg).toContain("<svg");
    expect(await bridge.call("getLanPreviewStatus")).toMatchObject({ active: true, port: lan.port });
    expect(await bridge.call("stopLanPreview")).toEqual({ ok: true });
    expect(await bridge.call("getLanPreviewStatus")).toBeNull();

    expect(await bridge.call("resetChatSession", ids)).toEqual({ ok: true });
    expect(await bridge.call("compactChatSession", ids)).toMatchObject({ ok: true });
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("Wave B: forwards fastSmoke across Worker<->Main playtest bridge and handles engine plugins, share summary, onboarding, and full ship verification RPCs", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-waveb-"));
  fixture.attach = attachStudioHost;
  const recordedFastSmoke: Array<boolean | undefined> = [];
  const generateImage = vi.fn<DesktopAiRuntime["generateImage"]>(async () => { throw new Error("Image response timed out"); });
  const png = makeFoxSlotPng([255, 120, 22, 255]);
  const recoverWorkerImage = vi.fn(async () => ({
    outcome: "completed", mediaType: "image/png", bytesBase64: png.toString("base64"),
    provider: "original-provider", model: "original-model", costUsd: 0.01,
  }));
  const playtest = vi.fn<PlaytestExecutor["run"]>(async (params) => {
    recordedFastSmoke.push(params.fastSmoke);
    const framesDir = path.join(params.evidenceOutputDir, "frames");
    await mkdir(framesDir, { recursive: true });
    const { writeFile } = await import("node:fs/promises");
    const tracePath = path.join(params.evidenceOutputDir, "trace.json");
    await writeFile(tracePath, "{}", "utf8");
    const vp0 = params.profile.viewports[0]!;
    const frames: string[] = [];
    const environments = [];
    const assertions = [];
    const vps = params.fastSmoke ? [vp0] : params.profile.viewports;
    for (const vp of vps) {
      const framePath = path.join(framesDir, params.fastSmoke ? `01-${vp.id}-smoke.png` : `01-${vp.id}-action.png`);
      await writeFile(framePath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      frames.push(framePath);
      environments.push({
        browserName: "chromium", browserVersion: "130", gpuBackend: "canvas2d", renderMode: "software" as const,
        webgl2Available: true, viewportId: vp.id, viewportWidth: vp.width, viewportHeight: vp.height,
      });
      const ids = params.fastSmoke ? ["boot_no_errors", "canvas_renders_non_blank"] : params.profile.mandatoryAssertions;
      for (const id of ids) {
        assertions.push({ id, viewportId: vp.id, name: id, mandatory: true, passed: true, screenshotPath: framePath });
      }
    }
    return {
      evidenceId: `ev-${recordedFastSmoke.length}`,
      artifactDigestHex: params.artifact.artifactDigestHex,
      testSuiteVersion: PLAYTEST_SUITE_VERSION,
      seed: params.seed,
      startSceneId: params.startSceneId,
      gameplayMode: params.profile.gameplayMode ?? "action",
      hookDetected: true,
      smokePromotionAuthorized: Boolean(params.fastSmoke),
      verificationLevel: params.fastSmoke ? "boot_smoke_only" : "gameplay_verified",
      verificationTrack: params.fastSmoke ? "fast_tweak" : "full_gate",
      needsFullShipCheck: Boolean(params.fastSmoke),
      promotable: true,
      environments,
      assertions,
      contactSheetPaths: frames,
      tracePath,
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 20,
      createdAt: new Date().toISOString(),
    };
  });
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture",
    engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtest },
    aiRuntime: { generateImage, recoverWorkerImage, releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}) } as unknown as DesktopAiRuntime,
  });
  try {
    await bridge.start();
    expect(await bridge.call("getEnginePlugins")).toMatchObject({ enabledPlugins: [] });
    expect(await bridge.call("setEnginePluginEnabled", { pluginId: "godot-4", enabled: true }))
      .toMatchObject({ enabledPlugins: ["godot-4"] });
    expect(await bridge.call("getOnboardingCapabilities")).toMatchObject({
      optionalPlugins: { godotEnabled: true },
      threeDAssetPipeline: { ready: true, needsSetup: false },
    });

    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: path.join(fixture.root, "project"),
      name: "Wave B Bridge",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    const ids = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
    await bridge.call("ensureV1Bootstrapped", ids);
    expect(recordedFastSmoke.at(-1)).toBe(false);

    const share = await bridge.call("getShareSummary", {
      ...ids,
      configuredDeployProviders: ["cloudflare-pages"],
    });
    expect(share).toMatchObject({
      revision: 1,
      readiness: { readyForInstantShare: true, recommendsFullShipCheck: false, status: "gameplay_verified" },
      options: { configuredProviders: ["cloudflare-pages"], oneClickCloudReady: true },
    });

    const ship = await bridge.call("runFullShipVerification", { ...ids, skipIfAlreadyVerified: true });
    expect(ship).toMatchObject({ ok: true, revision: 1, alreadyFullVerified: true, needsFullShipCheck: false });

    const afterBootstrap = await bridge.call<StudioProjectSnapshot>("getProjectState");
    const request = {
      ...ids, slotId: "hero-fox", expectedRevision: 1, expectedCasVersion: afterBootstrap.syncState!.casVersion,
      prompt: "an orange sailboat", previewOnly: true, idempotencyKey: "recover-workshop-image",
    };
    await expect(bridge.call("generateAndAdoptAsset", request)).rejects.toThrow(/timed out/);
    const preview = await bridge.call<{ candidateId: string; previewDataUrl: string }>("generateAndAdoptAsset", request);
    expect(preview).toMatchObject({
      previewDataUrl: `data:image/png;base64,${png.toString("base64")}`,
    });
    expect(generateImage).toHaveBeenCalledOnce();
    expect(recoverWorkerImage).toHaveBeenCalledWith(ids.projectId, request.idempotencyKey, expect.any(AbortSignal), { caller: "workbench" });
    generateImage.mockResolvedValueOnce({
      bytesBase64: png.toString("base64"), mediaType: "image/png", provider: "mock", model: "mock", costUsd: 0,
    });
    await expect(bridge.call("generateTitlePoster", {
      ...ids, expectedRevision: 1, expectedCasVersion: request.expectedCasVersion, turnToken: "poster",
    })).resolves.toMatchObject({ dataUrl: "data:image/png;base64," + png.toString("base64") });
    expect(generateImage).toHaveBeenLastCalledWith(expect.objectContaining({
      projectId: ids.projectId, caller: "workbench", aspectRatio: "16:9", transparentBackground: false,
    }), expect.any(AbortSignal));
    expect((await bridge.call<StudioProjectSnapshot>("getProjectState")).pointers).toEqual(afterBootstrap.pointers);

    const originalSlot = afterBootstrap.assetsManifest?.slots.find((slot) => slot.slotId === "hero-fox");
    expect(originalSlot).toBeDefined();
    await expect(bridge.call("generateAndAdoptAsset", {
      ...ids, slotId: request.slotId, expectedRevision: 1, expectedCasVersion: request.expectedCasVersion,
      previewCandidateId: preview.candidateId,
    })).resolves.toMatchObject({
      committed: true,
      sessionAdoption: { result: { status: "accepted" }, contentHash: sha256Hex(png), snapshot: { canUndo: true } },
    });
    await expect(bridge.call("undoEditCommand", ids)).resolves.toMatchObject({ result: { status: "accepted" } });
    await expect(bridge.call("createCreatorCheckpoint", { ...ids, promoteToRevision: true }))
      .resolves.toMatchObject({ ok: true, committedRevision: 3 });
    const undone = await bridge.call<StudioProjectSnapshot>("getProjectState");
    expect(undone.assetsManifest?.slots.find((slot) => slot.slotId === "hero-fox")).toEqual(originalSlot);
    expect(sha256Hex(await readFile(path.join(undone.workspaceDir, originalSlot!.adoptedPath))))
      .toBe(originalSlot!.adoptedHash);
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("redirects desktop candidate-staging outside OS user-config folders blocked by CLI sandboxes", async () => {
  await expect(
    resolveExternalStagingBaseDir("/Users/alice/Library/Application Support/Press Make", {
      platform: "darwin",
      homeDir: "/Users/alice",
      tmpDir: "/private/var/folders/ab/cd/T",
    }),
  ).resolves.toBe("/private/var/folders/ab/cd/T/pressmake-staging");

  await expect(
    resolveExternalStagingBaseDir("/Users/alice/Library/Application Support/Press Make", {
      platform: "darwin",
      homeDir: "/Users/alice",
      tmpDir: "/tmp",
    }),
  ).resolves.toBe("/Users/alice/.pressmake-runtime/candidate-staging");

  await expect(
    resolveExternalStagingBaseDir("/var/folders/ab/cd/T/pressmake-test-123", {
      platform: "darwin",
      homeDir: "/Users/alice",
      tmpDir: "/private/var/folders/ab/cd/T",
    }),
  ).resolves.toBe("/var/folders/ab/cd/T/pressmake-test-123/candidate-staging");

  await expect(
    resolveExternalStagingBaseDir("C:\\Users\\alice\\AppData\\Roaming\\Press Make", {
      platform: "win32",
      homeDir: "C:\\Users\\alice",
      env: {
        APPDATA: "C:\\Users\\alice\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local",
      },
    }),
  ).resolves.toBe("C:\\Users\\alice\\AppData\\Local\\PressMake\\candidate-staging");

  await expect(
    resolveExternalStagingBaseDir("/home/alice/.config/Press Make", {
      platform: "linux",
      homeDir: "/home/alice",
      env: {},
    }),
  ).resolves.toBe("/home/alice/.cache/pressmake/candidate-staging");
});

it("wires Electron shared verification transport and CreatorSession verified asset adoption end-to-end through StudioWorkerBridge and studio-worker", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-worker-phase3-e2e-"));
  fixture.attach = attachStudioHost;
  const projectDir = path.join(fixture.root, "desktop-e2e-project");

  const playtestRun: PlaytestExecutor["run"] = async (params) => {
    const frameDir = path.join(params.evidenceOutputDir, "frames");
    await mkdir(frameDir, { recursive: true });
    const png = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(180) });
    const frameFor = (id: string) => path.join(frameDir, `${id}.png`);
    await Promise.all(params.profile.viewports.map((vp) => writeFile(frameFor(vp.id), png)));
    return PlaytestEvidenceSchema.parse({
      evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
      artifactDigestHex: params.artifact.artifactDigestHex,
      testSuiteVersion: PLAYTEST_SUITE_VERSION,
      seed: params.seed,
      startSceneId: params.startSceneId,
      gameplayMode: params.profile.gameplayMode ?? "action",
      hookDetected: true,
      smokePromotionAuthorized: false,
      verificationLevel: "gameplay_verified",
      promotable: true,
      environments: params.profile.viewports.map((vp) => ({
        browserName: "chromium",
        browserVersion: "136.0.0.0",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: vp.id,
        viewportWidth: vp.width,
        viewportHeight: vp.height,
      })),
      assertions: params.profile.viewports.flatMap((vp) =>
        params.profile.mandatoryAssertions.map((id) => ({
          id,
          viewportId: vp.id,
          name: id,
          mandatory: true,
          passed: true,
          screenshotPath: frameFor(vp.id),
        })),
      ),
      contactSheetPaths: params.profile.viewports.map((vp) => frameFor(vp.id)),
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      durationMs: 12,
      createdAt: new Date().toISOString(),
    });
  };

  const resolveEnvSpy = vi.fn(async () => ({
    driverKind: "browser_electron" as const,
    os: process.platform,
    browserVersion: "electron-35/chromium-134",
    deviceClass: "desktop_viewport_emulation" as const,
    viewport: "desktop_and_mobile" as const,
    renderMode: "unknown" as const,
    gpuRenderer: "electron-osr;worker-e2e",
    inputMode: "keyboard_mouse_and_touch" as const,
    isRealTargetDevice: false,
  }));
  const runMilestonesSpy = vi.fn(async (req: Parameters<SharedBrowserVerificationTransport["runMilestones"]>[0]) =>
    req.milestones
      .filter((m) => m.applicable)
      .map((m) => ({
        driverKind: "browser_electron" as const,
        milestone: m.milestone,
        tick: m.actionTrace.totalTicks,
        elapsedSec: m.actionTrace.totalTicks / 60,
        metrics: { mobileViewportVerified: true, score: 42, viewportsVerified: 2 },
        events: [],
        mobileObservation: {
          driverKind: "browser_electron" as const,
          milestone: m.milestone,
          tick: m.actionTrace.totalTicks,
          elapsedSec: m.actionTrace.totalTicks / 60,
          metrics: { mobileViewportVerified: true, score: 42 },
          events: [],
        },
      })),
  );

  const sharedVerificationTransport: SharedBrowserVerificationTransport = {
    driverKind: "browser_electron",
    driverVersion: "electron-shared-verification@1.0.0",
    resolveEnvironmentProfile: resolveEnvSpy,
    runMilestones: runMilestonesSpy,
  };

  const bridge = new StudioWorkerBridge({
    workerEntryPath: "unused-in-mock",
    engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, run: playtestRun },
    sharedVerificationTransport,
  });

  try {
    await bridge.start();
    const created = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: projectDir,
      name: "Worker Phase3 E2E",
      engineId: "phaser-2d",
      skeletonId: "pixel-dash",
      autoBootstrapV1: false,
    });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };

    const v1 = await bridge.call<{ committed: boolean }>("ensureV1Bootstrapped", ids);
    expect(v1.committed).toBe(true);

    const snapAfterV1 = await bridge.call<StudioProjectSnapshot>("getProjectState");
    const v2Suite = await bridge.call<{ committed: boolean; errorMessage?: string }>("submitManualFileEdit", {
      ...ids,
      expectedRevision: 1,
      expectedCasVersion: snapAfterV1.pointers.casVersion,
      summary: "Declare shared verification suite",
      edits: [
        {
          path: VERIFICATION_SUITE_REL_PATH,
          content: JSON.stringify(
            {
              schemaVersion: 1,
              requirementVersion: "req-worker-e2e",
              suite: {
                schemaVersion: 1,
                suiteId: "worker-shared-suite",
                suiteVersion: "1.0.0",
                projectId: ids.projectId,
                milestones: [
                  {
                    milestone: "first_impression",
                    label: "Dual viewport ready",
                    applicable: true,
                    entityIds: [],
                    requirementIds: ["REQ-BOOT"],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 8, events: [] },
                    assertions: [
                      {
                        assertionId: "dual_vp",
                        milestone: "first_impression",
                        label: "Mobile viewport verified",
                        requirementId: "REQ-BOOT",
                        metricPath: "metrics.mobileViewportVerified",
                        operator: "eq",
                        expected: true,
                        severity: "hard_defect",
                      },
                    ],
                  },
                  {
                    milestone: "core_action",
                    label: "Core action",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                  {
                    milestone: "intentional_error",
                    label: "Intentional error",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                  {
                    milestone: "success",
                    label: "Success",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                  {
                    milestone: "failure_recovery",
                    label: "Failure recovery",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                  {
                    milestone: "restart_continue",
                    label: "Restart continue",
                    applicable: false,
                    notApplicableReason: "Boot-only worker fixture",
                    entityIds: [],
                    requirementIds: [],
                    actionTrace: { schemaVersion: 1, seed: 42, fixedDt: 1 / 60, totalTicks: 1, events: [] },
                    assertions: [],
                  },
                ],
              },
            },
            null,
            2,
          ),
        },
      ],
    });
    expect(v2Suite.committed, v2Suite.errorMessage).toBe(true);

    // 1. runFullShipVerification routes through StudioWorkerBridge -> sharedVerificationTransport (browser_electron)
    const ship = await bridge.call<{ ok: boolean; promotable: boolean; revision: number }>(
      "runFullShipVerification",
      { ...ids, revision: 2 },
    );
    expect(ship).toMatchObject({ ok: true, promotable: true, revision: 2 });
    expect(resolveEnvSpy).toHaveBeenCalledTimes(1);
    expect(runMilestonesSpy).toHaveBeenCalledTimes(1);

    const evSummary = await bridge.call<{ evidence: { assertions: Array<{ id: string; passed: boolean; message?: string }> } }>(
      "getRevisionEvidence",
      { ...ids, revision: 2 },
    );
    const sharedAssertion = evSummary.evidence.assertions.find((a) => a.id === "pressmake.shared-ship-verification");
    expect(sharedAssertion?.passed).toBe(true);
    const cas = new LocalCasStore(path.join(projectDir, ".pressmake", "cas"));
    await cas.init();
    const evStore = new CasVerificationEvidenceStore({ store: cas, projectId: ids.projectId });
    const verifiedCas = await evStore.loadAndVerifyEvidence(sharedAssertion!.message!);
    expect(verifiedCas.valid).toBe(true);
    expect(verifiedCas.evidence?.driverKind).toBe("browser_electron");

    // 2. Desktop asset adoption routes through CreatorSession undo stack & matches promoteToRevision CAS sealing!
    const snapV2 = await bridge.call<StudioProjectSnapshot>("getProjectState");
    const v2BoatHash = snapV2.assetsManifest!.slots.find((s) => s.slotId === "hero-fox")!.adoptedHash;

    // Raw hash patch via dispatchEditCommand MUST still be rejected!
    const creatorBefore = await bridge.call<{
      projectSessionEpoch: number;
      documentRevision: number;
      undoCount: number;
    }>("getCreatorSessionState", ids);
    const forged = await bridge.call<{ result: { status: string; rejectionCode?: string } }>(
      "dispatchEditCommand",
      {
        ...ids,
        command: {
          operationId: "forged-asset-hash",
          projectSessionEpoch: creatorBefore.projectSessionEpoch,
          expectedDocumentRevision: creatorBefore.documentRevision,
          target: { kind: "asset_slot", slotId: "hero-fox" },
          patch: { adoptedHash: sha256Hex("forged"), adoptedPath: "assets/hero-fox.png" },
          applyPolicy: "live",
          source: "inspector",
        },
      },
    );
    expect(forged.result.status).toBe("rejected");
    expect(forged.result.rejectionCode).toBe("UNDECLARED_TARGET");

    // Local desktop upload routed via importAndAdoptLocalAsset(promoteToRevision: false) enters unified undo stack
    const crimsonBoat = makeFoxSlotPng([210, 60, 40, 255]);
    const crimsonHash = sha256Hex(crimsonBoat);
    const crimsonFile = path.join(fixture.root, "boat-crimson.png");
    await writeFile(crimsonFile, crimsonBoat);

    const stagedAdopt = await bridge.call<{
      committed: boolean;
      sessionAdoption?: {
        result: { status: string };
        contentHash: string;
        snapshot: { canUndo: boolean; undoCount: number; documentView: { assetSlots: Array<{ slotId: string; adoptedHash: string }> } };
      };
    }>("importAndAdoptLocalAsset", {
      ...ids,
      slotId: "hero-fox",
      sourceFilePath: crimsonFile,
      expectedRevision: 2,
      expectedCasVersion: snapV2.pointers.casVersion,
      promoteToRevision: false,
    });
    expect(stagedAdopt.committed).toBe(false);
    expect(stagedAdopt.sessionAdoption?.result.status).toBe("accepted");
    expect(stagedAdopt.sessionAdoption?.contentHash).toBe(crimsonHash);
    expect(stagedAdopt.sessionAdoption?.snapshot.canUndo).toBe(true);
    expect(stagedAdopt.sessionAdoption?.snapshot.undoCount).toBe(1);

    // Undo restores v2 verified boat hash; Redo restores crimson boat hash
    const undone = await bridge.call<{
      result: { status: string };
      snapshot: { undoCount: number; documentView: { assetSlots: Array<{ slotId: string; adoptedHash: string }> } };
    }>("undoEditCommand", ids);
    expect(undone.result.status).toBe("accepted");
    expect(undone.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-fox")?.adoptedHash).toBe(v2BoatHash);

    const redone = await bridge.call<{
      result: { status: string };
      snapshot: { documentView: { assetSlots: Array<{ slotId: string; adoptedHash: string }> } };
    }>("redoEditCommand", ids);
    expect(redone.result.status).toBe("accepted");
    expect(redone.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-fox")?.adoptedHash).toBe(crimsonHash);

    // promoteToRevision seals the verified crimson boat atomically into CAS revision v3
    const promoted = await bridge.call<{ ok: boolean; committedRevision: number | null }>(
      "createCreatorCheckpoint",
      { ...ids, promoteToRevision: true, label: "Promote desktop verified boat" },
    );
    expect(promoted).toMatchObject({ ok: true, committedRevision: 3 });

    // Direct desktop adoptVerifiedAssetToSession RPC also works over studio-worker
    const emeraldBoat = makeFoxSlotPng([35, 190, 95, 255]);
    const emeraldHash = sha256Hex(emeraldBoat);
    const emeraldFile = path.join(fixture.root, "boat-emerald.png");
    await writeFile(emeraldFile, emeraldBoat);
    const directAdopt = await bridge.call<{
      result: { status: string };
      contentHash: string;
      snapshot: { canUndo: boolean; undoCount: number };
    }>("adoptVerifiedAssetToSession", {
      ...ids,
      slotId: "hero-fox",
      sourceFilePath: emeraldFile,
      label: "Direct session verified adoption",
    });
    expect(directAdopt.result.status).toBe("accepted");
    expect(directAdopt.contentHash).toBe(emeraldHash);
    expect(directAdopt.snapshot.canUndo).toBe(true);
    expect(directAdopt.snapshot.undoCount).toBe(2);

    // Undo restores v3 crimson boat cleanly
    const undoneToV3 = await bridge.call<{
      result: { status: string };
      snapshot: { documentView: { assetSlots: Array<{ slotId: string; adoptedHash: string }> } };
    }>("undoEditCommand", ids);
    expect(undoneToV3.result.status).toBe("accepted");
    expect(undoneToV3.snapshot.documentView.assetSlots.find((s) => s.slotId === "hero-fox")?.adoptedHash).toBe(crimsonHash);

    // P2-1: Desktop worker injects shared `<userData>/media-jobs.sqlite` and NEVER creates a project-local ghost DB!
    await expect(lstat(path.join(projectDir, ".pressmake", "media-jobs.sqlite"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await lstat(path.join(fixture.root, "media-jobs.sqlite"))).isFile()).toBe(true);
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
}, 60_000);

it("waits for cancellation settlement and the Worker shutdown ACK before disposing Main resources", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "worker-shutdown-"));
  fixture.attach = attachStudioHost;
  let releaseAgent!: () => void;
  let releaseHost!: () => void;
  const agentGate = new Promise<void>(resolve => { releaseAgent = resolve; });
  const hostGate = new Promise<void>(resolve => { releaseHost = resolve; });
  const order: string[] = [];
  const originalClose = StudioHost.prototype.close;
  const close = vi.spyOn(StudioHost.prototype, "close").mockImplementation(async function (this: StudioHost) {
    await originalClose.call(this);
    await hostGate;
    order.push("host");
  });
  const runtime = {
    releaseTurnPin: vi.fn(),
    disposeAll: async () => { order.push("dispose"); },
    runAgentTurn: async (_params: MainAgentTurnRequest, _event: unknown, signal: AbortSignal) => {
      order.push("running");
      try {
        await untilAborted(signal);
      } finally {
        order.push("cancel");
        await agentGate;
        order.push("agent");
      }
    },
  };
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {}, aiRuntime: runtime as unknown as DesktopAiRuntime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected playtest"); } },
  });
  try {
    await bridge.start();
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: path.join(fixture.root, "project"), name: "Shutdown", engineId: "phaser-2d", autoBootstrapV1: false,
    });
    const turn = bridge.call("submitAgentTurn", {
      projectId: project.project.projectId, projectSessionId: project.projectSessionId,
      expectedRevision: 0, expectedCasVersion: 0, prompt: "Build a small platformer",
    }).catch(error => error);
    await vi.waitFor(() => expect(order).toEqual(["running"]), { timeout: 5_000 });
    const stopped = bridge.stop();
    await vi.waitFor(() => expect(order).toEqual(["running", "cancel"]));
    releaseAgent();
    await turn;
    expect(order).toEqual(["running", "cancel", "agent"]);
    releaseHost();
    await stopped;
    expect(order).toEqual(["running", "cancel", "agent", "host", "dispose"]);
  } finally {
    releaseAgent();
    releaseHost();
    await bridge.stop();
    close.mockRestore();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

const browserAuthors = ["codex-cli", "acp-cli", "pi-byok"] as const;
const reviewScenarios = ["win", "preempt", "cancel", "restart", "receipt-before-ledger", "interrupted-resume", "slow", "pause", "mismatch", "unsafe"] as const;
async function driveBackgroundReview(scenario: typeof reviewScenarios[number] | typeof browserAuthors[number]) {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-port-"));
  fixture.root = root;
  fixture.attach = attachStudioHost;
  const dir = path.join(root, "game");
  const spies: { mockRestore(): void }[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const requests: VisualReviewRequest[] = [];
  let reviewSignal: AbortSignal | undefined;
  const authors: MainAgentTurnRequest[] = [];
  const assetRoots: string[] = [];
  const privateAuthor = scenario === "codex-cli" || scenario === "acp-cli" || scenario === "pi-byok";
  const secrets = new InMemorySecretStore();
  const ai = new DesktopAiRuntime(secrets, { settingsFilePath: path.join(root, "settings.json"), blenderExecutor: null });
  let stale: UnifiedHostToolCallbacks["playtestCandidate"];
  const captures: string[] = [];
  const startedAt = performance.now();
  const mark = (phase: string) => {
    if (privateAuthor) console.info("private author", scenario, phase, Math.round(performance.now() - startedAt), "ms");
  };
  if (privateAuthor) {
    const modelId = scenario === "codex-cli" ? "gpt-6.2-sol" : "gemini-4-neon";
    const provider = scenario === "pi-byok" ? "google" : scenario === "acp-cli" ? "antigravity-cli" : "codex-cli";
    if (scenario === "pi-byok") await secrets.setSecret("google", "fake-byok-key");
    await ai.saveSettings({ activeEngine: scenario, codex: { enabled: true, modelId },
      acp: { activeAgentId: "antigravity", agents: { antigravity: { enabled: true, modelId } } },
      byok: { presetId: "google", modelId } });
    // Replace only provider inference. Real registry, worker RPC, isolated builds and
    // Chromium input/capture below. The independent seal uses the fixture observations.
    const play = async (req: MainAgentTurnRequest["request"], callbacks: UnifiedHostToolCallbacks, session: unknown) => {
      const options = (session as { options: { initialSnapshot?: MainAgentTurnRequest["initialSnapshot"] } }).options;
      // A committed checkpoint is not a private lease. No binding was issued for this fixture.
      expect(options.initialSnapshot).toBeUndefined();
      expect(req.stageRouting?.isolatedRefinement).toBe(true);
      expect(req.skills?.length).toBeGreaterThan(0);
      expect(req.userAttachments).toHaveLength(2);
      const { workspaceDir } = req;
      const store = new LocalCasStore(path.join(dir, ".pressmake/cas"));
      const before = await store.computeSourceDigest(dir);
      expect(workspaceDir).not.toBe(dir);
      expect(before).toBe(req.baseSourceRev);
      stale = callbacks.playtestCandidate;
      await expect(callbacks.playtestCandidate!({ candidateWorkspaceDir: dir })).rejects.toThrow(/Unauthorized/);
      await expect(callbacks.playSession!({ action: "open", candidateWorkspaceDir: dir })).rejects.toThrow(/Unauthorized/);
      await expect(callbacks.playSession!({ action: "capture", sessionId: "from-a-different-turn" })).resolves.toMatchObject({ ok: false });
      const ctx = { workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute" as const,
        toolSurface: "unified" as const, callbacks };
      const verify = async (action: string, options: Record<string, unknown>) => {
        const output = await executeUnifiedHostTool(ctx, "pressmake_verify", { action, ...options });
        mark(String(options.sessionAction ?? action));
        expect(output.ok, output.text).toBe(true);
        return output;
      };
      const main = path.join(workspaceDir, "src/main.ts");
      let previous: string | undefined;
      for (const red of [30, 210]) {
        // Refresh opens the replacement before retiring the previous browser.
        // Draw on input so two continuous render loops never compete on SwiftShader.
        await writeFile(main, `
          import { WebGLRenderer } from "three";
          const renderer = new WebGLRenderer({ preserveDrawingBuffer: true });
          renderer.setSize(320, 180);
          document.getElementById("three-root")!.append(renderer.domElement);
          window.addEventListener("keydown", event => {
            if (event.code !== "ArrowRight") return;
            renderer.setClearColor("rgb(${red},40,50)");
            renderer.clear();
          });
        `);
        const digest = await store.computeSourceDigest(workspaceDir);
        let sessionId: string;
        if (previous) {
          // Changed sources automatically retire the old session and capture a fresh build.
          const refreshed = await callbacks.playSession!({ action: "capture", sessionId: previous });
          expect(refreshed).toMatchObject({ ok: true, refreshedFrom: previous, candidateSourceDigest: digest });
          expect(refreshed.sessionId).toBeTruthy();
          sessionId = refreshed.sessionId!;
          expect(sessionId).not.toBe(previous);
          await expect(callbacks.playSession!({ action: "capture", sessionId: previous })).resolves.toMatchObject({ ok: false });
        } else {
          const opened = await verify("play_session", { sessionAction: "open", viewport: "desktop" });
          sessionId = String(opened.details?.sessionId);
          expect(opened.details?.candidateSourceDigest).toBe(digest);
        }
        const acted = await verify("play_session", { sessionAction: "act", sessionId,
          actions: [{ type: "key", code: "ArrowRight", holdMs: 100 }] });
        expect(acted.details?.actionResults).toMatchObject([{ ok: true }]);
        const shot = await verify("play_session", { sessionAction: "capture", sessionId, crop: { x: 4, y: 4, width: 16, height: 16 } });
        expect(shot.details?.candidateSourceDigest).toBe(digest);
        const pixels = decodePngRgba(Buffer.from(shot.images![0]!.dataUrl.split(",")[1]!, "base64"));
        expect([...pixels.rgba.slice(0, 3)]).toEqual([red, 40, 50]);
        const quick = await verify("playtest_candidate", { viewports: ["desktop"], screenshotMode: "original" });
        expect(quick.details).toMatchObject({ partial: true, promotable: false, candidateSourceDigest: digest });
        expect(quick.images?.length).toBeGreaterThan(0);
        expect(await store.computeSourceDigest(dir)).toBe(before);
        captures.push(digest);
        previous = sessionId; // The Host must also retire a session the author leaves open.
      }
      return { attemptId: req.attemptId, disposition: "settled" as const, settled: true, cancelled: false,
        finalText: "Checked live captures", inputTokens: 50, outputTokens: 12, costUsd: 0.01,
        provider, modelId, snapshot: makeInitialEmptySessionSnapshot() };
    };
    if (scenario === "codex-cli") spies.push(vi.spyOn(CodexCodingSession.prototype, "run")
      .mockImplementation(function(req, _event, callbacks) { return play(req, callbacks!, this); }));
    if (scenario === "acp-cli") spies.push(vi.spyOn(AcpCodingSession.prototype, "run")
      .mockImplementation(function(req, _event, callbacks) { return play(req, callbacks!, this); }));
    if (scenario === "pi-byok") spies.push(vi.spyOn(PiCodingSession.prototype, "run")
      .mockImplementation(function(this: PiCodingSession, req) {
        return play(req, (this as unknown as { options: { hostToolCallbacks: UnifiedHostToolCallbacks } }).options.hostToolCallbacks, this);
      }));
  }
  const images = [90, 150, 180, 230].map(shade => encodePngRgba({
    width: 2, height: 2, rgba: new Uint8Array(16).fill(shade),
  }));
  const runtime = {
    releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}),
    async runAgentTurn(...args: Parameters<DesktopAiRuntime["runAgentTurn"]>) {
      const [params, , , playSession, playtestCandidate, stage] = args;
      authors.push(params);
      if (privateAuthor && params.request.stageRouting?.stage === "targeted-refinement") {
        await expect(playSession!({ action: "open", candidateWorkspaceDir: dir })).rejects.toThrow(/Unauthorized/);
        await expect(playtestCandidate!({ candidateWorkspaceDir: dir })).rejects.toThrow(/Unauthorized/);
        if (scenario !== "pi-byok") expect(params.initialSnapshot).toMatchObject({
          creationStage: "bootstrap-playable", cliSessionId: "committed-author",
          provider: scenario === "acp-cli" ? "antigravity-cli" : "codex-cli",
          modelId: scenario === "acp-cli" ? "gemini-4-neon" : "gpt-6.2-sol",
        });
        return ai.runAgentTurn(...args);
      }
      const req = params.request;
      if (req.stageRouting?.stage === "bootstrap-playable") {
        await writeFile(path.join(req.workspaceDir, "design-constraints.json"), JSON.stringify({
          schemaVersion: 1, gameTitle: "Original", engineId: "three-3d", creatorRequest: req.command.prompt,
          coreFantasy: "Mountain rally", coreLoop: "Drive", keyChoices: ["Drift"], lockedRules: [],
          visualDirection: { palette: ["#111111", "#eeeeee"], camera: "Chase", readabilityHierarchy: ["Car"],
            uiSafeZones: "Top", referenceAssetHashes: [] },
          audioDirection: { mood: "Calm", eventCues: ["engine"] },
          experienceProbe: { action: "Go", expected: "Drive forward",
            desktop: [{ type: "key", code: "KeyW", holdMs: 200 }],
            mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }] },
          updatedAt: new Date().toISOString(),
        }));
      } else {
        if (scenario === "win" || scenario === "slow") {
          const asset = await stage!.produceStageAsset!({
            track: "zero-blender", jobId: "review-shop", lodTiers: ["far-120m-plus"],
            order: { orderId: "review-shop", slotId: "shop", archetype: "street-block", seed: 123,
              track: "zero-blender", originMode: "strict-original", dimensionsMeters: { width: 10, height: 8, depth: 6 },
              styleIntent: "Neon storefront", strictZeroExternalAssets: true },
          });
          assetRoots.push(asset.outputRelDir);
        }
        const main = path.join(req.workspaceDir, "src/main.ts");
        await writeFile(main, (await readFile(main, "utf8")) + "\n;(globalThis as Record<string, unknown>).__paint = 2;\n");
      }
      return { attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
        finalText: "Built draft", inputTokens: 50, outputTokens: 12, costUsd: 0.01,
        // Mirror the real private author's post-write source binding.
        ...(req.stageRouting?.isolatedRefinement ? {
          privateDraftSourceRev: await new LocalCasStore(path.join(dir, ".pressmake/cas")).computeSourceDigest(req.workspaceDir),
        } : {}),
        provider: "test", modelId: "author",
        snapshot: privateAuthor ? ExternalCliSnapshotSchema.parse({
          formatVersion: 1, adapterKind: scenario === "acp-cli" ? "acp-cli" : "codex-cli",
          provider: scenario === "acp-cli" ? "antigravity-cli" : "codex-cli",
          modelId: scenario === "acp-cli" ? "gemini-4-neon" : "gpt-6.2-sol",
          restoreCapability: "full", cliSessionId: "committed-author", activeLeafId: "leaf",
          payloadJson: JSON.stringify({ revision: 1 }), savedAt: new Date().toISOString(),
        }) : makeInitialEmptySessionSnapshot(),
        ...(req.stageRouting ? { stageReceipt: {
          stage: req.stageRouting.stage, assignedProviderId: "test", actualProviderId: "test", assignedModelId: "author",
          actualModelId: "author", status: "pending", attemptId: req.attemptId, wallTimeMs: 1, inputTokens: 50,
          outputTokens: 12, estimatedCostUsd: 0.01, updatedAtIso: new Date().toISOString(),
          attemptFailures: [scenario === "unsafe" ? "unauthorized_write" : "pressmake_playtest_candidate"],
          ...(scenario === "mismatch" ? { artifactDigestHex: "0".repeat(64) } : {}),
        } } : {}) };
    },
    async runVisualReview(msg: VisualReviewRequest, signal: AbortSignal) {
      requests.push(msg);
      reviewSignal = signal;
      mark(msg.kind);
      const first = requests.length === 1;
      if (first) await Promise.race([gate, untilAborted(signal)]);
      const score = first ? 70 : 90;
      const leftIsCandidate = msg.frames[0]!.base64 === images[2]!.toString("base64");
      const text = msg.kind === "compare"
        ? { winner: leftIsCandidate ? "left" : "right", scoreDelta: leftIsCandidate ? -20 : 20, rationale: "Cleaner" }
        : { overallScore: score, minCriticalScore: score, confidence: 0.95,
            dimensionScores: ["composition_spatial_depth", "geometry_proportion", "lighting_pbr_reflections",
              "atmosphere_color_cohesion", "motion_camera_craft", "gameplay_readability"]
              .map(dimension => ({ dimension, score, rationale: "Visible contrast" })),
            defects: first ? [{ defectId: "paint", dimension: "lighting_pbr_reflections", severity: "major",
              frameIds: ["Frame 1"], regionHint: "bottom", observedProblem: "Weak paint contrast",
              targetSlotOrModule: "src/main.ts", reproducibleCheck: "Check paint at spawn" }] : [],
            observations: [...msg.userPrompt.matchAll(/^\[(req-[a-f0-9]+)\] (.+)$/gm)].map(([, sourceId, quote]) =>
              ({ sourceId, quote, kind: "visual", status: "seen", frames: ["Frame 1"], observation: "Foreground contrast is visible" })),
            unmetUserRequirements: [], decision: first ? "needs_targeted_refinement" : "visual_passed" };
      return { modelId: "independent", text: JSON.stringify(text) };
    },
  };
  let attempts = 0;
  const playtest: PlaytestExecutor = {
    suiteVersion: PLAYTEST_SUITE_VERSION,
    async run(p) {
      const first = ++attempts === 1;
      mark("verification " + attempts);
      const paths = new Map<string, string>();
      const shots = new Map<string, Buffer>();
      await mkdir(p.evidenceOutputDir, { recursive: true });
      for (const vp of p.profile.viewports) {
        const bytes = images[(first ? 0 : 2) + Number(vp.id === "mobile")]!;
        const file = path.join(p.evidenceOutputDir, vp.id + ".png");
        await writeFile(file, bytes);
        paths.set(vp.id, path.relative(p.evidenceBaseDir!, file).split(path.sep).join("/"));
        shots.set(vp.id, bytes);
      }
      const artifactDigestHex = p.artifact.artifactDigestHex;
      const backend = scenario === "preempt" && !first ? "webgpu" : "webgl2";
      if (scenario === "win" && first) vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const captures = p.profile.viewports.map(v => ({
        schemaVersion: 2, artifactDigestHex, seed: p.seed, backend,
        viewport: { id: v.id, width: v.width, height: v.height }, exposure: 1, qualityTier: "high",
        frames: [{ id: "action", kind: "clean_frame", cameraLabel: "gameplay-action", tick: 15, timestampMs: 250,
          relPath: paths.get(v.id), sha256Hex: sha256Hex(shots.get(v.id)!) }],
      }));
      const createdAt = new Date().toISOString();
      const assertions = [...new Set([...p.profile.mandatoryAssertions, "representative_action_replayed"])];
      return PlaytestEvidenceSchema.parse({
        evidenceId: "ev-review-" + attempts, artifactDigestHex, testSuiteVersion: PLAYTEST_SUITE_VERSION,
        seed: p.seed, startSceneId: p.startSceneId, hookDetected: true, verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate", needsFullShipCheck: false, promotable: true,
        gameplayMode: p.profile.gameplayMode ?? "action", experienceProbe: p.profile.experienceProbe,
        visualGateMode: "visual-review-v2", playabilityStatus: "verified", visualDeliveryStatus: "pending_visual_review",
        gpuCapabilityProbe: { isSecureContext: true, hasNavigatorGpu: true, adapterInfoRedacted: true,
          isSoftwareFallback: false, confidence: "verified", requestedBackend: "webgpu", activeBackend: backend,
          firstFrameMs: 13, deviceLostCount: 0 },
        visualReviewEvidence: captures.find(v => v.viewport.id === "desktop"),
        visualReviewManifests: captures,
        ...(backend === "webgpu" ? { sceneAudit: {
          schemaVersion: 2, probeDetected: true, passed: true, blockingDefectCodes: [], warningDefectCodes: [],
          defects: [], viewports: p.profile.viewports.map(v => ({
            schemaVersion: 2, viewportId: v.id, probeDetected: true, webgpuSubmittedFrames: 100,
            actionFrame: { tick: 15, sha256Hex: sha256Hex(shots.get(v.id)!) },
            shadowMapEnabled: true, activeShadowLightCount: 1, visibleShadowCasterCount: 5,
            visibleShadowReceiverCount: 10, shadowReceiverDeltaRatio: 0.5,
            unlitOpaqueWorldMeshRatio: 0, unlitOpaqueWorldTriangleRatio: 0, repeatedPrimitiveDressingInstances: 0,
            texturedWorldSurfaceCount: 8, heroViewportWidthRatio: 0.18, focalGeometry: "detailed",
            heroInSafeArea: true, heroClipped: false, heroOcclusionRatio: 0,
            worldLuminanceSpreadP95P10: 0.4, heroLuminanceSpreadP95P10: 0.35, defects: [],
          })),
        } } : {}),
        environments: p.profile.viewports.map(v => ({ viewportId: v.id, viewportWidth: v.width,
          viewportHeight: v.height, browserName: "chromium", browserVersion: "130", gpuBackend: "metal",
          webgl2Available: true, renderMode: "hardware", gameplayCanvasBackend: backend,
          frameTiming: { source: backend === "webgpu" ? "webgpu-submit" : "webgl-default-draw",
            firstSceneFrameMs: 250, frameCount: 610, steadyIntervals: 600, steadyP50Ms: 16.7,
            steadyP95Ms: scenario === "slow" && !first ? 50 : 17, steadyP99Ms: 19, over50ms: 0 },
          actionFrameCadence: { mode: "representative-action-raf", intervals: 600, measuredMs: 10000,
            medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 17,
            over33ms: 0, over50ms: 0 } })),
        assertions: p.profile.viewports.flatMap(v => assertions.map(id => ({
          id, name: id, viewportId: v.id, passed: true, mandatory: true, screenshotPath: paths.get(v.id) }))),
        contactSheetPaths: [...paths.values()], consoleErrors: [], pageErrors: [], durationMs: 50, createdAt,
      });
    },
  };
  const closedSessions: string[] = [];
  const bridge = new StudioWorkerBridge({ workerEntryPath: "fixture", engineOptions: {}, playtest,
    ...(privateAuthor ? { createPlaySessionManager: (onClosed: (id: string) => void) => {
      const manager = new PlaytestSessionManager({ onSessionClosed: id => { closedSessions.push(id); onClosed(id); } });
      const open = manager.open.bind(manager);
      spies.push(vi.spyOn(manager, "open").mockImplementation(args => {
        expect(args.artifact.manifest.engineId).toBe("three-3d");
        expect(args.requiresWebGL).toBe(true);
        return open(args);
      }));
      return manager;
    } } : {}),
    aiRuntime: runtime as unknown as DesktopAiRuntime });
  let terminal!: () => void;
  const published = new Promise<void>(resolve => { terminal = resolve; });
  const unsubscribe = bridge.onEvent(({ event }) => {
    if (event.type === "live_stage_progress" && event.snapshot.terminal &&
        event.snapshot.jobId === requests[0]?.scope.jobId) terminal();
  });
  try {
    await bridge.start();
    const project = await bridge.call<StudioProjectSnapshot>("createProject", {
      targetDir: dir, name: "Review", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false,
    });
    const ids = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
    const v1 = await bridge.call<{ committed: boolean; errorMessage?: string }>("submitAgentTurn", {
      ...ids, expectedRevision: 0, expectedCasVersion: 0,
      prompt: scenario === "preempt" ? "Build an AAA WebGPU mountain rally game" : "Build an AAA mountain rally game",
    });
    mark("v1");
    expect(v1.committed, v1.errorMessage).toBe(true);
    if (scenario === "unsafe" || scenario === "mismatch") {
      expect(requests).toHaveLength(0);
      const receipt = JSON.parse(await readFile(path.join(dir, ".pressmake/creation-job.json"), "utf8"));
      expect(receipt.stageReceipts[0].status).toBe("failed");
      return;
    }
    await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 3000 });
    if (scenario === "win") {
      // The worker transport must not cancel a valid CLI review midway through its allowance.
      await vi.advanceTimersByTimeAsync(299_000);
      expect(reviewSignal?.aborted).toBe(false);
      vi.useRealTimers();
    }
    expect(authors[0]?.request.stageRouting?.depthMode).toBe("deep-aaa");
    expect(authors[0]?.request.userPrompt).toMatch(/^Phase 1[\s\S]*playtest_candidate[\s\S]*Phase 2[\s\S]*Build an AAA/);
    expect(requests[0]?.scope).toMatchObject({ ...ids, revision: 1 });
    expect(requests[0]?.frames).toHaveLength(2);
    expect(JSON.stringify(requests[0]?.frames)).not.toMatch(/presentedOrder|relPath|digest|jobId/i);
    if (scenario === "preempt") {
      const edited = await bridge.call<{ committed: boolean; errorMessage?: string }>("submitAgentTurn", {
        ...ids, expectedRevision: 1, expectedCasVersion: 1, prompt: "Make a small edit",
      });
      expect(edited.committed, edited.errorMessage).toBe(true);
      expect(authors.at(-1)?.request.userPrompt).toContain("Make a small edit");
      expect(authors.at(-1)?.request.stageRouting).toBeUndefined();
      const receipt = JSON.parse(await readFile(path.join(dir, ".pressmake/creation-job.json"), "utf8"));
      expect(receipt.jobId).toBe(requests[0]!.scope.jobId);
      expect(receipt.machineChecks).toMatchObject([{ revision: 1, webgpu: "unmet" }, { revision: 2, webgpu: "satisfied" }]);
      expect(receipt.unmetRequirements).toEqual([]);
      expect(requests).toHaveLength(1);
      return;
    }
    if (scenario === "cancel") {
      const result = await bridge.call<{ cancelled: boolean }>("cancelCreationJob", {
        ...ids, jobId: requests[0]!.scope.jobId,
      });
      expect(result.cancelled).toBe(true);
    } else if (scenario === "pause") {
      const control = { ...ids, jobId: requests[0]!.scope.jobId };
      expect(await bridge.call("pauseCreationJob", control)).toMatchObject({ ok: true, paused: true });
      await bridge.call("closeProject");
      const reopened = await bridge.call<StudioProjectSnapshot>("openProject", { projectDir: dir, autoBootstrapV1: false });
      ids.projectSessionId = reopened.projectSessionId;
      expect(await bridge.call("getCreationJobProgress", ids)).toMatchObject({ paused: true, hasOwner: false });
      const edit = path.join(dir, "src/changed-during-pause.ts");
      await writeFile(edit, "// external edit");
      expect(await bridge.call("resumeCreationJob", { ...ids, jobId: control.jobId })).toMatchObject({ ok: false });
      expect(requests).toHaveLength(1);
      await rm(edit);
      expect(await bridge.call("resumeCreationJob", { ...ids, jobId: control.jobId }))
        .toMatchObject({ ok: true, nextResumeStage: "visual-critic" });
    } else if (scenario === "restart" || scenario === "receipt-before-ledger" || scenario === "interrupted-resume") {
      const jobId = requests[0]!.scope.jobId;
      await bridge.call("closeProject");
      if (scenario === "receipt-before-ledger" || scenario === "interrupted-resume") {
        // Crash between the critic stage receipt and the evidence verdict transaction.
        const file = path.join(dir, ".pressmake/creation-job.json");
        const job = JSON.parse(await readFile(file, "utf8"));
        const critic = job.stageReceipts.find((r: { stage: string }) => r.stage === "visual-critic");
        if (scenario === "receipt-before-ledger") {
          Object.assign(critic, { status: "completed", outcome: "visual_passed", actualModelId: "independent", wallTimeMs: 500 });
        } else {
          // A manual resume was persisted, then interrupted before its new dispatch.
          critic.status = "pending";
        }
        await writeFile(file, JSON.stringify(job));
      }
      const reopened = await bridge.call<StudioProjectSnapshot>("openProject", { projectDir: dir, autoBootstrapV1: false });
      ids.projectSessionId = reopened.projectSessionId;
      // Cold reopen must NEVER auto-resend an already-outbound visual review request.
      await new Promise(resolve => setTimeout(resolve, 60));
      expect(requests).toHaveLength(1);
      expect(await bridge.call("getCreationJobProgress", ids)).toMatchObject({
        jobId, paused: false, hasOwner: false, terminal: false, resumable: true,
        visualDeliveryStatus: "pending_visual_review",
      });
      // Explicit user authorization resumes the interrupted visual review cleanly.
      expect(await bridge.call("resumeCreationJob", { ...ids, jobId }))
        .toMatchObject({ ok: true, nextResumeStage: "visual-critic" });
    }
    release();
    // The private author builds twice and launches two browsers before review can finish.
    // Wait for the matching publication before checking owner and workspace cleanup.
    if (privateAuthor) {
      await published;
      mark("terminal");
    }
    // A verified bootstrap checkpoint can continue before the separate private refinement.
    const refinement = () => authors.find(a => a.request.stageRouting?.stage === "targeted-refinement");
    await vi.waitFor(async () => {
      const job = await bridge.call<{ terminal: boolean; hasOwner: boolean }>("getCreationJobProgress", ids);
      expect(job).toMatchObject({ terminal: true, hasOwner: false });
      // Terminal publication can precede the review's finally block by one filesystem turn.
      if (privateAuthor && refinement()) {
        await expect(lstat(refinement()!.request.workspaceDir)).rejects.toMatchObject({ code: "ENOENT" });
      }
    }, { timeout: 12_000 });
    mark("owner released and staging removed");
    const snapshot = await bridge.call<StudioProjectSnapshot>("getProjectState");
    const report = JSON.parse(await readFile(path.join(dir, ".pressmake/creation-job.json"), "utf8"));
    expect(snapshot.pointers.previewRev, JSON.stringify({ report, attempts, calls: requests.map(r => r.kind), authors: authors.length }))
      .toBe(scenario === "win" || privateAuthor ? 2 : 1);
    if (privateAuthor) {
      expect(closedSessions).toHaveLength(2);
      expect(captures).toHaveLength(2);
      expect(captures[0]).not.toBe(captures[1]);
      expect(attempts).toBe(4); // bootstrap + two diagnostics + independent full gate
      expect(requests.map(r => r.kind)).toEqual(["review", "review", "compare"]);
      expect(await new LocalCasStore(path.join(dir, ".pressmake/cas")).computeSourceDigest(dir)).toBe(captures[1]);
      await expect(stale!()).rejects.toThrow(/active editing turn|expired|Unauthorized/);
    }
    if (scenario === "win" || scenario === "slow") {
      expect(assetRoots.length).toBeGreaterThan(0);
      const jobs = JSON.parse(await readFile(path.join(dir, ".pressmake/asset-production-jobs.json"), "utf8")).jobs;
      expect(Object.values(jobs)).toMatchObject([{ slotId: "shop", adopted: scenario === "win" }]);
      const adoptions = path.join(dir, "assets/slot-adoptions.json");
      if (scenario === "win") {
        expect(JSON.parse(await readFile(adoptions, "utf8")).slots.shop.outputRelDir).toBe(assetRoots[0]);
      } else {
        await expect(lstat(adoptions)).rejects.toMatchObject({ code: "ENOENT" });
      }
      expect(refinement()?.request.effortMode).toBe("deep");
      expect(refinement()?.request.userPrompt).toContain("compile_environment_asset");
      expect(refinement()?.request.userPrompt).toContain("createConfiguredGltfLoader");
      expect(refinement()?.request.userPrompt.includes("run_blender_asset_job")).toBe(
        refinement()?.request.stageRouting?.blenderCapability?.sandboxMode === "os-sandbox-verified");
    }
    if (scenario === "win") {
      expect(requests.map(r => r.kind)).toEqual(["review", "review", "compare"]);
      expect(requests[2]!.frames).toHaveLength(4);
      expect(report.stageReceipts).toContainEqual(expect.objectContaining({
        stage: "targeted-refinement", outcome: "visual_passed", status: "completed",
        actualProviderId: "test", actualModelId: "author", inputTokens: 50, outputTokens: 12,
        attemptFailures: ["pressmake_playtest_candidate"],
      }));
      expect(refinement()?.request.stageRouting?.stage).toBe("targeted-refinement");
      expect(refinement()?.request.workspaceDir).not.toBe(dir);
      expect(refinement()?.request.userAttachments).toHaveLength(2);
      expect(refinement()?.request.userPrompt).toContain("Weak paint contrast");
      expect(refinement()?.initialSnapshot).toBeUndefined();
    } else if (scenario === "slow") {
      expect(report.refinementRoundsCompleted).toBe(0);
      expect(report.refinementFailures[0]).toMatchObject({ outcome: "performance_regressed" });
      expect(requests.filter(r => r.kind === "compare")).toHaveLength(0);
    } else if (scenario === "restart" || scenario === "receipt-before-ledger" || scenario === "interrupted-resume" || scenario === "pause") {
      expect(requests).toHaveLength(2);
      expect(requests[1]!.scope.jobId).toBe(requests[0]!.scope.jobId);
    } else if (scenario === "cancel") {
      expect(await bridge.call("getCreationJobProgress", ids)).toMatchObject({
        terminal: true, hasOwner: false, resumable: false,
      });
      expect(await bridge.call("resumeCreationJob", { ...ids, jobId: requests[0]!.scope.jobId })).toMatchObject({ ok: false });
      expect(report.stageReceipts).toContainEqual(expect.objectContaining({
        stage: "visual-critic", status: "cancelled",
      }));
    }
  } finally {
    if (scenario === "win") vi.useRealTimers();
    release();
    unsubscribe();
    await bridge.stop();
    await ai.disposeAll();
    mark("shutdown");
    // A timed-out run can finish after the next case has installed its own spies and root.
    for (const spy of spies) spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}

const reviewLane = process.env.PRESSMAKE_WORKER_TESTS;
const reviewTitle = "drives the background review across the actual utility port, %s";
if (reviewLane !== "browser") it.each(reviewScenarios)(reviewTitle, driveBackgroundReview, 30_000);
// Each browser author builds twice and launches two real Chromium sessions.
if (reviewLane !== "unit") it.each(browserAuthors)(reviewTitle, driveBackgroundReview, 60_000);

it("keeps delayed local 3D start and adoption replies and the isolated model alive until cancelled", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-workshop-wait-"));
  const replies: Array<() => void> = [];
  const cancelStart = vi.fn();
  const jobId = crypto.randomUUID();
  const runId = crypto.randomUUID();
  let agentSignal: AbortSignal | undefined;
  let cancelAgent!: () => void;
  fixture.attach = port => {
    cancelAgent = () => port.postMessage({ type: "cancel_agent_turn", runId });
    port.on("message", event => {
      const msg = event.data as { type: string; method?: string; id?: string };
      if (msg.type === "cancel_local_3d_start") cancelStart();
      if (msg.type !== "rpc_request") return;
      const reply = () => port.postMessage({ type: "rpc_response", id: msg.id, ok: true, result: msg.method });
      if (msg.method === "startLocal3d") {
        port.postMessage({ type: "run_agent_turn", turnToken: jobId, runId, params: { purpose: "local-3d", request: {} } });
      }
      if (msg.method === "startLocal3d" || msg.method === "adoptLocal3d") replies.push(reply);
      else reply();
    });
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
  };
  const aiRuntime = {
    async runAgentTurn(_params: unknown, _emit: unknown, signal: AbortSignal) {
      agentSignal = signal;
      return untilAborted(signal);
    },
    releaseTurnPin: vi.fn(), disposeAll: vi.fn(async () => {}),
  } as unknown as DesktopAiRuntime;
  const bridge = new StudioWorkerBridge({ workerEntryPath: "fixture", engineOptions: {}, aiRuntime,
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("unexpected"); } } });
  try {
    await bridge.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const pending = Promise.allSettled([bridge.call("startLocal3d", {}), bridge.call("adoptLocal3d", { writeToken: "a" })]);
    await vi.advanceTimersByTimeAsync(900_001);
    expect(cancelStart).not.toHaveBeenCalled();
    expect(agentSignal?.aborted).toBe(false);
    expect(replies).toHaveLength(2);
    for (const reply of replies) reply();
    expect(await pending).toEqual([{ status: "fulfilled", value: "startLocal3d" }, { status: "fulfilled", value: "adoptLocal3d" }]);
    cancelAgent();
    await Promise.resolve();
    expect(agentSignal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
    fixture.attach = attachStudioHost;
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

async function recoveryBridge() {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-worker-recovery-"));
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected playtest"); } },
  });
  const fork = vi.spyOn(utilityProcess, "fork");
  const requests: MainToWorkerRpcRequest[] = [];
  const attach: typeof attachStudioHost = port => {
    port.on("message", ({ data }) => {
      const req = data as MainToWorkerRpcRequest;
      if (req.type !== "rpc_request") return;
      requests.push(req);
      if (req.method !== "submitAgentTurn" && req.method !== "exportGodotDesktop") {
        port.postMessage({ type: "rpc_response", id: req.id, ok: true, result: req.method });
      }
    });
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
  };
  fixture.attach = attach;
  onTestFinished(async () => {
    vi.useRealTimers();
    fork.mockRestore();
    fixture.attach = attachStudioHost;
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  });
  await bridge.start();
  return { bridge, fork, requests, attach };
}

it("rejects interrupted writes once and coalesces five fresh RPCs behind one ready worker", async () => {
  const { bridge, fork, requests, attach } = await recoveryBridge();
  const rejected = vi.fn();
  const writes = [
    bridge.call("submitAgentTurn", { turnToken: "lost-turn" }, 0).catch(rejected),
    bridge.call("exportGodotDesktop", {}, 0).catch(rejected),
  ];
  await Promise.resolve();
  expect(requests.map(req => req.method)).toEqual(["submitAgentTurn", "exportGodotDesktop"]);
  fixture.exit!();
  await Promise.all(writes);
  expect(rejected).toHaveBeenCalledTimes(2);
  for (const [error] of rejected.mock.calls) {
    expect(error.message).toBe("Studio UtilityProcess exited unexpectedly (code=1)");
  }
  expect(fork).toHaveBeenCalledOnce();

  let ready!: () => void;
  const booting = new Promise<void>(resolve => {
    fixture.attach = port => {
      ready = () => attach(port);
      resolve();
    };
  });
  const methods = ["getHostStatus", "getProjectState", "openProject", "createProject", "startPreview"] as const;
  const recovered = Promise.all(methods.map(method => bridge.call(method, {})));
  await booting;
  const controller = new AbortController();
  const cancelled = bridge.call("createProject", {}, 0, controller.signal);
  controller.abort(new Error("cancelled during restart"));
  const aborted = expect(cancelled).rejects.toThrow("cancelled during restart");
  expect(bridge.isRunning()).toBe(false);
  ready();
  await aborted;
  await expect(recovered).resolves.toEqual(methods);
  expect(bridge.getGeneration()).toBe(2);
  expect(fork).toHaveBeenCalledTimes(2);
  expect(requests.map(req => req.method)).toEqual(["submitAgentTurn", "exportGodotDesktop", ...methods]);
  expect(new Set(requests.map(req => req.id)).size).toBe(7);
});

it("discards an unready replacement without sending the waiting write to a later worker", async () => {
  const { bridge, fork, requests, attach } = await recoveryBridge();
  fixture.exit!();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let lateReady!: () => void;
  const booting = new Promise<void>(resolve => {
    fixture.attach = port => {
      lateReady = () => attach(port);
      resolve();
    };
  });
  const pending = expect(bridge.call("submitAgentTurn", {}, 0)).rejects.toThrow("failed to report ready within 15s");
  await booting;
  await vi.advanceTimersByTimeAsync(15_000);
  await pending;
  expect(bridge.isRunning()).toBe(false);
  fixture.attach = attach;
  await expect(bridge.call("getHostStatus")).resolves.toBe("getHostStatus");
  lateReady();
  await Promise.resolve();
  expect(fork).toHaveBeenCalledTimes(3);
  expect(requests.map(req => req.method)).toEqual(["getHostStatus"]);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds repeated exits including failed boots and expires old failures after healthy uptime", async () => {
  const { bridge, fork, attach } = await recoveryBridge();
  vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  fixture.exit!();
  fixture.attach = () => fixture.exit!();
  for (let attempt = 0; attempt < 2; attempt++) {
    const results = await Promise.allSettled([bridge.call("getHostStatus"), bridge.call("openProject")]);
    for (const result of results) {
      expect(result).toMatchObject({ status: "rejected", reason: { message: "Studio UtilityProcess exited unexpectedly (code=1)" } });
    }
  }
  await expect(bridge.call("getHostStatus")).rejects.toMatchObject({
    code: "STUDIO_WORKER_RESTART_LIMIT", retryAfterMs: 30_000,
  });
  vi.advanceTimersByTime(29_999);
  await expect(bridge.start()).rejects.toMatchObject({ code: "STUDIO_WORKER_RESTART_LIMIT", retryAfterMs: 1 });
  vi.advanceTimersByTime(1);
  expect(fork).toHaveBeenCalledTimes(3);
  fixture.attach = attach;
  await expect(bridge.call("getHostStatus")).resolves.toBe("getHostStatus");
  for (const uptime of [0, 0, 30_000]) {
    vi.advanceTimersByTime(uptime);
    fixture.exit!();
    await expect(bridge.call("getHostStatus")).resolves.toBe("getHostStatus");
  }
  expect(fork).toHaveBeenCalledTimes(7);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["running", "exited", "before fork", "before ready"])(
  "never respawns for close or late calls when stop wins (%s)", async phase => {
    const { bridge, fork, requests } = await recoveryBridge();
    const lost = vi.fn();
    bridge.onUnexpectedExit(lost);
    if (phase !== "running") {
      fixture.exit!();
      await expect(bridge.call("closeProject")).rejects.toThrow("not running");
      await expect(bridge.call("stopPreview")).rejects.toThrow("not running");
    }
    let pending: Promise<unknown> | undefined;
    if (phase === "before fork" || phase === "before ready") {
      const booting = new Promise<void>(resolve => { fixture.attach = () => resolve(); });
      pending = expect(bridge.call("createProject")).rejects.toThrow(/stopp/);
      if (phase === "before ready") await booting;
    }
    const stopped = bridge.stop();
    expect(bridge.stop()).toBe(stopped);
    await expect(bridge.call("getHostStatus")).rejects.toThrow(/stopping/);
    await Promise.all([pending, stopped]);
    await expect(bridge.start()).rejects.toThrow(/stopping/);
    await expect(bridge.call("openProject")).rejects.toThrow(/stopping/);
    expect(requests.map(req => req.method)).toEqual(phase === "running" ? ["shutdownHost"] : []);
    expect(lost).toHaveBeenCalledTimes(phase === "running" ? 0 : 1);
    expect(fork).toHaveBeenCalledTimes(phase === "before ready" ? 2 : 1);
  },
);

it("rejects a Godot desktop export without an RPC timer as soon as its worker exits", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-godot-worker-exit-"));
  const received = vi.fn();
  fixture.attach = port => {
    port.on("message", ({ data }) => received(data));
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
  };
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected playtest"); } },
  });
  try {
    await bridge.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const rejected = vi.fn();
    const pending = bridge.call("exportGodotDesktop", {}, 0).catch(rejected);
    await vi.advanceTimersByTimeAsync(300_000);
    expect.soft(received).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ method: "exportGodotDesktop" }));
    expect.soft(rejected).not.toHaveBeenCalled();
    expect.soft(vi.getTimerCount()).toBe(0);
    fixture.exit!();
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "Studio UtilityProcess exited unexpectedly (code=1)" }),
    );
    await pending;
  } finally {
    vi.useRealTimers();
    fixture.attach = attachStudioHost;
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("defaults ensureV1Bootstrapped RPC timeout to 360_000ms while preserving 120_000ms for ordinary RPCs", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ensure-v1-bridge-timeout-"));
  fixture.attach = (port) => {
    port.on("message", (event) => {
      const msg = event.data as { type?: string; id?: string; method?: string };
      if (msg.type === "rpc_request" && msg.method !== "ensureV1Bootstrapped" && msg.method !== "getProjectState") {
        port.postMessage({ type: "rpc_response", id: msg.id, ok: true, result: {} });
      }
    });
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
  };
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture",
    engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected Playtest"); } },
  });
  try {
    await bridge.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const ensureCall = bridge.call("ensureV1Bootstrapped", { projectId: "proj-godot" });
    const regularCall = bridge.call("getProjectState");
    let ensureSettled = false;
    void ensureCall.then(() => { ensureSettled = true; }, () => { ensureSettled = true; });
    const regularRejected = expect(regularCall).rejects.toThrow(/timed out after 120000ms/);
    const ensureRejected = expect(ensureCall).rejects.toThrow(/timed out after 360000ms/);

    await vi.advanceTimersByTimeAsync(120_000);
    await regularRejected;
    expect(ensureSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(239_999);
    expect(ensureSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await ensureRejected;
    vi.useRealTimers();
  } finally {
    vi.useRealTimers();
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("item339 cancels only the exact publish preparation RPC and operation", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-prepare-"));
  const cancellations: unknown[] = [];
  const pending = new Map<string, string>();
  fixture.attach = (port) => {
    port.on("message", ({ data }) => {
      const msg = data as { type: string; id: string; method: string; params: { publishOpId: string }; rpcId: string };
      if (msg.method === "prepareSealedArtifactForCloudPublish") {
        pending.set(msg.params.publishOpId, msg.id);
      } else if (msg.type === "cancel_publish_prepare") {
        cancellations.push(msg);
        for (const [op, id] of pending) port.postMessage({ type: "rpc_response", id, ok: true, result: op });
      } else if (msg.type === "rpc_request") port.postMessage({ type: "rpc_response", id: msg.id, ok: true, result: {} });
    });
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
  };
  const bridge = new StudioWorkerBridge({ workerEntryPath: "fixture", engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected replay"); } } });
  try {
    await bridge.start();
    const ac = new AbortController();
    const first = bridge.call("prepareSealedArtifactForCloudPublish", { publishOpId: "first" }, 5000, ac.signal);
    const second = bridge.call("prepareSealedArtifactForCloudPublish", { publishOpId: "second" }, 5000);
    await vi.waitFor(() => expect(pending.size).toBe(2));
    ac.abort(new Error("closed"));
    await expect(first).rejects.toThrow("closed");
    await expect(second).resolves.toBe("second");
    expect(cancellations).toEqual([{ type: "cancel_publish_prepare", publishOpId: "first", rpcId: pending.get("first") }]);
  } finally {
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("fences late agent, playtest and media completions from the replacement worker", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-worker-fence-"));
  const received: string[] = [];
  const pending: (() => void)[] = [];
  let first = true;
  fixture.attach = port => {
    port.on("message", ({ data }) => {
      const msg = data as { id: string; type: string };
      if (msg.type === "rpc_request") port.postMessage({ type: "rpc_response", id: msg.id, ok: true });
      else received.push(msg.type);
    });
    port.start();
    port.postMessage({ type: "worker_ready", pid: process.pid });
    if (!first) return;
    first = false;
    for (const type of ["run_agent_turn", "run_image_gen", "run_tts_gen", "run_playtest"]) {
      port.postMessage({ type, runId: type, params: { request: {}, prompt: "fixture" } });
    }
  };
  const completeLate = () => new Promise<void>(resolve => pending.push(resolve));
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { await completeLate(); throw new Error("late"); } },
    aiRuntime: {
      runAgentTurn: async (_req: unknown, emit: (event: unknown) => void) => {
        await completeLate();
        emit({});
        return {};
      },
      generateImage: completeLate, generateTts: completeLate, disposeAll: vi.fn(), releaseTurnPin: vi.fn(),
    } as unknown as DesktopAiRuntime,
  });
  try {
    await bridge.start();
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    fixture.exit!();
    await bridge.start();
    for (const finish of pending) finish();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(received).toEqual([]);
  } finally {
    fixture.attach = attachStudioHost;
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it("passes only Host review intent to full playtests and returns review evidence intact", async () => {
  fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-review-port-"));
  fixture.attach = attachStudioHost;
  const requests: unknown[] = [];
  const experienceReviewRequest = { audio: "measure", intent: "preserve rhythm" };
  const experienceReview = { sample: "roundtrip" };
  const invoke = vi.spyOn(StudioHost.prototype, "ensureV1Bootstrapped").mockImplementation(async function (this: StudioHost) {
    // Exercise the real serializer, both ports and the main executor. No
    // project-authored profile field can create a top-level audio grant.
    const runner = (this as unknown as { playtest: PlaytestExecutor }).playtest;
    const args = { profile: { experienceReviewRequest: { audio: "capture" } } } as unknown as Parameters<PlaytestExecutor["run"]>[0];
    await runner.run(args);
    const response = await runner.run({ ...args, experienceReviewRequest } as Parameters<PlaytestExecutor["run"]>[0]);
    expect(response).toMatchObject({ experienceReview });
    await runner.probeBoot!({ ...args, experienceReviewRequest } as Parameters<PlaytestExecutor["run"]>[0]);
    return null;
  });
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    playtest: {
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(params) {
        requests.push(Reflect.get(params, "experienceReviewRequest"));
        return { experienceReview } as unknown as Awaited<ReturnType<PlaytestExecutor["run"]>>;
      },
      async probeBoot(params) {
        requests.push(Reflect.get(params, "experienceReviewRequest"));
        return { environment: {} } as Awaited<ReturnType<NonNullable<PlaytestExecutor["probeBoot"]>>>;
      },
    },
  });
  try {
    await bridge.start();
    await bridge.call("ensureV1Bootstrapped", { projectId: "offline" });
    expect(requests).toEqual([undefined, experienceReviewRequest, undefined]);
  } finally {
    invoke.mockRestore();
    await bridge.stop();
    await rm(fixture.root, { recursive: true, force: true });
  }
});

it.each(["slow-progress", "provider-stall-and-recover", "draft-switch-revokes", "disconnect-and-late"] as const)(
  "enforces review liveness, truthful failure diagnostics, late-result discard, cold-reopen non-resend, and safe recovery (%s)",
  async mode => {
    fixture.attach = attachStudioHost;
    fixture.root = await mkdtemp(path.join(os.tmpdir(), "pm-review-liveness-"));
    const dir = path.join(fixture.root, "project");
    const images = [0, 1].map(i => encodePngRgba({ width: 64, height: 64, rgba: new Uint8Array(64 * 64 * 4).fill(80 + i * 70) }));
    const requests: VisualReviewRequest[] = [];
    const signals: AbortSignal[] = [];
    const activities: Array<(() => void) | undefined> = [];
    let markFirstReview!: () => void;
    const firstReviewArrived = new Promise<void>(resolve => { markFirstReview = resolve; });
    let releaseCurrent!: () => void;
    const currentGate = new Promise<void>(resolve => { releaseCurrent = resolve; });
    const passVerdictJson = (prompt: string) => JSON.stringify({
      overallScore: 91, minCriticalScore: 88, confidence: 0.96,
      dimensionScores: ["composition_spatial_depth", "geometry_proportion", "lighting_pbr_reflections",
        "atmosphere_color_cohesion", "motion_camera_craft", "gameplay_readability"]
        .map(dimension => ({ dimension, score: 91, rationale: "Clear visuals and contrast" })),
      defects: [],
      observations: [...prompt.matchAll(/^\[(req-[a-f0-9]+)\] (.+)$/gm)].map(([, sourceId, quote]) =>
        ({ sourceId, quote, kind: "visual", status: "seen", frames: ["Frame 1"], observation: "Verified in frame" })),
      unmetUserRequirements: [], decision: "visual_passed",
    });

    const runtime = {
      releaseTurnPin: vi.fn(),
      disposeAll: vi.fn(async () => {}),
      async runAgentTurn(params: MainAgentTurnRequest) {
        const req = params.request;
        if (req.stageRouting?.stage === "bootstrap-playable") {
          await writeFile(path.join(req.workspaceDir, "design-constraints.json"), JSON.stringify({
            schemaVersion: 1, gameTitle: "Liveness Test", engineId: "three-3d", creatorRequest: req.command.prompt,
            coreFantasy: "Rally", coreLoop: "Drive", keyChoices: ["Drift"], lockedRules: [],
            visualDirection: { palette: ["#111111", "#eeeeee"], camera: "Chase", readabilityHierarchy: ["Car"],
              uiSafeZones: "Top", referenceAssetHashes: [] },
            audioDirection: { mood: "Calm", eventCues: ["engine"] },
            experienceProbe: { action: "Go", expected: "Drive forward",
              desktop: [{ type: "key", code: "KeyW", holdMs: 200 }],
              mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }] },
            updatedAt: new Date().toISOString(),
          }));
        } else {
          const main = path.join(req.workspaceDir, "src/main.ts");
          await writeFile(main, (await readFile(main, "utf8")) + "\n;(globalThis as Record<string, unknown>).__edited = true;\n");
        }
        return {
          attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
          finalText: "Built draft", inputTokens: 100, outputTokens: 20, costUsd: 0.01,
          provider: "codex-cli", modelId: "author-model", snapshot: makeInitialEmptySessionSnapshot(),
        };
      },
      async runVisualReview(msg: VisualReviewRequest, signal: AbortSignal, onActivity?: () => void) {
        const index = requests.push(msg);
        signals.push(signal);
        activities.push(onActivity);
        if (index === 1) markFirstReview();
        if (mode === "provider-stall-and-recover" || mode === "draft-switch-revokes") {
          if (index === 1) {
            throw new ReviewUnavailable({
              phase: "provider", errno: "ETIMEDOUT", elapsedMs: 300_005, retryable: false,
            });
          }
          return {
            modelId: "codex-critic",
            text: passVerdictJson(msg.userPrompt),
            usage: { providerId: "codex-cli", modelId: "codex-critic", inputTokens: 1500, outputTokens: 210, costUsd: 0.02 },
          };
        }
        if (mode === "slow-progress") {
          await currentGate;
          if (signal.aborted) throw new ReviewUnavailable({ phase: "cancelled", errno: "UNKNOWN", elapsedMs: 1, retryable: false });
          return {
            modelId: "codex-critic-xhigh",
            text: passVerdictJson(msg.userPrompt),
            usage: { providerId: "codex-cli", modelId: "codex-critic-xhigh", inputTokens: 2400, outputTokens: 320, costUsd: 0.03 },
          };
        }
        // disconnect-and-late: hold until bridge timer expires or caller aborts, then resolve late.
        await currentGate;
        return {
          modelId: "late-critic",
          text: passVerdictJson(msg.userPrompt),
          usage: { providerId: "codex-cli", modelId: "late-critic", inputTokens: 9999, outputTokens: 999, costUsd: 9.99 },
        };
      },
    };

    let playtestCount = 0;
    const playtest: PlaytestExecutor = {
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(p) {
        playtestCount += 1;
        const paths = new Map<string, string>();
        const shots = new Map<string, Buffer>();
        await mkdir(p.evidenceOutputDir, { recursive: true });
        for (const vp of p.profile.viewports) {
          const bytes = images[Number(vp.id === "mobile")]!;
          const file = path.join(p.evidenceOutputDir, vp.id + ".png");
          await writeFile(file, bytes);
          paths.set(vp.id, path.relative(p.evidenceBaseDir!, file).split(path.sep).join("/"));
          shots.set(vp.id, bytes);
        }
        const artifactDigestHex = p.artifact.artifactDigestHex;
        if (mode === "slow-progress" || mode === "disconnect-and-late") {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        }
        const captures = p.profile.viewports.map(v => ({
          schemaVersion: 2, artifactDigestHex, seed: p.seed, backend: "webgl2" as const,
          viewport: { id: v.id, width: v.width, height: v.height }, exposure: 1, qualityTier: "high" as const,
          frames: [{ id: "action", kind: "clean_frame" as const, cameraLabel: "gameplay-action", tick: 15, timestampMs: 250,
            relPath: paths.get(v.id), sha256Hex: sha256Hex(shots.get(v.id)!) }],
        }));
        const assertions = [...new Set([...p.profile.mandatoryAssertions, "representative_action_replayed"])];
        return PlaytestEvidenceSchema.parse({
          evidenceId: "ev-live-" + playtestCount, artifactDigestHex, testSuiteVersion: PLAYTEST_SUITE_VERSION,
          seed: p.seed, startSceneId: p.startSceneId, hookDetected: true, verificationLevel: "gameplay_verified",
          verificationTrack: "full_gate", needsFullShipCheck: false, promotable: true,
          gameplayMode: p.profile.gameplayMode ?? "action", experienceProbe: p.profile.experienceProbe,
          visualGateMode: "visual-review-v2", playabilityStatus: "verified", visualDeliveryStatus: "pending_visual_review",
          visualReviewEvidence: captures.find(v => v.viewport.id === "desktop"),
          visualReviewManifests: captures,
          environments: p.profile.viewports.map(v => ({ viewportId: v.id, viewportWidth: v.width,
            viewportHeight: v.height, browserName: "chromium", browserVersion: "130", gpuBackend: "metal",
            webgl2Available: true, renderMode: "hardware", gameplayCanvasBackend: "webgl2" })),
          assertions: p.profile.viewports.flatMap(v => assertions.map(id => ({
            id, name: id, viewportId: v.id, passed: true, mandatory: true, screenshotPath: paths.get(v.id) }))),
          contactSheetPaths: [...paths.values()], consoleErrors: [], pageErrors: [], durationMs: 50,
          createdAt: new Date().toISOString(),
        });
      },
    };

    const bridge = new StudioWorkerBridge({
      workerEntryPath: "fixture", engineOptions: {}, playtest,
      aiRuntime: runtime as unknown as DesktopAiRuntime,
    });
    try {
      await bridge.start();
      const project = await bridge.call<StudioProjectSnapshot>("createProject", {
        targetDir: dir, name: "Liveness", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false,
      });
      const ids = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
      const v1 = await bridge.call<{ committed: boolean; errorMessage?: string }>("submitAgentTurn", {
        ...ids, expectedRevision: 0, expectedCasVersion: 0, prompt: "Build an AAA mountain rally game",
      });
      expect(v1.committed, v1.errorMessage).toBe(true);
      await firstReviewArrived;

      if (mode === "slow-progress") {
        // Real activity sustains the transport for 670s across two full watchdog windows.
        await vi.advanceTimersByTimeAsync(150_000);
        activities[0]?.();
        await vi.advanceTimersByTimeAsync(150_000);
        activities[0]?.();
        await vi.advanceTimersByTimeAsync(250_000);
        activities[0]?.();
        await vi.advanceTimersByTimeAsync(120_000);
        expect(signals[0]?.aborted).toBe(false);
        vi.useRealTimers();
        releaseCurrent();
        await vi.waitFor(async () => {
          const progress = await bridge.call<{ terminal: boolean; hasOwner: boolean; visualDeliveryStatus?: string; inputTokens?: number; outputTokens?: number }>("getCreationJobProgress", ids);
          expect(progress).toMatchObject({ terminal: true, hasOwner: false, visualDeliveryStatus: "visual_passed" });
          expect(progress.inputTokens).toBeGreaterThanOrEqual(2400);
          expect(progress.outputTokens).toBeGreaterThanOrEqual(320);
        }, { timeout: 8_000 });
        const receipt = JSON.parse(await readFile(path.join(dir, ".pressmake/creation-job.json"), "utf8"));
        expect(receipt.stageReceipts).toContainEqual(expect.objectContaining({
          stage: "visual-critic", status: "completed", outcome: "visual_passed",
          actualProviderId: "codex-cli", actualModelId: "codex-critic-xhigh",
          inputTokens: 2400, outputTokens: 320, estimatedCostUsd: 0.03,
        }));
        const state = await bridge.call<StudioProjectSnapshot>("getProjectState");
        expect(state.costSummary.totalInputTokens).toBeGreaterThanOrEqual(2500);
        expect(state.costSummary.totalOutputTokens).toBeGreaterThanOrEqual(340);
        return;
      }

      if (mode === "provider-stall-and-recover") {
        await vi.waitFor(async () => {
          const progress = await bridge.call<{ terminal: boolean; hasOwner: boolean; resumable: boolean }>("getCreationJobProgress", ids);
          expect(progress).toMatchObject({ terminal: true, hasOwner: false, resumable: true });
        }, { timeout: 5_000 });
        // Never auto-retry a timed-out outbound request.
        expect(requests).toHaveLength(1);
        const failedReceipt = JSON.parse(await readFile(path.join(dir, ".pressmake/creation-job.json"), "utf8"));
        const vc = failedReceipt.stageReceipts.find((s: { stage: string }) => s.stage === "visual-critic");
        expect(vc).toMatchObject({ status: "skipped_unmet", outcome: "critic_unavailable" });
        expect(vc.unmetNote).toContain('"phase":"provider"');
        expect(vc.unmetNote).toContain('"errno":"ETIMEDOUT"');
        expect(vc.unmetNote).not.toContain('"phase":"cancelled"');

        // Cold reopen must NOT auto-resend.
        await bridge.call("closeProject");
        const reopened = await bridge.call<StudioProjectSnapshot>("openProject", { projectDir: dir, autoBootstrapV1: false });
        ids.projectSessionId = reopened.projectSessionId;
        await new Promise(resolve => setTimeout(resolve, 60));
        expect(requests).toHaveLength(1);
        expect(await bridge.call("getCreationJobProgress", ids)).toMatchObject({
          terminal: true, hasOwner: false, resumable: true, visualDeliveryStatus: "pending_visual_review",
        });

        // External file edit revokes recovery authorization until restored.
        const stray = path.join(dir, "src/untracked-edit.ts");
        await writeFile(stray, "// external edit");
        expect(await bridge.call("getCreationJobProgress", ids)).toMatchObject({ resumable: false });
        expect(await bridge.call("resumeCreationJob", { ...ids, jobId: failedReceipt.jobId })).toMatchObject({ ok: false });
        expect(requests).toHaveLength(1);
        await rm(stray);

        // Explicit safe continue resumes and completes review cleanly with real usage.
        expect(await bridge.call("resumeCreationJob", { ...ids, jobId: failedReceipt.jobId }))
          .toMatchObject({ ok: true, nextResumeStage: "visual-critic" });
        await vi.waitFor(async () => {
          const progress = await bridge.call<{ terminal: boolean; hasOwner: boolean; visualDeliveryStatus?: string }>("getCreationJobProgress", ids);
          expect(progress).toMatchObject({ terminal: true, hasOwner: false, visualDeliveryStatus: "visual_passed" });
        }, { timeout: 5_000 });
        expect(requests).toHaveLength(2);
        return;
      }

      if (mode === "draft-switch-revokes") {
        await vi.waitFor(async () => {
          const progress = await bridge.call<{ terminal: boolean; hasOwner: boolean; resumable: boolean }>("getCreationJobProgress", ids);
          expect(progress).toMatchObject({ terminal: true, hasOwner: false, resumable: true });
        }, { timeout: 5_000 });
        const failedReceipt = JSON.parse(await readFile(path.join(dir, ".pressmake/creation-job.json"), "utf8"));
        const edited = await bridge.call<{ committed: boolean; errorMessage?: string }>("submitAgentTurn", {
          ...ids, expectedRevision: 1, expectedCasVersion: 1, prompt: "Switch draft with an edit",
        });
        expect(edited.committed, edited.errorMessage).toBe(true);
        expect(await bridge.call("resumeCreationJob", { ...ids, jobId: failedReceipt.jobId })).toMatchObject({ ok: false });
        expect(requests).toHaveLength(1);
        return;
      }

      // disconnect-and-late: silent bridge watchdog expires at 305s -> bridge/ETIMEDOUT,
      // and a late result settling afterward is completely discarded (no visual_passed, no inflated tokens).
      await vi.advanceTimersByTimeAsync(305_001);
      expect(signals[0]?.aborted).toBe(true);
      vi.useRealTimers();
      releaseCurrent();
      await vi.waitFor(async () => {
        const progress = await bridge.call<{ terminal: boolean; hasOwner: boolean; visualDeliveryStatus?: string }>("getCreationJobProgress", ids);
        expect(progress).toMatchObject({ terminal: true, hasOwner: false, visualDeliveryStatus: "pending_visual_review" });
      }, { timeout: 5_000 });
      const receipt = JSON.parse(await readFile(path.join(dir, ".pressmake/creation-job.json"), "utf8"));
      const vc = receipt.stageReceipts.find((s: { stage: string }) => s.stage === "visual-critic");
      expect(vc).toMatchObject({ status: "skipped_unmet", outcome: "critic_unavailable" });
      expect(vc.unmetNote).toContain('"phase":"bridge"');
      expect(vc.unmetNote).toContain('"errno":"ETIMEDOUT"');
      expect(vc.inputTokens).toBeUndefined();
      expect(requests).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      releaseCurrent();
      await bridge.stop();
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
  25_000,
);

it("classifies a closed worker port as bridge/ECONNRESET instead of ETIMEDOUT and drops late results", async () => {
  const { EventEmitter } = await import("node:events");
  class FakePort extends EventEmitter {
    posted: unknown[] = [];
    postMessage(msg: unknown) { this.posted.push(msg); }
    start() {}
    close() { this.emit("close"); }
  }
  const port = new FakePort();
  const origStudioHost = StudioHost.prototype.getHostStatus;
  let capturedHost: StudioHost | undefined;
  vi.spyOn(StudioHost.prototype, "getHostStatus").mockImplementation(function (this: StudioHost) {
    capturedHost = this;
    return origStudioHost.call(this);
  });
  attachStudioHost(port as unknown as Parameters<typeof attachStudioHost>[0], {});
  try {
    port.emit("message", { data: { type: "rpc_request", id: "probe", method: "getHostStatus", params: undefined } });
    await vi.waitFor(() => expect(capturedHost).toBeDefined());
    const adapter = (capturedHost as unknown as { visualCriticAdapter?: { bindReview?: (scope: Record<string, unknown>) => {
      evaluateBlindFrames: (p: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<string>;
    } } }).visualCriticAdapter;
    const bound = adapter!.bindReview!({
      projectId: "p1", projectSessionId: "s1", jobId: "j1", revision: 1, artifactDigestHex: "a".repeat(64),
    });
    const packet = {
      artifactDigestHex: "a".repeat(64),
      systemPrompt: "sys", userPrompt: "user",
      frames: [{ mimeType: "image/png", base64: "iVBORw0KGgo=", byteLength: 8, slotLabel: "Frame 1", role: "clean_gameplay" }],
    };
    const pending = bound.evaluateBlindFrames(packet);
    const req = port.posted.find(m => (m as { type?: string }).type === "run_visual_review") as { requestId: string };
    expect(req?.requestId).toBeTruthy();
    // Disconnect the MessagePort while the review is in flight -> must report bridge/ECONNRESET (not ETIMEDOUT).
    port.emit("close");
    await expect(pending).rejects.toMatchObject({
      diagnostic: { phase: "bridge", errno: "ECONNRESET", retryable: false },
    });
    // Delivering a late visual_review_result after disconnect must be safely ignored.
    expect(() => port.emit("message", {
      data: { type: "visual_review_result", requestId: req.requestId, response: { modelId: "late", text: "{}" } },
    })).not.toThrow();
  } finally {
    vi.restoreAllMocks();
  }
});
