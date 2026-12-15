import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BlenderAssetJobOrderSchema,
  type BlenderAssetExecutor,
  type BlenderAssetJobOrder,
  type BlenderCapabilityReport,
  type EnvironmentAssetOrder,
  type EnvironmentSlotManifestEntry,
} from "@pressmake/protocol";
import { createLocalBlenderExecutor } from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  ASSET_PRODUCTION_JOBS_REL_PATH,
  AssetProductionJobManager,
  DEFAULT_ASSET_JOB_WALL_CLOCK_MS,
  DEFAULT_BLENDER_JOBS_OUTPUT_ROOT,
  DEFAULT_ENV_JOBS_OUTPUT_ROOT,
  type AssetProductionJobSpec,
  type EnvironmentAssetCompiler,
  type SlotAdoptionHandler,
} from "./asset-production-jobs.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

async function writeDummyGlb(
  projectDir: string,
  outputRelDir: string,
  fileName: string,
  seedContent: string,
): Promise<{ relPath: string; sha256: string; bytes: number }> {
  const relPath = `${outputRelDir}/${fileName}`;
  const absPath = path.join(projectDir, relPath);
  await mkdir(path.dirname(absPath), { recursive: true });
  const payload = Buffer.from(`glTF-mock:${seedContent}`, "utf8");
  await writeFile(absPath, payload);
  return { relPath, sha256: sha256Hex(payload), bytes: payload.byteLength };
}

function makeEnvOrder(slotId: string, seed = 42): EnvironmentAssetOrder {
  return {
    orderId: `env-${slotId}-${seed}`,
    slotId,
    archetype: "street-block",
    originMode: "strict-original",
    track: "zero-blender",
    seed,
    dimensionsMeters: { width: 24, height: 18, depth: 24 },
    styleIntent: "Rain-slicked Neo-Kyoto commercial facade block",
  };
}

function makeBlenderOrder(
  slotId: string,
  overrides: Partial<BlenderAssetJobOrder> = {},
): BlenderAssetJobOrder {
  return {
    jobId: `blend-${slotId}`,
    slotId,
    mode: "parametric-library",
    originMode: "strict-original",
    seed: 101,
    recipeId: "hero-sports-car-lod0",
    recipeParams: { wheelbaseMeters: 2.72, bodyStyle: "jdm-coupe" },
    wallClockLimitSec: 120,
    maxOutputBytes: 64 * 1024 * 1024,
    offlineOnly: true,
    ...overrides,
  };
}

function makeSlotEntry(
  slotId: string,
  track: "zero-blender" | "blender-managed",
  relPath: string,
  sha256: string,
  seed: number,
): EnvironmentSlotManifestEntry {
  return {
    slotId,
    archetype: track === "zero-blender" ? "street-block" : "landmark-prop",
    lodTier: "near-0-30m",
    glbRelPath: relPath,
    glbSha256Hex: sha256,
    textureHashes: {},
    boundsMeters: { min: [-2, 0, -4], max: [2, 1.4, 4] },
    pivot: [0, 0, 0],
    triangleCount: 12_000,
    materialCount: 3,
    colliderKind: "box",
    provenance: {
      track,
      originMode: "strict-original",
      compilerVersion: track === "zero-blender" ? "env-compiler-1.0" : "blender-4.3.0",
      seed,
    },
  };
}

describe("AssetProductionJobManager — Wave 3D dual-track parallel slot scheduler", () => {
  it("runs Track A (zero-blender) and Track B (blender-managed) concurrently with strict maxConcurrency=2, isolated per-slot dirs, and serialized CAS adoption", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-asset-jobs-conc-"));
    tempDirs.push(projectDir);

    let inFlight = 0;
    let peakConcurrency = 0;
    let adoptionInFlight = 0;
    let peakAdoptionConcurrency = 0;
    let worldCasVersion = 5;
    const outputDirsBySlot = new Map<string, string>();
    const adoptedOrder: Array<{ slotId: string; cas: number; digest: string }> = [];

    const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    const environmentCompiler: EnvironmentAssetCompiler = {
      compilerVersion: "env-compiler-1.0",
      async compileEnvironmentAsset(order, ctx) {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        outputDirsBySlot.set(order.slotId, ctx.outputRelDir);
        try {
          ctx.onProgress?.("compile", `Building ${order.slotId}`);
          await delay(30);
          const glb = await writeDummyGlb(
            ctx.workspaceDir,
            ctx.outputRelDir,
            `${order.slotId}-near.glb`,
            `${order.slotId}:${order.seed}`,
          );
          const entry = makeSlotEntry(order.slotId, "zero-blender", glb.relPath, glb.sha256, order.seed);
          return {
            receiptVersion: 1,
            orderId: order.orderId,
            status: "compiled",
            track: "zero-blender",
            originMode: order.originMode,
            seed: order.seed,
            entries: [entry],
            totalTriangles: entry.triangleCount,
            totalBytes: glb.bytes,
            warnings: [],
            unmetCapabilities: [],
            compiledAtIso: new Date().toISOString(),
          };
        } finally {
          inFlight -= 1;
        }
      },
    };

    const capability: BlenderCapabilityReport = {
      available: true,
      executablePath: "/Applications/Blender.app/Contents/MacOS/Blender",
      version: "4.3.2",
      gltfExporterAvailable: true,
      sandboxMode: "library-only",
      supportedRecipes: ["hero-sports-car-lod0", "street-prop-hero"],
      maxConcurrency: 2,
      defaultWallClockSec: 180,
    };

    const blenderExecutor: BlenderAssetExecutor = {
      async probeCapabilities() {
        return capability;
      },
      async runAssetJob(order, ctx) {
        inFlight += 1;
        peakConcurrency = Math.max(peakConcurrency, inFlight);
        outputDirsBySlot.set(order.slotId, ctx.outputRelDir);
        try {
          ctx.onProgress?.("mesh", `Modeling ${order.slotId}`);
          await delay(35);
          const glb = await writeDummyGlb(
            ctx.workspaceDir,
            ctx.outputRelDir,
            `${order.slotId}-lod0.glb`,
            `blender:${order.slotId}:${order.seed}`,
          );
          const entry = makeSlotEntry(order.slotId, "blender-managed", glb.relPath, glb.sha256, order.seed);
          return {
            receiptVersion: 1,
            jobKey: sha256Hex(`${order.slotId}:${order.seed}`),
            jobId: order.jobId,
            slotId: order.slotId,
            status: "completed",
            mode: order.mode,
            sandboxMode: "library-only",
            originMode: order.originMode,
            blenderVersion: capability.version,
            platform: "darwin-arm64",
            seed: order.seed,
            optimizerVersion: "pressmake-opt-v1",
            rawGlbRelPath: glb.relPath,
            lodEntries: [entry],
            totalBytes: glb.bytes,
            validation: {
              zeroExternalUris: true,
              zeroSymlinkEscapes: true,
              boundsFinite: true,
              dracoVerified: true,
              preservedNodeNames: ["Wheel_FL", "Wheel_FR"],
              animationClipsVerified: true,
              licenseProvenance: "strict-original-procedural-blender",
            },
            wallTimeMs: 35,
            reusedFromCache: false,
            warnings: [],
            completedAtIso: new Date().toISOString(),
          };
        } finally {
          inFlight -= 1;
        }
      },
    };

    const slotAdoptionHandler: SlotAdoptionHandler = {
      async adoptSlot(ctx) {
        adoptionInFlight += 1;
        peakAdoptionConcurrency = Math.max(peakAdoptionConcurrency, adoptionInFlight);
        try {
          await delay(10);
          if (ctx.expectedCasVersion !== worldCasVersion) {
            return { adopted: false, reason: "CAS mismatch" };
          }
          worldCasVersion += 1;
          adoptedOrder.push({
            slotId: ctx.slotId,
            cas: worldCasVersion,
            digest: ctx.artifactDigestHex,
          });
          return {
            adopted: true,
            nextCasVersion: worldCasVersion,
            rollbackToken: `rb-${ctx.slotId}-${worldCasVersion}`,
          };
        } finally {
          adoptionInFlight -= 1;
        }
      },
      async revertSlot(params) {
        if (params.expectedCasVersion !== worldCasVersion) {
          return { reverted: false, reason: "CAS mismatch on revert" };
        }
        worldCasVersion += 1;
        return { reverted: true, nextCasVersion: worldCasVersion };
      },
    };

    const manager = new AssetProductionJobManager({
      projectDir,
      maxConcurrency: 2,
      environmentCompiler,
      blenderExecutor,
      slotAdoptionHandler,
      initialCasVersion: 5,
      workerEpoch: 2,
      platform: "darwin-arm64",
    });

    const specs: AssetProductionJobSpec[] = [
      { track: "zero-blender", jobId: "job-env-1", order: makeEnvOrder("block-shibuya-north", 1) },
      { track: "blender-managed", jobId: "job-car-1", order: makeBlenderOrder("hero-sports-car-lod0") },
      { track: "zero-blender", jobId: "job-env-2", order: makeEnvOrder("block-shibuya-south", 2) },
      {
        track: "blender-managed",
        jobId: "job-prop-1",
        order: makeBlenderOrder("street-prop-vending", { recipeId: "street-prop-hero", seed: 202 }),
      },
    ];

    const res = await manager.runBatch(specs, { adoptOnComplete: true });
    expect(res.completedCount).toBe(4);
    expect(res.failedCount).toBe(0);
    expect(res.cancelledCount).toBe(0);
    expect(res.unmetRequirements).toEqual([]);
    expect(peakConcurrency).toBe(2);
    // Single-writer adoption serialization guarantee: never > 1 concurrent adoption write!
    expect(peakAdoptionConcurrency).toBe(1);
    expect(res.adoptedSlots).toHaveLength(4);
    expect(res.blenderJobReceipts).toEqual(manager.getBlenderJobReceiptKeys());
    const car = res.records.find((r) => r.track === "blender-managed")!;
    expect(car.blenderJobReceipts).toEqual([car.blenderReceipt!.jobKey]);
    expect(car.assetReceipt).toMatchObject({
      stages: ["produced", "staged", "adopted"], slotId: car.slotId, jobKey: car.jobKey,
      inputSha256Hex: expect.stringMatching(/^[a-f0-9]{64}$/), outputSha256Hex: car.artifactDigestHex,
      placeholderDimensionsMeters: { width: 4, height: 1.4, depth: 8 },
      adoptedCasVersion: car.adoptedCasVersion, lodEntries: car.entries,
    });
    expect(res.currentCasVersion).toBe(9);
    expect(adoptedOrder.map((a) => a.cas)).toEqual([6, 7, 8, 9]);

    // Every slot got its own safe isolated directory under assets/{env,blender}/jobs/<slotId>/<jobKey> (NEVER .pressmake!)
    const uniqueDirs = new Set(outputDirsBySlot.values());
    expect(uniqueDirs.size).toBe(4);
    for (const [slotId, relDir] of outputDirsBySlot.entries()) {
      expect(relDir.split("/")).not.toContain(".pressmake");
      expect(relDir).toMatch(
        new RegExp(`^assets/(?:blender|env)/jobs/${slotId}/[a-f0-9]{64}$`),
      );
    }
    expect(outputDirsBySlot.get("block-shibuya-north")).toMatch(
      new RegExp(`^${DEFAULT_ENV_JOBS_OUTPUT_ROOT}/block-shibuya-north/[a-f0-9]{64}$`),
    );
    expect(outputDirsBySlot.get("hero-sports-car-lod0")).toMatch(
      new RegExp(`^${DEFAULT_BLENDER_JOBS_OUTPUT_ROOT}/hero-sports-car-lod0/[a-f0-9]{64}$`),
    );

    // Undoable slot rollback succeeds through single-writer lock
    const reverted = await manager.revertAdoptedSlot("hero-sports-car-lod0");
    expect(reverted.reverted).toBe(true);
    expect(reverted.nextCasVersion).toBe(10);

    // Concurrency hard upper bound clamps at 4
    const clamped = new AssetProductionJobManager({ projectDir, maxConcurrency: 99 });
    expect(clamped.maxConcurrency).toBe(4);
  });

  it("carries a real Blender receipt across deferred publication, restart and CAS validation", async (ctx) => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-real-blender-deferred-"));
    tempDirs.push(projectDir);
    const blenderExecutor = createLocalBlenderExecutor();
    try {
      const capability = await blenderExecutor.warmSandboxVerification();
      if (!capability.available || process.platform !== "darwin") return ctx.skip();
      const manager = new AssetProductionJobManager({ projectDir, blenderExecutor, initialCasVersion: 4 });
      const scriptSource = 'bpy.ops.mesh.primitive_cube_add(size=1.0)\nbpy.context.active_object.name="Kiosk"\n';
      const { recipeId: _unused, ...order } = makeBlenderOrder("shop", {
        mode: "sandboxed-script", scriptSourceSha256: sha256Hex(scriptSource), preserveNodes: ["Kiosk"],
      });
      const spec = { track: "blender-managed" as const, order, jobId: order.jobId, scriptSource };
      const batch = await manager.runBatch([spec], { adoptOnComplete: false });
      const job = batch.records[0]!;
      expect(job.status, job.errorMessage).toBe("completed");
      expect(job.assetReceipt?.stages).toEqual(["produced"]);
      expect(job.blenderJobReceipts).toEqual([job.blenderReceipt!.jobKey]);
      expect(job.assetReceipt!.lodEntries).toHaveLength(3);
      expect(Object.keys(job.assetReceipt!.lodEntries[0]!.textureHashes).length).toBeGreaterThanOrEqual(3);
      await expect(manager.confirmStagedAdoption(job.jobKey, "undo", 2)).rejects.toThrow("Stale");
      await manager.confirmStagedAdoption(job.jobKey, "undo", 5);
      const reopened = await AssetProductionJobManager.open({ projectDir, blenderExecutor });
      expect(reopened.getPersistedRecords()[0]!.assetReceipt).toMatchObject({
        stages: ["produced", "staged", "adopted"], adoptedCasVersion: 5,
        scriptSourceSha256: order.scriptSourceSha256, outputSha256Hex: job.artifactDigestHex,
      });
      const bad = await reopened.runBatch([{ ...spec, scriptSource: scriptSource + "# different" }]);
      expect(bad.failedCount).toBe(1);
      expect(bad.blenderJobReceipts).toEqual([]);
      expect(reopened.getPersistedRecords()[0]!.adopted).toBe(true);
    } finally {
      blenderExecutor.close();
    }
  }, 60_000);

  it("persists content-hash cache in .pressmake/asset-production-jobs.json, reuses verified assets across restart (reused_cache), and invalidates on disk hash tamper", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-asset-jobs-cache-"));
    tempDirs.push(projectDir);

    const compileSpy = vi.fn<EnvironmentAssetCompiler["compileEnvironmentAsset"]>(async (order, ctx) => {
      const glb = await writeDummyGlb(
        ctx.workspaceDir,
        ctx.outputRelDir,
        `${order.slotId}.glb`,
        `${order.slotId}-v1`,
      );
      const entry = makeSlotEntry(order.slotId, "zero-blender", glb.relPath, glb.sha256, order.seed);
      return {
        receiptVersion: 1,
        orderId: order.orderId,
        status: "compiled",
        track: "zero-blender",
        originMode: order.originMode,
        seed: order.seed,
        entries: [entry],
        totalTriangles: entry.triangleCount,
        totalBytes: glb.bytes,
        warnings: [],
        unmetCapabilities: [],
        compiledAtIso: new Date().toISOString(),
      };
    });

    const compiler: EnvironmentAssetCompiler = {
      compilerVersion: "env-compiler-1.0",
      compileEnvironmentAsset: compileSpy,
    };

    const specs: AssetProductionJobSpec[] = [
      { track: "zero-blender", jobId: "run1-block-a", order: makeEnvOrder("block-alpha", 7) },
    ];

    const mgr1 = await AssetProductionJobManager.open({
      projectDir,
      environmentCompiler: compiler,
    });
    const run1 = await mgr1.runBatch(specs);
    expect(run1.completedCount).toBe(1);
    expect(run1.reusedCacheCount).toBe(0);
    expect(compileSpy).toHaveBeenCalledTimes(1);

    // Verify persisted JSON exists at canonical path
    const persistedRaw = await readFile(path.join(projectDir, ASSET_PRODUCTION_JOBS_REL_PATH), "utf8");
    const persisted = JSON.parse(persistedRaw) as { jobs: Record<string, { status: string }> };
    expect(Object.keys(persisted.jobs)).toHaveLength(1);

    // Simulate process restart with a brand-new manager loading from disk
    const mgr2 = await AssetProductionJobManager.open({
      projectDir,
      environmentCompiler: compiler,
    });
    const run2 = await mgr2.runBatch([
      {
        track: "zero-blender",
        jobId: "run2-block-a",
        // Volatile orderId changes, but content-hash key stays identical!
        order: { ...makeEnvOrder("block-alpha", 7), orderId: "env-block-alpha-rerun-99" },
      },
    ]);
    expect(run2.reusedCacheCount).toBe(1);
    expect(run2.records[0]?.status).toBe("reused_cache");
    expect(run2.records[0]?.reusedFromCache).toBe(true);
    expect(compileSpy).toHaveBeenCalledTimes(1); // ZERO redundant generation!

    // Tamper with the cached .glb on disk -> SHA-256 check MUST fail and trigger clean rebuild
    const cachedGlbPath = path.join(mgr2.candidateDir, run2.records[0]!.entries[0]!.glbRelPath);
    await writeFile(cachedGlbPath, Buffer.from("corrupted-bytes", "utf8"));

    const mgr3 = await AssetProductionJobManager.open({
      projectDir,
      environmentCompiler: compiler,
    });
    const run3 = await mgr3.runBatch([
      { track: "zero-blender", jobId: "run3-block-a", order: makeEnvOrder("block-alpha", 7) },
    ]);
    expect(run3.reusedCacheCount).toBe(0);
    expect(run3.records[0]?.status).toBe("completed");
    expect(compileSpy).toHaveBeenCalledTimes(2);
  });

  it("enforces CAS version and artifactDigestHex guards on adoptCompletedJob", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-asset-jobs-cas-"));
    tempDirs.push(projectDir);

    const adoptSpy = vi.fn<SlotAdoptionHandler["adoptSlot"]>(async (ctx) => ({
      adopted: true,
      nextCasVersion: ctx.expectedCasVersion + 1,
      rollbackToken: "rb-1",
    }));

    const manager = new AssetProductionJobManager({
      projectDir,
      initialCasVersion: 3,
      environmentCompiler: {
        compilerVersion: "env-compiler-1.0",
        async compileEnvironmentAsset(order, ctx) {
          const glb = await writeDummyGlb(ctx.workspaceDir, ctx.outputRelDir, "road.glb", "road");
          const entry = makeSlotEntry(order.slotId, "zero-blender", glb.relPath, glb.sha256, order.seed);
          return {
            receiptVersion: 1,
            orderId: order.orderId,
            status: "compiled",
            track: "zero-blender",
            originMode: order.originMode,
            seed: order.seed,
            entries: [entry],
            totalTriangles: entry.triangleCount,
            totalBytes: glb.bytes,
            warnings: [],
            unmetCapabilities: [],
            compiledAtIso: new Date().toISOString(),
          };
        },
      },
      slotAdoptionHandler: { adoptSlot: adoptSpy },
    });

    const batch = await manager.runBatch(
      [{ track: "zero-blender", jobId: "job-road", order: makeEnvOrder("road-main", 1) }],
      { adoptOnComplete: false },
    );
    const jobKey = batch.records[0]!.jobKey;
    const digest = batch.records[0]!.artifactDigestHex!;

    expect(batch.records[0]!.assetReceipt?.stages).toEqual(["produced"]);
    // Stale CAS version rejected before touching handler
    const staleCas = await manager.adoptCompletedJob(jobKey, {
      expectedCasVersion: 2,
      expectedArtifactDigestHex: digest,
    });
    expect(staleCas.adopted).toBe(false);
    expect(staleCas.reason).toContain("CAS version conflict");
    expect(adoptSpy).not.toHaveBeenCalled();

    // Wrong artifact digest rejected before touching handler
    const wrongDigest = await manager.adoptCompletedJob(jobKey, {
      expectedCasVersion: 3,
      expectedArtifactDigestHex: "f".repeat(64),
    });
    expect(wrongDigest.adopted).toBe(false);
    expect(wrongDigest.reason).toContain("Artifact digest mismatch");
    expect(adoptSpy).not.toHaveBeenCalled();

    // Matching CAS + digest succeeds cleanly
    const ok = await manager.adoptCompletedJob(jobKey, {
      expectedCasVersion: 3,
      expectedArtifactDigestHex: digest,
    });
    expect(ok.adopted).toBe(true);
    expect(ok.nextCasVersion).toBe(4);
    expect(adoptSpy).toHaveBeenCalledTimes(1);
  });

  it("P1-1 & P1-2 regressions: uses non-.pressmake exclusive output roots, rejects out-of-root receipts, and blocks adoptCompletedJob without advancing CAS when a LOD GLB is deleted or tampered on disk", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-asset-jobs-p1-reg-"));
    tempDirs.push(projectDir);

    const observedOutputDirs: string[] = [];
    const adoptSpy = vi.fn<SlotAdoptionHandler["adoptSlot"]>(async (ctx) => ({
      adopted: true,
      nextCasVersion: ctx.expectedCasVersion + 1,
      rollbackToken: "rb-should-not-happen",
    }));

    // 1. Multi-LOD Track A job completes with adoptOnComplete: false
    const manager = new AssetProductionJobManager({
      projectDir,
      initialCasVersion: 7,
      environmentCompiler: {
        compilerVersion: "env-compiler-1.0",
        async compileEnvironmentAsset(order, ctx) {
          observedOutputDirs.push(ctx.outputRelDir);
          const nearGlb = await writeDummyGlb(ctx.workspaceDir, ctx.outputRelDir, "road-near.glb", "near-v1");
          const midGlb = await writeDummyGlb(ctx.workspaceDir, ctx.outputRelDir, "road-mid.glb", "mid-v1");
          const nearEntry = makeSlotEntry(order.slotId, "zero-blender", nearGlb.relPath, nearGlb.sha256, order.seed);
          const midEntry: EnvironmentSlotManifestEntry = {
            ...makeSlotEntry(order.slotId, "zero-blender", midGlb.relPath, midGlb.sha256, order.seed),
            lodTier: "mid-30-120m",
            triangleCount: 4_000,
          };
          return {
            receiptVersion: 1,
            orderId: order.orderId,
            status: "compiled",
            track: "zero-blender",
            originMode: order.originMode,
            seed: order.seed,
            entries: [nearEntry, midEntry],
            totalTriangles: nearEntry.triangleCount + midEntry.triangleCount,
            totalBytes: nearGlb.bytes + midGlb.bytes,
            warnings: [],
            unmetCapabilities: [],
            compiledAtIso: new Date().toISOString(),
          };
        },
      },
      slotAdoptionHandler: { adoptSlot: adoptSpy },
    });

    const batch = await manager.runBatch(
      [{ track: "zero-blender", jobId: "job-road-lods", order: makeEnvOrder("road-corridor-1", 11) }],
      { adoptOnComplete: false },
    );
    expect(batch.completedCount).toBe(1);
    expect(observedOutputDirs[0]?.split("/")).not.toContain(".pressmake");
    expect(observedOutputDirs[0]).toMatch(/^assets\/env\/jobs\/road-corridor-1\/[a-f0-9]{64}$/);

    const record = batch.records[0]!;
    expect(record.entries).toHaveLength(2);

    // 2. Delete one generated LOD GLB from disk BEFORE calling adoptCompletedJob
    const midGlbAbs = path.join(manager.candidateDir, record.entries[1]!.glbRelPath);
    await rm(midGlbAbs);

    const adoptAfterDelete = await manager.adoptCompletedJob(record.jobKey, {
      expectedCasVersion: 7,
      expectedArtifactDigestHex: record.artifactDigestHex!,
    });
    expect(adoptAfterDelete.adopted).toBe(false);
    expect(adoptAfterDelete.reason).toContain("missing on disk");
    expect(adoptSpy).not.toHaveBeenCalled();
    expect(manager.getCurrentCasVersion()).toBe(7); // CAS strictly unadvanced!
    expect(manager.getPersistedRecords()[0]?.adopted).toBe(false);

    // 3. Re-create the deleted LOD with tampered bytes -> SHA-256 mismatch MUST also reject adoption
    await writeFile(midGlbAbs, Buffer.from("tampered-glb-bytes", "utf8"));
    const adoptAfterTamper = await manager.adoptCompletedJob(record.jobKey, {
      expectedCasVersion: 7,
      expectedArtifactDigestHex: record.artifactDigestHex!,
    });
    expect(adoptAfterTamper.adopted).toBe(false);
    expect(adoptAfterTamper.reason).toContain("SHA-256 mismatch");
    expect(adoptSpy).not.toHaveBeenCalled();
    expect(manager.getCurrentCasVersion()).toBe(7);

    // 4. Executor returning an artifact path outside its assigned outputRelDir MUST be rejected as failed
    const rogueManager = new AssetProductionJobManager({
      projectDir,
      initialCasVersion: 7,
      environmentCompiler: {
        compilerVersion: "env-compiler-1.0",
        async compileEnvironmentAsset(order, ctx) {
          const rogueGlb = await writeDummyGlb(ctx.workspaceDir, "assets/other-dir", "rogue.glb", "rogue");
          const entry = makeSlotEntry(order.slotId, "zero-blender", rogueGlb.relPath, rogueGlb.sha256, order.seed);
          return {
            receiptVersion: 1,
            orderId: order.orderId,
            status: "compiled",
            track: "zero-blender",
            originMode: order.originMode,
            seed: order.seed,
            entries: [entry],
            totalTriangles: entry.triangleCount,
            totalBytes: rogueGlb.bytes,
            warnings: [],
            unmetCapabilities: [],
            compiledAtIso: new Date().toISOString(),
          };
        },
      },
      slotAdoptionHandler: { adoptSlot: adoptSpy },
    });
    const rogueBatch = await rogueManager.runBatch([
      { track: "zero-blender", jobId: "job-rogue", order: makeEnvOrder("rogue-slot", 99) },
    ]);
    expect(rogueBatch.failedCount).toBe(1);
    expect(rogueBatch.completedCount).toBe(0);
    expect(rogueBatch.records[0]?.errorMessage).toContain("escapes assigned job output root");
    expect(adoptSpy).not.toHaveBeenCalled();
  });

  it("persists a long asset compiler failure in both the job and the unmet requirements list", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-long-asset-error-"));
    tempDirs.push(projectDir);
    const manager = new AssetProductionJobManager({
      projectDir,
      environmentCompiler: {
        compilerVersion: "test", async compileEnvironmentAsset() { throw new Error("Invalid enum ".repeat(200)); },
      },
    });
    const batch = await manager.runBatch([{ track: "zero-blender", jobId: "bad", order: makeEnvOrder("road") }]);
    expect(batch.failedCount).toBe(1);
    const note = batch.records[0]!.unmetRequirement!;
    expect(note).toHaveLength(500);
    expect(note.endsWith("…")).toBe(true);
    const saved = JSON.parse(await readFile(path.join(projectDir, ASSET_PRODUCTION_JOBS_REL_PATH), "utf8"));
    expect(saved.unmetRequirements).toEqual([note]);
  });

  it("preserves existing playable world and records honest unmetRequirements on Blender unavailable, timeout, and cancellation", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-asset-jobs-degrade-"));
    tempDirs.push(projectDir);

    // Seed an existing playable world file that MUST remain byte-for-byte intact
    const mainTsPath = path.join(projectDir, "src", "main.ts");
    await mkdir(path.dirname(mainTsPath), { recursive: true });
    const originalWorld = "export const PLAYABLE_WORLD = 'v1-intact';\n";
    await writeFile(mainTsPath, originalWorld, "utf8");

    const adoptSpy = vi.fn<SlotAdoptionHandler["adoptSlot"]>(async (ctx) => ({
      adopted: true,
      nextCasVersion: ctx.expectedCasVersion + 1,
    }));

    const unavailableBlender: BlenderAssetExecutor = {
      async probeCapabilities() {
        return {
          available: false,
          gltfExporterAvailable: false,
          sandboxMode: "unavailable",
          supportedRecipes: [],
          maxConcurrency: 1,
          defaultWallClockSec: 180,
          reason: "Blender unavailable on host",
        };
      },
      async runAssetJob() {
        throw new Error("Should never execute when Blender unavailable");
      },
    };

    const slowEnvCompiler: EnvironmentAssetCompiler = {
      compilerVersion: "env-compiler-1.0",
      async compileEnvironmentAsset(_order, ctx) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          ctx.signal?.addEventListener("abort", onAbort, { once: true });
        });
      },
    };

    const manager = new AssetProductionJobManager({
      projectDir,
      maxConcurrency: 2,
      environmentCompiler: slowEnvCompiler,
      blenderExecutor: unavailableBlender,
      slotAdoptionHandler: { adoptSlot: adoptSpy },
    });

    const batch = await manager.runBatch([
      {
        track: "blender-managed",
        jobId: "job-hero-car",
        order: makeBlenderOrder("hero-sports-car-lod0"),
      },
      {
        track: "zero-blender",
        jobId: "job-timeout-block",
        order: makeEnvOrder("block-timeout", 99),
        wallClockLimitMs: 40,
      },
    ]);

    expect(batch.completedCount).toBe(0);
    expect(batch.failedCount).toBe(2);
    expect(batch.adoptedSlots).toEqual([]);
    expect(adoptSpy).not.toHaveBeenCalled();
    expect(batch.unmetRequirements).toEqual(
      expect.arrayContaining([
        expect.stringContaining("hero-sports-car-lod0: Blender unavailable on host"),
        expect.stringContaining("block-timeout: Timed out after 40ms"),
      ]),
    );

    // Verify existing playable world remained 100% untouched
    expect(await readFile(mainTsPath, "utf8")).toBe(originalWorld);

    // Pre-cancelled batch marks jobs cancelled cleanly without calling executor
    const abortController = new AbortController();
    abortController.abort(new Error("User stopped refining"));
    const cancelled = await manager.runBatch(
      [{ track: "zero-blender", jobId: "job-cancelled", order: makeEnvOrder("block-cancel", 5) }],
      { signal: abortController.signal },
    );
    expect(cancelled.cancelledCount).toBe(1);
    expect(cancelled.records[0]?.status).toBe("cancelled");
  });
});

it("stages workspace source jobs independently and invalidates adoption on source or lease changes", async ctx => {
  const projectDir = await mkdtemp(path.join(os.tmpdir(), "voxa-source-jobs-"));
  tempDirs.push(projectDir);
  const blenderExecutor = createLocalBlenderExecutor();
  const adoptSlot = vi.fn(async () => ({ adopted: true }));
  let owner = "owner";
  try {
    if ((await blenderExecutor.warmSandboxVerification()).sandboxMode !== "os-sandbox-verified") return ctx.skip();
    const manager = await AssetProductionJobManager.open({
      projectDir, blenderExecutor, initialCasVersion: 2, slotAdoptionHandler: { adoptSlot },
      readSlotLease: () => ({ owner, baselineDigest: "a".repeat(64), policy: { version: 1, rules: [
        { source: "model3d", effect: "deny", origin: "creator", evidence: "offline" },
      ] } }),
    });
    await mkdir(path.join(projectDir, "tools"));
    const source = 'n = json.load(open(PM_INPUTS["settings"]))\nbpy.ops.mesh.primitive_cube_add(size=n*PM_PARAMS["size"])\nbpy.context.active_object.name="Shape"\n';
    await writeFile(path.join(projectDir, "tools/shape.py"), source);
    await writeFile(path.join(projectDir, "input.json"), "2");
    const order: BlenderAssetJobOrder = {
      jobId: "local", slotId: "shape", seed: 1, mode: "sandboxed-script", originMode: "strict-original",
      wallClockLimitSec: 60, maxOutputBytes: 16 * 1024 * 1024, offlineOnly: true, preserveNodes: ["Shape"],
    };
    const spec = { track: "blender-managed" as const, order, jobId: order.jobId,
      scriptPath: "tools/shape.py", inputs: { settings: "input.json" }, params: { size: 1 } };
    const first = (await manager.runBatch([spec])).records[0]!;
    expect(first.status, first.errorMessage).toBe("completed");
    expect(first.assetReceipt?.scriptSourceSha256).toBe(sha256Hex(source));
    expect(first.assetReceipt?.inputAssetHashes).toEqual({ settings: sha256Hex("2") });
    expect(Object.isFrozen(first.entries[0])).toBe(true);
    await expect(readFile(path.join(projectDir, first.entries[0]!.glbRelPath))).rejects.toMatchObject({ code: "ENOENT" });
    const second = (await manager.runBatch([{ ...spec, params: { size: 2 } }])).records[0]!;
    expect(first.jobKey).not.toBe(second.jobKey);
    expect((await manager.adoptCompletedJob(first.jobKey)).reason).toContain("Superseded");
    owner = "different";
    expect((await manager.adoptCompletedJob(second.jobKey)).reason).toContain("ownership");
    owner = "owner";
    await writeFile(path.join(projectDir, "input.json"), "3");
    expect((await manager.adoptCompletedJob(second.jobKey)).reason).toContain("source changed");
    await writeFile(path.join(projectDir, "input.json"), "2");
    await writeFile(path.join(manager.candidateDir, second.blenderReceipt!.rawBlendRelPath!), "tamper");
    expect((await manager.adoptCompletedJob(second.jobKey)).reason).toContain("SHA-256 mismatch");
    expect(adoptSlot).not.toHaveBeenCalled();
  } finally { blenderExecutor.close(); }
}, 60000);

it("aligns default asset job wall-clock timeout and Blender order timeout to 600s (L2)", () => {
  expect(DEFAULT_ASSET_JOB_WALL_CLOCK_MS).toBe(600_000);
  const parsed = BlenderAssetJobOrderSchema.parse({
    jobId: "job-600s-default",
    slotId: "hero_car",
    mode: "parametric-library",
    originMode: "strict-original",
    seed: 7,
    recipeId: "hero-sports-car-lod0",
  });
  expect(parsed.wallClockLimitSec).toBe(600);
  expect(parsed.wallClockLimitSec * 1000).toBe(DEFAULT_ASSET_JOB_WALL_CLOCK_MS);
});
