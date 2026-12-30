import { PlayManifestSchema, PublishSchema, scanTextForSecrets, validateCoverImageBytes, type Publish } from "@pressmake/cloud-contract";
import { sha256Hex } from "../auth/pkce.js";
import type { CloudWorkerEnv } from "../env.js";
import { featureRequest } from "../feature-routes.js";
import { jsonFail, jsonOk, readJsonBody } from "../http-utils.js";
import { approvedLicense, remixSource } from "../play/remix.js";
import { handleCommitPublishSession, handleCreatePublishSession } from "../services/publish-service.js";
import { build, buildFileKey, sealedPlay, validateManagedPublish } from "./builds.js";
import { id, parse, requireStudio, sql, StudioError, type StudioContext } from "./core.js";
import { ownerMismatch, privateResponse, studioFailure, type StudioAdapters } from "./index.js";
import { reviewStatic, staticProject, staticProof } from "./static.js";
import { inspect } from "./covers.js";
import { preparePublish, published } from "./publish-intent.js";
import { latestReceipt, trustDigest } from "./receipts.js";
import { loadSource, readVerified, sealCatalogSource, tenant } from "./sources.js";

type ParametersForPublish = Parameters<typeof featureRequest>[0] &
  Pick<Parameters<typeof handleCommitPublishSession>[0], "r2"> & { env: CloudWorkerEnv };

export async function publish(params: ParametersForPublish, projectId?: string, adapters: StudioAdapters = {}) {
  return privateResponse(await execute(params, projectId, adapters));
}

async function execute(params: ParametersForPublish, projectKey: string | undefined, adapters: StudioAdapters) {
  const req = featureRequest(params);
  const auth = await req.authenticate();
  if (auth.kind === "suspended") return jsonFail("ACCOUNT_SUSPENDED", "Account suspended");
  if (auth.kind !== "authenticated") return jsonFail("UNAUTHORIZED", "Sign in to Studio");
  const ctx: StudioContext = { ...req, adapters, ownerId: auth.session.user.id };
  if (ownerMismatch(req.request, ctx.ownerId)) return studioFailure(new StudioError("PROJECT_FORBIDDEN", 403));
  if (req.request.method === "GET") {
    try {
      const b = await build(ctx, id(req.url.searchParams.get("buildId")));
      requireStudio(b.projectId === projectKey, "PROJECT_FORBIDDEN", 404);
      const eligible = b.kind === "formal" && b.status === "verified" && b.policyVersion === params.env.STUDIO_POLICY_VERSION &&
        !await staticProject(ctx, params.env, projectKey) && !!await approvedLicense(ctx, b.sourceManifestDigest);
      if (!eligible) return jsonOk({eligible: false, defaultOn: false});
      // Only a new publication or a still-live grant defaults to sharing a copy.
      const previous = await sql(ctx, `SELECT release_id FROM releases WHERE author_id=? AND project_key=?
        AND is_project_latest=1`, ctx.ownerId, projectKey).first<string>("release_id");
      return jsonOk({eligible, defaultOn: !previous || !!await remixSource(ctx, previous)});
    } catch (error) {
      if (error instanceof StudioError) return studioFailure(error);
      return studioFailure(new StudioError("CHECK_UNAVAILABLE", 503));
    }
  }
  const body = await readJsonBody(req.request);
  if (!body.ok) return body.response;
  let replayKey: string | undefined;
  const portal = req.config.origins.portalOrigin;
  // The old publish-intent result is also used for replay. Always project
  // live device states from the same release, including for a lost reply.
  const deviceResult = async (result: NonNullable<Awaited<ReturnType<typeof published>>>) => {
    if (result.channel === "static") return jsonOk(result);
    const states = await sql(ctx, `SELECT d.device_profile AS deviceProfile,
      CASE WHEN d.eligibility IN ('rejected','revoked') OR v.release_id IS NULL THEN 'blocked'
        WHEN d.eligibility IN ('eligible','featured') AND julianday(c.expires_at)>julianday(?)
          AND c.checker_id=? AND c.policy_version=? AND d.trust_digest=? THEN 'eligible' ELSE 'pending' END AS status
      FROM play_profile_checks d LEFT JOIN play_public_builds v USING(release_id,artifact_digest)
      LEFT JOIN studio_checks c ON c.check_id=d.check_id WHERE d.release_id=? ORDER BY d.device_profile`,
      ctx.now().toISOString(),params.env.STUDIO_CHECKER_ID ?? "",params.env.STUDIO_POLICY_VERSION ?? "",
      await trustDigest(params.env),result.releaseId).all();
    return jsonOk({...result,feed: states.results});
  };
  try {
    const v2: Publish | undefined = projectKey ? parse(PublishSchema, body.value) : undefined;
    const input = (v2 ?? body.value) as Record<string, unknown>;
    requireStudio(input && typeof input.title === "string" && !scanTextForSecrets(input.title).length);
    const projectId = id(projectKey ?? input.projectId);
    if (!v2) requireStudio(!await staticProject(ctx, params.env, projectId), "CHECK_REQUIRED", 403);
    const revision = Number(input.revision);
    const prepared = v2 ? await preparePublish(ctx, params.env, portal, projectId, v2) : undefined;
    if (prepared?.replay) return deviceResult(prepared.replay);
    if (prepared?.progress) return jsonOk(prepared.progress, {status: 202});
    replayKey = prepared?.key;
    const buildId = prepared?.b.buildId ?? input.buildId ?? await sql(ctx,
      `SELECT b.build_id FROM studio_builds b JOIN studio_projects p USING(project_id)
      WHERE p.owner_id=? AND p.archived_at IS NULL AND b.project_id=? AND b.revision=? AND b.kind='formal'
      AND b.status='verified' AND b.policy_version=? ORDER BY b.rowid DESC LIMIT 1`,
      ctx.ownerId, projectId, revision, params.env.STUDIO_POLICY_VERSION ?? "").first<string>("build_id");
    requireStudio(buildId, "CHECK_REQUIRED", 403);
    const b = prepared?.b ?? await build(ctx, id(buildId));
    const staticId = prepared?.staticId;
    const boot = staticId ? null : prepared?.boot ?? await latestReceipt(ctx, params.env, b, "boot");
    requireStudio(boot || staticId, "CHECK_REQUIRED", 403);
    const binding = { ...b, projectId, revision, checkId: boot?.checkId ?? null,
      ...(staticId ? {staticAttestationId: staticId} : {}) };
    const { manifest, remixedFromReleaseId } = await validateManagedPublish(ctx, binding);
    if (remixedFromReleaseId) requireStudio(await remixSource(ctx, remixedFromReleaseId), "REMIX_REVOKED", 403);
    const play = await sealedPlay(ctx, b);
    requireStudio(!scanTextForSecrets(JSON.stringify(play)).length);
    const bytes = (file: (typeof manifest.files)[number]) =>
      readVerified(ctx, buildFileKey(ctx.ownerId, b.buildId, file.path), file.sha256Hex, file.bytes);
    let cover;
    if (v2?.coverId) {
      const hash = v2.coverId;
      const data = await adapters.readBoundCover?.(ctx, {projectId, revision, buildId: b.buildId, coverId: hash});
      const image = data && validateCoverImageBytes(data);
      if (!data || !image?.ok || image.value.width * 9 !== image.value.height * 16 || (await sha256Hex(data)) !== hash)
        throw new StudioError("COVER_REQUIRED", 422, {action: "capture"});
      cover = {data, hash, ...image.value};
    }
    if (!v2) for (const f of [...manifest.files]
      .filter((f) => f.contentType.startsWith("image/"))
      .sort((x, y) => y.bytes - x.bytes)) {
      const data = await bytes(f);
      const result = validateCoverImageBytes(data);
      if (result.ok) {
        cover = { data, hash: f.sha256Hex, ...result.value };
        break;
      }
    }
    if (staticId && !cover) throw new StudioError("COVER_REQUIRED", 422, {action: "capture"});
    if (staticId && cover) await inspect(cover.data);
    const review = staticId && cover ? await reviewStatic(ctx, params.env, b, String(input.title), cover, v2?.recommend) : null;
    requireStudio(!staticId || !input.allowRemix, "REMIX_REVOKED", 403);
    // Opt-in never grants access to the private tenant tree. A separate
    // catalog reviewer must have approved this exact snapshot and license.
    const license = input.allowRemix === true ? await approvedLicense(ctx, b.sourceManifestDigest) : null;
    if (input.allowRemix === true) requireStudio(license, "REMIX_REVOKED", 403);
    const managed = {
      buildId: b.buildId,
      checkId: binding.checkId,
      ...(staticId ? {staticAttestationId: staticId} : {}),
      sourceDigest: license ? b.sourceManifestDigest : null,
      license: license ?? null,
    };
    const headers = new Headers(req.request.headers);
    headers.delete("content-length");
    const request = (value: unknown) =>
      new Request(req.url, { method: "POST", headers, body: JSON.stringify(value) });
    const created = await handleCreatePublishSession({
      ...params,
      managed,
      request: request({
        manifest,
        ...(v2?.expectedLatestReleaseId === null ? {expectedProjectAbsent: true} : {}),
        metadata: {
          title: input.title,
          description: "",
          tags: [],
          visibility: staticId ? "unlisted" : "public",
          projectKey: projectId,
          idempotencyKey: replayKey ?? "studio:" + (await sha256Hex(id(input.commandId))),
          ...(v2?.expectedLatestReleaseId ? {expectedLatestReleaseId: v2.expectedLatestReleaseId} : {}),
          allowRemix: !!license,
          ...(remixedFromReleaseId ? { remixedFromReleaseId } : {}),
        },
        ...(cover ? { cover: { bytes: cover.bytes, sha256Hex: cover.hash, contentType: cover.mimeType } } : {}),
      }),
    });
    const response = async (result: Response, releaseId?: string) => {
      if (!replayKey) return result.ok ? jsonOk({releaseId}) : result;
      const release = await published(ctx, portal, projectId, replayKey, params.env);
      if (release) return deviceResult(release);
      if (result.ok) throw new StudioError("CHECK_UNAVAILABLE", 503);
      const {error} = await result.json() as {error: {code: string; message: string; retryable: boolean}};
      return Response.json({ok: false, error: {code: error.code, message: error.message,
        retryable: error.retryable || error.code === "PUBLISH_COMMIT_IN_PROGRESS",
        ...(error.code === "REVISION_CONFLICT" ? {action: "reload"} : {})}}, {status: result.status});
    };
    if (!created.ok) return response(created);
    const {
      data: { sessionId, releaseId, alreadyCommitted },
    } = (await created.json()) as {
      data: { sessionId: string; releaseId: string; alreadyCommitted?: boolean };
    };
    if (alreadyCommitted) return response(created, releaseId);
    const session = await params.repo.getPublishSession(sessionId);
    requireStudio(session?.studio_build_id === b.buildId && session.studio_check_id === binding.checkId &&
      session.static_attestation_id === (staticId ?? null));
    // Bound staging memory as well as concurrency. Signed publishes retain
    // their original serial path. Wait for the whole chunk before retrying.
    for (let i = 0; i < manifest.files.length;) {
      const start = i;
      let size = manifest.files[i++]!.bytes;
      while (staticId && i < manifest.files.length && i - start < 3 &&
          size + manifest.files[i]!.bytes <= 8 * 1024 * 1024) size += manifest.files[i++]!.bytes;
      const chunk = await Promise.allSettled(manifest.files.slice(start, i).map(async f =>
        params.r2.putStagingFile({sessionId, relPath: f.path, body: await bytes(f),
          sha256Hex: f.sha256Hex, contentType: f.contentType})));
      for (const item of chunk) if (item.status === "rejected") throw item.reason;
    }
    const nowIso = ctx.now().toISOString();
    await sql(
      ctx,
      "UPDATE publish_session_files SET uploaded=1,uploaded_at=? WHERE session_id=?",
      nowIso,
      sessionId,
    ).run();
    if (cover) {
      await params.r2.putStagingCover({
        sessionId,
        extension: cover.extension,
        body: cover.data,
        sha256Hex: cover.hash,
        contentType: cover.mimeType,
      });
      requireStudio(
        await params.repo.markPublishSessionCoverUploaded({
          sessionId,
          nowIso,
          extension: cover.extension,
          width: cover.width,
          height: cover.height,
        }),
      );
    }
    if (license) {
      const source = await loadSource(ctx, tenant(ctx), b.sourceManifestDigest);
      requireStudio((await sealCatalogSource(ctx, { releaseId }, source)) === b.sourceManifestDigest);
    }
    const profiles = ["desktop_pointer", "touch_portrait", "touch_landscape"] as const;
    const devices = [];
    let receipt = null;
    for (const profile of profiles) {
      const supported = profile === "desktop_pointer" || (play.viewportMode !== "landscape" &&
        profile === "touch_portrait" && play.inputCapabilities.some(g => g.devices.every(d => d === "touch")));
      let check = null;
      if (cover && !staticId) {
        try {
          check = await latestReceipt(ctx, params.env, b, "play", undefined, profile);
        } catch (error) {
          if (!(error instanceof StudioError) || !["CHECK_REQUIRED", "INVALID_SOURCE"].includes(error.code)) throw error;
        }
      }
      if (check || (cover && supported)) devices.push({profile, checkId: check?.checkId ?? null});
      receipt ??= check;
    }
    const m = parse(PlayManifestSchema, {
      ...play,
      projectId,
      releaseId,
      splash: { ...play.splash, ...(cover ? { poster: { digest: cover.hash, extension: cover.extension } } : {}) },
      remix: {
        allowed: !!license,
        editableSnapshot: !!license,
        ...(remixedFromReleaseId ? { sourceReleaseId: remixedFromReleaseId } : {}),
      },
    });
    await validateManagedPublish(ctx, binding);
    const result = await handleCommitPublishSession({
      ...params,
      request: request({}),
      sessionId,
      play: { ...(review ? {staticReview: review} : {}), manifest: m, manifestDigest: await sha256Hex(JSON.stringify(m)), receipt, devices, trustDigest: await trustDigest(params.env),
        workspace: {revision, ...(v2 && prepared ? {metadataVersion: v2.ifMetadataVersion,
          currentRevision: prepared.baseRevision, coverDigest: v2.coverId ?? null} : {})} },
      revalidateStudio: async () => {
        if (staticId) await staticProof(ctx, req.config, b, staticId);
        else requireStudio(boot && await latestReceipt(ctx, params.env, b, "boot", boot.checkId), "CHECK_REQUIRED", 403);
        if (license) requireStudio(await approvedLicense(ctx, b.sourceManifestDigest) === license, "REMIX_REVOKED", 403);
        if (remixedFromReleaseId) requireStudio(await remixSource(ctx, remixedFromReleaseId), "REMIX_REVOKED", 403);
        await validateManagedPublish(ctx, binding);
      },
    });
    return response(result, releaseId);
  } catch (error) {
    if (projectKey && replayKey) {
      const release = await published(ctx, portal, projectKey, replayKey, params.env);
      if (release) return deviceResult(release);
    }
    if (error instanceof StudioError) {
      if (error.code === "REVIEW_PENDING") return Response.json({ok:false,
        error:{code:error.code, message:"Review is pending. Try again later.",retryable:true}}, {status:503});
      return studioFailure(error);
    }
    if (projectKey) return studioFailure(new StudioError("CHECK_UNAVAILABLE", 503, {action: "retry_check"}));
    throw error;
  }
}
