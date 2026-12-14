import { describe, expect, it, vi } from "vitest";
import { createRunespireAudioSynth } from "../templates/runespire-vale/src/audio/synth.ts";
import {
  createGameAudioMixer,
  type AudioStorageLike,
  type SfxCueConfig,
  type VoiceCueConfig,
} from "../templates/runespire-vale/src/audio/game-audio-mixer.ts";
import {
  createRunespireSoundDirector,
  resolveBasicAttackSfx,
  resolveHeroSkillSfx,
  resolveHitSfx,
  resolveItemOrUtilitySfx,
  RUNESPIRE_BGM_CATALOG,
  RUNESPIRE_SFX_CATALOG,
  RUNESPIRE_VOICE_CATALOG,
} from "../templates/runespire-vale/src/audio/sound-director.ts";

interface FakeAudioParam {
  value: number;
  readonly events: Array<{ op: string; value: number; time: number }>;
  setValueAtTime(value: number, time: number): void;
  linearRampToValueAtTime(value: number, time: number): void;
  exponentialRampToValueAtTime(value: number, time: number): void;
  setTargetAtTime(value: number, time: number, tc: number): void;
  cancelScheduledValues(time: number): void;
}

function makeParam(initial = 1): FakeAudioParam {
  const param: FakeAudioParam = {
    value: initial,
    events: [],
    setValueAtTime(v, t) {
      param.value = v;
      param.events.push({ op: "set", value: v, time: t });
    },
    linearRampToValueAtTime(v, t) {
      param.value = v;
      param.events.push({ op: "linearRamp", value: v, time: t });
    },
    exponentialRampToValueAtTime(v, t) {
      param.value = v;
      param.events.push({ op: "expRamp", value: v, time: t });
    },
    setTargetAtTime(v, t) {
      param.value = v;
      param.events.push({ op: "target", value: v, time: t });
    },
    cancelScheduledValues(t) {
      param.events.push({ op: "cancel", value: param.value, time: t });
    },
  };
  return param;
}

interface FakeSourceNode {
  buffer: AudioBuffer | null;
  loop: boolean;
  playbackRate: FakeAudioParam;
  startedAt: number | null;
  stopped: boolean;
  onended: (() => void) | null;
  connect: () => void;
  disconnect: () => void;
  start: (t?: number) => void;
  stop: (t?: number) => void;
  finish: () => void;
}

function createFakeAudioContext(initialState: AudioContextState = "running") {
  let state: AudioContextState = initialState;
  let currentTime = 1.0;
  const createdSources: FakeSourceNode[] = [];
  const createdGains: Array<{ gain: FakeAudioParam }> = [];
  const createdPanners: Array<{ pan: FakeAudioParam }> = [];

  const ctx = {
    get state() {
      return state;
    },
    get currentTime() {
      return currentTime;
    },
    sampleRate: 44100,
    destination: { connect() {}, disconnect() {} },
    advanceTime(sec: number) {
      currentTime += sec;
    },
    resume: vi.fn(async () => {
      state = "running";
    }),
    close: vi.fn(async () => {
      state = "closed";
    }),
    createGain() {
      const node = { gain: makeParam(1), connect() {}, disconnect() {} };
      createdGains.push(node);
      return node;
    },
    createDynamicsCompressor() {
      return {
        threshold: makeParam(-14),
        knee: makeParam(18),
        ratio: makeParam(6),
        attack: makeParam(0.004),
        release: makeParam(0.18),
        connect() {},
        disconnect() {},
      };
    },
    createAnalyser() {
      return {
        fftSize: 256,
        smoothingTimeConstant: 0.35,
        connect() {},
        disconnect() {},
        getFloatTimeDomainData(arr: Float32Array) {
          arr.fill(0);
          arr[0] = 0.25;
        },
      };
    },
    createStereoPanner() {
      const panner = { pan: makeParam(0), connect() {}, disconnect() {} };
      createdPanners.push(panner);
      return panner;
    },
    createBiquadFilter() {
      return { type: "lowpass", frequency: makeParam(2400), Q: makeParam(1), connect() {}, disconnect() {} };
    },
    createBuffer(channels: number, length: number, sampleRate: number) {
      const data = Array.from({ length: channels }, () => new Float32Array(length));
      return {
        numberOfChannels: channels,
        length,
        sampleRate,
        duration: length / sampleRate,
        getChannelData(ch: number) {
          return data[ch]!;
        },
      };
    },
    createBufferSource(): FakeSourceNode {
      const src: FakeSourceNode = {
        buffer: null,
        loop: false,
        playbackRate: makeParam(1),
        startedAt: null,
        stopped: false,
        onended: null,
        connect() {},
        disconnect() {},
        start(t = currentTime) {
          src.startedAt = t;
        },
        stop() {
          src.stopped = true;
        },
        finish() {
          src.onended?.();
        },
      };
      createdSources.push(src);
      return src;
    },
    decodeAudioData: vi.fn(async () => ({ duration: 1.5, length: 66150, sampleRate: 44100, numberOfChannels: 1 } as unknown as AudioBuffer)),
  };

  return {
    ctx: ctx as unknown as AudioContext & { advanceTime(sec: number): void },
    createdSources,
    createdGains,
    createdPanners,
  };
}

function makeFakeBuffer(tag: string, duration = 1.2): AudioBuffer {
  return { duration, length: Math.round(duration * 44100), sampleRate: 44100, numberOfChannels: 1, __tag: tag } as unknown as AudioBuffer;
}

function makeMemoryStorage(): AudioStorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
  };
}

describe("GameAudioMixer", () => {
  it("operates cleanly with zero exceptions when AudioContext is unavailable", () => {
    const mixer = createGameAudioMixer({
      sfxCatalog: RUNESPIRE_SFX_CATALOG,
      bgmCatalog: RUNESPIRE_BGM_CATALOG,
      voiceCatalog: RUNESPIRE_VOICE_CATALOG,
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => null,
    });

    expect(() => mixer.unlock()).not.toThrow();
    expect(mixer.playSfx("melee-slash")).toBe(false);
    expect(mixer.enqueueVoice("welcome")).toBe(true);
    expect(() => mixer.startBgm("arena-loop")).not.toThrow();
    expect(mixer.getTelemetry().audioContextState).toBe("unavailable");
    expect(mixer.getTelemetry().audioUnlocked).toBe(false);
    expect(() => mixer.dispose()).not.toThrow();
  });

  it("enforces per-cue cooldown throttling and global concurrency cap", () => {
    let clockMs = 1000;
    const fake = createFakeAudioContext("running");
    const sfxCatalog: SfxCueConfig[] = [
      { id: "slash", url: "./slash.mp3", cooldownMs: 65, maxConcurrent: 4, pitchJitter: 0.08 },
      { id: "hit", url: "./hit.mp3", cooldownMs: 0, maxConcurrent: 10 },
    ];
    const mixer = createGameAudioMixer({
      sfxCatalog,
      maxConcurrentSfx: 3,
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => fake.ctx,
      nowMs: () => clockMs,
      random: () => 0.75,
    });
    mixer.setBuffer("./slash.mp3", makeFakeBuffer("slash"));
    mixer.setBuffer("./hit.mp3", makeFakeBuffer("hit"));

    // Cooldown throttle test
    expect(mixer.playSfx("slash")).toBe(true);
    expect(fake.createdSources[0]!.playbackRate.value).toBeCloseTo(1.04, 3);
    clockMs += 40;
    expect(mixer.playSfx("slash")).toBe(false);
    clockMs += 30;
    expect(mixer.playSfx("slash")).toBe(true);

    // Concurrency cap (maxConcurrentSfx = 3; already 2 active)
    expect(mixer.playSfx("hit")).toBe(true);
    expect(mixer.playSfx("hit")).toBe(false); // 4th non-global dropped

    // Once one finishes, playback resumes
    fake.createdSources[0]!.finish();
    expect(mixer.playSfx("hit")).toBe(true);
    mixer.dispose();
  });

  it("computes spatial stereo pan and distance attenuation accurately", () => {
    const fake = createFakeAudioContext("running");
    const mixer = createGameAudioMixer({
      sfxCatalog: [{ id: "boom", url: "./boom.mp3", cooldownMs: 0, maxConcurrent: 5 }],
      defaultMaxDistance: 36,
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => fake.ctx,
    });
    mixer.setBuffer("./boom.mp3", makeFakeBuffer("boom"));
    mixer.setListenerPosition(0, 0);

    // Beyond max distance -> culled
    expect(mixer.playSfx("boom", { worldX: 40, worldZ: 0 })).toBe(false);

    // Right of listener -> positive clamped pan
    expect(mixer.playSfx("boom", { worldX: 12, worldZ: 0 })).toBe(true);
    expect(fake.createdPanners[0]!.pan.value).toBeCloseTo(0.5, 2);

    // Far left -> clamped to -0.75
    expect(mixer.playSfx("boom", { worldX: -24, worldZ: 0 })).toBe(true);
    expect(fake.createdPanners[1]!.pan.value).toBeCloseTo(-0.75, 2);
    mixer.dispose();
  });

  it("enforces priority ordering, single-channel non-overlap, stale expiry (>4s), and clearQueue interrupt", () => {
    let clockMs = 5000;
    const fake = createFakeAudioContext("running");
    const voiceCatalog: VoiceCueConfig[] = [
      { id: "welcome", priority: 50, expiresMs: 4000, urlByLocale: { "zh-CN": "./zh/welcome.mp3", en: "./en/welcome.mp3" } },
      { id: "tower", priority: 60, expiresMs: 4000, urlByLocale: { "zh-CN": "./zh/tower.mp3", en: "./en/tower.mp3" } },
      { id: "penta", priority: 90, expiresMs: 4000, urlByLocale: { "zh-CN": "./zh/penta.mp3", en: "./en/penta.mp3" } },
      { id: "victory", priority: 100, clearQueue: true, expiresMs: 6000, urlByLocale: { "zh-CN": "./zh/victory.mp3", en: "./en/victory.mp3" } },
    ];
    const mixer = createGameAudioMixer({
      voiceCatalog,
      initialLocale: "zh-CN",
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => fake.ctx,
      nowMs: () => clockMs,
    });
    for (const v of voiceCatalog) {
      mixer.setBuffer(v.urlByLocale["zh-CN"]!, makeFakeBuffer(`zh:${v.id}`));
      mixer.setBuffer(v.urlByLocale.en!, makeFakeBuffer(`en:${v.id}`));
    }

    // Enqueue before unlock -> queues safely without creating AudioContext, then starts on unlock!
    expect(mixer.enqueueVoice("welcome")).toBe(true);
    expect(mixer.getActiveVoiceId()).toBeNull();
    mixer.unlock();
    expect(mixer.getActiveVoiceId()).toBe("welcome");

    // Enqueue lower-priority tower then higher-priority penta -> penta jumps ahead
    expect(mixer.enqueueVoice("tower")).toBe(true);
    expect(mixer.enqueueVoice("penta")).toBe(true);
    expect(mixer.getPendingVoiceIds()).toEqual(["penta", "tower"]);

    // Finish welcome -> penta plays next (single channel)
    fake.createdSources[0]!.finish();
    expect(mixer.getActiveVoiceId()).toBe("penta");
    expect(mixer.getPendingVoiceIds()).toEqual(["tower"]);

    // Advance clock past 4s expiry -> stale "tower" gets dropped when penta finishes!
    clockMs += 4500;
    fake.createdSources[1]!.finish();
    expect(mixer.getActiveVoiceId()).toBeNull();
    expect(mixer.getPendingVoiceIds()).toEqual([]);

    // Switch locale to English & verify Victory interrupts active voice and clears queue
    mixer.setLocale("en");
    clockMs += 1500;
    expect(mixer.enqueueVoice("tower")).toBe(true);
    expect(mixer.getActiveVoiceId()).toBe("tower");
    const activeTowerSrc = fake.createdSources[2]!;
    expect((activeTowerSrc.buffer as unknown as { __tag: string }).__tag).toBe("en:tower");

    expect(mixer.enqueueVoice("victory")).toBe(true);
    expect(activeTowerSrc.stopped).toBe(true);
    expect(mixer.getActiveVoiceId()).toBe("victory");
    expect((fake.createdSources[3]!.buffer as unknown as { __tag: string }).__tag).toBe("en:victory");
    mixer.dispose();
  });

  it("ducks BGM smoothly during announcer playback and restores afterwards", () => {
    const fake = createFakeAudioContext("running");
    const mixer = createGameAudioMixer({
      bgmCatalog: [{ id: "arena", url: "./arena.mp3", loop: true, volume: 0.8 }],
      voiceCatalog: [{ id: "fb", priority: 80, urlByLocale: { "zh-CN": "./zh/fb.mp3" } }],
      duckLevel: 0.35,
      duckAttackSec: 0.12,
      duckReleaseSec: 0.6,
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => fake.ctx,
    });
    mixer.setBuffer("./arena.mp3", makeFakeBuffer("arena", 40));
    mixer.setBuffer("./zh/fb.mp3", makeFakeBuffer("fb", 1.5));

    mixer.startBgm("arena");
    expect(mixer.getTelemetry().bgmPlaying).toBe(true);
    expect(mixer.isBgmDuckedNow()).toBe(false);

    // Gain order in ensureContext(): [0]=master, [1]=sfxBus, [2]=bgmBus, [3]=bgmDuckGain, [4]=voiceBus
    const bgmDuckGain = fake.createdGains[3]!;

    mixer.enqueueVoice("fb");
    expect(mixer.isBgmDuckedNow()).toBe(true);
    expect(bgmDuckGain.gain.events.some((e) => e.op === "linearRamp" && Math.abs(e.value - 0.35) < 0.001)).toBe(true);

    // When announcer finishes, duck releases smoothly back to 1.0 over 600ms
    const voiceSrc = fake.createdSources[1]!;
    fake.ctx.advanceTime(1.5);
    voiceSrc.finish();
    expect(mixer.isBgmDuckedNow()).toBe(false);
    expect(bgmDuckGain.gain.events.some((e) => e.op === "linearRamp" && Math.abs(e.value - 1.0) < 0.001)).toBe(true);
    mixer.dispose();
  });

  it("falls back gracefully to synth callback when buffer is not yet loaded and persists settings", () => {
    const fake = createFakeAudioContext("running");
    const storage = makeMemoryStorage();
    const fallbackSpy = vi.fn(() => true);

    const mixer = createGameAudioMixer({
      sfxCatalog: [{ id: "slash", url: "./slash.mp3", cooldownMs: 50 }],
      autoAttachUnlock: false,
      storageKey: "test_audio_key",
      storage,
      audioContextFactory: () => fake.ctx,
      onFallbackSfx: fallbackSpy,
    });

    // Buffer missing -> triggers graceful fallback without throwing
    expect(mixer.playSfx("slash", { volume: 0.9 })).toBe(true);
    expect(fallbackSpy).toHaveBeenCalledTimes(1);

    // Toggle individual buses and verify persistence
    mixer.setBusEnabled("bgm", false);
    mixer.setBusVolume("voice", 0.7);
    expect(mixer.isMuted()).toBe(false);

    const reloaded = createGameAudioMixer({
      autoAttachUnlock: false,
      storageKey: "test_audio_key",
      storage,
      audioContextFactory: () => fake.ctx,
    });
    expect(reloaded.getSettings().bgmEnabled).toBe(false);
    expect(reloaded.getSettings().voiceVolume).toBeCloseTo(0.7, 2);
    expect(reloaded.getSettings().sfxEnabled).toBe(true);

    reloaded.setBusEnabled("sfx", false);
    reloaded.setBusEnabled("voice", false);
    expect(reloaded.isMuted()).toBe(true);

    mixer.dispose();
    reloaded.dispose();
  });

  it("supports delayed voice scheduling (delayMs) and clean priority preemption without overlap", () => {
    let clockMs = 1000;
    const fake = createFakeAudioContext("running");
    const voiceCatalog: VoiceCueConfig[] = [
      { id: "tower", priority: 65, expiresMs: 4000, urlByLocale: { "zh-CN": "./zh/tower.mp3" } },
      { id: "first-blood", priority: 86, expiresMs: 4000, urlByLocale: { "zh-CN": "./zh/fb.mp3" } },
      { id: "penta", priority: 92, expiresMs: 4000, urlByLocale: { "zh-CN": "./zh/penta.mp3" } },
      { id: "victory", priority: 100, clearQueue: true, expiresMs: 6000, urlByLocale: { "zh-CN": "./zh/victory.mp3" } },
    ];
    const mixer = createGameAudioMixer({
      voiceCatalog,
      initialLocale: "zh-CN",
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => fake.ctx,
      nowMs: () => clockMs,
    });
    for (const v of voiceCatalog) {
      mixer.setBuffer(v.urlByLocale["zh-CN"]!, makeFakeBuffer(v.id));
    }
    mixer.unlock();

    // 1. Enqueue delayed voice (150ms): scheduled on WebAudio clock at currentTime + 0.15s
    expect(mixer.enqueueVoice("tower", { delayMs: 150 })).toBe(true);
    expect(mixer.getActiveVoiceId()).toBe("tower");
    const towerSrc = fake.createdSources[0]!;
    expect(towerSrc.startedAt).toBeCloseTo(1.15, 3);

    // 2. Higher-priority voice arrives 50ms later BEFORE tower starts sounding -> preempts cleanly with zero overlap
    clockMs += 50;
    fake.ctx.advanceTime(0.05);
    expect(mixer.enqueueVoice("first-blood", { delayMs: 150 })).toBe(true);
    expect(towerSrc.stopped).toBe(true);
    expect(mixer.getActiveVoiceId()).toBe("first-blood");
    expect(mixer.getPendingVoiceIds()).toEqual(["tower"]);
    const fbSrc = fake.createdSources[1]!;
    expect(fbSrc.startedAt).toBeCloseTo(1.2, 3);

    // 3. Once first-blood has begun sounding (t >= 1.2s), a non-clearQueue higher-priority voice waits without overlapping
    clockMs += 200;
    fake.ctx.advanceTime(0.2);
    expect(mixer.enqueueVoice("penta", { delayMs: 150 })).toBe(true);
    expect(fbSrc.stopped).toBe(false);
    expect(mixer.getActiveVoiceId()).toBe("first-blood");
    expect(mixer.getPendingVoiceIds()).toEqual(["penta", "tower"]);

    // 4. When first-blood finishes, penta starts immediately (its readyAt was already reached)
    clockMs += 1000;
    fake.ctx.advanceTime(1.0);
    fbSrc.finish();
    expect(mixer.getActiveVoiceId()).toBe("penta");
    const pentaSrc = fake.createdSources[2]!;
    expect(pentaSrc.startedAt).toBeCloseTo(fake.ctx.currentTime, 3);

    // 5. clearQueue voice cancels even a future-scheduled voice cleanly
    pentaSrc.finish();
    const resumedTowerSrc = fake.createdSources[3]!;
    expect(mixer.getActiveVoiceId()).toBe("tower");
    resumedTowerSrc.finish();

    clockMs += 2000;
    expect(mixer.enqueueVoice("first-blood", { delayMs: 150 })).toBe(true);
    const delayedFbSrc = fake.createdSources[4]!;
    expect(delayedFbSrc.startedAt).toBeCloseTo(fake.ctx.currentTime + 0.15, 3);
    expect(mixer.enqueueVoice("victory")).toBe(true);
    expect(delayedFbSrc.stopped).toBe(true);
    expect(mixer.getActiveVoiceId()).toBe("victory");
    expect(mixer.getPendingVoiceIds()).toEqual([]);

    mixer.dispose();
  });
});

describe("RunespireSoundDirector catalog & event routing", () => {
  it("uses a projectile impact for non-hero ranged hits unless blocked or heavy", () => {
    for (const sourceKind of ["ranged", "tower", "core", "turret"] as const) {
      const hit = { id: 1, kind: "hit", sourceKind, x: 0, z: 0, own: false, incoming: true, intensity: 1 } as const;
      expect(resolveHitSfx(hit)).toBe("arrow-hit");
      expect(resolveHitSfx({ ...hit, amount: 180 })).toBe("heavy-cleave");
      expect(resolveHitSfx({ ...hit, isCrit: true, absorbed: 1 })).toBe("shield-guard");
    }
  });

  it("announces a result once in either event order and accepts reused IDs after restart", () => {
    const director = createRunespireSoundDirector({ autoAttachUnlock: false, storage: null });
    const play = vi.spyOn(director.mixer, "playSfx").mockReturnValue(true);
    const voice = vi.spyOn(director.mixer, "enqueueVoice").mockReturnValue(true);
    vi.spyOn(director.mixer, "startBgm").mockImplementation(() => {});
    const event = { id: 7, x: 0, z: 0, own: false, incoming: false, intensity: 1 };
    director.onMatchEnd(true);
    director.playEvent({ ...event, kind: "victory" });
    director.onMatchStart();
    director.playEvent({ ...event, kind: "defeat" });
    director.onMatchEnd(false);
    expect(play.mock.calls.map(([id]) => id)).toEqual(["victory-fanfare", "defeat-dirge"]);
    expect(voice.mock.calls.map(([id]) => id)).toEqual(["victory", "welcome", "defeat"]);
    director.dispose();
  });

  it("starts silently and bounds the fallback oscillators for objectives and long hero casts", () => {
    const { ctx } = createFakeAudioContext();
    const oscillators: Array<{ type: string; start: number; stop: number }> = [];
    Object.assign(ctx, {
      createOscillator() {
        const record = { type: "", start: 0, stop: Infinity };
        oscillators.push(record);
        return {
          type: "sine", frequency: makeParam(), connect() {},
          start(t: number) { record.start = t; record.type = this.type; },
          stop(t: number) { record.stop = t; },
        };
      },
    });
    vi.stubGlobal("window", Object.assign(new EventTarget(), { AudioContext: function () { return ctx; } }));
    const synth = createRunespireAudioSynth({ autoAttachUnlock: false });
    try {
      synth.unlock();
      expect(oscillators).toHaveLength(0);
      for (const kind of ["level_up", "ult_cast", "boss_awaken", "boss_slain", "recall", "victory", "defeat"] as const) {
        expect(synth.playKind(kind)).toBe(true);
      }
      for (const heroIndex of [0, 5, 9, 11, 14]) {
        ctx.advanceTime(1);
        expect(synth.playEvent({
          id: heroIndex, heroIndex, kind: "ult_cast", slotIndex: 3, rawType: "cast",
          durationSec: 0.9, x: 0, z: 0, own: true, incoming: false, intensity: 1,
        })).toBe(true);
      }
      expect(oscillators.length).toBeGreaterThan(12);
      for (const osc of oscillators) {
        expect(["sine", "triangle"]).toContain(osc.type);
        expect(osc.stop - osc.start).toBeLessThanOrEqual(0.201);
      }
    } finally {
      vi.unstubAllGlobals();
      synth.dispose();
    }
  });

  it("registers all 24 Foley SFX, 1 looping BGM, and 13 bilingual announcer pairs (51 files)", () => {
    expect(RUNESPIRE_SFX_CATALOG).toHaveLength(24);
    expect(RUNESPIRE_BGM_CATALOG).toHaveLength(1);
    expect(RUNESPIRE_VOICE_CATALOG).toHaveLength(13);

    const director = createRunespireSoundDirector({
      locale: "zh-CN",
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => null,
    });
    expect(director.mixer.getAllCatalogUrls()).toHaveLength(51);
    director.dispose();
  });

  it("maps hero weapons, elemental skills, active items, and multi-kill streaks accurately", () => {
    expect(resolveHeroSkillSfx(0, 0)).toBe("frost-cast"); // Elara Q Frost Orb
    expect(resolveHeroSkillSfx(1, 3)).toBe("fire-impact"); // Theron R Volcanic Cataclysm
    expect(resolveHeroSkillSfx(4, 1)).toBe("heal-cast"); // Aldric W Lay on Hands
    expect(resolveHeroSkillSfx(9, 0)).toBe("lightning-strike"); // Stormlord Q Chain Lightning
    expect(resolveItemOrUtilitySfx("blink")).toBe("flash-blink");
    expect(resolveItemOrUtilitySfx("guard")).toBe("shield-guard");
    expect(resolveItemOrUtilitySfx("heal")).toBe("heal-cast");

    expect(
      resolveBasicAttackSfx({
        id: 1,
        kind: "attack_ranged",
        x: 0,
        z: 0,
        own: false,
        incoming: false,
        intensity: 0.8,
        sourceKind: "tower",
      }),
    ).toBe("tower-fire");
    expect(
      resolveBasicAttackSfx({
        id: 2,
        kind: "attack_ranged",
        x: 0,
        z: 0,
        own: true,
        incoming: false,
        intensity: 1,
        heroIndex: 2, // Lyra longbow
      }),
    ).toBe("bow-release");
    expect(
      resolveHitSfx({
        id: 3,
        kind: "hit",
        x: 0,
        z: 0,
        own: true,
        incoming: false,
        intensity: 1,
        absorbed: 120,
      }),
    ).toBe("shield-guard");

    const fake = createFakeAudioContext("running");
    const director = createRunespireSoundDirector({
      locale: "zh-CN",
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => fake.ctx,
    });
    for (const url of director.mixer.getAllCatalogUrls()) {
      director.mixer.setBuffer(url, makeFakeBuffer(url));
    }

    director.onMatchStart();
    expect(director.mixer.getActiveVoiceId()).toBe("welcome");
    expect(director.mixer.getTelemetry().bgmPlaying).toBe(true);

    // Trigger First Blood, then Double Kill, then Enemy Tower Down
    director.playEvent({
      id: 101,
      kind: "kill",
      x: 0,
      z: 0,
      own: true,
      incoming: false,
      intensity: 1,
      heroIndex: 0,
      killerTeam: "azure",
    });
    director.playEvent({
      id: 102,
      kind: "kill",
      x: 2,
      z: 2,
      own: true,
      incoming: false,
      intensity: 1,
      heroIndex: 0,
      killerTeam: "azure",
    });
    director.playEvent({
      id: 103,
      kind: "tower_fall",
      x: 5,
      z: 5,
      own: true,
      incoming: false,
      intensity: 1.1,
      victimTeam: "vermilion",
    });

    expect(director.mixer.getPendingVoiceIds()).toEqual(["first-blood", "double-kill", "enemy-tower-down"]);

    // Victory interrupts immediately and clears queue
    director.onMatchEnd(true);
    expect(director.mixer.getActiveVoiceId()).toBe("victory");
    expect(director.mixer.getPendingVoiceIds()).toEqual([]);

    director.dispose();
  });

  it("staggers hero kill and dragon slain announcer callouts by 150ms after kill-stinger", () => {
    const fake = createFakeAudioContext("running");
    const director = createRunespireSoundDirector({
      locale: "zh-CN",
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => fake.ctx,
    });
    for (const url of director.mixer.getAllCatalogUrls()) {
      director.mixer.setBuffer(url, makeFakeBuffer(url));
    }
    director.unlock();

    // Hero kill: kill-stinger at t=currentTime, first-blood announcer at currentTime + 0.15s
    director.playEvent({
      id: 201,
      kind: "kill",
      x: 0,
      z: 0,
      own: true,
      incoming: false,
      intensity: 1,
      heroIndex: 0,
      killerTeam: "azure",
    });
    const killSfxSrc = fake.createdSources[0]!;
    const fbVoiceSrc = fake.createdSources[1]!;
    expect(killSfxSrc.startedAt).toBeCloseTo(1.0, 3);
    expect(fbVoiceSrc.startedAt).toBeCloseTo(1.15, 2);
    expect(director.mixer.getActiveVoiceId()).toBe("first-blood");
    director.dispose();

    // Separate director for boss_slain so kill-stinger's real-time 260ms cooldown does not suppress it
    const fakeBoss = createFakeAudioContext("running");
    const bossDirector = createRunespireSoundDirector({
      locale: "zh-CN",
      autoAttachUnlock: false,
      storage: null,
      audioContextFactory: () => fakeBoss.ctx,
    });
    for (const url of bossDirector.mixer.getAllCatalogUrls()) {
      bossDirector.mixer.setBuffer(url, makeFakeBuffer(url));
    }
    bossDirector.unlock();

    bossDirector.playEvent({
      id: 202,
      kind: "boss_slain",
      x: 0,
      z: 0,
      own: true,
      incoming: false,
      intensity: 1.1,
    });
    // boss_slain plays dragon-roar + kill-stinger at t=1.0s, and dragon-slain voice at t=1.15s
    const dragonSfxSrc = fakeBoss.createdSources[0]!;
    const dragonKillStingerSrc = fakeBoss.createdSources[1]!;
    const dragonVoiceSrc = fakeBoss.createdSources[2]!;
    expect(dragonSfxSrc.startedAt).toBeCloseTo(1.0, 3);
    expect(dragonKillStingerSrc.startedAt).toBeCloseTo(1.0, 3);
    expect(dragonVoiceSrc.startedAt).toBeCloseTo(1.15, 2);
    expect(bossDirector.mixer.getActiveVoiceId()).toBe("dragon-slain");

    bossDirector.dispose();
  });
});
