import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { describe, expect, it, vi } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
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
        const receipt = stageRouting
          ? StageExecutionReceiptSchema.parse({
              stage: stageRouting.stage,
              status: "completed",
              assignedProviderId: "openai",
              assignedModelId: "gpt-5.4",
              actualProviderId: "openai",
              actualModelId: "gpt-5.4",
              inputTokens: 900,
              outputTokens: 320,
              estimatedCostUsd: 0.031,
              wallTimeMs: 1420,
              artifactDigestHex: "b".repeat(64),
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
      expect(routing.boundedContextPrompt).toContain("neon skyline");
      expect(typeof routing.onStageReceipt).toBe("function");

      // Verify persisted stage receipt came back over MessagePort agent_stage_receipt
      const persisted = await loadCreationJobReceipt(projectDir);
      expect(persisted).not.toBeNull();
      expect(persisted!.stageReceipts?.[0]).toMatchObject({
        stage: "bootstrap-playable",
        status: "completed",
        actualModelId: "gpt-5.4",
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
});
