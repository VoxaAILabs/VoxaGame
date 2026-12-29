import { Vector3 as V, Quaternion as Q } from "three/webgpu";
export const dt = 1 / 120,
  clamp = (x: number, a = 0, b = 1) => Math.max(a, Math.min(x, b)),
  up = new V(0, 1, 0);
const gravity = 9.81,
  radius = 0.42;
export const waves = [
  [8.6, 0.049, 0.22, 0],
  [5.1, 0.032, -0.56, 1.8],
  [3.1, 0.019, 0.81, 2.3],
  [1.63, 0.009, -0.2, 0.74],
  [0.97, 0.005, 1.42, 4.7],
  [0.55, 0.003, -1.04, 1],
].map(([length, amp, angle, phase]) => {
  const k = (2 * Math.PI) / length;
  return {
    amp,
    x: k * Math.sin(angle),
    z: k * Math.cos(angle),
    w: Math.sqrt(gravity * k * Math.tanh(k * 3)),
    phase,
  };
});
export function swell(x: number, z: number, t: number) {
  let y = 0;
  for (const a of waves) {
    const f = a.x * x + a.z * z - a.w * t + a.phase;
    y += a.amp * (Math.sin(f) - 0.085 * Math.cos(2 * f));
  }
  return y;
}
let groundAtlas: Float32Array | undefined;
export function bindFacies(atlas?: Float32Array) {
  groundAtlas = atlas;
}
export function column(x: number, z: number) {
  if (!groundAtlas) return 0;
  const i = clamp(((x + 70) * 1200) / 140, 0, 1199.999),
    j = clamp(((z + 90) * 1200) / 180, 0, 1199.999);
  const k = 4 * ((i | 0) + (j | 0) * 1201) + 1,
    u = i % 1,
    v = j % 1,
    a = groundAtlas;
  const head =
    u + v < 1
      ? a[k] * (1 - u - v) + a[k + 4] * u + a[k + 4804] * v
      : a[k + 4808] * (u + v - 1) + a[k + 4804] * (1 - u) + a[k + 4] * (1 - v);
  return Math.max(0, head * 0.51 - 0.064);
}
export type Terrain = (x: number, z: number) => number;
export class Rigid {
  p = new V();
  q = new Q();
  v = new V();
  w = new V();
  f = new V();
  torque = new V();
  constructor(
    public mass: number,
    public inertia: V,
  ) {}
  point(r: V) {
    return this.p.clone().add(r);
  }
  velocity(r: V) {
    return this.w.clone().cross(r).add(this.v);
  }
  force(f: V, r: V) {
    this.f.add(f);
    this.torque.add(r.clone().cross(f));
  }
  start() {
    this.f.set(0, -this.mass * gravity, 0);
    this.torque.set(0, 0, 0);
  }
  advance() {
    this.v.addScaledVector(this.f, dt / this.mass);
    this.p.addScaledVector(this.v, dt);
    const inv = this.q.clone().invert(),
      omega = this.w.clone().applyQuaternion(inv);
    const gyro = omega.clone().cross(omega.clone().multiply(this.inertia));
    this.w.addScaledVector(
      this.torque.applyQuaternion(inv).sub(gyro).divide(this.inertia).applyQuaternion(this.q),
      dt,
    );
    this.q
      .premultiply(new Q().setFromAxisAngle(this.w.clone().normalize(), this.w.length() * dt))
      .normalize();
  }
}
export class Wheel {
  center = new V();
  vy = 0;
  stroke = 0;
  load = 0;
  depth = 0;
  spin = 0;
  omega = 0;
  mu = 0;
  slip = 0;
  ground = 0;
  rate = 0;
  constructor(
    public x: number,
    public z: number,
  ) {}
}
export class Drive {
  car = new Rigid(2180, new V(3530, 4630, 1620));
  wheels = [-1.32, 1.32].flatMap((z) => [-0.895, 0.895].map((x) => new Wheel(x, z)));
  steering = 0;
  speed = 0;
  drag = 0;
  buoyancy = 0;
  time = 0;
  pitch = 0;
  roll = 0;
  throttle = 0;
  brake = false;
  stone?: Rigid;
  impact = 0;
  stoneDepth = 0;
  splash = new V();
  contact = 0;
  readonly cage: V[];
  // Rare inverted contacts use the full outer panel profile, including tall accessories.
  private projectRoof() {
    const c = this.car,
      r = new V();
    let lift = 0;
    const deepest = new V();
    for (const local of this.profile.samples) {
      r.copy(local).applyQuaternion(c.q).add(c.p);
      const step = this.terrainY(r.x, r.z) + 0.016 - r.y;
      if (step > lift) {
        deepest.copy(r);
        lift = step;
      }
    }
    if (lift > 0) {
      if (!this.recovery) {
        const n = this.normal(deepest.x, deepest.z, 0.29),
          arm = deepest.clone().sub(c.p);
        const delta = arm
          .clone()
          .cross(n)
          .applyQuaternion(c.q.clone().invert())
          .divide(c.inertia)
          .applyQuaternion(c.q);
        const j = clamp(-n.dot(c.velocity(arm)) / (1 / c.mass + n.dot(delta.clone().cross(arm))), 0, 4600);
        c.v.addScaledVector(n, j / c.mass);
        c.w.addScaledVector(delta, j);
        // Rolling friction of the loaded case and recovery boards.
        c.v.x *= 0.94;
        c.v.z *= 0.94;
      }
      c.p.y += lift;
    }
  }
  tilt = 0;
  tipped = 0;
  recovery = 0;
  rescues = 0;
  wallHits = 0;
  private source = new Q();
  private upright = new Q();
  private from = new V();
  private to = new V();
  private wheelsToBody() {
    for (const w of this.wheels) {
      w.center.set(w.x, -0.18, w.z).applyQuaternion(this.car.q).add(this.car.p);
      w.vy = w.load = w.stroke = w.rate = w.omega = w.depth = 0;
      w.ground = this.terrainY(w.center.x, w.center.z);
    }
  }
  recover() {
    if (this.recovery) return;
    const c = this.car;
    this.source.copy(c.q);
    const f = new V(0, 0, -1).applyQuaternion(c.q);
    this.upright.setFromAxisAngle(up, Math.atan2(-f.x, -f.z));
    this.from.copy(c.p);
    this.to.copy(c.p);
    let best = Infinity;
    // Keep the current footprint when stable. Search locally only for a cliff or deep water.
    for (let i = 0; i <= 120; i++) {
      const r = Math.sqrt(i) * 0.68,
        x = c.p.x + r * Math.cos(i * 2.4),
        z = c.p.z + r * Math.sin(i * 2.4);
      let high = -99,
        low = 99;
      for (const a of [-1, 0, 1])
        for (const b of [-2, -1, 0, 1, 2]) {
          const q = new V(a, 0, b).applyQuaternion(this.upright);
          const h = this.terrainY(x + q.x, z + q.z);
          high = Math.max(h, high);
          low = Math.min(low, h);
        }
      const score = r + Math.max(0, high - low - 2.35) * 6 + Math.max(0, -low - 0.52) * 10;
      if (score < best) {
        best = score;
        this.to.set(x, high + 0.61, z);
      }
      if (!score) break;
    }
    // Land parallel to the wheelbase-scale ground plane. Landing level above
    // the uphill axle used to drop the overhanging bumper through steep grades.
    const normal = this.normal(this.to.x, this.to.z, 1.32);
    if (normal.y < 0.79) normal.setY(Math.hypot(normal.x, normal.z) * 1.29).normalize();
    this.upright.premultiply(new Q().setFromUnitVectors(up, normal));
    let restY = -Infinity;
    for (const wheel of this.wheels) {
      const p = new V(wheel.x, -0.18, wheel.z).applyQuaternion(this.upright);
      const h = this.terrainY(this.to.x + p.x, this.to.z + p.z);
      restY = Math.max(restY, h + radius / normal.y - p.y);
    }
    this.to.y = restY + 0.015;
    c.v.setScalar(0);
    c.w.setScalar(0);
    this.anchor = undefined;
    this.recovery = dt;
    this.rescues++;
    this.speed = this.throttle = this.shock = this.tension = this.tipped = 0;
  }
  low = false;
  gear = 1;
  rpm = 800;
  shift = 0;
  depth = 0;
  shock = 0;
  acceleration = 0;
  hitch = new V();
  anchor?: V;
  tension = 0;
  constructor(
    public terrainY: Terrain,
    public hull: V[],
    public profile: { samples: V[]; contacts: V[] },
    x = -49,
    z = 59,
    yaw = 0,
  ) {
    this.cage = profile.contacts.concat(
      [-0.985, 0.985].flatMap((x) =>
        [-1.86, -1.32, -0.79, 0, 0.74, 1.32, 1.86].map((z) => new V(x, 0.37, z)),
      ),
    );
    this.car.q.setFromAxisAngle(up, yaw);
    this.car.p.set(x, terrainY(x, z) + 0.58, z);
    for (const w of this.wheels) {
      w.center.set(w.x, 0, w.z).applyQuaternion(this.car.q).add(this.car.p);
      w.center.y = terrainY(w.center.x, w.center.z) + 0.397;
    }
    for (let i = 0; i < 470; i++) {
      this.step(0, 0, true);
      this.car.p.x = x;
      this.car.p.z = z;
      this.car.v.x = this.car.v.z = 0;
    }
    this.car.v.setScalar(0);
    this.speed = 0;
    this.brake = false; // The settling brake is released before the first gameplay tick.
    this.car.w.setScalar(0);
    this.time = this.shock = this.acceleration = 0;
  }
  drop(x = this.car.p.x + 2.4, z = this.car.p.z + 1.77) {
    const s = (this.stone = new Rigid(140, new V(3.45, 4.05, 2.3)));
    s.p.set(x, Math.max(0, this.terrainY(x, z)) + 1.72, z);
    s.v.set(0.52, 0.55, -3.27);
    s.w.set(-3.9, 1, 1.8);
    this.impact = 0;
    this.stoneDepth = 0;
  }
  normal(x: number, z: number, e = 0.13) {
    const h = this.terrainY;
    return new V(h(x - e, z) - h(x + e, z), 2 * e, h(x, z - e) - h(x, z + e)).normalize();
  }
  step(throttle: number, steer: number, brake: boolean, steeringResponse = 1) {
    this.time += dt;
    const car = this.car,
      ws = this.wheels;
    this.tilt = Math.acos(clamp(up.clone().applyQuaternion(car.q).y, -1, 1));
    this.tipped = this.tilt > (75 * Math.PI) / 180 ? this.tipped + dt : 0;
    if (this.tipped > 1.5) this.recover();
    if (this.recovery) {
      const u = clamp(this.recovery / 1.15),
        r = clamp((u - 0.19) / 0.58);
      const a = r * r * (3 - 2 * r);
      car.q.slerpQuaternions(this.source, this.upright, a);
      car.p.lerpVectors(this.from, this.to, a);
      car.p.y +=
        Math.sin(u * Math.PI) ** 2 * (0.52 + this.tilt * 0.49 + Math.abs(this.from.y - this.to.y) * 0.72);
      this.projectRoof();
      this.wheelsToBody();
      this.recovery = u >= 1 ? 0 : this.recovery + dt;
      return;
    }
    const forward = new V(0, 0, -1).applyQuaternion(car.q);
    const prev = this.speed;
    this.speed = car.v.dot(forward);
    const speed = Math.abs(this.speed),
      reverse = throttle * this.speed < -0.5;
    // Handbrake and S deceleration while rolling forward are brake requests.
    // Drag, engine braking and winch forces never actuate the stop lamps.
    this.brake = brake || (throttle < 0 && reverse);
    this.acceleration += ((this.speed - prev) / dt - this.acceleration) * dt * 8;
    this.shock *= Math.exp(-dt * 16);
    this.throttle +=
      ((reverse || brake ? 0 : throttle) - this.throttle) * (1 - Math.exp(-dt * (throttle ? 5.4 : 9)));
    const steerTarget = steer * (0.56 / (1 + 0.0095 * speed * speed));
    const rate = (steer ? 1.41 : 1.96) / (1 + 0.045 * speed);
    this.steering += clamp((steerTarget - this.steering) * (steer ? 5.75 : 9), -rate, rate) * dt * steeringResponse;
    this.depth = Math.max(
      0,
      ...ws.map((w) =>
        Math.max(column(w.center.x, w.center.z), swell(w.center.x, w.center.z, this.time) - w.ground),
      ),
    );
    this.shift = Math.max(0, this.shift - dt);
    const ranges = [0, 5.4, 9.8, 14.3, 18.95];
    const before = this.gear;
    if (this.low || this.speed < 0) this.gear = 1;
    else if (!this.shift) {
      if (speed > ranges[this.gear] && this.gear < 4) this.gear++;
      else if (speed < ranges[this.gear - 1] - 0.97 && this.gear > 1) this.gear--;
    }
    if (this.gear !== before) this.shift = 0.24;
    const ratio = clamp(speed / (this.low ? 6.17 : ranges[this.gear]));
    this.rpm += (795 + ratio * 2310 + Math.abs(this.throttle) * 380 - this.rpm) * dt * 10;
    const torque =
      (1 - 0.21 * ((this.rpm - 2100) / 1560) ** 2) * (1 - 0.69 * Math.sin((this.shift / 0.24) * Math.PI));
    const cap = this.speed < -0.5 ? 5.5 : this.low ? 6.14 : 18.8;
    const power =
      this.throttle *
      torque *
      (this.low ? 5850 : [0, 2925, 2310, 1770, 1380][this.gear]) *
      clamp((cap - speed) / (this.low ? 0.53 : 1.48)) *
      clamp(1 - (this.depth - 0.87) * 3, 0.08, 1);
    const coast = clamp((speed - cap) * 2700, 0, 6200) * Math.sign(this.speed);
    this.pitch = Math.asin(forward.y);
    this.roll = Math.atan2(new V(1, 0, 0).applyQuaternion(car.q).y, Math.cos(this.tilt));
    car.start();
    const right = forward.clone().cross(up).normalize();
    car.torque.addScaledVector(forward, -car.w.dot(forward) * 4210);
    car.torque.addScaledVector(right, -car.w.dot(right) * 1560);
    for (const pt of this.cage) {
      const r = pt.clone().applyQuaternion(car.q),
        p = car.point(r),
        depth = this.terrainY(p.x, p.z) + 0.034 - p.y;
      if (depth <= 0) continue;
      const n = this.normal(p.x, p.z, 0.15),
        v = car.velocity(r);
      const load = clamp(101000 * depth * n.y - 4800 * v.dot(n), 0, 14500);
      car.force(
        n.multiplyScalar(load).addScaledVector(v, -Math.min(1680, (load * 0.54) / (v.length() + 0.1))),
        r,
      );
    }
    if (this.tilt > 1.12) {
      this.anchor = undefined;
      this.tension = 0;
      car.w.multiplyScalar(0.953);
      car.advance();
      this.projectRoof();
      this.wheelsToBody();
      return;
    }
    this.hitch.set(0, 0.045, -2.32).applyQuaternion(car.q);
    const lever = this.hitch.clone();
    this.hitch.add(car.p);
    this.tension = 0;
    if (this.anchor) {
      const rope = this.anchor.clone().sub(this.hitch),
        length = rope.length();
      if (length > 22 || length < 1.4 || rope.dot(forward) < 0) this.anchor = undefined;
      else {
        rope.normalize();
        this.tension = clamp((3.45 - car.velocity(lever).dot(rope)) * 4100, 0, 14500);
        car.force(rope.multiplyScalar(this.tension), lever);
      }
    }
    car.torque.y -= car.w.y * (brake ? 1070 : 2960) * clamp(speed / 5);
    this.drag = 0;
    this.buoyancy = 0;
    const water = (p: V, r: V, vol: number, area: number) => {
      const v = car.velocity(r);
      v.y *= 0.42;
      const drag = v.multiplyScalar(-500 * 1.1 * area * v.length());
      this.drag += drag.length();
      this.buoyancy += 9810 * vol;
      drag.y += 9810 * vol;
      car.force(drag, r);
    };
    for (const w of ws) {
      const r = new V(w.x, -0.18, w.z).applyQuaternion(car.q),
        rest = car.point(r);
      const x = rest.x,
        z = rest.z,
        h = this.terrainY;
      w.center.x = x;
      w.center.z = z;
      // Loaded tread, 32 cm long and 26 cm wide. Integrate the contact
      // patch in the rolling frame, including the steered leading shoulder.
      const heading = Math.atan2(forward.x, forward.z) + (w.z < 0 ? this.steering : 0);
      const fx = Math.sin(heading),
        fz = Math.cos(heading);
      const at = (l: number, r: number) => h(x + fx * l - fz * r, z + fz * l + fx * r);
      const core =
        (h(x, z) * 4 +
          2 * (at(0.16, 0) + at(-0.16, 0) + at(0, 0.13) + at(0, -0.13)) +
          at(0.16, 0.13) +
          at(-0.16, 0.13) +
          at(0.16, -0.13) +
          at(-0.16, -0.13)) /
        16;
      const lip = (t: number) => (2 * at(t, 0) + at(t, 0.1) + at(t, -0.1)) * 0.25 - 0.079;
      const envelope = core + 0.72 * Math.max(0, lip(0.246) - core, lip(-0.246) - core);
      // Unsprung masses cannot teleport to the top of a boulder within one substep.
      const heightRate = 2.65 + speed * 0.39;
      w.ground =
        this.time <= dt
          ? envelope
          : w.ground + clamp(envelope - w.ground, -heightRate * dt, heightRate * dt);
      w.center.y = clamp(w.center.y, rest.y - 0.205, rest.y + 0.217);
      w.stroke = w.center.y - rest.y;
      w.rate = w.vy - car.velocity(r).y;
    }
    for (const [i, w] of ws.entries()) {
      const p = w.center,
        r = p.clone().sub(car.p),
        v = car.velocity(r);
      const spring = clamp(
        (2180 * gravity) / 4 +
          44700 * w.stroke +
          (w.rate > 0 ? 4380 : 6250) * w.rate +
          17400 * (w.stroke - ws[i ^ 1].stroke) +
          177000 * (Math.max(w.stroke - 0.136, 0) + Math.min(w.stroke + 0.155, 0)),
        -7200,
        22700,
      );
      const pen = w.ground + radius - p.y;
      w.load = pen < 0 ? 0 : clamp(245000 * pen - 1970 * w.vy, 0, 32300);
      w.depth = Math.max(
        clamp(swell(p.x, p.z, this.time) - p.y + radius, 0, 2 * radius),
        column(p.x, p.z) * clamp((w.ground + radius + 0.075 - p.y) / 0.075),
      );
      const wet = clamp(w.depth / 0.25),
        rock = p.x > 39 && p.z > -36 && p.z < 0;
      const bank =
        groundAtlas?.[
          4 *
            (Math.round(clamp(((p.x + 70) * 1200) / 140, 0, 1200)) +
              Math.round(clamp(((p.z + 90) * 1200) / 180, 0, 1200)) * 1201) +
            3
        ] ?? 0;
      const peat = clamp((w.ground - 1.51) * 1.92) * clamp((0.313 - bank) * 11);
      w.mu = rock ? (this.low ? 0.98 : 0.447) : 1.035 - 0.29 * wet - peat * (0.063 + 0.062 * wet);
      if (w.rate > 1.05 && w.load > 8300) this.shock = Math.max(this.shock, clamp((w.rate - 0.97) / 3));
      w.vy += dt * ((w.load - spring) / 50 - gravity);
      w.vy = clamp(w.vy, -9, 9);
      p.y += w.vy * dt;
      car.force(new V(0, spring, 0), r);
      r.y -= radius;
      const f = forward
        .clone()
        .setY(0)
        .normalize()
        .applyAxisAngle(up, i < 2 ? this.steering : 0);
      const side = f.clone().cross(up),
        vf = v.dot(f),
        vs = v.dot(side);
      const hand = brake && i >= 2;
      const engine = power - coast;
      const spinTarget = hand || reverse ? 0 : vf / radius;
      const lift = !throttle && !brake;
      const limit = Math.max(1, w.mu * w.load);
      const demand =
        hand || reverse || (brake && speed < 3) || (lift && speed < 0.46)
          ? -vf * 9200
          : engine -
            vf * (36 + peat * 7.1) -
            (lift ? (this.low ? 1120 : 468) : 123) * Math.tanh(vf * 3) -
            (brake ? vf * 106 : 0);
      // Combined tyre slip, with a gently falling force beyond the peak.
      const slipAngle = Math.atan2(vs, Math.max(4, Math.abs(vf)));
      const lateral = -Math.sin(1.39 * Math.atan(slipAngle * (lift ? 11 : 8.9))) * limit;
      const fx = limit * Math.sin(1.25 * Math.atan(demand / (1.14 * limit)));
      const fy = lateral * (hand ? 0.26 : 1);
      const lim = Math.min(1, limit / Math.max(0.01, Math.hypot(fx, fy)));
      w.slip = clamp(Math.max(1 - lim, Math.abs(slipAngle) * 1.83, hand ? speed * 0.1 : 0));
      const n = this.normal(p.x, p.z, 0.29);
      n.add(this.normal(p.x, p.z, 0.18))
        .add(this.normal(p.x, p.z, 0.4))
        .normalize();
      const tire = f.multiplyScalar(fx * lim).addScaledVector(side, fy * lim);
      tire.addScaledVector(n.setY(0), w.load);
      car.force(tire, r);
      w.omega +=
        (spinTarget - w.omega) * dt * (brake ? 48 : 26) +
        (brake ? 0 : (engine * (1 - lim) * radius * dt) / 4.3);
      if (this.low && !brake) w.omega += (this.speed / radius - w.omega) * dt * 48;
      w.spin -= dt * w.omega;
      water(p, r, (0.086 * w.depth) / 0.84, (0.14 + 0.34 * w.depth) * w.depth);
    }
    for (const x of [-0.61, 0.61])
      for (const z of [-1.55, -0.52, 0.52, 1.55]) {
        const r = new V(x, -0.268, z).applyQuaternion(car.q),
          p = car.point(r);
        const d = clamp(swell(p.x, p.z, this.time) - p.y, 0, 0.68);
        if (d) water(p, r, 0.388 * d, (z < 0 ? 0.36 : 0.1) * d * (0.61 + 1.42 * d));
        const dGround = this.terrainY(p.x, p.z) - p.y;
        if (dGround > 0)
          car.force(
            this.normal(p.x, p.z).multiplyScalar(
              clamp(100000 * dGround - 5000 * car.velocity(r).y, 0, 23600),
            ),
            r,
          );
      }
    // Reject cliff faces with a swept bumper before a wheel samples the top of a column.
    const heading = forward.clone().setY(0).normalize();
    for (const sign of [-1, 1]) {
      const edge = heading.clone().multiplyScalar(sign);
      const approaching = car.v.dot(edge);
      if (approaching <= 0) continue;
      // Measure protrusion above the contact plane, not a world-horizontal
      // step. On steep climbs most of the apparent rise belongs to the grade.
      const grade = clamp(Math.tan(this.pitch) * sign, 0, 0.76);
      for (const side of [-1, 0, 1]) {
        const x = car.p.x + edge.x * 2.04 - edge.z * side,
          z = car.p.z + edge.z * 2.04 + edge.x * side;
        if (this.terrainY(x, z) - this.terrainY(x - 0.54 * edge.x, z - 0.54 * edge.z) - 0.54 * grade < 0.58)
          continue;
        if (this.terrainY(x, z) < car.p.y - 0.22) continue;
        this.wallHits++;
        car.v.addScaledVector(edge, -approaching * (1 + 0.12 * clamp(approaching / 2)));
        this.shock = Math.min(1, 0.17 * approaching);
        break;
      }
    }
    car.w.clampLength(0, 3.6);
    // Resolve static friction under the available tyre load. Never lock a
    // moving, airborne, winched or slipping truck on a slope beyond its grip.
    const hold =
      !throttle &&
      !this.anchor &&
      this.tilt < 0.85 &&
      Math.hypot(car.v.x, car.v.z) < (brake ? 0.22 : 0.075) &&
      ws.reduce((n, w) => n + Number(w.load > 400), 0) >= 3 &&
      Math.hypot(car.f.x, car.f.z) <
        ws.reduce((f, w) => f + (brake ? Math.max(0.87, w.mu) : w.mu) * w.load, 0) * (brake ? 0.98 : 0.7);
    if (hold) {
      car.v.x = car.v.z = car.w.y = 0;
      car.f.x = car.f.z = car.torque.y = 0;
      for (const w of ws) w.omega = 0;
    }
    car.advance();
    if (hold) car.w.y = 0;
    // X/Z of massless links must follow the end, not the start, of this substep.
    for (const w of ws) {
      const y = w.center.y;
      w.center.set(w.x, -0.18, w.z).applyQuaternion(car.q).add(car.p);
      w.stroke = y - w.center.y;
      w.center.y = y;
    }
    if (this.tilt > 0.83) this.projectRoof();
    this.impact = Math.max(0, this.impact - dt * 2);
    const s = this.stone;
    if (s) {
      s.start();
      const d = clamp(swell(s.p.x, s.p.z, this.time) - s.p.y + 0.22, 0, 0.44);
      if (this.stoneDepth === 0 && d > 0 && s.v.y < -0.8) {
        this.impact = Math.min(1, -s.v.y / 5);
        this.splash.copy(s.p);
      }
      this.stoneDepth = d;
      s.f.y += (9810 * 0.052 * d) / 0.44;
      s.f.addScaledVector(s.v, ((-0.5 * 1000 * 0.95 * 0.15 * d) / 0.44) * s.v.length());
      s.torque.addScaledVector(s.w, -0.28 - 1.7 * d);
      let deep = 0,
        arm = new V();
      for (const a of this.hull) {
        const r = a.clone().applyQuaternion(s.q),
          p = s.point(r),
          pen = this.terrainY(p.x, p.z) - p.y;
        if (pen > deep) {
          deep = pen;
          arm = r;
        }
      }
      if (deep > 0) {
        const p = s.point(arm),
          n = this.normal(p.x, p.z, 0.075),
          v = s.velocity(arm),
          vn = v.dot(n);
        const fn = Math.max(0, deep * 215000 - 3450 * vn);
        const tang = v.addScaledVector(n, -vn);
        s.force(
          n
            .multiplyScalar(fn)
            .addScaledVector(tang, -Math.min(2800, (0.55 * fn) / (0.001 + tang.length()))),
          arm,
        );
        this.contact++;
      }
      s.advance();
    }
  }
}
