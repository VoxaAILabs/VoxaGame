import { toWireAudioState, type VoxaPlayAudioStatus, type VoxaPlayAudioWireState } from "./types.js";

export interface VoxaPlayAudioContextLike {
  readonly state: "suspended" | "running" | "closed" | "interrupted" | string;
  resume(): Promise<void>;
  suspend(): Promise<void>;
  close(): Promise<void>;
  addEventListener?(type: "statechange", listener: () => void): void;
  removeEventListener?(type: "statechange", listener: () => void): void;
}

export interface VoxaPlayMediaElementLike {
  muted: boolean;
  readonly paused: boolean;
  play(): Promise<void> | void;
  pause(): void;
  currentTime?: number;
}

export interface VoxaPlayUserGestureEventLike {
  readonly isTrusted?: boolean;
}

/** The SDK cannot undo synchronous third-party effects already performed by an audio hook. */
export interface VoxaPlayAudioManagerOptions {
  /** Whether the game provides audio at all (default true). False always reports "unavailable" / wire "none". */
  readonly hasAudio?: boolean;
  /** Initial mute state (always defaults to true per VoxaPlay muted-by-default rule). */
  readonly initialMuted?: boolean;
  /** Return one or more active Web Audio contexts managed by the game. */
  readonly getAudioContext?: () => VoxaPlayAudioContextLike | null | undefined;
  readonly getAudioContexts?: () => readonly (VoxaPlayAudioContextLike | null | undefined)[];
  /** Return any HTMLMediaElements (music/sfx audio tags) managed by the game. */
  readonly getMediaElements?: () => readonly (VoxaPlayMediaElementLike | null | undefined)[];
  /** Dedicated unity GainNode after the game mixer. Keep volume automation upstream. */
  readonly getOutputGate?: () => Pick<GainNode, "gain"> | null | undefined;
  /** Sync mute state to the game's audio engine (cuts gain immediately when muted is true). */
  readonly onMuteChange?: (muted: boolean) => void;
  /** Invoked ONLY inside verified trusted user gestures to lazily create/unlock game audio. */
  readonly onUnlockInGesture?: () => Promise<boolean | void> | boolean | void;
  /** Invoked immediately on PAUSE and TEARDOWN to silence scheduled/continuous voices. */
  readonly onSuspend?: () => Promise<void> | void;
  /** Invoked on RESUME when unmuted so game engines can re-arm audio if context is running. */
  readonly onResume?: () => Promise<void> | void;
  /** Invoked on permanent TEARDOWN to dispose audio engine resources. */
  readonly onClose?: () => Promise<void> | void;
  /** Optional listener invoked whenever the verified audio state changes. */
  readonly onStateChange?: (wireState: VoxaPlayAudioWireState, status: VoxaPlayAudioStatus) => void;
  /** Optional hook to check browser userActivation when no DOM event object is supplied. */
  readonly isUserActivationActive?: () => boolean;
}

export interface VoxaPlayAudioManager {
  readonly muted: boolean;
  readonly paused: boolean;
  readonly disposed: boolean;
  readonly status: VoxaPlayAudioStatus;
  readonly wireState: VoxaPlayAudioWireState;
  /** Inspect actual AudioContext/media state without unlocking. */
  refreshState(): VoxaPlayAudioWireState;
  /**
   * Apply host/user mute intent. Never falsely reports "audible": unmuting without a running
   * AudioContext (or outside a trusted user gesture) reports "blocked" until unlocked by a real gesture.
   */
  setMuted(muted: boolean, gestureEvent?: VoxaPlayUserGestureEventLike | null): Promise<VoxaPlayAudioWireState>;
  /**
   * Called from DOM pointerdown/click/keydown/touchend handlers inside the game.
   * Unlocks Web Audio / HTMLMediaElement ONLY if `event.isTrusted === true` (or active browser userActivation).
   */
  notifyUserGesture(event?: VoxaPlayUserGestureEventLike | null): Promise<VoxaPlayAudioWireState>;
  /** Immediately cuts output and suspends all audio contexts/media without discarding user mute intent. */
  pause(): Promise<VoxaPlayAudioWireState>;
  /** Restores audio after pause only if unmuted AND audio playback is verified running; otherwise "blocked". */
  resume(gestureEvent?: VoxaPlayUserGestureEventLike | null): Promise<VoxaPlayAudioWireState>;
  /** Permanently cuts output, stops media, and closes all AudioContexts. */
  teardown(): Promise<void>;
}

function defaultIsUserActivationActive(): boolean {
  try {
    if (typeof navigator !== "undefined") {
      const activation = (navigator as { userActivation?: { isActive?: boolean } }).userActivation;
      if (activation && typeof activation.isActive === "boolean") {
        return activation.isActive;
      }
    }
  } catch {
    // Ignore restricted navigator environments.
  }
  return false;
}

export function isTrustedUserGesture(
  event?: VoxaPlayUserGestureEventLike | null,
  isUserActivationActive: () => boolean = defaultIsUserActivationActive,
): boolean {
  if (event !== undefined && event !== null) {
    return event.isTrusted === true;
  }
  return isUserActivationActive();
}

export function createVoxaPlayAudioManager(options: VoxaPlayAudioManagerOptions = {}): VoxaPlayAudioManager {
  const hasAudio = options.hasAudio !== false;
  const checkActivation = options.isUserActivationActive ?? defaultIsUserActivationActive;

  let muted = options.initialMuted ?? true;
  let paused = false;
  let disposed = false;
  let audioEpoch = 0;
  const silent = () => disposed || paused || muted;
  let hookUnlocked = false;
  let lastStatus: VoxaPlayAudioStatus = hasAudio ? (muted ? "muted" : "blocked") : "unavailable";
  let lastWireState: VoxaPlayAudioWireState = toWireAudioState(lastStatus);

  const trackedContexts = new Set<VoxaPlayAudioContextLike>();
  const contextListeners = new Map<VoxaPlayAudioContextLike, () => void>();

  const collectContexts = (): VoxaPlayAudioContextLike[] => {
    const out: VoxaPlayAudioContextLike[] = [];
    const seen = new Set<VoxaPlayAudioContextLike>();
    const push = (ctx: VoxaPlayAudioContextLike | null | undefined) => {
      if (!ctx || seen.has(ctx)) return;
      seen.add(ctx);
      out.push(ctx);
      if (!disposed && !trackedContexts.has(ctx)) {
        trackedContexts.add(ctx);
        if (typeof ctx.addEventListener === "function") {
          const onChange = () => {
            if (!disposed) evaluateStatus();
          };
          contextListeners.set(ctx, onChange);
          try {
            ctx.addEventListener("statechange", onChange);
          } catch {
            // Ignore non-standard AudioContext shims.
          }
        }
      }
    };
    try {
      push(options.getAudioContext?.());
      for (const ctx of options.getAudioContexts?.() ?? []) push(ctx);
    } catch {
      // A game may already have released its graph during teardown.
    }
    return out;
  };

  const collectMedia = (): VoxaPlayMediaElementLike[] => {
    const out: VoxaPlayMediaElementLike[] = [];
    const seen = new Set<VoxaPlayMediaElementLike>();
    try {
      for (const el of options.getMediaElements?.() ?? []) {
        if (el && !seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
    } catch {
      // A detached document may no longer expose its elements.
    }
    return out;
  };

  const emitIfChanged = (nextStatus: VoxaPlayAudioStatus): VoxaPlayAudioWireState => {
    const nextWire = toWireAudioState(nextStatus);
    const changed = nextStatus !== lastStatus || nextWire !== lastWireState;
    lastStatus = nextStatus;
    lastWireState = nextWire;
    if (changed) {
      try {
        options.onStateChange?.(nextWire, nextStatus);
      } catch {
        // Observers cannot prevent audio shutdown.
      }
    }
    return nextWire;
  };

  const syncOutputGate = () => {
    try {
      const gain = options.getOutputGate?.()?.gain;
      if (!gain) return;
      gain.cancelScheduledValues(0);
      gain.value = silent() ? 0 : 1;
    } catch {
      // A released graph must not prevent suspension or closing the context.
    }
  };

  const applyHardMute = (shouldMute: boolean): void => {
    const epoch = audioEpoch;
    try {
      options.onMuteChange?.(shouldMute);
    } catch {
      // Audio hook errors cannot break lifecycle transitions.
    }
    syncOutputGate();
    for (const media of collectMedia()) {
      if (epoch !== audioEpoch) break;
      try {
        if (shouldMute) silenceMedia(media);
        else media.muted = false;
      } catch {
        // Ignore media element errors.
      }
    }
  };

  const evaluateStatus = (forcedBlocked = false): VoxaPlayAudioWireState => {
    if (!hasAudio) {
      return emitIfChanged("unavailable");
    }
    if (disposed || muted || paused) {
      return emitIfChanged("muted");
    }
    if (forcedBlocked) {
      return emitIfChanged("blocked");
    }
    const contexts = collectContexts();
    const mediaList = collectMedia();
    if (contexts.length === 0 && mediaList.length === 0) {
      // No AudioContext has been constructed yet (lazy creation happens on first trusted gesture).
      if (typeof options.onUnlockInGesture === "function") {
        return emitIfChanged(hookUnlocked ? "audible" : "blocked");
      }
      if (typeof options.getAudioContext === "function" || typeof options.getAudioContexts === "function") {
        return emitIfChanged("blocked");
      }
      return emitIfChanged("unavailable");
    }
    if (contexts.some((ctx) => ctx.state === "closed")) {
      return emitIfChanged("unavailable");
    }
    if (contexts.some((ctx) => ctx.state !== "running")) {
      return emitIfChanged("blocked");
    }
    if (mediaList.some((m) => m.paused || m.muted)) {
      return emitIfChanged("blocked");
    }
    return emitIfChanged("audible");
  };

  const silenceMedia = (media: VoxaPlayMediaElementLike): void => {
    try {
      media.muted = true;
    } catch {
      // Still attempt to pause a read-only media shim.
    }
    try {
      media.pause();
    } catch {
      // Detached media may no longer accept playback commands.
    }
  };

  // Native operations cannot be cancelled. Repair each individual completion
  // immediately, even if another context, element or game hook is still pending.
  const changeContext = async (
    ctx: VoxaPlayAudioContextLike,
    action: "resume" | "suspend" | "close",
    epoch: number,
  ): Promise<boolean> => {
    let ok = true;
    try {
      await ctx[action]();
    } catch {
      ok = false;
    }
    if (epoch !== audioEpoch && ctx.state !== "closed") {
      if (disposed) return changeContext(ctx, "close", audioEpoch);
      if (silent() && ctx.state === "running") return changeContext(ctx, "suspend", audioEpoch);
      // Undo only a stale suspension of an already running context. Ordinary
      // non-gesture resumes must still verify playback without unlocking it.
      if (!silent() && action === "suspend" && ctx.state === "suspended") {
        return changeContext(ctx, "resume", audioEpoch);
      }
    }
    return ok;
  };

  const playMedia = async (media: VoxaPlayMediaElementLike, epoch: number): Promise<boolean> => {
    try {
      media.muted = false;
      await media.play();
      return !media.paused;
    } catch {
      return false;
    } finally {
      if (epoch !== audioEpoch && silent()) silenceMedia(media);
    }
  };

  const runHook = async (hook: () => Promise<boolean | void> | boolean | void): Promise<boolean> => {
    const epoch = audioEpoch;
    const wasSilent = silent();
    try {
      return (await hook()) !== false;
    } catch {
      return false;
    } finally {
      // The hook may have constructed the output node after pause or teardown.
      syncOutputGate();
      // A lazy engine may only expose its media or context as the hook settles.
      if (epoch !== audioEpoch && wasSilent && !silent()) {
        // A stale engine suspend may have changed the element's mute flag.
        // Do not initiate playback outside the original trusted event.
        for (const media of collectMedia()) {
          if (silent()) break;
          try {
            media.muted = false;
          } catch {
            // Detached media cannot be restored.
          }
        }
      } else if (epoch !== audioEpoch && !wasSilent && silent()) {
        for (const media of collectMedia()) {
          if (!media.paused || !media.muted) silenceMedia(media);
        }
        await Promise.all(collectContexts().map(ctx => {
          if (ctx.state === "closed") return;
          if (disposed) return changeContext(ctx, "close", audioEpoch);
          if (ctx.state === "running") return changeContext(ctx, "suspend", audioEpoch);
        }));
      }
    }
  };

  const cutOutput = async (epoch: number, suspendGame: boolean): Promise<VoxaPlayAudioWireState> => {
    hookUnlocked = false;
    applyHardMute(true);
    if (disposed || epoch !== audioEpoch) return lastWireState;
    // A mixer may swap graphs while voices are still draining in the previous one.
    collectContexts();
    const pending = [...trackedContexts].filter(ctx => ctx.state === "running")
      .map(ctx => changeContext(ctx, "suspend", epoch));
    if (suspendGame && options.onSuspend) pending.push(runHook(options.onSuspend));
    if (epoch === audioEpoch) evaluateStatus();
    await Promise.all(pending);
    if (disposed || epoch !== audioEpoch) return lastWireState;
    return evaluateStatus();
  };

  const activate = async (epoch: number, trusted: boolean, resumeGame: boolean): Promise<VoxaPlayAudioWireState> => {
    applyHardMute(false);
    const pending: Promise<boolean>[] = [];
    if (epoch !== audioEpoch || silent()) return lastWireState;
    if (resumeGame && options.onResume) pending.push(runHook(options.onResume));
    // Start all gesture-gated work on the event stack. A slow engine callback
    // or one blocked context must not consume another element's activation.
    if (trusted && epoch === audioEpoch && !silent()) {
      if (options.onUnlockInGesture) pending.push(runHook(options.onUnlockInGesture));
      for (const ctx of collectContexts()) {
        if (epoch !== audioEpoch || silent()) break;
        if (ctx.state !== "running" && ctx.state !== "closed") pending.push(changeContext(ctx, "resume", epoch));
      }
      for (const media of collectMedia()) {
        if (epoch !== audioEpoch || silent()) break;
        pending.push(playMedia(media, epoch));
      }
    }
    const results = await Promise.all(pending);
    if (disposed || epoch !== audioEpoch || silent()) return lastWireState;
    if (trusted) {
      hookUnlocked = results.every(Boolean);
      if (!hookUnlocked) return evaluateStatus(true);
    }
    return evaluateStatus();
  };

  // Enforce default mute on construction.
  if (muted) void cutOutput(audioEpoch, false);
  else syncOutputGate();

  return {
    get muted() {
      return muted;
    },
    get paused() {
      return paused;
    },
    get disposed() {
      return disposed;
    },
    get status() {
      return lastStatus;
    },
    get wireState() {
      return lastWireState;
    },
    refreshState() {
      return evaluateStatus();
    },
    async setMuted(nextMuted: boolean, gestureEvent?: VoxaPlayUserGestureEventLike | null) {
      if (disposed) return lastWireState;
      const epoch = ++audioEpoch;
      muted = Boolean(nextMuted);
      if (!hasAudio) return emitIfChanged("unavailable");
      if (muted || paused) return cutOutput(epoch, false);
      return activate(epoch, isTrustedUserGesture(gestureEvent, checkActivation), false);
    },
    async notifyUserGesture(event?: VoxaPlayUserGestureEventLike | null) {
      if (!hasAudio || silent() || !isTrustedUserGesture(event, checkActivation)) return evaluateStatus();
      return activate(++audioEpoch, true, false);
    },
    async pause() {
      if (disposed) return lastWireState;
      paused = true;
      return cutOutput(++audioEpoch, hasAudio);
    },
    async resume(gestureEvent?: VoxaPlayUserGestureEventLike | null) {
      if (disposed) return lastWireState;
      const epoch = ++audioEpoch;
      paused = false;
      if (!hasAudio) return emitIfChanged("unavailable");
      if (muted) return cutOutput(epoch, false);
      return activate(epoch, isTrustedUserGesture(gestureEvent, checkActivation), true);
    },
    async teardown() {
      if (disposed) return;
      const epoch = ++audioEpoch;
      disposed = true;
      paused = true;
      hookUnlocked = false;
      applyHardMute(true);
      const contexts = new Set([...trackedContexts, ...collectContexts()]);
      for (const [ctx, listener] of contextListeners) {
        try {
          ctx.removeEventListener?.("statechange", listener);
        } catch {
          // Ignore listener removal errors.
        }
      }
      contextListeners.clear();
      trackedContexts.clear();
      evaluateStatus();
      try {
        await Promise.all([
          options.onSuspend && runHook(options.onSuspend),
          ...Array.from(contexts, ctx => ctx.state === "closed" || changeContext(ctx, "close", epoch)),
        ]);
      } finally {
        // Teardown is terminal. No later intent can reopen the manager.
        if (options.onClose) await runHook(options.onClose);
      }
    },
  };
}
