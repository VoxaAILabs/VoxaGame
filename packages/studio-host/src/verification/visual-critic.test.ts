import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import { appendExperienceImages } from "../host/turn-helpers/experience-review.js";
import { ReviewUnavailable, type VisualReviewEvidenceManifest } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import {
  VISUAL_CRITIC_DIMENSIONS,
  buildBlindVisualCriticPacket,
  compareCandidatesBlindAB,
  computeVisualReviewEvidenceManifestHash,
  createGeminiVisualCriticAdapter,
  createOpenAiCompatibleVisualCriticAdapter,
  evaluateBlindVisualCritic,
  resolveVisualCriticAdapterFromEnv,
  type BlindPairwiseComparisonPacket,
  type BlindVisualCriticPacket,
  type VisualCriticModelAdapter,
} from "./visual-critic.js";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
  }
});

function makePng(r: number, g: number, b: number): Buffer {
  return encodePngRgba({
    width: 2,
    height: 2,
    rgba: new Uint8Array([
      r, g, b, 255,
      (r + 20) & 255, g, b, 255,
      r, (g + 20) & 255, b, 255,
      r, g, (b + 20) & 255, 255,
    ]),
  });
}

async function createVerifiedManifestFixture(opts?: {
  artifactDigestHex?: string;
  colorOffset?: number;
  secretRelPaths?: readonly [string, string, string];
}): Promise<{
  baseDir: string;
  manifest: VisualReviewEvidenceManifest;
  frameAbsPaths: string[];
}> {
  const baseDir = await mkdtemp(path.join(os.tmpdir(), "pm-visual-critic-test-"));
  tempDirs.push(baseDir);
  const offset = opts?.colorOffset ?? 0;
  const relPaths = opts?.secretRelPaths ?? [
    "evidence/frames/voxa_kart_100k_clean_proxy99.png",
    "evidence/frames/voxa_kart_100k_hud_score100.png",
    "evidence/frames/voxa_kart_100k_burst_author42.png",
  ];

  const kinds = ["clean_frame", "hud_frame", "burst_frame"] as const;
  const frameAbsPaths: string[] = [];
  const frames: VisualReviewEvidenceManifest["frames"] = [];

  for (let i = 0; i < relPaths.length; i += 1) {
    const relPath = relPaths[i]!;
    const absPath = path.join(baseDir, relPath);
    await mkdir(path.dirname(absPath), { recursive: true });
    const bytes = makePng(40 + i * 30 + offset, 90 + i * 20, 180 - i * 25);
    await writeFile(absPath, bytes);
    frameAbsPaths.push(absPath);
    frames.push({
      id: `internal_proj_frame_secret_${i + 1}`,
      kind: kinds[i]!,
      tick: (i + 1) * 15,
      timestampMs: (i + 1) * 250,
      relPath,
      sha256Hex: sha256Hex(bytes),
      cameraLabel: "internal_chase_cam_v7",
      weatherLabel: "rain_night_secret_profile",
    });
  }

  const manifest: VisualReviewEvidenceManifest = {
    schemaVersion: 2,
    artifactDigestHex: opts?.artifactDigestHex ?? "a".repeat(64),
    seed: 42,
    backend: "webgl2",
    viewport: { id: "desktop", width: 1280, height: 720, dpr: 2 },
    exposure: 1.0,
    qualityTier: "high-desktop",
    frames,
    createdAt: "2026-12-14T00:00:00.000Z",
  };

  return { baseDir, manifest, frameAbsPaths };
}

function makeAllDimensionScores(baseScore: number, override?: Partial<Record<string, number>>) {
  return VISUAL_CRITIC_DIMENSIONS.map((dimension) => ({
    dimension,
    score: override?.[dimension] ?? baseScore,
    rationale: `Observed visual quality for ${dimension}.`,
  }));
}

describe("Host Multimodal Blind Visual Critic (Wave 2D)", () => {
  it("builds a zero-leak blind packet stripping filenames, paths, internal IDs, and embedding anti-injection & rubric anchors", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const built = await buildBlindVisualCriticPacket({
      manifest,
      evidenceBaseDir: baseDir,
      originalPrompt: "Build a rain-soaked Tokyo night drift racer with authentic wet asphalt reflections.",
      hardConstraints: ["Perspective-matched wet road reflections", "Dynamic rain atmosphere"],
    });

    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const { packet } = built;
    expect(packet.blindIsolationVerified).toBe(true);
    expect(packet.evidenceManifestHash).toBe(computeVisualReviewEvidenceManifestHash(manifest));
    expect(packet.frames.map((f) => f.slotLabel)).toEqual(["Frame 1", "Frame 2", "Frame 3"]);
    expect(packet.frames.map((f) => f.role)).toEqual(["clean_gameplay", "hud_overlay", "action_burst"]);

    // Verify ZERO leakage of file paths, asset filenames, internal frame IDs, or base directory
    const serialized = JSON.stringify({
      systemPrompt: packet.systemPrompt,
      userPrompt: packet.userPrompt,
      frames: packet.frames.map((f) => ({ slotLabel: f.slotLabel, role: f.role, mimeType: f.mimeType })),
    });
    expect(serialized).not.toContain("voxa_kart_100k");
    expect(serialized).not.toContain("proxy99");
    expect(serialized).not.toContain("score100");
    expect(serialized).not.toContain("author42");
    expect(serialized).not.toContain("internal_proj_frame_secret");
    expect(serialized).not.toContain("internal_chase_cam_v7");
    expect(serialized).not.toContain("rain_night_secret_profile");
    expect(serialized).not.toContain(baseDir);
    expect(serialized).not.toContain(".png");

    // Verify 6 dimensions, anti-injection rule, high-risk rejection anchors, and aesthetic whitelist anchors
    for (const dim of VISUAL_CRITIC_DIMENSIONS) {
      expect(packet.systemPrompt).toContain(dim);
    }
    expect(packet.systemPrompt).toMatch(/untrusted game visual content/i);
    expect(packet.systemPrompt).toMatch(/8-sided cylinder/i);
    expect(packet.systemPrompt).toMatch(/striped tiled box buildings/i);
    expect(packet.systemPrompt).toMatch(/fake puddles/i);
    expect(packet.systemPrompt).toMatch(/low-saturation realistic/i);
    expect(packet.systemPrompt).toMatch(/minimalist voxel/i);
  });

  it("fails closed with pending_visual_review and blindIsolationVerified=false when any frame is missing or SHA-256 mismatches", async () => {
    // Case 1: Missing frame on disk
    const missingFixture = await createVerifiedManifestFixture();
    await rm(missingFixture.frameAbsPaths[1]!);

    let adapterCalled = false;
    const adapter: VisualCriticModelAdapter = {
      modelId: "mock-critic-v1",
      async evaluateBlindFrames() {
        adapterCalled = true;
        return {};
      },
    };

    const missingResult = await evaluateBlindVisualCritic({
      manifest: missingFixture.manifest,
      evidenceBaseDir: missingFixture.baseDir,
      originalPrompt: "Neon street racer",
      adapter,
    });
    expect(adapterCalled).toBe(false);
    expect(missingResult.gatePassed).toBe(false);
    expect(missingResult.verdict.decision).toBe("pending_visual_review");
    expect(missingResult.verdict.blindIsolationVerified).toBe(false);
    expect(missingResult.unavailableReason).toMatch(/missing or unreadable/i);

    // Case 2: Tampered bytes (SHA-256 mismatch)
    const tamperedFixture = await createVerifiedManifestFixture();
    await writeFile(tamperedFixture.frameAbsPaths[0]!, makePng(255, 0, 255));

    const tamperedResult = await evaluateBlindVisualCritic({
      manifest: tamperedFixture.manifest,
      evidenceBaseDir: tamperedFixture.baseDir,
      originalPrompt: "Neon street racer",
      adapter,
    });
    expect(adapterCalled).toBe(false);
    expect(tamperedResult.gatePassed).toBe(false);
    expect(tamperedResult.verdict.decision).toBe("pending_visual_review");
    expect(tamperedResult.verdict.blindIsolationVerified).toBe(false);
    expect(tamperedResult.unavailableReason).toMatch(/SHA-256 mismatch/i);
  });

  const actionable = { defectId: "overlap", severity: "major", dimension: "gameplay_readability",
    frameIds: ["Frame 1"], observedProblem: "Target is obscured", targetSlotOrModule: "HUD",
    regionHint: "center", reproducibleCheck: "Start and check target visibility" };

  it("identifies the exact clean action slots and rejects non-action or placeholder lighting claims", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    manifest.frames[0]!.cameraLabel = "gameplay-action";
    manifest.frames[1]!.sha256Hex = manifest.frames[0]!.sha256Hex;
    await writeFile(path.join(baseDir, manifest.frames[1]!.relPath), makePng(40, 90, 180));
    let received: BlindVisualCriticPacket | undefined;
    const result = await evaluateBlindVisualCritic({ manifest, evidenceBaseDir: baseDir, originalPrompt: "Realistic 3D lighting",
      adapter: { modelId: "critic", async evaluateBlindFrames(packet) {
        received = packet;
        const observation = { shading: "Rim falloff", contact: "Floor shadow", surface: "Glazed highlights" };
        return { decision: "visual_passed", confidence: 0.93, overallScore: 95, minCriticalScore: 95,
          lightingObservations: [{ ...observation, frame: "Frame 2" }, { ...observation, frame: "Frame 1", contact: " N/A " }],
          dimensionScores: makeAllDimensionScores(95), defects: [], unmetUserRequirements: [] };
      } } });
    expect(result.verdict.lightingObservations ?? []).toEqual([]);
    expect(received?.userPrompt).toContain("Clean action frames for lightingObservations: Frame 1.");
    expect(received?.systemPrompt).toContain('"lightingObservations": [');
  });

  it("retains the complete original packet when optional replay images exceed the IPC byte budget", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const sample = { viewport: "desktop", role: "during", atMs: 20, uncertaintyMs: 2 };
    const small = makePng(123, 90, 45);
    let received: BlindVisualCriticPacket | undefined;
    await evaluateBlindVisualCritic({ manifest, evidenceBaseDir: baseDir, originalPrompt: "Make a puzzle.",
      experience: { artifactDigestHex: manifest.artifactDigestHex, issues: [], views: [], frames: [
        { ...sample, bytes: Buffer.alloc(32 * 1024 * 1024) },
        { ...sample, atMs: 50, bytes: small },
      ] },
      adapter: { modelId: "critic", async evaluateBlindFrames(packet) {
        received = packet;
        return { decision: "visual_passed", confidence: 0.93, overallScore: 95, minCriticalScore: 95,
          dimensionScores: makeAllDimensionScores(95), defects: [], unmetUserRequirements: [] };
      } } });
    expect(received?.frames.map(f => sha256Hex(f.bytes))).toEqual([
      ...manifest.frames.map(f => f.sha256Hex), sha256Hex(small),
    ]);
    expect(received?.userPrompt).toContain('"atMs":50');
    expect(received?.userPrompt).not.toContain('"atMs":20');
    const sent = appendExperienceImages({ artifactDigestHex: manifest.artifactDigestHex, issues: [], views: [], frames: [
      { ...sample, bytes: Buffer.alloc(32 * 1024 * 1024) }, { ...sample, atMs: 50, bytes: small },
    ] }, [], received!.frames.slice(0, manifest.frames.length));
    expect(sent.attached.map(item => item.name)).toEqual([received!.frames.at(-1)!.slotLabel]);
  });

  it("normalizes a single-version regression with audited evidence and revalidates legacy receipts", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    let calls = 0;
    const input = { manifest, evidenceBaseDir: baseDir, originalPrompt: "Make an orbital puzzle.",
      adapter: { modelId: "critic", async evaluateBlindFrames(packet: BlindVisualCriticPacket) {
        calls++;
        expect(packet.systemPrompt).not.toContain("rejected_regression");
        return { decision: "rejected_regression", confidence: 0.84, overallScore: 21, minCriticalScore: 10,
          dimensionScores: makeAllDimensionScores(21), defects: [actionable], unmetUserRequirements: [] };
      } } };
    const result = await evaluateBlindVisualCritic(input);
    expect(result.verdict).toMatchObject({ reportedDecision: "rejected_regression", decision: "needs_targeted_refinement",
      normalizationReason: "single_artifact" });
    const replay = await evaluateBlindVisualCritic({ ...input, savedVerdict: { ...result.verdict, decision: "rejected_regression" } });
    expect(replay.verdict.decision).toBe("needs_targeted_refinement");
    expect(replay).toMatchObject({ reusedVerdict: true });
    expect(calls).toBe(1);
    const fresh = await evaluateBlindVisualCritic({ ...input,
      savedVerdict: { ...result.verdict, artifactDigestHex: "1".repeat(64) } });
    expect(fresh).not.toMatchObject({ reusedVerdict: true });
    expect(calls).toBe(2);
  });

  it.each(["absent frame", "empty defects", "confidence", "placeholder", "unlisted ID"])("repairs %s just once before failing closed", async scenario => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const prompts: string[] = [];
    const score = scenario === "confidence" ? 96 : 20;
    const result = await evaluateBlindVisualCritic({ manifest, evidenceBaseDir: baseDir, maxFrames: 1,
      originalPrompt: "Make a crystal cave.", adapter: { modelId: "critic", async evaluateBlindFrames(packet) {
        prompts.push(packet.userPrompt);
        return { decision: "visual_passed", confidence: scenario === "confidence" ? 0 : 0.91,
          overallScore: score, minCriticalScore: score, dimensionScores: makeAllDimensionScores(score),
          defects: scenario === "absent frame" ? [{ ...actionable, frameIds: ["Frame 1", "Frame 2"] }]
            : scenario === "placeholder" ? [{ ...actionable, reproducibleCheck: "..." }]
            : scenario === "unlisted ID" ? [actionable] : [], unmetUserRequirements: [],
          ...(scenario === "unlisted ID" ? { unmetRequirementIds: ["fake"], unmetUserRequirements: ["Something"] } : {}) };
      } } });
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("repair_verdict");
    expect(result.verdict.decision).toBe("pending_visual_review");
    expect(result.unavailableReason).toBeTruthy();
    expect(result.gatePassed).toBe(false);
  });

  it("overrides model-reported visual_passed whenever overallScore < 80, minCriticalScore < 70, blocker exists, or unmetUserRequirements is non-empty", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();

    const runWithModelPayload = async (payload: Record<string, unknown>) =>
      evaluateBlindVisualCritic({
        manifest,
        evidenceBaseDir: baseDir,
        originalPrompt: "Build a photorealistic wet-asphalt night racer.",
        hardConstraints: ["Authentic wet road reflections"],
        adapter: {
          modelId: "lenient-model-v1",
          async evaluateBlindFrames() {
            return JSON.stringify(payload);
          },
        },
      });

    // 1. Model claims visual_passed with overallScore = 78 (< 80)
    const lowOverall = await runWithModelPayload({
      dimensionScores: makeAllDimensionScores(78),
      overallScore: 78,
      minCriticalScore: 78,
      defects: [actionable],
      unmetUserRequirements: [],
      confidence: 0.9,
      decision: "visual_passed",
    });
    expect(lowOverall.gatePassed).toBe(false);
    expect(lowOverall.overriddenByHost).toBe(true);
    expect(lowOverall.verdict.decision).toBe("needs_targeted_refinement");

    // 2. Model claims visual_passed with overallScore = 86 and lied minCriticalScore = 80,
    //    but lighting_pbr_reflections dimension score is 64 (< 70)!
    const lowCriticalDim = await runWithModelPayload({
      dimensionScores: makeAllDimensionScores(88, { lighting_pbr_reflections: 64 }),
      overallScore: 86,
      minCriticalScore: 80,
      defects: [actionable],
      unmetUserRequirements: [],
      confidence: 0.88,
      decision: "visual_passed",
    });
    expect(lowCriticalDim.gatePassed).toBe(false);
    expect(lowCriticalDim.overriddenByHost).toBe(true);
    expect(lowCriticalDim.verdict.minCriticalScore).toBe(64);
    expect(lowCriticalDim.verdict.decision).toBe("needs_targeted_refinement");

    // 3. Model claims visual_passed with scores >= 85, but includes a blocker defect
    const withBlocker = await runWithModelPayload({
      dimensionScores: makeAllDimensionScores(85),
      overallScore: 85,
      minCriticalScore: 85,
      defects: [
        {
          defectId: "def-striped-boxes",
          severity: "blocker",
          dimension: "geometry_proportion",
          frameIds: ["Frame 1"],
          regionHint: "Left roadside skyline",
          observedProblem: "Repeating high-saturation striped box buildings dominate midground.",
          targetSlotOrModule: "src/world/city-facade-kit.ts",
          reproducibleCheck: "Inspect clean frame at tick 15 along left horizon.",
        },
      ],
      unmetUserRequirements: [],
      confidence: 0.92,
      decision: "visual_passed",
    });
    expect(withBlocker.gatePassed).toBe(false);
    expect(withBlocker.overriddenByHost).toBe(true);
    expect(withBlocker.verdict.decision).toBe("needs_targeted_refinement");

    // 4. Model claims visual_passed with scores >= 85, but lists unmetUserRequirements
    const withUnmet = await runWithModelPayload({
      dimensionScores: makeAllDimensionScores(86),
      overallScore: 86,
      minCriticalScore: 84,
      defects: [],
      unmetUserRequirements: ["Authentic wet road reflections are missing on the main straight"],
      confidence: 0.91,
      decision: "visual_passed",
    });
    expect(withUnmet.gatePassed).toBe(false);
    expect(withUnmet.overriddenByHost).toBe(true);
    expect(withUnmet.verdict.decision).toBe("needs_targeted_refinement");

    const incomplete = await runWithModelPayload({
      dimensionScores: makeAllDimensionScores(98).slice(0, 1),
      overallScore: 98, minCriticalScore: 98, confidence: 0.95, decision: "visual_passed",
    });
    expect(incomplete.verdict.decision).toBe("pending_visual_review");
    expect(incomplete.unavailableReason).toBeDefined();

    // 5. Genuine pass (>= 80 overall, all dims >= 70, 0 blockers, 0 unmet requirements)
    const genuinePass = await runWithModelPayload({
      dimensionScores: makeAllDimensionScores(84, { lighting_pbr_reflections: 86 }),
      overallScore: 84,
      minCriticalScore: 84,
      defects: [],
      unmetUserRequirements: [],
      confidence: 0.94,
      decision: "visual_passed",
    });
    expect(genuinePass.gatePassed).toBe(true);
    expect(genuinePass.overriddenByHost).toBe(false);
    expect(genuinePass.verdict.decision).toBe("visual_passed");
    expect(genuinePass.verdict.overallScore).toBe(84);
  });

  it("pairs named gameplay phases with identical input plans despite runtime jitter, and rejects mismatches", async () => {
    const a = await createVerifiedManifestFixture({ artifactDigestHex: "1".repeat(64) });
    const b = await createVerifiedManifestFixture({ artifactDigestHex: "2".repeat(64), colorOffset: 3 });
    a.manifest.inputTraceDigest = "3".repeat(64);
    b.manifest.inputTraceDigest = "4".repeat(64);
    b.manifest.frames[1]!.tick++;
    const probe = { action: "Move", expected: "Player moves", desktop: [{ type: "key" as const, code: "ArrowUp", holdMs: 45 }],
      mobile: [{ type: "tap" as const, at: { x: 0.3, y: 0.5 } }] };
    const baseline = { startSceneId: "main", experienceProbe: probe };
    const candidate = structuredClone(baseline);
    let calls = 0;
    const compare = () => compareCandidatesBlindAB({ candidateAId: "a", candidateBId: "b", playback: [baseline, candidate],
      manifestA: a.manifest, manifestB: b.manifest, evidenceBaseDirA: a.baseDir, evidenceBaseDirB: b.baseDir,
      originalPrompt: "An original maze", adapter: { modelId: "judge", async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise() { calls++; return { winner: "tie", scoreDelta: 0, rationale: "Similar" }; } } });
    expect((await compare()).ok).toBe(true);
    candidate.startSceneId = "other";
    expect((await compare()).ok).toBe(false);
    candidate.startSceneId = "main";
    candidate.experienceProbe.desktop[0]!.code = "ArrowDown";
    expect((await compare()).ok).toBe(false);
    candidate.experienceProbe.desktop[0]!.code = "ArrowUp";
    b.manifest.frames[1]!.cameraLabel = "different";
    expect((await compare()).ok).toBe(false);
    expect(calls).toBe(1);
  });

  it("randomizes Left/Right order in compareCandidatesBlindAB and restores true winner & scoreDelta accurately", async () => {
    const fixtureA = await createVerifiedManifestFixture({ artifactDigestHex: "1".repeat(64), colorOffset: 0 });
    const fixtureB = await createVerifiedManifestFixture({ artifactDigestHex: "2".repeat(64), colorOffset: 40 });

    // Find deterministic seeds that produce ["A", "B"] and ["B", "A"]
    let seedAB: string | undefined;
    let seedBA: string | undefined;
    const probeOrders = new Map<string, readonly ["A", "B"] | readonly ["B", "A"]>();

    for (let i = 0; i < 40 && (!seedAB || !seedBA); i += 1) {
      const seed = `seed-${i}`;
      let observedOrder: readonly ["A", "B"] | readonly ["B", "A"] | undefined;
      const res = await compareCandidatesBlindAB({
        candidateAId: "baseline-v1",
        manifestA: fixtureA.manifest,
        evidenceBaseDirA: fixtureA.baseDir,
        candidateBId: "refined-r1",
        manifestB: fixtureB.manifest,
        evidenceBaseDirB: fixtureB.baseDir,
        originalPrompt: "Wet neon drift racer",
        orderSeed: seed,
        adapter: {
          modelId: "ab-judge-v1",
          async evaluateBlindFrames() {
            return {};
          },
          async compareBlindPairwise(packet: BlindPairwiseComparisonPacket) {
            observedOrder = packet.presentedOrder;
            // Always prefer whichever side holds Candidate B!
            const bIsLeft = packet.presentedOrder[0] === "B";
            return {
              winner: bIsLeft ? "left" : "right",
              scoreDelta: bIsLeft ? -7.5 : 7.5,
              rationale: "Improved wet road planar reflections and richer midground silhouettes.",
            };
          },
        },
      });
      expect(res.ok).toBe(true);
      if (res.ok && observedOrder) {
        probeOrders.set(seed, observedOrder);
        if (observedOrder[0] === "A") seedAB ??= seed;
        if (observedOrder[0] === "B") seedBA ??= seed;
        // Regardless of presentation order, true winner is B and scoreDelta is +7.5!
        expect(res.pairwise.winner).toBe("B");
        expect(res.pairwise.scoreDelta).toBe(7.5);
      }
    }

    expect(seedAB).toBeDefined();
    expect(seedBA).toBeDefined();

    // When judge prefers A under flipped order ["B", "A"] (so A is on the Right), winner is "A" and scoreDelta is negative
    const aWinsRes = await compareCandidatesBlindAB({
      candidateAId: "baseline-v1",
      manifestA: fixtureA.manifest,
      evidenceBaseDirA: fixtureA.baseDir,
      candidateBId: "regressed-r1",
      manifestB: fixtureB.manifest,
      evidenceBaseDirB: fixtureB.baseDir,
      originalPrompt: "Wet neon drift racer",
      orderSeed: seedBA!,
      adapter: {
        modelId: "ab-judge-v1",
        async evaluateBlindFrames() {
          return {};
        },
        async compareBlindPairwise(packet) {
          expect(packet.presentedOrder).toEqual(["B", "A"]);
          return {
            winner: "right",
            scoreDelta: 6,
            rationale: "Right candidate keeps cleaner silhouette and fewer lighting artifacts.",
          };
        },
      },
    });
    expect(aWinsRes.ok).toBe(true);
    if (aWinsRes.ok) {
      expect(aWinsRes.pairwise.presentedOrder).toEqual(["B", "A"]);
      expect(aWinsRes.pairwise.winner).toBe("A");
      expect(aWinsRes.pairwise.scoreDelta).toBe(-6);
    }

    // Tie restores scoreDelta === 0
    const tieRes = await compareCandidatesBlindAB({
      candidateAId: "baseline-v1",
      manifestA: fixtureA.manifest,
      evidenceBaseDirA: fixtureA.baseDir,
      candidateBId: "tied-r1",
      manifestB: fixtureB.manifest,
      evidenceBaseDirB: fixtureB.baseDir,
      originalPrompt: "Wet neon drift racer",
      orderSeed: seedAB!,
      adapter: {
        modelId: "ab-judge-v1",
        async evaluateBlindFrames() {
          return {};
        },
        async compareBlindPairwise() {
          return { winner: "tie", scoreDelta: 0, rationale: "Visually indistinguishable." };
        },
      },
    });
    expect(tieRes.ok).toBe(true);
    if (tieRes.ok) {
      expect(tieRes.pairwise.winner).toBe("tie");
      expect(tieRes.pairwise.scoreDelta).toBe(0);
    }
  });

  it.each(["REVIEW_INSTRUCTIONS", "REVIEW_ISOLATION"] as const)(
    "keeps a valid packet pending without attesting to a blocked reviewer (%s)", async errno => {
      const { baseDir, manifest } = await createVerifiedManifestFixture();
      const result = await evaluateBlindVisualCritic({
        manifest, evidenceBaseDir: baseDir, originalPrompt: "Restore a garden",
        adapter: {
          modelId: "isolated-cli",
          async evaluateBlindFrames() {
            throw new ReviewUnavailable({ phase: "launch", errno, elapsedMs: 20, retryable: false });
          },
        },
      });
      expect(result.gatePassed).toBe(false);
      expect(result.diagnostic).toMatchObject({ errno, retryable: false });
      expect(result.verdict).toMatchObject({ decision: "pending_visual_review", blindIsolationVerified: false });
    },
  );

  it("honestly returns pending_visual_review when multimodal adapter is unconfigured or unavailable (never fake passes)", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();

    const unconfigured = await evaluateBlindVisualCritic({
      manifest,
      evidenceBaseDir: baseDir,
      originalPrompt: "Alpine rally racer",
      adapter: undefined,
    });
    expect(unconfigured.gatePassed).toBe(false);
    expect(unconfigured.verdict.decision).toBe("pending_visual_review");
    expect(unconfigured.verdict.blindIsolationVerified).toBe(true);
    expect(unconfigured.unavailableReason).toMatch(/not configured/i);

    const outage = await evaluateBlindVisualCritic({
      manifest,
      evidenceBaseDir: baseDir,
      originalPrompt: "Alpine rally racer",
      adapter: {
        modelId: "remote-vlm-timeout",
        async evaluateBlindFrames() {
          throw new Error("ETIMEDOUT /Users/private/a.jpg api-key-secret order=B,A");
        },
      },
    });
    expect(outage.gatePassed).toBe(false);
    expect(outage.verdict.decision).toBe("pending_visual_review");
    expect(outage.unavailableReason).toMatch(/ETIMEDOUT/i);
    expect(outage.diagnostic).toMatchObject({ phase: "response", errno: "ETIMEDOUT", retryable: false });
    expect(JSON.stringify(outage)).not.toMatch(/private|api-key-secret|order=B,A/);
  });

  it("sends zero-leak multimodal payloads via OpenAI-compatible and Gemini adapters", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const built = await buildBlindVisualCriticPacket({
      manifest,
      evidenceBaseDir: baseDir,
      originalPrompt: "Rainy dusk circuit",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const capturedBodies: string[] = [];
    const mockFetch: typeof fetch = async (url, init) => {
      const body = String(init?.body ?? "");
      capturedBodies.push(body);
      const isGemini = String(url).includes(":generateContent");
      const verdictJson = JSON.stringify({
        dimensionScores: makeAllDimensionScores(83),
        overallScore: 83,
        minCriticalScore: 83,
        defects: [],
        unmetUserRequirements: [],
        confidence: 0.9,
        decision: "visual_passed",
      });
      return new Response(
        JSON.stringify(
          isGemini
            ? { candidates: [{ content: { parts: [{ text: verdictJson }] } }] }
            : { choices: [{ message: { content: verdictJson } }] },
        ),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };

    const openAiAdapter = createOpenAiCompatibleVisualCriticAdapter({
      baseUrl: "https://example.invalid/v1",
      apiKey: "test-key",
      modelId: "gpt-vision-critic",
      fetchImpl: mockFetch,
    });
    const geminiAdapter = createGeminiVisualCriticAdapter({
      apiKey: "test-key",
      modelId: "gemini-2.5-pro",
      fetchImpl: mockFetch,
    });

    const openAiRes = await evaluateBlindVisualCritic({
      manifest,
      evidenceBaseDir: baseDir,
      originalPrompt: "Rainy dusk circuit",
      adapter: openAiAdapter,
    });
    const geminiRes = await evaluateBlindVisualCritic({
      manifest,
      evidenceBaseDir: baseDir,
      originalPrompt: "Rainy dusk circuit",
      adapter: geminiAdapter,
    });

    expect(openAiRes.verdict.decision).toBe("visual_passed");
    expect(geminiRes.verdict.decision).toBe("visual_passed");
    expect(capturedBodies).toHaveLength(2);
    for (const body of capturedBodies) {
      expect(body).toContain("Frame 1");
      expect(body).not.toContain("voxa_kart_100k");
      expect(body).not.toContain(baseDir);
    }
  });

  it("supports explicit outputLocale prompt guidance and env-based visual critic auto-resolution", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const builtEn = await buildBlindVisualCriticPacket({
      manifest,
      evidenceBaseDir: baseDir,
      originalPrompt: "Wet neon circuit",
      outputLocale: "en-US",
    });
    expect(builtEn.ok).toBe(true);
    if (builtEn.ok) {
      expect(builtEn.packet.userPrompt).toContain("strictly in English (en-US)");
    }

    expect(resolveVisualCriticAdapterFromEnv({})).toBeUndefined();
    const geminiFromEnv = resolveVisualCriticAdapterFromEnv({
      PRESSMAKE_VISUAL_CRITIC_API_KEY: "k-gem",
      PRESSMAKE_VISUAL_CRITIC_MODEL: "gemini-2.5-pro",
    });
    expect(geminiFromEnv?.modelId).toBe("gemini-2.5-pro");

    const openAiFromEnv = resolveVisualCriticAdapterFromEnv({
      PRESSMAKE_VISUAL_CRITIC_API_KEY: "k-oa",
      PRESSMAKE_VISUAL_CRITIC_MODEL: "gpt-4.1",
      PRESSMAKE_VISUAL_CRITIC_BASE_URL: "https://example.invalid/v1",
    });
    expect(openAiFromEnv?.modelId).toBe("gpt-4.1");
  });

  async function createDual16FrameFixture(artifactDigestHex: string, colorSeed: number) {
    const baseDir = await mkdtemp(path.join(os.tmpdir(), "pm-ab-dual16-"));
    tempDirs.push(baseDir);
    const framesDir = path.join(baseDir, "evidence", "frames");
    await mkdir(framesDir, { recursive: true });
    const specs: Array<{ id: string; kind: "clean_frame" | "hud_frame" | "burst_frame"; cameraLabel: string; tick: number }> = [
      { id: "desktop-1280-720-webgpu-0-desktop-clean-action", kind: "clean_frame", cameraLabel: "gameplay-action", tick: 78 },
      { id: "mobile-390-844-webgpu-0-mobile-clean-action", kind: "clean_frame", cameraLabel: "gameplay-action", tick: 78 },
      { id: "desktop-1280-720-webgpu-1-desktop-hud-playing", kind: "hud_frame", cameraLabel: "hud-playing", tick: 90 },
      { id: "mobile-390-844-webgpu-1-mobile-hud-playing", kind: "hud_frame", cameraLabel: "hud-playing", tick: 90 },
      { id: "desktop-1280-720-webgpu-2-desktop-hud-action", kind: "hud_frame", cameraLabel: "hud-action", tick: 120 },
      { id: "mobile-390-844-webgpu-2-mobile-hud-action", kind: "hud_frame", cameraLabel: "hud-action", tick: 120 },
      { id: "desktop-1280-720-webgpu-3-desktop-burst-before-input", kind: "burst_frame", cameraLabel: "gameplay-before-input", tick: 2 },
      { id: "mobile-390-844-webgpu-3-mobile-burst-before-input", kind: "burst_frame", cameraLabel: "gameplay-before-input", tick: 2 },
      { id: "desktop-1280-720-webgpu-4-desktop-burst-launch", kind: "burst_frame", cameraLabel: "burst-launch", tick: 130 },
      { id: "mobile-390-844-webgpu-4-mobile-burst-launch", kind: "burst_frame", cameraLabel: "burst-launch", tick: 130 },
      { id: "desktop-1280-720-webgpu-5-desktop-burst-move", kind: "burst_frame", cameraLabel: "burst-move", tick: 140 },
      { id: "mobile-390-844-webgpu-5-mobile-burst-move", kind: "burst_frame", cameraLabel: "burst-move", tick: 140 },
      { id: "desktop-1280-720-webgpu-6-desktop-burst-turn", kind: "burst_frame", cameraLabel: "burst-turn", tick: 150 },
      { id: "mobile-390-844-webgpu-6-mobile-burst-turn", kind: "burst_frame", cameraLabel: "burst-turn", tick: 150 },
      { id: "desktop-1280-720-webgpu-7-desktop-closeup", kind: "clean_frame", cameraLabel: "hero-closeup", tick: 160 },
      { id: "mobile-390-844-webgpu-7-mobile-closeup", kind: "clean_frame", cameraLabel: "hero-closeup", tick: 160 },
    ];
    const frames: VisualReviewEvidenceManifest["frames"] = [];
    const base64ByIndex: string[] = [];
    for (let i = 0; i < specs.length; i += 1) {
      const spec = specs[i]!;
      const png = makePng((colorSeed + i * 11) % 250, (40 + i * 9) % 250, (90 + i * 7) % 250);
      const relPath = `evidence/frames/f-${i}.png`;
      await writeFile(path.join(baseDir, relPath), png);
      base64ByIndex.push(png.toString("base64"));
      frames.push({
        id: spec.id,
        kind: spec.kind,
        cameraLabel: spec.cameraLabel,
        tick: spec.tick,
        timestampMs: spec.tick * 16,
        relPath,
        sha256Hex: sha256Hex(png),
      });
    }
    const manifest: VisualReviewEvidenceManifest = {
      schemaVersion: 2,
      artifactDigestHex,
      seed: 42,
      backend: "webgpu",
      viewport: { id: "desktop", width: 1280, height: 720, dpr: 1 },
      exposure: 1,
      qualityTier: "high-desktop",
      inputTraceDigest: "9".repeat(64),
      frames,
      createdAt: "2026-12-14T00:00:00.000Z",
    };
    return { baseDir, manifest, base64ByIndex, specs };
  }

  it.each([
    ["mobile HUD", 5], ["mobile clean", 1], ["desktop HUD", 4], ["desktop clean", 0],
    ["landscape", 5], ["same images", -1],
  ] as const)("sends matched action bytes for %s in either order", async (scenario, changed) => {
    const a = await createDual16FrameFixture("1".repeat(64), 10);
    const b = await createDual16FrameFixture("2".repeat(64), 10);
    const better = makePng(251, 12, 175);
    if (changed >= 0) {
      const frame = b.manifest.frames[changed]!;
      await writeFile(path.join(b.baseDir, frame.relPath), better);
      frame.sha256Hex = sha256Hex(better);
      b.base64ByIndex[changed] = better.toString("base64");
    }
    if (scenario === "landscape") {
      for (const f of [...a.manifest.frames, ...b.manifest.frames]) {
        f.id = f.id.replace(/^mobile-390-844/, "mobile-landscape-844-390");
      }
    }
    const requests: string[][] = [];
    const adapter = createOpenAiCompatibleVisualCriticAdapter({
      baseUrl: "https://example.invalid", apiKey: "unused", modelId: "judge",
      async fetchImpl(_, init) {
        const body = JSON.parse(String(init?.body));
        const images: string[] = body.messages[1].content.flatMap((part: { image_url?: { url: string } }) =>
          part.image_url ? [part.image_url.url.split(",")[1]] : []);
        requests.push(images);
        const index = images.indexOf(better.toString("base64"));
        const scoreDelta = index < 0 ? 0 : index < 4 ? -5 : 5;
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          winner: !scoreDelta ? "tie" : scoreDelta < 0 ? "left" : "right", scoreDelta, rationale: "Pixel comparison",
        }) } }] });
      },
    });
    const compare = (left: typeof a, right: typeof a, orderSeed: number) => compareCandidatesBlindAB({
      candidateAId: "a", candidateBId: "b", adapter, orderSeed, originalPrompt: "An interactive scene",
      ...(scenario === "same images" ? { maxFramesPerCandidate: Number.NaN } : {}),
      manifestA: left.manifest, manifestB: right.manifest, evidenceBaseDirA: left.baseDir, evidenceBaseDirB: right.baseDir,
    });
    const winner = changed < 0 ? "tie" : "B";
    expect(await compare(a, b, 2)).toMatchObject({ ok: true, pairwise: { winner } });
    b.manifest.frames.reverse();
    expect(await compare(a, b, 0)).toMatchObject({ ok: true, pairwise: { winner } });
    expect(await compare(b, a, 2)).toMatchObject({ ok: true, pairwise: { winner: changed < 0 ? "tie" : "A" } });
    const indices = requests[0]!.slice(0, 4).map(bytes => a.base64ByIndex.indexOf(bytes));
    expect(indices.slice().sort()).toEqual([0, 1, 4, 5]);
    const before = indices.map(i => a.base64ByIndex[i]);
    const after = indices.map(i => b.base64ByIndex[i]);
    expect(requests).toEqual([[...before, ...after], [...after, ...before], [...after, ...before]]);
  });

  it("pairs named frames with equal input traces and a common plan despite a later capture tick", async () => {
    const a = await createDual16FrameFixture("1".repeat(64), 10);
    const b = await createDual16FrameFixture("2".repeat(64), 11);
    const plan = { startSceneId: "main", experienceProbe: {
      action: "Move", expected: "Player moves", desktop: [{ type: "key" as const, code: "Space", holdMs: 45 }],
      mobile: [{ type: "tap" as const, at: { x: 0.3, y: 0.5 } }],
    } };
    let calls = 0;
    const compare = () => compareCandidatesBlindAB({
      candidateAId: "a", candidateBId: "b", playback: [plan, structuredClone(plan)],
      manifestA: a.manifest, manifestB: b.manifest, evidenceBaseDirA: a.baseDir, evidenceBaseDirB: b.baseDir,
      originalPrompt: "An interactive scene", adapter: { modelId: "judge", async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise() { calls++; return { winner: "tie", scoreDelta: 0, rationale: "Similar" }; } },
    });
    b.manifest.frames[5]!.tick++;
    expect((await compare()).ok).toBe(true);
    b.manifest.frames[8]!.tick++;
    expect((await compare()).ok).toBe(false);
    b.manifest.frames[8]!.tick--;
    b.manifest.frames.splice(5, 1);
    expect((await compare()).ok).toBe(false);
    expect(calls).toBe(1);
  });

  it("matches repeated roles at distinct ticks even when their order changes", async () => {
    const a = await createVerifiedManifestFixture({ artifactDigestHex: "1".repeat(64) });
    const b = await createVerifiedManifestFixture({ artifactDigestHex: "2".repeat(64) });
    for (const item of [a, b]) {
      item.manifest.inputTraceDigest = "3".repeat(64);
      item.manifest.frames[0]!.kind = "hud_frame";
    }
    b.manifest.frames.reverse();
    const result = await compareCandidatesBlindAB({ candidateAId: "a", candidateBId: "b",
      manifestA: a.manifest, manifestB: b.manifest, evidenceBaseDirA: a.baseDir, evidenceBaseDirB: b.baseDir,
      originalPrompt: "An interactive scene", adapter: { modelId: "judge", async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise(packet) {
          expect(packet.leftFrames.map(f => f.base64)).toEqual(packet.rightFrames.map(f => f.base64));
          return { winner: "tie", scoreDelta: 0, rationale: "Same frames" };
        } } });
    expect(result).toMatchObject({ ok: true, pairwise: { winner: "tie" } });
  });

  it.each([true, false])("bounds action jitter and matches numbered Chromium bursts (same trace %s)", async same => {
    const a = await createDual16FrameFixture("1".repeat(64), 10);
    const b = await createDual16FrameFixture("2".repeat(64), 11);
    if (!same) b.manifest.inputTraceDigest = "c".repeat(64);
    const plan = { startSceneId: "main", experienceProbe: {
      action: "Move", expected: "Player moves", desktop: [{ type: "key" as const, code: "Space", holdMs: 45 }],
      mobile: [{ type: "tap" as const, at: { x: 0.3, y: 0.5 } }],
    } };
    let calls = 0;
    const compare = () => compareCandidatesBlindAB({
      candidateAId: "a", candidateBId: "b", playback: [plan, structuredClone(plan)],
      manifestA: a.manifest, manifestB: b.manifest, evidenceBaseDirA: a.baseDir, evidenceBaseDirB: b.baseDir,
      originalPrompt: "An interactive scene", adapter: { modelId: "judge", async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise() { calls++; return { winner: "tie", scoreDelta: 0, rationale: "Similar" }; } },
    });
    for (const item of [a, b]) {
      const burst = item.manifest.frames[8]!;
      burst.id = burst.id.replace("burst-launch", "burst-01-launch");
    }
    b.manifest.frames[8]!.tick++;
    b.manifest.frames[5]!.tick++;
    expect((await compare()).ok).toBe(true);
    b.manifest.frames[5]!.tick += 600;
    expect((await compare()).ok).toBe(false);
    b.manifest.frames[5]!.tick -= 600;
    b.manifest.frames[8]!.id = b.manifest.frames[8]!.id.replace("01-launch", "02-move");
    expect((await compare()).ok).toBe(false);
    expect(calls).toBe(1);
  });

  it.each(["tick", "phase", "camera", "seed", "viewport", "missing", "ambiguous"])(
    "refuses invalid %s before sending images", async scenario => {
      const a = await createDual16FrameFixture("1".repeat(64), 10);
      const b = await createDual16FrameFixture("2".repeat(64), 11);
      const frame = b.manifest.frames[5]!;
      if (scenario === "tick") frame.tick++;
      if (scenario === "phase") frame.id = frame.id.replace("hud-action", "hud-playing");
      if (scenario === "camera") frame.cameraLabel = "other";
      if (scenario === "seed") b.manifest.seed++;
      if (scenario === "viewport") frame.id = frame.id.replace("390", "391");
      if (scenario === "missing") b.manifest.frames.splice(5, 1);
      if (scenario === "ambiguous") {
        for (const { manifest } of [a, b]) {
          const copy = manifest.frames[3]!;
          copy.id = copy.id.replace("hud-playing", "hud-action");
          copy.cameraLabel = frame.cameraLabel!;
          copy.tick = frame.tick;
        }
      }
      let calls = 0;
      const result = await compareCandidatesBlindAB({ candidateAId: "a", candidateBId: "b",
        manifestA: a.manifest, manifestB: b.manifest, evidenceBaseDirA: a.baseDir, evidenceBaseDirB: b.baseDir,
        originalPrompt: "An interactive scene", adapter: { modelId: "judge", async evaluateBlindFrames() { return {}; },
          async compareBlindPairwise() { calls++; return {}; } } });
      expect(result).toMatchObject({ ok: false, failure: "evidence_invalid" });
      expect(calls).toBe(0);
    });

  it("caps dual-viewport blind A/B to <=4 paired frames per candidate (<=8 total) with desktop+mobile coverage while preserving full-manifest integrity", async () => {
    const fixA = await createDual16FrameFixture("a".repeat(64), 10);
    const fixB = await createDual16FrameFixture("b".repeat(64), 120);

    let capturedPacket: BlindPairwiseComparisonPacket | undefined;
    const res = await compareCandidatesBlindAB({
      candidateAId: "rev-1",
      manifestA: fixA.manifest,
      evidenceBaseDirA: fixA.baseDir,
      candidateBId: "rev-2",
      manifestB: fixB.manifest,
      evidenceBaseDirB: fixB.baseDir,
      maxFramesPerCandidate: 8,
      originalPrompt: "Rainy Japanese street night driving game",
      orderSeed: "dual16-seed",
      adapter: {
        modelId: "codex-ab-test",
        async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise(packet) {
          capturedPacket = packet;
          const bIsLeft = packet.presentedOrder[0] === "B";
          return {
            winner: bIsLeft ? "left" : "right",
            scoreDelta: bIsLeft ? -20 : 20,
            rationale: "Refined candidate improves wet reflections and storefront depth.",
          };
        },
      },
    });

    expect(res.ok).toBe(true);
    expect(capturedPacket).toBeDefined();
    // Strictly capped to <= 4 per candidate (<= 8 total images) even when caller passes maxFramesPerCandidate: 8
    expect(capturedPacket!.leftFrames).toHaveLength(4);
    expect(capturedPacket!.rightFrames).toHaveLength(4);

    // Map each selected frame back to its exact manifest index on A and B to prove strict 1-to-1 slot pairing + dual viewport coverage!
    const aIsLeft = capturedPacket!.presentedOrder[0] === "A";
    const framesFromA = aIsLeft ? capturedPacket!.leftFrames : capturedPacket!.rightFrames;
    const framesFromB = aIsLeft ? capturedPacket!.rightFrames : capturedPacket!.leftFrames;
    const indicesA = framesFromA.map((f) => fixA.base64ByIndex.indexOf(f.base64));
    const indicesB = framesFromB.map((f) => fixB.base64ByIndex.indexOf(f.base64));
    expect(indicesA).toEqual(indicesB);
    expect(indicesA.every((idx) => idx >= 0)).toBe(true);

    const selectedSpecs = indicesA.map((idx) => fixA.specs[idx]!);
    expect(selectedSpecs.some((s) => s.id.startsWith("desktop-"))).toBe(true);
    expect(selectedSpecs.some((s) => s.id.startsWith("mobile-"))).toBe(true);
    expect(selectedSpecs.map(s => s.cameraLabel).sort()).toEqual(["gameplay-action", "gameplay-action", "hud-action", "hud-action"]);

    // Single-candidate evaluateBlindVisualCritic remains unaffected (keeps full single-candidate budget & full manifest hash)
    const singlePacket = await buildBlindVisualCriticPacket({
      manifest: fixA.manifest,
      evidenceBaseDir: fixA.baseDir,
      originalPrompt: "Rainy Japanese street night driving game",
    });
    expect(singlePacket.ok).toBe(true);
    if (singlePacket.ok) {
      expect(singlePacket.packet.frames.length).toBeGreaterThan(4);
      expect(singlePacket.packet.evidenceManifestHash).toBe(computeVisualReviewEvidenceManifestHash(fixA.manifest));
    }

    // Tampering with an UNSELECTED frame on disk MUST still fail closed (full-manifest SHA-256 verification preserved!)
    const unselectedIdx = fixB.specs.findIndex((_, i) => !indicesB.includes(i));
    expect(unselectedIdx).toBeGreaterThanOrEqual(0);
    await writeFile(path.join(fixB.baseDir, fixB.manifest.frames[unselectedIdx]!.relPath), makePng(255, 0, 255));
    const tamperedRes = await compareCandidatesBlindAB({
      candidateAId: "rev-1",
      manifestA: fixA.manifest,
      evidenceBaseDirA: fixA.baseDir,
      candidateBId: "rev-2",
      manifestB: fixB.manifest,
      evidenceBaseDirB: fixB.baseDir,
      originalPrompt: "Rainy Japanese street night driving game",
      adapter: {
        modelId: "codex-ab-test",
        async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise() { throw new Error("must not call adapter on tampered unselected frame"); },
      },
    });
    expect(tamperedRes.ok).toBe(false);
    if (!tamperedRes.ok) {
      expect(tamperedRes.failure).toBe("evidence_invalid");
      expect(tamperedRes.reason).toContain("SHA-256 mismatch");
    }
  });

  it("prioritizes existing HUD-action frames per represented viewport in oversubscribed single-review packets and refuses one-sided A/B plan or role mismatches", async () => {
    const createOversubscribedFixture = async (
      artifactDigestHex: string,
      colorSeed: number,
      extraLateBurst = false,
    ) => {
      const baseDir = await mkdtemp(path.join(os.tmpdir(), "pm-single-oversub-"));
      tempDirs.push(baseDir);
      const framesDir = path.join(baseDir, "evidence", "frames");
      await mkdir(framesDir, { recursive: true });
      // Put HUD-action frames LATE (indices 12 and 13, after clean/hud-playing/many bursts) so oversubscribed
      // single-review sampling (maxFrames=6) would previously drop them before reaching index 12!
      const specs: Array<{ id: string; kind: "clean_frame" | "hud_frame" | "burst_frame"; cameraLabel: string; tick: number }> = [
        { id: "desktop-1280-720-webgpu-0-desktop-clean-action", kind: "clean_frame", cameraLabel: "gameplay-action", tick: 78 },
        { id: "mobile-390-844-webgpu-0-mobile-clean-action", kind: "clean_frame", cameraLabel: "gameplay-action", tick: 78 },
        { id: "desktop-1280-720-webgpu-1-desktop-hud-playing", kind: "hud_frame", cameraLabel: "hud-playing", tick: 90 },
        { id: "mobile-390-844-webgpu-1-mobile-hud-playing", kind: "hud_frame", cameraLabel: "hud-playing", tick: 90 },
        { id: "desktop-1280-720-webgpu-2-desktop-burst-01", kind: "burst_frame", cameraLabel: "burst-launch", tick: 100 },
        { id: "mobile-390-844-webgpu-2-mobile-burst-01", kind: "burst_frame", cameraLabel: "burst-launch", tick: 100 },
        { id: "desktop-1280-720-webgpu-3-desktop-burst-02", kind: "burst_frame", cameraLabel: "burst-move", tick: 110 },
        { id: "mobile-390-844-webgpu-3-mobile-burst-02", kind: "burst_frame", cameraLabel: "burst-move", tick: 110 },
        { id: "desktop-1280-720-webgpu-4-desktop-burst-03", kind: "burst_frame", cameraLabel: "burst-turn", tick: 120 },
        { id: "mobile-390-844-webgpu-4-mobile-burst-03", kind: "burst_frame", cameraLabel: "burst-turn", tick: 120 },
        { id: "desktop-1280-720-webgpu-5-desktop-burst-04", kind: "burst_frame", cameraLabel: "burst-extra", tick: 130 },
        { id: "mobile-390-844-webgpu-5-mobile-burst-04", kind: "burst_frame", cameraLabel: "burst-extra", tick: 130 },
        { id: "desktop-1280-720-webgpu-6-desktop-hud-action", kind: "hud_frame", cameraLabel: "hud-action", tick: 510 },
        { id: "mobile-390-844-webgpu-6-mobile-hud-action", kind: "hud_frame", cameraLabel: "hud-action", tick: 510 },
        ...(extraLateBurst
          ? [{ id: "desktop-1280-720-webgpu-7-desktop-burst-late", kind: "burst_frame" as const, cameraLabel: "burst-late", tick: 540 }]
          : []),
      ];
      const frames: VisualReviewEvidenceManifest["frames"] = [];
      const base64ById = new Map<string, string>();
      for (let i = 0; i < specs.length; i += 1) {
        const spec = specs[i]!;
        const png = makePng((colorSeed + i * 13) % 250, (30 + i * 11) % 250, (70 + i * 7) % 250);
        const relPath = `evidence/frames/o-${i}.png`;
        await writeFile(path.join(baseDir, relPath), png);
        base64ById.set(spec.id, png.toString("base64"));
        frames.push({
          id: spec.id,
          kind: spec.kind,
          cameraLabel: spec.cameraLabel,
          tick: spec.tick,
          timestampMs: spec.tick * 16,
          relPath,
          sha256Hex: sha256Hex(png),
        });
      }
      const manifest: VisualReviewEvidenceManifest = {
        schemaVersion: 2,
        artifactDigestHex,
        seed: 42,
        backend: "webgpu",
        viewport: { id: "desktop", width: 1280, height: 720, dpr: 1 },
        exposure: 1,
        qualityTier: "high-desktop",
        inputTraceDigest: "8".repeat(64),
        frames,
        createdAt: "2026-12-18T00:00:00.000Z",
      };
      return { baseDir, manifest, base64ById };
    };

    const fixA = await createOversubscribedFixture("c".repeat(64), 20);
    const singlePacket = await buildBlindVisualCriticPacket({
      manifest: fixA.manifest,
      evidenceBaseDir: fixA.baseDir,
      originalPrompt: "Thunderstorm canoe scene where paddler falls overboard at 8.5s",
      maxFrames: 6,
    });
    expect(singlePacket.ok).toBe(true);
    if (singlePacket.ok) {
      expect(singlePacket.packet.frames).toHaveLength(6);
      expect(singlePacket.packet.evidenceManifestHash).toBe(computeVisualReviewEvidenceManifestHash(fixA.manifest));
      const selectedBase64 = new Set(singlePacket.packet.frames.map((f) => f.base64));
      // Required role coverage (clean + hud + burst) preserved AND both desktop & mobile HUD-action frames prioritized!
      expect(new Set(singlePacket.packet.frames.map((f) => f.role))).toEqual(
        new Set(["clean_gameplay", "hud_overlay", "action_burst"]),
      );
      expect(selectedBase64.has(fixA.base64ById.get("desktop-1280-720-webgpu-6-desktop-hud-action")!)).toBe(true);
      expect(selectedBase64.has(fixA.base64ById.get("mobile-390-844-webgpu-6-mobile-hud-action")!)).toBe(true);
    }

    // Strict A/B mismatch refusal when Candidate B adds a one-sided delayed wait to experienceProbe
    const fixB = await createOversubscribedFixture("d".repeat(64), 140);
    const shortProbe = {
      action: "Enable storm audio",
      expected: "Audio starts",
      metric: { name: "soundStarted", equals: true },
      desktop: [{ type: "key" as const, code: "KeyM", holdMs: 100 }],
      mobile: [{ type: "tap" as const, at: { target: "sound" }, holdMs: 100 }],
    };
    const delayedProbe = {
      ...shortProbe,
      desktop: [
        ...shortProbe.desktop,
        { type: "wait" as const, until: { condition: { operator: "gte" as const, metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 10_000 } },
      ],
      mobile: [
        ...shortProbe.mobile,
        { type: "wait" as const, until: { condition: { operator: "gte" as const, metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 10_000 } },
      ],
    };
    const oneSidedWaitRefusal = await compareCandidatesBlindAB({
      candidateAId: "rev-1",
      manifestA: fixA.manifest,
      evidenceBaseDirA: fixA.baseDir,
      candidateBId: "rev-2",
      manifestB: fixB.manifest,
      evidenceBaseDirB: fixB.baseDir,
      originalPrompt: "Thunderstorm canoe scene",
      playback: [
        { startSceneId: "main", experienceProbe: shortProbe },
        { startSceneId: "main", experienceProbe: delayedProbe },
      ],
      adapter: {
        modelId: "codex-ab-test",
        async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise() { throw new Error("must not call adapter on mismatched playback plans"); },
      },
    });
    expect(oneSidedWaitRefusal).toMatchObject({ ok: false, failure: "evidence_invalid" });

    // Strict A/B mismatch refusal when frame counts/roles differ
    const fixBMismatchedCount = await createOversubscribedFixture("e".repeat(64), 160, true);
    const countRefusal = await compareCandidatesBlindAB({
      candidateAId: "rev-1",
      manifestA: fixA.manifest,
      evidenceBaseDirA: fixA.baseDir,
      candidateBId: "rev-2",
      manifestB: fixBMismatchedCount.manifest,
      evidenceBaseDirB: fixBMismatchedCount.baseDir,
      originalPrompt: "Thunderstorm canoe scene",
      adapter: {
        modelId: "codex-ab-test",
        async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise() { throw new Error("must not call adapter on mismatched frame counts"); },
      },
    });
    expect(countRefusal).toMatchObject({ ok: false, failure: "evidence_invalid" });
  });
});
