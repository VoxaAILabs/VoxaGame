import {
  createVoxaPlayAudioManager,
  type VoxaPlayAudioManager,
  type VoxaPlayAudioManagerOptions,
  type VoxaPlayUserGestureEventLike,
} from "./audio.js";
import {
  createPrivateCoverCapture,
  createSameFrameCaptureHelper,
  type SameFrameCaptureHelper,
  type SameFrameCaptureHelperOptions,
} from "./capture.js";
import { createManagedLifecycleResources, type ManagedLifecycleResources } from "./disposal.js";
import {
  acceptsVoxaPlayMessage,
  createVoxaPlayEnvelope,
  isSamePlayMountIdentity,
  isValidPlayChallenge,
  parseVoxaPlayEnvelope,
  sanitizePlayId,
  validatePlayDeclarations,
  validatePlayMountIdentity,
} from "./protocol.js";
import {
  VOXA_PLAY_VERSION,
  type PlayDeclarations,
  type PlayMountIdentity,
  type ViewportMode,
  type VoxaPlayAudioWireState,
  type VoxaPlayEnvelope,
  type VoxaPlayMessageType,
  type VoxaPlayPayloadMap,
  type VoxaPlayRuntime,
} from "./types.js";

export interface VoxaPlayMessagePortLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  postMessage(message: unknown): void;
  start?(): void;
  close(): void;
}

export interface VoxaPlayWindowLike {
  readonly parent?: VoxaPlayWindowLike | null;
  readonly location?: { readonly pathname?: string; readonly hash?: string; readonly search?: string; readonly origin?: string };
  postMessage?(message: unknown, targetOrigin: string, transfer?: unknown[]): void;
  addEventListener(type: string, listener: (event: unknown) => void, options?: boolean | AddEventListenerOptions): void;
  removeEventListener(type: string, listener: (event: unknown) => void, options?: boolean | AddEventListenerOptions): void;
  dispatchEvent?(event: Event): boolean;
  __VOXA_PRIVATE_PREVIEW__?: (identity: PlayMountIdentity, challenge: string, parentOrigin: string,
    hooks: Pick<ReturnType<typeof createPrivateCoverCapture>, "capture" | "cancel">) =>
      {frame(): void; fault(code: string): void; close(): void} | undefined;
  __PRESSMAKE_SYNC_ORIENTATION_GUARD__?: () => void;
}

export interface VoxaPlayDocumentLike {
  getAnimations?(): Animation[];
  readonly referrer?: string;
  readonly hidden?: boolean;
  readonly documentElement?: {
    setAttribute(name: string, value: string): void;
    getAttribute?(name: string): string | null;
  } | null;
  addEventListener?(type: string, listener: (event: unknown) => void, options?: boolean | AddEventListenerOptions): void;
  removeEventListener?(type: string, listener: (event: unknown) => void, options?: boolean | AddEventListenerOptions): void;
}

export interface VoxaPlayStartResult {
  readonly started?: boolean;
  readonly roundId?: string;
}

export interface VoxaPlayLifecycleHooks {
  /** Invoked when host grants input focus (`START`). Return `{ started: true, roundId }` if gameplay started immediately. */
  readonly onStart?: (mode: "title" | "instant") => VoxaPlayStartResult | void | Promise<VoxaPlayStartResult | void>;
  /** Invoked on `PAUSE` after inputs are cleared and audio is cut/suspended. Stop simulation/timers/scoring. */
  readonly onPause?: () => void | Promise<void>;
  /** Invoked on `RESUME` after dt clock reset. Restart RAF/simulation cleanly without background dt catch-up. */
  readonly onResume?: () => void | Promise<void>;
  /** Invoked on `PAUSE`, `REQUEST_REPLAY`, `CONTEXT_LOST`, and `TEARDOWN` to release active keys and touches. */
  readonly onClearInputs?: () => void;
  /** Invoked on `REQUEST_REPLAY` to reset run state for the new `roundId`. */
  readonly onReplay?: (roundId: string) => void | Promise<void>;
  /** Invoked ONCE on permanent `TEARDOWN` to dispose GPU/scene/engine resources. */
  readonly onTeardown?: () => void | Promise<void>;
  /** Optional callback when WebGL context is lost or restored on the bound canvas. */
  readonly onContextLost?: (recoverable: boolean) => void;
  readonly onContextRestored?: () => void;
}

export interface CreateVoxaPlayRuntimeOptions {
  readonly declarations: PlayDeclarations;
  /** Optional pre-seeded mount identity (releaseId XOR buildId + artifactDigest + mountId + generation). */
  readonly identity?: PlayMountIdentity;
  /** Optional pre-seeded one-time handshake challenge. */
  readonly challenge?: string;
  /** Exact expected parent origin for `postMessage` handshake (NEVER "*"). */
  readonly parentOrigin?: string;
  /** Explicit allowlist of exact parent origins when multiple trusted portal origins exist. */
  readonly allowedParentOrigins?: readonly string[];
  /** Optional canvas element (or getter) for automatic WebGL context-loss handling and same-frame capture. */
  readonly canvas?: HTMLCanvasElement | (() => HTMLCanvasElement | null | undefined);
  /** Audio manager options or pre-constructed manager (defaults to muted-by-default). */
  readonly audio?: VoxaPlayAudioManagerOptions | VoxaPlayAudioManager;
  /** Authorized draft diagnostics options (disabled by default on public play). */
  readonly capture?: SameFrameCaptureHelperOptions;
  /** Lifecycle hooks wired to the game's simulation, renderer, and input handlers. */
  readonly hooks?: VoxaPlayLifecycleHooks;
  /** Optional outbound envelope observer (useful for unit tests and direct host adapters). */
  readonly onEmit?: (envelope: VoxaPlayEnvelope) => void;
  /** Automatically bind trusted pointerdown/keydown listeners on window to unlock unmuted audio (default true). */
  readonly autoBindUserGestures?: boolean;
  /** Injectable globals for deterministic tests. */
  readonly windowObject?: VoxaPlayWindowLike | null;
  readonly documentObject?: VoxaPlayDocumentLike | null;
  readonly parentWindow?: VoxaPlayWindowLike | null;
}

export interface VoxaPlayClientRuntime extends VoxaPlayRuntime {
  readonly identity: PlayMountIdentity | null;
  readonly connected: boolean;
  readonly paused: boolean;
  readonly disposed: boolean;
  readonly inputOwner: boolean;
  readonly roundId: string;
  readonly audio: VoxaPlayAudioManager;
  readonly capture: SameFrameCaptureHelper;
  readonly resources: ManagedLifecycleResources;
  /**
   * Pause-safe monotonic delta-time helper. Returns 0 while paused or on the first frame
   * after RESUME so background elapsed time NEVER fast-forwards the simulation.
   */
  stepClock(nowMs: number, maxDtSec?: number): number;
  /** Reset the internal dt clock (e.g. after manual restart). */
  resetClock(): void;
  /** Bind or re-bind the primary canvas for WebGL context-loss tracking & same-frame captures. */
  attachCanvas(canvas: HTMLCanvasElement | null | undefined): void;
  /** Report the first rendered frame (and run synchronous same-frame capture if armed). */
  notifyFirstFrame(width?: number, height?: number, canvas?: HTMLCanvasElement | null): void;
  /** Invoke synchronously right after every `renderFrame` / post-process pass for authorized draft diagnostics. */
  afterRenderFrame(canvas?: HTMLCanvasElement | null): boolean;
  /** Report that the game's Start button and controls are ready to receive user input. */
  notifyInputReady(): void;
  /** Report that active gameplay has genuinely started (e.g. user clicked Start on the title screen). */
  notifyStarted(roundId?: string): void;
  /** Report round completion / failure (`GAME_OVER`). */
  notifyGameOver(roundId?: string): void;
  /** Report a sanitized runtime error (`ERROR`). */
  notifyError(code: string, recoverable: boolean): void;
  /** Report WebGL context loss (`CONTEXT_LOST`) and pause safely. */
  notifyContextLost(recoverable: boolean): void;
  /** Forward a DOM user gesture event to unlock unmuted audio only inside real trusted gestures. */
  notifyUserGesture(event?: VoxaPlayUserGestureEventLike | null): Promise<VoxaPlayAudioWireState>;
}

function normalizeHttpOrigin(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*" || trimmed === "null") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

function syncDocumentViewportMode(doc: VoxaPlayDocumentLike | null, win: VoxaPlayWindowLike | null, mode: ViewportMode): void {
  try {
    doc?.documentElement?.setAttribute("data-pressmake-viewport-mode", mode);
  } catch {
    // Ignore read-only document shims.
  }
  try {
    if (win && typeof win.__PRESSMAKE_SYNC_ORIENTATION_GUARD__ === "function") {
      win.__PRESSMAKE_SYNC_ORIENTATION_GUARD__();
    }
  } catch {
    // Ignore guard callback errors.
  }
  try {
    if (win && typeof win.dispatchEvent === "function" && typeof CustomEvent === "function") {
      win.dispatchEvent(new CustomEvent("pressmake:viewport-mode", { detail: { viewportMode: mode } }));
    }
  } catch {
    // Ignore environments without CustomEvent.
  }
}

function isAudioManagerInstance(value: VoxaPlayAudioManagerOptions | VoxaPlayAudioManager | undefined): value is VoxaPlayAudioManager {
  return Boolean(
    value &&
    typeof (value as VoxaPlayAudioManager).setMuted === "function" &&
    typeof (value as VoxaPlayAudioManager).notifyUserGesture === "function" &&
    typeof (value as VoxaPlayAudioManager).teardown === "function",
  );
}

function parseBootstrapFromSearch(search: string | undefined): {
  identity?: PlayMountIdentity;
  challenge?: string;
  parentOrigin?: string;
} {
  if (!search || typeof URLSearchParams !== "function") return {};
  try {
    const params = new URLSearchParams(search);
    const challenge = params.get("voxa_challenge") ?? undefined;
    const parentOrigin = normalizeHttpOrigin(params.get("voxa_parent_origin")) ?? undefined;
    const releaseId = params.get("voxa_release_id");
    const buildId = params.get("voxa_build_id");
    const artifactDigest = params.get("voxa_digest");
    const mountId = params.get("voxa_mount_id");
    const genRaw = params.get("voxa_generation");
    const generation = genRaw && /^\d+$/.test(genRaw) ? Number.parseInt(genRaw, 10) : NaN;
    const candidate = releaseId
      ? { releaseId, artifactDigest, mountId, generation }
      : buildId
        ? { buildId, artifactDigest, mountId, generation }
        : null;
    const identity = candidate && validatePlayMountIdentity(candidate) ? candidate : undefined;
    return {
      ...(identity ? { identity } : {}),
      ...(challenge && isValidPlayChallenge(challenge) ? { challenge } : {}),
      ...(parentOrigin ? { parentOrigin } : {}),
    };
  } catch {
    return {};
  }
}

export function createVoxaPlayRuntime(options: CreateVoxaPlayRuntimeOptions): VoxaPlayClientRuntime {
  if (!validatePlayDeclarations(options.declarations)) {
    throw new Error("Invalid VoxaPlay declarations");
  }
  const declarations: PlayDeclarations = structuredClone
    ? structuredClone(options.declarations)
    : (JSON.parse(JSON.stringify(options.declarations)) as PlayDeclarations);

  const win: VoxaPlayWindowLike | null =
    options.windowObject !== undefined
      ? options.windowObject
      : typeof window !== "undefined"
        ? (window as unknown as VoxaPlayWindowLike)
        : null;
  const doc: VoxaPlayDocumentLike | null =
    options.documentObject !== undefined
      ? options.documentObject
      : typeof document !== "undefined"
        ? (document as unknown as VoxaPlayDocumentLike)
        : null;
  const parentWin: VoxaPlayWindowLike | null =
    options.parentWindow !== undefined
      ? options.parentWindow
      : win && win.parent && win.parent !== win
        ? win.parent
        : null;

  // Immediately declare viewportMode so mobile-play-guard clears any legacy landscape blocker
  // before first paint on responsive/portrait templates!
  syncDocumentViewportMode(doc, win, declarations.viewportMode);

  const fragment = win?.location?.hash ?? "";
  const seeded = fragment?.startsWith("#voxaPlay=");
  const searchBootstrap = seeded ? (() => {
    try {
      const data = JSON.parse(decodeURIComponent(fragment.slice("#voxaPlay=".length)));
      const origin = normalizeHttpOrigin(data.parentOrigin);
      if (origin && origin === data.parentOrigin && data.contractVersion === VOXA_PLAY_VERSION &&
          data.muted === true && data.inputOwner === false && validatePlayMountIdentity(data.identity) &&
          isValidPlayChallenge(data.challenge)) {
        return { identity: data.identity as PlayMountIdentity, challenge: data.challenge as string, parentOrigin: origin };
      }
    } catch { /* Invalid fragments grant no authority. */ }
    return {};
  })() : parseBootstrapFromSearch(win?.location?.search);

  let boundIdentity: PlayMountIdentity | null = null;
  if (options.identity !== undefined) {
    if (!validatePlayMountIdentity(options.identity)) {
      throw new Error("Invalid VoxaPlay mount identity");
    }
    boundIdentity = { ...options.identity };
  } else if (searchBootstrap.identity) {
    boundIdentity = searchBootstrap.identity;
  }

  let expectedChallenge: string | null = null;
  if (options.challenge !== undefined) {
    if (!isValidPlayChallenge(options.challenge)) {
      throw new Error("Invalid VoxaPlay challenge");
    }
    expectedChallenge = options.challenge;
  } else if (searchBootstrap.challenge) {
    expectedChallenge = searchBootstrap.challenge;
  }

  const allowedOrigins = new Set<string>();
  const addOrigin = (raw: string | null | undefined) => {
    const norm = normalizeHttpOrigin(raw);
    if (norm) allowedOrigins.add(norm);
  };
  addOrigin(options.parentOrigin);
  for (const origin of options.allowedParentOrigins ?? []) addOrigin(origin);
  if (!allowedOrigins.size) addOrigin(searchBootstrap.parentOrigin);
  if (allowedOrigins.size === 0) {
    addOrigin(doc?.referrer);
  }
  const primaryParentOrigin =
    normalizeHttpOrigin(options.parentOrigin) ??
    (searchBootstrap.parentOrigin && allowedOrigins.has(searchBootstrap.parentOrigin) ? searchBootstrap.parentOrigin : null) ??
    Array.from(allowedOrigins)[0] ??
    null;

  const resources = createManagedLifecycleResources();
  const hooks = options.hooks ?? {};
  const capture = createSameFrameCaptureHelper(options.capture);

  let port: VoxaPlayMessagePortLike | null = null;
  let handshakeCompleted = false;
  let challengeConsumed = false;
  let lastInboundSeq = 0;
  let outboundSeq = 0;
  let paused = false;
  const suspendedAnimations = new Set<Animation>();
  let disposed = false;
  let inputOwner = false;
  let roundCounter = 1;
  let currentRoundId = "round1";
  let pendingStartRequestId: string | null = null;
  let firstFrameSent = false;
  let queuedFirstFrame: { width: number; height: number } | null = null;
  let inputReadySent = false;
  let queuedInputReady = false;
  let disposedAckSent = false;
  let clockLastMs: number | null = null;
  let boundCanvas: HTMLCanvasElement | null = null;
  let removeCanvasListeners: (() => void) | null = null;
  let suppressAudioStateEmit = false;

  // A URL seed or public READY alone cannot authorize a private capture.
  // Only the grant-scoped prelude can deliver requests over its private port.
  const privateCover = createPrivateCoverCapture(
    () => !paused && !disposed && !doc?.hidden && (options.capture?.isForeground?.() ?? true),
    event => { win?.dispatchEvent?.(event); },
  );
  const location = win?.location;
  const privatePreview = seeded && parentWin && parentWin === win?.parent && parentWin !== win &&
    boundIdentity && "buildId" in boundIdentity && searchBootstrap.identity &&
    isSamePlayMountIdentity(boundIdentity, searchBootstrap.identity) &&
    expectedChallenge && expectedChallenge === searchBootstrap.challenge &&
    primaryParentOrigin && primaryParentOrigin === searchBootstrap.parentOrigin &&
    primaryParentOrigin.startsWith("https://") && !location?.search &&
    /^https:\/\/(?!g-)[a-z][a-z0-9]{0,11}-[a-f0-9]{32}\.[a-z0-9.-]+$/.test(location?.origin ?? "") &&
    location?.pathname?.startsWith(`/${boundIdentity.mountId}/${boundIdentity.generation}/`) &&
    /^\/mount_[\w-]+\/[1-9]\d*\/[\w-]{43}\/index\.html$/.test(location.pathname)
      ? win?.__VOXA_PRIVATE_PREVIEW__?.(boundIdentity, expectedChallenge, primaryParentOrigin, privateCover)
      : undefined;

  // Idempotent command reply cache keyed by `${type}:${requestId}`.
  const completedReplies = new Map<string, { type: VoxaPlayMessageType; payload: VoxaPlayPayloadMap[VoxaPlayMessageType] }>();

  const emitEnvelope = <T extends VoxaPlayMessageType>(
    type: T,
    payload: VoxaPlayPayloadMap[T],
    requestId: string,
    viaWindowOrigin?: string,
  ): VoxaPlayEnvelope | null => {
    if (!boundIdentity) return null;
    if (disposed && type !== "DISPOSED") return null;
    if (type === "DISPOSED") {
      if (disposedAckSent) return null;
      disposedAckSent = true;
    }
    outboundSeq += 1;
    const safeRequestId = sanitizePlayId(requestId, `ev_${outboundSeq}`);
    const envelope = createVoxaPlayEnvelope(boundIdentity, outboundSeq, safeRequestId, type, payload) as VoxaPlayEnvelope;
    if (viaWindowOrigin && parentWin && typeof parentWin.postMessage === "function") {
      try {
        parentWin.postMessage(envelope, viaWindowOrigin);
      } catch {
        // Ignore postMessage failures when parent frame has navigated away.
      }
    } else if (port) {
      try {
        port.postMessage(envelope);
      } catch {
        // Ignore closed port errors.
      }
    }
    options.onEmit?.(envelope);
    return envelope;
  };

  const audioOpts: VoxaPlayAudioManagerOptions | undefined = isAudioManagerInstance(options.audio)
    ? undefined
    : options.audio;

  const audio: VoxaPlayAudioManager = isAudioManagerInstance(options.audio)
    ? options.audio
    : createVoxaPlayAudioManager({
        ...audioOpts,
        hasAudio: audioOpts?.hasAudio ?? (declarations.audio.required || declarations.audio.supportsMute),
        initialMuted: audioOpts?.initialMuted ?? true,
        onStateChange(wireState, status) {
          audioOpts?.onStateChange?.(wireState, status);
          if (!disposed && !suppressAudioStateEmit && boundIdentity && (port || options.onEmit)) {
            emitEnvelope("AUDIO_STATE", { state: wireState }, `audio_${outboundSeq + 1}`);
          }
        },
      });

  const resolveCanvas = (explicit?: HTMLCanvasElement | null): HTMLCanvasElement | null => {
    if (explicit) return explicit;
    if (boundCanvas) return boundCanvas;
    if (typeof options.canvas === "function") return options.canvas() ?? null;
    return options.canvas ?? null;
  };

  const attachCanvas = (canvas: HTMLCanvasElement | null | undefined): void => {
    if (removeCanvasListeners) {
      removeCanvasListeners();
      removeCanvasListeners = null;
    }
    boundCanvas = canvas ?? null;
    if (!boundCanvas || typeof boundCanvas.addEventListener !== "function") return;
    const onLost = (ev: Event) => {
      if (ev && typeof ev.preventDefault === "function") ev.preventDefault();
      notifyContextLost(true);
    };
    const onRestored = () => {
      if (!disposed) hooks.onContextRestored?.();
    };
    const removeLost = resources.addListener(boundCanvas, "webglcontextlost", onLost);
    const removeRestored = resources.addListener(boundCanvas, "webglcontextrestored", onRestored);
    removeCanvasListeners = () => {
      removeLost();
      removeRestored();
    };
  };

  if (options.canvas && typeof options.canvas !== "function") {
    attachCanvas(options.canvas);
  }

  const flushDeferredReadiness = (): void => {
    if (!boundIdentity || disposed) return;
    if (queuedFirstFrame && !firstFrameSent) {
      const { width, height } = queuedFirstFrame;
      queuedFirstFrame = null;
      firstFrameSent = true;
      emitEnvelope("FIRST_FRAME", { width, height }, "first_frame");
    }
    if (queuedInputReady && firstFrameSent && !inputReadySent) {
      queuedInputReady = false;
      inputReadySent = true;
      emitEnvelope("INPUT_READY", {}, "input_ready");
    }
  };

  const performTeardown = async (requestId: string): Promise<void> => {
    if (disposed) {
      return;
    }
    disposed = true;
    paused = true;
    inputOwner = false;
    clockLastMs = null;

    try {
      hooks.onClearInputs?.();
    } catch {
      // Ignore input cleanup failures.
    }
    privateCover.cancel();
    privatePreview?.close();
    capture.dispose();
    await audio.teardown();
    try {
      await hooks.onTeardown?.();
    } catch {
      // Ignore teardown callback failures; we still emit DISPOSED and close ports.
    }
    resources.disposeAll();

    emitEnvelope("DISPOSED", {}, requestId);

    if (port) {
      try {
        port.onmessage = null;
        port.close();
      } catch {
        // Ignore close errors on already-closed ports.
      }
      port = null;
    }
  };

  const handleVerifiedEnvelope = (envelope: VoxaPlayEnvelope): void => {
    if (disposed) return;

    const replyKey = `${envelope.type}:${envelope.requestId}`;
    const cached = completedReplies.get(replyKey);
    if (cached) {
      emitEnvelope(cached.type, cached.payload as never, envelope.requestId);
      return;
    }

    const recordAndEmit = <T extends VoxaPlayMessageType>(
      type: T,
      payload: VoxaPlayPayloadMap[T],
      requestId: string,
    ): void => {
      completedReplies.set(replyKey, { type, payload });
      emitEnvelope(type, payload, requestId);
    };

    switch (envelope.type) {
      case "START": {
        inputOwner = true;
        paused = false;
        clockLastMs = null;
        pendingStartRequestId = envelope.requestId;
        const mode = envelope.payload.mode;
        void Promise.resolve(hooks.onStart?.(mode))
          .then((result) => {
            if (disposed) return;
            if (result && result.started === true && pendingStartRequestId === envelope.requestId) {
              const roundId = sanitizePlayId(result.roundId ?? currentRoundId, currentRoundId);
              currentRoundId = roundId;
              pendingStartRequestId = null;
              recordAndEmit("STARTED", { roundId }, envelope.requestId);
            } else if (mode === "instant" && pendingStartRequestId === envelope.requestId) {
              pendingStartRequestId = null;
              recordAndEmit("STARTED", { roundId: currentRoundId }, envelope.requestId);
            }
          })
          .catch(() => {
            if (!disposed) emitEnvelope("ERROR", { code: "START_FAILED", recoverable: true }, envelope.requestId);
          });
        break;
      }

      case "PAUSE": {
        paused = true;
        inputOwner = false;
        clockLastMs = null;
        void (async () => {
          try {
            privateCover.pause();
            capture.pause();
            const silence = audio.pause();
            hooks.onClearInputs?.();
            // Stop simulation and UI deadlines synchronously, before awaiting
            // suspension. A failed hook must never become a cached PAUSED.
            await Promise.all([silence, hooks.onPause?.()]);
            if (disposed || !paused) return;
            const pending: Promise<Animation>[] = [];
            for (const animation of doc?.getAnimations?.() ?? []) {
              if (animation.playState !== "running") continue;
              // Commit the final style of input/hover transitions. Freezing a
              // partially composited transition can repaint on iframe reveal.
              if (typeof CSSTransition !== "undefined" && animation instanceof CSSTransition) {
                animation.finish();
              } else {
                animation.pause();
                suspendedAnimations.add(animation);
                pending.push(animation.ready);
              }
            }
            if (pending.length) await Promise.all(pending);
            if (!disposed && paused) recordAndEmit("PAUSED", {}, envelope.requestId);
          } catch {
            if (!disposed) emitEnvelope("ERROR", { code: "PAUSE_FAILED", recoverable: true }, envelope.requestId);
          }
        })();
        break;
      }

      case "RESUME": {
        paused = false;
        inputOwner = true;
        // CRITICAL: Discard any elapsed wall-clock background time!
        clockLastMs = null;
        capture.resume();
        for (const animation of suspendedAnimations) {
          if (animation.playState === "paused") animation.play();
        }
        suspendedAnimations.clear();
        void (async () => {
          try {
            await hooks.onResume?.();
          } catch {
            if (!disposed) emitEnvelope("ERROR", { code: "RESUME_FAILED", recoverable: true }, envelope.requestId);
            return;
          }
          await audio.resume();
          if (!disposed) {
            recordAndEmit("RESUMED", {}, envelope.requestId);
          }
        })();
        break;
      }

      case "SET_MUTED": {
        const wantMuted = envelope.payload.muted;
        suppressAudioStateEmit = true;
        void audio.setMuted(wantMuted).then((wireState) => {
          suppressAudioStateEmit = false;
          if (!disposed) {
            recordAndEmit("AUDIO_STATE", { state: wireState }, envelope.requestId);
          }
        }, () => {
          suppressAudioStateEmit = false;
        });
        break;
      }

      case "REQUEST_REPLAY": {
        const nextRoundId = envelope.payload.roundId;
        currentRoundId = nextRoundId;
        paused = false;
        inputOwner = true;
        clockLastMs = null;
        try {
          hooks.onClearInputs?.();
        } catch {
          // Ignore clear errors.
        }
        void Promise.resolve(hooks.onReplay?.(nextRoundId))
          .then(() => {
            if (!disposed) {
              recordAndEmit("REPLAYED", { roundId: nextRoundId }, envelope.requestId);
            }
          })
          .catch(() => {
            if (!disposed) emitEnvelope("ERROR", { code: "REPLAY_FAILED", recoverable: true }, envelope.requestId);
          });
        break;
      }

      case "TEARDOWN": {
        void performTeardown(envelope.requestId);
        break;
      }

      default:
        // Reject game-to-host or unexpected types arriving inbound on the gameplay channel.
        break;
    }
  };

  const receiveOnChannel = (raw: unknown): void => {
    if (disposed || !boundIdentity) return;
    const accepted = acceptsVoxaPlayMessage(raw, boundIdentity, lastInboundSeq);
    if (!accepted) return;
    // Reject handshake messages once bound.
    if (accepted.type === "HELLO" || accepted.type === "READY") return;
    lastInboundSeq = accepted.seq;
    handleVerifiedEnvelope(accepted);
  };

  const bindPort = (incomingPort: VoxaPlayMessagePortLike): void => {
    port = incomingPort;
    port.onmessage = (event) => {
      receiveOnChannel(event.data);
    };
    if (typeof port.start === "function") {
      port.start();
    }
  };

  // Window message handler strictly for the one-time handshake -> MessageChannel handoff!
  const handleWindowHandshake = (rawEvent: unknown): void => {
    if (disposed || handshakeCompleted || challengeConsumed) return;
    const event = rawEvent as {
      origin?: unknown;
      source?: unknown;
      data?: unknown;
      ports?: readonly VoxaPlayMessagePortLike[];
    };
    if (!event || typeof event !== "object") return;
    if (!parentWin || event.source !== parentWin || event.ports?.length !== 1) return;
    if (seeded && (!searchBootstrap.identity || event.origin !== primaryParentOrigin)) return;
    const origin = normalizeHttpOrigin(typeof event.origin === "string" ? event.origin : null);
    if (!origin || !allowedOrigins.has(origin)) return;

    const incomingPort = Array.isArray(event.ports) ? event.ports[0] : undefined;
    if (!incomingPort || typeof incomingPort.postMessage !== "function" || typeof incomingPort.close !== "function") {
      return;
    }

    const parsed = parseVoxaPlayEnvelope(event.data);
    if (!parsed || parsed.version !== VOXA_PLAY_VERSION || parsed.type !== "READY") return;
    if (parsed.seq <= lastInboundSeq || (seeded && parsed.requestId !== "hello")) return;

    if (boundIdentity) {
      if (!acceptsVoxaPlayMessage(parsed, boundIdentity, lastInboundSeq)) return;
    }
    if (expectedChallenge !== null && parsed.payload.challenge !== expectedChallenge) {
      return;
    }

    // One-time challenge verified & permanently burned!
    challengeConsumed = true;
    handshakeCompleted = true;
    lastInboundSeq = parsed.seq;
    const challengeUsed = parsed.payload.challenge;
    const hadPreSeededIdentity = boundIdentity !== null && expectedChallenge !== null;
    if (!boundIdentity) {
      boundIdentity =
        "releaseId" in parsed
          ? {
              releaseId: parsed.releaseId,
              artifactDigest: parsed.artifactDigest,
              mountId: parsed.mountId,
              generation: parsed.generation,
            }
          : {
              buildId: parsed.buildId,
              artifactDigest: parsed.artifactDigest,
              mountId: parsed.mountId,
              generation: parsed.generation,
            };
    }
    expectedChallenge = challengeUsed;

    bindPort(incomingPort);

    // Every VoxaPlay mount session starts muted until the host explicitly sends SET_MUTED { muted: false }.
    if (!audio.muted) {
      suppressAudioStateEmit = true;
      void audio.setMuted(true).finally(() => {
        suppressAudioStateEmit = false;
      });
    }

    if (!hadPreSeededIdentity) {
      // Host initiated handshake via READY + port -> answer HELLO with declarations over the bound port.
      emitEnvelope("HELLO", { challenge: challengeUsed, declarations }, parsed.requestId);
    }

    flushDeferredReadiness();
  };

  if (win) {
    resources.addListener(win as unknown as EventTarget, "message", handleWindowHandshake);
  }

  // If pre-seeded with exact identity + challenge + exact parentOrigin, initiate HELLO handshake immediately.
  if (boundIdentity && expectedChallenge && primaryParentOrigin && parentWin) {
    emitEnvelope("HELLO", { challenge: expectedChallenge, declarations }, "hello", primaryParentOrigin);
  }

  // Automatically bind trusted user gestures inside the document so unmuted audio unlocks cleanly.
  if (options.autoBindUserGestures !== false && win) {
    const onGesture = (ev: unknown) => {
      if (disposed || paused || audio.muted) return;
      void audio.notifyUserGesture(ev as VoxaPlayUserGestureEventLike);
    };
    resources.addListener(win as unknown as EventTarget, "pointerdown", onGesture, { capture: true, passive: true });
    resources.addListener(win as unknown as EventTarget, "keydown", onGesture, { capture: true, passive: true });
    resources.addListener(win as unknown as EventTarget, "touchend", onGesture, { capture: true, passive: true });
  }

  const notifyContextLost = (recoverable: boolean): void => {
    if (disposed) return;
    paused = true;
    inputOwner = false;
    clockLastMs = null;
    try {
      hooks.onClearInputs?.();
    } catch {
      // Ignore input clear errors.
    }
    privateCover.pause();
    privatePreview?.fault("CONTEXT_LOST");
    capture.pause();
    void audio.pause();
    try {
      hooks.onContextLost?.(recoverable);
    } catch {
      // Ignore consumer callback errors.
    }
    if (boundIdentity && (port || options.onEmit)) {
      emitEnvelope("CONTEXT_LOST", { recoverable }, `ctx_lost_${outboundSeq + 1}`);
    }
  };

  return {
    get declarations() {
      return declarations;
    },
    get identity() {
      return boundIdentity;
    },
    get connected() {
      return handshakeCompleted && port !== null && !disposed;
    },
    get paused() {
      return paused;
    },
    get disposed() {
      return disposed;
    },
    get inputOwner() {
      return inputOwner;
    },
    get roundId() {
      return currentRoundId;
    },
    audio,
    capture,
    resources,
    receive(message: VoxaPlayEnvelope): void {
      receiveOnChannel(message);
    },
    dispose(): void {
      void performTeardown(`dispose_${outboundSeq + 1}`);
    },
    stepClock(nowMs: number, maxDtSec = 0.08): number {
      if (paused || disposed || !Number.isFinite(nowMs)) {
        clockLastMs = null;
        return 0;
      }
      if (clockLastMs === null) {
        clockLastMs = nowMs;
        return 0;
      }
      const rawDt = (nowMs - clockLastMs) / 1000;
      clockLastMs = nowMs;
      if (!Number.isFinite(rawDt) || rawDt <= 0) return 0;
      return Math.min(maxDtSec, rawDt);
    },
    resetClock(): void {
      clockLastMs = null;
    },
    attachCanvas,
    notifyFirstFrame(width?: number, height?: number, explicitCanvas?: HTMLCanvasElement | null): void {
      if (disposed) return;
      const canvas = resolveCanvas(explicitCanvas);
      capture.captureAfterRender(canvas);
      if (firstFrameSent) return;
      const w = Math.max(
        1,
        Math.round(
          width ??
            canvas?.clientWidth ??
            canvas?.width ??
            (typeof window !== "undefined" ? window.innerWidth : declarations.minViewport.width),
        ),
      );
      const h = Math.max(
        1,
        Math.round(
          height ??
            canvas?.clientHeight ??
            canvas?.height ??
            (typeof window !== "undefined" ? window.innerHeight : declarations.minViewport.height),
        ),
      );
      if (boundIdentity && (port || options.onEmit)) {
        firstFrameSent = true;
        emitEnvelope("FIRST_FRAME", { width: w, height: h }, "first_frame");
        flushDeferredReadiness();
      } else {
        queuedFirstFrame = { width: w, height: h };
      }
    },
    afterRenderFrame(explicitCanvas?: HTMLCanvasElement | null): boolean {
      if (disposed || paused) return false;
      const canvas = resolveCanvas(explicitCanvas);
      if (canvas && privatePreview) privatePreview.frame();
      const copied = privatePreview && privateCover.afterRenderFrame(canvas);
      return capture.captureAfterRender(canvas) || !!copied;
    },
    notifyInputReady(): void {
      if (disposed || inputReadySent) return;
      if (firstFrameSent && boundIdentity && (port || options.onEmit)) {
        inputReadySent = true;
        emitEnvelope("INPUT_READY", {}, "input_ready");
      } else {
        queuedInputReady = true;
      }
    },
    notifyStarted(roundId?: string): void {
      if (disposed) return;
      const resolved = roundId
        ? sanitizePlayId(roundId, `round${roundCounter}`)
        : currentRoundId || `round${roundCounter}`;
      currentRoundId = resolved;
      roundCounter += 1;
      const reqId = pendingStartRequestId ?? `started_${outboundSeq + 1}`;
      pendingStartRequestId = null;
      if (boundIdentity && (port || options.onEmit)) {
        emitEnvelope("STARTED", { roundId: resolved }, reqId);
      }
    },
    notifyGameOver(roundId?: string): void {
      if (disposed) return;
      const resolved = sanitizePlayId(roundId ?? currentRoundId, currentRoundId);
      if (boundIdentity && (port || options.onEmit)) {
        emitEnvelope("GAME_OVER", { roundId: resolved }, `game_over_${outboundSeq + 1}`);
      }
    },
    notifyError(code: string, recoverable: boolean): void {
      if (disposed) return;
      const safeCode = sanitizePlayId(code, "RUNTIME_ERROR");
      privatePreview?.fault(safeCode);
      if (boundIdentity && (port || options.onEmit)) {
        emitEnvelope("ERROR", { code: safeCode, recoverable: Boolean(recoverable) }, `err_${outboundSeq + 1}`);
      }
    },
    notifyContextLost,
    notifyUserGesture(event?: VoxaPlayUserGestureEventLike | null): Promise<VoxaPlayAudioWireState> {
      return audio.notifyUserGesture(event);
    },
  };
}
