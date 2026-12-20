import { crc32, deflateSync } from "node:zlib";
import { expect, it } from "vitest";
import { failureFixtures, starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import { VisualCriticDimensionIdSchema, type VisualCriticVerdict } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { digest, reviewCandidate, runAuthorLease, type ActionRun, type PlaytestTarget, type Review } from "../../src/author/index.js";
import { harness, now, play, write } from "./support.js";

const width = 160, height = 90;
function chunk(type: string, data: Buffer) {
  const result = Buffer.alloc(12 + data.length);
  result.writeUInt32BE(data.length);
  result.write(type, 4);
  data.copy(result, 8);
  result.writeUInt32BE(crc32(result.subarray(4, -4)), result.length - 4);
  return result;
}
// Real PNG pixels, including a no-input run with independent background motion.
function image(y: number, tick: number, color: number) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const raw = Buffer.alloc(height * (width * 3 + 1));
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const i = row * (width * 3 + 1) + col * 3 + 1;
      const inside = col >= 50 && col < 80 && row >= y && row < y + 24;
      raw[i] = inside ? color : 40 + tick;
      raw[i + 1] = inside ? 180 : 32 + row;
      raw[i + 2] = inside ? 12 : 75 + col;
    }
  }
  return Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const hash = digest("artifact");
const target: PlaytestTarget = { request: play, projectId: "draft1", jobId: "job1", revision: 2,
  sourceManifestDigest: digest("source"), bestRevisionId: 1 };

function actionRun(baseline: boolean): ActionRun {
  const revision = baseline ? 1 : 2;
  const artifactDigest = baseline ? starterManifests[0].artifactDigest : hash;
  const buildId = "build" + revision;
  const identity = { authority: "device_diagnostic" as const, buildId, artifactDigest, revision,
    jobId: baseline ? "oldjob" : "job1", generation: 1, mountId: "mount" + revision,
    viewport: { width, height }, seed: play.seed, actionId: play.actionId };
  const captures = (["before", "peak", "after", "no_input"] as const).map((phase, index) => {
    const tick = [0, 3, 6, 3][index]!;
    const png = image([62, 10, 34, 62][index]!, tick, baseline ? 170 : 235);
    return { png, frame: { ...identity, phase, tick, atMs: tick * 20, frameDigest: sha256Hex(png),
      source: "same_render_frame" as const } };
  });
  const score = baseline ? 80 : 88;
  const verdict: VisualCriticVerdict = {
    reviewVersion: 1, artifactDigestHex: artifactDigest, evidenceManifestHash: digest([buildId]), reviewerModelId: "critic",
    blindIsolationVerified: true, dimensionScores: VisualCriticDimensionIdSchema.options.map(dimension =>
      ({ dimension, score, rationale: "Measured action clarity" })),
    overallScore: score, minCriticalScore: score, defects: [], unmetUserRequirements: [], confidence: 0.98,
    decision: "visual_passed", reviewedAtIso: now, pairwise: { candidateAId: "a", candidateBId: "b",
      presentedOrder: ["B", "A"], winner: "B", scoreDelta: 8, rationale: "Clearer takeoff" },
  };
  return {
    build: { projectId: "draft1", revision, buildId, artifactDigest, kind: "preview", status: "sealed",
      sourceManifestDigest: baseline ? digest("old") : target.sourceManifestDigest, compilerDigest: hash,
      dependencyLock: hash, runtimeVersion: "1", overlayDigest: hash, publishConfigDigest: hash, policyVersion: "1" },
    mount: { mountId: identity.mountId, generation: 1, jobId: identity.jobId },
    diagnostic: { ...identity, hitTarget: true, inputObserved: true, foreground: true, audible: true,
      result: "observed", frameDigests: captures.map(c => c.frame.frameDigest) },
    captures, verdict,
    performance: { environments: (["desktop", "mobile"] as const).map(viewportId => ({
      viewportId, viewportWidth: viewportId === "desktop" ? width : 390, viewportHeight: viewportId === "desktop" ? height : 844,
      browserName: "chromium", browserVersion: "156", webgl2Available: true, renderMode: "hardware",
      gpuBackend: "metal", gameplayCanvasBackend: "webgl2",
      frameTiming: { source: "webgl-default-draw", firstSceneFrameMs: 410, frameCount: 180, steadyIntervals: 170,
        steadyP50Ms: 16, steadyP95Ms: 17, steadyP99Ms: 18, over50ms: 0 },
    })) },
    action: { id: play.actionId, action: "Jump", expected: "The fox leaves the roof", viewportId: "desktop",
      width, height, mode: "motion", basis: "declared", status: "observed", reason: "Jumped", planDigestHex: digest("jump"),
      inputs: [{ step: 0, control: "Space", down: true, atMs: 0 }, { step: 0, control: "Space", down: false, atMs: 60 }],
      frames: captures.slice(0, 3).map(({ frame }, i) => ({
        path: "capture-" + i + ".png", sha256Hex: frame.frameDigest, role: (["before", "peak", "after"] as const)[i]!,
        atMs: frame.atMs - 10, uncertaintyMs: 1, tick: frame.tick, phase: frame.phase,
        changedFraction: i === 0 ? 0 : 1, changes: [],
      })), idleCompared: true, captures: 4, elapsedMs: 120,
      diagnostics: { outcome: "confirmed", transition: "distinct", result: "distinct", contactVisibility: "unverified" } },
  };
}

function review(): Review {
  return { baseline: actionRun(true), candidate: actionRun(false), gates: {
    artifactDigest: hash, customized: true, goalFeedback: true, terminal: "completed", replayed: true,
    audioPassed: true, audioRequired: true, contactPassed: true, gameplayHardGatePassed: true,
    performanceHardGatePassed: true, hardConstraintsRegressed: false,
  } };
}

it("adopts only a blind win with verified paired actions and compatible hardware cadence", () => {
  expect(reviewCandidate(target, review(), [])).toBe("improved");
  expect(reviewCandidate({ ...target, bestRevisionId: null }, review(), [])).toBe("first_playable");
});

it("keeps menu-only, unchanged, failed replay and unverified first versions private", () => {
  const initial = { ...target, bestRevisionId: null };
  for (const patch of [{ customized: false }, { goalFeedback: false }, { terminal: "missing" as const },
    { replayed: false }, { gameplayHardGatePassed: false }, { contactPassed: false }, { audioPassed: false }]) {
    const input = review();
    Object.assign(input.gates, patch);
    expect(reviewCandidate(initial, input, [])).toBe("private");
  }
});

const regressions: Record<string, (r: Review) => void> = {
  loss: r => { r.candidate.verdict!.pairwise!.winner = "A"; },
  tie: r => { r.candidate.verdict!.pairwise!.winner = "tie"; },
  unverified: r => { delete r.candidate.verdict; },
  no_input: r => { r.candidate.diagnostic.inputObserved = failureFixtures.fakeAnimation.inputObserved; },
  no_edges: r => { r.candidate.action.inputs = []; },
  mismatch: r => { r.candidate.action.planDigestHex = digest("other"); },
  mount: r => { r.candidate.mount.generation++; },
  time: r => { r.candidate.captures[1]!.frame.atMs += 2; },
  timing: r => { r.candidate.performance.environments[0]!.frameTiming!.steadyP95Ms = 55; },
  viewport: r => { r.candidate.diagnostic.viewport.height++; },
  idle_motion: r => {
    const [active, idle] = [r.candidate.captures[1]!, r.candidate.captures[3]!];
    idle.png = active.png;
    idle.frame.frameDigest = active.frame.frameDigest;
    r.candidate.diagnostic.frameDigests[3] = idle.frame.frameDigest;
  },
  mixed_source: r => { r.candidate.build.sourceManifestDigest = digest("different"); },
  silent: r => { r.candidate.diagnostic.audible = false; },
  missing: r => { r.candidate.captures.pop(); },
  pixel_tampering: r => { r.candidate.captures[1]!.png = image(45, 3, 180); },
  wrong_seed: r => { r.candidate.diagnostic.seed = "other"; },
  soft_renderer: r => { r.candidate.performance.environments[0]!.renderMode = "software"; },
};
for (const [name, mutate] of Object.entries(regressions)) it("retains bestRevisionId on " + name, async () => {
  const original = review();
  const h = harness(undefined, 1);
  h.commands.push(write, play);
  const waiting = await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  if (waiting.stage !== "waiting_playtest") throw Error();
  original.candidate.build.sourceManifestDigest = waiting.target.sourceManifestDigest;
  expect(reviewCandidate(waiting.target, original, [])).toBe("improved");
  mutate(original);
  const result = await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "review", review: original }));
  expect(result).toEqual({ stage: "done", decision: "private", bestRevisionId: 1 });
  expect(h.lease.project.bestRevision).toBe(1);
  expect(h.commits.some(c => c.adopt)).toBe(false);
});

for (const prior of [null, 1]) it("advances a verified private revision from " + (prior ?? "a fresh project"), async () => {
  const h = harness(undefined, prior);
  h.commands.push(write, play);
  const waiting = await runAuthorLease(h.launcher, h.runtime(), h.snapshot());
  if (waiting.stage !== "waiting_playtest") throw Error();
  const input = review();
  if (prior === null) delete input.baseline;
  input.candidate.build.sourceManifestDigest = waiting.target.sourceManifestDigest;
  const result = await runAuthorLease(h.launcher, h.runtime(), h.reclaim({ kind: "review", review: input }));
  expect(result).toEqual({ stage: "done", decision: prior === null ? "first_playable" : "improved", bestRevisionId: 2 });
  expect(h.commits.at(-1)!.adopt).toEqual({ expectedBest: prior, revision: 2 });
});
