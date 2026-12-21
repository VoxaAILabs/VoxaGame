import {
  StudioAccountSchema, StudioForkRequestSchema, WEB_STUDIO_ROUTES, buildPortalResponseHeaders,
} from "@pressmake/cloud-contract";
import { jsonFail, jsonOk, readJsonBody } from "../http-utils.js";
import { unavailable, type FeatureHandler, type FeatureRequest } from "../feature-routes.js";
import { StudioDiagnosticReceiptSchema, StudioFrameCaptureSchema } from "./wire.js";
import { id, job, parse, project, projectColumns, projectRow, record, requireStudio, revision, sql, StudioError,
  type StudioContext } from "./core.js";
import { progress } from "./progress.js";
import { cancel, edit, fork, start } from "./commands.js";
import { build } from "./builds.js";
import { issuePreview, previewGrant, previewOrigin, revoke, saveDiagnostic } from "./preview.js";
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
  if (path.split("/").length > 5 || path.endsWith("/")) throw new StudioError("ROUTE_UNAVAILABLE", 404);
  if (request.method === "GET") {
    if (path === "/projects") {
      const rows = await sql(ctx, `SELECT ${projectColumns} FROM studio_projects WHERE owner_id=?
        ORDER BY updated_at DESC,project_id LIMIT 100`, ctx.ownerId).all();
      return jsonOk(rows.results.map(projectRow));
    }
    if (path === "/accounts") {
      const rows = await sql(ctx, "SELECT * FROM studio_accounts WHERE tenant_id=?", ctx.ownerId).all();
      return jsonOk(rows.results.map(r => StudioAccountSchema.parse(record(r))));
    }
    if (key && resource === "projects") {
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
    if (request.method === "GET") return jsonOk(await previewGrant(ctx, id(key), number(sub)));
    if (request.method === "DELETE") {
      await revoke(ctx, id(key), number(sub));
      return jsonOk({revoked: true});
    }
  }
  if (request.method === "POST") {
    if (resource === "checks" || resource === "runner" || resource === "operations" || resource === "accounts")
      return jsonFail("FORBIDDEN", "A server binding is required");
    const body = await readJsonBody(request, {allowEmpty: true, maxBytes: 4 * 1024 * 1024});
    if (!body.ok) return body.response;
    const input = binding(body.value);
    if (path === "/projects" || path === "/start") return jsonOk(await start(ctx, input));
    if (path === "/forks") return jsonOk(await fork(ctx, parse(StudioForkRequestSchema, input)));
    if (path === "/jobs" || path === "/commands" || path === "/edit") return jsonOk(await edit(ctx, input));
    if (resource === "projects" && key && (sub === "commands" || sub === "jobs") && !item) {
      requireStudio(input.projectId === undefined || input.projectId === key);
      return jsonOk(await edit(ctx, {...input, projectId: key}));
    }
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

export const handleStudioApi: FeatureHandler = async req => {
  const auth = await req.authenticate();
  if (auth.kind === "unauthenticated") return jsonFail("UNAUTHORIZED", "Sign in to Studio");
  if (auth.kind === "suspended") return jsonFail("ACCOUNT_SUSPENDED", "Account suspended");
  try {
    const ctx: StudioContext = {ownerId: auth.session.user.id, repository: req.repository, objects: req.objects, now: req.now};
    return await route(ctx, req);
  } catch (err) {
    if (!(err instanceof StudioError)) throw err;
    return Response.json({ok: false, error: {code: err.code, message: err.message, retryable: err.status >= 500}},
      {status: err.status, headers: {"cache-control": "no-store", "x-content-type-options": "nosniff"}});
  }
};

// Only deployment writes this shell. No user or release path can select it.
export const handleCreatePortal: FeatureHandler = async ({request, objects, config}) => {
  const preview = config.previewDomain;
  if (preview && !previewOrigin(config, "0".repeat(32))) return unavailable(request, 503);
  const key = "studio/portal/index.html";
  const shell = request.method === "HEAD" ? await objects.head(key) : await objects.get(key);
  if (!shell) return unavailable(request, 503);
  const body = "text" in shell && typeof shell.text === "function" ? await shell.text() : null;
  const attributes = preview ? ' data-preview-domain="' + preview + '" data-preview-host-prefix="' +
    config.previewHostPrefix + '" data-preview-same-site="' + (config.previewAllowSameSite ? "1" : "0") +
    '" data-sandbox="' + config.origins.sandboxHostPattern + '"' : "";
  const providers = ' data-studio-providers="' + config.studioEnabledProviders.join(",") + '"';
  const sandboxOrigin = config.previewAllowSameSite
    ? config.origins.portalOrigin + WEB_STUDIO_ROUTES.previewMountPrefix : "https://*." + preview;
  return new Response(body?.replace('id="app"', 'id="app" data-studio="1"' + providers + attributes) ?? null, {
    headers: buildPortalResponseHeaders({noindex: true, ...preview ? {sandboxOrigin} : {}}),
  });
};
