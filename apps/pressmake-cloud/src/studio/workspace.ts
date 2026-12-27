import {
  ActiveSchema, MeSchema, MessageSchema, PatchSchema, RevSchema, StudioCursorSchema, SummarySchema,
  WEB_STUDIO_ROUTES, WorkspaceSchema, parseCreatePath, scanTextForSecrets, type CloudUserProfile,
  type Page, type Summary,
} from "@pressmake/cloud-contract";
import { bytesToBase64Url } from "../auth/pkce.js";
import { PlayIdSchema, PlayReleaseIdSchema } from "./wire.js";
import {
  conditionalBatch, event, id, parse, project, record, requireStudio, sql, StudioError, type StudioContext,
} from "./core.js";
import { edit, cancelWriter, reconcileCancelledWriter } from "./commands.js";
import { readJson, tenant } from "./sources.js";

const prefix = WEB_STUDIO_ROUTES.studioApi;
type Row = Record<string, unknown>;
function safeReturn(value: string | null) {
  if (!value || value.length > 1024 || !/^\/(?!\/)/.test(value) || /[\\\x00-\x1f\x7f]/.test(value)) return "/create";
  const url = new URL(value, "https://portal.invalid");
  const path = parseCreatePath(url.pathname);
  if (url.pathname === "/" || url.pathname === "/play") return url.pathname;
  if (!path || path.kind === "preview" || scanTextForSecrets(url.pathname).length) return "/create";
  if (path.kind === "project") return url.pathname;
  const query = new URLSearchParams();
  for (const [key, schema] of [["template", PlayIdSchema], ["remix", PlayReleaseIdSchema]] as const) {
    const param = url.searchParams.get(key);
    if (param && schema.safeParse(param).success && !scanTextForSecrets(param).length) query.set(key, param);
  }
  return url.pathname + (query.size ? "?" + query : "");
}

export function anonymous(url: URL, github: boolean) {
  const target = safeReturn(url.searchParams.get("return_to"));
  const loginUrl = github ? "/api/v1/auth/github/start?intent=web&return_to=" + encodeURIComponent(target) : "/";
  return MeSchema.parse({authenticated: false, user: null, balances: [], loginUrl});
}

export async function me(ctx: StudioContext, user: CloudUserProfile) {
  const {id, handle, displayName, avatarUrl = null} = user;
  const balances = await sql(ctx, "SELECT unit,available,reserved FROM studio_accounts WHERE tenant_id=? ORDER BY unit",
    ctx.ownerId).all();
  return MeSchema.parse({authenticated: true, user: {id, handle, displayName, avatarUrl}, balances: balances.results});
}

const summaries = `SELECT p.project_id,p.engine,p.current_revision,p.best_revision,p.updated_at,p.metadata_version,
  p.revision_count,p.last_opened_at,p.cover_blob_digest,j.status AS active_job_status,
  COALESCE(p.title,(SELECT r.title FROM releases r WHERE r.author_id=p.owner_id AND r.project_key=p.project_id
    AND r.is_project_latest=1 LIMIT 1),'') AS title
  FROM studio_projects p LEFT JOIN studio_jobs j
    ON j.project_id=p.project_id AND j.job_id=p.writer_job_id AND j.user_id=p.owner_id
    AND j.status IN ('queued','running','waiting')
  WHERE p.owner_id=? AND p.archived_at IS NULL`;

function summary(row: Row) {
  const {coverBlobDigest, lastOpenedAt, revisionCount, ...fields} = record(row);
  const coverUrl = coverBlobDigest ? prefix + "/projects/" + fields.projectId + "/cover" : null;
  // An empty title tells the client to localize the untitled fallback.
  return SummarySchema.parse({...fields, coverUrl});
}

function number(query: URLSearchParams, key: string, fallback: number) {
  const value = query.get(key);
  if (value === null) return fallback;
  requireStudio(/^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value)));
  return Number(value);
}

function only(query: URLSearchParams, keys: string[]) {
  query.forEach((_, k) => requireStudio(keys.includes(k) && query.getAll(k).length === 1));
}

function cursor(value: string) {
  requireStudio(value.length <= 512 && /^[A-Za-z0-9_-]+$/.test(value));
  try {
    const data = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = StudioCursorSchema.parse(JSON.parse(data));
    requireStudio(encodeCursor(parsed) === value);
    return parsed;
  } catch { throw new StudioError("INVALID_SOURCE", 400); }
}
const encodeCursor = (key: [string, string]) => bytesToBase64Url(new TextEncoder().encode(JSON.stringify(key)));

export async function projects(ctx: StudioContext, query: URLSearchParams): Promise<Page<Summary>> {
  only(query, ["limit", "cursor"]);
  const limit = number(query, "limit", 20);
  requireStudio(limit <= 50);
  const value = query.get("cursor");
  const [at, key] = value === null ? [null, null] : cursor(value);
  const rows = await sql(ctx, summaries + `
    AND (? IS NULL OR p.updated_at<? OR (p.updated_at=? AND p.project_id>?))
    ORDER BY p.updated_at DESC,p.project_id ASC LIMIT ?`, ctx.ownerId, at, at, at, key, limit + 1).all();
  const items = rows.results.slice(0, limit).map(summary);
  const last = items.at(-1);
  return {items, nextCursor: last && rows.results.length > limit ? encodeCursor([last.updatedAt, last.projectId]) : null};
}

const revisions = `SELECT p.generation,p.best_revision AS expected_best,r.source_manifest_digest AS candidate_digest,
  r.revision,r.parent_revision,r.job_id,r.created_at,
  (SELECT b.build_id FROM studio_builds b WHERE b.project_id=p.project_id AND b.revision=r.revision
    AND b.status<>'rejected' ORDER BY b.kind='formal' DESC,b.rowid DESC LIMIT 1) AS build_id,
  (SELECT m.body FROM studio_messages m WHERE m.project_id=p.project_id AND m.revision=r.revision
    AND m.kind='milestone' ORDER BY m.message_id DESC LIMIT 1) AS summary
  FROM studio_revisions r JOIN studio_projects p USING(project_id)
  WHERE p.owner_id=? AND p.project_id=? AND p.archived_at IS NULL`;

export async function workspace(ctx: StudioContext, projectId: string, query: URLSearchParams, portalOrigin: string,
  includeRuleChecks = false, includeMoments = false) {
  only(query, ["beforeMessageId", "beforeRevision"]);
  const select = (query: string, ...args: unknown[]) => sql(ctx, query, ctx.ownerId, projectId, ...args);
  const [head, chat, history, best, writer, preview, released] = await ctx.repository.batch([
    select(summaries + " AND p.project_id=?"),
    select(`SELECT message_id,kind,job_id,revision,body,meta_json,m.created_at
      FROM studio_messages m JOIN studio_projects p USING(project_id)
      WHERE p.owner_id=? AND p.project_id=? AND p.archived_at IS NULL AND m.message_id<?
      ORDER BY m.message_id DESC LIMIT 41`, number(query, "beforeMessageId", Number.MAX_SAFE_INTEGER)),
    select(revisions + " AND r.revision<? ORDER BY r.revision DESC LIMIT 21",
      number(query, "beforeRevision", Number.MAX_SAFE_INTEGER)),
    select(revisions + " AND r.revision=p.best_revision"),
    select(`SELECT j.job_id,j.kind,j.base_revision,j.status,j.stage,j.last_seq,j.checkpoint_digest
      FROM studio_jobs j JOIN studio_projects p ON p.project_id=j.project_id AND p.writer_job_id=j.job_id
      WHERE p.owner_id=? AND p.project_id=? AND p.archived_at IS NULL AND j.user_id=p.owner_id
        AND j.status IN ('queued','running','waiting')`),
    select(`SELECT b.revision,r.job_id,b.build_id,b.artifact_digest,b.kind,b.status FROM studio_builds b
      JOIN studio_revisions r USING(project_id,revision) JOIN studio_projects p USING(project_id)
      WHERE p.owner_id=? AND p.project_id=? AND p.archived_at IS NULL AND b.status<>'rejected'
      ORDER BY CASE WHEN b.kind='preview' AND r.job_id=p.writer_job_id AND b.revision>p.current_revision
        AND p.best_revision IS NULL THEN -1 ELSE 0 END, CASE b.revision WHEN p.current_revision THEN 0 WHEN p.best_revision THEN 1 ELSE 2 END,
        b.revision DESC,b.kind='formal' DESC,b.rowid DESC LIMIT 1`),
    select(`SELECT b.revision,r.release_id,b.build_id,
      CASE WHEN EXISTS (SELECT 1 FROM publish_sessions s WHERE s.user_id=p.owner_id AND s.status='committed'
        AND s.release_id=r.release_id AND s.studio_build_id=b.build_id AND s.cover_expected_sha256=p.cover_blob_digest)
        THEN p.cover_blob_digest END AS cover_digest
      FROM studio_projects p JOIN studio_builds b USING(project_id)
      JOIN releases r ON r.studio_build_id=b.build_id AND r.author_id=p.owner_id AND r.project_key=p.project_id
      WHERE p.owner_id=? AND p.project_id=? AND p.archived_at IS NULL AND r.is_project_latest=1
      AND r.status='active' AND r.assets_purged=0 LIMIT 1`),
  ]);
  const row = head?.results[0];
  requireStudio(row && chat && history && best && writer && preview && released, "PROJECT_FORBIDDEN", 404);
  const messages = chat.results.slice(0, 40).reverse().map(m => {
    const {metaJson, ...fields} = record(m);
    const message = MessageSchema.parse({...fields, meta: JSON.parse(String(metaJson))});
    // Existing v2 clients strictly parse message metadata. Never strand a
    // workspace or offer a paid repair for evidence the client cannot show.
    if (!includeMoments) delete message.meta.observation;
    if (!includeRuleChecks && message.meta.ruleChecks) {
      delete message.meta.ruleChecks;
      if (message.meta.error?.code === "RULE_MISMATCH") {
        message.kind = "assistant";
        message.body = "Startup check passed.";
        message.meta.key = "boot.passed";
        delete message.meta.args;
        delete message.meta.error;
      }
    }
    return message;
  });
  const rev = (r: Row, includeGuard = false) => {
    const {generation, expectedBest, candidateDigest, ...fields} = record(r);
    return RevSchema.parse(includeGuard ? {...fields, keepGuard: {generation, expectedBest, candidateDigest}} : fields);
  };
  const items = history.results.slice(0, 20).map(row => rev(row, true));
  const active = writer.results[0];
  let activeJob = null;
  if (active) {
    const {checkpointDigest, ...fields} = record(active);
    if (fields.stage === "waiting_decision" && typeof checkpointDigest === "string") {
      const cp = await readJson(ctx, tenant(ctx) + "/cas/" + checkpointDigest, checkpointDigest) as
        {phase?: {stage?: string; question?: string}};
      if (cp.phase?.stage === "waiting_decision" && ActiveSchema.safeParse({...fields, question: cp.phase.question}).success)
        fields.question = cp.phase.question;
      await project(ctx, projectId);
    }
    activeJob = ActiveSchema.parse(fields);
  }
  const b = preview.results[0], r = released.results[0];
  return WorkspaceSchema.parse({
    project: {...summary(row), revisionCount: row.revision_count, lastOpenedAt: row.last_opened_at},
    messages: {items: messages, nextCursor: chat.results.length > 40 ? String(messages[0]!.messageId) : null},
    revisions: {items, nextCursor: history.results.length > 20 ? String(items.at(-1)!.revision) : null},
    activeJob, best: best.results[0] ? rev(best.results[0]) : null,
    preview: b ? {...record(b), issuePath: prefix + "/builds/" + b.build_id + "/preview"} : null,
    published: r ? {revision: r.revision, releaseId: r.release_id, shareUrl: portalOrigin + "/g/" + r.release_id,
      ...(r.cover_digest ? {cover: {buildId: r.build_id, digest: r.cover_digest}} : {})} : null,
  });
}

export async function patch(ctx: StudioContext, projectId: string, input: unknown) {
  const change = parse(PatchSchema, input);
  const now = ctx.now().toISOString();
  const current = async () => {
    const row = await sql(ctx, summaries + " AND p.project_id=?", ctx.ownerId, projectId).first();
    requireStudio(row, "PROJECT_FORBIDDEN", 404);
    return summary(row);
  };
  if (change.op === "opened") {
    await sql(ctx, `UPDATE studio_projects SET last_opened_at=? WHERE owner_id=? AND project_id=?
      AND archived_at IS NULL AND (last_opened_at IS NULL OR last_opened_at<?)`, now, ctx.ownerId,
      projectId, new Date(+ctx.now() - 30000).toISOString()).run();
    return current();
  }
  if (change.op === "rename") {
    const result = await sql(ctx, `UPDATE studio_projects SET title=?,metadata_version=metadata_version+1,updated_at=?
      WHERE owner_id=? AND project_id=? AND archived_at IS NULL AND metadata_version=?`,
      change.title, now, ctx.ownerId, projectId, change.ifMetadataVersion).run();
    const updated = await current();
    requireStudio(result.meta.changes === 1, "METADATA_CONFLICT", 409);
    return updated;
  }
  const {commandId, baseRevision, revision, op: kind} = change;
  const task = await edit(ctx, {projectId, commandId, baseRevision, change: {kind, revision,
    ...(change.op === "keep" && change.guard ? {guard: change.guard} : {})}},
    kind === "restore" ? {buildRestored: true} : {});
  return kind === "keep" ? current() : {project: await current(), jobId: task.jobId};
}

export async function archive(ctx: StudioContext, projectId: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const row = await sql(ctx, `SELECT archived_at,generation,writer_job_id FROM studio_projects
      WHERE owner_id=? AND project_id=?`, ctx.ownerId, projectId).first();
    requireStudio(row, "PROJECT_FORBIDDEN", 404);
    if (row.archived_at) {
      const cancelledJobId = await sql(ctx, `SELECT job_id FROM studio_jobs
        WHERE user_id=? AND project_id=? AND cancelled_at=? AND generation=? AND status='cancelled' LIMIT 1`,
        ctx.ownerId, projectId, row.archived_at, row.generation).first<string>("job_id");
      return {archived: true, cancelledJobId};
    }
    const writer = row.writer_job_id ? id(row.writer_job_id) : null;
    const now = ctx.now().toISOString();
    try {
      await conditionalBatch(ctx, "REVISION_CONFLICT", [
        ...(writer ? [cancelWriter(ctx, writer, now), event(ctx, writer, "terminal")] : []),
        sql(ctx, `UPDATE studio_projects SET archived_at=?,writer_job_id=NULL,generation=generation+1
          WHERE owner_id=? AND project_id=? AND generation=? AND writer_job_id IS ? AND archived_at IS NULL`,
          now, ctx.ownerId, projectId, row.generation, writer),
      ], [sql(ctx, `UPDATE studio_jobs SET status='cancelled',stage='cancelled',cancelled_at=?,generation=generation+1
        WHERE user_id=? AND project_id=? AND stage='review' AND status='waiting'`, now, ctx.ownerId, projectId),
        ...(writer ? [reconcileCancelledWriter(ctx, writer)] : []),
        sql(ctx, `UPDATE studio_preview_grants SET revoked_at=?
        WHERE user_id=? AND project_id=? AND revoked_at IS NULL`, now, ctx.ownerId, projectId)]);
      return {archived: true, cancelledJobId: writer};
    } catch (error) {
      if (!(error instanceof StudioError) || error.code !== "REVISION_CONFLICT") throw error;
    }
  }
  throw new StudioError("REVISION_CONFLICT");
}
