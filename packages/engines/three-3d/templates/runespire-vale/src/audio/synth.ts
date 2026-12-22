/**
 * Runespire Vale (圣符峡谷) — Zero-File Dark Western Epic WebAudio Synthesizer
 *
 * Pure procedural WebAudio synthesis:
 * - Short plucked notes & drum accents (boss awaken, level up, kills, victory/defeat)
 * - Heavy forged-steel clashes & armor impacts
 * - Elemental spells: volcanic bursts, shattering frost chimes, crackling thunder, seraphic harp
 * - Antique bronze UI clicks, coin clinks, stone spire collapses
 * - Safe user-gesture autoplay unlock, spatial attenuation, voice cap, and real AnalyserNode
 *   6-field telemetry compatible with `audio_responsiveness`.
 */

import type { AudioEvent, AudioEventKind } from "../types.ts";

export interface RunespireAudioTelemetry {
  readonly audioMuted: boolean;
  readonly audioUnlocked: boolean;
  readonly audioContextState: AudioContextState | "unavailable";
  readonly audioCueCount: number;
  readonly audioPeakDelta: number;
  readonly audioOutputPeak: number;
}

export interface RunespireAudioSynth {
  unlock(): void;
  getContext?(): AudioContext | null;
  suspend?(): Promise<void>;
  setMuted(muted: boolean): void;
  isMuted(): boolean;
  setMasterVolume(volume: number): void;
  setListenerPosition(x: number, z: number): void;
  playEvent(ev: AudioEvent): boolean;
  playKind(kind: AudioEventKind, intensity?: number, pan?: number): boolean;
  consumeEvents(events: readonly AudioEvent[]): void;
  getAudioTelemetry(): RunespireAudioTelemetry;
  dispose(): void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function createNoiseBuffer(ctx: AudioContext, durationSec = 1.2): AudioBuffer {
  const sampleRate = ctx.sampleRate || 44100;
  const length = Math.max(1, Math.floor(sampleRate * durationSec));
  const buffer = ctx.createBuffer(1, length, sampleRate);
  const data = buffer.getChannelData(0);
  let seed = 0x51a7c0de;
  for (let i = 0; i < length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    data[i] = (seed / 4294967296) * 2 - 1;
  }
  return buffer;
}

export function createRunespireAudioSynth(options?: {
  readonly masterVolume?: number;
  readonly muted?: boolean;
  readonly autoAttachUnlock?: boolean;
}): RunespireAudioSynth & { resetEventHistory(): void } {
  let ctx: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let compressor: DynamicsCompressorNode | null = null;
  let analyser: AnalyserNode | null = null;
  let noiseBuf: AudioBuffer | null = null;

  const analyserData = new Float32Array(256);
  let masterVolume = clamp(options?.masterVolume ?? 0.78, 0, 1.5);
  let muted = Boolean(options?.muted);
  let disposed = false;
  let listenerX = 0;
  let listenerZ = 0;

  let cueCount = 0;
  let activeVoices = 0;
  const maxVoices = 16;
  let previousPeak = 0;
  let peakDelta = 0;
  const lastPlayedAt = new Map<string, number>();
  const lastEventIdSeen = new Set<number>();

  // Original `Ge()` 15-hero signature fundamental pitches
  const HERO_CAST_FREQS = [660, 91, 310, 162, 392, 508, 264, 321, 115, 739, 784, 110, 440, 220, 587];

  function getAudioCtor(): (typeof AudioContext) | null {
    if (typeof window === "undefined") return null;
    const win = window as unknown as {
      AudioContext?: typeof AudioContext;
      webkitAudioContext?: typeof AudioContext;
    };
    return win.AudioContext ?? win.webkitAudioContext ?? null;
  }

  function ensureContext(): AudioContext | null {
    if (disposed) return null;
    if (ctx && ctx.state !== "closed") return ctx;
    const Ctor = getAudioCtor();
    if (!Ctor) return null;
    try {
      ctx = new Ctor();
      compressor = ctx.createDynamicsCompressor();
      compressor.threshold.value = -14;
      compressor.knee.value = 18;
      compressor.ratio.value = 6;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.14;

      masterGain = ctx.createGain();
      masterGain.gain.value = muted ? 0 : masterVolume;

      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.35;

      compressor.connect(masterGain);
      masterGain.connect(analyser);
      analyser.connect(ctx.destination);

      noiseBuf = createNoiseBuffer(ctx, 1.2);
    } catch {
      ctx = null;
      return null;
    }
    return ctx;
  }

  function unlock(): void {
    if (disposed || muted) return;
    const audio = ensureContext();
    if (!audio) return;
    if (audio.state === "suspended") {
      void audio.resume().catch(() => {
        // Ignore browser autoplay rejection before a true user gesture
      });
    }
  }

  async function suspend(): Promise<void> {
    if (ctx && ctx.state === "running" && typeof ctx.suspend === "function") {
      await ctx.suspend().catch(() => {});
    }
  }

  const onFirstGesture = (): void => {
    unlock();
    if (ctx && ctx.state === "running") {
      detachGestureListeners();
    }
  };

  const gestureEvents: readonly (keyof WindowEventMap)[] = [
    "pointerdown",
    "keydown",
    "mousedown",
    "touchstart",
  ];

  function attachGestureListeners(): void {
    if (typeof window === "undefined") return;
    for (const evt of gestureEvents) {
      window.addEventListener(evt, onFirstGesture, { passive: true, capture: true });
    }
  }

  function detachGestureListeners(): void {
    if (typeof window === "undefined") return;
    for (const evt of gestureEvents) {
      window.removeEventListener(evt, onFirstGesture, true);
    }
  }

  if (options?.autoAttachUnlock ?? true) {
    attachGestureListeners();
  }

  function connectOut(audio: AudioContext, pan: number): AudioNode {
    if (!compressor) return audio.destination;
    if (typeof audio.createStereoPanner === "function") {
      const panner = audio.createStereoPanner();
      panner.pan.value = clamp(pan, -0.85, 0.85);
      panner.connect(compressor);
      return panner;
    }
    return compressor;
  }

  function trackVoice(durationSec: number): boolean {
    if (activeVoices >= maxVoices) return false;
    activeVoices += 1;
    const ms = Math.max(40, Math.ceil(durationSec * 1000) + 30);
    setTimeout(() => {
      activeVoices = Math.max(0, activeVoices - 1);
    }, ms);
    return true;
  }

  function tone(
    audio: AudioContext,
    dest: AudioNode,
    type: "triangle" | "sine",
    freqStart: number,
    freqEnd: number,
    startOffset: number,
    duration: number,
    gainPeak: number,
    filterHz?: number,
  ): void {
    const t0 = audio.currentTime + startOffset;
    // Keep pitch out of the tail, even on unusually long spell windups.
    const dur = Math.min(duration, 0.18);
    const osc = audio.createOscillator();
    const g = audio.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(24, freqStart), t0);
    if (freqEnd !== freqStart) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(24, freqEnd), t0 + dur);
    }

    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, gainPeak * 0.88), t0 + Math.min(0.007, dur * 0.12));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    if (filterHz && filterHz > 0) {
      const f = audio.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.setValueAtTime(filterHz, t0);
      osc.connect(f);
      f.connect(g);
    } else {
      osc.connect(g);
    }
    g.connect(dest);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  function noiseBurst(
    audio: AudioContext,
    dest: AudioNode,
    startOffset: number,
    dur: number,
    gainPeak: number,
    filterType: BiquadFilterType,
    freqStart: number,
    freqEnd: number,
    q = 1.2,
  ): void {
    if (!noiseBuf) return;
    const t0 = audio.currentTime + startOffset;
    const src = audio.createBufferSource();
    src.buffer = noiseBuf;
    const filter = audio.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(Math.max(40, freqStart), t0);
    if (freqEnd !== freqStart) {
      filter.frequency.exponentialRampToValueAtTime(Math.max(40, freqEnd), t0 + dur);
    }

    const g = audio.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(Math.max(0.0002, gainPeak), t0 + Math.min(0.015, dur * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    src.connect(filter);
    filter.connect(g);
    g.connect(dest);
    src.start(t0);
    src.stop(t0 + dur + 0.02);
  }

  function pluckRun(
    audio: AudioContext,
    dest: AudioNode,
    notes: readonly number[],
    amp: number,
  ): void {
    for (let i = 0; i < notes.length; i++) {
      const frequency = notes[i]!;
      const offset = i * 0.096;
      tone(audio, dest, "sine", frequency, frequency, offset, 0.16, 0.14 * amp);
      noiseBurst(audio, dest, offset, 0.047, 0.09 * amp, "bandpass", 2600, 1100);
    }
  }

  function playKind(kind: AudioEventKind, intensity = 1, pan = 0): boolean {
    if (disposed || muted) return false;
    const audio = ensureContext();
    if (!audio) return false;
    if (audio.state === "suspended") {
      void audio.resume().catch(() => {});
    }
    if (audio.state !== "running") return false;

    const nowMs = performance.now();
    const minCooldownMs =
      kind === "hit" || kind === "attack_melee" || kind === "attack_ranged"
        ? 55
        : kind === "ui_click"
          ? 35
          : 90;
    const prev = lastPlayedAt.get(kind) ?? -Infinity;
    if (nowMs - prev < minCooldownMs) return false;
    lastPlayedAt.set(kind, nowMs);

    const amp = clamp(intensity, 0.15, 1.35);
    const durEstimate =
      kind === "victory" || kind === "defeat" || kind === "boss_awaken" || kind === "boss_slain"
        ? 1.1
        : kind === "ult_cast" || kind === "tower_fall" || kind === "level_up"
          ? 0.72
          : 0.32;

    if (!trackVoice(durEstimate)) return false;

    const dest = connectOut(audio, pan);
    cueCount += 1;

    switch (kind) {
      case "attack_melee":
        noiseBurst(audio, dest, 0, 0.14, 0.28 * amp, "bandpass", 1800, 520, 1.6);
        tone(audio, dest, "triangle", 280, 96, 0, 0.13, 0.22 * amp, 900);
        tone(audio, dest, "sine", 960, 420, 0.01, 0.08, 0.08 * amp, 1800);
        break;

      case "attack_ranged":
        tone(audio, dest, "triangle", 620, 210, 0, 0.12, 0.2 * amp, 1600);
        noiseBurst(audio, dest, 0, 0.1, 0.16 * amp, "highpass", 2400, 900, 1.0);
        break;

      case "hit":
        tone(audio, dest, "sine", 155, 52, 0, 0.12, 0.28 * amp);
        noiseBurst(audio, dest, 0, 0.08, 0.2 * amp, "bandpass", 1450, 580, 2.2);
        break;

      case "crit":
        tone(audio, dest, "sine", 190, 48, 0, 0.18, 0.36 * amp);
        tone(audio, dest, "sine", 587, 880, 0, 0.18, 0.18 * amp, 2400);
        tone(audio, dest, "triangle", 1175, 1760, 0.02, 0.18, 0.14 * amp);
        noiseBurst(audio, dest, 0, 0.15, 0.3 * amp, "bandpass", 2200, 640, 1.4);
        break;

      case "skill_cast":
        noiseBurst(audio, dest, 0, 0.19, 0.26 * amp, "bandpass", 1600, 420, 1.5);
        tone(audio, dest, "sine", 1175, 1175, 0.018, 0.11, 0.1 * amp);
        break;

      case "ult_cast":
        tone(audio, dest, "sine", 142, 45, 0, 0.16, 0.4 * amp);
        noiseBurst(audio, dest, 0.02, 0.37, 0.4 * amp, "lowpass", 2600, 280, 1.1);
        noiseBurst(audio, dest, 0.075, 0.16, 0.24 * amp, "bandpass", 3000, 1100);
        break;

      case "item_use":
        tone(audio, dest, "triangle", 440, 660, 0, 0.16, 0.2 * amp);
        tone(audio, dest, "sine", 880, 1320, 0.04, 0.18, 0.14 * amp);
        break;

      case "heal":
        pluckRun(audio, dest, [659, 784, 988], amp * 0.75);
        break;

      case "level_up":
        pluckRun(audio, dest, [587, 698, 880], amp);
        break;

      case "kill":
        // Tight sub-bass lethal thud + crisp metallic dark-steel blade ring + crystal shimmer
        tone(audio, dest, "sine", 118, 38, 0, 0.18, 0.4 * amp);
        noiseBurst(audio, dest, 0, 0.11, 0.32 * amp, "highpass", 3400, 1400, 1.4);
        tone(audio, dest, "triangle", 1760, 1318.5, 0.006, 0.18, 0.16 * amp, 4200);
        tone(audio, dest, "sine", 2637, 2637, 0.03, 0.18, 0.11 * amp);
        break;

      case "shutdown":
        // Heavier sub impact + double metallic blade cleave + crystalline decay
        tone(audio, dest, "sine", 96, 32, 0, 0.18, 0.44 * amp);
        noiseBurst(audio, dest, 0, 0.16, 0.34 * amp, "bandpass", 3200, 950, 1.5);
        tone(audio, dest, "triangle", 1480, 987.77, 0.008, 0.18, 0.18 * amp, 3800);
        tone(audio, dest, "sine", 2217.46, 1975.53, 0.04, 0.18, 0.13 * amp);
        break;

      case "tower_fall":
        tone(audio, dest, "sine", 92, 28, 0, 0.18, 0.46 * amp);
        noiseBurst(audio, dest, 0, 0.68, 0.38 * amp, "lowpass", 1200, 180, 0.9);
        tone(audio, dest, "triangle", 1320, 420, 0.08, 0.18, 0.16 * amp);
        break;

      case "boss_awaken":
        noiseBurst(audio, dest, 0, 0.42, 0.42 * amp, "bandpass", 1450, 320, 0.7);
        tone(audio, dest, "sine", 154, 52, 0.09, 0.15, 0.36 * amp);
        break;

      case "boss_slain":
        tone(audio, dest, "sine", 165, 46, 0, 0.16, 0.38 * amp);
        noiseBurst(audio, dest, 0.04, 0.35, 0.36 * amp, "bandpass", 2700, 640, 0.8);
        break;

      case "rune_pickup":
        tone(audio, dest, "sine", 587.33, 880, 0, 0.18, 0.18 * amp);
        tone(audio, dest, "triangle", 880, 1174.66, 0.06, 0.16, 0.16 * amp);
        break;

      case "gold_coin":
        tone(audio, dest, "sine", 1680, 1740, 0, 0.09, 0.14 * amp);
        tone(audio, dest, "sine", 2420, 2480, 0.045, 0.11, 0.12 * amp);
        break;

      case "buy_item":
        tone(audio, dest, "sine", 1480, 1520, 0, 0.1, 0.18 * amp);
        tone(audio, dest, "sine", 2217, 2240, 0.055, 0.14, 0.16 * amp);
        break;

      case "recall":
        noiseBurst(audio, dest, 0, 0.34, 0.17 * amp, "bandpass", 760, 2300, 0.65);
        pluckRun(audio, dest, [784, 659, 880], amp * 0.72);
        break;

      case "ward_place":
        tone(audio, dest, "triangle", 392, 587.33, 0, 0.18, 0.18 * amp);
        noiseBurst(audio, dest, 0, 0.08, 0.12 * amp, "highpass", 1800, 1200);
        break;

      case "ui_click":
        tone(audio, dest, "triangle", 740, 420, 0, 0.055, 0.14 * amp, 1600);
        break;

      case "victory":
        pluckRun(audio, dest, [587, 740, 880, 1175], amp);
        break;

      case "defeat":
        pluckRun(audio, dest, [1175, 880, 698, 587], amp * 0.84);
        break;
    }

    return true;
  }

  function playOriginalGeEvent(ev: AudioEvent, amp: number, pan: number): boolean {
    if (disposed || muted) return false;
    const audio = ensureContext();
    if (!audio) return false;
    if (audio.state === "suspended") {
      void audio.resume().catch(() => {});
    }
    if (audio.state !== "running") return false;

    const raw = ev.rawType;
    if (!raw) return playKind(ev.kind, amp, pan);

    const throttleSec: Record<string, number> = {
      hit: 0.088,
      attack: 0.105,
      cast: 0.07,
    };
    const minCd = throttleSec[raw];
    const nowSec = audio.currentTime;
    if (minCd) {
      const chKey = `${raw}:${ev.own ? "out" : ev.incoming ? "in" : "world"}`;
      if (nowSec < (lastPlayedAt.get(chKey) ?? 0)) return false;
      lastPlayedAt.set(chKey, nowSec + minCd * (ev.own ? 0.54 : 1));
    }

    if (!trackVoice(raw === "slam" || raw === "cast" ? 0.85 : 0.35)) return false;
    const dest = connectOut(audio, pan);
    cueCount += 1;
    const t = clamp(amp * (!ev.own && !ev.incoming ? 0.55 : 1), 0.12, 1.3);
    const jitter = 1 + (Math.random() - 0.5) * 0.11;
    const role = ev.heroIndex ?? 0;

    if (raw === "attack") {
      const isRanged = (ev.durationSec ?? 0.19) > 0.2;
      noiseBurst(audio, dest, 0, 0.155, 0.28 * t, "bandpass", 580 * jitter, isRanged ? 2700 : 1380, 0.79);
      if (isRanged) {
        tone(audio, dest, "triangle", 417 * jitter, 180, 0.044, 0.159, 0.075 * t);
      } else {
        tone(audio, dest, "sine", 182 * jitter, 72, 0.067, 0.164, 0.085 * t);
      }
      return true;
    }

    if (raw === "hit") {
      const heavy = Boolean(ev.isCrit) || (ev.amount ?? 0) >= 175;
      const g = t * (heavy ? 1.2 : 1);
      const absorbed = (ev.absorbed ?? 0) > 0;
      noiseBurst(audio, dest, 0, 0.086, 0.44 * g, "bandpass", 2550 * jitter, 510, 0.79);
      tone(audio, dest, "sine", 228 * jitter, heavy ? 44 : 69, 0, heavy ? 0.18 : 0.12, 0.31 * g);
      noiseBurst(audio, dest, 0.01, heavy ? 0.44 : 0.24, 0.48 * g, "bandpass", 584 * jitter, 115, 0.79);
      if (absorbed || ev.isCrit) {
        tone(audio, dest, "triangle", (absorbed ? 855 : 670) * jitter, absorbed ? 789 : 512, 0.009, 0.18, 0.098 * t);
      }
      if (ev.incoming && heavy) {
        tone(audio, dest, "sine", 124, 38, 0.016, 0.18, 0.27 * t);
      }
      return true;
    }

    if (raw === "echo" || raw === "frostTrail") {
      const isEcho = raw === "echo";
      tone(audio, dest, "triangle", isEcho ? 1350 : 950, isEcho ? 855 : 475, 0.005, 0.18, 0.067 * t);
      noiseBurst(audio, dest, 0, 0.19, 0.29 * t, "bandpass", 3020, 480, 0.79);
      tone(audio, dest, "sine", 185, isEcho ? 66 : 112, 0, 0.18, 0.18 * t);
      return true;
    }

    if (raw === "cast") {
      const windup = ev.durationSec ?? 0.18;
      const isUlt = ev.slotIndex === 3;
      const baseFreq = (HERO_CAST_FREQS[role % 15] ?? 330) * jitter;
      const scale = t * (isUlt ? 1.17 : 0.88);
      noiseBurst(audio, dest, 0, windup + 0.06, 0.28 * scale, "bandpass", 430, 2200, 0.79);
      tone(audio, dest, "triangle", baseFreq * 0.6, baseFreq, 0, Math.min(windup, 0.16), 0.105 * scale);
      const heavyHero = role === 1 || role === 3;
      tone(audio, dest, "sine", heavyHero ? 145 : 225, isUlt ? 39 : 68, windup, 0.17, (isUlt ? 0.44 : 0.22) * scale);
      noiseBurst(audio, dest, windup, isUlt ? 0.79 : 0.46, 0.52 * scale, "bandpass", heavyHero ? 910 : 1890, 116, 0.79);
      if (role === 5) {
        tone(audio, dest, "sine", 482, 985, windup, 0.18, 0.073 * scale);
        tone(audio, dest, "triangle", 356, 764, windup + 0.087, 0.18, 0.06 * scale);
      } else if (role === 6) {
        noiseBurst(audio, dest, windup, 0.214, 0.4 * scale, "bandpass", 5200, 810, 0.79);
        tone(audio, dest, "triangle", 835, 654, windup + 0.045, 0.18, 0.11 * scale);
      } else if (role === 7) {
        tone(audio, dest, "sine", 142, 52, windup, 0.18, 0.25 * scale);
        tone(audio, dest, "triangle", 1320, 1072, 0.06, 0.18, 0.18 * scale);
      } else if (role === 8) {
        noiseBurst(audio, dest, windup, 0.65, 0.46 * scale, "bandpass", 302, 61, 0.79);
      } else if (role === 9) {
        noiseBurst(audio, dest, windup, 0.17, 0.28 * scale, "bandpass", 5656, 1874, 0.79);
        tone(audio, dest, "sine", 953, 271, windup + 0.045, 0.18, 0.076 * scale);
      } else if (role === 10) {
        for (let k = 0; k < 3; k++) {
          tone(audio, dest, "sine", 1317 - k * 105, 1172, k * 0.118, 0.12, 0.096 * scale);
        }
        tone(audio, dest, "triangle", 349, 698, windup, 0.18, 0.054 * scale);
      } else if (role === 11) {
        tone(audio, dest, "sine", 180, 67, windup, 0.13, 0.23 * scale);
        noiseBurst(audio, dest, windup, 0.13, 0.19 * scale, "bandpass", 2110, 840);
        noiseBurst(audio, dest, windup, 0.39, 0.23 * scale, "bandpass", 178, 49, 0.79);
      } else if (role === 12) {
        tone(audio, dest, "triangle", 283, 1612, 0.01, 0.17, 0.084 * scale);
        if (ev.slotIndex === 0) tone(audio, dest, "triangle", 1338, 351, 0.54, 0.18, 0.104 * scale);
      } else if (role === 13) {
        noiseBurst(audio, dest, windup * 0.4, 0.31, 0.34 * scale, "bandpass", 1500, 154, 0.79);
        tone(audio, dest, "triangle", 215, 86, windup, 0.109, 0.26 * scale);
      } else if (role === 14) {
        const notes = isUlt ? 4 : 2;
        for (let k = 0; k < notes; k++) {
          const f = baseFreq * [1, 1.5, 2, 2.5][k]!;
          tone(audio, dest, "sine", f, f, windup + 0.087 * k, 0.18, (0.094 * scale) / (1 + k * 0.33));
        }
      } else if (role === 0 || role === 4) {
        tone(audio, dest, "sine", baseFreq * 1.5, baseFreq * 1.48, windup, 0.18, 0.092 * scale);
        tone(audio, dest, "sine", baseFreq * 2, baseFreq * 2.01, windup + 0.048, 0.18, 0.048 * scale);
      } else if (role === 2) {
        noiseBurst(audio, dest, windup + 0.05, 0.15, 0.3 * scale, "bandpass", 2800, 540, 0.79);
      } else if (role === 1) {
        noiseBurst(audio, dest, windup + 0.061, 0.51, 0.4 * scale, "bandpass", 327, 63, 0.79);
      } else {
        tone(audio, dest, "triangle", 782, 166, windup + 0.016, 0.18, 0.124 * scale);
      }
      return true;
    }

    if (raw === "slam") {
      tone(audio, dest, "sine", 132, 42, 0, 0.17, 0.32 * t);
      noiseBurst(audio, dest, 0.78, 0.49, 0.48 * t, "bandpass", 420, 66, 0.79);
      return true;
    }
    if (raw === "beam") {
      noiseBurst(audio, dest, 0, 0.132, 0.22 * t, "bandpass", 2253, 520, 0.79);
      return true;
    }
    if (raw === "item" || raw === "parry") {
      tone(audio, dest, "triangle", 880, 1280, 0, 0.15, 0.118 * t);
      tone(audio, dest, "sine", 1678, 930, 0.072, 0.18, 0.09 * t);
      return true;
    }

    return playKind(ev.kind, amp, pan);
  }

  function playEvent(ev: AudioEvent): boolean {
    if (lastEventIdSeen.has(ev.id)) return false;
    lastEventIdSeen.add(ev.id);
    if (lastEventIdSeen.size > 400) {
      const first = lastEventIdSeen.values().next().value;
      if (first !== undefined) lastEventIdSeen.delete(first);
    }

    const dx = ev.x - listenerX;
    const dz = ev.z - listenerZ;
    const dist = Math.hypot(dx, dz);
    const isGlobal =
      ev.kind === "victory" ||
      ev.kind === "defeat" ||
      ev.kind === "boss_awaken" ||
      ev.kind === "boss_slain" ||
      ev.kind === "tower_fall" ||
      ev.kind === "kill" ||
      ev.kind === "shutdown" ||
      ev.kind === "ui_click" ||
      ev.own;

    const falloff = isGlobal ? 1 : clamp(1 - dist / 34, 0, 1);
    if (falloff <= 0.06) return false;
    const pan = isGlobal && ev.own ? 0 : clamp(dx / 24, -0.75, 0.75);
    const boost = ev.own ? 1.05 : ev.incoming ? 0.92 : 0.76;
    const finalAmp = clamp(ev.intensity * falloff * boost, 0.15, 1.3);
    if (
      ev.rawType &&
      ["attack", "hit", "cast", "echo", "frostTrail", "item", "parry", "slam", "beam"].includes(
        ev.rawType,
      )
    ) {
      return playOriginalGeEvent(ev, finalAmp, pan);
    }
    return playKind(ev.kind, finalAmp, pan);
  }

  return {
    unlock,
    getContext(): AudioContext | null {
      return ctx;
    },
    suspend,
    resetEventHistory(): void {
      lastEventIdSeen.clear();
      lastPlayedAt.clear();
    },
    setMuted(nextMuted: boolean): void {
      muted = Boolean(nextMuted);
      if (masterGain && ctx && ctx.state !== "closed") {
        masterGain.gain.setValueAtTime(muted ? 0 : masterVolume, ctx.currentTime);
      }
      if (muted && ctx && ctx.state === "running" && typeof ctx.suspend === "function") {
        void ctx.suspend().catch(() => {});
      }
    },
    isMuted(): boolean {
      return muted;
    },
    setMasterVolume(volume: number): void {
      masterVolume = clamp(Number.isFinite(volume) ? volume : 0.78, 0, 1.5);
      if (masterGain && ctx && ctx.state !== "closed" && !muted) {
        masterGain.gain.setValueAtTime(masterVolume, ctx.currentTime);
      }
    },
    setListenerPosition(x: number, z: number): void {
      if (Number.isFinite(x)) listenerX = x;
      if (Number.isFinite(z)) listenerZ = z;
    },
    playEvent,
    playKind,
    consumeEvents(events: readonly AudioEvent[]): void {
      for (let i = 0; i < events.length; i++) {
        playEvent(events[i]!);
      }
    },
    getAudioTelemetry(): RunespireAudioTelemetry {
      const state: AudioContextState | "unavailable" = ctx ? ctx.state : "unavailable";
      const unlocked = !disposed && state === "running";
      let outputPeak = 0;
      if (unlocked && !muted && analyser) {
        try {
          analyser.getFloatTimeDomainData(analyserData);
          for (let i = 0; i < analyserData.length; i++) {
            const v = Math.abs(analyserData[i]!);
            if (Number.isFinite(v) && v > outputPeak) outputPeak = v;
          }
        } catch {
          outputPeak = 0;
        }
      }
      if (unlocked && !muted) {
        peakDelta = Math.max(peakDelta, Math.abs(outputPeak - previousPeak));
        previousPeak = outputPeak;
      } else {
        previousPeak = 0;
      }
      return {
        audioMuted: muted,
        audioUnlocked: unlocked,
        audioContextState: state,
        audioCueCount: cueCount,
        audioPeakDelta: Number(peakDelta.toFixed(6)),
        audioOutputPeak: Number(outputPeak.toFixed(6)),
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      detachGestureListeners();
      if (ctx && ctx.state !== "closed") {
        void ctx.close().catch(() => {});
      }
      ctx = null;
      masterGain = null;
      compressor = null;
      analyser = null;
      noiseBuf = null;
    },
  };
}
