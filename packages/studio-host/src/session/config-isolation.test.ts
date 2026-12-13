import fs, { mkdir, mkdtemp, open, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { editSpeed, initializeDraftWorkspace, openDraft } from "./draft-publication.fixture.js";
import { recoverProjectConfig } from "./draft-config-mirror.js";

const { link, rename } = fs;
const remove = fs.rm;
let dir: string, live: string, history: string, session: string, pending: string, old: string;
const read = (file: string) => readFile(file, "utf8");
const text = (value: number) => {
  const config = JSON.parse(old);
  config.values.speed = value;
  return JSON.stringify(config, null, 2) + "\n";
};
async function unique(files: string[]) {
  const ids = await Promise.all(files.map(async file => {
    const st = await stat(file, { bigint: true });
    expect(st.nlink).toBe(1n);
    return `${st.dev}:${st.ino}`;
  }));
  expect(new Set(ids).size).toBe(files.length);
  return ids;
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "config-isolate-"));
  await initializeDraftWorkspace(dir);
  const s = await openDraft(dir, true);
  expect((await editSpeed(s, 3)).result.status).toBe("accepted");
  live = path.join(dir, "src/config.json");
  session = s.getSessionDir();
  history = path.join(session, "previous-configs");
  pending = path.join(session, "mirror-pending");
  old = await read(live);
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(dir, { recursive: true, force: true });
});

it.each(["before-link", "after-link", "external"])("separates old aliases across a second interruption: %s", async phase => {
  const a = path.join(history, "4096-prior-a.json");
  const b = path.join(history, "4096-prior-b.json");
  await link(live, a);
  await link(live, b);
  const editor = await open(live, "r+");
  const original = (await editor.stat()).ino;
  try {
    vi.spyOn(fs, "link").mockImplementation(async (src, dest) => {
      if (dest !== live) return link(src, dest);
      if (phase === "external") await writeFile(live, text(13), { flag: "wx" });
      if (phase === "after-link") await link(src, dest);
      throw new Error("Stop while splitting");
    });
    syncBuiltinESMExports();
    await expect(recoverProjectConfig(dir)).rejects.toThrow("Stop while splitting");
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    await recoverProjectConfig(dir);
    const ids = await unique([live, a, b]);
    await recoverProjectConfig(dir);
    expect(await unique([live, a, b])).toEqual(ids);
    const files = [a, b];
    const target = (await stat(a)).ino === original ? a : b;
    expect((await stat(target)).ino).toBe(original);
    await editor.truncate(0);
    await editor.writeFile(text(16));
    await editor.sync();
    await editor.close();
    expect(await read(target)).toBe(text(16));
    expect(await read(files.find(file => file !== target)!)).toBe(old);
    expect(await read(live)).toBe(phase === "external" ? text(13) : old);
  } finally { await editor.close(); }
});

it.each(["missing", "linked", "raced"])("recovers a legacy intent without exposing its inode: %s", async phase => {
  await mkdir(pending);
  const displaced = path.join(pending, "previous-config");
  await writeFile(path.join(pending, "intent.json"), JSON.stringify({ generation: "legacy", hadJournal: true }));
  await writeFile(path.join(pending, "next-config"), text(7));
  await rename(live, displaced);
  if (phase === "linked") await link(displaced, live);
  if (phase === "raced") {
    vi.spyOn(fs, "link").mockImplementation(async (src, dest) => {
      if (dest === live) await writeFile(live, text(13), { flag: "wx" });
      return link(src, dest);
    });
    syncBuiltinESMExports();
    await expect(recoverProjectConfig(dir)).rejects.toThrow(/External config preserved/);
  } else await recoverProjectConfig(dir);
  const record = (await readdir(session)).find(name => name.startsWith("mirror-conflict-"));
  const saved = path.join(session, record!, "previous-config");
  const ids = await unique([saved, live]);
  await recoverProjectConfig(dir);
  expect(await unique([saved, live])).toEqual(ids);
  await writeFile(saved, text(19));
  expect(await read(live)).toBe(phase === "raced" ? text(13) : old);
});

it.each(["previous-workspaces/4096-older", "restore-abc123/backup"])(
  "separates a legacy config already moved to %s by an older publisher", async relative => {
    const saved = path.join(history, "4096-older.json");
    const backup = path.join(dir, ".pressmake", relative, "src/config.json");
    await mkdir(path.dirname(backup), { recursive: true });
    const editor = await open(live, "r+");
    try {
      await link(live, saved);
      await rename(live, backup);
      await writeFile(live, old, { flag: "wx" });
      await recoverProjectConfig(dir);
      const ids = await unique([live, saved, backup]);
      await recoverProjectConfig(dir);
      expect(await unique([live, saved, backup])).toEqual(ids);
      await editor.truncate(0);
      await editor.writeFile(text(7));
      await editor.sync();
      await editor.close();
      expect(await read(backup)).toBe(text(7));
      expect(await read(saved)).toBe(old);
      await writeFile(saved, text(13));
      expect(await read(backup)).toBe(text(7));
      expect(await read(live)).toBe(old);
    } finally { await editor.close(); }
  },
);

it("reuses a persisted admission when the old descriptor grows and capacity changes", async () => {
  const s = await openDraft(dir, true);
  await writeFile(path.join(history, "134209536-fixture"), "");
  const fd = await open(live, "r+");
  const ino = (await fd.stat()).ino;
  const body = text(13).padEnd(4097, " ");
  try {
    vi.spyOn(fs, "link").mockImplementation(async (src, dest) => {
      if (path.basename(String(src)) === "previous-config") throw new Error("Interrupt retirement");
      return link(src, dest);
    });
    syncBuiltinESMExports();
    expect((await editSpeed(s, 7)).result.status).toBe("accepted");
    await fd.truncate(0);
    await fd.writeFile(body);
    await fd.sync();
  } finally {
    await fd.close();
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
  const intent = JSON.parse(await read(path.join(pending, "intent.json")));
  expect(intent).toMatchObject({ phase: "installed", reservation: { charge: 4096 } });
  await writeFile(path.join(history, "4096-added"), "");
  const saved = path.join(history, intent.reservation.name);
  for (let i = 0; i < 2; i++) {
    const cold = await openDraft(dir, true);
    expect(cold.getSnapshot().documentView.values.speed).toBe(7);
    const inventory = await cold.getRecoveryInfo();
    expect(inventory.capacity.find(row => row.kind === "config")).toMatchObject({
      count: 4, nearLimit: true, full: true, remainingBytes: 0,
    });
    expect(inventory.records.find(row => row.path.endsWith(intent.reservation.name))).toMatchObject({
      admittedBytes: 4096, logicalBytes: 4097, files: 1, incomplete: false,
    });
    expect(await read(saved)).toBe(body);
    expect((await stat(saved)).ino).toBe(ino);
    expect(await readdir(history)).toHaveLength(4);
    await unique([saved, live]);
  }
});

it.each(["before-retire", "after-retire", "upgrade"])("never exposes a completed installation link: %s", async phase => {
  const sessionHandle = await openDraft(dir, true);
  let interrupted = false;
  if (phase === "upgrade") {
    const completed = path.join(session, "mirror-complete-abcdef");
    await mkdir(completed);
    await link(live, path.join(completed, "next-config"));
    await writeFile(path.join(completed, "restore-config"), "independent");
  } else {
    vi.spyOn(fs, "rm").mockImplementation(async (name, options) => {
      if (phase === "after-retire" && path.basename(String(name)).startsWith("mirror-complete-")) {
        interrupted = true;
        throw new Error("Deferred directory cleanup");
      }
      await remove(name, options);
      if (phase === "before-retire" && String(name).startsWith(path.join(pending, "next-config.release-"))) {
        interrupted = true;
        throw new Error("Interrupted after releasing the installation link");
      }
    });
    syncBuiltinESMExports();
    expect((await editSpeed(sessionHandle, 7)).result.status).toBe("accepted");
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    expect(interrupted).toBe(true);
  }
  for (let i = 0; i < 2; i++) {
    const cold = await openDraft(dir, true);
    expect(cold.getSnapshot().documentView.values.speed).toBe(phase === "upgrade" ? 3 : 7);
    expect((await stat(live)).nlink).toBe(1);
    const entries = (await readdir(history)).map(name => path.join(history, name));
    await unique([live, ...entries]);
    if (phase === "upgrade") {
      expect(await read(path.join(session, "mirror-complete-abcdef/restore-config"))).toBe("independent");
    }
  }
});
