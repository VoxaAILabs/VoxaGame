import * as THREE from "three";
import { createStudioIblEnvironment, type StudioIblHandle, type StudioIblPreset } from "./studio-ibl.js";
import type { WetAsphaltSurfaceHandle } from "./wet-surface.js";

export type WeatherPresetId = "clear" | "sunlit-shower" | "rain-night" | "overcast" | "custom";

/**
 * Browser-safe dynamic weather & atmosphere state matching `@pressmake/protocol`'s
 * `WeatherAtmosphereStateSchema` field-for-field.
 */
export interface WeatherAtmosphereState {
  readonly preset: WeatherPresetId;
  readonly skyLuminance: number;
  readonly cloudCoverage: number;
  readonly fogDensity: number;
  readonly wetness: number;
  readonly puddleCoverage: number;
  readonly rainIntensity: number;
  readonly windowSignEmissive: number;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly transitionDurationSec: number;
}

export type CloudQualityMode = "layered" | "volumetric" | "off";

export type EmissionRole = "window" | "sign" | "fixture" | "signal";

export interface EmissiveMaterialLike {
  emissiveIntensity: number;
}

export interface EnvironmentLightingOptions {
  readonly initialState?: WeatherPresetId | Partial<WeatherAtmosphereState>;
  readonly toneMapping?: "aces" | "agx";
  readonly baseExposure?: number;
  readonly enableShadows?: boolean;
  readonly shadowMapSize?: number;
  readonly shadowExtent?: number;
  readonly skyRadius?: number;
  readonly cloudQuality?: CloudQualityMode;
  readonly iblPreset?: StudioIblPreset;
  readonly hdrUrl?: string;
  /** Render backend hint (`"webgpu"` uses WGSL-compatible vertex-colored optical sky instead of GLSL `ShaderMaterial`). */
  readonly backend?: "webgpu" | "webgl2";
  readonly wetSurface?: WetAsphaltSurfaceHandle | null;
  readonly onWetnessChange?: (wetness: number, puddleCoverage: number, rainIntensity: number) => void;
}

export interface EnvironmentLightingTelemetry {
  readonly state: WeatherAtmosphereState;
  readonly transitioning: boolean;
  readonly transitionProgress: number;
  readonly cloudQuality: CloudQualityMode;
  readonly iblLoaded: boolean;
  readonly exposure: number;
  readonly sunDirection: readonly [number, number, number];
  readonly skyZenithHex: string;
  readonly skyHorizonHex: string;
  readonly fogHex: string;
  readonly boundEmissiveCount: number;
}

export interface EnvironmentLightingHandle {
  readonly skyGroup: THREE.Group;
  readonly skyDome: THREE.Mesh;
  readonly cloudMeshes: readonly THREE.Mesh[];
  readonly sunLight: THREE.DirectionalLight;
  readonly hemiLight: THREE.HemisphereLight;
  readonly ibl: StudioIblHandle;
  transitionTo(target: WeatherPresetId | Partial<WeatherAtmosphereState>, durationSec?: number): void;
  setState(target: WeatherPresetId | Partial<WeatherAtmosphereState>): void;
  bindWetSurface(surface: WetAsphaltSurfaceHandle | null): void;
  /** Register a custom precipitation effect instead of rendering two independent rain fields. */
  /** Art-direction tint fades under rain and at night so weather remains authoritative. */
  setSkyPalette(palette: { skyZenith: string; skyHorizon: string } | null): void;
  setRainRenderer(renderer: ((strength: number, time: number) => void) | null): void;
  registerEmissiveTarget(material: EmissiveMaterialLike, baseIntensity?: number, role?: EmissionRole): () => void;
  update(dt: number, anchor?: THREE.Vector3 | readonly [number, number, number]): void;
  getState(): WeatherAtmosphereState;
  isTransitioning(): boolean;
  getTelemetry(): EnvironmentLightingTelemetry;
  dispose(): void;
}

export const WEATHER_ATMOSPHERE_PRESETS: Readonly<
  Record<Exclude<WeatherPresetId, "custom">, WeatherAtmosphereState>
> = {
  clear: {
    preset: "clear",
    skyLuminance: 1.45,
    cloudCoverage: 0.18,
    fogDensity: 0.08,
    wetness: 0.0,
    puddleCoverage: 0.0,
    rainIntensity: 0.0,
    windowSignEmissive: 0.2,
    sunElevationDeg: 46,
    sunAzimuthDeg: 38,
    transitionDurationSec: 4,
  },
  "sunlit-shower": {
    preset: "sunlit-shower",
    skyLuminance: 1.05,
    cloudCoverage: 0.58,
    fogDensity: 0.24,
    wetness: 0.72,
    puddleCoverage: 0.55,
    rainIntensity: 0.45,
    windowSignEmissive: 1.4,
    sunElevationDeg: 24,
    sunAzimuthDeg: 62,
    transitionDurationSec: 5,
  },
  "rain-night": {
    preset: "rain-night",
    skyLuminance: 0.16,
    cloudCoverage: 0.82,
    fogDensity: 0.42,
    wetness: 0.94,
    puddleCoverage: 0.78,
    rainIntensity: 0.85,
    windowSignEmissive: 1.48,
    sunElevationDeg: -12,
    sunAzimuthDeg: 215,
    transitionDurationSec: 6,
  },
  overcast: {
    preset: "overcast",
    skyLuminance: 0.78,
    cloudCoverage: 0.88,
    fogDensity: 0.36,
    wetness: 0.42,
    puddleCoverage: 0.28,
    rainIntensity: 0.2,
    windowSignEmissive: 0.9,
    sunElevationDeg: 32,
    sunAzimuthDeg: 110,
    transitionDurationSec: 4,
  },
};

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function smoothstep01(t: number): number {
  const c = clamp(t, 0, 1);
  return c * c * (3 - 2 * c);
}

function lerpAngleDeg(fromDeg: number, toDeg: number, t: number): number {
  let diff = ((toDeg - fromDeg + 540) % 360) - 180;
  if (diff < -180) diff += 360;
  return fromDeg + diff * t;
}

export function resolveWeatherAtmosphereState(
  input?: WeatherPresetId | Partial<WeatherAtmosphereState>,
  fallback: WeatherAtmosphereState = WEATHER_ATMOSPHERE_PRESETS.clear,
): WeatherAtmosphereState {
  if (!input) return { ...fallback };
  if (typeof input === "string") {
    if (input === "custom") return { ...fallback, preset: "custom" };
    return { ...WEATHER_ATMOSPHERE_PRESETS[input] };
  }
  const basePreset: WeatherAtmosphereState =
    input.preset && input.preset !== "custom"
      ? WEATHER_ATMOSPHERE_PRESETS[input.preset]
      : fallback;
  return {
    preset: input.preset ?? (Object.keys(input).length > 0 ? "custom" : basePreset.preset),
    skyLuminance: clamp(input.skyLuminance ?? basePreset.skyLuminance, 0, 10),
    cloudCoverage: clamp(input.cloudCoverage ?? basePreset.cloudCoverage, 0, 1),
    fogDensity: clamp(input.fogDensity ?? basePreset.fogDensity, 0, 1),
    wetness: clamp(input.wetness ?? basePreset.wetness, 0, 1),
    puddleCoverage: clamp(input.puddleCoverage ?? basePreset.puddleCoverage, 0, 1),
    rainIntensity: clamp(input.rainIntensity ?? basePreset.rainIntensity, 0, 1),
    windowSignEmissive: clamp(input.windowSignEmissive ?? basePreset.windowSignEmissive, 0, 10),
    sunElevationDeg: clamp(input.sunElevationDeg ?? basePreset.sunElevationDeg, -90, 90),
    sunAzimuthDeg: clamp(input.sunAzimuthDeg ?? basePreset.sunAzimuthDeg, -360, 360),
    transitionDurationSec: clamp(
      input.transitionDurationSec ?? basePreset.transitionDurationSec,
      0,
      3600,
    ),
  };
}

export function interpolateWeatherAtmosphereState(
  from: WeatherAtmosphereState,
  to: WeatherAtmosphereState,
  rawT: number,
  useSmoothstep = true,
): WeatherAtmosphereState {
  const t = useSmoothstep ? smoothstep01(rawT) : clamp(rawT, 0, 1);
  return {
    preset: t >= 1 ? to.preset : t <= 0 ? from.preset : "custom",
    skyLuminance: lerp(from.skyLuminance, to.skyLuminance, t),
    cloudCoverage: lerp(from.cloudCoverage, to.cloudCoverage, t),
    fogDensity: lerp(from.fogDensity, to.fogDensity, t),
    wetness: lerp(from.wetness, to.wetness, t),
    puddleCoverage: lerp(from.puddleCoverage, to.puddleCoverage, t),
    rainIntensity: lerp(from.rainIntensity, to.rainIntensity, t),
    windowSignEmissive: lerp(from.windowSignEmissive, to.windowSignEmissive, t),
    sunElevationDeg: lerp(from.sunElevationDeg, to.sunElevationDeg, t),
    sunAzimuthDeg: lerpAngleDeg(from.sunAzimuthDeg, to.sunAzimuthDeg, t),
    transitionDurationSec: to.transitionDurationSec,
  };
}

export function computeSunDirectionFromAngles(
  elevationDeg: number,
  azimuthDeg: number,
  target = new THREE.Vector3(),
): THREE.Vector3 {
  const elev = THREE.MathUtils.degToRad(clamp(elevationDeg, -89, 89));
  const azim = THREE.MathUtils.degToRad(azimuthDeg);
  const cosElev = Math.cos(elev);
  return target
    .set(cosElev * Math.sin(azim), Math.sin(elev), -cosElev * Math.cos(azim))
    .normalize();
}

interface OpticalAtmosphereColors {
  readonly zenith: THREE.Color;
  readonly horizon: THREE.Color;
  readonly sunColor: THREE.Color;
  readonly hemiSky: THREE.Color;
  readonly hemiGround: THREE.Color;
  readonly fogColor: THREE.Color;
  readonly sunIntensity: number;
  readonly hemiIntensity: number;
  readonly exposure: number;
  readonly fogExpDensity: number;
}

function computeOpticalAtmosphereColors(
  state: WeatherAtmosphereState,
  baseExposure: number,
): OpticalAtmosphereColors {
  // Day factor: 0 below -8 deg (night), 0.5 near horizon (golden/twilight), 1 above 35 deg (daylight)
  const dayFactor = smoothstep01((state.sunElevationDeg + 10) / 42);
  // Warm golden-hour factor peaks near elevation 2..18 deg
  const goldenFactor =
    smoothstep01((state.sunElevationDeg + 4) / 14) *
    (1 - smoothstep01((state.sunElevationDeg - 16) / 26)) *
    (1 - state.cloudCoverage * 0.45);
  const overcastMute = clamp(state.cloudCoverage * 0.65 + state.rainIntensity * 0.25, 0, 0.9);

  // Rayleigh zenith: deep indigo night -> cobalt sky -> muted slate overcast
  const nightZenith = new THREE.Color(0x182845);
  const clearZenith = new THREE.Color(0x144596);
  const overcastZenith = new THREE.Color(0x3b4d63);
  const zenith = nightZenith
    .clone()
    .lerp(clearZenith, dayFactor)
    .lerp(overcastZenith, overcastMute * dayFactor);

  // Mie horizon scattering: dark steel-blue night -> warm golden horizon -> crisp daylight haze -> stormy grey
  const nightHorizon = new THREE.Color(0x455a79);
  const dayHorizon = new THREE.Color(0x9bc8ee);
  const goldenHorizon = new THREE.Color(0xeaa164);
  const overcastHorizon = new THREE.Color(0x738496);
  const horizon = nightHorizon
    .clone()
    .lerp(dayHorizon, dayFactor)
    .lerp(goldenHorizon, goldenFactor * 0.85)
    .lerp(overcastHorizon, overcastMute * (0.035 + 0.865 * dayFactor));

  // Sun / moonlight color temperature
  const moonColor = new THREE.Color(0xa6caff);
  const warmSun = new THREE.Color(0xffb468);
  const crispSun = new THREE.Color(0xfff4df);
  const sunColor = moonColor
    .clone()
    .lerp(crispSun, dayFactor)
    .lerp(warmSun, goldenFactor * 0.82);

  // Aerial perspective fog tracks horizon scattering and atmospheric luminance
  const fogColor = horizon.clone().lerp(zenith, 0.14);
  const hemiSky = horizon.clone().lerp(zenith, 0.32).lerp(new THREE.Color(0xc3d8fd), (1 - dayFactor) * 0.82);
  const hemiGround = new THREE.Color(0x63536a).lerp(new THREE.Color(0x525d6e), dayFactor * (1 - state.wetness * 0.35));

  const lumScale = clamp(state.skyLuminance, 0.12, 3.0);
  const sunIntensity =
    (0.45 + 2.45 * dayFactor * (1 - overcastMute * 0.52)) * Math.sqrt(lumScale) + 1.24 * (1 - dayFactor);
  const hemiIntensity =
    (0.21 + 0.79 * dayFactor) * Math.sqrt(lumScale) + 1.08 * (1 - dayFactor);
  const exposure = clamp(baseExposure * (0.86 + 0.16 * clamp(state.skyLuminance, 0.2, 2.0) + 0.16 * (1 - dayFactor)), 0.7, 1.45);
  const fogExpDensity = 0.00025 + state.fogDensity * 0.0115;

  return {
    zenith,
    horizon,
    sunColor,
    hemiSky,
    hemiGround,
    fogColor,
    sunIntensity,
    hemiIntensity,
    exposure,
    fogExpDensity,
  };
}

const OPTICAL_SKY_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldDir;
  void main() {
    vWorldDir = normalize(position);
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
  }
`;

const OPTICAL_SKY_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uZenith;
  uniform vec3 uHorizon;
  uniform vec3 uSunColor;
  uniform vec3 uSunDir;
  uniform float uSkyLuminance;
  uniform float uCloudCoverage;
  uniform float uRainIntensity;
  uniform float uTime;

  varying vec3 vWorldDir;

  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
  }

  float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
      mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  float fbm(vec2 p) {
    float v = 0.0;
    v += 0.52 * vnoise(p);
    v += 0.28 * vnoise(p * 2.05 + vec2(1.9, -3.4));
    v += 0.20 * vnoise(p * 4.15 + vec2(-4.2, 2.7));
    return v;
  }

  void main() {
    vec3 dir = normalize(vWorldDir);
    vec3 sunDir = normalize(uSunDir);

    // Rayleigh vertical optical gradient
    float rayleighCurve = pow(clamp(dir.y, 0.0, 1.0), 0.48);
    vec3 sky = mix(uHorizon, uZenith, rayleighCurve);

    // Mie forward-scattering halo around sun / moon
    float sunCos = max(dot(dir, sunDir), 0.0);
    float mieWide = pow(clamp(sunCos, 0.0, 1.0), 6.0) * 0.28 * (1.0 - uCloudCoverage * 0.45);
    float mieTight = pow(clamp(sunCos, 0.0, 1.0), 64.0) * 0.55 * (1.0 - uCloudCoverage * 0.65);
    float sunDisc = smoothstep(0.9982, 0.9994, sunCos) * (1.0 - uCloudCoverage * 0.85) * 1.8;
    float sunAboveHorizon = smoothstep(-0.18, 0.08, sunDir.y);
    sky += uSunColor * (mieWide + mieTight + sunDisc) * sunAboveHorizon;

    // Subtle procedural high-altitude cloud veil in dome
    if (dir.y > 0.01 && uCloudCoverage > 0.02) {
      vec2 cloudUv = dir.xz / (dir.y + 0.22) * 1.15 + vec2(uTime * 0.008, uTime * 0.004);
      float c = fbm(cloudUv);
      float cover = smoothstep(0.0, 1.0, (c - 0.76 + uCloudCoverage * 0.55) / (0.16 + uCloudCoverage * 0.20));
      vec3 cloudBase = mix(uHorizon * 0.72, uSunColor * 0.95, pow(clamp(sunCos, 0.0, 1.0), 3.0) * 0.45 * sunAboveHorizon);
      cloudBase *= mix(1.0, 0.62, uRainIntensity);
      sky = mix(sky, cloudBase, cover * clamp(uCloudCoverage, 0.0, 1.0) * smoothstep(0.01, 0.22, dir.y) * 0.82);
    }

    // Ground hemisphere fade
    if (dir.y < 0.0) {
      sky = mix(uHorizon * 0.62, uZenith * 0.22, clamp(-dir.y * 2.5, 0.0, 1.0));
    }

    sky *= clamp(uSkyLuminance, 0.46, 2.5);
    gl_FragColor = vec4(sky, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

// A low-frequency cloud veil shared by the optical dome on both backends.
// Feather the edges so even a portrait camera never sees the outline of a plane.
function cloudVeil(layer: number) {
  const size = 128;
  const bytes = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const x = (i % size) / size - 0.5;
    const y = Math.floor(i / size) / size - 0.5;
    let density = 0.5;
    for (let octave = 0; octave < 5; octave++) {
      const f = (12 + layer * 3) * 2 ** octave;
      density += Math.sin(f*x + Math.cos(f*y*0.8 + layer)) * Math.cos(f*y + 2*x + layer) * 0.3 / (1 + octave);
    }
    const fade = smoothstep01((0.5 - Math.hypot(x, y)) * 6);
    bytes.set([255, 255, 255, Math.round(255 * fade * smoothstep01(density))], i*4);
  }
  const texture = new THREE.DataTexture(bytes, size, size);
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

function createCloudDeckMeshes(
  cloudQuality: CloudQualityMode,
  radius: number,
): THREE.Mesh[] {
  if (cloudQuality === "off") return [];
  const layers = cloudQuality === "volumetric" ? 3 : 1;
  const meshes: THREE.Mesh[] = [];
  for (let i = 0; i < layers; i++) {
    const height = radius * (0.24 + i * 0.085);
    const span = radius * 1.84;
    const geo = new THREE.PlaneGeometry(span, span, 1, 1);
    geo.rotateX(Math.PI / 2);
    const mat = new THREE.MeshBasicMaterial({
      map: cloudVeil(i),
      color: 0xdce6f2,
      transparent: true,
      opacity: 0.18,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `VoxaCloudDeckLayer_${i}`;
    mesh.position.y = height;
    mesh.frustumCulled = false;
    mesh.userData.pressmakeRole = "sky";
    meshes.push(mesh);
  }
  return meshes;
}

/**
 * Decoupled PBR environment lighting, optical Rayleigh/Mie sky, aerial perspective fog,
 * cloud deck, local PMREM IBL probe, emissive window/sign driver, and dynamic weather transition
 * controller (`clear` / `sunlit-shower` / `rain-night` / `overcast` / `custom`).
 */
export function createEnvironmentLightingController(
  renderer: THREE.WebGLRenderer | null | undefined,
  scene: THREE.Scene,
  options: EnvironmentLightingOptions = {},
): EnvironmentLightingHandle {
  const baseExposure =
    typeof options.baseExposure === "number" && Number.isFinite(options.baseExposure) && options.baseExposure > 0
      ? options.baseExposure
      : 1.0;
  const cloudQuality: CloudQualityMode = options.cloudQuality ?? "volumetric";
  const skyRadius = Math.max(1, options.skyRadius ?? 720);
  const shadowsEnabled = options.enableShadows ?? true;
  const shadowMapSize = Math.max(256, Math.floor(options.shadowMapSize ?? 2048));
  const shadowExtent = Math.max(10, options.shadowExtent ?? 42);

  if (renderer) {
    try {
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.toneMapping =
        options.toneMapping === "agx" ? THREE.AgXToneMapping : THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = baseExposure;
      if (renderer.shadowMap) {
        renderer.shadowMap.enabled = shadowsEnabled;
        renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      }
    } catch {
      // Allow partial mock renderers
    }
  }

  let currentState = resolveWeatherAtmosphereState(options.initialState);
  let fromState: WeatherAtmosphereState = { ...currentState };
  let targetState: WeatherAtmosphereState = { ...currentState };
  let transitionElapsed = 0;
  let transitionDuration = 0;
  let transitioning = false;
  let elapsedTime = 0;
  let disposed = false;

  const inferIblPreset = (st: WeatherAtmosphereState): StudioIblPreset => {
    if (options.iblPreset) return options.iblPreset;
    if (st.sunElevationDeg < 4) return "night-city";
    if (st.sunElevationDeg < 26) return "golden-coast";
    return "alpine-day";
  };

  const ibl = createStudioIblEnvironment(renderer, scene, {
    preset: inferIblPreset(currentState),
    ...(options.hdrUrl ? { hdrUrl: options.hdrUrl } : {}),
  });

  const sunDir = computeSunDirectionFromAngles(
    currentState.sunElevationDeg,
    currentState.sunAzimuthDeg,
  );
  const initialOptics = computeOpticalAtmosphereColors(currentState, baseExposure);

  const skyGroup = new THREE.Group();
  skyGroup.name = "VoxaDynamicEnvironmentSky";
  skyGroup.userData.pressmakeRole = "sky";

  const useWebGpuCompatibleSky =
    options.backend === "webgpu" ||
    Boolean((renderer as unknown as { isWebGPURenderer?: boolean } | null | undefined)?.isWebGPURenderer) ||
    (renderer !== null &&
      renderer !== undefined &&
      (renderer as unknown as { capabilities?: { isWebGL2?: boolean } }).capabilities?.isWebGL2 === false);

  const skyGeo = new THREE.SphereGeometry(skyRadius, 32, 20);
  let skyMat: THREE.ShaderMaterial | null = null;
  let webgpuSkyMat: THREE.MeshBasicMaterial | null = null;
  let skyVertexColors: THREE.BufferAttribute | null = null;

  if (useWebGpuCompatibleSky) {
    const posAttr = skyGeo.getAttribute("position") as THREE.BufferAttribute;
    const colors = new Float32Array(posAttr.count * 3);
    skyVertexColors = new THREE.BufferAttribute(colors, 3);
    skyGeo.setAttribute("color", skyVertexColors);
    webgpuSkyMat = new THREE.MeshBasicMaterial({
      name: "VoxaOpticalAtmosphereWebGpuSkyMaterial",
      vertexColors: true,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
    });
  } else {
    skyMat = new THREE.ShaderMaterial({
      name: "VoxaOpticalAtmosphereSkyMaterial",
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        uZenith: { value: initialOptics.zenith.clone() },
        uHorizon: { value: initialOptics.horizon.clone() },
        uSunColor: { value: initialOptics.sunColor.clone() },
        uSunDir: { value: sunDir.clone() },
        uSkyLuminance: { value: currentState.skyLuminance },
        uCloudCoverage: { value: currentState.cloudCoverage },
        uRainIntensity: { value: currentState.rainIntensity },
        uTime: { value: 0 },
      },
      vertexShader: OPTICAL_SKY_VERTEX_SHADER,
      fragmentShader: OPTICAL_SKY_FRAGMENT_SHADER,
    });
  }
  const skyDome = new THREE.Mesh(skyGeo, (skyMat ?? webgpuSkyMat) as THREE.Material);
  skyDome.name = "VoxaOpticalAtmosphereSkyDome";
  skyDome.frustumCulled = false;
  skyDome.userData.pressmakeRole = "sky";
  skyGroup.add(skyDome);

  const cloudMeshes = createCloudDeckMeshes(cloudQuality, skyRadius);
  for (const cm of cloudMeshes) {
    skyGroup.add(cm);
  }
  scene.add(skyGroup);

  // One bounded, deterministic draw for near rain and short impact sprays at the road anchor.
  const count = cloudQuality === "volumetric" ? 640 : 240;
  const drops = new THREE.BufferAttribute(new Float32Array(count * 6), 3);
  drops.setUsage(THREE.DynamicDrawUsage);
  const rain = new THREE.LineSegments(
    new THREE.BufferGeometry().setAttribute("position", drops),
    new THREE.LineBasicMaterial({ color: 0x93b4dc, transparent: true, depthWrite: false }),
  );
  rain.name = "VoxaRainAndSpray";
  rain.frustumCulled = false;
  rain.userData.pressmakeRole = "vfx";
  skyGroup.add(rain);
  function updateRain(x: number, z: number) {
    const strength = currentState.rainIntensity;
    const active = Math.round(count * strength);
    rain.visible = active > 0;
    if (!active) return;
    rain.material.opacity = 0.055 + strength * 0.095;
    rain.geometry.setDrawRange(0, active * 2);
    for (let i = 0; i < active; i++) {
      const phase = (i * 0.618034 + elapsedTime * 1.35) % 1;
      const dx = THREE.MathUtils.euclideanModulo(i * 17.523 - x + elapsedTime * 1.2, 28) - 14;
      const dz = THREE.MathUtils.euclideanModulo(i * 7.835 - z, 28) - 14;
      const h = Math.max(0, 10 - phase * 11);
      const splash = h === 0;
      drops.setXYZ(2*i, dx, h + 0.015, dz);
      drops.setXYZ(2*i+1, dx + (splash ? (i%2 ? 0.09 : -0.09) : -0.03),
        h + (splash ? 0.1 * Math.sin((phase * 11 - 10) * Math.PI) : 0.34), dz);
    }
    drops.needsUpdate = true;
  }

  const sunLight = new THREE.DirectionalLight(initialOptics.sunColor, initialOptics.sunIntensity);
  sunLight.name = "VoxaEnvironmentSunLight";
  sunLight.castShadow = shadowsEnabled;
  sunLight.shadow.mapSize.set(shadowMapSize, shadowMapSize);
  sunLight.shadow.camera.near = 2;
  sunLight.shadow.camera.far = Math.max(240, shadowExtent * 6);
  sunLight.shadow.camera.left = -shadowExtent;
  sunLight.shadow.camera.right = shadowExtent;
  sunLight.shadow.camera.top = shadowExtent;
  sunLight.shadow.camera.bottom = -shadowExtent;
  sunLight.shadow.camera.updateProjectionMatrix();
  sunLight.shadow.bias = -0.0007;
  sunLight.shadow.normalBias = 0.04;
  sunLight.position.copy(sunDir).multiplyScalar(Math.max(40, shadowExtent * 2));
  scene.add(sunLight);
  scene.add(sunLight.target);

  const hemiLight = new THREE.HemisphereLight(
    initialOptics.hemiSky,
    initialOptics.hemiGround,
    initialOptics.hemiIntensity,
  );
  hemiLight.name = "VoxaEnvironmentHemiLight";
  scene.add(hemiLight);

  const priorFog = scene.fog, priorBackground = scene.background;
  const fog = new THREE.FogExp2(initialOptics.fogColor, initialOptics.fogExpDensity);
  scene.fog = fog;
  const background = initialOptics.horizon.clone();
  scene.background = background;

  let boundWetSurface: WetAsphaltSurfaceHandle | null = options.wetSurface ?? null;
  // Local lights and self-lit status cues are authored separately. Only
  // architectural sources follow sky adaptation, with independent HDR ceilings.
  const emissiveTargets = new Map<EmissiveMaterialLike, { base: number; role: EmissionRole; original: number }>();
  const applyEmission = (mat: EmissiveMaterialLike, base: number, role: EmissionRole) => {
    const factor = currentState.windowSignEmissive;
    if (role === "signal") return;
    mat.emissiveIntensity = role === "window" ? Math.min(0.95, base * factor * 0.65) :
      role === "fixture" ? Math.min(3, base * Math.sqrt(factor)) : Math.min(1.85, base * factor);
  };
  let renderRain: ((strength: number, time: number) => void) | null = null;
  let lastWetness = -1;
  let lastCoverage = -1;
  let latestOptics = initialOptics;
  let palette: { zenith: THREE.Color; horizon: THREE.Color } | null = null;

  const applyCurrentStateToScene = (anchor?: THREE.Vector3 | readonly [number, number, number]): void => {
    computeSunDirectionFromAngles(
      currentState.sunElevationDeg,
      currentState.sunAzimuthDeg,
      sunDir,
    );
    const optics = computeOpticalAtmosphereColors(currentState, baseExposure);
    if (palette) {
      const daylight = smoothstep01((currentState.sunElevationDeg + 10) / 42);
      const weight = (0.2 + 0.72 * daylight) * (1 - currentState.rainIntensity);
      optics.zenith.lerp(palette.zenith, weight);
      optics.horizon.lerp(palette.horizon, weight);
      optics.fogColor.lerp(optics.horizon, weight);
      optics.hemiSky.lerp(optics.horizon, weight * 0.3);
    }
    latestOptics = optics;

    // Sky uniforms (GLSL path) or WGSL-compatible vertex-colored optical dome (WebGPU path)
    if (skyMat) {
      (skyMat.uniforms.uZenith!.value as THREE.Color).copy(optics.zenith);
      (skyMat.uniforms.uHorizon!.value as THREE.Color).copy(optics.horizon);
      (skyMat.uniforms.uSunColor!.value as THREE.Color).copy(optics.sunColor);
      (skyMat.uniforms.uSunDir!.value as THREE.Vector3).copy(sunDir);
      skyMat.uniforms.uSkyLuminance!.value = currentState.skyLuminance;
      skyMat.uniforms.uCloudCoverage!.value = currentState.cloudCoverage;
      skyMat.uniforms.uRainIntensity!.value = currentState.rainIntensity;
      skyMat.uniforms.uTime!.value = elapsedTime;
    } else if (skyVertexColors) {
      const posAttr = skyGeo.getAttribute("position") as THREE.BufferAttribute;
      const tmpDir = new THREE.Vector3();
      const tmpColor = new THREE.Color();
      const lum = clamp(currentState.skyLuminance, 0.46, 2.5);
      const sunAbove = smoothstep01((sunDir.y + 0.18) / 0.26);
      for (let i = 0; i < posAttr.count; i++) {
        tmpDir.fromBufferAttribute(posAttr, i).normalize();
        if (tmpDir.y >= 0) {
          const curve = Math.pow(clamp(tmpDir.y, 0, 1), 0.48);
          tmpColor.copy(optics.horizon).lerp(optics.zenith, curve);
          const sunCos = Math.max(0, tmpDir.dot(sunDir));
          const mie = Math.pow(sunCos, 6) * 0.26 * (1 - currentState.cloudCoverage * 0.45) * sunAbove;
          tmpColor.r += optics.sunColor.r * mie;
          tmpColor.g += optics.sunColor.g * mie;
          tmpColor.b += optics.sunColor.b * mie;
        } else {
          tmpColor.copy(optics.horizon).multiplyScalar(0.62).lerp(optics.zenith.clone().multiplyScalar(0.22), clamp(-tmpDir.y * 2.5, 0, 1));
        }
        tmpColor.multiplyScalar(lum);
        skyVertexColors.setXYZ(i, tmpColor.r, tmpColor.g, tmpColor.b);
      }
      skyVertexColors.needsUpdate = true;
    }

    // Cloud layers
    for (let i = 0; i < cloudMeshes.length; i++) {
      const cm = cloudMeshes[i]!;
      const mat = cm.material as THREE.MeshBasicMaterial;
      const layerOpacity =
        currentState.cloudCoverage * (cloudQuality === "volumetric" ? 0.28 - i * 0.06 : 0.34);
      mat.opacity = clamp(layerOpacity, 0, 0.72);
      mat.color.copy(optics.horizon).lerp(optics.sunColor, 0.06).multiplyScalar(1 - currentState.rainIntensity * 0.25);
      cm.rotation.y = elapsedTime * (i + 1) * 0.002;
      cm.visible = mat.opacity > 0.01;
    }

    // Lights & shadow anchor
    sunLight.color.copy(optics.sunColor);
    sunLight.intensity = optics.sunIntensity;
    hemiLight.color.copy(optics.hemiSky);
    hemiLight.groundColor.copy(optics.hemiGround);
    hemiLight.intensity = optics.hemiIntensity;

    const ax = anchor ? (anchor instanceof THREE.Vector3 ? anchor.x : anchor[0]) : 0;
    const ay = anchor ? (anchor instanceof THREE.Vector3 ? anchor.y : anchor[1]) : 0;
    const az = anchor ? (anchor instanceof THREE.Vector3 ? anchor.z : anchor[2]) : 0;
    skyGroup.position.set(ax, ay, az);
    rain.position.y = (boundWetSurface?.mesh.matrixWorld.elements[13] ?? 0) - ay;
    if (renderRain) {
      rain.visible = false;
      renderRain(currentState.rainIntensity, elapsedTime);
    } else updateRain(ax, az);
    const sunDist = Math.max(40, shadowExtent * 2);
    // Keep directional light slightly above horizon when sun is below so moonlight/rim shadows stay clean.
    const lightY = sunDir.y >= 0.08 ? sunDir.y : Math.max(0.24, Math.abs(sunDir.y));
    const lightVec = new THREE.Vector3(sunDir.x, lightY, sunDir.z).normalize();
    sunLight.target.position.set(ax, ay, az);
    sunLight.position.set(ax + lightVec.x * sunDist, ay + lightVec.y * sunDist, az + lightVec.z * sunDist);

    const night = 1 - smoothstep01((currentState.sunElevationDeg + 10) / 42);

    // Aerial perspective fog & background
    fog.color.copy(optics.fogColor);
    fog.density = optics.fogExpDensity;
    if (scene.background instanceof THREE.Color) {
      scene.background.copy(optics.horizon);
    }

    // Local IBL intensity & renderer exposure
    ibl.setIntensity(clamp(0.085 + 0.88 * currentState.skyLuminance + 0.70 * night, 0.13, 1.6));
    if (renderer) {
      try {
        renderer.toneMappingExposure = optics.exposure;
      } catch {
        // Ignore readonly mock properties
      }
    }

    // Emissive window/sign targets
    for (const [mat, target] of emissiveTargets) applyEmission(mat, target.base, target.role);

    // Wet surface linkage
    if (boundWetSurface) {
      if (lastWetness !== currentState.wetness) boundWetSurface.setWetness(lastWetness = currentState.wetness);
      if (lastCoverage !== currentState.puddleCoverage) boundWetSurface.setPuddleCoverage(lastCoverage = currentState.puddleCoverage);
      boundWetSurface.setRainIntensity(currentState.rainIntensity);
      boundWetSurface.setFog(optics.fogColor, optics.fogExpDensity);
      if (boundWetSurface.uniforms.uAmbientSkyColor) {
        (boundWetSurface.uniforms.uAmbientSkyColor.value as THREE.Color).copy(optics.zenith);
      }
      if (boundWetSurface.uniforms.uAmbientHorizonColor) {
        (boundWetSurface.uniforms.uAmbientHorizonColor.value as THREE.Color).copy(optics.horizon);
      }
      if (boundWetSurface.uniforms.uKeyLightColor) {
        (boundWetSurface.uniforms.uKeyLightColor.value as THREE.Color).copy(optics.sunColor).multiplyScalar(optics.sunIntensity);
      }
      if (boundWetSurface.uniforms.uKeyLightDir) {
        (boundWetSurface.uniforms.uKeyLightDir.value as THREE.Vector3).copy(lightVec);
      }
    }
    options.onWetnessChange?.(
      currentState.wetness,
      currentState.puddleCoverage,
      currentState.rainIntensity,
    );
  };

  applyCurrentStateToScene();

  return {
    skyGroup,
    skyDome,
    cloudMeshes,
    sunLight,
    hemiLight,
    ibl,
    transitionTo(target: WeatherPresetId | Partial<WeatherAtmosphereState>, durationSec?: number): void {
      if (disposed) return;
      const resolved = resolveWeatherAtmosphereState(target, currentState);
      const dur =
        durationSec !== undefined && Number.isFinite(durationSec) && durationSec >= 0
          ? durationSec
          : resolved.transitionDurationSec;
      fromState = { ...currentState };
      targetState = resolved;
      transitionElapsed = 0;
      transitionDuration = dur;
      if (dur <= 0) {
        currentState = { ...resolved };
        transitioning = false;
        applyCurrentStateToScene();
      } else {
        transitioning = true;
      }
    },
    setState(target: WeatherPresetId | Partial<WeatherAtmosphereState>): void {
      if (disposed) return;
      const resolved = resolveWeatherAtmosphereState(target, currentState);
      currentState = { ...resolved };
      fromState = { ...resolved };
      targetState = { ...resolved };
      transitionElapsed = 0;
      transitionDuration = 0;
      transitioning = false;
      applyCurrentStateToScene();
    },
    bindWetSurface(surface: WetAsphaltSurfaceHandle | null): void {
      if (disposed) return;
      boundWetSurface = surface;
      lastWetness = lastCoverage = -1;
      if (boundWetSurface) {
        applyCurrentStateToScene();
      }
    },
    setSkyPalette(next) {
      if (disposed) return;
      palette = next ? { zenith: new THREE.Color(next.skyZenith), horizon: new THREE.Color(next.skyHorizon) } : null;
    },
    setRainRenderer(renderer) {
      if (disposed) return;
      renderRain = renderer;
      rain.visible = !renderer && currentState.rainIntensity > 0;
    },
    registerEmissiveTarget(material, baseIntensity = 1.0, role = "sign") {
      const base = Number.isFinite(baseIntensity) && baseIntensity >= 0 ? baseIntensity : 1;
      const original = emissiveTargets.get(material)?.original ?? material.emissiveIntensity;
      const entry = { base, role, original };
      emissiveTargets.set(material, entry);
      applyEmission(material, base, role);
      return () => {
        if (emissiveTargets.get(material) !== entry) return;
        if (role !== "signal") material.emissiveIntensity = original;
        emissiveTargets.delete(material);
      };
    },
    update(dt: number, anchor?: THREE.Vector3 | readonly [number, number, number]): void {
      if (disposed) return;
      const safeDt = Number.isFinite(dt) && dt > 0 ? dt : 0;
      elapsedTime += safeDt;
      if (transitioning && transitionDuration > 0) {
        transitionElapsed = Math.min(transitionDuration, transitionElapsed + safeDt);
        const rawT = transitionElapsed / transitionDuration;
        currentState = interpolateWeatherAtmosphereState(fromState, targetState, rawT, true);
        if (transitionElapsed >= transitionDuration) {
          currentState = { ...targetState };
          transitioning = false;
        }
      }
      applyCurrentStateToScene(anchor);
    },
    getState(): WeatherAtmosphereState {
      return { ...currentState };
    },
    isTransitioning(): boolean {
      return transitioning;
    },
    getTelemetry(): EnvironmentLightingTelemetry {
      return {
        state: { ...currentState },
        transitioning,
        transitionProgress:
          transitionDuration > 0 ? clamp(transitionElapsed / transitionDuration, 0, 1) : 1,
        cloudQuality,
        iblLoaded: ibl.iblLoaded(),
        exposure: latestOptics.exposure,
        sunDirection: [
          Number(sunDir.x.toFixed(4)),
          Number(sunDir.y.toFixed(4)),
          Number(sunDir.z.toFixed(4)),
        ],
        skyZenithHex: `#${latestOptics.zenith.getHexString()}`,
        skyHorizonHex: `#${latestOptics.horizon.getHexString()}`,
        fogHex: `#${latestOptics.fogColor.getHexString()}`,
        boundEmissiveCount: emissiveTargets.size,
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const [mat, entry] of emissiveTargets) if (entry.role !== "signal") mat.emissiveIntensity = entry.original;
      emissiveTargets.clear();
      renderRain = null;
      boundWetSurface = null;
      rain.geometry.dispose();
      rain.material.dispose();
      skyGeo.dispose();
      skyMat?.dispose();
      webgpuSkyMat?.dispose();
      for (const cm of cloudMeshes) {
        (cm.material as THREE.MeshBasicMaterial).map?.dispose();
        cm.geometry.dispose();
        (cm.material as THREE.Material).dispose();
      }
      if (scene.fog === fog) scene.fog = priorFog;
      if (scene.background === background) scene.background = priorBackground;
      scene.remove(skyGroup, sunLight, sunLight.target, hemiLight);
      sunLight.shadow.dispose();
      ibl.dispose();
    },
  };
}

/** Opt-in local cube map. The owner decides which materials sample texture.
 * Pass an initialized renderer, and call update outside the main render pass. */
export function createLocalReflectionProbe(options: {
  subject: THREE.Object3D;
  resolution?: 32 | 64 | 128 | 256;
  minDistance?: number;
  minIntervalMs?: number;
  near?: number;
  far?: number;
}) {
  const { subject, resolution = 64, minDistance = 0.5, minIntervalMs = 200, near = 0.1, far = 100 } = options;
  if (![32, 64, 128, 256].includes(resolution) || ![minDistance, minIntervalMs, near, far].every(Number.isFinite)
    || minDistance < 0 || minIntervalMs < 0 || near <= 0 || near >= far) throw new RangeError("Invalid reflection probe limits");
  const target = new THREE.WebGLCubeRenderTarget(resolution, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
  const camera = new THREE.CubeCamera(near, far, target);
  const last = new THREE.Vector3();
  let sampledAt = -Infinity;
  const samples = { updates: 0, movedUpdates: 0 };
  target.texture.userData.pressmakeProbe = samples;
  let dirty = true, busy = false, disposed = false;
  return {
    texture: target.texture,
    invalidate() { dirty = true; },
    update(renderer: THREE.WebGLRenderer | import("three/webgpu").WebGPURenderer, scene: THREE.Scene, nowMs = performance.now()) {
      if (busy || disposed || !Number.isFinite(nowMs) || nowMs - sampledAt < minIntervalMs) return false;
      subject.getWorldPosition(camera.position);
      if (!dirty && camera.position.distanceToSquared(last) < minDistance * minDistance) return false;
      const visible = subject.visible;
      const previous = renderer.getRenderTarget();
      const face = renderer.getActiveCubeFace();
      const level = renderer.getActiveMipmapLevel();
      const xr = renderer.xr.enabled;
      const mipmaps = target.texture.generateMipmaps;
      busy = true;
      subject.visible = false;
      dirty = false;
      try {
        // Both initialized backends implement CubeCamera's synchronous six-face API.
        camera.update(renderer as THREE.WebGLRenderer, scene);
        if (samples.updates && camera.position.distanceToSquared(last) > 1e-10) samples.movedUpdates++;
        samples.updates++;
        last.copy(camera.position);
        sampledAt = nowMs;
        return true;
      } catch (error) {
        dirty = true;
        target.texture.generateMipmaps = mipmaps;
        renderer.xr.enabled = xr;
        (renderer as THREE.WebGLRenderer).setRenderTarget(previous as THREE.WebGLRenderTarget | null, face, level);
        throw error;
      } finally {
        subject.visible = visible;
        busy = false;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      target.dispose();
    },
  };
}
