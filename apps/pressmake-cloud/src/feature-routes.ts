import type { ExecutionContext, R2Bucket } from "./cf-types.js";
import type { CloudRuntimeDeps, ResolvedCloudConfig } from "./env.js";
import type { CloudD1Repo, FeatureRepository } from "./storage/d1-repo.js";
import { authenticateRequest, type AuthLookupResult } from "./auth/session.js";

export interface FeatureServices {
  readonly repository: FeatureRepository;
  readonly objects: R2Bucket;
  readonly config: ResolvedCloudConfig;
  readonly now: CloudRuntimeDeps["now"];
  readonly cache: CloudRuntimeDeps["cache"];
  readonly waitUntil: ExecutionContext["waitUntil"];
}

export interface FeatureRequest extends FeatureServices {
  readonly request: Request;
  readonly url: URL;
  authenticate(): Promise<AuthLookupResult>;
}

export type FeatureHandler = (params: FeatureRequest) => Promise<Response>;
export type PreviewHandler = (params: Pick<FeatureRequest, "request" | "url" | "repository" | "now">
  & { parentOrigin: string; objects: Pick<R2Bucket, "get" | "head"> }) => Promise<Response>;

export function featureRequest(params: {
  repo: CloudD1Repo; env: { GAMES_BUCKET: R2Bucket }; request: Request; url: URL;
  config: ResolvedCloudConfig; deps: CloudRuntimeDeps;
}): FeatureRequest {
  const { repo, request, url, config, deps, env } = params;
  return {
    request, url, config, repository: repo.featureRepository(), objects: env.GAMES_BUCKET,
    now: deps.now, cache: deps.cache, waitUntil: deps.waitUntil,
    authenticate: () => authenticateRequest(request, repo, deps.now().toISOString()),
  };
}

export function unavailable(request: Request, status: 501 | 503): Response {
  return new Response(request.method === "HEAD" ? null : "Unavailable", {
    status, headers: { "cache-control": "no-store", "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
      "referrer-policy": "no-referrer", "x-content-type-options": "nosniff" },
  });
}
