import { createStageDirectEditBridge } from "@pressmake/game-sdk";
import type { RunState, TuningValues } from "./types.ts";

export const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench" as const;

export const CLEAN_COVER_EVENTS = Object.freeze({
  requestHideHud: "pressmake:capture-clean-cover" as const,
  ackHudHidden: "pressmake:capture-clean-cover:ready" as const,
  restoreHud: "pressmake:capture-clean-cover:restore" as const,
});

export interface TuningSpecLike {
  readonly key: string;
  readonly type: "number" | "boolean";
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

export interface ProjectedObjectRef {
  readonly objectId: string;
  readonly kind: string;
  readonly label: string;
  readonly screenBounds: { x: number; y: number; w: number; h: number };
}

interface BridgeHandshakeMeta {
  protocolVersion: 1;
  nonce: string;
  parentOrigin: string;
}

export interface PreviewBridgeDeps {
  getRun: () => RunState;
  getTuning: () => TuningValues;
  applyTuningPatch: (patch: Partial<TuningValues>) => void;
  specs: readonly TuningSpecLike[];
  isReady: () => boolean;
  projectObjects: () => readonly ProjectedObjectRef[];
  clearInputs: () => void;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
  enterCleanCover: () => void;
  restoreCleanCover: () => void;
}

const PROJECTION_INTERVAL_MS = 85;
const PICK_PADDING = 0.02;
const CLEAN_COVER_WATCHDOG_MS = 12000;

function isLoopbackHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function isAllowedCleanCoverOrigin(origin: string, ownOrigin: string): boolean {
  if (!origin || origin === "null") return true;
  if (origin === ownOrigin || origin === TRUSTED_WORKBENCH_ORIGIN) return true;
  try {
    const parsed = new URL(origin);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

function hitTestProjected(objects: readonly ProjectedObjectRef[], normX: number, normY: number): ProjectedObjectRef | null {
  if (!Number.isFinite(normX) || !Number.isFinite(normY)) return null;
  let best: ProjectedObjectRef | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const obj of objects) {
    const b = obj.screenBounds;
    if (b.w <= 0 || b.h <= 0) continue;
    if (
      normX < b.x - PICK_PADDING ||
      normX > b.x + b.w + PICK_PADDING ||
      normY < b.y - PICK_PADDING ||
      normY > b.y + b.h + PICK_PADDING
    ) {
      continue;
    }
    const cx = b.x + b.w * 0.5;
    const cy = b.y + b.h * 0.5;
    const d = (normX - cx) ** 2 + (normY - cy) ** 2;
    if (d < bestDist) {
      bestDist = d;
      best = obj;
    }
  }
  return best;
}

export function initDormantPreviewBridge(deps: PreviewBridgeDeps): () => void {
  if (typeof window === "undefined") return () => {};

  let disposed = false;
  let activePort: MessagePort | null = null;
  let projTimer: number | null = null;
  let meta: BridgeHandshakeMeta | null = null;
  let selectedObjectId: string | null = null;
  let cleanCoverWatchdog: number | null = null;
  let activeCleanCoverRequestId: string | null = null;

  const stopCleanCoverWatchdog = () => {
    if (cleanCoverWatchdog !== null) {
      window.clearTimeout(cleanCoverWatchdog);
      cleanCoverWatchdog = null;
    }
  };

  const beginCleanCover = (requestId?: string, replySource?: MessageEventSource | null, replyOrigin?: string) => {
    stopCleanCoverWatchdog();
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
        // Ignore
      }
      if (requestId && replySource && "postMessage" in replySource) {
        try {
          (replySource as Window).postMessage(
            { type: CLEAN_COVER_EVENTS.ackHudHidden, requestId, hudHidden: true },
            replyOrigin && replyOrigin !== "null" ? replyOrigin : "*",
          );
        } catch {
          // Ignore
        }
      }
    };
    requestAnimationFrame(() => requestAnimationFrame(notifyReady));
  };

  const endCleanCover = (requestId?: string) => {
    if (requestId && activeCleanCoverRequestId && requestId !== activeCleanCoverRequestId) return;
    stopCleanCoverWatchdog();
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

  const onCleanCoverWindowMessage = (ev: MessageEvent) => {
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (data.type !== CLEAN_COVER_EVENTS.requestHideHud && data.type !== CLEAN_COVER_EVENTS.restoreHud) return;
    if (!isAllowedCleanCoverOrigin(ev.origin, window.location?.origin ?? "")) return;
    const reqId = typeof data.requestId === "string" ? data.requestId : undefined;
    if (data.type === CLEAN_COVER_EVENTS.requestHideHud) {
      beginCleanCover(reqId, ev.source, ev.origin);
    } else {
      endCleanCover(reqId);
    }
  };

  window.addEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverCustomHide);
  window.addEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverCustomRestore);
  window.addEventListener("message", onCleanCoverWindowMessage);

  // Dormant workbench MessageChannel bridge (activates only when framed on loopback with ?pm_bridge=1)
  const isFramed = Boolean(window.parent && window.parent !== window);
  const query = new URLSearchParams(window.location.search);
  const bridgeEnabled = isFramed && isLoopbackHost(window.location.hostname) && query.get("pm_bridge") === "1";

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

  const tuning = bridgeEnabled
    ? createStageDirectEditBridge({
        getObjects: () => [],
        applyInitialEditableDocument: false,
        tuningSpecs: deps.specs,
        getTuning: () => ({ ...deps.getTuning() }),
        onLiveTuningPatch: (patch) => deps.applyTuningPatch(patch as Partial<TuningValues>),
      })
    : null;

  const projection = () => {
    const s = deps.getRun();
    return {
      appliedRevision: tuning?.getAppliedRevision() ?? 0,
      type: "pm:bridge:projection",
      protocolVersion: 1,
      phase: s.phase,
      tick: s.tick,
      seed: s.seed,
      sceneId: s.sceneId,
      score: s.score,
      vistasVisited: s.vistasVisited,
      skyRingCount: 0,
      hull: 100,
      maxHull: 100,
      boostCharge: s.boostCharge,
      selectedObjectId,
      viewport: { cssWidth: window.innerWidth, cssHeight: window.innerHeight, dpr: window.devicePixelRatio || 1 },
      objects: deps.projectObjects(),
    };
  };

  const pushProjection = () => {
    if (!activePort || disposed || !deps.isReady()) return;
    activePort.postMessage(projection());
  };

  const handlePortMessage = (ev: MessageEvent) => {
    if (disposed || !activePort || !tuning) return;
    const msg = ev.data as Record<string, unknown> | null;
    if (!msg || typeof msg !== "object") return;
    const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;

    if (tuning.handleTuningMessage(msg, activePort, projection)) return;
    if (msg.type === "pm:bridge:pick") {
      const normX = typeof msg.normX === "number" ? msg.normX : Number.NaN;
      const normY = typeof msg.normY === "number" ? msg.normY : Number.NaN;
      const hit = hitTestProjected(deps.projectObjects(), normX, normY);
      selectedObjectId = hit?.objectId ?? null;
      activePort.postMessage({ type: "pm:bridge:picked", reqId, normX, normY, object: hit });
      pushProjection();
    } else if (msg.type === "pm:bridge:select") {
      selectedObjectId =
        typeof msg.objectId === "string" && deps.projectObjects().some((o) => o.objectId === msg.objectId)
          ? msg.objectId
          : null;
      activePort.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId });
      pushProjection();
    } else if (msg.type === "pm:bridge:restart") {
      deps.clearInputs();
      deps.suspendAudio();
      selectedObjectId = null;
      const seed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
      const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
      deps.restartRun(seed, autoPlay);
      const s = deps.getRun();
      activePort.postMessage({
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
      activePort.postMessage({ type: "pm:bridge:torn_down", reqId });
      cleanup();
    }
  };

  const onConnectMessage = (ev: MessageEvent) => {
    if (disposed || !meta || !bridgeEnabled) return;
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
    port.onmessage = (e) => {
      if (activePort === port) handlePortMessage(e);
    };
    port.start();
    const s = deps.getRun();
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

  const cleanup = () => {
    disposed = true;
    stopCleanCoverWatchdog();
    tuning?.dispose();
    window.removeEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverCustomHide);
    window.removeEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverCustomRestore);
    window.removeEventListener("message", onCleanCoverWindowMessage);
    window.removeEventListener("message", onConnectMessage);
    window.removeEventListener("pagehide", cleanup);
    stopPort();
  };

  if (bridgeEnabled) {
    window.addEventListener("message", onConnectMessage);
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
        // Dormant when nonce endpoint absent
      }
    })();
  }

  window.addEventListener("pagehide", cleanup, { once: true });
  return cleanup;
}
