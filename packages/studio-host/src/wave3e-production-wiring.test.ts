import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import {
  PLAYTEST_SUITE_VERSION,
  AssetsManifestSchema,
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
import {
  StudioHost,
  type AssetProductionJobSpec,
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
      expect(observed?.userPrompt).toContain(original);
      expect(design).toBe(original);
      expect((await loadCreationJobReceipt(dir))?.originalPrompt).toBe(original);
    } finally {
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resumes the actual sealed v0 candidate with the full remaining deep budget", async () => {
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
      expect(deadline.mock.results[0]?.value).toBe(15 * 60_000);
      const { candidateSourceRev, baseline } = first.failedDiagnosis!;
      expect(candidateSourceRev).toMatch(/^[0-9a-f]{64}$/);
      const resumed = await host.submitAgentTurn({ ...request, resumeFromCandidateSourceRev: candidateSourceRev!,
        resumeCandidateBaseline: baseline! });
      expect(resumed.committed, resumed.errorMessage).toBe(true);
      expect(resumed.revision?.revision).toBe(1);
      expect(deadline.mock.calls[1]).toEqual(["bootstrap-playable", expect.any(Number), candidateSourceRev]);
      expect(deadline.mock.results[1]?.value).toBe(deadline.mock.calls[1]![1]);
      expect(deadline.mock.results[1]?.value).toBeGreaterThan(60 * 60_000);
    } finally {
      deadline.mockRestore();
      await host.close();
      await rm(dir, { recursive: true, force: true });
    }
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

  it("warms Seatbelt and records only a CAS-published produceStageAsset Blender receipt", async () => {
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
      const first = await manager.runBatch([road("road-a")]);
      expect(first.adoptedSlots, first.unmetRequirements.join(", ")).toEqual(["road-a"]);
      const token = first.records[0]!.rollbackToken!;
      const file = path.join(dir, ".pressmake", "asset-jobs", "slot-rollbacks.json");
      if (legacy) {
        const log = JSON.parse(await readFile(file, "utf8"));
        log.rollbacks[token] = {
          token, slotId: "road-a", previousSlotRecord: null,
          previousManifestRaw: JSON.stringify(original), createdAtIso: new Date().toISOString(),
        };
        await writeFile(file, JSON.stringify(log));
      }
      const second = await manager.runBatch([road("road-b")]);
      expect(second.adoptedSlots).toEqual(["road-b"]);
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
      const manager = await host.getAssetProductionJobManager();
      const first = await manager.runBatch([road("road-e")]);
      expect(first.adoptedSlots).toEqual(["road-e"]);
      const file = first.records[0]!.entries.find(e => e.lodTier === "near-0-30m")!;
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
