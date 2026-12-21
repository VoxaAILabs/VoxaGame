import {
  CLOUD_LIMITS,
  ModelRouteRequestSchema,
  ModelRouteSchema,
  PlayManifestSchema,
  SourceManifestSchema,
  StudioCheckTargetSchema,
  isValidSha256Hex,
  type SourceManifest,
  type StudioJob,
} from "@pressmake/cloud-contract";
import { generateOpaqueId, sha256Hex, timingSafeEqualText } from "../auth/pkce.js";
import type { CloudWorkerEnv } from "../env.js";
import type { FeatureRequest } from "../feature-routes.js";
import { jsonFail, jsonOk, readJsonBody } from "../http-utils.js";
import {
  atomic,
  digest,
  event,
  id,
  parse,
  project,
  requireStudio,
  revision,
  sql,
  StudioError,
  type StudioContext,
} from "./core.js";
import {
  activeLease,
  claim,
  commit,
  heartbeat,
  jobTarget,
  leaseArgs,
  leasedJob,
  restoreInputs,
  type StudioLease,
} from "./leases.js";
import { beginSubmission, operation, pendingReconciliation, reconcile, reserve } from "./ledger.js";
import {
  insertRevision,
  loadSource,
  readJson,
  readVerified,
  sealRevision,
  store,
  storeJson,
  tenant,
  validateOrigin,
} from "./sources.js";
import { draftDiff } from "./messages.js";
import { ChecksSchema, DiagnosticSchema } from "./wire.js";
import { build, buildFileKey, sealBuild, sealedPlay } from "./builds.js";
import { recordReceipt } from "./receipts.js";

type Body = Record<string, unknown>;
function object(value: unknown): Body {
  requireStudio(value && typeof value === "object" && !Array.isArray(value));
  return value as Body;
}

async function pull(req: FeatureRequest) {
  const at = req.now().toISOString();
  const row = await req.repository
    .prepare(
      `SELECT j.user_id,j.job_id FROM studio_jobs j
    JOIN users u ON u.id=j.user_id AND u.suspended_at IS NULL
    JOIN studio_projects p ON p.writer_job_id=j.job_id AND p.project_id=j.project_id
    WHERE p.archived_at IS NULL AND j.cancelled_at IS NULL AND ((j.status='queued' AND j.claimable_at<=?) OR
    (j.status='running' AND j.lease_expires_at<=?)) ORDER BY j.claimable_at,j.job_id LIMIT 1`,
    )
    .bind(at, at)
    .first<{ user_id: string; job_id: string }>();
  if (!row) return null;
  const ctx: StudioContext = { ...req, ownerId: row.user_id };
  const j = await claim(ctx, row.job_id, generateOpaqueId("runner"));
  const p = await project(ctx, j.projectId);
  try {
    if (p.source) await validateOrigin(ctx, p.source);
    const inputs = await restoreInputs(ctx, j);
    const root = await revision(ctx, p.projectId, 1);
    const payload = await sql(
      ctx,
      "SELECT payload_digest FROM studio_jobs WHERE job_id=? AND user_id=?",
      root.jobId,
      ctx.ownerId,
    ).first<string>("payload_digest");
    requireStudio(payload);
    const start = await readJson(ctx, tenant(ctx) + "/cas/" + payload, payload);
    const target = await jobTarget(ctx, j);
    const checkTarget = target ? await resolveTarget(ctx, j, target) : null;
    await leasedJob(ctx, j);
    return {
      ...(inputs.resume ? {resume: inputs.resume} : {}),
      ...(checkTarget ? {checkTarget} : {}),
      job: j,
      project: p,
      start,
      command: inputs.command,
      source: inputs.manifest,
      sourceManifestDigest: inputs.base.sourceManifestDigest,
      checkpoint: inputs.checkpoint,
    };
  } catch (error) {
    await commit(ctx, j, { errorCode: error instanceof StudioError ? error.code : "INVALID_SOURCE" });
    throw error;
  }
}

async function resolveTarget(ctx: StudioContext, j: StudioJob, target: NonNullable<Awaited<ReturnType<typeof jobTarget>>>) {
  const b = await build(ctx, target.targetBuildId);
  requireStudio(b.projectId === j.projectId && b.revision === target.targetRevision && b.kind === "formal" &&
    b.status !== "rejected", "CHECK_REQUIRED", 403);
  return parse(StudioCheckTargetSchema, {...target, build: b, play: await sealedPlay(ctx, b)});
}

const cas = (ctx: StudioContext, hash: string) => {
  requireStudio(isValidSha256Hex(hash));
  return tenant(ctx) + "/cas/" + hash;
};

// A successful private author candidate hands the same writer to the build
// stage. Keep the previous best until the owner or independent review adopts it.
async function promoteDraft(ctx: StudioContext, lease: StudioLease, j: StudioJob, manifest: SourceManifest) {
  const p = await project(ctx, j.projectId);
  const base = await revision(ctx, p.projectId, j.baseRevision);
  const refs = await sealRevision(ctx, {
    manifest,
    async read(path) {
      const f = manifest.files.find((f) => f.path === path)!;
      return readVerified(ctx, cas(ctx, f.digest), f.digest, f.bytes);
    },
  });
  const next = p.revisionCount + 1;
  const now = ctx.now().toISOString();
  await atomic(
    ctx,
    "STALE_LEASE",
    sql(
      ctx,
      `UPDATE studio_jobs SET kind='build',stage='building',base_revision=?,checkpoint_digest=NULL
      WHERE ${activeLease} AND checkpoint_digest IS ?`,
      next,
      ...leaseArgs(ctx, lease),
      j.checkpointDigest,
    ),
    insertRevision(ctx, {
      ...base,
      ...refs,
      revision: next,
      parentRevision: j.baseRevision,
      createdAt: now,
      jobId: j.jobId,
    }),
    sql(
      ctx,
      `UPDATE studio_projects SET current_revision=?,revision_count=?,updated_at=?
      WHERE archived_at IS NULL AND project_id=? AND writer_job_id=? AND owner_id=? AND revision_count=?`,
      next,
      next,
      now,
      p.projectId,
      j.jobId,
      ctx.ownerId,
      p.revisionCount,
    ),
    draftDiff(ctx, p.projectId, j.jobId, j.baseRevision, next,
      (await loadSource(ctx, tenant(ctx), base.sourceManifestDigest)).manifest, manifest),
    event(ctx, j.jobId, "stage", { revision: next }),
  );
}

async function author(ctx: StudioContext, lease: StudioLease, j: StudioJob, body: Body) {
  requireStudio(j.kind === "author" && j.checkpointDigest === body.expectedCheckpoint, "STALE_LEASE", 409);
  const update = object(body.update);
  const cp = object(update.checkpoint);
  const phase = object(cp.phase);
  const manifest = parse(SourceManifestSchema, cp.manifest);
  const base = await restoreInputs(ctx, lease);
  requireStudio(
    manifest.engine === base.manifest.engine &&
      manifest.dependencyLock === base.manifest.dependencyLock &&
      manifest.runtimeVersion === base.manifest.runtimeVersion &&
      (await digest(cp)) === update.checkpointDigest,
  );
  const p = await project(ctx, j.projectId);
  if (p.source) await validateOrigin(ctx, p.source);
  if (phase.stage === "waiting_playtest") {
    requireStudio(object(phase.target).sourceManifestDigest === (await digest(manifest)));
    await promoteDraft(ctx, lease, j, manifest);
    return true;
  }
  const hash = await storeJson(ctx, cp);
  const stage = id(phase.stage);
  if (update.reserve) {
    const op = object(update.reserve);
    const request = parse(ModelRouteRequestSchema, op.request);
    const route = parse(ModelRouteSchema, op.route);
    requireStudio(
      request.jobId === j.jobId &&
        request.projectId === j.projectId &&
        route.operationId === request.operationId &&
        route.requestDigest === request.requestDigest &&
        route.estimate <= request.budget &&
        stage === "submitted",
    );
    const accountId = await sql(
      ctx,
      "SELECT account_id FROM studio_accounts WHERE tenant_id=? AND unit=?",
      ctx.ownerId,
      request.billingUnit,
    ).first<string>("account_id");
    requireStudio(accountId, "BUDGET_EXCEEDED", 409);
    const { estimate, ...binding } = route;
    await reserve(ctx, lease, { ...binding, accountId, reserved: estimate });
  }
  if (update.settle) {
    const settlement = object(update.settle);
    const op = await operation(ctx, id(object(object(settlement.operation).route).operationId));
    requireStudio(
      op.jobId === j.jobId && typeof settlement.usage === "number" && typeof settlement.receiptDigest === "string",
    );
    await reconcile(ctx, op.operationId, { actual: settlement.usage, receiptDigest: settlement.receiptDigest });
  }
  if (stage === "pending_reconciliation") {
    const op = await operation(ctx, id(object(object(object(phase.submission).operation).route).operationId));
    requireStudio(op.jobId === j.jobId);
    await pendingReconciliation(ctx, op.operationId);
  }
  const waiting = update.status === "waiting";
  const waitStatus = stage === "waiting_media" ? "queued" : "waiting";
  await atomic(
    ctx,
    "STALE_LEASE",
    sql(
      ctx,
      `UPDATE studio_jobs SET checkpoint_digest=?,stage=?
      ${waiting ? ` ,status='${waitStatus}',lease_owner=NULL,lease_expires_at=NULL` : ""}
      WHERE ${activeLease} AND checkpoint_digest IS ?`,
      hash,
      stage,
      ...leaseArgs(ctx, lease),
      j.checkpointDigest,
    ),
    event(ctx, j.jobId, "checkpoint"),
  );
  if (update.reserve) await beginSubmission(ctx, lease, id(object(object(update.reserve).route).operationId));
  return true;
}

async function dispatch(req: FeatureRequest, env: CloudWorkerEnv, action: string, body: Body) {
  if (action === "claim") return pull(req);
  if (action === "reconcile") return reconcileProvider(req, body);
  const input = object(body.lease);
  const lease = { jobId: id(input.jobId), generation: Number(input.generation), leaseOwner: id(input.leaseOwner) };
  const ownerId = await req.repository
    .prepare("SELECT user_id FROM studio_jobs WHERE job_id=?")
    .bind(lease.jobId)
    .first<string>("user_id");
  requireStudio(ownerId, "STALE_LEASE", 409);
  const ctx: StudioContext = { ...req, ownerId };
  const j = await leasedJob(ctx, lease);
  const target = await jobTarget(ctx, j);
  if (target) requireStudio(["read", "heartbeat", "challenge", "receipt", "complete"].includes(action),
    "PROJECT_FORBIDDEN", 403);
  if (action === "read" || action === "build" || (target && action !== "complete" && action !== "heartbeat")) {
    const current = await project(ctx, j.projectId);
    if (current.source) await validateOrigin(ctx, current.source);
  }
  switch (action) {
    case "heartbeat":
      return heartbeat(ctx, lease, body.stage ? { stage: id(body.stage) } : undefined);
    case "author":
      return author(ctx, lease, j, body);
    case "read": {
      const hash = String(body.digest);
      if (target) {
        const {play} = await resolveTarget(ctx, j, target);
        const file = play.files.find(f => f.digest === hash);
        requireStudio(file, "PROJECT_FORBIDDEN", 404);
        const data = await readVerified(ctx, buildFileKey(ownerId, target.targetBuildId, file.path), hash, file.bytes);
        await leasedJob(ctx, lease);
        return new Response(new Uint8Array(data), {
          headers: {"cache-control": "no-store", "content-type": "application/octet-stream"},
        });
      }
      const inputs = await restoreInputs(ctx, lease);
      const current = inputs.checkpoint && object(inputs.checkpoint).manifest;
      const next = current ? parse(SourceManifestSchema, current) : inputs.manifest;
      requireStudio(
        next.files.some((f) => f.digest === hash),
        "PROJECT_FORBIDDEN",
        404,
      );
      return new Response(new Uint8Array(await readVerified(ctx, cas(ctx, hash), hash)), {
        headers: { "cache-control": "no-store", "content-type": "application/octet-stream" },
      });
    }
    case "put": {
      const hash = String(body.digest);
      requireStudio(
        typeof body.bytes === "string" && body.bytes.length <= (CLOUD_LIMITS.maxSingleFileBytes * 4) / 3 + 4,
      );
      const bytes = Uint8Array.from(atob(body.bytes), (ch) => ch.charCodeAt(0));
      requireStudio((await sha256Hex(bytes)) === hash);
      await store(ctx, cas(ctx, hash), bytes, hash);
      return hash;
    }
    case "build": {
      const play = parse(PlayManifestSchema, body.play);
      const tools = object(body.tools);
      requireStudio(
        tools.policyVersion === env.STUDIO_POLICY_VERSION &&
          tools.kind === "formal" &&
          tools.runtimeVersion === play.runtimeVersion &&
          play.projectId === j.projectId,
      );
      const sealed = await sealBuild(
        ctx,
        lease,
        tools as Parameters<typeof sealBuild>[2],
        body.artifact as Parameters<typeof sealBuild>[3],
        async (path) => {
          const f = play.files.find((item) => item.path === path);
          requireStudio(f);
          return readVerified(ctx, cas(ctx, f.digest), f.digest, f.bytes);
        },
      );
      requireStudio(sealed.artifactDigest === play.artifactDigest);
      const hash = await storeJson(ctx, play);
      await store(ctx, tenant(ctx) + "/build/" + sealed.buildId + "/play", hash, await sha256Hex(hash));
      return sealed;
    }
    case "challenge": {
      const b = await build(ctx, id(body.buildId));
      requireStudio(b.projectId === j.projectId && (target
        ? b.revision === target.targetRevision && b.buildId === target.targetBuildId : b.revision === j.baseRevision));
      return digest([lease, b.buildId, id(body.purpose)]);
    }
    case "receipt": {
      const c = object(object(body.signed).check);
      return recordReceipt(ctx, env, lease, body.signed, await digest([lease, id(c.buildId), id(c.purpose)]));
    }
    case "published": {
      requireStudio(j.kind === "publish");
      const row = await sql(
        ctx,
        `SELECT b.build_id,r.release_id,r.studio_check_id FROM studio_builds b
        JOIN releases r ON r.studio_build_id=b.build_id AND r.author_id=?
        WHERE b.project_id=? AND b.revision=? AND r.status='active' AND r.assets_purged=0
        ORDER BY r.published_at DESC LIMIT 1`,
        ctx.ownerId,
        j.projectId,
        j.baseRevision,
      ).first();
      return commit(
        ctx,
        lease,
        row
          ? { buildId: id(row.build_id), publishedReleaseId: id(row.release_id), checkId: id(row.studio_check_id) }
          : { errorCode: "CHECK_REQUIRED" },
      );
    }
    case "complete":
      return commit(
        ctx,
        lease,
        {
          ...(body.errorCode
            ? { errorCode: id(body.errorCode) }
            : { buildId: id(body.buildId), ...(body.checkId ? { checkId: id(body.checkId) } : {}) }),
          ...(body.diagnostic !== undefined ? {diagnostic: parse(DiagnosticSchema, body.diagnostic)} : {}),
          ...(body.checks !== undefined ? {checks: parse(ChecksSchema, body.checks)} : {}),
        },
      );
    case "effect":
    case "mediaTask": {
      const op = await operation(ctx, id(body.operationId));
      requireStudio(op.jobId === j.jobId && op.status === "submitted", "OPERATION_CONFLICT", 409);
      const key = tenant(ctx) + "/operation/" + op.operationId;
      if (action === "effect") {
        requireStudio(typeof body.requestDigest === "string" && isValidSha256Hex(body.requestDigest));
        return !!(await ctx.objects.put(key + "/effect/" + id(body.effectId), body.requestDigest, {
          onlyIf: { etagDoesNotMatch: "*" },
        }));
      }
      if (body.taskId) {
        const task = id(body.taskId);
        await store(ctx, key + "/task", task, await sha256Hex(task));
      }
      return (await ctx.objects.get(key + "/task"))?.text() ?? null;
    }
    case "operation": {
      const op = await operation(ctx, id(body.operationId));
      requireStudio(op.jobId === j.jobId);
      return op;
    }
    default:
      throw new StudioError("ROUTE_UNAVAILABLE", 404);
  }
}

export async function supervisor(req: FeatureRequest, env: CloudWorkerEnv, action: string) {
  const token = action === "reconcile" ? env.STUDIO_RECONCILE_TOKEN : env.STUDIO_RUNNER_TOKEN;
  if (
    !token ||
    token.length < 32 ||
    req.request.method !== "POST" ||
    req.request.headers.has("origin") ||
    req.request.headers.has("cookie") ||
    !timingSafeEqualText(req.request.headers.get("authorization") ?? "", "Bearer " + token)
  )
    return jsonFail("UNAUTHORIZED", "Supervisor authentication required");
  const body = await readJsonBody(req.request, {
    maxBytes: action === "put" ? 22 * 1024 * 1024 : 4 * 1024 * 1024,
  });
  if (!body.ok) return body.response;
  try {
    const value = await dispatch(req, env, action, object(body.value));
    return value instanceof Response ? value : jsonOk(value);
  } catch (err) {
    if (!(err instanceof StudioError)) throw err;
    return Response.json(
      { ok: false, error: { code: err.code } },
      { status: err.status, headers: { "cache-control": "no-store" } },
    );
  }
}

// The accounting process can finish after cancellation or lease expiry. It
// holds a separate credential, resolves the original operation and supplies a
// verified provider outcome. This endpoint never authorizes resubmission.
async function reconcileProvider(req: FeatureRequest, body: Body) {
  const operationId = id(body.operationId);
  const row = await req.repository
    .prepare(
      `SELECT j.user_id,j.job_id,j.checkpoint_digest,j.status,j.stage
    FROM studio_operations o JOIN studio_jobs j USING(job_id)
    WHERE o.operation_id=? AND o.request_digest=? AND o.status IN ('submitted','reconciling','settled','refunded')`,
    )
    .bind(operationId, id(body.requestDigest))
    .first();
  requireStudio(row, "OPERATION_CONFLICT", 409);
  const ctx: StudioContext = { ...req, ownerId: id(row.user_id) };
  const result = object(body.outcome);
  const receiptDigest = String(result.receiptDigest);
  requireStudio(isValidSha256Hex(receiptDigest) && (result.refund === true || typeof result.actual === "number"));
  const op = await reconcile(
    ctx,
    operationId,
    result.refund === true ? { refund: true, receiptDigest } : { actual: Number(result.actual), receiptDigest },
  );
  if (row.status === "waiting" && row.stage === "pending_reconciliation") {
    const checkpoint = id(row.checkpoint_digest);
    const jobId = id(row.job_id);
    const cp = object(await readJson(ctx, cas(ctx, checkpoint), checkpoint));
    const submission = object(object(cp.phase).submission);
    requireStudio(
      object(object(submission.operation).route).operationId === operationId,
      "OPERATION_CONFLICT",
      409,
    );
    if (op.status === "settled" && body.reply) {
      const reply = object(body.reply);
      requireStudio(
        submission.kind === "text" && reply.usage === op.actual && (await digest(reply)) === receiptDigest,
      );
      const hash = await storeJson(ctx, { ...cp, phase: { stage: "reply", reply } });
      await atomic(
        ctx,
        "STALE_LEASE",
        sql(
          ctx,
          `UPDATE studio_jobs SET checkpoint_digest=?,status='queued',stage='reply',claimable_at=?
          WHERE job_id=? AND user_id=? AND status='waiting' AND checkpoint_digest=?
            AND EXISTS (SELECT 1 FROM studio_projects p WHERE p.writer_job_id=studio_jobs.job_id AND p.archived_at IS NULL)`,
          hash,
          ctx.now().toISOString(),
          jobId,
          ctx.ownerId,
          checkpoint,
        ),
        event(ctx, jobId, "checkpoint"),
      );
    } else {
      await atomic(
        ctx,
        "STALE_LEASE",
        sql(
          ctx,
          `UPDATE studio_jobs SET status='failed',stage='reconciled',checkpoint_digest=NULL
          WHERE job_id=? AND user_id=? AND status='waiting' AND checkpoint_digest=?
            AND EXISTS (SELECT 1 FROM studio_projects p WHERE p.writer_job_id=studio_jobs.job_id AND p.archived_at IS NULL)`,
          jobId,
          ctx.ownerId,
          checkpoint,
        ),
        sql(
          ctx,
          "UPDATE studio_projects SET writer_job_id=NULL WHERE archived_at IS NULL AND owner_id=? AND writer_job_id=?",
          ctx.ownerId,
          jobId,
        ),
        event(ctx, jobId, "terminal", { errorCode: "RECONCILIATION_REQUIRED" }),
      );
    }
  }
  return op;
}
