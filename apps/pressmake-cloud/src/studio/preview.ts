import {
  PlayMountConfigSchema, StudioPreviewGrantSchema, buildStudioPreviewOrigin, inferAllowedCloudContentType,
  isStudioPreviewOrigin, permitsStudioPreviewRead, validateSafeRelativeArtifactPath, WEB_STUDIO_ROUTES,
  type StudioPreviewGrant, STUDIO_PREVIEW_RELAY_PATH, buildStudioPreviewMountCsp, scanTextForSecrets, isValidSha256Hex,
} from "@pressmake/cloud-contract";
import {
  MAX_RUNTIME_FAULTS, RuntimeFaultSchema, runtimeFaultKey, type RuntimeFault,
} from "@pressmake/protocol/studio";
import { bytesToHex, generateOpaqueId, generateRandomToken, sha256Hex } from "../auth/pkce.js";
import type { PreviewHandler, FeatureHandler, FeatureServices } from "../feature-routes.js";
import { build, buildFileKey } from "./builds.js";
import { atomic, parse, id, StudioError, encode, event, record, requireStudio, sql, type StudioContext } from "./core.js";
import { activeProject } from "./covers.js";
import { previewMetricSlots } from "@pressmake/cloud-contract/studio/device-rule";
import { loadSource, readJson, store, tenant } from "./sources.js";
import type { StudioDiagnosticReceipt, StudioFrameCapture } from "./wire.js";
import { injectPreviewPrelude, PRELUDE_PATH, previewPrelude } from "./preview-prelude.js";
export { servePreviewRelay } from "./preview-relay.js";
export { putCover, readBoundCover, serveCover } from "./covers.js";

const previewChallenge = (secret: string) => sha256Hex("studio-preview-v1:" + secret);

export function previewOrigin(config: FeatureServices["config"], randomHex: string) {
  if (!config.previewDomain) return null;
  try {
    return buildStudioPreviewOrigin(randomHex, config.previewDomain, config.origins, {
      allowSameSite: config.previewAllowSameSite, hostPrefix: config.previewHostPrefix,
    });
  } catch {
    return null;
  }
}

export async function issuePreview(ctx: StudioContext, config: FeatureServices["config"], buildId: string) {
  const origin = previewOrigin(config, bytesToHex(crypto.getRandomValues(new Uint8Array(16))));
  requireStudio(origin, "ROUTE_UNAVAILABLE", 503);
  const b = await build(ctx, buildId);
  requireStudio(b.status !== "rejected", "PREVIEW_REVOKED", 410);
  const parentOrigin = config.origins.portalOrigin;
  const host = new URL(origin).host;
  const capability = generateRandomToken();
  const mountId = generateOpaqueId("mount");
  const generation = 1; // Every issue allocates a fresh identity and a fresh origin.
  const expiresAt = new Date(+ctx.now() + 5 * 60_000).toISOString();
  const grant = StudioPreviewGrantSchema.parse({capabilityHash: await sha256Hex(capability),
    userId: ctx.ownerId, projectId: b.projectId, buildId, parentOrigin, host, mountId, generation,
    expiresAt, revokedAt: null});
  const mount = PlayMountConfigSchema.parse({identity: {buildId, mountId, generation, artifactDigest: b.artifactDigest},
    contractVersion: 1, challenge: await previewChallenge(capability), muted: true, inputOwner: false});
  const writer = await sql(ctx, `SELECT j.job_id FROM studio_projects p JOIN studio_jobs j
    ON j.project_id=p.project_id AND j.job_id=p.writer_job_id WHERE p.owner_id=? AND p.project_id=?
    AND j.kind='build' AND j.base_revision=? AND j.status='running'`, ctx.ownerId, b.projectId, b.revision)
    .first<string>("job_id");
  await atomic(ctx, "PREVIEW_REVOKED",
    sql(ctx, `INSERT INTO studio_preview_grants(capability_hash,user_id,project_id,build_id,parent_origin,host,
      mount_id,generation,expires_at)
      SELECT ?,p.owner_id,b.project_id,b.build_id,?,?,?,?,? FROM studio_builds b JOIN studio_projects p USING(project_id)
      JOIN users u ON u.id=p.owner_id AND u.suspended_at IS NULL
      WHERE b.build_id=? AND b.project_id=? AND p.owner_id=? AND b.status<>'rejected'${await activeProject(ctx.repository)}`,
      grant.capabilityHash, parentOrigin, host, mountId, generation, expiresAt, buildId, b.projectId, ctx.ownerId),
    ...(writer ? [event(ctx, writer, "mount", {revision: b.revision, buildId})] : []));
  return {build: b, mount, expiresAt, url: `https://${host}/${mountId}/${generation}/${capability}/index.html`};
}

export async function previewGrant(ctx: StudioContext, mountId: string, generation: number) {
  const row = await sql(ctx, `SELECT g.* FROM studio_preview_grants g JOIN studio_projects p
    ON p.owner_id=g.user_id AND p.project_id=g.project_id
    WHERE g.user_id=? AND g.mount_id=? AND g.generation=?${await activeProject(ctx.repository)}`, ctx.ownerId, mountId, generation).first();
  requireStudio(row, "PROJECT_FORBIDDEN", 404);
  const {capabilityHash: _, ...info} = StudioPreviewGrantSchema.parse(record(row));
  return info;
}

export async function revoke(ctx: StudioContext, mountId: string, generation: number) {
  await previewGrant(ctx, mountId, generation);
  await atomic(ctx, "PREVIEW_REVOKED", sql(ctx, `UPDATE studio_preview_grants SET revoked_at=COALESCE(revoked_at,?)
    WHERE user_id=? AND mount_id=? AND generation=?`, ctx.now().toISOString(), ctx.ownerId, mountId, generation));
}

// A CSP host wildcard cannot match part of a label. Give each shared-site mount a
// portal document whose child can load only the authenticated grant's origin.
export const handlePreviewMount: FeatureHandler = async ({url, request, config, authenticate, repository, now}) => {
  const denied = () => new Response(null, {status: 404, headers: {"cache-control": "no-store"}});
  const match = /^(mount_[\w-]+)\/([1-9]\d*)$/.exec(url.pathname.slice(WEB_STUDIO_ROUTES.previewMountPrefix.length));
  if (!url.pathname.startsWith(WEB_STUDIO_ROUTES.previewMountPrefix) || url.origin !== config.origins.portalOrigin ||
      !["GET", "HEAD"].includes(request.method) || !config.previewAllowSameSite || !config.previewDomain || url.search || !match ||
      !Number.isSafeInteger(Number(match[2]))) return denied();
  const auth = await authenticate();
  if (auth.kind !== "authenticated") return denied();
  const grant = await repository.prepare(
    "SELECT g.host,g.build_id,g.expires_at,b.artifact_digest FROM studio_preview_grants g " +
    "JOIN studio_builds b ON b.build_id=g.build_id AND b.project_id=g.project_id " +
    "JOIN studio_projects p ON p.project_id=g.project_id AND p.owner_id=g.user_id " +
    "JOIN users u ON u.id=p.owner_id AND u.suspended_at IS NULL " +
    "WHERE g.mount_id=? AND g.generation=? AND g.user_id=? AND g.parent_origin=? " +
    "AND g.revoked_at IS NULL AND g.expires_at>? AND b.status<>'rejected'" + await activeProject(repository)
  ).bind(match[1], Number(match[2]), auth.session.user.id, config.origins.portalOrigin, now().toISOString())
    .first<{host: string; build_id: string; expires_at: string; artifact_digest: string}>();
  if (!grant || !/^[\w-]{1,128}$/.test(grant.build_id) || !isValidSha256Hex(grant.artifact_digest) ||
      !/^[\d.T:Z-]+$/.test(grant.expires_at)) return denied();
  const origin = "https://" + grant.host;
  if (!isStudioPreviewOrigin(origin, config.origins, {
    previewDomain: config.previewDomain, hostPrefix: config.previewHostPrefix, allowSameSite: config.previewAllowSameSite,
  })) return denied();
  const html = '<!doctype html><title>Private preview</title><iframe title="Game preview" ' +
    'sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" ' +
    'style="position:fixed;inset:0;width:100%;height:100%;border:0" data-preview-origin="' + origin +
    '" data-mount="' + match[1] + '" data-generation="' + match[2] + '" data-build="' + grant.build_id +
    '" data-digest="' + grant.artifact_digest + '" data-expires="' + grant.expires_at + '"></iframe>' +
    '<script src="' + STUDIO_PREVIEW_RELAY_PATH + '"></script>';
  return new Response(request.method === "HEAD" ? null : html, {headers: {
    "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "SAMEORIGIN",
    "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-robots-tag": "noindex, nofollow",
    "content-security-policy": buildStudioPreviewMountCsp(origin, config.origins, {
      previewDomain: config.previewDomain, hostPrefix: config.previewHostPrefix, allowSameSite: true,
    }),
  }});
};

export const handleStudioPreview: PreviewHandler = async ({url, request, repository, now, parentOrigin, objects}) => {
  const denied = () => new Response(null, {status: 404, headers: {"cache-control": "no-store"}});
  const match = /^\/(mount_[\w-]+)\/([1-9]\d*)\/([\w-]{43})\/(.+)$/.exec(url.pathname);
  if (!match || url.search || url.protocol !== "https:") return denied();
  const [, mountId, generation, secret, path] = match;
  if (!path || !Number.isSafeInteger(Number(generation)) || (path !== PRELUDE_PATH && !validateSafeRelativeArtifactPath(path).ok)) return denied();
  const mime = inferAllowedCloudContentType(path);
  if (!mime.ok) return denied();
  const capabilityHash = await sha256Hex(secret!);
  const challenge = path === PRELUDE_PATH ? await previewChallenge(secret!) : null;
  const lookup = repository.prepare(`SELECT g.*, b.artifact_digest, b.source_manifest_digest FROM studio_preview_grants g
    JOIN studio_projects p ON p.owner_id=g.user_id AND p.project_id=g.project_id
    JOIN users u ON u.id=g.user_id AND u.suspended_at IS NULL
    JOIN studio_builds b ON b.project_id=g.project_id AND b.build_id=g.build_id AND b.status<>'rejected'
    WHERE g.host=? AND g.capability_hash=? AND g.mount_id=? AND g.generation=?${await activeProject(repository)}`)
    .bind(url.host, capabilityHash, mountId, Number(generation));
  const row = await lookup.first();
  if (!row) return denied();
  const {artifact_digest: artifactDigest, source_manifest_digest: sourceDigest, ...fields} = row;
  if (typeof artifactDigest !== "string" || !isValidSha256Hex(artifactDigest)) return denied();
  const parsed = StudioPreviewGrantSchema.safeParse(record(fields));
  if (!parsed.success) return denied();
  const grant: StudioPreviewGrant = parsed.data;
  const allowed = () => permitsStudioPreviewRead(grant, {host: url.host, capabilityHash, parentOrigin,
    mountId: mountId!, generation: Number(generation), userId: grant.userId,
    projectId: grant.projectId, buildId: grant.buildId}, request.method, now());
  if (!allowed()) return denied();
  if (challenge) {
    // Only salted selectors enter the private frame. No design prose, keys
    // or raw project files. Missing optional observations never block play.
    let slots: string[] = [];
    if (typeof sourceDigest === "string" && request.method === "GET") {
      const ctx = {ownerId: grant.userId, objects};
      try {
        const src = await loadSource(ctx, tenant(ctx), sourceDigest);
        const design = src.manifest.files.find(f => f.path === "design-constraints.json");
        if (design && design.bytes <= 512000) {
          const raw = JSON.parse(new TextDecoder().decode(await src.read(design.path)));
          slots = await Promise.all(previewMetricSlots(raw).map(name => sha256Hex(challenge + ":" + name)));
        }
      } catch { /* Coordinates and the fixed state vocabulary still work. */ }
      const fresh = await lookup.first();
      if (!fresh || fresh.artifact_digest !== artifactDigest || fresh.revoked_at !== null ||
          fresh.source_manifest_digest !== sourceDigest || fresh.user_id !== grant.userId ||
          fresh.project_id !== grant.projectId || fresh.build_id !== grant.buildId ||
          fresh.parent_origin !== parentOrigin || fresh.expires_at !== grant.expiresAt || !allowed()) return denied();
    }
    const script = previewPrelude({parentOrigin, challenge, slots, expiresAt: grant.expiresAt, origin: url.origin,
      identity: {mountId: grant.mountId, generation: grant.generation, buildId: grant.buildId, artifactDigest}});
    return new Response(request.method === "HEAD" ? null : script, {headers: {
      "content-type": "application/javascript; charset=utf-8", "cache-control": "no-store",
    }});
  }
  const key = buildFileKey(grant.userId, grant.buildId, path);
  const object = request.method === "HEAD" ? await objects.head(key) : await objects.get(key);
  // A revoke, suspension or build rejection can also land during the R2 read.
  const fresh = object && await lookup.first();
  if (!fresh || fresh.artifact_digest !== artifactDigest || fresh.revoked_at !== null || fresh.user_id !== grant.userId || fresh.project_id !== grant.projectId
    || fresh.build_id !== grant.buildId || fresh.parent_origin !== parentOrigin || fresh.expires_at !== grant.expiresAt
    || !allowed()) return denied();
  const index = path === "index.html";
  const body = "body" in object ? object.body as ReadableStream<Uint8Array> : null;
  return new Response(index && body ? injectPreviewPrelude(body) : body, {headers: {
    "content-type": mime.value.contentType, ...index ? {} : {"content-length": String(object.size)}, "cache-control": "no-store",
  }});
};

type Receipt = StudioDiagnosticReceipt | StudioFrameCapture | RuntimeFault;

export async function evidenceGrant(ctx: StudioContext, receipt: Receipt) {
  const bound = await sql(ctx, `SELECT g.project_id,g.expires_at FROM studio_preview_grants g
    JOIN studio_projects p ON p.owner_id=g.user_id AND p.project_id=g.project_id
    JOIN users u ON u.id=p.owner_id AND u.suspended_at IS NULL
    JOIN studio_builds b ON g.project_id=b.project_id AND g.build_id=b.build_id
    JOIN studio_revisions r ON r.project_id=b.project_id AND r.revision=b.revision
    JOIN studio_jobs j ON j.project_id=b.project_id AND j.user_id=g.user_id
    WHERE g.user_id=? AND g.mount_id=? AND g.generation=? AND g.revoked_at IS NULL AND g.expires_at>?
      AND b.build_id=? AND b.revision=? AND b.artifact_digest=? AND b.status<>'rejected' AND j.job_id=?
      AND (j.job_id=r.job_id OR (j.kind='build' AND j.stage<>'review' AND j.base_revision=r.revision))
      ${"inputTrace" in receipt ? "AND j.job_id=r.job_id AND j.cancelled_at IS NULL" : ""}${await activeProject(ctx.repository)}`,
    ctx.ownerId, receipt.mountId, receipt.generation, ctx.now().toISOString(), receipt.buildId,
    receipt.revision, receipt.artifactDigest, receipt.jobId).first<{project_id: string; expires_at: string}>();
  requireStudio(bound && Date.parse(bound.expires_at) > +ctx.now() &&
    (!("projectId" in receipt) || bound.project_id === receipt.projectId), "PROJECT_FORBIDDEN", 404);
  return bound.expires_at;
}

// Device evidence has a separate namespace and no D1 attestation write path.
export async function saveDiagnostic(ctx: StudioContext, receipt: StudioDiagnosticReceipt | StudioFrameCapture,
  frame?: Uint8Array) {
  requireStudio(receipt.authority === "device_diagnostic");
  requireStudio(!frame || frame.length <= 2 * 1024 * 1024, "INVALID_SOURCE", 413);
  await evidenceGrant(ctx, receipt);
  const root = `${tenant(ctx)}/evidence/${receipt.jobId}/${receipt.revision}/${receipt.mountId}/${receipt.generation}/`;
  if ("frameDigest" in receipt) {
    requireStudio(frame && frame.length > 0 && await sha256Hex(frame) === receipt.frameDigest);
    await store(ctx, root + "frames/" + receipt.frameDigest, frame, receipt.frameDigest);
  }
  const data = encode(receipt);
  const hash = await sha256Hex(data);
  await store(ctx, root + "receipts/" + hash, data, hash);
  await evidenceGrant(ctx, receipt);
  return {digest: hash};
}

function diagnosticPath(ctx: StudioContext, projectId: string, revision: number, hash: string) {
  requireStudio(Number.isSafeInteger(revision) && revision > 0 && isValidSha256Hex(hash));
  return tenant(ctx) + "/evidence/faults/" + id(projectId) + "/" + revision + "/" + hash;
}

export async function saveRuntimeFault(ctx: StudioContext, projectId: string, input: unknown) {
  const fault = parse(RuntimeFaultSchema, input);
  requireStudio(fault.projectId === projectId && !scanTextForSecrets(fault.message).length);
  const expiresAt = await evidenceGrant(ctx, fault);
  for (const file of new Set(fault.frames.map(f => f.file))) {
    requireStudio(validateSafeRelativeArtifactPath(file).ok && !scanTextForSecrets(file).length &&
      await ctx.objects.head(buildFileKey(ctx.ownerId, fault.buildId, file)));
  }
  const data = encode({authority: "device_diagnostic", expiresAt, fault});
  const diagnosticId = await sha256Hex(data);
  const fingerprint = await sha256Hex(runtimeFaultKey(fault));
  // Conditional creates serialize concurrent submissions for this mount.
  // Each slot stores only the sequence and fingerprint, never another stack.
  const prefix = tenant(ctx) + "/evidence/mounts/" + fault.mountId + "/" + fault.generation + "/";
  const claim = encode({seq: fault.seq, fingerprint});
  for (let i = 0; i < MAX_RUNTIME_FAULTS; i++) {
    await evidenceGrant(ctx, fault);
    if (await ctx.objects.put(prefix + i, claim, {onlyIf: {etagDoesNotMatch: "*"}})) {
      await evidenceGrant(ctx, fault);
      await store(ctx, diagnosticPath(ctx, projectId, fault.revision, diagnosticId), data, diagnosticId);
      requireStudio(await evidenceGrant(ctx, fault) === expiresAt, "PREVIEW_REVOKED", 410);
      return {diagnosticId, expiresAt};
    }
    const prior = await ctx.objects.get(prefix + i);
    const priorClaim = await prior?.json<{seq: number; fingerprint: string}>();
    requireStudio(priorClaim && priorClaim.seq < fault.seq && priorClaim.fingerprint !== fingerprint,
      "COMMAND_CONFLICT", 409);
  }
  throw new StudioError("COMMAND_CONFLICT", 409);
}

export async function readBoundDiagnostic(ctx: StudioContext, projectId: string, revision: number,
  diagnosticId: string): Promise<RuntimeFault> {
  const key = diagnosticPath(ctx, projectId, revision, diagnosticId);
  const active = await sql(ctx, `SELECT 1 FROM studio_projects p JOIN users u ON u.id=p.owner_id
    WHERE p.owner_id=? AND p.project_id=? AND u.suspended_at IS NULL${await activeProject(ctx.repository)}`,
    ctx.ownerId, projectId).first();
  requireStudio(active, "PROJECT_FORBIDDEN", 404);
  const value = await readJson(ctx, key, diagnosticId);
  requireStudio(value && typeof value === "object" && "authority" in value &&
    value.authority === "device_diagnostic" && "fault" in value && "expiresAt" in value);
  const fault = parse(RuntimeFaultSchema, value.fault);
  requireStudio(fault.projectId === projectId && fault.revision === revision &&
    await evidenceGrant(ctx, fault) === value.expiresAt, "PROJECT_FORBIDDEN", 404);
  return fault;
}
