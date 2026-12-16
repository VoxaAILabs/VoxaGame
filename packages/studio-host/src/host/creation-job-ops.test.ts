import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { it, expect, vi } from "vitest";
import {
  BlenderAssetJobOrderSchema,
  BlenderSourceProvenanceSchema,
  isOfflineArtSourcePath,
  type BlenderAssetExecutor,
  type BlenderAssetJobReceipt,
  type BlenderCapabilityReport,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { generateProceduralGlbBuffer } from "@pressmake/core";
import { StudioHost } from "../index.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";
import {
  createStagedAssetProducer,
  hasPublishedRefinement,
  verifyAssetStageReceipt,
  verifyBlenderSlotProvenance,
  verifyManifestSlotBinding,
} from "./creation-job-ops.js";
import type { OpenProjectSession, StudioHostOpsContext } from "./types.js";

it("requires changed published bytes and a tracked build input including deletions", () => {
  const file = (path: string, sha256Hex = "a") => ({ path, sha256Hex });
  for (const path of ["index.html", "app/start.ts", "workers/layout.ts", "voxa.project.json", "assets/unused.glb"]) {
    expect(hasPublishedRefinement([], [file(path)], "old", "new")).toBe(true);
    expect(hasPublishedRefinement([file(path)], [file(path, "b")], "old", "new")).toBe(true);
    expect(hasPublishedRefinement([file(path)], [], "old", "new")).toBe(true);
    expect(hasPublishedRefinement([file(path)], [], "same", "same")).toBe(false);
  }
  for (const path of [".pressmake/ledger.json", "assets/slot-adoptions.json", "assets/source.blend", "art-source/model.py", "README.md"]) {
    expect(hasPublishedRefinement([], [file(path)], "old", "new")).toBe(false);
  }
  expect(hasPublishedRefinement([], [file("index.html")], undefined, "new")).toBe(false);
});

it.each(["cancel", "session", "edit"])("quarantines a late private asset after %s", async reason => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vx-late-asset-"));
  const workspace = path.join(root, "private");
  const canonicalWorkspaceDir = path.join(root, "project");
  const signal = new AbortController();
  const current = { activeAttemptId: "attempt", casVersion: 4, syncedCasVersion: 4, workerEpoch: 2, pendingSyncSourceRev: null };
  const ctx = { canonicalWorkspaceDir, projectSessionId: "session", project: { projectId: "project" },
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
    expect(runBatch).toHaveBeenCalledWith([expect.objectContaining({
      scriptSource: "value = 2", inputData: new Map([["data", Buffer.from("{}")]]),
      order: expect.objectContaining({ recipeParams: { size: 2 }, inputAssetHashes: { data: sha256Hex("{}") } }),
    })], expect.objectContaining({ adoptOnComplete: false }));
    expect(assets.staged.size).toBe(0);
    expect(await readdir(canonicalWorkspaceDir)).toEqual([]);
    expect((await readdir(workspace)).sort()).toEqual(["create.py", "params.json"]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("retains verified Blender source script, pinned inputs, raw/LOD hashes, and provenance.json under offline art-source/ on staged adoption", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vx-blender-prov-"));
  const targetDir = path.join(root, "game");
  const glbBytes = generateProceduralGlbBuffer({ preset: "crate", scale: 1.2 }).glbBuffer;
  const rawGlbBytes = generateProceduralGlbBuffer({ preset: "crate", scale: 1.3 }).glbBuffer;
  const rawBlendBytes = Buffer.from("BLENDER-v305fake-blend-payload");
  const capability: BlenderCapabilityReport = {
    available: true,
    version: "5.3",
    sandboxMode: "os-sandbox-verified",
    gltfExporterAvailable: true,
    verificationStatus: "verified",
    supportedRecipes: ["hero-sports-car-lod0"],
    defaultWallClockSec: 120,
    maxConcurrency: 1,
    sandboxVerification: {
      engine: "macos-seatbelt",
      verifiedAtIso: new Date().toISOString(),
      platform: "darwin",
      denyHomeRead: true,
      denyNetwork: true,
      denySubprocess: true,
      writeScopedToOutput: true,
    },
  };
  const blenderExecutor: BlenderAssetExecutor = {
    async probeCapabilities() { return capability; },
    async runAssetJob(order, ctx) {
      const outAbs = path.join(ctx.workspaceDir, ctx.outputRelDir);
      await mkdir(outAbs, { recursive: true });
      const lod0Rel = `${ctx.outputRelDir}/${order.slotId}_lod0.glb`;
      const rawGlbRel = `${ctx.outputRelDir}/${order.slotId}_raw.glb`;
      const rawBlendRel = `${ctx.outputRelDir}/${order.slotId}.blend`;
      await writeFile(path.join(ctx.workspaceDir, lod0Rel), glbBytes);
      await writeFile(path.join(ctx.workspaceDir, rawGlbRel), rawGlbBytes);
      await writeFile(path.join(ctx.workspaceDir, rawBlendRel), rawBlendBytes);
      return {
        receiptVersion: 1,
        jobKey: sha256Hex(order.jobId + order.slotId),
        jobId: order.jobId,
        slotId: order.slotId,
        status: "completed",
        mode: order.mode,
        sandboxMode: "os-sandbox-verified",
        originMode: order.originMode,
        blenderVersion: "5.3",
        platform: "darwin",
        seed: order.seed,
        optimizerVersion: "test-opt-1",
        rawGlbRelPath: rawGlbRel,
        rawBlendRelPath: rawBlendRel,
        lodEntries: [{
          slotId: order.slotId,
          archetype: "landmark-prop",
          lodTier: "near-0-30m",
          glbRelPath: lod0Rel,
          glbSha256Hex: sha256Hex(glbBytes),
          textureHashes: {},
          boundsMeters: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
          pivot: [0, 0, 0],
          triangleCount: 12,
          materialCount: 1,
          colliderKind: "box",
          provenance: { track: "blender-managed", originMode: order.originMode, compilerVersion: "blender-asset-runner-v4+blender-5.3", seed: order.seed },
        }],
        totalBytes: glbBytes.byteLength + rawGlbBytes.byteLength + rawBlendBytes.byteLength,
        validation: {
          zeroExternalUris: true,
          zeroSymlinkEscapes: true,
          boundsFinite: true,
          dracoVerified: false,
          preservedNodeNames: order.preserveNodes ?? ["prop-crate"],
          animationClipsVerified: true,
          licenseProvenance: `pressmake-sandboxed-script:${(order.scriptSourceSha256 ?? "0".repeat(64)).slice(0, 16)}:strict-original`,
        },
        wallTimeMs: 12,
        reusedFromCache: false,
        warnings: [],
        completedAtIso: new Date().toISOString(),
      } satisfies BlenderAssetJobReceipt;
    },
  };

  const host = new StudioHost({ playtest: makePassingPlaytest(), blenderExecutor });
  try {
    await host.createProject({ targetDir, name: "Prov Test", engineId: "three-3d", skeletonId: "reedlight-post", autoBootstrapV1: false });
    const ctx = host["requireProject"]();
    const opsCtx = host["opsCtx"];
    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId)!;
    const isolated = await ctx.store.createIsolatedStagingFromSourceRev(sync.baselineSourceRev!);
    try {
      const scriptText = [
        "def build_crate():",
        "    width = PM_PARAMS['width']",
        "    bpy.ops.mesh.primitive_cube_add(size=width, location=(0, 0, width / 2))",
        "    bpy.context.object.name = 'prop-crate'",
        "build_crate()",
      ].join("\n");
      const inputPayload = Buffer.from(JSON.stringify({ trim: "gold" }));
      await writeFile(path.join(isolated.stagingWorkspace, "author_crate.py"), scriptText, "utf8");
      await writeFile(path.join(isolated.stagingWorkspace, "palette.json"), inputPayload);

      const producer = createStagedAssetProducer({
        host: opsCtx,
        ctx,
        workerEpoch: sync.workerEpoch,
        expectedCasVersion: sync.casVersion,
        ownsCandidate: () => true,
      });

      const job = await producer.produceAsset({
        track: "blender-managed",
        jobId: "job-crate-1",
        scriptPath: "author_crate.py",
        inputs: { palette: "palette.json" },
        params: { width: 1.2 },
        order: BlenderAssetJobOrderSchema.parse({
          jobId: "job-crate-1",
          slotId: "hero_crate",
          mode: "sandboxed-script",
          originMode: "strict-original",
          seed: 77,
          scriptSourceSha256: sha256Hex(scriptText),
          preserveNodes: ["prop-crate"],
        }),
      }, isolated.stagingWorkspace);

      expect(job.status).toBe("completed");
      const stagedInfo = producer.staged.get("hero_crate");
      expect(stagedInfo?.provenanceRelPath).toMatch(/^art-source\/blender-hero_crate\/v-[a-f0-9]{16}\/provenance\.json$/);
      expect(isOfflineArtSourcePath(stagedInfo!.provenanceRelPath!)).toBe(true);

      const provRaw = await readFile(path.join(isolated.stagingWorkspace, stagedInfo!.provenanceRelPath!), "utf8");
      expect(sha256Hex(provRaw)).toBe(stagedInfo!.provenanceSha256Hex);
      const prov = BlenderSourceProvenanceSchema.parse(JSON.parse(provRaw));
      expect(prov.origin).toBe("blender");
      expect(prov.seed).toBe(77);
      expect(prov.scriptRelPath).toBeTruthy();
      expect(isOfflineArtSourcePath(prov.scriptRelPath!)).toBe(true);
      expect(await readFile(path.join(isolated.stagingWorkspace, prov.scriptRelPath!), "utf8")).toBe(scriptText);
      expect(prov.scriptSourceSha256).toBe(sha256Hex(scriptText));
      expect(prov.params.actual).toEqual({ width: 1.2 });
      expect(prov.params.editable?.width).toMatchObject({ type: "number", value: 1.2 });
      expect(prov.inputs).toHaveLength(1);
      expect(isOfflineArtSourcePath(prov.inputs[0]!.relPath)).toBe(true);
      expect(prov.inputs[0]!.sha256Hex).toBe(sha256Hex(inputPayload));
      expect(await readFile(path.join(isolated.stagingWorkspace, prov.inputs[0]!.relPath))).toEqual(inputPayload);
      expect(prov.artifacts.primaryGlbSha256Hex).toBe(sha256Hex(glbBytes));
      expect(prov.artifacts.rawGlbSha256Hex).toBe(sha256Hex(rawGlbBytes));
      expect(prov.artifacts.rawBlendSha256Hex).toBe(sha256Hex(rawBlendBytes));
      expect(prov.preserveNodes).toContain("prop-crate");

      expect(stagedInfo?.scriptPath).toBe("author_crate.py");
      expect(await readdir(targetDir)).not.toContain("art-source");
      expect(ctx.assetProductionJobs!.getPersistedRecords().find(r => r.jobKey === job.jobKey)?.adopted).toBe(false);

      // checkStagedAssets passes intact, and rejects tampering with editable script, retained script, input, raw GLB/Blend, or provenance.json
      await expect(producer.checkStagedAssets(isolated.stagingWorkspace)).resolves.toBeUndefined();
      for (const rel of [
        "author_crate.py",
        "palette.json",
        prov.scriptRelPath!,
        prov.inputs[0]!.relPath,
        prov.artifacts.rawGlbRelPath!,
        prov.artifacts.rawBlendRelPath!,
      ]) {
        const file = path.join(isolated.stagingWorkspace, rel);
        const original = await readFile(file);
        await writeFile(file, "changed");
        await expect(producer.checkStagedAssets(isolated.stagingWorkspace)).rejects.toThrow(/source changed|provenance changed/i);
        await writeFile(file, original);
      }
      await expect(producer.checkStagedAssets(isolated.stagingWorkspace)).resolves.toBeUndefined();
      await writeFile(path.join(isolated.stagingWorkspace, stagedInfo!.provenanceRelPath!), provRaw + " ");
      await expect(producer.checkStagedAssets(isolated.stagingWorkspace)).rejects.toThrow(/provenance changed/i);
      await writeFile(path.join(isolated.stagingWorkspace, stagedInfo!.provenanceRelPath!), provRaw);

      // Tri-state provenance check: legacy missing provenance -> insufficient_provenance, stripping bound provenance -> mismatch (anti-downgrade!)
      const slotAdoptions = JSON.parse(await readFile(path.join(isolated.stagingWorkspace, "assets/slot-adoptions.json"), "utf8"));
      const boundSlot = slotAdoptions.slots.hero_crate;
      const legacySlot = { ...boundSlot, provenanceRelPath: undefined, provenanceSha256Hex: undefined, scriptPath: undefined };
      const diskRead = (rel: string) => readFile(path.join(isolated.stagingWorkspace, rel)).catch(() => null);
      const diskMatch = async (rel: string, expected: string) => {
        const b = await diskRead(rel);
        return Boolean(b && sha256Hex(b) === expected.toLowerCase());
      };
      expect((await verifyBlenderSlotProvenance(boundSlot, diskRead, diskMatch, { job })).status).toBe("verified");
      expect((await verifyBlenderSlotProvenance(legacySlot, diskRead, diskMatch)).status).toBe("insufficient_provenance");
      expect((await verifyBlenderSlotProvenance(legacySlot, diskRead, diskMatch, { previousSlot: boundSlot })).status).toBe("mismatch");

      const changedProof = async (value: unknown, comparePrior = false) => {
        const replacement = Buffer.from(JSON.stringify(value));
        return (await verifyBlenderSlotProvenance(
          { ...boundSlot, provenanceSha256Hex: sha256Hex(replacement) },
          async rel => rel === boundSlot.provenanceRelPath ? replacement : diskRead(rel),
          diskMatch, { job, ...(comparePrior ? { previousSlot: boundSlot } : {}) },
        )).status;
      };
      expect(await changedProof({ ...prov, seed: prov.seed + 1 }, true)).toBe("mismatch");
      expect(await changedProof({ ...prov, scriptRelPath: undefined, scriptSourceSha256: undefined })).toBe("mismatch");
      expect(await changedProof({ ...prov, inputs: [] })).toBe("mismatch");
      expect(await changedProof({ ...prov, artifacts: { ...prov.artifacts, primaryGlbSha256Hex: "0".repeat(64) } })).toBe("mismatch");
      expect(await changedProof({ ...prov, artifacts: { ...prov.artifacts,
        lodEntries: [{ ...prov.artifacts.lodEntries[0], triangleCount: 999 }] } })).toBe("mismatch");
      expect((await verifyBlenderSlotProvenance(boundSlot, diskRead, diskMatch,
        { job: { ...job, rawHashes: {} } })).status).toBe("mismatch");
      const manager = ctx.assetProductionJobs!;
      const saved = manager.getPersistedRecords();
      const mock = vi.spyOn(manager, "getPersistedRecords").mockReturnValue(saved.map(record =>
        ({ ...record, assetReceipt: { ...record.assetReceipt!, lodEntries: [] } })));
      try {
        await expect(producer.checkStagedAssets(isolated.stagingWorkspace)).rejects.toThrow(/receipt/i);
      } finally {
        mock.mockRestore();
      }

      // Manifest tri-state: unbound legacy -> insufficient_provenance; previously bound but stripped -> mismatch; matching -> verified.
      expect(verifyManifestSlotBinding(undefined, boundSlot)).toBe("insufficient_provenance");
      expect(verifyManifestSlotBinding(undefined, boundSlot, { wasManifestBound: true })).toBe("mismatch");
      expect(verifyManifestSlotBinding({
        kind: "model3d",
        adoptedPath: boundSlot.primaryGlbRelPath,
        adoptedHash: sha256Hex(glbBytes),
      }, boundSlot, { wasManifestBound: true })).toBe("verified");

      // AssetStageReceipt tri-state: missing receipt -> insufficient_provenance; un-adopted production receipt -> verified when requireAdopted=false, mismatch when requireAdopted=true.
      expect(verifyAssetStageReceipt({ ...job, assetReceipt: undefined }, 10, { requireAdopted: true })).toBe("insufficient_provenance");
      expect(verifyAssetStageReceipt(job, 10, { requireAdopted: false })).toBe("verified");
      expect(verifyAssetStageReceipt(job, 10, { requireAdopted: true })).toBe("mismatch");

      // #111 LOD0-only preview provenance (no rawGlbRelPath / rawBlendRelPath) still verifies cleanly.
      const previewProvObj = BlenderSourceProvenanceSchema.parse({
        ...prov,
        artifacts: {
          primaryGlbRelPath: prov.artifacts.primaryGlbRelPath,
          primaryGlbSha256Hex: prov.artifacts.primaryGlbSha256Hex,
          lodEntries: prov.artifacts.lodEntries,
          artifactDigestHex: prov.artifacts.artifactDigestHex,
        },
      });
      const previewProvBytes = Buffer.from(JSON.stringify(previewProvObj));
      const previewProvRel = "art-source/blender-hero_crate/v-preview0000000000/provenance.json";
      const previewSlot = {
        ...boundSlot,
        provenanceRelPath: previewProvRel,
        provenanceSha256Hex: sha256Hex(previewProvBytes),
      };
      const previewJob = {
        ...job,
        rawHashes: undefined,
        blenderReceipt: { ...job.blenderReceipt!, rawGlbRelPath: undefined, rawBlendRelPath: undefined },
      };
      expect(
        (await verifyBlenderSlotProvenance(
          previewSlot,
          async (rel) => (rel === previewProvRel ? previewProvBytes : diskRead(rel)),
          diskMatch,
          { job: previewJob },
        )).status,
      ).toBe("verified");
    } finally {
      await isolated.cleanup();
    }
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("verifyReplacedSlotUsage checks only target replaced slots and distinguishes stale hash vs occlusion/missing sample", async () => {
  const hashA1 = "1".repeat(64);
  const hashA2 = "2".repeat(64);
  const hashB1 = "3".repeat(64);
  const jobKeyA1 = "a".repeat(64);
  const jobKeyA2 = "b".repeat(64);
  const jobKeyB1 = "c".repeat(64);
  const priorAdoptions = JSON.stringify({
    schemaVersion: 1,
    slots: {
      slot_a: {
        slotId: "slot_a",
        jobId: "j-a1",
        jobKey: jobKeyA1,
        track: "blender-managed",
        outputRelDir: `assets/blender/jobs/slot_a/${jobKeyA1}`,
        artifactDigestHex: "d".repeat(64),
        primaryGlbRelPath: `assets/blender/jobs/slot_a/${jobKeyA1}/slot_a_lod0.glb`,
        entries: [{ lodTier: "near-0-30m", glbRelPath: `assets/blender/jobs/slot_a/${jobKeyA1}/slot_a_lod0.glb`, glbSha256Hex: hashA1 }],
        adoptedAtIso: new Date().toISOString(),
      },
      slot_b: {
        slotId: "slot_b",
        jobId: "j-b1",
        jobKey: jobKeyB1,
        track: "blender-managed",
        outputRelDir: `assets/blender/jobs/slot_b/${jobKeyB1}`,
        artifactDigestHex: "e".repeat(64),
        primaryGlbRelPath: `assets/blender/jobs/slot_b/${jobKeyB1}/slot_b_lod0.glb`,
        entries: [{ lodTier: "near-0-30m", glbRelPath: `assets/blender/jobs/slot_b/${jobKeyB1}/slot_b_lod0.glb`, glbSha256Hex: hashB1 }],
        adoptedAtIso: new Date().toISOString(),
      },
    },
    updatedAtIso: new Date().toISOString(),
  });

  const ctx = {
    canonicalWorkspaceDir: "/tmp/nonexistent-project",
    projectSessionId: "sess-1",
    project: { projectId: "proj-1", engineId: "three-3d" },
    store: { readSourceFile: async () => Buffer.from(priorAdoptions) },
    assetProductionJobs: {
      getPersistedRecords: () => [{
        jobKey: jobKeyA2,
        slotId: "slot_a",
        track: "blender-managed",
        entries: [{ lodTier: "near-0-30m", glbRelPath: `assets/blender/jobs/slot_a/${jobKeyA2}/slot_a_lod0.glb`, glbSha256Hex: hashA2 }],
      }],
    },
  } as unknown as OpenProjectSession;
  const host = { getActiveProject: () => ctx, assertNotClosing: () => {} } as unknown as StudioHostOpsContext;
  const producer = createStagedAssetProducer({
    host,
    ctx,
    workerEpoch: 1,
    expectedCasVersion: 1,
    initialStaged: new Map([["slot_a", { jobKey: jobKeyA2, token: "rb_1", blenderJobReceipts: [] }]]),
    ownsCandidate: () => true,
  });

  const baseline = {
    sceneAudit: {
      viewports: [
        { viewportId: "desktop", probeDetected: true, visibleModelHashes: [hashA1, hashB1] },
        { viewportId: "mobile", probeDetected: true, visibleModelHashes: [hashA1, hashB1] },
      ],
    },
  } as unknown as import("@pressmake/protocol").PlaytestEvidence;

  // 1. Both viewports load new hashA2; un-replaced slot_b is NOT visible -> passes because only target slot_a is checked!
  const verified = await producer.verifyReplacedSlotUsage("rev-1", baseline, {
    sceneAudit: {
      viewports: [
        { viewportId: "desktop", probeDetected: true, visibleModelHashes: [hashA2] },
        { viewportId: "mobile", probeDetected: true, visibleModelHashes: [hashA2] },
      ],
    },
  } as unknown as import("@pressmake/protocol").PlaytestEvidence);
  expect(verified).toMatchObject({ status: "verified", checkedSlots: ["slot_a"], gaps: [] });

  // 2. Desktop loads new hashA2, mobile STILL renders stale hashA1 -> stale_model_loaded!
  const stale = await producer.verifyReplacedSlotUsage("rev-1", baseline, {
    sceneAudit: {
      viewports: [
        { viewportId: "desktop", probeDetected: true, visibleModelHashes: [hashA2] },
        { viewportId: "mobile", probeDetected: true, visibleModelHashes: [hashA1] },
      ],
    },
  } as unknown as import("@pressmake/protocol").PlaytestEvidence);
  expect(stale.status).toBe("stale_model_loaded");
  expect(stale.gaps).toMatchObject([{
    status: "stale_model_loaded",
    slotId: "slot_a",
    viewport: "mobile",
    observedStaleHashes: [hashA1],
  }]);

  const nextViews = (mobile: string[]) => ({
    sceneAudit: { viewports: [
      { viewportId: "desktop", probeDetected: true, visibleModelHashes: [hashA2] },
      { viewportId: "mobile", probeDetected: true, visibleModelHashes: mobile },
    ] },
  } as unknown as import("@pressmake/protocol").PlaytestEvidence);
  expect((await producer.verifyReplacedSlotUsage("rev-1", baseline, nextViews([hashA2, hashA1]))).status)
    .toBe("stale_model_loaded");
  expect((await producer.verifyReplacedSlotUsage("rev-1", undefined, {} as typeof baseline)).status)
    .not.toBe("verified");
  const otherArtifact = { ...nextViews([]), artifactDigestHex: "f".repeat(64), sceneAudit: undefined,
    visualAssessment: { artifactDigestHex: "e".repeat(64), sceneAudit: nextViews([hashA2]).sceneAudit } } as typeof baseline;
  expect((await producer.verifyReplacedSlotUsage("rev-1", baseline, otherArtifact)).status)
    .toBe("observation_missing");

  const taggedMobile = (slotId: string, hash: string) => {
    const ev = nextViews([hash]);
    ev.sceneAudit!.viewports[1]!.visibleModelSlots = [{ slotId, hash }];
    return ev;
  };
  expect((await producer.verifyReplacedSlotUsage("rev-1", baseline, taggedMobile("slot_b", hashA2))).status)
    .toBe("observation_missing");
  expect((await producer.verifyReplacedSlotUsage("rev-1", baseline, taggedMobile("slot_a", "9".repeat(64)))).status)
    .toBe("stale_model_loaded");
  // The new bytes are also used by slot_b. Hash-only evidence cannot identify the draw.
  const shared = JSON.parse(priorAdoptions);
  shared.slots.slot_b.entries[0].glbSha256Hex = hashA2;
  const sharedRead = vi.spyOn(ctx.store, "readSourceFile").mockResolvedValue(JSON.stringify(shared));
  try {
    expect((await producer.verifyReplacedSlotUsage("rev-1", baseline, nextViews([hashA2]))).status)
      .toBe("observation_missing");
    const tagged = taggedMobile("slot_a", hashA2);
    tagged.sceneAudit!.viewports[0]!.visibleModelSlots = [{ slotId: "slot_a", hash: hashA2 }];
    expect((await producer.verifyReplacedSlotUsage("rev-1", baseline, tagged)).status).toBe("verified");
  } finally {
    sharedRead.mockRestore();
  }

  // 3. Desktop loads new hashA2, mobile is occluded (neither old nor new hash seen) -> observation_missing (NOT stale_model_loaded!).
  const occluded = await producer.verifyReplacedSlotUsage("rev-1", baseline, {
    sceneAudit: {
      viewports: [
        { viewportId: "desktop", probeDetected: true, visibleModelHashes: [hashA2] },
        { viewportId: "mobile", probeDetected: true, heroOcclusionRatio: 0.75, visibleModelHashes: [] },
      ],
    },
  } as unknown as import("@pressmake/protocol").PlaytestEvidence);
  expect(occluded.status).toBe("observation_missing");
  expect(occluded.gaps).toMatchObject([{
    status: "observation_missing",
    slotId: "slot_a",
    viewport: "mobile",
    missingReason: "occluded",
  }]);
});
