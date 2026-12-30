import { parseCreatePath, STUDIO_PREVIEW_RELAY_PATH } from "@pressmake/cloud-contract";
import { renderShell, shellLocale, shellScript, shellCss, shellCssPath, shellStylesheet, coverHashes } from "../web/shell.js";
import { servePreviewRelay } from "../studio/preview.js";
/**
 * Portal HTML & static asset router (`https://play.bigsmart.cc`).
 * Serves `/`, `/g/{releaseId}`, `/auth/desktop`, `/cdn/feed/snapshot.json`,
 * `/cdn/covers/{releaseId}.{ext}`, and `/assets/portal-client.js`.
 */

import { featureRequest } from "../feature-routes.js";
import { checkerTrust } from "../studio/receipts.js";
import { eligible, candidateKey, intact } from "../play/catalog.js";
import { resolveProfile, type Device } from "../play/authority.js";
import { handlePlayPortal } from "../play/index.js";
import { remixSource } from "../play/remix.js";
import { handleCreatePortal, handlePreviewMount } from "../studio/index.js";
import {
  WEB_STUDIO_ROUTES,
  CLOUD_API_ROUTES,
  CLOUD_LIMITS,
  PORTAL_EMBED_LOCALE_SCRIPT_PATH,
  buildGameIframeAttributes,
  buildPlayResponseHeaders,
  buildPortalCoverResponseHeaders,
  buildPortalCoverUrl,
  buildPortalPlayUrl,
  buildPortalProjectUrl,
  buildPortalResponseHeaders,
  buildSandboxOrigin,
  isValidLoopbackCallbackPort,
  isValidPkceChallenge,
  isValidReleaseId,
  isPortalEmbedQuery,
  resolveStableProjectAccess,
  shouldNoIndexPortalRelease,
  validateProjectSlugParam,
  type CloudCoverExtension,
} from "@pressmake/cloud-contract";
import { authenticateRequest } from "../auth/session.js";
import type { CloudRuntimeDeps, CloudWorkerEnv, ResolvedCloudConfig } from "../env.js";
import { handleFeedSnapshotEndpoint, parseCommunityQuery, queryCommunityFeed } from "../services/feed-service.js";
import {
  mapProjectRowToPointer,
  mapReleaseRowToPublished,
  type CloudD1Repo,
  type DbReleaseWithAuthorRow,
} from "../storage/d1-repo.js";
import type { CloudR2Store } from "../storage/r2-store.js";
import { EMBED_LOCALE_JS, GALLERY_EN_JS, PORTAL_CLIENT_JS } from "../web/portal-client.js";
import {
  cinemaCss,
  cinemaCssPath,
  renderCommunitySquareHtml,
  renderDesktopAuthHtml,
  renderPlayEmbedHtml,
  renderPlayShellHtml,
  renderReleaseUnavailableHtml,
} from "../web/templates.js";

import { launchScript, standalone, unavailableShare } from "../play/standalone.js";
import { revokeIntegrity } from "../play/trials.js";
import { liveStatic } from "../studio/static.js";
import { sha256Hex } from "../auth/pkce.js";

// These versioned assets contain only static, deployment-owned bytes.
const portalAssets = new Map([
  ["/assets/ugc-launch.js", launchScript],
  [shellCssPath, shellCss],
  [cinemaCssPath, cinemaCss],
  ["/assets/gallery-en-v1.js", GALLERY_EN_JS],
  [PORTAL_EMBED_LOCALE_SCRIPT_PATH, EMBED_LOCALE_JS],
]);

const COVER_ROUTE_RE = /^\/cdn\/covers\/([a-z0-9]{12,32})\.(png|jpg|webp)$/;
const PLAY_ROUTE_RE = /^\/g\/([a-z0-9]{12,32})$/;
const OPAQUE_STATE_RE = /^[A-Za-z0-9._~-]{16,256}$/;

const COVER_EXT_TO_MIME: Readonly<Record<CloudCoverExtension, "image/png" | "image/jpeg" | "image/webp">> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
};

export async function handlePortalRequest(params: {
  readonly request: Request;
  readonly url: URL;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { request, url, env, config, deps, repo, r2 } = params;
  const method = request.method.toUpperCase();
  const pathname = url.pathname;
  const now = deps.now();

  const launch = /^\/ugc\/launch\/([a-z0-9]{12,32})$/.exec(pathname);
  if (launch && method === "POST") return standalone(featureRequest(params), launch[1]!, env.TURNSTILE_SITE_KEY);
  if (method !== "GET" && method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  if ((config.studioEnabled || config.playFeedEnabled) && /^\/studio-assets\/[a-zA-Z0-9_-]+\.(?:js|css)$/.test(pathname)) {
    const asset = await env.GAMES_BUCKET.get("studio/portal" + pathname);
    if (!asset) return new Response(null, {status: 404});
    return new Response(method === "HEAD" ? null : asset.body, {headers: {
      "content-type": pathname.endsWith(".js") ? "text/javascript" : "text/css",
      "cache-control": "no-cache", "x-content-type-options": "nosniff",
    }});
  }
  const asset = portalAssets.get(pathname);
  if (asset !== undefined) {
    return new Response(method === "HEAD" ? null : asset, {headers: {
      "content-type": pathname.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8",
      "cache-control": "public, max-age=300",
      "x-content-type-options": "nosniff",
    }});
  }
  if (pathname === "/assets/vg-shell-v2.js") {
    return new Response(method === "HEAD" ? null : shellScript, {headers:{
      "content-type":"text/javascript; charset=utf-8", "cache-control":"no-cache","x-content-type-options":"nosniff",
    }});
  }
  if (config.studioEnabled) {
    if (pathname === STUDIO_PREVIEW_RELAY_PATH) {
      const relay=servePreviewRelay(request);
      if(!relay.ok || method==="HEAD")return relay;
      // The SDK checks that READY came from its direct parent. Keep the private
      // diagnostic relay unchanged and deliver the separately validated VoxaPlay
      // handshake from the wrapper realm. No grant URL enters this script.
      return new Response(await relay.text()+playHandshake,{headers:relay.headers});
    }
    const route = parseCreatePath(pathname);
    if (route?.kind === "preview") return handlePreviewMount(featureRequest(params));
    if (route) {
      const locale = shellLocale(request);
      const response = await handleCreatePortal(featureRequest(params),renderShell("create", locale));
      if (!response.ok || method === "HEAD") return response;
      const html = (await response.text()).replace(/<html(?: lang="[^"]*")?>/i, '<html lang="' + locale + '">');
      // Block the first paint on navigation styles, including on older shells without a head.
      const styled = html.replace(/<\/head>|<body\b|<header class="vg-nav"/i, tag => shellStylesheet + tag);
      return new Response(styled, { headers: response.headers });
    }
    const digest = /^\/studio-assets\/covers\/([a-f0-9]{64})\.webp$/.exec(pathname)?.[1];
    if (digest && coverHashes.has(digest)) {
      const obj = await env.GAMES_BUCKET.get("studio/portal/template-covers/"+digest+".webp");
      if (!obj || obj.size > 2*1024*1024) return new Response(null,{status:404});
      const bytes = await obj.arrayBuffer();
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256",bytes));
      if (Array.from(hash,b=>b.toString(16).padStart(2,"0")).join("") !== digest) return new Response(null,{status:404});
      return new Response(method === "HEAD"?null:bytes,{headers:{"content-type":"image/webp",
        "cache-control":"public,max-age=31536000,immutable","x-content-type-options":"nosniff"}});
    }
  }
  if (config.playFeedEnabled) {
    const mount = pathname.startsWith(WEB_STUDIO_ROUTES.mountPrefix)
      ? pathname.slice(WEB_STUDIO_ROUTES.mountPrefix.length) : undefined;
    if (pathname === WEB_STUDIO_ROUTES.play || (mount !== undefined && isValidReleaseId(mount))) {
      const response = await handlePlayPortal({...featureRequest(params), trust: checkerTrust(env)});
      if (!response.ok) return response;
      const headers = new Headers(response.headers);
      for (const [key, value] of Object.entries(buildPlayResponseHeaders(config.origins, mount))) {
        headers.set(key, value);
      }
      if (config.ugcTrialEnabled && pathname === WEB_STUDIO_ROUTES.play) headers.set("referrer-policy", "same-origin");
      return new Response(response.body, { status: response.status, headers });
    }
    if (config.runtimeDomain === url.hostname && pathname.startsWith(WEB_STUDIO_ROUTES.runtimePrefix)) {
      return handlePlayPortal({...featureRequest(params), trust: checkerTrust(env)});
    }
  }

  // 1. External portal client JS
  if (pathname === "/assets/portal-client.js") {
    return new Response(method === "HEAD" ? null : PORTAL_CLIENT_JS, {
      status: 200,
      headers: {
        "content-type": "text/javascript; charset=utf-8",
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=300",
      },
    });
  }

  // 2. Public static feed snapshot endpoint
  if (pathname === CLOUD_API_ROUTES.feedSnapshot) {
    const resp = await handleFeedSnapshotEndpoint({
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
    });
    if (method === "HEAD") {
      return new Response(null, { status: resp.status, headers: resp.headers });
    }
    return resp;
  }

  // 3. Cover image proxy (`/cdn/covers/{releaseId}.{png|jpg|webp}`)
  const coverMatch = COVER_ROUTE_RE.exec(pathname);
  if (coverMatch) {
    const releaseId = coverMatch[1]!;
    const ext = coverMatch[2]! as CloudCoverExtension;
    return handleCoverProxy({ method, releaseId, ext, config, deps, repo, r2 });
  }

  // 4. Community Square Home (`/`)
  if (pathname === CLOUD_API_ROUTES.portalHome) {
    const sp = url.searchParams;
    const validated = parseCommunityQuery(sp);
    const effectiveQuery = validated.ok
      ? validated.value
      : { limit: CLOUD_LIMITS.defaultFeedPageSize, sort: "latest" as const, range: "all" as const };

    const auth = await authenticateRequest(request, repo, now.toISOString());
    const viewer = auth.kind === "authenticated" ? auth.session.user : null;
    const githubAvailable = config.githubConfigured || Boolean(deps.exchangeGitHubCode);

    if (effectiveQuery.mine && !viewer) {
      const html = renderCommunitySquareHtml({
      locale:shellLocale(request),
        items: [],
        nextCursor: null,
        query: effectiveQuery,
        searchParams: sp,
        source: "d1",
        viewer: null,
        origins: config.origins,
        githubAvailable,
        mineRequiresAuth: true,
      });
      const headers = buildPortalResponseHeaders({ allowGithubAvatars: true });
      return new Response(method === "HEAD" ? null : html, { status: 200, headers });
    }

    const feedRes = await queryCommunityFeed({
      query: effectiveQuery,
      repo,
      r2,
      cache: deps.cache,
      origins: config.origins,
      now,
      ...(viewer ? { viewerUserId: viewer.id } : {}),
    });

    const items = feedRes.ok ? feedRes.data.items : [];
    const nextCursor = feedRes.ok ? feedRes.data.nextCursor : null;
    const source = feedRes.ok ? feedRes.data.source : "d1";

    const html = renderCommunitySquareHtml({
      locale:shellLocale(request),
      items,
      nextCursor,
      query: effectiveQuery,
      searchParams: sp,
      source,
      viewer,
      origins: config.origins,
      githubAvailable,
    });
    const headers = buildPortalResponseHeaders({ allowGithubAvatars: true });
    return new Response(method === "HEAD" ? null : html, { status: 200, headers });
  }

  // 5. Game Play Shell (`/g/{releaseId}` and `/g/{releaseId}?embed=1`)
  const playMatch = PLAY_ROUTE_RE.exec(pathname);
  if (playMatch) {
    const releaseId = playMatch[1]!;
    const isEmbed = isPortalEmbedQuery(url.search);
    return handlePlayShellPage({ request, method, releaseId, isEmbed, env, config, deps, repo, now });
  }

  // 5b. Stable Project Play Shell (`/p/{slug}` and `/p/{slug}?embed=1`)
  if (pathname.startsWith("/p/")) {
    const rawSlug = pathname.slice("/p/".length);
    const isEmbed = isPortalEmbedQuery(url.search);
    return handleProjectPlayShellPage({
      request,
      method,
      rawSlug,
      isEmbed,
      env,
      config,
      deps,
      repo,
      now,
    });
  }

  // 6. Desktop PKCE Sign-In Landing Page (`/auth/desktop`)
  if (pathname === CLOUD_API_ROUTES.portalDesktopAuth) {
    const sp = url.searchParams;
    const desktopState = (sp.get("state") ?? sp.get("desktopState") ?? "").trim();
    const codeChallenge = (sp.get("code_challenge") ?? sp.get("codeChallenge") ?? "").trim();
    const methodParam = sp.get("code_challenge_method");
    const rawPort = sp.get("callback_port") ?? sp.get("desktopCallbackPort");

    let valid = true;
    let errorMessage: string | undefined;
    let callbackPort: number | undefined;

    if (!OPAQUE_STATE_RE.test(desktopState)) {
      valid = false;
      errorMessage = "Missing or invalid desktop login state parameter.";
    } else if (methodParam && methodParam !== "S256") {
      valid = false;
      errorMessage = "Only PKCE S256 is supported.";
    } else if (!isValidPkceChallenge(codeChallenge)) {
      valid = false;
      errorMessage = "Missing or invalid PKCE S256 code_challenge parameter.";
    } else if (rawPort !== null && rawPort.trim() !== "") {
      const parsed = Number(rawPort.trim());
      if (!isValidLoopbackCallbackPort(parsed)) {
        valid = false;
        errorMessage = "Invalid desktop loopback callback port.";
      } else {
        callbackPort = parsed;
      }
    }

    const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim() || undefined;
    const html = renderDesktopAuthHtml({
      valid,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(desktopState ? { desktopState } : {}),
      ...(codeChallenge ? { codeChallenge } : {}),
      ...(callbackPort !== undefined ? { callbackPort } : {}),
      githubAvailable: config.githubConfigured || Boolean(deps.exchangeGitHubCode),
      emailAvailable: config.emailOtpConfigured || Boolean(deps.sendEmail),
      ...(turnstileSiteKey !== undefined ? { turnstileSiteKey } : {}),
    });

    const headers = buildPortalResponseHeaders({
      allowTurnstile: true,
      noindex: true,
      cacheControl: "no-store",
    });
    return new Response(method === "HEAD" ? null : html, {
      status: valid ? 200 : 400,
      headers,
    });
  }

  // Fallback 404 HTML
  const notFoundHtml = renderReleaseUnavailableHtml({
    status: "not_found",
    english: shellLocale(request) === "en-US",
  });
  const headers = buildPortalResponseHeaders({ noindex: true, cacheControl: "no-store" });
  return new Response(method === "HEAD" ? null : notFoundHtml, { status: 404, headers });
}

// Capability is a property of this exact public artifact. A title, slug,
// template version or an unverified declaration is never sufficient.
async function supportsDirectPlay(
  params: Omit<Parameters<typeof featureRequest>[0], "url" | "env"> & { env: CloudWorkerEnv },
  row: DbReleaseWithAuthorRow,
): Promise<boolean> {
  if (row.visibility !== "public" || row.channel !== "signed") return false;
  const url = new URL(params.request.url);
  if (url.searchParams.get("plain") === "1") return false;
  try {
    const ctx = { ...featureRequest({ ...params, url }), trust: checkerTrust(params.env) };
    // A share can be opened on a different device from the certified one.
    const profiles = new Set<Device>([resolveProfile(ctx) ?? "desktop_pointer",
      "desktop_pointer", "touch_portrait", "touch_landscape"]);
    for (const device of profiles) {
      const item = (await eligible(ctx, device, [row.release_id])).get(candidateKey(row.release_id, device));
      if (item && item.manifest.artifactDigest === row.artifact_digest_hex &&
          item.manifest.contractVersion === 1 && item.manifest.lifecycle.version === 1) {
        return await intact(ctx, item);
      }
    }
  } catch {
    // Existing public links remain usable if certification cannot be confirmed.
  }
  return false;
}

async function shareOptions(params: Parameters<typeof supportsDirectPlay>[0], row: DbReleaseWithAuthorRow) {
  const ctx = featureRequest({...params, url: new URL(params.request.url)});
  const { studioEnabled, playFeedEnabled } = params.config;
  const [verifiedPlay, source, original] = await Promise.all([
    supportsDirectPlay(params, row),
    studioEnabled && playFeedEnabled && row.channel === "signed" && row.allow_remix === 1
      ? remixSource(ctx, row.release_id).catch(() => null) : null,
    row.remixed_from_release_id && row.remixed_from_title
      ? ctx.repository.prepare(`SELECT r.revision_number FROM releases r
          JOIN users u ON u.id=r.author_id AND u.suspended_at IS NULL
          LEFT JOIN projects p ON p.author_id=r.author_id AND p.project_key=r.project_key
          WHERE r.release_id=? AND r.status='active' AND r.visibility='public' AND r.assets_purged=0
          AND (r.project_key IS NULL OR (p.status='active' AND p.visibility='public'))`)
          .bind(row.remixed_from_release_id).first<{ revision_number: number | null }>().catch(() => null) : null,
  ]);
  return {
    verifiedPlay,
    canRemix: !!source,
    desktopRemix: row.channel === "legacy" && row.visibility === "public" && row.allow_remix === 1,
    ...(original ? { sourceVersion: original.revision_number ?? 1 } : {}),
  };
}

async function handlePlayShellPage(params: {
  readonly request: Request;
  readonly method: string;
  readonly releaseId: string;
  readonly isEmbed: boolean;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly now: Date;
}): Promise<Response> {
  const { request, method, releaseId, isEmbed, env, config, deps, repo, now } = params;
  const locale = shellLocale(request);
  const english = locale === "en-US";
  if (!isValidReleaseId(releaseId)) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed, english });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const row = await repo.getReleaseWithAuthor(releaseId);
  if (row?.channel === "static") return isEmbed ? unavailableShare() :
    standalone(featureRequest({...params, url: new URL(request.url)}), releaseId, env.TURNSTILE_SITE_KEY);
  if (!row || row.status === "unpublished_by_author") {
    const html = renderReleaseUnavailableHtml({ status: "not_found", releaseId, embed: isEmbed, english });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }
  if (row.status === "hidden_under_review") {
    const html = renderReleaseUnavailableHtml({
      status: "hidden_under_review",
      releaseId,
      embed: isEmbed,
      english,
    });
    return new Response(method === "HEAD" ? null : html, {
      status: 423,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }
  if (row.status === "taken_down") {
    const html = renderReleaseUnavailableHtml({ status: "taken_down", releaseId, embed: isEmbed, english });
    return new Response(method === "HEAD" ? null : html, {
      status: 451,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const sandboxOrigin = buildSandboxOrigin(row.release_id, config.origins);
  const iframe = buildGameIframeAttributes({
    releaseId: row.release_id,
    title: row.title,
    entryPath: row.entry,
    config: config.origins,
    locale,
  });

  if (isEmbed) {
    const release = mapReleaseRowToPublished(row, config.origins);
    const html = renderPlayEmbedHtml({ release, iframe, locale });
    const headers = buildPortalResponseHeaders({
      sandboxOrigin,
      allowDesktopEmbed: true,
      allowTurnstile: false,
      noindex: true,
    });
    return new Response(method === "HEAD" ? null : html, { status: 200, headers });
  }

  const auth = await authenticateRequest(request, repo, now.toISOString());
  const viewer = auth.kind === "authenticated" ? auth.session.user : null;
  let viewerHasLiked: boolean | undefined;
  if (viewer) {
    const likedIds = await repo.getViewerLikedReleaseIds(viewer.id, [row.release_id]);
    viewerHasLiked = likedIds.has(row.release_id);
  }

  const release = mapReleaseRowToPublished(
    row,
    config.origins,
    viewerHasLiked !== undefined ? { viewerHasLiked } : undefined,
  );
  const noindex = shouldNoIndexPortalRelease(release.visibility);
  const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim() || undefined;
  const githubAvailable = config.githubConfigured || Boolean(deps.exchangeGitHubCode);

  const activeVersionCount = viewer?.id === row.author_id
    ? (await repo.getActiveVersionCounts(viewer.id, [row.release_id])).get(row.release_id)
    : undefined;
  const html = renderPlayShellHtml({
    ...await shareOptions(params, row),
    release,
    activeVersionCount,
    english,
    canonicalUrl: buildPortalPlayUrl(release.releaseId, config.origins),
    iframe,
    noindex,
    viewer,
    origins: config.origins,
    githubAvailable,
    ...(turnstileSiteKey !== undefined ? { turnstileSiteKey } : {}),
  });
  const headers = buildPortalResponseHeaders({
    sandboxOrigin,
    allowTurnstile: Boolean(turnstileSiteKey),
    allowGithubAvatars: true,
    noindex,
  });
  return new Response(method === "HEAD" ? null : html, { status: 200, headers });
}

async function handleProjectPlayShellPage(params: {
  readonly request: Request;
  readonly method: string;
  readonly rawSlug: string;
  readonly isEmbed: boolean;
  readonly env: CloudWorkerEnv;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly now: Date;
}): Promise<Response> {
  const { request, method, rawSlug, isEmbed, env, config, deps, repo, now } = params;
  const locale = shellLocale(request);
  const english = locale === "en-US";
  if (!rawSlug || rawSlug.includes("/")) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed, english });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const slugCheck = validateProjectSlugParam(rawSlug);
  if (!slugCheck.ok) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed, english });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const resolved = await repo.resolveProjectBySlug(slugCheck.value);
  if (!resolved) {
    const html = renderReleaseUnavailableHtml({ status: "not_found", embed: isEmbed, english });
    return new Response(method === "HEAD" ? null : html, {
      status: 404,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }
  const { project, release: row } = resolved;
  if (row.channel === "static") return isEmbed ? unavailableShare() :
    standalone(featureRequest({...params, url: new URL(request.url)}), row.release_id, env.TURNSTILE_SITE_KEY);

  const access = resolveStableProjectAccess({
    projectStatus: project.status,
    latestReleaseStatus: row.status === "active" && row.assets_purged === 1
      ? "unpublished_by_author"
      : row.status,
    latestReleaseVisibility: row.visibility,
  });

  if (!access.available) {
    // Fail-closed: NEVER roll back to an older version and NEVER leak title/cover/OG.
    const unavailableStatus =
      access.status === "unpublished_by_author" ? "not_found" : access.status;
    const html = renderReleaseUnavailableHtml({
      status: unavailableStatus,
      embed: isEmbed,
      english,
    });
    return new Response(method === "HEAD" ? null : html, {
      status: access.httpStatus,
      headers: buildPortalResponseHeaders({
        allowDesktopEmbed: isEmbed,
        noindex: true,
        cacheControl: "no-store",
      }),
    });
  }

  const sandboxOrigin = buildSandboxOrigin(row.release_id, config.origins);
  const iframe = buildGameIframeAttributes({
    releaseId: row.release_id,
    title: row.title,
    entryPath: row.entry,
    config: config.origins,
    locale,
  });

  if (isEmbed) {
    const release = mapReleaseRowToPublished(row, config.origins);
    const html = renderPlayEmbedHtml({ release, iframe, locale });
    const headers = buildPortalResponseHeaders({
      sandboxOrigin,
      allowDesktopEmbed: true,
      allowTurnstile: false,
      noindex: true,
    });
    return new Response(method === "HEAD" ? null : html, { status: 200, headers });
  }

  const auth = await authenticateRequest(request, repo, now.toISOString());
  const viewer = auth.kind === "authenticated" ? auth.session.user : null;
  let viewerHasLiked: boolean | undefined;
  if (viewer) {
    const likedIds = await repo.getViewerLikedReleaseIds(viewer.id, [row.release_id]);
    viewerHasLiked = likedIds.has(row.release_id);
  }

  const release = mapReleaseRowToPublished(
    row,
    config.origins,
    viewerHasLiked !== undefined ? { viewerHasLiked } : undefined,
  );
  const projectPointer = mapProjectRowToPointer(project, row, config.origins);
  const turnstileSiteKey = env.TURNSTILE_SITE_KEY?.trim() || undefined;
  const githubAvailable = config.githubConfigured || Boolean(deps.exchangeGitHubCode);

  const activeVersionCount = viewer?.id === row.author_id
    ? (await repo.getActiveVersionCounts(viewer.id, [row.release_id])).get(row.release_id)
    : undefined;
  const html = renderPlayShellHtml({
    ...await shareOptions(params, row),
    release,
    activeVersionCount,
    english,
    project: projectPointer,
    canonicalUrl: buildPortalProjectUrl(project.slug, config.origins),
    iframe,
    noindex: access.noindex,
    viewer,
    origins: config.origins,
    githubAvailable,
    ...(turnstileSiteKey !== undefined ? { turnstileSiteKey } : {}),
  });
  const headers = buildPortalResponseHeaders({
    sandboxOrigin,
    allowTurnstile: Boolean(turnstileSiteKey),
    allowGithubAvatars: true,
    noindex: access.noindex,
  });
  return new Response(method === "HEAD" ? null : html, { status: 200, headers });
}

async function handleCoverProxy(params: {
  readonly method: string;
  readonly releaseId: string;
  readonly ext: CloudCoverExtension;
  readonly config: ResolvedCloudConfig;
  readonly deps: CloudRuntimeDeps;
  readonly repo: CloudD1Repo;
  readonly r2: CloudR2Store;
}): Promise<Response> {
  const { method, releaseId, ext, config, deps, repo, r2 } = params;
  const cacheUrl = buildPortalCoverUrl(releaseId, ext, config.origins);
  const cacheReq = new Request(cacheUrl, { method: "GET" });

  const release = await repo.getReleaseWithAuthor(releaseId);
  if (!release || release.status === "unpublished_by_author" || release.cover_extension !== ext) {
    return new Response("Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (release.status === "hidden_under_review") {
    return new Response("Hidden Under Review", {
      status: 423,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }
  if (release.status === "taken_down") {
    return new Response("Removed", {
      status: 451,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  if (release.channel === "static") {
    const live = await liveStatic(repo.featureRepository(), config, releaseId, deps.now());
    const obj = live && await r2.getReleaseCover(releaseId, ext);
    if (!live || !obj || obj.size !== live.cover_bytes || obj.size > CLOUD_LIMITS.maxCoverBytes) return unavailableShare();
    const bytes = new Uint8Array(await obj.arrayBuffer());
    if (await sha256Hex(bytes) !== live.cover_digest) {
      await revokeIntegrity(repo.featureRepository(),releaseId,deps.now());
      return unavailableShare();
    }
    return new Response(method === "HEAD" ? null : bytes, {headers: {
      "cache-control": "no-store", "content-type": COVER_EXT_TO_MIME[ext], "x-content-type-options": "nosniff",
      "cross-origin-resource-policy": "same-origin", "x-robots-tag": "noindex",
    }});
  }
  const noindex = shouldNoIndexPortalRelease(release.visibility);
  const cached = await deps.cache?.match(cacheReq);
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set("cross-origin-resource-policy", "cross-origin");
    headers.set("x-content-type-options", "nosniff");
    headers.set("cache-control", "no-store");
    if (noindex) {
      headers.set("x-robots-tag", "noindex, nofollow");
    } else {
      headers.delete("x-robots-tag");
    }
    return new Response(method === "HEAD" ? null : cached.body, { status: cached.status, headers });
  }

  const obj = await r2.getReleaseCover(releaseId, ext);
  if (!obj) {
    return new Response("Not Found", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
    });
  }

  const bytes = new Uint8Array(await obj.arrayBuffer());
  const cacheHeaders = buildPortalCoverResponseHeaders({
    contentType: COVER_EXT_TO_MIME[ext],
    contentLength: bytes.byteLength,
    noindex,
  });
  if (deps.cache) {
    await deps.cache.put(cacheReq, new Response(bytes, { status: 200, headers: cacheHeaders }));
  }

  const responseHeaders = buildPortalCoverResponseHeaders({
    contentType: COVER_EXT_TO_MIME[ext],
    contentLength: bytes.byteLength,
    noindex,
    cacheControl: "no-store",
  });

  return new Response(method === "HEAD" ? null : bytes, { status: 200, headers: responseHeaders });
}

// Only the trusted same-origin stage owner can call this one-shot function.
// The actual gameplay messages travel directly on the transferred port.
const playHandshake = `
;(()=>{
  const frame=document.querySelector("iframe[data-preview-origin]");
  if(!frame || parent===window || parent!==top)return;
  window.vgConnectGame=(ready,port)=>{
    const id=frame.dataset;
    if(ready.type!=="READY" || ready.buildId!==id.build || ready.mountId!==id.mount ||
       ready.artifactDigest!==id.digest || ready.generation!==Number(id.generation) ||
       !(Date.parse(id.expires)>Date.now()) || !(port instanceof parent.MessagePort))return;
    delete window.vgConnectGame;
    frame.contentWindow.postMessage(ready,id.previewOrigin,[port]);
  };
})();`;
