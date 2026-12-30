import { EventEmitter } from "node:events";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";

vi.mock("@pressmake/core", async (original) => ({
  ...await original<typeof import("@pressmake/core")>(),
  resolveHealthyTempDir: () => process.cwd(),
}));
vi.mock("./ai-runtime.js", () => ({ DesktopAiRuntime: class { getLibraryRoots() { return []; } } }));
vi.mock("./electron-playtest.js", () => ({ ElectronPlaytestRunner: class {} }));
vi.mock("./electron-shared-verification.js", () => ({ createElectronSharedVerificationTransport: vi.fn() }));
vi.mock("./secrets.js", () => ({ createElectronSecretStore: () => ({}) }));

const url = WORKBENCH_ORIGIN + "/index.html";
const origin = "http://127.0.0.1:4455";

function cancelableEvent() {
  return { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

class TestWindow extends EventEmitter {
  destroyed = false;
  minimized = false;
  visible = true;
  isDestroyed = () => this.destroyed;
  isMinimized = () => this.minimized;
  isVisible = () => this.visible;
  restore = vi.fn(() => { this.minimized = false; });
  show = vi.fn(() => { this.visible = true; });
  focus = vi.fn();
  loadURL = vi.fn(async (_url: string) => {});
  mainFrame = { url };
  webContents = Object.assign(new EventEmitter(), {
    setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(), reloadIgnoringCache: vi.fn(),
    isDestroyed: this.isDestroyed, getURL: () => url, isFocused: () => true, mainFrame: this.mainFrame,
    focusedFrame: { parent: this.mainFrame, origin, url: origin + "/game" },
  });

  close(event = cancelableEvent()) {
    this.emit("close", event);
    if (!event.defaultPrevented) this.destroy();
    return event;
  }

  destroy() {
    this.destroyed = true;
    this.emit("closed");
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Exercise the production entry and real IPC registry. Only Electron and the
// process-wide services are replaced, so a second registration fails here too.
async function boot(platform: NodeJS.Platform = "darwin", smokeFlag?: string) {
  vi.resetModules();
  const windows: TestWindow[] = [];
  const live = () => windows.filter((win) => !win.destroyed);
  const app = Object.assign(new EventEmitter(), {
    commandLine: { hasSwitch: (name: string) => name === "headless" && smokeFlag === name, appendSwitch: vi.fn() },
    requestSingleInstanceLock: () => true, whenReady: async () => {},
    setActivationPolicy: vi.fn(), setAppUserModelId: vi.fn(), getPath: () => process.cwd(),
    quit: vi.fn(), exit: vi.fn(),
  });
  const session = {
    protocol: { handle: vi.fn() }, webRequest: { onBeforeRequest: vi.fn(), onBeforeSendHeaders: vi.fn() },
    setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
  };
  const fromPartition = vi.fn(() => session);
  const showMessageBox = vi.fn(async () => ({ response: 0 }));
  const handlers = new Map<string, (event: unknown) => Promise<unknown>>();
  vi.doMock("electron", () => ({
    app, dialog: { showMessageBox }, protocol: { registerSchemesAsPrivileged: vi.fn() }, session: { fromPartition },
    BrowserWindow: class extends TestWindow {
      constructor({ show }: { show: boolean }) {
        super();
        this.visible = show;
        windows.push(this);
        this.on("closed", () => { if (!live().length) app.emit("window-all-closed"); });
      }
    },
    ipcMain: {
      handle(channel: string, handler: (event: unknown) => Promise<unknown>) {
        if (handlers.has(channel)) throw new Error("Duplicate IPC handler " + channel);
        handlers.set(channel, handler);
      },
      removeHandler: (channel: string) => handlers.delete(channel),
    },
  }));
  const worker = {
    start: vi.fn(async () => {}), stop: vi.fn(async () => {}), call: vi.fn(async (_method: string) => {}),
    onEvent: () => () => {}, hasActiveCreationWork: () => false,
  };
  const godot = {
    getSavedGodotPath: async () => "", probeStatus: vi.fn(async () => ({ found: false })),
    cancelInstall: vi.fn(async () => {}), stopEditorsForProject: vi.fn(async () => {}), dispose: vi.fn(async () => {}),
  };
  const updater = { start: vi.fn(async () => {}), subscribe: () => () => {}, dispose: vi.fn() };
  let install!: () => Promise<void>;
  vi.doMock("./worker-bridge.js", () => ({ StudioWorkerBridge: class { constructor() { return worker; } } }));
  vi.doMock("./godot-service.js", () => ({ DesktopGodotService: class { constructor() { return godot; } } }));
  vi.doMock("./auto-updater.js", () => ({
    UPDATER_SETTINGS_FILENAME: "unused",
    DesktopAutoUpdater: class {
      constructor(options: { prepareForQuitAndInstall: typeof install }) {
        install = options.prepareForQuitAndInstall;
        return updater;
      }
    },
  }));
  const stopWatch = vi.fn();
  const watch = vi.fn((_options: { onReload: () => void }) => stopWatch);
  vi.doMock("./workbench-dev-reload.js", () => ({ watchWorkbenchDevReload: watch }));
  const smoke = vi.fn(async () => {});
  vi.doMock("./packaged-smoke.js", () => ({ runPackagedSmokeVerification: smoke, runGpuPathProbeSmoke: smoke }));
  const register = vi.spyOn(await import("./ipc.js"), "registerDesktopIpc");
  vi.stubGlobal("process", Object.create(process, {
    platform: { value: platform }, env: { value: smokeFlag?.startsWith("PRESSMAKE_") ? { [smokeFlag]: "1" } : {} },
    on: { value: vi.fn() },
  }));
  await import("./index.js");
  const ready = smokeFlag === "headless" ? godot.probeStatus : smokeFlag ? smoke : updater.start;
  await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
  expect(windows).toHaveLength(1);
  expect(windows[0]!.loadURL).toHaveBeenCalledWith(url);
  return {
    app, first: windows[0]!, windows, live, handlers, register, worker, godot, updater, install,
    session, fromPartition, showMessageBox, watch, stopWatch,
  };
}

it.each(["activate", "second-instance"])("recreates the Mac workbench on %s and restores a surviving window", async (event) => {
  const { app, first, windows, live, handlers, register, worker, godot, updater, session, fromPartition, watch, stopWatch } = await boot();
  const channels = [...handlers.keys()];
  expect(channels).toContain(IPC_CHANNELS.probeGodotStatus);
  expect(first.close().defaultPrevented).toBe(true);
  await nextTurn();
  expect(live()).toHaveLength(0);
  expect(handlers.size).toBe(0);
  expect(stopWatch).toHaveBeenCalledOnce();
  expect(app.quit).not.toHaveBeenCalled();
  expect(worker.call.mock.calls).toEqual([["closeProject"]]);
  expect(worker.stop).not.toHaveBeenCalled();
  expect(godot.cancelInstall).toHaveBeenCalledOnce();
  expect(godot.stopEditorsForProject).toHaveBeenCalledOnce();
  expect(godot.dispose).not.toHaveBeenCalled();

  app.emit(event);
  await nextTurn();
  const second = windows[1]!;
  expect(live()).toEqual([second]);
  expect(second.loadURL).toHaveBeenCalledWith(url);
  expect([...handlers.keys()]).toEqual(channels);
  expect(register).toHaveBeenCalledTimes(2);
  expect(watch).toHaveBeenCalledTimes(2);
  expect(fromPartition).toHaveBeenCalledOnce();
  expect(session.protocol.handle).toHaveBeenCalledOnce();
  expect(worker.start).toHaveBeenCalledOnce();
  expect(updater.start).toHaveBeenCalledOnce();
  expect(godot.probeStatus).toHaveBeenCalledTimes(2);
  const sender = second.webContents;
  await expect(handlers.get(IPC_CHANNELS.probeGodotStatus)!({ sender, senderFrame: sender.mainFrame }))
    .resolves.toMatchObject({ found: false });

  second.minimized = true;
  second.visible = false;
  app.emit(event);
  expect(second.restore).toHaveBeenCalledOnce();
  expect(second.show).toHaveBeenCalledOnce();
  expect(second.focus).toHaveBeenCalledOnce();
  expect(windows).toHaveLength(2);
  expect(app.exit).not.toHaveBeenCalled();
});

it("coalesces both activation sources across an in-flight close and ignores stale window callbacks", async () => {
  const { app, first, windows, live, handlers, register, worker, watch, session } = await boot();
  const channels = [...handlers.keys()];
  const closing = gate();
  worker.call.mockReturnValueOnce(closing.promise);
  const lateClosed = first.listeners("closed").slice();
  first.close();
  first.close();
  app.emit("activate");
  await nextTurn();
  app.emit("second-instance");
  app.emit("activate");
  expect(first.focus).not.toHaveBeenCalled();
  expect(windows).toHaveLength(1);
  expect(handlers.size).toBe(0);
  closing.release();
  await nextTurn();

  const second = windows[1]!;
  expect(live()).toEqual([second]);
  const ipc = register.mock.results[1]!.value;
  vi.spyOn(ipc, "getActivePreviewOrigin").mockReturnValue(origin);
  const wc = second.webContents;
  wc.emit("before-mouse-event", {}, { type: "mouseDown", button: "left" });
  first.webContents.emit("destroyed");
  first.emit("close", cancelableEvent());
  for (const listener of lateClosed) listener();
  watch.mock.calls[0]![0].onReload();
  watch.mock.calls[1]![0].onReload();
  await nextTurn();
  expect(session.setPermissionCheckHandler.mock.calls[0]![0](wc, "pointerLock", origin, {
    requestingUrl: wc.focusedFrame.url, isMainFrame: false,
  })).toBe(true);
  expect(first.webContents.reloadIgnoringCache).not.toHaveBeenCalled();
  expect(wc.reloadIgnoringCache).toHaveBeenCalledOnce();
  expect(windows).toHaveLength(2);
  expect(register).toHaveBeenCalledTimes(2);
  expect([...handlers.keys()]).toEqual(channels);
  expect(worker.start).toHaveBeenCalledOnce();
  expect(worker.call.mock.calls).toEqual([["closeProject"]]);
});

it("keeps the same IPC and window after prevented close, declined close or declined quit", async () => {
  const { app, first, live, showMessageBox, register, handlers, worker, godot } = await boot();
  const ipc = register.mock.results[0]!.value;
  vi.spyOn(ipc, "hasActiveMutatingTurn").mockReturnValue(true);
  const prevented = cancelableEvent();
  prevented.preventDefault();
  first.close(prevented);
  await nextTurn();
  expect(showMessageBox).not.toHaveBeenCalled();
  first.close();
  first.close();
  app.emit("activate");
  await nextTurn();
  expect(showMessageBox).toHaveBeenCalledOnce();
  expect(first.focus).toHaveBeenCalledOnce();
  const quit = cancelableEvent();
  app.emit("before-quit", quit);
  await nextTurn();
  expect(quit.defaultPrevented).toBe(true);
  expect(showMessageBox).toHaveBeenCalledTimes(2);
  expect(app.quit).not.toHaveBeenCalled();
  expect(godot.dispose).not.toHaveBeenCalled();
  app.emit("second-instance");
  expect(first.focus).toHaveBeenCalledTimes(2);
  expect(live()).toEqual([first]);
  expect(register).toHaveBeenCalledOnce();
  expect(handlers.has(IPC_CHANNELS.closeProject)).toBe(true);
  expect(worker.call).not.toHaveBeenCalled();

  showMessageBox.mockResolvedValueOnce({ response: 1 });
  first.close();
  await nextTurn();
  expect(live()).toHaveLength(0);
  expect(worker.call.mock.calls).toEqual([["closeProject"]]);
});

it("cleans up direct destruction even without a cancelable close event", async () => {
  const { app, first, live, worker } = await boot();
  first.destroy();
  app.emit("second-instance");
  await nextTurn();
  expect(worker.call.mock.calls).toEqual([["closeProject"]]);
  expect(live()).toHaveLength(1);
  expect(live()[0]).not.toBe(first);
});

it("blocks activation while quitting a live workbench and lets the confirmed native close through", async () => {
  const { app, first, windows, handlers, worker } = await boot();
  const stopping = gate();
  worker.stop.mockReturnValueOnce(stopping.promise);
  const quit = cancelableEvent();
  app.emit("before-quit", quit);
  expect(quit.defaultPrevented).toBe(true);
  expect(handlers.size).toBe(0);
  app.emit("activate");
  app.emit("second-instance");
  await nextTurn();
  expect(first.focus).not.toHaveBeenCalled();
  expect(app.quit).not.toHaveBeenCalled();
  stopping.release();
  await nextTurn();
  expect(app.quit).toHaveBeenCalledOnce();
  expect(first.close().defaultPrevented).toBe(false);
  app.emit("activate");
  await nextTurn();
  expect(windows).toHaveLength(1);
  expect(worker.stop).toHaveBeenCalledOnce();
});

it.each(["before-quit", "will-quit", "install"])("suppresses a queued reopen on %s", async (reason) => {
  const { app, first, windows, handlers, worker, godot, updater, install } = await boot();
  const closing = gate();
  worker.call.mockReturnValueOnce(closing.promise);
  first.close();
  await nextTurn();
  app.emit("activate");
  if (reason === "install") await install();
  else app.emit(reason, cancelableEvent());
  app.emit("second-instance");
  closing.release();
  await nextTurn();
  app.emit("activate");
  await nextTurn();
  expect(windows).toHaveLength(1);
  expect(handlers.size).toBe(0);
  if (reason !== "will-quit") {
    if (reason === "before-quit") expect(app.quit).toHaveBeenCalledOnce();
    const retry = cancelableEvent();
    app.emit("before-quit", retry);
    expect(retry.defaultPrevented).toBe(false);
    app.emit("will-quit");
  }
  expect(updater.dispose).toHaveBeenCalledOnce();
  expect(godot.dispose).toHaveBeenCalledOnce();
  expect(worker.stop).toHaveBeenCalledOnce();
});

it.each(["PRESSMAKE_SMOKE_TEST", "PRESSMAKE_SMOKE_GPU_PROBE", "headless"])("never shows or reopens the hidden %s window", async (flag) => {
  const { app, first, windows } = await boot("darwin", flag);
  app.emit("activate");
  app.emit("second-instance");
  expect(first.visible).toBe(false);
  expect(first.focus).not.toHaveBeenCalled();
  first.destroy();
  app.emit("activate");
  app.emit("second-instance");
  await nextTurn();
  expect(windows).toHaveLength(1);
});

it.each(["win32", "linux"] as const)("still quits on window-all-closed on %s", async (platform) => {
  const { app, first, windows, worker } = await boot(platform);
  app.emit("second-instance");
  expect(first.focus).toHaveBeenCalledOnce();
  first.close();
  await nextTurn();
  expect(worker.call.mock.calls).toEqual([["closeProject"]]);
  expect(app.quit).toHaveBeenCalledOnce();
  app.emit("activate");
  app.emit("second-instance");
  await nextTurn();
  expect(windows).toHaveLength(1);
});
