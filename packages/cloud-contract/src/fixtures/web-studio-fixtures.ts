import type { StudioStart } from "@pressmake/protocol/studio";
import type { VoxaPlayEnvelope } from "@pressmake/protocol/play";
import { inferAllowedCloudContentType } from "../manifest-security.js";
import type { PlayManifest } from "../play/index.js";
import type { StudioPreviewGrant } from "../studio/index.js";
import { starterArtifacts } from "./starter-artifacts.js";

// Release IDs, device declarations and lifecycle traces are simulations. Sealed bytes
// come from the recorded artifacts. No staged savings or feed eligibility are assumed.
function starter(name: keyof typeof starterArtifacts, releaseId: string,
  coreAction: string, observableResult: string): PlayManifest {
  const artifact = starterArtifacts[name];
  const phaser = name === "pixel-dash";
  return {
    schemaVersion: 1, releaseId, projectId: name, entry: "index.html", contractVersion: 1,
    artifactDigest: artifact.artifactDigest, runtimeVersion: artifact.runtimeVersion,
    engine: phaser ? "phaser-2d" : "three-3d",
    splash: {
      poster: { digest: artifact.poster, extension: "webp" }, aspectRatio: 16 / 9,
      focalPoint: { x: 0.5, y: 0.5 }, scene: "title", startCondition: "title",
      firstInteractiveBytes: artifact.files.reduce((sum, f) => sum + f[3], 0),
    },
    viewportMode: phaser ? "responsive" : "landscape",
    minViewport: { width: phaser ? 390 : 844, height: 390 }, safeArea: true, fit: "contain",
    inputCapabilities: [
      { devices: ["touch"], touchPoints: phaser ? 1 : 2, gestures: phaser ? ["tap"] : ["tap", "drag"] },
      { devices: ["keyboard", "pointer"], touchPoints: 0, gestures: [] },
    ],
    graphics: { backend: phaser ? "webgl" : "webgl2", memoryRisk: name === "toy-warehouse-night-race" ? "high" : "medium" },
    audio: { required: false, supportsMute: true }, requiredFeatures: [],
    lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 5000 },
    replay: { mode: "cold_restart" },
    experience: { start: "Press Start on the title screen", coreAction, observableResult, restart: "Restart the same release" },
    files: artifact.files.map(([path, digest, bytes, estimatedTransferBytes]) => {
      const mime = inferAllowedCloudContentType(path);
      if (!mime.ok) throw new Error("Unexpected fixture path " + path);
      return { path, digest, bytes, mime: mime.value.contentType, estimatedTransferBytes,
        stage: /\.(html|js|css)$/.test(path) ? "first_paint" : "first_interactive" };
    }),
    remix: { allowed: true, editableSnapshot: true },
  };
}

export const starterManifests = [
  starter("pixel-dash", "pixel0000001", "Jump", "The fox leaves the platform"),
  starter("brasswind-skyport", "brass0000001", "Steer", "Heading changes"),
  starter("toy-warehouse-night-race", "racer0000001", "Accelerate", "The kart moves along the track"),
] as const;
export const studioStarts = [
  { kind: "blank", commandId: "blank1", engine: "phaser-2d", prompt: "Make a fox jump across rooftops.", constraints: [] },
  { kind: "template", commandId: "template1", templateId: "pixel-dash", templateVersion: "7a2fc94a", prompt: "", constraints: [] },
  { kind: "remix", commandId: "remix1", releaseId: starterManifests[0].releaseId,
    expectedManifestDigest: "a".repeat(64), prompt: "", constraints: [] },
] as const satisfies readonly StudioStart[];

export function lifecycleTrace({ releaseId, artifactDigest }: PlayManifest): VoxaPlayEnvelope[] {
  const mount = { releaseId, artifactDigest, generation: 1, mountId: "mount1", version: 1 } as const;
  return [
    { ...mount, seq: 1, requestId: "start", type: "START", payload: { mode: "title" } },
    { ...mount, seq: 2, requestId: "start", type: "STARTED", payload: { roundId: "round1" } },
    { ...mount, seq: 3, requestId: "mute", type: "SET_MUTED", payload: { muted: true } },
    { ...mount, seq: 4, requestId: "mute", type: "AUDIO_STATE", payload: { state: "muted" } },
    { ...mount, seq: 5, requestId: "pause", type: "PAUSE", payload: {} },
    { ...mount, seq: 6, requestId: "pause", type: "PAUSED", payload: {} },
    { ...mount, seq: 7, requestId: "exit", type: "TEARDOWN", payload: {} },
    { ...mount, seq: 8, requestId: "exit", type: "DISPOSED", payload: {} },
  ];
}

const grant: StudioPreviewGrant = {
  capabilityHash: "b".repeat(64), userId: "user1", projectId: "draft1", buildId: "build1",
  parentOrigin: "https://play.bigsmart.cc", host: "d-" + "f".repeat(32) + ".preview.example",
  mountId: "mount1", generation: 1, expiresAt: "2026-12-20T12:00:00Z", revokedAt: null,
};
const first = lifecycleTrace(starterManifests[0])[1]!;
const diagnostic = {
  authority: "device_diagnostic", jobId: "job1", revision: 1, buildId: grant.buildId,
  artifactDigest: first.artifactDigest, mountId: first.mountId, generation: 1, viewport: { width: 844, height: 390 },
  seed: "seed1", actionId: "jump", inputObserved: true, hitTarget: true, audible: false,
  foreground: true, frameDigests: ["d".repeat(64)], result: "observed",
} as const;

export const failureFixtures = {
  expiredPreview: { grant, now: "2026-12-20T12:00:01Z", expected: "PREVIEW_EXPIRED" },
  lateCallback: { visits: [starterManifests[0].releaseId, starterManifests[1].releaseId, starterManifests[0].releaseId],
    message: first, current: { releaseId: starterManifests[0].releaseId, artifactDigest: first.artifactDigest,
      mountId: "mount3", generation: 3 }, expected: "ignore" },
  blockedTouch: { ...diagnostic, hitTarget: false },
  landscapeTrap: { deviceProfile: "touch_portrait", manifest: starterManifests[1], expected: "ineligible" },
  hiddenAudio: { ...diagnostic, foreground: false, audible: true },
  fakeAnimation: { ...diagnostic, inputObserved: false },
  missingCapture: { ...diagnostic, frameDigests: [] },
  doubleCharge: { operationId: "op1", attempts: ["attempt1", "attempt2"], expectedSettlements: 1 },
  crossTenant: { owner: "user1", viewer: "user2", digest: "a".repeat(64), expected: "PROJECT_FORBIDDEN" },
  revokedCacheHit: { releaseId: starterManifests[0].releaseId, cached: true, status: "taken_down", expected: 451 },
  writeConflict: { projectId: "draft1", baseRevision: 1, jobs: ["job1", "job2"], expected: "REVISION_CONFLICT" },
  webViewTermination: { cause: "content_process_terminated", releaseId: starterManifests[0].releaseId,
    checkpoint: "confirmed1", previousGeneration: 1, restoredGeneration: 2, muted: true, prefetch: false },
} as const;
