import { expect, it } from "vitest";
import { ActionProbesSchema, ExperienceReviewRequestSchema, PlaytestEvidenceSchema } from "./index.js";

const digest = "d".repeat(64);

it("separates the design catalog from bounded host batches and rejects extra work without an outcome", () => {
  const catalog = Array.from({ length: 100 }, (_, i) => ({
    id: "tile-" + i, action: "Set tile " + i, expected: "Placed",
    desktop: [{ type: "key", code: "KeyT" }], observeMs: 200,
    outcome: { metric: "tile", operator: "eq", value: i },
  }));
  expect(ActionProbesSchema.parse(catalog)).toHaveLength(100);
  const first = catalog.slice(0, 6), more = catalog.slice(6, 12), last = catalog.slice(12, 18);
  const request = { audio: "unavailable", intent: "Place tiles", actionProbes: first };
  expect(ExperienceReviewRequestSchema.safeParse({ ...request, actionBatches: [more, last] }).success).toBe(true);
  for (const patch of [
    { actionProbes: catalog }, { actionBatches: [more, last, [catalog[18]]] },
    { actionBatches: [[first[0]]] }, { actionBatches: [more.map(p => ({ ...p, observeMs: 5000 }))] },
    // The default key holds add 90 ms on each dispatch. Ignoring them
    // would admit 25,320 ms of supplemental scheduling under a 24 s cap.
    { actionBatches: [more, last].map(batch => batch.map(p => ({ ...p, observeMs: 900 }))) },
    { actionBatches: [[{ ...more[0], outcome: undefined }]] },
    { actionBatches: [more, last.map(p => ({ ...p, mobile: [{ type: "tap", at: { target: "t" } }] }))] },
    { actionBatches: [more], intent: undefined }, { actionProbes: undefined, actionBatches: [more] },
  ]) expect(ExperienceReviewRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false);
});
const evidence = {
  evidenceId: "test", artifactDigestHex: digest, testSuiteVersion: "test", seed: 42, startSceneId: "main",
  hookDetected: true, verificationLevel: "failed", promotable: false, assertions: [], contactSheetPaths: [],
  consoleErrors: [], pageErrors: [], durationMs: 1, createdAt: new Date().toISOString(),
  environments: [{ browserName: "chromium", browserVersion: "1", gpuBackend: "unknown", renderMode: "unknown",
    webgl2Available: false, viewportId: "desktop", viewportWidth: 800, viewportHeight: 600 }],
  experienceProbe: { action: "choose", expected: "commit", desktop: [{ type: "key", code: "Space" }],
    mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }] },
};
const view = {
  viewportId: "desktop", width: 800, height: 600, action: "choose", expected: "commit",
  frames: [], inputs: [], audio: { status: "unavailable", windows: [], tracks: [] },
  findings: [{ aspect: "choice", status: "insufficient", observation: "One route", suggestion: "Try another" }],
};
const review = { version: 1, artifactDigestHex: digest, seed: 42, sceneId: "main", views: [view] };

it("binds optional review evidence without changing the original verdict", () => {
  const legacy = PlaytestEvidenceSchema.parse(evidence);
  expect(PlaytestEvidenceSchema.parse({ ...evidence, experienceReview: review }))
    .toEqual({ ...legacy, experienceReview: review });
  for (const changes of [
    { artifactDigestHex: "a".repeat(64) }, { seed: 43 }, { sceneId: "other" }, { views: [view, view] },
    { views: [{ ...view, action: "else" }] }, { views: [{ ...view, height: 601 }] },
    { views: [{ ...view, audio: { ...view.audio, status: "captured" } }] },
  ]) expect(PlaytestEvidenceSchema.safeParse({ ...evidence, experienceReview: { ...review, ...changes } }).success).toBe(false);
});

it("never assumes audio permission from missing or extraneous fields", () => {
  for (const value of [undefined, {}, { audio: true }, { audio: "capture", deviceId: "input" }]) {
    expect(ExperienceReviewRequestSchema.safeParse(value).success).toBe(false);
  }
});
