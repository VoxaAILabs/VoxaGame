export interface AudioTelemetry {
  audioContextState: string;
  audioUnlocked: boolean;
  audioCueCount: number;
  audioOutputPeak: number;
}

/**
 * 100% procedural Web Audio soundscape for Brasswind Skyport:
 * - Pitch-reactive brass propeller chug
 * - Speed & thermal reactive sky-wind rush
 * - Cozy skyport Lydian music-box harmony
 * - Crisp steam-whistle combo escalations, brass harbor bells & firework bursts
 */
export class SkyportSoundEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserBuf = new Float32Array(256);

  private engineOsc: OscillatorNode | null = null;
  private engineSubOsc: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;

  private windFilter: BiquadFilterNode | null = null;
  private windGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private muted = false;
  private unlocked = false;
  private cueCount = 0;
  private peakHold = 0;
  private musicTimer = 0.6;
  private musicStep = 0;
  private thermalCooldown = 0;
  private boostCooldown = 0;

  private readonly musicScale = [349.23, 392.0, 440.0, 523.25, 587.33, 659.25, 783.99, 880.0];
  private readonly musicPattern = [0, 2, 4, 3, 5, 4, 2, 1, 0, 3, 5, 7, 6, 4, 3, 2];

  public unlock(): void {
    if (typeof window === "undefined") return;
    if (!this.ctx) {
      const AudioCtor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtor) return;
      try {
        const ctx = new AudioCtor();
        this.ctx = ctx;

        const comp = ctx.createDynamicsCompressor();
        comp.threshold.value = -14;
        comp.ratio.value = 4;

        const master = ctx.createGain();
        master.gain.value = this.muted ? 0 : 0.72;
        this.masterGain = master;

        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        this.analyser = analyser;

        comp.connect(master);
        master.connect(analyser);
        analyser.connect(ctx.destination);

        // Create shared filtered white-pink noise buffer (2s looping)
        const len = Math.floor(ctx.sampleRate * 2);
        const buf = ctx.createBuffer(1, len, ctx.sampleRate);
        const ch = buf.getChannelData(0);
        let b0 = 0;
        let b1 = 0;
        let b2 = 0;
        for (let i = 0; i < len; i++) {
          const white = Math.random() * 2 - 1;
          b0 = 0.997 * b0 + white * 0.029;
          b1 = 0.985 * b1 + white * 0.032;
          b2 = 0.95 * b2 + white * 0.048;
          ch[i] = Math.max(-1, Math.min(1, (b0 + b1 + b2 + white * 0.14) * 0.9));
        }
        this.noiseBuffer = buf;

        // Continuous Layer 1: Warm brass propeller & airship chug
        const engineOsc = ctx.createOscillator();
        engineOsc.type = "sawtooth";
        engineOsc.frequency.value = 62;
        const engineSub = ctx.createOscillator();
        engineSub.type = "triangle";
        engineSub.frequency.value = 31;
        const engineFilter = ctx.createBiquadFilter();
        engineFilter.type = "lowpass";
        engineFilter.frequency.value = 220;
        engineFilter.Q.value = 1.6;
        const engineGain = ctx.createGain();
        engineGain.gain.value = 0.0001;

        engineOsc.connect(engineFilter);
        engineSub.connect(engineFilter);
        engineFilter.connect(engineGain);
        engineGain.connect(comp);
        engineOsc.start();
        engineSub.start();

        this.engineOsc = engineOsc;
        this.engineSubOsc = engineSub;
        this.engineFilter = engineFilter;
        this.engineGain = engineGain;

        // Continuous Layer 2: Altitude sky-wind rush
        const windSrc = ctx.createBufferSource();
        windSrc.buffer = buf;
        windSrc.loop = true;
        const windFilter = ctx.createBiquadFilter();
        windFilter.type = "bandpass";
        windFilter.frequency.value = 420;
        windFilter.Q.value = 0.85;
        const windGain = ctx.createGain();
        windGain.gain.value = 0.0001;

        windSrc.connect(windFilter);
        windFilter.connect(windGain);
        windGain.connect(comp);
        windSrc.start();

        this.windFilter = windFilter;
        this.windGain = windGain;
      } catch {
        return;
      }
    }

    if (this.ctx && this.ctx.state === "suspended") {
      void this.ctx.resume().then(() => {
        this.unlocked = this.ctx?.state === "running";
      }).catch(() => {});
    }
    this.unlocked = this.ctx?.state === "running";
  }

  public isMuted(): boolean {
    return this.muted;
  }

  public setMuted(mute: boolean): void {
    this.muted = mute;
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(mute ? 0 : 0.72, this.ctx.currentTime, 0.04);
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  public suspend(): void {
    if (this.ctx && this.ctx.state === "running") {
      void this.ctx.suspend().catch(() => {});
    }
  }

  public update(dt: number, speed: number, isBoosting: boolean, inThermal: boolean, activePlay: boolean): void {
    this.thermalCooldown = Math.max(0, this.thermalCooldown - dt);
    this.boostCooldown = Math.max(0, this.boostCooldown - dt);

    if (!this.ctx || !this.masterGain) return;
    if (this.ctx.state === "running") this.unlocked = true;

    const now = this.ctx.currentTime;
    const speedNorm = Math.max(0, Math.min(1.6, speed / 26));

    if (this.engineOsc && this.engineSubOsc && this.engineFilter && this.engineGain) {
      const baseHz = activePlay ? 54 + speedNorm * 42 + (isBoosting ? 24 : 0) : 44;
      const chugMod = 1 + 0.08 * Math.sin(now * (14 + speedNorm * 16));
      this.engineOsc.frequency.setTargetAtTime(baseHz * chugMod, now, 0.06);
      this.engineSubOsc.frequency.setTargetAtTime(baseHz * 0.5, now, 0.06);
      this.engineFilter.frequency.setTargetAtTime(activePlay ? 185 + speedNorm * 230 + (isBoosting ? 210 : 0) : 130, now, 0.08);
      const targetEngineGain = activePlay ? 0.065 + speedNorm * 0.045 + (isBoosting ? 0.035 : 0) : 0.018;
      this.engineGain.gain.setTargetAtTime(targetEngineGain, now, 0.08);
    }

    if (this.windFilter && this.windGain) {
      const targetWindHz = 360 + speedNorm * 580 + (inThermal ? 420 : 0) + (isBoosting ? 340 : 0);
      const targetWindGain = activePlay ? 0.035 + speedNorm * 0.075 + (inThermal ? 0.06 : 0) + (isBoosting ? 0.05 : 0) : 0.015;
      this.windFilter.frequency.setTargetAtTime(targetWindHz, now, 0.09);
      this.windGain.gain.setTargetAtTime(targetWindGain, now, 0.09);
    }

    // Subtle cozy skyport music-box arpeggio during flight
    if (activePlay && !this.muted && this.ctx.state === "running") {
      this.musicTimer -= dt;
      if (this.musicTimer <= 0) {
        this.musicTimer = 0.68;
        const noteIdx = this.musicPattern[this.musicStep % this.musicPattern.length]!;
        this.musicStep++;
        const freq = this.musicScale[noteIdx]!;
        this.playMusicBoxNote(freq, 0.042, 1.35);
      }
    }

    // Sample real-time output amplitude via AnalyserNode
    if (this.analyser) {
      this.analyser.getFloatTimeDomainData(this.analyserBuf);
      let instantPeak = 0;
      for (let i = 0; i < this.analyserBuf.length; i++) {
        const a = Math.abs(this.analyserBuf[i]!);
        if (a > instantPeak) instantPeak = a;
      }
      this.peakHold = Math.max(instantPeak, this.peakHold * Math.exp(-0.9 * dt));
    }
  }

  private playMusicBoxNote(freq: number, vol: number, dur: number): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const harm = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(freq, now);
    harm.type = "triangle";
    harm.frequency.setValueAtTime(freq * 2.003, now);
    const harmGain = this.ctx.createGain();
    harmGain.gain.setValueAtTime(0.24, now);

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(vol, now + 0.014);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

    osc.connect(gain);
    harm.connect(harmGain);
    harmGain.connect(gain);
    gain.connect(this.masterGain);

    osc.start(now);
    harm.start(now);
    osc.stop(now + dur + 0.04);
    harm.stop(now + dur + 0.04);
  }

  private registerCue(boostPeak = 0.25): void {
    this.cueCount++;
    if (!this.muted) this.peakHold = Math.max(this.peakHold, boostPeak);
  }

  public playGearRing(combo: number): void {
    this.unlock();
    this.registerCue(0.36);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const step = Math.min(5, Math.max(1, combo)) - 1;
    const root = 523.25 * Math.pow(1.12246, step * 2);

    // Dual-partial steam-whistle harmonic + crisp brass chime
    for (const [mult, amp, dur] of [
      [1, 0.16, 0.42],
      [1.5, 0.11, 0.36],
      [2.0, 0.08, 0.28],
    ] as const) {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = mult === 1 ? "triangle" : "sine";
      osc.frequency.setValueAtTime(root * mult * 0.92, now);
      osc.frequency.exponentialRampToValueAtTime(root * mult, now + 0.06);
      gain.gain.setValueAtTime(0.0001, now);
      gain.gain.linearRampToValueAtTime(amp, now + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.connect(gain);
      gain.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + dur + 0.05);
    }
  }

  public playBoost(): void {
    if (this.boostCooldown > 0) return;
    this.boostCooldown = 0.65;
    this.unlock();
    this.registerCue(0.32);
    if (!this.ctx || !this.masterGain || !this.noiseBuffer || this.muted) return;
    const now = this.ctx.currentTime;

    // Pressurized brass steam hiss burst
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = "bandpass";
    filter.frequency.setValueAtTime(1600, now);
    filter.frequency.exponentialRampToValueAtTime(520, now + 0.45);
    filter.Q.value = 1.4;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(0.24, now + 0.03);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.48);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(this.masterGain);
    src.start(now);
    src.stop(now + 0.5);
  }

  public playThermal(): void {
    if (this.thermalCooldown > 0) return;
    this.thermalCooldown = 1.4;
    this.unlock();
    this.registerCue(0.24);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const notes = [587.33, 739.99, 880.0, 1174.66];
    notes.forEach((f, idx) => {
      window.setTimeout(() => this.playMusicBoxNote(f, 0.075, 0.65), idx * 55);
    });
  }

  public playParcelDrop(): void {
    this.unlock();
    this.registerCue(0.28);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(340, now);
    osc.frequency.exponentialRampToValueAtTime(150, now + 0.14);
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.16);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.18);
  }

  public playDeliveryFireworks(): void {
    this.unlock();
    this.registerCue(0.45);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;

    // 1. Warm bronze harbor bell toll (metallic inharmonic partials)
    for (const [freq, amp, dur] of [
      [440, 0.18, 1.45],
      [882, 0.1, 0.95],
      [1318, 0.06, 0.65],
    ] as const) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(amp, now + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, now + dur);
      osc.connect(g);
      g.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + dur + 0.04);
    }

    // 2. Joyful celebratory major-chord flourish
    [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => {
      window.setTimeout(() => this.playMusicBoxNote(f, 0.11, 0.72), 80 + i * 70);
    });

    // 3. Crisp double firework crackle/pop
    if (this.noiseBuffer) {
      for (const delay of [0.12, 0.28]) {
        const src = this.ctx.createBufferSource();
        src.buffer = this.noiseBuffer;
        const bp = this.ctx.createBiquadFilter();
        bp.type = "highpass";
        bp.frequency.setValueAtTime(1200, now + delay);
        const g = this.ctx.createGain();
        g.gain.setValueAtTime(0.0001, now + delay);
        g.gain.linearRampToValueAtTime(0.22, now + delay + 0.012);
        g.gain.exponentialRampToValueAtTime(0.0001, now + delay + 0.24);
        src.connect(bp);
        bp.connect(g);
        g.connect(this.masterGain);
        src.start(now + delay);
        src.stop(now + delay + 0.26);
      }
    }
  }

  public playBump(): void {
    this.unlock();
    this.registerCue(0.22);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "sine";
    osc.frequency.setValueAtTime(165, now);
    osc.frequency.exponentialRampToValueAtTime(62, now + 0.18);
    g.gain.setValueAtTime(0.22, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.22);
  }

  public playUiClick(): void {
    this.unlock();
    this.registerCue(0.14);
    if (!this.ctx || !this.masterGain || this.muted) return;
    this.playMusicBoxNote(659.25, 0.075, 0.18);
  }

  public getTelemetry(): AudioTelemetry {
    return {
      audioContextState: this.ctx?.state ?? "uninitialized",
      audioUnlocked: this.unlocked,
      audioCueCount: this.cueCount,
      audioOutputPeak: Math.round(this.peakHold * 1000) / 1000,
    };
  }
}
