import { briefRequirements } from "./verification/visual-critic.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { runBlenderInSandbox, verifyBlenderOsSandbox, LocalCasStore, encodePngRgba, generateProceduralGlbBuffer, type PlaytestExecutor } from "@pressmake/core";
import {
  creationMediaPolicy,
  reviewFailure,
  PLAYTEST_SUITE_VERSION,
  AssetsManifestSchema,
  BlenderAssetJobOrderSchema,
  type BlenderAssetExecutor,
  type BlenderAssetJobReceipt,
  type SessionSnapshot,
  type BlenderCapabilityReport,
  PlaytestEvidenceSchema,
  StageExecutionReceiptSchema,
  type CodingRunRequest,
  type CodingSession,
  type LiveStageProgressSnapshot,
  type StageExecutionReceipt,
} from "@pressmake/protocol";
import { buildRefinementTurnPrompt } from "./director/fast-first-playable-director.js";
import { StageModelRouter } from "./director/stage-model-router.js";
import { saveCreationJobReceipt } from "./director/creation-job.js";
import { blenderStageContext } from "./host/creation-job-ops.js";
import { performancePreserved } from "./host/turn-helpers/agent-turn.js";
import {
  StudioHost,
  type AssetProductionJobSpec,
  type PersistedAssetJobRecord,
  loadCreationJobReceipt,
  makeInitialEmptySessionSnapshot,
  type SequencedStudioEvent,
} from "./index.js";

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makePassingPlaytest(): PlaytestExecutor {
  return {
    suiteVersion: PLAYTEST_SUITE_VERSION,
    async run(params) {
      const framesDir = path.join(params.evidenceOutputDir, "frames");
      await mkdir(framesDir, { recursive: true });
      const tracePath = path.join(params.evidenceOutputDir, "trace.json");
      await writeFile(tracePath, "{}", "utf8");
      const png = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(180) });
      const contactSheetPaths: string[] = [];
      const frameByVp = new Map<string, string>();
      for (const vp of params.profile.viewports) {
        const framePath = path.join(framesDir, `${vp.id}.png`);
        await writeFile(framePath, png);
        contactSheetPaths.push(framePath);
        frameByVp.set(vp.id, framePath);
      }
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${Math.random().toString(36).slice(2, 10)}`,
        artifactDigestHex: params.artifact.artifactDigestHex,
        testSuiteVersion: PLAYTEST_SUITE_VERSION,
        seed: params.seed,
        startSceneId: params.startSceneId,
        gameplayMode: params.profile.gameplayMode ?? "action",
        hookDetected: true,
        ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
        verificationTrack: "full_gate",
        playabilityStatus: "verified",
        visualGateMode: params.profile.visualGateMode ?? "visual-review-v2",
        visualDeliveryStatus: "pending_visual_review",
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: params.profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: params.profile.viewports.flatMap((vp) =>
          [...new Set([...params.profile.mandatoryAssertions,
            ...(params.profile.experienceProbe ? ["representative_action_replayed"] : [])])].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frameByVp.get(vp.id),
          })),
        ),
        contactSheetPaths,
        tracePath,
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 15,
        createdAt: new Date().toISOString(),
      });
    },
  };
}

const [blenderSpec, envSpec] = [
  {
    track: "blender-managed",
    jobId: "job-street-prop-real",
    label: "Street Prop Hero",
    order: {
      jobId: "job-street-prop-real",
      slotId: "street-lamp-hero",
      mode: "parametric-library",
      originMode: "strict-original",
      recipeId: "street-prop-hero",
      recipeParams: { heightMeters: 3.8, accentWarmth: 0.7 },
      seed: 20260417,
      lodTargets: {
        lod0MaxTris: 12000,
        lod1MaxTris: 4000,
        lod2MaxTris: 1200,
        preserveArticulatedNodes: true,
      },
      preserveNodes: ["Prop_Base", "Prop_Primary", "Prop_Detail"],
      wallClockLimitSec: 120,
      maxOutputBytes: 64 * 1024 * 1024,
      offlineOnly: true,
    },
  },
  {
    track: "zero-blender",
    jobId: "job-road-corridor-real",
    label: "Road Corridor",
    order: {
      orderId: "env-road-corridor-real",
      slotId: "tokyo-road-segment",
      archetype: "road-corridor",
      originMode: "strict-original",
      track: "zero-blender",
      seed: 20260417,
      dimensionsMeters: { width: 14, height: 1, depth: 40 },
      styleIntent: "wet asphalt neon tokyo corridor",
      colliderKind: "spline-ribbon",
      strictZeroExternalAssets: true,
    },
  },
] satisfies [AssetProductionJobSpec, AssetProductionJobSpec];

function road(slotId: string): AssetProductionJobSpec {
  return { ...envSpec, jobId: `job-${slotId}`, order: { ...envSpec.order, slotId, orderId: `env-${slotId}` } };
}

// Routing is fixed before execution. A failed capability probe must fail the Seatbelt job.
const seatbelt = process.env.PRESSMAKE_WAVE3E === "seatbelt" ||
  (process.env.PRESSMAKE_WAVE3E === undefined && process.platform === "darwin");

describe("Wave 3E — Real StudioHost production wiring E2E", () => {
  it.runIf(process.platform !== "darwin")("rejects unverified Blender work without publishing assets", async () => {
    const probe = await verifyBlenderOsSandbox({ executablePath: "blender" });
    expect(probe).toMatchObject({ sandboxMode: "library-only", verification: {
      platform: process.platform, engine: "none", denyNetwork: false, denySubprocess: false,
    } });
    const { host, dir, cleanup } = await blankProject();
    try {
      const loader = path.join(dir, "loader.py");
      await writeFile(loader, "");
      // Even a forged verified mode must be rejected before any executable starts.
      await expect(runBlenderInSandbox({
        executablePath: process.execPath, hostLoaderPath: loader, sandboxMode: "os-sandbox-verified",
        paths: { inputDir: path.join(dir, "input"), outputDir: path.join(dir, "output"), scratchDir: path.join(dir, "scratch") },
        wallClockLimitMs: 1000,
      })).rejects.toMatchObject({ code: "SANDBOX_ENFORCEMENT_FAILED", message: expect.stringContaining("unavailable on platform") });
      expect((await host.getProjectState()).pointers.previewRev).toBeNull();
      expect((await loadCreationJobReceipt(dir))?.blenderJobReceipts ?? []).toEqual([]);
    } finally {
      await cleanup();
    }
  });

  it.runIf(seatbelt)(
    "[Seatbelt] injects real createLocalBlenderExecutor() by default and executes Track B street-prop-hero + Track A road-corridor + disk SHA-256 + SQLite ledger CAS adoption & revert",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-wave3e-blender-e2e-"));
      const projectDir = path.join(root, "city-project");
      // Use DEFAULT StudioHost constructor — NO fake blenderExecutor, NO fake environmentCompiler, NO fake slotAdoptionHandler!
      const host = new StudioHost({
        playtest: makePassingPlaytest(),
      });
      try {
        const defaultBlender = host.getBlenderExecutor();
        expect(defaultBlender).toBeDefined();

        const created = await host.createProject({
          targetDir: projectDir,
          name: "Wave3E Real Blender E2E",
          engineId: "three-3d",
          skeletonId: "blank",
          autoBootstrapV1: false,
        });
        expect(created.pointers.casVersion).toBe(0);

        const cap = await defaultBlender!.probeCapabilities({ verifySandbox: true });
        expect(cap.available).toBe(true);
        expect(cap.gltfExporterAvailable).toBe(true);
        expect(cap.sandboxMode).toBe("os-sandbox-verified");

        const manager = await host.getAssetProductionJobManager();
        const batch = await manager.runBatch(
          [blenderSpec, envSpec],
          { adoptOnComplete: false, verifySandbox: true },
        );

        expect(batch.failedCount).toBe(0);
        expect(batch.completedCount + batch.reusedCacheCount).toBe(2);

        const blenderRecord = batch.records.find((r) => r.jobId === "job-street-prop-real");
        expect(blenderRecord).toBeDefined();
        expect(blenderRecord!.status === "completed" || blenderRecord!.status === "reused_cache").toBe(true);
        expect(blenderRecord!.outputRelDir).toMatch(/^assets\/blender\/jobs\/street-lamp-hero\/[a-f0-9]{64}$/);
        expect(blenderRecord!.outputRelDir).not.toContain(".pressmake");
        expect(blenderRecord!.blenderReceipt?.sandboxMode).toBe("os-sandbox-verified");
        expect(blenderRecord!.entries.length).toBeGreaterThanOrEqual(2);

        // Verify EVERY Track B GLB exists on disk inside assets/blender/jobs/... and SHA-256 matches
        for (const entry of blenderRecord!.entries) {
          expect(entry.glbRelPath.startsWith(`${blenderRecord!.outputRelDir}/`)).toBe(true);
          const absGlb = path.join(manager.candidateDir, entry.glbRelPath);
          await expect(readFile(path.join(projectDir, entry.glbRelPath))).rejects.toMatchObject({ code: "ENOENT" });
          const bytes = await readFile(absGlb);
          expect(bytes.byteLength).toBeGreaterThan(128);
          expect(sha256Hex(bytes)).toBe(entry.glbSha256Hex.toLowerCase());
        }

        const envRecord = batch.records.find((r) => r.jobId === "job-road-corridor-real");
        expect(envRecord).toBeDefined();
        expect(envRecord!.outputRelDir).toMatch(/^assets\/env\/jobs\/tokyo-road-segment\/[a-f0-9]{64}$/);
        expect(envRecord!.entries.length).toBeGreaterThanOrEqual(1);
        for (const entry of envRecord!.entries) {
          const absGlb = path.join(manager.candidateDir, entry.glbRelPath);
          await expect(readFile(path.join(projectDir, entry.glbRelPath))).rejects.toMatchObject({ code: "ENOENT" });
          const bytes = await readFile(absGlb);
          expect(sha256Hex(bytes)).toBe(entry.glbSha256Hex.toLowerCase());
        }

        // CAS guard: stale expectedCasVersion MUST fail without advancing SQLite ledger CAS
        expect(blenderRecord!.artifactDigestHex).toBeTruthy();
        const expectedDigest = blenderRecord!.artifactDigestHex!;
        const staleAdopt = await manager.adoptCompletedJob(blenderRecord!.jobKey, {
          expectedCasVersion: 99,
          expectedArtifactDigestHex: expectedDigest,
        });
        expect(staleAdopt.adopted).toBe(false);
        expect((await host.getProjectState()).pointers.casVersion).toBe(0);

        // Valid CAS adoption MUST persist assets/slot-adoptions.json and advance real SQLite ledger CAS (0 -> 1)
        const adopted = await manager.adoptCompletedJob(blenderRecord!.jobKey, {
          expectedCasVersion: 0,
          expectedArtifactDigestHex: expectedDigest,
        });
        expect(adopted.adopted, adopted.reason).toBe(true);
        expect(adopted.nextCasVersion).toBe(1);
        expect(adopted.rollbackToken).toBeTruthy();

        const stateAfterAdopt = await host.getProjectState();
        expect(stateAfterAdopt.pointers.casVersion).toBe(1);
        const adoptionsFile = JSON.parse(
          await readFile(path.join(projectDir, "assets", "slot-adoptions.json"), "utf8"),
        ) as { slots: Record<string, { primaryGlbRelPath: string; artifactDigestHex: string }> };
        expect(adoptionsFile.slots["street-lamp-hero"]).toBeDefined();
        expect(adoptionsFile.slots["street-lamp-hero"]!.artifactDigestHex).toBe(
          blenderRecord!.artifactDigestHex,
        );

        // Revert adopted slot cleanly via real SQLite CAS (1 -> 2)
        const reverted = await manager.revertAdoptedSlot("street-lamp-hero", {
          expectedCasVersion: 1,
        });
        expect(reverted.reverted, reverted.reason).toBe(true);
        expect(reverted.nextCasVersion).toBe(2);
        expect((await host.getProjectState()).pointers.casVersion).toBe(2);
        const adoptionsAfterRevert = JSON.parse(
          await readFile(path.join(projectDir, "assets", "slot-adoptions.json"), "utf8"),
        ) as { slots: Record<string, unknown> };
        expect(adoptionsAfterRevert.slots["street-lamp-hero"]).toBeUndefined();
      } finally {
        await host.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    120_000,
  );

  it("wires depthMode stageRouting, real-time onStageReceipt persistence, LiveStageProgressSnapshot events, pause/resume across restart, and in-flight cancelCreationJob", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pressmake-wave3e-stage-ctrl-"));
    const projectDir = path.join(root, "deep-rally");
    const observedRequests: CodingRunRequest[] = [];
    const emittedProgress: LiveStageProgressSnapshot[] = [];

    const holdState: { release?: () => void; entered?: () => void } = {};
    let holdNextTurn = false;

    const makeSessionFactory = () => {
      return ({
        onStageReceipt,
      }: {
        onStageReceipt?: (receipt: StageExecutionReceipt) => void;
      }): CodingSession => {
        let snap = makeInitialEmptySessionSnapshot();
        return {
          adapterKind: snap.adapterKind,
          async run(req) {
            observedRequests.push(req);
            if (req.stageRouting) {
              await writeFile(path.join(req.workspaceDir, "src", "stage-output.ts"),
                `export const revision = ${req.nextRevision};`);
              const mainPath = path.join(req.workspaceDir, "src", "main.ts");
              await writeFile(
                mainPath,
                `${await readFile(mainPath, "utf8")}\nconsole.info("stage-revision", ${req.nextRevision});\n`,
              );
            }
            if (holdNextTurn) {
              holdNextTurn = false;
              holdState.entered?.();
              await new Promise<void>((resolve, reject) => {
                const onAbort = () => reject(new DOMException("Turn cancelled", "AbortError"));
                if (req.signal?.aborted) {
                  onAbort();
                  return;
                }
                req.signal?.addEventListener("abort", onAbort, { once: true });
                holdState.release = () => {
                  req.signal?.removeEventListener("abort", onAbort);
                  resolve();
                };
              });
            }
            const receipt: StageExecutionReceipt | undefined = req.stageRouting
              ? StageExecutionReceiptSchema.parse({
                  stage: req.stageRouting.stage,
                  status: "pending",
                  assignedProviderId: "openai",
                  assignedModelId: "gpt-5.4",
                  actualProviderId: "openai",
                  actualModelId: "gpt-5.4",
                  inputTokens: 1200,
                  outputTokens: 450,
                  estimatedCostUsd: 0.042,
                  wallTimeMs: 1850,
                  updatedAtIso: new Date().toISOString(),
                })
              : undefined;
            if (receipt) {
              onStageReceipt?.(receipt);
            }
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Built playable rally slice",
              inputTokens: 1200,
              outputTokens: 450,
              costUsd: 0.042,
              provider: "openai",
              modelId: "gpt-5.4",
              snapshot: snap,
              ...(receipt ? { stageReceipt: receipt } : {}),
            };
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return snap;
          },
          async restore(next) {
            snap = next;
          },
        };
      };
    };

    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      codingSessionFactory: makeSessionFactory(),
    });
    const events: SequencedStudioEvent[] = [];
    host.subscribe((ev) => {
      events.push(ev);
      if (ev.event.type === "live_stage_progress") {
        emittedProgress.push(ev.event.snapshot);
      }
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Deep Stage Project",
        engineId: "phaser-2d",
        skeletonId: "pixel-dash",
        autoBootstrapV1: false,
      });
      const ids = {
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      };

      // 1. Default turn WITHOUT depthMode keeps single-provider path untouched (stageRouting === undefined)
      const v1 = await host.submitAgentTurn({
        ...ids,
        prompt: "Add crisp jump dust particles",
        expectedRevision: 0,
        expectedCasVersion: created.pointers.casVersion,
        turnToken: "turn-default-1",
      });
      expect(v1.committed, v1.errorMessage).toBe(true);
      expect(observedRequests[0]?.stageRouting).toBeUndefined();

      // 2. Deep turn WITH depthMode: "deep-aaa" injects stageRouting + boundedContext + blenderCapability + persists honest stage receipt
      const afterV1 = await host.getProjectState();
      const v2 = await host.submitAgentTurn({
        ...ids,
        prompt: "Build AAA Tokyo night street racer with wet reflections and hero vehicle",
        expectedRevision: afterV1.pointers.previewRev ?? 0,
        expectedCasVersion: afterV1.pointers.casVersion,
        depthMode: "deep-aaa",
        turnToken: "turn-deep-2",
      });
      expect(v2.committed, v2.errorMessage).toBe(true);

      const deepReq = observedRequests[1]!;
      expect(deepReq.stageRouting).toBeDefined();
      expect(deepReq.stageRouting!.depthMode).toBe("deep-aaa");
      expect(deepReq.stageRouting!.deepCreationBudget?.allowPauseResume).toBe(true);
      expect(deepReq.stageRouting!.boundedContextPrompt).toContain("Tokyo night street racer");
      expect(deepReq.stageRouting!.blenderCapability !== undefined ||
        deepReq.stageRouting!.blenderProbePending === true).toBe(true);

      // Verify receipt persisted on disk AND live_stage_progress event pushed
      const persisted = await loadCreationJobReceipt(projectDir);
      expect(persisted).not.toBeNull();
      expect(persisted!.depthMode).toBe("deep-aaa");
      expect(persisted!.stageReceipts?.length).toBeGreaterThanOrEqual(1);
      expect(persisted!.stageReceipts![0]).toMatchObject({
        status: "completed",
        actualProviderId: "openai",
        actualModelId: "gpt-5.4",
      });
      expect(emittedProgress.length).toBeGreaterThanOrEqual(2);
      const jobId = persisted!.jobId;

      // 3. Mismatched jobId MUST fail closed without mutating persisted state
      const wrongJobPause = await host.pauseCreationJob({
        ...ids,
        jobId: "job-wrong-id",
        reason: "Should fail",
      });
      expect(wrongJobPause.ok).toBe(false);
      expect((await loadCreationJobReceipt(projectDir))!.paused).not.toBe(true);

      // 4. Valid pauseCreationJob persists paused state & emits LiveStageProgressSnapshot
      const pauseAck = await host.pauseCreationJob({
        ...ids,
        jobId,
        reason: "Playtesting current build",
      });
      expect(pauseAck.ok).toBe(true);
      expect(pauseAck.paused).toBe(true);
      expect(pauseAck.resumable).toBe(true);
      expect(pauseAck.snapshot?.paused).toBe(true);
      expect(emittedProgress.at(-1)?.paused).toBe(true);

      // 5. Cross-restart recovery: close host completely, open fresh StudioHost on same directory
      await host.close();

      const host2 = new StudioHost({
        playtest: makePassingPlaytest(),
        codingSessionFactory: makeSessionFactory(),
      });
      const host2Progress: LiveStageProgressSnapshot[] = [];
      const resumedPublication = deferred();
      host2.subscribe((ev) => {
        if (ev.event.type === "live_stage_progress") {
          host2Progress.push(ev.event.snapshot);
          if (ev.event.snapshot.stageReceipts.some(r => r.stage === "bootstrap-playable" && r.status === "completed")) {
            resumedPublication.release();
          }
        }
      });
      try {
        const reopened = await host2.openProject({ projectDir, autoBootstrapV1: false });
        const ids2 = {
          projectId: reopened.project.projectId,
          projectSessionId: reopened.projectSessionId,
        };

        const loadedProgress = await host2.getCreationJobProgress(ids2);
        expect(loadedProgress).not.toBeNull();
        expect(loadedProgress!.jobId).toBe(jobId);
        expect(loadedProgress!.paused).toBe(true);
        expect(loadedProgress!.stageReceipts.length).toBeGreaterThanOrEqual(1);

        // Resume across restart preserves completed receipts & computes nextResumeStage
        const resumeAck = await host2.resumeCreationJob({ ...ids2, jobId });
        expect(resumeAck.ok).toBe(true);
        expect(resumeAck.paused).toBe(false);
        expect(resumeAck.nextResumeStage).toBe("bootstrap-playable");
        expect(resumeAck.snapshot?.activeStage).toBe(resumeAck.nextResumeStage);
        expect(resumeAck.snapshot?.stageReceipts).toContainEqual(expect.objectContaining({
          stage: resumeAck.nextResumeStage, status: "running",
        }));
        expect(host2Progress.at(-1)?.paused).toBe(false);

        expect(observedRequests.at(-1)?.stageRouting?.stage).toBe(resumeAck.nextResumeStage);
        await resumedPublication.wait;
        await vi.waitFor(async () => {
          const after = await host2.getProjectState();
          expect(after.activeTurn).toBeNull();
          expect(after.pointers.previewRev).toBe(3);
        });

        // 6. Cancel an IN-FLIGHT deep turn via cancelCreationJob -> aborts turn, awaits settlement, persists cancel receipt
        holdNextTurn = true;
        let markEntered!: () => void;
        const enteredPromise = new Promise<void>((resolve) => {
          markEntered = resolve;
        });
        holdState.entered = markEntered;
        const stateBeforeCancel = await host2.getProjectState();
        const inFlightTurn = host2.submitAgentTurn({
          ...ids2,
          prompt: "Continue deep refinement pass",
          expectedRevision: stateBeforeCancel.pointers.previewRev ?? 0,
          expectedCasVersion: stateBeforeCancel.pointers.casVersion,
          depthMode: "deep-aaa",
          turnToken: "turn-inflight-cancel",
        });
        await enteredPromise;

        const cancelAck = await host2.cancelCreationJob({
          ...ids2,
          jobId,
          turnToken: "turn-inflight-cancel",
          reason: "Creator kept playable draft",
        });
        expect(cancelAck.ok).toBe(true);
        expect(cancelAck.cancelled).toBe(true);
        expect(cancelAck.paused).toBe(false);
        expect(cancelAck.snapshot?.jobId).toBe(jobId);

        const turnRes = await inFlightTurn;
        expect(turnRes.committed).toBe(false);

        const afterCancelDisk = await loadCreationJobReceipt(projectDir);
        expect(afterCancelDisk!.stage).toBe("stopped_with_gaps");
        expect(afterCancelDisk!.paused).toBe(false);

        // Attempting to resume a cancelled job MUST fail closed (never fake success)
        const resumeCancelled = await host2.resumeCreationJob({ ...ids2, jobId });
        expect(resumeCancelled.ok).toBe(false);
        expect(cancelAck.resumable).toBe(false);
        expect(cancelAck.snapshot?.resumable).toBe(false);
        expect((await host2.pauseCreationJob({ ...ids2, jobId })).ok).toBe(false);
        expect((await host2.resumeCreationJob({ ...ids2, jobId })).ok).toBe(false);
        expect(await loadCreationJobReceipt(projectDir)).toEqual(afterCancelDisk);
      } finally {
        holdState.release?.();
        await host2.close();
      }
    } finally {
      holdState.release?.();
      await host.close().catch(() => {});
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});

const makeMockSession = (): CodingSession => {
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
      await writeFile(
        path.join(runReq.workspaceDir, "design-constraints.json"),
        JSON.stringify({
          schemaVersion: 1,
          gameTitle: "Committed Original",
          engineId: "three-3d",
          creatorRequest: "prompt" in runReq.command ? runReq.command.prompt : "Committed Original",
          coreFantasy: "Neon mountain rally racing",
          coreLoop: "Accelerate, drift corners, and beat the timer",
          keyChoices: ["Late apex drift", "Boost timing"],
          lockedRules: [],
          visualDirection: {
            palette: ["#0B1026", "#22D3EE"],
            camera: "Low rear-3/4 chase camera",
            readabilityHierarchy: ["Player car", "Wet track"],
            uiSafeZones: "Top bar HUD",
            referenceAssetHashes: [],
          },
          audioDirection: {
            mood: "Synthwave turbo",
            eventCues: ["engine_rev"],
          },
          experienceProbe: {
            action: "Hold W to accelerate forward",
            expected: "Car accelerates along the track",
            desktop: [{ type: "key", code: "KeyW", holdMs: 250 }],
            mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
          },
          updatedAt: new Date().toISOString(),
        }, null, 2),
        "utf8",
      );
      return {
        attemptId: runReq.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: "Built initial playable draft.",
        provider: "mock",
        modelId: "mock-model",
        inputTokens: 10,
        outputTokens: 10,
        costUsd: 0,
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

function deferred() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function blankProject(beforeRun?: (req: CodingRunRequest) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "wave3e-regression-"));
  const host = new StudioHost({
    playtest: makePassingPlaytest(),
    codingSessionFactory: () => {
      const session = makeMockSession();
      return {
        ...session,
        async run(req) {
          await beforeRun?.(req);
          await writeFile(path.join(req.workspaceDir, "src", "road.ts"), `export const road = ${req.nextRevision};`);
          const result = await session.run(req);
          return {
            ...result,
            ...(req.stageRouting ? { stageReceipt: StageExecutionReceiptSchema.parse({
              stage: req.stageRouting.stage, status: "completed", assignedProviderId: "mock",
              assignedModelId: "mock-model", actualProviderId: "mock", actualModelId: "mock-model",
              wallTimeMs: 10, updatedAtIso: new Date().toISOString(),
            }) } : {}),
          };
        },
      };
    },
  });
  const created = await host.createProject({
    targetDir: dir, name: "Rally", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false,
  });
  const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
  const submit = async () => {
    const { pointers } = await host.getProjectState();
    return host.submitAgentTurn({
      ...ids, expectedCasVersion: pointers.casVersion, expectedRevision: pointers.previewRev ?? 0,
      prompt: "Build a tactile neon mountain rally prototype with wet reflections.",
    });
  };
  const cleanup = async () => {
    await host.close();
    await rm(dir, { recursive: true, force: true });
  };
  return { host, dir, ids, submit, cleanup };
}

function visibleOutcomes(prompt: string) {
  return briefRequirements(prompt).map(({ id, text }) => ({
    sourceId: id, quote: text, kind: "visual", frames: ["Frame 1"],
    status: "seen", observation: "The main silhouette is visible against the horizon.",
  }));
}

// Exercise the built-in isolated author, not the onTargetedRefinementRound shortcut.
// Only the model replies and renderer observations are simulated. Build, asset jobs,
// evidence relocation, comparison, publication and project storage run on the real Host.
describe("Background refinement promotion", () => {
  it.each(["win", "second round", "repair", "CAS changed", "crash", "fatal", "cancelled", "unsettled", "no change", "bad build",
    "repair revision_changed", "repair workspace_changed", "repair failed", "repair late write",
    "prepared build failure", "head edit", "head pause", "head deep", "head plateau", "head floor", "head below floor", "head late drift", "head broken fallback",
    "head paced", "head missing timing", "head slow", "head required fps", "head fixed fps", "head split fps",
    "head preempt", "head revoked", "head budget", "head experience", "head lighting", "head lighting unresolved", "head lighting shader", "head lighting stale", "head cycle", "head recapture", "head slow tie",
    "probe retry", "probe promotion", "probe revoked", "probe superseded", "probe unknown", "probe exhausted", "probe legacy restart", "probe external edit",
    "head unchanged", "head win", "head loss", "head invalid", "head drift", "head before return",
    "tampered GLB", "source drift", "missing trace", "regression", "slow mobile", "critic offline",
    "single regression", "hard gap only", "timeout", "invalid frames", "invalid candidate review",
    "unavailable baseline", "transient baseline", "no comparison", "tie"])(
    "seals only verified improvements after a recovered tool failure (%s)", async scenario => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "w35-promotion-"));
      const withAssets = scenario === "win" || scenario === "second round";
      const fallback = scenario === "head broken fallback";
      const floor = scenario === "head floor" || scenario === "head below floor";
      const timingHead = ["head paced", "head slow"].includes(scenario);
      const preempt = scenario === "head preempt";
      const revoked = scenario === "head revoked";
      const budget = scenario === "head budget";
      let entered!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const experience = scenario === "head experience";
      const lighting = scenario.startsWith("head lighting");
      const shader = scenario === "head lighting shader" || scenario === "head lighting stale";
      const unresolved = scenario === "head lighting unresolved" || scenario === "head lighting stale";
      const needsEdit =
        preempt || revoked || budget || experience || lighting || timingHead ||
        floor ||
        scenario === "head split fps" ||
        scenario === "head edit" ||
        scenario === "head pause" ||
        scenario === "head cycle" ||
        scenario === "head unchanged" ||
        scenario === "head late drift";
      const continuous = scenario.startsWith("head ");
      const deep = scenario === "head deep" || scenario === "head plateau";
      const reviewedDigests = new Set<string>();
      const brief =
        (lighting ? "Use realistic lighting. " : "") +
        (scenario === "head required fps" || scenario === "head fixed fps"
          ? "Maintain 60 fps. "
          : scenario === "head split fps"
            ? "Maintain desktop 60 fps and mobile 30 fps. "
            : "") +
        "Make a stylized 3D diorama experience without external downloads or paid assets.\n" +
        "Keep motion readable and controls responsive. ".repeat(16).trim();
      const pushes: LiveStageProgressSnapshot[] = [];
      const selfChecks: string[] = [];
      let bootstrapCalls = 0;
      const badBuild = scenario === "bad build" || scenario === "prepared build failure";
      const rejectedRepair = scenario.startsWith("repair ");
      const shouldRetry = badBuild || rejectedRepair || ["slow mobile", "repair"].includes(scenario);
      let preparedDigest: string | undefined;
      const prepare = Three3DEngineAdapter.prototype.prepareCandidateWorkspace;
      const preparation = scenario === "prepared build failure" &&
        vi.spyOn(Three3DEngineAdapter.prototype, "prepareCandidateWorkspace").mockImplementation(async function (
          this: Three3DEngineAdapter, workspace: string,
        ) {
          await prepare.call(this, workspace);
          if (await readFile(path.join(workspace, "src/main.ts"), "utf8") !== "const broken =") return;
          await writeFile(path.join(workspace, "src/engine-only.ts"), "export const prepared = true;");
          preparedDigest = await new LocalCasStore(path.join(dir, ".pressmake", "cas")).computeSourceDigest(workspace);
        });
      const grants: Array<() => Promise<unknown>> = [];
      const retryToV2 = scenario === "probe promotion";
      const lastRound = scenario === "second round" || scenario === "head slow tie" || retryToV2 ? 2 : 1;
      const produced: PersistedAssetJobRecord[] = [];
      const authorBases: number[] = [];
      const commits: string[] = [];
      const settled: number[] = [];
      const deadlines: number[] = [];
      const reviewSizes: number[] = [];
      let reviewer = "blind-model";
      const beforeSeal: string[] = [];
      const pairs: number[][] = [];
      const playtest = makePassingPlaytest();
      const pass = playtest.run;
      const builds: string[] = [];
      const checkedGlbs: string[] = [];
      let headCaptures = 0;
      let editDuringInit = false;
      let pausedSource: string | undefined;
      let originalAuthor: CodingRunRequest | undefined;
      let stagingDir = "";
      playtest.run = async params => {
        const base = await pass(params);
        if (reviewSizes.length === 1 && !authorBases.length) headCaptures++;
        const digest = params.artifact.artifactDigestHex;
        builds.push(digest);
        for (const job of produced) {
          for (const lod of job.entries) {
            const bytes = await readFile(path.join(params.artifact.outDir, lod.glbRelPath));
            if (sha256Hex(bytes) === lod.glbSha256Hex) checkedGlbs.push(lod.glbRelPath);
          }
        }
        const captures = await Promise.all(params.profile.viewports.map(async vp => ({
          schemaVersion: 2, artifactDigestHex: digest, seed: params.seed, backend: "webgpu",
          viewport: { id: vp.id, width: vp.width, height: vp.height, dpr: 1 }, exposure: 1, qualityTier: "high",
          frames: await Promise.all(["clean_frame", "hud_frame", "hud_frame", "burst_frame"].map(async (kind, i) => {
            const id = vp.id + "-" + i;
            const image = encodePngRgba({ width: 2, height: 2,
              rgba: new Uint8Array(16).fill(builds.length * 20 + i + (vp.id === "mobile" ? 10 : 0)) });
            const file = path.join(params.evidenceOutputDir, "frames", id + ".png");
            await writeFile(file, scenario === "invalid frames" && builds.length === 2 ? Buffer.from("bad frame") : image);
            return { id, kind, cameraLabel: "gameplay-action", tick: i, timestampMs: i * 16,
              relPath: path.relative(params.evidenceBaseDir!, file).split(path.sep).join("/"), sha256Hex: sha256Hex(image) };
          })),
        })));
        let review;
        const request = params.experienceReviewRequest;
        if (experience && request) {
          expect(request.intent).toBe(brief);
          expect(request.audio).toBe("measure");
          expect(request.keyChoices).toContain("Boost timing");
          const views = await Promise.all(captures.map(async c => {
            const frames = await Promise.all(["before", "during", "after", "repeat"].map(async (role, i) => {
              const file = c.frames[i]!;
              const folder = path.join(params.evidenceOutputDir, "experience-abc");
              await mkdir(folder, { recursive: true });
              const name = path.join(folder, file.sha256Hex + ".png");
              await writeFile(name, await readFile(path.resolve(params.evidenceBaseDir!, file.relPath)));
              const ref = { path: path.relative(params.evidenceBaseDir!, name).split(path.sep).join("/"), sha256Hex: file.sha256Hex };
              return { ...ref, role, run: "primary", atMs: i * 30 - 10, uncertaintyMs: 1, tick: i, phase: "playing",
                changedFraction: i ? 0.5 : null, changes: [], events: [], crop: { ...ref, x: 0, y: 0, width: 2, height: 2 } };
            }));
            return {
              viewportId: c.viewport.id, width: c.viewport.width, height: c.viewport.height,
              action: base.experienceProbe!.action, expected: base.experienceProbe!.expected, frames,
              inputs: [{ run: "primary", atMs: 0, control: "input", step: 0 }],
              audio: { status: "measured", tracks: [], windows: [
                { channel: 0, atMs: 20, durationMs: 16, gapMs: 0, peak: 0.1, rms: 0.03, crossings: 3 },
              ] },
              findings: [{ aspect: "pacing", status: "concern", observation: "Recovery cue unclear", suggestion: "Replay the second action" }],
            };
          }));
          review = { version: 1, artifactDigestHex: digest, seed: base.seed, sceneId: base.startSceneId,
            intentDigestHex: sha256Hex(Buffer.from(brief)), views };
        }
        return PlaytestEvidenceSchema.parse({
          ...(review ? { experienceReview: review } : {}),
          ...base, visualReviewEvidence: captures.find(c => c.viewport.id === "desktop"), visualReviewManifests: captures,
          ...((scenario === "repair" || rejectedRepair) && builds.length === 2 ? {
            promotable: false, playabilityStatus: "failed",
            assertions: base.assertions.map((item, i) => i ? item : { ...item, passed: false, message: "Control blocked" }),
          } : {}),
          ...(scenario === "missing trace" && builds.length === 2 ? { tracePath: "evidence/missing.json" } : {}),
          sceneAudit: { schemaVersion: 2, passed: true, probeDetected: true, defects: [], blockingDefectCodes: [],
            warningDefectCodes: [], viewports: captures.map(c => ({
              schemaVersion: 2, viewportId: c.viewport.id, probeDetected: true, webgpuSubmittedFrames: 150,
              actionFrame: { tick: 0, sha256Hex: c.frames[0]!.sha256Hex }, worldLuminanceSpreadP95P10: 0.48,
              ...(lighting ? {
                activeLightCount: !shader && authorBases.length && !unresolved ? 2 : 0, environmentActive: !shader,
                roughnessLayers: !shader && authorBases.length && !unresolved ? 3 : 1,
                ...(shader ? { shadingSample: { custom: true, bakedOrTextured: false, interiorGradientRatio: 0.2 } } : {}),
                modelSurfaces: [{ mesh: "rim", material: "alloy", triangles: 80, positionSample: "af12",
                  bounds: [0, 0, 0.5, 0.5], sourceMaps: [], missingMaps: [], intent: "custom" }],
                shadowReceiverDeltaRatio: 0.03,
              } : {}),
              shadowMapEnabled: true, activeShadowLightCount: 1, visibleShadowCasterCount: 4, visibleShadowReceiverCount: 2,
              unlitOpaqueWorldMeshRatio: 0, unlitOpaqueWorldTriangleRatio: 0,
              repeatedPrimitiveDressingInstances: 0, texturedWorldSurfaceCount: 30,
            })) },
          gpuCapabilityProbe: { isSecureContext: true, hasNavigatorGpu: true, adapterInfoRedacted: false,
            isSoftwareFallback: false, confidence: "verified", requestedBackend: "webgpu", activeBackend: "webgpu", deviceLostCount: 0 },
          // Run 2 offscreen measurements must survive comparison to a clean 60 Hz draft.
          environments: base.environments.map(env => ({
            ...env,
            gameplayCanvasBackend: "webgpu" as const,
            frameTiming: {
              source: "webgpu-submit" as const,
              ...(builds.length === 1
                ? {
                    firstSceneFrameMs: 410, frameCount: 180, steadyIntervals: 170, over50ms: 0,
                    steadyP50Ms: 16.7, steadyP95Ms: 16.7, steadyP99Ms: 16.8,
                  }
                : env.viewportId === "mobile"
                  ? {
                      firstSceneFrameMs: 401.3, frameCount: 168, steadyIntervals: 163, over50ms: 1,
                      steadyP50Ms: 16.4, steadyP95Ms: 19.6, steadyP99Ms: scenario === "slow mobile" ? 80 : 42.4,
                    }
                  : {
                      firstSceneFrameMs: 468.5, frameCount: 177, steadyIntervals: 172, over50ms: 0,
                      steadyP50Ms: 16.7, steadyP95Ms: 19.2, steadyP99Ms: 39,
                    }),
              ...(scenario === "head paced" || scenario === "head required fps" ||
                (scenario === "head fixed fps" && !authorBases.length) ||
                (scenario === "head cycle" && authorBases.length > 0) ||
                ((scenario === "head slow" || scenario === "head slow tie") && reviewSizes.length === 1 && !authorBases.length)
                ? { steadyP50Ms: 33.3, steadyP95Ms: 35.6, steadyP99Ms: 80, over50ms: 20 }
                : {}),
              ...(scenario === "head split fps" && env.viewportId === "mobile"
                ? { steadyP50Ms: 33.3, steadyP95Ms: 35.6, steadyP99Ms: 68, over50ms: 2 }
                : {}),
              ...(scenario === "head missing timing" && builds.length >= 4 && env.viewportId === "mobile"
                ? { steadyIntervals: 4, steadyP50Ms: undefined }
                : {}),
              ...(scenario === "head recapture" && headCaptures === 1 && env.viewportId === "mobile"
                ? { steadyP99Ms: undefined } : {}),
            },
          })),
        });
      };
      const host = new StudioHost({
        playtest,
        ...(!deep ? { maxVisualRefinementRounds: scenario === "head before return" ? 0 : lastRound } : {}),
        ...(!withAssets || !seatbelt ? { blenderExecutor: null } : {}),
        visualCriticAdapter: {
          get modelId() { return reviewer; }, requiresDualViewport: scenario !== "single regression",
          async evaluateBlindFrames(packet) {
            if (retryToV2 && reviewSizes.length) {
              reviewer = "candidate-reviewer";
              beforeSeal.push((await loadCreationJobReceipt(dir))!.runs!.at(-1)!.status);
            }
            if (experience) {
              expect(packet.userPrompt).toContain("Additional host replay");
              expect(packet.userPrompt).toContain('"peak":0.1');
              expect(packet.userPrompt).not.toContain("Recovery cue unclear");
              expect(packet.userPrompt).not.toContain("experience-abc");
            }
            reviewSizes.push(packet.frames.length);
            reviewedDigests.add(packet.artifactDigestHex);
            if (scenario === "transient baseline" || (scenario === "hard gap only" && reviewSizes.length === 1)) {
              throw reviewFailure(Object.assign(new Error("/private/path-do-not-leak"), { code: "ENOENT" }), "scratch", Date.now());
            }
            const passed = deep
              ? reviewSizes.length === 8
              : fallback
                ? reviewSizes.length > 1
                : needsEdit
                  ? reviewSizes.length > 2
                  : continuous || scenario === "hard gap only" || reviewSizes.length > lastRound;
            if (scenario === "invalid candidate review" && passed) return {};
            if (scenario === "unavailable baseline" && reviewSizes.length <= 2) return {};
            const score = deep
              ? (passed ? 90 : 50 + (scenario === "head plateau" ? 2 : 4) * reviewSizes.length)
              : fallback
                ? (passed ? 90 : 61)
                : needsEdit
                  ? (passed ? 90 : reviewSizes.length === 1 ? 61 : 72)
                  : continuous && reviewSizes.length === 1
                    ? 84
                    : passed
                      ? 90
                      : reviewSizes.length === 1
                        ? 27
                        : 65;
            const geometry = floor && passed ? 69 : scenario === "head below floor" && reviewSizes.length === 2 ? 68 : score;
            return {
              dimensionScores: ["composition_spatial_depth", "geometry_proportion", "lighting_pbr_reflections",
                "atmosphere_color_cohesion", "motion_camera_craft", "gameplay_readability"]
                .map(dimension => ({
                  dimension,
                  score: dimension === "geometry_proportion" ? geometry : score,
                  rationale: "Shape and surface detail",
                })),
              overallScore: score, minCriticalScore: Math.min(score, geometry), confidence: 0.95,
              ...(shader && passed ? { lightingObservations: (unresolved ? packet.frames.slice(0, 1) : packet.frames).map(f => ({
                frame: f.slotLabel,
                shading: "Falloff on the curved rim", contact: "Grounding at the base", surface: "Broad and narrow highlights",
              })) } : {}),
              defects: passed && !floor ? [] : [{
                defectId: "street", severity: floor || lighting ? "major" : "blocker", dimension: "geometry_proportion",
                frameIds: ["Frame 1", "Frame 2"],
                observedProblem: needsEdit && reviewSizes.length === 2 ? "Visible split at the rim" : "Missing street lamps",
                regionHint: "Road",
                targetSlotOrModule: "street-lamp-hero", reproducibleCheck: "Look at the street",
              }],
              unmetUserRequirements: passed || needsEdit || fallback || deep ? [] : ["Detailed street lamps"],
              observations: visibleOutcomes(packet.originalPrompt),
              decision: passed && !floor ? "visual_passed" : scenario === "single regression" ? "rejected_regression" : "needs_targeted_refinement",
            };
          },
          ...(scenario === "no comparison" ? {} : { async compareBlindPairwise(packet) {
            pairs.push([packet.leftFrames.length, packet.rightFrames.length]);
            if (scenario === "critic offline") throw new Error("offline");
            if (scenario === "tie" || (scenario === "head slow tie" && pairs.length === 1)) {
              return { winner: "tie", scoreDelta: 0, rationale: "Equivalent quality" };
            }
            if (scenario === "CAS changed") {
              await writeFile(path.join(dir, "src/main.ts"), "// preserved user edit");
              const db = new DatabaseSync(path.join(dir, ".pressmake/ledger.sqlite"));
              try { db.exec("UPDATE projects SET cas_version=cas_version+1"); } finally { db.close(); }
            }
            if (scenario === "source drift") await writeFile(path.join(stagingDir, "src/unused.ts"), "// after verification");
            if (scenario === "head drift") {
              const db = new DatabaseSync(path.join(dir, ".pressmake/ledger.sqlite"));
              try { db.exec("UPDATE author_writers SET working_head=NULL"); } finally { db.close(); }
            }
            if (revoked) {
              const ctx = host["requireProject"]();
              const policy = creationMediaPolicy("No reference images");
              ctx.ledger.setCreatorMediaPolicy(ctx.project.projectId, policy, 1);
              ctx.project.mediaPolicy = policy;
            }
            const left = packet.presentedOrder[0] === (scenario === "regression" || scenario === "head loss" ? "A" : "B");
            return { winner: left ? "left" : "right", scoreDelta: left ? -12 : 12, rationale: "Better geometry" };
          } }),
        },
        codingSessionFactory: ({ produceStageAsset, initialSnapshot, playtestCandidate, playSession }) => {
          if (editDuringInit) writeFileSync(path.join(dir, "src/changed.ts"), "// external edit");
          const session = makeMockSession();
          return { ...session, async run(req) {
            if ((preempt || scenario === "probe superseded") && req.baseRevision && !req.stageRouting?.isolatedRefinement) {
              expect(req.userPrompt).not.toContain("iterationPlan");
              const main = path.join(req.workspaceDir, "src/main.ts");
              await writeFile(main, await readFile(main, "utf8") + "\nconsole.info('creator change');");
              return { attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
                finalText: "Edited", provider: "mock", modelId: "mock", inputTokens: 1, outputTokens: 1,
                costUsd: 0, snapshot: await session.exportSnapshot() };
            }
            if (continuous && req.stageRouting?.stage !== "targeted-refinement") {
              expect(req.stageRouting?.stage).toBe("bootstrap-playable");
              expect(req.stageRouting?.continuation).toBeUndefined();
              bootstrapCalls += 1;
              expect([req.systemPrompt, req.userPrompt, req.stageRouting?.boundedContextPrompt].join("\n").split(brief)).toHaveLength(2);
              expect(req.blockedMediaKinds).toContain("model3d");
              const result = await session.run(req);
              const main = path.join(req.workspaceDir, "src/main.ts");
              const design = path.join(req.workspaceDir, "design-constraints.json");
              const check = async () => {
                const checked = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
                expect(checked.promotable, checked.summary).toBe(true);
                selfChecks.push(checked.artifactDigestHex!);
              };
              const early = scenario === "head before return";
              await check();
              await writeFile(design, JSON.stringify({ ...JSON.parse(await readFile(design, "utf8")), gameTitle: "Intermediate" }));
              await writeFile(main, await readFile(main, "utf8") + "\nconsole.info('intermediate');");
              await check();
              if (!early) {
                await writeFile(design, JSON.stringify({ ...JSON.parse(await readFile(design, "utf8")), gameTitle: "Final Title" }));
                await writeFile(main, await readFile(main, "utf8") + "\nconsole.info('latest head');");
                await check();
                if (scenario === "head invalid" || fallback) await writeFile(main, "const broken =");
              }
              return { ...result, inputTokens: early ? 27 : 41, outputTokens: early ? 8 : 13,
                stageReceipt: StageExecutionReceiptSchema.parse({
                  stage: "bootstrap-playable", runId: "initial", status: "pending",
                  assignedProviderId: "mock", assignedModelId: "mock-model", wallTimeMs: 20,
                  attemptActions: early ? ["check", "write", "check"] : ["check", "write", "polish", "check"],
                  updatedAtIso: new Date().toISOString(),
                }) };
            }
            if (req.stageRouting?.stage !== "targeted-refinement") return session.run(req);
            if (scenario === "head pause" && !pausedSource) {
              pausedSource = req.baseSourceRev;
              const ack = await host.pauseCreationJob({ projectId: req.command.projectId, jobId: req.stageRouting.jobId });
              expect(ack.ok).toBe(true);
              expect(req.signal?.aborted).toBe(true);
              throw new Error("Paused before sending the author request");
            }
            if (scenario === "head pause") expect(req.baseSourceRev).toBe(pausedSource);
            authorBases.push(req.baseRevision!);
            if (scenario.startsWith("probe ") && (!retryToV2 || authorBases.length === 1)) {
              const blocked = authorBases.length === 1 && scenario !== "probe unknown";
              const diagnostic = "No private location available for the Codex isolation probe.";
              return { attemptId: req.attemptId, disposition: "failed", settled: false, cancelled: false,
                ...(blocked ? { refinementBlocker: "codex_isolation_unavailable" as const } : {}),
                finalText: "", errorMessage: diagnostic, provider: "codex-cli", modelId: "unknown",
                inputTokens: 0, outputTokens: 0, costUsd: 0, snapshot: await session.exportSnapshot(),
                stageReceipt: StageExecutionReceiptSchema.parse({
                  stage: "targeted-refinement", status: "failed", assignedProviderId: "codex-cli",
                  assignedModelId: "fixture", wallTimeMs: 20, runId: "probe-" + authorBases.length,
                  stepCount: 0, unmetNote: diagnostic, updatedAtIso: new Date().toISOString(),
                }) };
            }
            if (preempt) {
              entered();
              if (!req.signal?.aborted) await new Promise<void>(resolve => req.signal!.addEventListener("abort", () => resolve(), { once: true }));
              throw req.signal!.reason;
            }
            if (scenario === "head slow tie") {
              const source = await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8");
              expect(source).toContain("latest head");
              expect(source).not.toContain("refinement 1");
              expect(initialSnapshot).toBeUndefined();
              expect(req.userPrompt).toMatch(/draw cadence regressed.*16\.7.*33\.3/);
              expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("latest head");
            }
            if (scenario === "head required fps" || scenario === "head fixed fps") {
              expect(req.userPrompt).toContain("cannot verify the requested 60 fps");
              expect(await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8")).toContain("latest head");
              if (req.repairFeedback) expect(req.repairFeedback.summary).toContain("33.3");
            }
            if (deep) {
              expect(req.userPrompt).toContain('"iterationPlan"');
              expect(req.userPrompt).toContain('"openIssues"');
              const source = await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8");
              expect(source).toContain("latest head");
              expect(req.userPrompt).toContain(builds.at(-1)!);
              expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("latest head");
            }
            if (fallback) {
              expect(req.userPrompt).toContain(selfChecks[0]!);
              expect(await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8")).not.toContain("latest head");
            }
            if (needsEdit) {
              expect(initialSnapshot).toBeUndefined();
              expect(req.workspaceDir).not.toBe(dir);
              expect(await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8")).toContain("latest head");
              expect(req.userPrompt).toContain("Visible split at the rim");
              if (experience) {
                expect(req.userPrompt).toContain("Recovery cue unclear");
                expect(req.userPrompt).toContain("Replay the second action");
                expect(req.userPrompt).toContain('"status":"measured"');
                expect(req.userAttachments).toHaveLength(16);
                expect(req.userAttachments!.find(i => i.name === "Frame 9")?.dataUrl).toBe(req.userAttachments![0]!.dataUrl);
              }
              if (lighting) {
                expect(req.userPrompt).toContain('"assetReview"');
                const detail = req.userAttachments?.find(a => a.name === "Detail 1");
                expect(detail?.dataUrl).toBe("data:image/png;base64," + encodePngRgba({
                  width: 1, height: 1, rgba: new Uint8Array(4).fill(builds.length * 20),
                }).toString("base64"));
                expect(req.userPrompt).toMatch(/Lighting (gap|pending).*desktop/);
                expect(req.userPrompt).toMatch(/Lighting (gap|pending).*mobile/);
              }
              if (timingHead) {
                expect(req.userPrompt).toContain("presentation FPS unverified");
                expect(req.userPrompt).toContain(scenario === "head slow" ? "draw cadence regressed" : "Diagnostic only");
              }
              expect(req.userPrompt).toContain(selfChecks.at(-1)!);
              expect(req.userPrompt).toContain(JSON.stringify(brief));
              expect(req.blockedMediaKinds).toContain("model3d");
              expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("latest head");
              const uri = req.userAttachments![0]!.dataUrl!;
              expect(Buffer.from(uri.split(",")[1]!, "base64")).toEqual(encodePngRgba({
                width: 2, height: 2, rgba: new Uint8Array(16).fill(builds.length * 20),
              }));
            }
            if (req.repairFeedback) {
              expect(req.workspaceDir).toBe(stagingDir);
              expect(req.repairFeedback.round).toBe(1);
              expect(initialSnapshot?.creationStage).toBe("targeted-refinement");
              const store = new LocalCasStore(path.join(dir, ".pressmake", "cas"));
              const digest = await store.computeSourceDigest(req.workspaceDir);
              expect(req.repairFeedback.candidateSourceDigest).toBe(digest);
              if (preparation) {
                expect(preparedDigest).toMatch(/^[0-9a-f]{64}$/);
                expect(preparedDigest).not.toBe(digest);
                expect(await store.readSourceFile(digest, "src/engine-only.ts")).toBeNull();
              }
              expect(req.repairFeedback.details.filter(d => d.startsWith("candidateSourceDigest=")))
                .toEqual(["candidateSourceDigest=" + digest]);
              const archive = await loadCreationJobReceipt(dir);
              expect(archive?.refinementFailures?.at(-1)?.candidateSourceRev).toBe(digest);
              if (badBuild) {
                const archived = archive?.refinementFailures?.at(-1)?.error;
                for (const message of [archived, req.repairFeedback.summary]) {
                  expect(message).toMatch(/BUNDLE_ERROR \(src\/main\.ts:1:\d+\)/);
                  expect(message).not.toMatch(/pressmake-immutable-src|pm-compile-receipts/);
                }
              }
              expect(req.stageRouting.jobId).toBe(archive?.jobId);
              expect(req.stageRouting.projectSessionId).toBeTruthy();
              expect(req.stageRouting.projectSessionId).toBe(originalAuthor?.stageRouting?.projectSessionId);
              expect(req.stageRouting.jobId).toBe(originalAuthor?.stageRouting?.jobId);
              expect(req.baseSourceRev).toBe(originalAuthor?.baseSourceRev);
              expect(req.baseRevision).toBe(originalAuthor?.baseRevision);
              expect(req.command.expectedCasVersion).toBe(originalAuthor?.command.expectedCasVersion);
              expect(req.command.projectId).toBe(originalAuthor?.command.projectId);
              if (scenario === "repair") {
                expect(req.repairFeedback.summary).toContain("Control blocked");
                expect(req.repairFeedback.screenshotDataUrls?.length).toBeGreaterThan(0);
                expect(await readFile(path.join(stagingDir, "src/main.ts"), "utf8")).toContain("refinement 1");
                expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("refinement 1");
                await expect(grants[0]!()).rejects.toThrow(/ended/);
              }
            } else originalAuthor = req;
            grants.push(() => playtestCandidate!());
            expect(playSession).toBeTypeOf("function");
            expect(req.userAttachments?.length).toBeGreaterThan(2);
            expect(req.userPrompt).toContain("coreLoop");
            expect(req.userPrompt).toContain("src/main.ts");
            stagingDir = req.workspaceDir;
            deadlines.push(Date.parse(req.command.expiresAt) - Date.parse(req.command.createdAt));
            if (scenario === "hard gap only" || scenario === "unavailable baseline") {
              expect(req.userPrompt).toContain("pipeline.blender");
              expect(req.userPrompt).toContain('"defects":[]');
            }
            if (scenario === "crash") throw new Error("provider crashed");
            if (scenario === "timeout") throw new Error("Provider timed out");
            const stageReceipt = StageExecutionReceiptSchema.parse({
              stage: "targeted-refinement",
              status: scenario === "win" || (req.repairFeedback && scenario === "repair failed") ? "failed" : "pending",
              ...(req.repairFeedback && rejectedRepair && scenario !== "repair failed" && scenario !== "repair late write"
                ? { continuity: scenario.slice("repair ".length) } : {}),
              assignedProviderId: "assigned", assignedModelId: "assigned-model",
              attemptFailures: ["read_file", "pressmake_playtest_candidate"], runId: "round-" + authorBases.length,
              wallTimeMs: 32, updatedAtIso: new Date().toISOString(),
            });
            if (withAssets && authorBases.length === 1) {
              const second = { ...blenderSpec, jobId: "lamp-b", order: { ...blenderSpec.order,
                jobId: "lamp-b", slotId: "lamp-b", seed: 8 } };
              const specs = seatbelt ? [blenderSpec, second, envSpec] : [envSpec];
              await writeFile(path.join(req.workspaceDir, "src/assets.manifest.json"), JSON.stringify({
                schemaVersion: 1, slots: specs.map(({ order: { slotId } }) => ({
                  slotId, label: slotId, kind: "model3d", adoptedPath: "assets/" + slotId + ".glb",
                  adoptedHash: "a".repeat(64), provenance: { source: "procedural", license: "CC0" },
                })),
              }));
              for (const spec of specs) produced.push(await produceStageAsset!(spec));
            } else if (withAssets) {
              expect(await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8")).toContain("refinement 1");
              expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("refinement 1");
              produced.push(await produceStageAsset!(road("road-b")));
            } else if (scenario === "tampered GLB") {
              const job = await produceStageAsset!(envSpec);
              await writeFile(path.join(req.workspaceDir, job.entries.at(-1)!.glbRelPath), "tampered");
            }
            if (scenario === "head cycle") {
              await writeFile(path.join(req.workspaceDir, "src/main.ts"), await readFile(path.join(dir, "src/main.ts")));
            } else if (scenario !== "no change" && scenario !== "head unchanged") {
              const main = path.join(req.workspaceDir, "src/main.ts");
              await writeFile(main, badBuild ? "const broken =" :
                await readFile(main, "utf8") + "\nconsole.info('refinement " + (withAssets || scenario === "head slow tie" ? authorBases.length : req.baseRevision) + "');\n");
            }
            const privateDraftSourceRev = req.repairFeedback && scenario === "repair late write"
              ? await new LocalCasStore(dir).computeSourceDigest(req.workspaceDir) : undefined;
            if (req.repairFeedback && rejectedRepair) {
              await writeFile(path.join(req.workspaceDir, "src/other.json"), "{}");
            }
            return { attemptId: req.attemptId, disposition: "settled",
              ...(privateDraftSourceRev ? { privateDraftSourceRev } : {}),
              settled: scenario !== "unsettled", cancelled: scenario === "cancelled",
              ...(scenario === "fatal" ? { errorMessage: "Fatal author error" } : {}),
              finalText: "Refined", provider: "antigravity-cli", modelId: "gemini-4-neon", stageReceipt,
              inputTokens: 385626, outputTokens: 107029, costUsd: 0.25, snapshot: await session.exportSnapshot() };
          } };
        },
      });
      host.subscribe(({ event, turnToken }) => {
        if (scenario === "head late drift" && event.type === "turn_started" && turnToken?.startsWith("review-")) {
          const db = new DatabaseSync(path.join(dir, ".pressmake/ledger.sqlite"));
          try { db.exec("UPDATE author_writers SET working_head=NULL"); } finally { db.close(); }
        }
        if (event.type === "live_stage_progress") pushes.push(event.snapshot);
        if (event.type === "turn_committed" && turnToken?.startsWith("review-")) commits.push(event.attemptId);
        if (event.type === "turn_settled" && turnToken?.startsWith("review-")) settled.push(event.committedRevision);
      });
      try {
        const opened = await host.createProject({ targetDir: dir, name: "Promotion", engineId: "three-3d",
          ...(continuous ? { initialPrompt: brief } : {}),
          skeletonId: "blank", autoBootstrapV1: false });
        const ids = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
        const first = await host.submitAgentTurn({ ...ids, expectedRevision: 0, expectedCasVersion: 0,
          ...(deep || experience || preempt || revoked || budget ? { depthMode: "deep-aaa" as const } : {}),
          prompt: retryToV2 ? "Build an AAA WebGPU rally game with detailed street lamps." : continuous ? brief : withAssets && !seatbelt
            ? "Build an AAA WebGPU rally game with a wet asphalt road."
            : "Build an AAA WebGPU rally game with Blender street lamps." },
          budget ? { budgetOverride: { maxCostUsd: 0.25 } } : {});
        expect(first.committed, first.errorMessage).toBe(true);
        if (preempt) {
          await Promise.race([started, host.awaitCreationReview()]);
          expect(authorBases).toEqual([1]);
          const edit = await host.submitAgentTurn({ ...ids, expectedRevision: 1, expectedCasVersion: 1, prompt: "Change the display title" });
          expect(edit.committed, edit.errorMessage).toBe(true);
          expect(commits).toEqual([]);
          const source = await readFile(path.join(dir, "src/main.ts"), "utf8");
          expect(source).toContain("creator change");
          expect(source).not.toContain("latest head");
          const current = (await loadCreationJobReceipt(dir))!;
          expect(current.activeDraftRevision).toBe(2);
          expect(current.iterationPlan).toBeUndefined();
          expect(current.visualReviewStatus).toBe("pending_visual_review");
          const directed = await host.submitAgentTurn({ ...ids, expectedRevision: 2, expectedCasVersion: 2,
            prompt: "Revise the title again", depthMode: "auto-refine" });
          expect(directed.committed, directed.errorMessage).toBe(true);
          await host.awaitCreationReview();
          const edited = (await loadCreationJobReceipt(dir))!;
          expect(edited).toMatchObject({ activeDraftRevision: 3, visualReviewStatus: "pending_visual_review" });
          expect(edited.deliverableRevision).toBeUndefined();
          expect(authorBases).toHaveLength(1);
          expect(reviewSizes).toHaveLength(2);
          return;
        }
        await host.awaitCreationReview();
        if (scenario === "head pause") {
          const paused = (await loadCreationJobReceipt(dir))!;
          expect(paused.paused).toBe(true);
          expect(paused.refinementDraft?.sourceRev).toBe(pausedSource);
          expect(pausedSource).toBeTruthy();
          expect(pausedSource).not.toBe(first.revision?.sourceRev);
          expect((await host.resumeCreationJob({ ...ids, jobId: paused.jobId })).ok).toBe(true);
          await host.awaitCreationReview();
          expect(headCaptures).toBe(1);
        }
        const receipt = (await loadCreationJobReceipt(dir))!;
        const stage = receipt.stageReceipts!.find(r => r.stage === "targeted-refinement");
        if (scenario.startsWith("probe ")) {
          expect(stage?.outcome).toBe("refinement_author_failed");
          expect(authorBases).toEqual([1]);
          const retry = { ...ids, jobId: receipt.jobId, retryRunId: stage!.runId! };
          if (scenario === "probe unknown") {
            expect((await host.getCreationJobProgress(ids))?.resumable).toBe(false);
            expect((await host.resumeCreationJob(retry)).ok).toBe(false);
            return;
          }
          expect(pushes.at(-1)).toMatchObject({ terminal: true, hasOwner: false, resumable: true,
            refinementBlocker: "codex_isolation_unavailable" });
          const originalReview = receipt.stageReceipts!.find(s => s.stage === "visual-critic")!;
          if (scenario === "probe retry" || retryToV2) {
            // The desktop adapter starts unbound on reopen. The original review
            // charge exists only on its stage and must not be counted twice.
            Object.assign(originalReview, { wallTimeMs: 95_470, inputTokens: 350, outputTokens: 21,
              estimatedCostUsd: 0.04, assignedProviderId: "assigned", actualProviderId: "review-service" });
            receipt.totalEstimatedCostUsd = (receipt.totalEstimatedCostUsd ?? 0) + 0.04;
            await saveCreationJobReceipt(dir, receipt);
            const progress = (await host.getCreationJobProgress())!;
            host["requireProject"]().ledger.recordCreationProgress(ids.projectId, progress);
            reviewer = "pending";
          }
          await host.closeProject();
          if (scenario === "probe legacy restart") {
            // A crash between the author call and terminal job save predates dispatch markers.
            for (const status of ["running", "failed"] as const) {
              const interrupted = structuredClone(receipt);
              interrupted.stage = "refining";
              delete interrupted.endedAtIso;
              const last = interrupted.stageReceipts!.find(s => s.stage === "targeted-refinement")!;
              delete last.refinementDispatch;
              delete interrupted.runs!.at(-1)!.refinementDispatch;
              last.status = status;
              if (status === "running") delete last.outcome;
              await saveCreationJobReceipt(dir, interrupted);
              await host.openProject({ projectDir: dir, autoBootstrapV1: false });
              await host.awaitCreationReview();
              expect(authorBases).toEqual([1]);
              await host.closeProject();
            }
            return;
          }
          const reopened = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
          retry.projectSessionId = reopened.projectSessionId;
          await host.awaitCreationReview();
          const reports = () => host["requireProject"]().ledger.creationReports(ids.projectId, first.attemptId);
          const priorTiming = reports().map(r => r.timing);
          expect(authorBases).toEqual([1]);
          expect((await host.resumeCreationJob({ ...retry, retryRunId: "stale" })).ok).toBe(false);
          if (scenario === "probe retry") {
            const changed = path.join(dir, "src/changed.ts");
            await writeFile(changed, "// external edit");
            expect((await host.getCreationJobProgress())?.resumable).toBe(false);
            expect((await host.resumeCreationJob(retry)).ok).toBe(false);
            await rm(changed);
            expect((await host.resumeCreationJob({ projectId: retry.projectId, jobId: retry.jobId,
              retryRunId: retry.retryRunId })).ok).toBe(false);
            for (const patch of [
              { outcome: "user_cancelled" }, { assignedModelId: "different" },
              { timing: { marks: { providerReceipt: 1 }, counts: {}, modelWaitMs: 0, queueMs: 0,
                buildMs: 0, toolRoundTripMs: 0, reviewWaitMs: 0 } },
            ]) {
              const inconsistent = structuredClone(receipt);
              Object.assign(inconsistent.runs!.at(-1)!, patch);
              await saveCreationJobReceipt(dir, inconsistent);
              expect((await host.getCreationJobProgress())?.resumable).toBe(false);
              expect((await host.resumeCreationJob(retry)).ok).toBe(false);
            }
            await saveCreationJobReceipt(dir, receipt);
          }
          if (scenario === "probe revoked") {
            const ctx = host["requireProject"]();
            ctx.ledger.setCreatorMediaPolicy(ctx.project.projectId, creationMediaPolicy("No reference images"), 1);
          } else if (scenario === "probe superseded") {
            const edit = await host.submitAgentTurn({ projectId: ids.projectId, projectSessionId: reopened.projectSessionId,
              expectedRevision: 1, expectedCasVersion: 1, prompt: "Change the display title" });
            expect(edit.committed, edit.errorMessage).toBe(true);
          } else if (scenario === "probe exhausted") {
            Object.assign(host["opsCtx"], { maxVisualRefinementRounds: 0 });
          }
          editDuringInit = scenario === "probe external edit";
          const responses = await Promise.all([host.resumeCreationJob(retry), host.resumeCreationJob(retry)]);
          if (retryToV2) {
            expect(responses.filter(r => r.ok)).toHaveLength(1);
            await host.awaitCreationReview();
            const finished = (await loadCreationJobReceipt(dir))!;
            expect(finished).toMatchObject({ stage: "deliverable", deliverableRevision: 2,
              refinementRoundsCompleted: 2, refinementRetryRunId: retry.retryRunId });
            const runs = finished.runs!.filter(r => r.stage === "targeted-refinement");
            expect(beforeSeal).toEqual(["pending", "pending"]);
            expect(runs.map(r => r.status)).toEqual(["failed", "completed", "completed"]);
            expect(runs.map(r => r.runId)).toEqual(["probe-1", "round-2", "round-3"]);
            expect(finished.totalEstimatedCostUsd).toBeCloseTo(receipt.totalEstimatedCostUsd! + 0.5);
            const final = (await host.getCreationJobProgress())!;
            expect(final.stageReceipts.find(s => s.stage === "visual-critic")).toEqual(originalReview);
            const promoted = await host.getRevisionEvidence({ projectId: ids.projectId, projectSessionId: reopened.projectSessionId, revision: 2 });
            expect(promoted.evidence.visualCriticVerdict?.reviewerModelId).toBe("candidate-reviewer");
            expect(final.inputTokens).toBe(receipt.runs![0]!.inputTokens! + 350 + 2 * 385626);
            expect(final.outputTokens).toBe(receipt.runs![0]!.outputTokens! + 21 + 2 * 107029);
            const raw = await readFile(path.join(dir, ".pressmake/creation-job.json"));
            await host.closeProject();
            const cold = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
            await host.awaitCreationReview();
            expect(await host.getCreationJobProgress()).toEqual(final);
            expect((await host.resumeCreationJob({ ...retry, projectSessionId: cold.projectSessionId })).ok).toBe(false);
            expect(await readFile(path.join(dir, ".pressmake/creation-job.json"))).toEqual(raw);
            const reopenedIds = { ...ids, projectSessionId: cold.projectSessionId };
            expect(await host.submitRollback({ ...reopenedIds, expectedRevision: 2, expectedCasVersion: 2, targetRevision: 1 }))
              .toMatchObject({ committed: true, revision: { artifactDigestHex: originalReview.artifactDigestHex } });
            expect((await host.resumeCreationJob({ ...retry, ...reopenedIds })).ok).toBe(false);
            expect(await host.submitRollback({ ...reopenedIds, expectedRevision: 1, expectedCasVersion: 3, targetRevision: 2 }))
              .toMatchObject({ committed: true, revision: { artifactDigestHex: final.artifactDigestHex } });
            expect(await host.getCreationJobProgress()).toMatchObject({ ...final, casVersion: 4 });
            expect(await readFile(path.join(dir, ".pressmake/creation-job.json"))).toEqual(raw);
            expect(authorBases).toEqual([1, 1, 1]);
            expect(reviewSizes).toHaveLength(3);
            expect(pairs).toHaveLength(2);
            return;
          }
          if (editDuringInit) {
            expect(responses.filter(r => r.ok)).toHaveLength(1);
            await host.awaitCreationReview();
            expect(authorBases).toEqual([1]);
            expect(await readFile(path.join(dir, "src/changed.ts"), "utf8")).toBe("// external edit");
            expect((await host.resumeCreationJob(retry)).ok).toBe(false);
            return;
          }
          const expected = scenario === "probe retry" ? 1 : 0;
          expect(responses.filter(r => r.ok)).toHaveLength(expected);
          if (expected) expect(responses.find(r => r.ok)?.resumable).toBe(false);
          await host.awaitCreationReview();
          expect(authorBases).toHaveLength(1 + expected);
          if (scenario === "probe retry") {
            // Rechecking the same baseline must not rebind the UI to a new evidence ID.
            const final = (await host.getCreationJobProgress())!;
            expect(final.evidenceId).toBe(reopened.revisions.at(-1)?.evidenceId);
            expect(final.stageReceipts.find(s => s.stage === "visual-critic")).toEqual(originalReview);
            expect(final.estimatedCostUsd).toBe(receipt.totalEstimatedCostUsd);
            expect(reports().map(r => r.timing)).toEqual(priorTiming);
            expect(pushes.at(-1)?.stageReceipts).toEqual(final.stageReceipts);
          }
          expect((await host.resumeCreationJob(retry)).ok).toBe(false);
          expect(reviewSizes).toHaveLength(1);
          expect(commits).toHaveLength(0);
          return;
        }
        if (revoked || budget) {
          expect(authorBases).toEqual(budget ? [1] : []);
          expect(commits).toHaveLength(0);
          expect(reviewSizes).toEqual([8, 8]);
          expect(pairs).toHaveLength(1);
          expect(receipt.deliverableRevision).toBeUndefined();
          expect((await host.getProjectState()).pointers.previewRev).toBe(1);
          if (budget) {
            expect(stage?.outcome).toBe("budget_exhausted");
            expect(receipt.totalEstimatedCostUsd).toBe(0.25);
          }
          return;
        }
        if (scenario === "head required fps" || scenario === "head fixed fps") {
          const baseline = await host.getRevisionEvidence({ ...ids, revision: 1 });
          expect(baseline.evidence.visualDeliveryStatus).toBe("visual_needs_refinement");
          expect(baseline.evidence.visualCriticVerdict).toMatchObject({
            decision: "needs_targeted_refinement", reportedDecision: "visual_passed", normalizationReason: "gate_failed",
          });
          if (scenario === "head fixed fps") {
            expect(authorBases, stage?.unmetNote).toEqual([1]);
            expect(receipt).toMatchObject({ stage: "deliverable", deliverableRevision: 2, unmetRequirements: [] });
            expect(pairs).toHaveLength(1);
            expect(commits).toHaveLength(1);
            return;
          }
          expect(pushes.at(-1)?.approvedRevision).toBeNull();
          expect(authorBases, stage?.unmetNote).toEqual([1, 1]);
          expect(reviewSizes).toEqual([8, 8]);
          expect(pairs).toHaveLength(0);
          expect(commits).toHaveLength(0);
          expect(stage?.outcome).toBe("hard_gate_failed");
          expect(receipt.deliverableRevision).toBeUndefined();
          expect(pushes.at(-1)?.deliverableRevision).toBeUndefined();
          expect(receipt.unmetRequirements.join(" ")).toContain("cannot verify the requested 60 fps");
          expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: 1 });
          expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("latest head");
          return;
        }
        if (scenario === "head missing timing") {
          // Missing mobile draw timing MUST NOT silently pass: recaptures once, blocks promotion, preserves v1.
          expect(commits).toHaveLength(0);
          expect(builds.filter(d => d === selfChecks.at(-1))).toHaveLength(3);
          expect(pairs).toHaveLength(0);
          expect(stage?.outcome).toBe("evidence_invalid");
          expect(stage?.unmetNote).toMatch(/timing unverified/i);
          expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: 1 });
          expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("latest head");
          return;
        }
        if (scenario === "head slow tie") {
          expect(receipt.runs?.filter(r => r.stage === "targeted-refinement").map(r => r.status))
            .toEqual(["pending", "completed"]);
          expect(authorBases, stage?.unmetNote).toEqual([1, 1]);
          expect(reviewSizes).toEqual([8, 8, 8, 8]);
          expect(pairs).toHaveLength(2);
          expect(commits).toHaveLength(1);
          expect(receipt).toMatchObject({ stage: "deliverable", deliverableRevision: 2, refinementRoundsCompleted: 2 });
          expect(receipt.refinementFailures).toMatchObject([{ outcome: "comparison_tied", comparison: { winner: "tie" } }]);
          const final = await host.getRevisionEvidence({ ...ids, revision: 2 });
          expect(final.evidence.visualCriticVerdict?.pairwise).toMatchObject({ candidateAId: "rev-1", winner: "B" });
          return;
        }
        if (scenario === "head recapture") {
          expect(headCaptures).toBe(2);
          expect(builds.filter(d => d === selfChecks.at(-1))).toHaveLength(3);
          expect(reviewSizes).toEqual([8, 8]);
          expect(pairs).toHaveLength(1);
          expect(commits).toHaveLength(1);
          expect(receipt).toMatchObject({ deliverableRevision: 2, refinementRoundsCompleted: 0 });
          return;
        }
        if (scenario === "head cycle") {
          expect(authorBases, stage?.unmetNote).toEqual([1]);
          expect(builds.at(-1)).toBe(selfChecks[0]);
          expect(reviewSizes).toEqual([8, 8]);
          expect(pairs).toHaveLength(1);
          expect(commits).toHaveLength(0);
          expect(stage?.unmetNote).toMatch(/unchanged/i);
          return;
        }
        if (deep) {
          // Both the playable baseline and the uncommitted working head precede author round one.
          const plateau = scenario === "head plateau";
          const rounds = plateau ? 2 : 6;
          if (!plateau) {
            expect(receipt.runs?.map(r => r.status)).toEqual(Array(rounds + 1).fill("completed"));
            expect(receipt.runs?.every(r => !r.unmetNote)).toBe(true);
          }
          expect(receipt.iterationPlan?.next).toBe(plateau ? "revise" : "complete");
          expect(receipt.iterationPlan?.observation?.artifactDigestHex).toBe(plateau
            ? receipt.refinementDraft?.artifactDigestHex : receipt.checkpoint?.artifactDigestHex);
          expect(receipt.maxRefinementRounds).toBe(6);
          expect(authorBases, stage?.unmetNote).toEqual(Array(rounds).fill(1));
          expect(receipt.refinementRoundsCompleted).toBe(rounds);
          expect(receipt.refinementRound).toBe(rounds);
          expect(reviewSizes).toEqual(Array(rounds + 2).fill(8));
          expect(reviewedDigests.size).toBe(rounds + 2);
          expect(pairs).toHaveLength(rounds + 1);
          expect(commits).toHaveLength(plateau ? 0 : 1);
          expect(receipt.refinementFailures ?? []).toEqual([]);
          expect((await host.getProjectState()).pointers.previewRev).toBe(plateau ? 1 : 2);
          if (plateau) {
            expect(receipt.targetedRefinementPlan?.stopReason).toBe("no_improvement_plateau");
            expect(receipt.deliverableRevision).toBeUndefined();
          } else {
            expect(receipt.deliverableRevision).toBe(2);
          }
          return;
        }
        if (fallback) {
          expect(authorBases, stage?.unmetNote).toEqual([1]);
          expect(reviewSizes).toEqual([8, 8]);
          expect(pairs).toHaveLength(1);
          expect(receipt.refinementFailures?.[0]?.outcome).toBe("refinement_build_failed");
          expect(receipt).toMatchObject({ deliverableRevision: 2, refinementRoundsCompleted: 1 });
          return;
        }
        if (scenario === "head late drift") {
          expect(authorBases, stage?.unmetNote).toEqual([1]);
          expect(commits).toEqual([]);
          expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: 1 });
          expect(receipt.deliverableRevision).toBeUndefined();
          expect(pairs).toHaveLength(2);
          expect(stage?.unmetNote).toMatch(/expired|changed|ended/i);
          return;
        }
        if (needsEdit) {
          const changed = scenario !== "head unchanged";
          expect(authorBases, stage?.unmetNote).toEqual([1]);
          expect(reviewSizes, stage?.unmetNote).toEqual(experience ? [16, 16, 16] : changed ? [8, 8, 8] : [8, 8]);
          expect(pairs).toHaveLength(changed && scenario !== "head slow" ? 2 : 1);
          if (changed && !floor && scenario !== "head pause") {
            // Sealed intermediate visual improvements must never pollute refinementFailures.
            expect(receipt.refinementFailures ?? []).toEqual([]);
          }
          if (unresolved) {
            expect(receipt.stage).toBe("stopped_with_gaps");
            expect(receipt.refinementDraft?.artifactDigestHex).toBe(builds.at(-1));
            expect(receipt.unmetRequirements.join(" ")).toMatch(/Lighting (gap|pending)/);
            expect(receipt.deliverableRevision).toBeUndefined();
            expect(commits).toHaveLength(0);
            expect((await host.getProjectState()).pointers.previewRev).toBe(1);
            return;
          }
          if (lighting) {
            expect(receipt).toMatchObject({ stage: "deliverable", refinementRoundsCompleted: 1, unmetRequirements: [] });
            expect(stage?.assignedModelId).not.toBe("unassigned");
          }
          const promoted = changed && !floor;
          expect(commits).toHaveLength(promoted ? 1 : 0);
          const revision = promoted ? 2 : 1;
          expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: revision, casVersion: revision });
          const { evidence } = await host.getRevisionEvidence({ ...ids, revision });
          expect(evidence.artifactDigestHex).toBe(promoted ? builds.at(-1) : selfChecks[0]);
          if (experience) {
            expect(receipt.iterationPlan?.observation?.findings.join(" ")).toContain("Recovery cue unclear");
            expect(evidence.visualCriticVerdict?.experienceReviewHash).toMatch(/^[a-f0-9]{64}$/);
            const media = evidence.experienceReview!.views[0]!.frames[0]!.crop!;
            expect(sha256Hex(await readFile(path.join(host["requireProject"]().store.storeRoot, media.path)))).toBe(media.sha256Hex);
          }
          const main = await readFile(path.join(dir, "src/main.ts"), "utf8");
          expect(main.includes("latest head")).toBe(promoted);
          expect(main.includes("refinement 1")).toBe(promoted);
          if (floor) {
            // 72 -> 69 breaches a private floor even though both beat the public
            // 61. A real 68 -> 69 gain can be retained but still cannot ship.
            const regressed = scenario === "head floor";
            expect(stage?.outcome).toBe(regressed ? "refinement_regressed" : "needs_targeted_refinement");
            expect(receipt.stage).toBe("stopped_with_gaps");
            expect(receipt.refinementRoundsCompleted).toBe(1);
            expect(receipt.deliverableRevision).toBeUndefined();
            expect(receipt.targetedRefinementPlan?.stopReason).toBe("max_rounds_reached");
            if (regressed) {
              expect(receipt.refinementFailures).toMatchObject([{ outcome: "refinement_regressed" }]);
              expect(receipt.refinementDraft?.artifactDigestHex).not.toBe(builds.at(-1));
            } else expect(receipt.refinementFailures ?? []).toEqual([]);
            expect(receipt.refinementDraft).toMatchObject({ kind: "visual_improvement", baselineRevision: 1, casVersion: 1,
              baselineSourceRev: first.revision?.sourceRev, authorRound: regressed ? 0 : 1,
              ...(!regressed ? { artifactDigestHex: builds.at(-1) } : {}) });
            // Reopening after an unpromoted private draft must never promote or forge sign-off.
            await host.closeProject();
            const reopened = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
            expect(reopened.pointers).toMatchObject({ previewRev: 1, casVersion: 1 });
            await host.pruneProjectCache({ projectId: ids.projectId, projectSessionId: reopened.projectSessionId,
              keepRecentArtifacts: 1, minAgeMs: 0 });
            const store = new LocalCasStore(path.join(dir, ".pressmake", "cas"));
            const draft = await store.createIsolatedStagingFromSourceRev(receipt.refinementDraft!.sourceRev);
            try {
              const privateSource = await readFile(path.join(draft.stagingWorkspace, "src/main.ts"), "utf8");
              expect(privateSource).toContain("latest head");
              expect(privateSource.includes("refinement 1")).toBe(!regressed);
              expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("refinement 1");
            } finally { await draft.cleanup(); }
            expect((await loadCreationJobReceipt(dir))?.deliverableRevision).toBeUndefined();
          } else if (promoted) {
            expect(receipt).toMatchObject({ stage: "deliverable", deliverableRevision: 2, refinementRoundsCompleted: 1 });
            expect(evidence.visualCriticVerdict?.pairwise?.winner).toBe("B");
          } else {
            expect(stage?.unmetNote).toMatch(/unchanged/i);
          }
          return;
        }
        if (continuous) {
          const early = scenario === "head before return";
          expect(bootstrapCalls).toBe(1);
          expect(receipt.refinementRoundsCompleted).toBe(0);
          const won = scenario === "head win" || early;
          const latest = early ? 1 : 2;
          const revision = won ? 2 : 1;
          expect(new Set(selfChecks).size).toBe(latest + 1);
          expect(first.revision?.artifactDigestHex).toBe(selfChecks[0]);
          expect(builds.filter(d => d === selfChecks[0])).toHaveLength(1);
          expect(first.usage).toMatchObject({ inputTokens: early ? 27 : 41, outputTokens: early ? 8 : 13 });
          expect(receipt.mediaPolicy?.rules).toEqual(expect.arrayContaining(["model3d", "downloads", "music"]
            .map(source => expect.objectContaining({ source, effect: "deny" }))));
          expect(receipt.hardConstraints).toContain("Paid assets forbidden");
          expect(receipt.stage, stage?.unmetNote).toBe("deliverable");
          expect(receipt.deliverableRevision, stage?.unmetNote).toBe(revision);
          expect(pairs).toEqual(scenario === "head invalid" ? [] : [[4, 4]]);
          expect(reviewSizes).toHaveLength(scenario === "head invalid" ? 1 : 2);
          if (scenario !== "head invalid") expect(builds.filter(d => d === selfChecks[latest])).toHaveLength(2);
          expect(commits).toHaveLength(won ? 1 : 0);
          const { evidence } = await host.getRevisionEvidence({ ...ids, revision });
          const expected = { bestRevision: revision, approvedRevision: revision, deliverableRevision: revision,
            gameTitle: early ? "Intermediate" : won ? "Final Title" : "Committed Original", artifactDigestHex: selfChecks[won ? latest : 0],
            evidenceId: evidence.evidenceId, casVersion: revision, visualDeliveryStatus: "visual_passed",
            verificationLevel: "gameplay_verified", playabilityStatus: "verified", verificationTrack: "full_gate",
            stepCount: early ? 3 : 4, inputTokens: early ? 27 : 41, outputTokens: early ? 8 : 13,
            totalTokens: early ? 35 : 54, terminal: true };
          expect(pushes.at(-1)).toMatchObject(expected);
          expect(pushes.at(-1)!.elapsedMs).toBeGreaterThan(0);
          expect(pushes.some(p => p.bestRevision === 1 && p.visualDeliveryStatus === "visual_passed" && !p.terminal)).toBe(true);
          expect((await readFile(path.join(dir, "src/main.ts"), "utf8")).includes(early ? "intermediate" : "latest head")).toBe(won);
          if (won) expect(evidence.visualCriticVerdict?.pairwise?.winner).toBe("B");
          else {
            expect(receipt.refinementFailures?.at(-1)?.error).toBeTruthy();
            if (scenario === "head loss") expect(receipt.refinementFailures?.at(-1)?.comparison?.winner).toBe("A");
          }
          const db = new DatabaseSync(path.join(dir, ".pressmake/ledger.sqlite"), { readOnly: true });
          try {
            expect(db.prepare("SELECT revision FROM creation_approvals").get()?.revision).toBe(revision);
            const shadows = db.prepare("SELECT digest, shadow FROM creation_reports WHERE digest IS NOT NULL ORDER BY rowid").all();
            // Diagnostics include measured but rejected candidates, independently of approval.
            expect(JSON.parse(String(shadows[0]!.shadow)).overallScore).toBe(84);
            const headReports = shadows.filter(row => row.digest === selfChecks[latest]);
            expect(headReports.length).toBe(scenario === "head invalid" ? 0 : won ? 2 : 1);
            for (const row of headReports) expect(JSON.parse(String(row.shadow)).overallScore).toBe(90);
            expect(db.prepare("SELECT count(*) AS n FROM revisions").get()?.n).toBe(revision);
            const saved = db.prepare("SELECT snapshot FROM creation_progress WHERE revision=?").get(revision);
            expect(JSON.parse(String(saved?.snapshot))).toMatchObject(expected);
          } finally { db.close(); }
          await host.closeProject();
          const reopened = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
          if (scenario === "head win") await rm(path.join(dir, ".pressmake/creation-job.json"));
          expect((await host.getCreationJobProgress({ ...ids, projectSessionId: reopened.projectSessionId })))
            .toMatchObject({ ...expected, elapsedMs: pushes.at(-1)!.elapsedMs });
          return;
        }
        if (scenario === "unavailable baseline" || scenario === "no comparison" || scenario === "transient baseline") {
          if (scenario === "transient baseline") {
            expect(reviewSizes).toHaveLength(2);
            expect(JSON.stringify(receipt)).not.toContain("path-do-not-leak");
          }
          expect(authorBases).toEqual([]);
          expect(pairs).toHaveLength(0);
          expect(stage).toBeUndefined();
          expect(receipt.activeDraftRevision).toBe(1);
          expect(receipt.visualReviewStatus).not.toBe("visual_passed");
          expect(commits).toHaveLength(0);
          return;
        }
        expect(authorBases, stage?.unmetNote).toEqual(lastRound === 2 || shouldRetry ? [1, 1] : [1]);
        await expect(grants.at(-1)!()).rejects.toThrow(/ended/);
        if (scenario === "CAS changed") {
          expect(pairs).toEqual([[4, 4]]);
          expect(commits).toHaveLength(0);
          expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).toBe("// preserved user edit");
          expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: 2 });
          return;
        }
        expect(deadlines.every(ms => ms >= 24 * 60 * 60_000)).toBe(true);
        if (scenario !== "crash" && scenario !== "timeout") expect(stage).toMatchObject({
          actualProviderId: "antigravity-cli", actualModelId: "gemini-4-neon", inputTokens: 385626, outputTokens: 107029,
          attemptFailures: ["read_file", "pressmake_playtest_candidate"], estimatedCostUsd: 0.25 * authorBases.length,
        });
        if (rejectedRepair) {
          expect(stage).toMatchObject({ status: "failed", outcome: "refinement_author_failed" });
          expect(receipt.runs?.at(-1)).toMatchObject({ status: "failed", repairIndex: 1 });
          expect(receipt.refinementFailures).toHaveLength(2);
          expect(receipt.refinementFailures![1]!.candidateSourceRev).toBe(receipt.refinementFailures![0]!.candidateSourceRev);
          expect(builds).toHaveLength(2);
          expect(pairs).toEqual([]);
          expect(commits).toEqual([]);
          expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: 1 });
          await expect(readFile(path.join(dir, "src/other.json"))).rejects.toMatchObject({ code: "ENOENT" });
          return;
        }
        if (scenario === "repair") {
          expect(receipt.activeDraftRevision, stage?.unmetNote).toBe(2);
          expect(commits).toHaveLength(1);
          expect(builds).toHaveLength(3);
          expect(pairs).toEqual([[4, 4]]);
          expect(receipt.runs?.filter(r => r.stage === "targeted-refinement").map(r => r.repairIndex)).toEqual([0, 1]);
          expect(receipt.runs?.filter(r => r.stage === "targeted-refinement").map(r => r.status))
            .toEqual(["pending", "completed"]);
          expect(receipt.refinementFailures).toMatchObject([{ outcome: "refinement_verification_failed",
            candidateSourceRev: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
          const store = new LocalCasStore(path.join(dir, ".pressmake", "cas"));
          const failedRev = receipt.refinementFailures![0]!.candidateSourceRev!;
          expect(failedRev).not.toBe(await store.computeSourceDigest(dir));
          const failed = await store.readSourceFile(failedRev, "src/main.ts");
          expect(failed?.toString().match(/refinement 1/g)).toHaveLength(1);
          expect((await readFile(path.join(dir, "src/main.ts"), "utf8")).match(/refinement 1/g)).toHaveLength(2);
          return;
        }
        if (!withAssets) {
          expect(receipt.stage).toBe("stopped_with_gaps");
          if (scenario === "single regression" || scenario === "hard gap only") {
            if (scenario === "hard gap only") expect(reviewSizes).toHaveLength(3);
            expect(receipt.activeDraftRevision).toBe(2);
            expect(receipt.refinementRoundsCompleted).toBe(1);
            expect(receipt.deliverableRevision).toBeUndefined();
            expect(receipt.unmetRequirements.join(" ")).toContain("Blender pipeline gap");
            return;
          }
          const authorFailed = ["fatal", "crash", "unsettled", "cancelled"].includes(scenario);
          const expectedOutcome = ["critic offline", "invalid candidate review"].includes(scenario) ? "critic_unavailable"
            : scenario === "tie" ? "comparison_tied"
            : scenario === "regression" ? "refinement_regressed" : scenario === "slow mobile" ? "performance_regressed"
            : scenario === "timeout" ? "refinement_timeout" : badBuild ? "refinement_build_failed"
            : scenario === "invalid frames" ? "evidence_invalid"
            : authorFailed ? "refinement_author_failed" : "refinement_verification_failed";
          expect(stage?.outcome, stage?.unmetNote).toBe(expectedOutcome);
          expect(receipt.refinementRoundsCompleted).toBe(scenario === "regression" || scenario === "tie" ? 1 : 0);
          const failure = receipt.refinementFailures?.at(-1);
          expect(failure).toMatchObject({ outcome: expectedOutcome, baselineRevision: 1, casVersion: 1,
            candidateSourceRev: expect.stringMatching(/^[0-9a-f]{64}$/) });
          if (scenario === "tampered GLB") expect(failure?.assetJobKeys.length).toBe(1);
          if (scenario === "regression") expect(failure?.comparison?.winner).toBe("A");
          if (badBuild) {
            expect(failure!.candidateSourceRev).not.toBe(failure!.baselineSourceRev);
            const cas = new LocalCasStore(path.join(dir, ".pressmake", "cas"));
            const restored = await cas.createIsolatedStagingFromSourceRev(failure!.candidateSourceRev!);
            try {
              expect(await readFile(path.join(restored.stagingWorkspace, "src/main.ts"), "utf8")).toBe("const broken =");
            } finally { await restored.cleanup(); }
            expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("const broken =");
          }
          if (scenario === "invalid candidate review") expect(reviewSizes).toHaveLength(3);
          if (authorFailed) {
            expect(stage?.status).toBe("failed");
            expect(receipt.visualReviewStatus).toBe("visual_needs_refinement");
            expect(builds).toHaveLength(1);
          }
          if (scenario === "no change") {
            expect(stage?.unmetNote).toMatch(/unchanged/i);
            expect(builds).toHaveLength(1);
            expect(reviewSizes).toHaveLength(1);
          }
          if (scenario === "missing trace") expect(stage?.unmetNote).toMatch(/reviewed playtest evidence/i);
          if (scenario === "source drift") {
            expect(stage?.unmetNote).toMatch(/staging directory mutated/i);
            const archive = new LocalCasStore(path.join(dir, ".pressmake", "cas"));
            // The comparison belongs only to the verified copy, never the later mutation.
            expect(await archive.readSourceFile(failure!.candidateSourceRev!, "src/unused.ts")).toBeNull();
          }
          if (scenario === "slow mobile") expect(stage?.unmetNote).toMatch(/performance/i);
          if (scenario === "tampered GLB") expect(stage?.unmetNote).toMatch(/digest changed/i);
          expect((await host.getProjectState()).pointers.previewRev).toBe(1);
          expect(commits).toEqual([]);
          return;
        }
        expect(stage, stage?.unmetNote).toMatchObject({ status: "completed", outcome: "visual_passed" });
        expect(receipt.refinementDraft).toBeUndefined();
        expect(receipt).toMatchObject({ stage: "deliverable", deliverableRevision: 2,
          activeDraftRevision: 2, refinementRoundsCompleted: lastRound });
        expect(commits).toHaveLength(1);
        expect(settled).toEqual([2]);
        expect(receipt.refinementFailures ?? []).toEqual([]);
        expect(reviewSizes).toEqual(Array(lastRound + 1).fill(8));
        expect(pairs).toEqual(Array(lastRound).fill([4, 4]));
        expect(builds).toHaveLength(lastRound + 1);
        expect(receipt.runs?.filter(r => r.stage === "targeted-refinement").map(r => r.runId))
          .toEqual(authorBases.map((_base, i) => "round-" + (i + 1)));
        expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).toContain("refinement " + lastRound);
        const manifest = AssetsManifestSchema.parse(JSON.parse(await readFile(path.join(dir, "src/assets.manifest.json"), "utf8")));
        const keys = produced.flatMap(record => record.blenderJobReceipts).sort();
        expect(produced).toHaveLength(lastRound + (seatbelt ? 2 : 0));
        expect(keys).toHaveLength(seatbelt ? 2 : 0);
        expect(receipt.blenderJobReceipts?.sort()).toEqual(keys);
        const manager = await host.getAssetProductionJobManager();
        const undo = JSON.parse(await readFile(path.join(dir, ".pressmake/asset-jobs/slot-rollbacks.json"), "utf8"));
        for (const job of produced) {
          const record = manager.getPersistedRecords().find(r => r.jobKey === job.jobKey)!;
          expect(record.adopted).toBe(true);
          if (job.blenderJobReceipts.length) expect(record.blenderReceipt?.sandboxMode).toBe("os-sandbox-verified");
          expect(undo.rollbacks[record.rollbackToken!].jobKey).toBe(job.jobKey);
          if (record.slotId !== "road-b") expect(manifest.slots.find(s => s.slotId === record.slotId)?.adoptedPath)
            .toBe(job.entries.find(l => l.lodTier === "near-0-30m")!.glbRelPath);
          for (const lod of job.entries) {
            expect(checkedGlbs).toContain(lod.glbRelPath);
            expect(sha256Hex(await readFile(path.join(dir, lod.glbRelPath)))).toBe(lod.glbSha256Hex);
          }
        }
        const db = new DatabaseSync(path.join(dir, ".pressmake/ledger.sqlite"), { readOnly: true });
        const journal = seatbelt ? new DatabaseSync(path.join(manager.candidateDir, ".pressmake/blender-jobs.sqlite"), { readOnly: true }) : undefined;
        try {
          if (journal) expect(journal.prepare("SELECT job_key FROM blender_jobs WHERE status='completed'").all()
            .map(row => row.job_key).sort()).toEqual(keys);
          expect(db.prepare("SELECT count(*) AS n FROM revisions").get()?.n).toBe(2);
          {
            const revision = 2;
            const { evidence } = await host.getRevisionEvidence({ ...ids, revision });
            expect(evidence.visualCriticVerdict?.pairwise?.winner).toBe("B");
            expect(evidence.visualReviewManifests?.map(m => m.frames.length)).toEqual([4, 4]);
            expect(evidence.artifactDigestHex).toBe(builds.at(-1));
            expect(db.prepare("SELECT receipt_key FROM creation_blender_proofs WHERE revision=? AND digest=?")
              .all(revision, evidence.artifactDigestHex).map(row => row.receipt_key).sort()).toEqual(keys);
          }
        } finally { db.close(); journal?.close(); }
        if (scenario === "second round") {
          const summary = await host.getRevisionSummary({ ...ids, revision: 2 });
          expect(summary.origin).toMatchObject({ turnStartRevision: 1, refinementRound: 2, baseCasVersion: 1 });
          const models = produced.flatMap(job => job.entries);
          expect(models.length).toBeGreaterThan(0);
          expect(await host.submitRollback({ ...ids, expectedRevision: 2, expectedCasVersion: 2, targetRevision: 1 }))
            .toMatchObject({ committed: true, revision: { artifactDigestHex: builds[0] } });
          for (const model of models) {
            await expect(readFile(path.join(dir, model.glbRelPath))).rejects.toMatchObject({ code: "ENOENT" });
          }
          expect(await host.submitRollback({ ...ids, expectedRevision: 1, expectedCasVersion: 3, targetRevision: 2 }))
            .toMatchObject({ committed: true, revision: { sourceRev: summary.revision.sourceRev, artifactDigestHex: builds.at(-1) } });
          for (const model of models) {
            expect(sha256Hex(await readFile(path.join(dir, model.glbRelPath)))).toBe(model.glbSha256Hex);
          }
          expect(authorBases).toHaveLength(2);
        }
      } finally {
        if (preparation) preparation.mockRestore();
        await host.close();
        await rm(dir, { recursive: true, force: true });
      }
    }, 90_000);

  it.each([
    { label: "2D tea-house with allowed references", engineId: "phaser-2d" as const, allowRefs: true },
    { label: "3D conservatory with forbidden references", engineId: "three-3d" as const, allowRefs: false },
  ])("feeds sealed private draft frames into #119 reference pairing without exposing references to the blind critic ($label)", async ({ engineId, allowRefs }) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "w35-private-refs-"));
    const refScenePng = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(211) });
    const refHudPng = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(222) });
    const userAttachments = [
      { id: "ref-1", name: "scene.png", mediaType: "image/png" as const, dataUrl: "data:image/png;base64," + refScenePng.toString("base64") },
      { id: "ref-2", name: "hud.png", mediaType: "image/png" as const, dataUrl: "data:image/png;base64," + refHudPng.toString("base64") },
    ];
    const brief = engineId === "phaser-2d"
      ? "Build a cozy 2D tea-house puzzle game. 图 1 用作场景构图，图 2 是界面布局。\n" +
        "Keep gameplay crisp and responsive. ".repeat(14).trim()
      : "Build a quiet 3D botanical conservatory diorama. No reference images.\n" +
        "Keep lighting atmospheric and controls responsive. ".repeat(14).trim();
    const builds: string[] = [];
    const firstFrameByDigest = new Map<string, Buffer>();
    const evaluatedDigests: string[] = [];
    const criticPrompts: string[] = [];
    const criticFrameBytes: Buffer[] = [];
    const authorReqs: CodingRunRequest[] = [];
    const commits: string[] = [];
    const playtest = makePassingPlaytest();
    const pass = playtest.run;
    playtest.run = async params => {
      const base = await pass(params);
      const digest = params.artifact.artifactDigestHex;
      builds.push(digest);
      const captures = await Promise.all(params.profile.viewports.map(async vp => ({
        schemaVersion: 2, artifactDigestHex: digest, seed: params.seed, backend: engineId === "phaser-2d" ? "webgl2" : "webgpu",
        viewport: { id: vp.id, width: vp.width, height: vp.height, dpr: 1 }, exposure: 1, qualityTier: "high",
        frames: await Promise.all([
          ["clean_frame", "gameplay-action"],
          ["hud_frame", "hud-action"],
          ["clean_frame", "gameplay-start"],
          ["burst_frame", "gameplay-before-input"],
        ].map(async ([kind, cameraLabel], i) => {
          const id = `${vp.id}-${i}`;
          const image = encodePngRgba({ width: 2, height: 2,
            rgba: new Uint8Array(16).fill(builds.length * 17 + i + (vp.id === "mobile" ? 5 : 0)) });
          if (vp.id === "desktop" && i === 0) firstFrameByDigest.set(digest, image);
          const file = path.join(params.evidenceOutputDir, "frames", `${id}.png`);
          await writeFile(file, image);
          return { id, kind, cameraLabel, tick: i, timestampMs: i * 16,
            relPath: path.relative(params.evidenceBaseDir!, file).split(path.sep).join("/"), sha256Hex: sha256Hex(image) };
        })),
      })));
      return PlaytestEvidenceSchema.parse({
        ...base,
        visualReviewEvidence: captures.find(c => c.viewport.id === "desktop"),
        visualReviewManifests: captures,
        ...(engineId === "three-3d"
          ? {
              sceneAudit: {
                schemaVersion: 2, passed: true, probeDetected: true, defects: [], blockingDefectCodes: [],
                warningDefectCodes: [], viewports: captures.map(c => ({
                  schemaVersion: 2, viewportId: c.viewport.id, probeDetected: true, webgpuSubmittedFrames: 150,
                  actionFrame: { tick: 0, sha256Hex: c.frames[0]!.sha256Hex }, worldLuminanceSpreadP95P10: 0.48,
                  shadowMapEnabled: true, activeShadowLightCount: 1, visibleShadowCasterCount: 4, visibleShadowReceiverCount: 2,
                  unlitOpaqueWorldMeshRatio: 0, unlitOpaqueWorldTriangleRatio: 0,
                  repeatedPrimitiveDressingInstances: 0, texturedWorldSurfaceCount: 30,
                })),
              },
              gpuCapabilityProbe: {
                isSecureContext: true, hasNavigatorGpu: true, adapterInfoRedacted: false,
                isSoftwareFallback: false, confidence: "verified", requestedBackend: "webgpu",
                activeBackend: "webgpu", deviceLostCount: 0,
              },
            }
          : {}),
        environments: base.environments.map(env => ({
          ...env,
          ...(engineId === "phaser-2d"
            ? {
                gameplayCanvasBackend: "canvas2d" as const,
                actionFrameCadence: {
                  mode: "representative-action-raf" as const,
                  intervals: 120, measuredMs: 2000, medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 17.5, over33ms: 0, over50ms: 0,
                },
              }
            : {
                gameplayCanvasBackend: "webgpu" as const,
                frameTiming: {
                  source: "webgpu-submit" as const, firstSceneFrameMs: 420, frameCount: 180, steadyIntervals: 170,
                  steadyP50Ms: 16.7, steadyP95Ms: 17.2, steadyP99Ms: 18.0, over50ms: 0,
                },
              }),
        })),
      });
    };

    let evalCalls = 0;
    const host = new StudioHost({
      playtest, maxVisualRefinementRounds: 2, blenderExecutor: null,
      visualCriticAdapter: {
        modelId: "blind-model", requiresDualViewport: true,
        async evaluateBlindFrames(packet) {
          evalCalls += 1;
          evaluatedDigests.push(packet.artifactDigestHex);
          criticPrompts.push(packet.userPrompt);
          for (const frame of packet.frames) criticFrameBytes.push(frame.bytes);
          const passed = evalCalls >= 3;
          const score = evalCalls === 1 ? 62 : evalCalls === 2 ? 79 : 88;
          const minCritical = evalCalls === 2 ? 62 : score;
          return {
            dimensionScores: ["composition_spatial_depth", "geometry_proportion", "lighting_pbr_reflections",
              "atmosphere_color_cohesion", "motion_camera_craft", "gameplay_readability"]
              .map((dimension, idx) => ({ dimension, score: idx === 1 ? minCritical : score, rationale: "Checked" })),
            overallScore: score, minCriticalScore: minCritical, confidence: 0.95,
            defects: passed ? [] : [{
              defectId: "frame-focus", severity: "major", dimension: "geometry_proportion",
              frameIds: ["Frame 1", "Frame 2"],
              observedProblem: evalCalls === 2 ? "Refine foreground silhouette contrast" : "Flat composition",
              regionHint: "Center", targetSlotOrModule: "foreground", reproducibleCheck: "Inspect main action frame",
            }],
            unmetUserRequirements: [],
            observations: visibleOutcomes(packet.originalPrompt),
            decision: passed ? "visual_passed" : "needs_targeted_refinement",
          };
        },
        async compareBlindPairwise(packet) {
          for (const frame of [...packet.leftFrames, ...packet.rightFrames]) criticFrameBytes.push(frame.bytes);
          const leftIsB = packet.presentedOrder[0] === "B";
          return { winner: leftIsB ? "left" : "right", scoreDelta: leftIsB ? -15 : 15, rationale: "Clear upgrade" };
        },
      },
      codingSessionFactory: ({ playtestCandidate }) => {
        const session = makeMockSession();
        return {
          ...session,
          async run(req) {
            if (req.stageRouting?.stage === "targeted-refinement") {
              authorReqs.push(req);
              const main = path.join(req.workspaceDir, "src/main.ts");
              expect(await readFile(main, "utf8")).toContain("private working head");
              expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("private working head");
              await writeFile(main, await readFile(main, "utf8") + "\nconsole.info('author final polish');\n");
              return {
                attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
                finalText: "Polished foreground silhouette", provider: "mock", modelId: "mock-model",
                inputTokens: 100, outputTokens: 50, costUsd: 0.05,
                snapshot: await session.exportSnapshot(),
                stageReceipt: StageExecutionReceiptSchema.parse({
                  stage: "targeted-refinement", status: "pending", assignedProviderId: "mock",
                  assignedModelId: "mock-model", runId: "author-r1", wallTimeMs: 15,
                  updatedAtIso: new Date().toISOString(),
                }),
              };
            }
            expect(req.stageRouting?.continuation).toBeUndefined();
            const result = await session.run(req);
            const main = path.join(req.workspaceDir, "src/main.ts");
            const firstCheck = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(firstCheck.promotable, firstCheck.summary).toBe(true);
            await writeFile(main, await readFile(main, "utf8") + "\nconsole.info('v1 draft');");
            const secondCheck = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(secondCheck.promotable, secondCheck.summary).toBe(true);
            await writeFile(main, await readFile(main, "utf8") + "\nconsole.info('private working head');");
            const checked = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            expect(checked.promotable, checked.summary).toBe(true);
            return {
              ...result,
              stageReceipt: StageExecutionReceiptSchema.parse({
                stage: "bootstrap-playable", runId: "init", status: "pending",
                assignedProviderId: "mock", assignedModelId: "mock-model", wallTimeMs: 10,
                updatedAtIso: new Date().toISOString(),
              }),
            };
          },
        };
      },
    });
    host.subscribe(({ event, turnToken }) => {
      if (event.type === "turn_committed" && turnToken?.startsWith("review-")) commits.push(event.attemptId);
    });
    try {
      const opened = await host.createProject({
        targetDir: dir, name: "PrivateRefTest", engineId, initialPrompt: brief,
        skeletonId: "blank", autoBootstrapV1: false,
      });
      const ids = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
      const first = await host.submitAgentTurn({
        ...ids, expectedRevision: 0, expectedCasVersion: 0, prompt: brief, userAttachments,
      });
      expect(first.committed, first.errorMessage).toBe(true);
      await host.awaitCreationReview();

      const receipt = (await loadCreationJobReceipt(dir))!;
      expect(receipt).toMatchObject({
        stage: "deliverable", deliverableRevision: 2, activeDraftRevision: 2, refinementRoundsCompleted: 1,
      });
      expect(commits).toHaveLength(1);
      expect(receipt.refinementFailures ?? []).toEqual([]);
      expect(authorReqs).toHaveLength(1);

      const authorReq = authorReqs[0]!;
      expect(authorReq.userPrompt).toContain("Refine foreground silhouette contrast");
      // First attachment is the sealed private draft's verified frame (distinct from v1).
      expect(evaluatedDigests).toHaveLength(3);
      expect(evaluatedDigests[1]).not.toBe(evaluatedDigests[0]);
      const draftFrameBytes = Buffer.from(authorReq.userAttachments![0]!.dataUrl!.split(",")[1]!, "base64");
      expect(draftFrameBytes).toEqual(firstFrameByDigest.get(evaluatedDigests[1]!)!);

      if (allowRefs) {
        expect(authorReq.userPrompt).toContain("Author-only shot index");
        expect(authorReq.userPrompt).toContain("Reference 1 (scene)");
        expect(authorReq.userPrompt).toContain("Reference 2 (UI)");
        expect(authorReq.userAttachments).toHaveLength(10); // 8 verified draft frames + 2 creator refs
        expect(authorReq.userAttachments!.slice(8)).toEqual(userAttachments);
      } else {
        expect(authorReq.userPrompt).not.toContain("Author-only shot index");
        expect(authorReq.userAttachments).toHaveLength(8); // 8 verified draft frames only, refs stripped by policy
      }

      // Blind critic MUST NEVER see creator reference images or author-only shot index!
      for (const prompt of criticPrompts) {
        expect(prompt).not.toContain("Author-only shot index");
      }
      for (const bytes of criticFrameBytes) {
        expect(bytes.equals(refScenePng)).toBe(false);
        expect(bytes.equals(refHudPng)).toBe(false);
      }

      const finalMain = await readFile(path.join(dir, "src/main.ts"), "utf8");
      expect(finalMain).toContain("private working head");
      expect(finalMain).toContain("author final polish");
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

describe("Production receipt and asset regressions", () => {
  const verified: BlenderCapabilityReport = {
    available: true, gltfExporterAvailable: true, sandboxMode: "os-sandbox-verified", verificationStatus: "verified",
    supportedRecipes: ["hero-sports-car-lod0"], maxConcurrency: 1, defaultWallClockSec: 180,
  };

  it("shares a startup probe across project open and first turn, retaining the exact brief and ready capability", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "w35-warm-"));
    const warm = vi.fn(async () => verified);
    const executor = { warmSandboxVerification: warm, probeCapabilities: vi.fn(), runAssetJob: vi.fn() };
    const original = "  AAA WebGPU driving with Blender.\n" + "夜景".repeat(1000) + " Take several hours.\n";
    let observed: CodingRunRequest | undefined;
    let design: string | undefined;
    const host = new StudioHost({ playtest: makePassingPlaytest(), blenderExecutor: executor,
      codingSessionFactory: () => ({ ...makeMockSession(), async run(request) {
        observed = request;
        design = JSON.parse(await readFile(path.join(request.workspaceDir, "design-constraints.json"), "utf8")).creatorRequest;
        throw new Error("Stop after checking first message");
      } }),
    });
    try {
      await Promise.resolve();
      expect(warm).toHaveBeenCalledOnce();
      await host.createProject({ targetDir: dir, name: "Warm", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false });
      await host.closeProject();
      const project = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
      await host.submitAgentTurn({ projectId: project.project.projectId, projectSessionId: project.projectSessionId,
        expectedRevision: 0, expectedCasVersion: project.pointers.casVersion, prompt: original, effortMode: "auto" });
      expect(warm).toHaveBeenCalledOnce();
      expect(observed?.stageRouting?.blenderCapability).toEqual(verified);
      expect(observed?.stageRouting?.blenderProbePending).toBeUndefined();
      expect(observed?.userPrompt.startsWith("Phase 1")).toBe(true);
      const scope = observed?.stageRouting?.boundedContextPrompt;
      expect(scope).toBeTruthy();
      for (const term of ["compile_environment_asset", "run_blender_asset_job", "createConfiguredGltfLoader"]) {
        expect(scope?.split(term)).toHaveLength(2);
        expect(observed?.userPrompt).not.toContain(term);
      }
      expect(scope).not.toContain(original.trim());
      expect(observed?.userPrompt).toContain(original);
      expect(observed?.userPrompt.split(original.trim())).toHaveLength(2);
      expect(design).toBe(original);
      expect((await loadCreationJobReceipt(dir))?.originalPrompt).toBe(original);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps default initial creation and sealed v0 resume unbounded without wall-clock deadline aborts", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "w35-resume-"));
    const playtest = makePassingPlaytest();
    const pass = playtest.run.bind(playtest);
    vi.spyOn(playtest, "run").mockImplementationOnce(async params => ({
      ...await pass(params), verificationLevel: "failed", promotable: false,
    }));
    const host = new StudioHost({ playtest, blenderExecutor: null, codingSessionFactory: makeMockSession });
    const deadline = vi.spyOn(StageModelRouter.prototype, "turnDeadlineMs");
    try {
      const project = await host.createProject({ targetDir: dir, name: "Resume", engineId: "three-3d",
        skeletonId: "blank", autoBootstrapV1: false });
      const request = { projectId: project.project.projectId, projectSessionId: project.projectSessionId,
        expectedRevision: 0, expectedCasVersion: project.pointers.casVersion, prompt: "Build an AAA rally",
        effortMode: "auto" as const, maxAiRepairRounds: 0 };
      const first = await host.submitAgentTurn(request);
      expect(first.errorCode, first.errorMessage).toBe("PLAYTEST_REJECTED");
      expect(vi.mocked(playtest.run).mock.calls[0]?.[0].experienceReviewRequest).toMatchObject({
        intent: request.prompt, audio: "measure",
        coreLoop: "Accelerate, drift corners, and beat the timer",
        keyChoices: ["Late apex drift", "Boost timing"],
      });
      expect((await loadCreationJobReceipt(dir))?.iterationPlan?.attemptId).toBe(first.attemptId);
      expect(deadline.mock.results[0]?.value).toBeNull();
      const { candidateSourceRev, baseline } = first.failedDiagnosis!;
      expect(candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
      const resumed = await host.submitAgentTurn({ ...request, resumeFromCandidateSourceRev: candidateSourceRev!,
        resumeCandidateBaseline: baseline! });
      expect(resumed.committed, resumed.errorMessage).toBe(true);
      expect(resumed.revision?.revision).toBe(1);
      expect(vi.mocked(playtest.run).mock.calls[1]?.[0].experienceReviewRequest)
        .toEqual(vi.mocked(playtest.run).mock.calls[0]?.[0].experienceReviewRequest);
      const resumedPlan = (await loadCreationJobReceipt(dir))?.iterationPlan;
      expect(resumedPlan?.attemptId).toBe(resumed.attemptId);
      expect(resumedPlan?.observation?.artifactDigestHex).toBe(resumed.revision?.artifactDigestHex);
      expect(deadline.mock.calls[1]).toEqual(["bootstrap-playable", Number.POSITIVE_INFINITY, candidateSourceRev, undefined]);
      expect(deadline.mock.results[1]?.value).toBeNull();
    } finally {
      deadline.mockRestore();
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("retains the authorized limits and sealed design when resuming an interrupted creation", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "creation-plan-"));
    const playtest = makePassingPlaytest();
    const pass = playtest.run.bind(playtest);
    vi.spyOn(playtest, "run").mockImplementationOnce(async params => ({
      ...await pass(params), verificationLevel: "failed", promotable: false,
    }));
    const requests: CodingRunRequest[] = [];
    const host = new StudioHost({ playtest, blenderExecutor: null, codingSessionFactory: () => {
      const session = makeMockSession();
      return { ...session, async run(request) {
        requests.push(request);
        return { ...await session.run(request), costUsd: 0.25 };
      } };
    } });
    try {
      const project = await host.createProject({ targetDir: dir, name: "Resume", engineId: "three-3d",
        skeletonId: "blank", autoBootstrapV1: false });
      const request = { projectId: project.project.projectId, projectSessionId: project.projectSessionId,
        expectedRevision: 0, expectedCasVersion: project.pointers.casVersion, prompt: "Make an interactive diorama",
        maxAiRepairRounds: 0 };
      const first = await host.submitAgentTurn({ ...request, depthMode: "deep-aaa" },
        { budgetOverride: { maxCostUsd: 2, maxRefinementRounds: 1 } });
      expect(first.errorCode, first.errorMessage).toBe("PLAYTEST_REJECTED");
      const { candidateSourceRev, baseline } = first.failedDiagnosis!;
      const resumed = await host.submitAgentTurn({ ...request, resumeFromCandidateSourceRev: candidateSourceRev!,
        resumeCandidateBaseline: baseline! });
      expect(resumed.committed, resumed.errorMessage).toBe(true);
      expect(requests[1]?.stageRouting?.deepCreationBudget).toMatchObject({
        mode: "deep-aaa", maxCostUsd: 1.75, maxRefinementRounds: 1,
      });
      expect(requests[1]?.userPrompt).toContain("Boost timing");
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports immediate manual cancellation while distinguishing explicit custom turnDeadlineMs budget stops", async () => {
    // 1. Default modes (deep-aaa / auto-refine / fast-prototype) do not arm any wall-clock deadline; manual cancel works immediately.
    for (const depthMode of ["deep-aaa", "auto-refine", "fast-prototype"] as const) {
      const dir = await mkdtemp(path.join(os.tmpdir(), `w35-no-limit-${depthMode}-`));
      let releaseTurn!: () => void;
      const started = new Promise<void>((resolve) => { releaseTurn = resolve; });
      const host = new StudioHost({
        playtest: makePassingPlaytest(),
        blenderExecutor: null,
        codingSessionFactory: () => {
          const base = makeMockSession();
          return {
            ...base,
            async run(req) {
              await writeFile(path.join(req.workspaceDir, "src/main.ts"), `// partial ${depthMode}\n`, "utf8");
              releaseTurn();
              return new Promise((resolve) => {
                const finishCancelled = () => {
                  void base.exportSnapshot().then((snapshot) =>
                    resolve({
                      attemptId: req.attemptId,
                      disposition: "cancelled",
                      settled: false,
                      cancelled: true,
                      finalText: "",
                      provider: "mock",
                      modelId: "mock-model",
                      inputTokens: 0,
                      outputTokens: 0,
                      costUsd: 0,
                      snapshot,
                    }),
                  );
                };
                if (req.signal?.aborted) {
                  finishCancelled();
                } else {
                  req.signal?.addEventListener("abort", finishCancelled, { once: true });
                }
              });
            },
          };
        },
      });
      const deadlineSpy = vi.spyOn(StageModelRouter.prototype, "turnDeadlineMs");
      try {
        const project = await host.createProject({
          targetDir: dir,
          name: `Cancel-${depthMode}`,
          engineId: "three-3d",
          skeletonId: "blank",
          autoBootstrapV1: false,
        });
        const turnPromise = host.submitAgentTurn({
          projectId: project.project.projectId,
          projectSessionId: project.projectSessionId,
          expectedRevision: 0,
          expectedCasVersion: project.pointers.casVersion,
          prompt: "Build an open-world 3D racer",
          depthMode,
          maxAiRepairRounds: 0,
        });
        await started;
        expect(deadlineSpy.mock.results[0]?.value).toBeNull();
        const cancelRes = await host.cancelActiveTurn({
          projectId: project.project.projectId,
          projectSessionId: project.projectSessionId,
        });
        expect(cancelRes.outcome).toBe("cancelled");
        const turnRes = await turnPromise;
        expect(turnRes.committed).toBe(false);
        expect(["CANCELLED", "TURN_CANCELLED"]).toContain(turnRes.errorCode);
        expect(turnRes.resumableCandidate?.candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
      } finally {
        deadlineSpy.mockRestore();
        await host.close();
        await rm(dir, { recursive: true, force: true });
      }
    }

    // 2. Explicit custom turnDeadlineMs still triggers budget stop cleanly with structured TIME_BUDGET_EXHAUSTED (not CANCELLED)
    const dir = await mkdtemp(path.join(os.tmpdir(), "w35-explicit-limit-"));
    const partial = "// partial-before-explicit-limit\n";
    const written = deferred();
    let turnSignal: AbortSignal | undefined;
    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      blenderExecutor: null,
      codingSessionFactory: () => {
        const base = makeMockSession();
        return {
          ...base,
          async run(req) {
            await writeFile(path.join(req.workspaceDir, "src/main.ts"), partial, "utf8");
            turnSignal = req.signal;
            written.release();
            return new Promise((resolve) => {
              const finishAborted = () => {
                void base.exportSnapshot().then((snapshot) =>
                  resolve({
                    attemptId: req.attemptId,
                    disposition: "cancelled",
                    settled: false,
                    cancelled: true,
                    finalText: "",
                    provider: "mock",
                    modelId: "mock-model",
                    inputTokens: 0,
                    outputTokens: 0,
                    costUsd: 0,
                    snapshot,
                  }),
                );
              };
              if (req.signal?.aborted) {
                finishAborted();
              } else {
                req.signal?.addEventListener("abort", finishAborted, { once: true });
              }
            });
          },
        };
      },
    });
    try {
      const project = await host.createProject({
        targetDir: dir,
        name: "ExplicitLimit",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      // The deadline also covers the live watcher's initial filesystem scan.
      // Advance it only once the agent has actually written resumable bytes.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const turn = host.submitAgentTurn(
        {
          projectId: project.project.projectId,
          projectSessionId: project.projectSessionId,
          expectedRevision: 0,
          expectedCasVersion: project.pointers.casVersion,
          prompt: "Build an AAA open-world racer",
          depthMode: "deep-aaa",
          maxAiRepairRounds: 0,
        },
        { turnDeadlineMs: 40 },
      );
      await Promise.race([written.wait, turn]);
      vi.advanceTimersByTime(39);
      expect(turnSignal?.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(turnSignal?.aborted).toBe(true);
      const turnRes = await turn;
      expect(turnRes.committed).toBe(false);
      expect(turnRes.errorCode).toBe("TIME_BUDGET_EXHAUSTED");
      expect(turnRes.errorMessage).toContain("Creation deadline exceeded");
      expect(turnRes.resumableCandidate?.candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
      const store = new LocalCasStore(path.join(dir, ".pressmake", "cas"));
      expect(await store.readSourceFile(turnRes.resumableCandidate!.candidateSourceRev, "src/main.ts")).toBe(partial);
      const receipt = await loadCreationJobReceipt(dir);
      expect(receipt?.stage).toBe("stopped_with_gaps");
      expect(receipt?.unmetRequirements).toContain("Time budget reached");
      expect(receipt?.stageReceipts?.find((r) => r.stage === "bootstrap-playable")).toMatchObject({
        status: "skipped_unmet",
        outcome: "budget_exhausted",
      });
    } finally {
      vi.useRealTimers();
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each(["success", "tampered", "foreign", "stale", "moved"])("reauthorizes only sealed first-attempt slot grants on retry (%s)", async scenario => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "w35-retry-"));
    const playtest = makePassingPlaytest();
    const pass = playtest.run.bind(playtest);
    vi.spyOn(playtest, "run").mockImplementationOnce(async params => ({
      ...await pass(params), verificationLevel: "failed", promotable: false,
    }));
    let produced = 0;
    let lod = "";
    const host = new StudioHost({ playtest, blenderExecutor: null, codingSessionFactory: ({ produceStageAsset }) => {
      const session = makeMockSession();
      return { ...session, async run(req) {
        if (!req.resumeFromCandidateSourceRev) {
          const job = await produceStageAsset!(road("retry-road"));
          lod = job.entries.at(-1)!.glbRelPath;
          produced++;
        } else if (scenario === "tampered") {
          await writeFile(path.join(req.workspaceDir, lod), "tampered");
        } else if (scenario === "moved") {
          const file = path.join(req.workspaceDir, "assets/slot-adoptions.json");
          const doc = JSON.parse(await readFile(file, "utf8"));
          doc.slots.other = doc.slots["retry-road"];
          delete doc.slots["retry-road"];
          await writeFile(file, JSON.stringify(doc));
        }
        return session.run(req);
      } };
    } });
    try {
      const opened = await host.createProject({ targetDir: dir, name: "Retry", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false });
      const request = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId,
        expectedRevision: 0, expectedCasVersion: 0, prompt: "Build a detailed 3D city", maxAiRepairRounds: 0 };
      const first = await host.submitAgentTurn(request);
      expect(first.errorCode, first.errorMessage).toBe("PLAYTEST_REJECTED");
      const { candidateSourceRev, baseline } = first.failedDiagnosis!;
      const jobs = await host.getAssetProductionJobManager();
      expect(jobs.getPersistedRecords()[0]?.adopted).toBe(false);
      if (scenario === "foreign" || scenario === "stale") {
        const file = path.join(dir, ".pressmake/asset-jobs/slot-rollbacks.json");
        const doc = JSON.parse(await readFile(file, "utf8"));
        const grant = doc.rollbacks[Object.keys(doc.rollbacks)[0]!];
        if (scenario === "foreign") grant.projectId = "another";
        else grant.baseCasVersion = 99;
        await writeFile(file, JSON.stringify(doc));
      }
      const resumed = await host.submitAgentTurn({ ...request, resumeFromCandidateSourceRev: candidateSourceRev!,
        resumeCandidateBaseline: baseline! });
      expect(produced).toBe(1);
      if (scenario === "success") expect(resumed.committed, resumed.errorMessage).toBe(true);
      expect(jobs.getPersistedRecords()[0]?.adopted).toBe(scenario === "success");
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("does not offer promotion until the trusted first-turn probe is present", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "w35-probe-required-"));
    const checks: boolean[] = [];
    const host = new StudioHost({ playtest: makePassingPlaytest(), blenderExecutor: null,
      codingSessionFactory: ({ playtestCandidate }) => {
        const session = makeMockSession();
        return { ...session, async run(req) {
          const result = await session.run(req);
          const file = path.join(req.workspaceDir, "design-constraints.json");
          const design = JSON.parse(await readFile(file, "utf8"));
          for (const probe of [undefined, { action: "missing inputs" }, design.experienceProbe]) {
            await writeFile(file, JSON.stringify({ ...design, experienceProbe: probe }));
            const checked = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
            checks.push(checked.promotable);
            if (!checked.promotable) expect(checked.summary).toContain("Minimal experienceProbe");
          }
          return result;
        } };
      } });
    try {
      const opened = await host.createProject({ targetDir: dir, name: "Probe", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false });
      const turn = await host.submitAgentTurn({ projectId: opened.project.projectId, projectSessionId: opened.projectSessionId,
        expectedRevision: 0, expectedCasVersion: 0, prompt: "Create a 3D maze", maxAiRepairRounds: 0 });
      expect(turn.committed, turn.errorMessage).toBe(true);
      expect(checks).toEqual([false, false, true]);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("drops resolved unavailable probes so the same Worker can recover", async () => {
    const warm = vi.fn(async () => verified).mockResolvedValueOnce({ ...verified, available: false, sandboxMode: "unavailable" });
    const executor = { warmSandboxVerification: warm, probeCapabilities: vi.fn(), runAssetJob: vi.fn() };
    expect((await blenderStageContext(executor)).blenderCapability?.available).toBe(false);
    expect((await blenderStageContext(executor)).blenderCapability?.available).toBe(true);
    expect(warm).toHaveBeenCalledTimes(2);
  });

  it("bounds the shared warmup wait at 2.5s, preserves late success and releases cancelled waiters", async () => {
    vi.useFakeTimers();
    try {
      let ready!: (value: BlenderCapabilityReport) => void;
      const flight = new Promise<BlenderCapabilityReport>(resolve => { ready = resolve; });
      const executor = { warmSandboxVerification: vi.fn(() => flight), probeCapabilities: vi.fn(), runAssetJob: vi.fn() };
      const first = blenderStageContext(executor);
      await vi.advanceTimersByTimeAsync(2_499);
      const second = blenderStageContext(executor);
      const controller = new AbortController();
      const cancelled = blenderStageContext(executor, controller.signal);
      controller.abort();
      await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(1);
      await expect(first).resolves.toEqual({ blenderProbePending: true });
      ready(verified);
      await expect(second).resolves.toEqual({ blenderCapability: verified });
      await expect(blenderStageContext(executor)).resolves.toEqual({ blenderCapability: verified });
      expect(executor.warmSandboxVerification).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.runIf(seatbelt)("[Seatbelt] warms Seatbelt and records only a CAS-published produceStageAsset Blender receipt", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "w35-blender-receipt-"));
    let key = "";
    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      codingSessionFactory: ({ produceStageAsset }) => {
        const session = makeMockSession();
        return { ...session, async run(req) {
          const record = await produceStageAsset!(blenderSpec);
          key = record.blenderJobReceipts[0]!;
          expect(key).toBe(record.blenderReceipt?.jobKey);
          expect((await loadCreationJobReceipt(dir))?.blenderJobReceipts).toEqual([]);
          return session.run(req);
        } };
      },
    });
    try {
      const warm = vi.spyOn(host.getBlenderExecutor()!, "warmSandboxVerification");
      host.prewarmBlenderCapabilities();
      const created = await host.createProject({
        targetDir: dir, name: "Sandbox", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false,
      });
      const result = await host.submitAgentTurn({ projectId: created.project.projectId,
        projectSessionId: created.projectSessionId, expectedRevision: 0, expectedCasVersion: 0,
        prompt: "Build a neon rally game with a Blender street lamp." });
      expect(result.committed, result.errorMessage).toBe(true);
      await host.awaitCreationReview();
      expect(warm).toHaveBeenCalledOnce();
      const receipt = await loadCreationJobReceipt(dir);
      expect(receipt?.blenderJobReceipts).toEqual([key]);
      expect(receipt?.machineChecks).toMatchObject([{ revision: 1, blender: "satisfied" }]);
      expect(receipt?.checkpoint?.casVersion).toBe(result.publication?.casVersion);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  }, 90_000);

  it("keeps one paused blank job through publication, rejects concurrent adoption and leaves stale CAS bytes intact", async () => {
    const started = deferred();
    const gate = deferred();
    const { host, dir, ids, cleanup } = await blankProject(async () => { started.release(); await gate.wait; });
    const pushes: string[] = [];
    host.subscribe(ev => {
      if (ev.event.type === "live_stage_progress") pushes.push(ev.event.snapshot.jobId);
    });
    try {
      const manager = await host.getAssetProductionJobManager();
      const request = {
        ...ids, expectedRevision: 0, expectedCasVersion: 0, turnToken: "first-deep", depthMode: "deep-aaa" as const,
        prompt: "Build a tactile neon mountain rally prototype with wet reflections.",
      };
      const turn = host.submitAgentTurn(request);
      await Promise.race([started.wait, turn.then(() => { throw new Error("Turn did not run"); })]);
      const jobId = pushes[0]!;
      expect((await host.pauseCreationJob({ ...ids, jobId, turnToken: request.turnToken })).paused).toBe(true);
      const batch = await manager.runBatch([road("road-c")]);
      expect(batch.adoptedSlots).toEqual([]);
      expect(batch.completedCount).toBe(1);
      expect((await host.getProjectState()).pointers.casVersion).toBe(0);
      gate.release();
      const result = await turn;
      expect(result.committed, result.errorMessage).toBe(true);
      expect([...new Set(pushes)]).toEqual([jobId]);
      expect(await loadCreationJobReceipt(dir)).toMatchObject({
        jobId, depthMode: "deep-aaa", paused: true, activeDraftRevision: 1,
        stageReceipts: [{ status: "completed", artifactDigestHex: result.revision!.artifactDigestHex }],
      });
      const file = path.join(dir, ".pressmake", "creation-job.json");
      const paused = await readFile(file);
      for (const expectedRevision of [0, 1]) {
        const rejected = await host.submitAgentTurn({
          ...request, expectedRevision, depthMode: "auto-refine", turnToken: "expired",
        }).catch((error: Error) => error);
        expect(rejected instanceof Error || !rejected.committed).toBe(true);
        expect(await readFile(file)).toEqual(paused);
      }
    } finally {
      gate.release();
      await cleanup();
    }
  });

  it.each(["adopt", "revert", "candidate"])("supports a normal edit after %s and still protects external changes", async action => {
    const { host, dir, submit, cleanup } = await blankProject();
    try {
      const first = await submit();
      expect(first.committed, first.errorMessage).toBe(true);
      const manager = await host.getAssetProductionJobManager();
      const batch = await manager.runBatch([road("road-d")], { adoptOnComplete: action !== "candidate" });
      expect(batch.completedCount).toBe(1);
      expect(batch.adoptedSlots, batch.unmetRequirements.join(", ")).toEqual(action === "candidate" ? [] : ["road-d"]);
      if (action === "revert") {
        const undo = await manager.revertAdoptedSlot("road-d");
        expect(undo.reverted, undo.reason).toBe(true);
      }
      const { pointers, syncState } = await host.getProjectState();
      expect(pointers.casVersion).toBe(action === "candidate" ? 1 : action === "adopt" ? 2 : 3);
      expect(syncState.syncedCasVersion).toBe(pointers.casVersion);
      expect(syncState.pendingSyncSourceRev).toBeNull();
      const next = await submit();
      expect(next.committed, next.errorMessage).toBe(true);
      const external = path.join(dir, "src", "manual.ts");
      await writeFile(external, "// local edit");
      const rejected = await submit().catch((error: Error & { code?: string }) => ({ errorCode: error.code }));
      expect(rejected.errorCode).toBe("MANUAL_EDIT_CONFLICT");
      expect(await readFile(external, "utf8")).toBe("// local edit");
    } finally {
      await cleanup();
    }
  });

  async function produceAndAdopt(host: StudioHost, dir: string, slotId: string, expectedCasVersion: number) {
    const manager = await host.getAssetProductionJobManager();
    const batch = await manager.runBatch([road(slotId)]);
    expect(batch.unmetRequirements).toEqual([]);
    expect(batch.adoptedSlots).toEqual([]);
    expect(batch.currentCasVersion).toBe(expectedCasVersion);
    expect(batch.records).toHaveLength(1);
    const candidate = batch.records[0]!;
    expect(candidate).toMatchObject({ slotId, status: "completed", adopted: false,
      artifactDigestHex: expect.stringMatching(/^[a-f0-9]{64}$/), assetReceipt: { stages: ["produced"] } });
    expect(candidate.rollbackToken).toBeUndefined();
    expect(candidate.entries.length).toBeGreaterThan(0);
    for (const entry of candidate.entries) {
      await expect(readFile(path.join(dir, entry.glbRelPath))).rejects.toMatchObject({ code: "ENOENT" });
      expect(sha256Hex(await readFile(path.join(manager.candidateDir, entry.glbRelPath)))).toBe(entry.glbSha256Hex);
    }
    expect((await host.getProjectState()).pointers.casVersion).toBe(expectedCasVersion);

    const adoption = await manager.adoptCompletedJob(candidate.jobKey, {
      expectedCasVersion, expectedArtifactDigestHex: candidate.artifactDigestHex!,
    });
    expect(adoption.adopted, adoption.reason).toBe(true);
    expect(adoption.nextCasVersion).toBe(expectedCasVersion + 1);
    expect(adoption.rollbackToken).toBeTruthy();
    expect((await host.getProjectState()).pointers.casVersion).toBe(expectedCasVersion + 1);
    const adopted = manager.getPersistedRecords().find(record => record.jobKey === candidate.jobKey)!;
    expect(adopted).toMatchObject({ slotId, adopted: true, adoptedCasVersion: expectedCasVersion + 1,
      artifactDigestHex: candidate.artifactDigestHex, rollbackToken: adoption.rollbackToken,
      assetReceipt: { stages: ["produced", "staged", "adopted"] } });
    for (const entry of candidate.entries) {
      expect(sha256Hex(await readFile(path.join(dir, entry.glbRelPath)))).toBe(entry.glbSha256Hex);
    }
    expect(candidate.adopted).toBe(false);
    return adopted;
  }

  it.each([false, true])("undoes only road-a and consumes its token (legacy=%s)", async legacy => {
    const { host, dir, ids, cleanup } = await blankProject();
    try {
      const manifest = path.join(dir, "src", "assets.manifest.json");
      const original = AssetsManifestSchema.parse({
        schemaVersion: 1, slots: ["road-a", "road-b"].map(slotId => ({
          slotId, label: slotId, kind: "model3d", adoptedPath: `assets/${slotId}.glb`,
          adoptedHash: "a".repeat(64), provenance: { source: "procedural", license: "CC0" },
        })),
      });
      await writeFile(manifest, JSON.stringify(original));
      expect((await host.resolveExternalWorkspaceChanges({ ...ids, expectedCasVersion: 0, mode: "adopt" })).ok).toBe(true);
      const manager = await host.getAssetProductionJobManager();
      const first = await produceAndAdopt(host, dir, "road-a", 1);
      const token = first.rollbackToken!;
      const file = path.join(dir, ".pressmake", "asset-jobs", "slot-rollbacks.json");
      if (legacy) {
        const log = JSON.parse(await readFile(file, "utf8"));
        log.rollbacks[token] = {
          token, slotId: "road-a", previousSlotRecord: null,
          previousManifestRaw: JSON.stringify(original), createdAtIso: new Date().toISOString(),
        };
        await writeFile(file, JSON.stringify(log));
      }
      await produceAndAdopt(host, dir, "road-b", 2);
      const read = async () => AssetsManifestSchema.parse(JSON.parse(await readFile(manifest, "utf8"))).slots;
      const before = await read();
      expect(before[1]?.adoptedPath).toContain("assets/env/jobs/road-b/");
      expect((await manager.revertAdoptedSlot("road-a", { expectedCasVersion: 2 })).reverted).toBe(false);
      const undo = await manager.revertAdoptedSlot("road-a", { expectedCasVersion: 3 });
      expect(undo.reverted, undo.reason).toBe(true);
      expect(await read()).toEqual([original.slots[0], before[1]]);
      expect(JSON.parse(await readFile(file, "utf8")).rollbacks[token]).toBeUndefined();
      expect((await manager.revertAdoptedSlot("road-a")).reverted).toBe(false);
      expect((await host.getProjectState()).pointers.casVersion).toBe(4);
    } finally {
      await cleanup();
    }
  });

  it("refuses rollback after a newer source revision replaces the slot bytes", async () => {
    const { host, dir, ids, cleanup } = await blankProject();
    try {
      const first = await produceAndAdopt(host, dir, "road-e", 0);
      const file = first.entries.find(e => e.lodTier === "near-0-30m")!;
      const target = path.join(dir, file.glbRelPath);
      await writeFile(target, "external replacement");
      expect((await host.resolveExternalWorkspaceChanges({ ...ids, expectedCasVersion: 1, mode: "adopt" })).ok).toBe(true);
      const current = await host.getAssetProductionJobManager();
      const undo = await current.revertAdoptedSlot("road-e", { expectedCasVersion: 2 });
      expect(undo.reverted).toBe(false);
      expect(undo.reason).toContain("GLB has changed");
      expect((await host.getProjectState()).pointers.casVersion).toBe(2);
      expect(await readFile(target, "utf8")).toBe("external replacement");
    } finally {
      await cleanup();
    }
  });

  it.runIf(seatbelt).each(["cancel", "close"])("[Seatbelt] drains a live Blender process and its journal before %s returns", async action => {
    const { host, dir, ids, cleanup } = await blankProject();
    try {
      const manager = await host.getAssetProductionJobManager();
      const cap = await host.getBlenderExecutor()!.probeCapabilities({ verifySandbox: true });
      expect(cap.sandboxMode).toBe("os-sandbox-verified");
      const processes = () => execFileSync("ps", ["-ax", "-o", "pid=,command="], { encoding: "utf8" })
        .split("\n").filter(line => line.includes("--background") && line.includes("pm-blender-job-"))
        .map(line => Number(line.trim().split(/\s+/)[0]));
      const previous = new Set(processes());
      let settled = false;
      const batch = manager.runBatch([blenderSpec], { adoptOnComplete: false }).finally(() => { settled = true; });
      let pid: number | undefined;
      await vi.waitFor(() => {
        expect(manager.getActiveAssetJobSnapshots()[0]?.status).toBe("running");
        pid = processes().find(id => !previous.has(id));
        expect(pid).toBeDefined();
      }, { interval: 10, timeout: 12_000 });
      if (action === "cancel") expect((await host.cancelCreationJob(ids)).ok).toBe(true);
      else await host.close();
      expect(settled).toBe(true);
      expect(processes()).not.toContain(pid);
      expect(manager.getActiveAssetJobSnapshots()[0]?.status).toBe("cancelled");
      const journal = JSON.parse(await readFile(path.join(dir, ".pressmake", "asset-production-jobs.json"), "utf8"));
      expect(journal.jobs[(await batch).records[0]!.jobKey].status).toBe("cancelled");
      if (action === "close") await expect(manager.runBatch([])).rejects.toThrow(/closed/);
    } finally {
      await cleanup();
    }
  });
});

describe("L14 offscreen frame timing gate (performancePreserved)", () => {
  type Timing = {
    steadyP50Ms: number;
    steadyP95Ms: number;
    steadyP99Ms: number;
    over50ms: number;
    steadyIntervals?: number;
    firstSceneFrameMs?: number;
  };
  const makePerfEvidence = (desktop: Timing, mobile: Timing) => ({
    environments: [
      {
        browserName: "chromium",
        browserVersion: "136",
        gpuBackend: "angle-metal",
        renderMode: "hardware" as const,
        webgl2Available: true,
        gameplayCanvasBackend: "webgpu" as const,
        viewportId: "desktop" as const,
        viewportWidth: 1280,
        viewportHeight: 720,
        frameTiming: {
          source: "webgpu-submit" as const,
          firstSceneFrameMs: desktop.firstSceneFrameMs ?? 400,
          frameCount: 180,
          steadyIntervals: desktop.steadyIntervals ?? 100,
          steadyP50Ms: desktop.steadyP50Ms,
          steadyP95Ms: desktop.steadyP95Ms,
          steadyP99Ms: desktop.steadyP99Ms,
          over50ms: desktop.over50ms,
        },
      },
      {
        browserName: "chromium",
        browserVersion: "136",
        gpuBackend: "angle-metal",
        renderMode: "hardware" as const,
        webgl2Available: true,
        gameplayCanvasBackend: "webgpu" as const,
        viewportId: "mobile" as const,
        viewportWidth: 390,
        viewportHeight: 844,
        frameTiming: {
          source: "webgpu-submit" as const,
          firstSceneFrameMs: mobile.firstSceneFrameMs ?? 450,
          frameCount: 180,
          steadyIntervals: mobile.steadyIntervals ?? 100,
          steadyP50Ms: mobile.steadyP50Ms,
          steadyP95Ms: mobile.steadyP95Ms,
          steadyP99Ms: mobile.steadyP99Ms,
          over50ms: mobile.over50ms,
        },
      },
    ],
  });

  it("tolerates 1-2 frame GC hitches and aligns desktop 24ms / mobile 30fps budgets while keeping relative baseline guards", () => {
    const baseline = makePerfEvidence(
      { steadyP50Ms: 22, steadyP95Ms: 30, steadyP99Ms: 42, over50ms: 1 },
      { steadyP50Ms: 31, steadyP95Ms: 40, steadyP99Ms: 55, over50ms: 2 },
    );

    // Desktop up to 24/34/66 & 5% over50ms, mobile up to 34/45/75 & 8% over50ms (within relative baseline budget) pass.
    const withinNewBudgets = makePerfEvidence(
      { steadyP50Ms: 24, steadyP95Ms: 34, steadyP99Ms: 66, over50ms: 5 },
      { steadyP50Ms: 34, steadyP95Ms: 45, steadyP99Ms: 75, over50ms: 8 },
    );
    expect(performancePreserved(baseline, withinNewBudgets)).toBe(true);

    // 1-2 frame GC spike on a clean 60Hz baseline no longer vetoes visual refinement.
    const clean60Hz = makePerfEvidence(
      { steadyP50Ms: 16.7, steadyP95Ms: 17.0, steadyP99Ms: 18.0, over50ms: 0 },
      { steadyP50Ms: 16.7, steadyP95Ms: 17.5, steadyP99Ms: 20.0, over50ms: 0 },
    );
    const gcHitch = makePerfEvidence(
      { steadyP50Ms: 17.5, steadyP95Ms: 20.0, steadyP99Ms: 62.0, over50ms: 3 },
      { steadyP50Ms: 18.0, steadyP95Ms: 21.0, steadyP99Ms: 68.0, over50ms: 4 },
    );
    expect(performancePreserved(clean60Hz, gcHitch)).toBe(true);

    // Absolute ceiling breaches still fail for desktop & mobile.
    expect(performancePreserved(baseline, makePerfEvidence(
      { steadyP50Ms: 24.5, steadyP95Ms: 34, steadyP99Ms: 66, over50ms: 5 },
      { steadyP50Ms: 34, steadyP95Ms: 45, steadyP99Ms: 75, over50ms: 8 },
    ))).toBe(false);
    expect(performancePreserved(baseline, makePerfEvidence(
      { steadyP50Ms: 24, steadyP95Ms: 34, steadyP99Ms: 67, over50ms: 5 },
      { steadyP50Ms: 34, steadyP95Ms: 45, steadyP99Ms: 75, over50ms: 8 },
    ))).toBe(false);
    expect(performancePreserved(baseline, makePerfEvidence(
      { steadyP50Ms: 24, steadyP95Ms: 34, steadyP99Ms: 66, over50ms: 6 },
      { steadyP50Ms: 34, steadyP95Ms: 45, steadyP99Ms: 75, over50ms: 8 },
    ))).toBe(false);
    expect(performancePreserved(baseline, makePerfEvidence(
      { steadyP50Ms: 24, steadyP95Ms: 34, steadyP99Ms: 66, over50ms: 5 },
      { steadyP50Ms: 34.5, steadyP95Ms: 45, steadyP99Ms: 75, over50ms: 8 },
    ))).toBe(false);
    expect(performancePreserved(baseline, makePerfEvidence(
      { steadyP50Ms: 24, steadyP95Ms: 34, steadyP99Ms: 66, over50ms: 5 },
      { steadyP50Ms: 34, steadyP95Ms: 45, steadyP99Ms: 76, over50ms: 8 },
    ))).toBe(false);
    expect(performancePreserved(baseline, makePerfEvidence(
      { steadyP50Ms: 24, steadyP95Ms: 34, steadyP99Ms: 66, over50ms: 5 },
      { steadyP50Ms: 34, steadyP95Ms: 45, steadyP99Ms: 75, over50ms: 9 },
    ))).toBe(false);

    // Relative baseline regression guard remains enforced (e.g. 16.7ms -> 22ms steady p50 is >1.15x).
    expect(performancePreserved(clean60Hz, makePerfEvidence(
      { steadyP50Ms: 22.0, steadyP95Ms: 23.0, steadyP99Ms: 30.0, over50ms: 0 },
      { steadyP50Ms: 17.0, steadyP95Ms: 18.0, steadyP99Ms: 25.0, over50ms: 0 },
    ))).toBe(false);
  });
});

describe("Managed 3D model replacement dual-viewport usage evidence & cold-edit revalidation", () => {
  function makeFastBlenderExecutor(): BlenderAssetExecutor {
    const capability: BlenderCapabilityReport = {
      available: true,
      version: "5.3",
      sandboxMode: "os-sandbox-verified",
      gltfExporterAvailable: true,
      verificationStatus: "verified",
      supportedRecipes: ["street-prop-hero"],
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
    return {
      async probeCapabilities() {
        return capability;
      },
      async runAssetJob(order, ctx) {
        const outAbs = path.join(ctx.workspaceDir, ctx.outputRelDir);
        await mkdir(outAbs, { recursive: true });
        const lod0 = generateProceduralGlbBuffer({ preset: "crate", scale: 1 + (order.seed % 10) * 0.1 }).glbBuffer;
        const rawGlb = generateProceduralGlbBuffer({ preset: "crate", scale: 1.5 + (order.seed % 10) * 0.1 }).glbBuffer;
        const lod0Rel = `${ctx.outputRelDir}/${order.slotId}_lod0.glb`;
        const rawGlbRel = `${ctx.outputRelDir}/${order.slotId}_raw.glb`;
        await writeFile(path.join(ctx.workspaceDir, lod0Rel), lod0);
        await writeFile(path.join(ctx.workspaceDir, rawGlbRel), rawGlb);
        return {
          receiptVersion: 1,
          jobKey: sha256Hex(Buffer.from(`${order.jobId}:${order.slotId}:${order.seed}`)),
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
          lodEntries: [{
            slotId: order.slotId,
            archetype: "landmark-prop",
            lodTier: "near-0-30m",
            glbRelPath: lod0Rel,
            glbSha256Hex: sha256Hex(lod0),
            textureHashes: {},
            boundsMeters: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
            pivot: [0, 0, 0],
            triangleCount: 12,
            materialCount: 1,
            colliderKind: "box",
            provenance: {
              track: "blender-managed",
              originMode: order.originMode,
              compilerVersion: "blender-asset-runner-v4+blender-5.3",
              seed: order.seed,
            },
          }],
          totalBytes: lod0.byteLength + rawGlb.byteLength,
          validation: {
            zeroExternalUris: true,
            zeroSymlinkEscapes: true,
            boundsFinite: true,
            dracoVerified: false,
            preservedNodeNames: order.preserveNodes ?? ["Prop_Base"],
            animationClipsVerified: true,
            licenseProvenance: `pressmake-host-library:${order.recipeId ?? "street-prop-hero"}:strict-original`,
          },
          wallTimeMs: 5,
          reusedFromCache: false,
          warnings: [],
          completedAtIso: new Date().toISOString(),
        } satisfies BlenderAssetJobReceipt;
      },
    };
  }

  it.each(["pass", "stale_mobile", "occluded_recapture_pass", "occluded_persistent"] as const)(
    "verifies replaced Blender slot usage across desktop and mobile (%s)",
    async (mode) => {
      const dir = await mkdtemp(path.join(os.tmpdir(), `w3e-model-replace-${mode}-`));
      const playtest = makePassingPlaytest();
      const baseRun = playtest.run;
      let baselineHash = "";
      let replacementHash = "";
      let candidateAuditRuns = 0;
      let metadataEdits = 0;
      let capturedHandoffPrompt = "";

      playtest.run = async (params) => {
        const base = await baseRun(params);
        const digest = params.artifact.artifactDigestHex;
        const captures = await Promise.all(params.profile.viewports.map(async (vp) => ({
          schemaVersion: 2,
          artifactDigestHex: digest,
          seed: params.seed,
          backend: "webgpu" as const,
          viewport: { id: vp.id, width: vp.width, height: vp.height, dpr: 1 },
          exposure: 1,
          qualityTier: "high" as const,
          frames: await Promise.all(["clean_frame", "hud_frame", "hud_frame", "burst_frame"].map(async (kind, i) => {
            const id = `${vp.id}-${i}`;
            const image = encodePngRgba({
              width: 2,
              height: 2,
              rgba: new Uint8Array(16).fill((replacementHash ? 120 : 40) + i + (vp.id === "mobile" ? 10 : 0)),
            });
            const file = path.join(params.evidenceOutputDir, "frames", `${id}.png`);
            await writeFile(file, image);
            return {
              id,
              kind,
              cameraLabel: "gameplay-action",
              tick: i,
              timestampMs: i * 16,
              relPath: path.relative(params.evidenceBaseDir!, file).split(path.sep).join("/"),
              sha256Hex: sha256Hex(image),
            };
          })),
        })));

        const isCandidate = Boolean(replacementHash);
        if (isCandidate) candidateAuditRuns += 1;

        const visibleHashesFor = (vp: "desktop" | "mobile" | "mobile-landscape"): string[] => {
          if (!isCandidate) return baselineHash ? [baselineHash] : [];
          if (vp === "desktop") return [replacementHash];
          if (mode === "pass") return [replacementHash];
          if (mode === "stale_mobile") return [baselineHash];
          if (mode === "occluded_recapture_pass") return candidateAuditRuns >= 2 ? [replacementHash] : [];
          return [];
        };

        return PlaytestEvidenceSchema.parse({
          ...base,
          visualReviewEvidence: captures.find((c) => c.viewport.id === "desktop"),
          visualReviewManifests: captures,
          sceneAudit: {
            schemaVersion: 2,
            passed: true,
            probeDetected: true,
            defects: [],
            blockingDefectCodes: [],
            warningDefectCodes: [],
            viewports: captures.map((c) => ({
              schemaVersion: 2,
              viewportId: c.viewport.id,
              probeDetected: true,
              webgpuSubmittedFrames: 150,
              actionFrame: { tick: 0, sha256Hex: c.frames[0]!.sha256Hex },
              worldLuminanceSpreadP95P10: 0.48,
              shadowMapEnabled: true,
              activeShadowLightCount: 1,
              activeLightCount: 2,
              environmentActive: true,
              roughnessLayers: 3,
              visibleShadowCasterCount: 4,
              visibleShadowReceiverCount: 2,
              unlitOpaqueWorldMeshRatio: 0,
              unlitOpaqueWorldTriangleRatio: 0,
              repeatedPrimitiveDressingInstances: 0,
              texturedWorldSurfaceCount: 30,
              ...(isCandidate && c.viewport.id === "mobile" && (mode === "occluded_persistent" || (mode === "occluded_recapture_pass" && candidateAuditRuns === 1))
                ? { heroOcclusionRatio: 0.6 }
                : {}),
              visibleModelHashes: visibleHashesFor(c.viewport.id),
            })),
          },
          gpuCapabilityProbe: {
            isSecureContext: true,
            hasNavigatorGpu: true,
            adapterInfoRedacted: false,
            isSoftwareFallback: false,
            confidence: "verified",
            requestedBackend: "webgpu",
            activeBackend: "webgpu",
            deviceLostCount: 0,
          },
          environments: base.environments.map((env) => ({
            ...env,
            gameplayCanvasBackend: "webgpu" as const,
            frameTiming: {
              source: "webgpu-submit" as const,
              firstSceneFrameMs: 400,
              frameCount: 180,
              steadyIntervals: 170,
              over50ms: 0,
              steadyP50Ms: 16.7,
              steadyP95Ms: 17.5,
              steadyP99Ms: 20,
            },
          })),
        });
      };

      let reviewCalls = 0;
      const host = new StudioHost({
        playtest,
        blenderExecutor: makeFastBlenderExecutor(),
        maxVisualRefinementRounds: 1,
        visualCriticAdapter: {
          modelId: "blind-model",
          requiresDualViewport: true,
          async evaluateBlindFrames(packet) {
            reviewCalls += 1;
            const passed = reviewCalls >= 2;
            const score = passed ? 91 : 58;
            return {
              dimensionScores: [
                "composition_spatial_depth",
                "geometry_proportion",
                "lighting_pbr_reflections",
                "atmosphere_color_cohesion",
                "motion_camera_craft",
                "gameplay_readability",
              ].map((dimension) => ({ dimension, score, rationale: "Checked" })),
              overallScore: score,
              minCriticalScore: score,
              confidence: 0.95,
              defects: passed ? [] : [{
                defectId: "lamp-silhouette",
                severity: "blocker",
                dimension: "geometry_proportion",
                frameIds: ["Frame 1", "Frame 2"],
                observedProblem: "Lamp needs sharper silhouette",
                regionHint: "Road",
                targetSlotOrModule: "street-lamp-hero",
                reproducibleCheck: "Inspect lamp in desktop and mobile views",
              }],
              unmetUserRequirements: passed ? [] : ["Sharper lamp silhouette"],
              observations: visibleOutcomes(packet.originalPrompt),
              decision: passed ? "visual_passed" : "needs_targeted_refinement",
            };
          },
          async compareBlindPairwise(packet) {
            const leftIsB = packet.presentedOrder[0] === "B";
            return { winner: leftIsB ? "left" : "right", scoreDelta: leftIsB ? -14 : 14, rationale: "Cleaner geometry" };
          },
        },
        codingSessionFactory: ({ produceStageAsset }) => {
          const session = makeMockSession();
          return {
            ...session,
            async run(req) {
              if (req.stageRouting?.stage !== "targeted-refinement") {
                if (!req.stageRouting) {
                  // Cold metadata edit after reopening: preserve creatorRequest and adopted Blender files.
                  const existingDesign = JSON.parse(await readFile(path.join(req.workspaceDir, "design-constraints.json"), "utf8"));
                  await writeFile(
                    path.join(req.workspaceDir, "design-constraints.json"),
                    JSON.stringify({ ...existingDesign, gameTitle: "Updated Cold Title" }, null, 2),
                    "utf8",
                  );
                  metadataEdits++;
                  const file = path.join(req.workspaceDir, "assets/slot-adoptions.json");
                  const adoptions = JSON.parse(await readFile(file, "utf8"));
                  const slot = adoptions.slots["street-lamp-hero"];
                  // Bind the manifest after production, then remove it for two edits.
                  await writeFile(path.join(req.workspaceDir, "src/assets.manifest.json"), JSON.stringify({
                    schemaVersion: 1, slots: [2, 3].includes(metadataEdits) ? [] : [{
                      slotId: slot.slotId, label: "Lamp", kind: "model3d",
                      adoptedPath: slot.primaryGlbRelPath, adoptedHash: replacementHash,
                      provenance: { source: "procedural", license: "CC0" },
                    }],
                  }));
                  if (metadataEdits === 5) {
                    // Rewrite provenance and its claimed digest together. The following
                    // edit keeps the forged pair, so checking just the parent would pass.
                    const proofFile = path.join(req.workspaceDir, slot.provenanceRelPath);
                    const rewritten = Buffer.from((await readFile(proofFile, "utf8")) + "\n");
                    await writeFile(proofFile, rewritten);
                    slot.provenanceSha256Hex = sha256Hex(rewritten);
                    await writeFile(file, JSON.stringify(adoptions));
                  }
                  await writeFile(path.join(req.workspaceDir, "src/main.ts"), `export const v = ${metadataEdits + 2};\n`);
                  return {
                    attemptId: req.attemptId,
                    disposition: "settled",
                    settled: true,
                    cancelled: false,
                    finalText: "Updated title metadata",
                    provider: "mock",
                    modelId: "mock-model",
                    inputTokens: 10,
                    outputTokens: 10,
                    costUsd: 0,
                    snapshot: await session.exportSnapshot(),
                  };
                }
                const res = await session.run(req);
                if (req.stageRouting.stage === "bootstrap-playable" && !req.stageRouting.continuation) {
                  const job1 = await produceStageAsset!({
                    track: "blender-managed",
                    jobId: "lamp-v1",
                    order: BlenderAssetJobOrderSchema.parse({
                      jobId: "lamp-v1",
                      slotId: "street-lamp-hero",
                      mode: "parametric-library",
                      originMode: "strict-original",
                      recipeId: "street-prop-hero",
                      seed: 1,
                    }),
                  });
                  baselineHash = job1.entries[0]!.glbSha256Hex;
                  await writeFile(path.join(req.workspaceDir, "src/main.ts"), "export const v = 1;\n");
                }
                return res;
              }
              capturedHandoffPrompt = req.userPrompt;
              const job2 = await produceStageAsset!({
                track: "blender-managed",
                jobId: "lamp-v2",
                order: BlenderAssetJobOrderSchema.parse({
                  jobId: "lamp-v2",
                  slotId: "street-lamp-hero",
                  mode: "parametric-library",
                  originMode: "strict-original",
                  recipeId: "street-prop-hero",
                  seed: 2,
                }),
              });
              replacementHash = job2.entries[0]!.glbSha256Hex;
              await writeFile(path.join(req.workspaceDir, "src/main.ts"), "export const v = 2;\n");
              return {
                attemptId: req.attemptId,
                disposition: "settled",
                settled: true,
                cancelled: false,
                finalText: "Replaced street-lamp-hero",
                provider: "mock",
                modelId: "mock-model",
                stageReceipt: StageExecutionReceiptSchema.parse({
                  stage: "targeted-refinement",
                  runId: "refine-1",
                  status: "pending",
                  assignedProviderId: "mock",
                  assignedModelId: "mock-model",
                  wallTimeMs: 10,
                  updatedAtIso: new Date().toISOString(),
                }),
                inputTokens: 100,
                outputTokens: 50,
                costUsd: 0.01,
                snapshot: await session.exportSnapshot(),
              };
            },
          };
        },
      });

      try {
        const opened = await host.createProject({
          targetDir: dir,
          name: `Replace-${mode}`,
          engineId: "three-3d",
          skeletonId: "blank",
          autoBootstrapV1: false,
        });
        const ids = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
        const first = await host.submitAgentTurn({
          ...ids,
          expectedRevision: 0,
          expectedCasVersion: 0,
          prompt: "Build an AAA WebGPU street diorama with Blender street lamps.",
        });
        expect(first.committed, first.errorMessage).toBe(true);
        await host.awaitCreationReview();

        const receipt = (await loadCreationJobReceipt(dir))!;
        expect(capturedHandoffPrompt).toContain(baselineHash);
        expect(capturedHandoffPrompt).toContain("street-lamp-hero");

        const refineStage = receipt.stageReceipts!.find((r) => r.stage === "targeted-refinement");
        if (mode === "pass" || mode === "occluded_recapture_pass") {
          expect(receipt.stage, refineStage?.unmetNote).toBe("deliverable");
          expect(receipt.deliverableRevision).toBe(2);
          if (mode === "occluded_recapture_pass") {
            expect(candidateAuditRuns).toBe(2);
          }
          // Cold metadata edit after reopening reloads assetProductionJobs and keeps Blender adoption proof valid!
          if (mode === "pass") {
            await host.closeProject();
            const reopened = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
            const coldCtx = host["requireProject"]();
            expect(coldCtx.assetProductionJobs).toBeUndefined();
            const edit = await host.submitAgentTurn({
              projectId: reopened.project.projectId,
              projectSessionId: reopened.projectSessionId,
              expectedRevision: reopened.pointers.previewRev!,
              expectedCasVersion: reopened.pointers.casVersion,
              prompt: "Update title metadata",
            });
            expect(edit.committed, edit.errorMessage).toBe(true);
            expect(coldCtx.assetProductionJobs).toBeDefined();
            const refreshed = (await loadCreationJobReceipt(dir))!;
            expect(refreshed.machineChecks?.at(-1)).toMatchObject({ revision: 3, blender: "satisfied" });
            expect(refreshed.activeDraftRevision).toBe(3);
            expect(refreshed.deliverableRevision).toBeUndefined();
            expect(refreshed.refinementDraft).toBeUndefined();
            expect(refreshed.checkpoint).toBeUndefined();
            expect(refreshed.visualReviewStatus).toBe(edit.evidence?.visualDeliveryStatus === "visual_passed"
              ? "visual_passed" : "pending_visual_review");
            expect(refreshed.unmetRequirements).not.toEqual(
              expect.arrayContaining([expect.stringMatching(/Blender pipeline gap/i)]),
            );
            for (const revision of [4, 5, 6, 7, 8]) {
              const { pointers } = await host.getProjectState();
              const change = await host.submitAgentTurn({
                projectId: reopened.project.projectId, projectSessionId: reopened.projectSessionId,
                expectedRevision: pointers.previewRev!, expectedCasVersion: pointers.casVersion,
                prompt: "Update title metadata again",
              });
              expect(change.committed, change.errorMessage).toBe(true);
              const changed = (await loadCreationJobReceipt(dir))!;
              expect(changed.machineChecks?.at(-1)).toMatchObject({ revision, blender: revision === 6 ? "satisfied" : "unmet" });
            }
          }
        } else if (mode === "stale_mobile") {
          expect(candidateAuditRuns).toBe(1);
          expect(refineStage?.outcome).toBe("hard_gate_failed");
          expect(refineStage?.unmetNote).toContain("stale artifact hash");
          expect(refineStage?.unmetNote).toContain("mobile");
          expect((await host.getProjectState()).pointers.previewRev).toBe(1);
        } else {
          // Persistent occlusion recaptures once (without paying for another LLM call), fails with evidence_invalid (not misclassified as stale hash).
          expect(candidateAuditRuns).toBe(2);
          expect(refineStage?.estimatedCostUsd).toBe(0.01);
          expect(refineStage?.outcome).toBe("evidence_invalid");
          expect(refineStage?.unmetNote).toContain("occluded");
          expect(refineStage?.unmetNote).not.toContain("stale artifact hash");
          expect((await host.getProjectState()).pointers.previewRev).toBe(1);
        }
      } finally {
        await host.close();
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  it("preserves #119 author reference shot pairing alongside capability-gated 3D model guidance", () => {
    const withBlender = buildRefinementTurnPrompt({
      engineId: "three-3d",
      brief: "图 1 场景构图参考，图 2 UI 界面参考",
      constraints: [],
      defects: [],
      shots: [
        { label: "Frame 1", role: "clean_gameplay", viewport: "desktop", phase: "action" },
        { label: "Frame 2", role: "hud_overlay", viewport: "desktop", phase: "action" },
      ],
      references: [
        { number: 1, name: "scene_ref.png" },
        { number: 2, name: "hud_ref.png" },
      ],
      unmetRequirementIds: [],
      directives: [],
      readyTools: ["run_blender_asset_job"],
    });
    expect(withBlender).toContain("Reference 1 (scene) ↔ desktop clean_gameplay action Frame 1");
    expect(withBlender).toContain("Reference 2 (UI) ↔ desktop hud_overlay action Frame 2");
    expect(withBlender).toContain("mode sandboxed-script");
    expect(withBlender).toContain("pressmakeMaterialIntent");

    const withoutBlender = buildRefinementTurnPrompt({
      engineId: "three-3d",
      brief: "图 1 场景构图参考",
      constraints: [],
      defects: [],
      shots: [{ label: "Frame 1", role: "clean_gameplay", viewport: "desktop", phase: "action" }],
      references: [{ number: 1, name: "scene_ref.png" }],
      unmetRequirementIds: [],
      directives: [],
      readyTools: [],
    });
    expect(withoutBlender).toContain("Reference 1 (scene) ↔ desktop clean_gameplay action Frame 1");
    expect(withoutBlender).not.toContain("mode sandboxed-script");
    expect(withoutBlender).toContain("loadConfiguredGlb");
  });
});
