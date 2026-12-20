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
    push(options.getAudioContext?.());
    if (options.getAudioContexts) {
      for (const ctx of options.getAudioContexts()) push(ctx);
    }
    return out;
  };

  const collectMedia = (): VoxaPlayMediaElementLike[] => {
    const out: VoxaPlayMediaElementLike[] = [];
    const seen = new Set<VoxaPlayMediaElementLike>();
    if (options.getMediaElements) {
      for (const el of options.getMediaElements()) {
        if (el && !seen.has(el)) {
          seen.add(el);
          out.push(el);
        }
      }
    }
    return out;
  };

  const emitIfChanged = (nextStatus: VoxaPlayAudioStatus): VoxaPlayAudioWireState => {
    const nextWire = toWireAudioState(nextStatus);
    const changed = nextStatus !== lastStatus || nextWire !== lastWireState;
    lastStatus = nextStatus;
    lastWireState = nextWire;
    if (changed) {
      options.onStateChange?.(nextWire, nextStatus);
    }
    return nextWire;
  };

  const applyHardMute = (shouldMute: boolean): void => {
    try {
      options.onMuteChange?.(shouldMute);
    } catch {
      // Audio hook errors cannot break lifecycle transitions.
    }
    for (const media of collectMedia()) {
      try {
        media.muted = shouldMute;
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
    if (mediaList.some((m) => m.paused)) {
      return emitIfChanged("blocked");
    }
    return emitIfChanged("audible");
  };

  const attemptUnlockInTrustedGesture = async (): Promise<VoxaPlayAudioWireState> => {
    if (!hasAudio) return emitIfChanged("unavailable");
    if (disposed || muted || paused) return emitIfChanged("muted");

    applyHardMute(false);
    let unlocked = true;
    try {
      const hookResult = await options.onUnlockInGesture?.();
      if (hookResult === false) unlocked = false;
    } catch {
      unlocked = false;
    }

    const contexts = collectContexts();
    for (const ctx of contexts) {
      if (ctx.state === "closed") {
        return emitIfChanged("unavailable");
      }
      if (ctx.state !== "running") {
        try {
          await ctx.resume();
        } catch {
          unlocked = false;
        }
      }
      if (ctx.state !== "running") {
        unlocked = false;
      }
    }

    const mediaList = collectMedia();
    for (const media of mediaList) {
      try {
        media.muted = false;
        const result = media.play();
        if (result && typeof (result as Promise<void>).then === "function") {
          await result;
        }
      } catch {
        unlocked = false;
      }
      if (media.paused) {
        unlocked = false;
      }
    }

    if (disposed || muted || paused) {
      return emitIfChanged("muted");
    }
    if (!unlocked) {
      hookUnlocked = false;
      return emitIfChanged("blocked");
    }
    if (contexts.length === 0 && mediaList.length === 0) {
      if (typeof options.onUnlockInGesture === "function") {
        hookUnlocked = true;
        return emitIfChanged("audible");
      }
      return emitIfChanged("unavailable");
    }
    return evaluateStatus(false);
  };

  // Enforce default mute on construction.
  if (muted) {
    applyHardMute(true);
  }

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
      muted = Boolean(nextMuted);
      if (!hasAudio) {
        return emitIfChanged("unavailable");
      }
      if (disposed) {
        return emitIfChanged("muted");
      }
      if (muted || paused) {
        applyHardMute(true);
        return emitIfChanged("muted");
      }
      applyHardMute(false);
      // Only call resume()/play() if this transition occurs inside a real trusted gesture!
      if (isTrustedUserGesture(gestureEvent, checkActivation)) {
        return attemptUnlockInTrustedGesture();
      }
      // Otherwise verify whether audio is already genuinely running; if suspended, report "blocked".
      return evaluateStatus();
    },
    async notifyUserGesture(event?: VoxaPlayUserGestureEventLike | null) {
      if (!hasAudio) return emitIfChanged("unavailable");
      if (disposed || paused || muted) return emitIfChanged("muted");
      if (!isTrustedUserGesture(event, checkActivation)) {
        return evaluateStatus();
      }
      return attemptUnlockInTrustedGesture();
    },
    async pause() {
      paused = true;
      hookUnlocked = false;
      if (!hasAudio) return emitIfChanged("unavailable");
      applyHardMute(true);
      try {
        await options.onSuspend?.();
      } catch {
        // Ignore suspend callback failures.
      }
      for (const media of collectMedia()) {
        try {
          media.muted = true;
          media.pause();
        } catch {
          // Ignore media pause failures.
        }
      }
      for (const ctx of collectContexts()) {
        if (ctx.state === "running") {
          try {
            await ctx.suspend();
          } catch {
            // Ignore AudioContext suspend failures.
          }
        }
      }
      return emitIfChanged("muted");
    },
    async resume(gestureEvent?: VoxaPlayUserGestureEventLike | null) {
      if (disposed) return emitIfChanged(hasAudio ? "muted" : "unavailable");
      paused = false;
      if (!hasAudio) return emitIfChanged("unavailable");
      if (muted) {
        applyHardMute(true);
        return emitIfChanged("muted");
      }
      applyHardMute(false);
      try {
        await options.onResume?.();
      } catch {
        // Ignore resume hook errors.
      }
      if (isTrustedUserGesture(gestureEvent, checkActivation)) {
        return attemptUnlockInTrustedGesture();
      }
      // Re-confirm actual context state: browsers often require a new gesture after pause/interrupt.
      return evaluateStatus();
    },
    async teardown() {
      if (disposed) return;
      disposed = true;
      paused = true;
      hookUnlocked = false;
      applyHardMute(true);
      try {
        await options.onSuspend?.();
      } catch {
        // Ignore suspend errors during teardown.
      }
      for (const media of collectMedia()) {
        try {
          media.muted = true;
          media.pause();
        } catch {
          // Ignore media teardown errors.
        }
      }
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
      for (const ctx of contexts) {
        if (ctx.state !== "closed") {
          try {
            await ctx.close();
          } catch {
            // Ignore AudioContext close failures.
          }
        }
      }
      try {
        await options.onClose?.();
      } catch {
        // Ignore close hook failures.
      }
      emitIfChanged(hasAudio ? "muted" : "unavailable");
    },
  };
}
