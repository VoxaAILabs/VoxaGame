import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { encodePngRgba, type PlaytestExecutor } from "@pressmake/core";
import {
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  StageExecutionReceiptSchema,
  type CodingRunRequest,
  type CodingSession,
  type LiveStageProgressSnapshot,
  type StageExecutionReceipt,
} from "@pressmake/protocol";
import {
  StudioHost,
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
          params.profile.mandatoryAssertions.map((id) => ({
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
          [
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
          ],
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
          const absGlb = path.join(projectDir, entry.glbRelPath);
          const bytes = await readFile(absGlb);
          expect(bytes.byteLength).toBeGreaterThan(128);
          expect(sha256Hex(bytes)).toBe(entry.glbSha256Hex.toLowerCase());
        }

        const envRecord = batch.records.find((r) => r.jobId === "job-road-corridor-real");
        expect(envRecord).toBeDefined();
        expect(envRecord!.outputRelDir).toMatch(/^assets\/env\/jobs\/tokyo-road-segment\/[a-f0-9]{64}$/);
        expect(envRecord!.entries.length).toBeGreaterThanOrEqual(1);
        for (const entry of envRecord!.entries) {
          const absGlb = path.join(projectDir, entry.glbRelPath);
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
                  status: "completed",
                  assignedProviderId: "openai",
                  assignedModelId: "gpt-5.4",
                  actualProviderId: "openai",
                  actualModelId: "gpt-5.4",
                  inputTokens: 1200,
                  outputTokens: 450,
                  estimatedCostUsd: 0.042,
                  wallTimeMs: 1850,
                  artifactDigestHex: "a".repeat(64),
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
      expect(deepReq.stageRouting!.blenderCapability).toBeDefined();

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
      host2.subscribe((ev) => {
        if (ev.event.type === "live_stage_progress") {
          host2Progress.push(ev.event.snapshot);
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
        expect(resumeAck.nextResumeStage).toBeDefined();
        expect(host2Progress.at(-1)?.paused).toBe(false);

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
