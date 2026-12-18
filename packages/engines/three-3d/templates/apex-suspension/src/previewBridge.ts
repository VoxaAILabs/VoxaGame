import { createStageDirectEditBridge } from "@pressmake/game-sdk";
import { normalizeLocale, subscribeLocaleChange, type Locale } from "./locale.ts";
import type { AudioTelemetry, CameraMode, LiveryId, RunStats, TuningConfig, TuningSpec, VehicleState } from "./types.ts";

export const TRUSTED_WORKBENCH_ORIGIN = "pressmake://workbench" as const;

export const CLEAN_COVER_EVENTS = Object.freeze({
  requestHideHud: "pressmake:capture-clean-cover" as const,
  ackHudHidden: "pressmake:capture-clean-cover:ready" as const,
  restoreHud: "pressmake:capture-clean-cover:restore" as const,
});

export interface ProjectedObjectRef {
  readonly sceneId: string;
  readonly objectId: string;
  readonly kind: string;
  readonly label: string;
  readonly screenBounds: { x: number; y: number; w: number; h: number };
}

export interface BridgeControllerDeps {
  readonly specs: readonly TuningSpec[];
  getStats: () => RunStats;
  getVehicle: () => VehicleState;
  getTuning: () => TuningConfig;
  getAudioTelemetry: () => AudioTelemetry;
  getLocale: () => Locale;
  setLocale: (loc: Locale) => void;
  isReady: () => boolean;
  startRun: () => void;
  restartRun: (seed?: number, autoPlay?: boolean) => void;
  resetRig: () => void;
  setAutomaticStep: (enabled: boolean) => void;
  stepTicks: (ticks: number) => void;
  applyTuningPatch: (patch: Partial<TuningConfig>, bounce?: boolean) => void;
  setTuning: (next: TuningConfig) => void;
  setCameraMode: (mode: CameraMode) => void;
  setLivery: (livery: LiveryId) => void;
  teleportToZone: (zone: string) => void;
  projectObjects: () => ReadonlyArray<ProjectedObjectRef>;
  clearInputs: () => void;
  suspendAudio: () => void;
  enterCleanCover: () => void;
  restoreCleanCover: () => void;
  isCleanCoverActive: () => boolean;
}

interface BridgeHandshakeMeta {
  protocolVersion: 1;
  nonce: string;
  parentOrigin: string;
}

function isLocalHost(hostname: string): boolean {
  return hostname === "127.0.0.1" || hostname === "[::1]" || hostname === "localhost";
}

function isCleanCoverParentOrigin(origin: string, selfOrigin?: string): boolean {
  if (!origin || origin === "null") return true;
  if (origin === TRUSTED_WORKBENCH_ORIGIN) return true;
  if (selfOrigin && origin === selfOrigin) return true;
  try {
    const parsed = new URL(origin);
    return isLocalHost(parsed.hostname);
  } catch {
    return false;
  }
}

export function initPlatformBridge(deps: BridgeControllerDeps): () => void {
  if (typeof window === "undefined") return () => {};

  const buildSnapshot = () => {
    const stats = deps.getStats();
    const v = deps.getVehicle();
    const audio = deps.getAudioTelemetry();
    const speedKmh = Math.round(Math.abs(v.forwardSpeed) * 3.6);
    return {
      schemaVersion: 1 as const,
      ready: deps.isReady(),
      phase: stats.phase,
      mode: stats.mode,
      seed: stats.seed,
      sceneId: stats.sceneId,
      tick: stats.tick,
      locale: deps.getLocale(),
      cameraMode: stats.cameraMode,
      livery: stats.livery,
      config: { ...deps.getTuning() },
      metrics: {
        playerX: Number(v.x.toFixed(3)),
        playerY: Number(v.y.toFixed(3)),
        playerZ: Number(v.z.toFixed(3)),
        speedKmh,
        checkpoint: stats.checkpoint,
        lap: stats.lap,
        score: stats.score,
        maxFlex: Number(stats.maxFlexDeg.toFixed(1)),
        currentFlex: Number(v.currentFlexDeg.toFixed(1)),
        airtimeSec: Number(v.airtimeSec.toFixed(2)),
        bestAirtimeSec: Number(stats.bestAirtimeSec.toFixed(2)),
        turboCharge: Number(v.turboCharge.toFixed(2)),
        diffLock: v.diffLockActive,
        wheelTravel: v.wheels.map((w) => Number(w.travelNorm.toFixed(3))),
        audioContextState: audio.audioContextState,
        audioUnlocked: audio.audioUnlocked,
        audioCueCount: audio.audioCueCount,
        audioOutputPeak: audio.audioOutputPeak,
      },
    };
  };

  // Expose standard VoxaGame window.__PRESSMAKE__ hook!
  const pressmakeHook = {
    schemaVersion: 1 as const,
    isReady: () => deps.isReady(),
    getSnapshot: () => buildSnapshot(),
    getState: () => buildSnapshot(),
    start: () => {
      deps.startRun();
      return buildSnapshot();
    },
    restart: (seed?: number) => {
      deps.restartRun(seed, true);
      return buildSnapshot();
    },
    reset: () => {
      deps.resetRig();
      return buildSnapshot();
    },
    setAutomaticStep: (enabled: boolean) => {
      deps.setAutomaticStep(Boolean(enabled));
    },
    step: (ticks = 1) => {
      deps.stepTicks(Math.max(1, Math.floor(ticks)));
      return buildSnapshot();
    },
    applyConfigPatch: (patch: Partial<TuningConfig>) => {
      deps.applyTuningPatch(patch, true);
      return { ...deps.getTuning() };
    },
    setConfig: (next: TuningConfig) => {
      deps.setTuning(next);
      return { ...deps.getTuning() };
    },
    setLocale: (raw: string) => {
      const normalized = normalizeLocale(raw);
      if (normalized) deps.setLocale(normalized);
      return deps.getLocale();
    },
    getLocale: () => deps.getLocale(),
    setCamera: (mode: CameraMode) => {
      deps.setCameraMode(mode);
      return buildSnapshot();
    },
    setLivery: (livery: LiveryId) => {
      deps.setLivery(livery);
      return buildSnapshot();
    },
    teleportToZone: (zone: string) => {
      deps.teleportToZone(zone);
      return buildSnapshot();
    },
    enterCleanCover: () => deps.enterCleanCover(),
    restoreCleanCover: () => deps.restoreCleanCover(),
  };

  (window as Window & { __PRESSMAKE__?: typeof pressmakeHook }).__PRESSMAKE__ = pressmakeHook;

  // Subscribe to bilingual platform hot-switch messages
  const unsubLocale = subscribeLocaleChange((next) => deps.setLocale(next));

  // Clean-cover handshake (CustomEvent + postMessage)
  let cleanCoverWatchdog: number | null = null;
  let activeCleanCoverRequestId: string | null = null;

  const stopWatchdog = () => {
    if (cleanCoverWatchdog !== null) {
      window.clearTimeout(cleanCoverWatchdog);
      cleanCoverWatchdog = null;
    }
  };

  const beginCleanCover = (requestId?: string, replySource?: MessageEventSource | null, replyOrigin?: string) => {
    stopWatchdog();
    activeCleanCoverRequestId = requestId ?? null;
    deps.enterCleanCover();

    if (requestId) {
      cleanCoverWatchdog = window.setTimeout(() => {
        if (activeCleanCoverRequestId === requestId) {
          activeCleanCoverRequestId = null;
          deps.restoreCleanCover();
        }
      }, 15_000);
    }

    const notifyReady = () => {
      try {
        window.dispatchEvent(
          new CustomEvent(CLEAN_COVER_EVENTS.ackHudHidden, { detail: { requestId, hudHidden: true } }),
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

  const onCleanCoverHide = (ev: Event) => {
    const detail = (ev as CustomEvent<{ requestId?: string }>).detail;
    beginCleanCover(typeof detail?.requestId === "string" ? detail.requestId : undefined);
  };
  const onCleanCoverRestore = (ev: Event) => {
    const detail = (ev as CustomEvent<{ requestId?: string }>).detail;
    endCleanCover(typeof detail?.requestId === "string" ? detail.requestId : undefined);
  };
  const onCleanCoverMessage = (ev: MessageEvent) => {
    const data = ev.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || Array.isArray(data)) return;
    if (data.type !== CLEAN_COVER_EVENTS.requestHideHud && data.type !== CLEAN_COVER_EVENTS.restoreHud) return;
    if (!isCleanCoverParentOrigin(ev.origin, window.location?.origin)) return;
    const reqId = typeof data.requestId === "string" ? data.requestId : undefined;
    if (data.type === CLEAN_COVER_EVENTS.requestHideHud) beginCleanCover(reqId, ev.source, ev.origin);
    else endCleanCover(reqId);
  };

  window.addEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverHide);
  window.addEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverRestore);
  window.addEventListener("message", onCleanCoverMessage);

  // Dormant Workbench Preview Bridge (active ONLY when framed on loopback with ?pm_bridge=1)
  const isFramed = Boolean(window.parent && window.parent !== window);
  const query = new URLSearchParams(window.location.search);
  let disposeWorkbench = () => {};

  if (isFramed && isLocalHost(window.location.hostname) && query.get("pm_bridge") === "1") {
    let disposed = false;
    let activePort: MessagePort | null = null;
    let projTimer: number | null = null;
    let meta: BridgeHandshakeMeta | null = null;
    let selectedObjectId: string | null = null;

    const tuningBridge = createStageDirectEditBridge({
      getObjects: () => [],
      applyInitialEditableDocument: false,
      tuningSpecs: deps.specs,
      getTuning: () => ({ ...deps.getTuning() }),
      onLiveTuningPatch: (patch) => deps.applyTuningPatch(patch as Partial<TuningConfig>, true),
    });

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

    const projection = () => {
      const st = deps.getStats();
      const v = deps.getVehicle();
      return {
        appliedRevision: tuningBridge.getAppliedRevision(),
        type: "pm:bridge:projection",
        protocolVersion: 1,
        phase: st.phase,
        tick: st.tick,
        seed: st.seed,
        sceneId: st.sceneId,
        score: st.score,
        ringsPassed: st.checkpoint,
        totalRings: st.totalCheckpoints,
        hull: Math.round((1 - v.chassisWear) * 100),
        maxHull: 100,
        boostCharge: v.turboCharge,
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
      if (disposed || !activePort) return;
      const msg = ev.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object") return;
      const reqId = typeof msg.reqId === "string" ? msg.reqId : undefined;
      if (tuningBridge.handleTuningMessage(msg, activePort, projection)) return;

      if (msg.type === "pm:bridge:pick") {
        const objects = deps.projectObjects();
        selectedObjectId = objects[0]?.objectId ?? null;
        activePort.postMessage({ type: "pm:bridge:picked", reqId, object: objects[0] ?? null });
        pushProjection();
      } else if (msg.type === "pm:bridge:select") {
        const id = typeof msg.objectId === "string" ? msg.objectId : null;
        selectedObjectId = id;
        activePort.postMessage({ type: "pm:bridge:selected", reqId, selectedObjectId });
        pushProjection();
      } else if (msg.type === "pm:bridge:restart") {
        deps.clearInputs();
        deps.suspendAudio();
        const seed = typeof msg.seed === "number" && Number.isSafeInteger(msg.seed) ? msg.seed : undefined;
        const autoPlay = typeof msg.autoPlay === "boolean" ? msg.autoPlay : true;
        deps.restartRun(seed, autoPlay);
        const st = deps.getStats();
        activePort.postMessage({
          type: "pm:bridge:restarted",
          reqId,
          seed: st.seed,
          sceneId: st.sceneId,
          phase: st.phase,
          tick: st.tick,
        });
        pushProjection();
      } else if (msg.type === "pm:bridge:request_projection") {
        pushProjection();
      } else if (msg.type === "pm:bridge:teardown") {
        deps.clearInputs();
        deps.suspendAudio();
        activePort.postMessage({ type: "pm:bridge:torn_down", reqId });
        disposeWorkbench();
      }
    };

    const onConnect = (ev: MessageEvent) => {
      if (disposed || !meta) return;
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
      const st = deps.getStats();
      port.postMessage({
        type: "pm:bridge:ready",
        protocolVersion: 1,
        nonce: meta.nonce,
        sceneId: st.sceneId,
        seed: st.seed,
        phase: st.phase,
        tuningReadback: true,
        tuning: { ...deps.getTuning() },
      });
      pushProjection();
      projTimer = window.setInterval(pushProjection, 90);
    };

    window.addEventListener("message", onConnect);
    disposeWorkbench = () => {
      disposed = true;
      tuningBridge.dispose();
      window.removeEventListener("message", onConnect);
      stopPort();
    };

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
        meta = { protocolVersion: 1, nonce: body.nonce, parentOrigin: body.parentOrigin };
        window.parent.postMessage({ type: "pm:bridge:available", protocolVersion: 1 }, meta.parentOrigin);
      } catch {
        // Dormant outside workbench host
      }
    })();
  }

  return () => {
    stopWatchdog();
    unsubLocale();
    disposeWorkbench();
    window.removeEventListener(CLEAN_COVER_EVENTS.requestHideHud, onCleanCoverHide);
    window.removeEventListener(CLEAN_COVER_EVENTS.restoreHud, onCleanCoverRestore);
    window.removeEventListener("message", onCleanCoverMessage);
  };
}
