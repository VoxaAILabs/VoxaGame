import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import { BlenderAssetJobOrderSchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { createStagedAssetProducer } from "./creation-job-ops.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

it.each(["cancel", "session", "edit"])("quarantines a late private asset after %s", async reason => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vx-late-asset-"));
  const workspace = path.join(root, "private");
  const canonicalWorkspaceDir = path.join(root, "project");
  const signal = new AbortController();
  const current = { activeAttemptId: "attempt", casVersion: 4, syncedCasVersion: 4, workerEpoch: 2, pendingSyncSourceRev: null };
  const ctx = { canonicalWorkspaceDir, projectSessionId: "session", project: { projectId: "project", engineId: "three-3d" },
    ledger: { getProjectSyncState: () => current } } as unknown as OpenProjectSession;
  const runBatch = vi.fn(async () => {
    if (reason === "cancel") signal.abort();
    else if (reason === "session") Object.assign(ctx, { projectSessionId: "new" });
    else current.casVersion++;
    return { records: [{ slotId: "item", status: "completed", artifactDigestHex: "a".repeat(64) }] };
  });
  const host = { getActiveProject: () => ctx, assertNotClosing: () => {},
    getAssetProductionJobManager: async () => ({ runBatch }) } as unknown as StudioHostOpsContext;
  try {
    await Promise.all([mkdir(workspace), mkdir(canonicalWorkspaceDir)]);
    await writeFile(path.join(workspace, "create.py"), "value = 2");
    await writeFile(path.join(workspace, "params.json"), "{}");
    const assets = createStagedAssetProducer({ host, ctx, workerEpoch: 2, expectedCasVersion: 4,
      attemptId: "attempt", ownsCandidate: () => true, signal: signal.signal });
    await expect(assets.produceAsset({ track: "blender-managed", jobId: "local", scriptPath: "create.py",
      inputs: { data: "params.json" }, params: { size: 2 }, order: BlenderAssetJobOrderSchema.parse({
        jobId: "local", slotId: "item", originMode: "strict-original", seed: 1, mode: "sandboxed-script",
        scriptSourceSha256: sha256Hex("value = 2"),
      }) }, workspace)).rejects.toThrow(/abort|isolated attempt|CAS/i);
    expect(runBatch).toHaveBeenCalledOnce();
    expect(runBatch).toHaveBeenCalledWith([expect.objectContaining({
      scriptSource: "value = 2", inputData: new Map([["data", Buffer.from("{}")]]),
      order: expect.objectContaining({ recipeParams: { size: 2 }, inputAssetHashes: { data: sha256Hex("{}") } }),
    })], expect.objectContaining({ adoptOnComplete: false }));
    expect(assets.staged.size).toBe(0);
    expect(await readdir(canonicalWorkspaceDir)).toEqual([]);
    expect((await readdir(workspace)).sort()).toEqual(["create.py", "params.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});
