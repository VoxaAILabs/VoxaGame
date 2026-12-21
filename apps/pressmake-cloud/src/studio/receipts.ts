import { StudioCheckSchema, type StudioBuild, type StudioCheck } from "@pressmake/cloud-contract";
import { bytesToBase64Url, sha256Hex } from "../auth/pkce.js";
import type { CloudWorkerEnv } from "../env.js";
import { appendTrustedCheck, build, validateManagedPublish } from "./builds.js";
import { encode, parse, requireStudio, sql, type StudioContext } from "./core.js";
import { jobTarget, leasedJob, type StudioLease } from "./leases.js";
import { readJson, storeJson, tenant } from "./sources.js";

function decode(encoded: string) {
  const bytes = Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  requireStudio(bytesToBase64Url(bytes) === encoded, "CHECK_REQUIRED", 403);
  return bytes;
}

// The Worker holds only the public key. Sign exactly Lane G's domain-separated
// canonical bytes, excluding receiptDigest and the outer signature.
export async function verifyReceipt(value: unknown, env: CloudWorkerEnv, build: StudioBuild) {
  try {
    const { check, signature, environment, toolchainDigest, outputDigest } = value as Record<string, unknown>;
    const { receiptDigest, ...claims } = StudioCheckSchema.parse(check);
    const proof = environment as Record<string, unknown>;
    if (
      !env.STUDIO_CHECK_PUBLIC_KEY ||
      claims.checkerId !== env.STUDIO_CHECKER_ID ||
      toolchainDigest !== env.STUDIO_CHECK_TOOLCHAIN ||
      claims.policyVersion !== env.STUDIO_POLICY_VERSION ||
      claims.buildId !== build.buildId ||
      claims.artifactDigest !== build.artifactDigest ||
      claims.policyVersion !== build.policyVersion ||
      claims.result !== "passed" ||
      proof.environmentClass !== "headless_chromium" ||
      proof.browserSandboxActive !== true ||
      !["unknown", "software"].includes(String(proof.gpuBackend)) ||
      typeof outputDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(outputDigest) ||
      typeof signature !== "string" ||
      signature.length !== 86
    )
      return false;
    const bytes = new TextEncoder().encode(
      "studio-check-receipt-v1\n" + encode({ check: claims, environment, toolchainDigest, outputDigest }),
    );
    if ((await sha256Hex(bytes)) !== receiptDigest) return false;
    const key = await crypto.subtle.importKey("raw", decode(env.STUDIO_CHECK_PUBLIC_KEY), "Ed25519", false, [
      "verify",
    ]);
    return await crypto.subtle.verify("Ed25519", key, decode(signature), bytes);
  } catch {
    return false;
  }
}

export async function recordReceipt(
  ctx: StudioContext,
  env: CloudWorkerEnv,
  lease: StudioLease,
  value: unknown,
  challenge: string,
) {
  const j = await leasedJob(ctx, lease);
  const c = parse(StudioCheckSchema, (value as { check?: unknown })?.check);
  const b = await build(ctx, c.buildId);
  const target = await jobTarget(ctx, j);
  requireStudio(
    ["build", "check"].includes(j.kind) &&
      j.projectId === b.projectId &&
      (target ? target.targetRevision === b.revision && target.targetBuildId === b.buildId : j.baseRevision === b.revision) &&
      c.challengeDigest === (await sha256Hex(challenge)) &&
      (await verifyReceipt(value, env, b)),
    "CHECK_REQUIRED",
    403,
  );
  const hash = await storeJson(ctx, value);
  await leasedJob(ctx, lease);
  // Retain the signed envelope for key and policy revalidation on publication.
  await ctx.objects.put(tenant(ctx) + "/receipt/" + c.checkId, hash, { onlyIf: { etagDoesNotMatch: "*" } });
  return appendTrustedCheck(ctx, c, async (_receipt, current) => verifyReceipt(value, env, current), lease);
}

export async function latestReceipt(
  ctx: StudioContext,
  env: CloudWorkerEnv,
  b: StudioBuild,
  purpose: "boot" | "play",
  checkId?: string,
) {
  const row = await sql(
    ctx,
    `SELECT check_id,receipt_digest FROM studio_checks WHERE build_id=? AND purpose=? AND (? IS NULL OR check_id=?)
    AND result='passed' AND checker_id=? AND policy_version=? AND julianday(expires_at)>julianday(?)
    AND julianday(checked_at)<=julianday(?) AND artifact_digest=? AND authority='trusted_checker'
    ORDER BY checked_at DESC, rowid DESC LIMIT 1`,
    b.buildId,
    purpose,
    checkId ?? null,
    checkId ?? null,
    env.STUDIO_CHECKER_ID ?? "",
    env.STUDIO_POLICY_VERSION ?? "",
    ctx.now().toISOString(),
    ctx.now().toISOString(),
    b.artifactDigest,
  ).first<{ check_id: string; receipt_digest: string }>();
  if (!row) return null;
  const key = await ctx.objects.get(tenant(ctx) + "/receipt/" + row.check_id);
  requireStudio(key && key.size === 64, "CHECK_REQUIRED", 403);
  const hash = await key.text();
  const signed = (await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash)) as { check: StudioCheck };
  requireStudio(
    signed?.check?.receiptDigest === row.receipt_digest &&
      signed.check.checkId === row.check_id &&
      signed.check.purpose === purpose &&
      (await verifyReceipt(signed, env, b)),
    "CHECK_REQUIRED",
    403,
  );
  return signed.check;
}

// Legacy release rows predate the Studio columns. Only managed rows have a
// build binding. Revalidate before widening visibility or restoring a release.
export async function mayRestoreManaged(params: {
  repo: import("../storage/d1-repo.js").CloudD1Repo;
  env: CloudWorkerEnv;
  deps: import("../env.js").CloudRuntimeDeps;
  releaseId: string;
}) {
  const repository = params.repo.featureRepository();
  const r = await repository.prepare("SELECT * FROM releases WHERE release_id=?").bind(params.releaseId).first();
  if (!r) return false;
  if (!r.studio_build_id) return true;
  const ctx = { repository, objects: params.env.GAMES_BUCKET, now: params.deps.now, ownerId: String(r.author_id) };
  try {
    const b = await build(ctx, String(r.studio_build_id));
    const signed = await latestReceipt(ctx, params.env, b, "boot", String(r.studio_check_id));
    if (!signed) return false;
    await validateManagedPublish(ctx, {
      ...b,
      checkId: signed.checkId,
      artifactDigest: String(r.artifact_digest_hex),
    });
    return true;
  } catch {
    return false;
  }
}
