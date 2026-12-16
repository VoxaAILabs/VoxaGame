import fs, { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InMemorySecretStore } from "@pressmake/studio-host/main";
import { IPC_CHANNELS, WORKBENCH_ORIGIN } from "../shared/ipc-contract.js";
import { registerDesktopIpc } from "./ipc.js";
import { RecentProjectsStore } from "./recent-projects.js";

type Handler = (event: unknown, req: unknown) => Promise<unknown>;
const handlers = vi.hoisted(() => new Map<string, Handler>());
let root: string;
vi.mock("electron", () => ({
  app: { getPath: () => root }, dialog: {}, shell: {}, clipboard: {},
  ipcMain: {
    handle: (name: string, handler: Handler) => handlers.set(name, handler),
    removeHandler: (name: string) => handlers.delete(name),
  },
}));

beforeEach(async () => { root = await realpath(await mkdtemp(path.join(os.tmpdir(), "recent-race-"))); });
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(root, { recursive: true, force: true });
});

function entry(name: string) {
  return { projectId: name, workspaceDir: path.join(root, name), name, engineId: "phaser-2d",
    skeletonId: "blank", updatedAt: "2026-12-01T00:00:00Z" };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it("orders record and remove across window stores sharing one recent file", async () => {
  const file = path.join(root, "recent.json");
  const old = new RecentProjectsStore(file);
  const fresh = new RecentProjectsStore(file);
  await old.record(entry("removed"));
  const parked = gate();
  const resume = gate();
  const rename = fs.rename.bind(fs);
  vi.spyOn(fs, "rename").mockImplementationOnce(async (...args) => {
    parked.release();
    await resume.promise;
    return rename(...args);
  });
  syncBuiltinESMExports();
  const first = old.record(entry("first"));
  await parked.promise;
  const reads = vi.spyOn(fresh, "readEntries");
  const second = fresh.record(entry("second"));
  const removal = fresh.remove(entry("removed").workspaceDir);
  try {
    // Let the newer window proceed up to its file operation before releasing the old writer.
    await tick();
    expect(reads).not.toHaveBeenCalled();
  } finally {
    resume.release();
    await Promise.all([first, second, removal]);
  }
  expect((await fresh.readEntries()).map(item => item.name)).toEqual(["second", "first"]);
});

it("discards a verified but stale read if another window removes the grant before close returns", async () => {
  const file = path.join(root, "recent.json");
  const store = new RecentProjectsStore(file);
  const recent = entry("known");
  const remaining = entry("other");
  await store.record(remaining);
  await store.record(recent);
  const open = fs.open.bind(fs);
  let removed = false;
  vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    const handle = await open(...args);
    const close = handle.close.bind(handle);
    vi.spyOn(handle, "close").mockImplementationOnce(async () => {
      await close();
      await store.remove(recent.workspaceDir);
      removed = true;
    });
    return handle;
  });
  syncBuiltinESMExports();
  const result = await new RecentProjectsStore(file).readEntries();
  expect(removed).toBe(true);
  expect(result).toEqual([remaining]);
  expect(await store.readEntries()).toEqual([remaining]);
});

it.each([1, 3])("revalidates %i atomic replacements for external open and keeps sender, marker and file checks", async count => {
  const file = path.join(root, "recent.json");
  const store = new RecentProjectsStore(file);
  const recent = entry("known");
  const unknown = entry("unknown");
  for (const item of [recent, unknown]) {
    await mkdir(path.join(item.workspaceDir, ".pressmake"), { recursive: true });
    await writeFile(path.join(item.workspaceDir, ".pressmake/project.json"), JSON.stringify(item));
  }
  await store.record(recent);
  const sender = { mainFrame: { url: WORKBENCH_ORIGIN + "/index.html" } };
  const workerCall = vi.fn(async () => ({ workspaceDir: recent.workspaceDir, project: recent }));
  const ipc = registerDesktopIpc({ mainWindow: { webContents: sender, isDestroyed: () => false } as never,
    worker: { onEvent: () => () => {}, call: workerCall } as never, secretStore: new InMemorySecretStore(),
    managedProjectsRoot: path.join(root, "managed"), recentProjectsFilePath: file, isPackaged: false });
  const invoke = (dir: string, source = sender) => handlers.get(IPC_CHANNELS.openProject)!({ sender: source, senderFrame: source.mainFrame }, { projectDir: dir });
  const record = vi.spyOn(RecentProjectsStore.prototype, "record");
  try {
    await expect(invoke(unknown.workspaceDir)).rejects.toThrow(/not authorized/);
    await expect(invoke(recent.workspaceDir, { ...sender })).rejects.toThrow(/unauthorized WebContents/);
    const marker = path.join(recent.workspaceDir, ".pressmake/project.json");
    await writeFile(marker, JSON.stringify(unknown));
    await expect(invoke(recent.workspaceDir)).rejects.toThrow(/not authorized/);
    await writeFile(marker, JSON.stringify(recent));
    const raw = await readFile(file);
    await rm(file);
    await writeFile(path.join(root, "redirect.json"), raw);
    await symlink(path.join(root, "redirect.json"), file);
    await expect(invoke(recent.workspaceDir)).rejects.toThrow(/not authorized/);
    await rm(file);
    await writeFile(file, raw);
    const open = fs.open.bind(fs);
    let replaced = 0;
    let recording = false;
    let writerError: unknown;
    let markerReads = 0;
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      if (String(args[0]) === marker) markerReads++;
      if (String(args[0]) !== file || recording || replaced >= count) return open(...args);
      // The sandbox already captured the expected identity. Windows forbids
      // replacing an open destination, so inject before opening its handle.
      const held = process.platform === "win32" ? undefined : await open(...args);
      let handedOff = false;
      recording = true;
      try {
        await store.record(recent);
        replaced++;
        const handle = held ?? await open(...args);
        handedOff = true;
        return handle;
      } catch (error) {
        writerError = error;
        throw error;
      } finally {
        recording = false;
        if (!handedOff) await held?.close();
      }
    });
    syncBuiltinESMExports();
    const opened = await invoke(recent.workspaceDir).catch(error => {
      if (writerError) throw writerError;
      throw new Error(`Open failed after ${replaced} replacements and ${markerReads} marker reads`, { cause: error });
    });
    expect(opened).toMatchObject({ workspaceDir: recent.workspaceDir });
    expect(markerReads).toBe(1);
    expect(replaced).toBe(count);
    expect(workerCall).toHaveBeenCalledOnce();
  } finally {
    await Promise.allSettled(record.mock.results.map(r => r.value));
    ipc.dispose();
  }
});
