import { PlayManifestSchema, scanTextForSecrets, validateCoverImageBytes } from "@pressmake/cloud-contract";
import { sha256Hex } from "../auth/pkce.js";
import type { CloudWorkerEnv } from "../env.js";
import { featureRequest } from "../feature-routes.js";
import { jsonFail, jsonOk, readJsonBody } from "../http-utils.js";
import { handleCommitPublishSession, handleCreatePublishSession } from "../services/publish-service.js";
import { build, buildFileKey, validateManagedPublish } from "./builds.js";
import { id, parse, requireStudio, sql, StudioError, type StudioContext } from "./core.js";
import { latestReceipt } from "./receipts.js";
import { loadSource, readJson, readVerified, sealCatalogSource, tenant } from "./sources.js";

type ParametersForPublish = Parameters<typeof featureRequest>[0] &
  Pick<Parameters<typeof handleCommitPublishSession>[0], "r2"> & { env: CloudWorkerEnv };

export async function publish(params: ParametersForPublish) {
  const req = featureRequest(params);
  const auth = await req.authenticate();
  if (auth.kind !== "authenticated") return jsonFail("UNAUTHORIZED", "Sign in to Studio");
  const ctx: StudioContext = { ...req, ownerId: auth.session.user.id };
  const body = await readJsonBody(req.request);
  if (!body.ok) return body.response;
  try {
    const input = body.value as Record<string, unknown>;
    requireStudio(input && typeof input.title === "string" && !scanTextForSecrets(input.title).length);
    const projectId = id(input.projectId);
    const revision = Number(input.revision);
    const buildId =
      input.buildId ??
      (await sql(
        ctx,
        `SELECT b.build_id FROM studio_builds b JOIN studio_projects p USING(project_id)
      WHERE p.owner_id=? AND b.project_id=? AND b.revision=? AND b.kind='formal' AND b.status='verified'
      AND b.policy_version=? ORDER BY b.rowid DESC LIMIT 1`,
        ctx.ownerId,
        projectId,
        revision,
        params.env.STUDIO_POLICY_VERSION ?? "",
      ).first<string>("build_id"));
    requireStudio(buildId, "CHECK_REQUIRED", 403);
    const b = await build(ctx, id(buildId));
    const boot = await latestReceipt(ctx, params.env, b, "boot");
    requireStudio(boot, "CHECK_REQUIRED", 403);
    const binding = { ...b, projectId, revision, checkId: boot.checkId };
    const { manifest, remixedFromReleaseId } = await validateManagedPublish(ctx, binding);
    const pointer = await ctx.objects.get(tenant(ctx) + "/build/" + b.buildId + "/play");
    requireStudio(pointer && pointer.size === 64);
    const hash = await pointer.text();
    const play = parse(PlayManifestSchema, await readJson(ctx, tenant(ctx) + "/cas/" + hash, hash));
    requireStudio(
      play.artifactDigest === b.artifactDigest &&
        play.engine === manifest.engineId &&
        play.runtimeVersion === b.runtimeVersion &&
        !scanTextForSecrets(JSON.stringify(play)).length,
    );
    const graph = new Map(play.files.map((f) => [f.path, f]));
    requireStudio(
      graph.size === manifest.files.length &&
        manifest.files.every((f) => {
          const item = graph.get(f.path);
          return item?.digest === f.sha256Hex && item.bytes === f.bytes && item.mime === f.contentType;
        }),
    );
    const bytes = (file: (typeof manifest.files)[number]) =>
      readVerified(ctx, buildFileKey(ctx.ownerId, b.buildId, file.path), file.sha256Hex, file.bytes);
    let cover;
    for (const f of [...manifest.files]
      .filter((f) => f.contentType.startsWith("image/"))
      .sort((x, y) => y.bytes - x.bytes)) {
      const data = await bytes(f);
      const result = validateCoverImageBytes(data);
      if (result.ok) {
        cover = { data, hash: f.sha256Hex, ...result.value };
        break;
      }
    }
    // Opt-in never grants access to the private tenant tree. A separate
    // catalog reviewer must have approved this exact snapshot and license.
    const license =
      input.allowRemix === true
        ? await (await ctx.objects.get("studio/approved/" + b.sourceManifestDigest))?.text()
        : null;
    if (input.allowRemix === true)
      requireStudio(license && /^[a-zA-Z0-9_-]{1,80}$/.test(license), "REMIX_REVOKED", 403);
    const managed = {
      buildId: b.buildId,
      checkId: boot.checkId,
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
        metadata: {
          title: input.title,
          description: "",
          tags: [],
          visibility: "public",
          projectKey: projectId,
          idempotencyKey: "studio:" + (await sha256Hex(id(input.commandId))),
          allowRemix: !!license,
          ...(remixedFromReleaseId ? { remixedFromReleaseId } : {}),
        },
        ...(cover ? { cover: { bytes: cover.bytes, sha256Hex: cover.hash, contentType: cover.mimeType } } : {}),
      }),
    });
    if (!created.ok) return created;
    const {
      data: { sessionId, releaseId, alreadyCommitted },
    } = (await created.json()) as {
      data: { sessionId: string; releaseId: string; alreadyCommitted?: boolean };
    };
    if (alreadyCommitted) return jsonOk({ releaseId });
    const session = await params.repo.getPublishSession(sessionId);
    requireStudio(session?.studio_build_id === b.buildId && session.studio_check_id === boot.checkId);
    for (const f of manifest.files) {
      await params.r2.putStagingFile({
        sessionId,
        relPath: f.path,
        body: await bytes(f),
        sha256Hex: f.sha256Hex,
        contentType: f.contentType,
      });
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
    const receipt = cover ? await latestReceipt(ctx, params.env, b, "play") : null;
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
      play: { manifest: m, manifestDigest: await sha256Hex(JSON.stringify(m)), receipt },
    });
    return result.ok ? jsonOk({ releaseId }) : result;
  } catch (error) {
    if (!(error instanceof StudioError)) throw error;
    return Response.json({ ok: false, error: { code: error.code } }, { status: error.status });
  }
}
