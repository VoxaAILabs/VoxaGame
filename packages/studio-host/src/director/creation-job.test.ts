import { briefRequirements } from "../verification/visual-critic.js";
import { mergeAdoptedVisualCoverage, type CandidateActionEvidenceSummary } from "../verification/visual-coverage.js";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BoundThreeLookSpecSchema,
  DesignConstraintsSchema,
  PLAYTEST_SUITE_VERSION,
  VisualCriticVerdictSchema,
  deriveVisualDeliveryState,
  isCreationJobDeliverable,
  playtestProfileRequiresFullGate,
  type CodingSession,
  type PlaytestEvidence,
  type SessionSnapshot,
  type VisualCoverage,
  type VisualCriticDefect,
  type VisualCriticVerdict,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  LedgerConflictError,
  LocalLedger,
  PromotionGateError,
  encodePngRgba,
  formatDesignConstraintsPromptBlock,
  withExclusiveWorkspaceLock,
  type PlaytestExecutor,
} from "@pressmake/core";
import { StudioHost } from "../host.js";
import type { VisualCriticModelAdapter } from "../verification/visual-critic.js";
import { initStudioProject, resolveBlank3dProjectPolicyBinding } from "../project-lifecycle.js";
import { planFastFirstPlayable } from "./fast-first-playable-director.js";
import {
  CreationJobManager,
  advanceCreationJobRefinementRound,
  buildLiveStageProgressSnapshot,
  buildTargetedRefinementPlan,
  createCreationJobReceipt,
  creationMachineGaps,
  describeCreationJobStatus,
  detectHardRequirementGaps,
  enterCreationJobVisualReview,
  loadCreationJobReceipt,
  markCreationJobPlayableDraft,
  recordCreationJobVisualCriticVerdict,
  recordCreationJobVisualReviewOutcome,
  selectTopVisualDefects,
  shouldAdoptRefinedCandidate,
  stopCreationJobWithGaps,
} from "./creation-job.js";

const tempDirs: string[] = [];

it("persists bounded creation diagnostics across checkpoint, stage and stop without splitting Unicode", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-creation-errors-"));
  tempDirs.push(dir);
  const prompt = "创作者原始要求".repeat(120);
  const long = "x".repeat(498) + "🚙" + "Zod failure".repeat(90);
  const bounded = "x".repeat(498) + "…";
  const job = await CreationJobManager.start(dir, { projectId: "project", originalPrompt: prompt, unmetRequirements: [long] });
  expect(job.getReceipt().unmetRequirements).toEqual([bounded]);
  await job.checkpoint({ unmetRequirements: ["Blender " + long] });
  await job.recordStageReceipt({
    stage: "bootstrap-playable", status: "failed", assignedProviderId: "codex-cli", assignedModelId: "model",
    wallTimeMs: 5, updatedAtIso: new Date().toISOString(), unmetNote: long,
  });
  await job.stopWithGaps({ reason: long });
  const saved = (await loadCreationJobReceipt(dir))!;
  expect(saved.originalPrompt).toBe(prompt);
  expect(saved.stageReceipts?.[0]?.unmetNote).toBe(bounded);
  expect(saved.unmetRequirements).toEqual(["Blender " + "x".repeat(491) + "…", bounded]);
  expect(buildLiveStageProgressSnapshot(saved).unmetRequirements).toEqual(saved.unmetRequirements);
});

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
});

// The positive ship fixtures explicitly ask for reflections, so their simulated action
// captures must carry the same lighting observations as a real successful renderer.
function litScene(viewports: readonly { id: PlaytestEvidence["environments"][number]["viewportId"] }[]): NonNullable<PlaytestEvidence["sceneAudit"]> {
  return {
    schemaVersion: 2, probeDetected: true, passed: true, blockingDefectCodes: [], warningDefectCodes: [], defects: [],
    viewports: viewports.map(({ id }) => ({
      viewportId: id, schemaVersion: 2, probeDetected: true, environmentActive: true, activeLightCount: 2,
      roughnessLayers: 3, shadowMapEnabled: true, activeShadowLightCount: 1, visibleShadowCasterCount: 2,
      visibleShadowReceiverCount: 1, unlitOpaqueWorldMeshRatio: 0.02, unlitOpaqueWorldTriangleRatio: 0.01,
      repeatedPrimitiveDressingInstances: 0, texturedWorldSurfaceCount: 3, defects: [],
    })),
  };
}

const COMPLEX_NEO_KYOTO_PROMPT = [
  "Build a photorealistic AAA open-world racing game inspired by Forza Horizon, using Blender, Three.js and WebGPU.",
  "Create a densely detailed Japanese metropolis with realistic wet asphalt reflections, dynamic rain-to-dusk weather transitions,",
  "120Hz vehicle physics, animated crowds, cyberpunk neon signage, and a soaring biomechanical sky-dragon.",
  "Do NOT flatten surfaces to dry cel shading or drop any requested weather/reflection capability.",
].join(" ");

describe("CreationJobManager — two-stage receipt lifecycle & honest gap tracking", () => {
  it("persists workspace_ready -> playable_draft -> visual_review (visual_review_pending) -> refining -> deliverable with verbatim prompt custody", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-creation-job-"));
    tempDirs.push(projectDir);

    const manager = await CreationJobManager.start(projectDir, {
      projectId: "proj-orig-1",
      originalPrompt: "Build a tactile sunlit alpine downhill snowboard game with crisp powder trails.",
      maxRefinementRounds: 3,
      now: "2026-12-14T00:00:00.000Z",
    });

    const initial = manager.getReceipt();
    expect(initial.stage).toBe("workspace_ready");
    expect(initial.playabilityVerified).toBe(false);
    expect(initial.visualReviewStatus).toBe("not_captured");
    expect(initial.promptSha256).toBe(sha256Hex(initial.originalPrompt));
    expect(deriveVisualDeliveryState(initial)).toBe("not_playable");
    expect(isCreationJobDeliverable(initial)).toBe(false);

    // Stage 2: <=60s playable draft verified (NOT yet visually deliverable)
    const draft = await manager.markPlayableDraft({
      activeDraftRevision: 1,
      now: "2026-12-14T00:00:42.000Z",
    });
    expect(draft.stage).toBe("playable_draft");
    expect(draft.playabilityVerified).toBe(true);
    expect(draft.activeDraftRevision).toBe(1);
    expect(draft.deliverableRevision).toBeUndefined();
    expect(deriveVisualDeliveryState(draft)).toBe("playable_draft");
    expect(isCreationJobDeliverable(draft)).toBe(false);

    // Stage 3: enter formal visual review (visual_review_pending)
    const reviewing = await manager.enterVisualReview({
      activeDraftRevision: 1,
      now: "2026-12-14T00:00:45.000Z",
    });
    expect(reviewing.stage).toBe("visual_review");
    expect(reviewing.visualReviewStatus).toBe("pending_visual_review");
    expect(deriveVisualDeliveryState(reviewing)).toBe("visual_review_pending");
    expect(manager.getStatus().summaryZh).toContain("visual_review_pending");

    // Reload from disk across restart
    const reloaded = await CreationJobManager.load(projectDir);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.getReceipt()).toEqual(reviewing);

    // Stage 4: visual critique finds defect -> refining round 1
    const needsFix = await reloaded!.recordVisualReviewOutcome({
      passed: false,
      defects: [
        {
          id: "def-1",
          severity: "major",
          category: "lighting_pbr_reflection",
          frameRef: "frames/desktop-action.png",
          regionHint: "Lower road foreground",
          reproducibleCheck: "Accelerate 2s on straight and check specular wet road bounce",
          confidence: 0.92,
          summary: "Snow specular highlights look overly flat on midday slope",
        },
      ],
      now: "2026-12-14T00:02:00.000Z",
    });
    expect(needsFix.stage).toBe("refining");
    expect(needsFix.visualReviewStatus).toBe("visual_needs_refinement");
    expect(needsFix.openDefects).toHaveLength(1);
    expect(deriveVisualDeliveryState(needsFix)).toBe("visual_needs_refinement");

    const round1 = await reloaded!.advanceRefinementRound({
      activeDraftRevision: 2,
      now: "2026-12-14T00:04:00.000Z",
    });
    expect(round1.stage).toBe("refining");
    expect(round1.refinementRound).toBe(1);
    expect(round1.activeDraftRevision).toBe(2);

    // Re-enter visual review and pass cleanly with 0 unmet requirements & 0 critical defects
    await reloaded!.enterVisualReview({ activeDraftRevision: 2, now: "2026-12-14T00:04:30.000Z" });
    const delivered = await reloaded!.recordVisualReviewOutcome({
      passed: true,
      defects: [],
      deliverableRevision: 2,
      now: "2026-12-14T00:05:00.000Z",
    });
    expect(delivered.stage).toBe("deliverable");
    expect(delivered.visualReviewStatus).toBe("visual_passed");
    expect(delivered.deliverableRevision).toBe(2);
    expect(deriveVisualDeliveryState(delivered)).toBe("visual_deliverable");
    expect(isCreationJobDeliverable(delivered)).toBe(true);

    const diskReceipt = await loadCreationJobReceipt(projectDir);
    expect(diskReceipt).toEqual(delivered);
  });

  it("never falsely reports deliverable when WebGPU / Blender hard requirements are unmet, transitioning to stopped_with_gaps", () => {
    const gaps = detectHardRequirementGaps(COMPLEX_NEO_KYOTO_PROMPT, {
      activeBackend: "webgl2",
      blenderAvailable: false,
    });
    expect(gaps.hardConstraints).toHaveLength(2);
    expect(gaps.unmetRequirements).toEqual(
      expect.arrayContaining([
        expect.stringContaining("WebGPU"),
        expect.stringContaining("Blender"),
      ]),
    );

    let receipt = createCreationJobReceipt({
      projectId: "proj-neo-kyoto",
      originalPrompt: COMPLEX_NEO_KYOTO_PROMPT,
      hardConstraints: gaps.hardConstraints,
      unmetRequirements: gaps.unmetRequirements,
      maxRefinementRounds: 2,
    });
    // Verbatim prompt preserved with ZERO truncation
    expect(receipt.originalPrompt).toBe(COMPLEX_NEO_KYOTO_PROMPT);
    expect(receipt.promptSha256).toBe(sha256Hex(COMPLEX_NEO_KYOTO_PROMPT));

    receipt = markCreationJobPlayableDraft(receipt, { activeDraftRevision: 1 });
    receipt = enterCreationJobVisualReview(receipt, { activeDraftRevision: 1 });

    // Even if visual frames pass review, unmet WebGPU/Blender gaps MUST prevent "deliverable"
    const outcome = recordCreationJobVisualReviewOutcome(receipt, {
      passed: true,
      defects: [],
      deliverableRevision: 1,
    });
    expect(outcome.stage).toBe("stopped_with_gaps");
    expect(outcome.deliverableRevision).toBeUndefined();
    expect(outcome.unmetRequirements).toEqual(gaps.unmetRequirements);
    expect(isCreationJobDeliverable(outcome)).toBe(false);

    const status = describeCreationJobStatus(outcome);
    expect(status.deliverable).toBe(false);
    expect(status.summaryEn).toContain("WebGPU");
    expect(status.summaryEn).toContain("Blender");

    // Exhausting refinement budget also stops cleanly with gaps
    let refineJob = createCreationJobReceipt({
      projectId: "proj-budget-cap",
      originalPrompt: "3D city racer",
      maxRefinementRounds: 1,
    });
    refineJob = markCreationJobPlayableDraft(refineJob, { activeDraftRevision: 1 });
    refineJob = advanceCreationJobRefinementRound(refineJob, { activeDraftRevision: 1 });
    expect(refineJob.refinementRound).toBe(1);
    const capped = advanceCreationJobRefinementRound(refineJob, { activeDraftRevision: 1 });
    expect(capped.stage).toBe("stopped_with_gaps");

    const explicitStop = stopCreationJobWithGaps(refineJob, { reason: "User paused refinement" });
    expect(explicitStop.stage).toBe("stopped_with_gaps");
    expect(explicitStop.unmetRequirements).toContain("User paused refinement");
  });
});

describe("Wave 1C Studio-Host — decoupled LookSpec, zero boilerplate tax & legacy backward compatibility", () => {
  it("decouples new blank three-3d originals from alpine-day/ibl-only hard locks, enables visual-review-v2, and avoids unapproved MUST HONOR", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-wave1c-blank-"));
    tempDirs.push(projectDir);

    const init = await initStudioProject({
      targetDir: projectDir,
      name: "Neo Kyoto Drift",
      engineId: "three-3d",
      skeletonId: "blank",
      initialPrompt: COMPLEX_NEO_KYOTO_PROMPT,
      preparedOriginal: {
        expandedPrompt: `${COMPLEX_NEO_KYOTO_PROMPT}\n\nFirst playable slice: wet neon highway loop.`,
        direction: {
          dimension: "3d",
          gameplay: "road-racing",
          playerAction: "Drive and drift on rain-slicked Tokyo streets",
          outcome: "Cross finish line cleanly and restart",
          requirements: ["Wet road reflections", "Dynamic weather"],
          references: ["Forza Horizon"],
          title: "Neo Kyoto Drift",
          directorSpec: {
            openingShot: "Low rear-3/4 chase view of JDM supercar over wet neon asphalt",
            paletteAndLighting: "Rainy neon dusk with real planar/SSR puddles",
            landmarksAndLife: ["Neon overpass", "Sky dragon"],
            distinctSilhouettes: ["Kuro-GT coupe"],
            verificationChecklist: ["Real steering and drift response"],
          },
        },
      },
      playtestSuiteVersion: PLAYTEST_SUITE_VERSION,
    });

    // 1. Policy binding & src/look-spec.json are decoupled (NOT hard-locked to alpine-day + ibl-only!)
    const binding = resolveBlank3dProjectPolicyBinding({
      project: { engineId: "three-3d", skeletonId: "blank" },
      prompt: COMPLEX_NEO_KYOTO_PROMPT,
    });
    expect(binding.strictLegacyLookLock).toBe(false);
    expect(binding.backendPreference).toBe("webgpu");
    expect(binding.reflectionMode).not.toBe("ibl-only");

    const lookSpec = BoundThreeLookSpecSchema.parse(
      JSON.parse(await readFile(path.join(projectDir, "src/look-spec.json"), "utf8")),
    );
    expect(lookSpec.strictLegacyLookLock).toBe(false);
    expect(lookSpec.wetReflections).not.toBe("ibl-only");
    expect(lookSpec.iblPreset).not.toBe("alpine-day");
    expect(lookSpec.backendPreference).toBe("webgpu");
    expect(lookSpec.atmosphereIntent).toBe("cyberpunk-rain");

    // 2. design-constraints.json preserves verbatim prompt, opt-in false defaults, and unapproved directorSpec
    const constraints = DesignConstraintsSchema.parse(
      JSON.parse(await readFile(path.join(projectDir, "design-constraints.json"), "utf8")),
    );
    expect(constraints.creatorRequest).toBe(COMPLEX_NEO_KYOTO_PROMPT);
    expect(constraints.uiSkinRequired).toBe(false);
    expect(constraints.directEditRequired).toBe(false);
    expect(constraints.directorSpecApproved).toBe(false);

    const promptBlock = formatDesignConstraintsPromptBlock(constraints);
    expect(promptBlock).toContain(COMPLEX_NEO_KYOTO_PROMPT);
    expect(promptBlock).toContain("[Director Suggestions — Adjustable Defaults (Unapproved)]");
    expect(promptBlock).not.toContain("[Director Production Specification — MUST HONOR]");
    expect(promptBlock).not.toContain("uiSkinRequired: true");
    expect(promptBlock).not.toContain("directEditRequired: true");

    // 3. New blank original enables visualGateMode: "visual-review-v2" in ledger policy
    const blankLedger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
    try {
      const policy = blankLedger.getProjectPolicy(init.project.projectId);
      expect(policy?.profile.visualGateMode).toBe("visual-review-v2");
    } finally {
      blankLedger.close();
    }

    // 4. FastFirstPlayableDirector frames ArtRecipe as optional adjustable reference + preserves verbatim prompt
    const plan = planFastFirstPlayable({ prompt: COMPLEX_NEO_KYOTO_PROMPT });
    expect(plan.firstPlayablePromptBlock).toContain(COMPLEX_NEO_KYOTO_PROMPT);
    expect(plan.firstPlayablePromptBlock).toContain("Inferred plans are optional");
    expect(plan.firstPlayablePromptBlock).toContain("Visual Intent (Decoupled)");
    expect(plan.firstPlayablePromptBlock).toContain("playable_draft");
  });

  it("preserves legacy curated templates without forcing visual-review-v2", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-wave1c-legacy-tpl-"));
    tempDirs.push(projectDir);

    const init = await initStudioProject({
      targetDir: projectDir,
      name: "Alpine Drift Legacy",
      engineId: "three-3d",
      skeletonId: "alpine-drift",
      playtestSuiteVersion: PLAYTEST_SUITE_VERSION,
    });
    const legacyLedger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
    try {
      const policy = legacyLedger.getProjectPolicy(init.project.projectId);
      // Curated templates omit visualGateMode so they remain 100% legacy-compatible
      expect(policy?.profile.visualGateMode).toBeUndefined();
    } finally {
      legacyLedger.close();
    }
  });

  it("guards CreationJob receipt writes with CAS/revision/attempt ownership so stale rejected creates never overwrite a committed project's receipt", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-p1-3-cas-guard-"));
    tempDirs.push(projectDir);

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
            stageReceipt: {
              stage: "bootstrap-playable", status: "failed", attemptId: runReq.attemptId, runId: "repair-1",
              unmetNote: "仅返回普通文本响应",
              assignedProviderId: "mock", assignedModelId: "mock-model", actualModelId: "mock-model",
              attemptFailures: ["pressmake_playtest_candidate", "pressmake_play_session",
                "run_blender_asset_job", "compile_environment_asset"], inputTokens: 371976, outputTokens: 148508,
              estimatedCostUsd: 0.42, wallTimeMs: 1352467, updatedAtIso: new Date().toISOString(),
            },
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

    const makePassPlaytest = (): PlaytestExecutor => ({
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(params): Promise<PlaytestEvidence> {
        const framesDir = path.join(params.evidenceOutputDir, "frames");
        await mkdir(framesDir, { recursive: true });
        const contactSheetPaths: string[] = [];
        const framePathByVp = new Map<string, string>();
        for (const vp of params.profile.viewports) {
          const abs = path.join(framesDir, `01-${vp.id}-playing.png`);
          await writeFile(abs, Buffer.from("png-placeholder", "utf8"));
          const rel = params.evidenceBaseDir
            ? path.relative(params.evidenceBaseDir, abs).split(path.sep).join("/")
            : abs;
          contactSheetPaths.push(rel);
          framePathByVp.set(vp.id, rel);
        }
        const requiredIds = Array.from(
          new Set([
            ...params.profile.mandatoryAssertions,
            ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
          ]),
        );
        return {
          evidenceId: `ev-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: PLAYTEST_SUITE_VERSION,
          verificationLevel: "gameplay_verified",
          verificationTrack: "full_gate",
          needsFullShipCheck: false,
          promotable: true,
          hookDetected: true,
          smokePromotionAuthorized: false,
          gameplayMode: params.profile.gameplayMode ?? "action",
          ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
          visualGateMode: params.profile.visualGateMode ?? "visual-review-v2",
          playabilityStatus: "verified",
          visualDeliveryStatus: "pending_visual_review",
          seed: params.seed,
          startSceneId: params.startSceneId,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            requiredIds.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: framePathByVp.get(vp.id),
            })),
          ),
          contactSheetPaths,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: new Date().toISOString(),
        };
      },
    });

    const host = new StudioHost({
      playtest: makePassPlaytest(),
      codingSessionFactory: () => makeMockSession(),
    });
    try {
      const opened = await host.createProject({
        targetDir: projectDir,
        name: "CAS Guarded Original",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });

      // 1. Stale CAS on an uncommitted blank project MUST reject and MUST NOT create .pressmake/creation-job.json
      await expect(
        host.submitAgentTurn({
          projectId: opened.project.projectId,
          projectSessionId: opened.projectSessionId,
          prompt: "Stale CAS before first commit",
          expectedRevision: 0,
          expectedCasVersion: 999,
        }),
      ).rejects.toThrow(LedgerConflictError);
      expect(await loadCreationJobReceipt(projectDir)).toBeNull();

      // 2. Valid initial create commits v1 and persists the authoritative CreationJob receipt
      const firstPrompt = "Build an AAA open-world neon mountain rally prototype with WebGPU and wet reflections.";
      const v1 = await host.submitAgentTurn({
        projectId: opened.project.projectId,
        projectSessionId: opened.projectSessionId,
        prompt: firstPrompt,
        expectedRevision: 0,
        expectedCasVersion: opened.pointers.casVersion,
      });
      expect(v1.committed, v1.errorMessage).toBe(true);
      expect(v1.revision?.revision).toBe(1);

      const receiptPath = path.join(projectDir, ".pressmake", "creation-job.json");
      await host.awaitCreationReview();
      const committedReceiptRaw = await readFile(receiptPath, "utf8");
      const committedReceipt = await loadCreationJobReceipt(projectDir);
      expect(committedReceipt).not.toBeNull();
      expect(committedReceipt!.stage).toBe("stopped_with_gaps");
      expect(committedReceipt!.stageReceipts).toContainEqual(expect.objectContaining({
        stage: "visual-critic", status: "skipped_unmet", outcome: "critic_unavailable",
      }));
      expect(committedReceipt!.activeDraftRevision).toBe(1);
      expect(committedReceipt!.depthMode).toBe("deep-aaa");
      expect(committedReceipt!.stageReceipts?.[0]).toMatchObject({
        stage: "bootstrap-playable", status: "completed", inputTokens: 371976, outputTokens: 148508,
        attemptFailures: ["pressmake_playtest_candidate", "pressmake_play_session",
          "run_blender_asset_job", "compile_environment_asset"], artifactDigestHex: v1.revision!.artifactDigestHex,
      });
      expect(committedReceipt!.stageReceipts?.[0]?.unmetNote).toBeUndefined();
      expect(committedReceipt!.runs?.[0]).toMatchObject({ status: "failed", unmetNote: "仅返回普通文本响应" });
      expect(committedReceipt!.totalEstimatedCostUsd).toBeCloseTo(0.42);
      expect(committedReceipt!.machineChecks?.[0]?.webgpu).toBe("pending");
      const progress = await host.getCreationJobProgress();
      expect(progress).toMatchObject({ terminal: true, hasOwner: false, resumable: false });
      expect(progress?.activeStage).toBeUndefined();
      expect(progress!.elapsedMs).toBeLessThan(1352467);
      expect(committedReceipt!.originalPrompt).toBe(firstPrompt);

      // 3. Stale concurrent create (expectedRevision: 0, stale expectedCasVersion: 0) MUST be rejected by CAS
      //    and MUST leave the committed project's .pressmake/creation-job.json byte-for-byte untouched!
      await expect(
        host.submitAgentTurn({
          projectId: opened.project.projectId,
          projectSessionId: opened.projectSessionId,
          prompt: "STALE REJECTED CREATE MUST NEVER OVERWRITE RECEIPT",
          expectedRevision: 0,
          expectedCasVersion: opened.pointers.casVersion,
        }),
      ).rejects.toThrow(LedgerConflictError);

      const afterStaleRaw = await readFile(receiptPath, "utf8");
      expect(afterStaleRaw).toBe(committedReceiptRaw);
    } finally {
      await host.closeProject().catch(() => {});
    }
  });
});

function makeCriticVerdictFixture(overrides: Partial<VisualCriticVerdict> = {}): VisualCriticVerdict {
  return VisualCriticVerdictSchema.parse({
    reviewVersion: 1,
    artifactDigestHex: "a".repeat(64),
    evidenceManifestHash: "b".repeat(64),
    reviewerModelId: "blind-critic-v1",
    blindIsolationVerified: true,
    dimensionScores: [
      { dimension: "composition_spatial_depth", score: 78, rationale: "Midground depth reads okay." },
      { dimension: "geometry_proportion", score: 72, rationale: "Roadside props slightly blocky." },
      { dimension: "lighting_pbr_reflections", score: 62, rationale: "Wet puddles lack perspective reflection." },
      { dimension: "atmosphere_color_cohesion", score: 80, rationale: "Palette cohesive." },
      { dimension: "motion_camera_craft", score: 79, rationale: "Camera follows turns cleanly." },
      { dimension: "gameplay_readability", score: 82, rationale: "Player vehicle stands out." },
    ],
    overallScore: 74,
    minCriticalScore: 62,
    defects: [],
    unmetUserRequirements: [],
    confidence: 0.9,
    decision: "needs_targeted_refinement",
    reviewedAtIso: "2026-12-14T00:10:00.000Z",
    ...overrides,
  });
}

describe("Wave 2D — Targeted Refinement Loop (<= 3 rounds), Ranked Defect Selection & Regression Rollback", () => {
  it("selects a bounded scene-wide defect list prioritized blocker > major > minor and builds focused TargetedRefinementPlan", () => {
    const defects: VisualCriticDefect[] = [
      {
        defectId: "def-minor-1",
        severity: "minor",
        dimension: "gameplay_readability",
        frameIds: ["Frame 2"],
        regionHint: "Top-right speedometer",
        observedProblem: "Speed digits slightly low contrast.",
        targetSlotOrModule: "src/ui/hud.ts",
        reproducibleCheck: "Inspect HUD frame at tick 30.",
      },
      {
        defectId: "def-major-1",
        severity: "major",
        dimension: "geometry_proportion",
        frameIds: ["Frame 1"],
        regionHint: "Right highway barrier",
        observedProblem: "Coarse 8-sided cylinder pillars flank turn 1.",
        targetSlotOrModule: "src/world/track-props.ts",
        reproducibleCheck: "Inspect clean frame entering turn 1.",
      },
      {
        defectId: "def-blocker-1",
        severity: "blocker",
        dimension: "lighting_pbr_reflections",
        frameIds: ["Frame 1", "Frame 3"],
        regionHint: "Wet asphalt foreground",
        observedProblem: "Chalky white fake puddles with no perspective reflections.",
        targetSlotOrModule: "src/render/wet-road-material.ts",
        reproducibleCheck: "Accelerate 2s and verify neon reflections track road perspective.",
        fixBudgetHint: "Use planar reflection pass or real SSR buffer",
      },
      {
        defectId: "def-major-2",
        severity: "major",
        dimension: "lighting_pbr_reflections",
        frameIds: ["Frame 1"],
        regionHint: "Distant tunnel lights",
        observedProblem: "Emissive signs lack wet bounce on guardrails.",
        targetSlotOrModule: "src/render/lighting.ts",
        reproducibleCheck: "Inspect tunnel exit reflection highlights.",
      },
      {
        defectId: "def-minor-2",
        severity: "minor",
        dimension: "motion_camera_craft",
        frameIds: ["Frame 3"],
        regionHint: "Exhaust trail",
        observedProblem: "Boost trail slightly subtle.",
        targetSlotOrModule: "src/vfx/trails.ts",
        reproducibleCheck: "Trigger boost on main straight.",
      },
    ];

    const verdict = makeCriticVerdictFixture({ defects });
    const top2 = selectTopVisualDefects(verdict, 2);
    expect(top2).toHaveLength(2);
    // Blocker first, then major on the lowest-scoring dimension (lighting_pbr_reflections = 62 < geometry = 72)
    expect(top2.map((d) => d.defectId)).toEqual(["def-blocker-1", "def-major-2"]);

    expect(selectTopVisualDefects(verdict, 10)).toHaveLength(defects.length);

    const plan = buildTargetedRefinementPlan({ verdict, roundIndex: 1, maxRounds: 3 });
    expect(plan.selectedDefectIds).toEqual(["def-blocker-1", "def-major-2", "def-major-1", "def-minor-2", "def-minor-1"]);
    expect(plan.fixPromptDirectives).toHaveLength(defects.length);
    expect(plan.fixPromptDirectives[0]).toContain("src/render/wet-road-material.ts");
    expect(plan.fixPromptDirectives[1]).toContain("src/render/lighting.ts");
  });

  it("enforces max 3 refinement rounds AND stops automatically after 2 consecutive <3pt plateau rounds", () => {
    let baseReceipt = createCreationJobReceipt({
      projectId: "proj-loop-bounds",
      originalPrompt: "Rainy neon drift game with authentic reflections.",
      maxRefinementRounds: 3,
    });
    baseReceipt = markCreationJobPlayableDraft(baseReceipt, { activeDraftRevision: 1 });
    baseReceipt = enterCreationJobVisualReview(baseReceipt, { activeDraftRevision: 1 });

    // Case 1: Two consecutive rounds gain < 3 points -> stops at round 2 with no_improvement_plateau
    const v0 = makeCriticVerdictFixture({ overallScore: 70 });
    const v1 = makeCriticVerdictFixture({ overallScore: 72 }); // +2 (<3)
    const v2 = makeCriticVerdictFixture({ overallScore: 73 }); // +1 (<3)

    const r1 = recordCreationJobVisualCriticVerdict(baseReceipt, {
      verdict: v1,
      verdictHistory: [v0, v1],
      refinementRoundsCompleted: 1,
    });
    expect(r1.stopReason).toBeUndefined();
    expect(r1.receipt.stage).toBe("refining");
    expect(r1.receipt.latestCriticVerdictHash).toMatch(/^[0-9a-f]{64}$/);
    expect(r1.receipt.refinementRoundsCompleted).toBe(1);

    const r2 = recordCreationJobVisualCriticVerdict(r1.receipt, {
      verdict: v2,
      verdictHistory: [v0, v1, v2],
      refinementRoundsCompleted: 2,
    });
    expect(r2.stopReason).toBe("no_improvement_plateau");
    expect(r2.receipt.stage).toBe("stopped_with_gaps");
    expect(r2.receipt.targetedRefinementPlan?.stopReason).toBe("no_improvement_plateau");
    expect(r2.receipt.activeDraftRevision).toBe(1);

    // Case 2: Steady +4pt gains still cap strictly at maxRounds = 3 (max_rounds_reached)
    const g0 = makeCriticVerdictFixture({ overallScore: 65 });
    const g1 = makeCriticVerdictFixture({ overallScore: 69 }); // +4
    const g2 = makeCriticVerdictFixture({ overallScore: 73 }); // +4
    const g3 = makeCriticVerdictFixture({ overallScore: 77 }); // +4, still < 80 at round 3 -> stop!
    const r3 = recordCreationJobVisualCriticVerdict(baseReceipt, {
      verdict: g3,
      plan: buildTargetedRefinementPlan({ verdict: g2, roundIndex: 3, maxRounds: 3 }),
      verdictHistory: [g0, g1, g2, g3],
      refinementRoundsCompleted: 3,
    });
    expect(r3.stopReason).toBe("max_rounds_reached");
    expect(r3.receipt.stage).toBe("stopped_with_gaps");
    expect(r3.receipt.refinementRoundsCompleted).toBe(3);
    expect(r3.receipt.targetedRefinementPlan?.stopReason).toBe("max_rounds_reached");

    // Case 3: deep-aaa defaults to 6 refinement rounds (and allows up to 10), advancing past round 3
    //         on steady +4pt improvements while still triggering no_improvement_plateau on 2 <3pt rounds.
    let deepReceipt = createCreationJobReceipt({
      projectId: "proj-loop-deep-aaa",
      originalPrompt: COMPLEX_NEO_KYOTO_PROMPT,
      depthMode: "deep-aaa",
    });
    expect(deepReceipt.maxRefinementRounds).toBe(6);
    expect(deepReceipt.budget?.maxRefinementRounds).toBe(6);
    deepReceipt = markCreationJobPlayableDraft(deepReceipt, { activeDraftRevision: 1 });
    deepReceipt = enterCreationJobVisualReview(deepReceipt, { activeDraftRevision: 1 });

    const deepScores = [50, 54, 58, 62, 66, 70, 74].map((overallScore) =>
      makeCriticVerdictFixture({ overallScore }),
    );
    const deepAtRound3 = recordCreationJobVisualCriticVerdict(deepReceipt, {
      verdict: deepScores[3]!,
      verdictHistory: deepScores.slice(0, 4),
      refinementRoundsCompleted: 3,
    });
    expect(deepAtRound3.stopReason).toBeUndefined();
    expect(deepAtRound3.receipt.stage).toBe("refining");
    expect(deepAtRound3.receipt.targetedRefinementPlan).toMatchObject({
      roundIndex: 4,
      maxRounds: 6,
    });

    const deepAtRound6 = recordCreationJobVisualCriticVerdict(deepAtRound3.receipt, {
      verdict: deepScores[6]!,
      verdictHistory: deepScores,
      refinementRoundsCompleted: 6,
    });
    expect(deepAtRound6.stopReason).toBe("max_rounds_reached");
    expect(deepAtRound6.receipt.stage).toBe("stopped_with_gaps");
    expect(deepAtRound6.receipt.targetedRefinementPlan).toMatchObject({
      roundIndex: 6,
      maxRounds: 6,
      stopReason: "max_rounds_reached",
    });

    // Plateau early-stop remains intact even under deep-aaa (6 rounds budget)
    const deepPlateau = recordCreationJobVisualCriticVerdict(deepReceipt, {
      verdict: makeCriticVerdictFixture({ overallScore: 53 }),
      verdictHistory: [
        makeCriticVerdictFixture({ overallScore: 50 }),
        makeCriticVerdictFixture({ overallScore: 52 }),
        makeCriticVerdictFixture({ overallScore: 53 }),
      ],
      refinementRoundsCompleted: 2,
    });
    expect(deepPlateau.stopReason).toBe("no_improvement_plateau");
    expect(deepPlateau.receipt.stage).toBe("stopped_with_gaps");

    // buildTargetedRefinementPlan clamps maxRounds at 10 (no longer 3)
    const tenRoundPlan = buildTargetedRefinementPlan({
      verdict: deepScores[0]!,
      roundIndex: 8,
      maxRounds: 12,
    });
    expect(tenRoundPlan).toMatchObject({ roundIndex: 8, maxRounds: 10 });
    expect(createCreationJobReceipt({
      projectId: "proj-capped", originalPrompt: COMPLEX_NEO_KYOTO_PROMPT,
      depthMode: "deep-aaa", maxRefinementRounds: 12,
    })).toMatchObject({ maxRefinementRounds: 10, budget: { maxRefinementRounds: 10 } });
    expect(createCreationJobReceipt({
      projectId: "proj-budget-capped", originalPrompt: COMPLEX_NEO_KYOTO_PROMPT,
      depthMode: "deep-aaa", budget: { maxRefinementRounds: 2 }, maxRefinementRounds: 6,
    })).toMatchObject({ maxRefinementRounds: 2, budget: { maxRefinementRounds: 2 } });

    // Restoring a baseline verdict with a pre-stopped private-draft plan preserves stopped_with_gaps.
    const preStoppedPlan = buildTargetedRefinementPlan({
      verdict: deepScores[1]!,
      roundIndex: 2,
      maxRounds: 6,
      stopReason: "no_improvement_plateau",
    });
    const restoredStop = recordCreationJobVisualCriticVerdict(deepReceipt, {
      verdict: deepScores[0]!,
      plan: preStoppedPlan,
      refinementRoundsCompleted: 2,
    });
    expect(restoredStop.stopReason).toBe("no_improvement_plateau");
    expect(restoredStop.receipt.stage).toBe("stopped_with_gaps");
    expect(restoredStop.receipt.targetedRefinementPlan?.stopReason).toBe("no_improvement_plateau");

    // Frame rate machine gaps are preserved by creationMachineGaps and mapped to a stable task ID.
    const fpsGap = "Frame rate gap: desktop cannot verify the requested 60 fps (measured ~30 fps)";
    const fpsPending = "Frame rate pending: mobile cannot verify the requested 60 fps";
    const fpsReceipt = {
      ...deepReceipt,
      machineChecks: [{ revision: 1, artifactDigestHex: "a".repeat(64) }],
      unmetRequirements: [fpsGap, fpsPending, "Unrelated soft visual suggestion"],
    };
    const extracted = creationMachineGaps(fpsReceipt);
    expect(extracted).toEqual([fpsGap, fpsPending]);
    const fpsPlan = buildTargetedRefinementPlan({
      verdict: deepScores[0]!,
      machineGaps: extracted,
      roundIndex: 1,
      maxRounds: 6,
    });
    expect(fpsPlan.unmetRequirementIds).toContain("performance.frame_rate");
  });

  it("requires a blind win, rejects per-dimension drops and compares requirement IDs across split observations", () => {
    const baseline = makeCriticVerdictFixture({ overallScore: 27, minCriticalScore: 12,
      unmetUserRequirements: ["More varied backgrounds"], unmetRequirementIds: ["art-1"] });
    baseline.dimensionScores.find(d => d.dimension === "gameplay_readability")!.score = 45;
    baseline.dimensionScores.find(d => d.dimension === "geometry_proportion")!.score = 12;
    const candidate = structuredClone(baseline);
    candidate.artifactDigestHex = "c".repeat(64);
    candidate.overallScore = 32;
    candidate.unmetUserRequirements = ["More varied foreground", "More varied horizon"];
    candidate.unmetRequirementIds = ["art-1", "art-1"];
    const hardGates = { gameplayHardGatePassed: true, performanceHardGatePassed: true, hardConstraintsRegressed: false };
    const judge = () => shouldAdoptRefinedCandidate({ baseline, candidate, hardGates });
    expect(judge().adopt).toBe(false);
    candidate.pairwise = { candidateAId: "a", candidateBId: "b", winner: "B",
      presentedOrder: ["A", "B"], scoreDelta: 5, rationale: "More depth" };
    expect(judge().adopt).toBe(true);
    candidate.unmetRequirementIds[1] = "controls-2";
    expect(judge().adopt).toBe(false);
    candidate.unmetRequirementIds[1] = "art-1";
    candidate.dimensionScores.find(d => d.dimension === "gameplay_readability")!.score = 13;
    expect(judge()).toMatchObject({ adopt: false, reason: expect.stringMatching(/gameplay_readability/) });
  });

  it("rejects regressed candidates on hard-gate failure, constraint increase, or A/B loss and adopts only verified net improvements", () => {
    const baseline = makeCriticVerdictFixture({ overallScore: 74, minCriticalScore: 68 });
    const better = makeCriticVerdictFixture({
      artifactDigestHex: "e".repeat(64), overallScore: 81,
      minCriticalScore: 76,
      dimensionScores: [
        { dimension: "composition_spatial_depth", score: 82, rationale: "Clear horizon depth." },
        { dimension: "geometry_proportion", score: 80, rationale: "Clean roadside props." },
        { dimension: "lighting_pbr_reflections", score: 76, rationale: "Real wet reflection." },
        { dimension: "atmosphere_color_cohesion", score: 82, rationale: "Cohesive palette." },
        { dimension: "motion_camera_craft", score: 81, rationale: "Smooth chase cam." },
        { dimension: "gameplay_readability", score: 84, rationale: "Crisp readability." },
      ],
      decision: "visual_passed",
    });

    const passingHardGates = {
      gameplayHardGatePassed: true,
      performanceHardGatePassed: true,
      hardConstraintsRegressed: false,
    };

    // Reject if gameplay hard gate regressed even with higher visual score
    expect(
      shouldAdoptRefinedCandidate({
        baseline,
        candidate: better,
        hardGates: { ...passingHardGates, gameplayHardGatePassed: false },
      }).adopt,
    ).toBe(false);

    // Reject if performance hard gate regressed
    expect(
      shouldAdoptRefinedCandidate({
        baseline,
        candidate: better,
        hardGates: { ...passingHardGates, performanceHardGatePassed: false },
      }).adopt,
    ).toBe(false);

    // Reject if user hard constraints regressed
    expect(
      shouldAdoptRefinedCandidate({
        baseline,
        candidate: makeCriticVerdictFixture({
          overallScore: 82,
          minCriticalScore: 75,
          unmetUserRequirements: ["Missing rain weather transition"],
        }),
        hardGates: passingHardGates,
      }).adopt,
    ).toBe(false);

    // Reject if blind A/B preferred baseline A
    expect(
      shouldAdoptRefinedCandidate({
        baseline,
        candidate: better,
        pairwise: {
          candidateAId: "v1",
          candidateBId: "r1",
          presentedOrder: ["B", "A"],
          winner: "A",
          scoreDelta: -4,
          rationale: "Baseline A had cleaner silhouettes.",
        },
        hardGates: passingHardGates,
      }).adopt,
    ).toBe(false);

    // Adopt when hard gates hold and both score & A/B decisively prefer B
    const adopted = shouldAdoptRefinedCandidate({
      baseline,
      candidate: better,
      pairwise: {
        candidateAId: "v1",
        candidateBId: "r1",
        presentedOrder: ["A", "B"],
        winner: "B",
        scoreDelta: 7,
        rationale: "Candidate B fixes wet reflections cleanly.",
      },
      hardGates: passingHardGates,
    });
    expect(adopted.adopt).toBe(true);
    expect(adopted.scoreDelta).toBe(7);
  });

  it("P1-1 E2E: persists StudioHost visualCriticAdapter 86-score verdict into SQLite across Host reopen so getRevisionEvidence, publishVerifiedRevision, and runFullShipVerification truly pass (while rejecting low score/blocker/unmet/missing frame)", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-p1-1-sqlite-e2e-"));
    tempDirs.push(projectDir);
    const png1 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(140) });

    let omitManifest = false;
    const makeShipPlaytest = (): PlaytestExecutor => ({
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(params): Promise<PlaytestEvidence> {
        const framesDir = path.join(params.evidenceOutputDir, "frames");
        await mkdir(framesDir, { recursive: true });
        const contactSheetPaths: string[] = [];
        const framePathByVp = new Map<string, string>();
        for (const vp of params.profile.viewports) {
          const abs = path.join(framesDir, `01-${vp.id}-playing.png`);
          await writeFile(abs, png1);
          const rel = params.evidenceBaseDir
            ? path.relative(params.evidenceBaseDir, abs).split(path.sep).join("/")
            : abs;
          contactSheetPaths.push(rel);
          framePathByVp.set(vp.id, rel);
        }
        const captures = await Promise.all(params.profile.viewports.map(async vp => {
          const file = path.join(framesDir, "hud-" + vp.id + ".png");
          await writeFile(file, png1);
          const hudRel = path.relative(params.evidenceBaseDir!, file).split(path.sep).join("/");
          return {
            schemaVersion: 2 as const, artifactDigestHex: params.artifact.artifactDigestHex, seed: params.seed,
            backend: "webgl2" as const, viewport: { id: vp.id, width: vp.width, height: vp.height, dpr: 1 },
            exposure: 1, qualityTier: "high-desktop", frames: [
              { id: "clean-1", kind: "clean_frame" as const, cameraLabel: "gameplay-action",
                tick: 15, timestampMs: 250, relPath: framePathByVp.get(vp.id)!, sha256Hex: sha256Hex(png1) },
              { id: "hud-1", kind: "hud_frame" as const, cameraLabel: "hud-action",
                tick: 15, timestampMs: 250, relPath: hudRel, sha256Hex: sha256Hex(png1) },
            ],
          };
        }));
        const requiredIds = Array.from(
          new Set([
            ...params.profile.mandatoryAssertions,
            ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
          ]),
        );
        return {
          sceneAudit: litScene(params.profile.viewports),
          evidenceId: `ev-p11-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: PLAYTEST_SUITE_VERSION,
          verificationLevel: "gameplay_verified",
          verificationTrack: "full_gate",
          needsFullShipCheck: false,
          promotable: true,
          hookDetected: true,
          smokePromotionAuthorized: false,
          gameplayMode: params.profile.gameplayMode ?? "action",
          ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
          visualGateMode: params.profile.visualGateMode ?? "visual-review-v2",
          playabilityStatus: "verified",
          visualDeliveryStatus: "pending_visual_review",
          ...(!omitManifest ? { visualReviewEvidence: captures.find(m => m.viewport.id === "desktop")!,
            visualReviewManifests: captures } : {}),
          seed: params.seed,
          startSceneId: params.startSceneId,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            requiredIds.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: framePathByVp.get(vp.id),
            })),
          ),
          contactSheetPaths,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: "2026-12-14T00:00:00.000Z",
        };
      },
    });

    const mockSnap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "mock",
      provider: "mock",
      modelId: "mock-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: "leaf-1",
      savedAt: "2026-12-14T00:00:00.000Z",
    };

    const passingAdapter: VisualCriticModelAdapter = {
      modelId: "blind-critic-prod-v1",
      async evaluateBlindFrames(packet) {
        return {
          dimensionScores: [
            { dimension: "composition_spatial_depth", score: 86, rationale: "Strong depth." },
            { dimension: "geometry_proportion", score: 85, rationale: "Crisp vehicle." },
            { dimension: "lighting_pbr_reflections", score: 88, rationale: "Real reflections." },
            { dimension: "atmosphere_color_cohesion", score: 85, rationale: "Cohesive dusk." },
            { dimension: "motion_camera_craft", score: 84, rationale: "Clean chase cam." },
            { dimension: "gameplay_readability", score: 88, rationale: "High clarity." },
          ],
          overallScore: 86,
          minCriticalScore: 84,
          defects: [],
          unmetUserRequirements: [],
          confidence: 0.95,
          observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({ sourceId: id, quote: text, kind: "visual",
            status: "seen", frames: ["Frame 1"], observation: "Visible light and silhouette" })),
          decision: "visual_passed",
        };
      },
    };

    // Host 1: officially configured via StudioHost({ visualCriticAdapter })
    const host1 = new StudioHost({
      playtest: makeShipPlaytest(),
      visualCriticAdapter: passingAdapter,
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(runReq) {
          await writeFile(
            path.join(runReq.workspaceDir, "design-constraints.json"),
            JSON.stringify({
              schemaVersion: 1,
              gameTitle: "SQLite Verified Drift",
              engineId: "three-3d",
              creatorRequest: "prompt" in runReq.command ? runReq.command.prompt : "SQLite Verified Drift",
              coreFantasy: "Rainy neon drift",
              coreLoop: "Accelerate and drift",
              keyChoices: ["Apex drift"],
              lockedRules: [],
              visualDirection: {
                palette: ["#0B1026", "#22D3EE"],
                camera: "Low chase camera",
                readabilityHierarchy: ["Player car", "Wet track"],
                uiSafeZones: "Top bar HUD",
                referenceAssetHashes: [],
              },
              audioDirection: { mood: "Synthwave", eventCues: ["engine"] },
              experienceProbe: {
                action: "Hold W",
                expected: "Car accelerates",
                desktop: [{ type: "key", code: "KeyW", holdMs: 200 }],
                mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
              },
              updatedAt: "2026-12-14T00:00:00.000Z",
            }, null, 2),
            "utf8",
          );
          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Built playable draft.",
            provider: "mock",
            modelId: "mock-model",
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            snapshot: mockSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return mockSnap;
        },
        async restore() {},
      }),
    });

    let projectId = "";
    try {
      const opened1 = await host1.createProject({
        targetDir: projectDir,
        name: "SQLite Verified Drift",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      projectId = opened1.project.projectId;
      const v1 = await host1.submitAgentTurn({
        projectId,
        projectSessionId: opened1.projectSessionId,
        prompt: "Build a rain-soaked neon street drift game with authentic reflections.",
        expectedRevision: 0,
        expectedCasVersion: opened1.pointers.casVersion,
      });
      expect(v1.committed, v1.errorMessage).toBe(true);
      expect(v1.revision?.revision).toBe(1);
      expect(v1.evidence?.visualCriticVerdict).toBeUndefined();
      await host1.awaitCreationReview();
      const final = await host1.getRevisionEvidence({ projectId, projectSessionId: opened1.projectSessionId, revision: 1 });
      expect(final.evidence.visualCriticVerdict?.overallScore).toBe(86);
      expect(final.evidence.visualDeliveryStatus).toBe("visual_passed");
    } finally {
      // Close Host 1 & SQLite completely!
      await host1.closeProject().catch(() => {});
    }

    // Host 2: brand-new StudioHost opening the same project from disk (NO visualCriticAdapter passed!)
    const host2 = new StudioHost({
      playtest: makeShipPlaytest(),
      visualCriticAdapter: null,
    });
    try {
      const reopened = await host2.openProject({ projectDir, autoBootstrapV1: false });
      const revEv = await host2.getRevisionEvidence({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
      });
      // SQLite persisted the 86-score verdict across full Host reopen!
      expect(revEv.evidence.visualCriticVerdict?.overallScore).toBe(86);
      expect(revEv.evidence.visualCriticVerdict?.decision).toBe("visual_passed");
      expect(revEv.evidence.visualDeliveryStatus).toBe("visual_passed");

      // Formal runFullShipVerification passes BOTH with skipIfAlreadyVerified=true AND fresh run!
      const shipReuse = await host2.runFullShipVerification({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
        skipIfAlreadyVerified: true,
      });
      expect(shipReuse.ok, shipReuse.reasons.join("; ")).toBe(true);
      expect(shipReuse.alreadyFullVerified).toBe(true);

      const shipFresh = await host2.runFullShipVerification({
        projectId: reopened.project.projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
        skipIfAlreadyVerified: false,
      });
      expect(shipFresh.ok, shipFresh.reasons.join("; ")).toBe(true);
      await host2.closeProject();

      // Formal SQLite publishVerifiedRevision SUCCEEDS!
      const ledger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
      try {
        const published = ledger.publishVerifiedRevision(projectId, 1);
        expect(published.publishedRev).toBe(1);
      } finally {
        ledger.close();
      }
    } finally {
      await host2.closeProject().catch(() => {});
    }

    // A low score blocks formal delivery. Missing frames also block creator distribution.
    const badProjectDir = await mkdtemp(path.join(os.tmpdir(), "pm-p1-1-reject-e2e-"));
    tempDirs.push(badProjectDir);
    let lowScoreCriticCalls = 0;
    const lowScoreAdapter: VisualCriticModelAdapter = {
      modelId: "blind-critic-strict",
      async evaluateBlindFrames(packet) {
        lowScoreCriticCalls += 1;
        return {
          dimensionScores: [
            { dimension: "lighting_pbr_reflections", score: 62, rationale: "Chalky fake puddles." },
            { dimension: "composition_spatial_depth", score: 75, rationale: "Clear skyline." },
            { dimension: "geometry_proportion", score: 72, rationale: "Readable scale." },
            { dimension: "atmosphere_color_cohesion", score: 75, rationale: "Clear palette." },
            { dimension: "motion_camera_craft", score: 70, rationale: "Stable shot." },
            { dimension: "gameplay_readability", score: 72, rationale: "Readable track." },
          ],
          overallScore: 71,
          minCriticalScore: 62,
          defects: [
            {
              defectId: "def-blocker",
              severity: "blocker",
              dimension: "lighting_pbr_reflections",
              frameIds: ["Frame 1"],
              regionHint: "Foreground road",
              observedProblem: "Missing real reflections",
              targetSlotOrModule: "src/render/wet.ts",
              reproducibleCheck: "Inspect wet straight",
            },
          ],
          unmetUserRequirements: ["Missing real wet reflections"],
          confidence: 0.92,
          observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({ sourceId: id, quote: text, kind: "visual",
            status: "seen", frames: ["Frame 1"], observation: "Visible light and silhouette" })),
          decision: "visual_passed", // Model lies; host MUST downgrade!
        };
      },
    };
    const badHost = new StudioHost({
      playtest: makeShipPlaytest(),
      visualCriticAdapter: lowScoreAdapter,
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(runReq) {
          await writeFile(
            path.join(runReq.workspaceDir, "design-constraints.json"),
            JSON.stringify({
              schemaVersion: 1,
              gameTitle: "Reject Low Visual",
              engineId: "three-3d",
              creatorRequest: "Build wet street drift game",
              coreFantasy: "Rainy neon drift racing",
              coreLoop: "Accelerate and drift corners",
              keyChoices: ["Apex drift"],
              lockedRules: [],
              visualDirection: {
                palette: ["#0B1026", "#22D3EE"],
                camera: "Low chase camera",
                readabilityHierarchy: ["Player car", "Wet track"],
                uiSafeZones: "Top bar HUD",
                referenceAssetHashes: [],
              },
              audioDirection: { mood: "Synthwave", eventCues: ["engine"] },
              experienceProbe: {
                action: "Hold W",
                expected: "Car accelerates",
                desktop: [{ type: "key", code: "KeyW", holdMs: 200 }],
                mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
              },
              updatedAt: "2026-12-14T00:00:00.000Z",
            }, null, 2),
            "utf8",
          );
          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Built draft.",
            provider: "mock",
            modelId: "mock-model",
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            snapshot: mockSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return mockSnap;
        },
        async restore() {},
      }),
    });
    try {
      const openedBad = await badHost.createProject({
        targetDir: badProjectDir,
        name: "Reject Low Visual",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      const v1Bad = await badHost.submitAgentTurn({
        projectId: openedBad.project.projectId,
        projectSessionId: openedBad.projectSessionId,
        prompt: "Build wet street drift game",
        expectedRevision: 0,
        expectedCasVersion: openedBad.pointers.casVersion,
      });
      expect(v1Bad.committed, v1Bad.errorMessage).toBe(true);
      await badHost.awaitCreationReview();
      const badEvidence = await badHost.getRevisionEvidence({ projectId: openedBad.project.projectId,
        projectSessionId: openedBad.projectSessionId, revision: 1 });
      expect(badEvidence.evidence.visualCriticVerdict?.decision).toBe("needs_targeted_refinement");

      // Ship check succeeds technically despite low visual critic score and MUST NOT invoke visual critic LLM!
      const criticCallsBeforeShip = lowScoreCriticCalls;
      const badShip = await badHost.runFullShipVerification({
        projectId: openedBad.project.projectId,
        projectSessionId: openedBad.projectSessionId,
        revision: 1,
        skipIfAlreadyVerified: false,
      });
      expect(badShip.ok, badShip.reasons.join("; ")).toBe(true);
      expect(lowScoreCriticCalls).toBe(criticCallsBeforeShip);

      // Between checks: creator distribution (summary, cloud prepare, public artifact read) succeeds,
      // while default strict formal publish in SQLite STILL rejects low visual critic score!
      const badSummary = await badHost.getShareSummary({
        projectId: openedBad.project.projectId,
        projectSessionId: openedBad.projectSessionId,
        revision: 1,
      });
      expect(badSummary.readiness.status).toBe("gameplay_verified");
      expect(badSummary.readiness.readyForInstantShare).toBe(true);

      const preparedCloud = await badHost.prepareSealedArtifactForCloudPublish({
        projectId: openedBad.project.projectId,
        projectSessionId: openedBad.projectSessionId,
        revision: 1,
        publication: "public",
      });
      expect(preparedCloud.revision).toBe(1);

      const publicEntries = await badHost.readSealedArtifactEntries({
        projectId: openedBad.project.projectId,
        projectSessionId: openedBad.projectSessionId,
        revision: 1,
        publication: "public",
      });
      expect(publicEntries.revision).toBe(1);

      // Default strict formal publish MUST still reject low visual score
      const midLedger = new LocalLedger(path.join(badProjectDir, ".pressmake", "ledger.sqlite"));
      try {
        expect(() => midLedger.assertRevisionPublishable(openedBad.project.projectId, 1)).toThrow(
          PromotionGateError,
        );
      } finally {
        midLedger.close();
      }

      // Missing manifest frames also rejects ship check
      omitManifest = true;
      const missingFrameShip = await badHost.runFullShipVerification({
        projectId: openedBad.project.projectId,
        projectSessionId: openedBad.projectSessionId,
        revision: 1,
        skipIfAlreadyVerified: false,
      });
      expect(missingFrameShip.ok).toBe(false);
      expect(lowScoreCriticCalls).toBe(criticCallsBeforeShip);
      omitManifest = false;

      await badHost.closeProject();
      const badLedger = new LocalLedger(path.join(badProjectDir, ".pressmake", "ledger.sqlite"));
      try {
        expect(() => badLedger.publishVerifiedRevision(openedBad.project.projectId, 1)).toThrow(
          PromotionGateError,
        );
      } finally {
        badLedger.close();
      }
    } finally {
      await badHost.closeProject().catch(() => {});
    }
  });

  it("item339 / Item 336 E2E: recovers v5-style failed ship verification through StudioHost without invoking visualCriticAdapter, unlocks share/cloud/markRevisionPublished, and keeps formal visual delivery strict", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-item336-v5-e2e-"));
    tempDirs.push(projectDir);
    const png1 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(155) });

    const makeDualPlaytest = (): PlaytestExecutor => ({
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(params): Promise<PlaytestEvidence> {
        const framesDir = path.join(params.evidenceOutputDir, "frames");
        await mkdir(framesDir, { recursive: true });
        const contactSheetPaths: string[] = [];
        const framePathByVp = new Map<string, string>();
        for (const vp of params.profile.viewports) {
          const abs = path.join(framesDir, `01-${vp.id}-playing.png`);
          await writeFile(abs, png1);
          const rel = path.relative(params.evidenceBaseDir!, abs).split(path.sep).join("/");
          contactSheetPaths.push(rel);
          framePathByVp.set(vp.id, rel);
        }
        const captures = await Promise.all(
          params.profile.viewports.map(async (vp) => {
            const hudAbs = path.join(framesDir, `hud-${vp.id}.png`);
            await writeFile(hudAbs, png1);
            const hudRel = path.relative(params.evidenceBaseDir!, hudAbs).split(path.sep).join("/");
            return {
              schemaVersion: 2 as const,
              artifactDigestHex: params.artifact.artifactDigestHex,
              seed: params.seed,
              backend: "webgl2" as const,
              viewport: { id: vp.id, width: vp.width, height: vp.height, dpr: 1 },
              exposure: 1,
              qualityTier: "high-desktop",
              frames: [
                {
                  id: "clean-1",
                  kind: "clean_frame" as const,
                  cameraLabel: "gameplay-action",
                  tick: 15,
                  timestampMs: 250,
                  relPath: framePathByVp.get(vp.id)!,
                  sha256Hex: sha256Hex(png1),
                },
                {
                  id: "hud-1",
                  kind: "hud_frame" as const,
                  cameraLabel: "hud-action",
                  tick: 15,
                  timestampMs: 250,
                  relPath: hudRel,
                  sha256Hex: sha256Hex(png1),
                },
              ],
            };
          }),
        );
        const requiredIds = Array.from(
          new Set([
            ...params.profile.mandatoryAssertions,
            ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
          ]),
        );
        return {
          sceneAudit: litScene(params.profile.viewports),
          evidenceId: `ev-v5-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: PLAYTEST_SUITE_VERSION,
          verificationLevel: "gameplay_verified",
          verificationTrack: "full_gate",
          needsFullShipCheck: false,
          promotable: true,
          hookDetected: true,
          smokePromotionAuthorized: false,
          gameplayMode: params.profile.gameplayMode ?? "action",
          ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
          visualGateMode: params.profile.visualGateMode ?? "visual-review-v2",
          playabilityStatus: "verified",
          visualDeliveryStatus: "pending_visual_review",
          visualReviewEvidence: captures.find((m) => m.viewport.id === "desktop")!,
          visualReviewManifests: captures,
          seed: params.seed,
          startSceneId: params.startSceneId,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            requiredIds.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: framePathByVp.get(vp.id),
            })),
          ),
          contactSheetPaths,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 20,
          createdAt: "2026-12-16T00:00:00.000Z",
        };
      },
    });

    const mockSnap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "mock",
      provider: "mock",
      modelId: "mock-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: "leaf-v5",
      savedAt: "2026-12-16T00:00:00.000Z",
    };

    const score77Adapter: VisualCriticModelAdapter = {
      modelId: "blind-critic-77",
      async evaluateBlindFrames(packet) {
        return {
          dimensionScores: [
            { dimension: "composition_spatial_depth", score: 78, rationale: "Clear layout." },
            { dimension: "geometry_proportion", score: 77, rationale: "Readable scale." },
            { dimension: "lighting_pbr_reflections", score: 75, rationale: "Needs stronger highlights." },
            { dimension: "atmosphere_color_cohesion", score: 77, rationale: "Good contrast." },
            { dimension: "motion_camera_craft", score: 78, rationale: "Steady chase cam." },
            { dimension: "gameplay_readability", score: 77, rationale: "Clear track." },
          ],
          overallScore: 77,
          minCriticalScore: 75,
          defects: Array.from({ length: 5 }, (_, idx) => ({
            defectId: `v5-def-${idx + 1}`,
            severity: "minor" as const,
            dimension: "lighting_pbr_reflections" as const,
            frameIds: ["Frame 1"],
            regionHint: `Area ${idx + 1}`,
            observedProblem: `Polish suggestion ${idx + 1}`,
            targetSlotOrModule: "src/render.ts",
            reproducibleCheck: `Check area ${idx + 1}`,
          })),
          unmetUserRequirements: [],
          confidence: 0.91,
          observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({ sourceId: id, quote: text, kind: "visual",
            status: "seen", frames: ["Frame 1"], observation: "Visible light and silhouette" })),
          decision: "needs_targeted_refinement",
        };
      },
    };

    // 1. Create project & persist a 77-score revision with 5 suggestions
    const host1 = new StudioHost({
      playtest: makeDualPlaytest(),
      visualCriticAdapter: score77Adapter,
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(runReq) {
          await writeFile(
            path.join(runReq.workspaceDir, "design-constraints.json"),
            JSON.stringify(
              {
                schemaVersion: 1,
                gameTitle: "V5 Recovery Drift",
                engineId: "three-3d",
                creatorRequest: "Build a sunset coastal street racer",
                coreFantasy: "Coastal drift",
                coreLoop: "Steer and boost",
                keyChoices: ["Boost timing"],
                lockedRules: [],
                visualDirection: {
                  palette: ["#0B1026", "#F59E0B"],
                  camera: "Chase camera",
                  readabilityHierarchy: ["Car", "Road"],
                  uiSafeZones: "Top bar",
                  referenceAssetHashes: [],
                },
                audioDirection: { mood: "Upbeat", eventCues: ["boost"] },
                experienceProbe: {
                  action: "Hold W",
                  expected: "Car accelerates",
                  desktop: [{ type: "key", code: "KeyW", holdMs: 200 }],
                  mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
                },
                updatedAt: "2026-12-16T00:00:00.000Z",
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
            finalText: "Built v1.",
            provider: "mock",
            modelId: "mock-model",
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            snapshot: mockSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return mockSnap;
        },
        async restore() {},
      }),
    });

    let projectId = "";
    let failedEvId = "";
    let originalDigest = "";
    try {
      const opened = await host1.createProject({
        targetDir: projectDir,
        name: "V5 Recovery Drift",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      projectId = opened.project.projectId;
      const v1 = await host1.submitAgentTurn({
        projectId,
        projectSessionId: opened.projectSessionId,
        prompt: "Build a sunset coastal street racer",
        expectedRevision: 0,
        expectedCasVersion: opened.pointers.casVersion,
      });
      expect(v1.committed, v1.errorMessage).toBe(true);
      await host1.awaitCreationReview();
      const ev1 = await host1.getRevisionEvidence({
        projectId,
        projectSessionId: opened.projectSessionId,
        revision: 1,
      });
      expect(ev1.evidence.visualCriticVerdict?.overallScore).toBe(77);
      expect(ev1.evidence.visualCriticVerdict?.defects).toHaveLength(5);
      originalDigest = ev1.revision.artifactDigestHex;
    } finally {
      await host1.closeProject().catch(() => {});
    }

    // 2. Inject v5-style failed full-ship record under lease (simulating prior visual-gate block)
    const setupLedger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
    try {
      const rev = setupLedger.getRevision(projectId, 1)!;
      const evBefore = setupLedger.getEvidence(rev.evidenceId)!;
      failedEvId = `ev-v5-stuck-${Date.now()}`;
      const lease = setupLedger.acquireMaintenanceLease(projectId);
      try {
        setupLedger.recordFailedShipVerification({
          projectId,
          revision: 1,
          evidence: {
            ...evBefore,
            evidenceId: failedEvId,
            playabilityStatus: "verified",
            verificationLevel: "failed",
            promotable: false,
            needsFullShipCheck: true,
          },
          lease,
        });
      } finally {
        setupLedger.releaseMaintenanceLease(projectId, lease.leaseId);
      }
    } finally {
      setupLedger.close();
    }

    // 3. Reopen StudioHost with a THROWING visualCriticAdapter -> publish/ship MUST make 0 LLM calls!
    let throwingCriticCalls = 0;
    const throwingAdapter: VisualCriticModelAdapter = {
      modelId: "must-not-be-called-on-publish",
      async evaluateBlindFrames() {
        throwingCriticCalls += 1;
        throw new Error("Visual critic adapter MUST NOT be called during ship verification or publish");
      },
    };
    const host2 = new StudioHost({
      playtest: makeDualPlaytest(),
      visualCriticAdapter: throwingAdapter,
    });
    try {
      const reopened = await host2.openProject({ projectDir, autoBootstrapV1: false });
      const beforeSummary = await host2.getShareSummary({
        projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
      });
      expect(beforeSummary.readiness.status).toBe("failed");

      const shipRes = await host2.runFullShipVerification({
        projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
        skipIfAlreadyVerified: false,
      });
      expect(shipRes.ok, shipRes.reasons.join("; ")).toBe(true);
      expect(shipRes.revision).toBe(1);
      expect(shipRes.needsFullShipCheck).toBe(false);
      expect(throwingCriticCalls).toBe(0);

      // Verify 77 score & 5 suggestions preserved without becoming visual_passed
      const evAfter = await host2.getRevisionEvidence({
        projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
      });
      expect(evAfter.evidence.visualCriticVerdict?.overallScore).toBe(77);
      expect(evAfter.evidence.visualCriticVerdict?.defects).toHaveLength(5);
      expect(evAfter.evidence.visualDeliveryStatus).toBe("visual_needs_refinement");

      // Verify ALL 4 creator distribution host ops succeed with 0 critic calls!
      const afterSummary = await host2.getShareSummary({
        projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
      });
      expect(afterSummary.readiness.status).toBe("gameplay_verified");
      expect(afterSummary.readiness.readyForInstantShare).toBe(true);

      const prepared = await host2.prepareSealedArtifactForCloudPublish({
        projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
        publication: "public",
      });
      expect(prepared.artifactDigestHex).toBe(originalDigest);

      const entries = await host2.readSealedArtifactEntries({
        projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
        publication: "public",
      });
      expect(entries.artifactDigestHex).toBe(originalDigest);

      // Creator boot does not consume critic-only HUD frames. Explicit ship verification still does.
      const scope = { projectId, projectSessionId: reopened.projectSessionId, revision: 1 };
      const mobileHud = evAfter.evidence.visualReviewManifests!
        .find((m) => m.viewport.id === "mobile")!.frames.find((f) => f.kind === "hud_frame")!;
      const hudPath = path.join(projectDir, ".pressmake", "cas", mobileHud.relPath);
      const originalHud = await readFile(hudPath);
      await writeFile(hudPath, "damaged");
      expect((await host2.getShareSummary(scope)).readiness.readyForInstantShare).toBe(true);
      expect((await host2.getProjectState()).pointers.publishedRev).toBeNull();
      await writeFile(hudPath, originalHud);

      const marked = await host2.markRevisionPublished({
        projectId,
        projectSessionId: reopened.projectSessionId,
        revision: 1,
        expectedDigestHex: originalDigest,
      });
      expect(marked.pointers.publishedRev).toBe(1);
      expect(marked.pointers.casVersion).toBe(reopened.pointers.casVersion);
      expect(marked.pointers.previewRev).toBe(reopened.pointers.previewRev);
      expect(marked.revisions[0]?.evidenceId).toBe(evAfter.evidence.evidenceId);
      expect(marked.revisions).toHaveLength(1);
      expect(throwingCriticCalls).toBe(0);

      await host2.closeProject();

      // Verify SQLite kept the old failed evidence row AND default formal publish still rejects 77 score!
      const verifyLedger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
      try {
        expect(verifyLedger.getEvidence(failedEvId)?.verificationLevel).toBe("failed");
        expect(() => verifyLedger.assertRevisionPublishable(projectId, 1)).toThrow(PromotionGateError);
        expect(() => verifyLedger.publishVerifiedRevision(projectId, 1)).toThrow(/visual_passed/);
      } finally {
        verifyLedger.close();
      }
    } finally {
      await host2.closeProject().catch(() => {});
    }
  });

  it("P1-2 E2E: rejects regressed round 1 preserving v1, truly commits isolated round 2 candidate as SQLite v2 with matching verdict/receipt, and blocks stale CAS/uncommitted misattribution", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-p1-2-refine-v2-"));
    tempDirs.push(projectDir);
    const png1 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(110) });
    const png2 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(175) });
    const png3 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(230) });
    let playtestSeq = 0;

    const makePassPlaytest = (): PlaytestExecutor => ({
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(params): Promise<PlaytestEvidence> {
        playtestSeq += 1;
        const pngBytes = playtestSeq === 1 ? png1 : playtestSeq === 2 ? png2 : png3;
        const framesDir = path.join(params.evidenceOutputDir, "frames");
        await mkdir(framesDir, { recursive: true });
        const contactSheetPaths: string[] = [];
        const framePathByVp = new Map<string, string>();
        for (const vp of params.profile.viewports) {
          const abs = path.join(framesDir, `01-${vp.id}-playing.png`);
          await writeFile(abs, pngBytes);
          const rel = params.evidenceBaseDir
            ? path.relative(params.evidenceBaseDir, abs).split(path.sep).join("/")
            : abs;
          contactSheetPaths.push(rel);
          framePathByVp.set(vp.id, rel);
        }
        const cleanRel = framePathByVp.get("desktop") ?? contactSheetPaths[0]!;
        const requiredIds = Array.from(
          new Set([
            ...params.profile.mandatoryAssertions,
            ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
          ]),
        );
        return {
          sceneAudit: litScene(params.profile.viewports),
          evidenceId: `ev-p12-${playtestSeq}-${Math.random().toString(16).slice(2, 6)}`,
          artifactDigestHex: params.artifact.artifactDigestHex,
          testSuiteVersion: PLAYTEST_SUITE_VERSION,
          verificationLevel: "gameplay_verified",
          verificationTrack: "full_gate",
          needsFullShipCheck: false,
          promotable: true,
          hookDetected: true,
          smokePromotionAuthorized: false,
          gameplayMode: params.profile.gameplayMode ?? "action",
          ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
          visualGateMode: params.profile.visualGateMode ?? "visual-review-v2",
          playabilityStatus: "verified",
          visualDeliveryStatus: "pending_visual_review",
          visualReviewEvidence: {
            schemaVersion: 2,
            artifactDigestHex: params.artifact.artifactDigestHex,
            seed: params.seed,
            backend: "webgl2",
            viewport: { id: "desktop", width: 1280, height: 720, dpr: 1 },
            exposure: 1,
            qualityTier: "high-desktop",
            frames: [
              {
                id: `clean-${playtestSeq}`,
                kind: "clean_frame",
                tick: 15,
                timestampMs: 250,
                relPath: cleanRel,
                sha256Hex: sha256Hex(pngBytes),
              },
            ],
            createdAt: "2026-12-14T00:00:00.000Z",
          },
          seed: params.seed,
          startSceneId: params.startSceneId,
          environments: params.profile.viewports.map((vp) => ({
            browserName: "chromium",
            browserVersion: "136",
            gpuBackend: "angle-metal",
            renderMode: "hardware",
            gameplayCanvasBackend: "webgl2",
            frameTiming: { source: "webgl-default-draw", firstSceneFrameMs: 300, frameCount: 610, steadyIntervals: 600,
              steadyP50Ms: 16.7, steadyP95Ms: 17, steadyP99Ms: 18, over50ms: 0 },
            actionFrameCadence: { mode: "representative-action-raf", intervals: 600, measuredMs: 10000,
              medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 17, over33ms: 0, over50ms: 0 },
            webgl2Available: true,
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
          })),
          assertions: params.profile.viewports.flatMap((vp) =>
            requiredIds.map((id) => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              screenshotPath: framePathByVp.get(vp.id),
            })),
          ),
          contactSheetPaths,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 25,
          createdAt: "2026-12-14T00:00:00.000Z",
        };
      },
    });

    const mockSnap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "mock",
      provider: "mock",
      modelId: "mock-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: "leaf-1",
      savedAt: "2026-12-14T00:00:00.000Z",
    };

    const rejectedRounds: number[] = [];
    let evalCall = 0;

    const host = new StudioHost({
      playtest: makePassPlaytest(),
      maxVisualRefinementRounds: 3,
      visualCriticAdapter: {
        modelId: "blind-critic-p12",
        async evaluateBlindFrames(packet) {
          evalCall += 1;
          if (evalCall === 1) {
            // Baseline v1: 72, 1 blocker -> needs targeted refinement
            return {
              dimensionScores: [
                { dimension: "composition_spatial_depth", score: 76, rationale: "Okay depth." },
                { dimension: "geometry_proportion", score: 74, rationale: "Decent car." },
                { dimension: "lighting_pbr_reflections", score: 62, rationale: "Fake white puddles." },
                { dimension: "atmosphere_color_cohesion", score: 75, rationale: "Good mood." },
                { dimension: "motion_camera_craft", score: 74, rationale: "Steady cam." },
                { dimension: "gameplay_readability", score: 78, rationale: "Readable." },
              ],
              overallScore: 72,
              minCriticalScore: 62,
              defects: [
                {
                  defectId: "def-puddles",
                  severity: "blocker",
                  dimension: "lighting_pbr_reflections",
                  frameIds: ["Frame 1"],
                  regionHint: "Wet asphalt foreground",
                  observedProblem: "Fake milky puddles without reflection.",
                  targetSlotOrModule: "src/render/puddles.ts",
                  reproducibleCheck: "Check wet reflection under neon arch.",
                },
              ],
              unmetUserRequirements: [],
              confidence: 0.9,
              observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({ sourceId: id, quote: text, kind: "visual",
                status: "seen", frames: ["Frame 1"], observation: "Visible light and silhouette" })),
              decision: "needs_targeted_refinement",
            };
          }
          if (evalCall === 2) {
            // Round 1: regression (score 65) -> MUST be rejected, v1 preserved!
            return {
              dimensionScores: [
                { dimension: "composition_spatial_depth", score: 65, rationale: "Over-darkened." },
                { dimension: "geometry_proportion", score: 68, rationale: "Clipped barrier." },
                { dimension: "lighting_pbr_reflections", score: 64, rationale: "Muddy." },
                { dimension: "atmosphere_color_cohesion", score: 65, rationale: "Washed out." },
                { dimension: "motion_camera_craft", score: 66, rationale: "Jittery." },
                { dimension: "gameplay_readability", score: 65, rationale: "Hard to read." },
              ],
              overallScore: 65,
              minCriticalScore: 64,
              defects: [{ defectId: "shadow", severity: "major", dimension: "gameplay_readability",
                frameIds: ["Frame 1"], regionHint: "center", observedProblem: "Target hidden by shadows",
                targetSlotOrModule: "lighting", reproducibleCheck: "Inspect target at spawn" }],
              unmetUserRequirements: [],
              confidence: 0.88,
              observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({ sourceId: id, quote: text, kind: "visual",
                status: "seen", frames: ["Frame 1"], observation: "Visible light and silhouette" })),
              decision: "needs_targeted_refinement",
            };
          }
          // Round 2: clean pass (86/100) -> MUST be truly committed as SQLite v2!
          return {
            dimensionScores: [
              { dimension: "composition_spatial_depth", score: 86, rationale: "Crisp layered skyline." },
              { dimension: "geometry_proportion", score: 85, rationale: "Well-proportioned coupe." },
              { dimension: "lighting_pbr_reflections", score: 88, rationale: "True planar wet reflection." },
              { dimension: "atmosphere_color_cohesion", score: 85, rationale: "Cohesive dusk neon." },
              { dimension: "motion_camera_craft", score: 84, rationale: "Smooth drift chase." },
              { dimension: "gameplay_readability", score: 88, rationale: "High clarity." },
            ],
            overallScore: 86,
            minCriticalScore: 84,
            defects: [],
            unmetUserRequirements: [],
            confidence: 0.95,
            observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({ sourceId: id, quote: text, kind: "visual",
              status: "seen", frames: ["Frame 1"], observation: "Visible light and silhouette" })),
            decision: "visual_passed",
          };
        },
        async compareBlindPairwise(packet) {
          const isRound2 = evalCall >= 3;
          const bIsLeft = packet.presentedOrder[0] === "B";
          if (isRound2) {
            return {
              winner: bIsLeft ? "left" : "right",
              scoreDelta: bIsLeft ? -14 : 14,
              rationale: "Refined candidate cleanly resolves wet reflections.",
            };
          }
          return {
            winner: bIsLeft ? "right" : "left",
            scoreDelta: bIsLeft ? 7 : -7,
            rationale: "Baseline retains better readability than regressed round 1.",
          };
        },
      },
      async onTargetedRefinementRound({ roundIndex, plan }) {
        expect(plan.selectedDefectIds).toEqual(["def-puddles"]);
        // Create an isolated copy of the live project workspace and make a real source edit
        const isolatedDir = await mkdtemp(path.join(os.tmpdir(), `pm-p12-iso-r${roundIndex}-`));
        tempDirs.push(isolatedDir);
        const entries = ["src", "index.html", "package.json", "design-constraints.json"];
        for (const name of entries) {
          await cp(path.join(projectDir, name), path.join(isolatedDir, name), {
            recursive: true,
          }).catch(() => {});
        }
        // Real distinct source change bundled into output so artifactDigestHex genuinely changes!
        const mainPath = path.join(isolatedDir, "src", "main.ts");
        const mainSrc = await readFile(mainPath, "utf8");
        await writeFile(
          mainPath,
          `${mainSrc}\n;(globalThis as Record<string, unknown>).__PM_REFINEMENT_ROUND = ${roundIndex};\n`,
          "utf8",
        );
        return {
          candidateWorkspaceDir: isolatedDir,
          summary: `Targeted visual refinement round ${roundIndex}`,
          hardGates: {
            gameplayHardGatePassed: true,
            performanceHardGatePassed: true,
            hardConstraintsRegressed: false,
          },
          onRejected() {
            rejectedRounds.push(roundIndex);
          },
        };
      },
      codingSessionFactory: () => ({
        adapterKind: "mock",
        async run(runReq) {
          await writeFile(
            path.join(runReq.workspaceDir, "design-constraints.json"),
            JSON.stringify({
              schemaVersion: 1,
              gameTitle: "Wave 2D Drift",
              engineId: "three-3d",
              creatorRequest: "prompt" in runReq.command ? runReq.command.prompt : "Wave 2D Drift",
              coreFantasy: "Rainy neon drift racing",
              coreLoop: "Accelerate and drift corners",
              keyChoices: ["Apex drift"],
              lockedRules: [],
              visualDirection: {
                palette: ["#0B1026", "#22D3EE"],
                camera: "Low chase camera",
                readabilityHierarchy: ["Player car", "Wet track"],
                uiSafeZones: "Top bar HUD",
                referenceAssetHashes: [],
              },
              audioDirection: { mood: "Synthwave", eventCues: ["engine"] },
              experienceProbe: {
                action: "Hold W",
                expected: "Car accelerates",
                desktop: [{ type: "key", code: "KeyW", holdMs: 200 }],
                mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
              },
              updatedAt: "2026-12-14T00:00:00.000Z",
            }, null, 2),
            "utf8",
          );
          return {
            attemptId: runReq.attemptId,
            disposition: "settled",
            settled: true,
            cancelled: false,
            finalText: "Built playable draft.",
            provider: "mock",
            modelId: "mock-model",
            inputTokens: 10,
            outputTokens: 10,
            costUsd: 0,
            snapshot: mockSnap,
          };
        },
        async cancel() {},
        async awaitSettled() {},
        async exportSnapshot() {
          return mockSnap;
        },
        async restore() {},
      }),
    });

    let projectId = "";
    try {
      const opened = await host.createProject({
        targetDir: projectDir,
        name: "Wave 2D Isolated Commit",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      projectId = opened.project.projectId;

      const res = await host.submitAgentTurn({
        projectId,
        projectSessionId: opened.projectSessionId,
        prompt: "Build a rain-soaked neon street drift game with real wet reflections.",
        expectedRevision: 0,
        expectedCasVersion: opened.pointers.casVersion,
      });

      expect(res.committed, res.errorMessage).toBe(true);
      expect(res.revision?.revision).toBe(1);
      expect(res.evidence?.visualCriticVerdict).toBeUndefined();
      await host.awaitCreationReview();
      expect(rejectedRounds).toEqual([1]);
      expect(res.revision?.revision).toBe(1);
      expect((await host.getProjectState()).pointers.previewRev).toBe(2);

      const v1Ev = await host.getRevisionEvidence({
        projectId,
        projectSessionId: opened.projectSessionId,
        revision: 1,
      });
      const v2Ev = await host.getRevisionEvidence({
        projectId,
        projectSessionId: opened.projectSessionId,
        revision: 2,
      });
      // v1 MUST stay needs_targeted_refinement (72/100); v2 holds visual_passed (86/100) for its own digest!
      expect(v1Ev.evidence.visualCriticVerdict?.overallScore).toBe(72);
      expect(v1Ev.evidence.visualDeliveryStatus).toBe("visual_needs_refinement");
      expect(v2Ev.evidence.visualCriticVerdict?.overallScore).toBe(86);
      expect(v2Ev.evidence.visualDeliveryStatus).toBe("visual_passed");
      expect(v2Ev.revision.artifactDigestHex).toBe(v2Ev.evidence.visualCriticVerdict?.artifactDigestHex);
      expect(v2Ev.revision.artifactDigestHex).not.toBe(v1Ev.revision.artifactDigestHex);

      const receipt = await loadCreationJobReceipt(projectDir);
      expect(receipt).not.toBeNull();
      expect(receipt!.stage).toBe("deliverable");
      expect(receipt!.visualReviewStatus).toBe("visual_passed");
      expect(receipt!.activeDraftRevision).toBe(2);
      expect(receipt!.deliverableRevision).toBe(2);
      expect(receipt!.refinementRoundsCompleted).toBe(2);
      expect(isCreationJobDeliverable(receipt!)).toBe(true);

      await host.closeProject();

      // Reopen SQLite directly: v1 CANNOT be published; v2 CAN be published; stale CAS attach is rejected!
      const ledger = new LocalLedger(path.join(projectDir, ".pressmake", "ledger.sqlite"));
      try {
        expect(() => ledger.publishVerifiedRevision(projectId, 1)).toThrow(PromotionGateError);
        const pub2 = ledger.publishVerifiedRevision(projectId, 2);
        expect(pub2.publishedRev).toBe(2);

        // Cross-artifact misattribution rejected by SQLite transaction!
        expect(() =>
          ledger.attachVisualCriticVerdict({
            projectId,
            revision: 1,
            expectedCasVersion: pub2.casVersion,
            expectedArtifactDigestHex: v1Ev.revision.artifactDigestHex,
            verdict: v2Ev.evidence.visualCriticVerdict!,
          }),
        ).toThrow(PromotionGateError);

        // Stale CAS conflict rejected by SQLite transaction AND locked CreationJobManager!
        expect(() =>
          ledger.attachVisualCriticVerdict({
            projectId,
            revision: 2,
            expectedCasVersion: pub2.casVersion - 1,
            expectedArtifactDigestHex: v2Ev.revision.artifactDigestHex,
            verdict: v2Ev.evidence.visualCriticVerdict!,
          }),
        ).toThrow(LedgerConflictError);

        const manager = (await CreationJobManager.load(projectDir))!;
        const locksDir = path.join(projectDir, ".pressmake", "cas", "locks");
        const staleWrite = await manager.recordVisualCriticVerdict(
          makeCriticVerdictFixture({ artifactDigestHex: v1Ev.revision.artifactDigestHex }),
          undefined,
          {
            casGuard: () => false,
            withLock: (fn) => withExclusiveWorkspaceLock(locksDir, projectDir, fn),
          },
        );
        expect(staleWrite.persisted).toBe(false);
        const receiptAfterStale = await loadCreationJobReceipt(projectDir);
        expect(receiptAfterStale!.deliverableRevision).toBe(2);
        expect(receiptAfterStale!.stage).toBe("deliverable");
      } finally {
        ledger.close();
      }
    } finally {
      await host.closeProject().catch(() => {});
    }
  });
});

describe("Wave 3D — CreationJobManager deep mode, pause/resume/cancel, receipts & live progress snapshot", () => {
  it("initializes and upgrades depthMode/budget, persists stage/shadow/blender receipts, and supports pause/resume/cancel with withLock + casGuard protection", async () => {
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-wave3d-deep-job-"));
    tempDirs.push(projectDir);
    const locksDir = path.join(projectDir, ".pressmake", "cas", "locks");

    // Auto-detects deep-aaa from AAA/Blender/WebGPU prompt complexity
    const manager = await CreationJobManager.start(projectDir, {
      projectId: "proj-wave3d-1",
      originalPrompt: COMPLEX_NEO_KYOTO_PROMPT,
      now: "2026-12-14T01:00:00.000Z",
    });

    expect(manager.getReceipt().depthMode).toBe("deep-aaa");
    expect(manager.getReceipt().budget?.maxWallClockMinutes).toBeUndefined();
    expect(manager.getReceipt().budget?.allowPauseResume).toBe(true);
    expect(manager.getReceipt().paused).toBe(false);

    // Legacy creation-job.json with persisted maxWallClockMinutes loads cleanly without throwing
    const legacyReceipt = {
      ...manager.getReceipt(),
      budget: {
        ...manager.getReceipt().budget!,
        maxWallClockMinutes: 65,
      },
    };
    const legacyDir = await mkdtemp(path.join(os.tmpdir(), "pm-wave3d-legacy-budget-"));
    tempDirs.push(legacyDir);
    await mkdir(path.join(legacyDir, ".pressmake"), { recursive: true });
    await writeFile(
      path.join(legacyDir, ".pressmake", "creation-job.json"),
      JSON.stringify(legacyReceipt, null, 2),
      "utf8",
    );
    const loadedLegacy = await CreationJobManager.load(legacyDir);
    expect(loadedLegacy?.getReceipt().budget?.maxWallClockMinutes).toBe(65);

    // Can switch/upgrade depthMode & budget atomically under withLock + casGuard
    const upgraded = await manager.configureDepthMode({
      depthMode: "auto-refine",
      budget: { maxCostUsd: 4.5 },
      casGuard: () => true,
      withLock: (fn) => withExclusiveWorkspaceLock(locksDir, projectDir, fn),
      now: "2026-12-14T01:00:05.000Z",
    });
    expect(upgraded?.depthMode).toBe("auto-refine");
    expect(upgraded?.budget?.maxCostUsd).toBe(4.5);

    await manager.configureDepthMode({
      depthMode: "deep-aaa",
      budget: { maxCostUsd: 12 },
      now: "2026-12-14T01:00:10.000Z",
    });
    await manager.markPlayableDraft({ activeDraftRevision: 1, now: "2026-12-14T01:00:40.000Z" });

    // Record honest stage receipts, shadow score & Blender receipt key
    await manager.recordStageReceipt({
      stage: "bootstrap-playable",
      status: "completed",
      assignedProviderId: "anthropic",
      assignedModelId: "claude-sonnet-4.5",
      actualProviderId: "anthropic",
      actualModelId: "claude-sonnet-4.5",
      inputTokens: 2200,
      outputTokens: 900,
      estimatedCostUsd: 0.12,
      wallTimeMs: 30_000,
      artifactDigestHex: "a".repeat(64),
      updatedAtIso: "2026-12-14T01:00:40.000Z",
    });
    await manager.recordStageReceipt({
      stage: "asset-production",
      status: "running",
      assignedProviderId: "openai",
      assignedModelId: "gpt-5.2-codex",
      wallTimeMs: 15_000,
      estimatedCostUsd: 0.08,
      updatedAtIso: "2026-12-14T01:00:55.000Z",
    });
    await manager.recordShadowScore({
      stage: "bootstrap-playable",
      primaryProviderId: "anthropic",
      primaryModelId: "claude-sonnet-4.5",
      shadowProviderId: "openai",
      shadowModelId: "gpt-5.2-codex",
      scoreDelta: 1.5,
      wallTimeDeltaMs: -2500,
      costDeltaUsd: -0.02,
      recordedAtIso: "2026-12-14T01:00:42.000Z",
    });
    await manager.recordBlenderJobReceipt("blend-receipt-hero-car-1");
    await manager.recordBlenderJobReceipt("blend-receipt-hero-car-1"); // deduplicated

    expect(manager.getReceipt().totalEstimatedCostUsd).toBeCloseTo(0.2, 5);
    expect(manager.getReceipt().shadowScores).toHaveLength(1);
    expect(manager.getReceipt().blenderJobReceipts).toEqual(["blend-receipt-hero-car-1"]);

    // Rejects dishonest completed receipt (missing actualModelId + wallTimeMs=0)
    await expect(
      manager.recordStageReceipt({
        stage: "visual-critic",
        status: "completed",
        assignedProviderId: "google",
        assignedModelId: "gemini-3.1-pro",
        wallTimeMs: 0,
        updatedAtIso: "2026-12-14T01:01:00.000Z",
      }),
    ).rejects.toThrow(/Dishonest stage receipt/);

    // Stale casGuard blocks pauseJob without mutating disk
    const stalePause = await manager.pauseJob("Stale pause attempt", {
      casGuard: () => false,
      withLock: (fn) => withExclusiveWorkspaceLock(locksDir, projectDir, fn),
    });
    expect(stalePause).toBeNull();
    expect(manager.getReceipt().paused).toBe(false);

    // Valid pauseJob persists paused=true and pauses running stage while preserving activeDraftRevision
    const paused = await manager.pauseJob("Paused by creator", {
      casGuard: () => true,
      withLock: (fn) => withExclusiveWorkspaceLock(locksDir, projectDir, fn),
      now: "2026-12-14T01:01:05.000Z",
    });
    expect(paused?.paused).toBe(true);
    expect(paused?.activeDraftRevision).toBe(1);
    expect(paused?.stageReceipts?.find((s) => s.stage === "asset-production")?.status).toBe("paused");

    // LiveStageProgressSnapshot reflects paused, resumable, elapsedMs, cost, and active asset jobs
    const progressSnap = manager.buildLiveStageProgressSnapshot([
      {
        jobId: "job-car",
        slotId: "hero-sports-car-lod0",
        track: "blender-managed",
        status: "running",
        label: "主车精细建模",
        progressPct: 60,
      },
    ]);
    expect(progressSnap.depthMode).toBe("deep-aaa");
    expect(progressSnap.activeStage).toBe("asset-production");
    expect(progressSnap.paused).toBe(true);
    expect(progressSnap.resumable).toBe(true);
    expect(progressSnap.elapsedMs).toBe(65_000);
    expect(progressSnap.estimatedCostUsd).toBeCloseTo(0.2, 5);
    expect(progressSnap.activeAssetJobs).toHaveLength(1);

    // Reload from disk across restart and resume cleanly
    const reloaded = (await CreationJobManager.load(projectDir))!;
    expect(reloaded.getReceipt().paused).toBe(true);
    const resumed = await reloaded.resumeJob({ now: "2026-12-14T01:02:00.000Z" });
    expect(resumed?.paused).toBe(false);
    expect(resumed?.stageReceipts?.find((s) => s.stage === "asset-production")?.status).toBe("pending");
    expect(resumed?.stageReceipts?.find((s) => s.stage === "bootstrap-playable")?.status).toBe("completed");

    // Cancel preserves playable draft revision 1 and marks active/paused stages cancelled
    await reloaded.recordStageReceipt({
      stage: "asset-production",
      status: "running",
      assignedProviderId: "openai",
      assignedModelId: "gpt-5.2-codex",
      wallTimeMs: 16_000,
      updatedAtIso: "2026-12-14T01:02:10.000Z",
    });
    const cancelled = await reloaded.cancelJob("Stopped refining — keep playable v1", {
      now: "2026-12-14T01:02:15.000Z",
    });
    expect(cancelled?.stage).toBe("stopped_with_gaps");
    expect(cancelled?.paused).toBe(false);
    expect(cancelled?.activeDraftRevision).toBe(1);
    expect(cancelled?.unmetRequirements).toContain("Stopped refining — keep playable v1");
    expect(cancelled?.stageReceipts?.find((s) => s.stage === "asset-production")?.status).toBe("cancelled");
    expect(cancelled?.stageReceipts?.find((s) => s.stage === "bootstrap-playable")?.status).toBe("completed");
  });

  it("Regression: promotes ordinary blank 3D v1 -> v2 when playtest runner omits verificationTrack, and strictly rejects fast_tweak candidates", async () => {
    const png1 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(110) });
    const png2 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(220) });
    const mockSnap: SessionSnapshot = {
      formatVersion: 1,
      adapterKind: "mock",
      provider: "mock",
      modelId: "mock-model",
      headerJson: "{}",
      entriesJson: "[]",
      activeLeafId: "leaf-reg",
      savedAt: "2026-12-14T00:00:00.000Z",
    };

    const makeCodingSession = () => ({
      adapterKind: "mock" as const,
      async run(runReq: Parameters<CodingSession["run"]>[0]) {
        await writeFile(
          path.join(runReq.workspaceDir, "design-constraints.json"),
          JSON.stringify({
            schemaVersion: 1,
            gameTitle: "Coastal Drive 3D",
            engineId: "three-3d",
            creatorRequest: "prompt" in runReq.command ? runReq.command.prompt : "Coastal Drive 3D",
            coreFantasy: "Sunset coastal sports coupe drive",
            coreLoop: "Accelerate and carve coastal curves",
            keyChoices: ["Line selection"],
            lockedRules: [],
            visualDirection: {
              palette: ["#102038", "#FF9E64"],
              camera: "Low chase camera",
              readabilityHierarchy: ["Sports coupe", "Asphalt lane"],
              uiSafeZones: "Minimal top HUD",
              referenceAssetHashes: [],
            },
            audioDirection: { mood: "Coastal synth", eventCues: ["engine"] },
            experienceProbe: {
              action: "Hold W",
              expected: "Car accelerates",
              desktop: [{ type: "key", code: "KeyW", holdMs: 200 }],
              mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }],
            },
            updatedAt: "2026-12-14T00:00:00.000Z",
          }, null, 2),
          "utf8",
        );
        return {
          attemptId: runReq.attemptId,
          disposition: "settled" as const,
          settled: true,
          cancelled: false,
          finalText: "Built playable v1.",
          provider: "mock",
          modelId: "mock-model",
          inputTokens: 10,
          outputTokens: 10,
          costUsd: 0,
          snapshot: mockSnap,
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() { return mockSnap; },
      async restore() {},
    });

    const makeEvidenceWithoutTrack = (opts?: {
      forceFastTweakOnCall?: number;
    }): PlaytestExecutor => {
      let seq = 0;
      return {
        suiteVersion: PLAYTEST_SUITE_VERSION,
        async run(params): Promise<PlaytestEvidence> {
          seq += 1;
          expect(playtestProfileRequiresFullGate(params.profile)).toBe(false);
          const pngBytes = seq === 1 ? png1 : png2;
          const framesDir = path.join(params.evidenceOutputDir, "frames");
          await mkdir(framesDir, { recursive: true });
          const contactSheetPaths: string[] = [];
          const framePathByVp = new Map<string, string>();
          for (const vp of params.profile.viewports) {
            const abs = path.join(framesDir, `01-${vp.id}-playing.png`);
            await writeFile(abs, pngBytes);
            const rel = params.evidenceBaseDir
              ? path.relative(params.evidenceBaseDir, abs).split(path.sep).join("/")
              : abs;
            contactSheetPaths.push(rel);
            framePathByVp.set(vp.id, rel);
          }
          const cleanRel = framePathByVp.get("desktop") ?? contactSheetPaths[0]!;
          const requiredIds = Array.from(
            new Set([
              ...params.profile.mandatoryAssertions,
              ...(params.profile.experienceProbe ? ["representative_action_replayed"] : []),
            ]),
          );
          const isForcedFastTweak = opts?.forceFastTweakOnCall === seq;
          // Intentionally OMIT verificationTrack & needsFullShipCheck on ordinary full runs
          // (regression against mocks hiding missing track metadata on ordinary 3D projects).
          return {
            evidenceId: `ev-reg-${seq}-${Math.random().toString(16).slice(2, 6)}`,
            artifactDigestHex: params.artifact.artifactDigestHex,
            testSuiteVersion: PLAYTEST_SUITE_VERSION,
            verificationLevel: "gameplay_verified",
            ...(isForcedFastTweak ? { verificationTrack: "fast_tweak" as const, needsFullShipCheck: true } : {}),
            promotable: true,
            hookDetected: true,
            smokePromotionAuthorized: false,
            gameplayMode: params.profile.gameplayMode ?? "action",
            ...(params.profile.experienceProbe ? { experienceProbe: params.profile.experienceProbe } : {}),
            visualGateMode: params.profile.visualGateMode ?? "visual-review-v2",
            playabilityStatus: "verified",
            visualDeliveryStatus: "pending_visual_review",
            visualReviewEvidence: {
              schemaVersion: 2,
              artifactDigestHex: params.artifact.artifactDigestHex,
              seed: params.seed,
              backend: "webgl2",
              viewport: { id: "desktop", width: 1280, height: 720, dpr: 1 },
              exposure: 1,
              qualityTier: "high-desktop",
              frames: [
                {
                  id: `clean-${seq}`,
                  kind: "clean_frame",
                  tick: 15,
                  timestampMs: 250,
                  relPath: cleanRel,
                  sha256Hex: sha256Hex(pngBytes),
                },
              ],
              createdAt: "2026-12-14T00:00:00.000Z",
            },
            seed: params.seed,
            startSceneId: params.startSceneId,
            environments: params.profile.viewports.map((vp) => ({
              browserName: "chromium",
              browserVersion: "136",
              gpuBackend: "angle-metal",
              renderMode: "hardware",
              gameplayCanvasBackend: "webgl2",
              frameTiming: { source: "webgl-default-draw", firstSceneFrameMs: 300, frameCount: 610, steadyIntervals: 600,
                steadyP50Ms: 16.7, steadyP95Ms: 17, steadyP99Ms: 18, over50ms: 0 },
              actionFrameCadence: {
                mode: "representative-action-raf",
                intervals: 600,
                measuredMs: 10000,
                medianFrameIntervalMs: 16.7,
                p95FrameIntervalMs: 17,
                over33ms: 0,
                over50ms: 0,
              },
              webgl2Available: true,
              viewportId: vp.id,
              viewportWidth: vp.width,
              viewportHeight: vp.height,
            })),
            assertions: params.profile.viewports.flatMap((vp) =>
              requiredIds.map((id) => ({
                id,
                viewportId: vp.id,
                name: id,
                mandatory: true,
                passed: true,
                screenshotPath: framePathByVp.get(vp.id),
              })),
            ),
            contactSheetPaths,
            consoleErrors: [],
            waivedConsoleErrors: [],
            pageErrors: [],
            durationMs: 25,
            createdAt: "2026-12-14T00:00:00.000Z",
          };
        },
      };
    };

    const makeCriticAdapter = (): VisualCriticModelAdapter => {
      let calls = 0;
      return {
        modelId: "blind-critic-reg",
        async evaluateBlindFrames(packet) {
          calls += 1;
          if (calls === 1) {
            return {
              dimensionScores: [
                { dimension: "composition_spatial_depth", score: 68, rationale: "Flat horizon." },
                { dimension: "geometry_proportion", score: 66, rationale: "Simple coupe." },
                { dimension: "lighting_pbr_reflections", score: 65, rationale: "Low contrast." },
                { dimension: "atmosphere_color_cohesion", score: 70, rationale: "Okay sunset." },
                { dimension: "motion_camera_craft", score: 70, rationale: "Steady cam." },
                { dimension: "gameplay_readability", score: 72, rationale: "Readable." },
              ],
              overallScore: 67,
              minCriticalScore: 65,
              defects: [{
                defectId: "def-skyline",
                severity: "major",
                dimension: "lighting_pbr_reflections",
                frameIds: ["Frame 1"],
                regionHint: "Road & coupe rear",
                observedProblem: "Car paint lacks sunset specular depth.",
                targetSlotOrModule: "src/render/lighting.ts",
                reproducibleCheck: "Inspect car rear under sunset light.",
              }],
              unmetUserRequirements: [],
              confidence: 0.9,
              observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({ sourceId: id, quote: text, kind: "visual",
                status: "seen", frames: ["Frame 1"], observation: "Visible light and silhouette" })),
              decision: "needs_targeted_refinement",
            };
          }
          return {
            dimensionScores: [
              { dimension: "composition_spatial_depth", score: 85, rationale: "Layered coast." },
              { dimension: "geometry_proportion", score: 86, rationale: "Crisp coupe." },
              { dimension: "lighting_pbr_reflections", score: 88, rationale: "Rich sunset PBR." },
              { dimension: "atmosphere_color_cohesion", score: 85, rationale: "Warm horizon." },
              { dimension: "motion_camera_craft", score: 84, rationale: "Dynamic chase." },
              { dimension: "gameplay_readability", score: 87, rationale: "Clear HUD." },
            ],
            overallScore: 86,
            minCriticalScore: 84,
            defects: [],
            unmetUserRequirements: [],
            confidence: 0.94,
            observations: briefRequirements(packet.originalPrompt).map(({ id, text }) => ({ sourceId: id, quote: text, kind: "visual",
              status: "seen", frames: ["Frame 1"], observation: "Visible light and silhouette" })),
            decision: "visual_passed",
          };
        },
        async compareBlindPairwise(packet) {
          const bIsLeft = packet.presentedOrder[0] === "B";
          return {
            winner: bIsLeft ? "left" : "right",
            scoreDelta: bIsLeft ? -19 : 19,
            rationale: "Refined candidate clearly improves sunset lighting and car detail.",
          };
        },
      };
    };

    // Part A: Ordinary blank 3D project with runner omitting verificationTrack MUST promote v1 -> v2!
    const projectDirPass = await mkdtemp(path.join(os.tmpdir(), "pm-reg-vtrack-pass-"));
    tempDirs.push(projectDirPass);
    const hostPass = new StudioHost({
      playtest: makeEvidenceWithoutTrack(),
      maxVisualRefinementRounds: 1,
      visualCriticAdapter: makeCriticAdapter(),
      async onTargetedRefinementRound({ roundIndex }) {
        const isolatedDir = await mkdtemp(path.join(os.tmpdir(), `pm-reg-iso-pass-${roundIndex}-`));
        tempDirs.push(isolatedDir);
        for (const name of ["src", "index.html", "package.json", "design-constraints.json"]) {
          await cp(path.join(projectDirPass, name), path.join(isolatedDir, name), { recursive: true }).catch(() => {});
        }
        const mainPath = path.join(isolatedDir, "src", "main.ts");
        const mainSrc = await readFile(mainPath, "utf8");
        await writeFile(mainPath, `${mainSrc}\n;(globalThis as Record<string, unknown>).__PM_V2_PASS = true;\n`, "utf8");
        return {
          candidateWorkspaceDir: isolatedDir,
          summary: "Refined coastal lighting and car materials",
          hardGates: { gameplayHardGatePassed: true, performanceHardGatePassed: true, hardConstraintsRegressed: false },
        };
      },
      codingSessionFactory: () => makeCodingSession(),
    });
    try {
      const opened = await hostPass.createProject({
        targetDir: projectDirPass,
        name: "Ordinary 3D Refinement Pass",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      const res = await hostPass.submitAgentTurn({
        projectId: opened.project.projectId,
        projectSessionId: opened.projectSessionId,
        prompt: "Build a coastal sunset 3D sports coupe driving game.",
        expectedRevision: 0,
        expectedCasVersion: opened.pointers.casVersion,
      });
      expect(res.committed, res.errorMessage).toBe(true);
      await hostPass.awaitCreationReview();
      expect((await hostPass.getProjectState()).pointers.previewRev).toBe(2);
      const v2Ev = await hostPass.getRevisionEvidence({
        projectId: opened.project.projectId,
        projectSessionId: opened.projectSessionId,
        revision: 2,
      });
      expect(v2Ev.evidence.verificationTrack).toBe("full_gate");
      expect(v2Ev.evidence.needsFullShipCheck).toBe(false);
      expect(v2Ev.evidence.visualDeliveryStatus).toBe("visual_passed");
      expect(v2Ev.evidence.visualCriticVerdict?.overallScore).toBe(86);
      const receipt = await loadCreationJobReceipt(projectDirPass);
      expect(receipt?.stage).toBe("deliverable");
      expect(receipt?.deliverableRevision).toBe(2);
    } finally {
      await hostPass.closeProject().catch(() => {});
    }

    // Part B: fast_tweak candidate MUST remain strictly rejected (no promotion, no onVerifiedEvidence, no repair loop)!
    const projectDirFast = await mkdtemp(path.join(os.tmpdir(), "pm-reg-vtrack-fast-"));
    tempDirs.push(projectDirFast);
    let repairInvoked = 0;
    const rejectedReasons: string[] = [];
    const hostFast = new StudioHost({
      playtest: makeEvidenceWithoutTrack({ forceFastTweakOnCall: 2 }),
      maxVisualRefinementRounds: 1,
      visualCriticAdapter: makeCriticAdapter(),
      async onTargetedRefinementRound({ roundIndex }) {
        const isolatedDir = await mkdtemp(path.join(os.tmpdir(), `pm-reg-iso-fast-${roundIndex}-`));
        tempDirs.push(isolatedDir);
        for (const name of ["src", "index.html", "package.json", "design-constraints.json"]) {
          await cp(path.join(projectDirFast, name), path.join(isolatedDir, name), { recursive: true }).catch(() => {});
        }
        const mainPath = path.join(isolatedDir, "src", "main.ts");
        const mainSrc = await readFile(mainPath, "utf8");
        await writeFile(mainPath, `${mainSrc}\n;(globalThis as Record<string, unknown>).__PM_V2_FAST = true;\n`, "utf8");
        return {
          candidateWorkspaceDir: isolatedDir,
          summary: "Attempted fast_tweak candidate",
          hardGates: { gameplayHardGatePassed: true, performanceHardGatePassed: true, hardConstraintsRegressed: false },
          async repair() {
            repairInvoked += 1;
            throw new Error("fast_tweak violation must not trigger author repair");
          },
          onRejected(reason) {
            rejectedReasons.push(reason);
          },
        };
      },
      codingSessionFactory: () => makeCodingSession(),
    });
    try {
      const opened = await hostFast.createProject({
        targetDir: projectDirFast,
        name: "Ordinary 3D FastTweak Reject",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      const res = await hostFast.submitAgentTurn({
        projectId: opened.project.projectId,
        projectSessionId: opened.projectSessionId,
        prompt: "Build a coastal sunset 3D sports coupe driving game.",
        expectedRevision: 0,
        expectedCasVersion: opened.pointers.casVersion,
      });
      expect(res.committed, res.errorMessage).toBe(true);
      await hostFast.awaitCreationReview();
      expect((await hostFast.getProjectState()).pointers.previewRev).toBe(1);
      expect(repairInvoked).toBe(0);
      expect(rejectedReasons.length).toBe(1);
      expect(rejectedReasons[0]).toMatch(/fast_tweak/i);

      // Direct playtestCandidateWorkspace check: fast_tweak evidence is never promotable and never fires onVerifiedEvidence
      let verifiedCalled = 0;
      const directFastRes = await hostFast.playtestCandidateWorkspace({
        candidateWorkspaceDir: projectDirFast,
        playtestOverride: makeEvidenceWithoutTrack({ forceFastTweakOnCall: 1 }),
        onVerifiedEvidence: () => { verifiedCalled += 1; },
      });
      expect(directFastRes.promotable).toBe(false);
      expect(verifiedCalled).toBe(0);
      expect(directFastRes.gateReasons?.join(" ")).toMatch(/fast_tweak/i);
    } finally {
      await hostFast.closeProject().catch(() => {});
    }
  }, 60_000);
});

it.each([
  ["不要 Blender；WebGPU 可选", []],
  ["Without Blender, prefer WebGPU", []],
  ["No external models. WebGPU optional", []],
  ["不要外部生成模型，优先 WebGPU 但允许降级", []],
  ["Do not use WebGPU but use Blender", ["Blender"]],
  ["必须使用 WebGPU，不要 Blender", ["WebGPU"]],
  ["Use Blender. 禁用 Blender。必须使用 WebGPU", ["WebGPU"]],
  ["Use WebGPU and Blender", ["WebGPU", "Blender"]],
  ["WebGPU required. Blender required.", ["WebGPU", "Blender"]],
] as const)("binds only hard positive requirements for %s", (prompt, expected) => {
  const gaps = detectHardRequirementGaps(prompt, { activeBackend: "webgl2", blenderAvailable: false });
  expect(gaps.hardConstraints.map(item => item.split(" ")[0])).toEqual(expected);
  expect(gaps.unmetRequirements.map(item => item.split(" ")[0])).toEqual(expected);
});

it("does not create paid media or download permission from a tentative proposal", () => {
  for (const originalPrompt of ["Maybe use external models", "使用外部模型可选", "Consider using downloads", "不要外部生成模型"]) {
    const receipt = createCreationJobReceipt({ projectId: "p", originalPrompt });
    expect(receipt.mediaPolicy?.rules.filter(rule => rule.effect === "allow")).toEqual([]);
  }
  const originalPrompt = "Use external models. No external models.";
  const receipt = createCreationJobReceipt({ projectId: "p", originalPrompt });
  expect(receipt.mediaPolicy?.rules).toContainEqual(expect.objectContaining({ source: "model3d", effect: "deny" }));
});

describe("G2 replay: refinement adoption, honest coverage merge, and single-round pairing recovery", () => {
  const hashOf = (seed: string) => sha256Hex(seed);
  const makeCoverageItem = (params: {
    id: string;
    sourceId: string;
    quote: string;
    kind: VisualCoverage["items"][number]["kind"];
    status: VisualCoverage["items"][number]["status"];
    frames?: string[];
    during?: string | undefined;
    aspect?: "shape" | "surface" | "contact" | "state" | undefined;
    region?: [number, number, number, number] | undefined;
    viewport?: string | undefined;
    observation?: string;
  }): VisualCoverage["items"][number] => {
    const frames = params.frames ?? (params.status === "seen" || params.status === "defect"
      ? (params.kind === "action" ? ["Frame 9", "Frame 10", "Frame 11"] : ["Frame 1"])
      : []);
    const digests = frames.map((label, idx) => hashOf(`${params.id}:${label}:${idx}`));
    return {
      id: params.id,
      sourceId: params.sourceId,
      quote: params.quote,
      kind: params.kind,
      ...(params.during ? { during: params.during } : {}),
      ...(params.aspect ? { aspect: params.aspect } : {}),
      ...(params.region ? { region: params.region } : {}),
      status: params.status,
      frames,
      digests,
      ...(params.kind === "action" && params.status === "seen"
        ? { sequence: { planDigestHex: hashOf(`plan:${params.quote}`), viewport: params.viewport ?? "desktop", mode: "motion" as const } }
        : params.during && params.status === "seen"
          ? { sequence: { planDigestHex: hashOf(`plan:${params.during}`), viewport: params.viewport ?? "desktop", mode: "motion" as const } }
          : {}),
      observation: params.observation ?? (params.status === "seen" ? "Visible in rendered frame." : "Not sampled in this packet."),
    };
  };

  function buildG2CoverageFixture() {
    const intentDigestHex = hashOf("g2-intent");
    const srcA = "req-927175f4ae7789b2";
    const srcB = "req-482defb565be9c7d";
    const srcOpen = "req-3fd75efd6bb4cce4";
    const srcSatisfied = "req-satisfied-clause1";
    const baselineItems: VisualCoverage["items"][number][] = [
      makeCoverageItem({ id: "goal-ctx-1", sourceId: srcA, quote: "做一款", kind: "context", status: "irrelevant", observation: "Directive text." }),
      makeCoverageItem({ id: "goal-act-fire", sourceId: srcA, quote: "射击", kind: "action", status: "seen", frames: ["Frame 12", "Frame 13", "Frame 14"], viewport: "mobile" }),
      makeCoverageItem({ id: "goal-act-reload", sourceId: srcB, quote: "换弹动作", kind: "action", status: "seen", frames: ["Frame 18", "Frame 19", "Frame 20"], viewport: "mobile" }),
      makeCoverageItem({ id: "goal-act-move", sourceId: srcB, quote: "移动", kind: "action", status: "seen", frames: ["Frame 25", "Frame 26", "Frame 27"], viewport: "mobile" }),
      makeCoverageItem({ id: "goal-act-hit", sourceId: srcB, quote: "命中反馈", kind: "action", status: "seen", frames: ["Frame 34", "Frame 35", "Frame 36"], viewport: "mobile" }),
      makeCoverageItem({ id: "goal-dur-move-shape", sourceId: srcB, quote: "移动", kind: "subject", during: "移动", aspect: "shape", status: "seen", frames: ["Frame 26"], region: [0.2, 0.3, 0.7, 0.8], viewport: "mobile" }),
      makeCoverageItem({ id: "goal-subj-weapon", sourceId: srcB, quote: "第一人称武器", kind: "subject", status: "seen", frames: ["Frame 1"] }),
      makeCoverageItem({ id: "goal-vis-rain", sourceId: srcSatisfied, quote: "雨夜", kind: "visual", status: "seen", frames: ["Frame 1"] }),
      makeCoverageItem({ id: "goal-vis-gloves", sourceId: srcB, quote: "手臂", kind: "visual", status: "defect", frames: ["Frame 1"], observation: "Blocky fingers." }),
      makeCoverageItem({ id: "goal-open-clause", sourceId: srcOpen, quote: "集装箱", kind: "subject", status: "unobserved", frames: [], observation: "Needs closer view." }),
    ];
    // Pad to 61 baseline `seen` items matching G2's real fine-grained cardinality.
    for (let i = 0; i < 54; i += 1) {
      baselineItems.push(makeCoverageItem({
        id: `goal-fine-${i}`,
        sourceId: srcA,
        quote: `细节${i}`,
        kind: i % 2 === 0 ? "visual" : "subject",
        status: "seen",
        frames: ["Frame 1"],
      }));
    }
    const baselineCoverage: VisualCoverage = {
      sourceRev: hashOf("g2-v1-source"),
      intentDigestHex,
      items: baselineItems,
    };
    const candidateItems: VisualCoverage["items"][number][] = baselineItems.map(item => {
      // Round 1 fixed gloves (`defect -> seen`), kept main actions (`射击`, `换弹动作`) `seen`,
      // while supplemental actions (`移动`, `命中反馈`) and a few fine-grained items became
      // `unobserved`/`unverifiable` due to 40-frame vs 28-frame packet differences.
      if (item.id === "goal-vis-gloves") {
        return makeCoverageItem({ id: item.id, sourceId: item.sourceId, quote: item.quote, kind: item.kind, status: "seen", frames: ["Frame 1"], observation: "Articulated gloves improved." });
      }
      if (item.id === "goal-act-move" || item.id === "goal-act-hit" || item.id === "goal-dur-move-shape") {
        return makeCoverageItem({ id: item.id, sourceId: item.sourceId, quote: item.quote, kind: item.kind, during: item.during, aspect: item.aspect, status: "unobserved", frames: [], observation: "Retained requirement was not inspected." });
      }
      if (item.id === "goal-fine-0" || item.id === "goal-fine-1") {
        return makeCoverageItem({ id: item.id, sourceId: item.sourceId, quote: item.quote, kind: item.kind, status: item.id === "goal-fine-0" ? "unobserved" : "unverifiable", frames: [], observation: "Not focused in independent summary." });
      }
      return item.status === "seen" || item.status === "defect"
        ? makeCoverageItem({
            id: item.id, sourceId: item.sourceId, quote: item.quote, kind: item.kind,
            during: item.during, aspect: item.aspect, region: item.region, status: item.status,
            frames: item.frames, viewport: item.sequence?.viewport, observation: "Re-verified on candidate.",
          })
        : { ...item };
    });
    const candidateCoverage: VisualCoverage = {
      sourceRev: hashOf("g2-r1-source"),
      intentDigestHex,
      items: candidateItems,
    };
    return { baselineCoverage, candidateCoverage, srcA, srcB, srcOpen, srcSatisfied };
  }

  it("replays G2 Round 1 (+9 blind win with unsampled coverage variance) as adoptable, reconciles coverage honestly without forging seen, and still strictly rejects real regressions", () => {
    const { baselineCoverage, candidateCoverage, srcA, srcB, srcOpen, srcSatisfied } = buildG2CoverageFixture();
    expect(baselineCoverage.items.filter(i => i.status === "seen")).toHaveLength(61);

    const baseline = makeCriticVerdictFixture({
      artifactDigestHex: hashOf("g2-v1-artifact"),
      overallScore: 79,
      minCriticalScore: 66,
      decision: "needs_targeted_refinement",
      unmetUserRequirements: ["Gloves and raiders need refinement."],
      unmetRequirementIds: [srcB],
      dimensionScores: [
        { dimension: "composition_spatial_depth", score: 81, rationale: "Strong harbor depth." },
        { dimension: "geometry_proportion", score: 66, rationale: "Blocky gloves and soldiers." },
        { dimension: "lighting_pbr_reflections", score: 83, rationale: "Wet harbor reflections." },
        { dimension: "atmosphere_color_cohesion", score: 88, rationale: "Cohesive rain palette." },
        { dimension: "motion_camera_craft", score: 71, rationale: "Readable weapon motion." },
        { dimension: "gameplay_readability", score: 85, rationale: "Clear HUD and targets." },
      ],
    });
    const baselineWithCov: VisualCriticVerdict = { ...baseline, coverage: baselineCoverage };

    const round1: VisualCriticVerdict = {
      ...makeCriticVerdictFixture({
        artifactDigestHex: hashOf("g2-r1-artifact"),
        overallScore: 84,
        minCriticalScore: 74,
        decision: "needs_targeted_refinement",
        unmetUserRequirements: ["Container close-up still open."],
        // `srcOpen` was already open in baseline coverage (`goal-open-clause`), not a new regression!
        unmetRequirementIds: [srcOpen],
        dimensionScores: [
          { dimension: "composition_spatial_depth", score: 84, rationale: "Improved skyline architecture." },
          { dimension: "geometry_proportion", score: 77, rationale: "Articulated gloves and cleaner silhouettes." },
          { dimension: "lighting_pbr_reflections", score: 84, rationale: "Consistent wet lighting." },
          { dimension: "atmosphere_color_cohesion", score: 88, rationale: "Cohesive rain atmosphere." },
          { dimension: "motion_camera_craft", score: 74, rationale: "Cleaner fallen poses." },
          { dimension: "gameplay_readability", score: 86, rationale: "Readable combat layout." },
        ],
      }),
      coverage: candidateCoverage,
      pairwise: {
        candidateAId: "rev-1",
        candidateBId: "round-1",
        presentedOrder: ["B", "A"],
        winner: "B",
        scoreDelta: 9,
        rationale: "Left edges ahead with more detailed gloves, sleeves, soldier silhouettes and architecture.",
      },
    };
    const passingGates = {
      gameplayHardGatePassed: true,
      performanceHardGatePassed: true,
      hardConstraintsRegressed: false,
    } as const;
    const actionEvidence: CandidateActionEvidenceSummary = {
      declaredQuotes: ["射击", "换弹动作", "移动", "命中反馈"],
      observedQuotes: ["射击", "换弹动作"],
      observedViewportsByQuote: { 射击: ["mobile"], 换弹动作: ["desktop", "mobile"] },
      reviewedQuotes: ["射击", "换弹动作"],
    };

    // 1. G2 Round 1 (+9 blind win, no real defect or action regression) MUST be adopted!
    const adopted = shouldAdoptRefinedCandidate({
      baseline: baselineWithCov,
      candidate: round1,
      hardGates: passingGates,
      candidateActionEvidence: actionEvidence,
    });
    expect(adopted.adopt, adopted.reason).toBe(true);
    expect(adopted.scoreDelta).toBe(5);

    // 2. Merged coverage preserves fresh Round 1 observations (`手臂 -> seen`), NEVER forges `seen`
    // for unsampled baseline items (`移动`, `goal-fine-0`), and carries omitted obligations honestly as `unobserved`.
    const partialCandidateCov: VisualCoverage = {
      ...candidateCoverage,
      items: candidateCoverage.items.filter(i => i.id !== "goal-fine-53"),
    };
    const merged = mergeAdoptedVisualCoverage(baselineCoverage, partialCandidateCov)!;
    expect(merged.items.find(i => i.id === "goal-vis-gloves")?.status).toBe("seen");
    expect(merged.items.find(i => i.id === "goal-act-move")).toMatchObject({ status: "unobserved", frames: [], digests: [] });
    expect(merged.items.find(i => i.id === "goal-fine-53")).toMatchObject({ status: "unobserved", frames: [], digests: [] });

    // 3. Real counterexamples MUST ALL STILL BE STRICTLY REJECTED:
    // (a) Previously seen visual requirement regresses to confirmed `defect` despite +9 blind A/B win.
    const withDefectRegression: VisualCriticVerdict = {
      ...round1,
      coverage: {
        ...candidateCoverage,
        items: candidateCoverage.items.map(i =>
          i.id === "goal-subj-weapon"
            ? makeCoverageItem({ id: i.id, sourceId: i.sourceId, quote: i.quote, kind: i.kind, status: "defect", frames: ["Frame 1"], observation: "Weapon sight detached." })
            : i,
        ),
      },
    };
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov, candidate: withDefectRegression, hardGates: passingGates, candidateActionEvidence: actionEvidence,
    })).toMatchObject({ adopt: false, reason: expect.stringMatching(/regressed to defect/i) });

    // (b) Previously seen action (`移动`) failed replay in candidate.
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov, candidate: round1, hardGates: passingGates,
      candidateActionEvidence: { ...actionEvidence, failedQuotes: ["移动"], failedViewportsByQuote: { 移动: ["mobile"] } },
    })).toMatchObject({ adopt: false, reason: expect.stringMatching(/failed replay/i) });

    // (c) Previously seen action probe (`移动`) deleted from declared probes.
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov, candidate: round1, hardGates: passingGates,
      candidateActionEvidence: { ...actionEvidence, declaredQuotes: ["射击", "换弹动作", "命中反馈"] },
    })).toMatchObject({ adopt: false, reason: expect.stringMatching(/probe removed/i) });

    // (d) Previously seen action (`移动`) WAS actually reviewed in-packet yet remained unobserved.
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov, candidate: round1, hardGates: passingGates,
      candidateActionEvidence: { ...actionEvidence, reviewedQuotes: ["射击", "换弹动作", "移动"] },
    })).toMatchObject({ adopt: false, reason: expect.stringMatching(/not observed in reviewed frames/i) });

    // (e) Previously seen action (`换弹动作`) becomes `unverifiable`.
    const withUnverifiableAction: VisualCriticVerdict = {
      ...round1,
      coverage: {
        ...candidateCoverage,
        items: candidateCoverage.items.map(i =>
          i.id === "goal-act-reload"
            ? makeCoverageItem({ id: i.id, sourceId: i.sourceId, quote: i.quote, kind: i.kind, status: "unverifiable", frames: [], observation: "Ambiguous reload." })
            : i,
        ),
      },
    };
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov, candidate: withUnverifiableAction, hardGates: passingGates, candidateActionEvidence: actionEvidence,
    })).toMatchObject({ adopt: false, reason: expect.stringMatching(/unverifiable/i) });

    // (f) Blind A/B loss, missing retained target, intentDigestHex mismatch, or brand-new unmetRequirementId on satisfied clause.
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov,
      candidate: { ...round1, pairwise: { ...round1.pairwise!, winner: "A", scoreDelta: -4 } },
      hardGates: passingGates,
      candidateActionEvidence: actionEvidence,
    }).adopt).toBe(false);
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov,
      candidate: { ...round1, coverage: partialCandidateCov },
      hardGates: passingGates,
      candidateActionEvidence: actionEvidence,
    }).adopt).toBe(false);
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov,
      candidate: { ...round1, coverage: { ...candidateCoverage, intentDigestHex: hashOf("other-intent") } },
      hardGates: passingGates,
      candidateActionEvidence: actionEvidence,
    }).adopt).toBe(false);
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov,
      candidate: { ...round1, unmetUserRequirements: ["Rain broken"], unmetRequirementIds: [srcSatisfied] },
      hardGates: passingGates,
      candidateActionEvidence: actionEvidence,
    })).toMatchObject({ adopt: false, reason: expect.stringMatching(/new or unverified unmet requirement ID/i) });
    // (g) Total action observability collapse (0 seen actions remaining).
    const allActionsUnobserved: VisualCriticVerdict = {
      ...round1,
      coverage: {
        ...candidateCoverage,
        items: candidateCoverage.items.map(i =>
          i.kind === "action"
            ? makeCoverageItem({ id: i.id, sourceId: i.sourceId, quote: i.quote, kind: i.kind, status: "unobserved", frames: [] })
            : i,
        ),
      },
    };
    expect(shouldAdoptRefinedCandidate({
      baseline: baselineWithCov, candidate: allActionsUnobserved, hardGates: passingGates,
    }).adopt).toBe(false);
    expect(srcA).toBeTruthy();
  });

  it.each([false, true])("delivers edit skills and promotes only the next author after a pairing mismatch (pause with draft: %s)", async pauseWithDraft => {
    const mismatchRound = pauseWithDraft ? 2 : 1;
    const lastRound = mismatchRound + 1;
    let pausedSource: string | undefined;
    const projectDir = await mkdtemp(path.join(os.tmpdir(), "pm-g2-e2e-pair-skip-"));
    tempDirs.push(projectDir);
    const pngBase = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(110) });
    const pngR1 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(150) });
    const pngR2 = encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(16).fill(210) });

    let playtestCalls = 0;
    let roundAuthorCalls = 0;
    const playtest: PlaytestExecutor = {
      suiteVersion: PLAYTEST_SUITE_VERSION,
      async run(req) {
        playtestCalls += 1;
        const framesDir = path.join(req.evidenceOutputDir, "frames");
        await mkdir(framesDir, { recursive: true });
        const img = playtestCalls === 1 ? pngBase : playtestCalls === 2 ? pngR1 : pngR2;
        const sha = sha256Hex(img);
        const contactSheetPaths: string[] = [];
        const framePathByVp = new Map<string, string>();
        for (const vp of req.profile.viewports) {
          const abs = path.join(framesDir, `01-${vp.id}-contact.png`);
          await writeFile(abs, img);
          const rel = path.relative(req.evidenceBaseDir ?? req.evidenceOutputDir, abs).split(path.sep).join("/");
          contactSheetPaths.push(rel);
          framePathByVp.set(vp.id, rel);
        }
        const relPath = framePathByVp.get("desktop") ?? contactSheetPaths[0]!;
        const tick = playtestCalls === 1 ? 53 : playtestCalls === mismatchRound + 1 ? 700 : 75;
        const manifest = {
          schemaVersion: 2 as const,
          artifactDigestHex: req.artifact.artifactDigestHex,
          seed: req.seed,
          backend: "webgl2" as const,
          viewport: { id: "desktop" as const, width: 1280, height: 720, dpr: 1 },
          exposure: 1,
          qualityTier: "high-desktop",
          inputTraceDigest: sha256Hex(`trace-${playtestCalls}`),
          frames: [{
            id: "desktop-1280-720-webgl2-0-desktop-clean-action",
            kind: "clean_frame" as const,
            tick,
            timestampMs: tick * 16,
            relPath,
            sha256Hex: sha,
            cameraLabel: "gameplay-action",
          }],
          createdAt: "2026-12-20T00:00:00.000Z",
        };
        const experienceProbe = req.profile.experienceProbe ?? {
          action: "Fire",
          expected: "Weapon fires",
          metric: { name: "kills", equals: 1 },
          desktop: [{ type: "key" as const, code: "Space", holdMs: 790 }],
          mobile: [{ type: "tap" as const, at: { x: 0.5, y: 0.5 }, holdMs: 240 }],
        };
        const requiredIds = Array.from(new Set([
          ...req.profile.mandatoryAssertions,
          "representative_action_replayed",
        ]));
        const evidence: PlaytestEvidence = {
          evidenceId: `ev-g2-pair-${playtestCalls}`,
          artifactDigestHex: req.artifact.artifactDigestHex,
          seed: req.seed,
          startSceneId: req.startSceneId,
          gameplayMode: req.profile.gameplayMode ?? "generic-interactive",
          testSuiteVersion: PLAYTEST_SUITE_VERSION,
          promotable: true,
          smokePromotionAuthorized: false,
          verificationLevel: "gameplay_verified",
          verificationTrack: "full_gate",
          playabilityStatus: "verified",
          visualGateMode: "visual-review-v2",
          visualDeliveryStatus: "pending_visual_review",
          hookDetected: true,
          experienceProbe,
          visualReviewEvidence: manifest,
          environments: req.profile.viewports.map(vp => ({
            viewportId: vp.id,
            viewportWidth: vp.width,
            viewportHeight: vp.height,
            browserName: "chromium",
            browserVersion: "156",
            webgl2Available: true,
            renderMode: "hardware",
            gpuBackend: "metal",
            gameplayCanvasBackend: "webgl2",
            frameTiming: {
              source: "webgl-default-draw",
              firstSceneFrameMs: 250,
              frameCount: 180,
              steadyIntervals: 170,
              steadyP50Ms: 16.7,
              steadyP95Ms: 16.8,
              steadyP99Ms: 17.0,
              over50ms: 0,
            },
            actionFrameCadence: {
              mode: "representative-action-raf",
              intervals: 600,
              measuredMs: 10000,
              medianFrameIntervalMs: 16.7,
              p95FrameIntervalMs: 17,
              over33ms: 0,
              over50ms: 0,
            },
          })),
          assertions: req.profile.viewports.flatMap(vp =>
            requiredIds.map(id => ({
              id,
              viewportId: vp.id,
              name: id,
              mandatory: true,
              passed: true,
              ...(framePathByVp.get(vp.id) ? { screenshotPath: framePathByVp.get(vp.id) } : {}),
            })),
          ),
          contactSheetPaths,
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          durationMs: 120,
          createdAt: "2026-12-20T00:00:00.000Z",
        };
        return evidence;
      },
    };

    let reviewCalls = 0;
    const criticAdapter: VisualCriticModelAdapter = {
      modelId: "g2-replay-critic",
      async evaluateBlindFrames(packet) {
        reviewCalls += 1;
        expect(packet.systemPrompt + packet.userPrompt).not.toContain("Project Craft Skills");
        const reqs = briefRequirements(packet.originalPrompt);
        const observations = reqs.map((req, idx) => ({
          sourceId: req.id,
          quote: req.text,
          kind: "visual" as const,
          status: reviewCalls === 1 && idx === 0 ? ("defect" as const) : ("seen" as const),
          frames: ["Frame 1"],
          observation: reviewCalls === 1 && idx === 0 ? "Needs stronger detail." : "Crisp rendered detail.",
        }));
        const isBaseline = reviewCalls === 1;
        const isDraft = pauseWithDraft && reviewCalls === 2;
        return {
          overallScore: isBaseline ? 76 : isDraft ? 82 : 88,
          minCriticalScore: isBaseline ? 66 : 84,
          dimensionScores: [
            { dimension: "composition_spatial_depth", score: isBaseline ? 78 : 88, rationale: "Depth." },
            { dimension: "geometry_proportion", score: isBaseline ? 66 : 85, rationale: "Geometry." },
            { dimension: "lighting_pbr_reflections", score: isBaseline ? 80 : 88, rationale: "Lighting." },
            { dimension: "atmosphere_color_cohesion", score: isBaseline ? 82 : 89, rationale: "Atmosphere." },
            { dimension: "motion_camera_craft", score: isBaseline ? 74 : 86, rationale: "Motion." },
            { dimension: "gameplay_readability", score: isBaseline ? 80 : 90, rationale: "Readability." },
          ],
          defects: isBaseline || isDraft ? [{
            defectId: "def-1",
            severity: "major",
            dimension: "geometry_proportion",
            frameIds: ["Frame 1"],
            regionHint: "Hero silhouette",
            observedProblem: "Coarse geometry",
            targetSlotOrModule: "src/main.ts",
            reproducibleCheck: "Inspect Frame 1",
          }] : [],
          unmetUserRequirements: isBaseline ? ["Geometry detail"] : [],
          unmetRequirementIds: isBaseline ? [reqs[0]!.id] : [],
          observations,
          confidence: 0.92,
          decision: isBaseline || isDraft ? "needs_targeted_refinement" : "visual_passed",
        };
      },
      async compareBlindPairwise(packet) {
        const leftIsB = packet.presentedOrder[0] === "B";
        return {
          winner: leftIsB ? "left" : "right",
          scoreDelta: leftIsB ? -9 : 9,
          rationale: "Refined candidate clearly improves geometry and detail.",
        };
      },
    };

    const makeSession = (): CodingSession => ({
      adapterKind: "mock",
      async run(input) {
        const mainPath = path.join(input.workspaceDir, "src/main.ts");
        const src = await readFile(mainPath, "utf8");
        if (input.stageRouting?.stage === "targeted-refinement") {
          if (pauseWithDraft && roundAuthorCalls === 2) {
            if (!pausedSource) {
              pausedSource = input.baseSourceRev;
              await host.pauseCreationJob({ projectId: input.command.projectId, jobId: input.stageRouting.jobId });
              throw new Error("Paused before dispatch");
            }
            expect(input.baseSourceRev).toBe(pausedSource);
          }
          roundAuthorCalls += 1;
          expect(input.stageRouting.isolatedRefinement).toBe(true);
          expect(input.command.kind).toBe("edit");
          expect(input.baseRevision).toBe(1);
          expect(src.includes("__PM_G2_ROUND = 1")).toBe(pauseWithDraft && roundAuthorCalls > 1);
          expect(src).not.toContain("__PM_G2_ROUND = " + mismatchRound);
          expect(input.systemPrompt).toContain("Project Craft Skills");
          expect(input.systemPrompt).toContain("syncSkinnedMeshWorld");
          expect(input.systemPrompt).toContain("three-3d-creator/references/live-growth-workflow.md");
          expect(input.systemPrompt).not.toContain("Use one Three core. For native WebGPU");
          const skill = input.skills?.find(s => s.slug === "three-3d-creator");
          expect(skill?.description).toContain("articulated motion and contact");
          expect(skill?.body).toContain("syncSkinnedMeshWorld");
          expect(skill?.references?.find(r => r.slug === "live-growth-workflow")?.body).toContain("THREE.SkinnedMesh");
          for (const slug of ["live-growth-workflow", "three-runtime-api"]) {
            expect(skill?.references?.find(r => r.slug === slug)?.body).toContain("syncSkinnedMeshWorld");
          }
          await writeFile(mainPath, `${src}\n;(globalThis as Record<string, unknown>).__PM_G2_ROUND = ${roundAuthorCalls};\n`);
        } else {
          await writeFile(mainPath, `${src}\n;(globalThis as Record<string, unknown>).__PM_G2_V1 = true;\n`, "utf8");
          await writeFile(
            path.join(input.workspaceDir, "design-constraints.json"),
            JSON.stringify({
              schemaVersion: 1,
              gameTitle: "G2 Pair Skip E2E",
              engineId: "three-3d",
              creatorRequest: "prompt" in input.command ? input.command.prompt : "Harbor mission",
              coreFantasy: "Rainy night harbor mission",
              coreLoop: "Advance, aim, fire, reload, extract",
              keyChoices: ["Cover and positioning"],
              lockedRules: [],
              visualDirection: {
                palette: ["#0d1624", "#e68a3e"],
                camera: "First-person",
                readabilityHierarchy: ["Weapon and gloves", "Enemies", "Harbor landmarks"],
                uiSafeZones: "Minimal top HUD",
                referenceAssetHashes: [],
              },
              audioDirection: { mood: "Rainy tactical", eventCues: ["fire"] },
              experienceProbe: {
                action: "Fire",
                expected: "Weapon fires",
                metric: { name: "kills", equals: 1 },
                desktop: [{ type: "key", code: "Space", holdMs: 790 }],
                mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 }, holdMs: 240 }],
              },
              updatedAt: "2026-12-20T00:00:00.000Z",
            }, null, 2),
            "utf8",
          );
        }
        return {
          attemptId: input.attemptId,
          provider: "mock",
          modelId: "mock-author",
          finalText: "Created initial harbor scene.",
          summary: "Created initial harbor scene.",
          touchedFiles: ["src/main.ts"],
          inputTokens: 100,
          outputTokens: 50,
          costUsd: 0,
          settled: true,
          cancelled: false,
          disposition: "settled" as const,
          snapshot: {
            formatVersion: 1,
            adapterKind: "mock",
            provider: "mock",
            modelId: "mock-author",
            headerJson: "{}",
            entriesJson: "[]",
            activeLeafId: null,
            savedAt: "2026-12-20T00:00:00.000Z",
          },
        };
      },
      async cancel() {},
      async awaitSettled() {},
      async exportSnapshot() {
        return {
          formatVersion: 1,
          adapterKind: "mock",
          provider: "mock",
          modelId: "mock-author",
          headerJson: "{}",
          entriesJson: "[]",
          activeLeafId: null,
          savedAt: "2026-12-20T00:00:00.000Z",
        };
      },
      async restore() {},
    });

    const host = new StudioHost({
      playtest,
      maxVisualRefinementRounds: 3,
      visualCriticAdapter: criticAdapter,
      codingSessionFactory: () => makeSession(),
      blenderExecutor: null,
    });
    try {
      const opened = await host.createProject({
        targetDir: projectDir,
        name: "G2 Pair Skip E2E",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      const res = await host.submitAgentTurn({
        projectId: opened.project.projectId,
        projectSessionId: opened.projectSessionId,
        prompt: "Build a detailed rainy night harbor mission with articulated gloves.",
        expectedRevision: 0,
        expectedCasVersion: opened.pointers.casVersion,
      });
      expect(res.committed, res.errorMessage).toBe(true);
      await host.awaitCreationReview();

      if (pauseWithDraft) {
        const paused = (await loadCreationJobReceipt(projectDir))!;
        expect(paused.paused, JSON.stringify(paused.refinementFailures)).toBe(true);
        expect(paused.refinementDraft?.sourceRev).toBe(pausedSource);
        expect(paused.refinementRoundsCompleted).toBe(2);
        expect((await host.resumeCreationJob({ projectId: opened.project.projectId, jobId: paused.jobId })).ok).toBe(true);
        await host.awaitCreationReview();
      }
      expect(roundAuthorCalls, JSON.stringify((await loadCreationJobReceipt(projectDir))?.refinementFailures)).toBe(lastRound);
      const state = await host.getProjectState();
      expect(state.pointers.previewRev).toBe(2);
      const receipt = (await loadCreationJobReceipt(projectDir))!;
      expect(receipt.stage).toBe("deliverable");
      expect(receipt.deliverableRevision).toBe(2);
      expect(receipt.refinementRoundsCompleted).toBe(lastRound);
      expect(receipt.refinementFailures?.filter(f => f.outcome === "evidence_invalid"))
        .toMatchObject([{ outcome: "evidence_invalid", baselineRevision: 1 }]);
      expect(receipt.refinementFailures?.[0]?.comparison).toBeUndefined();
      expect(receipt.stageReceipts?.find(s => s.stage === "targeted-refinement")).toMatchObject({
        status: "completed", outcome: "visual_passed",
      });
      const main = await readFile(path.join(projectDir, "src/main.ts"), "utf8");
      expect(main).toContain("__PM_G2_ROUND = " + lastRound);
      expect(main).not.toContain("__PM_G2_ROUND = " + mismatchRound);
      await host.closeProject();
      await host.openProject({ projectDir, autoBootstrapV1: false });
      await host.awaitCreationReview();
      expect(roundAuthorCalls).toBe(lastRound);
      expect(reviewCalls).toBe(lastRound + 1);
      expect((await host.getProjectState()).pointers.previewRev).toBe(2);
    } finally {
      await host.closeProject().catch(() => {});
    }
  }, 60_000);
});
