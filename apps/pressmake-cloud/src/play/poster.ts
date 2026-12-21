import { PlayManifestSchema, type PlayFeedPage } from "@pressmake/cloud-contract";
import { generateRandomToken, parseCookieHeader, sha256Hex, timingSafeEqualText } from "../auth/pkce.js";
import type { FeatureRequest } from "../feature-routes.js";
import { liveStatic, type LivePublication } from "../studio/static.js";
import { audience, SESSION_COOKIE, sign, type Audience, type Device } from "./authority.js";
import { intact } from "./catalog.js";

export async function availableShare(ctx: FeatureRequest, releaseId: string) {
  const item = await liveStatic(ctx.repository, ctx.config, releaseId, ctx.now());
  return item && await intact(ctx, {manifest: PlayManifestSchema.parse(JSON.parse(item.manifest_json)),
    coverBytes: item.cover_bytes}) ? item : null;
}

async function reservation(ctx: FeatureRequest, session: string, where: string, args: string[]) {
  return ctx.repository.prepare(`SELECT a.allocation_id,a.batch_id,a.release_id,a.device_profile,a.expires_at,
    d.device_generation FROM trial_allocations a JOIN ugc_live_distribution d USING(release_id,device_profile)
    WHERE a.state IN ('issued','visible') AND a.session_hash=? AND a.generation=d.device_generation
    AND a.issued_at<=? AND a.expires_at>? AND ${where} ORDER BY a.issued_at,a.allocation_id LIMIT 1`)
    .bind(session, ctx.now().toISOString(), ctx.now().toISOString(), ...args)
    .first<{allocation_id: string; batch_id: string; release_id: string; device_profile: Device;
      expires_at: string; device_generation: number}>();
}

async function ticket(ctx: FeatureRequest, viewer: Audience, item: LivePublication,
  a: NonNullable<Awaited<ReturnType<typeof reservation>>>) {
  return sign(ctx.config.hashPepper, "ugc_poster_click/v2", [viewer.sessionHash, a.batch_id, a.allocation_id,
    item.project_key, item.release_id, item.artifact_digest_hex, item.manifest_digest, a.device_profile,
    item.generation, a.device_generation, a.expires_at]);
}

export async function allocatedPoster(ctx: FeatureRequest, viewer: Audience, batchId: string,
  device: Device): Promise<PlayFeedPage["cards"][number] | null> {
  if (parseCookieHeader(ctx.request.headers.get("cookie")).get(SESSION_COOKIE) !== viewer.sessionId) return null;
  const a = await reservation(ctx, viewer.sessionHash, "a.batch_id=? AND a.device_profile=?", [batchId, device]);
  if (!a) return null;
  const item = await availableShare(ctx, a.release_id);
  if (!item || item.author_id === viewer.userId) return null;
  return {kind: "ugc_poster_click", candidateId: a.allocation_id, releaseId: item.release_id,
    projectIdentity: item.project_key, author: item.author_name, title: item.title, poster: item.cover_extension,
    deviceProfile: device, manifestDigest: item.manifest_digest, artifactDigest: item.artifact_digest_hex,
    remix: {allowed: false, editableSnapshot: false}, ticket: await ticket(ctx, viewer, item, a)};
}

export async function permit(ctx: FeatureRequest, item: LivePublication, form: URLSearchParams) {
  const db = ctx.repository;
  const token = generateRandomToken();
  const now = ctx.now();
  const expiry = new Date(+now + 30_000).toISOString();
  const writes = [];
  let attempt: string | null = null;
  if (form.has("ticket")) {
    if (!ctx.config.ugcTrialEnabled || !ctx.config.playFeedEnabled) return null;
    const cookie = parseCookieHeader(ctx.request.headers.get("cookie")).get(SESSION_COOKIE);
    const viewer = cookie && await audience(ctx, cookie);
    if (!viewer || viewer.userId === item.author_id) return null;
    const a = await reservation(ctx, viewer.sessionHash, "a.allocation_id=? AND a.release_id=?",
      [form.get("candidateId") ?? "", item.release_id]);
    if (!a || !timingSafeEqualText(form.get("ticket")!, await ticket(ctx, viewer, item, a))) return null;
    attempt = generateRandomToken();
    writes.push(db.prepare(`UPDATE trial_allocations SET state='clicked' WHERE allocation_id=?
      AND state IN ('issued','visible') AND expires_at>? AND EXISTS (SELECT 1 FROM ugc_live_distribution
        WHERE release_id=? AND device_profile=? AND device_generation=?)`)
      .bind(a.allocation_id, now.toISOString(), item.release_id, a.device_profile, a.device_generation),
      db.prepare(`INSERT INTO trial_attempts(attempt_id,allocation_id,state,expires_at)
        SELECT ?,?,'issued',? WHERE changes()=1`).bind(attempt, a.allocation_id, expiry));
  } else {
    // Share clicks carry a fresh poster capability, never a distribution ticket.
    const until = Number(form.get("until"));
    if (!Number.isSafeInteger(until) || until <= +now || until > +now + 900_000 ||
        !timingSafeEqualText(form.get("share") ?? "", await shareToken(ctx, item, until))) return null;
  }
  writes.push(db.prepare(`INSERT INTO ugc_launch_permits(token_hash,release_id,generation,expires_at,attempt_id)
    SELECT ?,release_id,generation,?,? FROM ugc_live_publications WHERE release_id=? AND generation=?`)
    .bind(await sha256Hex(token), expiry, attempt, item.release_id, item.generation),
    db.prepare("SELECT CASE WHEN changes()<>1 THEN abs(-9223372036854775808) END"));
  await db.batch(writes);
  return token;
}

export function shareToken(ctx: FeatureRequest, item: LivePublication, until: number) {
  return sign(ctx.config.hashPepper, "static-share/v1", [item.release_id, item.manifest_digest, item.generation, until]);
}
