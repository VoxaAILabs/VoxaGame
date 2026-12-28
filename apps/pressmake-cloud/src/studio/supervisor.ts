import {
  CLOUD_LIMITS,
  MilestoneSchema,
  ModelRouteRequestSchema,
  ModelRouteSchema,
  PlayManifestSchema,
  PlayDeviceProfileSchema,
  SourceManifestSchema,
  StudioCheckTargetSchema,
  TextResultSchema,
  isValidSha256Hex,
  type SourceManifest,
  type StudioJob,
  type StudioOperation,
  type RuleCheck,
} from "@pressmake/cloud-contract";
import { declaredRule } from "@pressmake/cloud-contract/studio/device-rule";
import { MediaJobCheckpointSchema } from "@pressmake/protocol";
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
  creatorEdits,
  heartbeat,
  jobTarget,
  publishedTarget,
  leaseArgs,
  leasedJob,
  restoreInputs,
  type StudioLease,
} from "./leases.js";
import { commitSettlement, operation, pendingReconciliation, reserve } from "./ledger.js";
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
import { currentPlayFeedback, draftDiff } from "./messages.js";
import { ChecksSchema, DiagnosticSchema } from "./wire.js";
import { build, buildFileKey, sealBuild, sealedPlay } from "./builds.js";
import { reviewAction, reviewInput } from "./review.js";
import { officialAction } from "../play/official.js";
import { claimRenewal, heartbeatRenewal, readRenewalArtifact, completeRenewal, renewalDue } from "../play/renewal.js";
import { recordStatic, staticChallenge, staticProject, staticProof } from "./static.js";
import { deviceReceipt, recordReceipt } from "./receipts.js";

type Body = Record<string, unknown>;
function object(value: unknown): Body {
  requireStudio(value && typeof value === "object" && !Array.isArray(value));
  return value as Body;
}

// Match the partial expression index in 0013. The probe skips the joins and
// priority sort when idle. A hit still goes through all eligibility and lease checks.
const DUE_JOB = `j.cancelled_at IS NULL AND j.status IN ('queued','running')
  AND (CASE j.status WHEN 'queued' THEN j.claimable_at ELSE j.lease_expires_at END)<=?`;

async function pull(req: FeatureRequest, env: CloudWorkerEnv, capable: boolean, moments: boolean) {
  const at = req.now().toISOString();
  if (!await req.repository.prepare(`SELECT 1 FROM studio_jobs j INDEXED BY studio_job_due
    WHERE ${DUE_JOB} LIMIT 1`).bind(at).first()) return null;
  const signedOnly = req.config.ugcStaticEnabled && !capable;
  const row = await req.repository
    .prepare(
      `SELECT j.user_id,j.job_id,j.project_id,j.kind,j.stage FROM studio_jobs j INDEXED BY studio_job_due
    JOIN users u ON u.id=j.user_id AND u.suspended_at IS NULL
    JOIN studio_projects p ON p.writer_job_id=j.job_id AND p.project_id=j.project_id
    WHERE p.archived_at IS NULL AND ${DUE_JOB}
    ${moments ? "" : `AND NOT EXISTS (SELECT 1 FROM studio_messages m
      WHERE m.project_id=j.project_id AND m.job_id=j.job_id AND m.kind='user'
      AND json_type(m.meta_json,'$.observation') IS NOT NULL)`}
    ${signedOnly ? `AND (j.kind IN ('check','publish') OR j.stage='review'
      OR j.project_id IN (SELECT value FROM json_each(?))
      OR EXISTS (SELECT 1 FROM releases r WHERE r.author_id=j.user_id AND r.project_key=j.project_id AND r.channel<>'static'))` : ""}
    ORDER BY j.claimable_at,j.job_id LIMIT 1`,
    )
    .bind(at, ...(signedOnly ? [JSON.stringify((env.UGC_SIGNED_PROJECT_IDS ?? "").split(",").map(s => s.trim()))] : []))
    .first<{ user_id: string; job_id: string; project_id: string; kind: string; stage: string }>();
  if (!row) return null;
  const ctx: StudioContext = { ...req, ownerId: row.user_id };
  const experimental = row.stage !== "review" && row.kind !== "check" && await staticProject(ctx, env, row.project_id);
  const checkScope = !experimental ? "full_signed" : row.kind === "publish" ? "boot_only" : "static_only";
  const j = await claim(ctx, row.job_id, generateOpaqueId(checkScope === "static_only" ? "static" :
    checkScope === "boot_only" ? "boot" : "runner"));
  const p = await project(ctx, j.projectId);
  try {
    if (p.source) await validateOrigin(ctx, p.source);
    const inputs = await restoreInputs(ctx, j);
    const staged = j.kind === "author" && p.revisionCount > j.baseRevision ?
      await revision(ctx, j.projectId, p.revisionCount) : null;
    const sealedPreview = staged?.jobId === j.jobId && await sql(ctx,
      "SELECT 1 FROM studio_builds WHERE project_id=? AND revision=? AND kind='preview' AND status='sealed'",
      j.projectId, staged.revision).first();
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
    const priorEdits = j.kind === "author" || j.stage === "review" ? await creatorEdits(ctx, j, root.jobId) : [];
    const device = j.kind === "author" && !j.checkpointDigest && j.jobId !== root.jobId
      ? await currentPlayFeedback(ctx, j.projectId, j.baseRevision) : undefined;
    await leasedJob(ctx, j);
    return {
      ...(device ? {deviceChecks: device.checks, ruleChecks: device.ruleChecks} : {}),
      ...(priorEdits.length ? { priorEdits } : {}),
      ...(inputs.resume ? {resume: inputs.resume} : {}),
      ...(checkTarget ? {checkTarget} : {}),
      ...(sealedPreview && staged ? {stagedPreview: {revision: staged.revision, sourceManifestDigest: staged.sourceManifestDigest}} : {}),
      job: j, checkScope,
      project: p,
      start,
      command: inputs.command,
      source: inputs.manifest,
      sourceManifestDigest: inputs.base.sourceManifestDigest,
      checkpoint: j.kind === "author" ? inputs.checkpoint : null,
      ...(j.stage === "review" ? {review: await reviewInput(ctx, j)} : {}),
    };
  } catch (error) {
    // A storage or transport failure is not evidence that the creator's
    // source is invalid. A terminal commit would overwrite the only durable
    // reply. Let the current lease expire and resume the same checkpoint.
    if (error instanceof StudioError && error.code !== "STALE_LEASE" && error.status < 500) {
      await commit(ctx, j, { errorCode: error.code });
    } else if (error instanceof SyntaxError) {
      await commit(ctx, j, { errorCode: "INVALID_SOURCE" });
    }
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

function decodeUpload(encoded: string): Uint8Array {
  try {
    if ("fromBase64" in Uint8Array && typeof Uint8Array.fromBase64 === "function") {
      return Uint8Array.fromBase64(encoded);
    }
    // TypedArray.from on a string materializes an iterator entry per byte.
    // Keep a single packed destination even on runtimes without fromBase64.
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  } catch {
    throw new StudioError("INVALID_SOURCE", 400);
  }
}

// A successful private author candidate hands the same writer to the build
// stage. Only the explicit owner keep command may change best.
async function promoteDraft(ctx: StudioContext, lease: StudioLease, j: StudioJob, manifest: SourceManifest, cp: Body, phase: Body) {
  const p = await project(ctx, j.projectId);
  const base = await revision(ctx, p.projectId, j.baseRevision);
  const refs = await sealRevision(ctx, {
    manifest,
    async read(path) {
      const f = manifest.files.find((f) => f.path === path)!;
      return readVerified(ctx, cas(ctx, f.digest), f.digest, f.bytes);
    },
  });
  const staged = p.revisionCount > j.baseRevision ? await revision(ctx, p.projectId, p.revisionCount) : null;
  const reuse = staged?.jobId === j.jobId && staged.sourceManifestDigest === refs.sourceManifestDigest;
  const next = reuse ? p.revisionCount : p.revisionCount + 1;
  const now = ctx.now().toISOString();
  const target = object(phase.target);
  const request = target.request && object(target.request);
  // Legacy checkpoints have no action plan and cannot authorize review.
  const milestone = request && cp.policyDigest ? await storeJson(ctx, parse(MilestoneSchema, {
    target: {projectId: target.projectId, jobId: target.jobId, revision: target.revision,
      sourceManifestDigest: target.sourceManifestDigest},
    briefDigest: base.briefDigest, constraintsDigest: base.constraintsDigest, commandDigest: j.payloadDigest,
    policyDigest: cp.policyDigest, baseBest: p.bestRevision,
    ...(cp.stagedAssets ? {stagedAssets: cp.stagedAssets} : {}),
    actionPlan: {actionId: object(request).actionId, seed: object(request).seed},
  })) : null;
  if (milestone) requireStudio(target.jobId === j.jobId && target.projectId === p.projectId &&
    target.bestRevisionId === p.bestRevision && target.revision === next &&
    object(request).parentRevision === j.baseRevision, "STALE_LEASE", 409);
  await atomic(
    ctx,
    "STALE_LEASE",
    sql(
      ctx,
      `UPDATE studio_jobs SET kind='build',stage='building',base_revision=?,checkpoint_digest=?
      WHERE ${activeLease} AND checkpoint_digest IS ?`,
      next, milestone,
      ...leaseArgs(ctx, lease),
      j.checkpointDigest,
    ),
    ...(reuse ? [] : [insertRevision(ctx, {
      ...base,
      ...refs,
      revision: next,
      parentRevision: j.baseRevision,
      createdAt: now,
      jobId: j.jobId,
    })]),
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

function verifyTextSubmission(submission: Body, op: StudioOperation) {
  requireStudio(submission.kind === "text");
  const saved = object(submission.operation);
  const request = parse(ModelRouteRequestSchema, saved.request);
  const route = parse(ModelRouteSchema, saved.route);
  requireStudio(request.required.includes("text") && request.jobId === op.jobId &&
    request.operationId === op.operationId && request.requestDigest === op.requestDigest &&
    route.operationId === op.operationId && route.requestDigest === op.requestDigest &&
    route.provider === op.provider && route.model === op.model && route.effort === op.effort &&
    route.estimate === op.reserved, "OPERATION_CONFLICT", 409);
}

async function author(ctx: StudioContext, lease: StudioLease, j: StudioJob, body: Body) {
  requireStudio(j.kind === "author" && j.checkpointDigest === body.expectedCheckpoint, "STALE_LEASE", 409);
  const update = object(body.update);
  const cp = object(update.checkpoint);
  const phase = object(cp.phase);
  const manifest = parse(SourceManifestSchema, cp.manifest);
  const revisionBase = await revision(ctx, j.projectId, j.baseRevision);
  const base = await loadSource(ctx, tenant(ctx), revisionBase.sourceManifestDigest);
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
    await promoteDraft(ctx, lease, j, manifest, cp, phase);
    return true;
  }
  const hash = await storeJson(ctx, cp);
  const stage = id(phase.stage);
  const waiting = update.status === "waiting";
  const waitStatus = stage === "waiting_media" ? "queued" : "waiting";
  const checkpoint = [
    sql(
      ctx,
      `UPDATE studio_jobs SET checkpoint_digest=?,stage=?
      ${waiting ? ` ,status='${waitStatus}',lease_owner=NULL,lease_expires_at=NULL,claimable_at=?` : ""}
      WHERE ${activeLease} AND checkpoint_digest IS ?`,
      hash,
      stage,
      ...(waiting ? [new Date(+ctx.now() + (stage === "waiting_media" ? 5000 : 0)).toISOString()] : []),
      ...leaseArgs(ctx, lease),
      j.checkpointDigest,
    ),
    event(ctx, j.jobId, "checkpoint"),
  ];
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
    const submission = object(phase.submission);
    requireStudio(!waiting && !update.settle && submission.kind === (request.required.includes("text") ? "text" : "media") &&
      (await digest(submission.operation)) === (await digest(op)));
    await reserve(ctx, lease, { ...binding, accountId, reserved: estimate }, { text: submission.kind === "text", checkpoint });
  } else if (stage === "pending_reconciliation") {
    const op = await operation(ctx, id(object(object(object(phase.submission).operation).route).operationId));
    requireStudio(op.jobId === j.jobId && waiting && !update.settle);
    // A usage-only receipt can settle a live submission before its transport
    // fails. There is no reply to apply and no outstanding lookup to wait for.
    if (op.status === "settled" || op.status === "refunded") {
      await commit(ctx, lease, { errorCode: "RECONCILIATION_REQUIRED" });
    } else {
      await pendingReconciliation(ctx, op.operationId, undefined, checkpoint);
    }
  } else if (update.settle) {
    const settlement = object(update.settle);
    const route = object(object(settlement.operation).route);
    const op = await operation(ctx, id(route.operationId));
    requireStudio(op.jobId === j.jobId && route.requestDigest === op.requestDigest && j.checkpointDigest &&
      typeof settlement.usage === "number" && typeof settlement.receiptDigest === "string");
    const prior = object(await readJson(ctx, cas(ctx, j.checkpointDigest), j.checkpointDigest));
    const previous = object(prior.phase);
    if (stage === "reply") {
      const submission = object(previous.submission);
      verifyTextSubmission(submission, op);
      const reply = parse(TextResultSchema, phase.reply);
      requireStudio((previous.stage === "submitted" || previous.stage === "pending_reconciliation") &&
        await digest(submission.operation) === await digest(settlement.operation) &&
        reply.usage === settlement.usage && await digest(reply) === settlement.receiptDigest, "OPERATION_CONFLICT", 409);
    } else {
      requireStudio(previous.stage === "waiting_media" &&
        await digest(previous.operation) === await digest(settlement.operation), "OPERATION_CONFLICT", 409);
    }
    await commitSettlement(ctx, op, { actual: settlement.usage, receiptDigest: settlement.receiptDigest },
      checkpoint, stage === "reply" ? "reply" : undefined, stage === "reply" ? j.checkpointDigest : undefined);
  } else {
    await atomic(ctx, "STALE_LEASE", ...checkpoint);
  }
  return true;
}

// The randomly assigned lease owner is the nonce. Retries on the same
// generation are deterministic, but no other device or lease can reuse it.
async function checkerChallenge(ctx: StudioContext, lease: StudioLease, input: Body) {
  const b = await build(ctx, id(input.buildId));
  const purpose = id(input.purpose);
  requireStudio(["boot", "play", "featured"].includes(purpose));
  const profile = parse(PlayDeviceProfileSchema, input.deviceProfile === undefined
    ? (purpose === "play" ? "touch_portrait" : "desktop_pointer") : input.deviceProfile);
  requireStudio(purpose !== "boot" || profile === "desktop_pointer");
  const manifestDigest = await digest(await sealedPlay(ctx, b));
  requireStudio((input.policyVersion === undefined || input.policyVersion === b.policyVersion) &&
    (input.manifestDigest === undefined || input.manifestDigest === manifestDigest), "CHECK_REQUIRED", 403);
  return digest([lease.jobId, lease.generation, lease.leaseOwner, b.buildId, purpose, profile, b.policyVersion, manifestDigest]);
}

async function checkedFeedback(ctx: StudioContext, env: CloudWorkerEnv, lease: StudioLease,
  buildId: string | null, raw: unknown, ruleDeclared = false) {
  const checks = raw === undefined ? [] : parse(ChecksSchema, raw);
  const ruleChecks: RuleCheck[] = [];
  let planDigest: string | undefined;
  if (buildId && ruleDeclared) {
    const b = await build(ctx, buildId);
    const source = await loadSource(ctx, tenant(ctx), b.sourceManifestDigest);
    const file = source.manifest.files.find(f => f.path === "design-constraints.json");
    if (file && file.bytes <= 512000) {
      const plan = declaredRule(await readJson(ctx, cas(ctx, file.digest), file.digest));
      if (plan) {
        if (plan !== "pending") planDigest = await digest(plan);
        for (const profile of ["desktop_pointer", "touch_portrait"] as const)
          ruleChecks.push({profile, result: "unverified"});
      }
    }
  }
  const playReceipts: string[] = [];
  for (const c of checks) {
    if (c.purpose !== "play" || c.result === "unverifiable" || (c.result === "passed" && !planDigest)) continue;
    const b = buildId ? await build(ctx, buildId) : null;
    const proof = b && await deviceReceipt(ctx, env, b, c,
      await checkerChallenge(ctx, lease, {buildId, purpose: c.purpose, deviceProfile: c.profile}));
    if (c.result === "failed") {
      if (proof) playReceipts.push(proof.id);
      else {
        c.result = "unverifiable";
        c.reason = "CHECK_REQUIRED";
      }
    } else if (proof?.rule && proof.rule.sourceManifestDigest === b?.sourceManifestDigest &&
        proof.rule.planDigest === planDigest && proof.rule.profile === c.profile) {
      const item = ruleChecks.find(r => r.profile === c.profile)!;
      item.result = proof.rule.result;
      if (proof.rule.phase) item.phase = proof.rule.phase;
      if (item.result === "mismatch") playReceipts.push(proof.id);
    }
  }
  return { ...(checks.length ? {checks} : {}), ...(playReceipts.length ? {playReceipts} : {}),
    ...(ruleChecks.length ? {ruleChecks} : {}) };
}

async function dispatch(req: FeatureRequest, env: CloudWorkerEnv, action: string, body: Body) {
  if (req.config.playFeedEnabled) {
    if (officialActions.has(action)) return officialAction(req,env,action,body);
    if (action === "claimRenewal") {
      requireStudio(!Object.keys(body).length);
      return claimRenewal(req, env);
    }
    if (action === "heartbeatRenewal") return heartbeatRenewal(req, env, body);
    if (action === "readRenewalArtifact") return readRenewalArtifact(req, env, body);
    if (action === "completeRenewal") return completeRenewal(req, env, body);
  }
  if (action === "claim") {
    // Reserve one in four contested pulls for due renewals, even with continuous authoring.
    const due = body.includeRenewal === true && req.config.playFeedEnabled && await renewalDue(req, env);
    if (due) {
      const turn = await req.repository.prepare(`INSERT INTO quota_counters(scope_key,metric,window_key,value,updated_at)
        VALUES ('play','renewal_turn','global',0,?) ON CONFLICT(scope_key,metric,window_key)
        DO UPDATE SET value=(value+1)%4,updated_at=excluded.updated_at RETURNING value`)
        .bind(req.now().toISOString()).first<number>("value");
      if (turn === 0) return {renewalDue: true};
    }
    const work = await pull(req, env, body.staticCapable === true, body.moments === true);
    if (!work && due) return {renewalDue: true};
    return work;
  }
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
  // The nonce is generated at claim and fenced by leasedJob, including
  // author-to-build handoff. Never consume a scope from the request body.
  const isStatic = lease.leaseOwner.startsWith("static_");
  if (action === "challenge" || action === "receipt") {
    const check = action === "receipt" ? object(object(body.signed).check) : body;
    requireStudio(!isStatic && j.kind !== "author" &&
      (check.purpose === "boot" || (check.purpose === "play" && !lease.leaseOwner.startsWith("boot_"))),
      "CHECK_REQUIRED", 403);
  }
  if (j.stage === "review") {
    if (action === "heartbeat") return heartbeat(ctx, lease);
    return reviewAction(ctx, lease, j, action, body);
  }
  const target = await jobTarget(ctx, j);
  if (target || j.kind === "publish") requireStudio(["read", "heartbeat", "challenge", "receipt", "complete", "published"].includes(action),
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
      requireStudio(j.kind !== "publish" || target, "CHECK_REQUIRED", 403);
      const hash = String(body.digest);
      if (target) {
        const {play} = await resolveTarget(ctx, j, target);
        const file = play.files.find(f => f.digest === hash);
        requireStudio(file, "PROJECT_FORBIDDEN", 404);
        const data = await readVerified(ctx, buildFileKey(ownerId, target.targetBuildId, file.path), hash, file.bytes);
        await leasedJob(ctx, lease);
        return new Response(data, {
          headers: {"cache-control": "no-store", "content-type": "application/octet-stream"},
        });
      }
      // A source read only needs the current manifest. Do not reload the
      // original prompt, constraints, decisions and full command per file.
      const next = j.kind === "author" && j.checkpointDigest
        ? parse(SourceManifestSchema, object(await readJson(ctx, cas(ctx, j.checkpointDigest), j.checkpointDigest)).manifest)
        : (await loadSource(ctx, tenant(ctx), (await revision(ctx, j.projectId, j.baseRevision)).sourceManifestDigest)).manifest;
      const file = next.files.find(f => f.digest === hash);
      requireStudio(file, "PROJECT_FORBIDDEN", 404);
      const data = await readVerified(ctx, cas(ctx, hash), hash, file.bytes);
      const current = await leasedJob(ctx, lease);
      requireStudio(current.checkpointDigest === j.checkpointDigest && current.baseRevision === j.baseRevision,
        "STALE_LEASE", 409);
      return new Response(data, {
        headers: { "cache-control": "no-store", "content-type": "application/octet-stream" },
      });
    }
    case "put": {
      const hash = String(body.digest);
      requireStudio(
        typeof body.bytes === "string" && body.bytes.length <= (CLOUD_LIMITS.maxSingleFileBytes * 4) / 3 + 4,
      );
      const bytes = decodeUpload(body.bytes);
      delete body.bytes;
      requireStudio(bytes.byteLength <= CLOUD_LIMITS.maxSingleFileBytes && (await sha256Hex(bytes)) === hash);
      await store(ctx, cas(ctx, hash), bytes, hash);
      return hash;
    }
    case "build": {
      const play = parse(PlayManifestSchema, body.play);
      const tools = object(body.tools);
      requireStudio(
        tools.policyVersion === env.STUDIO_POLICY_VERSION &&
          (tools.kind === "formal" || (tools.kind === "preview" && j.kind === "author")) &&
          tools.runtimeVersion === play.runtimeVersion &&
          play.projectId === j.projectId,
      );
      if (body.reuse !== undefined) {
        // Before writing a partial build, check only this tenant's referenced
        // objects. sealBuild below still reads, hashes and validates every file.
        const files = new Set(play.files.map(f => f.digest));
        requireStudio(Array.isArray(body.reuse) && body.reuse.length <= files.size);
        const missing: string[] = [];
        for (const hash of body.reuse) {
          requireStudio(typeof hash === "string" && files.delete(hash));
          if (!await ctx.objects.head(cas(ctx, hash))) missing.push(hash);
        }
        if (missing.length) {
          await leasedJob(ctx, lease);
          return {missing};
        }
      }
      let previewRevision: number | undefined;
      if (tools.kind === "preview") {
        const inputs = await restoreInputs(ctx, lease);
        const manifest = parse(SourceManifestSchema, object(inputs.checkpoint).manifest);
        const base = inputs.base;
        const p = await project(ctx, j.projectId);
        const hash = await digest(manifest);
        requireStudio(manifest.engine === inputs.manifest.engine &&
          manifest.dependencyLock === inputs.manifest.dependencyLock && hash !== base.sourceManifestDigest);
        const staged = p.revisionCount > j.baseRevision ? await revision(ctx, p.projectId, p.revisionCount) : null;
        if (staged?.jobId === j.jobId) {
          requireStudio(staged.sourceManifestDigest === hash, "REVISION_CONFLICT", 409);
          previewRevision = staged.revision;
        } else {
          const refs = await sealRevision(ctx, {manifest, async read(path) {
            const f = manifest.files.find(f => f.path === path)!;
            return readVerified(ctx, cas(ctx, f.digest), f.digest, f.bytes);
          }});
          previewRevision = p.revisionCount + 1;
          await atomic(ctx, "STALE_LEASE",
            insertRevision(ctx, {...base, ...refs, revision: previewRevision, jobId: j.jobId,
              parentRevision: j.baseRevision, createdAt: ctx.now().toISOString()}),
            sql(ctx, `UPDATE studio_projects SET revision_count=? WHERE project_id=? AND owner_id=?
              AND archived_at IS NULL AND writer_job_id=? AND revision_count=? AND EXISTS
              (SELECT 1 FROM studio_jobs WHERE ${activeLease} AND checkpoint_digest=?)`,
              previewRevision, p.projectId, ctx.ownerId, j.jobId, p.revisionCount, ...leaseArgs(ctx, lease), j.checkpointDigest));
        }
      }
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
        previewRevision,
      );
      requireStudio(sealed.artifactDigest === play.artifactDigest);
      const hash = await storeJson(ctx, play);
      await store(ctx, tenant(ctx) + "/build/" + sealed.buildId + "/play", hash, await sha256Hex(hash));
      return sealed;
    }
    case "staticChallenge":
    case "staticAttestation": {
      requireStudio(isStatic && j.kind === "build" && await staticProject(ctx, env, j.projectId), "CHECK_REQUIRED", 403);
      if (action === "staticAttestation") return recordStatic(ctx, req.config, lease, body.signed);
      const b = await build(ctx, id(body.buildId));
      requireStudio(b.projectId === j.projectId && b.revision === j.baseRevision && b.kind === "formal"
        && b.compilerDigest === req.config.staticTrust.compiler, "CHECK_REQUIRED", 403);
      return staticChallenge(lease, b, await digest(await sealedPlay(ctx, b)));
    }
    case "challenge": {
      const b = await build(ctx, id(body.buildId));
      requireStudio(b.projectId === j.projectId && (target
        ? b.revision === target.targetRevision && b.buildId === target.targetBuildId : b.revision === j.baseRevision));
      return checkerChallenge(ctx, lease, body);
    }
    case "receipt": {
      const c = object(object(body.signed).check);
      return recordReceipt(ctx, env, lease, body.signed, await checkerChallenge(ctx, lease, c));
    }
    case "published": {
      requireStudio(j.kind === "publish");
      const row = await publishedTarget(ctx, j);
      requireStudio(!row || !body.buildId || body.buildId === row.build_id, "CHECK_REQUIRED", 403);
      return commit(
        ctx,
        lease,
        row
          ? { buildId: id(row.build_id), publishedReleaseId: id(row.release_id), checkId: id(row.studio_check_id),
              ...await checkedFeedback(ctx, env, lease, id(row.build_id), body.checks) }
          : { errorCode: "CHECK_REQUIRED" },
      );
    }
    case "complete":
      if (isStatic && !body.errorCode) {
        requireStudio(j.kind === "build" && !body.checkId && !body.checks, "CHECK_REQUIRED", 403);
        const b = await build(ctx, id(body.buildId));
        const challenge = await staticChallenge(lease, b, await digest(await sealedPlay(ctx, b)));
        const proof = await sql(ctx, "SELECT attestation_id FROM studio_valid_static WHERE challenge_digest=?",
          await sha256Hex(challenge)).first<string>("attestation_id");
        requireStudio(proof, "CHECK_REQUIRED", 403);
        await staticProof(ctx, req.config, b, proof);
      }
      return commit(
        ctx,
        lease,
        {
          ...(body.errorCode
            ? { errorCode: id(body.errorCode) }
            : { buildId: id(body.buildId), ...(body.checkId ? { checkId: id(body.checkId) } : {}) }),
          ...(body.diagnostic !== undefined ? {diagnostic: parse(DiagnosticSchema, body.diagnostic)} : {}),
          ...await checkedFeedback(ctx, env, lease, body.errorCode ? null : id(body.buildId), body.checks,
            body.ruleDeclared === true && !target),
        },
      );
    case "mediaState":
    case "mediaPart":
    case "mediaModel":
    case "effect":
    case "mediaTask": {
      const op = await operation(ctx, id(body.operationId));
      requireStudio(op.jobId === j.jobId && op.status === "submitted", "OPERATION_CONFLICT", 409);
      const key = tenant(ctx) + "/operation/" + op.operationId;
      const inputs = await restoreInputs(ctx, lease);
      const cp = object(inputs.checkpoint);
      const phase = object(cp.phase);
      const route = object(object(phase.operation).route);
      const mediaInput = object(phase.input);
      requireStudio(j.kind === "author" && phase.stage === "waiting_media" &&
        route.operationId === op.operationId && route.requestDigest === op.requestDigest &&
        await digest(mediaInput) === op.requestDigest, "OPERATION_CONFLICT", 409);
      const current = await project(ctx, j.projectId);
      if (current.source) await validateOrigin(ctx, current.source);
      const stateKey = key + "/state";
      if (action === "mediaState" || action === "mediaPart") {
        const saved = await ctx.objects.get(stateKey);
        const state = saved ? parse(MediaJobCheckpointSchema, await saved.json()) : {};
        if (action === "mediaPart") {
          const hash = String(body.hash);
          const part = [state.voxaRigArtifact, ...state.voxaAnimationSubtasks?.map(s => s.artifact) ?? []]
            .find(p => p?.contentHash === hash);
          requireStudio(part, "PROJECT_FORBIDDEN", 404);
          const data = await readVerified(ctx, cas(ctx, hash), hash, part.bytes);
          await leasedJob(ctx, lease);
          return new Response(data, {headers: {"cache-control": "no-store"}});
        }
        if (!body.state) return {state, etag: saved?.etag ?? null};
        const next = parse(MediaJobCheckpointSchema, body.state);
        requireStudio((saved?.etag ?? null) === body.etag &&
          (!state.rigTaskId || state.rigTaskId === next.rigTaskId) &&
          (!state.voxaRemeshTaskId || state.voxaRemeshTaskId === next.voxaRemeshTaskId) &&
          state.voxaAnimationSubtasks?.every((s, i) => !s.taskId ||
            s.taskId === next.voxaAnimationSubtasks?.[i]?.taskId) !== false, "OPERATION_CONFLICT", 409);
        await leasedJob(ctx, lease);
        const written = await ctx.objects.put(stateKey, JSON.stringify(next), {
          onlyIf: saved ? {etagMatches: saved.etag} : {etagDoesNotMatch: "*"},
        });
        requireStudio(written, "OPERATION_CONFLICT", 409);
        return written.etag;
      }
      if (action === "mediaModel") {
        const hash = String(body.hash);
        requireStudio(isValidSha256Hex(hash) && op.provider === "voxa3d");
        const modelKey = tenant(ctx) + "/models/" + j.projectId + "/" + hash;
        if (body.register) {
          const data = object(body.register);
          const media = object(object(mediaInput.tool).media);
          const taskId = id(data.taskId);
          requireStudio((media.kind === "rig" || media.kind === "model3d") && data.budget === media.triangles &&
            Number.isSafeInteger(data.triangles) && Number(data.triangles) > 0 && Number(data.triangles) <= Number(data.budget));
          const rig = data.rig ? parse(MediaJobCheckpointSchema, data.rig) : null;
          if (media.kind === "model3d") requireStudio(!rig && await (await ctx.objects.get(key + "/task"))?.text() === taskId);
          else requireStudio(rig && rig.rigTaskId && rig.rigSettledResultHash === hash &&
            await digest(await (await ctx.objects.get(stateKey))?.json()) === await digest(rig));
          await readVerified(ctx, cas(ctx, hash), hash);
          const entry = {operationId: op.operationId, requestDigest: op.requestDigest, hash, taskId,
            triangles: data.triangles, budget: data.budget, ...(rig ? {rig} : {})};
          const value = JSON.stringify(entry);
          await store(ctx, modelKey, value, await sha256Hex(value));
          return true;
        }
        requireStudio(hash === mediaInput.referenceDigest && parse(SourceManifestSchema, cp.manifest)
          .files.some(f => f.usage === "model" && f.digest === hash), "PROJECT_FORBIDDEN", 404);
        const model = object(await (await ctx.objects.get(modelKey))?.json());
        const parent = await operation(ctx, id(model.operationId));
        requireStudio(parent.status === "settled" && parent.provider === "voxa3d" &&
          parent.requestDigest === model.requestDigest && model.hash === hash, "OPERATION_CONFLICT", 409);
        await leasedJob(ctx, lease);
        return model;
      }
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

const officialActions = new Set(["officialTarget","readOfficialArtifact","recordOfficial","refreshOfficial"]);

export async function supervisor(req: FeatureRequest, env: CloudWorkerEnv, action: string) {
  const token = officialActions.has(action)
    ? action === "refreshOfficial" ? env.PLAY_PERMIT_TOKEN : env.PLAY_CERTIFIER_TOKEN
    : action === "reconcile" ? env.STUDIO_RECONCILE_TOKEN : env.STUDIO_RUNNER_TOKEN;
  if (
    !token ||
    token.length < 32 ||
    (officialActions.has(action) && (token === env.STUDIO_RUNNER_TOKEN || token === env.STUDIO_RECONCILE_TOKEN ||
      env.PLAY_CERTIFIER_TOKEN === env.PLAY_PERMIT_TOKEN)) ||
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
async function reconcileProvider(req: FeatureRequest, body: Body, recheck = true): Promise<Awaited<ReturnType<typeof operation>>> {
  const operationId = id(body.operationId);
  const row = await req.repository
    .prepare(
      `SELECT j.user_id,j.job_id,j.checkpoint_digest,j.status,j.stage,j.kind,j.generation
    FROM studio_operations o JOIN studio_jobs j USING(job_id)
    WHERE o.operation_id=? AND o.request_digest=? AND o.status IN ('submitted','reconciling','settled','refunded')`,
    )
    .bind(operationId, id(body.requestDigest))
    .first();
  requireStudio(row, "OPERATION_CONFLICT", 409);
  const ctx: StudioContext = { ...req, ownerId: id(row.user_id) };
  const result = object(body.outcome);
  const receiptDigest = String(result.receiptDigest);
  requireStudio(isValidSha256Hex(receiptDigest) &&
    (result.refund === true ? result.actual === undefined : typeof result.actual === "number"));
  const outcome = result.refund === true ? { refund: true as const, receiptDigest } : { actual: Number(result.actual), receiptDigest };
  // Validate before any write, including duplicate deliveries and closed jobs.
  const reply = body.reply === undefined ? undefined : parse(TextResultSchema, body.reply);
  if (reply) requireStudio("actual" in outcome && reply.usage === outcome.actual &&
    await digest(reply) === receiptDigest, "OPERATION_CONFLICT", 409);
  const op = await operation(ctx, operationId);
  const evidence = reply ? "reply" : "usage";
  const independent = () => commitSettlement(ctx, op, outcome, [], evidence);
  // A verified reply may arrive before the expired worker is reclaimed.
  // Only resume the matching submission. A previous receipt can be replayed
  // even when another call in the same job is now awaiting reconciliation.
  if (row.kind === "author" && row.checkpoint_digest &&
      ((row.status === "waiting" && row.stage === "pending_reconciliation") ||
        row.status === "queued" || row.status === "running")) {
    const checkpoint = id(row.checkpoint_digest);
    const jobId = id(row.job_id);
    const cp = object(await readJson(ctx, cas(ctx, checkpoint), checkpoint));
    const phase = object(cp.phase);
    if (phase.stage !== "submitted" && phase.stage !== "pending_reconciliation") return independent();
    const submission = object(phase.submission);
    const route = object(object(submission.operation).route);
    if (route.operationId !== operationId) return independent();
    requireStudio(route.requestDigest === op.requestDigest, "OPERATION_CONFLICT", 409);
    const text = submission.kind === "text";
    if (text) verifyTextSubmission(submission, op);
    const settle = async (writes: Parameters<typeof commitSettlement>[3]) => {
      try {
        return await commitSettlement(ctx, op, outcome, writes, evidence, text ? checkpoint : undefined);
      } catch (error) {
        // Another delivery or cancellation can win the checkpoint CAS.
        // Re-read once and validate the same receipt against the new state.
        if (recheck && error instanceof StudioError && error.code === "STALE_LEASE")
          return reconcileProvider(req, body, false);
        throw error;
      }
    };
    if (!reply && "actual" in outcome && (row.status === "running" || row.status === "queued")) {
      // Let a live worker deliver the reply. If it parked while accounting
      // was committing, finish that waiting job too.
      const settled = await settle([]);
      return recheck ? reconcileProvider(req, body, false) : settled;
    }
    const current = `job_id=? AND user_id=? AND status=? AND generation=? AND checkpoint_digest=?
      AND EXISTS (SELECT 1 FROM studio_projects p WHERE p.writer_job_id=studio_jobs.job_id AND p.archived_at IS NULL)`;
    const args = [jobId, ctx.ownerId, row.status, row.generation, checkpoint];
    if (reply) {
      requireStudio(text);
      const hash = await storeJson(ctx, { ...cp, phase: { stage: "reply", reply } });
      return settle([
        sql(
          ctx,
          `UPDATE studio_jobs SET checkpoint_digest=?,status='queued',stage='reply',claimable_at=?,
            lease_owner=NULL,lease_expires_at=NULL WHERE ` + current,
          hash, ctx.now().toISOString(), ...args,
        ),
        event(ctx, jobId, "checkpoint"),
      ]);
    } else {
      return settle([
        sql(
          ctx,
          `UPDATE studio_jobs SET status='failed',stage='reconciled',checkpoint_digest=NULL,
            lease_owner=NULL,lease_expires_at=NULL WHERE ` + current,
          ...args,
        ),
        sql(
          ctx,
          "UPDATE studio_projects SET writer_job_id=NULL WHERE archived_at IS NULL AND owner_id=? AND writer_job_id=?",
          ctx.ownerId,
          jobId,
        ),
        event(ctx, jobId, "terminal", { errorCode: "RECONCILIATION_REQUIRED" }),
      ]);
    }
  }
  return independent();
}
