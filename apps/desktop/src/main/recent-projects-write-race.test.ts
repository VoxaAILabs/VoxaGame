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
    vi.spyOn(fs, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]) === file && !recording && replaced < count) {
        recording = true;
        try {
          await store.record(recent);
          replaced++;
        } finally { recording = false; }
      }
      return handle;
    });
    syncBuiltinESMExports();
    await expect(invoke(recent.workspaceDir)).resolves.toMatchObject({ workspaceDir: recent.workspaceDir });
    expect(replaced).toBe(count);
    expect(workerCall).toHaveBeenCalledOnce();
  } finally {
    await Promise.allSettled(record.mock.results.map(r => r.value));
    ipc.dispose();
  }
});
