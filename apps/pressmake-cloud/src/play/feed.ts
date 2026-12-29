import {
  CLOUD_LIMITS, isValidReleaseId, PlayDeviceProfileSchema, PlayFeedPageSchema, buildHostOnlyCookieHeader,
  type PlayFeedPage,
} from "@pressmake/cloud-contract";
import { PlayIdSchema } from "@pressmake/protocol/play";
import { allocatedPoster } from "./poster.js";
import { generateOpaqueId, sha256Hex } from "../auth/pkce.js";
import { jsonFail } from "../http-utils.js";
import {
  SESSION_COOKIE, SESSION_TTL, resolveProfile, type PlayRequest, audience, cursorSigner, issueTicket, verifyCursor, type Device,
} from "./authority.js";
import { candidateKey, eligible, intact, loadSlate, orderSlateForRecycle, revision, type Candidate } from "./catalog.js";

const FILTERS = ["featured", "width", "height", "touchPoints", "graphics", "features"];
const PARAMS = new Set(["refreshReleaseId", "v", "profile", "cursor", "limit", "sessionId", "batchId", "includeSeen", "afterProject", ...FILTERS]);
const ID_LIST = /^[A-Za-z0-9_-]+(?:,[A-Za-z0-9_-]+)*$/;
const MAX_SCANNED = 64;
const CHUNK_SIZE = 8;

function validateQuery(query: URLSearchParams) {
  for (const [key, value] of query) {
    if (!PARAMS.has(key) || query.getAll(key).length !== 1 || !value) return false;
    if (key === "v" && value !== "2") return false;
    if (key === "touchPoints" && value === "0") continue;
    if (["width", "height", "touchPoints", "limit"].includes(key) && !/^[1-9]\d{0,4}$/.test(value)) return false;
    if (["features", "graphics"].includes(key) && (value.length > 512 || !ID_LIST.test(value))) return false;
    if ((key === "featured" || key === "includeSeen") && value !== "0" && value !== "1") return false;
    if (key === "afterProject" && !PlayIdSchema.safeParse(value).success) return false;
  }
  if (query.has("afterProject") && query.get("includeSeen") !== "1") return false;
  return Number(query.get("limit")) <= CLOUD_LIMITS.maxFeedPageSize;
}

function supports(item: Candidate, device: Device, query: URLSearchParams) {
  const { profile } = item;
  if (profile.deviceProfile !== device || (query.get("featured") === "1" && profile.eligibility !== "featured")) {
    return false;
  }
  const [width, height] = device === "desktop_pointer" ? [1440, 900]
    : device === "touch_portrait" ? [390, 844] : [844, 390];
  if (profile.minViewport.width > Number(query.get("width") ?? width) ||
    profile.minViewport.height > Number(query.get("height") ?? height)) return false;
  const features = new Set(query.get("features")?.split(","));
  if (!profile.requiredFeatures.every(feature => features.has(feature))) return false;
  const graphics = new Set((query.get("graphics") ?? "canvas2d,webgl,webgl2").split(","));
  if (!graphics.has(profile.graphics.backend) && !graphics.has(profile.graphics.verifiedFallback ?? "")) return false;
  return device === "desktop_pointer" || profile.inputCapabilities.some(group =>
    group.devices.every(input => input === "touch") && group.touchPoints <= Number(query.get("touchPoints") ?? 2));
}

export interface FeedResult {
  deviceProfile: Device;
  filters: string;
  anonymous: boolean;
  includeSeen: boolean;
  page: PlayFeedPage;
  headers: Record<string, string>;
}

export async function feed(ctx: PlayRequest, shell = false): Promise<FeedResult | Response> {
  const query = new URLSearchParams(ctx.url.searchParams);
  query.delete("lang");
  if (shell) {
    query.delete("releaseId");
    query.delete("sessionId");
  }
  const requested = PlayDeviceProfileSchema.safeParse(shell ? resolveProfile(ctx) : query.get("profile"));
  if (!requested.success || !validateQuery(query)) return jsonFail("INVALID_REQUEST", "Invalid play filters");
  const refresh = query.get("refreshReleaseId");
  if (refresh !== null && (shell || !isValidReleaseId(refresh) || query.get("includeSeen") !== "1" ||
      query.has("cursor") || query.has("afterProject") || query.has("batchId"))) {
    return jsonFail("INVALID_REQUEST", "Invalid play refresh");
  }
  const viewer = await audience(ctx, undefined, shell);
  if (!viewer) return jsonFail("FORBIDDEN", "Invalid play session");
  const deviceProfile = requested.data;
  const seenSession = await sha256Hex(JSON.stringify([viewer.sessionHash, deviceProfile]));
  const limit = Number(query.get("limit") ?? (shell ? 3 : 8));
  const v2 = !shell && query.get("v") === "2" && ctx.config.ugcTrialEnabled && ctx.config.ugcStaticEnabled;
  const filters = FILTERS.map(key => query.get(key));
  const requestedIncludeSeen = query.get("includeSeen") === "1";
  const afterProject = query.get("afterProject");
  const computeFilterHash = (includeSeenFlag: string | null) => sha256Hex(JSON.stringify([
    ...(v2 ? ["poster-v2"] : []),
    ...filters,
    ...(includeSeenFlag !== null ? ["includeSeen", includeSeenFlag] : []),
    ...(afterProject ? ["afterProject", afterProject] : []),
  ]));
  // Bind the negotiated pool into the signed cursor. Preserve exact v1/v2 bytes when recycle params are absent.
  const initialFilterHash = await computeFilterHash(query.get("includeSeen"));
  const initialBinding = { sessionHash: viewer.sessionHash, filterHash: initialFilterHash, deviceProfile, contractVersion: 1 } as const;
  const cursor = query.get("cursor");
  const claims = cursor ? await verifyCursor(ctx, cursor, initialBinding, v2) : null;
  if (cursor && !claims) return jsonFail("INVALID_REQUEST", "Invalid or expired cursor");

  const current = await revision(ctx);
  const slate = await loadSlate(ctx, deviceProfile, current, claims?.batchId);
  const startPos = claims?.lastScanned ?? 0;
  if (!slate || startPos > slate.ids.length || (query.has("batchId") && query.get("batchId") !== slate.batchId)) {
    return jsonFail("INVALID_REQUEST", "Invalid or expired play batch");
  }

  const { batchId } = slate;
  const scanPass = async (useIncludeSeen: boolean, passStartPos: number, filterHash: string) => {
    // Refresh exactly one existing slate member. Reuse the same eligibility,
    // device, file integrity, revision and ticket checks as a recycled page.
    const ids = refresh ? slate.ids.filter(id => id === refresh) : useIncludeSeen
      ? await orderSlateForRecycle(ctx, slate.ids, afterProject)
      : slate.ids;
    const candidatePrefix = useIncludeSeen
      ? `${batchId}_r${generateOpaqueId("p").slice(2, 10)}_`
      : `${batchId}_`;
    const cards: PlayFeedPage["cards"] = [];
    const projects = new Set<string>();
    // Prior observations alone satisfy spacing. Never allocate trial posters on recycled passes.
    const trial = v2 && !useIncludeSeen && !query.has("featured")
      ? await allocatedPoster(ctx, viewer, batchId, deviceProfile)
      : null;
    const capacity = limit - Number(!!trial);
    let pos = passStartPos;
    const end = Math.min(ids.length, pos + MAX_SCANNED);
    while (pos < end && cards.length < capacity) {
      // A small first page only needs a few live file graphs. If candidates
      // are filtered out, keep the original bounded batches for the rest.
      const size = pos === passStartPos ? Math.min(capacity, CHUNK_SIZE) : CHUNK_SIZE;
      const chunk = ids.slice(pos, Math.min(end, pos + size));
      const candidates = await eligible(ctx, deviceProfile, chunk, seenSession, useIncludeSeen);
      // Parallelize at most four metadata listings and never start one for
      // an item beyond the current page's remaining capacity.
      let offset = 0;
      while (offset < chunk.length && cards.length < capacity) {
        const window = chunk.slice(offset, offset + Math.min(4, capacity - cards.length));
        const checked = await Promise.all(window.map(async (releaseId, index) => {
          const item = candidates.get(candidateKey(releaseId, deviceProfile));
          if (!item || projects.has(item.projectIdentity) || !supports(item, deviceProfile, query)
            || !await intact(ctx, item)) return null;
          const { manifest, profile, projectIdentity, title, lastSeq } = item;
          const presentation = { candidateId: candidatePrefix + (pos + index), releaseId, projectIdentity };
          const ticket = await issueTicket(ctx.config.hashPepper, viewer.sessionHash, batchId, presentation,
            deviceProfile, profile.manifestDigest, ctx.now().getTime(), v2, useIncludeSeen);
          return {
            ...presentation, ...(v2 ? {kind: "signed_autoplay" as const} : {}), ticket, title, deviceProfile, manifestDigest: profile.manifestDigest,
            entry: manifest.entry, artifactDigest: manifest.artifactDigest, remix: manifest.remix,
            poster: manifest.splash.poster.extension,
            ...(useIncludeSeen && lastSeq > 0 ? { seqFloor: lastSeq } : {}),
          };
        }));
        for (const card of checked) {
          if (!card || projects.has(card.projectIdentity)) continue;
          projects.add(card.projectIdentity);
          cards.push(card);
        }
        // Advance past examined skips, never past unconsumed SQL results.
        offset += window.length;
        pos += window.length;
      }
    }
    if (trial && !projects.has(trial.projectIdentity)) cards.push(trial);
    const binding = { sessionHash: viewer.sessionHash, filterHash, deviceProfile, contractVersion: 1 } as const;
    const nextCursor = pos === ids.length ? null : await (await cursorSigner(ctx, v2)).sign({
      ...binding, batchId, lastScanned: pos, expiresAt: new Date(slate.expires).toISOString(),
    });
    return { cards, nextCursor, includeSeen: useIncludeSeen };
  };

  let pass = await scanPass(requestedIncludeSeen, startPos, initialFilterHash);
  // Zero-empty SSR fallback: when all eligible games are already seen, fall back to the fixed recycled slate.
  if (
    shell &&
    cursor === null &&
    !query.has("includeSeen") &&
    pass.cards.length === 0 &&
    pass.nextCursor === null &&
    slate.ids.length > 0
  ) {
    pass = await scanPass(true, 0, await computeFilterHash("1"));
  }
  if (await revision(ctx) !== current) return jsonFail("CONFLICT", "Play catalog changed, retry this page");
  return {
    deviceProfile,
    filters: new URLSearchParams(FILTERS.flatMap(k => query.has(k) ? [[k, query.get(k)!] as [string, string]] : [])).toString(),
    anonymous: viewer.userId === null,
    includeSeen: pass.includeSeen,
    page: PlayFeedPageSchema.parse({
      ...(v2 ? { version: 2 } : {}),
      batchId,
      catalogRevision: current,
      cards: pass.cards,
      nextCursor: pass.nextCursor,
    }),
    headers: {
      "x-play-session-id": viewer.sessionId,
      "set-cookie": buildHostOnlyCookieHeader({
        name: SESSION_COOKIE, value: viewer.sessionId, sameSite: "Strict", maxAgeSeconds: SESSION_TTL,
      }),
    },
  };
}
