import { MilestoneSchema, ReviewTaskSchema, RuleChecksSchema, StudioJobSchema, type StudioJob } from "@pressmake/cloud-contract";
import { wakeReview } from "./frames.js";
import { atomic, digest, event, id, job, parse, project, record, requireStudio, revision, sql, type StudioContext } from "./core.js";
import { completion, draftDiff, playFailure, repairableFailure, type Feedback } from "./messages.js";
import { CheckTargetSchema, ChecksSchema, DiagnosticSchema, PlayReleaseIdSchema } from "./wire.js";
import { insertRevision, loadSource, readJson, sealRevision, storeJson, tenant, type StudioSource } from "./sources.js";

export interface StudioLease {
  jobId: string;
  leaseOwner: string;
  generation: number;
}

const ttl = 60_000;
const currentWriter = `EXISTS (SELECT 1 FROM studio_projects p JOIN users u ON u.id=p.owner_id
  WHERE p.project_id=studio_jobs.project_id AND p.owner_id=studio_jobs.user_id AND u.suspended_at IS NULL
    AND p.archived_at IS NULL AND p.current_revision=studio_jobs.base_revision AND p.writer_job_id=studio_jobs.job_id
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
    sql(ctx, `UPDATE studio_jobs SET lease_owner=?,lease_expires_at=?,status=?,stage=CASE WHEN stage='review' THEN stage ELSE ? END,generation=generation+1,
      claimable_at=? WHERE job_id=? AND user_id=? AND generation=? AND cancelled_at IS NULL
      AND ${eligible} AND ${currentWriter}`, leaseOwner, leaseOwner ? new Date(+now + ttl).toISOString() : null,
      stage, stage, at, j.jobId, ctx.ownerId, j.generation, ...leaseOwner ? [at, at] : [at]),
    sql(ctx, `UPDATE studio_projects SET generation=generation+1 WHERE project_id=? AND owner_id=?
      AND archived_at IS NULL AND writer_job_id=? AND generation=? AND current_revision=?`,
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

export function publishedTarget(ctx: StudioContext, j: StudioJob) {
  return sql(ctx, `SELECT b.build_id,r.release_id,r.studio_check_id FROM studio_builds b
      JOIN releases r ON r.studio_build_id=b.build_id AND r.author_id=? AND r.artifact_digest_hex=b.artifact_digest
      WHERE b.project_id=? AND b.revision=? AND b.kind='formal' AND b.status='verified'
        AND r.status='active' AND r.assets_purged=0 ORDER BY r.published_at DESC,r.release_id LIMIT 1`,
      ctx.ownerId, j.projectId, j.baseRevision).first();
}

export async function jobTarget(ctx: StudioContext, j: StudioJob) {
  // A legacy publish job acknowledges an existing managed release. Check its
  // exact seal without compiling another build or changing its publication.
  if (j.kind === "publish") {
    const row = await publishedTarget(ctx, j);
    return row ? {targetBuildId: id(row.build_id), targetRevision: j.baseRevision} : null;
  }
  if (j.kind !== "check") return null;
  const cmd = await readJson(ctx, tenant(ctx) + "/cas/" + j.payloadDigest, j.payloadDigest) as {checkTarget?: unknown};
  return cmd.checkTarget ? parse(CheckTargetSchema, cmd.checkTarget) : null;
}

export async function restoreInputs(ctx: StudioContext, lease: StudioLease) {
  const j = await leasedJob(ctx, lease);
  const base = await revision(ctx, j.projectId, j.baseRevision);
  const json = (hash: string) => readJson(ctx, tenant(ctx) + "/cas/" + hash, hash);
  const source = await loadSource(ctx, tenant(ctx), base.sourceManifestDigest);
  let command = await json(j.payloadDigest);
  if ((command as {change?: {kind?: string}}).change?.kind === "repair") {
    const pointer = await ctx.objects.get(tenant(ctx) + "/repair/" + j.jobId);
    requireStudio(pointer?.size === 64);
    command = await json(id(await pointer.text()));
  }
  const brief = await json(base.briefDigest);
  const constraints = await json(base.constraintsDigest);
  const checkpoint = j.checkpointDigest ? await json(j.checkpointDigest) : null;
  await leasedJob(ctx, lease);
  // Tie a decision to the exact immutable checkpoint. Lease recovery can redeliver
  // it until the first successful save changes the checkpoint hash.
  const decision = j.kind === "author" && j.checkpointDigest ? await sql(ctx,
    `SELECT m.body FROM studio_messages m JOIN studio_projects p USING(project_id)
      WHERE m.project_id=? AND m.job_id=? AND m.dedupe_key=? AND p.owner_id=? AND p.archived_at IS NULL`,
    j.projectId, j.jobId, j.jobId + ":decision:" + j.checkpointDigest, ctx.ownerId).first<string>("body") : null;
  return {
    base, command, brief, constraints, checkpoint, manifest: source.manifest,
    ...(decision ? {resume: {kind: "decision" as const, answer: decision}} : {}),
    async read(path: string) {
      const current = await leasedJob(ctx, lease);
      requireStudio(!await jobTarget(ctx, current), "PROJECT_FORBIDDEN", 403);
      return source.read(path);
    },
  };
}

// The parent of a restore records the displaced head for undo. The restored
// content and creator constraints instead continue from the selected revision.
// Follow only sealed revisions, never unrelated, cancelled or failed chat turns.
export async function creatorEdits(ctx: StudioContext, j: StudioJob, rootJobId: string) {
  if (j.baseRevision <= 1) return [];
  const rows = await sql(ctx, `SELECT r.revision,r.parent_revision,r.job_id,j.payload_digest,
      m.body,m.dedupe_key,m.meta_json
    FROM studio_revisions r CROSS JOIN studio_jobs j USING(project_id,job_id)
    LEFT JOIN studio_messages m ON m.project_id=r.project_id AND m.job_id=r.job_id AND m.kind='user'
      AND m.created_at<=r.created_at
    WHERE r.project_id=? AND j.user_id=? AND r.revision BETWEEN 2 AND ?
    ORDER BY r.revision DESC,m.message_id`, j.projectId, ctx.ownerId, j.baseRevision).all<{
      revision: number; parent_revision: number; job_id: string; payload_digest: string;
      body: string | null; dedupe_key: string | null; meta_json: string | null;
    }>();
  type Entry = string | {question: string; answer: string};
  const groups: Entry[][] = [];
  let cursor = j.baseRevision;
  let selected = 0;
  for (const row of rows.results) {
    if (row.revision === selected) {
      const prefix = row.job_id + ":decision:";
      if (row.dedupe_key?.startsWith(prefix) && row.body) {
        const hash = row.dedupe_key.slice(prefix.length);
        requireStudio(/^[a-f0-9]{64}$/.test(hash));
        const cp = await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash) as {
          phase?: {stage?: string; question?: string};
        };
        requireStudio(cp.phase?.stage === "waiting_decision" && cp.phase.question);
        groups.at(-1)!.push({question: cp.phase.question, answer: row.body});
      }
      continue;
    }
    if (row.revision !== cursor) continue;
    selected = row.revision;
    const edits: Entry[] = [];
    groups.push(edits);
    cursor = row.parent_revision;
    if (row.job_id === rootJobId) continue; // Already present as start.prompt.
    if (row.dedupe_key === row.job_id + ":turn" && row.body && row.meta_json) {
      const meta = JSON.parse(row.meta_json);
      requireStudio(meta.key !== "request.hidden");
      if (meta.key === "repair.requested") continue;
      if (!meta.args?.truncated && !meta.key) {
        edits.push(row.body);
        continue;
      }
    }
    // Truncated chat is presentation only. Read the original command once
    // for long edits, legacy revisions and restore pointers.
    const hash = row.payload_digest;
    const command = await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash) as {
      projectId: string; change: {kind: string; prompt?: string; revision?: number};
    };
    requireStudio(command.projectId === j.projectId && command.change);
    if (command.change.kind === "restore") {
      const target = command.change.revision;
      requireStudio(target && Number.isSafeInteger(target) && target > 0 && target < row.revision);
      cursor = target;
    } else if (command.change.kind === "prompt") {
      requireStudio(typeof command.change.prompt === "string");
      edits.push(command.change.prompt);
    }
  }
  requireStudio(cursor === 1);
  return groups.reverse().flat();
}

type Outcome =
  | {source: StudioSource; keep?: boolean}
  | {buildId: string; checkId?: string; publishedReleaseId?: string}
  | {errorCode: string};

export async function commit(ctx: StudioContext, lease: StudioLease,
  outcome: Outcome & Feedback & {playReceipts?: string[]}) {
  const j = await leasedJob(ctx, lease);
  const {projectId, baseRevision, jobId} = j;
  const p = await project(ctx, projectId);
  const target = await jobTarget(ctx, j);
  const checkedRevision = target?.targetRevision ?? baseRevision;
  const base = await revision(ctx, projectId, checkedRevision);
  const failed = "errorCode" in outcome;
  const buildId = "buildId" in outcome ? id(outcome.buildId) : null;
  requireStudio(!target || failed || target.targetBuildId === buildId, "CHECK_REQUIRED", 403);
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
  const feedback: Feedback = {
    ...(outcome.diagnostic !== undefined ? {diagnostic: parse(DiagnosticSchema, outcome.diagnostic)} : {}),
    ...(outcome.checks !== undefined ? {checks: parse(ChecksSchema, outcome.checks)} : {}),
    ...(outcome.ruleChecks ? {ruleChecks: parse(RuleChecksSchema, outcome.ruleChecks)} : {}),
  };
  requireStudio(!feedback.diagnostic || failed);
  for (const check of feedback.checks ?? []) {
    if (check.result !== "passed") continue;
    // Progress metadata cannot promote an unverified build or claim startup success.
    requireStudio(buildId && await sql(ctx, `SELECT 1 FROM studio_checks c JOIN studio_builds b USING(build_id,artifact_digest)
      WHERE b.build_id=? AND b.project_id=? AND b.revision=? AND b.status='verified'
        AND c.purpose=? AND c.device_profile=? AND c.result='passed' AND c.authority='trusted_checker'
        AND c.policy_version=b.policy_version AND julianday(c.expires_at)>julianday(?) LIMIT 1`,
      buildId, projectId, checkedRevision, check.purpose, check.profile, ctx.now().toISOString()).first(), "CHECK_REQUIRED", 403);
  }
  const deviceIssue = playFailure(feedback);
  const playReceipts = deviceIssue ? outcome.playReceipts : undefined;
  const currentIssue = !deviceIssue || (checkedRevision === p.currentRevision && playReceipts?.length);
  const diagnosticId = currentIssue && repairableFailure(feedback) ? jobId : undefined;
  const milestone = j.kind === "build" && j.stage !== "review" && j.checkpointDigest ?
    MilestoneSchema.safeParse(await readJson(ctx, tenant(ctx) + "/cas/" + j.checkpointDigest, j.checkpointDigest)).data : null;
  const review = [];
  if (milestone && buildId && !failed) {
    const artifactDigest = await sql(ctx, `SELECT artifact_digest FROM studio_builds WHERE project_id=? AND revision=?
      AND build_id=? AND kind='formal' AND status<>'rejected' AND source_manifest_digest=?`,
      projectId, baseRevision, buildId, base.sourceManifestDigest).first<string>("artifact_digest");
    requireStudio(artifactDigest && milestone.target.sourceManifestDigest === base.sourceManifestDigest &&
      milestone.baseBest === p.bestRevision && milestone.target.revision === baseRevision &&
      milestone.commandDigest === j.payloadDigest && milestone.target.jobId === jobId, "STALE_LEASE", 409);
    const task = parse(ReviewTaskSchema, {...milestone, buildId, artifactDigest});
    const hash = await storeJson(ctx, task);
    const child = "review_" + await digest([jobId, hash]);
    review.push(sql(ctx, `INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,
      base_revision,kind,stage,status,claimable_at,generation) VALUES(?,?,?,?,?,?,'build','review','waiting',?,?)`,
      child, projectId, ctx.ownerId, child, hash, baseRevision, ctx.now().toISOString(), j.generation),
      event(ctx, child, "stage", {revision: baseRevision, buildId}));
  }
  const checkpoint = buildId || failed ? await storeJson(ctx, {...details, checkId, releaseId,
    ...(playReceipts ? {playReceipts} : {}),
    ...(milestone ? {milestone} : {}),
    ...(target ? {checkedRevision} : {}), ...feedback}) : null;
  const now = ctx.now().toISOString();
  const next = sealed ? p.revisionCount + 1 : baseRevision;
  const status = failed ? "failed" : "succeeded";
  // Neither a preview nor a bare build can complete a verification or publication job.
  const checked = checkId ? ` AND b.kind='formal' AND b.status='verified' AND c.check_id=?
    AND c.purpose='boot' AND c.policy_version=b.policy_version AND c.result='passed' AND c.authority='trusted_checker'
    AND julianday(c.expires_at)>julianday(?)` : "";
  const published = releaseId ? ` AND c.purpose='boot' AND r.release_id=? AND r.author_id=studio_jobs.user_id
    AND r.studio_check_id=c.check_id AND r.status='active' AND r.artifact_digest_hex=b.artifact_digest
    AND r.assets_purged=0` : "";
  const receipt = buildId ? ` AND EXISTS (SELECT 1 FROM studio_builds b
    ${checkId ? "JOIN studio_checks c USING(build_id,artifact_digest)" : ""}
    ${releaseId ? "JOIN releases r ON r.studio_build_id=b.build_id" : ""}
    WHERE b.build_id=? AND b.project_id=studio_jobs.project_id AND b.revision=?
    AND b.source_manifest_digest=? AND b.status<>'rejected'
    ${lease.leaseOwner.startsWith("static_") ? `AND EXISTS (SELECT 1 FROM studio_valid_static a
      WHERE a.studio_build_id=b.build_id AND a.owner_id=studio_jobs.user_id)` : ""} ${checked} ${published})` : "";
  await atomic(ctx, "STALE_LEASE",
    sql(ctx, `UPDATE studio_jobs SET stage=?,status=?,checkpoint_digest=?,lease_owner=NULL,lease_expires_at=NULL WHERE ` + activeLease + receipt,
      status, status, checkpoint, ...leaseArgs(ctx, lease),
      ...(buildId ? [buildId, checkedRevision, base.sourceManifestDigest] : []),
      ...(checkId ? [checkId, now] : []), ...(releaseId ? [releaseId] : [])),
    ...review,
    ...sealed ? [insertRevision(ctx, {...base, jobId, revision: next, parentRevision: baseRevision,
      ...sealed, createdAt: now})] : [],
    sql(ctx, `UPDATE studio_projects SET ${sealed ? "current_revision=?,revision_count=?," : ""}
      writer_job_id=NULL,updated_at=? WHERE project_id=? AND owner_id=?
      AND archived_at IS NULL AND writer_job_id=? AND generation=? AND current_revision=? AND revision_count=?`,
      ...(sealed ? [next, next] : []),
      now, projectId, ctx.ownerId, jobId, lease.generation, baseRevision, p.revisionCount),
    ...(source ? [draftDiff(ctx, projectId, jobId, baseRevision, next,
      (await loadSource(ctx, tenant(ctx), base.sourceManifestDigest)).manifest, source.manifest)] : []),
    completion(ctx, projectId, jobId, target ? checkedRevision : next, feedback, details.errorCode, diagnosticId),
    event(ctx, jobId, "terminal", {revision: target ? checkedRevision : next, ...details}));
  if (review.length) await wakeReview(ctx, projectId);
  return job(ctx, jobId);
}
