import {
  STUDIO_V2_ACCEPT, StudioAccountSchema, type WorkspaceAdapters, StudioForkRequestSchema, WEB_STUDIO_ROUTES, buildPortalResponseHeaders,
} from "@pressmake/cloud-contract";
import { jsonFail, jsonOk, readJsonBody } from "../http-utils.js";
import { unavailable, type FeatureRequest } from "../feature-routes.js";
import { remixSource } from "../play/remix.js";
import { StudioDiagnosticReceiptSchema, StudioFrameCaptureSchema } from "./wire.js";
import { archiveFilter, id, job, parse, project, projectColumns, projectRow, record, requireStudio, revision, sql, StudioError,
  type StudioContext } from "./core.js";
import { progress } from "./progress.js";
import { anonymous, archive, me, patch, projects, workspace } from "./workspace.js";
import { answer, cancel, edit, fork, start } from "./commands.js";
import { build } from "./builds.js";
import { issuePreview, previewGrant, previewOrigin, revoke, saveDiagnostic,
  saveRuntimeFault, readBoundDiagnostic, putCover, readBoundCover, serveCover } from "./preview.js";
import { uploadDeviceFrame } from "./frames.js";
import { account, ledger, operation } from "./ledger.js";

export { handleStudioPreview, handlePreviewMount } from "./preview.js";
export { appendTrustedCheck, sealBuild, validateManagedPublish } from "./builds.js";
export { claim, heartbeat, commit, reclaimExpired, restoreInputs, type StudioLease } from "./leases.js";
export { openAccount, reserve, beginSubmission, pendingReconciliation, reconcile, settle, refund } from "./ledger.js";
export { sealCatalogSource, type StudioSource } from "./sources.js";
export { cancel } from "./commands.js";
export { StudioError, type StudioContext } from "./core.js";

function number(s: string, min = 1) {
  requireStudio(/^(0|[1-9]\d*)$/.test(s) && Number.isSafeInteger(Number(s)) && Number(s) >= min);
  return Number(s);
}

async function stream(ctx: StudioContext, {request, url}: FeatureRequest, jobId: string) {
  const cursor = request.headers.get("last-event-id") ?? url.searchParams.get("afterSeq") ?? "0";
  const {events, snapshot} = await progress(ctx, jobId, number(cursor, 0));
  if (!events) return jsonOk(snapshot);
  // A bounded page with EventSource reconnect backoff keeps idle projects
  // from holding a Worker open. The HTTP snapshot endpoint remains durable.
  const body = events.map(e => `id: ${e.data.seq}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  return new Response(`retry: ${events.length === 128 ? 100 : events.length ? 1500 : 5000}\n\n` + body, {
    headers: {"content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store",
      "x-content-type-options": "nosniff"},
  });
}

function binding(body: unknown) {
  requireStudio(body && typeof body === "object" && !Array.isArray(body));
  return body as Record<string, unknown>;
}

async function route(ctx: StudioContext, req: FeatureRequest) {
  const {request, url} = req;
  const path = url.pathname.slice(WEB_STUDIO_ROUTES.studioApi.length);
  const [, resource, key, sub, item] = path.split("/");
  if (path.split("/").length > 5 || path.endsWith("/") || path.includes("//")) throw new StudioError("ROUTE_UNAVAILABLE", 404);
  const v2 = request.headers.get("accept")?.split(",").some(item => {
    const [mime, ...params] = item.toLowerCase().split(";").map(part => part.trim());
    return mime === STUDIO_V2_ACCEPT && !params.some(p => /^q=0(?:\.0*)?$/.test(p));
  });
  if (resource === "projects" && key && !item) {
    if (!sub && request.method === "DELETE") return jsonOk(await archive(ctx, id(key)));
    if (!sub && request.method === "PATCH") {
      const body = await readJsonBody(request);
      return body.ok ? jsonOk(await patch(ctx, id(key), body.value)) : body.response;
    }
    if (sub === "covers" && request.method === "POST" && ctx.adapters?.putCover) {
      await project(ctx, id(key));
      return jsonOk(await ctx.adapters.putCover(ctx, key, request));
    }
    if (sub === "cover" && request.method === "GET" && ctx.adapters?.serveCover) {
      await project(ctx, id(key));
      return ctx.adapters.serveCover(ctx, key, request);
    }
  }
  if (request.method === "GET") {
    if (resource === "commands" && key && !sub) {
      // A create may have committed before the browser learned the project ID.
      // Expose only the identities needed to reopen the matching workspace.
      const row = await sql(ctx, `SELECT j.job_id,j.command_id,j.project_id,j.user_id FROM studio_jobs j
        JOIN studio_projects p USING(project_id) WHERE j.user_id=? AND j.command_id=? AND p.owner_id=j.user_id
          AND p.archived_at IS NULL`, ctx.ownerId, id(key)).first();
      requireStudio(row, "PROJECT_FORBIDDEN", 404);
      return jsonOk(record(row));
    }
    if (path === "/projects") {
      if (v2) return jsonOk(await projects(ctx, url.searchParams));
      const rows = await sql(ctx, `SELECT ${projectColumns} FROM studio_projects WHERE owner_id=?${await archiveFilter(ctx)}
        ORDER BY updated_at DESC,project_id LIMIT 100`, ctx.ownerId).all();
      return jsonOk(rows.results.map(projectRow));
    }
    if (path === "/accounts") {
      const rows = await sql(ctx, "SELECT * FROM studio_accounts WHERE tenant_id=?", ctx.ownerId).all();
      return jsonOk(rows.results.map(r => StudioAccountSchema.parse(record(r))));
    }
    if (key && resource === "projects") {
      if (!sub && v2) return jsonOk(await workspace(ctx, id(key), url.searchParams, req.config.origins.portalOrigin,
        request.headers.get("x-studio-rule-checks") === "1", request.headers.get("x-studio-moments") === "1"));
      if (!sub) return jsonOk(await project(ctx, id(key)));
      if (sub === "revisions" && item) return jsonOk(await revision(ctx, id(key), number(item)));
    }
    if (key && resource === "jobs" && !item) {
      if (!sub) return jsonOk(await job(ctx, id(key)));
      if (sub === "snapshot") return jsonOk((await progress(ctx, id(key))).snapshot);
      if (sub === "events") return stream(ctx, req, id(key));
    }
    if (key && resource === "builds" && !sub) return jsonOk(await build(ctx, id(key)));
    if (key && resource === "accounts" && !item) {
      if (!sub) return jsonOk(await account(ctx, id(key)));
      if (sub === "ledger") return jsonOk(await ledger(ctx, id(key)));
    }
    if (key && resource === "operations" && !sub) return jsonOk(await operation(ctx, id(key)));
  }
  if (resource === "previews" && key && sub && !item) {
    if (request.method === "GET") {
      const grant = await previewGrant(ctx, id(key), number(sub));
      await project(ctx, grant.projectId);
      return jsonOk(grant);
    }
    if (request.method === "DELETE") {
      await revoke(ctx, id(key), number(sub));
      return jsonOk({revoked: true});
    }
  }
  if (request.method === "POST") {
    if (resource === "checks" || resource === "runner" || resource === "operations" || resource === "accounts")
      return jsonFail("FORBIDDEN", "A server binding is required");
    if (path === "/frames") return jsonOk(await uploadDeviceFrame(ctx, request));
    const body = await readJsonBody(request, {allowEmpty: true, maxBytes: 4 * 1024 * 1024});
    if (!body.ok) return body.response;
    const input = binding(body.value);
    const creating = path === "/projects" || path === "/start";
    if (path === "/forks" || (creating && input.kind === "remix")) {
      // Recheck the live catalog even if a visitor retained an older link.
      // The command still checks the digest and grant atomically on write.
      const source = typeof input.releaseId === "string" && await remixSource(ctx, input.releaseId);
      requireStudio(source && source.expectedManifestDigest === input.expectedManifestDigest, "REMIX_REVOKED", 410);
    }
    if (creating) return jsonOk(await start(ctx, input));
    if (path === "/forks") return jsonOk(await fork(ctx, parse(StudioForkRequestSchema, input)));
    if (path === "/jobs" || path === "/commands" || path === "/edit") return jsonOk(await edit(ctx, input));
    if (resource === "projects" && key && (sub === "commands" || sub === "jobs") && !item) {
      requireStudio(input.projectId === undefined || input.projectId === key);
      return jsonOk(await edit(ctx, {...input, projectId: key}));
    }
    if (resource === "projects" && key && sub === "diagnostics" && !item && ctx.adapters?.saveRuntimeFault) {
      await project(ctx, id(key));
      return jsonOk(await ctx.adapters.saveRuntimeFault(ctx, key, input));
    }
    if (resource === "jobs" && key && sub === "answer" && !item) return jsonOk(await answer(ctx, id(key), input));
    if (resource === "jobs" && key && sub === "cancel" && !item) {
      requireStudio(Object.keys(input).length === 1);
      await cancel(ctx, id(key), id(input.commandId));
      return jsonOk(await job(ctx, key));
    }
    if (resource === "builds" && key && sub === "preview" && !item) {
      requireStudio(!Object.keys(input).length);
      return jsonOk(await issuePreview(ctx, req.config, id(key)));
    }
    if (path === "/previews") {
      requireStudio(Object.keys(input).length === 1);
      return jsonOk(await issuePreview(ctx, req.config, id(input.buildId)));
    }
    if (path === "/diagnostics") {
      return jsonOk(await saveDiagnostic(ctx, parse(StudioDiagnosticReceiptSchema, input)));
    }
    if (path === "/captures") {
      requireStudio(typeof input.bytes === "string" && Object.keys(input).length === 2);
      let bytes: Uint8Array;
      try { bytes = Uint8Array.from(atob(input.bytes), ch => ch.charCodeAt(0)); }
      catch { throw new StudioError("INVALID_SOURCE", 400); }
      return jsonOk(await saveDiagnostic(ctx, parse(StudioFrameCaptureSchema, input.frame), bytes));
    }
  }
  throw new StudioError("ROUTE_UNAVAILABLE", 404);
}

export type StudioAdapters = WorkspaceAdapters<StudioContext>;

// The router uses one set of bindings for private evidence and managed publication.
export const studioAdapters: Required<StudioAdapters> = {
  saveRuntimeFault, putCover, serveCover,
  async readBoundDiagnostic(ctx, {projectId, revision, diagnosticId}) {
    if (!/^[a-f0-9]{64}$/.test(diagnosticId)) return null;
    try {
      const {message, phase, kind, frames} = await readBoundDiagnostic(ctx, projectId, revision, diagnosticId);
      return {message: JSON.stringify({phase, kind, message, frames})};
    } catch (error) {
      if (error instanceof StudioError && [404, 410].includes(error.status)) return null;
      throw error;
    }
  },
  async readBoundCover(ctx, {projectId, revision, buildId, coverId}) {
    try {
      return (await readBoundCover(ctx, projectId, revision, buildId, coverId)).bytes;
    } catch (error) {
      if (error instanceof StudioError && error.status === 410) return null;
      throw error;
    }
  },
};

export function privateResponse(response: Response) {
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("vary", "Accept, Cookie, Authorization");
  return response;
}

export function studioFailure(err: StudioError): Response {
  const action = err.code === "BUDGET_EXCEEDED" ? "top_up" : err.status === 409 ? "reload" : undefined;
  return Response.json({ok: false, error: {code: err.code, message: err.message, retryable: err.status >= 500,
    action, ...err.details}}, {status: err.status, headers: {"x-content-type-options": "nosniff"}});
}

export async function handleStudioApi(req: FeatureRequest, adapters: StudioAdapters = {}) {
  return privateResponse(await dispatch(req, adapters));
}

// A tab can outlive a login. The hint may narrow an authenticated session,
// never select an owner or grant access.
export function ownerMismatch(request: Request, ownerId: string) {
  const expected = request.headers.get("x-studio-owner");
  return expected !== null && expected !== ownerId;
}

async function dispatch(req: FeatureRequest, adapters: StudioAdapters) {
  const auth = await req.authenticate();
  const isMe = req.request.method === "GET" && req.url.pathname === WEB_STUDIO_ROUTES.studioApi + "/me";
  if (isMe && auth.kind === "unauthenticated") return jsonOk(anonymous(req.url, req.config.githubConfigured));
  if (auth.kind === "unauthenticated") return jsonFail("UNAUTHORIZED", "Sign in to Studio");
  if (auth.kind === "suspended") return jsonFail("ACCOUNT_SUSPENDED", "Account suspended");
  try {
    const ctx: StudioContext = {adapters, ownerId: auth.session.user.id, repository: req.repository, objects: req.objects, now: req.now};
    requireStudio(!ownerMismatch(req.request, ctx.ownerId), "PROJECT_FORBIDDEN", 403);
    if (isMe) return jsonOk(await me(ctx, auth.session.user));
    return await route(ctx, req);
  } catch (err) {
    return err instanceof StudioError ? studioFailure(err) : jsonFail("INTERNAL_ERROR", "Internal server error");
  }
}

// Only deployment writes this shell. No user or release path can select it.
export async function handleCreatePortal({request, objects, config}: FeatureRequest, trustedShell = "") {
  const preview = config.previewDomain;
  if (preview && !previewOrigin(config, "0".repeat(32))) return unavailable(request, 503);
  const key = "studio/portal/index.html";
  const shell = request.method === "HEAD" ? await objects.head(key) : await objects.get(key);
  if (!shell) return unavailable(request, 503);
  const body = request.method !== "HEAD" && "text" in shell && typeof shell.text === "function"
    ? String(await shell.text()) : null;
  const attributes = preview ? ' data-preview-domain="' + preview + '" data-preview-host-prefix="' +
    config.previewHostPrefix + '" data-preview-same-site="' + (config.previewAllowSameSite ? "1" : "0") +
    '" data-sandbox="' + config.origins.sandboxHostPattern + '"' : "";
  const providers = ' data-studio-providers="' + config.studioEnabledProviders.join(",") + '"';
  const sandboxOrigin = config.previewAllowSameSite
    ? config.origins.portalOrigin + WEB_STUDIO_ROUTES.previewMountPrefix : "https://*." + preview;
  const html = body?.replace('id="app"', 'id="app" data-studio="1"' + providers + attributes)
    .replace(/<[^<>]*\bid="app"[^<>]*>/, tag => trustedShell + tag);
  return new Response(html ?? null, {
    headers: buildPortalResponseHeaders({noindex: true, ...preview ? {sandboxOrigin} : {}}),
  });
}
