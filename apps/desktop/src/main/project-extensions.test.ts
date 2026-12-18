import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { expect, it, vi } from "vitest";
import { digestReviewedModule, type ReviewedModule } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { StudioHost } from "@pressmake/studio-host";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import { registerDesktopIpc } from "./ipc.js";
import type { StudioWorkerBridge } from "./worker-bridge.js";

type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
const native = vi.hoisted(() => ({
  handlers: new Map<string, Handler>(), showOpenDialog: vi.fn(), showMessageBox: vi.fn(), userData: "",
}));
vi.mock("electron", () => ({
  app: { getPath: () => native.userData },
  dialog: native, clipboard: {}, shell: {},
  ipcMain: {
    handle: (channel: string, handler: Handler) => native.handlers.set(channel, handler),
    removeHandler: (channel: string) => native.handlers.delete(channel),
  },
}));

it("binds the native choice and user confirmation to the active trusted top-level frame and project", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "extension-ipc-"));
  native.userData = root;
  const host = new StudioHost({
    playtest: { suiteVersion: "offline", async run() { throw new Error("Unexpected playtest"); } },
    enginesOptions: { extensionStoreDir: path.join(root, "approved-extensions") },
    blenderExecutor: null, visualCriticAdapter: null,
  });
  const senderFrame = { url: WORKBENCH_ORIGIN + "/index.html" };
  const sender = { mainFrame: senderFrame };
  const event = { sender, senderFrame };
  const call = vi.fn(async (method: string, req: unknown) => {
    if (method === "openProject") return host.openProject(req as Parameters<StudioHost["openProject"]>[0]);
    if (method === "manageProjectExtension") return host.manageProjectExtension(req as Parameters<StudioHost["manageProjectExtension"]>[0]);
    return {};
  });
  const bridge = registerDesktopIpc({
    mainWindow: { isDestroyed: () => false, webContents: sender } as unknown as BrowserWindow,
    worker: { call, onEvent: () => () => {} } as unknown as StudioWorkerBridge,
    secretStore: new InMemorySecretStore(), managedProjectsRoot: root, isPackaged: false,
  });
  try {
    const projectDir = path.join(root, "work");
    await host.createProject({ targetDir: projectDir, name: "Review project", skeletonId: "blank", engineId: "phaser-2d", autoBootstrapV1: false });
    const open = () => native.handlers.get(IPC_CHANNELS.openProject)!(event, { projectDir, autoBootstrapV1: false });
    await open();
    const snap = await host.getProjectState();
    const scope = { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId };
    const run = native.handlers.get(IPC_CHANNELS.manageProjectExtension)!;
    await expect(run({ sender, senderFrame: { url: senderFrame.url } }, scope)).rejects.toThrow(/non-main subframe/);
    await expect(run(event, { ...scope, action: "confirm", ticket: crypto.randomUUID() })).rejects.toThrow();
    await expect(run(event, { ...scope, file: "injected.json" })).rejects.toThrow();
    await expect(run(event, { ...scope, projectSessionId: crypto.randomUUID() })).rejects.toThrow(/session/);
    expect(native.showMessageBox).not.toHaveBeenCalled();

    const file = path.join(root, "review.json");
    const module: ReviewedModule = { name: "sample", version: "1.0.0", platform: "browser", capability: "layout",
      origin: "review origin", license: "MIT", imports: {}, source: "export const x = 1;" };
    const digest = digestReviewedModule(module, sha256Hex);
    await writeFile(file, JSON.stringify({ version: 1, modules: [{ module, digest }] }));
    native.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: [file] });
    const choose = () => native.showMessageBox.mockResolvedValueOnce({ response: 0 });
    choose().mockResolvedValueOnce({ response: 0 });
    await expect(run(event, scope)).resolves.toEqual({ action: "cancelled" });
    expect(native.showMessageBox.mock.calls[1]?.[1]).toMatchObject({
      defaultId: 0, cancelId: 0, message: expect.stringContaining(snap.project.name),
      detail: expect.stringContaining(digest),
    });
    expect(native.showMessageBox.mock.calls[1]?.[1].detail).toContain("review origin");
    await expect(host.manageProjectExtension({ ...scope, action: "revoke" })).rejects.toThrow(/没有/);
    choose().mockResolvedValueOnce({ response: 1 });
    await expect(run(event, scope)).resolves.toEqual({ action: "approved", count: 1 });
    native.showMessageBox.mockResolvedValueOnce({ response: 2 }).mockImplementationOnce(async () => {
      await open();
      return { response: 1 };
    });
    await expect(run(event, scope)).rejects.toThrow(/session/);
    const reopened = await host.getProjectState();
    native.showMessageBox.mockResolvedValueOnce({ response: 2 }).mockResolvedValueOnce({ response: 1 });
    await expect(run(event, { ...scope, projectSessionId: reopened.projectSessionId })).resolves.toMatchObject({ action: "revoked" });
  } finally {
    bridge.dispose();
    await host.closeProject();
    await rm(root, { recursive: true, force: true });
  }
});
