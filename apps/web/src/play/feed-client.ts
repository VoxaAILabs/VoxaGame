import {
  normalizeCloudOriginConfig,
  PlayFeedPageSchema,
  PlayManifestSchema,
  PlayObservationBatchSchema,
  WEB_STUDIO_ROUTES,
  type CloudOriginConfigInput,
  type NormalizedCloudOriginConfig,
  type PlayFeedCursor,
  type PlayFeedPage,
  type PlayManifest,
  type PlayObservationBatch,
} from "@pressmake/cloud-contract";
import type { PlayClock, PlayFeedCard, PlayFeedClient, PlayFeedFetchParams, PlayLikeResult } from "./types.js";

// Matches the server slate ceiling (512 max candidates / 64 scanned per request).
export const MAX_EMPTY_FEED_CURSOR_HOPS = 8;

export const FEED_TIMEOUT_MS = 7_000;

// One deadline spans every cursor hop. Race cancellation as well as forwarding
// the signal so that a stalled body reader cannot hold navigation open.
export async function boundedFeedRequest(
  client: PlayFeedClient,
  params: PlayFeedFetchParams,
  clock: PlayClock,
  deadline: number,
): Promise<PlayFeedPage> {
  const request = new AbortController();
  const abort = () => request.abort();
  const remaining = deadline - clock.now();
  if (params.signal.aborted || remaining <= 0) throw new Error("Feed request cancelled");
  params.signal.addEventListener("abort", abort, { once: true });
  const timer = clock.setTimeout(abort, remaining);
  try {
    return await Promise.race([
      new Promise<never>((_, reject) => request.signal.addEventListener("abort",
        () => reject(new Error("Feed request cancelled")), { once: true })),
      client.fetchFeed({ ...params, signal: request.signal }),
    ]);
  } finally {
    clock.clearTimeout(timer);
    params.signal.removeEventListener("abort", abort);
  }
}

export class PlayFeedHttpError extends Error {
  readonly status: number;

  constructor(status: number, message = `Play feed unavailable (${status})`) {
    super(message);
    this.name = "PlayFeedHttpError";
    this.status = status;
  }
}

export function isInvalidPlayCursorError(err: unknown): boolean {
  if (err instanceof PlayFeedHttpError) {
    return err.status === 400 || err.status === 409;
  }
  if (err && typeof err === "object" && "status" in err) {
    const status = (err as { status?: unknown }).status;
    if (status === 400 || status === 409) return true;
  }
  return err instanceof Error && /\((?:400|409)\)/.test(err.message);
}

export interface FetchNonEmptyFeedPageParams {
  readonly fetchPage: (
    cursor: PlayFeedCursor | null,
    includeSeen: boolean,
    afterProject: string | null,
  ) => Promise<PlayFeedPage>;
  readonly initialPage?: PlayFeedPage;
  readonly startCursor: PlayFeedCursor | null;
  readonly includeSeen: boolean;
  readonly afterProject: string | null;
  readonly allowRecycleFallback: boolean;
  readonly expectedBatchId?: string | null;
  readonly onCursorReset?: () => void;
}

export interface FetchNonEmptyFeedPageResult {
  readonly page: PlayFeedPage;
  readonly lastRequestCursor: PlayFeedCursor | null;
  readonly includeSeen: boolean;
  readonly afterProject: string | null;
  readonly restartedFromFresh: boolean;
}

async function scanSingleFeedMode(params: {
  readonly fetchPage: FetchNonEmptyFeedPageParams["fetchPage"];
  readonly initialPage?: PlayFeedPage;
  readonly startCursor: PlayFeedCursor | null;
  readonly includeSeen: boolean;
  readonly afterProject: string | null;
  readonly expectedBatchId?: string | null;
  readonly onCursorReset?: () => void;
}): Promise<FetchNonEmptyFeedPageResult> {
  let lastRequestCursor = params.startCursor;
  let restartedFromFresh = false;
  let retriedInvalidCursor = false;
  const seenCursors = new Set<string>();
  if (params.startCursor) seenCursors.add(params.startCursor);

  const fetchWithCursorRecovery = async (
    reqCursor: PlayFeedCursor | null,
  ): Promise<{
    readonly page: PlayFeedPage;
    readonly usedCursor: PlayFeedCursor | null;
    readonly reset: boolean;
  }> => {
    try {
      const fetched = await params.fetchPage(reqCursor, params.includeSeen, params.afterProject);
      if (
        params.expectedBatchId &&
        reqCursor !== null &&
        !restartedFromFresh &&
        fetched.batchId !== params.expectedBatchId
      ) {
        throw new PlayFeedHttpError(409, "Unexpected play batch (409)");
      }
      return { page: fetched, usedCursor: reqCursor, reset: false };
    } catch (err) {
      if (reqCursor !== null && !retriedInvalidCursor && isInvalidPlayCursorError(err)) {
        retriedInvalidCursor = true;
        params.onCursorReset?.();
        seenCursors.clear();
        const fresh = await params.fetchPage(null, params.includeSeen, params.afterProject);
        return { page: fresh, usedCursor: null, reset: true };
      }
      throw err;
    }
  };

  let page: PlayFeedPage;
  if (params.initialPage) {
    page = params.initialPage;
  } else {
    const first = await fetchWithCursorRecovery(params.startCursor);
    page = first.page;
    lastRequestCursor = first.usedCursor;
    if (first.reset) restartedFromFresh = true;
  }

  let hops = 0;
  while (page.cards.length === 0 && page.nextCursor !== null) {
    if (hops >= MAX_EMPTY_FEED_CURSOR_HOPS || seenCursors.has(page.nextCursor)) {
      page = { ...page, nextCursor: null };
      break;
    }
    seenCursors.add(page.nextCursor);
    hops += 1;
    const next = await fetchWithCursorRecovery(page.nextCursor);
    page = next.page;
    lastRequestCursor = next.usedCursor;
    if (next.reset) {
      restartedFromFresh = true;
      hops = 0;
    }
  }

  return {
    page,
    lastRequestCursor,
    includeSeen: params.includeSeen,
    afterProject: params.afterProject,
    restartedFromFresh,
  };
}

/**
 * Shared bounded page scanner used across initial load, anonymous poster resolution,
 * recovery, pagination, and recycled passes:
 * - Follows valid non-repeating cursors across empty scan windows (capped at 512/64 = 8 hops).
 * - Recovers once from an expired/invalid cursor (400/409) by retrying from cursor=null while
 *   keeping transient 5xx/network errors retryable.
 * - Falls back to includeSeen=1 only after confirming the unseen stream is truly exhausted.
 */
export async function fetchNonEmptyFeedPage(
  params: FetchNonEmptyFeedPageParams,
): Promise<FetchNonEmptyFeedPageResult> {
  const primary = await scanSingleFeedMode({
    fetchPage: params.fetchPage,
    ...(params.initialPage ? { initialPage: params.initialPage } : {}),
    startCursor: params.startCursor,
    includeSeen: params.includeSeen,
    afterProject: params.includeSeen ? params.afterProject : null,
    ...(params.expectedBatchId !== undefined ? { expectedBatchId: params.expectedBatchId } : {}),
    ...(params.onCursorReset ? { onCursorReset: params.onCursorReset } : {}),
  });
  if (primary.page.cards.length > 0 || primary.includeSeen || !params.allowRecycleFallback) {
    return primary;
  }
  params.onCursorReset?.();
  const recycled = await scanSingleFeedMode({
    fetchPage: params.fetchPage,
    startCursor: null,
    includeSeen: true,
    afterProject: params.afterProject,
    ...(params.onCursorReset ? { onCursorReset: params.onCursorReset } : {}),
  });
  return { ...recycled, restartedFromFresh: true };
}

export function presentationQuery(card: PlayFeedCard, batchId: string) {
  return new URLSearchParams({profile: card.deviceProfile, ticket: card.ticket,
    projectIdentity: card.projectIdentity, candidateId: card.candidateId, batchId});
}

export const INITIAL_FEED_SCRIPT_ID = "voxa-play-initial-feed" as const;

export interface HttpPlayFeedClientOptions {
  readonly origins?: CloudOriginConfigInput | NormalizedCloudOriginConfig;
  readonly sessionId?: string;
  readonly fetchImpl?: typeof fetch;
}

function unwrapEnvelope(payload: unknown): unknown {
  if (
    payload &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    "ok" in payload &&
    (payload as Record<string, unknown>).ok === true &&
    "data" in payload
  ) {
    return (payload as { data: unknown }).data;
  }
  return payload;
}

export function readInitialFeedFromDocument(doc: Document): PlayFeedPage | null {
  const scriptEl = doc.getElementById(INITIAL_FEED_SCRIPT_ID);
  if (!scriptEl || !scriptEl.textContent) return null;
  try {
    const parsed = PlayFeedPageSchema.safeParse(unwrapEnvelope(JSON.parse(scriptEl.textContent)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function createHttpPlayFeedClient(
  options: HttpPlayFeedClientOptions = {},
): PlayFeedClient {
  const origins = normalizeCloudOriginConfig(options.origins);
  const fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  return {
    async fetchFeed(params: PlayFeedFetchParams): Promise<PlayFeedPage> {
      const url = new URL(`${WEB_STUDIO_ROUTES.playApi}/feed`, origins.portalOrigin);
      url.searchParams.set("profile", params.profile);
      url.searchParams.set("v", "2");
      if (params.refreshReleaseId) url.searchParams.set("refreshReleaseId", params.refreshReleaseId);
      if (params.cursor) {
        url.searchParams.set("cursor", params.cursor);
      }
      if (params.includeSeen) {
        url.searchParams.set("includeSeen", "1");
        if (params.afterProject) {
          url.searchParams.set("afterProject", params.afterProject);
        }
      }
      if (options.sessionId) url.searchParams.set("sessionId", options.sessionId);

      const response = await fetchFn(url.toString(), {
        method: "GET",
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal: params.signal,
      });
      if (!response.ok) {
        throw new PlayFeedHttpError(response.status);
      }
      const json: unknown = await response.json();
      return PlayFeedPageSchema.parse(unwrapEnvelope(json));
    },

    async fetchManifest(releaseId: string, signal: AbortSignal, presentation?: URLSearchParams): Promise<PlayManifest | null> {
      const url = new URL(
        `${WEB_STUDIO_ROUTES.playApi}/releases/${encodeURIComponent(releaseId)}/manifest`,
        origins.portalOrigin,
      );
      if (presentation) url.search = presentation.toString();
      const response = await fetchFn(url.toString(), {
        method: "GET",
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal,
      });
      if (!response.ok) return null;
      const json: unknown = await response.json();
      const parsed = PlayManifestSchema.safeParse(unwrapEnvelope(json));
      return parsed.success ? parsed.data : null;
    },

    async postObservations(
      batch: PlayObservationBatch,
      signal: AbortSignal,
      keepalive = false,
    ): Promise<void> {
      const validated = PlayObservationBatchSchema.parse(batch);
      const url = new URL(`${WEB_STUDIO_ROUTES.playApi}/observations`, origins.portalOrigin);
      const response = await fetchFn(url.toString(), {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(validated),
        signal,
        ...(keepalive ? { keepalive: true } : {}),
      });
      if (!response.ok) {
        throw new Error(`Observation flush failed (${response.status})`);
      }
    },

    async toggleLike(
      releaseId: string,
      liked: boolean,
      signal: AbortSignal,
    ): Promise<PlayLikeResult> {
      const url = new URL(
        `/api/v1/releases/${encodeURIComponent(releaseId)}/like`,
        origins.portalOrigin,
      );
      const response = await fetchFn(url.toString(), {
        method: liked ? "POST" : "DELETE",
        credentials: "same-origin",
        headers: { accept: "application/json" },
        signal,
      });
      if (!response.ok) {
        throw new Error(`Like action failed (${response.status})`);
      }
      const raw: unknown = unwrapEnvelope(await response.json());
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const rec = raw as Record<string, unknown>;
        return {
          liked: typeof rec.liked === "boolean" ? rec.liked : liked,
          likeCount: typeof rec.likeCount === "number" ? rec.likeCount : 0,
        };
      }
      return { liked, likeCount: 0 };
    },

    // Browser poster requests belong to the virtualized image nodes. A
    // second fetch here would read the same cover again without decoding it.
    async prewarmRuntime(url: string, maxBytes: number, signal: AbortSignal): Promise<number> {
      if (maxBytes <= 0) return 0;
      const target = new URL(url, origins.portalOrigin);
      if (
        target.origin !== origins.portalOrigin ||
        !target.pathname.startsWith(WEB_STUDIO_ROUTES.runtimePrefix)
      ) {
        return 0;
      }

      // Pure non-executing byte pre-warm strictly bounded by maxBytes.
      const response = await fetchFn(target.toString(), {
        method: "GET",
        credentials: "omit",
        signal,
      });
      if (!response.ok) return 0;
      const declaredLength = Number(response.headers.get("content-length") ?? "0");
      if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        await response.body?.cancel();
        return 0;
      }

      if (!response.body) {
        const buf = await response.arrayBuffer();
        return Math.min(buf.byteLength, maxBytes);
      }

      const reader = response.body.getReader();
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            await reader.cancel();
            return maxBytes;
          }
        }
        return total;
      } finally {
        reader.releaseLock();
      }
    },
  };
}
