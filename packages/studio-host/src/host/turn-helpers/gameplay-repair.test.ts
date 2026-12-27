import { expect, it } from "vitest";
import { buildPlaytestProfileWithDesignProbes } from "@pressmake/core";
import {
  DesignConstraintsSchema, PlaytestEvidenceSchema, type PlaytestEvidence,
} from "@pressmake/protocol";
import { measureGameplayRepair } from "./gameplay-repair.js";

const design = DesignConstraintsSchema.parse({
  schemaVersion: 1, gameTitle: "Switch", engineId: "phaser-2d", creatorRequest: "Only the selected channel receives the pulse",
  coreFantasy: "Route a signal", coreLoop: "Choose and transmit", keyChoices: ["channel"], lockedRules: [],
  visualDirection: { palette: [], camera: "fixed", readabilityHierarchy: ["lights"], uiSafeZones: "edges" },
  audioDirection: { mood: "silent" },
  experienceProbe: {
    action: "transmit", expected: "pulse", metric: { name: "result", equals: 1 },
    desktop: [{ type: "key", code: "KeyE" }, { type: "key", code: "Space" }],
    mobile: [{ type: "tap", at: { target: "switch" } }, { type: "tap", at: { target: "fire" } }],
  },
  gameplayRule: { kind: "contrast", quote: "Only the selected channel", path: "omit-first",
    expected: "routing error", metric: { name: "result", equals: -1 } },
});
const baselineDigest = "a".repeat(64), candidateDigest = "b".repeat(64);
const profile = buildPlaytestProfileWithDesignProbes({
  engineId: "phaser-2d", requiresWebGL: false, requiresPressMakeHook: true, bootTimeoutMs: 5000,
  defaultSeed: 42, defaultSceneId: "main", mandatoryAssertions: ["real_input_moves_player"],
  viewports: [{ id: "desktop", width: 1280, height: 720, hasTouch: false, isMobile: false },
    { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true }],
}, design);

function observation(evidenceId: string, success: boolean) {
  return PlaytestEvidenceSchema.parse({
    evidenceId, testSuiteVersion: "1.1.0", artifactDigestHex: success ? candidateDigest : baselineDigest,
    startSceneId: "main", seed: 42, verificationTrack: "full_gate", hookDetected: true, promotable: success,
    verificationLevel: success ? "gameplay_verified" : "failed", needsFullShipCheck: !success,
    experienceProbe: design.experienceProbe, regressionProbes: profile.regressionProbes,
    environments: profile.viewports.map(({ id, width, height }) => ({
      browserName: "chromium", browserVersion: "test", gpuBackend: "webgl2", renderMode: "hardware",
      viewportId: id, viewportWidth: width, viewportHeight: height, webgl2Available: true,
    })),
    assertions: profile.viewports.flatMap(({ id: viewportId }) =>
      ["real_input_moves_player", "representative_action_replayed", "regression_probes_replayed"].map(id => ({
        id, viewportId, name: id, tick: 18, mandatory: true, passed: success || id !== "regression_probes_replayed",
        screenshotPath: viewportId + ".png", message: success ? "observed" :
          '0/1 locked regression probes passed; failed: [#1 "Only the selected channel"] result transitioned 0 → 1; required a transition to -1',
      }))),
    contactSheetPaths: ["desktop.png", "mobile.png"], consoleErrors: [], pageErrors: [], durationMs: 20,
    createdAt: new Date().toISOString(),
  });
}

it("requires a measured old mismatch and two independent full passes with the same probe, scene and seed", () => {
  const baseline = observation("before", false), candidate = observation("after", true), confirm = observation("repeat", true);
  const trial = { baseline, candidate, confirm, baselineDigest, candidateDigest, baselineSource: "1".repeat(64),
    candidateSource: "2".repeat(64), design, profile, suite: "1.1.0" };
  expect(measureGameplayRepair(trial)).toBe("Only the selected channel");
  for (const patch of [
    { confirm: candidate }, { confirm: { ...confirm, seed: 43 } }, { candidateSource: trial.baselineSource },
    { baseline: { ...baseline, regressionProbes: [] } }, { candidate: { ...candidate, promotable: false } },
    { baseline: { ...baseline, artifactDigestHex: candidateDigest } },
    { baseline: { ...baseline, environments: baseline.environments.map(e => ({ ...e, viewportWidth: 600 })) } },
    { baseline: { ...baseline, assertions: baseline.assertions.map(a => ({ ...a, message: "missing" })) } },
    { baseline: { ...baseline, assertions: baseline.assertions.map(a => ({ ...a, message: a.message?.replace("0 → 1", "undefined → 1") })) } },
    { confirm: { ...confirm, verificationTrack: "fast_tweak" as const } },
    { confirm: { ...confirm, assertions: confirm.assertions.filter(a => a.viewportId !== "mobile") } },
    { confirm: { ...confirm, pageErrors: ["failure"] } },
  ] satisfies Array<Partial<{ baseline: PlaytestEvidence; candidate: PlaytestEvidence; confirm: PlaytestEvidence; candidateSource: string }>>) {
    expect(measureGameplayRepair({ ...trial, ...patch })).toBeUndefined();
  }
});

it("uses the same editable hypothesis, paired samples and full device coverage for a private handoff", async () => {
  const { directionGain } = await import("./direction-repair.js");
  const { directionProbe, DIRECTION_OBSERVATION } = await import("@pressmake/protocol");
  const { createGameplayGuard } = await import("@pressmake/core");
  const directed = DesignConstraintsSchema.parse({ ...design, gameplayRule: { kind: "open" },
    playDirection: { aim: "deliberation", chosen: "select then transmit", over: "auto-send",
      keep: "pulse reaches the receiver", compare: "omit-last" } });
  const alt = directionProbe(directed)!;
  const sample = (fixed: boolean) => {
    const sourceRev = (fixed ? "2" : "1").repeat(64);
    const ev = observation(fixed ? "after" : "before", true);
    const artifactDigestHex = fixed ? candidateDigest : baselineDigest;
    const evidence = PlaytestEvidenceSchema.parse({ ...ev, artifactDigestHex, regressionProbes: [],
      assertions: [...ev.assertions, ...profile.viewports.map(view => ({ viewportId: view.id,
        id: "restart_resets_state_cleanly", name: "restart", mandatory: true, passed: true }))],
      experienceReview: { version: 1, artifactDigestHex, sourceRev, seed: ev.seed, sceneId: ev.startSceneId,
        intentDigestHex: "c".repeat(64), views: profile.viewports.map(view => ({
          viewportId: view.id, width: view.width, height: view.height, action: "transmit", expected: "pulse",
          alternative: alt.action, audio: { status: "unavailable", tracks: [], windows: [] },
          inputs: ["primary", "alternative"].flatMap(run => (run === "primary" ? ["KeyE", "Space"] : ["KeyE"])
            .map((key, step) => ({ run, step, control: view.id === "desktop" ? key : "touch", atMs: step * 160 }))),
          frames: ["primary", "alternative"].flatMap(run => ["before", "during", run === "primary" ? "after" : "alternative"]
            .map((role, n) => ({ run, role, path: run + n + ".png", sha256Hex: String(n).repeat(64),
              atMs: n * 190 - 10, uncertaintyMs: 5, tick: n * 10, phase: "playing", changedFraction: n * 0.12, events: [],
              changes: n ? [{ name: "result", from: 0, to: run === "primary" || !fixed ? 1 : -1 }] : [] }))),
          findings: [{ aspect: "feedback", status: "observed", observation: "state changed", suggestion: "inspect" },
            { aspect: "skip", status: fixed ? "observed" : "concern", observation: DIRECTION_OBSERVATION + " " + alt.action,
              suggestion: "check the choice" }],
        })) },
    });
    return { sourceRev, design: directed, evidence };
  };
  const a = sample(false), b = sample(true);
  expect(directionGain(a, b)).toBe(true);
  // A revisable comparison needs no exclusive creator rule. Missing fields in
  // a later design should invalidate the comparison without aborting review.
  const noRule = structuredClone(directed);
  delete noRule.gameplayRule;
  expect(directionGain({ ...a, design: noRule }, { ...b, design: noRule })).toBe(true);
  expect(directionGain(a, { ...b, design: noRule })).toBe(false);
  for (const mutate of [
    (x: typeof b) => { delete x.design.playDirection; },
    (x: typeof b) => { delete x.design.experienceProbe; },
    (x: typeof b) => { x.evidence.experienceReview!.views.pop(); },
    (x: typeof b) => { x.evidence.experienceReview!.views[0]!.inputs.pop(); },
    (x: typeof b) => { x.evidence.experienceReview!.views[0]!.inputs[1]!.control = "KeyX"; },
    (x: typeof b) => { x.evidence.experienceReview!.views[1]!.inputs.at(-1)!.control = "MouseLeft"; },
    (x: typeof b) => { x.evidence.experienceReview!.views[1]!.frames.at(-1)!.changes[0]!.to = 1; },
    // A legacy "observed" finding can describe a different endpoint even
    // though the alternative already succeeded and then returned to rest.
    (x: typeof b) => {
      const frames = x.evidence.experienceReview!.views[1]!.frames;
      frames.find(f => f.run === "alternative" && f.role === "during")!.changes[0]!.to = 1;
      frames.at(-1)!.changes = [];
    },
    (x: typeof b) => { x.evidence.experienceReview!.views[0]!.frames.length = 0; },
    (x: typeof b) => { x.evidence.experienceReview!.views[1]!.findings[1]!.status = "insufficient"; },
    (x: typeof b) => { x.evidence.experienceReview!.sourceRev = a.sourceRev; },
    (x: typeof b) => { x.evidence.seed++; },
    (x: typeof b) => { x.design.playDirection!.compare = "quick"; },
    (x: typeof b) => { x.evidence.needsFullShipCheck = true; },
    (x: typeof b) => { x.evidence.experienceProbe!.metric!.equals = 2; },
  ]) {
    const candidate = structuredClone(b);
    mutate(candidate);
    expect(directionGain(a, candidate)).toBe(false);
  }
  const revised = structuredClone(directed);
  delete revised.playDirection;
  revised.experienceProbe!.desktop.shift();
  expect(() => createGameplayGuard(directed)(revised)).not.toThrow();
  expect(() => createGameplayGuard(design)(revised)).toThrow(/Preserve the creator rule/);
});

it("keeps local restoration separate from edits, model repairs and unbound selections", async () => {
  const { localRepairRequested } = await import("./apply-repair.js");
  const base = {
    projectId: "lamp", projectSessionId: "80dd2977-bd28-47b0-af16-82b08c147091",
    expectedRevision: 1, expectedCasVersion: 1, gameplayRepairSourceRev: "b".repeat(64),
    prompt: "Retest and save the repair locally", verificationTrack: "full_gate" as const, maxAiRepairRounds: 0,
  };
  expect(localRepairRequested(base)).toBe(false);
  const request = { ...base, applyVerifiedRepair: true as const };
  expect(localRepairRequested(request)).toBe(true);
  expect(localRepairRequested({ ...request, prompt: "在本机重测并保存修复稿" })).toBe(true);
  for (const extra of [{ stageScreenshotDataUrl: "pixels" }, { prompt: "And change the colors" }, { maxAiRepairRounds: 1 },
    { approvedPlanId: "plan" }, { verificationTrack: "auto" as const }, { gameplayRepairSourceRev: undefined },
    { projectSessionId: undefined }, { authorizedRuleChangeIds: ["rule"] }]) {
    expect(() => localRepairRequested({ ...request, ...extra })).toThrow(/repair alone/);
  }
});
