import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import { authorStudy, linkAuthorShots } from "@pressmake/core/authoring";
import { creationMediaPolicy, type PlaytestEvidence, type VisualReviewEvidenceManifest } from "@pressmake/protocol";
import { computeCanonicalFingerprint, sha256Hex } from "@pressmake/protocol/node";
import { creatorTargets } from "../author-references.js";
import { authorTargets } from "../director-artwork.js";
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

it("never creates an image grant from visual intent or the permission to consult images", () => {
  for (const brief of ["Detailed scenery", "Use reference images", "Generate a reference image. Do not generate images."]) {
    expect(authorStudy(creationMediaPolicy(brief), "current", brief)).toBeUndefined();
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
