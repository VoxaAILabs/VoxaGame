import { expect, it } from "vitest";
import type { BehaviorSummary } from "@pressmake/playtest/kernel";
import type { OpenProjectSession } from "../types.js";
import { candidateFrameTimings } from "./playtest-evidence.js";
import { candidateBehavior } from "./candidate-build.js";

it("retains observed submission percentiles and distinguishes missing browser samples", () => {
  const frameTiming = { source: "webgpu-submit" as const, firstSceneFrameMs: 240, frameCount: 61,
    steadyIntervals: 50, steadyP50Ms: 16, steadyP95Ms: 24, steadyP99Ms: 30, over50ms: 0 };
  const timings = candidateFrameTimings({ environments: [{
    viewportId: "mobile-landscape", viewportWidth: 844, viewportHeight: 390,
    browserName: "test", browserVersion: "1", webgl2Available: true,
    gpuBackend: "webgpu", renderMode: "hardware", frameTiming,
  }] });
  expect(timings[0]).toMatchObject({ frameTiming, actionCadence: null, idleCadence: null, viewport: "mobile-landscape" });
});

it("compares only aligned samples in one project workspace and rejects mismatched artifact metadata", () => {
  const ctx = {} as OpenProjectSession;
  const sample: BehaviorSummary = {
    artifactDigestHex: "a", inputDigest: "tap", viewport: { id: "mobile", width: 390, height: 844 },
    seed: 0, sceneId: "board", deliveryTick: 9, matchedTicks: 12, firstFeedbackTicks: 2, firstFeedbackMs: 34,
    stateChangeCount: 2, idleChangeCount: 1, differentFromIdleCount: 1, frameIntervals: 20,
    rafP50Ms: 16, rafP95Ms: 22, rafP99Ms: 28,
  };
  const observe = (workspace: string, value: BehaviorSummary, artifact = value.artifactDigestHex) =>
    candidateBehavior(ctx, workspace, artifact, { behaviorSummaries: [value] });
  expect(observe("p", sample, "bad")).toEqual({});
  expect(observe("p", sample)).toMatchObject({ behaviorDeltas: [] });
  const candidate = { ...sample, artifactDigestHex: "b", firstFeedbackMs: 17, rafP99Ms: 31 };
  expect(observe("q", candidate)).toMatchObject({ behaviorDeltas: [] });
  expect(observe("p", { ...candidate, seed: 2 })).toMatchObject({ behaviorDeltas: [] });
  expect(observe("p", candidate)).toMatchObject({
    behaviorDeltas: [{ baselineArtifact: "a", candidateArtifact: "b", firstFeedbackMs: -17, rafP99Ms: 3 }],
  });
});
