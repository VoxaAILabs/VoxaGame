import { Vector3, type PerspectiveCamera } from "three/webgpu";

// All offsets and velocities are relative to the rendered centre, even while the
// destination rig is moving. Switching again during a move samples its live pose.
const wrap = (r: number) => Math.atan2(Math.sin(r), Math.cos(r));
const polar = (dir: Vector3) =>
  new Vector3(Math.atan2(-dir.x, -dir.z), Math.atan2(dir.y, Math.hypot(dir.x, dir.z)), 0);
const minJerk = (t: number) => t * t * t * (10 + t * (-15 + 6 * t));
type Move = {
  from: Vector3;
  velocity: Vector3;
  lens: Vector3;
  rate: Vector3;
  duration: number;
  elapsed: number;
  orbit: boolean;
  roof: boolean;
  travel?: number;
  boomTravel?: number;
};
export class CameraMotion {
  readonly offset = new Vector3();
  private readonly lens = new Vector3();
  private readonly velocity = new Vector3();
  private readonly rate = new Vector3();
  private move?: Move;
  private valid = false;
  reset() {
    this.valid = false;
    this.move = undefined;
  }
  start(duration: number, orbit = false, roof = false) {
    if (!this.valid) return;
    this.move = {
      from: this.offset.clone(),
      velocity: this.velocity.clone(),
      lens: this.lens.clone(),
      rate: this.rate.clone(),
      duration,
      elapsed: 0,
      orbit,
      roof,
    };
  }
  apply(camera: PerspectiveCamera, centre: Vector3, delta: number) {
    const next = camera.position.clone().sub(centre);
    const look = polar(camera.getWorldDirection(new Vector3())).setZ(camera.fov);
    const m = this.move;
    if (m) {
      m.elapsed += delta;
      const t = Math.min(1, m.elapsed / m.duration),
        mix = minJerk(t);
      // The incoming tangent has unit derivative at zero and vanishes with its
      // derivative at the handoff. The destination's own velocity then takes over.
      const carry = m.elapsed * (1 - t) ** 3 * (1 + 3 * t);
      let elevation = 0;
      if (m.orbit) {
        // Keep the heading continuous through the antipode. A great circle
        // can pass directly overhead, where horizon yaw is singular.
        const az = (v: Vector3) => Math.atan2(v.x, v.z);
        const lat = (v: Vector3) => Math.atan2(v.y, Math.hypot(v.x, v.z));
        const arc = m.boomTravel ?? 0;
        m.boomTravel = arc + wrap(az(next) - az(m.from) - arc);
        const azimuth = az(m.from) + m.boomTravel * mix;
        elevation = -0.105 * Math.sin(Math.PI * mix);
        const pitch = lat(m.from) * (1 - mix) + lat(next) * mix - elevation;
        const radius = m.from.length() * (1 - mix) + next.length() * mix;
        next.setFromSphericalCoords(radius, Math.PI * 0.5 - pitch, azimuth);
      } else {
        next.lerp(m.from, 1 - mix);
        // Lift clear of the rear rack on the way to/from the bonnet.
        if (m.roof) next.y += 2.22 * Math.sin(Math.PI * mix);
      }
      next.addScaledVector(m.velocity, carry);
      // Unwrap subsequent heading changes relative to the selected arc. A
      // turn of the car across the antipode cannot flip the path mid-flight.
      const previous = m.travel ?? 0;
      m.travel = previous + wrap(look.x - m.lens.x - previous);
      look.x = m.lens.x + m.travel * mix;
      look.y = m.lens.y + (look.y - m.lens.y) * mix + elevation;
      look.z = m.lens.z + (look.z - m.lens.z) * mix;
      look.addScaledVector(m.rate, carry);
      camera.position.copy(centre).add(next);
      camera.rotation.set(look.y, look.x, 0, "YXZ");
      camera.fov = look.z;
      if (t === 1) this.move = undefined;
    }
    if (this.valid && delta > 0) {
      this.velocity.subVectors(next, this.offset).divideScalar(delta);
      this.rate.subVectors(look, this.lens);
      this.rate.x = wrap(this.rate.x);
      this.rate.divideScalar(delta);
    } else if (!this.valid) {
      this.velocity.setScalar(0);
      this.rate.setScalar(0);
    }
    this.offset.copy(next);
    this.lens.copy(look);
    this.valid = true;
  }
}

// Exact response to a linearly interpolated target on [previous, current].
// The decay time is measured in seconds, independent of capture rate.
class Critical {
  private state = new Vector3();
  private velocity = new Vector3();
  private last = new Vector3();
  private slope = new Vector3();
  private residual = new Vector3();
  private tangent = new Vector3();
  follow(goal: Vector3, dt: number, omega: number, reset: boolean, angular = false) {
    if (reset) {
      this.velocity.setScalar(0);
      this.last.copy(goal);
      return this.state.copy(goal);
    }
    if (dt <= 0) return this.state;
    if (angular) goal.x = this.last.x + wrap(goal.x - this.last.x);
    const slope = this.slope.subVectors(goal, this.last).divideScalar(dt);
    const a = this.residual.subVectors(this.state, this.last).addScaledVector(slope, 2 / omega);
    const b = this.tangent.subVectors(this.velocity, slope).addScaledVector(a, omega);
    const decay = Math.exp(-omega * dt);
    this.state
      .copy(goal)
      .addScaledVector(slope, -2 / omega)
      .addScaledVector(a, decay)
      .addScaledVector(b, decay * dt);
    this.velocity
      .copy(slope)
      .addScaledVector(b, decay * (1 - omega * dt))
      .addScaledVector(a, -omega * decay);
    this.last.copy(goal);
    return this.state;
  }
}
type Triple = readonly [number, number, number];
export type FrameInfo = Readonly<{
  time: number;
  centre: Triple;
  quaternion: readonly number[];
  speed: number;
}>;
export type Lens = Readonly<{ eye: Triple; aim: Triple; fov: number }>;
export type Director = (frame: FrameInfo) => Lens;
export class Stabilizer {
  private eye = new Critical();
  private angles = new Critical();
  private resetNext = true;
  private director?: Director;
  private frequency = 10;
  private range = 10;
  private distance = new Critical();
  set(fn?: Director, omega = 10, snap = false) {
    this.director = fn;
    this.frequency = Math.min(36, Math.max(3, omega));
    if (snap) this.resetNext = true;
  }
  apply(
    camera: PerspectiveCamera,
    step: number,
    snap: boolean,
    centre: Vector3,
    q: readonly number[],
    velocity: Vector3,
    speed: number,
    time: number,
    hood: boolean,
  ) {
    const reset = snap || this.resetNext;
    this.resetNext = false;
    const raw = camera.position.clone();
    const omega = this.director ? this.frequency : 17;
    let range = Math.max(2, centre.distanceTo(raw));
    if (this.director) {
      const pose = this.director(
        Object.freeze({
          time,
          centre: Object.freeze(centre.toArray() as [number, number, number]),
          quaternion: Object.freeze(q),
          speed,
        }),
      );
      if (![...pose.eye, ...pose.aim, pose.fov].every(Number.isFinite)) throw Error("Non-finite lens");
      raw.set(...pose.eye);
      const target = new Vector3(...pose.aim);
      range = target.distanceTo(raw);
      if (range < 0.01) throw Error("Degenerate lens");
      camera.position.copy(raw);
      camera.lookAt(target);
      camera.fov = Math.min(140, Math.max(5, pose.fov));
    } else if (!reset) {
      // First-order lead cancels steady horizontal chase lag. No vertical
      // velocity feed-through from suspension contact impulses.
      raw.x += (velocity.x * 2) / omega;
      raw.z += (velocity.z * 2) / omega;
    }
    const angle = polar(camera.getWorldDirection(new Vector3())).setZ(camera.fov);
    camera.position.copy(this.eye.follow(raw, step, omega, reset));
    const view = this.angles.follow(angle, step, this.director ? omega : hood ? 11 : 13, reset, true);
    this.range = this.distance.follow(new Vector3(range, 0, 0), step, omega, reset).x;
    camera.rotation.set(view.y, view.x, 0, "YXZ");
    camera.fov = view.z;
  }
  sample(camera: PerspectiveCamera): Lens {
    const eye = camera.position.clone();
    const aim = camera.getWorldDirection(new Vector3()).multiplyScalar(this.range).add(eye);
    return Object.freeze({
      eye: Object.freeze(eye.toArray() as [number, number, number]),
      aim: Object.freeze(aim.toArray() as [number, number, number]),
      fov: camera.fov,
    });
  }
}

// Offline camera solve. The symmetric kernel has no timing lag. Extend end
// tangents instead of duplicating endpoints, which would slow consecutive takes.
export function solveTrack(path: readonly Lens[], hz = 60, seconds = 0.18) {
  if (!Number.isFinite(hz) || hz <= 0 || !Number.isFinite(seconds) || seconds <= 0 || path.length < 2)
    throw Error("Invalid lens track");
  const rows = path.map((p) => [...p.eye, ...p.aim, p.fov]);
  if (rows.some((row) => row.length !== 7 || row.some((x) => !Number.isFinite(x))))
    throw Error("Invalid lens sample");
  const last = rows.length - 1;
  const kernel = Math.max(0.5, Math.min(240, seconds * hz)),
    radius = Math.ceil(3.5 * kernel);
  const weights = Array.from({ length: 2 * radius + 1 }, (_, n) =>
    Math.exp(-0.5 * ((n - radius) / kernel) ** 2),
  );
  const norm = weights.reduce((a, b) => a + b, 0);
  const span = Math.min(last, Math.max(1, Math.round(hz * 0.16)));
  const sample = (i: number, k: number) => {
    const j = Math.min(last, Math.max(0, i));
    if (i === j) return rows[j][k];
    const off = i < 0 ? span : -span;
    return rows[j][k] + ((i - j) * (rows[j + off][k] - rows[j][k])) / off;
  };
  const fitted = rows.map((row, i) =>
    row.map((_, k) => weights.reduce((sum, w, n) => sum + w * sample(i + n - radius, k), 0) / norm),
  );
  // Do not cut through a rapidly rising terrain constraint when filtering
  // the vertical channel. Spread any shortfall smoothly over neighbouring time.
  const lift = new Float64Array(rows.length);
  for (let i = 0; i < rows.length; i++) {
    const missing = rows[i][1] - fitted[i][1] - lift[i];
    if (missing <= 0) continue;
    for (let j = Math.max(0, i - radius); j <= Math.min(last, i + radius); j++)
      lift[j] += missing * weights[j - i + radius];
  }
  return Object.freeze(
    fitted.map(([x, y, z, u, v, w, fov], i) =>
      Object.freeze({
        eye: Object.freeze([x, y + lift[i], z] as const),
        aim: Object.freeze([u, v, w] as const),
        fov,
      }),
    ),
  );
}
