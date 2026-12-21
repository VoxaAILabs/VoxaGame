/**
 * Isolated per-release game sandbox router (`g-{releaseId}.bigsmart.cc`).
 *
 * Security guarantees:
 *   - Read-only `GET`/`HEAD` static asset serving ONLY; ignores Cookie & Authorization headers
 *   - Never exposes portal routes or `/api/v1/*`
 *   - Serves ONLY `status === "active"` releases; hidden (`423`), taken down (`451`), or
 *     unpublished/missing (`404`) return immediately with `Cache-Control: no-store`
 *   - Enforces `buildSandboxResponseHeaders()` (`default-src 'none'`, `worker-src 'none'`,
 *     conditional `'wasm-unsafe-eval'`, `frame-ancestors <PORTAL_ORIGIN>`, `X-Robots-Tag: noindex, nofollow, noarchive`)
 *   - Uses a canonical edge cache key after checking the current release status.
 */

import {
  buildSandboxAssetUrl, buildSandboxOrigin,
  buildSandboxResponseHeaders,
  isAllowedContentTypeForPath,
  isValidSha256Hex,
  validateSafeRelativeArtifactPath,
} from "@pressmake/cloud-contract";
import type { R2Object } from "../cf-types.js";
import { revokeIntegrity } from "../play/trials.js";
import { liveStatic } from "../studio/static.js";
import { restrictedPermissions } from "../play/standalone.js";
import { bytesToHex, sha256Hex } from "../auth/pkce.js";
import type { CloudRuntimeDeps, ResolvedCloudConfig } from "../env.js";
import type { CloudD1Repo } from "../storage/d1-repo.js";
import type { CloudR2Store } from "../storage/r2-store.js";

const MAX_CACHE_BYTES = 1024 * 1024;
const EDGE_TTL = "public, max-age=86400";

interface Asset {
  channel?: string; entry: string;
  status: string;
  assets_purged: number;
  requires_wasm_eval: number;
  rel_path: string | null;
  content_type: string;
  sha256_hex: string;
  bytes: number;
}

interface Slice { offset: number; length: number }

// Ignore unknown units and unsupported multi-ranges. Never synthesize a partial
// response from a full cache hit. This endpoint only serves identity bytes.
function byteRange(header: string, size: number): Slice | "unsatisfiable" | undefined {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || !(match[1] || match[2])) return;
  const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return offset > end ? "unsatisfiable" : { offset, length: end - offset + 1 };
}

function matchesFile(object: R2Object | null, file: Asset, range?: Slice): boolean {
  if (!object || object.size !== file.bytes || object.httpMetadata?.contentEncoding) return false;
  const digest = object.customMetadata?.sha256Hex;
  if (digest !== undefined && digest !== file.sha256_hex) return false;
  if (object.checksums?.sha256 && bytesToHex(new Uint8Array(object.checksums.sha256)) !== file.sha256_hex) return false;
  if (!range) {
    // R2 can report the full byte span even when no range was requested.
    return !object.range || ("offset" in object.range &&
      object.range.offset === 0 && object.range.length === file.bytes);
  }
  return !!object.range && "offset" in object.range &&
    object.range.offset === range.offset && object.range.length === range.length;
}

export async function handleSandboxRequest(params: {
  readonly request: Request;
  readonly url: URL;
  readonly releaseId: string;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, url, releaseId, config, deps, repo, r2 } = params;
  const head = request.method === "HEAD";
  const error = (status: number, message: string) => new Response(head ? null : message, {
    status, headers: {
      "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'", "cache-control": "no-store",
      "referrer-policy": "no-referrer", "x-robots-tag": "noindex, nofollow, noarchive",
    },
  });
  if (!head && request.method !== "GET") return error(405, "Method Not Allowed");
  const path = url.pathname.slice(1);
  if (path && !validateSafeRelativeArtifactPath(path).ok) return error(404, "Not Found");

  // One authoritative indexed lookup, including on cache hits. An unlisted
  // release is still shareable. Feed eligibility is a separate decision.
  const file = await repo.db.prepare(`
    SELECT r.*, f.rel_path, f.content_type, f.sha256_hex, f.bytes
    FROM releases r LEFT JOIN release_files f
      ON f.release_id = r.release_id AND f.rel_path = COALESCE(?, r.entry)
    WHERE r.release_id = ?`).bind(path || null, releaseId).first<Asset>();
  if (file?.status === "taken_down") return error(451, "Release has been removed");
  if (file?.status === "hidden_under_review") return error(423, "Release is hidden pending safety review");
  if (file?.status !== "active" || file.assets_purged) return error(404, "Release not found");

  const experimental = file.channel === "static";
  const origins = experimental ? config.ugcOrigins : config.origins;
  if (!origins || url.origin !== buildSandboxOrigin(releaseId, origins)) return error(404, "Unavailable");
  if (experimental) {
    const live = await liveStatic(repo.featureRepository(), config, releaseId, deps.now());
    if (!live) return error(404, "Unavailable");
    if (file.rel_path !== file.entry &&
        ["document","iframe","frame","object","embed"].includes(request.headers.get("sec-fetch-dest") ?? "")) {
      return error(403, "Launch required");
    }
    if (file.rel_path === file.entry || file.content_type?.startsWith("text/html")) {
      const token = url.searchParams.get("launch");
      if (head || file.rel_path !== file.entry || !token || !/^[A-Za-z0-9_-]{43}$/.test(token) ||
          request.headers.get("sec-fetch-dest") !== "iframe") return error(403, "Launch required");
      const consumed = await repo.db.prepare(`DELETE FROM ugc_launch_permits WHERE token_hash=? AND release_id=?
        AND generation=? AND expires_at>? AND EXISTS (SELECT 1 FROM ugc_live_publications u
          WHERE u.release_id=ugc_launch_permits.release_id AND u.generation=ugc_launch_permits.generation)
        AND (attempt_id IS NULL OR (? AND EXISTS (SELECT 1 FROM trial_attempts t
          JOIN trial_allocations a USING(allocation_id) JOIN ugc_live_distribution d USING(release_id,device_profile)
          WHERE t.attempt_id=ugc_launch_permits.attempt_id AND a.generation=d.device_generation
            AND a.release_id=ugc_launch_permits.release_id AND t.state='issued')))`)
        .bind(await sha256Hex(token), releaseId, live.generation, deps.now().toISOString(),
          Number(config.ugcTrialEnabled && config.trialPercent > 0 && config.playFeedEnabled)).run();
      if (!consumed.meta.changes) return error(403, "Launch required");
    }
  }
  const cache = experimental ? undefined : deps.cache;
  const root = buildSandboxAssetUrl(releaseId, "", origins);
  if (!file.rel_path) {
    // Evict orphaned entries left by the previous root-only cache. Report
    // whether eviction hit, but never return those bytes without metadata.
    const response = error(404, "Asset not found");
    if (!head && !path && await cache?.delete(root).catch(() => false)) {
      response.headers.set("x-pm-cache", "HIT");
      response.headers.set("x-pm-cache-action", "evicted");
    }
    return response;
  }
  if (!validateSafeRelativeArtifactPath(file.rel_path).ok || !isValidSha256Hex(file.sha256_hex)
    || !Number.isSafeInteger(file.bytes) || file.bytes < 0
    || !isAllowedContentTypeForPath(file.rel_path, file.content_type)) return error(404, "Invalid asset");

  const etag = `"sha256-${file.sha256_hex}"`;
  const headers = new Headers(buildSandboxResponseHeaders({
    config: origins, ...(experimental ? {allowDesktopEmbed: false} : {}), allowWasmEval: file.requires_wasm_eval === 1,
    contentType: file.content_type, contentLength: file.bytes, etag, cacheMode: "no-store",
  }));
  if (experimental) headers.set("permissions-policy", restrictedPermissions);
  headers.set("accept-ranges", "bytes");
  headers.set("x-pm-cache", "MISS");
  const unchanged = request.headers.get("if-none-match")?.split(",").some(
    item => item.trim() === "*" || item.trim().replace(/^W\//, "") === etag,
  );
  if (head || unchanged) {
    if (!matchesFile(await r2.headReleaseFile(releaseId, file.rel_path), file)) return error(404, "Asset unavailable");
    return new Response(null, { status: unchanged ? 304 : 200, headers });
  }

  // Only a strong entity tag can validate If-Range (we do not issue Last-Modified).
  const validator = request.headers.get("if-range");
  const range = validator === null || validator === etag
    ? byteRange(request.headers.get("range") ?? "", file.bytes) : undefined;
  if (range === "unsatisfiable") {
    headers.set("content-range", `bytes */${file.bytes}`);
    headers.set("content-length", "0");
    return new Response(null, { status: 416, headers });
  }
  const key = new Request(root + file.rel_path + "?digest=" + file.sha256_hex + "&encoding=identity");
  if (!range && cache) {
    const hit = await cache.match(key).catch(() => undefined);
    if (hit?.status === 200 && hit.body && !hit.headers.has("content-range") && !hit.headers.has("content-encoding")
      && hit.headers.get("etag") === etag && hit.headers.get("content-length") === String(file.bytes)) {
      headers.set("x-pm-cache", "HIT");
      return new Response(hit.body, { headers });
    }
    if (hit?.body) deps.waitUntil(hit.body.cancel().catch(() => {}));
  }

  const object = await r2.getReleaseFile(releaseId, file.rel_path, range);
  if (!object || !matchesFile(object, file, range)) {
    if (experimental && object && (object.size!==file.bytes ||
        (object.checksums?.sha256 && bytesToHex(new Uint8Array(object.checksums.sha256))!==file.sha256_hex))) {
      await revokeIntegrity(repo.featureRepository(),releaseId,deps.now());
    }
    await object?.body.cancel().catch(() => {});
    return error(404, "Asset unavailable");
  }
  if (range) {
    headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${file.bytes}`);
    headers.set("content-length", String(range.length));
    return new Response(object.body, { status: 206, headers });
  }
  const response = new Response(object.body, { headers });
  // Cloning tees the stream. Limit the possible backlog for either slow reader.
  if (cache && file.bytes <= MAX_CACHE_BYTES) {
    const copy = response.clone();
    copy.headers.set("cache-control", EDGE_TTL);
    deps.waitUntil(cache.put(key, copy).catch(() => {}));
    if (!path) {
      const pointer = new Response(null, { headers: { "cache-control": EDGE_TTL, "x-pm-entry-key": key.url } });
      deps.waitUntil(cache.put(root, pointer).catch(() => {}));
    }
  }
  return response;
}
