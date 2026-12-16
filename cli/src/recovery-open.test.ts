import { link, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { StudioHost } from "@pressmake/studio-host";
import { initLocalProject, openLocalProject, runCliCommand } from "./workspace.js";

it.each(["cli", "host"])("isolates legacy recovery copies on first %s open and keeps them independent", async first => {
  const root = await mkdtemp(path.join(os.tmpdir(), "recovery-open-"));
  const dir = path.join(root, "game");
  const fixture = new URL("../../packages/studio-host/dist/session/handoff-playtest.fixture.js", import.meta.url);
  const { makePassingPlaytest } = await import(fixture.href);
  const runner = makePassingPlaytest(new PlaywrightPlaytestRunner().suiteVersion);
  const play = vi.spyOn(PlaywrightPlaytestRunner.prototype, "run").mockImplementation(req => runner.run(req));
  const host = new StudioHost({ playtest: runner, prepareTelemetryDir: root, mediaJobsDbPath: path.join(root, "media.sqlite") });
  try {
    const { project } = await initLocalProject({ targetDir: dir, name: "Copies", skeletonId: "pixel-dash" });
    expect((await runCliCommand(["commit", dir])).exitCode).toBe(0);
    expect((await runCliCommand(["tune", dir, "runSpeed=290"])).exitCode).toBe(0);
    expect((await runCliCommand(["rollback", dir, "1"])).exitCode).toBe(0);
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
      const info = await host.getProjectRecoveryInfo({ projectId: project.projectId, projectSessionId: s.projectSessionId });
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
      expect(ctx.ledger.getProjectSyncState(project.projectId)).toMatchObject({
        previewRev: 1, casVersion: 3, syncedCasVersion: 3, pendingSyncSourceRev: null,
      });
      for (const [rev, speed] of [[1, 270], [2, 290]] as const) {
        const row = ctx.ledger.getRevision(project.projectId, rev)!;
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
    play.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
