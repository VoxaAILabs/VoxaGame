import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it, expect, vi } from "vitest";
import {
  BlenderAssetJobOrderSchema,
  BlenderSourceProvenanceSchema,
  CreationJobReceiptSchema,
  LiveStageProgressSnapshotSchema,
  isOfflineArtSourcePath,
  type BlenderAssetExecutor,
  type BlenderAssetJobReceipt,
  type BlenderCapabilityReport,
  type CodingSession,
  type LiveStageProgressSnapshot,
  type SessionSnapshot,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { generateProceduralGlbBuffer } from "@pressmake/core";
import { StudioHost } from "../index.js";
import { loadCreationJobReceipt, saveCreationJobReceipt } from "../director/creation-job.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";
import {
  createStagedAssetProducer,
  hasPublishedRefinement,
  progressMatchesRevisionArtifact,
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

it("progressMatchesRevisionArtifact validates artifact digest provenance across stageReceipts and runs", () => {
  const v1Digest = "1".repeat(64);
  const v2Digest = "2".repeat(64);
  const v9Digest = "9".repeat(64);

  // Active in-progress job before any artifact digest is sealed remains unaffected.
  expect(progressMatchesRevisionArtifact({ stageReceipts: [], runs: [] }, v1Digest)).toBe(true);
  expect(progressMatchesRevisionArtifact({ stageReceipts: [{}] }, undefined)).toBe(true);

  // Case-insensitive match against stageReceipts or runs.
  expect(
    progressMatchesRevisionArtifact(
      { stageReceipts: [{ artifactDigestHex: v1Digest }, { artifactDigestHex: v2Digest.toUpperCase() }] },
      ` ${v2Digest} `,
    ),
  ).toBe(true);
  expect(
    progressMatchesRevisionArtifact(
      { stageReceipts: [{}], runs: [{ artifactDigestHex: v2Digest }] },
      v2Digest,
    ),
  ).toBe(true);

  // Mismatched or missing target digest is rejected once any digest exists.
  expect(
    progressMatchesRevisionArtifact(
      { stageReceipts: [{ artifactDigestHex: v1Digest }, { artifactDigestHex: v2Digest }] },
      v9Digest,
    ),
  ).toBe(false);
  expect(
    progressMatchesRevisionArtifact(
      { stageReceipts: [{ artifactDigestHex: v1Digest }] },
      undefined,
    ),
  ).toBe(false);
});

it("keeps CreationJobReceipt scoped to creation revisions on post-creation edits and heals pre-corrupted legacy projects", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-stale-47m-host-"));
  const projectDir = path.join(root, "ocean-voyage");
  let turnCounter = 0;

  const makeBlankSession = (): CodingSession => {
    const snap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "mock",
      provider: "mock",
      modelId: "mock-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: "leaf-1",
      savedAt: new Date().toISOString(),
    };
    return {
      adapterKind: "mock",
      async run(runReq) {
        const version = ++turnCounter;
        await mkdir(path.join(runReq.workspaceDir, "src"), { recursive: true });
        await writeFile(
          path.join(runReq.workspaceDir, "src", "main.ts"),
          `export const OCEAN_BUILD = "v${version}";\n`,
          "utf8",
        );
        await writeFile(
          path.join(runReq.workspaceDir, "design-constraints.json"),
          JSON.stringify(
            {
              schemaVersion: 1,
              gameTitle: `Ocean Voyage ${version}`,
              engineId: "three-3d",
              creatorRequest: "Build a 3D Three.js open ocean canoe game",
              coreFantasy: "Open ocean canoe exploration",
              coreLoop: "Paddle across waves and steer toward islands",
              keyChoices: ["Ride wave crests", "First-person camera toggle"],
              lockedRules: [],
              visualDirection: {
                palette: ["#0B1E38", "#38BDF8"],
                camera: "Dynamic third-person ocean chase camera",
                readabilityHierarchy: ["Canoe", "Ocean horizon"],
                uiSafeZones: "Top bar HUD",
                referenceAssetHashes: [],
              },
              audioDirection: {
                mood: "Ocean breeze",
                eventCues: ["paddle_splash"],
              },
              experienceProbe: {
                action: "Hold W to paddle forward",
                expected: "Canoe advances across the ocean",
                desktop: [{ type: "key", code: "KeyW", holdMs: 250 }],
                mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
              },
              updatedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
          "utf8",
        );
        return {
          attemptId: runReq.attemptId,
          disposition: "settled",
          settled: true,
          cancelled: false,
          finalText: `Committed ocean revision ${version}.`,
          provider: "mock",
          modelId: "mock-model",
          inputTokens: version === 3 ? 8_720_656 : 0,
          outputTokens: version === 3 ? 21_504 : 0,
          costUsd: version === 3 ? 0.42 : 0,
          snapshot: snap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return snap;
      },
      async restore() {},
    };
  };

  const makeBlankPlaytest = (): import("@pressmake/core").PlaytestExecutor => {
    const base = makePassingPlaytest();
    return {
      suiteVersion: base.suiteVersion,
      async run(params) {
        const evidence = await base.run(params);
        return {
          ...evidence,
          ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
        };
      },
    };
  };

  const host = new StudioHost({
    playtest: makeBlankPlaytest(),
    codingSessionFactory: () => makeBlankSession(),
  });
  const emittedProgress: LiveStageProgressSnapshot[] = [];
  host.subscribe((ev) => {
    if (ev.event.type === "live_stage_progress") {
      emittedProgress.push(ev.event.snapshot);
    }
  });

  try {
    const opened = await host.createProject({
      targetDir: projectDir,
      name: "Ocean Voyage",
      engineId: "three-3d",
      skeletonId: "blank",
      autoBootstrapV1: false,
    });
    const ids = {
      projectId: opened.project.projectId,
      projectSessionId: opened.projectSessionId,
    };

    // Commit v1 (initial creation) and v2 (refinement deliverable).
    const v1 = await host.submitAgentTurn({
      ...ids,
      prompt: "Build a 3D Three.js open ocean canoe game",
      expectedRevision: 0,
      expectedCasVersion: opened.pointers.casVersion,
    });
    expect(v1.committed, v1.errorMessage).toBe(true);
    await host.awaitCreationReview();

    const afterV1 = await host.getProjectState();
    const v2 = await host.submitAgentTurn({
      ...ids,
      prompt: "Refine ocean reflections and horizon lighting",
      expectedRevision: afterV1.pointers.previewRev!,
      expectedCasVersion: afterV1.pointers.casVersion,
    });
    expect(v2.committed, v2.errorMessage).toBe(true);

    // Seed a completed v1->v2 CreationJobReceipt matching the real 47m 9s / 391 steps / 20.2M tokens job.
    const startedAtIso = "2026-12-18T05:35:32.426Z";
    const endedAtIso = "2026-12-18T06:22:42.212Z"; // 2,829,786 ms = 47m 9s
    const v1Digest = v1.revision!.artifactDigestHex;
    const v2Digest = v2.revision!.artifactDigestHex;
    const creationJob = CreationJobReceiptSchema.parse({
      schemaVersion: 1,
      jobId: "job-v1-v2-ocean",
      projectId: ids.projectId,
      promptSha256: sha256Hex("Build a 3D Three.js open ocean canoe game"),
      originalPrompt: "Build a 3D Three.js open ocean canoe game",
      hardConstraints: [],
      stage: "deliverable",
      playabilityVerified: true,
      visualReviewStatus: "visual_passed",
      activeDraftRevision: 2,
      deliverableRevision: 2,
      refinementRound: 1,
      maxRefinementRounds: 3,
      refinementRoundsCompleted: 1,
      unmetRequirements: [],
      openDefects: [],
      depthMode: "auto-refine",
      startedAtIso,
      endedAtIso,
      stageReceipts: [
        {
          stage: "bootstrap-playable",
          status: "completed",
          assignedProviderId: "openai",
          assignedModelId: "gpt-5.4",
          actualProviderId: "openai",
          actualModelId: "gpt-5.4",
          stepCount: 177,
          inputTokens: 13_538_206,
          outputTokens: 43_733,
          wallTimeMs: 1_756_200,
          artifactDigestHex: v1Digest,
          updatedAtIso: "2026-12-18T06:05:32.000Z",
        },
        {
          stage: "targeted-refinement",
          status: "completed",
          outcome: "visual_passed",
          assignedProviderId: "openai",
          assignedModelId: "gpt-5.4",
          actualProviderId: "openai",
          actualModelId: "gpt-5.4",
          stepCount: 214,
          inputTokens: 6_615_252,
          outputTokens: 19_786,
          wallTimeMs: 929_000,
          artifactDigestHex: v2Digest,
          updatedAtIso: endedAtIso,
        },
      ],
      runs: [
        {
          stage: "bootstrap-playable",
          status: "completed",
          assignedProviderId: "openai",
          assignedModelId: "gpt-5.4",
          actualProviderId: "openai",
          actualModelId: "gpt-5.4",
          stepCount: 177,
          inputTokens: 13_538_206,
          outputTokens: 43_733,
          wallTimeMs: 1_756_200,
          artifactDigestHex: v1Digest,
          updatedAtIso: "2026-12-18T06:05:32.000Z",
        },
        {
          stage: "targeted-refinement",
          status: "completed",
          outcome: "visual_passed",
          assignedProviderId: "openai",
          assignedModelId: "gpt-5.4",
          actualProviderId: "openai",
          actualModelId: "gpt-5.4",
          stepCount: 214,
          inputTokens: 6_615_252,
          outputTokens: 19_786,
          wallTimeMs: 929_000,
          artifactDigestHex: v2Digest,
          updatedAtIso: endedAtIso,
        },
      ],
      updatedAt: endedAtIso,
    });
    await saveCreationJobReceipt(projectDir, creationJob);

    // Genuine v2 deliverable STILL returns the real 47m 9s / 391 steps / 20.2M tokens creation-job snapshot.
    const progressAtV2 = await host.getCreationJobProgress(ids);
    expect(progressAtV2).toMatchObject({
      jobId: "job-v1-v2-ocean",
      bestRevision: 2,
      elapsedMs: 2_829_786,
      stepCount: 391,
      totalTokens: 20_216_977,
      terminal: true,
    });
    host["requireProject"]().ledger.recordCreationProgress(ids.projectId, {
      ...progressAtV2!,
      gameplayRepair: { baselineRevision: 2, sourceRev: "d".repeat(64), quote: "Prior draft", localRetest: true },
    });
    // Older receipts can carry all usage and artifact provenance in runs.
    await saveCreationJobReceipt(projectDir, { ...creationJob, stageReceipts: [] });
    expect.soft(await host.getCreationJobProgress(ids)).toMatchObject({
      bestRevision: 2, stepCount: 391, totalTokens: 20_216_977,
    });
    await saveCreationJobReceipt(projectDir, creationJob);

    // 1. Follow-up user edit (v2 -> v3): MUST preserve activeDraftRevision=2, update machineChecks,
    //    strip deliverableRevision, emit ZERO live_stage_progress, leave creation_progress(v3).snapshot NULL,
    //    and return null from getCreationJobProgress at v3.
    emittedProgress.length = 0;
    const afterV2 = await host.getProjectState();
    const v3 = await host.submitAgentTurn({
      ...ids,
      prompt: "Fix distant ocean high-frequency shimmer",
      expectedRevision: afterV2.pointers.previewRev!,
      expectedCasVersion: afterV2.pointers.casVersion,
    });
    expect(v3.committed, v3.errorMessage).toBe(true);
    expect(v3.revision?.revision).toBe(3);

    const receiptAfterV3 = (await loadCreationJobReceipt(projectDir))!;
    expect(receiptAfterV3.activeDraftRevision).toBe(2);
    expect(receiptAfterV3.deliverableRevision).toBeUndefined();
    expect(receiptAfterV3.stage).toBe("stopped_with_gaps");
    expect(receiptAfterV3.machineChecks?.at(-1)).toMatchObject({
      revision: 3,
      artifactDigestHex: v3.revision!.artifactDigestHex,
    });
    expect(emittedProgress).toEqual([]);
    expect(await host.getCreationJobProgress(ids)).toBeNull();

    const ledgerPath = path.join(projectDir, ".pressmake", "ledger.sqlite");
    const dbInspect = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      const row = dbInspect
        .prepare(`SELECT snapshot FROM creation_progress WHERE project_id = ? AND revision = 3`)
        .get(ids.projectId) as { snapshot: string | null } | undefined;
      expect(row?.snapshot).toBeNull();
    } finally {
      dbInspect.close();
    }

    // 2. Simulate pre-corrupted legacy disk state (creation-job.json has activeDraftRevision=3 + v1/v2 digests,
    //    SQLite creation_progress row for v3 holds the forged v1->v2 snapshot, attempts has 825.9s for v3 & 0.1s for v1).
    await host.closeProject();
    await saveCreationJobReceipt(projectDir, {
      ...receiptAfterV3,
      activeDraftRevision: 3,
      updatedAt: "2026-12-18T13:31:57.060Z",
    });

    const v3Digest = v3.revision!.artifactDigestHex;
    const v3EvidenceId = v3.revision!.evidenceId;
    const forgedSnapshot = LiveStageProgressSnapshotSchema.parse({
      jobId: "job-v1-v2-ocean",
      depthMode: "auto-refine",
      terminal: true,
      bestRevision: 3,
      casVersion: v3.publication!.casVersion,
      artifactDigestHex: v3Digest,
      evidenceId: v3EvidenceId,
      visualDeliveryStatus: "pending_visual_review",
      stepCount: 391,
      inputTokens: 20_153_458,
      outputTokens: 63_519,
      totalTokens: 20_216_977,
      elapsedMs: 2_829_786,
      estimatedCostUsd: 0,
      paused: false,
      resumable: false,
      activeAssetJobs: [],
      stageReceipts: creationJob.stageReceipts!,
      unmetRequirements: [],
    });

    const dbCorrupt = new DatabaseSync(ledgerPath);
    try {
      dbCorrupt
        .prepare(`UPDATE creation_progress SET snapshot = ? WHERE project_id = ? AND revision = 3`)
        .run(JSON.stringify(forgedSnapshot), ids.projectId);
      dbCorrupt
        .prepare(`UPDATE attempts SET started_at = ?, finished_at = ? WHERE project_id = ? AND committed_revision = 3`)
        .run("2026-12-18T13:18:11.091Z", "2026-12-18T13:31:56.991Z", ids.projectId);
      dbCorrupt
        .prepare(`UPDATE attempts SET started_at = ?, finished_at = ? WHERE project_id = ? AND committed_revision = 1`)
        .run("2026-12-18T13:00:00.000Z", "2026-12-18T13:00:00.100Z", ids.projectId);
    } finally {
      dbCorrupt.close();
    }

    const host2 = new StudioHost({
      playtest: makeBlankPlaytest(),
      codingSessionFactory: () => makeBlankSession(),
    });
    try {
      const reopened = await host2.openProject({ projectDir, autoBootstrapV1: false });
      const ids2 = {
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
      };

      // Even with corrupted creation-job.json (activeDraftRevision=3), artifact provenance rejects it -> null!
      expect(await host2.getCreationJobProgress(ids2)).toBeNull();

      // Remove creation-job.json to exercise SQLite creation_progress fallback -> ALSO rejected -> null!
      await rm(path.join(projectDir, ".pressmake", "creation-job.json"));
      expect(await host2.getCreationJobProgress(ids2)).toBeNull();

      // listRevisions / getRevision project real per-revision turnMetrics from attempts + cost_ledger!
      const rev3 = reopened.revisions.find((r) => r.revision === 3);
      const rev1 = reopened.revisions.find((r) => r.revision === 1);
      expect(rev3?.turnMetrics).toEqual({ durationSec: 825, totalTokens: 8_742_160 });
      expect(rev3?.turnMetrics?.stepCount).toBeUndefined();
      expect(rev1?.turnMetrics).toBeUndefined();

      // The original v2 snapshot has its publication CAS. Rollback advances CAS without
      // changing the artifact, while the legacy receipt still points to the later edit.
      await saveCreationJobReceipt(projectDir, { ...receiptAfterV3, activeDraftRevision: 3 });
      const rollback = await host2.submitRollback({
        ...ids2, targetRevision: 2, expectedRevision: 3, expectedCasVersion: reopened.pointers.casVersion,
      });
      expect(rollback.committed, rollback.errorMessage).toBe(true);
      const rolled = await host2.getProjectState();
      const restored = {
        bestRevision: 2, casVersion: rolled.pointers.casVersion, artifactDigestHex: v2Digest,
        evidenceId: v2.revision!.evidenceId, terminal: true, elapsedMs: 2_829_786,
        stepCount: 391, totalTokens: 20_216_977,
      };
      const rollbackProgress = await host2.getCreationJobProgress(ids2);
      expect.soft(rollbackProgress).toMatchObject(restored);
      expect(rollbackProgress?.gameplayRepair).toBeUndefined();
      await rm(path.join(projectDir, ".pressmake", "creation-job.json"));
      const history = await host2.getCreationJobProgress(ids2);
      expect.soft(history).toMatchObject(restored);
      expect(history?.gameplayRepair).toBeUndefined();
      const rolledDb = new DatabaseSync(ledgerPath);
      try {
        const update = rolledDb.prepare("UPDATE creation_progress SET snapshot=? WHERE project_id=? AND revision=2");
        for (const patch of [{ casVersion: reopened.pointers.casVersion }, { evidenceId: "other" }, { terminal: false }]) {
          update.run(JSON.stringify({ ...progressAtV2, ...patch }), ids2.projectId);
          expect(await host2.getCreationJobProgress(ids2)).toBeNull();
        }
        update.run(JSON.stringify(progressAtV2), ids2.projectId);
      } finally {
        rolledDb.close();
      }

      // An Art Bible save deliberately reuses both the artifact and evidence of v2.
      // Even a digest match cannot make this metadata revision a creation deliverable.
      await saveCreationJobReceipt(projectDir, creationJob);
      const metadata = await host2.updateArtDirection({
        ...ids2, expectedRevision: 2, expectedCasVersion: rolled.pointers.casVersion,
        artDirection: { presetId: "neon-cyber", stylePrompt: "Cyan ocean", paletteHex: ["#22D3EE"],
          lighting: "rim lighting", cameraStyle: "wide", avoidList: [] },
      });
      expect(metadata.committed, metadata.errorMessage).toBe(true);
      expect(metadata.revision).toMatchObject({ artifactSourceRev: v2.revision!.sourceRev, artifactDigestHex: v2Digest });
      const editRev = metadata.revision!.revision;
      await saveCreationJobReceipt(projectDir, { ...receiptAfterV3, activeDraftRevision: editRev });
      host2["requireProject"]().ledger.recordCreationProgress(ids2.projectId, {
        ...forgedSnapshot, bestRevision: editRev, casVersion: metadata.publication!.casVersion,
        evidenceId: metadata.revision!.evidenceId, artifactDigestHex: v2Digest,
      });
      expect.soft(await host2.getCreationJobProgress(ids2)).toBeNull();
      await rm(path.join(projectDir, ".pressmake", "creation-job.json"));
      expect(await host2.getCreationJobProgress(ids2)).toBeNull();
    } finally {
      await host2.close();
    }
  } finally {
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
