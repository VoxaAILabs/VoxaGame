/**
 * ASMR-grade Swiss Horology & Musical Comb Web Audio Engine:
 * - Auto-unlocks cleanly on first pointer/key interaction
 * - Crisp dual-band Swiss lever escapement tick/tock
 * - Weighted brass ratchet clicks when dragging WIND roller or pressing keys
 * - Magnetic bronze/brass clunk on gear mount + metallic clack on clutch flip
 * - Lush 3-partial crystalline pentatonic celesta comb chimes (warm, never harsh!)
 * - Triumphant 3D Vault Bloom chord cascade
 * - Wired through AnalyserNode for real-time audioOutputPeak telemetry!
 */

const PENTATONIC_HZ = [
  261.63, // C4
  293.66, // D4
  329.63, // E4
  392.00, // G4
  440.00, // A4
  523.25, // C5
  587.33, // D5
  659.25, // E5
  783.99, // G5
  880.00, // A5
  1046.50, // C6
] as const;

export interface HorologyAudioEngine {
  unlock(): void;
  setEnabled(enabled: boolean): void;
  isEnabled(): boolean;
  setResonance(resonance: number): void;
  playEscapementTick(isTock: boolean, speed: number): void;
  playWindRatchet(intensity: number, dir: number): void;
  playGearSnap(teeth: number, meshed: boolean): void;
  playGearRemove(): void;
  playGearReject(): void;
  playClutchFlip(reversed: boolean): void;
  playPinToggle(pinIndex: number, active: boolean): void;
  playCombChime(noteIndex: number, accent?: boolean): void;
  playVaultCoreLocked(): void;
  playVaultBloomFanfare(): void;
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

  let enabled = true;
  let resonance = 1.0;
  let cueCount = 0;
  let lastTickAt = 0;
  let lastRatchetAt = 0;

  function ensureContext(): boolean {
    if (typeof window === "undefined") return false;
    if (!ctx) {
      const Ctor =
        window.AudioContext ??
        (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return false;
      ctx = new Ctor();
      masterGain = ctx.createGain();
      masterGain.gain.value = enabled ? 0.55 : 0;

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.ratio.value = 4;

      analyser = ctx.createAnalyser();
      analyser.fftSize = 512;

      masterGain.connect(comp);
      comp.connect(analyser);
      analyser.connect(ctx.destination);

      // Reusable 120ms crisp metallic transient noise burst buffer
      const len = Math.floor(ctx.sampleRate * 0.12);
      noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
      const ch = noiseBuffer.getChannelData(0);
      for (let i = 0; i < len; i++) {
        ch[i] = (Math.random() * 2 - 1) * Math.exp(-i / (ctx.sampleRate * 0.015));
      }
    }
    if (ctx.state === "suspended") {
      void ctx.resume().catch(() => {});
    }
    return ctx.state === "running";
  }

  function unlock(): void {
    ensureContext();
  }

  function setEnabled(next: boolean): void {
    enabled = next;
    if (next) ensureContext();
    if (ctx && masterGain) {
      masterGain.gain.setTargetAtTime(enabled ? 0.55 : 0, ctx.currentTime, 0.03);
    }
  }

  function playFilteredClick(freq: number, q: number, gainPeak: number, dur = 0.028): void {
    if (!enabled || !ensureContext() || !ctx || !masterGain || !noiseBuffer) return;
    const now = ctx.currentTime;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    const filter = ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.value = freq;
    filter.Q.value = q;

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.exponentialRampToValueAtTime(gainPeak, now + 0.002);
    g.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    src.connect(filter);
    filter.connect(g);
    g.connect(masterGain);
    src.start(now);
    src.stop(now + dur + 0.01);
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
      osc.frequency.exponentialRampToValueAtTime(endFreq, t0 + dur * 0.6);
    }
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.0002, gainPeak), t0 + 0.005);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(masterGain);
    osc.start(t0);
    osc.stop(t0 + dur + 0.015);
  }

  function playCelestaNote(freq: number, strength = 1.0, delay = 0): void {
    if (!enabled || resonance <= 0.01 || !ensureContext()) return;
    const amp = strength * Math.min(1.4, 0.35 + resonance * 0.65);
    // Warm 3-partial musical comb celesta overtones [1.0, 2.004, 4.98]
    playTone(freq, 0.145 * amp, 1.35 * (0.7 + resonance * 0.35), "sine", delay);
    playTone(freq * 2.004, 0.042 * amp, 0.52, "sine", delay);
    playTone(freq * 4.98, 0.014 * amp, 0.18, "triangle", delay);
    cueCount += 1;
  }

  return {
    unlock,
    setEnabled,
    isEnabled: () => enabled,
    setResonance(val: number) {
      resonance = Math.max(0, Math.min(1.6, val));
    },
    playEscapementTick(isTock: boolean, speed: number) {
      if (!enabled || !ensureContext() || !ctx) return;
      const now = ctx.currentTime;
      if (now - lastTickAt < 0.085) return;
      lastTickAt = now;
      const lvl = Math.min(0.11, 0.045 + speed * 0.025);
      playFilteredClick(isTock ? 3150 : 3850, 5.2, lvl, 0.024);
      playTone(isTock ? 1480 : 1820, lvl * 0.24, 0.022, "triangle");
      cueCount += 1;
    },
    playWindRatchet(intensity: number, dir: number) {
      if (!enabled || !ensureContext() || !ctx) return;
      const now = ctx.currentTime;
      if (now - lastRatchetAt < 0.052) return;
      lastRatchetAt = now;
      const pitch = dir >= 0 ? 2450 : 2050;
      playFilteredClick(pitch, 4.2, 0.11 * Math.max(0.35, intensity), 0.03);
      playTone(dir >= 0 ? 920 : 760, 0.045 * Math.max(0.4, intensity), 0.032, "triangle");
      cueCount += 1;
    },
    playGearSnap(teeth: number, meshed: boolean) {
      if (!enabled || !ensureContext()) return;
      // Weighted magnetic brass thud + crisp metallic collar ping
      const baseHz = teeth === 24 ? 156 : teeth === 18 ? 196 : 246;
      playTone(baseHz, 0.22, 0.14, "triangle", 0, baseHz * 0.55);
      playFilteredClick(2200, 3.2, 0.18, 0.035);
      if (meshed) {
        playTone(baseHz * 5.0, 0.075, 0.32, "sine", 0.012);
        playTone(baseHz * 7.5, 0.04, 0.24, "sine", 0.02);
      }
      cueCount += 1;
    },
    playGearRemove() {
      if (!enabled || !ensureContext()) return;
      playTone(340, 0.09, 0.09, "sine", 0, 210);
      playFilteredClick(1800, 3.0, 0.09, 0.025);
      cueCount += 1;
    },
    playGearReject() {
      if (!enabled || !ensureContext()) return;
      playTone(170, 0.14, 0.09, "sawtooth", 0, 125);
      playFilteredClick(950, 2.4, 0.14, 0.035);
      cueCount += 1;
    },
    playClutchFlip(reversed: boolean) {
      if (!enabled || !ensureContext()) return;
      // Crisp double-detent mechanical latch clack
      playFilteredClick(2900, 4.0, 0.17, 0.026);
      playTone(reversed ? 520 : 410, 0.12, 0.09, "triangle", 0, reversed ? 690 : 310);
      playFilteredClick(4100, 5.5, 0.12, 0.022);
      cueCount += 1;
    },
    playPinToggle(pinIndex: number, active: boolean) {
      if (!enabled || !ensureContext()) return;
      playFilteredClick(3600, 5.0, 0.12, 0.024);
      const hz = PENTATONIC_HZ[Math.min(PENTATONIC_HZ.length - 1, pinIndex + 2)]!;
      if (active) {
        playCelestaNote(hz, 0.78);
      } else {
        playTone(hz * 0.5, 0.05, 0.11, "sine");
        cueCount += 1;
      }
    },
    playCombChime(noteIndex: number, accent = false) {
      const hz = PENTATONIC_HZ[Math.abs(noteIndex + 2) % PENTATONIC_HZ.length]!;
      playCelestaNote(hz, accent ? 1.05 : 0.76);
    },
    playVaultCoreLocked() {
      if (!enabled || !ensureContext()) return;
      playCelestaNote(523.25, 0.9, 0);
      playCelestaNote(659.25, 0.95, 0.075);
      playCelestaNote(783.99, 1.0, 0.15);
    },
    playVaultBloomFanfare() {
      if (!enabled || !ensureContext()) return;
      // Lush horological carillon chime cascade as the 3D Iris Vault unfolds!
      playTone(130.81, 0.16, 1.8, "sine", 0); // Deep warm cathedral bell root
      const chord = [523.25, 659.25, 783.99, 987.77, 1046.5, 1318.51];
      chord.forEach((hz, idx) => {
        playCelestaNote(hz, 0.95, idx * 0.085);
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
      void ctx?.suspend().catch(() => {});
    },
    dispose() {
      void ctx?.close().catch(() => {});
      ctx = null;
      masterGain = null;
      analyser = null;
    },
  };
}
