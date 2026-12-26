import type { CheckedExperience } from "../host/turn-helpers/experience-review.js";
import { matchedActionFrames, numberedActionFrames, type CheckedAction } from "./action-frames.js";
import { briefRequirements } from "./visual-coverage.js";
import { buildTargetedRefinementPlan, shouldAdoptRefinedCandidate } from "../director/creation-job.js";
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

describe("Independent visual requirements", () => {
  const sourceRev = "f".repeat(64);
  const response = {
    overallScore: 88, minCriticalScore: 86, dimensionScores: makeAllDimensionScores(86),
    defects: [], unmetUserRequirements: [], confidence: 0.94, decision: "visual_passed",
  };
  const prompt = "折纸船。拉开风帆。静止时有明显折痕";
  const goals = briefRequirements(prompt).map(({ id, text }, i) => ({
    sourceId: id, quote: text, kind: ["subject", "action", "state"][i]!,
    status: "seen", frames: i === 1 ? ["Frame 4", "Frame 5", "Frame 6"] : ["Frame 1"],
    observation: "Visible folds and silhouette at the center",
  }));
  const action = (name: string, base = 10): CheckedAction => ({
    basis: "declared", mode: "motion", id: "author-secret-" + base, action: name, status: "observed",
    viewportId: "desktop", planDigestHex: sha256Hex(name),
    frames: ["before", "peak", "after"].map((role, index) => ({
      role, atMs: index * 120 - 20, uncertaintyMs: 8, bytes: makePng(base + index, 50, 70),
    })),
  });
  const checked = (actions: CheckedAction[], artifactDigestHex = "a".repeat(64)) =>
    ({ artifactDigestHex, actions, frames: [], views: [], issues: [] } as unknown as CheckedExperience);

  it("routes a false 88-point pass to exact replay, then rechecks all goals on the new source", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const packets: BlindVisualCriticPacket[] = [];
    const run = (experience: CheckedExperience, observations = goals, retained = goals) => evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, experience, originalPrompt: prompt, intent: {
        sourceRev, retained: retained as import("@pressmake/protocol").VisualTarget[],
      }, adapter: { modelId: "independent", async evaluateBlindFrames(packet) {
        packets.push(packet);
        return { ...response, observations };
      } },
    });
    const wrong = await run(checked([action("author-secret-suggestion")]));
    expect(wrong.verdict).toMatchObject({ overallScore: 88, decision: "needs_targeted_refinement" });
    const plan = buildTargetedRefinementPlan({ verdict: wrong.verdict, roundIndex: 1 });
    expect(plan.fixPromptDirectives[0]).toContain("拉开风帆");
    expect(plan.fixPromptDirectives[0]).toContain("actionProbes");
    const actual = action("拉开风帆");
    const good = await run(checked([actual]));
    expect(good.gatePassed).toBe(true);
    expect(good.verdict.coverage?.items[1]).toMatchObject({ status: "seen", sequence: { viewport: "desktop" },
      digests: actual.frames.map(f => sha256Hex(f.bytes)) });
    expect(packets.every(p => !p.userPrompt.includes("author-secret") && !p.systemPrompt.includes("author-secret"))).toBe(true);
    for (const basis of ["regression", "mapped"]) {
      expect((await run(checked([{ ...actual, basis }]))).gatePassed).toBe(false);
    }
    expect((await run(checked([actual], "0".repeat(64)))).gatePassed).toBe(false);
    const fake = goals.map((g, i) => i === 1 ? { ...g, frames: ["Frame 4", "Frame 1", "Frame 6"] } : g);
    expect((await run(checked([actual]), fake)).gatePassed).toBe(false);
    const omitted = await run(checked([actual]), goals.filter((_, i) => i !== 1));
    expect(omitted.verdict.coverage?.items.at(-1)?.status).toBe("unobserved");
    const vague = goals.map(g => ({ ...g, quote: g.quote.slice(0, 1) }));
    expect((await run(checked([actual]), vague, [])).gatePassed).toBe(false);
    const stale = await run(checked([actual]), goals.map((g, i) =>
      i === 1 ? { ...g, status: "unverifiable", frames: [] } : g));
    expect(shouldAdoptRefinedCandidate({ baseline: good.verdict,
      candidate: { ...stale.verdict, artifactDigestHex: "b".repeat(64) },
      hardGates: { gameplayHardGatePassed: true, performanceHardGatePassed: true, hardConstraintsRegressed: false },
      pairwise: { candidateAId: "a", candidateBId: "b", presentedOrder: ["A","B"], scoreDelta: 18, winner: "B", rationale: "clearer" },
    }).adopt).toBe(false);
  });

  it("separates motion, subject form and contact in a compound request even at 88 with no defects", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const originalPrompt = "转动时手套和工具握持自然";
    const sourceId = briefRequirements(originalPrompt)[0]!.id;
    const run = action("转动");
    const movement = { sourceId, quote: "转动", kind: "action", status: "seen",
      frames: ["Frame 4", "Frame 5", "Frame 6"], observation: "Tool rotates and stops" };
    const form = { sourceId, quote: "时手套", kind: "subject", during: "转动", aspect: "shape", status: "seen",
      frames: ["Frame 5"], region: [0.1,0.2,0.6,0.7], observation: "Articulated glove bends around the shaft" };
    const tool = { ...form, quote: "和工具", region: [0.4,0.3,0.8,0.9], observation: "Continuous shaft and beveled head" };
    const contact = { ...form, kind: "visual", quote: "握持自然", aspect: "contact",
      region: [0.4,0.3,0.6,0.6], observation: "Fingers visibly wrap the handle without a gap" };
    const review = (observations: unknown[], retained?: import("@pressmake/protocol").VisualTarget[]) =>
      evaluateBlindVisualCritic({ manifest, evidenceBaseDir: baseDir, originalPrompt,
        intent: { sourceRev, retained }, experience: checked([run]), adapter: { modelId: "review",
          async evaluateBlindFrames() { return { ...response, observations }; } } });
    expect((await review([movement])).gatePassed).toBe(false);
    const good = await review([movement, form, tool, contact]);
    expect(good.gatePassed).toBe(true);
    expect(good.verdict.coverage!.items.map(i => i.digests.length)).toEqual([3,1,1,1]);
    const retained = good.verdict.coverage!.items;
    const accessory = await review([movement, tool], retained);
    expect(accessory.gatePassed).toBe(false);
    const directives = buildTargetedRefinementPlan({ verdict: accessory.verdict, roundIndex: 1 }).fixPromptDirectives;
    expect(directives.join(" ")).toMatch(/手套/);
    expect(directives.join(" ")).toMatch(/握持自然/);
    const wrong = await review([movement, form, tool, { ...contact, frames: ["Frame 4"] }]);
    expect(wrong.verdict.coverage!.items.at(-1)).toMatchObject({ status: "unobserved", during: "转动" });
    expect((await review([movement, form, tool, { ...contact, region: undefined }])).gatePassed).toBe(false);
    expect((await review([movement, form, tool, { ...contact, status: "defect" }])).gatePassed).toBe(false);
  });

  it("accepts an intentional static pixel scene and a discrete interaction without inventing motion", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const still = "Pixel lantern";
    const single = { sourceId: briefRequirements(still)[0]!.id, quote: still, kind: "subject", status: "seen",
      frames: ["Frame 1"], observation: "A block silhouette enclosing a warm glow" };
    const review = (observations: unknown, experience = checked([])) => evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt: still, intent: { sourceRev }, experience,
      adapter: { modelId: "review", async evaluateBlindFrames() { return { ...response, observations }; } },
    });
    expect((await review([single])).gatePassed).toBe(true);
    expect((await review([{ ...single, status: "defect" }])).gatePassed).toBe(false);
    expect((await review([{ ...single, status: "irrelevant" }])).gatePassed).toBe(false);
    const switchOn = action(still);
    const instant = { ...switchOn, mode: "discrete", frames: switchOn.frames.filter(f => f.role !== "peak") };
    expect((await review([{ ...single, kind: "action", frames: ["Frame 4","Frame 5"] }], checked([instant]))).gatePassed).toBe(true);
  });

  it("requires detail from the cited control, view and source, even when both views are visible", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const originalPrompt = "Lift the case";
    const sourceId = briefRequirements(originalPrompt)[0]!.id;
    const observed = (base: number, viewportId: string): CheckedAction => {
      const run = action("Lift", base);
      return { ...run, width: 2, height: 2, viewportId, planDigestHex: sha256Hex(viewportId),
        frames: run.frames.map(f => f.role !== "peak" ? f : { ...f,
          crop: { bytes: makePng(base + 4,50,70), x: 0, y: 0, width: 1, height: 1 } }) };
    };
    const experience = { ...checked([observed(10, "desktop"), observed(30, "mobile")]), sourceRev };
    const movement = { sourceId, quote: "Lift", kind: "action", status: "seen",
      frames: ["Frame 4","Frame 5","Frame 6"], observation: "Raised the case" };
    let calls = 0;
    const review = (label: string, region: number[], revision = sourceRev) => evaluateBlindVisualCritic({
      originalPrompt, intent: { sourceRev: revision }, manifest, evidenceBaseDir: baseDir, experience,
      adapter: { modelId: "test", async evaluateBlindFrames() {
        calls++;
        return { ...response, observations: [movement, { sourceId, quote: "the case", kind: "subject",
          during: "Lift", aspect: "shape", status: "seen", frames: [label], region, observation: "Rounded handle" }] };
      } },
    });
    const box = [0,0,.42,.46];
    expect((await review("Frame 5", box)).gatePassed).toBe(true);
    for (const wrong of ["Frame 1", "Frame 7", "Frame 9"]) {
      expect((await review(wrong, box)).gatePassed).toBe(false);
    }
    expect((await review("Frame 5", [.7,.7,.9,.9])).gatePassed).toBe(false);
    expect((await review("Frame 5", [0,0,1,1])).gatePassed).toBe(false);
    expect((await review("Frame 5", [.49999,.49999,.82,.88])).gatePassed).toBe(false);
    expect((await review("Frame 5", [.01,.01,.99,.99])).gatePassed).toBe(false);
    const previousCalls = calls;
    expect((await review("Frame 5", box, "0".repeat(64))).gatePassed).toBe(false);
    expect(calls).toBe(previousCalls);
  });

  it("does not let the same peak stand for multiple different actions", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const originalPrompt = "Open; Close", left = action("Open"), right = action("Close", 30);
    const experience = checked([left, { ...right, frames: [right.frames[0]!, left.frames[1]!, right.frames[2]!] }]);
    const result = await evaluateBlindVisualCritic({ manifest, evidenceBaseDir: baseDir, originalPrompt,
      intent: { sourceRev }, experience, adapter: { modelId: "test", async evaluateBlindFrames() {
        return { ...response, observations: briefRequirements(originalPrompt).map(({id,text}, i) => ({
          sourceId: id, quote: text, kind: "action", status: "seen", observation: "Hatch moving",
          frames: (i ? [7,5,8] : [4,5,6]).map(n => "Frame " + n),
        })) };
      } },
    });
    expect(result.verdict.coverage?.items.map(t => t.status)).toEqual(["unobserved","unobserved"]);
    expect(result.gatePassed).toBe(false);
  });

  it("checks the two exposed forms and their spacing on the first review without grading geometry", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const originalPrompt = "Panel; clip; slide";
    const [panel, clip, movement] = briefRequirements(originalPrompt).map(({ id, text }) => ({
      sourceId: id, quote: text, kind: "subject", status: "seen", frames: ["Frame 5"],
      observation: "Crisp folded silhouette", during: "slide", aspect: "shape",
    }));
    const shapes = [{ ...panel, region: [.2,.3,.6,.6] }, { ...clip, region: [.55,.4,.7,.65] }];
    const clearance = { ...clip, kind: "visual", aspect: "contact", region: [.5,.4,.65,.55],
      observation: "A narrow intentional gap separates the two flat pieces" };
    const run = action("slide");
    const study = { version: 1, method: "depth-grid", partial: true, parts: shapes.map((s,i) => ({
      key: "p0000000" + i, bounds: s.region, cues: ["depth-switch","camera-linked"], share: .05,
      distance: .3, visibleTriangles: 3, dominantFace: .8, edgeShare: .2, priority: .7,
    })) };
    run.frames[1]!.partStudy = study;
    const review = (observations: unknown[]) => evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt, intent: { sourceRev }, experience: checked([run]),
      adapter: { modelId: "test", async evaluateBlindFrames(packet) {
        expect(packet.userPrompt).toContain('"inspectMeetingParts":true');
        expect(packet.userPrompt).not.toMatch(/depth-switch|camera-linked|p0000000/);
        return { ...response, observations: [...observations, {
          sourceId: movement!.sourceId, quote: "slide", kind: "action", status: "seen",
          frames: ["Frame 4","Frame 5","Frame 6"], observation: "The panel slides into place",
        }] };
      } },
    });
    expect((await review([...shapes, clearance])).gatePassed).toBe(true);
    expect((await review(shapes)).gatePassed).toBe(false);
    for (const index of [0,1]) {
      const hidden = shapes.map((s,i) => i !== index ? s : { sourceId: s.sourceId, quote: s.quote,
        kind: "context", status: "irrelevant", frames: [], observation: "Connective" });
      expect((await review([...hidden, clearance])).gatePassed).toBe(false);
    }
    expect((await review([shapes[0], { ...shapes[1], region: shapes[0]!.region }, clearance])).gatePassed).toBe(false);
  });

  it("keeps an exact control from the brief open when the only replay is a mapped diagnostic", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const originalPrompt = "折纸船。拉开风帆";
    const observations = goals.slice(0, 2).map(t => ({ ...t, kind: "subject", frames: ["Frame 1"] }));
    const mapped = { ...action("拉开风帆"), basis: "mapped", status: "insufficient" };
    const review = (kind: "context" | "subject") => evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt, intent: { sourceRev }, experience: checked([mapped]),
      adapter: { modelId: "test", async evaluateBlindFrames() {
        return { ...response, observations: [observations[0], {
          ...observations[1], kind, ...(kind === "context" ? { status: "irrelevant", frames: [] } : {}),
        }] };
      } },
    });
    for (const kind of ["context", "subject"] as const) {
      const result = await review(kind);
      expect(result.gatePassed).toBe(false);
      expect(result.verdict.coverage?.items.at(-1)).toMatchObject({
        quote: "拉开风帆", kind: "action", status: "unobserved",
      });
    }
  });

  it("does not interchange discrete and motion probes with the same wording in the same view", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const originalPrompt = "Unfold";
    const motion = action(originalPrompt);
    const instant = { ...motion, id: "alternate", mode: "discrete", planDigestHex: sha256Hex("tap"),
      frames: motion.frames.filter(f => f.role !== "peak") };
    const result = await evaluateBlindVisualCritic({
      manifest, evidenceBaseDir: baseDir, originalPrompt, intent: { sourceRev,
        catalog: [motion, instant].map(p => ({ quote: p.action, views: ["desktop"], mode: p.mode })) },
      experience: checked([{ ...motion, status: "insufficient" }, instant]),
      adapter: { modelId: "test", async evaluateBlindFrames() {
        return { ...response, observations: [{ sourceId: briefRequirements(originalPrompt)[0]!.id,
          quote: originalPrompt, kind: "action", frames: ["Frame 4", "Frame 5"], status: "seen",
          observation: "Panel is open" }] };
      } },
    });
    expect(result.gatePassed).toBe(false);
  });

  it("keeps unrecorded actions open beyond the replay allowance and fences expired reviews", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const originalPrompt = "Turn; Latch";
    const observations = briefRequirements(originalPrompt).map(({ id, text }) => ({
      sourceId: id, quote: text, kind: "subject", status: "seen", frames: ["Frame 1"],
      observation: "Button is visible on the panel",
    }));
    let live = true, count = 0;
    const review = (expire: boolean) => evaluateBlindVisualCritic({
      originalPrompt, intent: { sourceRev, current: () => live,
        catalog: ["Latch", "untrusted-author-text"].map(quote => ({ quote, views: ["desktop"] })) },
      manifest, evidenceBaseDir: baseDir, adapter: { modelId: "test", async evaluateBlindFrames(packet) {
        count++;
        expect(packet.userPrompt).not.toContain("untrusted-author-text");
        if (expire) live = false;
        return { ...response, observations };
      } },
    });
    const first = await review(false);
    expect(first.gatePassed).toBe(false);
    expect(first.verdict.coverage?.items.at(-1)).toMatchObject({ kind: "action", quote: "Latch", status: "unobserved" });
    expect((await review(true)).verdict.decision).toBe("pending_visual_review");
    expect((await review(false)).verdict.decision).toBe("pending_visual_review");
    expect(count).toBe(2);
  });

  it("does not transfer a desktop observation to a missing declared touch replay", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const originalPrompt = "Lift";
    const sourceId = briefRequirements(originalPrompt)[0]!.id;
    const observed = action("Lift");
    const check = (views: string[]) => evaluateBlindVisualCritic({
      originalPrompt, intent: { sourceRev, catalog: [{ quote: originalPrompt, views }] },
      manifest, evidenceBaseDir: baseDir, experience: checked([observed,
        { ...observed, viewportId: "mobile", status: "insufficient" }]),
      adapter: { modelId: "test", async evaluateBlindFrames() {
        return { ...response, observations: [{ sourceId, quote: originalPrompt, kind: "action",
          frames: ["Frame 4","Frame 5","Frame 6"], status: "seen", observation: "The platform rises" }] };
      } },
    });
    expect((await check(["desktop"])).gatePassed).toBe(true);
    const both = await check(["desktop","mobile"]);
    expect(both.gatePassed).toBe(false);
    expect(both.verdict.coverage?.items[0]?.observation).toContain("mobile");
  });

  it("keeps original slots, shares identical bytes, covers distinct actions and rejects phase drift", () => {
    const a = action("open"), b = action("close", 20);
    const shared = { ...b, frames: [a.frames[0]!, ...b.frames.slice(1)] };
    const samples = numberedActionFrames(Array(19).fill({ byteLength: 20 }), checked([a,
      { ...action("open", 30), viewportId: "mobile" }, shared]));
    expect(samples.map(s => s.slotLabel)).toEqual(["Frame 20","Frame 21","Frame 22","Frame 23","Frame 24"]);
    expect(samples.at(-1)?.sample.actionId).toBe(b.id);
    expect(numberedActionFrames([{ byteLength: 32 * 1024 * 1024 - 1 }], checked([a]))).toEqual([]);
    const compare = (other: CheckedAction) => matchedActionFrames(checked([a,b]), checked([other,b]), ["open","close"], 2);
    expect(compare(a).map(p => p.quote)).toEqual(["open","close"]);
    expect(compare({ ...a, planDigestHex: sha256Hex("other") })[0]?.quote).toBe("close");
    expect(compare({ ...a, frames: a.frames.map(f => ({ ...f, atMs: f.atMs + 60 })) })[0]?.quote).toBe("close");
  });

  it("keeps the main comparison intact and a losing action check vetoes the overall win", async () => {
    const a = await createVerifiedManifestFixture();
    const b = await createVerifiedManifestFixture({ artifactDigestHex: "b".repeat(64), colorOffset: 1 });
    const packets: BlindPairwiseComparisonPacket[] = [];
    const result = await compareCandidatesBlindAB({
      candidateAId: "private-a", candidateBId: "private-b", manifestA: a.manifest, manifestB: b.manifest,
      evidenceBaseDirA: a.baseDir, evidenceBaseDirB: b.baseDir, originalPrompt: "fold; stretch",
      actions: { baseline: checked([action("fold"), action("stretch",30)]),
        candidate: checked([action("fold",60),action("stretch",90)], b.manifest.artifactDigestHex),
        quotes: ["fold","stretch"], authorized: () => true },
      adapter: { modelId: "blind", approvedReviewGroups: true, async evaluateBlindFrames() { throw Error(); },
        async compareBlindPairwise(p) {
          packets.push(p);
          const left = p.presentedOrder[0] === (packets.length === 1 ? "B" : "A");
          return { winner: left ? "left" : "right", scoreDelta: left ? -5 : 5, rationale: "Contact" };
        } },
    });
    expect(result).toMatchObject({ ok: true, pairwise: { winner: "A" } });
    expect(packets.map(p => p.leftFrames.length)).toEqual([3,4]);
    expect(packets[1]!.userPrompt).not.toMatch(/private-|author-secret|planDigest|winner/);
    expect(packets[1]!.userPrompt.match(/peak/g)).toHaveLength(2);
  });

  it("discards a late supplemental win after the separate comparison permission expires", async () => {
    const a = await createVerifiedManifestFixture();
    const b = await createVerifiedManifestFixture({ artifactDigestHex: "b".repeat(64), colorOffset: 1 });
    let reads = 0;
    const result = await compareCandidatesBlindAB({
      candidateAId: "a", candidateBId: "b", manifestA: a.manifest, manifestB: b.manifest,
      evidenceBaseDirA: a.baseDir, evidenceBaseDirB: b.baseDir, originalPrompt: "fold", current: () => true,
      actions: { baseline: checked([action("fold")]), candidate: checked([action("fold", 40)], b.manifest.artifactDigestHex),
        quotes: ["fold"], authorized: () => reads < 2 },
      adapter: { modelId: "blind", approvedReviewGroups: true, async evaluateBlindFrames() { throw Error(); },
        async compareBlindPairwise(p) {
          reads++;
          const left = p.presentedOrder[0] === "B";
          return { winner: left ? "left" : "right", scoreDelta: left ? -5 : 5, rationale: "Sharper corner" };
        } },
    });
    expect(reads).toBe(2);
    expect(result.ok).toBe(false);
  });

  it("sends only overflow sequences on the remaining authorized read and never closes a revoked gap", async () => {
    const { baseDir, manifest } = await createVerifiedManifestFixture();
    const names = ["fold", "burn", "scatter", "stretch", "rise", "land", "restore"];
    const plans = names.map((n,i) => action(n, 10 + i*10));
    const long = names.join("; ");
    const originals = Array.from({ length: 12 }, (_, i) => ({ ...manifest.frames[i%3]!, id: "slot-" + i,
      relPath: "evidence/screen-" + i + ".png", sha256Hex: sha256Hex(makePng(90+i,50,70)) }));
    for (const [i,f] of originals.entries()) await writeFile(path.join(baseDir, f.relPath), makePng(90+i,50,70));
    const run = async (authorized: boolean, confirmed = true, drift = false, detail = false) => {
      const sizes: number[] = [];
      const result = await evaluateBlindVisualCritic({
        manifest: { ...manifest, frames: originals }, evidenceBaseDir: baseDir, originalPrompt: long,
        intent: { sourceRev, authorized: () => authorized && (!drift || sizes.length < 2) }, experience: checked(plans),
        adapter: { modelId: "review", approvedReviewGroups: confirmed, async evaluateBlindFrames(p) {
          sizes.push(p.frames.length);
          const extra = sizes.length === 2;
          const observations = briefRequirements(long).flatMap(({ text, id }, i) => {
            if (extra && i<4) return [];
            return [{ sourceId: id, quote: text, kind: "action", status: i<4 || extra ? "seen" : "unobserved",
              frames: i<4 || extra ? [13,14,15].map(k => "Frame " + (k+i*3)) : [], observation: "Matching transition visible" }];
          });
          if (!extra || !detail) return { ...response, observations };
          const target = observations.at(-1)!;
          expect(p.userPrompt).toContain('"inspectMeetingParts":true');
          return { ...response, observations: [...observations, ...["shape","shape","contact"].map((aspect,i) => ({
            ...target, kind: i ? "visual" : "subject", during: target.quote, aspect, frames: ["Frame 32"],
            region: [.1*i,.1,.4+.1*i,.5], observation: "Edges of the folding case line up.",
          }))] };
        } },
      });
      expect(result.verdict.coverage?.items).toHaveLength(detail ? 10 : 7);
      if (result.gatePassed) {
        const reopened = await evaluateBlindVisualCritic({
          manifest: { ...manifest, frames: originals }, evidenceBaseDir: baseDir, originalPrompt: long,
          intent: { sourceRev }, experience: checked(plans), savedVerdict: result.verdict,
          adapter: { modelId: "review", async evaluateBlindFrames() { throw Error("unexpected read"); } },
        });
        expect(reopened.reusedVerdict).toBe(true);
        expect(reopened.gatePassed).toBe(true);
      }
      return { sizes, passed: result.gatePassed };
    };
    expect(await run(true)).toEqual({ sizes: [24,9], passed: true });
    expect(await run(false)).toEqual({ sizes: [24], passed: false });
    expect(await run(true, false)).toEqual({ sizes: [24], passed: false });
    expect(await run(true, true, true)).toEqual({ sizes: [24,9], passed: false });
    plans.at(-1)!.frames[1]!.partStudy = { version: 1, method: "depth-grid", partial: false,
      parts: [0,1].map(i => ({ key: "p8000000" + i, bounds: [.1*i,.1,.4+.1*i,.5], share: .02,
        cues: ["camera-linked","depth-switch"], distance: 1, visibleTriangles: 5, dominantFace: .6,
        edgeShare: .2, priority: .6 })) };
    expect(await run(true)).toEqual({ sizes: [24,9], passed: false });
    expect(await run(true, true, false, true)).toEqual({ sizes: [24,9], passed: true });
  });
});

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
    const interrupted = await evaluateBlindVisualCritic({ ...input, reuseOnly: true,
      savedVerdict: { ...result.verdict, artifactDigestHex: "1".repeat(64) } });
    expect(interrupted.verdict.decision).toBe("pending_visual_review");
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

  it("sends original action pixels on all three devices ahead of passive or alternate views", async () => {
    const { manifest, baseDir, base64ByIndex } = await createDual16FrameFixture("d".repeat(64), 5);
    const original = [...manifest.frames];
    // Unrelated names and interleaving must not determine which pixels reach the model.
    const order = [2, 3, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 4, 5, 0, 1];
    manifest.frames = order.map(i => original[i]!);
    for (const [index, kind, cameraLabel] of [[8, "clean_frame", "gameplay-action"], [9, "hud_frame", "hud-action"]] as const) {
      Object.assign(original[index]!, { id: "mobile-landscape-view-" + index, kind, cameraLabel });
    }
    const requests: string[] = [];
    const adapter = createOpenAiCompatibleVisualCriticAdapter({
      modelId: "fixture", apiKey: "fixture", baseUrl: "https://offline.invalid/v1",
      fetchImpl: async (_url, init) => {
        requests.push(String(init?.body));
        return Response.json({ choices: [{ message: { content: JSON.stringify({
          dimensionScores: makeAllDimensionScores(91), overallScore: 91, minCriticalScore: 91, decision: "visual_passed",
          confidence: 0.93, defects: [], unmetUserRequirements: [],
        }) } }] });
      },
    });
    const input = { manifest, evidenceBaseDir: baseDir, originalPrompt: "Shape a vase", adapter, maxFrames: 6,
      requiredActionViews: ["desktop", "mobile", "mobile-landscape"] as const };
    expect((await evaluateBlindVisualCritic(input)).gatePassed).toBe(true);
    const parts = JSON.parse(requests[0]!).messages[1].content;
    const sent = parts.flatMap((p: { image_url?: { url: string } }) => p.image_url ? [p.image_url.url.split(",")[1]] : []);
    expect(new Set(sent)).toEqual(new Set([0, 1, 4, 5, 8, 9].map(i => base64ByIndex[i])));
    expect(parts[0].text).toContain("mobile-landscape");
    for (const bad of [
      { ...input, manifest: { ...manifest, frames: [original[0]!] } },
      { ...input, manifest: { ...manifest, frames: [original[2]!, original[3]!] } },
      { ...input, experience: { artifactDigestHex: "b".repeat(64) } as CheckedExperience },
    ]) {
      expect((await evaluateBlindVisualCritic(bad)).verdict.decision).toBe("pending_visual_review");
    }
    expect(requests).toHaveLength(1);
  });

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
    const compare = (binding: { seed?: number; artifactDigestHex?: string } = {}) => compareCandidatesBlindAB({
      candidateAId: "a", candidateBId: "b", playback: [plan, { ...plan, ...binding }],
      manifestA: a.manifest, manifestB: b.manifest, evidenceBaseDirA: a.baseDir, evidenceBaseDirB: b.baseDir,
      originalPrompt: "An interactive scene", adapter: { modelId: "judge", async evaluateBlindFrames() { return {}; },
        async compareBlindPairwise() { calls++; return { winner: "tie", scoreDelta: 0, rationale: "Similar" }; } },
    });
    b.manifest.frames[5]!.tick++;
    expect((await compare()).ok).toBe(true);
    expect((await compare({ artifactDigestHex: a.manifest.artifactDigestHex })).ok).toBe(false);
    expect((await compare({ seed: b.manifest.seed + 1 })).ok).toBe(false);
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
    expect(countRefusal).toMatchObject({ ok: false, failure: "evidence_invalid", failureKind: "pairing_mismatch" });
  });

  it("replays G2 Round 2 cross-round A/B manifest pairing under identical multi-step experienceProbe while still rejecting pathological drift, fake pairings, tampering, and revoked auth", async () => {
    const g2Probe = {
      action: "射击",
      expected: "举枪开火后耗弹，近处守卫中弹，松开右键回到腰射",
      metric: { name: "kills", equals: 1 },
      desktop: [{
        type: "chord" as const,
        codes: ["MouseRight" as const, "MouseLeft" as const],
        at: { x: 0.5, y: 0.5 },
        downMs: [0, 250],
        upMs: [790, 524],
        holdMs: 790,
      }],
      mobile: [
        { type: "tap" as const, at: { x: 0.875, y: 0.704 }, holdMs: 240 },
        { type: "tap" as const, at: { x: 0.83, y: 0.796 }, holdMs: 414 },
        { type: "tap" as const, at: { x: 0.875, y: 0.704 }, holdMs: 160 },
      ],
    };
    const buildG2Manifest = async (
      artifactDigestHex: string,
      traceDigest: string,
      colorSeed: number,
      ticks: {
        desktopCleanAction: number;
        mobileCleanAction: number;
        desktopHudPlaying: number;
        mobileHudPlaying: number;
        desktopHudAction: number;
        mobileHudAction: number;
        desktopBeforeInput: number;
        mobileBeforeInput: number;
      },
    ) => {
      const baseDir = await mkdtemp(path.join(os.tmpdir(), "pm-g2-r2-ab-"));
      tempDirs.push(baseDir);
      const framesDir = path.join(baseDir, "evidence", "frames");
      await mkdir(framesDir, { recursive: true });
      const specs = [
        { id: "desktop-1280-720-webgl2-0-desktop-clean-action", kind: "clean_frame" as const, cameraLabel: "gameplay-action", tick: ticks.desktopCleanAction },
        { id: "mobile-390-844-webgl2-0-mobile-clean-action", kind: "clean_frame" as const, cameraLabel: "gameplay-action", tick: ticks.mobileCleanAction },
        { id: "desktop-1280-720-webgl2-1-desktop-hud-playing", kind: "hud_frame" as const, cameraLabel: "hud-playing", tick: ticks.desktopHudPlaying },
        { id: "mobile-390-844-webgl2-1-mobile-hud-playing", kind: "hud_frame" as const, cameraLabel: "hud-playing", tick: ticks.mobileHudPlaying },
        { id: "desktop-1280-720-webgl2-2-desktop-hud-action", kind: "hud_frame" as const, cameraLabel: "hud-action", tick: ticks.desktopHudAction },
        { id: "mobile-390-844-webgl2-2-mobile-hud-action", kind: "hud_frame" as const, cameraLabel: "hud-action", tick: ticks.mobileHudAction },
        { id: "desktop-1280-720-webgl2-3-desktop-burst-before-input", kind: "burst_frame" as const, cameraLabel: "gameplay-before-input", tick: ticks.desktopBeforeInput },
        { id: "mobile-390-844-webgl2-3-mobile-burst-before-input", kind: "burst_frame" as const, cameraLabel: "gameplay-before-input", tick: ticks.mobileBeforeInput },
      ];
      const frames: VisualReviewEvidenceManifest["frames"] = [];
      const base64ByIndex: string[] = [];
      for (const [i, spec] of specs.entries()) {
        const png = makePng((colorSeed + i * 19) % 250, (40 + i * 13) % 250, (80 + i * 11) % 250);
        const relPath = `evidence/frames/g2-${i}.png`;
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
        backend: "webgl2",
        viewport: { id: "desktop", width: 1280, height: 720, dpr: 1 },
        exposure: 1,
        qualityTier: "high-desktop",
        inputTraceDigest: traceDigest,
        frames,
        createdAt: "2026-12-20T00:00:00.000Z",
      };
      return { baseDir, manifest, base64ByIndex };
    };

    // Exact G2 v1 manifest ticks vs realistic Round 2 cross-build tick drift (> 18 ticks, within verified probe window).
    const v1 = await buildG2Manifest("1".repeat(64), "a".repeat(64), 10, {
      desktopCleanAction: 53,
      mobileCleanAction: 5,
      desktopHudPlaying: 143,
      mobileHudPlaying: 163,
      desktopHudAction: 67,
      mobileHudAction: 78,
      desktopBeforeInput: 1,
      mobileBeforeInput: 0,
    });
    const r2 = await buildG2Manifest("2".repeat(64), "b".repeat(64), 120, {
      desktopCleanAction: 29,  // delta 24 (would have failed old RESPONSE_WINDOW_TICKS=18)
      mobileCleanAction: 41,   // delta 36 (bestMotion picked later tap peak inside 3-tap probe)
      desktopHudPlaying: 168,  // delta 25 (wall-clock idle control drain over 2390ms)
      mobileHudPlaying: 134,   // delta 29 (wall-clock idle control drain over 2714ms)
      desktopHudAction: 91,    // delta 24
      mobileHudAction: 103,    // delta 25
      desktopBeforeInput: 2,   // delta 1 (pre-input stays tight)
      mobileBeforeInput: 1,    // delta 1
    });

    const playback = [
      { startSceneId: "main", experienceProbe: g2Probe },
      { startSceneId: "main", experienceProbe: structuredClone(g2Probe) },
    ] as const;

    const capturedOrders: string[][] = [];
    const adapter: VisualCriticModelAdapter = {
      modelId: "g2-r2-ab",
      async evaluateBlindFrames() { return {}; },
      async compareBlindPairwise(packet) {
        capturedOrders.push([...packet.leftFrames.map(f => f.base64), ...packet.rightFrames.map(f => f.base64)]);
        const leftIsB = packet.presentedOrder[0] === "B";
        return { winner: leftIsB ? "left" : "right", scoreDelta: leftIsB ? -11 : 11, rationale: "Round 2 wins." };
      },
    };

    const forward = await compareCandidatesBlindAB({
      candidateAId: "rev-1",
      candidateBId: "round-2",
      manifestA: v1.manifest,
      manifestB: r2.manifest,
      evidenceBaseDirA: v1.baseDir,
      evidenceBaseDirB: r2.baseDir,
      playback,
      originalPrompt: "写实 3D 第一人称雨夜海港任务",
      orderSeed: "g2-r2-forward",
      adapter,
    });
    expect(forward).toMatchObject({ ok: true, pairwise: { winner: "B", scoreDelta: 11 } });

    // Strict A/B symmetry: swapping A and B selects the exact same 4 paired action slots [0, 1, 4, 5].
    const reversed = await compareCandidatesBlindAB({
      candidateAId: "round-2",
      candidateBId: "rev-1",
      manifestA: r2.manifest,
      manifestB: v1.manifest,
      evidenceBaseDirA: r2.baseDir,
      evidenceBaseDirB: v1.baseDir,
      playback,
      originalPrompt: "写实 3D 第一人称雨夜海港任务",
      orderSeed: "g2-r2-forward",
      adapter,
    });
    expect(reversed.ok).toBe(true);
    const selectedFromV1 = [0, 1, 4, 5].map(idx => v1.base64ByIndex[idx]!);
    const selectedFromR2 = [0, 1, 4, 5].map(idx => r2.base64ByIndex[idx]!);
    expect(new Set(capturedOrders[0])).toEqual(new Set([...selectedFromV1, ...selectedFromR2]));
    expect(new Set(capturedOrders[1])).toEqual(new Set([...selectedFromV1, ...selectedFromR2]));

    // A new trace gives no license to shift an unnamed phase, rename its role,
    // substitute a landscape frame for portrait or reuse a different renderer.
    const compareChange = (index: number, change: Partial<VisualReviewEvidenceManifest["frames"][number]>) => {
      const a = structuredClone(v1.manifest);
      const b = structuredClone(r2.manifest);
      if (index === 2) {
        for (const m of [a, b]) m.frames[index]!.id = "desktop-1280-720-webgl2-1-desktop-unused";
        b.frames[index]!.tick = a.frames[index]!.tick;
      }
      Object.assign(b.frames[index]!, change);
      return compareCandidatesBlindAB({
        candidateAId: "a", candidateBId: "b", manifestA: a, manifestB: b,
        evidenceBaseDirA: v1.baseDir, evidenceBaseDirB: r2.baseDir, playback,
        originalPrompt: "Compare scenes", adapter,
      });
    };
    expect(await compareChange(2, { tick: 144 })).toMatchObject({ ok: false, failureKind: "pairing_mismatch" });
    expect(await compareChange(2, { id: "desktop-1280-720-webgl2-1-desktop-detail" })).toMatchObject({ ok: false });
    expect(await compareChange(1, { id: "mobile-390-844-webgl2-0-mobile-landscape-clean-action" })).toMatchObject({ ok: false });
    expect(await compareChange(1, { id: "mobile-390-844-webgpu-0-mobile-clean-action" })).toMatchObject({ ok: false });
    expect(capturedOrders).toHaveLength(2);

    // Counterexample 1: pathological action drift (+600 ticks) -> pairing_mismatch refusal!
    const hugeDrift = structuredClone(r2.manifest);
    hugeDrift.frames[5]!.tick += 600;
    expect(await compareCandidatesBlindAB({
      candidateAId: "rev-1", candidateBId: "round-2", manifestA: v1.manifest, manifestB: hugeDrift,
      evidenceBaseDirA: v1.baseDir, evidenceBaseDirB: r2.baseDir, playback, originalPrompt: "写实 3D 任务", adapter,
    })).toMatchObject({ ok: false, failure: "evidence_invalid", failureKind: "pairing_mismatch" });

    // Counterexample 2: pre-input frame drifting into action window (+25 ticks >= 18) -> pairing_mismatch refusal!
    const preInputDrift = structuredClone(r2.manifest);
    preInputDrift.frames[6]!.tick += 25;
    expect(await compareCandidatesBlindAB({
      candidateAId: "rev-1", candidateBId: "round-2", manifestA: v1.manifest, manifestB: preInputDrift,
      evidenceBaseDirA: v1.baseDir, evidenceBaseDirB: r2.baseDir, playback, originalPrompt: "写实 3D 任务", adapter,
    })).toMatchObject({ ok: false, failure: "evidence_invalid", failureKind: "pairing_mismatch" });

    // Counterexample 3: cross-viewport / wrong-phase fake pairing -> pairing_mismatch refusal!
    const wrongInnerViewport = structuredClone(r2.manifest);
    wrongInnerViewport.frames[4]!.id = wrongInnerViewport.frames[4]!.id.replace("desktop-hud-action", "mobile-hud-action");
    expect(await compareCandidatesBlindAB({
      candidateAId: "rev-1", candidateBId: "round-2", manifestA: v1.manifest, manifestB: wrongInnerViewport,
      evidenceBaseDirA: v1.baseDir, evidenceBaseDirB: r2.baseDir, playback, originalPrompt: "写实 3D 任务", adapter,
    })).toMatchObject({ ok: false, failure: "evidence_invalid", failureKind: "pairing_mismatch" });

    const wrongPhase = structuredClone(r2.manifest);
    wrongPhase.frames[4]!.id = wrongPhase.frames[4]!.id.replace("desktop-hud-action", "desktop-hud-playing");
    expect(await compareCandidatesBlindAB({
      candidateAId: "rev-1", candidateBId: "round-2", manifestA: v1.manifest, manifestB: wrongPhase,
      evidenceBaseDirA: v1.baseDir, evidenceBaseDirB: r2.baseDir, playback, originalPrompt: "写实 3D 任务", adapter,
    })).toMatchObject({ ok: false, failure: "evidence_invalid", failureKind: "pairing_mismatch" });

    // Counterexample 4: tampered unselected frame on disk -> fatal evidence_integrity refusal!
    await writeFile(path.join(r2.baseDir, r2.manifest.frames[2]!.relPath), makePng(255, 0, 255));
    expect(await compareCandidatesBlindAB({
      candidateAId: "rev-1", candidateBId: "round-2", manifestA: v1.manifest, manifestB: r2.manifest,
      evidenceBaseDirA: v1.baseDir, evidenceBaseDirB: r2.baseDir, playback, originalPrompt: "写实 3D 任务", adapter,
    })).toMatchObject({ ok: false, failure: "evidence_invalid", failureKind: "evidence_integrity" });

    // A simultaneous mismatch must not turn a corrupt proof into a retryable round.
    expect(await compareChange(0, { tick: 800 })).toMatchObject({ ok: false, failureKind: "evidence_integrity" });

    // Counterexample 5: authorization revocation -> fatal non-pairing refusal!
    const r2Fresh = await buildG2Manifest("3".repeat(64), "c".repeat(64), 140, {
      desktopCleanAction: 40, mobileCleanAction: 20, desktopHudPlaying: 150, mobileHudPlaying: 155,
      desktopHudAction: 70, mobileHudAction: 80, desktopBeforeInput: 1, mobileBeforeInput: 0,
    });
    const revoked = await compareCandidatesBlindAB({
      candidateAId: "rev-1", candidateBId: "round-2", manifestA: v1.manifest, manifestB: r2Fresh.manifest,
      evidenceBaseDirA: v1.baseDir, evidenceBaseDirB: r2Fresh.baseDir, playback, originalPrompt: "写实 3D 任务",
      current: () => false,
      adapter,
    });
    expect(revoked).toMatchObject({ ok: false, reason: "Comparison authorization expired" });
    expect(revoked.ok === false && revoked.failureKind).toBeUndefined();
  });
});
