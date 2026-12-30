import type { StageDirectEditBridge } from "@pressmake/game-sdk";
import { capacity, parcels } from "./breaker";
import type { Pool } from "./sea";
import type { Ocean } from "./sea";
import * as T from "three/webgpu";
import { Drive, dt, clamp, swell, column } from "./physics";
import { random } from "./coast";
const V = T.Vector3;
export class Spindrift {
  rng = random(91);
  live: {
    p: T.Vector3;
    v: T.Vector3;
    r: number;
    life: number;
    dust: boolean;
    crown: boolean;
    kind: number;
    age: number;
    seed: number;
  }[] = [];
  drops: ReturnType<typeof parcels>;
  clouds: ReturnType<typeof parcels>;
  impact = 0;
  emitted = 0;
  returned = 0;
  // A second, independent population for the bow sheet. It reads wheel
  // velocity only, and never changes the solver, primary RNG or return wakes.
  private bow: { p: T.Vector3; v: T.Vector3; age: number; r: number; seed: number }[] = [];
  private fanRng = random(2947);
  private readonly translation = new V();
  constructor(
    private ocean: Ocean,
    pool: Pool,
    sky: T.Texture,
    maps: Record<string, T.Texture>,
  ) {
    this.drops = parcels(ocean, pool, sky, maps, false);
    this.clouds = parcels(ocean, pool, sky, maps, true);
  }
  reset() {
    this.rng = random(91);
    this.fanRng = random(2947);
    this.bow.length = 0;
    this.live.length = this.impact = this.emitted = this.returned = 0;
  }
  tick(d: Drive, returning: T.Vector3[], delta: number) {
    if (delta <= 0) return;
    const dt = Math.min(delta, 0.05);
    this.translation.copy(d.car.v);
    const rng = this.rng;
    const spray = this.fanRng;
    for (let i = this.bow.length - 1; i >= 0; i--) {
      const b = this.bow[i];
      b.age += dt;
      b.v.multiplyScalar(Math.exp(-dt * (0.36 + 0.0018 / b.r)));
      b.v.y -= 9.81 * dt;
      b.p.addScaledVector(b.v, dt);
      if (b.age > 0.68 || b.p.y < -0.13) {
        this.bow[i] = this.bow[this.bow.length - 1];
        this.bow.pop();
      }
    }
    const spawn = (
      p: T.Vector3,
      v: T.Vector3,
      r: number,
      dust = false,
      crown = false,
      kind = r < 0.00212 ? 2 : 0,
      age = 1,
      seed = 0.5,
    ) => {
      if (this.live.length < capacity) {
        this.live.push({ p, v, r, life: 0, dust, crown, kind, age, seed });
        this.emitted++;
      }
    };
    for (const w of d.wheels) {
      if (w.z > 0 && w.ground > 0.01 && w.depth < 0.055 && w.load > 50 && Math.abs(d.speed) > 4) {
        const slip = clamp(w.slip + 0.023 * Math.abs(d.speed));
        for (let j = 0; j < Math.floor(4.8 * slip * dt * 120 + rng()); j++) {
          const p = w.center.clone();
          p.y = w.ground + 0.062;
          const v = new V(
            Math.sign(w.x) * rng() * 2.15,
            0.32 + rng() ** 2 * 2.55,
            d.speed * (rng() * 0.51 - 0.18),
          ).applyQuaternion(d.car.q);
          spawn(p, v, rng() < 0.57 ? 0.0018 : 0.013 + rng() * 0.017, true);
        }
      }
      // Resolve the two water intersections of the loaded tread in its steered
      // wheel plane. Launch outside the shoulder, never from the axle centre.
      const speed = Math.abs(d.speed),
        tread = Math.abs(w.omega) * 0.42;
      const sign = Math.sign(d.speed) || 1,
        side = Math.sign(w.x),
        leading = w.z * sign < 0;
      const inland = w.ground > 1;
      const wet = clamp((w.depth - 0.032) / 0.24),
        rate = wet * clamp((speed * 0.77 + tread * 0.23 - 1.22) / 3.5);
      if (rate <= 0) continue;
      const yaw = w.z < 0 ? d.steering : 0;
      const forward = new V(-Math.sin(yaw), 0, -Math.cos(yaw))
        .applyQuaternion(d.car.q)
        .setY(0)
        .normalize()
        .multiplyScalar(sign);
      const outer = new V(-forward.z, 0, forward.x).multiplyScalar(sign * side);
      const jet = clamp(0.62 * speed + 0.19 * tread, 1.42, 7.36) * (0.74 + 0.26 * wet);
      const waterAt = (x: number, z: number) => (inland ? w.ground + w.depth : swell(x, z, d.time));
      const depthAtHub = waterAt(w.center.x, w.center.z) - w.center.y;
      const cut = Math.sqrt(Math.max(0.014, 0.42 ** 2 - depthAtHub ** 2));
      if (leading && !inland && speed > 3.7 && w.depth > 0.12) {
        const pressure = clamp((speed - 3.7) / 1.6) * clamp((w.depth - 0.12) / 0.15);
        const packets = Math.floor(490 * dt * pressure + spray());
        for (let j = 0; j < packets && this.bow.length < 5150; j++) {
          const t = ((j + spray()) * dt) / packets;
          const pulse =
            0.72 + 0.17 * Math.sin(18 * (d.time - t) + side * 2) + 0.126 * Math.sin(38 * (d.time - t) - side);
          const base = w.center
            .clone()
            .addScaledVector(outer, 0.09 + 0.1 * spray())
            .addScaledVector(forward, cut + 0.13 + 0.22 * spray())
            .addScaledVector(d.car.v, -t);
          base.y = waterAt(base.x, base.z) + 0.058;
          const lift = Math.min(6.15, speed * 1.04) * pulse * (0.56 + 0.46 * spray());
          const push = (1.45 + 2.5 * spray()) * pulse;
          const along = speed * (0.82 + 0.27 * spray());
          for (let k = 0; k < 9; k++) {
            const u = k / 9,
              seed = spray();
            const v = forward
              .clone()
              .multiplyScalar(along + 0.36 * (seed - 0.5))
              .addScaledVector(outer, push + u * 0.73 + spray() * 0.23);
            v.y = lift * (1.16 - u * 0.74) + spray() * 0.33;
            this.bow.push({
              p: base.clone().addScaledVector(v, t),
              v,
              age: t,
              r: 0.00061 + 0.00262 * seed ** 2.7,
              seed,
            });
          }
        }
      }
      const count = Math.floor((leading ? 16.7 : 8.55) * rate * dt * 120 + rng());
      for (let i = 0; i < count; i++) {
        const nose = leading && rng() < 0.111;
        const front = !nose && rng() < (leading ? 0.68 : 0.36);
        const edge = front ? 1 : -1;
        const origin = w.center
          .clone()
          .addScaledVector(outer, 0.115 + 0.051 * rng())
          .addScaledVector(forward, edge * (cut + 0.01 + 0.064 * rng()));
        if (nose)
          origin
            .set(side * (0.31 + 0.66 * rng()), 0, -sign * (2.31 + 0.047 * rng()))
            .applyQuaternion(d.car.q)
            .add(d.car.p);
        const y = waterAt(origin.x, origin.z);
        origin.y = y + (nose ? 0.038 : 0.015);
        // Coherent packets inherit neighbouring portions of a rotating
        // shoulder's velocity. Younger, thicker roots shear into filaments.
        const phase = d.time * 23 + w.x * 4.7 + edge * 1.42;
        const fan = 0.78 + 0.17 * Math.sin(phase) + 0.09 * Math.sin(phase * 2.76);
        const radial = jet * (0.26 + 0.485 * rng()) * fan * (nose ? 0.65 : 1);
        const lift = jet * (0.269 + 0.475 * rng() ** 1.71) * (0.35 + 0.74 * fan) * (nose ? 0.62 : 1);
        const along = front
          ? speed * (0.79 + 0.36 * rng())
          : nose
            ? speed * (1.01 + 0.08 * rng())
            : speed * (0.18 + 0.4 * rng());
        const vel = outer.clone().multiplyScalar(radial).addScaledVector(forward, along).setY(lift);
        const frameFraction = rng();
        origin.addScaledVector(d.car.v, -dt * frameFraction);
        const sw = 1 + Math.sin(phase * 1.7) * 0.23;
        const radius = (0.0043 + 0.0093 * rng() ** 1.6) * sw * (nose ? 0.59 : 1);
        if (!inland && rng() < 0.83) {
          // Linked thick base, intentionally short-lived. A packet separates
          // into stretched volumes, not a mesh spanning neighbouring packets.
          const n = 2 + Math.floor(rng() * 3);
          for (let j = 0; j < n; j++) {
            const f = j / n;
            const v = vel
              .clone()
              .addScaledVector(outer, f * jet * 0.075)
              .addScaledVector(forward, (rng() - 0.5) * 0.22);
            v.y *= 1 - 0.61 * f;
            const pos = origin.clone().addScaledVector(outer, 0.044 * f);
            spawn(pos, v, radius * (1 - 0.43 * f), false, false, 1, frameFraction, rng());
          }
        }
        const number = 1 + Math.floor(3 * rng());
        for (let j = 0; j < number; j++) {
          const v = vel
            .clone()
            .addScaledVector(outer, (rng() - 0.2) * 0.78)
            .addScaledVector(forward, (rng() - 0.6) * 0.59);
          v.y = Math.min(3.53, v.y * (0.73 + 0.56 * rng()) + 0.17 * rng());
          spawn(origin.clone(), v, 0.00081 + 0.0039 * rng() ** 3.25, false, false, 0, frameFraction, rng());
        }
        if (!front && !nose && rng() < 0.51) {
          const v = vel.clone().addScaledVector(outer, 0.36).multiplyScalar(0.83);
          v.y = Math.min(2.51, v.y + 0.25);
          spawn(origin.clone(), v, 0.0016, false, false, 2, frameFraction, rng());
        }
      }
    }
    if (d.impact > 0 && this.impact === 0) {
      for (let i = 0; i < 1400 * d.impact; i++) {
        const a = rng() * Math.PI * 2,
          speed = 0.57 + rng() * 2.68;
        const v = new V(Math.cos(a), 0, Math.sin(a)),
          p = v
            .clone()
            .multiplyScalar(0.11 + rng() * 0.12)
            .add(d.splash);
        p.y = swell(p.x, p.z, d.time);
        v.multiplyScalar(speed);
        v.y =
          1.19 + rng() ** 1.12 * (4.31 + 0.85 * Math.sin(a * 3.3) + 0.43 * Math.cos(a * 5.9)) - speed * 0.3;
        spawn(p, v, 0.0016 + rng() ** 2 * 0.0069, false, true);
      }
    }
    this.impact = d.impact;
    for (let i = this.live.length - 1; i >= 0; i--) {
      const o = this.live[i];
      const mist = o.kind === 2,
        root = o.kind === 1,
        step = o.age * dt;
      o.age = 1;
      const swirl = Math.sin(6.4 * o.p.z + 4.6 * o.p.y + 7 * d.time);
      o.v.x += step * (mist ? 3.4 + 3.1 * swirl : 0.47);
      if (mist) {
        o.v.z += step * (2.89 * Math.cos(o.p.x * 5.4 - 4.7 * d.time) - 1.1);
        o.v.y += step * (1.74 * swirl + 0.72);
      }
      o.v.y -= (mist ? (o.dust ? 2.27 : 5.42) : 9.81) * step;
      o.v.multiplyScalar(Math.exp(-step * (mist ? 2.65 : root ? 0.86 : 0.33 + 0.0017 / o.r)));
      o.life += step;
      o.p.addScaledVector(o.v, step);
      const surface =
        o.dust || o.p.y > 1 ? d.terrainY(o.p.x, o.p.z) + column(o.p.x, o.p.z) : swell(o.p.x, o.p.z, d.time);
      const hits = o.v.y < 0 && o.p.y < surface - (mist ? 0.087 : 0.018);
      if (o.life > (root ? 0.203 : mist ? 0.88 : 0.99) || hits) {
        if (hits && !o.dust && !mist && o.r > 0.0037 && d.terrainY(o.p.x, o.p.z) < 0) {
          returning.push(o.p);
          this.returned++;
        }
        this.live[i] = this.live[this.live.length - 1];
        this.live.pop();
      }
    }
  }
  pose(_camera: T.PerspectiveCamera) {
    const frame = new T.Object3D(),
      axis = new V(0, 1, 0),
      dir = new V();
    this.drops.count = this.clouds.count = 0;
    for (const o of this.live) {
      const mist = o.kind === 2,
        root = o.kind === 1,
        mesh = mist ? this.clouds : this.drops;
      const age = o.life;
      const decay = root ? clamp(1 - age / (0.114 + o.seed * 0.088)) : clamp(1 - age * (mist ? 1.39 : 1.31));
      if (!decay) continue;
      const r = mist
        ? 0.068 + age * (0.19 + 0.19 * o.seed)
        : o.r * (root ? 0.49 + 0.67 * decay : o.crown ? 1.31 : 1);
      const alpha =
        (mist ? (o.dust ? 0.05 : 0.0105) : o.dust ? 0.275 : root ? 0.61 : 0.51 + 0.4 * o.seed) *
        clamp(age * (root ? 187 : mist ? 9 : 65)) *
        decay *
        (root ? clamp(1.19 - o.p.y * 2.11) : 1);
      dir.copy(o.v);
      if (!o.dust && !o.crown) dir.addScaledVector(this.translation, -1);
      const len = mist
        ? r * 1.22
        : root
          ? r + Math.min(0.071, dir.length() * (0.007 + o.seed * 0.023)) * decay
          : r + Math.min(0.036, dir.length() * (0.00028 + 0.0062 * o.seed ** 3)) * clamp(1 - age * 2.21);
      frame.position.copy(o.p);
      frame.quaternion.setFromUnitVectors(axis, dir.normalize());
      frame.scale.set(r, len, r * (0.64 + 0.55 * o.seed));
      frame.updateMatrix();
      const i = mesh.count++;
      mesh.setMatrixAt(i, frame.matrix);
      mesh.geometry.getAttribute("parcel").setXYZW(i, alpha, Number(o.dust), o.seed, Number(root));
    }
    for (const b of this.bow) {
      const mesh = this.drops;
      if (mesh.count >= capacity) break;
      const a = clamp(1 - b.age / 0.68);
      dir.copy(b.v).addScaledVector(this.translation, -0.83);
      const length = b.r + Math.min(0.064, dir.length() * (0.0039 + 0.0097 * b.seed * b.seed)) * Math.sqrt(a);
      frame.position.copy(b.p);
      frame.quaternion.setFromUnitVectors(axis, dir.normalize());
      frame.scale.set(b.r, length, 0.78 * b.r);
      frame.updateMatrix();
      if (b.seed < 0.25 && this.clouds.count < capacity) {
        const r = 0.036 + b.age * 0.177;
        frame.scale.set(r, 1.23 * r, 0.77 * r);
        frame.updateMatrix();
        const k = this.clouds.count++;
        this.clouds.setMatrixAt(k, frame.matrix);
        this.clouds.geometry.getAttribute("parcel").setXYZW(k, 0.029 * a * a, 0, b.seed, 0);
        frame.scale.set(b.r, length, 0.78 * b.r);
        frame.updateMatrix();
      }
      const i = mesh.count++;
      mesh.setMatrixAt(i, frame.matrix);
      mesh.geometry.getAttribute("parcel").setXYZW(i, (0.27 + 0.34 * b.seed) * a, 0, b.seed, -0.66); // Negative W identifies the bow sheet.
    }
    for (const m of [this.drops, this.clouds]) {
      m.visible = m.count > 0;
      if (!m.count) continue;
      const a = m.geometry.getAttribute("parcel") as T.InstancedBufferAttribute;
      for (const attr of [a, m.instanceMatrix]) {
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, attr.itemSize * m.count);
        attr.needsUpdate = true;
      }
    }
  }
}
export class Sound implements StageDirectEditBridge.RecordingAudioSource {
  context?: AudioContext;
  master?: GainNode;
  brook?: StereoPannerNode;
  bands: GainNode[] = [];
  tones: OscillatorNode[] = [];
  muted = true;
  analyser?: AnalyserNode;
  samples = new Float32Array(1024);
  cues = 0;
  previousThrottle = 0;
  previousBrake = false;
  peak = 0;
  delta = 0;
  private readonly recordingEvents = new EventTarget();
  isMuted() {
    return this.muted;
  }
  getRecordingTapNode() {
    // The analyser sits between the mute gain and the speakers.
    return !this.muted && this.context?.state === "running" ? this.analyser ?? null : null;
  }
  onRecordingTapInvalidated(listener: () => void) {
    this.recordingEvents.addEventListener("invalidate", listener, { once: true });
    return () => this.recordingEvents.removeEventListener("invalidate", listener);
  }
  reset() {
    this.cues = 0;
    this.gear = 1;
    this.bump = 0;
    this.peak = 0;
    this.delta = 0;
    this.previousThrottle = 0;
    this.previousBrake = false;
  }
  bump = 0;
  gear = 1;
  split() {
    const c = this.context;
    if (!c || this.muted || !this.master) return;
    for (let i = 0; i < 2; i++) {
      const o = c.createOscillator(),
        e = c.createGain(),
        t = c.currentTime + i * 0.076;
      o.frequency.value = i ? 1108 : 831;
      e.gain.setValueAtTime(0.001, t);
      e.gain.exponentialRampToValueAtTime(0.093, t + 0.006);
      e.gain.exponentialRampToValueAtTime(0.001, t + 0.246);
      o.connect(e).connect(this.master);
      o.start(t);
      o.stop(t + 0.26);
    }
    this.cues++;
  }
  clutch(brake: boolean) {
    const c = this.context;
    if (!c || this.muted || !this.master) return;
    const osc = c.createOscillator(),
      env = c.createGain(),
      t = c.currentTime;
    osc.type = "triangle";
    osc.frequency.setValueAtTime(brake ? 144 : 88, t);
    osc.frequency.exponentialRampToValueAtTime(brake ? 49 : 37, t + 0.19);
    env.gain.setValueAtTime(0.001, t);
    env.gain.exponentialRampToValueAtTime(0.26, t + 0.012);
    env.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
    osc.connect(env).connect(this.master);
    osc.start(t);
    osc.stop(t + 0.28);
    this.cues++;
    osc.onended = () => {
      osc.disconnect();
      env.disconnect();
    };
  }
  private sources: (() => void)[] = [];
  prepare() {
    if (!this.context) {
      const c = (this.context = new AudioContext()),
        out = (this.master = c.createGain());
      out.gain.value = 0;
      this.analyser = c.createAnalyser();
      this.analyser.fftSize = 1024;
      out.connect(this.analyser).connect(c.destination);
      const rng = random(277),
        noise = c.createBuffer(2, c.sampleRate * 6, c.sampleRate);
      for (let k = 0; k < 2; k++) {
        const a = noise.getChannelData(k);
        for (let i = 0; i < a.length; i++) a[i] = rng() * 2 - 1;
      }
      for (const [frequency, q] of [
        [315, 0.63],
        [2850, 1.71],
        [1100, 0.6],
        [90, 0.78],
        [208, 0.97],
        [1732, 1.05],
        [516, 0.57],
      ]) {
        const b = c.createBufferSource(),
          filter = c.createBiquadFilter(),
          gain = c.createGain();
        filter.type = "bandpass";
        filter.frequency.value = frequency;
        filter.Q.value = q;
        gain.gain.value = 0;
        b.buffer = noise;
        b.loop = true;
        b.connect(filter).connect(gain);
        if (frequency === 1732) gain.connect((this.brook = c.createStereoPanner())).connect(out);
        else gain.connect(out);
        const offset = rng() * 5;
        this.sources.push(() => b.start(0, offset));
        this.bands.push(gain);
      }
      const engine = c.createGain();
      engine.gain.value = 0;
      engine.connect(out);
      this.bands.push(engine);
      for (let i = 0; i < 5; i++) {
        const osc = c.createOscillator(),
          amp = c.createGain();
        amp.gain.value = [0.81, 0.39, 0.24, 0.18, 0.09][i];
        osc.connect(amp).connect(engine);
        this.sources.push(() => osc.start());
        this.tones.push(osc);
      }
    }
  }
  enable() {
    this.prepare();
    void this.context?.resume();
    for (const play of this.sources) play();
    this.sources.length = 0;
  }
  mute(flag: boolean) {
    this.muted = flag;
    if (!flag) this.enable();
    else {
      this.recordingEvents.dispatchEvent(new Event("invalidate"));
      if (this.context?.state === "running") void this.context.suspend();
    }
    const c = this.context;
    if (c) this.master?.gain.setTargetAtTime(flag ? 0 : 0.73, c.currentTime, 0.026);
  }
  update(d: Drive, t: number) {
    const c = this.context;
    if (!c || this.muted) return;
    if ((d.throttle && !this.previousThrottle) || (d.brake && !this.previousBrake)) this.clutch(d.brake);
    if ((d.shock > 0.27 || this.gear !== d.gear) && c.currentTime > this.bump) {
      this.clutch(false);
      this.bump = c.currentTime + 0.21;
    }
    this.gear = d.gear;
    this.previousThrottle = d.throttle;
    this.previousBrake = d.brake;
    if (this.analyser) {
      this.analyser.getFloatTimeDomainData(this.samples);
      let value = 0;
      for (const x of this.samples) value = Math.max(value, Math.abs(x));
      this.delta = Math.abs(value - this.peak);
      this.peak = value;
    }
    const speed = Math.abs(d.speed),
      wade = Math.max(...d.wheels.map((w) => w.depth)),
      motor = Math.abs(d.throttle);
    const surf = 0.19 + 0.072 * Math.sin(1.52 * t) + 0.044 * Math.cos(2.68 * t);
    const gravel = clamp(speed / 7) * clamp(1 - wade * 3) * (0.078 + 0.022 * Math.sin(t * 57));
    const surge = clamp(wade / 0.42) * clamp(speed / 6);
    const mud = clamp((d.car.p.y - 1.98) * 1.84);
    const creek = clamp(1 - Math.hypot(d.car.p.x - 46, d.car.p.z - 25) / 18);
    const rinse = clamp(speed * 0.26) * clamp(wade * 14) * mud;
    const bank = new T.Vector3(46 - d.car.p.x, 0, 25 - d.car.p.z)
      .normalize()
      .applyQuaternion(d.car.q.clone().invert());
    this.brook?.pan.setTargetAtTime(bank.x, c.currentTime, 0.117);
    const stone = clamp((Math.abs(d.pitch) - 0.173) * 7) * mud;
    const pulse = Math.pow(Math.max(0, Math.sin(t * 69 + Math.sin(t * 121) * 1.3)), 6);
    const levels = [
      surf * (1 - 0.54 * mud),
      gravel *
        (1 - 0.88 * mud + 0.51 * stone) *
        (1.19 + pulse * 1.45 + 0.32 * Math.sin(93 * t) + 1.57 * Number(d.brake)) +
        0.036 * d.shock,
      0.028 + surge * 0.38 + d.impact * 0.49,
      d.shock * 0.51 + surge * 0.72 + d.impact * 0.58,
      mud * gravel * (4.2 - 1.8 * stone) + rinse * (0.314 + 0.17 * pulse),
      creek * (0.14 + 0.028 * Math.sin(t * 8)) + rinse * 0.218,
      0.039 + 0.021 * Math.sin(t * 0.78) + 0.055 * clamp(speed / 12),
      (0.068 + 0.108 * motor + 0.003 * speed) * (1 - 0.55 * Math.sin((d.shift / 0.24) * Math.PI)),
    ];
    for (const [i, v] of this.bands.entries()) v.gain.setTargetAtTime(levels[i], c.currentTime, 0.055);
    for (const [i, osc] of this.tones.entries())
      osc.frequency.setTargetAtTime(
        (d.rpm / 60 + Math.sin(t * 15) * 0.34) * [2, 3, 6, 4.03, 9.01][i],
        c.currentTime,
        0.088,
      );
  }
  close() {
    this.muted = true;
    this.recordingEvents.dispatchEvent(new Event("invalidate"));
    void this.context?.close();
  }
}
