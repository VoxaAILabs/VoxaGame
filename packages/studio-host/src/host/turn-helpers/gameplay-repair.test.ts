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
