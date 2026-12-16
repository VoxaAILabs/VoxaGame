import { applyValleyHeights, applyValleyMaterials, falls, riverAt, riverLimits, valleyBridgeZ, valleyCenter, valleyHeight, valleyStart } from "./valley-layout.js";
import { broadleaves, conifers, makeBroadleaf, makeConifer } from "./valley-trees.js";
import { indexTerrainFacets } from "./terrain-facets.js";

// Reuse the engine bundle's core and node graph, including the WebGL2 recovery path.
import * as three_webgpu_exports from "../main.js";
import {
  ACESFilmicToneMapping, AddEquation, AdditiveBlending, BackSide, Bone, BoxGeometry, BufferAttribute,
  BufferGeometry, CircleGeometry, ClampToEdgeWrapping, Color, CustomBlending, CylinderGeometry,
  DataTexture, DataUtils, DepthTexture, DoubleSide, DstAlphaFactor, DstColorFactor, DynamicDrawUsage,
  Float32BufferAttribute, FloatType, Fn, Group, HalfFloatType, If, IndirectStorageBufferAttribute,
  InstancedBufferAttribute, InstancedBufferGeometry, LessEqualCompare, LinearFilter,
  LinearMipmapLinearFilter, Loop, Matrix4, MaxEquation, Mesh, MeshBasicNodeMaterial, NearestFilter,
  NoBlending, NoColorSpace, NodeMaterial, OneFactor, OneMinusSrcAlphaFactor, OrthographicCamera,
  PerspectiveCamera, PlaneGeometry, QuadMesh, Quaternion, RGBAFormat, RedFormat,
  PostProcessing as RenderPipeline, RenderTarget, RendererUtils, RepeatWrapping, SRGBColorSpace, Scene,
  Skeleton, SkinnedMesh, Sphere, StorageBufferAttribute, TextureLoader, Uint16BufferAttribute,
  Uint32BufferAttribute, UnsignedByteType, Vector2, Vector3, Vector4, WebGPUCoordinateSystem,
  WebGPURenderer, ZeroFactor, abs, asin, atan, atomicAdd, atomicStore, attribute, cameraPosition,
  cameraProjectionMatrix, cameraViewMatrix, clamp as clamp2, cos, cross, dFdx, dFdy, dot, exp, exp2,
  faceDirection, float, floor, fract, fwidth, getViewPosition, instanceIndex, int, ivec2, length, log2,
  log2 as log22, max, min, mix, mrt, normalGeometry, normalLocal, normalWorld, normalize as normalize2,
  output, pass, positionGeometry, positionLocal, positionWorld, pow, reflect, refract, round, rtt,
  sRGBTransferOETF, saturate, screenCoordinate, screenSize, screenUV, select, sign as sign2, sin,
  smoothstep as smoothstep2, sqrt, step, storage, texture, textureLoad, uint, uniform, uniformArray,
  uv as uv$1, varying, varyingProperty, vec2, vec3, vec4,
  bloom, interleavedGradientNoise,
} from "../main.js";

function vogelDiskSample(index, count, phase) {
  const angle = float(index).mul(2.399963229728653).add(phase);
  return vec2(cos(angle), sin(angle)).mul(sqrt(float(index).add(0.5).div(count)));
}

var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __export = (target, all2) => {
  for (var name in all2)
    __defProp(target, name, { get: all2[name], enumerable: true });
};

// src/core/space.js
function snowWeight(x, band = 46) {
  const d = Math.abs(wrapX(x));
  const t = (P / 4 + band - d) / (2 * band);
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
}
var P, R, L, HALF_L, HALF_P, CEILING, wrapX, deltaX, lapOf;
var init_space = __esm({
  "src/core/space.js"() {
    P = 1024;
    R = P / (2 * Math.PI);
    L = 640;
    HALF_L = L / 2;
    HALF_P = P / 2;
    CEILING = R * 0.86;
    wrapX = (x) => x - P * Math.floor(x / P + 0.5);
    deltaX = (x1, x0) => wrapX(x1 - x0);
    lapOf = (x) => Math.floor(x / P + 0.5);
  }
});

// src/render/bend.js
var bendOriginX, bendAmount, bendAngle, bendPoint, bendTurn, bendRigidPoint;
var init_bend = __esm({
  "src/render/bend.js"() {
    init_space();
    bendOriginX = uniform(0);
    bendAmount = uniform(1);
    bendAngle = Fn(([p]) => p.x.sub(bendOriginX).div(R).mul(bendAmount));
    bendPoint = Fn(([p]) => {
      const a = bendAngle(p);
      const r = float(R).sub(p.y);
      const bent = vec3(bendOriginX.add(r.mul(sin(a))), float(R).sub(r.mul(cos(a))), p.z);
      return bent.mul(bendAmount).add(p.mul(float(1).sub(bendAmount)));
    });
    bendTurn = Fn(([d, a]) => {
      const c = cos(a), s = sin(a);
      return vec3(d.x.mul(c).sub(d.y.mul(s)), d.x.mul(s).add(d.y.mul(c)), d.z);
    });
    bendRigidPoint = Fn(([p, pivot]) => {
      const a = bendAngle(pivot);
      return bendPoint(pivot).add(bendTurn(p.sub(pivot), a));
    });
  }
});

// src/core/joints.js
var JOINTS, JOINT_INDEX;
var init_joints = __esm({
  "src/core/joints.js"() {
    JOINTS = [
      "Root",
      "Hip",
      "Leg_Upper.L",
      "Leg_Lower.L",
      "Leg_Upper.R",
      "Leg_Lower.R",
      "Spine1",
      "Spine2",
      "Chest",
      "Neck",
      "Head",
      "Arm_Upper.L",
      "Arm_Lower.L",
      "Arm_IK.L",
      "Hand_IK.L",
      "Hand.L",
      "Arm_Upper.R",
      "Arm_Lower.R",
      "Arm_IK.R",
      "Hand_IK.R",
      "Hand.R",
      "Leg_IK.L",
      "foot.L",
      "toe.L",
      "Leg_Target.L",
      "Leg_IK.R",
      "foot.R",
      "toe.R",
      "Leg_Target.R",
      "Board",
      "Deck",
      "Front_Bend",
      "Center_Bend",
      "Back_Bend",
      "Back_Axle",
      "Front_Axle"
    ];
    JOINT_INDEX = Object.fromEntries(JOINTS.map((n, i) => [n, i]));
  }
});

// src/render/sky/bake.js
function sampleHeights(source, nx, nz) {
  const out = new Float32Array(nx * nz);
  const heightFn = typeof source === "function" ? source : source.height ? (x, z) => source.height(x, z) : null;
  const grid = typeof source === "function" ? null : source.grid;
  let g = null;
  if (grid && grid.height && grid.nx && grid.nz) {
    const gdx = grid.dx || P / grid.nx, gdz = grid.dz || L / Math.max(1, grid.nz - 1);
    g = { h: grid.height, nx: grid.nx, nz: grid.nz, dx: gdx, dz: gdz, x0: grid.x0 ?? -P / 2, z0: grid.z0 ?? -L / 2 };
    if (heightFn) {
      const at = (x, z) => gridAt(g, x, z);
      let worst = 0;
      for (let i = 0; i < 24; i++) {
        const x = -P / 2 + i * 197.3 % P, z = -L / 2 + 20 + i * 83.7 % (L - 40);
        worst = Math.max(worst, Math.abs(at(x, z) - heightFn(x, z)));
      }
      if (worst > 0.6) g = null;
    }
  }
  if (g) {
    for (let k = 0; k < nz; k++) {
      const z = ((k + 0.5) / nz - 0.5) * L;
      for (let i = 0; i < nx; i++) out[k * nx + i] = gridAt(g, ((i + 0.5) / nx - 0.5) * P, z);
    }
    return out;
  }
  if (!heightFn) throw new Error("bakeTerrainLight: need a height(x, z) function or a world with .grid");
  const cx = Math.min(nx, 1024), cz = Math.min(nz, 640);
  const coarse = cx === nx && cz === nz ? out : new Float32Array(cx * cz);
  for (let k = 0; k < cz; k++) {
    const z = ((k + 0.5) / cz - 0.5) * L;
    for (let i = 0; i < cx; i++) coarse[k * cx + i] = heightFn(((i + 0.5) / cx - 0.5) * P, z);
  }
  if (coarse === out) return out;
  for (let k = 0; k < nz; k++) {
    const fk = Math.min(cz - 1, Math.max(0, (k + 0.5) / nz * cz - 0.5));
    const k0 = Math.floor(fk), k1 = Math.min(cz - 1, k0 + 1), tk = fk - k0;
    for (let i = 0; i < nx; i++) {
      const fi = (i + 0.5) / nx * cx - 0.5 + cx;
      const i0 = Math.floor(fi), ti = fi - i0, a = i0 % cx, b = (i0 + 1) % cx;
      const top = coarse[k0 * cx + a] * (1 - ti) + coarse[k0 * cx + b] * ti;
      const bot = coarse[k1 * cx + a] * (1 - ti) + coarse[k1 * cx + b] * ti;
      out[k * nx + i] = top * (1 - tk) + bot * tk;
    }
  }
  return out;
}
function gridAt(g, x, z) {
  let fx = (x - g.x0) / g.dx, fz = (z - g.z0) / g.dz;
  fx -= g.nx * Math.floor(fx / g.nx);
  fz = Math.min(g.nz - 1, Math.max(0, fz));
  const i0 = Math.floor(fx), k0 = Math.min(g.nz - 1, Math.floor(fz));
  const i1 = (i0 + 1) % g.nx, k1 = Math.min(g.nz - 1, k0 + 1), tx = fx - i0, tz = fz - k0;
  const h = g.h, n = g.nx;
  return (h[k0 * n + i0 % n] * (1 - tx) + h[k0 * n + i1] * tx) * (1 - tz) + (h[k1 * n + i0 % n] * (1 - tx) + h[k1 * n + i1] * tx) * tz;
}
function boxBlur(src, dst, nx, nz, radius, alongX) {
  const inv = 1 / (2 * radius + 1);
  if (alongX) {
    for (let k = 0; k < nz; k++) {
      const row = k * nx;
      let sum = 0;
      for (let i = -radius; i <= radius; i++) sum += src[row + (i + nx) % nx];
      for (let i = 0; i < nx; i++) {
        dst[row + i] = sum * inv;
        let a = i + radius + 1, b = i - radius;
        if (a >= nx) a -= nx;
        if (b < 0) b += nx;
        sum += src[row + a] - src[row + b];
      }
    }
  } else {
    const sum = new Float32Array(nx);
    for (let k = -radius; k <= radius; k++) {
      const row = Math.min(nz - 1, Math.max(0, k)) * nx;
      for (let i = 0; i < nx; i++) sum[i] += src[row + i];
    }
    for (let k = 0; k < nz; k++) {
      const row = k * nx, add3 = Math.min(nz - 1, k + radius + 1) * nx, sub3 = Math.max(0, k - radius) * nx;
      for (let i = 0; i < nx; i++) {
        dst[row + i] = sum[i] * inv;
        sum[i] += src[add3 + i] - src[sub3 + i];
      }
    }
  }
}
function transpose2(src, dst, nx, nz) {
  const B4 = 32;
  for (let k0 = 0; k0 < nz; k0 += B4) for (let i0 = 0; i0 < nx; i0 += B4) {
    const k1 = Math.min(nz, k0 + B4), i1 = Math.min(nx, i0 + B4);
    for (let k = k0; k < k1; k++) for (let i = i0; i < i1; i++) dst[i * nz + k] = src[k * nx + i];
  }
}
function bakeTerrainLight(source, opts = {}) {
  const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
  const nx = opts.nx ?? 1024, nz = opts.nz ?? 1280;
  const h = sampleHeights(source, nx, nz);
  const data = new Uint8Array(nx * nz * 4);
  const dz = L / nz;
  const hT = new Float32Array(nx * nz), litT = new Float32Array(nx * nz), thickT = new Float32Array(nx * nz);
  transpose2(h, hT, nx, nz);
  const hullZ = new Float32Array(nz), hullH = new Float32Array(nz);
  const kSun = Math.max(0, Math.ceil((SUN_Z + HALF_L) / dz - 0.5 + 1e-6));
  const invPi = 1 / Math.PI;
  for (let i = 0; i < nx; i++) {
    const col2 = i * nz;
    let top = -1;
    let minSlope = Infinity;
    for (let k = 0; k < kSun; k++) litT[col2 + k] = 1;
    for (let k = kSun; k < nz; k++) {
      const zc = ((k + 0.5) / nz - 0.5) * L - SUN_Z, hh = hT[col2 + k];
      while (top >= 1) {
        const ax = hullZ[top] - hullZ[top - 1], ay = hullH[top] - hullH[top - 1];
        const bx = zc - hullZ[top - 1], by = hh - hullH[top - 1];
        if (ax * by - ay * bx >= 0) top--;
        else break;
      }
      let f = 1;
      if (top >= 0) {
        const y0 = hh + (hullH[top] - hh) / (zc - hullZ[top]) * zc;
        const t = (y0 - R) / SUN_RADIUS;
        f = t <= -1 ? 1 : t >= 1 ? 0 : (Math.acos(t) - t * Math.sqrt(1 - t * t)) * invPi;
      }
      litT[col2 + k] = f;
      thickT[col2 + k] = minSlope === Infinity ? 0 : R - minSlope * zc - hh;
      const slope = (R - hh) / zc;
      if (slope < minSlope) minSlope = slope;
      top++;
      hullZ[top] = zc;
      hullH[top] = hh;
    }
  }
  const lit = new Float32Array(nx * nz);
  transpose2(litT, lit, nz, nx);
  transpose2(thickT, litT, nz, nx);
  for (let j = 0; j < nx * nz; j++) {
    const t = litT[j];
    data[j * 4 + 2] = t <= 0 ? 0 : t >= SHADOW_TOP_RANGE ? 255 : Math.round(t / SHADOW_TOP_RANGE * 255);
  }
  const tmp3 = new Float32Array(nx * nz);
  for (let k = 0; k < nz; k++) {
    const row = k * nx;
    for (let i = 0; i < nx; i++) tmp3[row + i] = (lit[row + (i + nx - 1) % nx] + 2 * lit[row + i] + lit[row + (i + 1) % nx]) * 0.25;
  }
  for (let k = 0; k < nz; k++) {
    const a = Math.max(0, k - 1) * nx, b = k * nx, c = Math.min(nz - 1, k + 1) * nx;
    for (let i = 0; i < nx; i++) data[(b + i) * 4] = Math.round((tmp3[a + i] + 2 * tmp3[b + i] + tmp3[c + i]) * 0.25 * 255);
  }
  const mx = P / nx;
  const blurA = new Float32Array(nx * nz), blurB = new Float32Array(nx * nz);
  const scales = [3.5, 14];
  const occl = new Float32Array(nx * nz);
  for (const s of scales) {
    const rx = Math.max(1, Math.round(s / mx)), rz = Math.max(1, Math.round(s / dz));
    boxBlur(h, tmp3, nx, nz, rx, true);
    boxBlur(tmp3, blurA, nx, nz, rz, false);
    boxBlur(blurA, tmp3, nx, nz, rx, true);
    boxBlur(tmp3, blurB, nx, nz, rz, false);
    const k = 0.75 / s;
    for (let j = 0; j < occl.length; j++) {
      const d = blurB[j] - h[j];
      if (d > 0) occl[j] += d * k;
    }
  }
  for (let j = 0; j < occl.length; j++) {
    data[j * 4 + 1] = Math.round(Math.exp(-occl[j]) * 255);
    const a = (h[j] - HEIGHT_MIN) / HEIGHT_RANGE;
    data[j * 4 + 3] = a <= 0 ? 0 : a >= 1 ? 255 : Math.round(a * 255);
  }
  const t1 = typeof performance !== "undefined" ? performance.now() : Date.now();
  return { data, nx, nz, ms: t1 - t0 };
}
var SUN_Z, SUN_RADIUS, SHADOW_TOP_RANGE, HEIGHT_MIN, HEIGHT_RANGE;
var init_bake = __esm({
  "src/render/sky/bake.js"() {
    init_space();
    SUN_Z = -HALF_L + 6;
    SUN_RADIUS = 16;
    SHADOW_TOP_RANGE = 127.5;
    HEIGHT_MIN = -24;
    HEIGHT_RANGE = 204;
  }
});

// src/render/sky/light.js
var light_exports = {};
__export(light_exports, {
  AMBIENT: () => AMBIENT,
  EXPOSURE: () => EXPOSURE,
  HAZE_CLEAR: () => HAZE_CLEAR,
  HAZE_DENSITY: () => HAZE_DENSITY,
  HAZE_TINT: () => HAZE_TINT,
  MIE_G: () => MIE_G,
  MIE_TINT: () => MIE_TINT,
  SIGT: () => SIGT,
  STAR_RADIUS: () => STAR_RADIUS,
  STAR_Z: () => STAR_Z,
  SUN_LATE: () => SUN_LATE,
  SUN_LATE_FROM: () => SUN_LATE_FROM,
  SUN_POS: () => SUN_POS,
  SUN_POWER: () => SUN_POWER,
  SUN_RADIUS: () => SUN_RADIUS2,
  SUN_REACH: () => SUN_REACH,
  SUN_SIGT: () => SUN_SIGT,
  SUN_Z: () => SUN_Z2,
  airDirect: () => airDirect,
  airGlow: () => airGlow,
  airNear: () => airNear,
  airPath: () => airPath,
  airTransmittance: () => airTransmittance,
  bakeTerrainShadow: () => bakeTerrainShadow,
  bendOriginCS: () => bendOriginCS,
  dusk: () => dusk,
  duskAt: () => duskAt,
  duskZ: () => duskZ,
  dynamicShadow: () => dynamicShadow,
  dynamicShadowMap: () => dynamicShadowMap,
  dynamicShadowMatrix: () => dynamicShadowMatrix,
  dynamicShadowParams: () => dynamicShadowParams,
  exposure: () => exposure,
  exposureAt: () => exposureAt,
  groundBounce: () => groundBounce,
  groundHeight: () => groundHeight,
  haze: () => haze,
  hazeBent: () => hazeBent,
  hazeInscatter: () => hazeInscatter,
  hazeTransmit: () => hazeTransmit,
  lightAt: () => lightAt,
  mieLobe: () => mieLobe,
  skyAmbient: () => skyAmbient,
  skyColour: () => skyColour,
  skyRamp: () => skyRamp,
  snowAt: () => snowAt,
  specularOcclusion: () => specularOcclusion,
  sunAtDistance: () => sunAtDistance,
  sunAtDistanceJS: () => sunAtDistanceJS,
  sunDir: () => sunDir,
  sunDist: () => sunDist,
  sunFromBent: () => sunFromBent,
  sunLight: () => sunLight,
  sunVisibility: () => sunVisibility,
  terrainAO: () => terrainAO,
  terrainLightSample: () => terrainLightSample,
  terrainShadow: () => terrainShadow,
  terrainShadowMap: () => terrainShadowMap,
  whiteBalance: () => whiteBalance
});
function bakeTerrainShadow(source, opts) {
  const { data, nx, nz, ms } = bakeTerrainLight(source, opts);
  const tex = new DataTexture(data, nx, nz, RGBAFormat, UnsignedByteType);
  tex.wrapS = RepeatWrapping;
  tex.wrapT = ClampToEdgeWrapping;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.colorSpace = NoColorSpace;
  tex.needsUpdate = true;
  tex.userData.ms = ms;
  const old = terrainShadowMap.value;
  terrainShadowMap.value = tex;
  if (old && old !== blank) old.dispose();
  return tex;
}
function sunAtDistanceJS(d) {
  const p = SUN_POWER.value, s = SUN_SIGT.value, l = SUN_LATE.value, e = Math.max(0, d - SUN_LATE_FROM), f = 1 / (1 + d / SUN_REACH.value);
  return [p.x * Math.exp(-s.x * d - l.x * e) * f, p.y * Math.exp(-s.y * d - l.y * e) * f, p.z * Math.exp(-s.z * d - l.z * e) * f];
}
function lightAt(z, y = 0) {
  const d = Math.hypot(R - y, SUN_Z2 - z), dk = duskAt(z);
  const sun = sunAtDistanceJS(d);
  let sky = SKY_STOPS[0].slice(1);
  for (let i = 1; i < SKY_STOPS.length; i++) {
    const t = sm(SKY_STOPS[i - 1][0], SKY_STOPS[i][0], dk);
    sky = sky.map((v, c) => v + (SKY_STOPS[i][c + 1] - v) * t);
  }
  sky = sky.map((v) => v * AMBIENT.value);
  const ht = HAZE_TINT.value;
  const hazeC = [sun[0] * ht.x + sky[0] * 0.55, sun[1] * ht.y + sky[1] * 0.55, sun[2] * ht.z + sky[2] * 0.55];
  const e = exposureAt(z);
  return {
    dusk: dk,
    elevation: Math.atan2(R - y, Math.max(1e-3, z - SUN_Z2)) * 180 / Math.PI,
    // degrees above the horizon
    distance: d,
    sun,
    sky,
    haze: hazeC,
    exposure: e,
    css: { sun: css(sun, e), sky: css(sky, e * 2), haze: css(hazeC, e) }
  };
}
function exposureAt(z, lookZ = 0, snow = 0) {
  const cz = (v) => Math.max(-HALF_L, Math.min(HALF_L, v));
  const here = keyAt(cz(z)), there = keyAt(cz(z + lookZ * EXPOSURE.gazeReach));
  const sn = Math.max(0, Math.min(1, snow)), gaze = EXPOSURE.gaze + (EXPOSURE.gazeSnow - EXPOSURE.gaze) * sn;
  const key2 = Math.exp(Math.log(here) * (1 - gaze) + Math.log(there) * gaze);
  const ratio = keyAt(EXPOSURE.refZ) / key2;
  const e = EXPOSURE.base * Math.pow(ratio, ratio < 1 ? EXPOSURE.adaptBright : EXPOSURE.adaptDark);
  return Math.min(EXPOSURE.max, Math.max(EXPOSURE.min, e) * (1 + (EXPOSURE.snow - 1) * sn));
}
var SUN_Z2, SUN_RADIUS2, STAR_Z, STAR_RADIUS, SUN_POS, SIGT, SUN_POWER, SUN_SIGT, SUN_REACH, SUN_LATE_FROM, SUN_LATE, HAZE_DENSITY, HAZE_CLEAR, HAZE_TINT, MIE_TINT, MIE_G, AMBIENT, exposure, whiteBalance, SKY_STOPS, SNOW_BOUNCE, SAND_BOUNCE, DUSK_Z0, DUSK_Z1, SNOW_EDGE, sunDir, sunDist, sunAtDistance, sunLight, dusk, duskZ, snowAt, stop, skyRamp, SNOW_SKY, skyAt, skyColour, blank, terrainShadowMap, bakeUV, terrainLightSample, terrainShadow, groundOf, groundHeight, sunVisibility, terrainAO, specularOcclusion, blankDepth, dynamicShadowMap, dynamicShadowMatrix, dynamicShadowParams, dynamicShadow, groundLight, bounceUp, bounceWeight, groundBounce, skyAmbient, bendOriginCS, sunFromBent, mieLobe, airSeason, airDirect, airDirectFromSun, airGlow, airPath, airNear, airPathInverse, airTransmittance, hazeSplit, hazeBent, hazeTransmit, hazeInscatter, haze, sm, lum, css, duskAt, EXPOSURE, keyAt;
var init_light = __esm({
  "src/render/sky/light.js"() {
    init_space();
    init_bend();
    init_bake();
    SUN_Z2 = -HALF_L + 6;
    SUN_RADIUS2 = 16;
    STAR_Z = -HALF_L - 60;
    STAR_RADIUS = 13;
    SUN_POS = Object.freeze([0, R, SUN_Z2]);
    SIGT = uniform(new Vector3(55e-5, 115e-5, 21e-4));
    SUN_POWER = uniform(new Vector3(2.78, 3.06, 3.34));
    SUN_SIGT = uniform(new Vector3(91e-5, 123e-5, 161e-5));
    SUN_REACH = uniform(6e3);
    SUN_LATE_FROM = 540;
    SUN_LATE = uniform(new Vector3(1e-3, 3e-3, 42e-4));
    HAZE_DENSITY = uniform(1);
    HAZE_CLEAR = uniform(150);
    HAZE_TINT = uniform(new Vector3(0.154, 0.185, 0.237));
    MIE_TINT = uniform(new Vector3(0.34, 0.25, 0.15));
    MIE_G = uniform(0.78);
    AMBIENT = uniform(1);
    exposure = uniform(1);
    whiteBalance = uniform(new Vector3(1, 1, 1));
    SKY_STOPS = [
      [0, 0.34, 0.43, 0.58],
      [0.55, 0.27, 0.35, 0.47],
      [0.86, 0.176, 0.235, 0.33],
      [1, 0.15, 0.21, 0.296]
    ];
    SNOW_BOUNCE = [0.82, 0.9, 1];
    SAND_BOUNCE = [1, 0.72, 0.42];
    DUSK_Z0 = -HALF_L * 0.8;
    DUSK_Z1 = HALF_L * 0.95;
    SNOW_EDGE = Math.sin(2 * Math.PI * 46 / P);
    sunDir = Fn(([p]) => normalize2(vec3(0, float(R).sub(p.y), float(SUN_Z2).sub(p.z))));
    sunDist = Fn(([p]) => length(vec2(float(R).sub(p.y), float(SUN_Z2).sub(p.z))));
    sunAtDistance = Fn(([d]) => SUN_POWER.mul(exp(SUN_SIGT.mul(d).add(SUN_LATE.mul(d.sub(SUN_LATE_FROM).max(0))).negate())).div(d.div(SUN_REACH).add(1)));
    sunLight = Fn(([p]) => sunAtDistance(sunDist(p)));
    dusk = Fn(([p]) => smoothstep2(float(DUSK_Z0), float(DUSK_Z1), p.z));
    duskZ = Fn(([z]) => smoothstep2(float(DUSK_Z0), float(DUSK_Z1), z));
    snowAt = Fn(([x]) => smoothstep2(float(-SNOW_EDGE), float(SNOW_EDGE), cos(x.mul(2 * Math.PI / P))));
    stop = (i) => vec3(SKY_STOPS[i][1], SKY_STOPS[i][2], SKY_STOPS[i][3]);
    skyRamp = (d) => {
      let c = stop(0);
      for (let i = 1; i < SKY_STOPS.length; i++) c = mix(c, stop(i), smoothstep2(float(SKY_STOPS[i - 1][0]), float(SKY_STOPS[i][0]), d));
      return c;
    };
    SNOW_SKY = [0.81, 0.9, 1];
    skyAt = (p) => skyRamp(dusk(p)).mul(mix(vec3(1), vec3(...SNOW_SKY), snowAt(p.x)));
    skyColour = Fn(([p]) => skyAt(p).mul(AMBIENT));
    blank = new DataTexture(new Uint8Array([255, 255, 0, 0]), 1, 1);
    blank.needsUpdate = true;
    terrainShadowMap = texture(blank);
    bakeUV = (p) => vec2(p.x.div(P).add(0.5), p.z.div(L).add(0.5));
    terrainLightSample = Fn(([p]) => terrainShadowMap.sample(bakeUV(p)));
    terrainShadow = Fn(([p]) => terrainShadowMap.sample(bakeUV(p)).r);
    groundOf = (s) => s.a.mul(HEIGHT_RANGE).add(HEIGHT_MIN);
    groundHeight = Fn(([p]) => groundOf(terrainShadowMap.sample(bakeUV(p))));
    sunVisibility = Fn(([p]) => {
      const s = terrainShadowMap.sample(bakeUV(p));
      const top = groundOf(s).add(s.b.mul(SHADOW_TOP_RANGE));
      const pen = float(0.9).add(float(SUN_RADIUS2 * 45).div(sunDist(p)));
      const air = smoothstep2(top.sub(pen), top.add(pen), p.y);
      return max(s.r, air);
    });
    terrainAO = Fn(([p]) => {
      const s = terrainShadowMap.sample(bakeUV(p));
      return mix(s.g, float(1), clamp2(p.y.sub(groundOf(s)).div(9), 0, 1));
    });
    specularOcclusion = Fn(([ao, NdotV, roughness2]) => clamp2(pow(NdotV.abs().add(ao), exp2(roughness2.mul(-16).sub(1))).sub(1).add(ao), 0, 1));
    blankDepth = new DepthTexture(1, 1);
    blankDepth.compareFunction = LessEqualCompare;
    dynamicShadowMap = texture(blankDepth);
    dynamicShadowMatrix = uniform(new Matrix4());
    dynamicShadowParams = uniform(new Vector4(1 / 2048, 1.5 / 2048, 15e-4, 0));
    dynamicShadow = Fn(([p]) => {
      const c = dynamicShadowMatrix.mul(vec4(p, 1)).xyz;
      const e = min(min(c.x, c.x.oneMinus()), min(c.y, c.y.oneMinus()));
      // Feather the full perimeter. Static scenery keeps its own cast shadow.
      const inside = smoothstep2(0.015, 0.23, e)
        .mul(smoothstep2(0.015, 0.15, c.z))
        .mul(smoothstep2(0.85, 0.985, c.z).oneMinus()).mul(dynamicShadowParams.w);
      const lit = float(1).toVar();
      If(inside.greaterThan(0), () => {
        const uv2 = vec2(c.x, c.y.oneMinus());
        const z = c.z.sub(dynamicShadowParams.z);
        const phi = float(0.7);
        const r = dynamicShadowParams.y;
        const tap = (i) => dynamicShadowMap.sample(uv2.add(vogelDiskSample(i, 8, phi).mul(r))).compare(z);
        const sum = tap(0).add(tap(1)).add(tap(2)).add(tap(3)).add(tap(4)).add(tap(5)).add(tap(6)).add(tap(7)).mul(0.125);
        lit.assign(mix(float(1), sum, inside));
      });
      return lit;
    });
    groundLight = (p) => {
      const d0 = length(vec2(float(R), float(SUN_Z2).sub(p.z)));
      return sunAtDistance(d0).mul(float(R).div(d0).max(0.3));
    };
    bounceUp = (p, s, sky) => {
      const snowHere = snowAt(p.x);
      const top = groundOf(s).add(s.b.mul(SHADOW_TOP_RANGE));
      const sunHere = max(s.r, smoothstep2(top.sub(2), top.add(2), p.y));
      const k = mix(float(0.2), mix(float(0.6), float(1), snowHere), sunHere);
      return mix(vec3(...SAND_BOUNCE), vec3(...SNOW_BOUNCE), snowHere).mul(groundLight(p).mul(k).add(sky.mul(0.35)));
    };
    bounceWeight = (n, ao) => n.y.mul(-0.5).add(0.5).mul(ao.mul(0.5).add(0.5));
    groundBounce = Fn(([p, n]) => {
      const s = terrainShadowMap.sample(bakeUV(p));
      const ao = mix(s.g, float(1), clamp2(p.y.sub(groundOf(s)).div(9), 0, 1));
      return bounceUp(p, s, skyAt(p)).mul(bounceWeight(n, ao)).mul(AMBIENT);
    });
    skyAmbient = Fn(([p, n]) => {
      const s = terrainShadowMap.sample(bakeUV(p));
      const ao = mix(s.g, float(1), clamp2(p.y.sub(groundOf(s)).div(9), 0, 1));
      const up = n.y.mul(0.5).add(0.5);
      const sky = skyAt(p);
      const ceiling = mix(vec3(...SNOW_BOUNCE), vec3(...SAND_BOUNCE), snowAt(p.x)).mul(groundLight(p)).mul(vec3(0.8, 0.62, 0.42)).mul(mix(float(0.14), float(0.04), snowAt(p.x)));
      const floor2 = bounceUp(p, s, sky);
      const fromAbove = sky.add(ceiling).mul(up.mul(0.5).add(0.5));
      const late = dusk(p).mul(dusk(p));
      const direct = sunLight(p);
      const lum2 = dot(direct, vec3(0.3, 0.55, 0.15));
      const drumLight = mix(direct, vec3(0.62, 0.76, 1.3).mul(lum2), late.mul(0.8));
      const sunward = drumLight.mul(n.z.negate().max(0).mul(late.mul(0.13).add(0.035)).add(late.mul(late).mul(0.03).add(6e-3)));
      return fromAbove.mul(ao).add(floor2.mul(bounceWeight(n, ao))).add(sunward.mul(ao.mul(0.5).add(0.5))).mul(AMBIENT);
    });
    bendOriginCS = uniform(new Vector2(1, 0)).onRenderUpdate((_, self2) => {
      self2.value.set(Math.cos(bendOriginX.value / R), Math.sin(bendOriginX.value / R));
    });
    sunFromBent = Fn(([q]) => {
      const v = vec3(bendOriginX.sub(q.x), float(R).sub(q.y), float(SUN_Z2).sub(q.z));
      const d = length(v);
      return vec4(v.div(d.max(1e-3)), d);
    });
    mieLobe = (mu) => {
      const g = MIE_G;
      return pow(g.oneMinus().mul(g.oneMinus()).div(g.mul(g).add(1).sub(g.mul(mu).mul(2))), 1.5);
    };
    airSeason = (s) => {
      const dx = s.x.sub(bendOriginX), dy = float(R).sub(s.y);
      const snow = smoothstep2(float(-SNOW_EDGE), float(SNOW_EDGE), dy.mul(bendOriginCS.x).sub(dx.mul(bendOriginCS.y)).div(length(vec2(dx, dy)).max(1)));
      return mix(vec3(1.2, 1, 0.8), vec3(0.92, 1, 1.1), snow);
    };
    const scatterSun = (s, mu, incident, lobe) => {
      const wide = mu.add(1).mul(0.5);
      return incident.mul(HAZE_TINT.mul(airSeason(s)).mul(wide.mul(wide).mul(0.5).add(0.5)).add(MIE_TINT.mul(lobe)));
    };
    airDirect = Fn(([s, dir]) => {
      const sun = sunFromBent(s);
      const mu = dot(dir, sun.xyz);
      return scatterSun(s, mu, sunAtDistance(sun.w), mieLobe(mu));
    });
    airDirectFromSun = Fn(([s, mu, incident, lobe]) => scatterSun(s, mu, incident, lobe));
    airGlow = Fn(([s, dir]) => airDirect(s, dir).add(skyRamp(duskZ(s.z)).mul(airSeason(s)).mul(0.55).mul(AMBIENT)));
    airPath = (d) => {
      const c = HAZE_CLEAR.max(0.01);
      return d.sub(c.mul(exp(d.div(c).negate()).oneMinus()));
    };
    airNear = (t) => exp(t.div(HAZE_CLEAR.max(0.01)).negate()).oneMinus();
    airPathInverse = (e) => {
      const c = HAZE_CLEAR.max(0.01);
      return e.add(c.mul(exp(sqrt(e.mul(2).div(c)).negate()).oneMinus()));
    };
    airTransmittance = Fn(([q, amount]) => exp(SIGT.mul(HAZE_DENSITY).mul(amount).mul(airPath(length(q.sub(cameraPosition)))).negate()));
    hazeSplit = (q, amount) => {
      const ray = q.sub(cameraPosition);
      const D = length(ray).max(1e-3);
      const dir = ray.div(D);
      const sig = SIGT.mul(HAZE_DENSITY).mul(amount);
      const E = airPath(D);
      const tr = exp(sig.mul(E).negate());
      const sm2 = dot(sig, vec3(1 / 3)).max(1e-6);
      const tm = exp(sm2.mul(E).negate()).oneMinus();
      const t1 = min(D, airPathInverse(log2(tm.mul(0.25).oneMinus()).negate().div(sm2))), t2 = min(D, airPathInverse(log2(tm.mul(0.75).oneMinus()).negate().div(sm2)));
      const glow = airGlow(cameraPosition.add(dir.mul(t1)), dir).add(airGlow(cameraPosition.add(dir.mul(t2)), dir)).mul(0.5);
      return { tr, add: glow.mul(tr.oneMinus()) };
    };
    hazeBent = Fn(([colour, q, amount]) => {
      const h = hazeSplit(q, amount);
      return colour.mul(h.tr).add(h.add);
    });
    hazeTransmit = Fn(([q, amount]) => hazeSplit(q, amount).tr);
    hazeInscatter = Fn(([q, amount]) => hazeSplit(q, amount).add);
    haze = Fn(([colour, p]) => hazeBent(colour, bendPoint(p), float(1)));
    sm = (a, b, v) => {
      const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
      return t * t * (3 - 2 * t);
    };
    lum = (c) => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    css = (c, k = 1) => `rgb(${c.map((v) => Math.round(255 * Math.min(1, Math.pow(Math.max(0, v * k / (1 + v * k)), 1 / 2.2)))).join(" ")})`;
    duskAt = (z) => sm(DUSK_Z0, DUSK_Z1, z);
    EXPOSURE = { base: 0.86, adaptBright: 0.9, adaptDark: 0.15, gaze: 0.8, gazeSnow: 0.35, gazeReach: 240, refZ: 170, min: 0.25, max: 3, snow: 1.5, snowBalance: [0.92, 1, 0.975] };
    keyAt = (z) => {
      const d = Math.hypot(R, SUN_Z2 - z), dk = duskAt(z);
      let sky = SKY_STOPS[0].slice(1);
      for (let i = 1; i < SKY_STOPS.length; i++) {
        const t = sm(SKY_STOPS[i - 1][0], SKY_STOPS[i][0], dk);
        sky = sky.map((v, c) => v + (SKY_STOPS[i][c + 1] - v) * t);
      }
      return lum(sunAtDistanceJS(d)) * Math.max(R / d, 0.35) * 0.8 + lum(sky) * AMBIENT.value;
    };
  }
});

// src/render/sky/shadow.js
function createShadowRig(stage, opts = {}) {
  const { renderer, scene } = stage;
  const state = { size: opts.size ?? 2048, extent: opts.extent ?? 26, range: opts.range ?? 130, softness: 1, enabled: true, casters: 0 };
  const depthTexture = new DepthTexture(state.size, state.size);
  depthTexture.compareFunction = LessEqualCompare;
  depthTexture.magFilter = LinearFilter;
  depthTexture.minFilter = LinearFilter;
  const target = new RenderTarget(state.size, state.size, { depthBuffer: true, depthTexture, samples: 0 });
  target.texture.name = "frostburn.dynamicShadow";
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.5, 100);
  camera.coordinateSystem = WebGPUCoordinateSystem;
  camera.up.set(1, 0, 0);
  const solid = vec4(0, 0, 0, 1);
  const material = new NodeMaterial();
  material.colorNode = solid;
  material.blending = NoBlending;
  material.fog = false;
  material.name = "frostburn.shadowDepth";
  const cutouts = /* @__PURE__ */ new WeakMap();
  const cutoutFor = (mask) => {
    let node = cutouts.get(mask);
    if (!node) {
      node = Fn(() => {
        mask.not().discard();
        return solid;
      })();
      cutouts.set(mask, node);
    }
    return node;
  };
  const renderCaster = (object, sc, cam, geometry, mat, group, lightsNode, clippingContext, passId) => {
    if (object.castShadow !== true) return;
    state.casters++;
    const mask = mat.maskShadowNode || mat.maskNode;
    if (mask && mask.isNode) material.colorNode = cutoutFor(mask);
    renderer.renderObject(object, sc, cam, geometry, mat, group, lightsNode, clippingContext, passId);
    material.colorNode = solid;
  };
  let rendererState;
  const rig = {
    state,
    camera,
    target,
    depthTexture,
    /** Where the box is centred (flat space). The sky sets it to the rider each frame. */
    focus: new Vector3(0, 0, 170),
    resize(size) {
      state.size = size;
      target.setSize(size, size);
    },
    /** Renders the depth map around `focus`. Call once per frame before the main draw. */
    render() {
      if (!state.enabled) {
        dynamicShadowParams.value.w = 0;
        return;
      }
      const e = state.extent, range2 = state.range;
      _dir.set(0, R - rig.focus.y, SUN_Z2 - rig.focus.z);
      const dist = _dir.length();
      _dir.multiplyScalar(1 / dist);
      const texel = 2 * e / state.size;
      const ax = rig.focus.x, sAxis = -rig.focus.y * _dir.z + rig.focus.z * _dir.y;
      const along2 = rig.focus.y * _dir.y + rig.focus.z * _dir.z;
      const sx = Math.round(ax / texel) * texel, ss2 = Math.round(sAxis / texel) * texel;
      _focus.set(sx, along2 * _dir.y - ss2 * _dir.z, along2 * _dir.z + ss2 * _dir.y);
      camera.left = -e;
      camera.right = e;
      camera.top = e;
      camera.bottom = -e;
      camera.near = 0.5;
      camera.far = range2;
      camera.position.copy(_focus).addScaledVector(_dir, range2 * 0.55);
      camera.lookAt(_focus);
      camera.updateMatrixWorld(true);
      camera.updateProjectionMatrix();
      rendererState = RendererUtils.resetRendererAndSceneState(renderer, scene, rendererState);
      const fn = renderer.getRenderObjectFunction();
      const auto = scene.matrixWorldAutoUpdate;
      scene.overrideMaterial = material;
      renderer.setRenderObjectFunction(renderCaster);
      renderer.setClearColor(0, 0);
      renderer.setRenderTarget(target);
      state.casters = 0;
      renderer.render(scene, camera);
      scene.matrixWorldAutoUpdate = auto;
      renderer.setRenderObjectFunction(fn);
      RendererUtils.restoreRendererAndSceneState(renderer, scene, rendererState);
      _proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
      dynamicShadowMatrix.value.multiplyMatrices(_bias, _proj);
      const blur = Math.max(2.1 * texel, 16 / dist * 1.7 * state.softness);
      dynamicShadowParams.value.set(1 / state.size, blur / (2 * e), 0.06 / (range2 - 0.5), 1);
    },
    dispose() {
      target.dispose();
      material.dispose();
      dynamicShadowParams.value.w = 0;
    }
  };
  dynamicShadowMap.value = depthTexture;
  return rig;
}
var _dir, _focus, _proj, _bias;
var init_shadow = __esm({
  "src/render/sky/shadow.js"() {
    init_space();
    init_light();
    _dir = new Vector3();
    _focus = new Vector3();
    _proj = new Matrix4();
    _bias = new Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1);
  }
});

// src/render/sky/noise.js
var hash12, hash22, vnoise, fbm3, fbm2, rot2, ramp;
var init_noise = __esm({
  "src/render/sky/noise.js"() {
    hash12 = Fn(([p]) => {
      const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031)).toVar();
      p3.addAssign(dot(p3, p3.yzx.add(33.33)));
      return fract(p3.x.add(p3.y).mul(p3.z));
    });
    hash22 = Fn(([p]) => {
      const p3 = fract(vec3(p.x, p.y, p.x).mul(vec3(0.1031, 0.103, 0.0973))).toVar();
      p3.addAssign(dot(p3, p3.yzx.add(33.33)));
      return fract(p3.xx.add(p3.yz).mul(p3.zy));
    });
    vnoise = Fn(([p]) => {
      const i = floor(p), f = fract(p);
      const u = f.mul(f).mul(f.mul(-2).add(3));
      const a = hash12(i), b = hash12(i.add(vec2(1, 0))), c = hash12(i.add(vec2(0, 1))), d = hash12(i.add(vec2(1, 1)));
      return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
    });
    fbm3 = Fn(([p]) => {
      const a = vnoise(p), b = vnoise(p.mul(2.03).add(vec2(17.1, 5.3))), c = vnoise(p.mul(4.11).add(vec2(3.7, 29.9)));
      return a.mul(0.57).add(b.mul(0.29)).add(c.mul(0.14));
    });
    fbm2 = Fn(([p]) => vnoise(p).mul(0.66).add(vnoise(p.mul(2.07).add(vec2(11.3, 7.9))).mul(0.34)));
    rot2 = (v, cs) => vec2(v.x.mul(cs.x).sub(v.y.mul(cs.y)), v.x.mul(cs.y).add(v.y.mul(cs.x)));
    ramp = (a, b, x) => a < b ? smoothstep2(float(a), float(b), x) : smoothstep2(float(b), float(a), x).oneMinus();
  }
});

// src/render/sky/uniforms.js
var skyTime, sunSeen, wake;
var init_uniforms = __esm({
  "src/render/sky/uniforms.js"() {
    skyTime = uniform(0);
    sunSeen = uniform(1);
    wake = uniform(0);
  }
});

// src/render/sky/walls.js
function axisMaterial(z, opts = {}) {
  const m = new MeshBasicNodeMaterial({ side: DoubleSide, fog: false, ...opts });
  const q = onAxis(z);
  m.vertexNode = clip(q);
  m.userData.q = varying(q);
  return m;
}
function alpineWindow(name, landscape) {
  const S = SPEC[name];
  const m = axisMaterial(S.z);
  const q = m.userData.q;
  m.colorNode = Fn(() => {
    const axis = vec2(bendOriginX, R);
    const l = q.xy.sub(axis);
    const u = rot2(l, bendOriginCS);
    const r = length(l);
    const ang = atan(u.y, u.x);
    const aa = max(length(dFdx(u)), length(dFdy(u))).mul(0.75).add(0.02);
    const fr = frameOf(S, r, ang), dFrame = fr.d, spokeArc = fr.spokeArc;
    const frame2 = smoothstep2(aa.negate(), aa, dFrame).oneMinus();
    const dir = normalize2(q.sub(cameraPosition));
    const out = dir.z.mul(S.sign);
    // Foreground mist has a shallower projection than the ridges behind it.
    const sight = dir.xy.div(out.max(0.27));
    const vista = l.add(sight.mul(61));
    const morning = name === "dawn";
    const plateUV = vec2(vista.x.mul(morning ? 0.00282 : -0.00282).add(morning ? 0.53 : 0.47),
      vista.y.mul(0.00317).add(0.53));
    const landscapeColor = texture(landscape).sample(plateUV.clamp(0.01, 0.99)).rgb;
    const mistPos = l.add(sight.mul(24));
    const drift = vec2(skyTime.mul(0.013), skyTime.mul(0.002));
    const vapour = fbm2(mistPos.mul(vec2(0.022, 0.078)).sub(drift));
    const mist = ramp(0.45, 0.81, vapour).mul(ramp(8, -78, mistPos.y)).mul(0.38);
    const tinted = landscapeColor.mul(morning ? vec3(1.08, 0.98, 0.86) : vec3(0.83, 0.95, 1.16));
    const scenery = mix(tinted, morning ? vec3(0.88, 0.68, 0.55) : vec3(0.61, 0.74, 0.93), mist)
      .mul(0.69).div(exposure.clamp(0.42, 2.2));
    const grazing = pow(out.oneMinus().clamp(0, 1), 2.5);
    const sheen2 = skyRamp(float(S.sign > 0 ? 1 : 0.6)).mul(grazing.mul(1.1).add(0.05)).mul(AMBIENT);
    const edgeDark = ramp(0, 3.5, dFrame).mul(0.3).add(0.7);
    const pane = scenery.mul(edgeDark).add(sheen2.mul(0.30));
    const bevel = ramp(-1.1, 0, dFrame).mul(0.55).add(0.6);
    const plate = vnoise(u.mul(0.42)).mul(0.25).add(0.85);
    const metal = vec3(0.115, 0.108, 0.105).mul(plate);
    let lit = vec3(0);
    if (S.sign > 0) {
      const sun = sunFromBent(q);
      lit = sunAtDistance(sun.w).mul(sun.z.negate().max(0));
    }
    let frameCol = metal.mul(lit.mul(bevel).mul(0.9).add(skyRamp(float(S.sign > 0 ? 1 : 0.35)).mul(S.sign > 0 ? 1.6 : 2.6).mul(bevel.mul(S.sign > 0 ? 0 : 0.6).add(1)).mul(AMBIENT)));
    const lamp = vec3(...S.lamp).mul(wake.mul(1.5).add(1));
    const spokeIn = Math.max(S.hub, S.spokeFrom) + 2;
    const dash = ramp(0.2, 0.08, spokeArc).mul(step(fract(r.div(7.5)), 0.42)).mul(step(spokeIn, r)).mul(step(r, RIM - 2));
    const bead = (rr2, count) => ramp(0.34, 0.16, length(vec2(r.sub(rr2), abs(fract(ang.mul(count / TAU4)).sub(0.5)).mul(TAU4 / count).mul(rr2))));
    let beads = bead(RIM + 1.6, 192);
    let nearRing = float(1e3);
    for (const [rr2] of S.rings) {
      beads = beads.add(bead(rr2, Math.round(rr2 * 72 / 46 / 12) * 12));
      nearRing = min(nearRing, abs(r.sub(rr2)));
    }
    if (S.hub > 0) beads = beads.add(ramp(0.5, 0.2, abs(r.sub(S.hub - 1.4))).mul(0.8));
    frameCol = frameCol.add(lamp.mul(dash.add(beads)));
    frameCol = frameCol.add(vec3(0.5, 0.2, 0.05).mul(metal).mul(8).mul(ramp(1.4, 0, spokeArc).mul(step(spokeIn - 2, r)).mul(0.4).add(ramp(2.5, 0, nearRing).mul(0.5))));
    const col2 = mix(pane, frameCol, frame2);
    return hazeBent(col2, q, mix(float(S.haze), float(1), frame2));
  })();
  const mesh = new Mesh(new CircleGeometry(WALL_RADIUS, 160), m);
  mesh.name = `sky.${name}Window`;
  return mesh;
}
function createWalls(landscape) {
  const group = new Group();
  group.name = "sky.walls";
  const dawn = alpineWindow("dawn", landscape), win = alpineWindow("dusk", landscape);
  for (const o of [dawn, win]) {
    o.frustumCulled = false;
    o.matrixAutoUpdate = false;
    group.add(o);
  }
  return {
    group,
    dispose() {
      for (const pane of [dawn, win]) {
        pane.geometry.dispose();
        pane.material.dispose();
      }
    }
  };
}
var TAU4, WALL_RADIUS, onAxis, clip, RIM, SPEC, frameOf, dawnFrameCover;
var init_walls = __esm({
  "src/render/sky/walls.js"() {
    init_space();
    init_bend();
    init_light();
    init_noise();
    init_uniforms();
    TAU4 = Math.PI * 2;
    WALL_RADIUS = R + 10;
    onAxis = (z) => vec3(bendOriginX.add(positionLocal.x), float(R).add(positionLocal.y), float(z).add(positionLocal.z));
    clip = (q) => cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(q, 1));
    RIM = 127;
    SPEC = {
      dusk: { z: HALF_L, sign: 1, hub: 9, spokeFrom: 0, rings: [[46, 0.9], [88, 1.1]], spokes: 12, phase: 0, lamp: [2.6, 1.15, 0.36], haze: 0.12 },
      dawn: { z: -HALF_L, sign: -1, hub: 0, spokeFrom: 62, rings: [[62, 1.6], [97, 1.1]], spokes: 12, phase: 0.5, lamp: [2.9, 1.7, 0.75], haze: 0.09 }
    };
    frameOf = (S, r, ang) => {
      const sector = TAU4 / S.spokes;
      const spokeArc = abs(fract(ang.div(sector).add(0.5 + S.phase)).sub(0.5)).mul(sector).mul(r);
      let dSpoke = spokeArc.sub(r.mul(55e-4).add(0.75));
      if (S.spokeFrom > 0) dSpoke = max(dSpoke, float(S.spokeFrom).sub(r));
      let dRing = abs(r.sub(S.rings[0][0])).sub(S.rings[0][1]);
      for (let k = 1; k < S.rings.length; k++) dRing = min(dRing, abs(r.sub(S.rings[k][0])).sub(S.rings[k][1]));
      let d = min(min(dSpoke, dRing), float(RIM).sub(r));
      if (S.hub > 0) d = min(d, r.sub(S.hub));
      return { d, spokeArc };
    };
    dawnFrameCover = (l) => {
      const u = rot2(l, bendOriginCS);
      return smoothstep2(float(-0.5), float(0.5), frameOf(SPEC.dawn, length(l), atan(u.y, u.x)).d).oneMinus();
    };
  }
});

// src/render/sky/air.js
function sunline() {
  const len2 = LINE_Z1 - LINE_Z0, mid = (LINE_Z0 + LINE_Z1) / 2;
  const group = new Group();
  group.name = "sky.sunline";
  const coreGeo = new CylinderGeometry(0.34, 0.34, len2, 7, 96, true);
  coreGeo.rotateX(Math.PI / 2);
  coreGeo.translate(0, 0, mid);
  const core = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false, blending: AdditiveBlending });
  const cq = vec3(bendOriginX.add(positionLocal.x), float(R).add(positionLocal.y), positionLocal.z);
  core.vertexNode = clip2(cq);
  const cqv = varying(cq);
  core.colorNode = Fn(() => {
    const tint = mix(vec3(1, 0.86, 0.6), vec3(1, 0.6, 0.3), duskZ(cqv.z));
    return vec4(tint.mul(lineEnergy(cqv.z)).mul(5.2).mul(airTransmittance(cqv, float(0.6))).mul(nearFade(cqv)), 1);
  })();
  const coreMesh = new Mesh(coreGeo, core);
  const haloGeo = new PlaneGeometry(1, len2, 1, 96);
  haloGeo.rotateX(Math.PI / 2);
  haloGeo.translate(0, 0, mid);
  const halo = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide });
  const c = axisAt(positionLocal.z);
  const side = normalize2(cross(vec3(0, 0, 1), cameraPosition.sub(c)));
  const HALO_W = 9;
  const hq = c.add(side.mul(positionLocal.x.mul(HALO_W * 2)));
  halo.vertexNode = clip2(hq);
  const hqv = varying(hq), hs = varying(positionLocal.x.mul(2));
  halo.colorNode = Fn(() => {
    const s = abs(hs);
    const glow = exp(s.mul(-14)).mul(0.5).add(exp(s.mul(-4)).mul(0.035)).mul(ramp(1, 0.5, s));
    const tint = mix(vec3(1, 0.8, 0.5), vec3(1, 0.5, 0.26), duskZ(hqv.z));
    const sig = tint.mul(lineEnergy(hqv.z)).mul(glow).mul(airTransmittance(hqv, float(0.6))).mul(nearFade(hqv));
    return vec4(sig, 1);
  })();
  const haloMesh = new Mesh(haloGeo, halo);
  haloMesh.renderOrder = 5;
  for (const m of [coreMesh, haloMesh]) {
    m.frustumCulled = false;
    m.matrixAutoUpdate = false;
    group.add(m);
  }
  return group;
}
function glare() {
  const m = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false, depthTest: false, blending: AdditiveBlending });
  const centre = vec3(bendOriginX, float(R), float(STAR_Z));
  const dist = length(cameraPosition.sub(centre));
  const size = glareSize(dist);
  const view = cameraViewMatrix.mul(vec4(centre, 1));
  m.vertexNode = cameraProjectionMatrix.mul(vec4(view.xy.add(positionGeometry.xy.mul(size)), view.z, view.w));
  const vdist2 = varying(dist);
  m.colorNode = Fn(() => {
    return vec4(glareShape(uv$1().sub(0.5).mul(2), vdist2).mul(sunSeen), 1);
  })();
  const mesh = new Mesh(new PlaneGeometry(2, 2), m);
  mesh.name = "sky.glare";
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = 900;
  return mesh;
}
function wisps(count = 10, puffs = 7) {
  const tau = Math.PI * 2;
  const n = count * puffs;
  const a = new Float32Array(n * 4), b = new Float32Array(n * 4);
  let seed = 7;
  const rnd2 = () => {
    seed = seed * 16807 % 2147483647;
    return seed / 2147483647;
  };
  for (let w = 0; w < count; w++) {
    const theta = rnd2() * tau, rAxis = 34 + rnd2() * 46, z = -240 + w / (count - 1) * 500 + (rnd2() - 0.5) * 30;
    const drift = (4e-3 + rnd2() * 6e-3) * (rnd2() < 0.5 ? -1 : 1), span = 34 + rnd2() * 34, big = 7 + rnd2() * 5;
    for (let k = 0; k < puffs; k++) {
      const i = (w * puffs + k) * 4, t = k / (puffs - 1) - 0.5;
      const along2 = t * span + (rnd2() - 0.5) * 5;
      a[i] = theta + along2 / rAxis;
      a[i + 1] = rAxis + (rnd2() - 0.5) * 3 - Math.abs(t) * 3;
      a[i + 2] = z + (rnd2() - 0.5) * 7 + t * 12;
      a[i + 3] = big * (1.2 - Math.abs(t) * 1.3) * (0.75 + rnd2() * 0.5);
      b[i] = rnd2();
      b[i + 1] = drift;
      b[i + 2] = rnd2();
      b[i + 3] = 0.22 + rnd2() * 0.2;
    }
  }
  const quad = new PlaneGeometry(2, 2);
  const geo = new InstancedBufferGeometry().copy(quad);
  quad.dispose();
  geo.instanceCount = n;
  geo.setAttribute("aWisp", new InstancedBufferAttribute(a, 4));
  geo.setAttribute("aSeed", new InstancedBufferAttribute(b, 4));
  const m = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false });
  const wisp = attribute("aWisp", "vec4"), sd = attribute("aSeed", "vec4");
  const phi = wisp.x.add(skyTime.mul(sd.y)).sub(bendOriginX.div(R));
  const centre = vec3(bendOriginX.add(wisp.y.mul(sin(phi))), float(R).sub(wisp.y.mul(cos(phi))), wisp.z.add(sin(skyTime.mul(0.04).add(sd.x.mul(tau))).mul(4)));
  const view = cameraViewMatrix.mul(vec4(centre, 1));
  const tangent = cameraViewMatrix.mul(vec4(cos(phi), sin(phi), 0, 0)).xy;
  const tl = length(tangent).max(1e-3);
  const tdir = tangent.div(tl), stretch = tl.mul(1.6).add(1);
  const corner = tdir.mul(positionGeometry.x.mul(stretch)).add(vec2(tdir.y.negate(), tdir.x).mul(positionGeometry.y));
  m.vertexNode = cameraProjectionMatrix.mul(vec4(view.xy.add(corner.mul(wisp.w)), view.z, view.w));
  const vc = varying(centre), vs = varying(sd);
  const toSun = sunFromBent(centre);
  const sunScreen = varying(cameraViewMatrix.mul(vec4(toSun.xyz, 0)).xy);
  const sunD = varying(toSun.w);
  const vt = varying(tdir);
  m.colorNode = Fn(() => {
    const p = uv$1().sub(0.5).mul(2);
    const r = length(p);
    const q = p.mul(vec2(2.6, 1));
    const n1 = fbm2(q.mul(1.1).add(vs.x.mul(41)).add(vec2(skyTime.mul(0.02), skyTime.mul(-6e-3))));
    const n2 = vnoise(q.mul(3.7).add(vs.z.mul(17)).sub(vec2(skyTime.mul(0.03), 0)));
    const body = r.oneMinus().mul(n1.mul(1.3).add(0.3)).add(n2.sub(0.5).mul(0.2));
    const dens = ramp(0.22, 0.7, body).mul(ramp(1, 0.8, r));
    const dir = normalize2(vc.sub(cameraPosition));
    const sun = sunFromBent(vc);
    const mu = dot(dir, sun.xyz);
    const g = MIE_G;
    const silver = pow(g.oneMinus().mul(g.oneMinus()).div(g.mul(g).add(1).sub(g.mul(mu).mul(2))), 1.5);
    const worldP = vt.mul(p.x).add(vec2(vt.y.negate(), vt.x).mul(p.y));
    const lit = dot(worldP, normalize2(sunScreen.add(vec2(1e-4, 0)))).mul(0.3).add(0.7).add(dens.oneMinus().mul(0.2));
    const L0 = sunAtDistance(sunD);
    const col2 = L0.mul(lit.mul(0.3).add(silver.mul(1.2).mul(dens.oneMinus().mul(0.8).add(0.2)))).add(skyRamp(duskZ(vc.z)).mul(1.1).mul(AMBIENT));
    const near = ramp(8, 46, length(vc.sub(cameraPosition)));
    return vec4(hazeBent(col2, vc, float(1)), dens.mul(vs.w).mul(near));
  })();
  const mesh = new Mesh(geo, m);
  mesh.name = "sky.wisps";
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = 4;
  return mesh;
}
function createAir() {
  const group = new Group();
  group.name = "sky.air";
  const line = sunline(), gl = glare(), ws = wisps();
  line.visible = false;
  group.add(line, ws, gl);
  return {
    group, sunline: line, glare: gl, wisps: ws,
    dispose() {
      group.traverse(object => {
        if (!object.isMesh) return;
        object.geometry.dispose();
        object.material.dispose();
      });
    }
  };
}
var clip2, axisAt, LINE_Z0, LINE_Z1, lineEnergy, nearFade, glareSize, glareShape;
var init_air = __esm({
  "src/render/sky/air.js"() {
    init_space();
    init_bend();
    init_light();
    init_noise();
    init_uniforms();
    clip2 = (q) => cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(q, 1));
    axisAt = (z) => vec3(bendOriginX, float(R), z);
    LINE_Z0 = SUN_Z2 + 5;
    LINE_Z1 = HALF_L - 0.6;
    lineEnergy = (z) => {
      const t = z.sub(LINE_Z0).div(LINE_Z1 - LINE_Z0);
      const fade = mix(float(1), float(0.3), t).mul(wake.mul(0.8).add(1));
      const run = fract(z.div(118).sub(skyTime.mul(0.085)));
      const pulse = pow(sin(run.mul(Math.PI)).max(0), 24).mul(1.6).add(pow(sin(fract(z.div(31).sub(skyTime.mul(0.21))).mul(Math.PI)).max(0), 10).mul(0.2));
      return fade.mul(pulse.add(1));
    };
    nearFade = (q) => ramp(14, 45, length(q.sub(cameraPosition)));
    glareSize = (dist) => dist.mul(0.2).add(30);
    glareShape = (p, dist) => {
      const r = length(p);
      const a = atan(p.y, p.x);
      const core = exp(r.mul(-17)).mul(0.8);
      const halo = exp(r.mul(-5)).mul(0.1).add(exp(r.mul(r).mul(-4)).mul(0.012));
      const breathe = sin(skyTime.mul(0.7)).mul(0.12).add(0.88);
      const spikes = pow(abs(cos(a.mul(3).add(0.4))), 64).mul(exp(r.mul(-3.2))).mul(0.2).mul(breathe).add(pow(abs(cos(a.add(0.4))), 420).mul(exp(r.mul(-1.9))).mul(0.14));
      const ring = exp(pow(r.sub(0.36).div(0.035), 2).negate()).mul(0.022);
      const ringTint = mix(vec3(1, 0.55, 0.3), vec3(0.6, 0.8, 1), ramp(0.33, 0.4, r));
      const c = sunAtDistance(dist).mul(vec3(1, 0.93, 0.82));
      const far = ramp(90, 420, dist).mul(0.75).add(0.25);
      return c.mul(core.add(halo).add(spikes).add(ringTint.mul(ring))).mul(ramp(1, 0.75, r)).mul(far);
    };
  }
});

// src/render/sky/index.js
function ensureDrawHooks(stage) {
  if (stage.preDraw) return stage;
  let inner = stage.draw;
  const pre = [];
  const outer = () => {
    for (let i = 0; i < pre.length; i++) pre[i]();
    inner();
  };
  Object.defineProperty(stage, "preDraw", { value: pre, enumerable: true });
  Object.defineProperty(stage, "draw", { get: () => outer, set: (fn) => {
    inner = fn;
  }, enumerable: true, configurable: true });
  return stage;
}
function bentToFlat(x, y, z, out) {
  const ox = bendOriginX.value, dx = x - ox, dy = R - y;
  out[0] = ox + R * Math.atan2(dx, dy);
  out[1] = R - Math.hypot(dx, dy);
  out[2] = z;
  return out;
}
function initSky(stage, world = null, opts = {}) {
  const { scene } = stage;
  ensureDrawHooks(stage);
  scene.background = new Color(0);
  const walls = createWalls(opts.windowLandscape);
  const air = createAir();
  scene.add(walls.group, air.group);
  const state = { quality: -1, time: 0, exposureLock: null, heightFn: null, bakeMs: 0 };
  const shadow2 = createShadowRig(stage, { size: opts.shadowSize ?? 2048 });
  stage.preDraw.push(() => shadow2.render());
  const tmp3 = [0, 0, 0], cam = [0, 0, 0], foc = [0, 0, 0];
  let first = true;
  const sky = {
    walls,
    air,
    shadow: shadow2,
    state,
    lightAt,
    /** (Re)bakes hill shadows and sky visibility from a world or a height function. */
    bake(source, bakeOpts = opts.bake) {
      const tex = bakeTerrainShadow(source, bakeOpts);
      state.heightFn = typeof source === "function" ? source : source.height ? (x, z) => source.height(x, z) : null;
      state.bakeMs = tex.userData.ms;
      return tex;
    },
    /**
     * Low quality uses a smaller shadow map.
     * post.js reads sky.state.quality for the costly screen-space parts (light shafts).
     */
    setQuality(q) {
      q = Math.max(0, Math.min(2, q | 0));
      if (q === state.quality) return;
      state.quality = q;
      shadow2.resize(q === 0 ? 1024 : 2048);
      shadow2.state.extent = q === 0 ? 20 : 26;
      air.wisps.visible = q > 0;
      if (stage.post && stage.post.setQuality) stage.post.setQuality(q);
    },
    /** Show or hide the line of light along the axis (off by default). */
    setSunline(on) {
      air.sunline.visible = !!on;
    },
    /** Beacons lit, 0..1: powers the optional light along the axis. */
    setWake(v) {
      wake.value = Math.max(0, Math.min(1, v));
    },
    /** Forget the eased state (exposure, glare): the next update lands on its targets. Call after a camera cut. */
    snap() {
      first = true;
    },
    /** Pin the exposure (number) or hand it back to the place-based adaptation (null). */
    lockExposure(v) {
      state.exposureLock = v;
      if (v != null) exposure.value = v;
    },
    /**
     * Once per frame, before stage.render. Uses frame.time, frame.dt, frame.view and, when
     * present, frame.rider.position (the dynamic shadow follows it).
     */
    update(frame2) {
      const dt = frame2.dt ?? 1 / 60, t = frame2.time ?? (state.time += dt);
      state.time = t;
      skyTime.value = t;
      const view = frame2.view, m = view.matrixWorld;
      const ox = view.originX ?? m[12];
      bendOriginX.value = ox;
      bentToFlat(m[12], m[13], m[14], cam);
      const high = Math.max(0, Math.min(1, (cam[1] - 40) / 80));
      const snow = (world?.snow(cam[0], cam[2]) ?? snowWeight(cam[0])) * (1 - high) + 0.5 * high;
      const k = first ? 1 : 1 - Math.exp(-1.8 * dt);
      if (state.exposureLock == null) {
        const target = exposureAt(cam[2], -m[10], snow);
        exposure.value += (target - exposure.value) * k;
      }
      const wb = whiteBalance.value, sb = EXPOSURE.snowBalance;
      wb.x += (1 + (sb[0] - 1) * snow - wb.x) * k;
      wb.y += (1 + (sb[1] - 1) * snow - wb.y) * k;
      wb.z += (1 + (sb[2] - 1) * snow - wb.z) * k;
      const rider = frame2.rider;
      if (rider && rider.present) {
        foc[0] = rider.position[0];
        foc[1] = rider.position[1];
        foc[2] = rider.position[2];
      } else {
        foc[0] = cam[0] - m[8] * 14;
        foc[2] = cam[2] - m[10] * 14;
        foc[1] = state.heightFn ? state.heightFn(wrapX(foc[0]), Math.max(-HALF_L, Math.min(HALF_L, foc[2]))) : Math.max(0, cam[1] - 3);
      }
      shadow2.focus.set(foc[0], foc[1], foc[2]);
      let seen = 1;
      // The post pipeline measures glare occlusion from its own scene depth.
      if (air.glare.visible && state.heightFn) {
        seen = 0;
        const pts = [[0, 0, 0.36], [0.7, 0, 0.16], [-0.7, 0, 0.16], [0, 0.7, 0.16], [0, -0.7, 0.16]];
        for (const [sx, sy, w] of pts) {
          const tx = ox + sx * STAR_RADIUS, ty = R + sy * STAR_RADIUS, tz = STAR_Z;
          let clear = 1;
          const len2 = Math.hypot(tx - m[12], ty - m[13], tz - m[14]), reach2 = Math.min(1, 380 / len2);
          for (let i = 1; i <= 40; i++) {
            const f = reach2 * Math.pow(i / 40, 1.5);
            bentToFlat(m[12] + (tx - m[12]) * f, m[13] + (ty - m[13]) * f, m[14] + (tz - m[14]) * f, tmp3);
            const over = tmp3[1] - state.heightFn(wrapX(tmp3[0]), tmp3[2]);
            if (over < 1.5) clear = Math.min(clear, Math.max(0, (over + 1.5) / 3));
          }
          seen += clear * w;
        }
      }
      sunSeen.value = first ? seen : sunSeen.value + (seen - sunSeen.value) * (1 - Math.exp(-10 * dt));
      first = false;
    },
    dispose() {
      scene.remove(walls.group, air.group);
      walls.dispose();
      air.dispose();
      shadow2.dispose();
    }
  };
  if (world) sky.bake(world);
  air.glare.visible = false;
  sky.setQuality(opts.quality ?? 2);
  stage.sky = sky;
  return sky;
}
var init_sky = __esm({
  "src/render/sky/index.js"() {
    init_space();
    init_bend();
    init_light();
    init_shadow();
    init_walls();
    init_air();
    init_uniforms();
    init_light();
  }
});

// src/render/terrain/worldmaps.js
function calibrate(world) {
  const g = world.grid;
  if (!g || !g.height || !g.nx || !g.nz) return null;
  const { nx, nz } = g, dx = g.dx ?? P / nx, dz = g.dz ?? L / (nz - 1);
  if (Math.abs(nx * dx - P) > 1e-6) return null;
  const xs = [...new Set([g.x0, -HALF_P, -HALF_P + dx / 2].filter((v) => v !== void 0))];
  const zs = [...new Set([g.z0, -HALF_L, -HALF_L + dz / 2].filter((v) => v !== void 0))];
  let best = null;
  for (const rowMajor of [true, false]) for (const x0 of xs) for (const z0 of zs) {
    let err = 0;
    for (let k = 0; k < 32; k++) {
      const i = (k * 977 + 13) % nx, j = (k * 613 + 7) % nz;
      err = Math.max(err, Math.abs(g.height[rowMajor ? j * nx + i : i * nz + j] - world.height(x0 + i * dx, z0 + j * dz)));
    }
    if (!best || err < best.err) best = { err, rowMajor, x0, z0 };
  }
  if (best.err > 0.02) return null;
  let h = g.height;
  if (!best.rowMajor) {
    h = new Float32Array(nx * nz);
    for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) h[j * nx + i] = g.height[i * nz + j];
  }
  return { nx, nz, dx, dz, x0: best.x0, z0: best.z0, h };
}
function bilinear(G, x, z) {
  const { nx, nz, dx, dz, x0, z0, h } = G;
  const fx = (x - x0) / dx, fz = Math.max(0, Math.min(nz - 1, (z - z0) / dz));
  const i = Math.floor(fx), j = Math.min(nz - 2, Math.floor(fz)), u = fx - i, v = fz - j;
  const i0 = (i % nx + nx) % nx, i1 = (i0 + 1) % nx;
  const a = h[j * nx + i0], b = h[j * nx + i1], c = h[(j + 1) * nx + i0], e = h[(j + 1) * nx + i1];
  return a + (b - a) * u + (c - a) * v + (a - b - c + e) * u * v;
}
function catmull3(G, x, z) {
  const { nx, nz, dx, dz, x0, z0, h } = G;
  const fx = (x - x0) / dx, fz = Math.max(0, Math.min(nz - 1, (z - z0) / dz));
  const i = Math.floor(fx), j = Math.min(nz - 2, Math.floor(fz)), a = crW(fx - i), b = crW(fz - j);
  let s = 0;
  for (let k = 0; k < 4; k++) {
    const jj = Math.max(0, Math.min(nz - 1, j - 1 + k));
    let r = 0;
    for (let m = 0; m < 4; m++) r += a[m] * h[jj * nx + ((i - 1 + m) % nx + nx) % nx];
    s += b[k] * r;
  }
  return s;
}
function buildHeightMips(G) {
  const { nx, nz, dx, dz, h } = G;
  const m = 1 << MIPS - 1, nzp = Math.ceil(nz / m) * m, nxp = nx;
  if (nxp % m !== 0) throw new Error(`worldmaps: grid nx (${nx}) must be a multiple of ${m}`);
  let w = nxp, d = nzp;
  let cur = new Float32Array(w * d * 3);
  for (let j = 0; j < d; j++) {
    const jc = Math.min(nz - 1, j), jm = Math.max(0, jc - 1), jp = Math.min(nz - 1, jc + 1);
    for (let i = 0; i < w; i++) {
      const im = (i + w - 1) % w, ip = (i + 1) % w, o = (j * w + i) * 3;
      cur[o] = h[jc * nx + i];
      cur[o + 1] = (h[jc * nx + ip] - h[jc * nx + im]) / (2 * dx);
      cur[o + 2] = jp > jm ? (h[jp * nx + i] - h[jm * nx + i]) / ((jp - jm) * dz) : 0;
    }
  }
  const toHalf = DataUtils.toHalfFloat, levels = [];
  for (let l = 0; l < MIPS; l++) {
    const out = new Uint16Array(w * d * 4);
    for (let k = 0, n = w * d; k < n; k++) {
      const v = cur[k * 3], hi = Math.round(v * 4) / 4;
      out[k * 4] = toHalf(hi);
      out[k * 4 + 1] = toHalf(v - hi);
      out[k * 4 + 2] = toHalf(cur[k * 3 + 1]);
      out[k * 4 + 3] = toHalf(cur[k * 3 + 2]);
    }
    levels.push({ data: out, width: w, height: d });
    if (l === MIPS - 1) break;
    const w22 = w >> 1, d2 = d >> 1, nxt = new Float32Array(w22 * d2 * 3);
    for (let j = 0; j < d2; j++) for (let i = 0; i < w22; i++) for (let c = 0; c < 3; c++) {
      nxt[(j * w22 + i) * 3 + c] = 0.25 * (cur[(j * 2 * w + i * 2) * 3 + c] + cur[(j * 2 * w + i * 2 + 1) * 3 + c] + cur[((j * 2 + 1) * w + i * 2) * 3 + c] + cur[((j * 2 + 1) * w + i * 2 + 1) * 3 + c]);
    }
    cur = nxt;
    w = w22;
    d = d2;
  }
  return { levels, nzp };
}
function curvature(src, mw, md, cell) {
  const r = Math.max(2, Math.round(7 / cell));
  const box = (a) => {
    const hx = new Float32Array(mw * md), b = new Float32Array(mw * md), n = 2 * r + 1;
    for (let j = 0; j < md; j++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += a[j * mw + (k + mw * 8) % mw];
      for (let i = 0; i < mw; i++) {
        hx[j * mw + i] = s / n;
        s += a[j * mw + (i + r + 1) % mw] - a[j * mw + (i - r + mw * 8) % mw];
      }
    }
    for (let i = 0; i < mw; i++) {
      let s = 0;
      for (let k = -r; k <= r; k++) s += hx[Math.min(md - 1, Math.max(0, k)) * mw + i];
      for (let j = 0; j < md; j++) {
        b[j * mw + i] = s / n;
        s += hx[Math.min(md - 1, j + r + 1) * mw + i] - hx[Math.max(0, j - r) * mw + i];
      }
    }
    return b;
  };
  const out = box(box(src));
  for (let k = 0; k < out.length; k++) out[k] = clamp013(0.5 + (src[k] - out[k]) / 5);
  return out;
}
function getWorldMaps(world, opts = {}) {
  if (cache2.has(world)) return cache2.get(world);
  const t0 = performance.now();
  let G = calibrate(world), mode = "bilinear", note = "";
  const probe = (fn) => {
    let e = 0;
    for (let k = 0; k < 400; k++) {
      const x = k * 61.803 % P - HALF_P, z = k * 37.139 % (L - 2) - HALF_L + 1;
      e = Math.max(e, Math.abs(fn(x, z) - world.height(x, z)));
    }
    return e;
  };
  let err = Infinity;
  if (G) {
    const eC = probe((x, z) => catmull3(G, x, z)), eB = probe((x, z) => bilinear(G, x, z));
    if (eC < 2e-3 && eC <= eB) {
      mode = "catmull";
      err = eC;
      note = "world.grid, Catmull-Rom on the GPU";
    } else if (eB < 6e-3) {
      mode = "bilinear";
      err = eB;
      note = "world.grid, bilinear";
    } else {
      note = `world.grid did not reproduce world.height (bicubic ${eC.toFixed(3)} m, bilinear ${eB.toFixed(3)} m): resampled`;
      G = null;
    }
  } else note = "no usable world.grid: resampled";
  if (!G) {
    const nx2 = 2048, nz2 = 1281, dx2 = 0.5, dz2 = 0.5, h = new Float32Array(nx2 * nz2);
    for (let j = 0; j < nz2; j++) for (let i = 0; i < nx2; i++) h[j * nx2 + i] = world.height(-HALF_P + i * dx2, -HALF_L + j * dz2);
    G = { nx: nx2, nz: nz2, dx: dx2, dz: dz2, x0: -HALF_P, z0: -HALF_L, h };
    err = probe((x, z) => bilinear(G, x, z));
    note += " world.height at 0.5 m, bilinear";
  }
  const { nx, nz, dx, dz, x0, z0 } = G;
  const { levels, nzp } = buildHeightMips(G);
  const heightTex = new DataTexture(levels[0].data, nx, nzp, RGBAFormat, HalfFloatType);
  heightTex.mipmaps = levels;
  heightTex.generateMipmaps = false;
  heightTex.wrapS = RepeatWrapping;
  heightTex.wrapT = ClampToEdgeWrapping;
  heightTex.magFilter = LinearFilter;
  heightTex.minFilter = LinearMipmapLinearFilter;
  heightTex.anisotropy = 4;
  heightTex.colorSpace = NoColorSpace;
  heightTex.needsUpdate = true;
  heightTex.name = "frostburn.world.height";
  const tHeight = performance.now();
  const gm = world.grid?.material;
  const names = ["snow", "rock", "ice", "wet", "water", "depth"];
  const baked = gm && gm.nx && gm.nz && names.every((n) => gm[n] && gm[n].length === gm.nx * gm.nz);
  let mw, md, mdx, mdz, mx0, mz0, get;
  if (baked) {
    mw = gm.nx;
    md = gm.nz;
    mdx = gm.dx;
    mdz = gm.dz;
    mx0 = gm.x0 ?? -HALF_P;
    mz0 = gm.z0 ?? -HALF_L;
    const k = gm.snow instanceof Uint8Array ? 1 / 255 : 1;
    const out = {};
    get = (i, j) => {
      const o = j * mw + i;
      for (const n of names) out[n] = gm[n][o] * k;
      out.grass = gm.grass ? gm.grass[o] * k : 0;
      return out;
    };
  } else {
    let step2 = opts.materialStep;
    if (!step2) {
      const m0 = performance.now();
      for (let k = 0; k < 300; k++) world.material(k * 37.7 % P - HALF_P, k * 13.3 % L - HALF_L);
      const per = (performance.now() - m0) / 300;
      step2 = 1;
      while (P / step2 * (L / step2) * per > (opts.materialBudgetMs ?? 1500) && step2 < 8) step2 *= 2;
    }
    mdx = mdz = step2;
    mw = Math.round(P / step2);
    md = Math.round(L / step2) + 1;
    mx0 = -HALF_P;
    mz0 = -HALF_L;
    const out = {};
    get = (i, j) => world.material(mx0 + i * mdx, Math.min(HALF_L, mz0 + j * mdz), out) || out;
  }
  const a8 = new Uint8Array(mw * md * 4), b8 = new Uint8Array(mw * md * 4);
  const depthArr = new Float32Array(mw * md), hm = new Float32Array(mw * md);
  const iceArr = new Float32Array(mw * md), waterArr = new Float32Array(mw * md);
  for (let j = 0; j < md; j++) for (let i = 0; i < mw; i++) {
    const k = j * mw + i, m = get(i, j);
    a8[k * 4] = clamp013(m.snow) * 255;
    a8[k * 4 + 1] = clamp013(m.rock) * 255;
    a8[k * 4 + 3] = clamp013(m.wet) * 255;
    b8[k * 4 + 1] = clamp013(m.depth * SOFT_GAIN) * 255;
    b8[k * 4 + 3] = clamp013(m.grass ?? 0) * 255;
    iceArr[k] = clamp013(m.ice);
    waterArr[k] = clamp013(m.water);
    hm[k] = bilinear(G, mx0 + i * mdx, mz0 + j * mdz);
  }
  const soften = (a, passes2) => {
    let cur = a;
    for (let p = 0; p < passes2; p++) {
      const t = new Float32Array(mw * md), o = new Float32Array(mw * md);
      for (let j = 0; j < md; j++) for (let i = 0; i < mw; i++) t[j * mw + i] = 0.25 * cur[j * mw + (i + mw - 1) % mw] + 0.5 * cur[j * mw + i] + 0.25 * cur[j * mw + (i + 1) % mw];
      for (let j = 0; j < md; j++) for (let i = 0; i < mw; i++) o[j * mw + i] = 0.25 * t[Math.max(0, j - 1) * mw + i] + 0.5 * t[j * mw + i] + 0.25 * t[Math.min(md - 1, j + 1) * mw + i];
      cur = o;
    }
    return cur;
  };
  const passes = Math.max(1, Math.round(2 / mdx));
  const iceS = soften(iceArr, passes), waterS = soften(waterArr, passes * 2);
  for (let k = 0; k < mw * md; k++) {
    a8[k * 4 + 2] = iceS[k] * 255;
    b8[k * 4] = waterS[k] * 255;
    depthArr[k] = b8[k * 4 + 1] / 255 * (1 - iceS[k]) * (1 - waterS[k]);
  }
  const curv = curvature(hm, mw, md, mdx);
  for (let k = 0; k < mw * md; k++) b8[k * 4 + 2] = curv[k] * 255;
  const mk = (data, name) => {
    const t = new DataTexture(data, mw, md, RGBAFormat, UnsignedByteType);
    t.wrapS = RepeatWrapping;
    t.wrapT = ClampToEdgeWrapping;
    t.magFilter = LinearFilter;
    t.minFilter = LinearMipmapLinearFilter;
    t.generateMipmaps = true;
    t.anisotropy = 4;
    t.colorSpace = NoColorSpace;
    t.needsUpdate = true;
    t.name = name;
    return t;
  };
  const matATex = mk(a8, "frostburn.world.matA"), matBTex = mk(b8, "frostburn.world.matB");
  const su = 1 / (dx * nx), ou = (0.5 - x0 / dx) / nx, sv = 1 / (dz * nzp), ov = (0.5 - z0 / dz) / nzp;
  const msu = 1 / (mdx * mw), mou = (0.5 - mx0 / mdx) / mw, msv = 1 / (mdz * md), mov = (0.5 - mz0 / mdz) / md;
  const heightNode = texture(heightTex), matANode = texture(matATex), matBNode = texture(matBTex);
  const uvH = (xz) => vec2(xz.x.mul(su).add(ou), xz.y.mul(sv).add(ov));
  const uvM = (xz) => vec2(xz.x.mul(msu).add(mou), xz.y.mul(msv).add(mov));
  const heightSample = (xz, lod) => lod === void 0 ? heightNode.sample(uvH(xz)) : heightNode.sample(uvH(xz)).level(lod);
  const surface = (xz, sp) => {
    const lod = sp.div(dx).log2().max(0);
    const coarse = heightSample(xz, lod);
    const mipped = vec3(coarse.x.add(coarse.y), coarse.z, coarse.w);
    if (mode !== "catmull") return mipped;
    const result = mipped.toVar();
    // The coarse rings already blend completely to the mip pyramid.
    If(lod.lessThan(1), () => {
      const fx = xz.x.sub(x0).div(dx), fz = clamp2(xz.y.sub(z0).div(dz), 0, nz - 1);
      const i = floor(fx), j = min(floor(fz), nz - 2), tx = fx.sub(i), tz = fz.sub(j);
      const w = (t) => {
        const t2 = t.mul(t), t3 = t2.mul(t);
        return [t3.mul(-0.5).add(t2).sub(t.mul(0.5)), t3.mul(1.5).sub(t2.mul(2.5)).add(1), t3.mul(-1.5).add(t2.mul(2)).add(t.mul(0.5)), t3.mul(0.5).sub(t2.mul(0.5))];
      };
      const dw = (t) => {
        const t2 = t.mul(t);
        return [t2.mul(-1.5).add(t.mul(2)).sub(0.5), t2.mul(4.5).sub(t.mul(5)), t2.mul(-4.5).add(t.mul(4)).add(0.5), t2.mul(1.5).sub(t)];
      };
      const a = w(tx), b = w(tz), da = dw(tx), db = dw(tz);
      const ii = int(i).add(int(nx * 8)), jj = int(j);
      let H = float(0), Hx = float(0), Hz = float(0);
      for (let k = 0; k < 4; k++) {
        const row = clamp2(jj.add(int(k - 1)), int(0), int(nz - 1));
        let r = float(0), rx = float(0);
        for (let m = 0; m < 4; m++) {
          const t = textureLoad(heightTex, ivec2(ii.add(int(m - 1)).mod(int(nx)), row));
          const hv = t.x.add(t.y);
          r = r.add(a[m].mul(hv));
          rx = rx.add(da[m].mul(hv));
        }
        H = H.add(b[k].mul(r));
        Hx = Hx.add(b[k].mul(rx));
        Hz = Hz.add(db[k].mul(r));
      }
      result.assign(mix(vec3(H, Hx.div(dx), Hz.div(dz)), mipped, lod.min(1)));
    });
    return result;
  };
  const bilArr = (arr, x, z) => {
    const fx = (x - mx0) / mdx, fz = Math.max(0, Math.min(md - 1, (z - mz0) / mdz));
    const i = Math.floor(fx), j = Math.min(md - 2, Math.floor(fz)), u = fx - i, v = fz - j, i0 = (i % mw + mw) % mw, i1 = (i0 + 1) % mw;
    const a = arr[j * mw + i0], b = arr[j * mw + i1], c = arr[(j + 1) * mw + i0], e = arr[(j + 1) * mw + i1];
    return a + (b - a) * u + (c - a) * v + (a - b - c + e) * u * v;
  };
  const maps = {
    mode,
    grid: G,
    report: { mode, note, maxError: err, grid: `${nx} x ${nz} @ ${dx} m`, material: `${mw} x ${md} @ ${mdx} m${baked ? " (world.grid.material)" : " (sampled world.material)"}` },
    heightTex,
    matATex,
    matBTex,
    heightNode,
    matANode,
    matBNode,
    gridDx: dx,
    matDx: mdx,
    /** vec4 (hi, lo, dh/dx, dh/dz); omit lod in the fragment stage for automatic mips. Height = x + y. */
    heightSample,
    matASample: (xz, lod) => lod === void 0 ? matANode.sample(uvM(xz)) : matANode.sample(uvM(xz)).level(lod),
    matBSample: (xz, lod) => lod === void 0 ? matBNode.sample(uvM(xz)) : matBNode.sample(uvM(xz)).level(lod),
    matLod: (spacing) => spacing.div(mdx).log2().max(0),
    /** Softness 0..1 from the two material samples: material.depth, zero on ice and water. */
    softness: (mA, mB) => mB.y.mul(mA.z.oneMinus()).mul(mB.x.oneMinus()),
    /** Meadow weight 0..1 from the matB sample (world.material().grass). */
    grass: (mB) => mB.w,
    surface,
    /** 1 where the vertex-stage slope from surface() is better than the texture's (near the rider), else 0. */
    nearSlope: (sp) => mode === "catmull" ? sp.div(dx).log2().oneMinus().clamp(0, 1) : float(0),
    /** The surface the GPU draws at full detail. Equals world.height to `report.maxError`. */
    heightCPU: (x, z) => mode === "catmull" ? catmull3(G, x, z) : bilinear(G, x, z),
    /** Softness 0..1 at (x, z): material.depth with ice and water taken out (they never deform). */
    depthCPU: (x, z) => bilArr(depthArr, x, z),
    bakeMs: { height: Math.round(tHeight - t0), material: Math.round(performance.now() - tHeight) }
  };
  cache2.set(world, maps);
  return maps;
}
var cache2, clamp013, MIPS, SOFT_GAIN, crW;
var init_worldmaps = __esm({
  "src/render/terrain/worldmaps.js"() {
    init_space();
    cache2 = /* @__PURE__ */ new WeakMap();
    clamp013 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
    MIPS = 7;
    SOFT_GAIN = 1.6;
    crW = (t) => {
      const t2 = t * t, t3 = t2 * t;
      return [-0.5 * t3 + t2 - 0.5 * t, 1.5 * t3 - 2.5 * t2 + 1, -1.5 * t3 + 2 * t2 + 0.5 * t, 0.5 * t3 - 0.5 * t2];
    };
  }
});

// src/rider/glb.js
function parseGlb(buffer3) {
  const dv = new DataView(buffer3);
  if (dv.getUint32(0, true) !== 1179937895) throw new Error("[rider] not a GLB file");
  const jsonLength = dv.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer3, 20, jsonLength)));
  const binStart = 20 + jsonLength + 8;
  if (json.extensionsRequired && json.extensionsRequired.length) throw new Error(`[rider] GLB needs ${json.extensionsRequired.join(", ")}: this reader takes plain glTF only`);
  const accessor = (index) => {
    const a = json.accessors[index], view = json.bufferViews[a.bufferView];
    const itemSize = TYPE_SIZE[a.type], Arr = ARRAYS[a.componentType], bytes = Arr.BYTES_PER_ELEMENT;
    const offset = binStart + (view.byteOffset || 0) + (a.byteOffset || 0);
    const stride = view.byteStride || itemSize * bytes;
    const array2 = new Arr(a.count * itemSize);
    if (stride === itemSize * bytes && offset % bytes === 0) array2.set(new Arr(buffer3, offset, a.count * itemSize));
    else {
      const read = { 5120: "getInt8", 5121: "getUint8", 5122: "getInt16", 5123: "getUint16", 5125: "getUint32", 5126: "getFloat32" }[a.componentType];
      for (let i = 0; i < a.count; i++) for (let k = 0; k < itemSize; k++) array2[i * itemSize + k] = dv[read](offset + i * stride + k * bytes, true);
    }
    return { array: array2, itemSize, count: a.count, normalized: !!a.normalized };
  };
  return { json, accessor };
}
function readSkinnedMesh(buffer3) {
  const { json, accessor } = parseGlb(buffer3);
  const node = json.nodes.find((n) => n.mesh !== void 0 && n.skin !== void 0);
  if (!node) throw new Error("[rider] GLB has no skinned mesh");
  const prim = json.meshes[node.mesh].primitives[0];
  const attributes = {};
  for (const [name, index] of Object.entries(prim.attributes)) attributes[name] = accessor(index);
  const skin = json.skins[node.skin];
  const inverseBind = accessor(skin.inverseBindMatrices).array;
  const rest = new Float32Array(inverseBind.length);
  for (let j = 0; j < skin.joints.length; j++) invert4(inverseBind, j * 16, rest, j * 16);
  return { name: node.name, attributes, index: accessor(prim.indices).array, joints: skin.joints.map((i) => json.nodes[i].name), inverseBind, rest };
}
function invert4(a, ao, out, oo) {
  const a00 = a[ao], a01 = a[ao + 1], a02 = a[ao + 2], a03 = a[ao + 3], a10 = a[ao + 4], a11 = a[ao + 5], a12 = a[ao + 6], a13 = a[ao + 7];
  const a20 = a[ao + 8], a21 = a[ao + 9], a22 = a[ao + 10], a23 = a[ao + 11], a30 = a[ao + 12], a31 = a[ao + 13], a32 = a[ao + 14], a33 = a[ao + 15];
  const b00 = a00 * a11 - a01 * a10, b01 = a00 * a12 - a02 * a10, b02 = a00 * a13 - a03 * a10, b03 = a01 * a12 - a02 * a11;
  const b04 = a01 * a13 - a03 * a11, b05 = a02 * a13 - a03 * a12, b06 = a20 * a31 - a21 * a30, b07 = a20 * a32 - a22 * a30;
  const b08 = a20 * a33 - a23 * a30, b09 = a21 * a32 - a22 * a31, b10 = a21 * a33 - a23 * a31, b11 = a22 * a33 - a23 * a32;
  let det2 = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
  det2 = det2 ? 1 / det2 : 0;
  out[oo] = (a11 * b11 - a12 * b10 + a13 * b09) * det2;
  out[oo + 1] = (a02 * b10 - a01 * b11 - a03 * b09) * det2;
  out[oo + 2] = (a31 * b05 - a32 * b04 + a33 * b03) * det2;
  out[oo + 3] = (a22 * b04 - a21 * b05 - a23 * b03) * det2;
  out[oo + 4] = (a12 * b08 - a10 * b11 - a13 * b07) * det2;
  out[oo + 5] = (a00 * b11 - a02 * b08 + a03 * b07) * det2;
  out[oo + 6] = (a32 * b02 - a30 * b05 - a33 * b01) * det2;
  out[oo + 7] = (a20 * b05 - a22 * b02 + a23 * b01) * det2;
  out[oo + 8] = (a10 * b10 - a11 * b08 + a13 * b06) * det2;
  out[oo + 9] = (a01 * b08 - a00 * b10 - a03 * b06) * det2;
  out[oo + 10] = (a30 * b04 - a31 * b02 + a33 * b00) * det2;
  out[oo + 11] = (a21 * b02 - a20 * b04 - a23 * b00) * det2;
  out[oo + 12] = (a11 * b07 - a10 * b09 - a12 * b06) * det2;
  out[oo + 13] = (a00 * b09 - a01 * b07 + a02 * b06) * det2;
  out[oo + 14] = (a31 * b01 - a30 * b03 - a32 * b00) * det2;
  out[oo + 15] = (a20 * b03 - a21 * b01 + a22 * b00) * det2;
  return out;
}
var TYPE_SIZE, ARRAYS;
var init_glb = __esm({
  "src/rider/glb.js"() {
    TYPE_SIZE = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };
    ARRAYS = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
  }
});

// src/rider/pose.js
function orthonormalise(a, o) {
  _y2.set(a[o + 4], a[o + 5], a[o + 6]).normalize();
  _x2.set(a[o], a[o + 1], a[o + 2]);
  _x2.addScaledVector(_y2, -_x2.dot(_y2)).normalize();
  _z2.set(a[o + 8], a[o + 9], a[o + 10]);
  const hand = _c.crossVectors(_x2, _y2).dot(_z2) < 0 ? -1 : 1;
  _z2.crossVectors(_x2, _y2).multiplyScalar(hand);
  a[o] = _x2.x;
  a[o + 1] = _x2.y;
  a[o + 2] = _x2.z;
  a[o + 4] = _y2.x;
  a[o + 5] = _y2.y;
  a[o + 6] = _y2.z;
  a[o + 8] = _z2.x;
  a[o + 9] = _z2.y;
  a[o + 10] = _z2.z;
}
function aimY(a, o, dir, stretch) {
  getCol(a, o, 1, _y2);
  const ly = _y2.length() || 1;
  _q2.setFromUnitVectors(_y2.multiplyScalar(1 / ly), dir);
  for (let k = 0; k < 3; k++) {
    getCol(a, o, k, _s).applyQuaternion(_q2);
    if (k === 1) _s.copy(dir).multiplyScalar(stretch);
    a[o + k * 4] = _s.x;
    a[o + k * 4 + 1] = _s.y;
    a[o + k * 4 + 2] = _s.z;
  }
}
function createPose(spec, rest) {
  const tune = { ...POSE_TUNE };
  const out = new Float32Array(JOINTS.length * 16);
  tune.deckHeight = rest[J.Deck * 16 + 13] - rest[J.Board * 16 + 13] || POSE_TUNE.deckHeight;
  const upLen = Math.hypot(rest[J["Leg_Lower.L"] * 16 + 12] - rest[J["Leg_Upper.L"] * 16 + 12], rest[J["Leg_Lower.L"] * 16 + 13] - rest[J["Leg_Upper.L"] * 16 + 13], rest[J["Leg_Lower.L"] * 16 + 14] - rest[J["Leg_Upper.L"] * 16 + 14]);
  const leg = { upper: upLen > 0.2 && upLen < 0.5 ? upLen : 0.3202, lower: 0.3308 };
  const deckUp = new Vector3(...spec.board.up_axis_in_deck);
  const sockets = LEGS2.map(({ side }) => {
    const b = spec.board.bindings[side];
    const ankle = new Vector3(...b.ankle_in_deck), toe = new Vector3(...b.toe_in_deck);
    const y = toe.clone().sub(ankle).normalize();
    const x = new Vector3().crossVectors(y, deckUp).normalize();
    const z = new Vector3().crossVectors(x, y);
    return { ankle, matrix: new Matrix4().makeBasis(x, y, z).setPosition(ankle), quat: new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z)) };
  });
  const state = {
    lean: 0,
    leanDeg: 0,
    tiltDeg: 0,
    ground: 1,
    drop: 0,
    crouch: 0,
    dip: 0,
    dipVel: 0,
    foreAft: 0,
    lastSpeed: 0,
    accel: 0,
    first: true,
    footError: [0, 0],
    footWeight: [0, 0],
    stretch: [1, 1],
    overReach: [0, 0],
    /** Unit axes of the drawn board and its base centre, flat world space (after all offsets). */
    nose: new Vector3(0, 0, 1),
    boardUp: new Vector3(0, 1, 0),
    heel: new Vector3(1, 0, 0),
    base: new Vector3(),
    /** The rigid transform of step 5 (drawn = rigid * posed). */
    rigid: new Matrix4()
  };
  const hipShift = new Vector3(), up = new Vector3(), fwd = new Vector3(), nose = new Vector3(), heel = new Vector3(), bUp = new Vector3();
  const deck = new Matrix4(), target = new Vector3(), hip = new Vector3(), knee = new Vector3(), pole = new Vector3(), dir = new Vector3();
  function solveLeg(l, k, hipMoved) {
    const o = out, oU = l.upper * 16, oL = l.lower * 16, oF = l.foot * 16;
    const sock = sockets[k];
    getPos(o, oF, _a);
    target.copy(sock.ankle).applyMatrix4(deck);
    const err = _a.distanceTo(target);
    const w = smooth3(tune.footSnap[0], tune.footSnap[1], err);
    state.footError[k] = err;
    state.footWeight[k] = w;
    if (w < 1e-4 && !hipMoved) {
      state.stretch[k] = 1;
      state.overReach[k] = 0;
      return;
    }
    target.lerpVectors(_a, target, w);
    getPos(o, oU, hip);
    getPos(o, oL, knee);
    dir.subVectors(target, hip);
    let d = dir.length();
    if (d < 1e-4) return;
    dir.multiplyScalar(1 / d);
    const reach2 = leg.upper + leg.lower;
    let stretch = 1;
    if (d > reach2 * 0.999) {
      stretch = Math.min(tune.maxStretch, d / (reach2 * 0.999));
      const far = reach2 * 0.999 * stretch;
      state.overReach[k] = Math.max(0, d - far);
      if (d > far) {
        d = far;
        target.copy(hip).addScaledVector(dir, d);
      }
    } else state.overReach[k] = 0;
    state.stretch[k] = stretch;
    const l1 = leg.upper * stretch, l2 = leg.lower * stretch;
    pole.subVectors(knee, hip);
    pole.addScaledVector(dir, -pole.dot(dir));
    if (pole.lengthSq() < 1e-8) {
      getCol(o, oF, 1, pole);
      pole.addScaledVector(dir, -pole.dot(dir));
    }
    pole.normalize();
    const along2 = clamp7((l1 * l1 - l2 * l2 + d * d) / (2 * d), -l1, l1);
    const side = Math.sqrt(Math.max(0, l1 * l1 - along2 * along2));
    knee.copy(hip).addScaledVector(dir, along2).addScaledVector(pole, side);
    aimY(o, oU, _b.subVectors(knee, hip).normalize(), stretch);
    setPos(o, oL, knee);
    aimY(o, oL, _b.subVectors(target, knee).normalize(), stretch);
    _m.fromArray(o, oF);
    _q2.setFromRotationMatrix(_m);
    _q22.setFromRotationMatrix(deck).multiply(sock.quat);
    _q2.slerp(_q22, w);
    _m2.makeRotationFromQuaternion(_q2).setPosition(target);
    _g.copy(_m).invert().premultiply(_m2);
    for (const j of [l.ik, l.toe]) {
      _m.fromArray(o, j * 16).premultiply(_g).toArray(o, j * 16);
    }
    _m2.toArray(o, oF);
  }
  function update(frame2, dt, soft = null, squeeze = null, normal2 = null) {
    const r = frame2.rider, o = out;
    o.set(r.bones);
    for (const j of RIGID2) orthonormalise(o, j * 16);
    up.fromArray(r.up).normalize();
    fwd.fromArray(r.forward).normalize();
    const grounded = !!r.grounded && r.state !== "fly";
    if (state.first) {
      state.ground = grounded ? 1 : 0;
      state.lean = grounded ? r.carve : 0;
      state.lastSpeed = r.speed;
      state.first = false;
    }
    state.ground += ((grounded ? 1 : 0) - state.ground) * ease(grounded ? tune.groundRate * 2 : tune.groundRate, dt);
    state.lean += ((grounded ? clamp7(r.carve, -1, 1) : 0) - state.lean) * ease(tune.leanRate, dt);
    const accel = dt > 1e-5 ? clamp7((r.speed - state.lastSpeed) / dt, -30, 30) : 0;
    state.lastSpeed = r.speed;
    state.accel += (accel - state.accel) * ease(4, dt);
    if (frame2.events) {
      for (const e of frame2.events) if (e.type === "land") state.dipVel += Math.min(tune.landDipMax, (e.impact || 3) * tune.landDip) * 22;
    }
    const k = 22;
    state.dipVel += (-k * k * state.dip - 2 * k * state.dipVel) * dt;
    state.dip = clamp7(state.dip + state.dipVel * dt, -0.03, tune.landDipMax);
    const crouch = (tune.speedCrouch * smooth3(tune.speedRange[0], tune.speedRange[1], r.speed) + tune.carveCrouch * Math.abs(state.lean)) * state.ground;
    state.crouch += (crouch - state.crouch) * ease(6, dt);
    state.foreAft += (clamp7(-state.accel / 14, -1, 1) * tune.foreAft * state.ground - state.foreAft) * ease(5, dt);
    deck.fromArray(o, J.Deck * 16);
    getCol(o, J.Deck * 16, 1, nose).normalize();
    getCol(o, J.Deck * 16, 0, heel).normalize();
    getCol(o, J.Deck * 16, 2, bUp).normalize().negate();
    hipShift.copy(up).multiplyScalar(-(state.crouch + state.dip)).addScaledVector(nose, state.foreAft * Math.sign(nose.dot(fwd) || 1));
    const hipMoved = hipShift.lengthSq() > 1e-10;
    if (hipMoved) {
      for (const j of UPPER_BODY) {
        o[j * 16 + 12] += hipShift.x;
        o[j * 16 + 13] += hipShift.y;
        o[j * 16 + 14] += hipShift.z;
      }
      for (const l of LEGS2) {
        o[l.upper * 16 + 12] += hipShift.x;
        o[l.upper * 16 + 13] += hipShift.y;
        o[l.upper * 16 + 14] += hipShift.z;
        o[l.lower * 16 + 12] += hipShift.x;
        o[l.lower * 16 + 13] += hipShift.y;
        o[l.lower * 16 + 14] += hipShift.z;
      }
    }
    for (let i = 0; i < 2; i++) solveLeg(LEGS2[i], i, hipMoved);
    const softness = soft == null ? 0.5 : clamp7(soft, 0, 1);
    state.drop = (tune.deckHeight + tune.sink + tune.sinkSoft * softness) * state.ground;
    const leanRad = state.lean * tune.maxLean * DEG5;
    state.leanDeg = leanRad / DEG5;
    const sgn = nose.dot(fwd) < 0 ? -1 : 1;
    _a.copy(nose).multiplyScalar(sgn);
    _b.crossVectors(_a, bUp).normalize();
    const edge = clamp7(state.lean * 5, -1, 1) * tune.edgeOffset;
    getPos(o, J.Deck * 16, _c).addScaledVector(_b, edge).addScaledVector(up, -state.drop);
    _g.makeTranslation(-up.x * state.drop, -up.y * state.drop, -up.z * state.drop);
    state.tiltDeg = 0;
    if (squeeze != null && squeeze < 0.999 && tune.squeezeTilt > 0 && state.ground > 1e-3) {
      if (normal2) _e.set(normal2[0], normal2[1], normal2[2]).normalize();
      else _e.copy(up);
      _f.set(_e.x / Math.max(0.2, squeeze), _e.y, _e.z).normalize();
      _q22.setFromUnitVectors(_e, _f);
      _q3.identity().slerp(_q22, clamp7(state.ground * tune.squeezeTilt, 0, 1));
      state.tiltDeg = 2 * Math.acos(clamp7(_q3.w, -1, 1)) / DEG5;
      if (state.tiltDeg > 0.01) {
        _r2.makeRotationFromQuaternion(_q3);
        getPos(o, J.Deck * 16, _e).addScaledVector(up, -state.drop);
        _d.copy(_e).applyMatrix4(_r2);
        _r2.setPosition(_e.x - _d.x, _e.y - _d.y, _e.z - _d.z);
        _g.premultiply(_r2);
        _a.applyQuaternion(_q3);
        _c.sub(_e).applyQuaternion(_q3).add(_e);
      }
    }
    if (Math.abs(leanRad) > 1e-5) {
      _q2.setFromAxisAngle(_a, leanRad);
      _r2.makeRotationFromQuaternion(_q2);
      _d.copy(_c).applyMatrix4(_r2);
      _r2.setPosition(_c.x - _d.x, _c.y - _d.y, _c.z - _d.z);
      _g.premultiply(_r2);
    }
    state.rigid.copy(_g);
    for (let j = 0; j < JOINTS.length; j++) {
      _m.fromArray(o, j * 16).premultiply(_g).toArray(o, j * 16);
    }
    getCol(o, J.Deck * 16, 1, state.nose).normalize();
    getCol(o, J.Deck * 16, 0, state.heel).normalize();
    getCol(o, J.Deck * 16, 2, state.boardUp).normalize().negate();
    getPos(o, J.Deck * 16, state.base);
    return out;
  }
  return { out, state, tune, leg, sockets, update, reset() {
    state.first = true;
    state.dip = state.dipVel = state.crouch = state.foreAft = state.accel = 0;
  } };
}
var J, UPPER_BODY, RIGID2, LEGS2, DEG5, POSE_TUNE, _m, _m2, _g, _r2, _a, _b, _c, _d, _e, _f, _x2, _y2, _z2, _s, _q2, _q22, _q3, clamp7, smooth3, ease, getPos, setPos, getCol;
var init_pose = __esm({
  "src/rider/pose.js"() {
    init_joints();
    J = JOINT_INDEX;
    UPPER_BODY = ["Hip", "Spine1", "Spine2", "Chest", "Neck", "Head", "Arm_Upper.L", "Arm_Lower.L", "Arm_IK.L", "Hand_IK.L", "Hand.L", "Arm_Upper.R", "Arm_Lower.R", "Arm_IK.R", "Hand_IK.R", "Hand.R"].map((n) => J[n]);
    RIGID2 = ["Leg_IK.L", "foot.L", "toe.L", "Leg_IK.R", "foot.R", "toe.R", "Board", "Deck", "Front_Bend", "Center_Bend", "Back_Bend", "Back_Axle", "Front_Axle"].map((n) => J[n]);
    LEGS2 = [
      { side: "L", upper: J["Leg_Upper.L"], lower: J["Leg_Lower.L"], ik: J["Leg_IK.L"], foot: J["foot.L"], toe: J["toe.L"] },
      { side: "R", upper: J["Leg_Upper.R"], lower: J["Leg_Lower.R"], ik: J["Leg_IK.R"], foot: J["foot.R"], toe: J["toe.R"] }
    ];
    DEG5 = Math.PI / 180;
    POSE_TUNE = {
      maxLean: 22,
      // degrees of rigid roll at carve = +-1
      leanRate: 9,
      // 1/s, smoothing of the carve that drives the roll
      edgeOffset: 0.118,
      // m from the board centre line to the pivot (the loaded edge at the waist)
      deckHeight: 0.055,
      // m the Deck joint rides above the ground in the sim (replaced by the rest pose's value)
      sink: 3e-3,
      // m the base sits IN the surface on hard ground (the board is only ~12 mm thick)
      sinkSoft: 5e-3,
      // extra m in fully soft snow / sand (world.material().depth); the trench itself is the terrain's job
      groundRate: 16,
      // 1/s, how fast the drop blends in on touchdown and out on take-off
      footSnap: [2e-3, 0.012],
      // m of ankle error over which the binding correction goes 0 -> 1
      maxStretch: 1.08,
      // legs may stretch this much before a foot is allowed to leave its binding
      speedCrouch: 0.035,
      // m of extra crouch at full speed
      speedRange: [9, 30],
      // m/s over which it comes in
      carveCrouch: 0.03,
      // m of extra crouch at full edge
      landDip: 0.016,
      // m of dip per m/s of landing impact
      landDipMax: 0.13,
      foreAft: 0.03,
      // m the upper body shifts against acceleration along the board
      squeezeTilt: 1
      // 0..1: tip the rig from the simulated ground normal to the normal of the ground as drawn (see step 5)
    };
    _m = new Matrix4();
    _m2 = new Matrix4();
    _g = new Matrix4();
    _r2 = new Matrix4();
    _a = new Vector3();
    _b = new Vector3();
    _c = new Vector3();
    _d = new Vector3();
    _e = new Vector3();
    _f = new Vector3();
    _x2 = new Vector3();
    _y2 = new Vector3();
    _z2 = new Vector3();
    _s = new Vector3();
    _q2 = new Quaternion();
    _q22 = new Quaternion();
    _q3 = new Quaternion();
    clamp7 = (v, a, b) => v < a ? a : v > b ? b : v;
    smooth3 = (a, b, v) => {
      const t = clamp7((v - a) / (b - a), 0, 1);
      return t * t * (3 - 2 * t);
    };
    ease = (rate, dt) => 1 - Math.exp(-rate * dt);
    getPos = (a, o, v) => v.set(a[o + 12], a[o + 13], a[o + 14]);
    setPos = (a, o, v) => {
      a[o + 12] = v.x;
      a[o + 13] = v.y;
      a[o + 14] = v.z;
    };
    getCol = (a, o, k, v) => v.set(a[o + k * 4], a[o + k * 4 + 1], a[o + k * 4 + 2]);
  }
});

// src/rider/motion.js
function createMotion(spec, anchors, rest) {
  const tune = { ...MOTION_TUNE };
  const chestRest = new Matrix4().fromArray(rest, JOINT_INDEX.Chest * 16), chestRestInv = chestRest.clone().invert();
  const headRestInv = new Matrix4().fromArray(rest, JOINT_INDEX.Head * 16).invert();
  const local = (v) => v.clone().applyMatrix4(chestRestInv);
  const localDir = (v, inv) => v.clone().transformDirection(inv);
  const knotL = local(anchors.scarfKnot), tipL = local(anchors.scarfTip);
  const restDirL = tipL.clone().sub(knotL).normalize();
  const antennaL = local(anchors.antennaTip);
  const upL = localDir(new Vector3(0, 1, 0), chestRestInv), backL = localDir(new Vector3(0, 0, -1), chestRestInv), sideL = localDir(new Vector3(1, 0, 0), chestRestInv);
  const packTopL = local(new Vector3(0, anchors.packTop + tune.packClear, anchors.packFront));
  const headFwdL = localDir(new Vector3(0, 0, 1), headRestInv);
  const nz = spec.nozzles || {};
  const pivL = new Vector3().fromArray(nz.L && nz.L.gimbal_pivot || [0.17, -0.078, -0.26]), pivR = new Vector3().fromArray(nz.R && nz.R.gimbal_pivot || [-0.17, -0.078, -0.26]);
  const pivMid = pivL.clone().add(pivR).multiplyScalar(0.5);
  const exhaustL = new Vector3().fromArray(nz.L && nz.L.direction || [0, -0.92, -0.3]).add(new Vector3().fromArray(nz.R && nz.R.direction || [0, -0.92, -0.3])).normalize();
  const com = new Vector3(), gim = new Vector3(), gimTarget = new Vector3(), missW = new Vector3(), missD = new Vector3();
  const state = {
    dir: restDirL.clone(),
    dirVel: new Vector3(),
    phase: 0,
    phase2: 0,
    stream: 0,
    whip: new Vector3(),
    whipOff: new Vector3(),
    whipVel: new Vector3(),
    mountVel: new Vector3(),
    tip: new Vector3(),
    haveTip: false,
    heat: 0,
    edgeFlash: 0,
    lowFuel: 0,
    side: -1,
    air: new Vector3(),
    first: true,
    com: new Vector3(),
    gimbalDeg: 0,
    missBefore: 0,
    missAfter: 0
  };
  const chest = new Matrix4(), chestInv = new Matrix4(), target = new Vector3(), restW = new Vector3(), curW = new Vector3();
  function update(bones, frame2, dt, u) {
    const r = frame2.rider, t = frame2.time ?? 0, jet = frame2.jet || { thrust: 0, fuel: 1 };
    chest.fromArray(bones, JOINT_INDEX.Chest * 16);
    chestInv.copy(chest).invert();
    u.time.value = t;
    const wa = t * 0.23;
    _v.set(Math.cos(wa) + 0.4 * Math.sin(wa * 2.7), 0.12 * Math.sin(wa * 1.9), Math.sin(wa * 1.3) + 0.4 * Math.cos(wa * 3.1)).multiplyScalar(tune.breeze * 0.7);
    state.air.set(_v.x - r.velocity[0], _v.y - r.velocity[1], _v.z - r.velocity[2]);
    const airSpeed = state.air.length();
    const stream = smooth4(0.8, tune.scarfFull, airSpeed);
    state.stream = stream;
    target.copy(state.air).transformDirection(chestInv);
    const gust = 0.14 * Math.sin(t * 1.7) + 0.09 * Math.sin(t * 4.3 + 1);
    target.x += gust * 0.6;
    target.y += gust * 0.35;
    target.lerpVectors(_w.copy(restDirL).addScaledVector(upL, -0.12), target, stream).normalize();
    let sa = target.dot(sideL), sb = target.dot(upL), sc = target.dot(backL);
    if (sc < tune.scarfAft) {
      sa = (sa > 0.08 ? 1 : sa < -0.08 ? -1 : state.side) * Math.hypot(sa, tune.scarfAft - sc);
      sc = tune.scarfAft;
    }
    if (Math.abs(sa) > 0.2) state.side = Math.sign(sa);
    sb = clamp8(sb, 0.04 + 0.42 * Math.abs(sa), 0.62);
    target.set(0, 0, 0).addScaledVector(sideL, sa).addScaledVector(upL, sb).addScaledVector(backL, sc).normalize();
    if (state.first) {
      state.dir.copy(target);
      state.dirVel.set(0, 0, 0);
    }
    const [ks, cs] = tune.scarfSpring;
    const h = Math.min(dt, 1 / 30);
    state.dirVel.addScaledVector(_v.subVectors(target, state.dir), ks * h).multiplyScalar(Math.max(0, 1 - cs * h));
    state.dir.addScaledVector(state.dirVel, h).normalize();
    restW.copy(restDirL).transformDirection(chest);
    curW.copy(state.dir).transformDirection(chest);
    _a2.crossVectors(restW, curW);
    const sinA = _a2.length(), ang = Math.atan2(sinA, restW.dot(curW));
    if (sinA > 1e-5) u.scarfAxis.value.copy(_a2.multiplyScalar(1 / sinA));
    u.scarfAngle.value = ang;
    u.scarfKnot.value.copy(knotL).applyMatrix4(chest);
    _w.copy(upL).transformDirection(chest);
    u.scarfSide.value.crossVectors(curW, _w).normalize();
    u.scarfLift.value.crossVectors(u.scarfSide.value, curW).normalize();
    const rate = Math.min(tune.flutterRate[2], tune.flutterRate[0] + tune.flutterRate[1] * airSpeed);
    state.phase = (state.phase + rate * dt) % (Math.PI * 200);
    state.phase2 = (state.phase2 + rate * 1.37 * dt) % (Math.PI * 200);
    u.scarfFlutter.value.set(tune.flutter[0] + (tune.flutter[1] - tune.flutter[0]) * stream, state.phase, state.phase2);
    _v.copy(packTopL).applyMatrix4(chest);
    u.packPlane.value.set(_w.x, _w.y, _w.z, -_w.dot(_v));
    _a2.copy(backL).transformDirection(chest);
    u.packBack.value.set(_a2.x, _a2.y, _a2.z, -_a2.dot(_v));
    _v.copy(antennaL).applyMatrix4(chest);
    if (!state.haveTip || state.first || _v.distanceToSquared(state.tip) > 4 || dt < 1e-5) {
      if (!state.haveTip || state.first) {
        state.whipOff.set(0, 0, 0);
        state.whipVel.set(0, 0, 0);
        state.mountVel.set(0, 0, 0);
      }
      state.haveTip = true;
    } else {
      _w.subVectors(_v, state.tip).multiplyScalar(1 / dt);
      _a2.subVectors(_w, state.mountVel).multiplyScalar(1 / dt);
      if (_a2.length() > tune.whipAccel) _a2.setLength(tune.whipAccel);
      state.mountVel.copy(_w);
      const [kw, cw] = tune.whipSpring;
      let left = Math.min(dt, 0.05);
      while (left > 1e-5) {
        const hh = Math.min(left, 1 / 240);
        left -= hh;
        state.whipVel.addScaledVector(state.whipOff, -kw * hh).addScaledVector(state.whipVel, -cw * hh).addScaledVector(_a2, -hh);
        state.whipOff.addScaledVector(state.whipVel, hh);
      }
    }
    state.tip.copy(_v);
    state.whip.copy(state.whipOff).addScaledVector(state.air, tune.whipWind);
    if (state.whip.length() > tune.whipMax) {
      state.whip.setLength(tune.whipMax);
      state.whipOff.multiplyScalar(0.8);
      state.whipVel.multiplyScalar(0.5);
    }
    u.whip.value.copy(state.whip);
    const thrust = clamp8(jet.thrust || 0, 0, 1);
    state.heat = thrust > state.heat ? state.heat + (thrust - state.heat) * ease2(tune.heatRise, dt) : Math.max(thrust, state.heat - dt / tune.heatFall);
    u.heat.value = state.heat;
    _v.set(Math.sin(t * 271) + Math.sin(t * 173 + 1), Math.sin(t * 233 + 2) + Math.sin(t * 149), Math.sin(t * 197 + 4) + Math.sin(t * 311 + 3)).multiplyScalar(0.5 * tune.rattle * thrust);
    const shake = _v.length();
    u.rattle.value.copy(_v).transformDirection(chest).multiplyScalar(shake);
    state.rattle = u.rattle.value;
    com.set(0, 0, 0);
    let mass = 0;
    for (const [a, b, share] of MASS) {
      com.x += (bones[a + 12] + bones[b + 12]) * 0.5 * share;
      com.y += (bones[a + 13] + bones[b + 13]) * 0.5 * share;
      com.z += (bones[a + 14] + bones[b + 14]) * 0.5 * share;
      mass += share;
    }
    _v.copy(pivMid).applyMatrix4(chest);
    com.addScaledVector(_v, PACK_MASS).multiplyScalar(1 / (mass + PACK_MASS));
    state.com.copy(com);
    _w.copy(com).applyMatrix4(chestInv).sub(pivMid);
    missW.copy(_w);
    gimTarget.set(0, 0, 0);
    const want = (frame2.rider.state === "fly" || thrust > 0.02) && _w.lengthSq() > 1e-6 ? 1 : 0;
    if (want) {
      _w.normalize();
      if (_w.dot(exhaustL) < 0) _w.negate();
      _a2.crossVectors(exhaustL, _w);
      const sn = _a2.length(), angle = Math.min(Math.atan2(sn, exhaustL.dot(_w)), tune.gimbalMax * Math.PI / 180);
      if (sn > 1e-5) gimTarget.copy(_a2).multiplyScalar(angle / sn);
    }
    if (state.first) gim.copy(gimTarget);
    else gim.lerp(gimTarget, ease2(tune.gimbalRate, dt));
    const ga = gim.length();
    state.gimbalDeg = ga * 180 / Math.PI;
    const el = exhaustL.length() || 1;
    state.missBefore = missD.crossVectors(missW, exhaustL).length() / el;
    missD.copy(exhaustL);
    if (ga > 1e-5) missD.applyAxisAngle(_a2.copy(gim).multiplyScalar(1 / ga), ga);
    state.missAfter = missD.cross(missW).length() / el;
    u.gimbalAngle.value = ga;
    if (ga > 1e-5) u.gimbalAxis.value.copy(gim).multiplyScalar(1 / ga).transformDirection(chest);
    u.gimbalPivotL.value.copy(pivL).applyMatrix4(chest);
    u.gimbalPivotR.value.copy(pivR).applyMatrix4(chest);
    const fuel = clamp8(jet.fuel ?? 1, 0, 1);
    u.fuel.value = fuel;
    state.lowFuel += ((fuel < tune.lowFuel ? 1 : 0) - state.lowFuel) * ease2(10, dt);
    u.lowFuel.value = state.lowFuel;
    if (frame2.events) {
      for (const e of frame2.events) if (e.type === "trick" || e.type === "combo") state.edgeFlash = 1;
    }
    state.edgeFlash = Math.max(0, state.edgeFlash - dt * 1.6);
    const [e0, e1, e2, e3] = tune.edge;
    u.edgeLevel.value = e0 + e1 * smooth4(tune.edgeSpeed[0], tune.edgeSpeed[1], r.speed) + e2 * state.edgeFlash * state.edgeFlash + e3 * Math.abs(r.carve || 0) + (r.grounded ? 0 : 0.35);
    u.headForward.value.copy(headFwdL).transformDirection(_m4.fromArray(bones, JOINT_INDEX.Head * 16));
    state.first = false;
  }
  function shiftX(dx) {
    state.tip.x += dx;
  }
  return { state, tune, update, shiftX, reset() {
    state.first = true;
    state.haveTip = false;
    state.heat = 0;
    state.edgeFlash = 0;
  } };
}
var MOTION_TUNE, MASS, PACK_MASS, _v, _w, _a2, _m4, clamp8, smooth4, ease2;
var init_motion = __esm({
  "src/rider/motion.js"() {
    init_joints();
    MOTION_TUNE = {
      breeze: 1.4,
      // m/s of ambient wind when he stands still (its direction wanders)
      scarfFull: 9,
      // m/s of apparent wind at which the scarf streams fully
      scarfSpring: [70, 9],
      // stiffness, damping of the stream direction
      scarfAft: 0.33,
      // the tail always points at least this much behind him (share of a unit vector)
      flutter: [4e-3, 0.028],
      // m of flap at the tip: standing, at full stream
      flutterRate: [4.5, 1.15, 34],
      // rad/s base, + per m/s of wind, cap
      packClear: 0.035,
      // m the scarf keeps above the pods
      whipSpring: [420, 7.5],
      // antenna tip stiffness, damping (about 3.3 Hz, rings for half a second)
      whipWind: 28e-4,
      // m of steady bend per m/s of apparent wind
      whipAccel: 60,
      // m/s^2: mount accelerations above this are treated as cuts, not forces
      whipMax: 0.13,
      rattle: 22e-4,
      // m of pack shake at full thrust
      heatRise: 9,
      heatFall: 1,
      // 1/s toward thrust, and seconds to cool from white to ember
      edge: [0.55, 1.7, 2.4, 0.45],
      // board edge glow: base, + at full speed, + on a trick (decays), + at full carve
      edgeSpeed: [6, 26],
      lowFuel: 0.15,
      gimbalMax: 15,
      // degrees the nozzle bells may swing toward the line through the centre of mass
      gimbalRate: 7
      // 1/s
    };
    MASS = [
      ["Head", "Neck", 0.08],
      ["Chest", "Spine1", 0.3],
      ["Hip", "Spine1", 0.14],
      ["Arm_Upper.L", "Arm_Lower.L", 0.025],
      ["Arm_Lower.L", "Hand.L", 0.02],
      ["Arm_Upper.R", "Arm_Lower.R", 0.025],
      ["Arm_Lower.R", "Hand.R", 0.02],
      ["Leg_Upper.L", "Leg_Lower.L", 0.085],
      ["Leg_Lower.L", "Leg_IK.L", 0.055],
      ["Leg_Upper.R", "Leg_Lower.R", 0.085],
      ["Leg_Lower.R", "Leg_IK.R", 0.055],
      ["Deck", "Deck", 0.06]
    ].map(([a, b, share]) => [JOINT_INDEX[a] * 16, JOINT_INDEX[b] * 16, share]);
    PACK_MASS = 0.05;
    _v = new Vector3();
    _w = new Vector3();
    _a2 = new Vector3();
    _m4 = new Matrix4();
    clamp8 = (v, a, b) => v < a ? a : v > b ? b : v;
    smooth4 = (a, b, v) => {
      const t = clamp8((v - a) / (b - a), 0, 1);
      return t * t * (3 - 2 * t);
    };
    ease2 = (rate, dt) => 1 - Math.exp(-rate * dt);
  }
});

// src/rider/material.js
function createRiderUniforms(palette) {
  const col2 = (name, fallback) => new Vector3(...palette[name] && palette[name].linear || fallback);
  return {
    pivot: uniform(new Vector3()),
    // bend pivot: the rider's position, flat space
    camFlat: uniform(new Vector3()),
    // the camera in the rider's flat frame
    time: uniform(0),
    // ink
    pxWorld: uniform(12e-4),
    // world metres per CSS pixel at 1 m from the camera
    inkPx: uniform(1.45),
    // line width, CSS pixels, at full ink weight
    inkNear: uniform(3),
    inkFar: uniform(40),
    // the width holds on screen between these distances (m)
    inkPush: uniform(1.2),
    // how far (in line widths) the hull sits back from its surface
    inkDetail: uniform(new Vector2(9, 30)),
    // distance over which lines with weight < 1 fade out
    inkTint: uniform(new Vector3(0.012, 0.016, 0.034)),
    // light
    bandMid: uniform(0.62),
    // brightness of the middle band (lit but not facing the sun)
    bandSplit: uniform(0.5),
    // N.L where the top band starts
    wrap: uniform(0.04),
    // moves the terminator past 90 degrees
    selfShadow: uniform(1),
    // 0..1 strength of the rider's own shadow map
    rimWidth: uniform(0.36),
    rimStrength: uniform(0.55),
    rimBack: uniform(1.4),
    rimBackWidth: uniform(0.14),
    ambient: uniform(1),
    key: uniform(0.7),
    // share of the direct sun he takes (plates facing a low sun would match the snow otherwise)
    litAmbient: uniform(0.5),
    // share of the fill that stays on sunlit faces
    fill: uniform(0.2),
    // shade never falls below this share of the sun's own brightness (he is backlit in the main view)
    fillTint: uniform(new Vector3(0.72, 0.9, 1.3)),
    // emissive
    visor: uniform(col2("visor", [0.16, 0.81, 1])),
    visorLevel: uniform(3.6),
    gauge: uniform(col2("gauge", [1, 0.55, 0.05])),
    gaugeLevel: uniform(3),
    nozzle: uniform(col2("nozzle", [1, 0.23, 0.025])),
    nozzleLevel: uniform(7),
    edge: uniform(col2("edge", [0.26, 0.92, 1])),
    edgeLevel: uniform(0.7),
    fuel: uniform(1),
    lowFuel: uniform(0),
    heat: uniform(0),
    helmetGlow: uniform(0.55),
    headForward: uniform(new Vector3(0, 0, 1)),
    // secondary motion (world space, written by rider/motion.js)
    scarfKnot: uniform(new Vector3()),
    scarfAxis: uniform(new Vector3(0, 1, 0)),
    scarfAngle: uniform(0),
    scarfSide: uniform(new Vector3(1, 0, 0)),
    scarfLift: uniform(new Vector3(0, 1, 0)),
    scarfFlutter: uniform(new Vector3(0.012, 0, 0)),
    // x amplitude (m at the tip), y phase (radians, grows with speed), z second phase
    packPlane: uniform(new Vector4(0, 1, 0, -1e3)),
    // plane above the jetpack: n.xyz, -n.p0; the scarf stays above it
    packBack: uniform(new Vector4(0, 0, -1, 0)),
    // chest "back" direction and offset: the plane only acts behind him
    whip: uniform(new Vector3()),
    rattle: uniform(new Vector3()),
    // nozzle gimbal: both bells turn by the same rotation about their own pivots (world space)
    gimbalPivotL: uniform(new Vector3()),
    gimbalPivotR: uniform(new Vector3()),
    gimbalAxis: uniform(new Vector3(1, 0, 0)),
    gimbalAngle: uniform(0),
    // the rider's own shadow map (rider/shadow.js); w of params = 1 when live
    selfMatrix: uniform(new Matrix4()),
    selfParams: uniform(new Vector4(1 / 512, 4e-3, 0, 0))
  };
}
function movedPosition(u) {
  return Fn(() => {
    const p = positionLocal.toVar();
    const fx = attribute("fx", "vec4");
    const w = attribute("color", "vec4").a;
    const rel = p.sub(u.scarfKnot);
    const bent = rodrigues(rel, u.scarfAxis, u.scarfAngle.mul(w));
    const along2 = length(rel);
    const wave = sin(along2.mul(26).sub(u.scarfFlutter.y)).mul(0.7).add(sin(along2.mul(41).sub(u.scarfFlutter.z)).mul(0.3));
    const wave2 = cos(along2.mul(19).sub(u.scarfFlutter.y.mul(0.83)));
    const amp = u.scarfFlutter.x.mul(w).mul(w);
    const scarf = u.scarfKnot.add(bent).add(u.scarfSide.mul(wave.mul(amp))).add(u.scarfLift.mul(wave2.mul(amp).mul(0.6))).toVar();
    const under = u.packPlane.w.add(dot(scarf, u.packPlane.xyz)).negate().max(0);
    const behind = smoothstep2(float(0.04), float(0.12), dot(scarf, u.packBack.xyz).add(u.packBack.w));
    scarf.addAssign(u.packPlane.xyz.mul(under.mul(behind)));
    p.assign(mix(p, scarf, step(1e-3, w)));
    const isBell = step(1.5, fx.z), isRight = step(3.5, fx.z);
    const bellW = fx.z.sub(2).sub(isRight.mul(2)).clamp(0, 1).mul(isBell);
    const pivot = mix(u.gimbalPivotL, u.gimbalPivotR, isRight);
    p.assign(pivot.add(rodrigues(p.sub(pivot), u.gimbalAxis, u.gimbalAngle.mul(bellW))));
    p.addAssign(u.whip.mul(fx.y.mul(fx.y)));
    p.addAssign(u.rattle.mul(fx.z.min(1)));
    return p;
  })();
}
function selfShadow(u, map, p, n, L2) {
  const off = p.add(n.mul(0.012)).add(L2.mul(0.018));
  const c = u.selfMatrix.mul(vec4(off, 1)).xyz;
  const st = vec2(c.x, c.y.oneMinus());
  const r = u.selfParams.y;
  const tap = (x, y) => map.sample(st.add(vec2(x, y).mul(r))).compare(c.z.sub(u.selfParams.z));
  const lit = tap(0.4, 0.9).add(tap(-0.9, 0.4)).add(tap(-0.4, -0.9)).add(tap(0.9, -0.4)).mul(0.25);
  const inside = step(2e-3, min(min(st.x, st.x.oneMinus()), min(st.y, st.y.oneMinus()))).mul(u.selfParams.w).mul(u.selfShadow);
  return mix(float(1), lit, inside);
}
function createToonMaterial(u, opts = {}) {
  const m = new MeshBasicNodeMaterial({ fog: false });
  m.name = opts.board ? "frostburn.board" : "frostburn.drifter";
  m.positionNode = movedPosition(u);
  m.vertexNode = clipOf(bendRigidPoint(positionWorld, u.pivot));
  m.colorNode = Fn(() => {
    const vc = attribute("color", "vec4"), uv0 = attribute("uv", "vec2"), uv1 = attribute("uv1", "vec2"), fx = attribute("fx", "vec4");
    const id = int(uv1.x.mul(255).add(0.5)).clamp(0, 6);
    const kind = fx.x;
    const albedo = vc.rgb;
    const p = positionWorld;
    const n = normalize2(normalWorld).toVar();
    const V = normalize2(u.camFlat.sub(p));
    const L2 = sunDir(p);
    const sun = sunLight(p);
    let vis = sunVisibility(p).mul(dynamicShadow(p.add(L2.mul(2.2))));
    if (opts.shadowMap) vis = vis.mul(selfShadow(u, opts.shadowMap, p, n, L2));
    vis = vis.toVar();
    const ndl = dot(n, L2);
    const soft = uniformArray(BAND_SOFT).element(id);
    const e = max(fwidth(ndl).mul(0.9), soft);
    const t1 = u.wrap.negate();
    const s1 = smoothstep2(t1.sub(e), t1.add(e), ndl);
    const s2 = smoothstep2(u.bandSplit.sub(e), u.bandSplit.add(e), ndl);
    const band = s1.mul(mix(u.bandMid, float(1), s2));
    const lit = band.mul(vis).toVar();
    const ndv0 = dot(n, V).clamp(0, 1);
    const amb = skyAmbient(p, normalize2(n.add(vec3(0, 0.35, 0)))).mul(u.ambient);
    const shadeTint = uniformArray(SHADE_TINT.map((c) => new Vector3(...c))).element(id);
    const sunLum = dot(sun, vec3(0.2126, 0.7152, 0.0722));
    const floor2 = u.fillTint.mul(sunLum).mul(u.fill).mul(ndv0.mul(0.5).add(0.5));
    const shade = amb.mul(shadeTint).add(floor2);
    const col2 = albedo.mul(sun).mul(lit).mul(u.key).add(albedo.mul(mix(shade, amb.mul(u.litAmbient), lit))).toVar();
    const ndv = ndv0;
    const H = normalize2(L2.add(V));
    const T2 = normalize2(cross(n, vec3(0.03, 1, 0.02)));
    const B4 = cross(n, T2);
    const ndh = dot(n, H).max(1e-3);
    const tight = uniformArray(SPEC_TIGHT).element(id), longw = uniformArray(SPEC_LONG).element(id);
    const hT = dot(H, T2).div(tight), hB = dot(H, B4).div(longw);
    const lobe = exp(hT.mul(hT).add(hB.mul(hB)).div(ndh.mul(ndh)).negate());
    const fwl = fwidth(lobe).mul(0.8).clamp(0.02, 0.3);
    const specStrength = uniformArray(SPEC_STRENGTH).element(id);
    const spec = smoothstep2(float(0.5).sub(fwl), float(0.5).add(fwl), lobe).mul(specStrength).mul(s1).mul(vis);
    col2.addAssign(sun.mul(spec).mul(mix(albedo, vec3(1), 0.55)).mul(0.5));
    const env = uniformArray(ENV).element(id);
    const rdir = reflect(V.negate(), n);
    const mirror = skyAmbient(p, vec3(rdir.x.mul(0.4), smoothstep2(float(-0.12), float(0.12), rdir.y).mul(2).sub(1), rdir.z.mul(0.4)).normalize());
    const fres = ndv.oneMinus();
    col2.addAssign(mirror.mul(mix(albedo, vec3(1), 0.3)).mul(env).mul(fres.mul(fres).mul(0.8).add(0.2)));
    const rimK = uniformArray(RIM2).element(id);
    const fwr = fwidth(fres).clamp(0.01, 0.2);
    const rimEdge = u.rimWidth.oneMinus();
    const rim = smoothstep2(rimEdge.sub(fwr), rimEdge.add(fwr), fres);
    const occ = specularOcclusion(terrainAO(p), ndv, float(0.4));
    const sunSide = smoothstep2(float(-0.45), float(0.1), ndl);
    const into = dot(V, L2).negate().max(0);
    const rimBack = smoothstep2(rimEdge.sub(u.rimBackWidth.mul(into)).sub(fwr), rimEdge.sub(u.rimBackWidth.mul(into)).add(fwr), fres);
    col2.addAssign(sun.mul(rimBack).mul(sunSide).mul(vis).mul(occ).mul(rimK).mul(u.rimStrength.mul(into.mul(u.rimBack).add(1))).mul(mix(albedo, vec3(1), 0.65)));
    col2.addAssign(skyColour(p).mul(rim).mul(lit.oneMinus()).mul(rimK).mul(0.22).mul(mix(albedo, vec3(1), 0.5)));
    const spill = pow(fres, 2.2).mul(smoothstep2(float(-0.55), float(0.2), dot(n, u.headForward))).mul(fx.w);
    col2.addAssign(u.visor.mul(spill).mul(u.helmetGlow).mul(u.visorLevel).mul(0.3).div(exposure.max(0.05)));
    const mask = uv0.y;
    const isKind = (k) => step(k - 0.5, kind).mul(step(kind, k + 0.5));
    const pulse = sin(u.time.mul(2.3)).mul(0.06).add(1);
    const glass = u.visor.mul(u.visorLevel).mul(pulse).mul(ndv.mul(0.45).add(0.55));
    const order = uv1.y;
    const fill2 = clamp2(u.fuel.sub(order.sub(0.2)).mul(5), 0, 1);
    const flash = sin(u.time.mul(13)).mul(0.5).add(0.5);
    const cellOn = mix(u.gauge, vec3(1, 0.06, 0.03), u.lowFuel).mul(u.gaugeLevel).mul(mix(float(1), flash.mul(0.85).add(0.15), u.lowFuel));
    const cellOff = mix(u.gauge.mul(0.035), vec3(0.5, 0.02, 0.01).mul(flash), u.lowFuel.mul(0.6));
    const cell = mix(cellOff, cellOn, fill2);
    const heat = u.heat;
    const nozzle = mix(u.nozzle.mul(0.1), mix(u.nozzle, vec3(1, 0.62, 0.2), heat).mul(u.nozzleLevel), heat.mul(heat)).mul(mask);
    const lamp = mix(u.gauge, vec3(1, 0.06, 0.03), u.lowFuel).mul(1.9).mul(mix(float(1), flash, u.lowFuel));
    const edge = u.edge.mul(u.edgeLevel);
    const glow = glass.mul(isKind(KIND.visor)).add(cell.mul(isKind(KIND.gauge))).add(nozzle.mul(isKind(KIND.nozzle))).add(lamp.mul(isKind(KIND.lamp))).add(edge.mul(isKind(KIND.edge)));
    const lightUp = step(0.5, kind).mul(mix(mask, float(1), isKind(KIND.gauge)));
    col2.assign(mix(col2, glow.div(exposure.max(0.05)), lightUp));
    col2.addAssign(mirror.mul(isKind(KIND.visor)).mul(fres.mul(fres)).mul(0.9));
    return haze(col2, p);
  })();
  return m;
}
function createInkMaterial(u, opts = {}) {
  const m = new MeshBasicNodeMaterial({ fog: false, side: BackSide });
  m.name = opts.board ? "frostburn.board.ink" : "frostburn.drifter.ink";
  const moved = movedPosition(u);
  m.positionNode = Fn(() => {
    const p = moved.toVar();
    const ink = attribute("uv", "vec2").x;
    const toCam = u.camFlat.sub(p);
    const dist = length(toCam);
    const detail = mix(float(1), smoothstep2(float(0.5), float(0.98), ink), smoothstep2(u.inkDetail.x, u.inkDetail.y, dist));
    const width = clamp2(dist, u.inkNear, u.inkFar).mul(u.pxWorld).mul(u.inkPx).mul(ink).mul(detail).mul(float(opts.scale ?? 1));
    return p.add(skinnedNormal().mul(width)).sub(toCam.div(dist.max(1e-3)).mul(width).mul(u.inkPush));
  })();
  m.vertexNode = clipOf(bendRigidPoint(positionWorld, u.pivot));
  m.colorNode = Fn(() => {
    const vc = attribute("color", "vec4"), fx = attribute("fx", "vec4");
    const p = positionWorld;
    const em = step(0.5, fx.x).mul(attribute("uv", "vec2").y);
    const lightLevel = skyAmbient(p, vec3(0, 1, 0)).add(sunLight(p).mul(sunVisibility(p)).mul(0.22));
    const ink = vc.rgb.mul(0.2).add(u.inkTint).mul(lightLevel).mul(1.35);
    const lit = mix(ink, vc.rgb.mul(0.6).div(exposure.max(0.05)), em);
    return haze(lit, p);
  })();
  return m;
}
function createDepthMaterial(u) {
  const m = new MeshBasicNodeMaterial({ fog: false });
  m.name = "frostburn.drifter.depth";
  m.positionNode = movedPosition(u);
  m.colorNode = vec4(0, 0, 0, 1);
  m.blending = NoBlending;
  return m;
}
function createContactMaterial(u, strength, shape) {
  const m = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false });
  m.name = "frostburn.rider.contact";
  m.vertexNode = clipOf(bendRigidPoint(positionWorld, u.pivot));
  m.colorNode = Fn(() => {
    const st = attribute("uv", "vec2").sub(0.5).mul(2);
    const d = length(max(abs(st).sub(shape), 0).div(vec2(1).sub(shape)));
    const core = smoothstep2(float(1), float(0), d);
    const a = core.mul(core).mul(strength);
    const p = positionWorld;
    return vec4(haze(skyAmbient(p, vec3(0, 1, 0)).mul(vec3(0.1, 0.13, 0.22)), p), a);
  })();
  m.polygonOffset = true;
  m.polygonOffsetFactor = -2;
  m.polygonOffsetUnits = -2;
  return m;
}
var KIND, SPEC_STRENGTH, SPEC_TIGHT, SPEC_LONG, ENV, BAND_SOFT, RIM2, SHADE_TINT, rodrigues, clipOf, skinnedNormal;
var init_material = __esm({
  "src/rider/material.js"() {
    init_light();
    init_bend();
    KIND = { none: 0, visor: 1, gauge: 2, nozzle: 3, lamp: 4, edge: 5 };
    SPEC_STRENGTH = /*   */
    [0, 0.9, 0.22, 1, 0.1, 0.55, 0.35];
    SPEC_TIGHT = /*      */
    [0.5, 0.075, 0.3, 0.05, 0.4, 0.1, 0.14];
    SPEC_LONG = /*       */
    [0.5, 0.34, 0.4, 0.12, 0.5, 0.5, 0.5];
    ENV = /*             */
    [0, 0.55, 0.08, 0.9, 0.05, 0.3, 0.2];
    BAND_SOFT = /*       */
    [0.05, 0.012, 0.03, 0.01, 0.03, 0.012, 0.012];
    RIM2 = /*             */
    [0.35, 1, 0.5, 1, 0.3, 0.8, 0.5];
    SHADE_TINT = [
      [0.8, 0.92, 1.25],
      // cloth: shade goes blue
      [0.74, 0.86, 1.18],
      // metal: cold shade
      [1.12, 0.9, 0.86],
      // leather: warm shade
      [0.8, 0.95, 1.2],
      [0.85, 0.92, 1.15],
      [0.85, 0.95, 1.15],
      [0.85, 0.95, 1.15]
    ];
    rodrigues = (v, axis, angle) => {
      const c = cos(angle), s = sin(angle);
      return v.mul(c).add(cross(axis, v).mul(s)).add(axis.mul(dot(axis, v)).mul(c.oneMinus()));
    };
    clipOf = (q) => cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(q, 1));
    skinnedNormal = () => normalize2(normalLocal);
  }
});

// src/rider/index.js
var rider_exports = {};
__export(rider_exports, {
  MOTION_TUNE: () => MOTION_TUNE,
  POSE_TUNE: () => POSE_TUNE,
  RIDER_DEFAULTS: () => RIDER_DEFAULTS,
  initRider: () => initRider
});
async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`[rider] ${url}: ${res.status}`);
  return res.arrayBuffer();
}
function floats2(acc) {
  if (acc.array instanceof Float32Array) return acc.array;
  const out = new Float32Array(acc.array.length);
  const k = acc.normalized ? 1 / (acc.array instanceof Uint8Array ? 255 : acc.array instanceof Uint16Array ? 65535 : 1) : 1;
  for (let i = 0; i < out.length; i++) out[i] = acc.array[i] * k;
  return out;
}
function classify(mesh, spec, isBoard) {
  const a = mesh.attributes, n = a.POSITION.count;
  const P2 = a.POSITION.array, C = floats2(a.COLOR_0), U1 = floats2(a.TEXCOORD_1), JI = a.JOINTS_0.array, W = floats2(a.WEIGHTS_0);
  const fx = new Float32Array(n * 4);
  const chest = JOINT_INDEX.Chest, head = JOINT_INDEX.Head;
  const dominant = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0;
    for (let k = 1; k < 4; k++) if (W[i * 4 + k] > W[i * 4 + best]) best = k;
    dominant[i] = JI[i * 4 + best];
    const id = Math.round(U1[i * 2] * 255);
    if (id === 3) {
      const r = C[i * 4], g = C[i * 4 + 1], b = C[i * 4 + 2];
      let kind;
      if (isBoard) kind = KIND.edge;
      else if (U1[i * 2 + 1] > 0.01) kind = KIND.gauge;
      else if (b > r) kind = KIND.visor;
      else kind = g > r * 0.4 ? KIND.lamp : KIND.nozzle;
      fx[i * 4] = kind;
    }
  }
  const anchors = { scarfKnot: new Vector3(0, 1.15, -0.1), scarfTip: new Vector3(-0.1, 1.15, -0.4), antennaTip: new Vector3(0.28, 1.42, -0.27), packTop: 1.096, packFront: -0.13 };
  const stats = { verts: n, kinds: [0, 0, 0, 0, 0, 0], antenna: 0, pack: 0, bells: 0, helmet: 0, scarf: 0 };
  if (!isBoard) {
    const podTop = spec.nozzles && spec.nozzles.L && spec.nozzles.L.model_pod_top || [0.131, 1.096, -0.25];
    anchors.packTop = podTop[1];
    let sy = 0, sx = 0, sz = 0, syy = 0, sxy = 0, szy = 0, m = 0, tip = -1e9;
    for (let i = 0; i < n; i++) {
      const y = P2[i * 3 + 1];
      if (dominant[i] !== chest || C[i * 4 + 3] > 1e-3 || P2[i * 3 + 2] > -0.2 || y < podTop[1] + 0.13) continue;
      sy += y;
      sx += P2[i * 3];
      sz += P2[i * 3 + 2];
      syy += y * y;
      sxy += P2[i * 3] * y;
      szy += P2[i * 3 + 2] * y;
      m++;
      if (y > tip) tip = y;
    }
    if (m > 8) {
      const den = m * syy - sy * sy || 1, kx2 = (m * sxy - sx * sy) / den, kz = (m * szy - sz * sy) / den, x0 = (sx - kx2 * sy) / m, z0 = (sz - kz * sy) / m;
      let base = tip;
      const near = (i) => dominant[i] === chest && C[i * 4 + 3] <= 1e-3 && Math.hypot(P2[i * 3] - (x0 + kx2 * P2[i * 3 + 1]), P2[i * 3 + 2] - (z0 + kz * P2[i * 3 + 1])) < 0.035 && P2[i * 3 + 1] > podTop[1] - 0.07;
      for (let i = 0; i < n; i++) if (near(i) && P2[i * 3 + 1] < base) base = P2[i * 3 + 1];
      let tx = 0, ty = 0, tz = 0, tn2 = 0;
      for (let i = 0; i < n; i++) {
        if (!near(i)) continue;
        const w = clamp9((P2[i * 3 + 1] - base) / (tip - base), 0, 1);
        fx[i * 4 + 1] = w;
        stats.antenna++;
        if (w > 0.9) {
          tx += P2[i * 3];
          ty += P2[i * 3 + 1];
          tz += P2[i * 3 + 2];
          tn2++;
        }
      }
      if (tn2) anchors.antennaTip.set(tx / tn2, ty / tn2, tz / tn2);
    }
    for (let i = 0; i < n; i++) {
      if (dominant[i] === chest && C[i * 4 + 3] <= 1e-3 && P2[i * 3 + 2] < -0.13) {
        fx[i * 4 + 2] = 1;
        stats.pack++;
      }
      if (dominant[i] === head) {
        fx[i * 4 + 3] = 1;
        stats.helmet++;
      }
    }
    const parent = new Int32Array(n);
    for (let i = 0; i < n; i++) parent[i] = i;
    const find = (i) => {
      while (parent[i] !== i) {
        parent[i] = parent[parent[i]];
        i = parent[i];
      }
      return i;
    };
    const join = (p, q) => {
      p = find(p);
      q = find(q);
      if (p !== q) parent[p] = q;
    };
    const idx2 = mesh.index;
    for (let i = 0; i < idx2.length; i += 3) {
      join(idx2[i], idx2[i + 1]);
      join(idx2[i], idx2[i + 2]);
    }
    const welded = /* @__PURE__ */ new Map();
    for (let i = 0; i < n; i++) {
      if (fx[i * 4 + 2] < 0.5) continue;
      const key2 = `${Math.round(P2[i * 3] * 5e3)},${Math.round(P2[i * 3 + 1] * 5e3)},${Math.round(P2[i * 3 + 2] * 5e3)}`;
      const other = welded.get(key2);
      if (other === void 0) welded.set(key2, i);
      else join(i, other);
    }
    const comps = /* @__PURE__ */ new Map();
    for (let i = 0; i < n; i++) {
      if (fx[i * 4 + 2] < 0.5) continue;
      const r = find(i);
      let c = comps.get(r);
      if (!c) comps.set(r, c = { lo: [1e9, 1e9, 1e9], hi: [-1e9, -1e9, -1e9], verts: [] });
      c.verts.push(i);
      for (let k2 = 0; k2 < 3; k2++) {
        c.lo[k2] = Math.min(c.lo[k2], P2[i * 3 + k2]);
        c.hi[k2] = Math.max(c.hi[k2], P2[i * 3 + k2]);
      }
    }
    const restChest = new Matrix4().fromArray(mesh.rest, chest * 16);
    ["L", "R"].forEach((side, sIndex) => {
      const nz = spec.nozzles && spec.nozzles[side];
      if (!nz || !nz.gimbal_pivot) return;
      const pivot = new Vector3().fromArray(nz.gimbal_pivot).applyMatrix4(restChest);
      const dir = new Vector3().fromArray(nz.direction).transformDirection(restChest);
      const along2 = (x, y, z) => (x - pivot.x) * dir.x + (y - pivot.y) * dir.y + (z - pivot.z) * dir.z;
      for (const c of comps.values()) {
        const cx = (c.lo[0] + c.hi[0]) / 2, cy = (c.lo[1] + c.hi[1]) / 2, cz = (c.lo[2] + c.hi[2]) / 2, t2 = along2(cx, cy, cz);
        const radial = Math.hypot(cx - pivot.x - dir.x * t2, cy - pivot.y - dir.y * t2, cz - pivot.z - dir.z * t2);
        let top = 1e9;
        for (const i of c.verts) top = Math.min(top, along2(P2[i * 3], P2[i * 3 + 1], P2[i * 3 + 2]));
        if (radial > 0.09 || top < -0.062 || t2 < -0.02 || t2 > 0.2) continue;
        const thin = Math.min(c.hi[0] - c.lo[0], c.hi[2] - c.lo[2]) < 0.05 && c.hi[1] - c.lo[1] > 0.07;
        for (const i of c.verts) {
          const w = thin ? clamp9((along2(P2[i * 3], P2[i * 3 + 1], P2[i * 3 + 2]) + 0.035) / 0.08, 0, 1) : 1;
          fx[i * 4 + 2] = 2 + sIndex * 2 + w;
          stats.bells++;
        }
      }
    });
    const k = new Vector3(), t = new Vector3();
    let kn = 0, tn = 0;
    for (let i = 0; i < n; i++) {
      const w = C[i * 4 + 3];
      if (w <= 1e-3) continue;
      stats.scarf++;
      if (w < 0.14) {
        k.x += P2[i * 3];
        k.y += P2[i * 3 + 1];
        k.z += P2[i * 3 + 2];
        kn++;
      }
      if (w > 0.85) {
        t.x += P2[i * 3];
        t.y += P2[i * 3 + 1];
        t.z += P2[i * 3 + 2];
        tn++;
      }
    }
    if (kn && tn) {
      anchors.scarfKnot.copy(k.multiplyScalar(1 / kn));
      anchors.scarfTip.copy(t.multiplyScalar(1 / tn));
    }
  }
  for (let i = 0; i < n; i++) stats.kinds[fx[i * 4]]++;
  return { fx, anchors, stats };
}
function buildGeometry(mesh, fx, rigidJoint = -1) {
  const a = mesh.attributes;
  const g = new BufferGeometry();
  g.setAttribute("position", new BufferAttribute(a.POSITION.array, 3));
  g.setAttribute("normal", new BufferAttribute(a.NORMAL.array, 3));
  g.setAttribute("color", new BufferAttribute(floats2(a.COLOR_0), 4));
  g.setAttribute("uv", new BufferAttribute(floats2(a.TEXCOORD_0), 2));
  g.setAttribute("uv1", new BufferAttribute(floats2(a.TEXCOORD_1), 2));
  const skinIndex = new Uint16Array(a.JOINTS_0.array), skinWeight = Float32Array.from(floats2(a.WEIGHTS_0));
  if (rigidJoint >= 0) {
    for (let i = 0; i < skinIndex.length; i += 4) {
      skinIndex[i] = rigidJoint;
      skinIndex[i + 1] = skinIndex[i + 2] = skinIndex[i + 3] = 0;
      skinWeight[i] = 1;
      skinWeight[i + 1] = skinWeight[i + 2] = skinWeight[i + 3] = 0;
    }
  }
  g.setAttribute("skinIndex", new BufferAttribute(skinIndex, 4));
  g.setAttribute("skinWeight", new BufferAttribute(skinWeight, 4));
  g.setAttribute("fx", new BufferAttribute(fx, 4));
  g.setIndex(new BufferAttribute(mesh.index, 1));
  g.boundingSphere = new Sphere(new Vector3(0, 0.9, 0), 2);
  const hull = new BufferGeometry();
  for (const name of ["position", "color", "uv", "uv1", "skinIndex", "skinWeight", "fx"]) hull.setAttribute(name, g.getAttribute(name));
  hull.setAttribute("normal", new BufferAttribute((a._SMOOTHNORMAL || a.NORMAL).array, 3));
  hull.setIndex(g.getIndex());
  hull.boundingSphere = g.boundingSphere;
  return { geometry: g, hull };
}
async function initRider(stage, world = null, opts = {}) {
  const cfg = { ...RIDER_DEFAULTS, ...opts };
  const { renderer, scene } = stage;
  const viewSize = new Vector2();
  const [spec, bodyBuf, boardBuf] = await Promise.all([
    fetch(cfg.base + "drifter.json").then((r) => {
      if (!r.ok) throw new Error(`[rider] drifter.json: ${r.status}`);
      return r.json();
    }),
    fetchBuffer(cfg.base + "drifter.glb"),
    fetchBuffer(cfg.base + "board.glb")
  ]);
  const bodySrc = readSkinnedMesh(bodyBuf), boardSrc = readSkinnedMesh(boardBuf);
  for (const src of [bodySrc, boardSrc]) {
    if (src.joints.length !== JOINTS.length || src.joints.some((name, i) => name !== JOINTS[i])) throw new Error(`[rider] ${src.name}: skin joints do not match core/joints.js`);
  }
  const bones = JOINTS.map((name) => {
    const b = new Bone();
    b.name = name;
    b.matrixAutoUpdate = false;
    b.matrixWorldAutoUpdate = false;
    return b;
  });
  const inverses = JOINTS.map((_, j) => new Matrix4().fromArray(bodySrc.inverseBind, j * 16));
  const skeleton = new Skeleton(bones, inverses);
  const rest = bodySrc.rest;
  const u = createRiderUniforms(spec.palette || {});
  const bodyInfo = classify(bodySrc, spec, false), boardInfo = classify(boardSrc, spec, true);
  const bodyGeo = buildGeometry(bodySrc, bodyInfo.fx), boardGeo = buildGeometry(boardSrc, boardInfo.fx, JOINT_INDEX.Deck);
  const pose = createPose(spec, rest);
  Object.assign(pose.tune, cfg.pose || {});
  const motion2 = createMotion(spec, bodyInfo.anchors, rest);
  Object.assign(motion2.tune, cfg.motion || {});
  let self2 = null;
  if (cfg.selfShadow) {
    try {
      const size = cfg.selfShadowSize;
      const depthTexture = new DepthTexture(size, size);
      depthTexture.compareFunction = LessEqualCompare;
      depthTexture.magFilter = depthTexture.minFilter = LinearFilter;
      const target = new RenderTarget(size, size, { depthBuffer: true, depthTexture, samples: 0 });
      target.texture.name = "frostburn.rider.selfShadow";
      const camera = new OrthographicCamera(-1, 1, 1, -1, 0.5, 8);
      camera.coordinateSystem = WebGPUCoordinateSystem;
      camera.up.set(1, 0, 0);
      self2 = { size, depthTexture, target, camera, scene: new Scene(), node: texture(depthTexture), extent: 1.45, range: 8, state: void 0, material: createDepthMaterial(u) };
    } catch (e) {
      console.warn("[rider] no self shadow map", e);
      self2 = null;
    }
  }
  const group = new Group();
  group.name = "frostburn.rider";
  const meshes = {};
  const make = (name, geometry, material, parent = group) => {
    const mesh = new SkinnedMesh(geometry, material);
    mesh.name = name;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.bind(skeleton, new Matrix4());
    parent.add(mesh);
    meshes[name] = mesh;
    return mesh;
  };
  const bodyMat = createToonMaterial(u, { shadowMap: self2 && self2.node, board: false });
  const boardMat = createToonMaterial(u, { shadowMap: self2 && self2.node, board: true });
  make("body", bodyGeo.geometry, bodyMat).castShadow = cfg.castShadow;
  make("board", boardGeo.geometry, boardMat).castShadow = cfg.castShadow;
  let bodyInk = null, boardInk = null;
  if (cfg.ink) {
    bodyInk = createInkMaterial(u, { board: false });
    boardInk = createInkMaterial(u, { board: true, scale: 0.9 });
    make("bodyInk", bodyGeo.hull, bodyInk);
    make("boardInk", boardGeo.hull, boardInk);
  }
  if (self2) {
    make("bodyDepth", bodyGeo.geometry, self2.material, self2.scene);
    make("boardDepth", boardGeo.geometry, self2.material, self2.scene);
  }
  let contact = null;
  if (cfg.contact) {
    const SX = 12, SZ = 4;
    const geo = new PlaneGeometry(1, 1, SX, SZ);
    const level = uniform(cfg.contactStrength);
    const material = createContactMaterial(u, level, vec2(0.52, 0.3));
    const mesh = new Mesh(geo, material);
    mesh.name = "frostburn.rider.contact";
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 1;
    geo.boundingSphere = new Sphere(new Vector3(), 3);
    group.add(mesh);
    contact = { mesh, geo, SX, SZ, uv: geo.attributes.uv.array.slice(), material, level, strength: 0 };
  }
  scene.add(group);
  const tmpMat = {}, tmpN = [0, 1, 0];
  const last = new Vector3();
  let havePrev = false, visible = true, shown = false;
  const nozzles = ["L", "R"].filter((k) => spec.nozzles && spec.nozzles[k]).map((k) => ({ name: k, joint: spec.nozzles[k].parent || "Chest", position: spec.nozzles[k].position.slice(), direction: spec.nozzles[k].direction.slice(), pivot: spec.nozzles[k].gimbal_pivot ? spec.nozzles[k].gimbal_pivot.slice() : null, radius: spec.nozzles[k].exit_radius ?? 0.064 }));
  const ground = world && world.height ? (x, z) => world.height(wrapX(x), clamp9(z, -319.5, 319.5)) : null;
  const debug2 = { override: null, freezeMotion: false, stats: { body: bodyInfo.stats, board: boardInfo.stats }, anchors: bodyInfo.anchors };
  const focus = new Vector3();
  function layContact(r, height) {
    const st = pose.state, c = contact, pos = c.geo.attributes.position, [len2, wid] = cfg.contactSize;
    c.strength = cfg.contactStrength * (1 - smooth5(0.06, 0.8, height));
    c.mesh.visible = c.strength > 4e-3;
    c.level.value = c.strength;
    if (!c.mesh.visible) return;
    const up = ground ? null : _v4.fromArray(r.up).normalize();
    const grow = 1 + clamp9(height, 0, 1) * 0.5;
    const cx = st.base.x, cz = st.base.z, cyPlane = r.position[1];
    const nx = st.nose.x, nz = st.nose.z, nl = Math.hypot(nx, nz) || 1, ax = nx / nl, az = nz / nl;
    let i = 0;
    for (let k = 0; k <= c.SZ; k++) for (let j = 0; j <= c.SX; j++, i++) {
      const s = (c.uv[i * 2] - 0.5) * len2 * grow, t = (c.uv[i * 2 + 1] - 0.5) * wid * grow;
      const x = cx + ax * s - az * t, z = cz + az * s + ax * t;
      if (ground) {
        const px2 = r.position[0], a = (x - px2) / Math.max(20, R - cyPlane), rr2 = R - ground(px2 + a * R, z) - 6e-3;
        pos.setXYZ(i, px2 + rr2 * Math.sin(a), R - rr2 * Math.cos(a), z);
      } else {
        pos.setXYZ(i, x, cyPlane - ((x - r.position[0]) * up.x + (z - r.position[2]) * up.z) / (up.y || 1) + 6e-3, z);
      }
    }
    pos.needsUpdate = true;
  }
  function renderSelfShadow() {
    if (!self2) return;
    if (!shown || !group.visible) {
      u.selfParams.value.w = 0;
      return;
    }
    const e = self2.extent, cam = self2.camera;
    _d3.set(0, R - focus.y, SUN_Z2 - focus.z).normalize();
    cam.left = -e;
    cam.right = e;
    cam.top = e;
    cam.bottom = -e;
    cam.near = 0.5;
    cam.far = self2.range;
    cam.position.copy(focus).addScaledVector(_d3, self2.range * 0.5);
    cam.lookAt(focus);
    cam.updateMatrixWorld(true);
    cam.updateProjectionMatrix();
    self2.state = RendererUtils.resetRendererAndSceneState(renderer, self2.scene, self2.state);
    renderer.setClearColor(0, 0);
    renderer.setRenderTarget(self2.target);
    renderer.render(self2.scene, cam);
    RendererUtils.restoreRendererAndSceneState(renderer, self2.scene, self2.state);
    _m5.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    u.selfMatrix.value.multiplyMatrices(_bias2, _m5);
    u.selfParams.value.set(1 / self2.size, 1.1 / self2.size, 4e-3 / (self2.range - 0.5), 1);
  }
  if (self2) {
    ensureDrawHooks(stage);
    stage.preDraw.push(renderSelfShadow);
  }
  const rider = {
    group,
    meshes,
    skeleton,
    bones,
    spec,
    uniforms: u,
    materials: { body: bodyMat, board: boardMat, bodyInk, boardInk },
    motion: motion2,
    debug: debug2,
    config: cfg,
    /** Loading only (picture.warm): draws the rider's own shadow map once, so its pipeline is built before play. */
    warm() {
      const was = shown;
      shown = true;
      try {
        renderSelfShadow();
      } finally {
        shown = was;
      }
    },
    /** The pose solver: pose.state (lean, footError, stretch, drop ...), pose.tune, pose.out (drawn joint matrices). */
    pose,
    nozzles,
    /**
     * Once per rendered frame, before stage.render (and before sky.update is fine either way).
     * Reads frame.rider, frame.jet, frame.events, frame.view, frame.time, frame.dt.
     */
    update(frame2) {
      const r = frame2.rider;
      if (!r || r.present === false || !r.bones) {
        group.visible = false;
        shown = false;
        havePrev = false;
        return;
      }
      const dt = clamp9(frame2.dt ?? 1 / 60, 0, 0.1);
      let cut = !havePrev || Math.hypot(deltaX(r.position[0], last.x), r.position[1] - last.y, r.position[2] - last.z) > 6;
      if (frame2.events) {
        for (const e of frame2.events) if (e.type === "respawn") cut = true;
      }
      if (cut) {
        pose.reset();
        motion2.reset();
      } else if (Math.abs(r.position[0] - last.x) > 512) motion2.shiftX(r.position[0] - last.x - deltaX(r.position[0], last.x));
      last.set(r.position[0], r.position[1], r.position[2]);
      havePrev = true;
      let soft = null;
      if (world && world.material) soft = world.material(wrapX(r.position[0]), clamp9(r.position[2], -319.5, 319.5), tmpMat).depth;
      const source = debug2.override ? { ...frame2, rider: { ...r, bones: debug2.override } } : frame2;
      let squeeze = null, flatNormal = null;
      if (ground) {
        squeeze = Math.max(0.35, (R - r.position[1]) / R);
        if (world.normal) {
          world.normal(wrapX(r.position[0]), clamp9(r.position[2], -319.5, 319.5), tmpN);
          flatNormal = tmpN;
        }
      }
      const out = pose.update(source, dt, soft, squeeze, flatNormal);
      for (let j = 0; j < bones.length; j++) bones[j].matrixWorld.fromArray(out, j * 16);
      skeleton.update();
      u.pivot.value.set(r.position[0], r.position[1], r.position[2]);
      rider.setView(frame2.view);
      if (!debug2.freezeMotion) motion2.update(out, frame2, dt, u);
      focus.set(r.position[0] + r.up[0] * 0.85, r.position[1] + r.up[1] * 0.85, r.position[2] + r.up[2] * 0.85);
      if (contact) {
        const gy = ground ? ground(pose.state.base.x, pose.state.base.z) : r.position[1];
        layContact(r, r.grounded ? 0 : Math.max(0, pose.state.base.y - gy));
      }
      shown = true;
      group.visible = visible;
    },
    /**
     * The camera-dependent uniforms (view vector, ink width). update() calls it with frame.view;
     * call it again yourself only if the camera changes after update() in the same frame.
     */
    setView(view) {
      if (!view || !view.matrixWorld) return;
      const m = view.matrixWorld, ox = view.originX ?? m[12], px2 = u.pivot.value.x, py2 = u.pivot.value.y;
      const a = (px2 - ox) / R, c = Math.cos(a), s = Math.sin(a), rr2 = R - py2;
      const bx = ox + rr2 * s, by = R - rr2 * c;
      const dx = m[12] - bx, dy = m[13] - by;
      u.camFlat.value.set(px2 + dx * c + dy * s, py2 - dx * s + dy * c, m[14]);
      const fov2 = (view.fov || stage.camera.fov) * (Math.PI / 180);
      const h = renderer.getSize(viewSize).y || 900;
      u.pxWorld.value = 2 * Math.tan(fov2 / 2) / h;
    },
    /** Current drawn exit of nozzle i in flat space (after every offset). outPos / outDir: arrays or Vector3s. */
    nozzleWorld(i, outPos, outDir) {
      const n = nozzles[i];
      if (!n) return false;
      _m22.fromArray(pose.out, (JOINT_INDEX[n.joint] ?? JOINT_INDEX.Chest) * 16);
      _v4.fromArray(n.position).applyMatrix4(_m22);
      _d3.fromArray(n.direction).transformDirection(_m22);
      const angle = u.gimbalAngle.value;
      if (Math.abs(angle) > 1e-5 && n.pivot) {
        const pivot = _p.fromArray(n.pivot).applyMatrix4(_m22);
        _v4.sub(pivot).applyAxisAngle(u.gimbalAxis.value, angle).add(pivot);
        _d3.applyAxisAngle(u.gimbalAxis.value, angle);
      }
      _v4.add(u.rattle.value);
      if (outPos) {
        if (outPos.isVector3) outPos.copy(_v4);
        else {
          outPos[0] = _v4.x;
          outPos[1] = _v4.y;
          outPos[2] = _v4.z;
        }
      }
      if (outDir) {
        if (outDir.isVector3) outDir.copy(_d3);
        else {
          outDir[0] = _d3.x;
          outDir[1] = _d3.y;
          outDir[2] = _d3.z;
        }
      }
      return true;
    },
    /** Live nozzles in the shape fx.update(frame, { nozzles }) takes. Arrays are reused. */
    nozzlesWorld() {
      for (let i = 0; i < nozzles.length; i++) {
        const o = liveNozzles[i];
        rider.nozzleWorld(i, o.position, o.direction);
      }
      return liveNozzles;
    },
    setVisible(v) {
      visible = !!v;
      group.visible = visible && shown;
    },
    /** Debug: draw these joint matrices instead of the sim's ('rest' = the bind pose at the rider's position, null = off). */
    setPose(bonesOrNull) {
      debug2.override = bonesOrNull === "rest" ? rest : bonesOrNull;
    },
    dispose() {
      scene.remove(group);
      if (self2) {
        const k = stage.preDraw ? stage.preDraw.indexOf(renderSelfShadow) : -1;
        if (k >= 0) stage.preDraw.splice(k, 1);
        self2.target.dispose();
        self2.material.dispose();
      }
      for (const g of [bodyGeo.geometry, bodyGeo.hull, boardGeo.geometry, boardGeo.hull]) g.dispose();
      for (const m of [bodyMat, boardMat, bodyInk, boardInk]) if (m) m.dispose();
      if (contact) {
        contact.geo.dispose();
        contact.material.dispose();
      }
      skeleton.dispose();
      if (typeof window !== "undefined" && window.__fb && window.__fb.rider === rider) delete window.__fb.rider;
    }
  };
  const liveNozzles = nozzles.map((n) => ({ name: n.name, position: [0, 0, 0], direction: [0, -1, 0], radius: n.radius }));
  group.visible = false;
  if (typeof window !== "undefined") window.__fb = Object.assign(window.__fb || {}, { rider });
  return rider;
}
var RIDER_DEFAULTS, _v4, _d3, _p, _m5, _m22, _bias2, clamp9, smooth5;
var init_rider = __esm({
  "src/rider/index.js"() {
    init_joints();
    init_space();
    init_light();
    init_sky();
    init_glb();
    init_pose();
    init_motion();
    init_material();
    init_pose();
    init_motion();
    RIDER_DEFAULTS = {
      base: "./assets/fb/riders/pressmake/",
      // where drifter.glb, board.glb and drifter.json are served
      ink: true,
      // inverted-hull outline
      selfShadow: true,
      // the rider's own tight shadow map (arm on chest, helmet on shoulders)
      selfShadowSize: 1024,
      contact: true,
      // soft dark patch on the ground under the board
      contactStrength: 0.42,
      contactSize: [2, 0.78],
      // m: along the board, across it
      castShadow: true
      // into the sky module's shared dynamic shadow map
    };
    _v4 = new Vector3();
    _d3 = new Vector3();
    _p = new Vector3();
    _m5 = new Matrix4();
    _m22 = new Matrix4();
    _bias2 = new Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1);
    clamp9 = (v, a, b) => v < a ? a : v > b ? b : v;
    smooth5 = (a, b, v) => {
      const t = clamp9((v - a) / (b - a), 0, 1);
      return t * t * (3 - 2 * t);
    };
  }
});

// src/fx/core.js
function bentToFlat2(x, y, z, originX, out) {
  const dx = x - originX, dy = R - y;
  out[0] = originX + R * Math.atan2(dx, dy);
  out[1] = R - Math.hypot(dx, dy);
  out[2] = z;
  return out;
}
function premultiplied(material) {
  material.transparent = true;
  material.depthWrite = false;
  material.depthTest = true;
  material.blending = CustomBlending;
  material.blendEquation = AddEquation;
  material.blendSrc = OneFactor;
  material.blendDst = OneMinusSrcAlphaFactor;
  material.blendSrcAlpha = ZeroFactor;
  material.blendDstAlpha = OneFactor;
  material.fog = false;
  material.toneMapped = false;
  return material;
}
function quadGeometry(instances) {
  const g = new InstancedBufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]), 3));
  g.setIndex([0, 1, 2, 2, 1, 3]);
  g.instanceCount = instances;
  return g;
}
function mulberry322(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 1831565813 >>> 0;
    let t = a;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function noiseAtlas() {
  if (noiseNode) return noiseNode;
  const N3 = 256, data = new Uint8Array(N3 * N3 * 4), rand2 = mulberry322(90210);
  const lattice = (period) => {
    const a = new Float32Array(period * period);
    for (let i = 0; i < a.length; i++) a[i] = rand2();
    return a;
  };
  const vn = (lat, px2, py2, x, y) => {
    const fx = x * px2, fy = y * py2, i = Math.floor(fx), j = Math.floor(fy), u = fx - i, v = fy - j;
    const su = u * u * (3 - 2 * u), sv = v * v * (3 - 2 * v);
    const i0 = (i % px2 + px2) % px2, i1 = (i0 + 1) % px2, j0 = (j % py2 + py2) % py2, j1 = (j0 + 1) % py2;
    const a = lat[j0 * px2 + i0], b = lat[j0 * px2 + i1], c = lat[j1 * px2 + i0], d = lat[j1 * px2 + i1];
    return a + (b - a) * su + (c - a) * sv + (a - b - c + d) * su * sv;
  };
  const octs = (base, n) => Array.from({ length: n }, (_, o) => ({ p: base << o, lat: lattice(base << o) }));
  const billow = octs(4, 5), ridge = octs(6, 4);
  const streak = [{ px: 3, py: 24 }, { px: 6, py: 48 }, { px: 12, py: 96 }].map((s) => ({ ...s, lat: (() => {
    const a = new Float32Array(s.px * s.py);
    for (let i = 0; i < a.length; i++) a[i] = rand2();
    return a;
  })() }));
  const dots = new Float32Array(N3 * N3);
  for (let k = 0; k < 760; k++) {
    const x = Math.floor(rand2() * N3), y = Math.floor(rand2() * N3), s = 0.55 + 0.45 * rand2();
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const i = (y + dy + N3) % N3 * N3 + (x + dx + N3) % N3, w = dx === 0 && dy === 0 ? 1 : dx === 0 || dy === 0 ? 0.3 : 0.1;
      dots[i] = Math.max(dots[i], s * w);
    }
  }
  for (let y = 0; y < N3; y++) for (let x = 0; x < N3; x++) {
    const u = (x + 0.5) / N3, v = (y + 0.5) / N3, o = (y * N3 + x) * 4;
    let b = 0, amp = 0.5, norm2 = 0;
    for (const { p, lat } of billow) {
      b += vn(lat, p, p, u, v) * amp;
      norm2 += amp;
      amp *= 0.52;
    }
    b /= norm2;
    let r = 0;
    amp = 0.5;
    norm2 = 0;
    for (const { p, lat } of ridge) {
      const n = vn(lat, p, p, u, v);
      r += (1 - Math.abs(2 * n - 1)) * amp;
      norm2 += amp;
      amp *= 0.55;
    }
    r = Math.pow(r / norm2, 1.6);
    let s = 0;
    amp = 0.55;
    norm2 = 0;
    for (const { px: px2, py: py2, lat } of streak) {
      s += vn(lat, px2, py2, u, v) * amp;
      norm2 += amp;
      amp *= 0.5;
    }
    s /= norm2;
    data[o] = clamp014((b - 0.5) * 1.9 + 0.5) * 255;
    data[o + 1] = clamp014(r * 1.25) * 255;
    data[o + 2] = clamp014((s - 0.5) * 2.1 + 0.5) * 255;
    data[o + 3] = clamp014(dots[y * N3 + x]) * 255;
  }
  const tex = new DataTexture(data, N3, N3, RGBAFormat, UnsignedByteType);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.magFilter = LinearFilter;
  tex.minFilter = LinearMipmapLinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = NoColorSpace;
  tex.name = "frostburn.fx.noise";
  tex.needsUpdate = true;
  noiseNode = texture(tex);
  return noiseNode;
}
function groundAlbedo(snow, wet, out) {
  const s = clamp014(snow), w = clamp014(wet);
  out[0] = lerp4(lerp4(0.8, 0.94, s), 0.5, w * 0.8);
  out[1] = lerp4(lerp4(0.61, 0.965, s), 0.555, w * 0.8);
  out[2] = lerp4(lerp4(0.39, 1, s), 0.62, w * 0.8);
  return out;
}
var fxTime, camFlat, camVel, camRight, camUp, camBack, riderPos, pixAngle, wind, sunLight3, sunDir3, skyAmbient3, skyColour3, haze2, sunVis2, exposure3, airTr, rigGroundHeight, hazeParts, hg, toClip, snowWeightNode, rnd, rr, clamp014, sstep, lerp4, noiseNode, HERO_FX_PRESETS, heroFx, applyHeroFxStyle, uHeroShape, uHeroInk, uJetBase, uJetMid, uJetTail, uJetHalo, uJetCore, uPuffHot, uSpeedTint;
var init_core = __esm({
  "src/fx/core.js"() {
    init_light();
    init_space();
    fxTime = uniform(0);
    camFlat = uniform(new Vector3());
    camVel = uniform(new Vector3());
    camRight = uniform(new Vector3(1, 0, 0));
    camUp = uniform(new Vector3(0, 1, 0));
    camBack = uniform(new Vector3(0, 0, 1));
    riderPos = uniform(new Vector3());
    pixAngle = uniform(1e-3);
    wind = uniform(new Vector3(1.7, 0, 0.9));
    uHeroShape = uniform(0);
    uHeroInk = uniform(new Vector3(0.05, 0.004, 0.014));
    uJetBase = uniform(new Vector3(1.9, 0.45, 0.55));
    uJetMid = uniform(new Vector3(1.85, 0.04, 0.16));
    uJetTail = uniform(new Vector3(0.75, 0.02, 0.28));
    uJetHalo = uniform(new Vector3(1.5, 0.05, 0.18));
    uJetCore = uniform(new Vector3(2.0, 1.35, 0.35));
    uPuffHot = uniform(new Vector3(1.3, 0.05, 0.18));
    uSpeedTint = uniform(new Vector3(1.5, 0.1, 0.25));
    HERO_FX_PRESETS = {
      "corvus-x": {
        id: "corvus-x",
        shape: 0,
        auraMode: "slash",
        ink: [0.055, 0.004, 0.016],
        primary: [1.75, 0.05, 0.16],
        secondary: [1.9, 1.15, 0.12],
        tertiary: [0.68, 0.04, 0.42],
        highlight: [2.2, 1.35, 0.65],
        jetBase: [2.0, 0.52, 0.62],
        jetMid: [1.95, 0.04, 0.18],
        jetTail: [0.82, 0.02, 0.32],
        jetHalo: [1.55, 0.05, 0.18],
        jetCore: [2.1, 1.4, 0.35],
        puffHot: [1.35, 0.05, 0.18],
        smokeTint: [0.24, 0.08, 0.14],
        ringCol: [1.85, 0.08, 0.22],
        ringCol2: [1.95, 1.2, 0.14],
        speedTint: [1.6, 0.12, 0.26],
        ribbonA: [1.8, 0.06, 0.18],
        ribbonB: [1.85, 1.12, 0.12],
        ribbonWidth: 0.19
      },
      "oni-zero": {
        id: "oni-zero",
        shape: 1,
        auraMode: "lightning",
        ink: [0.008, 0.032, 0.15],
        primary: [0.06, 1.75, 2.3],
        secondary: [0.12, 0.45, 2.35],
        tertiary: [0.65, 1.95, 2.4],
        highlight: [1.55, 2.3, 2.5],
        jetBase: [1.2, 2.1, 2.45],
        jetMid: [0.06, 1.7, 2.4],
        jetTail: [0.08, 0.32, 2.2],
        jetHalo: [0.08, 1.1, 2.1],
        jetCore: [1.55, 2.25, 2.5],
        puffHot: [0.08, 1.15, 1.95],
        smokeTint: [0.32, 0.56, 0.88],
        ringCol: [0.08, 1.75, 2.35],
        ringCol2: [0.14, 0.48, 2.3],
        speedTint: [0.12, 1.5, 2.3],
        ribbonA: [0.06, 1.75, 2.3],
        ribbonB: [0.14, 0.42, 2.25],
        ribbonWidth: 0.20
      },
      "eclipse-00": {
        id: "eclipse-00",
        shape: 2,
        auraMode: "stardust",
        ink: [0.12, 0.038, 0.004],
        primary: [2.05, 1.28, 0.10],
        secondary: [1.95, 0.55, 0.05],
        tertiary: [2.15, 1.85, 0.72],
        highlight: [2.35, 2.05, 1.05],
        jetBase: [2.25, 1.95, 0.95],
        jetMid: [2.1, 1.2, 0.10],
        jetTail: [1.55, 0.36, 0.04],
        jetHalo: [1.75, 0.82, 0.08],
        jetCore: [2.3, 1.95, 0.78],
        puffHot: [1.35, 0.78, 0.10],
        smokeTint: [0.76, 0.60, 0.36],
        ringCol: [2.05, 1.28, 0.12],
        ringCol2: [1.95, 0.72, 0.08],
        speedTint: [1.9, 1.2, 0.22],
        ribbonA: [2.05, 1.26, 0.12],
        ribbonB: [2.1, 1.75, 0.62],
        ribbonWidth: 0.20
      },
      "kitsune-zero": {
        id: "kitsune-zero",
        shape: 3,
        auraMode: "foxfire",
        ink: [0.11, 0.008, 0.13],
        primary: [2.0, 0.10, 1.62],
        secondary: [1.95, 0.18, 0.16],
        tertiary: [2.0, 1.1, 0.14],
        highlight: [2.3, 1.15, 1.95],
        jetBase: [2.25, 1.1, 1.9],
        jetMid: [2.15, 0.12, 1.7],
        jetTail: [1.85, 0.14, 0.22],
        jetHalo: [1.8, 0.12, 1.3],
        jetCore: [2.3, 1.3, 2.0],
        puffHot: [1.35, 0.12, 1.1],
        smokeTint: [0.68, 0.34, 0.62],
        ringCol: [2.05, 0.16, 1.65],
        ringCol2: [1.95, 0.22, 0.20],
        speedTint: [1.85, 0.18, 1.45],
        ribbonA: [2.0, 0.12, 1.62],
        ribbonB: [1.95, 0.20, 0.18],
        ribbonWidth: 0.195
      },
      "beat-frog": {
        id: "beat-frog",
        shape: 4,
        auraMode: "basswave",
        ink: [0.048, 0.012, 0.16],
        primary: [0.22, 2.05, 0.14],
        secondary: [1.22, 0.16, 2.25],
        tertiary: [2.1, 0.85, 0.08],
        highlight: [1.85, 2.35, 0.45],
        jetBase: [1.65, 2.2, 0.38],
        jetMid: [0.22, 2.05, 0.16],
        jetTail: [1.18, 0.16, 2.25],
        jetHalo: [1.35, 0.58, 0.12],
        jetCore: [1.85, 2.3, 0.55],
        puffHot: [0.22, 1.4, 0.16],
        smokeTint: [0.36, 0.68, 0.34],
        ringCol: [0.24, 2.05, 0.18],
        ringCol2: [1.25, 0.18, 2.25],
        speedTint: [0.32, 1.85, 0.22],
        ribbonA: [0.22, 2.05, 0.16],
        ribbonB: [1.22, 0.18, 2.25],
        ribbonWidth: 0.23
      },
      "pressmake": {
        id: "pressmake",
        shape: 5,
        auraMode: "arcade",
        ink: [0.035, 0.055, 0.14],
        primary: [2.05, 1.48, 0.08],
        secondary: [0.10, 1.65, 2.15],
        tertiary: [2.05, 0.28, 0.10],
        highlight: [2.3, 1.95, 0.85],
        jetBase: [0.18, 1.75, 2.3],
        jetMid: [2.05, 1.42, 0.10],
        jetTail: [1.95, 0.28, 0.10],
        jetHalo: [1.85, 0.48, 0.12],
        jetCore: [2.2, 1.95, 0.72],
        puffHot: [1.35, 0.68, 0.12],
        smokeTint: [0.68, 0.66, 0.56],
        ringCol: [0.14, 1.65, 2.2],
        ringCol2: [2.05, 1.45, 0.12],
        speedTint: [1.75, 1.25, 0.20],
        ribbonA: [2.0, 1.45, 0.12],
        ribbonB: [0.14, 1.68, 2.15],
        ribbonWidth: 0.19
      }
    };
    heroFx = { id: "corvus-x", style: HERO_FX_PRESETS["corvus-x"] };
    applyHeroFxStyle = (id) => {
      const st = HERO_FX_PRESETS[id] || HERO_FX_PRESETS["pressmake"];
      heroFx.id = st.id;
      heroFx.style = st;
      uHeroShape.value = st.shape;
      uHeroInk.value.set(st.ink[0], st.ink[1], st.ink[2]);
      uJetBase.value.set(st.jetBase[0], st.jetBase[1], st.jetBase[2]);
      uJetMid.value.set(st.jetMid[0], st.jetMid[1], st.jetMid[2]);
      uJetTail.value.set(st.jetTail[0], st.jetTail[1], st.jetTail[2]);
      uJetHalo.value.set(st.jetHalo[0], st.jetHalo[1], st.jetHalo[2]);
      uJetCore.value.set(st.jetCore[0], st.jetCore[1], st.jetCore[2]);
      uPuffHot.value.set(st.puffHot[0], st.puffHot[1], st.puffHot[2]);
      uSpeedTint.value.set(st.speedTint[0], st.speedTint[1], st.speedTint[2]);
      return st;
    };
    applyHeroFxStyle("corvus-x");
    sunLight3 = sunLight;
    sunDir3 = sunDir;
    skyAmbient3 = skyAmbient;
    skyColour3 = skyColour;
    haze2 = haze;
    sunVis2 = sunVisibility ?? terrainShadow;
    exposure3 = exposure ?? uniform(1);
    airTr = (bent) => airTransmittance ? airTransmittance(bent, float(1)) : vec3(1);
    rigGroundHeight = groundHeight ?? null;
    hazeParts = (p) => {
      const add3 = haze2(vec3(0), p).toVar();
      const tr = haze2(vec3(1), p).sub(add3).toVar();
      return { tr, add: add3 };
    };
    hg = (mu, g) => {
      const g2 = g * g;
      return pow(float(1 + g2).sub(mu.mul(2 * g)).max(1e-3), -1.5).mul(1 - g2);
    };
    toClip = (bent) => cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(bent, 1));
    snowWeightNode = Fn(([x]) => {
      const d = abs(x.sub(floor(x.div(P).add(0.5)).mul(P)));
      return smoothstep2(float(0), float(1), float(P / 4 + 46).sub(d).div(92).clamp(0, 1));
    });
    rnd = mulberry322(1592651789);
    rr = (a, b) => a + (b - a) * rnd();
    clamp014 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
    sstep = (a, b, v) => {
      const t = clamp014((v - a) / (b - a));
      return t * t * (3 - 2 * t);
    };
    lerp4 = (a, b, t) => a + (b - a) * t;
    noiseNode = null;
  }
});

// src/fx/particles.js
function createParticles(opts) {
  const capacity = opts.capacity, kind = opts.kind ?? "puff";
  const geo = quadGeometry(capacity);
  const arrays = {};
  const attrs = FIELDS.map((name) => {
    const a = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4);
    a.setUsage(DynamicDrawUsage);
    geo.setAttribute(name, a);
    arrays[name] = a.array;
    return a;
  });
  const { aPos: A2, aVel: V, aDyn: D, aGnd: G, aCol: C, aLook: K, aAir: W } = arrays;
  const kill = () => {
    for (let i = 0; i < capacity; i++) {
      A2[i * 4 + 3] = -1e6;
      V[i * 4 + 3] = 1;
      D[i * 4] = 1;
    }
  };
  kill();
  const material = kind === "puff" ? puffMaterial() : sparkMaterial();
  const mesh = new Mesh(geo, material);
  mesh.frustumCulled = false;
  mesh.renderOrder = opts.renderOrder ?? 20;
  mesh.name = opts.name ?? `fx.${kind}`;
  mesh.castShadow = mesh.receiveShadow = false;
  let cursor = 0, dirtyFrom = 0, dirtyCount = 0, limit = capacity;
  const stats = { spawned: 0, frame: 0 };
  const p = {
    x: 0,
    y: 0,
    z: 0,
    t: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    life: 1,
    drag: 2,
    grav: 1,
    size0: 0.1,
    size1: 0.2,
    gy: NO_GROUND,
    gx: 0,
    gz: 0,
    r: 1,
    g: 1,
    b: 1,
    a: 1,
    soft: 1,
    stretch: 0,
    heat: 0,
    scatter: 1,
    lit: 0,
    home: 0,
    twinkle: 0,
    ax: 0,
    ay: 0,
    az: 0,
    aw: 0
  };
  function commit() {
    const i = cursor * 4;
    A2[i] = p.x;
    A2[i + 1] = p.y;
    A2[i + 2] = p.z;
    A2[i + 3] = p.t;
    V[i] = p.vx;
    V[i + 1] = p.vy;
    V[i + 2] = p.vz;
    V[i + 3] = p.life > 0.01 ? p.life : 0.01;
    D[i] = p.drag > 0.05 ? p.drag : 0.05;
    D[i + 1] = p.grav;
    D[i + 2] = p.size0;
    D[i + 3] = p.size1;
    G[i] = p.gy;
    G[i + 1] = p.gx;
    G[i + 2] = p.gz;
    G[i + 3] = rnd();
    C[i] = p.r;
    C[i + 1] = p.g;
    C[i + 2] = p.b;
    C[i + 3] = p.a;
    if (kind === "puff") {
      K[i] = p.soft;
      K[i + 1] = p.stretch;
      K[i + 2] = p.heat;
      K[i + 3] = p.scatter;
    } else {
      K[i] = p.lit;
      K[i + 1] = p.stretch;
      K[i + 2] = p.home;
      K[i + 3] = p.twinkle;
    }
    W[i] = p.ax;
    W[i + 1] = p.ay;
    W[i + 2] = p.az;
    W[i + 3] = p.aw;
    cursor = (cursor + 1) % limit;
    dirtyCount++;
    stats.spawned++;
    stats.frame++;
  }
  function flush() {
    stats.frame = 0;
    if (dirtyCount === 0) return;
    const whole = dirtyCount >= limit, all2 = limit * 4;
    for (const a of attrs) {
      const r = a.updateRanges;
      if (whole || r.length > 6) {
        a.clearUpdateRanges();
        a.addUpdateRange(0, all2);
      } else if (!(r.length === 1 && r[0].start === 0 && r[0].count === all2)) {
        const end = dirtyFrom + dirtyCount;
        if (end <= limit) a.addUpdateRange(dirtyFrom * 4, dirtyCount * 4);
        else {
          a.addUpdateRange(dirtyFrom * 4, (limit - dirtyFrom) * 4);
          a.addUpdateRange(0, (end - limit) * 4);
        }
      }
      a.needsUpdate = true;
    }
    dirtyFrom = cursor;
    dirtyCount = 0;
  }
  return {
    mesh,
    material,
    p,
    commit,
    flush,
    capacity,
    stats,
    NO_GROUND,
    /** Resets the scratch record to defaults (now, no ground, white, soft). */
    begin() {
      p.t = fxTime.value;
      p.vx = p.vy = p.vz = 0;
      p.life = 1;
      p.drag = 2;
      p.grav = 1;
      p.size0 = 0.1;
      p.size1 = 0.2;
      p.gy = NO_GROUND;
      p.gx = p.gz = 0;
      p.r = p.g = p.b = p.a = 1;
      p.soft = 1;
      p.stretch = 0;
      p.heat = 0;
      p.scatter = 1;
      p.lit = 0;
      p.home = 0;
      p.twinkle = 0;
      p.ax = p.ay = p.az = p.aw = 0;
      return p;
    },
    /** Quality: draw and recycle only the first n slots. */
    setLimit(n) {
      limit = Math.max(64, Math.min(capacity, n | 0));
      geo.instanceCount = limit;
      if (cursor >= limit) cursor = 0;
      dirtyFrom = cursor;
      dirtyCount = 0;
    },
    clear() {
      kill();
      cursor = 0;
      dirtyFrom = 0;
      dirtyCount = 0;
      for (const a of attrs) {
        a.clearUpdateRanges();
        a.needsUpdate = true;
      }
    },
    dispose() {
      geo.dispose();
      material.dispose();
    }
  };
}
function motion(look2) {
  const aPos = attribute("aPos", "vec4"), aVel = attribute("aVel", "vec4"), aDyn = attribute("aDyn", "vec4");
  const aGnd = attribute("aGnd", "vec4"), aCol = attribute("aCol", "vec4"), aLook = attribute("aLook", "vec4");
  const aAir = attribute("aAir", "vec4");
  const age = fxTime.sub(aPos.w).toVar();
  const a01 = age.div(aVel.w).toVar();
  const alive = age.greaterThanEqual(0).and(a01.lessThan(1));
  const k = aDyn.x;
  const vT = vec3(wind.x, aDyn.y.mul(-9.81).div(k), wind.z).add(aAir.xyz).toVar();
  const e = exp(k.mul(age).negate()).toVar();
  const dv = aVel.xyz.add(aAir.xyz).sub(vT).toVar();
  const swing = vec3(aAir.z, 0, aAir.x.negate()).mul(aAir.w).toVar();
  const p = aPos.xyz.add(vT.mul(age)).add(dv.mul(e.oneMinus().div(k))).add(swing.mul(age.mul(age).mul(0.5))).toVar();
  const vel = vT.add(dv.mul(e)).add(swing.mul(age)).toVar();
  const size = mix(aDyn.z, aDyn.w, float(1).sub(pow(a01.oneMinus().clamp(0, 1), 3))).toVar();
  if (look2 === "spark") {
    const h = aLook.z.mul(pow(smoothstep2(float(0.28), float(1), a01), 2)).toVar();
    const target = riderPos.add(vec3(aGnd.w.sub(0.5), aCol.a.fract().sub(0.5), aGnd.w.mul(7.3).fract().sub(0.5)).mul(0.5));
    vel.assign(mix(vel, target.sub(p).div(aVel.w.mul(0.25)), h));
    p.assign(mix(p, target, h));
    size.mulAssign(h.mul(0.6).oneMinus());
  }
  const hasGround = aGnd.x.greaterThan(NO_GROUND * 0.5);
  const gy = aGnd.x.add(aGnd.y.mul(p.x.sub(aPos.x))).add(aGnd.z.mul(p.z.sub(aPos.z))).toVar();
  const sunk = select(hasGround, gy.add(size.mul(0.3)).sub(p.y).max(0), float(0)).toVar();
  p.y.addAssign(sunk);
  vel.y.assign(select(sunk.greaterThan(0), aGnd.y.mul(vel.x).add(aGnd.z.mul(vel.z)), vel.y));
  const settle = float(1).sub(smoothstep2(float(0), size.mul(1.4).add(0.05), sunk.sub(size.mul(0.25)))).toVar();
  const ang = bendAngle(p).toVar();
  const centre = bendPoint(p).toVar();
  const eye = cameraPosition.sub(centre).toVar();
  const dist = length(eye).toVar();
  const toCam = eye.div(dist.max(1e-3)).toVar();
  const velB = bendTurn(vel.sub(camVel), ang);
  const vPerp = velB.sub(toCam.mul(dot(velB, toCam))).toVar();
  const r0 = normalize2(cross(camUp, toCam).add(camRight.mul(1e-4))).toVar();
  const u0 = cross(toCam, r0).toVar();
  const spin = look2 === "spark" ? select(uHeroShape.greaterThan(3.5).and(uHeroShape.lessThan(4.5)), aGnd.w.sub(0.5).mul(0.56), aGnd.w.mul(6.2832)) : aGnd.w.mul(6.2832).add(age.mul(aGnd.w.sub(0.5)).mul(1.1));
  const rdir = r0.mul(cos(spin)).add(u0.mul(sin(spin)));
  const st = aLook.y;
  const ax1 = normalize2(vPerp.mul(st).add(rdir.mul(0.02))).toVar();
  const ax2 = cross(toCam, ax1).toVar();
  const elong = length(vPerp).mul(st).div(size.max(1e-3)).min(look2 === "puff" ? 3.5 : 3.2).add(1).toVar();
  const minR = dist.mul(pixAngle).mul(0.75);
  const thin = size.div(minR).min(1).toVar();
  const wide = size.max(minR);
  const corner = positionGeometry.xy;
  const off = ax1.mul(corner.x.mul(size).mul(elong)).add(ax2.mul(corner.y.mul(wide))).toVar();
  const offFlat = bendTurn(off, ang.negate()).toVar();
  const hC = select(hasGround, p.y.add(offFlat.y).sub(gy.add(aGnd.y.mul(offFlat.x)).add(aGnd.z.mul(offFlat.z))).div(size.mul(0.55)), float(4));
  const clip4 = select(alive, toClip(centre.add(off)), vec4(0, 0, -4, 1));
  return { aPos, aVel, aDyn, aGnd, aCol, aLook, age, a01, alive, p, vel, size, ang, centre, toCam, dist, ax1, ax2, corner, hC, clip: clip4, elong, settle, thin };
}
function puffMaterial() {
  const noise = noiseAtlas();
  const vUv = varyingProperty("vec2", "fxUv");
  const vLit = varyingProperty("vec3", "fxLit"), vShade = varyingProperty("vec3", "fxShade");
  const vGlow = varyingProperty("vec3", "fxGlow"), vSpark = varyingProperty("vec3", "fxSpark");
  const vLb = varyingProperty("vec3", "fxLb");
  const vA = varyingProperty("vec4", "fxA");
  const vN = varyingProperty("vec4", "fxN");
  const vF = varyingProperty("vec2", "fxF");
  const m = premultiplied(new MeshBasicNodeMaterial());
  m.vertexNode = Fn(() => {
    const s = motion("puff");
    const { aCol, aLook, aGnd, age, a01, p } = s;
    vUv.assign(s.corner);
    const L2 = sunDir3(p).toVar();
    const viewFlat = bendTurn(s.toCam.negate(), s.ang.negate());
    const mu = dot(viewFlat, L2).toVar();
    const sunRaw = sunLight3(p).mul(sunVis2(p)).toVar();
    const albedo = aCol.rgb;
    const scatter = aLook.w;
    const sun = mix(sunRaw, vec3(dot(sunRaw, vec3(0.3, 0.55, 0.15))), scatter.mul(0.5).clamp(0, 0.62)).toVar();
    const amb = skyAmbient3(p, vec3(0, 1, 0)).add(skyAmbient3(p, vec3(0, -1, 0)).mul(0.5)).toVar();
    const fwd = mu.max(0);
    const { tr, add: add3 } = hazeParts(p);
    vLit.assign(albedo.mul(sun.mul(0.5).add(amb)).mul(tr).add(add3));
    vShade.assign(albedo.mul(sun.mul(scatter.mul(fwd).mul(0.5).add(0.08).add(scatter.min(1).mul(0.13))).add(amb.mul(0.78))).mul(tr).add(add3));
    const lobe = hg(mu, 0.72).mul(0.5).min(7);
    const hot = uPuffHot.mul(4.8).mul(exp(age.mul(-12))).add(uPuffHot.mul(0.85).mul(exp(age.mul(-5.2)))).mul(aLook.z);
    vGlow.assign(sun.mul(lobe).mul(scatter).mul(mix(vec3(1), albedo, 0.5)).add(hot).mul(tr));
    vSpark.assign(sun.mul(scatter).mul(fwd.mul(fwd).mul(9).add(2.2)).mul(tr));
    const Lb = bendTurn(L2, s.ang);
    vLb.assign(vec3(dot(Lb, s.ax1), dot(Lb, s.ax2), dot(Lb, s.toCam)));
    const soft = aLook.x;
    const fadeIn = smoothstep2(float(0), float(0.045), age);
    const fadeOut = pow(a01.oneMinus().clamp(0, 1), mix(float(0.6), float(1.35), soft));
    const near = smoothstep2(mix(float(0.35), float(0.55), soft), mix(float(1.1), float(1.7), soft).add(s.size.mul(0.8)), s.dist).mul(1.14).sub(0.14).max(0);
    const erode = mix(mix(float(0.3), float(0.18), soft), mix(float(0.42), float(0.95), soft), pow(a01.clamp(0, 1), 1.1));
    const env = aCol.a.mul(fadeIn).mul(fadeOut).mul(near).mul(s.settle).mul(s.thin).toVar();
    vA.assign(vec4(env, erode, mix(float(0.07), float(0.5), soft), s.hC));
    const foot = select(aGnd.x.greaterThan(NO_GROUND * 0.5), smoothstep2(float(-0.1), float(1.25), p.y.sub(aGnd.x.add(aGnd.y.mul(p.x.sub(s.aPos.x))).add(aGnd.z.mul(p.z.sub(s.aPos.z))))), float(1));
    vF.assign(vec2(aLook.y.mul(70).clamp(0, 1).mul(soft), mix(float(0.5), float(1), foot)));
    const seed = aGnd.w;
    const nScale = mix(float(0.17), float(0.27), seed.mul(3.7).fract()).mul(s.size.div(0.4).clamp(0.3, 6).sqrt());
    vN.assign(vec4(seed.mul(17.31).fract().add(age.mul(0.05)), seed.mul(9.173).fract().sub(age.mul(0.08)), nScale, soft));
    return select(env.greaterThan(0.012), s.clip, vec4(0, 0, -4, 1));
  })();
  m.outputNode = Fn(() => {
    const uv2 = vUv;
    const r22 = dot(uv2, uv2);
    const body = r22.oneMinus().clamp(0, 1);
    const n = noise.sample(uv2.mul(vN.z).add(vN.xy));
    const fine = noise.sample(mix(uv2.mul(2.9), vec2(uv2.x.mul(0.5), uv2.y.mul(1.9)), vF.x).mul(vN.z).sub(vN.xy.mul(1.7)));
    const lump = n.r.mul(0.7).add(n.g.mul(0.34)).add(fine.g.mul(0.3));
    const dens = body.mul(mix(lump, fine.b.mul(1.25).add(n.g.mul(0.3)).add(n.r.mul(0.2)), vF.x).add(0.36));
    const cover2 = smoothstep2(vA.y, vA.y.add(vA.z), dens);
    const rim = mix(float(1), smoothstep2(float(0), float(0.75), body), vN.w);
    const alpha = cover2.mul(rim).mul(vA.x).mul(smoothstep2(float(0), float(1), vA.w)).toVar();
    const ndl = uv2.x.mul(vLb.x).add(uv2.y.mul(vLb.y)).add(sqrt(body).mul(vLb.z));
    const w = ndl.mul(0.5).add(0.5).add(n.r.sub(0.5).mul(0.55)).add(fine.r.sub(0.5).mul(0.3)).clamp(0, 1);
    const thin = cover2.mul(0.6).oneMinus();
    const colour = mix(vShade, vLit, w.mul(vF.y)).add(vGlow.mul(thin));
    const beat = sin(fxTime.mul(21).add(n.g.mul(47)).add(vN.x.mul(40))).mul(0.5).add(0.5);
    const glint = smoothstep2(float(0.5), float(0.85), fine.a.mul(beat.mul(0.7).add(0.3))).mul(body);
    return vec4(colour.mul(alpha).add(vSpark.mul(glint).mul(alpha.min(0.5).mul(2))), alpha);
  })();
  return m;
}
function sparkMaterial() {
  const vUv = varyingProperty("vec4", "fxUv");
  const vCol = varyingProperty("vec4", "fxCol");
  const m = premultiplied(new MeshBasicNodeMaterial());
  m.vertexNode = Fn(() => {
    const s = motion("spark");
    const { aCol, aLook, aGnd, age, a01, p } = s;
    const lit = mix(vec3(1).div(exposure3.max(0.05)).mul(0.42), sunLight3(p).mul(sunVis2(p)), aLook.x);
    const tr = airTr(s.centre);
    const beat = pow(sin(fxTime.mul(mix(float(9), float(23), aGnd.w)).add(aGnd.w.mul(61))).mul(0.5).add(0.5), 3);
    const tw = mix(float(1), beat.mul(1.5).add(0.28), aLook.w);
    const env = smoothstep2(float(0), float(0.03), age).mul(pow(a01.oneMinus().clamp(0, 1), 0.78)).mul(smoothstep2(float(0.85), float(2.15), s.dist)).toVar();
    const gFade = smoothstep2(float(-0.4), float(0.6), s.hC.mul(0.5).add(0.5));
    const visEnv = env.mul(s.thin).mul(gFade);
    vUv.assign(vec4(s.corner.x, s.corner.y, visEnv, aGnd.w));
    vCol.assign(vec4(
      aCol.rgb.mul(aCol.a).mul(lit).mul(tr).mul(tw).mul(visEnv).div(sqrt(s.elong)),
      a01
    ));
    return s.clip;
  })();
  m.outputNode = Fn(() => {
    const ux = vUv.x, uy = vUv.y, visEnv = vUv.z, seed = vUv.w;
    const ax = abs(ux), ay = abs(uy);
    const r2 = ux.mul(ux).add(uy.mul(uy));
    const body = r2.oneMinus().clamp(0, 1);

    // 0: CORVUS-X — Sleek 115-deg tapered obsidian katana whip arc with razor molten crimson-gold cutting edge!
    const arcY = float(0.28).sub(ux.mul(ux).mul(0.56));
    const dBlade = abs(uy.sub(arcY));
    const taper0 = float(1).sub(ux.mul(ux)).max(0).pow(0.85);
    const w0 = taper0.mul(0.24);
    const tipFade = smoothstep2(float(0.98), float(0.72), ax);
    const bladeBody = smoothstep2(w0.add(0.045), w0.mul(0.4), dBlade).mul(tipFade);
    const edgeSide = smoothstep2(float(-0.02), float(0.09), uy.sub(arcY));
    const ink0 = bladeBody.mul(0.94);
    const fill0 = bladeBody.mul(edgeSide).mul(taper0).mul(2.55);
    const core0 = smoothstep2(w0.add(0.02), w0.mul(0.25), dBlade).mul(edgeSide).mul(taper0).mul(1.3);

    // 1: ONI-ZERO — Forked crackling high-voltage cyan lightning arc with midnight-cobalt backing!
    const zig1 = sin(ux.mul(14).add(fxTime.mul(44)).add(seed.mul(12))).mul(0.16).add(sin(ux.mul(31).sub(fxTime.mul(62))).mul(0.065));
    const zig2 = ux.max(0).mul(0.56).add(sin(ux.mul(22).add(fxTime.mul(52))).mul(0.075));
    const dFork = abs(uy.sub(zig2)).add(smoothstep2(float(0.05), float(-0.08), ux).mul(2.0));
    const dBolt = abs(uy.sub(zig1)).min(dFork);
    const xFade = smoothstep2(float(1), float(0.14), ax);
    const ink1 = smoothstep2(float(0.30), float(0.09), dBolt).mul(xFade).mul(0.82);
    const fill1 = smoothstep2(float(0.13), float(0.025), dBolt).mul(xFade).mul(2.4);
    const core1 = smoothstep2(float(0.06), float(0.01), dBolt).mul(xFade).mul(1.25);

    // 2: ECLIPSE-00 — Razor-sharp 4-point celestial astroid starburst with burnt-bronze rim (ZERO round bokeh!)
    const starD = pow(ax.max(1e-4), 0.42).add(pow(ay.max(1e-4), 0.42));
    const ink2 = smoothstep2(float(1.04), float(0.84), starD).mul(0.86);
    const fill2 = smoothstep2(float(0.88), float(0.58), starD).mul(2.35);
    const core2 = smoothstep2(float(0.55), float(0.18), starD).mul(1.35);

    // 3: KITSUNE-ZERO — Sleek elongated 1.65:1 3D-fluttering sakura/foxfire petal with delicate V-notch!
    const flutter3 = float(0.46).add(abs(sin(fxTime.mul(6.8).add(seed.mul(19.0)))).mul(0.54));
    const basePinch = smoothstep2(float(-0.88), float(0.18), uy).mul(0.56).add(0.44);
    const px3 = ux.div(flutter3).mul(1.88).add(uy.mul(uy).mul(0.24)).div(basePinch);
    const notch3 = smoothstep2(float(0.22), float(0.86), uy).mul(smoothstep2(float(0.32), float(0.0), abs(px3))).mul(0.32);
    const petD = length(vec2(px3, uy.sub(0.04))).add(notch3);
    const ink3 = smoothstep2(float(0.88), float(0.68), petD).mul(0.84);
    const fill3 = smoothstep2(float(0.72), float(0.42), petD).mul(2.2);
    const core3 = smoothstep2(float(0.42), float(0.12), petD).mul(0.95);

    // 4: BEAT-FROG — Crisp compact upright 4-column stepped 128 BPM LED equalizer sticker (NO enclosing square box!)
    const colU = ux.add(0.88).div(1.76).mul(4.0);
    const colIdx = floor(colU);
    const colLx = fract(colU);
    const beatStep = floor(fxTime.mul(4.266)).mul(1.73);
    const colWave = sin(colIdx.mul(2.17).add(seed.mul(17.3)).add(beatStep)).mul(0.5).add(0.5);
    const colTop = floor(colWave.mul(4.0).add(1.35)).div(5.0);
    const normY = uy.add(0.85).div(1.70);
    const inRange = smoothstep2(float(0.90), float(0.86), ax).mul(smoothstep2(float(-0.02), float(0.02), normY)).mul(smoothstep2(colTop.add(0.02), colTop.sub(0.02), normY));
    const segY4 = fract(normY.mul(5.0));
    const inkX4 = smoothstep2(float(0.03), float(0.11), colLx).mul(smoothstep2(float(0.97), float(0.89), colLx));
    const inkY4 = smoothstep2(float(0.04), float(0.14), segY4).mul(smoothstep2(float(0.96), float(0.86), segY4));
    const ledX4 = smoothstep2(float(0.13), float(0.21), colLx).mul(smoothstep2(float(0.87), float(0.79), colLx));
    const ledY4 = smoothstep2(float(0.16), float(0.26), segY4).mul(smoothstep2(float(0.84), float(0.74), segY4));
    const ink4 = inkX4.mul(inkY4).mul(inRange).mul(0.95);
    const fill4 = ledX4.mul(ledY4).mul(inRange).mul(2.55);
    const core4 = ledX4.mul(ledY4).mul(inRange).mul(0.75);

    // 5: PRESSMAKE — Crisp console-ink-backed 4-ray arcade star-spark
    const star5 = pow(ax.max(1e-4), 0.5).add(pow(ay.max(1e-4), 0.5));
    const ink5 = smoothstep2(float(1.02), float(0.80), star5).mul(0.82);
    const fill5 = smoothstep2(float(0.84), float(0.52), star5).mul(2.2);
    const core5 = pow(body, 7).mul(1.2);

    const inkMask = select(uHeroShape.lessThan(0.5), ink0, select(uHeroShape.lessThan(1.5), ink1, select(uHeroShape.lessThan(2.5), ink2, select(uHeroShape.lessThan(3.5), ink3, select(uHeroShape.lessThan(4.5), ink4, ink5)))));
    const fillMask = select(uHeroShape.lessThan(0.5), fill0, select(uHeroShape.lessThan(1.5), fill1, select(uHeroShape.lessThan(2.5), fill2, select(uHeroShape.lessThan(3.5), fill3, select(uHeroShape.lessThan(4.5), fill4, fill5)))));
    const coreMask = select(uHeroShape.lessThan(0.5), core0, select(uHeroShape.lessThan(1.5), core1, select(uHeroShape.lessThan(2.5), core2, select(uHeroShape.lessThan(3.5), core3, select(uHeroShape.lessThan(4.5), core4, core5)))));

    const inkA = inkMask.mul(visEnv).clamp(0, 0.94);
    const luma = dot(vCol.rgb, vec3(0.333)).min(1.65);
    const rgb = uHeroInk.mul(inkA).add(vCol.rgb.mul(fillMask)).add(vec3(luma).mul(coreMask));
    return vec4(rgb, inkA);
  })();
  return m;
}
var FIELDS, NO_GROUND;
var init_particles = __esm({
  "src/fx/particles.js"() {
    init_bend();
    init_core();
    FIELDS = ["aPos", "aVel", "aDyn", "aGnd", "aCol", "aLook", "aAir"];
    NO_GROUND = -1e5;
  }
});

// src/fx/sheet.js
function createSheet(ctx) {
  const verts = SEG * 2 * ROW;
  const geo = new BufferGeometry();
  const arrays = FIELDS2.map(() => new Float32Array(verts * 4));
  const attrs = arrays.map((a, i) => {
    const at = new BufferAttribute(a, 4);
    at.setUsage(DynamicDrawUsage);
    geo.setAttribute(FIELDS2[i], at);
    return at;
  });
  const across = new Float32Array(verts * 3);
  for (let s = 0; s < SEG; s++) for (let side = 0; side < 2; side++) for (let j = 0; j < ROW; j++) across[((s * 2 + side) * ROW + j) * 3] = j / M;
  geo.setAttribute("position", new BufferAttribute(across, 3));
  const idx2 = [];
  for (let s = 0; s < SEG; s++) for (let j = 0; j < M; j++) {
    const a = s * 2 * ROW + j, b = a + ROW;
    idx2.push(a, b, a + 1, a + 1, b, b + 1);
  }
  geo.setIndex(idx2);
  const noise = noiseAtlas();
  const vUV = varyingProperty("vec4", "shUV");
  const vK = varyingProperty("vec3", "shK");
  const vLit = varyingProperty("vec3", "shLit"), vShade = varyingProperty("vec3", "shShade");
  const vGlow = varyingProperty("vec3", "shGlow"), vSpark = varyingProperty("vec3", "shSpark");
  const mat = premultiplied(new MeshBasicNodeMaterial());
  mat.side = DoubleSide;
  mat.forceSinglePass = true;
  mat.vertexNode = Fn(() => {
    const A2 = attribute("shA", "vec4"), B4 = attribute("shB", "vec4"), C = attribute("shC", "vec4");
    const D = attribute("shD", "vec4"), E = attribute("shE", "vec4"), F = attribute("shF", "vec4");
    const v = positionGeometry.x;
    const age = fxTime.sub(A2.w).max(0).toVar();
    const a01 = age.div(B4.w).clamp(0, 1).toVar();
    const n = normalize2(vec3(D.y.negate(), 1, D.z.negate())).toVar();
    const eo = v.mul(float(0.98).sub(v.mul(0.3))).add(0.32);
    const eu = pow(v, 0.9).mul(0.7).add(0.3);
    const v0 = C.xyz.mul(eo).add(n.mul(F.z.mul(eu))).toVar();
    const k = F.x;
    const fall = vec3(wind.x, F.y.mul(-9.81).div(k), wind.z).toVar();
    const e = exp(k.mul(age).negate());
    const swing = vec3(B4.z, 0, B4.x.negate()).mul(F.w);
    const p = A2.xyz.add(B4.xyz.add(fall).mul(age)).add(v0.sub(fall).mul(e.oneMinus().div(k))).add(swing.mul(age.mul(age).mul(0.5))).toVar();
    const fl = sin(D.w.mul(19).add(v.mul(5.3)).add(age.mul(9))).mul(0.07).add(sin(D.w.mul(47).sub(age.mul(14))).mul(0.035)).mul(v).mul(smoothstep2(float(0.02), float(0.3), age));
    const Nf = normalize2(B4.xyz.add(cross(C.xyz, n).mul(0.05)).add(vec3(1e-3, 0, 1e-3))).toVar();
    p.addAssign(Nf.mul(fl));
    const gy = D.x.add(D.y.mul(p.x.sub(A2.x))).add(D.z.mul(p.z.sub(A2.z)));
    const h = p.y.sub(gy).toVar();
    p.y.addAssign(h.negate().add(0.02).max(0));
    const ang = bendAngle(p);
    const centre = bendPoint(p).toVar();
    const eye = cameraPosition.sub(centre);
    const dist = length(eye);
    const toCam = eye.div(dist.max(1e-3));
    const L2 = sunDir3(p).toVar();
    const viewFlat = bendTurn(toCam.negate(), ang.negate());
    const mu = dot(viewFlat, L2).toVar();
    const sunRaw = sunLight3(p).mul(sunVis2(p)).toVar();
    const scatter = E.w;
    const sun = mix(sunRaw, vec3(dot(sunRaw, vec3(0.3, 0.55, 0.15))), scatter.mul(0.5).clamp(0, 0.62)).toVar();
    const amb = skyAmbient3(p, vec3(0, 1, 0)).add(skyAmbient3(p, vec3(0, -1, 0)).mul(0.5)).toVar();
    const { tr, add: add3 } = hazeParts(p);
    const fwd = mu.max(0);
    vLit.assign(E.rgb.mul(sun.mul(0.64).add(amb)).mul(tr).add(add3));
    vShade.assign(E.rgb.mul(sun.mul(scatter.mul(fwd).mul(0.55).add(float(0.48).sub(scatter.mul(0.31)))).add(amb.mul(0.9))).mul(tr).add(add3));
    vGlow.assign(sun.mul(hg(mu, 0.7).mul(0.34).min(3.2)).mul(scatter).mul(mix(vec3(1), E.rgb, 0.5)).mul(tr));
    vSpark.assign(sun.mul(scatter).mul(fwd.mul(fwd).mul(7).add(2)).mul(tr));
    const Nb = bendTurn(Nf, ang);
    const lens = smoothstep2(float(0.3), float(1.25), dist);
    vK.assign(vec3(C.w.mul(lens), dot(Nb, bendTurn(L2, ang)).mul(sign2(dot(Nb, toCam))), h.max(0)));
    vUV.assign(vec4(D.w, v, a01, 0));
    return toClip(centre);
  })();
  mat.outputNode = Fn(() => {
    const u = vUV.x, v = vUV.y, a = vUV.z;
    const c1 = noise.sample(vec2(u, u.mul(0.013).add(a.mul(0.1)).add(0.37)));
    const n1 = noise.sample(vec2(v.mul(0.45).sub(a.mul(0.45)).add(u.mul(0.07)), u.mul(3.3).add(0.57)));
    const n2 = noise.sample(vec2(u.mul(2.3).add(0.31), v.mul(0.8).add(a.mul(0.35))));
    const top = c1.r.mul(0.62).add(n2.r.mul(0.3)).add(0.34).sub(a.mul(0.34));
    const crest = smoothstep2(top.sub(0.36), top, v).oneMinus();
    const m = n1.b.mul(0.8).add(n2.r.mul(0.25)).add(n1.g.mul(0.15)).add(c1.r.sub(0.5).mul(0.25));
    const th = v.mul(0.55).add(a.mul(1.4)).sub(0.28);
    const cover2 = smoothstep2(th, th.add(0.46), m);
    const flown = smoothstep2(float(0.02), float(0.2), vK.z.add(a.mul(6).oneMinus().max(0).mul(0.25)));
    const inner = smoothstep2(float(0), float(0.1), v.add(n2.r.sub(0.5).mul(0.08)));
    const tail = smoothstep2(float(0.72), float(1), a).oneMinus().mul(a.mul(0.5).oneMinus());
    const alpha = cover2.mul(crest).mul(inner).mul(flown).mul(vK.x).mul(tail).toVar();
    const w = vK.y.mul(0.4).add(0.6).add(m.sub(0.6).mul(1.7)).clamp(0, 1);
    const thin = alpha.mul(0.7).oneMinus();
    const foot = smoothstep2(float(0), float(0.5), vK.z).mul(0.3).add(0.7);
    const colour = mix(vShade, vLit, w.mul(foot)).add(vGlow.mul(thin));
    const beat = sin(fxTime.mul(23).add(n1.g.mul(47))).mul(0.5).add(0.5);
    const glint = smoothstep2(float(0.5), float(0.85), n1.a.mul(beat.mul(0.7).add(0.3)));
    return vec4(colour.mul(alpha).add(vSpark.mul(glint).mul(alpha.min(0.5).mul(1.6))), alpha);
  })();
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 19;
  mesh.name = "fx.spray.sheet";
  mesh.visible = false;
  ctx.group.add(mesh);
  const hist = new Float32Array(SEG * REC), strip = new Int32Array(SEG).fill(-1);
  let head = -1, count = 0, stripId = 0, lastAlive = -1;
  const rib = { x: 0, y: 0, z: 0, t: 0, cx: 0, cy: 0, cz: 0, life: 0.7, ox: 0, oy: 0, oz: 0, strength: 0, gy: 0, gx: 0, gz: 0, u: 0, r: 1, g: 1, b: 1, scatter: 1, drag: 2.6, grav: 0.85, up: 5, turn: 0 };
  function push() {
    head = (head + 1) % SEG;
    count = Math.min(SEG, count + 1);
    const o = head * REC, h = hist;
    h[o] = rib.x;
    h[o + 1] = rib.y;
    h[o + 2] = rib.z;
    h[o + 3] = rib.t;
    h[o + 4] = rib.cx;
    h[o + 5] = rib.cy;
    h[o + 6] = rib.cz;
    h[o + 7] = rib.life;
    h[o + 8] = rib.ox;
    h[o + 9] = rib.oy;
    h[o + 10] = rib.oz;
    h[o + 11] = rib.strength;
    h[o + 12] = rib.gy;
    h[o + 13] = rib.gx;
    h[o + 14] = rib.gz;
    h[o + 15] = rib.u;
    h[o + 16] = rib.r;
    h[o + 17] = rib.g;
    h[o + 18] = rib.b;
    h[o + 19] = rib.scatter;
    h[o + 20] = rib.drag;
    h[o + 21] = rib.grav;
    h[o + 22] = rib.up;
    h[o + 23] = rib.turn;
    strip[head] = stripId;
    lastAlive = Math.max(lastAlive, rib.t + rib.life);
  }
  const putRow = (row, o) => {
    for (let j = 0; j < ROW; j++) {
      const vi = (row * ROW + j) * 4;
      for (let f = 0; f < 6; f++) {
        const a = arrays[f], s = o + f * 4;
        a[vi] = hist[s];
        a[vi + 1] = hist[s + 1];
        a[vi + 2] = hist[s + 2];
        a[vi + 3] = hist[s + 3];
      }
    }
  };
  function update() {
    const now = ctx.time;
    if (count === 0 || now > lastAlive) {
      mesh.visible = false;
      if (now > lastAlive) count = 0;
      return;
    }
    for (let s = 0; s < SEG; s++) {
      const iN = (head - s + SEG * 2) % SEG, iO = (head - s - 1 + SEG * 2) % SEG;
      const oN = iN * REC, oO = iO * REC;
      const ok = s + 1 < count && strip[iN] === strip[iO] && now - hist[oN + 3] < hist[oN + 7];
      putRow(s * 2, oN);
      putRow(s * 2 + 1, ok ? oO : oN);
    }
    for (const a of attrs) a.needsUpdate = true;
    mesh.visible = true;
  }
  return {
    rib,
    push,
    update,
    mesh,
    /** Ends the current run: the next rib starts a new sheet. */
    cut() {
      stripId++;
    },
    clear() {
      count = 0;
      head = -1;
      lastAlive = -1;
      mesh.visible = false;
    },
    dispose() {
      geo.dispose();
      mat.dispose();
    }
  };
}
var SEG, M, ROW, REC, SHEET_STEP, FIELDS2;
var init_sheet = __esm({
  "src/fx/sheet.js"() {
    init_bend();
    init_core();
    SEG = 72;
    M = 6;
    ROW = M + 1;
    REC = 24;
    SHEET_STEP = 1 / 100;
    FIELDS2 = ["shA", "shB", "shC", "shD", "shE", "shF"];
  }
});

// src/fx/spray.js
function createSpray(ctx) {
  const { puffs } = ctx;
  const p = puffs.p;
  const last = { valid: false, x: 0, y: 0, z: 0 };
  const acc = { sheet: 0, thrown: 0, mist: 0, wake: 0, dust: 0 };
  const alb = [1, 1, 1], dustAlb = [1, 1, 1];
  const fwd = [0, 0, -1], up = [0, 1, 0], right = [1, 0, 0], t1 = [1, 0, 0], t2 = [0, 0, 1];
  const tune = {
    carveSign: ctx.opts.carveSign ?? 1,
    // +1: carve > 0 is a right turn, snow leaves to the left (as render/deform)
    amount: 1,
    // global multiplier on every rate
    sheetStrength: 1,
    // opacity of the swept sheet (fx/sheet.js)
    sheet: 48,
    thrown: 300,
    mist: 5,
    wake: 84,
    dust: 9,
    // particles per SECOND at full strength
    back: 2.2,
    // m/s the spray falls behind the rider (see `air` in update)
    follow: 0.72
    // share of the rider's turn the spray's air makes with him
  };
  const sheet = createSheet(ctx);
  let side = 1, brakeK = 0, ribT = 0, open = false, stripSeed = 0, trail = 0;
  const h1 = (i) => {
    const s = Math.sin(i * 127.1 + stripSeed * 311.7) * 43758.5453;
    return s - Math.floor(s);
  };
  const vn1 = (x) => {
    const i = Math.floor(x), f = x - i;
    return h1(i) + (h1(i + 1) - h1(i)) * f * f * (3 - 2 * f);
  };
  let S = 1, W = 0;
  const B4 = (snow, sand, slush) => lerp4(lerp4(sand, snow, S), slush, W);
  function basis(rider) {
    const f = rider.forward, u = rider.up;
    let l = Math.hypot(f[0], f[1], f[2]) || 1;
    fwd[0] = f[0] / l;
    fwd[1] = f[1] / l;
    fwd[2] = f[2] / l;
    l = Math.hypot(u[0], u[1], u[2]) || 1;
    up[0] = u[0] / l;
    up[1] = u[1] / l;
    up[2] = u[2] / l;
    right[0] = fwd[1] * up[2] - fwd[2] * up[1];
    right[1] = fwd[2] * up[0] - fwd[0] * up[2];
    right[2] = fwd[0] * up[1] - fwd[1] * up[0];
    l = Math.hypot(right[0], right[1], right[2]) || 1;
    right[0] /= l;
    right[1] /= l;
    right[2] /= l;
  }
  function place(f, along2, side2, lift, dt) {
    const g = ctx.ground;
    puffs.begin();
    p.t = ctx.time - dt * (1 - f);
    p.x = last.x + seg[0] * f + fwd[0] * along2 + right[0] * side2 + up[0] * lift;
    p.y = last.y + seg[1] * f + fwd[1] * along2 + right[1] * side2 + up[1] * lift;
    p.z = last.z + seg[2] * f + fwd[2] * along2 + right[2] * side2 + up[2] * lift;
    p.gy = g.h + g.gx * deltaX(p.x, g.x) + g.gz * (p.z - g.z);
    p.gx = g.gx;
    p.gz = g.gz;
    if (p.y < p.gy + 0.02) p.y = p.gy + 0.02;
    p.r = alb[0];
    p.g = alb[1];
    p.b = alb[2];
  }
  const seg = [0, 0, 0], lastVel = [0, 0, 0], acc3 = [0, 0, 0];
  let velValid = false, turnW = 0;
  const throwOut = (dx, dy, dz, out, upv) => {
    p.vx = dx * out + up[0] * upv;
    p.vy = dy * out + up[1] * upv;
    p.vz = dz * out + up[2] * upv;
  };
  const take = (key2, rate, dt, budget) => {
    acc[key2] += rate * dt;
    let n = Math.floor(acc[key2]);
    acc[key2] -= n;
    if (n > budget) n = budget;
    return n;
  };
  function update(frame2) {
    const rider = frame2.rider;
    if (!rider || !rider.present || ctx.teleported) {
      last.valid = false;
      velValid = false;
      sheet.cut();
      if (ctx.teleported) sheet.clear();
      sheet.update();
      return;
    }
    const riding = rider.grounded && rider.state !== "fly" && rider.state !== "bail";
    const pos = rider.position;
    if (!riding) {
      last.valid = false;
      velValid = false;
      sheet.cut();
      sheet.update();
      return;
    }
    if (!last.valid) {
      last.valid = true;
      last.x = pos[0];
      last.y = pos[1];
      last.z = pos[2];
      ribT = 0;
      sheet.update();
      return;
    }
    seg[0] = deltaX(pos[0], last.x);
    seg[1] = pos[1] - last.y;
    seg[2] = pos[2] - last.z;
    const dist = Math.hypot(seg[0], seg[1], seg[2]);
    if (dist > 12) {
      last.x = pos[0];
      last.y = pos[1];
      last.z = pos[2];
      sheet.cut();
      sheet.update();
      return;
    }
    basis(rider);
    const g = ctx.ground, dt = ctx.dt, q = ctx.rate * tune.amount;
    S = clamp014(g.snow);
    W = clamp014(g.wet);
    groundAlbedo(S, W, alb);
    const pale = B4(0, 0.58, 0.1);
    alb[0] = lerp4(alb[0], 1, pale);
    alb[1] = lerp4(alb[1], 0.86, pale);
    alb[2] = lerp4(alb[2], 0.62, pale);
    const turf = clamp014(g.grass ?? 0);
    if (turf > 0) {
      alb[0] = lerp4(alb[0], 0.2, turf);
      alb[1] = lerp4(alb[1], 0.3, turf);
      alb[2] = lerp4(alb[2], 0.09, turf);
    }
    dustAlb[0] = lerp4(alb[0], 0.98, 0.3);
    dustAlb[1] = lerp4(alb[1], 0.9, 0.3);
    dustAlb[2] = lerp4(alb[2], 0.78, 0.3);
    const vel = rider.velocity;
    const speed = rider.speed ?? Math.hypot(vel[0], vel[2]), vmag = Math.max(0.5, Math.hypot(vel[0], vel[1], vel[2]));
    const carve = Math.max(-1, Math.min(1, (rider.carve ?? 0) * tune.carveSign));
    const ac = Math.abs(carve);
    if (ac > 0.04) side = carve > 0 ? -1 : 1;
    const loose = (0.55 + 0.45 * sstep(0.05, 0.5, g.depth)) * (1 - 0.6 * turf);
    const amount = sstep(2, 9, speed) * loose;
    const power = 0.66 + 0.34 * sstep(6, 22, speed);
    const turn3 = sstep(0.05, 0.4, ac);
    const brake = rider.braking && speed > 2 ? sstep(2, 8, speed) * loose : 0;
    brakeK += (brake - brakeK) * (1 - Math.exp(-dt * 14));
    const strength = Math.max(turn3 * amount, brakeK) * clamp014(tune.amount);
    const bk = brakeK / Math.max(1e-3, turn3 * amount + brakeK);
    const fo = 1.1 * bk - 0.16 * (1 - bk), so = 1 - 0.75 * bk;
    let ox = right[0] * side * so + fwd[0] * fo, oy = right[1] * side * so + fwd[1] * fo, oz = right[2] * side * so + fwd[2] * fo;
    const ol = Math.hypot(ox, oy, oz) || 1;
    ox /= ol;
    oy /= ol;
    oz /= ol;
    const drive = Math.max(ac, brakeK);
    const outSp = (3 + 3.2 * drive) * power * B4(1, 0.9, 0.8), upSp = (4.6 + 4.1 * drive) * power * B4(1, 0.9, 0.62);
    const air = (back, follow = 0) => {
      const k = Math.max(0, 1 - back / vmag);
      p.ax = vel[0] * k;
      p.ay = vel[1] * k;
      p.az = vel[2] * k;
      p.aw = k > 0.3 ? turnW * follow / k : 0;
    };
    if (velValid && dt > 1e-4) {
      const kf = 1 - Math.exp(-dt * 10);
      for (let i = 0; i < 3; i++) acc3[i] += ((vel[i] - lastVel[i]) / dt - acc3[i]) * kf;
      const h2 = vel[0] * vel[0] + vel[2] * vel[2];
      turnW = h2 > 4 ? Math.max(-2.4, Math.min(2.4, (acc3[0] * vel[2] - acc3[2] * vel[0]) / h2)) : 0;
    } else {
      acc3[0] = acc3[1] = acc3[2] = 0;
      turnW = 0;
    }
    lastVel[0] = vel[0];
    lastVel[1] = vel[1];
    lastVel[2] = vel[2];
    velValid = true;
    let budget = MAX_PER_FRAME;
    if (strength > 0.02) {
      const r = sheet.rib, ka = Math.max(0, 1 - tune.back / vmag);
      if (!open) {
        stripSeed = rnd();
        trail = 0;
      }
      ribT += dt;
      let made = 0;
      while (ribT >= SHEET_STEP && made < 6) {
        ribT -= SHEET_STEP;
        made++;
        const f = clamp014(1 - ribT / Math.max(dt, 1e-4));
        r.t = ctx.time - dt * (1 - f);
        const af = 0.4 * bk - 0.2 * (1 - bk), as = side * 0.12 * (1 - bk);
        r.x = last.x + seg[0] * f + fwd[0] * af + right[0] * as;
        r.z = last.z + seg[2] * f + fwd[2] * af + right[2] * as;
        r.gy = g.h + g.gx * deltaX(r.x, g.x) + g.gz * (r.z - g.z);
        r.gx = g.gx;
        r.gz = g.gz;
        r.y = r.gy + 0.03;
        r.cx = vel[0] * ka;
        r.cy = vel[1] * ka;
        r.cz = vel[2] * ka;
        const m = trail + dist * f, pl = 0.6 + 0.52 * vn1(m * 0.9) + 0.3 * vn1(m * 2.9 + 31);
        const po = outSp * (0.8 + 0.2 * pl);
        r.ox = ox * po;
        r.oy = oy * po;
        r.oz = oz * po;
        r.up = upSp * pl;
        r.life = (0.44 + 0.2 * drive) * B4(1, 0.9, 0.66);
        r.strength = Math.min(1, strength * tune.sheetStrength * (0.9 + 0.2 * rnd()));
        r.u = m * 0.1 + stripSeed * 23;
        r.r = alb[0];
        r.g = alb[1];
        r.b = alb[2];
        r.scatter = B4(1, 0.7, 0.5);
        r.drag = B4(1.6, 1.5, 2);
        r.grav = B4(1.05, 1.25, 1.4);
        r.turn = ka > 0.3 ? turnW * tune.follow / ka : 0;
        sheet.push();
      }
      if (ribT >= SHEET_STEP) ribT = 0;
      trail += dist;
      open = true;
    } else if (open) {
      sheet.cut();
      open = false;
      ribT = 0;
    }
    let n = take("sheet", tune.sheet * q * strength * B4(1, 0.9, 0.7), dt, budget);
    budget -= n;
    for (let i = 0; i < n; i++) {
      const f = (i + rnd()) / n, e = 0.5 + 0.6 * Math.pow(rnd(), 0.6);
      place(f, -0.2 - rnd() * 0.3, side * rr(0.06, 0.2), rr(0.05, 0.2), dt);
      throwOut(ox, oy, oz, outSp * e * rr(0.8, 1.2), upSp * e * rr(0.8, 1.1));
      air(tune.back * rr(0.8, 1.6), tune.follow);
      p.drag = B4(rr(1.9, 2.6), rr(1.6, 2.1), rr(2.2, 3));
      p.grav = B4(0.42, 0.9, 1.2);
      p.size0 = rr(0.08, 0.14) * B4(1, 0.9, 0.8);
      p.size1 = rr(0.28, 0.5) * (0.6 + 0.4 * drive) * B4(1, 0.85, 0.5);
      p.life = rr(0.55, 1) * (0.7 + 0.3 * drive) * B4(1, 0.85, 0.55);
      p.a = rr(0.24, 0.4) * B4(1, 1.1, 0.6);
      p.soft = B4(0.9, 0.72, 0.7);
      p.stretch = B4(0.012, 0.012, 0.022);
      p.scatter = B4(1, 0.5, 0.5);
      puffs.commit();
    }
    n = take("thrown", tune.thrown * q * Math.pow(strength, 1.2) * B4(1, 0.85, 1.5), dt, budget);
    budget -= n;
    for (let i = 0; i < n; i++) {
      const f = (i + rnd()) / n, e = 0.5 + 0.85 * rnd();
      place(f, -0.1 - rnd() * 0.5, side * rr(0.04, 0.2), rr(0.03, 0.14), dt);
      throwOut(ox, oy, oz, outSp * e * rr(0.7, 1.4), upSp * e * rr(0.7, 1.2));
      air(tune.back * rr(0.3, 1.5), tune.follow * rr(0.7, 1));
      p.drag = B4(rr(1.1, 1.7), rr(1, 1.5), rr(0.9, 1.3));
      p.grav = B4(rr(0.8, 1), 1.25, 1.35);
      p.size0 = (4e-3 + 0.011 * rnd() * rnd()) * B4(1, 1.1, 1.2);
      p.size1 = p.size0 * rr(0.7, 1.2);
      p.life = rr(0.45, 0.95) * B4(1, 0.85, 0.6);
      p.a = B4(0.9, 0.95, 0.8);
      p.soft = B4(0.12, 0.1, 0.05);
      p.stretch = B4(0.011, 0.011, 0.02);
      p.scatter = B4(1.4, 0.6, 0.9);
      puffs.commit();
    }
    const mistK = Math.sqrt(S * (1 - W)), dustK = Math.sqrt((1 - S) * (1 - W));
    n = take("mist", tune.mist * q * strength * mistK, dt, budget);
    budget -= n;
    for (let i = 0; i < n; i++) {
      const f = (i + rnd()) / n;
      place(f, -rr(0.2, 0.6), side * rr(0.1, 0.4), rr(0.2, 0.5), dt);
      throwOut(ox, oy, oz, outSp * rr(0.5, 0.95), upSp * rr(0.45, 0.8));
      air(tune.back * rr(1.2, 2.4), tune.follow * 0.5);
      p.drag = rr(2.6, 3.6);
      p.grav = rr(0.03, 0.08);
      p.size0 = rr(0.2, 0.32);
      p.size1 = rr(0.6, 0.95) * (0.6 + 0.4 * drive);
      p.life = rr(0.8, 1.3);
      p.a = rr(0.055, 0.09) * mistK;
      p.soft = 1;
      p.scatter = 1.3;
      puffs.commit();
    }
    n = take("dust", tune.dust * q * Math.max(strength, 0.2 * amount * sstep(7, 13, speed)) * dustK, dt, budget);
    budget -= n;
    for (let i = 0; i < n; i++) {
      const f = (i + rnd()) / n;
      place(f, -rr(0.2, 0.7), side * rr(0, 0.4), rr(0.1, 0.3), dt);
      throwOut(ox, oy, oz, outSp * rr(0.35, 0.9), upSp * rr(0.12, 0.4));
      air(tune.back * rr(1.8, 4.5));
      p.r = dustAlb[0];
      p.g = dustAlb[1];
      p.b = dustAlb[2];
      p.drag = rr(2.2, 3.2);
      p.grav = rr(0.04, 0.09);
      p.size0 = rr(0.25, 0.4);
      p.size1 = rr(0.9, 1.5);
      p.life = rr(1.3, 2.3);
      p.a = rr(0.1, 0.16) * dustK;
      p.soft = 1;
      p.scatter = 0.7;
      puffs.commit();
    }
    const fastK = sstep(14, 30, speed);
    n = take("wake", tune.wake * q * loose * sstep(6.5, 11, speed) * (1 + fastK) * (1 - 0.85 * turn3) * (1 - brakeK) * B4(1, 0.9, 0.8), dt, budget);
    for (let i = 0; i < n; i++) {
      const f = (i + rnd()) / n, sd = rnd() < 0.5 ? -1 : 1, e = rr(0.6, 1.2) * power * (1 + 0.5 * fastK);
      place(f, rr(-0.45, 0.2), sd * rr(0.1, 0.2), rr(0.02, 0.08), dt);
      throwOut(right[0] * sd, right[1] * sd, right[2] * sd, rr(1.6, 3.4) * e, rr(1.6, 3.6) * e * B4(1, 0.8, 0.6));
      air(tune.back * rr(0.9, 2.4), tune.follow);
      if (i % 3 === 2) {
        p.drag = rr(1.1, 1.6);
        p.grav = B4(0.9, 1.25, 1.35);
        p.size0 = (4e-3 + 0.01 * rnd() * rnd()) * B4(1, 1.1, 1.2);
        p.size1 = p.size0;
        p.life = rr(0.35, 0.7);
        p.a = 0.9;
        p.soft = 0.1;
        p.stretch = 0.011;
        p.scatter = B4(1.4, 0.6, 0.9);
      } else {
        p.drag = B4(rr(3, 4.2), rr(2.2, 2.9), rr(2.4, 3));
        p.grav = B4(0.5, 1, 1.4);
        p.size0 = rr(0.05, 0.09);
        p.size1 = rr(0.22, 0.44) * B4(1, 0.85, 0.55);
        p.life = rr(0.4, 0.75) * B4(1, 0.85, 0.55);
        p.a = rr(0.26, 0.42) * B4(1, 1, 0.7);
        p.soft = B4(0.8, 0.65, 0.6);
        p.stretch = 0.02;
        p.scatter = B4(1, 0.45, 0.5);
      }
      puffs.commit();
    }
    last.x = pos[0];
    last.y = pos[1];
    last.z = pos[2];
    sheet.update();
  }
  function land(rider, impact) {
    if (!(impact > 1.5)) return;
    const g = ctx.ground, q = ctx.rate * tune.amount;
    const s = Math.min(1.25, Math.max(0.15, impact / 12)), s1 = Math.min(1, s);
    S = clamp014(g.snow);
    W = clamp014(g.wet);
    groundAlbedo(S, W, alb);
    {
      const pale = B4(0, 0.4, 0.1);
      alb[0] = lerp4(alb[0], 1, pale);
      alb[1] = lerp4(alb[1], 0.86, pale);
      alb[2] = lerp4(alb[2], 0.62, pale);
    }
    const turf = clamp014(g.grass ?? 0);
    if (turf > 0) {
      alb[0] = lerp4(alb[0], 0.22, turf);
      alb[1] = lerp4(alb[1], 0.3, turf);
      alb[2] = lerp4(alb[2], 0.1, turf);
    }
    const soft = (0.45 + 0.55 * sstep(0.05, 0.6, g.depth)) * (1 - 0.5 * turf);
    const nx = -g.gx, nz = -g.gz, nl = Math.hypot(nx, 1, nz);
    up[0] = nx / nl;
    up[1] = 1 / nl;
    up[2] = nz / nl;
    t1[0] = up[1];
    t1[1] = -up[0];
    t1[2] = 0;
    let l = Math.hypot(t1[0], t1[1]) || 1;
    t1[0] /= l;
    t1[1] /= l;
    t2[0] = up[1] * t1[2] - up[2] * t1[1];
    t2[1] = up[2] * t1[0] - up[0] * t1[2];
    t2[2] = up[0] * t1[1] - up[1] * t1[0];
    const gx0 = rider.position[0], gz0 = rider.position[2], gy0 = g.h;
    const vel = rider.velocity, vmag = Math.max(0.5, Math.hypot(vel[0], vel[1], vel[2]));
    const air = (back) => {
      const k = Math.max(0, 1 - back / vmag);
      p.ax = vel[0] * k;
      p.ay = Math.min(0, vel[1]) * k * 0.3;
      p.az = vel[2] * k;
    };
    const r0 = 0.35 + 0.3 * s1;
    const ring = (i, n2, rad, lift) => {
      const a = (i + rnd()) / n2 * 6.2832, c = Math.cos(a), sn = Math.sin(a);
      dir[0] = t1[0] * c + t2[0] * sn;
      dir[1] = t1[1] * c + t2[1] * sn;
      dir[2] = t1[2] * c + t2[2] * sn;
      puffs.begin();
      p.x = gx0 + dir[0] * rad + up[0] * lift;
      p.y = gy0 + dir[1] * rad + up[1] * lift;
      p.z = gz0 + dir[2] * rad + up[2] * lift;
      p.gy = gy0;
      p.gx = g.gx;
      p.gz = g.gz;
      p.r = alb[0];
      p.g = alb[1];
      p.b = alb[2];
    };
    const hv = Math.hypot(vel[0], vel[2]) || 1;
    const rear = () => (dir[0] * vel[0] + dir[2] * vel[2]) / hv < -0.25 && hv > 3;
    const fire = (out, upv, back) => {
      p.vx = dir[0] * out + up[0] * upv;
      p.vy = dir[1] * out + up[1] * upv;
      p.vz = dir[2] * out + up[2] * upv;
      air(back);
    };
    const rings = ctx.rings, rg = rings.r, kr = Math.max(0, 1 - 3 / vmag);
    for (let i = 0; i < (impact > 6 ? 2 : 1); i++) {
      rings.begin();
      rg.t = ctx.time + i * 0.05;
      rg.x = gx0 + up[0] * 0.1;
      rg.y = gy0 + up[1] * 0.1;
      rg.z = gz0 + up[2] * 0.1;
      rg.nx = up[0];
      rg.ny = up[1];
      rg.nz = up[2];
      rg.r0 = r0 * (i ? 0.6 : 1);
      rg.r1 = (1.5 + 3 * s1) * (i ? 0.6 : 1) * rr(0.9, 1.1);
      rg.width = (0.26 + 0.3 * s1) * (i ? 0.8 : 1);
      rg.life = (0.5 + 0.35 * s1) * (i ? 0.8 : 1);
      rg.dust = 1;
      rg.power = (0.45 + 0.3 * s1) * soft * (1 - 0.5 * W);
      rg.cr = lerp4(alb[0], 0.98, 0.3);
      rg.cg = lerp4(alb[1], 0.93, 0.3);
      rg.cb = lerp4(alb[2], 0.86, 0.3);
      rg.ax = vel[0] * kr;
      rg.az = vel[2] * kr;
      rg.ay = g.gx * rg.ax + g.gz * rg.az;
      rings.commit();
    }
    const hs = heroFx.style;
    if (hs) {
      rings.begin();
      rg.t = ctx.time;
      rg.x = gx0 + up[0] * 0.16;
      rg.y = gy0 + up[1] * 0.16;
      rg.z = gz0 + up[2] * 0.16;
      rg.nx = up[0];
      rg.ny = up[1];
      rg.nz = up[2];
      rg.r0 = r0 * 0.7;
      rg.r1 = 1.9 + 2.8 * s1;
      rg.width = 0.08 + 0.06 * s1;
      rg.life = 0.36 + 0.16 * s1;
      rg.dust = 0;
      rg.power = 3.2 + 1.4 * s1;
      rg.cr = hs.ringCol[0];
      rg.cg = hs.ringCol[1];
      rg.cb = hs.ringCol[2];
      rg.ax = vel[0] * kr;
      rg.az = vel[2] * kr;
      rg.ay = g.gx * rg.ax + g.gz * rg.az;
      rings.commit();
      const spk = ctx.sparks, sp = spk.p, sn = Math.round((22 + 34 * s1) * ctx.rate);
      for (let i = 0; i < sn; i++) {
        const a = (i + rnd()) / sn * 6.2832, cs = Math.cos(a), sn2 = Math.sin(a);
        const dx = t1[0] * cs + t2[0] * sn2, dy = t1[1] * cs + t2[1] * sn2, dz = t1[2] * cs + t2[2] * sn2;
        const col = i % 3 === 0 ? hs.secondary : hs.primary;
        spk.begin();
        sp.x = gx0 + dx * rr(0.25, 0.65) + up[0] * 0.15;
        sp.y = gy0 + dy * rr(0.25, 0.65) + up[1] * 0.15;
        sp.z = gz0 + dz * rr(0.25, 0.65) + up[2] * 0.15;
        const out = rr(4, 11) * (0.55 + 0.55 * s1), upv = rr(2.2, 6.2) * (0.5 + 0.5 * s1);
        sp.vx = dx * out + up[0] * upv + vel[0] * 0.35;
        sp.vy = dy * out + up[1] * upv + vel[1] * 0.15;
        sp.vz = dz * out + up[2] * upv + vel[2] * 0.35;
        sp.drag = rr(1.5, 2.8);
        sp.grav = hs.auraMode === "stardust" || hs.auraMode === "foxfire" ? 0.18 : 0.72;
        sp.size0 = rr(0.055, 0.115);
        sp.size1 = 0.015;
        sp.life = rr(0.45, 0.95);
        sp.r = col[0];
        sp.g = col[1];
        sp.b = col[2];
        sp.a = rr(2.6, 4.4);
        sp.stretch = hs.auraMode === "slash" || hs.auraMode === "lightning" ? 0.045 : 0.014;
        sp.twinkle = hs.auraMode === "stardust" || hs.auraMode === "foxfire" ? 0.85 : 0.35;
        sp.gy = gy0;
        sp.gx = g.gx;
        sp.gz = g.gz;
        spk.commit();
      }
    }
    let n = Math.round((24 + 62 * s1) * q * soft);
    for (let i = 0; i < n; i++) {
      ring(i, n, r0 * rr(0.7, 1.2), 0.07);
      if (rear() && rnd() < 0.65) continue;
      fire(rr(3.4, 8) * (0.5 + 0.6 * s), rr(0.5, 1.7) * (0.4 + 0.6 * s), rr(2.5, 6));
      p.drag = B4(rr(3.2, 4.4), rr(2.6, 3.4), 3);
      p.grav = B4(0.05, 0.22, 0.8);
      p.size0 = rr(0.1, 0.16);
      p.size1 = rr(0.32, 0.66) * Math.sqrt(s1 + 0.2) * B4(1, 0.9, 0.6);
      p.life = rr(0.5, 0.95) * B4(1, 1.15, 0.6);
      p.a = rr(0.24, 0.38);
      p.soft = B4(0.9, 0.75, 0.6);
      p.stretch = 0.016;
      p.scatter = B4(0.7, 0.45, 0.35);
      puffs.commit();
    }
    n = Math.round((30 + 110 * s1) * q * soft);
    for (let i = 0; i < n; i++) {
      ring(i, n, r0 * rr(0.8, 1.1), 0.08);
      fire(rr(3, 10) * (0.45 + 0.6 * s), rr(0.5, 3.4) * (0.4 + 0.6 * s), rr(1.5, 6));
      p.drag = rr(0.8, 1.5);
      p.grav = B4(0.9, 1.2, 1.3);
      p.size0 = (7e-3 + 0.017 * rnd() * rnd()) * B4(1, 0.95, 1.3);
      p.size1 = p.size0 * rr(0.7, 1.2);
      p.life = rr(0.45, 1);
      p.a = 0.9;
      p.soft = 0.1;
      p.stretch = 0.011;
      p.scatter = B4(1.2, 0.5, 0.7);
      puffs.commit();
    }
    if (impact > 8) {
      n = Math.round((8 + 22 * clamp014((impact - 8) / 6)) * q * soft);
      for (let i = 0; i < n; i++) {
        ring(i, n, r0 * rr(0.5, 1.1), 0.1);
        fire(rr(2, 6.5), rr(3, 7), rr(1, 5));
        p.drag = rr(0.3, 0.6);
        p.grav = 1;
        p.size0 = rr(0.01, 0.022);
        p.size1 = p.size0 * 0.8;
        p.life = rr(0.9, 1.5);
        p.a = 1;
        p.soft = 0.05;
        p.stretch = 8e-3;
        p.scatter = B4(0.9, 0.4, 0.5);
        puffs.commit();
      }
    }
    last.valid = false;
    sheet.cut();
  }
  const dir = [0, 0, 0];
  return {
    tune,
    update,
    sheet,
    onEvent(ev, frame2) {
      if (ev.type === "land" && frame2.rider && frame2.rider.present) land(frame2.rider, ev.impact ?? 4);
    },
    dispose() {
      sheet.dispose();
    }
  };
}
var MAX_PER_FRAME;
var init_spray = __esm({
  "src/fx/spray.js"() {
    init_space();
    init_core();
    init_sheet();
    MAX_PER_FRAME = 240;
  }
});

// src/fx/jet.js
function createJet(ctx) {
  const { puffs, sparks, rings } = ctx;
  const p = puffs.p, sp = sparks.p, rg = rings.r;
  const boostU = uniform(0);
  const LAYERS = 3;
  const nozzles = (ctx.opts.nozzles && ctx.opts.nozzles.length ? ctx.opts.nozzles : DEFAULT_NOZZLES).slice(0, MAX_NOZZLES).map((n) => {
    const d = n.direction ?? [0, -1, 0], l = Math.hypot(d[0], d[1], d[2]) || 1;
    return { joint: JOINT_INDEX[n.joint] ?? JOINT_INDEX.Chest, pos: [...n.position ?? [0, 0, 0]], dir: [d[0] / l, d[1] / l, d[2] / l], w: [0, 0, 0], d: [0, -1, 0], last: [0, 0, 0], valid: false, acc: 0 };
  });
  const tune = {
    length: 1.56,
    radius: 0.082,
    brightness: 0.98,
    smokePerMetre: 1.4,
    smokePerSecond: 24,
    blastPerSecond: 320,
    blastHeight: 6,
    washHeight: 4.5,
    washEvery: 0.13,
    // ground wash rings: below this height, one every so many seconds
    trailFrom: 5,
    trailSpeed: 11,
    trailLife: 4,
    trailStep: 0.85
    // vapour trail: from this height above ground, seconds it stays, metres between puffs
  };
  const geo = new InstancedBufferGeometry();
  {
    const pos = new Float32Array((NU + 1) * (NV + 1) * 3), idx2 = [];
    for (let j = 0; j <= NV; j++) for (let i = 0; i <= NU; i++) {
      const o = (j * (NU + 1) + i) * 3;
      pos[o] = i / NU;
      pos[o + 1] = j / NV;
    }
    for (let j = 0; j < NV; j++) for (let i = 0; i < NU; i++) {
      const a = j * (NU + 1) + i, b = a + 1, c = a + NU + 1, d = c + 1;
      idx2.push(a, c, b, b, c, d);
    }
    geo.setAttribute("position", new BufferAttribute(pos, 3));
    geo.setIndex(idx2);
  }
  const nozArr = new Float32Array(MAX_NOZZLES * LAYERS * 4), dirArr = new Float32Array(MAX_NOZZLES * LAYERS * 4);
  const nozAttr = new InstancedBufferAttribute(nozArr, 4), dirAttr = new InstancedBufferAttribute(dirArr, 4);
  nozAttr.setUsage(DynamicDrawUsage);
  dirAttr.setUsage(DynamicDrawUsage);
  geo.setAttribute("aNoz", nozAttr);
  geo.setAttribute("aDir", dirAttr);
  geo.instanceCount = nozzles.length * LAYERS;
  const noise = noiseAtlas();
  const vF = varyingProperty("vec4", "jetF");
  const vG = varyingProperty("vec4", "jetG");
  const mat = premultiplied(new MeshBasicNodeMaterial());
  mat.side = DoubleSide;
  const DIAMOND = 0.2;
  mat.vertexNode = Fn(() => {
    const aNoz = attribute("aNoz", "vec4"), aDir = attribute("aDir", "vec4");
    const u = positionGeometry.x, v = positionGeometry.y;
    const layer = aNoz.w.fract().mul(LAYERS).round(), id = aNoz.w.floor(), thrust = aDir.w;
    const shell = smoothstep2(float(0.5), float(0.6), layer).mul(smoothstep2(float(1.4), float(1.5), layer).oneMinus()), halo = smoothstep2(float(1.5), float(1.6), layer);
    const t = fxTime;
    const flick = sin(t.mul(71).add(id.mul(2.3))).mul(0.06).add(sin(t.mul(113.7).add(id.mul(5.1))).mul(0.045)).add(sin(t.mul(23.1).add(id)).mul(0.04)).add(1).toVar();
    const len2 = thrust.mul(tune.length).add(0.14).mul(mix(float(1), float(0.58), shell)).mul(mix(float(1), float(1.08), halo)).mul(boostU.mul(0.42).add(1)).mul(flick).toVar();
    const rad0 = thrust.mul(0.35).add(0.55).mul(tune.radius).mul(mix(float(1), float(0.28), shell)).mul(mix(float(1), float(1.68), halo)).mul(boostU.mul(0.14).add(1));
    const sMetres = v.mul(len2);
    const node = pow(abs(sin(sMetres.div(thrust.mul(0.6).add(0.4).mul(DIAMOND)).mul(3.14159))), 1.4);
    const pinch = float(1).sub(node.oneMinus().mul(0.13).mul(exp(v.mul(-3.2))).mul(halo.oneMinus()));
    const bulge = exp(pow(v.sub(0.11).div(0.12), 2).negate()).mul(0.55).add(1);
    const rad = rad0.mul(bulge).mul(pow(v.oneMinus().max(0), 0.55)).mul(pinch).mul(smoothstep2(float(-0.02), float(0.06), v).mul(0.2).add(0.8));
    const d = normalize2(aDir.xyz);
    const helper = select(abs(d.y).lessThan(0.9), vec3(0, 1, 0), vec3(1, 0, 0));
    const b1 = normalize2(cross(d, helper)).toVar(), b2 = cross(d, b1).toVar();
    const a = u.mul(6.28318);
    const radial = b1.mul(cos(a)).add(b2.mul(sin(a))).toVar();
    const whip = b1.mul(sin(v.mul(8).sub(t.mul(43)).add(id.mul(1.7)))).add(b2.mul(cos(v.mul(6.5).sub(t.mul(37))))).mul(v.mul(v).mul(len2).mul(0.032));
    // Seat plasma cone cleanly at nozzle rim (+0.06m) with zero floating disconnect
    const flat = aNoz.xyz.add(d.mul(sMetres.add(0.06))).add(radial.mul(rad)).add(whip);
    const ang = bendAngle(aNoz.xyz);
    const bent = bendPoint(aNoz.xyz).add(bendTurn(flat.sub(aNoz.xyz), ang)).toVar();
    const camVec = cameraPosition.sub(bent);
    const camDist = length(camVec).max(1e-3);
    const nearFade = smoothstep2(float(0.65), float(1.9), camDist);
    const facing = abs(dot(bendTurn(radial, ang), camVec.div(camDist)));
    vF.assign(vec4(facing, v, layer, thrust));
    vG.assign(vec4(u, len2, flick, dot(airTr(bent), vec3(1 / 3)).div(exposure3.max(0.05)).mul(0.42).mul(nearFade)));
    return select(thrust.greaterThan(4e-3), toClip(bent), vec4(0, 0, -4, 1));
  })();
  mat.outputNode = Fn(() => {
    const facing = vF.x, v = vF.y, layer = vF.z, thrust = vF.w, len2 = vG.y;
    const isCore = smoothstep2(float(0.5), float(0.6), layer).mul(smoothstep2(float(1.4), float(1.5), layer).oneMinus());
    const isHalo = smoothstep2(float(1.5), float(1.6), layer);
    const n1 = noise.sample(vec2(v.mul(len2).mul(1.25).sub(fxTime.mul(8.5)), vG.x.mul(2.5)));
    const n2 = noise.sample(vec2(v.mul(len2).mul(2.4).sub(fxTime.mul(13.5)), vG.x.mul(4.5).add(0.37)));
    const turb = n1.b.mul(0.65).add(n2.r.mul(0.45)).add(0.35);
    const sMetres = v.mul(len2);
    const spacing = thrust.mul(0.6).add(0.4).mul(DIAMOND).mul(boostU.mul(0.3).oneMinus());
    const diamond = pow(abs(cos(sMetres.div(spacing).mul(3.14159))), 4).mul(exp(v.mul(mix(float(-3.4), float(-2.1), boostU))));
    const fade = pow(v.oneMinus().max(0), 0.65).mul(smoothstep2(float(0), float(0.08), v));
    const base = uJetBase, mid2 = mix(uJetMid, uJetBase.mul(0.65).add(uJetMid.mul(0.55)), boostU), tail = mix(uJetTail, uJetMid.mul(0.65), boostU);
    const ramp3 = mix(mix(base, mid2, smoothstep2(float(0.06), float(0.36), v)), tail, smoothstep2(float(0.4), float(0.95), v));
    const rim = pow(facing.oneMinus().max(0), 1.5).mul(0.85).add(pow(facing, 1.2).mul(0.42)).mul(smoothstep2(float(0.04), float(0.22), facing));
    const sheath = ramp3.mul(turb).mul(fade).mul(2.2).mul(rim);
    const core = mix(vec3(1, 0.98, 0.94), uJetCore, smoothstep2(float(0.18), float(0.95), v)).mul(diamond.mul(3.4).add(0.75)).mul(fade).mul(2.4).mul(pow(facing, 1.35));
    const halo = mix(uJetHalo, ramp3, 0.35).mul(pow(facing, 2.0)).mul(fade).mul(n1.r.mul(0.6).add(0.45)).mul(0.58);
    const power = thrust.mul(0.7).add(0.3).mul(vG.z).mul(tune.brightness).mul(vG.w).mul(boostU.mul(0.22).add(1));
    const sheathA = smoothstep2(float(0.06), float(0.42), facing).mul(fade).mul(thrust).mul(0.72).clamp(0, 0.76);
    const haloA = pow(facing, 1.9).mul(fade).mul(thrust).mul(0.56).clamp(0, 0.62);
    const coreA = pow(facing, 1.6).mul(fade).mul(thrust).mul(0.24).clamp(0, 0.28);
    const jetA = mix(mix(sheathA, coreA, isCore), haloA, isHalo);
    const flameRgb = mix(mix(sheath, core, isCore), halo, isHalo).mul(power).mul(0.46);
    return vec4(uHeroInk.mul(jetA).add(flameRgb), jetA);
  })();
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 30;
  mesh.name = "fx.jet.flames";
  mesh.castShadow = mesh.receiveShadow = false;
  mesh.visible = false;
  ctx.group.add(mesh);
  let level = 0, sputter = 0, sputterT = 0, blastAcc = 0, billowAcc = 0, boost = 0, washT = 0, machT = 0, trailAcc = 0;
  const trailLast = [0, 0, 0];
  let trailValid = false, axial = 0;
  const alb = [1, 1, 1], t1 = [1, 0, 0], t2 = [0, 0, 1], up = [0, 1, 0], mid = [0, 0, 0], mdir = [0, -1, 0];
  function nozzleWorld(rider) {
    const bones = rider.bones;
    const given = ctx.live && ctx.live.nozzles;
    if (given && given.length) {
      for (let i = 0; i < nozzles.length; i++) {
        const n = nozzles[i], gN = given[Math.min(i, given.length - 1)], d = gN.direction, l = Math.hypot(d[0], d[1], d[2]) || 1;
        n.w[0] = gN.position[0];
        n.w[1] = gN.position[1];
        n.w[2] = gN.position[2];
        n.d[0] = d[0] / l;
        n.d[1] = d[1] / l;
        n.d[2] = d[2] / l;
      }
      return;
    }
    for (const n of nozzles) {
      const o = n.joint * 16;
      const ok = bones && bones.length >= o + 16 && bones[o + 15] !== 0 && Number.isFinite(bones[o + 12]);
      if (ok) {
        const m = bones, x = n.pos[0], y = n.pos[1], z = n.pos[2], dx = n.dir[0], dy = n.dir[1], dz = n.dir[2];
        n.w[0] = m[o] * x + m[o + 4] * y + m[o + 8] * z + m[o + 12];
        n.w[1] = m[o + 1] * x + m[o + 5] * y + m[o + 9] * z + m[o + 13];
        n.w[2] = m[o + 2] * x + m[o + 6] * y + m[o + 10] * z + m[o + 14];
        n.d[0] = m[o] * dx + m[o + 4] * dy + m[o + 8] * dz;
        n.d[1] = m[o + 1] * dx + m[o + 5] * dy + m[o + 9] * dz;
        n.d[2] = m[o + 2] * dx + m[o + 6] * dy + m[o + 10] * dz;
      } else {
        const f = rider.forward, u = rider.up, P0 = rider.position;
        const rx = u[1] * f[2] - u[2] * f[1], ry = u[2] * f[0] - u[0] * f[2], rz = u[0] * f[1] - u[1] * f[0];
        const x = n.pos[0], y = n.pos[1] + 1, z = n.pos[2];
        n.w[0] = P0[0] + rx * x + u[0] * y + f[0] * z;
        n.w[1] = P0[1] + ry * x + u[1] * y + f[1] * z;
        n.w[2] = P0[2] + rz * x + u[2] * y + f[2] * z;
        n.d[0] = rx * n.dir[0] + u[0] * n.dir[1] + f[0] * n.dir[2];
        n.d[1] = ry * n.dir[0] + u[1] * n.dir[1] + f[1] * n.dir[2];
        n.d[2] = rz * n.dir[0] + u[2] * n.dir[1] + f[2] * n.dir[2];
      }
      const l = Math.hypot(n.d[0], n.d[1], n.d[2]) || 1;
      n.d[0] /= l;
      n.d[1] /= l;
      n.d[2] /= l;
    }
  }
  function smokePuff(n, f, dt, rider, hot, dark) {
    const g = ctx.ground, L2 = (0.16 + level * tune.length) * rr(0.55, 1);
    puffs.begin();
    p.t = ctx.time - dt * (1 - f);
    p.x = n.last[0] + deltaX(n.w[0], n.last[0]) * f + n.d[0] * L2;
    p.y = n.last[1] + (n.w[1] - n.last[1]) * f + n.d[1] * L2;
    p.z = n.last[2] + (n.w[2] - n.last[2]) * f + n.d[2] * L2;
    const v = rr(3, 8.5) * (0.4 + 0.6 * level);
    p.vx = n.d[0] * v + rider.velocity[0] * 0.22 + rr(-0.6, 0.6);
    p.vy = n.d[1] * v + rider.velocity[1] * 0.22 + rr(-0.4, 0.6);
    p.vz = n.d[2] * v + rider.velocity[2] * 0.22 + rr(-0.6, 0.6);
    p.drag = rr(2.6, 3.8);
    p.grav = rr(-0.08, -0.03);
    p.size0 = rr(0.09, 0.15);
    p.size1 = rr(0.35, 0.75);
    p.life = rr(1, 2);
    p.a = dark ? 0.5 : rr(0.08, 0.15) * (1 - 0.6 * axial);
    p.soft = 1;
    p.stretch = 0.03;
    p.heat = hot * 0.4 * (1 - 0.9 * axial);
    p.scatter = 0.6;
    const c = dark ? 0.24 : rr(0.56, 0.72);
    const st = heroFx.style.smokeTint;
    p.r = c * (0.45 + 0.55 * st[0]);
    p.g = c * (0.45 + 0.55 * st[1]);
    p.b = c * (0.45 + 0.55 * st[2]);
    if (g.above < 14) {
      p.gy = g.h + g.gx * deltaX(p.x, g.x) + g.gz * (p.z - g.z);
      p.gx = g.gx;
      p.gz = g.gz;
    }
    puffs.commit();
  }
  function crack(rider) {
    for (const n of nozzles) {
      sparks.begin();
      sp.x = n.w[0] + n.d[0] * 0.1;
      sp.y = n.w[1] + n.d[1] * 0.1;
      sp.z = n.w[2] + n.d[2] * 0.1;
      sp.vx = rider.velocity[0];
      sp.vy = rider.velocity[1];
      sp.vz = rider.velocity[2];
      sp.drag = 0.05;
      sp.grav = 0;
      sp.size0 = 0.14;
      sp.size1 = 0.42;
      sp.life = 0.10;
      const hs = heroFx.style;
      sp.r = hs.highlight[0];
      sp.g = hs.highlight[1];
      sp.b = hs.highlight[2];
      sp.a = 3.8 * (1 - 0.6 * axial);
      sparks.commit();
      const k = Math.round(22 * ctx.rate);
      for (let i = 0; i < k; i++) {
        sparks.begin();
        sp.x = n.w[0];
        sp.y = n.w[1];
        sp.z = n.w[2];
        const v = rr(7, 21);
        sp.vx = n.d[0] * v + rr(-3.4, 3.4) + rider.velocity[0] * 0.5;
        sp.vy = n.d[1] * v + rr(-3.4, 3.4) + rider.velocity[1] * 0.5;
        sp.vz = n.d[2] * v + rr(-3.4, 3.4) + rider.velocity[2] * 0.5;
        sp.drag = rr(1.5, 3);
        sp.grav = hs.auraMode === "stardust" || hs.auraMode === "foxfire" ? 0.12 : 0.55;
        sp.size0 = rr(0.055, 0.115);
        sp.size1 = 0.015;
        sp.life = rr(0.28, 0.65);
        const col = i % 3 === 0 ? hs.secondary : hs.primary;
        sp.r = col[0];
        sp.g = col[1];
        sp.b = col[2];
        sp.a = rr(3.4, 6.0);
        sp.stretch = hs.auraMode === "slash" || hs.auraMode === "lightning" ? 0.048 : 0.018;
        sp.twinkle = hs.auraMode === "stardust" || hs.auraMode === "foxfire" ? 0.8 : 0.35;
        if (ctx.ground.above < 8) {
          sp.gy = ctx.ground.h;
          sp.gx = ctx.ground.gx;
          sp.gz = ctx.ground.gz;
        }
        sparks.commit();
      }
      const d = n.d, hx = Math.abs(d[1]) < 0.9 ? 0 : 1, hy = Math.abs(d[1]) < 0.9 ? 1 : 0;
      let ax = d[1] * 0 - d[2] * hy, ay = d[2] * hx - d[0] * 0, az = d[0] * hy - d[1] * hx;
      const al = Math.hypot(ax, ay, az) || 1;
      ax /= al;
      ay /= al;
      az /= al;
      const bx = d[1] * az - d[2] * ay, by = d[2] * ax - d[0] * az, bz = d[0] * ay - d[1] * ax;
      const m = Math.round(10 * ctx.rate);
      for (let i = 0; i < m; i++) {
        const a = (i + rnd()) / m * 6.2832, c = Math.cos(a), s = Math.sin(a), v = rr(3.5, 7);
        puffs.begin();
        p.x = n.w[0] + d[0] * 0.12;
        p.y = n.w[1] + d[1] * 0.12;
        p.z = n.w[2] + d[2] * 0.12;
        p.vx = (ax * c + bx * s) * v + d[0] * 3 + rider.velocity[0] * 0.6;
        p.vy = (ay * c + by * s) * v + d[1] * 3 + rider.velocity[1] * 0.6;
        p.vz = (az * c + bz * s) * v + d[2] * 3 + rider.velocity[2] * 0.6;
        p.drag = rr(6, 8);
        p.grav = -0.03;
        p.size0 = 0.07;
        p.size1 = rr(0.4, 0.6);
        p.life = rr(0.35, 0.6);
        p.a = 0.3;
        p.heat = 0.55;
        p.scatter = 0.6;
        p.stretch = 0.03;
        p.r = 0.72;
        p.g = 0.71;
        p.b = 0.72;
        puffs.commit();
      }
    }
  }
  function groundBlast(rider, dt) {
    const g = ctx.ground;
    if (!(g.above < tune.blastHeight) || level < 0.05) {
      blastAcc = billowAcc = 0;
      return;
    }
    const k = 1 - Math.max(0, g.above) / tune.blastHeight, s = level * k * k;
    const hN = Math.max(0.2, mid[1] - g.h), reach2 = Math.min(2.4, hN / Math.max(0.35, -mdir[1]));
    let cx = mid[0] + mdir[0] * reach2, cz = mid[2] + mdir[2] * reach2;
    const cy = g.h + g.gx * deltaX(cx, g.x) + g.gz * (cz - g.z);
    const S = clamp014(g.snow), W = clamp014(g.wet), soft = 0.25 + 0.75 * clamp014(g.depth);
    const B4 = (snow, sand, slush) => lerp4(lerp4(sand, snow, S), slush, W);
    groundAlbedo(S, W, alb);
    const nl = Math.hypot(g.gx, 1, g.gz);
    up[0] = -g.gx / nl;
    up[1] = 1 / nl;
    up[2] = -g.gz / nl;
    t1[0] = up[1];
    t1[1] = -up[0];
    t1[2] = 0;
    const l = Math.hypot(t1[0], t1[1]) || 1;
    t1[0] /= l;
    t1[1] /= l;
    t2[0] = up[1] * t1[2] - up[2] * t1[1];
    t2[1] = up[2] * t1[0] - up[0] * t1[2];
    t2[2] = up[0] * t1[1] - up[1] * t1[0];
    const rim = 0.3 + 0.5 * (1 - k) + 0.25 * s;
    washT -= dt;
    if (g.above < tune.washHeight && washT <= 0) {
      const kw = 1 - Math.max(0, g.above) / tune.washHeight, sw = level * (0.35 + 0.65 * kw) * (0.4 + 0.6 * soft);
      washT = tune.washEvery * rr(0.8, 1.25);
      rings.begin();
      rg.x = cx + up[0] * 0.12;
      rg.y = cy + up[1] * 0.12;
      rg.z = cz + up[2] * 0.12;
      rg.nx = up[0];
      rg.ny = up[1];
      rg.nz = up[2];
      rg.r0 = rim * 0.8;
      rg.r1 = (2.6 + 2.6 * kw) * (0.7 + 0.3 * level) * rr(0.85, 1.15);
      rg.width = rr(0.3, 0.5);
      rg.life = rr(0.55, 0.8);
      rg.dust = 1;
      rg.power = 0.62 * sw * (1 - 0.5 * W);
      rg.cr = lerp4(alb[0], 0.98, 0.3);
      rg.cg = lerp4(alb[1], 0.93, 0.3);
      rg.cb = lerp4(alb[2], 0.86, 0.3);
      rg.ax = rider.velocity[0] * 0.55;
      rg.az = rider.velocity[2] * 0.55;
      rings.commit();
    }
    blastAcc += tune.blastPerSecond * ctx.rate * s * soft * dt;
    let n = Math.min(160, Math.floor(blastAcc));
    blastAcc -= Math.floor(blastAcc);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832, c = Math.cos(a), sn = Math.sin(a), dx = t1[0] * c + t2[0] * sn, dy = t1[1] * c + t2[1] * sn, dz = t1[2] * c + t2[2] * sn;
      const r = rim * rr(0.6, 1.5), grit = rnd() < 0.5;
      puffs.begin();
      p.t = ctx.time - dt * rnd();
      p.x = cx + dx * r + up[0] * 0.07;
      p.y = cy + dy * r + up[1] * 0.07;
      p.z = cz + dz * r + up[2] * 0.07;
      p.gy = cy;
      p.gx = g.gx;
      p.gz = g.gz;
      p.r = alb[0];
      p.g = alb[1];
      p.b = alb[2];
      const v = rr(5, 13) * (0.45 + 0.55 * s) * (grit ? 1.25 : 1), vu = grit ? rr(1, 4.5) : rr(0.2, 2.1);
      p.vx = dx * v + up[0] * vu;
      p.vy = dy * v + up[1] * vu;
      p.vz = dz * v + up[2] * vu;
      p.ax = rider.velocity[0] * 0.55;
      p.az = rider.velocity[2] * 0.55;
      if (grit) {
        p.drag = rr(1, 1.5);
        p.grav = B4(0.7, 1.1, 1.2);
        p.size0 = (6e-3 + 0.018 * rnd() * rnd()) * B4(1, 0.9, 1.3);
        p.size1 = p.size0;
        p.life = rr(0.4, 0.85);
        p.a = 0.9;
        p.soft = 0.1;
        p.stretch = 0.011;
        p.scatter = B4(1.4, 0.3, 0.7);
      } else {
        p.drag = rr(2.6, 3.8);
        p.grav = B4(0.14, 0.5, 0.9);
        p.size0 = rr(0.1, 0.2);
        p.size1 = rr(0.6, 1.2) * B4(1, 1, 0.6);
        p.life = rr(0.6, 1.3) * B4(1, 1.25, 0.6);
        p.a = rr(0.3, 0.46);
        p.soft = B4(0.9, 0.9, 0.5);
        p.stretch = 0.03;
        p.scatter = B4(1.2, 0.45, 0.5);
      }
      puffs.commit();
    }
    billowAcc += 26 * ctx.rate * s * soft * (1 - W) * dt;
    n = Math.min(20, Math.floor(billowAcc));
    billowAcc -= Math.floor(billowAcc);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832, c = Math.cos(a), sn = Math.sin(a), dx = t1[0] * c + t2[0] * sn, dy = t1[1] * c + t2[1] * sn, dz = t1[2] * c + t2[2] * sn;
      const r = rim * rr(1.6, 3.2);
      puffs.begin();
      p.t = ctx.time - dt * rnd();
      p.x = cx + dx * r + up[0] * 0.2;
      p.y = cy + dy * r + up[1] * 0.2;
      p.z = cz + dz * r + up[2] * 0.2;
      p.gy = cy;
      p.gx = g.gx;
      p.gz = g.gz;
      p.r = lerp4(alb[0], 0.95, 0.25);
      p.g = lerp4(alb[1], 0.9, 0.25);
      p.b = lerp4(alb[2], 0.85, 0.25);
      const v = rr(1.2, 3.4), vu = rr(1.4, 4.2) * (0.5 + 0.5 * s);
      p.vx = dx * v + up[0] * vu;
      p.vy = dy * v + up[1] * vu;
      p.vz = dz * v + up[2] * vu;
      p.ax = rider.velocity[0] * 0.3;
      p.az = rider.velocity[2] * 0.3;
      p.drag = rr(2.4, 3.4);
      p.grav = B4(0.05, 0.1, 0.3);
      p.size0 = rr(0.3, 0.5);
      p.size1 = rr(1.3, 2.2);
      p.life = rr(1.5, 2.6);
      p.a = rr(0.12, 0.2);
      p.soft = 1;
      p.scatter = B4(1.5, 0.5, 0.5);
      puffs.commit();
    }
  }
  function update(frame2) {
    const rider = frame2.rider, jet = frame2.jet, dt = ctx.dt;
    if (!rider || !rider.present) {
      level = 0;
      mesh.visible = false;
      for (const n of nozzles) n.valid = false;
      return;
    }
    const target = jet && jet.on ? Math.max(0.12, clamp014(jet.thrust ?? 1)) : 0;
    level += (target - level) * (1 - Math.exp(-dt * (target > level ? 22 : 11)));
    if (level < 4e-3) level = 0;
    boost += ((jet && jet.on && jet.boosting ? 1 : 0) - boost) * (1 - Math.exp(-dt * 9));
    boostU.value = boost;
    nozzleWorld(rider);
    mid[0] = mid[1] = mid[2] = 0;
    mdir[0] = mdir[1] = mdir[2] = 0;
    for (const n of nozzles) {
      mid[0] += n.w[0] / nozzles.length;
      mid[1] += n.w[1] / nozzles.length;
      mid[2] += n.w[2] / nozzles.length;
      mdir[0] += n.d[0];
      mdir[1] += n.d[1];
      mdir[2] += n.d[2];
    }
    const ml = Math.hypot(mdir[0], mdir[1], mdir[2]) || 1;
    mdir[0] /= ml;
    mdir[1] /= ml;
    mdir[2] /= ml;
    {
      const c = ctx.cam.flat, ex = deltaX(mid[0], c[0]), ey = mid[1] - c[1], ez = mid[2] - c[2], el = Math.hypot(ex, ey, ez) || 1;
      const al = Math.abs(ex * mdir[0] + ey * mdir[1] + ez * mdir[2]) / el;
      axial = clamp014((al - 0.55) / 0.37);
      axial = axial * axial * (3 - 2 * axial);
    }
    mesh.visible = level > 0;
    nozzles.forEach((n, i) => {
      for (let sh = 0; sh < LAYERS; sh++) {
        const o = (i * LAYERS + sh) * 4;
        nozArr[o] = n.w[0];
        nozArr[o + 1] = n.w[1];
        nozArr[o + 2] = n.w[2];
        nozArr[o + 3] = i + sh / LAYERS + 0.02;
        dirArr[o] = n.d[0];
        dirArr[o + 1] = n.d[1];
        dirArr[o + 2] = n.d[2];
        dirArr[o + 3] = level;
      }
    });
    nozAttr.needsUpdate = true;
    dirAttr.needsUpdate = true;
    for (const n of nozzles) {
      if (!n.valid || ctx.teleported) {
        n.valid = true;
        n.last[0] = n.w[0];
        n.last[1] = n.w[1];
        n.last[2] = n.w[2];
        n.acc = 0;
        continue;
      }
      const moved = Math.hypot(deltaX(n.w[0], n.last[0]), n.w[1] - n.last[1], n.w[2] - n.last[2]);
      if (level > 0.02 && moved < 14) {
        n.acc += (tune.smokePerMetre * moved + tune.smokePerSecond * dt) * level * ctx.rate;
        const k = Math.min(40, Math.floor(n.acc));
        n.acc -= Math.floor(n.acc);
        for (let i = 0; i < k; i++) smokePuff(n, (i + rnd()) / k, dt, rider, 1, false);
        const hs = heroFx.style;
        const rateMul = hs.auraMode === "slash" ? 0.38 : hs.auraMode === "basswave" ? 0.52 : 0.85;
        n.sparkAcc = (n.sparkAcc || 0) + (26 + 26 * boost) * rateMul * level * ctx.rate * dt;
        const sk = Math.min(8, Math.floor(n.sparkAcc));
        n.sparkAcc -= sk;
        for (let i = 0; i < sk; i++) {
          const f = (i + rnd()) / Math.max(1, sk);
          const pick = rnd();
          const col = pick < 0.56 ? hs.primary : pick < 0.86 ? hs.secondary : hs.tertiary;
          sparks.begin();
          sp.t = ctx.time - dt * (1 - f);
          const aftOff = hs.auraMode === "slash" || hs.auraMode === "basswave" ? rr(0.65, 1.05) : rr(0.24, 0.58);
          sp.x = n.last[0] + deltaX(n.w[0], n.last[0]) * f + n.d[0] * aftOff + rr(-0.22, 0.22);
          sp.y = n.last[1] + (n.w[1] - n.last[1]) * f + n.d[1] * aftOff + rr(-0.18, 0.18);
          sp.z = n.last[2] + (n.w[2] - n.last[2]) * f + n.d[2] * aftOff + rr(-0.22, 0.22);
          const v = rr(5, 13) * (0.45 + 0.55 * level);
          const spread = hs.auraMode === "foxfire" || hs.auraMode === "stardust" ? 3.2 : hs.auraMode === "lightning" ? 3.8 : 2.8;
          sp.vx = n.d[0] * v + rr(-spread, spread) + rider.velocity[0] * 0.25;
          sp.vy = n.d[1] * v + rr(-spread, spread) + rider.velocity[1] * 0.25;
          sp.vz = n.d[2] * v + rr(-spread, spread) + rider.velocity[2] * 0.25;
          sp.drag = hs.auraMode === "foxfire" || hs.auraMode === "stardust" ? rr(2.2, 3.6) : rr(1.6, 2.8);
          sp.grav = hs.auraMode === "stardust" ? -0.14 : hs.auraMode === "foxfire" ? -0.22 : hs.auraMode === "basswave" ? 0.04 : 0.26;
          sp.size0 = hs.auraMode === "basswave" ? rr(0.11, 0.19) : hs.auraMode === "slash" ? rr(0.22, 0.36) : hs.auraMode === "stardust" ? rr(0.18, 0.34) : hs.auraMode === "foxfire" ? rr(0.12, 0.22) : rr(0.16, 0.30);
          sp.size1 = hs.auraMode === "basswave" ? sp.size0 * 0.85 : sp.size0 * 0.32;
          sp.life = hs.auraMode === "stardust" || hs.auraMode === "foxfire" ? rr(0.55, 1.1) : hs.auraMode === "slash" ? rr(0.24, 0.48) : rr(0.30, 0.62);
          sp.r = col[0];
          sp.g = col[1];
          sp.b = col[2];
          sp.a = rr(2.0, 3.4) * (0.75 + 0.35 * boost);
          sp.stretch = hs.auraMode === "slash" ? 0.028 : hs.auraMode === "lightning" ? 0.022 : hs.auraMode === "arcade" ? 0.012 : 0.0;
          sp.twinkle = hs.auraMode === "stardust" || hs.auraMode === "foxfire" ? 0.82 : hs.auraMode === "lightning" ? 0.7 : 0.15;
          sparks.commit();
        }
      }
      n.last[0] = n.w[0];
      n.last[1] = n.w[1];
      n.last[2] = n.w[2];
    }
    if ((boost > 0.35 || level > 0.55) && level > 0.25) {
      machT -= dt;
      if (machT <= 0) {
        const hs = heroFx.style;
        machT = boost > 0.45 ? rr(0.08, 0.12) : rr(0.16, 0.24);
        for (const n of nozzles) {
          rings.begin();
          rg.x = n.w[0] + n.d[0] * 0.38;
          rg.y = n.w[1] + n.d[1] * 0.38;
          rg.z = n.w[2] + n.d[2] * 0.38;
          rg.nx = n.d[0];
          rg.ny = n.d[1];
          rg.nz = n.d[2];
          rg.r0 = 0.12;
          rg.r1 = rr(0.45, 0.78) * (0.85 + 0.3 * boost);
          rg.width = 0.062;
          rg.life = rr(0.20, 0.32);
          rg.power = 2.8;
          const rc = rnd() < 0.7 ? hs.ringCol : hs.ringCol2;
          rg.cr = rc[0];
          rg.cg = rc[1];
          rg.cb = rc[2];
          rg.ax = rider.velocity[0] + n.d[0] * 8;
          rg.ay = rider.velocity[1] + n.d[1] * 8;
          rg.az = rider.velocity[2] + n.d[2] * 8;
          rings.commit();
        }
      }
    }
    const high = ctx.ground.above > tune.trailFrom && level > 0.1 && !rider.grounded;
    if (!high || ctx.teleported || !trailValid) {
      trailValid = high && !ctx.teleported;
      trailLast[0] = mid[0];
      trailLast[1] = mid[1];
      trailLast[2] = mid[2];
      trailAcc = 0;
    } else {
      const mx = deltaX(mid[0], trailLast[0]), my = mid[1] - trailLast[1], mz = mid[2] - trailLast[2], moved = Math.hypot(mx, my, mz);
      if (moved < 14) {
        const fast = clamp014((moved / Math.max(dt, 1e-4) - tune.trailSpeed) / 7);
        trailAcc += moved / tune.trailStep * ctx.rate * clamp014((ctx.ground.above - tune.trailFrom) / 4) * (fast > 0 ? 1 : 0);
        const k = Math.min(12, Math.floor(trailAcc));
        trailAcc -= Math.floor(trailAcc);
        for (let i = 0; i < k; i++) {
          const f = (i + rnd()) / k;
          puffs.begin();
          p.t = ctx.time - dt * (1 - f) + 0.45;
          p.x = trailLast[0] + mx * f + mdir[0] * 1.6 + rr(-0.12, 0.12);
          p.y = trailLast[1] + my * f + mdir[1] * 1.6 + rr(-0.12, 0.12);
          p.z = trailLast[2] + mz * f + mdir[2] * 1.6 + rr(-0.12, 0.12);
          p.vx = mdir[0] * 2 + rr(-0.3, 0.3);
          p.vy = mdir[1] * 2 + rr(-0.3, 0.3);
          p.vz = mdir[2] * 2 + rr(-0.3, 0.3);
          p.drag = 3;
          p.grav = rr(-0.012, 4e-3);
          p.size0 = rr(0.35, 0.5);
          p.size1 = rr(1.1, 1.6);
          p.life = tune.trailLife * rr(0.75, 1.1);
          p.a = rr(0.12, 0.19) * (0.35 + 0.65 * fast);
          p.soft = 1;
          p.stretch = 0;
          p.scatter = 1.2;
          const st = heroFx.style.smokeTint;
          p.r = 0.65 + 0.35 * st[0];
          p.g = 0.65 + 0.35 * st[1];
          p.b = 0.65 + 0.35 * st[2];
          puffs.commit();
        }
      }
      trailLast[0] = mid[0];
      trailLast[1] = mid[1];
      trailLast[2] = mid[2];
    }
    if (sputter > 0) {
      sputterT -= dt;
      if (sputterT <= 0) {
        sputter--;
        sputterT = rr(0.06, 0.13);
        for (const n of nozzles) {
          const keep = level;
          level = 0.25;
          smokePuff(n, 1, dt, rider, 0.5, true);
          smokePuff(n, 1, dt, rider, 0.2, true);
          level = keep;
          for (let i = 0; i < 3; i++) {
            sparks.begin();
            sp.x = n.w[0];
            sp.y = n.w[1];
            sp.z = n.w[2];
            const v = rr(3, 8);
            sp.vx = n.d[0] * v + rr(-2, 2) + rider.velocity[0] * 0.6;
            sp.vy = n.d[1] * v + rr(-2, 2) + rider.velocity[1] * 0.6;
            sp.vz = n.d[2] * v + rr(-2, 2) + rider.velocity[2] * 0.6;
            sp.drag = 2;
            sp.grav = 0.8;
            sp.size0 = 0.022;
            sp.size1 = 8e-3;
            sp.life = rr(0.25, 0.5);
            sp.r = 1;
            sp.g = 0.6;
            sp.b = 0.25;
            sp.a = 5;
            sp.stretch = 0.03;
            sparks.commit();
          }
        }
      }
    }
    groundBlast(rider, dt);
  }
  return {
    tune,
    update,
    mesh,
    nozzles,
    get level() {
      return level;
    },
    onEvent(ev, frame2) {
      if (ev.type !== "jet" || !frame2.rider || !frame2.rider.present) return;
      if (ev.phase === "start") {
        nozzleWorld(frame2.rider);
        crack(frame2.rider);
      } else if (ev.phase === "empty") {
        sputter = 5;
        sputterT = 0;
      }
    },
    dispose() {
      geo.dispose();
      mat.dispose();
    }
  };
}
var DEFAULT_NOZZLES, MAX_NOZZLES, NU, NV;
var init_jet = __esm({
  "src/fx/jet.js"() {
    init_bend();
    init_space();
    init_joints();
    init_core();
    DEFAULT_NOZZLES = [
      { joint: "Chest", position: [0.20228, -0.19167, -0.29714], direction: [0.25893, -0.91867, -0.29833] },
      { joint: "Chest", position: [-0.20228, -0.19167, -0.29714], direction: [-0.25893, -0.91867, -0.29833] }
    ];
    MAX_NOZZLES = 4;
    NU = 20;
    NV = 28;
  }
});

// src/fx/atmosphere.js
function createAtmosphere(ctx) {
  const { world } = ctx;
  const rand2 = mulberry322(4242);
  const tune = {
    snowfall: 1,
    // density multiplier of flakes
    fallSpeed: 1.9,
    // m/s in deep snow
    wisps: 1,
    devils: 1,
    motes: 1,
    wakeSeconds: 8
  };
  const uFall = uniform(0), uFallRate = uniform(1.9), uDrift = uniform(new Vector3()), uRise = uniform(0);
  const uAlt = uniform(0), uWake = uniform(0), uWakeCol = uniform(new Vector3(1, 0.78, 0.42));
  const uCentre = uniform(new Vector3()), uPix = uniform(1e-3), uSnowAmt = uniform(1), uSurf = uniform(0);
  const uWindDir = uniform(new Vector2(0.88, 0.47)), uWispAmt = uniform(1);
  const N3 = COUNTS.flakes + COUNTS.motes;
  const geo = quadGeometry(N3);
  {
    const seed = new Float32Array(N3 * 4), box = new Float32Array(N3 * 4), meta = new Float32Array(N3 * 4);
    const moteEvery = Math.round(N3 / COUNTS.motes);
    for (let i = 0; i < N3; i++) {
      const mote = i % moteEvery === moteEvery - 1, far = rand2() < (mote ? 0.35 : 0.4);
      const b = mote ? far ? [230, 130, 230] : [58, 40, 58] : far ? [88, 46, 88] : [34, 22, 34];
      seed.set([rand2(), rand2(), rand2(), rand2()], i * 4);
      box.set([b[0], b[1], b[2], (mote ? 2 : 0) + (far ? 1 : 0)], i * 4);
      meta.set([rand2(), rand2(), rand2(), rand2()], i * 4);
    }
    geo.setAttribute("aSeed", new InstancedBufferAttribute(seed, 4));
    geo.setAttribute("aBox", new InstancedBufferAttribute(box, 4));
    geo.setAttribute("aMeta", new InstancedBufferAttribute(meta, 4));
  }
  const fUv = varyingProperty("vec2", "atUv"), fCol = varyingProperty("vec4", "atCol");
  const flakeMat = premultiplied(new MeshBasicNodeMaterial());
  flakeMat.vertexNode = Fn(() => {
    const seed = attribute("aSeed", "vec4"), aBox = attribute("aBox", "vec4"), meta = attribute("aMeta", "vec4");
    const box = aBox.xyz, cls = aBox.w;
    const isMote = cls.greaterThan(1.5), isFar = cls.mod(2).greaterThan(0.5);
    const fallK = mix(float(0.72), float(1.3), meta.x), driftK = mix(float(0.6), float(1.4), meta.y);
    const t = fxTime;
    const sway = vec3(sin(t.mul(mix(float(0.7), float(1.6), meta.z)).add(seed.w.mul(40))), 0, cos(t.mul(mix(float(0.6), float(1.4), meta.w)).add(seed.w.mul(31)))).mul(0.2);
    const flakeQ = uDrift.mul(driftK).sub(vec3(0, uFall.mul(fallK), 0)).add(sway);
    const moteQ = uDrift.mul(driftK).mul(0.3).add(vec3(meta.z.sub(0.5).mul(0.3).mul(t), uRise.mul(fallK).add(sin(t.mul(0.31).add(seed.w.mul(9))).mul(0.5)), meta.w.sub(0.5).mul(0.3).mul(t)));
    const q = seed.xyz.mul(box).add(select(isMote, moteQ, flakeQ));
    const w = fract(q.sub(uCentre).div(box).add(0.5)).sub(0.5).toVar();
    const p = uCentre.add(w.mul(box)).toVar();
    const edge = smoothstep2(float(0.36), float(0.5), max(abs(w.x), max(abs(w.y), abs(w.z)))).oneMinus();
    const sw = snowWeightNode(p.x).toVar();
    const thaw = sw.mul(sw.oneMinus()).mul(4);
    const ang = bendAngle(p).toVar();
    const centre = bendPoint(p).toVar();
    const eye = cameraPosition.sub(centre).toVar();
    const dist = length(eye).toVar();
    const toCam = eye.div(dist.max(1e-3)).toVar();
    const vFlat = select(isMote, vec3(0, 0.2, 0), vec3(wind.x.mul(driftK), uFallRate.mul(fallK).negate(), wind.z.mul(driftK))).sub(camVel);
    const velB = bendTurn(vFlat, ang);
    const vPerp = velB.sub(toCam.mul(dot(velB, toCam))).toVar();
    const r0 = normalize2(cross(camUp, toCam).add(camRight.mul(1e-4))).toVar();
    const ax1 = normalize2(vPerp.add(r0.mul(0.01))).toVar(), ax2 = cross(toCam, ax1);
    const rBase = select(isMote, select(isFar, mix(float(0.22), float(0.5), meta.w), mix(float(0.018), float(0.04), meta.w)), mix(float(0.012), float(0.026), meta.w).mul(select(isFar, float(2.1), float(1))));
    const rMin = dist.mul(uPix).mul(0.85);
    const r = max(rBase, rMin).toVar();
    const thin = rBase.div(r).pow(2).max(0.2);
    const shutter = select(isMote, float(1 / 110), mix(float(1 / 85), float(1 / 26), thaw));
    const smear = length(vPerp).mul(shutter).min(select(isMote, float(0.5), float(0.9)));
    const corner = positionGeometry.xy;
    const off = ax1.mul(corner.x.mul(r.add(smear))).add(ax2.mul(corner.y.mul(r)));
    const energy = r.div(r.add(smear)).sqrt();
    const L2 = sunDir3(p);
    const viewFlat = bendTurn(toCam.negate(), ang.negate());
    const mu = dot(viewFlat, L2);
    const sun = sunLight3(p).mul(sunVis2(p)).toVar();
    const { tr, add: add3 } = hazeParts(p);
    const near = smoothstep2(float(1), float(3.6), dist);
    const present = smoothstep2(meta.y.sub(0.07), meta.y.add(0.07), sw.mul(uSnowAmt).mul(1.02));
    const flakeA = float(0.85).mul(select(isFar, float(0.6), float(1))).mul(thaw.mul(0.5).oneMinus()).mul(present).mul(uAlt.oneMinus()).mul(edge).mul(near).mul(thin).mul(energy);
    const flakeC = mix(vec3(0.95, 0.97, 1), vec3(0.66, 0.7, 0.76), thaw).mul(sun.mul(hg(mu, 0.62).mul(0.5).min(3).add(0.85)).add(skyAmbient3(p, vec3(0, 1, 0)).mul(0.95))).mul(tr).add(add3);
    const beat = pow(sin(t.mul(mix(float(1.3), float(4.2), meta.x)).add(seed.w.mul(77))).mul(0.5).add(0.5), 4);
    const sparse = smoothstep2(float(0.5), float(0.62), meta.y).mul(select(isFar, float(0.35), float(1)));
    const moteAlt = mix(vec3(1, 0.82, 0.58), vec3(0.8, 0.92, 1), sw).mul(sun).mul(beat.mul(3.2).add(0.35)).mul(uAlt).mul(sparse).mul(hg(mu, 0.5).min(3).add(0.6));
    const moteWake = uWakeCol.mul(uWake).mul(beat.mul(9).add(2.2)).mul(select(isFar, float(2.4), float(2))).div(exposure3.max(0.05)).mul(0.42);
    const moteC = moteAlt.add(moteWake).mul(tr).mul(edge).mul(near).mul(thin).mul(energy);
    fUv.assign(corner);
    fCol.assign(select(isMote, vec4(moteC, 0), vec4(flakeC.mul(flakeA), flakeA)));
    const visible = select(isMote, uAlt.mul(sparse).add(uWake), flakeA).greaterThan(2e-3);
    return select(visible, toClip(centre.add(off)), vec4(0, 0, -4, 1));
  })();
  flakeMat.outputNode = Fn(() => {
    const body = dot(fUv, fUv).oneMinus().clamp(0, 1);
    const a = body.mul(body).mul(0.75).add(pow(body, 6).mul(0.6));
    return fCol.mul(a.min(1));
  })();
  const flakes = new Mesh(geo, flakeMat);
  flakes.frustumCulled = false;
  flakes.renderOrder = 25;
  flakes.name = "fx.atmosphere.flakes";
  ctx.group.add(flakes);
  const WU = 24, TILE2 = 112;
  const wGeo = new InstancedBufferGeometry();
  {
    const pos = new Float32Array((WU + 1) * 2 * 3), idx2 = [];
    for (let i = 0; i <= WU; i++) for (let j = 0; j < 2; j++) {
      const o = (i * 2 + j) * 3;
      pos[o] = i / WU;
      pos[o + 1] = j * 2 - 1;
    }
    for (let i = 0; i < WU; i++) {
      const a = i * 2;
      idx2.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
    }
    wGeo.setAttribute("position", new BufferAttribute(pos, 3));
    wGeo.setIndex(idx2);
    const w = new Float32Array(COUNTS.wisps * 4);
    for (let i = 0; i < w.length; i++) w[i] = rand2();
    wGeo.setAttribute("aW", new InstancedBufferAttribute(w, 4));
    wGeo.instanceCount = COUNTS.wisps;
  }
  const noise = noiseAtlas();
  const wUv = varyingProperty("vec4", "wsUv"), wLit = varyingProperty("vec4", "wsLit"), wAdd = varyingProperty("vec3", "wsAdd"), wPos = varyingProperty("vec3", "wsPos");
  const wispMat = premultiplied(new MeshBasicNodeMaterial());
  wispMat.side = DoubleSide;
  wispMat.vertexNode = Fn(() => {
    const aW = attribute("aW", "vec4");
    const u = positionGeometry.x, v = positionGeometry.y, t = fxTime;
    const speedK = mix(float(1.7), float(3.4), aW.z);
    const c2 = aW.xy.mul(TILE2).add(uDrift.xz.mul(speedK));
    const w = fract(c2.sub(uCentre.xz).div(TILE2).add(0.5)).sub(0.5).toVar();
    const cxz = uCentre.xz.add(w.mul(TILE2));
    const len2 = mix(float(8), float(20), aW.w), wid = mix(float(1.1), float(3), fract(aW.w.mul(7.13)));
    const perp = vec2(uWindDir.y.negate(), uWindDir.x);
    const s = u.sub(0.5).mul(len2);
    const snake = sin(s.mul(0.36).add(t.mul(0.9)).add(aW.z.mul(40))).mul(0.8).add(sin(s.mul(0.12).add(aW.w.mul(20))).mul(1.5));
    const taper = sin(u.mul(3.14159)).mul(0.7).add(0.3);
    const xz = cxz.add(uWindDir.mul(s)).add(perp.mul(v.mul(wid).mul(taper).add(snake)));
    const lift = float(0.06).add(sin(u.mul(9).add(t.mul(1.7)).add(aW.x.mul(30))).mul(0.5).add(0.5).mul(0.14)).add(v.mul(0.5).add(0.5).mul(0.34).mul(taper)).add(uSurf);
    const p = vec3(xz.x, ctx.heightNode(xz).add(lift), xz.y).toVar();
    const bent = bendPoint(p).toVar();
    const eye = cameraPosition.sub(bent), dist = length(eye);
    const viewFlat = bendTurn(eye.div(dist.max(1e-3)).negate(), bendAngle(p).negate());
    const L2 = sunDir3(p), mu = dot(viewFlat, L2);
    const sun = sunLight3(p).mul(sunVis2(p));
    const sw = snowWeightNode(p.x), thaw = sw.mul(sw.oneMinus()).mul(4);
    const albedo = mix(vec3(0.9, 0.72, 0.48), vec3(0.95, 0.97, 1), sw);
    const { tr, add: add3 } = hazeParts(p);
    const tileEdge = smoothstep2(float(0.34), float(0.5), max(abs(w.x), abs(w.y))).oneMinus();
    const near = smoothstep2(float(1.5), float(7), dist);
    const gust = sin(xz.x.mul(0.021).add(t.mul(0.13))).mul(sin(xz.y.mul(0.017).sub(t.mul(0.09)))).mul(0.5).add(0.5);
    const amount = mix(float(1), float(0.55), sw).mul(thaw.mul(0.92).oneMinus()).mul(smoothstep2(float(0.18), float(0.6), gust).mul(0.8).add(0.2)).mul(uWispAmt);
    wLit.assign(vec4(
      albedo.mul(sun.mul(hg(mu, 0.6).mul(0.2).min(1.1).add(0.8)).add(skyAmbient3(p, vec3(0, 1, 0)))).mul(tr),
      tileEdge.mul(near).mul(amount).mul(uAlt.mul(0.8).oneMinus())
    ));
    wAdd.assign(add3);
    wPos.assign(vec3(p.x, p.y.sub(uSurf), p.z));
    wUv.assign(vec4(u, v, len2, aW.x.add(aW.y.mul(3.1))));
    return toClip(bent);
  })();
  wispMat.outputNode = Fn(() => {
    const u = wUv.x, v = wUv.y;
    const n = noise.sample(vec2(u.mul(wUv.z).mul(0.035).sub(fxTime.mul(0.11)).add(wUv.w), v.mul(0.2).add(wUv.w.mul(1.7))));
    const dens = n.b.mul(0.95).add(n.g.mul(0.25)).add(n.r.mul(0.25));
    const across = v.mul(v).oneMinus();
    const ends2 = smoothstep2(float(0), float(0.3), u).mul(smoothstep2(float(0), float(0.3), u.oneMinus()));
    const clear = smoothstep2(float(0), float(0.16), wPos.y.sub(ctx.heightNode(wPos.xz)));
    const a = smoothstep2(float(0.42), float(1.3), dens.mul(across.mul(0.6).add(0.4))).mul(across).mul(across).mul(ends2).mul(wLit.w).mul(clear).mul(0.55);
    return vec4(wLit.rgb.add(wAdd).mul(a), a);
  })();
  const wisps2 = new Mesh(wGeo, wispMat);
  wisps2.frustumCulled = false;
  wisps2.renderOrder = 10;
  wisps2.name = "fx.atmosphere.wisps";
  ctx.group.add(wisps2);
  const DU = 22, DV = 18;
  const dGeo = new InstancedBufferGeometry();
  {
    const pos = new Float32Array((DU + 1) * (DV + 1) * 3), idx2 = [];
    for (let j = 0; j <= DV; j++) for (let i = 0; i <= DU; i++) {
      const o = (j * (DU + 1) + i) * 3;
      pos[o] = i / DU;
      pos[o + 1] = j / DV;
    }
    for (let j = 0; j < DV; j++) for (let i = 0; i < DU; i++) {
      const a = j * (DU + 1) + i, b = a + 1, c = a + DU + 1, d = c + 1;
      idx2.push(a, c, b, b, c, d);
    }
    dGeo.setAttribute("position", new BufferAttribute(pos, 3));
    dGeo.setIndex(idx2);
    dGeo.instanceCount = COUNTS.devils;
  }
  const devArr = new Float32Array(COUNTS.devils * 4), dev2Arr = new Float32Array(COUNTS.devils * 4);
  const devAttr = new InstancedBufferAttribute(devArr, 4), dev2Attr = new InstancedBufferAttribute(dev2Arr, 4);
  devAttr.setUsage(DynamicDrawUsage);
  dev2Attr.setUsage(DynamicDrawUsage);
  dGeo.setAttribute("aDev", devAttr);
  dGeo.setAttribute("aDev2", dev2Attr);
  const HOMES = [[408, -70], [-462, 96], [498, -205], [-372, 34]];
  const devils = HOMES.map(([x, z], i) => ({ x, z, i, height: 34 + 14 * rand2(), radius: 0.8 + 0.5 * rand2(), seed: rand2() * 10 }));
  const dUv = varyingProperty("vec4", "dvUv"), dLit = varyingProperty("vec4", "dvLit"), dAdd = varyingProperty("vec3", "dvAdd");
  const devilMat = premultiplied(new MeshBasicNodeMaterial());
  devilMat.side = DoubleSide;
  devilMat.vertexNode = Fn(() => {
    const aDev = attribute("aDev", "vec4"), aDev2 = attribute("aDev2", "vec4");
    const u = positionGeometry.x, v = positionGeometry.y, t = fxTime, seed = aDev.w;
    const H = aDev2.x, R0 = aDev2.y;
    const a = u.mul(6.28318).add(v.mul(2.6)).add(t.mul(1.7));
    const r = R0.mul(pow(v, 1.5).mul(5.2).add(1)).mul(sin(v.mul(9).add(t.mul(2.1)).add(seed)).mul(0.14).add(1));
    const lean = vec3(sin(v.mul(2.3).add(t.mul(0.5)).add(seed)).mul(v).mul(3.2), 0, cos(v.mul(1.8).add(t.mul(0.41)).add(seed.mul(2))).mul(v).mul(2.6));
    const radial = vec3(cos(a), 0, sin(a));
    const base = aDev.xyz;
    const flat = base.add(lean).add(radial.mul(r)).add(vec3(0, v.mul(H), 0)).toVar();
    const ang = bendAngle(base);
    const bent = bendPoint(base).add(bendTurn(flat.sub(base), ang)).toVar();
    const eye = cameraPosition.sub(bent), dist = length(eye);
    const facing = abs(dot(bendTurn(radial, ang), eye.div(dist.max(1e-3))));
    const sun = sunLight3(flat).mul(sunVis2(flat));
    const { tr, add: add3 } = hazeParts(flat);
    dLit.assign(vec4(vec3(0.86, 0.68, 0.46).mul(sun.mul(0.85).add(skyAmbient3(flat, vec3(0, 1, 0)))).mul(tr), aDev2.z.mul(smoothstep2(float(26), float(70), dist))));
    dAdd.assign(add3);
    dUv.assign(vec4(u, v, facing, seed));
    return select(aDev2.z.greaterThan(0.01), toClip(bent), vec4(0, 0, -4, 1));
  })();
  devilMat.outputNode = Fn(() => {
    const u = dUv.x, v = dUv.y;
    const n = noise.sample(vec2(u.mul(2).add(v.mul(1.3)).sub(fxTime.mul(0.33)).add(dUv.w), v.mul(1.6).sub(fxTime.mul(0.1))));
    const dens = n.r.mul(0.7).add(n.b.mul(0.55));
    const vfade = smoothstep2(float(0), float(0.07), v).mul(smoothstep2(float(0), float(0.5), v.oneMinus())).mul(mix(float(1.25), float(0.75), v));
    const a = smoothstep2(float(0.38), float(1.05), dens).mul(pow(dUv.z, 1.25)).mul(vfade).mul(dLit.w).mul(0.5);
    return vec4(dLit.rgb.add(dAdd).mul(a), a);
  })();
  const devilMesh = new Mesh(dGeo, devilMat);
  devilMesh.frustumCulled = false;
  devilMesh.renderOrder = 11;
  devilMesh.name = "fx.atmosphere.devils";
  ctx.group.add(devilMesh);
  let wakeT = -1, fallRate = tune.fallSpeed, particleLimit = N3;
  const height = (x, z) => world.height(wrapX(x), Math.max(-HALF_L, Math.min(HALF_L, z)));
  const snowOf = (x, z) => world.snow ? world.snow(wrapX(x), z) : 1;
  function update(frame2) {
    const dt = ctx.dt, cam = ctx.cam;
    const sHere = clamp014(snowOf(cam.flat[0], cam.flat[2])), thaw = 4 * sHere * (1 - sHere);
    const alt = sstep(24, 70, cam.above);
    const targetRate = tune.fallSpeed * (1 + 1.7 * thaw) * (1 - 0.8 * alt);
    fallRate += (targetRate - fallRate) * (1 - Math.exp(-dt * 1.5));
    uFallRate.value = fallRate;
    uFall.value = (uFall.value + fallRate * dt) % 4096;
    const wv = wind.value;
    uDrift.value.x = (uDrift.value.x + wv.x * dt) % 8192;
    uDrift.value.z = (uDrift.value.z + wv.z * dt) % 8192;
    const wl = Math.hypot(wv.x, wv.z) || 1;
    uWindDir.value.set(wv.x / wl, wv.z / wl);
    uAlt.value = alt * tune.motes;
    const grassHere = ctx.ground.grass ?? 0;
    const snowfall = sstep(0.12, 0.62, sHere) * (1 - grassHere * 0.9);
    uSnowAmt.value = tune.snowfall * snowfall;
    uWispAmt.value = tune.wisps * (1 - grassHere * 0.92);
    geo.instanceCount = alt > 0.04 || wakeT >= 0 ? particleLimit : Math.round(particleLimit * snowfall);
    flakes.visible = geo.instanceCount > 0;
    wisps2.visible = uWispAmt.value > 0.22;
    uSurf.value = ctx.surfaceOffset;
    const m = frame2.view.matrixWorld;
    uCentre.value.set(cam.flat[0] - m[8] * 9, cam.flat[1] - m[9] * 9 + 3, cam.flat[2] - m[10] * 9);
    uPix.value = ctx.pixelAngle;
    if (wakeT >= 0) {
      wakeT += dt;
      const T2 = tune.wakeSeconds, e = sstep(0, 1.4, wakeT) * (1 - sstep(T2 - 3, T2, wakeT));
      uWake.value = e;
      uRise.value += dt * (0.5 + 1.6 * e);
      if (wakeT >= T2) {
        wakeT = -1;
        uWake.value = 0;
      }
    } else uRise.value += dt * 0.12;
    const t = ctx.time;
    for (const d of devils) {
      const x = wrapX(d.x + 16 * Math.sin(t * 0.05 + d.seed)), z = d.z + 16 * Math.cos(t * 0.043 + d.seed * 2);
      const pulse = sstep(-0.2, 0.5, Math.sin(t * 0.07 + d.seed * 1.7 + d.i * 1.9));
      const o = d.i * 4;
      devArr[o] = x;
      devArr[o + 1] = height(x, z) - 0.3;
      devArr[o + 2] = z;
      devArr[o + 3] = d.seed;
      dev2Arr[o] = d.height * (0.75 + 0.25 * pulse);
      dev2Arr[o + 1] = d.radius;
      dev2Arr[o + 2] = pulse * (1 - clamp014(snowOf(x, z) * 3)) * tune.devils;
    }
    devAttr.needsUpdate = true;
    dev2Attr.needsUpdate = true;
  }
  return {
    tune,
    update,
    flakes,
    wisps: wisps2,
    devils: devilMesh,
    uniforms: { uAlt, uWake, uWakeCol, uFall },
    /** 'wake': all six beacons lit. colour optional [r, g, b]. */
    wake(colour) {
      wakeT = 0;
      if (colour) uWakeCol.value.set(colour[0], colour[1], colour[2]);
    },
    setQuality(low) {
      particleLimit = low ? N3 >> 1 : N3;
      wGeo.instanceCount = low ? COUNTS.wisps >> 1 : COUNTS.wisps;
    },
    onEvent() {
    },
    dispose() {
      geo.dispose();
      wGeo.dispose();
      dGeo.dispose();
      flakeMat.dispose();
      wispMat.dispose();
      devilMat.dispose();
    }
  };
}
var COUNTS;
var init_atmosphere = __esm({
  "src/fx/atmosphere.js"() {
    init_bend();
    init_space();
    init_core();
    COUNTS = { flakes: 7200, motes: 1500, wisps: 170, devils: 4 };
  }
});

// src/fx/speed.js
function createSpeed(ctx) {
  const rand2 = mulberry322(777);
  const tune = { from: 19, full: 31, flight: 0.5, strength: 1 };
  const uAmt = uniform(0), uMove = uniform(new Vector3(0, 0, -1)), uPhase = uniform(0);
  const geo = quadGeometry(COUNT);
  const s = new Float32Array(COUNT * 4);
  for (let i = 0; i < s.length; i++) s[i] = rand2();
  geo.setAttribute("aS", new InstancedBufferAttribute(s, 4));
  const vUv = varyingProperty("vec2", "spUv"), vCol = varyingProperty("vec4", "spCol");
  const mat = premultiplied(new MeshBasicNodeMaterial());
  mat.depthTest = false;
  mat.vertexNode = Fn(() => {
    const aS = attribute("aS", "vec4");
    const m = normalize2(uMove).toVar();
    const helper = select(m.y.abs().lessThan(0.9), vec3(0, 1, 0), vec3(1, 0, 0));
    const b1 = normalize2(cross(m, helper)).toVar(), b2 = cross(m, b1);
    const phi = aS.x.mul(6.28318);
    const rho = mix(float(0.9), float(3.4), aS.y.sqrt());
    const cyc = fract(aS.z.add(uPhase.mul(mix(float(0.75), float(1.5), aS.w)))).toVar();
    const along2 = mix(float(15), float(-1.5), cyc);
    const len2 = mix(float(0.7), float(2.6), fract(aS.w.mul(5.3))).mul(uAmt.mul(0.7).add(0.3));
    const x = positionGeometry.x, y = positionGeometry.y.mul(0.5).add(0.5);
    const P0 = m.mul(along2.add(y.mul(len2))).add(b1.mul(cos(phi)).add(b2.mul(sin(phi))).mul(rho)).toVar();
    const dist = length(P0);
    const side = normalize2(cross(m, P0));
    const width = dist.mul(26e-4).add(4e-3).mul(mix(float(0.7), float(1.5), fract(aS.w.mul(9.7))));
    const pos = P0.add(side.mul(x.mul(width)));
    const present = smoothstep2(aS.w.mul(0.75), aS.w.mul(0.75).add(0.25), uAmt);
    const fade = smoothstep2(float(0), float(0.18), cyc).mul(smoothstep2(float(0), float(0.2), cyc.oneMinus()));
    const baseCol = skyColour3(camFlat).mul(1.5).add(sunLight3(camFlat).mul(0.5));
    const colour = mix(baseCol, uSpeedTint.mul(1.75), 0.42);
    vCol.assign(vec4(colour, present.mul(fade).mul(uAmt.mul(0.6).add(0.4)).mul(tune.strength)));
    vUv.assign(vec2(x, y));
    return select(uAmt.greaterThan(4e-3), cameraProjectionMatrix.mul(vec4(pos, 1)), vec4(0, 0, -4, 1));
  })();
  mat.outputNode = Fn(() => {
    const across = vUv.x.mul(vUv.x).oneMinus();
    const alongF = smoothstep2(float(0), float(0.25), vUv.y).mul(smoothstep2(float(0), float(0.6), vUv.y.oneMinus()));
    const d = screenUV.sub(0.5).mul(vec2(1, 1.35).mul(vec2(screenSize.x.div(screenSize.y).min(2).div(1.78), 1)));
    const mask = smoothstep2(float(0.27), float(0.52), length(d));
    const k = alongF.mul(mask).mul(vCol.a);
    const core = across.mul(across).mul(across).pow(2), shade = across.mul(across).mul(0.5).mul(k);
    return vec4(vCol.rgb.mul(core).mul(k).mul(0.62).add(vCol.rgb.mul(vec3(0.1, 0.13, 0.22)).mul(shade)), shade);
  })();
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 40;
  mesh.name = "fx.speed";
  ctx.group.add(mesh);
  let amt = 0;
  const mv = [0, 0, -1];
  function update(frame2) {
    const rider = frame2.rider, dt = ctx.dt, v = ctx.cam.vel, m = frame2.view.matrixWorld;
    const camSpeed = Math.hypot(v[0], v[1], v[2]);
    let target = 0;
    if (rider && rider.present && !ctx.teleported) {
      const sp = Math.max(Math.hypot(rider.velocity[0], rider.velocity[1], rider.velocity[2]), rider.speed ?? 0);
      target = sstep(tune.from, tune.full, Math.min(sp, camSpeed + 4));
      if (rider.state === "fly" || frame2.jet && frame2.jet.on) target = Math.max(target, tune.flight * sstep(8, 20, sp) + (1 - tune.flight) * sstep(22, 38, sp));
    }
    amt += (target - amt) * (1 - Math.exp(-dt * (target > amt ? 2.2 : 3.5)));
    uAmt.value = amt < 4e-3 ? 0 : amt;
    mesh.visible = uAmt.value > 0;
    if (camSpeed > 1.5) {
      const a = (ctx.cam.flat[0] - bendOriginX.value) / R, c = Math.cos(a), s2 = Math.sin(a);
      const bx = v[0] * c - v[1] * s2, by = v[0] * s2 + v[1] * c, bz = v[2];
      const vx = bx * m[0] + by * m[1] + bz * m[2], vy = bx * m[4] + by * m[5] + bz * m[6], vz = bx * m[8] + by * m[9] + bz * m[10];
      const l = Math.hypot(vx, vy, vz) || 1, k = 1 - Math.exp(-dt * 6);
      mv[0] += (vx / l - mv[0]) * k;
      mv[1] += (vy / l - mv[1]) * k;
      mv[2] += (vz / l - mv[2]) * k;
      uMove.value.set(mv[0], mv[1], mv[2]);
    }
    uPhase.value += dt * (0.9 + camSpeed * 0.045);
  }
  return { tune, update, mesh, onEvent() {
  }, dispose() {
    geo.dispose();
    mat.dispose();
  } };
}
var COUNT;
var init_speed = __esm({
  "src/fx/speed.js"() {
    init_space();
    init_core();
    init_bend();
    COUNT = 150;
  }
});

// src/fx/moments.js
function colourOf(c, fallback, out) {
  if (Array.isArray(c) || ArrayBuffer.isView(c)) {
    out[0] = c[0];
    out[1] = c[1];
    out[2] = c[2];
  } else if (c && typeof c === "object" && "r" in c) {
    out[0] = c.r;
    out[1] = c.g;
    out[2] = c.b;
  } else if (typeof c === "number") {
    out[0] = Math.pow((c >> 16 & 255) / 255, 2.2);
    out[1] = Math.pow((c >> 8 & 255) / 255, 2.2);
    out[2] = Math.pow((c & 255) / 255, 2.2);
  } else {
    out[0] = fallback[0];
    out[1] = fallback[1];
    out[2] = fallback[2];
  }
  return out;
}
function createMoments(ctx) {
  const { puffs, sparks, rings, world } = ctx;
  const p = puffs.p, sp = sparks.p, rg = rings.r;
  const col2 = [1, 1, 1], alb = [1, 1, 1], at = [0, 0, 0], vel = [0, 0, 0], e1 = [1, 0, 0], e2 = [0, 1, 0], fw = [0, 0, -1];
  function where(data, lift) {
    const rider = ctx.frame && ctx.frame.rider;
    const d = data && data.position;
    if (d) {
      at[0] = d[0] ?? d.x;
      at[1] = d[1] ?? d.y;
      at[2] = d[2] ?? d.z;
    } else if (rider && rider.present) {
      at[0] = rider.position[0] + rider.up[0] * lift;
      at[1] = rider.position[1] + rider.up[1] * lift;
      at[2] = rider.position[2] + rider.up[2] * lift;
    } else {
      at[0] = ctx.cam.flat[0];
      at[1] = ctx.cam.flat[1];
      at[2] = ctx.cam.flat[2];
    }
    if (rider && rider.present) {
      vel[0] = rider.velocity[0];
      vel[1] = rider.velocity[1];
      vel[2] = rider.velocity[2];
    } else vel[0] = vel[1] = vel[2] = 0;
  }
  function travelFrame() {
    let fl = Math.hypot(vel[0], vel[1], vel[2]);
    if (fl < 0.5) {
      fw[0] = 0;
      fw[1] = 0;
      fw[2] = -1;
    } else {
      fw[0] = vel[0] / fl;
      fw[1] = vel[1] / fl;
      fw[2] = vel[2] / fl;
    }
    const hx = Math.abs(fw[1]) < 0.9 ? 0 : 1, hy = Math.abs(fw[1]) < 0.9 ? 1 : 0;
    e1[0] = -fw[2] * hy;
    e1[1] = fw[2] * hx;
    e1[2] = fw[0] * hy - fw[1] * hx;
    fl = Math.hypot(e1[0], e1[1], e1[2]) || 1;
    e1[0] /= fl;
    e1[1] /= fl;
    e1[2] /= fl;
    e2[0] = fw[1] * e1[2] - fw[2] * e1[1];
    e2[1] = fw[2] * e1[0] - fw[0] * e1[2];
    e2[2] = fw[0] * e1[1] - fw[1] * e1[0];
  }
  function wave(nx, ny, nz, r0, r1, width, life, power, k, delay) {
    rings.begin();
    rg.t = ctx.time + (delay || 0);
    rg.x = at[0];
    rg.y = at[1];
    rg.z = at[2];
    rg.nx = nx;
    rg.ny = ny;
    rg.nz = nz;
    rg.r0 = r0;
    rg.r1 = r1;
    rg.width = width;
    rg.life = life;
    rg.power = power;
    rg.cr = col2[0];
    rg.cg = col2[1];
    rg.cb = col2[2];
    rg.ax = vel[0] * k;
    rg.ay = vel[1] * k;
    rg.az = vel[2] * k;
    rings.commit();
  }
  function ring(data) {
    where(data, 1);
    colourOf(data && data.colour, RING2, col2);
    const radius = Math.min(1.5, (data && data.radius || 2.2) * 0.55);
    travelFrame();
    wave(fw[0], fw[1], fw[2], radius * 0.4, radius, 0.06, 0.25, 3, 1, 0);
    wave(fw[0], fw[1], fw[2], radius * 0.2, radius * 0.6, 0.04, 0.22, 2.2, 1, 0.04);
    const n = Math.round(14 * ctx.rate);
    for (let i = 0; i < n; i++) {
      const a = (i + rnd()) / n * 6.2832, c = Math.cos(a), s = Math.sin(a);
      const rx = e1[0] * c + e2[0] * s, ry = e1[1] * c + e2[1] * s, rz = e1[2] * c + e2[2] * s;
      const tx = -e1[0] * s + e2[0] * c, ty = -e1[1] * s + e2[1] * c, tz = -e1[2] * s + e2[2] * c;
      const out = rr(0.5, 2.5), swirl = rr(2, 5) * (i % 2 ? 1 : -1), white2 = rnd() < 0.3 ? 0.6 : 0, r0 = radius * rr(0.7, 1);
      sparks.begin();
      sp.x = at[0] + rx * r0;
      sp.y = at[1] + ry * r0;
      sp.z = at[2] + rz * r0;
      sp.vx = rx * out + tx * swirl;
      sp.vy = ry * out + ty * swirl;
      sp.vz = rz * out + tz * swirl;
      sp.ax = vel[0];
      sp.ay = vel[1];
      sp.az = vel[2];
      sp.drag = rr(2.5, 4);
      sp.grav = 0;
      sp.size0 = rr(0.022, 0.04);
      sp.size1 = 0.012;
      sp.life = rr(0.2, 0.28);
      sp.r = col2[0] + (1 - col2[0]) * white2;
      sp.g = col2[1] + (1 - col2[1]) * white2;
      sp.b = col2[2] + (1 - col2[2]) * white2;
      sp.a = rr(5, 8);
      sp.home = 1;
      sp.stretch = 0.02;
      sp.twinkle = 0.3;
      sparks.commit();
    }
  }
  function beacon(data) {
    where(data, 0);
    colourOf(data && data.colour, EMBER3, col2);
    const gx0 = wrapX(at[0]), gz0 = Math.max(-HALF_L, Math.min(HALF_L, at[2]));
    const gy = world.height(gx0, gz0);
    if (!(data && data.position)) at[1] = gy;
    else at[1] = Math.max(at[1], gy);
    vel[0] = vel[1] = vel[2] = 0;
    let n = Math.round(90 * ctx.rate);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832, r = Math.sqrt(rnd()) * 0.8, out = rr(0.4, 3.2);
      sparks.begin();
      sp.x = at[0] + Math.cos(a) * r;
      sp.y = at[1] + rr(0.1, 1.2);
      sp.z = at[2] + Math.sin(a) * r;
      sp.vx = Math.cos(a) * out;
      sp.vy = rr(7, 25);
      sp.vz = Math.sin(a) * out;
      sp.drag = rr(0.7, 1.4);
      sp.grav = 0.2;
      sp.size0 = rr(0.03, 0.06);
      sp.size1 = 0.02;
      sp.life = rr(1, 2.2);
      sp.r = col2[0];
      sp.g = col2[1];
      sp.b = col2[2];
      sp.a = rr(5, 10);
      sp.stretch = 0.03;
      sp.twinkle = 0.5;
      sp.gy = gy;
      sparks.commit();
    }
    n = Math.round(30 * ctx.rate);
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832, r = Math.sqrt(rnd()) * 1.6;
      sparks.begin();
      sp.x = at[0] + Math.cos(a) * r;
      sp.y = at[1] + rr(0.3, 5);
      sp.z = at[2] + Math.sin(a) * r;
      sp.vx = rr(-0.6, 0.6);
      sp.vy = rr(1.5, 5);
      sp.vz = rr(-0.6, 0.6);
      sp.drag = 0.6;
      sp.grav = -0.04;
      sp.size0 = rr(0.03, 0.055);
      sp.size1 = 0.02;
      sp.life = rr(2.2, 3.8);
      sp.r = col2[0];
      sp.g = col2[1];
      sp.b = col2[2];
      sp.a = rr(4, 8);
      sp.twinkle = 1;
      sparks.commit();
    }
    const e = 0.6, hx = (world.height(wrapX(gx0 + e), gz0) - world.height(wrapX(gx0 - e), gz0)) / (2 * e);
    const hz = (world.height(gx0, Math.min(HALF_L, gz0 + e)) - world.height(gx0, Math.max(-HALF_L, gz0 - e))) / (2 * e);
    const nl = Math.hypot(hx, 1, hz), nx = -hx / nl, ny = 1 / nl, nz = -hz / nl;
    const snow = world.snow ? clamp014(world.snow(gx0, gz0)) : 1;
    groundAlbedo(snow, 0, alb);
    const y0 = at[1];
    at[1] = gy + 0.25;
    wave(nx, ny, nz, 0.8, 7.5, 0.16, 0.55, 3.2, 0, 0);
    wave(nx, ny, nz, 0.5, 4.5, 0.09, 0.45, 2.6, 0, 0.09);
    for (let i = 0; i < 2; i++) {
      rings.begin();
      rg.t = ctx.time + i * 0.12;
      rg.x = at[0];
      rg.y = gy + 0.3 + i * 0.25;
      rg.z = at[2];
      rg.nx = nx;
      rg.ny = ny;
      rg.nz = nz;
      rg.r0 = 0.6;
      rg.r1 = 8.5 - i * 2.5;
      rg.width = 0.9 - i * 0.2;
      rg.life = 1.5 - i * 0.3;
      rg.dust = 1;
      rg.power = 0.5 - i * 0.12;
      rg.cr = alb[0];
      rg.cg = alb[1];
      rg.cb = alb[2];
      rings.commit();
    }
    n = Math.round(26 * ctx.rate);
    for (let i = 0; i < n; i++) {
      const a = (i + rnd()) / n * 6.2832, c = Math.cos(a), s = Math.sin(a), v = rr(4, 11), r0 = rr(0.6, 1.6);
      puffs.begin();
      p.x = at[0] + c * r0;
      p.z = at[2] + s * r0;
      p.y = gy + hx * c * r0 + hz * s * r0 + 0.15;
      p.gy = gy;
      p.gx = hx;
      p.gz = hz;
      p.vx = c * v;
      p.vy = rr(0.4, 2.2) + (hx * c + hz * s) * v;
      p.vz = s * v;
      p.drag = rr(2.6, 4.2);
      p.grav = 0.05;
      p.size0 = rr(0.2, 0.35);
      p.size1 = rr(0.7, 1.5);
      p.life = rr(0.8, 1.6);
      p.r = alb[0];
      p.g = alb[1];
      p.b = alb[2];
      p.a = rr(0.12, 0.2);
      p.soft = 1;
      p.stretch = 0.02;
      p.scatter = 0.5 + 0.7 * snow;
      puffs.commit();
    }
    at[1] = y0;
    for (let i = 0; i < 4; i++) {
      sparks.begin();
      sp.x = at[0];
      sp.y = at[1] + 1 + i * 2.6;
      sp.z = at[2];
      sp.vy = 22 + i * 5;
      sp.drag = 1.1;
      sp.grav = 0;
      sp.size0 = 0.4;
      sp.size1 = 0.22;
      sp.life = 0.5 + i * 0.07;
      sp.stretch = 0.09;
      sp.r = col2[0];
      sp.g = col2[1];
      sp.b = col2[2];
      sp.a = 1.6;
      sparks.commit();
    }
  }
  function record(data) {
    where(data, 1.2);
    travelFrame();
    const rider = ctx.frame && ctx.frame.rider, u = rider && rider.present ? rider.up : null;
    col2[0] = 1;
    col2[1] = 0.8;
    col2[2] = 0.36;
    wave(u ? u[0] : 0, u ? u[1] : 1, u ? u[2] : 0, 0.25, 1.25, 0.05, 0.32, 3, 1, 0);
    wave(u ? u[0] : 0, u ? u[1] : 1, u ? u[2] : 0, 0.15, 0.8, 0.035, 0.28, 2.2, 1, 0.07);
    const n = Math.round(44 * ctx.rate);
    for (let i = 0; i < n; i++) {
      const a = i * 2.39996 + rnd() * 0.5, y = rr(0.35, 1), r = Math.sqrt(Math.max(0, 1 - y * y));
      const dx = Math.cos(a) * r, dz = Math.sin(a) * r, v = rr(2.5, 6.5), c = CONFETTI[rnd() * CONFETTI.length | 0];
      sparks.begin();
      sp.x = at[0] + dx * 0.3;
      sp.y = at[1] + 0.6 + y * 0.2;
      sp.z = at[2] + dz * 0.3;
      sp.vx = dx * v;
      sp.vy = y * v;
      sp.vz = dz * v;
      sp.ax = vel[0];
      sp.ay = vel[1];
      sp.az = vel[2];
      sp.drag = rr(2.6, 3.6);
      sp.grav = 0.12;
      sp.size0 = rr(0.016, 0.03);
      sp.size1 = 0.012;
      sp.life = rr(0.6, 1.1);
      sp.r = c[0];
      sp.g = c[1];
      sp.b = c[2];
      sp.a = rr(4, 7);
      sp.twinkle = 1;
      sp.stretch = 0.012;
      sparks.commit();
    }
  }
  return {
    emit(type, data) {
      if (type === "ring") ring(data);
      else if (type === "beacon") beacon(data);
      else if (type === "record") record(data);
      else if (type === "wake") ctx.atmosphere && ctx.atmosphere.wake(data && data.colour ? colourOf(data.colour, EMBER3, col2) : null);
      else return false;
      return true;
    },
    update() {
    },
    onEvent() {
    },
    dispose() {
    }
  };
}
var RING2, EMBER3, CONFETTI;
var init_moments = __esm({
  "src/fx/moments.js"() {
    init_space();
    init_core();
    RING2 = [0.35, 0.9, 1];
    EMBER3 = [1, 0.8, 0.46];
    CONFETTI = [[1, 0.78, 0.28], [1, 0.78, 0.28], [0.3, 0.9, 1], [1, 0.35, 0.8], [1, 1, 1]];
  }
});

// src/fx/ribbon.js
function createRibbon(ctx) {
  const tune = { width: 0.14, brightness: 5, halfLength: ctx.opts.boardHalfLength ?? 0.75, life: LIFE, bigAir: 0.7, trickHold: 0.9 };
  const verts = 2 * N2 * 2;
  const geo = new BufferGeometry();
  const pos = new Float32Array(verts * 3), tan2 = new Float32Array(verts * 4), dat = new Float32Array(verts * 4);
  const aP = new BufferAttribute(pos, 3), aT = new BufferAttribute(tan2, 4), aD = new BufferAttribute(dat, 4);
  for (const a of [aP, aT, aD]) a.setUsage(DynamicDrawUsage);
  geo.setAttribute("position", aP);
  geo.setAttribute("aTan", aT);
  geo.setAttribute("aDat", aD);
  const idx2 = [];
  for (let r = 0; r < 2; r++) for (let i = 0; i < N2 - 1; i++) {
    const a = (r * N2 + i) * 2;
    idx2.push(a, a + 1, a + 2, a + 2, a + 1, a + 3);
  }
  geo.setIndex(idx2);
  const vC = varyingProperty("vec4", "rbC");
  const vK = varyingProperty("float", "rbK");
  const mat = premultiplied(new MeshBasicNodeMaterial());
  mat.side = DoubleSide;
  mat.vertexNode = Fn(() => {
    const p = positionGeometry, aTan = attribute("aTan", "vec4"), aDat = attribute("aDat", "vec4");
    const age = aDat.w.clamp(0, 1), live = aTan.w.abs().sub(1);
    const ang = bendAngle(p);
    const centre = bendPoint(p).toVar();
    const T2 = bendTurn(aTan.xyz, ang);
    const side = normalize2(cross(T2, cameraPosition.sub(centre)).add(vec3(0, 1e-5, 0)));
    const width = float(tune.width).mul(pow(age.oneMinus(), 0.8)).mul(smoothstep2(float(0), float(0.08), age).mul(0.7).add(0.3));
    vC.assign(vec4(aDat.rgb, aTan.w.sign()));
    vK.assign(live.mul(pow(age.oneMinus(), 2.2)).mul(airTr(centre).g).div(exposure3.max(0.05)).mul(0.42));
    return toClip(centre.add(side.mul(aTan.w.sign()).mul(width)));
  })();
  mat.outputNode = Fn(() => {
    const x = abs(vC.w).oneMinus().clamp(0, 1);
    const inkEdge = smoothstep2(float(0.02), float(0.36), x).mul(vK.mul(1.6).clamp(0, 1)).mul(0.84);
    const core = pow(x, 2.0).mul(0.65).add(pow(x, 10).mul(1.15));
    const white2 = mix(vC.rgb, vec3(1), pow(x, 9).mul(0.45));
    return vec4(uHeroInk.mul(inkEdge).add(white2.mul(core).mul(vK).mul(tune.brightness * 0.56)), inkEdge);
  })();
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 32;
  mesh.name = "fx.ribbon";
  mesh.visible = false;
  ctx.group.add(mesh);
  const S = 8, hist = [new Float32Array(N2 * S), new Float32Array(N2 * S)];
  let head = 0, count = 0, lastT = -1, emitting = false, trickT = -9;
  const colA = [2.3, 0.14, 0.30], colB = [2.0, 1.25, 0.20], tip = [[0, 0, 0], [0, 0, 0]], nose = [0, 0, 1];
  let strength = 0;
  function push(strength2) {
    head = (head + 1) % N2;
    count = Math.min(N2, count + 1);
    for (let r = 0; r < 2; r++) {
      const h = hist[r], o = head * S, cc = r === 0 ? colA : colB;
      h[o] = tip[r][0];
      h[o + 1] = tip[r][1];
      h[o + 2] = tip[r][2];
      h[o + 3] = ctx.time;
      h[o + 4] = cc[0];
      h[o + 5] = cc[1];
      h[o + 6] = cc[2];
      h[o + 7] = strength2;
    }
  }
  function write() {
    const now = ctx.time;
    let any2 = false;
    for (let r = 0; r < 2; r++) {
      const h = hist[r];
      for (let i = 0; i < N2; i++) {
        const k = Math.min(i, Math.max(0, count - 1)), o = (head - k + N2) % N2 * S;
        const kn = Math.max(0, k - 1), ko = Math.min(Math.max(0, count - 1), k + 1);
        const on = (head - kn + N2) % N2 * S, oo = (head - ko + N2) % N2 * S;
        let tx = deltaX(h[on], h[oo]), ty = h[on + 1] - h[oo + 1], tz = h[on + 2] - h[oo + 2];
        const tl = Math.hypot(tx, ty, tz);
        if (tl > 1e-5) {
          tx /= tl;
          ty /= tl;
          tz /= tl;
        } else {
          tx = 0;
          ty = 0;
          tz = 1;
        }
        const age = count === 0 ? 1 : (now - h[o + 3]) / tune.life, st = i >= count || age >= 1 ? 0 : h[o + 7];
        if (st > 0) any2 = true;
        for (let sdx = 0; sdx < 2; sdx++) {
          const v = (r * N2 + i) * 2 + sdx, sgn = sdx ? 1 : -1;
          pos[v * 3] = h[o];
          pos[v * 3 + 1] = h[o + 1];
          pos[v * 3 + 2] = h[o + 2];
          tan2[v * 4] = tx;
          tan2[v * 4 + 1] = ty;
          tan2[v * 4 + 2] = tz;
          tan2[v * 4 + 3] = sgn * (1 + st);
          dat[v * 4] = h[o + 4];
          dat[v * 4 + 1] = h[o + 5];
          dat[v * 4 + 2] = h[o + 6];
          dat[v * 4 + 3] = age;
        }
      }
    }
    aP.needsUpdate = aT.needsUpdate = aD.needsUpdate = true;
    mesh.visible = any2;
    return any2;
  }
  function update(frame2) {
    const rider = frame2.rider, dt = ctx.dt;
    if (!rider || !rider.present || ctx.teleported) {
      count = 0;
      emitting = false;
      strength = 0;
      mesh.visible = false;
      return;
    }
    const state = rider.state;
    const sinceTrick = ctx.time - trickT, air = rider.airTime ?? 0;
    const sp = rider.speed ?? Math.hypot(rider.velocity[0], rider.velocity[2]);
    const carve = Math.abs(rider.carve ?? 0);
    const jetOn = !!(frame2.jet && frame2.jet.on);
    const rideFlow = sp > 6 ? Math.min(0.82, 0.24 + 0.44 * sstep(6, 26, sp) + 0.36 * carve) : 0;
    const want = state === "bail" || state === "idle" ? 0 : Math.max(
      sinceTrick < tune.trickHold ? 1 : 0,
      state === "grind" ? 1 : 0,
      state === "fly" || jetOn ? 0.96 : 0,
      !rider.grounded ? Math.min(1, 0.45 + Math.max(0, air - 0.15) * 0.9) : 0,
      rideFlow
    );
    strength += (want - strength) * (1 - Math.exp(-dt * (want > strength ? 14 : 5)));
    const on = strength > 0.03;
    const hs = heroFx.style;
    const k = 1 - Math.exp(-dt * 12);
    const tcA = sinceTrick < tune.trickHold ? hs.highlight : hs.ribbonA;
    const tcB = hs.ribbonB;
    colA[0] += (tcA[0] - colA[0]) * k;
    colA[1] += (tcA[1] - colA[1]) * k;
    colA[2] += (tcA[2] - colA[2]) * k;
    colB[0] += (tcB[0] - colB[0]) * k;
    colB[1] += (tcB[1] - colB[1]) * k;
    colB[2] += (tcB[2] - colB[2]) * k;
    if (on) {
      const b = rider.board, hasB = b && b.length >= 16 && b[15] !== 0 && Number.isFinite(b[12]);
      const cx = hasB ? b[12] : rider.position[0], cy = hasB ? b[13] : rider.position[1], cz = hasB ? b[14] : rider.position[2];
      const f = hasB && Math.hypot(b[4], b[5], b[6]) > 0.5 ? nose : rider.forward;
      if (f === nose) {
        nose[0] = b[4];
        nose[1] = b[5];
        nose[2] = b[6];
      }
      const fl = Math.hypot(f[0], f[1], f[2]) || 1, L2 = tune.halfLength / fl;
      tip[0][0] = cx + f[0] * L2;
      tip[0][1] = cy + f[1] * L2;
      tip[0][2] = cz + f[2] * L2;
      tip[1][0] = cx - f[0] * L2;
      tip[1][1] = cy - f[1] * L2;
      tip[1][2] = cz - f[2] * L2;
      if (!emitting) {
        if (count > 0) {
          const keep = [[...tip[0]], [...tip[1]]];
          for (let r = 0; r < 2; r++) {
            const o = head * S;
            tip[r][0] = hist[r][o];
            tip[r][1] = hist[r][o + 1];
            tip[r][2] = hist[r][o + 2];
          }
          push(0);
          tip[0] = keep[0];
          tip[1] = keep[1];
        }
        push(0);
        lastT = ctx.time;
        emitting = true;
      }
      if (ctx.time - lastT >= STEP) {
        push(strength);
        lastT = ctx.time;
      } else if (count > 0) {
        for (let r = 0; r < 2; r++) {
          const h = hist[r], o = head * S;
          if (h[o + 7] > 0) {
            h[o] = tip[r][0];
            h[o + 1] = tip[r][1];
            h[o + 2] = tip[r][2];
          }
        }
      }
    } else emitting = false;
    if (count > 0) {
      if (!write() && !on) count = 0;
    } else mesh.visible = false;
  }
  return {
    tune,
    update,
    mesh,
    onEvent(ev) {
      if (ev.type === "trick") trickT = ctx.time;
    },
    dispose() {
      geo.dispose();
      mat.dispose();
    }
  };
}
var N2, LIFE, STEP, COLOURS;
var init_ribbon = __esm({
  "src/fx/ribbon.js"() {
    init_bend();
    init_space();
    init_core();
    N2 = 52;
    LIFE = 0.72;
    STEP = LIFE / (N2 - 4);
    COLOURS = {
      air: [0.3, 0.82, 1],
      fly: [1, 0.5, 0.12],
      grind: [0.45, 1, 0.35],
      trick: [1, 0.32, 0.9],
      big: [1, 0.8, 0.3]
    };
  }
});

// src/fx/rings.js
function createRings2(ctx) {
  const geo = quadGeometry(CAP);
  const arrays = FIELDS3.map(() => new Float32Array(CAP * 4));
  const attrs = arrays.map((a, i) => {
    const at = new InstancedBufferAttribute(a, 4);
    at.setUsage(DynamicDrawUsage);
    geo.setAttribute(FIELDS3[i], at);
    return at;
  });
  const [A2, Bv, C, D, E] = arrays;
  for (let i = 0; i < CAP; i++) {
    A2[i * 4 + 3] = -1e6;
    Bv[i * 4 + 3] = 1;
  }
  const noise = noiseAtlas();
  const vP = varyingProperty("vec4", "rgP");
  const vQ = varyingProperty("vec4", "rgQ");
  const vCol = varyingProperty("vec3", "rgCol"), vAdd = varyingProperty("vec3", "rgAdd");
  const mat = premultiplied(new MeshBasicNodeMaterial());
  mat.side = DoubleSide;
  mat.forceSinglePass = true;
  mat.vertexNode = Fn(() => {
    const a = attribute("rgA", "vec4"), b = attribute("rgB", "vec4"), c = attribute("rgC", "vec4"), d = attribute("rgD", "vec4"), e = attribute("rgE", "vec4");
    const age = fxTime.sub(a.w).toVar();
    const a01 = age.div(b.w).toVar();
    const alive = age.greaterThanEqual(0).and(a01.lessThan(1));
    const dust = c.w.greaterThan(0.5);
    const grow = pow(a01.clamp(0, 1).oneMinus(), 2.4).oneMinus();
    const rad = mix(c.x, c.y, grow).toVar();
    const half = c.z.mul(select(dust, a01.mul(1.6).add(0.7), a01.mul(0.6).oneMinus())).toVar();
    const reach2 = rad.add(half.mul(select(dust, float(1.6), float(3.2))));
    const n = normalize2(b.xyz).toVar();
    const t1 = normalize2(cross(n, select(abs(n.y).lessThan(0.9), vec3(0, 1, 0), vec3(1, 0, 0)))).toVar();
    const t2 = cross(n, t1).toVar();
    const corner = positionGeometry.xy;
    const centre = a.xyz.add(e.xyz.mul(age)).toVar();
    const off = t1.mul(corner.x).add(t2.mul(corner.y)).mul(reach2).toVar();
    const ang = bendAngle(centre);
    const bent = bendPoint(centre).add(bendTurn(off, ang)).toVar();
    const dist = length(cameraPosition.sub(bent));
    const env = smoothstep2(float(0), float(0.06), a01).mul(pow(a01.clamp(0, 1).oneMinus(), select(dust, float(1.1), float(0.7)))).mul(smoothstep2(float(0.5), float(1.6), dist)).toVar();
    vP.assign(vec4(corner.mul(reach2), rad, half));
    vQ.assign(vec4(a01, e.w, c.w, env.mul(d.w)));
    const p = centre.add(off);
    const sun = sunLight3(p).mul(sunVis2(p));
    const amb = skyAmbient3(p, vec3(0, 1, 0));
    const { tr, add: add3 } = hazeParts(p);
    const mu = dot(bendTurn(normalize2(bent.sub(cameraPosition)), ang.negate()), sunDir3(p));
    const lobe = hg(mu, 0.6).mul(0.22).min(1.4);
    vCol.assign(select(dust, d.rgb.mul(sun.mul(lobe.add(0.6)).add(amb.mul(1.05))).mul(tr), d.rgb.div(exposure3.max(0.05)).mul(airTr(bent))));
    vAdd.assign(select(dust, add3, vec3(0)));
    return select(alive.and(env.greaterThan(4e-3)), toClip(bent), vec4(0, 0, -4, 1));
  })();
  mat.outputNode = Fn(() => {
    const rho = length(vP.xy), dr = rho.sub(vP.z), half = vP.w.max(1e-3);
    const a = vQ.x, seed = vQ.y;
    const turn3 = atan(vP.y, vP.x).div(6.2832);
    const x = dr.div(half);
    const lead = smoothstep2(float(0.25), float(1), x).oneMinus().mul(smoothstep2(float(-3.2), float(0), x));
    const core = exp(x.mul(x).mul(-3.2));
    const n1 = noise.sample(vec2(turn3.mul(3).add(seed), rho.mul(0.09).sub(a.mul(0.25)).add(seed.mul(7))));
    const n2 = noise.sample(vec2(turn3.mul(9).add(seed.mul(3)), rho.mul(0.3).add(a.mul(0.4))));
    const arcs = smoothstep2(a.mul(1.15).sub(0.32), a.mul(1.15).add(0.14), n1.b.mul(0.7).add(n2.g.mul(0.3)));
    const light = core.mul(1).add(lead.mul(0.18)).mul(arcs).mul(n2.r.mul(0.5).add(0.75));
    const band = smoothstep2(float(0.2), float(1.6), abs(x)).oneMinus();
    const dens = n1.r.mul(0.75).add(n2.r.mul(0.35)).add(n2.g.mul(0.2));
    const th = a.mul(0.75).add(0.12);
    const veil = band.mul(smoothstep2(th, th.add(0.45), dens));
    const dusty = vQ.z.greaterThan(0.5);
    const inkBand = smoothstep2(float(1.65), float(0.35), abs(x)).mul(arcs).mul(vQ.w.min(1)).mul(0.82);
    const alpha = select(dusty, veil.mul(vQ.w), inkBand);
    const rgb = select(dusty, vCol.add(vAdd).mul(alpha), uHeroInk.mul(inkBand).add(vCol.mul(light).mul(vQ.w).mul(0.62)));
    return vec4(rgb, alpha);
  })();
  const mesh = new Mesh(geo, mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = 21;
  mesh.name = "fx.rings";
  mesh.visible = false;
  ctx.group.add(mesh);
  const r = { x: 0, y: 0, z: 0, t: 0, nx: 0, ny: 1, nz: 0, life: 0.3, r0: 0.5, r1: 2, width: 0.08, dust: 0, cr: 1, cg: 1, cb: 1, power: 3, ax: 0, ay: 0, az: 0 };
  let cursor = 0, lastAlive = -1, dirty = false;
  return {
    r,
    mesh,
    begin() {
      r.t = ctx.time;
      r.nx = 0;
      r.ny = 1;
      r.nz = 0;
      r.life = 0.3;
      r.r0 = 0.5;
      r.r1 = 2;
      r.width = 0.08;
      r.dust = 0;
      r.cr = r.cg = r.cb = 1;
      r.power = 3;
      r.ax = r.ay = r.az = 0;
      return r;
    },
    commit() {
      const i = cursor * 4;
      A2[i] = r.x;
      A2[i + 1] = r.y;
      A2[i + 2] = r.z;
      A2[i + 3] = r.t;
      Bv[i] = r.nx;
      Bv[i + 1] = r.ny;
      Bv[i + 2] = r.nz;
      Bv[i + 3] = Math.max(0.02, r.life);
      C[i] = r.r0;
      C[i + 1] = r.r1;
      C[i + 2] = r.width;
      C[i + 3] = r.dust ? 1 : 0;
      D[i] = r.cr;
      D[i + 1] = r.cg;
      D[i + 2] = r.cb;
      D[i + 3] = r.power;
      E[i] = r.ax;
      E[i + 1] = r.ay;
      E[i + 2] = r.az;
      E[i + 3] = rnd();
      cursor = (cursor + 1) % CAP;
      dirty = true;
      lastAlive = Math.max(lastAlive, r.t + r.life);
    },
    /** Once per frame, after everything has emitted. */
    update() {
      if (dirty) {
        for (const at of attrs) at.needsUpdate = true;
        dirty = false;
      }
      mesh.visible = ctx.time <= lastAlive;
    },
    clear() {
      for (let i = 0; i < CAP; i++) A2[i * 4 + 3] = -1e6;
      lastAlive = -1;
      dirty = true;
      mesh.visible = false;
    },
    dispose() {
      geo.dispose();
      mat.dispose();
    }
  };
}
var FIELDS3, CAP;
var init_rings = __esm({
  "src/fx/rings.js"() {
    init_bend();
    init_core();
    FIELDS3 = ["rgA", "rgB", "rgC", "rgD", "rgE"];
    CAP = 64;
  }
});

function createHeroAura(ctx) {
  const { sparks, rings } = ctx;
  const sp = sparks.p, rg = rings.r;
  let auraAcc = 0, carveAcc = 0, ringT = 0;

  function burst(kind = "swap") {
    const rider = ctx.frame && ctx.frame.rider;
    if (!rider || !rider.present) return;
    const hs = heroFx.style;
    const p = rider.position, u = rider.up, vel = rider.velocity;
    const cx = p[0] + u[0] * 0.95, cy = p[1] + u[1] * 0.95, cz = p[2] + u[2] * 0.95;
    const isSwap = kind === "swap";
    const f = rider.forward;
    // Double staggered expanding hero energy rings starting at r0=0.78m so hero silhouette stays 100% razor-clear!
    for (let i = 0; i < (isSwap ? 2 : 1); i++) {
      rings.begin();
      rg.t = ctx.time + i * 0.06;
      rg.x = cx;
      rg.y = i === 0 ? p[1] + u[1] * 0.16 : cy;
      rg.z = cz;
      if (i === 0) {
        rg.nx = u[0]; rg.ny = u[1]; rg.nz = u[2];
      } else {
        rg.nx = f[0]; rg.ny = f[1]; rg.nz = f[2];
      }
      rg.r0 = isSwap ? (i === 0 ? 0.78 : 0.92) : 0.45;
      rg.r1 = isSwap ? (i === 0 ? 3.2 : 2.35) : 1.95;
      rg.width = isSwap ? 0.16 : 0.10;
      rg.life = isSwap ? 0.42 : 0.32;
      rg.dust = 0;
      rg.power = isSwap ? 2.6 : 2.4;
      const rc = i === 0 ? hs.ringCol : hs.ringCol2;
      rg.cr = rc[0]; rg.cg = rc[1]; rg.cb = rc[2];
      rg.ax = vel[0] * 0.85; rg.ay = vel[1] * 0.85; rg.az = vel[2] * 0.85;
      rings.commit();
    }
    const cnt = Math.round((isSwap ? 34 : 20) * ctx.rate);
    for (let i = 0; i < cnt; i++) {
      const a = i * 2.39996 + rnd() * 0.5;
      const elev = rr(-0.28, 0.72);
      const rad = Math.sqrt(Math.max(0.18, 1 - elev * elev));
      const dx = Math.cos(a) * rad, dy = elev, dz = Math.sin(a) * rad;
      const spd = isSwap ? rr(4.2, 8.8) : rr(3.0, 6.5);
      const pick = rnd();
      const col = pick < 0.5 ? hs.primary : pick < 0.82 ? hs.secondary : hs.tertiary;
      // Carve clean 0.85m center hero window so newly swapped character is NEVER whited out!
      const rStart = isSwap ? rr(0.85, 1.25) : rr(0.45, 0.75);
      sparks.begin();
      sp.t = ctx.time + (isSwap ? 0.04 : 0);
      sp.x = cx + dx * rStart;
      sp.y = cy + dy * rStart * 0.75;
      sp.z = cz + dz * rStart;
      sp.vx = dx * spd;
      sp.vy = dy * spd + rr(0.4, 1.8);
      sp.vz = dz * spd;
      sp.ax = vel[0] * 0.75;
      sp.ay = vel[1] * 0.5;
      sp.az = vel[2] * 0.75;
      sp.drag = rr(2.0, 3.2);
      sp.grav = hs.auraMode === "stardust" || hs.auraMode === "foxfire" ? -0.1 : 0.22;
      sp.size0 = hs.auraMode === "basswave" || hs.auraMode === "slash" ? rr(0.26, 0.44) : rr(0.20, 0.36);
      sp.size1 = sp.size0 * 0.45;
      sp.life = rr(0.42, 0.85);
      sp.r = col[0]; sp.g = col[1]; sp.b = col[2];
      sp.a = rr(1.9, 3.1);
      sp.stretch = hs.auraMode === "slash" ? 0.014 : hs.auraMode === "lightning" ? 0.022 : 0.0;
      sp.twinkle = hs.auraMode === "stardust" || hs.auraMode === "foxfire" ? 0.85 : 0.3;
      sparks.commit();
    }
  }

  function update(frame2) {
    const rider = frame2.rider, dt = ctx.dt;
    if (!rider || !rider.present || ctx.teleported) return;
    const hs = heroFx.style;
    const mode = hs.auraMode;
    const p = rider.position, u = rider.up, f = rider.forward, vel = rider.velocity;
    const sp0 = rider.speed ?? Math.hypot(vel[0], vel[2]);
    const carve = Math.abs(rider.carve ?? 0);
    const jetOn = !!(frame2.jet && frame2.jet.on);
    const fast = sstep(3, 24, sp0);
    // 1. Continuous Hero Signature Aura Particles (subtle while grounded skiing, full power when airborne/jetpacking!)
    const groundedScale = rider.grounded && !jetOn ? 0.42 : 1.0;
    const baseRate = (mode === "slash" ? 8 : mode === "basswave" ? 13 : mode === "stardust" ? 18 : 20) * groundedScale;
    const speedMul = (mode === "slash" ? 14 : mode === "basswave" ? 18 : 30) * groundedScale;
    auraAcc += (baseRate + speedMul * fast + (jetOn ? (mode === "slash" ? 7 : 14) : 0)) * ctx.rate * dt;
    const n = Math.min(8, Math.floor(auraAcc));
    auraAcc -= n;
    for (let i = 0; i < n; i++) {
      const a = rnd() * 6.2832;
      const pick = rnd();
      const col = pick < 0.55 ? hs.primary : pick < 0.85 ? hs.secondary : hs.tertiary;
      sparks.begin();
      sp.t = ctx.time - dt * rnd();
      if (mode === "slash") {
        // CORVUS-X: 5-8 dramatic stretched obsidian-crimson katana whip arcs framing clear 0.8m hero window!
        const along = rr(-1.35, 0.55);
        const side = (rnd() < 0.5 ? -1 : 1) * rr(0.78, 1.42);
        const rx = u[1] * f[2] - u[2] * f[1], ry = u[2] * f[0] - u[0] * f[2], rz = u[0] * f[1] - u[1] * f[0];
        const lift = rr(0.28, 1.48);
        sp.x = p[0] + f[0] * along + rx * side + u[0] * lift;
        sp.y = p[1] + f[1] * along + ry * side + u[1] * lift;
        sp.z = p[2] + f[2] * along + rz * side + u[2] * lift;
        sp.vx = -f[0] * rr(2.4, 5.8) + rx * side * 1.6 + rr(-0.5, 0.5);
        sp.vy = u[1] * rr(0.4, 1.8) + rr(-0.3, 0.4);
        sp.vz = -f[2] * rr(2.4, 5.8) + rz * side * 1.6 + rr(-0.5, 0.5);
        sp.ax = vel[0] * 0.45; sp.ay = vel[1] * 0.35; sp.az = vel[2] * 0.45;
        sp.drag = rr(2.4, 3.6); sp.grav = -0.02;
        sp.size0 = rr(0.24, 0.40); sp.size1 = 0.09;
        sp.life = rr(0.26, 0.52);
        sp.stretch = 0.028; sp.twinkle = 0.2;
      } else if (mode === "lightning") {
        // ONI-ZERO: Forked high-voltage cyan-cobalt lightning arcs snapping tightly around Raijin halo & board!
        const rad = rr(0.35, 0.72), lift = rnd() < 0.5 ? rr(0.08, 0.32) : rr(0.95, 1.58);
        sp.x = p[0] + Math.cos(a) * rad;
        sp.y = p[1] + lift;
        sp.z = p[2] + Math.sin(a) * rad;
        sp.vx = Math.cos(a) * rr(2.0, 5.2) + rr(-1.2, 1.2);
        sp.vy = rr(-1.0, 2.6);
        sp.vz = Math.sin(a) * rr(2.0, 5.2) + rr(-1.2, 1.2);
        sp.ax = vel[0] * 0.62; sp.ay = vel[1] * 0.5; sp.az = vel[2] * 0.62;
        sp.drag = rr(3.0, 4.8); sp.grav = 0.0;
        sp.size0 = rr(0.22, 0.40); sp.size1 = 0.09;
        sp.life = rr(0.20, 0.42);
        sp.stretch = 0.022; sp.twinkle = 0.75;
      } else if (mode === "stardust") {
        // ECLIPSE-00: Razor-sharp 4-point celestial astroid gold stars with burnt-bronze ink edge!
        const rad = rr(0.32, 0.82), lift = rr(0.16, 1.62);
        sp.x = p[0] + Math.cos(a) * rad;
        sp.y = p[1] + lift;
        sp.z = p[2] + Math.sin(a) * rad;
        sp.vx = Math.cos(a) * rr(0.4, 1.6) - f[0] * rr(0.5, 2.0);
        sp.vy = rr(0.4, 1.8);
        sp.vz = Math.sin(a) * rr(0.4, 1.6) - f[2] * rr(0.5, 2.0);
        sp.ax = vel[0] * 0.34; sp.ay = vel[1] * 0.25; sp.az = vel[2] * 0.34;
        sp.drag = rr(1.8, 3.0); sp.grav = -0.14;
        sp.size0 = rr(0.17, 0.34); sp.size1 = 0.05;
        sp.life = rr(0.60, 1.25);
        sp.stretch = 0.0; sp.twinkle = 0.92;
      } else if (mode === "foxfire") {
        // KITSUNE-ZERO: Slender 1.65:1 fluttering sakura/foxfire petals tumbling cleanly around her wake!
        const rad = rr(0.42, 0.95), lift = rr(0.22, 1.50);
        const swirl = ctx.time * 2.5 + a;
        sp.x = p[0] + Math.cos(swirl) * rad;
        sp.y = p[1] + lift;
        sp.z = p[2] + Math.sin(swirl) * rad;
        sp.vx = -Math.sin(swirl) * rr(1.2, 2.8) - f[0] * rr(0.8, 2.4);
        sp.vy = rr(0.5, 1.8);
        sp.vz = Math.cos(swirl) * rr(1.2, 2.8) - f[2] * rr(0.8, 2.4);
        sp.ax = vel[0] * 0.35; sp.ay = vel[1] * 0.25; sp.az = vel[2] * 0.35;
        sp.drag = rr(2.0, 3.4); sp.grav = -0.16;
        sp.size0 = rr(0.12, 0.22); sp.size1 = 0.05;
        sp.life = rr(0.58, 1.15);
        sp.stretch = 0.002; sp.twinkle = 0.65;
      } else if (mode === "basswave") {
        // BEAT-FROG: Compact upright cel-outlined 4-column LED EQ stickers clearing 0.78m hero window!
        const beat = 0.8 + 0.35 * Math.pow(Math.max(0, Math.sin(ctx.time * 13.4)), 2);
        const rad = rr(0.78, 1.32), lift = rr(0.28, 1.42);
        sp.x = p[0] + Math.cos(a) * rad;
        sp.y = p[1] + lift;
        sp.z = p[2] + Math.sin(a) * rad;
        sp.vx = Math.cos(a) * rr(1.4, 3.4) * beat - f[0] * rr(1.2, 2.8);
        sp.vy = rr(0.4, 2.0) * beat;
        sp.vz = Math.sin(a) * rr(1.4, 3.4) * beat - f[2] * rr(1.2, 2.8);
        sp.ax = vel[0] * 0.4; sp.ay = vel[1] * 0.28; sp.az = vel[2] * 0.4;
        sp.drag = rr(2.2, 3.4); sp.grav = 0.04;
        sp.size0 = rr(0.12, 0.19) * beat; sp.size1 = sp.size0 * 0.82;
        sp.life = rr(0.38, 0.76);
        sp.stretch = 0.0; sp.twinkle = 0.12;
      } else {
        // PRESSMAKE: Crisp console-ink-backed arcade star-sparks
        const rad = rr(0.28, 0.65), lift = rr(0.14, 1.32);
        sp.x = p[0] + Math.cos(a) * rad;
        sp.y = p[1] + lift;
        sp.z = p[2] + Math.sin(a) * rad;
        sp.vx = Math.cos(a) * rr(1.0, 3.2) - f[0] * rr(1.0, 3.2);
        sp.vy = rr(0.3, 1.8);
        sp.vz = Math.sin(a) * rr(1.0, 3.2) - f[2] * rr(1.0, 3.2);
        sp.ax = vel[0] * 0.45; sp.ay = vel[1] * 0.35; sp.az = vel[2] * 0.45;
        sp.drag = rr(2.2, 3.4); sp.grav = 0.14;
        sp.size0 = rr(0.15, 0.28); sp.size1 = 0.04;
        sp.life = rr(0.35, 0.72);
        sp.stretch = 0.010; sp.twinkle = 0.45;
      }
      sp.r = col[0]; sp.g = col[1]; sp.b = col[2];
      sp.a = rr(1.9, 3.2) * (0.75 + 0.35 * fast);
      sparks.commit();
    }

    // 2. Subtle Edge-Energy Accent Sparks ONLY on hard carves (let crisp white powder spray own the skiing feel!)
    if (rider.grounded && sp0 > 9 && carve > 0.25) {
      const intensity = Math.min(1.0, (carve - 0.22) * 1.3);
      const carveRate = mode === "slash" ? 8 : mode === "basswave" ? 10 : 14;
      carveAcc += carveRate * intensity * ctx.rate * dt;
      const cn = Math.min(4, Math.floor(carveAcc));
      carveAcc -= cn;
      const rx = u[1] * f[2] - u[2] * f[1], ry = u[2] * f[0] - u[0] * f[2], rz = u[0] * f[1] - u[1] * f[0];
      const sideSign = (rider.carve ?? 0) >= 0 ? -1 : 1;
      for (let i = 0; i < cn; i++) {
        const col = i % 3 === 0 ? hs.secondary : hs.primary;
        sparks.begin();
        sp.t = ctx.time - dt * rnd();
        sp.x = p[0] + f[0] * rr(-0.45, 0.35) + rx * sideSign * rr(0.28, 0.48) + u[0] * 0.10;
        sp.y = p[1] + f[1] * rr(-0.45, 0.35) + ry * sideSign * rr(0.28, 0.48) + u[1] * 0.10;
        sp.z = p[2] + f[2] * rr(-0.45, 0.35) + rz * sideSign * rr(0.28, 0.48) + u[2] * 0.10;
        const out = rr(2.5, 5.2) * intensity, upv = rr(1.2, 3.4) * intensity;
        sp.vx = rx * sideSign * out - f[0] * rr(1, 2.8) + u[0] * upv;
        sp.vy = ry * sideSign * out - f[1] * rr(1, 2.8) + u[1] * upv;
        sp.vz = rz * sideSign * out - f[2] * rr(1, 2.8) + u[2] * upv;
        sp.ax = vel[0] * 0.45; sp.ay = vel[1] * 0.25; sp.az = vel[2] * 0.45;
        sp.drag = rr(2.0, 3.2);
        sp.grav = mode === "stardust" || mode === "foxfire" ? 0.12 : 0.72;
        sp.size0 = rr(0.08, 0.14); sp.size1 = 0.03;
        sp.life = rr(0.24, 0.48);
        sp.r = col[0]; sp.g = col[1]; sp.b = col[2];
        sp.a = rr(1.6, 2.6);
        sp.stretch = mode === "slash" ? 0.020 : mode === "lightning" ? 0.018 : 0.0;
        sp.twinkle = mode === "basswave" ? 0.15 : 0.45;
        sp.gy = ctx.ground.h; sp.gx = ctx.ground.gx; sp.gz = ctx.ground.gz;
        sparks.commit();
      }
    }

    // 3. Signature Periodic Pulse Rings ONLY while airborne or jetpacking (keeps snow skiing clean & natural!)
    ringT -= dt;
    if (ringT <= 0 && (jetOn || !rider.grounded)) {
      if (mode === "basswave") {
        ringT = 0.468; // exact 128 BPM bass pulse!
        rings.begin();
        rg.x = p[0] + u[0] * 0.90 - f[0] * 0.55;
        rg.y = p[1] + u[1] * 0.90 - f[1] * 0.55;
        rg.z = p[2] + u[2] * 0.90 - f[2] * 0.55;
        rg.nx = f[0]; rg.ny = f[1]; rg.nz = f[2];
        rg.r0 = 0.28; rg.r1 = 1.65; rg.width = 0.145; rg.life = 0.45;
        rg.dust = 0; rg.power = 3.5;
        const rc = rnd() < 0.55 ? hs.ringCol : hs.ringCol2;
        rg.cr = rc[0]; rg.cg = rc[1]; rg.cb = rc[2];
        rg.ax = vel[0] * 0.35; rg.ay = vel[1] * 0.35; rg.az = vel[2] * 0.35;
        rings.commit();
      } else if (mode === "lightning") {
        ringT = 0.36;
        rings.begin();
        rg.x = p[0] + u[0] * 0.14;
        rg.y = p[1] + u[1] * 0.14;
        rg.z = p[2] + u[2] * 0.14;
        rg.nx = u[0]; rg.ny = u[1]; rg.nz = u[2];
        rg.r0 = 0.32; rg.r1 = 1.25; rg.width = 0.085; rg.life = 0.30;
        rg.dust = 0; rg.power = 2.7;
        rg.cr = hs.ringCol[0]; rg.cg = hs.ringCol[1]; rg.cb = hs.ringCol[2];
        rg.ax = vel[0] * 0.4; rg.ay = vel[1] * 0.4; rg.az = vel[2] * 0.4;
        rings.commit();
      } else if (mode === "stardust" && (jetOn || sp0 > 12 || !rider.grounded)) {
        ringT = 0.55;
        rings.begin();
        rg.x = p[0] + u[0] * 1.15 - f[0] * 0.42;
        rg.y = p[1] + u[1] * 1.15 - f[1] * 0.42;
        rg.z = p[2] + u[2] * 1.15 - f[2] * 0.42;
        rg.nx = f[0]; rg.ny = f[1]; rg.nz = f[2];
        rg.r0 = 0.36; rg.r1 = 1.45; rg.width = 0.075; rg.life = 0.45;
        rg.dust = 0; rg.power = 2.7;
        rg.cr = hs.ringCol[0]; rg.cg = hs.ringCol[1]; rg.cb = hs.ringCol[2];
        rg.ax = vel[0] * 0.25; rg.ay = vel[1] * 0.25; rg.az = vel[2] * 0.25;
        rings.commit();
      } else {
        ringT = 0.5;
      }
    }
  }

  return {
    update,
    burst,
    onEvent(ev) {
      if (ev.type === "trick" || ev.type === "jump") burst(ev.type);
    },
    dispose() {}
  };
}

// src/fx/index.js
var fx_exports = {};
__export(fx_exports, {
  DEFAULT_NOZZLES: () => DEFAULT_NOZZLES,
  initFx: () => initFx
});
function initFx(stage, world, opts = {}) {
  const disabled = new Set(opts.disable ?? []);
  const group = new Group();
  group.name = "fx";
  stage.scene.add(group);
  const puffs = createParticles({ capacity: POOLS.puffs, kind: "puff", renderOrder: 20, name: "fx.puffs" });
  const sparks = createParticles({ capacity: POOLS.sparks, kind: "spark", renderOrder: 31, name: "fx.sparks" });
  group.add(puffs.mesh, sparks.mesh);
  let heightNode = null, heightSource = "none";
  if (!disabled.has("atmosphere")) {
    try {
      const maps = getWorldMaps(world);
      heightNode = (xz) => {
        const h = maps.heightSample(xz, 0);
        return h.r.add(h.g);
      };
      heightSource = "terrain maps";
    } catch (e) {
      console.warn("fx: terrain maps unavailable, wisps use the coarse light bake", e);
    }
    if (!heightNode && rigGroundHeight) {
      heightNode = (xz) => rigGroundHeight(vec3(xz.x, 0, xz.y)).add(0.35);
      heightSource = "light bake";
    }
    if (!heightNode) {
      heightNode = () => texture(new DataTexture(new Uint8Array(4), 1, 1)).r;
      heightSource = "flat";
    }
  }
  const ctx = {
    stage,
    world,
    opts,
    group,
    puffs,
    sparks,
    heightNode,
    rings: null,
    time: 0,
    dt: 0,
    rate: 1,
    teleported: false,
    frame: null,
    pixelAngle: 1e-3,
    surfaceOffset: opts.surfaceOffset ?? (opts.deform ? opts.deform.surfaceOffset ?? 0 : 0),
    /** The ground under the rider this frame: height of the VISIBLE surface, gradient, what it is made of. */
    ground: { x: 0, z: 0, h: 0, gx: 0, gz: 0, snow: 1, wet: 0, depth: 1, above: 0 },
    cam: { flat: [0, 0, 0], vel: [0, 0, 0], above: 0, valid: false },
    atmosphere: null,
    live: null
  };
  ctx.rings = createRings2(ctx);
  const mods = {};
  const add3 = (name, make) => {
    if (!disabled.has(name)) mods[name] = make(ctx);
  };
  add3("spray", createSpray);
  add3("jet", createJet);
  add3("atmosphere", createAtmosphere);
  add3("speed", createSpeed);
  add3("moments", createMoments);
  add3("ribbon", createRibbon);
  add3("aura", createHeroAura);
  ctx.atmosphere = mods.atmosphere ?? null;
  const list = Object.values(mods);
  const clampZ = (z) => z < -HALF_L ? -HALF_L : z > HALF_L ? HALF_L : z;
  const height = (x, z) => world.height(wrapX(x), clampZ(z));
  function sampleGround(x, y, z) {
    const g = ctx.ground, e = 0.55;
    g.x = x;
    g.z = z;
    const h = height(x, z);
    g.gx = (height(x + e, z) - height(x - e, z)) / (2 * e);
    g.gz = (height(x, z + e) - height(x, z - e)) / (2 * e);
    const m = world.material ? world.material(wrapX(x), clampZ(z)) : null;
    g.snow = m ? m.snow : world.snow ? world.snow(wrapX(x), clampZ(z)) : 1;
    g.wet = m ? m.wet ?? 0 : 4 * g.snow * (1 - g.snow);
    g.depth = m ? m.depth ?? 1 : 1;
    g.grass = m ? m.grass ?? 0 : 0;
    const lift = opts.deform && opts.deform.sampleCPU ? opts.deform.sampleCPU(wrapX(x), clampZ(z)) : ctx.surfaceOffset * g.depth;
    g.h = h + (Number.isFinite(lift) ? lift : 0);
    g.above = y - g.h;
  }
  const last = { rx: 0, ry: 0, rz: 0, has: false, cx: 0, cy: 0, cz: 0 };
  const stats = { cpuMs: 0, puffs: 0, sparks: 0 };
  function update(frame2, live) {
    const t0 = performance.now();
    ctx.live = live ?? null;
    const dt = Math.min(0.1, Math.max(0, frame2.dt ?? 1 / 60));
    ctx.dt = dt;
    ctx.frame = frame2;
    ctx.time += dt;
    fxTime.value = ctx.time;
    const view = frame2.view, m = view.matrixWorld, ox = view.originX ?? m[12];
    const cam = ctx.cam, cf = cam.flat;
    const px2 = cf[0], py2 = cf[1], pz2 = cf[2];
    bentToFlat2(m[12], m[13], m[14], ox, cf);
    camFlat.value.set(cf[0], cf[1], cf[2]);
    camRight.value.set(m[0], m[1], m[2]);
    camUp.value.set(m[4], m[5], m[6]);
    camBack.value.set(m[8], m[9], m[10]);
    cam.above = cf[1] - height(cf[0], cf[2]);
    const fov2 = (view.fov ?? stage.camera.fov) * (Math.PI / 180);
    ctx.pixelAngle = 2 * Math.tan(fov2 / 2) / Math.max(1, stage.renderer.domElement.height);
    pixAngle.value = ctx.pixelAngle;
    const rider = frame2.rider;
    let tele = false;
    if (frame2.events) for (let i = 0; i < frame2.events.length; i++) {
      const ty = frame2.events[i].type;
      if (ty === "respawn" || ty === "axis") tele = true;
    }
    if (rider && rider.present) {
      const p = rider.position;
      if (last.has) {
        const d = Math.hypot(deltaX(p[0], last.rx), p[1] - last.ry, p[2] - last.rz);
        if (d > Math.max(6, 90 * Math.max(frame2.dt ?? dt, 1 / 120))) tele = true;
      }
      last.rx = p[0];
      last.ry = p[1];
      last.rz = p[2];
      last.has = true;
      riderPos.value.set(p[0] + rider.up[0] * 0.95, p[1] + rider.up[1] * 0.95, p[2] + rider.up[2] * 0.95);
      sampleGround(p[0], p[1], p[2]);
    } else {
      last.has = false;
      sampleGround(cf[0], cf[1], cf[2]);
    }
    const cdx = deltaX(cf[0], px2), cdy = cf[1] - py2, cdz = cf[2] - pz2, cd = Math.hypot(cdx, cdy, cdz);
    if (!cam.valid || tele || dt <= 0 || cd > Math.max(8, 140 * (frame2.dt ?? dt))) {
      cam.vel[0] = cam.vel[1] = cam.vel[2] = 0;
      cam.valid = true;
    } else {
      const k = 1 - Math.exp(-dt * 12);
      cam.vel[0] += (cdx / dt - cam.vel[0]) * k;
      cam.vel[1] += (cdy / dt - cam.vel[1]) * k;
      cam.vel[2] += (cdz / dt - cam.vel[2]) * k;
    }
    camVel.value.set(cam.vel[0], cam.vel[1], cam.vel[2]);
    ctx.teleported = tele;
    if (frame2.events) for (let i = 0; i < frame2.events.length; i++) {
      const ev = frame2.events[i];
      for (let j = 0; j < list.length; j++) list[j].onEvent(ev, frame2);
    }
    for (let j = 0; j < list.length; j++) list[j].update(frame2);
    ctx.rings.update();
    stats.puffs = puffs.stats.frame;
    stats.sparks = sparks.stats.frame;
    puffs.flush();
    sparks.flush();
    stats.cpuMs += (performance.now() - t0 - stats.cpuMs) * 0.05;
  }
  let quality = "high";
  const fx = {
    group,
    update,
    stats,
    mods,
    puffs,
    sparks,
    rings: ctx.rings,
    ctx,
    heightSource,
    /** Game-layer events. Returns false for a type nobody handles. */
    emit(type, data) {
      return mods.moments ? mods.moments.emit(type, data) : false;
    },
    /** Test and trailer hook: fires a moment at the rider ('ring' | 'beacon' | 'record' | 'wake' | 'land', a 12 m/s landing). */
    demo(type) {
      const r = ctx.frame && ctx.frame.rider;
      if (type === "ring" && r && r.present) return fx.emit("ring", { position: [r.position[0] + r.up[0] * 1.3, r.position[1] + r.up[1] * 1.3, r.position[2] + r.up[2] * 1.3], radius: 2.8 });
      if (type === "beacon" && r && r.present) return fx.emit("beacon", { position: [r.position[0] + r.forward[0] * 14, r.position[1], r.position[2] + r.forward[2] * 14] });
      if (type === "land" && r && r.present && mods.spray) {
        mods.spray.onEvent({ type: "land", impact: 12 }, ctx.frame);
        return true;
      }
      return fx.emit(type, {});
    },
    /** 'high' | 'low' (halves every count and rate). */
    setQuality(q) {
      quality = q === "low" ? "low" : "high";
      const low = quality === "low";
      ctx.rate = low ? 0.5 : 1;
      puffs.setLimit(low ? POOLS.puffs >> 1 : POOLS.puffs);
      sparks.setLimit(low ? POOLS.sparks >> 1 : POOLS.sparks);
      if (mods.atmosphere) mods.atmosphere.setQuality(low);
    },
    get quality() {
      return quality;
    },
    /** Ambient wind in flat space, m/s (default 1.7, 0, 0.9). */
    setWind(x, z) {
      wind.value.set(x, 0, z);
    },
    /** Applies per-character stylized VFX palette & spark shape live without shader recompilation. */
    setStyle(riderId, { burst = false } = {}) {
      const st = applyHeroFxStyle(riderId);
      if (mods.ribbon) mods.ribbon.tune.width = st.ribbonWidth;
      if (burst && mods.aura) mods.aura.burst("swap");
      return st;
    },
    get style() {
      return heroFx.style;
    },
    /** Drops every live particle (level reloads, hard cuts). */
    clear() {
      puffs.clear();
      sparks.clear();
      ctx.rings.clear();
      mods.spray?.sheet.clear();
    },
    dispose() {
      for (const mod2 of list) mod2.dispose && mod2.dispose();
      puffs.dispose();
      sparks.dispose();
      ctx.rings.dispose();
      stage.scene.remove(group);
    }
  };
  fx.setQuality(opts.quality === "low" ? "low" : "high");
  return fx;
}
var POOLS;
var init_fx = __esm({
  "src/fx/index.js"() {
    init_space();
    init_core();
    init_particles();
    init_spray();
    init_jet();
    init_atmosphere();
    init_speed();
    init_moments();
    init_ribbon();
    init_rings();
    init_worldmaps();
    POOLS = { puffs: 4096, sparks: 2800 };
  }
});

// src/play.js

// src/render/stage.js
init_bend();
async function createStage(canvas2, { forceWebGL = false } = {}) {
  const gputime = typeof location !== "undefined" && /[?&]gputime\b/.test(location.search);
  const renderer = new WebGPURenderer({ canvas: canvas2, antialias: !forceWebGL, forceWebGL,
    powerPreference: "high-performance", trackTimestamp: gputime });
  let lost = false, disposed = false, onLost = null;
  const handleLoss = (info) => {
    if (lost || disposed) return;
    lost = true;
    onLost?.(info);
  };
  renderer.onDeviceLost = handleLoss;
  await renderer.init();
  // Three skips its callback for an explicitly destroyed device. The canvas still needs recovery.
  renderer.backend.device?.lost.then((info) => handleLoss({ api: "WebGPU", message: info.message }));
  if (forceWebGL && (!renderer.backend.gl || renderer.backend.gl.isContextLost())) {
    renderer.dispose();
    throw new Error("WebGL2 is unavailable");
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  const scene = new Scene();
  const camera = new PerspectiveCamera(60, 1, 0.1, 2e3);
  camera.matrixAutoUpdate = false;
  const resize = () => {
    if (lost || disposed) return;
    const w = canvas2.clientWidth || window.innerWidth, h = canvas2.clientHeight || window.innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  window.addEventListener("resize", resize);
  resize();
  const stage = {
    renderer,
    scene,
    camera,
    get lost() { return lost; },
    onGraphicsLost(callback) {
      onLost = callback;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      window.removeEventListener("resize", resize);
      scene.clear();
      renderer.dispose();
    },
    /** Hook: systems may replace this with a post-processing pipeline's render. */
    draw: () => renderer.render(scene, camera),
    /**
     * Copies the frame's camera (flat render space) in and draws.
     * view = { matrixWorld: Float32Array(16), fov, originX? }. originX is the x the drum is
     * unrolled around: the rider's x in play (defaults to the camera's).
     */
    render(view) {
      if (lost || disposed) return;
      camera.matrixWorld.fromArray(view.matrixWorld);
      camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
      if (view.fov && Math.abs(view.fov - camera.fov) > 1e-3) {
        camera.fov = view.fov;
        camera.updateProjectionMatrix();
      }
      bendOriginX.value = view.originX ?? view.matrixWorld[12];
      stage.draw();
    }
  };
  return stage;
}

// src/sim/skate/index.js
init_space();
init_joints();

// src/sim/skate/boot.js
var A = "../cdn/shopifycloud/data_stories_website/assets/";
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(test, what, timeout = 3e4, signal) {
  const t0 = performance.now();
  for (; ; ) {
    signal?.throwIfAborted();
    const v = test();
    if (v) return v;
    if (performance.now() - t0 > timeout) throw new Error(`[sim] timed out waiting for ${what}`);
    await sleep(30);
  }
}
async function bootSkate(signal) {
  const early = window.__fbBoot;
  if (!early) throw new Error("[sim] the early module did not run: open the page built by tools/play/build_play.mjs (/play)");
  await until(() => early.events["skate-loader-done"], "skate-loader-done", 6e4, signal);
  const S = globalThis[/* @__PURE__ */ Symbol.for("@pmndrs/scheduler")];
  const root = [...S.roots.values()][0];
  const st = root.getState();
  const [{ t: hud }, app, meta] = await Promise.all([
    import("../cdn/shopifycloud/data_stories_website/assets/hudStore-Cu_WVBb3.js"),
    import("../cdn/shopifycloud/data_stories_website/assets/application-DzXrTmrs.js"),
    early.level
  ]);
  await until(() => window.sim && window.sim.ctrl && window.rider && hud.rider && hud.rider.root, "the rider", 3e4, signal);
  const their = st.renderer || st.gl;
  if (their && !early.keepGpu) for (const m of ["render", "compute", "clear"]) their[m] = function() {
  };
  const sim = window.sim, ctrl = sim.ctrl;
  const Q = ctrl.body.linearVelocity.constructor;
  const Quat = ctrl.body.rotation.constructor;
  const ctx = {
    A,
    S,
    root,
    st,
    hud,
    app,
    meta,
    early,
    sim,
    ctrl,
    rb: sim.rb,
    rapier: sim.R,
    rapierWorld: sim.world.world,
    Q,
    Quat,
    Y0: meta.yOffset || 0
    // our ground level in their world (see build_level.mjs)
  };
  return ctx;
}
var mayDrive = (ctx) => {
  try {
    return ctx.app.O();
  } catch {
    return true;
  }
};
async function untilRidable(ctx, timeout = 8e3, signal) {
  const t0 = performance.now();
  while (!signal?.aborted && !mayDrive(ctx) && performance.now() - t0 < timeout) await sleep(30);
  return mayDrive(ctx);
}
function disableLeftovers(ctx) {
  const { rapierWorld: w, sim } = ctx;
  let n = 0;
  w.forEachRigidBody((rb) => {
    if (rb.handle === sim.rb.handle || rb.handle === ctx.levelBody) return;
    if (rb.isEnabled()) {
      rb.setEnabled(false);
      n++;
    }
  });
  return n;
}
function setAudioLevels(ctx, T2) {
  const a = window.skateAudio;
  if (!a) return;
  for (const [bus, level] of [["board", T2.boardBus], ["music", T2.musicBus], ["ambience", T2.ambienceBus], ["world", T2.worldBus]]) {
    try {
      a.setBusLevel(bus, level, 0.1);
    } catch {
    }
  }
}
function overrideSurface(T2) {
  const sfx = window.skateSfx;
  if (!sfx || sfx.__fb) return;
  const update = sfx.update;
  sfx.update = function(view, dt) {
    if (view && T2.surface) view.surface = T2.surface;
    return update.call(this, view, dt);
  };
  sfx.__fb = true;
}

// src/sim/skate/wrap.js
init_space();
var TERRAIN_GROUPS = 131166;
var REBASE_AT = 640;
var STRIP = 896 - 512;
function installTerrain(ctx) {
  const { rapierWorld: w, rapier: R2, sim, meta } = ctx;
  const t0 = performance.now();
  const { nx, nz, step: step2, x0, z0 } = meta;
  let terrain = null;
  w.forEachCollider((co) => {
    if (terrain || co.shapeType() !== R2.ShapeType.TriMesh) return;
    if (co.shape.vertices.length / 3 === nx * nz) terrain = co;
  });
  if (!terrain) throw new Error(`[sim] the terrain collider (${nx * nz} vertices) is not in their world: rebuild the level (node tools/build.mjs)`);
  const body = terrain.parent();
  ctx.levelBody = body.handle;
  const grid = ctx.early.indexTerrain(w, terrain) ?? indexTerrainFacets(terrain.shape, meta);
  if (!grid) throw new Error("[sim] incorrect terrain grid for the collision level");
  const { heights: H, makeTable: indexed, main } = grid;
  const idx2 = main.indices;
  const facets = new Map([[terrain.handle, main]]);
  const t1 = performance.now();
  const ns = Math.min(nx - 1, Math.round(STRIP / step2));
  const copies = [terrain];
  for (const lap of [-1, 1]) {
    const i0 = lap > 0 ? 0 : nx - 1 - ns, cols = ns + 1;
    const V = new Float32Array(cols * nz * 3), I = new Uint32Array(ns * (nz - 1) * 6);
    for (let j = 0; j < nz; j++) for (let i = 0; i < cols; i++) {
      const v = j * cols + i, g = j * nx + i0 + i;
      V[v * 3] = x0 + (i0 + i) * step2;
      V[v * 3 + 1] = H[g];
      V[v * 3 + 2] = z0 + j * step2;
    }
    let q = 0;
    for (let j = 0; j < nz - 1; j++) for (let i = 0; i < ns; i++) {
      const a = j * cols + i, b = a + cols, c = a + 1, d = b + 1;
      I[q++] = a;
      I[q++] = b;
      I[q++] = c;
      I[q++] = c;
      I[q++] = b;
      I[q++] = d;
    }
    const desc = R2.ColliderDesc.trimesh(V, I, R2.TriMeshFlags.FIX_INTERNAL_EDGES).setTranslation(lap * P, 0, 0).setFriction(0).setRestitution(0).setCollisionGroups(terrain.collisionGroups() || TERRAIN_GROUPS);
    const co = w.createCollider(desc, body);
    facets.set(co.handle, indexed(V, I, (v) => Math.floor(v / cols) * nx + i0 + v % cols));
    copies.push(co);
  }
  const fill2 = (s) => {
    const queries = new Set([s.world, s.ctrl?.body?.world, s.cam?.body?.world]);
    for (const query of queries) {
      if (query?.world !== w || !(query.facets instanceof Map)) continue;
      for (const [h, f] of facets) query.facets.set(h, f);
    }
  };
  fill2(sim);
  const Y0 = ctx.Y0, last = nz - 1;
  const surface = (x, z) => {
    let u = (x - x0) / step2;
    u -= (nx - 1) * Math.floor(u / (nx - 1));
    let v = (z - z0) / step2;
    v = v < 0 ? 0 : v > last ? last : v;
    let i = Math.floor(u), j = Math.floor(v);
    if (i > nx - 2) i = nx - 2;
    if (j > nz - 2) j = nz - 2;
    u -= i;
    v -= j;
    const a = H[j * nx + i], b = H[(j + 1) * nx + i], c = H[j * nx + i + 1], d = H[(j + 1) * nx + i + 1];
    return (u + v <= 1 ? a + (c - a) * u + (b - a) * v : d + (b - d) * (1 - u) + (c - d) * (1 - v)) - Y0;
  };
  ctx.terrain = { copies, handles: new Set(copies.map((c) => c.handle)), triangles: idx2.length / 3, stripTriangles: ns * (nz - 1) * 2, surface, fill: fill2, normalsMs: t1 - t0, collidersMs: performance.now() - t1 };
  return ctx.terrain;
}
var SKIP = /* @__PURE__ */ new Set(["world", "R", "rb", "cameraWorld", "input", "mixer", "clips", "root", "skeleton", "geometry", "material", "parent", "children"]);
var isVec = (o) => typeof o.x === "number" && typeof o.y === "number" && typeof o.z === "number" && typeof o.w !== "number";
function shiftPositions(root, dx, riderX, seen, out) {
  const stack2 = [[root, 0]];
  while (stack2.length) {
    const [o, depth2] = stack2.pop();
    if (o === null || typeof o !== "object" || seen.has(o)) continue;
    seen.add(o);
    if (++out.visited > 6e4) {
      out.capped = true;
      return;
    }
    if (ArrayBuffer.isView(o) || o instanceof ArrayBuffer || o.isObject3D || o.isBufferGeometry || o.isMaterial || o.isSkeleton || o.isTexture || typeof Node !== "undefined" && o instanceof Node) continue;
    if (isVec(o)) {
      if (Math.abs(o.x - riderX) < 300 && Math.abs(o.x) > 340) {
        o.x += dx;
        out.shifted++;
      }
      continue;
    }
    if (depth2 >= 7) continue;
    if (Array.isArray(o)) {
      if (o.length <= 4096) {
        for (const v of o) if (v && typeof v === "object") stack2.push([v, depth2 + 1]);
      }
      continue;
    }
    if (o instanceof Map || o instanceof Set) {
      if (o.size <= 4096) {
        for (const v of o.values()) if (v && typeof v === "object") stack2.push([v, depth2 + 1]);
      }
      continue;
    }
    for (const k of Object.keys(o)) {
      if (SKIP.has(k)) continue;
      const d = Object.getOwnPropertyDescriptor(o, k);
      if (!d || !("value" in d)) continue;
      const v = d.value;
      if (v && typeof v === "object") stack2.push([v, depth2 + 1]);
    }
  }
}
function installRebase(ctx, onRebase) {
  const { rapierWorld: w } = ctx;
  const state = ctx.wrap = { xBase: 0, rebases: 0, lastMs: 0, lastShifted: 0, limit: REBASE_AT };
  const original = w.forEachRigidBody;
  if (typeof original !== "function") {
    console.warn("[sim] rapier World.forEachRigidBody not found: no rebase");
    return state;
  }
  const hook = function(fn) {
    try {
      maybeRebase();
    } catch (e) {
      console.error("[sim] rebase failed", e);
    }
    return original.call(this, fn);
  };
  w.forEachRigidBody = hook;
  function maybeRebase() {
    const sim = ctx.sim, c = sim.ctrl;
    if (!c || c.SpawnPending || sim.teleportPending) return;
    const x = c.body.position.x;
    if (Math.abs(x) <= state.limit) return;
    rebase(-Math.sign(x) * P);
  }
  function rebase(dx) {
    const t0 = performance.now();
    const sim = ctx.sim, riderX = sim.ctrl.body.position.x;
    const seen = /* @__PURE__ */ new WeakSet(), out = { visited: 0, shifted: 0, capped: false };
    shiftPositions(sim, dx, riderX, seen, out);
    const rig = ctx.hud.rider;
    if (rig && rig.layers) shiftPositions(rig.layers, dx, riderX, seen, out);
    if (window.rider) {
      for (const k of ["procedural", "flipBoard", "darkFeet", "somersault"]) if (window.rider[k]) shiftPositions(window.rider[k], dx, riderX, seen, out);
    }
    shiftPositions(ctx.hud.riderPosition, dx, riderX, seen, out);
    const t = sim.rb.translation();
    sim.rb.setTranslation({ x: t.x + dx, y: t.y, z: t.z }, true);
    state.xBase -= dx;
    state.rebases++;
    state.lastShifted = out.shifted;
    state.lastMs = performance.now() - t0;
    if (out.capped) console.warn("[sim] rebase walk hit its node cap");
    onRebase && onRebase(dx, out);
  }
  state.rebase = rebase;
  state.uninstall = () => {
    if (w.forEachRigidBody === hook) w.forEachRigidBody = original;
  };
  return state;
}

// src/sim/skate/feel.js
init_space();
var clamp01 = (t) => t < 0 ? 0 : t > 1 ? 1 : t;
var smooth = (a, b, v) => {
  const t = clamp01((v - a) / (b - a));
  return t * t * (3 - 2 * t);
};
function installFeel(ctx, T2) {
  const c = ctx.ctrl, proto2 = Object.getPrototypeOf(c), Q = ctx.Q;
  const feel = { cap: T2.speedCapFlat, descending: 0, glide: 0, boostTop: 0, restoresBlocked: 0, lastLandings: c.LandingCount, gravityScale: 1 };
  const stepPush = proto2.stepPush;
  c.stepPush = function(v, dt) {
    if (!T2.pump) return stepPush.call(this, v, dt);
    this.sinceStroke += dt;
    this.sinceTouchdown += dt;
    v = this.landStepOnCarry(v, dt);
    this.pushStrokeTime = this.strokeLength;
    this.pushQueued = false;
    this.pushWasHeld = this.pushHeld;
    this.steppingOn = false;
    this.strokeStepOn = false;
    if (!this.pushHeld || this.braking || this.manualing || this.casperState === "slide" || this.crouchHeld || this.sinceTouchdown < 0.25) return v;
    if (this.surfaceNormal.y < 0.7) return v;
    const n = v.magnitude, top = T2.pumpTop;
    if (n >= top) return v;
    const a = T2.pumpAccel * (1 - (n / top) ** 4) + 0.42;
    return v.add(this.pushDirection.mul(Math.min(a * dt, top - n)));
  };
  const standOff = proto2.standOff;
  c.standOff = function(kick) {
    if (!T2.noStepOff) return standOff.call(this, kick);
  };
  const strapIn2 = () => {
    if (T2.noStepOff && (c.standingOff || c.standOffAtSpawn)) {
      c.standingOff = false;
      c.standOffAtSpawn = false;
      c.steppingOn = false;
      c.footStopTime = Infinity;
    }
  };
  strapIn2();
  const restoreSafe = proto2.restoreSafe;
  c.restoreSafe = function(why) {
    if (!T2.noRestore) return restoreSafe.call(this, why);
    feel.restoresBlocked++;
    this.underTime = 0;
    return false;
  };
  const capGetter = Object.getOwnPropertyDescriptor(proto2, "SpeedCap").get;
  Object.defineProperty(c, "SpeedCap", { configurable: true, get() {
    return Math.max(capGetter.call(this), feel.cap);
  } });
  const applyFriction = proto2.applyFriction;
  c.applyFriction = function(v, dt) {
    const n = v.magnitude;
    const out = applyFriction.call(this, v, dt);
    const d = feel.glide;
    const keep = T2.flatDrag + (T2.descentDrag - T2.flatDrag) * d;
    if (keep >= 1 || n <= 12 || this.braking) return out;
    const r = 0.5 * (1 + (0.65 - 1) * this.bodyCrouch) * (1 - Math.max(this.boostCarry, this.rampCarry));
    const back = (n - 12) * r * (1 - keep) * dt;
    const m = out.magnitude;
    return m > 1e-4 && m + back <= this.SpeedCap ? out.mul((m + back) / m) : out;
  };
  const steerTurn = proto2.steerTurn;
  c.steerTurn = function(speed, dt) {
    const a = steerTurn.call(this, speed, dt);
    return T2.carveGain > 1 ? a * (1 + (T2.carveGain - 1) * smooth(T2.carveGainFrom, T2.carveGainFull, speed)) : a;
  };
  const gravityGetter = Object.getOwnPropertyDescriptor(proto2, "AirGravity").get;
  Object.defineProperty(c, "AirGravity", {
    configurable: true,
    get() {
      const g = gravityGetter.call(this);
      if (this.movementState !== "Airborne" || !(T2.gravityFade > 0)) {
        feel.gravityScale = 1;
        return g;
      }
      const y = this.body.position.y - 0.85 - ctx.Y0;
      const k = 1 - T2.gravityFade * smooth(T2.gravityFadeFrom, T2.gravityFadeTo * R, y);
      feel.gravityScale = k;
      return new Q(g.x, g.y * k, g.z);
    }
  });
  feel.step = (dt) => {
    strapIn2();
    const riding = c.movementState === "Riding";
    const v = c.body.linearVelocity, n = v.magnitude;
    if (c.LandingCount !== feel.lastLandings) {
      feel.lastLandings = c.LandingCount;
      feel.cap = Math.max(feel.cap, Math.min(n, T2.landCarryMax));
    }
    feel.descending = riding && n > 1 ? smooth(T2.descentFrom, T2.descentFull, -v.y / n) : 0;
    feel.glide = riding ? Math.max(feel.descending, feel.glide - dt / Math.max(0.05, T2.glideHold)) : feel.glide;
    let target = T2.speedCapFlat + (T2.speedCapDescent - T2.speedCapFlat) * feel.descending;
    if (feel.boostTop > 0) target = Math.max(target, feel.boostTop);
    feel.boostTop = 0;
    if (riding) feel.cap = target > feel.cap ? Math.min(target, feel.cap + T2.capRise * dt) : Math.max(target, feel.cap - T2.capDecay * dt);
    if (!riding && c.movementState === "Airborne" && T2.terminalSink > T2.sinkDragFrom && -v.y > T2.sinkDragFrom) {
      const g = -c.AirGravity.y, k = (-v.y - T2.sinkDragFrom) / (T2.terminalSink - T2.sinkDragFrom);
      c.body.linearVelocity = v.withY(Math.min(v.y + g * k * k * dt, -T2.sinkDragFrom));
    }
  };
  feel.uninstall = () => {
    for (const k of ["stepPush", "standOff", "restoreSafe", "applyFriction", "steerTurn", "SpeedCap", "AirGravity"]) delete c[k];
  };
  return feel;
}

// src/sim/skate/solids.js
init_space();
var CELL = 8;
function installSolids(ctx, T2, world, emit3) {
  const Q = ctx.Q, NX2 = Math.round(P / CELL);
  const key2 = (ix, iz) => (ix % NX2 + NX2) % NX2 + 4096 * (iz + 2048);
  let grid = /* @__PURE__ */ new Map();
  const solids = { count: 0, hits: 0, cool: 0, last: null };
  solids.set = (list) => {
    grid = /* @__PURE__ */ new Map();
    solids.count = 0;
    for (const s of list || []) {
      if (!(s.radius > 0)) continue;
      const x = wrapX(s.x), it = { x, z: s.z, r: s.radius, top: world.height(x, s.z) + s.height * T2.solidHeight, kind: s.kind };
      const pad = it.r + T2.solidRider + 2;
      for (let ix = Math.floor((x - pad) / CELL); ix <= Math.floor((x + pad) / CELL); ix++)
        for (let iz = Math.floor((s.z - pad) / CELL); iz <= Math.floor((s.z + pad) / CELL); iz++) {
          const k = key2(ix, iz);
          let cell = grid.get(k);
          if (!cell) grid.set(k, cell = []);
          cell.push(it);
        }
      solids.count++;
    }
  };
  solids.step = (dt) => {
    solids.cool = Math.max(0, solids.cool - dt);
    if (!solids.count || !T2.solids) return;
    const c = ctx.sim.ctrl;
    if (c.SpawnPending || c.movementState === "Grinding") return;
    const foot = c.FootPosition, v = c.body.linearVelocity;
    const px2 = wrapX(foot.x), pz2 = -foot.z, y = foot.y - ctx.Y0;
    const cell = grid.get(key2(Math.floor(px2 / CELL), Math.floor(pz2 / CELL)));
    if (!cell) return;
    const vx = v.x, vz = -v.z, sx = vx * dt, sz = vz * dt, a = sx * sx + sz * sz;
    let best = 2, nx = 0, nz = 0, hit = null, inside = false;
    for (let i = 0; i < cell.length; i++) {
      const it = cell[i];
      if (y > it.top) continue;
      const dx = wrapX(px2 - it.x), dz = pz2 - it.z, R2 = it.r + T2.solidRider, cc = dx * dx + dz * dz - R2 * R2;
      if (cc <= 0) {
        const l = Math.hypot(dx, dz);
        if (l > 1e-4) {
          nx = dx / l;
          nz = dz / l;
        } else {
          const n = Math.hypot(vx, vz) || 1;
          nx = -vx / n;
          nz = -vz / n;
        }
        hit = it;
        inside = true;
        best = 0;
        break;
      }
      const b = dx * sx + dz * sz;
      if (b >= 0 || a < 1e-12) continue;
      const disc = b * b - a * cc;
      if (disc < 0) continue;
      const t = (-b - Math.sqrt(disc)) / a;
      if (t > 1 || t >= best) continue;
      best = t;
      hit = it;
      nx = (dx + t * sx) / R2;
      nz = (dz + t * sz) / R2;
    }
    if (!hit) return;
    const vn = vx * nx + vz * nz;
    let ox, oz;
    if (inside) {
      if (vn >= T2.solidPush) return;
      ox = vx + (T2.solidPush - vn) * nx;
      oz = vz + (T2.solidPush - vn) * nz;
    } else {
      const speed = Math.hypot(vx, vz) || 1, square = Math.min(1, -vn / speed);
      const tx = vx - vn * nx, tz = vz - vn * nz, keep = 1 - T2.solidScrub * square;
      const out = Math.max(-vn * T2.solidBounce, T2.solidPush * square);
      ox = tx * keep + nx * out;
      oz = tz * keep + nz * out;
    }
    c.body.linearVelocity = new Q(ox, v.y, -oz);
    solids.hits++;
    if (-vn > T2.solidBonkFrom && solids.cool === 0) {
      solids.cool = 0.3;
      solids.last = { kind: hit.kind, speed: +(-vn).toFixed(2), x: hit.x, z: hit.z };
      emit3({ type: "bonk", ...solids.last });
    }
  };
  return solids;
}

// src/sim/skate/jet.js
init_space();
var clamp3 = (v, a, b) => v < a ? a : v > b ? b : v;
var lerp2 = (a, b, t) => a + (b - a) * t;
function installJet(ctx, T2, world, emit3) {
  const Q = ctx.Q, Quat = ctx.Quat;
  const jet = {
    fuel: 1,
    thrust: 0,
    on: false,
    flying: false,
    auto: false,
    boosting: false,
    pitch: 0,
    bank: 0,
    free: false,
    shiftWas: false,
    flare: false,
    agl: 0,
    reserve: T2.flareReserve,
    // seconds of flare burn kept apart from the tank, refilled on the ground
    off: 0,
    // seconds since the last thrust in this flight
    hold: false,
    // scripted thrust (tests, gamepad layer): same as holding Shift
    burned: 0,
    flightTime: 0,
    flights: 0,
    aim: { pitch: 0, steer: 0, heading: null, strafe: false, active: false },
    // where the camera looks (set by the game page): W flies along it
    cross: false,
    crossHold: 0,
    crossLatch: false,
    groundTime: 0
  };
  const proto2 = Object.getPrototypeOf(ctx.ctrl), spinProto = proto2.spinKeyRate, lineUpProto = proto2.lineUpInAir;
  const bindSpin = (c) => {
    c.spinKeyRate = function() {
      return jet.flying ? clamp3((jet.free ? 0 : this.readSteering()) + (jet.aim.active ? jet.aim.steer : 0), -1.3, 1.3) * T2.jetYawRate : spinProto.call(this);
    };
    c.lineUpInAir = function(v, dt) {
      if (!jet.flying || this.landingPredicted && this.predictedLandingTime <= T2.jetHandback) return lineUpProto.call(this, v, dt);
      const h0 = Q.projectOnPlane(this.heading, Q.up), was = this.landingPredicted;
      this.landingPredicted = false;
      try {
        lineUpProto.call(this, v, dt);
      } finally {
        this.landingPredicted = was;
      }
      const h1 = Q.projectOnPlane(this.heading, Q.up);
      if (h0.sqrMagnitude > 1e-4 && h1.sqrMagnitude > 1e-4) {
        const a = Q.signedAngle(h1, h0, Q.up);
        if (Math.abs(a) > 1e-4) {
          const q = Quat.angleAxis(a, Q.up);
          this.heading = q.rotate(this.heading);
          this.boardUp = q.rotate(this.boardUp);
        }
      }
    };
  };
  bindSpin(ctx.ctrl);
  jet.rebind = (c) => bindSpin(c);
  const setOn = (on, auto) => {
    if (on === jet.on) {
      jet.auto = on && auto;
      return;
    }
    jet.on = on;
    jet.auto = on && auto;
    emit3({ type: "jet", phase: on ? "start" : "stop", auto: !!auto, ...on && auto && jet.flareAt ? { flare: jet.flareAt } : {} });
  };
  const burn = (share, dt) => {
    const d = share * dt / T2.jetBurnSeconds;
    jet.burned += Math.min(d, jet.fuel);
    const was = jet.fuel;
    jet.fuel = Math.max(0, jet.fuel - d);
    if (was > 0 && jet.fuel === 0) emit3({ type: "jet", phase: "empty" });
  };
  jet.step = (dt, control) => {
    const sim = ctx.sim, c = sim.ctrl;
    const drive = control && mayDrive(ctx) && !c.SpawnPending;
    const down = sim.input && sim.input.down;
    const shift = drive && (jet.hold || !!down && (down.has("ShiftLeft") || down.has("ShiftRight") || down.has("Space")));
    const fresh = shift && !jet.shiftWas;
    jet.shiftWas = shift;
    if (!shift) jet.crossLatch = false;
    const pad = c.sampledInput || {};
    let v = c.body.linearVelocity;
    const foot = c.FootPosition, y = foot.y - ctx.Y0;
    jet.agl = y - world.height(foot.x, -foot.z);
    let riding = c.movementState === "Riding";
    let thrust = 0, on = false, auto = false, wrote = false;
    jet.boosting = false;
    jet.bank = clamp3(c.steering || 0, -1, 1);
    jet.crossHold = Math.max(0, jet.crossHold - dt);
    if (c.movementState === "Grinding" || sim.awaitWorldStep || jet.cross) {
      jet.thrust = 0;
      setOn(false);
      return;
    }
    if (riding) {
      jet.flying = false;
      jet.flare = false;
      jet.pitch = 0;
      jet.reserve = T2.flareReserve;
      jet.groundTime += dt;
      jet.crossLatch = false;
      const relaunch = T2.jetGroundLift && shift && T2.jetRelaunch > 0 && jet.groundTime > T2.jetRelaunch;
      const jumpKey = shift && !!down && down.has("Space");
      if ((T2.jetGroundLift && fresh || relaunch || jumpKey) && jet.fuel > T2.jetLiftMinFuel) {
        const sn = c.surfaceNormal, vn = v.dot(sn);
        if (vn < T2.jetHop) v = v.add(sn.mul(T2.jetHop - vn));
        v = v.withY(Math.max(v.y, T2.jetHop));
        c.beginFlight(v, false);
        c.takeoffVelocity = v;
        c.jumpGraceAvailable = false;
        c.body.linearVelocity = v;
        jet.flying = true;
        jet.flights++;
        jet.flightTime = 0;
        jet.off = 0;
        riding = false;
      } else if (shift && jet.fuel > 0 && T2.jetGroundBoost > 0 && !pad.b && (!c.braking || c.standingOff)) {
        if (c.standingOff) c.standingOff = false;
        const n = v.magnitude;
        if (n < T2.jetBoostTop) {
          c.body.linearVelocity = v.add(c.pushDirection.mul(Math.min(T2.jetGroundBoost * dt, T2.jetBoostTop - n)));
        }
        ctx.feel.boostTop = T2.jetBoostTop;
        burn(T2.jetBoostBurn, dt);
        thrust = T2.jetBoostBurn;
        on = true;
        jet.boosting = true;
      } else if (!shift) {
        jet.fuel = Math.min(1, jet.fuel + lerp2(T2.fuelRefillIdle, T2.fuelRefillSpeed, clamp3(v.magnitude / T2.fuelRefillSpeedAt, 0, 1)) * dt);
      }
    }
    if (!riding) {
      const g = -c.AirGravity.y;
      jet.groundTime = 0;
      const ry = clamp3(pad.rightY || 0, -1, 1) * (T2.jetInvertPitch ? -1 : 1);
      jet.pitch = 0;
      let vy = v.y, hv = v.withY(0);
      if (T2.autoFlare && (jet.fuel > 0 || jet.reserve > 0)) {
        const tl = c.TimeToLanding;
        const n = tl >= 0 && c.PredictedLandingNormal ? c.PredictedLandingNormal : Q.up;
        const closing = -v.dot(n);
        const aNet = Math.max(8, T2.flareAccel - g * n.y);
        const stop2 = (closing * closing - T2.flareTarget * T2.flareTarget) / (2 * aNet);
        const dist = tl >= 0 ? Math.max(0, closing * tl * 0.9) : jet.agl * n.y;
        if (!jet.flare && closing > T2.flareSink && dist < Math.max(Math.min(T2.flareHeight, stop2 * 2 + 2), stop2 + 1.5) && (tl >= 0 || jet.agl < T2.flareHeight * 2)) {
          jet.flare = true;
          jet.flareAt = { closing: +closing.toFixed(2), n: [+n.x.toFixed(2), +n.y.toFixed(2), +n.z.toFixed(2)], tl: +tl.toFixed(2), dist: +dist.toFixed(2), agl: +jet.agl.toFixed(2), vy: +v.y.toFixed(2) };
        }
        if (jet.flare && (closing < 0 || shift && jet.fuel > 0 && closing <= T2.flareTarget + 0.5 || jet.agl > T2.flareHeight * 3)) jet.flare = false;
        if (jet.flare) {
          const ny = Math.max(0.35, n.y);
          const a = Math.min(clamp3((closing - T2.flareTarget) / (ny * dt) + g, 0, T2.flareAccel), Math.max(0, (T2.flareMaxRise - v.y) / dt + g));
          v = v.withY(v.y + a * dt);
          vy = v.y;
          hv = v.withY(0);
          const share = T2.flareBurn * Math.max(0.2, a / T2.flareAccel);
          if (jet.fuel > 0) burn(share, dt);
          else jet.reserve -= share * dt;
          thrust = Math.max(0.35, a / T2.flareAccel);
          on = true;
          auto = true;
          wrote = true;
        }
      } else jet.flare = false;
      const armed = jet.flying || (c.AirTime || 0) >= T2.jetAirArm || !!down && down.has("Space");
      if (shift && armed && jet.fuel > 0 && !jet.flare && jet.crossHold <= 0 && !jet.crossLatch) {
        if (!jet.flying) {
          jet.flying = true;
          jet.flights++;
          jet.flightTime = 0;
        }
        jet.off = 0;
        const upKey = !!down && (down.has("Space") || down.has("KeyE")), downKey = !!down && (down.has("KeyQ") || down.has("ControlLeft"));
        let f = Q.projectOnPlane(c.heading.mul(c.rollingDirection), Q.up);
        f = f.sqrMagnitude > 1e-6 ? f.normalized : Q.forward;
        const aim = jet.aim;
        jet.free = !!(aim.active && aim.strafe);
        const fwd = aim.active && aim.heading != null ? new Q(-Math.sin(aim.heading), 0, Math.cos(aim.heading)) : f;
        const right = new Q(fwd.z, 0, -fwd.x);
        const pitch = aim.active && Math.abs(aim.pitch) > 0.05 ? aim.pitch : 0;
        const strafe = jet.free ? clamp3(pad.leftX || 0, -1, 1) : 0;
        const hs0 = hv.magnitude;
        let want = new Q(), vyT = 0;
        if (ry > 0) {
          const sp = Math.max(T2.jetFlySpeed, Math.min(hs0, T2.jetMaxSpeed)) * ry;
          want = fwd.mul(sp * Math.cos(pitch));
          vyT = sp * Math.sin(pitch);
        } else if (ry < 0) want = fwd.mul(T2.jetBackSpeed * ry);
        if (strafe !== 0) want = want.add(right.mul(T2.jetStrafeSpeed * strafe));
        if (upKey) vyT = Math.max(vyT, T2.jetClimb);
        else if (downKey) vyT = Math.min(vyT, -T2.jetDescend);
        if (!downKey) {
          let need = (T2.jetHoverAgl - jet.agl) * T2.jetHoverGain;
          for (let k = 1; k <= 2; k++) {
            const tau = T2.jetHoverLook * k;
            need = Math.max(need, (world.height(foot.x + hv.x * tau, -(foot.z + hv.z * tau)) + T2.jetHoverAgl - y) / tau * 1.25);
          }
          vyT = Math.max(vyT, Math.min(T2.jetHoverClimb, need));
        }
        if (T2.jetCeiling) vyT = Math.min(vyT, Math.max(-4, (CEILING - T2.jetCeilingMargin - y) * T2.jetCeilingGain));
        const climbness = clamp3(vyT / T2.jetClimb, 0, 1);
        jet.pitch = ry > 0 ? lerp2(-ry, 1, climbness) : climbness;
        const ay = clamp3(g + (vyT - vy) * T2.jetVertGain, 0, T2.jetAccel);
        let ah = 0;
        if (ry !== 0 || strafe !== 0) {
          let dv = want.sub(hv).mul(1 - Math.exp(-T2.jetMoveGain * dt));
          const room = Math.sqrt(Math.max(0, T2.jetAccel * T2.jetAccel - ay * ay)), cap = Math.min(T2.jetMoveAccel, room) * dt, n = dv.magnitude;
          if (n > cap) dv = dv.mul(cap / n);
          hv = hv.add(dv);
          ah = Math.min(n, cap) / dt;
        } else hv = hv.mul(Math.exp(-T2.jetHoverDrag * dt));
        vy += ay * dt;
        v = new Q(hv.x, vy, hv.z);
        thrust = Math.min(1, Math.hypot(ay, ah) / T2.jetAccel);
        burn(Math.max(T2.jetIdleBurn, thrust), dt);
        on = true;
        wrote = true;
      } else jet.free = false;
      jet.off = on ? 0 : jet.off + dt;
      if (jet.flying && !on && jet.off > T2.jetFlightLinger) {
        jet.flying = false;
        c.windAir = false;
      }
      if (jet.flying) {
        jet.flightTime += dt;
        c.vertAir = false;
        c.airCurve = 0;
        c.airPull = new Q();
        c.landingPick = null;
        c.launchGravity = 0;
        c.stuckClock = 0;
        c.windAir = true;
        c.takeoffSpeed = v.magnitude;
        let h2 = v.withY(0);
        const hs = h2.magnitude;
        if (hs > T2.jetMaxSpeed) h2 = h2.mul(Math.max(T2.jetMaxSpeed, hs - T2.jetOverSpeedDecel * dt) / hs);
        else if (!on) h2 = h2.mul(Math.exp(-T2.jetCoastDrag * dt));
        v = new Q(h2.x, v.y, h2.z);
        wrote = true;
      }
      if (T2.axisCross) {
        if (y > R - T2.axisCrossAt && v.y > 0 && jet.crossHold <= 0) {
          jet.cross = true;
          jet.crossHold = T2.axisCrossHold;
          jet.crossLatch = true;
        }
      } else if (y > R - 5 && v.y > 0) {
        v = v.withY(v.y * Math.exp(-8 * dt));
        wrote = true;
      }
      const z3 = -foot.z, az = Math.abs(z3) - T2.endPushFrom;
      if (az > 0) {
        const s = Math.sign(z3);
        let out = -v.z * s;
        out -= az * T2.endPush * dt;
        if (out > 0) out *= Math.exp(-2.5 * dt);
        v = new Q(v.x, v.y, -out * s);
        wrote = true;
      }
      if (wrote) c.body.linearVelocity = v;
    }
    jet.thrust += (thrust - jet.thrust) * (1 - Math.exp(-dt / 0.06));
    if (jet.thrust < 0.01 && !on) jet.thrust = 0;
    setOn(on, auto);
  };
  return jet;
}

// src/sim/skate/spawn.js
init_space();
function spawnOf(world) {
  const sp = world.features && world.features.spawn;
  if (sp) {
    const pos = sp.position || sp.pos || sp;
    const x = pos.x ?? pos[0] ?? 0, z = pos.z ?? (pos.length === 3 ? pos[2] : pos[1]) ?? 0;
    const dir = sp.dir || sp.forward || sp.direction;
    let heading = sp.heading ?? sp.yaw ?? null;
    if (heading == null && dir) {
      const dx = dir.x ?? dir[0], dz = dir.z ?? (dir.length === 3 ? dir[2] : dir[1]);
      heading = Math.atan2(-dx, -dz);
    }
    if (heading == null) heading = downhillHeading(world, x, z);
    return { x: wrapX(x), z, heading, dropHeight: sp.dropHeight ?? null, y: typeof sp.y === "number" && typeof sp.ground === "number" ? sp.y : null };
  }
  let best = -Infinity, bx = 0, bz = 0;
  for (let x = -160; x <= 160; x += 4) for (let z = -260; z <= 260; z += 4) {
    const h = world.height(x, z);
    if (h > best) {
      best = h;
      bx = x;
      bz = z;
    }
  }
  return { x: bx, z: bz, heading: downhillHeading(world, bx, bz) };
}
function downhillHeading(world, x, z) {
  let best = Infinity, ang = 0;
  for (let i = 0; i < 32; i++) {
    const a = i / 32 * Math.PI * 2, h = world.height(x - Math.sin(a) * 30, z - Math.cos(a) * 30);
    if (h < best) {
      best = h;
      ang = a;
    }
  }
  return ang;
}

// src/sim/skate/zones.js
init_space();
function takeoffZones(world) {
  const f = world && world.features || {}, out = [];
  const add3 = (o) => {
    if (!o || !Number.isFinite(o.x) || !Number.isFinite(o.z)) return;
    const up = o.updraft && o.updraft.add > 0 ? o.updraft : null, lip = !!(o.launch || o.lipAngleDeg);
    if (!up && !lip) return;
    const h = o.heading || 0, fx = -Math.sin(h), fz = -Math.cos(h);
    let ramp3 = 5;
    if (o.rampFrom) ramp3 = Math.hypot(deltaX(o.x, o.rampFrom.x), o.z - o.rampFrom.z);
    out.push({
      name: o.name || "lip",
      x: o.x,
      z: o.z,
      fx,
      fz,
      half: (o.width || 12) / 2 + (lip ? 0 : 1),
      approach: Math.max(3, Math.min(12, ramp3)),
      after: up && up.length || 2,
      lip,
      maxElev: ((o.lipAngleDeg || 45) + 1) * Math.PI / 180,
      add: up ? up.add : 0,
      vyNeeded: up ? up.vyNeeded || 0 : 0
    });
  };
  for (const k of f.kickers || []) add3(k);
  add3(f.windLip);
  for (const u of f.updrafts || []) add3(u);
  return out;
}
function zoneAt(zones, x, z, vx, vz, hit = { zone: null, along: 0 }) {
  hit.zone = null;
  for (const zn of zones) {
    const dx = deltaX(x, zn.x), dz = z - zn.z;
    const along2 = dx * zn.fx + dz * zn.fz;
    if (along2 < -zn.approach || along2 > zn.after) continue;
    if (Math.abs(dx * zn.fz - dz * zn.fx) > zn.half) continue;
    if (vx * zn.fx + vz * zn.fz < 4) continue;
    hit.zone = zn;
    hit.along = along2;
    return hit;
  }
  return hit;
}

// src/sim/skate/tuning.js
var ORIGINAL = Object.freeze({
  groundGravity: 13.734,
  // m/s^2, slope gravity while riding
  airGravity: 21.582,
  // m/s^2, constant at any height
  speedCap: 22,
  // m/s on the ground, over-cap decel 20 m/s^2
  highSpeedDrag: 0.5,
  // 1/s on the part of the speed above 12 m/s (x0.65 crouched)
  rollingFriction: 0.42,
  // m/s^2
  push: "foot strokes: +3.3 m/s per stroke (2.3 from rest), every 0.6 s rising to 4 s near 12 m/s, none above 12 (15 tapped)",
  standOff: "steps off the board after 0.5 s at rest",
  airYawRate: 420,
  // deg/s board spin from steering in the air
  airDrag: 0,
  restoreSafe: "teleports to the last safe ground point when stuck 0.75 s or under a ceiling 0.3 s",
  lipRule: "un-popped take-off: follows the round of the lip while contact acceleration >= -1 m/s^2, then absorbs 85 % of the upward speed on slopes under 20 deg (none above 45); its own kickers are exempt, ours are not recognised",
  killPlane: -2.5
  // world y of the water rewind (our level sits 400 m above it)
});
var TUNING = {
  // ---- ground feel. DEFAULTS ARE THE BUILD'S OWN: the ground rides exactly as the skate game does
  // (lead's decision). The switches stay for experiments; measured results in docs/sim-notes.md.
  pump: false,
  // true: replace the foot-push strokes with a smooth pump (no push state at all)
  pumpAccel: 5.5,
  // m/s^2, held until close to pumpTop (measured against the push: see docs/sim-notes.md)
  pumpTop: 12,
  // m/s the pump can reach on the flat: the original push top speed
  noStepOff: false,
  // true: never enter their "standing off the board" state (he then slides when stopped on a slope)
  noRestore: true,
  // never teleport to a "safe point"; stuck riders get the build's own nudge
  speedCapFlat: 27,
  // m/s (original: 22)
  speedCapDescent: 42,
  // (was 22: stock) m/s cap while the line of travel points downhill (30 = "slopes give speed")
  descentDrag: 0.1,
  // (was 1: stock) share of the original high-speed drag kept while descending (0.25 with the cap above: 29 m/s off a 100 m 20 deg face)
  glideHold: 7,
  // (was 4) s the descent bonus takes to fade once the ground levels out (run-outs carry speed)
  descentFrom: 0.035,
  descentFull: 0.19,
  // sin(slope along travel) where "descending" starts / is full (3.4 / 15 deg)
  capRise: 30,
  capDecay: 1.2,
  // m/s per s the cap follows its target up / down (run-outs keep speed)
  landCarryMax: 42,
  // (was 22) m/s a landing may carry onto the ground before the cap decays it (36 = landings keep their speed)
  flatDrag: 0.45,
  // share of the original high-speed drag kept on the flat (1 = stock): momentum carries
  carveGain: 1.75,
  // x their turn rate at speed (1 = stock: 1.3 g of carve; 1.75 = 2.3 g, a board on edge)
  carveGainFrom: 5,
  carveGainFull: 13,
  // m/s over which the gain comes in (slow turns stay as they were)
  // ---- gravity in a spinning drum (airborne only)
  gravityFade: 0.85,
  gravityFadeFrom: 30,
  gravityFadeTo: 0.8,
  // g_eff = g (1 - fade smoothstep(from, to R, y))
  terminalSink: 34,
  sinkDragFrom: 20,
  // m/s: air drag on long falls only, rising from sinkDragFrom to balance gravity at terminalSink
  // (ordinary jumps never sink at 20 m/s, so they fall exactly as in the build)
  // ---- jetpack
  jetBurnSeconds: 8,
  // a full tank at full thrust
  jetAccel: 46,
  // m/s^2 the nozzles can deliver (thrust 1.0)
  jetIdleBurn: 0.3,
  // burn floor while Shift is held, as a share of full burn (0.14 let one tank float a whole lap under the axis)
  jetHop: 5,
  // m/s straight up on a fresh press on the ground
  jetLiftMinFuel: 0.04,
  // no lift-off below this
  jetRise: 10,
  jetClimb: 19,
  // m/s vertical speed wanted: Shift alone / with "climb" held
  jetDashRise: 0.5,
  // m/s vertical speed wanted while dashing (level flight)
  jetCruise: 20,
  // m/s forward speed Shift alone pulls toward (never brakes a faster launch)
  jetMaxSpeed: 44,
  // m/s horizontal with "dash" held; also the soft horizontal limit in flight
  jetVertGain: 5,
  jetFwdGain: 2.2,
  jetFwdAccel: 17,
  // how hard it chases those targets
  jetTurnAlign: 2.4,
  // 1/s: velocity swings toward the heading while thrusting (flies like a craft)
  jetYawRate: 150,
  // deg/s from steering in flight (original air spin: 420)
  jetHandback: 0.9,
  // s before a predicted touchdown where the build's own landing line-up takes the board back
  jetCoastDrag: 0.04,
  // 1/s on horizontal speed in flight with thrust off
  jetOverSpeedDecel: 10,
  // m/s^2 back to jetMaxSpeed when above it in flight
  jetCeilingMargin: 5,
  jetCeilingGain: 0.9,
  // the ceiling (CEILING in core/space.js) only fades the jet's upward thrust out:
  // it never moves the rider and never touches a fall (the opening drop starts above it)
  jetCeiling: false,
  // true: the old soft ceiling under the axis. false: fly anywhere, through the axis too
  jetFwdRise: 3,
  // m/s climb while flying forward with W (level-ish, never sinking into a hill)
  // hover flight (Matt, 2026-11-29): Shift floats, WASD move, the pack eases toward what the keys ask
  jetHoverAgl: 2.6,
  // m the hover keeps clear of the ground (a press on the ground lifts him this high)
  jetHoverGain: 3.2,
  // 1/s: how hard it climbs back to that clearance
  jetHoverLook: 0.45,
  // s: it also clears the ground this far, and twice this far, ahead along its travel
  jetHoverClimb: 26,
  // m/s: the most the hover climbs to stay clear of rising ground
  jetHoverDrag: 0.25,
  // 1/s on horizontal speed with no move key held: he coasts and slowly settles (S brakes); 0.5 threw away a boost's speed the moment he took air
  jetFlySpeed: 34,
  // m/s with W (a faster launch keeps its speed, up to jetMaxSpeed)
  jetBackSpeed: 14,
  jetStrafeSpeed: 18,
  // m/s with S, and with A/D when the mouse has the view
  jetDescend: 12,
  // m/s down with Q or Ctrl
  jetMoveGain: 3.4,
  jetMoveAccel: 30,
  // 1/s and m/s^2: how the pack eases toward the wanted velocity
  jetRelaunch: 0.45,
  // s on the ground with Shift still held before the pack lifts him off again (0 = never)
  axisCross: true,
  // rising through the axis carries him to the far side of the drum (x + half a lap, mirrored)
  axisCrossAt: 0.8,
  // m under the axis where the crossing happens
  axisCrossHold: 0.8,
  // s without commanded thrust after a crossing (no ping-pong)
  jetInvertPitch: false,
  // false: Up/W = dash, Down/S = climb
  jetGroundLift: false,
  // true: a fresh Shift press on the ground lifts off (the old way). false: Shift on the ground only boosts
  jetAirArm: 0.3,
  // s of air before Shift turns a jump into flight (Space does it at once): a boosted skip off a ripple stays a skip
  jetGroundBoost: 15,
  // m/s^2 along the board with Shift held on the ground
  jetBoostTop: 46,
  // m/s the ground boost can reach ("super speed": 166 km/h; plain riding tops out near 27 on the flat)
  jetBoostBurn: 0.55,
  // share of full burn while boosting
  fuelRefillIdle: 0.22,
  fuelRefillSpeed: 0.6,
  fuelRefillSpeedAt: 18,
  // tank per second on the ground: at rest .. at speed
  autoFlare: false,
  // off (Matt, 2026-11-29): the jet burns only while Shift is held. true brings the landing flare back
  flareSink: 14,
  // m/s into the ground that triggers it
  flareTarget: 7,
  // m/s it brakes to
  flareMaxRise: 3,
  // m/s: the flare never lifts him faster than this (flying into a wall is still a wall)
  flareHeight: 8,
  // m: never starts higher than this unless the stopping distance needs it
  flareAccel: 80,
  // m/s^2 burst
  flareBurn: 1,
  // share of full burn
  flareReserve: 0.7,
  // s of flare burn held apart from the tank (refilled on touchdown): an empty tank still lands
  jetFlightLinger: 0.9,
  // s after the thrust stops until a flight is an ordinary jump again (spins, tricks)
  // ---- take-off zones (the world's kickers and the Wind-Lip; src/sim/skate/zones.js)
  lipLaunch: true,
  // an un-popped roll off a kicker lip keeps the ramp's angle (false: the build's own
  // lip rule, which leaves a snow kicker with 0.06 s of air: docs/sim-notes.md)
  lipRampLength: 3,
  // m before the lip line over which the ramp's angle is read
  lipEarly: 1,
  // m before the lip line from which a take-off of theirs counts as off the lip
  lipMinAngle: 2,
  // deg: flatter than this is not a ramp
  updrafts: true,
  // feature.updraft adds upward speed at the take-off (the Wind-Lip)
  updraftOvershoot: 1.15,
  // a popped take-off may leave with up to this x the zone's vyNeeded
  // ---- drum ends and safety
  zLimit: 315.8,
  // hard limit on |z| (with one step of travel the rider stays inside 316)
  endPushFrom: 292,
  endPush: 6,
  // airborne: spring (1/s^2) back toward the middle beyond this |z|
  pictureFix: null,
  // move rider + camera by (world.height - collision triangle) near the ground;
  // null = automatic: on for a collision grid coarser than 1 m (see docs/sim-notes.md)
  // ---- solid trunks (solids.js). OFF (Matt, 2026-11-29: "its fine, trees dont need to be solid"); /play?solid turns it on
  solids: false,
  solidKinds: ["blossom", "pine", "palm"],
  // which props.colliders kinds are solid (rocks, arches and beacons are not, yet)
  solidRider: 0.3,
  // m added to a trunk's radius: the rider's own half-width
  solidHeight: 0.55,
  // share of a tree's height that is trunk: above it he passes through the crown
  solidBounce: 0.22,
  // share of the into-the-trunk speed that comes back out
  solidPush: 2.2,
  // m/s away from the trunk after a square hit (and when found inside one)
  solidScrub: 0.65,
  // share of the along-the-bark speed a square hit takes (a graze takes almost none)
  solidBonkFrom: 2.5,
  // m/s into the trunk from which a 'bonk' event is sent
  // ---- events
  cleanImpact: 14,
  cleanAngle: 22,
  // land is "clean" under this impact (m/s) and board-to-travel angle (deg)
  idleSpeed: 0.35,
  // m/s under which a grounded rider with no input reports 'idle'
  // ---- audio (levels of the build's own buses while we draw; see docs/sim-notes.md)
  boardBus: 0.25,
  musicBus: 1,
  ambienceBus: 0,
  worldBus: 0,
  surface: "sand"
  // their SFX surface for every ground contact: muffled roll, soft landings
};

// src/sim/anim/math.js
var DEG = Math.PI / 180;
var clamp4 = (x, a, b) => x < a ? a : x > b ? b : x;
var smoothstep3 = (x, a, b) => {
  if (x <= a) return 0;
  if (x >= b) return 1;
  const t = (x - a) / (b - a);
  return t * t * (3 - 2 * t);
};
var damp2 = (cur, target, rate, dt) => cur + (target - cur) * (1 - Math.exp(-rate * dt));
var vadd = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
var vsub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
var vscale = (a, s) => [a[0] * s, a[1] * s, a[2] * s];
var vmad = (a, b, s) => [a[0] + b[0] * s, a[1] + b[1] * s, a[2] + b[2] * s];
var vdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
var vcross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
var vlen = (a) => Math.hypot(a[0], a[1], a[2]);
var vlen2 = (a) => a[0] * a[0] + a[1] * a[1] + a[2] * a[2];
var vdist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
var vnorm = (a) => {
  const l = vlen(a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
var vlerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
var vangle = (a, b) => {
  const d = Math.sqrt(vlen2(a) * vlen2(b));
  return d === 0 ? Math.PI / 2 : Math.acos(clamp4(vdot(a, b) / d, -1, 1));
};
var QID = [0, 0, 0, 1];
var qmul = (a, b) => [
  a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1],
  a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
  a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3],
  a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]
];
var qinv = (q) => [-q[0], -q[1], -q[2], q[3]];
var qnorm = (q) => {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1;
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l];
};
var qrot = (q, v) => {
  const x = v[0], y = v[1], z = v[2], qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  return [x + qw * tx + qy * tz - qz * ty, y + qw * ty + qz * tx - qx * tz, z + qw * tz + qx * ty - qy * tx];
};
var qaxis = (axis, rad) => {
  const s = Math.sin(rad / 2);
  return [axis[0] * s, axis[1] * s, axis[2] * s, Math.cos(rad / 2)];
};
var qaxisn = (axis, rad) => qaxis(vnorm(axis), rad);
var qdot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
var qslerp = (a, b, t) => {
  if (t <= 0) return a.slice();
  if (t >= 1) return b.slice();
  let d = qdot(a, b), s = 1;
  if (d < 0) {
    d = -d;
    s = -1;
  }
  if (d > 0.9995) return qnorm([a[0] + (s * b[0] - a[0]) * t, a[1] + (s * b[1] - a[1]) * t, a[2] + (s * b[2] - a[2]) * t, a[3] + (s * b[3] - a[3]) * t]);
  const th = Math.acos(d), sn = Math.sin(th), wa = Math.sin((1 - t) * th) / sn, wb = s * Math.sin(t * th) / sn;
  return [a[0] * wa + b[0] * wb, a[1] * wa + b[1] * wb, a[2] * wa + b[2] * wb, a[3] * wa + b[3] * wb];
};
var qangle = (a, b) => 2 * Math.acos(clamp4(Math.abs(qdot(a, b)), -1, 1));
var qfromTo = (a, b) => {
  const d = vdot(a, b);
  if (d < -0.999999) {
    let ax = vcross([1, 0, 0], a);
    if (vlen2(ax) < 1e-6) ax = vcross([0, 1, 0], a);
    return qaxisn(ax, Math.PI);
  }
  const c = vcross(a, b);
  return qnorm([c[0], c[1], c[2], 1 + d]);
};
var qbasis = (x, y, z) => {
  const m00 = x[0], m10 = x[1], m20 = x[2], m01 = y[0], m11 = y[1], m21 = y[2], m02 = z[0], m12 = z[1], m22 = z[2];
  const tr = m00 + m11 + m22;
  let q;
  if (tr > 0) {
    const s = 0.5 / Math.sqrt(tr + 1);
    q = [(m21 - m12) * s, (m02 - m20) * s, (m10 - m01) * s, 0.25 / s];
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    q = [0.25 * s, (m01 + m10) / s, (m02 + m20) / s, (m21 - m12) / s];
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    q = [(m01 + m10) / s, 0.25 * s, (m12 + m21) / s, (m02 - m20) / s];
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    q = [(m02 + m20) / s, (m12 + m21) / s, 0.25 * s, (m10 - m01) / s];
  }
  return qnorm(q);
};
var xmul = (a, b) => ({ p: vadd(a.p, qrot(a.q, b.p)), q: qmul(a.q, b.q) });
var xinv = (a) => {
  const qi = qinv(a.q);
  return { p: vscale(qrot(qi, a.p), -1), q: qi };
};

// src/sim/anim/rig.js
var sanitize = (n) => n.replace(/\s/g, "_").replace(/[\[\]\.:\/]/g, "");
var LEGS = ["L", "R"].map((s) => ({ side: s, leg: true, upper: `Leg_Upper${s}`, lower: `Leg_Lower${s}`, end: `Leg_IK${s}`, pole: `Leg_Target${s}` }));
var ARMS = ["L", "R"].map((s) => ({ side: s, leg: false, upper: `Arm_Upper${s}`, lower: `Arm_Lower${s}`, end: `Hand_IK${s}`, pole: `Arm_IK${s}` }));
var Rig = class {
  /**
   * @param names   sanitised joint names; index 0..n-1
   * @param parents parent index per joint, -1 for the top joint (Root)
   * @param rest    [{ p:[3], q:[4] }] local rest transform per joint
   */
  constructor(names, parents, rest) {
    this.names = names;
    this.parents = parents;
    this.n = names.length;
    this.idx = Object.fromEntries(names.map((n, i) => [n, i]));
    this.rest = rest.map((r) => ({ p: r.p.slice(), q: qnorm(r.q) }));
    this.root = this.idx.Root;
    this.order = [];
    const done = /* @__PURE__ */ new Set();
    const visit = (i) => {
      if (done.has(i)) return;
      if (parents[i] >= 0) visit(parents[i]);
      done.add(i);
      this.order.push(i);
    };
    for (let i = 0; i < this.n; i++) visit(i);
    const w = this.fk(this.restPose());
    this.limbs = [...LEGS, ...ARMS].filter((l) => this.idx[l.upper] !== void 0).map((l) => {
      const u = this.idx[l.upper], lo = this.idx[l.lower], e = this.idx[l.end], pole = this.idx[l.pole];
      const endLocal = qrot(qinv(w.q[lo]), vsub(w.p[e], w.p[lo]));
      const BS = vsub(w.p[e], w.p[u]), VS = vsub(w.p[lo], w.p[u]);
      const c = vcross(BS, VS);
      const hinge = vlen2(c) > 1e-4 * vlen2(BS) * vlen2(VS) ? qrot(qinv(w.q[u]), vnorm(c)) : null;
      const hingeLo = hinge ? qrot(qinv(this.rest[lo].q), hinge) : null;
      return { ...l, u, lo, e, pole: pole ?? -1, endLocal, hingeBind: hinge, hingeLo, upperLen: vdist(w.p[u], w.p[lo]), lowerLen: vlen(endLocal) };
    });
    this.legs = this.limbs.filter((l) => l.leg);
    this.arms = this.limbs.filter((l) => !l.leg);
  }
  restPose() {
    return { p: this.rest.map((r) => r.p.slice()), q: this.rest.map((r) => r.q.slice()) };
  }
  clonePose(a) {
    return { p: a.p.map((v) => v.slice()), q: a.q.map((v) => v.slice()) };
  }
  copyPose(dst, src) {
    for (let i = 0; i < this.n; i++) {
      dst.p[i] = src.p[i].slice();
      dst.q[i] = src.q[i].slice();
    }
    return dst;
  }
  /** Per-joint local blend a -> b. */
  blendPose(a, b, t, out = this.restPose()) {
    for (let i = 0; i < this.n; i++) {
      out.p[i] = vlerp(a.p[i], b.p[i], t);
      out.q[i] = qslerp(a.q[i], b.q[i], t);
    }
    return out;
  }
  /**
   * Root-space transforms: Root is the identity whatever its local transform is (the game solves
   * everything in Root space too). Joints above Root, if any, are identity as well.
   */
  fk(pose, out) {
    out ??= { p: new Array(this.n), q: new Array(this.n) };
    for (const i of this.order) {
      const par = this.parents[i];
      if (i === this.root || par < 0) {
        out.p[i] = [0, 0, 0];
        out.q[i] = [0, 0, 0, 1];
        continue;
      }
      out.q[i] = qmul(out.q[par], pose.q[i]);
      out.p[i] = vadd(out.p[par], qrot(out.q[par], pose.p[i]));
    }
    return out;
  }
  /** Root-space transform of one joint (walks up the chain; use fk() for many). */
  world(pose, i) {
    let p = [0, 0, 0], q = [0, 0, 0, 1];
    const chain = [];
    for (let j = i; j !== this.root && j >= 0; j = this.parents[j]) chain.push(j);
    for (let k = chain.length - 1; k >= 0; k--) {
      const j = chain[k];
      p = vadd(p, qrot(q, pose.p[j]));
      q = qmul(q, pose.q[j]);
    }
    return { p, q };
  }
  /** Set a joint's local transform from a wanted Root-space transform. */
  setWorld(pose, i, want) {
    const par = this.parents[i];
    if (par === this.root || par < 0) {
      pose.p[i] = want.p.slice();
      pose.q[i] = qnorm(want.q);
      return;
    }
    const pw = this.world(pose, par), qi = qinv(pw.q);
    pose.p[i] = qrot(qi, vsub(want.p, pw.p));
    pose.q[i] = qnorm(qmul(qi, want.q));
  }
  setWorldPos(pose, i, wp) {
    const par = this.parents[i];
    if (par === this.root || par < 0) {
      pose.p[i] = wp.slice();
      return;
    }
    const pw = this.world(pose, par);
    pose.p[i] = qrot(qinv(pw.q), vsub(wp, pw.p));
  }
  newIkState() {
    return this.limbs.map((l) => ({ hinge: l.hingeBind ? l.hingeBind.slice() : null }));
  }
  /**
   * The game's limb pass ("feet"): each limb's upper and lower joint are turned so the chain's end
   * meets its IK joint; a target out of reach pulls the IK joint back to where the limb ends.
   * `state` carries the remembered knee/elbow hinge between frames (newIkState()).
   * Returns the largest shortfall (m) over the limbs solved.
   */
  solveLimbs(pose, state, { legs = true, arms = true, soft = 0.05 } = {}) {
    let worst = 0;
    for (let k = 0; k < this.limbs.length; k++) {
      const l = this.limbs[k];
      if (l.leg ? !legs : !arms) continue;
      const target = this.world(pose, l.e).p;
      const short = this.solveLimb(pose, l, target, state ? state[k] : null, soft);
      if (short > 0) {
        const lw = this.world(pose, l.lo);
        this.setWorldPos(pose, l.e, vadd(lw.p, qrot(lw.q, l.endLocal)));
        worst = Math.max(worst, short);
      }
    }
    return worst;
  }
  /** Port of the game's two-bone solver. Returns target distance minus the distance reached. */
  solveLimb(pose, l, target, st, soft = 0.05, minReach = 1e-3) {
    const up = this.world(pose, l.u);
    const LS = up.p, eC = up.q;
    const tC = qmul(eC, pose.q[l.lo]);
    const RS = vadd(LS, qrot(eC, pose.p[l.lo]));
    const zS = vadd(RS, qrot(tC, l.endLocal));
    const lu = vdist(LS, RS), ll = vdist(RS, zS), d = lu + ll;
    const f = vdist(target, LS);
    let p = f;
    if (soft > 0) {
      const e = d * (1 - soft);
      if (f > e) {
        const t = d - e;
        p = e + t * (1 - Math.exp(-(f - e) / t));
      }
    }
    p = clamp4(p, minReach, d - minReach);
    const BS = vsub(zS, LS), VS = vsub(RS, LS), HS = vsub(LS, RS), US = vsub(zS, RS), WS = vsub(target, LS);
    const m = vangle(BS, VS), h = vangle(HS, US), g = vangle(BS, WS);
    const a1 = Math.acos(clamp4((ll * ll - lu * lu - p * p) / (-2 * lu * p), -1, 1));
    const a2 = Math.acos(clamp4((p * p - lu * lu - ll * ll) / (-2 * lu * ll), -1, 1));
    let qS = vcross(BS, VS);
    const y = Math.sqrt(vlen2(qS) / Math.max(1e-20, vlen2(BS) * vlen2(VS)));
    const b = 1 - smoothstep3(y, 0.05, 0.3);
    const eCi = qinv(eC);
    if (b === 0 && st && st.hinge) st.hinge = qrot(eCi, vnorm(qS));
    else if (b > 0) {
      let ok = false, YS = [0, 0, 0];
      if (st && st.hinge) {
        YS = qrot(eC, st.hinge);
        const rC = vnorm(BS);
        YS = vmad(YS, rC, -vdot(YS, rC));
        ok = vlen2(YS) > 1e-10;
      }
      if (!ok && l.pole >= 0) {
        const rC = vsub(this.world(pose, l.pole).p, LS);
        YS = vcross(BS, rC);
        ok = vlen2(YS) > 1e-10;
      }
      if (ok) {
        YS = vnorm(YS);
        if (y > 1e-6) {
          const n = vnorm(qS);
          qS = vlerp(n, YS, b);
        } else qS = YS;
        if (vlen2(qS) < 1e-4) qS = YS;
      }
    }
    let qu = pose.q[l.u];
    const JS = vcross(BS, WS);
    if (vlen2(JS) > 1e-10) qu = qmul(qu, qaxis(qrot(eCi, vnorm(JS)), g));
    if (vlen2(qS) > 1e-10) {
      const n = vnorm(qS);
      qu = qmul(qu, qaxis(qrot(eCi, n), a1 - m));
      pose.q[l.lo] = qnorm(qmul(pose.q[l.lo], qaxis(qrot(qinv(tC), n), a2 - h)));
    }
    pose.q[l.u] = qnorm(qu);
    return f - p;
  }
  /**
   * A clean solve that ignores the current limb pose: the knee/elbow goes to the side `poleDir`
   * (a Root-space direction) points to. Used to bake believable Leg_Upper/Leg_Lower keys and by
   * the flight poses. Returns the shortfall like solveLimb.
   */
  solveLimbPole(pose, l, target, poleDir, soft = 0.05) {
    const up = this.world(pose, l.u);
    const LS = up.p;
    const d = l.upperLen + l.lowerLen;
    const WS = vsub(target, LS);
    const f = vlen(WS);
    let p = f;
    const e = d * (1 - soft);
    if (soft > 0 && f > e) {
      const t = d - e;
      p = e + t * (1 - Math.exp(-(f - e) / t));
    }
    p = clamp4(p, 1e-3, d - 1e-3);
    const dir = f > 1e-9 ? vscale(WS, 1 / f) : [0, -1, 0];
    let side = vmad(poleDir, dir, -vdot(poleDir, dir));
    if (vlen2(side) < 1e-10) side = vcross(dir, [0.3, 0.5, 0.8]);
    side = vnorm(side);
    const cosA = clamp4((l.upperLen * l.upperLen + p * p - l.lowerLen * l.lowerLen) / (2 * l.upperLen * p), -1, 1);
    const sinA = Math.sqrt(1 - cosA * cosA);
    const knee = vadd(LS, vadd(vscale(dir, l.upperLen * cosA), vscale(side, l.upperLen * sinA)));
    const end = vadd(LS, vscale(dir, p));
    const par = this.parents[l.u];
    const parQ = par === this.root || par < 0 ? [0, 0, 0, 1] : this.world(pose, par).q;
    const wantU = vnorm(vsub(knee, LS)), wantL = vnorm(vsub(end, knee));
    if (l.hingeBind) {
      const n = vnorm(vcross(dir, side));
      const upQ2 = qmul(frame(wantU, n), qinv(frame(vnorm(pose.p[l.lo]), l.hingeBind)));
      const loQ2 = qmul(frame(wantL, n), qinv(frame(vnorm(l.endLocal), l.hingeLo)));
      pose.q[l.u] = qnorm(qmul(qinv(parQ), upQ2));
      pose.q[l.lo] = qnorm(qmul(qinv(upQ2), loQ2));
      return f - p;
    }
    const childDirU = vnorm(pose.p[l.lo]);
    const upQ = qmul(shortest(qrot(up.q, childDirU), wantU), up.q);
    pose.q[l.u] = qnorm(qmul(qinv(parQ), upQ));
    const loQ0 = qmul(upQ, pose.q[l.lo]);
    const loQ = qmul(shortest(qrot(loQ0, vnorm(l.endLocal)), wantL), loQ0);
    pose.q[l.lo] = qnorm(qmul(qinv(upQ), loQ));
    return f - p;
  }
  /** Longest hip-joint-to-IK-joint distance over the legs, as a fraction of leg length. */
  legReach(pose) {
    let worst = 0;
    for (const l of this.legs) {
      const r = vdist(this.world(pose, l.u).p, this.world(pose, l.e).p) / (l.upperLen + l.lowerLen);
      worst = Math.max(worst, r);
    }
    return worst;
  }
};
function frame(a, n) {
  const y = vnorm(vmad(n, a, -vdot(n, a)));
  return qbasis(a, y, vcross(a, y));
}
function shortest(a, b) {
  const d = vdot(a, b);
  if (d > 0.999999) return [0, 0, 0, 1];
  if (d < -0.999999) {
    let ax = vcross([1, 0, 0], a);
    if (vlen2(ax) < 1e-6) ax = vcross([0, 1, 0], a);
    return qaxis(vnorm(ax), Math.PI);
  }
  const c = vcross(a, b);
  return qnorm([c[0], c[1], c[2], 1 + d]);
}

// src/sim/anim/footlock.js
function bindingsFromSpec(rig, spec) {
  const ref = {};
  for (const s of ["L", "R"]) {
    const f = vnorm([spec[s].forward[0], spec[s].forward[1], 0]);
    const y = vscale(f, -1), z = [0, 0, 1];
    ref[s] = { p: spec[s].ankle.slice(), q: qbasis(vcross(y, z), y, z) };
  }
  return { deck: rig.idx.Deck, ref };
}
function bindingWorld(rig, pose, bind) {
  const d = rig.world(pose, bind.deck), out = {};
  for (const s of ["L", "R"]) out[s] = { p: vadd(d.p, qrot(d.q, bind.ref[s].p)), q: qmul(d.q, bind.ref[s].q) };
  return out;
}
function ankleError(rig, pose, bind) {
  const b = bindingWorld(rig, pose, bind);
  let worst = 0;
  for (const l of rig.legs) worst = Math.max(worst, vdist(rig.world(pose, l.e).p, b[l.side].p));
  return worst;
}
function enforceFootLock(rig, pose, bind, ikState, { reach: reach2 = 0.955, solve = true } = {}) {
  const b = bindingWorld(rig, pose, bind);
  let before = 0;
  for (const l of rig.legs) before = Math.max(before, vdist(rig.world(pose, l.e).p, b[l.side].p));
  const hip = rig.idx.Hip;
  const mid = vscale(vadd(b.L.p, b.R.p), 0.5);
  let drop = 0;
  for (let it = 0; it < 6; it++) {
    let over = 0, dir = null;
    for (const l of rig.legs) {
      const h = rig.world(pose, l.u).p, max2 = (l.upperLen + l.lowerLen) * reach2;
      const d = vdist(h, b[l.side].p);
      if (d - max2 > over) {
        over = d - max2;
        const toFoot = vnorm(vsub(b[l.side].p, h)), toMid = vnorm(vsub(mid, h));
        dir = { toMid, gain: Math.max(0.35, vdot(toFoot, toMid)) };
      }
    }
    if (over < 1e-5 || !dir) break;
    const step2 = over / dir.gain;
    pose.p[hip] = vadd(pose.p[hip], vscale(dir.toMid, step2));
    drop += step2;
  }
  for (const l of rig.legs) rig.setWorld(pose, l.e, b[l.side]);
  if (solve) rig.solveLimbs(pose, ikState, { legs: true, arms: false });
  return { before, drop };
}

// src/sim/anim/rest.gen.js
var REST = {
  names: ["Root", "Hip", "Leg_UpperL", "Leg_LowerL", "Leg_UpperR", "Leg_LowerR", "Spine1", "Spine2", "Chest", "Neck", "Head", "Arm_UpperL", "Arm_LowerL", "Arm_IKL", "Hand_IKL", "HandL", "Arm_UpperR", "Arm_LowerR", "Arm_IKR", "Hand_IKR", "HandR", "Leg_IKL", "footL", "toeL", "Leg_TargetL", "Leg_IKR", "footR", "toeR", "Leg_TargetR", "Board", "Deck", "Front_Bend", "Center_Bend", "Back_Bend", "Back_Axle", "Front_Axle"],
  parents: [-1, 0, 1, 2, 1, 4, 1, 6, 7, 8, 9, 8, 11, 8, 8, 14, 8, 16, 8, 8, 19, 0, 21, 22, 0, 0, 25, 26, 0, 0, 29, 30, 30, 30, 29, 29],
  rest: [
    { p: [0, 0.2789734, 0], q: [0, 0, 0, 1] },
    // Root
    { p: [0, 0.585204, 2625e-6], q: [0, 0.0864537, -0.9962559, 2e-7] },
    // Hip
    { p: [-0.0602292, 0.0779885, -1418e-6], q: [0.1072169, -0.0110412, 0.0673881, 0.9918878] },
    // Leg_UpperL
    { p: [0, 0.3201606, 0], q: [-0.1100896, 0.0471524, -0.0329746, 0.9922548] },
    // Leg_LowerL
    { p: [0.0602292, 0.0779884, -1418e-6], q: [0.1072169, 0.0110411, -0.0673885, 0.9918878] },
    // Leg_UpperR
    { p: [0, 0.3201606, 0], q: [-0.1100896, -0.0471523, 0.0329746, 0.9922548] },
    // Leg_LowerR
    { p: [0, 0, 0], q: [0, -0.1158532, 0.9932664, 2e-7] },
    // Spine1
    { p: [0, 0.0868124, 0], q: [-0.0811409, 1e-7, 0, 0.9967026] },
    // Spine2
    { p: [0, 0.0777624, 0], q: [0.0134968, 1e-7, 0, 0.9999089] },
    // Chest
    { p: [0, 0.1156586, 0], q: [0.1853657, 0, 0, 0.9826696] },
    // Neck
    { p: [0, 0.0896199, 0], q: [-0.0130476, 0, 0, 0.9999149] },
    // Head
    { p: [0.1346887, 0.0571175, -0.0119008], q: [0.0318364, 0.0917557, -0.9403051, 0.3261804] },
    // Arm_UpperL
    { p: [0, 0.2009575, 0], q: [0.1110311, -14397e-7, -0.0145647, 0.9937092] },
    // Arm_LowerL
    { p: [0.2591338, -0.0976952, -0.0424038], q: [-0.2081362, 0.7297843, -0.6000053, 0.2531556] },
    // Arm_IKL
    { p: [0.3814199, -0.2683414, -0.0287003], q: [0.097131, -2e-7, 1e-7, 0.9952716] },
    // Hand_IKL
    { p: [0, 0, 0], q: [-79716e-7, -0.123422, -0.941756, 0.3127285] },
    // HandL
    { p: [-0.1346886, 0.0571175, -0.0119009], q: [0.0318362, -0.0917558, 0.9403051, 0.3261803] },
    // Arm_UpperR
    { p: [0, 0.2009576, 0], q: [0.1110311, 14399e-7, 0.0145646, 0.9937092] },
    // Arm_LowerR
    { p: [-0.2591338, -0.0976951, -0.0424039], q: [-0.2081364, -0.7297844, 0.6000052, 0.2531554] },
    // Arm_IKR
    { p: [-0.3814198, -0.2683413, -0.0287005], q: [0.097131, -2e-7, 1e-7, 0.9952716] },
    // Hand_IKR
    { p: [0, 0, 0], q: [-79715e-7, 0.123422, 0.941756, 0.3127284] },
    // HandR
    { p: [0.1290162, -0.1326891, -0.0586674], q: [-1e-7, -0.7071068, 0.7071068, 1e-7] },
    // Leg_IKL
    { p: [0, 0, 0], q: [0.9593894, -1e-7, -1e-7, 0.282085] },
    // footL
    { p: [0, 0.1637407, 0], q: [0.2605401, -1e-7, -1e-7, 0.965463] },
    // toeL
    { p: [0.1037873, 0.191718, 0.1345949], q: [1e-7, 0.7071068, 0.7071068, 1e-7] },
    // Leg_TargetL
    { p: [-0.1290162, -0.1326891, -0.0586674], q: [-1e-7, 0.7071068, -0.7071068, 1e-7] },
    // Leg_IKR
    { p: [0, 0, 0], q: [0.9593894, 1e-7, 1e-7, 0.282085] },
    // footR
    { p: [0, 0.1637407, 0], q: [0.2605401, 1e-7, 1e-7, 0.965463] },
    // toeR
    { p: [-0.1037873, 0.191718, 0.1345949], q: [1e-7, 0.7071068, 0.7071068, 1e-7] },
    // Leg_TargetR
    { p: [0, -0.2789734, 0], q: [0, 0, 0, 1] },
    // Board
    { p: [0, 0.0550244, 0], q: [0.707107, 0, -5e-7, 0.7071066] },
    // Deck
    { p: [0, 0.2218245, -0.0176683], q: [-0.7071068, 0, 5e-7, 0.7071068] },
    // Front_Bend
    { p: [0, 0, -0.0176683], q: [-0.7071068, 0, 5e-7, 0.7071068] },
    // Center_Bend
    { p: [0, -0.221824, -0.0176683], q: [-0.7071068, 0, 5e-7, 0.7071068] },
    // Back_Bend
    { p: [-1e-7, 0.0550245, -0.164821], q: [-0.4999995, -0.5000001, 0.5000004, 0.5000001] },
    // Back_Axle
    { p: [1e-7, 0.0550244, 0.164821], q: [0.707107, 0, -5e-7, 0.7071066] }
    // Front_Axle
  ]
};

// src/sim/anim/board.js
var BOARD = {
  halfLength: 0.75,
  halfWidth: 0.135,
  // at the waist; the tips are 0.15
  centreX: -0.0154,
  // the board's centre line sits this far toe-side of the Deck joint, so the boots are centred
  base: 0.055,
  // underside = the Deck joint's plane
  top: 0.066,
  // top sheet
  footbed: 0.09715,
  // where the boot soles sit (binding footbed)
  contactHalf: 0.56,
  // the tips kick up outside this
  kick: 0.088
};
BOARD.heel = BOARD.centreX + BOARD.halfWidth;
BOARD.toe = BOARD.centreX - BOARD.halfWidth;
var BINDINGS = {
  L: { ankle: [0.0684, 0.1569, -0.18815], forward: [-0.9966367962006016, 0.08194569213204946, 0] },
  R: { ankle: [0.0564, -0.1672, -0.18815], forward: [-0.9991914153399191, -0.040205913881040084, 0] }
};

// src/sim/anim/mirror.js
var partnerName = (n) => {
  if (/^(Front|Back)_/.test(n)) return n.startsWith("Front_") ? n.replace("Front_", "Back_") : n.replace("Back_", "Front_");
  if (/L$/.test(n)) return n.slice(0, -1) + "R";
  if (/R$/.test(n)) return n.slice(0, -1) + "L";
  return n;
};
var conjx = (t) => ({ p: [-t.p[0], t.p[1], t.p[2]], q: [t.q[0], -t.q[1], -t.q[2], t.q[3]] });
var RY180 = { p: [0, 0, 0], q: [0, 1, 0, 0] };
function makeMirror(rig) {
  const restW = rig.fk(rig.restPose());
  const rw = (i) => ({ p: restW.p[i], q: restW.q[i] });
  const board = /* @__PURE__ */ new Set();
  const mark = (i) => {
    board.add(i);
    for (let k = 0; k < rig.n; k++) if (rig.parents[k] === i) mark(k);
  };
  mark(rig.idx.Board);
  const partner = rig.names.map((n) => rig.idx[partnerName(n)] ?? rig.idx[n]);
  return function mirrorPose(pose) {
    const w = rig.fk(pose);
    const out = rig.clonePose(pose);
    const mw = { p: new Array(rig.n), q: new Array(rig.n) };
    for (const i of rig.order) {
      if (i === rig.root || rig.parents[i] < 0) {
        mw.p[i] = [0, 0, 0];
        mw.q[i] = QID.slice();
        continue;
      }
      const j = partner[i];
      const A2 = xmul({ p: w.p[j], q: w.q[j] }, xinv(rw(j)));
      let W = conjx(A2);
      if (board.has(i)) W = xmul(W, RY180);
      W = xmul(W, rw(i));
      mw.p[i] = W.p;
      mw.q[i] = W.q;
      const par = rig.parents[i];
      const qi = qinv(mw.q[par]);
      out.p[i] = qrot(qi, vsub(W.p, mw.p[par]));
      out.q[i] = qmul(qi, W.q);
    }
    return out;
  };
}

// src/sim/anim/pose.js
var X = [1, 0, 0];
var Y = [0, 1, 0];
var Z = [0, 0, 1];
function turn(rig, pose, name, q) {
  const i = rig.idx[name], par = rig.parents[i];
  const parQ = par === rig.root ? QID : rig.world(pose, par).q;
  pose.q[i] = qnorm(qmul(qmul(qmul(qinv(parQ), q), parQ), pose.q[i]));
}
function tilt(rig, pose, q, names = ["Hip", "Spine1", "Spine2"], weights = [0.4, 0.3, 0.3]) {
  names.forEach((n, k) => {
    if (weights[k]) turn(rig, pose, n, qslerp(QID, q, weights[k]));
  });
}
function look(rig, pose, dir, amount = 1) {
  const head = rig.idx.Head;
  const cur = qrot(rig.world(pose, head).q, Z);
  const q = qslerp(QID, qfromTo(vnorm(cur), vnorm(dir)), amount);
  turn(rig, pose, "Neck", qslerp(QID, q, 0.45));
  const cur2 = qrot(rig.world(pose, head).q, Z);
  const want = qrot(q, cur);
  turn(rig, pose, "Head", qfromTo(vnorm(cur2), vnorm(want)));
}
function boardAt(ride2, { yaw = 0, pitch = 0, roll = 0, pivot = [0, 0, 0], move = [0, 0, 0] } = {}) {
  const r = qmul(qmul(qaxis(Y, yaw * DEG), qaxis(X, -pitch * DEG)), qaxis(Z, -roll * DEG));
  const local = { q: r, p: vsub(pivot, qrot(r, pivot)) };
  return { q: qnorm(qmul(ride2.q, local.q)), p: vadd(vadd(ride2.p, qrot(ride2.q, local.p)), move) };
}
function strapIn(rig, pose, bind, { reach: reach2 = 0.95, splay = 0.22, board = null } = {}) {
  const deck = rig.idx.Deck, B4 = rig.idx.Board;
  const dw = board ? null : rig.world(pose, deck);
  const restDeck = rig.rest[deck];
  if (board) {
    pose.p[B4] = board.p.slice();
    pose.q[B4] = board.q.slice();
  } else {
    const q = qmul(dw.q, qinv(restDeck.q));
    pose.q[B4] = qnorm(q);
    pose.p[B4] = vsub(dw.p, qrot(q, restDeck.p));
  }
  for (const n of ["Deck", "Front_Bend", "Center_Bend", "Back_Bend", "Back_Axle", "Front_Axle", "footL", "footR", "toeL", "toeR"]) {
    const i = rig.idx[n];
    pose.p[i] = rig.rest[i].p.slice();
    pose.q[i] = rig.rest[i].q.slice();
  }
  const b = bindingWorld(rig, pose, bind);
  const hip = rig.idx.Hip, mid = vscale(vadd(b.L.p, b.R.p), 0.5);
  let drop = 0;
  for (let it = 0; it < 8; it++) {
    let over = 0, step2 = null;
    for (const l of rig.legs) {
      const h = rig.world(pose, l.u).p, max2 = (l.upperLen + l.lowerLen) * reach2, d = vdist(h, b[l.side].p);
      if (d - max2 > over) {
        over = d - max2;
        const toFoot = vnorm(vsub(b[l.side].p, h)), toMid = vnorm(vsub(mid, h));
        step2 = vscale(toMid, over / Math.max(0.35, vdot(toFoot, toMid)));
      }
    }
    if (over < 1e-5 || !step2) break;
    pose.p[hip] = vadd(pose.p[hip], step2);
    drop += vlen(step2);
  }
  const boardQ = pose.q[B4];
  const noseDir = qrot(boardQ, Z);
  for (const l of rig.legs) {
    rig.setWorld(pose, l.e, b[l.side]);
    const toe = qrot(b[l.side].q, [0, -1, 0]);
    const hipJ = rig.world(pose, l.u).p;
    const front = vdot(vsub(b[l.side].p, mid), noseDir) > 0 ? 1 : -1;
    const up = qrot(boardQ, Y);
    const poleDir = vnorm(vadd(vadd(toe, vscale(noseDir, front * splay)), vscale(up, 0.15)));
    rig.solveLimbPole(pose, l, b[l.side].p, poleDir, 0);
    const knee = rig.world(pose, l.lo).p;
    rig.setWorldPos(pose, rig.idx["Leg_Target" + l.side], vadd(knee, vscale(poleDir, 0.3)));
  }
  return drop;
}

// src/sim/anim/flight.js
var FLIGHT_NAMES = ["hover", "climb", "dash", "brake", "fall"];
var FLIGHT = {
  // Hanging under the pack: knees soft and over the toes, hips a little back, chest open toward the nose,
  // hands low and wide like a tightrope walker's.
  hover: {
    hip: [0, 0.565, -0.06],
    pelvis: [14, 0, 0],
    spine: [26, -5, 0],
    handL: [0.23, -0.19, 0.13],
    handR: [-0.24, -0.2, 0.1],
    elbowL: [0.5, -0.2, -0.85],
    elbowR: [-0.5, -0.2, -0.85],
    look: [0.82, -0.12, 0.5],
    board: [5, 0, 0],
    tip: 0,
    splay: 0.3,
    bob: 0.012,
    flail: 0
  },
  // Going up: long through the legs and the spine, arms swept down and back, chin up, the nose of the
  // board lifted by the front knee.
  climb: {
    hip: [-0.035, 0.6, -0.02],
    pelvis: [16, -2, -5],
    spine: [30, -5, -7],
    handL: [0.13, -0.34, -0.09],
    handR: [-0.15, -0.33, -0.12],
    elbowL: [0.5, 0.1, -0.85],
    elbowR: [-0.5, 0.1, -0.85],
    look: [0.6, 0.72, 0.3],
    board: [15, 0, -3],
    tip: -4,
    splay: 0.2,
    bob: 4e-3,
    flail: 0
  },
  // Flat out: low over the front knee, chest turned down the line and laid toward the nose so the pack
  // pushes along the flight path, leading hand reaching ahead, trailing arm back along the body.
  dash: {
    hip: [0.075, 0.47, -0.05],
    pelvis: [30, 6, 14],
    spine: [50, 4, 32],
    handL: [0.31, -0.15, 0.1],
    handR: [-0.2, -0.16, -0.17],
    elbowL: [0.1, -0.6, -0.8],
    elbowR: [-0.7, 0.4, -0.6],
    look: [1, 0.02, 0.12],
    board: [-4, 0, 4],
    tip: 9,
    splay: 0.32,
    bob: 3e-3,
    flail: 0
  },
  // Flare: sitting back against the direction of travel, board pushed out in front and nose-high, arms
  // wide and up, eyes on the landing.
  brake: {
    hip: [-0.085, 0.52, -0.05],
    pelvis: [10, -3, -10],
    spine: [20, -4, -14],
    handL: [0.31, 0.07, 0.15],
    handR: [-0.32, 0.1, 0.1],
    elbowL: [0.3, -0.7, -0.6],
    elbowR: [-0.3, -0.7, -0.6],
    look: [0.72, -0.55, 0.4],
    board: [17, 0, -5],
    tip: -7,
    splay: 0.3,
    bob: 4e-3,
    flail: 0.012
  },
  // No thrust: knees up, hunched over the board, arms out and circling for balance, looking down.
  fall: {
    hip: [0, 0.455, -0.065],
    pelvis: [8, 14, 0],
    spine: [18, 22, 0],
    handL: [0.27, 0.13, 0.17],
    handR: [-0.29, 0.1, 0.13],
    elbowL: [0.4, -0.7, -0.6],
    elbowR: [-0.4, -0.7, -0.6],
    look: [0.55, -0.75, 0.38],
    board: [1, 0, 0],
    tip: 0,
    splay: 0.36,
    bob: 0,
    flail: 0.05
  }
};
var KEYS = Object.keys(FLIGHT.hover);
function mixFlight(weights, out = {}) {
  let sum = 0;
  for (const n of FLIGHT_NAMES) sum += weights[n] || 0;
  if (sum < 1e-6) {
    weights = { hover: 1 };
    sum = 1;
  }
  for (const k of KEYS) {
    const first = FLIGHT.hover[k];
    if (typeof first === "number") {
      let v = 0;
      for (const n of FLIGHT_NAMES) v += (weights[n] || 0) * FLIGHT[n][k];
      out[k] = v / sum;
    } else {
      const v = first.map(() => 0);
      for (const n of FLIGHT_NAMES) {
        const w = weights[n] || 0;
        if (w) for (let i = 0; i < v.length; i++) v[i] += w * FLIGHT[n][k][i];
      }
      out[k] = v.map((x) => x / sum);
    }
  }
  return out;
}
function turnWhole(rig, pose, q, pivot) {
  for (let i = 0; i < rig.n; i++) {
    if (rig.parents[i] !== rig.root) continue;
    pose.p[i] = vadd(pivot, qrot(q, vsub(pose.p[i], pivot)));
    pose.q[i] = qnorm(qmul(q, pose.q[i]));
  }
}
var PIVOT = [0, 0.26, -0.03];
function makeFlight(rig, bind) {
  const I = rig.idx;
  const RIDE = { p: rig.rest[I.Board].p.slice(), q: qaxis(Y, Math.PI / 2) };
  const restW = rig.fk(rig.restPose());
  const hands = rig.arms.map((l) => {
    const hand = I["Hand" + l.side];
    return { l, hand, rel: qmul(qinv(restW.q[l.lo]), restW.q[hand]), restInv: qinv(rig.rest[hand].q), pole: l.pole };
  });
  function build2(P2, time2 = 0) {
    const pose = rig.restPose();
    const s1 = Math.sin(time2 * 5.6), c1 = Math.cos(time2 * 5.6), s2 = Math.sin(time2 * 13.5), c2 = Math.cos(time2 * 13.5);
    pose.p[I.Hip] = [P2.hip[0], P2.hip[1] + P2.bob * s1, P2.hip[2]];
    const three = (a) => qmul(qmul(qaxis(Z, -a[2] * DEG), qaxis(X, a[1] * DEG)), qaxis(Y, a[0] * DEG));
    turn(rig, pose, "Hip", three(P2.pelvis));
    const up = ["Spine1", "Spine2", "Chest"], share = [0.3, 0.35, 0.35];
    tilt(rig, pose, qaxis(Y, P2.spine[0] * DEG), up, share);
    tilt(rig, pose, qmul(qaxis(Z, -P2.spine[2] * DEG), qaxis(X, (P2.spine[1] + 1.2 * (P2.bob / 0.012) * c1) * DEG)), up, share);
    look(rig, pose, vnorm(P2.look), 1);
    for (const h of hands) {
      const left = h.l.side === "L";
      const sh = rig.world(pose, h.l.u).p;
      const off = left ? P2.handL : P2.handR, el = left ? P2.elbowL : P2.elbowR;
      const circle = [0, P2.flail * (left ? s2 : -c2), P2.flail * (left ? c2 : s2)];
      const breathe = [0, -0.6 * P2.bob * s1, 0];
      let target = vadd(vadd(vadd(sh, off), circle), breathe);
      const reach2 = (h.l.upperLen + h.l.lowerLen) * 0.97, d = vlen(vsub(target, sh));
      if (d > reach2) target = vmad(sh, vsub(target, sh), reach2 / d);
      rig.solveLimbPole(pose, h.l, target, vnorm(el), 0);
      const lo = rig.world(pose, h.l.lo);
      const wrist = vadd(lo.p, qrot(lo.q, h.l.endLocal));
      rig.setWorld(pose, h.l.e, { p: wrist, q: qmul(qmul(lo.q, h.rel), h.restInv) });
      if (h.pole >= 0) rig.setWorldPos(pose, h.pole, vmad(lo.p, vnorm(el), 0.25));
    }
    const board = boardAt(RIDE, { pitch: P2.board[0], roll: P2.board[1] + P2.flail / 0.05 * 3 * s1, yaw: P2.board[2], pivot: [0, 0.1, 0] });
    strapIn(rig, pose, bind, { board, reach: 0.93, splay: P2.splay });
    if (P2.tip) turnWhole(rig, pose, qaxis(Z, -P2.tip * DEG), PIVOT);
    return pose;
  }
  return { build: build2, RIDE, PIVOT };
}
var FlightBlend = class {
  constructor() {
    this.weight = 0;
    this.weights = { hover: 1, climb: 0, dash: 0, brake: 0, fall: 0 };
    this.bank = 0;
    this.params = mixFlight(this.weights);
    this.forced = null;
  }
  /** inputs: { flying, thrust, pitch, bank, grounded } plus optional vy (vertical speed, m/s, up positive). */
  step(dt, s) {
    const T2 = clamp4(s.thrust || 0, 0, 1), pitch = clamp4(s.pitch || 0, -1, 1), vy = s.vy || 0;
    let on = 0, want = null;
    if (this.forced) {
      want = { [this.forced]: 1 };
      on = 1;
    } else if (s.flying && !s.grounded) {
      const fall = 1 - smoothstep3(T2, 0.04, 0.3);
      const brake = (1 - fall) * smoothstep3(-vy, 5, 11);
      const rest = 1 - fall - brake;
      const climb = rest * smoothstep3(pitch, 0.05, 0.9), dash = rest * smoothstep3(-pitch, 0.05, 0.9);
      want = { fall, brake, climb, dash, hover: rest - climb - dash };
      on = 1;
    } else if (!s.grounded && T2 > 0.02) {
      want = { brake: 1 };
      on = smoothstep3(T2, 0.02, 0.3);
    }
    if (want) {
      const snap = this.weight < 0.02;
      for (const n of FLIGHT_NAMES) this.weights[n] = snap ? want[n] || 0 : damp2(this.weights[n], want[n] || 0, 6.5, dt);
    }
    const rate = on > this.weight ? 7 : s.grounded && !this.forced ? 18 : 8;
    this.weight = damp2(this.weight, on, rate, dt);
    if (this.weight < 1e-3 && on === 0) this.weight = 0;
    this.bank = damp2(this.bank, clamp4(s.bank || 0, -1, 1), 5, dt);
    mixFlight(this.weights, this.params);
    return this;
  }
};
var JET = { exit: [0, -0.19167, -0.29714], pivot: [0, -0.07775, -0.26014], exhaust: vnorm([0, -0.91867, -0.29833]) };

// src/sim/anim/layer.js
var BANK_DEG = 24;
var BANK_SIGN = 1;
var RIGID = ["Front_Bend", "Center_Bend", "Back_Bend", "Front_Axle", "Back_Axle", "footL", "footR", "toeL", "toeR"];
function makeLayer(rig = new Rig(REST.names, REST.parents, REST.rest)) {
  const bind = bindingsFromSpec(rig, BINDINGS);
  const mirror = makeMirror(rig);
  const flight = makeFlight(rig, bind);
  const blend = new FlightBlend();
  const ik = rig.newIkState();
  const rigid = RIGID.map((n) => rig.idx[n]);
  const info = { weight: 0, bank: 0, stance: 0, grab: 0, ankleBefore: 0, pelvisDrop: 0 };
  let time2 = 0, grab = 0;
  function apply(pose, dt, inputs = {}, { stance = 0, vy = 0, grabbing = false } = {}) {
    dt = clamp4(dt || 0, 0, 0.1);
    time2 += dt;
    stance = clamp4(stance, 0, 1);
    blend.step(dt, { flying: !!inputs.flying, thrust: inputs.thrust, pitch: inputs.pitch, bank: inputs.bank, grounded: !!inputs.grounded, vy });
    const w = blend.weight;
    if (w > 0) {
      grab = damp2(grab, grabbing && !blend.forced ? 1 : 0, 9, dt);
      const wj = w * (1 - 0.88 * grab);
      let F = flight.build(blend.params, time2);
      if (stance > 0) {
        const M2 = mirror(F);
        F = stance >= 1 ? M2 : rig.blendPose(F, M2, stance);
      }
      if (wj > 0) for (let i = 0; i < rig.n; i++) {
        if (i === rig.root) continue;
        pose.p[i] = vlerp(pose.p[i], F.p[i], wj);
        pose.q[i] = qslerp(pose.q[i], F.q[i], wj);
      }
      const roll = BANK_SIGN * BANK_DEG * DEG * blend.bank * (1 - 2 * stance) * w;
      if (Math.abs(roll) > 1e-5) turnWhole(rig, pose, qaxis([1, 0, 0], roll), flight.PIVOT);
    } else grab = 0;
    for (const i of rigid) {
      pose.p[i] = rig.rest[i].p.slice();
      pose.q[i] = rig.rest[i].q.slice();
    }
    const lock = enforceFootLock(rig, pose, bind, ik, { reach: 0.955 });
    if (w > 0) rig.solveLimbs(pose, ik, { legs: false, arms: true });
    info.weight = w;
    info.bank = blend.bank;
    info.stance = stance;
    info.grab = grab;
    info.ankleBefore = lock.before;
    info.pelvisDrop = lock.drop;
    return info;
  }
  return { rig, bind, blend, flight, mirror, apply, info };
}

// src/sim/anim/index.js
var POS_EPS = 1e-6;
var ROT_EPS = 1e-5;
async function installAnim({ rider, sim = null, ctrl = null } = {}) {
  if (!rider || !rider.root) throw new Error("[anim] installAnim needs the rider handle ({ rider: window.rider })");
  const layer = makeLayer();
  const { rig, bind, blend } = layer;
  const I = rig.idx;
  const state = { weight: 0, weights: blend.weights, bank: 0, stance: 0, ankleBefore: 0, pelvisDrop: 0, grab: 0, frames: 0, rebinds: 0 };
  let live = null, bones = null, patched = [];
  const saved = [];
  const pose = rig.restPose(), base = rig.restPose();
  function bindTo(r) {
    const found = new Array(rig.n).fill(null);
    const top = r.root.getObjectByName ? r.root.getObjectByName("Root") || r.root : r.root;
    top.traverse((o) => {
      const i = I[sanitize(o.name || "")];
      if (i !== void 0 && !found[i]) found[i] = o;
    });
    const missing = rig.names.filter((n, i) => !found[i]);
    if (missing.length) throw new Error(`[anim] the rider skeleton has no joint named ${missing.join(", ")}`);
    live = r;
    bones = found;
    hook(r);
  }
  function patch(obj, key2, make) {
    if (!obj || typeof obj[key2] !== "function") return false;
    const own = Object.prototype.hasOwnProperty.call(obj, key2), was = obj[key2];
    obj[key2] = make(was);
    patched.push(() => {
      if (own) obj[key2] = was;
      else delete obj[key2];
    });
    return true;
  }
  function hook(r) {
    const fb = r.flipBoard, pr = r.procedural, df = r.darkFeet;
    if (!patch(fb, "undo", (was) => function() {
      undo();
      return was.apply(this, arguments);
    })) console.warn("[anim] flipBoard.undo not found: the take-back runs inside update() only");
    if (fb) {
      try {
        fb.undo();
        fb.reset && fb.reset();
      } catch {
      }
    }
    patch(fb, "apply", () => function(_anim, _dt, pump) {
      if (this.out) {
        this.out.weight = 0;
        if (this.out.wrap) this.out.wrap.on = false;
      }
      if (pump !== void 0) this.pump = pump;
    });
    patch(pr, "flipWobble", () => function() {
      this.wobble = 0;
      this.wobbleT = 0;
      this.pumpLeg = "";
      this.pumpFade = 0;
      this.frontShare = 0;
      if (this.out) {
        this.out.flipWobble = 0;
        this.out.pumpShift && this.out.pumpShift.set(0, 0, 0);
      }
      this.frontShift && this.frontShift.set(0, 0, 0);
    });
    patch(pr, "brakeDrag", (was) => function() {
      const had = Object.prototype.hasOwnProperty.call(this, "turnBoard"), tb = this.turnBoard;
      this.turnBoard = () => {
      };
      try {
        return was.apply(this, arguments);
      } finally {
        if (had) this.turnBoard = tb;
        else delete this.turnBoard;
        if (this.out) this.out.brakeChatter = 0;
      }
    });
    patch(df, "apply", () => function() {
      if (this.out) {
        this.out.k = 0;
        this.out.pushL = 0;
        this.out.pushR = 0;
      }
    });
  }
  function unhook() {
    for (let k = patched.length - 1; k >= 0; k--) patched[k]();
    patched = [];
  }
  function undo() {
    for (let k = saved.length - 1; k >= 0; k--) {
      const s = saved[k];
      s.b.position.set(s.px, s.py, s.pz);
      s.b.quaternion.set(s.qx, s.qy, s.qz, s.qw);
    }
    saved.length = 0;
  }
  function read(out) {
    for (let i = 0; i < rig.n; i++) {
      const b = bones[i], p = b.position, q = b.quaternion;
      out.p[i] = [p.x, p.y, p.z];
      out.q[i] = [q.x, q.y, q.z, q.w];
    }
    return out;
  }
  function write() {
    for (let i = 0; i < rig.n; i++) {
      if (i === rig.root) continue;
      const moved = vdist(pose.p[i], base.p[i]) > POS_EPS, turned = qangle(pose.q[i], base.q[i]) > ROT_EPS;
      if (!moved && !turned) continue;
      const b = bones[i], p = b.position, q = b.quaternion;
      saved.push({ b, px: p.x, py: p.y, pz: p.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w });
      if (moved) p.set(pose.p[i][0], pose.p[i][1], pose.p[i][2]);
      if (turned) q.set(pose.q[i][0], pose.q[i][1], pose.q[i][2], pose.q[i][3]);
    }
  }
  bindTo(rider);
  function update(dt, inputs = {}) {
    const now = typeof window !== "undefined" && window.rider || live;
    if (now !== live && now && now.root) {
      undo();
      unhook();
      bindTo(now);
      state.rebinds++;
    }
    undo();
    read(base);
    rig.copyPose(pose, base);
    const A2 = live.anim || {};
    const stance = typeof A2.stanceBlend === "number" ? A2.stanceBlend : A2.flipped ? 1 : 0;
    const c = typeof window !== "undefined" && window.sim && window.sim.ctrl || sim && sim.ctrl || ctrl;
    const vel = c && c.Velocity, cur = A2.current;
    const grabbing = !!(A2.grabLoop || cur && /^Grab/.test(cur.name || ""));
    const r = layer.apply(pose, dt, inputs, { stance, vy: vel ? vel.y : 0, grabbing });
    write();
    state.weight = r.weight;
    state.bank = r.bank;
    state.stance = r.stance;
    state.grab = r.grab;
    state.ankleBefore = r.ankleBefore;
    state.pelvisDrop = r.pelvisDrop;
    state.frames++;
    return state;
  }
  return {
    update,
    /** Force one flight pose ('hover' | 'climb' | 'dash' | 'brake' | 'fall'), or null for automatic. */
    setFlightPose(name) {
      if (name === "flare") name = "brake";
      if (name != null && !FLIGHT_NAMES.includes(name)) throw new Error(`[anim] no flight pose "${name}" (have ${FLIGHT_NAMES.join(", ")})`);
      blend.forced = name || null;
    },
    dispose() {
      undo();
      unhook();
    },
    names: FLIGHT_NAMES,
    state,
    /** Largest ankle-to-binding distance (m) in the skeleton as it stands now. */
    ankleError() {
      return ankleError(rig, read(rig.restPose()), bind);
    }
  };
}

// src/sim/skate/index.js
var RIDER_ORIGIN = 0.58;
var DEG2 = Math.PI / 180;
var clamp5 = (v, a, b) => v < a ? a : v > b ? b : v;
async function warmFacets(ctx, signal) {
  try {
    const qs = [ctx.sim?.ctrl?.body?.world, ctx.sim?.cam?.body?.world].filter((q) => q && typeof q.facetsOf === "function" && q.facets instanceof Map && q.world?.forEachCollider);
    const first = qs[0];
    if (!first) return;
    const colliders = [];
    first.world.forEachCollider((c) => colliders.push(c));
    for (const c of colliders) {
      if (signal?.aborted) return;
      const fresh = !first.facets.has(c.handle);
      const table = first.facetsOf(c);
      for (const q of qs) if (q !== first && q.world === first.world && !q.facets.has(c.handle)) q.facets.set(c.handle, table);
      if (fresh && table) await new Promise((res) => setTimeout(res, 0));
    }
  } catch (e) {
    console.warn("[sim] could not build the ground tables ahead of time; the first push will pause", e);
  }
}
async function createSim({ world, signal }) {
  if (!world) throw new Error("[sim] createSim({ world }) needs the world");
  const ctx = await bootSkate(signal);
  signal?.throwIfAborted();
  const { S, root, st, hud, app, Q, Y0 } = ctx;
  if (ctx.meta.source && /STAND-IN/.test(ctx.meta.source) !== !!world.standIn) console.warn(`[sim] the collision level was baked from "${ctx.meta.source}" but the page runs a ${world.standIn ? "stand-in" : "real"} world: run node tools/build.mjs`);
  const T2 = { ...TUNING };
  if (T2.pictureFix == null) T2.pictureFix = ctx.meta.step > 1;
  ctx.control = true;
  ctx.frozen = false;
  ctx.ff = false;
  const frame2 = {
    time: 0,
    dt: 0,
    view: { matrixWorld: new Float32Array(16), fov: 60, originX: 0 },
    rider: {
      present: false,
      bones: new Float32Array(JOINTS.length * 16),
      position: [0, 0, 0],
      velocity: [0, 0, 0],
      speed: 0,
      forward: [0, 0, -1],
      up: [0, 1, 0],
      grounded: true,
      airTime: 0,
      carve: 0,
      state: "idle",
      board: new Float32Array(16),
      // beyond the contract (documented in docs/sim-notes.md)
      speed3: 0,
      heading: 0,
      lap: 0,
      xTotal: 0,
      agl: 0,
      fakie: false,
      crouch: 0,
      braking: false,
      landIn: -1,
      steer: 0
    },
    jet: { on: false, thrust: 0, fuel: 1, pitch: 0, bank: 0, flying: false, auto: false, boosting: false },
    events: []
  };
  const queue = [];
  const log3 = [];
  let emitted = 0;
  const emit3 = (e) => {
    queue.push(e);
    log3.push({ n: ++emitted, t: +frame2.time.toFixed(2), ...e });
    if (log3.length > 400) log3.shift();
  };
  const terrain = installTerrain(ctx);
  const leftovers = disableLeftovers(ctx);
  const wrap2 = installRebase(ctx, (dx) => {
    stats.lastRebaseAt = frame2.time;
    safe.x += dx;
  });
  const feel = ctx.feel = installFeel(ctx, T2);
  const jet = installJet(ctx, T2, world, emit3);
  const solids = installSolids(ctx, T2, world, emit3);
  overrideSurface(T2);
  setAudioLevels(ctx, T2);
  const stats = { rescues: 0, zClamps: 0, respawns: 0, teleports: 0, blockedRewinds: 0, lastRebaseAt: -1, leftovers, simMs: 0, ourMs: 0, steps: 0, microAirs: 0 };
  const safe = { x: 0, y: 0, z: 0, heading: 0, has: false, clock: 0 };
  window.addEventListener("fb:rewind-blocked", () => {
    stats.blockedRewinds++;
  });
  const poll = { state: "Riding", pops: 0, landings: 0, generation: 0, own: 0, announce: false, preLandSpeed: 0, preLandAngle: 0, airStart: 0, airborne: false };
  function keepBoardAboveCollider(sim2) {
    const c = sim2.ctrl;
    if (c.SpawnPending || sim2.teleportPending) return;
    const foot = c.FootPosition;
    const z = -foot.z;
    const depth = terrain.surface(foot.x, z) + Y0 - foot.y;
    // The controller's tilted capsule can brush the surface during a carve.
    if (depth <= 0.18) return;
    const p = c.body.position;
    c.body.position = p.withY(p.y + depth + 0.03);
    const [nx, ny, flatNZ] = world.normal(foot.x, z);
    const normal = new Q(nx, ny, -flatNZ);
    const v = c.body.linearVelocity;
    const inward = v.x * normal.x + v.y * normal.y + v.z * normal.z;
    if (inward < 0) c.body.linearVelocity = v.sub(normal.mul(inward));
    stats.rescues++;
  }
  function preStep(sim2, dt) {
    const c = sim2.ctrl;
    if (c.SpawnPending) return;
    const p = c.body.position;
    if (Math.abs(p.z) > T2.zLimit) {
      const s = Math.sign(p.z), v = c.body.linearVelocity;
      c.body.position = new Q(p.x, p.y, s * T2.zLimit);
      if (v.z * s > 0) c.body.linearVelocity = new Q(v.x, v.y, 0);
      stats.zClamps++;
    }
    keepBoardAboveCollider(sim2);
    feel.step(dt);
    jet.step(dt, ctx.control);
    solids.step(dt);
    if (c.movementState === "Airborne") {
      const v = c.body.linearVelocity, h = v.withY(0);
      poll.preLandSpeed = v.magnitude;
      const f = Q.projectOnPlane(c.heading.mul(c.rollingDirection), Q.up);
      poll.preLandAngle = h.magnitude > 2 && f.sqrMagnitude > 1e-6 ? Math.abs(Q.angle(h, f)) : 0;
    }
  }
  function postStep(sim2, dt) {
    const c = sim2.ctrl;
    stats.steps++;
    keepBoardAboveCollider(sim2);
    if (zones.length) takeoffZone(c);
    const state = c.movementState, popped = c.PopCount !== poll.pops;
    poll.pops = c.PopCount;
    if (c.LandingCount !== poll.landings) {
      poll.landings = c.LandingCount;
      if (poll.state === "Riding" && !poll.airborne) stats.microAirs++;
      else {
        const impact = c.LastLandingImpact;
        emit3({ type: "land", impact: +impact.toFixed(2), clean: impact < T2.cleanImpact && poll.preLandAngle < T2.cleanAngle, airTime: +(c.lastFlightTime || 0).toFixed(2), speed: +c.Speed.toFixed(2) });
      }
      poll.airborne = false;
    }
    if (state !== poll.state) {
      if (state === "Airborne" && poll.state !== "Airborne") {
        poll.airborne = true;
        emit3({ type: "jump", pop: popped, speed: +c.Speed.toFixed(2), lip: lip.launched ? lip.zone && lip.zone.name : void 0 });
        if (poll.state === "Riding" && lip.zone && lip.zone.add > 0 && T2.updrafts && !jet.flying) updraft(c, lip.zone, popped);
      }
      poll.state = state;
    }
    lip.launched = false;
    if (state === "Riding" && c.surfaceNormal.y > 0.86 && c.Speed > 1) {
      safe.clock += dt;
      if (safe.clock > 1.5) {
        const f = c.FootPosition, h = c.heading;
        safe.x = f.x;
        safe.y = f.y - Y0;
        safe.z = -f.z;
        safe.heading = Math.atan2(-h.x, h.z);
        safe.has = true;
        safe.clock = 0;
      }
    } else safe.clock = 0;
  }
  const zones = takeoffZones(world);
  const lip = { zone: null, along: 0, elev: 0, launched: false, launches: 0 }, hit = { zone: null, along: 0 };
  const setTakeoff = (c, nv) => {
    c.body.linearVelocity = nv;
    c.takeoffVelocity = nv;
    c.takeoffSpeed = nv.magnitude;
    c.leftGroundVelocity = nv;
    c.flightIntent = nv.withY(0);
    c.vertAir = false;
    c.airCurve = 0;
    c.landingPick = null;
  };
  const atElevation = (v, elev) => {
    const h = v.withY(0), n = h.magnitude;
    return n < 1e-3 ? v : h.mul(v.magnitude * Math.cos(elev) / n).withY(v.magnitude * Math.sin(elev));
  };
  const lipReady = (c) => T2.lipLaunch && lip.zone && lip.zone.lip && lip.elev > T2.lipMinAngle * DEG2 && !jet.flying && !c.standingOff;
  function takeoffZone(c) {
    const foot = c.FootPosition, v = c.body.linearVelocity, was = lip.zone, before = lip.along;
    zoneAt(zones, foot.x, -foot.z, v.x, -v.z, hit);
    if (hit.zone !== was) {
      lip.zone = hit.zone;
      lip.elev = 0;
    }
    lip.along = hit.along;
    const zn = lip.zone;
    if (!zn || !zn.lip || c.movementState !== "Riding" || poll.state !== "Riding") return;
    if (lip.along <= 0 && lip.along > -T2.lipRampLength) lip.elev = Math.min(zn.maxElev, Math.max(lip.elev, Math.atan2(v.y, Math.hypot(v.x, v.z))));
    if (was === zn && before <= 0 && lip.along > 0 && lipReady(c) && c.PopCount === poll.pops) c.leaveGround(v, false);
  }
  function hookLeaveGround(c) {
    const original = Object.getPrototypeOf(c).leaveGround;
    c.leaveGround = function(v, popped) {
      original.call(this, v, popped);
      if (popped || !lipReady(this)) return;
      const foot = this.FootPosition, zn = lip.zone;
      const along2 = deltaX(foot.x, zn.x) * zn.fx + (-foot.z - zn.z) * zn.fz;
      if (along2 < -T2.lipEarly || along2 > zn.after) return;
      setTakeoff(this, atElevation(v, lip.elev));
      lip.launched = true;
      lip.launches++;
    };
  }
  function updraft(c, zn, popped) {
    const v = c.body.linearVelocity;
    const vy = zn.vyNeeded > 0 ? Math.max(v.y, Math.min(v.y + zn.add, zn.vyNeeded * (popped ? T2.updraftOvershoot : 1))) : v.y + zn.add;
    setTakeoff(c, v.withY(vy));
    emit3({ type: "updraft", name: zn.name, add: +(vy - v.y).toFixed(2), vy: +vy.toFixed(2) });
  }
  function hookStep(sim2) {
    hookLeaveGround(sim2.ctrl);
    const original = Object.getPrototypeOf(sim2).fixedUpdate;
    sim2.fixedUpdate = function() {
      if (ctx.frozen) return;
      if (this.awaitWorldStep) return original.call(this);
      try {
        preStep(this, 0.02);
      } catch (e) {
        reportOnce("preStep", e);
      }
      const r = original.call(this);
      try {
        postStep(this, 0.02);
      } catch (e) {
        reportOnce("postStep", e);
      }
      return r;
    };
  }
  const reported = /* @__PURE__ */ new Set();
  const reportOnce = (where, e) => {
    if (!reported.has(where)) {
      reported.add(where);
      console.error(`[sim] ${where} failed`, e);
    }
    stats.error = `${where}: ${e && e.message}`;
  };
  hookStep(ctx.sim);
  let bones = [], rigRoot = null;
  function bindRig() {
    rigRoot = hud.rider && hud.rider.root;
    bones = new Array(JOINTS.length).fill(null);
    if (!rigRoot) return;
    rigRoot.traverse((o) => {
      if (!o.isBone) return;
      const i = JOINT_INDEX[o.name] ?? JOINTS.findIndex((n) => n.replace(/\./g, "") === o.name.replace(/[._]/g, (m) => m === "." ? "" : m));
      if (i >= 0 && !bones[i]) bones[i] = o;
    });
  }
  bindRig();
  let anim = null;
  if (installAnim) {
    try {
      anim = await installAnim({ rider: window.rider, sim: ctx.sim, ctrl: ctx.ctrl });
    } catch (e) {
      console.error("[sim] installAnim failed; riding on their animation as it is", e);
    }
  }
  const animState = { flying: false, thrust: 0, pitch: 0, bank: 0, grounded: true, speed: 0, carve: 0 };
  let offScore = null;
  const bindScore = () => {
    if (offScore || !window.score || !window.score.on) return;
    offScore = window.score.on((e) => {
      if (e.type === "trick" && e.entry) emit3({ type: "trick", name: e.entry.name, points: e.entry.points });
      else if (e.type === "bank") emit3({ type: "combo", points: e.amount, count: e.names && e.names.length || 1, total: e.total });
      else if (e.type === "drop") emit3({ type: "combo", points: 0, count: 0, dropped: true });
    });
  };
  bindScore();
  let carve = 0, lapRef = null, laps = 0;
  function rebindIfRebuilt() {
    if (window.sim && window.sim !== ctx.sim) {
      ctx.sim = window.sim;
      ctx.ctrl = ctx.sim.ctrl;
      ctx.rb = ctx.sim.rb;
      feel.uninstall();
      Object.assign(feel, installFeel(ctx, T2));
      jet.rebind(ctx.ctrl);
      hookStep(ctx.sim);
      warmFacets(ctx);
      terrain.fill(ctx.sim);
    }
    if (hud.rider && hud.rider.root !== rigRoot) bindRig();
    if (!offScore) bindScore();
  }
  function update(dt) {
    rebindIfRebuilt();
    const sim2 = ctx.sim, c = sim2.ctrl, r = frame2.rider;
    frame2.dt = dt;
    frame2.time += dt;
    frame2.events.length = 0;
    if (jet.cross) {
      jet.cross = false;
      const foot = c.FootPosition, vv = c.body.linearVelocity, hh = c.Forward, hold = jet.crossHold;
      teleport(foot.x + P / 2, 2 * R - (foot.y - Y0), -foot.z, -Math.atan2(-hh.x, hh.z), { air: true, flying: true, rawY: true, velocity: [-vv.x, -vv.y, -vv.z] });
      jet.crossHold = hold;
      stats.crossings = (stats.crossings || 0) + 1;
      emit3({ type: "axis", count: stats.crossings });
    }
    const rp = hud.riderPosition, rq = hud.riderQuaternion;
    const qx = rq.x, qy = rq.y, qz = rq.z, qw = rq.w;
    const ux = 2 * (qx * qy - qw * qz), uy = 1 - 2 * (qx * qx + qz * qz), uz = 2 * (qy * qz + qw * qx);
    const sx = rp.x - ux * RIDER_ORIGIN, sy = rp.y - uy * RIDER_ORIGIN, sz = rp.z - uz * RIDER_ORIGIN;
    const lap = lapOf(sx), dx = -lap * P;
    const v = c.Velocity, h = c.Forward;
    const grounded = c.movementState === "Riding";
    r.present = !!rigRoot && sim2.generation > 0;
    const pictureFloor = world.height(sx + dx, sz);
    let fix = 0;
    if (T2.pictureFix) {
      const cs = terrain.surface(sx, sz), up2 = (sy - Y0 - cs) / 2;
      if (up2 < 1) fix = (pictureFloor - cs) * (up2 <= 0 ? 1 : 1 - up2 * up2 * (3 - 2 * up2));
    }
    // The animated pose is interpolated independently of the fixed physics step.
    if (r.present) fix = Math.max(fix, pictureFloor - (sy - Y0));
    const dy = fix - Y0;
    r.position[0] = sx + dx;
    r.position[1] = sy + dy;
    r.position[2] = sz;
    r.velocity[0] = v.x;
    r.velocity[1] = v.y;
    r.velocity[2] = -v.z;
    r.speed = Math.hypot(v.x, v.z);
    r.speed3 = Math.hypot(v.x, v.y, v.z);
    r.forward[0] = h.x;
    r.forward[1] = h.y;
    r.forward[2] = -h.z;
    r.up[0] = ux;
    r.up[1] = uy;
    r.up[2] = uz;
    r.heading = Math.atan2(-h.x, h.z);
    r.grounded = grounded;
    r.airTime = grounded ? 0 : c.AirTime;
    const lean = grounded ? clamp5(Math.atan2(r.speed * (c.carveYawRate || 0), 30) / (30 * DEG2), -1, 1) : 0;
    carve += (lean - carve) * (1 - Math.exp(-dt * 12));
    r.carve = Math.abs(carve) < 1e-3 ? 0 : carve;
    r.steer = c.steering || 0;
    r.fakie = !!c.RidingFakie;
    r.crouch = c.bodyCrouch || 0;
    r.braking = !!c.BrakeOn;
    r.landIn = grounded ? -1 : c.TimeToLanding;
    r.lap = lap + Math.round(wrap2.xBase / P);
    r.xTotal = sx + wrap2.xBase;
    if (lapRef == null) lapRef = r.xTotal;
    while (Math.abs(r.xTotal - lapRef) >= P) {
      const dir = Math.sign(r.xTotal - lapRef);
      lapRef += dir * P;
      laps += dir;
      emit3({ type: "lap", dir, laps });
    }
    r.agl = Math.max(0, r.position[1] - pictureFloor);
    r.state = c.movementState === "Grinding" ? "grind" : !grounded ? jet.flying || jet.on ? "fly" : "air" : r.speed3 < T2.idleSpeed && !sim2.driving ? "idle" : "ride";
    const j = frame2.jet;
    j.on = jet.on;
    j.thrust = jet.thrust;
    j.fuel = jet.fuel;
    j.pitch = jet.pitch;
    j.bank = jet.bank;
    j.flying = jet.flying;
    j.auto = jet.auto;
    j.boosting = jet.boosting;
    if (anim && anim.update) {
      animState.flying = jet.flying;
      animState.thrust = jet.thrust;
      animState.pitch = jet.pitch;
      animState.bank = jet.bank;
      animState.grounded = grounded;
      animState.speed = r.speed;
      animState.carve = r.carve;
      try {
        anim.update(dt, animState);
      } catch (e) {
        reportOnce("anim.update", e);
      }
    }
    if (rigRoot) {
      rigRoot.updateWorldMatrix(true, true);
      const out = r.bones;
      for (let i = 0; i < bones.length; i++) {
        const b = bones[i];
        if (!b) continue;
        const e = b.matrixWorld.elements, o = i * 16;
        for (let k = 0; k < 16; k++) out[o + k] = e[k];
        out[o + 12] += dx;
        out[o + 13] += dy;
      }
      const d = JOINT_INDEX.Deck * 16;
      for (let k = 0; k < 16; k++) r.board[k] = out[d + k];
    }
    const cam = st.camera;
    cam.updateMatrixWorld();
    const m = frame2.view.matrixWorld, ce = cam.matrixWorld.elements;
    for (let k = 0; k < 16; k++) m[k] = ce[k];
    m[12] += dx;
    m[13] += dy;
    frame2.view.fov = cam.fov;
    frame2.view.originX = r.position[0];
    if (sim2.generation !== poll.generation) {
      if (poll.own > 0) {
        poll.own--;
        if (poll.announce) emit3({ type: "respawn" });
      } else if (poll.generation !== 0) {
        emit3({ type: "respawn", unexpected: true });
        stats.respawns++;
      }
      poll.announce = false;
      poll.generation = sim2.generation;
    }
    for (let i = 0; i < queue.length; i++) frame2.events.push(queue[i]);
    queue.length = 0;
    return frame2;
  }
  let tStart = 0, offStart = null, offLoop = null;
  offStart = S.register(() => {
    tStart = performance.now();
  }, { id: "frostburn-start", rootId: root.id, phase: "start" });
  function loop(fn) {
    if (offLoop) offLoop();
    offLoop = S.register((state, dt) => {
      const t1 = performance.now();
      stats.simMs += (t1 - tStart - stats.simMs) * 0.05;
      if (ctx.ff) {
        update(typeof dt === "number" ? dt : 1 / 60);
        return;
      }
      try {
        fn(typeof dt === "number" ? dt : 1 / 60);
      } catch (e) {
        reportOnce("loop", e);
      }
      stats.ourMs += (performance.now() - t1 - stats.ourMs) * 0.05;
    }, { id: "frostburn", rootId: root.id, phase: "finish" });
    return offLoop;
  }
  const toHeadingQ = (heading) => new Q(-Math.sin(heading), 0, Math.cos(heading));
  function teleport(x, y, z, heading = frame2.rider.heading, opts = {}) {
    const gx = wrapX(x);
    z = clamp5(z, -T2.zLimit + 2, T2.zLimit - 2);
    const gy = terrain.surface(gx, z);
    const air = opts.air ?? (y != null && y > gy + 1.5);
    carve = 0;
    safe.clock = 0;
    poll.own = 1;
    stats.teleports++;
    lapRef = null;
    if (!air) {
      window.dispatchEvent(new CustomEvent("skate-teleport", { detail: { x: gx, y: gy + Y0 + RIDER_ORIGIN + 0.25, z, yawDeg: heading / DEG2, fb: true } }));
    } else {
      const vel = opts.velocity || [0, 0, 0];
      const height = clamp5(y ?? gy + 0.6, gy + 0.05, R - (opts.rawY ? 0.1 : 6));
      ctx.sim.placeAt(new Q(gx, height + Y0, -z), toHeadingQ(heading), new Q(vel[0], vel[1], -vel[2]));
    }
    jet.flying = !!opts.flying;
    jet.flare = false;
  }
  function dropIn(opts = {}) {
    const sp = spawnOf(world), gy = world.height(sp.x, sp.z);
    const y = opts.height != null ? gy + opts.height : sp.y ?? gy + (sp.dropHeight ?? 90);
    jet.fuel = 1;
    teleport(sp.x, y, sp.z, opts.heading ?? sp.heading, { air: true, flying: true, velocity: opts.velocity || [0, -3, 0] });
    return { x: sp.x, y, z: sp.z, heading: sp.heading };
  }
  function respawn() {
    poll.announce = true;
    if (safe.has) teleport(safe.x, null, safe.z, safe.heading);
    else {
      const sp = spawnOf(world);
      teleport(sp.x, null, sp.z, sp.heading);
    }
  }
  function resetToSpawn() {
    safe.has = false;
    safe.clock = 0;
    poll.announce = true;
    jet.fuel = 1;
    jet.flying = false;
    jet.flare = false;
    jet.shiftWas = false;
    jet.groundTime = 0;
    jet.crossHold = 0;
    jet.crossLatch = false;
    jet.flights = 0;
    jet.flightTime = 0;
    const sp = spawnOf(world);
    const gy = world.height(sp.x, sp.z);
    teleport(sp.x, null, sp.z, sp.heading);
    try {
      if (ctx.ctrl?.body) {
        ctx.ctrl.body.linearVelocity = new Q(0, 0, 0);
      }
    } catch {}
    frame2.rider.position[0] = sp.x;
    frame2.rider.position[1] = gy;
    frame2.rider.position[2] = sp.z;
    frame2.rider.velocity[0] = 0;
    frame2.rider.velocity[1] = 0;
    frame2.rider.velocity[2] = 0;
    frame2.rider.speed = 0;
    frame2.jet.fuel = 1;
    frame2.jet.on = false;
    frame2.jet.thrust = 0;
  }
  function setControl(enabled, opts = {}) {
    ctx.control = !!enabled;
    ctx.frozen = !enabled && !!opts.freeze;
    try {
      app.D(!enabled, "frostburn");
    } catch (e) {
      reportOnce("setControl", e);
    }
  }
  const key2 = (type, code2) => window.dispatchEvent(new KeyboardEvent(type, { code: code2, key: code2.startsWith("Key") ? code2.slice(3).toLowerCase() : code2, bubbles: true, cancelable: true }));
  const input = {
    down: (code2) => key2("keydown", code2),
    up: (code2) => key2("keyup", code2),
    press: (code2, ms = 80) => {
      key2("keydown", code2);
      return new Promise((res) => setTimeout(() => {
        key2("keyup", code2);
        res();
      }, ms));
    },
    held: (code2) => !!(ctx.sim.input && ctx.sim.input.down.has(code2))
  };
  const debug2 = {
    ctx,
    log: log3,
    jet,
    feel,
    wrap: wrap2,
    terrain,
    safe,
    poll,
    lip,
    zones,
    /** Runs their frame loop faster than real time (tests): `seconds` of sim at 60 Hz, our drawing skipped. */
    async fastForward(seconds, { chunk = 240, each = null } = {}) {
      const n = Math.round(seconds * 60);
      S.stop();
      ctx.ff = true;
      let t = performance.now();
      try {
        for (let i = 0; i < n; i++) {
          t += 1e3 / 60;
          S.step(t);
          if (each) each(i);
          if (i % chunk === chunk - 1) await new Promise((res) => setTimeout(res, 0));
        }
      } finally {
        ctx.ff = false;
        const now = performance.now();
        if (S.loopState) S.loopState.lastTime = now;
        for (const r of S.roots.values()) if ("lastTickTime" in r) r.lastTickTime = now;
        S.start();
      }
    }
  };
  let disposed = false;
  const sim = {
    update,
    loop,
    frame: frame2,
    teleport,
    dropIn,
    respawn,
    resetToSpawn,
    setControl,
    setJetHold: (on) => {
      jet.hold = !!on;
    },
    setFuel: (v) => {
      jet.fuel = clamp5(v, 0, 1);
    },
    addFuel: (dv) => {
      jet.fuel = clamp5(jet.fuel + dv, 0, 1);
    },
    /** Where the camera looks, relative to the board: W + jetpack flies along it. pitch rad (+ up), steer -1..1, active, heading rad (the camera's own heading, same convention as rider.heading), strafe: A/D slide sideways (the mouse has the view). */
    setAim: (pitch, steer, active, heading = null, strafe = false) => {
      const a = jet.aim;
      a.pitch = pitch;
      a.steer = steer;
      a.active = !!active;
      a.heading = heading;
      a.strafe = !!strafe;
    },
    /** Trunks that stop the rider: [{ x, z, radius, height, kind }] (props.colliders); kinds in tuning.solidKinds. */
    setSolids: (list) => solids.set((list || []).filter((s) => T2.solidKinds.includes(s.kind))),
    solids,
    input,
    tuning: T2,
    original: ORIGINAL,
    stats,
    debug: debug2,
    get ridable() {
      return mayDrive(ctx) && ctx.control;
    },
    spawn: () => spawnOf(world),
    setAudio: () => setAudioLevels(ctx, T2),
    dispose() {
      if (disposed) return;
      disposed = true;
      offLoop && offLoop();
      offStart && offStart();
      offScore && offScore();
      feel.uninstall();
      wrap2.uninstall && wrap2.uninstall();
      delete ctx.sim.fixedUpdate;
      delete ctx.ctrl.leaveGround;
      delete ctx.ctrl.spinKeyRate;
      delete ctx.ctrl.lineUpInAir;
    }
  };
  signal?.addEventListener("abort", () => sim.dispose(), { once: true });
  await untilRidable(ctx, 8e3, signal);
  signal?.throwIfAborted();
  await warmFacets(ctx, signal);
  signal?.throwIfAborted();
  poll.generation = ctx.sim.generation;
  poll.pops = ctx.ctrl.PopCount;
  poll.landings = ctx.ctrl.LandingCount;
  poll.state = ctx.ctrl.movementState;
  return sim;
}

// src/world/index.js
init_space();

// src/world/terrain.js
init_space();

// src/world/noise.js
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 1831565813 >>> 0;
    let t = a;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
var perm = new Uint8Array(512);
{
  const r = mulberry32(991323);
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    const t = p[i];
    p[i] = p[j];
    p[j] = t;
  }
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
}
var GX = new Float64Array(16);
var GY = new Float64Array(16);
for (let i = 0; i < 16; i++) {
  GX[i] = Math.cos((i + 0.5) * Math.PI / 8);
  GY[i] = Math.sin((i + 0.5) * Math.PI / 8);
}
function pnoise(x, y, nx, seed = 0) {
  let ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix, fy = y - iy;
  ix %= nx;
  if (ix < 0) ix += nx;
  const ix1 = ix + 1 === nx ? 0 : ix + 1;
  const y0 = iy + seed * 17 & 255, y1 = y0 + 1 & 255;
  const a = perm[ix & 255] + seed, b = perm[ix1 & 255] + seed;
  const h00 = perm[perm[a & 255] + y0 & 255] & 15, h10 = perm[perm[b & 255] + y0 & 255] & 15;
  const h01 = perm[perm[a & 255] + y1 & 255] & 15, h11 = perm[perm[b & 255] + y1 & 255] & 15;
  const u = fx * fx * fx * (fx * (fx * 6 - 15) + 10), v = fy * fy * fy * (fy * (fy * 6 - 15) + 10);
  const n00 = GX[h00] * fx + GY[h00] * fy, n10 = GX[h10] * (fx - 1) + GY[h10] * fy;
  const n01 = GX[h01] * fx + GY[h01] * (fy - 1), n11 = GX[h11] * (fx - 1) + GY[h11] * (fy - 1);
  const a0 = n00 + (n10 - n00) * u, a1 = n01 + (n11 - n01) * u;
  return (a0 + (a1 - a0) * v) * 1.5;
}
function hash2(i, j, seed = 0) {
  let h = Math.imul(i | 0, 668265261) ^ Math.imul(j | 0, 374761393) ^ Math.imul(seed | 0, 2654435761);
  h = Math.imul(h ^ h >>> 15, 2246822507);
  h = Math.imul(h ^ h >>> 13, 3266489909);
  return ((h ^ h >>> 16) >>> 0) / 4294967296;
}
var clamp012 = (t) => t < 0 ? 0 : t > 1 ? 1 : t;
var smooth2 = (a, b, x) => {
  const t = clamp012((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
var smin = (a, b, k) => {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.min(a, b) - h * h * k * 0.25;
};
var smax = (a, b, k) => {
  const h = Math.max(k - Math.abs(a - b), 0) / k;
  return Math.max(a, b) + h * h * k * 0.25;
};

// src/world/shapes.js
init_space();
function catmull(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}
var APRON = 18;
function makeRidge(spec) {
  const src = spec.pts, step2 = spec.step || 3, n0 = src.length;
  const X2 = [], Z2 = [], H = [], WA = [], WB = [];
  for (let i = 0; i < n0 - 1; i++) {
    const a = src[Math.max(0, i - 1)], b = src[i], c = src[i + 1], d = src[Math.min(n0 - 1, i + 2)];
    const len2 = Math.hypot(c[0] - b[0], c[1] - b[1]), m = Math.max(1, Math.round(len2 / step2));
    for (let k = 0; k < m; k++) {
      const t = k / m;
      X2.push(catmull(a[0], b[0], c[0], d[0], t));
      Z2.push(catmull(a[1], b[1], c[1], d[1], t));
      const e = t * t * (3 - 2 * t);
      H.push(b[2] + (c[2] - b[2]) * e);
      WA.push(b[3] + (c[3] - b[3]) * e);
      WB.push(b[4] + (c[4] - b[4]) * e);
    }
  }
  const last = src[n0 - 1];
  X2.push(last[0]);
  Z2.push(last[1]);
  H.push(last[2]);
  WA.push(last[3]);
  WB.push(last[4]);
  const n = X2.length, tri2 = spec.profile === "tri", round2 = spec.profile === "round";
  const sa = spec.slopeA || 0.55, sb = spec.slopeB || 0.55, plateau = spec.plateau || 0, rr2 = spec.round ?? 1.5;
  let reach2 = 0, x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (let i = 0; i < n; i++) {
    const w = tri2 ? (H[i] + APRON) / Math.min(sa, sb) + 4 : Math.max(WA[i], WB[i]) + plateau;
    if (w > reach2) reach2 = w;
    x0 = Math.min(x0, X2[i]);
    x1 = Math.max(x1, X2[i]);
    z0 = Math.min(z0, Z2[i]);
    z1 = Math.max(z1, Z2[i]);
  }
  x0 -= reach2;
  x1 += reach2;
  z0 -= reach2;
  z1 += reach2;
  const ox = (x0 + x1) / 2;
  const CELL2 = 16, gx = Math.ceil((x1 - x0) / CELL2), gz = Math.ceil((z1 - z0) / CELL2);
  const lo = new Int16Array(gx * gz).fill(-1), hi = new Int16Array(gx * gz).fill(-1);
  for (let j = 0; j < gz; j++) for (let i = 0; i < gx; i++) {
    const px2 = x0 + (i + 0.5) * CELL2, pz2 = z0 + (j + 0.5) * CELL2;
    let best = Infinity;
    const ds = new Float64Array(n - 1);
    for (let s = 0; s < n - 1; s++) {
      const dx = X2[s + 1] - X2[s], dz = Z2[s + 1] - Z2[s];
      let t = ((px2 - X2[s]) * dx + (pz2 - Z2[s]) * dz) / (dx * dx + dz * dz);
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      ds[s] = Math.hypot(px2 - X2[s] - dx * t, pz2 - Z2[s] - dz * t);
      if (ds[s] < best) best = ds[s];
    }
    if (best > reach2 + CELL2) continue;
    let a = -1, b = -1;
    if (tri2) {
      const smn = Math.min(sa, sb), smx = Math.max(sa, sb), slack = CELL2 * 0.72;
      let floor2 = -APRON;
      for (let s = 0; s < n - 1; s++) {
        const v = Math.min(H[s], H[s + 1]) - smx * (ds[s] + slack);
        if (v > floor2) floor2 = v;
      }
      for (let s = 0; s < n - 1; s++) {
        const ub = Math.max(H[s], H[s + 1]) - smn * Math.max(0, ds[s] - slack - plateau - rr2);
        if (ub >= floor2) {
          if (a < 0) a = s;
          b = s;
        }
      }
    } else {
      for (let s = 0; s < n - 1; s++) if (ds[s] <= best + CELL2 * 1.5) {
        if (a < 0) a = s;
        b = s;
      }
    }
    lo[j * gx + i] = a;
    hi[j * gx + i] = b;
  }
  const ridge = {
    spec,
    n,
    X: X2,
    Z: Z2,
    H,
    /** Height contribution at (x, z). Also leaves ridge.side (+1 A / -1 B), ridge.dist, ridge.crest. */
    side: 0,
    dist: 0,
    crest: 0,
    raw: -99,
    eval(x, z) {
      const lx = ox + wrapX(x - ox);
      ridge.raw = -99;
      if (lx < x0 || lx >= x1 || z < z0 || z >= z1) return 0;
      const c = Math.floor((z - z0) / CELL2) * gx + Math.floor((lx - x0) / CELL2);
      const a = lo[c];
      if (a < 0) return 0;
      const b = hi[c];
      if (tri2) {
        let best = -99;
        for (let s = a; s <= b; s++) {
          const dx2 = X2[s + 1] - X2[s], dz2 = Z2[s + 1] - Z2[s], l2 = dx2 * dx2 + dz2 * dz2;
          let t = ((lx - X2[s]) * dx2 + (z - Z2[s]) * dz2) / l2;
          const clamped = t <= 0 || t >= 1;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const ex = lx - X2[s] - dx2 * t, ez = z - Z2[s] - dz2 * t, d2 = Math.sqrt(ex * ex + ez * ez);
          const cross4 = dx2 * (z - Z2[s]) - dz2 * (lx - X2[s]);
          const wA2 = clamped ? d2 > 1e-6 ? 0.5 + 0.5 * cross4 / (d2 * Math.sqrt(l2)) : 0.5 : cross4 >= 0 ? 1 : 0;
          let e2 = d2 - plateau;
          if (e2 < 0) e2 = 0;
          e2 = Math.sqrt(e2 * e2 + rr2 * rr2) - rr2;
          const v = H[s] + (H[s + 1] - H[s]) * t - e2 * (sb + (sa - sb) * wA2);
          if (v > best) best = v;
        }
        ridge.raw = best;
        return best <= -1 ? 0 : best >= 1 ? best : 0.25 * (best + 1) * (best + 1);
      }
      let bd = Infinity, bs = a, bt = 0;
      for (let s = a; s <= b; s++) {
        const dx2 = X2[s + 1] - X2[s], dz2 = Z2[s + 1] - Z2[s];
        let t = ((lx - X2[s]) * dx2 + (z - Z2[s]) * dz2) / (dx2 * dx2 + dz2 * dz2);
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const ex = lx - X2[s] - dx2 * t, ez = z - Z2[s] - dz2 * t, d2 = ex * ex + ez * ez;
        if (d2 < bd) {
          bd = d2;
          bs = s;
          bt = t;
        }
      }
      const dx = X2[bs + 1] - X2[bs], dz = Z2[bs + 1] - Z2[bs];
      const cross3 = dx * (z - Z2[bs]) - dz * (lx - X2[bs]);
      const h = H[bs] + (H[bs + 1] - H[bs]) * bt;
      const d = Math.sqrt(bd);
      let wA = cross3 >= 0 ? 1 : 0;
      if (bs === 0 && bt === 0 || bs === n - 2 && bt === 1) wA = d > 1e-6 ? 0.5 + 0.5 * cross3 / (d * Math.sqrt(dx * dx + dz * dz)) : 0.5;
      ridge.side = cross3 >= 0 ? 1 : -1;
      ridge.dist = d;
      ridge.crest = h;
      let e = d - plateau;
      if (e < 0) e = 0;
      e = Math.sqrt(e * e + rr2 * rr2) - rr2;
      if (tri2) {
        const v = h - e * (sb + (sa - sb) * wA);
        return v <= -1 ? 0 : v >= 1 ? v : 0.25 * (v + 1) * (v + 1);
      }
      const wa = WA[bs] + (WA[bs + 1] - WA[bs]) * bt, wb = WB[bs] + (WB[bs + 1] - WB[bs]) * bt;
      const u = e / (wb + (wa - wb) * wA);
      if (u >= 1) return 0;
      if (round2) {
        const q = 1 - u * u;
        return h * q * q;
      }
      return h * (1 - 1.5 * u + 0.5 * u * u * u);
    }
  };
  return ridge;
}
function makeBump({ x, z, amp, rx, rz, rot = 0, pow: pow5 = 2 }) {
  const c = Math.cos(rot), s = Math.sin(rot), reach2 = Math.max(rx, rz);
  return (px2, pz2) => {
    const dx = wrapX(px2 - x), dz = pz2 - z;
    if (dx > reach2 || dx < -reach2 || dz > reach2 || dz < -reach2) return 0;
    const u = (dx * c + dz * s) / rx, v = (-dx * s + dz * c) / rz, r22 = u * u + v * v;
    if (r22 >= 1) return 0;
    const q = 1 - r22;
    return amp * (pow5 === 2 ? q * q : pow5 === 3 ? q * q * q : Math.pow(q, pow5));
  };
}
function ellipseMask(px2, pz2, x, z, rx, rz, inner = 0.6) {
  const dx = wrapX(px2 - x) / rx, dz = (pz2 - z) / rz, r = Math.sqrt(dx * dx + dz * dz);
  return 1 - smooth2(inner, 1, r);
}

// src/world/spine.js
init_space();

// src/world/layout.js
var layout_exports = {};
__export(layout_exports, {
  BARCHAN_FIELDS: () => BARCHAN_FIELDS,
  BUMPS: () => BUMPS,
  COMBS: () => COMBS,
  CROWN: () => CROWN,
  ENDS: () => ENDS,
  FLOOR: () => FLOOR,
  FLUME: () => FLUME,
  LAKE: () => LAKE,
  LONGBACK: () => LONGBACK,
  MIN_H: () => MIN_H,
  OASES: () => OASES,
  OUTCROPS: () => OUTCROPS,
  PONDS: () => PONDS,
  SANDBACK: () => SANDBACK,
  SHARD_SITES: () => SHARD_SITES,
  STAR: () => STAR,
  WHOOPS: () => WHOOPS,
  WIND: () => WIND
});
var FLOOR = 5;
var MIN_H = 2.2;
var WIND = 0;
var LONGBACK = {
  profile: "alp",
  plateau: 6,
  round: 4,
  //      x     z    h   west east
  pts: [
    [-186, 262, 0, 62, 62],
    [-196, 215, 20, 76, 68],
    [-203, 150, 38, 102, 94],
    [-204, 85, 44, 112, 103],
    [-196, 20, 37, 102, 92],
    [-182, -40, 24, 82, 72],
    [-170, -92, 0, 58, 52]
  ]
};
var CROWN = { x: 182, z: 40, radius: 58, height: 44, armLen: 78, outer: 92, inner: 90 };
var BUMPS = [
  // snow hills
  [78, -92, 15, 58, 74, 15],
  // Dawn Knoll, between the Spine prow and the lake
  [-236, -165, 13, 62, 84, -10],
  // West Knoll
  [226, -122, 12, 56, 66, 20],
  // Lake Knoll
  [-96, 246, 9, 52, 40, 0],
  // back-door hills behind the Spine
  [112, 240, 10, 56, 42, 0],
  [96, 62, 9, 56, 60, 0],
  // the saddle between the Spine and the Crown
  [20, -204, 10, 46, 58, -10],
  // Low Roll, east of the run-out
  [-212, -252, 8, 54, 34, 0],
  // a last rise before the dawn cliffs
  [262, -262, 7, 60, 30, 0],
  // valleys (negative): keep the low ground low so the flats read as flats
  [-116, 30, -7, 34, 250, 3],
  // west valley
  [104, -150, -7, 60, 110, -12],
  // east valley, dawn side
  [-70, -212, -9, 120, 64, 0],
  // Dawn Flats: the Spine's run-out
  [20, 276, -6, 240, 40, 0],
  // the pass behind the Spine
  [-256, 0, -3.5, 46, 330, 0],
  // thaw bands sit low
  [256, 0, -3.5, 46, 330, 0],
  // desert swells
  [-330, -120, 7, 70, 90, 20],
  [455, 150, 8, 70, 120, -8],
  [300, 80, 6, 50, 90, 0],
  [-470, 230, 7, 80, 50, 0],
  [-380, -262, 7, 70, 30, 0],
  [440, -250, 8, 80, 34, 6],
  [-500, -180, -6, 90, 80, 0]
  // the main oasis sits in a broad sink
];
var LAKE = { name: "Glasswater", x: 150, z: -190, rx: 64, rz: 40, rot: -0.2, level: 5.6 };
var WHOOPS = { x: -138, z: -202, rx: 58, rz: 56, amp: 1.5, lambda: 27 };
var FLUME = {
  halfWidth: 12.5,
  depth: 4.8,
  berm: 14,
  colZ: 186,
  endZ: -124,
  endFloor: 8.6,
  back: 21,
  flat: 26,
  shoulder: 0.012,
  axis: [[319, -122], [186, -122], [120, -114], [60, -111], [0, -108], [-60, -107], [-130, -104]],
  front: [[26, 9.5], [112, 9.5], [150, 5.5], [250, 5.5], [282, 2.5], [310, 2.5], [334, 9], [400, 9]],
  meander: { amp: 9.5, lambda: 112, phase: 0.4 }
};
var PONDS = [[-262, 108, 11], [-251, -72, 13], [-259, -228, 10], [257, 152, 12], [264, -78, 10], [250, -214, 12]];
var STAR = {
  name: "Sirocco Star",
  x: -430,
  z: 72,
  height: 50,
  swirl: 0.6,
  //        angleDeg from +z toward +x, length, steepSide (+1 = A)
  arms: [[14, 172, 1], [108, 150, -1], [192, 182, -1], [284, 156, 1]],
  steep: 0.62,
  gentle: 0.44
};
var SANDBACK = {
  profile: "tri",
  slopeA: 0.42,
  slopeB: 0.58,
  plateau: 1,
  round: 3,
  pts: [[380, -30, 0, 0, 0], [388, 30, 22, 0, 0], [398, 105, 38, 0, 0], [396, 175, 30, 0, 0], [384, 240, 0, 0, 0]]
};
var OASES = [
  { name: "Mirage Well", x: 478, z: -122, pool: 15, hollow: 52, main: true },
  { name: "Dawn Well", x: -372, z: -206, pool: 11, hollow: 44 },
  { name: "Lantern Pool", x: 314, z: 228, pool: 12, hollow: 42 }
];
var BARCHAN_FIELDS = [
  { x: 372, z: -182, rx: 112, rz: 84, pan: 7.2, seed: 7 },
  { x: -452, z: -128, rx: 78, rz: 74, pan: 7.6, seed: 1 }
];
var COMBS = [[452, 120, 86, 150], [318, 70, 60, 110], [-330, 205, 80, 70], [-545, 215, 70, 70]];
var OUTCROPS = [
  { name: "The Gate", x: 300, z: -52, r: 20, h: 9, gap: 26, rot: 0.35, arch: { span: 22, height: 13 } },
  { name: "Dusk Arch", x: -338, z: 232, r: 18, h: 8, gap: 24, rot: -0.5, arch: { span: 20, height: 12 } },
  { name: "Red Teeth", x: -305, z: -28, r: 17, h: 10, gap: 0, rot: 0 },
  { name: "Needle Rocks", x: 440, z: 262, r: 15, h: 8, gap: 0, rot: 0 }
];
var SHARD_SITES = [[176, -146, 16, 9], [106, -214, 14, 8], [-176, -150, 15, 8], [-120, -246, 13, 7], [40, -236, 12, 6], [-28, 252, 12, 6], [206, 196, 13, 7], [-232, 30, 10, 5]];
var ENDS = {
  // the dawn cliffs were 49 m when they framed the sun wall; lower now so the window behind them shows as much sky as the dusk one
  dawn: { bank0: 46, bank1: 26, bankH: 8.4, cliffRun: 10.5, cliffH: 30, lip: 3 },
  dusk: { bank0: 46, bank1: 26, bankH: 8.4, cliffRun: 8.5, cliffH: 26, lip: 3 },
  base: 6.5
};

// src/world/spine.js
var RAD = Math.PI / 180;
var WAY = [[330, 15], [290, 14], [235, 12], [172, 8], [120, 3], [60, -10], [0, -27], [-60, -46], [-113, -62], [-170, -77], [-240, -90], [-290, -96]];
var SUMMIT_Z = 164;
var Z_HI = 300;
var Z_LO = -250;
var DZ = 0.5;
var NZT = Math.round((Z_HI - Z_LO) / DZ) + 1;
var CX = new Float64Array(NZT);
var TXs = new Float64Array(NZT);
var TZs = new Float64Array(NZT);
var SS = new Float64Array(NZT);
function catmull2(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return 0.5 * (2 * p1 + (-p0 + p2) * t + (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 + (-p0 + 3 * p1 - 3 * p2 + p3) * t3);
}
function wayX(z) {
  let i = 1;
  while (i < WAY.length - 2 && z < WAY[i + 1][0]) i++;
  const t = (z - WAY[i][0]) / (WAY[i + 1][0] - WAY[i][0]);
  return catmull2(WAY[i - 1][1], WAY[i][1], WAY[i + 1][1], WAY[Math.min(i + 2, WAY.length - 1)][1], clamp012(t));
}
{
  for (let i = 0; i < NZT; i++) CX[i] = wayX(Z_HI - i * DZ);
  for (let pass2 = 0; pass2 < 40; pass2++) {
    let prev = CX[0];
    for (let i = 1; i < NZT - 1; i++) {
      const c = CX[i];
      CX[i] = (prev + 2 * c + CX[i + 1]) / 4;
      prev = c;
    }
  }
  for (let i = 0; i < NZT; i++) {
    const a = CX[Math.max(0, i - 1)], b = CX[Math.min(NZT - 1, i + 1)];
    const dxdz = (a - b) / ((Math.min(NZT - 1, i + 1) - Math.max(0, i - 1)) * DZ);
    const il = 1 / Math.sqrt(1 + dxdz * dxdz);
    TXs[i] = -dxdz * il;
    TZs[i] = -il;
  }
  const i0 = Math.round((Z_HI - SUMMIT_Z) / DZ);
  SS[i0] = 0;
  for (let i = i0 + 1; i < NZT; i++) SS[i] = SS[i - 1] + Math.hypot(CX[i] - CX[i - 1], DZ);
  for (let i = i0 - 1; i >= 0; i--) SS[i] = SS[i + 1] - Math.hypot(CX[i] - CX[i + 1], DZ);
}
var S_MIN = -140;
var S_MAX = 460;
var DS = 0.25;
var NS = Math.round((S_MAX - S_MIN) / DS) + 1;
var FK = new Float64Array(NS);
var FS = new Float64Array(NS);
var WP = new Float32Array(NS);
var WFL = new Float32Array(NS);
var WFR = new Float32Array(NS);
var LANE0 = new Float32Array(NS);
var FADE = new Float32Array(NS);
var idx = (s) => (s - S_MIN) / DS;
var BACK_FOOT = 7.5;
var marks = { kickers: [], windLip: null, face: null, sEnd: 0, sBack: 0 };
function build() {
  const knots = [[0, 0]];
  let s = 0, cur = 0;
  const to = (len2, deg) => {
    s += len2;
    cur = deg;
    knots.push([s, deg]);
    return s;
  };
  const hold = (len2) => to(len2, cur);
  to(10, 33);
  marks.face = { s0: s };
  hold(9);
  marks.face.s1 = s;
  to(15, 6.5);
  hold(40);
  to(6, 5);
  hold(4);
  const kicker = (o) => {
    const k = { name: o.name, sIn: s };
    to(o.trans, -o.kick);
    hold(o.lip);
    k.sLip = s;
    to(1, o.table);
    hold(o.tableLen);
    k.sKnuckle = s;
    to(o.knuckle, o.landing);
    k.sLand0 = s;
    hold(o.landLen);
    k.sLand1 = s;
    if (o.out) {
      to(o.out, o.exit);
      hold(o.run);
    }
    k.sOut = s;
    marks.kickers.push(k);
  };
  kicker({ name: "First Step", trans: 6.5, kick: 9, lip: 2.5, table: 13, tableLen: 1.5, knuckle: 3, landing: 22, landLen: 11.5, out: 9, exit: 6, run: 22 });
  kicker({ name: "The Table", trans: 7, kick: 11, lip: 2.5, table: 13, tableLen: 2, knuckle: 3, landing: 23, landLen: 13.5, out: 9, exit: 6, run: 22 });
  kicker({ name: "Long Shot", trans: 7, kick: 12.5, lip: 2.5, table: 13, tableLen: 2.2, knuckle: 3, landing: 27, landLen: 36 });
  const w = { name: "The Wind-Lip", sIn: s - 4 };
  to(13, -41);
  hold(2.4);
  w.sLip = s;
  to(1.2, 34);
  w.sLand0 = s;
  hold(12.5);
  w.sLand1 = s;
  to(22, 2);
  w.sOut = s;
  to(26, 0);
  marks.windLip = w;
  marks.sEnd = s;
  return knots;
}
{
  const knots = build();
  const i0 = Math.round(idx(0));
  let k = 0;
  const slopeAt = (s) => {
    while (k < knots.length - 2 && s > knots[k + 1][0]) k++;
    if (s >= knots[knots.length - 1][0]) return knots[knots.length - 1][1];
    const a = knots[k], b = knots[k + 1];
    return a[1] + (b[1] - a[1]) * ((s - a[0]) / (b[0] - a[0]));
  };
  const drop = new Float64Array(NS);
  for (let i = i0 + 1; i < NS; i++) drop[i] = drop[i - 1] + Math.tan(slopeAt(S_MIN + (i - 0.5) * DS) * RAD) * DS;
  const H0 = FLOOR + drop[NS - 1];
  marks.summit = H0;
  for (let i = i0; i < NS; i++) FK[i] = H0 - drop[i];
  const BACK3 = 34;
  const steepLen = (H0 - BACK_FOOT - 8 * Math.tan(BACK3 * 0.5 * RAD) - 28 * Math.tan((BACK3 * 0.5 + 1) * RAD)) / Math.tan(BACK3 * RAD);
  const back = [[0, 0], [8, BACK3], [8 + steepLen, BACK3], [8 + steepLen + 28, 2], [8 + steepLen + 40, 0]];
  let h = H0;
  k = 0;
  const backSlope = (d) => {
    while (k < back.length - 2 && d > back[k + 1][0]) k++;
    if (d >= back[back.length - 1][0]) return 0;
    const a = back[k], b = back[k + 1];
    return a[1] + (b[1] - a[1]) * ((d - a[0]) / (b[0] - a[0]));
  };
  for (let i = i0 - 1; i >= 0; i--) {
    h -= Math.tan(backSlope((i0 - i - 0.5) * DS) * RAD) * DS;
    FK[i] = h;
  }
  marks.sBack = -(8 + steepLen + 40);
  marks.backFoot = FK[0];
  FS.set(FK);
  const hermite = (sa, sb) => {
    const ia = Math.round(idx(sa)), ib = Math.round(idx(sb)), L2 = (ib - ia) * DS;
    const ha = FK[ia], hb = FK[ib];
    const ma = (FK[ia + 1] - FK[ia - 1]) / (2 * DS) * L2, mb = (FK[ib + 1] - FK[ib - 1]) / (2 * DS) * L2;
    for (let i = ia; i <= ib; i++) {
      const t = (i - ia) / (ib - ia), t2 = t * t, t3 = t2 * t;
      FS[i] = (2 * t3 - 3 * t2 + 1) * ha + (t3 - 2 * t2 + t) * ma + (-2 * t3 + 3 * t2) * hb + (t3 - t2) * mb;
    }
  };
  for (const kk of marks.kickers.slice(0, 2)) hermite(kk.sIn - 2, kk.sLand1 + 11);
  hermite(marks.kickers[2].sIn - 2, marks.kickers[2].sLand0 + 4);
  hermite(marks.windLip.sIn - 6, marks.windLip.sOut + 2);
  const sLip = marks.windLip.sLip;
  for (let i = 0; i < NS; i++) {
    const s = S_MIN + i * DS;
    const top = Math.max(FS[i] - FLOOR, 0);
    let wp = 9 + 13 * smooth2(6, 60, s) - 8 * smooth2(sLip - 70, sLip, s);
    if (s < 0) wp = 9 - 2 * smooth2(0, -60, s);
    WP[i] = wp;
    const wob = Math.sin(s * 0.021 + 1.3) * 0.12 + Math.sin(s * 0.047) * 0.06;
    const backW = 1 + 0.5 * smooth2(12, -30, s);
    WFL[i] = Math.max(26, top * 2.18 * (1 + wob) * backW);
    WFR[i] = Math.max(26, top * 2.05 * (1 - wob * 0.8) * backW);
    LANE0[i] = Math.max(6, wp - 10);
    FADE[i] = (1 - smooth2(marks.sEnd - 28, marks.sEnd + 40, s)) * smooth2(marks.sBack - 20, marks.sBack + 6, s);
  }
}
var tab = (A2, f) => {
  if (f <= 0) return A2[0];
  if (f >= NS - 1) return A2[NS - 1];
  const i = Math.floor(f), t = f - i;
  return A2[i] + (A2[i + 1] - A2[i]) * t;
};
var crestBypass = (s) => tab(FS, idx(s));
var laneHalfWidth = (s) => tab(LANE0, idx(s));
function pointAt(s, out = {}) {
  let lo = 0, hi = NZT - 1;
  if (s <= SS[0]) lo = hi = 0;
  else if (s >= SS[NZT - 1]) lo = hi = NZT - 1;
  while (hi - lo > 1) {
    const m = lo + hi >> 1;
    if (SS[m] <= s) lo = m;
    else hi = m;
  }
  const t = hi === lo ? 0 : (s - SS[lo]) / (SS[hi] - SS[lo]);
  out.x = CX[lo] + (CX[hi] - CX[lo]) * t;
  out.z = Z_HI - (lo + t) * DZ;
  out.tx = TXs[lo] + (TXs[hi] - TXs[lo]) * t;
  out.tz = TZs[lo] + (TZs[hi] - TZs[lo]) * t;
  return out;
}
var spineS = 0;
var spineD = 0;
var spineCover = 0;
function ridgeCoords(x, z) {
  const f = (Z_HI - z) / DZ;
  if (f < 0 || f > NZT - 1) return false;
  const i = Math.min(NZT - 2, Math.floor(f)), t = f - i;
  const cx = CX[i] + (CX[i + 1] - CX[i]) * t;
  const tx = TXs[i] + (TXs[i + 1] - TXs[i]) * t, tz = TZs[i] + (TZs[i + 1] - TZs[i]) * t;
  const e = wrapX(x - cx);
  spineS = SS[i] + (SS[i + 1] - SS[i]) * t + e * tx;
  spineD = e * -tz;
  return true;
}
function spineHeight(x, z) {
  spineCover = 0;
  if (!ridgeCoords(x, z)) return 0;
  const s = spineS, d = spineD, ad = Math.abs(d);
  if (ad > 190 || s < S_MIN || s > S_MAX) return 0;
  const f = idx(s);
  const fade = tab(FADE, f);
  if (fade <= 0) return 0;
  const fs = tab(FS, f), wp = tab(WP, f), lane0 = tab(LANE0, f);
  const sl = marks.windLip.sLip;
  const lane = 1 - smooth2(lane0, lane0 + 13 + 9 * smooth2(sl - 40, sl - 12, s) * (1 - smooth2(sl + 14, sl + 40, s)), ad);
  const rb = ad / wp, fb = idx(s + 2.5 * rb * rb);
  const fk = tab(FK, fb), fsb = tab(FS, fb);
  const top = fs + (fk - fsb) * lane - FLOOR;
  const dish = 0.9 * smooth2(10, 50, s) * (1 - smooth2(marks.windLip.sLip - 50, marks.windLip.sLip - 10, s));
  const wf = d < 0 ? tab(WFL, f) : tab(WFR, f);
  const r = ad / wp;
  const inner = top + dish * r * r;
  const u = (ad - wp) / wf;
  let flank;
  if (u >= 1) flank = 0;
  else if (u > 0) {
    const rib = 1 + 0.07 * Math.sin(s * 0.118 + (d < 0 ? 0 : 2.1) + 1.3 * Math.sin(s * 0.031)) * 4 * u * (1 - u);
    flank = (top + dish) * (1 - 1.5 * u + 0.5 * u * u * u) * rib;
  } else flank = (top + dish) * (1 - 1.5 * u);
  const h = u >= 1 ? 0 : smin(inner, flank, 3.5);
  spineCover = fade * (1 - smooth2(0.02, 0.8, u));
  return (Math.max(h, 0) + FLOOR * (1 - smooth2(0.3, 1, u))) * fade;
}

// src/world/terrain.js
var TAU = Math.PI * 2;
var DEG3 = Math.PI / 180;
var { FLOOR: FLOOR2, MIN_H: MIN_H2 } = layout_exports;
function borderShift(x, z) {
  return 30 * pnoise(x / P * 8, z / 120, 8, 21) + 12 * pnoise(x / P * 32, z / 42, 32, 22);
}
function desertGeo(x, z) {
  const ax = Math.abs(wrapX(x));
  if (ax < 200) return 0;
  const b = 256 + borderShift(x, z);
  return smooth2(b - 14, b + 56, ax);
}
var bumps = BUMPS.map(([x, z, amp, rx, rz, rot]) => makeBump({ x, z, amp, rx, rz, rot: rot * DEG3 }));
var BUMP_COLS = [];
for (let c = 0; c < 64; c++) {
  const x0 = -512 + c * 16, list = [];
  BUMPS.forEach(([x, , , rx, rz], i) => {
    const reach2 = Math.max(rx, rz) + 16;
    if (Math.abs(wrapX(x0 + 8 - x)) <= reach2 + 8) list.push(bumps[i]);
  });
  BUMP_COLS.push(list);
}
var longback = makeRidge(LONGBACK);
var crownInfo = { d: 0, crest: 0 };
function crownEval(x, z) {
  const C = CROWN, dx = wrapX(x - C.x), dz = z - C.z, r = C.radius;
  const reach2 = r + C.outer + 8;
  if (dx > reach2 || dx < -reach2 || dz < -reach2 || dz > C.armLen + 4) {
    crownInfo.d = 999;
    return 0;
  }
  let d, h;
  if (dz <= 0) {
    const rr2 = Math.sqrt(dx * dx + dz * dz);
    d = rr2 - r;
    const t = Math.atan2(Math.abs(dx), -dz) / (Math.PI / 2);
    h = C.height * (1 - 0.16 * t * t * (3 - 2 * t));
    const hm = C.height * 0.92, k2 = smooth2(0, r * 0.55, rr2);
    h = hm + (h - hm) * k2;
  } else {
    d = Math.abs(dx) - r;
    const a = dz / C.armLen;
    if (a >= 1) {
      crownInfo.d = 999;
      return 0;
    }
    const hm = C.height * 0.92;
    h = (hm + (C.height * 0.84 - hm) * smooth2(0, r * 0.55, Math.abs(dx))) * (1 - a * a * (3 - 2 * a));
  }
  crownInfo.d = d;
  crownInfo.crest = h;
  let e = Math.abs(d) - 3;
  if (e < 0) e = 0;
  e = Math.sqrt(e * e + 9) - 3;
  const k = 0.55 + 0.45 * h / C.height;
  const u = e / ((d < 0 ? C.inner : C.outer) * k);
  return u >= 1 ? 0 : h * (1 - 1.5 * u + 0.5 * u * u * u);
}
var crownPts = (() => {
  const C = CROWN, pts = [];
  for (let a = C.armLen * 0.8; a > 0; a -= 6) pts.push([C.x - C.radius, C.z + a]);
  for (let i = 0; i <= 30; i++) {
    const t = Math.PI * (i / 30);
    pts.push([C.x - Math.cos(t) * C.radius, C.z - Math.sin(t) * C.radius]);
  }
  for (let a = 6; a <= C.armLen * 0.8; a += 6) pts.push([C.x + C.radius, C.z + a]);
  return pts;
})();
var starArms = STAR.arms.map(([ang, len2, steep]) => {
  const pts = [];
  for (let i = 0; i <= 5; i++) {
    const f = i / 5, a = ang * DEG3 + STAR.swirl * f, r = len2 * f;
    const hc = Math.pow(1 - f, 1.12);
    pts.push([STAR.x + Math.sin(a) * r, STAR.z + Math.cos(a) * r, STAR.height * hc, 0, 0]);
  }
  return makeRidge({ profile: "tri", plateau: 0.5, round: 3, slopeA: steep > 0 ? STAR.steep : STAR.gentle, slopeB: steep > 0 ? STAR.gentle : STAR.steep, pts });
});
var sandback = makeRidge(SANDBACK);
var starRaw = -99;
var STAR_ZERO = 0;
for (let i = 1; i < STAR.arms.length; i++) STAR_ZERO = smax(STAR_ZERO, 0, 4);
function starHeight(x, z) {
  const dx = wrapX(x - STAR.x), dz = z - STAR.z;
  if (dx * dx + dz * dz > 290 * 290) {
    starRaw = -99;
    return 0;
  }
  let h = 0;
  starRaw = -99;
  for (let i = 0; i < starArms.length; i++) {
    const v = starArms[i].eval(x, z);
    h = i ? smax(h, v, 4) : v;
    if (starArms[i].raw > starRaw) starRaw = starArms[i].raw;
  }
  return h - STAR_ZERO;
}
var knolls = [];
for (const o of OUTCROPS) {
  const px2 = Math.cos(o.rot), pz2 = -Math.sin(o.rot);
  if (o.gap > 0) {
    knolls.push({ x: o.x + px2 * (o.gap / 2 + o.r * 0.55), z: o.z + pz2 * (o.gap / 2 + o.r * 0.55), r: o.r, h: o.h });
    knolls.push({ x: o.x - px2 * (o.gap / 2 + o.r * 0.55), z: o.z - pz2 * (o.gap / 2 + o.r * 0.55), r: o.r * 0.9, h: o.h * 0.85 });
  } else {
    knolls.push({ x: o.x, z: o.z, r: o.r, h: o.h });
    knolls.push({ x: o.x + o.r * 1.1, z: o.z + o.r * 0.7, r: o.r * 0.7, h: o.h * 0.6 });
  }
}
function outcropHeight(x, z) {
  let h = 0;
  for (let i = 0; i < knolls.length; i++) {
    const k = knolls[i], dx = wrapX(x - k.x), dz = z - k.z, r22 = (dx * dx + dz * dz) / (k.r * k.r);
    if (r22 < 1) {
      const q = 1 - r22;
      h += k.h * q * q * (1 + 0.13 * pnoise(x / P * 128, z / 8, 128, 61));
    }
  }
  return h;
}
function duneQuiet(x, z) {
  let q = 0;
  for (let i = 0; i < OASES.length; i++) {
    const o = OASES[i];
    const v = ellipseMask(x, z, o.x, o.z, o.hollow * 1.25, o.hollow * 1.25, 0.55);
    if (v > q) q = v;
  }
  for (let i = 0; i < knolls.length; i++) {
    const k = knolls[i];
    const v = ellipseMask(x, z, k.x, k.z, k.r * 2.6, k.r * 2.6, 0.5);
    if (v > q) q = v;
  }
  return q;
}
var TS = Math.tan(32 * DEG3);
var LAMBDA = 62;
function combs(x, z) {
  let m = 0;
  for (let i = 0; i < COMBS.length; i++) {
    const c = COMBS[i];
    const v = ellipseMask(x, z, c[0], c[1], c[2], c[3], 0.45);
    if (v > m) m = v;
  }
  return m;
}
var warpRaw = (x, z) => 0.9 * pnoise(x / P * 6, z / 260, 6, 31) + 0.1 * pnoise(x / P * 20, z / 90, 20, 32);
var WN = 256;
var WM = 161;
var WARP = new Float32Array(WN * WM);
var WARPX = new Float32Array(WN * WM);
var WARPZ = new Float32Array(WN * WM);
for (let j = 0; j < WM; j++) for (let i = 0; i < WN; i++) {
  const x = -512 + i * 4, z = -320 + j * 4, o = j * WN + i;
  WARP[o] = warpRaw(x, z);
  WARPX[o] = (warpRaw(x + 1, z) - warpRaw(x - 1, z)) / 2;
  WARPZ[o] = (warpRaw(x, z + 1) - warpRaw(x, z - 1)) / 2;
}
function transverse(x, z, amp) {
  let fx = (x + 512) / 4;
  fx -= WN * Math.floor(fx / WN);
  let fz = (z + 320) / 4;
  if (fz < 0) fz = 0;
  else if (fz > WM - 1.001) fz = WM - 1.001;
  const i = Math.floor(fx), j = Math.floor(fz), tx = fx - i, tz = fz - j, i1 = i + 1 & WN - 1;
  const o00 = j * WN + i, o10 = j * WN + i1, o01 = o00 + WN, o11 = o10 + WN;
  const k00 = (1 - tx) * (1 - tz), k10 = tx * (1 - tz), k01 = (1 - tx) * tz, k11 = tx * tz;
  const w = WARP[o00] * k00 + WARP[o10] * k10 + WARP[o01] * k01 + WARP[o11] * k11;
  const wx = WARPX[o00] * k00 + WARPX[o10] * k10 + WARPX[o01] * k01 + WARPX[o11] * k11;
  const wz = WARPZ[o00] * k00 + WARPZ[o10] * k10 + WARPZ[o01] * k01 + WARPZ[o11] * k11;
  const g = Math.sqrt((1 + LAMBDA * wz) * (1 + LAMBDA * wz) + LAMBDA * wx * LAMBDA * wx);
  const ph = z / LAMBDA + w;
  const q = (ph - Math.floor(ph)) * LAMBDA / g, lam = LAMBDA / g;
  const q02 = 0.2 * lam;
  const t = clamp012((q - q02) / (lam - q02));
  const wind2 = amp * t * t * (3 - 2 * t);
  const slip = (lam - q) * TS;
  return smin(wind2, slip, 1.3);
}
function barchan(p, v, H) {
  const a = 3.5 * H, r = v / a;
  if (r >= 1 || r <= -1) return 0;
  const q = 1 - r * r, Hv = H * q * Math.sqrt(q);
  const pb = 0.95 * a * r * r;
  if (p < pb) {
    const Lw = 6.2 * H * Math.sqrt(q) + 1;
    const t = 1 - (pb - p) / Lw;
    return t <= 0 ? 0 : Hv * t * t * (3 - 2 * t);
  }
  const s = Hv - TS * (p - pb) / Math.sqrt(1 + 3.61 * r * r);
  return s <= -1 ? 0 : s >= 1 ? s : 0.25 * (s + 1) * (s + 1);
}
function barchans(xl, z, seed) {
  const CX2 = 56, CZ = 64, ca = Math.cos(0.14), sa = Math.sin(0.14);
  const v = xl * ca - z * sa, p = xl * sa + z * ca;
  const ci = Math.floor(v / CX2), cj = Math.floor(p / CZ);
  let h = 0;
  for (let j = cj - 1; j <= cj + 1; j++) for (let i = ci - 1; i <= ci + 1; i++) {
    if (hash2(i, j, seed) > 0.88) continue;
    const jx = (i + 0.5 + (hash2(i, j, seed + 1) - 0.5) * 0.55 + (j & 1) * 0.5) * CX2, jz = (j + 0.5 + (hash2(i, j, seed + 2) - 0.5) * 0.5) * CZ;
    const H = 3.8 + 4.6 * hash2(i, j, seed + 3);
    const b = barchan(p - jz, v - jx, H);
    if (b > h) h = b;
  }
  return h;
}
function barchanField(x, z) {
  for (let i = 0; i < BARCHAN_FIELDS.length; i++) {
    const f = BARCHAN_FIELDS[i], m = ellipseMask(x, z, f.x, f.z, f.rx, f.rz, 0.5);
    if (m > 0) {
      bfIndex = i;
      return m;
    }
  }
  return 0;
}
var bfIndex = 0;
var lastDesert = 0;
function stageA(x, z) {
  const dg = desertGeo(x, z);
  lastDesert = dg;
  const u = x / P;
  const wz = z + 26 * pnoise(u * 4, z / 210, 4, 11);
  const n1 = pnoise(u * 6, wz / 240, 6, 1), n2 = pnoise(u * 16, wz / 112, 16, 2), n3 = pnoise(u * 32, z / 48, 32, 3);
  let h = 11 + (8 * n1 + 4.8 * n2 + 1.3 * n3) * (1 - 0.5 * dg);
  const bl = BUMP_COLS[Math.floor((wrapX(x) + 512) / 16) & 63];
  for (let i = 0; i < bl.length; i++) h += bl[i](x, z);
  h = smax(h, FLOOR2 + 0.5 * n3, 5);
  const sp = spineHeight(x, z);
  if (sp > 0 || spineCover > 0) h = h * (1 - spineCover) + sp;
  h += longback.eval(x, z) + crownEval(x, z);
  const vf = valleyFill(x, z);
  if (vf > h - 12) h = smax(h, vf, 6);
  const star = starHeight(x, z), sbk = sandback.eval(x, z);
  h += star + sbk;
  if (dg > 0) {
    const quiet = duneQuiet(x, z);
    const bm = barchanField(x, z);
    const zf = smooth2(HALF_L - 40, HALF_L - 90, Math.abs(z));
    let k = dg * (1 - quiet) * zf * smooth2(-3, -15, starRaw) * (1 - 0.75 * smooth2(5, 22, sbk));
    if (bm > 0) {
      const f = BARCHAN_FIELDS[bfIndex];
      h += (f.pan + 0.35 * (h - f.pan) - h) * bm;
      h += barchans(wrapX(x - 512), z, f.seed) * smooth2(0.35, 0.8, bm) * (1 - quiet) * zf;
      k *= 1 - smooth2(0, 0.5, bm);
    }
    if (k > 4e-3) {
      const amod = 0.72 + 0.28 * pnoise(u * 10, z / 150, 10, 33);
      const amp = (8 + 4 * combs(x, z)) * amod;
      h += transverse(x, z, amp) * k;
    }
    h += outcropHeight(x, z);
  }
  const wm = ellipseMask(x, z, WHOOPS.x, WHOOPS.z, WHOOPS.rx, WHOOPS.rz, 0.55);
  if (wm > 0) h += WHOOPS.amp * wm * Math.cos(TAU * (z + 0.3 * wrapX(x - WHOOPS.x)) / WHOOPS.lambda);
  return h;
}
var TZ0 = -200;
var TZ1 = 319;
var TN = TZ1 - TZ0 + 1;
var FZ1 = FLUME.colZ - 6;
var FZ0 = FLUME.endZ + 4;
var VX = new Float64Array(TN);
var VF = new Float64Array(TN);
var FX = new Float64Array(TN);
var FC = new Float64Array(TN);
var FB = new Float64Array(TN);
{
  const F = FLUME, way = F.axis;
  for (let i = 0; i < TN; i++) {
    const z = TZ0 + i;
    let k = 0;
    while (k < way.length - 2 && z < way[k + 1][0]) k++;
    const t = clamp012((way[k][0] - z) / (way[k][0] - way[k + 1][0]));
    VX[i] = way[k][1] + (way[k + 1][1] - way[k][1]) * t;
  }
  for (let pass2 = 0; pass2 < 60; pass2++) {
    let prev = VX[0];
    for (let i = 1; i < TN - 1; i++) {
      const c = VX[i];
      VX[i] = (prev + 2 * c + VX[i + 1]) / 4;
      prev = c;
    }
  }
  const slopeAt = (s) => {
    let d0 = 0, a0 = 0;
    for (const [d, a] of F.front) {
      if (s <= d) {
        const t = (s - d0) / (d - d0);
        return a0 + (a - a0) * t * t * (3 - 2 * t);
      }
      d0 = d;
      a0 = a;
    }
    return a0;
  };
  const ic = F.colZ - TZ0;
  let y = 0;
  VF[ic] = 0;
  for (let i = ic - 1; i >= 0; i--) {
    y -= Math.tan(slopeAt(ic - i - 0.5) * DEG3);
    VF[i] = y;
  }
  const lift = F.endFloor - VF[F.endZ - TZ0];
  y = 0;
  for (let i = ic + 1; i < TN; i++) {
    y -= Math.tan(F.back * smooth2(0, 18, i - ic - 0.5) * DEG3);
    VF[i] = y;
  }
  for (let i = 0; i < TN; i++) VF[i] += lift;
  for (let i = 0; i < TN; i++) {
    const z = TZ0 + i;
    const env = smooth2(FZ1 - 2, FZ1 - 40, z) * smooth2(FZ0 + 2, FZ0 + 36, z);
    FX[i] = VX[i] + F.meander.amp * env * Math.sin(TAU * (F.colZ - z) / F.meander.lambda + F.meander.phase);
    FB[i] = VF[i] - F.depth;
  }
  for (let i = 0; i < TN; i++) {
    const dx = (FX[Math.min(TN - 1, i + 1)] - FX[Math.max(0, i - 1)]) / 2;
    FC[i] = 1 / Math.sqrt(1 + dx * dx);
  }
}
function valleyFill(x, z) {
  if (z <= TZ0 + 14 || z >= TZ1) return -99;
  const u = x / P;
  const zq = Math.min(TZ1 - 1, z + 13 * pnoise(u * 16, z / 95, 16, 71));
  const f = zq - TZ0, i = Math.floor(f), t = f - i;
  const d0 = Math.abs(wrapX(x - (VX[i] + (VX[i + 1] - VX[i]) * t)));
  if (d0 > 116) return -99;
  const d = Math.max(0, d0 - FLUME.flat);
  const rough2 = 1.6 * pnoise(u * 24, z / 60, 24, 72) * smooth2(FLUME.flat * 0.7, FLUME.flat * 1.7, d0);
  return VF[i] + (VF[i + 1] - VF[i]) * t - FLUME.shoulder * d * d + rough2;
}
var col = { x: VX[FLUME.colZ - TZ0], z: FLUME.colZ, y: VF[FLUME.colZ - TZ0] };
var pools = [];
var lakeLevel = LAKE.level;
var ready = false;
function init() {
  ready = true;
  pools.length = 0;
  for (const o of OASES) {
    const lvl = Math.max(MIN_H2 + 1.6, Math.min(stageA(o.x, o.z), stageA(o.x + o.pool, o.z), stageA(o.x - o.pool, o.z), stageA(o.x, o.z + o.pool), stageA(o.x, o.z - o.pool)) - 1.2);
    pools.push({ x: o.x, z: o.z, r: o.pool, level: lvl, bed: 1, rise: 75e-4, oasis: true, name: o.name, main: !!o.main, hollow: o.hollow });
  }
  for (const [px2, pz2, r] of PONDS) {
    let best = Infinity, x = px2, z = pz2;
    for (let dz = -36; dz <= 36; dz += 6) for (let dx = -26; dx <= 26; dx += 4) {
      if (Math.abs(pz2 + dz) > HALF_L - 92) continue;
      const h = stageA(px2 + dx, pz2 + dz);
      const sl = Math.abs(stageA(px2 + dx + 6, pz2 + dz) - stageA(px2 + dx - 6, pz2 + dz)) + Math.abs(stageA(px2 + dx, pz2 + dz + 6) - stageA(px2 + dx, pz2 + dz - 6));
      let ring = 0;
      for (let a = 0; a < 8; a++) {
        const v = stageA(px2 + dx + 26 * Math.cos(a * 0.7854), pz2 + dz + 26 * Math.sin(a * 0.7854));
        if (v > ring) ring = v;
      }
      const score = h + 1.5 * sl + 2e-3 * (dx * dx + dz * dz) + 0.8 * Math.max(0, ring - h - 5);
      if (score < best) {
        best = score;
        x = px2 + dx;
        z = pz2 + dz;
      }
    }
    const lvl = Math.max(MIN_H2 + 1.2, Math.min(stageA(x, z), stageA(x + r, z), stageA(x - r, z), stageA(x, z + r), stageA(x, z - r)) - 0.5);
    pools.push({ x, z, r, level: lvl, bed: 0.7, rise: 0.012, oasis: false, hollow: 30 });
  }
}
function lakeR(x, z) {
  const dx = wrapX(x - LAKE.x), dz = z - LAKE.z;
  if (dx > 160 || dx < -160 || dz > 140 || dz < -140) return 9;
  const c = Math.cos(LAKE.rot), s = Math.sin(LAKE.rot);
  const u = (dx * c + dz * s) / LAKE.rx, v = (-dx * s + dz * c) / LAKE.rz;
  const a = Math.atan2(v, u);
  return Math.sqrt(u * u + v * v) / (1 + 0.1 * Math.sin(3 * a + 0.6) + 0.06 * Math.sin(5 * a));
}
var flumeD = 0;
var flumeBed = 0;
function flumeMask(x, z) {
  if (z >= FZ1 || z <= FZ0) return 0;
  const f = z - TZ0, i = Math.floor(f), t = f - i;
  const cx = FX[i] + (FX[i + 1] - FX[i]) * t;
  const e = wrapX(x - cx);
  const reach2 = FLUME.halfWidth + FLUME.berm;
  if (e > reach2 * 1.3 || e < -reach2 * 1.3) return 0;
  flumeD = Math.abs(e) * (FC[i] + (FC[i + 1] - FC[i]) * t);
  flumeBed = FB[i] + (FB[i + 1] - FB[i]) * t;
  return (1 - smooth2(FLUME.halfWidth, reach2, flumeD)) * smooth2(FZ1, FZ1 - 26, z) * smooth2(FZ0, FZ0 + 30, z);
}
var endCliff = 0;
function ends(x, z, h) {
  endCliff = 0;
  const e = HALF_L - Math.abs(z);
  if (e > 84) return h;
  const E = z < 0 ? ENDS.dawn : ENDS.dusk;
  const u = x / P;
  const att = smooth2(84, E.bank0 + 2, e);
  h += (ENDS.base + 0.3 * (h - ENDS.base) - h) * att;
  const n = pnoise(u * 32, 0.37, 32, z < 0 ? 41 : 43), n2 = pnoise(u * 64, 0.61, 64, z < 0 ? 42 : 44);
  const e2 = e + 3.4 * n + 1.5 * n2;
  const t = clamp012((E.bank0 - e2) / (E.bank0 - E.bank1));
  h += E.bankH * t * t;
  const c = clamp012((E.bank1 - e2) / E.cliffRun);
  if (c > 0) {
    const top = E.cliffH * (1 + 0.1 * pnoise(u * 16, 0.2, 16, z < 0 ? 45 : 46) + 0.05 * n2);
    h += top * c + E.lip * smooth2(E.bank1 - E.cliffRun, 0, e2) * (c >= 1 ? 1 : 0);
    endCliff = smooth2(0, 0.12, c);
  }
  return h;
}
function stageB(x, z, h) {
  const fm = flumeMask(x, z);
  if (fm > 0) {
    const w = FLUME.halfWidth, r = flumeD / w;
    const wall = r < 1 ? FLUME.depth * r * r : FLUME.depth + 0.6 * smooth2(1, 1.25, r) * (1 - smooth2(1.3, 2.1, r));
    h += (flumeBed + wall - h) * fm;
  }
  const lr = lakeR(x, z);
  if (lr < 3) {
    const out = Math.max(0, lr - 1) * Math.min(LAKE.rx, LAKE.rz);
    h += (smin(h, lakeLevel + 0.25 + 6e-3 * out * out, 2.5) - h) * (1 - smooth2(1.7, 2.7, lr));
    h += (lakeLevel - h) * (1 - smooth2(0.94, 1.1, lr));
  }
  for (let i = 0; i < pools.length; i++) {
    const p = pools[i], dx = wrapX(x - p.x), dz = z - p.z, R2 = p.r + 62;
    if (dx > R2 || dx < -R2 || dz > R2 || dz < -R2) continue;
    const r = Math.sqrt(dx * dx + dz * dz), o = r - p.r;
    if (o > p.hollow * 1.1) continue;
    if (o > 0) h += (smin(h, p.level + 0.3 + p.rise * o * o, 2.5) - h) * (1 - smooth2(p.hollow * 0.7, p.hollow * 1.1, o));
    const q = r / p.r;
    const target = q < 1 ? p.level - p.bed * (1 - q * q) : p.level + 0.3 * smooth2(p.r, p.r + 4, r);
    h += (target - h) * (1 - smooth2(p.r + 1, p.r + 9, r));
  }
  h = ends(x, z, h);
  return h < MIN_H2 + 2 ? smax(h, MIN_H2, 2) : h;
}
function heightRaw(x, z) {
  if (!ready) init();
  const flatX = wrapX(x);
  return valleyHeight(stageB(flatX, z, stageA(flatX, z)), flatX, z);
}
function flumeLine(step2 = 4) {
  const out = [];
  for (let z = FZ1 - 14; z >= FZ0 + 14; z -= step2) out.push({ x: FX[z - TZ0], z, bed: FB[z - TZ0] });
  return out;
}

// src/world/grid.js
init_space();
var NX = 1024;
var NZ = 641;
var X0 = -HALF_P;
var Z0 = -HALF_L;
function makeSampler(H) {
  const row = new Float64Array(4), drow = new Float64Array(4);
  let sx = 0, sz = 0;
  function sample2(x, z, wantGrad) {
    let fx = x - X0;
    fx -= P * Math.floor(fx / P);
    let fz = z - Z0;
    if (fz < 0) fz = 0;
    else if (fz > NZ - 1) fz = NZ - 1;
    let i = Math.floor(fx), j = Math.floor(fz);
    if (j > NZ - 2) j = NZ - 2;
    const tx = fx - i, tz = fz - j;
    const i0 = i + NX - 1 & 1023, i1 = i & 1023, i2 = i + 1 & 1023, i3 = i + 2 & 1023;
    const tx2 = tx * tx, tx3 = tx2 * tx;
    const a0 = -0.5 * tx3 + tx2 - 0.5 * tx, a1 = 1.5 * tx3 - 2.5 * tx2 + 1, a2 = -1.5 * tx3 + 2 * tx2 + 0.5 * tx, a3 = 0.5 * tx3 - 0.5 * tx2;
    const d0 = -1.5 * tx2 + 2 * tx - 0.5, d1 = 4.5 * tx2 - 5 * tx, d2 = -4.5 * tx2 + 4 * tx + 0.5, d3 = 1.5 * tx2 - tx;
    for (let k = 0; k < 4; k++) {
      let jj = j - 1 + k;
      if (jj < 0) jj = 0;
      else if (jj > NZ - 1) jj = NZ - 1;
      const o = jj * NX, h0 = H[o + i0], h1 = H[o + i1], h2 = H[o + i2], h3 = H[o + i3];
      row[k] = a0 * h0 + a1 * h1 + a2 * h2 + a3 * h3;
      if (wantGrad) drow[k] = d0 * h0 + d1 * h1 + d2 * h2 + d3 * h3;
    }
    const tz2 = tz * tz, tz3 = tz2 * tz;
    const b0 = -0.5 * tz3 + tz2 - 0.5 * tz, b1 = 1.5 * tz3 - 2.5 * tz2 + 1, b2 = -1.5 * tz3 + 2 * tz2 + 0.5 * tz, b3 = 0.5 * tz3 - 0.5 * tz2;
    if (wantGrad) {
      sx = b0 * drow[0] + b1 * drow[1] + b2 * drow[2] + b3 * drow[3];
      sz = (-1.5 * tz2 + 2 * tz - 0.5) * row[0] + (4.5 * tz2 - 5 * tz) * row[1] + (-4.5 * tz2 + 4 * tz + 0.5) * row[2] + (1.5 * tz2 - tz) * row[3];
    }
    return b0 * row[0] + b1 * row[1] + b2 * row[2] + b3 * row[3];
  }
  return {
    height: (x, z) => sample2(x, z, false),
    /** Unit normal into `out` (array [x, y, z] or an object with x, y, z). */
    normal(x, z, out = [0, 0, 0]) {
      sample2(x, z, true);
      const il = 1 / Math.sqrt(sx * sx + sz * sz + 1);
      if (out.length !== void 0) {
        out[0] = -sx * il;
        out[1] = il;
        out[2] = -sz * il;
      } else {
        out.x = -sx * il;
        out.y = il;
        out.z = -sz * il;
      }
      return out;
    },
    /** Gradient [dh/dx, dh/dz] into out. */
    gradient(x, z, out = [0, 0]) {
      sample2(x, z, true);
      out[0] = sx;
      out[1] = sz;
      return out;
    },
    /** Slope in degrees. */
    slope(x, z) {
      sample2(x, z, true);
      return Math.atan(Math.sqrt(sx * sx + sz * sz)) * 57.29577951308232;
    }
  };
}

// src/world/material.js
init_space();
var MNX = NX / 2;
var MNZ = (NZ - 1) / 2 + 1;
var MSTEP = 2;
function channelSampler(A2) {
  return (x, z) => {
    let fx = (x - X0) / MSTEP;
    fx -= MNX * Math.floor(fx / MNX);
    let fz = (z - Z0) / MSTEP;
    if (fz < 0) fz = 0;
    else if (fz > MNZ - 1) fz = MNZ - 1;
    const i = Math.floor(fx), j = Math.min(MNZ - 2, Math.floor(fz)), tx = fx - i, tz = fz - j, i1 = (i + 1) % MNX;
    const a = A2[j * MNX + i], b = A2[j * MNX + i1], c = A2[(j + 1) * MNX + i], d = A2[(j + 1) * MNX + i1];
    return (a + (b - a) * tx + (c + (d - c) * tx - a - (b - a) * tx) * tz) / 255;
  };
}

// src/world/features.js
init_space();

// src/world/ride.js
var PHYS = {
  gGround: 13.734,
  // m/s^2 along the slope while riding (9.81 * 1.4)
  gAir: 21.582,
  // m/s^2 while airborne
  speedCap: 22,
  // m/s on the ground
  overCapDecel: 20,
  // m/s^2 back down to the cap
  frFlat: 0.42,
  // m/s^2 rolling friction
  frOver12: 0.5,
  // extra 1/s * (v - 12) above 12 m/s
  uphillAssist: 0.4,
  // gravity is reduced 30-50 % going uphill after recent input
  popMin: 5.88,
  popMax: 7.4,
  // jump speed along the surface normal (tap .. full charge)
  leaveClear: 0.06,
  // look-ahead clearance that makes the rider leave the ground (m)
  lookAhead: 0.8,
  // metres of travel the take-off test looks ahead
  dt: 0.02
};
function profileFn(H, s0, ds) {
  const n = H.length;
  return (s) => {
    let f = (s - s0) / ds;
    if (f <= 0) return H[0];
    if (f >= n - 1) return H[n - 1];
    const i = Math.floor(f);
    f -= i;
    return H[i] + (H[i + 1] - H[i]) * f;
  };
}
function ride(h, s0, s1, v0, opts = {}) {
  const ph = { ...PHYS, ...opts.phys || {} };
  const dt = ph.dt / 4, every = opts.every || 2, eps = 0.25;
  const slope = (s2) => (h(s2 + eps) - h(s2 - eps)) / (2 * eps);
  const popAt = (opts.popAt || []).slice().sort((a, b) => a - b);
  const samples = [], airs = [];
  let s = s0, y = h(s0), v = v0, air = false, vs = 0, vy = 0, next = s0, flight = null, t = 0, stalled = false, guard = 0;
  while (s < s1 && guard++ < 4e5) {
    if (s >= next) {
      samples.push({ s, y, v: air ? Math.hypot(vs, vy) : v, air, t });
      next += every;
    }
    if (!air) {
      const m = slope(s), il = 1 / Math.sqrt(1 + m * m), tx = il, ty = m * il;
      let ag = -ph.gGround * ty;
      if (ag < 0) ag *= 1 - ph.uphillAssist;
      const fr = ph.frFlat + ph.frOver12 * Math.max(0, v - 12) + (v < 4 ? 0.3 * (1 - v / 4) : 0);
      v += (ag - fr) * dt;
      if (v > ph.speedCap) v = Math.max(ph.speedCap, v - ph.overCapDecel * dt);
      if (v <= 0.2) {
        stalled = true;
        break;
      }
      let pop = 0;
      if (popAt.length && s >= popAt[0]) {
        pop = opts.pop || ph.popMax;
        popAt.shift();
      }
      let clear = pop > 0;
      const kappa = (Math.atan(slope(s - 0.4)) - Math.atan(slope(s + 0.4))) / 0.8;
      if (!clear && v * v * kappa > ph.gGround * il + 1) {
        const hor = Math.min(0.25, Math.max(0.04, ph.lookAhead / v));
        for (let k = 1; k <= 3; k++) {
          const tt = hor * k / 3;
          if (y + v * ty * tt - 0.5 * ph.gAir * tt * tt - h(s + v * tx * tt) > ph.leaveClear) {
            clear = true;
            break;
          }
        }
      }
      if (clear) {
        air = true;
        vs = v * tx - pop * ty;
        vy = v * ty + pop * tx;
        flight = { s0: s, y0: y, v0: v, angle: Math.atan2(vy, vs) * 180 / Math.PI, pop, t0: t, apex: y, apexS: s, maxClear: 0, clearS: s, path: [], n: 0 };
      } else {
        s += v * tx * dt;
        y = h(s);
      }
    } else {
      vy -= ph.gAir * dt;
      s += vs * dt;
      y += vy * dt;
      if (y > flight.apex) {
        flight.apex = y;
        flight.apexS = s;
      }
      const g = h(s);
      if (y - g > flight.maxClear) {
        flight.maxClear = y - g;
        flight.clearS = s;
      }
      if (flight.n++ % 8 === 0) flight.path.push([s, y]);
      if (y <= g && t - flight.t0 > 0.02) {
        const m = slope(s), il = 1 / Math.sqrt(1 + m * m), tx = il, ty = m * il;
        const c = vs * tx + vy * ty, o = Math.hypot(vs, vy), vn = Math.abs(-vs * ty + vy * tx);
        y = g;
        air = false;
        v = Math.max(0.5, Math.min(c + (o - c) * 0.15, Math.max(c, flight.v0)));
        Object.assign(flight, {
          s1: s,
          y1: g,
          time: t - flight.t0,
          dist: s - flight.s0,
          drop: flight.y0 - g,
          impact: vn,
          total: o,
          landSlope: -Math.atan(m) * 180 / Math.PI,
          pathAngle: -Math.atan2(vy, vs) * 180 / Math.PI,
          vAfter: v,
          apexAboveLip: flight.apex - flight.y0
        });
        flight.path.push([s, g]);
        airs.push(flight);
        flight = null;
      }
    }
    t += dt;
  }
  if (flight) {
    Object.assign(flight, { s1: s, y1: y, time: t - flight.t0, dist: s - flight.s0, open: true, apexAboveLip: flight.apex - flight.y0 });
    airs.push(flight);
  }
  return { samples, airs, stalled, time: t, vEnd: air ? Math.hypot(vs, vy) : v };
}

// src/world/features.js
var TAU2 = Math.PI * 2;
var DEG4 = Math.PI / 180;
var headingOf = (dx, dz) => Math.atan2(-dx, -dz);
var r2 = (v) => Math.round(v * 100) / 100;
var r3 = (v) => Math.round(v * 1e3) / 1e3;
function buildFeatures(world) {
  const hAt = world.height;
  const mat = {};
  const F = { headingConvention: "radians; forward = (-sin h, 0, -cos h); 0 faces -z (the sun)" };
  const M2 = marks, pt = {};
  const sA = -14, sB = M2.sEnd + 30, DS2 = 0.25, n = Math.round((sB - sA) / DS2) + 1;
  const HS = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    pointAt(sA + i * DS2, pt);
    HS[i] = hAt(pt.x, pt.z);
  }
  const hs = profileFn(HS, sA, DS2);
  const lipS = [...M2.kickers.map((k) => k.sLip), M2.windLip.sLip];
  const FAST = { speedCap: 42, frOver12: 0.1 };
  const nominal = ride(hs, 4, sB - 2, 5, { every: 1, phys: FAST });
  const pop = ride(hs, 4, sB - 2, 5, { every: 1, phys: FAST, popAt: lipS.map((s) => s - 0.3) });
  const real = (run) => run.airs.filter((a) => a.time > 0.1);
  const airAt = (run, s) => real(run).find((a) => s >= a.s0 && s <= a.s1);
  const arcY = (a, s) => {
    const p = a.path;
    for (let i = 0; i + 1 < p.length; i++) if (s >= p[i][0] && s <= p[i + 1][0]) {
      const t = (s - p[i][0]) / (p[i + 1][0] - p[i][0] || 1);
      return p[i][1] + (p[i + 1][1] - p[i][1]) * t;
    }
    return p[p.length - 1][1];
  };
  const speedAt = (s) => {
    if (s <= 4) return 5;
    const S = nominal.samples;
    let i = Math.min(S.length - 1, Math.max(0, Math.round(s - 4)));
    while (i > 0 && S[i].s > s) i--;
    return S[i].v;
  };
  const at = (s, extra) => {
    pointAt(s, pt);
    return { x: r2(wrapX(pt.x)), z: r2(pt.z), y: r2(hs(s)), ...extra };
  };
  const sStop = M2.windLip.sOut;
  F.spine = [];
  for (let s = 0; s <= sStop + 0.01; s += 4) {
    const a = airAt(nominal, s);
    F.spine.push(at(s, { s, speed: r2(speedAt(s)), air: !!a, ...a ? { airY: r2(arcY(a, s)) } : {} }));
  }
  F.spineProfile = [];
  for (let s = sA; s <= sB; s += 0.5) F.spineProfile.push({ s, y: r3(hs(s)) });
  F.spineRuns = { nominal, pop };
  const flightInfo = (a) => a && { speed: r2(a.v0), angleDeg: r2(a.angle), airTime: r2(a.time), distance: r2(a.dist), drop: r2(a.drop), apexAboveLip: r2(a.apexAboveLip), clearance: r2(a.maxClear), landingSlopeDeg: r2(a.landSlope), impact: r2(a.impact), speedAfter: r2(a.vAfter) };
  const mkKicker = (k) => {
    pointAt(k.sLip, pt);
    const heading = headingOf(pt.tx, pt.tz);
    const a = real(nominal).find((f) => Math.abs(f.s0 - k.sLip) < 1.6), ap = real(pop).find((f) => Math.abs(f.s0 - k.sLip) < 1.6);
    const sLand = a ? a.s1 : (k.sLand0 + k.sLand1) / 2;
    const half = laneHalfWidth(k.sLip);
    return {
      name: k.name,
      ...at(k.sLip),
      s: r2(k.sLip),
      heading: r3(heading),
      lipHeight: r2(hs(k.sLip) - crestBypass(k.sLip)),
      // lip above the line that goes round the jump
      rampHeight: r2(hs(k.sLip) - hs(k.sIn)),
      // lip above the start of the ramp
      lipAngleDeg: r2(Math.atan((hs(k.sLip - 0.3) - hs(k.sLip - 1.5)) / 1.2) / DEG4),
      width: r2(half * 2),
      rampFrom: at(k.sIn),
      landing: at(sLand, { s: r2(sLand) }),
      landingZone: { from: at(k.sLand0, { s: r2(k.sLand0) }), to: at(k.sLand1, { s: r2(k.sLand1) }), slopeDeg: r2(Math.atan((hs(k.sLand0 + 1) - hs(k.sLand1 - 1)) / (k.sLand1 - k.sLand0 - 2)) / DEG4) },
      launch: flightInfo(a) || null,
      launchPop: flightInfo(ap) || null
    };
  };
  F.kickers = M2.kickers.map(mkKicker);
  F.windLip = mkKicker(M2.windLip);
  if (F.windLip.launch) {
    const vy = F.windLip.launch.speed * Math.sin(F.windLip.launch.angleDeg * DEG4), need = Math.sqrt(2 * 21.582 * 15);
    F.windLip.updraft = { targetApex: 15, vyAtLip: r2(vy), vyNeeded: r2(need), add: r2(need - vy), note: "suggestion for the sim; not applied by the world" };
  }
  const summit = at(0), endPt = at(sStop);
  F.spineInfo = {
    name: "The Spine",
    summit,
    end: endPt,
    length: r2(sStop),
    lengthToWindLip: r2(M2.windLip.sLip),
    drop: r2(summit.y - endPt.y),
    time: r2(nominal.samples.find((p) => p.s >= sStop)?.t ?? nominal.time),
    maxSpeed: r2(Math.max(...nominal.samples.filter((p) => p.s <= sStop && !p.air).map((p) => p.v))),
    face: { from: at(M2.face.s0), to: at(M2.face.s1), slopeDeg: 33 },
    startSpeed: 5,
    physics: "docs/game-controller.md tuning: g 13.734 ground / 21.582 air, cap 22, friction 0.42 + 0.5 (v - 12)"
  };
  {
    const { x, z, heading } = valleyStart;
    const ground = hAt(x, z), y = Math.min(ground + 90, R - 8);
    F.spawn = { x, z, y, ground, heading, dropHeight: y - ground, ceiling: r2(CEILING), axis: r2(R) };
  }
  F.oases = pools.filter((p) => p.oasis).map((p) => ({ name: p.name, x: p.x, z: p.z, y: r2(p.level), radius: p.r, hollow: p.hollow, main: p.main }));
  F.ponds = pools.filter((p) => !p.oasis && (p.x < 160 || p.x > 307 || p.z < -122)).map((p) => ({ x: p.x, z: p.z, y: r2(p.level), radius: p.r }));
  F.lake = { name: LAKE.name, x: LAKE.x, z: LAKE.z, y: r2(lakeLevel), rx: LAKE.rx, rz: LAKE.rz, rot: LAKE.rot, frozen: true };
  const mainOasis = F.oases.find((o) => o.main);
  F.arches = OUTCROPS.filter((o) => o.arch).map((o) => ({
    name: o.name,
    x: o.x,
    z: o.z,
    y: r2(hAt(o.x, o.z)),
    rot: o.rot,
    span: o.arch.span,
    height: o.arch.height,
    // the passage under the arch runs along this heading (and the opposite one)
    passageHeading: r3(headingOf(Math.sin(o.rot), Math.cos(o.rot))),
    collision: false
  }));
  F.outcrops = OUTCROPS.map((o) => ({ name: o.name, x: o.x, z: o.z, y: r2(hAt(o.x, o.z)), radius: o.r, height: o.h }));
  F.knolls = knolls.map((k) => ({ x: r2(wrapX(k.x)), z: r2(k.z), y: r2(hAt(k.x, k.z)), radius: r2(k.r), height: r2(k.h) }));
  const C = CROWN;
  F.cornices = [{
    name: "Crown Cornice",
    overhang: 2.6,
    faces: "+z, into the bowl (the lee, shaded side)",
    points: crownPts.filter((p) => p[1] <= C.z + 1).map(([x, z]) => {
      const dx = x - C.x, dz = z - C.z, l = Math.hypot(dx, dz) || 1;
      return { x: r2(wrapX(x)), z: r2(z), y: r2(hAt(x, z)), nx: r3(-dx / l), nz: r3(-dz / l) };
    })
  }];
  F.bowls = [{ name: "Crown Bowl", x: C.x, z: C.z + 6, radius: C.radius - 6, floorY: r2(hAt(C.x, C.z + 6)), rimY: r2(hAt(C.x, C.z - C.radius)), opensToward: "+z" }];
  F.flume = flumeLine(4).map((p) => ({ x: r2(wrapX(p.x)), z: p.z, y: r2(hAt(p.x, p.z)) }));
  F.col = { name: "The Col", x: r2(col.x), z: col.z, y: r2(hAt(col.x, col.z)) };
  const cliffEnd = (sign3, E) => {
    let top = 0, foot = 0, steep = 0;
    const N3 = 64;
    for (let i = 0; i < N3; i++) {
      const x = -512 + i * 16;
      top += hAt(x, sign3 * (HALF_L - 2));
      foot += hAt(x, sign3 * (HALF_L - E.bank1 - 1));
      steep = Math.max(steep, world.slope(x, sign3 * (HALF_L - E.bank1 + E.cliffRun * 0.5)));
    }
    return { bankFromZ: sign3 * (HALF_L - E.bank0), footZ: sign3 * (HALF_L - E.bank1), topZ: sign3 * (HALF_L - E.bank1 + E.cliffRun), wallZ: sign3 * HALF_L, footY: r2(foot / N3), topY: r2(top / N3), height: r2((top - foot) / N3), maxSlopeDeg: r2(steep) };
  };
  F.cliffs = { dawn: cliffEnd(-1, ENDS.dawn), dusk: cliffEnd(1, ENDS.dusk) };
  const star = { name: STAR.name, x: STAR.x, z: STAR.z, y: r2(hAt(STAR.x, STAR.z)) };
  const lbTop = (() => {
    let b = null;
    for (let i = 0; i < longback.n; i++) {
      const y = hAt(longback.X[i], longback.Z[i]);
      if (!b || y > b.y) b = { x: longback.X[i], z: longback.Z[i], y };
    }
    return b;
  })();
  const sbTop = (() => {
    let b = null;
    for (let i = 0; i < sandback.n; i++) {
      const y = hAt(sandback.X[i], sandback.Z[i]);
      if (!b || y > b.y) b = { x: sandback.X[i], z: sandback.Z[i], y };
    }
    return b;
  })();
  const crownTop = { x: C.x, z: C.z - C.radius, y: hAt(C.x, C.z - C.radius) };
  const lm = (name, x, z, extra = {}) => ({ name, x: r2(wrapX(x)), z: r2(z), y: r2(hAt(x, z)), label: true, ...extra });
  F.landmarks = [
    lm("SPINE SUMMIT", summit.x, summit.z),
    lm("LONGBACK", lbTop.x, lbTop.z),
    lm("THE COL", col.x, col.z),
    lm("THE FLUME", F.flume[Math.floor(F.flume.length / 2)].x + 22, F.flume[Math.floor(F.flume.length / 2)].z),
    lm("THE CROWN", crownTop.x, crownTop.z - 14),
    lm("CROWN BOWL", C.x, C.z + 26),
    lm("DAWN KNOLL", 78, -92),
    lm("WEST KNOLL", -236, -165),
    lm("LAKE KNOLL", 226, -122),
    lm("DAWN FLATS", -70, -222),
    lm("THE WHOOPS", WHOOPS.x, WHOOPS.z),
    lm("SIROCCO STAR", star.x, star.z),
    lm("SANDBACK", sbTop.x, sbTop.z),
    lm("THE CRESCENTS", BARCHAN_FIELDS[0].x, BARCHAN_FIELDS[0].z + 30),
    lm("WEST CRESCENTS", BARCHAN_FIELDS[1].x, BARCHAN_FIELDS[1].z + 30),
    lm("THE COMBS", COMBS[0][0], COMBS[0][1] - 60),
    ...OUTCROPS.filter((o) => !o.arch).map((o) => lm(o.name.toUpperCase(), o.x, o.z + 16))
  ];
  const beacon = (name, season, x, z, note) => ({ name, season, x: r2(wrapX(x)), z: r2(z), y: r2(hAt(x, z)), note });
  F.beacons = [
    beacon("Longback", "snow", lbTop.x, lbTop.z, "top of the west ridge"),
    beacon("Crown", "snow", crownTop.x, crownTop.z, "crest of the Crown, above the cornice"),
    beacon("Glasswater", "snow", LAKE.x + 4, LAKE.z, "middle of the frozen lake"),
    beacon("Sirocco", "sand", star.x, star.z, "summit of the star dune"),
    beacon("The Gate", "sand", OUTCROPS[0].x, OUTCROPS[0].z, "under the arch"),
    beacon("Dawn Well", "sand", F.oases[1].x + F.oases[1].radius + 7, F.oases[1].z + 3, "shore of the west oasis")
  ];
  F.rings = [];
  F.ringChains = [];
  const CELL2 = 16, GXN = 64, cells = /* @__PURE__ */ new Map();
  const key2 = (x, z) => (Math.floor((wrapX(x) + 512) / CELL2) % GXN + GXN) % GXN + GXN * Math.floor((z + HALF_L) / CELL2);
  const put = (map, x, z, r, tag) => {
    const k = key2(x, z);
    let a = map.get(k);
    if (!a) map.set(k, a = []);
    a.push({ x: wrapX(x), z, r, tag });
  };
  const near = (map, x, z, pad) => {
    const ci = Math.floor((wrapX(x) + 512) / CELL2), cj = Math.floor((z + HALF_L) / CELL2);
    for (let j = cj - 2; j <= cj + 2; j++) for (let i = ci - 2; i <= ci + 2; i++) {
      const a = map.get((i % GXN + GXN) % GXN + GXN * j);
      if (!a) continue;
      for (const o of a) {
        const dx = wrapX(x - o.x), dz = z - o.z, rr2 = o.r + pad;
        if (dx * dx + dz * dz < rr2 * rr2) return o;
      }
    }
    return null;
  };
  const keep = cells;
  for (let z = -139; z < 223; z += 5) put(keep, valleyCenter(z), z, 10, "meadow");
  const channel = {};
  for (let z = riverLimits.north - 2; z > riverLimits.south; z -= 4) {
    if (riverAt(z, channel)) put(keep, channel.x, z, channel.width + 2, "river");
  }
  for (let s = -6; s <= sStop + 14; s += 2) {
    pointAt(s, pt);
    const half = Math.max(8, laneHalfWidth(s) + 3);
    for (let d = -half; d <= half; d += 4) put(keep, pt.x - pt.tz * d, pt.z + pt.tx * d, 6, "spine");
  }
  for (const k of [...F.kickers, F.windLip]) {
    put(keep, k.x, k.z, 10, "kicker");
    put(keep, k.landing.x, k.landing.z, 12, "landing");
  }
  for (const b of F.beacons) put(keep, b.x, b.z, 8, "beacon");
  for (const p of F.flume) put(keep, p.x, p.z, 15, "flume");
  for (const a of F.arches) put(keep, a.x, a.z, a.span / 2 + 2, "arch");
  F.keepOut = { radius: 6, count: [...keep.values()].reduce((s, a) => s + a.length, 0) };
  const rnd2 = mulberry32(253778711);
  const props = /* @__PURE__ */ new Map();
  const ok = (x, z, o) => {
    if (Math.abs(z) > HALF_L - (o.cliffPad ?? 52)) return false;
    if (near(keep, x, z, o.pad ?? 0.5)) return false;
    if (near(props, x, z, o.space ?? 3)) return false;
    world.material(x, z, mat);
    if (mat.water > 0.02) return false;
    if (o.snow !== void 0 && (o.snow ? mat.snow < 0.62 : mat.snow > 0.2)) return false;
    if (o.maxSlope !== void 0 && world.slope(x, z) > o.maxSlope) return false;
    if (o.noIce && mat.ice > 0.25) return false;
    if (o.noRock && mat.rock > 0.4) return false;
    if (o.test && !o.test(x, z, mat)) return false;
    return true;
  };
  const drop = (list, x, z, scale3, extra) => {
    const it = { x: r2(wrapX(x)), z: r2(z), y: r2(hAt(x, z)), scale: r2(scale3), rot: r3(rnd2() * TAU2), ...extra };
    list.push(it);
    put(props, x, z, 1.2 * scale3, "prop");
    return it;
  };
  const inEllipse = (cx, cz, rx, rz) => {
    const a = rnd2() * TAU2, r = Math.sqrt(rnd2());
    return [cx + Math.cos(a) * r * rx, cz + Math.sin(a) * r * rz];
  };
  F.glades = [
    { name: "Back Door West", x: -78, z: 256, rx: 46, rz: 28, count: 52 },
    { name: "Back Door East", x: 112, z: 240, rx: 50, rz: 34, count: 58 },
    { name: "Saddle Wood", x: 98, z: 64, rx: 40, rz: 46, count: 46 },
    { name: "Falls Wood", x: 159, z: 160, rx: 30, rz: 31, count: 24 },
    { name: "Snow Basin", x: 162, z: 6, rx: 30, rz: 74, count: 27 },
    { name: "Dawn Knoll", x: 78, z: -92, rx: 42, rz: 50, count: 50 },
    { name: "West Knoll", x: -236, z: -165, rx: 42, rz: 54, count: 50 },
    { name: "Lake Knoll", x: 226, z: -122, rx: 38, rz: 44, count: 42 },
    { name: "Longback Tail", x: -214, z: 206, rx: 30, rz: 40, count: 34 },
    { name: "Low Roll", x: 20, z: -204, rx: 32, rz: 40, count: 30 }
  ];
  F.pines = [];
  for (const g of F.glades) {
    let made = 0;
    for (let tries = 0; tries < g.count * 40 && made < g.count; tries++) {
      const [x, z] = inEllipse(g.x, g.z, g.rx, g.rz);
      if (!ok(x, z, { snow: true, maxSlope: 31, noIce: true, noRock: true, space: 3.4, pad: 1.5 })) continue;
      drop(F.pines, x, z, 0.75 + 0.85 * rnd2() * rnd2() + 0.25 * rnd2(), { glade: g.name });
      made++;
    }
    g.placed = made;
  }
  F.palms = [];
  for (const o of F.oases) {
    const want = o.main ? 11 : 7;
    let made = 0;
    for (let tries = 0; tries < 400 && made < want; tries++) {
      const a = rnd2() * TAU2, r = o.radius + 3 + rnd2() * rnd2() * 14;
      const x = o.x + Math.cos(a) * r, z = o.z + Math.sin(a) * r;
      if (!ok(x, z, { maxSlope: 24, space: 3.2, pad: 1 })) continue;
      drop(F.palms, x, z, 0.85 + 0.5 * rnd2(), { oasis: o.name });
      made++;
    }
  }
  for (const [z, side, scale] of [[23, -1, 0.87], [0, 1, 0.89], [-12, 1, 0.74], [-38, -1, 1.03], [-66, 1, 0.92], [-96, -1, 0.83]]) {
    riverAt(z, channel);
    const x = channel.x + side * (channel.width + 4);
    if (ok(x, z, { maxSlope: 28, space: 3.5, pad: 0.6 })) drop(F.palms, x, z, scale);
  }
  F.meadowTrees = [];
  // An exposed trunk and broad silhouette stand clear of the initial chute.
  for (const [x, z, scale, variant] of [[216, 165, 1.27, 0], [285, 121, 0.83, 1], [202, 108, 0.83, 1], [210, 33, 0.98, 1], [285, -23, 0.94, 0]]) {
    if (!near(props, x, z, 5) && !near(keep, x, z, 3.4)) drop(F.meadowTrees, x, z, scale, { variant });
  }
  {
    const rm = mulberry32(4107525);
    for (let tries = 0, made = 0; tries < 7000 && made < 125; tries++) {
      const side = rm() < 0.5 ? -1 : 1, z = -268 + rm() * 536;
      const x = side * (256 + borderShift(side * 256, z) + (rm() - 0.5) * 84);
      if (x > 160 && z > -98 && Math.abs(x - valleyCenter(z)) < 69) continue;
      const u = x / 1024;
      const copse = pnoise(u * 28, z / 34, 28, 57);
      if (copse < 0.02 && rm() > 0.1) continue;
      if (!ok(x, z, { maxSlope: 24, noRock: true, noIce: true, space: 4.6, pad: 3, test: (px2, pz2, m) => m.grass > 0.6 })) continue;
      const variant = Number(rm() > 0.52);
      const it = { x: r2(wrapX(x)), z: r2(z), y: r2(hAt(x, z)), scale: r2(0.72 + 0.6 * rm() * rm() + 0.2 * rm()), rot: r3(rm() * TAU2), variant };
      F.meadowTrees.push(it);
      put(props, x, z, 1.4 * it.scale, "prop");
      made++;
    }
  }
  F.shards = [];
  for (const [cx, cz, cr, count] of SHARD_SITES) {
    if (cx > 165 && cz > 0) continue;
    let made = 0;
    for (let tries = 0; tries < count * 40 && made < count; tries++) {
      const [x, z] = inEllipse(cx, cz, cr, cr);
      if (!ok(x, z, { maxSlope: 26, space: 2.2, pad: 1.5, test: (px2, pz2) => lakeR(px2, pz2) > 1.05 })) continue;
      drop(F.shards, x, z, 0.6 + 1.7 * rnd2() * rnd2(), { tilt: r3((rnd2() - 0.5) * 0.5) });
      made++;
    }
  }
  F.rocks = [];
  for (const [x, z, scale] of [[203, 170, 1.18], [205, 150, 1.65], [180, 143, 2.15], [177, 157, 1.75], [159, 130, 2.27],
    [211, 185, 0.78], [274, 190, 1.08], [268, 182, 0.74], [276, 166, 1.27], [295, 146, 0.91], [301, 96, 0.66],
    [297, 46, 1.1], [291, 71, 0.8], [312, 39, 1.3], [337, -16, 1.26]]) {
    if (ok(x, z, { space: 0.6, maxSlope: 47, pad: 0.1 })) drop(F.rocks, x, z, scale, { kind: x < 292 ? "basalt" : "scree" });
  }
  for (const k of knolls) for (let i = 0, made = 0; i < 80 && made < 7; i++) {
    const a = rnd2() * TAU2, r = k.r * (0.75 + 0.65 * rnd2()), x = k.x + Math.cos(a) * r, z = k.z + Math.sin(a) * r;
    if (!ok(x, z, { space: 2.5, pad: 1 })) continue;
    drop(F.rocks, x, z, 0.7 + 1.6 * rnd2() * rnd2(), { kind: "outcrop" });
    made++;
  }
  for (let tries = 0, made = 0; tries < 9e3 && made < 70; tries++) {
    const x = (rnd2() < 0.5 ? -1 : 1) * (256 + (rnd2() - 0.5) * 120), z = -262 + rnd2() * 524;
    if (!ok(x, z, { space: 5, pad: 1, maxSlope: 30, test: (px2, pz2, m) => m.rock > 0.42 })) continue;
    drop(F.rocks, x, z, 0.5 + 1.3 * rnd2() * rnd2(), { kind: "scree" });
    made++;
  }
  for (const sign3 of [-1, 1]) for (let x = -512; x < 512; x += 21) {
    const px2 = x + rnd2() * 16, pz2 = sign3 * (HALF_L - 30 - rnd2() * 13);
    if (!ok(px2, pz2, { space: 4, pad: 1, cliffPad: 26 })) continue;
    drop(F.rocks, px2, pz2, 0.9 + 1.9 * rnd2() * rnd2(), { kind: "talus" });
  }
  for (let tries = 0, made = 0; tries < 3e3 && made < 14; tries++) {
    const x = (rnd2() < 0.5 ? -1 : 1) * (320 + rnd2() * 190), z = -240 + rnd2() * 480;
    if (!ok(x, z, { snow: false, space: 28, pad: 2, maxSlope: 12 })) continue;
    drop(F.rocks, x, z, 0.6 + 1.2 * rnd2(), { kind: "erratic" });
    made++;
  }
  return F;
}

// src/world/collision.js
init_space();

// src/world/index.js
var WORLD_VERSION = 1;
var cached = null;
function worldFromHeights(height, material) {
  if (height.length !== NX * NZ) throw new Error(`world: height grid must be ${NX} x ${NZ}`);
  heightRaw(0, 0);
  const s = makeSampler(height);
  let min2 = Infinity, max2 = -Infinity;
  for (let i = 0; i < height.length; i++) {
    const v = height[i];
    if (v < min2) min2 = v;
    if (v > max2) max2 = v;
  }
  const ch = { snow: channelSampler(material.snow), rock: channelSampler(material.rock), ice: channelSampler(material.ice), wet: channelSampler(material.wet), water: channelSampler(material.water), depth: channelSampler(material.depth), grass: channelSampler(material.grass) };
  const world = {
    version: WORLD_VERSION,
    P,
    R,
    L,
    height: s.height,
    normal: s.normal,
    gradient: s.gradient,
    slope: s.slope,
    snow: ch.snow,
    grass: ch.grass,
    material(x, z, out = {}) {
      out.snow = ch.snow(x, z);
      out.rock = ch.rock(x, z);
      out.ice = ch.ice(x, z);
      out.wet = ch.wet(x, z);
      out.water = ch.water(x, z);
      out.depth = ch.depth(x, z);
      out.grass = ch.grass(x, z);
      return out;
    },
    /** The exact analytic surface the grid was baked from (slow; tools only). */
    heightExact: heightRaw,
    grid: { nx: NX, nz: NZ, dx: 1, dz: 1, x0: X0, z0: Z0, periodicX: true, height, min: min2, max: max2, material }
  };
  world.features = buildFeatures(world);
  return world;
}
function createWorld({ height, material }) {
  if (!cached) cached = worldFromHeights(height, material);
  return cached;
}

// src/dev/standin-world-sim.js
init_space();
var TAU3 = Math.PI * 2;
var ss = (a, b, v) => {
  const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
var bump = (x, z, cx, cz, rx, rz, h) => {
  const dx = wrapX(x - cx) / rx, dz = (z - cz) / rz, d = dx * dx + dz * dz;
  return d > 6 ? 0 : h * Math.exp(-d * 1.4);
};
var SLOPE = Math.tan(20 * Math.PI / 180);
var LIP = Math.tan(17 * Math.PI / 180);
var Z02 = -90;
var Z1 = 330;
var DZ2 = 0.25;
var TABLE = (() => {
  const slope = (z) => {
    if (z >= 150) return -SLOPE * 0.35 * ss(190, 230, z) * (1 - ss(290, 330, z));
    if (z >= 134) return SLOPE * (1 - ss(134, 150, z));
    if (z >= 30) return SLOPE;
    if (z >= -6) return SLOPE * ss(-6, 30, z);
    if (z >= -16) return 0;
    if (z >= -40) return -LIP * ss(-16, -28, z);
    return LIP * 6 * (1 - ss(-40, -46, z)) * ss(-40.01, -40.6, z);
  };
  const n = Math.round((Z1 - Z02) / DZ2) + 1, t = new Float32Array(n);
  const i150 = Math.round((150 - Z02) / DZ2);
  t[i150] = 47;
  for (let i = i150 + 1; i < n; i++) t[i] = t[i - 1] + slope(Z02 + (i - 0.5) * DZ2) * DZ2;
  for (let i = i150 - 1; i >= 0; i--) t[i] = t[i + 1] - slope(Z02 + (i + 0.5) * DZ2) * DZ2;
  return t;
})();
function hillProfile(z) {
  const u = Math.min(TABLE.length - 1.001, Math.max(0, (z - Z02) / DZ2)), i = Math.floor(u), f = u - i;
  return Math.max(0, TABLE[i] * (1 - f) + TABLE[i + 1] * f);
}
function createWorld2() {
  const height = (x, z) => {
    const a = x / P * TAU3;
    let h = 8 + 4.5 * Math.sin(a * 3 + z * 0.011) * Math.cos(z * 0.016 + 1) + 2.4 * Math.sin(a * 7 + 2 + z * 0.021) * Math.sin(z * 0.035) + 1.1 * Math.sin(a * 17 + z * 0.06) * Math.cos(a * 11 - z * 0.045);
    const w = Math.exp(-((wrapX(x) / 70) ** 2));
    const lane = Math.exp(-((wrapX(x) / 46) ** 4));
    h = h * (1 - lane * 0.92) + hillProfile(z) * w;
    h += bump(x, z, 512, 40, 70, 90, 30) + bump(x, z, -300, -120, 60, 70, 24) + bump(x, z, 250, 140, 50, 80, 20);
    const rim = ss(HALF_L - 46, HALF_L - 6, Math.abs(z));
    h += rim * (36 + 8 * Math.sin(a * 13 + (z > 0 ? 1 : 4)));
    return Math.max(2, h + 2);
  };
  const normal2 = (x, z, out = [0, 1, 0]) => {
    const e = 0.5, dx = (height(x + e, z) - height(x - e, z)) / (2 * e), dz = (height(x, z + e) - height(x, z - e)) / (2 * e);
    const l = Math.hypot(dx, 1, dz);
    out[0] = -dx / l;
    out[1] = 1 / l;
    out[2] = -dz / l;
    return out;
  };
  const snow = (x) => {
    const d = Math.abs(wrapX(x));
    return 1 - ss(P / 4 - 46, P / 4 + 46, d);
  };
  return {
    standIn: true,
    height,
    normal: normal2,
    snow,
    material: (x, z) => ({ snow: snow(x), rock: 0, ice: 0, wet: 0, water: 0, depth: 1 }),
    grid: null,
    features: {
      spawn: { x: 0, z: 150, heading: 0 },
      // heading: radians about +y, 0 faces -z (three.js rotation.y)
      testHill: { top: [0, 150], face: [0, 134, 0, 16], lip: [0, -40] }
    }
  };
}

// src/picture.js
init_sky();

// src/render/post.js
init_space();
init_bend();
init_light();
init_sky();

// src/render/sky/volumetric.js
init_space();
init_bend();
init_light();
init_bake();
var mistDensity = uniform(15e-4);
var mistHeight = uniform(13);
var mistTint = uniform(new Vector3(1, 0.88, 0.7));
var MIST_FLOOR = 0.05;
var sunRays = uniform(0.07);
function sunOnScreen(camera) {
  const view = uniform(camera.matrixWorldInverse), proj = uniform(camera.projectionMatrix), world = uniform(camera.matrixWorld);
  const star = vec3(bendOriginX, R, STAR_Z);
  const sv = view.mul(vec4(star, 1));
  const clip4 = proj.mul(sv);
  const w = clip4.w.max(1e-3);
  const ndc = clip4.xy.div(w);
  const eye = world.element(3).xyz;
  const f = float(-HALF_L).sub(eye.z).div(float(STAR_Z).sub(eye.z)).clamp(0, 1);
  return {
    ndc,
    uv: vec2(ndc.x.mul(0.5).add(0.5), ndc.y.mul(-0.5).add(0.5)),
    distance: length(sv.xyz),
    perMetre: vec2(proj.element(0).x, proj.element(1).y).div(w),
    front: step(0, clip4.w),
    /** View depth of the dawn window on the line to the star, less a margin: scene depth beyond this means nothing is in the way. */
    gate: sv.z.negate().mul(f).sub(16),
    /** Where the line to a point `om` metres off the star's centre (screen right, up) crosses the dawn window: bent xy relative to the axis. */
    onWall: (om) => eye.add(star.add(world.element(0).xyz.mul(om.x)).add(world.element(1).xyz.mul(om.y)).sub(eye).mul(f)).xy.sub(vec2(bendOriginX, R))
  };
}
function createShafts(camera, depthNode, steps = 12, scale3 = 0.5, raySteps = 20) {
  const projInv = uniform(camera.projectionMatrixInverse);
  const camWorld = uniform(camera.matrixWorld);
  const MAX_D = 520;
  const march = Fn(() => {
    const st = uv$1();
    const depth2 = depthNode.sample(st).r;
    const viewPos = getViewPosition(st, depth2, projInv);
    const camPos = camWorld.mul(vec4(0, 0, 0, 1)).xyz;
    const ray = camWorld.mul(vec4(viewPos, 1)).xyz.sub(camPos);
    const full = length(ray);
    const dir = ray.div(full.max(1e-3));
    const D = min(full, MAX_D);
    const sig = SIGT.mul(HAZE_DENSITY);
    const jitter = interleavedGradientNoise(screenCoordinate.xy);
    const sum = vec3(0).toVar();
    Loop(steps, ({ i }) => {
      const u = float(i).add(jitter).div(steps);
      const t = D.mul(u.mul(u.add(1)).mul(0.5));
      const dt = D.mul(u.add(0.5)).div(steps);
      const s = camPos.add(dir.mul(t));
      const dx = s.x.sub(bendOriginX), dy = float(R).sub(s.y);
      const x = bendOriginX.add(atan(dx, dy).mul(R)), y = float(R).sub(length(vec2(dx, dy)));
      const tex = terrainShadowMap.sample(vec2(x.div(P).add(0.5), s.z.div(L).add(0.5))).level(1).toVar();
      const ground = tex.a.mul(HEIGHT_RANGE).add(HEIGHT_MIN);
      const top = ground.add(tex.b.mul(SHADOW_TOP_RANGE));
      const sun2 = sunFromBent(s).toVar();
      const incident = sunAtDistance(sun2.w).toVar();
      const mu = dot(dir, sun2.xyz).toVar(), lobe = mieLobe(mu).toVar();
      const pen = float(1.2).add(float(SUN_RADIUS2 * 55).div(sun2.w));
      const dark = smoothstep2(top.sub(pen), top.add(pen), y).oneMinus().mul(smoothstep2(float(4e-3), float(0.03), tex.b)).toVar();
      const near = airNear(t).toVar();
      const scatter = vec3(0).toVar();
      // These terms are exactly zero outside their respective light and shadow.
      If(dark.lessThan(1), () => {
        const mist = exp(y.sub(ground).max(0).div(mistHeight).negate()).mul(mistDensity).mul(near);
        scatter.assign(incident.mul(mistTint).mul(lobe.add(MIST_FLOOR)).mul(mist).mul(dark.oneMinus()));
      });
      If(dark.greaterThan(0), () => {
        scatter.subAssign(sig.mul(near).mul(airDirectFromSun(s, mu, incident, lobe)).mul(dark));
      });
      sum.addAssign(exp(sig.mul(t.sub(HAZE_CLEAR.mul(near))).negate()).mul(scatter).mul(dt));
    });
    const sun = sunOnScreen(camera);
    const aspect2 = vec2(screenSize.x.div(screenSize.y), 1);
    const toSun = sun.uv.sub(st);
    const rho = length(toSun.mul(aspect2));
    const sigma = max(sun.perMetre.y.mul(STAR_RADIUS * 0.5 * 2.6), 0.03);
    const zNear = float(camera.near), far = float(camera.far);
    const RAY_STEPS = raySteps;
    const lit = float(0).toVar();
    const offscreen = max(max(sun.uv.x.negate(), sun.uv.x.sub(1)), max(sun.uv.y.negate(), sun.uv.y.sub(1))).max(0);
    const raysLive = smoothstep2(float(0), float(0.3), offscreen).oneMinus().mul(sun.front).mul(sunRays);
    If(raysLive.greaterThan(0), () => {
      const first = float(RAY_STEPS).mul(float(1).sub(sigma.mul(4.5).div(rho.max(1e-6)))).sub(jitter).floor().clamp(0, RAY_STEPS);
      Loop({ start: int(first), end: int(RAY_STEPS), type: "int", condition: "<" }, ({ i }) => {
        const at = st.add(toSun.mul(float(i).add(jitter).div(RAY_STEPS)));
        const d = length(sun.uv.sub(at).mul(aspect2)).div(sigma);
        const inside = step(0, at.x).mul(step(at.x, 1)).mul(step(0, at.y)).mul(step(at.y, 1));
        const z = zNear.mul(far).div(far.sub(depthNode.sample(at.clamp(0, 1)).r.mul(far.sub(zNear))));
        const open = max(step(sun.gate, z), inside.oneMinus());
        lit.addAssign(exp(d.mul(d).negate()).mul(open));
      });
    });
    const expect = float(0.886).mul(sigma).div(rho.max(sigma.mul(0.886)));
    const seen = lit.div(RAY_STEPS).div(expect).min(1.4);
    const ang = atan(toSun.y, toSun.x.mul(aspect2.x));
    const streak = sin(ang.mul(7).add(1.3)).mul(0.5).add(sin(ang.mul(17).add(4.1)).mul(0.3)).add(sin(ang.mul(41)).mul(0.2)).mul(0.3).add(0.7);
    const reach2 = exp(rho.div(-0.18)).mul(rho.div(sigma.mul(0.9)).min(1)).mul(streak);
    const rays = sunAtDistance(sun.distance).mul(vec3(1, 0.82, 0.55)).mul(seen).mul(reach2).mul(sunRays).mul(smoothstep2(float(0), float(0.3), offscreen).oneMinus()).mul(sun.front);
    return vec4(sum.add(rays), viewPos.z.negate());
  });
  const node = rtt(march(), 1, 1, { type: HalfFloatType, depthBuffer: false });
  // r180 auto-sized RTT nodes always render at full resolution.
  const size = new Vector2();
  const update = node.updateBefore.bind(node);
  node.updateBefore = (frame) => {
    frame.renderer.getDrawingBufferSize(size);
    node.setSize(Math.max(1, Math.floor(size.x * scale3)), Math.max(1, Math.floor(size.y * scale3)));
    return update(frame);
  };
  node.renderTarget.texture.minFilter = LinearFilter;
  node.renderTarget.texture.magFilter = LinearFilter;
  node.renderTarget.texture.generateMipmaps = false;
  node.renderTarget.texture.name = "frostburn.shafts";
  return node;
}

// src/render/post.js
init_air();
init_noise();
function inkMask(material, id = 1) {
  material.userData.inkId = id;
  return material;
}
var inkId = uniform(0).onObjectUpdate(({ object }) => {
  if (!object) return 0;
  const own = object.userData && object.userData.inkId;
  if (own != null) return own;
  const m = Array.isArray(object.material) ? object.material[0] : object.material;
  return m && m.userData && m.userData.inkId || 0;
});
var lumOf = (c) => dot(c, vec3(0.2126, 0.7152, 0.0722));
var PRESETS = [
  { shaftSteps: 0, raySteps: 0, bloomScale: 0.25 },
  { shaftSteps: 9, raySteps: 12, bloomScale: 0.5 },
  { shaftSteps: 12, raySteps: 16, bloomScale: 0.5 },
  { shaftSteps: 12, raySteps: 16, bloomScale: 0.5 }
];
var filmic = (x) => x.mul(x.mul(2.51).add(0.03)).div(x.mul(x.mul(2.43).add(0.59)).add(0.14)).clamp(0, 1);
function initPost(stage, opts = {}) {
  const { renderer, scene, camera } = stage;
  ensureDrawHooks(stage);
  const u = {
    bloomStrength: uniform(0.38),
    bloomRadius: uniform(0.62),
    bloomThreshold: uniform(2.6),
    bloomKnee: uniform(4),
    bloomCeiling: uniform(5),
    bloomMax: uniform(0.7),
    glareLevel: uniform(0.42),
    shafts: uniform(0.52),
    mistDensity,
    mistHeight,
    mistTint,
    sunRays,
    glare: uniform(1),
    contrast: uniform(1.12),
    saturation: uniform(1.12),
    lift: uniform(new Vector3(0.012, 0.02, 0.042)),
    warm: uniform(new Vector3(1.045, 1, 0.93)),
    vignette: uniform(0.16),
    grain: uniform(0.022),
    hueKeep: uniform(0.45),
    inkColour: uniform(new Vector3(0.02, 0.025, 0.05)),
    inkWidth: uniform(1.3),
    inkStrength: uniform(1),
    inkDepth: uniform(1)
  };
  const frameSeed = uniform(0);
  const pipeline = new RenderPipeline(renderer);
  pipeline.outputColorTransform = false;
  const state = { quality: -1, ink: true, bloom: true, shafts: true, grade: true, glare: false };
  let scenePass = null, bloomNode = null, shaftsNode = null, sunSeenNode = null, override = {};
  function build2() {
    if (bloomNode) bloomNode.dispose();
    if (shaftsNode) shaftsNode.dispose();
    if (sunSeenNode) sunSeenNode.dispose();
    if (scenePass) scenePass.dispose();
    bloomNode = shaftsNode = sunSeenNode = null;
    scenePass = pass(scene, camera);
    scenePass.setMRT(mrt({ output, ink: vec4(inkId, 0, 0, step(5e-4, inkId)) }));
    const colour = scenePass.getTextureNode("output");
    const depth2 = scenePass.getTextureNode("depth");
    const ink = scenePass.getTextureNode("ink");
    const inkTex = scenePass.getTexture("ink");
    inkTex.type = UnsignedByteType;
    const q = state.quality;
    const cfg = { ...PRESETS[q], ...override };
    if (state.shafts && cfg.shaftSteps > 0) shaftsNode = createShafts(camera, depth2, cfg.shaftSteps, 0.5, cfg.raySteps);
    const linear = (d) => float(camera.near).mul(camera.far).div(float(camera.far).sub(d.mul(camera.far - camera.near)));
    const sun = sunOnScreen(camera);
    const sunUV = sun.uv, sunNdc = sun.ndc, sunDistance = sun.distance, perMetre = sun.perMetre;
    if (state.glare) {
      sunSeenNode = rtt(Fn(() => {
        const seen = float(0).toVar();
        If(sun.front.greaterThan(0), () => {
          for (let i = 0; i < 16; i++) {
            const om = vogelDiskSample(i, 16, float(0.7)).mul(STAR_RADIUS * 0.9);
            const at = sunUV.add(om.mul(perMetre).mul(vec2(0.5, -0.5)));
            const inside = step(0, at.x).mul(step(at.x, 1)).mul(step(0, at.y)).mul(step(at.y, 1));
            const open = step(sun.gate, linear(depth2.sample(at.clamp(0, 1)).r)).mul(dawnFrameCover(sun.onWall(om)).oneMinus());
            seen.addAssign(mix(float(1), open, inside));
          }
        });
        return vec4(seen.div(16), 0, 0, 1);
      })(), 1, 1, { type: HalfFloatType, depthBuffer: false });
      sunSeenNode.renderTarget.texture.generateMipmaps = false;
      sunSeenNode.renderTarget.texture.name = "frostburn.sunSeen";
    }
    const hdr = Fn(() => {
      const st = uv$1();
      const c = colour.sample(st).rgb.toVar();
      if (shaftsNode) {
        const here = scenePass.getViewZNode().negate();
        const size = screenSize.mul(0.5), tx = vec2(1).div(size);
        const base = st.mul(size).sub(0.5), f = fract(base), o = base.sub(f).add(0.5).mul(tx);
        const tap = (dx, dy, w) => {
          const s = shaftsNode.sample(o.add(vec2(dx, dy).mul(tx)));
          const k = w.div(abs(s.a.sub(here)).div(here.max(1)).mul(24).add(0.02));
          return vec4(s.rgb.mul(k), k);
        };
        const acc = tap(0, 0, f.x.oneMinus().mul(f.y.oneMinus())).add(tap(1, 0, f.x.mul(f.y.oneMinus()))).add(tap(0, 1, f.x.oneMinus().mul(f.y))).add(tap(1, 1, f.x.mul(f.y)));
        c.assign(max(c.add(acc.rgb.div(acc.a.max(1e-5)).mul(u.shafts)), c.mul(0.12)));
      }
      if (state.ink) {
        const px2 = vec2(1).div(screenSize).mul(u.inkWidth);
        const m0 = ink.sample(st).r.toVar();
        const m = [ink.sample(st.add(vec2(px2.x, 0))).r, ink.sample(st.sub(vec2(px2.x, 0))).r, ink.sample(st.add(vec2(0, px2.y))).r, ink.sample(st.sub(vec2(0, px2.y))).r];
        const idEdge = max(max(abs(m[0].sub(m0)), abs(m[1].sub(m0))), max(abs(m[2].sub(m0)), abs(m[3].sub(m0))));
        const any2 = max(m0, max(max(m[0], m[1]), max(m[2], m[3])));
        const crease = float(0).toVar();
        // Only surfaces with an ink ID above 0.5 contribute a depth crease.
        If(m0.greaterThan(0.5), () => {
          const z0 = scenePass.getViewZNode().negate();
          const zs = (o) => depth2.sample(st.add(o));
          const lap = abs(linear(zs(vec2(px2.x, 0)).r).add(linear(zs(vec2(px2.x.negate(), 0)).r)).sub(z0.mul(2)))
            .add(abs(linear(zs(vec2(0, px2.y)).r).add(linear(zs(vec2(0, px2.y.negate())).r)).sub(z0.mul(2))));
          crease.assign(smoothstep2(float(0.012), float(0.03), lap.div(z0.max(0.1))).mul(smoothstep2(float(0.5), float(0.9), m0)).mul(u.inkDepth));
        });
        const line = max(smoothstep2(float(0.04), float(0.22), idEdge), crease).mul(smoothstep2(float(0), float(0.2), any2)).mul(u.inkStrength);
        c.assign(mix(c, u.inkColour.mul(lumOf(c).mul(0.25).add(0.02)), line));
      }
      c.assign(c.mul(exposure).mul(whiteBalance));
      if (sunSeenNode) {
        const ndc = vec2(st.x.mul(2).sub(1), st.y.mul(-2).add(1));
        const p = ndc.sub(sunNdc).div(perMetre.mul(glareSize(sunDistance))).toVar();
        // glareShape is exactly zero outside its unit disc.
        If(sun.front.greaterThan(0).and(length(p).lessThan(1)), () => {
          c.addAssign(glareShape(p, sunDistance).mul(sunSeenNode.sample(vec2(0.5)).r).mul(u.glare).mul(u.glareLevel));
        });
      }
      return vec4(c, 1);
    })();
    if (state.bloom) {
      const bloomIn = Fn(() => {
        const c = hdr.rgb, l = lumOf(c).max(1e-4);
        const over = max(l.sub(u.bloomKnee), 0);
        const capped = min(l, u.bloomKnee).add(over.div(over.div(u.bloomCeiling).add(1)));
        return vec4(c.mul(capped.div(l)), 1);
      })();
      bloomNode = bloom(bloomIn, 1, 0.6, 2.3);
      bloomNode.strength = u.bloomStrength;
      bloomNode.radius = u.bloomRadius;
      bloomNode.threshold = u.bloomThreshold;
      bloomNode.smoothWidth.value = 1.4;
      // r180 BloomNode starts at half resolution. Keep the quarter-size low tier.
      const resizeBloom = bloomNode.setSize.bind(bloomNode);
      bloomNode.setSize = (w, h) => resizeBloom(2 * Math.floor(w * cfg.bloomScale), 2 * Math.floor(h * cfg.bloomScale));
    }
    pipeline.outputNode = Fn(() => {
      const st = uv$1();
      let c = hdr.rgb;
      if (bloomNode) {
        const b = bloomNode.rgb;
        c = c.add(b.div(lumOf(b).div(u.bloomMax).add(1)).mul(mix(float(1), float(0.35), smoothstep2(float(0.5), float(1.5), lumOf(c)))));
      }
      if (state.grade) {
        const l = lumOf(c).max(1e-5);
        const perChannel = filmic(c);
        const hueTrue = c.mul(filmic(l).div(l)).clamp(0, 1);
        c = mix(perChannel, hueTrue, u.hueKeep);
        const y = lumOf(c);
        c = c.add(u.lift.mul(pow(y.oneMinus().clamp(0, 1), 5)));
        c = c.mul(mix(vec3(1), u.warm, smoothstep2(float(0.45), float(1), y)));
        c = mix(vec3(lumOf(c)), c, u.saturation);
        const toeAt = float(0.12), toeV = toeAt.sub(0.5).mul(u.contrast).add(0.5);
        const dark = toeV.mul(pow(c.max(0).div(toeAt), u.contrast.mul(toeAt).div(toeV)));
        c = mix(dark, c.sub(0.5).mul(u.contrast).add(0.5), step(toeAt, c)).clamp(0, 1);
        const d = st.sub(0.5).mul(vec2(screenSize.x.div(screenSize.y).min(1.9), 1));
        c = c.mul(float(1).sub(u.vignette.mul(smoothstep2(float(0.25), float(1.15), length(d).mul(1.6)))));
      } else {
        c = c.clamp(0, 1);
      }
      c = sRGBTransferOETF(c);
      const n1 = hash12(screenCoordinate.xy.add(frameSeed.mul(vec2(37.1, 91.7)))), n2 = hash12(screenCoordinate.xy.add(frameSeed.mul(vec2(71.3, 13.9))).add(19.19));
      const tri2 = n1.add(n2).sub(1);
      c = c.add(tri2.mul(u.grain).mul(lumOf(c).oneMinus().mul(0.6).add(0.4))).add(tri2.div(255));
      return vec4(c, 1);
    })();
    pipeline.needsUpdate = true;
  }
  let frame2 = 0;
  const post = {
    pipeline,
    uniforms: u,
    state,
    dispose() {
      bloomNode?.dispose();
      shaftsNode?.dispose();
      sunSeenNode?.dispose();
      scenePass?.dispose();
      pipeline.dispose();
    },
    get scenePass() {
      return scenePass;
    },
    /** 0..3, see PRESETS. */
    setQuality(q) {
      q = Math.max(0, Math.min(PRESETS.length - 1, q | 0));
      if (q !== state.quality) {
        state.quality = q;
        build2();
      }
    },
    /** Override a preset's settings (for measuring): post.configure({ shaftSteps: 9, raySteps: 12, bloomScale: 0.25 }); {} clears. */
    configure(o) {
      override = { ...o };
      build2();
    },
    get config() {
      return { ...PRESETS[state.quality], ...override };
    },
    /** Switch parts on and off (for measuring and for debugging): { ink, bloom, shafts, grade, glare }. */
    set(flags) {
      Object.assign(state, flags);
      build2();
    },
    /** Set a tunable by name: post.tune('bloomStrength', 0.6). Vectors take [r, g, b]. */
    tune(name, v) {
      const un = u[name];
      if (!un) return false;
      if (Array.isArray(v)) un.value.set(...v);
      else un.value = v;
      return true;
    },
    render() {
      frameSeed.value = frame2++ % 64 + 1;
      pipeline.render();
    },
    inkMask
  };
  post.setQuality(opts.quality ?? stage.sky?.state.quality ?? 2);
  stage.draw = post.render;
  stage.post = post;
  if (stage.sky) stage.sky.air.glare.visible = false;
  if (typeof window !== "undefined") {
    window.__fb = window.__fb || {};
    window.__fb.post = post;
  }
  return post;
}

// src/render/deform/index.js
init_space();
init_worldmaps();

// src/render/deform/noise.js
var hash21 = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031)).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z));
});
var hash222 = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(vec3(0.1031, 0.103, 0.0973))).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(vec2(p3.x.add(p3.y), p3.x.add(p3.z)).mul(vec2(p3.z, p3.y)));
});
var vnoise2 = Fn(([p]) => {
  const i = floor(p), f = fract(p);
  const u = f.mul(f).mul(float(3).sub(f.mul(2)));
  const a = hash21(i), b = hash21(i.add(vec2(1, 0))), c = hash21(i.add(vec2(0, 1))), d = hash21(i.add(vec2(1, 1)));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
});

// src/render/deform/index.js
var MAX_BRUSHES = 96;
var ROWS = 5;
var DEFORM_DEFAULTS = {
  size: 128,
  // metres covered by the window; must divide P (128 or 64)
  resolution: 2048,
  // texels per side
  surfaceOffset: 0.16,
  // metres of soft layer above the collision surface where the ground is fully soft
  maxBerm: 0.22,
  // metres
  relaxHz: 20,
  carveSign: 1,
  // +1: carve > 0 is a right turn (snow thrown left). Flip if the sim disagrees.
  // relaxation: [snow, sand]
  tauPress: [900, 150],
  tauBerm: [600, 110],
  tauComp: [2400, 150],
  tauScar: [1200, 40],
  diffPress: [45e-4, 0.02],
  diffBerm: [8e-3, 0.05],
  // texel^2 per second
  repose: [3, 0.62],
  // tan(angle of repose): snow holds a wall, sand does not
  avalanche: 0.085,
  // fraction of the excess moved per relax run
  squeeze: true,
  // lay shapes down in on-screen metres (the drum squeezes high ground in x)
  wind: [0, 1],
  windInfill: [16e-4, 6e-3]
  // wind direction (x, z), infill per second
};
function initDeform(stage, world, opts = {}) {
  const cfg = { ...DEFORM_DEFAULTS, ...opts };
  const { renderer } = stage;
  const SIZE = cfg.size, RES = cfg.resolution, TEXEL = SIZE / RES, SURF = cfg.surfaceOffset;
  const MASK = RES / 16, MASK_CELL = SIZE / MASK, MASK_REACH = MASK_CELL;
  if (Math.abs(P / SIZE - Math.round(P / SIZE)) > 1e-9) throw new Error(`deform: window size ${SIZE} must divide ${P}`);
  if (MASK !== Math.round(MASK)) throw new Error(`deform: resolution ${RES} must be a multiple of 16`);
  // The one-cell halo covers the stencil, including the fractional upwind tap.
  const sparse = renderer.backend.isWebGPUBackend && Math.max(...cfg.wind.map(Math.abs)) * 1.6 < 15;
  const mod2 = (a, n) => (a % n + n) % n;
  const maps = getWorldMaps(world);
  const rtOpt = {
    type: HalfFloatType,
    format: RGBAFormat,
    depthBuffer: false,
    generateMipmaps: false,
    minFilter: LinearFilter,
    magFilter: LinearFilter,
    wrapS: RepeatWrapping,
    wrapT: RepeatWrapping,
    colorSpace: NoColorSpace,
    samples: 0
  };
  const rt = [new RenderTarget(RES, RES, rtOpt), new RenderTarget(RES, RES, rtOpt)];
  rt[0].texture.name = "frostburn.deform.a";
  rt[1].texture.name = "frostburn.deform.b";
  let cur = 0;
  const stateNode = texture(rt[0].texture);
  const prevNode = texture(rt[0].texture);
  const uCentre = uniform(new Vector2(0, 0));
  const uBlast = uniform(new Vector4(0, 0, 0, 0));
  const uBlastR = uniform(1);
  const brushData = new Float32Array(MAX_BRUSHES * ROWS * 4);
  const brushTex = new DataTexture(brushData, MAX_BRUSHES, ROWS, RGBAFormat, FloatType);
  brushTex.minFilter = brushTex.magFilter = NearestFilter;
  brushTex.generateMipmaps = false;
  brushTex.colorSpace = NoColorSpace;
  brushTex.needsUpdate = true;
  let brushCount = 0, dropped = 0;
  const quadGeo = () => {
    const g = new InstancedBufferGeometry();
    g.setAttribute("position", new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0]), 3));
    g.setIndex([0, 1, 2, 2, 1, 3]);
    g.instanceCount = 0;
    return g;
  };
  const texelWorld = () => {
    const base = screenCoordinate.xy.mul(TEXEL);
    return base.add(round(uCentre.sub(base).div(SIZE)).mul(SIZE));
  };
  const ii = int(instanceIndex), bIndex = ii.div(int(4)), copy = float(ii.sub(bIndex.mul(int(4))));
  const row = (r) => textureLoad(brushTex, ivec2(bIndex, int(r)));
  const r0 = row(0);
  const brushVertex = Fn(() => {
    const ext = r0.z.mul(max(r0.w, 1)).mul(1.62).div(row(4).x.max(0.3)).add(TEXEL * 2);
    const ub = fract(r0.xy.div(SIZE));
    const hi = floor(copy.mul(0.5)), lo = copy.sub(hi.mul(2));
    const off = vec2(lo.mul(select(ub.x.lessThan(0.5), float(1), float(-1))), hi.mul(select(ub.y.lessThan(0.5), float(1), float(-1))));
    const uv2 = ub.add(off).add(positionGeometry.xy.mul(ext.div(SIZE)));
    return vec4(uv2.x.mul(2).sub(1), float(1).sub(uv2.y.mul(2)), 0, 1);
  })();
  const v0 = varying(r0), v1 = varying(row(1)), v2 = varying(row(2)), v3 = varying(row(3)), v4 = varying(row(4));
  const footprint = Fn(() => {
    const world2 = texelWorld();
    const p = world2.sub(v0.xy).toVar();
    p.subAssign(round(p.div(SIZE)).mul(SIZE));
    p.assign(vec2(p.x.mul(v4.x), p.y));
    const rad = max(v0.z, 1e-3), el = max(v0.w, 1e-3);
    const along2 = p.x.mul(v1.x).add(p.y.mul(v1.y)), flat = rad.mul(el.sub(1).max(0));
    const q = vec2(sign2(along2).mul(max(abs(along2).sub(flat), 0)).div(rad), p.y.mul(v1.x).sub(p.x.mul(v1.y)).div(rad));
    const d = length(q);
    const dir = q.div(max(d, 1e-4));
    const seed = v2.w;
    const wob = float(1).add(v2.z.mul(0.22).mul(vnoise2(dir.mul(2.7).add(seed)).sub(0.5).mul(2)));
    const dn = d.div(wob);
    const core = smoothstep2(v3.x, v4.y, dn).oneMinus();
    const core2 = smoothstep2(v4.z, v4.w, dn).oneMinus();
    const ringArg = dn.sub(v3.y).mul(v3.z);
    const ring = exp(ringArg.mul(ringArg).negate()).mul(dn.lessThan(1.6).select(float(1), float(0)));
    const grain2 = vnoise2(world2.mul(5.3)).mul(0.2).add(vnoise2(world2.mul(13.7).add(3.1)).mul(0.08)).add(0.86);
    return vec3(core, ring.mul(grain2), core2);
  });
  const mkMat = (name) => {
    const m = new NodeMaterial();
    m.name = name;
    m.depthTest = false;
    m.depthWrite = false;
    m.toneMapped = false;
    m.fog = false;
    m.side = DoubleSide;
    return m;
  };
  const maxMat = mkMat("frostburn.deform.max");
  maxMat.vertexNode = brushVertex;
  maxMat.fragmentNode = Fn(() => {
    const f = footprint();
    return vec4(v1.z.mul(f.x), v1.w.mul(f.y), v2.x.mul(f.z), v2.y.mul(f.x));
  })();
  maxMat.transparent = true;
  maxMat.blending = CustomBlending;
  maxMat.blendEquation = MaxEquation;
  maxMat.blendSrc = OneFactor;
  maxMat.blendDst = OneFactor;
  maxMat.blendEquationAlpha = MaxEquation;
  maxMat.blendSrcAlpha = OneFactor;
  maxMat.blendDstAlpha = OneFactor;
  const mulMat = mkMat("frostburn.deform.mul");
  mulMat.vertexNode = brushVertex;
  mulMat.fragmentNode = Fn(() => {
    const f = footprint();
    const give = clamp2(v1.z.negate(), 0, 1).mul(f.x), unpack = clamp2(v2.x.negate(), 0, 1).mul(f.x);
    return vec4(give.oneMinus(), v3.w.mul(f.x).oneMinus(), unpack.oneMinus(), 1);
  })();
  mulMat.transparent = true;
  mulMat.blending = CustomBlending;
  mulMat.blendEquation = AddEquation;
  mulMat.blendSrc = DstColorFactor;
  mulMat.blendDst = ZeroFactor;
  mulMat.blendEquationAlpha = AddEquation;
  mulMat.blendSrcAlpha = DstAlphaFactor;
  mulMat.blendDstAlpha = ZeroFactor;
  const clearGeo = quadGeo();
  const rectAttr = new InstancedBufferAttribute(new Float32Array(4 * 4), 4);
  rectAttr.setUsage(DynamicDrawUsage);
  clearGeo.setAttribute("rect", rectAttr);
  const clearMat = mkMat("frostburn.deform.clear");
  clearMat.vertexNode = Fn(() => {
    const r = attribute("rect", "vec4");
    const px2 = mix(r.xy, r.zw, positionGeometry.xy.mul(0.5).add(0.5));
    return vec4(px2.x.div(RES).mul(2).sub(1), float(1).sub(px2.y.div(RES).mul(2)), 0, 1);
  })();
  clearMat.fragmentNode = vec4(0, 0, 0, 0);
  clearMat.blending = NoBlending;
  const brushScene = new Scene();
  const brushGeo = quadGeo();
  const clearMesh = new Mesh(clearGeo, clearMat), maxMesh = new Mesh(brushGeo, maxMat), mulMesh = new Mesh(brushGeo, mulMat);
  clearMesh.renderOrder = 0;
  maxMesh.renderOrder = 1;
  mulMesh.renderOrder = 2;
  for (const m of [clearMesh, maxMesh, mulMesh]) {
    m.frustumCulled = false;
    m.matrixAutoUpdate = false;
    brushScene.add(m);
  }
  const dummyCam = new OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const uAval = uniform(0), uSlow = uniform(0), uTick = uniform(0);
  const two = (a) => vec2(a[0], a[1]);
  const relaxMat = mkMat("frostburn.deform.relax");
  relaxMat.blending = NoBlending;
  const relaxCell = (px2, c, e, w, n, s, up) => {
    const world2 = texelWorld();
    const mA = maps.matASample(world2, float(0)), mB = maps.matBSample(world2, float(0));
    const soft = maps.softness(mA, mB), sand = mA.r.oneMinus(), D = soft.mul(SURF);
    const softS = max(soft, 0.02), DS2 = max(D, 3e-3);
    const lerp22 = (a2) => mix(float(a2[0]), float(a2[1]), sand);
    const r = c.r.toVar(), g = c.g.toVar(), b = c.b.toVar(), a = c.a.toVar();
    const net2 = (q) => q.g.mul(soft).sub(q.r.mul(D));
    const hc = net2(c), T2 = lerp22(cfg.repose).mul(TEXEL);
    const flow = (q) => {
      const d = net2(q).sub(hc);
      return max(d.sub(T2), 0).sub(max(d.negate().sub(T2), 0));
    };
    const dH = flow(e).add(flow(w)).add(flow(n)).add(flow(s)).mul(uAval).mul(soft.greaterThan(0.02).select(float(1), float(0)));
    const gain2 = max(dH, 0), fill2 = min(r.mul(D), gain2);
    r.subAssign(fill2.div(DS2));
    g.addAssign(gain2.sub(fill2).div(softS));
    const loss = max(dH.negate(), 0), take = min(g.mul(soft), loss);
    g.subAssign(take.div(softS));
    r.addAssign(loss.sub(take).div(DS2));
    const lapR = e.r.add(w.r).add(n.r).add(s.r).sub(c.r.mul(4)), lapG = e.g.add(w.g).add(n.g).add(s.g).sub(c.g.mul(4));
    r.addAssign(lapR.mul(min(lerp22(cfg.diffPress).mul(uSlow), 0.2)));
    g.addAssign(lapG.mul(min(lerp22(cfg.diffBerm).mul(uSlow), 0.2)));
    const kw = min(lerp22(cfg.windInfill).mul(uSlow), 0.2);
    r.assign(mix(r, min(r, up.r), kw));
    g.assign(mix(g, up.g, kw.mul(0.6)));
    r.mulAssign(exp(uSlow.negate().div(lerp22(cfg.tauPress))));
    g.mulAssign(exp(uSlow.negate().div(lerp22(cfg.tauBerm))));
    b.mulAssign(exp(uSlow.negate().div(lerp22(cfg.tauComp))));
    a.mulAssign(exp(uSlow.negate().div(mix(float(cfg.tauScar[0]), float(cfg.tauScar[1]), sand.mul(soft)))));
    const out = vec4(r, g, b, a).toVar();
    const ulp = exp2(floor(log22(max(out, vec4(1e-4)))).sub(10));
    const rnd3 = vec4(hash21(px2.add(uTick.mul(17.13))), hash21(px2.add(uTick.mul(7.71)).add(91.7)), hash21(px2.add(uTick.mul(3.37)).add(41.3)), hash21(px2.add(uTick.mul(11.9)).add(13.1)));
    const changed = abs(out.sub(c)).greaterThan(vec4(0));
    out.addAssign(changed.select(rnd3.sub(0.5).mul(ulp), vec4(0)));
    return clamp2(out, vec4(0), vec4(1, cfg.maxBerm, 1, 1));
  };
  relaxMat.fragmentNode = Fn(() => {
    const px2 = screenCoordinate.xy, uv2 = px2.div(RES), t = 1 / RES;
    const tap = (dx, dy) => prevNode.sample(uv2.add(vec2(dx * t, dy * t))).level(0).toVar();
    const c = tap(0, 0), e = tap(1, 0), w = tap(-1, 0), n = tap(0, -1), s = tap(0, 1);
    const up = vec4(0).toVar();
    If(uSlow.greaterThan(0), () => {
      up.assign(prevNode.sample(uv2.sub(two(cfg.wind).mul(1.6 * t))).level(0));
    });
    const neighbours = e.rg.add(w.rg).add(n.rg).add(s.rg).add(up.rg);
    const result = vec4(0).toVar();
    // Empty cells only change if a neighbour can move material into them.
    If(dot(c, vec4(1)).add(dot(neighbours, vec2(1))).greaterThan(0), () => {
      result.assign(relaxCell(px2, c, e, w, n, s, up));
    });
    return result;
  })();
  const maskOpt = {
    type: UnsignedByteType,
    format: RGBAFormat,
    depthBuffer: false,
    generateMipmaps: false,
    minFilter: NearestFilter,
    magFilter: NearestFilter,
    wrapS: RepeatWrapping,
    wrapT: RepeatWrapping,
    colorSpace: NoColorSpace,
    samples: 0
  };
  const maskRT = [new RenderTarget(MASK, MASK, maskOpt), new RenderTarget(MASK, MASK, maskOpt)];
  maskRT[0].texture.name = "frostburn.deform.cells";
  maskRT[1].texture.name = "frostburn.deform.occupied";
  const occSrc = texture(rt[0].texture), cellsNode = texture(maskRT[0].texture), maskNode = texture(maskRT[1].texture);
  const dirtyCells = sparse ? new DataTexture(new Uint8Array(MASK * MASK), MASK, MASK, RedFormat, UnsignedByteType) : null;
  const maskReady = uniform(0);
  const activeCell = (tile) => textureLoad(dirtyCells, tile).r.greaterThan(0)
    .or(maskReady.greaterThan(0).and(textureLoad(maskRT[1].texture, tile).r.greaterThan(0)));
  if (sparse) dirtyCells.needsUpdate = true;
  let dirtyPending = false;
  function markBrushTiles(x, z, extent) {
    if (!sparse) return;
    // Cover all rasterized brush pixels, then include tiles a relaxation could reach.
    const reach = extent / MASK_CELL + 1 + 3 * TEXEL / MASK_CELL;
    const x0 = Math.floor(x / MASK_CELL - reach), z0 = Math.floor(z / MASK_CELL - reach);
    const nx = Math.min(MASK, Math.floor(x / MASK_CELL + reach) - x0 + 1);
    const nz = Math.min(MASK, Math.floor(z / MASK_CELL + reach) - z0 + 1);
    const data = dirtyCells.image.data;
    for (let dz = 0; dz < nz; dz++) {
      const row = mod2(z0 + dz, MASK) * MASK;
      for (let dx = 0; dx < nx; dx++) data[row + mod2(x0 + dx, MASK)] = 255;
    }
    dirtyPending = true;
  }
  let relaxScene;
  const tiles = sparse ? quadGeo() : null;
  const relaxQuad = sparse ? null : new QuadMesh(relaxMat);
  if (tiles) {
    tiles.instanceCount = MASK * MASK;
    const tileMesh = new Mesh(tiles, relaxMat);
    tileMesh.frustumCulled = false;
    tileMesh.matrixAutoUpdate = false;
    relaxScene = new Scene();
    relaxScene.add(tileMesh);
    relaxMat.vertexNode = Fn(() => {
      const index = int(instanceIndex);
      const row = index.div(int(MASK));
      const tile = ivec2(index.sub(row.mul(int(MASK))), row).toVar();
      const clip = vec4(2, 2, 0, 1).toVar();
      If(activeCell(tile), () => {
        const uv2 = vec2(tile).add(positionGeometry.xy.mul(0.5).add(0.5)).div(MASK);
        clip.assign(vec4(uv2.x.mul(2).sub(1), float(1).sub(uv2.y.mul(2)), 0, 1));
      });
      return clip;
    })();
  }
  const uMask = uniform(1);
  const cellsMat = mkMat("frostburn.deform.cells");
  cellsMat.blending = NoBlending;
  cellsMat.fragmentNode = Fn(() => {
    const base = floor(screenCoordinate.xy).mul(16);
    const sum = float(0).toVar();
    const measure = () => {
      for (let j = 0; j < 8; j++) for (let i = 0; i < 8; i++) {
        const v = abs(occSrc.sample(base.add(vec2(2 * i + 1, 2 * j + 1)).div(RES)).level(0));
        sum.addAssign(v.x.add(v.y).add(v.z).add(v.w));
      }
    };
    if (sparse) If(activeCell(ivec2(screenCoordinate.xy)), measure);
    else measure();
    return vec4(sum.greaterThan(0).select(float(1), float(0)), 0, 0, 1);
  })();
  const cellsQuad = new QuadMesh(cellsMat);
  const spreadMat = mkMat("frostburn.deform.occupied");
  spreadMat.blending = NoBlending;
  spreadMat.fragmentNode = Fn(() => {
    const uv2 = screenCoordinate.xy.div(MASK);
    const m = float(0).toVar();
    for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) m.assign(max(m, cellsNode.sample(uv2.add(vec2(i / MASK, j / MASK))).level(0).x));
    return vec4(m, 0, 0, 1);
  })();
  const spreadQuad = new QuadMesh(spreadMat);
  let maskDirty = true;
  function drawMask() {
    maskDirty = false;
    occSrc.value = rt[cur].texture;
    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(maskRT[0]);
    cellsQuad.render(renderer);
    renderer.setRenderTarget(maskRT[1]);
    spreadQuad.render(renderer);
    renderer.setRenderTarget(prevTarget);
    if (sparse) {
      maskReady.value = 1;
      if (dirtyPending) {
        dirtyCells.image.data.fill(0);
        dirtyCells.needsUpdate = true;
        dirtyPending = false;
      }
    }
    stats.maskRuns++;
  }
  const MC = 0.25, MN = Math.round(SIZE / MC);
  const mPress = new Float32Array(MN * MN), mBerm = new Float32Array(MN * MN);
  let mirrorDecay = 0;
  const sstep2 = (a, b, v) => {
    const t = Math.min(1, Math.max(0, (v - a) / (b - a)));
    return t * t * (3 - 2 * t);
  };
  function mirrorStamp(x, z, radius, elong, cs, sn, press, berm, shoulder, ringPos, ringSharp, erase, sq, coreEnd = 1) {
    const ext = radius * Math.max(elong, 1) * 1.6 / sq + MC;
    const i0 = Math.floor((x - ext) / MC), i1 = Math.floor((x + ext) / MC), j0 = Math.floor((z - ext) / MC), j1 = Math.floor((z + ext) / MC);
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const px2 = ((i + 0.5) * MC - x) * sq, pz2 = (j + 0.5) * MC - z;
      const al = px2 * cs + pz2 * sn, qx = Math.sign(al) * Math.max(Math.abs(al) - radius * Math.max(elong - 1, 0), 0) / radius, qz = (pz2 * cs - px2 * sn) / radius, d = Math.hypot(qx, qz);
      if (d > 1.6) continue;
      const k = mod2(j, MN) * MN + mod2(i, MN), core = 1 - sstep2(shoulder, coreEnd, d), ra = (d - ringPos) * ringSharp, ring = Math.exp(-ra * ra) * 0.86;
      if (press > 0) mPress[k] = Math.max(mPress[k], press * core);
      else if (press < 0) mPress[k] *= 1 + press * core;
      mBerm[k] = Math.max(mBerm[k] * (1 - erase * core), berm * ring);
    }
  }
  function mirrorClearStrips(c0x, c0z, c1x, c1z) {
    const h = MN / 2;
    const clearCols = (a, b) => {
      for (let I = a; I < b; I++) {
        const i = mod2(I, MN);
        for (let j = 0; j < MN; j++) {
          mPress[j * MN + i] = 0;
          mBerm[j * MN + i] = 0;
        }
      }
    };
    const clearRows = (a, b) => {
      for (let J2 = a; J2 < b; J2++) {
        const o = mod2(J2, MN) * MN;
        mPress.fill(0, o, o + MN);
        mBerm.fill(0, o, o + MN);
      }
    };
    const dxc = c1x - c0x, dzc = c1z - c0z;
    if (Math.abs(dxc) >= MN || Math.abs(dzc) >= MN) {
      mPress.fill(0);
      mBerm.fill(0);
      return;
    }
    if (dxc > 0) clearCols(c0x + h, c1x + h);
    else if (dxc < 0) clearCols(c1x - h, c0x - h);
    if (dzc > 0) clearRows(c0z + h, c1z + h);
    else if (dzc < 0) clearRows(c1z - h, c0z - h);
  }
  let ci = [0, 0];
  let started = false;
  const pendingClears = [];
  const LAP = Math.round(P / TEXEL);
  function addStrip(axis, a, b) {
    let n = b - a;
    if (n <= 0) return;
    if (n >= RES) {
      pendingClears.push([0, 0, RES, RES]);
      return;
    }
    const s = mod2(a, RES), first = Math.min(n, RES - s);
    const push = (p0, p1) => pendingClears.push(axis === 0 ? [p0, 0, p1, RES] : [0, p0, RES, p1]);
    push(s, s + first);
    if (n > first) push(0, n - first);
  }
  function moveWindow(x, z) {
    const nx = Math.round(wrapX(x) / TEXEL), nz = Math.round(z / TEXEL);
    if (!started) {
      started = true;
      ci = [nx, nz];
      pendingClears.push([0, 0, RES, RES]);
      mPress.fill(0);
      mBerm.fill(0);
      uCentre.value.set(nx * TEXEL, nz * TEXEL);
      return;
    }
    let dx = nx - ci[0];
    dx -= LAP * Math.round(dx / LAP);
    const dz = nz - ci[1];
    if (dx === 0 && dz === 0) return;
    const h = RES / 2, cx0 = ci[0], cz0 = ci[1], cx1 = cx0 + dx, cz1 = cz0 + dz;
    if (Math.abs(dx) >= RES || Math.abs(dz) >= RES) pendingClears.push([0, 0, RES, RES]);
    else {
      if (dx > 0) addStrip(0, cx0 + h, cx1 + h);
      else if (dx < 0) addStrip(0, cx1 - h, cx0 - h);
      if (dz > 0) addStrip(1, cz0 + h, cz1 + h);
      else if (dz < 0) addStrip(1, cz1 - h, cz0 - h);
    }
    const k = MC / TEXEL;
    mirrorClearStrips(Math.round(cx0 / k), Math.round(cz0 / k), Math.round(cx1 / k), Math.round(cz1 / k));
    ci = [nx, nz];
    uCentre.value.set(nx * TEXEL, nz * TEXEL);
  }
  let seedCounter = 0;
  const squeezeAt = (x, z) => cfg.squeeze ? Math.max(0.3, Math.min(1.1, (R - maps.heightCPU(x, Math.max(-HALF_L, Math.min(HALF_L, z)))) / R)) : 1;
  function brush(b) {
    const radius = b.radius ?? 0.3, elong = b.elongation ?? 1, yaw = b.yaw ?? 0;
    const cs = b.cos ?? Math.cos(yaw), sn = b.sin ?? Math.sin(yaw);
    const press = Math.max(-1, Math.min(1, (b.depth ?? 0) / SURF));
    const berm = Math.max(0, Math.min(cfg.maxBerm, b.berm ?? 0));
    const comp = Math.max(-1, Math.min(1, b.compression ?? 0)), scar = Math.max(0, Math.min(1, b.ice ?? 0));
    const shoulder = b.shoulder ?? 0.42, ringPos = b.ringPos ?? 1.04, ringSharp = b.ringSharp ?? 2.4;
    const erase = b.erase ?? (press > 0 ? 1 : 0);
    const coreEnd = Math.max(shoulder + 0.02, b.coreEnd ?? 1), cutShoulder = b.cutShoulder ?? shoulder, cutEnd = Math.max(cutShoulder + 0.02, b.cutEnd ?? coreEnd);
    const x = wrapX(b.x), z = b.z;
    const sq = squeezeAt(x, z);
    const ext = radius * Math.max(elong, 1) * 1.62 / sq;
    if (Math.abs(deltaX(x, uCentre.value.x)) > SIZE / 2 + ext || Math.abs(z - uCentre.value.y) > SIZE / 2 + ext) return false;
    mirrorStamp(x, z, radius, elong, cs, sn, press, berm, shoulder, ringPos, ringSharp, erase, sq, coreEnd);
    if (brushCount >= MAX_BRUSHES) {
      dropped++;
      return false;
    }
    const i = brushCount++, seed = b.seed ?? (0.37 * x + 0.71 * z + 0.618 * seedCounter++) % 100;
    const set = (r, a, c, d, e) => {
      const o = (r * MAX_BRUSHES + i) * 4;
      brushData[o] = a;
      brushData[o + 1] = c;
      brushData[o + 2] = d;
      brushData[o + 3] = e;
    };
    set(0, x, z, radius, elong);
    set(1, cs, sn, press, berm);
    set(2, comp, scar, b.edge ?? 1, seed);
    set(3, shoulder, ringPos, ringSharp, erase);
    set(4, sq, coreEnd, cutShoulder, cutEnd);
    markBrushTiles(x, z, ext);
    return true;
  }
  const rnd2 = (a, b, k) => {
    const s = Math.sin(a * 12.9898 + b * 78.233 + k * 37.719) * 43758.5453;
    return s - Math.floor(s);
  };
  const B4 = {
    halfLength: 0.7,
    halfWidth: 0.27,
    edgeHalfWidth: 0.2,
    // the slot brush is wider than the cut: press falls to nothing at CUT_AT of its radius (the wall sand slumps
    // from), compression crosses 0.5 there on a three-texel ramp (the crisp edge snow is cut along)
    pressShoulder: 0.3,
    cutAt: 0.73,
    cutShoulder: 0.46,
    rampWidth: 0.3,
    rampDepth: 0.55,
    rampShift: 0.17,
    berm: 0.06,
    bermRadius: 0.13,
    bermGap: 0.035,
    compression: 1,
    crumbs: 7,
    // per metre of trail, both lips together
    stepAlong: 0.14,
    stepLateral: 0.06,
    maxSub: 22,
    minSpeed: 0.15
  };
  let boardStamps = 0;
  let last = null, clodOwed = 0, crumbOwed = 0;
  function stampBoard(x, z, fx, fz, carve, speed, tx = fx, tz = fz, ds = 0.14) {
    const a = Math.abs(carve), side = carve >= 0 ? 1 : -1;
    const rx = -fz, rz = fx;
    const fast = Math.min(1, Math.max(0, (speed - 6) / 12)), sp = Math.min(1, 0.3 + speed / 5);
    const w = B4.halfWidth + (B4.edgeHalfWidth - B4.halfWidth) * a;
    const shift = side * a * (B4.halfWidth - w) * 0.9;
    const gx = x + rx * shift, gz = z + rz * shift, rb = w / B4.cutAt;
    const marked = brush({ x: gx, z: gz, radius: rb, elongation: (B4.halfLength + rb - w) / rb, cos: fx, sin: fz, depth: SURF, compression: B4.compression, edge: 0, shoulder: B4.pressShoulder, coreEnd: B4.cutAt, cutShoulder: B4.cutShoulder, cutEnd: 1, berm: 0, erase: 1 });
    if (marked && speed > B4.minSpeed && a > 0.02) boardStamps++;
    let outer = w;
    if (a > 0.08) {
      const rs = -side * B4.rampShift * a;
      brush({ x: gx + rx * rs, z: gz + rz * rs, radius: B4.rampWidth, elongation: B4.halfLength * 0.94 / B4.rampWidth, cos: fx, sin: fz, depth: SURF * B4.rampDepth * Math.min(1, a * 1.25), compression: 0.3 * a, edge: 0, shoulder: 0.06, berm: 0, erase: 1 });
      outer = Math.max(w, B4.rampShift * a + B4.rampWidth * 0.86);
    }
    const out = B4.berm * (0.5 + 1.25 * a) * (1 + 0.6 * fast) * sp, inn = B4.berm * Math.max(0.1, 0.5 - 0.45 * a) * sp;
    for (const s of [-1, 1]) {
      const outside = s === -side || a < 0.02;
      const amp = a < 0.02 ? B4.berm * 0.5 * sp : s === -side ? out : inn;
      const rad = B4.bermRadius * (outside ? 1 + 0.9 * a : 1), off = (s === -side ? outer : w) + B4.bermGap + rad * 0.35;
      brush({ x: gx + rx * off * s, z: gz + rz * off * s, radius: rad, elongation: B4.halfLength * 0.82 / rad, cos: tx, sin: tz, depth: 0, berm: amp, ringPos: 0, ringSharp: 1.35, edge: 0, erase: 0 });
    }
    crumbOwed += ds * B4.crumbs * sp;
    while (crumbOwed >= 1) {
      crumbOwed -= 1;
      const k = seedCounter++, s = rnd2(k, 2, 9) < 0.5 ? -1 : 1, edge = s === -side && a > 0.08 ? outer : w;
      const d = edge + 0.05 + 0.2 * rnd2(k, 4, 8) * rnd2(k, 6, 7), al = (rnd2(k, 8, 6) - 0.5) * 0.6, rad = 0.028 + 0.035 * rnd2(k, 10, 5);
      brush({ x: gx + rx * s * d + tx * al, z: gz + rz * s * d + tz * al, radius: rad, elongation: 1 + 1.4 * rnd2(k, 12, 4), yaw: rnd2(k, 14, 3) * 3.14, depth: 0, berm: 0.02 + 0.04 * rnd2(k, 16, 2), ringPos: 0, ringSharp: 1.5, edge: 1, erase: 0 });
    }
    if (a > 0.3 && speed > 4) {
      clodOwed += a * (0.5 + 0.7 * fast) * (ds / 0.14);
      while (clodOwed >= 1) {
        clodOwed -= 1;
        const k = seedCounter++, d = outer + 0.18 + 0.75 * rnd2(k, 3, 1) * rnd2(k, 5, 2) * (1 + fast), al = (rnd2(k, 7, 3) - 0.5) * 0.5, rad = 0.04 + 0.07 * rnd2(k, 9, 4);
        brush({ x: gx - rx * side * d + fx * al, z: gz - rz * side * d + fz * al, radius: rad, elongation: 1.2 + 1.6 * rnd2(k, 11, 5), yaw: Math.atan2(-rz * side, -rx * side) + (rnd2(k, 13, 6) - 0.5), depth: 0, berm: 0.015 + 0.045 * rnd2(k, 15, 7), ringPos: 0, ringSharp: 1.5, edge: 1, erase: 0 });
      }
    }
    if (a > 0.12) brush({ x: gx + rx * side * w * 0.5, z: gz + rz * side * w * 0.5, radius: 0.1, elongation: B4.halfLength * 0.5 / 0.1, cos: tx, sin: tz, ice: 0.5 + 0.5 * a, edge: 0, shoulder: 0.2, erase: 0 });
    else for (const s of [-1, 1]) brush({ x: x + rx * 0.125 * s, z: z + rz * 0.125 * s, radius: 0.09, elongation: B4.halfLength * 0.5 / 0.09, cos: tx, sin: tz, ice: 0.42, edge: 0, shoulder: 0.2, erase: 0 });
  }
  function board(rider) {
    if (!rider || !rider.present || !rider.grounded) {
      last = null;
      return;
    }
    const x = wrapX(rider.position[0]), z = rider.position[2];
    let fx = rider.forward[0], fz = rider.forward[2], fl = Math.hypot(fx, fz);
    if (fl < 1e-4) {
      fx = rider.velocity?.[0] ?? 0;
      fz = rider.velocity?.[2] ?? 1;
      fl = Math.hypot(fx, fz) || 1;
    }
    fx /= fl;
    fz /= fl;
    const carve = Math.max(-1, Math.min(1, (rider.carve ?? 0) * cfg.carveSign)), speed = rider.speed ?? 0;
    if (!last) {
      last = { x, z, fx, fz, carve };
      if (speed > B4.minSpeed) stampBoard(x, z, fx, fz, carve, speed);
      return;
    }
    const dx = deltaX(x, last.x), dz = z - last.z, dist = Math.hypot(dx, dz);
    if (dist > 8) {
      last = { x, z, fx, fz, carve };
      return;
    }
    if (dist < 0.01) return;
    const along2 = Math.abs(dx * fx + dz * fz), lat = Math.abs(dz * fx - dx * fz);
    const n = Math.max(1, Math.min(B4.maxSub, Math.ceil(Math.max(along2 / B4.stepAlong, lat / B4.stepLateral))));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      let hx = last.fx + (fx - last.fx) * t, hz = last.fz + (fz - last.fz) * t;
      const hl = Math.hypot(hx, hz) || 1;
      hx /= hl;
      hz /= hl;
      stampBoard(last.x + dx * t, last.z + dz * t, hx, hz, last.carve + (carve - last.carve) * t, speed, dx / dist, dz / dist, dist / n);
    }
    last = { x, z, fx, fz, carve };
    lastHeading = Math.atan2(fx, fz);
  }
  let lastHeading = 0;
  function impact({ x, z, speed = 6, radius, yaw }) {
    const s = Math.min(1.4, Math.max(0, speed / 12));
    const r = radius ?? 0.4 + 0.32 * Math.min(1.2, s), el = radius ? 1.1 : 1.75;
    const h = yaw ?? lastHeading, cs = Math.sin(h), sn = Math.cos(h);
    brush({ x, z, radius: r, elongation: el, cos: cs, sin: sn, depth: SURF * Math.min(1, 0.45 + 1.1 * s), berm: 0.05 + 0.1 * Math.min(1, s), compression: s >= 0.4 ? 1 : 0.42, ice: 0.12 * s, edge: 0.5, shoulder: 0.52, cutShoulder: 0.5, cutEnd: 1.1, ringPos: 1.14, ringSharp: 3.2 });
    const n = 9 + Math.floor(11 * Math.min(1, s));
    for (let i = 0; i < n; i++) {
      const ang = (i + rnd2(x, z, i + 2)) * (6.2832 / n), ca = Math.cos(ang), sa = Math.sin(ang);
      const dx = cs * ca * el - sn * sa, dz = sn * ca * el + cs * sa, dl = Math.hypot(dx, dz) || 1, fwd = Math.max(0, ca);
      const d = r * (1.25 + (0.5 + 1.1 * fwd) * rnd2(z, x, i + 9) * (0.6 + s)), rad = 0.04 + 0.075 * rnd2(x, z, i + 20) * (0.6 + 0.5 * s);
      brush({ x: x + dx / dl * d * Math.max(1, el * Math.abs(ca)), z: z + dz / dl * d * Math.max(1, el * Math.abs(ca)), radius: rad, depth: 0, berm: 0.015 + 0.045 * rnd2(x, z, i + 31) * (0.5 + s), cos: dx / dl, sin: dz / dl, elongation: 1.8 + 2.6 * rnd2(x, z, i + 44), ringPos: 0, ringSharp: 1.5, edge: 1, erase: 0 });
    }
    return r;
  }
  const jet = { charge: 0, strength: 0, x: 0, z: 0, called: false, clod: 0, phase: 0, radius: 1 };
  function blast({ x, z, height = 0, power = 1, dt = 1 / 60 }) {
    const hN = Math.min(1, Math.max(0, 1 - height / 6)), s = hN * hN * Math.min(1.5, Math.max(0, power));
    jet.called = true;
    if (s <= 1e-3) return;
    const moved = Math.hypot(deltaX(x, jet.x), z - jet.z);
    jet.charge = Math.min(1, jet.charge * Math.max(0, 1 - moved * 0.6) + s * dt * 1.6);
    jet.x = wrapX(x);
    jet.z = z;
    jet.strength += (s - jet.strength) * Math.min(1, dt * 8);
    const hQ = Math.round(hN * 6) / 6, radFull = 0.95 + 0.75 * (1 - hQ);
    const c = Math.max(jet.charge, 0.62 * Math.min(1, s * 1.3)), k = Math.min(1, 0.35 + 1.6 * s), rad0 = 0.55 + 0.75 * (1 - hN) + 0.4 * jet.charge;
    jet.radius = rad0;
    brush({ x, z, radius: rad0, depth: SURF * 0.62 * c * k, berm: 0.1 * c * k, compression: 0.15 * c, ice: 0.45 * c * k, yaw: jet.phase, edge: 0.45, shoulder: 0.86, ringPos: 1.07, ringSharp: 8 });
    brush({ x, z, radius: rad0 * 0.8, depth: SURF * c * k, berm: 0, compression: Math.min(1, 1.15 * jet.charge * k), ice: 0.9 * c * k, edge: 0.35, shoulder: 0.05, cutShoulder: 0.6, cutEnd: 1.05 });
    if (jet.charge > 0.3) for (const [m, amp] of [[1.55, 0.04], [1.95, 0.03], [2.4, 0.02]]) {
      const rr2 = radFull * m;
      brush({ x, z, radius: rr2, depth: 0, berm: amp * c * k, yaw: m, edge: 0.5, shoulder: 0.01, ringPos: 1, ringSharp: rr2 / 0.075, erase: 0, seed: 7.7 * m });
    }
    jet.clod += s * dt * 26;
    while (jet.clod >= 1) {
      jet.clod -= 1;
      const q = seedCounter++, ang = rnd2(x, q, 3) * 6.2832, d = rad0 * (1.3 + 1.7 * rnd2(z, q, 5) * rnd2(q, z, 6));
      brush({ x: x + Math.cos(ang) * d, z: z + Math.sin(ang) * d, radius: 0.035 + 0.06 * rnd2(q, x, 7), depth: 0, berm: 0.012 + 0.035 * rnd2(q, z, 8), cos: Math.cos(ang), sin: Math.sin(ang), elongation: 2 + 3.5 * rnd2(q, 1, 9), ringPos: 0, ringSharp: 1.5, erase: 0 });
    }
  }
  let relaxOwed = 0, slowOwed = 0, tick = 0, hasSurfaceMarks = false;
  const stats = { brushes: 0, relaxRuns: 0, clears: 0, dropped: 0, maskRuns: 0 };
  function flush() {
    const nClear = Math.min(4, pendingClears.length);
    if (pendingClears.length > 4) {
      pendingClears.length = 0;
      pendingClears.push([0, 0, RES, RES]);
    }
    const rects = pendingClears.splice(0, 4);
    for (let i = 0; i < rects.length; i++) rectAttr.array.set(rects[i], i * 4);
    if (rects.length) rectAttr.needsUpdate = true;
    clearGeo.instanceCount = rects.length;
    brushGeo.instanceCount = brushCount * 4;
    clearMesh.visible = rects.length > 0;
    maxMesh.visible = mulMesh.visible = brushCount > 0;
    stats.brushes = brushCount;
    stats.clears = nClear;
    stats.dropped = dropped;
    if (rects.length === 0 && brushCount === 0) return;
    if (brushCount > 0) {
      brushTex.needsUpdate = true;
      hasSurfaceMarks = true;
      if (sparse) dirtyCells.needsUpdate = true;
    }
    const prevTarget = renderer.getRenderTarget(), prevAuto = renderer.autoClear;
    renderer.autoClear = false;
    renderer.setRenderTarget(rt[cur]);
    renderer.render(brushScene, dummyCam);
    renderer.setRenderTarget(prevTarget);
    renderer.autoClear = prevAuto;
    brushCount = 0;
    dropped = 0;
    maskDirty = true;
  }
  function relax(aval, slow) {
    uAval.value = aval;
    uSlow.value = slow;
    uTick.value = tick++ % 4096;
    prevNode.value = rt[cur].texture;
    const prevTarget = renderer.getRenderTarget();
    renderer.setRenderTarget(rt[1 - cur]);
    if (sparse) renderer.render(relaxScene, dummyCam);
    else relaxQuad.render(renderer);
    renderer.setRenderTarget(prevTarget);
    cur = 1 - cur;
    stateNode.value = rt[cur].texture;
    stats.relaxRuns++;
    maskDirty = true;
  }
  function update(frame2) {
    const dt = Math.min(0.25, Math.max(0, frame2?.dt ?? 0));
    const rider = frame2?.rider;
    if (rider?.present) moveWindow(rider.position[0], rider.position[2]);
    else if (frame2?.view?.matrixWorld) moveWindow(frame2.view.originX ?? frame2.view.matrixWorld[12], frame2.view.matrixWorld[14]);
    else if (!started) moveWindow(0, 0);
    if (!jet.called) {
      jet.strength *= Math.max(0, 1 - dt * 5);
      jet.charge *= Math.max(0, 1 - dt * 0.8);
    }
    jet.called = false;
    jet.phase += dt * 19;
    uBlast.value.set(jet.x, jet.z, jet.strength, jet.phase % 6283.1853);
    uBlastR.value = jet.radius;
    flush();
    relaxOwed += dt;
    slowOwed += dt;
    if (relaxOwed >= 1 / cfg.relaxHz) {
      relaxOwed = Math.min(relaxOwed - 1 / cfg.relaxHz, 1 / cfg.relaxHz);
      let slow = 0;
      if (slowOwed >= 1) {
        slow = slowOwed;
        slowOwed = 0;
      }
      // Compile the first pass during the title, then skip work on the cleared surface.
      if (hasSurfaceMarks || stats.relaxRuns === 0) relax(cfg.avalanche, slow);
      else tick++;
    }
    if (maskDirty && (sparse || uMask.value > 0.5)) drawMask();
    mirrorDecay += dt;
    if (mirrorDecay > 4) {
      const kp = Math.exp(-mirrorDecay / cfg.tauPress[0]), kb = Math.exp(-mirrorDecay / cfg.tauBerm[0]);
      for (let i = 0; i < mPress.length; i++) {
        mPress[i] *= kp;
        mBerm[i] *= kb;
      }
      mirrorDecay = 0;
    }
  }
  function reset(seed = 0) {
    boardStamps = 0;
    seedCounter = seed >>> 0;
    pendingClears.length = 0;
    pendingClears.push([0, 0, RES, RES]);
    brushCount = 0;
    flush();
    relax(0, 0);
    pendingClears.push([0, 0, RES, RES]);
    flush();
    drawMask();
    hasSurfaceMarks = false;
    mPress.fill(0);
    mBerm.fill(0);
    last = null;
    jet.charge = jet.strength = 0;
  }
  const wrapDX = (d) => d.sub(round(d.div(P)).mul(P));
  const weight = (xz) => {
    const d = vec2(abs(wrapDX(xz.x.sub(uCentre.x))), abs(xz.y.sub(uCentre.y))).div(SIZE * 0.5);
    return smoothstep2(0.8, 0.96, max(d.x, d.y)).oneMinus();
  };
  const raw = (xz) => stateNode.sample(xz.div(SIZE)).level(0);
  const occupied = (xz, reach2) => {
    if (!(reach2 <= MASK_REACH)) return uMask.lessThanEqual(2);
    return maskNode.sample(xz.div(SIZE)).level(0).x.greaterThan(0).or(uMask.lessThan(0.5)).and(uMask.lessThan(1.5));
  };
  const state = (xz) => raw(xz).mul(weight(xz));
  const softness = (xz, lod = float(0)) => maps.softness(maps.matASample(xz, lod), maps.matBSample(xz, lod));
  const softDepth = (xz, lod = float(0)) => softness(xz, lod).mul(SURF);
  const cutK = (mA) => smoothstep2(0.4, 0.6, mA.x);
  const pressOf = (s, snow, half = 0.3) => max(s.x, smoothstep2(float(0.5).sub(half), float(0.5).add(half), s.z).mul(snow));
  const net = (s, soft, snow = float(0)) => s.g.mul(soft).sub(pressOf(s, snow).mul(soft).mul(SURF));
  const offset = (xz) => {
    const mA = maps.matASample(xz, float(0)), soft = maps.softness(mA, maps.matBSample(xz, float(0))), s = state(xz);
    return soft.mul(SURF).mul(pressOf(s, cutK(mA)).oneMinus()).add(s.g.mul(soft));
  };
  const ripple = (xz) => {
    const height = float(0).toVar();
    If(uBlast.z.notEqual(0), () => {
      const d = length(vec2(wrapDX(xz.x.sub(uBlast.x)), xz.y.sub(uBlast.y))).toVar();
      const env = smoothstep2(uBlastR.mul(0.75), uBlastR.mul(1.5), d).mul(exp(d.div(2.4).negate()));
      height.assign(uBlast.z.mul(0.016).mul(sin(d.mul(6.2832 / 0.4).sub(uBlast.w))).mul(env));
    });
    return height;
  };
  function sampleCPU(x, z) {
    const D = SURF * maps.depthCPU(x, z);
    if (Math.abs(deltaX(x, uCentre.value.x)) > SIZE * 0.4 || Math.abs(z - uCentre.value.y) > SIZE * 0.4) return D;
    const fx = wrapX(x) / MC - 0.5, fz = z / MC - 0.5, i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j;
    const at = (arr, a, b) => arr[mod2(b, MN) * MN + mod2(a, MN)];
    const bl = (arr) => at(arr, i, j) * (1 - u) * (1 - v) + at(arr, i + 1, j) * u * (1 - v) + at(arr, i, j + 1) * (1 - u) * v + at(arr, i + 1, j + 1) * u * v;
    return D * (1 - bl(mPress)) + bl(mBerm) * (D / SURF);
  }
  function warm() {
    const bc = brushGeo.instanceCount, cc = clearGeo.instanceCount, prevTarget = renderer.getRenderTarget(), prevAuto = renderer.autoClear;
    brushGeo.instanceCount = 0;
    clearGeo.instanceCount = 0;
    clearMesh.visible = maxMesh.visible = mulMesh.visible = true;
    renderer.autoClear = false;
    try {
      for (const t of rt) {
        renderer.setRenderTarget(t);
        renderer.render(brushScene, dummyCam);
      }
    } finally {
      renderer.setRenderTarget(prevTarget);
      renderer.autoClear = prevAuto;
      brushGeo.instanceCount = bc;
      clearGeo.instanceCount = cc;
      clearMesh.visible = maxMesh.visible = mulMesh.visible = false;
    }
  }
  return {
    brush,
    get boardStamps() { return boardStamps; },
    board,
    impact,
    blast,
    update,
    reset,
    sampleCPU,
    warm,
    dispose() {
      for (const target of [...rt, ...maskRT]) target.dispose();
      for (const material of [maxMat, mulMat, clearMat, relaxMat, cellsMat, spreadMat]) material.dispose();
      clearGeo.dispose();
      brushGeo.dispose();
      tiles?.dispose();
      brushTex.dispose();
      dirtyCells?.dispose();
    },
    nodes: { stateNode, uCentre, uBlast, uMask, occupied, MASK_REACH, weight, raw, state, softness, softDepth, net, offset, ripple, pressOf, cutK, SIZE, RES, TEXEL, SURF },
    surfaceOffset: SURF,
    size: SIZE,
    resolution: RES,
    texel: TEXEL,
    config: cfg,
    boardShape: B4,
    stats,
    maps,
    /** Debug: the texture materials currently read. */
    get texture() {
      return rt[cur].texture;
    },
    targets: rt,
    /** Debug: [cells, occupied] (see the occupancy mask). */
    maskTargets: maskRT,
    /** Debug: index into targets of the one last written. */
    get current() {
      return cur;
    }
  };
}

// src/render/terrain/index.js
init_space();
init_bend();
init_light();
init_worldmaps();

// src/render/terrain/detail.js
const ALPINE_MATERIAL_CHANNELS = ["snow", "rock", "ice", "wet", "water", "depth", "grass"];
const ALPINE_DETAIL_TEXTURES = [
  ["snow", 512, 4], ["sand", 512, 4], ["rock", 256, 2],
  ["grain", 512, 2], ["cliff", 512, 2], ["strata", 512, 2]
];
let alpineDetail;

// ATD1 contains Float64 gradient scales, Float32 terrain heights, the byte
// material grids, then the six original RGBA textures. All numbers are little-endian.
async function loadTerrainData() {
  const response = await fetch(new URL("./terrain-static.u8z", import.meta.url));
  if (!response.ok || !response.body) throw new Error("Alpine Drift terrain data could not be loaded");
  const bytes = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  const gradientBytes = 8 * ALPINE_DETAIL_TEXTURES.length;
  const heights = NX * NZ;
  const channels = MNX * MNZ;
  const rgbaBytes = ALPINE_DETAIL_TEXTURES.reduce((sum, [, size]) => sum + size * size * 4, 0);
  if (bytes.byteLength !== 4 + gradientBytes + heights * 4 + channels * ALPINE_MATERIAL_CHANNELS.length + rgbaBytes ||
      new DataView(bytes).getUint32(0) !== 0x41544431) {
    throw new Error("Alpine Drift terrain data is invalid");
  }
  const data = new DataView(bytes);
  let offset = 4 + gradientBytes;
  const height = new Float32Array(bytes, offset, heights);
  offset += height.byteLength;
  const material = { nx: MNX, nz: MNZ, dx: MSTEP, dz: MSTEP, x0: X0, z0: Z0 };
  for (const channel of ALPINE_MATERIAL_CHANNELS) {
    material[channel] = new Uint8Array(bytes, offset, channels);
    offset += channels;
  }
  alpineDetail = {};
  for (const [i, [name, size, anisotropy]] of ALPINE_DETAIL_TEXTURES.entries()) {
    const texels = new Uint8Array(bytes, offset, size * size * 4);
    offset += texels.byteLength;
    const texture2 = new DataTexture(texels, size, size, RGBAFormat, UnsignedByteType);
    texture2.wrapS = texture2.wrapT = RepeatWrapping;
    texture2.magFilter = LinearFilter;
    texture2.minFilter = LinearMipmapLinearFilter;
    texture2.generateMipmaps = true;
    texture2.anisotropy = anisotropy;
    texture2.colorSpace = NoColorSpace;
    texture2.needsUpdate = true;
    texture2.name = "frostburn.detail." + name;
    alpineDetail[name] = { texture: texture2, gradScale: data.getFloat64(4 + i * 8, true) };
  }
  applyValleyHeights(height, NX, X0, Z0);
  applyValleyMaterials(material);
  performance.mark("terrain-data.decoded");
  return { height, material };
}

// src/render/terrain/clipmap.js
init_space();
var HOLE_SHRINK = 3;
function clipmapParams(n = 160, levels = 9) {
  const base = P / (n * 2 ** (levels - 2));
  return { n, levels, base, ring0: n / 2 * base };
}
function buildClipmapGeometry(n = 160, levels = 9) {
  if (n % 8 !== 0) throw new Error("clipmap: n must be a multiple of 8");
  const row = n + 1, h = n / 2, hole = n / 4 - HOLE_SHRINK;
  const pos = new Float32Array(levels * row * row * 3);
  let o = 0;
  for (let l = 0; l < levels; l++) for (let j = -h; j <= h; j++) for (let i = -h; i <= h; i++) {
    pos[o++] = i;
    pos[o++] = l;
    pos[o++] = j;
  }
  const indices = new Uint32Array(6 * (n * n * levels - 4 * hole * hole * (levels - 1)));
  // Keep neighboring vertices close in the index stream for the GPU's vertex cache.
  const tile = 8;
  let next = 0;
  for (let l = 0; l < levels; l++) {
    const b = l * row * row;
    for (let z = -h; z < h; z += tile) for (let x = -h; x < h; x += tile) {
      for (let j = z; j < z + tile; j++) for (let i = x; i < x + tile; i++) {
        if (l > 0 && i >= -hole && i < hole && j >= -hole && j < hole) continue;
        const a = b + (j + h) * row + (i + h), c = a + 1, d = a + row, e = d + 1;
        indices[next++] = a;
        indices[next++] = d;
        if ((i + j) & 1) {
          indices[next++] = c;
          indices[next++] = c;
          indices[next++] = d;
          indices[next++] = e;
        } else {
          indices[next++] = e;
          indices[next++] = a;
          indices[next++] = e;
          indices[next++] = c;
        }
      }
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new BufferAttribute(pos, 3));
  geo.setIndex(new BufferAttribute(indices, 1));
  geo.boundingSphere = new Sphere(new Vector3(0, 0, 0), 1e6);
  geo.userData = { vertices: pos.length / 3, triangles: indices.length / 3 };
  return geo;
}
function clipmapVertex(centre, { n, levels, base }) {
  return Fn(() => {
    const g = positionGeometry.xz, level = positionGeometry.y;
    const spacing = float(base).mul(exp2(level));
    const snap = spacing.mul(2);
    const origin = floor(centre.div(snap).add(0.5)).mul(snap);
    const local = g.mul(spacing);
    const dC = abs(origin.add(local).sub(centre));
    const cheb = max(dC.x, dC.y).div(spacing.mul(n / 2));
    const last = level.greaterThan(levels - 1.5);
    const morph = clamp2(cheb.sub(0.66).div(0.16), 0, 1).mul(last.select(float(0), float(1)));
    const even = floor(g.mul(0.5)).mul(2).mul(spacing);
    const xz = origin.add(mix(local, even, morph));
    const prevSnap = base * 2 ** (levels - 1);
    const prevOrigin = floor(centre.x.div(prevSnap).add(0.5)).mul(prevSnap);
    const x = last.select(clamp2(xz.x, prevOrigin.sub(HALF_P), prevOrigin.add(HALF_P)), xz.x);
    const z = clamp2(xz.y, -HALF_L, HALF_L);
    return vec3(x, z, spacing.mul(morph.add(1)));
  })();
}

// src/render/terrain/shade.js
init_bend();

// src/render/grass/turf.js
init_space();
var turfTime = uniform(0);
var turfHandover = uniform(new Vector3(2.5, 12, 0));
var turfWind = uniform(1);
var TAU6 = Math.PI * 2;
var kx = (n) => TAU6 * n / P;
var TURF_TILE = { dry: 51.2, tuft: 51.2 };
var TURF_UV = {
  big: (xz) => xz.div(204.8),
  mid: (xz) => xz.div(25.6).add(vec2(0.31, 0.77)),
  dry: (xz) => xz.div(TURF_TILE.dry).add(vec2(0.63, 0.19)),
  tuft: (xz) => xz.div(TURF_TILE.tuft).add(vec2(0.21, 0.63))
};
function turfSamples(detail, xz, lod = 0) {
  const rockT = texture(detail.rock.texture), sandT = texture(detail.sand.texture);
  return {
    big: rockT.sample(TURF_UV.big(xz)).level(lod).w,
    mid: rockT.sample(TURF_UV.mid(xz)).level(lod).w,
    dry: rockT.sample(TURF_UV.dry(xz)).level(lod).w,
    tuft: sandT.sample(TURF_UV.tuft(xz)).level(lod).w
  };
}
function turfCover({ grassM, snowB, n }) {
  const edge = grassM.mul(grassM.oneMinus()).mul(4);
  const snowSide = smoothstep2(0.3, 0.7, snowB);
  const islands = n.mid.sub(0.5).mul(0.66).add(n.tuft.sub(0.5).mul(0.29));
  const tufts = n.tuft.sub(0.5).mul(0.59).add(n.mid.sub(0.5).mul(0.36));
  return smoothstep2(0.25, 0.74, grassM.add(mix(tufts, islands, snowSide).mul(edge).mul(0.69)));
}
function turfPatches({ grassM, gWide, snowB, wet, n }) {
  const wetK = smoothstep2(0.72, 0.93, wet);
  const snowSide = smoothstep2(0.3, 0.7, snowB);
  const lush = smoothstep2(0.4, 0.6, n.big.mul(0.75).add(n.dry.oneMinus().mul(0.25)).add(wetK.mul(0.4)));
  const dry = smoothstep2(0.55, 0.72, n.dry.add(snowSide.oneMinus().mul(0.1)).sub(wetK.mul(0.5)).sub(lush.mul(0.06)));
  const clover = smoothstep2(0.61, 0.69, n.mid).mul(dry.oneMinus());
  const fringe = smoothstep2(0.45, 0.97, grassM).oneMinus();
  return {
    wetK,
    snowSide,
    lush,
    dry,
    clover,
    straw: fringe.mul(snowSide.oneMinus()),
    // the sand side frays into dry straw
    frost: fringe.mul(snowSide),
    // the snow side is frost-nipped
    /** 1 along both edges of the strip, falling toward 0 down its middle (the riding line). */
    margin: smoothstep2(0.7, 0.99, gWide ?? grassM).oneMinus()
  };
}
function turfPalette(k) {
  let tip = mix(vec3(0.133, 0.198, 0.082), vec3(0.104, 0.172, 0.072), k.lush);
  let root = mix(vec3(0.063, 0.103, 0.047), vec3(0.052, 0.088, 0.042), k.lush);
  tip = mix(tip, vec3(0.163, 0.211, 0.087), k.dry);
  root = mix(root, vec3(0.082, 0.115, 0.049), k.dry);
  tip = mix(tip, vec3(0.106, 0.185, 0.077), k.clover);
  root = mix(root, vec3(0.050, 0.097, 0.045), k.clover);
  tip = mix(tip, vec3(0.248, 0.249, 0.112), k.straw.mul(0.55));
  root = mix(root, vec3(0.118, 0.134, 0.064), k.straw);
  tip = mix(tip, vec3(0.183, 0.238, 0.140), k.frost.mul(0.7));
  root = mix(root, vec3(0.080, 0.130, 0.077), k.frost.mul(0.55));
  const damp3 = mix(vec3(1), vec3(0.7, 0.86, 0.74), k.wetK);
  return { tip: tip.mul(damp3), root: root.mul(damp3) };
}
var turfHeight = (k) => mix(float(0.2), float(0.36), k.lush).mul(mix(float(1), float(0.7), k.dry)).mul(mix(float(1), float(0.68), k.clover)).mul(k.wetK.mul(0.3).add(1)).mul(mix(float(1), float(0.78), k.straw)).mul(mix(float(1), float(0.7), k.frost));
const turfPressedTip = (tip) => tip.mul(vec3(1.12, 1.09, 0.98)).add(0.008);
function turfGust(xz, time2 = turfTime) {
  const x = xz.x, z = xz.y;
  const warp = sin(x.mul(kx(5)).add(time2.mul(0.11))).mul(16).add(sin(x.mul(kx(13)).sub(time2.mul(0.07)).add(1.3)).mul(6));
  const a = fract(z.sub(time2.mul(12)).add(warp).div(64));
  const front = smoothstep2(0.9, 1, a).oneMinus().mul(pow(smoothstep2(0.18, 0.93, a), 2));
  const gusty = sin(x.mul(kx(9)).add(z.mul(0.031)).add(time2.mul(0.05))).mul(0.4).add(0.6);
  const rip = sin(z.sub(time2.mul(7.5)).mul(TAU6 / 19).add(sin(x.mul(kx(31)).add(time2.mul(0.4))).mul(1.3))).mul(0.5).add(0.5);
  return front.mul(gusty).mul(0.82).add(rip.mul(rip).mul(0.15)).add(0.16).mul(turfWind);
}
function turfLight({ root, tip, t, L: L2, V, N: N3, gust, flat = float(0) }) {
  const g = pow(t, 1.3);
  const alb = mix(root, tip, g);
  const occ = mix(mix(float(0.4), float(1), smoothstep2(0, 0.75, t)), float(1), flat);
  const diff = clamp2(dot(N3, L2).add(0.55).div(1.55), 0, 1);
  const into = clamp2(dot(V, L2).negate(), 0, 1), into2 = into.mul(into);
  const front = alb.mul(diff).mul(into.mul(0.5).oneMinus());
  const through = tip.mul(vec3(1.14, 1.16, 0.69)).add(vec3(0.03, 0.035, 0)).mul(into2.mul(1.2).add(0.1)).mul(g);
  const sheen2 = vec3(0.47, 0.58, 0.34).mul(gust.mul(gust)).mul(t).mul(into2.mul(0.35).add(0.13));
  const fill2 = mix(alb, vec3(0.113, 0.164, 0.105), 0.25).mul(vec3(0.98, 1.04, 1.085)).mul(1.3).add(vec3(0.022, 0.034, 0.042)).mul(mix(float(0.55), float(1), t));
  return { direct: front.add(through).mul(occ).add(sheen2), fill: fill2, alb };
}
var TURF_MEAN_T = 0.62;
var FLOWER_COLOURS = [[0.83, 0.81, 0.70], [0.76, 0.51, 0.077], [0.53, 0.22, 0.32], [0.36, 0.27, 0.48], [0.67, 0.21, 0.094]];
function flowerDrift({ k, n, cover: cover2 }) {
  const drift = smoothstep2(0.5, 0.64, n.mid.mul(0.55).add(n.tuft.mul(0.45)));
  const density = drift.mul(0.43).add(0.009).mul(mix(float(0.22), float(1), k.margin)).mul(cover2);
  const band = fract(n.dry.mul(2.9).add(n.big.mul(2.3)));
  const cool = band.mul(2).add(2);
  const warm = mix(float(1.5), float(4.5), smoothstep2(0.34, 0.36, band));
  const mid = band.mul(2.2);
  const side = k.snowSide;
  const lead = mix(mix(warm, mid, smoothstep2(0.08, 0.4, side)), cool, smoothstep2(0.62, 0.92, side));
  return { density, lead: mix(lead, float(0.3), k.clover.mul(0.85)), drift };
}
function flowerColour(i) {
  const f = floor(clamp2(i, 0, 4.99));
  let c = vec3(...FLOWER_COLOURS[0]);
  for (let j = 1; j < FLOWER_COLOURS.length; j++) c = mix(c, vec3(...FLOWER_COLOURS[j]), smoothstep2(j - 0.5, j - 0.49, f));
  return c;
}

// src/render/terrain/shade.js
init_space();
var TILE = { snowA: 12.8, snowB: 3.2, sandA: 6.4, sandB: 51.2, rock: 8, rockBig: 204.8, rockMid: 25.6, grain: 1.6, cliff: 12.8, scree: 0.8, plate: 32, iceFine: 12.8 };
var ROT_A = [0.9, 0.4375];
var ROT_B = [0.95, -0.3125];
var turn2 = (xz, [c, s]) => vec2(xz.x.mul(c).add(xz.y.mul(s)), xz.y.mul(c).sub(xz.x.mul(s)));
var unturn = (g, [c, s]) => vec2(g.x.mul(c).sub(g.y.mul(s)), g.x.mul(s).add(g.y.mul(c)));
var SURFACE_TUNE = {
  snowBumpA: 0.085,
  snowBumpB: 0.014,
  // metres of relief the shading pretends the two snow layers have
  snowDrift: 0.11,
  // and the metre-scale drifts lying across the wind
  sandBumpA: 0.028,
  sandBumpB: 0.075,
  rockBump: 0.32,
  screeBump: 0.012,
  snowGeo: 0.045,
  sandGeo: 0.024,
  // metres (peak to peak) actually displaced near the rider
  snowGrain: 0.011,
  sandGrain: 7e-3,
  crumb: 0.03,
  // close-up tooth; crumb is the extra on loose thrown snow
  sparkle: 1,
  trenchShadow: 1,
  floorSun: 0.34,
  floorSunSand: 0.26
  // direct light a trench floor loses whatever the sun's heading (snow, sand)
};
function detailHeight({ detail, tune }) {
  const snowT = texture(detail.snow.texture), sandT = texture(detail.sand.texture);
  return (xz, sp, snowCov, soft) => {
    const height = float(0).toVar();
    // Both detail fades reach exactly zero on the coarse rings.
    If(sp.lessThan(0.42).and(soft.greaterThan(0)), () => {
      const snow = float(0).toVar(), sand = float(0).toVar();
      If(snowCov.greaterThan(0), () => {
        const lod = sp.div(TILE.snowA / 512).log2().max(0);
        snow.assign(snowT.sample(turn2(xz, ROT_A).div(TILE.snowA)).level(lod).r.sub(0.5).mul(tune.snowGeo).mul(smoothstep2(0.16, 0.42, sp).oneMinus()));
      });
      If(sp.lessThan(0.16).and(snowCov.lessThan(1)), () => {
        const lod = sp.div(TILE.sandA / 512).log2().max(0);
        sand.assign(sandT.sample(xz.div(TILE.sandA)).level(lod).r.sub(0.5).mul(tune.sandGeo).mul(smoothstep2(0.07, 0.16, sp).oneMinus()));
      });
      height.assign(mix(sand, snow, snowCov).mul(soft));
    });
    return height;
  };
}
const SCAN = { snow: 0, grass: 1, sand: 2, stone: 3, gravel: 4, wood: 5, iron: 6 };
function scanTile(map, tile, uv, normals = false) {
  // The padding repeats the tile on all sides. Unwrapped derivatives prevent
  // the fractional UV seam from selecting a coarse mip.
  const columns = normals ? 2 : 4;
  const k = vec2(0.75 / columns, 0.375);
  const origin = vec2((tile % columns + 0.125) / columns, 1 - (Math.floor(tile / columns) + 0.875) / 2);
  return map.sample(fract(uv).mul(k).add(origin))
    .grad(dFdx(uv).clamp(-0.14, 0.14).mul(k), dFdy(uv).clamp(-0.14, 0.14).mul(k));
}
function buildSurface({ maps, deform, detail, scans, propShadow, light, quality, vFlat, vSlope, vHaze = null, tune, uTime, castShadows = true }) {
  const dn = deform.nodes, SURF = dn.SURF, TEXEL = dn.TEXEL;
  const one3 = () => float(1);
  const terrainShadow2 = light.terrainShadow ?? one3;
  const dynamicShadow2 = castShadows && light.dynamicShadow || one3;
  const snowT = texture(detail.snow.texture), sandT = texture(detail.sand.texture), rockT = texture(detail.rock.texture), grainT = texture(detail.grain.texture), clfT = texture(detail.cliff.texture);
  const scan = texture(scans.surfaces), micro = texture(scans.normals);
  const gS = detail.snow.gradScale, gD = detail.sand.gradScale, gR = detail.rock.gradScale, gG = detail.grain.gradScale;
  const grad = (s) => s.yz.mul(2).sub(1);
  const marchTaps = [[0.08, 0.2, 0.34, 0.5], [0.06, 0.14, 0.24, 0.36, 0.5], [0.05, 0.11, 0.18, 0.26, 0.35, 0.45, 0.56, 0.7]][quality];
  const wrapX2 = (x) => x.sub(floor(x.div(P).add(0.5)).mul(P));
  return Fn(() => {
    const p = vec3(vFlat).toVar();
    const xz = p.xz;
    const ddx = dFdx(xz).toVar(), ddy = dFdy(xz).toVar();
    const fpMax = max(length(ddx), length(ddy)).toVar(), fpMin = min(length(ddx), length(ddy)).toVar();
    const hs = maps.heightSample(xz).toVar();
    const mA = maps.matASample(xz).toVar(), mB = maps.matBSample(xz).toVar();
    const slope = mix(hs.zw, vSlope.xy, vSlope.z).toVar(), sl = length(slope);
    const snowB = mA.x, rockM = mA.y, iceW = mA.z, wetM = mA.w, waterW = mB.x, soft = mB.y, curv = mB.z;
    const big = rockT.sample(xz.div(TILE.rockBig)).toVar();
    const mid = rockT.sample(xz.div(TILE.rockMid).add(vec2(0.31, 0.77))).toVar();
    const snA = snowT.sample(turn2(xz, ROT_A).div(TILE.snowA)).toVar(), snB = snowT.sample(turn2(xz, ROT_B).div(TILE.snowB).add(vec2(0.37, 0.11))).toVar();
    const sdB = sandT.sample(xz.div(TILE.sandB).add(vec2(0.21, 0.63))).toVar();
    const grn = grainT.sample(xz.div(TILE.grain)).toVar();
    const bedLift = big.w.sub(0.5).mul(7).add(mid.w.sub(0.5).mul(1.6)), bedSlip = big.x.sub(0.5).mul(11).add(mid.x.sub(0.5).mul(2.5));
    const snowFolds = p.x.mul(0.26).add(p.z.mul(-0.17)).add(bedLift.mul(2.2));
    const cliffY = p.y.add(mix(bedLift.mul(0.37), snowFolds, smoothstep2(0.35, 0.78, snowB)));
    const uvCfX = vec2(p.z.add(bedSlip.mul(0.45)), cliffY).div(9.45).toVar();
    const uvCfZ = vec2(p.x.add(bedSlip.mul(0.45)), cliffY).div(8.57).toVar();
    const uvScree = xz.div(TILE.scree).add(vec2(0.13, 0.57)).toVar();
    const uvPatch = turn2(xz, ROT_A).add(vec2(big.x, mid.x).sub(0.5).mul(0.92));
    const uvSnow = uvPatch.div(1.35).toVar(), uvTurf = uvPatch.div(2.92).toVar();
    const uvSand = turn2(xz, ROT_B).add(vec2(mid.w, big.w).sub(0.5).mul(2.7)).div(4.68).toVar();
    const uvCfTop = xz.div(TILE.iceFine).add(vec2(0.23, 0.61)).toVar(), uvPlate = xz.div(TILE.plate).add(vec2(0.41, 0.17)).toVar();
    const uvWv1 = xz.div(6.4).add(vec2(uTime.mul(0.011), uTime.mul(0.023))).toVar(), uvWv2 = vec2(xz.y, xz.x).div(3.2).add(vec2(uTime.mul(-0.019), uTime.mul(8e-3))).toVar();
    const uvDry = TURF_UV.dry(xz).toVar();
    const cfTop = vec4(0).toVar(), scree = vec4(0).toVar(), plate = vec4(0).toVar();
    const snowScan = vec3(0.39).toVar(), sandScan = vec3(0.30, 0.22, 0.15).toVar(), turfScan = vec3(0.14, 0.116, 0.052).toVar();
    const cliffX = vec3(0.24, 0.16, 0.10).toVar(), cliffZ = vec3(0.24, 0.16, 0.10).toVar();
    const nSnow = vec2(0).toVar(), nSand = vec2(0).toVar(), nTurf = vec2(0).toVar(), nWallX = vec2(0).toVar(), nWallZ = vec2(0).toVar();
    const wv1 = vec4(0).toVar(), wv2 = vec4(0).toVar();
    const blot = big.w.sub(0.5), blot2 = mid.w.sub(0.5);
    const band = snowB.mul(snowB.oneMinus()).mul(4);
    const patch = snA.w.sub(0.5).mul(0.17).add(blot2.mul(0.34)).add(float(0.5).sub(curv).mul(0.56));
    const snowCov = smoothstep2(0.28, 0.72, snowB.add(patch.mul(band))).toVar();
    const steep = smoothstep2(0.66, 1.02, sl.add(blot2.mul(0.3)).add(blot.mul(0.15)));
    const rockRaw = max(rockM, steep);
    const ledge = smoothstep2(0.95, 0.5, sl.add(blot2.mul(0.35))).mul(smoothstep2(0.5, -0.3, slope.y.negate().mul(0.6)).mul(0.5).add(0.5));
    const dust = ledge.mul(mix(float(0.35), float(0.8), snowCov)).mul(rockM.mul(0.6).oneMinus());
    const iceS = smoothstep2(0.46, 0.54, iceW.add(blot2.mul(0.2)).add(grn.w.sub(0.5).mul(0.05))), watS = smoothstep2(0.42, 0.58, waterW.add(grn.w.sub(0.5).mul(0.06)));
    const hard = iceS.oneMinus().mul(watS.oneMinus());
    const wRock = smoothstep2(0.3, 0.6, rockRaw.mul(dust.oneMinus()).add(blot2.mul(0.4)).add(grn.w.sub(0.5).mul(0.12))).mul(hard).toVar();
    const wallness = smoothstep2(0.75, 1.25, sl).toVar();
    const grassM = maps.grass(mB).toVar();
    const tn = { big: big.w, mid: mid.w, tuft: sdB.w };
    const turfCov = turfCover({ grassM, snowB, n: tn }).mul(smoothstep2(0.75, 1.1, sl).oneMinus()).toVar();
    const cover2 = wRock.oneMinus().mul(hard);
    const wTurf = turfCov.mul(cover2).toVar();
    const bare = cover2.mul(turfCov.oneMinus());
    const wSnow = snowCov.mul(bare).toVar();
    const bankMix = wetM.mul(1.15).mul(smoothstep2(0.21, 0.84, wetM).mul(0.64).add(0.36));
    const gravelMix = max(bankMix, smoothstep2(0.06, 0.38, snowB)
      .mul(smoothstep2(0.02, 0.35, grassM).mul(0.8).oneMinus())).min(1);
    const wGravel = snowCov.oneMinus().mul(bare).mul(gravelMix).toVar();
    const wSand = snowCov.oneMinus().mul(bare).mul(gravelMix.oneMinus()).toVar();
    const wIce = iceS.mul(watS.oneMinus()).toVar(), wWater = watS.toVar();
    const quad = (cond) => {
      const c = cond.select(float(1), float(0)).toVar();
      const w = c.add(abs(dFdx(c))).add(abs(dFdy(c))).toVar();
      return w.add(abs(dFdx(w))).add(abs(dFdy(w))).greaterThan(0).toVar();
    };
    const precise = fpMax.lessThan(0.48);
    const qSnow = quad(wSnow.greaterThan(0.015)), qSand = quad(wSand.greaterThan(0.015)), qRock = quad(wRock.greaterThan(0.015));
    const qScree = quad(wRock.add(wGravel).add(wTurf).greaterThan(0));
    const qIce = quad(wIce.greaterThan(0)), qWater = quad(wWater.greaterThan(0)), qTurf = quad(wTurf.greaterThan(2e-3));
    const dryS = vec4(0).toVar(), gravelScan = vec3(0.19, 0.15, 0.11).toVar();
    const scannedNormal = (tile, uv) => scanTile(micro, tile, uv, true).xy.mul(2).sub(1);
    If(qSnow, () => {
      snowScan.assign(scanTile(scan, SCAN.snow, uvSnow).rgb);
      If(precise, () => { nSnow.assign(scannedNormal(SCAN.snow, uvSnow)); });
    });
    If(qSand, () => {
      sandScan.assign(scanTile(scan, SCAN.sand, uvSand).rgb);
      If(precise, () => { nSand.assign(scannedNormal(SCAN.sand, uvSand)); });
    });
    If(qRock, () => {
      cliffX.assign(scanTile(scan, SCAN.stone, uvCfX).rgb);
      cliffZ.assign(scanTile(scan, SCAN.stone, uvCfZ).rgb);
      If(precise, () => {
        nWallX.assign(scannedNormal(SCAN.stone, uvCfX));
        nWallZ.assign(scannedNormal(SCAN.stone, uvCfZ));
      });
    });
    If(quad(wGravel.greaterThan(0.025)), () => {
      gravelScan.assign(scanTile(scan, SCAN.gravel, uvPatch.div(3.2)).rgb);
    });
    If(qScree, () => {
      scree.assign(grainT.sample(uvScree));
    });
    If(qIce, () => {
      cfTop.assign(clfT.sample(uvCfTop));
      plate.assign(clfT.sample(uvPlate));
    });
    If(qWater, () => {
      wv1.assign(grainT.sample(uvWv1));
      wv2.assign(grainT.sample(uvWv2));
    });
    If(qTurf, () => {
      dryS.assign(rockT.sample(uvDry));
      turfScan.assign(scanTile(scan, SCAN.grass, uvTurf).rgb);
      If(fpMax.lessThan(0.24), () => { nTurf.assign(scannedNormal(SCAN.grass, uvTurf)); });
    });
    const press = float(0).toVar(), berm = float(0).toVar(), comp = float(0).toVar(), scar = float(0).toVar();
    const gDef = vec2(0).toVar(), trench = float(1).toVar(), scarWide = float(0).toVar();
    const cutIn = float(0).toVar(), lip = float(0).toVar(), foot = float(0).toVar(), face = float(0).toVar();
    const L2 = light.sunDir(p).toVar();
    const softGeo = maps.softness(mA, mB);
    const cutK = dn.cutK(mA).toVar();
    const wgt = dn.weight(xz).toVar();
    If(wgt.greaterThan(2e-3), () => {
      const st = max(float(TEXEL), fpMin).toVar();
      const lh = length(L2.xz).max(1e-3), dir = L2.xz.div(lh).toVar(), tanE = L2.y.div(lh).toVar();
      const lit = float(1).toVar();
      const tapReach = Math.max(...marchTaps) + TEXEL;
      const live = dn.occupied(xz, tapReach).or(st.greaterThan(dn.MASK_REACH - TEXEL * 4));
      If(live, () => {
        const s0 = dn.raw(xz).toVar();
        const sx1 = dn.raw(xz.add(vec2(st, 0))).toVar(), sx0 = dn.raw(xz.sub(vec2(st, 0))).toVar();
        const sz1 = dn.raw(xz.add(vec2(0, st))).toVar(), sz0 = dn.raw(xz.sub(vec2(0, st))).toVar();
        const d2 = st.mul(2);
        const gc = vec2(sx1.z.sub(sx0.z), sz1.z.sub(sz0.z)).div(d2).toVar(), gl = length(gc).max(1e-4);
        const half = clamp2(gl.mul(fpMax).mul(0.8), 0.07, 0.45).toVar();
        const peOf = (q) => dn.pressOf(q, cutK, half);
        const t = clamp2(s0.z.sub(float(0.5).sub(half)).div(half.mul(2)), 0, 1).toVar();
        const cutS = t.mul(t).mul(t.mul(-2).add(3)).mul(cutK).toVar(), dcut = t.mul(t.oneMinus()).mul(3).div(half).mul(cutK);
        const pe = max(s0.x, cutS).toVar();
        press.assign(pe.mul(wgt));
        berm.assign(s0.y.mul(wgt));
        comp.assign(s0.z.mul(wgt));
        scar.assign(s0.w.mul(wgt));
        scarWide.assign(s0.w.mul(2).add(sx1.w.add(sx0.w).add(sz1.w).add(sz0.w)).mul(wgt).div(6));
        const gPress = select(cutS.greaterThan(s0.x), gc.mul(dcut), vec2(sx1.x.sub(sx0.x), sz1.x.sub(sz0.x)).div(d2));
        const gBerm = vec2(sx1.y.sub(sx0.y), sz1.y.sub(sz0.y)).div(d2);
        const gd = gBerm.sub(gPress.mul(SURF)).mul(softGeo).mul(wgt).toVar();
        gDef.assign(gd.mul(float(3.2).div(max(length(gd), 3.2))));
        const near = smoothstep2(0.5, 0.12, fpMax.mul(gl));
        cutIn.assign(cutS.mul(wgt));
        foot.assign(smoothstep2(0.96, 0.52, s0.z).mul(cutS).mul(wgt).mul(near));
        lip.assign(smoothstep2(0.1, 0.46, s0.z).mul(cutS.oneMinus()).mul(cutK).mul(wgt).mul(near));
        face.assign(dot(gc.div(gl), dir));
        const netOf = (q) => q.y.mul(softGeo).sub(peOf(q).mul(softGeo).mul(SURF));
        const h0 = s0.y.mul(softGeo).sub(pe.mul(softGeo).mul(SURF));
        If(fpMin.lessThan(0.09), () => {
          for (const d of marchTaps) {
            const q = dn.raw(xz.add(dir.mul(d))).toVar();
            const over = netOf(q).sub(h0).sub(tanE.mul(d));
            const pen = tanE.mul(d).mul(0.16).add(8e-3);
            lit.assign(min(lit, smoothstep2(pen, pen.negate(), over)));
          }
        });
      });
      const far = smoothstep2(0.03, 0.09, fpMin);
      trench.assign(mix(mix(float(1), lit, wgt.mul(tune.trenchShadow)), float(1), far));
    });
    const loose = max(clamp2(berm.mul(softGeo).mul(14), 0, 1).mul(press.oneMinus()), lip.mul(0.75));
    const packed = mix(clamp2(comp.mul(1.15), 0, 1), press, cutK).mul(softGeo.mul(4).min(1));
    const calm = max(press, packed.mul(0.85)).mul(0.9).oneMinus();
    const microFade = smoothstep2(0.12, 0.47, fpMax).oneMinus();
    const gSnow = unturn(nSnow, ROT_A).mul(microFade.mul(0.078))
      .add(unturn(grad(snA), ROT_A).mul(gS * tune.snowBumpA * 0.28 / TILE.snowA))
      .add(unturn(grad(snB), ROT_B).mul(gS * tune.snowBumpB * 0.34 / TILE.snowB));
    const gSand = unturn(nSand, ROT_B).mul(microFade.mul(0.22))
      .add(grad(sdB).mul(gD * tune.sandBumpB * 0.15 / TILE.sandB));
    const gTurf = unturn(nTurf, ROT_A).mul(smoothstep2(0.08, 0.24, fpMax).oneMinus().mul(0.39));
    const Nmacro = normalize2(vec3(slope.x.negate(), 1, slope.y.negate()));
    const tw = abs(Nmacro).pow(vec3(4)).toVar(), tws = tw.x.add(tw.y).add(tw.z);
    tw.divAssign(tws);
    const gRock = grad(scree).mul(gG * 6e-3 / TILE.scree).add(grad(mid).mul(gR * 0.1 / TILE.rockMid));
    const gScree = grad(scree).mul(gG * tune.screeBump / TILE.scree).add(grad(mid).mul(gR * 0.2 / TILE.rockMid));
    const gGrain = grad(grn).mul(gG / TILE.grain).mul(
      wSnow.mul(float(tune.snowGrain).mul(packed.mul(0.75).oneMinus()).add(loose.mul(tune.crumb))).add(wSand.mul(float(tune.sandGrain).add(loose.mul(tune.crumb * 0.5))))
    );
    const g = slope.add(gSnow.mul(wSnow).mul(calm)).add(gSand.mul(wSand).mul(calm)).add(gTurf.mul(wTurf)).add(gRock.mul(wRock)).add(gScree.mul(wGravel)).add(gDef).add(gGrain).toVar();
    const gWater = grad(wv1).mul(gG * 0.02 / 6.4).add(grad(wv2).mul(gG * 0.012 / 3.2));
    g.assign(mix(g, gWater, wWater));
    g.assign(mix(g, slope.add(unturn(grad(snB), ROT_B).mul(0.012)).add(gDef), wIce));
    const wall = vec3(0, nWallX.y, nWallX.x).mul(tw.x).add(vec3(nWallZ.x, nWallZ.y, 0).mul(tw.z))
      .mul(0.61).mul(microFade).mul(wRock).mul(wallness);
    const N3 = normalize2(normalize2(vec3(g.x.negate(), 1, g.y.negate())).add(wall)).toVar();
    const gFill = mix(slope.add(gDef), g, 0.35);
    const Nfill = normalize2(vec3(gFill.x.negate(), 1, gFill.y.negate()));
    const bent = bendPoint(p), toCam = cameraPosition.sub(bent), dist = length(toCam);
    const V = normalize2(bendTurn(toCam.div(dist.max(1e-3)), bendAngle(p).negate())).toVar();
    const sun = light.sunLight(p).toVar();
    const prop = propShadow.sample(propShadowUV(xz)).toVar();
    const terrainLit = terrainShadow2(p).toVar();
    const hill = terrainLit.mul(dynamicShadow2(p)).mul(prop.g.mul(terrainLit).oneMinus()).toVar();
    const trenchLit = mix(trench, float(1), float(0.12).mul(wSnow).add(float(0.08).mul(wSand)));
    const shadow2 = hill.mul(trenchLit).toVar();
    const NdotL = dot(N3, L2).toVar(), NdotV = dot(N3, V).max(1e-3).toVar();
    const H = normalize2(L2.add(V)), NdotH = dot(N3, H).max(0);
    const snowColour = vec3(0).toVar();
    If(wSnow.greaterThan(0), () => {
      const powder = snowScan.mul(1.92).add(0.12).clamp(0.56, 1);
      const snowAlb = mix(vec3(0.89, 0.93, 0.97), powder.mul(vec3(0.96, 0.985, 1.026)), 0.47)
        .mul(mix(float(0.9), float(1.07), blot2.add(0.5))).toVar();
      snowAlb.assign(mix(snowAlb, vec3(0.47, 0.64, 0.82), packed.mul(0.86)));
      snowAlb.assign(mix(snowAlb, vec3(0.62, 0.8, 0.98), scar.mul(0.6)));
      snowAlb.assign(mix(snowAlb, vec3(0.985, 0.99, 1), loose.mul(0.7)));
      snowColour.assign(snowAlb);
    });
    const sandColour = vec3(0).toVar();
    If(wSand.greaterThan(0), () => {
      const dust = mix(vec3(0.72, 0.438, 0.237), vec3(0.915, 0.692, 0.408),
        big.w.mul(0.66).add(mid.x.mul(0.24)).add(curv.sub(0.5).mul(0.54)).clamp(0, 1));
      const sandAlb = mix(dust, sandScan.mul(vec3(2.20, 2.12, 1.91)).add(0.057), 0.57).toVar();
      sandAlb.mulAssign(mix(vec3(1), vec3(0.6, 0.48, 0.4), wetM.mul(0.9)));
      sandAlb.mulAssign(mix(vec3(1), vec3(0.6, 0.5, 0.45), max(packed, press.mul(0.8))));
      sandAlb.assign(mix(sandAlb, vec3(0.97, 0.72, 0.42), loose.mul(0.3)));
      sandColour.assign(sandAlb);
    });
    const gravelColour = vec3(0).toVar();
    If(wGravel.greaterThan(0), () => {
      const grass = smoothstep2(0.52, 0.68, big.x.mul(0.6).add(snB.w.mul(0.5))).mul(band).mul(smoothstep2(0.8, 0.4, sl));
      const stone = smoothstep2(0.42, 0.62, scree.x), tintG = smoothstep2(0.3, 0.7, snowB);
      const gravAlb = mix(mix(vec3(0.3, 0.2, 0.13), vec3(0.14, 0.14, 0.15), tintG), mix(vec3(0.6, 0.44, 0.3), vec3(0.4, 0.38, 0.36), tintG), stone.mul(0.7).add(scree.w.mul(0.3))).mul(mid.x.mul(0.3).add(0.82)).toVar();
      gravAlb.assign(mix(gravAlb, gravelScan.mul(vec3(1.16, 1.23, 1.31)).add(0.035), 0.67));
      gravAlb.assign(mix(gravAlb, vec3(0.15, 0.21, 0.09), grass.mul(0.34)));
      gravAlb.mulAssign(mix(vec3(1), vec3(0.52, 0.5, 0.52), wetM.mul(0.8)));
      gravAlb.mulAssign(mix(vec3(1), vec3(0.55, 0.53, 0.55), packed));
      gravelColour.assign(gravAlb);
    });
    const rockColour = vec3(0).toVar();
    If(wRock.greaterThan(0), () => {
      const bedrock = cliffX.mul(tw.x).add(cliffZ.mul(tw.z)).add(gravelScan.mul(tw.y));
      const mineral = mix(vec3(0.31, 0.126, 0.068), vec3(0.68, 0.38, 0.211),
        smoothstep2(0.24, 0.71, blot.add(0.5).mul(0.75).add(blot2.mul(0.38))));
      const alpineStone = vec3(0.26, 0.31, 0.36);
      const chalk = dot(bedrock, vec3(0.23, 0.57, 0.20));
      const warm = bedrock.mul(vec3(1.45, 1.11, 0.94)).mul(0.69).add(mineral.mul(0.47));
      const cold = alpineStone.mul(chalk.mul(2.3).add(0.45));
      const damp = mix(float(1), float(0.58), wetM);
      const rockAlb = mix(warm, cold, smoothstep2(0.29, 0.72, snowB)).mul(damp);
      rockColour.assign(rockAlb);
    });
    const iceColour = vec3(0).toVar();
    const frost = float(0).toVar(), scratch = float(0).toVar();
    If(wIce.greaterThan(0), () => {
      const frostF = mid.w.mul(0.5).add(big.w.mul(0.3)).add(snA.x.mul(0.25)).add(grn.w.sub(0.5).mul(0.05)).add(snB.x.sub(0.5).mul(0.08));
      frost.assign(smoothstep2(0.71, 0.75, frostF).mul(0.8).add(smoothstep2(0.6, 0.73, frostF).mul(0.1)));
      const cut = (a, k, half) => {
        const w = float(half * k), aa = max(fpMax.mul(k * 1.2), 6e-3);
        return smoothstep2(w, w.add(aa), a).oneMinus().mul(smoothstep2(k * 0.5, k * 0.12, fpMax));
      };
      const kP = 24 / TILE.plate, kS = 24 / TILE.iceFine;
      const c1 = cut(plate.w, kP, 0.035).add(smoothstep2(kP * 0.16, 0, plate.w).mul(0.14));
      const c2 = cut(cfTop.w, kS, 0.012).mul(smoothstep2(0.5, 0.62, mid.w)).mul(0.6);
      const crack = max(c1, c2).clamp(0, 1).toVar();
      scratch.assign(smoothstep2(0.1, 0.5, scarWide));
      const deep = mix(vec3(0.012, 0.07, 0.13), vec3(0.035, 0.17, 0.26), plate.x.mul(0.6).add(big.w.mul(0.4)));
      const iceAlb = mix(mix(deep, vec3(0.5, 0.74, 0.86), crack.mul(0.85)), vec3(0.86, 0.91, 0.97), frost).toVar();
      iceAlb.assign(mix(iceAlb, vec3(0.92, 0.97, 1), scratch));
      iceColour.assign(iceAlb);
    });
    const waterAlb = mix(vec3(0.03, 0.2, 0.2), vec3(8e-3, 0.06, 0.085), smoothstep2(0.5, 0.95, waterW));
    const albedo = snowColour.mul(wSnow).add(sandColour.mul(wSand)).add(gravelColour.mul(wGravel)).add(rockColour.mul(wRock)).add(iceColour.mul(wIce)).add(waterAlb.mul(wWater)).toVar();
    const glaze = scar.mul(wSnow);
    const rough2 = float(0.62).sub(packed.mul(0.3)).sub(glaze.mul(0.25)).add(loose.mul(0.2)).mul(wSnow).add(mix(float(0.82), float(0.45), wetM).mul(wSand)).add(mix(float(0.7), float(0.28), wetM).mul(wGravel)).add(float(0.78).mul(wRock)).add(mix(mix(float(0.09), float(0.6), frost), float(0.7), scratch).mul(wIce)).add(float(0.06).mul(wWater)).add(float(0.9).mul(wTurf)).clamp(0.05, 1).toVar();
    const wrap2 = float(0.07).mul(wSnow).add(float(0.08).mul(wSand)).add(float(0.2).mul(wIce)).add(0.03);
    const mirror = wIce.mul(scratch.oneMinus()).mul(frost.oneMinus()).mul(0.6).add(glaze.mul(0.12)).add(wWater).add(wGravel.mul(wetM).mul(0.35));
    const diff = max(NdotL.add(wrap2).div(wrap2.add(1)), 0);
    const amb = light.skyAmbient(p, Nfill).toVar();
    const deepK = softGeo.mul(4).min(1);
    const ao = press.mul(deepK).mul(0.4).oneMinus().mul(foot.mul(0.5).oneMinus()).mul(mix(float(1), snA.x.mul(0.25).add(0.82), wSnow.mul(calm)));
    const shadeTint = vec3(0.74, 0.95, 1.16).mul(wSnow).add(vec3(1.02, 0.86, 1.08).mul(wSand)).add(vec3(1).mul(wGravel.add(wRock).add(wIce).add(wWater)));
    const cavity = press.mul(deepK).mul(float(tune.floorSun).mul(wSnow).add(float(tune.floorSunSand).mul(wSand)).add(0.1)).oneMinus().mul(foot.mul(face.negate().max(0).mul(0.4).add(0.3)).oneMinus());
    const graze = mix(vec3(0.8, 0.9, 1.1), vec3(1.04, 1, 0.95), smoothstep2(0.05, 0.62, NdotL));
    const sunTint = mix(vec3(1), graze, wSnow);
    const lum2 = (c) => dot(c, vec3(0.25, 0.6, 0.15));
    const inTrail = max(press.mul(deepK), trench.oneMinus()).mul(wSnow);
    const fill2 = mix(amb.mul(shadeTint), vec3(0.4, 0.66, 1.12).mul(lum2(amb)).mul(1.25), inTrail);
    const col2 = albedo.mul(sun.mul(sunTint).mul(diff).mul(shadow2).mul(cavity).add(fill2.mul(ao))).toVar();
    col2.addAssign(albedo.mul(sun).mul(hill).mul(foot.mul(face.max(0)).mul(0.3).add(lip.mul(0.14))).mul(wSnow));
    If(wTurf.greaterThan(2e-3), () => {
      const k = turfPatches({ grassM, snowB, wet: wetM, n: { ...tn, dry: dryS.w } });
      const pal = turfPalette(k);
      const track = max(press, comp).mul(smoothstep2(0.02, 0.3, fpMax).oneMinus()).toVar();
      const tip = mix(pal.tip, turfPressedTip(pal.tip), track);
      const far = turfLight({ root: pal.root, tip, t: float(TURF_MEAN_T), L: L2, V, N: Nmacro, gust: float(0.14), flat: track });
      const scanLuma = dot(turfScan, vec3(0.28, 0.55, 0.17));
      const scansGrade = scanLuma.mul(1.22).add(0.76)
        .mul(dot(N3, L2).sub(dot(Nmacro, L2)).mul(0.82).add(1));
      // Mip-filtered tufts stay legible after individual blades become subpixel.
      const tuftPattern = smoothstep2(0.27, 0.75, tn.tuft.mul(0.63).add(tn.mid.mul(0.37)));
      // Preserve tuft relief without tinting entire slopes at the texture repeat scale.
      const fieldVariation = mix(float(0.93), float(1.09), tuftPattern);
      const fineTurf = mix(float(0.90), float(1.10), smoothstep2(0.18, 0.82, grn.w));
      const mottle = mix(float(1), scansGrade, 0.80).mul(fieldVariation).mul(fineTurf);
      const farDirect = far.direct.mul(mottle);
      const farFill = far.fill.mul(mottle);
      const near = smoothstep2(turfHandover.x, turfHandover.y, dist).oneMinus().mul(turfHandover.z).mul(track.oneMinus());
      const soil = smoothstep2(0.56, 0.74, scree.x.mul(0.5).add(grn.w.mul(0.5)).add(k.dry.mul(0.08)).sub(k.lush.mul(0.06))).mul(0.4);
      const thatch = mix(pal.root, pal.tip, 0.48)
        .mul(scanLuma.mul(1.1).add(0.84))
        .mul(soil.mul(0.35).oneMinus());
      const nearDirect = thatch.mul(NdotL.max(0).mul(0.75).add(0.1)).mul(0.78);
      const direct = mix(farDirect, nearDirect, near), fillT = mix(farFill, thatch.mul(0.8), near);
      col2.addAssign(direct.mul(sun).mul(hill).add(fillT.mul(amb)).mul(wTurf));
    });
    const sky = (light.skyColour ? light.skyColour(p) : amb).toVar();
    If(wSnow.greaterThan(0), () => {
      col2.addAssign(snowColour.mul(vec3(0.42, 0.65, 1.06)).mul(lum2(sky)).mul(trench.oneMinus()).mul(hill.mul(0.6).add(0.4)).mul(wSnow).mul(0.9));
      const thin = clamp2(loose.mul(0.8).add(snA.x.sub(0.55).mul(1.4).max(0)).add(curv.sub(0.55).mul(2.5).max(0)), 0, 1);
      const back = pow(saturate(dot(V, normalize2(L2.add(N3.mul(0.32))).negate())), mix(float(6), float(3), thin)).mul(mix(float(0.22), float(1), thin));
      const bleed = exp(dot(Nmacro, L2).mul(4.2).pow(2).negate()).mul(0.16).mul(max(press, loose).oneMinus());
      col2.addAssign(sun.mul(vec3(0.62, 0.8, 1).mul(back).add(vec3(1, 0.5, 0.42).mul(bleed))).mul(snowColour).mul(wSnow).mul(mix(float(0.45), float(1), shadow2)));
    });
    const a2 = rough2.mul(rough2).max(0.03), sharp = float(2).div(a2.mul(a2)).sub(2);
    const fres = pow(float(1).sub(dot(H, V).max(0)), 5);
    const f0 = float(0.03).add(mirror.mul(0.03));
    const spec = pow(NdotH, sharp).mul(sharp.add(2).mul(0.125)).mul(mix(f0, float(1), fres)).mul(NdotL.max(0));
    col2.addAssign(sun.mul(spec).mul(shadow2).mul(wRock.mul(0.7).oneMinus()).mul(wTurf.oneMinus()));
    const fresV = pow(float(1).sub(NdotV), 5).mul(0.94).add(0.06);
    col2.addAssign(sky.mul(1.6).mul(fresV).mul(mirror));
    const xw = vec2(wrapX2(xz.x), xz.y);
    const glint = (cell, sharpness, density) => {
      const out = float(0).toVar();
      If(fpMax.lessThan(cell * 1.6), () => {
        const id = floor(xw.div(cell)).toVar(), r = hash222(id).toVar();
        const c = id.add(0.5).add(r.sub(0.5).mul(0.7)).mul(cell);
        const rad = clamp2(fpMax.mul(1), cell * 0.05, cell * 0.32);
        const q = xw.sub(c).div(rad), disc = saturate(float(1).sub(dot(q, q))).toVar();
        If(disc.greaterThan(0), () => {
          const r22 = hash222(id.add(vec2(19.73, 7.31))).toVar();
          const ang = r.y.mul(6.2832), tilt2 = r22.y.mul(r22.y).mul(0.95).add(0.04);
          const facet = normalize2(N3.add(vec3(ang.cos(), 0, ang.sin()).mul(tilt2)));
          const fade = smoothstep2(cell * 0.45, cell * 1.6, fpMax).oneMinus();
          out.assign(disc.mul(pow(saturate(dot(facet, H)), sharpness)).mul(r22.x.lessThan(density).select(float(1), float(0))).mul(fade));
        });
      });
      return out;
    };
    const gate2 = smoothstep2(0, 0.25, NdotL).toVar();
    const sunOn = gate2.mul(shadow2).greaterThan(0);
    const sparkle = vec3(0).toVar();
    If(wSnow.add(wIce).greaterThan(0.02).and(sunOn), () => {
      const glSnow = glint(0.045, 165, 0.50).add(glint(0.122, 178, 0.33).mul(0.73))
        .add(glint(0.258, 284, 0.18).mul(0.42));
      sparkle.addAssign(glSnow.mul(wSnow.mul(packed.mul(0.6).oneMinus()).mul(loose.mul(0.8).add(1))).mul(vec3(1, 0.99, 0.97).mul(7.4)).add(glSnow.mul(wIce).mul(frost).mul(vec3(3))));
    });
    If(wSand.greaterThan(0.02).and(sunOn), () => {
      const glSand = glint(0.06, 200, 0.34);
      sparkle.addAssign(glSand.mul(wSand).mul(vec3(1, 0.86, 0.6).mul(2.4)));
    });
    col2.addAssign(sun.mul(sparkle).mul(gate2).mul(shadow2).mul(tune.sparkle));
    col2.mulAssign(prop.b.oneMinus());
    if (vHaze) return col2.mul(vHaze.transmit).add(vHaze.inscatter);
    return light.haze(col2, p);
  })();
}

// src/render/terrain/index.js
var TERRAIN_QUALITY = [
  { n: 128, levels: 9 },
  // 6.25 cm under the board, 4 trench-shadow taps
  { n: 160, levels: 9 },
  // 5 cm, 7 taps (default)
  { n: 192, levels: 9 }
  // 4.2 cm under the board
];
function initTerrain(stage, world, deform, opts = {}) {
  const maps = getWorldMaps(world);
  const detail = alpineDetail;
  const propShadow = texture(opts.propShadowMap);
  const tune = { ...SURFACE_TUNE, ...opts.tune || {} };
  const dn = deform.nodes, SURF = dn.SURF, TEXEL = dn.TEXEL;
  const uCentre = uniform(new Vector2(0, 0));
  const uTime = uniform(0);
  const state = { quality: -1, mesh: null, material: null, params: null };
  const detH = detailHeight({ detail, tune });
  function build2(quality) {
    const q = Math.max(0, Math.min(2, quality | 0));
    if (q === state.quality) return;
    const params = clipmapParams(TERRAIN_QUALITY[q].n, TERRAIN_QUALITY[q].levels);
    const geo = buildClipmapGeometry(params.n, params.levels);
    const cv = clipmapVertex(uCentre, params);
    const surf = Fn(() => maps.surface(cv.xy, cv.z))();
    const flat = Fn(() => {
      const xz = cv.xy, sp = cv.z;
      const mLod = maps.matLod(sp);
      const mA = maps.matASample(xz, mLod), mB = maps.matBSample(xz, mLod);
      const soft = maps.softness(mA, mB);
      const press = float(0).toVar(), berm = float(0).toVar();
      const w = dn.weight(xz).mul(smoothstep2(0.5, 1, sp).oneMinus());
      If(w.greaterThan(2e-3).and(dn.occupied(xz, 0.75 + TEXEL)), () => {
        const o = max(sp.mul(0.75), TEXEL * 0.5);
        const acc = vec3(0).toVar();
        for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) acc.addAssign(dn.raw(xz.add(vec2(i, j).mul(o))).xyz.mul((2 - Math.abs(i)) * (2 - Math.abs(j)) / 16));
        press.assign(dn.pressOf(acc, dn.cutK(mA), sp.mul(3.2).clamp(0.16, 0.45)).mul(w));
        berm.assign(acc.y.mul(w));
      });
      const d = detH(xz, sp, smoothstep2(0.4, 0.6, mA.x), soft);
      const y = surf.x.add(soft.mul(SURF).add(d).mul(press.oneMinus())).add(berm.mul(soft)).add(dn.ripple(xz).mul(soft));
      return vec3(xz.x, y, xz.y);
    })();
    const vFlat = varying(flat, "fbFlat");
    const vSlope = varying(vec3(surf.y, surf.z, maps.nearSlope(cv.z)), "fbSlope");
    const bent = bendPoint(flat);
    const vHaze = { transmit: varying(hazeTransmit(bent, float(1)), "fbAirT"), inscatter: varying(hazeInscatter(bent, float(1)), "fbAirS") };
    const material = new MeshBasicNodeMaterial({ fog: false });
    material.name = "frostburn.terrain";
    material.vertexNode = cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(bent, 1));
    material.colorNode = buildSurface({ maps, deform, detail, scans: opts.scans, propShadow, light: light_exports, quality: q, vFlat, vSlope, vHaze, tune, uTime, castShadows: opts.dynamicShadow !== false });
    const mesh = new Mesh(geo, material);
    mesh.name = "frostburn.terrain";
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = false;
    if (state.mesh) {
      stage.scene.remove(state.mesh);
      state.mesh.geometry.dispose();
      state.material.dispose();
    }
    stage.scene.add(mesh);
    Object.assign(state, { quality: q, mesh, material, params, vertices: geo.userData.vertices, triangles: geo.userData.triangles });
  }
  build2(opts.quality ?? 1);
  const terrain = {
    state,
    maps,
    tune,
    /** Metres the undisturbed soft surface sits above the collision surface where material.depth = 1. */
    surfaceOffset: SURF,
    /** Recentres the near-field rings: on the rider when he exists, else on the camera. Call after deform.update. */
    update(frame2) {
      const r = frame2?.rider, m = frame2?.view?.matrixWorld;
      if (r?.present) uCentre.value.set(wrapX(r.position[0]), r.position[2]);
      else if (m) uCentre.value.set(wrapX(frame2.view.originX ?? m[12]), m[14]);
      if (frame2?.time !== void 0) uTime.value = frame2.time % 3600;
    },
    /** 0 / 1 / 2. Rebuilds the mesh and the material (a few hundred ms). */
    setQuality(q) {
      build2(q);
    },
    get quality() {
      return state.quality;
    },
    /** Metres the visible undisturbed surface sits above world.height at (x, z) (CPU, no trails). */
    softDepthAt: (x, z) => SURF * maps.depthCPU(x, z),
    /** Visible surface height at (x, z) including trails (CPU, coarse): world.height + deform.sampleCPU. */
    surfaceAt: (x, z) => world.height(x, z) + deform.sampleCPU(x, z),
    centre: uCentre
  };
  return terrain;
}

function riverReflection(map, p, n, V) {
  const ray = reflect(V.negate(), n).toVar();
  const azimuth = atan(ray.z, ray.x).mul(1 / (Math.PI * 2)).add(0.5);
  const elevation = asin(ray.y.clamp(0, 1)).mul(2 / Math.PI);
  const sample = index => {
    const base = 1 - ((index + 1) * 244 - 8) / 732;
    return map.sample(vec2(azimuth, elevation.mul(228 / 732).add(base))).level(1.85).rgb;
  };
  const glass = vec3(0).toVar();
  If(p.z.lessThan(36), () => {
    glass.assign(sample(0));
  }).ElseIf(p.z.lessThan(55), () => {
    glass.assign(mix(sample(0), sample(1), smoothstep2(36, 55, p.z)));
  }).ElseIf(p.z.lessThan(86), () => {
    glass.assign(sample(1));
  }).ElseIf(p.z.lessThan(119), () => {
    glass.assign(mix(sample(1), sample(2), smoothstep2(86, 119, p.z)));
  }).Else(() => {
    glass.assign(sample(2));
  });
  const cloudLight = mix(vec3(0.47, 0.58, 0.68), vec3(0.28, 0.48, 0.70), smoothstep2(0.04, 0.74, elevation));
  return mix(glass.mul(vec3(0.91, 1.04, 1.13)), cloudLight, 0.27);
}

function createValleyRiver(ground, scans, riderWake) {
  const positions = [], hydraulics = [], directions = [], indices = [];
  const columns = 19;
  const center = {}, adjacent = {};
  let run = 0, lastX = 0, lastZ = 0;
  for (let z = riverLimits.north - 0.5; z > riverLimits.south; z -= 0.75) {
    const { x, y, width } = riverAt(z, center);
    const row = positions.length / 3;
    const nextZ = Math.max(riverLimits.south + 0.01, z - 0.7);
    const current = riverAt(nextZ, adjacent);
    const dx = current.x - x, dz = nextZ - z, reach = Math.hypot(dx, dz);
    const descent = Math.max(0, (y - current.y) / reach);
    if (row) run += Math.hypot(x - lastX, z - lastZ);
    lastX = x;
    lastZ = z;
    const bank = sign => {
      const limit = width + 5;
      for (let reach = width * 0.6; reach < limit; reach += 0.38) {
        if (ground(x + reach * sign, z) > y + 0.32) return reach;
      }
      return limit;
    };
    const left = bank(-1), right = bank(1);
    const spill = Math.max(0, Math.min(1, (falls.lip + 0.5 - z) / 1.8, (z - falls.foot + 9) / 4));
    for (let i = 0; i < columns; i++) {
      const side = i / (columns - 1) * 2 - 1;
      const px = x + side * (side < 0 ? left : right);
      const h = y + 0.032;
      positions.push(px, h, z);
      hydraulics.push(side, run, h - ground(px, z) - 0.055, spill);
      directions.push(dx / reach, dz / reach, descent);
    }
    if (row) for (let i = 0; i < columns - 1; i++) {
      const a = row - columns + i, b = row + i;
      indices.push(a, a + 1, b, a + 1, b + 1, b);
    }
  }
  const geo = new BufferGeometry();
  geo.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geo.setAttribute("hydraulics", new Float32BufferAttribute(hydraulics, 4));
  geo.setAttribute("flowDirection", new Float32BufferAttribute(directions, 3));
  geo.setIndex(indices);
  const material = new MeshBasicNodeMaterial({ side: DoubleSide, fog: false, transparent: true, depthWrite: false });
  material.forceSinglePass = true;
  const xq = bendPoint(positionGeometry), p = varying(positionGeometry), q = varying(xq);
  const water = varying(attribute("hydraulics", "vec4"));
  const flowDirection = varying(attribute("flowDirection", "vec3"));
  const scan = texture(scans.surfaces), normals = texture(scans.normals), probe = texture(scans.riverProbes);
  material.vertexNode = clip3(xq);
  material.colorNode = Fn(() => {
    const t = propTime, ang = varying(bendAngle(positionGeometry));
    const depth = water.z, side = water.x, run = water.y;
    const fallsK = water.w;
    const current = mix(float(1.4), float(5.2), fallsK);
    const flow = vec2(side.mul(5.8), run);
    const bedUV = p.xz.add(vec2(side.mul(0.17), run.mul(0.011))).mul(0.57);
    const reach = max(length(dFdx(flow)), length(dFdy(flow)));
    const close = smoothstep2(0.06, 0.54, reach).oneMinus();
    const turbulence = vnoise3(vec2(side.mul(5.5), run.sub(t.mul(current)).mul(0.63))).toVar();
    const shear = sin(side.mul(3.9).add(run.mul(0.13))).mul(0.34).add(turbulence.mul(0.44));
    const drift = flow.add(vec2(shear, t.mul(current).negate())).mul(vec2(0.82, 0.34));
    const fineDrift = turn2(flow, ROT_B).add(vec2(t.mul(0.15), t.mul(current).mul(-0.73))).mul(1.44);
    const ripples = scanTile(normals, SCAN.sand, drift, true).xy.mul(2).sub(1);
    const micro = scanTile(normals, SCAN.sand, fineDrift, true).xy.mul(2).sub(1);
    const curl = cos(side.mul(8.6).add(run.mul(0.52)).sub(t.mul(1.95)).add(shear.mul(5.1)));
    const along = normalize2(flowDirection.xy);
    const across = vec2(along.y.negate(), along.x);
    const grad = ripples.mul(0.14).add(micro.mul(close.mul(0.068))).add(vec2(curl.mul(0.043), 0))
      .mul(mix(float(0.70), float(1.23), fallsK)).mul(close.mul(0.48).add(0.52));
    const normalXZ = along.mul(flowDirection.z.sub(grad.y)).sub(across.mul(grad.x));
    const n = normalize2(vec3(normalXZ.x, 1, normalXZ.y));
    const V = bendTurn(normalize2(cameraPosition.sub(q)), ang.negate());
    const incidence = dot(n, V).max(0.04);
    const F = incidence.oneMinus().pow(4.8).mul(0.56).add(0.035);
    const reflected = riverReflection(probe, p, n, V);
    const L = sunDir2(p), H = normalize2(L.add(V));
    const visibility = sunVis(p).mul(dynShadow(p));
    const sunlight = sunLight2(p).mul(visibility);
    const ambient = skyAmbient2(p, vec3(0, 1, 0));
    const irradiance = sunlight.mul(max(dot(n, L), 0.22)).add(ambient);
    const d = depth.max(0);
    const path = d.div(mix(float(0.54), float(1), incidence)).toVar();
    const transmit = exp(path.mul(vec3(-3.1, -1.44, -1.15)));
    const refraction = n.xz.add(V.xz.mul(0.32)).mul(d.mul(0.54));
    const bed = scanTile(scan, SCAN.gravel, bedUV.add(refraction)).rgb.mul(vec3(0.88, 1.03, 1.06));
    const caustic = max(float(0), micro.x.add(ripples.y).sub(0.085)).pow(2)
      .mul(smoothstep2(0.18, 1.12, path).oneMinus()).mul(visibility).mul(1.1);
    const tint = mix(vec3(0.014, 0.25, 0.24), vec3(0.033, 0.37, 0.32), turbulence.mul(0.6));
    const body = bed.mul(transmit).mul(vec3(1).add(caustic)).add(tint.mul(transmit.oneMinus())).mul(irradiance);
    const facets = normalize2(n.add(vec3(micro.x.mul(0.052), 0, micro.y.mul(0.052))));
    const gleam = smoothstep2(0.26, 0.64, turbulence.add(micro.x.mul(0.63)));
    const glint = pow(dot(facets, H).max(0), 168).mul(gleam).mul(1.08)
      .add(pow(dot(n, H).max(0), 48).mul(0.24));
    const broken = smoothstep2(0.47, 0.83, turbulence.mul(0.82).add(ripples.x.mul(0.44)).add(0.09));
    const rim = depth.add(curl.mul(0.021)).add(turbulence.sub(0.5).mul(0.077));
    const shore = smoothstep2(0.016, 0.057, rim).mul(smoothstep2(0.12, 0.31, rim).oneMinus())
      .mul(broken.mul(0.67).add(0.19));
    const rapids = float(0).toVar();
    If(fallsK.greaterThan(0.022), () => {
      const needles = vnoise3(vec2(side.mul(21.2).add(turbulence), run.mul(1.45).sub(t.mul(5.8))));
      const veil = vnoise3(vec2(side.mul(53.4).sub(turbulence.mul(0.6)), run.mul(2.3).sub(t.mul(9.12))));
      const threads = needles.mul(0.46).add(veil.mul(0.42)).add(turbulence.mul(0.24));
      const white = smoothstep2(0.32, 0.85, threads).mul(0.87).add(0.085);
      rapids.assign(white.mul(fallsK).mul(smoothstep2(0.05, 0.43, d)));
    });
    const seam = smoothstep2(0.31, 0.57, curl.add(0.51).mul(turbulence)).mul(0.16).mul(close)
      .mul(smoothstep2(0.13, 0.46, d));
    const wake = float(0).toVar();
    const wakeOffset = p.xz.sub(riderWake.xy);
    const speed = length(riderWake.zw);
    If(speed.greaterThan(1.25).and(dot(wakeOffset, wakeOffset).lessThan(36)), () => {
      const along = riderWake.zw.div(speed);
      const back = dot(wakeOffset, along).negate();
      const across = abs(dot(wakeOffset, vec2(along.y, along.x.negate())));
      const spread = back.mul(0.26).add(0.11);
      const edge = smoothstep2(0.04, 0.25, abs(spread.sub(across))).oneMinus();
      const fade = smoothstep2(-0.07, 0.24, back).mul(smoothstep2(5.4, 1.15, back));
      const trail = sin(back.mul(8.7).add(across.mul(12.6)).sub(t.mul(13.5))).mul(0.23).add(0.72);
      wake.assign(edge.mul(fade).mul(trail).mul(speed.mul(0.062).clamp(0, 0.76)));
    });
    const foam = max(max(shore, rapids), wake).add(seam).clamp(0, 1);
    const waterColour = mix(body, reflected, F).add(sunlight.mul(glint));
    const white = mix(vec3(0.47, 0.73, 0.78), vec3(0.78, 0.89, 0.92), fallsK)
      .mul(irradiance).add(vec3(0.035, 0.046, 0.051));
    const alpha = smoothstep2(-0.02, 0.11, depth).mul(mix(float(0.56), float(0.98), path.mul(1.22).add(F.mul(1.2)).clamp(0, 1)))
      .max(foam.mul(0.94));
    return vec4(hazed(mix(waterColour, white, foam), p, q), alpha);
  })();
  // Depth is interpolated across a surface larger than the wetted channel,
  // so the visible shore follows the collision terrain instead of a ribbon edge.
  material.maskNode = water.z.greaterThan(-0.025);
  const mesh = new Mesh(geo, material);
  mesh.name = "props.valley.meltwater";
  mesh.renderOrder = -2;
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  return mesh;
}

function createValleySpray() {
  const count = 38, attributes = new Float32Array(count * 4);
  const r = rng(42821), data = riverAt(falls.foot, {});
  for (let i = 0; i < count; i++) {
    const j = i * 4;
    attributes[j] = (r() - 0.5) * data.width * 1.66;
    attributes[j + 1] = r() * 2.2;
    attributes[j + 2] = r();
    attributes[j + 3] = 0.31 + r() * 0.51;
  }
  const plane = new PlaneGeometry(2, 2);
  const geo = new InstancedBufferGeometry().copy(plane);
  plane.dispose();
  geo.instanceCount = count;
  geo.setAttribute("spraySeed", new InstancedBufferAttribute(attributes, 4));
  const material = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false });
  const seed = attribute("spraySeed", "vec4");
  const age = fract(seed.z.add(propTime.mul(seed.w.mul(0.13).add(0.49))));
  const plume = age.mul(age.oneMinus()).mul(4);
  const pos = vec3(
    seed.x.add(sin(age.mul(4.6).add(seed.z.mul(21))).mul(age).mul(1.22)).add(data.x),
    float(data.y).add(0.13).add(plume.mul(seed.w.add(0.18))).add(seed.y.mul(0.09)),
    float(falls.foot - 0.9).sub(age.mul(3.2).add(seed.y))
  );
  const bent = bendPoint(pos);
  const view = cameraViewMatrix.mul(vec4(bent, 1));
  const spread = seed.w.mul(0.6).add(age.mul(0.62)).add(0.09);
  material.vertexNode = cameraProjectionMatrix.mul(vec4(view.xy.add(positionGeometry.xy.mul(vec2(1.17, 0.69)).mul(spread)), view.zw));
  const pulse = varying(plume), phase = varying(seed.z), point = varying(pos), world = varying(bent);
  material.colorNode = Fn(() => {
    const xy = uv$1().mul(2).sub(1);
    const edge = dot(xy, xy);
    const hole = vnoise3(xy.mul(2.63).add(phase.mul(17.3)).add(vec2(0, propTime.mul(-0.21))));
    const alpha = smoothstep2(1, 0.04, edge.add(hole.mul(0.29))).mul(pulse).mul(0.38);
    const lit = sunLight2(point).mul(0.27).mul(terrainLit(point)).add(skyAmbient2(point, vec3(0, 1, 0)).mul(0.47));
    return vec4(hazed(lit.add(vec3(0.24, 0.31, 0.34)), point, world), alpha);
  })();
  const mesh = new Mesh(geo, material);
  mesh.name = "props.valley.waterfallSpray";
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = 1;
  return mesh;
}

function createValleyTrestle(ground, decals, scans) {
  const z = valleyBridgeZ, { x, y: waterLevel } = riverAt(z, {});
  const left = x - 15.5, right = x + 15.5, halfSpan = 7.8;
  const deckHalf = 1.77, deckHeight = Math.max(ground(x - halfSpan, z), ground(x + halfSpan, z), waterLevel) + 1.27;
  const deckY = wx => {
    const d = Math.abs(wx - x);
    if (d < halfSpan) return deckHeight + 0.11 * (1 - (d / halfSpan) ** 2);
    const end = wx < x ? left : right;
    const t = Math.min(1, (d - halfSpan) / (Math.abs(end - x) - halfSpan));
    const landing = ground(end, z) + 0.024;
    return deckHeight + (landing - deckHeight) * t * t * (3 - 2 * t);
  };
  const g = new Geo();
  const cube = new BoxGeometry(1, 1, 1);
  const rivet = new CylinderGeometry(1, 1, 1, 7, 1);
  const tangent = new Vector3(), center = new Vector3(), pt = new Vector3(), n = new Vector3();
  const rotation = new Quaternion(), up = new Vector3(0, 1, 0);
  const quality = rng(274263);
  function beam(a, b, width, depth, tile, tint = 1, section = cube) {
    tangent.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    center.set((a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5, (a[2] + b[2]) * 0.5);
    const length = tangent.length();
    if (length < 0.005) return;
    rotation.setFromUnitVectors(up, tangent.normalize());
    const source = section.attributes.position, normal = section.attributes.normal;
    const base = g.count, offset = quality();
    for (let i = 0; i < source.count; i++) {
      const lx = source.getX(i) * width, ly = source.getY(i) * length, lz = source.getZ(i) * depth;
      pt.set(lx, ly, lz).applyQuaternion(rotation).add(center);
      n.fromBufferAttribute(normal, i).applyQuaternion(rotation);
      const axis = Math.abs(normal.getX(i)) > 0.5 ? lz : lx;
      const u = tile === SCAN.wood ? ly * 0.46 + offset : axis * 0.61 + lx * 0.03 + offset;
      const v = tile === SCAN.wood ? axis * 1.22 + offset * 0.42 : ly * 0.52 + offset * 0.61;
      g.v(pt.x, pt.y, pt.z, [tint, offset, tile], [u, v, 0, 0], n.toArray());
    }
    for (const i of section.index.array) g.i.push(base + i);
  }
  const plankCount = Math.round((right - left) / 0.24), pitch = (right - left) / plankCount;
  for (let i = 0; i < plankCount; i++) {
    const at = left + (i + 0.5) * pitch, h = deckY(at) + (quality() - 0.5) * 0.028;
    beam([at, h - 0.07, z - deckHalf], [at, h - 0.07, z + deckHalf], pitch - 0.016, 0.12, SCAN.wood, 0.84 + quality() * 0.29);
  }
  const segments = 8, step = 2 * halfSpan / segments;
  for (const side of [-1, 1]) {
    const zs = z + side * (deckHalf - 0.13);
    const at = (x, h = 0, off = 0) => [x, deckY(x) + h, zs + off];
    for (let i = 0; i < segments; i++) {
      const u = x - halfSpan + i * step, v = u + step;
      // Flanged bottom chord, inset web, and compression brace.
      beam(at(u, -0.44), at(v, -0.44), 0.31, 0.16, SCAN.iron, 0.62);
      for (const h of [-0.65, -0.24]) beam(at(u, h), at(v, h), 0.097, 0.27, SCAN.iron, 0.76);
      beam(at(u, 1.24), at(v, 1.24), 0.161, 0.208, SCAN.iron, 1.09);
      beam(at(u, 0.68), at(v, 0.68), 0.043, 0.051, SCAN.iron, 0.69);
      const reverse = i >= segments / 2;
      beam(at(reverse ? v : u, 1.13, -0.08 * side), at(reverse ? u : v, -0.23, -0.08 * side), 0.143, 0.129, SCAN.iron, 0.73);
      beam(at(u, -0.5), at(u, 1.29), 0.188, 0.18, SCAN.iron, 0.88);
      for (const h of [-0.26, 1.1]) {
        const plate = zs + side * 0.135;
        beam([u, deckY(u) + h, plate - 0.033], [u, deckY(u) + h, plate + 0.033], 0.38, 0.32, SCAN.iron, 0.71);
        for (const dx of [-0.117, 0.117]) for (const dy of [-0.082, 0.082]) {
          beam([u + dx, deckY(u) + h + dy, plate], [u + dx, deckY(u) + h + dy, plate + side * .065], 0.042, 0.042, SCAN.iron, 0.84, rivet);
        }
      }
    }
    beam(at(x + halfSpan, -0.5), at(x + halfSpan, 1.29), 0.20, 0.19, SCAN.iron, .86);
    for (const sign of [-1, 1]) {
      const start = x + sign * halfSpan;
      const end = sign < 0 ? left : right;
      for (let k = 0; k < 4; k++) {
        const a = start + (end - start) * k / 4, b = start + (end - start) * (k + 1) / 4;
        beam(at(a, -0.26), at(b, -0.26), 0.29, 0.20, SCAN.iron, 0.78);
        beam(at(a, 0.97 - .09 * k), at(b, 0.88 - .09 * k), 0.09, 0.12, SCAN.iron, 0.89);
        beam(at(a, 0.10), at(a, 0.99 - .09 * k), 0.13, 0.126, SCAN.iron, 0.76);
      }
    }
  }
  for (let i = 0; i <= segments; i++) {
    const a = x - halfSpan + i * step, yh = deckY(a) - 0.43;
    beam([a, yh, z - deckHalf], [a, yh, z + deckHalf], 0.23, 0.25, SCAN.iron, 0.74);
    if (i >= segments) continue;
    const b = a + step;
    const z0 = z + (i % 2 ? 1 : -1) * (deckHalf - 0.2);
    beam([a, yh - 0.08, z0], [b, deckY(b) - 0.51, 2 * z - z0], 0.11, 0.10, SCAN.iron, 0.64);
  }
  for (const sign of [-1, 1]) {
    const px = x + sign * (halfSpan + 0.2);
    const base = Math.min(ground(px - 1.2, z - 2), ground(px + 1.2, z + 2), ground(px, z)) - 0.82;
    const crown = deckY(px) - 0.31;
    const h = crown - base;
    beam([px, base, z], [px, base + h * 0.36, z], 2.53, 4.18, SCAN.stone, 0.63);
    beam([px, base + h * 0.28, z], [px, crown - 0.11, z], 2.12, 3.84, SCAN.stone, 0.87);
    beam([px, crown - 0.31, z], [px, crown, z], 2.31, 4.02, SCAN.stone, 1.19);
    decals.blob(px, z, 3.7, 0.62);
    for (const side of [-1, 1]) {
      const az = z + side * 1.58, bx = sign < 0 ? left + 4.7 : right - 4.7;
      const bottom = ground(bx, az) - 0.22, top = deckY(bx) - 0.26;
      beam([bx, bottom, az], [bx, bottom + 0.44, az], 0.85, 0.73, SCAN.stone, 0.72);
      beam([bx, bottom + 0.29, az], [bx, top, az], 0.18, 0.23, SCAN.iron, 0.68);
    }
  }
  // The bridge casts a fixed deck shadow on the sampled ground.
  const shade = [];
  for (let i = 0; i <= 18; i++) {
    const a = left + i / 18 * (right - left);
    const p = decals.land(a, deckY(a), z, 30);
    if (p != null) shade.push({ x: a, z: p, w: 1.95, a: 0.69, soft: 0.66 });
  }
  if (shade.length > 2) decals.path(shade);
  cube.dispose();
  rivet.dispose();
  const material = new MeshBasicNodeMaterial({ fog: false });
  const q0 = bendPoint(positionGeometry), p = varying(positionGeometry), q = varying(q0);
  const n0 = varying(normalGeometry), v = varying(attribute("color", "vec3")), uv0 = varying(attribute("aux", "vec4")).xy;
  const scan = texture(scans.surfaces);
  material.vertexNode = clip3(q0);
  material.colorNode = Fn(() => {
    const n = normalize2(n0), L = sunDir2(p);
    const V = bendTurn(normalize2(cameraPosition.sub(q)), bendAngle(p).negate());
    const wood = v.z.greaterThan(SCAN.wood - 0.5).and(v.z.lessThan(SCAN.wood + 0.5));
    const stone = v.z.lessThan(SCAN.wood - 0.5);
    const alb = vec3(0).toVar();
    If(wood, () => {
      alb.assign(scanTile(scan, SCAN.wood, uv0).rgb.mul(vec3(1.48, 1.38, 1.29)));
    }).ElseIf(stone, () => {
      const hz = p.y.mul(2.6), jointShift = floor(hz).mod(2).mul(0.5);
      const along = p.x.mul(1.61).add(p.z.mul(1.52)).add(jointShift);
      const seam = min(abs(fract(hz).sub(0.5)), abs(fract(along).sub(0.5)));
      const mortar = smoothstep2(0.035, 0.08, seam);
      const rough = scanTile(scan, SCAN.stone, uv0.mul(1.08)).rgb;
      const wet = smoothstep2(waterLevel - 0.34, waterLevel + 0.58, p.y).mul(0.55).add(0.45);
      alb.assign(mix(vec3(0.061, 0.056, 0.048), rough.mul(vec3(0.83, 0.95, 1.08)).add(vec3(0.06, 0.068, 0.077)), mortar).mul(wet));
    }).Else(() => {
      const oxides = scanTile(scan, SCAN.iron, uv0).rgb;
      alb.assign(mix(oxides.mul(vec3(0.89, 0.67, 0.49)).add(vec3(0.103, 0.105, 0.096)), oxides.mul(vec3(1.60, 1.12, 0.81)).add(vec3(0.041, 0.021, 0.009)), v.y.mul(0.68)));
    });
    const diffuse = dot(n, L).max(0), vis = terrainLit(p).mul(mix(float(0.36), float(1), dynShadow(p)));
    const sky = skyAmbient2(p, n).add(groundBounce2(p, n).mul(0.48)).add(vec3(0.038, 0.039, 0.041));
    const light = sunLight2(p).mul(vis);
    const glint = pow(max(dot(n, normalize2(L.add(V))), 0), 34).mul(select(wood.or(stone), float(0.028), float(0.15)));
    return hazed(alb.mul(v.x).mul(sky.add(light.mul(diffuse))).add(light.mul(glint)), p, q);
  })();
  const mesh = new Mesh(g.build(false), material);
  mesh.name = "props.valley.rivetedCrossing";
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  return mesh;
}

// src/render/props/index.js
init_space();

// src/render/props/common.js
init_light();
init_bend();
init_space();
var propTime = uniform(0);
var propWind = uniform(new Vector3(0.8, 0.6, 0.6));
var one = () => float(1);
var sunDir2 = sunDir;
var sunLight2 = sunLight;
var skyAmbient2 = skyAmbient;
var sunVis = (p) => sunVisibility ? sunVisibility(p) : terrainShadow ? terrainShadow(p) : one();
var terrainLit = (p) => terrainShadow ? terrainShadow(p) : one();
var dynShadow = (p) => dynamicShadow ? dynamicShadow(p) : one();
var skyColour2 = (p) => skyColour ? skyColour(p) : vec3(0.2, 0.25, 0.4);
var exposure2 = exposure ?? uniform(1);
var emit = (v) => v.div(exposure2.max(0.05));
var SNOW_BOUNCE2 = [0.74, 0.88, 1];
var SAND_BOUNCE2 = [1, 0.7, 0.4];
var groundBounce2 = (p, n) => {
  const snow = snowAt ? snowAt(p.x) : float(1);
  const tint = mix(vec3(...SAND_BOUNCE2), vec3(...SNOW_BOUNCE2), snow);
  const lit = terrainLit(p).mul(0.85).add(0.15);
  return tint.mul(sunLight2(p)).mul(lit).mul(n.y.mul(-0.5).add(0.5).mul(0.75).add(0.25)).mul(mix(float(0.2), float(0.3), snow));
};
var hazed = (colour, p, q) => hazeBent ? hazeBent(colour, q, float(1)) : haze(colour, p);
var airTransmit = (q) => {
  const sig = SIGT ? SIGT.mul(HAZE_DENSITY ?? 1) : vec3(118e-5, 196e-5, 305e-5);
  return exp(sig.mul(length(q.sub(cameraPosition))).negate());
};
var clip3 = (q) => cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(q, 1));
var sat = (x) => x.clamp(0, 1);
var ramp2 = (a, b, x) => a < b ? smoothstep2(float(a), float(b), x) : smoothstep2(float(b), float(a), x).oneMinus();
var hash122 = Fn(([p]) => {
  const p3 = fract(vec3(p.x, p.y, p.x).mul(0.1031)).toVar();
  p3.addAssign(dot(p3, p3.yzx.add(33.33)));
  return fract(p3.x.add(p3.y).mul(p3.z));
});
var hash13 = Fn(([p]) => {
  const p3 = fract(p.mul(0.1031)).toVar();
  p3.addAssign(dot(p3, p3.zyx.add(31.32)));
  return fract(p3.x.add(p3.y).mul(p3.z));
});
var vnoise3 = Fn(([p]) => {
  const i = floor(p), f = fract(p);
  const u = f.mul(f).mul(f.mul(-2).add(3));
  const a = hash122(i), b = hash122(i.add(vec2(1, 0))), c = hash122(i.add(vec2(0, 1))), d = hash122(i.add(vec2(1, 1)));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
});
var vnoise32 = Fn(([p]) => {
  const i = floor(p), f = fract(p);
  const u = f.mul(f).mul(f.mul(-2).add(3));
  const h = (x, y, z) => hash13(i.add(vec3(x, y, z)));
  const x00 = mix(h(0, 0, 0), h(1, 0, 0), u.x), x10 = mix(h(0, 1, 0), h(1, 1, 0), u.x);
  const x01 = mix(h(0, 0, 1), h(1, 0, 1), u.x), x11 = mix(h(0, 1, 1), h(1, 1, 1), u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
});
var rotY = (v, cs) => vec3(v.x.mul(cs.x).add(v.z.mul(cs.y)), v.y, v.z.mul(cs.x).sub(v.x.mul(cs.y)));
function toon({ albedo, n, p, q, V }, opts = {}) {
  const L2 = sunDir2(p);
  const ndl = dot(n, L2);
  const wrap2 = opts.wrap ?? 0;
  const band = smoothstep2(float(-0.03 - wrap2), float(0.09), ndl).mul(0.74).add(smoothstep2(float(0.52), float(0.66), ndl).mul(0.26));
  let vis = opts.vis ?? sunVis(p);
  if (opts.dyn) vis = vis.mul(dynShadow(p));
  const lit = band.mul(vis);
  const sun = sunLight2(p);
  const ao = opts.ao ?? float(1);
  const amb = skyAmbient2(p, n).mul(ao);
  const shadeTint = opts.shadeTint ?? vec3(0.86, 0.94, 1.12);
  const shade = opts.shade ?? albedo;
  const fillAlbedo = mix(shade.mul(shadeTint), albedo, lit);
  let col2 = albedo.mul(sun).mul(lit).add(fillAlbedo.mul(amb)).add(fillAlbedo.mul(groundBounce2(p, n)).mul(ao).mul(opts.bounce ?? 1));
  if (opts.back) col2 = col2.add(opts.back.mul(sun).mul(smoothstep2(float(-0.05), float(0.5), ndl.negate())).mul(vis).mul(0.55));
  const ndv = dot(n, V).max(0);
  if (opts.rim !== 0) {
    const fres = ndv.oneMinus();
    const rimMask = smoothstep2(float(0.6), float(0.78), fres);
    const rimLight = sun.mul(vis).mul(sat(ndl.mul(0.6).add(0.55))).mul(0.55).add(skyColour2(p).mul(0.45));
    const rimColour = opts.rimColour ?? mix(albedo, vec3(1), 0.45);
    col2 = col2.add(rimColour.mul(rimLight).mul(rimMask).mul(opts.rim ?? 0.35).mul(ao));
  }
  if (opts.spec) {
    const H = normalize2(L2.add(V));
    const s = pow(dot(n, H).max(0), float(opts.spec.power ?? 60));
    const edge = opts.spec.hard ? smoothstep2(float(0.45), float(0.55), s) : s;
    col2 = col2.add((opts.spec.colour ?? vec3(1)).mul(sun).mul(edge).mul(vis).mul(opts.spec.strength ?? 0.5));
  }
  if (opts.emissive) col2 = col2.add(opts.emissive);
  return hazed(col2, p, q);
}
function propMaterial(opts) {
  const m = new MeshBasicNodeMaterial({ fog: false });
  if (opts.side !== void 0) m.side = opts.side;
  if (opts.transparent) {
    m.transparent = true;
    m.depthWrite = opts.depthWrite ?? false;
  }
  if (opts.blending !== void 0) m.blending = opts.blending;
  if (opts.premultipliedAlpha) m.premultipliedAlpha = true;
  const iA = attribute("iA", "vec4"), iB = attribute("iB", "vec4");
  const col2 = attribute("color", "vec3"), aux = attribute("aux", "vec4");
  const vctx = { iA, iB, col: col2, aux, local0: positionGeometry };
  let local = positionGeometry.mul(iA.w);
  if (opts.displace) local = opts.displace(local, vctx);
  let off = rotY(local, iB);
  if (opts.sway) off = opts.sway(off, vctx);
  const pivot = iA.xyz;
  const pFlat = off.add(pivot);
  m.positionNode = pFlat;
  const ang = bendAngle(pivot);
  const q = bendPoint(pivot).add(bendTurn(off, ang));
  m.vertexNode = clip3(q);
  const vP = varying(pFlat), vQ = varying(q), vAng = varying(ang), vN = varying(rotY(normalGeometry, iB)), vLocal = varying(positionGeometry);
  const vA = varying(iA), vB = varying(iB), vCol = varying(col2), vAux = varying(aux), vNl = varying(normalGeometry);
  const out = Fn(() => {
    let n = normalize2(vN);
    if (opts.side === DoubleSide) n = n.mul(faceDirection);
    const V = bendTurn(normalize2(cameraPosition.sub(vQ)), vAng.negate());
    return opts.surface({ p: vP, q: vQ, n, V, ang: vAng, iA: vA, iB: vB, col: vCol, aux: vAux, local: vLocal, nLocal: vNl });
  })();
  m.colorNode = out;
  if (opts.name) m.name = opts.name;
  return m;
}
var Geo = class _Geo {
  constructor() {
    this.p = [];
    this.n = [];
    this.c = [];
    this.a = [];
    this.i = [];
  }
  get count() {
    return this.p.length / 3;
  }
  /** Adds a vertex; returns its index. c = [r, g, b], a = [x, y, z, w]. */
  v(x, y, z, c = [1, 1, 1], a = [0, 0, 0, 0], n = [0, 0, 0]) {
    this.p.push(x, y, z);
    this.n.push(n[0], n[1], n[2]);
    this.c.push(c[0], c[1], c[2]);
    this.a.push(a[0], a[1], a[2], a[3]);
    return this.p.length / 3 - 1;
  }
  tri(a, b, c) {
    this.i.push(a, b, c);
  }
  quad(a, b, c, d) {
    this.i.push(a, b, c, a, c, d);
  }
  get tris() {
    return this.i.length / 3;
  }
  /** Flips every triangle if the (closed-ish) mesh turned out inside-out. */
  orient() {
    const { p, i } = this;
    let vol = 0;
    for (let t = 0; t < i.length; t += 3) {
      const a = i[t] * 3, b = i[t + 1] * 3, c = i[t + 2] * 3;
      vol += p[a] * (p[b + 1] * p[c + 2] - p[b + 2] * p[c + 1]) - p[a + 1] * (p[b] * p[c + 2] - p[b + 2] * p[c]) + p[a + 2] * (p[b] * p[c + 1] - p[b + 1] * p[c]);
    }
    if (vol < 0) for (let t = 0; t < i.length; t += 3) {
      const k = i[t + 1];
      i[t + 1] = i[t + 2];
      i[t + 2] = k;
    }
    return this;
  }
  /** Accumulates area-weighted face normals into vertices whose normal was left at zero. */
  smooth(from = 0) {
    const { p, n, i } = this;
    const keep = new Uint8Array(this.count);
    for (let k = from; k < this.count; k++) if (n[k * 3] || n[k * 3 + 1] || n[k * 3 + 2]) keep[k] = 1;
    for (let t = 0; t < i.length; t += 3) {
      const a = i[t], b = i[t + 1], c = i[t + 2];
      if (a < from && b < from && c < from) continue;
      const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
      const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const k of [a, b, c]) if (k >= from && !keep[k]) {
        n[k * 3] += nx;
        n[k * 3 + 1] += ny;
        n[k * 3 + 2] += nz;
      }
    }
    for (let k = from; k < this.count; k++) {
      const l = Math.hypot(n[k * 3], n[k * 3 + 1], n[k * 3 + 2]) || 1;
      n[k * 3] /= l;
      n[k * 3 + 1] /= l;
      n[k * 3 + 2] /= l;
    }
    return this;
  }
  /** Splits every triangle so each has its own flat normal. aux.w keeps the smooth normal's y. */
  faceted(keepSmoothY = true) {
    this.smooth();
    const g = new _Geo();
    const { p, n, c, a, i } = this;
    for (let t = 0; t < i.length; t += 3) {
      const ia = i[t], ib = i[t + 1], ic = i[t + 2];
      const ux = p[ib * 3] - p[ia * 3], uy = p[ib * 3 + 1] - p[ia * 3 + 1], uz = p[ib * 3 + 2] - p[ia * 3 + 2];
      const vx = p[ic * 3] - p[ia * 3], vy = p[ic * 3 + 1] - p[ia * 3 + 1], vz = p[ic * 3 + 2] - p[ia * 3 + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz);
      if (l < 1e-9) continue;
      nx /= l;
      ny /= l;
      nz /= l;
      const base = g.count;
      for (const k of [ia, ib, ic]) g.v(p[k * 3], p[k * 3 + 1], p[k * 3 + 2], [c[k * 3], c[k * 3 + 1], c[k * 3 + 2]], [a[k * 4], a[k * 4 + 1], a[k * 4 + 2], keepSmoothY ? n[k * 3 + 1] : a[k * 4 + 3]], [nx, ny, nz]);
      g.tri(base, base + 1, base + 2);
    }
    return g;
  }
  /** Appends another Geo, optionally transformed by fn(x, y, z) -> [x, y, z] (normals re-smoothed by the caller). */
  add(o, fn = null, nfn = null) {
    const base = this.count;
    for (let k = 0; k < o.count; k++) {
      let x = o.p[k * 3], y = o.p[k * 3 + 1], z = o.p[k * 3 + 2];
      let nx = o.n[k * 3], ny = o.n[k * 3 + 1], nz = o.n[k * 3 + 2];
      if (fn) [x, y, z] = fn(x, y, z);
      if (nfn) [nx, ny, nz] = nfn(nx, ny, nz);
      this.p.push(x, y, z);
      this.n.push(nx, ny, nz);
      this.c.push(o.c[k * 3], o.c[k * 3 + 1], o.c[k * 3 + 2]);
      this.a.push(o.a[k * 4], o.a[k * 4 + 1], o.a[k * 4 + 2], o.a[k * 4 + 3]);
    }
    for (const k of o.i) this.i.push(k + base);
    return this;
  }
  /** -> THREE.InstancedBufferGeometry with position, normal, color, aux (instance attributes are added by LodSet). */
  build(instanced = true) {
    const g = instanced ? new InstancedBufferGeometry() : new BufferGeometry();
    g.setAttribute("position", new Float32BufferAttribute(this.p, 3));
    g.setAttribute("normal", new Float32BufferAttribute(this.n, 3));
    g.setAttribute("color", new Float32BufferAttribute(this.c, 3));
    g.setAttribute("aux", new Float32BufferAttribute(this.a, 4));
    g.setIndex(this.count > 65535 ? new Uint32BufferAttribute(this.i, 1) : new Uint16BufferAttribute(this.i, 1));
    g.userData.tris = this.tris;
    return g;
  }
};
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 1831565813 | 0;
    let t = Math.imul(a ^ a >>> 15, 1 | a);
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
var hashXZ = (x, z, s = 0) => {
  let h = Math.round(x * 8) * 374761393 + Math.round(z * 8) * 668265263 + s * 1274126177 | 0;
  h = Math.imul(h ^ h >>> 13, 1274126177);
  return ((h ^ h >>> 16) >>> 0) / 4294967296;
};
var LodSet = class {
  constructor({ name, variants, materials, dists, items, group, renderOrder = 0, maxDist = Infinity }) {
    this.name = name;
    this.dists2 = dists.map((d) => d * d);
    this.maxDist2 = maxDist * maxDist;
    this.items = items;
    this.buckets = [];
    this.last = new Float64Array(12).fill(Infinity);
    this.dirty = true;
    this.stats = { counts: [], tris: 0 };
    const perVariant = variants.map(() => 0);
    for (const it of items) perVariant[it.variant % variants.length]++;
    this.variantCount = variants.length;
    this.lodCount = variants[0].lods.length;
    variants.forEach((variant, v) => {
      const row = [];
      variant.lods.forEach((geometry, l) => {
        const cap = Math.max(1, perVariant[v]);
        const a = new InstancedBufferAttribute(new Float32Array(cap * 4), 4), b = new InstancedBufferAttribute(new Float32Array(cap * 4), 4);
        a.setUsage(DynamicDrawUsage);
        b.setUsage(DynamicDrawUsage);
        geometry.setAttribute("iA", a);
        geometry.setAttribute("iB", b);
        geometry.instanceCount = 0;
        const mesh = new Mesh(geometry, Array.isArray(materials) ? materials[Math.min(l, materials.length - 1)] : materials);
        mesh.name = `${name}.v${v}.lod${l}`;
        mesh.frustumCulled = false;
        mesh.matrixAutoUpdate = false;
        mesh.renderOrder = renderOrder;
        group.add(mesh);
        geometry.computeBoundingSphere();
        const bounds = geometry.boundingSphere;
        const reach = bounds.radius + bounds.center.length() + 2;
        row.push({ mesh, geometry, a, b, n: 0, slots: new Array(cap), changed: false, reach, tris: geometry.userData.tris ?? 0 });
      });
      this.buckets.push(row);
    });
  }
  /** cam = bent camera position [x, y, z]; originX = the x the drum is unrolled around. */
  update(cam, originX, force = false, frustum = null) {
    const l0 = this.last;
    const m = frustum?.matrix;
    const turned = m && (Math.abs(m[8] - l0[4]) + Math.abs(m[9] - l0[5]) + Math.abs(m[10] - l0[6]) +
      Math.abs(m[4] - l0[7]) + Math.abs(m[5] - l0[8]) + Math.abs(m[6] - l0[9]) > 0.023 ||
      frustum.x !== l0[10] || frustum.y !== l0[11]);
    if (!force && !this.dirty && !turned && Math.abs(cam[0] - l0[0]) + Math.abs(cam[1] - l0[1]) + Math.abs(cam[2] - l0[2]) + Math.abs(originX - l0[3]) < 1.5) return false;
    const rewrite = force || this.dirty;
    l0[0] = cam[0];
    l0[1] = cam[1];
    l0[2] = cam[2];
    l0[3] = originX;
    if (m) {
      l0[4] = m[8]; l0[5] = m[9]; l0[6] = m[10];
      l0[7] = m[4]; l0[8] = m[5]; l0[9] = m[6];
      l0[10] = frustum.x; l0[11] = frustum.y;
    }
    this.dirty = false;
    const { buckets, dists2, items, lodCount } = this;
    for (const row of buckets) for (const b of row) {
      b.n = 0;
      b.changed = false;
    }
    const nd = dists2.length;
    for (let k = 0; k < items.length; k++) {
      const it = items[k];
      const ang = (it.x - originX) / R, r = R - it.y;
      const dx = originX + r * Math.sin(ang) - cam[0], dy = R - r * Math.cos(ang) - cam[1], dz = it.z - cam[2];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > this.maxDist2) continue;
      let l = 0;
      while (l < nd && l < lodCount - 1 && d2 > dists2[l] * it.scale2) l++;
      const b = buckets[it.variant % this.variantCount][l];
      // Pad the sphere for sway and the small camera movement between LOD updates.
      if (m) {
        const reach = b.reach * it.scale + 3;
        const depth = -(dx * m[8] + dy * m[9] + dz * m[10]);
        if (depth < -reach ||
            Math.abs(dx * m[0] + dy * m[1] + dz * m[2]) > depth * frustum.x + reach * frustum.sx ||
            Math.abs(dx * m[4] + dy * m[5] + dz * m[6]) > depth * frustum.y + reach * frustum.sy) continue;
      }
      // Moving the camera can leave the same props in the same LOD slots.
      const slot = b.n++;
      if (!rewrite && b.slots[slot] === it) continue;
      b.slots[slot] = it;
      b.changed = true;
      const o = slot * 4, A2 = b.a.array, B4 = b.b.array;
      A2[o] = it.x;
      A2[o + 1] = it.y;
      A2[o + 2] = it.z;
      A2[o + 3] = it.scale;
      B4[o] = it.cos;
      B4[o + 1] = it.sin;
      B4[o + 2] = it.seed;
      B4[o + 3] = it.param;
    }
    let tris = 0;
    const counts = [];
    for (const row of buckets) for (let l = 0; l < row.length; l++) {
      const b = row[l];
      b.geometry.instanceCount = b.n;
      b.mesh.visible = b.n > 0;
      if (b.changed) {
        for (const attribute of [b.a, b.b]) {
          // Another update can run before this bucket is drawn.
          const count = Math.max(b.n * 4, attribute.updateRanges[0]?.count ?? 0);
          attribute.clearUpdateRanges();
          attribute.addUpdateRange(0, count);
          attribute.needsUpdate = true;
        }
      }
      counts[l] = (counts[l] ?? 0) + b.n;
      tris += b.n * b.tris;
    }
    this.stats.counts = counts;
    this.stats.tris = tris;
    return true;
  }
};
function makeItem(x, y, z, scale3, rot, variant, param = 0, lodBias = 1) {
  return { x, y, z, scale: scale3, rot, cos: Math.cos(rot), sin: Math.sin(rot), seed: hashXZ(x, z, 7), param, variant, scale2: lodBias * lodBias };
}

// src/render/props/decals.js
init_bend();
init_space();
var SUN_Z3 = light_exports.SUN_Z ?? -HALF_L + 6;
var SUN_RADIUS3 = light_exports.SUN_RADIUS ?? 16;
function propShadowUV(xz) {
  return xz.div(vec2(P, L)).add(0.5);
}
var Decals = class {
  constructor(ground) {
    this.ground = ground;
    this.p = [];
    this.s = [];
    this.i = [];
  }
  _v(x, z, cast, occ) {
    this.p.push(x, z);
    this.s.push(cast, occ);
    return this.p.length / 2 - 1;
  }
  /** Soft round contact shade under a prop. */
  blob(x, z, radius, strength = 0.5, cast = 0) {
    const c = this._v(x, z, cast, strength);
    const seg = 10, mid = [], rim = [];
    for (let k = 0; k < seg; k++) {
      const a = k / seg * Math.PI * 2, cx = Math.cos(a), cz = Math.sin(a);
      mid.push(this._v(x + cx * radius * 0.55, z + cz * radius * 0.55, cast * 0.8, strength * 0.62));
      rim.push(this._v(x + cx * radius, z + cz * radius, 0, 0));
    }
    for (let k = 0; k < seg; k++) {
      const k1 = (k + 1) % seg;
      this.i.push(c, mid[k1], mid[k], mid[k], mid[k1], rim[k1], mid[k], rim[k1], rim[k]);
    }
  }
  /**
   * The long shadow of an upright prop.
   * @param profile  (h01) => half-width in metres of the silhouette at relative height h01
   * @param o        { x, y, z, height, strength, offsetX(h01) (lean, m), maxLen }
   */
  cast(profile, o) {
    const { x, z, height } = o, y0 = o.y;
    const strength = o.strength ?? 0.85, maxLen = o.maxLen ?? 70;
    const el = Math.max(0.08, (R - y0) / Math.max(1, z - SUN_Z3));
    const expect = Math.min(maxLen, height / el);
    const steps = Math.max(5, Math.min(16, Math.round(expect / 1.6)));
    const dz = expect / steps * 1.15;
    let prev = null, prevH = 0;
    for (let i = 0; i <= steps + 6; i++) {
      const zi = z + i * dz;
      if (zi > HALF_L - 2) break;
      const g = this.ground(x, zi);
      let h = (R + (g - R) * (z - SUN_Z3) / (zi - SUN_Z3) - y0) / height;
      if (i === 0) h = 0;
      if (h < -0.15) {
        prev = null;
        continue;
      }
      const end = h >= 1;
      const hh = Math.min(1, Math.max(0, h));
      const dist = i * dz;
      const pen = 0.12 + dist * (SUN_RADIUS3 / Math.hypot(R - y0, z - SUN_Z3)) * 1.1;
      const w = end ? 0 : profile(hh);
      const cx = x + (o.offsetX ? o.offsetX(hh) : 0);
      const a = strength * Math.min(1, (w + 0.05) / (pen * 0.9 + 0.05)) * (1 - 0.35 * (dist / expect));
      const inner = Math.max(0, w - pen * 0.5), outer = w + pen;
      const row = [this._v(cx - outer, zi, 0, 0), this._v(cx - inner, zi, end ? 0 : a, 0), this._v(cx + inner, zi, end ? 0 : a, 0), this._v(cx + outer, zi, 0, 0)];
      if (prev) for (let k = 0; k < 3; k++) this.i.push(prev[k], row[k], row[k + 1], prev[k], row[k + 1], prev[k + 1]);
      prev = row;
      prevH = h;
      if (end) break;
    }
    return prevH;
  }
  /** A free-form shadow patch: rows of [x, z, halfWidth, alpha] marching away from the sun. */
  ribbon(rows, soft = 0.6) {
    let prev = null;
    for (const [x, z, w, a] of rows) {
      const inner = Math.max(0, w - soft * 0.5), outer = w + soft;
      const row = [this._v(x - outer, z, 0, 0), this._v(x - inner, z, a, 0), this._v(x + inner, z, a, 0), this._v(x + outer, z, 0, 0)];
      if (prev) for (let k = 0; k < 3; k++) this.i.push(prev[k], row[k], row[k + 1], prev[k], row[k + 1], prev[k + 1]);
      prev = row;
    }
  }
  /** A shadow that follows a path on the ground: points [{ x, z, w, a, soft }] (w = half-width, a = strength). */
  path(points) {
    let prev = null;
    for (let i = 0; i < points.length; i++) {
      const p = points[i], p0 = points[Math.max(0, i - 1)], p1 = points[Math.min(points.length - 1, i + 1)];
      let dx = p1.x - p0.x, dz = p1.z - p0.z;
      const l = Math.hypot(dx, dz) || 1;
      dx /= l;
      dz /= l;
      const sx = -dz, sz = dx, soft = p.soft ?? 0.6;
      const inner = Math.max(0, p.w - soft * 0.5), outer = p.w + soft;
      const row = [this._v(p.x - sx * outer, p.z - sz * outer, 0, 0), this._v(p.x - sx * inner, p.z - sz * inner, p.a, 0), this._v(p.x + sx * inner, p.z + sz * inner, p.a, 0), this._v(p.x + sx * outer, p.z + sz * outer, 0, 0)];
      if (prev) for (let k = 0; k < 3; k++) this.i.push(prev[k], row[k], row[k + 1], prev[k], row[k + 1], prev[k + 1]);
      prev = row;
    }
  }
  /** Where the sun ray through flat point (x, y, z) meets the ground: returns z, or null if it never lands. */
  land(x, y, z, maxLen = 120) {
    const ty = R - y, tz = SUN_Z3 - z;
    const k = -tz / Math.max(1e-3, ty);
    let py2 = y, pz2 = z, last = y - this.ground(x, z);
    if (last <= 0) return z;
    const step2 = 0.75;
    for (let i = 0; i < maxLen / step2; i++) {
      pz2 += step2;
      py2 -= step2 / Math.max(0.05, k);
      if (pz2 > HALF_L - 1) return null;
      const over = py2 - this.ground(x, pz2);
      if (over <= 0) return pz2 - step2 * (over / (over - last));
      last = over;
    }
    return null;
  }
  // Rasterize the cast and contact shade once in world space. Terrain and
  // blades receive it on their own surfaces across every clipmap level.
  rasterize() {
    const width = P, height = L;
    const pixels = new Uint8Array(width * height * 4);
    const encode = (value) => Math.round(Math.min(value, 1) * 255);
    const shadeAt = (i) => Math.min(0.92, this.s[i * 2] * 0.85 + this.s[i * 2 + 1] * 0.55);
    for (let triangle = 0; triangle < this.i.length; triangle += 3) {
      const a = this.i[triangle], b = this.i[triangle + 1], c = this.i[triangle + 2];
      const ax = this.p[a * 2] + HALF_P, az = this.p[a * 2 + 1] + HALF_L;
      const bx = this.p[b * 2] + HALF_P, bz = this.p[b * 2 + 1] + HALF_L;
      const cx = this.p[c * 2] + HALF_P, cz = this.p[c * 2 + 1] + HALF_L;
      const determinant = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
      if (Math.abs(determinant) < 1e-5) continue;
      const minX = Math.ceil(Math.min(ax, bx, cx) - 0.5), maxX = Math.floor(Math.max(ax, bx, cx) - 0.5);
      const minZ = Math.max(0, Math.ceil(Math.min(az, bz, cz) - 0.5));
      const maxZ = Math.min(height - 1, Math.floor(Math.max(az, bz, cz) - 0.5));
      const va = shadeAt(a), vb = shadeAt(b), vc = shadeAt(c);
      const castA = this.s[a * 2], castB = this.s[b * 2], castC = this.s[c * 2];
      const aoA = this.s[a * 2 + 1], aoB = this.s[b * 2 + 1], aoC = this.s[c * 2 + 1];
      for (let z = minZ; z <= maxZ; z++) {
        const dz = z + 0.5 - az;
        for (let x = minX; x <= maxX; x++) {
          const dx = x + 0.5 - ax;
          const u = (dx * (cz - az) - dz * (cx - ax)) / determinant;
          const v = ((bx - ax) * dz - (bz - az) * dx) / determinant;
          if (u < 0 || v < 0 || u + v > 1) continue;
          const offset = (z * width + (x % width + width) % width) * 4;
          const w = 1 - u - v;
          pixels[offset] = Math.max(pixels[offset], encode(va * w + vb * u + vc * v));
          pixels[offset + 1] = Math.max(pixels[offset + 1], encode(castA * w + castB * u + castC * v));
          pixels[offset + 2] = Math.max(pixels[offset + 2], encode(aoA * w + aoB * u + aoC * v));
        }
      }
    }
    const map = new DataTexture(pixels, width, height, RGBAFormat, UnsignedByteType);
    map.name = "alpine.projected-prop-shadows";
    map.wrapS = RepeatWrapping;
    map.magFilter = map.minFilter = LinearFilter;
    map.needsUpdate = true;
    return map;
  }
};
function groundSampler(world) {
  const hf = (x, z) => world.height(x, z);
  const g = world.grid;
  if (!g || !g.height || !g.nx || !g.nz) return hf;
  const dx = g.dx || 1024 / g.nx, dz = g.dz || 640 / Math.max(1, g.nz - 1), x0 = g.x0 ?? -512, z0 = g.z0 ?? -320, nx = g.nx, nz = g.nz, h = g.height;
  const at = (x, z) => {
    const fx = (wrapX(x) - x0) / dx, fz = Math.min(nz - 1.001, Math.max(0, (z - z0) / dz));
    const i = Math.floor(fx), j = Math.floor(fz), u = fx - i, v = fz - j;
    const i0 = (i % nx + nx) % nx, i1 = (i0 + 1) % nx;
    const a = h[j * nx + i0], b = h[j * nx + i1], c = h[(j + 1) * nx + i0], d = h[(j + 1) * nx + i1];
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
  let worst = 0;
  for (let i = 0; i < 24; i++) {
    const x = -512 + i * 197.3 % 1024, z = -300 + i * 83.7 % 600;
    worst = Math.max(worst, Math.abs(at(x, z) - hf(x, z)));
  }
  return worst > 0.25 ? hf : at;
}

// src/render/props/pines.js
var PINE_H = 10;
var TAU7 = Math.PI * 2;
function pineProfile(variant, h) {
  const shape = conifers[variant];
  return h < shape.start ? 0.24 : shape.reach * Math.max(0, (1 - h) / (1 - shape.start)) ** 0.72;
}
function foliageMaterial(scans, fir, near) {
  const coords = varying(attribute("aux", "vec4")).zw;
  const form = varying(attribute("color", "vec3")).z;
  const leaves = texture(scans.foliage, coords);
  const bark = texture(fir ? scans.firBark : scans.bark);
  const leafy = form.greaterThan(-0.5);
  const material = propMaterial({
    name: `props.${fir ? "fir" : "hardwood"}.${near ? "near" : "far"}`,
    side: DoubleSide,
    sway: (off, { iA, iB, aux }) => {
      const phase = iB.z.mul(6.28).add(iA.x.mul(0.071)).add(iA.z.mul(0.045));
      const gust = sin(propTime.mul(1.02).add(phase)).mul(0.6).add(sin(propTime.mul(2.15).add(phase.mul(1.72))).mul(0.26)).add(0.30);
      const lean = aux.x.mul(iA.w).mul(propWind.z).mul(gust);
      const flutter = near ? sin(propTime.mul(2.7).add(phase).add(off.x)).mul(aux.y).mul(0.037) : float(0);
      return off.add(vec3(propWind.x.mul(lean), lean.mul(0.13).add(flutter), propWind.y.mul(lean)));
    },
    surface: ({ p, q, n, V, iB, col: tone }) => {
      const L = sunDir2(p), sun = sunLight2(p);
      const visibility = sunVis(p).mul(near ? mix(float(0.27), float(1), dynShadow(p)) : 1);
      const lit = float(0).toVar(), ao = tone.x.toVar();
      const albedo = vec3(0).toVar(), scatter = vec3(0).toVar();
      const normal = n.toVar();
      If(leafy, () => {
        // Leaf cards use a softly upward-biased normal. The scan provides the
        // edge and fine structure, while growth angle and occlusion shape the crown.
        normal.assign(normalize2(vec3(n.x.mul(faceDirection), n.y.abs().add(0.12), n.z.mul(faceDirection))));
        const leafRGB = leaves.rgb;
        const lowChroma = dot(leafRGB, vec3(0.27, 0.57, 0.16));
        const shade = fir ? leafRGB : mix(leafRGB, vec3(0.92, 1.10, 0.74).mul(lowChroma), 0.35);
        const frost = fir ? smoothstep2(0.18, 0.51, shade.b).mul(smoothstep2(0.04, 0.19, iB.w)) : float(0);
        const seasonal = fir
          ? mix(vec3(0.66, 0.88, 1.01), vec3(0.92, 1.04, 0.87), iB.z)
          : mix(mix(vec3(0.73, 0.93, 0.65), vec3(1.03, 0.96, 0.61), iB.z), vec3(0.92, 0.88, 0.62), iB.w);
        const needles = shade.mul(seasonal).mul(fir ? 1.37 : 1.02);
        albedo.assign(mix(needles, shade.mul(vec3(0.89, 0.98, 1.08)).mul(1.13), frost));
        lit.assign(dot(normal, L).mul(0.74).add(0.21).max(0));
        const thin = pow(sat(dot(V.negate(), L).mul(0.5).add(0.5)), 3).mul(0.38);
        scatter.assign(needles.mul(fir ? vec3(0.34, 0.72, 0.43) : vec3(0.96, 1.13, 0.44))
          .mul(thin).mul(frost.oneMinus()));
        ao.assign(ao.mul(0.79).add(0.11));
      }).Else(() => {
        albedo.assign(bark.sample(coords).rgb.mul(fir ? vec3(1.38, 1.22, 1.08) : vec3(0.86, 0.94, 0.91)));
        lit.assign(dot(normal, L).max(0));
      });
      const ambient = skyAmbient2(p, normal).mul(0.94).add(groundBounce2(p, normal).mul(0.57))
        .add(fir ? vec3(0.071, 0.088, 0.11) : vec3(0.027, 0.042, 0.035));
      const colour = albedo.mul(sun.mul(lit).mul(visibility).add(ambient)).mul(ao).add(scatter.mul(sun).mul(visibility));
      return hazed(colour, p, q);
    }
  });
  material.maskNode = leafy.not().or(leaves.a.greaterThan(near ? 0.28 : 0.23));
  return material;
}
function createPines(items, group, scans) {
  const variants = conifers.map((_, v) => ({ lods: [0, 1, 2].map(l => makeConifer(new Geo(), v, l, PINE_H, rng(977 + v * 131))) }));
  const near = foliageMaterial(scans, true, true), far = foliageMaterial(scans, true, false);
  const list = items.map(it => makeItem(it.x, it.y, it.z, it.scale, it.rot, it.variant, it.snow, Math.max(0.7, it.scale)));
  const set = new LodSet({ name: "pines", variants, materials: [near, far, far], dists: [32, 92], items: list, group });
  set.tris = variants.map(v => v.lods.map(gm => gm.userData.tris));
  return set;
}
function createBroadleaves(items, group, scans) {
  const variants = broadleaves.map((_, v) => ({ lods: [0, 1, 2].map(l => makeBroadleaf(new Geo(), v, l, rng(31871 + 373 * v))) }));
  const near = foliageMaterial(scans, false, true), far = foliageMaterial(scans, false, false);
  const list = items.map(it => makeItem(it.x, it.y, it.z, it.scale, it.rot, it.variant, it.variant === 2 ? 1 : 0, Math.max(0.8, it.scale)));
  return new LodSet({ name: "broadleaves", variants, materials: [near, far, far], dists: [37, 112], items: list, group });
}

// src/render/props/rocks.js
var TAU10 = Math.PI * 2;
function hash3(x, y, z) {
  let h = Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(z, 1440662683) | 0;
  h = Math.imul(h ^ h >>> 13, 1274126177);
  return ((h ^ h >>> 16) >>> 0) / 4294967296;
}
function noise3(x, y, z) {
  const i = Math.floor(x), j = Math.floor(y), k = Math.floor(z), u = x - i, v = y - j, w = z - k;
  const su = u * u * (3 - 2 * u), sv = v * v * (3 - 2 * v), sw = w * w * (3 - 2 * w);
  const l = (a, b, t) => a + (b - a) * t;
  return l(
    l(l(hash3(i, j, k), hash3(i + 1, j, k), su), l(hash3(i, j + 1, k), hash3(i + 1, j + 1, k), su), sv),
    l(l(hash3(i, j, k + 1), hash3(i + 1, j, k + 1), su), l(hash3(i, j + 1, k + 1), hash3(i + 1, j + 1, k + 1), su), sv),
    sw
  );
}
function icosphere(freq) {
  const t = (1 + Math.sqrt(5)) / 2;
  let verts = [[-1, t, 0], [1, t, 0], [-1, -t, 0], [1, -t, 0], [0, -1, t], [0, 1, t], [0, -1, -t], [0, 1, -t], [t, 0, -1], [t, 0, 1], [-t, 0, -1], [-t, 0, 1]].map((v) => {
    const l = Math.hypot(...v);
    return v.map((c) => c / l);
  });
  let faces = [[0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11], [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8], [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9], [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1]];
  for (let s = 0; s < freq; s++) {
    const cache3 = /* @__PURE__ */ new Map(), next = [];
    const mid = (a, b) => {
      const key2 = a < b ? a * 1e5 + b : b * 1e5 + a;
      if (cache3.has(key2)) return cache3.get(key2);
      const m = [0, 1, 2].map((c) => verts[a][c] + verts[b][c]), l = Math.hypot(...m);
      verts.push(m.map((c) => c / l));
      cache3.set(key2, verts.length - 1);
      return verts.length - 1;
    };
    for (const [a, b, c] of faces) {
      const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  return { verts, faces };
}
function boulder(seed, lod, opts = {}) {
  const r = rng(seed);
  const planes = [];
  const nPlanes = opts.planes ?? 11;
  for (let i = 0; i < nPlanes; i++) {
    const a = r() * TAU10, up = (r() - 0.25) * 1.3;
    const n = [Math.cos(a), up, Math.sin(a)], l = Math.hypot(...n);
    planes.push({ n: n.map((c) => c / l), d: 0.6 + r() * 0.3 });
  }
  const sx = (opts.sx ?? 1) * (0.85 + r() * 0.5), sy = (opts.sy ?? 0.72) * (0.8 + r() * 0.45), sz = 0.85 + r() * 0.4;
  const off = r() * 100;
  const shape = (v) => {
    let x = v[0], y = v[1], z = v[2];
    const k = 0.78 + 0.5 * noise3(x * 1.2 + off, y * 1.2 + off, z * 1.2 + off);
    x *= k;
    y *= k;
    z *= k;
    for (const p of planes) {
      const d = x * p.n[0] + y * p.n[1] + z * p.n[2] - p.d;
      if (d > 0) {
        x -= p.n[0] * d;
        y -= p.n[1] * d;
        z -= p.n[2] * d;
      }
    }
    x *= sx;
    y *= sy;
    z *= sz;
    if (y < -0.3) y = -0.3 + (y + 0.3) * 0.25;
    return [x, y + 0.12, z];
  };
  const { verts, faces } = icosphere(lod === 0 ? 2 : lod === 1 ? 1 : 0);
  const g = new Geo();
  for (const v of verts) {
    const [x, y, z] = shape(v);
    const tone = Math.min(1, 0.45 + 0.6 * Math.max(0, y + 0.2));
    g.v(x, y, z, [tone, r(), 0]);
  }
  for (const [a, b, c] of faces) g.tri(a, b, c);
  return g.orient();
}
function strataProfile(r, kind) {
  const seams = Array.from({ length: 3 }, () => [0.16 + r() * 0.68, 0.055 + r() * 0.065, 0.025 + r() * 0.035]);
  const env = (t) => {
    if (kind === "hoodoo") return t < 0.72 ? 0.62 - 0.25 * t : t < 0.8 ? 0.44 + (t - 0.72) * 5.5 : 0.88 * Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.8) / 0.23, 2))) + 0;
    if (kind === "mesa") return t < 0.9 ? 1 - 0.16 * t : 0.86 * Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.9) / 0.12, 2)));
    if (kind === "fin") return (1 - 0.45 * t) * (t < 0.92 ? 1 : Math.sqrt(Math.max(0, 1 - Math.pow((t - 0.92) / 0.09, 2))));
    return 1 - 0.5 * t * t;
  };
  return t => {
    const erosion = seams.reduce((depth, [y, width, cut]) => depth + cut * Math.exp(-(((t - y) / width) ** 2)), 0);
    return Math.max(0.03, env(t) * (1 - erosion));
  };
}
function sandstone(seed, lod, kind) {
  const r = rng(seed);
  const dims = { hoodoo: [1.1, 4.6, 1.1], mesa: [2.6, 2.3, 2.1], fin: [3.2, 3.4, 0.95], stack: [1.5, 2.6, 1.4] }[kind];
  const prof = strataProfile(r, kind);
  const rows = lod === 0 ? 15 : lod === 1 ? 6 : 3, K = lod === 0 ? 10 : lod === 1 ? 7 : 5;
  const off = r() * 50, leanX = (r() - 0.5) * 0.5, leanZ = (r() - 0.5) * 0.4;
  const round2 = [];
  for (let k = 0; k < K; k++) round2.push(0.84 + r() * 0.32);
  const g = new Geo();
  const idx2 = [];
  for (let j = 0; j <= rows; j++) {
    const t = j / rows, y = -0.35 + (dims[1] + 0.35) * t;
    const tt = Math.max(0, y / dims[1]);
    const row = [];
    for (let k = 0; k < K; k++) {
      const a = k / K * TAU10 + 0.11 * Math.sin(tt * 5 + k);
      const tilt = Math.min(1, Math.max(0, tt + 0.055 * Math.cos(a + off)));
      const cleft = Math.sin(a * 4.06 + 1.6 * tt + off) ** 8 * 0.125;
      const rr2 = prof(tilt) * round2[k] * (0.83 - cleft + 0.31 * noise3(Math.cos(a) * 2.1 + off, tt * 3.8, Math.sin(a) * 2.2 + off));
      const x = Math.cos(a) * rr2 * dims[0] + leanX * tt * tt * dims[1] * 0.3, z = Math.sin(a) * rr2 * dims[2] + leanZ * tt * tt * dims[1] * 0.3;
      row.push(g.v(x, y, z, [Math.min(1, 0.5 + 0.5 * tt + 0.25 * (rr2 - 0.6)), r(), 1]));
    }
    idx2.push(row);
  }
  for (let j = 0; j < rows; j++) for (let k = 0; k < K; k++) g.quad(idx2[j + 1][k], idx2[j + 1][(k + 1) % K], idx2[j][(k + 1) % K], idx2[j][k]);
  const top = idx2[rows];
  let cx = 0, cz = 0;
  for (const i of top) {
    cx += g.p[i * 3];
    cz += g.p[i * 3 + 2];
  }
  const c = g.v(cx / K, dims[1] + 0.08, cz / K, [1, r(), 1]);
  for (let k = 0; k < K; k++) g.tri(c, top[(k + 1) % K], top[k]);
  return g.orient();
}
var ARCH = { span: 9.6, rise: 13.2, tube: 2.3 };
function archPoint(variant, t) {
  const a = Math.PI * t;
  const skew = variant === 0 ? 0.16 : -0.1;
  const x = -Math.cos(a) * ARCH.span + Math.sin(a) * skew * ARCH.span * 0.5;
  const y = Math.pow(Math.sin(a), 0.82) * ARCH.rise - 2.5 * (1 - Math.sin(a)) * (t < 0.5 ? 1 : 1.2);
  const z = Math.sin(a * 2) * (variant === 0 ? 0.9 : -1.2);
  const leg = Math.pow(Math.abs(Math.cos(a)), 1.6);
  const rad = ARCH.tube * (0.8 + 0.85 * leg * (t < 0.5 ? variant === 0 ? 1.25 : 0.9 : variant === 0 ? 0.9 : 1.3));
  return [x, y, z, rad];
}
function archPath(variant, n = 24) {
  const out = [];
  for (let i = 0; i <= n; i++) out.push(archPoint(variant, i / n));
  return out;
}
function arch(variant, lod) {
  const r = rng(4242 + variant * 77);
  const segs = lod === 0 ? 34 : lod === 1 ? 14 : 8, K = lod === 0 ? 11 : lod === 1 ? 7 : 5;
  const g = new Geo();
  const off = variant * 31.7;
  const idx2 = [];
  for (let j = 0; j <= segs; j++) {
    const t = j / segs;
    const [x, y, z, rad] = archPoint(variant, t);
    const [x1, y1, z1] = archPoint(variant, Math.min(1, t + 0.01)), [x0, y0, z0] = archPoint(variant, Math.max(0, t - 0.01));
    let tx = x1 - x0, ty = y1 - y0, tz = z1 - z0;
    const tl = Math.hypot(tx, ty, tz);
    tx /= tl;
    ty /= tl;
    tz /= tl;
    let bx = -tz * tx, by = -tz * ty, bz = 1 - tz * tz;
    const bl = Math.hypot(bx, by, bz);
    bx /= bl;
    by /= bl;
    bz /= bl;
    const nx = ty * bz - tz * by, ny = tz * bx - tx * bz, nz = tx * by - ty * bx;
    const row = [];
    for (let k = 0; k < K; k++) {
      const a = k / K * TAU10;
      const ca = Math.cos(a), sa = Math.sin(a);
      const sq = 1 / Math.pow(Math.pow(Math.abs(ca), 3.2) + Math.pow(Math.abs(sa), 3.2), 1 / 3.2);
      let px2 = x + (nx * ca * 0.82 + bx * sa * 1.18) * rad * sq, py2 = y + (ny * ca * 0.82 + by * sa * 1.18) * rad * sq, pz2 = z + (nz * ca * 0.82 + bz * sa * 1.18) * rad * sq;
      const bed = Math.floor(py2 / 0.9 + 0.35 * noise3(px2 * 0.2 + off, 0, pz2 * 0.2));
      const cut = (hash3(bed, variant, 5) - 0.5) * 0.5 + (noise3(px2 * 0.45 + off, py2 * 0.45, pz2 * 0.45) - 0.5) * 0.9;
      const dx = px2 - x, dy = py2 - y, dz = pz2 - z, dl = Math.hypot(dx, dy, dz) || 1;
      px2 += dx / dl * cut * rad * 0.34;
      py2 += dy / dl * cut * rad * 0.2;
      pz2 += dz / dl * cut * rad * 0.34;
      row.push(g.v(px2, py2, pz2, [Math.min(1, 0.55 + 0.04 * Math.max(0, py2)), r(), 1]));
    }
    idx2.push(row);
  }
  for (let j = 0; j < segs; j++) for (let k = 0; k < K; k++) g.quad(idx2[j][k], idx2[j][(k + 1) % K], idx2[j + 1][(k + 1) % K], idx2[j + 1][k]);
  g.orient();
  if (lod < 2) {
    const feet = [archPoint(variant, 0.02), archPoint(variant, 0.98)];
    let n = 0;
    for (const [fx, , fz, rad] of feet) for (let i = 0; i < (lod === 0 ? 4 : 2); i++) {
      const b = boulder(900 + variant * 50 + n++, lod === 0 ? 1 : 2, { sy: 0.9, planes: 9 });
      const s = (0.7 + r() * 0.9) * (i === 0 ? 1.6 : 1), a = r() * TAU10, d = rad * (0.9 + r() * 0.7), ca = Math.cos(r() * TAU10), sa = Math.sqrt(1 - ca * ca);
      const ox = fx + Math.cos(a) * d, oz = fz + Math.sin(a) * d * 1.3;
      const base = g.count;
      g.add(b, (x, y, z) => [ox + (x * ca + z * sa) * s, y * s - 0.1, oz + (z * ca - x * sa) * s]);
      for (let k = base; k < g.count; k++) g.c[k * 3 + 2] = 1;
    }
  }
  return g;
}
function rockMaterial(scans, cold, near) {
  const scan = texture(scans.surfaces);
  return propMaterial({
    name: cold ? "props.alpineStone" : "props.sandstone",
    surface: ({ p, q, n, iA, iB, col, local, nLocal }) => {
      const pos = local.mul(iA.w).mul(0.43).add(iB.z.mul(3.14));
      const axis = abs(nLocal).pow(vec3(3)).toVar();
      const sum = axis.x.add(axis.y).add(axis.z).max(0.0001);
      const sx = scanTile(scan, SCAN.stone, pos.zy).rgb;
      const sy = scanTile(scan, SCAN.stone, pos.xz).rgb;
      const sz = scanTile(scan, SCAN.stone, pos.xy).rgb;
      const scanned = sx.mul(axis.x).add(sy.mul(axis.y)).add(sz.mul(axis.z)).div(sum);
      const strata = local.y.add(local.x.mul(0.087)).add(local.z.mul(0.12)).mul(1.46);
      const macro = vnoise3(local.xz.mul(0.72).add(iB.z.mul(7.6)));
      const seams = smoothstep2(0.06, 0.23, abs(sin(strata.add(macro.mul(0.48))))).mul(0.23).add(0.77);
      const average = dot(scanned, vec3(0.29, 0.55, 0.16));
      const alpine = scanned.mul(vec3(0.43, 0.59, 0.78)).add(average.mul(vec3(0.22, 0.27, 0.29)));
      const canyon = scanned.mul(vec3(1.03, 0.88, 0.81))
        .add(vec3(0.081, 0.044, 0.031).mul(macro.mul(0.63).add(0.54))).mul(seams);
      const damp = smoothstep2(-0.22, 0.55, local.y).mul(0.36).add(0.64);
      const moss = mix(canyon.mul(vec3(0.58, 0.74, 0.68)), vec3(0.095, 0.123, 0.049),
        smoothstep2(0.43, 0.81, macro).mul(smoothstep2(0.28, 0.85, n.y)).mul(0.64));
      const base = cold ? alpine : mix(canyon, moss.mul(damp), iB.w);
      const dust = smoothstep2(0.44, 0.85, n.y.add(macro.sub(0.5).mul(0.28))).mul(cold ? iB.w : float(0));
      const powder = scanTile(scan, SCAN.snow, pos.xz).rgb.mul(1.75).add(0.12).min(1);
      const albedo = mix(base, powder.mul(vec3(0.93, 0.98, 1.03)), dust.mul(0.94));
      const light = sunLight2(p).mul(terrainLit(p)).mul(near ? mix(float(0.32), float(1), dynShadow(p)) : 1);
      const bounce = skyAmbient2(p, n).add(groundBounce2(p, n).mul(0.52));
      return hazed(albedo.mul(light.mul(dot(n, sunDir2(p)).max(0)).add(bounce)).mul(col.x.mul(0.42).add(0.59)), p, q);
    }
  });
}
var BASALT = [
  (lod) => boulder(11, lod),
  (lod) => boulder(23, lod, { sy: 1, sx: 0.8 }),
  (lod) => boulder(37, lod, { sy: 0.5, sx: 1.35 }),
  (lod) => boulder(51, lod, { sy: 1.25, sx: 0.7, planes: 14 })
];
var SAND = [
  (lod) => sandstone(101, lod, "hoodoo"),
  (lod) => sandstone(113, lod, "mesa"),
  (lod) => sandstone(127, lod, "fin"),
  (lod) => sandstone(139, lod, "stack"),
  (lod) => boulder(151, lod, { sy: 0.6 })
];
var BASALT_DIM = [[1.05, 0.85], [0.9, 1.1], [1.3, 0.6], [0.8, 1.35]];
var SAND_DIM = [[0.95, 4.6], [2.5, 2.3], [2.4, 3.4], [1.4, 2.6], [1.1, 0.7]];
function createRocks(basaltItems, sandItems, archItems, group, scans) {
  const out = {};
  const mk = (it) => makeItem(it.x, it.y, it.z, it.scale, it.rot, it.variant, it.meadow ?? it.snow ?? 0, Math.max(0.6, it.scale));
  {
    const variants = BASALT.map((fn) => ({ lods: [0, 1, 2].map((l) => fn(l).smooth().build()) }));
    out.basalt = new LodSet({ name: "basalt", variants, materials: [rockMaterial(scans, true, true), rockMaterial(scans, true, false)], dists: [48, 130], items: basaltItems.map(mk), group });
  }
  {
    const variants = SAND.map((fn, i) => ({ lods: [0, 1, 2].map((l) => {
      const g = fn(l);
      if (i === 4) for (let k = 0; k < g.count; k++) g.c[k * 3 + 2] = 1;
      return g.smooth().build();
    }) }));
    out.sandstone = new LodSet({ name: "sandstone", variants, materials: [rockMaterial(scans, false, true), rockMaterial(scans, false, false)], dists: [60, 150], items: sandItems.map(mk), group });
  }
  if (archItems.length) {
    const variants = [0, 1].map((v) => ({ lods: [0, 1, 2].map((l) => arch(v, l).smooth().build()) }));
    out.arches = new LodSet({ name: "arches", variants, materials: [rockMaterial(scans, false, true), rockMaterial(scans, false, false)], dists: [150, 320], items: archItems.map(mk), group });
  }
  return out;
}

// src/render/props/shards.js
var TAU11 = Math.PI * 2;
var SHARD_H = 4.6;
function spike(g, r, base, axis, h, rad, sides, id) {
  const a = axis, ref = Math.abs(a[1]) < 0.95 ? [0, 1, 0] : [1, 0, 0];
  let u = [a[1] * ref[2] - a[2] * ref[1], a[2] * ref[0] - a[0] * ref[2], a[0] * ref[1] - a[1] * ref[0]];
  const ul = Math.hypot(...u);
  u = u.map((c) => c / ul);
  const v = [a[1] * u[2] - a[2] * u[1], a[2] * u[0] - a[0] * u[2], a[0] * u[1] - a[1] * u[0]];
  const phase = r() * 6.28, twist = r() * TAU11;
  const facet = [];
  for (let k = 0; k < sides; k++) facet.push(0.8 + r() * 0.4);
  const ring = (t, k0) => {
    const row = [];
    for (let k = 0; k < sides; k++) {
      const ang = twist + k / sides * TAU11, rr2 = rad * k0 * facet[k];
      row.push(g.v(
        base[0] + a[0] * h * t + (u[0] * Math.cos(ang) + v[0] * Math.sin(ang)) * rr2,
        base[1] + a[1] * h * t + (u[1] * Math.cos(ang) + v[1] * Math.sin(ang)) * rr2,
        base[2] + a[2] * h * t + (u[2] * Math.cos(ang) + v[2] * Math.sin(ang)) * rr2,
        [0.5 + 0.5 * t, id, 0],
        [t, 0, phase, 0]
      ));
    }
    return row;
  };
  const shoulder = 0.62 + r() * 0.2;
  const r0 = ring(-0.12, 1.08), r1 = ring(shoulder, 0.86);
  const tipOff = (r() - 0.5) * rad * 0.7;
  const tip = g.v(base[0] + a[0] * h + u[0] * tipOff, base[1] + a[1] * h + u[1] * tipOff, base[2] + a[2] * h + u[2] * tipOff, [1, id, 0], [1, 0, phase, 0]);
  for (let k = 0; k < sides; k++) {
    const k1 = (k + 1) % sides;
    g.quad(r1[k], r1[k1], r0[k1], r0[k]);
    g.tri(tip, r1[k1], r1[k]);
  }
}
function buildCluster(variant, lod) {
  const r = rng(7001 + variant * 53);
  const g = new Geo();
  const layouts = [
    { n: 7, spread: 1.2, tilt: 0.42, hero: 1 },
    // crown of spikes
    { n: 5, spread: 0.8, tilt: 0.22, hero: 1.25 },
    // one tall needle and its children
    { n: 9, spread: 1.7, tilt: 0.7, hero: 0.72 },
    // low fan, splayed
    { n: 6, spread: 1.1, tilt: 0.5, hero: 0.9 }
    // leaning shelf
  ][variant];
  const n = lod === 0 ? layouts.n + 4 : lod === 1 ? layouts.n : 3;
  const lean = variant === 3 ? [0.45, 0, 0.2] : [0, 0, 0];
  for (let i = 0; i < n; i++) {
    const hero = i === 0;
    const small = i >= layouts.n;
    const ang = i / Math.min(n, layouts.n) * TAU11 + r() * 0.9, d = hero ? 0 : (small ? 1.25 : 0.45 + r() * 0.55) * layouts.spread;
    const tilt2 = hero ? 0.08 : layouts.tilt * (0.6 + r() * 0.8) * (small ? 1.5 : 1);
    let axis = [Math.cos(ang) * tilt2 + lean[0], 1, Math.sin(ang) * tilt2 + lean[2]];
    const al = Math.hypot(...axis);
    axis = axis.map((c) => c / al);
    const h = SHARD_H * (hero ? layouts.hero : small ? 0.12 + r() * 0.12 : 0.28 + r() * 0.5 * layouts.hero);
    const rad = (hero ? 0.46 : small ? 0.16 : 0.2 + r() * 0.2) * (0.9 + 0.2 * r());
    spike(g, r, [Math.cos(ang) * d, -0.1, Math.sin(ang) * d], axis, h, rad, lod === 2 ? 4 : hero ? 6 : 5, i / n);
  }
  return g.orient().faceted().build();
}
function shardMaterial(dyn) {
  return propMaterial({
    name: "props.shard",
    surface: ({ p, q, n, V, iB, col: col2, aux, local }) => {
      const ndv = dot(n, V).max(0);
      const fres = pow(ndv.oneMinus(), 2.6);
      const rd = refract(V.negate(), n, float(0.72));
      const ip = local.mul(1.35).add(rd.mul(0.85)).add(col2.y.mul(13));
      const cell = hash13(floor(ip.mul(vec3(1.9, 0.9, 1.9))));
      const vein = vnoise32(ip.mul(2.3));
      const depth2 = mix(vec3(6e-3, 0.06, 0.17), vec3(0.07, 0.36, 0.62), pow(cell.mul(0.7).add(vein.mul(0.3)), 1.6));
      const albedo = mix(depth2, vec3(0.7, 0.9, 1), fres.mul(0.6).add(pow(aux.x, 4).mul(0.3)).clamp(0, 1));
      const L2 = sunDir2(p);
      const through = smoothstep2(float(-0.2), float(0.9), dot(V.negate(), L2)).mul(sunVis(p));
      const pulse = sin(propTime.mul(0.9).add(aux.z).add(iB.z.mul(20))).mul(0.18).add(0.82);
      const root = pow(aux.x.oneMinus().clamp(0, 1), 2.2);
      const glow = vec3(0.06, 0.5, 1).mul(root.mul(1.5).mul(pulse).add(cell.mul(cell).mul(0.06))).add(sunLight2(p).mul(vec3(0.35, 0.8, 1)).mul(through).mul(cell.mul(0.5).add(0.35)).mul(0.6)).add(skyColour2(p).mul(fres).mul(0.7));
      return toon({ albedo, n, p, q, V }, {
        dyn,
        rim: 0.55,
        rimColour: vec3(0.8, 0.96, 1),
        shadeTint: vec3(0.6, 0.9, 1.3),
        spec: { power: 180, strength: 2.6, hard: true, colour: vec3(1, 0.98, 0.94) },
        emissive: glow
      });
    }
  });
}
function createShards(items, group) {
  const variants = [0, 1, 2, 3].map((v) => ({ lods: [0, 1, 2].map((l) => buildCluster(v, l)) }));
  const list = items.map((it) => makeItem(it.x, it.y, it.z, it.scale, it.rot, it.variant, 0, Math.max(0.8, it.scale)));
  return new LodSet({ name: "shards", variants, materials: [shardMaterial(true), shardMaterial(false)], dists: [70, 170], items: list, group });
}

// src/render/props/water.js
init_bend();
init_space();
var SNOW_EDGE2 = Math.sin(2 * Math.PI * 46 / P);
var originCS = uniform(new Vector2(1, 0));
function reflectedCylinder(q, n, V, ang) {
  const Rf = reflect(V.negate(), n);
  const Rb = bendTurn(vec3(Rf.x, max(Rf.y, 0.03), Rf.z).normalize(), ang);
  const o2 = vec2(q.x.sub(bendOriginX), q.y.sub(R)), d2 = Rb.xy;
  const a = dot(d2, d2).max(1e-5), b = dot(o2, d2), c = dot(o2, o2).sub(R * R);
  const tWall = b.negate().add(sqrt(max(b.mul(b).sub(a.mul(c)), 0))).div(a);
  const zEnd = mix(float(-HALF_L), float(HALF_L), smoothstep2(float(-1e-3), float(1e-3), Rb.z));
  const tEnd = zEnd.sub(q.z).div(Rb.z.add(Rb.z.greaterThanEqual(0).select(float(1e-4), float(-1e-4))));
  const endHit = smoothstep2(float(0), float(1), tWall.sub(tEnd).div(12)).mul(smoothstep2(float(0), float(0.5), tEnd));
  const tHit = min(tWall, max(tEnd, 0));
  const hit = q.add(Rb.mul(tHit));
  const hx = hit.x.sub(bendOriginX), hy = float(R).sub(hit.y);
  const cosx = hy.mul(originCS.x).sub(hx.mul(originCS.y)).div(length(vec2(hx, hy)).max(1));
  const snowUp = smoothstep2(float(-SNOW_EDGE2), float(SNOW_EDGE2), cosx);
  const flatHit = vec3(0, 0, hit.z.clamp(-HALF_L, HALF_L));
  const upIrr = sunLight2(flatHit).mul(sunDir2(flatHit).y.max(0.2)).add(skyColour2(flatHit).mul(0.7));
  const land = mix(vec3(0.8, 0.56, 0.33), vec3(0.88, 0.92, 0.97), snowUp).mul(upIrr);
  const wall = mix(skyColour2(vec3(0, 0, -HALF_L)).mul(0.45), skyColour2(vec3(0, 0, HALF_L)).mul(0.5), smoothstep2(float(-0.2), float(0.2), Rb.z));
  return hazed(mix(land, wall, endHit), flatHit, hit);
}
function createWater(pools2, ground) {
  const pos = [], dep = [], kind = [], idx2 = [];
  const info = [];
  for (const pool of pools2) {
    const pad = 3.5, cell = Math.max(0.45, Math.min(0.9, pool.r / 22));
    const n = Math.ceil((pool.r + pad) * 2 / cell);
    const x0 = pool.x - n * cell / 2, z0 = pool.z - n * cell / 2;
    const base = pos.length / 3;
    const d = new Float32Array((n + 1) * (n + 1));
    let wet = 0;
    for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
      const x = x0 + i * cell, z = z0 + j * cell;
      const depth2 = pool.y - ground(wrapX(x), z);
      d[j * (n + 1) + i] = depth2;
      pos.push(x, pool.y, z);
      dep.push(depth2);
      kind.push(pool.snow ?? 0);
    }
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const a = j * (n + 1) + i, b = a + 1, c = a + n + 1, e = c + 1;
      if (Math.max(d[a], d[b], d[c], d[e]) < -0.12) continue;
      idx2.push(base + a, base + c, base + b, base + b, base + c, base + e);
      wet++;
    }
    info.push({ ...pool, quads: wet });
  }
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.setAttribute("depth", new Float32BufferAttribute(dep, 1));
  g.setAttribute("kind", new Float32BufferAttribute(kind, 1));
  g.setIndex(pos.length / 3 > 65535 ? new Uint32BufferAttribute(idx2, 1) : new Uint16BufferAttribute(idx2, 1));
  const m = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false });
  m.name = "props.water";
  const p0 = positionGeometry;
  const q02 = bendPoint(p0);
  m.vertexNode = clip3(q02);
  const vP = varying(p0), vQ = varying(q02), vAng = varying(bendAngle(p0)), vDepth = varying(attribute("depth", "float")), vKind = varying(attribute("kind", "float"));
  m.colorNode = Fn(() => {
    const p = vP, q = vQ, t = propTime;
    const depth2 = vDepth;
    const V = bendTurn(normalize2(cameraPosition.sub(q)), vAng.negate());
    const dist = length(cameraPosition.sub(q));
    const uvw = p.xz;
    const wave = (dx, dy, k, sp, amp) => vec2(dx, dy).mul(cos(uvw.x.mul(dx).add(uvw.y.mul(dy)).mul(k).add(t.mul(sp)))).mul(k * amp);
    let grad = wave(0.8, 0.6, 1.7, 1.1, 0.012).add(wave(-0.5, 0.86, 2.9, -1.5, 7e-3)).add(wave(0.2, -0.98, 4.3, 1.9, 4e-3));
    const e = 0.12;
    const nz = (o) => vnoise3(uvw.mul(1.6).add(o).add(vec2(t.mul(0.21), t.mul(-0.16)))).add(vnoise3(uvw.mul(3.7).sub(o).add(vec2(t.mul(-0.33), t.mul(0.27)))).mul(0.5));
    const n0 = nz(vec2(0)), nx = nz(vec2(e, 0)), nzz = nz(vec2(0, e));
    const calm = smoothstep2(float(0), float(0.5), depth2).mul(0.75).add(0.25);
    const far = smoothstep2(float(40), float(160), dist).oneMinus().mul(0.75).add(0.25);
    grad = grad.add(vec2(nx.sub(n0), nzz.sub(n0)).div(e).mul(0.028)).mul(calm).mul(far);
    const n = normalize2(vec3(grad.x.negate(), 1, grad.y.negate()));
    const fine = (o) => vnoise3(uvw.mul(9).add(o).add(vec2(t.mul(0.7), t.mul(-0.55))));
    const f0 = fine(vec2(0)), fgrad = vec2(fine(vec2(0.05, 0)).sub(f0), fine(vec2(0, 0.05)).sub(f0)).div(0.05).mul(0.05).mul(far);
    const nFine = normalize2(vec3(grad.x.add(fgrad.x).negate(), 1, grad.y.add(fgrad.y).negate()));
    const ndv = dot(n, V).max(0.02);
    const F = pow(ndv.oneMinus(), 5).mul(0.98).add(0.02).min(0.62);
    const refl = reflectedCylinder(q, n, V, vAng);
    const up = vec3(0, 1, 0);
    const vis = sunVis(p).mul(dynShadow(p));
    const L2 = sunDir2(p);
    const sun = sunLight2(p).mul(vis);
    const amb = skyAmbient2(p, up);
    const lightIn = sun.mul(L2.y.max(0)).add(amb);
    const bed = mix(vec3(0.46, 0.33, 0.19), vec3(0.2, 0.22, 0.25), vKind);
    const dd = depth2.max(0);
    const absorb = exp(dd.mul(vec3(2.75, 1.14, 0.82)).negate());
    const scatter = mix(vec3(0.022, 0.185, 0.157), vec3(0.018, 0.147, 0.197), vKind);
    const body = bed.mul(absorb).add(scatter.mul(exp(dd.mul(-1.3)).oneMinus())).mul(lightIn);
    const skyReflected = mix(refl.mul(vec3(0.68, 0.83, 0.95)), vec3(0.38, 0.49, 0.59).mul(lightIn), 0.22);
    let col2 = mix(body, skyReflected, F);
    const H = normalize2(L2.add(V));
    const spec = pow(dot(nFine, H).max(0), 270);
    const glint = smoothstep2(float(0.25), float(0.8), spec).mul(2.2).add(pow(dot(n, H).max(0), 102).mul(0.33));
    col2 = col2.add(sun.mul(glint).mul(calm));
    const wob = vnoise3(uvw.mul(2.3).add(t.mul(0.15))).sub(0.5);
    const edge = depth2.add(wob.mul(0.09)).add(sin(t.mul(0.9).add(p.x.mul(0.6)).add(p.z.mul(0.45))).mul(0.025));
    const foam = smoothstep2(float(0.012), float(0.045), edge).mul(smoothstep2(float(0.07), float(0.12), edge).oneMinus());
    const lap = pow(sin(edge.mul(15).sub(t.mul(1.3))).mul(0.5).add(0.5), 10).mul(smoothstep2(float(0.2), float(0.75), edge).oneMinus()).mul(smoothstep2(float(0.1), float(0.2), edge)).mul(0.22);
    const foamCol = mix(vec3(0.92, 0.9, 0.82), vec3(0.86, 0.95, 1), vKind).mul(lightIn);
    col2 = mix(col2, foamCol, max(foam.mul(smoothstep2(-0.18, 0.25, wob)), lap).mul(0.67));
    const alpha = smoothstep2(float(0), float(0.045), edge);
    return vec4(hazed(col2, p, q), alpha);
  })();
  const mesh = new Mesh(g, m);
  mesh.name = "props.water";
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = -2;
  return { mesh, pools: info, tris: idx2.length / 3 };
}
function resolvePool(raw, ground, snowAt2) {
  const x = wrapX(raw.x), z = raw.z;
  const r = raw.r ?? raw.radius ?? 10;
  let low = Infinity, rim = Infinity;
  for (let k = 0; k < 24; k++) {
    const a = k / 24 * Math.PI * 2;
    rim = Math.min(rim, ground(x + Math.cos(a) * (r + 1), z + Math.sin(a) * (r + 1)));
    for (const f of [0, 0.35, 0.7]) low = Math.min(low, ground(x + Math.cos(a) * r * f, z + Math.sin(a) * r * f));
  }
  let y = raw.level ?? raw.waterY ?? raw.water ?? raw.y;
  if (typeof y !== "number" || y < low + 0.05 || y > rim + 0.6) y = rim > low + 0.1 ? low + (rim - low) * 0.82 : low + 0.2;
  return { x, z, r, y, snow: snowAt2(x, z), depth: y - low };
}

// src/render/props/beacons.js
init_bend();
init_space();
var TAU12 = Math.PI * 2;
var BEACON = { height: 13.7, crystalY: 11.2, glyphY: 5.3, glyphR: 0.8, footprint: 3.4 };
var ICE = [0.07, 0.68, 1];
var EMBER = [1, 0.44, 0.05];
var heartbeat = (seed) => {
  const h = fract(propTime.mul(0.42).add(seed));
  return exp(h.mul(-9)).add(exp(h.sub(0.17).max(0).mul(-9)).mul(step(0.17, h)).mul(0.6));
};
function buildBeacon() {
  const g = new Geo();
  const stone = (x, y, z, tone = 0.8) => g.v(x, y, z, [tone, 0, 0]);
  {
    const prof = [[3.4, -1.6], [3.4, 0.45], [2.8, 0.45], [2.8, 0.85], [2.25, 0.85], [2.25, 1.25], [0.9, 1.25]];
    const K = 6, rows = prof.map(([rad, y], j) => {
      const row = [];
      for (let k = 0; k < K; k++) {
        const a = k / K * TAU12 + Math.PI / 6;
        row.push(stone(Math.cos(a) * rad, y, Math.sin(a) * rad, 0.55 + 0.06 * j));
      }
      return row;
    });
    for (let j = 0; j < rows.length - 1; j++) for (let k = 0; k < K; k++) g.quad(rows[j + 1][k], rows[j + 1][(k + 1) % K], rows[j][(k + 1) % K], rows[j][k]);
  }
  const section = (hx, hz, c2) => [[hx, hz - c2], [hx - c2, hz], [-(hx - c2), hz], [-hx, hz - c2], [-hx, -(hz - c2)], [-(hx - c2), -hz], [hx - c2, -hz], [hx, -(hz - c2)]];
  {
    const levels = [[1.25, 1.28, 0.66], [2, 1.24, 0.63], [2.12, 1.2, 0.6], [7.5, 1.08, 0.52], [7.62, 1.12, 0.55], [8.2, 1.1, 0.54]];
    const rows = levels.map(([y, hx, hz], j) => section(hx, hz, 0.16).map(([x, z]) => stone(x, y, z, 0.7 + 0.05 * j)));
    for (let j = 0; j < rows.length - 1; j++) for (let k = 0; k < 8; k++) g.quad(rows[j + 1][k], rows[j + 1][(k + 1) % 8], rows[j][(k + 1) % 8], rows[j][k]);
    const top = rows[rows.length - 1], c2 = stone(0, 8.2, 0, 0.6);
    for (let k = 0; k < 8; k++) g.tri(c2, top[(k + 1) % 8], top[k]);
  }
  for (const sg of [-1, 1]) {
    const y0 = 8.2, inner = 0.52 * sg;
    const b = [[inner, 0.5], [1.1 * sg, 0.5], [1.1 * sg, -0.5], [inner, -0.5]].map(([x, z]) => stone(x, y0, z, 0.85));
    const t = [[inner, 0.36, 12.7], [0.82 * sg, 0.36, BEACON.height], [0.82 * sg, -0.36, BEACON.height], [inner, -0.36, 12.7]].map(([x, z, y]) => stone(x, y, z, 1));
    for (let k = 0; k < 4; k++) {
      const k1 = (k + 1) % 4;
      if (sg > 0) g.quad(t[k], t[k1], b[k1], b[k]);
      else g.quad(t[k1], t[k], b[k], b[k1]);
    }
    if (sg > 0) g.quad(t[0], t[3], t[2], t[1]);
    else g.quad(t[0], t[1], t[2], t[3]);
  }
  const body = g.faceted();
  const c = new Geo();
  const cy = BEACON.crystalY, hh = 1.3, rr2 = 0.36;
  const topV = c.v(0, cy + hh, 0, [1, 1, 0]), botV = c.v(0, cy - hh, 0, [1, 1, 0]);
  const eq = [0, 1, 2, 3].map((k) => c.v(Math.cos(k * TAU12 / 4) * rr2, cy + 0.15, Math.sin(k * TAU12 / 4) * rr2, [1, 1, 0]));
  for (let k = 0; k < 4; k++) {
    c.tri(topV, eq[(k + 1) % 4], eq[k]);
    c.tri(botV, eq[k], eq[(k + 1) % 4]);
  }
  body.add(c.faceted());
  return body.build();
}
var glyph = Fn(([st]) => {
  const r = length(st), a = atan(st.y, st.x);
  const aa = float(0.018);
  const line = (d, w) => smoothstep2(w.sub(aa), w.add(aa), d).oneMinus();
  let m = line(abs(r.sub(0.62)), float(0.032));
  const a12 = fract(a.div(TAU12 / 12)).sub(0.5).mul(TAU12 / 12);
  const rx = r.mul(cos(a12)), ry = r.mul(sin(a12)).abs();
  const ray = smoothstep2(float(0.72), float(0.735), rx).mul(line(ry, float(0.062).mul(float(0.97).sub(rx).div(0.25).clamp(0, 1))));
  m = max(m, ray);
  const a6 = fract(a.div(TAU12 / 6).add(0.5)).sub(0.5).mul(TAU12 / 6);
  const px2 = r.mul(cos(a6)), py2 = r.mul(sin(a6)).abs();
  const arm = line(py2, float(0.026)).mul(ramp2(0.5, 0.48, px2));
  const seg = (x0, len2) => {
    const dx = px2.sub(x0), h = dx.mul(0.5).add(py2.mul(0.866)).div(len2).clamp(0, 1);
    return length(vec2(dx.sub(h.mul(len2).mul(0.5)), py2.sub(h.mul(len2).mul(0.866))));
  };
  const barbs = max(line(seg(0.2, 0.15), float(0.022)), line(seg(0.34, 0.11), float(0.022)));
  const heart = line(abs(max(px2, px2.mul(0.5).add(py2.mul(0.866))).sub(0.1)), float(0.022));
  return max(max(m, arm), max(barbs, heart));
});
var seasonColour = (season) => mix(vec3(...EMBER), vec3(...ICE), season);
function stoneMaterial() {
  const iC = attribute("iC", "vec4");
  return propMaterial({
    name: "props.beacon",
    displace: (local, { col: col2, iB }) => {
      const lvl = iC.x;
      const ang = propTime.mul(mix(float(0.25), float(2.4), lvl)).add(iB.z.mul(6.28));
      const c = cos(ang), s = sin(ang);
      const spun = vec3(local.x.mul(c).add(local.z.mul(s)), local.y.add(sin(propTime.mul(1.3).add(iB.z.mul(9))).mul(0.12)).add(lvl.mul(0.25)), local.z.mul(c).sub(local.x.mul(s)));
      return mix(local, spun, col2.y);
    },
    surface: ({ p, q, n, V, iB, col: col2, aux, local, nLocal }) => {
      const vC = varying(iC);
      const lvl = vC.x, season = iB.w;
      const glow = seasonColour(season);
      const part = col2.y;
      const grain2 = vnoise32(local.mul(vec3(2.2, 0.9, 2.2)).add(iB.z.mul(50)));
      let albedo = mix(vec3(0.3, 0.185, 0.12), vec3(0.15, 0.17, 0.215), season).mul(grain2.mul(0.5).add(0.75)).mul(col2.x);
      const groove = smoothstep2(float(0), float(0.04), abs(local.y.sub(2.06)).sub(0.05)).mul(smoothstep2(float(0), float(0.04), abs(local.y.sub(7.56)).sub(0.05)));
      albedo = albedo.mul(groove.mul(0.55).add(0.45));
      const cap = smoothstep2(float(0.55), float(0.7), aux.w.add(vnoise32(local.mul(1.7)).sub(0.5).mul(0.3))).mul(part.oneMinus());
      albedo = mix(albedo, mix(vec3(0.8, 0.56, 0.33), vec3(0.87, 0.91, 0.97), season), cap.mul(mix(float(0.7), float(1), season)));
      const face = smoothstep2(float(0.8), float(0.95), abs(nLocal.z));
      const st = vec2(local.x, local.y.sub(BEACON.glyphY)).div(BEACON.glyphR);
      const mark = glyph(st).mul(ramp2(1.12, 1.02, length(st)));
      const inGlyph = ramp2(1.2, 1.08, length(st));
      const channel = ramp2(0.06, 0.04, abs(local.x)).mul(inGlyph.oneMinus()).mul(smoothstep2(float(1.3), float(1.4), local.y)).mul(ramp2(8.2, 8.1, local.y));
      const fill2 = smoothstep2(float(0), float(0.08), lvl.mul(1.25).sub(local.y.div(BEACON.height)));
      const carve = max(mark, channel).mul(face).mul(part.oneMinus());
      const slot = ramp2(0.54, 0.5, abs(local.x)).mul(smoothstep2(float(8.3), float(8.6), local.y)).mul(smoothstep2(float(0.7), float(0.9), abs(nLocal.x))).mul(part.oneMinus());
      albedo = albedo.mul(carve.mul(0.7).oneMinus());
      const breathe = sin(propTime.mul(1.4).add(iB.z.mul(30))).mul(0.5).add(0.5);
      const beat = heartbeat(iB.z);
      const dormant = float(0.2).add(beat.mul(1.7));
      const live = float(6.5).add(sin(propTime.mul(6).add(local.y.mul(3))).mul(0.8));
      let emissive2 = glow.mul(carve).mul(mix(dormant, live, fill2.mul(lvl)));
      emissive2 = emissive2.add(glow.mul(slot).mul(mix(beat.mul(0.5), breathe.mul(0.8).add(2), lvl)));
      const fres = pow(dot(n, V).max(0).oneMinus(), 2);
      const crystal = glow.mul(mix(dormant.mul(1.5).add(fres.mul(0.4)), float(8), lvl)).add(vec3(1).mul(lvl).mul(fres.oneMinus()).mul(3.5));
      emissive2 = emit(mix(emissive2, crystal, part));
      albedo = mix(albedo, glow.mul(0.2), part);
      return toon({ albedo, n, p, q, V }, { dyn: true, rim: 0.4, shadeTint: vec3(0.82, 0.9, 1.15), emissive: emissive2, spec: { power: 40, strength: 0.08 } });
    }
  });
}
function beamMaterial() {
  const m = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide });
  m.name = "props.beacon.beam";
  const iA = attribute("iA", "vec4"), iB = attribute("iB", "vec4"), iC = attribute("iC", "vec4");
  const t = uv$1().y, side = positionGeometry.x;
  const y0 = float(BEACON.crystalY + 0.6);
  const len2 = float(R).sub(iA.y).sub(y0).mul(mix(float(0.08), float(1), step(1e-3, iC.x)));
  const pivot = iA.xyz, ang = bendAngle(pivot);
  const c = bendPoint(pivot).add(bendTurn(vec3(0, y0.add(t.mul(len2)), 0), ang));
  const dirB = bendTurn(vec3(0, 1, 0), ang);
  const toCam = cameraPosition.sub(c);
  const dist = length(toCam);
  const sideDir = normalize2(cross(dirB, toCam));
  const flare = float(1).add(exp(t.mul(-22)).mul(1.4));
  const width = max(float(1.5).mul(flare), dist.mul(0.02).mul(exp(t.mul(-30)).mul(1.8).add(1)));
  const q = c.add(sideDir.mul(side).mul(width).mul(2));
  m.vertexNode = clip3(q);
  const vQ = varying(q), vT = varying(t), vS = varying(side.mul(2)), vC = varying(iC), vSeason = varying(iB.w), vSeed = varying(iB.z), vK = varying(float(1.5).mul(flare).div(width));
  m.colorNode = Fn(() => {
    const x = abs(vS);
    const lvl = vC.x;
    const near0 = vK.clamp(0, 1);
    const core = exp(x.mul(x).mul(mix(float(-26), float(-90), near0.mul(near0)))).mul(mix(float(0.85), float(1), near0));
    const halo = exp(x.mul(-5.5)).mul(0.16).add(exp(x.mul(x).mul(-6)).mul(0.05)).mul(mix(float(2.2), float(1), near0));
    const up = fract(vT.mul(7).sub(propTime.mul(0.55)).add(vSeed));
    const packets = pow(sin(up.mul(Math.PI)).max(0), 6).mul(0.55).add(0.75);
    const along2 = mix(float(1), float(0.42), smoothstep2(float(0), float(1), vT));
    const front = smoothstep2(float(0), float(0.06), lvl.mul(1.08).sub(vT));
    const glow = seasonColour(vSeason);
    const near = vK.clamp(0, 1);
    const col2 = glow.mul(halo.mul(2.4)).add(mix(glow, vec3(1), mix(float(0.2), float(0.45), near.mul(near))).mul(core.mul(mix(float(5), float(6.5), near))));
    const edge = ramp2(1, 0.82, x).mul(ramp2(1, 0.985, vT));
    const wisp = lvl.oneMinus().mul(heartbeat(vSeed)).mul(exp(vT.mul(-3.4))).mul(step(lvl, 1e-3)).mul(0.5);
    return vec4(emit(col2.mul(packets.mul(along2).mul(front).mul(lvl).add(wisp))).mul(edge).mul(airTransmit(vQ).sqrt()), 1);
  })();
  return m;
}
var SHOCK_R = 64;
function shockMesh(items, ground, stateArr) {
  const seg = 64, rings = 22, pos = [], polar = [], misc = [], idx2 = [];
  items.forEach((it, bi) => {
    const base = pos.length / 3;
    for (let j = 0; j <= rings; j++) for (let k = 0; k <= seg; k++) {
      const a = k / seg * TAU12, r = Math.pow(j / rings, 1.5) * SHOCK_R;
      const x = it.x + Math.cos(a) * r, z = Math.max(-HALF_L + 1, Math.min(HALF_L - 1, it.z + Math.sin(a) * r));
      pos.push(x, ground(wrapX(x), z) + 0.3, z);
      polar.push(a, r, bi);
      misc.push(it.season, hashXZ(it.x, it.z, 9));
    }
    for (let j = 0; j < rings; j++) for (let k = 0; k < seg; k++) {
      const a0 = base + j * (seg + 1) + k, b0 = a0 + 1, c0 = a0 + seg + 1, d0 = c0 + 1;
      idx2.push(a0, c0, b0, b0, c0, d0);
    }
  });
  const g = new BufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.setAttribute("polar", new Float32BufferAttribute(polar, 3));
  g.setAttribute("misc", new Float32BufferAttribute(misc, 2));
  g.setIndex(idx2);
  const m = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide });
  m.name = "props.beacon.shock";
  m.polygonOffset = true;
  m.polygonOffsetFactor = -2;
  m.polygonOffsetUnits = -4;
  const aPolar = attribute("polar", "vec3"), aMisc = attribute("misc", "vec2");
  const dist = length(bendPoint(positionGeometry).sub(cameraPosition));
  const q = bendPoint(positionGeometry.add(vec3(0, dist.mul(14e-4), 0)));
  m.vertexNode = clip3(q);
  const vR = varying(aPolar.y), vA = varying(aPolar.x), vC = varying(stateArr.element(aPolar.z.add(0.5).toInt())), vSeason = varying(aMisc.x), vSeed = varying(aMisc.y), vQ = varying(q);
  m.colorNode = Fn(() => {
    const lvl = vC.x, st = vC.y;
    const glow = seasonColour(vSeason);
    const front = st.mul(34).add(2);
    const d = vR.sub(front);
    const ring = exp(d.mul(d).mul(-0.9)).add(exp(d.min(0).mul(0.22)).mul(ramp2(0.5, -0.5, d)).mul(0.35));
    const life = ramp2(1.9, 0.2, st).mul(ramp2(SHOCK_R, SHOCK_R * 0.6, front));
    const spokes = sin(vA.mul(24)).mul(0.15).add(0.85);
    const pool = exp(vR.mul(-0.1)).mul(0.7).add(exp(vR.mul(-0.035)).mul(0.2)).mul(lvl).mul(sin(propTime.mul(2.2)).mul(0.1).add(0.9));
    const thump = lvl.oneMinus().mul(heartbeat(vSeed)).mul(exp(vR.mul(-0.32))).mul(0.3);
    const col2 = glow.mul(ring.mul(life).mul(spokes).mul(4).add(pool).add(thump));
    return vec4(emit(col2).mul(ramp2(SHOCK_R, SHOCK_R - 6, vR)).mul(airTransmit(vQ)), 1);
  })();
  const mesh = new Mesh(g, m);
  mesh.name = "props.beacons.shock";
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.renderOrder = 18;
  return mesh;
}
function createBeacons(items, group, ground) {
  const n = items.length;
  const A2 = new Float32Array(Math.max(1, n) * 4), B4 = new Float32Array(Math.max(1, n) * 4), C = new Float32Array(Math.max(1, n) * 4);
  const state = items.map((it, i) => {
    const rot = it.rot ?? (hashXZ(it.x, it.z, 5) - 0.5) * 0.7;
    const season = it.season ?? (snowWeight(it.x) > 0.5 ? 1 : 0);
    A2.set([it.x, it.y, it.z, 1], i * 4);
    B4.set([Math.cos(rot), Math.sin(rot), hashXZ(it.x, it.z, 9), season], i * 4);
    C.set([0, 99, 0, 0], i * 4);
    return { lit: false, level: 0, since: 99, season, x: it.x, y: it.y, z: it.z };
  });
  const attrs = () => {
    const a = new InstancedBufferAttribute(A2, 4), b = new InstancedBufferAttribute(B4, 4), c = new InstancedBufferAttribute(C, 4);
    c.setUsage(DynamicDrawUsage);
    return { a, b, c };
  };
  const meshes = [], cAttrs = [];
  const add3 = (geometry, material, order) => {
    const { a, b, c } = attrs();
    geometry.setAttribute("iA", a);
    geometry.setAttribute("iB", b);
    geometry.setAttribute("iC", c);
    geometry.instanceCount = n;
    const mesh = new Mesh(geometry, material);
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = order;
    mesh.visible = n > 0;
    group.add(mesh);
    meshes.push(mesh);
    cAttrs.push(c);
    return mesh;
  };
  const stone = add3(buildBeacon(), stoneMaterial(), 0);
  stone.name = "props.beacons";
  const beamGeo = new InstancedBufferGeometry().copy(new PlaneGeometry(1, 1, 1, 24));
  const beam = add3(beamGeo, beamMaterial(), 20);
  beam.name = "props.beacons.beam";
  const stateVecs = Array.from({ length: Math.max(1, n) }, () => new Vector4(0, 99, 0, 0));
  const shock = shockMesh(items.map((it, i) => ({ x: it.x, z: it.z, season: state[i].season })), ground ?? (() => 0), uniformArray(stateVecs));
  shock.visible = n > 0;
  group.add(shock);
  meshes.push(shock);
  let beams = false;
  const api = {
    meshes,
    state,
    count: n,
    /** Shows or hides every beacon's beam (the ribbon from the crystal to the axis, and the unlit wisp). */
    setBeams(on) {
      beams = !!on;
      beam.visible = beams && n > 0;
    },
    /** Lights (or puts out) beacon i. Lighting plays the fill, the beam's climb and the ground shock. */
    setLit(i, on = true, instant = false) {
      const s = state[i];
      if (!s || s.lit === !!on) return;
      s.lit = !!on;
      if (on) s.since = instant ? 99 : 0;
      if (instant) s.level = on ? 1 : 0;
    },
    isLit: (i) => !!state[i]?.lit,
    litCount: () => state.reduce((k, s) => k + (s.lit ? 1 : 0), 0),
    update(dt) {
      let dirty = false;
      for (let i = 0; i < n; i++) {
        const s = state[i];
        const target = s.lit ? 1 : 0;
        const before = s.level;
        s.level += (target - s.level) * (1 - Math.exp(-dt * (s.lit ? 2.6 : 4)));
        if (Math.abs(target - s.level) < 2e-3) s.level = target;
        if (s.since < 90) s.since += dt;
        if (C[i * 4] !== s.level || C[i * 4 + 1] !== s.since || before !== s.level) dirty = true;
        C[i * 4] = s.level;
        C[i * 4 + 1] = Math.min(s.since, 99);
        C[i * 4 + 2] = target;
        stateVecs[i].set(s.level, Math.min(s.since, 99), target, 0);
      }
      if (dirty) for (const c of cAttrs) c.needsUpdate = true;
      const any2 = state.some((s) => s.level > 1e-3);
      beam.visible = beams && n > 0;
      shock.visible = n > 0;
    }
  };
  api.update(0);
  return api;
}

// src/render/props/rings.js
init_bend();
init_space();
var TAU13 = Math.PI * 2;
var RING = { tube: 0.085, popTime: 0.22, later: 1.25, next: 3.4, pulse: 1, pulseHz: 0.7, flash: 7, minPixels: 17e-4 };
var ICE2 = [0.1, 0.74, 1];
var EMBER2 = [1, 0.42, 0.07];
var GOLD = [1, 0.84, 0.5];
function ringFrame(iA, iB) {
  const N3 = normalize2(iB.xyz);
  const ref = abs(N3.y).greaterThan(0.94).select(vec3(1, 0, 0), vec3(0, 1, 0));
  const U = normalize2(cross(ref, N3));
  const W = cross(N3, U);
  return { N: N3, U, W };
}
function torusMaterial() {
  const m = new MeshBasicNodeMaterial({ fog: false });
  m.name = "props.rings";
  const iA = attribute("iA", "vec4"), iB = attribute("iB", "vec4"), iC = attribute("iC", "vec4"), iD = attribute("iD", "vec4");
  const { N: N3, U, W } = ringFrame(iA, iB);
  const pivot = iA.xyz, ang = bendAngle(pivot), cq = bendPoint(pivot);
  const dist = length(cq.sub(cameraPosition));
  const pop = iC.w;
  const radial = U.mul(positionGeometry.x).add(W.mul(positionGeometry.y));
  const tubeDir = radial.mul(normalGeometry.x).add(N3.mul(normalGeometry.y));
  const tubeR = max(float(RING.tube).mul(iD.x.mul(0.3).add(1)), dist.mul(RING.minPixels)).mul(pop.oneMinus());
  const off = radial.mul(iA.w.mul(pop.mul(0.22).add(1))).add(tubeDir.mul(tubeR));
  const pFlat = pivot.add(off);
  m.positionNode = pFlat;
  const q = cq.add(bendTurn(off, ang));
  m.vertexNode = clip3(q);
  const vP = varying(pFlat), vQ = varying(q), vN = varying(tubeDir), vAng = varying(ang);
  const vLevel = varying(iB.w), vCol = varying(iC.xyz), vD = varying(iD), vA = varying(atan(positionGeometry.y, positionGeometry.x));
  m.colorNode = Fn(() => {
    const V = bendTurn(normalize2(cameraPosition.sub(vQ)), vAng.negate());
    const facing = dot(normalize2(vN), V).abs();
    const beckon = vD.x;
    const run = pow(sin(vA.sub(propTime.mul(2.2)).add(vD.y)).mul(0.5).add(0.5), 3).mul(beckon);
    const core = pow(facing, 3).mul(beckon.mul(0.22).add(0.08)).add(vD.w.mul(0.5)).clamp(0, 0.85);
    const col2 = mix(vCol, vec3(1), core).mul(vLevel.mul(run.mul(0.35).add(1)));
    return hazed(emit(col2), vP, vQ);
  })();
  return m;
}
function marksMaterial() {
  const m = new MeshBasicNodeMaterial({ fog: false, transparent: true, depthWrite: false, blending: AdditiveBlending, side: DoubleSide });
  m.name = "props.rings.marks";
  const iA = attribute("iA", "vec4"), iB = attribute("iB", "vec4"), iC = attribute("iC", "vec4"), iD = attribute("iD", "vec4");
  const { N: N3, U, W } = ringFrame(iA, iB);
  const pivot = iA.xyz, ang = bendAngle(pivot), cq = bendPoint(pivot);
  const dist = length(cq.sub(cameraPosition));
  const flag = positionGeometry.z;
  const isStar = step(1.5, flag).mul(step(flag, 2.5));
  const isHoop = step(3.5, flag);
  const pop = iC.w;
  const phi = fract(propTime.mul(0.5).add(iD.y.mul(0.16)).add(flag.sub(4).mul(0.5)));
  const hoopScale = mix(float(0.86), float(0.5), phi);
  const scale3 = iA.w.mul(mix(pop.mul(0.22).add(1), hoopScale, isHoop));
  const flatOff = U.mul(positionGeometry.x).add(W.mul(positionGeometry.y)).mul(scale3).add(N3.mul(phi.sub(0.18).mul(iA.w).mul(1.5)).mul(isHoop));
  const qFlat = cq.add(bendTurn(flatOff, ang));
  const starSize = max(iA.w.mul(1.4), dist.mul(mix(float(0.016), float(0.042), iD.x)));
  const view = cameraViewMatrix.mul(vec4(mix(qFlat, cq, isStar), 1));
  m.vertexNode = cameraProjectionMatrix.mul(vec4(view.xy.add(positionGeometry.xy.mul(starSize).mul(isStar)), view.z, view.w));
  const vXY = varying(positionGeometry.xy), vFlag = varying(flag), vPhi = varying(phi), vQ = varying(mix(qFlat, cq, isStar)), vDist = varying(dist);
  const vLevel = varying(iB.w), vCol = varying(iC), vD = varying(iD);
  m.colorNode = Fn(() => {
    const r = length(vXY), a = atan(vXY.y, vXY.x), t = propTime;
    const beckon = vD.x, flash = vD.w, pop2 = vCol.w;
    const far = smoothstep2(float(110), float(280), vDist);
    const isStarF = step(1.5, vFlag).mul(step(vFlag, 2.5)), isTick = step(2.5, vFlag).mul(step(vFlag, 3.5)), isHoopF = step(3.5, vFlag);
    const isRim = step(vFlag, 1.5);
    const swirl = vnoise3(vec2(a.mul(2.2).add(t.mul(0.4)).add(vD.y), r.mul(4).sub(t.mul(0.3))));
    const rim = pow(smoothstep2(float(0.8), float(1), r), 3).mul(swirl.mul(0.04).add(0.025)).mul(beckon.mul(0.6).add(0.5));
    const tick = beckon.mul(sin(t.mul(TAU13 * RING.pulseHz).add(vD.y)).mul(0.2).add(0.8)).mul(2);
    const hoop = beckon.mul(pow(sin(vPhi.mul(Math.PI)), 1.5)).mul(1.5);
    const soft = exp(r.mul(r).mul(-7)).mul(0.6).add(exp(r.mul(-9)).mul(0.4));
    const sx = abs(vXY.x), sy = abs(vXY.y);
    const flare = exp(sx.mul(-36)).mul(exp(sy.mul(-3.4))).add(exp(sy.mul(-36)).mul(exp(sx.mul(-3.4)))).mul(beckon);
    const star = soft.mul(far).mul(beckon.mul(0.9).add(0.14)).add(flare.mul(far).mul(0.8)).mul(ramp2(1, 0.8, r));
    const k = rim.mul(isRim).add(tick.mul(isTick)).add(hoop.mul(isHoopF)).add(star.mul(isStarF));
    return vec4(emit(vCol.xyz.mul(k)).mul(vD.z).mul(pop2.oneMinus()).mul(airTransmit(vQ)), 1);
  })();
  return m;
}
function torusGeometry(seg = 56, tube = 6) {
  const pos = [], nrm = [], idx2 = [];
  for (let i = 0; i <= seg; i++) for (let j = 0; j <= tube; j++) {
    const a = i / seg * TAU13, b = j / tube * TAU13;
    pos.push(Math.cos(a), Math.sin(a), 0);
    nrm.push(Math.cos(b), Math.sin(b), 0);
  }
  for (let i = 0; i < seg; i++) for (let j = 0; j < tube; j++) {
    const a = i * (tube + 1) + j, b = a + tube + 1;
    idx2.push(a, b, a + 1, a + 1, b, b + 1);
  }
  const g = new InstancedBufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.setAttribute("normal", new Float32BufferAttribute(nrm, 3));
  g.setIndex(idx2);
  return g;
}
function marksGeometry(seg = 40) {
  const pos = [], idx2 = [];
  const band = (r0, r1, flag) => {
    const base = pos.length / 3;
    for (let k = 0; k < seg; k++) {
      const a = k / seg * TAU13;
      pos.push(Math.cos(a) * r0, Math.sin(a) * r0, flag, Math.cos(a) * r1, Math.sin(a) * r1, flag);
    }
    for (let k = 0; k < seg; k++) {
      const a = base + k * 2, b = base + (k + 1) % seg * 2;
      idx2.push(a, a + 1, b + 1, a, b + 1, b);
    }
  };
  band(0.8, 1, 1);
  {
    const h = pos.length / 3;
    pos.push(-1, -1, 2, 1, -1, 2, 1, 1, 2, -1, 1, 2);
    idx2.push(h, h + 1, h + 2, h, h + 2, h + 3);
  }
  for (let k = 0; k < 4; k++) {
    const a = Math.PI / 4 + k * Math.PI / 2, w = 0.05, h = pos.length / 3;
    pos.push(Math.cos(a - w) * 0.93, Math.sin(a - w) * 0.93, 3, Math.cos(a + w) * 0.93, Math.sin(a + w) * 0.93, 3, Math.cos(a) * 0.76, Math.sin(a) * 0.76, 3);
    idx2.push(h, h + 1, h + 2);
  }
  band(0.965, 1, 4);
  band(0.965, 1, 5);
  const g = new InstancedBufferGeometry();
  g.setAttribute("position", new Float32BufferAttribute(pos, 3));
  g.setIndex(idx2);
  return g;
}
function footingGeometry() {
  const g = new Geo();
  const hex = (y, r, tone, glow) => {
    const row = [];
    for (let k = 0; k < 6; k++) {
      const a = k / 6 * TAU13 + 0.26;
      row.push(g.v(Math.cos(a) * r, y, Math.sin(a) * r, [tone, glow, 0]));
    }
    return row;
  };
  const rows = [hex(-0.6, 0.4, 0.7, 0), hex(0.1, 0.33, 1, 0), hex(0.2, 0.24, 0.85, 0), hex(0.22, 0.2, 1, 1), hex(0.3, 0.17, 1, 1), hex(0.32, 0.12, 0.9, 0)];
  for (let j = 0; j + 1 < rows.length; j++) for (let k = 0; k < 6; k++) {
    const k1 = (k + 1) % 6;
    g.quad(rows[j][k], rows[j][k1], rows[j + 1][k1], rows[j + 1][k]);
  }
  const top = g.v(0, 0.34, 0, [0.9, 0, 0]);
  for (let k = 0; k < 6; k++) g.tri(top, rows[5][(k + 1) % 6], rows[5][k]);
  return g.orient().faceted().build();
}
function footingMaterial() {
  return propMaterial({
    name: "props.rings.footings",
    surface: ({ p, q, n, V, iB, col: col2, local }) => {
      const snow = iB.w;
      const grain2 = vnoise32(local.mul(5).add(iB.z.mul(40)));
      const albedo = mix(vec3(0.26, 0.17, 0.11), vec3(0.13, 0.15, 0.2), snow).mul(grain2.mul(0.4).add(0.8)).mul(col2.x);
      const glow = mix(vec3(...EMBER2), vec3(...ICE2), snow);
      return toon({ albedo: mix(albedo, glow.mul(0.3), col2.y), n, p, q, V }, { dyn: false, rim: 0.3, emissive: emit(glow.mul(smoothstep2(float(0.5), float(0.9), col2.y)).mul(1.1)) });
    }
  });
}
function createRings(chains, ground, snowAt2, group) {
  const list = [];
  chains.forEach((chain, ci) => {
    chain.forEach((raw, ri) => {
      const x = wrapX(raw.x), y = raw.y, z = raw.z, radius = raw.radius ?? raw.r ?? 1.7;
      const prev = chain[Math.max(0, ri - 1)], next = chain[Math.min(chain.length - 1, ri + 1)];
      const k = (R - y) / R;
      let tx = wrapX(next.x - prev.x) * k, ty = next.y - prev.y, tz = next.z - prev.z;
      if (Math.abs(wrapX(next.x - prev.x)) > 200) {
        tx = 0;
        ty = 1;
        tz = 0;
      }
      const tl = Math.hypot(tx, ty, tz) || 1;
      tx /= tl;
      ty /= tl;
      tz /= tl;
      let nx = tx, ny = ty, nz = tz;
      if (typeof raw.heading === "number") {
        let hx = -Math.sin(raw.heading), hz = -Math.cos(raw.heading);
        if (hx * tx + hz * tz < 0) {
          hx = -hx;
          hz = -hz;
        }
        const pitch = Math.max(-0.9, Math.min(0.9, Math.atan2(ty, Math.hypot(tx, tz) || 1e-3)));
        const air = Math.min(1, Math.max(0, (y - ground(x, z) - 5) / 10));
        const gx = hx * Math.cos(pitch), gy = Math.sin(pitch), gz = hz * Math.cos(pitch);
        nx = gx + (tx - gx) * air;
        ny = gy + (ty - gy) * air;
        nz = gz + (tz - gz) * air;
        if (chain.length === 1) {
          nx = hx;
          ny = 0;
          nz = hz;
        }
        if (typeof raw.pitch === "number") {
          const h0x = -Math.sin(raw.heading), h0z = -Math.cos(raw.heading), cp = Math.cos(raw.pitch);
          nx = h0x * cp;
          ny = Math.sin(raw.pitch);
          nz = h0z * cp;
        }
      }
      const nl = Math.hypot(nx, ny, nz) || 1;
      const snow = snowAt2(x, z), axis = Math.min(1, Math.max(0, (y / R - 0.3) / 0.35));
      const a2 = axis * axis * (3 - 2 * axis);
      const colour = [0, 1, 2].map((c) => {
        const base = EMBER2[c] + (ICE2[c] - EMBER2[c]) * snow;
        return base + (GOLD[c] - base) * a2;
      });
      list.push({ chain: ci, index: ri, x, y, z, radius, n: [nx / nl, ny / nl, nz / nl], colour, phase: hashXZ(x, z, 21) * TAU13, collected: false, burst: -1, beckon: 0, next: false, flash: 0, flashAt: -1 });
    });
  });
  const cap = Math.max(1, list.length);
  const byChain = chains.map((_, ci) => list.filter((r) => r.chain === ci));
  const A2 = new Float32Array(cap * 4), B4 = new Float32Array(cap * 4), C = new Float32Array(cap * 4), D = new Float32Array(cap * 4);
  const mk = (arr) => {
    const a = new InstancedBufferAttribute(arr, 4);
    a.setUsage(DynamicDrawUsage);
    return a;
  };
  const geos = [torusGeometry(), marksGeometry()];
  const attrs = [];
  const meshes = geos.map((g, i) => {
    const set = { iA: mk(A2), iB: mk(B4), iC: mk(C), iD: mk(D) };
    for (const k in set) g.setAttribute(k, set[k]);
    attrs.push(set);
    g.instanceCount = 0;
    const mesh = new Mesh(g, i === 0 ? torusMaterial() : marksMaterial());
    mesh.name = i === 0 ? "props.rings" : "props.rings.marks";
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = i === 0 ? 0 : 22;
    group.add(mesh);
    return mesh;
  });
  const feet = [];
  for (const r of list) {
    const [nx, ny, nz] = r.n;
    const ref = Math.abs(ny) > 0.94 ? [1, 0, 0] : [0, 1, 0];
    let ux = ref[1] * nz - ref[2] * ny, uy = ref[2] * nx - ref[0] * nz, uz = ref[0] * ny - ref[1] * nx;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux /= ul;
    uy /= ul;
    uz /= ul;
    const wx = ny * uz - nz * uy, wy = nz * ux - nx * uz, wz = nx * uy - ny * ux;
    const k = Math.max(0.3, (R - r.y) / R);
    const at = (a) => {
      const c = Math.cos(a) * r.radius, s = Math.sin(a) * r.radius;
      const x = r.x + (ux * c + wx * s) / k, y = r.y + uy * c + wy * s, z = r.z + uz * c + wz * s;
      return [x, y, z, y - ground(wrapX(x), z)];
    };
    r.planted = false;
    if (at(-Math.PI / 2)[3] > -0.05) continue;
    for (const side of [-1, 1]) {
      let prev = at(-Math.PI / 2);
      for (let i = 1; i <= 48; i++) {
        const cur = at(-Math.PI / 2 + side * (i / 48) * Math.PI);
        if (cur[3] >= 0) {
          const t = prev[3] / (prev[3] - cur[3]);
          const x = wrapX(prev[0] + (cur[0] - prev[0]) * t), z = prev[2] + (cur[2] - prev[2]) * t;
          feet.push({ x, y: ground(x, z), z, scale: r.radius / 3.2, yaw: Math.atan2(nx, nz), snow: snowAt2(x, z), seed: hashXZ(x, z, 33) });
          r.planted = true;
          break;
        }
        prev = cur;
      }
    }
  }
  let footMesh = null;
  if (feet.length) {
    const g = footingGeometry();
    const fa = new Float32Array(feet.length * 4), fb = new Float32Array(feet.length * 4);
    feet.forEach((f, i) => {
      fa.set([f.x, f.y, f.z, f.scale], i * 4);
      fb.set([Math.cos(f.yaw), Math.sin(f.yaw), f.seed, f.snow], i * 4);
    });
    g.setAttribute("iA", new InstancedBufferAttribute(fa, 4));
    g.setAttribute("iB", new InstancedBufferAttribute(fb, 4));
    g.instanceCount = feet.length;
    footMesh = new Mesh(g, footingMaterial());
    footMesh.name = "props.rings.footings";
    footMesh.frustumCulled = false;
    footMesh.matrixAutoUpdate = false;
    group.add(footMesh);
  }
  let clock = 0;
  const get = (c, i) => byChain[c]?.[i];
  const api = {
    meshes,
    list,
    chains: byChain,
    feet,
    footMesh,
    count: list.length,
    /** Ring collected: it pops (swells and thins away in under a quarter of a second). Pass false to bring it back. */
    setCollected(chain, index, on = true) {
      const r = get(chain, index);
      if (!r || r.collected === !!on) return;
      r.collected = !!on;
      r.burst = on ? 0 : -1;
      if (on) {
        r.next = false;
        if (byChain[chain].every((o) => o.collected)) api.flashChain(chain, 0.35);
      }
    },
    /** Marks one ring of a chain as the next to ride or fly through (index -1 or null: none). */
    setNext(chain, index) {
      const c = byChain[chain];
      if (!c) return;
      c.forEach((r, i) => {
        r.next = i === index && !r.collected;
      });
    },
    /** One flash on a ring (for a near miss, a hint, a HUD ping). */
    pulse(chain, index, strength = 1) {
      const r = get(chain, index);
      if (r) r.flash = Math.max(r.flash, strength);
    },
    /** Chain complete: a wave of flashes runs down every ring of the chain, collected ones included. */
    flashChain(chain, delay = 0) {
      const c = byChain[chain];
      if (c) c.forEach((r, i) => {
        r.flashAt = clock + delay + i * 0.05;
      });
    },
    /** Puts a chain (or every chain) back to untouched. */
    reset(chain = null) {
      for (const r of list) if (chain == null || r.chain === chain) {
        r.collected = false;
        r.burst = -1;
        r.next = false;
        r.flash = 0;
        r.flashAt = -1;
      }
    },
    update(dt, time2) {
      clock = time2;
      let n = 0;
      for (const r of list) {
        if (r.flashAt >= 0 && time2 >= r.flashAt) {
          r.flash = 1.3;
          r.flashAt = -1;
        }
        r.beckon += ((r.next ? 1 : 0) - r.beckon) * (1 - Math.exp(-dt * 7));
        r.flash *= Math.exp(-dt * 3.2);
        if (r.flash < 4e-3) r.flash = 0;
        let alpha = 1, pop = 0;
        if (r.burst >= 0) {
          r.burst += dt / RING.popTime;
          if (r.burst >= 1) r.burst = -1;
        }
        if (r.collected) {
          if (r.burst >= 0) {
            pop = 1 - Math.pow(1 - r.burst, 2);
            alpha = 1 - r.burst;
          } else if (r.flash > 0.02) {
            alpha = Math.min(1, r.flash);
            pop = 0.35;
          } else continue;
        }
        const slow = 0.5 + 0.5 * Math.sin(time2 * TAU13 * RING.pulseHz + r.phase * 0);
        const level = RING.later + r.beckon * (RING.next - RING.later + RING.pulse * slow) + r.flash * RING.flash + (r.burst >= 0 ? 3 * (1 - r.burst) : 0);
        const o = n * 4;
        A2[o] = r.x;
        A2[o + 1] = r.y;
        A2[o + 2] = r.z;
        A2[o + 3] = r.radius;
        B4[o] = r.n[0];
        B4[o + 1] = r.n[1];
        B4[o + 2] = r.n[2];
        B4[o + 3] = level * alpha;
        C[o] = r.colour[0];
        C[o + 1] = r.colour[1];
        C[o + 2] = r.colour[2];
        C[o + 3] = pop;
        D[o] = r.beckon;
        D[o + 1] = r.phase;
        D[o + 2] = alpha;
        D[o + 3] = Math.min(1, r.flash);
        n++;
      }
      for (let i = 0; i < meshes.length; i++) {
        geos[i].instanceCount = n;
        meshes[i].visible = n > 0;
        if (n) for (const k in attrs[i]) {
          const a = attrs[i][k];
          a.clearUpdateRanges();
          a.addUpdateRange(0, n * 4);
          a.needsUpdate = true;
        }
      }
      api.visible = n;
    }
  };
  api.update(0, 0);
  return api;
}

// src/render/props/index.js
var TAU14 = Math.PI * 2;
var num = (v, d) => typeof v === "number" && Number.isFinite(v) ? v : d;
function listOf(features, ...names) {
  for (const n of names) {
    const v = features[n];
    if (Array.isArray(v)) return v;
    if (v && Array.isArray(v.items)) return v.items;
    if (v && Array.isArray(v.list)) return v.list;
    if (v && typeof v === "object" && typeof v.x === "number") return [v];
  }
  return [];
}
function chainsOf(features) {
  const v = features.rings ?? features.ringChains ?? [];
  const src = Array.isArray(v) ? v : Array.isArray(v.chains) ? v.chains : [];
  if (!src.length) return [];
  if (Array.isArray(src[0])) return src;
  if (Array.isArray(src[0].rings)) return src.map((c) => c.rings);
  if (Array.isArray(src[0].items)) return src.map((c) => c.items);
  const by = /* @__PURE__ */ new Map();
  for (const r of src) {
    const k = r.chain ?? 0;
    if (!by.has(k)) by.set(k, []);
    by.get(k).push(r);
  }
  return [...by.keys()].sort((a, b) => a - b).map((k) => by.get(k));
}
function initProps(stage, world, opts = {}) {
  const { scene } = stage;
  const features = world.features ?? {};
  const group = new Group();
  group.name = "props";
  scene.add(group);
  const ground = groundSampler(world);
  const snowAt2 = (x, z) => world.snow ? world.snow(x, z) : snowWeight(x);
  const place = (it) => ({ x: wrapX(it.x), z: it.z, y: num(it.y, ground(it.x, it.z)), scale: num(it.scale, num(it.s, 1)), rot: num(it.rot, num(it.heading, hashXZ(it.x, it.z, 3) * TAU14)) });
  const decals = new Decals(ground);
  const colliders = [];
  const sets = [];
  const parts = {};
  {
    const items = listOf(features, "pines", "trees").map((raw) => {
      const it = place(raw);
      it.variant = num(raw.variant, Math.floor(hashXZ(it.x, it.z, 1) * 9.99) % 5 === 4 ? 2 : Math.floor(hashXZ(it.x, it.z, 2) * 2));
      it.y = ground(it.x, it.z);
      it.snow = num(raw.snow, snowAt2(it.x, it.z));
      return it;
    });
    parts.pines = createPines(items, group, opts.scans);
    sets.push(parts.pines);
    for (const it of items) {
      const h = PINE_H * it.scale;
      decals.cast((t) => pineProfile(it.variant, t) * it.scale, { x: it.x, y: it.y, z: it.z, height: h, strength: 0.63 });
      decals.blob(it.x, it.z, 1.5 * it.scale + 0.4, 0.42);
      colliders.push({ x: it.x, z: it.z, radius: 0.3 * it.scale, height: h, kind: "pine" });
    }
  }
  {
    const trees = listOf(features, "meadowTrees").map(raw => ({ ...place(raw), variant: raw.variant === 1 ? 1 : 0 }));
    const scrub = listOf(features, "palms").map(raw => ({ ...place(raw), variant: 2 }));
    const items = [...trees, ...scrub];
    for (const it of items) it.y = ground(it.x, it.z);
    parts.broadleaves = createBroadleaves(items, group, opts.scans);
    sets.push(parts.broadleaves);
    for (const it of items) {
      const d = broadleaves[it.variant], height = d.height * it.scale;
      decals.cast(t => (t < 0.27 ? d.trunk : d.reach * Math.sqrt(Math.max(0, 1 - ((t - 0.68) / 0.4) ** 2))) * it.scale,
        { x: it.x, y: it.y, z: it.z, height, strength: 0.47, maxLen: 34 });
      decals.blob(it.x, it.z, d.reach * 0.62 * it.scale, 0.26);
      colliders.push({ x: it.x, z: it.z, radius: d.trunk * it.scale, height, kind: "tree" });
    }
  }
  {
    const basalt = [], sand = [];
    for (const raw of listOf(features, "rocks", "boulders")) {
      const it = place(raw);
      it.y = ground(it.x, it.z);
      const s = snowAt2(it.x, it.z), kind = raw.kind;
      const isSnow = kind === "sandstone" || kind === "sand" || kind === "desert" ? false : kind === "basalt" || kind === "snow" ? true : s > 0.5;
      const hv = hashXZ(it.x, it.z, 6);
      const form = isSnow ? Math.floor(hv * 4) : kind === "outcrop" ? [0, 2, 3, 0, 2][Math.floor(hv * 5)] : kind === "scree" ? hv < 0.65 ? 4 : 3 : kind === "talus" ? [3, 4, 1, 4][Math.floor(hv * 4)] : kind === "erratic" ? [1, 0, 2][Math.floor(hv * 3)] : Math.floor(hv * 4);
      const dims = isSnow ? BASALT_DIM : SAND_DIM, list = isSnow ? basalt : sand;
      const main = { ...it, variant: num(raw.variant, form), scale: it.scale * (isSnow ? 1.45 : 1), snow: Math.min(1, s * 1.15) };
      if (!isSnow) main.meadow = world.material(it.x, it.z).grass ?? 0;
      list.push(main);
      const [rad, hgt] = dims[main.variant];
      colliders.push({ x: main.x, z: main.z, radius: rad * main.scale * 0.85, height: hgt * main.scale, kind: isSnow ? "basalt" : "sandstone" });
      const litter = 2 + Math.floor(hashXZ(it.x, it.z, 8) * 3);
      for (let k = 0; k < litter; k++) {
        const a = hashXZ(it.x, it.z, 10 + k) * TAU14, d = rad * main.scale * (1.15 + hashXZ(it.x, it.z, 20 + k) * 1.5);
        const x = wrapX(it.x + Math.cos(a) * d), z = it.z + Math.sin(a) * d;
        list.push({ x, z, y: ground(x, z), rot: a * 3.1, scale: main.scale * (0.22 + hashXZ(x, z, 30) * 0.3), variant: isSnow ? k % 4 : k % 2 ? 4 : 3, snow: main.snow, meadow: main.meadow });
      }
    }
    const shoreRand = rng(93184);
    for (let z = riverLimits.south + 10; z < riverLimits.north - 12; z += 3.9 + shoreRand() * 2.8) {
      const { x, width } = riverAt(z, {});
      const side = shoreRand() < 0.5 ? -1 : 1;
      for (let j = 0, n = shoreRand() < 0.56 ? 2 : 3; j < n; j++) {
        const zz = z + (shoreRand() - 0.5) * 2.9;
        const xx = x + side * (width + 1.45 + shoreRand() * 4.1);
        const size = 0.14 + shoreRand() ** 2 * (z > falls.foot - 8 && z < falls.lip + 4 ? 1.27 : 0.71);
        sand.push({ x: xx, z: zz, y: ground(xx, zz) - size * 0.11, rot: shoreRand() * TAU14,
          scale: size, variant: 4, meadow: 0.64 + shoreRand() * 0.36 });
      }
    }
    const shade = (list, dims) => {
      for (const it of list) {
        const [rad, hgt] = dims[it.variant], r = rad * it.scale, h = hgt * it.scale;
        decals.blob(it.x, it.z, r * 1.45 + 0.15, 0.5);
        if (h > 0.5) decals.cast((t) => r * Math.sqrt(Math.max(0, 1 - t * t)) * (dims === SAND_DIM && it.variant === 0 ? 0.55 + 0.6 * (t > 0.7 ? 1 : 0) : 1), { x: it.x, y: it.y, z: it.z, height: h, strength: 0.9 });
      }
    };
    shade(basalt, BASALT_DIM);
    shade(sand, SAND_DIM);
    const arches = listOf(features, "arches", "arch").map((raw, i) => {
      const it = place(raw);
      it.variant = num(raw.variant, i % 2);
      const span = num(raw.span, num(raw.arch && raw.arch.span, 0));
      if (span > 0 && raw.scale == null) it.scale = Math.min(1.6, Math.max(0.7, span / (ARCH.span * 2)));
      for (const b of listOf(features, "beacons")) {
        if (Math.hypot(wrapX(b.x - it.x), b.z - it.z) < ARCH.span * it.scale * 0.6) it.scale = Math.max(it.scale, (BEACON.height + 2.2) / (ARCH.rise - ARCH.tube));
      }
      const c = Math.cos(it.rot), s = Math.sin(it.rot), sp = ARCH.span * it.scale;
      const f0 = [it.x - c * sp, it.z + s * sp], f1 = [it.x + c * sp, it.z - s * sp];
      it.y = Math.min(ground(f0[0], f0[1]), ground(f1[0], f1[1]), num(raw.y, 1e9)) - 0.2;
      const ends2 = archPath(it.variant, 30), legR = (ends2[1][3] + ends2[ends2.length - 2][3]) * 0.5 * it.scale * 0.9;
      colliders.push({ x: wrapX(f0[0]), z: f0[1], radius: legR, height: 9 * it.scale, kind: "arch", leg: 0 }, { x: wrapX(f1[0]), z: f1[1], radius: legR, height: 9 * it.scale, kind: "arch", leg: 1 });
      it.clear = 2 * ARCH.span * it.scale - 2 * legR;
      const pts = [];
      for (const [lx, ly, lz, lr] of archPath(it.variant, 30)) {
        const wx = it.x + (lx * c + lz * s) * it.scale, wz = it.z + (lz * c - lx * s) * it.scale, wy = it.y + Math.max(0, ly) * it.scale;
        const zl = decals.land(wx, wy, wz, 140);
        if (zl == null) continue;
        const far = zl - wz;
        pts.push({ x: wx, z: zl, w: lr * it.scale * 0.95, a: 0.88 * Math.max(0.35, 1 - far / 160), soft: 0.4 + far * 0.035 });
      }
      if (pts.length > 2) decals.path(pts);
      decals.blob(f0[0], f0[1], 5.2 * it.scale, 0.45);
      decals.blob(f1[0], f1[1], 5.2 * it.scale, 0.45);
      return it;
    });
    parts.rocks = createRocks(basalt, sand, arches, group, opts.scans);
    sets.push(parts.rocks.basalt, parts.rocks.sandstone);
    if (parts.rocks.arches) sets.push(parts.rocks.arches);
    parts.arches = arches;
  }
  {
    const items = listOf(features, "shards", "ice", "crystals").map((raw) => {
      const it = place(raw);
      it.variant = num(raw.variant, Math.floor(hashXZ(it.x, it.z, 12) * 4));
      it.y -= 0.15;
      return it;
    });
    parts.shards = createShards(items, group);
    sets.push(parts.shards);
    for (const it of items) {
      const h = SHARD_H * it.scale * [1, 1.25, 0.72, 0.9][it.variant];
      decals.cast((t) => (1.25 * Math.pow(1 - t, 0.8) + 0.12) * it.scale * (it.variant === 1 ? 0.6 : 1), { x: it.x, y: it.y, z: it.z, height: h, strength: 0.6 });
      decals.blob(it.x, it.z, 1.9 * it.scale, 0.3);
      colliders.push({ x: it.x, z: it.z, radius: 0.75 * it.scale, height: h, kind: "shard" });
    }
  }
  {
    const raw = [...listOf(features, "oases", "oasis"), ...listOf(features, "melt", "meltwater", "pools", "ponds")];
    const pools2 = raw.map((o) => resolvePool(o, ground, snowAt2));
    parts.water = pools2.length ? createWater(pools2, ground) : null;
    if (parts.water) group.add(parts.water.mesh);
  }
  {
    const items = listOf(features, "beacons").map((raw) => {
      const it = place(raw);
      it.y -= 0.1;
      it.rot = num(raw.rot, num(raw.heading, (hashXZ(it.x, it.z, 5) - 0.5) * 0.7));
      it.season = raw.season === "snow" || raw.season === 1 ? 1 : raw.season === "desert" || raw.season === "sand" || raw.season === 0 ? 0 : snowAt2(it.x, it.z) > 0.5 ? 1 : 0;
      return it;
    });
    parts.beacons = createBeacons(items, group, ground);
    for (const it of items) {
      decals.cast((t) => t < 0.08 ? 3.2 : t < 0.6 ? 1.2 : 1.05, { x: it.x, y: it.y, z: it.z, height: BEACON.height, strength: 0.92 });
      decals.blob(it.x, it.z, BEACON.footprint + 1.6, 0.42);
      colliders.push({ x: it.x, z: it.z, radius: 2.4, height: BEACON.height, kind: "beacon" });
    }
  }
  const riderWake = uniform(new Vector4());
  const channel = {};
  parts.valley = [createValleyRiver(ground, opts.scans, riderWake), createValleyTrestle(ground, decals, opts.scans), createValleySpray()];
  group.add(...parts.valley);
  parts.rings = createRings(chainsOf(features), ground, snowAt2, group);
  const shadowMap = decals.rasterize();
  const cam = [0, 0, 0];
  const frustum = { matrix: null, x: 0, y: 0, sx: 0, sy: 0 };
  let lastTime = null;
  const props = {
    group,
    parts,
    sets,
    shadowMap,
    colliders,
    rings: parts.rings,
    beacons: parts.beacons,
    water: parts.water,
    wind: propWind,
    stats: { ms: 0 },
    /** Once per frame, before stage.render. Uses frame.time (or frame.dt) and frame.view. */
    update(frame2) {
      const t0 = performance.now();
      const time2 = frame2.time ?? propTime.value + (frame2.dt ?? 1 / 60);
      const dt = Math.min(0.1, Math.max(0, frame2.dt ?? (lastTime == null ? 0 : time2 - lastTime)));
      lastTime = time2;
      propTime.value = time2;
      const rider = frame2.rider;
      let wakeActive = false;
      if (rider?.present && rider.speed > 1.25) {
        const [x, y, z] = rider.position;
        const at = riverAt(z, channel);
        const xx = wrapX(x);
        if (at && Math.abs(xx - at.x) < at.width + 2.5 && Math.abs(y - at.y) < 1.25) {
          riderWake.value.set(xx, z, rider.velocity[0], rider.velocity[2]);
          wakeActive = true;
        }
      }
      if (!wakeActive) riderWake.value.set(0, 0, 0, 0);
      const m = frame2.view.matrixWorld;
      const originX = frame2.view.originX ?? m[12];
      originCS.value.set(Math.cos(originX / R), Math.sin(originX / R));
      cam[0] = m[12];
      cam[1] = m[13];
      cam[2] = m[14];
      frustum.matrix = m;
      const canvas = stage.renderer.domElement;
      // The margin also covers the orientation threshold in LodSet.update.
      frustum.y = Math.tan((frame2.view.fov ?? stage.camera.fov) * Math.PI / 360 + 0.04);
      frustum.x = frustum.y * (canvas.width / Math.max(1, canvas.height)) + 0.035;
      frustum.sx = Math.hypot(1, frustum.x);
      frustum.sy = Math.hypot(1, frustum.y);
      for (const s of sets) s.update(cam, originX, false, frustum);
      parts.rings.update(dt, time2);
      parts.beacons.update(dt);
      props.stats.ms = performance.now() - t0;
    },
    disposeValley() {
      shadowMap.dispose();
      for (const mesh of parts.valley) {
        group.remove(mesh);
        mesh.geometry.dispose();
        mesh.material.dispose();
      }
    },
    /** Triangles and instances per LOD currently drawn. */
    report() {
      const out = { tris: parts.water ? parts.water.tris : 0, decals: 0, water: parts.water ? parts.water.tris : 0 };
      for (const s of sets) {
        out[s.name] = { counts: s.stats.counts.slice(), tris: s.stats.tris };
        out.tris += s.stats.tris;
      }
      out.valley = parts.valley.reduce((sum, mesh) => sum + mesh.geometry.index.count / 3, 0);
      out.tris += out.valley;
      out.rings = parts.rings.visible;
      out.beacons = parts.beacons.count;
      return out;
    }
  };
  return props;
}

// src/render/grass/index.js
init_space();
init_bend();
init_light();
init_worldmaps();
var TAU15 = Math.PI * 2;
var CLUMP = 0.8;
var CULL_REACH = 2.5;
var GRASS_QUALITY = [
  { cell: 0.25, per: 2, reach: 5, rings: 3, rows: [[0, 0.45, 0.78], [0, 0.6], [0]], track: 1, dyn: 1, exact: 1, width: 0.034, flowers: 1, handover: [1.5, 8] },
  { cell: 0.25, per: 3, reach: 6, rings: 3, rows: [[0, 0.36, 0.64, 0.85], [0, 0.5, 0.8], [0, 0.6]], track: 1, dyn: 3, exact: 1, width: 0.026, flowers: 2, handover: [2, 10] },
  { cell: 0.125, per: 2, reach: 6, rings: 4, rows: [[0, 0.33, 0.6, 0.83], [0, 0.45, 0.78], [0, 0.6], [0]], track: 2, dyn: 4, exact: 2, width: 0.017, flowers: 3, handover: [2.5, 12] },
  { cell: 0.125, per: 2, reach: 6, rings: 4, rows: [[0, 0.28, 0.5, 0.68, 0.84], [0, 0.36, 0.64, 0.85], [0, 0.5, 0.8], [0]], track: 2, dyn: 4, exact: 2, width: 0.015, flowers: 3, handover: [2.5, 12] }
];
var GRASS_TUNE = {
  windLean: 0.62,
  // radians a full gust lays a blade over
  droop: 0.5,
  // a blade's own lean, radians at most
  flutter: 0.15,
  pushRadius: 1.3,
  push: 1.25,
  // the rider parts the grass: metres, radians
  jetRadius: 4.5,
  jetLean: 1.5,
  trackTap: 0.4,
  // metres either side the pressed track is widened by
  sink: 0.02,
  // metres the root is buried
  minPixels: 0.88
  // a blade is never drawn narrower than this many pixels
};
var FLOWER = { cell: 0.5, reach: 9 };
function bladeGeometry(rows, count) {
  const pos = [], idx2 = [];
  for (const t of rows) pos.push(-1, t, 1, 1, t, 1);
  pos.push(0, 1, 0);
  for (let r = 0; r < rows.length - 1; r++) {
    const a2 = r * 2;
    idx2.push(a2, a2 + 1, a2 + 2, a2 + 2, a2 + 1, a2 + 3);
  }
  const a = (rows.length - 1) * 2;
  idx2.push(a, a + 1, a + 2);
  const g = new InstancedBufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(idx2);
  g.instanceCount = count;
  g.boundingSphere = new Sphere(new Vector3(), 1e6);
  g.userData = { vertices: pos.length / 3, triangles: idx2.length / 3 };
  return g;
}
function flowerGeometry(near, count) {
  const pos = [], idx2 = [];
  if (near) {
    pos.push(0, 0, 0, -1, 0.55, 0, 1, 0.55, 0, 0, 1, 0);
    idx2.push(0, 1, 2, 1, 2, 3);
  }
  const c = pos.length / 3;
  pos.push(0, 0, 1);
  const rim = [];
  const petals = 5, step2 = TAU15 / petals;
  if (near) for (let p = 0; p < petals; p++) {
    const a = p * step2;
    rim.push([a - step2 / 2, 0.32], [a - step2 * 0.26, 0.9], [a + step2 * 0.26, 0.9]);
  }
  else for (let p = 0; p < 6; p++) rim.push([p * TAU15 / 6, 1]);
  for (const [a, r] of rim) pos.push(Math.cos(a) * r, Math.sin(a) * r, 1);
  for (let i = 0; i < rim.length; i++) idx2.push(c, c + 1 + i, c + 1 + (i + 1) % rim.length);
  const g = new InstancedBufferGeometry();
  g.setAttribute("position", new BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(idx2);
  g.instanceCount = count;
  g.boundingSphere = new Sphere(new Vector3(), 1e6);
  g.userData = { vertices: pos.length / 3, triangles: idx2.length / 3 };
  return g;
}
function initGrass(stage, world, opts = {}) {
  const maps = opts.maps ?? getWorldMaps(world);
  const deform = opts.deform ?? null;
  const dn = deform?.nodes ?? null;
  const detail = alpineDetail;
  const staticShade = texture(opts.propShadowMap);
  const tune = { ...GRASS_TUNE, ...opts.tune || {} };
  const group = new Group();
  group.name = "frostburn.grass";
  stage.scene.add(group);
  const uRider = uniform(new Vector4(0, 0, 0, 0));
  const uJet = uniform(new Vector4(0, 0, 0, 1));
  const uHeading = uniform(new Vector2(0, 1));
  const uPix = uniform(1e-3);
  const uCull = uniform(new Vector3(1, 1, 1)).onRenderUpdate(({ camera }, self2) => {
    const e = camera.projectionMatrix.elements, k = grass.cullSlack;
    self2.value.set(Math.hypot(e[0], 1) * k, Math.hypot(e[5], 1) * k, k);
  });
  const view = uniform(stage.camera.matrixWorldInverse);
  const projection = uniform(stage.camera.projectionMatrix);
  const eye = uniform(new Vector3());
  const computeCull = uniform(new Vector3());
  const inView = (p, viewMatrix = cameraViewMatrix, projMatrix = cameraProjectionMatrix, margin = uCull) => {
    const c = projMatrix.mul(viewMatrix.mul(vec4(bendPoint(p), 1))).toVar();
    return abs(c.x).lessThanEqual(c.w.add(margin.x.mul(CULL_REACH))).and(abs(c.y).lessThanEqual(c.w.add(margin.y.mul(CULL_REACH)))).and(c.w.greaterThan(margin.z.mul(-CULL_REACH))).select(float(1), float(0));
  };
  const compactBlades = stage.renderer.backend.isWebGPUBackend === true;
  const stats = { quality: -1, rings: 0, blades: 0, vertices: 0, triangles: 0, drawn: 0, cpuMs: 0, visible: false };
  let rings = [];
  function buildRing(q, index) {
    const last = index === q.rings - 1;
    // Outer blades use a wider grid and one triangle, so more range costs
    // fewer instances. The terrain material fills the space between them.
    const cell = q.cell * 2 ** index * (last ? 2 : 1);
    const per = q.per;
    const dOut = q.reach * 2 ** (index + 1) * (last ? 1.55 : 1);
    const dIn = index ? q.reach * 2 ** index : 0;
    const half = Math.ceil(0.75 * dOut / cell / 2) * 2 * cell, n = Math.round(2 * half / cell);
    const NXC = P / cell, NCL = P / CLUMP;
    const uCentre = uniform(new Vector2(0, 0));
    const uShow = uniform(new Vector2(1, 1));
    const geo = bladeGeometry(last ? [0] : q.rows[index], n * n * per);
    const wide = index < q.track, dyn = index < q.dyn, exact = index < q.exact;
    const vBase = varyingProperty("vec3", "gBase"), vSun = varyingProperty("vec3", "gSun"), vP = varyingProperty("vec3", "gP"), vRib = varyingProperty("vec2", "gRib");
    const mat = new MeshBasicNodeMaterial({ fog: false });
    mat.name = `frostburn.grass.${index}`;
    mat.side = DoubleSide;
    const bladeAt = (ii, camPosition, testView, minGrowth, onLive) => {
      const cellI = ii.div(int(per)), sub3 = float(ii.sub(cellI.mul(int(per))));
      const rowI = cellI.div(int(n)), gi = float(cellI.sub(rowI.mul(int(n)))), gj = float(rowI);
      const cc = floor(uCentre.div(cell));
      const wi = gi.add(floor(cc.x.sub(gi).div(n).add(0.5)).mul(n)), wj = gj.add(floor(cc.y.sub(gj).div(n).add(0.5)).mul(n));
      const seed = vec2(wi.sub(floor(wi.div(NXC)).mul(NXC)), wj).add(vec2(sub3.mul(17.31).add(index * 101.7), sub3.mul(5.77).add(index * 47.3))).toVar();
      const rA = hash222(seed).toVar(), rB = hash222(seed.add(vec2(31.7, 11.3))).toVar(), rC = hash222(seed.add(vec2(7.9, 71.1))).toVar();
      const root0 = vec2(wi, wj).add(rA).mul(cell).toVar();
      const cId = floor(root0.div(CLUMP));
      const cSeed = vec2(cId.x.sub(floor(cId.x.div(NCL)).mul(NCL)), cId.y).add(vec2(3.3, 9.1));
      const cA = hash222(cSeed).toVar();
      const root = (cell < 0.4 ? mix(root0, cId.add(cA.mul(0.5).add(0.25)).mul(CLUMP), rC.x.mul(0.42)) : root0).toVar();
      const hs = maps.heightSample(root, float(0)).toVar();
      const surf = vec3(hs.x.add(hs.y), hs.z, hs.w).toVar();
      const slope = surf.yz;
      const toCam0 = camPosition.sub(vec3(root.x, surf.x, root.y)), d = length(toCam0).toVar();
      const edgeOut = float(dOut).mul(last ? rB.x.mul(0.42).add(0.58) : rB.x.mul(0.2).add(0.8));
      const sOut = smoothstep2(edgeOut.mul(last ? 0.72 : 0.87), edgeOut, d).oneMinus();
      let sIn = float(1);
      if (index > 0) {
        const edgeIn = float(dIn).mul(rB.x.mul(0.2).add(0.8)).mul(uShow.x).max(1e-3);
        sIn = smoothstep2(edgeIn.mul(0.92), edgeIn, d);
      }
      const keep = clamp2(float(dOut * 0.5).div(d.max(0.01)).pow(2), 0, 1);
      const sThin = smoothstep2(rB.y.mul(0.9), rB.y.mul(0.9).add(0.1), keep);
      const e = abs(root.sub(uCentre)).div(half), sEdge = smoothstep2(0.86, 1, max(e.x, e.y)).oneMinus();
      const sTop = index > 1 ? smoothstep2(0.60, 0.91, toCam0.y.div(d.max(0.01))).oneMinus() : float(1);
      const sShow = smoothstep2(rC.x.mul(0.8), rC.x.mul(0.8).add(0.2), uShow.y);
      const fade = sOut.mul(sIn).mul(sThin).mul(sEdge).mul(sTop).mul(sShow).toVar();

      const seen = float(0).toVar();
      If(fade.greaterThan(minGrowth), () => {
        seen.assign(testView(vec3(root.x, surf.x, root.y)));
      });
      If(seen.greaterThan(0.5), () => {
        const mA = maps.matASample(root, float(0)).toVar(), mB = maps.matBSample(root, float(0)).toVar();
        const ns = turfSamples(detail, root, index < 2 ? 0 : 1);
        const nz = { big: ns.big, mid: ns.mid.toVar(), dry: ns.dry, tuft: ns.tuft.toVar() };
        const grassM = mB.w, snowB = mA.x;
        const alive = turfCover({ grassM, snowB, n: nz }).mul(smoothstep2(0.75, 1.1, length(slope)).oneMinus()).mul(smoothstep2(0.3, 0.6, mA.y).oneMinus()).mul(smoothstep2(0.4, 0.55, mA.z).oneMinus()).mul(smoothstep2(0.35, 0.55, mB.x).oneMinus());
        const sCover = smoothstep2(rC.y.mul(0.7), rC.y.mul(0.7).add(0.3), alive);
        const grow = sCover.mul(fade).toVar();
        If(grow.greaterThan(minGrowth), () => onLive({ rA, rB, rC, cA, root, surf, slope, d, mA, mB, nz, grassM, snowB, grow }));
      });
    };
    let compact = null, bladeIds = null;
    if (compactBlades) {
      const capacity = geo.instanceCount;
      const ids = new StorageBufferAttribute(capacity, 1, Uint32Array);
      const args = new IndirectStorageBufferAttribute(new Uint32Array([geo.index.count, 0, 0, 0, 0]), 1);
      const indices = storage(ids, "uint", capacity);
      const drawArgs = storage(args, "uint", 5).toAtomic();
      bladeIds = storage(ids, "uint", capacity).toReadOnly();
      geo.setIndirect(args);
      // Let the geometry own both buffers so changing quality releases them.
      geo.setAttribute("bladeIndices", ids);
      geo.setAttribute("bladeDraw", args);
      const reset = Fn(() => {
        atomicStore(drawArgs.element(1), uint(0));
      })().compute(1, [1]);
      const filter = Fn(() => {
        // The render stage still applies the exact cutoff. Accept an extra margin here.
        bladeAt(int(instanceIndex), eye, (p) => inView(p, view, projection, computeCull), 3e-3, () => {
          const i = atomicAdd(drawArgs.element(1), uint(1)).toVar();
          indices.element(i).assign(instanceIndex);
        });
      })().compute(capacity);
      compact = [reset, filter];
    }
    mat.vertexNode = Fn(() => {
      const side = positionGeometry.x, t = positionGeometry.y;
      const ii = bladeIds ? int(bladeIds.element(instanceIndex)) : int(instanceIndex);
      const clipPos = vec4(0, 0, 2, 1).toVar();
      vBase.assign(vec3(0));
      vSun.assign(vec3(0));
      vP.assign(vec3(0));
      vRib.assign(vec2(0, 1));
      bladeAt(ii, cameraPosition, inView, 4e-3, ({ rA, rB, rC, cA, root, surf, slope, d, mA, mB, nz, grassM, snowB, grow }) => {
        if (exact) surf.assign(maps.surface(root, float(0.05)));
        const gWide = maps.matBSample(root, float(3)).w;
        const soft = maps.softness(mA, mB);
        const offset = float(0).toVar(), track = float(0).toVar(), tGrad = vec2(0).toVar();
        if (dn) {
          offset.assign(soft.mul(dn.SURF));
          If(dn.occupied(root, (wide ? tune.trackTap : 0) + dn.TEXEL), () => {
            const w = dn.weight(root).toVar();
            const s0 = dn.raw(root).mul(w).toVar();
            offset.assign(soft.mul(dn.SURF).mul(dn.pressOf(s0, dn.cutK(mA)).oneMinus()).add(s0.y.mul(soft)));
            track.assign(max(s0.x, s0.z));
            if (wide) {
              const o = tune.trackTap, tap = (dx, dz) => {
                const s = dn.raw(root.add(vec2(dx, dz)));
                return max(s.x, s.z).mul(w);
              };
              const x1 = tap(o, 0).toVar(), x0 = tap(-o, 0).toVar(), z1 = tap(0, o).toVar(), z0 = tap(0, -o).toVar();
              tGrad.assign(vec2(x1.sub(x0), z1.sub(z0)));
              track.assign(max(track, max(max(x1, x0), max(z1, z0)).mul(0.85)));
            }
          });
        } else offset.assign(soft.mul(0.16));
        const rootP = vec3(root.x, surf.x.add(offset).sub(tune.sink), root.y).toVar();
        const toCam = cameraPosition.sub(rootP).toVar();
        const k = turfPatches({ grassM, gWide, snowB, wet: mA.w, n: nz });
        const pal = turfPalette(k);
        const tallness = rA.x.pow(3).mul(0.74).add(0.43).mul(cA.y.mul(0.61).add(0.66));
        const h = turfHeight(k).mul(tallness).mul(grow).mul(last ? 1.12 : 1).toVar();
        const wMul = pow(d.div(9).max(1), 0.64).mul(last ? 1.35 : 1);
        const width = max(float(q.width).mul(rC.x.mul(0.6).add(0.7)).mul(k.clover.mul(0.7).add(1)).mul(wMul), d.mul(uPix).mul(tune.minPixels)).mul(min(grow.mul(4), 1));
        const gust = turfGust(root).toVar();
        const a0 = rA.y.mul(TAU15), dir0 = vec2(cos(a0), sin(a0));
        const above = clamp2(toCam.y.div(d.max(0.01)), 0, 1);
        const lean = dir0.mul(rC.x.mul(rC.x).mul(tune.droop * 1.39).add(0.07).add(above.mul(above).mul(0.5))).toVar();
        lean.addAssign(vec2(0, 1).mul(gust).mul(rB.x.mul(0.5).add(0.6)).mul(tune.windLean));
        const fl = sin(turfTime.mul(rA.x.mul(3).add(4.5)).add(rB.y.mul(TAU15)).add(root.x.mul(1.3))).mul(gust.mul(0.9).add(0.25)).mul(tune.flutter);
        lean.addAssign(vec2(fl, fl.mul(0.4)));
        const pv = root.sub(uRider.xz), pd = length(pv).max(0.02);
        lean.addAssign(pv.div(pd).mul(smoothstep2(0.3, tune.pushRadius, pd).oneMinus()).mul(uRider.w).mul(tune.push));
        const jv = root.sub(uJet.xy), jd = length(jv).max(0.05);
        const wash = smoothstep2(uJet.w.mul(0.2), uJet.w, jd).oneMinus().mul(uJet.z).mul(sin(turfTime.mul(31).add(rA.x.mul(TAU15))).mul(0.2).add(0.8));
        lean.addAssign(jv.div(jd).mul(wash).mul(tune.jetLean));
        const flat = clamp2(track.mul(1.2), 0, 1).mul(rC.y.mul(0.14).add(0.86)).toVar();
        const gl = length(tGrad).toVar(), across = tGrad.div(gl.max(1e-4));
        const along0 = vec2(across.y.negate(), across.x);
        const along2 = along0.mul(sign2(dot(along0, uHeading).add(1e-4))).toVar();
        const lay = normalize2(mix(dir0.add(vec2(0, 0.6)), along2, smoothstep2(0.04, 0.3, gl)).add(vec2(1e-4, 0)));
        lean.assign(mix(lean, lay.mul(1.45).sub(across.mul(smoothstep2(0.04, 0.3, gl)).mul(0.5)), flat));
        const ll = length(lean).max(1e-4), phi = min(ll, 1.5), ld = lean.div(ll);
        const sp = sin(phi), cp = cos(phi);
        const tipOff = vec3(ld.x.mul(sp), cp, ld.y.mul(sp)).mul(h);
        const ctrl = vec3(ld.x.mul(sp).mul(0.12), mix(float(1), cp, 0.6).mul(0.55), ld.y.mul(sp).mul(0.12)).mul(h);
        const curve = ctrl.mul(t.mul(t.oneMinus()).mul(2)).add(tipOff.mul(t.mul(t)));
        const a1 = rB.y.mul(TAU15), w02 = vec3(cos(a1), 0, sin(a1));
        const camR = normalize2(vec3(toCam.z, 0, toCam.x.negate()).add(vec3(1e-4, 0, 0)));
        const wDir = normalize2(mix(w02, camR.mul(sign2(dot(w02, camR).add(1e-4))), 0.37));
        const flatP = rootP.add(curve).add(wDir.mul(side).mul(width).mul(t.mul(0.63).add(0.77).sub(t.mul(t).mul(1.30)))).toVar();
        const Nf = normalize2(vec3(slope.x.negate(), 1, slope.y.negate()));
        const L2 = sunDir(rootP), V = toCam.div(d.max(1e-3));
        const hue2 = rA.x.mul(0.25).add(0.86).mul(cA.x.mul(0.14).add(0.95));
        const tip0 = mix(pal.tip.mul(hue2), pal.tip.mul(vec3(1.18, 1.08, 0.91)), rB.y.mul(rB.y).mul(0.35));
        const tip = mix(tip0, turfPressedTip(pal.tip), flat);
        const farK = max(smoothstep2(q.reach * 1.3, q.reach * 5, d).mul(above.mul(0.5).add(0.5)), smoothstep2(0.35, 0.8, above).mul(smoothstep2(3, 9, d))).toVar();
        const lit = turfLight({ root: pal.root, tip: mix(tip, pal.tip, farK), t: mix(t, float(TURF_MEAN_T), farK), L: L2, V, N: Nf, gust, flat: max(flat, farK) });
        const shadowUV = propShadowUV(rootP.xz);
        const propShade = staticShade.sample(shadowUV).level(0).r;
        const direct = lit.direct.mul(sunLight(rootP)).mul(terrainShadow(rootP)).mul(propShade.oneMinus());
        const fill2 = lit.fill.mul(skyAmbient(rootP, Nf));
        const bent = bendPoint(flatP);
        vBase.assign(hazeBent(fill2, bent, float(1)));
        vSun.assign(direct.mul(airTransmittance(bent, float(1))));
        vP.assign(flatP);
        vRib.assign(vec2(side, positionGeometry.z));
        clipPos.assign(cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(bent, 1)));
      });
      return clipPos;
    })();
    mat.colorNode = Fn(() => {
      const shadow2 = dyn ? dynamicShadow(vP) : float(1);
      const col2 = vBase.add(vSun.mul(shadow2));
      if (index > 1) return col2;
      const u = vRib.x.div(vRib.y.max(0.02));
      return col2.mul(mix(float(0.84), float(1.05), smoothstep2(-0.2, 0.2, u)));
    })();
    const mesh = new Mesh(geo, mat);
    mesh.name = mat.name;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = -4 + index;
    group.add(mesh);
    return { index, mesh, mat, geo, compact, uCentre, uShow, cell, half, dOut, dIn, blades: n * n * per, vertices: geo.userData.vertices * n * n * per, triangles: geo.userData.triangles * n * n * per };
  }
  function buildFlowers(q, index) {
    const cell = FLOWER.cell * 2 ** index, dOut = FLOWER.reach * 2 ** (index + 1), dIn = index ? FLOWER.reach * 2 ** index : 0;
    const half = Math.ceil(0.75 * dOut / cell / 2) * 2 * cell, n = Math.round(2 * half / cell);
    const last = index === q.flowers - 1, near = index === 0;
    const NXC = P / cell;
    const uCentre = uniform(new Vector2(0, 0));
    const geo = flowerGeometry(near, n * n);
    const vBase = varyingProperty("vec3", "fBase"), vSun = varyingProperty("vec3", "fSun"), vP = varyingProperty("vec3", "fP");
    const vEye = varyingProperty("vec3", "fEye"), vHead = varyingProperty("vec2", "fHead");
    const mat = new MeshBasicNodeMaterial({ fog: false });
    mat.name = `frostburn.grass.flowers.${index}`;
    mat.side = DoubleSide;
    mat.vertexNode = Fn(() => {
      const hx = positionGeometry.x, hy = positionGeometry.y, part = positionGeometry.z;
      const ii = int(instanceIndex);
      const rowI = ii.div(int(n)), gi = float(ii.sub(rowI.mul(int(n)))), gj = float(rowI);
      const cc = floor(uCentre.div(cell));
      const wi = gi.add(floor(cc.x.sub(gi).div(n).add(0.5)).mul(n)), wj = gj.add(floor(cc.y.sub(gj).div(n).add(0.5)).mul(n));
      const seed = vec2(wi.sub(floor(wi.div(NXC)).mul(NXC)), wj).add(vec2(index * 59.3 + 211.7, index * 83.1 + 97.9)).toVar();
      const rA = hash222(seed).toVar(), rB = hash222(seed.add(vec2(13.7, 41.3))).toVar(), rC = hash222(seed.add(vec2(67.9, 5.1))).toVar();
      const root = vec2(wi, wj).add(rA).mul(cell).toVar();
      const hs = maps.heightSample(root, float(0)).toVar();
      const surf = vec3(hs.x.add(hs.y), hs.z, hs.w).toVar();
      const slope = surf.yz;
      const toCam0 = cameraPosition.sub(vec3(root.x, surf.x, root.y)), d = length(toCam0).toVar();
      const edgeOut = float(dOut).mul(last ? rB.x.mul(0.4).add(0.6) : rB.x.mul(0.2).add(0.8));
      const sOut = smoothstep2(edgeOut.mul(0.92), edgeOut, d).oneMinus();
      let sIn = float(1);
      if (index > 0) {
        const edgeIn = float(dIn).mul(rB.x.mul(0.2).add(0.8));
        sIn = smoothstep2(edgeIn.mul(0.92), edgeIn, d);
      }
      const keep = clamp2(float(dOut * 0.5).div(d.max(0.01)).pow(2), 0, 1);
      const sThin = smoothstep2(rB.y.mul(0.9), rB.y.mul(0.9).add(0.1), keep);
      const e = abs(root.sub(uCentre)).div(half), sEdge = smoothstep2(0.86, 1, max(e.x, e.y)).oneMinus();
      const sTop = smoothstep2(0.55, 0.85, toCam0.y.div(d.max(0.01)).mul(smoothstep2(20, 45, d))).oneMinus();
      const fade = sOut.mul(sIn).mul(sThin).mul(sEdge).mul(sTop).toVar();
      const clipPos = vec4(0, 0, 2, 1).toVar();
      vBase.assign(vec3(0));
      vSun.assign(vec3(0));
      vP.assign(vec3(0));
      vEye.assign(vec3(1));
      vHead.assign(vec2(1, 0));
      const seen = float(0).toVar();
      If(fade.greaterThan(4e-3), () => {
        seen.assign(inView(vec3(root.x, surf.x, root.y)));
      });
      If(seen.greaterThan(0.5), () => {
        const mA = maps.matASample(root, float(0)).toVar(), mB = maps.matBSample(root, float(0)).toVar();
        const ns = turfSamples(detail, root, 0);
        const nz = { big: ns.big.toVar(), mid: ns.mid.toVar(), dry: ns.dry.toVar(), tuft: ns.tuft.toVar() };
        const grassM = mB.w, snowB = mA.x;
        const gWide = maps.matBSample(root, float(3)).w;
        const alive = turfCover({ grassM, snowB, n: nz }).mul(smoothstep2(0.75, 1.1, length(slope)).oneMinus()).mul(smoothstep2(0.3, 0.6, mA.y).oneMinus()).mul(smoothstep2(0.4, 0.55, mA.z).oneMinus()).mul(smoothstep2(0.35, 0.55, mB.x).oneMinus());
        const k = turfPatches({ grassM, gWide, snowB, wet: mA.w, n: nz });
        const fd = flowerDrift({ k, n: nz, cover: alive });
        const grow = smoothstep2(rC.y, rC.y.add(0.03), fd.density).mul(fade).toVar();
        If(grow.greaterThan(4e-3), () => {
          const soft = maps.softness(mA, mB);
          const offset = float(0).toVar();
          if (dn) {
            const s0 = dn.raw(root).mul(dn.weight(root)).toVar();
            offset.assign(soft.mul(dn.SURF).mul(dn.pressOf(s0, dn.cutK(mA)).oneMinus()).add(s0.y.mul(soft)));
            grow.mulAssign(clamp2(max(s0.x, s0.z).mul(1.6), 0, 1).oneMinus());
          } else offset.assign(soft.mul(0.16));
          const rootP = vec3(root.x, surf.x.add(offset).sub(tune.sink), root.y).toVar();
          const toCam = cameraPosition.sub(rootP).toVar(), V = toCam.div(d.max(1e-3)).toVar();
          const which = floor(clamp2(mix(fd.lead, rB.y.mul(4.99), smoothstep2(0.8, 0.81, rC.x)), 0, 4.99)).toVar();
          const petal = flowerColour(which).mul(rA.y.mul(0.24).add(0.86)).toVar();
          const isPoppy = smoothstep2(3.5, 3.6, which), isYellow = smoothstep2(0.5, 0.6, which).mul(smoothstep2(1.5, 1.6, which).oneMinus());
          const eye = mix(mix(vec3(0.98, 0.68, 0.06), vec3(0.7, 0.33, 0.04), isYellow), vec3(0.04, 0.03, 0.05), isPoppy);
          const big = mix(float(1), float(1.3), isPoppy).mul(mix(float(1), float(0.8), isYellow));
          const h = turfHeight(k).mul(rA.x.mul(0.5).add(1.05)).mul(grow).toVar();
          const wMul = pow(d.div(9).max(1), 0.7);
          const radius = max(rB.x.mul(0.03).add(0.042).mul(big).mul(pow(d.div(9).max(1), 0.55)), d.mul(uPix).mul(1.4)).mul(min(grow.mul(3), 1)).toVar();
          const gust = turfGust(root).toVar();
          const lean = vec2(0, 1).mul(gust).mul(tune.windLean * 0.6).toVar();
          const fl = sin(turfTime.mul(rA.x.mul(2).add(3.2)).add(rB.y.mul(TAU15))).mul(gust.mul(0.8).add(0.25)).mul(tune.flutter);
          lean.addAssign(vec2(fl, fl.mul(0.5)));
          const pv = root.sub(uRider.xz), pd = length(pv).max(0.02);
          lean.addAssign(pv.div(pd).mul(smoothstep2(0.3, tune.pushRadius, pd).oneMinus()).mul(uRider.w).mul(tune.push));
          const jv = root.sub(uJet.xy), jd = length(jv).max(0.05);
          lean.addAssign(jv.div(jd).mul(smoothstep2(uJet.w.mul(0.2), uJet.w, jd).oneMinus().mul(uJet.z)).mul(tune.jetLean));
          const ll = length(lean).max(1e-4), phi = min(ll, 1.4), ld = lean.div(ll);
          const sp = sin(phi), cp = cos(phi);
          const top = vec3(ld.x.mul(sp), cp, ld.y.mul(sp)).mul(h).toVar();
          const flatP = vec3(0).toVar(), N3 = vec3(0, 1, 0).toVar();
          const camR = normalize2(vec3(toCam.z, 0, toCam.x.negate()).add(vec3(1e-4, 0, 0)));
          If(part.lessThan(0.5), () => {
            const c = vec3(0, h.mul(0.55), 0).mul(hy.mul(hy.oneMinus()).mul(2)).add(top.mul(hy.mul(hy)));
            flatP.assign(rootP.add(c).add(camR.mul(hx).mul(max(float(5e-3).mul(wMul), d.mul(uPix).mul(0.55)))));
          }).Else(() => {
            N3.assign(normalize2(vec3(ld.x.mul(sp).mul(0.6), 0.75, ld.y.mul(sp).mul(0.6)).add(V.mul(0.75))));
            const U = normalize2(vec3(N3.y, N3.x.negate(), 0).add(vec3(0, 0, 1e-4)).cross(N3)), W = N3.cross(U);
            const r22 = hx.mul(hx).add(hy.mul(hy));
            flatP.assign(rootP.add(top).add(U.mul(hx).add(W.mul(hy)).mul(radius)).add(N3.mul(r22).mul(radius).mul(mix(float(0.28), float(0.6), isPoppy))));
          });
          const Nf = normalize2(vec3(slope.x.negate(), 1, slope.y.negate()));
          const L2 = sunDir(rootP);
          const into = clamp2(dot(V, L2).negate(), 0, 1);
          const isHead = smoothstep2(0.4, 0.6, part);
          const stemAlb = turfPalette(k).tip.mul(0.8);
          const alb = mix(stemAlb, petal, isHead);
          const diff = clamp2(dot(N3, L2).mul(0.45).add(0.62), 0, 1);
          const direct = alb.mul(diff).add(alb.mul(alb).mul(into.mul(into)).mul(0.9).mul(isHead));
          const sunC = direct.mul(sunLight(rootP)).mul(terrainShadow(rootP));
          const fill2 = alb.mul(mix(float(0.75), float(1), isHead)).mul(skyAmbient(rootP, Nf));
          const bent = bendPoint(flatP);
          vBase.assign(hazeBent(fill2, bent, float(1)));
          vSun.assign(sunC.mul(airTransmittance(bent, float(1))));
          vP.assign(flatP);
          vEye.assign(mix(vec3(1), eye.div(petal.max(0.02)), isHead));
          vHead.assign(mix(vec2(1, 0), vec2(hx, hy), isHead));
          clipPos.assign(cameraProjectionMatrix.mul(cameraViewMatrix).mul(vec4(bent, 1)));
        });
      });
      return clipPos;
    })();
    mat.colorNode = Fn(() => {
      const col2 = vBase.add(vSun.mul(near && q.dyn > 0 ? dynamicShadow(vP) : float(1)));
      if (!near) return col2;
      const r = length(vHead);
      return mix(col2.mul(vEye), col2.mul(mix(float(0.8), float(1.04), smoothstep2(0.3, 0.9, r))), smoothstep2(0.26, 0.32, r));
    })();
    const mesh = new Mesh(geo, mat);
    mesh.name = mat.name;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    mesh.renderOrder = -0.5 + index * 0.1;
    group.add(mesh);
    return { index: 4 + index, flower: true, mesh, mat, geo, uCentre, uShow: null, cell, half, dOut, dIn, blades: 0, flowers: n * n, vertices: geo.userData.vertices * n * n, triangles: geo.userData.triangles * n * n };
  }
  function dispose() {
    for (const r of rings) {
      group.remove(r.mesh);
      for (const job of r.compact ?? []) job.dispose();
      r.geo.dispose();
      r.mat.dispose();
    }
    rings = [];
  }
  function build2(quality) {
    const qi = Math.max(0, Math.min(GRASS_QUALITY.length - 1, quality | 0));
    if (qi === stats.quality) return;
    dispose();
    const q = GRASS_QUALITY[qi];
    for (let i = 0; i < q.rings; i++) rings.push(buildRing(q, i));
    for (let i = 0; i < q.flowers; i++) rings.push(buildFlowers(q, i));
    Object.assign(stats, {
      quality: qi,
      rings: q.rings,
      blades: rings.reduce((a, r) => a + r.blades, 0),
      flowers: rings.reduce((a, r) => a + (r.flowers || 0), 0),
      vertices: rings.reduce((a, r) => a + r.vertices, 0),
      triangles: rings.reduce((a, r) => a + r.triangles, 0)
    });
    turfHandover.value.set(q.handover[0], q.handover[1], 0);
  }
  build2(opts.quality ?? 2);
  const clampZ = (z) => Math.max(-HALF_L, Math.min(HALF_L, z));
  function meadowNear(cx, cz, half) {
    for (let j = -4; j <= 4; j++) for (let i = -4; i <= 4; i++) if (world.grass(wrapX(cx + i / 4 * half), clampZ(cz + j / 4 * half)) > 0.015) return true;
    return false;
  }
  const size = new Vector2();
  function update(frame2) {
    const t0 = performance.now();
    const m = frame2?.view?.matrixWorld;
    if (!m) return;
    if (frame2.time !== void 0 && !grass.freeze) turfTime.value = frame2.time % 3600;
    const cx = m[12], cy = m[13], cz = m[14];
    const fx = -m[8], fz = -m[10];
    const agl = cy - world.height(wrapX(cx), clampZ(cz));
    let any2 = false, drawn = 0, inner = 1, nearBlend = 0;
    for (const r of rings) {
      const sx = cx + fx * 0.3 * r.dOut, sz = cz + fz * 0.3 * r.dOut;
      const show = r.flower ? agl < r.dOut ? 1 : 0 : 1 - Math.min(1, Math.max(0, (agl - 0.42 * r.dOut) / (0.2 * r.dOut)));
      if (r.uShow) {
        r.uShow.value.set(r.index ? inner : 1, show);
        inner = show;
      }
      const on = show > 0 && (grass.ringMask >> r.index & 1) === 1 && meadowNear(sx, sz, r.half);
      r.mesh.visible = on;
      if (on) {
        if (!r.flower && r.index === 0) nearBlend = show;
        r.uCentre.value.set(sx, sz);
        any2 = any2 || !r.flower;
        drawn += r.blades;
      }
    }
    stats.visible = any2;
    stats.drawn = drawn;
    turfHandover.value.z += (nearBlend - turfHandover.value.z) * (1 - Math.exp(-8 * Math.max(0, frame2.dt ?? 1 / 60)));
    const rd = frame2.rider;
    if (rd?.present) {
      const x = rd.position[0], z = rd.position[2];
      const vx = rd.velocity?.[0] ?? 0, vz = rd.velocity?.[2] ?? 0, vl = Math.hypot(vx, vz);
      if (vl > 1) uHeading.value.set(vx / vl, vz / vl);
      const h = rd.position[1] - world.height(wrapX(x), clampZ(z));
      uRider.value.set(x, rd.position[1], z, Math.max(0, Math.min(1, 1.6 - h)));
      const jet = frame2.jet;
      const thrust = jet?.on ? Math.max(0, Math.min(1, jet.thrust ?? 0)) : 0;
      const wash = thrust * Math.max(0, 1 - h / 7);
      uJet.value.z += (wash - uJet.value.z) * Math.min(1, (frame2.dt ?? 0.016) * 6);
      uJet.value.x = x;
      uJet.value.y = z;
      uJet.value.w = tune.jetRadius * (0.6 + 0.4 * Math.min(1, h / 3));
    } else {
      uRider.value.w = 0;
      uJet.value.z = 0;
    }
    stage.renderer.getDrawingBufferSize(size);
    const fov2 = (frame2.view.fov ?? stage.camera.fov) * Math.PI / 180;
    uPix.value = 2 * Math.tan(fov2 / 2) / Math.max(1, size.y);
    stats.cpuMs = performance.now() - t0;
  }
  const grass = {
    group,
    stats,
    tune,
    /** Debug: bit k shows blade ring k, bit 4 + k flower ring k. */
    ringMask: 255,
    /** Debug: true stops the wind's clock (stills). */
    freeze: false,
    /** Debug: scales the margin of the view test (1 = as designed). 1e6 keeps every instance: `tools/perf/still.mjs --eval="(window.__fb.grass.cullSlack=1e6)"` against a run without it shows the test removes nothing that was in the picture. */
    cullSlack: 1,
    uniforms: { uRider, uJet, uHeading, uPix, turfTime, turfHandover, turfWind },
    update,
    /** 0..3. Rebuilds the rings (a few tens of ms plus shader compiles on the next frame). */
    setQuality(q) {
      build2(q);
    },
    get rings() {
      return rings;
    },
    dispose() {
      if (compactBlades) {
        const hook = stage.preDraw.indexOf(prepareBlades);
        if (hook !== -1) stage.preDraw.splice(hook, 1);
      }
      dispose();
      stage.scene.remove(group);
      turfHandover.value.z = 0;
    }
  };
  if (compactBlades) {
    ensureDrawHooks(stage);
    stage.preDraw.push(prepareBlades);
  }
  const jobs = [];
  function prepareBlades() {
    jobs.length = 0;
    for (const r of rings) if (r.mesh.visible && r.compact) jobs.push(...r.compact);
    if (!jobs.length) return;
    const e = stage.camera.projectionMatrix.elements, slack = grass.cullSlack + 0.01;
    eye.value.setFromMatrixPosition(stage.camera.matrixWorld);
    computeCull.value.set(Math.hypot(e[0], 1) * slack, Math.hypot(e[5], 1) * slack, slack);
    stage.renderer.compute(jobs);
  }
  if (typeof window !== "undefined") window.__fb = Object.assign(window.__fb || {}, { grass });
  return grass;
}

// src/picture.js
init_space();
var LEVELS = [
  { sky: 0, post: 0, terrain: 0, grass: 0, fx: "low", pixelRatio: 1 },
  { sky: 1, post: 1, terrain: 0, grass: 1, fx: "low", pixelRatio: 1.5 },
  // HIGH draws at 1.5x on a Retina screen (Matt, 2026-11-30): 44% fewer pixels than 2x for a slightly softer
  // ink line and sparkle. ULTRA keeps the full 2x.
  { sky: 2, post: 2, terrain: 1, grass: 2, fx: "high", pixelRatio: 1.5 },
  { sky: 2, post: 3, terrain: 2, grass: 3, fx: "high", pixelRatio: 2 }
];
let alpineScanLoad;
function loadAlpineScans() {
  if (!alpineScanLoad) {
    const files = { foliage: "foliage", firBark: "fir-bark", bark: "bark", surfaces: "surfaces", normals: "normals", riverProbes: "river-probes", windowLandscape: "alpine-cloud-sea" };
    const loader = new TextureLoader();
    alpineScanLoad = Promise.all(Object.entries(files).map(async ([id, file]) => {
      const map = await loader.loadAsync(new URL(`./realism/${file}.webp`, import.meta.url).href);
      map.name = `alpine.${file}`;
      if (id !== "normals") map.colorSpace = SRGBColorSpace;
      if (id === "bark" || id === "firBark") map.wrapS = map.wrapT = RepeatWrapping;
      if (id === "riverProbes") map.wrapS = RepeatWrapping;
      map.anisotropy = id === "foliage" ? 2 : 4;
      return [id, map];
    })).then(Object.fromEntries).catch(error => {
      alpineScanLoad = undefined;
      throw error;
    });
  }
  return alpineScanLoad;
}
async function createPicture(stage, world, opts = {}) {
  const scans = await loadAlpineScans();
  const level = LEVELS[Math.max(0, Math.min(3, opts.quality ?? 2))];
  const displayRatio = Math.min(window.devicePixelRatio || 1, opts.maxPixelRatio ?? Infinity);
  const res = { base: Math.min(displayRatio, level.pixelRatio), scale: 1 };
  const applyRes = () => {
    const pixelRatio = res.base * res.scale;
    if (stage.renderer.getPixelRatio() !== pixelRatio) stage.renderer.setPixelRatio(pixelRatio);
  };
  applyRes();
  const sky = initSky(stage, world, { quality: level.sky, windowLandscape: scans.windowLandscape });
  const post = opts.post === false ? null : initPost(stage, { quality: level.post });
  const deform = initDeform(stage, world);
  const props = initProps(stage, world, { scans });
  const terrain = initTerrain(stage, world, deform, { quality: level.terrain, scans, propShadowMap: props.shadowMap });
  let grass = null;
  if (opts.grass !== false) {
    try {
      grass = initGrass(stage, world, { quality: level.grass, deform, maps: terrain.maps, propShadowMap: props.shadowMap });
    } catch (e) {
      console.warn("[picture] grass failed", e);
    }
  }
  let rider = null, fx = null, riderSeq = 0, disposed = false;
  if (opts.rider !== false) {
    const { initRider: makeRider } = await Promise.resolve().then(() => (init_rider(), rider_exports));
    try {
      rider = await makeRider(stage, world, opts.riderOpts);
    } catch (e) {
      console.warn("[picture] rider failed, falling back to the Press Make rider", e);
      try {
        rider = await makeRider(stage, world, { ...opts.riderOpts, base: RIDER_DEFAULTS.base });
      } catch (e2) {
        console.warn("[picture] fallback rider failed", e2);
      }
    }
  }
  if (opts.fx !== false) {
    try {
      fx = (await Promise.resolve().then(() => (init_fx(), fx_exports))).initFx(stage, world, { quality: level.fx, deform, carveSign: opts.carveSign ?? 1, disable: opts.fxDisable ?? [] });
      if (opts.riderId) fx.setStyle(opts.riderId, { burst: false });
    } catch (e) {
      console.warn("[picture] fx failed", e);
    }
  }
  const fxExtra = { nozzles: null };
  const picture = {
    sky,
    post,
    deform,
    terrain,
    props,
    grass,
    rider,
    fx,
    async setRider(base) {
      if (disposed) return null;
      const seq = ++riderSeq;
      const next = await (await Promise.resolve().then(() => (init_rider(), rider_exports))).initRider(stage, world, { ...opts.riderOpts, base });
      if (disposed || seq !== riderSeq) {
        try { next.dispose(); } catch {}
        const activeRider = disposed ? window.__fb?.picture?.rider : rider;
        if (activeRider && window.__fb) window.__fb.rider = activeRider;
        return picture.rider;
      }
      const prev = rider;
      rider = next;
      picture.rider = next;
      if (typeof window !== "undefined" && window.__fb) window.__fb.rider = next;
      if (prev && prev !== next) {
        try { prev.dispose(); } catch {}
      }
      return next;
    },
    dispose() {
      disposed = true;
      rider?.dispose();
      rider = picture.rider = null;
      fx?.dispose();
      grass?.dispose();
      props.disposeValley();
      post?.dispose();
      sky.dispose();
      deform.dispose();
    },
    /** Everything that must happen before stage.render(frame.view). */
    update(frame2, yawState) {
      const r = frame2.rider;
      if (r?.present) {
        deform.board(r, frame2.dt);
        const x = wrapX(r.position[0]), z = r.position[2];
        for (const ev of frame2.events) if (ev.type === "land") deform.impact({ x, z, speed: ev.impact ?? 4 });
        if (frame2.jet?.on && frame2.jet.thrust > 0.05) {
          const h = r.position[1] - world.height(x, z);
          if (h < 9) deform.blast({ x, z, height: h, power: frame2.jet.thrust, dt: frame2.dt });
        }
      }
      deform.update(frame2);
      if (yawState) squeezeYaw(frame2, world, yawState);
      if (r?.present) keepCameraAboveTerrain(frame2.view, world);
      terrain.update(frame2);
      sky.update(frame2);
      props.update(frame2);
      grass?.update(frame2);
      if (rider) {
        rider.update(frame2);
        const launchers = fx && r?.present ? rider.nozzlesWorld?.() : null;
        fxExtra.nozzles = launchers?.nozzles ?? launchers;
      }
      if (fx) fx.update(frame2, fxExtra.nozzles ? fxExtra : void 0);
    },
    /**
     * Builds every pipeline the game will need, now, while the loading screen covers the picture. WebGPU
     * builds a pipeline the first time a thing is drawn, and that stalls the frame: the rider, the near
     * props and the shadows on the first frame of play, the trail and the effects on the first push, jump
     * and boost (21 of them on one ride, a few ms each on a Mac and far longer on Windows). One frame with
     * everything shown and nothing culled builds them all; the next frame draws the scene as it is.
     */
    async preparePipelines() {
      const renderer = stage.renderer;
      const saved = [];
      const target = renderer.getRenderTarget(), mrt = renderer.getMRT(), context = renderer.contextNode;
      stage.scene.traverse((object) => {
        saved.push(object, object.visible, object.frustumCulled);
        object.visible = true;
        object.frustumCulled = false;
      });
      try {
        // Compile against the live scene pass so the MRT, MSAA and shaders match.
        if (post?.scenePass) await post.scenePass.compileAsync(renderer);
        else await renderer.compileAsync(stage.scene, stage.camera);
      } finally {
        renderer.setRenderTarget(target);
        renderer.setMRT(mrt);
        renderer.contextNode = context;
        for (let i = 0; i < saved.length; i += 3) {
          saved[i].visible = saved[i + 1];
          saved[i].frustumCulled = saved[i + 2];
        }
      }
    },
    warm(view) {
      const saved = [];
      stage.scene.traverse((o) => {
        saved.push(o, o.visible, o.frustumCulled);
        o.visible = true;
        o.frustumCulled = false;
      });
      try {
        rider?.warm?.();
        stage.render(view);
      } catch (e) {
        console.warn("[picture] warm frame", e);
      } finally {
        for (let i = 0; i < saved.length; i += 3) {
          saved[i].visible = saved[i + 1];
          saved[i].frustumCulled = saved[i + 2];
        }
      }
      try {
        deform.warm?.();
      } catch (e) {
        console.warn("[picture] warm trail", e);
      }
    },
    setQuality(q) {
      const l = LEVELS[Math.max(0, Math.min(3, q))];
      sky.setQuality?.(l.sky);
      post?.setQuality?.(l.post);
      terrain.setQuality?.(l.terrain);
      grass?.setQuality?.(l.grass);
      fx?.setQuality?.(l.fx);
      res.base = Math.min(displayRatio, l.pixelRatio);
      applyRes();
    },
    /** Adaptive resolution: a fraction of the level's pixel ratio (render/autores.js). */
    setScale(s) {
      if (s !== res.scale) {
        res.scale = s;
        applyRes();
      }
    },
    get resolution() {
      return { ...res, pixelRatio: res.base * res.scale };
    }
  };
  return picture;
}
function keepCameraAboveTerrain(view, world) {
  const m = view.matrixWorld;
  const originX = view.originX ?? m[12];
  const dx = m[12] - originX, dy = R - m[13];
  const distance = Math.hypot(dx, dy);
  const flatX = originX + R * Math.atan2(dx, dy);
  m[14] = clamp5(m[14], -HALF_L + 0.65, HALF_L - 0.65);
  const allowedDistance = R - world.height(flatX, m[14]) - 0.65;
  if (distance > allowedDistance) {
    const scale = allowedDistance / distance;
    m[12] = originX + dx * scale;
    m[13] = R - dy * scale;
  }
}
function squeezeYaw(frame2, world, state) {
  const r = frame2.rider;
  if (!r?.present) return 0;
  const gy = world.height(wrapX(r.position[0]), r.position[2]);
  const s = Math.max(0.35, (R - Math.min(r.position[1], gy + 30)) / R);
  let hx = r.velocity[0], hz = r.velocity[2];
  const sp = Math.hypot(hx, hz);
  if (sp < 1.5) {
    hx = r.forward[0];
    hz = r.forward[2];
  }
  const target = Math.atan2(hx * s, hz) - Math.atan2(hx, hz);
  let d = target - state.yaw;
  d = Math.atan2(Math.sin(d), Math.cos(d));
  state.yaw += d * Math.min(1, frame2.dt * 8);
  const a = state.yaw;
  if (Math.abs(a) < 1e-4) return 0;
  const c = Math.cos(a), sn = Math.sin(a), px2 = r.position[0], pz2 = r.position[2];
  const turn3 = (m, o) => {
    for (let k = 0; k < 4; k++) {
      const i = o + k * 4, w = k === 3 ? 1 : 0;
      const x = m[i] - px2 * w, z = m[i + 2] - pz2 * w;
      m[i] = x * c + z * sn + px2 * w;
      m[i + 2] = -x * sn + z * c + pz2 * w;
    }
  };
  for (let j = 0; j < 36; j++) turn3(r.bones, j * 16);
  turn3(r.board, 0);
  turn3(frame2.view.matrixWorld, 0);
  return a;
}
function rollRig(frame2, angle) {
  const r = frame2.rider;
  if (!r?.present || Math.abs(angle) < 1e-4) return;
  const c = Math.cos(angle), sn = Math.sin(angle), px2 = r.position[0], py2 = r.position[1] + 1;
  const turn3 = (m, o) => {
    for (let k = 0; k < 4; k++) {
      const i = o + k * 4, w = k === 3 ? 1 : 0;
      const x = m[i] - px2 * w, y = m[i + 1] - py2 * w;
      m[i] = x * c - y * sn + px2 * w;
      m[i + 1] = x * sn + y * c + py2 * w;
    }
  };
  for (let j = 0; j < 36; j++) turn3(r.bones, j * 16);
  turn3(r.board, 0);
  turn3(frame2.view.matrixWorld, 0);
}

// src/game/index.js
init_space();

// src/game/emitter.js
function createEmitter() {
  const map = /* @__PURE__ */ new Map();
  return {
    on(type, cb) {
      let list = map.get(type);
      if (!list) map.set(type, list = []);
      list.push(cb);
      return () => {
        const i = list.indexOf(cb);
        if (i >= 0) list.splice(i, 1);
      };
    },
    emit(type, data) {
      const list = map.get(type);
      if (list) for (let i = 0; i < list.length; i++) list[i](data, type);
      const all2 = map.get("*");
      if (all2) for (let i = 0; i < all2.length; i++) all2[i](data, type);
    }
  };
}

// src/game/rings.js
init_space();
var RING3 = {
  fuel: 0.18,
  // heat per ring
  points: 50,
  // x streak (1, 2, 3 ... along the chain)
  chainBonus: 120,
  // x rings in the chain, on completion
  pad: 0.55,
  // m of forgiveness added to each radius (the rider is not a point)
  timeout: 12,
  // s without a ring before a part-done chain re-arms
  respawn: 9,
  // s after completion before the chain re-arms
  nearby: 420
  // m: how far the "active chain" search looks
};
function normaliseChains(list) {
  const out = [];
  if (!Array.isArray(list)) return out;
  list.forEach((c, i) => {
    const rings = Array.isArray(c) ? c : c && (c.rings || c.points || c.gates) || [];
    if (!rings.length) return;
    out.push({ id: i, name: c && !Array.isArray(c) && c.name || "", rings });
  });
  return out;
}
function createRings3({ chains, emit: emit3, award }) {
  const defs = normaliseChains(chains);
  const live = defs.map((c) => {
    const a = c.rings[0];
    let rad = 0;
    for (const r of c.rings) rad = Math.max(rad, Math.hypot(deltaX(r.x, a.x), r.y - a.y, r.z - a.z) + (r.radius || 4));
    return { def: c, got: new Uint8Array(c.rings.length), done: 0, total: c.rings.length, next: 0, last: -1, lastTime: -1e9, respawnAt: 0, cx: a.x, cy: a.y, cz: a.z, reach: rad + 8 };
  });
  const state = {
    chains: live.map((c) => ({ done: 0, total: c.total, next: 0, name: c.def.name })),
    total: 0,
    // rings collected this session
    active: -1,
    // chain the HUD should show (-1 none)
    nextRing: null
    // { chain, index, x, y, z } the ring to head for
  };
  let scanAt = 0;
  const sync = (i) => {
    const c = live[i], s = state.chains[i];
    s.done = c.done;
    s.next = c.next;
  };
  const advance = (c) => {
    if (c.done >= c.total) {
      c.next = -1;
      return;
    }
    for (let k = 1; k <= c.total; k++) {
      const j = (c.last + k + c.total) % c.total;
      if (!c.got[j]) {
        c.next = j;
        return;
      }
    }
    c.next = -1;
  };
  const rearm = (i, reason) => {
    const c = live[i];
    c.got.fill(0);
    c.done = 0;
    c.last = -1;
    c.next = 0;
    c.respawnAt = 0;
    sync(i);
    emit3("ringsReset", { chain: i, reason, total: c.total });
  };
  const setNext = (ring) => {
    const a = state.nextRing;
    if (a && ring && a.chain === ring.chain && a.index === ring.index || !a && !ring) return;
    state.nextRing = ring;
    const prevChain = a && (!ring || a.chain !== ring.chain) ? a.chain : -1;
    emit3("next", ring ? { chain: ring.chain, index: ring.index, pos: [ring.x, ring.y, ring.z], prevChain } : { chain: -1, index: -1, pos: null, prevChain });
  };
  const pickActive = (x, y, z) => {
    let bestI = -1, bestD = RING3.nearby;
    for (let i = 0; i < live.length; i++) {
      const c2 = live[i];
      if (c2.next < 0) continue;
      const r4 = c2.def.rings[c2.next];
      let d = Math.hypot(deltaX(r4.x, x), r4.y - y, r4.z - z);
      if (c2.done > 0) d *= 0.25;
      if (d < bestD) {
        bestD = d;
        bestI = i;
      }
    }
    state.active = bestI;
    if (bestI < 0) return setNext(null);
    const c = live[bestI], r = c.def.rings[c.next];
    setNext({ chain: bestI, index: c.next, x: r.x, y: r.y, z: r.z });
  };
  return {
    state,
    defs,
    /** p0 -> p1 is the body centre this frame; `sweep` is false after a teleport. */
    update(p0, p1, time2, sweep) {
      const sx = sweep ? deltaX(p1[0], p0[0]) : 0, sy = sweep ? p1[1] - p0[1] : 0, sz = sweep ? p1[2] - p0[2] : 0;
      const len2 = sx * sx + sy * sy + sz * sz;
      for (let i = 0; i < live.length; i++) {
        const c = live[i];
        if (c.respawnAt && time2 >= c.respawnAt) rearm(i, "complete");
        else if (c.done > 0 && c.done < c.total && time2 - c.lastTime > RING3.timeout) rearm(i, "timeout");
        if (c.done >= c.total) continue;
        if (Math.abs(deltaX(p1[0], c.cx)) > c.reach || Math.abs(p1[2] - c.cz) > c.reach) continue;
        const rings = c.def.rings;
        for (let j = 0; j < rings.length; j++) {
          if (c.got[j]) continue;
          const r = rings[j];
          const ax = deltaX(p1[0], r.x) - sx, ay = p1[1] - r.y - sy, az = p1[2] - r.z - sz;
          let t = len2 > 1e-9 ? -(ax * sx + ay * sy + az * sz) / len2 : 0;
          t = t < 0 ? 0 : t > 1 ? 1 : t;
          const qx = ax + sx * t, qy = ay + sy * t, qz = az + sz * t;
          const reach2 = (r.radius || 4) + RING3.pad;
          if (qx * qx + qy * qy + qz * qz > reach2 * reach2) continue;
          c.got[j] = 1;
          c.done++;
          c.last = j;
          c.lastTime = time2;
          state.total++;
          advance(c);
          sync(i);
          const streak = c.done, points = RING3.points * streak;
          award(points, RING3.fuel, "ring");
          emit3("ring", { chain: i, index: j, pos: [r.x, r.y, r.z], noteIndex: streak - 1, streak, points, fuel: RING3.fuel, done: c.done, total: c.total, chainLength: c.total, name: c.def.name, last: c.done === c.total });
          if (c.done === c.total) {
            const bonus = RING3.chainBonus * c.total;
            c.respawnAt = time2 + RING3.respawn;
            award(bonus, 1, "chain");
            emit3("chain", { chain: i, points: bonus, total: c.total, chainLength: c.total, name: c.def.name });
          }
          scanAt = 0;
        }
      }
      if (time2 >= scanAt) {
        scanAt = time2 + 0.25;
        pickActive(p1[0], p1[1], p1[2]);
      }
    },
    reset() {
      for (let i = 0; i < live.length; i++) if (live[i].done) rearm(i, "reset");
      state.total = 0;
      state.active = -1;
      scanAt = 0;
      setNext(null);
    },
    /** [{ chain, index, collected }] for a visual module that joins late. */
    snapshot() {
      const out = [];
      live.forEach((c, i) => c.got.forEach((g, j) => out.push({ chain: i, index: j, collected: !!g })));
      return out;
    }
  };
}

// src/game/format.js
var KMH = 3.6;
var one2 = (v) => (Math.round(v * 10) / 10).toFixed(1);
var thousands = (n) => {
  const s = String(Math.round(Math.abs(n)));
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (i && (s.length - i) % 3 === 0) out += ",";
    out += s[i];
  }
  return (n < 0 ? "-" : "") + out;
};
var fbNormalizeLocale = (raw) => {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  return trimmed.startsWith("zh") ? "zh-CN" : "en";
};
var fbGetLocale = () => {
  if (typeof window !== "undefined") {
    const active = fbNormalizeLocale(window.__PRESSMAKE_ACTIVE_LOCALE__);
    if (active) return active;
    try {
      const fromQuery = fbNormalizeLocale(new URLSearchParams(window.location.search).get("lang"));
      if (fromQuery) return fromQuery;
    } catch {}
    const fromGlobal = fbNormalizeLocale(window.__PRESSMAKE_LOCALE__);
    if (fromGlobal) return fromGlobal;
  }
  return fbNormalizeLocale(typeof navigator !== "undefined" ? navigator.language : "") || "en";
};
var fbIsZh = () => fbGetLocale() === "zh-CN";
var fbT = (zh, en) => fbIsZh() ? zh : en;
var RECORD_ZH_LABELS = {
  topSpeed: "最高时速",
  airHeight: "最高腾空",
  airTime: "最长滞空",
  carve: "最长切弯",
  combo: "最高连击",
  flight: "最长飞行",
  laps: "环谷圈数",
  rings: "穿过光环",
  beacons: "点亮路标"
};
var RECORDS = {
  topSpeed: { label: "Top speed", floor: 15, format: (v) => `${Math.round(v * KMH)} km/h` },
  airHeight: { label: "Biggest air", floor: 6, format: (v) => `${one2(v)} m` },
  airTime: { label: "Longest hang", floor: 1.5, format: (v) => `${one2(v)} s` },
  carve: { label: "Longest carve", floor: 60, format: (v) => `${Math.round(v)} m` },
  combo: { label: "Best combo", floor: 500, format: (v) => thousands(v) },
  flight: { label: "Longest flight", floor: 4, format: (v) => `${one2(v)} s` },
  // Lifetime counters: stored with the records, never announced as "beaten".
  laps: { label: "Laps of the drum", counter: true, format: (v) => String(v) },
  rings: { label: "Rings collected", counter: true, format: (v) => thousands(v) },
  beacons: { label: "Beacons lit", counter: true, format: (v) => `${v} / 6` }
};

// src/game/records.js
var KEY = "frostburn.records";
var SAVE_EVERY = 2;
var SPEED_SETTLE = 1.2;
var SPEED_DROP = 1.5;
var SPEED_STEP = 0.25;
var SPEED_MIN_GAIN = 0.4;
var SPEED_QUIET = 10;
function createRecords({ storage: storage2, emit: emit3 }) {
  const best = {};
  const session = {};
  for (const k of Object.keys(RECORDS)) {
    best[k] = 0;
    session[k] = 0;
  }
  try {
    const saved = JSON.parse(storage2.getItem(KEY) || "{}");
    for (const k of Object.keys(RECORDS)) if (Number.isFinite(saved[k]) && saved[k] > 0) best[k] = saved[k];
  } catch {
  }
  let dirty = false, lastSave = 0;
  let speedRun = null;
  let speedSaid = -1e9;
  const announce = (key2, value, previous) => {
    const def = RECORDS[key2];
    emit3("record", { key: key2, value, previous, label: def.label, text: def.format(value), previousText: previous > 0 ? def.format(previous) : "" });
  };
  const api = {
    best,
    session,
    /** A finished measurement (an air, a carve, a combo). Returns true when it is a new best. */
    submit(key2, value) {
      if (!(value > 0)) return false;
      if (value > session[key2]) session[key2] = value;
      if (value <= best[key2]) return false;
      const previous = best[key2];
      best[key2] = value;
      dirty = true;
      if (value >= RECORDS[key2].floor) announce(key2, value, previous);
      return true;
    },
    /** Lifetime counters (laps, rings, beacons). */
    count(key2, by = 1) {
      best[key2] += by;
      session[key2] += by;
      dirty = true;
      return best[key2];
    },
    setCounter(key2, value) {
      if (best[key2] !== value) {
        best[key2] = value;
        dirty = true;
      }
    },
    /** Continuous top speed: store at once, announce when the run of improvement ends. */
    speed(v, time2) {
      if (v > session.topSpeed) session.topSpeed = v;
      if (v > best.topSpeed) {
        if (!speedRun) speedRun = { previous: best.topSpeed, value: v, at: time2, mark: v };
        speedRun.value = v;
        if (v >= speedRun.mark + SPEED_STEP) {
          speedRun.mark = v;
          speedRun.at = time2;
        }
        best.topSpeed = v;
        dirty = true;
      }
      if (speedRun && time2 - speedSaid > SPEED_QUIET && (time2 - speedRun.at > SPEED_SETTLE || v < speedRun.value - SPEED_DROP)) {
        if (speedRun.value >= RECORDS.topSpeed.floor && speedRun.value - speedRun.previous >= SPEED_MIN_GAIN) {
          speedSaid = time2;
          announce("topSpeed", speedRun.value, speedRun.previous);
        }
        speedRun = null;
      }
    },
    /** The value the HUD notches as "the record to beat" (not the one being set right now). */
    speedToBeat() {
      return speedRun ? speedRun.previous : best.topSpeed;
    },
    save(time2, force) {
      if (!dirty || !force && time2 - lastSave < SAVE_EVERY) return;
      lastSave = time2;
      dirty = false;
      try {
        storage2.setItem(KEY, JSON.stringify(best));
      } catch {
      }
    },
    reset() {
      for (const k of Object.keys(RECORDS)) {
        best[k] = 0;
        session[k] = 0;
      }
      speedRun = null;
      dirty = true;
    }
  };
  return api;
}

// src/game/objective.js
function pickObjective(s) {
  if (!s.jetUsed && s.fuel > 0.15) {
    return {
      id: "fly",
      text: s.airborne
        ? fbT("按住 Shift 喷气飞行", "Hold Shift to fly")
        : fbT("起跳后按住 Shift，喷气飞行", "Jump, then hold Shift to fly")
    };
  }
  const here = s.snowSide ? s.unlitSnow : s.unlitDesert;
  const there = s.snowSide ? s.unlitDesert : s.unlitSnow;
  if (here > 0) return {
    id: `beacon-here-${here}`,
    text: fbT(`附近还有 ${here} 座未点亮的路标`, `${here} unlit beacon${here === 1 ? "" : "s"} nearby`)
  };
  if (there > 0) return {
    id: `beacon-there-${there}`,
    text: fbT(`远处还有 ${there} 座未点亮的路标`, `${there} unlit beacon${there === 1 ? "" : "s"} across the valley`)
  };
  return { id: "free", text: fbT("自由探索山谷", "Explore the valley freely") };
}

// src/game/index.js
var RULES = {
  body: 0.9,
  // m from board to body centre along the rider's up
  teleport: 30,
  // a step longer than this in one frame is not a sweep
  beaconRadius: 9,
  beaconBelow: 6,
  beaconAbove: 45,
  trickFuel: [0.08, 0.25],
  trickFuelAt: 1200,
  // points that earn the top reward
  cleanAir: 1.2,
  cleanFuel: 0.1,
  bigAir: { time: 1.5, height: 7 },
  hugeAir: { time: 3, height: 18 },
  flightJet: 0.4,
  flightMin: 3,
  // s of thrust that makes an air a flight; shortest flight worth a bonus
  crossingHeight: 20,
  // m above ground for a season change to count as a crossing
  carve: { load: 0.6, speed: 8, grace: 0.3, min: 40 },
  comboWindow: 3.4,
  comboGrace: 2.5,
  // the sim banks 3.36 s after the last trick, on the ground
  objectiveDwell: 9,
  objectiveRepeat: 60
};
var BEACON_KEY = "frostburn.beacons";
var AWAKE_KEY = "frostburn.awake";
var UP = [0, 1, 0];
var EMPTY = [];
var NOJET = { on: false, thrust: 0, fuel: 1 };
var round10 = (v) => Math.round(v / 10) * 10;
var clamp015 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
function resolveStorage(s) {
  if (s) return s;
  try {
    if (globalThis.localStorage) {
      globalThis.localStorage.getItem("frostburn.probe");
      return globalThis.localStorage;
    }
  } catch {
  }
  const mem = /* @__PURE__ */ new Map();
  return { getItem: (k) => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => {
    mem.set(k, String(v));
  }, removeItem: (k) => {
    mem.delete(k);
  } };
}
function createGame({ world, sim, storage: storage2 } = {}) {
  storage2 = resolveStorage(storage2);
  const { on, emit: emit3 } = createEmitter();
  const features = world && world.features || {};
  const groundAt = world && world.height ? (x, z) => world.height(x, z) : () => 0;
  const session = {
    time: 0,
    distance: 0,
    rings: 0,
    chains: 0,
    tricks: 0,
    airs: 0,
    jumps: 0,
    laps: 0,
    jetUsed: false,
    jetBurns: 0,
    crossings: 0,
    seasonChanges: 0,
    fuelEarned: 0,
    bails: 0
  };
  const records = createRecords({ storage: storage2, emit: emit3 });
  const combo = { points: 0, count: 0, tricks: [], timeLeft: 0, window: RULES.comboWindow, simCount: 0, ownPoints: 0 };
  let trickId = 0, overdue = 0;
  const state = {
    score: 0,
    combo,
    fuel: 1,
    rings: null,
    beacons: [],
    beaconInfo: [],
    records: records.best,
    session,
    objective: "",
    objectiveId: "",
    season: "snow",
    awake: false,
    altitude: { y: 0, agl: 0, ground: 0 },
    // refreshed while airborne
    carve: 0
    // metres of the carve in progress
  };
  const addFuel = (dv, reason) => {
    if (!(dv > 0)) return;
    session.fuelEarned += dv;
    if (sim && sim.addFuel) sim.addFuel(dv);
    else if (sim && sim.setFuel) sim.setFuel(Math.min(1, state.fuel + dv));
    emit3("fuel", { amount: dv, reason });
  };
  const addScore = (points, reason) => {
    if (points) {
      state.score += points;
      emit3("score", { score: state.score, delta: points, reason });
    }
  };
  const pushTrick = (name, points, own, kind) => {
    const entry = { id: ++trickId, name, points, own, kind: kind || "trick" };
    combo.tricks.push(entry);
    if (combo.tricks.length > 12) combo.tricks.shift();
    combo.count++;
    combo.points += points;
    combo.timeLeft = RULES.comboWindow;
    overdue = 0;
    if (own) combo.ownPoints += points;
    else combo.simCount++;
    emit3("trick", entry);
  };
  const clearCombo = () => {
    combo.points = 0;
    combo.count = 0;
    combo.tricks.length = 0;
    combo.timeLeft = 0;
    combo.simCount = 0;
    combo.ownPoints = 0;
    overdue = 0;
  };
  const bank = (simPoints) => {
    if (!combo.count && !(simPoints > 0)) return;
    const points = Math.round((simPoints > 0 ? simPoints : combo.points - combo.ownPoints) + combo.ownPoints);
    const info = { points, count: combo.count, tricks: combo.tricks.map((t) => t.name) };
    clearCombo();
    addScore(points, "combo");
    emit3("bank", info);
    records.submit("combo", points);
  };
  const bonus = (kind, label2, points, detail) => {
    pushTrick(label2, points, true, kind);
    emit3("bonus", Object.assign({ kind, label: label2, points }, detail));
  };
  const rings = createRings3({
    // world.features.rings is [[ring...]]; the chain names live beside it in features.ringChains
    chains: (features.rings || []).map((c, i) => Array.isArray(c) && features.ringChains && features.ringChains[i] ? { name: features.ringChains[i].name, rings: c } : c),
    emit: (type, data) => {
      if (type === "ring") {
        session.rings++;
        records.count("rings");
      }
      if (type === "chain") session.chains++;
      emit3(type, data);
    },
    award: (points, fuel, reason) => {
      addScore(points, reason);
      addFuel(fuel, reason);
    }
  });
  state.rings = rings.state;
  const beacons = (features.beacons || []).map((b, i) => ({ index: i, name: b.name || "", x: b.x, y: b.y ?? groundAt(b.x, b.z), z: b.z, snow: snowWeight(b.x) >= 0.5 }));
  state.beaconInfo = beacons;
  {
    let saved = "";
    try {
      saved = storage2.getItem(BEACON_KEY) || "";
    } catch {
    }
    state.beacons = beacons.map((_, i) => saved[i] === "1");
    try {
      state.awake = storage2.getItem(AWAKE_KEY) === "1";
    } catch {
    }
    records.setCounter("beacons", state.beacons.filter(Boolean).length);
  }
  const saveBeacons = () => {
    try {
      storage2.setItem(BEACON_KEY, state.beacons.map((b) => b ? "1" : "0").join(""));
      storage2.setItem(AWAKE_KEY, state.awake ? "1" : "0");
    } catch {
    }
  };
  const checkBeacons = (p) => {
    for (let i = 0; i < beacons.length; i++) {
      if (state.beacons[i]) continue;
      const b = beacons[i], dx = deltaX(p[0], b.x), dz = p[2] - b.z, dy = p[1] - b.y;
      if (dx * dx + dz * dz > RULES.beaconRadius * RULES.beaconRadius || dy < -RULES.beaconBelow || dy > RULES.beaconAbove) continue;
      state.beacons[i] = true;
      const lit = state.beacons.filter(Boolean).length;
      records.setCounter("beacons", lit);
      addScore(500, "beacon");
      addFuel(1, "beacon");
      emit3("beacon", { index: i, name: b.name, pos: [b.x, b.y, b.z], season: b.snow ? "snow" : "desert", lit, total: beacons.length });
      if (lit === beacons.length && !state.awake) {
        state.awake = true;
        addScore(5e3, "allBeacons");
        emit3("allBeacons", { total: beacons.length });
      }
      saveBeacons();
    }
  };
  let time2 = 0, have = false, prevGrounded = false, snowSide = null, lapAcc = 0;
  const prev = [0, 0, 0], cur = [0, 0, 0];
  const air = { active: false, spawn: false, t: 0, peak: 0, jet: 0, crossed: false, trickPoints: 0 };
  const carve = { live: false, m: 0, gap: 0 };
  let objectiveAt = -1e9, objectiveScan = 0;
  const objectiveSeen = /* @__PURE__ */ new Map();
  const endCarve = () => {
    if (!carve.live) return;
    const m = carve.m;
    carve.live = false;
    carve.m = 0;
    carve.gap = 0;
    state.carve = 0;
    records.submit("carve", m);
    if (m >= RULES.carve.min) bonus("carve", `CARVE ${Math.round(m)} m`, round10(m * 2), { metres: m });
  };
  const endAir = (clean, bailed) => {
    air.active = false;
    session.airs++;
    const t = air.t, h = air.peak, tp = air.trickPoints;
    air.trickPoints = 0;
    if (bailed) return;
    if (!air.spawn) {
      if (air.jet > RULES.flightJet) {
        records.submit("flight", t);
        if (t >= RULES.flightMin) bonus("flight", `FLIGHT ${t.toFixed(1)} s`, round10(t * 40), { time: t, height: h });
      } else {
        records.submit("airTime", t);
        records.submit("airHeight", h);
        const big = RULES.bigAir, huge = RULES.hugeAir;
        if (t >= big.time || h >= big.height) {
          const massive = t >= huge.time || h >= huge.height;
          bonus("bigAir", massive ? "MASSIVE AIR" : "BIG AIR", round10(t * 120 + h * 25), { time: t, height: h, massive });
        }
      }
    }
    if (clean && t > RULES.cleanAir) addFuel(RULES.cleanFuel, "landing");
    if (tp > 0) addFuel(RULES.trickFuel[0] + (RULES.trickFuel[1] - RULES.trickFuel[0]) * clamp015(tp / RULES.trickFuelAt), "trick");
  };
  const changeSeason = (snow, agl) => {
    snowSide = snow;
    state.season = snow ? "snow" : "desert";
    const first = session.seasonChanges === 0;
    session.seasonChanges++;
    const byAir = air.active && !air.crossed && (agl > RULES.crossingHeight || air.peak > RULES.crossingHeight * 1.5);
    emit3("season", { season: state.season, snow, first, air: byAir });
    if (byAir) {
      air.crossed = true;
      session.crossings++;
      bonus("crossing", "CROSSING", 500, { to: state.season, first });
    } else if (first) {
      bonus("seasonChange", "SEASON CHANGE", 250, { to: state.season });
    }
  };
  const scanObjective = (r) => {
    let unlitSnow = 0, unlitDesert = 0;
    for (let i = 0; i < beacons.length; i++) if (!state.beacons[i]) {
      if (beacons[i].snow) unlitSnow++;
      else unlitDesert++;
    }
    const a = rings.state.active, ch = a >= 0 ? rings.state.chains[a] : null;
    const o = pickObjective({
      airborne: !r.grounded,
      jetUsed: session.jetUsed,
      fuel: state.fuel,
      hasRings: rings.state.chains.length > 0,
      ringsSession: session.rings,
      chainLive: !!ch && ch.done > 0 && ch.done < ch.total,
      crossings: session.crossings,
      snowSide: snowSide !== false,
      unlitSnow,
      unlitDesert,
      awake: state.awake,
      laps: session.laps
    });
    if (o.id === state.objectiveId) return;
    if (state.objectiveId && time2 - objectiveAt < RULES.objectiveDwell) return;
    state.objective = o.text;
    state.objectiveId = o.id;
    objectiveAt = time2;
    const seen = objectiveSeen.get(o.id);
    if (seen === void 0 || time2 - seen > RULES.objectiveRepeat) {
      objectiveSeen.set(o.id, time2);
      emit3("objective", { id: o.id, text: o.text });
    }
  };
  function update(frame2) {
    if (!frame2) return state;
    const dt = Math.min(Math.max(frame2.dt || 0, 0), 0.1);
    time2 += dt;
    session.time = time2;
    const jet = frame2.jet || NOJET;
    if (Number.isFinite(jet.fuel)) state.fuel = jet.fuel;
    const r = frame2.rider;
    if (!r || !r.present) {
      have = false;
      return state;
    }
    const p = r.position, up = r.up || UP;
    cur[0] = p[0] + up[0] * RULES.body;
    cur[1] = p[1] + up[1] * RULES.body;
    cur[2] = p[2] + up[2] * RULES.body;
    const thrusting = jet.on || jet.thrust > 0.05;
    if (thrusting) session.jetUsed = true;
    let landed = null, bailed = r.state === "bail", teleported = false;
    const evs = frame2.events || EMPTY;
    for (let i = 0; i < evs.length; i++) {
      const e = evs[i];
      switch (e.type) {
        case "trick":
          session.tricks++;
          pushTrick(e.name || "Trick", e.points || 0, false);
          if (r.grounded) addFuel(RULES.trickFuel[0], "trick");
          else air.trickPoints += e.points || 0;
          break;
        case "combo":
          if (e.dropped) bailed = true;
          else if (e.live) {
            if (combo.count) combo.points = (e.points || 0) + combo.ownPoints;
          } else bank(e.points);
          break;
        case "bail":
          bailed = true;
          session.bails++;
          break;
        case "respawn":
          teleported = true;
          bailed = bailed || combo.simCount > 0;
          break;
        // the sim drops its combo on respawn
        case "land":
          landed = e;
          break;
        case "jump":
          session.jumps++;
          break;
        case "jet":
          if (e.phase === "start") session.jetBurns++;
          break;
        default:
          break;
      }
    }
    let dx = 0, dz = 0;
    if (have) {
      dx = deltaX(cur[0], prev[0]);
      dz = cur[2] - prev[2];
      if (Math.hypot(dx, cur[1] - prev[1], dz) > RULES.teleport) teleported = true;
    }
    const sweep = have && !teleported;
    if (!sweep) {
      carve.live = false;
      carve.m = 0;
      state.carve = 0;
      air.active = false;
    }
    if (bailed && combo.count) {
      const lost = combo.points;
      clearCombo();
      emit3("drop", { points: lost });
    }
    const airborne = !r.grounded;
    let agl = 0;
    if (airborne || air.active) {
      const g = groundAt(p[0], p[2]);
      agl = Math.max(0, p[1] - g);
      state.altitude.y = p[1];
      state.altitude.ground = g;
      state.altitude.agl = agl;
    } else {
      state.altitude.y = p[1];
      state.altitude.ground = p[1];
      state.altitude.agl = 0;
    }
    if (airborne && !air.active) {
      air.active = true;
      air.spawn = !(sweep && prevGrounded);
      air.t = 0;
      air.peak = 0;
      air.jet = 0;
      air.crossed = false;
      air.trickPoints = 0;
    }
    if (air.active) {
      if (airborne) {
        air.t += dt;
        if (agl > air.peak) air.peak = agl;
        if (thrusting) air.jet += dt;
      } else endAir(landed ? landed.clean !== false : true, bailed);
    }
    const w = snowWeight(p[0]);
    if (snowSide === null) {
      snowSide = w >= 0.5;
      state.season = snowSide ? "snow" : "desert";
    } else if (snowSide && w < 0.3) changeSeason(false, agl);
    else if (!snowSide && w > 0.7) changeSeason(true, agl);
    const C = RULES.carve;
    if (r.grounded && !bailed && Math.abs(r.carve || 0) > C.load && r.speed > C.speed) {
      carve.live = true;
      carve.gap = 0;
      carve.m += r.speed * dt;
      state.carve = carve.m;
    } else if (carve.live) {
      carve.gap += dt;
      if (carve.gap > C.grace || !r.grounded || bailed) endCarve();
    }
    if (sweep) {
      session.distance += Math.hypot(dx, dz);
      lapAcc += dx;
      if (Math.abs(lapAcc) >= P) {
        lapAcc -= Math.sign(lapAcc) * P;
        session.laps++;
        const total = records.count("laps");
        bonus("lap", "FULL LAP", 1e3, { count: session.laps, total });
      }
      if (!bailed) records.speed(r.speed || 0, time2);
    }
    rings.update(prev, cur, time2, sweep);
    checkBeacons(p);
    if (combo.count) {
      if (r.grounded && r.state !== "grind") combo.timeLeft -= dt;
      if (combo.timeLeft <= 0) {
        combo.timeLeft = 0;
        if (combo.simCount === 0) bank(0);
        else if ((overdue += dt) > RULES.comboGrace) bank(0);
      }
    }
    if (time2 >= objectiveScan) {
      objectiveScan = time2 + 0.5;
      scanObjective(r);
    }
    records.save(time2, false);
    prev[0] = cur[0];
    prev[1] = cur[1];
    prev[2] = cur[2];
    prevGrounded = r.grounded;
    have = true;
    return state;
  }
  return {
    state,
    on,
    update,
    world,
    rings,
    records,
    /** Force the pending record write (call on pagehide). */
    save() {
      records.save(time2, true);
      saveBeacons();
    },
    /** Wipes persisted progress (beacons and/or records). */
    resetProgress({ beacons: b = true, records: rec = false } = {}) {
      if (b) {
        state.beacons.fill(false);
        state.awake = false;
        records.setCounter("beacons", 0);
        saveBeacons();
        emit3("beaconsReset", {});
      }
      if (rec) {
        records.reset();
        records.save(time2, true);
      }
    }
  };
}

// The visible lobby lives in index.html. Keep its keyboard/gamepad start state here.
var QUALITY = ["LOW", "MEDIUM", "HIGH", "ULTRA"];
function createTitle({ emit: emit3, reduced }) {
  let visible = false, ready = false, leaving = false;
  let onStart, resolve, pollId, finishId;
  function start(source) {
    if (!visible || !ready || leaving) return;
    leaving = true;
    cancelAnimationFrame(pollId);
    emit3("start", { source });
    onStart?.({ source });
    finishId = setTimeout(() => {
      visible = leaving = false;
      resolve?.({ source });
      resolve = null;
    }, reduced ? 250 : 1050);
  }
  function pollPad() {
    pollId = requestAnimationFrame(pollPad);
    const pads = navigator.getGamepads?.() ?? [];
    for (const pad of pads) if (pad?.buttons.some((button) => button.pressed)) {
      start("gamepad");
      break;
    }
  }
  return {
    get visible() { return visible; },
    get ready() { return ready; },
    show({ onStart: callback, loading = false } = {}) {
      cancelAnimationFrame(pollId);
      clearTimeout(finishId);
      onStart = callback;
      visible = true;
      leaving = false;
      ready = !loading;
      pollId = requestAnimationFrame(pollPad);
      return new Promise((done) => { resolve = done; });
    },
    start,
    setLoading(progress) { if (progress >= 1) ready = true; }
  };
}

// src/ui/hud.js
init_space();

var ALT_POINTER = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1,8 L11,2.5 V13.5 Z" fill="currentColor" stroke="#0a0d22" stroke-width="1" stroke-linejoin="round"/></svg>`;
var PIPS = 24;
var LINES = 6;
var TEXT_MS = 90;
var OUT = "cubic-bezier(.16, 1, .3, 1)";
var BACK = "cubic-bezier(.34, 1.56, .64, 1)";
var clamp016 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
var PROMPTS = [
  { id: "fly", key: "SHIFT", label: "Fly", zhLabel: "喷气飞行", limit: 4 },
  { id: "jump", key: "SPACE", label: "Jump", zhLabel: "跳跃", limit: 4 },
  { id: "respawn", key: "R", label: "Reset", zhLabel: "复位", limit: 3 },
  // flight keys, taught the first few times he is flying (they were a line on the title that nobody could read)
  { id: "up", key: "SPACE", label: "Up", zhLabel: "拉升", limit: 3 },
  { id: "down", key: "Q", label: "Down", zhLabel: "俯冲", limit: 3 }
];
var FLIGHT_KEYS = /* @__PURE__ */ new Set(["up", "down"]);
function createHud({ root, game, prefs, reduced }) {
  const el = document.createElement("div");
  el.className = "fb-hud";
  el.innerHTML = `
<div class="fb-objective" data-r="objective"><i></i><span data-r="objectiveText"></span><i></i></div>
<div class="fb-toasts" data-r="toasts"></div>
<div class="fb-combo" data-r="combo">
  <div class="fb-combo-lines" data-r="comboLines"></div>
  <div class="fb-combo-total"><span class="fb-combo-pts" data-r="comboPts">0</span><span class="fb-combo-mult" data-r="comboMult">x1</span></div>
  <div class="fb-combo-timer"><i data-r="comboTimer"></i></div>
</div>
<div class="fb-fly" data-r="fly"></div>
<div class="fb-alt" data-r="alt">
  <div class="fb-alt-ticks"></div><div class="fb-alt-fade"></div><div class="fb-alt-line"></div>
  <div class="fb-alt-ground" data-r="altGround"></div>
  <div class="fb-alt-mark fb-alt-axis"><span data-r="altAxis">${fbT("顶空", "AXIS")}</span><i></i></div>
  <div class="fb-alt-mark fb-alt-gnd"><span data-r="altGnd">${fbT("雪面", "SHELL")}</span><i></i></div>
  <div class="fb-alt-me" data-r="altMe">${ALT_POINTER}<div class="fb-alt-val"><span data-r="altVal">0</span><small>M</small></div></div>
</div>
<div class="fb-prompts">${PROMPTS.map((p) => `<div class="fb-prompt" data-prompt="${p.id}"><span class="fb-key">${p.key}</span><span>${fbT(p.zhLabel, p.label)}</span></div>`).join("")}</div>
<div class="fb-heat" data-r="heat">
  <div class="fb-pips" data-r="pips"><span class="fb-label fb-pips-l">${fbT("环链", "Chain")}</span>${'<i class="fb-pip"></i>'.repeat(PIPS)}<span class="fb-pips-n" data-r="pipsN"></span></div>
</div>`;
  root.appendChild(el);
  const ref = {};
  el.querySelectorAll("[data-r]").forEach((n) => {
    ref[n.dataset.r] = n;
  });
  const pips = [...el.querySelectorAll(".fb-pip")];
  const pipsL = el.querySelector(".fb-pips-l");
  let pipLabel = fbT("环链", "Chain");
  const prompts = PROMPTS.map((p) => ({ ...p, el: el.querySelector(`[data-prompt="${p.id}"]`), on: false, since: 0, coolUntil: 0, anim: null }));
  const lines = [];
  for (let i = 0; i < LINES; i++) {
    const n = document.createElement("div");
    n.className = "fb-trick";
    n.innerHTML = '<div class="fb-trick-in"><span class="n"></span><span class="p"></span></div>';
    ref.comboLines.appendChild(n);
    lines.push({ el: n, inner: n.firstChild, name: n.querySelector(".n"), pts: n.querySelector(".p"), slot: -1 });
  }
  let lineOrder = [];
  const last = { altY: -1, altG: -1, altTxt: "", timer: -1 };
  const flags = { alt: false, combo: false, pips: false };
  let textAt = 0, slowAt = 0;
  let airSince = 0, groundSince = 0, wasGrounded = true, idleSince = 0, bailUntil = 0, pipsHideAt = 0, objectiveHideAt = 0, objectiveAnim = null;
  let pipChain = -1, hudOn = false;
  const toggle2 = (node, cls, key2, v) => {
    if (flags[key2] !== v) {
      flags[key2] = v;
      node.classList.toggle(cls, v);
    }
  };
  const syncPips = (chain) => {
    const st = game.state.rings;
    if (chain < 0 || !st.chains[chain]) {
      pipChain = -1;
      return;
    }
    pipChain = chain;
    const c = st.chains[chain];
    const n = Math.min(c.total, PIPS);
    for (let i = 0; i < PIPS; i++) {
      const p = pips[i];
      p.classList.toggle("is-used", i < n);
      p.classList.toggle("is-got", i < c.done);
      p.classList.toggle("is-next", i === c.done && c.done < c.total);
    }
    ref.pips.classList.toggle("is-many", n > 14);
    ref.pipsN.textContent = `${c.done}/${c.total}`;
    const label2 = c.name || fbT("环链", "Chain");
    if (label2 !== pipLabel) {
      pipLabel = label2;
      pipsL.textContent = label2;
    }
  };
  const layoutLines = () => {
    for (let k = 0; k < lineOrder.length; k++) {
      const ln = lineOrder[k];
      ln.slot = k;
      ln.el.style.transform = `translateY(${-k * 1.62}em)`;
      ln.el.style.opacity = k >= LINES - 1 ? "0" : String(1 - k * 0.19);
    }
  };
  const clearLines = () => {
    for (const ln of lineOrder) {
      ln.el.style.opacity = "0";
      ln.el.style.transform = `translateY(${-(ln.slot + 1) * 1.62}em)`;
      ln.slot = -1;
    }
    lineOrder = [];
  };
  const setComboText = () => {
    const c = game.state.combo;
    ref.comboPts.textContent = thousands(c.points);
    ref.comboMult.textContent = `x${c.count}`;
    ref.comboMult.style.opacity = c.count > 1 ? "1" : "0";
  };
  const api = {
    el,
    ref,
    get on() {
      return hudOn;
    },
    show(on = true) {
      if (on === hudOn) return;
      hudOn = on;
      el.classList.toggle("is-on", on);
    },
    onTrick(t) {
      let ln = lines.find((l) => l.slot < 0);
      if (!ln) ln = lineOrder.pop();
      else lineOrder = lineOrder.filter((l) => l !== ln);
      ln.name.textContent = t.name;
      ln.pts.textContent = `+${thousands(t.points)}`;
      ln.el.classList.toggle("is-own", !!t.own);
      lineOrder.unshift(ln);
      ln.el.style.transition = "none";
      ln.el.style.transform = "translateY(0)";
      ln.el.style.opacity = "1";
      layoutLines();
      requestAnimationFrame(() => {
        ln.el.style.transition = "";
      });
      if (!reduced) ln.inner.animate([{ transform: "translateX(2.2em) skewX(-14deg)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 380, easing: OUT });
      setComboText();
      if (!flags.combo) {
        flags.combo = true;
        ref.combo.classList.remove("is-lost");
        ref.combo.animate([{ opacity: 0, transform: "translateX(1.5em)" }, { opacity: 1, transform: "none" }], { duration: 300, easing: OUT, fill: "forwards" });
      }
      if (!reduced) {
        ref.comboPts.animate([{ transform: "scale(1.22)" }, { transform: "scale(1)" }], { duration: 320, easing: BACK });
        ref.comboMult.animate([{ transform: "skewX(-12deg) scale(1.5)" }, { transform: "skewX(-12deg) scale(1)" }], { duration: 380, easing: BACK });
      }
    },
    onBank(b) {
      flags.combo = false;
      clearLines();
      ref.combo.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: "forwards" });
      ref.fly.textContent = `+${thousands(b.points)}`;
      if (reduced) {
        ref.fly.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 600 });
        return;
      }
      ref.fly.animate([
        { transform: "translateY(0) scale(1.18)", opacity: 1, offset: 0 },
        { transform: "translateY(-.25em) scale(1)", opacity: 1, offset: 0.3 },
        { transform: "translateY(-5.6em) scale(.55)", opacity: 0.9, offset: 0.94 },
        { transform: "translateY(-5.9em) scale(.5)", opacity: 0, offset: 1 }
      ], { duration: 460, easing: "cubic-bezier(.5, 0, .3, 1)" });
    },
    onDrop() {
      if (!flags.combo) return;
      flags.combo = false;
      clearLines();
      ref.combo.classList.add("is-lost");
      ref.combo.animate(reduced ? [{ opacity: 1 }, { opacity: 0 }] : [
        { transform: "translateX(0)", opacity: 1 },
        { transform: "translateX(-.5em)", opacity: 1 },
        { transform: "translateX(.4em)", opacity: 1 },
        { transform: "translateX(-.2em) translateY(.2em)", opacity: 0.9 },
        { transform: "translateY(2.4em) rotate(4deg)", opacity: 0 }
      ], { duration: 620, easing: "ease-in", fill: "forwards" });
    },
    onRing(r) {
      syncPips(r.chain);
      pipsHideAt = 0;
      if (!flags.pips) {
        flags.pips = true;
        ref.pips.classList.add("is-on");
      }
      const p = pips[Math.min(r.done, PIPS) - 1];
      if (p && !reduced) p.animate([{ transform: "scale(2.3)" }, { transform: "scale(1)" }], { duration: 420, easing: BACK });
    },
    onChain(c, now) {
      if (!reduced) pips.forEach((p, i) => {
        if (i < Math.min(c.total, PIPS)) p.animate([{ transform: "scale(1)" }, { transform: "scale(1.9) translateY(-.3em)" }, { transform: "scale(1)" }], { duration: 520, delay: i * 38, easing: OUT });
      });
      pipsHideAt = now + 2600;
    },
    onRingsReset(e) {
      if (e.chain === pipChain) {
        pipsHideAt = 1;
      }
    },
    onNext() {
      const a = game.state.rings.active;
      if (a !== pipChain && a >= 0 && game.state.rings.chains[a].done > 0) syncPips(a);
    },
    onObjective(o, now) {
      ref.objectiveText.textContent = o.text;
      if (objectiveAnim) objectiveAnim.cancel();
      objectiveAnim = ref.objective.animate([{ opacity: 0, transform: reduced ? "none" : "translateY(-.5em)" }, { opacity: 1, transform: "none" }], { duration: 500, easing: OUT, fill: "forwards" });
      objectiveHideAt = now + 5200;
    },
    // ---- per frame --------------------------------------------------------------------
    update(frame2, now) {
      const st = game.state, r = frame2.rider, jet = frame2.jet;
      if (!r || !r.present) return;
      const doText = now - textAt >= TEXT_MS, doSlow = now - slowAt >= 200;
      if (doText) textAt = now;
      if (doSlow) slowAt = now;
      const evs = frame2.events;
      if (evs && evs.length) for (let i = 0; i < evs.length; i++) {
        const e = evs[i];
        if (e.type === "jet" && e.phase === "start") prefs.use("fly");
        else if (e.type === "jump") prefs.use("jump");
        else if (e.type === "respawn") prefs.use("respawn");
        else if (e.type === "bail") bailUntil = now + 5e3;
      }
      const fuel = clamp016(jet ? jet.fuel : st.fuel), thrust = !!(jet && (jet.on || jet.thrust > 0.05));
      if (r.grounded) {
        if (!wasGrounded) groundSince = now;
        airSince = 0;
      } else if (wasGrounded || !airSince) airSince = now;
      wasGrounded = r.grounded;
      const agl = st.altitude.agl;
      const wantAlt = !r.grounded ? r.state === "fly" || thrust || agl > 12 || flags.alt && agl > 2 : flags.alt && now - groundSince < 700;
      toggle2(ref.alt, "is-on", "alt", wantAlt);
      if (flags.alt) {
        const ay = clamp016(1 - r.position[1] / R) * 100;
        if (Math.abs(ay - last.altY) > 0.12) {
          last.altY = ay;
          ref.altMe.style.transform = `translateY(${ay.toFixed(2)}%)`;
        }
        const g = clamp016(st.altitude.ground / R);
        if (Math.abs(g - last.altG) > 4e-3) {
          last.altG = g;
          ref.altGround.style.transform = `scaleY(${g.toFixed(3)})`;
        }
        if (doText) {
          const t = String(Math.round(agl));
          if (t !== last.altTxt) {
            last.altTxt = t;
            ref.altVal.textContent = t;
          }
        }
      }
      if (flags.combo) {
        const c = st.combo, tl = clamp016(c.timeLeft / c.window);
        if (Math.abs(tl - last.timer) > 4e-3) {
          last.timer = tl;
          ref.comboTimer.style.transform = `scaleX(${tl.toFixed(3)})`;
        }
      }
      if (doSlow) api.slow(frame2, now, fuel, thrust, agl);
    },
    /** 5 Hz housekeeping: pips visibility, objective timeout, key prompts. */
    slow(frame2, now, fuel, thrust, agl) {
      const st = game.state, r = frame2.rider;
      const a = st.rings.active;
      if (pipsHideAt && now >= pipsHideAt) {
        pipsHideAt = 0;
        flags.pips = false;
        ref.pips.classList.remove("is-on");
        pipChain = -1;
      } else if (!pipsHideAt && a >= 0) {
        const c = st.rings.chains[a], nr = st.rings.nextRing;
        const near = nr && Math.hypot(deltaX(nr.x, r.position[0]), nr.z - r.position[2]) < 70;
        const want = c.done > 0 || near;
        if (want && (a !== pipChain || !flags.pips)) syncPips(a);
        if (want !== flags.pips) {
          flags.pips = want;
          ref.pips.classList.toggle("is-on", want);
        }
      } else if (!pipsHideAt && a < 0 && flags.pips) {
        flags.pips = false;
        ref.pips.classList.remove("is-on");
      }
      if (objectiveHideAt && now >= objectiveHideAt) {
        objectiveHideAt = 0;
        if (objectiveAnim) objectiveAnim.cancel();
        objectiveAnim = ref.objective.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 700, fill: "forwards" });
      }
      if (r.grounded && r.speed < 0.7) {
        if (!idleSince) idleSince = now;
      } else idleSince = 0;
      for (const p of prompts) {
        let want = false;
        if (prefs.uses(p.id) < p.limit && now >= p.coolUntil) {
          if (p.id === "fly") want = !r.grounded && agl > 5 && fuel > 0.25 && !thrust;
          else if (p.id === "jump") want = r.grounded && r.speed > 9 && st.session.time > 6 && st.session.jumps === 0;
          else if (FLIGHT_KEYS.has(p.id)) want = !!(frame2.jet && frame2.jet.flying) && !r.grounded;
          else want = now < bailUntil || idleSince && now - idleSince > 5e3;
        }
        if (want && p.on && now - p.since > 7e3) {
          want = false;
          p.coolUntil = now + 2e4;
        }
        if (want === p.on) continue;
        if (!want && FLIGHT_KEYS.has(p.id)) prefs.use(p.id);
        p.on = want;
        p.since = now;
        const big = p.id === "fly" && prefs.uses("fly") === 0;
        p.el.classList.toggle("is-big", big);
        p.el.firstChild.textContent = p.key;
        p.el.lastChild.textContent = big ? fbT("按住飞行", "Hold to fly") : fbT(p.zhLabel, p.label);
        if (p.anim) p.anim.cancel();
        if (want) {
          p.el.classList.add("is-used");
          p.anim = p.el.animate([{ opacity: 0, transform: reduced ? "none" : "translateY(.7em) scale(.94)" }, { opacity: 1, transform: "none" }], { duration: 380, easing: BACK, fill: "forwards" });
        } else {
          const node = p.el;
          p.anim = node.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 300, fill: "forwards" });
          p.anim.onfinish = () => {
            if (!p.on) node.classList.remove("is-used");
          };
        }
      }
    },
    syncLocale() {
      if (ref.altAxis) ref.altAxis.textContent = fbT("顶空", "AXIS");
      if (ref.altGnd) ref.altGnd.textContent = fbT("雪面", "SHELL");
      if (pipChain < 0 && pipsL) {
        pipLabel = fbT("环链", "Chain");
        pipsL.textContent = pipLabel;
      }
      for (const p of prompts) {
        const big = p.id === "fly" && prefs.uses("fly") === 0;
        p.el.lastChild.textContent = big ? fbT("按住飞行", "Hold to fly") : fbT(p.zhLabel, p.label);
      }
    }
  };
  return api;
}

// src/ui/moments.js
var ICE3 = "#7fe9ff";
var EMBER4 = "#ff8a3c";
var ICE_HI = "#bff3ff";
var EMBER_HI = "#ffc27a";
var OUT2 = "cubic-bezier(.16, 1, .3, 1)";
var BACK2 = "cubic-bezier(.34, 1.56, .64, 1)";
var TOASTS = 2;
var TOAST_MS = 3800;
var STALE_MS = 6e3;
var clamp017 = (v) => v < 0 ? 0 : v > 1 ? 1 : v;
var esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
var mix2 = (a, b, t) => {
  const pa = parseInt(a.slice(1), 16), pb = parseInt(b.slice(1), 16);
  const ch = (s) => Math.round((pa >> s & 255) + ((pb >> s & 255) - (pa >> s & 255)) * t);
  return `rgb(${ch(16)},${ch(8)},${ch(0)})`;
};
function streakTexture() {
  const c = document.createElement("canvas");
  c.width = 640;
  c.height = 400;
  const g = c.getContext("2d");
  let seed = 7;
  const rnd2 = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  const cx = 320, cy = 208;
  for (let i = 0; i < 150; i++) {
    const a = rnd2() * Math.PI * 2, r0 = 150 + rnd2() * 150, len2 = 40 + rnd2() * 130;
    const x0 = cx + Math.cos(a) * r0 * 1.25, y0 = cy + Math.sin(a) * r0 * 0.8;
    const x1 = cx + Math.cos(a) * (r0 + len2) * 1.25, y1 = cy + Math.sin(a) * (r0 + len2) * 0.8;
    const dark = i % 3 === 0;
    const gr = g.createLinearGradient(x0, y0, x1, y1);
    gr.addColorStop(0, dark ? "rgba(10,13,34,0)" : "rgba(255,255,255,0)");
    gr.addColorStop(0.6, dark ? "rgba(30,40,90,.26)" : `rgba(255,255,255,${0.35 + rnd2() * 0.5})`);
    gr.addColorStop(1, dark ? "rgba(10,13,34,0)" : "rgba(255,255,255,0)");
    g.strokeStyle = gr;
    g.lineWidth = 0.6 + rnd2() * 1.6;
    g.beginPath();
    g.moveTo(x0, y0);
    g.lineTo(x1, y1);
    g.stroke();
  }
  return c.toDataURL("image/png");
}
function createMoments2({ root, hudEl, toastsEl, game, reduced }) {
  const layer = (cls) => {
    const d = document.createElement("div");
    d.className = `fb-layer ${cls}`;
    root.insertBefore(d, hudEl);
    return d;
  };
  const streaks = layer("fb-streaks");
  if (!reduced) {
    const url = streakTexture();
    streaks.innerHTML = `<i style="background-image:url(${url})"></i><i style="background-image:url(${url});rotate:180deg"></i>`;
  }
  const tintIce = layer("fb-tint is-ice"), tintEmber = layer("fb-tint is-ember");
  const wash = layer("fb-wash"), flash = layer("fb-flash"), warn2 = layer("fb-heatwarn");
  const callout = document.createElement("div");
  callout.className = "fb-callout";
  callout.innerHTML = '<div class="fb-callout-kicker"></div><div class="fb-callout-main"><i class="l"></i><div class="fb-callout-word"></div><i class="r"></i></div><div class="fb-callout-sub"></div>';
  root.appendChild(callout);
  const cKicker = callout.children[0], cMain = callout.children[1], cSub = callout.children[2];
  const cWord = cMain.children[1], cL = cMain.children[0], cR = cMain.children[2];
  const toasts = [];
  for (let i = 0; i < TOASTS; i++) {
    const n = document.createElement("div");
    n.className = "fb-toast";
    n.innerHTML = '<div class="k"></div><div class="t"><span class="l"></span><span class="v"></span></div><div class="s"></div>';
    toastsEl.appendChild(n);
    toasts.push({ el: n, k: n.children[0], l: n.querySelector(".l"), v: n.querySelector(".v"), s: n.children[2], until: 0, slot: -1 });
  }
  const queue = [];
  const toastQueue = [];
  let active = null, activeUntil = 0, exitAt = 0, anims = [];
  let streakShown = -1, warnShown = -1, pendingRecords = [];
  const showCallout = (c, now) => {
    active = c;
    const dur = c.dur || 1900;
    activeUntil = now + dur;
    exitAt = now + dur - 380;
    anims.forEach((a) => a.cancel());
    anims = [];
    const c1 = c.c1 || ICE3, c2 = c.c2 || c1;
    callout.style.setProperty("--c1", c1);
    callout.style.setProperty("--c2", c2);
    callout.style.setProperty("--k1", c.l1 || "#fff");
    callout.classList.toggle("is-wide", c.word.length > 10);
    cKicker.textContent = c.kicker || "";
    cSub.innerHTML = c.sub || "";
    const n = c.word.length;
    let html = "";
    for (let i = 0; i < n; i++) {
      const col2 = mix2(c.l1 || ICE_HI, c.l2 || c.l1 || ICE_HI, n > 1 ? i / (n - 1) : 0);
      html += `<b style="--cl:${col2}">${c.word[i] === " " ? "&nbsp;" : esc(c.word[i])}</b>`;
    }
    cWord.innerHTML = html;
    if (reduced) {
      anims.push(callout.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, fill: "forwards" }));
      return;
    }
    anims.push(callout.animate([{ opacity: 0, transform: "none" }, { opacity: 1, transform: "none" }], { duration: 110, fill: "forwards" }));
    const letters = cWord.children, step2 = Math.min(34, 300 / n);
    for (let i = 0; i < n; i++) {
      anims.push(letters[i].animate(
        [{ transform: "translateY(-.42em) scale(1.25)", opacity: 0 }, { transform: "translateY(.03em) scale(.985)", opacity: 1, offset: 0.62 }, { transform: "none", opacity: 1 }],
        { duration: 430, delay: i * step2, easing: "cubic-bezier(.2, .9, .3, 1)", fill: "backwards" }
      ));
    }
    anims.push(cWord.animate([{ transform: "scale(1.1)" }, { transform: "scale(1)" }], { duration: 700, easing: OUT2 }));
    anims.push(cL.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], { duration: 620, delay: 120, easing: OUT2, fill: "backwards" }));
    anims.push(cR.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], { duration: 620, delay: 120, easing: OUT2, fill: "backwards" }));
    anims.push(cKicker.animate([{ transform: "translateY(.6em)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 420, delay: 160, easing: BACK2, fill: "backwards" }));
    anims.push(cSub.animate([{ transform: "translateY(-.5em)", opacity: 0 }, { transform: "none", opacity: 1 }], { duration: 460, delay: 260, easing: OUT2, fill: "backwards" }));
  };
  const hideCallout = () => {
    exitAt = 0;
    anims.push(callout.animate(reduced ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 1, transform: "none" }, { opacity: 0, transform: "translateY(-.9em) scale(1.03)" }], { duration: 360, easing: "cubic-bezier(.5, 0, .9, .5)", fill: "forwards" }));
  };
  const layoutToasts = () => {
    const live = toasts.filter((t) => t.slot >= 0).sort((a, b) => a.slot - b.slot);
    live.forEach((t, k) => {
      t.slot = k;
      t.el.style.transform = `translateY(${k * 5.9}em)`;
    });
  };
  const showToast = (t, now) => {
    const node = toasts.find((n) => n.slot < 0);
    if (!node) return false;
    node.k.textContent = t.kicker;
    node.l.textContent = t.label;
    node.v.textContent = t.value;
    node.s.textContent = t.sub || "";
    node.slot = 1 + Math.max(-1, ...toasts.map((n) => n.slot));
    node.until = now + TOAST_MS;
    node.el.style.transition = "none";
    layoutToasts();
    requestAnimationFrame(() => {
      node.el.style.transition = "";
    });
    node.el.animate(reduced ? [{ opacity: 0 }, { opacity: 1 }] : [{ opacity: 0, translate: "-2.5em 0" }, { opacity: 1, translate: "0 0" }], { duration: 520, easing: OUT2, fill: "forwards" });
    if (!reduced) node.v.animate([{ transform: "scale(1.3)", transformOrigin: "0 80%" }, { transform: "scale(1)", transformOrigin: "0 80%" }], { duration: 520, delay: 120, easing: BACK2, fill: "backwards" });
    return true;
  };
  const api = {
    /** Queue a big callout: { word, kicker, sub, c1, c2, l1, l2, dur, priority }. */
    callout(c, now = performance.now()) {
      c.at = now;
      if (c.priority) queue.unshift(c);
      else queue.push(c);
      if (queue.length > 4) queue.splice(1, queue.length - 4);
    },
    /** Queue a toast: { kicker, label, value, sub }. */
    toast(t) {
      toastQueue.push(t);
      if (toastQueue.length > 5) toastQueue.shift();
    },
    onRecord(r) {
      pendingRecords.push(r);
    },
    /** A sweep of the new season's colour across the screen. */
    seasonWash(toSnow) {
      root.classList.toggle("is-desert", !toSnow);
      const tint = toSnow ? tintIce : tintEmber;
      tint.animate([{ opacity: 0 }, { opacity: 0.85, offset: 0.25 }, { opacity: 0 }], { duration: 2200, easing: "ease-out" });
      if (reduced) return;
      wash.classList.toggle("is-ember", !toSnow);
      wash.animate([{ opacity: 0, transform: `translateX(${toSnow ? 28 : -28}%)` }, { opacity: 0.9, offset: 0.4 }, { opacity: 0, transform: `translateX(${toSnow ? -28 : 28}%)` }], { duration: 1500, easing: "cubic-bezier(.3, 0, .3, 1)" });
    },
    setSeason(snow) {
      root.classList.toggle("is-desert", !snow);
    },
    landing(impact) {
      const k = clamp017((impact - 3) / 14);
      if (k <= 0.02) return;
      flash.animate([{ opacity: 0.2 + k * 0.55 }, { opacity: 0 }], { duration: 260 + k * 260, easing: "ease-out" });
      if (!reduced && k > 0.25) hudEl.animate([{ transform: `translateY(${(k * 0.7).toFixed(2)}em)` }, { transform: "none" }], { duration: 520, easing: BACK2 });
    },
    clear() {
      queue.length = 0;
      toastQueue.length = 0;
      pendingRecords.length = 0;
      anims.forEach((a) => a.cancel());
      anims = [];
      active = null;
      activeUntil = 0;
      exitAt = 0;
      toasts.forEach((t) => {
        t.slot = -1;
        t.exiting = false;
        t.el.getAnimations().forEach((a) => a.cancel());
      });
    },
    update(frame2, now) {
      if (active) {
        if (exitAt && now >= exitAt) hideCallout();
        if (now >= activeUntil) active = null;
      }
      if (!active && queue.length) {
        let c = queue.shift();
        while (c && now - c.at > STALE_MS && !c.keep) c = queue.shift();
        if (c) showCallout(c, now);
      }
      if (pendingRecords.length) {
        const h = pendingRecords.find((r4) => r4.key === "airHeight"), t = pendingRecords.find((r4) => r4.key === "airTime");
        for (const r4 of pendingRecords) {
          if (r4 === t && h) continue;
          let sub3 = r4.previousText
            ? fbT(`原纪录 ${r4.previousText}`, `was ${r4.previousText}`)
            : fbT("首次上榜", "first one on the board");
          if (r4 === h && t) sub3 = fbT(`滞空 ${t.text}  /  ${sub3}`, `${t.text} hang  /  ${sub3}`);
          api.toast({
            kicker: fbT("新纪录", "NEW RECORD"),
            label: fbIsZh() ? (RECORD_ZH_LABELS[r4.key] || r4.label) : r4.label,
            value: r4.text,
            sub: sub3
          });
        }
        pendingRecords.length = 0;
      }
      for (const t of toasts) {
        if (t.slot >= 0 && !t.exiting && now >= t.until) {
          t.exiting = true;
          t.el.animate(reduced ? [{ opacity: 1 }, { opacity: 0 }] : [{ opacity: 1, translate: "0 0" }, { opacity: 0, translate: "-1.5em 0" }], { duration: 300, easing: "ease-in", fill: "forwards" }).onfinish = () => {
            t.exiting = false;
            t.slot = -1;
            layoutToasts();
          };
        }
      }
      while (toastQueue.length && showToast(toastQueue[0], now)) toastQueue.shift();
      const r = frame2.rider;
      if (!r || !r.present) return;
      if (!reduced) {
        const jet = frame2.jet, s = Math.round(clamp017((r.speed - 19) / 17) * 0.8 * 25 + (jet && jet.on ? 4 : 0)) / 25;
        if (s !== streakShown) {
          streakShown = s;
          streaks.style.opacity = String(Math.min(1, s));
        }
      }
      const fuel = frame2.jet ? frame2.jet.fuel : 1;
      const w = !r.grounded && game.state.altitude.agl > 8 ? Math.round(clamp017((0.2 - fuel) / 0.2) * 10) / 10 : 0;
      if (w !== warnShown) {
        warnShown = w;
        warn2.style.opacity = String(w);
      }
      const evs = frame2.events;
      if (evs && evs.length) {
        for (let i = 0; i < evs.length; i++) if (evs[i].type === "land") api.landing(evs[i].impact || 0);
      }
    }
  };
  const seasonCol = (snow) => snow ? { c: ICE3, hi: ICE_HI } : { c: EMBER4, hi: EMBER_HI };
  game.on("bonus", (b) => {
    const now = performance.now(), here = seasonCol(game.state.season === "snow");
    if (b.kind === "bigAir") {
      const airWord = b.massive ? fbT("超级腾空", "MASSIVE AIR") : fbT("高空飞跃", "BIG AIR");
      api.callout({ word: airWord, kicker: `+${thousands(b.points)}`, sub: `${b.time.toFixed(1)} s <em>/</em> ${Math.round(b.height)} m`, c1: here.c, l1: here.hi, dur: b.massive ? 2300 : 1900 }, now);
    } else if (b.kind === "crossing" || b.kind === "seasonChange") {
      api.toast({
        kicker: fbT("地形探索", "TERRAIN"),
        label: b.to === "snow" ? fbT("雪地", "SNOW") : fbT("沙坡", "DESERT"),
        value: `+${thousands(b.points)}`
      });
    } else if (b.kind === "lap") {
      api.callout({
        word: fbT("环谷一周", "FULL LAP"),
        kicker: `+${thousands(b.points)}`,
        sub: fbT(`1024 m <em>/</em> 第 ${b.total} 圈`, `1024 m <em>/</em> lap ${b.total}`),
        c1: ICE3, c2: EMBER4, l1: ICE_HI, l2: EMBER_HI, dur: 2200
      }, now);
    }
  });
  game.on("chain", (c) => api.callout({
    word: fbT("环链全通", "CHAIN COMPLETE"),
    kicker: c.name ? `${c.name}  +${thousands(c.points)}` : `+${thousands(c.points)}`,
    sub: fbT(`${c.total} 光环 <em>/</em> 燃料补满`, `${c.total} rings <em>/</em> heat full`),
    c1: ICE3, l1: ICE_HI, dur: 2100
  }));
  game.on("beacon", (b) => {
    const col2 = seasonCol(b.season === "snow");
    const seasonName = b.season === "snow" ? fbT("雪域", "snow") : fbT("沙谷", "desert");
    api.callout({
      word: fbT("路标点亮", "BEACON LIT"),
      kicker: b.name ? `${b.name}  ${b.lit} / ${b.total}` : `${b.lit} / ${b.total}`,
      sub: fbT(`<em>${seasonName}</em>铭记此行`, `The <em>${seasonName}</em> remembers`),
      c1: col2.c, l1: col2.hi, dur: 2300, priority: true, keep: true
    });
  });
  game.on("allBeacons", () => api.callout({
    word: fbT("全路标点亮", "ALL BEACONS LIT"),
    kicker: fbT("山谷共鸣", "The drum wakes"),
    sub: fbT("一谷双季 <em>/</em> 尽在足下", "One world <em>/</em> two seasons <em>/</em> yours"),
    c1: ICE3, c2: EMBER4, l1: ICE_HI, l2: EMBER_HI, dur: 4200, keep: true
  }));
  game.on("record", (r) => api.onRecord(r));
  game.on("season", (s) => api.seasonWash(s.snow));
  return api;
}

// src/ui/index.js
var PREFS_KEY = "frostburn.ui";
var escGuardCleanup = null;
function installEscapeGuard(target = window) {
  if (escGuardCleanup) return escGuardCleanup;
  const eat = (ev) => {
    if (ev.code === "Escape") {
      if (ev.type === "keydown" && !ev.repeat && !ev.altKey && !ev.ctrlKey && !ev.metaKey) {
        target.dispatchEvent(new Event("fb:escape", { cancelable: true }));
      }
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  };
  target.addEventListener("keydown", eat, true);
  target.addEventListener("keyup", eat, true);
  escGuardCleanup = () => {
    target.removeEventListener("keydown", eat, true);
    target.removeEventListener("keyup", eat, true);
    escGuardCleanup = null;
  };
  return escGuardCleanup;
}
function createPrefs(storage2) {
  let data = { uses: {}, quality: 2, muted: false };
  try {
    Object.assign(data, JSON.parse(storage2 && storage2.getItem(PREFS_KEY) || "{}"));
  } catch {
  }
  if (!data.uses || typeof data.uses !== "object") data.uses = {};
  const save = () => {
    try {
      if (storage2) storage2.setItem(PREFS_KEY, JSON.stringify(data));
    } catch {
    }
  };
  return {
    data,
    save,
    uses: (id) => data.uses[id] || 0,
    use(id) {
      data.uses[id] = (data.uses[id] || 0) + 1;
      if (data.uses[id] <= 8) save();
    }
  };
}
function initUI({ root, game, sim, prefs, host: host2 } = {}) {
  if (!root) {
    root = document.createElement("div");
    root.id = "fb-ui";
    document.body.appendChild(root);
  }
  root.classList.add("fb-ui");
  const reduced = !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  const { on, emit: emit3 } = createEmitter();
  const hud = createHud({ root, game, prefs, reduced });
  const moments = createMoments2({ root, hudEl: hud.el, toastsEl: hud.ref.toasts, game, reduced });
  const title = createTitle({ emit: emit3, reduced });
  moments.setSeason(game.state.season !== "desert");
  let hudWanted = true;
  const perf = { frames: 0, total: 0, max: 0, avg: 0 };
  const now = () => performance.now();
  game.on("trick", (t) => hud.onTrick(t));
  game.on("bank", hud.onBank);
  game.on("drop", () => hud.onDrop());
  game.on("ring", hud.onRing);
  game.on("chain", (c) => hud.onChain(c, now()));
  game.on("ringsReset", (e) => hud.onRingsReset(e));
  game.on("next", () => hud.onNext());
  game.on("objective", (o) => hud.onObjective(o, now()));
  function act(what) {
    if (what === "fullscreen") {
      if (host2?.fullscreen?.()) return;
      const d = document, de = d.documentElement, isOn = !!(d.fullscreenElement || d.webkitFullscreenElement);
      try {
        if (isOn) (d.exitFullscreen || d.webkitExitFullscreen)?.call(d);
        else {
          const p = (de.requestFullscreen || de.webkitRequestFullscreen)?.call(de, { navigationUI: "hide" });
          p?.catch?.(() => {
          });
        }
      } catch {
      }
      emit3("fullscreen", { on: !isOn });
    } else if (what === "mute") {
      prefs.data.muted = !prefs.data.muted;
      prefs.save();
      emit3("mute", { muted: prefs.data.muted });
    } else if (what === "quality") {
      prefs.data.quality = (prefs.data.quality + 1) % QUALITY.length;
      prefs.save();
      emit3("quality", { level: prefs.data.quality, name: QUALITY[prefs.data.quality] });
    }
  }
  const onKey = (ev) => {
    if (ev.code === "Escape" || ev.repeat || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.code === "KeyF") act("fullscreen");
    else if (ev.code === "KeyM") act("mute");
    else if (ev.code === "KeyQ" && title.visible) act("quality");
    else if (ev.code === "KeyR" && !title.visible && sim && sim.respawn) {
      sim.respawn();
      emit3("respawn", {});
    }
  };
  const removeEscGuard = installEscapeGuard(window);
  window.addEventListener("keydown", onKey, true);
  const onLocaleMsg = (ev) => {
    const data = ev.data;
    if (!data || data.type !== "pressmake:set-locale" || typeof data.locale !== "string") return;
    const next = fbNormalizeLocale(data.locale);
    if (!next) return;
    window.__PRESSMAKE_ACTIVE_LOCALE__ = next;
    window.__PRESSMAKE_LOCALE__ = next;
    hud.syncLocale?.();
  };
  window.addEventListener("message", onLocaleMsg);
  const ui = {
    root,
    on,
    perf,
    /** Per frame. Cheap: transforms and opacities, throttled text, no layout reads. */
    update(frame2) {
      const t0 = performance.now();
      if (frame2 && frame2.rider && frame2.rider.present) {
        if (!hud.on && hudWanted && !title.visible) hud.show(true);
        hud.update(frame2, t0);
        moments.update(frame2, t0);
      } else if (frame2) moments.update(frame2, t0);
      const d = performance.now() - t0;
      perf.frames++;
      perf.total += d;
      if (d > perf.max) perf.max = d;
      perf.avg = perf.total / perf.frames;
    },
    act,
    startTitle() { title.start("host"); },
    /** Title screen. Resolves (and calls onStart) on the start gesture: any key, click, gamepad. */
    showTitle({ onStart, loading: loading2 = false } = {}) {
      hud.show(false);
      return title.show({
        loading: loading2,
        onStart: (info) => {
          if (hudWanted) setTimeout(() => hud.show(true), 650);
          if (onStart) onStart(info);
        }
      });
    },
    /** Boot progress 0..1 with a label; 1 dissolves the loading backdrop into the scene. */
    setLoading(p, label2) {
      title.setLoading(p, label2);
    },
    setQuality(n) {
      prefs.data.quality = Math.max(0, Math.min(QUALITY.length - 1, n | 0));
    },
    setMuted(m) {
      prefs.data.muted = !!m;
    },
    get quality() {
      return prefs.data.quality;
    },
    get muted() {
      return prefs.data.muted;
    },
    get titleVisible() {
      return title.visible;
    },
    /** Hide the whole HUD (photo mode, cutaways). The title is not affected. */
    setHudVisible(v) {
      hudWanted = !!v;
      hud.show(hudWanted && !title.visible);
    },
    /** For the lead: your own big callout or toast. */
    callout(c) {
      moments.callout(c);
    },
    toast(t) {
      moments.toast(t);
    },
    clearMoments() {
      moments.clear();
    },
    dispose() {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("message", onLocaleMsg);
      removeEscGuard?.();
      title.dispose?.();
    },
    hud,
    moments,
    title
  };
  return ui;
}

// src/audio/index.js
init_space();

// src/audio/util.js
var clamp10 = (x, a = 0, b = 1) => x < a ? a : x > b ? b : x;
var lerp5 = (a, b, t) => a + (b - a) * t;
var smoothstep4 = (a, b, x) => {
  const t = clamp10((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};
var dB = (d) => Math.pow(10, d / 20);
var midiHz = (m) => 440 * Math.pow(2, (m - 69) / 12);
var num2 = (v, d = 0) => typeof v === "number" && Number.isFinite(v) ? v : d;
function mulberry323(seed) {
  let a = seed >>> 0;
  return () => {
    a = a + 1831565813 >>> 0;
    let t = a;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function kRate(biquad) {
  biquad.frequency.automationRate = "k-rate";
  biquad.detune.automationRate = "k-rate";
  biquad.Q.automationRate = "k-rate";
  biquad.gain.automationRate = "k-rate";
  return biquad;
}
var lastValue = /* @__PURE__ */ new WeakMap();
function setP(param, v, now, tc = 0.04) {
  if (!Number.isFinite(v)) return;
  const p = lastValue.get(param);
  if (p !== void 0 && Math.abs(p - v) <= 1e-5 + 2e-3 * Math.abs(v)) return;
  lastValue.set(param, v);
  param.setTargetAtTime(v, now, tc);
}
function envelope(param, t, a, h, d, peak) {
  const p = Math.max(peak, 1e-6);
  const a1 = Math.max(a, 1e-3);
  param.setValueAtTime(0, t);
  param.linearRampToValueAtTime(p, t + a1);
  if (h > 0) param.setValueAtTime(p, t + a1 + h);
  const t1 = t + a1 + h + d * 6.9;
  param.exponentialRampToValueAtTime(p * 1e-3, t1);
  param.linearRampToValueAtTime(0, t1 + 4e-3);
  return t1 + 6e-3;
}

// src/audio/buffers.js
var TAU16 = Math.PI * 2;
function wrap(x, n, fade) {
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = x[i];
  for (let i = 0; i < fade; i++) {
    const a = i / fade * Math.PI * 0.5;
    out[i] = x[i] * Math.sin(a) + x[n + i] * Math.cos(a);
  }
  return out;
}
function normaliseRms(x, target) {
  let s = 0, m = 0;
  for (let i = 0; i < x.length; i++) m += x[i];
  m /= x.length;
  for (let i = 0; i < x.length; i++) {
    x[i] -= m;
    s += x[i] * x[i];
  }
  const k = target / Math.sqrt(s / x.length || 1);
  for (let i = 0; i < x.length; i++) x[i] *= k;
  return x;
}
function normalisePeak(x, target) {
  let p = 0;
  for (let i = 0; i < x.length; i++) p = Math.max(p, Math.abs(x[i]));
  const k = target / (p || 1);
  for (let i = 0; i < x.length; i++) x[i] *= k;
  return x;
}
function white(rng2, n) {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = rng2() * 2 - 1;
  return x;
}
function pink(rng2, n, fade) {
  const x = new Float32Array(n + fade);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = -4e3; i < n + fade; i++) {
    const w = rng2() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    const y = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
    b6 = w * 0.115926;
    if (i >= 0) x[i] = y;
  }
  return wrap(x, n, fade);
}
function brown(rng2, n, fade, sr) {
  const x = new Float32Array(n + fade);
  const leak = 1 - TAU16 * 18 / sr;
  const hp = 1 - TAU16 * 12 / sr;
  let y = 0, px2 = 0, py2 = 0;
  for (let i = -8e3; i < n + fade; i++) {
    y = y * leak + (rng2() * 2 - 1) * 0.05;
    const h = hp * (py2 + y - px2);
    px2 = y;
    py2 = h;
    if (i >= 0) x[i] = h;
  }
  return wrap(x, n, fade);
}
function grain(rng2, n, sr, density) {
  const x = new Float32Array(n);
  const p = density / sr;
  for (let i = 0; i < n - 3; i++) {
    if (rng2() < p) {
      const r = rng2();
      const a = (0.12 + 0.88 * r * r * r) * (rng2() < 0.5 ? -1 : 1);
      x[i] += a;
      x[i + 1] -= a * 0.55;
      x[i + 2] += a * 0.12;
    }
  }
  return normalisePeak(x, 0.95);
}
function rough(rng2, n, fade, sr) {
  const x = new Float32Array(n + fade);
  const k = 1 - Math.exp(-TAU16 * 70 / sr);
  const kh = 1 - TAU16 * 9 / sr;
  let a = 0, b = 0, px2 = 0, py2 = 0;
  for (let i = -6e3; i < n + fade; i++) {
    a += k * (rng2() * 2 - 1 - a);
    b += k * (a - b);
    const h = kh * (py2 + b - px2);
    px2 = b;
    py2 = h;
    if (i >= 0) x[i] = h;
  }
  const out = wrap(x, n, fade);
  normaliseRms(out, 0.36);
  for (let i = 0; i < n; i++) out[i] = Math.max(-1, Math.min(1, out[i]));
  return out;
}
function lfo(rng2, n) {
  const x = new Float32Array(n);
  const parts = [];
  for (let c = 1; c <= 7; c++) parts.push({ c, ph: rng2() * TAU16, a: (0.5 + rng2()) / Math.sqrt(c) });
  for (let i = 0; i < n; i++) {
    let v = 0;
    const t = i / n * TAU16;
    for (const p of parts) v += p.a * Math.sin(p.c * t + p.ph);
    x[i] = v;
  }
  return normalisePeak(x, 1);
}
function gate(rng2, n, sr) {
  const x = new Float32Array(n);
  let i = 0, on = true;
  const edge = Math.round(sr * 2e-3);
  while (i < n) {
    const len2 = Math.round(sr * (on ? 0.02 + rng2() * 0.075 : 0.014 + rng2() * 0.05));
    const v = on ? 1 : rng2() * 0.12;
    for (let j = 0; j < len2 && i < n; j++, i++) x[i] = v;
    on = !on;
  }
  const y = new Float32Array(n);
  let acc = 0;
  for (let j = -edge; j < 0; j++) acc += x[(j + n) % n];
  for (let j = 0; j < n; j++) {
    acc += x[j] - x[(j - edge + n) % n];
    y[j] = acc / edge;
  }
  return y;
}
function buffer2(ctx, channels) {
  const b = ctx.createBuffer(channels.length, channels[0].length, ctx.sampleRate);
  channels.forEach((c, i) => b.copyToChannel(c, i));
  return b;
}
function makeNoiseSet(ctx, rng2) {
  const sr = ctx.sampleRate;
  const fade = Math.round(sr * 0.05);
  const n = (s) => Math.round(sr * s);
  const RMS = 0.25;
  return {
    white: buffer2(ctx, [normaliseRms(white(rng2, n(3.1)), RMS), normaliseRms(white(rng2, n(3.1)), RMS)]),
    pink: buffer2(ctx, [normaliseRms(pink(rng2, n(5.3), fade), RMS), normaliseRms(pink(rng2, n(5.3), fade), RMS)]),
    brown: buffer2(ctx, [normaliseRms(brown(rng2, n(4.7), fade, sr), RMS), normaliseRms(brown(rng2, n(4.7), fade, sr), RMS)]),
    grain: buffer2(ctx, [grain(rng2, n(3.7), sr, 900), grain(rng2, n(3.7), sr, 900)]),
    rough: buffer2(ctx, [rough(rng2, n(4.3), fade, sr)]),
    gate: buffer2(ctx, [gate(rng2, n(2.9), sr)]),
    lfo: buffer2(ctx, [lfo(rng2, 65536)])
  };
}
function saturationCurve(drive, n = 2049) {
  const c = new Float32Array(n);
  const k = 1 / Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1) * 2 - 1;
    c[i] = Math.tanh(drive * x) * k;
  }
  return c;
}
function ceilingCurve(knee = 0.8, ceiling = 0.97, n = 8193) {
  const c = new Float32Array(n);
  const span = ceiling - knee;
  for (let i = 0; i < n; i++) {
    const x = i / (n - 1) * 2 - 1;
    const a = Math.abs(x);
    const y = a <= knee ? a : knee + span * Math.tanh((a - knee) / span);
    c[i] = Math.sign(x) * y;
  }
  return c;
}
function diffuserImpulse(ctx, rng2, seconds = 0.32, tc = 0.11) {
  const sr = ctx.sampleRate;
  const n = Math.round(sr * seconds);
  const chans = [0, 1].map(() => {
    const x = new Float32Array(n);
    let e = 0;
    for (let i = 0; i < n; i++) {
      const t = i / sr;
      const fadeIn = Math.min(1, t / 0.012);
      const fadeOut = Math.min(1, (seconds - t) / 0.03);
      x[i] = (rng2() * 2 - 1) * Math.exp(-t / tc) * fadeIn * fadeOut;
      e += x[i] * x[i];
    }
    const k = 1 / Math.sqrt(e);
    for (let i = 0; i < n; i++) x[i] *= k;
    return x;
  });
  return buffer2(ctx, chans);
}

// src/audio/reverb.js
var DELAYS = [0.1973, 0.2917, 0.3761, 0.4733, 0.5839, 0.7127];
function createReverb(ctx, rng2) {
  const input = ctx.createGain();
  const output2 = ctx.createGain();
  output2.gain.value = 0;
  const hp = ctx.createBiquadFilter();
  hp.type = "highpass";
  hp.frequency.value = 200;
  hp.Q.value = 0.6;
  const lp = ctx.createBiquadFilter();
  lp.type = "lowpass";
  lp.frequency.value = 3400;
  lp.Q.value = 0.6;
  const diff = ctx.createConvolver();
  diff.normalize = false;
  diff.buffer = diffuserImpulse(ctx, rng2);
  input.connect(hp);
  hp.connect(lp);
  lp.connect(diff);
  const split2 = ctx.createChannelSplitter(2);
  diff.connect(split2);
  const n = DELAYS.length;
  const mean = DELAYS.reduce((a, b) => a + b, 0) / n;
  const house = ctx.createGain();
  house.gain.value = -2 / n;
  const merge = ctx.createChannelMerger(2);
  const fbs = [];
  DELAYS.forEach((d, i) => {
    const delay = ctx.createDelay(1);
    delay.delayTime.value = d;
    const damp3 = ctx.createBiquadFilter();
    damp3.type = "lowpass";
    damp3.frequency.value = 1700;
    damp3.Q.value = 0.5;
    const cut = ctx.createBiquadFilter();
    cut.type = "highpass";
    cut.frequency.value = 110;
    cut.Q.value = 0.5;
    const fb = ctx.createGain();
    fb.gain.value = 0.7;
    const inj = ctx.createGain();
    inj.gain.value = 0.55;
    split2.connect(inj, i % 2);
    inj.connect(delay);
    delay.connect(damp3);
    damp3.connect(cut);
    cut.connect(fb);
    fb.connect(delay);
    fb.connect(house);
    house.connect(delay);
    const tap = ctx.createGain();
    tap.gain.value = (i % 4 < 2 ? 1 : -1) * 0.5;
    delay.connect(tap);
    tap.connect(merge, 0, i % 2);
    fbs.push(fb);
  });
  merge.connect(output2);
  return {
    input,
    output: output2,
    /** RT60 in seconds at low-mid frequencies (highs fall faster through the loop low-pass). */
    setDecay(rt60) {
      const g = Math.pow(10, -3 * mean / rt60);
      for (const fb of fbs) fb.gain.value = g;
    }
  };
}

// src/audio/board.js
function createBoard(e) {
  const { ctx } = e;
  const out = e.in.board;
  const ground = e.gain(0);
  ground.connect(out);
  const snowBus = e.gain(0), sandBus = e.gain(0);
  const snowTop = e.filter("lowpass", 11500, 0.5);
  snowBus.connect(snowTop);
  snowTop.connect(ground);
  sandBus.connect(ground);
  const tail = e.gain(0.05);
  snowBus.connect(tail);
  tail.connect(e.wet.board);
  const white2 = e.loop(e.noise.white), white22 = e.loop(e.noise.white, { rate: 0.83 });
  const pink2 = e.loop(e.noise.pink), brown2 = e.loop(e.noise.brown);
  const grain2 = e.loop(e.noise.grain), grainSlow = e.loop(e.noise.grain, { rate: 0.6 });
  const rough2 = e.loop(e.noise.rough), roughFast = e.loop(e.noise.rough, { rate: 2.6 });
  const hushHp = e.filter("highpass", 260, 0.6);
  const hushLp = e.filter("lowpass", 1500, 0.5);
  const hushTilt = e.filter("highshelf", 3800, 0.7, 5);
  const hushLive = e.gain(1);
  const hushBal = e.pan(0);
  const hush = e.gain(0);
  e.chain(pink2, hushHp, hushLp, hushTilt, hushLive, hushBal, hush, snowBus);
  e.mod(e.lfo(0), 0.22, hushLive.gain);
  e.mod(e.lfo(1), 260, hushLp.detune);
  e.mod(e.lfo(3), 0.12, hushBal.pan);
  const edgeBp = e.filter("bandpass", 3200, 1.4);
  const edgeAir = e.filter("highshelf", 6500, 0.7, 2);
  const edgeAm = e.gain(1);
  const edgeDepth = e.mod(rough2, 0.3, edgeAm.gain);
  const edgePan = e.pan(0);
  const edge = e.gain(0);
  e.chain(white2, edgeBp, edgeAir, edgeAm, edge, edgePan, snowBus);
  e.mod(e.lfo(2), 180, edgeBp.detune);
  const crystalHp = e.filter("highpass", 4200, 0.7);
  const crystal = e.gain(0);
  e.chain(grain2, crystalHp, crystal, edgePan);
  const sprayHi = e.filter("highpass", 4600, 0.7);
  const sprayMid = e.filter("bandpass", 1700, 1.1);
  const sprayMidG = e.gain(0.9);
  const sprayAm = e.gain(1);
  e.mod(roughFast, 0.7, sprayAm.gain);
  const sprayPan = e.pan(0);
  const spray = e.gain(0);
  const sprayM = e.mono(white22, 1);
  sprayM.connect(sprayHi);
  sprayHi.connect(sprayAm);
  e.chain(sprayM, sprayMid, sprayMidG, sprayAm);
  e.chain(sprayAm, spray, sprayPan, snowBus);
  e.mod(e.lfo(1), 220, sprayMid.detune);
  const whiteM = e.mono(white2, 0);
  const iceSum = e.gain(1);
  const iceBands = [[2350, 14, 1], [3920, 18, 0.8], [6150, 12, 0.6]].map(([f, q, g], i) => {
    const bp = e.filter("bandpass", f, q);
    const bg = e.gain(g * 3.2);
    e.chain(whiteM, bp, bg, iceSum);
    e.mod(e.lfo(i + 2), 140, bp.detune);
    return bp;
  });
  const iceAm = e.gain(1);
  e.mod(rough2, 0.55, iceAm.gain);
  const icePan = e.pan(0);
  const ice = e.gain(0);
  e.chain(iceSum, iceAm, ice, icePan, snowBus);
  const sandHp = e.filter("highpass", 170, 0.6);
  const sandBp = e.filter("bandpass", 900, 0.55);
  const sandLp = e.filter("lowpass", 3600, 0.6);
  const sandLive = e.gain(1);
  const sandBal = e.pan(0);
  const sand = e.gain(0);
  e.chain(pink2, sandHp, sandBp, sandLp, sandLive, sandBal, sand, sandBus);
  e.mod(e.lfo(4), 0.2, sandLive.gain);
  e.mod(e.lfo(0), 240, sandBp.detune);
  const grainBp = e.filter("bandpass", 3200, 0.7);
  const grainLp = e.filter("lowpass", 8500, 0.6);
  const grainPan = e.pan(0);
  const grains = e.gain(0);
  e.chain(grainSlow, grainBp, grainLp, grains, grainPan, sandBus);
  const fine = e.gain(0.35);
  e.chain(grain2, fine, grainBp);
  const shoveBp = e.filter("bandpass", 1250, 1);
  const shoveAm = e.gain(1);
  e.mod(rough2, 0.45, shoveAm.gain);
  const shove = e.gain(0);
  e.chain(pink2, shoveBp, shoveAm, shove, grainPan);
  const humBus = e.gain(0);
  const humLive = e.gain(1);
  e.mod(e.lfo(1), 0.35, humLive.gain);
  const hum1 = ctx.createOscillator();
  hum1.frequency.value = 92;
  const hum2 = ctx.createOscillator();
  hum2.frequency.value = 184.6;
  const hum3 = ctx.createOscillator();
  hum3.frequency.value = 92.4;
  const h1 = e.gain(0.6), h2 = e.gain(0.16), h3 = e.gain(0.16);
  const humNoise = e.filter("bandpass", 92, 22);
  const humNoiseG = e.gain(5);
  hum1.connect(h1);
  hum2.connect(h2);
  hum3.connect(h3);
  h1.connect(humLive);
  h2.connect(humLive);
  h3.connect(humLive);
  e.chain(brown2, humNoise, humNoiseG, humLive);
  e.chain(humLive, humBus, sandBus);
  const humTail = e.gain(0.12);
  humBus.connect(humTail);
  humTail.connect(e.wet.board);
  hum1.start();
  hum2.start();
  hum3.start();
  const rumbleLp = e.filter("lowpass", 120, 0.8);
  const rumbleAm = e.gain(1);
  e.mod(rough2, 0.4, rumbleAm.gain);
  const rumble = e.gain(0);
  e.chain(brown2, rumbleLp, rumbleAm, rumble, ground);
  let humHz = 92;
  return {
    update(s) {
      const now = s.now;
      const sp = clamp10(s.speed / 30);
      const a = Math.abs(s.carve);
      const side = Math.sign(s.carve);
      const riding = s.present && s.grounded && s.state !== "idle";
      const g = riding ? s.state === "bail" ? 0.45 : 1 : 0;
      setP(ground.gain, g, now, g > 0 ? 0.018 : 0.055);
      const k = smoothstep4(0.22, 0.78, s.snow);
      setP(snowBus.gain, Math.sin(k * Math.PI * 0.5), now, 0.1);
      setP(sandBus.gain, Math.cos(k * Math.PI * 0.5), now, 0.1);
      const soft = s.depth;
      const icy = s.ice;
      const hard = 1 - soft;
      setP(hush.gain, Math.pow(sp, 0.75) * 1.6 * (0.55 + 0.45 * soft) * (1 - 0.6 * icy) * (1 - 0.3 * a), now, 0.07);
      setP(hushLp.frequency, 1800 + 6500 * Math.pow(sp, 0.9) + 900 * a, now, 0.09);
      setP(hushHp.frequency, 240 + 1300 * icy + 650 * hard, now, 0.12);
      setP(hushBal.pan, 0.28 * s.carve, now, 0.1);
      const edgeLvl = Math.pow(a, 1.25) * (0.25 + 0.75 * Math.pow(sp, 0.6)) * (sp > 0.02 ? 1 : 0);
      setP(edge.gain, edgeLvl * 1.3 * (1 + 0.5 * hard), now, 0.045);
      setP(edgeBp.frequency, 1900 + 3600 * a + 45 * s.speed + 800 * hard, now, 0.06);
      setP(edgeBp.Q, 1.3 + 0.9 * hard + 0.5 * icy, now, 0.1);
      setP(edgeDepth.gain, 0.22 + 0.4 * a, now, 0.08);
      setP(edgePan.pan, 0.62 * side * Math.pow(a, 0.7), now, 0.07);
      setP(crystal.gain, edgeLvl * 0.9 + Math.pow(sp, 1.2) * 0.12, now, 0.06);
      const rip = smoothstep4(0.5, 0.93, a) * Math.pow(sp, 0.8) * (1 - 0.5 * icy);
      setP(spray.gain, rip * 2.1, now, 0.05);
      setP(sprayHi.frequency, 5200 - 1500 * rip, now, 0.08);
      setP(sprayPan.pan, 0.8 * side * smoothstep4(0.3, 0.9, a), now, 0.07);
      const iceLvl = icy * Math.pow(sp, 0.6) * (0.3 + 0.7 * a);
      setP(ice.gain, iceLvl * 1.6, now, 0.05);
      setP(icePan.pan, 0.5 * s.carve, now, 0.08);
      const bend = 1 + 0.12 * a + 0.1 * sp;
      setP(iceBands[0].frequency, 2350 * bend, now, 0.08);
      setP(iceBands[1].frequency, 3920 * bend, now, 0.08);
      setP(iceBands[2].frequency, 6150 * bend, now, 0.08);
      setP(sand.gain, Math.pow(sp, 0.7) * 1.9, now, 0.07);
      setP(sandBp.frequency, 600 + 700 * sp + 250 * a, now, 0.09);
      setP(sandLp.frequency, 2400 + 1600 * sp, now, 0.09);
      setP(sandBal.pan, 0.25 * s.carve, now, 0.1);
      setP(grains.gain, Math.pow(sp, 0.8) * (0.55 + 1 * a) * 5, now, 0.06);
      setP(grainSlow.playbackRate, 0.45 + 0.9 * sp, now, 0.15);
      setP(grainBp.frequency, 2700 + 1500 * sp, now, 0.1);
      setP(grainPan.pan, 0.6 * side * Math.pow(a, 0.7), now, 0.07);
      setP(shove.gain, Math.pow(a, 1.3) * Math.pow(sp, 0.6) * 2, now, 0.05);
      setP(shoveBp.frequency, 1050 + 900 * a, now, 0.08);
      const slip = Math.max(smoothstep4(0.4, 4, -s.vy), 0.3 * a);
      const humLvl = smoothstep4(7, 20, s.speed) * (0.2 + 0.8 * slip) * (1 - k);
      setP(humBus.gain, humLvl * 0.09, now, 0.7);
      const hz = 84 + 16 * sp;
      if (Math.abs(hz - humHz) > 0.05) {
        humHz = hz;
        hum1.frequency.setTargetAtTime(hz, now, 0.4);
        hum2.frequency.setTargetAtTime(hz * 2.006, now, 0.4);
        hum3.frequency.setTargetAtTime(hz * 1.004, now, 0.4);
        humNoise.frequency.setTargetAtTime(hz, now, 0.4);
      }
      setP(rumble.gain, smoothstep4(9, 30, s.speed) * (0.36 - 0.1 * soft), now, 0.12);
      setP(rumbleLp.frequency, 95 + 2.2 * s.speed, now, 0.2);
    }
  };
}

// src/audio/wind.js
function createWind(e) {
  const { ctx } = e;
  const out = e.in.wind;
  const send = e.gain(0);
  send.connect(e.wet.wind);
  const pink2 = e.loop(e.noise.pink, { rate: 1.13 });
  const brown2 = e.loop(e.noise.brown, { rate: 0.9 });
  const rough2 = e.loop(e.noise.rough, { rate: 0.32 });
  const body = e.filter("lowpass", 400, 0.5);
  const bodyHp = e.filter("highpass", 150, 0.5);
  const bodyG = e.gain(1);
  e.chain(pink2, bodyHp, body, bodyG);
  const split2 = ctx.createChannelSplitter(2);
  const merge = ctx.createChannelMerger(2);
  pink2.connect(split2);
  const whistle = [0, 1].map((ch) => {
    const bp = e.filter("bandpass", 500, 2);
    const g = e.gain(1.5);
    split2.connect(bp, ch);
    bp.connect(g);
    g.connect(merge, 0, ch);
    e.mod(e.lfo(ch ? 2 : 0), 330, bp.detune);
    e.mod(e.lfo(ch ? 1 : 3), 0.35, g.gain);
    return bp;
  });
  const gust = e.gain(1);
  e.mod(e.lfo(0), 0.3, gust.gain);
  e.mod(e.lfo(2), 0.12, gust.gain);
  bodyG.connect(gust);
  merge.connect(gust);
  const speedWind = e.gain(0);
  gust.connect(speedWind);
  speedWind.connect(out);
  speedWind.connect(send);
  const buffLp = e.filter("lowpass", 85, 0.9);
  const buffAm = e.gain(0.6);
  e.mod(rough2, 0.9, buffAm.gain);
  const buffet = e.gain(0);
  e.chain(brown2, buffLp, buffAm, buffet, out);
  const hollow = e.gain(0);
  const hollowSum = e.gain(1);
  const notes = [45, 50, 57, 62, 64];
  const pans = [-0.55, 0.4, -0.25, 0.6, 0.1];
  const pinkM = [e.mono(pink2, 0), e.mono(pink2, 1)];
  const bands = notes.map((m, i) => {
    const f = midiHz(m);
    const bp = e.filter("bandpass", f, 9 + i * 1.5);
    const bp2 = e.filter("bandpass", f, 3);
    const g = e.gain(0.55);
    const p = e.pan(pans[i]);
    e.chain(pinkM[i % 2], bp, bp2, g, p, hollowSum);
    e.mod(e.lfo(3 + i % 3), 0.45, g.gain);
    e.mod(e.lfo(i % 4), 25, bp.detune);
    return { bp, bp2, f };
  });
  const air = e.filter("bandpass", 310, 0.7);
  const airG = e.gain(0.22);
  e.chain(brown2, air, airG, hollowSum);
  hollowSum.connect(hollow);
  hollow.connect(out);
  const hollowSend = e.gain(1.6);
  hollow.connect(hollowSend);
  hollowSend.connect(e.wet.wind);
  return {
    update(s) {
      const now = s.now;
      const v = s.airspeed;
      const still = s.still;
      const air01 = s.grounded ? 0 : 1;
      const lvl = Math.pow(clamp10(v / 46), 1.7) * (0.26 + 0.74 * air01) * (1 - 0.8 * still);
      setP(speedWind.gain, lvl * 3.6, now, 0.16);
      setP(body.frequency, Math.min(5200, 260 + 95 * v), now, 0.2);
      setP(bodyG.gain, 0.9 + 0.5 * clamp10(v / 40), now, 0.2);
      const wf = Math.min(2500, 300 * Math.pow(2, v / 15));
      setP(whistle[0].frequency, wf * 0.94, now, 0.25);
      setP(whistle[1].frequency, wf * 1.07, now, 0.25);
      setP(buffet.gain, Math.pow(clamp10(v / 42), 2.2) * air01 * 1.2 * (1 - still), now, 0.25);
      const alt = s.altF;
      setP(hollow.gain, alt * (1 - 0.5 * still) * 3.4, now, 0.6);
      setP(send.gain, (0.06 + 0.7 * alt) * (1 - 0.3 * still), now, 0.5);
    }
  };
}

// src/audio/voice.js
function route(e, bus, node, pan, send) {
  const ctx = e.ctx;
  let tail = node;
  if (pan) {
    const p = ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    tail.connect(p);
    tail = p;
  }
  tail.connect(e.in[bus]);
  if (send > 0) {
    const s = ctx.createGain();
    s.gain.value = send;
    tail.connect(s);
    s.connect(e.wet[bus]);
    return [tail, s];
  }
  return [tail];
}
function release(source, nodes) {
  source.onended = () => {
    for (const n of nodes) {
      try {
        n.disconnect();
      } catch {
      }
    }
  };
}
function noiseHit(e, bus, o) {
  const ctx = e.ctx;
  if (!(o.g > 0)) return 0;
  const t = Math.max(ctx.currentTime, (o.t ?? ctx.currentTime) + e.lead);
  const src = ctx.createBufferSource();
  src.buffer = o.buf;
  src.loop = true;
  src.playbackRate.value = o.rate ?? 1;
  const nodes = [src];
  let node = src;
  if (o.f) {
    const f = kRate(ctx.createBiquadFilter());
    f.type = o.type ?? "bandpass";
    f.Q.value = o.Q ?? 0.8;
    f.frequency.setValueAtTime(o.f, t);
    if (o.f1) f.frequency.exponentialRampToValueAtTime(o.f1, t + (o.sweep ?? 0.2));
    node.connect(f);
    node = f;
    nodes.push(f);
  }
  if (o.f2) {
    const f = kRate(ctx.createBiquadFilter());
    f.type = o.type2 ?? "lowpass";
    f.Q.value = o.Q2 ?? 0.7;
    f.frequency.value = o.f2;
    node.connect(f);
    node = f;
    nodes.push(f);
  }
  if (o.am) {
    const m = ctx.createBufferSource();
    m.buffer = o.am.buf;
    m.loop = true;
    m.playbackRate.value = o.am.rate ?? 1;
    const depth2 = ctx.createGain();
    depth2.gain.value = o.am.depth ?? 0.5;
    const vca = ctx.createGain();
    vca.gain.value = 1;
    m.connect(depth2);
    depth2.connect(vca.gain);
    node.connect(vca);
    node = vca;
    m.start(t, e.rng() * o.am.buf.duration);
    nodes.push(m, depth2, vca);
    src.addEventListener("ended", () => {
      try {
        m.stop();
      } catch {
      }
    });
  }
  const g = ctx.createGain();
  const end = envelope(g.gain, t, o.a ?? 2e-3, o.h ?? 0, o.d ?? 0.08, o.g);
  node.connect(g);
  nodes.push(g);
  nodes.push(...route(e, bus, g, o.pan, o.send ?? 0));
  src.start(t, e.rng() * o.buf.duration);
  src.stop(end);
  release(src, nodes);
  return end;
}
function toneHit(e, bus, o) {
  const ctx = e.ctx;
  if (!(o.g > 0)) return 0;
  const t = Math.max(ctx.currentTime, (o.t ?? ctx.currentTime) + e.lead);
  const osc = ctx.createOscillator();
  osc.type = o.wave ?? "sine";
  osc.frequency.setValueAtTime(o.f, t);
  if (o.f1) osc.frequency.exponentialRampToValueAtTime(o.f1, t + (o.glide ?? 0.08));
  if (o.detune) osc.detune.value = o.detune;
  const nodes = [osc];
  let node = osc;
  if (o.lp) {
    const f = kRate(ctx.createBiquadFilter());
    f.type = "lowpass";
    f.frequency.setValueAtTime(o.lp, t);
    f.Q.value = o.lpQ ?? 0.7;
    if (o.lp1) f.frequency.exponentialRampToValueAtTime(o.lp1, t + (o.lpSweep ?? 1));
    node.connect(f);
    node = f;
    nodes.push(f);
  }
  const g = ctx.createGain();
  const end = envelope(g.gain, t, o.a ?? 3e-3, o.h ?? 0, o.d ?? 0.08, o.g);
  node.connect(g);
  nodes.push(g);
  nodes.push(...route(e, bus, g, o.pan, o.send ?? 0));
  osc.start(t);
  osc.stop(end);
  release(osc, nodes);
  return end;
}
function chime(e, bus, o) {
  const ctx = e.ctx;
  if (!(o.g > 0)) return 0;
  const t = Math.max(ctx.currentTime, (o.t ?? ctx.currentTime) + e.lead);
  const sum = ctx.createGain();
  sum.gain.value = o.g;
  const nodes = [sum];
  const nyq = ctx.sampleRate * 0.45;
  let end = t, longest = null;
  for (const [ratio, level, dec] of o.partials) {
    const f = o.f * ratio;
    if (f > nyq || level <= 0) continue;
    const osc = ctx.createOscillator();
    osc.frequency.setValueAtTime(f, t);
    if (o.drop) {
      osc.detune.setValueAtTime(o.drop, t);
      osc.detune.setTargetAtTime(0, t, 0.012);
    }
    const g = ctx.createGain();
    const pe = envelope(g.gain, t, o.a ?? 2e-3, 0, dec * (o.decay ?? 1) / 6.9, level);
    osc.connect(g);
    g.connect(sum);
    osc.start(t);
    osc.stop(pe);
    nodes.push(osc, g);
    if (pe > end) {
      end = pe;
      longest = osc;
    }
  }
  if (!longest) return 0;
  let node = sum;
  if (o.trem) {
    const l = ctx.createOscillator();
    l.frequency.value = o.trem.rate;
    const d = ctx.createGain();
    d.gain.value = o.trem.depth;
    const vca = ctx.createGain();
    vca.gain.value = 1 - o.trem.depth;
    l.connect(d);
    d.connect(vca.gain);
    node.connect(vca);
    node = vca;
    l.start(t);
    l.stop(end);
    nodes.push(l, d, vca);
  }
  if (o.lp) {
    const f = kRate(ctx.createBiquadFilter());
    f.type = "lowpass";
    f.frequency.value = o.lp;
    f.Q.value = 0.5;
    node.connect(f);
    node = f;
    nodes.push(f);
  }
  nodes.push(...route(e, bus, node, o.pan, o.send ?? 0));
  release(longest, nodes);
  return end;
}
function padVoice(e, bus, o) {
  const ctx = e.ctx;
  if (!(o.g > 0)) return 0;
  const t = Math.max(ctx.currentTime, (o.t ?? ctx.currentTime) + e.lead);
  const a = o.a ?? 2, h = o.h ?? 2, r = o.r ?? 1.5;
  const lp = kRate(ctx.createBiquadFilter());
  lp.type = "lowpass";
  lp.Q.value = o.Q ?? 0.6;
  lp.frequency.setValueAtTime(o.lp0 ?? 200, t);
  lp.frequency.exponentialRampToValueAtTime(o.lp1 ?? 1500, t + (o.lpA ?? a));
  lp.frequency.setTargetAtTime(o.lp2 ?? o.lp0 ?? 200, t + Math.max(a + h, o.lpA ?? a), r * 1.5);
  const g = ctx.createGain();
  const curve = new Float32Array(33);
  for (let i = 0; i < 33; i++) curve[i] = o.g * Math.sin(i / 32 * Math.PI * 0.5) ** 2;
  g.gain.setValueAtTime(0, t);
  g.gain.setValueCurveAtTime(curve, t, a);
  g.gain.setValueAtTime(o.g, t + a + h);
  const t1 = t + a + h + r * 6.9;
  g.gain.exponentialRampToValueAtTime(o.g * 1e-3, t1);
  g.gain.linearRampToValueAtTime(0, t1 + 0.01);
  const end = t1 + 0.02;
  const nodes = [lp, g];
  let first = null;
  for (const d of [-(o.detune ?? 7), o.detune ?? 7]) {
    const osc = ctx.createOscillator();
    osc.type = o.wave ?? "sawtooth";
    osc.frequency.value = o.f;
    osc.detune.value = d;
    const og = ctx.createGain();
    og.gain.value = 0.5;
    osc.connect(og);
    og.connect(lp);
    osc.start(t);
    osc.stop(end);
    nodes.push(osc, og);
    first = first || osc;
  }
  lp.connect(g);
  nodes.push(...route(e, bus, g, o.pan, o.send ?? 0));
  release(first, nodes);
  return end;
}

// src/audio/jet.js
function createJet2(e) {
  const { ctx } = e;
  const out = e.in.jet;
  const sum = e.gain(1);
  const sput = e.gain(1);
  const gate2 = e.gain(0);
  const tone = e.filter("lowpass", 18e3, 0.5);
  const sub3 = e.filter("highpass", 45, 0.7);
  e.chain(sum, sub3, sput, gate2, tone, out);
  const send = e.gain(0);
  tone.connect(send);
  send.connect(e.wet.jet);
  const sputSrc = e.loop(e.noise.gate);
  const sputDepth = e.mod(sputSrc, 0, sput.gain);
  const pitch = ctx.createConstantSource();
  pitch.offset.value = 0;
  pitch.start();
  const sat2 = saturationCurve(2.6);
  const nozzles = [{ r: 0.962, pan: -0.42 }, { r: 1.043, pan: 0.42 }].map(({ r, pan }, ch) => {
    const brown2 = e.loop(e.noise.brown, { rate: r * 0.8 });
    const pink2 = e.loop(e.noise.pink, { rate: r });
    const white2 = e.loop(e.noise.white, { rate: r });
    const rough2 = e.loop(e.noise.rough, { rate: 1.7 * r });
    const mix3 = e.gain(1);
    const bodyLp = e.filter("lowpass", 170 * r, 1.1);
    const bodySat = ctx.createWaveShaper();
    bodySat.curve = sat2;
    const bodyPre = e.gain(3.2);
    const body = e.gain(0);
    e.chain(e.mono(brown2, ch), bodyLp, bodyPre, bodySat, body, mix3);
    const buzz = ctx.createOscillator();
    buzz.type = "sawtooth";
    buzz.frequency.value = 43 * r;
    const buzzLp = e.filter("lowpass", 260, 0.7);
    buzz.connect(buzzLp);
    buzz.start();
    const growlBp = e.filter("bandpass", 420 * r, 1.3);
    const growlAm = e.gain(0.62);
    e.mod(buzzLp, 0.5, growlAm.gain);
    const growlPre = e.gain(2.4);
    const growlSat = ctx.createWaveShaper();
    growlSat.curve = sat2;
    const growl = e.gain(0);
    const pinkM = e.mono(pink2, ch);
    e.chain(pinkM, growlBp, growlAm, growlPre, growlSat, growl, mix3);
    const buzzG = e.gain(0);
    e.chain(buzzLp, buzzG, mix3);
    const roarBp = e.filter("bandpass", 1350 * r, 0.6);
    const roar = e.gain(0);
    e.chain(pinkM, roarBp, roar, mix3);
    const hissHp = e.filter("highpass", 3400, 0.7);
    const hissShelf = e.filter("lowpass", 11e3, 0.5);
    const hiss = e.gain(0);
    e.chain(e.mono(white2, ch), hissHp, hissShelf, hiss, mix3);
    const turb = e.gain(1);
    e.mod(rough2, 0.28, turb.gain);
    const p = e.pan(pan);
    e.chain(mix3, turb, p, sum);
    for (const prm of [bodyLp.detune, growlBp.detune, roarBp.detune, hissHp.detune, buzz.detune, brown2.detune, pink2.detune]) pitch.connect(prm);
    return { r, bodyLp, body, growlBp, growl, roar, buzzG, hissHp, hiss };
  });
  const blastPink = e.loop(e.noise.pink, { rate: 0.77 });
  const blastGrain = e.loop(e.noise.grain, { rate: 1.3 });
  const blastBrown = e.loop(e.noise.brown, { rate: 1.2 });
  const blastRough = e.loop(e.noise.rough, { rate: 1.9 });
  const blastBp = e.filter("bandpass", 1400, 0.7);
  const blastGrainBp = e.filter("bandpass", 2900, 0.9);
  const blastGrainG = e.gain(0);
  const blastLow = e.filter("lowpass", 95, 1);
  const blastLowG = e.gain(2.2);
  const blastAm = e.gain(0.75);
  e.mod(blastRough, 0.75, blastAm.gain);
  const blast = e.gain(0);
  e.chain(blastPink, blastBp, blastAm);
  e.chain(blastGrain, blastGrainBp, blastGrainG, blastAm);
  e.chain(blastBrown, blastLow, blastLowG, blastAm);
  e.chain(blastAm, blast, sum);
  let wasOn = false, heat = 0, lastThrust = 0.6, offFor = 10, dry = false;
  let ticks = [];
  function ignite(t, T2) {
    const k = 0.65 + 0.35 * T2;
    noiseHit(e, "jet", { buf: e.noise.white, t, type: "highpass", f: 1800, a: 1e-3, d: 0.016, g: 1.9 * k });
    noiseHit(e, "jet", { buf: e.noise.white, t, type: "bandpass", f: 2600, Q: 0.8, a: 1e-3, d: 0.04, g: 1.6 * k, send: 0.25 });
    toneHit(e, "jet", { f: 160, f1: 52, glide: 0.09, t, a: 2e-3, d: 0.065, g: 0.9 * k });
    noiseHit(e, "jet", { buf: e.noise.pink, t: t + 0.01, type: "bandpass", f: 380, f1: 4800, sweep: 0.28, Q: 1.4, a: 0.1, h: 0.04, d: 0.07, g: 3 * k, send: 0.3 });
  }
  function shutdown(t, T2) {
    const k = 0.5 + 0.5 * T2;
    noiseHit(e, "jet", { buf: e.noise.pink, t, type: "lowpass", f: 2600, f1: 170, sweep: 0.42, Q: 0.9, a: 0.02, d: 0.13, g: 1.3 * k, send: 0.5 });
    toneHit(e, "jet", { f: 96, f1: 40, glide: 0.3, t, a: 0.02, d: 0.1, g: 0.3 * k });
  }
  function starve(t) {
    [0, 0.075, 0.17, 0.25].forEach((dt, i) => {
      const k = 1 - i * 0.2;
      noiseHit(e, "jet", { buf: e.noise.brown, t: t + dt, type: "lowpass", f: 420, a: 4e-3, d: 0.02, g: 4.5 * k });
      noiseHit(e, "jet", { buf: e.noise.pink, t: t + dt, type: "bandpass", f: 640, Q: 1, a: 3e-3, d: 0.016, g: 2.8 * k });
    });
    [[0.39, 1], [0.56, 0.45]].forEach(([dt, k]) => {
      noiseHit(e, "jet", { buf: e.noise.white, t: t + dt, type: "bandpass", f: 1150, Q: 1.6, a: 5e-3, d: 0.05, g: 4.4 * k });
      noiseHit(e, "jet", { buf: e.noise.white, t: t + dt, type: "bandpass", f: 2500, Q: 2.2, a: 3e-3, d: 0.028, g: 2.4 * k });
      toneHit(e, "jet", { f: 240, f1: 80, glide: 0.05, t: t + dt, a: 2e-3, d: 0.03, g: 0.5 * k });
    });
  }
  function tick(t, f, g, pan) {
    toneHit(e, "jet", { f, t, a: 6e-4, d: 4e-3 + 4e-3 * e.rng(), g, pan });
    toneHit(e, "jet", { f: f * 1.483, t, a: 6e-4, d: 3e-3, g: g * 0.5, pan });
    noiseHit(e, "jet", { buf: e.noise.white, t, type: "bandpass", f: f * 0.9, Q: 6, a: 5e-4, d: 4e-3, g: g * 3, pan, send: 0.15 });
  }
  function scheduleTicks(t) {
    const n = Math.round(clamp10(heat * 3.2, 4, 15));
    let at = t + 0.45, gap = 0.1;
    ticks = [];
    for (let i = 0; i < n; i++) {
      ticks.push({ t: at, f: 6800 - 2600 * (i / n) + 900 * (e.rng() - 0.5), g: 0.1 * (1 - 0.5 * (i / n)) * (0.6 + 0.4 * e.rng()), pan: (e.rng() - 0.5) * 0.7 });
      gap *= 1.2 + 0.25 * e.rng();
      at += gap * (0.7 + 0.6 * e.rng());
      if (at > t + 6.5) break;
    }
  }
  return {
    update(s) {
      const now = s.now;
      const on = s.jetOn;
      const T2 = on ? clamp10(Math.max(s.thrust, 0.25)) : lastThrust;
      if (on) lastThrust = T2;
      if (on && !wasOn) {
        ignite(now, T2);
        ticks = [];
        if (offFor > 2.5) heat = 0;
      } else if (!on && wasOn) {
        dry = s.jetEmpty || s.fuel <= 0.02;
        if (dry) starve(now);
        else shutdown(now, T2);
        if (heat > 1.1) scheduleTicks(now + (s.jetEmpty ? 0.5 : 0));
      }
      wasOn = on;
      if (on) {
        heat += s.dt;
        offFor = 0;
      } else {
        offFor += s.dt;
      }
      while (ticks.length && ticks[0].t < now + 0.12) {
        const k = ticks.shift();
        tick(k.t, k.f, k.g, k.pan);
      }
      setP(gate2.gain, on ? 1 : 0, now, on ? 0.07 : dry ? 0.03 : 0.11);
      setP(tone.frequency, on ? 18e3 : 420, now, on ? 0.02 : 0.14);
      setP(sputDepth.gain, on ? smoothstep4(0.17, 0.02, s.fuel) * 0.85 : 0, now, 0.05);
      setP(sput.gain, on ? 1 - smoothstep4(0.17, 0.02, s.fuel) * 0.85 : 1, now, 0.05);
      const cents = clamp10(s.vy * 13, -380, 380) + (T2 - 0.7) * 260;
      setP(pitch.offset, cents, now, 0.12);
      for (const z of nozzles) {
        setP(z.body.gain, Math.pow(T2, 0.8) * 0.4, now, 0.06);
        setP(z.bodyLp.frequency, (130 + 150 * T2) * z.r, now, 0.08);
        setP(z.growl.gain, Math.pow(T2, 1.2) * 0.82, now, 0.06);
        setP(z.growlBp.frequency, (360 + 300 * T2) * z.r, now, 0.08);
        setP(z.buzzG.gain, T2 * 0.2, now, 0.06);
        setP(z.roar.gain, Math.pow(T2, 1.3) * 1.5, now, 0.06);
        setP(z.hiss.gain, Math.pow(T2, 1.5) * 1.3, now, 0.05);
        setP(z.hissHp.frequency, 3e3 + 1700 * T2, now, 0.08);
      }
      const near = on ? Math.pow(clamp10(1 - s.alt / 7), 1.3) * T2 : 0;
      setP(blast.gain, near * 2.4, now, 0.1);
      setP(blastBp.frequency, 900 + 1300 * s.snow, now, 0.2);
      setP(blastGrainG.gain, 1.2 + 2.4 * (1 - s.snow), now, 0.2);
      setP(send.gain, 0.05 + 0.4 * s.altF, now, 0.4);
    }
  };
}

// src/audio/impacts.js
var B2 = "impacts";
function createImpacts(e) {
  const N3 = e.noise;
  let prevVy = 0, bumpCool = 0, nextBump = 1;
  function land(s, impact, clean) {
    const t = s.now;
    const a = clamp10(impact / 14, 0.05, 1);
    const amp = Math.pow(a, 0.8);
    const snow = smoothstep4(0.22, 0.78, s.snow), sand = 1 - snow;
    const pan = (e.rng() - 0.5) * 0.2;
    const big = smoothstep4(0.55, 1, a);
    if (snow > 0.02) {
      const k = amp * snow;
      const soft = 0.5 + 0.5 * s.depth;
      toneHit(e, B2, { f: 120, f1: 55, glide: 0.07, t, a: 4e-3, d: 0.05 + 0.04 * a, g: 0.7 * k * soft });
      noiseHit(e, B2, { buf: N3.brown, t, type: "lowpass", f: 420, f1: 150, sweep: 0.15, a: 3e-3, d: 0.06 + 0.03 * a, g: 3 * k, send: 0.1 * big });
      noiseHit(e, B2, { buf: N3.grain, rate: 0.7, t: t + 0.012, type: "bandpass", f: 2300, Q: 0.8, a: 6e-3, d: 0.04 + 0.07 * a, g: 5.5 * k, pan });
      noiseHit(e, B2, { buf: N3.white, t: t + 8e-3, type: "bandpass", f: 3400, f1: 1500, sweep: 0.2, Q: 0.9, a: 6e-3, d: 0.035 + 0.05 * a, g: 2 * k, am: { buf: N3.rough, rate: 2.4, depth: 0.7 }, pan });
      noiseHit(e, B2, { buf: N3.pink, t: t + 0.01, type: "bandpass", f: 2600, f1: 900, sweep: 0.5, Q: 0.5, a: 0.03, d: 0.1 + 0.14 * a, g: 1.8 * k * soft, send: 0.15, pan: -pan });
      if (s.ice > 0.35) {
        noiseHit(e, B2, { buf: N3.white, t, type: "highpass", f: 2600, a: 1e-3, d: 0.012, g: 1.2 * k * s.ice });
        noiseHit(e, B2, { buf: N3.white, t, type: "bandpass", f: 2350, Q: 22, a: 1e-3, d: 0.05, g: 5 * k * s.ice });
      }
    }
    if (sand > 0.02) {
      const k = amp * sand;
      toneHit(e, B2, { f: 96, f1: 48, glide: 0.05, t, a: 3e-3, d: 0.04 + 0.03 * a, g: 0.7 * k });
      noiseHit(e, B2, { buf: N3.brown, t, type: "lowpass", f: 380, f1: 140, sweep: 0.1, a: 2e-3, d: 0.045, g: 3.4 * k });
      noiseHit(e, B2, { buf: N3.pink, t, type: "bandpass", f: 700, Q: 0.8, a: 3e-3, d: 0.035, g: 1.3 * k });
      noiseHit(e, B2, { buf: N3.grain, rate: 1.2, t: t + 0.015, type: "bandpass", f: 2900, f1: 2e3, sweep: 0.6, Q: 0.7, a: 0.012, d: 0.14 + 0.2 * a, g: 6 * k, pan });
      noiseHit(e, B2, { buf: N3.pink, t: t + 0.01, type: "bandpass", f: 1900, Q: 0.6, a: 0.015, d: 0.1 + 0.12 * a, g: 1.7 * k, pan: -pan });
    }
    if (big > 0) {
      toneHit(e, B2, { f: 74, f1: 42, glide: 0.18, t, a: 6e-3, d: 0.085, g: 0.5 * big, send: 0.4 });
    }
    if (!clean) {
      noiseHit(e, B2, { buf: N3.white, t: t + 0.01, type: "bandpass", f: 950, Q: 1.2, a: 4e-3, d: 0.07, g: 1.5 * amp, am: { buf: N3.rough, rate: 3, depth: 0.8 } });
      toneHit(e, B2, { f: 130, f1: 60, glide: 0.04, t: t + 0.085, a: 3e-3, d: 0.04, g: 0.4 * amp });
      noiseHit(e, B2, { buf: N3.brown, t: t + 0.085, type: "lowpass", f: 300, a: 3e-3, d: 0.04, g: 1.6 * amp });
    }
  }
  function jump(s) {
    const t = s.now;
    const snow = smoothstep4(0.22, 0.78, s.snow);
    const k = 0.6 + 0.4 * clamp10(s.speed / 20);
    toneHit(e, B2, { f: 215, f1: 118, glide: 0.03, t, a: 2e-3, d: 0.028, g: 0.4 * k });
    noiseHit(e, B2, { buf: N3.white, t, type: "bandpass", f: 1900, Q: 1, a: 1e-3, d: 0.014, g: 1.1 * k });
    noiseHit(e, B2, { buf: N3.white, t: t + 4e-3, type: "highpass", f: lerp5(1500, 3400, snow), a: 0.01, d: 0.07, g: 0.5 * k * clamp10(s.speed / 12, 0.2, 1), am: { buf: N3.grain, rate: 1, depth: 0.5 } });
  }
  function bump2(s, amt) {
    const t = s.now;
    const snow = smoothstep4(0.22, 0.78, s.snow);
    const pan = (e.rng() - 0.5) * 0.5;
    noiseHit(e, B2, { buf: N3.brown, t, type: "lowpass", f: 200 + 120 * e.rng(), a: 4e-3, d: 0.035, g: 2.2 * amt, pan });
    noiseHit(e, B2, { buf: N3.grain, rate: 0.8, t: t + 4e-3, type: "bandpass", f: lerp5(1900, 2800, snow), Q: 0.9, a: 5e-3, d: 0.03, g: 1.1 * amt, pan });
  }
  function bail(s) {
    const t = s.now;
    [[0, 1], [0.14, 0.7], [0.33, 0.45]].forEach(([dt, k]) => {
      toneHit(e, B2, { f: 110 - 20 * k, f1: 45, glide: 0.06, t: t + dt, a: 3e-3, d: 0.05, g: 0.6 * k });
      noiseHit(e, B2, { buf: N3.brown, t: t + dt, type: "lowpass", f: 340, a: 3e-3, d: 0.05, g: 2.6 * k });
      noiseHit(e, B2, { buf: N3.grain, t: t + dt + 0.01, type: "bandpass", f: 2400, Q: 0.8, a: 6e-3, d: 0.07, g: 1.6 * k, pan: (e.rng() - 0.5) * 0.6 });
    });
    noiseHit(e, B2, { buf: N3.pink, t: t + 0.05, type: "bandpass", f: 1500, f1: 700, sweep: 0.6, Q: 0.6, a: 0.05, h: 0.2, d: 0.12, g: 0.8, am: { buf: N3.rough, rate: 1.5, depth: 0.6 } });
  }
  return {
    update(s) {
      bumpCool -= s.dt;
      nextBump -= s.dt;
      const riding = s.present && s.grounded && s.state !== "idle" && s.groundTime > 0.25;
      if (riding) {
        const jolt = Math.abs(s.vy - prevVy);
        if (jolt > 2.2 && bumpCool <= 0) {
          bump2(s, clamp10(jolt / 9, 0.15, 0.8));
          bumpCool = 0.14;
        } else if (nextBump <= 0 && s.speed > 6) {
          bump2(s, (0.06 + 0.16 * e.rng()) * clamp10(s.speed / 25, 0.3, 1));
        }
        if (nextBump <= 0) nextBump = (0.25 + 1.4 * e.rng()) * (22 / Math.max(8, s.speed));
      }
      prevVy = s.vy;
    },
    event(type, data, s) {
      if (type === "land") land(s, data?.impact ?? 5, data?.clean !== false);
      else if (type === "jump") jump(s);
      else if (type === "bail") bail(s);
    }
  };
}

// src/audio/tuning.js
var ROOT = 62;
var PENTATONIC = [0, 2, 4, 7, 9];
function pentatonicStep(i) {
  const n = PENTATONIC.length;
  const o = Math.floor(i / n);
  return PENTATONIC[i - o * n] + 12 * o;
}
function ringStep(noteIndex) {
  const i = Math.max(0, Math.floor(noteIndex || 0));
  return i <= 12 ? i : 8 + (i - 8) % 5;
}
var stepHz = (step2, octave = 0) => midiHz(ROOT + 12 * octave + pentatonicStep(step2));
var GLASS = [
  [1, 1, 1.5],
  [1.0032, 0.45, 1.3],
  [2, 0.42, 0.9],
  [2.76, 0.5, 0.65],
  [4.07, 0.24, 0.45],
  [5.4, 0.28, 0.32],
  [8.2, 0.13, 0.18]
];
var METAL = [
  [1, 1, 1.7],
  [2, 0.5, 1.2],
  [3, 0.26, 0.8],
  [0.5, 0.12, 1],
  [4.02, 0.1, 0.5],
  [5.43, 0.07, 0.3]
];

// src/audio/pickups.js
var B3 = "pickups";
function createPickups(e) {
  const { ctx } = e;
  const N3 = e.noise;
  function note(t, step2, snow, level, o = {}) {
    const pan = o.pan ?? (e.rng() - 0.5) * 0.4;
    const send = o.send ?? 0.4;
    const long = o.long ?? 1;
    if (snow > 0.03) {
      const f = stepHz(step2, 1);
      const k = level * Math.sqrt(snow);
      chime(e, B3, { f, t, g: 0.15 * k, partials: GLASS, decay: long * Math.pow(880 / f, 0.35), pan, send });
      noiseHit(e, B3, { buf: N3.white, t, type: "highpass", f: 6500, a: 8e-4, d: 7e-3, g: 0.5 * k, pan });
    }
    if (snow < 0.97) {
      const f = stepHz(step2, 0);
      const k = level * Math.sqrt(1 - snow);
      chime(e, B3, { f, t, g: 0.2 * k, a: 4e-3, partials: METAL, decay: long * Math.pow(440 / f, 0.3), drop: 22, lp: 5200, trem: { rate: 5.3, depth: 0.1 }, pan, send });
      noiseHit(e, B3, { buf: N3.pink, t, type: "bandpass", f: 760, Q: 1.2, a: 2e-3, d: 0.012, g: 0.9 * k, pan });
    }
  }
  function ring(s, data) {
    const t = s.now;
    const idx2 = Math.max(0, Math.floor(data?.noteIndex ?? 0));
    const len2 = Math.max(1, Math.floor(data?.chainLength ?? 0));
    const step2 = ringStep(idx2);
    const snow = smoothstep4(0.22, 0.78, s.snow);
    const last = data?.chainLength > 1 && idx2 >= len2 - 1;
    const level = (0.8 + 0.2 * clamp10(idx2 / 8)) * 2.2;
    noiseHit(e, B3, { buf: N3.white, t, type: "bandpass", f: 900, f1: 4200, sweep: 0.12, Q: 1.1, a: 0.03, d: 0.04, g: 0.42 });
    note(t, step2, snow, level, { long: last ? 1.6 : 1 });
    if (idx2 >= 5) note(t + 0.012, step2 - 5, snow, level * 0.35);
    if (last) note(t + 0.05, step2 + 3, snow, level * 0.5, { long: 1.6 });
  }
  function chain(s, data) {
    const t = s.now + 0.08;
    const snow = smoothstep4(0.22, 0.78, s.snow);
    const len2 = clamp10((data?.chainLength ?? data?.length ?? 6) / 10, 0.3, 1);
    const run = [0, 2, 3, 5, 7, 8, 10];
    const n = Math.round(4 + 3 * len2);
    for (let i = 0; i < n; i++) note(t + i * 0.052, run[i], snow, 0.55 + 0.3 * (i / n), { pan: -0.5 + i / (n - 1), send: 0.5 });
    const end = t + n * 0.052;
    [[5, 0.6], [8, 0.5], [11, 0.4], [12, 0.45]].forEach(([st, g], i) => note(end + 0.02 * i, st, snow, g * (0.6 + 0.4 * len2), { long: 1.8, pan: (i - 1.5) * 0.3, send: 0.6 }));
    noiseHit(e, B3, { buf: N3.white, t, type: "bandpass", f: 2500, f1: 9500, sweep: n * 0.052 + 0.1, Q: 1.5, a: n * 0.052, d: 0.09, g: 0.5, send: 0.5 });
    toneHit(e, B3, { f: midiHz(ROOT - 12), t: end, a: 0.02, d: 0.2, g: 0.12 * len2, send: 0.3 });
  }
  function beacon(s) {
    const t = s.now;
    toneHit(e, B3, { f: 92, f1: 46, glide: 0.35, t, a: 6e-3, d: 0.22, g: 0.5, send: 0.3 });
    noiseHit(e, B3, { buf: N3.pink, t, type: "lowpass", f: 520, a: 4e-3, d: 0.07, g: 1.6 });
    padVoice(e, B3, { f: midiHz(38), t, a: 1.3, h: 0.7, r: 0.6, lp0: 90, lp1: 1500, lpA: 1.7, lp2: 120, g: 0.2, send: 0.35 });
    padVoice(e, B3, { f: midiHz(45), t: t + 0.35, a: 1.2, h: 0.5, r: 0.6, lp0: 110, lp1: 1500, lpA: 1.5, lp2: 140, g: 0.11, send: 0.35, pan: 0.2 });
    padVoice(e, B3, { f: midiHz(50), t: t + 0.6, a: 1.1, h: 0.4, r: 0.6, lp0: 140, lp1: 1800, lpA: 1.4, lp2: 160, g: 0.08, send: 0.35, pan: -0.2 });
    toneHit(e, B3, { f: midiHz(26), t, a: 1.1, h: 0.8, d: 0.4, g: 0.11 });
    [1, 1.5, 2, 3, 4].forEach((p, i) => {
      const f = midiHz(74) * p;
      const g = 0.05 / Math.sqrt(p);
      const pan = (i % 2 ? 1 : -1) * 0.15 * i;
      toneHit(e, B3, { f, f1: f * 4, glide: 3.3, t: t + 0.25, a: 0.7 + 0.1 * i, h: 0.5, d: 0.42, g, pan, send: 0.6 });
      toneHit(e, B3, { f: f * 1.005, f1: f * 4.03, glide: 3.3, t: t + 0.25, a: 0.7 + 0.1 * i, h: 0.5, d: 0.42, g: g * 0.8, pan: -pan, send: 0.6 });
    });
    noiseHit(e, B3, { buf: N3.white, t: t + 0.25, type: "bandpass", f: 700, f1: 12500, sweep: 3.1, Q: 5, a: 0.9, h: 0.5, d: 0.45, g: 2.4, send: 0.5 });
    noiseHit(e, B3, { buf: N3.pink, t: t + 0.25, type: "bandpass", f: 400, f1: 5e3, sweep: 3.1, Q: 0.9, a: 0.9, h: 0.4, d: 0.4, g: 0.5, send: 0.4 });
    chime(e, B3, { f: stepHz(10, 1), t: t + 2.75, g: 0.07, partials: GLASS, decay: 1.6, pan: -0.2, send: 0.8 });
    chime(e, B3, { f: stepHz(8, 1), t: t + 2.83, g: 0.06, partials: GLASS, decay: 1.6, pan: 0.2, send: 0.8 });
  }
  function allBeacons(s) {
    const t = s.now;
    toneHit(e, B3, { f: 82, f1: 38, glide: 0.5, t, a: 0.01, d: 0.3, g: 0.6, send: 0.5 });
    noiseHit(e, B3, { buf: N3.brown, t, type: "lowpass", f: 220, a: 4e-3, d: 0.22, g: 4 });
    const chord = [38, 45, 50, 54, 57, 64, 66, 69, 74, 76];
    chord.forEach((m, i) => {
      const k = i / (chord.length - 1);
      padVoice(e, B3, {
        f: midiHz(m),
        t: t + 0.25 + i * 0.17,
        a: 2.3 - k * 0.6,
        h: 2.4,
        r: 1.3,
        lp0: 160 + 200 * k,
        lp1: 2200 + 2600 * k,
        lpA: 3.4,
        lp2: 300,
        detune: 6 + 5 * k,
        g: 0.085 - 0.04 * k,
        pan: (i % 2 ? 1 : -1) * 0.65 * k,
        send: 0.5
      });
    });
    toneHit(e, B3, { f: midiHz(26), t: t + 0.2, a: 2.2, h: 2.4, d: 1, g: 0.13 });
    toneHit(e, B3, { f: midiHz(38), t: t + 0.2, a: 2.2, h: 2.4, d: 1, g: 0.13 });
    noiseHit(e, B3, { buf: N3.pink, t: t + 0.3, type: "bandpass", f: 380, f1: 5200, sweep: 3.6, Q: 0.8, a: 3.3, h: 0.4, d: 0.7, g: 0.9, send: 0.6 });
    noiseHit(e, B3, { buf: N3.white, t: t + 1.5, type: "highpass", f: 5e3, a: 2.2, h: 0.6, d: 0.8, g: 0.22, send: 0.5 });
    for (let i = 0; i < 22; i++) {
      const u = (i + e.rng() * 0.8) / 22;
      const at = t + 1.1 + 5.6 * Math.pow(u, 0.85);
      const step2 = 5 + Math.floor(e.rng() * 9);
      const lvl = 0.3 + 0.35 * Math.sin(Math.PI * u);
      note(at, step2, e.rng() < 0.65 ? 1 : 0, lvl, { pan: (e.rng() - 0.5) * 1.5, send: 0.75, long: 1.4 });
    }
  }
  function record(s) {
    const t = s.now;
    [[3, 0], [5, 0.07], [7, 0.14], [8, 0.235]].forEach(([st, dt], i) => {
      note(t + dt, st, 0.7, 0.6 + 0.12 * i, { long: i === 3 ? 1.5 : 0.8, pan: (i - 1.5) * 0.22, send: 0.45 });
    });
    noiseHit(e, B3, { buf: N3.white, t: t + 0.2, type: "highpass", f: 7e3, a: 0.03, d: 0.16, g: 0.2, send: 0.4 });
    toneHit(e, B3, { f: midiHz(50), t, a: 0.01, d: 0.12, g: 0.14 });
  }
  function callout(s) {
    const t = s.now;
    noiseHit(e, "ui", { buf: N3.pink, t, type: "bandpass", f: 600, f1: 3400, sweep: 0.1, Q: 1, a: 0.045, d: 0.035, g: 0.7 });
    toneHit(e, "ui", { f: stepHz(6, 1), f1: stepHz(8, 1), glide: 0.05, t: t + 0.03, a: 4e-3, d: 0.05, g: 0.07 });
  }
  function drop(s) {
    const t = s.now;
    noiseHit(e, "ui", { buf: N3.pink, t, type: "bandpass", f: 240, f1: 4400, sweep: 1, Q: 0.9, a: 1, d: 0.035, g: 2.2, send: 0.4 });
    noiseHit(e, "ui", { buf: N3.white, t: t + 0.4, type: "highpass", f: 6e3, a: 0.6, d: 0.03, g: 0.3 });
    padVoice(e, "ui", { f: midiHz(38), t, a: 1, h: 0, r: 0.25, lp0: 100, lp1: 900, lpA: 1, lp2: 100, g: 0.14, send: 0.4 });
    const b = t + 1.02;
    toneHit(e, "ui", { f: 130, f1: 46, glide: 0.4, t: b, a: 4e-3, d: 0.17, g: 0.7, send: 0.5 });
    noiseHit(e, "ui", { buf: N3.brown, t: b, type: "lowpass", f: 280, a: 3e-3, d: 0.2, g: 4.2 });
    noiseHit(e, "ui", { buf: N3.white, t: b, type: "bandpass", f: 5600, f1: 380, sweep: 1.4, Q: 0.8, a: 0.03, h: 0.1, d: 0.35, g: 1.5, send: 0.5 });
    noiseHit(e, "ui", { buf: N3.pink, t: b, type: "lowpass", f: 3200, f1: 300, sweep: 1.5, a: 0.02, d: 0.45, g: 1.3, send: 0.4 });
  }
  function ui(s, kind) {
    const t = s.now;
    const blip = (f, dt, g = 0.085, d = 0.045) => toneHit(e, "ui", { f, t: t + dt, a: 2e-3, d, g });
    const tk = (g = 0.3) => noiseHit(e, "ui", { buf: N3.white, t, type: "highpass", f: 5200, a: 8e-4, d: 5e-3, g });
    switch (kind) {
      case "select":
      case "confirm":
      case "start":
        tk(0.25);
        blip(stepHz(5, 1), 0);
        blip(stepHz(8, 1), 0.06, 0.095, 0.07);
        break;
      case "back":
      case "cancel":
      case "close":
        tk(0.2);
        blip(stepHz(8, 0), 0);
        blip(stepHz(5, 0), 0.06, 0.08, 0.06);
        break;
      case "toggle":
        tk(0.3);
        blip(stepHz(7, 1), 0, 0.07, 0.035);
        break;
      case "open":
        noiseHit(e, "ui", { buf: N3.pink, t, type: "bandpass", f: 500, f1: 2600, sweep: 0.12, Q: 1, a: 0.05, d: 0.04, g: 0.55 });
        break;
      case "deny":
      case "error":
        blip(stepHz(1, -1), 0, 0.12, 0.06);
        blip(stepHz(0, -1), 0.07, 0.12, 0.08);
        break;
      default:
        tk(0.32);
        blip(stepHz(8, 1), 0, 0.045, 0.012);
    }
  }
  function combo(s, data) {
    const c = Math.max(1, Math.floor(data?.count ?? 1));
    if (c < 2) return;
    const st = Math.min(c - 2, 8);
    toneHit(e, B3, { f: stepHz(st, 1), t: s.now, a: 3e-3, d: 0.04, g: 0.045, send: 0.2 });
    toneHit(e, B3, { f: stepHz(st + 2, 1), t: s.now + 0.05, a: 3e-3, d: 0.06, g: 0.05, send: 0.3 });
  }
  function trick(s) {
    noiseHit(e, B3, { buf: N3.white, t: s.now, type: "bandpass", f: 1400, f1: 4600, sweep: 0.13, Q: 1.2, a: 0.05, d: 0.045, g: 0.5, pan: (e.rng() - 0.5) * 0.8 });
  }
  function respawn(s) {
    noiseHit(e, "ui", { buf: N3.pink, t: s.now, type: "bandpass", f: 3e3, f1: 500, sweep: 0.3, Q: 1, a: 0.04, d: 0.09, g: 0.7, send: 0.3 });
    toneHit(e, "ui", { f: stepHz(5, 0), f1: stepHz(0, 0), glide: 0.2, t: s.now, a: 0.01, d: 0.08, g: 0.06 });
  }
  const near = e.gain(0);
  const nearTrem = e.gain(0.7);
  const tremOsc = ctx.createOscillator();
  tremOsc.frequency.value = 6.3;
  e.mod(tremOsc, 0.3, nearTrem.gain);
  const o1 = ctx.createOscillator();
  o1.frequency.value = stepHz(5, 1);
  const o2 = ctx.createOscillator();
  o2.frequency.value = stepHz(8, 1) * 1.002;
  const o2g = e.gain(0.6);
  o1.connect(nearTrem);
  o2.connect(o2g);
  o2g.connect(nearTrem);
  e.chain(nearTrem, near, e.in.pickups);
  const nearSend = e.gain(0.5);
  near.connect(nearSend);
  nearSend.connect(e.wet.pickups);
  tremOsc.start();
  o1.start();
  o2.start();
  return {
    update(s) {
      const d = s.ringDist;
      const k = d == null ? 0 : Math.pow(clamp10(1 - d / 45), 2);
      setP(near.gain, k * 0.022, s.now, 0.12);
    },
    event(type, data, s) {
      switch (type) {
        case "ring":
          ring(s, data);
          break;
        case "chain":
          chain(s, data);
          break;
        case "beacon":
          beacon(s);
          break;
        case "allBeacons":
          allBeacons(s);
          break;
        case "record":
          record(s);
          break;
        case "callout":
          callout(s);
          break;
        case "drop":
          drop(s);
          break;
        case "ui":
          ui(s, data?.kind);
          break;
        case "combo":
          combo(s, data);
          break;
        case "trick":
          trick(s);
          break;
        case "respawn":
          respawn(s);
          break;
        default:
          return false;
      }
      return true;
    }
  };
}

// src/audio/ambience.js
function createAmbience(e) {
  const { ctx } = e;
  const out = e.in.ambience;
  const send = e.gain(0.35);
  send.connect(e.wet.ambience);
  const pink2 = e.loop(e.noise.pink, { rate: 0.91 });
  const brown2 = e.loop(e.noise.brown, { rate: 1.07 });
  const white2 = e.loop(e.noise.white, { rate: 0.94 });
  const snow = e.gain(0);
  snow.connect(out);
  snow.connect(send);
  const coldHp = e.filter("highpass", 850, 0.5);
  const coldLp = e.filter("lowpass", 4600, 0.5);
  const coldLive = e.gain(0.75);
  e.mod(e.lfo(2), 0.4, coldLive.gain);
  e.mod(e.lfo(5), 0.2, coldLive.gain);
  e.mod(e.lfo(4), 300, coldLp.detune);
  e.chain(pink2, coldHp, coldLp, coldLive, snow);
  const coldLow = e.filter("bandpass", 220, 0.8);
  const coldLowG = e.gain(0.5);
  e.mod(e.lfo(3), 0.3, coldLowG.gain);
  e.chain(brown2, coldLow, coldLowG, snow);
  const whiteM = [e.mono(white2, 0), e.mono(white2, 1)];
  [[98, -0.5, 1], [102, 0.35, 0.8], [105, -0.15, 0.9], [112, 0.6, 0.55]].forEach(([m, pan, lvl], i) => {
    const bp = e.filter("bandpass", midiHz(m), 55);
    const bp2 = e.filter("bandpass", midiHz(m), 18);
    const g = e.gain(lvl * 2);
    e.mod(e.lfo((i * 2 + 1) % 6), lvl * 1.8, g.gain);
    const p = e.pan(pan);
    e.chain(whiteM[i % 2], bp, bp2, g, p, snow);
    e.mod(e.lfo((i + 3) % 6), 12, bp.detune);
  });
  const desert = e.gain(0);
  desert.connect(out);
  desert.connect(send);
  const warmLp = e.filter("lowpass", 430, 0.6);
  const warmHp = e.filter("highpass", 75, 0.6);
  const warmG = e.gain(0.6);
  e.chain(brown2, warmHp, warmLp, warmG);
  const warmBp = e.filter("bandpass", 430, 1.1);
  const warmBpG = e.gain(1.3);
  e.mod(e.lfo(1), 420, warmBp.detune);
  e.chain(pink2, warmBp, warmBpG);
  const warmLive = e.gain(0.75);
  e.mod(e.lfo(3), 0.45, warmLive.gain);
  e.mod(e.lfo(5), 0.2, warmLive.gain);
  warmG.connect(warmLive);
  warmBpG.connect(warmLive);
  warmLive.connect(desert);
  const hissBp = e.filter("bandpass", 5200, 1.1);
  const hissG = e.gain(0.3);
  e.mod(e.lfo(2), 0.3, hissG.gain);
  e.mod(e.lfo(0), 0.12, hissG.gain);
  const hissPan = e.pan(0);
  e.mod(e.lfo(4), 0.7, hissPan.pan);
  e.chain(white2, hissBp, hissG, hissPan, desert);
  const drone = e.gain(0);
  const dronePre = e.gain(0.9);
  const droneSat = ctx.createWaveShaper();
  droneSat.curve = saturationCurve(1.6);
  const droneLp = e.filter("lowpass", 320, 0.5);
  const droneLive = e.gain(0.75);
  e.mod(e.lfo(5), 0.3, droneLive.gain);
  const dronePan = e.pan(0);
  e.mod(e.lfo(4), 0.45, dronePan.pan);
  [[26, 0, 0.5], [38, 0, 0.42], [38, 1.6, 0.36], [45, 0, 0.2], [45, 1.7, 0.18], [54, 0, 0.035]].forEach(([m, cents, g]) => {
    const o = ctx.createOscillator();
    o.frequency.value = midiHz(m);
    o.detune.value = cents;
    const og = e.gain(g);
    o.connect(og);
    og.connect(dronePre);
    o.start();
  });
  e.chain(dronePre, droneSat, droneLp, droneLive, dronePan, drone, out);
  const droneSend = e.gain(0.3);
  drone.connect(droneSend);
  droneSend.connect(e.wet.ambience);
  return {
    update(s) {
      const now = s.now;
      const k = s.biome;
      const mask = 1 - 0.45 * clamp10(s.speed / 28);
      setP(snow.gain, Math.sin(k * Math.PI * 0.5) * 0.3 * mask, now, 0.8);
      setP(desert.gain, Math.cos(k * Math.PI * 0.5) * 0.42 * mask, now, 0.8);
      setP(drone.gain, 0.06 * (1 + 1.2 * s.still), now, 1);
    }
  };
}

// src/audio/music.js
var CHORDS = [
  { name: "Dadd9", bass: 38, notes: [50, 57, 64, 66, 69], next: [1, 2, 3, 4] },
  { name: "Bm11", bass: 35, notes: [47, 54, 57, 62, 64], next: [0, 2, 4] },
  { name: "Gmaj9", bass: 31, notes: [43, 50, 57, 59, 66], next: [0, 3, 4] },
  { name: "A6sus", bass: 33, notes: [45, 52, 57, 59, 62], next: [0, 1, 2] },
  { name: "Em11", bass: 40, notes: [52, 59, 62, 66, 69], next: [0, 2, 3] }
];
function createMusic(e) {
  const B4 = "music";
  let on = false, nextChord = 0, nextNote = 0, chord = 0, started = false;
  function playChord(t, c) {
    const len2 = 13 + e.rng() * 5;
    const bright = 1100 + e.rng() * 1100;
    c.notes.forEach((m, i) => {
      if (i > 0 && e.rng() < 0.18) return;
      const oct = i >= 3 && e.rng() < 0.3 ? 12 : 0;
      padVoice(e, B4, {
        f: midiHz(m + oct),
        t: t + i * 0.35 + e.rng() * 0.4,
        a: 4.5 + e.rng() * 2,
        h: len2 - 7,
        r: 1.7,
        lp0: 180,
        lp1: bright * (1 + 0.25 * i),
        lpA: 6 + e.rng() * 3,
        lp2: 220,
        detune: 5 + 3 * e.rng(),
        wave: i % 2 ? "triangle" : "sawtooth",
        g: (i % 2 ? 0.095 : 0.055) * (1 - 0.08 * i),
        pan: (i - 2) * 0.28,
        send: 0.55
      });
    });
    toneHit(e, B4, { f: midiHz(c.bass), t: t + 0.6, a: 3.5, h: len2 - 7, d: 1.4, g: 0.045, send: 0.2 });
    toneHit(e, B4, { f: midiHz(c.bass + 12), t: t + 0.6, a: 3.5, h: len2 - 7, d: 1.4, g: 0.035, send: 0.2 });
    return len2;
  }
  return {
    setOn(v) {
      on = !!v;
      if (!on) started = false;
    },
    update(s) {
      if (!on) return;
      const now = s.now;
      if (!started) {
        started = true;
        nextChord = now + 0.2;
        nextNote = now + 6 + e.rng() * 5;
      }
      if (now + 1 >= nextChord) {
        const len2 = playChord(nextChord, CHORDS[chord]);
        const opts = CHORDS[chord].next;
        chord = opts[Math.floor(e.rng() * opts.length)];
        nextChord += len2 - 4.5;
      }
      if (now + 1 >= nextNote) {
        const step2 = 3 + Math.floor(e.rng() * 8);
        chime(e, B4, { f: stepHz(step2, 1), t: nextNote, g: 0.035, a: 0.01, partials: GLASS, decay: 2.2, pan: (e.rng() - 0.5) * 1.2, send: 0.9 });
        if (e.rng() < 0.4) chime(e, B4, { f: stepHz(step2 + 2, 1), t: nextNote + 0.45 + e.rng() * 0.3, g: 0.025, a: 0.01, partials: GLASS, decay: 2.2, pan: (e.rng() - 0.5) * 1.2, send: 0.9 });
        nextNote += 4 + e.rng() * 9;
      }
    }
  };
}

// src/audio/index.js
var BUS_NAMES = ["board", "wind", "jet", "impacts", "pickups", "ambience", "ui", "music"];
var TRIM = { board: -9.5, wind: -12, jet: -5.5, impacts: 2, pickups: 0, ambience: -10, ui: 2, music: -3 };
var GAMEPLAY = -1.94;
var SIM_SOUNDS = 0.8;
var trimOf = (name) => dB(TRIM[name] + (name === "music" ? 0 : GAMEPLAY));
var GLUE_MAKEUP = -4.07;
var DRIVE = 1;
var OUTPUT_TRIM = -1.5;
function createAudio(opts = {}) {
  let ctx = opts.context || null;
  let graph = null;
  let unlocked = false;
  const rng2 = mulberry323(opts.seed ?? 984443);
  const buses = {};
  const levels = {};
  const state = { master: opts.master ?? 1, muted: false, music: false };
  const track = { url: null, level: 0.5, el: null, gain: null, wired: false, paused: false };
  const external = { fn: null, levels: { board: 0, impacts: 0.3 * SIM_SOUNDS }, restoreAt: 0, applied: false, music: false };
  const s = {
    now: 0,
    dt: 1 / 60,
    present: false,
    grounded: false,
    state: "idle",
    speed: 0,
    airspeed: 0,
    vy: 0,
    carve: 0,
    x: 0,
    y: 0,
    alt: 0,
    altF: 0,
    still: 0,
    snow: 1,
    ice: 0,
    depth: 0.7,
    biome: 1,
    jetOn: false,
    thrust: 0,
    fuel: 1,
    jetEmpty: false,
    ringDist: null,
    groundTime: 0,
    airTime: 0
  };
  let lastNow = -1, musicLevel = 0;
  function build2() {
    if (graph || !ctx) return;
    const noise = makeNoiseSet(ctx, rng2);
    const mix3 = ctx.createGain();
    mix3.gain.value = dB(DRIVE);
    const subsonic = ctx.createBiquadFilter();
    subsonic.type = "highpass";
    subsonic.frequency.value = 28;
    subsonic.Q.value = 0.7;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -20;
    comp.knee.value = 14;
    comp.ratio.value = 2.2;
    comp.attack.value = 0.012;
    comp.release.value = 0.24;
    const unglue = ctx.createGain();
    unglue.gain.value = dB(GLUE_MAKEUP);
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -2;
    limiter.knee.value = 1;
    limiter.ratio.value = 20;
    limiter.attack.value = 1e-3;
    limiter.release.value = 0.08;
    const trim = ctx.createGain();
    trim.gain.value = dB(OUTPUT_TRIM);
    const ceiling = ctx.createWaveShaper();
    ceiling.curve = ceilingCurve(0.82, 0.97);
    const master = ctx.createGain();
    master.gain.value = 0;
    mix3.connect(subsonic);
    subsonic.connect(comp);
    comp.connect(unglue);
    unglue.connect(limiter);
    limiter.connect(trim);
    trim.connect(ceiling);
    ceiling.connect(master);
    master.connect(ctx.destination);
    const reverb = createReverb(ctx, rng2);
    reverb.setDecay(9);
    reverb.output.connect(mix3);
    const lfoPeriods = [7.3, 11.9, 17.7, 26.3, 41, 67];
    const e = {
      ctx,
      rng: rng2,
      noise,
      in: {},
      wet: {},
      // one-shots start a few ms ahead on a live context, so a late audio callback cannot eat their attack
      lead: typeof ctx.startRendering === "function" ? 0 : 6e-3,
      gain(v = 1) {
        const g = ctx.createGain();
        g.gain.value = v;
        return g;
      },
      filter(type, f, q = 0.7, gainDb = 0) {
        const b = ctx.createBiquadFilter();
        b.type = type;
        b.frequency.value = f;
        b.Q.value = q;
        b.gain.value = gainDb;
        return kRate(b);
      },
      pan(v = 0) {
        const p = ctx.createStereoPanner();
        p.pan.value = v;
        p.pan.automationRate = "k-rate";
        return p;
      },
      /** A looping noise source, already running, starting at a random place in the buffer. */
      loop(buffer3, o = {}) {
        const src = ctx.createBufferSource();
        src.buffer = buffer3;
        src.loop = true;
        src.playbackRate.value = o.rate ?? 1;
        src.start(0, rng2() * buffer3.duration);
        return src;
      },
      chain(...nodes) {
        for (let i = 0; i < nodes.length - 1; i++) nodes[i].connect(nodes[i + 1]);
        return nodes[nodes.length - 1];
      },
      /** source * depth -> AudioParam (adds to the param's own value). Returns the depth gain. */
      mod(source, depth2, param) {
        const g = ctx.createGain();
        g.gain.value = depth2;
        source.connect(g);
        g.connect(param);
        return g;
      },
      lfo(i) {
        return lfos[i % lfos.length];
      },
      /** One channel of a stereo node as a mono signal: half the filter work for layers that get panned anyway. */
      mono(node, ch = 0) {
        const sp = ctx.createChannelSplitter(2);
        const g = ctx.createGain();
        node.connect(sp);
        sp.connect(g, ch);
        return g;
      }
    };
    const lfos = lfoPeriods.map((p) => e.loop(noise.lfo, { rate: noise.lfo.duration / p }));
    const wetMirror = {};
    for (const name of BUS_NAMES) {
      const fader = ctx.createGain();
      fader.gain.value = levels[name] ?? 1;
      const pre = ctx.createGain();
      pre.gain.value = trimOf(name);
      const wet = ctx.createGain();
      wet.gain.value = trimOf(name);
      pre.connect(fader);
      fader.connect(mix3);
      wet.connect(reverb.input);
      e.in[name] = pre;
      e.wet[name] = wet;
      buses[name] = fader;
      wetMirror[name] = wet;
    }
    const musicFade = ctx.createGain();
    musicFade.gain.value = 0;
    buses.music.disconnect();
    buses.music.connect(musicFade);
    musicFade.connect(mix3);
    const makers = {
      board: createBoard,
      wind: createWind,
      jet: createJet2,
      impacts: createImpacts,
      pickups: createPickups,
      ambience: createAmbience,
      music: createMusic
    };
    const modules = {};
    for (const k in makers) if (!opts.modules || opts.modules.includes(k)) modules[k] = makers[k](e);
    modules.music?.setOn(state.music);
    graph = { mix: mix3, comp, limiter, master, reverb, e, modules, wetMirror, musicFade, analyser: null };
    master.gain.setTargetAtTime(state.muted ? 0 : state.master, ctx.currentTime, 0.08);
  }
  function startTrack() {
    if (!track.url || !graph || !unlocked) return;
    if (!track.el) {
      const el = new Audio();
      el.loop = true;
      el.preload = "auto";
      track.el = el;
      fetch(track.url).then((r) => r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))).then((b) => {
        if (track.el !== el) return;
        el.src = URL.createObjectURL(b);
        if (!track.paused) el.play().catch(() => {
        });
      }).catch(() => {
        if (track.el === el) {
          track.el = null;
          track.url = null;
          applyExternal(0.5);
        }
      });
    }
    if (!track.wired) {
      try {
        track.gain = ctx.createGain();
        track.gain.gain.value = track.level;
        ctx.createMediaElementSource(track.el).connect(track.gain);
        track.gain.connect(graph.mix);
        track.wired = true;
      } catch {
      }
    }
    if (track.el.src && !track.paused) track.el.play().catch(() => {
    });
  }
  function applyExternal(t = 0.3) {
    if (!external.fn || !unlocked) return;
    const lv = { ...external.levels };
    if (state.music || track.url) {
      lv.music = 0;
      external.music = true;
    } else if (external.music) lv.music = 1;
    for (const [bus, level] of Object.entries(lv)) {
      try {
        external.fn(bus, level, t);
      } catch {
      }
    }
    external.applied = true;
  }
  function readFrame(frame2, extras) {
    const r = frame2?.rider;
    const now = ctx.currentTime;
    s.now = now;
    s.dt = clamp10(num2(frame2?.dt, lastNow < 0 ? 1 / 60 : now - lastNow), 0, 0.1);
    lastNow = now;
    s.present = !!r?.present || !!r && r.present === void 0;
    const pos = r?.position, vel = r?.velocity;
    const vx = num2(vel?.[0]), vy = num2(vel?.[1]), vz = num2(vel?.[2]);
    s.x = num2(pos?.[0]);
    s.y = num2(pos?.[1]);
    s.vy = s.present ? vy : 0;
    s.airspeed = s.present ? Math.hypot(vx, vy, vz) : 0;
    s.speed = s.present ? num2(r?.speed, Math.hypot(vx, vz)) : 0;
    s.grounded = s.present && !!r?.grounded;
    s.state = s.present ? r?.state || (s.grounded ? "ride" : "air") : "idle";
    s.carve = s.present ? clamp10(num2(r?.carve), -1, 1) : 0;
    s.airTime = num2(r?.airTime);
    s.groundTime = s.grounded ? s.groundTime + s.dt : 0;
    const surf = extras?.surface;
    s.snow = clamp10(num2(surf?.snow, snowWeight(s.x)));
    s.ice = clamp10(num2(surf?.ice));
    s.depth = clamp10(num2(surf?.depth, 0.7));
    s.biome = snowWeight(s.x, 110);
    s.alt = Math.max(0, num2(extras?.altitude, s.grounded ? 0 : s.y));
    s.altF = s.present ? smoothstep4(10, 95, s.alt) : 0;
    s.still = s.present ? smoothstep4(0.68 * CEILING, 0.97 * CEILING, s.y) : 0;
    const d = extras?.nearestRingDist;
    s.ringDist = typeof d === "number" && Number.isFinite(d) ? d : null;
    const jet = frame2?.jet;
    s.jetOn = s.present && !!jet?.on;
    s.thrust = clamp10(num2(jet?.thrust, s.jetOn ? 1 : 0));
    s.fuel = clamp10(num2(jet?.fuel, 1));
    s.jetEmpty = false;
  }
  const audio = {
    buses,
    get context() {
      return ctx;
    },
    get unlocked() {
      return unlocked;
    },
    get state() {
      return s;
    },
    /**
     * Call during loading: creates the context (it waits, suspended, for the first key) and builds the
     * graph and its synthesized sounds, so unlock() on the first key only resumes. That key used to pay
     * for both, a frame of 40+ ms. Safe to repeat; nothing sounds until unlock().
     */
    prepare() {
      if (!ctx) {
        const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AC) return audio;
        try {
          ctx = new AC({ latencyHint: "interactive" });
        } catch {
          return audio;
        }
        if (ctx.state === "running" && typeof ctx.suspend === "function") ctx.suspend().catch(() => {
        });
      }
      build2();
      return audio;
    },
    /** Call from the first key or pointer event. Creates / resumes the context. Safe to repeat. */
    unlock() {
      if (!ctx) {
        const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
        if (!AC) return audio;
        ctx = new AC({ latencyHint: "interactive" });
      }
      build2();
      unlocked = true;
      if (ctx.state === "suspended" && typeof ctx.resume === "function" && !opts.context) ctx.resume().catch(() => {
      });
      if (!external.applied) applyExternal();
      startTrack();
      return audio;
    },
    /** Once per rendered frame. `frame` is the SimFrame; all of `extras` is optional. */
    update(frame2, extras) {
      if (!graph || !unlocked) return;
      readFrame(frame2, extras);
      const g = graph, now = s.now;
      const evs = frame2?.events;
      if (evs) {
        for (let i = 0; i < evs.length; i++) {
          const ev = evs[i];
          if (ev.type === "jet") {
            if (ev.phase === "empty") s.jetEmpty = true;
          } else if (ev.type === "jump" || ev.type === "land" || ev.type === "bail") g.modules.impacts?.event(ev.type, ev, s);
          else if (ev.type === "bonk") g.modules.impacts?.event("land", { impact: Math.min(16, 4 + ev.speed * 0.6), clean: false }, s);
          else g.modules.pickups?.event(ev.type, ev, s);
        }
      }
      for (const k in g.modules) g.modules[k].update(s);
      setP(g.reverb.output.gain, 0.5 + 0.5 * s.altF, now, 0.5);
      musicLevel += ((state.music ? 1 : 0) - musicLevel) * Math.min(1, s.dt / (state.music ? 1.2 : 0.7));
      setP(g.musicFade.gain, musicLevel, now, 0.1);
      for (const name of BUS_NAMES) {
        const v = buses[name].gain.value * trimOf(name) * (name === "music" ? musicLevel : 1);
        setP(g.wetMirror[name].gain, v, now, 0.03);
      }
      if (external.restoreAt && now >= external.restoreAt) {
        external.restoreAt = 0;
        applyExternal(1.5);
      }
    },
    /**
     * One-shots from the game layer: 'ring' { noteIndex, chainLength }, 'chain' { chainLength },
     * 'beacon', 'allBeacons', 'record', 'callout', 'ui' { kind }, 'drop'.
     * (The SimFrame events 'jump', 'land', 'jet', 'trick', 'combo', 'bail', 'respawn' are read
     * from frame.events inside update(); they can also be sent here by hand.)
     */
    event(type, data) {
      if (!graph || !unlocked) return;
      s.now = ctx.currentTime;
      const g = graph;
      if (type === "jump" || type === "land" || type === "bail") g.modules.impacts?.event(type, data, s);
      else g.modules.pickups?.event(type, data, s);
      if (type === "allBeacons" && external.fn && !state.music) {
        try {
          external.fn("music", 0.35, 0.6);
        } catch {
        }
        external.restoreAt = s.now + 8;
        external.music = true;
      }
    },
    setMaster(v) {
      state.master = clamp10(num2(v, 1), 0, 1.5);
      if (graph) graph.master.gain.setTargetAtTime(state.muted ? 0 : state.master, ctx.currentTime, 0.05);
    },
    setMuted(b) {
      state.muted = !!b;
      if (graph) graph.master.gain.setTargetAtTime(state.muted ? 0 : state.master, ctx.currentTime, 0.03);
    },
    /** The generative pad bed. Off by default: the simulation's radio plays music in play mode. */
    setMusic(b) {
      state.music = !!b;
      if (graph) graph.modules.music?.setOn(state.music);
      applyExternal(1.5);
    },
    /**
     * A music file to loop under the game (null stops it). It starts with the first unlock, follows
     * mute, master and pause, and silences the simulation's own radio while it plays.
     */
    setTrack(url, o = {}) {
      if (track.el && url !== track.url) {
        try {
          track.el.pause();
        } catch {
        }
        track.el = null;
        track.wired = false;
      }
      track.url = url || null;
      if (o.level != null) track.level = clamp10(num2(o.level, 0.5), 0, 1.5);
      if (track.gain) track.gain.gain.setTargetAtTime(track.level, ctx.currentTime, 0.1);
      startTrack();
      if (unlocked) applyExternal(1);
      return audio;
    },
    /** Bus level that also works before the graph exists (audio.buses is empty until unlock). */
    setBus(name, v, t = 0.05) {
      levels[name] = v;
      if (graph && buses[name]) buses[name].gain.setTargetAtTime(v, ctx.currentTime, t);
    },
    /**
     * Hook for the other audio engine on the page. `fn(bus, level, seconds)` is called with the
     * levels we want its buses at: board 0 and impacts 0.3 once we are running (our surface
     * and landing sounds replace the skateboard's), music 0 while our own bed plays, and a
     * short music dip under the all-beacons bloom. Change audio.externalLevels to taste.
     */
    duckExternal(fn) {
      external.fn = typeof fn === "function" ? fn : null;
      external.applied = false;
      if (unlocked) applyExternal();
      return audio;
    },
    externalLevels: external.levels,
    /** Pauses / resumes the whole context (tab hidden, pause menu). Live contexts only. */
    setPaused(b) {
      if (!ctx || opts.context || !unlocked) return;
      track.paused = !!b;
      if (track.el && track.el.src) {
        if (b) track.el.pause();
        else track.el.play().catch(() => {
        });
      }
      if (b && ctx.state === "running") ctx.suspend().catch(() => {
      });
      else if (!b && ctx.state === "suspended") ctx.resume().catch(() => {
      });
    },
    /** An AnalyserNode on the final output (for meters / the test page). Created on first use. */
    analyser() {
      if (!graph) return null;
      if (!graph.analyser) {
        graph.analyser = ctx.createAnalyser();
        graph.analyser.fftSize = 2048;
        graph.master.connect(graph.analyser);
      }
      return graph.analyser;
    },
    /** Internals for tests and tuning. Not a stable API. */
    get _graph() {
      return graph;
    },
    get _track() {
      return track;
    },
    /** True while a background track is set (the simulation's radio should stay quiet). */
    get hasTrack() {
      return !!track.url;
    },
    dispose() {
      if (track.el) {
        try {
          track.el.pause();
        } catch {
        }
        track.el = null;
        track.wired = false;
      }
      if (ctx && !opts.context && typeof ctx.close === "function") {
        ctx.close().catch(() => {
        });
      }
      ctx = null;
      graph = null;
      unlocked = false;
    }
  };
  if (opts.context) build2();
  return audio;
}

// src/play.js
init_space();

// src/host.js
var CONTROL = "input, select, textarea, button, a[href]";
var SCROLL_KEYS = /* @__PURE__ */ new Set(["Tab", "Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "PageUp", "PageDown", "Home", "End"]);
function connectHost(signal) {
  const og = window.OpenGame?.og;
  const host2 = {
    on: !!og,
    /** true inside the page's frame: the page has the full-screen button, the game gives its own up */
    embedded: !!og && window.self !== window.top,
    paused: false,
    muted: false,
    /** call once, on the first frame the player can act in */
    ready() {
      try {
        og?.ready();
      } catch {
      }
    },
    onPause(fn) {
      listeners.pause.push(fn);
      if (host2.paused) fn(true);
    },
    onMute(fn) {
      listeners.mute.push(fn);
      if (host2.muted) fn(true);
    },
    /** from a click or a key press; false when there is no page to ask */
    fullscreen() {
      if (!host2.embedded) return false;
      try {
        if (!og.fullscreen.active) og.fullscreen.request();
      } catch {
      }
      return true;
    }
  };
  const listeners = { pause: [], mute: [] };
  if (!og) return host2;
  try {
    og.init();
  } catch {
  }
  try {
    const unsubscribe = og.onPause((p) => {
      host2.paused = !!p;
      for (const fn of listeners.pause) fn(host2.paused);
    });
    signal?.addEventListener("abort", unsubscribe, { once: true });
  } catch {
  }
  try {
    const unsubscribe = og.audio.onHostMute((m) => {
      host2.muted = !!m;
      for (const fn of listeners.mute) fn(host2.muted);
    });
    signal?.addEventListener("abort", unsubscribe, { once: true });
  } catch {
  }
  const control = (t) => t instanceof Element && !!t.closest(CONTROL);
  const held = /* @__PURE__ */ new Map();
  window.addEventListener("keydown", (e) => {
    if (e.isTrusted) held.set(e.code, e);
    if (SCROLL_KEYS.has(e.code) && !control(e.target)) e.preventDefault();
  }, { capture: true, signal });
  window.addEventListener("keyup", (e) => {
    if (e.isTrusted) held.delete(e.code);
  }, { capture: true, signal });
  const release2 = () => {
    for (const down of held.values()) {
      const target = down.target instanceof Node && down.target.isConnected ? down.target : document;
      target.dispatchEvent(new KeyboardEvent("keyup", { code: down.code, key: down.key, keyCode: down.keyCode, which: down.which, bubbles: true }));
    }
    held.clear();
  };
  window.addEventListener("blur", release2, { signal });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) release2();
  }, { signal });
  window.addEventListener("wheel", (e) => {
    if (!control(e.target)) e.preventDefault();
  }, { passive: false, capture: true, signal });
  if (host2.embedded) document.documentElement.classList.add("is-embedded");
  return host2;
}

// src/render/autores.js
var LATE_MS = 22;
var GAP_MS = 250;
var STEPS = [1, 0.85, 0.72, 0.6];
var WINDOW_MS = 1e3;
var DOWN_IF = 0.2;
var DOWN_AFTER = 2;
var UP_IF = 0.02;
var UP_AFTER = 6;
var UP_AFTER_MAX = 96;
var SETTLE_MS = 1500;
var FAILED_IF_WITHIN = 4e3;
var MUST_GAIN = 0.1;
var HOLD_MS = 18e4;
function createAutoRes({ apply, steps = STEPS, enabled = true } = {}) {
  let step2 = 0, last = 0, settleUntil = 0;
  let winStart = 0, n = 0, late = 0, sum = 0, slowRun = 0, roomRun = 0;
  let fullMean = 0, floorCheck = false, holdUntil = 0;
  let upAfter = UP_AFTER, lastUp = -Infinity;
  const history = [];
  function set(i, now, why) {
    step2 = i;
    settleUntil = now + SETTLE_MS;
    slowRun = roomRun = 0;
    winStart = 0;
    history.push({ t: Math.round(now), scale: steps[i], why });
    if (history.length > 40) history.shift();
    apply(steps[i]);
  }
  function judge(now) {
    const share = late / Math.max(1, n), mean = sum / Math.max(1, n);
    if (floorCheck) {
      floorCheck = false;
      if (fullMean && mean > fullMean * (1 - MUST_GAIN)) {
        holdUntil = now + HOLD_MS;
        set(0, now, `no gain: ${fullMean.toFixed(1)} -> ${mean.toFixed(1)} ms`);
        return;
      }
    }
    if (share > DOWN_IF) {
      slowRun++;
      roomRun = 0;
    } else {
      slowRun = 0;
      roomRun = share < UP_IF ? roomRun + 1 : 0;
    }
    if (slowRun >= DOWN_AFTER && step2 < steps.length - 1 && now >= holdUntil) {
      if (now - lastUp < FAILED_IF_WITHIN) upAfter = Math.min(UP_AFTER_MAX, upAfter * 2);
      if (step2 === 0) fullMean = mean;
      set(step2 + 1, now, `slow: ${Math.round(share * 100)}% late, ${mean.toFixed(1)} ms`);
      floorCheck = step2 === steps.length - 1;
    } else if (roomRun >= upAfter && step2 > 0) {
      lastUp = now;
      set(step2 - 1, now, "room");
    }
  }
  return {
    get scale() {
      return steps[step2];
    },
    get step() {
      return step2;
    },
    get enabled() {
      return enabled;
    },
    set enabled(v) {
      enabled = !!v;
      if (!enabled && step2) set(0, performance.now(), "off");
    },
    history,
    /** Once per drawn frame, with performance.now() (or the rAF timestamp). */
    tick(now) {
      const dt = last ? now - last : 0;
      last = now;
      if (!enabled || !dt || dt > GAP_MS || now < settleUntil) return;
      if (!winStart) {
        winStart = now;
        n = late = sum = 0;
        return;
      }
      n++;
      sum += dt;
      if (dt > LATE_MS) late++;
      if (now - winStart >= WINDOW_MS) {
        judge(now);
        winStart = now;
        n = late = sum = 0;
      }
    },
    /** Back to full resolution and forget what was learnt (after a quality change). */
    reset() {
      upAfter = UP_AFTER;
      lastUp = -Infinity;
      holdUntil = 0;
      set(0, performance.now(), "reset");
    }
  };
}

// src/play.js
var query = new URLSearchParams(location.search);
var noMusic = !!document.querySelector('meta[name="fb-music"][content="off"]');
var canvas = document.getElementById("fb");
var uiRoot = document.getElementById("fb-ui");
var graphicsStatus = "ready";
var TRICK_NAMES = [
  [/Varial Kickflip/g, "Heel Tweak"],
  [/360 Flip/g, "Toe Tweak"],
  [/Kickflip/g, "Frontside Shifty"],
  [/Impossible/g, "Nose Poke"],
  [/Hardflip/g, "Tail Poke"],
  [/(360 )?Shuv(-it)?/g, "Backside Shifty"],
  [/Darkslide/g, "Boardslide"],
  [/Nose Casper/g, "Nose Press"],
  [/Casper/g, "Tail Press"],
  [/Primo/g, "Rail"],
  [/Nose Manual/g, "Nose Butter"],
  [/Manual/g, "Tail Butter"],
  [/Ollie/g, "Pop"]
];
var snowName = (n) => TRICK_NAMES.reduce((s, [re, to]) => s.replace(re, to), String(n ?? ""));
async function runAlpinePlayBoot(host) {
  const bootGuard = window.__PM_ALPINE_BOOT__ ?? null;
  const bootToken = bootGuard?.token ?? null;
  const isBootCancelled = () =>
    window.__PM_ALPINE_BOOT_ABORT__ === true ||
    Boolean(bootGuard?.aborted || bootGuard?.signal?.aborted) ||
    (bootToken !== null && Boolean(window.__PM_ALPINE_BOOT__) && window.__PM_ALPINE_BOOT__.token !== bootToken);
  if (isBootCancelled() || !canvas || !uiRoot) return;
  const runtime = { ready: false, error: null };
  window.__fb = runtime;

  let stage = null;
  let picture = null;
  let sim = null;
  let audio = null;
  let ui = null;
  let removeEscGuard = null;
  let stopSimLoop = null;
  let saveGame = null;
  const boundListeners = [];
  const addManagedListener = (target, type, fn, opts) => {
    target.addEventListener(type, fn, opts);
    boundListeners.push(() => target.removeEventListener(type, fn, opts));
  };
  const disposedObjects = new WeakSet();
  function disposeGraphics(targetStage, targetPicture) {
    if (targetPicture && !disposedObjects.has(targetPicture)) {
      disposedObjects.add(targetPicture);
      try {
        targetPicture.dispose?.();
      } catch (error) {
        console.warn("[alpine-drift] Could not release the old scene:", error);
      }
    }
    if (targetStage && !disposedObjects.has(targetStage)) {
      disposedObjects.add(targetStage);
      try {
        targetStage.dispose?.();
      } catch (error) {
        console.warn("[alpine-drift] Could not release the old renderer:", error);
      }
    }
  }
  function teardownBoot() {
    if (bootGuard?.signal.reason === "pagehide" && saveGame) {
      try { saveGame(); } catch {}
      saveGame = null;
    }
    if (stopSimLoop) {
      const stop = stopSimLoop;
      stopSimLoop = null;
      try { stop(); } catch {}
    }
    while (boundListeners.length > 0) {
      try { boundListeners.pop()(); } catch {}
    }
    if (removeEscGuard) {
      const rmEsc = removeEscGuard;
      removeEscGuard = null;
      try { rmEsc(); } catch {}
    }
    if (ui) {
      const currentUi = ui;
      ui = null;
      try { currentUi.dispose?.(); } catch {}
    }
    if (audio) {
      const currentAudio = audio;
      audio = null;
      try { currentAudio.dispose?.(); } catch {}
    }
    if (sim) {
      const currentSim = sim;
      sim = null;
      try { currentSim.dispose?.(); } catch {}
    }
    const currentStage = stage;
    const currentPicture = picture;
    stage = null;
    picture = null;
    if (currentStage || currentPicture) {
      disposeGraphics(currentStage, currentPicture);
    }
    if (window.__fb === runtime) {
      runtime.ready = false;
      runtime.aborted = true;
      delete window.__fb;
    }
  }
  bootGuard?.registerCleanup?.(teardownBoot);
  if (bootGuard?.signal) {
    bootGuard.signal.addEventListener("abort", teardownBoot, { once: true });
  }

  try {
    let titleCamera = function(t) {
      const sp = world.features.spawn;
      const z = HALF_L - 70 - t * 5 % 220, a = 0.25 * Math.sin(t * 0.07);
      eye.set(sp.x + 26 * Math.sin(t * 0.05), R - 46 + 8 * Math.sin(t * 0.09), z);
      at.set(sp.x, R - 70, z - 160);
      upv.set(Math.sin(a), Math.cos(a), 0);
      m4.lookAt(eye, at, upv).setPosition(eye);
      m4.toArray(titleView.matrixWorld);
      titleView.originX = eye.x;
    }, openingDive = function() {
      const sp = world.features.spawn, h = sp.heading, fx2 = -Math.sin(h), fz = -Math.cos(h);
      const back = 6, fwd = 3, down = 20;
      sim.setFuel(1);
      sim.teleport(sp.x - fx2 * back, sp.y, sp.z - fz * back, h, { air: true, flying: true, velocity: [fx2 * fwd, -down, fz * fwd] });
    }, start = function() {
      if (started || graphicsStatus !== "ready" || isBootCancelled()) return;
      started = true;
      playTick = 0;
      blend = 1;
      window.dispatchEvent(new CustomEvent("fb:started"));
      audio.unlock();
      simAudio(isMuted());
      sim.setControl(true);
      sim.setFuel(1);
      if (query.has("drop")) openingDive();
      picture.sky.snap?.();
    }, mouseLook = function(f, dt) {
      const r = f.rider;
      look2.idle += dt;
      const flying = !!f.jet?.flying, aiming = flying && (locked() || look2.idle < 1.6);
      const free = flying && r.present && (locked() || query.has("strafe"));
      let camHeading = r.heading;
      if (r.present) {
        m4.fromArray(f.view.matrixWorld).decompose(lp, lq, one3);
        lv.set(0, 0, -1).applyQuaternion(lq);
        const theirs = Math.hypot(lv.x, lv.z) > 1e-3 ? Math.atan2(-lv.x, -lv.z) : r.heading;
        if (free) {
          if (!look2.free) {
            look2.free = true;
            look2.abs = theirs + look2.sy;
            look2.set = look2.yaw;
          }
          for (const ev of f.events) if (ev.type === "axis") look2.abs = -look2.abs;
          look2.abs = wrapA(look2.abs + wrapA(look2.yaw - look2.set));
          look2.yaw = look2.sy = look2.set = wrapA(look2.abs - theirs);
          camHeading = look2.abs;
        } else {
          look2.free = false;
          if (flying && aiming) {
            let dh = r.heading - look2.lastHeading;
            dh = wrapA(dh);
            if (Math.abs(dh) < 0.5) {
              look2.yaw -= dh;
              look2.sy -= dh;
            }
          }
          camHeading = theirs + look2.sy;
        }
      }
      look2.lastHeading = r.heading;
      const steer = free ? wrapA(camHeading - r.heading) : look2.sy;
      sim.setAim(Math.max(-1.2, Math.min(1.3, look2.sp)), Math.max(-1, Math.min(1, steer * AIM_STEER)), aiming || free, camHeading, free);
      if (!flying && r.agl < 3 && look2.pitch > 0.5) look2.pitch = 0.5;
      if (look2.idle > 1.6 && r.speed > 3 && !free && !(flying && locked())) {
        const k = Math.min(1, dt * 2.2);
        look2.yaw -= look2.yaw * k;
        look2.pitch -= look2.pitch * k;
      }
      const e = Math.min(1, dt * 18);
      let dy = look2.yaw - look2.sy;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      look2.sy += dy * e;
      look2.sp += (look2.pitch - look2.sp) * e;
      look2.sz += (look2.zoom - look2.sz) * Math.min(1, dt * 10);
      if (!r.present || Math.abs(look2.sy) < 1e-4 && Math.abs(look2.sp) < 1e-4 && Math.abs(look2.sz - 1) < 1e-3) return;
      m4.fromArray(f.view.matrixWorld).decompose(lp, lq, one3);
      lpivot.set(r.position[0], r.position[1] + 1, r.position[2]);
      lv.copy(lp).sub(lpivot);
      lq2.setFromAxisAngle(Y_AXIS, look2.sy);
      lv.applyQuaternion(lq2);
      lq.premultiply(lq2);
      lright.set(1, 0, 0).applyQuaternion(lq);
      lright.y = 0;
      if (lright.lengthSq() > 1e-6) {
        lq2.setFromAxisAngle(lright.normalize(), look2.sp);
        lv.applyQuaternion(lq2);
        lq.premultiply(lq2);
      }
      lp.copy(lpivot).addScaledVector(lv, look2.sz);
      m4.compose(lp, lq, one3.set(1, 1, 1)).toArray(f.view.matrixWorld);
    };
    // Decode scans while the terrain and the graphics device are being prepared.
    const sceneScans = loadAlpineScans();
    performance.mark("alpine:graphics-and-assets:start");
    const [level, terrainData, initialStage] = await Promise.all([
      window.__fbBoot.level,
      loadTerrainData(),
      createStage(canvas).then((createdStage) => {
        if (isBootCancelled()) {
          disposeGraphics(createdStage, null);
          return null;
        }
        stage = createdStage;
        return createdStage;
      }),
      sceneScans
    ]);
    if (isBootCancelled() || !initialStage) {
      disposeGraphics(initialStage, null);
      teardownBoot();
      return;
    }
    stage = initialStage;
    const world = /STAND-IN/.test(level.source || "") ? createWorld2() : createWorld(terrainData);
    let storage = null;
    try { storage = window.localStorage; } catch {}
    const prefs = createPrefs(storage);
    let runSeed = Number(query.get("seed") ?? 42), runSceneId = query.get("scene") || "alpine-ridge";
    let started = query.has("notitle");
    let activeRiderId = query.get("rider") || (() => { try { return storage?.getItem("pm_rider"); } catch { return null; } })() || "corvus-x";
    const quality = query.has("q") ? Number(query.get("q")) : prefs.data.quality ?? 2;
    const makePicture = (targetStage, quality, recovering = false) => createPicture(targetStage, world, {
      quality,
      maxPixelRatio: recovering ? 1 : undefined,
      post: !query.has("nopost"),
      fx: !query.has("nofx"),
      rider: !query.has("norider"),
      riderOpts: { base: `./assets/fb/riders/${encodeURIComponent(activeRiderId)}/` },
      riderId: activeRiderId,
      grass: !query.has("nograss"),
      // Board ribbons are off by default. Use ?ribbon to show them.
      fxDisable: query.has("ribbon") ? ["aura"] : ["aura", "ribbon"]
    });
    if (isBootCancelled()) {
      teardownBoot();
      return;
    }
    // The native scene has its own rider, terrain and textures. Prepare it
    // while the legacy simulation finishes loading its collision geometry.
    const [initialSim, initialPicture] = await Promise.all([
      createSim({ world, signal: bootGuard?.signal }).then((createdSim) => {
        if (isBootCancelled()) {
          createdSim?.dispose?.();
          return null;
        }
        sim = createdSim;
        createdSim.setControl(false, { freeze: true });
        performance.mark("alpine:simulation:ready");
        return createdSim;
      }),
      makePicture(stage, quality).then(async (createdPicture) => {
        if (isBootCancelled()) {
          disposeGraphics(null, createdPicture);
          return null;
        }
        picture = createdPicture;
        performance.mark("alpine:scene-assets:ready");
        if (stage?.renderer?.backend?.isWebGPUBackend && !query.has("nowarm")) {
          performance.mark("alpine:scene-pipelines:start");
          await createdPicture.preparePipelines();
          performance.mark("alpine:scene-pipelines:end");
          if (isBootCancelled()) {
            disposeGraphics(null, createdPicture);
            return null;
          }
        }
        return createdPicture;
      })
    ]);
    if (isBootCancelled() || !initialSim || !initialPicture || !stage) {
      if (initialPicture && initialPicture !== picture) disposeGraphics(null, initialPicture);
      if (initialSim && initialSim !== sim) initialSim.dispose?.();
      teardownBoot();
      return;
    }
    sim = initialSim;
    picture = initialPicture;
    removeEscGuard = installEscapeGuard(window);
    host ??= connectHost(bootGuard?.signal);
    audio = createAudio();
    const game = createGame({ world, sim });
    saveGame = () => game.save();
    ui = initUI({ root: uiRoot, game, sim, prefs, host });
    uiRoot.style.zIndex = "20001";
    if (!started) ui.showTitle({ loading: true, onStart: () => start() });
    function restoreSceneProps(view) {
      if (query.has("solid")) {
        sim.tuning.solids = true;
        sim.setSolids(view.props.colliders);
      }
      if (query.has("beams")) view.props.beacons.setBeams?.(true);
      game.state.beacons.forEach((lit, i) => lit && view.props.beacons.setLit(i, true, true));
    }
    restoreSceneProps(picture);
    if (stage.lost) throw new Error("Graphics device lost before the first frame");
    const ringAt = (e) => world.features.rings?.[e.chain]?.[e.index] ?? world.features.rings?.[e.chain]?.rings?.[e.index];
    game.on("ring", (e) => {
      picture.props.rings.setCollected(e.chain, e.index, true);
      audio.event("ring", e);
      const r = ringAt(e);
      if (r) picture.fx?.emit("ring", { position: [r.x, r.y, r.z], radius: r.radius, colour: e.colour });
    });
    game.on("next", (e) => {
      if (e.prevChain >= 0) picture.props.rings.setNext(e.prevChain, -1);
      if (e.chain >= 0) {
        picture.props.rings.setNext(e.chain, e.index);
        picture.props.rings.pulse(e.chain, e.index, 0.6);
      }
    });
    game.on("chain", (e) => audio.event("chain", e));
    game.on("ringsReset", (e) => picture.props.rings.reset(e.chain));
    game.on("beacon", (e) => {
      picture.props.beacons.setLit(e.index, true);
      audio.event("beacon", e);
      const b = world.features.beacons[e.index];
      if (b) picture.fx?.emit("beacon", { position: [b.x, b.y ?? world.height(b.x, b.z), b.z] });
    });
    game.on("allBeacons", (e) => {
      audio.event("allBeacons", e);
      picture.fx?.emit("wake", {});
      picture.sky.setWake?.(1);
    });
    game.on("record", (e) => {
      audio.event("record", e);
      picture.fx?.emit("record", {});
    });
    game.on("bonus", (e) => audio.event("callout", e));
    game.on("drop", (e) => audio.event("drop", e));
    const simAudio = (muted) => {
      try {
        window.skateAudio?.setBusLevel?.("board", 0, 0.1);
        window.skateAudio?.setBusLevel?.("impacts", muted ? 0 : 0.24, 0.1);
        window.skateAudio?.setBusLevel?.("tricks", muted ? 0 : 0.48, 0.1);
        window.skateMusic?.setVolume?.(muted || noMusic || audio.hasTrack ? 0 : 0.55);
      } catch {
      }
    };
    audio.duckExternal((bus, lvl, t) => window.skateAudio?.setBusLevel?.(bus, lvl, t));
    const isMuted = () => !!ui.muted || host.muted;
    const applyMute = () => {
      audio.setMuted(isMuted());
      simAudio(isMuted());
    };
    ui.on("mute", applyMute);
    host.onMute(applyMute);
    const autores = createAutoRes({ apply: (scale3) => picture.setScale(scale3), enabled: !query.has("noautores") });
    window.__fb.autores = autores;
    ui.on("quality", (q) => {
      picture.setQuality(q.level);
      autores.reset();
    });
    audio.setMuted(isMuted());
    let interfacePaused = false;
    const applyPause = () => audio.setPaused(document.hidden || host.paused || interfacePaused || graphicsStatus !== "ready");
    const applyControl = () => sim.setControl(started && !interfacePaused && !host.paused && graphicsStatus === "ready", { freeze: true });
    const setPaused = (paused) => {
      interfacePaused = paused;
      sim.setJetHold(false);
      applyControl();
      if (paused) document.exitPointerLock?.();
      applyPause();
    };
    addManagedListener(document, "visibilitychange", applyPause);
    if (!bootGuard) addManagedListener(window, "pagehide", saveGame);
    const titleView = { matrixWorld: new Float32Array(16), fov: 62, originX: 0 };
    const m4 = new Matrix4(), eye = new Vector3(), at = new Vector3(), upv = new Vector3();
    const qa = new Quaternion(), qb = new Quaternion(), pa = new Vector3(), pb = new Vector3(), one3 = new Vector3(1, 1, 1);
    let blend = started ? 1 : 0;
    const titleFrame = { time: 0, dt: 0, view: titleView, events: [], rider: { present: false, position: [0, 0, 0], velocity: [0, 0, 0], speed: 0, forward: [0, 0, -1], up: [0, 1, 0], grounded: false, airTime: 0, carve: 0, state: "idle" }, jet: { on: false, thrust: 0, fuel: 1, pitch: 0, bank: 0 } };
    if (started) {
      sim.setControl(true);
      if (query.has("drop")) openingDive();
      addManagedListener(window, "keydown", () => {
        audio.unlock();
        simAudio(isMuted());
      }, { once: true });
    }
    host.onPause((p) => {
      applyPause();
      if (!started) return;
      applyControl();
      if (p) {
        try {
          document.exitPointerLock?.();
        } catch {
        }
      }
    });
    const ZOOM_NEAR = 0.55, ZOOM_FAR = 2.2;
    const look2 = { yaw: 0, pitch: 0, sy: 0, sp: 0, zoom: ZOOM_FAR, sz: ZOOM_FAR, idle: 9, sens: 26e-4, free: false, abs: 0, set: 0 };
    const lq = new Quaternion(), lq2 = new Quaternion(), lv = new Vector3(), lp = new Vector3(), lright = new Vector3(), lpivot = new Vector3();
    const Y_AXIS = new Vector3(0, 1, 0);
    const locked = () => !!document.pointerLockElement;
    addManagedListener(window, "mousedown", (ev) => {
      if (!started || graphicsStatus !== "ready" || ui.titleVisible || locked() || ev.button !== 0) return;
      if (ev.target?.closest?.("button, a, input, [role=button]")) return;
      try {
        const p = document.documentElement.requestPointerLock?.();
        p?.catch?.(() => {
        });
      } catch {
      }
    }, true);
    addManagedListener(window, "mousemove", (ev) => {
      if (!started || !(locked() || ev.buttons)) return;
      look2.yaw -= ev.movementX * look2.sens;
      look2.pitch = Math.max(-1.05, Math.min(frame2?.rider?.agl > 3 ? 1.3 : 0.5, look2.pitch - ev.movementY * look2.sens));
      look2.yaw = Math.atan2(Math.sin(look2.yaw), Math.cos(look2.yaw));
      look2.idle = 0;
    }, true);
    addManagedListener(window, "wheel", (ev) => {
      if (started && !ui.titleVisible) {
        look2.zoom = Math.max(ZOOM_NEAR, Math.min(ZOOM_FAR, look2.zoom * Math.exp(ev.deltaY * 12e-4)));
      }
    }, { passive: true, capture: true });
    addManagedListener(window, "keydown", (ev) => {
      if (ev.code === "KeyC" && !ev.repeat) {
        look2.yaw = 0;
        look2.pitch = 0;
        look2.zoom = ZOOM_FAR;
        look2.idle = 9;
      }
    }, true);
    const AIM_STEER = Number(query.get("aimsteer") ?? -1.8);
    look2.lastHeading = 0;
    const wrapA = (a) => Math.atan2(Math.sin(a), Math.cos(a));
    const hud = query.has("hud") ? uiRoot.appendChild(Object.assign(document.createElement("pre"), { style: "position:absolute;left:12px;bottom:120px;margin:0;font:600 13px/1.3 ui-monospace,Menlo,monospace;color:#fff;text-shadow:0 1px 3px #000" })) : null;
    const yawState = { yaw: 0 };
    const axisRoll = { elapsed: 1, direction: 1 };
    let frame2 = sim.frame, frames = 0, playTick = 0, time2 = 0;
    const lastEvents = [];
    let attemptedGraphicsRecovery = false;
    function setGraphicsStatus(status) {
      graphicsStatus = status;
      applyControl();
      applyPause();
      window.dispatchEvent(new CustomEvent("fb:graphics-status", { detail: status }));
    }
    async function recoverGraphics(info) {
      if (graphicsStatus !== "ready" || isBootCancelled()) return;
      sim.setJetHold(false);
      document.exitPointerLock?.();
      if (attemptedGraphicsRecovery) {
        setGraphicsStatus("unavailable");
        disposeGraphics(stage, picture);
        return;
      }
      attemptedGraphicsRecovery = true;
      setGraphicsStatus("recovering");
      console.warn(`[alpine-drift] ${info.api} device lost. Restoring the scene with WebGL2.`);
      const nextCanvas = canvas.cloneNode(false);
      canvas.replaceWith(nextCanvas);
      canvas = nextCanvas;
      let nextStage, nextPicture;
      try {
        disposeGraphics(stage, picture);
        // Keep physics frozen and let the recovery panel paint before rebuilding GPU resources.
        await new Promise(requestAnimationFrame);
        if (isBootCancelled()) {
          teardownBoot();
          return;
        }
        nextStage = await createStage(canvas, { forceWebGL: true });
        if (isBootCancelled()) {
          disposeGraphics(nextStage, null);
          teardownBoot();
          return;
        }
        nextPicture = await makePicture(nextStage, ui.quality ?? quality, true);
        if (isBootCancelled()) {
          disposeGraphics(nextStage, nextPicture);
          teardownBoot();
          return;
        }
        restoreSceneProps(nextPicture);
        const current = started ? frame2 : titleFrame;
        nextPicture.update({ ...current, dt: 0, events: [] });
        nextStage.render(current.view);
        await new Promise(requestAnimationFrame);
        if (isBootCancelled()) {
          disposeGraphics(nextStage, nextPicture);
          teardownBoot();
          return;
        }
        if (nextStage.lost) throw new Error("WebGL2 context was lost during recovery");
        stage = nextStage;
        picture = nextPicture;
        Object.assign(window.__fb, { stage, picture });
        stage.onGraphicsLost((details) => void recoverGraphics(details));
        autores.reset();
        setGraphicsStatus("ready");
      } catch (error) {
        if (isBootCancelled()) {
          disposeGraphics(nextStage, nextPicture);
          teardownBoot();
          return;
        }
        setGraphicsStatus("unavailable");
        console.warn("[alpine-drift] Could not restore graphics:", error);
        disposeGraphics(nextStage, nextPicture);
      }
    }
    if (isBootCancelled()) {
      teardownBoot();
      return;
    }
    titleCamera(0);
    picture.update(titleFrame);
    performance.mark("alpine:pipelines:start");
    if (stage.renderer.backend?.isWebGPUBackend && !query.has("nowarm")) picture.warm(titleView);
    performance.mark("alpine:pipelines:end");
    if (isBootCancelled()) {
      teardownBoot();
      return;
    }
    try {
      audio.prepare();
      const theirs = window.skateAudio;
      if (theirs?.unlock && !theirs.ctx) {
        theirs.unlock();
        theirs.ctx?.suspend?.().catch?.(() => {
        });
      }
    } catch (e) {
      console.warn("[frostburn] audio prepare", e);
    }
    if (isBootCancelled()) {
      teardownBoot();
      return;
    }
    ui.setLoading(1);
    host.ready();
    stopSimLoop = sim.loop((dt) => {
      if (isBootCancelled()) {
        teardownBoot();
        return;
      }
      if (graphicsStatus !== "ready" || stage.lost || (started && (host.paused || interfacePaused))) return;
      autores.tick(performance.now());
      frame2 = sim.update(dt);
      time2 += dt;
      for (const e of frame2.events) {
        if (e.type === "trick") e.name = snowName(e.name);
        lastEvents.push(e);
        if (lastEvents.length > 80) lastEvents.shift();
      }
      if (!started) {
        titleFrame.time = time2;
        titleFrame.dt = dt;
        titleCamera(time2);
        picture.update(titleFrame);
        stage.render(titleView);
        ui.update(titleFrame);
        frames++;
        return;
      }
      playTick++;
      game.update(frame2);
      const r = frame2.rider;
      if (r.present) {
        const x = wrapX(r.position[0]), z = r.position[2];
        audio.update(frame2, { surface: world.material(x, z), altitude: r.position[1] - world.height(x, z), nearestRingDist: game.state.rings?.nextRing?.dist });
      }
      if (blend < 1) {
        blend = Math.min(1, blend + dt / 0.6);
        const k = blend * blend * (3 - 2 * blend);
        m4.fromArray(titleView.matrixWorld).decompose(pa, qa, one3);
        m4.fromArray(frame2.view.matrixWorld).decompose(pb, qb, one3);
        pa.x = frame2.view.originX + (pa.x - titleView.originX);
        m4.compose(pa.lerp(pb, k), qa.slerp(qb, k), one3.set(1, 1, 1)).toArray(frame2.view.matrixWorld);
      }
      mouseLook(frame2, dt);
      if (frame2.events.some((event) => event.type === "axis")) {
        axisRoll.elapsed = 0;
        axisRoll.direction = look2.sy < 0 ? -1 : 1;
      }
      if (axisRoll.elapsed < 1) {
        const progress = axisRoll.elapsed;
        const eased = progress * progress * (3 - 2 * progress);
        rollRig(frame2, axisRoll.direction * Math.PI * (1 - eased));
        axisRoll.elapsed += dt;
      }
      picture.update(frame2, yawState);
      stage.render(frame2.view);
      ui.update(frame2);
      frames++;
      if (hud && frames % 6 === 0) {
        hud.textContent = `${r.state} ${r.speed.toFixed(1)} m/s vy ${r.velocity[1].toFixed(1)} x ${r.position[0].toFixed(0)} y ${r.position[1].toFixed(1)} z ${r.position[2].toFixed(0)} agl ${r.agl?.toFixed(1)} fuel ${frame2.jet.fuel.toFixed(2)} sim ${sim.stats.simMs?.toFixed(2)} ours ${sim.stats.ourMs?.toFixed(2)}`;
      }
    });
    let riderSwapRequest = 0;
    Object.assign(window.__fb, {
      sim,
      stage,
      world,
      THREE: three_webgpu_exports,
      picture,
      game,
      ui,
      audio,
      start,
      setPaused,
      resetRun(seed = runSeed, autoPlay = true, sceneId = runSceneId) {
        if (graphicsStatus !== "ready" || isBootCancelled()) return;
        runSeed = seed;
        runSceneId = sceneId;
        sim.setJetHold(false);
        for (const code2 of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "KeyW", "KeyA", "KeyS", "KeyD", "Space", "ShiftLeft", "ShiftRight"]) {
          sim.input.up(code2);
        }
        started = autoPlay;
        playTick = 0;
        blend = 1;
        axisRoll.elapsed = 1;
        lastEvents.length = 0;
        ui.clearMoments();
        game.state.score = 0;
        if (game.state.session) game.state.session.rings = 0;
        game.rings.reset();
        picture.props.rings.reset();
        picture.deform.reset?.(runSeed);
        sim.resetToSpawn();
        setPaused(false);
        if (autoPlay) { ui.startTitle?.(); audio.setMuted(isMuted()); }
        else ui.showTitle({ onStart: start });
        sim.setFuel(1);
      },
      activeRider: activeRiderId,
      async setRider(id) {
        const clean = String(id || "").trim();
        if (!clean || graphicsStatus !== "ready" || isBootCancelled()) return picture?.rider;
        const request = ++riderSwapRequest;
        const currentPicture = picture;
        const next = await currentPicture.setRider(`./assets/fb/riders/${encodeURIComponent(clean)}/`);
        if (request !== riderSwapRequest || graphicsStatus !== "ready" || currentPicture !== picture || isBootCancelled()) return picture?.rider;
        activeRiderId = clean;
        window.__fb.activeRider = clean;
        picture.fx?.setStyle?.(clean, { burst: false });
        try { localStorage.setItem("pm_rider", clean); } catch {}
        window.dispatchEvent(new CustomEvent("pm-rider-changed", { detail: { id: clean } }));
        return next;
      },
      events: lastEvents,
      press: (code2, ms = 80) => sim?.input.press(code2, ms),
      down: (code2) => sim?.input.down(code2),
      up: (code2) => sim?.input.up(code2),
      look: look2,
      state() {
        const r = frame2.rider, f2 = (v) => +(+v || 0).toFixed(2);
        const material = world.material(r.position[0], r.position[2]);
        const surface = material.ice > 0.5 ? "ice" : material.grass > 0.42 ? "grass" : material.snow > 0.48 ? "snow" : material.rock > 0.55 ? "rock" : "sand";
        return {
          t: f2(frame2.time),
          playTick, seed: runSeed, sceneId: runSceneId,
          renderer: stage.renderer.backend?.isWebGPUBackend ? "webgpu" : "webgl2",
          started,
          paused: interfacePaused,
          surface,
          state: r.state,
          grounded: r.grounded,
          x: f2(r.position[0]),
          y: f2(r.position[1]),
          z: f2(r.position[2]),
          xTotal: f2(r.xTotal),
          lap: r.lap,
          agl: f2(r.agl),
          speed: f2(r.speed),
          vy: f2(r.velocity[1]),
          heading: f2(r.heading * 180 / Math.PI),
          carve: f2(r.carve),
          airTime: f2(r.airTime),
          fuel: f2(frame2.jet.fuel),
          thrust: f2(frame2.jet.thrust),
          jet: frame2.jet.on,
          score: game.state.score,
          ringsPassed: game.state.session?.rings ?? 0,
          combo: Math.max(1, game.state.combo?.count ?? 1),
          totalRings: (world.features.rings || []).reduce((acc, ch) => acc + (Array.isArray(ch) ? ch.length : Array.isArray(ch?.rings) ? ch.rings.length : 0), 0),
          activeBoneCount: r.present && picture.rider?.group.visible ? picture.rider.skeleton.bones.length : 0,
          surfaceTrailPoints: picture.deform.boardStamps ?? 0,
          respawns: sim.stats.respawns,
          rescues: sim.stats.rescues,
          simMs: f2(sim.stats.simMs),
          ourMs: f2(sim.stats.ourMs)
        };
      }
    });
    Object.defineProperty(window.__fb, "graphicsStatus", { get: () => graphicsStatus, configurable: true });
    Object.defineProperties(window.__fb, { frame: { get: () => frame2, configurable: true }, frames: { get: () => frames, configurable: true } });
    if (isBootCancelled()) {
      teardownBoot();
      return;
    }
    window.__fb.ready = true;
    stage.onGraphicsLost((info) => void recoverGraphics(info));
    if (stage.lost) void recoverGraphics({ api: stage.renderer.backend.isWebGPUBackend ? "WebGPU" : "WebGL2" });
  } catch (e) {
    if (isBootCancelled()) {
      teardownBoot();
      return;
    }
    console.error("[play] failed to start", e);
    if (window.__fb) window.__fb.error = String(e && e.stack || e);
    uiRoot?.appendChild?.(Object.assign(document.createElement("div"), {
      textContent: String(window.__PRESSMAKE_ACTIVE_LOCALE__ || new URLSearchParams(window.location?.search || "").get("lang") || window.__PRESSMAKE_LOCALE__ || (typeof navigator !== "undefined" ? navigator.language : "") || "").trim().toLowerCase().startsWith("zh")
        ? "极雪御行加载失败。"
        : "Failed to load Alpine Drift.",
      style: "position:absolute;left:0;right:0;bottom:22%;text-align:center;color:#f4f7ff;font:600 16px/1.4 ui-sans-serif,system-ui,sans-serif"
    }));
  }
}
await runAlpinePlayBoot();
