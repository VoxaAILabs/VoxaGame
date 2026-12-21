import { generateOpaqueId, hashWithPepper, parseCookieHeader } from "../auth/pkce.js";
import { extractClientIp, utcHourKey } from "../env.js";
import type { FeatureRequest, FeatureServices } from "../feature-routes.js";
import { SESSION_COOKIE, type Audience, type Device } from "./authority.js";

export async function requestBudget(ctx: FeatureRequest, metric: string, limit: number) {
  const now = ctx.now();
  const scope = await hashWithPepper(ctx.config.hashPepper,"trial_ip",extractClientIp(ctx.request));
  const result = await ctx.repository.prepare(`INSERT INTO quota_counters(scope_key,metric,window_key,value,updated_at)
    VALUES (?,?,?,1,?) ON CONFLICT(scope_key,metric,window_key) DO UPDATE SET value=value+1,updated_at=excluded.updated_at
    WHERE value<?`).bind(scope,metric,utcHourKey(now),now.toISOString(),limit).run();
  return !!result.meta.changes;
}

// A caller-selected play session alone is not a stable identity. Aggregate across tabs and profiles.
export async function trialViewer(ctx: FeatureRequest, viewer: Audience) {
  if (!ctx.config.trialPercent || !ctx.config.ugcTrialEnabled || !ctx.config.ugcStaticEnabled || !viewer.userId ||
      parseCookieHeader(ctx.request.headers.get("cookie")).get(SESSION_COOKIE)!==viewer.sessionId) return null;
  return hashWithPepper(ctx.config.hashPepper,"trial_viewer",viewer.userId);
}

export const spacing = (percent: number) => Math.ceil(100 / Math.min(10,percent))-1;

// Credit distinct, actually observed projects. Never recycle a late observation across a reservation.
export function credit(ctx: FeatureRequest, viewer: string, project: string, issuedAt: number) {
  return ctx.repository.prepare(`INSERT OR IGNORE INTO trial_credits(viewer_hash,project_id,seen_at)
    SELECT ?1,?2,?3 WHERE changes()=1 AND NOT EXISTS (SELECT 1 FROM trial_slots WHERE viewer_hash=?1
      AND (issued_at>=?4 OR (state='issued' AND expires_at>?3) OR visible_at>=?4))`)
    .bind(viewer,project,ctx.now().toISOString(),new Date(issuedAt).toISOString());
}

// Run selection and charging in one SQLite statement. The trigger opens a trial only for
// the actual winner. Unseen expired reservations release capacity but never earn credit.
const RESERVE = `WITH candidates AS (
  SELECT u.release_id,u.project_key,u.author_id,u.policy_version,u.artifact_digest_hex,u.manifest_digest,u.cover_digest,
    d.device_profile,d.generation+(d.state='share_only') AS epoch,
    g.cover_cluster,g.template_cluster,g.author_cluster
  FROM trial_groups g JOIN ugc_live_publications u USING(release_id)
    JOIN ugc_distribution d USING(release_id)
  WHERE u.opted_in=1 AND u.review_version=?1 AND d.device_profile=?2 AND d.state IN ('share_only','trial')
    AND u.author_id<>?3 AND u.policy_version=?4
    AND NOT EXISTS (SELECT 1 FROM trial_cooldowns h WHERE h.project_id=u.project_key
      AND h.device_profile=d.device_profile AND h.until_at>?5)
    AND NOT EXISTS (SELECT 1 FROM trial_slots s
      WHERE (s.author_id=u.author_id OR s.author_cluster=g.author_cluster) AND s.project_id<>u.project_key
        AND (substr(s.issued_at,1,10)=substr(?5,1,10) OR EXISTS (
          SELECT 1 FROM ugc_distribution active WHERE active.release_id=s.release_id
            AND active.device_profile=s.device_profile AND active.state='trial'
            AND julianday(s.issued_at)>julianday(?5,'-7 days')) OR
          (s.state IN ('issued','visible') AND s.expires_at>?5) OR (s.state IN ('clicked','launch_consumed') AND s.deadline>?5)))
    AND NOT EXISTS (SELECT 1 FROM trial_slots WHERE viewer_hash=?6 AND state='issued' AND expires_at>?5)
    AND (SELECT count(*) FROM trial_credits WHERE viewer_hash=?6 AND spent=0
      AND julianday(seen_at)>julianday(?5,'-1 day'))>=?7
), eligible AS (
  SELECT c.*,
    (SELECT max(s.rowid) FROM trial_slots s WHERE s.author_cluster=c.author_cluster) AS last_turn
  FROM candidates c LEFT JOIN trial_slots s
    ON s.device_profile=c.device_profile AND (s.release_id=c.release_id OR s.artifact_digest=c.artifact_digest_hex
      OR s.cover_digest=c.cover_digest OR s.cover_cluster=c.cover_cluster OR s.template_cluster=c.template_cluster)
  GROUP BY c.release_id
  HAVING count(CASE WHEN s.release_id=c.release_id AND
      (s.visible_at IS NOT NULL OR (s.state='issued' AND s.expires_at>?5)) THEN 1 END)
    < CASE WHEN count(CASE WHEN s.release_id=c.release_id AND s.visible_at IS NOT NULL AND s.state IN
        ('settled','abandoned','timeout','resource_error','forced_teardown') THEN 1 END)<5 THEN 5
      WHEN count(CASE WHEN s.release_id=c.release_id AND s.visible_at IS NOT NULL AND s.state IN
        ('settled','abandoned','timeout','resource_error','forced_teardown') THEN 1 END)<20 THEN 20 ELSE 50 END
    AND count(CASE WHEN s.viewer_hash=?6 THEN 1 END)=0 AND
    count(CASE WHEN s.visible_at IS NOT NULL OR (s.state='issued' AND s.expires_at>?5) THEN 1 END)
    < CASE WHEN count(CASE WHEN s.visible_at IS NOT NULL AND s.state IN
        ('settled','abandoned','timeout','resource_error','forced_teardown') THEN 1 END)<5 THEN 5
      WHEN count(CASE WHEN s.visible_at IS NOT NULL AND s.state IN
        ('settled','abandoned','timeout','resource_error','forced_teardown') THEN 1 END)<20 THEN 20 ELSE 50 END
)
INSERT INTO trial_slots(allocation_id,viewer_hash,network_hash,session_hash,release_id,project_id,author_id,
  device_profile,generation,policy_version,artifact_digest,manifest_digest,cover_digest,cover_cluster,template_cluster,author_cluster,batch_id,issued_at,expires_at)
SELECT ?8,?6,?9,?10,release_id,project_key,author_id,device_profile,epoch,policy_version,artifact_digest_hex,
  manifest_digest,cover_digest,cover_cluster,template_cluster,author_cluster,?11,?5,?12 FROM eligible ORDER BY last_turn,release_id LIMIT 1`;

export async function reserve(ctx: FeatureRequest, viewer: Audience, batch: string, device: Device) {
  const hash = await trialViewer(ctx,viewer);
  if (!hash || ctx.config.trialOutage) return null;
  const ip = extractClientIp(ctx.request);
  const network = ip.includes(":") ? ip.split(":").slice(0,3).join(":") : ip.split(".").slice(0,3).join(".");
  const id = generateOpaqueId("trial");
  const now = ctx.now();
  const result = await ctx.repository.prepare(RESERVE).bind(ctx.config.staticTrust.review,device,viewer.userId,
    ctx.config.staticTrust.policy,now.toISOString(),hash,spacing(ctx.config.trialPercent),id,
    await hashWithPepper(ctx.config.hashPepper,"trial_network",network),viewer.sessionHash,batch,
    new Date(+now+900000).toISOString()).run();
  return result.meta.changes ? id : null;
}

export async function expireTrials(ctx: FeatureServices) {
  const at = ctx.now().toISOString();
  await ctx.repository.batch([
    ctx.repository.prepare(`UPDATE trial_slots SET state='abandoned' WHERE
      (state IN ('issued','visible') AND expires_at<=?) OR (state IN ('clicked','launch_consumed') AND deadline<=?)`).bind(at,at),
    ctx.repository.prepare("UPDATE trial_allocations SET state='expired' WHERE state IN ('issued','visible') AND expires_at<=?").bind(at),
    ctx.repository.prepare("DELETE FROM trial_credits WHERE julianday(seen_at)<=julianday(?,'-1 day')").bind(at),
  ]);
}

// Only trusted server verification can revoke a seal. Client reports can at most pause a device.
export async function revokeIntegrity(db: FeatureServices["repository"], release: string, now: Date) {
  await db.prepare(`INSERT INTO studio_static_revocations(attestation_id,revoked_at,reason)
    SELECT attestation_id,?,'INTEGRITY_MISMATCH' FROM ugc_publications u WHERE release_id=?
      AND NOT EXISTS(SELECT 1 FROM studio_static_revocations x WHERE x.attestation_id=u.attestation_id)`)
    .bind(now.toISOString(),release).run();
}
