import type { AudioTelemetry, VehicleState } from "../types.ts";

interface ContinuousVoice {
  source: AudioBufferSourceNode;
  filter: BiquadFilterNode;
  gain: GainNode;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Rich Auto-Unlocked 5-Channel Procedural Web Audio Synthesizer:
 *   Ch 1: Deep throaty V8/trophy-truck combustion fundamental loop
 *   Ch 2: Mid-range metallic exhaust bark harmonic loop
 *   Ch 3: Dynamic gravel / canyon dirt tire crunch noise bed
 *   Ch 4: Turquoise canyon river ford water splash noise bed
 *   Ch 5: Turbocharger spool whine + blowoff whoosh
 * Plus tactile one-shot SFX: hydraulic suspension bottom-out thump, spring creak,
 * diff-lock transfer clunk, checkpoint fanfare, stunt multiplier chime & service recharge!
 */
export class ApexAudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserBuf: Float32Array<ArrayBuffer> | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private voices: ContinuousVoice[] = [];
  private muted = false;
  private cueCount = 0;
  private outputPeak = 0;
  private prevTurboActive = false;
  private prevGear = 1;
  private thumpCooldown = 0;

  unlock(): void {
    if (typeof window === "undefined") return;
    if (!this.ctx) {
      const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!Ctor) return;
      try {
        this.ctx = new Ctor();
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = this.muted ? 0 : 0.62;

        this.compressor = this.ctx.createDynamicsCompressor();
        this.compressor.threshold.value = -12;
        this.compressor.knee.value = 8;
        this.compressor.ratio.value = 4.5;
        this.compressor.attack.value = 0.004;
        this.compressor.release.value = 0.16;

        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 256;
        this.analyserBuf = new Float32Array(new ArrayBuffer(this.analyser.fftSize * 4));

        this.masterGain.connect(this.compressor);
        this.compressor.connect(this.analyser);
        this.analyser.connect(this.ctx.destination);

        this.buildBuffersAndVoices();
      } catch {
        this.ctx = null;
        return;
      }
    }
    if (this.ctx.state === "suspended") {
      void this.ctx.resume().catch(() => {});
    }
  }

  private buildBuffersAndVoices(): void {
    const ctx = this.ctx;
    const master = this.masterGain;
    if (!ctx || !master) return;

    const sr = ctx.sampleRate;
    // 2s white noise bed
    const noiseBuf = ctx.createBuffer(1, sr * 2, sr);
    const nd = noiseBuf.getChannelData(0);
    for (let i = 0; i < nd.length; i++) {
      nd[i] = Math.random() * 2 - 1;
    }
    this.noiseBuffer = noiseBuf;

    // 1s throaty 8-cylinder uneven-firing trophy-truck V8 loop buffer!
    const v8Buf = ctx.createBuffer(1, sr, sr);
    const vd = v8Buf.getChannelData(0);
    const cylWeights = [1.0, 0.78, 0.94, 0.82, 0.98, 0.74, 0.91, 0.86];
    for (let i = 0; i < vd.length; i++) {
      const cycle = (i / vd.length) * 32; // 32 firing pulses per second at 1.0x rate
      const cyl = Math.floor(cycle) % 8;
      const frac = cycle - Math.floor(cycle);
      const phase = frac * Math.PI * 2;
      const env = Math.exp(-frac * 3.1);
      const pulse =
        cylWeights[cyl]! *
        env *
        (0.58 * Math.sin(phase) + 0.24 * Math.sin(phase * 2) + 0.14 * Math.sin(phase * 3) + 0.09 * Math.sin(phase * 5) + nd[i % nd.length]! * 0.14);
      vd[i] = clamp(pulse + Math.sin(cycle * Math.PI * 0.5) * 0.22, -1, 1);
    }

    const makeLoop = (
      buf: AudioBuffer,
      rate: number,
      filterType: BiquadFilterType,
      freq: number,
      q: number,
    ): ContinuousVoice => {
      const source = ctx.createBufferSource();
      source.buffer = buf;
      source.loop = true;
      source.playbackRate.value = rate;
      const filter = ctx.createBiquadFilter();
      filter.type = filterType;
      filter.frequency.value = freq;
      filter.Q.value = q;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      source.connect(filter);
      filter.connect(gain);
      gain.connect(master);
      source.start();
      return { source, filter, gain };
    };

    // 5 continuous motorsport channels!
    this.voices = [
      makeLoop(v8Buf, 0.85, "lowpass", 420, 1.1),      // 0: Deep V8 rumble
      makeLoop(v8Buf, 1.28, "bandpass", 280, 1.7),     // 1: Exhaust bark harmonic
      makeLoop(noiseBuf, 1.0, "bandpass", 520, 0.85),  // 2: Gravel / dirt tire crunch
      makeLoop(noiseBuf, 1.0, "bandpass", 1180, 1.25), // 3: Turquoise river water splash
      makeLoop(noiseBuf, 0.9, "bandpass", 2150, 5.2),  // 4: Turbocharger spool whine
    ];
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.ctx && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(muted ? 0 : 0.62, this.ctx.currentTime, 0.03);
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  suspend(): void {
    if (this.ctx && this.ctx.state === "running") {
      void this.ctx.suspend().catch(() => {});
    }
  }

  private playTone(
    freqStart: number,
    freqEnd: number,
    dur: number,
    vol: number,
    type: OscillatorType = "triangle",
    delay = 0,
  ): void {
    if (!this.ctx || !this.masterGain || this.muted) return;
    if (this.ctx.state !== "running") return;
    this.cueCount++;
    const t0 = this.ctx.currentTime + delay;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(24, freqStart), t0);
    osc.frequency.exponentialRampToValueAtTime(Math.max(24, freqEnd), t0 + dur);
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, vol), t0 + 0.008);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(t0);
    osc.stop(t0 + dur + 0.02);
  }

  private playNoiseBurst(freqStart: number, freqEnd: number, q: number, dur: number, vol: number, delay = 0): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer || this.muted) return;
    if (this.ctx.state !== "running") return;
    this.cueCount++;
    const t0 = this.ctx.currentTime + delay;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const flt = this.ctx.createBiquadFilter();
    flt.type = "bandpass";
    flt.Q.value = q;
    flt.frequency.setValueAtTime(Math.max(60, freqStart), t0);
    flt.frequency.exponentialRampToValueAtTime(Math.max(60, freqEnd), t0 + dur);
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.exponentialRampToValueAtTime(Math.max(0.001, vol), t0 + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    src.connect(flt);
    flt.connect(g);
    g.connect(this.masterGain);
    src.start(t0, Math.random() * 0.8);
    src.stop(t0 + dur + 0.02);
  }

  playSuspensionThump(intensity: number): void {
    if (this.thumpCooldown > 0) return;
    const s = clamp(intensity, 0.15, 1);
    this.thumpCooldown = 0.14;
    // Deep hydraulic bumpstop thump + metallic helical spring creak
    this.playTone(112 + s * 28, 36, 0.22, 0.26 * s, "sine");
    this.playNoiseBurst(440, 140, 1.3, 0.16, 0.18 * s);
    if (s > 0.42) {
      this.playTone(580, 310, 0.14, 0.075 * s, "sawtooth", 0.025);
    }
  }

  playDiffLockClunk(engaged: boolean): void {
    this.playTone(engaged ? 210 : 165, engaged ? 115 : 230, 0.12, 0.16, "square");
    this.playNoiseBurst(920, 420, 2.2, 0.07, 0.11);
  }

  playCheckpointChime(isLapComplete: boolean): void {
    if (isLapComplete) {
      this.playTone(523.25, 523.25, 0.18, 0.14, "triangle", 0);
      this.playTone(659.25, 659.25, 0.2, 0.14, "triangle", 0.09);
      this.playTone(783.99, 783.99, 0.24, 0.16, "triangle", 0.18);
      this.playTone(1046.5, 1046.5, 0.42, 0.18, "triangle", 0.27);
    } else {
      this.playTone(587.33, 587.33, 0.16, 0.12, "triangle", 0);
      this.playTone(880.0, 880.0, 0.26, 0.14, "triangle", 0.08);
    }
  }

  playStuntCombo(mult: number): void {
    const base = 440 + mult * 75;
    this.playTone(base, base * 1.02, 0.14, 0.12, "triangle", 0);
    this.playTone(base * 1.25, base * 1.26, 0.18, 0.13, "triangle", 0.07);
    this.playTone(base * 1.5, base * 1.52, 0.28, 0.14, "sine", 0.14);
  }

  playServiceRepair(): void {
    // Pneumatic wrench zip + bright harmonic recharge chime
    this.playNoiseBurst(1800, 900, 3.0, 0.14, 0.12, 0);
    this.playTone(440, 660, 0.22, 0.13, "triangle", 0.12);
    this.playTone(660, 880, 0.28, 0.14, "triangle", 0.22);
  }

  update(
    dt: number,
    vehicle: VehicleState,
    activePlaying: boolean,
    gravelIntensity: number,
    waterIntensity: number,
  ): void {
    this.thumpCooldown = Math.max(0, this.thumpCooldown - dt);
    if (!this.ctx || !this.masterGain || this.voices.length < 5) return;

    const now = this.ctx.currentTime;
    const isRunning = this.ctx.state === "running" && !this.muted;

    if (isRunning && activePlaying) {
      const rpm = clamp(vehicle.rpm, 0.14, 1.0);
      const turbo = vehicle.turboActive ? 1 : 0;
      const load = clamp(Math.abs(vehicle.accel) / 12 + (vehicle.diffLockActive ? 0.35 : 0), 0, 1);

      // Ch 0: Throaty V8 fundamental
      const v0 = this.voices[0]!;
      const baseRate = 0.62 + rpm * 1.24 + turbo * 0.22;
      v0.source.playbackRate.setTargetAtTime(baseRate, now, 0.05);
      v0.filter.frequency.setTargetAtTime(240 + rpm * 520 + load * 260, now, 0.06);
      v0.gain.gain.setTargetAtTime(0.24 + rpm * 0.18 + load * 0.09, now, 0.05);

      // Ch 1: Mid-range exhaust bark
      const v1 = this.voices[1]!;
      v1.source.playbackRate.setTargetAtTime(baseRate * 1.49, now, 0.05);
      v1.filter.frequency.setTargetAtTime(280 + rpm * 680 + turbo * 240, now, 0.06);
      v1.gain.gain.setTargetAtTime(0.08 + rpm * 0.14 + turbo * 0.09, now, 0.05);

      // Ch 2: Gravel / dirt tire crunch
      const v2 = this.voices[2]!;
      v2.filter.frequency.setTargetAtTime(380 + gravelIntensity * 720, now, 0.07);
      v2.gain.gain.setTargetAtTime(gravelIntensity * 0.19, now, 0.06);

      // Ch 3: Turquoise river ford water splash bed
      const v3 = this.voices[3]!;
      v3.filter.frequency.setTargetAtTime(920 + waterIntensity * 950, now, 0.07);
      v3.gain.gain.setTargetAtTime(waterIntensity * 0.32, now, 0.05);

      // Ch 4: Turbocharger spool whine
      const v4 = this.voices[4]!;
      v4.filter.frequency.setTargetAtTime(1450 + rpm * 1200 + turbo * 950, now, 0.06);
      v4.gain.gain.setTargetAtTime(turbo ? 0.13 : rpm > 0.68 ? 0.035 : 0.004, now, 0.05);

      // Turbo wastegate blowoff whoosh when lifting off turbo!
      if (this.prevTurboActive && !vehicle.turboActive) {
        this.playNoiseBurst(2600, 680, 2.8, 0.24, 0.16);
      }
      this.prevTurboActive = vehicle.turboActive;

      // Subtle exhaust pop on gear upshift!
      if (vehicle.gear > this.prevGear && vehicle.gear > 1) {
        this.playNoiseBurst(340, 110, 1.4, 0.08, 0.09);
      }
      this.prevGear = vehicle.gear;
    } else if (isRunning) {
      // Gentle idle V8 purr on Title Overlook!
      this.voices[0]!.source.playbackRate.setTargetAtTime(0.58, now, 0.08);
      this.voices[0]!.filter.frequency.setTargetAtTime(210, now, 0.08);
      this.voices[0]!.gain.gain.setTargetAtTime(0.11, now, 0.12);
      for (let i = 1; i < 5; i++) {
        this.voices[i]!.gain.gain.setTargetAtTime(0, now, 0.08);
      }
    }

    // Measure live output peak for VoxaGame playtest telemetry
    if (this.analyser && this.analyserBuf && this.ctx.state === "running") {
      this.analyser.getFloatTimeDomainData(this.analyserBuf);
      let peak = 0;
      for (let i = 0; i < this.analyserBuf.length; i++) {
        const a = Math.abs(this.analyserBuf[i]!);
        if (a > peak) peak = a;
      }
      this.outputPeak = Math.max(this.outputPeak * 0.92, peak);
    }
  }

  getTelemetry(): AudioTelemetry {
    const state = this.ctx?.state ?? "uninitialized";
    return {
      audioContextState: state,
      audioUnlocked: state === "running",
      audioCueCount: this.cueCount,
      audioOutputPeak: Number(this.outputPeak.toFixed(4)),
    };
  }
}
