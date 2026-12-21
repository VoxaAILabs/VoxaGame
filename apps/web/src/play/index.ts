import "./play.css";
import {
  isValidReleaseId,
  normalizeCloudOriginConfig,
  WEB_STUDIO_ROUTES,
  type CloudOriginConfigInput,
} from "@pressmake/cloud-contract";
import { PlayReleaseIdSchema } from "@pressmake/protocol/play";
import { readBrowserDeviceProfile, readBrowserNetworkHealth } from "./device-profile.js";
import { createHttpPlayFeedClient, readInitialFeedFromDocument } from "./feed-client.js";
import { PlayFeedController } from "./feed-controller.js";
import { createBrowserIframeMountFactory, mountPlayHostDocument } from "./mount-host.js";
import { createBrowserStorageAdapter } from "./persistence.js";
import { mountPlayFeedView } from "./play-view.js";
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

function teardownPreviousSession(root: HTMLElement): void {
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
export async function openPlay(
  root: HTMLElement,
  url: URL,
  options: OpenPlayOptions = {},
): Promise<number> {
  const doc = root?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
  const win = doc?.defaultView ?? (typeof window !== "undefined" ? window : null);

  if (!root || !doc || !win || typeof root.appendChild !== "function") {
    if (root) {
      root.textContent = doc?.documentElement?.lang?.startsWith("zh") ? "暂时无法试玩" : "Play is unavailable";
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
      root.textContent = doc?.documentElement?.lang?.startsWith("zh") ? "暂时无法试玩" : "Play is unavailable";
      return 404;
    }
    const hostSession = mountPlayHostDocument(root, win, releaseId, origins);
    activeSessions.set(root, () => hostSession.destroy());
    return 200;
  }

  // Route 2: Vertical instant-play feed shell (`/play`)
  if (url.pathname !== WEB_STUDIO_ROUTES.play) {
    root.textContent = doc?.documentElement?.lang?.startsWith("zh") ? "暂时无法试玩" : "Play is unavailable";
    return 404;
  }

  const sessionId = root.dataset?.sessionId || crypto.randomUUID();
  let viewportSize: {width:number;height:number}|undefined;
  const client = options.client ?? createHttpPlayFeedClient({ origins, sessionId,
    fetchImpl(input, init) {
      const request = new URL(String(input));
      if (request.pathname === WEB_STUDIO_ROUTES.playApi + "/feed") {
        const rect = stageRef?.parentElement?.getBoundingClientRect();
        if (rect?.width && rect.height && !request.searchParams.has("cursor")) {
          viewportSize = {width:Math.floor(rect.width),height:Math.floor(rect.height)};
        }
        // The server binds cursors to the first page filters.
        if(viewportSize) for(const [key,value] of Object.entries(viewportSize)) request.searchParams.set(key,String(value));
      }
      return win.fetch(request,init);
    },
  });
  const storage = options.storage ?? createBrowserStorageAdapter(win);
  const initialPage = readInitialFeedFromDocument(doc);
  const deviceProfile = readBrowserDeviceProfile(win);
  const initialNetworkHealth = readBrowserNetworkHealth(win, doc);

  let stageRef: HTMLElement | null = null;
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

  const controller = new PlayFeedController({
    client,
    sessionId,
    mountFactory,
    origins,
    storage,
    deviceProfile,
    initialNetworkHealth,
    portalPath: `${url.pathname}${url.search}`,
    ...(initialPage && root.dataset.profile === deviceProfile && !initialPage.nextCursor ? { initialPage } : {}),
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

  const view = mountPlayFeedView({ root, win, doc, controller });
  stageRef = view.stageElement;

  activeSessions.set(root, () => {
    view.destroy();
    controller.destroy();
  });

  const targetReleaseId = url.searchParams.get("releaseId") ?? undefined;
  const ok = await controller.start({
    resumeFromStorage: true,
    ...(targetReleaseId ? { targetReleaseId } : {}),
  });
  return ok ? 200 : 503;
}
