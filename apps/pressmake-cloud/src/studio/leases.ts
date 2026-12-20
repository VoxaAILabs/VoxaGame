import { StudioJobSchema, type StudioJob } from "@pressmake/cloud-contract";
import { atomic, event, id, job, project, record, requireStudio, revision, sql, type StudioContext } from "./core.js";
import { PlayReleaseIdSchema } from "./wire.js";
import { insertRevision, loadSource, readJson, sealRevision, storeJson, tenant, type StudioSource } from "./sources.js";

export interface StudioLease {
  jobId: string;
  leaseOwner: string;
  generation: number;
}

const ttl = 60_000;
const currentWriter = `EXISTS (SELECT 1 FROM studio_projects p JOIN users u ON u.id=p.owner_id
  WHERE p.project_id=studio_jobs.project_id AND p.owner_id=studio_jobs.user_id AND u.suspended_at IS NULL
    AND p.current_revision=studio_jobs.base_revision AND p.writer_job_id=studio_jobs.job_id
    AND p.generation=studio_jobs.generation)`;
export const activeLease = `job_id=? AND user_id=? AND lease_owner=? AND generation=?
  AND status='running' AND cancelled_at IS NULL AND lease_expires_at>? AND ` + currentWriter;
export const leaseArgs = (ctx: StudioContext, lease: StudioLease) =>
  [lease.jobId, ctx.ownerId, lease.leaseOwner, lease.generation, ctx.now().toISOString()];

export async function leasedJob(ctx: StudioContext, lease: StudioLease) {
  const row = await sql(ctx, "SELECT * FROM studio_jobs WHERE " + activeLease, ...leaseArgs(ctx, lease)).first();
  requireStudio(row, "STALE_LEASE", 409);
  return StudioJobSchema.parse(record(row));
}

async function transfer(ctx: StudioContext, j: StudioJob, leaseOwner: string | null) {
  const now = ctx.now();
  const at = now.toISOString();
  const stage = leaseOwner ? "running" : "queued";
  const eligible = leaseOwner ? `((status='queued' AND claimable_at<=?) OR
    (status='running' AND lease_expires_at<=?))` : "(status='running' AND lease_expires_at<=?)";
  await atomic(ctx, "STALE_LEASE",
    sql(ctx, `UPDATE studio_jobs SET lease_owner=?,lease_expires_at=?,status=?,stage=?,generation=generation+1,
      claimable_at=? WHERE job_id=? AND user_id=? AND generation=? AND cancelled_at IS NULL
      AND ${eligible} AND ${currentWriter}`, leaseOwner, leaseOwner ? new Date(+now + ttl).toISOString() : null,
      stage, stage, at, j.jobId, ctx.ownerId, j.generation, ...leaseOwner ? [at, at] : [at]),
    sql(ctx, `UPDATE studio_projects SET generation=generation+1 WHERE project_id=? AND owner_id=?
      AND writer_job_id=? AND generation=? AND current_revision=?`,
      j.projectId, ctx.ownerId, j.jobId, j.generation, j.baseRevision),
    event(ctx, j.jobId, "stage", {revision: j.baseRevision}));
  const current = await job(ctx, j.jobId);
  requireStudio(current.generation === j.generation + 1 && current.leaseOwner === leaseOwner, "STALE_LEASE", 409);
  return current;
}

// These functions are Worker service bindings. Never dispatch them from a public client route.
export async function claim(ctx: StudioContext, jobId: string, runnerId: string) {
  const claimed = await transfer(ctx, await job(ctx, jobId), id(runnerId));
  requireStudio(claimed.leaseOwner === runnerId, "STALE_LEASE", 409);
  return {...claimed, leaseOwner: runnerId};
}

export async function reclaimExpired(ctx: StudioContext, jobId: string) {
  return transfer(ctx, await job(ctx, jobId), null);
}

export async function heartbeat(ctx: StudioContext, lease: StudioLease, progress?: {
  stage: string; checkpoint?: unknown;
}) {
  if (progress?.checkpoint !== undefined) await leasedJob(ctx, lease);
  const checkpoint = progress?.checkpoint === undefined ? null : await storeJson(ctx, progress.checkpoint);
  const expiry = new Date(ctx.now().getTime() + ttl).toISOString();
  await atomic(ctx, "STALE_LEASE",
    sql(ctx, `UPDATE studio_jobs SET lease_expires_at=MAX(lease_expires_at,?),stage=COALESCE(?,stage),
      checkpoint_digest=COALESCE(?,checkpoint_digest) WHERE ` + activeLease,
      expiry, progress ? id(progress.stage) : null, checkpoint, ...leaseArgs(ctx, lease)),
    ...progress ? [event(ctx, lease.jobId, checkpoint ? "checkpoint" : "stage")] : []);
  return leasedJob(ctx, lease);
}

export async function restoreInputs(ctx: StudioContext, lease: StudioLease) {
  const j = await leasedJob(ctx, lease);
  const base = await revision(ctx, j.projectId, j.baseRevision);
  const json = (hash: string) => readJson(ctx, tenant(ctx) + "/cas/" + hash, hash);
  const source = await loadSource(ctx, tenant(ctx), base.sourceManifestDigest);
  const command = await json(j.payloadDigest);
  const brief = await json(base.briefDigest);
  const constraints = await json(base.constraintsDigest);
  const checkpoint = j.checkpointDigest ? await json(j.checkpointDigest) : null;
  await leasedJob(ctx, lease);
  return {base, command, brief, constraints, checkpoint, manifest: source.manifest, async read(path: string) {
    await leasedJob(ctx, lease);
    return source.read(path);
  }};
}

type Outcome =
  | {source: StudioSource; keep?: boolean}
  | {buildId: string; checkId?: string; publishedReleaseId?: string}
  | {errorCode: string};

export async function commit(ctx: StudioContext, lease: StudioLease, outcome: Outcome) {
  const j = await leasedJob(ctx, lease);
  const {projectId, baseRevision, jobId} = j;
  const p = await project(ctx, projectId);
  const base = await revision(ctx, projectId, baseRevision);
  const failed = "errorCode" in outcome;
  const buildId = "buildId" in outcome ? id(outcome.buildId) : null;
  const source = "source" in outcome ? outcome.source : null;
  requireStudio(Number(failed) + Number(!!source) + Number(!!buildId) === 1);
  requireStudio(failed || (j.kind === "author" ? source?.manifest.engine === p.engine : buildId));
  const checkId = "checkId" in outcome ? id(outcome.checkId) : null;
  const releaseId = "publishedReleaseId" in outcome ? outcome.publishedReleaseId : null;
  requireStudio(releaseId === null || PlayReleaseIdSchema.safeParse(releaseId).success);
  requireStudio(!failed || (!checkId && !releaseId));
  requireStudio(failed || (!!checkId === (j.kind === "check" || j.kind === "publish")
    && !!releaseId === (j.kind === "publish")), "CHECK_REQUIRED", 403);
  const sealed = source ? await sealRevision(ctx, source) : null;
  const details = {...buildId ? {buildId} : {}, ...failed ? {errorCode: id(outcome.errorCode)} : {}};
  const checkpoint = buildId || failed ? await storeJson(ctx, {...details, checkId, releaseId}) : null;
  const now = ctx.now().toISOString();
  const next = sealed ? p.revisionCount + 1 : baseRevision;
  const status = failed ? "failed" : "succeeded";
  // Neither a preview nor a bare build can complete a verification or publication job.
  const checked = checkId ? ` AND b.kind='formal' AND b.status='verified' AND c.check_id=?
    AND c.policy_version=b.policy_version AND c.result='passed' AND c.authority='trusted_checker'
    AND julianday(c.expires_at)>julianday(?)` : "";
  const published = releaseId ? ` AND c.purpose='boot' AND r.release_id=? AND r.author_id=studio_jobs.user_id
    AND r.studio_check_id=c.check_id AND r.status='active' AND r.artifact_digest_hex=b.artifact_digest
    AND r.assets_purged=0` : "";
  const receipt = buildId ? ` AND EXISTS (SELECT 1 FROM studio_builds b
    ${checkId ? "JOIN studio_checks c USING(build_id,artifact_digest)" : ""}
    ${releaseId ? "JOIN releases r ON r.studio_build_id=b.build_id" : ""}
    WHERE b.build_id=? AND b.project_id=studio_jobs.project_id AND b.revision=studio_jobs.base_revision
    AND b.source_manifest_digest=? AND b.status<>'rejected' ${checked} ${published})` : "";
  await atomic(ctx, "STALE_LEASE",
    sql(ctx, `UPDATE studio_jobs SET stage=?,status=?,checkpoint_digest=?,lease_owner=NULL,lease_expires_at=NULL WHERE ` + activeLease + receipt,
      status, status, checkpoint, ...leaseArgs(ctx, lease),
      ...(buildId ? [buildId, base.sourceManifestDigest] : []),
      ...(checkId ? [checkId, now] : []), ...(releaseId ? [releaseId] : [])),
    ...sealed ? [insertRevision(ctx, {...base, jobId, revision: next, parentRevision: baseRevision,
      ...sealed, createdAt: now})] : [],
    sql(ctx, `UPDATE studio_projects SET current_revision=?,revision_count=?,best_revision=CASE WHEN ?=1
      THEN ? ELSE best_revision END,writer_job_id=NULL,updated_at=? WHERE project_id=? AND owner_id=?
      AND writer_job_id=? AND generation=? AND current_revision=? AND revision_count=?`,
      next, sealed ? next : p.revisionCount, sealed && "keep" in outcome && outcome.keep ? 1 : 0, next,
      now, projectId, ctx.ownerId, jobId, lease.generation, baseRevision, p.revisionCount),
    event(ctx, jobId, "terminal", {revision: next, ...details}));
  return job(ctx, jobId);
}
