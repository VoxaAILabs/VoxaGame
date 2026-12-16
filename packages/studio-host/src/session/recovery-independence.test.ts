import fs, { link, mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { workspaceRecoveryInventory } from "@pressmake/core";
import { initializeDraftWorkspace } from "./draft-publication.fixture.js";
import { recoverProjectConfig } from "./draft-config-mirror.js";

let dir: string, meta: string, live: string;
const read = (file: string) => readFile(file, "utf8");
const body = async (speed: number) => {
  const value = JSON.parse(await read(live));
  value.values.speed = speed;
  return JSON.stringify(value, null, 2) + "\n";
};
const identities = (files: string[]) => Promise.all(files.map(async f => {
  const st = await stat(f, { bigint: true });
  expect(st.nlink).toBe(1n);
  return [st.dev, st.ino] as const;
}));

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "recovery-names-"));
  meta = path.join(dir, ".pressmake");
  live = path.join(dir, "src/config.json");
  await initializeDraftWorkspace(dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(dir, { recursive: true, force: true });
});

const history = "creator-session/previous-configs/4096-1234567890000-old.json";
const conflict = "creator-session/mirror-conflict-abcdef/previous-config";
const complete = "creator-session/mirror-complete-abcdef/next-config";
const saved = "previous-workspaces/4096-1234567890000-old/src/config.json";
const work = "restore-AbCd12/work/src/config.json";
const backup = "restore-AbCd12/backup/src/config.json";

it.each([
  { label: "restore work and live without a session", names: [work], current: true },
  { label: "rollback backup and live", names: [backup], current: true },
  { label: "two external saves", names: [history, conflict], current: false },
  { label: "displaced conflict", names: [history, "creator-session/mirror-conflict-badcafe/displaced"], current: false },
  { label: "completed receipt and live", names: [complete], current: true },
  { label: "old CLI after mirror cleanup", names: [complete, saved], current: false },
  { label: "mixed historical names", names: [history, conflict, complete, work, backup, saved], current: false },
])("keeps every copy independent across two opens: $label", async ({ names, current }) => {
  const paths = names.map(name => path.join(meta, name));
  const old = await body(3);
  const first = paths[0]!;
  for (const file of paths) await mkdir(path.dirname(file), { recursive: true });
  await writeFile(first, old);
  if (current) { await rm(live); await link(first, live); }
  for (const file of paths.slice(1)) await link(first, file);
  const files = [live, ...paths];
  const initial = await Promise.all(files.map(read));
  const fd = await open(first, "r+");
  try {
    const original = await fd.stat({ bigint: true });
    await recoverProjectConfig(dir);
    const ids = await identities(files);
    await recoverProjectConfig(dir);
    expect(await identities(files)).toEqual(ids);
    expect(await Promise.all(files.map(read))).toEqual(initial);
    const index = ids.findIndex(([dev, id]) => dev === original.dev && id === original.ino);
    expect(index).toBeGreaterThan(0);
    const late = await body(16);
    await fd.truncate(0);
    await fd.writeFile(late);
    await fd.sync();
    initial[index] = late;
    expect(await Promise.all(files.map(read))).toEqual(initial);
    for (let i = 1; i < files.length; i++) {
      initial[i] = await body(7 + i);
      await writeFile(files[i]!, initial[i]!);
      expect(await Promise.all(files.map(read))).toEqual(initial);
    }
    const info = await workspaceRecoveryInventory(dir);
    for (const name of names) expect(info.records.some(row => name.startsWith(row.path.slice(".pressmake/".length)))).toBe(true);
  } finally { await fd.close(); }
});

it("recovers a non-config work file through a second interrupted split", async () => {
  const file = path.join(dir, "src/level.txt");
  const copy = path.join(meta, "restore-abc123/work/src/level.txt");
  await mkdir(path.dirname(copy), { recursive: true });
  await writeFile(file, "level 1");
  await link(file, copy);
  const realLink = fs.link;
  vi.spyOn(fs, "link").mockImplementation(async (a, b) => {
    await realLink(a, b);
    if (b === file) throw new Error("test boundary after installation");
  });
  syncBuiltinESMExports();
  await expect(recoverProjectConfig(dir)).rejects.toThrow("test boundary");
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await recoverProjectConfig(dir);
  const ids = await identities([file, copy]);
  await recoverProjectConfig(dir);
  expect(await identities([file, copy])).toEqual(ids);
  await writeFile(copy, "level 2");
  expect(await read(file)).toBe("level 1");
});
