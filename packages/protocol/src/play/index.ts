import { z } from "zod";

export const VOXA_PLAY_VERSION = 1 as const;
export const PlayIdSchema = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/);
export const PlayReleaseIdSchema = z.string().regex(/^[a-z0-9]{12,32}$/);
export const PlayDigestSchema = z.string().regex(/^[0-9a-f]{64}$/);
export const PlayChallengeSchema = z.string().regex(/^[A-Za-z0-9_-]{22,128}$/);
const positive = z.number().int().safe().positive();
const label = z.string().max(240).trim().min(1);

export const ViewportModeSchema = z.enum(["portrait", "responsive", "landscape"]);
export const PlayViewportSchema = z.object({ width: positive, height: positive }).strict();
export const InputCapabilitiesSchema = z.array(z.object({
  // Alternatives between groups, conjunction within a group.
  devices: z.array(z.enum(["touch", "keyboard", "pointer", "relative_pointer", "gamepad"])).min(1).max(5),
  touchPoints: z.number().int().min(0).max(10),
  gestures: z.array(z.enum(["tap", "drag", "swipe", "pinch", "hold"])).max(5),
}).strict().refine(group => group.devices.includes("touch") === (group.touchPoints > 0)
  && (!group.gestures.includes("pinch") || group.touchPoints >= 2))).min(1).max(8);

const backend = z.enum(["canvas2d", "webgl", "webgl2", "webgpu"]);
export const PlayGraphicsSchema = z.object({
  backend, verifiedFallback: backend.optional(), memoryRisk: z.enum(["low", "medium", "high"]),
}).strict().refine(g => g.backend !== g.verifiedFallback);
export const PlayAudioSchema = z.object({
  required: z.boolean(), supportsMute: z.boolean(),
}).strict();
export const PlayExperienceSchema = z.object({
  start: label, coreAction: label, observableResult: label, restart: label,
}).strict();
export const PlayDeclarationsSchema = z.object({
  viewportMode: ViewportModeSchema, minViewport: PlayViewportSchema,
  safeArea: z.boolean(), fit: z.enum(["contain", "cover", "reflow"]),
  inputCapabilities: InputCapabilitiesSchema, graphics: PlayGraphicsSchema,
  audio: PlayAudioSchema, requiredFeatures: z.array(PlayIdSchema).max(16),
  lifecycle: z.object({
    version: z.literal(VOXA_PLAY_VERSION), pause: z.boolean(), resume: z.boolean(),
    teardown: z.boolean(), timeoutMs: positive.max(60_000),
  }).strict(),
  replay: z.object({
    mode: z.enum(["native", "cold_restart"]), saveVersion: positive.optional(),
  }).strict(),
  experience: PlayExperienceSchema,
}).strict();
export type PlayDeclarations = z.infer<typeof PlayDeclarationsSchema>;
export type ViewportMode = PlayDeclarations["viewportMode"];
export type InputCapabilities = PlayDeclarations["inputCapabilities"];
export type PlayGraphics = PlayDeclarations["graphics"];
export type PlayAudio = PlayDeclarations["audio"];
export type PlayExperience = PlayDeclarations["experience"];

const identity = {
  artifactDigest: PlayDigestSchema, mountId: PlayIdSchema, generation: positive,
};
export const PlayMountIdentitySchema = z.union([
  z.object({ ...identity, releaseId: PlayReleaseIdSchema }).strict(),
  z.object({ ...identity, buildId: PlayIdSchema }).strict(),
]);
export type PlayMountIdentity = z.infer<typeof PlayMountIdentitySchema>;

const empty = z.object({}).strict();
const round = z.object({ roundId: PlayIdSchema }).strict();
const payloads = {
  HELLO: z.object({ challenge: PlayChallengeSchema, declarations: PlayDeclarationsSchema }).strict(),
  READY: z.object({ challenge: PlayChallengeSchema }).strict(),
  FIRST_FRAME: PlayViewportSchema,
  INPUT_READY: empty,
  START: z.object({ mode: z.enum(["title", "instant"]) }).strict(),
  STARTED: round,
  PAUSE: empty,
  PAUSED: empty,
  RESUME: empty,
  RESUMED: empty,
  SET_MUTED: z.object({ muted: z.boolean() }).strict(),
  AUDIO_STATE: z.object({ state: z.enum(["muted", "audible", "blocked", "none"]) }).strict(),
  REQUEST_REPLAY: round,
  REPLAYED: round,
  TEARDOWN: empty,
  DISPOSED: empty,
  ERROR: z.object({ code: PlayIdSchema, recoverable: z.boolean() }).strict(),
  CONTEXT_LOST: z.object({ recoverable: z.boolean() }).strict(),
  GAME_OVER: round,
};
export type VoxaPlayMessageType = keyof typeof payloads;
export const VOXA_PLAY_MESSAGE_TYPES = Object.freeze(Object.keys(payloads) as VoxaPlayMessageType[]);
export type VoxaPlayEnvelope = PlayMountIdentity & {
  version: typeof VOXA_PLAY_VERSION;
  seq: number;
  requestId: string;
} & {
  [K in VoxaPlayMessageType]: { type: K; payload: z.infer<typeof payloads[K]> }
}[VoxaPlayMessageType];

// Select the payload by the wire discriminant. Never accept a generic RPC body.
export const VoxaPlayEnvelopeSchema = z.object({
  version: z.literal(VOXA_PLAY_VERSION), releaseId: PlayReleaseIdSchema.optional(),
  buildId: PlayIdSchema.optional(), ...identity, seq: positive, requestId: PlayIdSchema,
  type: z.enum(VOXA_PLAY_MESSAGE_TYPES as [VoxaPlayMessageType, ...VoxaPlayMessageType[]]),
  payload: z.unknown(),
}).strict().transform((message, ctx): VoxaPlayEnvelope => {
  const result = payloads[message.type].safeParse(message.payload);
  if (("releaseId" in message) === ("buildId" in message) ||
      !(message.releaseId || message.buildId) || !result.success ||
      new TextEncoder().encode(JSON.stringify(result.data)).length > 8192) {
    ctx.addIssue({ code: "custom", message: "Invalid play identity or payload" });
    return z.NEVER;
  }
  return { ...message, payload: result.data } as VoxaPlayEnvelope;
});

export function acceptsPlayMessage(value: unknown, current: PlayMountIdentity, lastSeq: number): boolean {
  const result = VoxaPlayEnvelopeSchema.safeParse(value);
  if (!result.success) return false;
  const m = result.data;
  return m.seq > lastSeq && m.mountId === current.mountId && m.generation === current.generation
    && m.artifactDigest === current.artifactDigest
    && ("releaseId" in current ? "releaseId" in m && m.releaseId === current.releaseId
      : "buildId" in m && m.buildId === current.buildId);
}
