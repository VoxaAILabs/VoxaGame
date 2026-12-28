import { expect, it } from "vitest";
import { ExperienceProbeSchema, GameplayRuleSchema } from "./creative.js";
import { directionProbe, directionFeedback, directionInputsMatch, INPUT_OUTCOME } from "./play-direction.js";
import { boundGameplayContrast, summarizeGameplayRule } from "./gameplay-rule.js";
import { PlaytestEvidenceSchema, hasPlayableCheckpointEvidence, type PlaytestEvidence } from "./playtest.js";

const design = {
  creatorRequest: "Wait for the signal. Early moves are rejected.",
  experienceProbe: ExperienceProbeSchema.parse({
    action: "move", expected: "advance", metric: { name: "result", equals: 1 },
    desktop: [{ type: "key", code: "KeyE" }, { type: "key", code: "Space" }],
    mobile: [{ type: "tap", at: { target: "signal" } }, { type: "tap", at: { target: "move" } }],
  }),
  gameplayRule: GameplayRuleSchema.parse({
    kind: "contrast", quote: "Early moves are rejected", path: "omit-first", expected: "stay",
    metric: { name: "result", equals: -1 }, finalState: { name: "score", equals: 0 },
  }),
};
const contrast = boundGameplayContrast(design)!;
const sourceRev = "a".repeat(64), artifactDigestHex = "b".repeat(64);
const viewports = ["desktop", "mobile"];
const binding = { design, sourceRev, artifactDigestHex, viewports };
const createdAt = "2026-01-01T00:00:00.000Z";

function evidence() {
  return PlaytestEvidenceSchema.parse({
    evidenceId: "e", artifactDigestHex, testSuiteVersion: "1", seed: 1, startSceneId: "main", createdAt,
    verificationTrack: "full_gate", hookDetected: true, verificationLevel: "failed", promotable: false,
    pageErrors: [], consoleErrors: [], durationMs: 700, needsFullShipCheck: true,
    experienceProbe: design.experienceProbe, regressionProbes: [contrast],
    qualityAssessment: { schemaVersion: 1, artifactDigestHex, suiteVersion: "1", createdAt, archetypeId: "custom-3d-runtime",
      renderBackend: "webgpu", tier: "unverified", score0to10: 6, rejectionReasons: ["Missing audio"],
      checks: [{ id: "audio_responsiveness", name: "audio", required: true, passed: false, score: 0, detail: "Missing audio" }] },
    environments: viewports.map(viewportId => ({ viewportId, viewportWidth: 800, viewportHeight: 600,
      browserName: "chromium", browserVersion: "test", gpuBackend: "webgl2", renderMode: "hardware", webgl2Available: true })),
    assertions: viewports.flatMap(viewportId => ["real_input_moves_player", "representative_action_replayed", "regression_probes_replayed"]
      .map(id => ({ id, name: id, mandatory: true, passed: true, tick: 12, viewportId, screenshotPath: viewportId + "-" + id }))),
    contactSheetPaths: viewports.flatMap(id => [id + "-representative_action_replayed", id + "-regression_probes_replayed"]),
    experienceReview: { version: 1, seed: 1, sceneId: "main", artifactDigestHex, sourceRev,
      views: viewports.map(viewportId => ({
        viewportId, width: 800, height: 600, action: "move", expected: "advance", alternative: contrast.action,
        audio: { status: "unavailable", windows: [], tracks: [] },
        findings: [{ aspect: "audio", status: "insufficient", observation: "missing", suggestion: "check" }],
        inputs: ["primary", "alternative"].flatMap(run => (run === "primary" ? ["KeyE", "Space"] : ["Space"])
          .map((code, step) => ({ run, step, control: viewportId === "desktop" ? code : "touch", atMs: step * 10 }))),
        frames: ["primary", "alternative"].flatMap(run => ["before", run === "primary" ? "after" : "alternative"]
          .map((role, i) => ({ run, role, path: run + i + ".png", sha256Hex: String(i).repeat(64),
            atMs: i * 40, uncertaintyMs: 2, tick: i + 1, phase: "playing", changedFraction: i * 0.1, events: [],
            changes: i ? [{ name: "result", from: 0, to: run === "primary" ? 1 : -1 }] : [] }))),
      })) },
  });
}

it("checks every chord and simultaneous touch without treating a repeat as the missing press", () => {
  const [desktop, mobile] = evidence().experienceReview!.views;
  const chord = [{ type: "chord" as const, codes: ["Space", "KeyE"] }];
  const touches = [{ type: "multiTap" as const, points: [{ target: "a" }, { target: "b" }] }];
  for (const [view, path] of [[desktop!, chord], [mobile!, touches]] as const) {
    expect(directionInputsMatch(view, "primary", path)).toBe(false);
    view.inputs[1]!.step = 0;
    expect(directionInputsMatch(view, "primary", path)).toBe(true);
    view.inputs[1]!.atMs = 99;
    expect(directionInputsMatch(view, "primary", path)).toBe(false);
  }
});

it("delivers scoped comparison feedback without requiring an author hypothesis or changing an open rule", () => {
  const ev = evidence();
  const view = ev.experienceReview!.views[0]!;
  const open = { ...design, gameplayRule: { kind: "open" as const } };
  view.findings.push({ aspect: "choice", status: "observed", suggestion: "Keep valid solutions.",
    observation: INPUT_OUTCOME + ' KeyE → Space vs Space. Same reported outcome for "result" 1 vs 1.' });
  const before = structuredClone(ev);
  const feedback = directionFeedback(open, ev);
  expect(feedback).toContain('Same reported outcome for "result" 1 vs 1');
  expect(feedback).toContain("Engineering checks do not establish play depth");
  expect(feedback).toContain("Preserve intentional shortcuts");
  expect(feedback).toContain("mobile · input comparison unverified");
  expect(summarizeGameplayRule(ev, { ...binding, design: open }).status).toBe("open");
  expect(ev).toEqual(before);
  for (const change of [
    (e: PlaytestEvidence) => { e.experienceReview!.views[0]!.inputs.shift(); },
    (e: PlaytestEvidence) => { e.experienceReview!.views[0]!.inputs.pop(); },
    (e: PlaytestEvidence) => { e.experienceReview!.views[0]!.width++; },
    (e: PlaytestEvidence) => { e.experienceReview!.seed++; },
    (e: PlaytestEvidence) => { e.experienceReview!.artifactDigestHex = sourceRev; },
    (e: PlaytestEvidence) => { delete e.experienceReview; },
  ]) {
    const stale = structuredClone(ev);
    change(stale);
    expect(directionFeedback(open, stale)).not.toContain("Same reported outcome");
  }
});

it("explains matched gameplay on a failed quality gate without changing eligibility", () => {
  const ev = evidence();
  const before = structuredClone(ev);
  expect(summarizeGameplayRule(ev, binding)).toMatchObject({
    status: "pending", detail: expect.stringMatching(/Both gameplay paths matched.*blocked by audio_responsiveness/),
  });
  expect(ev).toEqual(before);
  expect(hasPlayableCheckpointEvidence(ev)).toBe(false);
});

it("withholds the positive observation for partial, mismatched or uncorroborated runs", () => {
  const cases: ((ev: PlaytestEvidence) => void)[] = [
    e => { delete e.experienceReview; }, e => { delete e.experienceReview!.sourceRev; },
    e => { e.experienceReview!.sourceRev = "c".repeat(64); }, e => { e.experienceReview!.seed++; },
    e => { e.qualityAssessment!.suiteVersion = "2"; }, e => { e.qualityAssessment!.artifactDigestHex = sourceRev; },
    e => { e.experienceReview!.views.pop(); }, e => { e.experienceReview!.views[1]!.inputs.pop(); },
    e => { e.experienceReview!.views[0]!.inputs[0]!.control = "KeyZ"; },
    e => { e.experienceReview!.views[0]!.inputs[1]!.atMs = 100; },
    e => { e.experienceReview!.views[1]!.frames[0]!.phase = "menu"; },
    e => { e.experienceReview!.views[0]!.frames[3]!.sha256Hex = "0".repeat(64); },
    e => { e.experienceReview!.views[1]!.frames[3]!.tick = null; },
    e => { e.experienceReview!.views[1]!.frames[3]!.changes[0]!.from = null; },
    e => { e.experienceReview!.views[1]!.frames[3]!.changes.push({ name: "score", from: 0, to: 1 }); },
    e => { e.experienceReview!.views[1]!.frames[1]!.changes = []; },
    e => { e.regressionProbes![0]!.metric!.equals = 1; }, e => { e.contactSheetPaths.shift(); },
    e => { e.assertions.pop(); }, e => { e.assertions[0]!.passed = false; }, e => { e.pageErrors.push("fault"); },
  ];
  for (const change of cases) {
    const ev = evidence();
    change(ev);
    const result = summarizeGameplayRule(ev, binding);
    expect(result.status).toBe("pending");
    expect(result.detail).not.toContain("matched");
  }
});

it("keeps the author's differential outside the creator rule, including touch and landscape paths", () => {
  const playDirection = { aim: "discovery", chosen: "select then move", over: "hold to fill", keep: "ripple", compare: "omit-last" as const };
  const primary = design.experienceProbe;
  const sample = { ...design, playDirection, experienceProbe: { ...primary, "mobile-landscape": [...primary.mobile].reverse() } };
  const before = structuredClone(sample);
  const path = directionProbe(sample)!;
  expect(path.desktop).toEqual(primary.desktop.slice(0, 1));
  expect(path.mobile).toEqual(primary.mobile.slice(0, 1));
  expect(path["mobile-landscape"]).toEqual(primary.mobile.slice(1));
  expect(path.metric).toBeUndefined();
  expect(boundGameplayContrast(sample)).toEqual(boundGameplayContrast(before));
  expect(sample).toEqual(before);
  expect(directionProbe({ ...sample, playDirection: { ...playDirection, compare: "repeat-first" } })?.desktop)
    .toEqual([primary.desktop[0], primary.desktop[0]]);
  const tap = { ...sample, experienceProbe: { ...primary, desktop: primary.desktop.slice(0, 1) } };
  expect(directionProbe(tap)).toBeUndefined();
  expect(directionFeedback(tap, evidence())).toContain("No alternate path comparison.");
  expect(directionFeedback(tap, evidence())).toContain("include it in the main path");
  expect(directionProbe({ ...tap, playDirection: { ...playDirection, compare: undefined } })).toBeUndefined();
  const quick = { ...sample, playDirection: { ...playDirection, compare: "quick" as const } };
  expect(directionProbe(quick)).toBeUndefined();
  const held = ExperienceProbeSchema.parse({ ...primary, desktop: [{ type: "key", code: "Space", holdMs: 300 }],
    mobile: [{ type: "tap", at: { target: "bar" }, holdMs: 500 }] });
  expect(directionProbe({ ...quick, experienceProbe: held })).toMatchObject({
    desktop: [{ holdMs: 30 }], mobile: [{ holdMs: 30 }],
  });
  expect(directionProbe({ ...sample, experienceProbe: { ...primary, desktop: [...primary.desktop,
    { type: "wait", until: { condition: { operator: "eq", metric: "result", value: 1 }, timeoutMs: 500 } }] } })).toBeUndefined();
});
