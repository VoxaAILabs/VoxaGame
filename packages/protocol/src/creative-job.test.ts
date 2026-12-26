import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  CreationJobReceiptSchema,
  CreationStageIdSchema,
  VisualReviewDefectSchema,
  VisualReviewEvidenceManifestSchema,
  VisualReviewStatusSchema,
  defaultDeepCreationBudget,
  deriveVisualDeliveryState,
  isCreationJobDeliverable,
  reviewManifestForEvidence,
} from "./index.js";

const DIGEST = "a".repeat(64);
const PROMPT_HASH = "b".repeat(64);
const FRAME_HASH_1 = "1".repeat(64);
const FRAME_HASH_2 = "2".repeat(64);
const TRACE_HASH = "c".repeat(64);

describe("creative-job protocol contracts", () => {
  it("keeps creative-job.ts browser-safe with zero node:* imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "creative-job.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("enumerates all creation stages and visual review statuses", () => {
    expect(CreationStageIdSchema.options).toEqual([
      "workspace_ready",
      "playable_draft",
      "visual_review",
      "refining",
      "deliverable",
      "stopped_with_gaps",
    ]);
    expect(VisualReviewStatusSchema.options).toEqual([
      "not_captured",
      "pending_visual_review",
      "visual_passed",
      "visual_needs_refinement",
      "legacy_proxy_only",
    ]);
  });

  it("validates VisualReviewDefectSchema and VisualReviewEvidenceManifestSchema strictly", () => {
    const defect = VisualReviewDefectSchema.parse({
      severity: "critical",
      category: "lighting_pbr_reflection",
      frameRef: "desktop-clean-t46",
      regionHint: "lower-right wet asphalt puddle beneath cyan billboard",
      reproducibleCheck: "Drive through neon boulevard at tick 46 and toggle wet road reflection pass",
      requirementGap: "Creator brief explicitly requested real-time wet road reflections",
      confidence: 0.94,
    });
    expect(defect.category).toBe("lighting_pbr_reflection");

    const manifest = VisualReviewEvidenceManifestSchema.parse({
      schemaVersion: 2,
      artifactDigestHex: DIGEST,
      seed: 42,
      backend: "webgpu",
      viewport: { id: "desktop", width: 1280, height: 720, dpr: 2 },
      exposure: 1.15,
      qualityTier: "high-desktop",
      frames: [
        {
          id: "desktop-clean-t46",
          kind: "clean_frame",
          tick: 46,
          timestampMs: 766,
          relPath: "evidence/frames/desktop-clean-t46.png",
          sha256Hex: FRAME_HASH_1,
          cameraLabel: "chase-rear",
          weatherLabel: "cyberpunk-rain",
        },
        {
          id: "desktop-hud-t46",
          kind: "hud_frame",
          tick: 46,
          timestampMs: 766,
          relPath: "evidence/frames/desktop-hud-t46.png",
          sha256Hex: FRAME_HASH_2,
        },
      ],
      shortClipRef: "evidence/clips/drift-rain-01.webm",
      inputTraceDigest: TRACE_HASH,
    });
    expect(manifest.frames).toHaveLength(2);
    expect(manifest.backend).toBe("webgpu");

    const landscape = { ...manifest, viewport: { id: "mobile-landscape" as const, width: 844, height: 390 },
      frames: manifest.frames.map(f => ({ ...f, relPath: f.relPath.replace("desktop", "phone") })) };
    const captures = [manifest, landscape];
    const environments = captures.map(({ viewport }) => ({
      browserName: "browser", browserVersion: "1", gpuBackend: "webgpu", renderMode: "hardware" as const,
      webgl2Available: true, viewportId: viewport.id, viewportWidth: viewport.width, viewportHeight: viewport.height,
    }));
    const proof = { artifactDigestHex: DIGEST, seed: 42, visualReviewManifests: captures, environments };
    const single = { artifactDigestHex: DIGEST, seed: 42, visualReviewEvidence: manifest, environments };
    expect(reviewManifestForEvidence(single)).toEqual(manifest);
    for (const changed of [{ seed: 43 }, { artifactDigestHex: "b".repeat(64) }]) {
      expect(reviewManifestForEvidence({ ...single, ...changed })).toBeUndefined();
      expect(reviewManifestForEvidence({ ...proof, visualReviewEvidence: { ...manifest, ...changed } })).toBeUndefined();
    }
    expect(reviewManifestForEvidence(proof, true)?.frames[1]?.id).toMatch(/^mobile-landscape-844-390-/);
    environments.push({ ...environments[1]!, viewportId: "mobile", viewportWidth: 390, viewportHeight: 844 });
    expect(reviewManifestForEvidence(proof, true)).toBeUndefined();

    // Reject duplicate frame IDs and unsafe relative paths
    expect(
      VisualReviewEvidenceManifestSchema.safeParse({
        ...manifest,
        frames: [
          manifest.frames[0]!,
          { ...manifest.frames[1]!, id: "desktop-clean-t46" },
        ],
      }).success,
    ).toBe(false);
    expect(
      VisualReviewEvidenceManifestSchema.safeParse({
        ...manifest,
        frames: [{ ...manifest.frames[0]!, relPath: "../outside.png" }],
      }).success,
    ).toBe(false);
  });

  it("separates playable_draft preview from formal visual deliverable in CreationJobReceiptSchema", () => {
    const longOriginalPrompt =
      "Photorealistic AAA open-world cyberpunk racing game with dynamic weather, wet reflections, and 120Hz physics. ".repeat(
        60,
      );
    const playableDraft = CreationJobReceiptSchema.parse({
      jobId: "job-wave1a-1",
      projectId: "proj-racing-1",
      promptSha256: PROMPT_HASH,
      originalPrompt: longOriginalPrompt,
      hardConstraints: ["Real-time wet road reflections", "Dynamic daylight-to-rain-night weather"],
      stage: "playable_draft",
      playabilityVerified: true,
      visualReviewStatus: "pending_visual_review",
      activeDraftRevision: 1,
      refinementRound: 0,
      maxRefinementRounds: 3,
      unmetRequirements: ["WebGPU backend pending"],
      openDefects: [],
      updatedAt: "2026-12-13T12:00:00.000Z",
    });

    // Zero truncation on originalPrompt
    expect(playableDraft.originalPrompt).toBe(longOriginalPrompt);
    expect(isCreationJobDeliverable(playableDraft)).toBe(false);
    expect(deriveVisualDeliveryState(playableDraft)).toBe("visual_review_pending");

    // Legacy proxy score CANNOT be marked stage="deliverable"
    expect(
      CreationJobReceiptSchema.safeParse({
        ...playableDraft,
        stage: "deliverable",
        visualReviewStatus: "legacy_proxy_only",
        unmetRequirements: [],
      }).success,
    ).toBe(false);

    // Unmet requirements or critical defects block stage="deliverable"
    expect(
      CreationJobReceiptSchema.safeParse({
        ...playableDraft,
        stage: "deliverable",
        visualReviewStatus: "visual_passed",
        unmetRequirements: ["Missing dynamic rain"],
      }).success,
    ).toBe(false);
    expect(
      CreationJobReceiptSchema.safeParse({
        ...playableDraft,
        stage: "deliverable",
        visualReviewStatus: "visual_passed",
        unmetRequirements: [],
        openDefects: [
          {
            severity: "critical",
            category: "lighting_pbr_reflection",
            frameRef: "desktop-clean-t46",
            regionHint: "road puddles",
            reproducibleCheck: "check reflections",
            confidence: 0.9,
          },
        ],
      }).success,
    ).toBe(false);

    // Passing both playability and visual_passed with zero unmet requirements & critical defects succeeds
    const deliverable = CreationJobReceiptSchema.parse({
      ...playableDraft,
      stage: "deliverable",
      playabilityVerified: true,
      visualReviewStatus: "visual_passed",
      deliverableRevision: 3,
      refinementRound: 2,
      unmetRequirements: [],
      openDefects: [],
    });
    expect(isCreationJobDeliverable(deliverable)).toBe(true);
    expect(deriveVisualDeliveryState(deliverable)).toBe("visual_deliverable");

    // refinementRound cannot exceed maxRefinementRounds
    expect(
      CreationJobReceiptSchema.safeParse({
        ...playableDraft,
        refinementRound: 4,
        maxRefinementRounds: 3,
      }).success,
    ).toBe(false);

    // Wave 2 optional fields parse cleanly while remaining backward-compatible when omitted
    const withWave2 = CreationJobReceiptSchema.parse({
      ...playableDraft,
      refinementRoundsCompleted: 1,
      latestCriticVerdictHash: DIGEST,
      targetedRefinementPlan: {
        roundIndex: 1,
        maxRounds: 3,
        selectedDefectIds: ["def-wet-puddle-01"],
        fixPromptDirectives: ["Add planar reflection pass on rain road"],
        baselineArtifactDigestHex: DIGEST,
        baselineOverallScore: 71,
      },
      environmentOrderReceipts: ["ord-street-01", "ord-road-02"],
    });
    expect(withWave2.refinementRoundsCompleted).toBe(1);
    expect(withWave2.targetedRefinementPlan?.selectedDefectIds).toEqual(["def-wet-puddle-01"]);
    expect(withWave2.environmentOrderReceipts).toEqual(["ord-street-01", "ord-road-02"]);

    // Wave 3 optional fields parse cleanly while remaining backward-compatible when omitted
    const withWave3 = CreationJobReceiptSchema.parse({
      ...withWave2,
      depthMode: "deep-aaa",
      budget: defaultDeepCreationBudget("deep-aaa"),
      stageReceipts: [
        {
          stage: "bootstrap-playable",
          status: "completed",
          assignedProviderId: "anthropic",
          assignedModelId: "claude-sonnet-4-5",
          actualProviderId: "anthropic",
          actualModelId: "claude-sonnet-4-5",
          wallTimeMs: 32_000,
          estimatedCostUsd: 0.12,
          updatedAtIso: "2026-12-14T00:05:00.000Z",
        },
        {
          stage: "asset-production",
          status: "running",
          assignedProviderId: "anthropic",
          assignedModelId: "claude-sonnet-4-5",
          wallTimeMs: 12_000,
          updatedAtIso: "2026-12-14T00:06:00.000Z",
        },
      ],
      shadowScores: [
        {
          stage: "visual-critic",
          primaryProviderId: "google",
          primaryModelId: "gemini-2.5-pro",
          shadowProviderId: "openai",
          shadowModelId: "gpt-5",
          scoreDelta: 1.5,
          wallTimeDeltaMs: -420,
          costDeltaUsd: -0.01,
          recordedAtIso: "2026-12-14T00:07:00.000Z",
        },
      ],
      blenderJobReceipts: ["bjob-car-01", "bjob-facade-02"],
      paused: false,
      totalEstimatedCostUsd: 0.34,
    });
    expect(withWave3.depthMode).toBe("deep-aaa");
    expect(withWave3.budget?.allowPauseResume).toBe(true);
    expect(withWave3.blenderJobReceipts).toEqual(["bjob-car-01", "bjob-facade-02"]);
    expect(withWave3.totalEstimatedCostUsd).toBe(0.34);

    // Reject dishonest auto-checked completed stage receipts inside CreationJobReceiptSchema
    expect(
      CreationJobReceiptSchema.safeParse({
        ...withWave3,
        stageReceipts: [
          {
            stage: "visual-critic",
            status: "completed",
            assignedProviderId: "google",
            assignedModelId: "gemini-2.5-pro",
            wallTimeMs: 0,
            updatedAtIso: "2026-12-14T00:08:00.000Z",
          },
        ],
      }).success,
    ).toBe(false);
  });
});
