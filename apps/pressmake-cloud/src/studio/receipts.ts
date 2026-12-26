import { StudioCheckSchema, type StudioBuild, type StudioCheck, type CheckResult } from "@pressmake/cloud-contract";
import { RuleObservationSchema } from "@pressmake/cloud-contract/studio/device-rule";
import { bytesToBase64Url, sha256Hex } from "../auth/pkce.js";
import { staticProof, reviewStatic } from "./static.js";
import { releaseCoverKey } from "../storage/r2-store.js";
import { inspect } from "./covers.js";
import { resolveCloudConfig, type CloudWorkerEnv } from "../env.js";
import { appendTrustedCheck, build, validateManagedPublish } from "./builds.js";
import { atomic, digest, encode, parse, requireStudio, sql, type StudioContext } from "./core.js";
import { jobTarget, leasedJob, type StudioLease } from "./leases.js";
import { readJson, readObservation, readVerified, storeJson, tenant } from "./sources.js";

function decode(encoded: string) {
  const bytes = Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  requireStudio(bytesToBase64Url(bytes) === encoded, "CHECK_REQUIRED", 403);
  return bytes;
}

// The Worker holds only the public key. Sign exactly Lane G's domain-separated
// canonical bytes, excluding receiptDigest and the outer signature.
export type CheckerTrust = Pick<CloudWorkerEnv, "STUDIO_CHECK_PUBLIC_KEY" | "STUDIO_CHECKER_ID" |
  "STUDIO_POLICY_VERSION" | "STUDIO_CHECK_TOOLCHAIN" | "PLAY_LEGACY_RENEWAL_ENABLED">;

// Play handlers receive only verification material, never the supervisor
// credential or the rest of the Worker environment.
export function checkerTrust(env: CheckerTrust): CheckerTrust {
  return {
    STUDIO_CHECKER_ID: env.STUDIO_CHECKER_ID ?? "",
    STUDIO_CHECK_TOOLCHAIN: env.STUDIO_CHECK_TOOLCHAIN ?? "",
    STUDIO_CHECK_PUBLIC_KEY: env.STUDIO_CHECK_PUBLIC_KEY ?? "",
    STUDIO_POLICY_VERSION: env.STUDIO_POLICY_VERSION ?? "",
  };
}

export function trustDigest(env: CheckerTrust) {
  return digest([env.STUDIO_CHECK_PUBLIC_KEY ?? "", env.STUDIO_CHECKER_ID ?? "",
    env.STUDIO_POLICY_VERSION ?? "", env.STUDIO_CHECK_TOOLCHAIN ?? ""]);
}

export async function verifyReceipt(value: unknown, env: CheckerTrust,
  build: Pick<StudioBuild, "buildId" | "artifactDigest" | "policyVersion">, expected: "passed" | "failed" = "passed") {
  try {
    const { check, signature, environment, toolchainDigest, outputDigest } = value as Record<string, unknown>;
    const { receiptDigest, ...claims } = StudioCheckSchema.parse(check);
    const proof = environment as Record<string, unknown>;
    if (
      !env.STUDIO_CHECK_PUBLIC_KEY || !env.STUDIO_CHECK_TOOLCHAIN ||
      claims.checkerId !== env.STUDIO_CHECKER_ID ||
      toolchainDigest !== env.STUDIO_CHECK_TOOLCHAIN ||
      claims.policyVersion !== env.STUDIO_POLICY_VERSION ||
      claims.buildId !== build.buildId ||
      claims.artifactDigest !== build.artifactDigest ||
      claims.policyVersion !== build.policyVersion ||
      claims.result !== expected ||
      Date.parse(claims.expiresAt) - Date.parse(claims.checkedAt) > 86_400_000 ||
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
    (["build", "check"].includes(j.kind) || (j.kind === "publish" && !!target)) &&
      j.projectId === b.projectId &&
      (target ? target.targetRevision === b.revision && target.targetBuildId === b.buildId : j.baseRevision === b.revision) &&
      c.challengeDigest === (await sha256Hex(challenge)) &&
      (await verifyReceipt(value, env, b, c.result === "failed" ? "failed" : "passed")),
    "CHECK_REQUIRED",
    403,
  );
  const hash = await storeJson(ctx, value);
  await leasedJob(ctx, lease);
  // Retain the signed envelope for key and policy revalidation on publication.
  await ctx.objects.put(tenant(ctx) + "/receipt/" + c.checkId, hash, { onlyIf: { etagDoesNotMatch: "*" } });
  return appendTrustedCheck(ctx, c, async (_receipt, current) => verifyReceipt(value, env, current, c.result === "failed" ? "failed" : "passed"), lease);
}

// Only a signed observation on this exact lease may become a paid repair option.
// A timeout, missing proof or an older run's diagnostic is not evidence.
export async function deviceReceipt(ctx: StudioContext, env: CheckerTrust, b: StudioBuild,
  check: CheckResult, challenge: string) {
  const row = await sql(ctx, `SELECT check_id,receipt_digest,challenge_digest,result FROM studio_checks
    WHERE build_id=? AND purpose='play' AND device_profile=? AND authority='trusted_checker'
      AND artifact_digest=? AND policy_version=? AND julianday(expires_at)>julianday(?)
    ORDER BY rowid DESC LIMIT 1`, b.buildId, check.profile, b.artifactDigest, b.policyVersion, ctx.now().toISOString())
    .first<{check_id: string; receipt_digest: string; challenge_digest: string; result: string}>();
  if (!row || check.result === "unverifiable" || row.result !== check.result ||
      row.challenge_digest !== await sha256Hex(challenge)) return;
  const key = await ctx.objects.get(tenant(ctx) + "/receipt/" + row.check_id);
  if (!key || key.size !== 64) return;
  const hash = await key.text();
  const signed = await readObservation(ctx, hash) as
    {check: StudioCheck; environment: {failureReason?: string; rule?: unknown}} | undefined;
  if (signed?.check?.receiptDigest === row.receipt_digest && signed.check.checkId === row.check_id &&
    signed.check.purpose === "play" && signed.check.deviceProfile === check.profile &&
    signed.check.challengeDigest === row.challenge_digest && signed.environment?.failureReason === (check.reason ?? undefined) &&
    await verifyReceipt(signed, env, b, check.result))
    return {id: row.check_id, rule: RuleObservationSchema.safeParse(signed.environment.rule).data};
}

export async function latestReceipt(
  ctx: StudioContext,
  env: CheckerTrust,
  b: Pick<StudioBuild, "buildId" | "artifactDigest" | "policyVersion">,
  purpose: StudioCheck["purpose"],
  checkId?: string,
  deviceProfile: string | undefined = purpose === "boot" ? "desktop_pointer" : undefined,
) {
  const row = await sql(
    ctx,
    `SELECT check_id,receipt_digest FROM studio_checks WHERE build_id=? AND purpose=? AND (? IS NULL OR check_id=?)
    AND (? IS NULL OR device_profile=?) AND result='passed' AND checker_id=? AND policy_version=? AND julianday(expires_at)>julianday(?)
    AND julianday(checked_at)<=julianday(?) AND artifact_digest=? AND authority='trusted_checker'
    AND NOT EXISTS (SELECT 1 FROM studio_checks newer WHERE newer.build_id=studio_checks.build_id
      AND newer.purpose=studio_checks.purpose AND newer.device_profile=studio_checks.device_profile
      AND newer.result='failed' AND newer.rowid>studio_checks.rowid)
    ORDER BY checked_at DESC, rowid DESC LIMIT 1`,
    b.buildId,
    purpose,
    checkId ?? null,
    checkId ?? null,
    deviceProfile ?? null,
    deviceProfile ?? null,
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
      signed.check.purpose === purpose && (!deviceProfile || signed.check.deviceProfile === deviceProfile) &&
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
    if (r.channel === "static") {
      if (r.status === "active" || r.is_project_latest !== 1 || r.assets_purged || r.description || r.tags_json !== "[]")
        return false;
      const attestation = await staticProof(ctx, resolveCloudConfig(params.env), b, String(r.static_attestation_id));
      await validateManagedPublish(ctx, {...b, checkId: null, staticAttestationId: attestation});
      const u = await sql(ctx, "SELECT * FROM ugc_publications WHERE release_id=? AND review_state='pending'",
        params.releaseId).first();
      if (!u) return false;
      const hash = String(u.cover_digest);
      const data = await readVerified(ctx, releaseCoverKey(params.releaseId, r.cover_extension as "webp"|"jpg"|"png"), hash);
      await inspect(data);
      const review = await reviewStatic(ctx, params.env, b, String(r.title), {hash, data});
      const result = await sql(ctx, `UPDATE ugc_publications SET title=?,author_name=?,review_version=?,opted_in=0,review_state='approved'
        WHERE release_id=? AND review_state='pending' AND generation=? AND attestation_id=?
        AND EXISTS (SELECT 1 FROM users WHERE id=? AND suspended_at IS NULL AND display_name=?)`,
        r.title, review.author, review.version, params.releaseId, u.generation, attestation, ctx.ownerId, review.author).run();
      return (result.meta.changes ?? 0) > 0;
    }
    // Use the latest verified boot on this exact seal. The original
    // evidence remains immutable and the publication session must agree.
    const signed = await latestReceipt(ctx, params.env, b, "boot", undefined, "desktop_pointer");
    if (!signed) return false;
    await validateManagedPublish(ctx, {
      ...b,
      checkId: signed.checkId,
      artifactDigest: String(r.artifact_digest_hex),
    });
    if (signed.checkId !== r.studio_check_id) {
      const args = [signed.checkId, params.releaseId, ctx.ownerId, b.buildId, r.studio_check_id, b.artifactDigest];
      await atomic(ctx, "CHECK_REQUIRED",
        sql(ctx, `UPDATE publish_sessions SET original_studio_check_id=COALESCE(original_studio_check_id,studio_check_id),
          studio_check_id=? WHERE release_id=? AND user_id=? AND studio_build_id=? AND studio_check_id=?
            AND artifact_digest_hex=? AND status='committed'`, ...args),
        sql(ctx, `UPDATE releases SET studio_check_id=? WHERE release_id=? AND author_id=? AND studio_build_id=?
          AND studio_check_id=? AND artifact_digest_hex=? AND assets_purged=0 AND status=? AND visibility=?`,
          ...args, r.status, r.visibility));
    }
    return true;
  } catch {
    return false;
  }
}
