import {
  PlayManifestSchema, STATIC_DOMAIN, StaticClaimsSchema, StaticEnvelopeSchema, StudioBuildSchema,
  type StaticClaims, type StudioBuild,
} from "@pressmake/cloud-contract";
import { bytesToBase64Url, generateOpaqueId, sha256Hex } from "../auth/pkce.js";
import type { CloudWorkerEnv, ResolvedCloudConfig } from "../env.js";
import type { FeatureRepository } from "../storage/d1-repo.js";
import { build, sealedPlay } from "./builds.js";
import { atomic, digest, encode, parse, project, record, requireStudio, sql, StudioError, type StudioContext } from "./core.js";
import { activeLease, leaseArgs, leasedJob, type StudioLease } from "./leases.js";
import { validateOrigin } from "./sources.js";

export async function staticProject(ctx: StudioContext, env: CloudWorkerEnv, projectId: string) {
  if (env.UGC_STATIC_PUBLISH_ENABLED !== "1" || env.UGC_SIGNED_PROJECT_IDS?.split(",").some(s => s.trim() === projectId)) return false;
  // Pin every existing signed or desktop lineage, independently of names or current expiry.
  return !await sql(ctx, `SELECT 1 FROM releases WHERE author_id=? AND project_key=? AND channel<>'static' LIMIT 1`,
    ctx.ownerId, projectId).first();
}

function decode(s: string) {
  const bytes = Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), ch => ch.charCodeAt(0));
  requireStudio(bytesToBase64Url(bytes) === s);
  return bytes;
}

type Trust = ResolvedCloudConfig["staticTrust"];
async function verify(trust: Trust, b: StudioBuild, owner: string, claims: StaticClaims,
  signature: string, hash: string, now: Date) {
  const bytes = new TextEncoder().encode(STATIC_DOMAIN + encode(claims));
  requireStudio(trust.publicKey && trust.issuer === claims.issuerKid && trust.policy === claims.policyVersion &&
    trust.compiler === b.compilerDigest && b.kind === "formal" && b.status !== "rejected" &&
    claims.ownerId === owner && claims.projectId === b.projectId && claims.revision === b.revision &&
    claims.studioBuildId === b.buildId && claims.artifactDigest === b.artifactDigest &&
    claims.sourceDigest === b.sourceManifestDigest && claims.sdkVersion === b.runtimeVersion &&
    claims.compilerDigest === b.compilerDigest && claims.dependencyLock === b.dependencyLock &&
    claims.overlayDigest === b.overlayDigest && claims.publishConfigDigest === b.publishConfigDigest &&
    claims.policyVersion === b.policyVersion && Date.parse(claims.checkedAt) <= +now &&
    await sha256Hex(bytes) === hash, "CHECK_REQUIRED", 403);
  const key = await crypto.subtle.importKey("raw", decode(trust.publicKey), "Ed25519", false, ["verify"]);
  requireStudio(await crypto.subtle.verify("Ed25519", key, decode(signature), bytes), "CHECK_REQUIRED", 403);
}

export function staticChallenge(lease: StudioLease, b: StudioBuild, manifestDigest: string) {
  return digest([STATIC_DOMAIN, lease.jobId, lease.generation, lease.leaseOwner, b.buildId, b.policyVersion, manifestDigest]);
}

export async function recordStatic(ctx: StudioContext, config: ResolvedCloudConfig, lease: StudioLease, value: unknown) {
  const j = await leasedJob(ctx, lease);
  const {claims: a, signature, signatureDigest} = parse(StaticEnvelopeSchema, value);
  const b = await build(ctx, a.studioBuildId);
  requireStudio(j.kind === "build" && j.projectId === b.projectId && j.baseRevision === b.revision &&
    a.manifestDigest === await digest(await sealedPlay(ctx, b)) &&
    a.challengeDigest === await sha256Hex(await staticChallenge(lease, b, a.manifestDigest)), "CHECK_REQUIRED", 403);
  const p = await project(ctx, j.projectId);
  if (p.source) await validateOrigin(ctx, p.source);
  await verify(config.staticTrust, b, ctx.ownerId, a, signature, signatureDigest, ctx.now());
  const attestation = generateOpaqueId("static");
  await atomic(ctx, "CHECK_REQUIRED", sql(ctx, `INSERT INTO studio_static_attestations
    (attestation_id,owner_id,project_id,revision,studio_build_id,source_digest,artifact_digest,manifest_digest,
     sdk_version,scanner_version,policy_version,issuer_kid,checked_at,result,signature,challenge_digest,signature_digest)
    SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? FROM studio_jobs WHERE ` + activeLease,
    attestation, a.ownerId, a.projectId, a.revision, a.studioBuildId, a.sourceDigest, a.artifactDigest,
    a.manifestDigest, a.sdkVersion, a.scannerVersion, a.policyVersion, a.issuerKid, a.checkedAt, a.result,
    signature, a.challengeDigest, signatureDigest, ...leaseArgs(ctx, lease)));
  return attestation;
}

async function verifiedId(trust: Trust, b: StudioBuild, owner: string, row: Record<string, unknown>, now: Date) {
  const {signature, signatureDigest, attestationId, ...claims} = record(row);
  const a = parse(StaticClaimsSchema, {...claims, compilerDigest: b.compilerDigest,
    dependencyLock: b.dependencyLock, overlayDigest: b.overlayDigest, publishConfigDigest: b.publishConfigDigest});
  await verify(trust, b, owner, a, String(signature), String(signatureDigest), now);
  return String(attestationId);
}

export async function staticProof(ctx: StudioContext, config: ResolvedCloudConfig, b: StudioBuild, expected?: string) {
  requireStudio(config.ugcOrigins && config.ugcStaticEnabled, "CHECK_UNAVAILABLE", 503);
  const row = await sql(ctx, `SELECT * FROM studio_valid_static WHERE owner_id=? AND studio_build_id=?
    AND manifest_digest=? AND (? IS NULL OR attestation_id=?) ORDER BY checked_at DESC LIMIT 1`,
    ctx.ownerId, b.buildId, await digest(await sealedPlay(ctx, b)), expected ?? null, expected ?? null).first();
  requireStudio(row, "CHECK_REQUIRED", 403);
  return verifiedId(config.staticTrust, b, ctx.ownerId, row, ctx.now());
}

export interface LivePublication {
  release_id: string; cover_bytes: number; project_key: string; generation: number; title: string; author_name: string;
  author_id: string; manifest_digest: string; manifest_json: string; attestation_id: string;
  artifact_digest_hex: string; cover_extension: "webp" | "png" | "jpg"; cover_digest: string; entry: string;
}

export async function liveStatic(repo: FeatureRepository, config: ResolvedCloudConfig, releaseId: string, now: Date) {
  if (!config.ugcStaticEnabled || !config.ugcOrigins || !config.staticTrust.review) return null;
  try {
    const item = await repo.prepare("SELECT * FROM ugc_live_publications WHERE release_id=? AND review_version=?")
      .bind(releaseId, config.staticTrust.review).first<LivePublication>();
    if (!item || await sha256Hex(item.manifest_json) !== item.manifest_digest) return null;
    const manifest = PlayManifestSchema.parse(JSON.parse(item.manifest_json));
    const proof = await repo.prepare("SELECT * FROM studio_valid_static WHERE attestation_id=?")
      .bind(item.attestation_id).first();
    if (!proof || manifest.projectId !== item.project_key || manifest.entry !== item.entry) return null;
    const row = await repo.prepare("SELECT * FROM studio_builds WHERE build_id=?").bind(proof.studio_build_id).first();
    if (!row) return null;
    await verifiedId(config.staticTrust, StudioBuildSchema.parse(record(row)), item.author_id, proof, now);
    return item;
  } catch { return null; }
}

// The trusted binding reviews the exact bytes, title, author and seal. It must
// decode within budget, reject blank/duplicate imagery and approve only stripped
// single-frame covers. A missing or unavailable reviewer cannot issue a link.
export async function reviewStatic(ctx: StudioContext, env: CloudWorkerEnv, b: StudioBuild,
  title: string, cover: {data: Uint8Array; hash: string}, recommend = false) {
  const author = await sql(ctx, "SELECT display_name FROM users WHERE id=? AND suspended_at IS NULL", ctx.ownerId)
    .first<string>("display_name");
  requireStudio(author, "PROJECT_FORBIDDEN", 403);
  const version = env.UGC_REVIEW_VERSION;
  try {
    if (!env.UGC_MODERATION || !version) throw Error();
    const input = {author, owner: ctx.ownerId, title, version, buildId: b.buildId,
      recommend, artifactDigest: b.artifactDigest, coverDigest: cover.hash, usage: "poster"};
    const response = await env.UGC_MODERATION.fetch(new Request("https://moderation.internal/review", {
      method: "POST", body: new Uint8Array(cover.data), signal: AbortSignal.timeout(5000),
      headers: {"x-review-input": bytesToBase64Url(new TextEncoder().encode(encode(input)))},
    }));
    if (!response.ok) throw Error();
    const decision = await response.json() as {state: string; digest: string; coverCluster?: string; templateCluster?: string; authorCluster?: string};
    if (decision.digest !== await digest(input)) throw Error();
    if (decision.state === "rejected") throw new StudioError("INVALID_SOURCE", 422);
    if (decision.state !== "approved") throw Error();
    // Only the trusted reviewer can assign perceptual, clone and abuse clusters.
    // Older reviewers can still approve shares, without opening trial inventory.
    const {coverCluster,templateCluster,authorCluster} = decision;
    const clusters = recommend && coverCluster && templateCluster && authorCluster &&
      [coverCluster,templateCluster,authorCluster].every(x=>/^[a-zA-Z0-9_-]{1,128}$/.test(x))
      ? {coverCluster,templateCluster,authorCluster} : null;
    return {author, version, recommend, clusters};
  } catch (error) {
    if (error instanceof StudioError) throw error;
    throw new StudioError("REVIEW_PENDING", 503);
  }
}
