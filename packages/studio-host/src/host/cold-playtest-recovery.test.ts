import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { LocalCasStore } from "@pressmake/core";
import { StudioHost } from "../host.js";

it("reopens a killed StudioHost, projects its interrupted prompt and retains the candidate through host GC", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-killed-host-"));
  const projectDir = path.join(root, "project");
  const host = new StudioHost({ prepareTelemetryDir: path.join(root, "reader"), mediaJobsDbPath: path.join(root, "reader/media.sqlite"),
    playtest: { suiteVersion: "1.0.0", async run() { throw new Error("Unexpected playtest on reopen"); } } });
  try {
    const child = fileURLToPath(new URL("../../test/interrupt-host-playtest.mjs", import.meta.url));
    const proc = spawnSync(process.execPath, [child, root], { encoding: "utf8" });
    expect(process.platform === "win32" ? proc.status !== 0 : proc.signal === "SIGKILL", proc.stderr).toBe(true);
    expect(await readFile(path.join(root, "phase"), "utf8")).toBe("playtesting");
    const opened = await host.openProject({ projectDir, autoBootstrapV1: false });
    const ids = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
    expect(opened.pointers).toMatchObject({ casVersion: 0, previewRev: null });
    const recovery = (await host.getChatHistory(ids)).interruptedTurn;
    expect(recovery).toMatchObject({ prompt: "Add a recovery marker", errorCode: "WORKER_EPOCH_FENCED",
      baseCasVersion: 0, baseRevision: 0, candidateSourceRev: expect.stringMatching(/^[0-9a-f]{64}$/) });
    await host.pruneProjectCache({ ...ids, minAgeMs: 0 });
    const store = new LocalCasStore(path.join(projectDir, ".pressmake/cas"));
    await store.verifySealedSource(recovery!.baseSourceRev!);
    await store.verifySealedSource(recovery!.candidateSourceRev!);
    expect(await store.readSourceFile(recovery!.candidateSourceRev!, "src/recovery-marker.ts")).toContain("marker = 1");
    expect((await host.getChatHistory(ids)).interruptedTurn).toEqual(recovery);
    expect((await host.getProjectState()).pointers.previewRev).toBeNull();
  } finally {
    await host.closeProject();
    await rm(root, { recursive: true, force: true });
  }
});
