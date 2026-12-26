import "./play.css";
import {
  isValidReleaseId,
  PlayDeviceProfileSchema,
  buildPortalCoverUrl,
  type PlayFeedPage,
  normalizeCloudOriginConfig,
  WEB_STUDIO_ROUTES,
  type CloudOriginConfigInput,
} from "@pressmake/cloud-contract";
import { PlayReleaseIdSchema } from "@pressmake/protocol/play";
import { browserFilters, browserGraphics, readBrowserDeviceProfile, readBrowserNetworkHealth } from "./device-profile.js";
import {
  INITIAL_FEED_SCRIPT_ID,
  createHttpPlayFeedClient,
  fetchNonEmptyFeedPage,
  readInitialFeedFromDocument,
} from "./feed-client.js";
import { PlayFeedController } from "./feed-controller.js";
import { createBrowserIframeMountFactory, mountPlayHostDocument } from "./mount-host.js";
import { createBrowserStorageAdapter, clearRecoveryCheckpoint, recoveryStorage, loadRecoveryCheckpoint } from "./persistence.js";
import { mountPlayFeedView, PLAY_ZH } from "./play-view.js";
import type { PlayFeedClient, PlayMountFactory, PlayRemixIntent, PlayStateStorage } from "./types.js";

export * from "./types.js";
export * from "./protocol-channel.js";
export * from "./device-profile.js";
export * from "./persistence.js";
export * from "./mount-host.js";
export * from "./prefetch-manager.js";
export * from "./telemetry.js";
export * from "./feed-controller.js";
export * from "./feed-client.js";
export * from "./play-view.js";

export interface OpenPlayOptions {
  readonly client?: PlayFeedClient;
  readonly mountFactory?: PlayMountFactory;
  readonly storage?: PlayStateStorage;
  readonly origins?: CloudOriginConfigInput;
  readonly onNavigateRemix?: (intent: PlayRemixIntent) => void;
}

const activeSessions = new WeakMap<HTMLElement, () => void>();

export function teardownPreviousSession(root: HTMLElement): void {
  const cleanup = activeSessions.get(root);
  if (cleanup) {
    activeSessions.delete(root);
    cleanup();
  }
}

/**
 * Entrypoint for `/play` and `/play/mount/{releaseId}` wired from `apps/web/src/router.ts`.
 * Fails closed (`503`) if invoked outside a real DOM runtime.
 */
export async function openPlay(root: HTMLElement, url: URL, options: OpenPlayOptions = {}): Promise<number> {
  const doc = root?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const win = doc?.defaultView ?? (typeof window !== "undefined" ? window : null);

  if (!root || !doc || !win || typeof root.appendChild !== "function") {
    if (root) {
      root.textContent = doc?.documentElement?.lang?.startsWith("zh") ? PLAY_ZH["Play is unavailable"] : "Play is unavailable";
    }
    return 503;
  }

  teardownPreviousSession(root);

  const origins = normalizeCloudOriginConfig({
    portalOrigin: url.origin,
    ...(options.origins ?? {}),
  });

  // Route 1: Lightweight same-origin mount host (`/play/mount/{releaseId}`)
  if (url.pathname.startsWith(WEB_STUDIO_ROUTES.mountPrefix)) {
    const releaseId = url.pathname.slice(WEB_STUDIO_ROUTES.mountPrefix.length);
    if (!isValidReleaseId(releaseId) || !PlayReleaseIdSchema.safeParse(releaseId).success) {
      root.textContent = doc?.documentElement?.lang?.startsWith("zh") ? PLAY_ZH["Play is unavailable"] : "Play is unavailable";
      return 404;
    }
    const hostSession = mountPlayHostDocument(root, win, releaseId, origins);
    activeSessions.set(root, () => hostSession.destroy());
    return 200;
  }

  // Route 2: Vertical instant-play feed shell (`/play`)
  if (url.pathname !== WEB_STUDIO_ROUTES.play) {
    root.textContent = doc?.documentElement?.lang?.startsWith("zh") ? PLAY_ZH["Play is unavailable"] : "Play is unavailable";
    return 404;
  }

  const explicit = url.searchParams.getAll("profile");
  const fixed = PlayDeviceProfileSchema.safeParse(explicit[0]).data;
  if (explicit.length > 1 || (explicit.length && !fixed)) return 400;
  const remember = (profile: string) => {
    if (!win.matchMedia && typeof win.navigator?.maxTouchPoints !== "number") return;
    try {
      doc.cookie = "__Host-pm_play_profile=" + profile + "; Path=/; Secure; SameSite=Strict; Max-Age=900";
    } catch { /* A blocked cookie only affects SSR hints on the next navigation. */ }
  };
  const actual = readBrowserDeviceProfile(win);
  remember(actual);
  const deviceProfile = fixed ?? actual;
  const sessionId = root.dataset.sessionId || crypto.randomUUID();
  const storage = options.storage ?? createBrowserStorageAdapter(win);
  const graphics = browserGraphics(doc);
  let stageRef: HTMLElement | null = null;
  const measure = () => browserFilters(win, url, graphics, stageRef?.parentElement?.getBoundingClientRect?.());
  let filters = measure();
  const script = doc.getElementById(INITIAL_FEED_SCRIPT_ID);
  const initial = readInitialFeedFromDocument(doc);
  const aligned = root.dataset.posters !== "1" && !!initial && root.dataset.profile === deviceProfile && script?.dataset?.profile === deviceProfile &&
    script.dataset.sessionId === sessionId && root.dataset.sessionId === sessionId &&
    (!url.searchParams.has("sessionId") || url.searchParams.get("sessionId") === sessionId) &&
    root.dataset.filters === filters && script.dataset.filters === filters &&
    initial.cards.every(card => card.deviceProfile === deviceProfile);
  // Consume the inert payload only once. A second activation needs fresh tickets.
  script?.remove?.();
  const checkpoint = () => recoveryStorage(storage, sessionId, deviceProfile, filters);
  clearRecoveryCheckpoint(storage);
  if (script && !aligned) {
    clearRecoveryCheckpoint(checkpoint());
    const stale = PlayDeviceProfileSchema.safeParse(script.dataset?.profile).data;
    if (stale) clearRecoveryCheckpoint(recoveryStorage(storage, script.dataset.sessionId ?? sessionId,
      stale, script.dataset.filters ?? ""));
  }
  const client = options.client ?? createHttpPlayFeedClient({
    origins, sessionId,
    fetchImpl(input, init) {
      const request = new URL(String(input));
      if (request.pathname === WEB_STUDIO_ROUTES.playApi + "/feed") {
        for (const [key, value] of new URLSearchParams(filters)) request.searchParams.set(key, value);
      }
      return win.fetch(request, init);
    },
  });
  const initialNetworkHealth = readBrowserNetworkHealth(win, doc);
  let browserMountFactory: PlayMountFactory | null = null;

  const mountFactory: PlayMountFactory = options.mountFactory ?? {
    async createMount(params) {
      if (!stageRef) {
        throw new Error("Play stage container is not mounted");
      }
      if (!browserMountFactory) {
        browserMountFactory = createBrowserIframeMountFactory({
          stageElement: stageRef,
          win,
          doc,
          portalOrigin: origins.portalOrigin,
        });
      }
      return browserMountFactory.createMount(params);
    },
  };

  let firstPage: PlayFeedPage | undefined = aligned ? initial : undefined;
  let firstPageIncludeSeen = aligned && script?.dataset?.includeSeen === "1";
  const controller = new PlayFeedController({
    client,
    sessionId,
    mountFactory,
    origins,
    storage,
    filterKey: () => filters,
    deviceProfile,
    initialNetworkHealth,
    portalPath: `${url.pathname}${url.search}`,
    onNavigateRemix:
      options.onNavigateRemix ??
      ((intent) => {
        win.location.assign(intent.targetUrl);
      }),
    onShare: async ({ title, url: shareUrl }) => {
      const nav = win.navigator as Navigator & {
        share?: (data: { title?: string; url?: string }) => Promise<void>;
        clipboard?: { writeText?: (text: string) => Promise<void> };
      };
      if (typeof nav.share === "function") {
        await nav.share({ title, url: shareUrl });
      } else if (nav.clipboard && typeof nav.clipboard.writeText === "function") {
        await nav.clipboard.writeText(shareUrl);
      }
    },
  });

  let inert = false;
  const view = mountPlayFeedView({ root, win, doc, controller, onProfileChange(profile) {
    remember(profile);
    if (fixed || profile === controller.getState().deviceProfile) return;
    if (inert) {
      // An anonymous poster remains inert across rotation, even during a fetch.
      void openPlay(root, url, options);
      return;
    }
    filters = measure();
    firstPage = undefined;
    firstPageIncludeSeen = false;
    void controller.updateDeviceProfile(profile);
  }});
  stageRef = view.stageElement;
  const measured = measure();
  if (measured !== filters) {
    filters = measured;
    firstPage = undefined;
    firstPageIncludeSeen = false;
    if (script) clearRecoveryCheckpoint(checkpoint());
  }
  inert = root.dataset.anonymous === "1" && !loadRecoveryCheckpoint(checkpoint());

  const lifetime = new AbortController();
  activeSessions.set(root, () => {
    lifetime.abort();
    view.destroy();
    controller.destroy();
  });

  const targetReleaseId = url.searchParams.get("releaseId") ?? undefined;
  const start = () => {
    inert = false;
    return controller.start({
      ...(firstPage ? {page: firstPage} : {}),
      ...(firstPageIncludeSeen ? { includeSeen: true } : {}),
      resumeFromStorage: true,
      ...(targetReleaseId ? { targetReleaseId } : {}),
    });
  };
  // The inert SSR first card may be for another device or an empty cursor window.
  // Resolve through the unified page scanner, and NEVER mount a live iframe before interaction.
  if (inert) {
    // Refresh the poster only. Never start a game as a side effect of retry.
    const retry = () => {
      if (!lifetime.signal.aborted) void openPlay(root, url, options);
    };
    try {
      const resolved = await fetchNonEmptyFeedPage({
        fetchPage: async (cursor, includeSeen, afterProject) => {
          const fetched = await client.fetchFeed({
            profile: deviceProfile,
            cursor,
            signal: lifetime.signal,
            ...(includeSeen ? { includeSeen: true } : {}),
            ...(includeSeen && afterProject ? { afterProject } : {}),
          });
          if (fetched.cards.some(card => card.deviceProfile !== deviceProfile)) {
            throw new Error("Unexpected play device");
          }
          return fetched;
        },
        ...(firstPage ? { initialPage: firstPage } : {}),
        startCursor: null,
        includeSeen: firstPageIncludeSeen,
        afterProject: null,
        allowRecycleFallback: true,
      });
      if (lifetime.signal.aborted) return 404;
      firstPage = resolved.page;
      firstPageIncludeSeen = resolved.includeSeen;
      if (firstPage.cards.some(card => card.deviceProfile !== deviceProfile)) throw new Error("Unexpected play device");
      const card = firstPage.cards.find((c) => c.releaseId === targetReleaseId) ?? firstPage.cards[0];
      if (card) {
        const hasNextCard = firstPage.cards.indexOf(card) < firstPage.cards.length - 1 || !!firstPage.nextCursor;
        const canRecycleMore = !firstPageIncludeSeen || firstPage.cards.length >= 2 || !!firstPage.nextCursor;
        view.showPoster(
          card,
          buildPortalCoverUrl(card.releaseId, card.poster, origins),
          hasNextCard || canRecycleMore,
          async (action) => {
            if (!(await start()) || lifetime.signal.aborted) return;
            if (action === "next") {
              void controller.swipeNext("external_rail");
              return;
            }
            const id = controller.getState().activeMount?.mountId;
            let remove: (() => void) | undefined;
            const enter = () => {
              const state = controller.getState();
              if (state.activeMount?.mountId !== id || state.activeError) {
                remove?.();
                return;
              }
              if (state.iframeRevealed) {
                remove?.();
                controller.enterPlay();
              }
            };
            if (controller.getState().iframeRevealed) enter();
            else remove = controller.subscribe(enter);
          },
        );
        return 200;
      }
      view.showPosterIssue("empty", retry);
      return 200;
    } catch {
      if (lifetime.signal.aborted) return 404;
      view.showPosterIssue("error", retry);
      return 503;
    }
  }
  return (await start()) ? 200 : 503;
}
