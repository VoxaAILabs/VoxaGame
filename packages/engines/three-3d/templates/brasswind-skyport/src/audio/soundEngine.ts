import type { VehicleMode } from "../types.ts";

export interface AudioTelemetry {
  audioContextState: string;
  audioUnlocked: boolean;
  audioCueCount: number;
  audioOutputPeak: number;
}

/**
 * 100% procedural Web Audio soundscape for Brasswind Skyport:
 * - Pitch-reactive brass propeller chug
 * - Speed reactive sky-wind rush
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

  private disposed = false;
  private muted = false;
  private unlocked = false;
  private cueCount = 0;
  private peakHold = 0;
  private musicTimer = 0.6;
  private musicStep = 0;
  private boostCooldown = 0;
  private freewheelTimer = 0;
  private chugTimer = 0;
  private pendingTimers = new Set<number>();

  private readonly musicScale = [349.23, 392.0, 440.0, 523.25, 587.33, 659.25, 783.99, 880.0];
  private readonly musicPattern = [0, 2, 4, 3, 5, 4, 2, 1, 0, 3, 5, 7, 6, 4, 3, 2];

  private readonly recordingEvents = new EventTarget();

  public onRecordingTapInvalidated(listener: () => void) {
    this.recordingEvents.addEventListener("invalidate", listener, { once: true });
    return () => this.recordingEvents.removeEventListener("invalidate", listener);
  }

  public invalidateRecordingTap(): void {
    this.recordingEvents.dispatchEvent(new Event("invalidate"));
  }

  constructor(private readonly paused: () => boolean = () => false) {}

  public getRecordingTapNode() {
    return !this.disposed && !this.muted && !this.paused() && this.unlocked && this.ctx?.state === "running"
      ? this.analyser : null;
  }

  public unlock(): void {
    if (this.disposed || this.muted || typeof window === "undefined") return;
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
    if (mute) this.invalidateRecordingTap();
    if (this.masterGain && this.ctx) {
      this.masterGain.gain.setTargetAtTime(mute ? 0 : 0.72, this.ctx.currentTime, 0.04);
    }
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  public getAudioContext(): AudioContext | null {
    return this.ctx;
  }

  public suspend(): void {
    this.invalidateRecordingTap();
    if (this.ctx && this.ctx.state === "running") {
      void this.ctx.suspend().catch(() => {});
    }
  }

  public dispose(): void {
    this.disposed = true;
    this.invalidateRecordingTap();
    for (const id of this.pendingTimers) {
      window.clearTimeout(id);
    }
    this.pendingTimers.clear();
    if (this.ctx) {
      if (this.ctx.state !== "closed") {
        void this.ctx.close().catch(() => {});
      }
      this.ctx = null;
    }
    this.masterGain = null;
    this.analyser = null;
    this.engineOsc = null;
    this.engineSubOsc = null;
    this.engineFilter = null;
    this.engineGain = null;
    this.windFilter = null;
    this.windGain = null;
    this.unlocked = false;
  }

  public update(
    dt: number,
    speed: number,
    isBoosting: boolean,
    activePlay: boolean,
    vehicle: VehicleMode = "skiff",
  ): void {
    this.boostCooldown = Math.max(0, this.boostCooldown - dt);

    if (!this.ctx || !this.masterGain) return;
    if (this.ctx.state === "running") this.unlocked = true;

    const now = this.ctx.currentTime;
    const speedNorm = Math.max(0, Math.min(1.6, speed / 24));

    if (this.engineOsc && this.engineSubOsc && this.engineFilter && this.engineGain) {
      if (vehicle === "bike") {
        // Light airy bicycle tone (quiet smooth hum + crisp mechanical freewheel ticks while coasting!)
        this.engineOsc.frequency.setTargetAtTime(76 + speedNorm * 28, now, 0.08);
        this.engineSubOsc.frequency.setTargetAtTime(38, now, 0.08);
        this.engineFilter.frequency.setTargetAtTime(140 + speedNorm * 110, now, 0.08);
        this.engineGain.gain.setTargetAtTime(activePlay ? 0.012 + speedNorm * 0.016 : 0.008, now, 0.09);
        if (activePlay && speed > 2.2 && !this.muted && this.ctx.state === "running") {
          this.freewheelTimer -= dt;
          if (this.freewheelTimer <= 0) {
            this.freewheelTimer = Math.max(0.065, 0.18 - speed * 0.007);
            this.playSoftClick(1850 + (speed % 5) * 90, 0.024);
          }
        }
      } else if (vehicle === "train") {
        // Warm rhythmic steam locomotive boiler thrum + wheel-rail chug cadence!
        const chugRate = 4.2 + speedNorm * 11.5;
        const chugMod = 1 + 0.16 * Math.sin(now * chugRate * Math.PI);
        this.engineOsc.frequency.setTargetAtTime((46 + speedNorm * 26) * chugMod, now, 0.05);
        this.engineSubOsc.frequency.setTargetAtTime(24 + speedNorm * 13, now, 0.06);
        this.engineFilter.frequency.setTargetAtTime(165 + speedNorm * 240 + (isBoosting ? 160 : 0), now, 0.07);
        this.engineGain.gain.setTargetAtTime(activePlay ? 0.062 + speedNorm * 0.048 : 0.018, now, 0.08);
        if (activePlay && speed > 1.8 && !this.muted && this.ctx.state === "running") {
          this.chugTimer -= dt;
          if (this.chugTimer <= 0) {
            this.chugTimer = Math.max(0.11, 0.42 - speed * 0.014);
            this.playSteamChug(0.05 + speedNorm * 0.04);
          }
        }
      } else {
        const baseHz = activePlay ? 54 + speedNorm * 42 + (isBoosting ? 24 : 0) : 44;
        const chugMod = 1 + 0.08 * Math.sin(now * (14 + speedNorm * 16));
        this.engineOsc.frequency.setTargetAtTime(baseHz * chugMod, now, 0.06);
        this.engineSubOsc.frequency.setTargetAtTime(baseHz * 0.5, now, 0.06);
        this.engineFilter.frequency.setTargetAtTime(activePlay ? 185 + speedNorm * 230 + (isBoosting ? 210 : 0) : 130, now, 0.08);
        const targetEngineGain = activePlay ? 0.065 + speedNorm * 0.045 + (isBoosting ? 0.035 : 0) : 0.018;
        this.engineGain.gain.setTargetAtTime(targetEngineGain, now, 0.08);
      }
    }

    if (this.windFilter && this.windGain) {
      const targetWindHz = 360 + speedNorm * 580 + (isBoosting ? 340 : 0);
      const targetWindGain = activePlay
        ? (vehicle === "bike" ? 0.022 : 0.035) + speedNorm * 0.065 + (isBoosting ? 0.05 : 0)
        : 0.015;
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

  public playScenicVistaChime(): void {
    this.unlock();
    this.registerCue(0.36);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    const root = 587.33; // Warm resonant D5 chime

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

  public playDeliveryFireworks(isBullseye = false): void {
    this.unlock();
    this.registerCue(isBullseye ? 0.52 : 0.45);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;

    // 1. Warm bronze harbor bell toll (metallic inharmonic partials)
    for (const [freq, amp, dur] of [
      [isBullseye ? 493.88 : 440, 0.2, 1.55],
      [isBullseye ? 987.77 : 882, 0.11, 1.05],
      [1318, 0.07, 0.72],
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
    const chord = isBullseye ? [523.25, 659.25, 783.99, 1046.5, 1318.5] : [523.25, 659.25, 783.99, 1046.5];
    chord.forEach((f, i) => {
      const id = window.setTimeout(() => {
        this.pendingTimers.delete(id);
        this.playMusicBoxNote(f, 0.115, 0.76);
      }, 75 + i * 65);
      this.pendingTimers.add(id);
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

  public playScrape(impactSpeed = 8): void {
    this.unlock();
    const intensity = Math.max(0.35, Math.min(1.2, impactSpeed / 14));
    this.registerCue(0.24 * intensity);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;

    // Metallic brass hull clang partial
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(295, now);
    osc.frequency.exponentialRampToValueAtTime(128, now + 0.16);
    g.gain.setValueAtTime(0.16 * intensity, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.22);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.24);

    // Filtered metallic friction scrape against stonework
    if (this.noiseBuffer) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      const bp = this.ctx.createBiquadFilter();
      bp.type = "bandpass";
      bp.frequency.setValueAtTime(1450, now);
      bp.frequency.exponentialRampToValueAtTime(640, now + 0.24);
      bp.Q.value = 3.2;
      const ng = this.ctx.createGain();
      ng.gain.setValueAtTime(0.0001, now);
      ng.gain.linearRampToValueAtTime(0.18 * intensity, now + 0.02);
      ng.gain.exponentialRampToValueAtTime(0.0001, now + 0.25);
      src.connect(bp);
      bp.connect(ng);
      ng.connect(this.masterGain);
      src.start(now);
      src.stop(now + 0.27);
    }
  }

  public playUiClick(): void {
    this.unlock();
    this.registerCue(0.14);
    if (!this.ctx || !this.masterGain || this.muted) return;
    this.playMusicBoxNote(659.25, 0.075, 0.18);
  }

  private playSoftClick(freq: number, amp: number): void {
    if (!this.ctx || !this.masterGain) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(freq, now);
    g.gain.setValueAtTime(amp, now);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.025);
    osc.connect(g);
    g.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.03);
  }

  private playSteamChug(amp: number): void {
    if (!this.ctx || !this.masterGain || !this.noiseBuffer) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(680, now);
    bp.Q.value = 1.6;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(amp, now + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.11);
    src.connect(bp);
    bp.connect(g);
    g.connect(this.masterGain);
    src.start(now);
    src.stop(now + 0.13);
  }

  public playBikeBell(): void {
    this.unlock();
    this.registerCue(0.38);
    if (!this.ctx || !this.masterGain || this.muted) return;
    // Sparkling vintage double brass bicycle bell ("ding-ding!")
    for (const delay of [0, 0.13]) {
      const now = this.ctx.currentTime + delay;
      for (const [f, a] of [[1567.98, 0.18], [3148, 0.09], [4690, 0.04]] as const) {
        const osc = this.ctx.createOscillator();
        const g = this.ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(f, now);
        g.gain.setValueAtTime(0.0001, now);
        g.gain.linearRampToValueAtTime(a, now + 0.008);
        g.gain.exponentialRampToValueAtTime(0.0001, now + 0.55);
        osc.connect(g);
        g.connect(this.masterGain);
        osc.start(now);
        osc.stop(now + 0.58);
      }
    }
  }

  public playWingOpen(): void {
    this.unlock();
    this.registerCue(0.32);
    if (!this.ctx || !this.masterGain || !this.noiseBuffer || this.muted) return;
    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const bp = this.ctx.createBiquadFilter();
    bp.type = "bandpass";
    bp.frequency.setValueAtTime(420, now);
    bp.frequency.exponentialRampToValueAtTime(1480, now + 0.24);
    bp.Q.value = 1.2;
    const g = this.ctx.createGain();
    g.gain.setValueAtTime(0.0001, now);
    g.gain.linearRampToValueAtTime(0.22, now + 0.04);
    g.gain.exponentialRampToValueAtTime(0.0001, now + 0.34);
    src.connect(bp);
    bp.connect(g);
    g.connect(this.masterGain);
    src.start(now);
    src.stop(now + 0.36);
    this.playMusicBoxNote(783.99, 0.08, 0.32);
  }

  public playTrainWhistle(): void {
    this.unlock();
    this.registerCue(0.46);
    if (!this.ctx || !this.masterGain || this.muted) return;
    const now = this.ctx.currentTime;
    // Rich warm dual-tone brass steam locomotive whistle (D5 + F#5 + A5)
    for (const [f, amp] of [[587.33, 0.14], [739.99, 0.11], [880.0, 0.08]] as const) {
      const osc = this.ctx.createOscillator();
      const filt = this.ctx.createBiquadFilter();
      filt.type = "lowpass";
      filt.frequency.value = 1850;
      const g = this.ctx.createGain();
      osc.type = "triangle";
      osc.frequency.setValueAtTime(f * 0.96, now);
      osc.frequency.exponentialRampToValueAtTime(f, now + 0.08);
      osc.frequency.setValueAtTime(f, now + 0.56);
      osc.frequency.exponentialRampToValueAtTime(f * 0.94, now + 0.78);
      g.gain.setValueAtTime(0.0001, now);
      g.gain.linearRampToValueAtTime(amp, now + 0.06);
      g.gain.setValueAtTime(amp, now + 0.55);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.82);
      osc.connect(filt);
      filt.connect(g);
      g.connect(this.masterGain);
      osc.start(now);
      osc.stop(now + 0.86);
    }
    this.playSteamChug(0.16);
  }

  public playVehicleSwitch(): void {
    this.unlock();
    this.registerCue(0.32);
    if (!this.ctx || !this.masterGain || this.muted) return;
    this.playSteamChug(0.14);
    this.playMusicBoxNote(523.25, 0.09, 0.25);
    const id = window.setTimeout(() => {
      this.pendingTimers.delete(id);
      this.playMusicBoxNote(783.99, 0.1, 0.35);
    }, 75);
    this.pendingTimers.add(id);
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
