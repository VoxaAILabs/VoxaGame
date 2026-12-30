import { createStageDirectEditBridge, type StageDirectEditBridge } from "@pressmake/game-sdk";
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

export interface PreviewBridgeDeps {
  getRun: () => RunState;
  getTuning: () => TuningValues;
  applyTuningPatch: (patch: Partial<TuningValues>) => void;
  specs: readonly TuningSpecLike[];
  isReady: () => boolean;
  projectObjects: () => readonly ProjectedObjectRef[];
  clearInputs: () => void;
  recordingAudio: StageDirectEditBridge.RecordingAudioSource;
  suspendAudio: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
  enterCleanCover: () => void;
  restoreCleanCover: () => void;
}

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

  const bridge = bridgeEnabled ? createStageDirectEditBridge({
    recordingAudio: deps.recordingAudio,
    getObjects: deps.projectObjects,
    applyInitialEditableDocument: false,
    tuningSpecs: deps.specs,
    getTuning: () => ({ ...deps.getTuning() }),
    onLiveTuningPatch: (patch) => deps.applyTuningPatch(patch as Partial<TuningValues>),
    clearInputs: deps.clearInputs,
    suspendAudio: deps.suspendAudio,
    onRestart: deps.restartRun,
    isReady: deps.isReady,
    getStateSummary: deps.getRun,
  }) : null;
  if (bridge) {
    const { buildProjection } = bridge;
    bridge.buildProjection = () => ({ ...buildProjection(), vistasVisited: deps.getRun().vistasVisited, skyRingCount: 0 });
    bridge.pickAt = (x, y) => hitTestProjected(deps.projectObjects(), x, y);
    bridge.mountPreviewBridge();
  }

  const cleanup = () => {
    stopCleanCoverWatchdog();
    bridge?.dispose();
    window.removeEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverCustomHide);
    window.removeEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverCustomRestore);
    window.removeEventListener("message", onCleanCoverWindowMessage);
    window.removeEventListener("pagehide", cleanup);
  };
  window.addEventListener("pagehide", cleanup, { once: true });
  return cleanup;
}
