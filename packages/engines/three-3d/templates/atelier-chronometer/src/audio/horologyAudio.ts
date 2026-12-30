import type { StageDirectEditBridge } from "@pressmake/game-sdk";
import type { ClutchId, MicrometerStep } from "../types.ts";

/**
 * Swiss Haute-Horlogerie & 128-Tine Musical Carillon Web Audio Engine:
 * - Crisp dual-band Swiss lever escapement tick/tock
 * - Weighted brass winding ratchet clicks
 * - Double-detent steel-and-brass clutch shift clack
 * - Precision micrometer detent click
 * - Rotary drum brass pin latch click
 * - Lush 3-octave pentatonic / modal 3-partial crystalline Swiss steel music-box comb tones
 * - Full-movement harmonic resonance arpeggio fanfare
 * - Real-time AnalyserNode telemetry for audioOutputPeak verification
 */

// 22-note 3.5-octave crystalline D-minor / F-major Swiss carillon scale mapped across 128 comb tines
const CARILLON_SCALE_SEMITONES = [
  0, 2, 3, 5, 7, 10,
  12, 14, 15, 17, 19, 22,
  24, 26, 27, 29, 31, 34,
  36, 38, 41, 43,
] as const;

export interface HorologyAudioEngine extends StageDirectEditBridge.RecordingAudioSource {
  unlock(): void;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  getAudioContext(): AudioContext | null;
  setResonance(resonance: number): void;
  playEscapementTick(isTock: boolean, speed: number): void;
  playWindRatchet(intensity: number, dir: number): void;
  playClutchShift(id: ClutchId, detent: number): void;
  playMicrometerClick(step: MicrometerStep): void;
  playDrumPinToggle(pinIndex: number, active: boolean): void;
  playCombTine(tineIndex: number, velocity?: number, fromUser?: boolean): void;
  playClimaxFanfare(): void;
  getTelemetry(): {
    audioContextState: string;
    audioUnlocked: boolean;
    audioCueCount: number;
    audioOutputPeak: number;
  };
  suspend(): void;
  dispose(): void;
}

export function createHorologyAudio(): HorologyAudioEngine {
  let ctx: AudioContext | null = null;
  let masterGain: GainNode | null = null;
  let analyser: AnalyserNode | null = null;
  let noiseBuffer: AudioBuffer | null = null;
  const samples = new Float32Array(512);

  const recordingEvents = new EventTarget();
  let enabled = true;
  let disposed = false;
  let resonance = 1.0;
  let cueCount = 0;
  let lastTickAt = 0;
  let lastRatchetAt = 0;
  let lastCombAt = 0;

  function ensureContext(): boolean {
    if (disposed || typeof window === "undefined") return false;
    if (!ctx) {
      const Ctor =
        window.AudioContext ??
        (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return false;
      ctx = new Ctor();
      masterGain = ctx.createGain();
      masterGain.gain.value = enabled ? 0.56 : 0;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -9;
      comp.ratio.value = 4.2;

      analyser = ctx.createAnalyser();
      analyser.fftSize = 512;

      masterGain.connect(comp);
      comp.connect(analyser);
      analyser.connect(ctx.destination);

      const len = Math.floor(ctx.sampleRate * 0.12);
      noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
      const ch = noiseBuffer.getChannelData(0);
      for (let i = 0; i < len; i++) {
        ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.014));
      }
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    return ctx.state === "running";
  }

  function playFilteredClick(freq: number, q: number, gainPeak: number, dur = 0.026, delay = 0): void {
    if (!enabled || !ensureContext() || !ctx || !masterGain || !noiseBuffer) return;
    const t0 = ctx.currentTime + delay;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;

    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = freq;
    filter.Q.value = q;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gainPeak), t0 + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    src.connect(filter);
    filter.connect(g);
    g.connect(masterGain);
    src.start(t0);
    src.stop(t0 + dur + 0.012);
  }

  function playTone(
    freq: number,
    gainPeak: number,
    dur: number,
    type: OscillatorType = "sine",
    delay = 0,
    endFreq?: number,
  ): void {
    if (!enabled || !ensureContext() || !ctx || !masterGain) return;
    const t0 = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);
    if (endFreq !== undefined) {
      osc.frequency.exponentialRampToValueAtTime(endFreq, t0 + dur * 0.65);
    }

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gainPeak), t0 + 0.004);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    osc.connect(g);
    g.connect(masterGain);
    osc.start(t0);
    osc.stop(t0 + dur + 0.015);
  }

  function playSteelCombPartial(freq: number, strength: number, delay = 0): void {
    if (!enabled || resonance <= 0.01 || !ensureContext()) return;
    const amp = strength * Math.min(1.45, 0.36 + resonance * 0.66);
    const decayScale = 0.72 + resonance * 0.38;
    // Authentic Swiss tuned-steel music-box comb 3-partial timbre [1.0, 2.005, 5.18]
    playTone(freq, 0.145 * amp, 1.45 * decayScale, "sine", delay);
    playTone(freq * 2.005, 0.042 * amp, 0.56 * decayScale, "sine", delay);
    playTone(freq * 5.18, 0.014 * amp, 0.20, "triangle", delay);
    // Tiny steel pluck transient
    playFilteredClick(Math.min(7200, freq * 3.4), 6.2, 0.042 * amp, 0.018, delay);
    cueCount++;
  }

  return {
    isMuted: () => !enabled,
    getRecordingTapNode: () => !disposed && enabled && ctx?.state === "running" ? analyser : null,
    onRecordingTapInvalidated(listener: () => void) {
      recordingEvents.addEventListener("invalidate", listener, { once: true });
      return () => recordingEvents.removeEventListener("invalidate", listener);
    },
    unlock() {
      if (!enabled) return;
      ensureContext();
    },
    setEnabled(next: boolean) {
      enabled = next;
      if (!enabled) recordingEvents.dispatchEvent(new Event("invalidate"));
      if (ctx && masterGain) {
        masterGain.gain.setTargetAtTime(enabled ? 0.56 : 0, ctx.currentTime, 0.03);
      }
      if (!enabled && ctx && ctx.state === "running") {
        void ctx.suspend().catch(() => {});
      }
    },
    isEnabled: () => enabled,
    getAudioContext: () => ctx,
    setResonance(val: number) {
      resonance = Math.max(0, Math.min(1.6, val));
    },
    playEscapementTick(isTock: boolean, speed: number) {
      if (!enabled || !ensureContext() || !ctx) return;
      const now = ctx.currentTime;
      if (now - lastTickAt < 0.072) return;
      lastTickAt = now;
      const lvl = Math.min(0.11, 0.044 + speed * 0.024);
      playFilteredClick(isTock ? 3200 : 3950, 5.4, lvl, 0.022);
      playTone(isTock ? 1520 : 1860, lvl * 0.22, 0.02, "triangle");
      cueCount++;
    },
    playWindRatchet(intensity: number, dir: number) {
      if (!enabled || !ensureContext() || !ctx) return;
      const now = ctx.currentTime;
      if (now - lastRatchetAt < 0.048) return;
      lastRatchetAt = now;
      const pitch = dir >= 0 ? 2550 : 2100;
      playFilteredClick(pitch, 4.4, 0.125 * Math.max(0.35, intensity), 0.028);
      playTone(dir >= 0 ? 940 : 770, 0.048 * Math.max(0.4, intensity), 0.03, "triangle");
      cueCount++;
    },
    playClutchShift(id: ClutchId, detent: number) {
      if (!enabled || !ensureContext()) return;
      // Rich two-stage horological brass detent clack + sliding fork engagement thud
      const basePitch = id === "tempo" ? 390 : id === "harmony" ? 470 : 330;
      playFilteredClick(2800 + detent * 320, 4.2, 0.19, 0.026, 0);
      playTone(basePitch + detent * 65, 0.14, 0.085, "triangle", 0, basePitch * 1.24);
      playFilteredClick(4250, 5.8, 0.15, 0.022, 0.024);
      playTone(basePitch * 2.5, 0.05, 0.18, "sine", 0.024);
      cueCount++;
    },
    playMicrometerClick(step: MicrometerStep) {
      if (!enabled || !ensureContext()) return;
      const pitch = step < 0 ? 3100 : step === 0 ? 3850 : 4550;
      playFilteredClick(pitch, 6.0, 0.16, 0.022);
      playTone(step < 0 ? 640 : step === 0 ? 820 : 980, 0.08, 0.09, "sine");
      cueCount++;
    },
    playDrumPinToggle(pinIndex: number, active: boolean) {
      if (!enabled || !ensureContext()) return;
      playFilteredClick(active ? 3700 : 2400, 5.0, 0.13, 0.022);
      const semi = CARILLON_SCALE_SEMITONES[pinIndex % CARILLON_SCALE_SEMITONES.length]!;
      const hz = 146.83 * Math.pow(2, semi / 12);
      if (active) {
        playSteelCombPartial(hz, 0.72);
      } else {
        playTone(hz * 0.5, 0.045, 0.09, "sine");
        cueCount++;
      }
    },
    playCombTine(tineIndex: number, velocity = 0.85, fromUser = false) {
      if (!enabled || !ensureContext() || !ctx) return;
      const now = ctx.currentTime;
      const minGap = fromUser ? 0.026 : 0.045;
      if (now - lastCombAt < minGap) return;
      lastCombAt = now;
      const norm = Math.max(0, Math.min(1, tineIndex / 127));
      const scaleIdx = Math.min(
        CARILLON_SCALE_SEMITONES.length - 1,
        Math.floor(norm * CARILLON_SCALE_SEMITONES.length),
      );
      const semi = CARILLON_SCALE_SEMITONES[scaleIdx]!;
      const hz = 146.83 * Math.pow(2, semi / 12);
      playSteelCombPartial(hz, Math.max(0.35, Math.min(1.15, velocity)));
    },
    playClimaxFanfare() {
      if (!enabled || !ensureContext()) return;
      playTone(146.83, 0.17, 1.9, "sine", 0);
      const chord = [293.66, 440.0, 587.33, 698.46, 880.0, 1174.66];
      chord.forEach((hz, idx) => {
        playSteelCombPartial(hz, 0.95, idx * 0.075);
      });
    },
    getTelemetry() {
      let peak = 0;
      if (ctx?.state === "running" && analyser) {
        analyser.getFloatTimeDomainData(samples);
        for (let i = 0; i < samples.length; i++) {
          const a = Math.abs(samples[i]!);
          if (a > peak) peak = a;
        }
      }
      return {
        audioContextState: ctx?.state ?? "suspended",
        audioUnlocked: ctx?.state === "running",
        audioCueCount: cueCount,
        audioOutputPeak: Number(peak.toFixed(4)),
      };
    },
    suspend() {
      recordingEvents.dispatchEvent(new Event("invalidate"));
      void ctx?.suspend().catch(() => {});
    },
    dispose() {
      disposed = true;
      recordingEvents.dispatchEvent(new Event("invalidate"));
      void ctx?.close().catch(() => {});
      ctx = null;
      masterGain = null;
      analyser = null;
    },
  };
}
