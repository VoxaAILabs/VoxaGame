import { expect, it } from "vitest";
import { acceptsPlayMessage, VOXA_PLAY_MESSAGE_TYPES, VoxaPlayEnvelopeSchema } from "./index.js";
import { StudioProgressSchema, StudioFrameCaptureSchema } from "../studio/index.js";

const identity = { buildId: "sealed", artifactDigest: "a".repeat(64), mountId: "mount", generation: 2 };
const message = { ...identity, version: 1, seq: 2, requestId: "command", type: "SET_MUTED", payload: { muted: true } };
it("requires an exclusive identity, exact payloads and current sequence", () => {
  expect(acceptsPlayMessage(message, identity, 1)).toBe(true);
  for (const patch of [
    { releaseId: "pixel0000001" }, { buildId: undefined }, { buildId: "other" }, { version: 2 },
    { payload: { muted: 1 } }, { payload: { muted: true, token: "secret" } }, { extra: 1 },
    { type: "RPC" }, { type: "PAUSED" }, { generation: 1 }, { seq: 1 }, { seq: 1.5 },
    { mountId: "old" }, { artifactDigest: "b".repeat(64) }, { requestId: "x".repeat(9999) },
  ]) expect(acceptsPlayMessage({ ...message, ...patch }, identity, 1)).toBe(false);
});
it("binds handshake capabilities and all lifecycle messages to their payload", () => {
  const challenge = "x".repeat(32);
  const round = { roundId: "one" };
  const declarations = {
    viewportMode: "responsive", minViewport: { width: 320, height: 360 }, safeArea: true, fit: "contain",
    inputCapabilities: [{ devices: ["touch"], touchPoints: 1, gestures: ["tap"] }],
    graphics: { backend: "webgl2", memoryRisk: "low" }, audio: { required: false, supportsMute: true },
    lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 1000 },
    replay: { mode: "native" }, requiredFeatures: [],
    experience: { start: "start", coreAction: "jump", observableResult: "rise", restart: "reset" },
  };
  const payloads = {
    HELLO: { challenge, declarations }, READY: { challenge }, FIRST_FRAME: { width: 320, height: 640 }, INPUT_READY: {},
    START: { mode: "title" }, STARTED: round, PAUSE: {}, PAUSED: {}, RESUME: {}, RESUMED: {},
    SET_MUTED: { muted: true }, AUDIO_STATE: { state: "blocked" }, REQUEST_REPLAY: round, REPLAYED: round,
    TEARDOWN: {}, DISPOSED: {}, ERROR: { code: "LOST", recoverable: true }, CONTEXT_LOST: { recoverable: true },
    GAME_OVER: round,
  };
  expect(VOXA_PLAY_MESSAGE_TYPES).toEqual(Object.keys(payloads));
  for (const [type, payload] of Object.entries(payloads)) {
    expect(VoxaPlayEnvelopeSchema.parse({ ...message, type, payload }).type).toBe(type);
    expect(VoxaPlayEnvelopeSchema.safeParse({ ...message, type, payload: { ...payload, script: "x" } }).success).toBe(false);
  }
});
it("resumes from a snapshot and distinguishes same-frame diagnostics from checker receipts", () => {
  const data = { jobId: "job", stage: "build", seq: 0, status: "running", at: "2026-12-20T00:00:00Z" };
  expect(StudioProgressSchema.safeParse({ type: "snapshot", data }).success).toBe(true);
  expect(StudioProgressSchema.safeParse({ type: "event", data: { ...data, kind: "stage" } }).success).toBe(false);
  expect(StudioProgressSchema.safeParse({ type: "event", data: { ...data, kind: "stage", seq: 1 } }).success).toBe(true);
  const capture = { ...identity, jobId: "job", revision: 1, viewport: { width: 390, height: 844 }, seed: "s",
    authority: "device_diagnostic", actionId: "jump", phase: "peak", tick: 3, atMs: 40,
    frameDigest: "b".repeat(64), source: "same_render_frame" };
  expect(StudioFrameCaptureSchema.safeParse(capture).success).toBe(true);
  expect(StudioFrameCaptureSchema.safeParse({ ...capture, authority: "trusted_checker" }).success).toBe(false);
});
