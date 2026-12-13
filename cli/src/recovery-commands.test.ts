import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { openLocalProject } from "./workspace.js";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const fixture = fileURLToPath(new URL("../test/recovery-playtest.mjs", import.meta.url));
let root: string, dir: string, file: string;

function cli(command: string, save: "sql" | "before-move" | "" = "", target = "1") {
  const args = [...(command === "commit" || save ? ["--import", fixture] : []), entry, command, dir];
  if (command === "init") args.push("--skeleton", "pixel-dash");
  if (command === "rollback") args.push(target);
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8", env: { ...process.env, PM_TEST_SAVE: save },
  });
  if (result.error) throw result.error;
  expect(result.signal).toBeNull();
  return result;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pm-compiled-recovery-")));
  dir = path.join(root, "game");
  file = path.join(dir, "src/config.json");
  expect(cli("init").status).toBe(0);
  expect(cli("commit").status).toBe(0);
  const config = JSON.parse(await readFile(file, "utf8"));
  config.values.runSpeed = 290;
  await writeFile(file, JSON.stringify(config) + "\n");
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it.each(["commit", "rollback"])("refuses stale input after pending %s and bundles the explicitly recovered bytes", async kind => {
  if (kind === "rollback") expect(cli("commit").status).toBe(0);
  const pending = cli(kind, "sql");
  expect(pending.status).toBe(1);
  expect(pending.stderr).toContain("sync pending");
  const saved = await readFile(file, "utf8");
  expect(JSON.parse(saved).values.runSpeed).toBe(350);
  const retry = cli("commit");
  expect(retry.status).toBe(1);
  expect(retry.stderr).toMatch(/Commit rejected: workspace sync pending/);
  expect(await readFile(file, "utf8")).toBe(saved);
  const status = cli("status");
  expect(status.status).toBe(0);
  expect(status.stdout).toContain("History: 2 committed");
  const backup = status.stdout.match(/Displaced workspace files saved at ([^\n]+)/)?.[1];
  expect(backup).toBeTruthy();
  const bytes = await readFile(path.join(backup!, "src/config.json"), "utf8");
  expect(bytes).toBe(saved);
  await writeFile(file, bytes);
  expect(cli("commit").status).toBe(0);
  const ctx = await openLocalProject(dir, { recoverOnOpen: false });
  try {
    const rev = ctx.ledger.getRevision(ctx.project.projectId, 3)!;
    expect(await ctx.store.readSourceFile(rev.sourceRev, "src/config.json")).toBe(saved);
    const bundle = await readFile(path.join(ctx.store.artifactsDir, rev.artifactDigestHex, "files/assets/main.js"), "utf8");
    expect(bundle).toMatch(/values:\{runSpeed:350,/);
  } finally { ctx.ledger.close(); }
});

it("lists both new backups and a legacy restore after a second conflict and on a rejected retry", async () => {
  const legacy = path.join(dir, ".pressmake/restore-abc123");
  await mkdir(path.join(legacy, "work"), { recursive: true });
  await writeFile(path.join(legacy, "work/old.txt"), "legacy");
  expect(cli("commit", "sql").status).toBe(1);
  const first = await readFile(file, "utf8");
  const conflict = cli("rollback", "before-move");
  expect(conflict.status).toBe(1);
  const dirs = Array.from(conflict.stderr.matchAll(/Displaced workspace files saved at ([^\n]+)/g), m => m[1]!);
  expect(new Set(dirs).size).toBe(2);
  const saved = await Promise.all(dirs.map(d => readFile(path.join(d, "src/config.json"), "utf8")));
  expect(saved).toContain(first);
  expect(saved.map(b => JSON.parse(b).values.runSpeed).sort()).toEqual([350, 390]);
  const rejected = cli("rollback", "", "999");
  expect(rejected.status).toBe(1);
  for (const result of [conflict, rejected, cli("status")]) {
    for (const loc of [legacy, ...dirs.map(d => path.dirname(d))]) {
      expect(result.stdout + result.stderr).toContain("Restore files: " + loc);
    }
  }
  expect(await readFile(path.join(legacy, "work/old.txt"), "utf8")).toBe("legacy");
});

it("preserves a late save across a real uninstrumented rollback, another rollback and status", async () => {
  expect(cli("commit").status).toBe(0);
  const fd = await open(file, "r+");
  const external = Buffer.from((await readFile(file, "utf8")).replace('"runSpeed":290', '"runSpeed":350'));
  expect(JSON.parse(external.toString()).values.runSpeed).toBe(350);
  try {
    expect(cli("rollback").status).toBe(0);
    await fd.truncate(0);
    await fd.writeFile(external);
    await fd.sync();
  } finally { await fd.close(); }
  const history = path.join(dir, ".pressmake/previous-workspaces");
  const unfinished = "1073741824-1234567890000-00000000-0000-4000-8000-000000000000-restore-abc123-0-0";
  const note = path.join(history, unfinished, "note.txt");
  await mkdir(path.dirname(note));
  await writeFile(note, "keep for review");
  for (let i = 0; i < 2; i++) {
    const status = cli("status");
    expect(status.status).toBe(0);
    expect(status.stdout).toContain(history);
    expect(status.stdout).not.toContain("History full (previous-workspaces)");
  }
  expect(cli("rollback", "", "2").status).toBe(0);
  const status = cli("status");
  expect(status.status).toBe(0);
  expect(status.stdout).toContain(history);
  expect(await readFile(note, "utf8")).toBe("keep for review");
  const names = (await readdir(history)).filter(name => name !== unfinished);
  const saved = await Promise.all(names.map(name => readFile(path.join(history, name, "src/config.json"))));
  expect(saved.filter(b => b.equals(external))).toHaveLength(1);
});
