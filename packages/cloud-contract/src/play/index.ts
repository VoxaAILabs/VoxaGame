import { z } from "zod";
import {
  PlayChallengeSchema, PlayDeclarationsSchema, PlayDigestSchema as digest, PlayIdSchema as id,
  PlayMountIdentitySchema, PlayReleaseIdSchema as releaseId, VOXA_PLAY_VERSION,
} from "@pressmake/protocol/play";
import { CLOUD_LIMITS, CLOUD_PHASE1_SUPPORTED_ENGINES } from "../constants.js";
import { validatePublishManifest, validateSafeRelativeArtifactPath } from "../manifest-security.js";

const count = z.number().int().nonnegative().safe();
const fraction = z.number().min(0).max(1);
const privateRoot = /(?:^|[\s/])(?:tenant\/[^/]+\/(?:cas|manifest)|staging)\//i;
const path = z.string().refine(p => !privateRoot.test(p) && validateSafeRelativeArtifactPath(p).ok);
const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,159}$/);
const contractVersion = z.literal(VOXA_PLAY_VERSION);
export const PlayDeviceProfileSchema = z.enum(["touch_portrait", "touch_landscape", "desktop_pointer"]);
export const PlayStageSchema = z.enum(["first_paint", "first_interactive", "next_segment", "high_detail"]);
const file = z.object({
  path, digest, bytes: count, mime: z.string().min(1).max(96).regex(/^[ -~]+$/),
  estimatedTransferBytes: count, stage: PlayStageSchema, alternatives: z.array(path).max(8).optional(),
}).strict();
const remix = z.object({
  allowed: z.boolean(), editableSnapshot: z.boolean(),
  sourceReleaseId: releaseId.optional(), attribution: z.string().max(180).refine(value => !privateRoot.test(value)).optional(),
}).strict();
const profile = {
  releaseId, artifactDigest: digest, contractVersion, ...PlayDeclarationsSchema.shape,
};

// The detached manifest digest belongs to PlayProfile. No storage roots or bearer grants.
export const PlayManifestSchema = z.object({
  ...profile, schemaVersion: z.literal(1), projectId: id.nullable(), entry: path,
  engine: z.enum(CLOUD_PHASE1_SUPPORTED_ENGINES), runtimeVersion: version,
  splash: z.object({
    poster: z.object({ digest, extension: z.enum(["jpg", "webp", "png"]) }).strict(),
    recordingDigest: digest.optional(), aspectRatio: z.number().positive().finite(),
    focalPoint: z.object({ x: fraction, y: fraction }).strict(),
    scene: z.string().min(1).max(128), startCondition: z.enum(["title", "verified_instant"]),
    firstInteractiveBytes: count,
  }).strict(),
  files: z.array(file).min(1).max(CLOUD_LIMITS.maxFilesPerRelease),
  sharedRuntime: z.object({
    version, digest, dependencyLock: digest, singleton: z.boolean(), fallback: path,
  }).strict().optional(),
  remix,
}).strict().refine(m => {
  const paths = new Set(m.files.map(f => f.path));
  return m.files.some(f => f.path === m.entry && f.stage === "first_paint")
    && (!m.sharedRuntime || paths.has(m.sharedRuntime.fallback))
    && m.files.every(f => !f.alternatives || f.alternatives.every(a => a !== f.path && paths.has(a)))
    && validatePublishManifest({
      schemaVersion: 1, engineId: m.engine, entry: m.entry, servingProfile: "standard-static",
      artifactDigestHex: m.artifactDigest, totalBytes: m.files.reduce((n, f) => n + f.bytes, 0),
      files: m.files.map(f => ({ path: f.path, bytes: f.bytes, sha256Hex: f.digest, contentType: f.mime })),
    }).ok;
}, "Invalid release file graph");
export type PlayManifest = z.infer<typeof PlayManifestSchema>;

export const PlayProfileSchema = z.object({
  ...profile, manifestDigest: digest, deviceProfile: PlayDeviceProfileSchema,
  transferTier: z.enum(["fast", "enhanced", "heavy"]), checkId: id.nullable(),
  eligibility: z.enum(["pending", "eligible", "featured", "rejected", "revoked"]),
  sortKey: z.number().finite(), remix,
}).strict().refine(p => !["eligible", "featured"].includes(p.eligibility)
  || (p.checkId !== null && p.audio.supportsMute && p.lifecycle.pause && p.lifecycle.resume && p.lifecycle.teardown
    && !(p.deviceProfile === "touch_portrait" && p.viewportMode === "landscape")
    && !(p.deviceProfile === "touch_landscape" && p.viewportMode === "portrait")
    && (p.deviceProfile === "desktop_pointer" || p.inputCapabilities.some(group =>
      group.devices.every(device => device === "touch")))));
export type PlayProfile = z.infer<typeof PlayProfileSchema>;

// Clients only echo the token. Syntax validation alone does not authenticate a cursor.
export const PlayFeedCursorSchema = z.string().max(2048).regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/)
  .brand<"PlayFeedCursor">();
export type PlayFeedCursor = z.infer<typeof PlayFeedCursorSchema>;
export const PlayCursorClaimsSchema = z.object({
  contractVersion, deviceProfile: PlayDeviceProfileSchema, filterHash: digest, batchId: id,
  sessionHash: digest, lastScanned: count, expiresAt: z.string().datetime(),
}).strict();
export type PlayCursorClaims = z.infer<typeof PlayCursorClaimsSchema>;
export interface PlayCursorSigner {
  sign(claims: PlayCursorClaims): Promise<PlayFeedCursor>;
  verify(cursor: PlayFeedCursor, binding: Omit<PlayCursorClaims, "expiresAt" | "lastScanned">,
    now: Date): Promise<PlayCursorClaims | null>;
}

const presentation = { candidateId: id, releaseId, projectIdentity: id, ticket: z.string().regex(/^[a-zA-Z0-9._-]{22,2048}$/) };
const card = z.object({
    ...presentation, title: z.string().min(1).max(CLOUD_LIMITS.maxTitleLength),
    artifactDigest: digest, manifestDigest: digest, deviceProfile: PlayDeviceProfileSchema,
    poster: z.enum(["jpg", "webp", "png"]), remix,
    seqFloor: count.positive().optional(),
}).strict();
export const PlayFeedPageSchema = z.object({
  version: z.literal(2).optional(), batchId: id, catalogRevision: count, nextCursor: PlayFeedCursorSchema.nullable(),
  cards: z.array(z.union([
    card.extend({kind: z.literal("signed_autoplay").optional(), entry: path}),
    card.extend({kind: z.literal("ugc_poster_click"), author: z.string().min(1).max(128),
      entry: z.never().optional(), remix: remix.refine(v => !v.allowed && !v.editableSnapshot)}),
  ])).max(CLOUD_LIMITS.maxFeedPageSize),
}).strict().refine(p => new Set(p.cards.map(c => c.projectIdentity)).size === p.cards.length &&
  p.cards.every(c => (c.kind !== undefined) === (p.version === 2)));
export type PlayFeedPage = z.infer<typeof PlayFeedPageSchema>;
export const PlayObservationBatchSchema = z.object({
  batchId: id, sessionId: id, observations: z.array(z.object({
    ...presentation, seq: count.positive(), seen: z.boolean(), activeMs: count, replayCount: count,
    completed: z.boolean(), gameSignal: z.enum(["game_over", "error", "context_lost"]).optional(),
  }).strict()).min(1).max(64),
}).strict();
export type PlayObservationBatch = z.infer<typeof PlayObservationBatchSchema>;
export const PlayMountConfigSchema = z.object({
  identity: PlayMountIdentitySchema, contractVersion, challenge: PlayChallengeSchema,
  muted: z.literal(true), inputOwner: z.literal(false),
}).strict();
export type PlayMountConfig = z.infer<typeof PlayMountConfigSchema>;

/** Use a dedicated server key. Claims carry only hashed viewer and filter identities. */
export async function createPlayCursorSigner(secret: Uint8Array): Promise<PlayCursorSigner> {
  if (secret.byteLength < 32) throw new Error("Missing play signing key");
  const key = await crypto.subtle.importKey("raw", new Uint8Array(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  const encode = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  function decode(s: string) {
    const bytes = Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
    if (encode(bytes) !== s) throw new Error("Noncanonical cursor");
    return bytes;
  }
  const encoder = new TextEncoder();
  return {
    async sign(claims) {
      const payload = encode(encoder.encode(JSON.stringify(PlayCursorClaimsSchema.parse(claims))));
      const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
      return PlayFeedCursorSchema.parse(payload + "." + encode(new Uint8Array(signature)));
    },
    async verify(cursor, binding, now) {
      try {
        const [payload, signature] = PlayFeedCursorSchema.parse(cursor).split(".");
        if (!payload || !signature || !await crypto.subtle.verify("HMAC", key, decode(signature), encoder.encode(payload))) {
          return null;
        }
        const claims = PlayCursorClaimsSchema.parse(JSON.parse(new TextDecoder().decode(decode(payload))));
        return Date.parse(claims.expiresAt) > now.getTime() && claims.batchId === binding.batchId
          && claims.sessionHash === binding.sessionHash && claims.deviceProfile === binding.deviceProfile
          && claims.contractVersion === binding.contractVersion && claims.filterHash === binding.filterHash ? claims : null;
      } catch {
        return null;
      }
    },
  };
}
