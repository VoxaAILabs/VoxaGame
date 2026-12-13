import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  BoundThreeLookSpecSchema,
  DesignConstraintsSchema,
  PLAYTEST_SUITE_VERSION,
  deriveVisualDeliveryState,
  isCreationJobDeliverable,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { LocalLedger, formatDesignConstraintsPromptBlock } from "@pressmake/core";
import { initStudioProject, resolveBlank3dProjectPolicyBinding } from "../project-lifecycle.js";
import { planFastFirstPlayable } from "./fast-first-playable-director.js";
import {
  CreationJobManager,
  advanceCreationJobRefinementRound,
  createCreationJobReceipt,
  describeCreationJobStatus,
  detectHardRequirementGaps,
  enterCreationJobVisualReview,
  loadCreationJobReceipt,
  markCreationJobPlayableDraft,
  recordCreationJobVisualReviewOutcome,
  stopCreationJobWithGaps,
} from "./creation-job.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
});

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
    expect(plan.firstPlayablePromptBlock).toContain("Optional Visual Reference (Adjustable; not a hard lock)");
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
});
