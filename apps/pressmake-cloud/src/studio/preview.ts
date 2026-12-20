import {
  PlayMountConfigSchema, StudioPreviewGrantSchema, buildStudioPreviewOrigin, inferAllowedCloudContentType,
  permitsStudioPreviewRead, validateSafeRelativeArtifactPath, type StudioPreviewGrant,
} from "@pressmake/cloud-contract";
import { bytesToHex, generateOpaqueId, generateRandomToken, sha256Hex } from "../auth/pkce.js";
import type { PreviewHandler, FeatureServices } from "../feature-routes.js";
import { build, buildFileKey } from "./builds.js";
import { atomic, encode, event, record, requireStudio, sql, type StudioContext } from "./core.js";
import { store, tenant } from "./sources.js";
import type { StudioDiagnosticReceipt, StudioFrameCapture } from "./wire.js";

export async function issuePreview(ctx: StudioContext, config: FeatureServices["config"], buildId: string) {
  requireStudio(config.previewDomain, "ROUTE_UNAVAILABLE", 503);
  const b = await build(ctx, buildId);
  requireStudio(b.status !== "rejected", "PREVIEW_REVOKED", 410);
  const parentOrigin = config.origins.portalOrigin;
  const host = new URL(buildStudioPreviewOrigin(bytesToHex(crypto.getRandomValues(new Uint8Array(16))),
    config.previewDomain, config.origins)).host;
  const capability = generateRandomToken();
  const mountId = generateOpaqueId("mount");
  const generation = 1; // Every issue allocates a fresh identity and a fresh origin.
  const expiresAt = new Date(+ctx.now() + 5 * 60_000).toISOString();
  const grant = StudioPreviewGrantSchema.parse({capabilityHash: await sha256Hex(capability),
    userId: ctx.ownerId, projectId: b.projectId, buildId, parentOrigin, host, mountId, generation,
    expiresAt, revokedAt: null});
  const mount = PlayMountConfigSchema.parse({identity: {buildId, mountId, generation, artifactDigest: b.artifactDigest},
    contractVersion: 1, challenge: generateRandomToken(), muted: true, inputOwner: false});
  const writer = await sql(ctx, `SELECT j.job_id FROM studio_projects p JOIN studio_jobs j
    ON j.project_id=p.project_id AND j.job_id=p.writer_job_id WHERE p.owner_id=? AND p.project_id=?
    AND j.kind='build' AND j.base_revision=? AND j.status='running'`, ctx.ownerId, b.projectId, b.revision)
    .first<string>("job_id");
  await atomic(ctx, "PREVIEW_REVOKED",
    sql(ctx, `INSERT INTO studio_preview_grants(capability_hash,user_id,project_id,build_id,parent_origin,host,
      mount_id,generation,expires_at)
      SELECT ?,p.owner_id,b.project_id,b.build_id,?,?,?,?,? FROM studio_builds b JOIN studio_projects p USING(project_id)
      WHERE b.build_id=? AND b.project_id=? AND p.owner_id=? AND b.status<>'rejected'`,
      grant.capabilityHash, parentOrigin, host, mountId, generation, expiresAt, buildId, b.projectId, ctx.ownerId),
    ...(writer ? [event(ctx, writer, "mount", {revision: b.revision, buildId})] : []));
  return {build: b, mount, expiresAt, url: `https://${host}/${mountId}/${generation}/${capability}/index.html`};
}

export async function previewGrant(ctx: StudioContext, mountId: string, generation: number) {
  const row = await sql(ctx, `SELECT * FROM studio_preview_grants
    WHERE user_id=? AND mount_id=? AND generation=?`, ctx.ownerId, mountId, generation).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  const {capabilityHash: _, ...info} = StudioPreviewGrantSchema.parse(record(row));
  return info;
}

export async function revoke(ctx: StudioContext, mountId: string, generation: number) {
  await previewGrant(ctx, mountId, generation);
  await atomic(ctx, "PREVIEW_REVOKED", sql(ctx, `UPDATE studio_preview_grants SET revoked_at=COALESCE(revoked_at,?)
    WHERE user_id=? AND mount_id=? AND generation=?`, ctx.now().toISOString(), ctx.ownerId, mountId, generation));
}

export const handleStudioPreview: PreviewHandler = async ({url, request, repository, now, parentOrigin, objects}) => {
  const denied = () => new Response(null, {status: 404, headers: {"cache-control": "no-store"}});
  const match = /^\/(mount_[\w-]+)\/([1-9]\d*)\/([\w-]{43})\/(.+)$/.exec(url.pathname);
  if (!match || url.search || url.protocol !== "https:") return denied();
  const [, mountId, generation, secret, path] = match;
  if (!path || !Number.isSafeInteger(Number(generation)) || !validateSafeRelativeArtifactPath(path).ok) return denied();
  const mime = inferAllowedCloudContentType(path);
  if (!mime.ok) return denied();
  const capabilityHash = await sha256Hex(secret!);
  const lookup = repository.prepare(`SELECT g.* FROM studio_preview_grants g
    JOIN studio_projects p ON p.owner_id=g.user_id AND p.project_id=g.project_id
    JOIN users u ON u.id=g.user_id AND u.suspended_at IS NULL
    JOIN studio_builds b ON b.project_id=g.project_id AND b.build_id=g.build_id AND b.status<>'rejected'
    WHERE g.host=? AND g.capability_hash=? AND g.mount_id=? AND g.generation=?`)
    .bind(url.host, capabilityHash, mountId, Number(generation));
  const row = await lookup.first();
  if (!row) return denied();
  const parsed = StudioPreviewGrantSchema.safeParse(record(row));
  if (!parsed.success) return denied();
  const grant: StudioPreviewGrant = parsed.data;
  const allowed = () => permitsStudioPreviewRead(grant, {host: url.host, capabilityHash, parentOrigin,
    mountId: mountId!, generation: Number(generation), userId: grant.userId,
    projectId: grant.projectId, buildId: grant.buildId}, request.method, now());
  if (!allowed()) return denied();
  const key = buildFileKey(grant.userId, grant.buildId, path);
  const object = request.method === "HEAD" ? await objects.head(key) : await objects.get(key);
  // A revoke, suspension or build rejection can also land during the R2 read.
  const fresh = object && await lookup.first();
  if (!fresh || fresh.revoked_at !== null || fresh.user_id !== grant.userId || fresh.project_id !== grant.projectId
    || fresh.build_id !== grant.buildId || fresh.parent_origin !== parentOrigin || fresh.expires_at !== grant.expiresAt
    || !allowed()) return denied();
  return new Response("body" in object ? object.body as ReadableStream<Uint8Array> : null, {headers: {
    "content-type": mime.value.contentType, "content-length": String(object.size), "cache-control": "no-store",
  }});
};

// Device evidence has a separate namespace and no D1 attestation write path.
export async function saveDiagnostic(ctx: StudioContext, receipt: StudioDiagnosticReceipt | StudioFrameCapture,
  frame?: Uint8Array) {
  const bound = await sql(ctx, `SELECT 1 FROM studio_preview_grants g
    JOIN studio_builds b ON g.project_id=b.project_id AND g.build_id=b.build_id
    JOIN studio_revisions r ON r.project_id=b.project_id AND r.revision=b.revision
    JOIN studio_jobs j ON j.project_id=b.project_id AND j.user_id=g.user_id
    WHERE g.user_id=? AND g.mount_id=? AND g.generation=? AND g.revoked_at IS NULL AND g.expires_at>?
      AND b.build_id=? AND b.revision=? AND b.artifact_digest=? AND b.status<>'rejected' AND j.job_id=?
      AND (j.job_id=r.job_id OR (j.kind='build' AND j.base_revision=r.revision))`,
    ctx.ownerId, receipt.mountId, receipt.generation, ctx.now().toISOString(), receipt.buildId,
    receipt.revision, receipt.artifactDigest, receipt.jobId).first();
  requireStudio(bound, "PROJECT_FORBIDDEN", 404);
  const root = `${tenant(ctx)}/evidence/${receipt.jobId}/${receipt.revision}/${receipt.mountId}/${receipt.generation}/`;
  if ("frameDigest" in receipt) {
    requireStudio(frame && frame.length > 0 && await sha256Hex(frame) === receipt.frameDigest);
    await store(ctx, root + "frames/" + receipt.frameDigest, frame, receipt.frameDigest);
  }
  const data = encode(receipt);
  const hash = await sha256Hex(data);
  await store(ctx, root + "receipts/" + hash, data, hash);
  return {digest: hash};
}
