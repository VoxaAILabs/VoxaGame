import { CLOUD_LIMITS, PlayObservationBatchSchema } from "@pressmake/cloud-contract";
import { hashWithPepper, sha256Hex } from "../auth/pkce.js";
import { extractClientIp, utcHourKey } from "../env.js";
import type { PlayRequest } from "./authority.js";
import { jsonFail, jsonOk, readJsonBody } from "../http-utils.js";
import { SESSION_TTL, audience, validateTicket, type Observation } from "./authority.js";
import { credit, requestBudget, trialViewer } from "./trials.js";
import { candidateKey, eligible, revision } from "./catalog.js";

// Only visible, active play from the trusted shell counts. A game signal, a
// completed flag or a replay counter cannot establish a first play on its own.
export const VALID_PLAY_MS = 3000;
const CATALOG_GUARD = "(SELECT play_catalog_revision FROM community_feed_revision WHERE id=1)=?";
const COUNT_VIEW = `
  INSERT OR IGNORE INTO release_view_dedupe(release_id,viewer_hash,window_bucket,created_at)
  SELECT ?,?,?,?
  WHERE ${CATALOG_GUARD}
    AND NOT EXISTS (SELECT 1 FROM play_sessions WHERE session_hash=? AND project_identity=?
      AND (release_id<>? OR last_seq>=? OR active_ms>=${VALID_PLAY_MS}))
    AND COALESCE((SELECT value FROM quota_counters WHERE metric='view_records' AND scope_key=? AND window_key=?),0)<?
    AND COALESCE((SELECT value FROM quota_counters WHERE metric='view_records' AND scope_key=? AND window_key=?),0)<?`;

const COUNT_QUOTA = `
  INSERT INTO quota_counters(scope_key,metric,window_key,value,updated_at)
  SELECT ?,'view_records',?,1,? WHERE changes()=1
  ON CONFLICT(scope_key,metric,window_key) DO UPDATE SET value=value+1, updated_at=excluded.updated_at`;

// The frozen BEFORE INSERT trigger also runs on an UPSERT. Filter stale
// sequences in the SELECT and preserve the original seen_at before it fires.
const UPSERT = `
  INSERT INTO play_sessions(session_hash,project_identity,release_id,last_seq,active_ms,replay_count,completed,seen_at,expires_at)
  SELECT incoming.session,incoming.project,incoming.release,incoming.seq,
    MAX(incoming.active,COALESCE(old.active_ms,0)),MAX(incoming.replays,COALESCE(old.replay_count,0)),
    MAX(incoming.finished,COALESCE(old.completed,0)),COALESCE(old.seen_at,?),?
  FROM (SELECT ? AS session,? AS project,? AS release,? AS seq,? AS active,? AS replays,? AS finished) incoming
  LEFT JOIN play_sessions old ON old.session_hash=incoming.session AND old.project_identity=incoming.project
  WHERE ${CATALOG_GUARD} AND (old.release_id IS NULL OR
    (old.release_id=incoming.release AND old.last_seq<incoming.seq))
  ON CONFLICT(session_hash,project_identity) DO UPDATE SET
    last_seq=excluded.last_seq,active_ms=excluded.active_ms,replay_count=excluded.replay_count,
    completed=excluded.completed,expires_at=excluded.expires_at`;

export async function observations(ctx: PlayRequest) {
  if (ctx.request.headers.get("origin") !== ctx.config.origins.portalOrigin) {
    return jsonFail("FORBIDDEN", "Expected a portal observation");
  }
  const body = await readJsonBody(ctx.request, { maxBytes: 192 * 1024 });
  if (!body.ok) return body.response;
  const parsed = PlayObservationBatchSchema.safeParse(body.value);
  if (!parsed.success) return jsonFail("INVALID_REQUEST", "Invalid observations");
  const { batchId, sessionId, observations: samples } = parsed.data;
  if (!await requestBudget(ctx,"play_requests",2400)) return jsonFail("RATE_LIMITED","Too many play requests");
  const viewer = await audience(ctx, sessionId);
  if (!viewer) return jsonFail("FORBIDDEN", "Invalid play session");
  const { repository: db, config } = ctx;
  const { userId } = viewer;
  const trial = await trialViewer(ctx,viewer);
  const now = ctx.now();
  const iso = now.toISOString();
  const hour = utcHourKey(now);
  const ip = extractClientIp(ctx.request);
  const ipScope = "view_ip:" + await hashWithPepper(config.hashPepper, "ip", ip);
  const userScope = userId ? "view_user:" + userId : ipScope;
  const viewerHash = userId ? await hashWithPepper(config.hashPepper, "view_user", userId)
    : await hashWithPepper(config.hashPepper, "view_ip", ip);
  const window = Math.floor(now.getTime() / (1000 * CLOUD_LIMITS.viewDedupeWindowSeconds));
  const expires = new Date(now.getTime() + SESSION_TTL * 1000).toISOString();

  const tickets = await Promise.all(samples.map(item =>
    validateTicket(config.hashPepper, viewer.sessionHash, batchId, item, now.getTime())));
  if (tickets.some(ticket => !ticket)) return jsonFail("FORBIDDEN", "Invalid or expired play ticket");
  const current = await revision(ctx);
  // A signed batch belongs to one device slate. Never share sequence or
  // seen state across devices, even for the same viewer and project.
  const device = tickets[0]!.device;
  if (tickets.some(t => t?.device !== device)) return jsonFail("FORBIDDEN", "Mixed device batch");
  const sessionHash = await sha256Hex(JSON.stringify([viewer.sessionHash, device]));
  const candidates = await eligible(ctx, device, [...new Set(samples.map(item => item.releaseId))]);
  const pending = new Map<string, Observation>();
  const pendingTickets = new Map<string, NonNullable<Awaited<ReturnType<typeof validateTicket>>>>();
  for (const [index, item] of samples.entries()) {
    const ticket = tickets[index]!;
    const candidate = candidates.get(candidateKey(item.releaseId, ticket.device));
    if (candidate?.projectIdentity !== item.projectIdentity || candidate.profile.deviceProfile !== ticket.device
      || candidate.profile.manifestDigest !== ticket.digest) {
      return jsonFail("FORBIDDEN", "This presentation is no longer eligible");
    }
    if (!item.seen) continue;
    const previous = pending.get(item.projectIdentity);
    if (previous && previous.seq >= item.seq) continue;
    const activeMs = Math.max(previous?.activeMs ?? 0, Math.min(item.activeMs, now.getTime() - ticket.issued));
    pendingTickets.set(item.projectIdentity, ticket);
    pending.set(item.projectIdentity, {
      ...item, activeMs,
      replayCount: Math.max(previous?.replayCount ?? 0, Math.min(item.replayCount, Math.floor(activeMs / VALID_PLAY_MS))),
      completed: !!previous?.completed || (item.completed && activeMs >= VALID_PLAY_MS),
    });
  }
  if (!pending.size) return jsonOk({ accepted: 0, views: 0 });

  // One bounded request budget, separate from the legacy view limits. A new
  // device behind a shared IP can still log its own impression and active time.
  const budget = await db.prepare(`
    INSERT INTO quota_counters(scope_key,metric,window_key,value,updated_at)
    VALUES (?,'play_batches',?,1,?)
    ON CONFLICT(scope_key,metric,window_key) DO UPDATE SET value=value+1,updated_at=excluded.updated_at
    WHERE value<600`).bind(userScope, hour, iso).run();
  if (!budget.meta.changes) return jsonFail("RATE_LIMITED", "Too many play batches");

  // D1 serializes each batch. Test the first threshold crossing before the
  // upsert so a retry, including one across a 30-minute boundary, cannot add
  // another view. changes() chains only the counts for a fresh dedupe row.
  const writes = [db.prepare("DELETE FROM play_sessions WHERE session_hash=? AND expires_at<=?").bind(sessionHash, iso)];
  const views: number[] = [];
  const updates: number[] = [];
  for (const item of pending.values()) {
    const { projectIdentity, releaseId, seq, activeMs, replayCount, completed } = item;
    if (activeMs >= VALID_PLAY_MS) {
      views.push(writes.length);
      writes.push(db.prepare(COUNT_VIEW).bind(releaseId, viewerHash, window, iso, current,
        sessionHash, projectIdentity, releaseId, seq, ipScope, hour, config.quotas.viewRecordsPerIpPerHour,
        userScope, hour, userId ? config.quotas.viewRecordsPerAccountPerHour : config.quotas.viewRecordsPerIpPerHour));
      writes.push(db.prepare(COUNT_QUOTA).bind(ipScope, hour, iso));
      if (userId) writes.push(db.prepare(COUNT_QUOTA).bind(userScope, hour, iso));
      writes.push(db.prepare("UPDATE releases SET view_count=view_count+1 WHERE release_id=? AND changes()=1")
        .bind(releaseId));
      writes.push(db.prepare(`UPDATE projects SET total_view_count=total_view_count+1
        WHERE project_id=? AND latest_release_id=? AND changes()=1`).bind(projectIdentity, releaseId));
    }
    updates.push(writes.length);
    writes.push(db.prepare(UPSERT).bind(iso, expires, sessionHash, projectIdentity, releaseId,
      seq, activeMs, replayCount, Number(completed), current));
    const ticket = pendingTickets.get(projectIdentity)!;
    if (trial && ticket.v2 && !ticket.recycled &&
        candidates.get(candidateKey(releaseId,device))?.authorId !== userId) {
      writes.push(credit(ctx,trial,projectIdentity,ticket.issued));
    }
  }
  const results = await db.batch(writes);
  const count = (indexes: number[]) => indexes.filter(index => results[index]?.meta.changes).length;
  return jsonOk({ accepted: count(updates), views: count(views) });
}
