import { expect, it } from "vitest";
import { createCreationJobReceipt } from "../../director/creation-job.js";
import { creationMediaPolicy, type PlaytestEvidence, type CreatorMediaPolicy } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { experienceReviewOptions, missingControlReview, reviewMatchesRequest } from "./experience-review.js";
import type { OpenProjectSession } from "../types.js";
import { relocateVerifiedPlaytestEvidence } from "./playtest-evidence.js";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodePngRgba } from "@pressmake/core";

const goal = "Create an expressive experience";
function options(policy?: CreatorMediaPolicy, light = false) {
  const receipt = createCreationJobReceipt({ originalPrompt: goal, projectId: "one", depthMode: light ? "fast-prototype" : "deep-aaa" });
  return experienceReviewOptions({
    project: { projectId: "one", mediaPolicy: policy },
    activeCreationJob: { manager: { getReceipt: () => receipt } },
  } as unknown as OpenProjectSession).experienceReviewRequest;
}

it("defaults to no recording and respects silence, missing grants and light work", () => {
  expect(options(undefined, true)).toBeUndefined();
  expect(options()?.audio).toBe("unavailable");
  expect(options(creationMediaPolicy("Keep the game silent."))?.audio).toBe("silent-intent");
  expect(options(creationMediaPolicy(goal))).toMatchObject({ intent: goal, audio: "measure" });
});

it("requests a missing control comparison only for a capable executor and an applicable probe", () => {
  const base = {
    desktop: [{ type: "key", code: "KeyK" }], mobile: [{ type: "tap", at: { target: "select" } }],
    metric: { name: "selected", equals: true },
  };
  const needs = (probe: unknown, findings: unknown[] = [], supported = true, viewportId = "desktop") =>
    missingControlReview({ experienceProbe: probe, environments: [{ viewportId }],
      experienceReview: { views: [{ viewportId, findings }] } } as unknown as PlaytestEvidence, supported);
  expect(needs(base)).toBe(true);
  expect(needs(base, [], false)).toBe(false);
  expect(needs(base, [], true, "mobile")).toBe(false);
  expect(needs({ ...base, metric: undefined })).toBe(false);
  expect(needs({ ...base, mobile: [{ type: "tap", at: { x: 0.2, y: 0.3 } }] })).toBe(false);
  expect(needs({ ...base, desktop: [{ type: "chord", codes: ["ShiftLeft", "KeyK"] }] })).toBe(true);
  expect(needs(base, [{ aspect: "concurrency", status: "concern" }])).toBe(false);
});

it("rejects cached review after revocation, timing drift, path escape, changed scene or wrong bytes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "experience-relocate-"));
  try {
    const media = encodePngRgba({ width: 1, height: 1, rgba: new Uint8Array([5, 4, 3, 255]) });
    const hash = sha256Hex(media);
    const ref = { path: "evidence/experience-123/" + hash + ".png", sha256Hex: hash };
    const evidenceDir = path.join(root, "evidence");
    await mkdir(path.dirname(path.join(root, ref.path)), { recursive: true });
    await writeFile(path.join(root, ref.path), media);
    const expectation = { action: "Act", expected: "Response" };
    const artifactDigestHex = "c".repeat(64);
    const data = {
      evidenceId: "ev-testing", artifactDigestHex, seed: 1, startSceneId: "test", testSuiteVersion: "test",
      verificationLevel: "gameplay_verified", verificationTrack: "full_gate", hookDetected: true,
      promotable: true, contactSheetPaths: [ref.path], consoleErrors: [], pageErrors: [], durationMs: 40,
      assertions: [{ id: "boot_no_errors", viewportId: "desktop", name: "Boot", mandatory: true, passed: true }],
      createdAt: new Date().toISOString(), environments: [{ browserName: "chromium", browserVersion: "1",
        viewportId: "desktop", viewportWidth: 800, viewportHeight: 600, webgl2Available: true, gpuBackend: "test", renderMode: "hardware" }],
      experienceProbe: { ...expectation, desktop: [{ type: "key", code: "Space", holdMs: 30 }],
        mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 } }] },
      experienceReview: { version: 1, seed: 1, sceneId: "test", artifactDigestHex,
        intentDigestHex: sha256Hex(goal), views: [{ ...expectation, viewportId: "desktop", width: 800, height: 600,
          inputs: [{ run: "primary", atMs: 0, step: 0, control: "Space" }],
          frames: [{ ...ref, role: "before", atMs: -1, uncertaintyMs: 0, run: "primary", phase: null,
            tick: 1, changedFraction: null, changes: [], events: [] }],
          audio: { status: "measured", windows: [{ channel: 0, atMs: 0, durationMs: 20, peak: 0.2, rms: 0.1,
            gapMs: 0, crossings: 1 }], tracks: [] },
          findings: [{ aspect: "feedback", status: "insufficient", observation: "No follow-up", suggestion: "Replay" }],
        }] },
    };
    const request = options(creationMediaPolicy(goal))!;
    const evidence = data as unknown as PlaytestEvidence;
    const relocate = (currentReview: () => typeof request | undefined) => relocateVerifiedPlaytestEvidence({
      artifactDigestHex, evidence, evidenceBaseDir: root, evidenceDir, origEvidenceDir: evidenceDir,
      testSuiteVersion: "test", seed: 1, startSceneId: "test", profileFingerprint: "{}",
    }, path.join(root, "next"), root, { currentReview });
    expect(reviewMatchesRequest(evidence, request)).toBe(true);
    expect(await relocate(() => options())).toBeNull();
    let first = true;
    expect(await relocate(() => { if (first) { first = false; return request; } return options(); })).toBeNull();
    const frame = data.experienceReview.views[0]!.frames[0]!;
    frame.atMs = 1;
    expect(reviewMatchesRequest(evidence, request)).toBe(false);
    frame.atMs = -1;
    data.experienceReview.sceneId = "other";
    expect(reviewMatchesRequest(evidence, request)).toBe(false);
    data.experienceReview.sceneId = "test";
    frame.path = "../outside.png";
    expect(await relocate(() => request)).toBeNull();
    frame.path = ref.path;
    await writeFile(path.join(root, ref.path), "changed");
    expect(await relocate(() => request)).toBeNull();
    await writeFile(path.join(root, ref.path), media);
    const accepted = await relocate(() => request);
    expect(accepted).not.toBeNull();
    expect(await readFile(path.join(root, accepted!.experienceReview!.views[0]!.frames[0]!.path))).toEqual(media);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
