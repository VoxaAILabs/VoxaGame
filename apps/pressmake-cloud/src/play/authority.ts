import {
  PlayCursorClaimsSchema,
  PlayDeviceProfileSchema,
  PlayFeedCursorSchema,
  createPlayCursorSigner,
  type PlayCursorClaims,
  type PlayObservationBatch,
} from "@pressmake/cloud-contract";
import {
  bytesToBase64Url, generateOpaqueId, hashWithPepper, parseCookieHeader, sha256Bytes, timingSafeEqualText,
} from "../auth/pkce.js";
import type { FeatureRequest } from "../feature-routes.js";

export const SESSION_COOKIE = "__Host-pm_play";
export const SESSION_TTL = 24 * 60 * 60;
export const TICKET_MS = 15 * 60_000;
export type Device = PlayCursorClaims["deviceProfile"];
export type Observation = PlayObservationBatch["observations"][number];
type Presentation = Pick<Observation, "candidateId" | "projectIdentity" | "releaseId">;
export interface Audience {
  sessionId: string;
  sessionHash: string;
  userId: string | null;
}

// Derive separate server keys from the Worker secret. Neither the viewer token
// nor an account identifier is put into cursors, tickets or shared snapshots.
export async function signingKey(secret: string, purpose: string) {
  return sha256Bytes("pressmake/play/v1/" + purpose + "\0" + secret);
}

export async function sign(secret: string, domain: string, fields: readonly unknown[]) {
  const key = await crypto.subtle.importKey("raw", new Uint8Array(await signingKey(secret, domain)),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new TextEncoder().encode(JSON.stringify(fields));
  return bytesToBase64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, bytes)));
}

export async function audience(ctx: FeatureRequest, postedId?: string): Promise<Audience | null> {
  const header = ctx.request.headers.get("x-play-session-id");
  const query = ctx.url.searchParams.get("sessionId");
  const cookie = parseCookieHeader(ctx.request.headers.get("cookie")).get(SESSION_COOKIE);
  const sessionId = header ?? query ?? cookie ?? postedId ?? generateOpaqueId("play");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)
    || (query !== null && sessionId !== query) || (postedId && sessionId !== postedId)) return null;
  const auth = await ctx.authenticate();
  if (auth.kind === "suspended") return null;
  const userId = auth.kind === "authenticated" ? auth.session.user.id : null;
  const sessionHash = await hashWithPepper(ctx.config.hashPepper, "play_session", JSON.stringify([sessionId, userId]));
  return { sessionId, sessionHash, userId };
}

export async function cursorSigner(ctx: FeatureRequest) {
  return createPlayCursorSigner(await signingKey(ctx.config.hashPepper, "cursor"));
}

export async function verifyCursor(ctx: FeatureRequest, token: string,
  binding: Pick<PlayCursorClaims, "sessionHash" | "deviceProfile" | "filterHash">) {
  try {
    const cursor = PlayFeedCursorSchema.parse(token);
    // This is an untrusted hint only. Authenticate it before any object lookup,
    // then require an exact match with the stored immutable batch identity.
    const payload = cursor.split(".")[0]!.replaceAll("-", "+").replaceAll("_", "/");
    const hint = PlayCursorClaimsSchema.parse(JSON.parse(atob(payload)));
    const signer = await cursorSigner(ctx);
    return signer.verify(cursor, { ...binding, contractVersion: 1, batchId: hint.batchId }, ctx.now());
  } catch {
    return null;
  }
}

export async function issueTicket(secret: string, sessionHash: string, batchId: string,
  card: Presentation, device: Device, manifestDigest: string, issued: number): Promise<string> {
  const signature = await sign(secret, "impression", [sessionHash, batchId, card.candidateId,
    card.projectIdentity, card.releaseId, device, manifestDigest, issued]);
  return [issued, device, manifestDigest, signature].join(".");
}

export async function validateTicket(secret: string, sessionHash: string, batchId: string,
  observation: Observation, now: number) {
  const [time, device, digest] = observation.ticket.split(".");
  const profile = PlayDeviceProfileSchema.safeParse(device);
  const issued = Number(time);
  if (!profile.success || !digest || !/^[a-f0-9]{64}$/.test(digest) ||
    !Number.isSafeInteger(issued) || issued > now || now - issued >= TICKET_MS) return null;
  const expected = await issueTicket(secret, sessionHash, batchId, observation, profile.data, digest, issued);
  return timingSafeEqualText(expected, observation.ticket) ? { issued, device: profile.data, digest } : null;
}
