import {
  PlayRenewalLeaseSchema, CompleteRenewalSchema, PlayManifestSchema, PlayRenewalClaimSchema, ReadRenewalArtifactSchema, StudioBuildSchema,
  type PlayRenewalLease, type PlayRenewalResult,
} from "@pressmake/cloud-contract";
import { generateOpaqueId, sha256Hex } from "../auth/pkce.js";
import type { CloudWorkerEnv } from "../env.js";
import type { FeatureServices } from "../feature-routes.js";
import { releaseCoverKey } from "../storage/r2-store.js";
import { buildFileKey, sealedPlay } from "../studio/builds.js";
import { conditionalBatch, digest, parse, record, requireStudio, sql, type StudioContext } from "../studio/core.js";
import { trustDigest, verifyReceipt, type CheckerTrust } from "../studio/receipts.js";
import { readVerified, storeJson, tenant } from "../studio/sources.js";
import type { Device } from "./authority.js";
import { FILE_GRAPH, intact } from "./catalog.js";

const MINUTE = 60_000;
const BATCH = 8;
// Drive claims from the scheduled range before expanding the public build
// view. The scheduler and fenced reads have different candidate sets.
const publicProfiles = (scheduled: boolean) => `
  FROM play_profile_checks d ${scheduled ? "INDEXED BY play_scheduled_renewal" : ""}
  ${scheduled ? "CROSS JOIN" : "JOIN"} play_public_builds v USING(release_id,artifact_digest)
  JOIN releases r USING(release_id)
  JOIN play_profiles f ON f.release_id=d.release_id
  JOIN studio_builds b ON b.build_id=v.build_id
  LEFT JOIN studio_checks c ON c.check_id=d.check_id
  WHERE d.renewal_attempts<4 AND NOT EXISTS (
    SELECT 1 FROM studio_checks bad WHERE bad.build_id=v.build_id AND bad.device_profile=d.device_profile
      AND bad.purpose IN ('play','featured') AND bad.result='failed'
      AND (c.checked_at IS NULL OR julianday(bad.checked_at)>=julianday(c.checked_at)))
    AND d.eligibility IN ('pending','eligible','featured') AND r.cover_bytes>0
    AND v.checker_id=?1 AND v.policy_version=?2`;
const PUBLIC = publicProfiles(false);
const SCHEDULED = `${publicProfiles(true)} AND d.lease_owner IS NULL AND d.next_attempt_at<=?3`;

interface Due {
  release_id: string;
  device_profile: Device;
  generation: number;
  check_id: string | null;
  renewal_attempts: number;
  expires_at: string | null;
  lease_until: string | null;
}

function retryTime(now: Date, failures: number) {
  return new Date(+now + [15, 30, 60][Math.min(failures, 2)]! * MINUTE).toISOString();
}

// A platform-owned list of stable public project IDs only affects ordering.
// Neither a project name nor a template chosen by an author grants priority.
async function curated(ctx: FeatureServices) {
  const obj = await ctx.objects.get("platform/play/curated.json");
  const ids = obj && obj.size <= 8192 ? await obj.json<unknown>().catch(() => null) : null;
  return JSON.stringify(Array.isArray(ids) ? ids.filter(id => typeof id === "string").slice(0, 64) : []);
}

function configured(env: CheckerTrust) {
  return env.STUDIO_CHECK_PUBLIC_KEY && env.STUDIO_POLICY_VERSION && env.STUDIO_CHECKER_ID && env.STUDIO_CHECK_TOOLCHAIN;
}

export async function scheduleRenewals(ctx: FeatureServices, env: CheckerTrust) {
  if (env.PLAY_LEGACY_RENEWAL_ENABLED === "0" || !configured(env)) return;
  const now = ctx.now();
  const at = now.toISOString();
  const args = [env.STUDIO_CHECKER_ID, env.STUDIO_POLICY_VERSION, at];
  const db = ctx.repository;
  const alerts = await db.prepare(`SELECT d.release_id,d.device_profile,c.expires_at ${PUBLIC}
    AND julianday(c.expires_at)>julianday(?3) AND julianday(c.expires_at)<julianday(?3,'+1 hour')
    ORDER BY c.expires_at LIMIT 32`).bind(...args).all<Due>();
  for (const {release_id, device_profile, expires_at} of alerts.results) {
    console.warn(JSON.stringify({event: "play_receipt_expiring", release_id, device_profile, expires_at}));
  }
  const rows = await db.prepare(`SELECT d.release_id,d.device_profile,d.generation,d.renewal_attempts,
    d.check_id,d.lease_until,c.expires_at ${PUBLIC}
    AND ((d.lease_until IS NULL AND d.next_attempt_at IS NULL AND
      (d.eligibility='pending' OR julianday(c.expires_at)<=julianday(?3,'+6 hours')
        OR d.trust_digest<>?5)) OR d.lease_until<=?3)
    ORDER BY (b.project_id IN (SELECT value FROM json_each(?4))) DESC,
      (d.lease_until IS NOT NULL) DESC, c.expires_at,d.updated_at,d.release_id,d.device_profile
    LIMIT ${BATCH}`).bind(...args, await curated(ctx), await trustDigest(env)).all<Due>();
  if (!rows.results.length) return;
  const writes = await Promise.all(rows.results.map(async row => {
    const timeout = row.lease_until !== null;
    const dueSoon = row.expires_at && Date.parse(row.expires_at) - +now < 60 * MINUTE;
    const slot = parseInt((await digest([row.release_id, row.device_profile])).slice(0, 8), 16) % (15 * MINUTE);
    const next = timeout ? row.renewal_attempts >= 3 ? null : retryTime(now, row.renewal_attempts)
      : new Date(+now + (dueSoon ? 0 : slot)).toISOString();
    return db.prepare(`UPDATE play_profile_checks SET next_attempt_at=?,
      last_renewal_error=CASE WHEN lease_until IS NOT NULL THEN 'LEASE_EXPIRED' ELSE last_renewal_error END,
      renewal_attempts=MIN(2147483647,renewal_attempts+?),lease_until=NULL,lease_owner=NULL,updated_at=?,
      eligibility=CASE WHEN ? THEN 'pending' ELSE eligibility END
      WHERE release_id=? AND device_profile=? AND generation=? AND check_id IS ? AND lease_until IS ?
        AND next_attempt_at IS NULL AND eligibility IN ('pending','eligible','featured')`)
      .bind(next, Number(timeout), at, Number(!!row.expires_at && Date.parse(row.expires_at) <= +now),
        row.release_id, row.device_profile, row.generation, row.check_id, row.lease_until);
  }));
  await db.batch(writes);
}

// Repeat the writer priority check inside the same UPDATE as lease assignment.
const NO_PROJECT_WRITER = `NOT EXISTS (SELECT 1 FROM studio_jobs j
  JOIN users u ON u.id=j.user_id AND u.suspended_at IS NULL
  JOIN studio_projects s ON s.writer_job_id=j.job_id AND s.project_id=j.project_id
  WHERE s.project_id=b.project_id AND s.archived_at IS NULL AND j.cancelled_at IS NULL AND j.status IN ('queued','running','waiting'))`;

// Serialize against the target project only.
// Avoid polling R2 for the curated list on every idle writer claim.
export async function renewalDue(req: FeatureServices, env: CheckerTrust) {
  if (env.PLAY_LEGACY_RENEWAL_ENABLED === "0" || !configured(env)) return false;
  return !!await req.repository.prepare(`SELECT 1 ${SCHEDULED} AND ${NO_PROJECT_WRITER} LIMIT 1`)
    .bind(env.STUDIO_CHECKER_ID, env.STUDIO_POLICY_VERSION, req.now().toISOString()).first();
}

interface Target extends Due {
  author_id: string;
  build_id: string;
  artifact_digest: string;
  manifest_digest: string;
  declarations_json: string;
  cover_bytes: number;
  eligibility: string;
  claimed_at: string;
  previous_purpose: string | null;
}

type Fence = Pick<PlayRenewalLease, "releaseId" | "generation" | "leaseOwner" | "leaseUntil" | "deviceProfile">;
const fenceArgs = (f: Fence) => [f.releaseId, f.deviceProfile, f.generation, f.leaseOwner, f.leaseUntil];
const FENCE = `release_id=? AND device_profile=? AND generation=? AND lease_owner=? AND lease_until=?
  AND lease_until>? AND eligibility IN ('pending','eligible','featured')`;

async function target(req: FeatureServices, env: CheckerTrust, fence: Fence, key?: string) {
  requireStudio(configured(env), "CHECK_REQUIRED", 403);
  const row = await req.repository.prepare(`SELECT d.*,v.author_id,v.build_id,f.manifest_digest,
    f.declarations_json,r.cover_bytes,c.purpose AS previous_purpose,c.expires_at
    ${PUBLIC}
    AND d.release_id=?3 AND d.device_profile=?4 AND d.generation=?5 AND d.lease_owner=?6
    AND d.lease_until=?7 AND d.lease_until>?8 AND ${FILE_GRAPH}`)
    .bind(env.STUDIO_CHECKER_ID, env.STUDIO_POLICY_VERSION, ...fenceArgs(fence), req.now().toISOString()).first<Target>();
  requireStudio(row, "STALE_LEASE", 409);
  const ctx: StudioContext = {...req, ownerId: row.author_id};
  const build = parse(StudioBuildSchema, record((await sql(ctx, "SELECT * FROM studio_builds WHERE build_id=?",
    row.build_id).first()) ?? {}));
  const play = parse(PlayManifestSchema, JSON.parse(row.declarations_json));
  const purpose = row.eligibility === "featured" || row.previous_purpose === "featured" ? "featured" : "play";
  const renewalKey = await digest([row.release_id, row.build_id, row.artifact_digest, purpose,
    row.device_profile, build.policyVersion, row.check_id, row.renewal_attempts + 1]);
  requireStudio(key === undefined || key === renewalKey, "STALE_LEASE", 409);
  requireStudio(build.status === "verified" && build.kind === "formal" && build.artifactDigest === row.artifact_digest &&
    play.releaseId === row.release_id && play.artifactDigest === build.artifactDigest &&
    play.projectId === build.projectId && play.runtimeVersion === build.runtimeVersion &&
    await sha256Hex(row.declarations_json) === row.manifest_digest, "CHECK_REQUIRED", 403);
  const lease = {...fence, renewalKey};
  const challenge = await digest([renewalKey, fence.leaseOwner, fence.generation, row.manifest_digest,
    build, await trustDigest(env)]);
  return {ctx, row, claim: parse(PlayRenewalClaimSchema, {lease, purpose, challenge, build, play,
    targetRevision: build.revision, targetBuildId: build.buildId, manifestDigest: row.manifest_digest,
    checkerId: env.STUDIO_CHECKER_ID, toolchainDigest: env.STUDIO_CHECK_TOOLCHAIN})};
}

async function validateArtifact({ctx, row, claim}: Awaited<ReturnType<typeof target>>) {
  const {build, play} = claim;
  const sealed = await sealedPlay(ctx, build);
  const published = {...sealed, releaseId: play.releaseId, remix: play.remix,
    splash: {...sealed.splash, poster: play.splash.poster}};
  requireStudio(await digest(published) === await digest(play) &&
    await intact(ctx, {manifest: play, coverBytes: row.cover_bytes}), "CHECK_REQUIRED", 403);
}

async function retry(ctx: Pick<FeatureServices, "repository" | "now">, lease: Fence, attempts: number, error: string): Promise<PlayRenewalResult> {
  const now = ctx.now();
  const nextAttemptAt = attempts >= 3 ? null : retryTime(now, attempts);
  const changed = await ctx.repository.prepare(`UPDATE play_profile_checks SET lease_owner=NULL,lease_until=NULL,
    updated_at=?,next_attempt_at=?,last_renewal_error=?,renewal_attempts=MIN(2147483647,renewal_attempts+1),
    eligibility=CASE WHEN EXISTS (SELECT 1 FROM studio_checks c WHERE c.check_id=play_profile_checks.check_id
      AND julianday(c.expires_at)<=julianday(?)) THEN 'pending' ELSE eligibility END
    WHERE ${FENCE}`).bind(now.toISOString(), nextAttemptAt, error, now.toISOString(), ...fenceArgs(lease), now.toISOString()).run();
  requireStudio(changed.meta.changes, "STALE_LEASE", 409);
  return nextAttemptAt ? {status: "retry", nextAttemptAt} : {status: "review"};
}

export async function claimRenewal(req: FeatureServices, env: CloudWorkerEnv) {
  if (env.PLAY_LEGACY_RENEWAL_ENABLED === "0" || !configured(env)) return null;
  const now = req.now();
  const leaseOwner = generateOpaqueId("renew");
  const leaseUntil = new Date(+now + 10 * MINUTE).toISOString();
  const row = await req.repository.prepare(`UPDATE play_profile_checks SET
    lease_owner=?5,lease_until=?6,claimed_at=?3,generation=generation+1,next_attempt_at=NULL,updated_at=?3,
    eligibility=CASE WHEN EXISTS (SELECT 1 FROM studio_checks c WHERE c.check_id=play_profile_checks.check_id
      AND julianday(c.expires_at)<=julianday(?3)) THEN 'pending' ELSE eligibility END
    WHERE rowid=(SELECT d.rowid ${SCHEDULED}
      AND ${NO_PROJECT_WRITER}
      ORDER BY (b.project_id IN (SELECT value FROM json_each(?4))) DESC,
        d.next_attempt_at,d.release_id,d.device_profile LIMIT 1)
    RETURNING release_id,device_profile,generation,renewal_attempts`)
    .bind(env.STUDIO_CHECKER_ID, env.STUDIO_POLICY_VERSION, now.toISOString(), await curated(req),
      leaseOwner, leaseUntil).first<Due>();
  if (!row) return null;
  const fence = {releaseId: row.release_id, deviceProfile: row.device_profile, generation: row.generation,
    leaseOwner, leaseUntil};
  try {
    const item = await target(req, env, fence);
    await validateArtifact(item);
    return item.claim;
  } catch (error) {
    await retry(req, fence, row.renewal_attempts, "ARTIFACT_UNAVAILABLE");
    throw error;
  }
}

// Renew only a live lease on the same published graph. The challenge binds
// its generation, owner and renewal key, independent of the rotating expiry.
export async function heartbeatRenewal(req: FeatureServices, env: CloudWorkerEnv, body: unknown) {
  const lease = parse(PlayRenewalLeaseSchema, body);
  const {ctx, row} = await target(req, env, lease, lease.renewalKey);
  const now = ctx.now();
  const leaseUntil = new Date(+now + 10 * MINUTE).toISOString();
  const changed = await ctx.repository.prepare(`UPDATE play_profile_checks SET lease_until=?,updated_at=?,
    eligibility=CASE WHEN ? OR (eligibility IN ('eligible','featured') AND NOT EXISTS (
      SELECT 1 FROM play_valid_attestations a WHERE a.check_id=play_profile_checks.check_id
        AND a.release_id=play_profile_checks.release_id AND a.device_profile=play_profile_checks.device_profile
    )) THEN 'pending' ELSE eligibility END
    WHERE ${FENCE} AND artifact_digest=? AND check_id IS ?`)
    .bind(leaseUntil, now.toISOString(), Number(!!row.expires_at && Date.parse(row.expires_at) <= +now), ...fenceArgs(lease), now.toISOString(), row.artifact_digest, row.check_id).run();
  requireStudio(changed.meta.changes, "STALE_LEASE", 409);
  return { ...lease, leaseUntil };
}

export async function readRenewalArtifact(req: FeatureServices, env: CloudWorkerEnv, body: unknown): Promise<Response> {
  const {lease, digest: hash} = parse(ReadRenewalArtifactSchema, body);
  const {ctx, claim, row} = await target(req, env, lease, lease.renewalKey);
  const file = claim.play.files.find(f => f.digest === hash);
  const poster = claim.play.splash.poster;
  requireStudio(file || poster.digest === hash, "PROJECT_FORBIDDEN", 404);
  const path = file ? buildFileKey(ctx.ownerId, claim.build.buildId, file.path)
    : releaseCoverKey(lease.releaseId, poster.extension);
  const bytes = await readVerified(ctx, path, hash, file?.bytes ?? row.cover_bytes);
  requireStudio(await sql(ctx, `SELECT 1 FROM play_profile_checks WHERE ${FENCE}`,
    ...fenceArgs(lease), ctx.now().toISOString()).first(), "STALE_LEASE", 409);
  return new Response(new Uint8Array(bytes), {headers: {"cache-control": "no-store", "content-type": "application/octet-stream"}});
}

export async function completeRenewal(req: FeatureServices, env: CloudWorkerEnv, body: unknown): Promise<PlayRenewalResult> {
  const input = parse(CompleteRenewalSchema, body);
  const {lease} = input;
  const item = await target(req, env, lease, lease.renewalKey);
  const {ctx, row, claim} = item;
  if ("errorCode" in input) return retry(ctx, lease, row.renewal_attempts, input.errorCode);
  const {signed} = input;
  const c = signed.check;
  const failed = c.result === "failed";
  const start = Date.parse(c.checkedAt);
  const expiry = Date.parse(c.expiresAt);
  requireStudio(c.purpose === claim.purpose && c.deviceProfile === lease.deviceProfile &&
    start >= Date.parse(row.claimed_at) && start <= +ctx.now() && expiry > +ctx.now() &&
    expiry - start <= 24 * 60 * MINUTE && c.challengeDigest === await sha256Hex(claim.challenge) &&
    await verifyReceipt(signed, env, claim.build, failed ? "failed" : "passed"), "CHECK_REQUIRED", 403);
  await validateArtifact(item);
  const hash = await storeJson(ctx, signed);
  const receiptKey = tenant(ctx) + "/receipt/" + c.checkId;
  const stored = await ctx.objects.put(receiptKey, hash, {onlyIf: {etagDoesNotMatch: "*"}});
  requireStudio(stored || await (await ctx.objects.get(receiptKey))?.text() === hash, "CHECK_REQUIRED", 403);
  const trust = await trustDigest(env);
  const at = ctx.now().toISOString();
  requireStudio(expiry > Date.parse(at), "CHECK_REQUIRED", 403);
  const eligibility = failed ? "revoked" : c.purpose === "featured" ? "featured" : "eligible";
  await conditionalBatch(ctx, "STALE_LEASE", [
    sql(ctx, `INSERT INTO studio_checks(check_id,build_id,artifact_digest,purpose,device_profile,policy_version,
      checker_id,authority,challenge_digest,receipt_digest,checked_at,expires_at,result)
      VALUES(?,?,?,?,?,?,?,'trusted_checker',?,?,?,?,?)`,
      c.checkId,c.buildId,c.artifactDigest,c.purpose,c.deviceProfile,c.policyVersion,c.checkerId,
      c.challengeDigest,c.receiptDigest,c.checkedAt,c.expiresAt,c.result),
    sql(ctx, `UPDATE play_profile_checks SET check_id=?,eligibility=?,trust_digest=?,updated_at=?,
      renewal_attempts=0,last_renewal_error=?,lease_owner=NULL,lease_until=NULL,next_attempt_at=NULL
      WHERE ${FENCE} AND check_id IS ? AND artifact_digest=? AND claimed_at=?
        AND EXISTS (SELECT 1 FROM play_public_builds v JOIN play_profiles f USING(release_id,artifact_digest)
          WHERE v.release_id=? AND v.build_id=? AND v.policy_version=? AND v.checker_id=? AND f.manifest_digest=?)`,
      c.checkId, eligibility, trust, at, failed ? "SIGNED_REGRESSION" : null, ...fenceArgs(lease), at, row.check_id,
      c.artifactDigest, row.claimed_at, lease.releaseId, c.buildId, c.policyVersion, c.checkerId, claim.manifestDigest),
  ], [
    sql(ctx, `UPDATE play_profiles SET check_id=?,eligibility=? WHERE release_id=? AND device_profile=?`,
      // Withdrawing one device must not disable the other device or the
      // independent source grant. Only administrative removal revokes the parent.
      c.checkId, failed ? "pending" : eligibility, lease.releaseId, lease.deviceProfile),
  ]);
  return {status: failed ? "revoked" : "renewed", checkId: c.checkId};
}
