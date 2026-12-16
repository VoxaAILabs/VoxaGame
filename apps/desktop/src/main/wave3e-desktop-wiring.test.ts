import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { executeUnifiedHostTool, PiCodingSession, resolveUnifiedToolDispatch, type PiCodingSessionOptions } from "@pressmake/agent";
import { createRestrictedWorkspaceOps, withExclusiveWorkspaceLock, encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import {
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  StageExecutionReceiptSchema,
  type LiveStageProgressSnapshot,
} from "@pressmake/protocol";
import {
  InMemorySecretStore,
  type SequencedStudioEvent,
  type StudioProjectSnapshot,
} from "@pressmake/studio-host/main";
import {
  loadCreationJobReceipt,
  makeInitialEmptySessionSnapshot,
} from "@pressmake/studio-host";
import { IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import { attachStudioHost } from "../worker/studio-worker.js";
import { DesktopAiRuntime, type MainAgentTurnRequest } from "./ai-runtime.js";
import type { DesktopStageRoutingRequest } from "./ai-runtime/provider-sessions.js";
import { registerDesktopIpc } from "./ipc.js";
import { StudioWorkerBridge } from "./worker-bridge.js";

type IpcHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;

const hoisted = vi.hoisted(() => ({
  root: "",
  handlers: new Map<string, IpcHandler>(),
  attach: undefined as typeof attachStudioHost | undefined,
}));

vi.mock("electron", async () => {
  const { EventEmitter: EE } = await import("node:events");
  class Port extends EE {
    peer?: Port;
    postMessage(message: unknown) {
      queueMicrotask(() => this.peer?.emit("message", { data: structuredClone(message) }));
    }
    start() {}
    close() {
      this.removeAllListeners();
    }
  }
  class Channel {
    port1 = new Port();
    port2 = new Port();
    constructor() {
      this.port1.peer = this.port2;
      this.port2.peer = this.port1;
    }
  }
  class Process extends EE {
    pid = process.pid;
    postMessage(
      input: { externalStagingBaseDir?: string; mediaJobsDbPath?: string },
      [port]: [Port],
    ) {
      hoisted.attach!(
        port,
        undefined,
        undefined,
        undefined,
        input.externalStagingBaseDir,
        undefined,
        undefined,
        undefined,
        undefined,
        input.mediaJobsDbPath,
      );
    }
    kill() {
      this.emit("exit", 0);
    }
  }
  return {
    app: {
      getPath: () => hoisted.root || os.tmpdir(),
      getPreferredSystemLanguages: () => ["en-US"],
    },
    dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
    clipboard: { writeText: vi.fn() },
    shell: { trashItem: vi.fn(), showItemInFolder: vi.fn() },
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => hoisted.handlers.set(channel, handler),
      removeHandler: (channel: string) => hoisted.handlers.delete(channel),
    },
    utilityProcess: { fork: () => new Process() },
    MessageChannelMain: Channel,
  };
});

function makePassingPlaytest(): PlaytestExecutor {
  return {
    suiteVersion: PLAYTEST_SUITE_VERSION,
    async run(params) {
      const framesDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(framesDir, { recursive: true });
      const tracePath = path.join(params.evidenceOutputDir, "trace.json");
      await writeFile(tracePath, "{}", "utf8");
      const png = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(180) });
      const frames = await Promise.all(
        params.profile.viewports.map(async (vp) => {
          const p = path.join(framesDir, `${vp.id}.png`);
          await writeFile(p, png);
          return p;
        }),
      );
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${Math.random().toString(36).slice(2, 10)}`,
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
        assertions: params.profile.viewports.flatMap((vp, idx) =>
          params.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frames[idx]!,
          })),
        ),
        contactSheetPaths: frames,
        tracePath,
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 12,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

describe("Wave 3E — Desktop Main runtime, WorkerBridge stageRouting, and IPC push/control wiring", () => {
  it("injects controlled createLocalBlenderExecutor() by default in DesktopAiRuntime and disposes cleanly", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pressmake-wave3e-airuntime-"));
    const runtime = new DesktopAiRuntime(new InMemorySecretStore(), {
      settingsFilePath: path.join(tmpDir, "ai-settings.json"),
    });
    try {
      const executor = runtime.getBlenderExecutor();
      expect(executor).toBeDefined();
      const cap = await executor!.probeCapabilities({ verifySandbox: false });
      expect(typeof cap.available).toBe("boolean");
      expect(cap.sandboxMode).toBeTruthy();
    } finally {
      await runtime.disposeAll();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it("bridges stageRouting + real-time agent_stage_receipt + CreationJob pause/resume/cancel RPCs and pushes typed liveStageProgressPush over Desktop IPC", async () => {
    hoisted.root = await mkdtemp(path.join(os.tmpdir(), "pressmake-wave3e-desktop-bridge-"));
    hoisted.attach = attachStudioHost;
    hoisted.handlers.clear();

    const receivedStageRoutings: Array<DesktopStageRoutingRequest | undefined> = [];
    const runAgentTurn = vi.fn(
      async (
        params: MainAgentTurnRequest,
        _onEvent: unknown,
        _signal: AbortSignal,
        _playSession?: unknown,
        _playtestCandidate?: unknown,
        stageRouting?: DesktopStageRoutingRequest,
      ) => {
        receivedStageRoutings.push(stageRouting);
        if (stageRouting) {
          await writeFile(path.join(params.request.workspaceDir, "src", "stage-output.ts"),
            `export const revision = ${params.request.nextRevision};`);
        }
        const receipt = stageRouting
          ? StageExecutionReceiptSchema.parse({
              stage: stageRouting.stage,
              status: "pending", // Only the host can bind a completed stage to the published digest.
              assignedProviderId: "openai",
              assignedModelId: "gpt-5.4",
              actualProviderId: "openai",
              actualModelId: "gpt-5.4",
              inputTokens: 900,
              outputTokens: 320,
              estimatedCostUsd: 0.031,
              wallTimeMs: 1420,
              updatedAtIso: new Date().toISOString(),
            })
          : undefined;
        if (receipt) {
          stageRouting?.onStageReceipt?.(receipt);
        }
        return {
          attemptId: params.request.attemptId,
          disposition: "settled" as const,
          settled: true,
          cancelled: false,
          finalText: "Staged turn completed",
          inputTokens: 900,
          outputTokens: 320,
          costUsd: 0.031,
          provider: "openai",
          modelId: "gpt-5.4",
          snapshot: makeInitialEmptySessionSnapshot(),
          ...(receipt ? { stageReceipt: receipt } : {}),
        };
      },
    );

    const bridge = new StudioWorkerBridge({
      workerEntryPath: "fixture",
      engineOptions: {},
      playtest: makePassingPlaytest(),
      aiRuntime: {
        releaseTurnPin: vi.fn(),
        disposeAll: vi.fn(async () => {}),
        runAgentTurn,
      } as unknown as DesktopAiRuntime,
    });

    const sentIpcMessages: Array<{ channel: string; payload: unknown }> = [];
    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame,
      send: (channel: string, payload: unknown) => {
        sentIpcMessages.push({ channel, payload });
      },
    });
    const ipcController = registerDesktopIpc({
      mainWindow: {
        isDestroyed: () => false,
        webContents: sender,
      } as unknown as BrowserWindow,
      worker: bridge,
      secretStore: new InMemorySecretStore(),
      managedProjectsRoot: path.join(hoisted.root, "managed"),
      isPackaged: false,
    });

    const workerEvents: SequencedStudioEvent[] = [];
    const unsubWorker = bridge.onEvent((ev) => workerEvents.push(ev));

    try {
      await bridge.start();
      const projectDir = path.join(hoisted.root, "managed", "wave3e-ipc-proj");
      await ipcController.authorizeProjectDir(projectDir);

      const createHandler = hoisted.handlers.get(IPC_CHANNELS.createProjectAtAuthorizedDir)!;
      const created = (await createHandler(
        { sender, senderFrame: frame },
        {
          targetDir: projectDir,
          name: "Wave3E IPC Project",
          engineId: "phaser-2d",
          skeletonId: "pixel-dash",
          autoBootstrapV1: false,
        },
      )) as StudioProjectSnapshot;

      const submitHandler = hoisted.handlers.get(IPC_CHANNELS.submitAgentTurn)!;
      const turnRes = (await submitHandler(
        { sender, senderFrame: frame },
        {
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          prompt: "Create deep-aaa neon skyline level",
          expectedRevision: 0,
          expectedCasVersion: created.pointers.casVersion,
          depthMode: "deep-aaa",
          turnToken: "desktop-deep-turn-1",
        },
      )) as { committed: boolean; errorMessage?: string };

      expect(turnRes.committed, turnRes.errorMessage).toBe(true);
      expect(receivedStageRoutings).toHaveLength(1);
      const routing = receivedStageRoutings[0]!;
      expect(routing).toBeDefined();
      expect(routing.stage).toBe("bootstrap-playable");
      expect(routing.deepCreationBudget?.mode).toBe("deep-aaa");
      expect(routing.boundedContextPrompt).toContain("soft 4–8 minute first-pass target");
      expect(routing.boundedContextPrompt).toContain("experienceProbe");
      expect(routing.boundedContextPrompt).not.toMatch(/60s|Stop when promotable/);
      expect(routing.boundedContextPrompt).not.toContain("\\n");
      const request = runAgentTurn.mock.calls[0]![0].request;
      expect(request.userPrompt).toMatch(/^Phase 1[\s\S]*Create deep-aaa neon skyline level$/);
      expect(request.userPrompt).not.toContain("mountOriginalThreeGame");
      expect(typeof routing.onStageReceipt).toBe("function");

      // Verify persisted stage receipt came back over MessagePort agent_stage_receipt
      const persisted = await loadCreationJobReceipt(projectDir);
      expect(persisted).not.toBeNull();
      expect(persisted!.stageReceipts?.[0]).toMatchObject({
        stage: "bootstrap-playable",
        status: "completed",
        actualModelId: "gpt-5.4",
        artifactDigestHex: (await bridge.call<StudioProjectSnapshot>("getProjectState")).revisions[0]!.artifactDigestHex,
      });

      // Verify typed liveStageProgressPush channel AND studioEventPush both fired
      const typedPushes = sentIpcMessages.filter(
        (m) => m.channel === IPC_CHANNELS.liveStageProgressPush,
      );
      expect(typedPushes.length).toBeGreaterThanOrEqual(2);
      const lastPush = typedPushes.at(-1)!.payload as {
        projectId: string;
        projectSessionId: string;
        snapshot: LiveStageProgressSnapshot;
      };
      expect(lastPush.projectId).toBe(created.project.projectId);
      expect(lastPush.projectSessionId).toBe(created.projectSessionId);
      expect(lastPush.snapshot.jobId).toBe(persisted!.jobId);

      // Pause / Resume / GetProgress / Cancel over real Desktop IPC with strict session enforcement
      const pauseHandler = hoisted.handlers.get(IPC_CHANNELS.pauseCreationJob)!;
      const resumeHandler = hoisted.handlers.get(IPC_CHANNELS.resumeCreationJob)!;
      const cancelHandler = hoisted.handlers.get(IPC_CHANNELS.cancelCreationJob)!;
      const progressHandler = hoisted.handlers.get(IPC_CHANNELS.getCreationJobProgress)!;

      // Reject non-main subframe and wrong projectSessionId
      await expect(
        pauseHandler(
          { sender, senderFrame: { url: frame.url } },
          { projectId: created.project.projectId, projectSessionId: created.projectSessionId },
        ),
      ).rejects.toThrow(/non-main subframe/);
      await expect(
        pauseHandler(
          { sender, senderFrame: frame },
          {
            projectId: created.project.projectId,
            projectSessionId: "00000000-0000-4000-8000-000000000000",
          },
        ),
      ).rejects.toThrow();

      const pauseRes = (await pauseHandler(
        { sender, senderFrame: frame },
        {
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          jobId: persisted!.jobId,
          reason: "Inspecting stage",
        },
      )) as { ok: boolean; paused?: boolean; snapshot?: LiveStageProgressSnapshot };
      expect(pauseRes.ok).toBe(true);
      expect(pauseRes.paused).toBe(true);
      expect(pauseRes.snapshot?.paused).toBe(true);

      const progRes = (await progressHandler(
        { sender, senderFrame: frame },
        {
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
        },
      )) as LiveStageProgressSnapshot | null;
      expect(progRes?.paused).toBe(true);

      const resumeRes = (await resumeHandler(
        { sender, senderFrame: frame },
        {
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          jobId: persisted!.jobId,
        },
      )) as { ok: boolean; paused?: boolean };
      expect(resumeRes.ok).toBe(true);
      expect(resumeRes.paused).toBe(false);

      const cancelRes = (await cancelHandler(
        { sender, senderFrame: frame },
        {
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          jobId: persisted!.jobId,
          reason: "Done refining",
        },
      )) as { ok: boolean; cancelled?: boolean };
      expect(cancelRes.ok).toBe(true);
      expect(cancelRes.cancelled).toBe(true);
      expect(workerEvents.some((e) => e.event.type === "live_stage_progress")).toBe(true);
    } finally {
      unsubWorker();
      ipcController.dispose();
      await bridge.stop();
      await rm(hoisted.root, { recursive: true, force: true });
    }
  }, 60_000);

  const seatbelt = process.env.PRESSMAKE_WAVE3E === "seatbelt" ||
    (process.env.PRESSMAKE_WAVE3E === undefined && process.platform === "darwin");
  it(`${seatbelt ? "[Seatbelt] dual-track" : "Environment"} assets isolate Pi history, verify actual actions and fence a blocked IPC pause`, async () => {
    hoisted.root = await mkdtemp(path.join(os.tmpdir(), "wave3e-stage-ipc-"));
    hoisted.attach = attachStudioHost;
    hoisted.handlers.clear();
    const secrets = new InMemorySecretStore();
    await secrets.setSecret("deepseek", "fixture-secret-one");
    await secrets.setSecret("google", "fixture-secret-two");
    const settingsFilePath = path.join(hoisted.root, "ai-settings.json");
    await writeFile(settingsFilePath, JSON.stringify({
      activeEngine: "pi-byok",
      byok: {
        presetId: "deepseek", providerId: "deepseek", modelId: "deepseek-v4-pro",
        providerProfiles: { deepseek: { modelId: "deepseek-v4-pro" }, google: { modelId: "gemini-4-hydrogen" } },
      },
    }));
    const aiRuntime = new DesktopAiRuntime(secrets, { settingsFilePath });
    const stamp = new Date().toISOString();
    const marker = "PREVIOUS_SESSION_" + crypto.randomUUID();
    const observed: Array<{ history: boolean; provider: string; bounded: boolean }> = [];
    const outputs: string[] = [];
    let operation: "read" | "write" | "assets" = "read";
    let capability: unknown;
    const actions: Array<{ action: string; ok: boolean }> = [];
    const stub = vi.spyOn(PiCodingSession.prototype, "run").mockImplementation(async function (this: PiCodingSession, req, emit) {
      const { provider, modelId, hostToolCallbacks } = (this as unknown as { options: PiCodingSessionOptions }).options;
      const messages = this.getInternalSessionManager().buildSessionContext().messages;
      observed.push({
        history: JSON.stringify([messages, req.userPrompt, req.systemPrompt]).includes(marker),
        provider, bounded: req.systemPrompt.includes("### Original Creator Prompt"),
      });
      if (req.stageRouting) {
        expect(req.userPrompt).not.toContain("Phase 1"); // All turns in this fixture follow v1.
        const invoke = async (args: Record<string, unknown>) => {
          const result = await executeUnifiedHostTool({
            workspaceDir: req.workspaceDir, ops: createRestrictedWorkspaceOps(req.workspaceDir),
            mode: "execute", toolSurface: "unified", callbacks: hostToolCallbacks!,
            ...(req.signal ? { signal: req.signal } : {}),
          }, "pressmake_asset", args);
          actions.push({ action: String(args.action), ok: result.ok });
          if (!result.ok) throw new Error(result.text);
          emit?.({
            type: "tool_finished", attemptId: req.attemptId, toolName: "pressmake_asset",
            callId: String(args.action), ok: true, durationMs: 1, timestamp: stamp,
          });
          return result.details;
        };
        if (operation === "read") {
          const args = { action: "library_search", query: marker };
          expect(resolveUnifiedToolDispatch("pressmake_asset", args)?.readOnly).toBe(true);
          await invoke(args);
          emit?.({
            type: "tool_finished", attemptId: req.attemptId, toolName: "unknown_mutator",
            callId: "unknown", ok: true, durationMs: 1, timestamp: stamp,
          });
        } else if (operation === "write") {
          await writeFile(path.join(req.workspaceDir, "src", "sky.ts"), "export const sky = 'blue';");
        } else {
          const road = await invoke({
            action: "compile_environment_asset", orderId: "road-123", slotId: "road-a",
            archetype: "road-corridor", originMode: "strict-original", track: "zero-blender",
            seed: 20260417, dimensionsMeters: { width: 14, height: 1, depth: 40 },
            styleIntent: "wet asphalt neon tokyo corridor", colliderKind: "spline-ribbon",
            strictZeroExternalAssets: true,
          });
          outputs.push(String(road?.outputDir));
          if (seatbelt) {
            const probe = await hostToolCallbacks!.blenderExecutor!.probeCapabilities({ verifySandbox: true });
            capability = { available: probe.available, version: probe.version, sandboxMode: probe.sandboxMode, gltf: probe.gltfExporterAvailable };
            expect(probe.sandboxMode).toBe("os-sandbox-verified");
            expect(probe.available).toBe(true);
            if (req.stageRouting.blenderCapability?.sandboxPolicyHash) {
              expect(probe.sandboxPolicyHash).toBe(req.stageRouting.blenderCapability.sandboxPolicyHash);
            }
            const lamp = await invoke({
              action: "run_blender_asset_job", jobId: "lamp-123", slotId: "lamp-a",
              mode: "parametric-library", originMode: "strict-original", recipeId: "street-prop-hero",
              recipeParams: { variant: "street-lamp" }, params: { heightMeters: 3.8, accentWarmth: 0.7 }, seed: 20260418,
              lodTargets: { lod0MaxTris: 12000, lod1MaxTris: 4000, lod2MaxTris: 1200, preserveArticulatedNodes: true },
              preserveNodes: ["Prop_Base", "Prop_Primary", "Prop_Detail"],
              wallClockLimitSec: 120, maxOutputBytes: 64 * 1024 * 1024, offlineOnly: true,
            });
            expect(lamp?.adoptedParams).toEqual({ variant: "street-lamp" });
            expect(lamp?.ignoredParams).toEqual(["accentWarmth", "heightMeters"]);
            outputs.push(String(lamp?.outputDir));
          }
        }
      }
      return {
        attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
        inputTokens: 3, outputTokens: 5, costUsd: 0, provider, modelId, finalText: "Finished.",
        snapshot: {
          formatVersion: 1, adapterKind: "pi-sdk", provider, modelId,
          headerJson: JSON.stringify({ type: "session", version: 3, id: "abc", timestamp: stamp, cwd: req.workspaceDir }),
          entriesJson: JSON.stringify([{ type: "message", id: "1", parentId: null, timestamp: stamp,
            message: { role: "user", content: marker + "x".repeat(60000), timestamp: Date.now() } }]),
          activeLeafId: "1", savedAt: stamp,
        },
      };
    });
    const bridge = new StudioWorkerBridge({
      workerEntryPath: "fixture", engineOptions: {}, playtest: makePassingPlaytest(), aiRuntime,
    });
    const sent: string[] = [];
    const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
    const sender = Object.assign(new EventEmitter(), {
      mainFrame: frame, send: (channel: string, payload: unknown) => {
        if (channel === IPC_CHANNELS.liveStageProgressPush || channel === IPC_CHANNELS.studioEventPush) {
          sent.push(JSON.stringify(payload));
        }
      },
    });
    const ipc = registerDesktopIpc({
      mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
      worker: bridge, secretStore: secrets, managedProjectsRoot: path.join(hoisted.root, "managed"), isPackaged: false,
    });
    const call = (channel: string, params: unknown) => hoisted.handlers.get(channel)!({ sender, senderFrame: frame }, params);
    const create = async (name: string) => {
      const targetDir = path.join(hoisted.root, "managed", name);
      await ipc.authorizeProjectDir(targetDir);
      const snap = await call(IPC_CHANNELS.createProjectAtAuthorizedDir, {
        name, targetDir, engineId: "phaser-2d", skeletonId: "pixel-dash", autoBootstrapV1: false,
      }) as StudioProjectSnapshot;
      return { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId };
    };
    try {
      await bridge.start();
      const ids = await create("first");
      const dir = path.join(hoisted.root, "managed", "first");
      const submit = async (depthMode?: string) => {
        const { pointers } = await bridge.call<StudioProjectSnapshot>("getProjectState");
        const result = await call(IPC_CHANNELS.submitAgentTurn, {
          ...ids, expectedRevision: pointers.previewRev ?? 0, expectedCasVersion: pointers.casVersion,
          turnToken: crypto.randomUUID(), prompt: "Improve the neon skyline", ...(depthMode ? { depthMode } : {}),
        }) as { committed: boolean; errorMessage?: string };
        const receipt = await loadCreationJobReceipt(dir);
        expect(result.committed, JSON.stringify({ operation, capability, actions, stages:
          receipt?.stageReceipts?.map(({ stage, status }) => ({ stage, status })), proofs: receipt?.blenderJobReceipts?.length,
        })).toBe(true);
      };
      await submit();
      await submit();
      expect(observed[1]).toMatchObject({ provider: "deepseek", history: true, bounded: false });
      await submit("auto-refine");
      await submit("deep-aaa");
      // Inferred stages stay on the creator's active account, even when another provider is available.
      expect(observed[2]).toEqual({ provider: "deepseek", history: false, bounded: true });
      expect(observed[3]).toEqual({ provider: "deepseek", history: false, bounded: true });
      // Read-only actions without changed source must fail the host proof check after publication.
      const unproven = await loadCreationJobReceipt(dir);
      expect(unproven?.stageReceipts?.map(r => [r.stage, r.status])).toEqual([
        ["targeted-refinement", "failed"], ["bootstrap-playable", "failed"],
      ]);
      operation = "write";
      await submit("deep-aaa");
      operation = "assets";
      await submit("deep-aaa");
      expect(outputs[0]).toMatch(/^assets\/env\/jobs\/road-a\/[a-f0-9]{64}$/);
      if (seatbelt) expect(outputs[1]).toMatch(/^assets\/blender\/jobs\/lamp-a\/[a-f0-9]{64}$/);
      const slots = JSON.parse(await readFile(path.join(dir, "assets", "slot-adoptions.json"), "utf8")).slots;
      expect(Object.keys(slots).sort()).toEqual(seatbelt ? ["lamp-a", "road-a"] : ["road-a"]);
      const receipt = await loadCreationJobReceipt(dir);
      expect(receipt?.stageReceipts?.find(s => s.stage === "asset-production")).toMatchObject({
        status: "completed", artifactDigestHex: expect.stringMatching(/^[0-9a-f]{64}$/),
      });
      expect((await bridge.call<StudioProjectSnapshot>("getProjectState")).pointers.casVersion).toBe(6);

      const prior = await readFile(path.join(dir, ".pressmake", "creation-job.json"));
      await withExclusiveWorkspaceLock(path.join(dir, ".pressmake", "cas", "locks"), dir, async () => {
        const pause = call(IPC_CHANNELS.pauseCreationJob, { ...ids, jobId: receipt!.jobId }).catch(() => ({ ok: false }));
        await new Promise(resolve => setTimeout(resolve, 50));
        sent.length = 0;
        const other = await create("second");
        expect(await pause).toMatchObject({ ok: false });
        expect(await call(IPC_CHANNELS.getCreationJobProgress, other)).toBeNull();
        expect(sent.every(payload => !payload.includes(receipt!.jobId))).toBe(true);
      });
      expect(await readFile(path.join(dir, ".pressmake", "creation-job.json"))).toEqual(prior);
    } finally {
      stub.mockRestore();
      ipc.dispose();
      await bridge.stop();
      await rm(hoisted.root, { recursive: true, force: true, maxRetries: 3 });
    }
  }, 90_000);
});
