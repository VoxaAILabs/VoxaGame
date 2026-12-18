import { createStageDirectEditBridge } from "@pressmake/game-sdk";
import type { SimulationState, Tuning } from "./types.ts";

export const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench" as const;

export const CLEAN_COVER_EVENTS = {
  requestHideHud: "pressmake:capture-clean-cover" as const,
  ackHudHidden: "pressmake:capture-clean-cover:ready" as const,
  restoreHud: "pressmake:capture-clean-cover:restore" as const,
};

const CLEAN_COVER_WATCHDOG_MS = 12000;
const PROJECTION_INTERVAL_MS = 100;

export interface TuningSpecLike {
  readonly key: string;
  readonly type: "number" | "boolean";
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

interface BridgeHandshakeMeta {
  protocolVersion: 1;
  nonce: string;
  parentOrigin: string;
}

export interface PreviewBridgeDeps {
  getState: () => SimulationState;
  getTuning: () => Tuning;
  applyTuningPatch: (patch: Partial<Tuning>) => void;
  specs: readonly TuningSpecLike[];
  isReady: () => boolean;
  clearInputs: () => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
  enterCleanCover: () => void;
  restoreCleanCover: () => void;
}

function isLocalPreviewBridgeHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function isAllowedCleanCoverOrigin(origin: string, ownOrigin: string | undefined): boolean {
  if (!origin || origin === "null") return true;
  if (origin === TRUSTED_WORKBENCH_ORIGIN) return true;
  if (ownOrigin && origin === ownOrigin) return true;
  return /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin);
}

/**
 * Installs both:
 * 1. Clean-cover capture handshake (`pressmake:capture-clean-cover` / `ready` / `restore`)
 * 2. Dormant workbench live-tuning & projection bridge (active only when framed with `?pm_bridge=1`)
 */
export function initAtelierPreviewBridge(deps: PreviewBridgeDeps): () => void {
  if (typeof window === "undefined") return () => {};

  let disposed = false;
  let cleanCoverWatchdog: number | null = null;
  let activeCleanCoverRequestId: string | null = null;

  const stopWatchdog = () => {
    if (cleanCoverWatchdog !== null) {
      window.clearTimeout(cleanCoverWatchdog);
      cleanCoverWatchdog = null;
    }
  };

  const beginCleanCover = (
    requestId?: string,
    replySource?: MessageEventSource | null,
    replyOrigin?: string,
  ) => {
    stopWatchdog();
    activeCleanCoverRequestId = requestId ?? null;
    deps.enterCleanCover();

    if (requestId) {
      cleanCoverWatchdog = window.setTimeout(() => {
        if (activeCleanCoverRequestId === requestId) {
          activeCleanCoverRequestId = null;
          deps.restoreCleanCover();
        }
      }, CLEAN_COVER_WATCHDOG_MS);
    }

    const notifyReady = () => {
      try {
        window.dispatchEvent(
          new CustomEvent(CLEAN_COVER_EVENTS.ackHudHidden, {
            detail: { requestId, hudHidden: true },
          }),
        );
      } catch {
        // Ignore custom event dispatch errors
      }
      if (requestId && replySource && "postMessage" in replySource) {
        try {
          (replySource as Window).postMessage(
            { type: CLEAN_COVER_EVENTS.ackHudHidden, requestId, hudHidden: true },
            replyOrigin && replyOrigin !== "null" ? replyOrigin : "*",
          );
        } catch {
          // Ignore postMessage failures
        }
      }
    };

    requestAnimationFrame(() => requestAnimationFrame(notifyReady));
  };

  const endCleanCover = (requestId?: string) => {
    if (requestId && activeCleanCoverRequestId && requestId !== activeCleanCoverRequestId) return;
    stopWatchdog();
    activeCleanCoverRequestId = null;
    deps.restoreCleanCover();
  };

  const onCleanCoverCustomHide = (ev: Event) => {
    const detail = (ev as CustomEvent<{ requestId?: string }>).detail;
    beginCleanCover(typeof detail?.requestId === "string" ? detail.requestId : undefined);
  };

  const onCleanCoverCustomRestore = (ev: Event) => {
    const detail = (ev as CustomEvent<{ requestId?: string }>).detail;
    endCleanCover(typeof detail?.requestId === "string" ? detail.requestId : undefined);
  };

  const onCleanCoverMessage = (ev: MessageEvent) => {
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    const type = data.type;
    if (type !== CLEAN_COVER_EVENTS.requestHideHud && type !== CLEAN_COVER_EVENTS.restoreHud) return;
    if (!isAllowedCleanCoverOrigin(ev.origin, window.location?.origin)) return;
    const requestId = typeof data.requestId === "string" ? data.requestId : undefined;
    if (type === CLEAN_COVER_EVENTS.requestHideHud) {
      beginCleanCover(requestId, ev.source, ev.origin);
    } else {
      endCleanCover(requestId);
    }
  };

  window.addEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverCustomHide);
  window.addEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverCustomRestore);
  window.addEventListener("message", onCleanCoverMessage);

  // Dormant Workbench MessageChannel Bridge (only activated inside Workbench iframe)
  const isFramed = Boolean(window.parent && window.parent !== window);
  const query = new URLSearchParams(window.location.search);
  const shouldConnectWorkbench =
    isFramed && isLocalPreviewBridgeHost(window.location.hostname) && query.get("pm_bridge") === "1";

  let activePort: MessagePort | null = null;
  let projTimer: number | null = null;
  let meta: BridgeHandshakeMeta | null = null;
  let tuningBridge: ReturnType<typeof createStageDirectEditBridge> | null = null;

  const stopPort = () => {
    if (projTimer !== null) {
      window.clearInterval(projTimer);
      projTimer = null;
    }
    if (activePort) {
      activePort.onmessage = null;
      activePort.close();
      activePort = null;
    }
  };

  const buildProjection = () => {
    const s = deps.getState();
    return {
      appliedRevision: tuningBridge?.getAppliedRevision() ?? 0,
      type: "pm:bridge:projection",
      protocolVersion: 1,
      phase: s.phase,
      tick: s.tick,
      seed: s.seed,
      sceneId: s.sceneId,
      score: s.score,
      selectedObjectId: null,
      viewport: {
        cssWidth: window.innerWidth,
        cssHeight: window.innerHeight,
        dpr: window.devicePixelRatio || 1,
      },
      objects: [],
    };
  };

  const pushProjection = () => {
    if (!activePort || disposed || !deps.isReady()) return;
    activePort.postMessage(buildProjection());
  };

  const onWorkbenchConnect = (ev: MessageEvent) => {
    if (disposed || !meta || !tuningBridge) return;
    const payload = ev.data as Record<string, unknown> | null;
    if (
      ev.source !== window.parent ||
      meta.parentOrigin !== TRUSTED_WORKBENCH_ORIGIN ||
      ev.origin !== meta.parentOrigin ||
      ev.ports.length !== 1 ||
      !payload ||
      payload.type !== "pm:bridge:connect" ||
      payload.protocolVersion !== 1 ||
      payload.nonce !== meta.nonce
    ) {
      return;
    }

    stopPort();
    const port = ev.ports[0]!;
    activePort = port;
    port.onmessage = (msgEv: MessageEvent) => {
      if (disposed || activePort !== port) return;
      const msg = msgEv.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object") return;
      const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;
      if (tuningBridge?.handleTuningMessage(msg, port, buildProjection)) return;

      if (msg.type === "pm:bridge:restart") {
        deps.clearInputs();
        deps.suspendAudio();
        const seed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
        const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
        deps.restartRun(seed, autoPlay);
        const s = deps.getState();
        port.postMessage({
          type: "pm:bridge:restarted",
          reqId,
          seed: s.seed,
          sceneId: s.sceneId,
          phase: s.phase,
          tick: s.tick,
        });
        pushProjection();
      } else if (msg.type === "pm:bridge:request_projection") {
        pushProjection();
      } else if (msg.type === "pm:bridge:teardown") {
        deps.clearInputs();
        deps.suspendAudio();
        port.postMessage({ type: "pm:bridge:torn_down", reqId });
        cleanup();
      }
    };

    port.start();
    const s = deps.getState();
    port.postMessage({
      type: "pm:bridge:ready",
      protocolVersion: 1,
      nonce: meta.nonce,
      sceneId: s.sceneId,
      seed: s.seed,
      phase: s.phase,
      tuningReadback: true,
      tuning: { ...deps.getTuning() },
    });
    pushProjection();
    projTimer = window.setInterval(pushProjection, PROJECTION_INTERVAL_MS);
  };

  if (shouldConnectWorkbench) {
    tuningBridge = createStageDirectEditBridge({
      getObjects: () => [],
      applyInitialEditableDocument: false,
      tuningSpecs: deps.specs,
      getTuning: () => ({ ...deps.getTuning() }),
      onLiveTuningPatch: (patch) => deps.applyTuningPatch(patch as Partial<Tuning>),
    });
    window.addEventListener("message", onWorkbenchConnect);

    void (async () => {
      try {
        const res = await fetch("./__pm_bridge_nonce", { credentials: "omit", cache: "no-store" });
        if (!res.ok || disposed) return;
        const body = (await res.json()) as Partial<BridgeHandshakeMeta>;
        if (
          body.protocolVersion !== 1 ||
          typeof body.nonce !== "string" ||
          body.nonce.length < 16 ||
          body.parentOrigin !== TRUSTED_WORKBENCH_ORIGIN
        ) {
          return;
        }
        if (disposed) return;
        meta = { protocolVersion: 1, nonce: body.nonce, parentOrigin: body.parentOrigin };
        window.parent.postMessage({ type: "pm:bridge:available", protocolVersion: 1 }, meta.parentOrigin);
      } catch {
        // Dormant when nonce endpoint is absent
      }
    })();
  }

  const cleanup = () => {
    disposed = true;
    stopWatchdog();
    tuningBridge?.dispose();
    window.removeEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverCustomHide);
    window.removeEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverCustomRestore);
    window.removeEventListener("message", onCleanCoverMessage);
    window.removeEventListener("message", onWorkbenchConnect);
    stopPort();
  };

  return cleanup;
}
