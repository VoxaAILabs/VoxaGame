import { WEB_STUDIO_ROUTES, isValidReleaseId } from "@pressmake/cloud-contract";
import { unavailable, type FeatureHandler } from "../feature-routes.js";
import { jsonFail, jsonOk } from "../http-utils.js";
import { eligible, intact } from "./catalog.js";
import { feed } from "./feed.js";
import { observations } from "./observations.js";
import { mount, MOUNT_RELAY, shell } from "./portal.js";
import { runtime } from "./runtime.js";

export { refreshPlayCatalog } from "./catalog.js";

export const handlePlayApi: FeatureHandler = async ctx => {
  const { request, url } = ctx;
  const route = url.pathname.slice(WEB_STUDIO_ROUTES.playApi.length);
  if (request.method === "POST" && route === "/observations") return observations(ctx);
  if (request.method === "GET" && route === "/feed") {
    // Unconfigured clients can probe an empty installation before a device
    // profile has been selected. Keep Wave 0's unavailable response there.
    if (!url.search && !await ctx.repository.prepare("SELECT 1 FROM play_profiles LIMIT 1").first()) {
      return unavailable(request, 501);
    }
    const result = await feed(ctx);
    return result instanceof Response ? result : jsonOk(result.page, { headers: result.headers });
  }
  if (request.method === "GET" && route === "/mount.js") {
    return new Response(MOUNT_RELAY, { headers: {
      "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store",
      "x-content-type-options": "nosniff", "cross-origin-resource-policy": "same-origin",
    } });
  }
  const releaseId = /^\/releases\/([^/]+)\/manifest$/.exec(route)?.[1];
  if (request.method === "GET" && releaseId && isValidReleaseId(releaseId)) {
    const candidate = (await eligible(ctx, [releaseId])).get(releaseId);
    if (candidate && await intact(ctx, candidate)) return jsonOk(candidate.manifest);
  }
  return jsonFail("RELEASE_NOT_FOUND", "Play resource unavailable");
};

export const handlePlayPortal: FeatureHandler = async ctx => {
  const path = ctx.url.pathname;
  if (path === WEB_STUDIO_ROUTES.play) return shell(ctx);
  if (path.startsWith(WEB_STUDIO_ROUTES.runtimePrefix)) return runtime(ctx);
  const releaseId = path.slice(WEB_STUDIO_ROUTES.mountPrefix.length);
  if (path.startsWith(WEB_STUDIO_ROUTES.mountPrefix) && isValidReleaseId(releaseId)) return mount(ctx, releaseId);
  return unavailable(ctx.request, 503);
};
