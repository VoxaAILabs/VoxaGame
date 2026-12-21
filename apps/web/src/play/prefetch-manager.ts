import {
  buildPortalCoverUrl,
  WEB_STUDIO_ROUTES,
  type NormalizedCloudOriginConfig,
  type PlayManifest,
} from "@pressmake/cloud-contract";
import { PlayDigestSchema } from "@pressmake/protocol/play";
import { presentationQuery } from "./feed-client.js";
import { isSlowConnection } from "./device-profile.js";
import type { PlayFeedCard, PlayFeedClient, PlayNetworkHealth } from "./types.js";

export const DEFAULT_MAX_PREWARM_BYTES = 384 * 1024; // 384 KiB
export const DEFAULT_PREFETCH_THRESHOLD = 2;

export type PrefetchDisabledReason =
  | "playing"
  | "hidden"
  | "save_data"
  | "slow_network"
  | "low_battery"
  | "context_lost"
  | "recent_recovery";

export interface PrefetchUpdateParams {
  readonly batchId?: string;
  readonly cards: readonly PlayFeedCard[];
  readonly currentIndex: number;
  readonly swipeDirection: 1 | -1;
  readonly isPlaying: boolean;
  readonly health: PlayNetworkHealth;
}

export interface PrefetchPagingParams {
  readonly cardsLength: number;
  readonly currentIndex: number;
  readonly hasMore: boolean;
  readonly loadingNextPage: boolean;
  readonly isPlaying: boolean;
  readonly hidden: boolean;
}

export interface PrefetchManagerStats {
  readonly disabledReason: PrefetchDisabledReason | null;
  readonly activeTaskCount: number;
  readonly abortedCount: number;
  readonly prewarmedBytes: number;
  readonly prewarmedPosterUrls: readonly string[];
  readonly prewarmedManifestReleaseIds: readonly string[];
  readonly prewarmedRuntimeUrls: readonly string[];
}

export interface PlayPrefetchManagerOptions {
  readonly client: PlayFeedClient;
  readonly origins: NormalizedCloudOriginConfig;
  readonly maxPrewarmBytes?: number;
  readonly prefetchThreshold?: number;
}

export function getPrefetchDisabledReason(
  isPlaying: boolean,
  health: PlayNetworkHealth,
): PrefetchDisabledReason | null {
  if (isPlaying) return "playing";
  if (health.hidden) return "hidden";
  if (health.saveData) return "save_data";
  if (isSlowConnection(health)) return "slow_network";
  if (health.lowBattery) return "low_battery";
  if (health.contextLostCount > 0) return "context_lost";
  if (health.recentlyRecovered) return "recent_recovery";
  return null;
}

/**
 * Two-tier conservative prefetch window manager.
 * - Tier 1 (`N+1` or `N-1` on backward swipe): poster + manifest metadata + bounded approved
 *   platform runtime pre-warm (`<= 384 KiB` default). NEVER executes untrusted JS or creates
 *   offscreen iframes / WebGL / AudioContexts.
 * - Tier 2 (`N+2` or `N-2` on backward swipe): lightweight poster only when network & battery
 *   are healthy.
 * - Immediately aborts all in-flight speculative requests when active play begins, or on
 *   `saveData`, slow network, low battery, hidden tab, `CONTEXT_LOST`, or recent recovery.
 */
export class PlayPrefetchManager {
  private readonly client: PlayFeedClient;
  private readonly origins: NormalizedCloudOriginConfig;
  private readonly maxPrewarmBytes: number;
  private readonly prefetchThreshold: number;

  private readonly activeTasks = new Map<string, AbortController>();
  private readonly prewarmedPosters = new Set<string>();
  private readonly prewarmedManifests = new Map<string, PlayManifest>();
  private readonly prewarmedRuntimes = new Set<string>();
  private prewarmedBytes = 0;
  private abortedCount = 0;
  private disabledReason: PrefetchDisabledReason | null = null;
  private destroyed = false;

  constructor(options: PlayPrefetchManagerOptions) {
    this.client = options.client;
    this.origins = options.origins;
    this.maxPrewarmBytes = Math.max(0, options.maxPrewarmBytes ?? DEFAULT_MAX_PREWARM_BYTES);
    this.prefetchThreshold = Math.max(1, options.prefetchThreshold ?? DEFAULT_PREFETCH_THRESHOLD);
  }

  getManifest(releaseId: string): PlayManifest | null {
    return this.prewarmedManifests.get(releaseId) ?? null;
  }

  setManifest(manifest: PlayManifest): void {
    this.prewarmedManifests.set(manifest.releaseId, manifest);
  }

  shouldFetchNextPage(params: PrefetchPagingParams): boolean {
    if (this.destroyed || !params.hasMore || params.loadingNextPage || params.hidden) {
      return false;
    }
    if (params.isPlaying) {
      return false;
    }
    if (params.cardsLength === 0) {
      return true;
    }
    const unconsumedAhead = Math.max(0, params.cardsLength - 1 - params.currentIndex);
    return unconsumedAhead <= this.prefetchThreshold;
  }

  abortAll(): void {
    for (const [key, controller] of this.activeTasks.entries()) {
      this.activeTasks.delete(key);
      if (!controller.signal.aborted) {
        this.abortedCount += 1;
        controller.abort();
      }
    }
  }

  updateWindow(params: PrefetchUpdateParams): PrefetchDisabledReason | null {
    if (this.destroyed) {
      this.abortAll();
      return "hidden";
    }

    const reason = getPrefetchDisabledReason(params.isPlaying, params.health);
    this.disabledReason = reason;
    if (reason !== null) {
      this.abortAll();
      return reason;
    }

    const { cards, currentIndex, swipeDirection } = params;
    const tier1Card = cards[currentIndex + swipeDirection] ?? null;
    const tier2Card = cards[currentIndex + swipeDirection * 2] ?? null;

    const allowedKeys = new Set<string>();
    const allowedReleases = new Set<string>();
    for (let offset = -2; offset <= 2; offset += 1) {
      const card = cards[currentIndex + offset];
      if (card) allowedReleases.add(card.releaseId);
    }

    // Evict manifests outside the ±2 window to bound memory.
    for (const releaseId of this.prewarmedManifests.keys()) {
      if (!allowedReleases.has(releaseId)) {
        this.prewarmedManifests.delete(releaseId);
      }
    }

    if (tier1Card) {
      allowedKeys.add(`poster:${tier1Card.releaseId}`);
      if (tier1Card.kind !== "ugc_poster_click") {
        allowedKeys.add(`manifest:${tier1Card.releaseId}`);
        allowedKeys.add(`runtime:${tier1Card.releaseId}`);
      }
    }
    if (tier2Card) {
      allowedKeys.add(`poster:${tier2Card.releaseId}`);
    }

    // Cancel any in-flight work that fell out of the directional prefetch window.
    for (const [key, controller] of this.activeTasks.entries()) {
      if (!allowedKeys.has(key)) {
        this.activeTasks.delete(key);
        if (!controller.signal.aborted) {
          this.abortedCount += 1;
          controller.abort();
        }
      }
    }

    // Tier 1 (N+1 or N-1): poster + optional metadata manifest + bounded approved runtime pre-warm.
    if (tier1Card) {
      this.schedulePosterPrewarm(tier1Card);
      if (tier1Card.kind !== "ugc_poster_click") this.scheduleTier1MetadataAndRuntime(tier1Card, params.batchId);
    }

    // Tier 2 (N+2 or N-2): lightweight poster only.
    if (tier2Card) {
      this.schedulePosterPrewarm(tier2Card);
    }

    return null;
  }

  getStats(): PrefetchManagerStats {
    return {
      disabledReason: this.disabledReason,
      activeTaskCount: this.activeTasks.size,
      abortedCount: this.abortedCount,
      prewarmedBytes: this.prewarmedBytes,
      prewarmedPosterUrls: [...this.prewarmedPosters],
      prewarmedManifestReleaseIds: [...this.prewarmedManifests.keys()],
      prewarmedRuntimeUrls: [...this.prewarmedRuntimes],
    };
  }

  destroy(): void {
    this.destroyed = true;
    this.abortAll();
    this.prewarmedManifests.clear();
  }

  private schedulePosterPrewarm(card: PlayFeedCard): void {
    if (!this.client.prewarmPoster) return;
    const posterUrl = buildPortalCoverUrl(card.releaseId, card.poster, this.origins);
    if (this.prewarmedPosters.has(posterUrl)) return;
    const key = `poster:${card.releaseId}`;
    if (this.activeTasks.has(key)) return;

    const controller = new AbortController();
    this.activeTasks.set(key, controller);
    void this.client
      .prewarmPoster(posterUrl, controller.signal)
      .then(() => {
        if (!controller.signal.aborted && !this.destroyed) {
          this.prewarmedPosters.add(posterUrl);
        }
      })
      .catch(() => {
        // Speculative poster pre-warm errors are non-fatal.
      })
      .finally(() => {
        if (this.activeTasks.get(key) === controller) {
          this.activeTasks.delete(key);
        }
      });
  }

  private scheduleTier1MetadataAndRuntime(card: PlayFeedCard, batchId?: string): void {
    const cached = this.prewarmedManifests.get(card.releaseId);
    if (cached) {
      this.scheduleApprovedRuntimePrewarm(card.releaseId, cached);
      return;
    }
    if (!this.client.fetchManifest) return;
    const key = `manifest:${card.releaseId}`;
    if (this.activeTasks.has(key)) return;

    const controller = new AbortController();
    this.activeTasks.set(key, controller);
    void this.client
      .fetchManifest(card.releaseId, controller.signal, batchId ? presentationQuery(card, batchId) : undefined)
      .then((manifest) => {
        if (controller.signal.aborted || this.destroyed || !manifest) return;
        this.prewarmedManifests.set(card.releaseId, manifest);
        if (this.disabledReason === null) {
          this.scheduleApprovedRuntimePrewarm(card.releaseId, manifest);
        }
      })
      .catch(() => {
        // Non-fatal speculative manifest failure.
      })
      .finally(() => {
        if (this.activeTasks.get(key) === controller) {
          this.activeTasks.delete(key);
        }
      });
  }

  private scheduleApprovedRuntimePrewarm(releaseId: string, manifest: PlayManifest): void {
    if (!this.client.prewarmRuntime || !manifest.sharedRuntime) return;
    if (!PlayDigestSchema.safeParse(manifest.sharedRuntime.digest).success) return;

    const remainingBytes = this.maxPrewarmBytes - this.prewarmedBytes;
    if (remainingBytes <= 0) return;

    // Strictly restrict runtime pre-warming to the approved immutable platform runtime prefix.
    const runtimeUrl = `${this.origins.portalOrigin}${WEB_STUDIO_ROUTES.runtimePrefix}${manifest.sharedRuntime.digest}/runtime.js`;
    if (this.prewarmedRuntimes.has(runtimeUrl)) return;

    const key = `runtime:${releaseId}`;
    if (this.activeTasks.has(key)) return;

    const controller = new AbortController();
    this.activeTasks.set(key, controller);
    void this.client
      .prewarmRuntime(runtimeUrl, remainingBytes, controller.signal)
      .then((bytesRead) => {
        if (controller.signal.aborted || this.destroyed) return;
        const clamped = Math.max(0, Math.min(remainingBytes, Math.trunc(bytesRead)));
        this.prewarmedBytes += clamped;
        this.prewarmedRuntimes.add(runtimeUrl);
      })
      .catch(() => {
        // Speculative runtime pre-warm errors are non-fatal.
      })
      .finally(() => {
        if (this.activeTasks.get(key) === controller) {
          this.activeTasks.delete(key);
        }
      });
  }
}
