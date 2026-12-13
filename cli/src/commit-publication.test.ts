import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { PlaywrightPlaytestRunner } from "@pressmake/playtest";
import type { PlaytestExecutor } from "@pressmake/core";
import { initLocalProject, openLocalProject, runCliCommand } from "./workspace.js";

it("commits captured manual edits and preserves newer live edits during commit and rollback", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-cli-publication-"));
  const dir = path.join(root, "project");
  const fixture = new URL("../../packages/studio-host/dist/session/handoff-playtest.fixture.js", import.meta.url);
  const { makePassingPlaytest } = await import(fixture.href) as { makePassingPlaytest(version: string): PlaytestExecutor };
  const offline = makePassingPlaytest(new PlaywrightPlaytestRunner().suiteVersion);
  const marker = path.join(dir, "src", "manual.ts");
  let editDuringBuild = false;
  const run = vi.spyOn(PlaywrightPlaytestRunner.prototype, "run").mockImplementation(async (input) => {
    if (editDuringBuild) await writeFile(marker, "export const manual = 3;\n");
    return offline.run(input);
  });
  try {
    await initLocalProject({ targetDir: dir, name: "CLI publication", skeletonId: "pixel-dash" });
    await writeFile(marker, "export const manual = 1;\n");
    const commit = () => runCliCommand(["commit", dir, "--message", "Capture manual input"]);
    const first = await commit();
    expect(first.exitCode, first.stderr).toBe(0);
    await writeFile(marker, "export const manual = 2;\n");
    editDuringBuild = true;
    const conflict = await commit();
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr).toContain("changed");
    const rollback = await runCliCommand(["rollback", dir, "1"]);
    expect(rollback.exitCode).toBe(1);
    expect(await readFile(marker, "utf8")).toContain("manual = 3");
    const ctx = await openLocalProject(dir);
    try {
      expect(ctx.ledger.getProjectSyncState(ctx.project.projectId)).toMatchObject({ casVersion: 1, previewRev: 1 });
      const revision = ctx.ledger.getRevision(ctx.project.projectId, 1)!;
      expect(await ctx.store.readSourceFile(revision.sourceRev, "src/manual.ts")).toContain("manual = 1");
    } finally { ctx.ledger.close(); }
  } finally {
    run.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
