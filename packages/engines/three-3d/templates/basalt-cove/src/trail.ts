import type { CoveCopy } from "./locale";
import * as DSL from "three/tsl";
const N = DSL as Record<string, any>;
import * as T from "three/webgpu";
import { mergeGeometries } from "three/addons/utils/BufferGeometryUtils.js";
import { Drive, Terrain, clamp, dt } from "./physics";
const V = T.Vector3;
export const route = [
  [-49, 59],
  [-49, 25],
  [-49, 4],
  [-49, -10],
  [-59, -23],
  [-58, -36],
  [-51, -48],
  [-44, -60],
  [-32, -69],
  [-20, -74],
  [-6, -77],
  [8, -76],
  [21, -72],
  [32, -66],
  [43, -63],
  [49, -58],
  [52, -52],
  [52, -41],
  [52, -20],
  [52, 1],
  [48, 34],
  [50, 55],
  [40, 70],
  [27, 76],
  [11, 67],
  [1, 51],
  [-12, 50],
  [-24, 65],
  [-34, 75],
  [-47, 72],
  [-49, 59],
];
const gates = [2, 7, 12, 17, 19, 23, 30];
const targets = [7, 20, 31, 41, 52, 68, 89];
const key = "basalt-cove-trail";
export class Run {
  active = true;
  start = -1;
  splits: number[] = [];
  record: number[] = [];
  max = 0;
  climb = 0;
  depth = 0;
  saved = false;
  diff = 0;
  constructor(public demo = false) {
    try {
      const a = JSON.parse(localStorage.getItem(key) || "[]");
      if (Array.isArray(a) && a.length === 7 && a.every(Number.isFinite)) this.record = a;
    } catch {}
  }
  get finish() {
    return this.current === gates.length;
  }
  get current() {
    return this.splits.length + (this.demo ? 3 : 0);
  }
  get next() {
    return route[gates[this.current] ?? 30];
  }
  elapsed(d: Drive) {
    return this.finish ? this.splits[this.splits.length - 1] : this.start < 0 ? 0 : d.time - this.start;
  }
  update(d: Drive) {
    if (!this.active || this.finish) return false;
    if (this.start < 0) {
      if (Math.abs(d.speed) < 0.42) return false;
      this.start = d.time;
    }
    this.max = Math.max(this.max, Math.abs(d.speed) * 3.6);
    this.depth = Math.max(this.depth, d.depth * 100);
    this.climb = Math.max(this.climb, d.pitch * 57.296);
    const [x, z] = this.next,
      p = d.car.p,
      k = this.current;
    const [a, b] = direction(k);
    const along = (p.x - x) * a + (p.z - z) * b;
    if (Math.abs(along) > 0.52 || Math.abs((p.x - x) * b - (p.z - z) * a) > 5.42) return false;
    const elapsed = this.elapsed(d);
    this.diff = elapsed - (this.record[k] ?? targets[k]);
    this.splits.push(elapsed);
    if (this.finish && !this.demo && (!this.record.length || this.diff < 0)) {
      this.record = this.splits.slice();
      try {
        localStorage.setItem(key, JSON.stringify(this.record));
        this.saved = true;
      } catch {}
    }
    return true;
  }
  label(d: Drive, copy: CoveCopy) {
    const k = this.current,
      t = this.elapsed(d);
    const delta = (this.diff >= 0 ? "+" : "") + this.diff.toFixed(1) + "s";
    const [x, z] = this.next,
      p = d.car.p;
    const m = Math.hypot(p.x - x, p.z - z);
    const sign = d.recovery
      ? copy.righting
      : d.tilt > 1.31
        ? copy.recover
        : d.anchor
          ? copy.cable + "  " + (d.tension / 1000).toFixed(1) + " kN"
          : d.depth > 0.87
            ? copy.intake
            : p.x > 39 && p.z > -49 && p.z < -6 && !d.low
              ? copy.lowRange
              : d.low
                ? copy.locked
                : "";
    if (!this.active) return copy.free.toUpperCase() + "   ·   T  " + copy.trial + "\n" + sign;
    if (this.demo) return copy.demo.toUpperCase() + "    " + copy.gates[k] + "   " + Math.round(m) + " m\n" + sign;
    if (this.finish)
      return (
        (this.diff < 0 ? copy.best : copy.finish) + "   " +
        t.toFixed(2) +
        " s    " + copy.personal + " " +
        this.record[6].toFixed(2) +
        "\n" +
        Math.round(this.max) +
        " km/h   " +
        Math.round(this.depth) +
        " cm   +" +
        Math.round(this.climb) +
        "°    T   " + copy.retry
      );
    const f = new V(0, 0, -1).applyQuaternion(d.car.q);
    const turn = Math.atan2((x - p.x) * f.z - (z - p.z) * f.x, (x - p.x) * f.x + (z - p.z) * f.z);
    const heading = Math.abs(turn) < 0.17 ? "↑" : Math.abs(turn) > 2.43 ? "↶" : turn > 0 ? "↖" : "↗";
    const line =
      k > 0 && t - this.splits[k - 1] < 3.4
        ? copy.split + "  " +
          this.splits[k - 1].toFixed(2) +
          " s   " +
          delta +
          "  " + (this.record.length ? copy.personal : copy.target)
        : sign;
    return (
      "0" +
      (k + 1) +
      " / 07   " +
      copy.gates[k] +
      "  " +
      heading +
      " " +
      Math.round(m) +
      " m   " +
      t.toFixed(1) +
      " s\n" +
      line
    );
  }
}
function direction(k: number) {
  const i = gates[k],
    dx = route[i][0] - route[i - 1][0],
    dz = route[i][1] - route[i - 1][1];
  const n = Math.hypot(dx, dz);
  return [dx / n, dz / n];
}
export function course(world: T.Scene, h: Terrain, maps: Record<string, T.Texture>, anchors: T.Vector3[]) {
  const staticParts: T.BufferGeometry[] = [];
  const add = (geo: T.BufferGeometry, color: number, x: number, y: number, z: number, yaw = 0) => {
    const g = geo.index ? geo.toNonIndexed() : geo;
    g.rotateY(yaw);
    g.translate(x, y, z);
    const col = new T.Color(color),
      c = new T.BufferAttribute(new Float32Array(3 * g.attributes.position.count), 3);
    for (let i = 0; i < c.count; i++) c.setXYZ(i, col.r, col.g, col.b);
    g.setAttribute("color", c);
    g.deleteAttribute("uv");
    staticParts.push(g);
  };
  function bake() {
    const mesh = new T.Mesh(
      mergeGeometries(staticParts),
      new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.74 }),
    );
    mesh.castShadow = mesh.receiveShadow = true;
    staticParts.length = 0;
    world.add(mesh);
    return mesh;
  }
  const post = (x: number, z: number, y: number, r: number, L: number, c: number, top = r) =>
    add(new T.CylinderGeometry(top, r, L, 24), c, x, y + L * 0.5, z);
  // Galvanized 13 mm wire rope and cast safety hook with a closing tongue.
  const wire = new T.MeshStandardNodeMaterial({ metalness: 0.77, roughness: 0.44 });
  const runLength = N.uniform(1),
    wireUV = N.uv();
  const strands = wireUV.x.mul(37.7).add(wireUV.y.mul(runLength).mul(393)).sin();
  wire.colorNode = N.vec3(0.103, 0.112, 0.113).mul(strands.mul(0.32).add(0.82));
  wire.normalNode = N.normalMap(
    N.vec3(strands.mul(0.16).add(0.5), strands.mul(0.12).add(0.5), 1),
    N.vec2(0.66),
  );
  const rope = new T.Mesh(new T.CylinderGeometry(0.0065, 0.0065, 1, 12), wire);
  world.add(rope);
  const steel = 0x626261;
  const curve = new T.CatmullRomCurve3(
    [
      [0, -0.206, 0],
      [0.061, -0.153, 0],
      [0.061, -0.058, 0],
      [0, -0.026, 0],
      [-0.054, -0.048, 0],
      [-0.064, -0.106, 0],
    ].map((p) => new V(...p)),
  );
  add(new T.TubeGeometry(curve, 26, 0.016, 10, false), steel, 0, 0, 0);
  add(new T.BoxGeometry(0.011, 0.109, 0.022).rotateZ(-0.48), 0x827159, -0.035, -0.151, 0);
  post(0, 0, -0.287, 0.018, 0.088, steel, 0.028);
  post(0, 0, -0.308, 0.014, 0.035, 0x413d39);
  add(new T.CylinderGeometry(0.019, 0.019, 0.069, 10).rotateX(1.57), 0x857f6e, 0, -0.204, 0);
  const hook = bake();
  const tracks = [new Ribbon(world, h, maps), new Ribbon(world, h, maps)];
  function reset() {
    for (const t of tracks) t.reset();
  }
  reset();
  function step(d: Drive, pull: boolean) {
    const p = d.car.p,
      f = new V(0, 0, -1).applyQuaternion(d.car.q);
    if (!pull) d.anchor = undefined;
    else if (!d.anchor) {
      let nearest = 21;
      for (const a of anchors) {
        const dir = a.clone().sub(p),
          l = dir.length();
        if (l > 4 && l < nearest && dir.normalize().dot(f) > 0.54) {
          d.anchor = a;
          nearest = l;
        }
      }
    }
  }
  function pose(d: Drive, t: number) {
    const heading = new V(0, 0, -1).applyQuaternion(d.car.q);
    for (let i = 0; i < 2; i++) {
      tracks[i].sample(d, i + 2, heading);
      tracks[i].update();
    }
    hook.visible = rope.visible = !!d.anchor;
    if (d.anchor) {
      rope.position.lerpVectors(d.hitch, d.anchor, 0.5);
      rope.quaternion.setFromUnitVectors(new V(0, 1, 0), d.anchor.clone().sub(d.hitch).normalize());
      hook.quaternion.copy(rope.quaternion);
      const end = d.anchor.clone().add(new V(0, -0.043, 0).applyQuaternion(rope.quaternion));
      hook.position.copy(end);
      rope.position.lerpVectors(d.hitch, end, 0.5);
      runLength.value = rope.scale.y = d.hitch.distanceTo(end);
    }
  }
  function inheritTracks(previous: { tracks: Ribbon[] }) {
    tracks.forEach((track, i) => track.inherit(previous.tracks[i]));
  }
  return { step, pose, reset, anchors, tracks, inheritTracks };
}

// Each wheel owns a continuous centreline with shared cross-sections. The first
// and last metre taper in density. Never join across water, flight or recovery.
type Sample = { x: number; z: number; nx: number; nz: number; distance: number; weight: number };
class Ribbon {
  private readonly cap = 520;
  private readonly width = 7;
  private samples: Sample[] = [];
  private geometry = new T.BufferGeometry();
  private position = new T.BufferAttribute(new Float32Array(this.cap * this.width * 3), 3).setUsage(
    T.DynamicDrawUsage,
  );
  private tread = new T.BufferAttribute(new Float32Array(this.cap * this.width * 3), 3).setUsage(
    T.DynamicDrawUsage,
  );
  private changed = false;
  private interrupted = true;
  private missed = 0;
  constructor(
    scene: T.Scene,
    private h: Terrain,
    maps: Record<string, T.Texture>,
  ) {
    this.geometry.setAttribute("position", this.position);
    this.geometry.setAttribute(
      "normal",
      new T.BufferAttribute(new Float32Array(this.cap * this.width * 3), 3),
    );
    this.geometry.setAttribute("pressure", this.tread);
    const index: number[] = [];
    for (let j = 1; j < this.cap; j++)
      for (let i = 0; i < this.width - 1; i++) {
        const k = (j - 1) * this.width + i;
        index.push(k, k + 1, k + this.width, k + 1, k + this.width + 1, k + this.width);
      }
    this.geometry.setIndex(index);
    this.geometry.setDrawRange(0, 3);
    const m = new T.MeshBasicNodeMaterial();
    const q = N.attribute("pressure", "vec3");
    const grit = N.texture(maps.sandP, N.positionWorld.xz.mul(1.91)).b;
    const edge = N.smoothstep(0.54, 0.987, q.x.abs().add(grit.sub(0.5).mul(0.12))).oneMinus();
    const lugs = q.y.mul(42).add(q.x.abs().mul(3.4)).sin().mul(0.085).add(0.86);
    m.colorNode = N.vec3(0.027, 0.02, 0.015).mul(grit.add(0.47));
    m.opacityNode = edge.mul(lugs).mul(grit.mul(0.32).add(0.73)).mul(q.z);
    m.transparent = true;
    m.depthWrite = false;
    m.side = T.DoubleSide;
    m.forceSinglePass = true;
    m.polygonOffset = true;
    m.polygonOffsetFactor = -2;
    m.polygonOffsetUnits = -2;
    const marks = new T.Mesh(this.geometry, m);
    marks.frustumCulled = false;
    scene.add(marks);
  }
  inherit(previous: Ribbon) {
    this.samples = previous.samples.slice();
    this.interrupted = previous.interrupted;
    this.missed = previous.missed;
    this.changed = true;
  }
  reset() {
    this.samples.length = 0;
    this.interrupted = true;
    this.changed = true;
    this.missed = 0;
  }
  sample(d: Drive, index: number, f: T.Vector3) {
    const w = d.wheels[index],
      p = w.center;
    if (d.recovery || d.tilt > 1.08 || w.depth > 0.14 || p.y - 0.42 > w.ground + 0.089) {
      if (++this.missed > 5 || w.depth > 0.18 || d.recovery) this.interrupted = true;
      return;
    }
    this.missed = 0;
    const old = this.samples.at(-1);
    const len = old ? Math.hypot(p.x - old.x, p.z - old.z) : 0;
    if (old && len < 0.092) return;
    if (old && len > 0.62) this.interrupted = true;
    if (old && this.interrupted) old.weight = 0;
    const nx = -f.z,
      nz = f.x;
    const weight = this.interrupted
      ? 0
      : clamp(0.597 + 0.187 * w.slip + 0.118 * clamp(Math.abs(d.speed) / 14), 0, 0.884);
    this.samples.push({ x: p.x, z: p.z, nx, nz, weight, distance: (old?.distance ?? 0) + len });
    if (this.samples.length > this.cap) this.samples.shift();
    this.changed = true;
    this.interrupted = false;
  }
  update() {
    if (!this.changed) return;
    this.changed = false;
    const a = this.samples,
      n = a.length;
    this.geometry.setDrawRange(0, Math.max(3, (n - 1) * (this.width - 1) * 6));
    if (n < 2) {
      this.position.array.fill(0, 0, this.width * 6);
      this.position.needsUpdate = true;
      return;
    }
    for (let i = 0; i < n; i++) {
      const p = a[i],
        fade = clamp((p.distance - a[0].distance) / 1.9) * clamp((a[n - 1].distance - p.distance) / 0.34);
      for (let j = 0; j < this.width; j++) {
        const u = (j * 2) / (this.width - 1) - 1,
          k = i * this.width + j;
        const x = p.x + 0.184 * u * p.nx,
          z = p.z + 0.184 * u * p.nz;
        this.position.setXYZ(k, x, this.h(x, z) + 0.023, z);
        this.tread.setXYZ(k, u, p.distance, p.weight * fade);
      }
    }
    this.position.needsUpdate = this.tread.needsUpdate = true;
  }
}
