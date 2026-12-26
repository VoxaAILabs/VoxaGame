import {
  CheckingSchema, PlayManifestSchema, PublishedSchema, type Publish, type StudioBuild, type StudioJob,
} from "@pressmake/cloud-contract";
import { intact } from "../play/catalog.js";
import { liveStatic, staticProject, staticProof } from "./static.js";
import { resolveCloudConfig, type CloudWorkerEnv } from "../env.js";
import { build } from "./builds.js";
import { edit } from "./commands.js";
import { digest, encode, id, project, requireStudio, revision, sql, StudioError, type StudioContext } from "./core.js";
import { repairableBuildFailure, type Feedback } from "./messages.js";
import { latestReceipt } from "./receipts.js";
import { readJson, tenant, validateOrigin } from "./sources.js";

interface Intent {
  staticChannel?: boolean;
  requestDigest: string;
  currentRevision: number;
  buildId: string | null;
  expiresAt: string;
}

export async function published(ctx: StudioContext, portalOrigin: string, projectId: string, key: string, env: CloudWorkerEnv) {
  const share = await sql(ctx, `SELECT s.release_id,a.revision FROM publish_sessions s
    JOIN studio_static_attestations a ON a.attestation_id=s.static_attestation_id
    WHERE s.user_id=? AND s.idempotency_key=? AND s.status='committed' AND a.project_id=?`,
    ctx.ownerId, key, projectId).first();
  if (share) {
    const item = await liveStatic(ctx.repository, resolveCloudConfig(env), String(share.release_id), ctx.now());
    if (!item || !await intact(ctx, {manifest: PlayManifestSchema.parse(JSON.parse(item.manifest_json)),
      coverBytes:item.cover_bytes})) return null;
    return PublishedSchema.parse({state: "published", channel: "static", releaseId: share.release_id,
      revision: share.revision, shareUrl: portalOrigin + "/g/" + share.release_id, feed: []});
  }
  const row = await sql(ctx, `SELECT r.release_id,r.status,r.assets_purged,r.is_project_latest,r.visibility,b.revision,f.device_profile,f.eligibility,c.expires_at
    FROM publish_sessions s JOIN releases r ON r.release_id=s.release_id AND r.author_id=s.user_id
      AND r.studio_build_id=s.studio_build_id AND r.artifact_digest_hex=s.artifact_digest_hex
    JOIN studio_builds b ON b.build_id=r.studio_build_id AND b.project_id=r.project_key
    JOIN play_profiles f ON f.release_id=r.release_id AND f.artifact_digest=b.artifact_digest
    LEFT JOIN studio_checks c ON c.check_id=f.check_id
    WHERE s.user_id=? AND s.idempotency_key=? AND s.status='committed' AND b.project_id=?`,
    ctx.ownerId, key, projectId).first();
  if (!row) return null;
  requireStudio(row.status === "active" && row.assets_purged === 0, "REVISION_CONFLICT", 409);
  const status = row.is_project_latest === 1 && row.visibility === "public" &&
    ["eligible", "featured"].includes(String(row.eligibility)) && Date.parse(String(row.expires_at)) > +ctx.now()
    ? "eligible" : ["revoked", "rejected"].includes(String(row.eligibility)) ? "blocked" : "pending";
  return PublishedSchema.parse({state: "published", releaseId: row.release_id, revision: row.revision,
    shareUrl: portalOrigin + "/g/" + row.release_id, feed: [{deviceProfile: row.device_profile, status}]});
}

async function targetBuild(ctx: StudioContext, projectId: string, input: Publish, buildId: string, policy: string) {
  const b = await build(ctx, id(buildId));
  requireStudio(b.projectId === projectId && b.revision === input.revision && b.kind === "formal" &&
    b.policyVersion === policy && (!input.artifactDigest || input.artifactDigest === b.artifactDigest),
    "REVISION_CONFLICT", 409);
  if (b.status === "rejected") throw new StudioError("BOOT_FAILED", 422, {action: "repair"});
  return b;
}

async function child(ctx: StudioContext, task: StudioJob, state: "checking" | "building", revision: number) {
  const progress = CheckingSchema.parse({state, revision, jobId: task.jobId});
  if (["running", "queued", "waiting"].includes(task.status)) return {progress};
  if (task.status === "cancelled") throw new StudioError("CANCELLED", 409, {jobId: task.jobId});
  const hash = task.checkpointDigest;
  requireStudio(hash, "CHECK_UNAVAILABLE", 503);
  const result = await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash) as Feedback & {buildId?: string; errorCode?: string};
  const boot = result.checks?.find(c => c.purpose === "boot");
  if (repairableBuildFailure(result)) {
    const code = boot?.reason === "BLANK_FRAME" ? "BLANK_FRAME" : result.diagnostic ? "OFFICIAL_BUILD_FAILED" : "BOOT_FAILED";
    throw new StudioError(code, 422, {jobId: task.jobId, action: "repair", diagnosticId: task.jobId, check: boot});
  }
  if (task.status !== "succeeded" || (boot && boot.result !== "passed")) {
    if (result.errorCode === "BUDGET_EXCEEDED") throw new StudioError("BUDGET_EXCEEDED", 422, {action: "top_up"});
    throw new StudioError("CHECK_UNAVAILABLE", 503, {jobId: task.jobId, action: "retry_check", check: boot});
  }
  return {buildId: id(result.buildId)};
}

export async function reusableReceipt(ctx: StudioContext, env: CloudWorkerEnv, b: StudioBuild, purpose: "boot" | "play") {
  try {
    return await latestReceipt(ctx, env, b, purpose);
  } catch (error) {
    if (error instanceof StudioError && ["CHECK_REQUIRED", "INVALID_SOURCE"].includes(error.code)) return null;
    throw error;
  }
}

export async function preparePublish(ctx: StudioContext, env: CloudWorkerEnv, portalOrigin: string,
  projectId: string, input: Publish) {
  const p = await project(ctx, projectId);
  const staticChannel = await staticProject(ctx, env, projectId);
  const requestDigest = await digest([ctx.ownerId, projectId, input]);
  const key = "studio:v2:" + requestDigest;
  const path = tenant(ctx) + "/publish-intent/" + input.commandId;
  const prior = await ctx.objects.get(path);
  const validate = (intent: Intent) => {
    requireStudio(intent.requestDigest === requestDigest, "COMMAND_CONFLICT", 409);
    return intent;
  };
  let intent = prior ? validate(await prior.json<Intent>()) : null;
  if (intent) {
    const replay = await published(ctx, portalOrigin, projectId, key, env);
    if (replay) return {replay};
    requireStudio(Date.parse(intent.expiresAt) > +ctx.now(), "INTENT_EXPIRED", 409);
    requireStudio(p.currentRevision === intent.currentRevision, "REVISION_CONFLICT", 409);
  }
  const row = await sql(ctx, `SELECT p.metadata_version,
    (SELECT r.release_id FROM releases r WHERE r.author_id=p.owner_id AND r.project_key=p.project_id
      AND r.is_project_latest=1 LIMIT 1) AS latest
    FROM studio_projects p WHERE p.owner_id=? AND p.project_id=? AND p.archived_at IS NULL`,
    ctx.ownerId, projectId).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  if (!staticChannel && row.latest) requireStudio(!await sql(ctx,
    "SELECT 1 FROM releases WHERE release_id=? AND channel='static'", row.latest).first(), "CHECK_UNAVAILABLE", 503);
  requireStudio(row.metadata_version === input.ifMetadataVersion, "METADATA_CONFLICT", 409);
  requireStudio(p.currentRevision && row.latest === input.expectedLatestReleaseId, "REVISION_CONFLICT", 409);
  await revision(ctx, projectId, input.revision);
  if (p.source) await validateOrigin(ctx, p.source);
  const policy = env.STUDIO_POLICY_VERSION;
  requireStudio(policy, "CHECK_UNAVAILABLE", 503);
  if (!intent) {
    const buildId = input.buildId ?? await sql(ctx, `SELECT b.build_id FROM studio_builds b
      JOIN studio_projects p USING(project_id) WHERE p.owner_id=? AND p.archived_at IS NULL AND b.project_id=?
      AND b.revision=? AND b.kind='formal' AND b.status<>'rejected' AND b.policy_version=?
      AND (? IS NULL OR b.artifact_digest=?) ORDER BY b.rowid DESC LIMIT 1`, ctx.ownerId, projectId, input.revision,
      policy, input.artifactDigest ?? null, input.artifactDigest ?? null).first<string>("build_id");
    if (buildId) await targetBuild(ctx, projectId, input, buildId, policy);
    else requireStudio(!input.artifactDigest && !input.coverId, "REVISION_CONFLICT", 409);
    const initial = {requestDigest, staticChannel, currentRevision: p.currentRevision, buildId,
      expiresAt: new Date(+ctx.now() + 3600000).toISOString()};
    const created = await ctx.objects.put(path, encode(initial), {onlyIf: {etagDoesNotMatch: "*"}});
    const value = created ? initial : await (await ctx.objects.get(path))?.json<Intent>();
    requireStudio(value, "CHECK_UNAVAILABLE", 503);
    intent = validate(value);
    requireStudio(intent.currentRevision === p.currentRevision, "REVISION_CONFLICT", 409);
  }
  requireStudio(!!intent.staticChannel === staticChannel, "REVISION_CONFLICT", 409);
  const baseRevision = intent.currentRevision;
  let buildId = intent.buildId;
  if (!buildId) {
    // A historical revision without a seal needs an explicit restore by its owner.
    if (baseRevision !== input.revision) throw new StudioError("BUILD_REQUIRED", 422, {action: "reload"});
    const task = await edit(ctx, {projectId, commandId: "build_" + requestDigest, baseRevision, change: {kind: "build"}});
    const result = await child(ctx, task, "building", input.revision);
    if (result.progress) return {progress: result.progress};
    buildId = result.buildId;
  }
  const b = await targetBuild(ctx, projectId, input, buildId, policy);
  if (staticChannel) {
    const config = resolveCloudConfig(env);
    // Existing seals created before the capability rollout need a trusted
    // static pass. Reuse the formal fingerprint and the idempotent build job.
    if (!await sql(ctx, "SELECT 1 FROM studio_static_attestations WHERE studio_build_id=?", b.buildId).first()) {
      requireStudio(b.revision === baseRevision, "BUILD_REQUIRED", 422);
      const task = await edit(ctx, {projectId, commandId: "build_" + requestDigest, baseRevision, change: {kind: "build"}});
      const result = await child(ctx, task, "building", input.revision);
      if (result.progress) return {progress: result.progress};
      requireStudio(result.buildId === b.buildId, "REVISION_CONFLICT", 409);
    }
    return {b, staticId: await staticProof(ctx, config, b), key, baseRevision};
  }
  const commandId = "check_" + requestDigest;
  const existing = await sql(ctx, "SELECT 1 FROM studio_jobs WHERE user_id=? AND command_id=?", ctx.ownerId, commandId).first();
  // A child owns its terminal outcome even if a different check finishes later.
  let boot = existing ? null : await reusableReceipt(ctx, env, b, "boot");
  if (!boot) {
    const task = await edit(ctx, {projectId, commandId, baseRevision, change: {kind: "check"}},
      {checkTarget: {targetRevision: b.revision, targetBuildId: b.buildId}});
    const result = await child(ctx, task, "checking", input.revision);
    if (result.progress) return {progress: result.progress};
    requireStudio(result.buildId === b.buildId, "REVISION_CONFLICT", 409);
    boot = await reusableReceipt(ctx, env, b, "boot");
  }
  if (!boot) throw new StudioError("CHECK_UNAVAILABLE", 503, {action: "retry_check"});
  return {b, boot, key, baseRevision};
}
