import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import { createRestrictedWorkspaceOps } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import type { BlenderAssetExecutor } from "@pressmake/protocol";
import { executeUnifiedHostTool, type UnifiedHostToolCallbacks } from "./host-tools.js";

it("pins relative script and inputs to the private workspace and reports source lines and parameters", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "vx-local-asset-"));
  const script = "value = 1\nraise ValueError()";
  const executor: BlenderAssetExecutor = {
    async probeCapabilities() {
      return { available: true, gltfExporterAvailable: true, sandboxMode: "os-sandbox-verified",
        verificationStatus: "verified", sandboxVerification: { verifiedAtIso: new Date().toISOString(), platform: "local",
          engine: "container-runner", denyHomeRead: true, denyNetwork: true, denySubprocess: true, writeScopedToOutput: true },
        supportedRecipes: ["architectural-facade-block"], maxConcurrency: 1, defaultWallClockSec: 180 };
    },
    async runAssetJob(order) {
      return {
        receiptVersion: 1, jobKey: "local", jobId: order.jobId, slotId: order.slotId, seed: order.seed,
        mode: order.mode, originMode: order.originMode, platform: "local", optimizerVersion: "1",
        status: "failed", errorMessage: "make.py:2 invalid value", sandboxMode: "os-sandbox-verified",
        validation: { zeroExternalUris: true, zeroSymlinkEscapes: true, boundsFinite: true, dracoVerified: false,
          preservedNodeNames: [], animationClipsVerified: false, licenseProvenance: "local" },
        lodEntries: [], totalBytes: 0, wallTimeMs: 1, reusedFromCache: false, warnings: [], completedAtIso: new Date().toISOString(),
      };
    },
  };
  const produce = vi.fn<NonNullable<UnifiedHostToolCallbacks["produceStageAsset"]>>(async spec => {
    if (spec.track !== "blender-managed") throw new Error("Unexpected asset track");
    return { outputRelDir: "assets/out", blenderReceipt: await executor.runAssetJob(spec.order,
      { workspaceDir, outputRelDir: "assets/out" }) };
  });
  const run = (params: object) => executeUnifiedHostTool({ workspaceDir, mode: "execute",
    ops: createRestrictedWorkspaceOps(workspaceDir), callbacks: { blenderExecutor: executor, produceStageAsset: produce } },
    "pressmake_asset", { action: "run_blender_asset_job", slotId: "item", mode: "sandboxed-script", seed: 1, ...params });
  try {
    await writeFile(path.join(workspaceDir, "make.py"), script);
    await writeFile(path.join(workspaceDir, "data.bin"), "input");
    const result = await run({ scriptPath: "make.py", inputs: { data: "data.bin" }, params: { size: 1 } });
    expect(produce.mock.calls[0]?.[0], result.text).toMatchObject({ scriptPath: "make.py", inputs: { data: "data.bin" },
      order: { scriptSourceSha256: sha256Hex(script), inputAssetHashes: { data: sha256Hex("input") }, recipeParams: { size: 1 } } });
    expect(result.text).toContain("make.py:2");
    expect(result.details).toMatchObject({ adoptedParams: { size: 1 }, ignoredParams: [] });
    await run({ scriptSource: script });
    expect(produce.mock.calls[1]?.[0]).toMatchObject({ scriptSource: script });
    const rerun = await run({ mode: "parametric-library", recipeId: "architectural-facade-block", params: { width: 9, unknown: 1 } });
    expect(rerun.details, rerun.text).toMatchObject({ adoptedParams: { width: 9 }, ignoredParams: ["unknown"] });
    for (const invalid of [{ scriptPath: "../make.py" }, { scriptPath: "make.py", scriptSource: script },
      { scriptPath: "make.py", inputs: { data: "/tmp/foreign" } }]) expect((await run(invalid)).ok).toBe(false);
    expect(produce).toHaveBeenCalledTimes(3);
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});
