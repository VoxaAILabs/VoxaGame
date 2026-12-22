import {
  normalizeCloudOriginConfig,
  PlayFeedPageSchema,
  PlayManifestSchema,
  PlayObservationBatchSchema,
  WEB_STUDIO_ROUTES,
  type CloudOriginConfigInput,
  type NormalizedCloudOriginConfig,
  type PlayFeedPage,
  type PlayManifest,
  type PlayObservationBatch,
} from "@pressmake/cloud-contract";
import type { PlayFeedCard, PlayFeedClient, PlayFeedFetchParams, PlayLikeResult } from "./types.js";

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
        throw new Error(`Play feed unavailable (${response.status})`);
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

    async prewarmPoster(url: string, signal: AbortSignal): Promise<void> {
      const target = new URL(url, origins.portalOrigin);
      if (target.origin !== origins.portalOrigin) {
        return;
      }
      const response = await fetchFn(target.toString(), {
        method: "GET",
        credentials: "same-origin",
        signal,
      });
      if (response.ok) {
        await response.arrayBuffer();
      }
    },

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
