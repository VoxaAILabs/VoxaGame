import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import { initLocalProject, openLocalProject, runCliCommand } from "./workspace.js";

// Allow for four real builds and repeated on-disk ledger opens on Windows CI.
it("checks final admission inside the SQL boundary and keeps status inert after rejection", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "history-admission-"));
  const dir = path.join(root, "game");
  const file = path.join(dir, "src/config.json");
  const history = path.join(dir, ".pressmake/previous-workspaces");
  const marker = path.join(history, "1073741824-reviewed");
  const fixture = new URL("../../packages/studio-host/dist/session/handoff-playtest.fixture.js", import.meta.url);
  const { makePassingPlaytest } = await import(fixture.href);
  const runner = makePassingPlaytest(new PlaywrightPlaytestRunner().suiteVersion);
  const play = vi.spyOn(PlaywrightPlaytestRunner.prototype, "run").mockImplementation(req => runner.run(req));
  const state = async () => {
    const ctx = await openLocalProject(dir, { recoverOnOpen: false });
    try {
      const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
      return {
        rev: sync.previewRev, cas: sync.casVersion, synced: sync.syncedCasVersion,
        pending: sync.pendingSyncSourceRev, active: sync.activeAttemptId,
        count: ctx.ledger.listRevisions(ctx.project.projectId).length,
        text: await readFile(file, "utf8"), ino: (await stat(file, { bigint: true })).ino,
      };
    } finally { ctx.ledger.close(); }
  };
  try {
    await initLocalProject({ targetDir: dir, name: "Admission", skeletonId: "pixel-dash" });
    expect((await runCliCommand(["commit", dir])).exitCode).toBe(0);
    expect((await runCliCommand(["tune", dir, "runSpeed=290"])).exitCode).toBe(0);
    const prior = await state();
    expect(prior).toMatchObject({ rev: 2, cas: 2, synced: 2, pending: null, active: null });
    const admit = LocalCasStore.prototype.admitWorkspaceHistory;
    // Simulate another completed reservation after advisory preflight.
    const late = vi.spyOn(LocalCasStore.prototype, "admitWorkspaceHistory").mockImplementationOnce(
      async function(this: LocalCasStore, ...args) {
        await mkdir(marker);
        return admit.apply(this, args);
      },
    );
    const rejected = await runCliCommand(["rollback", dir, "1"]);
    expect(late).toHaveBeenCalledOnce();
    expect(rejected.exitCode).toBe(1);
    expect(rejected.stderr).toMatch(/storage is full/);
    expect(await state()).toEqual(prior);
    play.mockClear();
    for (const args of [["rollback", dir, "1"], ["tune", dir, "runSpeed=310"]]) {
      const result = await runCliCommand(args);
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/storage is full/);
      const status = await runCliCommand(["status", dir]);
      expect(status.stdout).toMatch(/Workspace sync: complete/);
      expect(status.stdout).toContain("History full (previous-workspaces)");
      expect(await state()).toEqual(prior);
    }
    expect(play).not.toHaveBeenCalled();
    const names = await readdir(history);
    // A same-source commit creates a distinct revision. Rollback to the
    // current revision itself is intentionally invalid at the protocol layer.
    expect((await runCliCommand(["commit", dir])).exitCode).toBe(0);
    const repeat = await runCliCommand(["rollback", dir, "2"]);
    expect(repeat.exitCode, repeat.stderr).toBe(0);
    expect(await readdir(history)).toEqual(names);
    expect((await stat(file, { bigint: true })).ino).toBe(prior.ino);
    play.mockClear();
    const edited = JSON.parse(prior.text);
    edited.values.runSpeed = 310;
    await writeFile(file, JSON.stringify(edited, null, 2) + "\n");
    const manual = await state();
    expect((await runCliCommand(["commit", dir])).stderr).toMatch(/storage is full/);
    expect(await state()).toEqual(manual);
    expect(play).not.toHaveBeenCalled();
    await rm(marker, { recursive: true });
    expect((await runCliCommand(["commit", dir])).exitCode).toBe(0);
    expect(JSON.parse((await state()).text).values.runSpeed).toBe(310);
  } finally {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  }
}, process.platform === "win32" ? 60_000 : undefined);
