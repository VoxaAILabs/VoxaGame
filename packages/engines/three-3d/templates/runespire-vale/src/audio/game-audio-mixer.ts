/**
 * GameAudioMixer — Reusable AAA WebAudio Mixing Engine (Zero Game-Specific Dependencies)
 *
 * Designed for direct use in Three.js templates and future extraction into `@pressmake/three-runtime`:
 * - Dedicated SFX / BGM / Voice buses -> subtle canyon reverb send -> Master DynamicsCompressor -> AnalyserNode
 * - Randomized pitch jitter per SFX to eliminate machine-gun repetition
 * - 2D world-space stereo panning (`StereoPannerNode`) & smooth Hermite distance rolloff
 * - Per-cue cooldown throttling + global concurrent SFX voice cap (default 12)
 * - Priority-ordered single-channel announcer voice queue with stale-item expiry (>4s)
 * - Automatic BGM ducking (120ms down to 35%, 600ms smooth release) during voices & fanfares
 * - Live bilingual/multi-locale voice switching & non-blocking background preloading
 * - Mobile first-gesture AudioContext unlock + deferred BGM fade-in + safe synth fallback
 * - `localStorage` settings persistence & 6-field `audio_responsiveness` telemetry compatibility
 */

export type AudioBusKind = "sfx" | "bgm" | "voice";

export interface AudioMixerSettings {
  readonly sfxEnabled: boolean;
  readonly bgmEnabled: boolean;
  readonly voiceEnabled: boolean;
  readonly sfxVolume: number;
  readonly bgmVolume: number;
  readonly voiceVolume: number;
  readonly masterMuted: boolean;
}

export interface SfxCueConfig {
  readonly id: string;
  readonly url: string;
  readonly volume?: number;
  readonly pitchJitter?: number;
  readonly cooldownMs?: number;
  readonly maxConcurrent?: number;
  readonly reverbSend?: number;
  readonly duckBgmSec?: number;
}

export interface BgmTrackConfig {
  readonly id: string;
  readonly url: string;
  readonly volume?: number;
  readonly loop?: boolean;
  readonly fadeInSec?: number;
  readonly fadeOutSec?: number;
}

export interface VoiceCueConfig {
  readonly id: string;
  readonly urlByLocale: Readonly<Record<string, string>>;
  readonly priority?: number;
  readonly expiresMs?: number;
  readonly volume?: number;
  readonly clearQueue?: boolean;
}

export interface PlaySfxOptions {
  readonly volume?: number;
  readonly pitch?: number;
  readonly pitchJitter?: number;
  readonly worldX?: number;
  readonly worldZ?: number;
  readonly pan?: number;
  readonly isGlobal?: boolean;
  readonly maxDistance?: number;
  readonly cooldownMs?: number;
  readonly duckBgmSec?: number;
  readonly fallbackPayload?: unknown;
}

export interface EnqueueVoiceOptions {
  readonly locale?: string;
  readonly priority?: number;
  readonly expiresMs?: number;
  readonly clearQueue?: boolean;
  readonly volume?: number;
  readonly countInTelemetry?: boolean;
  readonly delayMs?: number;
}

export interface GameAudioMixerTelemetry {
  readonly audioMuted: boolean;
  readonly audioUnlocked: boolean;
  readonly audioContextState: AudioContextState | "unavailable";
  readonly audioCueCount: number;
  readonly audioPeakDelta: number;
  readonly audioOutputPeak: number;
  readonly loadedBufferCount: number;
  readonly activeSfxCount: number;
  readonly bgmPlaying: boolean;
  readonly voicePlaying: boolean;
}

export interface AudioStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface GameAudioMixerOptions {
  readonly sfxCatalog?: readonly SfxCueConfig[];
  readonly bgmCatalog?: readonly BgmTrackConfig[];
  readonly voiceCatalog?: readonly VoiceCueConfig[];
  readonly initialLocale?: string;
  readonly maxConcurrentSfx?: number;
  readonly defaultMaxDistance?: number;
  readonly duckLevel?: number;
  readonly duckAttackSec?: number;
  readonly duckReleaseSec?: number;
  readonly storageKey?: string | null;
  readonly storage?: AudioStorageLike | null;
  readonly autoAttachUnlock?: boolean;
  readonly initialSettings?: Partial<AudioMixerSettings>;
  readonly audioContextFactory?: () => AudioContext | null;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly random?: () => number;
  readonly onFallbackSfx?: (cueId: string, opts: PlaySfxOptions) => boolean;
}

interface QueuedVoiceItem {
  readonly id: string;
  readonly locale: string;
  readonly priority: number;
  readonly expiresMs: number;
  readonly volume: number;
  readonly enqueuedAt: number;
  readonly readyAt: number;
  readonly countInTelemetry: boolean;
}

const DEFAULT_SETTINGS: AudioMixerSettings = {
  sfxEnabled: true,
  bgmEnabled: true,
  voiceEnabled: true,
  sfxVolume: 0.88,
  bgmVolume: 0.56,
  voiceVolume: 0.96,
  masterMuted: false,
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function smoothstep01(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

function createSubtleHallImpulse(ctx: AudioContext, durationSec = 0.36): AudioBuffer | null {
  try {
    const sr = ctx.sampleRate || 44100;
    const len = Math.max(1, Math.floor(sr * durationSec));
    const buf = ctx.createBuffer(2, len, sr);
    let seed = 0x2f6e2b1;
    for (let ch = 0; ch < 2; ch++) {
      const data = buf.getChannelData(ch);
      for (let i = 0; i < len; i++) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const white = (seed / 4294967296) * 2 - 1;
        const decay = Math.pow(1 - i / len, 2.6);
        data[i] = white * decay * 0.35;
      }
    }
    return buf;
  } catch {
    return null;
  }
}

export class GameAudioMixer {
  private readonly sfxCatalog = new Map<string, SfxCueConfig>();
  private readonly bgmCatalog = new Map<string, BgmTrackConfig>();
  private readonly voiceCatalog = new Map<string, VoiceCueConfig>();

  private readonly maxConcurrentSfx: number;
  private readonly defaultMaxDistance: number;
  private readonly duckLevel: number;
  private readonly duckAttackSec: number;
  private readonly duckReleaseSec: number;
  private readonly storageKey: string | null;
  private readonly storage: AudioStorageLike | null;
  private readonly audioContextFactory: () => AudioContext | null;
  private readonly fetchImpl: typeof fetch | null;
  private readonly nowMs: () => number;
  private readonly random: () => number;
  private readonly onFallbackSfx?: (cueId: string, opts: PlaySfxOptions) => boolean;

  private settings: AudioMixerSettings;
  private locale: string;
  private disposed = false;

  // WebAudio graph nodes
  private ctx: AudioContext | null = null;
  private sfxBus: GainNode | null = null;
  private bgmBus: GainNode | null = null;
  private bgmDuckGain: GainNode | null = null;
  private voiceBus: GainNode | null = null;
  private reverbInput: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private masterGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private readonly analyserData = new Float32Array(256);

  // Decoded buffer cache & pre-gesture raw byte cache (keyed by URL)
  private readonly rawBytes = new Map<string, ArrayBuffer>();
  private readonly pendingFetches = new Map<string, Promise<ArrayBuffer | null>>();
  private readonly buffers = new Map<string, AudioBuffer>();
  private readonly pendingLoads = new Map<string, Promise<AudioBuffer | null>>();
  private readonly failedUrls = new Set<string>();

  // Spatial listener
  private listenerX = 0;
  private listenerZ = 0;

  // Throttling & voice tracking
  private activeSfxCount = 0;
  private readonly activeByCue = new Map<string, number>();
  private readonly lastPlayedAt = new Map<string, number>();
  private readonly activeSfxSources = new Set<AudioBufferSourceNode>();

  // BGM state
  private desiredBgmId: string | null = null;
  private playingBgmId: string | null = null;
  private bgmSource: AudioBufferSourceNode | null = null;
  private bgmTrackGain: GainNode | null = null;
  private bgmDuckUntilMs = 0;
  private bgmDuckTimer: ReturnType<typeof setTimeout> | null = null;
  private isBgmDucked = false;

  // Announcer queue state (single-channel)
  private readonly voiceQueue: QueuedVoiceItem[] = [];
  private activeVoiceSource: AudioBufferSourceNode | null = null;
  private activeVoiceId: string | null = null;
  private activeVoiceItem: QueuedVoiceItem | null = null;
  private activeVoiceStartAudioTime = 0;
  private voiceGeneration = 0;
  private lastVoiceEnqueued = new Map<string, number>();
  private voiceBusy = false;

  // Telemetry
  private cueCount = 0;
  private previousPeak = 0;
  private peakDelta = 0;

  // Listeners for settings changes
  private readonly settingsListeners = new Set<(settings: AudioMixerSettings) => void>();

  // Gesture unlock listeners
  private readonly gestureEvents: readonly (keyof WindowEventMap)[] = [
    "pointerdown",
    "touchstart",
    "keydown",
    "mousedown",
  ];
  private gestureAttached = false;
  private readonly handleGesture = (): void => {
    this.unlock();
    if (this.ctx && this.ctx.state === "running") {
      this.detachGestureListeners();
    }
  };

  constructor(options?: GameAudioMixerOptions) {
    this.maxConcurrentSfx = Math.max(1, options?.maxConcurrentSfx ?? 12);
    this.defaultMaxDistance = Math.max(4, options?.defaultMaxDistance ?? 38);
    this.duckLevel = clamp(options?.duckLevel ?? 0.35, 0.05, 1);
    this.duckAttackSec = Math.max(0.02, options?.duckAttackSec ?? 0.12);
    this.duckReleaseSec = Math.max(0.05, options?.duckReleaseSec ?? 0.6);
    this.storageKey = options?.storageKey === undefined ? "runespire_audio_settings_v1" : options.storageKey;
    this.storage = options?.storage !== undefined ? options.storage : this.resolveDefaultStorage();
    this.locale = options?.initialLocale ?? "zh-CN";
    this.nowMs = options?.nowMs ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
    this.random = options?.random ?? Math.random;
    this.fetchImpl = options?.fetchImpl ?? (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    this.onFallbackSfx = options?.onFallbackSfx;
    this.audioContextFactory = options?.audioContextFactory ?? (() => this.createBrowserAudioContext());

    const persisted = this.loadPersistedSettings();
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...persisted,
      ...(options?.initialSettings ?? {}),
    };

    if (options?.sfxCatalog) {
      for (const entry of options.sfxCatalog) this.sfxCatalog.set(entry.id, entry);
    }
    if (options?.bgmCatalog) {
      for (const entry of options.bgmCatalog) this.bgmCatalog.set(entry.id, entry);
    }
    if (options?.voiceCatalog) {
      for (const entry of options.voiceCatalog) this.voiceCatalog.set(entry.id, entry);
    }

    if (options?.autoAttachUnlock ?? true) {
      this.attachGestureListeners();
    }
  }

  private resolveDefaultStorage(): AudioStorageLike | null {
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        return window.localStorage;
      }
    } catch {
      // Storage blocked in sandboxed iframe
    }
    return null;
  }

  private loadPersistedSettings(): Partial<AudioMixerSettings> {
    if (!this.storage || !this.storageKey) return {};
    try {
      const raw = this.storage.getItem(this.storageKey);
      if (!raw) return {};
      const parsed = JSON.parse(raw) as Partial<AudioMixerSettings>;
      const out: { -readonly [K in keyof AudioMixerSettings]?: AudioMixerSettings[K] } = {};
      if (typeof parsed.sfxEnabled === "boolean") out.sfxEnabled = parsed.sfxEnabled;
      if (typeof parsed.bgmEnabled === "boolean") out.bgmEnabled = parsed.bgmEnabled;
      if (typeof parsed.voiceEnabled === "boolean") out.voiceEnabled = parsed.voiceEnabled;
      if (typeof parsed.sfxVolume === "number" && Number.isFinite(parsed.sfxVolume)) {
        out.sfxVolume = clamp(parsed.sfxVolume, 0, 1.5);
      }
      if (typeof parsed.bgmVolume === "number" && Number.isFinite(parsed.bgmVolume)) {
        out.bgmVolume = clamp(parsed.bgmVolume, 0, 1.5);
      }
      if (typeof parsed.voiceVolume === "number" && Number.isFinite(parsed.voiceVolume)) {
        out.voiceVolume = clamp(parsed.voiceVolume, 0, 1.5);
      }
      if (typeof parsed.masterMuted === "boolean") out.masterMuted = parsed.masterMuted;
      return out;
    } catch {
      return {};
    }
  }

  private persistSettings(): void {
    if (!this.storage || !this.storageKey) return;
    try {
      this.storage.setItem(this.storageKey, JSON.stringify(this.settings));
    } catch {
      // Ignore quota / security errors
    }
  }

  private createBrowserAudioContext(): AudioContext | null {
    if (typeof window === "undefined") return null;
    const win = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    const Ctor = win.AudioContext ?? win.webkitAudioContext;
    if (!Ctor) return null;
    try {
      return new Ctor();
    } catch {
      return null;
    }
  }

  private attachGestureListeners(): void {
    if (this.gestureAttached || typeof window === "undefined") return;
    this.gestureAttached = true;
    for (const evt of this.gestureEvents) {
      window.addEventListener(evt, this.handleGesture, { passive: true, capture: true });
    }
  }

  private detachGestureListeners(): void {
    if (!this.gestureAttached || typeof window === "undefined") return;
    this.gestureAttached = false;
    for (const evt of this.gestureEvents) {
      window.removeEventListener(evt, this.handleGesture, true);
    }
  }

  private readonly recordingEvents = new EventTarget();

  public onRecordingTapInvalidated(listener: () => void) {
    this.recordingEvents.addEventListener("invalidate", listener, { once: true });
    return () => this.recordingEvents.removeEventListener("invalidate", listener);
  }

  public invalidateRecordingTap(): void {
    this.recordingEvents.dispatchEvent(new Event("invalidate"));
  }

  public getRecordingTapNode() {
    return !this.disposed && !this.isMuted() && this.ctx?.state === "running" && this.analyser?.context === this.ctx
      ? this.analyser : null;
  }

  public ensureContext(): AudioContext | null {
    if (this.disposed) return null;
    if (this.ctx && this.ctx.state !== "closed") return this.ctx;

    if (this.ctx) this.invalidateRecordingTap();
    const audio = this.audioContextFactory();
    if (!audio) return null;

    try {
      this.ctx = audio;

      // Master dynamic compressor: keeps dense 5v5 teamfights punchy & clip-free
      const comp = audio.createDynamicsCompressor();
      comp.threshold.value = -14;
      comp.knee.value = 18;
      comp.ratio.value = 6;
      comp.attack.value = 0.004;
      comp.release.value = 0.18;
      this.compressor = comp;

      const master = audio.createGain();
      master.gain.value = this.settings.masterMuted ? 0 : 1;
      this.masterGain = master;

      const analyser = audio.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.35;
      this.analyser = analyser;

      comp.connect(master);
      master.connect(analyser);
      analyser.connect(audio.destination);

      // Dedicated Buses
      const sfxBus = audio.createGain();
      sfxBus.gain.value = this.settings.sfxEnabled ? this.settings.sfxVolume : 0;
      sfxBus.connect(comp);
      this.sfxBus = sfxBus;

      const bgmBus = audio.createGain();
      bgmBus.gain.value = this.settings.bgmEnabled ? this.settings.bgmVolume : 0;
      const bgmDuck = audio.createGain();
      bgmDuck.gain.value = 1;
      bgmBus.connect(bgmDuck);
      bgmDuck.connect(comp);
      this.bgmBus = bgmBus;
      this.bgmDuckGain = bgmDuck;

      const voiceBus = audio.createGain();
      voiceBus.gain.value = this.settings.voiceEnabled ? this.settings.voiceVolume : 0;
      voiceBus.connect(comp);
      this.voiceBus = voiceBus;

      // Subtle stone-canyon reverb send for SFX depth (optional if ConvolverNode supported)
      if (typeof audio.createConvolver === "function") {
        const ir = createSubtleHallImpulse(audio, 0.36);
        if (ir) {
          const revIn = audio.createGain();
          revIn.gain.value = 1;
          const conv = audio.createConvolver();
          conv.buffer = ir;
          const lp = audio.createBiquadFilter();
          lp.type = "lowpass";
          lp.frequency.value = 2400;
          const wet = audio.createGain();
          wet.gain.value = 0.12;
          revIn.connect(conv);
          conv.connect(lp);
          lp.connect(wet);
          wet.connect(sfxBus);
          this.reverbInput = revIn;
        }
      }

      return audio;
    } catch {
      this.ctx = null;
      return null;
    }
  }

  public getContext(): AudioContext | null {
    return this.ctx;
  }

  public unlock(): void {
    if (this.disposed || this.settings.masterMuted) return;
    const audio = this.ensureContext();
    if (!audio) return;
    this.flushRawBytesToBuffers();
    if (audio.state === "suspended") {
      void audio.resume().then(() => {
        if (this.disposed || this.settings.masterMuted) return;
        this.flushRawBytesToBuffers();
        this.tryStartDesiredBgm();
        this.pumpVoiceQueue();
      }).catch(() => {
        // Autoplay restriction before real user gesture
      });
    } else if (audio.state === "running") {
      this.tryStartDesiredBgm();
      this.pumpVoiceQueue();
    }
  }

  public async suspend(): Promise<void> {
    this.invalidateRecordingTap();
    if (this.bgmDuckTimer !== null) {
      clearTimeout(this.bgmDuckTimer);
      this.bgmDuckTimer = null;
    }
    this.stopCurrentVoice(false);
    this.stopBgm(false);
    if (this.ctx && this.ctx.state === "running" && typeof this.ctx.suspend === "function") {
      await this.ctx.suspend().catch(() => {});
    }
  }

  public resetTelemetryCounters(): void {
    this.cueCount = 0;
    this.previousPeak = 0;
    this.peakDelta = 0;
  }

  public getSettings(): AudioMixerSettings {
    return { ...this.settings };
  }

  public subscribeSettings(listener: (settings: AudioMixerSettings) => void): () => void {
    this.settingsListeners.add(listener);
    return () => {
      this.settingsListeners.delete(listener);
    };
  }

  private emitSettings(): void {
    const snap = this.getSettings();
    for (const listener of this.settingsListeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private applyBusGains(): void {
    const audio = this.ctx;
    if (!audio || audio.state === "closed") return;
    const now = audio.currentTime;
    const setGain = (node: GainNode | null, value: number): void => {
      if (!node) return;
      try {
        node.gain.cancelScheduledValues(now);
        node.gain.setTargetAtTime(value, now, 0.02);
      } catch {
        node.gain.value = value;
      }
    };

    setGain(this.masterGain, this.settings.masterMuted ? 0 : 1);
    setGain(this.sfxBus, this.settings.sfxEnabled ? this.settings.sfxVolume : 0);
    setGain(this.bgmBus, this.settings.bgmEnabled ? this.settings.bgmVolume : 0);
    setGain(this.voiceBus, this.settings.voiceEnabled ? this.settings.voiceVolume : 0);
  }

  public updateSettings(patch: Partial<AudioMixerSettings>): AudioMixerSettings {
    const next: AudioMixerSettings = {
      sfxEnabled: patch.sfxEnabled ?? this.settings.sfxEnabled,
      bgmEnabled: patch.bgmEnabled ?? this.settings.bgmEnabled,
      voiceEnabled: patch.voiceEnabled ?? this.settings.voiceEnabled,
      sfxVolume: clamp(patch.sfxVolume ?? this.settings.sfxVolume, 0, 1.5),
      bgmVolume: clamp(patch.bgmVolume ?? this.settings.bgmVolume, 0, 1.5),
      voiceVolume: clamp(patch.voiceVolume ?? this.settings.voiceVolume, 0, 1.5),
      masterMuted: patch.masterMuted ?? this.settings.masterMuted,
    };
    this.settings = next;
    if (this.isMuted()) this.invalidateRecordingTap();
    this.persistSettings();
    this.applyBusGains();

    if (!next.bgmEnabled || next.masterMuted) {
      // Keep desiredBgmId so toggling back on resumes smoothly
    } else if (this.desiredBgmId && !this.bgmSource) {
      this.tryStartDesiredBgm();
    }

    if (!next.voiceEnabled || next.masterMuted) {
      this.stopCurrentVoice(false);
    }

    this.emitSettings();
    return this.getSettings();
  }

  public setBusEnabled(bus: AudioBusKind, enabled: boolean): void {
    const patch: Partial<AudioMixerSettings> =
      bus === "sfx"
        ? { sfxEnabled: enabled, ...(enabled ? { masterMuted: false } : {}) }
        : bus === "bgm"
          ? { bgmEnabled: enabled, ...(enabled ? { masterMuted: false } : {}) }
          : { voiceEnabled: enabled, ...(enabled ? { masterMuted: false } : {}) };
    this.updateSettings(patch);
  }

  public setBusVolume(bus: AudioBusKind, volume: number): void {
    const clamped = clamp(Number.isFinite(volume) ? volume : 0.8, 0, 1.5);
    if (bus === "sfx") this.updateSettings({ sfxVolume: clamped });
    else if (bus === "bgm") this.updateSettings({ bgmVolume: clamped });
    else this.updateSettings({ voiceVolume: clamped });
  }

  public setMuted(muted: boolean): void {
    const nextMuted = Boolean(muted);
    this.updateSettings({ masterMuted: nextMuted });
    if (nextMuted) {
      this.stopBgm(false);
      if (this.ctx && this.ctx.state === "running" && typeof this.ctx.suspend === "function") {
        void this.ctx.suspend().catch(() => {});
      }
    }
  }

  public isMuted(): boolean {
    return (
      this.settings.masterMuted ||
      (!this.settings.sfxEnabled && !this.settings.bgmEnabled && !this.settings.voiceEnabled)
    );
  }

  public setLocale(locale: string): void {
    if (!locale || this.locale === locale) return;
    this.locale = locale;
    // Preload active locale voice pack quietly in background
    void this.preloadVoicesForLocale(locale);
  }

  public getLocale(): string {
    return this.locale;
  }

  public setListenerPosition(x: number, z: number): void {
    if (Number.isFinite(x)) this.listenerX = x;
    if (Number.isFinite(z)) this.listenerZ = z;
  }

  public registerSfx(entry: SfxCueConfig): void {
    this.sfxCatalog.set(entry.id, entry);
  }

  public registerBgm(entry: BgmTrackConfig): void {
    this.bgmCatalog.set(entry.id, entry);
  }

  public registerVoice(entry: VoiceCueConfig): void {
    this.voiceCatalog.set(entry.id, entry);
  }

  /**
   * Injects a pre-decoded AudioBuffer directly (useful for tests or procedural buffers).
   */
  public setBuffer(url: string, buffer: AudioBuffer): void {
    this.buffers.set(url, buffer);
    this.failedUrls.delete(url);
  }

  public hasBuffer(url: string): boolean {
    return this.buffers.has(url);
  }

  private fetchRawBytes(url: string): Promise<ArrayBuffer | null> {
    if (this.disposed) return Promise.resolve(null);
    const cached = this.rawBytes.get(url);
    if (cached) return Promise.resolve(cached);
    const inflight = this.pendingFetches.get(url);
    if (inflight) return inflight;
    if (!this.fetchImpl) return Promise.resolve(null);

    const promise = (async (): Promise<ArrayBuffer | null> => {
      try {
        const res = await this.fetchImpl!(url);
        if (!res.ok) {
          this.failedUrls.add(url);
          return null;
        }
        const arrayBuf = await res.arrayBuffer();
        if (this.disposed) return null;
        this.rawBytes.set(url, arrayBuf);
        this.failedUrls.delete(url);
        return arrayBuf;
      } catch {
        this.failedUrls.add(url);
        return null;
      } finally {
        this.pendingFetches.delete(url);
      }
    })();

    this.pendingFetches.set(url, promise);
    return promise;
  }

  private flushRawBytesToBuffers(): void {
    if (this.disposed || !this.ctx || this.ctx.state === "closed") return;
    for (const url of this.rawBytes.keys()) {
      if (!this.buffers.has(url) && !this.pendingLoads.has(url)) {
        void this.loadBuffer(url);
      }
    }
  }

  public loadBuffer(url: string, createContextIfMissing = true): Promise<AudioBuffer | null> {
    if (this.disposed) return Promise.resolve(null);
    const cached = this.buffers.get(url);
    if (cached) return Promise.resolve(cached);
    const inflight = this.pendingLoads.get(url);
    if (inflight) return inflight;

    // Pre-gesture prefetch mode: fetch raw bytes over HTTP without creating a suspended AudioContext!
    if (!createContextIfMissing && (!this.ctx || this.ctx.state === "closed")) {
      return this.fetchRawBytes(url).then(() => null);
    }

    const audio = this.ensureContext();
    if (!audio) return Promise.resolve(null);

    const promise = (async (): Promise<AudioBuffer | null> => {
      try {
        const arrayBuf = await this.fetchRawBytes(url);
        if (!arrayBuf || this.disposed || !this.ctx || this.ctx.state === "closed") return null;
        const decoded = await this.ctx.decodeAudioData(arrayBuf.slice(0));
        if (this.disposed) return null;
        this.buffers.set(url, decoded);
        this.rawBytes.delete(url);
        this.failedUrls.delete(url);
        if (this.desiredBgmId && !this.bgmSource) {
          const desired = this.bgmCatalog.get(this.desiredBgmId);
          if (desired && desired.url === url) {
            this.tryStartDesiredBgm();
          }
        }
        return decoded;
      } catch {
        this.failedUrls.add(url);
        return null;
      } finally {
        this.pendingLoads.delete(url);
      }
    })();

    this.pendingLoads.set(url, promise);
    return promise;
  }

  private async loadUrlsBounded(
    urls: readonly string[],
    concurrency = 6,
    createContextIfMissing = false,
  ): Promise<number> {
    const unique = [...new Set(urls.filter(Boolean))];
    let loaded = 0;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
      while (cursor < unique.length && !this.disposed) {
        const url = unique[cursor++]!;
        if (createContextIfMissing || (this.ctx && this.ctx.state !== "closed")) {
          const buf = await this.loadBuffer(url, createContextIfMissing);
          if (buf) loaded += 1;
        } else {
          const raw = await this.fetchRawBytes(url);
          if (raw) loaded += 1;
        }
      }
    });
    await Promise.all(workers);
    return loaded;
  }

  public async preloadCore(options?: {
    readonly includeBgm?: boolean;
    readonly includeVoices?: boolean;
    readonly locale?: string;
    readonly sfxIds?: readonly string[];
  }): Promise<number> {
    if (this.disposed) return 0;
    const urls: string[] = [];
    if (options?.sfxIds) {
      for (const id of options.sfxIds) {
        const entry = this.sfxCatalog.get(id);
        if (entry) urls.push(entry.url);
      }
    } else {
      for (const entry of this.sfxCatalog.values()) {
        urls.push(entry.url);
      }
    }
    if (options?.includeBgm ?? true) {
      for (const track of this.bgmCatalog.values()) {
        urls.push(track.url);
      }
    }
    if (options?.includeVoices ?? true) {
      const targetLocale = options?.locale ?? this.locale;
      for (const voice of this.voiceCatalog.values()) {
        const u = this.resolveVoiceUrl(voice, targetLocale);
        if (u) urls.push(u);
      }
    }
    const count = await this.loadUrlsBounded(urls, 6);
    if (this.desiredBgmId && !this.bgmSource) {
      this.tryStartDesiredBgm();
    }
    return count;
  }

  public async preloadVoicesForLocale(locale: string): Promise<number> {
    const urls: string[] = [];
    for (const voice of this.voiceCatalog.values()) {
      const u = this.resolveVoiceUrl(voice, locale);
      if (u) urls.push(u);
    }
    return this.loadUrlsBounded(urls, 4);
  }

  public getAllCatalogUrls(): string[] {
    const urls: string[] = [];
    for (const s of this.sfxCatalog.values()) urls.push(s.url);
    for (const b of this.bgmCatalog.values()) urls.push(b.url);
    for (const v of this.voiceCatalog.values()) {
      for (const u of Object.values(v.urlByLocale)) urls.push(u);
    }
    return [...new Set(urls)];
  }

  private resolveVoiceUrl(config: VoiceCueConfig, locale: string): string | null {
    if (config.urlByLocale[locale]) return config.urlByLocale[locale]!;
    const short = locale.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
    if (config.urlByLocale[short]) return config.urlByLocale[short]!;
    const first = Object.values(config.urlByLocale)[0];
    return first ?? null;
  }

  // ---------------------------------------------------------------------------
  // Spatial SFX Playback
  // ---------------------------------------------------------------------------

  public playSfx(cueId: string, opts: PlaySfxOptions = {}): boolean {
    if (this.disposed || this.settings.masterMuted || !this.settings.sfxEnabled) {
      return false;
    }

    const entry = this.sfxCatalog.get(cueId);
    const now = this.nowMs();
    const cooldownMs = opts.cooldownMs ?? entry?.cooldownMs ?? 55;
    if (cooldownMs > 0) {
      const prev = this.lastPlayedAt.get(cueId) ?? -Infinity;
      if (now - prev < cooldownMs) return false;
    }

    // Spatial distance attenuation & pan
    let distanceGain = 1;
    let pan = opts.pan ?? 0;
    if (!opts.isGlobal && opts.worldX !== undefined && opts.worldZ !== undefined) {
      const dx = opts.worldX - this.listenerX;
      const dz = opts.worldZ - this.listenerZ;
      const dist = Math.hypot(dx, dz);
      const maxDist = opts.maxDistance ?? this.defaultMaxDistance;
      distanceGain = smoothstep01(1 - dist / maxDist);
      if (distanceGain <= 0.04) return false;
      if (opts.pan === undefined) {
        pan = clamp(dx / 24, -0.75, 0.75);
      }
    } else {
      pan = clamp(pan, -0.75, 0.75);
    }

    const audio = this.ensureContext();
    if (!audio) {
      return this.triggerFallback(cueId, opts);
    }
    if (audio.state === "suspended") {
      void audio.resume().catch(() => {});
    }
    if (audio.state !== "running") {
      return false;
    }

    // Concurrency cap
    const maxPerCue = entry?.maxConcurrent ?? 3;
    const cueActive = this.activeByCue.get(cueId) ?? 0;
    if (cueActive >= maxPerCue) return false;
    const effectiveGlobalCap = opts.isGlobal ? this.maxConcurrentSfx + 2 : this.maxConcurrentSfx;
    if (this.activeSfxCount >= effectiveGlobalCap) return false;

    // Missing buffer -> kick off async load + graceful synth fallback!
    const buffer = entry ? this.buffers.get(entry.url) : undefined;
    if (!buffer) {
      if (entry && !this.failedUrls.has(entry.url)) {
        void this.loadBuffer(entry.url);
      }
      this.lastPlayedAt.set(cueId, now);
      return this.triggerFallback(cueId, { ...opts, pan, volume: (opts.volume ?? 1) * distanceGain });
    }

    if (!this.sfxBus) return false;

    try {
      const src = audio.createBufferSource();
      src.buffer = buffer;

      const jitter = opts.pitchJitter ?? entry?.pitchJitter ?? 0.06;
      const basePitch = opts.pitch ?? 1;
      const rate = jitter > 0 ? basePitch * (1 + (this.random() * 2 - 1) * jitter) : basePitch;
      src.playbackRate.value = clamp(rate, 0.5, 2.0);

      const gainNode = audio.createGain();
      const baseVol = entry?.volume ?? 1;
      const finalGain = clamp(baseVol * (opts.volume ?? 1) * distanceGain, 0.01, 1.5);
      gainNode.gain.value = finalGain;

      let outNode: AudioNode = gainNode;
      if (typeof audio.createStereoPanner === "function" && Math.abs(pan) > 0.01) {
        const panner = audio.createStereoPanner();
        panner.pan.value = pan;
        gainNode.connect(panner);
        outNode = panner;
      }

      src.connect(gainNode);
      outNode.connect(this.sfxBus);

      const revSend = entry?.reverbSend ?? 0.14;
      if (this.reverbInput && revSend > 0) {
        const sendGain = audio.createGain();
        sendGain.gain.value = clamp(revSend * finalGain, 0, 0.5);
        outNode.connect(sendGain);
        sendGain.connect(this.reverbInput);
      }

      this.lastPlayedAt.set(cueId, now);
      this.activeSfxCount += 1;
      this.activeByCue.set(cueId, cueActive + 1);
      this.activeSfxSources.add(src);
      this.cueCount += 1;

      const duckSec = opts.duckBgmSec ?? entry?.duckBgmSec ?? 0;
      if (duckSec > 0) {
        this.duckBgmFor(duckSec);
      }

      src.onended = () => {
        this.activeSfxSources.delete(src);
        this.activeSfxCount = Math.max(0, this.activeSfxCount - 1);
        const cur = this.activeByCue.get(cueId) ?? 1;
        if (cur <= 1) this.activeByCue.delete(cueId);
        else this.activeByCue.set(cueId, cur - 1);
        try {
          src.disconnect();
          gainNode.disconnect();
        } catch {
          // Ignore disconnect cleanup error
        }
      };

      src.start(audio.currentTime);
      return true;
    } catch {
      return this.triggerFallback(cueId, opts);
    }
  }

  private triggerFallback(cueId: string, opts: PlaySfxOptions): boolean {
    if (!this.onFallbackSfx) return false;
    const ok = this.onFallbackSfx(cueId, opts);
    if (ok) this.cueCount += 1;
    return ok;
  }

  // ---------------------------------------------------------------------------
  // Seamless Looping BGM & Automatic Ducking
  // ---------------------------------------------------------------------------

  public startBgm(trackId: string): void {
    if (this.disposed) return;
    const track = this.bgmCatalog.get(trackId);
    if (!track) return;
    this.desiredBgmId = trackId;

    if (this.playingBgmId === trackId && this.bgmSource) {
      return;
    }

    const buf = this.buffers.get(track.url);
    if (!buf) {
      void this.loadBuffer(track.url, false).then((loaded) => {
        if (loaded && this.desiredBgmId === trackId && !this.disposed) {
          this.tryStartDesiredBgm();
        }
      });
      return;
    }

    this.tryStartDesiredBgm();
  }

  private tryStartDesiredBgm(): void {
    if (this.disposed || !this.desiredBgmId) return;
    if (!this.settings.bgmEnabled || this.settings.masterMuted) return;
    if (this.playingBgmId === this.desiredBgmId && this.bgmSource) return;

    const track = this.bgmCatalog.get(this.desiredBgmId);
    if (!track) return;
    const buf = this.buffers.get(track.url);
    if (!buf) {
      if (!this.failedUrls.has(track.url)) {
        void this.loadBuffer(track.url, false).then((loaded) => {
          if (loaded && !this.disposed) this.tryStartDesiredBgm();
        });
      }
      return;
    }

    const audio = this.ensureContext();
    if (!audio || audio.state !== "running" || !this.bgmBus) return;

    this.stopBgm(false);

    try {
      const src = audio.createBufferSource();
      src.buffer = buf;
      src.loop = track.loop ?? true;

      const trackGain = audio.createGain();
      const targetVol = clamp(track.volume ?? 1, 0, 1.5);
      const fadeIn = Math.max(0.05, track.fadeInSec ?? 1.2);
      const now = audio.currentTime;
      trackGain.gain.setValueAtTime(0.0001, now);
      trackGain.gain.linearRampToValueAtTime(targetVol, now + fadeIn);

      src.connect(trackGain);
      trackGain.connect(this.bgmBus);

      src.onended = () => {
        if (this.bgmSource === src) {
          this.bgmSource = null;
          this.bgmTrackGain = null;
          this.playingBgmId = null;
        }
      };

      src.start(now);
      this.bgmSource = src;
      this.bgmTrackGain = trackGain;
      this.playingBgmId = track.id;
    } catch {
      this.bgmSource = null;
      this.bgmTrackGain = null;
      this.playingBgmId = null;
    }
  }

  public stopBgm(clearDesired = true): void {
    if (clearDesired) {
      this.desiredBgmId = null;
    }
    const src = this.bgmSource;
    const gain = this.bgmTrackGain;
    this.bgmSource = null;
    this.bgmTrackGain = null;
    this.playingBgmId = null;
    if (!src) return;
    try {
      if (gain && this.ctx && this.ctx.state === "running") {
        const now = this.ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(Math.max(0.0001, gain.gain.value), now);
        gain.gain.linearRampToValueAtTime(0.0001, now + 0.25);
        src.stop(now + 0.28);
      } else {
        src.stop();
      }
    } catch {
      // Ignore already-stopped source
    }
  }

  public duckBgmFor(durationSec: number): void {
    const durMs = Math.max(200, Math.ceil(durationSec * 1000));
    const until = this.nowMs() + durMs;
    if (until > this.bgmDuckUntilMs) {
      this.bgmDuckUntilMs = until;
    }
    this.applyBgmDuckState(true);
    if (this.bgmDuckTimer !== null) {
      clearTimeout(this.bgmDuckTimer);
    }
    this.bgmDuckTimer = setTimeout(() => {
      this.bgmDuckTimer = null;
      if (!this.voiceBusy && this.nowMs() >= this.bgmDuckUntilMs - 15) {
        this.applyBgmDuckState(false);
      }
    }, durMs + 20);
  }

  private applyBgmDuckState(ducked: boolean): void {
    this.isBgmDucked = ducked;
    const audio = this.ctx;
    const node = this.bgmDuckGain;
    if (!audio || !node || audio.state === "closed") return;
    const now = audio.currentTime;
    try {
      node.gain.cancelScheduledValues(now);
      node.gain.setValueAtTime(node.gain.value, now);
      if (ducked) {
        node.gain.linearRampToValueAtTime(this.duckLevel, now + this.duckAttackSec);
      } else {
        node.gain.linearRampToValueAtTime(1.0, now + this.duckReleaseSec);
      }
    } catch {
      node.gain.value = ducked ? this.duckLevel : 1.0;
    }
  }

  public isBgmDuckedNow(): boolean {
    return this.isBgmDucked;
  }

  // ---------------------------------------------------------------------------
  // Single-Channel Priority Voice Announcer Queue
  // ---------------------------------------------------------------------------

  public enqueueVoice(voiceId: string, opts: EnqueueVoiceOptions = {}): boolean {
    if (this.disposed || this.settings.masterMuted || !this.settings.voiceEnabled) {
      return false;
    }
    const config = this.voiceCatalog.get(voiceId);
    if (!config) return false;

    const now = this.nowMs();
    const clearQueue = opts.clearQueue ?? config.clearQueue ?? false;
    if (!clearQueue) {
      const last = this.lastVoiceEnqueued.get(voiceId) ?? -Infinity;
      if (now - last < 1200) return false;
    }
    this.lastVoiceEnqueued.set(voiceId, now);

    const priority = opts.priority ?? config.priority ?? 50;
    const expiresMs = opts.expiresMs ?? config.expiresMs ?? 4000;
    const locale = opts.locale ?? this.locale;
    const volume = opts.volume ?? config.volume ?? 1;
    const delayMs = Math.max(0, Number.isFinite(opts.delayMs) ? (opts.delayMs ?? 0) : 0);

    const item: QueuedVoiceItem = {
      id: voiceId,
      locale,
      priority,
      expiresMs,
      volume,
      enqueuedAt: now,
      readyAt: now + delayMs,
      countInTelemetry: opts.countInTelemetry ?? true,
    };

    if (clearQueue) {
      this.voiceQueue.length = 0;
      this.stopCurrentVoice(false);
      this.voiceQueue.push(item);
    } else {
      this.insertVoiceByPriority(item);

      // If a lower-priority voice is only scheduled in the future (has not begun emitting audio yet),
      // preempt it cleanly with zero overlap and keep it queued behind the higher-priority callout.
      if (
        this.voiceBusy &&
        this.activeVoiceSource &&
        this.activeVoiceItem &&
        this.ctx &&
        this.ctx.currentTime < this.activeVoiceStartAudioTime - 0.002 &&
        priority > this.activeVoiceItem.priority
      ) {
        const displaced = this.activeVoiceItem;
        this.stopCurrentVoice(false);
        if (now - displaced.enqueuedAt <= displaced.expiresMs) {
          this.insertVoiceByPriority(displaced);
        }
      }
    }

    this.pumpVoiceQueue();
    return true;
  }

  private insertVoiceByPriority(item: QueuedVoiceItem): void {
    // Insert ordered by descending priority (FIFO within same priority)
    let insertIdx = this.voiceQueue.length;
    for (let i = 0; i < this.voiceQueue.length; i++) {
      if (item.priority > this.voiceQueue[i]!.priority) {
        insertIdx = i;
        break;
      }
    }
    this.voiceQueue.splice(insertIdx, 0, item);
    // Cap queue length to avoid unbounded buildup in frantic brawls
    if (this.voiceQueue.length > 6) {
      this.voiceQueue.length = 6;
    }
  }

  public getPendingVoiceIds(): string[] {
    return this.voiceQueue.map((item) => item.id);
  }

  public getActiveVoiceId(): string | null {
    return this.activeVoiceId;
  }

  public clearVoiceQueue(): void {
    this.voiceQueue.length = 0;
    this.stopCurrentVoice(true);
  }

  private stopCurrentVoice(restoreDuck = true): void {
    this.voiceGeneration += 1;
    const src = this.activeVoiceSource;
    this.activeVoiceSource = null;
    this.activeVoiceId = null;
    this.activeVoiceItem = null;
    this.activeVoiceStartAudioTime = 0;
    this.voiceBusy = false;
    if (src) {
      try {
        src.onended = null;
        src.stop();
        src.disconnect();
      } catch {
        // Ignore already-stopped source
      }
    }
    if (restoreDuck && this.nowMs() >= this.bgmDuckUntilMs) {
      this.applyBgmDuckState(false);
    }
  }

  private pumpVoiceQueue(): void {
    if (this.disposed || this.voiceBusy) return;
    if (this.settings.masterMuted || !this.settings.voiceEnabled) {
      this.voiceQueue.length = 0;
      return;
    }

    const now = this.nowMs();
    // Drop expired announcements (>4s stale)
    while (this.voiceQueue.length > 0) {
      const head = this.voiceQueue[0]!;
      if (now - head.enqueuedAt > head.expiresMs) {
        this.voiceQueue.shift();
      } else {
        break;
      }
    }

    const next = this.voiceQueue.shift();
    if (!next) {
      if (this.nowMs() >= this.bgmDuckUntilMs) {
        this.applyBgmDuckState(false);
      }
      return;
    }

    const config = this.voiceCatalog.get(next.id);
    if (!config) {
      this.pumpVoiceQueue();
      return;
    }

    const url = this.resolveVoiceUrl(config, next.locale);
    if (!url) {
      this.pumpVoiceQueue();
      return;
    }

    const audio = this.ctx;
    if (!audio || audio.state !== "running" || !this.voiceBus) {
      // Put back at head if still fresh and waiting for user gesture unlock
      if (this.nowMs() - next.enqueuedAt <= next.expiresMs) {
        this.voiceQueue.unshift(next);
      }
      return;
    }

    const cached = this.buffers.get(url);
    if (!cached) {
      if (this.failedUrls.has(url)) {
        this.pumpVoiceQueue();
        return;
      }
      const loadGen = this.voiceGeneration;
      this.voiceBusy = true;
      this.activeVoiceId = next.id;
      this.activeVoiceItem = next;
      void this.loadBuffer(url).then((loaded) => {
        if (this.disposed || this.voiceGeneration !== loadGen) return;
        this.voiceBusy = false;
        this.activeVoiceId = null;
        this.activeVoiceItem = null;
        if (loaded && this.nowMs() - next.enqueuedAt <= next.expiresMs) {
          this.voiceQueue.unshift(next);
        }
        this.pumpVoiceQueue();
      });
      return;
    }

    try {
      const src = audio.createBufferSource();
      src.buffer = cached;

      const gainNode = audio.createGain();
      gainNode.gain.value = clamp(next.volume, 0.05, 1.5);

      src.connect(gainNode);
      gainNode.connect(this.voiceBus);

      const remainingDelaySec = Math.max(0, (next.readyAt - this.nowMs()) / 1000);
      const startTime = audio.currentTime + remainingDelaySec;

      this.voiceBusy = true;
      this.activeVoiceSource = src;
      this.activeVoiceId = next.id;
      this.activeVoiceItem = next;
      this.activeVoiceStartAudioTime = startTime;
      if (next.countInTelemetry) {
        this.cueCount += 1;
      }

      // Duck BGM smoothly while announcer speaks
      this.applyBgmDuckState(true);

      src.onended = () => {
        if (this.activeVoiceSource === src) {
          this.activeVoiceSource = null;
          this.activeVoiceId = null;
          this.activeVoiceItem = null;
          this.activeVoiceStartAudioTime = 0;
          this.voiceBusy = false;
        }
        try {
          src.disconnect();
          gainNode.disconnect();
        } catch {
          // Ignore cleanup errors
        }
        this.pumpVoiceQueue();
      };

      src.start(startTime);
    } catch {
      this.voiceBusy = false;
      this.activeVoiceSource = null;
      this.activeVoiceId = null;
      this.activeVoiceItem = null;
      this.activeVoiceStartAudioTime = 0;
      this.pumpVoiceQueue();
    }
  }

  // ---------------------------------------------------------------------------
  // Telemetry & Lifecycle
  // ---------------------------------------------------------------------------

  public getTelemetry(): GameAudioMixerTelemetry {
    const state: AudioContextState | "unavailable" = this.ctx ? this.ctx.state : "unavailable";
    const unlocked = !this.disposed && state === "running";
    const muted = this.isMuted();
    let outputPeak = 0;

    if (unlocked && !muted && this.analyser) {
      try {
        this.analyser.getFloatTimeDomainData(this.analyserData);
        for (let i = 0; i < this.analyserData.length; i++) {
          const v = Math.abs(this.analyserData[i]!);
          if (Number.isFinite(v) && v > outputPeak) outputPeak = v;
        }
      } catch {
        outputPeak = 0;
      }
    }

    if (unlocked && !muted) {
      this.peakDelta = Math.max(this.peakDelta, Math.abs(outputPeak - this.previousPeak));
      this.previousPeak = outputPeak;
    } else {
      this.previousPeak = 0;
    }

    return {
      audioMuted: muted,
      audioUnlocked: unlocked,
      audioContextState: state,
      audioCueCount: this.cueCount,
      audioPeakDelta: Number(this.peakDelta.toFixed(6)),
      audioOutputPeak: Number(outputPeak.toFixed(6)),
      loadedBufferCount: this.buffers.size,
      activeSfxCount: this.activeSfxCount,
      bgmPlaying: Boolean(this.bgmSource),
      voicePlaying: this.voiceBusy,
    };
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.invalidateRecordingTap();
    this.detachGestureListeners();
    if (this.bgmDuckTimer !== null) {
      clearTimeout(this.bgmDuckTimer);
      this.bgmDuckTimer = null;
    }
    this.stopBgm(true);
    this.clearVoiceQueue();
    for (const src of this.activeSfxSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {
        // Ignore
      }
    }
    this.activeSfxSources.clear();
    this.activeSfxCount = 0;
    this.activeByCue.clear();
    this.settingsListeners.clear();

    if (this.ctx && this.ctx.state !== "closed") {
      void this.ctx.close().catch(() => {});
    }
    this.ctx = null;
    this.sfxBus = null;
    this.bgmBus = null;
    this.bgmDuckGain = null;
    this.voiceBus = null;
    this.reverbInput = null;
    this.compressor = null;
    this.masterGain = null;
    this.analyser = null;
  }
}

export function createGameAudioMixer(options?: GameAudioMixerOptions): GameAudioMixer {
  return new GameAudioMixer(options);
}
