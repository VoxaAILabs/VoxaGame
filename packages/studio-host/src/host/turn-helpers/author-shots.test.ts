import { actionReviewDigest, actionPlanDigest } from "@pressmake/playtest/kernel";
import type { ActionProbe } from "@pressmake/protocol";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createMediaJobAndIntakeAssetVerifier } from "../../session/creator-session.js";
import { MediaJobJournal, encodePngRgba, readPlaytestFailedFrames } from "@pressmake/core";
import { authorStudy, linkAuthorShots } from "@pressmake/core/authoring";
import { FailedPlaytestFrameSchema, creationMediaPolicy, type PlaytestEvidence, type VisualReviewEvidenceManifest } from "@pressmake/protocol";
import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import { creatorTargets } from "../author-references.js";
import { authorTargets } from "../director-artwork.js";
import { authorReplay } from "./author-replay.js";
import { candidateShots, packetShots } from "./author-shots.js";

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true }))));
function png(width: number, height: number, value = 90) {
  return encodePngRgba({ width, height, rgba: new Uint8Array(width * height * 4).fill(value) });
}
const attachment = (bytes: Buffer, name = "IMG.png") => ({
  id: name, name, mediaType: "image/png" as const, dataUrl: "data:image/png;base64," + bytes.toString("base64"),
});
const artifact = "7".repeat(64);

async function capture() {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), "author-captures-")));
  roots.push(root);
  const manifests: VisualReviewEvidenceManifest[] = [], environments = [];
  for (const id of ["desktop", "mobile"] as const) {
    const [width, height] = id === "desktop" ? [16, 9] : [9, 16];
    const bytes = png(width!, height!);
    const relPath = id + ".png";
    await writeFile(path.join(root, relPath), bytes);
    environments.push({ viewportId: id, viewportWidth: width, viewportHeight: height });
    manifests.push({ schemaVersion: 2, artifactDigestHex: artifact, seed: 5, backend: "canvas2d",
      viewport: { id, width: width!, height: height! }, qualityTier: "default", exposure: 1,
      frames: [{ id, relPath, tick: 90, timestampMs: 1500, cameraLabel: "gameplay-action",
        kind: "clean_frame", sha256Hex: sha256Hex(bytes) }] });
  }
  const evidence = { artifactDigestHex: artifact, startSceneId: "main", seed: 5, environments,
    visualReviewManifests: manifests } as PlaytestEvidence;
  return { root, evidenceDir: root, evidence, sourceRev: "b".repeat(64), seed: 5, scene: "main" };
}

it("uses only local same-tick frames for an editable key frame, even without a provider or image", async () => {
  const input = await capture();
  const targets = { brief: "Explore" };
  expect(await candidateShots({ ...input, targets })).toBeUndefined();
  const result = await candidateShots({ ...input, targets, keyFrame: "Show the wind lifting the leaves." });
  expect(result?.comparison.targets).toEqual([]);
  expect(result?.comparison.captures.map(c => [c.shot.viewport, c.tick])).toEqual([["desktop", 90], ["mobile", 90]]);
  expect(result?.frames.map(f => f.dataUrl)).toEqual([attachment(png(16, 9)).dataUrl, attachment(png(9, 16)).dataUrl]);
});

it("retains native desktop pixels above the old repair limit and retries a corrupt first view", async () => {
  const input = await capture();
  const { evidence, root } = input;
  const desktop = evidence.visualReviewManifests![0]!;
  const width = 1280, height = 720;
  const rgba = new Uint8Array(width * height * 4);
  // Two channels of deterministic texture keep the PNG larger than 1.5 MB.
  let state = 1;
  for (let i = 0; i < rgba.length; i += 4) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    rgba[i] = state >>> 24;
    rgba[i + 1] = state >>> 16;
    rgba[i + 3] = 255;
  }
  const original = encodePngRgba({ width, height, rgba });
  expect(original.length).toBeGreaterThan(1_500_000);
  Object.assign(desktop.viewport, { width, height });
  Object.assign(evidence.environments[0]!, { viewportWidth: width, viewportHeight: height });
  await writeFile(path.join(root, "desktop-valid.png"), original);
  const valid = { ...desktop.frames[0]!, id: "desktop-valid", relPath: "desktop-valid.png", sha256Hex: sha256Hex(original) };
  desktop.frames[0]!.sha256Hex = valid.sha256Hex; // bad bytes at the first path
  desktop.frames.push(valid);
  const result = await candidateShots({ ...input, keyFrame: "Inspect both screens.", targets: { brief: "" } });
  expect(result?.comparison.captures.map(c => c.shot.viewport)).toEqual(["desktop", "mobile"]);
  expect(result?.comparison.captures[0]).toMatchObject({ sha256Hex: valid.sha256Hex, shot: { width, height } });
  expect(result?.frames[0]!.dataUrl).toBe(attachment(original).dataUrl);
  const fallback = await readPlaytestFailedFrames({ ...evidence, assertions: [], contactSheetPaths: [valid.relPath, "mobile.png"] }, root);
  expect(fallback.map(frame => FailedPlaytestFrameSchema.parse(frame).viewportId)).toEqual(["desktop", "mobile"]);
  expect(fallback[0]!.dataUrl).toBe(result?.frames[0]!.dataUrl);
});

it("uses the actual aspect as a suggestion, preserving both devices, original reference numbers and bytes", async () => {
  const input = await capture();
  const accepted = creatorTargets([attachment(Buffer.from("invalid")), attachment(png(27, 48), "IMG.png")]);
  const result = await candidateShots({ ...input, targets: { brief: "", read: async () => accepted } });
  const row = result!.comparison.targets[0]!;
  expect(row).toMatchObject({ number: 2, ordinal: 1, role: "unclassified", width: 27, height: 48,
    views: ["Capture 2", "Capture 1"], aspectHint: expect.stringContaining("unconfirmed") });
  expect(row.viewport).toBeUndefined();
  expect(JSON.stringify(result!.comparison)).not.toMatch(/IMG\.png|data:image|base64/);
});

it("does not silently substitute a different viewport, camera, phase, overlay or stale bytes", async () => {
  const input = await capture();
  const accepted = creatorTargets([attachment(png(2, 2), "mobile-scene.png")]);
  const targets = { brief: "", read: async () => accepted };
  await writeFile(path.join(input.root, "mobile.png"), png(9, 16, 12));
  const result = await candidateShots({ ...input, targets });
  expect(result?.frames).toHaveLength(1);
  expect(result?.comparison.targets[0]).toMatchObject({ views: [], status: "no comparable capture" });
  expect((await candidateShots({ ...input, targets, seed: 9 }))?.frames).toEqual([]);
  const shots = result!.comparison.captures.map(c => c.shot);
  for (const name of ["mobile-landscape-scene.png", "desktop-hud.png", "desktop-before-input.png", "rear-quarter.png"]) {
    expect(linkAuthorShots("", shots, [{ number: 1, name }])[0]?.matches).toEqual([]);
  }
  const manifest = input.evidence.visualReviewManifests![0]!;
  const bytes = png(16, 9);
  const frame = { bytes, base64: bytes.toString("base64"), byteLength: bytes.length, mimeType: "image/png" as const,
    slotLabel: "Frame 1", role: "clean_gameplay" as const, viewport: "mobile" as const, phase: "action" as const };
  expect(packetShots([frame], manifest)).toEqual([undefined]);
});

it("requires explicit generation consent even when the creator permits images or existing assets", () => {
  for (const brief of ["Detailed scenery", "Use reference images", "Generate a reference image. Do not generate images.",
    "Use external assets", "请用图片", "不生成参考图", "别生成参考图", "允许生图，但别生成参考图",
    "别同时生成参考图", "生成参考图只是示例", "Use images. Only use reference images.", "Generate a reference image. No paid assets."]) {
    expect(authorStudy(creationMediaPolicy(brief), "current", brief), brief).toBeUndefined();
  }
  for (const brief of ["请生成参考图", "做太空游戏并生成参考图", "允许生图", "Allow image generation", "Build a garden and generate a reference image."]) {
    expect(authorStudy(creationMediaPolicy(brief), "current", brief), brief).toMatchObject({
      outputPath: "art-source/author-study/current.png",
    });
  }
  const image = attachment(png(2, 2));
  expect(creatorTargets([image], creationMediaPolicy("No reference images"))).toEqual([]);
  expect(creatorTargets([image], creationMediaPolicy("Do not generate images"))).toHaveLength(1);
  expect(creatorTargets([{ ...image, mediaType: "image/jpeg" }])).toEqual([]);
});

it("checks the authorized receipt before collection and again after asynchronous recovery", async () => {
  const originalRequest = "Generate a reference image for the mobile composition.";
  const policy = creationMediaPolicy(originalRequest);
  const ctx = { project: { projectId: "current", mediaPolicy: policy }, projectSessionId: "session" };
  const job = { status: "pending", version: 1, providerId: "offline", mediaType: "image/png", contentHash: sha256Hex(png(3, 4)),
    collectionOptions: { outputPath: authorStudy(policy, "attempt", originalRequest)!.outputPath } };
  const operation = computeCanonicalFingerprint({ scope: "token", kind: "image", outputPath: job.collectionOptions.outputPath });
  const getJobByOperationId = vi.fn((_project, _kind, key) => key === operation ? job : null);
  const fetchJobArtifact = vi.fn(async () => ({ bytes: png(1, 1), mediaType: "image/png" }));
  const host = { getActiveProject: () => ctx, getMediaContext: () => ({
    projectId: ctx.project.projectId, mediaJobJournal: { getJobByOperationId },
  }), mediaProviderFactory: () => ({ provider: { fetchJobArtifact } }) };
  const reader = authorTargets({ ctx, host, turnToken: "token", initial: true,
    signal: new AbortController().signal, originalRequest } as unknown as Parameters<typeof authorTargets>[0])!;
  expect(await reader.read("attempt")).toEqual([]);
  expect(fetchJobArtifact).not.toHaveBeenCalled();
  job.status = "completed";
  expect(await reader.read("different")).toEqual([]);
  expect(await reader.read("attempt")).toEqual([]); // corrupt result
  fetchJobArtifact.mockImplementationOnce(async () => {
    ctx.project.mediaPolicy = creationMediaPolicy("No reference images");
    return { bytes: png(3, 4), mediaType: "image/png" };
  });
  expect(await reader.read("attempt")).toEqual([]);
  expect(await reader.read("attempt")).toEqual([]);
  expect(fetchJobArtifact).toHaveBeenCalledTimes(2);
});

it("keeps static views, a verified action peak and its own result on an independent input clock", async () => {
  const input = await capture();
  const { root, sourceRev } = input;
  const intent = "Turn the wheel";
  const plan: ActionProbe = { id: "rotate", action: intent, expected: "Opens", desktop: [{ type: "key", code: "KeyR" }],
    outcome: { metric: "open", operator: "eq", value: true } };
  await mkdir(path.join(root, "experience-one"));
  const frames = await Promise.all((["before", "peak", "after"] as const).map(async (role, i) => {
    const bytes = png(16, 9, 20 + i * 100);
    const digest = sha256Hex(bytes);
    const name = "experience-one/" + digest + ".png";
    await writeFile(path.join(root, name), bytes);
    return { role, path: name, sha256Hex: digest, atMs: i * 120 - 10, uncertaintyMs: 2, phase: "playing",
      tick: i * 8, changes: [], changedFraction: Number(i > 0) };
  }));
  const action = { id: plan.id, action: plan.action, expected: plan.expected, viewportId: "desktop", width: 16, height: 9,
    mode: "motion", status: "observed", reason: "verified", idleCompared: true, basis: "declared",
    captures: 4, elapsedMs: 1000, planDigestHex: actionPlanDigest(plan, "desktop"), frames,
    diagnostics: { outcome: "confirmed", result: "distinct", transition: "distinct", contactVisibility: "unverified" },
    inputs: [{ step: 0, control: "KeyR", atMs: 0, down: true }, { step: 0, control: "KeyR", atMs: 96, down: false }] };
  const evidence = {
    ...input.evidence, evidenceId: "sample", testSuiteVersion: "test", verificationLevel: "gameplay_verified",
    verificationTrack: "full_gate", hookDetected: true, promotable: true, contactSheetPaths: [],
    consoleErrors: [], waivedConsoleErrors: [], pageErrors: [], durationMs: 50, createdAt: new Date().toISOString(),
    assertions: [{ id: "boot_no_errors", viewportId: "desktop", name: "Boot", mandatory: true, passed: true }],
    environments: input.evidence.environments.map(e => ({ ...e, browserName: "chromium", browserVersion: "1",
      webgl2Available: true, gpuBackend: "test", renderMode: "hardware" })),
    experienceReview: { version: 1, seed: input.seed, sceneId: input.scene, artifactDigestHex: artifact, sourceRev,
      intentDigestHex: sha256Hex(intent), views: [], actions: [action] },
  } as unknown as PlaytestEvidence;
  evidence.experienceReview!.actionsDigestHex = actionReviewDigest(evidence.experienceReview!);
  const request = { audio: "unavailable" as const, intent, actionProbes: [plan] };
  const args = { ...input, evidence, keyFrame: intent, targets: { brief: intent }, request };
  const result = await candidateShots(args);
  expect(result?.comparison.captures.map(c => c.shot.phase)).toEqual(["action", "action", "peak", "after"]);
  expect(result?.comparison).toMatchObject({ replay: { source: "declared replay", planDigestHex: action.planDigestHex } });
  expect(result?.comparison).not.toHaveProperty("inputTraceDigest");
  const pairSize = png(16, 9, 120).length + png(16, 9, 220).length;
  expect(await authorReplay({ ...args, remaining: pairSize - 1 })).toBeUndefined();
  expect(result?.frames.slice(2).map(f => f.dataUrl)).toEqual([attachment(png(16, 9, 120)).dataUrl, attachment(png(16, 9, 220)).dataUrl]);
  expect((await candidateShots({ ...args, sourceRev: "0".repeat(64) }))?.comparison).not.toHaveProperty("replay");
  expect((await candidateShots({ ...args, request: { ...request, intent: "Another goal" } }))?.comparison).not.toHaveProperty("replay");
  await writeFile(path.join(root, frames[1]!.path), png(16, 9, 139));
  expect((await candidateShots(args))?.frames).toHaveLength(2);
});

it("cannot turn a private reference receipt into a production asset even when its bytes match", async () => {
  const { root } = await capture();
  const mediaJobJournal = new MediaJobJournal(":memory:");
  const projectId = "one";
  const verify = createMediaJobAndIntakeAssetVerifier({ projectId, mediaJobJournal, assetRootDir: root });
  const study = authorStudy(creationMediaPolicy("Generate a reference image"), "create", "")!;
  const bytes = png(16, 9);
  const contentHash = sha256Hex(bytes);
  try {
    for (const adoptedPath of ["assets/background.png", study.outputPath]) {
      await mkdir(path.dirname(path.join(root, adoptedPath)), { recursive: true });
      await writeFile(path.join(root, adoptedPath), bytes);
      const { job } = mediaJobJournal.claimSubmission({
        projectId, providerId: "offline", model: "offline", kind: "image", idempotencyKey: sha256Hex(adoptedPath),
        requestFingerprint: contentHash, collectionOptions: { outputPath: adoptedPath },
      });
      mediaJobJournal.recordCompleted(job.jobId, { contentHash, mediaType: "image/png" });
      const check = await verify({ projectId, adoptedPath, assetId: job.jobId, slotId: "back", slotKind: "background",
        contentHash, verificationSource: "media_job_journal" });
      expect(check.verified).toBe(adoptedPath !== study.outputPath);
    }
  } finally {
    mediaJobJournal.close();
  }
});
