import { createStageDirectEditBridge, type StageDirectEditBridge } from "@pressmake/game-sdk";
import type { SimulationState, Tuning } from "./types.ts";

export const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench" as const;

export const CLEAN_COVER_EVENTS = {
  requestHideHud: "pressmake:capture-clean-cover" as const,
  ackHudHidden: "pressmake:capture-clean-cover:ready" as const,
  restoreHud: "pressmake:capture-clean-cover:restore" as const,
};

const CLEAN_COVER_WATCHDOG_MS = 12000;

export interface TuningSpecLike {
  readonly key: string;
  readonly type: "number" | "boolean";
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
}

export interface PreviewBridgeDeps {
  getState: () => SimulationState;
  getTuning: () => Tuning;
  applyTuningPatch: (patch: Partial<Tuning>) => void;
  specs: readonly TuningSpecLike[];
  isReady: () => boolean;
  clearInputs: () => void;
  recordingAudio: StageDirectEditBridge.RecordingAudioSource;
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

  const bridge = shouldConnectWorkbench ? createStageDirectEditBridge({
    recordingAudio: deps.recordingAudio,
    getObjects: () => [],
    applyInitialEditableDocument: false,
    tuningSpecs: deps.specs,
    getTuning: () => ({ ...deps.getTuning() }),
    onLiveTuningPatch: (patch) => deps.applyTuningPatch(patch as Partial<Tuning>),
    clearInputs: deps.clearInputs,
    suspendAudio: deps.suspendAudio,
    onRestart: deps.restartRun,
    isReady: deps.isReady,
    getStateSummary: deps.getState,
  }) : null;
  bridge?.mountPreviewBridge();

  return () => {
    stopWatchdog();
    bridge?.dispose();
    window.removeEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverCustomHide);
    window.removeEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverCustomRestore);
    window.removeEventListener("message", onCleanCoverMessage);
  };
}
