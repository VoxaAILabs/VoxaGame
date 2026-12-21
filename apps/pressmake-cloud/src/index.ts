/**
 * PressMake Cloud Phase 1 — Cloudflare Worker Entrypoint (`fetch` + `scheduled`).
 *
 * Performs strict 3-way host classification via `classifyCloudRequestHost(Host)`:
 *   1. Portal / API (`play.bigsmart.cc`) -> `/api/v1/*` JSON API + Portal HTML/CDN
 *   2. Game Sandbox (`g-{releaseId}.bigsmart.cc`) -> read-only R2 asset proxy with strict CSP
 *   3. Unknown host -> 404 fail-closed (never leaks APIs, cookies, or game assets)
 */

import { handleStudioPreview } from "./studio/index.js";
import { checkerTrust } from "./studio/receipts.js";
import { expireTrials } from "./play/trials.js";
import { refreshOfficial } from "./play/official.js";
import { scheduleRenewals } from "./play/renewal.js";
import { refreshPlayCatalog } from "./play/index.js";
import { isStudioPreviewOrigin, buildStudioPreviewResponseHeaders, classifyCloudRequestHost } from "@pressmake/cloud-contract";
import type { ExecutionContext, ExportedHandler, ScheduledEvent } from "./cf-types.js";
import {
  resolveCloudConfig,
  resolveDefaultRuntimeDeps,
  type CloudRuntimeDeps,
  type CloudWorkerEnv,
} from "./env.js";
import { jsonFail } from "./http-utils.js";
import { handleApiRequest } from "./routes/api-router.js";
import { handlePortalRequest } from "./routes/portal-router.js";
import { handleSandboxRequest } from "./routes/sandbox-router.js";
import { runScheduledCleanup } from "./services/publish-service.js";
import { CloudD1Repo } from "./storage/d1-repo.js";
import { CloudR2Store } from "./storage/r2-store.js";

export type {
  CfCache,
  CfCacheStorage,
  D1Database,
  D1PreparedStatement,
  D1Result,
  ExecutionContext,
  ExportedHandler,
  R2Bucket,
  R2Object,
  R2ObjectBody,
  R2Objects,
  R2PutOptions,
  ScheduledEvent,
} from "./cf-types.js";
export type {
  CloudEmailSendInput,
  CloudGitHubProfile,
  CloudRuntimeDeps,
  CloudTurnstileVerifyInput,
  CloudTurnstileVerifyResult,
  CloudWorkerEnv,
  ResolvedCloudConfig,
  ResolvedCloudQuotas,
} from "./env.js";
export { computePkceS256Challenge } from "./auth/pkce.js";

export function createCloudWorker(
  depsOverrides?: Partial<CloudRuntimeDeps>,
): ExportedHandler<CloudWorkerEnv> {
  return {
    async fetch(
      request: Request,
      env: CloudWorkerEnv,
      _ctx: ExecutionContext,
    ): Promise<Response> {
      const url = new URL(request.url);
      const isApiPath = url.pathname.startsWith("/api/v1/");

      try {
        const config = resolveCloudConfig(env);
        const deps = resolveDefaultRuntimeDeps({ ...depsOverrides, waitUntil: task => _ctx.waitUntil(task) });
        const primary = classifyCloudRequestHost(url.host, config.origins);
        const routeClass = primary.kind === "unknown" && config.ugcOrigins
          ? classifyCloudRequestHost(url.host, config.ugcOrigins) : primary;
        const hostHeader = request.headers.get("host")?.toLowerCase();
        const defaultPort = url.protocol === "https:" ? "443" : "80";
        // Preview gets only a read request. Never forward credentials or portal secrets.
        if (routeClass.kind === "unknown" && config.studioEnabled && config.previewDomain &&
            isStudioPreviewOrigin(url.origin, config.origins, {
              previewDomain: config.previewDomain, hostPrefix: config.previewHostPrefix,
              allowSameSite: config.previewAllowSameSite,
            })) {
          if ((hostHeader !== undefined && hostHeader !== url.host) || url.search || isApiPath) {
            return new Response(null, { status: 404 });
          }
          if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });
          const preview = await handleStudioPreview({
            request: new Request(url, { method: request.method, credentials: "omit" }), url,
            parentOrigin: config.origins.portalOrigin, now: deps.now,
            repository: new CloudD1Repo(env.DB).featureRepository(),
            objects: { get: env.GAMES_BUCKET.get.bind(env.GAMES_BUCKET), head: env.GAMES_BUCKET.head.bind(env.GAMES_BUCKET) },
          });
          const headers = new Headers(preview.headers);
          if (preview.status >= 300 && preview.status < 400) return new Response(null, { status: 403 });
          if (preview.ok) {
            const type = headers.get("content-type") ?? "application/octet-stream";
            for (const [key, value] of Object.entries(buildStudioPreviewResponseHeaders(config.origins, type))) {
              headers.set(key, value);
            }
          }
          headers.delete("set-cookie");
          headers.set("cache-control", "no-store");
          headers.set("referrer-policy", "no-referrer");
          return new Response(preview.body, { status: preview.status, headers });
        }

        const expectedProtocol = routeClass.kind === "sandbox"
          ? config.origins.sandboxProtocol
          : config.origins.portalProtocol;

        if (
          routeClass.kind === "unknown" || url.protocol !== expectedProtocol ||
          (hostHeader !== undefined && hostHeader !== url.host &&
            (url.port !== "" || hostHeader !== `${url.host}:${defaultPort}`))
        ) {
          return new Response("Unknown Host", {
            status: 404,
            headers: {
              "content-type": "text/plain; charset=utf-8",
              "x-content-type-options": "nosniff",
              "cache-control": "no-store",
            },
          });
        }

        const repo = new CloudD1Repo(env.DB);
        const r2 = new CloudR2Store(env.GAMES_BUCKET);

        if (routeClass.kind === "sandbox") {
          return await handleSandboxRequest({
            request,
            url,
            releaseId: routeClass.releaseId,
            config,
            deps,
            repo,
            r2,
          });
        }

        if (isApiPath) {
          return await handleApiRequest({
            request,
            url,
            env,
            config,
            deps,
            repo,
            r2,
          });
        }

        return await handlePortalRequest({
          request,
          url,
          env,
          config,
          deps,
          repo,
          r2,
        });
      } catch {
        if (isApiPath) {
          return jsonFail("INTERNAL_ERROR", "Internal server error");
        }
        return new Response("Internal Server Error", {
          status: 500,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "x-content-type-options": "nosniff",
            "cache-control": "no-store",
          },
        });
      }
    },

    async scheduled(
      _event: ScheduledEvent,
      env: CloudWorkerEnv,
      _ctx: ExecutionContext,
    ): Promise<void> {
      const deps = resolveDefaultRuntimeDeps(depsOverrides);
      const repo = new CloudD1Repo(env.DB);
      const r2 = new CloudR2Store(env.GAMES_BUCKET);
      await runScheduledCleanup({ repo, r2, now: deps.now() });
      if (env.UGC_STATIC_PUBLISH_ENABLED === "1") {
        await repo.db.prepare("DELETE FROM ugc_launch_permits WHERE expires_at<=?").bind(deps.now().toISOString()).run();
      }
      if (env.PLAY_FEED_ENABLED === "1") {
        const services = {
          repository: repo.featureRepository(), objects: env.GAMES_BUCKET, config: resolveCloudConfig(env), trust: checkerTrust(env),
          now: deps.now, cache: deps.cache, waitUntil: _ctx.waitUntil.bind(_ctx),
        };
        if (services.config.studioEnabled) await scheduleRenewals(services, env);
        if (services.config.ugcStaticEnabled) await expireTrials(services);
        await refreshOfficial(services, env);
        await refreshPlayCatalog(services);
      }
    },
  };
}

const defaultWorker: ExportedHandler<CloudWorkerEnv> = createCloudWorker();

export default defaultWorker;
