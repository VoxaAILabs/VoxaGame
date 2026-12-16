import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, it } from "vitest";
import { redactSecrets } from "@pressmake/studio-host";
import { openLocalProject } from "./workspace.js";

const entry = fileURLToPath(new URL("../dist/index.js", import.meta.url));
const fixture = fileURLToPath(new URL("../test/recovery-playtest.mjs", import.meta.url));
let root: string, dir: string, file: string;

// The fixture arms its rename hook only after SQL commit. Windows displaces
// individual files via the no-replace helper instead of fs.rename. Inject the
// same independent save at that boundary, then run the real helper.
const beforeExclusiveMove = String.raw`
  import child from "node:child_process";
  import fs from "node:fs/promises";
  import { readFileSync, writeFileSync, renameSync } from "node:fs";
  import { syncBuiltinESMExports } from "node:module";
  import path from "node:path";
  const file = path.join(process.argv[3], "src/config.json");
  const { rename } = fs;
  const { spawnSync } = child;
  child.spawnSync = (command, args, options) => {
    const env = options?.env;
    if (fs.rename !== rename && env?.VOXA_MOVE_FROM === path.toNamespacedPath(file) &&
        path.basename(path.dirname(path.dirname(env.VOXA_MOVE_TO))) === "backup") {
      const config = JSON.parse(readFileSync(file, "utf8"));
      config.values.runSpeed = 390;
      writeFileSync(file + ".saving", JSON.stringify(config) + "\n", { flag: "wx" });
      renameSync(file + ".saving", file);
    }
    return spawnSync(command, args, options);
  };
  syncBuiltinESMExports();
`;

function cli(command: string, expectedStatus: 0 | 1, save: "sql" | "before-move" | "" = "", target = "1") {
  const args = command === "commit" || save ? ["--import", pathToFileURL(fixture).href] : [];
  if (save === "before-move" && process.platform === "win32") {
    args.push("--import", "data:text/javascript," + encodeURIComponent(beforeExclusiveMove));
  }
  args.push(entry, command, dir);
  if (command === "init") args.push("--skeleton", "pixel-dash");
  if (command === "rollback") args.push(target);
  const result = spawnSync(process.execPath, args, {
    encoding: "utf8", env: { ...process.env, PM_TEST_SAVE: save },
  });
  if (result.error) throw result.error;
  const diagnostic = redactSecrets(result.stderr, [root, process.cwd(), os.homedir(), pathToFileURL(process.cwd()).href,
    process.env.GH_TOKEN, process.env.GITHUB_TOKEN, process.env.CLOUDFLARE_API_TOKEN]);
  expect(result.signal, diagnostic).toBeNull();
  expect(result.status, diagnostic).toBe(expectedStatus);
  return result;
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), "pm-compiled-recovery-")));
  dir = path.join(root, "game");
  file = path.join(dir, "src/config.json");
  cli("init", 0);
  cli("commit", 0);
  const config = JSON.parse(await readFile(file, "utf8"));
  config.values.runSpeed = 290;
  await writeFile(file, JSON.stringify(config) + "\n");
});

afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it.each(["commit", "rollback"])("refuses stale input after pending %s and bundles the explicitly recovered bytes", async kind => {
  if (kind === "rollback") cli("commit", 0);
  const pending = cli(kind, 1, "sql");
  expect(pending.stderr).toContain("sync pending");
  const saved = await readFile(file, "utf8");
  expect(JSON.parse(saved).values.runSpeed).toBe(350);
  const retry = cli("commit", 1);
  expect(retry.stderr).toMatch(/Commit rejected: workspace sync pending/);
  expect(await readFile(file, "utf8")).toBe(saved);
  const status = cli("status", 0);
  expect(status.stdout).toContain("History: 2 committed");
  const backup = status.stdout.match(/Displaced workspace files saved at ([^\n]+)/)?.[1];
  expect(backup).toBeTruthy();
  const bytes = await readFile(path.join(backup!, "src/config.json"), "utf8");
  expect(bytes).toBe(saved);
  await writeFile(file, bytes);
  cli("commit", 0);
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
  cli("commit", 1, "sql");
  const first = await readFile(file, "utf8");
  const conflict = cli("rollback", 1, "before-move");
  const dirs = Array.from(conflict.stderr.matchAll(/Displaced workspace files saved at ([^\n]+)/g), m => m[1]!);
  expect(new Set(dirs).size).toBe(2);
  const saved = await Promise.all(dirs.map(d => readFile(path.join(d, "src/config.json"), "utf8")));
  expect(saved).toContain(first);
  expect(saved.map(b => JSON.parse(b).values.runSpeed).sort()).toEqual([350, 390]);
  const rejected = cli("rollback", 1, "", "999");
  for (const result of [conflict, rejected, cli("status", 0)]) {
    for (const loc of [legacy, ...dirs.map(d => path.dirname(d))]) {
      expect(result.stdout + result.stderr).toContain("Restore files: " + loc);
    }
  }
  expect(await readFile(path.join(legacy, "work/old.txt"), "utf8")).toBe("legacy");
});

it("preserves a late save across a real uninstrumented rollback, another rollback and status", async () => {
  cli("commit", 0);
  const fd = await open(file, "r+");
  const external = Buffer.from((await readFile(file, "utf8")).replace('"runSpeed":290', '"runSpeed":350'));
  expect(JSON.parse(external.toString()).values.runSpeed).toBe(350);
  try {
    cli("rollback", 0);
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
    const status = cli("status", 0);
    expect(status.stdout).toContain(history);
    expect(status.stdout).not.toContain("History full (previous-workspaces)");
  }
  cli("rollback", 0, "", "2");
  const status = cli("status", 0);
  expect(status.stdout).toContain(history);
  expect(await readFile(note, "utf8")).toBe("keep for review");
  const names = (await readdir(history)).filter(name => name !== unfinished);
  const saved = await Promise.all(names.map(name => readFile(path.join(history, name, "src/config.json"))));
  expect(saved.filter(b => b.equals(external))).toHaveLength(1);
});
