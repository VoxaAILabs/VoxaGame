import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import type { VisualReviewEvidenceManifest } from "@pressmake/protocol";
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
    expect(calls).toBe(1);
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
          throw new Error("ETIMEDOUT upstream multimodal endpoint");
        },
      },
    });
    expect(outage.gatePassed).toBe(false);
    expect(outage.verdict.decision).toBe("pending_visual_review");
    expect(outage.unavailableReason).toMatch(/ETIMEDOUT/i);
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
});
