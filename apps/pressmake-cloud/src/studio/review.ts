import {
  BlindVerdictSchema, ModelRouteRequestSchema, ModelRouteSchema, ReviewTaskSchema, type StudioJob,
} from "@pressmake/cloud-contract";
import { atomic, digest, event, id, parse, project, requireStudio, sql, type StudioContext } from "./core.js";
import { activeLease, leaseArgs, leasedJob, type StudioLease } from "./leases.js";
import { beginSubmission, operation, pendingReconciliation, reconcile, reserve } from "./ledger.js";
import { readJson, storeJson, tenant, validateOrigin } from "./sources.js";
import { readDeviceFrame, readPair } from "./frames.js";
import { build, sealedPlay } from "./builds.js";
import { message } from "./messages.js";

export async function reviewInput(ctx: StudioContext, j: StudioJob) {
  const p = await project(ctx, j.projectId);
  if (p.source) await validateOrigin(ctx, p.source);
  const json = (hash: string) => readJson(ctx, tenant(ctx) + "/cas/" + hash, hash);
  const task = parse(ReviewTaskSchema, await json(j.payloadDigest));
  requireStudio(task.target.projectId === p.projectId && task.target.revision === p.currentRevision &&
    task.baseBest === p.bestRevision && p.writerJobId === j.jobId && j.generation === p.generation, "STALE_LEASE", 409);
  const pair = await readPair(ctx, task);
  requireStudio(pair, "CHECK_REQUIRED", 409);
  const command = await json(task.commandDigest) as {change?: {kind?: string; prompt?: string; modelChoice?: unknown}};
  const change = command.change;
  return {pair, task, ...(change?.kind === "prompt" ? {edit: change.prompt} : {}),
    ...(change?.modelChoice ? {modelChoice: change.modelChoice} : {})};
}

export async function reviewAction(ctx: StudioContext, lease: StudioLease, j: StudioJob, action: string,
  body: Record<string, unknown>): Promise<boolean | Response> {
  const {task, pair} = await reviewInput(ctx, j);
  const {jobId, projectId, baseRevision} = j;
  if (action === "reviewFrame") {
    const frame = [...pair.candidate, ...pair.baseline].find(f => f.frameDigest === body.hash);
    requireStudio(frame, "PROJECT_FORBIDDEN", 404);
    const bytes = await readDeviceFrame(ctx, frame);
    await leasedJob(ctx, lease);
    return new Response(new Uint8Array(bytes), {headers: {"cache-control": "no-store"}});
  }
  const opId = (attempt: number) => digest([jobId, "visual_review", attempt]);
  const history = await sql(ctx, `SELECT operation_id FROM studio_operations WHERE job_id=? ORDER BY rowid`,
    jobId).all<{operation_id: string}>();
  const attempt = history.results.length;
  const prior = attempt ? await operation(ctx, history.results[attempt - 1]!.operation_id) : null;
  const state = j.checkpointDigest ?
    await readJson(ctx, tenant(ctx) + "/cas/" + j.checkpointDigest, j.checkpointDigest) as
      {candidateSide: string; operationId: string; verdict?: unknown} : null;
  if (action === "reviewReserve") {
    const request = parse(ModelRouteRequestSchema, body.request);
    const route = parse(ModelRouteSchema, body.route);
    requireStudio(attempt < 2 && body.attempt === attempt && request.operationId === await opId(attempt) &&
      request.operationId === route.operationId && request.jobId === jobId && request.projectId === projectId &&
      request.requestDigest === route.requestDigest && request.billingUnit === "tokens" &&
      request.required.includes("vision") && request.required.includes("metering") &&
      request.permittedProviders.includes(route.provider) && route.estimate <= request.budget &&
      (body.candidateSide === "A" || body.candidateSide === "B") && (!prior || (prior.status === "settled" &&
        state?.operationId === prior.operationId && state.verdict === null && state.candidateSide === body.candidateSide &&
        prior.requestDigest === request.requestDigest && prior.model === route.model && prior.provider === route.provider)),
      "OPERATION_CONFLICT", 409);
    const accountId = await sql(ctx, "SELECT account_id FROM studio_accounts WHERE tenant_id=? AND unit='tokens'",
      ctx.ownerId).first<string>("account_id");
    requireStudio(accountId, "BUDGET_EXCEEDED", 409);
    const {estimate, ...binding} = route;
    await reserve(ctx, lease, {...binding, accountId, reserved: estimate});
    const checkpoint = await storeJson(ctx, {candidateSide: body.candidateSide, operationId: route.operationId});
    await atomic(ctx, "STALE_LEASE", sql(ctx, "UPDATE studio_jobs SET checkpoint_digest=? WHERE " + activeLease,
      checkpoint, ...leaseArgs(ctx, lease)));
    await beginSubmission(ctx, lease, route.operationId);
    return true;
  }
  if (action === "reviewSettle") {
    requireStudio(prior && state && prior.operationId === id(body.operationId) && prior.operationId === state.operationId &&
      typeof body.usage === "number" && prior.status === "submitted", "OPERATION_CONFLICT", 409);
    const verdict = body.verdict ? parse(BlindVerdictSchema, body.verdict) : null;
    const result = {...state, verdict, usage: body.usage};
    const hash = await storeJson(ctx, result);
    await reconcile(ctx, prior.operationId, {actual: body.usage, receiptDigest: hash});
    await atomic(ctx, "STALE_LEASE", sql(ctx, "UPDATE studio_jobs SET checkpoint_digest=? WHERE " + activeLease,
      hash, ...leaseArgs(ctx, lease)));
    return true;
  }
  requireStudio(action === "reviewDone", "PROJECT_FORBIDDEN", 403);
  if (prior && (prior.status === "submitted" || prior.status === "reserved")) await pendingReconciliation(ctx, prior.operationId);
  const verdict = state?.verdict ? parse(BlindVerdictSchema, state.verdict) : null;
  const preference = !verdict || verdict.winner === "tie" ? "tie" :
    verdict.winner === state?.candidateSide ? "candidate" : "baseline";
  const summary = verdict ? [...verdict.blockingDefects.filter(d => d.side === state?.candidateSide)
    .map(d => d.defect + " " + d.fix), ...verdict.feedback].join(" ") : null;
  const failure = typeof body.reason === "string" && ["INVALID_SOURCE", "BUDGET_EXCEEDED", "RECONCILIATION_REQUIRED",
    "ROUTE_UNAVAILABLE", "INVALID_VERDICT", "UNAVAILABLE"].includes(body.reason) ? body.reason : "inconclusive";
  const reason = summary ? "diagnostic_only" : prior && prior.status !== "settled" ? "uncertain" : failure;
  // Device observations can only describe private draft consumption. No
  // receipt, release permission or best write derives from this summary.
  const assets = [];
  if (task.stagedAssets?.length) {
    const play = await sealedPlay(ctx, await build(ctx, task.buildId));
    for (const asset of task.stagedAssets) {
      const generated = await operation(ctx, asset.operationId);
      const included = play.files.some(f => f.path === asset.path && f.digest === asset.digest);
      const observed = pair.candidate.some(f => f.phase !== "no_input" && f.rendered?.includes(asset.path));
      const consumed = !!asset.license && generated.status === "settled" && generated.jobId === task.target.jobId &&
        included && observed;
      assets.push({digest: asset.digest, status: consumed ? "observed_in_scene" : "staged"});
    }
  }
  const hash = await storeJson(ctx, {task, pair, state, reason, assets, preference, decision: "private", authority: "device_diagnostic"});
  await atomic(ctx, "STALE_LEASE",
    sql(ctx, `UPDATE studio_jobs SET status='succeeded',checkpoint_digest=?,lease_owner=NULL,lease_expires_at=NULL
      WHERE ${activeLease} AND stage='review' AND checkpoint_digest IS ?`, hash, ...leaseArgs(ctx, lease), j.checkpointDigest),
    sql(ctx, `UPDATE studio_projects SET writer_job_id=NULL WHERE project_id=? AND owner_id=? AND writer_job_id=?
      AND current_revision=? AND generation=? AND best_revision IS ? AND archived_at IS NULL AND EXISTS (
      SELECT 1 FROM studio_builds WHERE project_id=? AND revision=? AND build_id=? AND artifact_digest=?
      AND source_manifest_digest=? AND kind='formal' AND status<>'rejected')`,
      projectId, ctx.ownerId, jobId, baseRevision, lease.generation, task.baseBest, projectId, baseRevision,
      task.buildId, task.artifactDigest, task.target.sourceManifestDigest),
    ...(summary ? [message(ctx, projectId, jobId, baseRevision, "review", "assistant", summary, {v: 1, key: "review.suggestion"})] : []),
    event(ctx, jobId, "terminal", {revision: baseRevision, buildId: task.buildId}));
  return true;
}
