import { cp, link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeAll, expect, it, vi } from "vitest";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { StudioHost } from "@pressmake/studio-host";
import { initLocalProject, openLocalProject, runCliCommand } from "./workspace.js";

async function passingRunner() {
  const fixture = new URL("../../packages/studio-host/dist/session/handoff-playtest.fixture.js", import.meta.url);
  const { makePassingPlaytest } = await import(fixture.href);
  return makePassingPlaytest(new PlaywrightPlaytestRunner().suiteVersion);
}

// Build the same two real revisions once, close all SQLite handles, then copy
// the clean project *before* constructing the distinct legacy hard links.
let seed: string;
let projectId: string;
beforeAll(async () => {
  const runner = await passingRunner();
  seed = await mkdtemp(path.join(os.tmpdir(), "recovery-seed-"));
  const play = vi.spyOn(PlaywrightPlaytestRunner.prototype, "run").mockImplementation(req => runner.run(req));
  try {
    const { project } = await initLocalProject({ targetDir: seed, name: "Copies", skeletonId: "pixel-dash" });
    projectId = project.projectId;
    for (const args of [["commit", seed], ["tune", seed, "runSpeed=290"]]) {
      const result = await runCliCommand(args);
      expect(result.exitCode, result.stderr).toBe(0);
    }
  } catch (error) {
    await rm(seed, { recursive: true, force: true });
    throw error;
  } finally {
    play.mockRestore();
  }
  return () => rm(seed, { recursive: true, force: true });
});

it.each(["cli", "host"])("isolates legacy recovery copies on first %s open and keeps them independent", async first => {
  const root = await mkdtemp(path.join(os.tmpdir(), "recovery-open-"));
  const dir = path.join(root, "game");
  const host = new StudioHost({ playtest: await passingRunner(), prepareTelemetryDir: root, mediaJobsDbPath: path.join(root, "media.sqlite") });
  try {
    await cp(seed, dir, { recursive: true, force: false, errorOnExist: true });
    const rollback = await runCliCommand(["rollback", dir, "1"]);
    expect(rollback.exitCode, rollback.stderr).toBe(0);
    const live = path.join(dir, "src/config.json");
    const original = await readFile(live, "utf8");
    const files = [live, ...[
      "restore-abc123/work/src/config.json",
      "creator-session/mirror-conflict-e123/previous-config",
      "creator-session/previous-configs/4096-1234567890000-old.json",
      "creator-session/mirror-complete-b456/next-config",
      "previous-workspaces/4096-1234567890000-old/src/config.json",
    ].map(name => path.join(dir, ".pressmake", name))];
    for (const file of files.slice(1)) await mkdir(path.dirname(file), { recursive: true });
    await link(live, files[1]!);
    const contents = [original, original];
    for (const i of [2, 4]) {
      const c = JSON.parse(original);
      c.values.runSpeed = 300 + i * 10;
      const bytes = JSON.stringify(c);
      contents.push(bytes, bytes);
      await writeFile(files[i]!, bytes, { flag: "wx" });
      await link(files[i]!, files[i + 1]!);
    }
    async function cliOpen() {
      const result = await runCliCommand(["status", dir]);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain("Workspace sync: complete");
      for (const name of ["restore-abc123", "mirror-conflict-e123", "mirror-complete-b456"]) expect(result.stdout).toContain(name);
    }
    async function hostOpen() {
      const s = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
      expect(s.pointers).toMatchObject({ previewRev: 1, casVersion: 3 });
      const info = await host.getProjectRecoveryInfo({ projectId, projectSessionId: s.projectSessionId });
      for (const name of ["restore-abc123", "mirror-conflict-e123", "mirror-complete-b456"]) {
        expect(info.records.some(x => x.path.endsWith(name) && x.files > 0 && !x.incomplete)).toBe(true);
      }
      await host.closeProject();
    }
    const order = first === "cli" ? [cliOpen, hostOpen] : [hostOpen, cliOpen];
    let prior: string[] | undefined;
    for (const reopen of [...order, ...order]) {
      await reopen();
      const ids = await Promise.all(files.map(async (file, index) => {
        const st = await stat(file, { bigint: true });
        expect(st.nlink).toBe(1n);
        expect(await readFile(file, "utf8")).toBe(contents[index]);
        return `${st.dev}:${st.ino}`;
      }));
      expect(new Set(ids).size).toBe(files.length);
      if (prior) expect(ids).toEqual(prior);
      prior = ids;
    }
    for (let i = 1; i < files.length; i++) {
      contents[i] = contents[i]! + " ".repeat(i);
      await writeFile(files[i]!, contents[i]!);
      expect(await Promise.all(files.map(f => readFile(f, "utf8")))).toEqual(contents);
    }
    const ctx = await openLocalProject(dir);
    try {
      expect(ctx.ledger.getProjectSyncState(projectId)).toMatchObject({
        previewRev: 1, casVersion: 3, syncedCasVersion: 3, pendingSyncSourceRev: null,
      });
      for (const [rev, speed] of [[1, 270], [2, 290]] as const) {
        const row = ctx.ledger.getRevision(projectId, rev)!;
        await ctx.store.verifySealedSource(row.sourceRev);
        const source = await ctx.store.readSourceFile(row.sourceRev, "src/config.json");
        if (source === null) throw new Error("Sealed config missing at revision " + rev);
        expect(JSON.parse(source).values.runSpeed).toBe(speed);
        const js = await readFile(path.join(ctx.store.artifactsDir, row.artifactDigestHex, "files/assets/main.js"), "utf8");
        expect(js).toContain("values:{runSpeed:" + speed + ",");
      }
    } finally { ctx.ledger.close(); }
  } finally {
    await host.closeProject();
    await rm(root, { recursive: true, force: true });
  }
});

it("rejects malformed revision arguments before touching files, CAS or history", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "revision-args-"));
  const dir = path.join(root, "123");
  const file = path.join(dir, "src/config.json");
  async function readState() {
    const ctx = await openLocalProject(dir, { recoverOnOpen: false });
    try {
      return {
        pointers: ctx.ledger.getProject(projectId)!.pointers,
        sync: ctx.ledger.getProjectSyncState(projectId),
        revisions: ctx.ledger.listRevisions(projectId),
        bytes: await readFile(file, "utf8"),
        ino: (await stat(file, { bigint: true })).ino,
      };
    } finally { ctx.ledger.close(); }
  }
  try {
    await cp(seed, dir, { recursive: true, force: false, errorOnExist: true });
    const before = await readState();
    expect(before.sync).toMatchObject({ previewRev: 2, casVersion: 2, syncedCasVersion: 2 });
    for (const rev of ["1junk", "1.5", "1e3", "0x1", "-1", "+1", "0", "9007199254740993"]) {
      const rollback = await runCliCommand(["rollback", dir, rev]);
      expect(rollback.exitCode, rev).toBe(1);
      expect(rollback.stderr).toMatch(/rollback|revision/i);
      const publish = await runCliCommand(["publish", dir, rev, "--local"]);
      expect(publish.exitCode, rev).toBe(1);
      expect(publish.stderr).toMatch(/Invalid revision/);
      if (rev !== "0") {
        const bind = await runCliCommand(["bind-fighting-ui", dir, "--fighters", "a,b",
          "--defender-hud", "hud", "--defender-hp", "hp", "--expected-revision", rev]);
        expect(bind.exitCode, rev).toBe(1);
        expect(bind.stderr).toMatch(/Invalid --expected-revision/);
      }
    }
    expect((await runCliCommand(["rollback", dir, "1", "2"])).exitCode).toBe(1);
    expect((await runCliCommand(["publish", dir, "1", "2", "--local"])).exitCode).toBe(1);
    expect(await readState()).toEqual(before);
  } finally { await rm(root, { recursive: true, force: true }); }
});
