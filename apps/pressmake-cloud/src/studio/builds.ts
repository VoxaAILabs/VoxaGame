import {
  PlayManifestSchema, StudioBuildSchema, StudioCheckSchema, validatePublishManifest,
  type CloudPublishManifest, type StudioBuild, type StudioCheck,
} from "@pressmake/cloud-contract";
import { generateOpaqueId } from "../auth/pkce.js";
import { atomic, digest, encode, event, id, parse, project, record, requireStudio, revision, sql, type StudioContext } from "./core.js";
import { activeLease, jobTarget, leaseArgs, leasedJob, type StudioLease } from "./leases.js";
import { loadSource, readJson, store, tenant, validateFile, validateOrigin } from "./sources.js";

export async function build(ctx: StudioContext, buildId: string) {
  const row = await sql(ctx, `SELECT b.* FROM studio_builds b JOIN studio_projects p USING(project_id)
    WHERE b.build_id=? AND p.owner_id=? AND p.archived_at IS NULL`, buildId, ctx.ownerId).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  return StudioBuildSchema.parse(record(row));
}

export async function sealedPlay(ctx: StudioContext, b: StudioBuild) {
  const root = tenant(ctx) + "/build/" + b.buildId;
  const pointer = await ctx.objects.get(root + "/play");
  requireStudio(pointer?.size === 64);
  const hash = await pointer.text();
  requireStudio(/^[0-9a-f]{64}$/.test(hash));
  const play = parse(PlayManifestSchema, await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash));
  const sealed = await readJson(ctx, root + "/manifest", b.artifactDigest);
  const manifest = validatePublishManifest({...sealed as object, artifactDigestHex: b.artifactDigest});
  const graph = new Map(play.files.map(f => [f.path, f]));
  requireStudio(b.kind === "formal" && b.status !== "rejected" && manifest.ok &&
    play.projectId === b.projectId && play.artifactDigest === b.artifactDigest &&
    play.engine === manifest.value.engineId && play.runtimeVersion === b.runtimeVersion &&
    graph.size === manifest.value.files.length && manifest.value.files.every(f => {
      const item = graph.get(f.path);
      return item?.digest === f.sha256Hex && item.bytes === f.bytes && item.mime === f.contentType;
    }));
  return play;
}

export function buildFileKey(owner: string, buildId: string, path: string) {
  return "tenant/" + id(owner) + "/build/" + id(buildId) + "/files/" + path;
}

type Toolchain = Omit<StudioBuild, "buildId" | "projectId" | "revision" | "sourceManifestDigest" | "artifactDigest" | "status">;

async function reuse(ctx: StudioContext, b: StudioBuild) {
  const row = await sql(ctx, `SELECT b.* FROM studio_builds b JOIN studio_projects p USING(project_id)
    WHERE p.archived_at IS NULL AND p.owner_id=? AND b.project_id=? AND b.revision=? AND b.source_manifest_digest=? AND b.compiler_digest=?
    AND b.dependency_lock=? AND b.runtime_version=? AND b.overlay_digest=? AND b.publish_config_digest=?
    AND b.policy_version=? AND b.kind=?`, ctx.ownerId, b.projectId, b.revision, b.sourceManifestDigest,
    b.compilerDigest, b.dependencyLock, b.runtimeVersion, b.overlayDigest, b.publishConfigDigest, b.policyVersion, b.kind).first();
  if (!row) return null;
  const result = StudioBuildSchema.parse(record(row));
  requireStudio(result.artifactDigest === b.artifactDigest && result.status !== "rejected", "REVISION_CONFLICT", 409);
  return result;
}

export async function sealBuild(ctx: StudioContext, lease: StudioLease, tools: Toolchain,
  input: CloudPublishManifest, read: (path: string) => Promise<Uint8Array>, previewRevision?: number) {
  const j = await leasedJob(ctx, lease);
  requireStudio(previewRevision ? j.kind === "author" && tools.kind === "preview" :
    (j.kind === "build" && j.stage !== "review") || (j.kind === "check" && !await jobTarget(ctx, j)), "STALE_LEASE", 409);
  const r = await revision(ctx, j.projectId, previewRevision ?? j.baseRevision);
  if (previewRevision) requireStudio(r.jobId === j.jobId && r.parentRevision === j.baseRevision);
  const {manifest} = await loadSource(ctx, tenant(ctx), r.sourceManifestDigest);
  requireStudio(manifest.dependencyLock === tools.dependencyLock && manifest.runtimeVersion === tools.runtimeVersion,
    "LOCK_MISMATCH", 409);
  const result = validatePublishManifest(input);
  requireStudio(result.ok && result.value.engineId === manifest.engine && result.value.entry === "index.html");
  const {artifactDigestHex, ...artifact} = result.value;
  // Match protocol normalizeAndHashManifest without importing Node in the Worker.
  const files = [...artifact.files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  requireStudio(await digest({...artifact, files}) === artifactDigestHex);
  const b = parse(StudioBuildSchema, {...tools, buildId: generateOpaqueId("build"),
    projectId: j.projectId, revision: r.revision, sourceManifestDigest: r.sourceManifestDigest,
    artifactDigest: artifactDigestHex, status: "sealed"});
  const existing = await reuse(ctx, b);
  if (existing) return existing;
  for (const file of files) {
    const bytes = await read(file.path);
    await validateFile({...file, digest: file.sha256Hex}, bytes);
    await store(ctx, buildFileKey(ctx.ownerId, b.buildId, file.path), bytes, file.sha256Hex);
  }
  await store(ctx, tenant(ctx) + "/build/" + b.buildId + "/manifest", encode({...artifact, files}), b.artifactDigest);
  try {
    await atomic(ctx, "STALE_LEASE",
      sql(ctx, `INSERT INTO studio_builds(build_id,project_id,revision,source_manifest_digest,compiler_digest,
        dependency_lock,runtime_version,overlay_digest,publish_config_digest,policy_version,artifact_digest,kind,status)
        SELECT ?,project_id,?,?,?,?,?,?,?,?,?,?,'sealed' FROM studio_jobs WHERE ` + activeLease,
        b.buildId, b.revision, b.sourceManifestDigest, b.compilerDigest, b.dependencyLock, b.runtimeVersion, b.overlayDigest,
        b.publishConfigDigest, b.policyVersion, b.artifactDigest, b.kind, ...leaseArgs(ctx, lease)),
      event(ctx, j.jobId, previewRevision ? "mount" : "stage", {revision: r.revision, buildId: b.buildId}));
    return b;
  } catch (error) {
    await leasedJob(ctx, lease);
    const concurrent = await reuse(ctx, b);
    if (concurrent) return concurrent;
    throw error;
  }
}

// This verifier is injected by the authenticated independent check service.
// A schema label or a client-supplied checker ID alone is never authority.
export type VerifyCheck = (receipt: Readonly<StudioCheck>, build: Readonly<StudioBuild>) => Promise<boolean>;

export async function appendTrustedCheck(ctx: StudioContext, receipt: unknown, verify: VerifyCheck, lease?: StudioLease) {
  const c = parse(StudioCheckSchema, receipt);
  const b = await build(ctx, c.buildId);
  requireStudio(b.kind === "formal" && b.status !== "rejected" && b.artifactDigest === c.artifactDigest &&
    c.policyVersion === b.policyVersion && (c.purpose === "boot" || b.status === "verified") &&
    typeof verify === "function" && await verify(Object.freeze(c), Object.freeze(b)) === true,
    "CHECK_REQUIRED", 403);
  const now = ctx.now().getTime();
  requireStudio(Date.parse(c.checkedAt) <= now && Date.parse(c.expiresAt) > now, "CHECK_REQUIRED", 403);
  await atomic(ctx, "CHECK_REQUIRED",
    ...lease ? [sql(ctx, "UPDATE studio_jobs SET stage=stage WHERE " + activeLease, ...leaseArgs(ctx, lease))] : [],
    sql(ctx, `INSERT INTO studio_checks(check_id,build_id,artifact_digest,purpose,device_profile,policy_version,
        checker_id,authority,challenge_digest,receipt_digest,checked_at,expires_at,result)
      SELECT ?,b.build_id,b.artifact_digest,?,?,b.policy_version,?,'trusted_checker',?,?,?,?,?
      FROM studio_builds b JOIN studio_projects p USING(project_id)
      WHERE p.archived_at IS NULL AND p.owner_id=? AND b.build_id=? AND b.artifact_digest=? AND b.kind='formal' AND b.status<>'rejected'
        AND b.policy_version=?`, c.checkId, c.purpose, c.deviceProfile, c.checkerId, c.challengeDigest,
      c.receiptDigest, c.checkedAt, c.expiresAt, c.result, ctx.ownerId, b.buildId, c.artifactDigest, c.policyVersion),
    ...c.purpose === "boot" && c.result !== "unverified" ? [
      sql(ctx, `UPDATE studio_builds SET status=? WHERE build_id=? AND kind='formal' AND status<>'rejected'
        AND project_id IN (SELECT project_id FROM studio_projects WHERE archived_at IS NULL AND owner_id=?)`,
        c.result === "passed" ? "verified" : "rejected", b.buildId, ctx.ownerId),
    ] : []);
  return c;
}

export interface ManagedPublish {
  projectId: string;
  revision: number;
  sourceManifestDigest: string;
  buildId: string;
  checkId: string | null;
  staticAttestationId?: string;
  artifactDigest: string;
  policyVersion: string;
}

// Use at initiation, commit and visibility changes. Obtain policyVersion from
// server policy and artifactDigest from the sealed upload, never from flags.
export async function validateManagedPublish(ctx: StudioContext, input: ManagedPublish) {
  const p = await project(ctx, input.projectId);
  const r = await revision(ctx, input.projectId, input.revision);
  requireStudio(r.sourceManifestDigest === input.sourceManifestDigest, "CHECK_REQUIRED", 403);
  const {manifest} = await loadSource(ctx, tenant(ctx), r.sourceManifestDigest);
  const b = await build(ctx, input.buildId);
  requireStudio(b.projectId === p.projectId && b.revision === r.revision && b.kind === "formal"
    && b.artifactDigest === input.artifactDigest && (input.staticAttestationId ? b.status !== "rejected" : b.status === "verified"), "CHECK_REQUIRED", 403);
  const sealed = await readJson(ctx, tenant(ctx) + "/build/" + b.buildId + "/manifest", b.artifactDigest);
  requireStudio(sealed && typeof sealed === "object", "CHECK_REQUIRED", 403);
  const upload = validatePublishManifest({...sealed, artifactDigestHex: b.artifactDigest});
  requireStudio(upload.ok && upload.value.engineId === p.engine, "CHECK_REQUIRED", 403);
  if (p.source) await validateOrigin(ctx, p.source);
  if (input.staticAttestationId) {
    requireStudio(input.checkId === null && manifest.engine === p.engine && b.policyVersion === input.policyVersion &&
      b.runtimeVersion === manifest.runtimeVersion && b.dependencyLock === manifest.dependencyLock &&
      await sql(ctx, "SELECT 1 FROM studio_valid_static WHERE attestation_id=? AND studio_build_id=? AND owner_id=?",
        input.staticAttestationId, b.buildId, ctx.ownerId).first(), "CHECK_REQUIRED", 403);
    return {studioBuildId: b.buildId, studioCheckId: null,
      remixedFromReleaseId: p.source?.releaseId ?? null, manifest: upload.value};
  }
  const row = await sql(ctx, `SELECT b.* FROM studio_builds b
    JOIN studio_projects p USING(project_id) JOIN studio_checks c USING(build_id,artifact_digest)
    WHERE p.archived_at IS NULL AND p.owner_id=? AND b.project_id=? AND b.revision=? AND b.source_manifest_digest=? AND b.build_id=?
    AND b.kind='formal' AND b.status='verified' AND b.artifact_digest=? AND b.policy_version=?
    AND b.dependency_lock=? AND b.runtime_version=? AND c.check_id=? AND c.authority='trusted_checker'
    AND c.purpose='boot' AND c.result='passed' AND c.policy_version=b.policy_version
    AND julianday(c.checked_at)<=julianday(?) AND julianday(c.expires_at)>julianday(?)`,
    ctx.ownerId, p.projectId, r.revision, r.sourceManifestDigest, input.buildId, input.artifactDigest,
    input.policyVersion, manifest.dependencyLock, manifest.runtimeVersion, input.checkId,
    ctx.now().toISOString(), ctx.now().toISOString()).first();
  requireStudio(row && p.engine === manifest.engine, "CHECK_REQUIRED", 403);
  return {studioBuildId: b.buildId, studioCheckId: input.checkId,
    remixedFromReleaseId: p.source?.releaseId ?? null, manifest: upload.value};
}
