import {
  creationMediaPolicy, replayPath, type ExperienceProbe, type PlaytestEvidence, type ReplaySample,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { expect, it } from "vitest";
import { currentEditBase, editBaseline, editReplayFeedback, priorAction } from "./edit-replay.js";

const probe: ExperienceProbe = {
  desktop: [{ type: "key", code: "KeyF" }], mobile: [{ type: "tap", at: { x: 0.3, y: 0.5 } }],
  action: "Fold once", expected: "Closed", metric: { name: "folded", equals: true },
};
const a = "a".repeat(64), b = "b".repeat(64), build = "c".repeat(64);

function proof(sourceRev: string, value = true) {
  const row: ReplaySample = {
    viewportId: "desktop", width: 800, height: 600, fromTick: 2, toTick: 9,
    pathDigest: sha256Hex(replayPath(probe, "desktop")), controlsDigest: sha256Hex("KeyF"),
    metrics: [{ name: "folded", from: false, to: value }, { name: "edges", from: 0, to: sourceRev === a ? 4 : 7 },
      { name: "angle", from: 0, to: sourceRev === a ? 0.3 : 0.8 }],
    objects: ["paper"], events: [],
  };
  const artifactDigestHex = sourceRev === a ? "d".repeat(64) : build;
  return {
    experienceProbe: structuredClone(probe), artifactDigestHex, evidenceId: sourceRev.slice(0, 12), startSceneId: "art",
    seed: 19, testSuiteVersion: "1", verificationTrack: "full_gate", verificationLevel: "gameplay_verified",
    promotable: true, pageErrors: [], consoleErrors: [],
    environments: [{ viewportId: "desktop", viewportWidth: 800, viewportHeight: 600 }],
    assertions: ["real_input_moves_player", "representative_action_replayed"].map(id =>
      ({ id, viewportId: "desktop", mandatory: true, passed: true })),
    experienceReview: {
      seed: 19, sourceRev, sceneId: "art", artifactDigestHex, intentDigestHex: sha256Hex("A fold"),
      samples: [row], views: [{ viewportId: "desktop", action: probe.action, expected: probe.expected, width: 800, height: 600,
        inputs: [{ run: "primary", control: "KeyF", atMs: 0, step: 0 }], findings: [{ aspect: "feedback", status: "observed" }],
        frames: [{ run: "primary", role: "before", tick: 2, phase: "playing", sha256Hex: a },
          { run: "primary", role: "after", tick: 9, atMs: 100, uncertaintyMs: 2, sha256Hex: b,
            changedFraction: 0.2, changes: row.metrics, events: [] }],
      }],
    },
  } as unknown as PlaytestEvidence;
}

function setup() {
  const old = proof(a);
  const sync = { previewRev: 4, casVersion: 9 };
  const revision = { projectId: "p", revision: 4, sourceRev: a, artifactDigestHex: old.artifactDigestHex, evidenceId: old.evidenceId };
  const ctx = { project: { projectId: "p", mediaPolicy: creationMediaPolicy("Fold") }, ledger: {
    getProjectSyncState: () => sync, getRevision: () => revision, getEvidence: () => old,
    getProjectPolicy: () => ({ expectedSuiteVersion: "1", profile: { viewports: [{ id: "desktop", width: 800, height: 600 }] } }),
  } } as unknown as Parameters<typeof editBaseline>[0];
  const base = editBaseline(ctx)!;
  return { ctx, sync, revision, old, base, compare: (next: PlaytestEvidence) => editReplayFeedback(base, next, b, build) };
}

it("retains the old declared transition and shared discrete changes without judging trajectories or wording", () => {
  const { base, compare } = setup();
  expect(priorAction(base, { ...probe, action: "New wording" }, true)?.metrics).toEqual(["edges"]);
  const same = compare(proof(b));
  expect(same.detail).toContain("desktop replayed");
  expect(same.detail).toContain('["edges",0,4,7]');
  expect(same.detail).not.toContain("angle");
  expect(same.notice).toBeUndefined();
  const mismatch = proof(b, false);
  expect(compare(mismatch).detail).toContain("disagree");
  mismatch.assertions[1]!.passed = false;
  const changed = compare(mismatch);
  expect(changed.detail).toContain('["folded",false,true,false,false]');
  expect(changed.notice).toContain("第 4 版");
  expect(changed.notice).not.toMatch(/folded|edges|KeyF/);
});

it("uses only the bound old path after a remap, and never promotes a weak observation", () => {
  const { base, compare } = setup();
  const next = proof(b, false);
  next.experienceProbe!.desktop = [{ type: "key", code: "KeyE" }];
  const request = priorAction(base, next.experienceProbe, true)!;
  expect(request.probe.desktop).toEqual(probe.desktop);
  expect(compare(next).detail).toContain("unverified");
  const review = next.experienceReview!;
  review.prior = { sourceRev: a, evidenceId: base.evidence.evidenceId, samples: review.samples! };
  expect(compare(next).detail).toContain("desktop changed");
  review.prior.evidenceId = "other";
  expect(compare(next).detail).toContain("unverified");
  review.prior.evidenceId = base.evidence.evidenceId;
  review.prior.samples[0]!.controlsDigest = b;
  expect(compare(next).detail).toContain("unverified");
  const legacy = proof(b);
  delete legacy.experienceReview!.samples;
  delete legacy.experienceReview!.sourceRev;
  const past = compare(legacy);
  expect(past.detail).toContain("legacy press samples only");
  expect(past.detail).toContain('["edges",0,4,7]');
  expect(past.detail).toContain("unverified");
});

it("rejects retired branches, stale checks, missing controls, incomplete state and mismatched verification scopes", () => {
  const { ctx, base, sync, old, compare } = setup();
  for (const change of [
    (ev: PlaytestEvidence) => { ev.experienceReview!.views[0]!.inputs.length = 0; },
    (ev: PlaytestEvidence) => { ev.experienceReview!.samples![0]!.metrics.shift(); },
    (ev: PlaytestEvidence) => { ev.experienceReview!.samples![0]!.pathDigest = a; },
    (ev: PlaytestEvidence) => { ev.experienceReview!.samples![0]!.toTick = 125; },
    (ev: PlaytestEvidence) => { ev.experienceReview!.sourceRev = a; },
    (ev: PlaytestEvidence) => { ev.environments[0]!.viewportHeight++; },
    (ev: PlaytestEvidence) => { ev.seed++; },
    (ev: PlaytestEvidence) => { ev.startSceneId = "intro"; },
    (ev: PlaytestEvidence) => { ev.artifactDigestHex = a; },
    (ev: PlaytestEvidence) => { ev.testSuiteVersion = "2"; },
    (ev: PlaytestEvidence) => { ev.verificationTrack = "fast_tweak"; },
  ]) {
    const next = proof(b, false);
    change(next);
    expect(compare(next).detail).toMatch(/unverified/i);
  }
  sync.casVersion++;
  expect(currentEditBase(ctx, base)).toBe(false);
  sync.previewRev++;
  expect(editBaseline(ctx)).toBeUndefined();
  sync.previewRev--;
  old.experienceReview!.sourceRev = b;
  expect(editBaseline(ctx)).toBeUndefined();
});
