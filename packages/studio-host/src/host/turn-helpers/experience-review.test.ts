import { expect, it } from "vitest";
import { createCreationJobReceipt } from "../../director/creation-job.js";
import { creationMediaPolicy, REFINEMENT_IMAGE_TARGET, type ActionProbe, type PlaytestEvidence, type CreatorMediaPolicy } from "@pressmake/protocol";
import { actionPlanDigest, actionReviewDigest } from "@pressmake/playtest/kernel";
import { sha256Hex } from "@pressmake/protocol/node";
import { appendExperienceImages, experienceReviewOptions, missingControlReview, readExperience, reviewMatchesRequest, selectActionBatches } from "./experience-review.js";
import type { OpenProjectSession } from "../types.js";
import { relocateVerifiedPlaytestEvidence } from "./playtest-evidence.js";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { encodePngRgba } from "@pressmake/core";

const goal = "Create an expressive experience";
it("prefers confirmed targets, limits extra actions and permits a focused later request from the same design", () => {
  const catalog = Array.from({ length: 128 }, (_, i): ActionProbe => ({
    id: "tile-" + i, action: "Set tile [" + i + "]", expected: "Placed",
    desktop: [{ type: "key", code: "KeyT" }], observeMs: 200,
    outcome: { metric: "tile", operator: "eq", value: i },
  }));
  const intent = catalog.slice(0,-1).map(p => p.action).join(", ");
  const focus = catalog[127]!;
  const selected = selectActionBatches(catalog, intent, { approvedVisualSources: [focus.action],
    visualTargets: [{ kind: "subject", quote: "tile", during: focus.action }] });
  expect(selected.actionProbes?.[0]?.id).toBe(focus.id);
  expect(selected.actionBatches?.flat()).toHaveLength(12);
  expect(selectActionBatches(catalog, "Unrelated").actionProbes).toEqual(catalog.slice(0,6));
  expect(selectActionBatches(catalog, "Unrelated").actionBatches).toBeUndefined();
  expect(selectActionBatches(catalog, intent, {}, [focus.id, "missing", "tile-99", "tile-99"]))
    .toEqual({ actionProbes: [catalog[99]] });
  const single = catalog.slice(0, 6);
  expect(selectActionBatches(single, intent, { pendingActionQuotes: [single[5]!.action] }).actionProbes)
    .toEqual([single[5], ...single.slice(0, 5)]);
  expect(selectActionBatches(single, intent).actionProbes).toEqual(single);
  const repeated = catalog.slice(0, 7).map(p => ({ ...p, outcome: catalog[0]!.outcome }));
  expect(selectActionBatches(repeated, intent).actionProbes).toHaveLength(1);
});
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
  expect(options()).not.toHaveProperty("discoverActions");
  expect(options({ version: 1, rules: [
    { source: "local", effect: "deny", origin: "creator", evidence: "No local media" },
  ] })).not.toHaveProperty("discoverActions");
});

it("requires an active request, immutable source, exact control path, artifact and media after reopen", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "action-review-read-"));
  try {
    const plan: ActionProbe = {
      id: "open", action: "Unfold", expected: "Two leaves", mode: "discrete",
      desktop: [{ type: "key", code: "KeyF" }], outcome: { metric: "fold", operator: "eq", value: true },
    };
    const receipt = createCreationJobReceipt({ originalPrompt: goal, projectId: "one", depthMode: "auto-refine" });
    const ctx = { project: { projectId: "one", mediaPolicy: creationMediaPolicy(goal) },
      activeCreationJob: { manager: { getReceipt: () => receipt } } } as unknown as OpenProjectSession;
    const design = { coreLoop: "Open", keyChoices: ["unfold"], actionProbes: [plan] };
    expect(experienceReviewOptions(ctx).experienceReviewRequest).toBeUndefined();
    const request = experienceReviewOptions(ctx, design).experienceReviewRequest!;
    const artifactDigestHex = "c".repeat(64), sourceRev = "e".repeat(64);
    const png = (red: number) => encodePngRgba({ width: 2, height: 2, rgba: new Uint8Array(Array(4).fill([red, 4, 3, 255]).flat()) });
    await mkdir(path.join(root, "experience-abc"));
    const frames = await Promise.all(([ "before", "after" ] as const).map(async (role,i) => {
      const data = png(i * 128);
      const digest = sha256Hex(data);
      const name = "experience-abc/" + digest + ".png";
      await writeFile(path.join(root, name), data);
      return { role, path: name, sha256Hex: digest, atMs: i ? 400 : -10, uncertaintyMs: 2, phase: "playing",
        tick: 0, changes: [], changedFraction: i };
    }));
    const ev = {
      evidenceId: "abc", artifactDigestHex, seed: 7, startSceneId: "fold", testSuiteVersion: "test",
      verificationLevel: "gameplay_verified", verificationTrack: "full_gate", hookDetected: true,
      promotable: true, contactSheetPaths: [], consoleErrors: [], pageErrors: [], durationMs: 100,
      assertions: [{ id: "boot_no_errors", viewportId: "desktop", name: "Boot", mandatory: true, passed: true }],
      createdAt: new Date().toISOString(), environments: [{ browserName: "chromium", browserVersion: "1",
        viewportId: "desktop", viewportWidth: 2, viewportHeight: 2, webgl2Available: true, gpuBackend: "test", renderMode: "hardware" }],
      experienceReview: { version: 1, seed: 7, sceneId: "fold", artifactDigestHex, sourceRev,
        intentDigestHex: sha256Hex(goal), views: [], actions: [{
          id: plan.id, action: plan.action, expected: plan.expected, viewportId: "desktop", width: 2, height: 2,
          mode: "discrete", status: "observed", reason: "verified", idleCompared: true, basis: "declared",
          captures: 4, elapsedMs: 1000, planDigestHex: actionPlanDigest(plan, "desktop"), frames,
          inputs: [{ step: 0, control: "KeyF", atMs: 0, down: true }, { step: 0, control: "KeyF", atMs: 96, down: false }],
        }] },
    } as unknown as PlaytestEvidence;
    ev.experienceReview!.actionsDigestHex = actionReviewDigest(ev.experienceReview!);
    const open = () => readExperience(ev, root, request, new AbortController().signal, sourceRev);
    const checked = (await open())!;
    const sample = checked.actions![0]!;
    expect(sample.frames[1]?.bytes).toEqual(png(128));
    const series = { ...checked, actions: Array.from({ length: 7 }, (_, i) => ({ ...sample,
      id: "action-" + i, action: "Action " + i, status: "insufficient" as const })) };
    const all = appendExperienceImages(series, [], []).attached;
    const late = all.find(a => a.actionId === "action-6");
    expect(late).toBeDefined();
    const slots = Array.from({ length: REFINEMENT_IMAGE_TARGET - 2 }, () => ({
      id: "kept", name: "kept", mediaType: "image/png" as const, dataUrl: "data:image/png;base64,AA==",
    }));
    expect(appendExperienceImages(series, slots, [], ["action-6"]).attached).toEqual([all[0], late]);
    expect(reviewMatchesRequest(ev, { intent: goal, audio: "measure", discoverActions: true }, sourceRev)).toBe(false);
    expect(reviewMatchesRequest(ev, request)).toBe(false);
    expect(reviewMatchesRequest(ev, request, "b".repeat(64))).toBe(false);
    expect(reviewMatchesRequest({ ...ev, seed: 1 }, request, sourceRev)).toBe(false);
    expect(reviewMatchesRequest({ ...ev, artifactDigestHex: "a".repeat(64) }, request, sourceRev)).toBe(false);
    expect(reviewMatchesRequest(ev, { ...request, intent: "other" }, sourceRev)).toBe(false);
    expect(reviewMatchesRequest(ev, { ...request, actionProbes: [] }, sourceRev)).toBe(false);
    expect(reviewMatchesRequest(ev, { ...request, actionProbes: [{ ...plan, observeMs: 2000 }] }, sourceRev)).toBe(false);
    expect(reviewMatchesRequest(ev, { audio: "unavailable", intent: goal }, sourceRev)).toBe(false);
    frames[1]!.atMs += 1;
    expect(await open()).toBeUndefined();
    frames[1]!.atMs -= 1;
    await writeFile(path.join(root, frames[1]!.path), png(42));
    await expect(open()).rejects.toThrow(/digest/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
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

it("runs a scoped author comparison in a regular edit without a background job or audio permission", () => {
  const ctx = { project: { projectId: "one", mediaPolicy: creationMediaPolicy(goal) } } as unknown as OpenProjectSession;
  const design = {
    coreLoop: "Hold", keyChoices: ["release"], gameplayRule: { kind: "open" as const },
    playDirection: { aim: "suspense", chosen: "hold", over: "tap", keep: "tension", compare: "quick" as const },
    experienceProbe: { action: "press", expected: "open", metric: { name: "ready", equals: true },
      desktop: [{ type: "key" as const, code: "Space", holdMs: 300 }],
      mobile: [{ type: "tap" as const, at: { target: "trigger" }, holdMs: 300 }] },
  };
  expect(experienceReviewOptions(ctx, design)).toEqual({});
  const scoped = () => experienceReviewOptions(ctx, design, undefined, goal).experienceReviewRequest;
  expect(scoped()).toMatchObject({ intent: goal, audio: "unavailable", alternative: { desktop: [{ holdMs: 30 }] } });
  expect(scoped()).not.toHaveProperty("discoverActions");
  ctx.project.mediaPolicy = { version: 1, rules: [
    { source: "local", effect: "deny", origin: "creator", evidence: "No local media" },
  ] };
  expect(scoped()).toBeUndefined();
});
