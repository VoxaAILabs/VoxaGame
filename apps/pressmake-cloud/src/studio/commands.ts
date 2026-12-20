import {
  StudioForkResponseSchema, StudioModelChoiceSchema, type StudioForkRequest, type StudioJob,
} from "@pressmake/cloud-contract";
import { generateOpaqueId } from "../auth/pkce.js";
import {
  atomic, command, event, id, job, parse, project, requireStudio, revision, sql, type StudioContext,
} from "./core.js";
import { insertRevision, remixQuery, rootSource, sealRevision, storeJson } from "./sources.js";
import { StudioStartSchema, type StudioStart } from "./wire.js";

function insertJob(ctx: StudioContext, input: Pick<StudioJob, "jobId" | "projectId" | "commandId" |
  "payloadDigest" | "baseRevision" | "kind">, completedStage?: string) {
  return sql(ctx, `INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,base_revision,
    kind,stage,status,claimable_at,generation)
    SELECT ?,project_id,owner_id,?,?,?,?,?,?,?,generation FROM studio_projects WHERE project_id=? AND owner_id=?`,
    input.jobId, input.commandId, input.payloadDigest, input.baseRevision, input.kind, completedStage ?? "queued",
    completedStage ? "succeeded" : "queued", ctx.now().toISOString(), input.projectId, ctx.ownerId);
}

export function start(ctx: StudioContext, raw: unknown) {
  const input = parse(StudioStartSchema, raw);
  return command(ctx, input.commandId, input, async payloadDigest => {
    const projectId = generateOpaqueId("project");
    const jobId = generateOpaqueId("job");
    const {source, origin} = await rootSource(ctx, input);
    const refs = await sealRevision(ctx, source);
    const briefDigest = await storeJson(ctx, input.prompt);
    const constraintsDigest = await storeJson(ctx, input.constraints);
    await storeJson(ctx, input);
    const createdAt = ctx.now().toISOString();
    const recheck = input.kind === "remix" && origin ? {
      clause: ` AND EXISTS (${remixQuery} AND f.manifest_digest=? AND r.remix_source_digest=?
        AND r.remix_license_version=? AND r.engine_id=?)`,
      values: [input.releaseId, input.expectedManifestDigest, origin.manifestDigest, origin.licenseVersion, source.manifest.engine],
    } : {clause: "", values: []};
    const kind = input.prompt.trim() ? "author" : "build";
    await atomic(ctx, origin ? "REMIX_REVOKED" : "COMMAND_CONFLICT",
      sql(ctx, `INSERT INTO studio_projects(project_id,owner_id,engine,source_release_id,source_manifest_digest,
        source_license_version,created_at,updated_at)
        SELECT ?,id,?,?,?,?,?,? FROM users WHERE id=? AND suspended_at IS NULL` + recheck.clause,
        projectId, source.manifest.engine, origin?.releaseId ?? null, origin?.manifestDigest ?? null,
        origin?.licenseVersion ?? null, createdAt, createdAt, ctx.ownerId, ...recheck.values),
      insertJob(ctx, {jobId, projectId, commandId: input.commandId, payloadDigest, baseRevision: 1, kind}),
      insertRevision(ctx, {projectId, revision: 1, parentRevision: null, jobId, ...refs,
        briefDigest, constraintsDigest, createdAt}),
      sql(ctx, `UPDATE studio_projects SET current_revision=1,revision_count=1,writer_job_id=?
        WHERE project_id=? AND owner_id=? AND revision_count=0`, jobId, projectId, ctx.ownerId),
      event(ctx, jobId, "stage", {revision: 1}));
    return job(ctx, jobId);
  });
}

export async function fork(ctx: StudioContext, input: StudioForkRequest) {
  const j = await start(ctx, {...input, kind: "remix", prompt: "", constraints: []});
  const root = await revision(ctx, j.projectId, 1);
  return StudioForkResponseSchema.parse({ projectId: j.projectId, revision: 1,
    sourceReleaseId: input.releaseId, sourceManifestDigest: root.sourceManifestDigest });
}

interface Edit {
  projectId: string;
  commandId: string;
  baseRevision: number;
  change: {kind: "prompt"; prompt: string; modelChoice?: StudioStart["modelChoice"]}
    | {kind: "restore" | "keep"; revision: number} | {kind: "build" | "check" | "publish"};
}

export function parseEdit(raw: unknown): Edit {
  requireStudio(raw && typeof raw === "object" && Object.keys(raw).length === 4);
  const {change, projectId, commandId, baseRevision} = raw as Edit;
  id(projectId);
  id(commandId);
  requireStudio(Number.isSafeInteger(baseRevision) && baseRevision > 0 && change && typeof change === "object");
  const keys = Object.keys(change).length;
  switch (change.kind) {
    case "prompt":
      requireStudio(typeof change.prompt === "string" && change.prompt.trim() && change.prompt.length <= 128000);
      if ("modelChoice" in change) parse(StudioModelChoiceSchema, change.modelChoice);
      requireStudio(keys === ("modelChoice" in change ? 3 : 2));
      break;
    case "restore": case "keep":
      requireStudio(keys === 2 && Number.isSafeInteger(change.revision) && change.revision > 0);
      break;
    default:
      requireStudio(keys === 1 && ["build", "check", "publish"].includes(change.kind));
  }
  return {change, projectId, commandId, baseRevision};
}

export function edit(ctx: StudioContext, raw: unknown) {
  const input = parseEdit(raw);
  const {projectId, commandId, baseRevision, change} = input;
  return command(ctx, commandId, input, async payloadDigest => {
    const p = await project(ctx, projectId);
    requireStudio(p.currentRevision === baseRevision && !p.writerJobId, "REVISION_CONFLICT", 409);
    const jobId = generateOpaqueId("job");
    const now = ctx.now().toISOString();
    const target = "revision" in change ? await revision(ctx, projectId, change.revision) : null;
    const restored = change.kind === "restore" && target ? {...target, revision: p.revisionCount + 1,
      parentRevision: baseRevision, jobId, createdAt: now} : null;
    await storeJson(ctx, input);
    const kind = change.kind === "build" || change.kind === "check" || change.kind === "publish"
      ? change.kind : "author";
    await atomic(ctx, "REVISION_CONFLICT",
      insertJob(ctx, {projectId, jobId, commandId, payloadDigest, kind, baseRevision}, target ? change.kind : undefined),
      ...(restored ? [insertRevision(ctx, restored)] : []),
      sql(ctx, `UPDATE studio_projects SET writer_job_id=?,current_revision=?,revision_count=?,
        best_revision=?,generation=generation+?,updated_at=? WHERE project_id=? AND owner_id=? AND writer_job_id IS NULL
        AND current_revision=? AND generation=? AND revision_count=?`,
        target ? null : jobId, restored?.revision ?? baseRevision, restored?.revision ?? p.revisionCount,
        change.kind === "keep" ? change.revision : p.bestRevision, target ? 1 : 0, now, projectId, ctx.ownerId, baseRevision,
        p.generation, p.revisionCount),
      event(ctx, jobId, target ? "terminal" : "stage", {revision: restored?.revision ?? baseRevision}));
    return job(ctx, jobId);
  });
}

export function cancel(ctx: StudioContext, jobId: string, commandId: string) {
  const input = {kind: "cancel", jobId, commandId};
  return command(ctx, commandId, input, async payloadDigest => {
    const current = await job(ctx, jobId);
    const {projectId, baseRevision} = current;
    const auditId = generateOpaqueId("job");
    const now = ctx.now().toISOString();
    await storeJson(ctx, input);
    const terminal = ["cancelled", "succeeded", "failed"].includes(current.status);
    await atomic(ctx, "REVISION_CONFLICT",
      ...terminal ? [] : [
        sql(ctx, `UPDATE studio_jobs SET status='cancelled',stage='cancelled',cancelled_at=?,
          lease_owner=NULL,lease_expires_at=NULL,generation=generation+1
          WHERE job_id=? AND user_id=? AND status IN ('queued','running','waiting') AND cancelled_at IS NULL`,
          now, jobId, ctx.ownerId),
        sql(ctx, `UPDATE studio_projects SET writer_job_id=NULL,generation=generation+1,updated_at=?
          WHERE project_id=? AND owner_id=? AND writer_job_id=?`, now, projectId, ctx.ownerId, jobId),
        event(ctx, jobId, "terminal"),
      ],
      insertJob(ctx, {projectId, baseRevision, jobId: auditId, commandId, payloadDigest, kind: current.kind}, "cancel"),
      event(ctx, auditId, "terminal"));
    return job(ctx, auditId);
  });
}
