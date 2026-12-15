import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import { createRestrictedWorkspaceOps, encodePngRgba, generateProceduralGlbBuffer } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { CompiledEnvironmentAssetReceiptSchema, type BlenderAssetExecutor } from "@pressmake/protocol";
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
  const run = (params: object, staged = true) => executeUnifiedHostTool({ workspaceDir, mode: "execute",
    ops: createRestrictedWorkspaceOps(workspaceDir), callbacks: { blenderExecutor: executor, ...(staged ? { produceStageAsset: produce } : {}) } },
    "pressmake_asset", { action: "run_blender_asset_job", slotId: "item", mode: "sandboxed-script", seed: 1, ...params });
  try {
    await writeFile(path.join(workspaceDir, "make.py"), script);
    await writeFile(path.join(workspaceDir, "data.bin"), "input");
    const result = await run({ scriptPath: "make.py", inputs: { data: "data.bin" }, params: { size: 1 },
      inputAssetHashes: { data: sha256Hex("input") }, outputDir: "models/props", lodTargets: { lod0MaxTris: 8000 } });
    expect(result.details).toMatchObject({ outputDir: "assets/out", outputDirNotice: expect.stringContaining("Ignored outputDir") });
    expect(produce.mock.calls[0]?.[0].order).toMatchObject({
      lodTargets: { lod0MaxTris: 8000, lod1MaxTris: 8000, lod2MaxTris: 8000 },
    });
    expect(produce.mock.calls[0]?.[0]).not.toHaveProperty("outputDir");
    expect(produce.mock.calls[0]?.[0], result.text).toMatchObject({ scriptPath: "make.py", inputs: { data: "data.bin" },
      order: { scriptSourceSha256: sha256Hex(script), inputAssetHashes: { data: sha256Hex("input") }, recipeParams: { size: 1 } } });
    expect(result.text).toContain("make.py:2");
    expect(result.details).toMatchObject({ adoptedParams: { size: 1 }, ignoredParams: [] });
    await run({ scriptSource: script });
    expect(produce.mock.calls[1]?.[0]).toMatchObject({ scriptSource: script });
    const rerun = await run({ mode: "parametric-library", recipeId: "architectural-facade-block", params: { width: 9, unknown: 1 } });
    expect(rerun.details, rerun.text).toMatchObject({ adoptedParams: { width: 9 }, ignoredParams: ["unknown"] });
    const inputs = { data: "data.bin" };
    for (const invalid of [{ scriptPath: "../make.py" }, { scriptPath: "make.py", scriptSource: script },
      { scriptSource: script, inputs, inputAssetHashes: { "data.bin": sha256Hex("input") } },
      { scriptSource: script, inputs, inputAssetHashes: { data: sha256Hex("other") } },
      { scriptSource: script, lodTargets: { lod0MaxTris: 8000, lod1MaxTris: 20000 } },
      { scriptPath: "make.py", inputs: { data: "/tmp/foreign" } }]) expect((await run(invalid)).ok).toBe(false);
    expect(produce).toHaveBeenCalledTimes(3);
    const direct = vi.spyOn(executor, "runAssetJob");
    await run({ scriptSource: script, outputDir: "./assets/props" }, false);
    expect(direct.mock.calls[0]?.[1].outputRelDir).toBe("assets/props");
    await mkdir(path.join(workspaceDir, "assets"));
    await symlink(workspaceDir, path.join(workspaceDir, "assets/link"), "junction");
    for (const outputDir of ["models/props", "./assets/../out", "././assets/out", "/assets/out", "assets/art-source", "assets/link"]) {
      expect((await run({ scriptSource: script, outputDir }, false)).ok).toBe(false);
    }
    expect(direct).toHaveBeenCalledTimes(1);
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});

it("uses the real staged environment directory and validates direct output before writing", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "vx-env-output-"));
  const ctx = { workspaceDir, mode: "execute" as const, ops: createRestrictedWorkspaceOps(workspaceDir) };
  const order = { slotId: "sign", archetype: "signage-kit", seed: 1,
    dimensionsMeters: { width: 2, height: 3, depth: 1 }, styleIntent: "steel sign" };
  try {
    const dir = "assets/env/jobs/sign/host";
    const direct = await executeUnifiedHostTool(ctx, "compile_environment_asset", { ...order, outputDir: "./" + dir });
    expect(direct.ok, direct.text).toBe(true);
    expect(direct.details).toMatchObject({ outputDir: dir });
    const environmentReceipt = CompiledEnvironmentAssetReceiptSchema.parse(direct.details?.receipt);
    const produceStageAsset = vi.fn<NonNullable<UnifiedHostToolCallbacks["produceStageAsset"]>>(
      async () => ({ outputRelDir: dir, environmentReceipt }));
    const staged = await executeUnifiedHostTool({ ...ctx, callbacks: { produceStageAsset } }, "compile_environment_asset",
      { ...order, outputDir: "models/props" });
    expect(staged.ok, staged.text).toBe(true);
    expect(staged.details).toMatchObject({ outputDir: dir, outputDirNotice: expect.stringContaining("Ignored outputDir"),
      manifestRelPath: dir + "/slot-manifest.json" });
    expect(produceStageAsset.mock.calls[0]?.[0].order).not.toHaveProperty("outputDir");
    await symlink(workspaceDir, path.join(workspaceDir, "assets/link"), "junction");
    for (const outputDir of ["models/props", "./assets/../out", "././assets/out", "/assets/out", "assets/art-source", "assets/link"]) {
      expect((await executeUnifiedHostTool(ctx, "compile_environment_asset", { ...order, outputDir })).ok).toBe(false);
    }
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});

it("applies inspection budgets through the registry and rejects inconsistent or unknown fields", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "vx-inspect-"));
  const ops = createRestrictedWorkspaceOps(workspaceDir);
  const run = (args: object) => executeUnifiedHostTool({ workspaceDir, ops, mode: "plan" }, "pressmake_asset",
    { action: "inspect_glb", path: "assets/crate.glb", ...args });
  try {
    await ops.writeBytes("assets/crate.glb", generateProceduralGlbBuffer({ preset: "crate" }).glbBuffer);
    const hero = await run({ budgetTier: "hero", maxTextureDimension: 1024 });
    expect(hero.details, hero.text).toMatchObject({
      readiness: { budget: { triangles: 100_000, bytes: 24 * 1024 * 1024, maxTextureDimension: 1024 } },
    });
    expect((await run({ assetTier: "standard", maxGameTriangles: 8000 })).details)
      .toMatchObject({ readiness: { budget: { triangles: 8000, bytes: 16 * 1024 * 1024 } } });
    for (const args of [{ maxTextureDimension: 4097 }, { budgetTier: "other" }, { assetTier: "hero", budgetTier: "vehicle_prop" },
      { budgetTier: "hero", assetTier: "standard" }, { unrelated: true }]) {
      expect((await run(args)).ok).toBe(false);
    }
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});

it("inflates into runtime props and rolls back a conflicting manifest slot", async () => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "vx-inflate-"));
  const ops = createRestrictedWorkspaceOps(workspaceDir);
  const run = (outputPath: string) => executeUnifiedHostTool({ workspaceDir, ops, mode: "execute" }, "pressmake_asset",
    { action: "inflate_image_to_3d", inputPath: "assets/sign.png", outputPath, preset: "sign", slotId: "sign" });
  try {
    const rgba = new Uint8Array(64 * 64 * 4);
    for (let y = 8; y < 56; y++) rgba.fill(255, (y * 64 + 8) * 4, (y * 64 + 56) * 4);
    await ops.writeBytes("assets/sign.png", encodePngRgba({ width: 64, height: 64, rgba }));
    const ok = await run("./assets/props/ui.glb");
    expect(ok.ok, ok.text).toBe(true);
    expect(ok.details).toMatchObject({ outputPath: "assets/props/ui.glb", slotId: "sign" });
    const manifest = JSON.parse(await ops.readText("src/assets.manifest.json"));
    expect(manifest.slots[0].adoptedPath).toBe("assets/props/ui.glb");
    await symlink(workspaceDir, path.join(workspaceDir, "assets/link"), "junction");
    expect((await run("assets/link/out.glb")).ok).toBe(false);
    await expect(readFile(path.join(workspaceDir, "out.glb"))).rejects.toMatchObject({ code: "ENOENT" });
    manifest.slots[0].kind = "sprite";
    await ops.writeText("src/assets.manifest.json", JSON.stringify(manifest));
    await ops.writeBytes("assets/props/conflict.glb", Buffer.from("prior"));
    const conflict = await run("assets/props/conflict.glb");
    expect(conflict.ok).toBe(false);
    expect(conflict.text).toContain("already exists with kind");
    expect(await readFile(path.join(workspaceDir, "assets/props/conflict.glb"), "utf8")).toBe("prior");
  } finally { await rm(workspaceDir, { recursive: true, force: true }); }
});
