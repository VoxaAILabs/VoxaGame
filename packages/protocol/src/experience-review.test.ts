import { expect, it } from "vitest";
import { ExperienceReviewRequestSchema, PlaytestEvidenceSchema } from "./index.js";

const digest = "d".repeat(64);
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
