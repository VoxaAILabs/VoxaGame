import { Drive, Wheel, Rigid, clamp, dt } from "./physics";

// Detached buffers, never aliases to the solver's vectors. Wheel angles are
// unwrapped by the integrator, so blending through successive revolutions is linear.
const channels = [
  "speed",
  "steering",
  "depth",
  "shock",
  "acceleration",
  "tilt",
  "pitch",
  "roll",
  "time",
  "stoneDepth",
  "impact",
  "throttle",
  "rpm",
  "shift",
  "tension",
  "recovery",
  "drag",
  "buoyancy",
] as const;
const tyres = ["vy", "stroke", "rate", "load", "ground", "depth", "spin", "omega", "slip", "mu"] as const;
function buffer(src: Drive) {
  return Object.assign(Object.create(Drive.prototype) as Drive, src, {
    car: new Rigid(src.car.mass, src.car.inertia.clone()),
    stone: undefined,
    hitch: src.hitch.clone(),
    splash: src.splash.clone(),
    wheels: src.wheels.map((w) => new Wheel(w.x, w.z)),
  });
}
function rigid(dst: Rigid, a: Rigid, b: Rigid, t: number) {
  dst.p.lerpVectors(a.p, b.p, t);
  dst.q.slerpQuaternions(a.q, b.q, t);
  dst.v.lerpVectors(a.v, b.v, t);
  dst.w.lerpVectors(a.w, b.w, t);
}
function sample(dst: Drive, a: Drive, b: Drive, t: number) {
  rigid(dst.car, a.car, b.car, t);
  for (const k of channels) dst[k] = a[k] + (b[k] - a[k]) * t;
  dst.hitch.set(0, 0.045, -2.32).applyQuaternion(dst.car.q).add(dst.car.p);
  dst.splash.lerpVectors(a.splash, b.splash, t);
  dst.low = b.low;
  dst.gear = b.gear;
  dst.brake = b.brake;
  dst.anchor = b.anchor; // immutable winch point
  if (b.stone) {
    dst.stone ??= new Rigid(b.stone.mass, b.stone.inertia.clone());
    rigid(dst.stone, a.stone ?? b.stone, b.stone, t);
  } else dst.stone = undefined;
  for (let i = 0; i < 4; i++) {
    const w = dst.wheels[i],
      u = a.wheels[i],
      v = b.wheels[i];
    w.center.lerpVectors(u.center, v.center, t);
    for (const k of tyres) w[k] = u[k] + (v[k] - u[k]) * t;
  }
  return dst;
}
export class Presentation {
  previous: Drive;
  current: Drive;
  view: Drive;
  alpha = 0;
  constructor(d: Drive) {
    this.previous = buffer(d);
    this.current = buffer(d);
    this.view = buffer(d);
    this.reset(d);
  }
  reset(d: Drive) {
    this.alpha = 0;
    for (const buf of [this.previous, this.current, this.view]) sample(buf, d, d, 0);
  }
  before(d: Drive) {
    sample(this.previous, d, d, 0);
  }
  after(d: Drive) {
    sample(this.current, d, d, 0);
  }
  render(remainder: number) {
    this.alpha = clamp(remainder / dt);
    return sample(this.view, this.previous, this.current, this.alpha);
  }
}
