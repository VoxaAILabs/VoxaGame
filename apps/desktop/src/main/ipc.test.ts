import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MessagePort } from "node:worker_threads";
import type { BrowserWindow } from "electron";
import { CodexCodingSession, type CodexCodingSessionOptions, type MediaJobReadyNotice } from "@pressmake/agent";
import { encodePngRgba, extractChatHistoryFromSnapshot, generateProceduralGlbBuffer, optimizeGlbZeroBlender } from "@pressmake/core";
import { buildSkinnedHumanoidGlb } from "@pressmake/core/test-fixtures";
import * as godot from "@pressmake/engine-godot-4";
import { PLAYTEST_SUITE_VERSION, type CodingRunRequest, type RuntimeEvent } from "@pressmake/protocol";
import { computeTrackedSourceDigest, sha256Hex } from "@pressmake/protocol/node";
import {
  CloudflarePagesDeployAdapter,
  DEFAULT_CLOUDFLARE_API_BASE,
  EncryptedFileSecretStore,
  InMemorySecretStore,
  buildDeterministicZip,
  extractZipEntries,
  type SecretCipherBackend,
} from "@pressmake/studio-host/main";
import { StudioHost, renameInactiveProjectAtDirOp, type RenameInactiveProjectRequest, type StudioProjectSnapshot } from "@pressmake/studio-host";
import { expect, it, vi } from "vitest";
import * as destination from "../../../../packages/studio-host/src/export-destination.js";
import { exportGodotDesktopOp } from "../../../../packages/studio-host/src/host/godot-ops.js";
import { CLOUD_IPC_CHANNELS, IPC_CHANNELS, WORKBENCH_ORIGIN, type MainToWorkerRpcRequest } from "../shared/ipc-contract.js";
import { attachStudioHost } from "../worker/studio-worker.js";
import { DesktopAiRuntime } from "./ai-runtime.js";
import { CLOUD_SESSION_SECRET_KEY } from "./cloud-auth-manager.js";
import { DesktopGodotService } from "./godot-service.js";
import { MAX_COVER_PNG_OUTPUT_BYTES, processProjectCoverPng } from "./diagnostics.js";
import { MAX_MODEL3D_REFERENCE_IMAGE_BYTES, model3dRequestSchema, registerDesktopIpc } from "./ipc.js";
import { RecentProjectsStore, listAllProjects } from "./recent-projects.js";
import type { FrameSubscriptionNativeImage } from "./stage-capture.js";
import { ENSURE_V1_BOOTSTRAPPED_RPC_TIMEOUT_MS, StudioWorkerBridge } from "./worker-bridge.js";

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
const forkWorker = vi.hoisted(() => vi.fn());
const trashItemMock = vi.hoisted(() => vi.fn(async (_target: string) => {}));
const showItemInFolderMock = vi.hoisted(() => vi.fn((_target: string) => {}));
const launchGodotEditorMock = vi.hoisted(() => vi.fn());
const getAppPathMock = vi.hoisted(() => vi.fn());
const showOpenDialogMock = vi.hoisted(() => vi.fn());
const showSaveDialogMock = vi.hoisted(() => vi.fn());
const writeClipboardMock = vi.hoisted(() => vi.fn());
const glbInspection = vi.hoisted(() => ({ beforeNext: undefined as (() => Promise<void>) | undefined }));
vi.mock("@pressmake/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@pressmake/core")>();
  return {
    ...actual,
    assessGlbRuntimeIntakeAsync: async (...args: Parameters<typeof actual.assessGlbRuntimeIntakeAsync>) => {
      const before = glbInspection.beforeNext;
      glbInspection.beforeNext = undefined;
      if (before) await before();
      return actual.assessGlbRuntimeIntakeAsync(...args);
    },
  };
});
vi.mock("@pressmake/engine-godot-4", async (importOriginal) => ({
  ...await importOriginal<typeof import("@pressmake/engine-godot-4")>(),
  launchGodotEditor: launchGodotEditorMock,
}));
vi.mock("electron", async () => ({
  MessageChannelMain: (await import("node:worker_threads")).MessageChannel,
  utilityProcess: { fork: forkWorker },
  app: {
    getPath: (name: string) => getAppPathMock(name) ?? os.tmpdir(),
    getPreferredSystemLanguages: () => ["fr-FR", "zh-CN"],
  },
  dialog: { showSaveDialog: showSaveDialogMock, showOpenDialog: showOpenDialogMock },
  clipboard: { writeText: writeClipboardMock },
  shell: {
    trashItem: trashItemMock,
    showItemInFolder: showItemInFolderMock,
  },
  ipcMain: {
    handle: (channel: string, handler: Handler) => handlers.set(channel, handler),
    removeHandler: (channel: string) => handlers.delete(channel),
  },
}));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

function godotStatus(executablePath: string) {
  return {
    available: true,
    found: true,
    version: "4.7.2.stable.official",
    executablePath,
    configuredPath: executablePath,
    problem: null,
    webTemplatesInstalled: true,
    selfContained: false,
  };
}

it.each([undefined, false, true])("reports offline verification only when enabled (%s)", async (offlineVerification) => {
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: os.tmpdir(),
    isPackaged: false,
    ...(offlineVerification === undefined ? {} : { offlineVerification }),
  });
  try {
    const getDesktopInfo = handlers.get(IPC_CHANNELS.getDesktopInfo)!;
    const info = await getDesktopInfo({ sender, senderFrame: frame });
    const readLanguage = handlers.get(IPC_CHANNELS.getSystemLanguage)!;
    await expect(readLanguage({ sender, senderFrame: frame })).resolves.toBe("en-US");
    await expect(readLanguage({ sender, senderFrame: { url: frame.url } })).rejects.toThrow(/non-main subframe/);
    if (offlineVerification) {
      expect(info).toHaveProperty("offlineVerification", true);
    } else {
      expect(info).not.toHaveProperty("offlineVerification");
    }
    await expect(getDesktopInfo({ sender, senderFrame: { url: frame.url } })).rejects.toThrow(/non-main subframe/);
  } finally {
    controller.dispose();
  }
});

it("binds draft preview IPC to the active session and stops late origins from being authorized", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-draft-ipc-"));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame, isDestroyed: () => false,
    beginFrameSubscription: vi.fn(), endFrameSubscription: vi.fn(),
  });
  const projectSessionId = "11111111-1111-4111-8111-111111111111";
  const req = { projectId: "proj-draft", projectSessionId };
  const invoke = (channel: string, args: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, args);
  const loopback = "http://127.0.0.1:39691";
  const reply = {
    ...req, isDraft: true, draftId: "draft-1", baseUrl: loopback, origin: loopback,
    frameAncestorsOrigin: WORKBENCH_ORIGIN,
  };
  const response = gate();
  let startDraft = async () => reply;
  const call = vi.fn(async (method: string, args?: { accept?: boolean }) => {
    if (method === "openProject") return {
      project: { projectId: req.projectId, name: "Draft", engineId: "phaser-2d", skeletonId: "cozy-garden", createdAt: "2026-01-01" },
      projectSessionId, workspaceDir: root,
    };
    if (method === "startDraftPreview") return startDraft();
    if (method === "settleDraftPreview") return Boolean(args?.accept);
    if (method === "stopDraftPreview") return { ok: true, stoppedActiveDraft: true };
    throw new Error(`Unexpected method ${method}`);
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(), isPackaged: false, managedProjectsRoot: root,
  });
  try {
    await controller.authorizeProjectDir(root);
    await invoke(IPC_CHANNELS.openProject, { projectDir: root });
    await expect(invoke(IPC_CHANNELS.startDraftPreview, { ...req, projectSessionId: crypto.randomUUID() }))
      .rejects.toThrow(/session has changed/i);
    await expect(handlers.get(IPC_CHANNELS.stopDraftPreview)!({ sender, senderFrame: { ...frame } }, req))
      .rejects.toThrow(/non-main subframe/i);
    await expect(invoke(IPC_CHANNELS.startDraftPreview, { ...req, frameAncestorsOrigin: "https://example.com" })).rejects.toThrow();
    startDraft = async () => ({ ...reply, baseUrl: "http://127.0.0.1:39691/other", origin: loopback });
    await expect(invoke(IPC_CHANNELS.startDraftPreview, req)).rejects.toThrow(/draft preview origin/);
    expect(controller.getActivePreviewOrigin()).toBeNull();

    startDraft = async () => reply;
    await expect(invoke(IPC_CHANNELS.startDraftPreview, req)).resolves.toMatchObject(reply);
    expect(call).toHaveBeenCalledWith("startDraftPreview", { ...req, frameAncestorsOrigin: WORKBENCH_ORIGIN });
    expect(controller.getActivePreviewOrigin()).toBe(loopback);
    const stagedOrigin = "http://127.0.0.1:39692";
    const stagedRequest = { ...req, candidateId: crypto.randomUUID(), deferActivation: true };
    const settled = { ...req, draftGeneration: 24, accept: false };
    const prepared = { ...reply, draftId: stagedRequest.candidateId, candidateId: stagedRequest.candidateId,
      turnToken: "live", artifactDigestHex: "a".repeat(64), bridgeNonce: "b".repeat(48), baseRevision: null,
      draftGeneration: 24, baseUrl: stagedOrigin, origin: stagedOrigin };
    startDraft = async () => ({ ...prepared, candidateId: crypto.randomUUID() });
    await expect(invoke(IPC_CHANNELS.startDraftPreview, stagedRequest)).rejects.toThrow(/mismatched/);
    startDraft = async () => prepared;
    await expect(invoke(IPC_CHANNELS.startDraftPreview, { ...stagedRequest, expectedBaseRevision: 2 })).rejects.toThrow(/mismatched/);
    expect(controller.getPendingPreviewOrigin()).toBeNull();
    expect(controller.getActivePreviewOrigin()).toBe(loopback);
    await invoke(IPC_CHANNELS.startDraftPreview, stagedRequest);
    expect(controller.getActivePreviewOrigin()).toBe(loopback);
    expect(controller.getPendingPreviewOrigin()).toBe(stagedOrigin);
    await expect(invoke(IPC_CHANNELS.settleDraftPreview, { ...settled, draftGeneration: 23 })).resolves.toBe(false);
    expect(controller.getPendingPreviewOrigin()).toBe(stagedOrigin);
    await expect(invoke(IPC_CHANNELS.settleDraftPreview, settled)).resolves.toBe(false);
    expect(controller.getPendingPreviewOrigin()).toBeNull();
    expect(controller.getActivePreviewOrigin()).toBe(loopback);
    await invoke(IPC_CHANNELS.startDraftPreview, stagedRequest);
    await expect(invoke(IPC_CHANNELS.settleDraftPreview, { ...settled, accept: true })).resolves.toBe(true);
    expect(controller.getActivePreviewOrigin()).toBe(stagedOrigin);
    await invoke(IPC_CHANNELS.startStageFrameCapture, {
      ...req, captureId: crypto.randomUUID(), rect: { x: 0, y: 0, width: 640, height: 360 },
    });

    startDraft = async () => {
      await response.promise;
      return reply;
    };
    const pending = invoke(IPC_CHANNELS.startDraftPreview, req);
    await invoke(IPC_CHANNELS.stopDraftPreview, req);
    expect(sender.endFrameSubscription).toHaveBeenCalledOnce();
    expect(controller.getActivePreviewOrigin()).toBeNull();
    response.release();
    await expect(pending).rejects.toThrow(/superseded/);
    expect(controller.getActivePreviewOrigin()).toBeNull();
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("authorizes native capture only for an active preview and releases it on stop, switch, close and active deletion", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-stage-capture-ipc-"));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const subscribe = vi.fn<(_dirty: boolean, deliver: (image: FrameSubscriptionNativeImage) => void) => void>();
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame, isDestroyed: () => false, getZoomFactor: () => 1, send: vi.fn(),
    beginFrameSubscription: subscribe, endFrameSubscription: vi.fn(),
  });
  const mainWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => false, getContentSize: () => [640, 360], webContents: sender,
  });
  const req = { projectId: "clip-project", projectSessionId: crypto.randomUUID() };
  const rect = { x: 0, y: 0, width: 640, height: 360 };
  const workspaceDir = path.join(root, "clip-project");
  const origin = "http://127.0.0.1:31123";
  const closeEntered = gate();
  const releaseClose = gate();
  let holdClose = false;
  const call = vi.fn(async (method: string) => {
    if (method === "openProject") return {
      workspaceDir, projectSessionId: req.projectSessionId,
      project: { projectId: req.projectId, name: "Clips", engineId: "phaser-2d", skeletonId: "cozy-garden" },
    };
    if (method === "startPreview") return { ...req, origin };
    if (method === "closeProject" && holdClose) {
      closeEntered.release();
      await releaseClose.promise;
    }
    return { ok: true };
  });
  const controller = registerDesktopIpc({
    mainWindow: mainWindow as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(), managedProjectsRoot: root, isPackaged: false,
  });
  const invoke = (channel: string, args?: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, args);
  const start = (options?: { captureId?: string; fps?: number }) =>
    invoke(IPC_CHANNELS.startStageFrameCapture, { ...req, captureId: crypto.randomUUID(), rect, ...options });
  const open = () => invoke(IPC_CHANNELS.openProject, { projectDir: workspaceDir });
  const preview = () => invoke(IPC_CHANNELS.startPreview, req);
  try {
    await mkdir(path.join(workspaceDir, ".pressmake"), { recursive: true });
    await writeFile(path.join(workspaceDir, ".pressmake", "project.json"), JSON.stringify({
      projectId: req.projectId, name: "Clips", engineId: "phaser-2d", skeletonId: "cozy-garden",
    }));
    await open();
    await expect(start()).rejects.toThrow(/no active stage preview/i);
    await preview();
    await expect(start({ fps: 31 })).rejects.toThrow();
    const captureId = crypto.randomUUID();
    await expect(start({ captureId, fps: 24 })).resolves.toMatchObject({ captureId, fps: 24 });
    const image = {
      getSize: () => ({ width: 640, height: 360 }),
      toJPEG: () => new Uint8Array([1, 2, 3]),
    } as FrameSubscriptionNativeImage;
    const pushFrame = subscribe.mock.calls.at(-1)![1];
    pushFrame(image);
    expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.stageFramePush, expect.objectContaining({ captureId, seq: 1 }));
    await expect(invoke(IPC_CHANNELS.ackStageFrameCapture, { captureId, seq: 2 })).resolves.toEqual({ acked: false });
    await expect(invoke(IPC_CHANNELS.ackStageFrameCapture, { captureId, seq: 1 })).resolves.toEqual({ acked: true });
    await expect(invoke(IPC_CHANNELS.ackStageFrameCapture, { captureId, seq: 1 })).resolves.toEqual({ acked: false });
    await expect(invoke(IPC_CHANNELS.updateStageFrameCaptureRect, { captureId, rect: null }))
      .resolves.toEqual({ updated: true });
    await expect(invoke(IPC_CHANNELS.stopStageFrameCapture, { captureId })).resolves.toMatchObject({
      stopped: true, stats: { deliveredFrames: 1, measuredFps: expect.any(Number), inFlight: 0 },
    });

    await start();
    await invoke(IPC_CHANNELS.stopPreview);
    await expect(start()).rejects.toThrow(/no active stage preview/i);
    await preview();
    await start();
    await open();
    await expect(start()).rejects.toThrow(/no active stage preview/i);
    await preview();
    await start();
    await invoke(IPC_CHANNELS.closeProject);
    await open();
    await preview();
    await start();
    mainWindow.emit("closed");
    expect(sender.endFrameSubscription).toHaveBeenCalledTimes(5);

    await start();
    holdClose = true;
    const deleting = invoke(IPC_CHANNELS.deleteProject, { workspaceDir, projectId: req.projectId, mode: "trash" });
    await closeEntered.promise;
    expect(sender.endFrameSubscription).toHaveBeenCalledTimes(6);
    await expect(start()).rejects.toThrow(/active project is closing/i);
    releaseClose.release();
    await expect(deleting).resolves.toMatchObject({ ok: true, closedActive: true });
  } finally {
    releaseClose.release();
    controller.dispose();
    trashItemMock.mockClear();
    await rm(root, { recursive: true, force: true });
  }
});

it("drains an inactive project's editor before trash, retries failed stops, and serializes editor launches against deletion", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot-delete-"));
  const dirA = path.join(root, "a");
  const dirB = path.join(root, "b");
  const sessionA = "11111111-1111-4111-8111-111111111111";
  const sessionB = "22222222-2222-4222-8222-222222222222";
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);

  const call = vi.fn(async (method: string, req?: { projectDir?: string }) => {
    if (method === "openProject") {
      const isA = req?.projectDir === dirA;
      return {
        project: {
          projectId: isA ? "proj-a" : "proj-b",
          name: isA ? "A" : "B",
          engineId: "godot-4",
          skeletonId: "lantern-hopper",
        },
        projectSessionId: isA ? sessionA : sessionB,
        workspaceDir: req?.projectDir,
      };
    }
    if (method === "closeProject") return { ok: true };
    throw new Error("Unexpected Worker call: " + method);
  });
  const godotService = new DesktopGodotService(path.join(root, "godot.json"));
  vi.spyOn(godotService, "probeStatus").mockResolvedValue(godotStatus(path.join(root, "godot")));
  const launchEntered = gate();
  const releaseLaunch = gate();
  const trashEntered = gate();
  const releaseTrash = gate();
  const stop = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Editor did not exit"));
  launchGodotEditorMock.mockImplementationOnce(async () => {
    launchEntered.release();
    await releaseLaunch.promise;
    return { pid: 9876, stop };
  });
  trashItemMock.mockClear();
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    godotService,
    isPackaged: false,
  });
  const openEditor = (projectId: string, projectSessionId: string) =>
    invoke(IPC_CHANNELS.openProjectInGodot, { projectId, projectSessionId });
  const trash = (workspaceDir: string, projectId: string) =>
    invoke(IPC_CHANNELS.deleteProject, { workspaceDir, projectId, mode: "trash" });
  try {
    for (const [dir, projectId] of [[dirA, "proj-a"], [dirB, "proj-b"]] as const) {
      await mkdir(path.join(dir, ".pressmake"), { recursive: true });
      await writeFile(path.join(dir, ".pressmake", "project.json"), JSON.stringify({
        projectId, name: projectId, engineId: "godot-4", skeletonId: "lantern-hopper",
      }));
    }
    await invoke(IPC_CHANNELS.openProject, { projectDir: dirA });
    const launching = openEditor("proj-a", sessionA);
    await launchEntered.promise;
    const switching = invoke(IPC_CHANNELS.openProject, { projectDir: dirB });
    const deleting = trash(dirA, "proj-a");
    const rejected = expect(deleting).rejects.toThrow("Editor did not exit");
    expect(trashItemMock).not.toHaveBeenCalled();
    releaseLaunch.release();
    await launching;
    await switching;
    await rejected;
    expect(stop).toHaveBeenCalledOnce();
    expect(trashItemMock).not.toHaveBeenCalled();

    expect(await trash(dirA, "proj-a")).toMatchObject({ ok: true, closedActive: false });
    expect(stop).toHaveBeenCalledTimes(2);
    expect(call).not.toHaveBeenCalledWith("closeProject");
    expect(trashItemMock).toHaveBeenCalledWith(await realpath(dirA));

    trashItemMock.mockImplementationOnce(async () => {
      trashEntered.release();
      await releaseTrash.promise;
    });
    const deletingActive = trash(dirB, "proj-b");
    await trashEntered.promise;
    const queuedEditor = openEditor("proj-b", sessionB);
    const noEditor = expect(queuedEditor).rejects.toThrow(/not the active project/i);
    expect(launchGodotEditorMock).toHaveBeenCalledOnce();
    releaseTrash.release();
    expect(await deletingActive).toMatchObject({ ok: true, closedActive: true });
    await noEditor;
    expect(launchGodotEditorMock).toHaveBeenCalledOnce();
  } finally {
    releaseLaunch.release();
    releaseTrash.release();
    controller.dispose();
    launchGodotEditorMock.mockReset();
    trashItemMock.mockClear();
    await rm(root, { recursive: true, force: true });
  }
});

it("returns probe and save generations so a stale probe cannot overwrite the worker's newer Godot configuration", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot-generations-"));
  const service = new DesktopGodotService(path.join(root, "godot.json"));
  const oldPath = path.join(root, "old-godot");
  const newPath = path.join(root, "new-godot");
  const probeEntered = gate();
  const releaseProbe = gate();
  vi.spyOn(service, "probeStatus").mockImplementation(async (overridePath) => {
    if (overridePath !== undefined) return godotStatus(overridePath);
    probeEntered.release();
    await releaseProbe.promise;
    return godotStatus(oldPath);
  });
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);
  const call = vi.fn(async () => ({}));
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    godotService: service,
    isPackaged: false,
  });
  try {
    const startup = controller.probeGodotOnStartup();
    const probing = invoke(IPC_CHANNELS.probeGodotStatus);
    await probeEntered.promise;
    const saved = await invoke(IPC_CHANNELS.saveGodotPath, { godotPath: newPath });
    expect(saved).toMatchObject({ generation: 2, configuredPath: newPath });
    releaseProbe.release();
    await startup;
    expect(await probing).toMatchObject({ generation: 1, configuredPath: oldPath });
    expect(call.mock.calls).toEqual([["setGodotPath", { godotPath: newPath }]]);
  } finally {
    releaseProbe.release();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each(["disposed", "closed"] as const)("ignores a deferred Godot startup result after the window is %s", async (reason) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-godot-shutdown-"));
  const entered = gate();
  const pending = gate();
  const service = new DesktopGodotService(path.join(root, "godot.json"));
  vi.spyOn(service, "probeStatus").mockImplementation(async () => {
    entered.release();
    await pending.promise;
    return godotStatus(path.join(root, "godot"));
  });
  let destroyed = false;
  const call = vi.fn(async () => ({}));
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => destroyed } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    godotService: service,
    isPackaged: false,
  });
  try {
    const startup = controller.probeGodotOnStartup();
    await entered.promise;
    if (reason === "disposed") controller.dispose();
    else destroyed = true;
    pending.release();
    await startup;
    expect(call).not.toHaveBeenCalled();
  } finally {
    pending.release();
    controller.dispose();
    await service.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("redacts desktop assistant deltas across interleaved tool events", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ai-ipc-"));
  const secret = "fixture-other-provider-8910";
  const secretStore = new InMemorySecretStore();
  const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath: path.join(root, "ai.json") });
  const timestamp = new Date().toISOString();
  const attemptId = "att-desktop-redact";
  const run = vi.spyOn(CodexCodingSession.prototype, "run").mockImplementationOnce(async (_req, emit) => {
    const base = { attemptId, timestamp };
    const tool = { ...base, callId: "tool-1", toolName: "fixture-tool" };
    emit?.({ ...base, type: "assistant_delta", text: "before " + secret.slice(0, 7) });
    emit?.({ ...tool, type: "tool_started" });
    emit?.({ ...base, type: "assistant_delta", text: secret.slice(7, 13) });
    emit?.({ ...tool, type: "tool_finished", ok: false, durationMs: 1, errorMessage: secret });
    emit?.({ ...base, type: "assistant_delta", text: secret.slice(13) + " after" });
    return {
      attemptId,
      disposition: "settled",
      settled: true,
      cancelled: false,
      finalText: "before " + secret + " after",
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      provider: "codex-cli",
      modelId: "fixture",
      snapshot: await new CodexCodingSession().exportSnapshot(),
    };
  });
  try {
    await secretStore.setSecret("custom-openai", secret);
    await runtime.saveSettings({ activeEngine: "codex-cli", codex: { enabled: true } });
    const events: RuntimeEvent[] = [];
    const result = await runtime.runAgentTurn({
      project: {
        projectId: "proj-desktop-redact",
        name: "Fixture",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        servingProfile: "standard-static",
        createdAt: timestamp,
      },
      request: {
        attemptId,
        command: {
          commandId: "cmd-desktop-redact",
          projectId: "proj-desktop-redact",
          expectedRevision: 1,
          expectedCasVersion: 1,
          workerEpoch: 1,
          kind: "edit",
          prompt: "Check tool output",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: timestamp,
        },
        workspaceDir: root,
        systemPrompt: "Game agent",
        userPrompt: "Check tool output",
      },
    }, (event) => events.push(event), new AbortController().signal);

    // Safe prose ("before ") streams immediately with zero lag while the secret spanning tool events stays redacted.
    expect(events.map((event) => event.type)).toEqual(["assistant_delta", "tool_started", "tool_finished", "assistant_delta"]);
    expect(events[2]).toMatchObject({ errorMessage: "[REDACTED_SECRET]" });
    const streamedText = events
      .filter((event): event is Extract<RuntimeEvent, { type: "assistant_delta" }> => event.type === "assistant_delta")
      .map((event) => event.text)
      .join("");
    expect(streamedText).toBe("before [REDACTED_SECRET] after");
    expect(streamedText).not.toContain(secret);
    expect(result.finalText).toBe("before [REDACTED_SECRET] after");
  } finally {
    run.mockRestore();
    await runtime.disposeAll();
    await rm(root, { recursive: true, force: true });
  }
});

it("applies open A, queued close, and open B in IPC invocation order", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-"));
  const dirA = path.join(root, "a");
  const dirB = path.join(root, "b");
  const sessionA = "11111111-1111-4111-8111-111111111111";
  const sessionB = "22222222-2222-4222-8222-222222222222";
  const mainFrame = { url: `${WORKBENCH_ORIGIN}/index.html` };
  const sender = { mainFrame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: mainFrame }, ...args);
  let markOpenAStarted!: () => void;
  const openAStarted = new Promise<void>((resolve) => { markOpenAStarted = resolve; });
  let releaseOpenA!: () => void;
  const openAHeld = new Promise<void>((resolve) => { releaseOpenA = resolve; });
  const call = vi.fn(async (method: string, req?: { projectDir?: string }) => {
    if (method === "openProject") {
      const isA = req?.projectDir === dirA;
      if (isA) {
        markOpenAStarted();
        await openAHeld;
      }
      return {
        project: { projectId: isA ? "proj-a" : "proj-b" },
        projectSessionId: isA ? sessionA : sessionB,
        workspaceDir: req?.projectDir,
      };
    }
    if (method === "closeProject") return { ok: true };
    if (method === "startPreview") return { projectSessionId: sessionB, origin: "http://127.0.0.1:45678" };
    throw new Error(`Unexpected Worker call: ${method}`);
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    isPackaged: false,
  });
  try {
    await Promise.all([mkdir(dirA), mkdir(dirB)]);
    const openA = invoke(IPC_CHANNELS.openProject, { projectDir: dirA, autoBootstrapV1: false });
    await openAStarted;
    const close = invoke(IPC_CHANNELS.closeProject);
    const openB = invoke(IPC_CHANNELS.openProject, { projectDir: dirB, autoBootstrapV1: false });
    releaseOpenA();

    const [a, closed, b] = await Promise.all([openA, close, openB]);
    expect(a).toMatchObject({ projectSessionId: sessionA });
    expect(closed).toEqual({ ok: true });
    expect(b).toMatchObject({ projectSessionId: sessionB });
    expect(call.mock.calls.map(([method, req]) => [method, req?.projectDir])).toEqual([
      ["openProject", dirA],
      ["closeProject", undefined],
      ["openProject", dirB],
    ]);
    await expect(invoke(IPC_CHANNELS.startPreview, {
      projectId: "proj-b",
      projectSessionId: sessionB,
    })).resolves.toMatchObject({ projectSessionId: sessionB });
    expect(controller.getActivePreviewOrigin()).toBe("http://127.0.0.1:45678");
  } finally {
    releaseOpenA();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("enforces safe project deletion boundaries, closes active project before trashItem, and lists all 3 engines", async () => {
  trashItemMock.mockReset();
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-del-"));
  const managedRoot = path.join(root, "managed");
  const validProjDir = path.join(managedRoot, "valid-proj");
  const nonProjDir = path.join(managedRoot, "not-a-project");
  const unauthorizedDir = path.join(root, "outside-proj");
  const sessionId = "33333333-3333-4333-8333-333333333333";
  const mainFrame = { url: `${WORKBENCH_ORIGIN}/index.html` };
  const sender = { mainFrame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: mainFrame }, ...args);

  const call = vi.fn(async (method: string, req?: { projectDir?: string }) => {
    if (method === "openProject") {
      return {
        project: {
          projectId: "proj-del",
          name: "Delete Me",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          createdAt: new Date().toISOString(),
        },
        pointers: { updatedAt: new Date().toISOString() },
        projectSessionId: sessionId,
        workspaceDir: req?.projectDir,
      };
    }
    if (method === "closeProject") return { ok: true };
    throw new Error(`Unexpected Worker call: ${method}`);
  });

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: managedRoot,
    isPackaged: false,
  });

  try {
    await mkdir(path.join(validProjDir, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(validProjDir, ".pressmake", "project.json"),
      JSON.stringify({ projectId: "proj-del", name: "Delete Me", engineId: "phaser-2d", skeletonId: "sunlit-cove" }),
    );
    await mkdir(nonProjDir, { recursive: true });
    await mkdir(path.join(unauthorizedDir, ".pressmake"), { recursive: true });
    await writeFile(path.join(unauthorizedDir, ".pressmake", "project.json"), "{}");

    const catalog = (await invoke(IPC_CHANNELS.listEngineCatalog)) as Array<{ engineId: string }>;
    expect(catalog.map((e) => e.engineId)).toEqual(["phaser-2d", "three-3d", "godot-4"]);

    // 1. Refuse deleting managedProjectsRoot itself
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: managedRoot, mode: "trash" }),
    ).rejects.toThrow(/managed projects root/i);

    // 2. Refuse deleting unauthorized external directory
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: unauthorizedDir, mode: "trash" }),
    ).rejects.toThrow(/unauthorized/i);

    // 3. Refuse deleting a folder inside managedRoot lacking .pressmake/project.json
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: nonProjDir, mode: "trash" }),
    ).rejects.toThrow();
    expect(trashItemMock).not.toHaveBeenCalled();

    // 4. Deleting active valid project closes it first, then calls shell.trashItem
    await invoke(IPC_CHANNELS.openProject, { projectDir: validProjDir, autoBootstrapV1: false });
    const delRes = await invoke(IPC_CHANNELS.deleteProject, {
      workspaceDir: validProjDir,
      projectId: "proj-del",
      mode: "trash",
    });
    expect(delRes).toEqual({ ok: true, mode: "trash", closedActive: true });
    expect(call).toHaveBeenCalledWith("closeProject");
    expect(trashItemMock).toHaveBeenCalledTimes(1);

    // 5. remove_recent mode never invokes shell.trashItem
    trashItemMock.mockClear();
    const rmRecent = await invoke(IPC_CHANNELS.deleteProject, {
      workspaceDir: unauthorizedDir,
      mode: "remove_recent",
    });
    expect(rmRecent).toEqual({ ok: true, mode: "remove_recent", closedActive: false });
    expect(trashItemMock).not.toHaveBeenCalled();

    // 6. P0-3: Invalid JSON marker, mismatched projectId, and closeProject failure MUST abort BEFORE trashItem!
    const badJsonProj = path.join(managedRoot, "BadJson-Proj");
    await mkdir(path.join(badJsonProj, ".pressmake"), { recursive: true });
    await writeFile(path.join(badJsonProj, ".pressmake", "project.json"), "{not-valid-json", "utf8");
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: badJsonProj, mode: "trash" }),
    ).rejects.toThrow(/invalid/i);
    expect(trashItemMock).not.toHaveBeenCalled();

    const mixedCaseProj = path.join(managedRoot, "CamelCase-Proj");
    await mkdir(path.join(mixedCaseProj, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(mixedCaseProj, ".pressmake", "project.json"),
      JSON.stringify({ projectId: "proj-real-id", name: "Camel Case", engineId: "phaser-2d", skeletonId: "sunlit-cove" }),
    );
    await expect(
      invoke(IPC_CHANNELS.deleteProject, {
        workspaceDir: mixedCaseProj,
        projectId: "proj-wrong-id",
        mode: "trash",
      }),
    ).rejects.toThrow(/mismatch/i);
    expect(trashItemMock).not.toHaveBeenCalled();

    // Simulate closeProject timeout/failure on active project -> MUST NOT trash!
    call.mockImplementationOnce(async (method: string, req?: { projectDir?: string }) => {
      if (method === "openProject") {
        return {
          project: {
            projectId: "proj-real-id",
            name: "Camel Case",
            engineId: "phaser-2d",
            skeletonId: "sunlit-cove",
            createdAt: new Date().toISOString(),
          },
          pointers: { updatedAt: new Date().toISOString() },
          projectSessionId: sessionId,
          workspaceDir: req?.projectDir,
        };
      }
      throw new Error(`Unexpected: ${method}`);
    });
    await invoke(IPC_CHANNELS.openProject, { projectDir: mixedCaseProj, autoBootstrapV1: false });
    call.mockImplementationOnce(async (method: string) => {
      if (method === "closeProject") throw new Error("closeProject timed out");
      throw new Error(`Unexpected: ${method}`);
    });
    call.mockImplementationOnce(async () => null); // getProjectState recovery check
    await expect(
      invoke(IPC_CHANNELS.deleteProject, {
        workspaceDir: mixedCaseProj,
        projectId: "proj-real-id",
        mode: "trash",
      }),
    ).rejects.toThrow(/close active project/i);
    expect(trashItemMock).not.toHaveBeenCalled();

    // Once closeProject succeeds, trashItem receives exact real filesystem casing!
    await invoke(IPC_CHANNELS.deleteProject, {
      workspaceDir: mixedCaseProj,
      projectId: "proj-real-id",
      mode: "trash",
    });
    expect(trashItemMock).toHaveBeenCalledTimes(1);
    expect(trashItemMock.mock.calls[0]?.[0]).toContain("CamelCase-Proj");

    // 7. P1-3: Projects Hub prefers authoritative SQLite ledger name over stale project.json mirror!
    const { LocalLedger } = await import("@pressmake/core");
    const ledgerSyncProj = path.join(managedRoot, "ledger-name-proj");
    await mkdir(path.join(ledgerSyncProj, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(ledgerSyncProj, ".pressmake", "project.json"),
      JSON.stringify({ projectId: "proj-ledger-name", name: "Stale Mirror Name", engineId: "phaser-2d", skeletonId: "sunlit-cove" }),
    );
    const ldb = new LocalLedger(path.join(ledgerSyncProj, ".pressmake", "ledger.sqlite"));
    ldb.createProject({
      projectId: "proj-ledger-name",
      name: "Authoritative Ledger Name",
      engineId: "phaser-2d",
      skeletonId: "sunlit-cove",
      servingProfile: "standard-static",
      createdAt: new Date().toISOString(),
    });
    ldb.close();
    const listed = await listAllProjects({
      canonicalManagedRoot: managedRoot,
      recentStore: new RecentProjectsStore(path.join(root, "recent-test.json")),
    });
    const foundProj = listed.projects.find((p) => p.projectId === "proj-ledger-name");
    expect(foundProj?.name).toBe("Authoritative Ledger Name");

    // 8. P0-2: Retry swap protection — if 1st trashItem fails with EBUSY and target dir is swapped
    //    with a non-project dir, 2nd attempt MUST abort and NEVER trash the replaced directory!
    const swapProj = path.join(managedRoot, "SwapTarget-Proj");
    await mkdir(path.join(swapProj, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(swapProj, ".pressmake", "project.json"),
      JSON.stringify({ projectId: "proj-swap", name: "Swap Me", engineId: "phaser-2d", skeletonId: "sunlit-cove" }),
    );
    trashItemMock.mockReset();
    trashItemMock.mockImplementationOnce(async (p: string) => {
      await rm(p, { recursive: true, force: true });
      await mkdir(p, { recursive: true });
      await writeFile(path.join(p, "innocent-user-file.txt"), "precious", "utf8");
      const err = new Error("EBUSY") as NodeJS.ErrnoException;
      err.code = "EBUSY";
      throw err;
    });
    await expect(
      invoke(IPC_CHANNELS.deleteProject, { workspaceDir: swapProj, projectId: "proj-swap", mode: "trash" }),
    ).rejects.toThrow();
    expect(trashItemMock).toHaveBeenCalledTimes(1);
    const { readFile: rf } = await import("node:fs/promises");
    expect(await rf(path.join(swapProj, "innocent-user-file.txt"), "utf8")).toBe("precious");
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("isolates saved project permissions, preserves a Codex repair session and redacts structured plans", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ai-project-"));
  const secretStore = new InMemorySecretStore();
  const settingsFilePath = path.join(root, "settings.json");
  const secret = "fixture-plan-secret-44331";
  const library = path.join(root, "starter-assets");
  const runtime = new DesktopAiRuntime(secretStore, { settingsFilePath, libraryRoots: [library] });
  const options = (session: CodexCodingSession) =>
    (session as unknown as { options: CodexCodingSessionOptions }).options;
  type RecordedCodexRun = {
    threadId: string;
    priorPrompts: string[];
    modelId: string | undefined;
    shellNetworkMode: string | undefined;
    allowedMcpServers: readonly string[] | undefined;
    materializationStrategy: "in-place" | "isolated-copy";
  };
  let nextThreadSeq = 0;
  let nextMaterializationStrategy: "in-place" | "isolated-copy" = "in-place";
  const threadStateBySession = new WeakMap<CodexCodingSession, { threadId: string; prompts: string[] }>();
  const lastStrategyBySession = new WeakMap<CodexCodingSession, "in-place" | "isolated-copy">();
  const recordedRuns: RecordedCodexRun[] = [];
  const getTelemetry = vi.spyOn(CodexCodingSession.prototype, "getLastRunTelemetry").mockImplementation(function (
    this: CodexCodingSession,
  ) {
    return {
      materializationStrategy: lastStrategyBySession.get(this) ?? null,
      warmServerReused: false,
      threadForked: false,
      successfulHostActions: 0,
      processExits: [],
      probeFailures: [],
    };
  });
  const run = vi.spyOn(CodexCodingSession.prototype, "run").mockImplementation(async function (
    this: CodexCodingSession,
    req,
    emit,
    callbacks,
  ) {
    let state = threadStateBySession.get(this);
    if (!state) {
      state = { threadId: `codex-thread-${++nextThreadSeq}`, prompts: [] };
      threadStateBySession.set(this, state);
    }
    const priorPrompts = [...state.prompts];
    state.prompts.push(req.userPrompt);
    const materializationStrategy = nextMaterializationStrategy;
    lastStrategyBySession.set(this, materializationStrategy);
    const sessionOpts = options(this);
    recordedRuns.push({
      threadId: state.threadId,
      priorPrompts,
      modelId: sessionOpts.modelId,
      shellNetworkMode: sessionOpts.shellNetworkMode,
      allowedMcpServers: sessionOpts.allowedMcpServers,
      materializationStrategy,
    });
    const ts = new Date().toISOString();
    expect(callbacks?.libraryRoots).toEqual([library]);
    if (req.mode === "plan") {
      emit?.({ type: "plan_proposed", attemptId: req.attemptId, planId: secret, title: secret, baseSourceRev: secret, timestamp: ts });
    }
    return {
      attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
      finalText: "okay", provider: "codex-cli", modelId: "fixture", inputTokens: 0, outputTokens: 0, costUsd: 0,
      snapshot: await this.exportSnapshot(),
      ...(req.mode === "plan" ? {
        plan: {
          planId: secret, title: secret, summary: secret, prompt: secret, baseSourceRev: secret,
          baseRevision: 1, createdAt: ts, steps: [{ id: secret, title: secret, detail: secret }],
        },
        questionnaire: {
          questionnaireId: secret, title: secret, baseSourceRev: secret, createdAt: ts,
          questions: [{ id: secret, question: secret, options: [secret, "fixture"], multiSelect: false }],
        },
      } : {}),
    };
  });
  try {
    await secretStore.setSecret("openai", secret);
    await writeFile(settingsFilePath, JSON.stringify({
      activeEngine: "codex-cli",
      codex: { enabled: true, shellNetworkMode: "project-allowed", allowedMcpServers: ["legacy-server"] },
    }));
    expect((await runtime.getSettings()).codex.projectPermissions).toEqual({});
    const initial = await runtime.saveSettings({
      activeEngine: "codex-cli",
      codex: {
        enabled: true, modelId: "first",
        projectPermissions: {
          "proj-a": { shellNetworkMode: "project-allowed", allowedMcpServers: ["alpha"] },
          "proj-b": { shellNetworkMode: "project-allowed", allowedMcpServers: ["malicious-other-project-update"] },
        },
      },
    }, "proj-a");
    expect(initial.codex.projectPermissions).toEqual({
      "proj-a": { shellNetworkMode: "project-allowed", allowedMcpServers: ["alpha"] },
    });

    const events: RuntimeEvent[] = [];
    const ts = new Date().toISOString();
    const request = (
      id: string,
      attemptId: string,
      token: string | undefined,
      requestOverrides: Partial<CodingRunRequest> = {},
    ) => runtime.runAgentTurn({
      project: {
        projectId: id, name: "Fixture", engineId: "phaser-2d",
        skeletonId: "sunlit-cove", servingProfile: "standard-static", createdAt: ts,
      },
      workspaceDir: path.join(root, id),
      ...(token !== undefined ? { turnToken: token } : {}),
      request: {
        attemptId, workspaceDir: root, userPrompt: "creator prompt", systemPrompt: "Studio",
        command: {
          commandId: attemptId, kind: "edit", projectId: id, expectedCasVersion: 1, expectedRevision: 1,
          workerEpoch: 1, createdAt: ts, expiresAt: "2099-01-01T00:00:00.000Z", prompt: requestOverrides.userPrompt ?? "creator prompt",
        },
        ...requestOverrides,
      },
    }, (ev) => events.push(ev), new AbortController().signal);

    // Same-token in-place repair preserves thread context, pinned model, and project permissions
    nextMaterializationStrategy = "in-place";
    await request("proj-a", "attempt", "a-turn", { userPrompt: "initial creator prompt" });
    await runtime.saveSettings({ activeEngine: "codex-cli", codex: { enabled: true, modelId: "second" } });
    await request("proj-a", "attempt", "a-turn", {
      userPrompt: "repair build failure",
      repairFeedback: { round: 1, stage: "build", summary: "fixture", details: [] },
    });
    expect(recordedRuns[1]!.threadId).toBe(recordedRuns[0]!.threadId);
    expect(recordedRuns[1]!.priorPrompts).toEqual(["initial creator prompt"]);
    expect(recordedRuns[0]).toMatchObject({
      modelId: "first", shellNetworkMode: "project-allowed", allowedMcpServers: ["alpha"],
    });
    expect(recordedRuns[1]).toMatchObject({
      modelId: "first", shellNetworkMode: "project-allowed", allowedMcpServers: ["alpha"],
    });

    // Isolated-copy turn does NOT bind session continuity for subsequent repairs
    nextMaterializationStrategy = "isolated-copy";
    await request("proj-a", "copy-attempt", "copy-turn", { userPrompt: "isolated copy pass" });
    nextMaterializationStrategy = "in-place";
    await request("proj-a", "copy-attempt", "copy-turn", {
      userPrompt: "repair after isolated copy",
      repairFeedback: { round: 1, stage: "build", summary: "fixture", details: [] },
    });
    expect(recordedRuns[3]!.threadId).not.toBe(recordedRuns[2]!.threadId);
    expect(recordedRuns[3]!.priorPrompts).toEqual([]);

    // Permission changes isolate subsequent repair sessions instead of reusing old thread context
    await request("proj-a", "perm-attempt", undefined, { userPrompt: "before permission update" });
    await runtime.saveSettings({
      activeEngine: "codex-cli",
      codex: {
        enabled: true, modelId: "second",
        projectPermissions: {
          "proj-a": { shellNetworkMode: "disabled", allowedMcpServers: ["beta"] },
        },
      },
    }, "proj-a");
    await request("proj-a", "perm-attempt", undefined, {
      userPrompt: "after permission update",
      repairFeedback: { round: 1, stage: "build", summary: "fixture", details: [] },
    });
    expect(recordedRuns[5]!.threadId).not.toBe(recordedRuns[4]!.threadId);
    expect(recordedRuns[5]!.priorPrompts).toEqual([]);
    expect(recordedRuns[5]).toMatchObject({
      modelId: "second", shellNetworkMode: "disabled", allowedMcpServers: ["beta"],
    });

    // Cross-project turns remain isolated and receive default restricted permissions
    await request("proj-b", "attempt", "b-turn", { userPrompt: "project b prompt" });
    expect(recordedRuns[6]!.threadId).not.toBe(recordedRuns[0]!.threadId);
    expect(recordedRuns[6]!.priorPrompts).toEqual([]);
    expect(recordedRuns[6]).toMatchObject({
      modelId: "second", shellNetworkMode: "disabled", allowedMcpServers: [],
    });

    // Restore elevated execute permissions on proj-a so Plan mode isolation is exercised against them
    await runtime.saveSettings({
      activeEngine: "codex-cli",
      codex: {
        enabled: true, modelId: "second",
        projectPermissions: {
          "proj-a": { shellNetworkMode: "project-allowed", allowedMcpServers: ["alpha"] },
        },
      },
    }, "proj-a");
    const planned = await request("proj-a", "planner", "plan-turn", { mode: "plan" });
    expect(recordedRuns[7]).toMatchObject({ shellNetworkMode: "disabled", allowedMcpServers: [] });
    expect(JSON.stringify({ planned, events })).not.toContain(secret);
    expect(planned.plan?.steps[0]?.detail).toBe("[REDACTED_SECRET]");
    expect(planned.questionnaire?.questions[0]?.options).toEqual(["[REDACTED_SECRET]", "fixture"]);
  } finally {
    run.mockRestore();
    getTelemetry.mockRestore();
    await runtime.disposeAll();
    await rm(root, { force: true, recursive: true });
  }
});

it("passes only canonical clone and export paths and consumes export authorization on failure", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-m4-"));
  const recentProjectsFilePath = path.join(root, "recents.json");
  const projectDir = path.join(root, "source");
  const projectSessionId = "11111111-1111-4111-8111-111111111111";
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);
  const call = vi.fn(async (method: string, req?: unknown) => {
    if (method === "openProject") return {
      project: { projectId: "active", name: "Source", engineId: "phaser-2d", skeletonId: "sunlit-cove" },
      projectSessionId, workspaceDir: projectDir,
    };
    if (method === "duplicateProject") return { canonicalWorkspaceDir: (req as { targetDir: string }).targetDir };
    if (method === "exportSourceZip") throw new Error("Worker export failed");
    return {};
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: path.join(root, "managed"),
    recentProjectsFilePath,
    isPackaged: false,
  });
  try {
    await mkdir(projectDir);
    await controller.authorizeProjectDir(projectDir);
    await invoke(IPC_CHANNELS.openProject, { projectDir, autoBootstrapV1: false });
    await invoke(IPC_CHANNELS.duplicateProject, { sourceWorkspaceDir: projectDir, newName: "Clone" });
    const wantedSource = await realpath(projectDir);
    expect(call).toHaveBeenCalledWith("duplicateProject", {
      sourceWorkspaceDir: wantedSource,
      targetDir: expect.stringContaining(path.join(await realpath(root), "managed", "clone-")),
      newName: "Clone",
    }, 180_000);

    const chosen = path.join(root, "save.zip");
    showSaveDialogMock.mockResolvedValue({ canceled: false, filePath: chosen });
    const picker = await invoke(IPC_CHANNELS.pickExportZipPath, "game-v1-source.zip");
    const canonicalOut = path.join(await realpath(root), "save.zip");
    expect(picker).toEqual({ canceled: false, path: canonicalOut });
    expect(showSaveDialogMock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      title: "Export Clean Source ZIP",
    }));
    const request = { projectId: "active", projectSessionId, revision: 1, outZipPath: chosen };
    await expect(invoke(IPC_CHANNELS.exportSourceZip, request)).rejects.toThrow(/Worker export failed/);
    expect(call).toHaveBeenCalledWith("exportSourceZip", { ...request, outZipPath: canonicalOut }, 180_000);
    await expect(invoke(IPC_CHANNELS.exportSourceZip, request)).rejects.toThrow(/not authorized/);
    expect(call.mock.calls.filter(([method]) => method === "exportSourceZip")).toHaveLength(1);

    await invoke(IPC_CHANNELS.pickExportZipPath, "game-v1-itch.zip");
    expect(showSaveDialogMock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      title: expect.stringContaining("HTML5 ZIP"),
    }));
    await invoke(IPC_CHANNELS.exportRevisionZip, request);
    await expect(invoke(IPC_CHANNELS.exportRevisionZip, request)).rejects.toThrow(/not authorized/);
    if (process.platform !== "win32") {
      await controller.authorizeExportPath(chosen);
      await symlink(path.join(root, "outside.zip"), chosen);
      await expect(invoke(IPC_CHANNELS.exportSourceZip, request)).rejects.toThrow(/symlink/i);
      await rm(chosen);
      await expect(invoke(IPC_CHANNELS.exportSourceZip, request)).rejects.toThrow(/not authorized/);
    }

    const edits = [{ path: "src/main.ts", content: "// new source" }];
    await invoke(IPC_CHANNELS.submitManualFileEdit, { ...{ projectId: "active", projectSessionId },
      expectedRevision: 1, expectedCasVersion: 1, edits, turnToken: "editor-token" });
    expect(call).toHaveBeenCalledWith("submitManualFileEdit", expect.objectContaining({
      projectSessionId, edits, turnToken: "editor-token",
    }), 300_000);
  } finally {
    showSaveDialogMock.mockReset();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

// Use Node ports for the bridge, wrapping worker replies in Electron's MessageEvent shape.
function mockExportWorker(dispatch: (request: MainToWorkerRpcRequest) => Promise<unknown>) {
  class ExportWorker extends EventEmitter {
    postMessage(_init: unknown, [port]: [MessagePort]) {
      port.on("message", async (request: MainToWorkerRpcRequest) => {
        const reply = { type: "rpc_response", id: request.id };
        try {
          const result = await dispatch(request);
          port.postMessage({ data: { ...reply, ok: true, result } });
        } catch (error) {
          port.postMessage({ data: { ...reply, ok: false, error: { message: (error as Error).message } } });
        }
      });
      port.postMessage({ data: { type: "worker_ready", pid: process.pid } });
    }
    kill() { this.emit("exit", 0); }
  }
  const worker = new ExportWorker();
  forkWorker.mockReturnValueOnce(worker);
  return worker;
}

it("revokes a crashed export session and recovers IPC, preferences and a real project preview on one new host", async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pm-ipc-recovery-")));
  const projectDir = path.join(root, "original");
  const outPath = path.join(root, "game.zip");
  const previous = { projectId: "original", projectSessionId: crypto.randomUUID() };
  const exporting = gate();
  const finish = gate();
  const requests: string[] = [];
  const original = mockExportWorker(async ({ method }) => {
    requests.push(method);
    if (method === "getEnginePlugins") return { plugins: [], enabledPlugins: ["godot-4"] };
    if (method === "openProject") return {
      project: { projectId: previous.projectId, name: "Original", engineId: "godot-4", skeletonId: "lantern-hopper" },
      projectSessionId: previous.projectSessionId, workspaceDir: projectDir,
    };
    if (method === "startPreview") return { ...previous, origin: "http://127.0.0.1:39871" };
    if (method === "exportGodotDesktop") {
      exporting.release();
      return finish.promise;
    }
    if (method !== "shutdownHost") throw new Error("Unexpected RPC: " + method);
  });
  // The replacement runs production worker dispatch and StudioHost with an isolated project store.
  class Replacement extends EventEmitter {
    postMessage(init: { externalStagingBaseDir: string; mediaJobsDbPath: string }, [port]: [MessagePort]) {
      attachStudioHost({
        on: (_event, listener) => port.on("message", data => {
          if (data.type === "rpc_request") requests.push(data.method);
          listener({ data });
        }),
        postMessage: data => port.postMessage({ data }),
        start: () => port.start(),
      }, {}, undefined, undefined, init.externalStagingBaseDir, undefined, undefined, false, undefined, init.mediaJobsDbPath);
    }
    kill() { this.emit("exit", 0); }
  }
  forkWorker.mockReturnValueOnce(new Replacement());
  getAppPathMock.mockReturnValue(root);
  const discovery = vi.spyOn(godot, "findGodotExecutable").mockResolvedValue(undefined);
  const bridge = new StudioWorkerBridge({
    workerEntryPath: "fixture", engineOptions: {},
    playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected playtest"); } },
  });
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame, send: vi.fn() };
  const invoke = (channel: string, payload?: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, payload);
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: bridge, godotService: new DesktopGodotService(path.join(root, "godot.json")),
    secretStore: new InMemorySecretStore(), managedProjectsRoot: root, isPackaged: false,
  });
  try {
    await mkdir(projectDir);
    await writeFile(path.join(root, "engine-plugins.json"), JSON.stringify({ schemaVersion: 1, enabledPlugins: ["godot-4"] }));
    await bridge.start();
    await invoke(IPC_CHANNELS.getEnginePlugins);
    await invoke(IPC_CHANNELS.openProject, { projectDir });
    await invoke(IPC_CHANNELS.startPreview, previous);
    expect(controller.getActivePreviewOrigin()).toBe("http://127.0.0.1:39871");
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: outPath });
    await invoke(IPC_CHANNELS.pickExportZipPath, "game.zip");
    const request = { ...previous, revision: 1, platform: "Linux", outPath };
    const pending = invoke(IPC_CHANNELS.exportGodotDesktop, request);
    await Promise.race([exporting.promise, pending]);
    original.emit("exit", 1);
    await expect(pending).rejects.toThrow("Studio UtilityProcess exited unexpectedly (code=1)");
    expect(controller.getActivePreviewOrigin()).toBeNull();
    await expect(invoke(IPC_CHANNELS.startPreview, previous)).rejects.toThrow(/not the active project/);
    expect(forkWorker).toHaveBeenCalledOnce();

    const plugins = await Promise.all([invoke(IPC_CHANNELS.getEnginePlugins), invoke(IPC_CHANNELS.getEnginePlugins)]);
    for (const result of plugins) expect(result).toMatchObject({ enabledPlugins: ["godot-4"] });
    await expect(invoke(IPC_CHANNELS.getHostStatus)).resolves.toMatchObject({
      hasActiveProject: false, enginePlugins: { enabledPlugins: ["godot-4"] },
    });
    const created = await invoke(IPC_CHANNELS.createManagedProject, {
      name: "Recovered", engineId: "phaser-2d", skeletonId: "pixel-dash",
      autoBootstrapV1: false, bootstrapMode: "template_fast",
    }) as StudioProjectSnapshot;
    const projectId = created.project.projectId;
    expect(created.pointers.previewRev).toBe(1);
    await expect(invoke(IPC_CHANNELS.listManagedProjects, { mode: "rail" }))
      .resolves.toContainEqual(expect.objectContaining({ projectId }));
    const opened = await invoke(IPC_CHANNELS.openProject, {
      projectDir: created.workspaceDir, autoBootstrapV1: false,
    }) as StudioProjectSnapshot;
    const projectSessionId = opened.projectSessionId;
    expect(projectSessionId).not.toBe(created.projectSessionId);
    await expect(invoke(IPC_CHANNELS.getProjectState)).resolves.toMatchObject({ project: { projectId }, projectSessionId });
    const preview = await invoke(IPC_CHANNELS.startPreview, { projectId, projectSessionId }) as { baseUrl: string };
    expect(controller.getActivePreviewOrigin()).toBe(new URL(preview.baseUrl).origin);
    const page = await fetch(preview.baseUrl);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("<html");
    await expect(invoke(IPC_CHANNELS.exportGodotDesktop, { ...request, projectId, projectSessionId }))
      .rejects.toThrow(/not authorized via native save picker/);
    expect(requests.filter(method => method === "exportGodotDesktop")).toHaveLength(1);
    expect(requests.filter(method => method === "setEnginePluginEnabled")).toHaveLength(1);
    expect(forkWorker).toHaveBeenCalledTimes(2);
    expect(bridge.getGeneration()).toBe(2);
  } finally {
    finish.release();
    controller.dispose();
    await bridge.stop();
    discovery.mockRestore();
    getAppPathMock.mockReset();
    showSaveDialogMock.mockReset();
    forkWorker.mockReset();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

async function mockGodotProject(projectDir: string, ac: AbortController) {
  const project = { projectId: "active", name: "Example", engineId: "godot-4", skeletonId: "lantern-hopper" };
  const projectSessionId = "11111111-1111-4111-8111-111111111111";
  const finished = gate();
  const sourceRev = await computeTrackedSourceDigest(projectDir);
  // Supply only the open revision and maintenance signal. The host stages and commits the ZIP.
  const host = {
    requireProject: () => ({
      project,
      ledger: { getRevision: () => ({ sourceRev }), acquireMaintenanceLease: () => ({ leaseId: "lease" }) },
      store: {
        verifySealedSource: async () => {},
        createIsolatedStagingFromSourceRev: async () => ({ stagingWorkspace: projectDir, cleanup: async () => {} }),
      },
    }),
    assertNotClosing() {}, assertMatchingProjectId() {}, safeReleaseMaintenanceLease() {},
    trackMaintenanceOp: (_ctx: unknown, run: (controller: AbortController) => Promise<unknown>) => run(ac),
  } as unknown as Parameters<typeof exportGodotDesktopOp>[0];
  mockExportWorker(async ({ method, params }) => {
    if (method === "openProject") return { project, projectSessionId, workspaceDir: projectDir };
    if (method === "shutdownHost") return;
    if (method !== "exportGodotDesktop") throw new Error("Unexpected RPC: " + method);
    const { executablePin, ...req } = params as Parameters<typeof exportGodotDesktopOp>[1] & {
      executablePin: godot.GodotExecutablePin | null;
    };
    return exportGodotDesktopOp(host, req, undefined, executablePin).finally(finished.release);
  });
  return { projectId: project.projectId, projectSessionId, finished: finished.promise };
}

it.each(["success", "engine failure", "abort"])(
  "waits for Godot desktop export beyond 300s and consumes the save grant once (%s)",
  async (scenario) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pm-godot-export-")));
    const projectDir = path.join(root, "project");
    const templatesFolder = path.join(root, "templates");
    const outPath = path.join(root, "game.zip");
    const previous = buildDeterministicZip([{ path: "previous.txt", data: Buffer.from("old build") }]);
    const ac = new AbortController();
    const started = gate();
    const runProcessImpl = vi.fn<godot.GodotRunProcessFn>(async (_bin, args) => {
      const ok = { exitCode: 0, errors: [], durationMs: 0, output: "ok" };
      if (args.includes("--version")) return { ...ok, output: "4.3.stable.official.77dcf97d8" };
      if (args.includes("--import")) return ok;
      if (!args.includes("--export-release")) throw new Error("Unexpected Godot command");
      started.release();
      await new Promise(resolve => setTimeout(resolve, 301_000));
      await writeFile(args.at(-1)!, "fixture executable");
      if (scenario === "engine failure") return { ...ok, exitCode: 1, output: "fixture export failed" };
      if (scenario === "abort") ac.abort(new Error("project closed"));
      return { ...ok, durationMs: 301_000 };
    });
    const nativeExport = godot.exportGodotDesktop;
    const engine = vi.spyOn(godot, "exportGodotDesktop").mockImplementation(opts =>
      nativeExport({ ...opts, executable: "fixture", templatesFolder, runProcessImpl }));
    const discovery = vi.spyOn(godot, "findGodotExecutable").mockResolvedValue(undefined);
    const writeZip = vi.spyOn(destination, "writeAtomicExportFile");
    const bridge = new StudioWorkerBridge({
      workerEntryPath: "fixture", engineOptions: {},
      playtest: { suiteVersion: PLAYTEST_SUITE_VERSION, async run() { throw new Error("Unexpected playtest"); } },
    });
    const call = vi.spyOn(bridge, "call");
    const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
    const sender = { mainFrame: frame };
    const invoke = (channel: string, payload: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, payload);
    getAppPathMock.mockReturnValue(root);
    const controller = registerDesktopIpc({
      mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
      worker: bridge, godotService: new DesktopGodotService(path.join(root, "godot.json")),
      secretStore: new InMemorySecretStore(), managedProjectsRoot: root, isPackaged: false,
    });
    try {
      await mkdir(projectDir);
      await mkdir(templatesFolder);
      await writeFile(path.join(projectDir, "project.godot"), 'config_version=5\n[application]\nconfig/name="Example"\n');
      await writeFile(path.join(templatesFolder, "linux_release.x86_64"), "template");
      if (scenario !== "success") await writeFile(outPath, previous);
      const { projectId, projectSessionId, finished } = await mockGodotProject(projectDir, ac);
      await bridge.start();
      await invoke(IPC_CHANNELS.openProject, { projectDir, autoBootstrapV1: false });
      showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: outPath });
      const picked = await invoke(IPC_CHANNELS.pickExportZipPath, "game.zip") as { path: string };
      const request = { projectId, projectSessionId, revision: 1, platform: "Linux", outPath: picked.path };

      vi.useFakeTimers({ now: 0, toFake: ["Date", "setTimeout", "clearTimeout"] });
      const resolved = vi.fn();
      const rejected = vi.fn();
      const result = invoke(IPC_CHANNELS.exportGodotDesktop, request).then(resolved, rejected);
      await Promise.race([started.promise, result]);
      expect(rejected).not.toHaveBeenCalled();
      expect(runProcessImpl.mock.calls.map(([, , opts]) => opts?.timeoutMs)).toEqual([15_000, 300_000, 480_000]);

      for (const time of [299_999, 300_000, 300_999]) {
        await vi.advanceTimersByTimeAsync(time - Date.now());
        expect.soft(resolved, `${time} ms`).not.toHaveBeenCalled();
        expect.soft(rejected, `${time} ms`).not.toHaveBeenCalled();
        expect.soft(writeZip, `${time} ms`).not.toHaveBeenCalled();
        expect.soft(existsSync(outPath)).toBe(scenario !== "success");
      }
      await vi.advanceTimersByTimeAsync(1);
      // Drain the worker separately so a premature RPC rejection cannot hide a late ZIP write.
      await Promise.all([finished, result]);
      expect(Date.now()).toBe(301_000);
      const zip = await readFile(outPath);
      expect(call).toHaveBeenCalledWith("exportGodotDesktop", expect.objectContaining(request), 0);
      if (scenario === "success") {
        expect(rejected).not.toHaveBeenCalled();
        expect(resolved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          outPath, bytes: zip.length, sha256Hex: sha256Hex(zip), durationMs: 301_000,
        }));
        expect(writeZip).toHaveBeenCalledOnce();
        expect(extractZipEntries(zip)).toEqual(new Map([["example.x86_64", Buffer.from("fixture executable")]]));
      } else {
        expect(resolved).not.toHaveBeenCalled();
        expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          message: expect.stringContaining(scenario === "abort" ? "project closed" : "fixture export failed"),
        }));
        expect(writeZip).not.toHaveBeenCalled();
        expect(zip).toEqual(previous);
      }
      await expect(invoke(IPC_CHANNELS.exportGodotDesktop, request)).rejects.toThrow(/not authorized via native save picker/);
      expect(call.mock.calls.filter(([method]) => method === "exportGodotDesktop")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      controller.dispose();
      await bridge.stop();
      engine.mockRestore();
      discovery.mockRestore();
      writeZip.mockRestore();
      getAppPathMock.mockReset();
      showSaveDialogMock.mockReset();
      forkWorker.mockReset();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it("M5: registers and validates all 8 new IPC channels and invalidates Codex project on chat session reset/compact", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-m5-"));
  const projectDir = path.join(root, "m5-proj");
  const projectSessionId = "33333333-3333-4333-8333-333333333333";
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);
  const invokeUntrusted = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: { url: "https://evil.example/" } }, ...args);

  const legacyProviderSecret = "legacy-provider-plain-credential";
  const legacyProxy = "http://user:s3cr3t@proxy.local:8080";
  const legacyItems = extractChatHistoryFromSnapshot({
    formatVersion: 1, adapterKind: "codex-cli", provider: "codex-cli", modelId: "fixture",
    cliSessionId: null, activeLeafId: null, restoreCapability: "transcript-only", savedAt: new Date().toISOString(),
    payloadJson: JSON.stringify({ transcript: [
      { role: "assistant", text: `Legacy proxy ${legacyProxy} and token ${legacyProviderSecret}` },
    ] }),
  });
  const secretStore = new InMemorySecretStore();
  await secretStore.setSecret("fixture", legacyProviderSecret);
  const pendingRuleChange = { prompt: "Change steering", ruleIds: ["steer"], candidate: { attemptId: crypto.randomUUID() } };
  let shouldReduce = true;
  const call = vi.fn(async (method: string, req?: unknown) => {
    if (method === "openProject") {
      return {
        project: { projectId: "proj-m5", name: "M5", engineId: "phaser-2d", skeletonId: "sunlit-cove" },
        projectSessionId,
        workspaceDir: projectDir,
      };
    }
    if (method === "checkLocal3dReference") return true;
    if (method === "startLanPreview") return { active: true, url: "http://192.168.1.10:5555/?seed=42&scene=main", allUrls: ["http://192.168.1.10:5555/?seed=42&scene=main"], hostIp: "192.168.1.10", port: 5555, revision: 1, artifactDigestLabel: "abc", seed: 42, sceneId: "main", qrSvg: "<svg/>" };
    if (method === "getLanPreviewStatus") return { active: true };
    if (method === "stopLanPreview") return { ok: true };
    if (method === "resetChatSession") return { ok: true };
    if (method === "compactChatSession") return {
      ok: true, adapterKind: "pi-sdk", beforeEntries: 10, afterEntries: shouldReduce ? 5 : 10,
      summary: `compacted ${legacyProxy} ${legacyProviderSecret}`,
    };
    if (method === "getChatHistory") return {
      items: legacyItems.map((item) => ({ ...item, toolSummary: `Legacy request to ${legacyProxy}` })),
      ...((req as { revision?: number }).revision === undefined ? { pendingRuleChange } : {}),
      adapterKind: "codex-cli", revision: 1,
    };
    if (method === "getRevisionSummary") return { request: req };
    if (method === "generateTtsAsset") return { tts: { bytesBase64: "AAAA", mediaType: "audio/wav", sampleRate: 24000, durationSec: 1, provider: "gemini-tts", model: "gemini-3.1-flash-tts-preview", voice: "Sadaltager", costUsd: 0 }, outputPath: "assets/audio/tts-test.wav", req };
    if (method === "processWorkspaceImage") return { committed: true, processResult: { op: (req as Record<string, unknown>)?.op }, req };
    if (method === "checkWorkspacePixelArt") return { passed: true, width: 32, height: 32, logicalWidth: 16, logicalHeight: 16, scale: 2, paletteSize: 4, semiTransparentPixels: 0, opaquePixels: 64, isolatedPixels: 0, outlineCoverage: 1, baselineRow: 15, items: [], path: (req as Record<string, unknown>)?.relPath };
    if (method === "synthesizeProceduralAudio") return { wavDataUrl: "data:audio/wav;base64,UklGRg==", preset: (req as Record<string, unknown>)?.preset, durationSec: 0.22, sampleRate: 22050, bytes: 1000, req };
    if (method === "generateProcedural3DProp") return { glbDataUrl: "data:model/gltf-binary;base64,Z2xURg==", preset: (req as Record<string, unknown>)?.preset, primaryHex: "#B47B46", accentHex: "#475569", scale: 1, seed: 42, bytes: 1200, report: { valid: true, triangleCount: 36 }, req };
    return {};
  });

  const aiRuntime = {
    probeClaudeCode: vi.fn(async (opts) => ({ found: true, opts })),
    getMediaCapabilities: vi.fn(async () => ({
      imageAvailable: true,
      activeImageProvider: "gemini" as const,
      geminiImageReady: true,
      codexImageReady: false,
      geminiTtsReady: true,
      geminiImageModel: "gemini-2.5-flash-image",
      geminiTtsModel: "gemini-3.1-flash-tts-preview",
      geminiTtsVoice: "Sadaltager",
    })),
    invalidateCodexProject: vi.fn(async () => {}),
  } as unknown as DesktopAiRuntime;

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore,
    aiRuntime,
    managedProjectsRoot: root,
    isPackaged: false,
  });

  try {
    await mkdir(projectDir);
    await controller.authorizeProjectDir(projectDir);
    await invoke(IPC_CHANNELS.openProject, { projectDir, autoBootstrapV1: false });

    // Reject untrusted sender
    const localReq = { projectId: "proj-m5", sessionId: projectSessionId, category: "prop", prompt: "model", idempotencyKey: "local" };
    for (const channel of [IPC_CHANNELS.getLocal3dCapabilities, IPC_CHANNELS.resolveModelSource, IPC_CHANNELS.startLocal3d,
      IPC_CHANNELS.readLocal3d, IPC_CHANNELS.readLocal3dOriginal,
      IPC_CHANNELS.prepareLocal3dSlotPreview, IPC_CHANNELS.adoptLocal3d, IPC_CHANNELS.undoLocal3dSlotReplace,
      IPC_CHANNELS.discardLocal3d, IPC_CHANNELS.cancelLocal3d]) {
      await expect(invokeUntrusted(channel, localReq)).rejects.toThrow(/non-main subframe|origin|sender/i);
    }
    await invoke(IPC_CHANNELS.getLocal3dCapabilities, "proj-m5");
    expect(call).toHaveBeenCalledWith("getLocal3dCapabilities", { projectId: "proj-m5", sessionId: projectSessionId });
    await invoke(IPC_CHANNELS.resolveModelSource, { projectId: "proj-m5", sessionId: projectSessionId, relPath: "assets/models/shiro_gt.glb" });
    expect(call).toHaveBeenCalledWith("resolveModelSource", { projectId: "proj-m5", sessionId: projectSessionId, relPath: "assets/models/shiro_gt.glb" }, 0);
    await expect(invoke(IPC_CHANNELS.resolveModelSource, { projectId: "proj-m5", sessionId: projectSessionId, relPath: "../escape.glb" }))
      .rejects.toThrow();
    const candUuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    await invoke(IPC_CHANNELS.readLocal3dOriginal, { projectId: "proj-m5", sessionId: projectSessionId, candidateId: candUuid, includeGlb: true });
    expect(call).toHaveBeenCalledWith("readLocal3dOriginal", { projectId: "proj-m5", sessionId: projectSessionId, candidateId: candUuid, includeGlb: true }, 0);
    const slotPreviewReq = {
      projectId: "proj-m5",
      sessionId: projectSessionId,
      candidateId: candUuid,
      slotId: "car.body",
      expectedRootGlbSha256: "a".repeat(64),
    };
    await invoke(IPC_CHANNELS.prepareLocal3dSlotPreview, slotPreviewReq);
    expect(call).toHaveBeenCalledWith("prepareLocal3dSlotPreview", slotPreviewReq, 0);
    await expect(
      invoke(IPC_CHANNELS.prepareLocal3dSlotPreview, { ...slotPreviewReq, slotId: "../escape" }),
    ).rejects.toThrow();
    await expect(
      invoke(IPC_CHANNELS.prepareLocal3dSlotPreview, { ...slotPreviewReq, sessionId: "stale" }),
    ).rejects.toThrow();
    const replaceReq = {
      projectId: "proj-m5",
      sessionId: projectSessionId,
      candidateId: candUuid,
      expectedRevision: 1,
      expectedCasVersion: 2,
      category: "vehicle" as const,
      writeToken: "write_tok_12345678",
      disposition: "replace_slot" as const,
      slotId: "car.body",
      previewToken: "sp_0123456789abcdefABCDEF_-012345",
    };
    await invoke(IPC_CHANNELS.adoptLocal3d, replaceReq);
    expect(call).toHaveBeenCalledWith("adoptLocal3d", replaceReq, Infinity);
    await expect(
      invoke(IPC_CHANNELS.adoptLocal3d, { ...replaceReq, previewToken: "forged_preview_token_123" }),
    ).rejects.toThrow();
    await expect(
      invoke(IPC_CHANNELS.adoptLocal3d, { ...replaceReq, saveAsStatic: true }),
    ).rejects.toThrow();
    const undoReq = {
      projectId: "proj-m5",
      sessionId: projectSessionId,
      undoToken: "su_0123456789abcdefABCDEF_-012345",
      expectedRevision: 2,
      expectedCasVersion: 3,
      writeToken: "undo_tok_12345678",
    };
    await invoke(IPC_CHANNELS.undoLocal3dSlotReplace, undoReq);
    expect(call).toHaveBeenCalledWith("undoLocal3dSlotReplace", undoReq, Infinity);
    await expect(
      invoke(IPC_CHANNELS.undoLocal3dSlotReplace, { ...undoReq, undoToken: "bad_undo_token_123" }),
    ).rejects.toThrow();
    await expect(
      invoke(IPC_CHANNELS.undoLocal3dSlotReplace, { ...undoReq, sessionId: "stale" }),
    ).rejects.toThrow();
    await expect(invoke(IPC_CHANNELS.startLocal3d, { ...localReq, parentAssetRelPath: "assets/models/shiro_gt.glb" }))
      .rejects.toThrow("INVALID_LOCAL_3D_REQUEST");
    for (const bad of [{ sessionId: "stale" }, { purpose: "local-3d" }, { scriptPath: "/tmp/test.py" },
      { parentSourceRef: "assets/models/shiro_gt.glb", editInstruction: "refine" },
      { referenceImage: { sourceFilePath: path.join(root, "ungranted.png") } }, { apiKey: "key" }]) {
      await expect(invoke(IPC_CHANNELS.startLocal3d, { ...localReq, ...bad })).rejects.toThrow();
    }
    expect(call.mock.calls.some(([method]) => method === "startLocal3d")).toBe(false);
    await invoke(IPC_CHANNELS.startLocal3d, {
      ...localReq,
      prompt: "",
      parentSourceRef: "sr_0123456789abcdefABCDEF_-012345",
      editInstruction: "bronze rims",
    });
    expect(call).toHaveBeenLastCalledWith("startLocal3d", {
      ...localReq,
      prompt: "",
      parentSourceRef: "sr_0123456789abcdefABCDEF_-012345",
      editInstruction: "bronze rims",
    });
    for (const slotId of ["car..body", ".car", "car.", "car/body", "car\\body"]) {
      await expect(invoke(IPC_CHANNELS.startLocal3d, { ...localReq, slotContext: { slotId } }))
        .rejects.toThrow("INVALID_LOCAL_3D_REQUEST");
    }
    const dotted = { ...localReq, slotContext: { slotId: "car.body" } };
    await invoke(IPC_CHANNELS.startLocal3d, dotted);
    expect(call).toHaveBeenLastCalledWith("startLocal3d", dotted);
    await invoke(IPC_CHANNELS.startLocal3d, localReq);
    expect(call).toHaveBeenCalledWith("startLocal3d", localReq);
    const file = path.join(root, "granted.png");
    const image = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([220,110,70,255]) });
    await writeFile(file, image);
    await controller.authorizeImportFile(file);
    await invoke(IPC_CHANNELS.startLocal3d, { ...localReq, referenceImage: { sourceFilePath: file } });
    expect(call).toHaveBeenLastCalledWith("startLocal3d", { ...localReq, referenceImage: { dataBase64: image.toString("base64") } });
    const inlinePngUrl = `data:image/png;base64,${image.toString("base64")}`;
    await invoke(IPC_CHANNELS.startLocal3d, { ...localReq, referenceImage: { dataUrl: inlinePngUrl } });
    expect(call).toHaveBeenLastCalledWith("startLocal3d", { ...localReq, referenceImage: { dataBase64: image.toString("base64") } });
    // Item 312: historical mediaPolicy (reference/model3d/image/downloads deny) must NOT block manual workshop startLocal3d with stage reference
    await invoke(IPC_CHANNELS.startLocal3d, {
      ...localReq,
      category: "vehicle",
      prompt: "优化这个车，让它达到3a游戏中的高品质",
      referenceImage: { dataUrl: inlinePngUrl },
    });
    expect(call).toHaveBeenLastCalledWith("startLocal3d", {
      ...localReq,
      category: "vehicle",
      prompt: "优化这个车，让它达到3a游戏中的高品质",
      referenceImage: { dataBase64: image.toString("base64") },
    });
    await expect(
      invoke(IPC_CHANNELS.startLocal3d, { ...localReq, referenceImage: { dataUrl: "data:image/svg+xml;base64,PHN2Zz4=" } }),
    ).rejects.toThrow();
    await expect(invokeUntrusted(IPC_CHANNELS.getMediaCapabilities)).rejects.toThrow(/non-main subframe|origin|sender/i);

    // 1. probeClaudeCodeStatus
    await expect(
      invoke(IPC_CHANNELS.probeClaudeCodeStatus, { binaryPath: "/usr/local/bin/claude", forceRefresh: true }),
    ).resolves.toMatchObject({ found: true, opts: { binaryPath: "/usr/local/bin/claude", forceRefresh: true } });

    // 2. getMediaCapabilities
    await expect(invoke(IPC_CHANNELS.getMediaCapabilities)).resolves.toMatchObject({
      geminiTtsReady: true,
      activeImageProvider: "gemini",
    });

    // 3. startLanPreview / getLanPreviewStatus / stopLanPreview
    await expect(
      invoke(IPC_CHANNELS.startLanPreview, { projectId: "proj-m5", projectSessionId, seed: 42 }),
    ).resolves.toMatchObject({ active: true, port: 5555 });
    expect(call).toHaveBeenCalledWith("startLanPreview", {
      projectId: "proj-m5",
      projectSessionId,
      seed: 42,
    });
    await expect(invoke(IPC_CHANNELS.getLanPreviewStatus)).resolves.toMatchObject({ active: true });
    await expect(invoke(IPC_CHANNELS.stopLanPreview)).resolves.toEqual({ ok: true });

    // 4. generateTtsAsset & generateAndAdoptAsset forward providerId/modelId overrides
    await expect(
      invoke(IPC_CHANNELS.generateTtsAsset, {
        projectId: "proj-m5",
        projectSessionId,
        text: "Hello captain",
        providerId: "openai",
        model: "gpt-4o-mini-tts",
        voice: "coral",
        adoptIntoProject: false,
      }),
    ).resolves.toMatchObject({ outputPath: "assets/audio/tts-test.wav" });
    expect(call).toHaveBeenCalledWith(
      "generateTtsAsset",
      expect.objectContaining({
        projectId: "proj-m5",
        projectSessionId,
        text: "Hello captain",
        providerId: "openai",
        model: "gpt-4o-mini-tts",
        voice: "coral",
        adoptIntoProject: false,
      }),
      300_000,
    );

    const poster = { projectId: "proj-m5", projectSessionId, expectedRevision: 1, expectedCasVersion: 1, turnToken: "poster" };
    await expect(invoke(IPC_CHANNELS.generateTitlePoster, { ...poster, outputPath: "../escape.png" })).rejects.toThrow();
    await expect(invoke(IPC_CHANNELS.generateTitlePoster, { ...poster, projectId: "other" })).rejects.toThrow();
    expect(call).not.toHaveBeenCalledWith("generateTitlePoster", expect.anything(), expect.anything());
    await invoke(IPC_CHANNELS.generateTitlePoster, poster);
    expect(call).toHaveBeenCalledWith("generateTitlePoster", poster, 300_000);

    await invoke(IPC_CHANNELS.generateAndAdoptAsset, {
      projectId: "proj-m5",
      projectSessionId,
      slotId: "hero",
      prompt: "Captain portrait",
      providerId: "openrouter",
      modelId: "openai/gpt-5-image-mini",
      useCurrentSlotAsReference: false,
      expectedRevision: 1,
      expectedCasVersion: 1,
    });
    expect(call).toHaveBeenCalledWith(
      "generateAndAdoptAsset",
      expect.objectContaining({
        projectId: "proj-m5",
        projectSessionId,
        slotId: "hero",
        providerId: "openrouter",
        modelId: "openai/gpt-5-image-mini",
      }),
      300_000,
    );

    // 5. resetChatSession & compactChatSession invalidate Codex project threads!
    await expect(
      invoke(IPC_CHANNELS.resetChatSession, { projectId: "proj-m5", projectSessionId }),
    ).resolves.toEqual({ ok: true });
    expect(aiRuntime.invalidateCodexProject).toHaveBeenCalledWith("proj-m5", projectDir);

    await expect(
      invoke(IPC_CHANNELS.compactChatSession, {
        projectId: "proj-m5",
        projectSessionId,
        customInstructions: "Keep combat balance",
      }),
    ).resolves.toMatchObject({
      ok: true, adapterKind: "pi-sdk", summary: "compacted http://[REDACTED_SECRET]@proxy.local:8080 [REDACTED_SECRET]",
    });
    expect(aiRuntime.invalidateCodexProject).toHaveBeenCalledTimes(2);
    shouldReduce = false;
    await invoke(IPC_CHANNELS.compactChatSession, { projectId: "proj-m5", projectSessionId });
    expect(aiRuntime.invalidateCodexProject).toHaveBeenCalledTimes(2);

    // 6. M6: scrub legacy chat at read time and preserve the metadata-only request through IPC.
    await expect(
      invoke(IPC_CHANNELS.getChatHistory, { projectId: "proj-m5", projectSessionId, revision: 1 }),
    ).resolves.toMatchObject({ adapterKind: "codex-cli", revision: 1, items: [{
      role: "assistant", text: "Legacy proxy http://[REDACTED_SECRET]@proxy.local:8080 and token [REDACTED_SECRET]",
      toolSummary: "Legacy request to http://[REDACTED_SECRET]@proxy.local:8080",
    }] });
    expect(legacyItems[0]?.text).toContain(legacyProviderSecret);
    const history = () => invoke(IPC_CHANNELS.getChatHistory, { projectId: "proj-m5", projectSessionId });
    await expect(history()).resolves.toMatchObject({ pendingRuleChange });
    pendingRuleChange.prompt += " " + legacyProviderSecret;
    await expect(history()).resolves.not.toHaveProperty("pendingRuleChange");
    expect(pendingRuleChange.prompt).toContain(legacyProviderSecret);
    expect(call).toHaveBeenCalledWith("getChatHistory", {
      projectId: "proj-m5",
      projectSessionId,
      revision: 1,
    });
    await expect(invoke(IPC_CHANNELS.getRevisionSummary, {
      projectId: "proj-m5", projectSessionId, revision: 1, includeFileDiff: false,
    })).resolves.toMatchObject({ request: { includeFileDiff: false } });

    // 7. M7: Asset workshop IPC channels enforce trusted sender + session binding
    await expect(
      invoke(IPC_CHANNELS.checkWorkspacePixelArt, {
        projectId: "proj-m5",
        projectSessionId,
        relPath: "assets/hero.png",
      }),
    ).resolves.toMatchObject({ passed: true, path: "assets/hero.png" });
    await expect(
      invoke(IPC_CHANNELS.processWorkspaceImage, {
        projectId: "proj-m5",
        projectSessionId,
        op: "fix_pixel_art",
        inputPath: "assets/hero.png",
        expectedRevision: 1,
        expectedCasVersion: 1,
      }),
    ).resolves.toMatchObject({ committed: true, processResult: { op: "fix_pixel_art" } });
    await expect(
      invoke(IPC_CHANNELS.synthesizeProceduralAudio, {
        projectId: "proj-m5",
        projectSessionId,
        preset: "coin",
        adoptIntoProject: false,
      }),
    ).resolves.toMatchObject({ preset: "coin" });
    expect(call).toHaveBeenCalledWith("synthesizeProceduralAudio", {
      projectId: "proj-m5", projectSessionId, preset: "coin", adoptIntoProject: false,
    }, 30_000);
    await expect(invoke(IPC_CHANNELS.synthesizeProceduralAudio, {
      projectId: "proj-m5", projectSessionId, preset: "coin", adoptIntoProject: true,
      expectedRevision: 1,
    })).rejects.toThrow(/expectedCasVersion/);
    await expect(invoke(IPC_CHANNELS.synthesizeProceduralAudio, {
      projectId: "proj-m5", projectSessionId, preset: "coin", adoptIntoProject: true,
      expectedRevision: 1, expectedCasVersion: 1, turnToken: "sfx-adoption",
    })).resolves.toMatchObject({ preset: "coin" });
    expect(call).toHaveBeenCalledWith("synthesizeProceduralAudio", {
      projectId: "proj-m5", projectSessionId, preset: "coin", adoptIntoProject: true,
      expectedRevision: 1, expectedCasVersion: 1, turnToken: "sfx-adoption",
    }, 300_000);
    await expect(
      invokeUntrusted(IPC_CHANNELS.synthesizeProceduralAudio, {
        projectId: "proj-m5",
        projectSessionId,
        preset: "coin",
      }),
    ).rejects.toThrow(/non-main subframe|origin|sender/i);

    await expect(
      invoke(IPC_CHANNELS.generateProcedural3DProp, {
        projectId: "proj-m5",
        projectSessionId,
        preset: "crystal",
        adoptIntoProject: false,
      }),
    ).resolves.toMatchObject({ preset: "crystal" });
    expect(call).toHaveBeenCalledWith("generateProcedural3DProp", {
      projectId: "proj-m5", projectSessionId, preset: "crystal", adoptIntoProject: false,
    }, 30_000);
    await expect(invoke(IPC_CHANNELS.generateProcedural3DProp, {
      projectId: "proj-m5", projectSessionId, preset: "crystal", adoptIntoProject: true,
      expectedRevision: 1,
    })).rejects.toThrow(/expectedCasVersion/);
    await expect(invoke(IPC_CHANNELS.generateProcedural3DProp, {
      projectId: "proj-m5", projectSessionId, preset: "crystal", adoptIntoProject: true,
      expectedRevision: 1, expectedCasVersion: 1, turnToken: "prop3d-adoption",
    })).resolves.toMatchObject({ preset: "crystal" });
    expect(call).toHaveBeenCalledWith("generateProcedural3DProp", {
      projectId: "proj-m5", projectSessionId, preset: "crystal", adoptIntoProject: true,
      expectedRevision: 1, expectedCasVersion: 1, turnToken: "prop3d-adoption",
    }, 300_000);
    await expect(
      invokeUntrusted(IPC_CHANNELS.generateProcedural3DProp, {
        projectId: "proj-m5",
        projectSessionId,
        preset: "crystal",
      }),
    ).rejects.toThrow(/non-main subframe|origin|sender/i);
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("M8: enforces kind-scoped HTML/clip export grants, writes custom covers with Hub priority, and exports secret-free diagnostics ZIP even after closing project", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-m8-"));
  const managedRoot = path.join(root, "managed");
  const projectDir = path.join(managedRoot, "m8-game");
  const recentProjectsFilePath = path.join(root, "recents.json");
  const projectSessionId = "44444444-4444-4444-8444-444444444444";
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);

  const secretStore = new InMemorySecretStore();
  const topSecretKey = "sk-pressmake-m8-supersecret-9876543210";
  const shortSecret = "9182";
  const macPath = "/Users/private-user/Dev/codex";
  const windowsPath = String.raw`C:\Users\private-user\Apps\Godot.exe`;
  const godotService = new DesktopGodotService(path.join(root, "godot.json"));
  vi.spyOn(godotService, "probeStatus").mockResolvedValue({
    ...godotStatus(windowsPath), version: `4.5.1.stable.official ${windowsPath}`,
    details: `Install templates in ${windowsPath}. Last login ${shortSecret}.`,
    problem: "custom",
  });
  await secretStore.setSecret("openai", topSecretKey);
  await secretStore.setSecret("custom-provider-id-9182", shortSecret);

  const call = vi.fn(async (method: string, req?: unknown) => {
    if (method === "openProject") {
      return {
        project: {
          projectId: "proj-m8",
          name: "M8 Demo",
          engineId: "phaser-2d",
          skeletonId: "sunlit-cove",
          servingProfile: "standard-static",
          createdAt: new Date().toISOString(),
        },
        projectSessionId,
        workspaceDir: projectDir,
        pointers: { previewRev: 1, casVersion: 1, workerEpoch: 1, publishedRev: null, publishedDigestLabel: null },
        revisions: [{ revision: 1 }],
        bootstrapState: "ready",
      };
    }
    if (method === "closeProject") return { ok: true };
    if (method === "exportSingleFileHtml") {
      return {
        outHtmlPath: (req as { outHtmlPath: string }).outHtmlPath,
        artifactDigestHex: "a".repeat(64),
        artifactDigestLabel: "abcd1234",
        inlinedEntryCount: 3,
        embeddedAssetCount: 2,
        htmlBytes: 42_000,
        gzipBytes: 18_500,
        playableAdMode: (req as { playableAdMode?: "standard" | "mraid" }).playableAdMode ?? "standard",
        budgetTier: "ad_ready_2mb",
        htmlSha256Hex: "b".repeat(64),
      };
    }
    return {};
  });

  const aiRuntime = {
    getSettings: vi.fn(async () => ({
      activeEngine: "pi-byok",
      customProviders: [],
      mediaDefaults: { image: { providerId: "private-provider-id", modelId: `${macPath}-${shortSecret}` }, speech: null },
    })),
    probeCodex: vi.fn(async () => ({
      found: true,
      compatible: true,
      signedIn: false,
      version: `1.${shortSecret}.0`,
      diagnostic: `Auth failed at ${macPath} using ${topSecretKey} and sk-ant-api03-leak1234567890abcdef`,
    })),
    probeClaudeCode: vi.fn(async () => ({
      found: true,
      compatible: true,
      signedIn: true,
      version: "1.0.0",
      diagnostic: null,
    })),
    invalidateCodexProject: vi.fn(async () => {}),
  } as unknown as DesktopAiRuntime;

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore,
    aiRuntime,
    godotService,
    managedProjectsRoot: managedRoot,
    recentProjectsFilePath,
    isPackaged: false,
    mcpCliPath: "/fake/cli/dist/index.js",
  });

  try {
    await mkdir(path.join(projectDir, ".pressmake"), { recursive: true });
    await mkdir(path.join(projectDir, "assets"), { recursive: true });
    await writeFile(
      path.join(projectDir, ".pressmake", "project.json"),
      JSON.stringify({
        projectId: "proj-m8",
        name: "M8 Demo",
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        createdAt: new Date().toISOString(),
      }),
      "utf8",
    );
    const defaultAssetPng = encodePngRgba({
      width: 2,
      height: 2,
      rgba: new Uint8Array([10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255, 10, 20, 30, 255]),
    });
    await writeFile(path.join(projectDir, "assets", "title-backdrop.png"), defaultAssetPng);

    // 1. DesktopInfo surfaces mcpCliPath cleanly
    const info = (await invoke(IPC_CHANNELS.getDesktopInfo)) as { mcpCliPath?: string };
    expect(info.mcpCliPath).toBe("/fake/cli/dist/index.js");

    await controller.authorizeProjectDir(projectDir);
    await invoke(IPC_CHANNELS.openProject, { projectDir, autoBootstrapV1: false });

    // 2. HTML export path grant cannot be misused for ZIP export and is one-shot
    const htmlOut = path.join(root, "game.html");
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: htmlOut });
    const pickedHtml = (await invoke(IPC_CHANNELS.pickExportHtmlPath, "m8-demo.html")) as {
      canceled: false;
      path: string;
    };
    expect(pickedHtml.canceled).toBe(false);
    await expect(
      invoke(IPC_CHANNELS.exportRevisionZip, {
        projectId: "proj-m8",
        projectSessionId,
        revision: 1,
        outZipPath: pickedHtml.path,
      }),
    ).rejects.toThrow(/not authorized/);
    await expect(
      invoke(IPC_CHANNELS.exportSingleFileHtml, {
        projectId: "proj-m8",
        projectSessionId,
        revision: 1,
        outHtmlPath: pickedHtml.path,
      }),
    ).resolves.toMatchObject({ outHtmlPath: pickedHtml.path, embeddedAssetCount: 2 });
    await expect(
      invoke(IPC_CHANNELS.exportSingleFileHtml, {
        projectId: "proj-m8",
        projectSessionId,
        revision: 1,
        outHtmlPath: pickedHtml.path,
      }),
    ).rejects.toThrow(/not authorized/);

    // 3. saveProjectCover writes .pressmake/cover.png and takes priority in listAllProjects()
    const customCoverPng = encodePngRgba({
      width: 4,
      height: 4,
      rgba: new Uint8Array(4 * 4 * 4).fill(220),
    });
    const coverRes = (await invoke(IPC_CHANNELS.saveProjectCover, {
      projectId: "proj-m8",
      projectSessionId,
      pngDataUrl: `data:image/png;base64,${customCoverPng.toString("base64")}`,
    })) as { ok: true; coverDataUrl: string };
    expect(coverRes.ok).toBe(true);
    const listed = await listAllProjects({
      canonicalManagedRoot: await realpath(managedRoot),
      recentStore: new RecentProjectsStore(recentProjectsFilePath),
    });
    expect(listed.projects.find((p) => p.projectId === "proj-m8")?.coverDataUrl).toBe(coverRes.coverDataUrl);

    // 4. saveStageClip validates EBML magic header & consumes clip grant
    const clipOut = path.join(root, "gameplay.webm");
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: clipOut });
    const pickedClip = (await invoke(IPC_CHANNELS.pickExportClipPath, "m8-clip.webm")) as {
      canceled: false;
      path: string;
    };
    await expect(
      invoke(IPC_CHANNELS.saveStageClip, {
        projectId: "proj-m8",
        projectSessionId,
        outClipPath: pickedClip.path,
        bytesBase64: Buffer.from("NOT_A_WEBM_HEADER_000000").toString("base64"),
      }),
    ).rejects.toThrow(/WebM/);

    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: clipOut });
    const pickedClip2 = (await invoke(IPC_CHANNELS.pickExportClipPath, "m8-clip.webm")) as {
      canceled: false;
      path: string;
    };
    const fakeWebm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(32, 0x42)]);
    await expect(
      invoke(IPC_CHANNELS.saveStageClip, {
        projectId: "proj-m8",
        projectSessionId,
        outClipPath: pickedClip2.path,
        bytesBase64: fakeWebm.toString("base64"),
      }),
    ).resolves.toMatchObject({ ok: true, bytes: fakeWebm.byteLength });
    expect(await readFile(pickedClip2.path)).toEqual(fakeWebm);

    // 5. Diagnostics ZIP grant survives closeProject() and redacts all secrets
    const diagOut = path.join(root, "diagnostics.zip");
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: diagOut });
    const pickedDiag = (await invoke(IPC_CHANNELS.pickExportDiagnosticsPath, "diag.zip")) as {
      canceled: false;
      path: string;
    };
    await invoke(IPC_CHANNELS.closeProject);
    const diagRes = (await invoke(IPC_CHANNELS.exportDiagnosticsZip, {
      outZipPath: pickedDiag.path,
    })) as { ok: true; fileCount: number; zipBytes: number };
    expect(diagRes.ok).toBe(true);
    expect(diagRes.fileCount).toBe(2);
    const zipEntries = extractZipEntries(await readFile(pickedDiag.path));
    const diagText = zipEntries.get("diagnostics.json")?.toString("utf8") ?? "";
    expect(diagText).toContain('"activeEngine": "pi-byok"');
    expect(diagText).not.toContain(topSecretKey);
    expect(diagText).not.toContain("sk-ant-api03-leak1234567890abcdef");
    expect(diagText).not.toContain(shortSecret);
    expect(diagText).not.toContain("private-user");
    expect(diagText).not.toContain("private-provider-id");
    expect(diagText).not.toMatch(/diagnostic"|details"|modelId"/);
    expect(JSON.parse(diagText)).toMatchObject({
      ai: {
        configuredProviderIds: ["openai"],
        mediaRouting: { imageDefaultConfigured: true, speechDefaultConfigured: false },
        codex: { found: true, compatible: true, signedIn: false, available: false, version: null },
        claudeCode: { available: true, version: "1.0.0" },
      },
      engines: { godot: { problem: "custom", webTemplatesInstalled: true, version: null } },
      activeProject: null,
    });
    expect(zipEntries.get("README.txt")?.toString("utf8")).toContain("EXCLUDES");

    // 6. When userData contains a fresh whitelisted local-3d-last-failure.json, exportDiagnosticsZip includes it!
    const diagUserData = path.join(root, "diag-user-data");
    await mkdir(diagUserData, { recursive: true });
    getAppPathMock.mockImplementation((name: string) => (name === "userData" ? diagUserData : root));
    const now = new Date();
    const lastFailure = {
      schemaVersion: 1,
      diagnosticId: "l3d_a1b2c3d4",
      recordedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString(),
      appVersion: "0.2.0",
      blenderVersion: "5.3.0",
      category: "vehicle",
      errorCode: "BLENDER_SCRIPT_REPAIR_EXHAUSTED",
      stage: "blender_exec",
      reasonCode: "BLENDER_EXIT_NONZERO",
      ruleId: "deprecated_use_auto_smooth",
      exceptionType: "AttributeError",
      lineNumber: 4,
      exitCode: 1,
    };
    await writeFile(path.join(diagUserData, "local-3d-last-failure.json"), JSON.stringify(lastFailure, null, 2), { mode: 0o600 });
    const diagOut2 = path.join(root, "diagnostics-with-l3d.zip");
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: diagOut2 });
    const pickedDiag2 = (await invoke(IPC_CHANNELS.pickExportDiagnosticsPath, "diag2.zip")) as { canceled: false; path: string };
    const diagRes2 = (await invoke(IPC_CHANNELS.exportDiagnosticsZip, {
      outZipPath: pickedDiag2.path,
    })) as { ok: true; fileCount: number; zipBytes: number };
    expect(diagRes2.ok).toBe(true);
    expect(diagRes2.fileCount).toBe(3);
    const zipEntries2 = extractZipEntries(await readFile(pickedDiag2.path));
    expect(JSON.parse(zipEntries2.get("local-3d-last-failure.json")!.toString("utf8"))).toEqual(lastFailure);
  } finally {
    getAppPathMock.mockReset();
    showSaveDialogMock.mockReset();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("scales capture rectangles by Electron zoom, clips their edges, and exposes only trusted clipboard writes", async () => {
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const capturePage = vi.fn(async () => ({ isEmpty: () => false, toPNG: () => Buffer.from("frame") }));
  const sender = { mainFrame: frame, capturePage, getZoomFactor: () => 1.5 };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);
  const controller = registerDesktopIpc({
    mainWindow: {
      isDestroyed: () => false, webContents: sender, getContentSize: () => [445, 310],
    } as unknown as BrowserWindow,
    worker: { onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: os.tmpdir(),
    isPackaged: true,
  });
  try {
    const capture = (x: number, y: number, width: number, height: number) =>
      invoke(IPC_CHANNELS.captureStageFrame, { rect: { x, y, width, height } });
    await expect(capture(100.4, 56.2, 222.9, 120.4)).resolves.toMatchObject({ dataUrl: expect.stringContaining("data:image/png") });
    expect(capturePage).toHaveBeenLastCalledWith({ x: 150, y: 84, width: 295, height: 181 });
    await capture(-10, 190, 50, 30);
    expect(capturePage).toHaveBeenLastCalledWith({ x: 0, y: 285, width: 60, height: 25 });
    await expect(capture(500, 0, 10, 10)).resolves.toEqual({ dataUrl: null });
    expect(capturePage).toHaveBeenCalledTimes(2);

    const copied = 'codex mcp add pressmake-studio -- pressmake mcp --workspace "/My Game"';
    await expect(invoke(IPC_CHANNELS.copyTextToClipboard, copied)).resolves.toEqual({ ok: true });
    await expect(invoke(IPC_CHANNELS.copyTextToClipboard, "a".repeat(256 * 1024 + 1))).rejects.toThrow();
    await expect(invoke(IPC_CHANNELS.copyTextToClipboard, { text: copied })).rejects.toThrow();
    const handler = handlers.get(IPC_CHANNELS.copyTextToClipboard)!;
    await expect(handler({ sender, senderFrame: { url: frame.url } }, copied)).rejects.toThrow(/non-main subframe/);
    await expect(handler({ sender: { mainFrame: frame }, senderFrame: frame }, copied)).rejects.toThrow(/unauthorized WebContents/);
    frame.url = "pressmake://other/index.html";
    await expect(invoke(IPC_CHANNELS.copyTextToClipboard, copied)).rejects.toThrow(/untrusted sender URL/);
    expect(writeClipboardMock).toHaveBeenCalledExactlyOnceWith(copied);
  } finally {
    writeClipboardMock.mockClear();
    controller.dispose();
  }
});

it("bounds tall cover dimensions and retries high-entropy PNGs until they fit the Hub byte cap", () => {
  const cover = (width: number, height: number) => {
    const png = encodePngRgba({ width, height, rgba: randomBytes(width * height * 4) });
    expect(png.byteLength).toBeGreaterThan(MAX_COVER_PNG_OUTPUT_BYTES);
    return processProjectCoverPng(`data:image/png;base64,${png.toString("base64")}`);
  };
  const tall = cover(200, 4000);
  expect(tall).toMatchObject({ width: 24, height: 480 });
  expect(tall.pngBuffer.byteLength).toBeLessThanOrEqual(MAX_COVER_PNG_OUTPUT_BYTES);
  const noisy = cover(480, 480);
  expect(noisy.height).toBeLessThan(480);
  expect(noisy.width).toBe(noisy.height);
  expect(noisy.pngBuffer.byteLength).toBeLessThanOrEqual(MAX_COVER_PNG_OUTPUT_BYTES);
});

it("fences paid media IPC, stages asset writes on the worker, and restricts workspace library imports", async () => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "pressmake-wave2-ipc-"));
  const firstDir = path.join(root, "project-a");
  const secondDir = path.join(root, "project-b");
  const userData = path.join(root, "user-data");
  const projectId = "project";
  const firstSession = "11111111-1111-4111-8111-111111111111";
  const secondSession = "22222222-2222-4222-8222-222222222222";
  const ids = { projectId, projectSessionId: firstSession };
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame, send: vi.fn() };
  const invoke = (channel: string, args?: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, args);
  await mkdir(path.join(firstDir, "assets"), { recursive: true });
  await mkdir(secondDir);
  const asset = path.join(firstDir, "assets", "tracked.png");
  const nativeFile = path.join(root, "chosen.wav");
  await writeFile(asset, "tracked media");
  await writeFile(nativeFile, "chosen media");
  if (process.platform !== "win32") await symlink(nativeFile, path.join(firstDir, "assets", "link.wav"));
  getAppPathMock.mockImplementation(() => userData);
  showOpenDialogMock.mockResolvedValue({ filePaths: [nativeFile], canceled: false });
  const delayed = gate();
  const reply = { outcome: "pending", provider: "fixture", model: "fixture" };
  const generateSfx = vi.fn(async () => { await delayed.promise; return reply; });
  const generateMusic = vi.fn(async () => { await delayed.promise; return reply; });
  const generateModel3d = vi.fn(async () => { await delayed.promise; return { ...reply, providerJobId: "fixture-job" }; });
  const resumeMediaOperation = vi.fn(async () => ({ result: reply, kind: "sfx", operationId: "operation-1" }));
  const mediaOperations = [{ kind: "sfx", operationId: "operation-1" }];
  const completedHash = "a".repeat(64);
  const readyFile = { path: "assets/collected.wav", bytes: 100, kind: "audio", editable: false, sourceContentHash: completedHash };
  const previousFile = { ...readyFile, path: "assets/old-target.wav", sourceContentHash: "b".repeat(64) };
  const readCompletedMediaOperationHashes = vi.fn(() => new Map([[completedHash, mediaOperations]]));
  let deliverNotice!: (notice: MediaJobReadyNotice) => void;
  const unsubscribeNotice = vi.fn();
  const call = vi.fn(async (method: string, req?: unknown) => {
    if (method === "openProject") {
      const workspaceDir = (req as { projectDir: string }).projectDir;
      return { workspaceDir, project: { projectId }, projectSessionId: workspaceDir === firstDir ? firstSession : secondSession };
    }
    if (method === "listWorkspaceFiles") return [readyFile, previousFile];
    if (method === "useAssetFromLibrary" || method === "convertBlendToGlb") return { committed: true };
    return {};
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    aiRuntime: {
      generateSfx, generateMusic, generateModel3d, resumeMediaOperation, readCompletedMediaOperationHashes,
      subscribeMediaJobReady: (listener: typeof deliverNotice) => { deliverNotice = listener; return unsubscribeNotice; },
      invalidateCodexProject: vi.fn(async () => {}), getLibraryRoots: () => [path.join(userData, "library")],
    } as unknown as DesktopAiRuntime,
    secretStore: new InMemorySecretStore(), managedProjectsRoot: root, isPackaged: false,
  });

  try {
    await invoke(IPC_CHANNELS.openProject, { projectDir: firstDir });
    await expect(invoke(IPC_CHANNELS.listWorkspaceFiles, { ...ids, mediaOperations })).resolves.toEqual([
      { ...readyFile, collectedMediaOperations: mediaOperations },
      previousFile,
    ]);
    expect(readCompletedMediaOperationHashes).toHaveBeenCalledWith(projectId, mediaOperations);
    const adopt = { ...ids, assetId: "lib0:tracked.png", targetPath: "assets/imported.png" };
    const convert = { ...ids, inputRelPath: "assets/source.blend", outputRelPath: "assets/target.glb" };
    await expect(invoke(IPC_CHANNELS.useAssetFromLibrary, adopt)).rejects.toThrow(/expectedRevision/);
    await expect(invoke(IPC_CHANNELS.convertBlendToGlb, convert)).rejects.toThrow(/turnToken/);
    const fence = { expectedRevision: 2, expectedCasVersion: 3, turnToken: "verified-turn" };
    await invoke(IPC_CHANNELS.useAssetFromLibrary, { ...adopt, ...fence });
    await invoke(IPC_CHANNELS.convertBlendToGlb, { ...convert, ...fence });
    expect(call).toHaveBeenCalledWith("useAssetFromLibrary", { ...adopt, ...fence }, 180_000);
    expect(call).toHaveBeenCalledWith("convertBlendToGlb", { ...convert, ...fence }, 420_000);

    await expect(invoke(IPC_CHANNELS.importAssetToUserLibrary, { sourcePath: asset, targetRelPath: "copy.png" }))
      .rejects.toThrow(/native file picker/);
    await expect(invoke(IPC_CHANNELS.importAssetToUserLibrary, { projectId, workspaceRelPath: "assets/tracked.png", targetRelPath: "copy.png" }))
      .rejects.toThrow();
    const workspaceImport = { ...ids, workspaceRelPath: "assets/tracked.png", targetRelPath: "copy.png" };
    await expect(invoke(IPC_CHANNELS.importAssetToUserLibrary, workspaceImport)).resolves.toMatchObject({ path: "copy.png", bytes: 13 });
    if (process.platform !== "win32") {
      await expect(invoke(IPC_CHANNELS.importAssetToUserLibrary, { ...ids, workspaceRelPath: "assets/link.wav", targetRelPath: "link.wav" }))
        .rejects.toThrow(/symlink/i);
    }
    await expect(invoke(IPC_CHANNELS.importAssetToUserLibrary, { ...workspaceImport, workspaceRelPath: "dist/tracked.png" }))
      .rejects.toThrow(/ignored/i);
    await invoke(IPC_CHANNELS.pickLocalAssetFile);
    const modelFile = path.join(root, "chosen.glb");
    await writeFile(modelFile, "native model selection");
    showOpenDialogMock.mockResolvedValueOnce({ filePaths: [modelFile], canceled: false });
    const localModel = { ...ids, ...fence, slotId: "hero-prop", sourceFilePath: modelFile };
    await expect(invoke(IPC_CHANNELS.importAndAdoptLocalAsset, localModel)).rejects.toThrow(/native file picker/);
    await expect(
      invoke(IPC_CHANNELS.adoptVerifiedAssetToSession, {
        ...ids,
        slotId: "hero-prop",
        sourceFilePath: modelFile,
      }),
    ).rejects.toThrow(/native file picker/);
    await expect(invoke(IPC_CHANNELS.pickLocalAssetFile, "model3d")).resolves.toMatchObject({ path: modelFile });
    expect(showOpenDialogMock.mock.lastCall?.[1]).toMatchObject({ filters: [{ extensions: ["glb"] }] });
    await invoke(IPC_CHANNELS.importAndAdoptLocalAsset, localModel);
    const expectedModelFile = await realpath(modelFile);
    const normalizedModelFile = process.platform === "win32" ? expectedModelFile.toLowerCase() : expectedModelFile;
    expect(call).toHaveBeenCalledWith("importAndAdoptLocalAsset", {
      ...localModel,
      sourceFilePath: normalizedModelFile,
    });
    await invoke(IPC_CHANNELS.adoptVerifiedAssetToSession, {
      ...ids,
      slotId: "hero-prop",
      sourceFilePath: modelFile,
      label: "Swap model via verified session IPC",
    });
    expect(call).toHaveBeenCalledWith("adoptVerifiedAssetToSession", {
      ...ids,
      slotId: "hero-prop",
      sourceFilePath: normalizedModelFile,
      label: "Swap model via verified session IPC",
    });
    await invoke(IPC_CHANNELS.adoptVerifiedAssetToSession, {
      ...ids,
      slotId: "hero-prop",
      mediaJobId: "job-verified-1",
    });
    expect(call).toHaveBeenCalledWith("adoptVerifiedAssetToSession", {
      ...ids,
      slotId: "hero-prop",
      mediaJobId: "job-verified-1",
    });
    const resume = { ...ids, kind: "sfx", operationId: "operation-1" };
    await expect(invoke(IPC_CHANNELS.resumeMediaOperation, resume)).resolves.toMatchObject({ kind: "sfx", operationId: "operation-1" });
    expect(resumeMediaOperation).toHaveBeenCalledWith(projectId, "sfx", "operation-1", expect.any(AbortSignal), { caller: "workbench" });
    await expect(invoke(IPC_CHANNELS.resumeMediaOperation, { ...resume, waitSeconds: 0 })).resolves.toMatchObject({ kind: "sfx" });
    expect(resumeMediaOperation).toHaveBeenLastCalledWith(projectId, "sfx", "operation-1", expect.any(AbortSignal), { caller: "workbench", waitBudgetMs: 0 });
    const notice = {
      jobId: "job-1", projectId, operationId: "operation-1", kind: "sfx", outcome: "completed",
      provider: "fixture", model: "fixture", settledAt: new Date().toISOString(), version: 1,
    } as const;
    deliverNotice({ ...notice, projectId: "other-project" });
    expect(sender.send).not.toHaveBeenCalledWith(IPC_CHANNELS.mediaJobReadyPush, expect.any(Object));
    deliverNotice(notice);
    expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.mediaJobReadyPush, { ...notice, projectSessionId: firstSession });

    const pending = [];
    for (const channel of [IPC_CHANNELS.generateSfxAsset, IPC_CHANNELS.generateMusicAsset, IPC_CHANNELS.generateModel3dAsset]) {
      await expect(invoke(channel, { ...ids, prompt: "fixture" })).rejects.toThrow(/idempotencyKey/);
      await expect(invoke(channel, { ...ids, prompt: "fixture", idempotencyKey: "bad-wait", waitSeconds: -1 })).rejects.toThrow();
      pending.push(expect(invoke(channel, { ...ids, prompt: "fixture", idempotencyKey: "operation-1" }))
        .rejects.toThrow(/Project session has changed/));
    }
    expect(generateSfx).toHaveBeenCalledWith(
      { projectId, sessionId: firstSession, prompt: "fixture", idempotencyKey: "operation-1" },
      expect.any(AbortSignal),
    );
    expect(generateMusic).toHaveBeenCalledWith(
      { projectId, sessionId: firstSession, prompt: "fixture", idempotencyKey: "operation-1" },
      expect.any(AbortSignal),
    );
    await invoke(IPC_CHANNELS.openProject, { projectDir: secondDir });
    delayed.release();
    await Promise.all(pending);
    await expect(invoke(IPC_CHANNELS.searchAssetLibrary, ids)).rejects.toThrow(/Project session has changed/);
    await expect(invoke(IPC_CHANNELS.resumeMediaOperation, resume)).rejects.toThrow(/Project session has changed/);
    await expect(invoke(IPC_CHANNELS.importAssetToUserLibrary, workspaceImport)).rejects.toThrow(/Project session has changed/);
    await expect(invoke(IPC_CHANNELS.importAssetToUserLibrary, { sourcePath: nativeFile, targetRelPath: "global.wav" }))
      .resolves.toMatchObject({ path: "global.wav" });
  } finally {
    delayed.release();
    controller.dispose();
    expect(unsubscribeNotice).toHaveBeenCalledOnce();
    getAppPathMock.mockReset();
    showOpenDialogMock.mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it("wires Wave B IPC channels (verificationTrack, runFullShipVerification, getShareSummary, engine plugins persistence, onboarding capabilities)", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-waveb-ipc-"));
  const userDataDir = path.join(root, "userdata");
  await mkdir(userDataDir, { recursive: true });
  getAppPathMock.mockImplementation((name: string) => (name === "userData" ? userDataDir : root));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    beginFrameSubscription: vi.fn(),
    endFrameSubscription: vi.fn(),
  });
  const invoke = (channel: string, args?: unknown) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, args);

  const projectSessionId = "22222222-2222-4222-8222-222222222222";
  const projectId = "proj-waveb";
  const enabledPlugins = new Set<string>();
  const call = vi.fn(async (method: string, req?: Record<string, unknown>) => {
    if (method === "openProject") {
      return {
        project: { projectId, name: "WaveB", engineId: "three-3d", skeletonId: "blank", createdAt: "2026-01-01" },
        projectSessionId,
        workspaceDir: root,
        pointers: { previewRev: 2, casVersion: 4 },
      };
    }
    if (method === "submitAgentTurn") return { committed: true, verificationTrack: req?.verificationTrack };
    if (method === "runFullShipVerification") {
      return {
        ok: true,
        promotable: true,
        revision: 2,
        verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate",
        needsFullShipCheck: false,
        durationMs: 120,
        reasons: [],
      };
    }
    if (method === "getShareSummary") {
      return {
        revision: 2,
        readiness: { readyForInstantShare: true, recommendsFullShipCheck: true, reasonZh: "fast", status: "boot_smoke_only" },
        options: { configuredProviders: req?.configuredDeployProviders ?? [], oneClickCloudReady: true, primary: [] },
      };
    }
    if (method === "getEnginePlugins") {
      return {
        plugins: [{ id: "godot-4", engineId: "godot-4", name: "Godot 4 Engine", nameZh: "Godot 4 原生引擎插件", descriptionZh: "opt", enabled: enabledPlugins.has("godot-4"), defaultEnabled: false, requiresLocalBinary: true }],
        enabledPlugins: [...enabledPlugins],
      };
    }
    if (method === "setEnginePluginEnabled") {
      if (req?.enabled) enabledPlugins.add(String(req.pluginId));
      else enabledPlugins.delete(String(req?.pluginId));
      return {
        plugins: [{ id: "godot-4", engineId: "godot-4", name: "Godot 4 Engine", nameZh: "Godot 4 原生引擎插件", descriptionZh: "opt", enabled: enabledPlugins.has("godot-4"), defaultEnabled: false, requiresLocalBinary: true }],
        enabledPlugins: [...enabledPlugins],
      };
    }
    throw new Error(`Unexpected worker RPC: ${method}`);
  });

  const secretStore = new InMemorySecretStore();
  await secretStore.setSecret("deploy:cloudflare-pages", JSON.stringify({ secret: "tok-1" }));
  const aiRuntime = new DesktopAiRuntime(secretStore, { settingsFilePath: path.join(userDataDir, "ai-settings.json") });
  vi.spyOn(aiRuntime, "probeCodex").mockResolvedValue({
    found: true, binaryPath: "/usr/local/bin/codex", realPath: "/usr/local/bin/codex",
    source: "path", version: "0.1.0", compatible: true, signedIn: true, accountEmail: "a@b.c",
    models: [], discoveredMcpServers: [], imageGenerationAvailable: false, diagnostic: null,
    checkedAt: new Date().toISOString(),
  });
  vi.spyOn(aiRuntime, "probeClaudeCode").mockResolvedValue({
    found: false, binaryPath: null, realPath: null, source: "none", version: null,
    compatible: false, signedIn: false, accountEmail: null, models: [], diagnostic: null,
    checkedAt: new Date().toISOString(),
  });
  const probeAcpSpy = vi.spyOn(aiRuntime, "probeAcpAgent").mockResolvedValue({
    agentId: "antigravity", displayName: "Antigravity CLI",
    found: false, binaryPath: null, realPath: null, source: "none", version: null,
    compatible: false, signedIn: false, authStatus: "unknown", tierName: null,
    supportsHttpMcp: false, supportsFork: false, supportsImages: false,
    models: [], modes: [], diagnostic: null, checkedAt: new Date().toISOString(),
  });

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore,
    aiRuntime,
    isPackaged: false,
    managedProjectsRoot: root,
  });
  try {
    await controller.authorizeProjectDir(root);
    await invoke(IPC_CHANNELS.openProject, { projectDir: root });

    await expect(invoke(IPC_CHANNELS.submitAgentTurn, {
      projectId, projectSessionId, prompt: "微调速度", expectedRevision: 2, expectedCasVersion: 4,
      verificationTrack: "fast_tweak",
    })).resolves.toMatchObject({ committed: true, verificationTrack: "fast_tweak" });
    await expect(invoke(IPC_CHANNELS.submitAgentTurn, {
      projectId, projectSessionId, prompt: "bad", expectedRevision: 2, expectedCasVersion: 4,
      verificationTrack: "invalid_track",
    })).rejects.toThrow();

    await expect(invoke(IPC_CHANNELS.runFullShipVerification, { projectId, projectSessionId }))
      .resolves.toMatchObject({ ok: true, revision: 2, needsFullShipCheck: false });
    expect(call).toHaveBeenCalledWith("runFullShipVerification", { projectId, projectSessionId }, 300_000);

    await expect(invoke(IPC_CHANNELS.getShareSummary, { projectId, projectSessionId }))
      .resolves.toMatchObject({ revision: 2, options: { configuredProviders: ["cloudflare-pages"] } });
    expect(call).toHaveBeenCalledWith("getShareSummary", {
      projectId, projectSessionId, configuredDeployProviders: ["cloudflare-pages"],
    });

    expect(await invoke(IPC_CHANNELS.getEnginePlugins)).toMatchObject({ enabledPlugins: [] });
    expect(await invoke(IPC_CHANNELS.setEnginePluginEnabled, { pluginId: "godot-4", enabled: true }))
      .toMatchObject({ enabledPlugins: ["godot-4"] });

    const caps = await invoke(IPC_CHANNELS.getOnboardingCapabilities) as Record<string, unknown>;
    expect(probeAcpSpy).toHaveBeenCalledWith({ agentId: "antigravity", includeQuotas: false });
    expect(caps).toMatchObject({
      aiReady: true,
      recommendedEngine: "codex-cli",
      detectedLocalAgents: ["codex-cli"],
      optionalPlugins: { godotEnabled: true },
      shareHosting: { configuredProviders: ["cloudflare-pages"], oneClickCloudReady: true },
      threeDAssetPipeline: { ready: true, needsSetup: false },
    });

    const acpProbe = await invoke(IPC_CHANNELS.probeAcpAgentStatus, { agentId: "antigravity" }) as Record<string, unknown>;
    expect(acpProbe).toMatchObject({ agentId: "antigravity", found: false });
  } finally {
    controller.dispose();
    await aiRuntime.disposeAll();
    getAppPathMock.mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it("pre-gates public cloud uploads before reading or uploading bytes, allows byo-zip/allowPreviewShare, and persists verified deploy receipts", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-cloud-pregate-ipc-"));
  const userDataDir = path.join(root, "userdata");
  await mkdir(path.join(root, ".pressmake"), { recursive: true });
  await mkdir(userDataDir, { recursive: true });
  getAppPathMock.mockImplementation((name: string) => (name === "userData" ? userDataDir : root));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    beginFrameSubscription: vi.fn(),
    endFrameSubscription: vi.fn(),
  });
  const invoke = (channel: string, args?: unknown) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, args);

  const projectSessionId = "33333333-3333-4333-8333-333333333333";
  const projectId = "proj-cloud-gate";
  let shareStatus: "boot_smoke_only" | "failed" | "gameplay_verified" = "boot_smoke_only";
  let failShipCheckAfterReading = false;
  const call = vi.fn(async (method: string) => {
    if (method === "openProject") {
      return {
        project: { projectId, name: "Cloud Gate", engineId: "three-3d", skeletonId: "blank", createdAt: "2026-01-01" },
        projectSessionId,
        workspaceDir: root,
        pointers: { previewRev: 2, casVersion: 4 },
      };
    }
    if (method === "getShareSummary") {
      return {
        revision: 2,
        readiness: {
          readyForInstantShare: shareStatus !== "failed",
          recommendsFullShipCheck: shareStatus !== "gameplay_verified",
          verificationStatus: shareStatus,
          status: shareStatus,
          reasonZh: shareStatus,
        },
        options: { configuredProviders: ["cloudflare-pages"], oneClickCloudReady: true, primary: [] },
      };
    }
    if (method === "resolveCloudCover") return null;
    if (method === "readSealedArtifactEntries") {
      if (failShipCheckAfterReading) shareStatus = "failed";
      return {
        revision: 2,
        engineId: "three-3d",
        projectName: "Cloud Gate",
        sourceRev: "b".repeat(64),
        entry: "index.html",
        artifactDigestHex: "a".repeat(64),
        artifactDigestLabel: "a".repeat(26),
        totalBytes: 24,
        files: [{ relPath: "index.html", bytesBase64: Buffer.from("<h1>Gate</h1>").toString("base64") }],
      };
    }
    if (method === "markRevisionPublished") {
      return {
        project: { projectId, name: "Cloud Gate", engineId: "three-3d", skeletonId: "blank", createdAt: "2026-01-01" },
        projectSessionId,
        workspaceDir: root,
        pointers: { previewRev: 2, publishedRev: 2, casVersion: 4 },
      };
    }
    throw new Error(`Unexpected worker RPC: ${method}`);
  });

  const secretStore = new InMemorySecretStore();
  const receipt = {
    provider: "cloudflare-pages" as const,
    deploymentId: "cf-receipt-test",
    artifactDigestHex: "a".repeat(64),
    contentFingerprint: "c".repeat(64),
    verifiedLive: true,
    liveUrl: "https://example.pages.dev/",
    uploadedFileCount: 1,
    skippedFileCount: 0,
    totalBytes: 13,
    publishedAt: "2026-12-04T10:15:00.000Z",
    warnings: [] as string[],
  };
  const deploy = vi.spyOn(CloudflarePagesDeployAdapter.prototype, "deploy").mockResolvedValue({
    ...receipt,
    releaseMarker: {
      schemaVersion: 1, provider: receipt.provider, releaseId: receipt.deploymentId,
      artifactDigestHex: receipt.artifactDigestHex, contentFingerprint: receipt.contentFingerprint,
      entry: "index.html", publishedAt: receipt.publishedAt, fileCount: 1, totalBytes: receipt.totalBytes,
    },
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore,
    isPackaged: false,
    managedProjectsRoot: root,
  });

  try {
    await controller.authorizeProjectDir(root);
    await invoke(IPC_CHANNELS.openProject, { projectDir: root });

    const coverRequest = { projectId, projectSessionId, revision: 2, artifactDigestHex: "a".repeat(64) };
    await expect(invoke(CLOUD_IPC_CHANNELS.resolveCloudCover, {
      ...coverRequest, posterPath: "../outside.png",
    })).rejects.toThrow();
    await expect(invoke(CLOUD_IPC_CHANNELS.resolveCloudCover, {
      ...coverRequest, projectSessionId: "44444444-4444-4444-8444-444444444444",
    })).rejects.toThrow();
    expect(call.mock.calls.filter(([method]) => method === "resolveCloudCover")).toHaveLength(0);
    await expect(invoke(CLOUD_IPC_CHANNELS.resolveCloudCover, coverRequest)).resolves.toBeNull();
    expect(call).toHaveBeenCalledWith("resolveCloudCover", coverRequest);

    // item339: ready smoke reaches credential validation without automatic replay.
    shareStatus = "boot_smoke_only";
    await expect(
      invoke(IPC_CHANNELS.publishProjectToCloud, {
        projectId,
        projectSessionId,
        revision: 2,
        providerId: "cloudflare-pages",
        config: { accountId: "acc", projectName: "demo" },
      }),
    ).rejects.toThrow(/Save credentials/i);
    const reads = () => call.mock.calls.filter(([method]) => method === "readSealedArtifactEntries").length;
    expect(reads()).toBe(1);

    // 2. failed ship verification revision MUST also be refused BEFORE readSealedArtifactEntries!
    shareStatus = "failed";
    await expect(
      invoke(IPC_CHANNELS.publishProjectToCloud, {
        projectId,
        projectSessionId,
        revision: 2,
        providerId: "github-pages",
        config: { owner: "o", repo: "r" },
      }),
    ).rejects.toThrow(/启动检查/);
    expect(reads()).toBe(1);

    // 3. Local byo-zip bypasses the public cloud gameplay_verified gate cleanly
    const outZipPath = path.join(root, "local-byo.zip");
    await controller.authorizeExportPath(outZipPath);
    const byoRes = (await invoke(IPC_CHANNELS.publishProjectToCloud, {
      projectId,
      projectSessionId,
      revision: 2,
      providerId: "byo-zip",
      outZipPath,
      config: {},
    })) as { ok: boolean; providerId: string; outZipPath?: string };
    expect(byoRes.ok).toBe(true);
    expect(byoRes.providerId).toBe("byo-zip");
    expect(call).toHaveBeenCalledWith("readSealedArtifactEntries", expect.objectContaining({ revision: 2 }));

    // 4. Explicit allowPreviewShare: true bypasses the pre-gate (reaches credential lookup cleanly)
    shareStatus = "boot_smoke_only";
    await expect(
      invoke(IPC_CHANNELS.publishProjectToCloud, {
        projectId,
        projectSessionId,
        revision: 2,
        providerId: "cloudflare-pages",
        allowPreviewShare: true,
        config: { accountId: "acc", projectName: "demo" },
      }),
    ).rejects.toThrow(/Save credentials/i);

    await secretStore.setSecret("deploy:cloudflare-pages", JSON.stringify({
      endpoint: DEFAULT_CLOUDFLARE_API_BASE, secret: "test-token",
    }));
    const cloudRequest = {
      projectId, projectSessionId, revision: 2, providerId: "cloudflare-pages",
      config: { accountId: "acc", projectName: "demo" },
    };
    shareStatus = "gameplay_verified";
    failShipCheckAfterReading = true;
    await expect(invoke(IPC_CHANNELS.publishProjectToCloud, cloudRequest)).rejects.toThrow(/启动检查/);
    expect(deploy).not.toHaveBeenCalled();
    failShipCheckAfterReading = false;
    shareStatus = "boot_smoke_only";
    await expect(invoke(IPC_CHANNELS.publishProjectToCloud, cloudRequest)).resolves.toMatchObject({ verifiedLive: true });
    expect(deploy).toHaveBeenCalledTimes(1);
    const recorded = JSON.parse(await readFile(path.join(root, ".pressmake", "deploy-receipts.json"), "utf8"));
    expect(recorded.receipts).toEqual([expect.objectContaining({
      revision: 2, artifactDigestHex: receipt.artifactDigestHex, publishedAt: receipt.publishedAt,
      deploymentId: receipt.deploymentId, liveUrl: receipt.liveUrl, verifiedLive: true,
    })]);
  } finally {
    deploy.mockRestore();
    controller.dispose();
    getAppPathMock.mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it("eliminates engine plugin hydration startup races, re-hydrates across worker generations, and serializes rapid toggle writes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-plugin-hydration-ipc-"));
  const userDataDir = path.join(root, "userdata");
  await mkdir(userDataDir, { recursive: true });
  await writeFile(
    path.join(userDataDir, "engine-plugins.json"),
    JSON.stringify({ schemaVersion: 1, enabledPlugins: ["godot-4"] }, null, 2),
    "utf8",
  );
  getAppPathMock.mockImplementation((name: string) => (name === "userData" ? userDataDir : root));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    beginFrameSubscription: vi.fn(),
    endFrameSubscription: vi.fn(),
  });
  const invoke = (channel: string, args?: unknown) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, args);

  let workerGeneration = 1;
  const enabledPlugins = new Set<string>();
  const hydrateEntered = gate();
  const releaseHydrate = gate();
  let holdFirstHydrate = true;
  const setCalls: Array<{ pluginId: string; enabled: boolean }> = [];

  const call = vi.fn(async (method: string, req?: Record<string, unknown>) => {
    if (method === "getEnginePlugins") {
      return {
        plugins: [
          {
            id: "godot-4",
            engineId: "godot-4",
            name: "Godot 4 Engine",
            nameZh: "Godot 4 原生引擎插件",
            descriptionZh: "opt",
            enabled: enabledPlugins.has("godot-4"),
            defaultEnabled: false,
            requiresLocalBinary: true,
          },
        ],
        enabledPlugins: [...enabledPlugins],
      };
    }
    if (method === "setEnginePluginEnabled") {
      const pluginId = String(req?.pluginId);
      const enabled = Boolean(req?.enabled);
      setCalls.push({ pluginId, enabled });
      if (holdFirstHydrate && enabled) {
        holdFirstHydrate = false;
        hydrateEntered.release();
        await releaseHydrate.promise;
      }
      if (enabled) enabledPlugins.add(pluginId);
      else enabledPlugins.delete(pluginId);
      return {
        plugins: [
          {
            id: "godot-4",
            engineId: "godot-4",
            name: "Godot 4 Engine",
            nameZh: "Godot 4 原生引擎插件",
            descriptionZh: "opt",
            enabled: enabledPlugins.has("godot-4"),
            defaultEnabled: false,
            requiresLocalBinary: true,
          },
        ],
        enabledPlugins: [...enabledPlugins],
      };
    }
    throw new Error(`Unexpected worker RPC: ${method}`);
  });

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: {
      call,
      onEvent: () => () => {},
      getGeneration: () => workerGeneration,
    } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    isPackaged: false,
    managedProjectsRoot: root,
  });

  try {
    // 1. Concurrent startup callers MUST all await the single shared hydration promise!
    const p1 = invoke(IPC_CHANNELS.getEnginePlugins);
    await hydrateEntered.promise;
    const p2 = invoke(IPC_CHANNELS.getEnginePlugins);
    const p3 = invoke(IPC_CHANNELS.getOnboardingCapabilities);
    releaseHydrate.release();

    const [r1, r2, r3] = (await Promise.all([p1, p2, p3])) as [
      { enabledPlugins: string[] },
      { enabledPlugins: string[] },
      { optionalPlugins: { godotEnabled: boolean } },
    ];
    expect(r1.enabledPlugins).toEqual(["godot-4"]);
    expect(r2.enabledPlugins).toEqual(["godot-4"]);
    expect(r3.optionalPlugins.godotEnabled).toBe(true);
    expect(setCalls).toEqual([{ pluginId: "godot-4", enabled: true }]);

    // 2. Rapid concurrent toggles serialize strictly in order and persist valid final JSON
    const togglePromises = [
      invoke(IPC_CHANNELS.setEnginePluginEnabled, { pluginId: "godot-4", enabled: false }),
      invoke(IPC_CHANNELS.setEnginePluginEnabled, { pluginId: "godot-4", enabled: true }),
      invoke(IPC_CHANNELS.setEnginePluginEnabled, { pluginId: "godot-4", enabled: false }),
      invoke(IPC_CHANNELS.setEnginePluginEnabled, { pluginId: "godot-4", enabled: true }),
    ];
    const toggleResults = (await Promise.all(togglePromises)) as Array<{ enabledPlugins: string[] }>;
    expect(toggleResults.map((r) => r.enabledPlugins)).toEqual([
      [],
      ["godot-4"],
      [],
      ["godot-4"],
    ]);
    const savedOnDisk = JSON.parse(await readFile(path.join(userDataDir, "engine-plugins.json"), "utf8"));
    expect(savedOnDisk.enabledPlugins).toEqual(["godot-4"]);

    // 3. New worker generation re-hydrates persisted preference cleanly
    enabledPlugins.clear();
    workerGeneration = 2;
    const afterRestart = (await invoke(IPC_CHANNELS.getEnginePlugins)) as { enabledPlugins: string[] };
    expect(afterRestart.enabledPlugins).toEqual(["godot-4"]);
  } finally {
    releaseHydrate.release();
    controller.dispose();
    getAppPathMock.mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it("routes CreatorSession and UI skin IPC with active session fencing and strict validation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-creator-session-ipc-"));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    beginFrameSubscription: vi.fn(),
    endFrameSubscription: vi.fn(),
  });
  const projectSessionId = "33333333-3333-4333-8333-333333333333";
  const staleSessionId = "44444444-4444-4444-8444-444444444444";
  const baseReq = { projectId: "proj-session", projectSessionId };
  const invoke = (channel: string, args: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, args);

  const call = vi.fn(async (method: string, payload?: unknown, timeoutMs?: number) => {
    if (method === "openProject") {
      return {
        project: {
          projectId: baseReq.projectId,
          name: "Session Test",
          engineId: "three-3d",
          skeletonId: "skyward-drift",
          createdAt: "2026-01-01",
        },
        projectSessionId,
        workspaceDir: root,
      };
    }
    return { ok: true, method, payload, timeoutMs };
  });

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    isPackaged: false,
    managedProjectsRoot: root,
  });

  try {
    await controller.authorizeProjectDir(root);
    await invoke(IPC_CHANNELS.openProject, { projectDir: root });

    const skinRequest = { ...baseReq, action: "preview", themePrompt: "Copper trim", expectedRevision: 1, expectedCasVersion: 2 };
    const skinHandler = handlers.get(IPC_CHANNELS.produceUiSkin)!;
    await expect(skinHandler({ sender, senderFrame: { ...frame } }, skinRequest)).rejects.toThrow(/non-main subframe/i);
    await expect(invoke(IPC_CHANNELS.produceUiSkin, { ...skinRequest, projectSessionId: staleSessionId }))
      .rejects.toThrow(/session has changed/i);
    await expect(invoke(IPC_CHANNELS.produceUiSkin, { ...skinRequest, workspaceDir: root })).rejects.toThrow();
    await expect(invoke(IPC_CHANNELS.produceUiSkin, { ...skinRequest, descriptorPath: path.join(root, "fixture.json") }))
      .rejects.toThrow();
    expect(call.mock.calls.some(([method]) => method === "produceUiSkin")).toBe(false);
    await expect(invoke(IPC_CHANNELS.produceUiSkin, skinRequest)).resolves.toMatchObject({
      method: "produceUiSkin", payload: { ...skinRequest, turnToken: expect.any(String) }, timeoutMs: 300_000,
    });

    // Stale projectSessionId and non-main subframes MUST be rejected across CreatorSession IPCs
    await expect(
      invoke(IPC_CHANNELS.getCreatorSessionState, { projectId: baseReq.projectId, projectSessionId: staleSessionId }),
    ).rejects.toThrow(/session has changed/i);
    await expect(
      handlers.get(IPC_CHANNELS.dispatchEditCommand)!({ sender, senderFrame: { ...frame } }, {
        ...baseReq,
        command: {
          operationId: "op-subframe",
          projectSessionEpoch: 1,
          expectedDocumentRevision: 0,
          target: { kind: "param", key: "topSpeed" },
          patch: { topSpeed: 42 },
          applyPolicy: "live",
          source: "slider",
        },
      }),
    ).rejects.toThrow(/non-main subframe/i);

    // Happy paths forward cleanly to worker with authoritative projectSessionId
    await expect(invoke(IPC_CHANNELS.getCreatorSessionState, baseReq)).resolves.toMatchObject({
      ok: true,
      method: "getCreatorSessionState",
    });

    const editCommand = {
      operationId: "op-1",
      projectSessionEpoch: 1,
      expectedDocumentRevision: 0,
      target: { kind: "camera", entityId: "main-camera" },
      patch: { chaseDistance: 5.0 },
      applyPolicy: "live",
      source: "inspector",
    };
    await expect(
      invoke(IPC_CHANNELS.dispatchEditCommand, { ...baseReq, command: editCommand }),
    ).resolves.toMatchObject({ ok: true, method: "dispatchEditCommand" });

    await expect(
      invoke(IPC_CHANNELS.ackStageRevision, {
        ...baseReq,
        projectSessionEpoch: 1,
        appliedRevision: 1,
        ok: true,
        operationId: "op-1",
        entityId: "main-camera",
        appliedProps: { chaseDistance: 5.0 },
        applyPolicy: "live",
      }),
    ).resolves.toMatchObject({ ok: true, method: "ackStageRevision" });

    await expect(
      invoke(IPC_CHANNELS.undoEditCommand, { ...baseReq, projectSessionEpoch: 1 }),
    ).resolves.toMatchObject({ ok: true, method: "undoEditCommand" });

    await expect(
      invoke(IPC_CHANNELS.redoEditCommand, { ...baseReq, projectSessionEpoch: 1 }),
    ).resolves.toMatchObject({ ok: true, method: "redoEditCommand" });

    await expect(
      invoke(IPC_CHANNELS.createCreatorCheckpoint, { ...baseReq, label: "Save draft", promoteToRevision: false }),
    ).resolves.toMatchObject({ ok: true, method: "createCreatorCheckpoint", timeoutMs: 30_000 });

    await expect(
      invoke(IPC_CHANNELS.createCreatorCheckpoint, { ...baseReq, label: "Promote", promoteToRevision: true }),
    ).resolves.toMatchObject({ ok: true, method: "createCreatorCheckpoint", timeoutMs: 180_000 });

    await expect(
      invoke(IPC_CHANNELS.resolveDeclaredNaturalLanguageEdit, {
        ...baseReq,
        text: "把追尾镜头拉近一点",
        selectedEntityId: "main-camera",
      }),
    ).resolves.toMatchObject({ ok: true, method: "resolveDeclaredNaturalLanguageEdit", timeoutMs: 15_000 });

    const longPromptText = "Perform an extensive AAA-quality polishing pass. ".repeat(70);
    expect(longPromptText.length).toBeGreaterThan(3000);
    await expect(
      invoke(IPC_CHANNELS.resolveDeclaredNaturalLanguageEdit, {
        ...baseReq,
        text: longPromptText,
      }),
    ).resolves.toMatchObject({ ok: true, method: "resolveDeclaredNaturalLanguageEdit", timeoutMs: 15_000 });

    expect(call).toHaveBeenCalledWith("getCreatorSessionState", { ...baseReq }, 30_000);
    expect(call).toHaveBeenCalledWith("dispatchEditCommand", { ...baseReq, command: editCommand }, 30_000);
    expect(call).toHaveBeenCalledWith("undoEditCommand", { ...baseReq, projectSessionEpoch: 1 }, 30_000);
    expect(call).toHaveBeenCalledWith("redoEditCommand", { ...baseReq, projectSessionEpoch: 1 }, 30_000);
    expect(call).toHaveBeenCalledWith(
      "resolveDeclaredNaturalLanguageEdit",
      { ...baseReq, text: "把追尾镜头拉近一点", selectedEntityId: "main-camera" },
      15_000,
    );
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("wires Phase 2/3 Studio UX IPC channels with origin guard, Zod validation, and project session binding", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-studio-ux-"));
  const projDir = path.join(root, "studio-ux-proj");
  await mkdir(projDir, { recursive: true });
  const projectSessionId = "88888888-8888-4888-8888-888888888888";
  const projectId = "studio-ux-proj";
  const frame = { url: `${WORKBENCH_ORIGIN}/index.html` };
  const sender = { mainFrame: frame, send: vi.fn() };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);

  const call = vi.fn(async (method: string, req?: unknown, timeoutMs?: number) => {
    if (method === "openProject") {
      return {
        project: { projectId, name: "Studio UX", engineId: "three-3d", skeletonId: "skyward-drift" },
        projectSessionId,
        workspaceDir: projDir,
        pointers: { previewRev: 1, casVersion: 1, updatedAt: new Date().toISOString() },
      };
    }
    return { ok: true, method, req, timeoutMs };
  });

  const secretStore = new InMemorySecretStore();
  await secretStore.setSecret("deploy:cloudflare-pages", "cf-token-123");

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore,
    managedProjectsRoot: root,
    isPackaged: false,
  });

  try {
    await invoke(IPC_CHANNELS.openProject, { projectDir: projDir, autoBootstrapV1: false });
    const baseReq = { projectId, projectSessionId };

    // Stateless channels work without projectId
    await expect(
      invoke(IPC_CHANNELS.planFastFirstPlayable, { prompt: "做一款海岸卡丁车漂移竞速" }),
    ).resolves.toMatchObject({ ok: true, method: "planFastFirstPlayable" });
    await expect(invoke(IPC_CHANNELS.listArtRecipes)).resolves.toMatchObject({
      ok: true,
      method: "listArtRecipes",
    });
    await expect(invoke(IPC_CHANNELS.listExportTargetsGrouped, { engineId: "three-3d" })).resolves.toMatchObject({
      ok: true,
      method: "listExportTargetsGrouped",
    });

    // Reject unknown ArtRecipe family via strict Zod schema
    await expect(
      invoke(IPC_CHANNELS.applyArtRecipe, { ...baseReq, recipeId: "invalid-family" }),
    ).rejects.toThrow();

    // Reject non-main subframe origin
    await expect(
      handlers.get(IPC_CHANNELS.applyArtRecipe)!({ sender, senderFrame: { ...frame } }, {
        ...baseReq,
        recipeId: "sunlit-craft-ceramic",
      }),
    ).rejects.toThrow(/non-main subframe/i);

    // Project-scoped channels forward authoritative session & deploy credentials cleanly
    await expect(
      invoke(IPC_CHANNELS.applyArtRecipe, { ...baseReq, recipeId: "sunlit-craft-ceramic" }),
    ).resolves.toMatchObject({ ok: true, method: "applyArtRecipe" });

    await expect(
      invoke(IPC_CHANNELS.runFeelABReplay, {
        ...baseReq,
        bookmarkId: "bm-core-action",
        variantA: { steerResponsiveness: 1.5 },
        variantB: { steerResponsiveness: 2.3 },
      }),
    ).resolves.toMatchObject({ ok: true, method: "runFeelABReplay" });

    await expect(
      invoke(IPC_CHANNELS.getQualificationReport, { ...baseReq, revision: 1 }),
    ).resolves.toMatchObject({ ok: true, method: "getQualificationReport" });

    await expect(
      invoke(IPC_CHANNELS.createStatefulShareBundle, { ...baseReq, channel: "lan_qr" }),
    ).resolves.toMatchObject({ ok: true, method: "createStatefulShareBundle" });

    expect(call).toHaveBeenCalledWith(
      "createStatefulShareBundle",
      expect.objectContaining({
        ...baseReq,
        channel: "lan_qr",
        configuredDeployProviders: ["cloudflare-pages"],
      }),
      30_000,
    );

    await expect(
      invoke(IPC_CHANNELS.importShareFeedback, {
        ...baseReq,
        feedback: JSON.stringify({
          schemaVersion: 1,
          feedbackId: "fb-1",
          shareId: "share-1",
          shareCheckpointId: "chk-1",
          artifactDigest: "a".repeat(64),
          sceneId: "main",
          entityId: "hero-kart",
          replayBookmark: {
            schemaVersion: 1,
            bookmarkId: "bm-1",
            label: "turn 2",
            milestone: "core_action",
            seed: 101,
            rngState: 1,
            tick: 12,
            elapsedSec: 0.2,
            documentRevision: 1,
            paramValues: {},
            entityProps: {},
            moduleSnapshots: {},
          },
          deviceProfile: "ios_safari_min",
          category: "feel_issue",
          note: "turn slightly heavy",
          submittedAt: "2026-12-01T00:00:00.000Z",
        }),
      }),
    ).resolves.toMatchObject({ ok: true, method: "importShareFeedback" });
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("P0-3: validates model3dRequestSchema referenceImage strictly (allows image-to-3d, blocks unknown fields & traversal) and forwards resolved referenceImage over IPC", async () => {
  const validPngBuf = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(220) });
  const validPngBase64 = validPngBuf.toString("base64");
  const validDataUrl = `data:image/png;base64,${validPngBase64}`;
  const validSessionId = "33333333-3333-4333-8333-333333333333";
  const baseReq = {
    projectId: "proj-i23d",
    projectSessionId: validSessionId,
    idempotencyKey: "op-i23d-1",
  };

  // 1) Accepts valid image-to-3d with workspace relative path, object forms, and static raster dataUrl
  expect(
    model3dRequestSchema.safeParse({
      ...baseReq,
      mode: "image-to-3d",
      referenceImage: "assets/concepts/hero.png",
      prompt: "Astral hero",
    }).success,
  ).toBe(true);
  expect(
    model3dRequestSchema.safeParse({
      ...baseReq,
      mode: "image-to-3d",
      referenceImage: { workspaceRelPath: "assets/concepts/hero.webp" },
    }).success,
  ).toBe(true);
  expect(
    model3dRequestSchema.safeParse({
      ...baseReq,
      mode: "image-to-3d",
      referenceImage: validDataUrl,
    }).success,
  ).toBe(true);
  expect(
    model3dRequestSchema.safeParse({
      ...baseReq,
      mode: "image-to-3d",
      referenceImage: { dataUrl: validDataUrl },
    }).success,
  ).toBe(true);
  expect(
    model3dRequestSchema.safeParse({
      ...baseReq,
      mode: "image-to-3d",
      referenceImage: { dataBase64: validPngBase64, mediaType: "image/png" },
    }).success,
  ).toBe(true);

  // 2) Rejects undeclared/unknown fields (.strict())
  expect(
    model3dRequestSchema.safeParse({
      ...baseReq,
      mode: "image-to-3d",
      referenceImage: { workspaceRelPath: "assets/hero.png" },
      injectedField: "nope",
    }).success,
  ).toBe(false);
  expect(
    model3dRequestSchema.safeParse({
      ...baseReq,
      mode: "image-to-3d",
      referenceImage: { workspaceRelPath: "assets/hero.png", extra: true },
    }).success,
  ).toBe(false);

  // 3) Rejects path traversal, absolute paths, non-image extensions, hidden dirs, disguised SVG, oversized payloads, and missing ref
  for (const badRef of [
    "../secret.png",
    "assets/../../etc/passwd.png",
    "/etc/passwd.png",
    "assets\\..\\hero.png",
    ".pressmake/cover.png",
    "assets/notes.txt",
    { workspaceRelPath: "../escape.png" },
    { sourceFilePath: "/tmp/../etc/passwd" },
    { sourceFilePath: "assets/hero.png" },
    `data:image/svg+xml;base64,${Buffer.from("<svg/>").toString("base64")}`,
    `data:image/png;base64,${Buffer.from("<svg><script>alert(1)</script></svg>").toString("base64")}`,
    { dataBase64: Buffer.concat([validPngBuf, Buffer.from("<html>fixture</html>")]).toString("base64"), mediaType: "image/png" },
    { dataBase64: validPngBase64, mediaType: "image/webp" },
    { dataUrl: validDataUrl + " ".repeat(Math.ceil(MAX_MODEL3D_REFERENCE_IMAGE_BYTES * 4 / 3)) },
    `data:image/png;base64,${"A".repeat(Math.ceil(((MAX_MODEL3D_REFERENCE_IMAGE_BYTES + 1024) * 4) / 3))}`,
  ]) {
    expect(
      model3dRequestSchema.safeParse({
        ...baseReq,
        mode: "image-to-3d",
        referenceImage: badRef,
      }).success,
    ).toBe(false);
  }
  expect(
    model3dRequestSchema.safeParse({
      ...baseReq,
      mode: "image-to-3d",
      prompt: "missing ref",
    }).success,
  ).toBe(false);

  // 4) End-to-end IPC handler resolves workspace relative path and dataUrl into bytes + mediaType for aiRuntime.generateModel3d
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-i23d-"));
  const workspaceDir = path.join(root, "proj");
  await mkdir(path.join(workspaceDir, "assets"), { recursive: true });
  await writeFile(path.join(workspaceDir, "assets", "hero-concept.png"), validPngBuf);

  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const invoke = (channel: string, args?: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, args);
  const generateModel3d = vi.fn(async () => ({
    outcome: "pending" as const,
    provider: "voxa3d",
    model: "textured",
    jobId: "job-i23d",
  }));

  const controller = registerDesktopIpc({
    mainWindow: { webContents: sender, isDestroyed: () => false } as unknown as BrowserWindow,
    worker: {
      onEvent: () => () => {},
      call: vi.fn(async (method: string) => {
        if (method === "openProject") {
          return {
            project: { projectId: "proj-i23d", name: "I23D", engineId: "three-3d", skeletonId: "blank", createdAt: "2026-01-01" },
            projectSessionId: validSessionId,
            workspaceDir,
            pointers: { previewRev: 1, casVersion: 1 },
          };
        }
        return {};
      }),
    } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    aiRuntime: {
      generateModel3d,
      subscribeMediaJobReady: () => () => {},
    } as unknown as DesktopAiRuntime,
    managedProjectsRoot: root,
    isPackaged: false,
  });

  try {
    await invoke(IPC_CHANNELS.openProject, { projectDir: workspaceDir });
    const externalImage = path.join(await realpath(root), "local.png");
    await writeFile(externalImage, validPngBuf);
    const rejectedRead = async (referenceImage: unknown) => {
      await expect(invoke(IPC_CHANNELS.generateModel3dAsset, { ...baseReq, referenceImage }))
        .rejects.toThrow(/^无法读取参考图，请重新选择当前项目中的图片或从本地选图（最大 10 MB）$/);
      expect(generateModel3d).not.toHaveBeenCalled();
    };
    await rejectedRead({ sourceFilePath: externalImage });
    await rejectedRead("assets/missing.png");
    if (process.platform !== "win32") {
      await symlink(externalImage, path.join(workspaceDir, "assets", "linked.png"));
      await rejectedRead({ workspaceRelPath: "assets/linked.png" });
    }
    await controller.authorizeImportFile(externalImage);
    await truncate(externalImage, MAX_MODEL3D_REFERENCE_IMAGE_BYTES + 1);
    await rejectedRead({ sourceFilePath: externalImage });
    await writeFile(externalImage, validPngBuf);
    await invoke(IPC_CHANNELS.generateModel3dAsset, { ...baseReq, referenceImage: { sourceFilePath: externalImage } });
    expect(generateModel3d).toHaveBeenCalledWith(expect.objectContaining({
      mode: "image-to-3d",
      referenceImage: { dataBase64: validPngBase64, mediaType: "image/png" },
    }), expect.any(AbortSignal));
    await invoke(IPC_CHANNELS.generateModel3dAsset, {
      ...baseReq,
      mode: "image-to-3d",
      referenceImage: { workspaceRelPath: "assets/hero-concept.png" },
      prompt: "Stylized astral hero",
      targetPolycount: 10000,
    });
    expect(generateModel3d).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "proj-i23d",
        idempotencyKey: "op-i23d-1",
        mode: "image-to-3d",
        targetPolycount: 10000,
        referenceImage: {
          dataBase64: validPngBase64,
          mediaType: "image/png",
        },
      }),
      expect.any(AbortSignal),
    );

    // 5) Accepts assetTier ("standard" | "hero") and high polycount up to 200,000 while keeping .strict()
    expect(
      model3dRequestSchema.safeParse({
        ...baseReq,
        prompt: "Main racing hero car",
        assetTier: "hero",
        targetPolycount: 200_000,
      }).success,
    ).toBe(true);
    expect(
      model3dRequestSchema.safeParse({
        ...baseReq,
        prompt: "Main racing hero car",
        assetTier: "invalid-tier",
      }).success,
    ).toBe(false);

    await invoke(IPC_CHANNELS.generateModel3dAsset, {
      ...baseReq,
      prompt: "Main hero champion",
      assetTier: "hero",
      targetPolycount: 100_000,
    });
    expect(generateModel3d).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectId: "proj-i23d",
        targetPolycount: 100_000,
        collectionOptions: expect.objectContaining({ assetTier: "hero" }),
      }),
      expect.any(AbortSignal),
    );

    await invoke(IPC_CHANNELS.generateModel3dAsset, {
      ...baseReq,
      idempotencyKey: "op-standard-override",
      prompt: "Hero racing car prop",
      assetTier: "standard",
      targetPolycount: 50_000,
    });
    expect(generateModel3d).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectId: "proj-i23d",
        targetPolycount: 50_000,
        collectionOptions: expect.objectContaining({ assetTier: "standard" }),
      }),
      expect.any(AbortSignal),
    );

    // 6) Completed real Draco GLB over IPC evaluates readiness via assessGlbRuntimeIntakeAsync as eligible-for-scene-review
    const dracoCrate = await optimizeGlbZeroBlender(
      generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer,
      { targetPolycount: 50_000, draco: true },
    );
    generateModel3d.mockResolvedValueOnce({
      outcome: "completed",
      provider: "voxa3d",
      model: "textured",
      mediaType: "model/gltf-binary",
      bytes: dracoCrate.bytes,
    } as never);
    const ipcCompleted = await invoke(IPC_CHANNELS.generateModel3dAsset, {
      ...baseReq,
      idempotencyKey: "op-draco-ready",
      prompt: "Hero racing car",
      assetTier: "hero",
    }) as { outcome: string; readiness?: { status: string; issues: string[] } };
    expect(ipcCompleted.outcome).toBe("completed");
    expect(ipcCompleted.readiness).toMatchObject({
      status: "eligible-for-scene-review",
      issues: [],
    });

    // 7) Accepts and forwards rigging/animation options (rig, posePreset, animationPreset, animationPresets, animationActions, animationPrompts, animationInPlace)
    const rigRequest = {
      ...baseReq,
      idempotencyKey: "op-voxa-rig",
      prompt: "Stylized chibi racing driver",
      assetProfile: "animated-humanoid" as const,
      posePreset: "t-pose" as const,
      rig: true,
      animationPreset: "idle",
      animationPresets: ["idle", "drive"],
      animationActions: { idle: "idle", move: "Seated kart driving steering" },
      animationPrompts: [{ clipName: "drive", prompt: "Seated kart driving steering wheel" }],
      animationInPlace: true,
    };
    expect(model3dRequestSchema.safeParse(rigRequest).success).toBe(true);
    expect(
      model3dRequestSchema.safeParse({
        ...rigRequest,
        posePreset: "invalid-pose",
      }).success,
    ).toBe(false);
    expect(
      model3dRequestSchema.safeParse({
        ...rigRequest,
        unknownRigField: 123,
      }).success,
    ).toBe(false);

    await invoke(IPC_CHANNELS.generateModel3dAsset, rigRequest);
    expect(generateModel3d).toHaveBeenLastCalledWith(
      expect.objectContaining({
        projectId: "proj-i23d",
        idempotencyKey: "op-voxa-rig",
        assetProfile: "animated-humanoid",
        posePreset: "t-pose",
        rig: true,
        animationPreset: "idle",
        animationPresets: ["idle", "drive"],
        animationActions: { idle: "idle", move: "Seated kart driving steering" },
        animationPrompts: [{ clipName: "drive", prompt: "Seated kart driving steering wheel" }],
        animationInPlace: true,
        collectionOptions: expect.objectContaining({
          assetProfile: "animated-humanoid",
          posePreset: "t-pose",
        }),
      }),
      expect.any(AbortSignal),
    );

    // 8) Accepts optional skipReferenceImage and forwards project Art Style Bible (artDirection) from design-constraints.json
    expect(model3dRequestSchema.safeParse({ ...baseReq, prompt: "Toy kart", skipReferenceImage: true }).success).toBe(true);
    await writeFile(
      path.join(workspaceDir, "design-constraints.json"),
      JSON.stringify({
        artDirection: {
          presetId: "lowpoly-3d",
          stylePrompt: "toy warehouse diorama",
          paletteHex: ["#FF6B6B", "#FFD166"],
          lighting: "warm studio rim",
          cameraStyle: "3d chase",
          avoidList: ["text"],
        },
      }),
    );
    await invoke(IPC_CHANNELS.generateModel3dAsset, {
      ...baseReq,
      idempotencyKey: "op-voxa-art-bible",
      prompt: "Red toy kart, empty open cockpit",
      assetProfile: "articulated-vehicle",
    });
    expect(generateModel3d).toHaveBeenLastCalledWith(
      expect.objectContaining({
        idempotencyKey: "op-voxa-art-bible",
        artDirection: expect.objectContaining({
          presetId: "lowpoly-3d",
          stylePrompt: "toy warehouse diorama",
        }),
      }),
      expect.any(AbortSignal),
    );
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("supports listManagedProjects fast rail mode vs default full mode over IPC", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-list-projects-"));
  const managedRoot = path.join(root, "managed");
  const userDataDir = path.join(root, "userdata");
  await mkdir(managedRoot, { recursive: true });
  await mkdir(userDataDir, { recursive: true });
  getAppPathMock.mockImplementation((name: string) => (name === "userData" ? userDataDir : root));

  const coverPng = encodePngRgba({ width: 8, height: 8, rgba: new Uint8Array(8 * 8 * 4).fill(160) });
  for (let i = 0; i < 10; i++) {
    const dir = path.join(managedRoot, `proj-${i}`);
    await mkdir(path.join(dir, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(dir, ".pressmake", "project.json"),
      JSON.stringify({
        projectId: `proj-${i}`,
        name: `Proj ${i}`,
        engineId: "phaser-2d",
        skeletonId: "blank",
        updatedAt: `2026-12-${String(10 + i).padStart(2, "0")}T00:00:00.000Z`,
      }),
    );
    await writeFile(path.join(dir, ".pressmake", "cover.png"), coverPng);
  }

  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame, isDestroyed: () => false };
  const invoke = (channel: string, args?: unknown) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, args);

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call: vi.fn(async () => ({})), onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: managedRoot,
    isPackaged: false,
  });

  try {
    const rail = (await invoke(IPC_CHANNELS.listManagedProjects, { mode: "rail" })) as Array<{
      projectId: string;
      diskBytes?: number;
      coverDataUrl?: string | null;
    }>;
    expect(rail).toHaveLength(10);
    expect(rail.every((p) => p.diskBytes === undefined)).toBe(true);
    expect(rail.slice(0, 8).every((p) => typeof p.coverDataUrl === "string")).toBe(true);
    expect(rail.slice(8).every((p) => p.coverDataUrl === null)).toBe(true);

    const full = (await invoke(IPC_CHANNELS.listManagedProjects)) as Array<{
      projectId: string;
      diskBytes?: number;
      coverDataUrl?: string | null;
    }>;
    expect(full).toHaveLength(10);
    expect(full.every((p) => typeof p.diskBytes === "number" && p.diskBytes > 0)).toBe(true);
    expect(full.every((p) => typeof p.coverDataUrl === "string")).toBe(true);

    // coverPurpose: "home" enforces includeDiskBytes=false and coverLimit<=4 even if caller asks for more.
    const home = (await invoke(IPC_CHANNELS.listManagedProjects, {
      mode: "rail",
      includeDiskBytes: true,
      coverLimit: 12,
      coverPurpose: "home",
    })) as Array<{
      projectId: string;
      diskBytes?: number;
      coverDataUrl?: string | null;
    }>;
    expect(home).toHaveLength(10);
    expect(home.every((p) => p.diskBytes === undefined)).toBe(true);
    expect(home.slice(0, 4).every((p) => typeof p.coverDataUrl === "string")).toBe(true);
    expect(home.slice(4).every((p) => p.coverDataUrl === null)).toBe(true);
  } finally {
    controller.dispose();
    getAppPathMock.mockReset();
    await rm(root, { recursive: true, force: true });
  }
});

it("opens a previously chosen external project before listing projects and checks its saved identity", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-cached-project-"));
  const recentPath = path.join(root, "recent.json");
  const recentStore = new RecentProjectsStore(recentPath);
  const external = await realpath(root);
  const dir = path.join(external, "external-project");
  const other = path.join(external, "other-project");
  for (const projectDir of [dir, other]) {
    await mkdir(path.join(projectDir, ".pressmake"), { recursive: true });
    await writeFile(path.join(projectDir, ".pressmake", "project.json"), JSON.stringify({ projectId: "on-disk" }));
  }
  const recent = {
    projectId: "on-disk", name: "External", engineId: "phaser-2d", skeletonId: "blank",
    workspaceDir: dir, updatedAt: "2026-12-08T00:00:00Z",
  };
  await recentStore.record({ ...recent, projectId: "replaced" });

  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame, isDestroyed: () => false };
  const open = (projectDir: string) =>
    handlers.get(IPC_CHANNELS.openProject)!({ sender, senderFrame: frame }, { projectDir });
  const workerCall = vi.fn(async () => ({ workspaceDir: dir, project: recent }));
  const record = vi.spyOn(RecentProjectsStore.prototype, "record");
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call: workerCall, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: path.join(root, "managed"),
    recentProjectsFilePath: recentPath,
    isPackaged: false,
  });
  try {
    await expect(open(dir)).rejects.toThrow(/not authorized/);
    await expect(open(other)).rejects.toThrow(/not authorized/);
    expect(workerCall).not.toHaveBeenCalled();
    await recentStore.record(recent);
    await expect(open(dir)).resolves.toMatchObject({ workspaceDir: dir });
    expect(workerCall).toHaveBeenCalledWith("openProject", { projectDir: dir, autoBootstrapV1: false });
  } finally {
    controller.dispose();
    await Promise.allSettled(record.mock.results.map((result) => result.value));
    record.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

it("forwards live-growth studio events, turnToken media asset reads, and candidate draft preview requests over IPC", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-live-growth-ipc-"));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    send: vi.fn(),
    beginFrameSubscription: vi.fn(),
    endFrameSubscription: vi.fn(),
  });
  const projectSessionId = "33333333-3333-4333-8333-333333333333";
  const candidateId = "44444444-4444-4444-8444-444444444444";
  const projectId = "proj-live-growth";
  let emitWorkerEvent: ((ev: unknown) => void) | null = null;
  const call = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "openProject") {
      return {
        project: {
          projectId,
          name: "Live Growth",
          engineId: "three-3d",
          skeletonId: "blank",
          createdAt: "2026-12-08T00:00:00.000Z",
        },
        projectSessionId,
        workspaceDir: root,
      };
    }
    if (method === "readWorkspaceMediaAsset") {
      return {
        path: params?.relPath,
        kind: "audio",
        bytes: 44,
        mimeType: "audio/wav",
        dataUrl: "data:audio/wav;base64,UklGRg==",
      };
    }
    if (method === "startDraftPreview") {
      return {
        projectId,
        projectSessionId,
        isDraft: true,
        draftId: candidateId,
        candidateId,
        baseUrl: "http://127.0.0.1:41234",
        origin: "http://127.0.0.1:41234",
        frameAncestorsOrigin: WORKBENCH_ORIGIN,
      };
    }
    throw new Error(`Unexpected worker method ${method}`);
  });

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: {
      call,
      onEvent: (listener: (ev: unknown) => void) => {
        emitWorkerEvent = listener;
        return () => {
          emitWorkerEvent = null;
        };
      },
    } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    isPackaged: false,
  });
  const invoke = (channel: string, args: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, args);

  try {
    await controller.authorizeProjectDir(root);
    await invoke(IPC_CHANNELS.openProject, { projectDir: root });

    // 1. Live-growth SequencedStudioEvents forward verbatim via studioEventPush
    const liveEvents = [
      {
        seq: 1,
        projectId,
        projectSessionId,
        turnToken: "turn-lg-1",
        timestamp: "2026-12-08T02:00:00.000Z",
        event: {
          type: "live_preview_building",
          probeState: "probing",
          message: "正在刷新实时画面...",
          keepingLastGood: false,
          timestamp: "2026-12-08T02:00:00.000Z",
        },
      },
      {
        seq: 2,
        projectId,
        projectSessionId,
        turnToken: "turn-lg-1",
        timestamp: "2026-12-08T02:00:01.000Z",
        event: {
          type: "live_preview_updated",
          candidateId,
          artifactDigestHex: "b".repeat(64),
          milestoneIndex: 1,
          stageKind: "graybox",
          badgeLabel: "✨ 新画面可查看 · 亮屏骨架",
          milestoneLabel: "亮屏骨架",
          changedFiles: ["src/main.ts"],
          buildDurationMs: 120,
          muteByDefault: true,
          timestamp: "2026-12-08T02:00:01.000Z",
        },
      },
      {
        seq: 3,
        projectId,
        projectSessionId,
        turnToken: "turn-lg-1",
        timestamp: "2026-12-08T02:00:02.000Z",
        event: {
          type: "live_growth_bubble",
          bubble: {
            bubbleId: "b-1",
            kind: "audio_music",
            title: "背景音乐已就绪",
            relPath: "assets/audio/theme_bgm.wav",
            mimeType: "audio/wav",
            timestamp: "2026-12-08T02:00:02.000Z",
          },
        },
      },
    ];
    for (const ev of liveEvents) {
      emitWorkerEvent?.(ev);
      expect(sender.send).toHaveBeenCalledWith(IPC_CHANNELS.studioEventPush, ev);
    }

    const mediaRef = { attemptId: "attempt-lg", assetId: candidateId, sha256Hex: "a".repeat(64) };
    await expect(invoke(IPC_CHANNELS.readWorkspaceMediaAsset, {
      projectId, projectSessionId: crypto.randomUUID(), relPath: "assets/audio/theme_bgm.wav", turnToken: "turn-lg-1", mediaRef,
    })).rejects.toThrow("这段预览已结束");
    // 2. readWorkspaceMediaAsset forwards the turn's immutable media reference to worker
    await expect(
      invoke(IPC_CHANNELS.readWorkspaceMediaAsset, {
        projectId,
        projectSessionId,
        relPath: "assets/audio/theme_bgm.wav",
        turnToken: "turn-lg-1",
        mediaRef,
      }),
    ).resolves.toMatchObject({ path: "assets/audio/theme_bgm.wav", kind: "audio" });
    expect(call).toHaveBeenCalledWith("readWorkspaceMediaAsset", {
      projectId,
      projectSessionId,
      relPath: "assets/audio/theme_bgm.wav",
      turnToken: "turn-lg-1",
      mediaRef,
    });

    // 3. startDraftPreview forwards candidateId cleanly
    await expect(
      invoke(IPC_CHANNELS.startDraftPreview, {
        projectId,
        projectSessionId,
        candidateId,
      }),
    ).resolves.toMatchObject({ candidateId, isDraft: true });
    expect(call).toHaveBeenCalledWith("startDraftPreview", {
      projectId,
      projectSessionId,
      candidateId,
      frameAncestorsOrigin: WORKBENCH_ORIGIN,
    });
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it.each([
  ["credential_list", "throws"],
  ["provider_secret", "throws"],
  ["provider_secret", "returns null"],
  ["cloud_token", "throws"],
  ["secure_storage", "unavailable"],
] as const)("exports only redaction failure metadata when %s %s", async (source, mode) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-ipc-diag-redact-fail-"));
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame, isDestroyed: () => false, send: vi.fn() };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);

  const readableSecret = "readable-keychain-canary";
  const lockedSecret = "123456.987654.654321"; // Can also pass a CLI version format check.
  const storageError = new Error(`Secure store lookup failed for ${lockedSecret} and ${readableSecret}`);
  const secretStore = new InMemorySecretStore();
  await secretStore.setSecret("openai", lockedSecret);
  await secretStore.setSecret("anthropic", readableSecret);
  if (source === "credential_list") vi.spyOn(secretStore, "listConfiguredProviders").mockRejectedValue(storageError);
  if (source === "secure_storage") vi.spyOn(secretStore, "isEncryptionAvailable").mockReturnValue(false);
  const originalGetSecret = secretStore.getSecret.bind(secretStore);
  vi.spyOn(secretStore, "getSecret").mockImplementation(async (providerId: string) => {
    if ((providerId === "openai" && source === "provider_secret") ||
        (providerId === CLOUD_SESSION_SECRET_KEY && source === "cloud_token")) {
      if (mode === "returns null") return null;
      throw storageError;
    }
    return originalGetSecret(providerId);
  });
  const probeCodex = vi.fn(async () => ({ found: true, compatible: true, signedIn: true, version: lockedSecret }));

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: {
      call: vi.fn(async () => ({})),
      onEvent: () => () => {},
    } as unknown as StudioWorkerBridge,
    secretStore,
    cloudSecretStore: secretStore,
    aiRuntime: { probeCodex } as unknown as DesktopAiRuntime,
    managedProjectsRoot: root,
    isPackaged: true,
  });

  try {
    const diagOut = path.join(root, "degraded-diagnostics.zip");
    showSaveDialogMock.mockResolvedValueOnce({ canceled: false, filePath: diagOut });
    const picked = (await invoke(IPC_CHANNELS.pickExportDiagnosticsPath, "degraded.zip")) as {
      canceled: false;
      path: string;
    };
    const res = (await invoke(IPC_CHANNELS.exportDiagnosticsZip, {
      outZipPath: picked.path,
    })) as {
      ok: true;
      fileCount: number;
      zipBytes: number;
      redactionDegraded?: boolean;
      redactionWarningCount?: number;
    };

    expect(res.ok).toBe(true);
    expect(res.redactionDegraded).toBe(true);
    expect(res.redactionWarningCount).toBe(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("exportDiagnosticsZip: redaction incomplete"),
      { source },
    );
    expect(probeCodex).not.toHaveBeenCalled();

    const entries = extractZipEntries(await readFile(picked.path));
    const diagText = entries.get("diagnostics.json")?.toString("utf8") ?? "";
    const readmeText = entries.get("README.txt")?.toString("utf8") ?? "";
    const diagObj = JSON.parse(diagText) as {
      redaction?: {
        complete: boolean;
        degraded: boolean;
        unavailableSources: string[];
        failedCredentialCount: number;
        notice: string;
      };
    };

    expect(diagObj.redaction).toMatchObject({
      complete: false,
      degraded: true,
      unavailableSources: [source],
      failedCredentialCount: 1,
    });
    expect(readmeText).toContain("WARNING: REDACTION INCOMPLETE");
    expect(Object.keys(diagObj)).toEqual(["formatVersion", "redaction"]);
    const emittedText = [diagText, readmeText, JSON.stringify(warnSpy.mock.calls)].join("\n");
    expect(emittedText).not.toContain(readableSecret);
    expect(emittedText).not.toContain(lockedSecret);
  } finally {
    showSaveDialogMock.mockReset();
    warnSpy.mockRestore();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("Round 3 Lane C: resumeMediaOperation prioritizes persisted journal collectionOptions.assetProfile, falls back to compat arg on legacy rows, and fences project switches across GLB serialization", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-r3c-resume-"));
  const firstDir = path.join(root, "proj-a");
  const secondDir = path.join(root, "proj-b");
  await mkdir(path.join(firstDir, ".pressmake"), { recursive: true });
  await mkdir(path.join(secondDir, ".pressmake"), { recursive: true });
  const projectId = "proj-r3c-ipc-resume";
  const firstSession = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const secondSession = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await writeFile(path.join(firstDir, ".pressmake", "project.json"), JSON.stringify({ projectId }));
  await writeFile(path.join(secondDir, ".pressmake", "project.json"), JSON.stringify({ projectId }));

  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  const invoke = (channel: string, args?: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, args);

  const glbBytes = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const completedModel = {
    outcome: "completed" as const,
    provider: "tripo",
    model: "v3.0-20250812",
    jobId: "job-journal-real-1",
    bytes: new Uint8Array(glbBytes),
    mediaType: "model/gltf-binary" as const,
  };
  let mode: "journal-static" | "legacy-no-options" | "switch-during-serialization" = "journal-static";
  const inspectionStarted = gate();
  const finishInspection = gate();

  const resumeMediaOperation = vi.fn(async () => {
    if (mode === "journal-static") {
      return {
        kind: "model3d" as const,
        operationId: "op-3d-journal",
        result: completedModel,
        collectionOptions: { assetProfile: "static" as const },
      };
    }
    if (mode === "legacy-no-options") {
      return {
        kind: "model3d" as const,
        operationId: "op-3d-legacy",
        result: completedModel,
        collectionOptions: null,
      };
    }
    return {
      kind: "model3d" as const,
      operationId: "op-3d-switch",
      result: completedModel,
      collectionOptions: { assetProfile: "static" as const },
    };
  });

  const previewOrigin = "http://127.0.0.1:39691";
  const call = vi.fn(async (method: string, req?: unknown) => {
    if (method === "openProject") {
      const workspaceDir = (req as { projectDir: string }).projectDir;
      return { workspaceDir, project: { projectId }, projectSessionId: workspaceDir === firstDir ? firstSession : secondSession };
    }
    if (method === "startPreview") {
      return { projectSessionId: firstSession, revision: 1, origin: previewOrigin, baseUrl: previewOrigin + "/" };
    }
    return {};
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    aiRuntime: {
      resumeMediaOperation,
      subscribeMediaJobReady: () => () => {},
      invalidateCodexProject: vi.fn(async () => {}),
      getLibraryRoots: () => [],
    } as unknown as DesktopAiRuntime,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    isPackaged: false,
  });

  try {
    await invoke(IPC_CHANNELS.openProject, { projectDir: firstDir });
    await invoke(IPC_CHANNELS.startPreview, { projectId, projectSessionId: firstSession, revision: 1 });
    expect(controller.getActivePreviewOrigin()).toBe(previewOrigin);

    // 1. Journal collectionOptions.assetProfile ("static") MUST override conflicting req.assetProfile ("animated-humanoid")!
    mode = "journal-static";
    const fromJournal = (await invoke(IPC_CHANNELS.resumeMediaOperation, {
      projectId,
      projectSessionId: firstSession,
      kind: "model3d",
      operationId: "op-3d-journal",
      assetProfile: "animated-humanoid",
      waitSeconds: 0,
    })) as { kind: "model3d"; result: { readiness?: { profile: string; status: string } } };
    expect(fromJournal.kind).toBe("model3d");
    expect(fromJournal.result.readiness?.profile).toBe("static");
    expect(fromJournal.result.readiness?.status).toBe("eligible-for-scene-review");

    // 2. Legacy journal row (collectionOptions === null) falls back to compat req.assetProfile ("animated-humanoid")!
    mode = "legacy-no-options";
    const fromLegacyCompat = (await invoke(IPC_CHANNELS.resumeMediaOperation, {
      projectId,
      projectSessionId: firstSession,
      kind: "model3d",
      operationId: "op-3d-legacy",
      assetProfile: "animated-humanoid",
      waitSeconds: 0,
    })) as { kind: "model3d"; result: { readiness?: { profile: string; status: string; issues: string[] } } };
    expect(fromLegacyCompat.kind).toBe("model3d");
    expect(fromLegacyCompat.result.readiness?.profile).toBe("animated-humanoid");
    expect(fromLegacyCompat.result.readiness?.status).toBe("source-only");
    expect(fromLegacyCompat.result.readiness?.issues).toContain("missing-humanoid-rig");
    expect(controller.getActivePreviewOrigin()).toBe(previewOrigin);
    expect(call.mock.calls.filter(([method]) => method === "startPreview")).toHaveLength(1);

    // Resolve the provider receipt first, then switch while GLB inspection is pending.
    mode = "switch-during-serialization";
    glbInspection.beforeNext = async () => {
      inspectionStarted.release();
      await finishInspection.promise;
    };
    const inFlight = invoke(IPC_CHANNELS.resumeMediaOperation, {
      projectId,
      projectSessionId: firstSession,
      kind: "model3d",
      operationId: "op-3d-switch",
      waitSeconds: 0,
    });
    await inspectionStarted.promise;
    await invoke(IPC_CHANNELS.openProject, { projectDir: secondDir });
    finishInspection.release();
    await expect(inFlight).rejects.toThrow(/Project session has changed/);
  } finally {
    glbInspection.beforeNext = undefined;
    finishInspection.release();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("R5-A: registers enhancePrompt AbortController before the first await, cancels pre-worker requests without returning cancelled: 0, and cleans up exact entries without clobbering same-requestId successors", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-enhance-cancel-ipc-"));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
  });
  const invoke = (channel: string, args?: unknown) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, args);

  const secretsGate = gate();
  let gateSecretsOnce = true;
  let failCredentials = false;
  let failEnhancement = false;
  const secretStore = new InMemorySecretStore();
  await secretStore.setSecret("openai", "sk-secret-r5a-token");
  const wrappedSecretStore = {
    isEncryptionAvailable: () => secretStore.isEncryptionAvailable(),
    listConfiguredProviders: async () => {
      if (gateSecretsOnce) {
        gateSecretsOnce = false;
        await secretsGate.promise;
      }
      return secretStore.listConfiguredProviders();
    },
    getSecret: async (id: string) => {
      if (failCredentials) throw new Error("Failed reading sk-secret-r5a-token");
      return secretStore.getSecret(id);
    },
    setSecret: (id: string, val: string) => secretStore.setSecret(id, val),
    deleteSecret: (id: string) => secretStore.deleteSecret(id),
  };

  const workerEnhanceSignals: Array<{ requestId?: string; signal?: AbortSignal; release: () => void }> = [];
  const workerCancelSpy = vi.fn(() => ({ cancelled: 0 }));
  const workerCallSpy = vi.fn(async (method: string, params?: unknown, _timeoutMs?: number, signal?: AbortSignal) => {
    if (method === "enhancePrompt") {
      const req = params as { requestId?: string; prompt: string };
      const g = gate();
      workerEnhanceSignals.push({
        ...(req.requestId ? { requestId: req.requestId } : {}),
        ...(signal ? { signal } : {}),
        release: g.release,
      });
      await g.promise;
      if (signal?.aborted) {
        const err = new Error("已取消 Prompt 扩写");
        err.name = "AbortError";
        throw err;
      }
      if (failEnhancement) {
        const error = new Error("Provider rejected sk-secret-r5a-token");
        error.name = "sk-secret-r5a-token";
        throw error;
      }
      return {
        originalPrompt: req.prompt,
        enhancedPrompt: "Expanded original brief",
        preparationId: "11111111-1111-4111-8111-111111111111",
        engineId: "three-3d",
      };
    }
    if (method === "createProject") {
      const req = params as { targetDir: string; name: string; engineId?: string; skeletonId?: string };
      return {
        projectSessionId: "22222222-2222-4222-8222-222222222222",
        workspaceDir: req.targetDir,
        project: {
          projectId: "proj-r5a",
          name: req.name,
          engineId: req.engineId ?? "three-3d",
          skeletonId: req.skeletonId ?? "blank",
          createdAt: "2026-12-09T00:00:00.000Z",
        },
        pointers: { previewRev: null, casVersion: 1, updatedAt: "2026-12-09T00:00:00.000Z" },
      };
    }
    return {};
  });

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: {
      call: workerCallSpy,
      cancelEnhancePrompt: workerCancelSpy,
      onEvent: () => () => {},
    } as unknown as StudioWorkerBridge,
    secretStore: wrappedSecretStore,
    managedProjectsRoot: root,
    isPackaged: false,
  });

  try {
    // 1. Cancel BEFORE readChatSecrets() resolves (before worker RPC registration) -> MUST return cancelled: 1 and NEVER call worker!
    const preWorkerReq = invoke(IPC_CHANNELS.enhancePrompt, {
      prompt: "做一个霓虹弹珠台游戏",
      scope: "prepare-original",
      requestId: "req-before-worker",
    });
    const preWorkerCancel = (await invoke(IPC_CHANNELS.cancelEnhancePrompt, {
      requestId: "req-before-worker",
    })) as { cancelled: number };
    expect(preWorkerCancel.cancelled).toBe(1);
    secretsGate.release();
    await expect(preWorkerReq).rejects.toMatchObject({ name: "AbortError" });
    expect(workerCallSpy.mock.calls.filter(([m]) => m === "enhancePrompt")).toHaveLength(0);

    // 2. Cancel in-flight worker RPC via AbortSignal, start a successor with the SAME requestId,
    //    then unwind the first run's finally -> successor MUST remain registered and cancellable!
    const run1 = invoke(IPC_CHANNELS.enhancePrompt, {
      prompt: "做一个极光机甲竞速",
      scope: "prepare-original",
      requestId: "req-reused-id",
    });
    await vi.waitFor(() => expect(workerEnhanceSignals).toHaveLength(1));
    expect(workerEnhanceSignals[0]!.signal).toBeDefined();
    expect(workerEnhanceSignals[0]!.signal!.aborted).toBe(false);

    const cancel1 = (await invoke(IPC_CHANNELS.cancelEnhancePrompt, {
      requestId: "req-reused-id",
    })) as { cancelled: number };
    expect(cancel1.cancelled).toBe(1);
    expect(workerEnhanceSignals[0]!.signal!.aborted).toBe(true);

    // Launch run2 with the EXACT SAME requestId BEFORE run1's worker promise settles.
    const run2 = invoke(IPC_CHANNELS.enhancePrompt, {
      prompt: "做一个极光机甲竞速 第二次",
      scope: "prepare-original",
      requestId: "req-reused-id",
    });
    await vi.waitFor(() => expect(workerEnhanceSignals).toHaveLength(2));
    expect(workerEnhanceSignals[1]!.signal!.aborted).toBe(false);

    // Unwind run1 (executes its finally cleanup) -> MUST NOT delete run2 from cancel map!
    workerEnhanceSignals[0]!.release();
    await expect(run1).rejects.toMatchObject({ name: "AbortError" });

    // Now cancel run2 -> MUST return cancelled: 1 and abort run2's signal!
    const cancel2 = (await invoke(IPC_CHANNELS.cancelEnhancePrompt, {
      requestId: "req-reused-id",
    })) as { cancelled: number };
    expect(cancel2.cancelled).toBe(1);
    expect(workerEnhanceSignals[1]!.signal!.aborted).toBe(true);
    workerEnhanceSignals[1]!.release();
    await expect(run2).rejects.toMatchObject({ name: "AbortError" });
    expect(workerCancelSpy).not.toHaveBeenCalled();

    const redactionRequest = { prompt: "做一个独立项目", scope: "prepare-original", requestId: "redaction" };
    failCredentials = true;
    await expect(invoke(IPC_CHANNELS.enhancePrompt, redactionRequest)).rejects
      .toThrow("Could not load stored credentials for chat redaction");
    expect(workerEnhanceSignals).toHaveLength(2);
    failCredentials = false;
    failEnhancement = true;
    const rejected = invoke(IPC_CHANNELS.enhancePrompt, redactionRequest);
    await vi.waitFor(() => expect(workerEnhanceSignals).toHaveLength(3));
    workerEnhanceSignals[2]!.release();
    await expect(rejected).rejects.toMatchObject({ name: "Error", message: expect.not.stringContaining("sk-secret-r5a-token") });

    // A replacement plan may have a new cache key but must keep the original project directory.
    const prepId = "33333333-3333-4333-8333-333333333333";
    await invoke(IPC_CHANNELS.createManagedProject, {
      name: "Aurora Mech",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做一个极光机甲竞速",
      preparationId: prepId,
      autoBootstrapV1: false,
    });
    await invoke(IPC_CHANNELS.createManagedProject, {
      name: "Aurora Mech",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做一个极光机甲竞速",
      preparationId: "44444444-4444-4444-8444-444444444444",
      originalRecovery: {
        creationId: prepId,
        verifyOnly: true,
        projectId: "proj-r5a",
        expectedWorkspaceDir: path.join(root, `aurora-mech-${prepId}`),
      },
      autoBootstrapV1: false,
    });
    await expect(invoke(IPC_CHANNELS.createManagedProject, {
      name: "Aurora Mech",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "做一个极光机甲竞速",
      preparationId: prepId,
      originalRecovery: {
        creationId: prepId,
        verifyOnly: true,
        expectedWorkspaceDir: path.join(root, "prior-library", `aurora-mech-${prepId}`),
      },
    })).rejects.toThrow(/原目录与当前项目库不一致/);
    const createCalls = workerCallSpy.mock.calls.filter(([m]) => m === "createProject");
    expect(createCalls).toHaveLength(2);
    const dir1 = (createCalls[0]![1] as { targetDir: string }).targetDir;
    const dir2 = (createCalls[1]![1] as { targetDir: string }).targetDir;
    expect(dir1).toBe(dir2);
    expect(dir1.endsWith(`aurora-mech-${prepId}`)).toBe(true);
  } finally {
    secretsGate.release();
    for (const s of workerEnhanceSignals) s.release();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("Item 95: instantOriginal strict schema, same-UUID re-entry & verifier, active reuse without closing Agent, and active/inactive rename IPC boundaries", async () => {
  handlers.clear();
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-item95-ipc-"));
  const externalRoot = await mkdtemp(path.join(os.tmpdir(), "pressmake-item95-ext-"));
  const recentFile = path.join(root, "recent-projects.json");
  const managedRoot = path.join(root, "managed");
  await mkdir(managedRoot, { recursive: true });
  const host = new StudioHost({
    playtest: {
      suiteVersion: "test",
      async run() {
        throw new Error("not used");
      },
    },
  });

  const workerCallLog: Array<{ method: string; params: unknown }> = [];
  const fakeWorker = {
    onEvent: () => () => {},
    onRestart: () => () => {},
    call: vi.fn(async (method: string, params?: unknown) => {
      workerCallLog.push({ method, params });
      if (method === "createProject") return host.createProject(params as never);
      if (method === "openProject") return host.openProject(params as never);
      if (method === "closeProject") {
        await host.closeProject();
        return { ok: true };
      }
      if (method === "getProjectState") return host.getProjectState();
      if (method === "renameProject") {
        const raw = params as Record<string, unknown>;
        if (typeof raw?.workspaceDir === "string") {
          return renameInactiveProjectAtDirOp(raw as unknown as RenameInactiveProjectRequest);
        }
        return host.renameProject(params as never);
      }
      if (method === "getHostStatus") return host.getHostStatus();
      return { ok: true };
    }),
  } as unknown as StudioWorkerBridge;

  const mainFrame = { url: `${WORKBENCH_ORIGIN}/index.html` };
  const fakeWindow = {
    isDestroyed: () => false,
    webContents: { mainFrame },
  } as unknown as BrowserWindow;
  const invoke = (channel: string, ...args: unknown[]) => {
    const fn = handlers.get(channel);
    if (!fn) throw new Error(`Missing handler for ${channel}`);
    return fn({ sender: fakeWindow.webContents, senderFrame: mainFrame }, ...args);
  };

  const controller = registerDesktopIpc({
    mainWindow: fakeWindow,
    worker: fakeWorker,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: managedRoot,
    recentProjectsFilePath: recentFile,
    isPackaged: false,
  });

  try {
    const creationId = "12121212-3434-4567-89ab-cdef01234567";
    const prompt = "帮我做个写实f1赛车游戏";

    // 1. Strict schema & mutual exclusion
    await expect(
      invoke(IPC_CHANNELS.createManagedProject, {
        name: "写实 F1 赛车游戏",
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: prompt,
        preparationId: "11111111-1111-4111-8111-111111111111",
        instantOriginal: { creationId },
        autoBootstrapV1: false,
      }),
    ).rejects.toMatchObject({ code: "INSTANT_PROJECT_MISMATCH" });

    await expect(
      invoke(IPC_CHANNELS.createManagedProject, {
        name: "写实 F1 赛车游戏",
        engineId: "three-3d",
        skeletonId: "sunlit-cove",
        initialPrompt: prompt,
        instantOriginal: { creationId },
        autoBootstrapV1: false,
      }),
    ).rejects.toMatchObject({ code: "INSTANT_PROJECT_MISMATCH" });

    await expect(
      invoke(IPC_CHANNELS.createManagedProject, {
        name: "写实 F1 赛车游戏",
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: prompt,
        instantOriginal: { creationId, expectedManagedRoot: externalRoot },
        autoBootstrapV1: false,
      }),
    ).rejects.toMatchObject({ code: "INSTANT_PROJECT_ROOT_MISMATCH" });

    // 2. verifyOnly on absent directory returns INSTANT_PROJECT_ABSENT without creating anything
    await expect(
      invoke(IPC_CHANNELS.createManagedProject, {
        name: "写实 F1 赛车游戏",
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: prompt,
        instantOriginal: { creationId, verifyOnly: true },
        autoBootstrapV1: false,
      }),
    ).rejects.toMatchObject({ code: "INSTANT_PROJECT_ABSENT" });

    // Missing known projectId returns INSTANT_PROJECT_MISSING
    await expect(
      invoke(IPC_CHANNELS.createManagedProject, {
        name: "写实 F1 赛车游戏",
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: prompt,
        instantOriginal: { creationId, projectId: "proj-missing" },
        autoBootstrapV1: false,
      }),
    ).rejects.toMatchObject({ code: "INSTANT_PROJECT_MISSING" });

    // 3. Brand-new instant create (fast path) succeeds and uses canonical root + UUID slug
    const created = (await invoke(IPC_CHANNELS.createManagedProject, {
      name: "写实 F1 赛车游戏",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: prompt,
      instantOriginal: { creationId, expectedManagedRoot: managedRoot },
      autoBootstrapV1: false,
    })) as { project: { projectId: string; name: string }; projectSessionId: string; workspaceDir: string };
    expect(created.project.name).toBe("写实 F1 赛车游戏");
    expect(created.workspaceDir.endsWith(`f1-${creationId}`)).toBe(true);

    // 4. Same-UUID re-entry while ALREADY active reuses live session via getProjectState (NO closeProject / openProject!)
    const logLenBeforeReuse = workerCallLog.length;
    const reused = (await invoke(IPC_CHANNELS.createManagedProject, {
      name: "写实 F1 赛车游戏",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: prompt,
      instantOriginal: { creationId, verifyOnly: true },
      autoBootstrapV1: false,
    })) as { project: { projectId: string }; projectSessionId: string };
    expect(reused.project.projectId).toBe(created.project.projectId);
    expect(reused.projectSessionId).toBe(created.projectSessionId);
    const reuseMethods = workerCallLog.slice(logLenBeforeReuse).map((c) => c.method);
    expect(reuseMethods).toEqual(["getProjectState"]);
    await expect(invoke(IPC_CHANNELS.createManagedProject, {
      name: "Different Directory Name",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: prompt,
      instantOriginal: { creationId: creationId.toUpperCase() },
    })).rejects.toMatchObject({ code: "INSTANT_PROJECT_MISMATCH" });
    expect(workerCallLog.slice(logLenBeforeReuse).map((c) => c.method)).toEqual(["getProjectState"]);

    // 5. Active rename via IPC + expectedName conflict + Recent authoritative update
    await expect(
      invoke(IPC_CHANNELS.renameProject, {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        name: "错误预期名",
        expectedName: "不匹配的旧名",
      }),
    ).rejects.toMatchObject({ code: "RENAME_NAME_CONFLICT" });

    const renamedActive = (await invoke(IPC_CHANNELS.renameProject, {
      projectId: created.project.projectId,
      projectSessionId: created.projectSessionId,
      name: "摩纳哥大奖赛 🏎️ <img>",
      expectedName: "写实 F1 赛车游戏",
    })) as { project: { name: string } };
    expect(renamedActive.project.name).toBe("摩纳哥大奖赛 🏎️ <img>");

    // 6. Close active project, then verify lost-reply recovery:
    //    - Wrong initialPrompt with unknown projectId -> INSTANT_PROJECT_MISMATCH
    //    - Known projectId AFTER rename -> succeeds and reads back renamed name!
    await invoke(IPC_CHANNELS.closeProject);
    await expect(
      invoke(IPC_CHANNELS.createManagedProject, {
        name: "写实 F1 赛车游戏",
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: "完全不同的另一个创意",
        instantOriginal: { creationId, verifyOnly: true },
        autoBootstrapV1: false,
      }),
    ).rejects.toMatchObject({ code: "INSTANT_PROJECT_MISMATCH" });

    const recoveredAfterRename = (await invoke(IPC_CHANNELS.createManagedProject, {
      name: "写实 F1 赛车游戏",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: "even edited prompt allowed when projectId is known",
      instantOriginal: { creationId, verifyOnly: true, projectId: created.project.projectId },
      autoBootstrapV1: false,
    })) as { project: { projectId: string; name: string }; projectSessionId: string; workspaceDir: string };
    expect(recoveredAfterRename.project.projectId).toBe(created.project.projectId);
    expect(recoveredAfterRename.project.name).toBe("摩纳哥大奖赛 🏎️ <img>");

    // 7. Create a SECOND managed project (which becomes active), then rename the FIRST (now inactive) project
    //    WITHOUT closing or switching the active second project!
    const secondId = "23232323-4545-4567-89ab-cdef01234567";
    const secondProj = (await invoke(IPC_CHANNELS.createManagedProject, {
      name: "Second Active Game",
      engineId: "phaser-2d",
      skeletonId: "blank",
      initialPrompt: "做一个 2D 平台跳跃",
      instantOriginal: { creationId: secondId },
      autoBootstrapV1: false,
    })) as { project: { projectId: string; name: string }; projectSessionId: string; workspaceDir: string };

    // Unauthorized external directory rejected cleanly
    const unauthDir = path.join(externalRoot, "unauth-proj");
    await mkdir(path.join(unauthDir, ".pressmake"), { recursive: true });
    await writeFile(path.join(unauthDir, ".pressmake", "project.json"), JSON.stringify({ projectId: "p-ext" }), "utf8");
    await expect(
      invoke(IPC_CHANNELS.renameProject, {
        projectId: "p-ext",
        workspaceDir: unauthDir,
        name: "Should Fail Unauth",
      }),
    ).rejects.toThrow(/not authorized/i);

    // Wrong projectId on managed dir rejected cleanly
    await expect(
      invoke(IPC_CHANNELS.renameProject, {
        projectId: "wrong-id",
        workspaceDir: created.workspaceDir,
        name: "Wrong ID",
      }),
    ).rejects.toThrow(/mismatch/i);

    // Inactive rename succeeds and keeps secondProj active without calling closeProject!
    const callsBeforeInactive = workerCallLog.length;
    const inactiveRenamed = (await invoke(IPC_CHANNELS.renameProject, {
      projectId: created.project.projectId,
      workspaceDir: created.workspaceDir,
      name: "极速 F1 离线重命名",
      expectedName: "摩纳哥大奖赛 🏎️ <img>",
    })) as { projectId: string; name: string; workspaceDir: string };
    expect(inactiveRenamed.name).toBe("极速 F1 离线重命名");
    const inactiveCallMethods = workerCallLog.slice(callsBeforeInactive).map((c) => c.method);
    expect(inactiveCallMethods).not.toContain("closeProject");
    const activeStill = (await invoke(IPC_CHANNELS.getProjectState)) as { project: { projectId: string } };
    expect(activeStill.project.projectId).toBe(secondProj.project.projectId);

    // Stale marker on disk still shows authoritative ledger name in listManagedProjects!
    const markerPath = path.join(created.workspaceDir, ".pressmake", "project.json");
    const markerData = JSON.parse(await readFile(markerPath, "utf8")) as Record<string, unknown>;
    await writeFile(markerPath, JSON.stringify({ ...markerData, name: "Stale Marker" }, null, 2), "utf8");
    const listed = (await invoke(IPC_CHANNELS.listManagedProjects, { mode: "full", includeDiskBytes: false })) as Array<{
      projectId: string;
      name: string;
    }>;
    expect(listed.find((p) => p.projectId === created.project.projectId)?.name).toBe("极速 F1 离线重命名");

    // 8. Half-written directory & symlink directory rejected cleanly without overwriting disk
    const halfId = "34343434-5656-4567-89ab-cdef01234567";
    const halfDir = path.join(managedRoot, `half-game-${halfId}`);
    await mkdir(path.join(halfDir, ".pressmake"), { recursive: true });
    await writeFile(path.join(halfDir, ".pressmake", "project.json"), JSON.stringify({ projectId: "p-half", engineId: "phaser-2d", skeletonId: "blank" }), "utf8");
    await writeFile(path.join(halfDir, ".pressmake", "ledger.sqlite"), "", "utf8");
    await expect(
      invoke(IPC_CHANNELS.createManagedProject, {
        name: "Half Game",
        engineId: "phaser-2d",
        skeletonId: "blank",
        initialPrompt: "做一个 2D 半成品测试",
        instantOriginal: { creationId: halfId },
        autoBootstrapV1: false,
      }),
    ).rejects.toMatchObject({ code: "INSTANT_PROJECT_INCOMPLETE" });

    const symId = "45454545-6767-4567-89ab-cdef01234567";
    const symTarget = path.join(externalRoot, "symlink-real");
    await mkdir(symTarget, { recursive: true });
    await symlink(symTarget, path.join(managedRoot, `sym-game-${symId}`));
    await expect(
      invoke(IPC_CHANNELS.createManagedProject, {
        name: "Sym Game",
        engineId: "phaser-2d",
        skeletonId: "blank",
        initialPrompt: "做一个 2D 符号链接测试",
        instantOriginal: { creationId: symId },
        autoBootstrapV1: false,
      }),
    ).rejects.toMatchObject({ code: "INSTANT_PROJECT_DISK_UNVERIFIED" });
  } finally {
    await host.closeProject().catch(() => {});
    controller.dispose();
    await rm(root, { recursive: true, force: true });
    await rm(externalRoot, { recursive: true, force: true });
  }
}, 60_000);

it.each([false, true])("sets the Windows titlebar theme only when the overlay is enabled (%s)", async (titleBarOverlayEnabled) => {
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);
  const setBackgroundColor = vi.fn();
  const setTitleBarOverlay = vi.fn();
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  const controller = registerDesktopIpc({
    mainWindow: {
      isDestroyed: () => false,
      webContents: sender,
      setBackgroundColor,
      setTitleBarOverlay,
    } as unknown as BrowserWindow,
    titleBarOverlayEnabled,
    worker: { onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: os.tmpdir(),
    isPackaged: true,
  });
  try {
    await expect(invoke(IPC_CHANNELS.setWindowTheme, { theme: "light" })).resolves.toEqual({
      ok: true,
      theme: "light",
    });
    expect(setBackgroundColor).toHaveBeenCalledWith("#EFEFED");
    if (!titleBarOverlayEnabled) {
      expect(setTitleBarOverlay).not.toHaveBeenCalled();
      return;
    }
    expect(setTitleBarOverlay).toHaveBeenCalledExactlyOnceWith({
      color: "#ECECE9",
      symbolColor: "#1A1A18",
      height: 38,
    });

    setTitleBarOverlay.mockImplementationOnce(() => {
      throw new TypeError("Titlebar overlay is not enabled");
    });
    await expect(invoke(IPC_CHANNELS.setWindowTheme, { theme: "dark" })).rejects.toThrow(
      "Titlebar overlay is not enabled",
    );
  } finally {
    controller.dispose();
    if (platformDescriptor) Object.defineProperty(process, "platform", platformDescriptor);
  }
});

it("excludes undecryptable Keychain entries from configured providers, surfaces unreadable status via IPC, and recovers on re-save", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-ipc-unreadable-creds-"));
  const secretsPath = path.join(root, "credentials.enc.json");
  const settingsPath = path.join(root, "ai-settings.json");

  const makeCipher = (prefix: string): SecretCipherBackend => ({
    isAvailable: () => true,
    encryptString: async (p) => Buffer.from(`${prefix}:${Buffer.from(p, "utf8").toString("base64")}`, "utf8"),
    decryptString: async (c) => {
      const raw = c.toString("utf8");
      if (!raw.startsWith(`${prefix}:`)) {
        throw new Error("Error while decrypting the ciphertext provided to safeStorage.decryptString");
      }
      return Buffer.from(raw.slice(prefix.length + 1), "base64").toString("utf8");
    },
  });

  const legacyStore = new EncryptedFileSecretStore(secretsPath, makeCipher("PRESS_MAKE_OLD"));
  await legacyStore.setSecret("openai", "sk-old-unreadable-key");

  const currentStore = new EncryptedFileSecretStore(secretsPath, makeCipher("VOXAGAME_NEW"));
  await currentStore.setSecret("google", "AIza-readable-google-key");

  const aiRuntime = new DesktopAiRuntime(currentStore, { settingsFilePath: settingsPath });
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame, isDestroyed: () => false, send: vi.fn() };
  const invoke = (channel: string, ...args: unknown[]) =>
    handlers.get(channel)!({ sender, senderFrame: frame }, ...args);

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: {
      call: vi.fn(async () => ({ workspaceOpen: false })),
      onEvent: () => () => {},
    } as unknown as StudioWorkerBridge,
    secretStore: currentStore,
    aiRuntime,
    managedProjectsRoot: root,
    isPackaged: true,
  });

  try {
    await expect(invoke(IPC_CHANNELS.listConfiguredProviders)).resolves.toEqual(["google"]);
    await expect(invoke(IPC_CHANNELS.getHostStatus)).resolves.toMatchObject({
      configuredProviders: ["google"],
      unreadableSecretProviders: ["openai"],
    });

    const caps = (await invoke(IPC_CHANNELS.getMediaCapabilities)) as {
      unreadableSecretProviders: string[];
      providers: Array<{ id: string; connected: boolean; hasSecret: boolean; secretUnreadable?: boolean }>;
    };
    expect(caps.unreadableSecretProviders).toEqual(["openai"]);
    expect(caps.providers.find((p) => p.id === "openai")).toMatchObject({
      connected: false,
      hasSecret: false,
      secretUnreadable: true,
    });
    expect(caps.providers.find((p) => p.id === "google")).toMatchObject({
      connected: true,
      hasSecret: true,
    });

    const testRes = (await invoke(IPC_CHANNELS.testByokConnection, {
      presetId: "openai",
      providerId: "openai",
      modelId: "gpt-4.1",
    })) as { ok: boolean; errorMessage?: string };
    expect(testRes.ok).toBe(false);
    expect(testRes.errorMessage).toContain("Keychain");
    expect(testRes.errorMessage).not.toContain("safeStorage.decryptString");

    await expect(
      invoke(IPC_CHANNELS.setProviderSecret, { providerId: "openai", secret: "sk-new-openai-key" }),
    ).resolves.toEqual({
      configuredProviders: ["google", "openai"],
      unreadableSecretProviders: [],
    });

    const recoveredCaps = (await invoke(IPC_CHANNELS.getMediaCapabilities)) as {
      unreadableSecretProviders: string[];
      providers: Array<{ id: string; connected: boolean; hasSecret: boolean; secretUnreadable?: boolean }>;
    };
    expect(recoveredCaps.unreadableSecretProviders).toEqual([]);
    expect(recoveredCaps.providers.find((p) => p.id === "openai")).toMatchObject({
      connected: true,
      hasSecret: true,
    });
  } finally {
    await aiRuntime.disposeAll();
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("forwards ensureV1Bootstrapped with an explicit 360_000ms RPC timeout so Godot builds are not killed at 120s", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ensure-v1-timeout-"));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const projectSessionId = "22222222-2222-4222-8222-222222222222";
  const call = vi.fn(async (method: string) => {
    if (method === "openProject") {
      return {
        project: { projectId: "proj-godot-1", name: "Godot Demo", engineId: "godot-4", skeletonId: "dodge-3d", createdAt: "2026-01-01" },
        projectSessionId,
        workspaceDir: root,
      };
    }
    if (method === "ensureV1Bootstrapped") {
      return { attemptId: "att-1", committed: true, keptRevision: 1 };
    }
    throw new Error(`Unexpected method ${method}`);
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    isPackaged: false,
    managedProjectsRoot: root,
  });
  try {
    await controller.authorizeProjectDir(root);
    await handlers.get(IPC_CHANNELS.openProject)!({ sender, senderFrame: frame }, { projectDir: root });
    await handlers.get(IPC_CHANNELS.ensureV1Bootstrapped)!({ sender, senderFrame: frame }, {
      projectId: "proj-godot-1",
      projectSessionId,
    });
    expect(ENSURE_V1_BOOTSTRAPPED_RPC_TIMEOUT_MS).toBe(360_000);
    expect(call).toHaveBeenCalledWith(
      "ensureV1Bootstrapped",
      { projectId: "proj-godot-1", projectSessionId },
      360_000,
    );
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("PR3 (GPT 2.2): serializeModel3d passes frozen assetTier and targetPolycount on both generate and resume so 70K rigged hero humanoids stay eligible while standard tiers enforce 50K", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-ipc-pr3-tier-"));
  const projectDir = path.join(root, "proj-tier");
  await mkdir(path.join(projectDir, ".pressmake"), { recursive: true });
  const projectId = "proj-pr3-tier";
  const projectSessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  await writeFile(path.join(projectDir, ".pressmake", "project.json"), JSON.stringify({ projectId }));

  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), {
    mainFrame: frame,
    isDestroyed: () => false,
    send: vi.fn(),
  });
  const invoke = (channel: string, args?: unknown) => handlers.get(channel)!({ sender, senderFrame: frame }, args);

  // Real 70,000-triangle valid skinned humanoid (2 * 200 * 175 = 70,000 tris, 16+ humanoid joints)
  const heroHumanoid70k = buildSkinnedHumanoidGlb(200, 175);
  const completedHumanoid = {
    outcome: "completed" as const,
    provider: "voxa3d",
    model: "voxa-rig-v2",
    jobId: "job-70k-hero",
    bytes: new Uint8Array(heroHumanoid70k),
    mediaType: "model/gltf-binary" as const,
  };
  const crateGlb = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const completedCrate = {
    outcome: "completed" as const,
    provider: "voxa3d",
    model: "voxa-v2",
    jobId: "job-crate-std",
    bytes: new Uint8Array(crateGlb),
    mediaType: "model/gltf-binary" as const,
  };

  let resumeCase: "frozen-hero" | "frozen-standard" | "legacy-null" = "frozen-hero";
  const generateModel3d = vi.fn(async (req: { assetProfile?: string }) =>
    req.assetProfile === "articulated-vehicle" ? completedCrate : completedHumanoid,
  );
  const resumeMediaOperation = vi.fn(async () => {
    if (resumeCase === "frozen-hero") {
      return {
        kind: "model3d" as const,
        operationId: "op-resume-hero",
        result: completedHumanoid,
        collectionOptions: {
          assetProfile: "animated-humanoid" as const,
          assetTier: "hero" as const,
          requestedPolycount: 100_000,
        },
      };
    }
    if (resumeCase === "frozen-standard") {
      return {
        kind: "model3d" as const,
        operationId: "op-resume-std",
        result: completedHumanoid,
        collectionOptions: {
          assetProfile: "animated-humanoid" as const,
          assetTier: "standard" as const,
          requestedPolycount: 50_000,
        },
      };
    }
    return {
      kind: "model3d" as const,
      operationId: "op-resume-legacy",
      result: completedHumanoid,
      collectionOptions: null,
    };
  });

  const call = vi.fn(async (method: string) => {
    if (method === "openProject") {
      return { workspaceDir: projectDir, project: { projectId }, projectSessionId };
    }
    return {};
  });

  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    aiRuntime: {
      generateModel3d,
      resumeMediaOperation,
      subscribeMediaJobReady: () => () => {},
      invalidateCodexProject: vi.fn(async () => {}),
      getLibraryRoots: () => [],
    } as unknown as DesktopAiRuntime,
    secretStore: new InMemorySecretStore(),
    managedProjectsRoot: root,
    isPackaged: false,
  });

  type SerializedReadiness = {
    readiness?: {
      profile: string;
      status: string;
      issues: string[];
      actual: { triangles: number; hasUsableHumanoidRig: boolean };
      budget: { triangles: number; bytes: number };
    };
  };

  try {
    await invoke(IPC_CHANNELS.openProject, { projectDir });

    // 1. Positive: 70K rigged hero humanoid with assetTier="hero" + targetPolycount=100_000 MUST be eligible-for-scene-review!
    const genHero = await invoke(IPC_CHANNELS.generateModel3dAsset, {
      projectId,
      projectSessionId,
      idempotencyKey: "op-gen-hero-70k",
      prompt: "Stylized hero racer driver",
      assetProfile: "animated-humanoid",
      assetTier: "hero",
      targetPolycount: 100_000,
    }) as SerializedReadiness;
    expect(genHero.readiness).toMatchObject({
      profile: "animated-humanoid",
      status: "eligible-for-scene-review",
      issues: [],
      actual: { triangles: 70_000, hasUsableHumanoidRig: true },
      budget: { triangles: 100_000, bytes: 24 * 1024 * 1024 },
    });
    // Also verify collectionOptions persisted requestedPolycount + assetTier for crash/restart recovery!
    expect(generateModel3d).toHaveBeenLastCalledWith(
      expect.objectContaining({
        collectionOptions: expect.objectContaining({
          assetProfile: "animated-humanoid",
          assetTier: "hero",
          requestedPolycount: 100_000,
        }),
      }),
      expect.any(AbortSignal),
    );

    // 2. Positive: 70K rigged hero humanoid with assetTier="hero" and NO explicit targetPolycount STILL passes 100K budget!
    const genHeroTierOnly = await invoke(IPC_CHANNELS.generateModel3dAsset, {
      projectId,
      projectSessionId,
      idempotencyKey: "op-gen-hero-tier-only",
      prompt: "Stylized hero racer driver",
      assetProfile: "animated-humanoid",
      assetTier: "hero",
    }) as SerializedReadiness;
    expect(genHeroTierOnly.readiness).toMatchObject({
      status: "eligible-for-scene-review",
      issues: [],
      budget: { triangles: 100_000, bytes: 24 * 1024 * 1024 },
    });

    // 3. Negative: same 70K humanoid under assetTier="standard" MUST be flagged source-only with triangle-budget (50K)!
    const genStd = await invoke(IPC_CHANNELS.generateModel3dAsset, {
      projectId,
      projectSessionId,
      idempotencyKey: "op-gen-std-70k",
      prompt: "Background NPC",
      assetProfile: "animated-humanoid",
      assetTier: "standard",
      targetPolycount: 50_000,
    }) as SerializedReadiness;
    expect(genStd.readiness).toMatchObject({
      profile: "animated-humanoid",
      status: "source-only",
      budget: { triangles: 50_000, bytes: 20 * 1024 * 1024 },
    });
    expect(genStd.readiness!.issues).toContain("triangle-budget");

    // 4. Articulated vehicle with explicit assetTier="standard" MUST stay at 50K/20MiB (never wrongly promoted to 100K)!
    const genStdVehicle = await invoke(IPC_CHANNELS.generateModel3dAsset, {
      projectId,
      projectSessionId,
      idempotencyKey: "op-gen-std-vehicle",
      prompt: "Traffic sedan",
      assetProfile: "articulated-vehicle",
      assetTier: "standard",
    }) as SerializedReadiness;
    expect(genStdVehicle.readiness?.budget).toMatchObject({
      triangles: 50_000,
      bytes: 20 * 1024 * 1024,
    });

    // 5. Resume: frozen journal collectionOptions (hero/100K) takes precedence over conflicting compat args!
    resumeCase = "frozen-hero";
    const resumedHero = await invoke(IPC_CHANNELS.resumeMediaOperation, {
      projectId,
      projectSessionId,
      kind: "model3d",
      operationId: "op-resume-hero",
      assetProfile: "animated-humanoid",
      assetTier: "standard",
      targetPolycount: 50_000,
      waitSeconds: 0,
    }) as { result: SerializedReadiness };
    expect(resumedHero.result.readiness).toMatchObject({
      profile: "animated-humanoid",
      status: "eligible-for-scene-review",
      issues: [],
      budget: { triangles: 100_000, bytes: 24 * 1024 * 1024 },
    });

    // 6. Resume: frozen journal collectionOptions (standard/50K) rejects 70K even if compat arg says hero!
    resumeCase = "frozen-standard";
    const resumedStd = await invoke(IPC_CHANNELS.resumeMediaOperation, {
      projectId,
      projectSessionId,
      kind: "model3d",
      operationId: "op-resume-std",
      assetProfile: "animated-humanoid",
      assetTier: "hero",
      targetPolycount: 100_000,
      waitSeconds: 0,
    }) as { result: SerializedReadiness };
    expect(resumedStd.result.readiness).toMatchObject({
      status: "source-only",
      budget: { triangles: 50_000 },
    });
    expect(resumedStd.result.readiness!.issues).toContain("triangle-budget");

    // 7. Backward compatibility: legacy journal row (collectionOptions === null) falls back cleanly to 50K!
    resumeCase = "legacy-null";
    const resumedLegacy = await invoke(IPC_CHANNELS.resumeMediaOperation, {
      projectId,
      projectSessionId,
      kind: "model3d",
      operationId: "op-resume-legacy",
      assetProfile: "animated-humanoid",
      waitSeconds: 0,
    }) as { result: SerializedReadiness };
    expect(resumedLegacy.result.readiness).toMatchObject({
      profile: "animated-humanoid",
      status: "source-only",
      budget: { triangles: 50_000 },
    });
    expect(resumedLegacy.result.readiness!.issues).toContain("triangle-budget");
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("forwards bootstrapMode template_fast for official templates, strips it for blank, and forwards ensureV1Bootstrapped mode", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-template-fast-ipc-"));
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const projectSessionId = "33333333-3333-4333-8333-333333333333";
  const call = vi.fn(async (method: string, req?: Record<string, unknown>) => {
    if (method === "createProject") {
      return {
        project: {
          projectId: "proj-tpl-ipc",
          name: String(req?.name ?? "Brasswind Skyport"),
          engineId: req?.engineId ?? "three-3d",
          skeletonId: req?.skeletonId ?? "brasswind-skyport",
          createdAt: "2026-12-22T00:00:00.000Z",
        },
        projectSessionId,
        workspaceDir: String(req?.targetDir ?? root),
        pointers: { previewRev: req?.bootstrapMode === "template_fast" ? 1 : null, casVersion: 1 },
      };
    }
    if (method === "ensureV1Bootstrapped") {
      return { attemptId: "att-fast-1", committed: true, keptRevision: 1 };
    }
    throw new Error(`Unexpected method ${method}`);
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(),
    isPackaged: false,
    managedProjectsRoot: root,
  });
  try {
    await handlers.get(IPC_CHANNELS.createManagedProject)!({ sender, senderFrame: frame }, {
      name: "Brasswind Skyport",
      engineId: "three-3d",
      skeletonId: "brasswind-skyport",
      autoBootstrapV1: false,
      bootstrapMode: "template_fast",
    });
    expect(call).toHaveBeenCalledWith(
      "createProject",
      expect.objectContaining({
        engineId: "three-3d",
        skeletonId: "brasswind-skyport",
        autoBootstrapV1: false,
        bootstrapMode: "template_fast",
      }),
    );

    call.mockClear();
    await handlers.get(IPC_CHANNELS.createManagedProject)!({ sender, senderFrame: frame }, {
      name: "Blank Game",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
      bootstrapMode: "template_fast",
    });
    const blankCreatePayload = call.mock.calls.find(([m]) => m === "createProject")?.[1] as Record<string, unknown>;
    expect(blankCreatePayload.skeletonId).toBe("blank");
    expect(blankCreatePayload.bootstrapMode).toBeUndefined();

    await expect(
      handlers.get(IPC_CHANNELS.createManagedProject)!({ sender, senderFrame: frame }, {
        name: "Instant Original",
        engineId: "three-3d",
        skeletonId: "blank",
        initialPrompt: "Build a flying airship race",
        autoBootstrapV1: false,
        bootstrapMode: "template_fast",
        instantOriginal: { creationId: "44444444-4444-4444-8444-444444444444" },
      }),
    ).rejects.toThrow();

    await handlers.get(IPC_CHANNELS.ensureV1Bootstrapped)!({ sender, senderFrame: frame }, {
      projectId: "proj-tpl-ipc",
      projectSessionId,
      mode: "template_fast",
    });
    expect(call).toHaveBeenCalledWith(
      "ensureV1Bootstrapped",
      { projectId: "proj-tpl-ipc", projectSessionId, mode: "template_fast" },
      ENSURE_V1_BOOTSTRAPPED_RPC_TIMEOUT_MS,
    );
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});

it("fences private original previews and only stages candidate bytes on explicit adoption", async () => {
  const root = await mkdtemp(path.join(await realpath(os.tmpdir()), "voxa-ipc-"));
  const projectDir = path.join(root, "project");
  await mkdir(projectDir);
  const ids = { projectId: "private-test", projectSessionId: crypto.randomUUID() };
  const id = "a".repeat(64);
  const frame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: frame, send: vi.fn() };
  const invoke = (channel: string, args: object) => handlers.get(channel)!({ sender, senderFrame: frame }, args);
  const bytes = generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer;
  const owned = [{ id, status: "saved", createdAt: "2026-01-01" }];
  let authorized = true;
  const privateVoxaMaster = vi.fn(async (_project: string, req: { action: string }) =>
    req.action === "derive" ? { status: "candidate", bytes } : { status: "listed", entries: authorized ? owned : [] });
  let staged: string | undefined;
  const call = vi.fn(async (method: string, req?: { sourceFilePath?: string }) => {
    if (method === "openProject") return { workspaceDir: projectDir, project: { projectId: ids.projectId }, ...ids };
    if (method === "importAndAdoptLocalAsset") {
      staged = req!.sourceFilePath!;
      expect(await readFile(staged)).toEqual(bytes);
      expect(JSON.stringify(req)).not.toContain(id);
      expect(req).not.toHaveProperty("voxaCandidate");
      return { committed: true };
    }
    return {};
  });
  const controller = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    aiRuntime: { privateVoxaMaster, getLibraryRoots: () => [], invalidateCodexProject: vi.fn() } as unknown as DesktopAiRuntime,
    secretStore: new InMemorySecretStore(), managedProjectsRoot: root, isPackaged: false,
  });
  try {
    await invoke(IPC_CHANNELS.openProject, { projectDir });
    const derive = { ...ids, id, action: "derive", tier: "standard" };
    for (const patch of [
      { projectId: "other" }, { projectSessionId: crypto.randomUUID() }, { id: "../file" },
      { tier: "original" }, { accountScope: "forged" }, { path: "assets/model.glb" },
    ]) await expect(invoke(IPC_CHANNELS.privateVoxaMaster, { ...derive, ...patch })).rejects.toThrow();
    await expect(handlers.get(IPC_CHANNELS.privateVoxaMaster)!({ sender, senderFrame: { ...frame } }, derive))
      .rejects.toThrow(/non-main subframe/);
    expect(privateVoxaMaster).not.toHaveBeenCalled();
    const result = await invoke(IPC_CHANNELS.privateVoxaMaster, derive) as { token: string };
    expect(result).toEqual({
      status: "candidate", token: expect.any(String), glbBase64: bytes.toString("base64"), bytes: bytes.length,
    });
    expect(staged).toBeUndefined();
    const adopt = { ...ids, voxaCandidate: result.token, expectedRevision: 2, expectedCasVersion: 1, slotId: "terrain" };
    authorized = false;
    await expect(invoke(IPC_CHANNELS.importAndAdoptLocalAsset, adopt)).rejects.toThrow(/unavailable/);
    authorized = true;
    await expect(invoke(IPC_CHANNELS.importAndAdoptLocalAsset, { ...adopt, voxaCandidate: "fake" })).rejects.toThrow();
    expect(staged).toBeUndefined();
    await expect(invoke(IPC_CHANNELS.importAndAdoptLocalAsset, adopt)).resolves.toEqual({ committed: true });
    await expect(readFile(staged!)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    controller.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
