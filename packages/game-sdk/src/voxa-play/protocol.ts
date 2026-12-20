import {
  VOXA_PLAY_MESSAGE_TYPES,
  VOXA_PLAY_VERSION,
  type PlayDeclarations,
  type PlayGraphicsBackend,
  type PlayInputDevice,
  type PlayMountIdentity,
  type PlayTouchGesture,
  type VoxaPlayAudioWireState,
  type VoxaPlayEnvelope,
  type VoxaPlayEnvelopeOf,
  type VoxaPlayMessageType,
  type VoxaPlayPayloadMap,
} from "./types.js";

export const PLAY_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
export const PLAY_RELEASE_ID_RE = /^[a-z0-9]{12,32}$/;
export const PLAY_DIGEST_RE = /^[0-9a-f]{64}$/;
export const PLAY_CHALLENGE_RE = /^[A-Za-z0-9_-]{22,128}$/;
export const MAX_VOXA_PLAY_PAYLOAD_BYTES = 8192;

const VIEWPORT_MODES = new Set(["portrait", "responsive", "landscape"]);
const FIT_MODES = new Set(["contain", "cover", "reflow"]);
const INPUT_DEVICES = new Set<PlayInputDevice>(["touch", "keyboard", "pointer", "relative_pointer", "gamepad"]);
const TOUCH_GESTURES = new Set<PlayTouchGesture>(["tap", "drag", "swipe", "pinch", "hold"]);
const GRAPHICS_BACKENDS = new Set<PlayGraphicsBackend>(["canvas2d", "webgl", "webgl2", "webgpu"]);
const MEMORY_RISKS = new Set(["low", "medium", "high"]);
const REPLAY_MODES = new Set(["native", "cold_restart"]);
const START_MODES = new Set(["title", "instant"]);
const AUDIO_WIRE_STATES = new Set<VoxaPlayAudioWireState>(["muted", "audible", "blocked", "none"]);
const MESSAGE_TYPE_SET = new Set<string>(VOXA_PLAY_MESSAGE_TYPES);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(obj: Record<string, unknown>, allowed: readonly string[]): boolean {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) return false;
  }
  return true;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonEmptyLabel(value: unknown): value is string {
  return typeof value === "string" && value.length <= 240 && value.trim().length > 0;
}

function isPlayId(value: unknown): value is string {
  return typeof value === "string" && PLAY_ID_RE.test(value);
}

function isPlayReleaseId(value: unknown): value is string {
  return typeof value === "string" && PLAY_RELEASE_ID_RE.test(value);
}

function isPlayDigest(value: unknown): value is string {
  return typeof value === "string" && PLAY_DIGEST_RE.test(value);
}

export function isValidPlayChallenge(value: unknown): value is string {
  return typeof value === "string" && PLAY_CHALLENGE_RE.test(value);
}

function isValidViewport(value: unknown): value is { width: number; height: number } {
  return (
    isPlainRecord(value) &&
    hasOnlyKeys(value, ["width", "height"]) &&
    isPositiveSafeInt(value.width) &&
    isPositiveSafeInt(value.height)
  );
}

function utf8ByteLength(text: string): number {
  if (typeof TextEncoder === "function") {
    return new TextEncoder().encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

export function validatePlayDeclarations(value: unknown): value is PlayDeclarations {
  if (!isPlainRecord(value)) return false;
  if (
    !hasOnlyKeys(value, [
      "viewportMode",
      "minViewport",
      "safeArea",
      "fit",
      "inputCapabilities",
      "graphics",
      "audio",
      "requiredFeatures",
      "lifecycle",
      "replay",
      "experience",
    ])
  ) {
    return false;
  }
  if (typeof value.viewportMode !== "string" || !VIEWPORT_MODES.has(value.viewportMode)) return false;
  if (!isValidViewport(value.minViewport)) return false;
  if (typeof value.safeArea !== "boolean") return false;
  if (typeof value.fit !== "string" || !FIT_MODES.has(value.fit)) return false;

  if (!Array.isArray(value.inputCapabilities) || value.inputCapabilities.length < 1 || value.inputCapabilities.length > 8) {
    return false;
  }
  for (const group of value.inputCapabilities) {
    if (!isPlainRecord(group) || !hasOnlyKeys(group, ["devices", "touchPoints", "gestures"])) return false;
    if (!Array.isArray(group.devices) || group.devices.length < 1 || group.devices.length > 5) return false;
    if (!group.devices.every((d) => typeof d === "string" && INPUT_DEVICES.has(d as PlayInputDevice))) return false;
    if (typeof group.touchPoints !== "number" || !Number.isInteger(group.touchPoints) || group.touchPoints < 0 || group.touchPoints > 10) {
      return false;
    }
    if (!Array.isArray(group.gestures) || group.gestures.length > 5) return false;
    if (!group.gestures.every((g) => typeof g === "string" && TOUCH_GESTURES.has(g as PlayTouchGesture))) return false;
    if (group.devices.includes("touch") !== (group.touchPoints > 0)) return false;
    if (group.gestures.includes("pinch") && group.touchPoints < 2) return false;
  }

  if (!isPlainRecord(value.graphics) || !hasOnlyKeys(value.graphics, ["backend", "verifiedFallback", "memoryRisk"])) {
    return false;
  }
  if (typeof value.graphics.backend !== "string" || !GRAPHICS_BACKENDS.has(value.graphics.backend as PlayGraphicsBackend)) {
    return false;
  }
  if (
    value.graphics.verifiedFallback !== undefined &&
    (typeof value.graphics.verifiedFallback !== "string" ||
      !GRAPHICS_BACKENDS.has(value.graphics.verifiedFallback as PlayGraphicsBackend) ||
      value.graphics.verifiedFallback === value.graphics.backend)
  ) {
    return false;
  }
  if (typeof value.graphics.memoryRisk !== "string" || !MEMORY_RISKS.has(value.graphics.memoryRisk)) return false;

  if (!isPlainRecord(value.audio) || !hasOnlyKeys(value.audio, ["required", "supportsMute"])) return false;
  if (typeof value.audio.required !== "boolean" || typeof value.audio.supportsMute !== "boolean") return false;

  if (!Array.isArray(value.requiredFeatures) || value.requiredFeatures.length > 16) return false;
  if (!value.requiredFeatures.every(isPlayId)) return false;

  if (!isPlainRecord(value.lifecycle) || !hasOnlyKeys(value.lifecycle, ["version", "pause", "resume", "teardown", "timeoutMs"])) {
    return false;
  }
  if (
    value.lifecycle.version !== VOXA_PLAY_VERSION ||
    typeof value.lifecycle.pause !== "boolean" ||
    typeof value.lifecycle.resume !== "boolean" ||
    typeof value.lifecycle.teardown !== "boolean" ||
    !isPositiveSafeInt(value.lifecycle.timeoutMs) ||
    value.lifecycle.timeoutMs > 60_000
  ) {
    return false;
  }

  if (!isPlainRecord(value.replay) || !hasOnlyKeys(value.replay, ["mode", "saveVersion"])) return false;
  if (typeof value.replay.mode !== "string" || !REPLAY_MODES.has(value.replay.mode)) return false;
  if (value.replay.saveVersion !== undefined && !isPositiveSafeInt(value.replay.saveVersion)) return false;

  if (!isPlainRecord(value.experience) || !hasOnlyKeys(value.experience, ["start", "coreAction", "observableResult", "restart"])) {
    return false;
  }
  return (
    isNonEmptyLabel(value.experience.start) &&
    isNonEmptyLabel(value.experience.coreAction) &&
    isNonEmptyLabel(value.experience.observableResult) &&
    isNonEmptyLabel(value.experience.restart)
  );
}

export function validatePlayMountIdentity(value: unknown): value is PlayMountIdentity {
  if (!isPlainRecord(value)) return false;
  const hasRelease = "releaseId" in value && value.releaseId !== undefined;
  const hasBuild = "buildId" in value && value.buildId !== undefined;
  if (hasRelease === hasBuild) return false;
  if ("releaseId" in value && "buildId" in value) return false;
  if (!isPlayDigest(value.artifactDigest) || !isPlayId(value.mountId) || !isPositiveSafeInt(value.generation)) {
    return false;
  }
  if (hasRelease) {
    return hasOnlyKeys(value, ["releaseId", "artifactDigest", "mountId", "generation"]) && isPlayReleaseId(value.releaseId);
  }
  return hasOnlyKeys(value, ["buildId", "artifactDigest", "mountId", "generation"]) && isPlayId(value.buildId);
}

export function isSamePlayMountIdentity(a: PlayMountIdentity, b: PlayMountIdentity): boolean {
  if (a.mountId !== b.mountId || a.generation !== b.generation || a.artifactDigest !== b.artifactDigest) {
    return false;
  }
  if ("releaseId" in a) {
    return "releaseId" in b && a.releaseId === b.releaseId;
  }
  return "buildId" in b && a.buildId === b.buildId;
}

function validatePayloadForType(type: VoxaPlayMessageType, payload: unknown): boolean {
  if (!isPlainRecord(payload)) return false;
  switch (type) {
    case "HELLO":
      return (
        hasOnlyKeys(payload, ["challenge", "declarations"]) &&
        isValidPlayChallenge(payload.challenge) &&
        validatePlayDeclarations(payload.declarations)
      );
    case "READY":
      return hasOnlyKeys(payload, ["challenge"]) && isValidPlayChallenge(payload.challenge);
    case "FIRST_FRAME":
      return isValidViewport(payload);
    case "INPUT_READY":
    case "PAUSE":
    case "PAUSED":
    case "RESUME":
    case "RESUMED":
    case "TEARDOWN":
    case "DISPOSED":
      return Object.keys(payload).length === 0;
    case "START":
      return hasOnlyKeys(payload, ["mode"]) && typeof payload.mode === "string" && START_MODES.has(payload.mode);
    case "STARTED":
    case "REQUEST_REPLAY":
    case "REPLAYED":
    case "GAME_OVER":
      return hasOnlyKeys(payload, ["roundId"]) && isPlayId(payload.roundId);
    case "SET_MUTED":
      return hasOnlyKeys(payload, ["muted"]) && typeof payload.muted === "boolean";
    case "AUDIO_STATE":
      return (
        hasOnlyKeys(payload, ["state"]) &&
        typeof payload.state === "string" &&
        AUDIO_WIRE_STATES.has(payload.state as VoxaPlayAudioWireState)
      );
    case "ERROR":
      return (
        hasOnlyKeys(payload, ["code", "recoverable"]) &&
        isPlayId(payload.code) &&
        typeof payload.recoverable === "boolean"
      );
    case "CONTEXT_LOST":
      return hasOnlyKeys(payload, ["recoverable"]) && typeof payload.recoverable === "boolean";
    default:
      return false;
  }
}

export function parseVoxaPlayEnvelope(value: unknown): VoxaPlayEnvelope | null {
  if (!isPlainRecord(value)) return null;
  if (
    !hasOnlyKeys(value, [
      "version",
      "releaseId",
      "buildId",
      "artifactDigest",
      "mountId",
      "generation",
      "seq",
      "requestId",
      "type",
      "payload",
    ])
  ) {
    return null;
  }
  if (value.version !== VOXA_PLAY_VERSION) return null;
  const hasReleaseProp = "releaseId" in value;
  const hasBuildProp = "buildId" in value;
  if (hasReleaseProp === hasBuildProp) return null;
  if (hasReleaseProp && !isPlayReleaseId(value.releaseId)) return null;
  if (hasBuildProp && !isPlayId(value.buildId)) return null;
  if (!isPlayDigest(value.artifactDigest) || !isPlayId(value.mountId) || !isPositiveSafeInt(value.generation)) {
    return null;
  }
  if (!isPositiveSafeInt(value.seq) || !isPlayId(value.requestId)) return null;
  if (typeof value.type !== "string" || !MESSAGE_TYPE_SET.has(value.type)) return null;
  const msgType = value.type as VoxaPlayMessageType;
  if (!validatePayloadForType(msgType, value.payload)) return null;

  try {
    const serialized = JSON.stringify(value.payload);
    if (typeof serialized !== "string" || utf8ByteLength(serialized) > MAX_VOXA_PLAY_PAYLOAD_BYTES) {
      return null;
    }
  } catch {
    return null;
  }

  return value as unknown as VoxaPlayEnvelope;
}

export function acceptsVoxaPlayMessage(
  value: unknown,
  current: PlayMountIdentity,
  lastSeq: number,
): VoxaPlayEnvelope | null {
  const parsed = parseVoxaPlayEnvelope(value);
  if (!parsed) return null;
  if (parsed.seq <= lastSeq) return null;
  if (!isSamePlayMountIdentity(parsed, current)) return null;
  return parsed;
}

export function sanitizePlayId(raw: string, fallback: string): string {
  const cleaned = raw.trim().replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^[^a-zA-Z0-9]+/, "");
  const sliced = cleaned.slice(0, 128);
  return PLAY_ID_RE.test(sliced) ? sliced : fallback;
}

export function createVoxaPlayEnvelope<T extends VoxaPlayMessageType>(
  identity: PlayMountIdentity,
  seq: number,
  requestId: string,
  type: T,
  payload: VoxaPlayPayloadMap[T],
): VoxaPlayEnvelopeOf<T> {
  const envelope = ("releaseId" in identity
    ? {
        version: VOXA_PLAY_VERSION,
        releaseId: identity.releaseId,
        artifactDigest: identity.artifactDigest,
        mountId: identity.mountId,
        generation: identity.generation,
        seq,
        requestId,
        type,
        payload,
      }
    : {
        version: VOXA_PLAY_VERSION,
        buildId: identity.buildId,
        artifactDigest: identity.artifactDigest,
        mountId: identity.mountId,
        generation: identity.generation,
        seq,
        requestId,
        type,
        payload,
      }) as VoxaPlayEnvelopeOf<T>;
  const parsed = parseVoxaPlayEnvelope(envelope);
  if (!parsed) {
    throw new Error(`Invalid VoxaPlay envelope for message type "${type}"`);
  }
  return parsed as VoxaPlayEnvelopeOf<T>;
}
