import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { LocalCasStore, encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import {
  reviewFailure,
  PLAYTEST_SUITE_VERSION,
  AssetsManifestSchema,
  ArtDirectionSchema,
  type SessionSnapshot,
  type BlenderCapabilityReport,
  PlaytestEvidenceSchema,
  StageExecutionReceiptSchema,
  type CodingRunRequest,
  type CodingSession,
  type LiveStageProgressSnapshot,
  type StageExecutionReceipt,
} from "@pressmake/protocol";
import { StageModelRouter } from "./director/stage-model-router.js";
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

// Only Seatbelt can authorize arbitrary source. Other systems must still execute the audited library.
const nativeMode = process.platform === "darwin" ? "os-sandbox-verified" : "library-only";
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

describe("Wave 3E — Real StudioHost production wiring E2E", () => {
  it(
    "injects real createLocalBlenderExecutor() by default and executes Track B street-prop-hero + Track A road-corridor + disk SHA-256 + SQLite ledger CAS adoption & revert",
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
        expect(cap.sandboxMode).toBe(nativeMode);
        expect(cap.verificationStatus).toBe(process.platform === "darwin" ? "verified" : "unsupported");
        expect(cap.sandboxVerification?.engine).toBe(process.platform === "darwin" ? "macos-seatbelt" : "none");
        if (process.platform !== "darwin") {
          const scriptSource = "bpy.ops.mesh.primitive_cube_add(size=1)";
          const rejected = await defaultBlender!.runAssetJob({
            jobId: "needs-os-sandbox", slotId: "cube", mode: "sandboxed-script", originMode: "strict-original",
            scriptSourceSha256: sha256Hex(Buffer.from(scriptSource)), seed: 1, offlineOnly: true,
            wallClockLimitSec: 60, maxOutputBytes: 16777216,
          }, { workspaceDir: projectDir, outputRelDir: "assets/denied", scriptSource });
          expect(rejected).toMatchObject({ status: "sandbox_rejected", errorCode: "SANDBOX_MODE_REJECTED" });
          await expect(readFile(path.join(projectDir, "assets/denied"))).rejects.toMatchObject({ code: "ENOENT" });
        }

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
        expect(blenderRecord!.blenderReceipt?.sandboxMode).toBe(nativeMode);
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
    const warm = vi.spyOn(host.getBlenderExecutor()!, "warmSandboxVerification");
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

      // 2. Deep 2D turns still route and report, without warming a 3D sandbox.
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
      expect(deepReq.stageRouting!.blenderCapability).toBeUndefined();
      expect(deepReq.stageRouting!.blenderProbePending).toBeUndefined();
      expect(warm).not.toHaveBeenCalled();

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

// Exercise the built-in isolated author, not the onTargetedRefinementRound shortcut.
// Only the model replies and renderer observations are simulated. Build, asset jobs,
// evidence relocation, comparison, publication and project storage run on the real Host.
describe("Background refinement promotion", () => {
  it.each(["win", "second round", "repair", "CAS changed", "crash", "fatal", "cancelled", "unsettled", "no change", "bad build",
    "head edit", "head deep", "head plateau", "head floor", "head late drift", "head broken fallback", "head lighting regression",
    "head paced", "head sparse", "head slow", "head required fps",
    ...(process.platform === "darwin" ? ["head remodel", "head stale load"] : []),
    "head unchanged", "head win", "head loss", "head invalid", "head drift", "head before return",
    "tampered GLB", "source drift", "missing trace", "regression", "slow mobile", "critic offline",
    "single regression", "hard gap only", "timeout", "invalid frames", "invalid candidate review",
    "unavailable baseline", "transient baseline", "no comparison", "tie"])(
    "seals only verified improvements after a recovered tool failure (%s)", async scenario => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "w35-promotion-"));
      const withAssets = scenario === "win" || scenario === "second round";
      const remodel = scenario === "head remodel" || scenario === "head stale load";
      const fallback = scenario === "head broken fallback";
      const floor = scenario === "head floor";
      const lighting = scenario === "head lighting regression";
      const timingHead = ["head paced", "head sparse", "head slow"].includes(scenario);
      const needsEdit = timingHead || remodel || floor || lighting || scenario === "head edit" || scenario === "head unchanged" || scenario === "head late drift";
      const models: PersistedAssetJobRecord[] = [];
      const loadedModel = (viewport: string) =>
        (scenario === "head stale load" && viewport === "mobile" ? models[0] : models.at(-1))
          ?.entries.find(l => l.lodTier === "near-0-30m")?.glbSha256Hex;
      const modelSource = (fine: boolean) => [
        `bpy.ops.mesh.primitive_uv_sphere_add(segments=${fine ? 64 : 8}, ring_count=${fine ? 32 : 6})`,
        'bpy.context.active_object.name = "Ceramic"',
      ].join("\n");
      const continuous = scenario.startsWith("head ");
      const deep = scenario === "head deep" || scenario === "head plateau";
      const reviewedDigests = new Set<string>();
      const brief = (scenario === "head required fps" ? "Maintain 60 fps. " : "") +
        (remodel ? "Use local Blender. " : lighting ? "Use dynamic lighting. " : "") +
        "Make a stylized 3D experience without external downloads or paid assets.\n" +
        "Keep motion readable and controls responsive. ".repeat(16).trim();
      const pushes: LiveStageProgressSnapshot[] = [];
      const selfChecks: string[] = [];
      const shouldRetry = ["bad build", "slow mobile", "repair"].includes(scenario);
      const grants: Array<() => Promise<unknown>> = [];
      const lastRound = scenario === "second round" ? 2 : 1;
      const produced: PersistedAssetJobRecord[] = [];
      const authorBases: number[] = [];
      const commits: string[] = [];
      const settled: number[] = [];
      const deadlines: number[] = [];
      const reviewSizes: number[] = [];
      const pairs: number[][] = [];
      const playtest = makePassingPlaytest();
      const pass = playtest.run;
      const builds: string[] = [];
      const checkedGlbs: string[] = [];
      let stagingDir = "";
      playtest.run = async params => {
        const base = await pass(params);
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
        return PlaytestEvidenceSchema.parse({
          ...base, visualReviewEvidence: captures.find(c => c.viewport.id === "desktop"), visualReviewManifests: captures,
          ...(scenario === "repair" && builds.length === 2 ? {
            promotable: false, playabilityStatus: "failed",
            assertions: base.assertions.map((item, i) => i ? item : { ...item, passed: false, message: "Control blocked" }),
          } : {}),
          ...(scenario === "missing trace" && builds.length === 2 ? { tracePath: "evidence/missing.json" } : {}),
          sceneAudit: { schemaVersion: 2, passed: true, probeDetected: true, defects: [], blockingDefectCodes: [],
            warningDefectCodes: [], viewports: captures.map(c => ({
              schemaVersion: 2, viewportId: c.viewport.id, probeDetected: true, webgpuSubmittedFrames: 150,
              ...(remodel ? { visibleModelHashes: [loadedModel(c.viewport.id)], modelSurfaces: [{
                mesh: "Ceramic", material: "Glaze", triangles: 128, bounds: [0.2, 0.2, 0.8, 0.8],
                positionSample: "cafe", modelHash: loadedModel(c.viewport.id), sourceMaps: [], missingMaps: [],
                intent: "unspecified", probeUpdates: 2, movedProbeUpdates: 1,
              }] } : {}),
              ...(lighting ? { activeLightCount: authorBases.length && c.viewport.id === "mobile" ? 0 : 3,
                environmentActive: true, roughnessLayers: 2 } : {}),
              actionFrame: { tick: 0, sha256Hex: c.frames[0]!.sha256Hex }, worldLuminanceSpreadP95P10: 0.48,
              shadowMapEnabled: true, activeShadowLightCount: 1, visibleShadowCasterCount: 4, visibleShadowReceiverCount: 2,
              unlitOpaqueWorldMeshRatio: 0, unlitOpaqueWorldTriangleRatio: 0,
              repeatedPrimitiveDressingInstances: 0, texturedWorldSurfaceCount: 30,
            })) },
          gpuCapabilityProbe: { isSecureContext: true, hasNavigatorGpu: true, adapterInfoRedacted: false,
            isSoftwareFallback: false, confidence: "verified", requestedBackend: "webgpu", activeBackend: "webgpu", deviceLostCount: 0 },
          // Run 2 offscreen measurements must survive comparison to a clean 60 Hz draft.
          environments: base.environments.map(env => ({ ...env, gameplayCanvasBackend: "webgpu",
            frameTiming: { source: "webgpu-submit", ...(builds.length === 1
              ? { firstSceneFrameMs: 410, frameCount: 180, steadyIntervals: 170, over50ms: 0,
                  steadyP50Ms: 16.7, steadyP95Ms: 16.7, steadyP99Ms: 16.8 }
              : env.viewportId === "mobile"
                ? { firstSceneFrameMs: 401.3, frameCount: 168, steadyIntervals: 163, over50ms: 1,
                    steadyP50Ms: 16.4, steadyP95Ms: 19.6, steadyP99Ms: 42.4 }
                : { firstSceneFrameMs: 468.5, frameCount: 177, steadyIntervals: 172, over50ms: 0,
                    steadyP50Ms: 16.7, steadyP95Ms: 19.2, steadyP99Ms: 39 }),
              ...(scenario === "head paced" || scenario === "head required fps" ||
                  (scenario === "head slow" && reviewSizes.length === 1 && !authorBases.length) ||
                  (scenario === "slow mobile" && builds.length > 1 && env.viewportId === "mobile")
                ? { steadyP50Ms: 33.3, steadyP95Ms: 35.6, steadyP99Ms: 80 } : {}),
              ...(scenario === "head sparse" ? { steadyIntervals: 4, steadyP50Ms: undefined } : {}),
            } })),
        });
      };
      const host = new StudioHost({
        playtest, ...(!deep ? { maxVisualRefinementRounds: scenario === "head before return" ? 0 : lastRound } : {}),
        ...(!withAssets && !remodel ? { blenderExecutor: null } : {}),
        visualCriticAdapter: {
          modelId: "blind-model", requiresDualViewport: scenario !== "single regression",
          async evaluateBlindFrames(packet) {
            reviewSizes.push(packet.frames.length);
            reviewedDigests.add(packet.artifactDigestHex);
            if (scenario === "transient baseline" || (scenario === "hard gap only" && reviewSizes.length === 1)) {
              throw reviewFailure(Object.assign(new Error("/private/path-do-not-leak"), { code: "ENOENT" }), "scratch", Date.now());
            }
            const passed = deep ? reviewSizes.length === 8 : fallback ? reviewSizes.length > 1 : needsEdit ? reviewSizes.length > 2 :
              continuous || scenario === "hard gap only" || reviewSizes.length > lastRound;
            if (scenario === "invalid candidate review" && passed) return {};
            if (scenario === "unavailable baseline" && reviewSizes.length <= 2) return {};
            const score = deep ? (passed ? 90 : 50 + (scenario === "head plateau" ? 2 : 4) * reviewSizes.length)
              : fallback ? (passed ? 90 : 61) : needsEdit ? (passed ? 90 : reviewSizes.length === 1 ? 61 : 72)
              : continuous && reviewSizes.length === 1 ? 84 : passed ? 90 : reviewSizes.length === 1 ? 27 : 65;
            const geometry = floor && passed ? 69 : score;
            return {
              dimensionScores: ["composition_spatial_depth", "geometry_proportion", "lighting_pbr_reflections",
                "atmosphere_color_cohesion", "motion_camera_craft", "gameplay_readability"]
                .map(dimension => ({ dimension, score: dimension === "geometry_proportion" ? geometry : score,
                  rationale: "Shape and surface detail" })),
              overallScore: score, minCriticalScore: score, confidence: 0.95,
              defects: passed && !floor ? [] : [{ defectId: "street", severity: floor ? "major" : "blocker", dimension: "geometry_proportion",
                frameIds: ["Frame 1", "Frame 2"], observedProblem: needsEdit && reviewSizes.length === 2 ? "Visible split at the rim" : "Missing street lamps", regionHint: "Road",
                targetSlotOrModule: "street-lamp-hero", reproducibleCheck: "Look at the street" }],
              unmetUserRequirements: passed || needsEdit || fallback || deep ? [] : ["Detailed street lamps"],
              decision: passed ? "visual_passed" : scenario === "single regression" ? "rejected_regression" : "needs_targeted_refinement",
            };
          },
          ...(scenario === "no comparison" ? {} : { async compareBlindPairwise(packet) {
            pairs.push([packet.leftFrames.length, packet.rightFrames.length]);
            if (scenario === "critic offline") throw new Error("offline");
            if (scenario === "tie") return { winner: "tie", scoreDelta: 0, rationale: "Equivalent quality" };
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
            const left = packet.presentedOrder[0] === (scenario === "regression" || scenario === "head loss" ? "A" : "B");
            return { winner: left ? "left" : "right", scoreDelta: left ? -12 : 12, rationale: "Better geometry" };
          } }),
        },
        codingSessionFactory: ({ produceStageAsset, initialSnapshot, playtestCandidate, playSession }) => {
          const session = makeMockSession();
          return { ...session, async run(req) {
            if (remodel && !req.stageRouting?.continuation) {
              const fine = req.stageRouting?.stage === "targeted-refinement";
              const scriptPath = "art-source/ceramic.py";
              if (!fine) {
                await mkdir(path.join(req.workspaceDir, "art-source"), { recursive: true });
                await writeFile(path.join(req.workspaceDir, "src/assets.manifest.json"), JSON.stringify({
                  schemaVersion: 1, slots: [{ slotId: "ceramic", label: "Ceramic", kind: "model3d",
                    adoptedPath: "assets/ceramic.glb", adoptedHash: "a".repeat(64),
                    provenance: { source: "procedural", license: "CC0" } }],
                }));
              } else {
                expect(req.userPrompt).toContain(scriptPath);
                expect(req.userPrompt).toContain(models[0]!.assetReceipt!.scriptSourceSha256);
                expect(await readFile(path.join(req.workspaceDir, scriptPath), "utf8")).toBe(modelSource(false));
              }
              const source = modelSource(fine);
              await writeFile(path.join(req.workspaceDir, scriptPath), source);
              const record = await produceStageAsset!({ track: "blender-managed", jobId: "ceramic", scriptPath,
                order: { jobId: "ceramic", slotId: "ceramic", seed: 9, mode: "sandboxed-script",
                  originMode: "strict-original", offlineOnly: true, wallClockLimitSec: 60, maxOutputBytes: 16777216,
                  scriptSourceSha256: sha256Hex(Buffer.from(source)), preserveNodes: ["Ceramic"] } });
              models.push(record);
              expect(record.blenderReceipt?.sandboxMode).toBe("os-sandbox-verified");
              expect(record.assetReceipt?.scriptSourceSha256).toBe(sha256Hex(Buffer.from(source)));
            }
            if (continuous && req.stageRouting?.stage !== "targeted-refinement") {
              expect(req.stageRouting?.stage).toBe("bootstrap-playable");
              const resumed = !!req.stageRouting?.continuation;
              expect([req.systemPrompt, req.userPrompt, req.stageRouting?.boundedContextPrompt].join("\n").split(brief)).toHaveLength(2);
              expect(req.blockedMediaKinds).toContain("model3d");
              const result = await session.run(req);
              const main = path.join(req.workspaceDir, "src/main.ts");
              const check = async () => {
                const checked = await playtestCandidate!({ candidateWorkspaceDir: req.workspaceDir });
                expect(checked.promotable, checked.summary).toBe(true);
                if (remodel) expect(checked.reviewContext?.modelViews).toMatchObject(["desktop", "mobile"].map(viewport => ({
                  viewport, surfaces: [{ modelHash: loadedModel(viewport), movedProbeUpdates: 1 }],
                })));
                selfChecks.push(checked.artifactDigestHex!);
              };
              if (!resumed) await check();
              const design = path.join(req.workspaceDir, "design-constraints.json");
              await writeFile(design, JSON.stringify({ ...JSON.parse(await readFile(design, "utf8")),
                gameTitle: resumed ? "Final Title" : "Intermediate" }));
              await writeFile(main, await readFile(main, "utf8") + (resumed ? "\nconsole.info('latest head');" : "\nconsole.info('intermediate');"));
              await check();
              if (resumed && (scenario === "head invalid" || fallback)) await writeFile(main, "const broken =");
              return { ...result, inputTokens: resumed ? 51 : 27, outputTokens: resumed ? 14 : 8,
                stageReceipt: StageExecutionReceiptSchema.parse({
                  stage: "bootstrap-playable", runId: resumed ? "continued" : "initial", status: "pending",
                  assignedProviderId: "mock", assignedModelId: "mock-model", wallTimeMs: 20,
                  attemptActions: resumed ? ["write", "check"] : ["check", "write", "check"], updatedAtIso: new Date().toISOString(),
                }) };
            }
            if (req.stageRouting?.stage !== "targeted-refinement") return session.run(req);
            authorBases.push(req.baseRevision!);
            if (scenario === "head required fps") {
              expect(req.userPrompt).toContain("cannot verify the requested 60 fps");
              expect(await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8")).toContain("latest head");
              if (req.repairFeedback) expect(req.repairFeedback.summary).toContain("33.3");
            }
            if (deep) {
              const source = await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8");
              expect(source).toContain("latest head");
              expect(req.userPrompt).toContain(builds.at(-1)!);
              expect((await readFile(path.join(dir, "src/main.ts"), "utf8"))).not.toContain("latest head");
            }
            if (fallback) {
              expect(req.userPrompt).toContain(selfChecks[0]!);
              expect(await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8")).not.toContain("latest head");
            }
            if (needsEdit) {
              expect(req.workspaceDir).not.toBe(dir);
              expect(await readFile(path.join(req.workspaceDir, "src/main.ts"), "utf8")).toContain("latest head");
              expect(req.userPrompt).toContain("Visible split at the rim");
              if (timingHead) {
                expect(req.userPrompt).toContain("presentation FPS unverified");
                expect(req.userPrompt).toContain(scenario === "head slow" ? "draw cadence regressed" : "Diagnostic only");
              }
              expect(req.userPrompt).toContain(selfChecks.at(-1)!);
              expect(req.userPrompt).toContain(JSON.stringify(brief));
              expect(req.blockedMediaKinds).toContain("model3d");
              expect((await readFile(path.join(dir, "src/main.ts"), "utf8"))).not.toContain("latest head");
              const uri = req.userAttachments![0]!.dataUrl!;
              expect(Buffer.from(uri.split(",")[1]!, "base64")).toEqual(encodePngRgba({
                width: 2, height: 2, rgba: new Uint8Array(16).fill(builds.length * 20),
              }));
            }
            if (req.repairFeedback) {
              expect(req.workspaceDir).toBe(stagingDir);
              expect(req.repairFeedback.round).toBe(1);
              expect(initialSnapshot?.creationStage).toBe("targeted-refinement");
              expect(req.repairFeedback.details[0]).toMatch(/^candidateSourceDigest=[a-f0-9]{64}$/);
              if (scenario === "repair") {
                expect(req.repairFeedback.summary).toContain("Control blocked");
                expect(req.repairFeedback.screenshotDataUrls?.length).toBeGreaterThan(0);
                expect(await readFile(path.join(stagingDir, "src/main.ts"), "utf8")).toContain("refinement 1");
                expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).not.toContain("refinement 1");
                await expect(grants[0]!()).rejects.toThrow(/ended/);
              }
            }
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
              stage: "targeted-refinement", status: scenario === "win" ? "failed" : "pending",
              assignedProviderId: "assigned", assignedModelId: "assigned-model",
              attemptFailures: ["read_file", "pressmake_playtest_candidate"], runId: "round-" + req.baseRevision,
              wallTimeMs: 32, updatedAtIso: new Date().toISOString(),
            });
            if (withAssets && authorBases.length === 1) {
              const second = { ...blenderSpec, jobId: "lamp-b", order: { ...blenderSpec.order,
                jobId: "lamp-b", slotId: "lamp-b", seed: 8 } };
              const specs = [blenderSpec, second, envSpec];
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
            if (scenario !== "no change" && scenario !== "head unchanged") {
              const main = path.join(req.workspaceDir, "src/main.ts");
              await writeFile(main, scenario === "bad build" ? "const broken =" :
                await readFile(main, "utf8") + "\nconsole.info('refinement " + (withAssets ? authorBases.length : req.baseRevision) + "');\n");
            }
            return { attemptId: req.attemptId, disposition: "settled",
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
        if (remodel) expect((await host.getBlenderExecutor()!.probeCapabilities({ verifySandbox: true })).sandboxMode)
          .toBe("os-sandbox-verified");
        const opened = await host.createProject({ targetDir: dir, name: "Promotion", engineId: "three-3d",
          ...(continuous ? { initialPrompt: brief } : {}),
          skeletonId: "blank", autoBootstrapV1: false });
        const ids = { projectId: opened.project.projectId, projectSessionId: opened.projectSessionId };
        const first = await host.submitAgentTurn({ ...ids, expectedRevision: 0, expectedCasVersion: 0,
          ...(deep ? { depthMode: "deep-aaa" as const } : {}),
          prompt: continuous ? brief : "Build an AAA WebGPU rally game with Blender street lamps." });
        expect(first.committed, first.errorMessage).toBe(true);
        await host.awaitCreationReview();
        const receipt = (await loadCreationJobReceipt(dir))!;
        const stage = receipt.stageReceipts!.find(r => r.stage === "targeted-refinement");
        if (scenario === "head required fps") {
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
        if (deep) {
          // Both the playable baseline and the uncommitted continuation precede author round one.
          const plateau = scenario === "head plateau";
          const rounds = plateau ? 2 : 6;
          expect(receipt.maxRefinementRounds).toBe(6);
          expect(authorBases, stage?.unmetNote).toEqual(Array(rounds).fill(1));
          expect(receipt.refinementRoundsCompleted).toBe(rounds);
          expect(reviewSizes).toEqual(Array(rounds + 2).fill(8));
          expect(reviewedDigests.size).toBe(rounds + 2);
          expect(pairs).toHaveLength(rounds + 1);
          expect(commits).toHaveLength(plateau ? 0 : 1);
          expect((await host.getProjectState()).pointers.previewRev).toBe(plateau ? 1 : 2);
          if (plateau) {
            expect(receipt.targetedRefinementPlan?.stopReason).toBe("no_improvement_plateau");
            expect(receipt.deliverableRevision).toBeUndefined();
          } else expect(receipt.deliverableRevision).toBe(2);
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
        if (scenario === "head stale load" || scenario === "head late drift" || lighting) {
          expect(authorBases, stage?.unmetNote).toEqual([1]);
          expect(commits).toEqual([]);
          expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: 1 });
          expect(receipt.deliverableRevision).toBeUndefined();
          if (scenario === "head stale load" || lighting) {
            expect(stage?.unmetNote).toMatch(lighting ? /lighting gap.*mobile/i : /ceramic.*mobile/i);
            expect(reviewSizes).toEqual([8, 8]);
            expect(pairs).toHaveLength(1);
          } else {
            expect(pairs).toHaveLength(2);
            expect(stage?.unmetNote).toMatch(/expired|changed|ended/i);
          }
          return;
        }
        if (needsEdit) {
          const changed = scenario !== "head unchanged";
          expect(authorBases, stage?.unmetNote).toEqual([1]);
          expect(reviewSizes, stage?.unmetNote).toEqual(changed ? [8, 8, 8] : [8, 8]);
          expect(pairs).toHaveLength(changed && scenario !== "head slow" ? 2 : 1);
          if (scenario === "head slow") expect(receipt.refinementFailures).toContainEqual(expect.objectContaining({
            outcome: "performance_regressed", error: expect.stringMatching(/draw cadence regressed.*16\.7.*33\.3/),
          }));
          const promoted = changed && !floor;
          expect(commits).toHaveLength(promoted ? 1 : 0);
          const revision = promoted ? 2 : 1;
          expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: revision, casVersion: revision });
          const { evidence } = await host.getRevisionEvidence({ ...ids, revision });
          expect(evidence.artifactDigestHex).toBe(promoted ? builds.at(-1) : selfChecks[0]);
          const main = await readFile(path.join(dir, "src/main.ts"), "utf8");
          expect(main.includes("latest head")).toBe(promoted);
          expect(main.includes("refinement 1")).toBe(promoted);
          if (floor) {
            expect(stage?.outcome).toBe("needs_targeted_refinement");
            expect(receipt.refinementRoundsCompleted).toBe(1);
            expect(receipt.deliverableRevision).toBeUndefined();
            const archived = receipt.refinementFailures!.at(-1)!;
            expect(archived.comparison?.winner).toBe("B");
            const cas = new LocalCasStore(path.join(dir, ".pressmake", "cas"));
            expect(await cas.readSourceFile(archived.candidateSourceRev!, "src/main.ts")).toContain("refinement 1");
          } else if (promoted) {
            expect(receipt).toMatchObject({ stage: "deliverable", deliverableRevision: 2, refinementRoundsCompleted: 1 });
            expect(evidence.visualCriticVerdict?.pairwise?.winner).toBe("B");
            if (remodel) {
              const primary = models.map(m => m.entries.find(l => l.lodTier === "near-0-30m")!);
              expect(primary).toHaveLength(2);
              expect(primary[0]!.glbSha256Hex).not.toBe(primary[1]!.glbSha256Hex);
              const manifest = AssetsManifestSchema.parse(JSON.parse(await readFile(path.join(dir, "src/assets.manifest.json"), "utf8")));
              expect(manifest.slots[0]).toMatchObject({ adoptedPath: primary[1]!.glbRelPath, adoptedHash: primary[1]!.glbSha256Hex });
              expect(sha256Hex(await readFile(path.join(dir, primary[1]!.glbRelPath)))).toBe(primary[1]!.glbSha256Hex);
              expect(await readFile(path.join(dir, "art-source/ceramic.py"), "utf8")).toBe(modelSource(true));
              expect(receipt.machineChecks?.at(-1)?.blender).toBe("satisfied");
              await host.closeProject();
              const reopened = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
              const metadata = await host.updateArtDirection({ projectId: ids.projectId, projectSessionId: reopened.projectSessionId,
                expectedRevision: 2, expectedCasVersion: 2, artDirection: ArtDirectionSchema.parse({ stylePrompt: "Sea glaze" }) });
              expect(metadata.committed, metadata.errorMessage).toBe(true);
              expect(metadata.revision?.artifactDigestHex).toBe(evidence.artifactDigestHex);
              expect((await loadCreationJobReceipt(dir))?.machineChecks?.at(-1)).toMatchObject({ revision: 3, blender: "satisfied" });
              const db = new DatabaseSync(path.join(dir, ".pressmake/ledger.sqlite"), { readOnly: true });
              try {
                expect(db.prepare("SELECT receipt_key FROM creation_blender_proofs WHERE revision=3 AND digest=?")
                  .all(evidence.artifactDigestHex).map(row => row.receipt_key)).toEqual(models[1]!.blenderJobReceipts);
              } finally { db.close(); }
              await host.closeProject();
              const jobsPath = path.join(dir, ".pressmake/asset-production-jobs.json");
              const jobs = JSON.parse(await readFile(jobsPath, "utf8"));
              jobs.jobs[models[1]!.jobKey].assetReceipt.outputSha256Hex = models[0]!.artifactDigestHex;
              await writeFile(jobsPath, JSON.stringify(jobs));
              const stale = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
              const next = await host.updateArtDirection({ projectId: ids.projectId, projectSessionId: stale.projectSessionId,
                expectedRevision: 3, expectedCasVersion: 3, artDirection: ArtDirectionSchema.parse({ stylePrompt: "Cloud glaze" }) });
              expect(next.committed, next.errorMessage).toBe(true);
              expect((await loadCreationJobReceipt(dir))?.machineChecks?.at(-1)).toMatchObject({ revision: 4, blender: "unmet" });
              await host.closeProject();
              await writeFile(jobsPath, "{");
              const malformed = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
              const edit = await host.updateArtDirection({ projectId: ids.projectId, projectSessionId: malformed.projectSessionId,
                expectedRevision: 4, expectedCasVersion: 4, artDirection: ArtDirectionSchema.parse({ stylePrompt: "Clear glaze" }) });
              expect(edit.committed, edit.errorMessage).toBe(true);
              expect((await loadCreationJobReceipt(dir))?.machineChecks?.at(-1)).toMatchObject({ revision: 5, blender: "unmet" });
            }
          } else expect(stage?.unmetNote).toMatch(/unchanged/i);
          return;
        }
        if (continuous) {
          const early = scenario === "head before return";
          const won = scenario === "head win" || early;
          const latest = early ? 1 : 2;
          const revision = won ? 2 : 1;
          expect(new Set(selfChecks).size).toBe(latest + 1);
          expect(first.revision?.artifactDigestHex).toBe(selfChecks[0]);
          expect(first.usage).toMatchObject({ inputTokens: early ? 27 : 78, outputTokens: early ? 8 : 22 });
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
            stepCount: early ? 3 : 5, inputTokens: early ? 27 : 78, outputTokens: early ? 8 : 22,
            totalTokens: early ? 35 : 100, terminal: true };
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
            expect(headReports.length).toBe(scenario === "head invalid" ? 0 : scenario === "head win" ? 2 : 1);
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
        if (scenario === "repair") {
          expect(receipt.activeDraftRevision, stage?.unmetNote).toBe(2);
          expect(commits).toHaveLength(1);
          expect(builds).toHaveLength(3);
          expect(pairs).toEqual([[4, 4]]);
          expect(receipt.runs?.filter(r => r.stage === "targeted-refinement").map(r => r.repairIndex)).toEqual([0, 1]);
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
            : scenario === "timeout" ? "refinement_timeout" : scenario === "bad build" ? "refinement_build_failed"
            : scenario === "invalid frames" ? "evidence_invalid"
            : authorFailed ? "refinement_author_failed" : "refinement_verification_failed";
          expect(stage?.outcome, stage?.unmetNote).toBe(expectedOutcome);
          expect(receipt.refinementRoundsCompleted).toBe(scenario === "regression" || scenario === "tie" ? 1 : 0);
          const failure = receipt.refinementFailures?.at(-1);
          expect(failure).toMatchObject({ outcome: expectedOutcome, baselineRevision: 1, casVersion: 1,
            candidateSourceRev: expect.stringMatching(/^[0-9a-f]{64}$/) });
          if (scenario === "tampered GLB") expect(failure?.assetJobKeys.length).toBe(1);
          if (scenario === "regression") expect(failure?.comparison?.winner).toBe("A");
          if (scenario === "bad build") {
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
          if (scenario === "no change") expect(stage?.unmetNote).toMatch(/unchanged/i);
          if (scenario === "missing trace") expect(stage?.unmetNote).toMatch(/reviewed playtest evidence/i);
          if (scenario === "source drift") expect(stage?.unmetNote).toMatch(/staging directory mutated/i);
          if (scenario === "slow mobile") expect(stage?.unmetNote).toMatch(/performance/i);
          if (scenario === "tampered GLB") expect(stage?.unmetNote).toMatch(/digest changed/i);
          expect((await host.getProjectState()).pointers.previewRev).toBe(1);
          expect(commits).toEqual([]);
          return;
        }
        expect(stage, stage?.unmetNote).toMatchObject({ status: "completed", outcome: "visual_passed" });
        expect(receipt).toMatchObject({ stage: "deliverable", deliverableRevision: 2,
          activeDraftRevision: 2, refinementRoundsCompleted: lastRound });
        expect(commits).toHaveLength(1);
        expect(settled).toEqual([2]);
        expect(reviewSizes).toEqual(Array(lastRound + 1).fill(8));
        expect(pairs).toEqual(Array(lastRound).fill([4, 4]));
        expect(builds).toHaveLength(lastRound + 1);
        expect(receipt.runs?.filter(r => r.stage === "targeted-refinement").map(r => r.runId))
          .toEqual(authorBases.map(i => "round-" + i));
        expect(await readFile(path.join(dir, "src/main.ts"), "utf8")).toContain("refinement " + lastRound);
        const manifest = AssetsManifestSchema.parse(JSON.parse(await readFile(path.join(dir, "src/assets.manifest.json"), "utf8")));
        const keys = produced.flatMap(record => record.blenderJobReceipts).sort();
        expect(keys).toHaveLength(2);
        expect(receipt.blenderJobReceipts?.sort()).toEqual(keys);
        const manager = await host.getAssetProductionJobManager();
        const undo = JSON.parse(await readFile(path.join(dir, ".pressmake/asset-jobs/slot-rollbacks.json"), "utf8"));
        for (const job of produced) {
          const record = manager.getPersistedRecords().find(r => r.jobKey === job.jobKey)!;
          expect(record.adopted).toBe(true);
          expect(undo.rollbacks[record.rollbackToken!].jobKey).toBe(job.jobKey);
          if (record.slotId !== "road-b") expect(manifest.slots.find(s => s.slotId === record.slotId)?.adoptedPath)
            .toBe(job.entries.find(l => l.lodTier === "near-0-30m")!.glbRelPath);
          for (const lod of job.entries) {
            expect(checkedGlbs).toContain(lod.glbRelPath);
            expect(sha256Hex(await readFile(path.join(dir, lod.glbRelPath)))).toBe(lod.glbSha256Hex);
          }
        }
        const db = new DatabaseSync(path.join(dir, ".pressmake/ledger.sqlite"), { readOnly: true });
        const journal = new DatabaseSync(path.join(manager.candidateDir, ".pressmake/blender-jobs.sqlite"), { readOnly: true });
        try {
          expect(journal.prepare("SELECT job_key FROM blender_jobs WHERE status='completed'").all()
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
        } finally { db.close(); journal.close(); }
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

  it("defers probing until an eligible 3D turn, retaining the exact brief and ready capability", async () => {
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
      expect(warm).not.toHaveBeenCalled();
      await host.createProject({ targetDir: dir, name: "Warm", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false });
      await host.closeProject();
      const project = await host.openProject({ projectDir: dir, autoBootstrapV1: false });
      expect(warm).not.toHaveBeenCalled();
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
      expect(deadline.mock.results[0]?.value).toBeNull();
      const { candidateSourceRev, baseline } = first.failedDiagnosis!;
      expect(candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
      const resumed = await host.submitAgentTurn({ ...request, resumeFromCandidateSourceRev: candidateSourceRev!,
        resumeCandidateBaseline: baseline! });
      expect(resumed.committed, resumed.errorMessage).toBe(true);
      expect(resumed.revision?.revision).toBe(1);
      expect(deadline.mock.calls[1]).toEqual(["bootstrap-playable", Number.POSITIVE_INFINITY, candidateSourceRev, undefined]);
      expect(deadline.mock.results[1]?.value).toBeNull();
    } finally {
      deadline.mockRestore();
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
    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      blenderExecutor: null,
      codingSessionFactory: () => {
        const base = makeMockSession();
        return {
          ...base,
          async run(req) {
            await writeFile(path.join(req.workspaceDir, "src/main.ts"), "// partial-before-explicit-limit\n", "utf8");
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
      const turnRes = await host.submitAgentTurn(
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
      expect(turnRes.committed).toBe(false);
      expect(turnRes.errorCode).toBe("TIME_BUDGET_EXHAUSTED");
      expect(turnRes.errorMessage).toContain("Creation deadline exceeded");
      expect(turnRes.resumableCandidate?.candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
      const receipt = await loadCreationJobReceipt(dir);
      expect(receipt?.stage).toBe("stopped_with_gaps");
      expect(receipt?.unmetRequirements).toContain("Time budget reached");
      expect(receipt?.stageReceipts?.find((r) => r.stage === "bootstrap-playable")).toMatchObject({
        status: "skipped_unmet",
        outcome: "budget_exhausted",
      });
    } finally {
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

  it("warms native capabilities and records only a CAS-published produceStageAsset Blender receipt", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "w35-blender-receipt-"));
    let key = "";
    const host = new StudioHost({
      playtest: makePassingPlaytest(),
      codingSessionFactory: ({ produceStageAsset }) => {
        const session = makeMockSession();
        return { ...session, async run(req) {
          const record = await produceStageAsset!(blenderSpec);
          expect(record.blenderReceipt?.sandboxMode).toBe(nativeMode);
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

  it.each(["cancel", "close"])("drains a live Blender process and its journal before %s returns", async action => {
    const { host, dir, ids, cleanup } = await blankProject();
    // Observe the worker we launch, including on Windows where ps -ax isn't available.
    const children = channel("child_process");
    let pid: number | undefined;
    const observe = (message: unknown) => {
      const child = (message as { process: ChildProcess }).process;
      child.once("spawn", () => {
        if (child.spawnargs.includes("--background") && child.spawnargs.some(a => a.includes("pm-blender-job-"))) {
          pid = child.pid;
        }
      });
    };
    try {
      const manager = await host.getAssetProductionJobManager();
      const cap = await host.getBlenderExecutor()!.probeCapabilities({ verifySandbox: true });
      expect(cap.sandboxMode).toBe(nativeMode);
      children.subscribe(observe);
      let settled = false;
      const batch = manager.runBatch([blenderSpec], { adoptOnComplete: false }).finally(() => { settled = true; });
      await vi.waitFor(() => {
        expect(manager.getActiveAssetJobSnapshots()[0]?.status).toBe("running");
        expect(pid).toBeDefined();
        expect(process.kill(pid!, 0)).toBe(true);
      }, { interval: 10, timeout: 12_000 });
      if (action === "cancel") expect((await host.cancelCreationJob(ids)).ok).toBe(true);
      else await host.close();
      expect(settled).toBe(true);
      expect(() => process.kill(pid!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
      expect(manager.getActiveAssetJobSnapshots()[0]?.status).toBe("cancelled");
      const journal = JSON.parse(await readFile(path.join(dir, ".pressmake", "asset-production-jobs.json"), "utf8"));
      expect(journal.jobs[(await batch).records[0]!.jobKey].status).toBe("cancelled");
      if (action === "close") await expect(manager.runBatch([])).rejects.toThrow(/closed/);
    } finally {
      children.unsubscribe(observe);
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
