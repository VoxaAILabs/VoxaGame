import type { CoastResources } from "./resources";
import { Cinema } from "./cinema";
import { seaAir, marineAir, updateDeck, skyRadiance, waterSky, cloudLight, blueNoise } from "./weather";
import * as T from "three/webgpu";
import * as DSL from "three/tsl";
import { clamp, Drive, waves } from "./physics";
const N = DSL as Record<string, any>;
const {
  texture,
  uniform,
  vec2,
  vec3,
  vec4,
  float,
  mix,
  smoothstep,
  positionWorld: p,
  positionLocal: l,
  screenUV,
  normalize,
} = N;
export const truckCenter = uniform(new T.Vector3()),
  axis = uniform(new T.Vector2()),
  clock = uniform(0),
  clip = uniform(-500),
  sun = new T.Vector3(
    Math.cos(-0.63) * Math.cos(0.27084),
    Math.sin(0.27084),
    Math.sin(-0.63) * Math.cos(0.27084),
  );
export const lampL = uniform(new T.Vector3()),
  lampR = uniform(new T.Vector3());
export const stopSignal = uniform(0);
export const headSlope = uniform(0);
export const caseCenter = uniform(new T.Vector3());
export const hullWater = uniform(new T.Vector4()),
  stoneWake = uniform(new T.Vector4());
const anchor = uniform(new T.Vector2(-49, 59));
const bedUV = (xz: any) =>
  xz
    .mul(vec2(1200 / 140, 1200 / 180))
    .add(600.5)
    .div(1201);
const motion = uniform(new T.Vector2());
const S = 512,
  L = 48,
  dx = L / S;
export class Pool {
  center = anchor;
  scroll = uniform(new T.Vector2());
  data = new Float32Array(S * S * 4);
  force!: T.DataTexture;
  exposure!: T.DataTexture;
  foamTex!: T.DataTexture;
  // Stream impulses independently of the world-space height atlas.
  kick = new Uint16Array(S * S * 2);
  input = new T.DataTexture(this.kick, S, S, T.RGFormat, T.HalfFloatType);
  dirty: number[] = [];
  field!: T.Texture;
  second?: T.Texture;
  compute: any[] = [];
  rt: T.RenderTarget[] = [];
  quad: T.QuadMesh[] = [];
  clear = uniform(1);
  steps = 0;
  elapsed = 0;
  lastImpact = 0;
  impactTime = -10;
  constructor(
    public renderer: T.WebGPURenderer,
    public gpu: boolean,
    public sky: T.Texture,
    public skyProbe: T.Texture,
  ) {}
  async prepare(resources: CoastResources, heights: Float32Array, facies: Float32Array, canopy: Float32Array) {
    const { gpu } = this;
    // R = solver bed height (m), G = sea flood connectivity,
    // B = isotropic distance to dry rock (>0.16 m) in meters (0..12),
    // A = isotropic distance to steep coastal cliffs/arch piers (>0.38 m) in meters (0..12).
    const gridN = 1201;
    const cellX = 140 / 1200,
      cellZ = 180 / 1200,
      cellD = Math.hypot(cellX, cellZ);
    const computeDistField = async (thresh: number) => {
      const dist = new Float32Array(gridN * gridN);
      for (let i = 0; i < dist.length; i++) dist[i] = heights[i] > thresh ? 0 : 12.0;
      for (let j = 0; j < gridN; j++) {
        if (j % 128 === 0) await resources.checkpoint();
        const row = j * gridN;
        for (let i = 0; i < gridN; i++) {
          const idx = row + i;
          let d = dist[idx];
          if (i > 0) d = Math.min(d, dist[idx - 1] + cellX);
          if (j > 0) {
            d = Math.min(d, dist[idx - gridN] + cellZ);
            if (i > 0) d = Math.min(d, dist[idx - gridN - 1] + cellD);
            if (i + 1 < gridN) d = Math.min(d, dist[idx - gridN + 1] + cellD);
          }
          dist[idx] = d;
        }
      }
      for (let j = gridN - 1; j >= 0; j--) {
        if (j % 128 === 0) await resources.checkpoint();
        const row = j * gridN;
        for (let i = gridN - 1; i >= 0; i--) {
          const idx = row + i;
          let d = dist[idx];
          if (i + 1 < gridN) d = Math.min(d, dist[idx + 1] + cellX);
          if (j + 1 < gridN) {
            d = Math.min(d, dist[idx + gridN] + cellZ);
            if (i + 1 < gridN) d = Math.min(d, dist[idx + gridN + 1] + cellD);
            if (i > 0) d = Math.min(d, dist[idx + gridN - 1] + cellD);
          }
          dist[idx] = d;
        }
      }
      return dist;
    };
    const rockDist = await computeDistField(0.16);
    const cliffDist = await computeDistField(0.38);
    const half = new Uint16Array(heights.length * 4);
    for (let i = 0; i < heights.length; i++) {
      if (i % 131072 === 0) await resources.checkpoint();
      half[4 * i] = T.DataUtils.toHalfFloat(heights[i]);
      half[4 * i + 1] = T.DataUtils.toHalfFloat(facies[4 * i + 2]);
      half[4 * i + 2] = T.DataUtils.toHalfFloat(rockDist[i]);
      half[4 * i + 3] = T.DataUtils.toHalfFloat(cliffDist[i]);
    }
    this.force = new T.DataTexture(half, 1201, 1201, T.RGBAFormat, T.HalfFloatType);
    this.force.minFilter = this.force.magFilter = T.LinearFilter;
    this.force.needsUpdate = this.input.needsUpdate = true;

    // Precompute 151x151 RGBA8 static coastal exposure & full-canopy shadow field:
    // R = E (Atlantic wave exposure, 0 in sheltered inner cove & wading channel, 1 on exposed seaward cliffs)
    // G = Vsun (true sun visibility at water y=0.08 including NorthArch upper bridge!)
    // B = Vsky (ambient hemisphere sky visibility at water y=0.08)
    // A = full canopy elevation encoded clamp((canopy + 8) / 28, 0, 1) -> self-shadows NorthArch & cliffs!
    const expN = 171;
    const expBuf = new Uint8Array(expN * expN * 4);
    const sampleGrid = (arr: Float32Array, wx: number, wz: number) => {
      const i = Math.round(clamp((wx + 70) * (1200 / 140), 0, 1200));
      const j = Math.round(clamp((wz + 90) * (1200 / 180), 0, 1200));
      return arr[j * gridN + i];
    };
    const ss = (a: number, b: number, x: number) => {
      const t = clamp((x - a) / (b - a), 0, 1);
      return t * t * (3 - 2 * t);
    };
    const leeBox = (wx: number, wz: number, cx: number, cz: number, rx: number, rz: number, w: number) =>
      1 - ss(0, w, Math.max(Math.abs(wx - cx) - rx, Math.abs(wz - cz) - rz));
    const fanAngles = [-36, -18, 0, 18, 36].map((d) => (d * Math.PI) / 180);
    const d0x = -0.74 / Math.hypot(-0.74, 0.67),
      d0z = 0.67 / Math.hypot(-0.74, 0.67);
    const fanDirs = fanAngles.map((a) => [
      d0x * Math.cos(a) - d0z * Math.sin(a),
      d0x * Math.sin(a) + d0z * Math.cos(a),
      Math.cos(a) * Math.cos(a),
    ]);
    const fanW = fanDirs.reduce((acc, f) => acc + f[2], 0);
    const rawE = new Float32Array(expN * expN);
    for (let j = 0; j < expN; j++) {
      if (j % 8 === 0) await resources.checkpoint();
      const wz = (j / (expN - 1)) * 180 - 90;
      for (let i = 0; i < expN; i++) {
        const wx = (i / (expN - 1)) * 140 - 70;
        const idx = j * expN + i;
        // A: full canopy elevation (including NorthArch bridge crown!)
        const ch = sampleGrid(canopy, wx, wz);
        expBuf[idx * 4 + 3] = Math.round(clamp((ch + 8) / 28, 0, 1) * 255);
        // G: sun visibility at y=0.08 against full canopy
        let sunBlocked = 0;
        for (let step = 0.9; step <= 26; step *= 1.55) {
          const sxp = wx + sun.x * step,
            szp = wz + sun.z * step,
            syp = 0.08 + sun.y * step;
          if (Math.abs(sxp) > 69.5 || Math.abs(szp) > 89.5) break;
          const occ = sampleGrid(canopy, sxp, szp) - syp;
          if (occ > 0.05) {
            sunBlocked = Math.max(sunBlocked, ss(0.05, 0.65, occ));
            if (sunBlocked > 0.98) break;
          }
        }
        expBuf[idx * 4 + 1] = Math.round((1 - sunBlocked) * 255);
        // B: 6-azimuth hemisphere sky visibility at y=0.08
        let skyVis = 0;
        for (let k = 0; k < 6; k++) {
          const ang = (k * Math.PI) / 3;
          const dxk = Math.cos(ang),
            dzk = Math.sin(ang);
          let maxElev = 0;
          for (const r of [1.8, 5.2, 12.5]) {
            const rx = wx + dxk * r,
              rz = wz + dzk * r;
            if (Math.abs(rx) > 69.5 || Math.abs(rz) > 89.5) break;
            const dh = Math.max(0, sampleGrid(canopy, rx, rz) - 0.08);
            maxElev = Math.max(maxElev, dh / Math.hypot(r, dh));
          }
          skyVis += 1 - maxElev * maxElev;
        }
        expBuf[idx * 4 + 2] = Math.round(clamp(skyVis / 6, 0.08, 1) * 255);
        // R: 5-ray Atlantic fetch exposure toward southwest open sea
        let eAcc = 0;
        for (const [fx, fz, wgt] of fanDirs) {
          let fetch = 42;
          let shallowStreak = 0;
          for (let r = 0.9; r <= 42; r += 2.4) {
            const rx = wx + fx * r,
              rz = wz + fz * r;
            if (Math.abs(rx) > 69.5 || Math.abs(rz) > 89.5) {
              fetch = r > 2 && sampleGrid(heights, rx - fx, rz - fz) < -0.15 ? 42 : r;
              break;
            }
            const bh = sampleGrid(heights, rx, rz);
            if (bh > 0.12) {
              fetch = r;
              break;
            }
            if (bh > -0.06) {
              shallowStreak += 1.8;
              if (shallowStreak >= 2.2) {
                fetch = r;
                break;
              }
            } else shallowStreak = 0;
          }
          eAcc += wgt * ss(10, 34, fetch);
        }
        const lee = Math.max(
          leeBox(wx, wz, -48.8, 11.0, 5.4, 19.0, 3.0),
          leeBox(wx, wz, -10.0, -12.0, 29.0, 15.0, 4.0),
        );
        rawE[idx] = ss(0.28, 0.78, eAcc / fanW) * (1 - lee);
      }
    }
    // Gentle 3x3 smoothing on E for crisp band-free coastal transition
    for (let j = 0; j < expN; j++) {
      for (let i = 0; i < expN; i++) {
        let sum = 0,
          cnt = 0;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = clamp(j + dj, 0, expN - 1);
          for (let di = -1; di <= 1; di++) {
            const ii = clamp(i + di, 0, expN - 1);
            sum += rawE[jj * expN + ii];
            cnt++;
          }
        }
        expBuf[(j * expN + i) * 4] = Math.round(clamp(sum / cnt, 0, 1) * 255);
      }
    }
    this.exposure = new T.DataTexture(expBuf, expN, expN, T.RGBAFormat, T.UnsignedByteType);
    this.exposure.minFilter = this.exposure.magFilter = T.LinearFilter;
    this.exposure.wrapS = this.exposure.wrapT = T.ClampToEdgeWrapping;
    this.exposure.needsUpdate = true;

    // Deterministic 256x256 tileable porous cellular Voronoi surf-lace texture:
    // R = delicate cellular web filaments (mean ~0.095, >80% transparent holes!)
    // G = fine broken bubble rings (mean ~0.035) -> eliminates high-mean lace.jpg white snow saturation!
    const fSide = 256,
      cells = 32,
      foamBuf = new Uint8Array(fSide * fSide * 4);
    let seed = 0x51a7c0de >>> 0;
    const rand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const ptsX = new Float32Array(cells * cells);
    const ptsY = new Float32Array(cells * cells);
    const cHash = new Float32Array(cells * cells);
    const cRad = new Float32Array(cells * cells);
    for (let i = 0; i < cells * cells; i++) {
      ptsX[i] = 0.5 + (rand() - 0.5) * 0.68;
      ptsY[i] = 0.5 + (rand() - 0.5) * 0.68;
      cHash[i] = rand();
      cRad[i] = 0.1 + 0.14 * rand();
    }
    for (let y = 0; y < fSide; y++) {
      if (y % 64 === 0) await resources.checkpoint();
      const v0 = (y + 0.5) / fSide;
      const gy = v0 * cells,
        iy = Math.floor(gy);
      for (let x = 0; x < fSide; x++) {
        const u0 = (x + 0.5) / fSide;
        const gx = u0 * cells,
          ix = Math.floor(gx);
        let f1sq = 9,
          f2sq = 9,
          h1 = 0,
          r1 = 0.14;
        for (let dj = -1; dj <= 1; dj++) {
          const cy = (iy + dj + cells) & 31;
          const dyv = iy + dj - gy;
          for (let di = -1; di <= 1; di++) {
            const cx = (ix + di + cells) & 31;
            const ci = cy * cells + cx;
            const ddx = ix + di + ptsX[ci] - gx;
            const ddy = dyv + ptsY[ci];
            const d2 = ddx * ddx + ddy * ddy;
            if (d2 < f1sq) {
              f2sq = f1sq;
              f1sq = d2;
              h1 = cHash[ci];
              r1 = cRad[ci];
            } else if (d2 < f2sq) {
              f2sq = d2;
            }
          }
        }
        const f1 = Math.sqrt(f1sq),
          edge = 0.5 * (Math.sqrt(f2sq) - f1);
        const brk =
          0.5 +
          0.5 * Math.sin(u0 * 25.1327 + Math.cos(v0 * 18.8495) * 1.4) * Math.cos(v0 * 31.4159 - u0 * 12.566);
        const web = (1 - ss(0.011, 0.036, edge)) * ss(0.32, 0.68, brk);
        const bub = (1 - ss(0.008, 0.025, Math.abs(f1 - r1))) * ss(0.54, 0.78, h1);
        const k = (y * fSide + x) * 4;
        foamBuf[k] = Math.round(clamp(web, 0, 1) * 255);
        foamBuf[k + 1] = Math.round(clamp(bub, 0, 1) * 255);
        foamBuf[k + 2] = foamBuf[k];
        foamBuf[k + 3] = 255;
      }
    }
    this.foamTex = new T.DataTexture(foamBuf, fSide, fSide, T.RGBAFormat, T.UnsignedByteType);
    this.foamTex.wrapS = this.foamTex.wrapT = T.RepeatWrapping;
    this.foamTex.generateMipmaps = true;
    this.foamTex.minFilter = T.LinearMipmapLinearFilter;
    this.foamTex.magFilter = T.LinearFilter;
    this.foamTex.needsUpdate = true;
    const fields: T.Texture[] = [];
    for (let i = 0; i < 2; i++) {
      if (gpu) {
        const t = new T.StorageTexture(S, S);
        t.type = T.HalfFloatType;
        fields.push(t);
      } else {
        const rt = new T.RenderTarget(S, S, { type: T.HalfFloatType, depthBuffer: false });
        this.rt.push(rt);
        fields.push(rt.texture);
      }
    }
    this.field = fields[0];
    this.second = fields[1];
    // Five-point basin stencil with Neumann rock walls.
    for (let i = 0; i < 2; i++) {
      const solve = (uv: any) => {
        const sample = (t: T.Texture, at: any) => texture(t, at).level(0);
        const xz = uv.sub(0.5).mul(L).add(anchor);
        const oldUV = i === 0 ? uv.add(this.scroll) : uv;
        const bed = sample(this.force, bedUV(xz)),
          source = sample(this.input, uv),
          prev = sample(fields[i], oldUV).mul(this.clear),
          h = prev.r;
        let lap = float(0),
          wall = float(0);
        for (const offset of [vec2(1, 0), vec2(-1, 0), vec2(0, 1), vec2(0, -1)]) {
          const at = oldUV.add(offset.div(S)),
            near = sample(this.force, bedUV(xz.add(offset.mul(dx))));
          const wet = near.x.lessThan(0.045);
          lap = lap.add(N.select(wet, sample(fields[i], at).x.mul(this.clear).sub(h), 0));
          wall = wall.add(N.select(wet, 0, 1));
        }
        const edge = N.max(uv.x.sub(0.5).abs(), uv.y.sub(0.5).abs());
        // Isotropic Euclidean shoreline sponge (bed.b = distance to dry rock in meters, 0..0.75 m):
        // smoothly absorbs boundary energy with zero directional artifacts or wall ringing.
        const shoreSponge = smoothstep(0.72, 0.04, bed.b).max(wall.min(1).mul(0.9));
        const decay = float(0.995)
          .sub(smoothstep(0.424, 0.498, edge).mul(0.21))
          .sub(shoreSponge.mul(0.18));
        const c2 = bed.x
          .negate()
          .clamp(0.012, 1.85)
          .mul(shoreSponge.mul(0.82).oneMinus())
          .mul(9.81 / (120 * 120 * dx * dx));
        const vel = prev.g
          .add(lap.mul(c2))
          .add(source.r.mul(gpu ? 0.285 : 0.24))
          .mul(decay);
        const nextH = h
          .add(vel)
          .clamp(-0.18, 0.18)
          .mul(float(0.999).sub(shoreSponge.mul(0.055)));
        const air = N.max(prev.b.mul(gpu ? 0.974 : 0.966), source.g)
          .max(lap.abs().mul(0.25).mul(shoreSponge.oneMinus()))
          .min(1);
        return N.select(bed.r.lessThan(0.045), vec4(nextH, vel, air, 1), vec4(0));
      };
      if (gpu) {
        this.compute.push(
          N.Fn(() => {
            const xy = N.uvec2(N.instanceIndex.mod(S), N.instanceIndex.div(S));
            N.textureStore(fields[1 - i], xy, solve(vec2(xy).add(0.5).div(S))).toWriteOnly();
          })().compute(S * S),
        );
      } else {
        const mat = new T.MeshBasicNodeMaterial();
        mat.fragmentNode = solve(screenUV);
        this.quad.push(new T.QuadMesh(mat));
      }
    }
  }
  reset() {
    this.elapsed = 0;
    this.clear.value = 0;
    this.lastImpact = 0;
    this.impactTime = -10;
  }
  impulse(x: number, z: number, size: number, k: number, air: number) {
    const u = (x - anchor.value.x + L / 2) / dx - 0.5,
      v = (z - anchor.value.y + L / 2) / dx - 0.5,
      r = size / dx;
    for (let j = Math.max(0, Math.floor(v - 2 * r)); j <= Math.min(S - 1, v + 2 * r); j++) {
      for (let i = Math.max(0, Math.floor(u - 2 * r)); i <= Math.min(S - 1, u + 2 * r); i++) {
        const d = ((u - i) ** 2 + (v - j) ** 2) / (r * r),
          index = (j * S + i) * 4,
          g = Math.exp(-d);
        if (this.data[index + 3] === 0) {
          this.data[index + 3] = 1;
          this.dirty.push(index);
        }
        this.data[index + 1] += k * g * (1 - d);
        this.data[index + 2] = Math.max(this.data[index + 2], air * g);
      }
    }
  }
  update(dt: number, drive: Drive, spray: T.Vector3[]) {
    const front = Math.max(drive.wheels[0].depth, drive.wheels[1].depth);
    const back = Math.max(drive.wheels[2].depth, drive.wheels[3].depth);
    const speedScale = clamp(Math.abs(drive.speed) / 5.6);
    drive.wheels.forEach((w, i) => {
      const cut = Math.sqrt(Math.max(0.012, 0.42 ** 2 - (w.depth - 0.42) ** 2));
      const driveSpeed = clamp((Math.abs(drive.speed) - 0.67) / 4.3);
      contactPatch[i].value.set(w.center.x, w.center.z, cut, clamp((w.depth - 0.025) / 0.235) * driveSpeed);
    });
    const bow = clamp((front - 0.14) / 0.26) * speedScale;
    hullWater.value.set(front, back, bow, speedScale);
    motion.value.set(
      drive.speed,
      clamp((Math.abs(drive.speed) - 8 / 3.6) / 3.7) * clamp((Math.max(front, back) - 0.1) / 0.24),
    );
    if (drive.impact > this.lastImpact) this.impactTime = drive.time;
    stoneWake.value.set(
      drive.splash.x,
      drive.splash.z,
      Math.max(0, drive.time - this.impactTime),
      drive.impact,
    );
    this.elapsed += dt;
    if (this.elapsed < 1 / 60 && this.clear.value !== 0 && this.steps) return;
    // Integer texel transport keeps old ripples at their original world positions.
    const p = drive.car.p,
      a = anchor.value;
    const x = dx * Math.round(p.x / dx),
      z = dx * Math.round(p.z / dx);
    this.scroll.value.set((x - a.x) / L, (z - a.y) / L);
    if (Math.max(Math.abs(x - a.x), Math.abs(z - a.y)) > 20) this.clear.value = 0;
    a.set(x, z);
    const previous = this.dirty.length;
    for (const i of this.dirty) {
      this.data[i + 1] = this.data[i + 2] = this.data[i + 3] = 0;
      this.kick[i / 2] = this.kick[i / 2 + 1] = 0;
    }
    this.dirty.length = 0;
    const speed = Math.abs(drive.speed);
    for (const w of drive.wheels) {
      const s = clamp(speed / 6) * clamp(w.depth / 0.16);
      if (!s) continue;
      this.impulse(w.center.x, w.center.z, 0.26, -0.0041 * s, 0.52 * s);
      if (speed > 1.85) {
        const forward = new T.Vector3(0, 0, -1).applyQuaternion(drive.car.q);
        const side = Math.sign(w.x);
        this.impulse(
          w.center.x - forward.z * side * 0.327,
          w.center.z + forward.x * side * 0.327,
          0.287,
          0.0046 * s,
          0.51 * s,
        );
      }
      if (w.depth > 0.3)
        this.impulse(
          (drive.car.p.x + w.center.x) * 0.5,
          (drive.car.p.z + w.center.z) * 0.5,
          0.51,
          0.00195 * s,
          0.048 * s,
        );
    }
    if (bow > 0 && drive.speed > 0) {
      const f = new T.Vector3(0, 0, -1).applyQuaternion(drive.car.q);
      for (let i = -3; i <= 3; i++) {
        const d = 2.28 - 0.023 * i * i;
        this.impulse(
          drive.car.p.x + f.x * d - f.z * i * 0.28,
          drive.car.p.z + f.z * d + f.x * i * 0.28,
          0.312,
          0.0022 * bow,
          (0.043 + (0.38 * Math.abs(i)) / 3) * bow,
        );
      }
    }
    if (drive.impact > this.lastImpact)
      this.impulse(drive.splash.x, drive.splash.z, 0.387, -0.048 * drive.impact, 0.94);
    this.lastImpact = drive.impact;
    for (const p of spray) this.impulse(p.x, p.z, 0.14, 0.0009, 0.17);
    spray.length = 0;
    for (const i of this.dirty) {
      this.kick[i / 2] = T.DataUtils.toHalfFloat(this.data[i + 1]);
      this.kick[i / 2 + 1] = T.DataUtils.toHalfFloat(this.data[i + 2]);
    }
    if (previous || this.dirty.length) this.input.needsUpdate = true;
    do {
      for (let i = 0; i < 2; i++) {
        if (this.gpu) this.renderer.compute(this.compute[i]);
        else {
          this.renderer.setRenderTarget(this.rt[1 - i]);
          this.quad[i].render(this.renderer);
        }
        this.clear.value = 1;
        this.scroll.value.set(0, 0);
        this.steps++;
      }
      this.elapsed = Math.max(0, this.elapsed - 1 / 60);
    } while (this.elapsed >= 1 / 60);
    this.renderer.setRenderTarget(null);
  }
  dispose() {
    if (this.gpu) {
      this.field?.dispose();
      this.second?.dispose();
    }
    this.force?.dispose();
    this.exposure?.dispose();
    this.foamTex?.dispose();
    this.input.dispose();
    for (const r of this.rt) r.dispose();
    for (const q of this.quad) (q.material as T.Material).dispose();
    for (const c of this.compute) c.dispose();
  }
}
function swell(at: any, count = 6, offshore?: any) {
  let h = float(0),
    slope = vec2(0);
  for (const a of waves.slice(0, count)) {
    const k = vec2(a.x, a.z),
      t = N.dot(at, k).sub(clock.mul(a.w)).add(a.phase);
    const gain = offshore && a.amp < 0.02 ? offshore.mul(0.96).oneMinus() : float(1);
    h = h.add(gain.mul(t.sin().sub(t.mul(2).cos().mul(0.085)).mul(a.amp)));
    slope = slope.add(k.mul(t.cos().add(t.mul(2).sin().mul(0.17)).mul(a.amp)).mul(gain));
  }
  if (offshore) {
    for (const [x, z, w, a, phi] of [
      [0.2834, 0.3473, 2.09, 0.103, 1.35],
      [-0.6091, 0.1693, 2.49, 0.075, 4.82],
    ]) {
      const k = vec2(x, z),
        t = N.dot(at, k).sub(clock.mul(w)).add(phi);
      h = h.add(t.sin().mul(a).mul(offshore));
      slope = slope.add(k.mul(t.cos()).mul(a).mul(offshore));
    }
  }
  return { h, slope };
}
const fieldUV = (xz: any) => xz.sub(anchor).div(L).add(0.5);
function fieldWeight(pos: any) {
  const a = pos.sub(anchor).abs();
  return smoothstep(14.25, 23.83, a.length()).oneMinus();
}
// Short horizon rays over the same scanned relief used for wheel contact.
export function sunlight(pool: Pool, pos: any) {
  let horizon = float(-10);
  for (const t of [1.4, 4, 8, 13]) {
    const pt = pos.add(vec3(sun.x, sun.y, sun.z).mul(t));
    horizon = horizon.max(texture(pool.force, bedUV(pt.xz)).r.sub(pt.y));
  }
  const underArch = pos.x.add(49).abs().lessThan(5).and(pos.z.add(1.8).abs().lessThan(2.8));
  return N.select(underArch, 0, smoothstep(-0.49, 0.22, horizon).oneMinus());
}
// Give shared subexpressions explicit TSL result types. Otherwise inferring
// the final color walks the entire rock or wave graph again at every use.
const typedVec2 = (node: any) => N.Fn(() => node, "vec2")();
const typedVec3 = (node: any) => N.Fn(() => node, "vec3")();
const typedFloat = (node: any) => N.Fn(() => node, "float")();

export function geology(maps: Record<string, T.Texture>, pool: Pool, kind: "block" | "cliff" | "floor") {
  const mat = new T.MeshPhysicalNodeMaterial();
  const isFloor = kind === "floor",
    xz = p.xz,
    geo = N.normalWorldGeometry;
  const sample = (name: string, at: any) => texture(maps[name], at).bias(-0.19).rgb;
  // Use the rasterised triangle as a guide where the interpolated normal
  // points across the face. Prevent grazing projections from dominating a cliff.
  const faceNormal = N.cross(N.dFdx(p), N.dFdy(p)).normalize().abs();
  const weights = geo
    .abs()
    .mul(isFloor ? 0.61 : 0.87)
    .add(faceNormal.mul(isFloor ? 0.39 : 0.13))
    .pow(3);
  const w = weights.div(weights.dot(vec3(1)).max(0.0001));
  const scales = p
    .mul(vec3(0.411, 0.431, 0.407))
    .add(vec3(0, p.x.mul(0.086).add(p.z.mul(0.077)), 0))
    .add(p.zxy.mul(0.238).sin().mul(0.047));
  const tri = (name: string, at: any) =>
    sample(name, at.zy).mul(w.x).add(sample(name, at.xz).mul(w.y)).add(sample(name, at.xy).mul(w.z));
  const grainUV = p.mul(1.014).add(vec3(0.217, 0.511, 0.373));
  const fresh = tri("rock", grainUV);
  const layer = tri("rock", scales).mul(0.62).add(fresh.mul(0.42)),
    burial = tri("rockP", scales);

  const facing = geo.y.abs();
  const sedimentUV = xz.add(p.y.mul(vec2(0.31, 0.82)));
  const weather = sample("rockP", sedimentUV.mul(0.043)).b;
  const strata = p.mul(vec3(0.116, 0.169, 0.118)).add(vec3(0, p.x.mul(0.044).add(p.z.mul(0.027)), 0));
  const mezz = tri("bedding", strata);
  const mesoscale = mezz.mul(vec3(0.53, 0.72, 1.04));
  const stratum = tri("rockP", p.mul(vec3(0.137, 0.386, 0.163)).add(p.zxy.mul(0.111).sin().mul(0.07)));
  const rift = smoothstep(0.54, 0.755, stratum.b).mul(stratum.r.mul(0.56).add(0.44));
  const grit = sample("sandP", sedimentUV.mul(1.36));
  const salt = sample("rockN", sedimentUV.mul(1.89)).sub(vec3(0.5, 0.5, 1));
  let color: any, norm: any, arm: any;
  const projectedNormal = (at: any, name: string) => {
    // Transform each tangent pair back into a common world basis before blending.
    const a = sample(name, at.zy).xy.sub(0.5),
      b = sample(name, at.xz).xy.sub(0.5),
      c = sample(name, at.xy).xy.sub(0.5);
    return vec3(0, a.y.negate(), a.x)
      .mul(w.x)
      .add(vec3(b.x, 0, b.y.negate()).mul(w.y))
      .add(vec3(c.x, c.y.negate(), 0).mul(w.z));
  };
  // Preserve real photogrammetry planar cleavage facets while reinforcing multi-scale basalt fracture normals:
  const rockSlope = projectedNormal(scales, "rockN")
    .mul(isFloor ? 0.71 : 0.81)
    .add(projectedNormal(grainUV, "rockN").mul(isFloor ? 0.46 : 0.61))
    .add(projectedNormal(strata, isFloor ? "rockN" : "beddingN").mul(isFloor ? 0.67 : 0.79));
  let shoreShare = float(0),
    bog = float(0),
    loam = float(0),
    turf = float(0);
  let mineral = float(1);
  if (isFloor) {
    const m = N.attribute("facies", "vec4");
    // x = distance to the closed Catmull-like spline / 8, y = signed water
    // column, z = distance falloff from flood-connected sea, w = smoothed grade.
    const grade = m.w;
    const pebbleWeight = smoothstep(1.35, 1.99, p.y)
      .oneMinus()
      .mul(m.z)
      .mul(smoothstep(0.3, 0.61, grade).oneMinus())
      .mul(smoothstep(0.12, 0.39, faceNormal.y.oneMinus()).oneMinus());
    shoreShare = pebbleWeight;
    const rockWeight = pebbleWeight.oneMinus();
    mineral = rockWeight;
    // One physical projection, 2.16 m per scan. Trace front to back through
    // the measured relief and refine the first intersection inside the last layer.
    const dist = N.distance(N.cameraPosition, p);
    const ray = normalize(N.cameraPosition.sub(p));
    const uv = xz.div(2.16).add(xz.yx.mul(0.77).sin().mul(0.021));
    const ndv = N.dot(geo, ray).abs();
    const grazingFade = smoothstep(0.168, 0.72, ndv).mul(smoothstep(0.195, 0.736, ray.y.abs()));
    const dx = N.dFdx(uv),
      dy = N.dFdy(uv);
    const reach = ray.xz
      .div(ray.y.abs().max(0.49))
      .mul(0.0205 / 2.16)
      .mul(grazingFade)
      .mul(smoothstep(3.4, 10, dist).oneMinus())
      .mul(shoreShare);
    const lod = uv.fwidth().length().mul(2048).max(1).log2().min(5);
    const parallax = N.Fn(() => {
      const hit = float(0.5).toVar();
      N.If(dist.lessThan(10).and(shoreShare.greaterThan(0.03)).and(grazingFade.greaterThan(0.015)), () => {
        const t = float(0).toVar();
        const sampleHeight = (depth: any) =>
          texture(maps.shoreP, uv.add(reach.mul(depth.oneMinus().sub(0.5)))).level(lod).b;
        N.Loop(16, () => {
          t.addAssign(1 / 16);
          N.If(t.oneMinus().lessThanEqual(sampleHeight(t)), () => {
            N.Break();
          });
        });
        const lo = t.sub(1 / 16).toVar(),
          hi = t.toVar();
        N.Loop(4, () => {
          const mid = lo.add(hi).mul(0.5).toVar();
          N.If(mid.oneMinus().greaterThan(sampleHeight(mid)), () => {
            lo.assign(mid);
          }).Else(() => {
            hi.assign(mid);
          });
        });
        hit.assign(lo.add(hi).mul(0.5));
      });
      return uv.add(reach.mul(hit.oneMinus().sub(0.5)));
    })();
    // Keep the unperturbed screen footprint across visibility discontinuities.
    const a = ["shore", "shoreN", "shoreP"].map(
      (key) => texture(maps[key], parallax).grad(dx.mul(0.88), dy.mul(0.88)).rgb,
    );
    let penumbra: any = float(1);
    if (pool.gpu)
      penumbra = N.Fn(() => {
        const shade = float(0).toVar();
        N.If(dist.lessThan(19).and(shoreShare.greaterThan(0.08)), () => {
          const surface = texture(maps.shoreP, parallax).level(lod).b.toVar();
          N.Loop(8, ({ i }: any) => {
            const t = float(i).add(1).mul(0.101);
            const st = parallax.add(
              vec2(sun.x, sun.z)
                .mul(0.0205 / 2.16 / sun.y)
                .mul(t),
            );
            const h = texture(maps.shoreP, st).level(lod).b;
            shade.assign(
              shade.max(smoothstep(0.012, 0.143, h.sub(surface).sub(t)).mul(t.mul(0.633).oneMinus())),
            );
          });
        });
        return shade
          .mul(0.64)
          .mul(smoothstep(8, 19, dist).oneMinus())
          .oneMinus();
      })();
    const stones = a[0].mul(penumbra).mul(vec3(0.74, 0.77, 0.8));
    const gritBed = grit.b.mul(vec3(0.21, 0.19, 0.15));
    // Calibrate exposed shelf.bin bedrock to match dark Icelandic volcanic basalt cliffs
    const beds = layer
      .mul(vec3(0.28, 0.3, 0.34))
      .add(mesoscale.mul(0.055))
      .add(gritBed.mul(vec3(0.055, 0.06, 0.07)));
    color = mix(stones, beds, rockWeight);
    const relief = N.attribute("relief", "vec4");
    const hairline = smoothstep(0.25, 0.67, relief.y.mul(0.72).add(grit.b.mul(0.28)));
    const broken = smoothstep(0.18, 0.715, mix(a[2].b, burial.b, rockWeight))
      .mul(0.55)
      .add(0.681);
    color = color.mul(broken);
    const basalt = mix(vec3(0.56, 0.663, 0.72), vec3(1.068, 1.057, 0.996), smoothstep(0.17, 0.8, relief.z));
    color = color.mul(basalt).mul(relief.x.mul(0.83).add(0.441)).mul(hairline.mul(0.419).add(0.751));
    color = mix(color, color.mul(vec3(0.65, 0.74, 0.846)), relief.w.mul(0.42));
    const profile = weather.mul(0.49).add(0.762);
    color = mix(
      color.mul(profile),
      stones.mul(relief.x.mul(0.39).add(0.74)).mul(a[2].r.mul(0.67).add(0.4)),
      shoreShare.mul(0.94),
    );
    arm = mix(a[2], burial, rockWeight);
    const pebble = a[1].xy.sub(0.5).mul(1.22);
    norm = mix(vec3(pebble.x, 0, pebble.y.negate()), rockSlope, rockWeight);
  } else {
    // Cold charcoal-slate Icelandic volcanic basalt unified across all real Poly Haven photogrammetry scans:
    // Removes cyan/green shadow cast while boosting real photographed mineral cleavage & crevice AO!
    const cool = kind === "cliff" ? vec3(0.46, 0.49, 0.54) : vec3(0.45, 0.49, 0.55);
    const baseRock = layer
      .mul(cool)
      .mul(vec3(0.88, 0.91, 0.97))
      .mul(stratum.r.mul(0.64).add(0.48));
    if (kind === "cliff") {
      const scanV = N.attribute("color", "vec3");
      // R = normalized real scan mineral contrast, G = real scan photographed AO, B = real scan roughness
      const cleavage = smoothstep(0.21, 0.58, burial.b.add(stratum.r.mul(0.36)));
      const scanTone = scanV.r.mul(1.04).add(0.32).mul(cleavage.mul(0.33).add(0.74));
      const scanAO = scanV.g.mul(0.78).add(0.22);
      color = baseRock.mul(scanTone).mul(scanAO);
      arm = vec3(burial.r.mul(scanAO), mix(burial.g, scanV.b, 0.55), burial.b);
    } else {
      color = baseRock;
      arm = burial;
    }
    norm = rockSlope;
    // Sub-arctic peat & moss strictly on genuine upward-facing weathered ledges (geo.y > 0.74)
    // with sharp organic breakup — never spray-painted on vertical or rounded cliff flanks.
    const ledgeBreak = smoothstep(
      0.46,
      0.8,
      weather.mul(0.62).add(stratum.b.mul(0.48)).add(grit.b.mul(0.14)),
    );
    const peat = smoothstep(0.74, 0.9, geo.y)
      .mul(smoothstep(2.4, 5.6, p.y))
      .mul(ledgeBreak);
    color = mix(color, vec3(0.044, 0.058, 0.026).mul(grit.b.mul(1.1).add(0.34)), peat.mul(0.62));
  }

  const ridge = rift.mul(0.56).add(0.63).mul(mesoscale.r.mul(3.25).add(0.788));
  const erosion = weather.mul(0.64).add(stratum.b.mul(0.36));
  const rust = smoothstep(0.584, 0.743, erosion)
    .mul(smoothstep(0.041, 0.147, layer.r))
    .mul(mineral.mul(0.53).add(0.47));
  const patina = mix(vec3(0.657, 0.802, 0.961), vec3(1.41, 0.906, 0.639), rust);
  const moss = smoothstep(0.62, 0.88, stratum.b.add(weather.sub(0.52).mul(1.45)))
    .mul(smoothstep(0.36, 0.66, grit.b))
    .mul(smoothstep(2.1, 5.4, p.y))
    .mul(smoothstep(0.74, 0.91, geo.y))
    .mul(mineral)
    .mul(0.58);
  color = color
    .mul(mix(ridge, float(1), shoreShare.mul(0.87)))
    .mul(mix(patina, vec3(0.924, 0.976, 1.03), shoreShare))
    .mul(mix(vec3(1), vec3(0.76, 0.9, 0.54), moss));
  const lichen = smoothstep(0.58, 0.8, weather.mul(0.46).add(stratum.b.mul(0.37)).add(grit.r.mul(0.24)))
    .mul(smoothstep(2.6, 6.8, p.y))
    .mul(smoothstep(0.73, 0.9, geo.y))
    .mul(mineral);
  color = mix(color, vec3(0.052, 0.062, 0.041).mul(grit.r.mul(0.72).add(0.34)), lichen.mul(0.46));
  if (isFloor) {
    const m = N.attribute("facies", "vec4");
    const gritNoise = grit.b.sub(0.5);
    const mottling = weather.sub(0.5).add(stratum.b.sub(0.47).mul(0.46));
    const off = m.x.mul(8);
    const cut = off.add(mottling.mul(0.35)).add(gritNoise.mul(0.13));
    const rut = smoothstep(0.137, 0.507, cut.sub(0.895).abs()).oneMinus();
    const crown = smoothstep(0.11, 0.67, cut).oneMinus();
    const shoulder = smoothstep(1.37, 3.35, off.add(mottling.mul(2.09)).add(gritNoise.mul(0.54)));
    const cliff = smoothstep(0, 0.088, m.w.add(mottling.mul(0.068)).sub(shoulder.mul(0.36)).sub(0.175)).max(
      smoothstep(0.72, 0.86, geo.y)
        .oneMinus()
        .mul(smoothstep(3.0, 5.5, off)),
    );
    const climb = smoothstep(40, 46, p.x)
      .mul(smoothstep(-37, -30, p.z))
      .mul(smoothstep(-9, -4, p.z).oneMinus());
    // The eastern saddle is graded through the rock. Keep dark peat and
    // broken stone in the travelled strip, with exposed bedrock on the banks.
    const saddle = smoothstep(42, 46, p.x)
      .mul(smoothstep(9, 15, p.z))
      .mul(smoothstep(30, 37, p.z).oneMinus())
      .mul(smoothstep(1.76, 3.09, cut).oneMinus());
    const soil = smoothstep(1.39, 2.09, p.y).mul(cliff.max(climb).oneMinus().max(saddle));
    const banks = smoothstep(-0.064, 0.006, m.y.mul(0.51).sub(0.064));
    const v = xz.add(xz.yx.mul(0.659).sin().mul(0.086));
    const tile = (u: any, x: number, y: number) => {
      if (pool.gpu) {
        const id = N.int(x + 2 * y);
        const rgb = texture(maps.moor, u).depth(id);
        const normal = texture(maps.moorN, u).depth(id);
        const luminance = N.dot(rgb.rgb, vec3(0.2126, 0.7152, 0.0722));
        const grade = [
          vec3(1.04, 0.986, 0.955),
          vec3(0.87, 1.023, 0.645),
          vec3(1.16, 1.08, 1),
          vec3(0.98, 0.986, 1.02),
        ][x + 2 * y];
        return [
          mix(vec3(luminance), rgb.rgb, 0.46)
            .mul(grade.mul(grade))
            .mul(normal.a.mul(0.55).add(0.45))
            .mul(rgb.a.mul(0.61).add(0.702)),
          normal.rgb,
        ];
      }
      const st = u
        .fract()
        .mul(0.499512)
        .add(vec2(0.000244 + x * 0.5, 0.000244 + y * 0.5));
      return ["moor", "moorN"].map(
        (k) => texture(maps[k], st).grad(N.dFdx(u).mul(0.499512), N.dFdy(u).mul(0.499512)).rgb,
      );
    };
    const mud = tile(v.mul(0.46), 0, 0),
      grass = tile(v.mul(0.282), 1, 0),
      track = tile(v.mul(0.346), 0, 1),
      chips = tile(v.mul(0.66), 1, 1);
    const fragments = smoothstep(0.3, 0.84, shoulder.mul(0.61).add(mottling).add(grit.b.mul(0.52))).mul(
      rut.mul(0.87).oneMinus(),
    );
    const heather = smoothstep(0.43, 0.824, weather.mul(0.69).add(stratum.b.mul(0.37)));
    const brush = mix(vec3(0.19, 0.35, 0.231), vec3(0.427, 0.351, 0.292), heather);
    turf = shoulder
      .max(crown.mul(smoothstep(0.42, 0.67, weather.add(gritNoise.mul(0.3)))).mul(0.62))
      .mul(banks.oneMinus());
    const trail = mix(mix(mud[0], track[0], rut.mul(0.92)), chips[0].mul(vec3(0.69, 0.773, 0.91)), fragments);
    const nn = mix(mix(mix(mud[1], track[1], rut), chips[1], fragments), grass[1], turf);
    const soilN = nn.xy
      .sub(0.5)
      .mul(climb.mul(0.26).add(1.39))
      .add(sample("rockN", v.mul(3.78)).xy.sub(0.5).mul(climb.mul(0.38).add(0.24)));
    bog = rut.mul(0.61).max(banks).mul(soil);
    loam = soil.mul(turf.oneMinus());
    const windScour = smoothstep(0.27, 0.78, weather.mul(0.4).add(stratum.r.mul(0.54)).add(grit.b.mul(0.32)));
    const ragged = turf.mul(mix(0.29, 1, windScour)).mul(fragments.mul(0.48).oneMinus());
    const ground = mix(trail.mul(rut.mul(0.38).oneMinus()), grass[0].mul(brush), ragged)
      .mul(mottling.mul(0.68).add(0.97))
      .mul(grit.b.mul(0.56).add(0.72))
      .mul(banks.mul(0.58).oneMinus());
    color = mix(color, ground.mul(saddle.mul(0.16).oneMinus()), soil);
    const turfRelief = turf.mul(0.34).mul(smoothstep(0.091, 0.45, m.w));
    norm = mix(norm, vec3(soilN.x, 0, soilN.y.negate()).add(rockSlope.mul(turfRelief)), soil);
    arm = mix(arm, vec3(nn.b.mul(0.18).add(0.77), nn.b, grit.b.mul(0.43).add(0.32)), soil);
    mineral = mineral.mul(soil.oneMinus());
  }
  arm = typedVec3(arm);
  color = typedVec3(color);
  norm = typedVec3(norm);
  // The faster front precedes the slower drainage film. A narrow tongue
  // rises by 14 cm, or ~1.5 m horizontally on the western gravel apron.
  const phase = clock.mul(1.11).sub(p.x.mul(0.19)).add(p.z.mul(0.131)).add(weather.mul(0.49));
  const lap = phase.sin().mul(0.5).add(0.5);
  const drain = phase.sub(0.98).sin().mul(0.5).add(0.5).max(lap);
  const wash = smoothstep(-0.028, 0.036, lap.mul(0.146).add(0.029).add(grit.b.mul(0.036)).sub(p.y)).mul(
    shoreShare,
  );
  const wave = swell(xz, 3).h.add(texture(pool.field, fieldUV(xz)).r.mul(fieldWeight(xz)));
  const depth = wave.sub(p.y);
  const cavity = arm.r.mul(0.59).add(arm.b.mul(0.41)).clamp(0, 1);
  const tide = wave
    .mul(0.51)
    .add(0.32)
    .add(facing.oneMinus().mul(0.24))
    .add(erosion.sub(0.48).mul(0.62))
    .add(grit.b.sub(0.48).mul(0.145))
    .add(cavity.oneMinus().mul(0.074));
  const capillary = smoothstep(
    0.32,
    0.74,
    p.y
      .sub(drain.mul(0.18))
      .sub(wave.mul(0.47))
      .sub(erosion.sub(0.5).mul(0.32))
      .add(grit.b.sub(0.5).mul(0.13)),
  );
  const dry = typedFloat(mix(smoothstep(-0.21, 0.325, p.y.sub(tide)), capillary, shoreShare));

  const pore = smoothstep(0.025, 0.64, p.y.add(0.22)).mul(grit.b.sub(0.54));
  const micro = salt.mul(0.36).add(vec3(pore, 0.0, pore.mul(0.49)).mul(0.26));
  const slope = norm
    .mul(2.083)
    .add(micro.mul(mineral.mul(0.96).add(0.082)))
    .add(rockSlope.mul(0.18).mul(mineral));
  const sunVec = vec3(sun.x, sun.y, sun.z);
  const geoSun = N.dot(geo, sunVec);
  const offset = xz.sub(truckCenter.xz);
  const distant = smoothstep(13, 28, offset.length());
  // Full-canopy horizon self-shadowing (INCLUDING NorthArch's elevated 12m bridge span!) computed BEFORE worldNormal
  // so shadowed backlit basalt cliffs project out ALL sunward normal tilt -> MATHEMATICALLY ZERO golden dots/slashes!
  const canopyAt = (atXZ: any) =>
    isFloor
      ? texture(pool.force, bedUV(atXZ)).r
      : texture(pool.exposure, bedUV(atXZ).clamp(0.001, 0.999)).a.mul(28).sub(8);
  let blocked = float(0);
  const shadowSteps = isFloor
    ? [0.9, 2.4, 5.2, 10.5, 19.0]
    : pool.gpu
      ? [0.45, 1.2, 2.8, 6.8, 16.0]
      : [0.6, 2.4, 9.0];
  for (const step of shadowSteps) {
    const hi = p.add(sunVec.mul(step));
    const range = canopyAt(hi.xz).sub(hi.y);
    blocked = blocked.max(smoothstep(isFloor ? -0.08 * step : -0.35, isFloor ? 0.16 * step : 0.15, range));
  }
  const cliffCanopyShadow = isFloor ? float(0) : blocked.mul(distant);
  // When EITHER dot(faceN, sun) <= 0.10 OR cliffCanopyShadow == 1, dot(worldNormal, sunVec) <= 0.0 -> ZERO direct sun leaks!
  const viewDir = normalize(N.cameraPosition.sub(p));
  const rawNf = N.cross(N.dFdx(p), N.dFdy(p)).normalize();
  const faceN = N.select(N.dot(rawNf, viewDir).lessThan(0), rawNf.negate(), rawNf);
  const nfSun = N.dot(faceN, sunVec);
  const sunFaceGate = isFloor ? float(1) : smoothstep(0.1, 0.28, nfSun);
  const sunSafeGate = isFloor ? float(1) : typedFloat(sunFaceGate.mul(cliffCanopyShadow.oneMinus()));
  const grazingMicroDamp = isFloor ? float(1) : smoothstep(0.08, 0.36, N.dot(faceN, viewDir).abs());
  const backlitSlopeDamp = isFloor
    ? float(1)
    : mix(0.47, 1.0, smoothstep(-0.08, 0.28, geoSun.min(nfSun))).mul(grazingMicroDamp);
  const rawWorldNormal = normalize(
    geo.add(
      slope
        .sub(geo.mul(N.dot(slope, geo)))
        .mul(wash.mul(0.83).oneMinus())
        .mul(backlitSlopeDamp),
    ),
  );
  const stabilizedN = rawWorldNormal.add(faceN.mul(sunSafeGate.oneMinus().mul(0.065)));
  const sunwardLeak = N.dot(stabilizedN, sunVec).max(0).mul(sunSafeGate.oneMinus());
  const worldNormal = isFloor
    ? rawWorldNormal
    : normalize(stabilizedN.sub(sunVec.mul(sunwardLeak.mul(1.01))));
  const q = xz.add(vec2(0.34, 0.46).mul(p.y));
  const c1 = sample(
    "optics",
    q
      .mul(0.091)
      .add(vec2(0.007, -0.007).mul(clock))
      .add(q.yx.mul(2.7).add(clock.mul(0.45)).sin().mul(0.016)),
  );
  const c2 = sample(
    "optics",
    q.yx
      .mul(0.068)
      .add(vec2(-0.004, 0.008).mul(clock))
      .add(q.mul(4.1).sub(clock.mul(0.55)).cos().mul(0.01)),
  );
  const light = c1.add(c2.mul(0.71)).pow(1.23).mul(0.87).add(0.897);
  const caustic = smoothstep(0.008, 0.137, depth).mul(depth.max(0).mul(-0.71).exp());
  const local = vec2(N.dot(axis, offset), N.dot(vec2(axis.y, axis.x.negate()), offset)).abs();
  const occlusion = local.div(vec2(2.07, 1.06)).pow(3).dot(vec2(1)).mul(-1.1).exp();
  const contact = local.sub(vec2(1.32, 0.895)).div(vec2(0.464, 0.323)).length().pow(2).negate().exp();
  const clearance = smoothstep(0.75, 1.39, truckCenter.y.sub(p.y));
  const ao = occlusion
    .mul(mix(0.967, 0.413, clearance))
    .oneMinus()
    .mul(contact.mul(0.98).mul(clearance.oneMinus()).oneMinus());
  const luggage = p.sub(caseCenter);
  const foot = vec2(N.dot(axis, luggage.xz), N.dot(vec2(axis.y, axis.x.negate()), luggage.xz));
  const boxAO = foot
    .abs()
    .div(vec2(0.68, 0.54))
    .pow(2)
    .dot(vec2(1))
    .mul(-1.2)
    .exp()
    .mul(smoothstep(0.045, 0.42, luggage.y.abs()).oneMinus());
  // A submerged tyre still occludes the bed. Bounce skylight into the
  // rest of the hull footprint only once across the two transport layers.
  const occl = isFloor
    ? mix(
        ao,
        float(0.67).add(ao.mul(0.33)),
        pool.gpu ? shoreShare.mul(smoothstep(-0.032, 0.179, depth)).mul(contact.oneMinus()) : 0,
      ).mul(boxAO.mul(0.64).oneMinus())
    : float(1);

  // A single dielectric lobe. At saturation the IOR gives exactly F0=.02.
  // Calibrate dry foreshore pebbles to authentic dark volcanic Icelandic shingle while keeping wet submerged pebbles crisp.
  const wet = color.mul(mix(vec3(0.376, 0.417, 0.448), vec3(0.31, 0.34, 0.37), shoreShare));
  const dryColor = isFloor ? color.mul(mix(vec3(1), vec3(0.36, 0.37, 0.4), shoreShare)) : color;
  const albedo = typedVec3(mix(wet, dryColor, dry).mul(cavity.mul(0.52).add(0.53)));
  const shoreDistance = texture(pool.force, bedUV(p.xz)).g;
  const saltWater = smoothstep(0.14, 0.73, shoreDistance).mul(smoothstep(1.08, 1.594, p.y).oneMinus());
  const dryStone = pool.gpu
    ? saltWater
        .oneMinus()
        .mul(mineral)
        .mul(isFloor ? loam.max(turf).max(bog).oneMinus().clamp(0, 1) : 1)
    : float(0);
  // Organic capillary moisture & wave-splash wet rock transition:
  // varies naturally with macro exposure, rock fractures, and cavities (no ruler-straight black band).
  const macroSplash = sample("rockP", xz.mul(0.032).add(vec2(0.17, 0.43))).b;
  const fissureWick = sample("rockP", vec2(xz.x.add(xz.y).mul(0.19), p.y.mul(0.09))).r;
  const wetCrest = float(0.26)
    .add(macroSplash.mul(0.74))
    .add(fissureWick.mul(0.46))
    .add(erosion.sub(0.48).mul(0.38))
    .add(cavity.oneMinus().mul(0.28));
  const tideBand = pool.gpu
    ? smoothstep(wetCrest.sub(0.36), wetCrest.add(0.58), p.y)
        .oneMinus()
        .mul(saltWater)
        .mul(shoreShare.oneMinus())
        .mul(isFloor ? smoothstep(0.061, 0.42, geo.y.oneMinus()) : 1)
    : float(0);
  const grainAO = smoothstep(0.18, 0.83, cavity).mul(0.411).add(0.589);
  mat.colorNode = albedo.mul(occl).mul(mix(vec3(1), light, caustic));
  if (pool.gpu) {
    const saturation = mix(vec3(1), vec3(0.66, 0.695, 0.725), tideBand.mul(dry));
    mat.colorNode = (mat.colorNode as any).mul(saturation);
    if (isFloor) {
      const field = N.Fn(() => {
        const uv = p.xz.mul(0.72).add(vec2(0.062, -0.074).mul(clock));
        const f = texture(maps.optics, uv.mul(0.56).add(texture(maps.rockN, uv.mul(0.12)).xy.mul(0.067))).r;
        const b = texture(maps.optics, uv.yx.mul(0.468).sub(vec2(0.011, -0.048).mul(clock))).g;
        return f.mul(0.73).add(b.mul(0.92)).pow(2).mul(2.55).min(1.85);
      })();
      mat.colorNode = (mat.colorNode as any).mul(
        field.sub(0.115).mul(caustic).mul(0.933).add(1).mul(shoreShare.mul(caustic).mul(0.32).add(1)),
      );
    }
  }
  mat.aoNode = grainAO.mul(occl);
  mat.metalness = 0;
  // Unresolved wet microcavities shadow grazing reflections. Compensate
  // the tint so that Three's dielectric specular F0 remains invariant.
  const visibility = mix(0.157, 1, dry);
  const shorelineRock = pool.gpu && !isFloor ? tideBand : float(0);
  const backlitSpecGate = isFloor
    ? float(1)
    : mix(0.03, 1.0, sunSafeGate).mul(mix(0.35, 1.0, grazingMicroDamp));
  mat.specularIntensityNode = (
    pool.gpu ? mix(mix(visibility, 0.215, dryStone), 0.019, shorelineRock) : visibility
  ).mul(backlitSpecGate);
  mat.specularColorNode = vec3(mix(mix(float(1).div(visibility), 0.864, dryStone), 0.454, shorelineRock));
  mat.clearcoat = 0;
  mat.iorNode = mix((1 + Math.sqrt(0.02)) / (1 - Math.sqrt(0.02)), 1.49, dry);
  mat.normalNode = normalize(N.cameraViewMatrix.mul(vec4(worldNormal, 0)).xyz);
  const wetRough = arm.g
    .mul(0.084)
    .add(cavity.mul(0.068))
    .add(grit.b.mul(0.098))
    .add(0.205)
    // Broaden subpixel highlights on wet grains while retaining the dielectric lobe.
    .add(shoreShare.mul(0.019))
    .clamp(0.343, 0.417);
  mat.roughnessNode = mix(wetRough, arm.g.mul(0.15).add(0.715), dry);
  if (isFloor)
    mat.roughnessNode = mix(mix(mat.roughnessNode, arm.g.mul(0.27).add(0.414), loam), float(0.249), bog).mul(
      wash.mul(0.248).oneMinus(),
    );
  if (pool.gpu) {
    if (isFloor)
      mat.roughnessNode = mix(
        mat.roughnessNode,
        N.float(0.71).add(arm.g.mul(0.138)),
        loam.mul(bog.mul(0.63).oneMinus()),
      );
    const chalk = arm.g.mul(0.138).add(0.769).add(grit.b.sub(0.5).mul(0.042)).clamp(0.75, 0.92);
    mat.roughnessNode = mix(
      mix(mat.roughnessNode, chalk, dryStone),
      float(0.145).add(grit.r.mul(0.115)),
      tideBand,
    );
    if (!isFloor) {
      const nDx = N.dFdx(geo),
        nDy = N.dFdy(geo);
      const normalVarFloor = N.dot(nDx, nDx).add(N.dot(nDy, nDy)).mul(0.85).sqrt().clamp(0, 0.35);
      const backlitDryFloor = sunSafeGate.oneMinus().mul(dry).mul(0.88);
      mat.roughnessNode = (mat.roughnessNode as any)
        .max(normalVarFloor.add(0.45).mul(dry))
        .max(backlitDryFloor);
    }
    if (!isFloor) {
      const level = texture(pool.force, bedUV(p.xz)).r;
      const seated = smoothstep(0.003, 0.108, p.y.sub(level))
        .oneMinus()
        .mul(smoothstep(1.59, 2.76, p.y));
      mat.colorNode = (mat.colorNode as any).mul(mix(vec3(1), vec3(0.346, 0.312, 0.251), seated));
      // The contact layer casts occlusion only. Burial does not wet a highland rock.
    }
  }
  // Contact occlusion from the surrounding elevation samples, independent of sun azimuth.
  let pocket = float(0);
  for (const dir of [
    [1, 0],
    [-1, 0],
    [0, 1],
    [0, -1],
  ]) {
    const rim = texture(pool.force, bedUV(xz.add(vec2(...dir).mul(0.51)))).r;
    pocket = pocket.add(smoothstep(0.05, 0.84, rim.sub(p.y)));
  }
  mat.aoNode = (mat.aoNode as any).mul(pocket.mul(-0.268).exp());
  mat.specularIntensityNode = (mat.specularIntensityNode as any).mul(cliffCanopyShadow.mul(0.985).oneMinus());
  // Suppress 99.5% of unshadowed through-rock direct sunlight inside full-canopy shadows (emissiveNode preserves
  // cool Icelandic ambient skylight -> ZERO golden dotted/cracked creases on the backlit arch!)
  mat.colorNode = (mat.colorNode as any).mul(
    blocked
      .mul(distant)
      .mul(isFloor ? 0.49 : 0.995)
      .oneMinus(),
  );
  if (!isFloor) mat.emissiveNode = albedo.mul(vec3(0.105, 0.116, 0.134)).add(vec3(0.002, 0.0025, 0.0032));
  // Twin asymmetric dipped beams in the interpolated chassis frame.
  const fwd = N.dot(axis, offset),
    side = N.dot(vec2(axis.y, axis.x.negate()), offset);
  const axial = fwd.sub(2.19);
  const cone = side.abs().sub(0.69).div(axial.max(0.34).mul(0.315).add(0.24));
  const vertical = p.y
    .sub(truckCenter.y)
    .sub(0.408)
    .sub(fwd.mul(headSlope))
    .add(axial.mul(0.123))
    .div(axial.max(0).mul(0.127).add(0.125));
  const beam = cone
    .mul(cone)
    .add(vertical.mul(vertical))
    .negate()
    .exp()
    .mul(smoothstep(0, 0.43, axial))
    .mul(smoothstep(5, 16, axial).oneMinus());
  const spill = albedo
    .mul(vec3(1.038, 0.857, 0.579))
    .add(vec3(0.013, 0.01, 0.007))
    .mul(beam)
    .mul(blocked.mul(0.62).add(0.41));
  mat.emissiveNode = (mat.emissiveNode ?? vec3(0)).add(spill);
  // Restrict the stop-light spill to the surface behind the bumper.
  if (isFloor) {
    const stopFoot = vec2(fwd.add(2.68), side.abs().sub(0.776)).div(vec2(0.89, 0.415));
    const stopWash = N.dot(stopFoot, stopFoot)
      .negate()
      .exp()
      .mul(stopSignal)
      .mul(smoothstep(1.81, 2.62, fwd.negate()))
      .mul(geo.y.max(0));
    mat.emissiveNode = (mat.emissiveNode as any).add(vec3(0.024, 0.00168, 0.00079).mul(stopWash));
  }
  // Scattered skylight between opposing rock faces. Preserve local detail
  // even where both the shadow map and height atlas occlude direct light.
  const fill = N.smoothstep(0.12, 0.64, p.y)
    .mul(geo.y.abs().mul(0.72).oneMinus())
    .mul(pocket.mul(0.45).add(0.4).min(1));
  mat.emissiveNode = (mat.emissiveNode as any).add(
    layer
      .mul(vec3(0.16, 0.18, 0.215))
      .add(vec3(0.004, 0.005, 0.007))
      .mul(fill),
  );
  if (pool.gpu) {
    const arch = smoothstep(5.73, 12, p.y)
      .oneMinus()
      .mul(smoothstep(-1.3, 0.4, p.y));
    const bounce = geo.y.negate().mul(0.68).add(0.34).max(0).mul(arch);
    mat.emissiveNode = (mat.emissiveNode as any).add(
      vec3(0.005, 0.011, 0.016).mul(bounce).mul(layer.mul(3.2).add(0.42)),
    );
  }
  const cloudShadow = sample("rockP", xz.mul(0.0121).sub(vec2(0.00094, -0.00043).mul(clock))).b;
  mat.colorNode = (mat.colorNode as any).mul(smoothstep(0.31, 0.77, cloudShadow).mul(0.27).add(0.802));
  // Wet basalt and shingle contain many unresolved grazing microfacets.
  // Compress the brightest radiance continuously while preserving hue;
  // the free-water, puddle, sky and light sources retain their full range.
  const radiance = pool.gpu ? N.output.rgb.mul(cloudLight(p).mul(0.73).add(0.253)) : N.output.rgb;
  const energy = N.dot(radiance, vec3(0.2126, 0.7152, 0.0722));
  const excess = energy.sub(0.42).max(0);
  const shoulder = energy.min(0.42).add(excess.div(excess.mul(1.36).add(1)));
  const limit = mix(N.float(1), shoulder.div(energy.max(0.00001)), smoothstep(1.6, 2.74, p.y).oneMinus());
  // A rough vesicular mineral has no mirror film. Roll off only the
  // unresolved grazing peak, keeping diffuse variation and the wet foreshore.
  const peak = energy.sub(0.139).max(0);
  const stoneLight = energy.min(0.139).add(peak.div(peak.mul(5.77).add(1)));
  const lip = kind === "block" ? 0.032 : 0.091;
  const reflectedPeak = energy.sub(lip).max(0);
  const wetStoneLight = energy
    .min(lip)
    .add(reflectedPeak.div(reflectedPeak.mul(kind === "block" ? 25.4 : 12.8).add(1)));
  const shingleCap = isFloor
    ? (() => {
        const stoneExcess = energy.sub(0.14).max(0);
        const pebbleLight = energy
          .min(0.14)
          .add(stoneExcess.div(stoneExcess.mul(pool.gpu ? 5.7 : 3.4).add(1)));
        return mix(
          float(1),
          pebbleLight.div(energy.max(0.00001)),
          shoreShare.max(mineral.mul(0.55)).clamp(0, 1),
        );
      })()
    : float(1);
  const envelope = mix(
    mix(limit, stoneLight.div(energy.max(0.00001)), dryStone),
    wetStoneLight.div(energy.max(0.00001)),
    shorelineRock,
  ).mul(shingleCap);
  mat.fog = false;
  const mineralLight = radiance.mul(envelope);
  // Basalt has a dark matrix under the specular film. Preserve the low
  // beach pebbles, the road, and incoming light on the sun-facing ridges,
  // while blocking backlit normal-leaked direct sunlight inside full-canopy shadows!
  const rim = geoSun.min(nfSun).clamp(0, 1).mul(sunSafeGate);
  const directShadowKeep = isFloor ? float(1) : cliffCanopyShadow.mul(0.68).oneMinus();
  const reflectance = isFloor ? float(1) : mix(0.64, 1, rim.mul(0.87).mul(directShadowKeep).max(shoreShare));
  let outgoing = mineralLight.mul(reflectance);
  if (kind === "cliff") {
    // Wave runup on exposed vertical rock. Shoreline contact otherwise
    // collapses to a subpixel strip when viewed at a grazing angle.
    // Atlantic swell reaches the west face and wraps around the two
    // outer toes. Neither the leeward inner notch nor low beach is exposed.
    const west = smoothstep(-58.2, -61.3, p.x);
    // The northern face of the eastern pier sits behind the shoal.
    const east = smoothstep(-43.1, -41.9, p.x)
      .mul(smoothstep(-36, -41, p.x))
      .mul(smoothstep(0.46, 3.4, p.z));
    const reach = west
      .max(east)
      .mul(smoothstep(10, 5, p.z.add(1.7).abs()))
      .mul(smoothstep(-0.3, 0.72, geo.x.negate().add(geo.z.mul(0.41))));
    const crest = sample("surf", p.xz.mul(0.165).sub(clock.mul(vec2(0.016, 0.049)))).r;
    const runUp = sample(
      "surf",
      p.xz
        .mul(0.51)
        .add(p.y.mul(vec2(0.57, 1.21)))
        .sub(clock.mul(vec2(0.038, 0.051))),
    ).r;
    const splinter = sample(
      "lace",
      p.xz
        .mul(0.7)
        .add(p.y.mul(vec2(0.63, 1.16)))
        .add(runUp.mul(0.1)),
    ).b;
    const head = p.y.sub(wave.mul(0.64)).sub(runUp.mul(0.29)).sub(crest.mul(0.23));
    const line = smoothstep(-0.24, 0.05, p.y.sub(wave))
      .mul(smoothstep(0.22, -0.091, head))
      .mul(reach)
      .mul(smoothstep(0.41, 0.86, splinter.mul(0.69).add(runUp.mul(0.37)).add(crest.mul(0.13))))
      .mul(0.41);
    // Retreating swash sees the same sky opening and direct occlusion
    // as the basalt, including the leeward shadow beneath the arch.
    const indirect = texture(pool.exposure, bedUV(p.xz)).b;
    const foamSun = rim.mul(cliffCanopyShadow.oneMinus());
    const froth = vec3(0.062, 0.079, 0.1)
      .mul(indirect.mul(0.61).add(0.29))
      .add(vec3(0.239, 0.231, 0.209).mul(foamSun))
      .min(vec3(0.25, 0.262, 0.27));
    // Near the solar axis a subpixel facet can pick up the warm direct lobe
    // even when the projected cliff is in shadow. Blend that contribution
    // towards the skylight chromaticity, retaining the underlying stone value.
    const alignment = N.dot(N.normalize(p.sub(N.cameraPosition)), vec3(sun.x, sun.y, sun.z));
    const indirectY = N.dot(outgoing, vec3(0.2126, 0.7152, 0.0722));
    const occultation = smoothstep(0.505, 0.756, alignment)
      .mul(smoothstep(0.0009, 0.0075, outgoing.r.sub(outgoing.b)))
      .mul(smoothstep(0.82, 0.43, rim).mul(0.052).add(0.941));
    outgoing = mix(outgoing, vec3(0.849, 0.893, 0.94).mul(indirectY), occultation);
    outgoing = mix(outgoing, froth, line.mul(foamSun.mul(0.51).add(0.49)));
  }
  mat.outputNode = N.vec4(marineAir(outgoing, sun), N.output.a);
  mat.maskNode = p.y.greaterThan(clip);
  return mat;
}
// Overscan the mirrored frustum so waves near the screen edge still see nearby geometry.
// Signed distance to the two divergent crests. Evaluate height and its
// spatial derivative together for the displaced mesh and refracted rays.
// Contact geometry comes from the four solver hubs, even on a bank where
// the left and right tyres have different immersion. Coordinates in metres.
const contactPatch = Array.from({ length: 4 }, () => uniform(new T.Vector4()));
function entrainment(q: any) {
  const forward = axis.mul(N.sign(motion.x)),
    right = vec2(axis.y.negate(), axis.x);
  const local = q.sub(truckCenter.xz),
    sx = N.dot(local, right);
  const left = sx.lessThan(0),
    side = N.sign(sx);
  const front = N.select(left, contactPatch[0], contactPatch[1]);
  const rear = N.select(left, contactPatch[2], contactPatch[3]);
  const t = clock.mul(5.6);
  const eddy = q.x
    .mul(11.1)
    .add(q.y.mul(7.17))
    .add(t)
    .sin()
    .add(q.x.mul(6.35).sub(q.y.mul(9.41)).sub(t.mul(1.57)).cos().mul(0.56));
  const rim = (hub: any) => {
    const off = q.sub(hub.xy),
      fore = N.dot(forward, off),
      out = N.dot(right, off).mul(side);
    const load = hub.w;
    const len = vec2(fore.div(hub.z.add(0.109)), out.div(0.355)).length();
    const delta = len.sub(1.09).add(eddy.mul(0.116));
    const lobe = delta.mul(delta).mul(-3.32).exp().mul(load);
    const lift = lobe.mul(eddy.mul(0.024).add(0.073)).mul(smoothstep(-0.44, 0.43, fore).mul(0.58).add(0.55));
    const trail = fore.negate();
    const offset = out.sub(0.125).sub(trail.mul(0.143)).add(eddy.mul(0.077));
    const plume = offset
      .mul(offset)
      .div(trail.max(0).mul(0.151).add(0.066))
      .negate()
      .exp()
      .mul(smoothstep(-0.2, 0.64, trail))
      .mul(smoothstep(0.35, 5.9, trail).oneMinus())
      .mul(load);
    return { lobe, lift, plume };
  };
  const a = rim(front),
    b = rim(rear);
  const bow = N.dot(forward, local).sub(2.43).add(sx.abs().mul(0.54)).add(eddy.mul(0.053));
  const wedge = bow
    .mul(bow)
    .mul(-32)
    .exp()
    .mul(smoothstep(1.03, 2.14, sx.abs()).oneMinus())
    .mul(motion.y)
    .mul(hullWater.z);
  return {
    rim: a.lobe.max(b.lobe),
    wake: a.plume.max(b.plume),
    wedge,
    h: a.lift.add(b.lift).add(wedge.mul(eddy.mul(0.013).add(0.041))),
  };
}
export function surfaceForSpray(pool: Pool, q: any) {
  return swell(q, 4)
    .h.add(texture(pool.field, fieldUV(q)).level(0).r.mul(fieldWeight(q)))
    .add(hullWake(q).h.mul(1.22))
    .add(entrainment(q).h.mul(0.77));
}

function hullWake(xz: any) {
  const a = xz.sub(truckCenter.xz);
  const forward = axis.mul(N.sign(motion.x)),
    right = vec2(axis.y, axis.x.negate());
  const z = N.dot(a, forward),
    u = N.dot(a, right),
    side = N.sign(u),
    x = u.abs();
  // Two pressure ridges split around the tyre shoulders. Vary both
  // phase and height across the bow so no continuous cylindrical bead survives.
  const cross = u.mul(5.73).add(clock.mul(3.9)).add(z.mul(2.61)).sin();
  const chop = u.mul(9.37).sub(clock.mul(5.8)).sin().mul(0.38).add(cross.mul(0.62));
  const bow = z.sub(2.43).add(x.mul(0.54)).add(chop.mul(0.095));
  const displace = motion.y.mul(hullWater.x.mul(1.65).add(0.38).clamp(0, 1));
  const lip = bow
    .mul(bow)
    .mul(-13.6)
    .exp()
    .mul(smoothstep(1.15, 1.93, x).oneMinus())
    .mul(chop.mul(0.016).add(0.046));
  const aft = z.negate().add(1.95);
  // Kelvin cusp half-angle 19.47 degrees. The finite draft limits the inshore fan.
  const widening = aft.max(0).mul(0.354);
  const phase = aft.mul(1.39).sub(clock.mul(3.1)).add(x.mul(2.4));
  const drift = phase
    .sin()
    .mul(0.068)
    .add(phase.mul(0.57).sub(z.mul(1.87)).sin().mul(0.047));
  const d = x.sub(0.98).sub(widening).add(drift);
  const run = smoothstep(-0.25, 1.4, aft)
    .mul(smoothstep(5.2, 13, aft).oneMinus())
    .mul(aft.max(0).mul(-0.165).exp());
  const k = float(10).div(motion.x.abs().mul(0.072).add(0.67));
  const amp = d.mul(d).mul(-1.31).exp().mul(run).mul(0.042).mul(chop.mul(0.28).add(1));
  const wave = d.mul(k).sub(clock.mul(1.4));
  const front = lip.mul(bow).mul(-27.2);
  const flank = amp.mul(wave.sin().mul(k).negate().sub(wave.cos().mul(d).mul(2.62)));
  const slope = forward.mul(front.add(flank.mul(0.354))).add(right.mul(front.mul(0.54).add(flank).mul(side)));
  return { h: lip.add(amp.mul(wave.cos())).mul(displace), slope: slope.mul(displace) };
}
// Combine deep Atlantic sets, crosswind combers and short capillary trains.
// Derive horizontal displacement and the two height derivatives from one phase.
function atlantic(xz: any, dist: any, wind: any, openSea: any = float(1)) {
  // Multi-scale North Atlantic macro/meso ocean swells across open water (>2m).
  // Sub-Nyquist (<2m) sine components removed (handled by mip-filtered domain-warped windChop textures)
  // and gentle spatial phase bend added -> ZERO regular diagonal dotted specular beads (`• • • •`)!
  const gain = smoothstep(2.2, 14, dist)
    .mul(openSea)
    .mul(smoothstep(57, 67, xz.x.abs()).mul(0.85).oneMinus());
  const cell = xz.mul(0.0145).add(vec2(-0.015, 0.008).mul(clock));
  const bend = cell.x.add(cell.y.mul(0.8).sin()).sin();
  const modulation = bend.mul(0.24).add(0.94);
  let y = float(0),
    d = vec2(0),
    slope = vec2(0);
  for (const [period, amp, heading, offset] of [
    [42, 0.52, -0.91, 2.47],
    [27, 0.295, -0.62, 4.846],
    [18.5, 0.205, -1.52, 5.524],
    [11.4, 0.145, 0.34, 1.75],
    [6.8, 0.086, -0.83, 1.28],
    [3.85, 0.046, -1.61, 3.97],
    [2.35, 0.022, 0.29, 2.087],
  ]) {
    const k = 6.283185 / period,
      u = vec2(Math.cos(heading), Math.sin(heading));
    const phi = N.dot(u, xz)
      .mul(k)
      .add(bend.mul(0.45))
      .sub(clock.mul(Math.sqrt(k * 9.81) * 0.82))
      .add(offset);
    const a = modulation
      .mul(amp)
      .mul(gain)
      .mul(smoothstep(period * 10, period * 28, dist).oneMinus());
    const cross = a.mul(phi.cos());
    y = y.add(a.mul(phi.sin()));
    d = d.add(u.mul(cross.mul(0.56)));
    slope = slope.add(u.mul(cross.mul(k)));
  }
  return { d, h: y, slope: slope.mul(wind) };
}
// A fixed mesh carries the swell. Keep the playable basin on its original
// lattice. Refine the exposed western shelf and stitch it to the coarser
// columns using shared vertex indices, then grade gently to the horizon.
async function oceanGrid(gpu: boolean, resources: CoastResources) {
  const n = gpu ? 480 : 320,
    dx = 170 / n,
    dz = 200 / n,
    cut = -Math.round(61 / dx);
  const xs: number[] = [],
    zs: number[] = [];
  function extent(start: number, step: number) {
    const a: number[] = [];
    for (let v = start; v < 4800; ) {
      v += step;
      a.push(v);
      step *= 1.072;
    }
    return a;
  }
  const east = Math.round(76 / dx),
    nz = Math.round(87 / dz);
  const refine = gpu ? 3 : 2,
    west = Math.ceil(((114 + cut * dx) * refine) / dx);
  for (let i = cut; i <= east; ++i) xs.push(Math.fround(i / n) * 170);
  xs.push(...extent(east * dx, dx));
  for (let i = 1; i <= west; i++) xs.unshift((cut - i / refine) * dx);
  xs.unshift(
    ...extent(-xs[0], dx / refine)
      .map((x) => -x)
      .reverse(),
  );
  const tail = extent(nz * dz, dz);
  zs.push(...tail.map((z) => -z).reverse());
  for (let i = -nz; i <= nz; i++) zs.push(Math.fround(i / n) * 200);
  zs.push(...tail);
  const points: number[] = [],
    idx: number[] = [];
  let left: number[] = [],
    sub = 1;
  for (const x of xs) {
    await resources.checkpoint();
    const next = x < cut * dx - 0.01 && x > -118 ? refine : 1;
    const right: number[] = [];
    for (let j = 0; j < zs.length; j++) {
      right.push(points.length / 3);
      points.push(x, 0, zs[j]);
      if (j + 1 < zs.length)
        for (let k = 1; k < next; k++) points.push(x, 0, zs[j] + (k * (zs[j + 1] - zs[j])) / next);
    }
    if (left.length)
      for (let j = 1; j < zs.length; j++) {
        let a = left[j - 1],
          b = right[j - 1];
        // Retain PlaneGeometry's bottom-left to top-right diagonal.
        for (let l = 0, r = 0; l < sub || r < next; ) {
          if ((l + 1) * next <= (r + 1) * sub) {
            idx.push(a, a + 1, b);
            a++;
            l++;
          } else {
            idx.push(a, b + 1, b);
            b++;
            r++;
          }
        }
      }
    left = right;
    sub = next;
  }
  const g = new T.BufferGeometry();
  g.setAttribute("position", new T.Float32BufferAttribute(points, 3));
  g.setIndex(idx);
  return g;
}

// Slope quadratures for a directional, periodic random sea. The channels
// are horizontal derivatives of a common height function in phase and
// in quadrature. For each wavelength we advect at group speed and rotate
// the phase at the residual frequency. No frame-seeded random numbers.
async function windSpectrum(resources: CoastResources) {
  const n = 256,
    seed = new Float32Array(n * n * 4);
  let state = 974413;
  const rng = () => (state = (Math.imul(1664525, state) + 1013904223) >>> 0) / 4294967296;
  // Stratify radial frequencies from two to twenty-eight cycles.
  // Randomize bearings about the wind, broadening the short waves.
  // Equal-area samples carry slope power proportional to 1/k.
  const components = 320;
  for (let i = 0; i < components; i++) {
    if (i % 16 === 0) await resources.checkpoint();
    const band = Math.sqrt(4 + (780 * (i + rng())) / components),
      theta = (rng() + rng() - 1) * (1.13 + 0.024 * band) + 0.18 * (rng() - 0.5),
      phi = rng() * 2 * Math.PI;
    const kx = Math.round(Math.cos(theta) * band),
      kz = Math.round(Math.sin(theta) * band);
    const amp = Math.sqrt(-Math.log(0.001 + 0.999 * rng())) / Math.hypot(kx, kz) ** 1.5;
    const cx = Math.cos((2 * Math.PI * kx) / n),
      sx = Math.sin((2 * Math.PI * kx) / n);
    for (let z = 0; z < n; z++) {
      const a = (2 * Math.PI * kz * z) / n + phi;
      let c = Math.cos(a) * amp,
        s = Math.sin(a) * amp;
      for (let x = 0; x < n; x++) {
        const p = 4 * (z * n + x);
        seed[p] += kx * c;
        seed[p + 1] += kz * c;
        seed[p + 2] += kx * s;
        seed[p + 3] += kz * s;
        const prev = c;
        c = c * cx - s * sx;
        s = s * cx + prev * sx;
      }
    }
  }
  let energy = 0;
  for (const x of seed) energy += x * x;
  const inv = 34 / Math.sqrt(energy / seed.length);
  const texels = new Uint8ClampedArray(seed.length);
  for (let i = 0; i < seed.length; i++) texels[i] = 127.5 + seed[i] * inv;
  const t = new T.DataTexture(new Uint8Array(texels.buffer), n, n, T.RGBAFormat);
  t.wrapS = t.wrapT = T.RepeatWrapping;
  t.anisotropy = 16;
  t.minFilter = T.LinearMipMapLinearFilter;
  t.magFilter = T.LinearFilter;
  t.generateMipmaps = t.needsUpdate = true;
  return t;
}

// Deep-water dispersion. The same phase drives horizontal particle
// motion, elevation and the exact parametric tangents. The total
// horizontal compression is bounded below one to avoid overturning.
function seaState(q: any, dist: any) {
  let h = float(0),
    d = vec2(0),
    s = vec2(0),
    xx = float(1),
    zz = float(1),
    xz = float(0);
  for (const [w, a, theta, phase] of [
    [33.4, 0.214, -1.13, 1.83],
    [23.7, 0.159, -0.43, 3.17],
    [17.35, 0.131, -1.46, 0.41],
    [12.19, 0.106, -0.68, 2.08],
    [9.41, 0.083, 0.24, 6.25],
    [7.83, 0.081, -1.23, 2.47],
    [6.14, 0.073, -0.35, 4.63],
    [4.91, 0.054, -1.77, 5.9],
    [4.12, 0.039, 0.48, 4.21],
    [3.38, 0.038, -0.89, 2.86],
    [2.68, 0.031, -1.34, 0.39],
    [2.27, 0.023, 0.12, 1.42],
    [1.89, 0.019, -0.52, 5.07],
    [1.58, 0.016, -1.81, 1.09],
    [1.21, 0.012, 0.88, 4.23],
    [0.992, 0.009, -0.95, 3.12],
    [0.804, 0.007, -0.18, 0.3],
  ]) {
    const u = vec2(Math.cos(theta), Math.sin(theta)),
      k = (2 * Math.PI) / w;
    const phaseAngle = N.dot(q, u)
      .mul(k)
      .sub(clock.mul(Math.sqrt(9.81 * k)))
      .add(phase);
    const env = smoothstep(w * 17 + 11, w * 48 + 42, dist)
      .oneMinus()
      .mul(a);
    const y = phaseAngle.sin().mul(env);
    const orbital = phaseAngle.cos().mul(env);
    // Keep short steep ripples out of the folding limit of the mesh.
    const orbit = w < 1.8 ? 0.49 : 0.81;
    const compression = y.mul(k * orbit);
    h = h.add(y);
    d = d.add(u.mul(orbital.mul(orbit)));
    s = s.add(u.mul(orbital.mul(k)));
    xx = xx.sub(compression.mul(u.x.mul(u.x)));
    zz = zz.sub(compression.mul(u.y.mul(u.y)));
    xz = xz.sub(compression.mul(u.x.mul(u.y)));
  }
  const J = xx.mul(zz).sub(xz.mul(xz)).max(0.18);
  const grad = vec2(zz.mul(s.x).sub(xz.mul(s.y)), xx.mul(s.y).sub(xz.mul(s.x))).div(J);
  return { d, h, grad, compression: float(1).sub(J) };
}

function windFacets(tile: T.Texture, q: any, footprint: any) {
  let total = vec2(0),
    fine = vec2(0),
    missing = float(0);
  // Continuous low-frequency shear in material space, no random
  // per-frame offsets. The coordinate warp precedes mip selection.
  const bend = vec2(
    q.x.mul(1.97).add(q.y.mul(3.04)).sub(clock.mul(0.71)).sin(),
    q.y.mul(2.38).sub(q.x.mul(3.62)).add(clock.mul(0.94)).cos(),
  );
  const pos = q.add(bend.mul(0.047));
  for (const [w, amplitude, angle, offset] of [
    [1.22, 0.052, -0.77, 1.3],
    [0.433, 0.055, -1.29, 3.4],
    [0.156, 0.056, -0.38, 2.7],
    [0.061, 0.063, -0.85, 5.35],
    [0.029, 0.046, -1.85, 0.76],
    [0.016, 0.018, -0.46, 2.15],
  ]) {
    const k = (2 * Math.PI) / w,
      omega = Math.sqrt(9.81 * k + 0.000074 * k ** 3);
    const group = (9.81 + 0.000222 * k * k) / (2 * omega);
    const u = vec2(Math.cos(angle), Math.sin(angle)),
      v = vec2(-Math.sin(angle), Math.cos(angle));
    const st = vec2(N.dot(pos, u).sub(clock.mul(group)), N.dot(pos, v)).div(w * 12.7);
    const phase = clock.mul(omega - group * k).add(offset);
    const f = texture(tile, st.add(vec2(offset * 0.29, offset * 0.73))).sub(0.5);
    const g = f.xy.mul(phase.cos()).add(f.zw.mul(phase.sin()));
    // Band-limit slopes before shading. Transfer the unresolved
    // second moment (1 - response squared) to the solar distribution.
    const spatial = smoothstep(0.21 * w, 0.79 * w, footprint).oneMinus();
    // Integrate the phase spread of the wave packet, including
    // subframe advection through a moving pixel at a grazing angle.
    const exposure = Math.exp(-0.5 * ((omega * 0.0092) ** 2 + (k * 0.0092) ** 2));
    const resolve = spatial.mul(exposure);
    if (w < 0.19) {
      const residual = smoothstep(0.32 * w, 0.82 * w, footprint)
        .oneMinus()
        .mul(0.93 - 0.52 * exposure);
      fine = fine.add(
        u
          .mul(g.x)
          .add(v.mul(g.y))
          .mul(amplitude * 5.8)
          .mul(residual),
      );
    }
    missing = missing.add(
      resolve
        .mul(resolve)
        .oneMinus()
        .mul(0.53 * amplitude ** 2),
    );
    total = total.add(
      u
        .mul(g.x)
        .add(v.mul(g.y))
        .mul(amplitude * 4.79)
        .mul(resolve),
    );
  }
  return { total, missing, fine };
}

const mirrorZoom = 0.84;
export class Ocean {
  private readonly previousProjection = uniform(new T.Matrix4());
  private readonly shutter = uniform(0);
  private readonly lastEye = new T.Vector3();
  private readonly lastAngle = new T.Quaternion();
  private lastTime = -1;
  private lastFov = 0;
  private history?: T.RenderTarget;
  bottom = new T.RenderTarget(1, 1, {
    type: T.HalfFloatType,
    samples: 4,
    depthTexture: new T.DepthTexture(1, 1),
  });
  mirror = new T.RenderTarget(1, 1, {
    type: T.HalfFloatType,
    generateMipmaps: true,
    minFilter: T.LinearMipmapLinearFilter,
  });
  cinema?: Cinema;
  panels?: () => void;
  reflect = new T.PerspectiveCamera();
  scene = new T.Scene();
  plane: T.Mesh;
  static async create(pool: Pool, sky: T.Texture, resources: CoastResources) {
    resources.maps.windSlope = await windSpectrum(resources);
    const grid = resources.own(await oceanGrid(pool.gpu, resources));
    await resources.checkpoint();
    return new Ocean(pool, sky, resources.maps, grid);
  }
  private constructor(
    public pool: Pool,
    sky: T.Texture,
    maps: Record<string, T.Texture>,
    g: T.BufferGeometry,
  ) {
    const m = new T.MeshBasicNodeMaterial();
    if (pool.gpu) this.cinema = new Cinema(this.bottom, sun);
    // World-locked ocean mesh coordinates: zero vertex snapping when driving past steep arch/cliff shorelines!
    const waterXZ = N.positionGeometry.xz;
    const farV = smoothstep(21, 49, N.distance(vec3(waterXZ.x, 0, waterXZ.y), N.cameraPosition));
    const inMapV = smoothstep(0.94, 1, N.max(waterXZ.x.abs().div(70), waterXZ.y.abs().div(90)));
    const bedSampleV = texture(pool.force, bedUV(waterXZ)).level(0);
    const beach = mix(bedSampleV.r, -6.2, inMapV);
    const rockDistV = mix(bedSampleV.b, 12.0, inMapV);
    const poolCalmV = smoothstep(0.08, 0.65, rockDistV).mul(smoothstep(0.02, -0.45, beach));
    const openSeaV = smoothstep(-0.35, -1.55, beach).mul(smoothstep(0.25, 1.4, rockDistV));
    // Smoothly attenuate rapid short-period wavelets right next to dry rocks so shoreline contact never bobs!
    const calmShortV = smoothstep(0.15, 1.25, rockDistV);
    const longSwellV = swell(waterXZ, 3, farV).h;
    const fullSwellV = swell(waterXZ, 6, farV).h;
    const h = mix(
      longSwellV.mul(smoothstep(0.02, 0.45, rockDistV).mul(0.55).add(0.45)),
      fullSwellV,
      calmShortV,
    )
      .add(
        texture(pool.field, fieldUV(waterXZ))
          .level(0)
          .r.mul(fieldWeight(waterXZ))
          .mul(farV.oneMinus())
          .mul(poolCalmV),
      )
      .add(entrainment(waterXZ).h);
    // Gentle slow-breathing run-up on shoaling water. Stop the long wave cleanly at dry rock.
    const shorePhase = clock.mul(0.88).sub(waterXZ.x.mul(0.15)).add(waterXZ.y.mul(0.11)).add(0.224);
    const tongue = smoothstep(-0.47, -0.025, beach)
      .mul(smoothstep(0.18, 0.46, beach).oneMinus())
      .mul(shorePhase.sin().mul(0.5).add(0.5).pow(2))
      .mul(0.085);
    const d = N.distance(vec3(waterXZ.x, 0, waterXZ.y), N.cameraPosition);
    const shelfSea = texture(pool.exposure, bedUV(waterXZ)).level(0).r;
    const outer = smoothstep(57, 69, waterXZ.x.abs())
      .max(smoothstep(75, 90, waterXZ.y.abs()))
      .max(smoothstep(0.39, 0.84, shelfSea).mul(smoothstep(52, 64, waterXZ.x.abs())));
    const offshore = outer.mul(smoothstep(-0.32, -1.85, beach)).mul(smoothstep(0.18, 3.87, rockDistV));
    const swellSet = seaState(waterXZ, d);
    const active = offshore.mul(smoothstep(0.6, 5.9, d).mul(0.64).add(0.36));
    const old = pool.gpu ? atlantic(waterXZ, d, 1, openSeaV) : { d: vec2(0), h: float(0) };
    const bay = h
      .add(hullWake(waterXZ).h.mul(pool.gpu ? 1.42 : 1))
      .add(tongue)
      .add(old.h);
    const adjusted = waterXZ.add(old.d.mul(openSeaV).mul(offshore.oneMinus())).add(swellSet.d.mul(active));
    // Raised swash is confined to the ocean-facing apron, outside the ford.
    // Resolve the exposed west headland separately from the lee channel (seabed).
    const pierV = smoothstep(-55.1, -57.48, waterXZ.x)
      .mul(smoothstep(12, 18, waterXZ.y))
      .mul(smoothstep(35, 30, waterXZ.y))
      .mul(smoothstep(0.193, 0.51, shelfSea));
    const strikeV = smoothstep(-53.3, -56.8, waterXZ.x)
      .mul(smoothstep(19, 11, waterXZ.y.abs()))
      .mul(smoothstep(0.016, 0.215, shelfSea))
      .max(pierV.mul(0.43))
      .mul(smoothstep(2.65, 0.085, rockDistV))
      .mul(smoothstep(-0.01, -0.16, beach));
    const pulseV = waterXZ.x.mul(1.24).sub(waterXZ.y.mul(1.35)).sub(clock.mul(3.46)).sin().mul(0.5).add(0.5);
    const swashV = strikeV.mul(pulseV.pow(2).mul(0.223).add(0.08)).mul(
      texture(maps.surf, waterXZ.mul(0.25).add(clock.mul(0.067)))
        .level(3.5)
        .b.mul(0.76)
        .add(0.55),
    );
    const elevation = bay.add(swashV).mul(offshore.oneMinus()).add(swellSet.h.mul(active));
    m.positionNode = vec3(adjusted.x, elevation, adjusted.y);
    const oceanShape = N.varying(vec4(swellSet.grad, swellSet.h, swellSet.compression), "oceanShape");
    const oceanParam = N.varying(vec3(waterXZ, offshore), "oceanParam");
    const dist = N.distance(p, N.cameraPosition),
      far = smoothstep(21, 49, dist);
    const wave = swell(p.xz, 6, far),
      uv = fieldUV(p.xz);
    const q = p.xz;
    const reliefAt = (d: any) => texture(pool.force, bedUV(q.add(d))).r;
    const rockSide = N.max(
      N.max(reliefAt(vec2(0.46, 0)), reliefAt(vec2(-0.46, 0))),
      N.max(reliefAt(vec2(0, 0.46)), reliefAt(vec2(0, -0.46))),
    );
    const inMapF = smoothstep(0.94, 1, N.max(p.x.abs().div(70), p.z.abs().div(90)));
    const bedTex = texture(pool.force, bedUV(p.xz));
    const bed = mix(bedTex.r, -6.2, inMapF);
    // Static precomputed Atlantic wave exposure E, full-canopy sun visibility Vsun, and sky visibility Vsky
    const expTex = texture(pool.exposure, bedUV(p.xz));
    const waveExpose = mix(expTex.r, 1.0, inMapF);
    const waterVsun = mix(expTex.g, 1.0, inMapF);
    const waterVsky = mix(expTex.b, 1.0, inMapF);
    // Exact isotropic distance (in meters) to dry rock (>0.16 m) and steep coastal cliffs/arch (>0.38 m)!
    const rockDist = typedFloat(mix(bedTex.b, 12.0, inMapF));
    const cliffDist = typedFloat(mix(bedTex.a, 12.0, inMapF));
    const shelfDepth = p.y.sub(bed).max(0);
    const openSea = typedFloat(smoothstep(0.55, 1.85, shelfDepth).mul(smoothstep(0.25, 1.35, rockDist)));
    // Smooth, 100% isotropic shoreline quiet envelope (zero square artifacts!):
    const wallNear = smoothstep(1.35, 0.08, cliffDist).max(smoothstep(0.95, 0.05, rockDist).mul(0.92));
    const shoreQuiet = smoothstep(0.12, 1.15, rockDist).mul(smoothstep(0.08, 0.56, shelfDepth));
    const sample = (x: number, z: number) => texture(pool.field, uv.add(vec2(x, z).div(S))).r;
    const grad = vec2(sample(1, 0).sub(sample(-1, 0)), sample(0, 1).sub(sample(0, -1)))
      .div(2 * dx)
      .mul(fieldWeight(p.xz))
      .mul(shoreQuiet);
    const air = texture(pool.field, uv)
      .b.mul(far.oneMinus())
      .mul(fieldWeight(p.xz))
      .mul(shoreQuiet.mul(0.75).add(0.25));
    const coarse = q.mul(0.294).add(clock.mul(vec2(0.015, -0.013)));
    const rot = vec2(q.x.mul(0.7381).add(q.y.mul(0.6747)), q.y.mul(0.7381).sub(q.x.mul(0.6747)));
    const ripple = texture(maps.surf, coarse);
    const cross = texture(maps.surf, rot.mul(0.6823).add(clock.mul(vec2(-0.021, 0.017))));
    const noise = ripple.rg.add(cross.rg.mul(0.63)).sub(0.815);
    const plume = q.sub(stoneWake.xy),
      rad = plume.length();
    const ringFront = rad.sub(stoneWake.z.mul(1.74).add(0.254));
    const ring = ringFront
      .mul(ringFront)
      .mul(-9)
      .exp()
      .mul(smoothstep(0.91, 3.42, stoneWake.z).oneMinus());
    // Filter unresolved capillaries using viewing angle, pixel footprint, and Toksvig normal variance.
    const v = normalize(N.cameraPosition.sub(p));
    const grazing = smoothstep(0.026, 0.29, v.y).oneMinus();
    const footprint = N.max(q.x.fwidth(), q.y.fwidth()).clamp(0, 2);
    const subpixel = smoothstep(0.035, 0.62, footprint)
      .max(grazing.mul(0.74))
      .max(smoothstep(22, 125, dist).mul(0.68));
    const lee = smoothstep(0.015, 0.072, v.y)
      .mul(smoothstep(0.29, 0.59, v.y).oneMinus())
      .mul(smoothstep(21, 54, dist).oneMinus());
    const band = lee.mul(smoothstep(0.056, 0.314, footprint).oneMinus()).mul(shoreQuiet);
    const highPass = subpixel.mul(0.936).oneMinus().max(band.mul(0.75)).mul(shoreQuiet.mul(0.85).add(0.15));
    const wind = texture(maps.surf, rot.mul(0.042).add(clock.mul(vec2(0.012, -0.008)))).rg.sub(0.5);
    // Additional North Atlantic medium wind-chop facet layers for open sea:
    // Incommensurate golden-angle rotated wave coordinates + low-frequency domain warp
    // completely eliminate regular grid beats / beaded dotted specular lines (`• • • •`)!
    const warp = wind.mul(0.42);
    const rotA = vec2(q.x.mul(0.7986).add(q.y.mul(0.6018)), q.y.mul(0.7986).sub(q.x.mul(0.6018))); // 37 deg
    const rotB = vec2(q.x.mul(-0.3256).add(q.y.mul(0.9455)), q.y.mul(-0.3256).sub(q.x.mul(0.9455))); // 109 deg
    const rotC = vec2(q.x.mul(-0.9744).add(q.y.mul(0.225)), q.y.mul(-0.9744).sub(q.x.mul(0.225))); // 167 deg
    const chopA = texture(
      maps.surf,
      rotA
        .mul(vec2(0.113, 0.149))
        .add(warp.mul(0.22))
        .add(clock.mul(vec2(-0.023, 0.016))),
    ).rg.sub(0.5);
    const chopB = texture(
      maps.surf,
      rotB
        .mul(vec2(0.197, 0.233))
        .sub(warp.mul(0.18))
        .sub(clock.mul(vec2(0.018, 0.027))),
    ).rg.sub(0.5);
    const chopC = texture(
      maps.surf,
      rotC
        .mul(vec2(0.311, 0.277))
        .add(warp.mul(0.14))
        .add(clock.mul(vec2(0.015, -0.021))),
    ).rg.sub(0.5);
    const chopAA = smoothstep(0.05, 0.48, footprint).oneMinus();
    const chopFineAA = smoothstep(0.03, 0.28, footprint).oneMinus();
    const windChop = chopA
      .mul(0.26)
      .add(chopB.mul(0.24).mul(chopAA))
      .add(chopC.mul(0.19).mul(chopFineAA))
      .mul(openSea);
    const capillary = noise.mul(air.mul(0.15).add(0.064)).add(wind.mul(0.165)).add(windChop);
    const agitated = entrainment(q);
    const turbulent = agitated.rim.mul(0.75).add(agitated.wake.mul(0.53)).add(agitated.wedge.mul(0.72));
    const tyreRad = vec2(
      N.dot(axis, q.sub(truckCenter.xz)).abs().sub(1.32),
      N.dot(vec2(axis.y, axis.x.negate()), q.sub(truckCenter.xz)).abs().sub(0.895),
    );
    const tyreRing = tyreRad.length().sub(0.28);
    const tension = tyreRing
      .mul(tyreRing)
      .mul(-19)
      .exp()
      .mul(tyreRing.mul(46).sub(clock.mul(10)).sin())
      .mul(hullWater.w)
      .mul(0.056)
      .mul(shoreQuiet);
    const disturb = grad
      .mul(ring.mul(0.92).add(0.62))
      .add(hullWake(q).slope.mul(0.72).mul(shoreQuiet.mul(0.75).add(0.25)).add(tyreRad.mul(tension)));
    const weather = pool.gpu ? atlantic(q, dist, wind.y.mul(0.9).add(0.86), openSea).slope : vec2(0);
    // Suppress microfacet variance on protected tidal pools. Wave
    // exposure and tyre energy continuously restore the wind disturbance.
    const activity = openSea.mul(waveExpose).max(turbulent).min(1);
    const leeAtten = activity.mul(0.32).add(0.68);
    const weatherEdge = openSea.mul(waveExpose).mul(smoothstep(0.36, 0.07, v.y));
    const fineWind = texture(
      maps.surf,
      rotB
        .mul(1.74)
        .add(clock.mul(vec2(-0.045, 0.017)))
        .add(chopC.mul(0.16)),
    ).rg.sub(0.5);
    const slope = typedVec2(wave.slope
      .mul(shoreQuiet.mul(0.68).add(0.32))
      .mul(leeAtten)
      .add(weather)
      .mul(grazing.mul(0.42).oneMinus())
      .add(disturb.div(disturb.length().mul(0.96).add(1)))
      .add(capillary.mul(highPass).mul(leeAtten))
      .add(chopC.mul(0.235).add(noise.mul(0.31)).mul(openSea).mul(waveExpose).mul(chopFineAA))
      .add(fineWind.mul(weatherEdge).mul(0.184).mul(chopFineAA))
      .add(noise.mul(1.64).add(wind.mul(0.89)).mul(turbulent))
      .add(noise.mul(0.24).add(wind.mul(0.24)).mul(band).mul(leeAtten)));
    // Toksvig / slope-variance roughness compensation: eliminates subpixel glitter snow & beaded dotted lines at grazing/distant angles.
    const slopeGradSq = slope.x.fwidth().pow(2).add(slope.y.fwidth().pow(2));
    const toksvig = slopeGradSq
      .mul(1.12)
      .add(grazing.mul(0.016))
      .add(smoothstep(18, 90, dist).mul(0.012))
      .clamp(0, 0.22);
    const variance = typedFloat(subpixel
      .mul(0.015)
      .add(toksvig)
      .add(smoothstep(0.024, 0.39, grad.length()).mul(0.008))
      .add(0.0012));
    const rough = typedFloat(variance.sqrt().add(openSea.mul(waveExpose).mul(0.017)));
    const specSlope = typedVec2(slope
      .mul(mix(0.76, 0.48, subpixel).add(band.mul(0.14)))
      .div(slope.length().mul(1.85).add(1)));
    const n = typedVec3(normalize(vec3(specSlope.x.negate(), 1, specSlope.y.negate())));
    const facing = N.dot(n, v).max(0.025).min(1);
    const cos = facing.mul(facing).add(variance.mul(2.0)).sqrt().min(1);
    const fresnel = N.pow(cos.oneMinus().max(0), 5).mul(0.98).add(0.02);

    const ray = typedVec3(N.reflect(v.negate(), n));
    const bounce = ray.y.mul(ray.y).add(0.0004).sqrt().add(ray.y).mul(0.5);
    const reflected = typedVec3(normalize(vec3(ray.x, bounce, ray.z)));
    const masking = smoothstep(0.04, 0.49, v.y).oneMinus();
    const zView = N.positionView.z.negate();
    const bottomZ = (at: any) =>
      N.perspectiveDepthToViewZ(texture(this.bottom.depthTexture, at).r, N.cameraNear, N.cameraFar).negate();
    const gap = bottomZ(screenUV).sub(zView);

    const promontory = N.max(
      N.max(reliefAt(vec2(1.34, 0.31)), reliefAt(vec2(-1.34, -0.31))),
      N.max(reliefAt(vec2(-0.31, 1.34)), reliefAt(vec2(0.31, -1.34))),
    );
    const shoreOcclusion = smoothstep(0.028, 0.62, rockSide.sub(p.y))
      .max(smoothstep(0.24, 1.1, promontory).mul(0.52))
      .mul(smoothstep(25, 63, dist).oneMinus());
    const contact = smoothstep(0.018, 0.39, gap.mul(v.y.max(0.22))).oneMinus();
    const thickness = gap.mul(v.y.abs().max(0.17)).max(0);
    const depth = typedFloat(thickness.min(p.y.sub(bed).max(0.44).add(0.32)).min(5));
    // Vertical optical path from the rasterised interface to the first opaque surface.
    const column = depth.min(shelfDepth.add(0.113));
    const depthQuiet = shoreQuiet.mul(smoothstep(0.1, 0.56, column)).mul(smoothstep(0.08, 0.46, thickness));
    // Smooth, cohesive shallow-to-deep transition: crystal-clear pebbles close up,
    // natural sea-glass turquoise grading seamlessly into deep cove sapphire at aerial distance!
    const shelfBand = smoothstep(16, 31, dist).mul(smoothstep(2.3, 0.43, shelfDepth));
    const banks = vec2(1.82, 1.39);
    const contour = reliefAt(banks)
      .add(reliefAt(banks.negate()))
      .add(reliefAt(vec2(-1.82, 1.39)))
      .add(reliefAt(vec2(1.82, -1.39)))
      .mul(-0.25)
      .clamp(0.05, 2.3);
    const opticalDepth = mix(column, contour, shelfBand.mul(0.48)).add(shelfBand.mul(wind.r.mul(0.39)));
    const sheltered = smoothstep(0.76, 0.075, waveExpose);
    const clear = typedFloat(smoothstep(0.26, 1.59, opticalDepth.min(shelfDepth.add(0.48)))
      .oneMinus()
      .mul(smoothstep(0.043, 0.145, v.y))
      .mul(sheltered));
    const nearClear = clear.mul(smoothstep(16, 38, dist).oneMinus().mul(0.55).add(0.45));
    const exposedDeep = openSea.mul(nearClear.oneMinus());
    const oceanSplit = pool.gpu
      ? mix(
          fresnel,
          fresnel
            .max(mix(0.145, 0.36, smoothstep(0.112, 0.61, v.y).oneMinus()))
            .max(smoothstep(10, 65, dist).mul(0.32)),
          exposedDeep,
        )
      : fresnel;
    const split = typedFloat(mix(oceanSplit, fresnel.min(0.14).mul(0.65).max(0.024), nearClear));
    const refractionWeight = split.oneMinus();
    const screenN = N.cameraViewMatrix.mul(
      vec4(vec3(slope.x.negate(), 0, slope.y.negate()).div(grad.length().mul(2.27).add(1)), 0),
    ).xy;
    // Smoothly attenuate refraction UV offset to zero at rock/water contact & submerged boulder rims.
    const bend = screenN
      .mul(vec2(-0.5625, 1))
      .mul(gap.clamp(0, 1.53))
      .mul(pool.gpu ? mix(0.135, 0.072, clear) : 0.185)
      .mul(contact.oneMinus())
      .mul(depthQuiet)
      .mul(
        smoothstep(
          0.0,
          0.08,
          N.min(N.min(screenUV.x, screenUV.x.oneMinus()), N.min(screenUV.y, screenUV.y.oneMinus())),
        ),
      )
      .div(zView.max(0.9));
    const candidate = screenUV.add(bend).clamp(0.001, 0.999);
    const len = bottomZ(candidate).sub(zView);
    const safe = smoothstep(0.005, 0.22, len).mul(smoothstep(0.01, 0.18, gap));
    // Reject large depth discontinuities instead of pulling sky or the vehicle into the water.
    const geometric = safe.mul(
      smoothstep(0.16, 1.35, len.sub(gap).abs().div(gap.abs().add(0.42))).oneMinus(),
    );
    const continuity = (uv: any, reference: any) => {
      const t = vec2(1).div(N.screenSize).mul(1.19);
      const x = vec2(t.x, 0),
        y = vec2(0, t.y);
      const delta = (d: any) => bottomZ(uv.add(d)).sub(reference).abs();
      const jump = delta(x).max(delta(x.negate())).max(delta(y)).max(delta(y.negate()));
      return smoothstep(0.032, 0.24, jump.div(reference.mul(0.036).add(0.92))).oneMinus();
    };
    const margin = pool.gpu ? continuity(screenUV, zView.add(gap)) : float(1);
    const valid = pool.gpu
      ? geometric
          .mul(margin)
          .mul(continuity(candidate, len.add(zView)))
          .mul(smoothstep(0.05, 0.42, len.sub(gap).abs()).oneMinus())
      : geometric;
    // Integrate the finite footprint of a refracted water pixel. Average over a
    // four-ray cone only in ankle-deep water, where a single tap can alternate
    // between sunlit quartz and a submerged crevice. Leave the dry surface intact.
    const waterUV = mix(screenUV, candidate, valid);
    const spread = vec2(1).div(N.screenSize).mul(1.17).mul(margin).mul(clear.mul(0.66).oneMinus());
    const gather = (x: number, y: number) =>
      texture(this.bottom.texture, waterUV.add(spread.mul(vec2(x, y)))).rgb;
    const diffuse = gather(-0.96, -0.43)
      .add(gather(0.96, 0.43))
      .add(gather(-0.43, 0.96))
      .add(gather(0.43, -0.96))
      .mul(0.25);
    const littoral = smoothstep(0.12, 0.49, thickness)
      .oneMinus()
      .mul(smoothstep(12, 46, dist).oneMinus());
    const rawBed = mix(
      texture(this.bottom.texture, screenUV).rgb,
      texture(this.bottom.texture, candidate).rgb,
      valid,
    );
    const seabed = mix(rawBed, diffuse, littoral.mul(0.61).mul(clear.mul(0.927).oneMinus()));
    const path = mix(gap, len, valid)
      .max(0)
      .min(depth.add(0.22).mul(4.5))
      .add(shelfBand.mul(contour.sub(0.23).max(0)).mul(0.76));
    // North Atlantic depth-dependent absorption spectrum:
    // Exposed seaward water stays cold steel-indigo;
    // Sheltered shallow water uses shadow-modulated Nordic glacial slate-teal!
    const deepMix = smoothstep(0.46, 2.17, mix(shelfDepth.max(depth), opticalDepth, shelfBand.mul(0.74))).max(
      waveExpose.mul(0.78).mul(smoothstep(0.08, 0.42, shelfDepth)),
    );
    const pass = mix(vec3(1.22, 0.48, 0.36), vec3(1.68, 0.78, 0.48), deepMix)
      .mul(path.add(depth.mul(0.44)).negate())
      .mul(mix(1, 0.84, nearClear))
      .exp();
    const scatterLight = waterVsky.mul(0.65).add(0.28).mul(waterVsun.mul(0.45).add(0.55));
    const scatter = mix(
      pool.gpu ? vec3(0.0048, 0.028, 0.038) : vec3(0.0044, 0.025, 0.034),
      vec3(0.0016, 0.0105, 0.024),
      deepMix,
    ).mul(scatterLight);
    // Grazing paths traverse the shadowed depth. Preserve the Schlick split.
    const transmit = typedVec3(seabed
      .mul(pass)
      .mul(smoothstep(2.1, 4.6, depth).oneMinus())
      .mul(grazing.mul(0.38).oneMinus())
      .add(scatter.mul(pass.oneMinus()).mul(grazing.mul(0.36).oneMinus())));
    // Project the perturbed reflected direction through the mirrored camera.
    const projected = N.cameraProjectionMatrix.mul(
      N.cameraViewMatrix.mul(vec4(reflected.mul(vec3(1, -1, 1)), 0)),
    );
    const planarUV = projected.xy
      .div(projected.w.max(0.05))
      .mul(0.5 * mirrorZoom)
      .add(0.5);
    // Mipmapped Y-soft-shoulder sky & planar mirror reflections
    const skyLOD = rough
      .mul(14)
      .add(grazing.mul(2.1))
      .add(smoothstep(24, 120, dist).mul(1.4))
      .add(1.45)
      .add(exposedDeep.mul(0.51))
      .clamp(0.8, 6.5);
    const skyCentre = waterSky(pool.skyProbe, reflected, skyLOD);
    // The rough wavelet footprint sees a vertical band of sky. Integrate
    // that band across the horizon instead of selecting one cloud texel.
    const cone = rough.mul(0.46).add(0.023);
    const upper = waterSky(pool.skyProbe, normalize(reflected.add(vec3(0, cone, 0))), skyLOD);
    const lower = waterSky(pool.skyProbe, normalize(reflected.sub(vec3(0, cone, 0))), skyLOD);
    const skyLight = mix(skyCentre, upper.add(lower).mul(0.5), weatherEdge.mul(0.58)).mul(1.16);
    const edge = N.max(planarUV.x.sub(0.5).abs(), planarUV.y.sub(0.5).abs());
    const lod = float(1.45)
      .add(rough.mul(22))
      .add(grazing.mul(2.05))
      .add(grad.length().min(0.8).mul(2.2))
      .add(smoothstep(6, 25, dist).mul(1.83));
    const probeLOD = pool.gpu
      ? rough
          .mul(18)
          .add(toksvig.mul(12.0))
          .add(grazing.mul(2.15))
          .add(wallNear.mul(1.45))
          .add(smoothstep(35, 150, dist).mul(1.45))
          .add(1.55)
          .add(exposedDeep.mul(0.86))
      : lod;
    const baseMirrorUV = vec2(screenUV.x, screenUV.y.oneMinus()).sub(0.5).mul(mirrorZoom).add(0.5);
    const waveWarp = vec2(specSlope.x.mul(0.042), specSlope.y.mul(0.072))
      .mul(openSea)
      .mul(smoothstep(18, 95, dist).oneMinus().mul(0.65).add(0.35));
    const mapUV = pool.gpu
      ? mix(
          baseMirrorUV.add(waveWarp),
          planarUV,
          mix(0.46, 0.24, smoothstep(8, 120, dist)).mul(shoreQuiet.mul(0.75).add(0.25)),
        )
      : planarUV;
    const rawMirror = texture(this.mirror.texture, mapUV.clamp(0.004, 0.996)).level(probeLOD).rgb;
    const mY = N.dot(rawMirror, vec3(0.2126, 0.7152, 0.0722));
    const mExc = mY.sub(0.72).max(0);
    const mirrorColor = rawMirror.mul(
      mY
        .min(0.72)
        .add(mExc.div(mExc.div(1.35).add(1)))
        .div(mY.max(0.00001)),
    );
    const confidence = smoothstep(0.398, 0.478, edge)
      .oneMinus()
      .mul(smoothstep(0.042, 0.31, ray.y))
      .mul(smoothstep(0.131, 0.398, v.y))
      .mul(smoothstep(6.8, 25, dist).oneMinus());
    const horizonBounce = mix(smoothstep(-0.038, 0.136, ray.y), smoothstep(-0.093, 0.196, ray.y), openSea);
    const waveRadiance = wave.slope.x.mul(0.68).add(wave.slope.y).add(wind.g.mul(0.086));
    const swellLight = waveRadiance
      .mul(0.92)
      .clamp(-0.19, 0.19)
      .mul(smoothstep(13, 65, dist))
      .add(1);
    const filteredSky = mix(
      vec3(0.042, 0.084, 0.148).add(skyLight.mul(0.11)),
      skyLight,
      horizonBounce.mul(0.54).add(0.35),
    ).mul(swellLight);
    const ambient = vec3(0.028, 0.056, 0.088);
    let reflectedColor = mix(filteredSky, mirrorColor.mul(0.78).add(ambient), confidence.mul(0.858));
    if (this.cinema) {
      const grazingSea = openSea.mul(smoothstep(0.235, 0.047, v.y));
      const inMap = smoothstep(0.38, 0.485, edge)
        .oneMinus()
        .mul(mix(smoothstep(-0.045, 0.045, ray.y), smoothstep(-0.142, 0.182, ray.y), grazingSea))
        .mul(grazingSea.mul(0.33).oneMinus());
      // Balanced mirror gain (1.08 instead of 1.48 blowup) matches mipmapped waterSky seamlessly!
      const scattered = mix(
        mirrorColor.mul(1.08).add(0.002),
        mirrorColor
          .mul(0.72)
          .add(filteredSky.mul(0.24))
          .add(vec3(0.004, 0.009, 0.016)),
        exposedDeep,
      );
      const mirror = mix(filteredSky, scattered, inMap.mul(weatherEdge.mul(0.36).oneMinus()));
      const ssrSafe = depthQuiet
        .mul(smoothstep(0.32, 0.95, column))
        .mul(smoothstep(0.35, 1.95, rockDist))
        .mul(wallNear.oneMinus());
      const hit = this.cinema.trace(
        N.positionView,
        reflected,
        smoothstep(9, 36, dist).oneMinus().mul(0.58).mul(margin).mul(clear.mul(0.88).oneMinus()).mul(ssrSafe),
        true,
      );
      reflectedColor = mix(mirror, hit.rgb, hit.a.mul(weatherEdge.mul(0.83).oneMinus()));
    }
    const sunDot = N.dot(reflected, vec3(sun.x, sun.y, sun.z)).clamp(0, 1);
    // Unified-normal analytical Toksvig half-vector N·H solar shimmer:
    // Uses the EXACT same filtered wave normal `n` that drives Fresnel & reflections -> ZERO beaded dotted lines!
    const swellDrift = texture(maps.surf, rot.mul(0.083).sub(clock.mul(vec2(0.01, 0.018)))).rg.sub(0.5);
    const short = texture(maps.surf, rot.mul(vec2(0.21, 0.33)).add(vec2(0.01, -0.016).mul(clock))).rg.sub(
      0.5,
    );
    const halfVec = normalize(v.add(vec3(sun.x, sun.y, sun.z)));
    const s0 = float(pool.gpu ? 860 : 720);
    const tokVar = variance.mul(1.35).add(smoothstep(16, 85, dist).mul(0.006));
    const ft = float(1).div(tokVar.mul(s0).add(1));
    const sEff = s0.mul(ft).max(48);
    const energyNorm = sEff.add(1).div(s0.add(1));
    const ndh = N.dot(n, halfVec).max(0);
    const sunVisWater = waterVsun.mul(sunlight(pool, p));
    const glint = N.pow(ndh, sEff)
      .mul(energyNorm)
      .mul(mix(48, 68, far))
      .mul(smoothstep(0.0, 0.12, N.dot(n, vec3(sun.x, sun.y, sun.z))))
      .mul(sunVisWater.mul(0.85).add(0.15))
      .mul(smoothstep(0.02, 0.24, grad.length()).mul(0.531).oneMinus())
      .mul(smoothstep(178, 570, dist).oneMinus());
    // The half-resolution compatibility probe misses broad off-screen sky
    // flux between the narrow specular lobes. Integrate the unresolved solar
    // footprint over the mean sea normal. Leave the near field and SSR alone.
    const envelope = N.dot(v.mul(vec3(-1, 1, -1)), vec3(sun.x, sun.y, sun.z)).clamp(0, 1);
    const aureole = pool.gpu
      ? float(0)
      : envelope
          .pow(10)
          .mul(smoothstep(11, 37, dist))
          .mul(0.56);
    const reflect = reflectedColor
      .mul(
        mix(vec3(1), pool.gpu ? vec3(0.34, 0.47, 0.64) : vec3(0.28, 0.41, 0.56), far.max(deepMix.mul(0.42))),
      )
      .mul(
        swellDrift.y
          .add(short.y)
          .mul(1.75)
          .add(wave.slope.y.mul(0.65))
          .clamp(-0.48, 0.62)
          .mul(far.max(openSea.mul(0.45)))
          .add(1),
      )
      .add(vec3(0.84, 0.82, 0.76).mul(aureole))
      .add(vec3(1.0, 0.72, 0.41).mul(glint))
      .div(glint.mul(0.005).add(1));
    const crest = ringFront
      .sub(0.197)
      .add(noise.x.mul(0.14))
      .abs()
      .pow(2)
      .mul(-298)
      .exp()
      .mul(smoothstep(0.078, 0.17, stoneWake.z))
      .mul(smoothstep(0.34, 2.3, stoneWake.z).oneMinus())
      .mul(grad.length().mul(5.31).add(0.177).min(1));
    const trough = ringFront
      .sub(0.064)
      .abs()
      .pow(2)
      .mul(-119)
      .exp()
      .mul(smoothstep(0.37, 1.85, stoneWake.z).oneMinus())
      .mul(stoneWake.w)
      .mul(0.46);
    const reflectedFlux = mix(
      reflect,
      reflect.mul(vec3(0.438, 0.523, 0.629)).add(vec3(0.009, 0.021, 0.027)),
      pool.gpu ? masking.mul(0.385) : masking,
    );
    const bodyDist = p.xz.sub(truckCenter.xz);
    const chine = N.dot(bodyDist, vec2(axis.y, axis.x.negate())).abs();
    const underChassis = smoothstep(1.67, 3.48, N.dot(axis, bodyDist).abs())
      .oneMinus()
      .mul(smoothstep(0.79, 1.57, chine).oneMinus());
    const eclipse = shoreOcclusion.mul(0.94).mul(contact.mul(0.12).add(0.88));
    const fogLight = mix(vec3(0.086, 0.135, 0.165), vec3(0.036, 0.068, 0.081), eclipse);
    // The shallow basin sees cool shade from the cliffs between warm cloud breaks.
    const gust = short.y.mul(0.94).add(wind.x.mul(1.34)).add(noise.y.mul(0.53)).add(wave.slope.y.mul(1.31));
    const flank = smoothstep(-0.14, 0.215, gust).mul(0.562).add(0.485);
    const bayTint = mix(
      vec3(0.44, 0.64, 0.73),
      vec3(0.3, 0.44, 0.61),
      smoothstep(0.4, 2.3, shelfDepth.max(depth)),
    );
    const baySky = mix(reflectedFlux, reflectedFlux.mul(bayTint).mul(flank), lee.mul(pool.gpu ? 0.36 : 0.9));
    const localReturn = typedVec3(mix(baySky, fogLight, eclipse.max(underChassis.mul(0.93)).mul(pool.gpu ? 0.55 : 1)));
    const mirrorMask = pool.gpu
      ? smoothstep(0.031, 0.186, mirrorColor.g)
          .oneMinus()
          .mul(smoothstep(0.026, 0.168, ray.y))
          .mul(smoothstep(0.19, 0.805, v.y).oneMinus())
      : float(0);
    let tint = transmit
      .mul(refractionWeight)
      .mul(mirrorMask.mul(0.731).mul(clear.mul(0.968).oneMinus()).oneMinus())
      .add(localReturn.mul(split).mul(mix(1, margin.mul(0.78).add(0.22), clear)))
      .mul(trough.oneMinus())
      .add(
        vec3(0.008, 0.019, 0.03).mul(pass.g.oneMinus().mul(0.58).add(0.42)).mul(clear.mul(0.87).oneMinus()),
      )
      .mul(shoreOcclusion.mul(0.34).add(contact.mul(0.14)).oneMinus());
    // True porous low-mean cellular Voronoi surf lace
    const qFlow = q.add(wind.mul(0.09)).add(noise.mul(0.035));
    const dProp = vec2(0.741, -0.671);
    const uv0Base = qFlow.sub(dProp.mul(clock.mul(0.072))).div(5.12);
    const uv1Base = qFlow.sub(dProp.mul(clock.mul(0.047))).div(2.03);
    const uv0 = vec2(
      uv0Base.x.mul(0.922).sub(uv0Base.y.mul(0.387)),
      uv0Base.x.mul(0.387).add(uv0Base.y.mul(0.922)),
    );
    const uv1 = vec2(
      uv1Base.x.mul(0.608).add(uv1Base.y.mul(0.794)),
      uv1Base.y.mul(0.608).sub(uv1Base.x.mul(0.794)),
    );
    const cell0 = texture(pool.foamTex, uv0);
    const cell1 = texture(pool.foamTex, uv1);
    const laceWeb = cell0.r.max(cell1.g.max(cell1.r.mul(0.55)).mul(0.74));
    const flow = q
      .mul(vec2(0.32, 0.52))
      .sub(clock.mul(vec2(0.01, 0.018)))
      .add(wind.mul(0.04));
    const body = cell0.r;
    const grain = cell1.r;
    const thread = laceWeb;
    const depthToBed = p.y.sub(bed);
    // Slow organic North Atlantic wave-breaking phase lip (~0.20 Hz)
    const kBreak = 6.283185 / 3.85;
    const phiBreak = N.dot(dProp, qFlow)
      .mul(kBreak)
      .sub(clock.mul(Math.sqrt(kBreak * 9.81) * 0.82))
      .add(3.97);
    const breath = phiBreak.sin().mul(0.5).add(0.5);
    const vortex = wind.mul(0.08).add(wave.slope.mul(0.12));
    const breakup = cell1.g.mul(0.65).add(cell0.r.mul(0.35));
    // Static ray-marched Atlantic wave exposure `waveExpose`
    // + narrow seaward outer-pier surf lace ONLY where exposed waves impact deep basalt cliffs (`shelfDepth > 0.35m`)!
    const archPiers = smoothstep(4.2, 5.6, p.x.add(49).abs())
      .mul(smoothstep(19.0, 14.0, p.x.add(49).abs()))
      .mul(smoothstep(8.5, 4.5, p.z.add(1.7).abs()));
    const weatherSide = smoothstep(6.8, 11.8, p.x.add(49).abs())
      .mul(archPiers)
      .mul(smoothstep(1.2, 4.6, p.z.add(1.7).abs()));
    const exposedCliff = smoothstep(0.32, 0.82, waveExpose).max(
      weatherSide.mul(0.7).mul(smoothstep(-58, -62, p.x)),
    );
    const collarReach = float(0.22).add(exposedCliff.mul(0.68)).add(breath.mul(0.24));
    const cliffCollar = smoothstep(collarReach, 0.04, cliffDist)
      .mul(laceWeb)
      .mul(smoothstep(0.32, 0.95, shelfDepth))
      .mul(breath.mul(0.45).add(0.55))
      .mul(exposedCliff)
      .mul(smoothstep(0.32, 0.79, breakup).mul(0.77).add(0.21))
      .mul(0.72);
    // Ultra-delicate breaking swash strictly on exposed seaward rock rims (0 inside sheltered cove & pebble beaches!)
    const rimReach = float(0.14).add(breath.mul(0.16));
    const coast = smoothstep(rimReach, 0.02, rockDist)
      .mul(smoothstep(0.03, 0.14, depthToBed))
      .mul(laceWeb)
      .mul(breath.mul(0.45).add(0.55))
      .mul(smoothstep(0.28, 0.83, waveExpose))
      .mul(smoothstep(18, 52, dist).oneMinus())
      .mul(0.41);
    const impact = smoothstep(0.08, 0.31, grad.length()).mul(shoreQuiet);
    const agitation = air.mul(impact.mul(0.56).add(0.44)).mul(motion.y.mul(0.64).add(0.36));
    const holes = smoothstep(0.59, 0.92, thread.add(noise.y.mul(0.32))).mul(grain.mul(0.79).add(0.11));
    const spray = agitation
      .mul(0.105)
      .add(impact.mul(0.024))
      .mul(holes)
      .mul(smoothstep(0.55, 0.88, breakup));
    const wetEdge = smoothstep(0.02, 0.22, depthToBed).mul(smoothstep(0.18, 0.44, depthToBed).oneMinus());
    let churn = float(0);
    if (pool.gpu) {
      // Local water excludes light from the sky behind the chassis. Keep the
      // actual planar silhouette and the contact wake at independent scales.
      const behind = N.dot(axis, bodyDist).negate().mul(N.sign(motion.x));
      const water = smoothstep(0.095, 0.325, hullWater.x.max(hullWater.y)).mul(
        smoothstep(0.77, 1.36, truckCenter.y).oneMinus(),
      );
      const cover = smoothstep(1.9, 3.78, behind.abs())
        .oneMinus()
        .mul(smoothstep(0.91, 1.59, chine).oneMinus())
        .mul(water);
      tint = mix(tint, tint.mul(mix(0.286, 0.736, clear)).add(mirrorColor.mul(0.062)), cover);
      const trail = behind.sub(1.27);
      const spreading = trail.max(0).mul(0.224);
      const wash = chine.sub(0.862).sub(spreading).add(noise.x.mul(0.219)).add(wave.slope.y.mul(0.15));
      const curling = wash
        .mul(wash)
        .div(spreading.mul(0.26).add(0.103))
        .negate()
        .exp()
        .mul(smoothstep(-0.58, 0.33, trail))
        .mul(smoothstep(0.21, 5.65, trail).oneMinus());
      const crest = chine
        .sub(1.023)
        .abs()
        .mul(-3.1)
        .exp()
        .mul(smoothstep(1.79, 2.64, behind.abs()).oneMinus());
      const stern = behind
        .sub(2.2)
        .abs()
        .mul(-4.48)
        .exp()
        .mul(smoothstep(0.94, 1.3, chine).oneMinus());
      const streak = texture(
        maps.lace,
        vec2(wash.mul(0.79), behind.mul(0.491).sub(clock.mul(1.39))).add(vortex),
      ).b;
      const froth = smoothstep(
        0.576,
        0.844,
        streak
          .mul(0.42)
          .add(thread.mul(0.409))
          .add(breakup.mul(0.257))
          .add(texture(maps.surf, flow.mul(4.28).add(vortex.mul(0.6))).r.mul(0.33)),
      );
      const aeration = texture(maps.lace, flow.mul(6.33).add(vortex)).r;
      const shoulderWake = behind.add(1.8);
      const ridge = chine.sub(0.91).sub(shoulderWake.mul(0.35)).add(noise.y.mul(0.13));
      const bubbles = ridge
        .mul(ridge)
        .mul(-8)
        .exp()
        .mul(smoothstep(-0.57, 0.15, shoulderWake))
        .mul(smoothstep(1, 5.3, shoulderWake).oneMinus())
        .mul(smoothstep(0.37, 0.79, aeration));
      churn = crest
        .mul(0.72)
        .add(bubbles.mul(0.96))
        .add(curling.mul(0.731))
        .add(stern.mul(0.162))
        .mul(froth)
        .mul(motion.y)
        .mul(water)
        .mul(0.82);
    }
    // Unified single-cap event foam across BOTH WebGPU and WebGL2
    const shallowSuppress = smoothstep(0.36, 0.78, column).oneMinus();
    const shoreFoam = coast
      .mul(shallowSuppress.mul(0.82).oneMinus())
      .add(cliffCollar.mul(shallowSuppress.mul(0.76).oneMinus()))
      .min(0.3);
    const foam = typedFloat(shoreFoam
      .max(churn.mul(0.67))
      .add(spray.mul(pool.gpu ? 0.65 : 0.75))
      .add(ring.mul(stoneWake.w).mul(0.3).mul(holes))
      .min(0.36)
      .mul(smoothstep(0.015, 0.14, gap))
      .mul(smoothstep(0.018, 0.075, column)));
    // Physically shadow-modulated seafoam: uses full-canopy Vsun & Vsky, luminance capped <= 0.42!
    const visFoam = waterVsun.mul(sunlight(pool, p)).mul(underChassis.mul(0.92).oneMinus());
    const foamAmb = vec3(0.105, 0.143, 0.174).mul(waterVsky).mul(shoreOcclusion.mul(0.65).oneMinus());
    const foamSun = vec3(1.0, 0.79, 0.57)
      .mul(1.85)
      .mul(N.dot(n, vec3(sun.x, sun.y, sun.z)).max(0))
      .mul(visFoam);
    const rawFoamRGB = vec3(0.68, 0.74, 0.76).mul(foamAmb.add(foamSun));
    const foamY = N.dot(rawFoamRGB, vec3(0.2126, 0.7152, 0.0722));
    const foamLight = rawFoamRGB.mul(float(0.42).div(foamY.max(0.00001)).min(1));
    m.colorNode = mix(
      tint.add(crest.mul(mix(0.12, 0.65, grain)).mul(vec3(0.36, 0.48, 0.54))),
      pool.gpu ? mix(foamLight, foamLight.mul(vec3(0.86, 0.96, 1.0)), churn.mul(1.2).min(0.75)) : foamLight,
      foam.mul(smoothstep(0.991, 0.9998, sunDot).oneMinus()),
    );
    // Entrained air is carried several metres beyond the rear wheel. Mix
    // turbid subsurface light separately from the short-lived surface foam.
    const fine = texture(
      pool.foamTex,
      q
        .mul(0.77)
        .add(noise.mul(0.117))
        .sub(clock.mul(vec2(0.095, 0.052))),
    );
    const holesWet = smoothstep(
      0.16,
      0.72,
      fine.r.mul(0.79).add(fine.g.mul(1.05)).add(cell1.r.mul(0.64)).add(ripple.r.mul(0.35)),
    );
    const tube = agitated.rim.mul(1.32).add(agitated.wedge.mul(0.74)).min(1);
    // Back-project a ray to the nearest solid. At grazing incidence
    // the submerged sidewall may appear metres away from the crest on
    // screen. Integrate the air mixed into that part of the column.
    const bottomPoint = q.sub(v.xz.mul(gap.clamp(0, 6)).mul(dist.div(zView.max(0.1))));
    const delta = bottomPoint.sub(truckCenter.xz);
    const groundArc = vec2(
      N.dot(axis, delta).abs().sub(1.32).div(0.73),
      N.dot(vec2(axis.y, axis.x.negate()), delta).abs().sub(0.895).div(0.56),
    );
    const aeration = N.dot(groundArc, groundArc)
      .mul(-0.62)
      .exp()
      .mul(motion.y)
      .mul(smoothstep(0.08, 0.36, hullWater.x.max(hullWater.y)))
      .mul(smoothstep(0.019, 0.36, thickness))
      .mul(smoothstep(3.25, 5.8, gap).oneMinus());
    const veil = agitated.wake
      .mul(0.75)
      .add(tube.mul(0.88))
      .add(aeration.mul(0.91))
      .min(0.94)
      .mul(smoothstep(0.008, 0.124, column));
    const churnTint = vec3(0.054, 0.099, 0.118)
      .mul(waterVsky.mul(0.62).add(0.47))
      .mul(noise.x.mul(0.36).add(wind.y.mul(0.33)).add(0.9));
    const airLight = vec3(0.38, 0.49, 0.53)
      .mul(waterVsky.mul(0.58).add(0.51))
      .add(vec3(0.57, 0.49, 0.37).mul(waterVsun).mul(0.82));
    const white = holesWet.mul(tube.mul(0.91).add(agitated.wake.mul(0.57))).min(0.84);
    const rising = smoothstep(0.34, 0.95, shelfDepth)
      .mul(exposedCliff)
      .mul(smoothstep(0.05, 0.29, gap))
      .mul(smoothstep(1.25, 0.09, cliffDist.add(noise.x.mul(0.28))))
      .mul(breath.mul(0.39).add(0.61))
      .mul(holesWet.mul(0.91).add(0.09));
    const laceLight = vec3(0.32, 0.431, 0.47)
      .mul(waterVsky.mul(0.53).add(0.47))
      .add(waterVsun.mul(vec3(0.28, 0.23, 0.19)));
    const moving = mix(mix(m.colorNode, laceLight, rising.mul(0.64)), churnTint, veil.mul(0.87));
    m.colorNode = mix(moving, airLight, white.mul(smoothstep(0.003, 0.078, gap)));
    // Spectral slopes travel with, and are stretched by, the orbital
    // displacement. Use the undisturbed coordinates to avoid texture swim.
    const oceanMask = oceanParam.z
      .mul(smoothstep(0.26, 1.14, shelfDepth))
      .mul(smoothstep(0.13, 1.44, rockDist));
    // Use the projected wave footprint as a continuous visibility term.
    // Fade the unresolved wavelengths into the unresolved solar lobe.
    const grazingAA = smoothstep(9, 30, dist)
      .mul(smoothstep(0.143, 0.031, v.y))
      .mul(smoothstep(1850, 1090, N.screenSize.y));
    const windResolution = N.max(oceanParam.x.fwidth(), oceanParam.y.fwidth())
      .max(footprint)
      .mul(grazingAA.mul(0.21).add(1));
    const ripples = windFacets(maps.windSlope, oceanParam.xy, windResolution);
    const chopWeight = oceanShape.w
      .mul(0.51)
      .add(0.92)
      .mul(smoothstep(0.11, 0.018, windResolution).mul(0.18).add(0.97));
    // At oblique range the grid covers many short swells. Restore crossed,
    // material-space slope energy at scales larger than the local footprint.
    const distanceWind = smoothstep(26, 94, dist).mul(smoothstep(510, 980, dist).oneMinus());
    const transverse = texture(maps.windSlope, q.mul(0.0073).add(clock.mul(vec2(-0.012, 0.013))))
      .xy.sub(0.5)
      .add(
        texture(maps.windSlope, rot.mul(0.0181).add(clock.mul(vec2(-0.022, 0.009))))
          .zw.sub(0.5)
          .mul(0.83),
      );
    const crossed = transverse.mul(distanceWind.mul(0.49));
    const bandSlope = typedVec2(oceanShape.xy.mul(0.987).add(ripples.total.mul(chopWeight)).add(crossed));
    const seaSlope = typedVec2(bandSlope.add(ripples.fine.mul(0.68)));
    const face = typedVec3(normalize(vec3(seaSlope.x.negate(), 1, seaSlope.y.negate())));
    const reflectedView = N.reflect(v.negate(), face);
    const cosEye = N.dot(v, face).max(0);
    const facingSky = smoothstep(-0.132, 0.264, reflectedView.y);
    const fr = cosEye.oneMinus().pow(5).mul(0.9796).add(0.0204);
    const solar = vec3(sun.x, sun.y, sun.z);

    const crestLight = smoothstep(0.217, 0.536, oceanShape.w)
      .mul(smoothstep(0.102, 0.391, oceanShape.z))
      .mul(N.dot(v.negate(), solar).max(0).pow(3));
    const rise = smoothstep(-0.32, 0.29, oceanShape.z);
    const deep = vec3(0.0019, 0.0075, 0.016)
      .mul(rise.mul(0.83).add(0.49))
      .add(vec3(0.002, 0.04, 0.038).mul(crestLight));
    const reflectedUp = normalize(vec3(reflectedView.x, reflectedView.y.max(0.009), reflectedView.z));
    const skyGloss = waterSky(pool.skyProbe, reflectedUp, footprint.mul(5).add(1.63).min(4.2));
    const reflectedCloud = skyGloss.mul(vec3(0.184, 0.311, 0.45)).mul(rise.mul(0.734).add(0.382));
    // A grazing facet can see the next wave instead of the sky.
    // Integrate the secondary sky bounce into those self-occluded facets.
    const bounceLight = vec3(0.008, 0.021, 0.036)
      .mul(rise.mul(0.43).add(0.68))
      .add(crestLight.mul(vec3(0.003, 0.025, 0.023)));
    const reflectedOcean = mix(bounceLight, reflectedCloud, facingSky).mul(
      smoothstep(-0.25, 0.097, reflectedView.y).mul(0.22).add(0.78),
    );
    const seaBase = typedVec3(mix(deep, reflectedOcean, fr.mul(0.79).add(0.037)));
    // Normalized solar lobe in slope space. Integrate unresolved
    // short waves into the footprint instead of clipping their peaks.
    const residual = bandSlope.add(ripples.fine.mul(0.331)).add(halfVec.xz.div(halfVec.y.max(0.12)));
    const sigma2 = ripples.missing
      .mul(0.49)
      .mul(chopWeight.mul(chopWeight))
      .add(oceanShape.xy.fwidth().length().mul(0.247).pow(2))
      .add(grazingAA.mul(0.00043))
      .add(0.024 ** 2);
    const rho = N.dot(residual, residual).div(sigma2);
    const core = rho.mul(-0.5).exp().div(sigma2).mul(0.00303);
    const penumbra = N.dot(residual, residual).mul(-65).exp().mul(0.033);
    const wide = sigma2.add(0.0026);
    const solarSpread = N.dot(residual, residual).mul(-0.5).div(wide).exp().mul(0.00293).div(wide);
    // Resolve the small, directional variation of the radiance within
    // the footprint separately from the much slower glint envelope.
    const localError = residual.mul(0.26).add(ripples.fine.mul(1.47));
    const facet = N.dot(localError, localError).div(sigma2).mul(-1.36).exp();
    // Small capillary facets contribute a narrow, intermittent solar image
    // inside the resolved slope distribution. They share the group velocity
    // of the wind bands, with no screen-space or frame-random dither.
    const spikeResidual = residual.add(ripples.fine.mul(0.955));
    const spikeVar = sigma2.mul(0.392).add(0.000159);
    const spikes = N.dot(spikeResidual, spikeResidual)
      .mul(-0.5)
      .div(spikeVar)
      .exp()
      .mul(0.000245)
      .div(spikeVar)
      .mul(smoothstep(0.14, 0.038, windResolution));
    const glints = mix(core, solarSpread, 0.14)
      .mul(facet.mul(1.31).add(0.262))
      .add(spikes)
      .add(penumbra)
      .mul(waterVsun)
      .mul(smoothstep(-0.043, 0.142, N.dot(face, solar)))
      .mul(smoothstep(-0.12, 0.115, cosEye))
      .mul(smoothstep(150, 560, dist).oneMinus());
    // Open the shoulder only for aligned facets. Keep distant grazing
    // footprints integrated at native resolution, including fast wind bands.
    const peak = smoothstep(1.083, 2.105, glints);
    const glintLight = glints
      .div(glints.mul(0.169).add(1))
      .mul(peak.pow(3).mul(3.025).mul(grazingAA.mul(0.44).oneMinus()).add(1));
    const glitter = mix(vec3(1, 0.86, 0.694), vec3(1, 0.95, 0.876), peak.mul(0.71)).mul(glintLight);
    // Aerated water replaces part of the interface only at breaking
    // crests. Its diffuse radiance is bounded by sky and visible sun.
    const crestThreads = smoothstep(0.315, 0.498, oceanShape.w)
      .mul(smoothstep(0.197, 0.443, oceanShape.z))
      .mul(laceWeb.mul(1.98).add(breakup.mul(0.59)).add(0.069).min(1))
      .mul(0.64);
    const crestFoam = vec3(0.131, 0.163, 0.185)
      .mul(waterVsky)
      .add(vec3(0.43, 0.39, 0.325).mul(sunVisWater).mul(N.dot(face, solar).max(0)));
    const radiant = mix(seaBase.add(glitter), crestFoam, crestThreads);
    const coated = pool.gpu ? radiant : radiant.div(radiant.mul(0.72).add(0.89));
    m.colorNode = typedVec3(mix(m.colorNode, coated, oceanMask));

    // Horizontal optical depth through a maritime boundary layer. The same
    // horizon radiance as the dome supplies the asymptote in every direction.
    const horizonDir = normalize(vec3(v.x.negate(), 0.0001, v.z.negate()));
    const horizon = seaAir(horizonDir, sun);
    const mu = N.dot(horizonDir, vec3(sun.x, sun.y, sun.z)).clamp(-1, 1);
    const mie = float(0.39).div(float(1.61).sub(mu.mul(1.56)).pow(1.5));
    const rayleigh = mu.mul(mu).add(1).mul(0.75);
    const optical = vec3(0.00011, 0.00018, 0.00037).mul(rayleigh).add(mie.mul(0.00037)).add(0.00021);
    const haze = optical
      .mul(dist.sub(30).max(0))
      .negate()
      .exp()
      .mul(smoothstep(510, 1480, dist).oneMinus())
      .oneMinus();
    const breaker = texture(maps.surf, p.xz.mul(0.041).add(clock.mul(vec2(-0.027, 0.011)))).b;
    const froth = texture(maps.lace, p.xz.mul(0.127).add(clock.mul(vec2(-0.046, 0.021)))).b;
    const shadow = texture(maps.surf, p.xz.mul(0.00218).add(clock.mul(vec2(-0.00151, 0.00042)))).b;
    const offshoreWind = breaker
      .sub(0.47)
      .mul(0.89)
      .add(froth.sub(0.5).mul(0.53))
      .clamp(-0.33, 0.372)
      .mul(smoothstep(24, 87, dist));
    let cloud = mix(1, shadow.mul(1.14).add(0.415), smoothstep(80, 350, dist)).mul(offshoreWind.add(1));
    if (pool.gpu) {
      const windBand = wind.y.mul(0.48).add(short.x.mul(0.47)).add(weather.y.mul(0.77)).clamp(-0.21, 0.25);
      cloud = cloudLight(p).mul(0.865).add(0.132).mul(windBand.add(1)).mul(offshoreWind.mul(0.39).add(1));
    }
    // Aeration at the impact edge, then a thin outward drift of entrained air.
    // The same fetch and contact masks gate the geometry and the radiance.
    // Resolve the exposed west headland separately from the lee channel (interface).
    const pier = smoothstep(-55.1, -57.48, p.x)
      .mul(smoothstep(12, 18, p.z))
      .mul(smoothstep(35, 30, p.z))
      .mul(smoothstep(0.193, 0.51, waveExpose));
    const seaward = smoothstep(-53.3, -56.8, p.x)
      .mul(smoothstep(19, 11, p.z.abs()))
      .mul(smoothstep(0.016, 0.215, waveExpose))
      .max(pier.mul(0.64).mul(breaker.mul(0.72).add(0.47)))
      .mul(smoothstep(0.009, 0.133, depthToBed));
    const pulse = p.x.mul(1.24).sub(p.z.mul(1.35)).sub(clock.mul(3.46)).sin().mul(0.5).add(0.5);
    const fringeWave = rockDist.sub(breaker.mul(0.53)).add(noise.y.mul(0.28));
    const collar = smoothstep(pulse.mul(1.09).add(1.21), -0.031, fringeWave).mul(
      breakup.mul(1.39).add(grain.mul(0.68)).add(0.46).min(1),
    );
    const net = texture(pool.foamTex, uv0.mul(0.47).add(wind.mul(0.077))).r;
    const drift = smoothstep(8.3, 0.81, fringeWave)
      .mul(laceWeb.max(net.mul(0.956)).mul(2.21).min(0.86))
      .mul(smoothstep(0.21, 0.54, breaker.add(vortex.x)));
    const frothy = collar.max(drift).mul(seaward).mul(pulse.mul(0.27).add(0.73));
    const airy = vec3(0.42, 0.493, 0.545)
      .mul(waterVsky)
      .add(vec3(0.448, 0.382, 0.277).mul(waterVsun).mul(N.dot(solar, face).max(0)));
    // Reflect the coastal relief without a synthetic offshore foam belt.
    const rebound = texture(
      this.mirror.texture,
      baseMirrorUV.add(seaSlope.mul(vec2(0.014, 0.032))).clamp(0.005, 0.995),
    ).level(2.8).rgb;
    const shoreReflection = smoothstep(86, 185, dist)
      .mul(smoothstep(817, 480, dist))
      .mul(smoothstep(0.03, 0.189, rebound.g).oneMinus())
      .mul(0.648)
      .mul(oceanMask);
    // A shelf of turquoise water beyond the tidal pool. Scattered blue
    // light drops out as the open ocean deepens. Preserve pale sun glints.
    const shelfDistance = p.xz.length();
    const shelf = smoothstep(49, 93, shelfDistance)
      .mul(smoothstep(244, 98, shelfDistance))
      .mul(oceanMask)
      .mul(smoothstep(0.34, 0.039, (m.colorNode as any).g))
      .mul(shadow.mul(0.32).add(0.78));
    const overShelf = (m.colorNode as any).add(vec3(0.001, 0.043, 0.052).mul(shelf));
    const returnLight = mix(overShelf.mul(cloud), rebound.mul(0.67), shoreReflection);
    // Finite emitters reflected by the moving capillary normals. Restrict
    // the return to forward-facing lights over visible water near the hull.
    const rippleUV = rot.mul(vec2(1.81, 3.77)).add(vec2(-0.063, 0.072).mul(clock));
    const lampRipples = texture(maps.surf, rippleUV).rg.sub(0.5);
    const glintNormal = normalize(n.add(vec3(lampRipples.x, 0, lampRipples.y).mul(0.39)));
    const lampReturn = (source: any) => {
      const delta = source.sub(p),
        range = delta.length().max(0.04);
      const l = delta.div(range);
      const front = N.dot(l.xz, axis).negate().sub(l.y.mul(headSlope));
      const half = normalize(v.add(l));
      const h = N.dot(glintNormal, half).clamp(0, 1);
      const cone = smoothstep(0.21, 0.82, front).mul(smoothstep(10, 1.5, range));
      const ripple = short.y.mul(1.8).add(swellDrift.x.mul(0.86)).add(0.76).clamp(0.13, 1.45);
      return cone
        .mul(h.pow(682).mul(2.72).add(h.pow(211).mul(0.224)))
        .mul(l.y.max(0))
        .mul(ripple)
        .div(range.mul(range).mul(0.31).add(0.51));
    };
    const beams = lampReturn(lampL)
      .add(lampReturn(lampR))
      .mul(smoothstep(1.23, 0.63, truckCenter.y));
    const headlight = vec3(0.771, 0.912, 1.058).mul(beams);
    m.colorNode = mix(mix(returnLight, airy.mul(cloud.min(1.17)), frothy).add(headlight), horizon, haze);
    // Mathematically continuous waterline contact feather: matches cinema.ts waterBlend across gap -> 0!
    const gPos = gap.max(0);
    const edgeW = gPos.fwidth().mul(0.5).clamp(0.001, 0.018);
    const contactFade = smoothstep(0.004, 0.16, gPos).mul(smoothstep(0.001, edgeW.mul(2).add(0.001), gPos));
    const underlyingRock = texture(this.bottom.texture, screenUV).rgb;
    if (pool.gpu) {
      // Half-float composite alpha carries negative linear range only for
      // exposed ocean. The cinema resolve reads RGB. No prior solid, spray,
      // sky, cove or newly disoccluded sample can enter the accumulator.
      this.history = new T.RenderTarget(1, 1, { type: T.HalfFloatType, depthBuffer: false });
      const film = this.history.texture;
      film.type = T.HalfFloatType;
      film.minFilter = film.magFilter = T.LinearFilter;

      const clipP = this.previousProjection.mul(vec4(p, 1));
      const oldUV = clipP.xy.div(clipP.w.max(0.1)).mul(vec2(0.5, -0.5)).add(0.5);
      // A finite shutter sees light both along the line of sight and
      // at the camera-reprojected intersection. Reject motion larger
      // than a few display pixels instead of trailing the horizon.
      const shift = oldUV.sub(screenUV).length().mul(N.screenSize.y);
      const previousUV = mix(screenUV, oldUV, smoothstep(1.4, 13, shift).mul(0.72).add(0.13));
      const history = texture(film, previousUV.clamp(0.001, 0.999));
      const validDepth = history.a.negate().sub(clipP.w).abs().div(clipP.w.max(1));
      const visible = smoothstep(0.496, 0.472, N.max(oldUV.x.sub(0.5).abs(), oldUV.y.sub(0.5).abs())).mul(
        smoothstep(0.27, 0.034, validDepth),
      );
      const openWater = smoothstep(0.69, 0.98, oceanMask)
        .mul(smoothstep(1.2, 4.7, gap))
        .mul(smoothstep(2, 5, rockDist));
      const prior = history.rgb.min((m.colorNode as any).mul(2.2).add(vec3(0.138, 0.143, 0.15)));
      // Do not drag a fast moving glint along the previous camera ray.
      const coherent = smoothstep(0.49, 0.15, oceanShape.xy.length()).mul(
        smoothstep(0.22, 0.019, oceanShape.xy.fwidth().length()),
      );
      const weight = visible
        .mul(this.shutter)
        .mul(openWater)
        .mul(smoothstep(24, 7, shift))
        .mul(coherent)
        .mul(crestThreads.mul(1.6).oneMinus());
      const integrated = mix(m.colorNode, prior, weight);
      m.colorNode = mix(underlyingRock, integrated, contactFade);
      m.outputNode = vec4(N.output.rgb, N.select(openWater.greaterThan(0.93), zView.negate(), float(1)));
    }
    m.maskNode = gap
      .greaterThan(0.001)
      .and(v.y.greaterThan(0.00001))
      .and(bottomZ(screenUV).greaterThan(dist.mul(0.3)));
    m.fog = false;
    g.addEventListener("dispose", () => {
      this.history?.dispose();
      this.history?.texture.dispose(); // Copy destination, never bound as a render target.
    });
    this.plane = new T.Mesh(g, m);
    this.plane.frustumCulled = false;
    const vignette = screenUV.sub(0.5).length().pow(2).mul(0.277).oneMinus();
    const base = texture(this.bottom.texture, screenUV).rgb;
    const halo = N.Fn(() => {
      const flux = vec3(0).toVar();
      for (const [dx, dy] of [
        [1, 0],
        [-1, 0],
        [0, 1],
        [0, -1],
      ]) {
        const light = texture(
          this.bottom.texture,
          screenUV.add(vec2(dx, dy).div(N.screenSize).mul(2.16)),
        ).rgb;
        flux.addAssign(light.sub(2.19).max(0).min(3.7).mul(0.021));
      }
      return flux;
    })();
    const finish = (c: any) => c.mul(c.max(0.002).min(1.8).pow(0.083)).mul(vignette);
    const glBg = finish(base.add(halo)).mul(blueNoise().mul(0.016).add(1));
    this.scene.backgroundNode = pool.gpu ? base : glBg;
    // WebGL2 blends finish(water) cleanly into shared glBg across gap -> 0 (zero edge step!)
    if (!pool.gpu) m.colorNode = mix(glBg, finish(m.colorNode), contactFade);
    this.scene.add(this.plane);
  }
  resize(w: number, h: number) {
    this.bottom.setSize(w, h);
    if (this.cinema) {
      this.mirror.setSize(w, h);
      this.cinema.resize(w, h);
      const t = this.history!;
      // Only used as a copy destination. No framebuffer bind occurs
      // to invalidate the sampled texture on a DPR change.
      if (t.width !== w || t.height !== h) {
        t.setSize(w, h);
        t.texture.needsUpdate = true;
      }
      this.lastTime = -1;
    } else this.mirror.setSize(Math.ceil(w / 2), Math.ceil(h / 2));
  }
  draw(renderer: T.WebGPURenderer, world: T.Scene, camera: T.PerspectiveCamera, present = true) {
    updateDeck(clock.value);
    const reflected = this.reflect;
    reflected.copy(camera);
    // Only a vehicle connected to the free surface contributes to its mirror.
    // Keep the main and shadow visibility independent of the mirrored frustum.
    if (truckCenter.value.y > 0.37 || Math.max(hullWater.value.x, hullWater.value.y) < 0.08)
      reflected.layers.disable(1);
    reflected.zoom = camera.zoom * mirrorZoom;
    reflected.updateProjectionMatrix();
    reflected.position.y *= -1;
    const f = camera.getWorldDirection(new T.Vector3());
    f.y *= -1;
    reflected.lookAt(f.add(reflected.position));
    clip.value = -0.035;
    renderer.setRenderTarget(this.mirror);
    renderer.render(world, reflected);
    clip.value = -500;
    renderer.setRenderTarget(this.bottom);
    renderer.render(world, camera);
    if (this.cinema) this.cinema.prepare(renderer, camera);
    else renderer.setRenderTarget(null);
    if (this.history) {
      const dt = clock.value - this.lastTime;
      const continuous =
        dt > 0 &&
        dt < 0.054 &&
        this.lastTime >= 0 &&
        Math.abs(camera.fov - this.lastFov) < 0.6 &&
        this.lastEye.distanceTo(camera.position) < 0.26 &&
        this.lastAngle.angleTo(camera.quaternion) < 0.025;
      this.shutter.value = continuous ? Math.min(0.386, Math.exp(-dt * 58)) : 0;
    }
    this.panels?.();
    renderer.render(this.scene, camera);
    if (!present) return;
    this.cinema?.finish(renderer, clock.value);
    if (this.cinema && this.history) {
      renderer.copyTextureToTexture(this.cinema.composite.texture, this.history.texture);
      this.previousProjection.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      this.lastEye.copy(camera.position);
      this.lastAngle.copy(camera.quaternion);
      this.lastTime = clock.value;
      this.lastFov = camera.fov;
    }
  }
}
