import { WEB_STUDIO_ROUTES, isValidReleaseId } from "@pressmake/cloud-contract";
import { remixProvenance } from "./remix.js";
import type { PlayRequest } from "./authority.js";
import { unavailable } from "../feature-routes.js";
import { jsonFail, jsonOk } from "../http-utils.js";
import { feed } from "./feed.js";
import { trialEvent } from "./poster.js";
import { observations } from "./observations.js";
import { presentation, mount, MOUNT_RELAY, RELAY_VERSION, shell } from "./portal.js";
import { runtime } from "./runtime.js";

export { refreshPlayCatalog } from "./catalog.js";

export const handlePlayApi = async (ctx: PlayRequest) => {
  const { request, url } = ctx;
  const route = url.pathname.slice(WEB_STUDIO_ROUTES.playApi.length);
  if (request.method === "POST" && route === "/trial-event") return trialEvent(ctx);
  if (request.method === "POST" && route === "/observations") return observations(ctx);
  if (request.method === "GET" && route === "/feed") {
    const result = await feed(ctx);
    return result instanceof Response ? result : jsonOk(result.page, { headers: result.headers });
  }
  if (request.method === "GET" && route === "/mount.js") {
    return new Response(MOUNT_RELAY, { headers: {
      "content-type": "text/javascript; charset=utf-8",
      "cache-control": url.search === "?v=" + RELAY_VERSION ? "public, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
    } });
  }
  // A direct remix link has no feed ticket. Return only public attribution
  // and current fork permission, never files or the editable source digest.
  const remix = /^\/releases\/([^/]+)\/remix$/.exec(route)?.[1];
  if (request.method === "GET" && remix && isValidReleaseId(remix) && ctx.config.studioEnabled) {
    const source = await remixProvenance(ctx, remix).catch(() => null);
    return jsonOk(source ?? {allowed: false, editableSnapshot: false}, {headers: {"cache-control": "no-store"}});
  }
  const releaseId = /^\/releases\/([^/]+)\/manifest$/.exec(route)?.[1];
  if (request.method === "GET" && releaseId && isValidReleaseId(releaseId)) {
    const candidate = await presentation(ctx, releaseId);
    if (candidate) return jsonOk(candidate.manifest, {headers: {"x-play-manifest-digest": candidate.profile.manifestDigest}});
  }
  return jsonFail("RELEASE_NOT_FOUND", "Play resource unavailable");
};

export const handlePlayPortal = async (ctx: PlayRequest) => {
  const path = ctx.url.pathname;
  if (path === WEB_STUDIO_ROUTES.play) return shell(ctx);
  if (path.startsWith(WEB_STUDIO_ROUTES.runtimePrefix)) return runtime(ctx);
  const releaseId = path.slice(WEB_STUDIO_ROUTES.mountPrefix.length);
  if (path.startsWith(WEB_STUDIO_ROUTES.mountPrefix) && isValidReleaseId(releaseId)) return mount(ctx, releaseId);
  return unavailable(ctx.request, 503);
};
