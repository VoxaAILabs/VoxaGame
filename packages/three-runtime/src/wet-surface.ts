import * as THREE from "three";
import { findReflectorPlane, isCoplanarWetRoadGeometry } from "./planar-wet-road.js";
import {
  createWebGpuReflectorNode,
  getCachedThreeTslModule,
  getCachedThreeWebGpuNodeModule,
  loadThreeTslModule,
  loadThreeWebGpuNodeModule,
  type WebGpuNodeModuleLike,
  type WebGpuReflectorHandle,
  type WebGpuTslModuleLike,
} from "./render-webgpu.js";

export type ReflectionStrategy = "planar" | "ssr-probe" | "probe-only" | "off";

export type WetSurfaceGeometryKind = "planar" | "curved" | "sloped" | "auto";

export type WetSurfaceQualityTier = "high" | "medium" | "low";

export type WetSurfaceBackendKind = "webgpu" | "webgl2";

export interface ResolveWetReflectionStrategyOptions {
  readonly requestedStrategy?: ReflectionStrategy | "auto";
  readonly geometry?: THREE.BufferGeometry | null;
  readonly geometryKind?: WetSurfaceGeometryKind;
  readonly qualityTier?: WetSurfaceQualityTier;
  readonly backend?: WetSurfaceBackendKind;
}

export interface WetReflectionStrategyResolution {
  readonly requestedStrategy: ReflectionStrategy | "auto";
  readonly activeStrategy: ReflectionStrategy;
  readonly isCoplanar: boolean;
  readonly qualityTier: WetSurfaceQualityTier;
  readonly backend: WetSurfaceBackendKind;
  readonly reflectionScale: number;
  readonly updateIntervalFrames: number;
  readonly usesPlanarTarget: boolean;
  readonly usesWebGpuReflector: boolean;
  readonly usesSsr: boolean;
  readonly usesLocalProbe: boolean;
  readonly fallbackReason?: string;
}

export interface WetAsphaltSurfaceOptions {
  readonly width?: number;
  readonly length?: number;
  readonly segmentsX?: number;
  readonly segmentsZ?: number;
  /** Set a lane spacing (metres) for worn dashed dividers and paired tyre tracks in road UVs. */
  readonly laneWidth?: number;
  readonly geometry?: THREE.BufferGeometry;
  readonly geometryKind?: WetSurfaceGeometryKind;
  readonly strategy?: ReflectionStrategy | "auto";
  readonly qualityTier?: WetSurfaceQualityTier;
  readonly backend?: WetSurfaceBackendKind;
  /** Dry asphalt roughness (clamped to physical asphalt range 0.78–0.90, default 0.84). */
  readonly dryRoughness?: number;
  /** Puddle mirror roughness (clamped to physical standing-water range 0.04–0.12, default 0.07). */
  readonly puddleRoughness?: number;
  /** Initial overall surface wetness in [0, 1] (default 0.78). */
  readonly wetness?: number;
  /** Initial organic puddle coverage in [0, 1] (default 0.56). */
  readonly puddleCoverage?: number;
  /** Enable/disable live mirror reflections (default true). */
  readonly reflectionsEnabled?: boolean;
  /** Base dark asphalt sRGB hex color (default 0x1e222a — rich dark charcoal, never washed-out white). */
  readonly baseColor?: THREE.ColorRepresentation;
  /** World-space UV tile scale for asphalt aggregate noise (default 0.22). */
  readonly textureScale?: number;
  /** Planar reflection camera layer allowlist (excludes self/VFX/HUD; default [0]). */
  readonly reflectionLayers?: readonly number[];
  /** Oblique near-plane clip bias for planar reflection camera (default 0.004). */
  readonly clipBias?: number;
  /** Explicit override for planar render-target scale (`0.5` or `0.25`). */
  readonly reflectionScale?: number;
  /** Explicit override for planar reflection update throttling (frames between captures). */
  readonly updateIntervalFrames?: number;
  /** Optional viewport base resolution for sizing planar RenderTarget. */
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  /** Fog sync defaults. */
  readonly fogColor?: THREE.ColorRepresentation;
  readonly fogDensity?: number;
  /** Optional pre-built TSL reflector handle when running on WebGPU. */
  readonly webgpuReflector?: WebGpuReflectorHandle | null;
  /** Optional pre-loaded `three/webgpu` module (defaults to cached module when available). */
  readonly webgpuModule?: WebGpuNodeModuleLike | null;
  /** Optional pre-loaded `three/tsl` module (defaults to cached module when available). */
  readonly tslModule?: WebGpuTslModuleLike | null;
}

export interface WetSurfaceSampleInput {
  readonly worldX: number;
  readonly worldZ: number;
  readonly viewCosTheta: number;
  readonly incomingReflectionLuminance?: number;
}

export interface WetSurfaceSampleOutput {
  readonly puddleMask: number;
  readonly effectiveRoughness: number;
  readonly fresnel: number;
  readonly reflectionWeight: number;
  readonly directionalSpecularContribution: number;
}

export interface WetAsphaltSurfaceState {
  readonly strategy: WetReflectionStrategyResolution;
  readonly wetness: number;
  readonly puddleCoverage: number;
  readonly reflectionsEnabled: boolean;
  readonly dryRoughness: number;
  readonly puddleRoughness: number;
  readonly captureCount: number;
  readonly localProbeCaptures: number;
  readonly targetWidth: number;
  readonly targetHeight: number;
  readonly hasPlanarTarget: boolean;
  readonly hasWebGpuReflector: boolean;
}

export interface WetAsphaltSurfaceHandle {
  readonly group: THREE.Group;
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial | THREE.MeshPhysicalMaterial | (THREE.Material & Record<string, unknown>);
  readonly uniforms: Readonly<Record<string, THREE.IUniform>>;
  readonly reflectionTarget: THREE.WebGLRenderTarget | null;
  readonly reflectionCamera: THREE.PerspectiveCamera;
  setWetness(wetness: number): void;
  setPuddleCoverage(coverage: number): void;
  setReflectionsEnabled(enabled: boolean): void;
  setStrategy(strategy: ReflectionStrategy | "auto"): void;
  setQualityTier(tier: WetSurfaceQualityTier): void;
  setFog(color: THREE.ColorRepresentation, density: number): void;
  setViewportSize(width: number, height: number): void;
  attachWebGpuReflector(reflectorHandle: WebGpuReflectorHandle | null): void;
  evaluateSurfaceResponse(sample: WetSurfaceSampleInput): WetSurfaceSampleOutput;
  update(
    dt: number,
    camera?: THREE.Camera | null,
    scene?: THREE.Scene | null,
    renderer?: THREE.WebGLRenderer | null,
  ): void;
  getState(): WetAsphaltSurfaceState;
  dispose(): void;
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function smoothstepCpu(edge0: number, edge1: number, x: number): number {
  if (edge1 <= edge0) return x >= edge1 ? 1 : 0;
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function fract(x: number): number {
  return x - Math.floor(x);
}

function hash2Cpu(x: number, y: number): number {
  return fract(Math.sin(x * 127.1 + y * 311.7) * 43758.5453123);
}

function valueNoise2Cpu(x: number, y: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const a = hash2Cpu(ix, iy);
  const b = hash2Cpu(ix + 1, iy);
  const c = hash2Cpu(ix, iy + 1);
  const d = hash2Cpu(ix + 1, iy + 1);
  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

/**
 * Deterministic CPU mirror of the shader's organic multi-octave gradient puddle mask.
 * Produces varied organic puddles across world coordinates (never a uniform mirror strip).
 */
export function sampleOrganicPuddleMask(
  worldX: number,
  worldZ: number,
  puddleCoverage: number,
  wetness: number,
): number {
  const cov = clamp(puddleCoverage, 0, 1);
  const wet = clamp(wetness, 0, 1);
  if (cov <= 0.001 || wet <= 0.001) return 0;

  const macro = valueNoise2Cpu(worldX * 0.055 + 1.7, worldZ * 0.042 - 0.9);
  const medium = valueNoise2Cpu(worldX * 0.14 - 3.1, worldZ * 0.11 + 2.3);
  const detail = valueNoise2Cpu(worldX * 0.34 + 5.2, worldZ * 0.31 - 4.4);
  const fbm = macro * 0.56 + medium * 0.30 + detail * 0.14;

  // Threshold shifts smoothly with coverage; edges stay organically feathered (never binary cutoff).
  const threshold = 0.84 - cov * 0.62;
  const edge = smoothstepCpu(threshold - 0.14, threshold + 0.16, fbm);
  return clamp(edge * wet, 0, 1);
}

/**
 * Physically based Schlick Fresnel approximation (F0 = 0.02 for water, 0.04 for damp dielectric asphalt).
 */
export function evaluateSchlickFresnel(cosTheta: number, f0 = 0.02): number {
  const c = clamp(cosTheta, 0, 1);
  const oneMinus = 1 - c;
  const pow5 = oneMinus * oneMinus * oneMinus * oneMinus * oneMinus;
  return clamp(f0 + (1 - f0) * pow5, 0, 1);
}

/**
 * Selects the physically appropriate reflection strategy for a wet surface based on:
 * - Surface geometry coplanarity (`planar` vs `curved`/`sloped`)
 * - Quality tier (`high` / `medium` / `low`)
 * - Active rendering backend (`webgpu` / `webgl2`)
 */
export function resolveWetReflectionStrategy(
  options: ResolveWetReflectionStrategyOptions = {},
): WetReflectionStrategyResolution {
  const requested = options.requestedStrategy ?? "auto";
  const qualityTier: WetSurfaceQualityTier = options.qualityTier ?? "high";
  const backend: WetSurfaceBackendKind = options.backend ?? "webgl2";
  const geometryKind: WetSurfaceGeometryKind = options.geometryKind ?? "auto";

  const isCoplanar = geometryKind !== "curved" && geometryKind !== "sloped" &&
    (!options.geometry || isCoplanarWetRoadGeometry(options.geometry));
  const planar = isCoplanar && qualityTier !== "low" && requested !== "off" && requested !== "probe-only";
  return {
    requestedStrategy: requested,
    activeStrategy: requested === "off" ? "off" : planar ? "planar" : "probe-only",
    isCoplanar, qualityTier, backend,
    reflectionScale: planar ? (qualityTier === "high" ? 0.5 : 0.25) : 0,
    updateIntervalFrames: planar ? (qualityTier === "high" ? 1 : 2) : 0,
    usesPlanarTarget: planar && backend === "webgl2",
    usesWebGpuReflector: planar && backend === "webgpu",
    usesSsr: false,
    usesLocalProbe: requested !== "off" && !planar,
    ...(requested === "ssr-probe" ? { fallbackReason: "ssr-unavailable" } :
      !planar && requested !== "off" && requested !== "probe-only" ?
        { fallbackReason: isCoplanar ? "low-quality-tier-probe-only" : "non-coplanar-local-probe" } : {}),
  };
}

const UNIFIED_WET_ASPHALT_VERTEX_SHADER = /* glsl */ `
  uniform mat4 uTextureMatrix;
  varying vec4 vReflUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec2 vUv;

  void main() {
    vUv = uv;
    vec4 worldPos = modelMatrix * vec4(position, 1.0);
    vWorldPos = worldPos.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    vReflUv = uTextureMatrix * worldPos;
    gl_Position = projectionMatrix * viewMatrix * worldPos;
  }
`;

const UNIFIED_WET_ASPHALT_FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D tReflection;
  uniform samplerCube tLocalProbe;
  uniform sampler2D tWear;
  uniform float uHasLocalProbe;
  uniform float uHasPlanarReflection;
  uniform float uReflectionsEnabled;
  uniform float uWetness;
  uniform float uPuddleCoverage;
  uniform float uDryRoughness;
  uniform float uPuddleRoughness;
  uniform float uTextureScale;
  uniform float uTime;
  uniform vec3 uBaseColor;
  uniform vec3 uAmbientSkyColor;
  uniform vec3 uAmbientHorizonColor;
  uniform vec3 uKeyLightDir;
  uniform vec3 uKeyLightColor;
  uniform vec3 uFogColor;
  uniform float uFogDensity;

  varying vec4 vReflUv;
  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec2 vUv;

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

  float fbm3(vec2 p) {
    float v = 0.0;
    v += 0.56 * vnoise(p);
    v += 0.30 * vnoise(p * 2.13 + vec2(3.1, -1.7));
    v += 0.14 * vnoise(p * 4.47 + vec2(-2.4, 5.2));
    return v;
  }

  vec2 computeRainRipples(vec2 wp, float t, float strength) {
    if (strength <= 0.02) return vec2(0.0);
    vec2 cell = floor(wp * 0.9);
    vec2 local = fract(wp * 0.9) - 0.5;
    float phase = fract(t * 0.72 + hash21(cell));
    vec2 offset = (vec2(hash21(cell + 13.7), hash21(cell + 47.3)) - 0.5) * 0.48;
    float d = length(local - offset);
    float ring = sin((d - phase * 0.44) * 44.0) * exp(-d * 10.5) * (1.0 - phase);
    vec2 dir = normalize(local - offset + vec2(1e-4));
    return dir * ring * 0.018 * strength;
  }

  void main() {
    vec2 wp = vWorldPos.xz;
    vec3 V = normalize(cameraPosition - vWorldPos);
    vec3 baseN = normalize(vWorldNormal);

    // 1. Asphalt aggregate grain & micro-normal
    vec2 grainUv = wp * (uTextureScale * 8.0);
    float grainA = vnoise(grainUv);
    float grainB = vnoise(grainUv * 2.7 + vec2(11.3, 4.7));
    float detail = 1.0 - smoothstep(0.12, 0.55, length(fwidth(grainUv)));
    float aggregate = mix(0.5, grainA * 0.76 + grainB * 0.24, detail);
    float gx = vnoise(grainUv + vec2(0.35, 0.0)) - grainA;
    float gz = vnoise(grainUv + vec2(0.0, 0.35)) - grainA;

    // 2. Organic multi-octave gradient puddle mask
    float macro = vnoise(wp * 0.055 + vec2(1.7, -0.9));
    float med = vnoise(wp * 0.14 + vec2(-3.1, 2.3));
    float det = vnoise(wp * 0.34 + vec2(5.2, -4.4));
    float puddleNoise = macro * 0.56 + med * 0.30 + det * 0.14;
    float puddleThreshold = 0.84 - clamp(uPuddleCoverage, 0.0, 1.0) * 0.62;
    float puddleMask = smoothstep(-0.14, 0.16, puddleNoise - puddleThreshold) * clamp(uWetness, 0.0, 1.0);

    // 3. Dry/wet dual roughness stratification & micro-normal damping inside puddles
    vec3 wear = texture2D(tWear, vUv).rgb * 12.75;
    float dampMask = clamp(uWetness * 0.78 + puddleMask * 0.22, 0.0, 1.0);
    float roughness = mix(uDryRoughness, uPuddleRoughness, puddleMask);
    vec2 ripple = computeRainRipples(wp, uTime, puddleMask);
    float dryNormalScale = mix(0.075, 0.006, puddleMask) * detail;
    vec3 N = normalize(baseN + vec3(gx * dryNormalScale + ripple.x, 0.0, gz * dryNormalScale + ripple.y));

    // 4. Wet darkening of asphalt albedo (physically darker wet mineral pores — never washed-out white)
    vec3 asphaltAlbedo = uBaseColor * mix(0.92, 1.08, aggregate);
    asphaltAlbedo *= mix(1.0, 0.42, dampMask) * wear;

    // 5. Direct key lighting + GGX-like tight wet specular lobe
    vec3 L = normalize(uKeyLightDir);
    vec3 H = normalize(L + V);
    float NdotL = max(dot(N, L), 0.0);
    float NdotV = max(dot(N, V), 0.001);
    float NdotH = max(dot(N, H), 0.0);
    float specPower = mix(18.0, 260.0, 1.0 - clamp(roughness, 0.04, 0.95));
    float keySpec = pow(clamp(NdotH, 0.00001, 1.0), specPower) * mix(0.008, 0.05, puddleMask) * NdotL;

    // 6. Physically based Schlick Fresnel
    float f0 = mix(0.04, 0.02, puddleMask);
    float fresnel = f0 + (1.0 - f0) * pow(clamp(1.0 - NdotV, 0.0, 1.0), 5.0);

    // 7. Real mirror reflection sampling (Planar RenderTarget + local horizon/sky probe fallback)
    vec3 R = reflect(-V, N);
    float upFactor = clamp(R.y * 0.5 + 0.5, 0.0, 1.0);
    vec3 probeRefl = mix(uAmbientHorizonColor, uAmbientSkyColor, pow(clamp(upFactor, 0.0, 1.0), 0.65));

    if (uHasLocalProbe > 0.5) probeRefl = textureCube(tLocalProbe, R).rgb;
    vec3 planarRefl = probeRefl;
    if (uHasPlanarReflection > 0.5 && uReflectionsEnabled > 0.5 && vReflUv.w > 0.0001) {
      vec2 projUv = vReflUv.xy / vReflUv.w;
      vec2 perturb = (N.xz * mix(0.018, 0.006, puddleMask)) + ripple * 0.55;
      vec2 sampleUv = clamp(projUv + perturb, vec2(0.002), vec2(0.998));
      // Subtle roughness-weighted vertical blur taps for crisp puddles vs streaked damp asphalt
      float blurSpan = mix(0.0085, 0.0012, puddleMask);
      vec3 c0 = texture2D(tReflection, sampleUv).rgb;
      vec3 c1 = texture2D(tReflection, clamp(sampleUv + vec2(0.0, blurSpan), vec2(0.002), vec2(0.998))).rgb;
      vec3 c2 = texture2D(tReflection, clamp(sampleUv - vec2(0.0, blurSpan), vec2(0.002), vec2(0.998))).rgb;
      planarRefl = c0 * 0.52 + (c1 + c2) * 0.24;
    }

    vec3 diffuse = asphaltAlbedo * (uAmbientHorizonColor * 0.42 + uKeyLightColor * (0.28 + NdotL * 0.68));
    float reflStrength = clamp(uReflectionsEnabled, 0.0, 1.0) * clamp(fresnel + puddleMask * 0.21, 0.0, 1.0) * mix(0.14, 0.96, puddleMask);
    vec3 reflectionColor = mix(probeRefl * 0.35, planarRefl, uHasPlanarReflection) * reflStrength;
    vec3 col = diffuse + reflectionColor + uKeyLightColor * keySpec;

    // 8. Exponential aerial perspective fog
    float dist = length(cameraPosition - vWorldPos);
    float fogFactor = 1.0 - exp(-uFogDensity * uFogDensity * dist * dist);
    col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function buildPlanarMirrorTransform(
  planeMesh: THREE.Object3D,
  mainCamera: THREE.Camera,
  reflectionCamera: THREE.PerspectiveCamera,
  textureMatrix: THREE.Matrix4,
  clipBias: number,
): boolean {
  if (!(mainCamera instanceof THREE.PerspectiveCamera)) return false;

  const reflectorWorldPos = new THREE.Vector3();
  const cameraWorldPos = new THREE.Vector3();
  const rotationMatrix = new THREE.Matrix4();
  const normal = new THREE.Vector3(0, 1, 0);
  const view = new THREE.Vector3();
  const lookAtPosition = new THREE.Vector3(0, 0, -1);
  const target = new THREE.Vector3();

  planeMesh.updateWorldMatrix(true, false);
  mainCamera.updateMatrixWorld();

  reflectorWorldPos.setFromMatrixPosition(planeMesh.matrixWorld);
  cameraWorldPos.setFromMatrixPosition(mainCamera.matrixWorld);

  rotationMatrix.extractRotation(planeMesh.matrixWorld);
  normal.set(0, 0, 1).applyMatrix4(rotationMatrix).normalize();

  view.subVectors(reflectorWorldPos, cameraWorldPos);
  if (view.dot(normal) > 0) return false;

  view.reflect(normal).negate();
  view.add(reflectorWorldPos);

  rotationMatrix.extractRotation(mainCamera.matrixWorld);
  lookAtPosition.set(0, 0, -1).applyMatrix4(rotationMatrix).add(cameraWorldPos);

  target.subVectors(reflectorWorldPos, lookAtPosition).reflect(normal).negate().add(reflectorWorldPos);

  reflectionCamera.position.copy(view);
  reflectionCamera.up.set(0, 1, 0).applyMatrix4(rotationMatrix).reflect(normal);
  reflectionCamera.lookAt(target);
  reflectionCamera.fov = mainCamera.fov;
  reflectionCamera.aspect = mainCamera.aspect;
  reflectionCamera.near = mainCamera.near;
  reflectionCamera.far = mainCamera.far;
  reflectionCamera.updateMatrixWorld();
  reflectionCamera.projectionMatrix.copy(mainCamera.projectionMatrix);

  // Texture projection matrix for sampling reflected image from worldPos
  textureMatrix.set(
    0.5, 0.0, 0.0, 0.5,
    0.0, 0.5, 0.0, 0.5,
    0.0, 0.0, 0.5, 0.5,
    0.0, 0.0, 0.0, 1.0,
  );
  textureMatrix.multiply(reflectionCamera.projectionMatrix);
  textureMatrix.multiply(reflectionCamera.matrixWorldInverse);

  // Oblique near-plane clipping to prevent geometry below the road from leaking into the reflection
  const reflectorPlane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, reflectorWorldPos);
  reflectorPlane.applyMatrix4(reflectionCamera.matrixWorldInverse);

  const clipPlane = new THREE.Vector4(
    reflectorPlane.normal.x,
    reflectorPlane.normal.y,
    reflectorPlane.normal.z,
    reflectorPlane.constant,
  );
  const proj = reflectionCamera.projectionMatrix;
  const q = new THREE.Vector4(
    (Math.sign(clipPlane.x) + proj.elements[8]!) / proj.elements[0]!,
    (Math.sign(clipPlane.y) + proj.elements[9]!) / proj.elements[5]!,
    -1.0,
    (1.0 + proj.elements[10]!) / proj.elements[14]!,
  );
  clipPlane.multiplyScalar(2.0 / clipPlane.dot(q));
  proj.elements[2] = clipPlane.x;
  proj.elements[6] = clipPlane.y;
  proj.elements[10] = clipPlane.z + 1.0 - clipBias;
  proj.elements[14] = clipPlane.w;
  return true;
}

/**
 * Unified wet asphalt PBR surface combining:
 * - Asphalt micro-normal & aggregate grain noise (dark charcoal, never washed-out white)
 * - Dual dry/wet roughness stratification (dry 0.78–0.90, puddle 0.04–0.12)
 * - Organic multi-octave gradient puddle mask
 * - Physically based Schlick Fresnel
 * - Geometry-aware reflection strategy (`planar` / `probe-only` / `off`) with
 *   throttled half/quarter-res planar RenderTarget on WebGL2 and TSL `reflector` hook on WebGPU.
 */
export function createWetAsphaltSurface(
  options: WetAsphaltSurfaceOptions = {},
): WetAsphaltSurfaceHandle {
  const customGeometry = options.geometry ?? null;
  const width = Math.max(2, options.width ?? 120);
  const length = Math.max(2, options.length ?? 280);
  const segX = Math.max(1, Math.floor(options.segmentsX ?? 1));
  const segZ = Math.max(1, Math.floor(options.segmentsZ ?? 1));
  const geometry = customGeometry ?? new THREE.PlaneGeometry(width, length, segX, segZ);
  const ownsGeometry = customGeometry === null;

  const dryRoughness = clamp(options.dryRoughness ?? 0.84, 0.78, 0.9);
  const puddleRoughness = clamp(options.puddleRoughness ?? 0.07, 0.04, 0.12);
  let wetness = clamp(options.wetness ?? 0.78, 0, 1);
  let puddleCoverage = clamp(options.puddleCoverage ?? 0.56, 0, 1);
  let requestedReflections = options.reflectionsEnabled ?? true;
  let reflectionsEnabled = requestedReflections && options.strategy !== "off";
  let requestedStrategy: ReflectionStrategy | "auto" = options.strategy ?? "auto";
  let qualityTier: WetSurfaceQualityTier = options.qualityTier ?? "high";
  const backend: WetSurfaceBackendKind = options.backend ?? "webgl2";
  const geometryKind: WetSurfaceGeometryKind = options.geometryKind ?? (customGeometry ? "auto" : "planar");
  const clipBias = options.clipBias ?? 0.004;
  const reflectionLayers = options.reflectionLayers ?? [0];

  let viewportWidth = Math.max(64, Math.floor(options.viewportWidth ?? 1280));
  let viewportHeight = Math.max(64, Math.floor(options.viewportHeight ?? 720));
  let resolution = resolveWetReflectionStrategy({
    requestedStrategy,
    geometry,
    geometryKind,
    qualityTier,
    backend,
  });

  const effectiveScale = (): number =>
    options.reflectionScale !== undefined && resolution.activeStrategy !== "off" && resolution.activeStrategy !== "probe-only"
      ? clamp(options.reflectionScale, 0.125, 1)
      : resolution.reflectionScale;

  const effectiveInterval = (): number =>
    options.updateIntervalFrames !== undefined && options.updateIntervalFrames >= 1
      ? Math.floor(options.updateIntervalFrames)
      : resolution.updateIntervalFrames;

  let reflectionTarget: THREE.WebGLRenderTarget | null = null;
  let webgpuReflector: WebGpuReflectorHandle | null = options.webgpuReflector ?? null;
  let targetWidth = 0;
  let targetHeight = 0;
  let captureCount = 0;
  let frameCounter = 0;
  let elapsedTime = 0;
  let disposed = false;

  let cubeTarget: THREE.WebGLCubeRenderTarget | undefined;
  let probe: THREE.CubeCamera | undefined;
  let probeCaptures = 0;
  const reflectionCamera = new THREE.PerspectiveCamera();
  reflectionCamera.layers.disableAll();
  for (const layer of reflectionLayers) {
    reflectionCamera.layers.enable(Math.max(0, Math.min(31, Math.floor(layer))));
  }

  // A static, mip-filtered road-space wear texture follows the UVs around bends.
  // Keep the lane pattern opt-in for unmarked pavement and plazas.
  const laneWidth = options.laneWidth;
  const painted = laneWidth !== undefined && Number.isFinite(laneWidth) && laneWidth > 0;
  // Map value 20 is neutral so the paint has headroom above dark asphalt.
  const wearSize = painted ? 512 : 1;
  const wearData = new Uint8Array(wearSize * wearSize * 4);
  for (let i = 0; i < wearSize * wearSize; i++) {
    let value = 1;
    if (painted) {
      const x = ((i % wearSize + 0.5) / wearSize - 0.5) * width;
      const z = (Math.floor(i / wearSize) + 0.5) / wearSize * length;
      const fromLine = Math.abs(x - laneWidth * Math.round(x / laneWidth));
      const tyre = 1 - smoothstepCpu(0.06, 0.24, Math.abs(fromLine - laneWidth * 0.26));
      const paint = (1 - smoothstepCpu(0.045, 0.09, fromLine)) * (z % 7 < 3.2 ? 1 : 0);
      value = 0.9 - tyre * 0.22 + paint * (3 + 8 * valueNoise2Cpu(x*32, z*12));
    }
    const byte = Math.round(value * 20);
    wearData.set([byte, byte, byte, 255], i * 4);
  }
  const wear = new THREE.DataTexture(wearData, wearSize, wearSize);
  wear.magFilter = THREE.LinearFilter;
  wear.minFilter = THREE.LinearMipmapLinearFilter;
  wear.generateMipmaps = true;
  wear.needsUpdate = true;

  const uniforms: Record<string, THREE.IUniform> = {
    tWear: { value: wear },
    tReflection: { value: null },
    tLocalProbe: { value: null },
    uHasLocalProbe: { value: 0 },
    uTextureMatrix: { value: new THREE.Matrix4() },
    uHasPlanarReflection: { value: 0.0 },
    uReflectionsEnabled: { value: reflectionsEnabled ? 1.0 : 0.0 },
    uWetness: { value: wetness },
    uPuddleCoverage: { value: puddleCoverage },
    uDryRoughness: { value: dryRoughness },
    uPuddleRoughness: { value: puddleRoughness },
    uTextureScale: { value: options.textureScale ?? 0.22 },
    uTime: { value: 0 },
    uBaseColor: { value: new THREE.Color(options.baseColor ?? 0x1e222a) },
    uAmbientSkyColor: { value: new THREE.Color(0x28456e) },
    uAmbientHorizonColor: { value: new THREE.Color(0x18263b) },
    uKeyLightDir: { value: new THREE.Vector3(0.42, 0.58, -0.7).normalize() },
    uKeyLightColor: { value: new THREE.Color(0xcce2ff) },
    uFogColor: { value: new THREE.Color(options.fogColor ?? 0x0b1526) },
    uFogDensity: { value: options.fogDensity ?? 0.0042 },
  };

  const buildWebGpuAsphaltMaps = (
    w: number,
    cov: number,
  ): { roughnessMap: THREE.DataTexture; puddleMaskMap: THREE.DataTexture } => {
    const texSize = 64;
    const roughData = new Uint8Array(texSize * texSize * 4);
    const maskData = new Uint8Array(texSize * texSize * 4);
    for (let y = 0; y < texSize; y++) {
      for (let x = 0; x < texSize; x++) {
        const mask = sampleOrganicPuddleMask((x / texSize - 0.5) * width, (0.5 - y / texSize) * length, cov, w);
        const effRough = dryRoughness * (1 - mask) + puddleRoughness * mask;
        const rByte = Math.round(clamp(effRough, 0, 1) * 255);
        const mByte = Math.round(clamp(mask, 0, 1) * 255);
        const idx = (y * texSize + x) * 4;
        roughData[idx] = rByte;
        roughData[idx + 1] = rByte;
        roughData[idx + 2] = rByte;
        roughData[idx + 3] = 255;
        maskData[idx] = mByte;
        maskData[idx + 1] = mByte;
        maskData[idx + 2] = mByte;
        maskData[idx + 3] = 255;
      }
    }
    const roughnessMap = new THREE.DataTexture(
      roughData,
      texSize,
      texSize,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    roughnessMap.wrapS = THREE.RepeatWrapping;
    roughnessMap.wrapT = THREE.RepeatWrapping;
    roughnessMap.magFilter = THREE.LinearFilter;
    roughnessMap.generateMipmaps = true;
    roughnessMap.minFilter = THREE.LinearMipmapLinearFilter;
    roughnessMap.needsUpdate = true;

    const puddleMaskMap = new THREE.DataTexture(
      maskData,
      texSize,
      texSize,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    puddleMaskMap.wrapS = THREE.RepeatWrapping;
    puddleMaskMap.wrapT = THREE.RepeatWrapping;
    puddleMaskMap.magFilter = THREE.LinearFilter;
    puddleMaskMap.generateMipmaps = true;
    puddleMaskMap.minFilter = THREE.LinearMipmapLinearFilter;
    puddleMaskMap.needsUpdate = true;
    return { roughnessMap, puddleMaskMap };
  };

  // Indexed strips often begin with three collinear vertices. Use the first
  // non-degenerate triangle and verify every vertex against the same plane.
  const pose = customGeometry ? findReflectorPlane(customGeometry) : null;
  const plane = new THREE.Object3D();
  if (pose) {
    plane.position.copy(pose.origin);
    plane.quaternion.copy(pose.rotation);
    const n = new THREE.Vector3(0, 0, 1).applyQuaternion(pose.rotation);
    if (n.y < -1e-6) plane.rotateX(Math.PI);
  }

  let webgpuRoughnessMap: THREE.DataTexture | null = null;
  let webgpuPuddleMaskMap: THREE.DataTexture | null = null;
  let webgpuMaterial: (THREE.Material & Record<string, unknown>) | null = null;
  let webgpuMaterialIsNode = false;
  let webgpuReflectionsUniform: { value: unknown } | null = null;
  let webgpuWetnessUniform: { value: unknown } | null = null;
  let glslMaterial: THREE.ShaderMaterial | null = null;

  const wireWebGpuNodeGraph = (
    mat: THREE.Material & Record<string, unknown>,
    reflectorHandle: WebGpuReflectorHandle | null,
    tslMod: WebGpuTslModuleLike | null,
  ): void => {
    if (!webgpuMaterialIsNode || !tslMod) return;
    if (typeof tslMod.uniform === "function") {
      webgpuReflectionsUniform =
        webgpuReflectionsUniform ?? tslMod.uniform(reflectionsEnabled ? 1.0 : 0.0);
      webgpuWetnessUniform = webgpuWetnessUniform ?? tslMod.uniform(wetness);
      webgpuReflectionsUniform.value = reflectionsEnabled ? 1.0 : 0.0;
      webgpuWetnessUniform.value = wetness;
    }

    const canWireReflector =
      reflectionsEnabled && resolution.usesWebGpuReflector && Boolean(reflectorHandle?.active && reflectorHandle.node) &&
      typeof tslMod.texture === "function" &&
      typeof tslMod.dot === "function" &&
      typeof tslMod.clamp === "function" &&
      typeof tslMod.sub === "function" &&
      typeof tslMod.add === "function" &&
      typeof tslMod.mul === "function" &&
      typeof tslMod.pow === "function" &&
      typeof tslMod.mix === "function" &&
      tslMod.normalView !== undefined &&
      tslMod.positionViewDirection !== undefined &&
      webgpuPuddleMaskMap !== null &&
      webgpuReflectionsUniform !== null &&
      webgpuWetnessUniform !== null;

    if (canWireReflector && reflectorHandle?.node) {
      const maskTexNode = tslMod.texture!(webgpuPuddleMaskMap!) as { r?: unknown };
      const puddleMaskNode = tslMod.mul!(maskTexNode.r ?? maskTexNode, webgpuWetnessUniform!);
      const ndotv = tslMod.clamp!(
        tslMod.dot!(tslMod.normalView, tslMod.positionViewDirection),
        0.001,
        1.0,
      );
      const oneMinus = tslMod.sub!(1.0, ndotv);
      const f0 = tslMod.mix!(0.04, 0.02, puddleMaskNode);
      const fresnel = tslMod.add!(f0, tslMod.mul!(tslMod.sub!(1.0, f0), tslMod.pow!(oneMinus, 5.0)));
      // Boost puddle mirror response so overhead & moderate angles reflect bright geometry while
      // still obeying Schlick Fresnel grazing amplification and dry/wet roughness stratification.
      const puddleBoost = tslMod.clamp!(tslMod.add!(fresnel, tslMod.mul!(puddleMaskNode, 0.32)), 0.0, 1.0);
      const reflWeight = tslMod.mul!(
        webgpuReflectionsUniform!,
        tslMod.mul!(puddleBoost, tslMod.mix!(0.16, 0.96, puddleMaskNode)),
      );
      const rawRefl = reflectorHandle.node as { rgb?: unknown };
      const reflColor = rawRefl.rgb ?? reflectorHandle.node;
      mat.emissiveNode = tslMod.mul!(reflColor, reflWeight);
      mat.needsUpdate = true;
    } else {
      mat.emissiveNode = null;
      mat.needsUpdate = true;
    }
  };

  const buildWebGpuMaterial = (
    reflectorHandle: WebGpuReflectorHandle | null,
  ): THREE.Material & Record<string, unknown> => {
    const maps = buildWebGpuAsphaltMaps(wetness, puddleCoverage);
    webgpuRoughnessMap?.dispose();
    webgpuPuddleMaskMap?.dispose();
    webgpuRoughnessMap = maps.roughnessMap;
    webgpuPuddleMaskMap = maps.puddleMaskMap;

    const webgpuMod =
      options.webgpuModule ?? reflectorHandle?.webgpuModule ?? getCachedThreeWebGpuNodeModule();
    const tslMod =
      options.tslModule ?? reflectorHandle?.tslModule ?? getCachedThreeTslModule();
    const matParams: Record<string, unknown> = {
      name: "VoxaUnifiedWetAsphaltWebGpuMaterial",
      color: new THREE.Color(options.baseColor ?? 0x1e222a).multiplyScalar(12.75 * (1 - wetness * 0.52)),
      roughness: 1.0,
      roughnessMap: webgpuRoughnessMap,
      map: wear,
      metalness: reflectionsEnabled ? 0.18 * wetness : 0.02,
      clearcoat: reflectionsEnabled ? clamp(wetness * puddleCoverage * 0.45, 0, 1) : 0,
      clearcoatRoughness: puddleRoughness,
      envMapIntensity: reflectionsEnabled ? 0.52 : 0,
    };

    const NodeCtor =
      webgpuMod?.MeshPhysicalNodeMaterial ?? webgpuMod?.MeshStandardNodeMaterial;
    let mat: THREE.Material & Record<string, unknown>;
    if (typeof NodeCtor === "function") {
      mat = new NodeCtor(matParams);
      webgpuMaterialIsNode = true;
      wireWebGpuNodeGraph(mat, reflectorHandle, tslMod);
    } else {
      mat = new THREE.MeshPhysicalMaterial({
        ...(matParams as THREE.MeshPhysicalMaterialParameters),
        reflectivity: reflectionsEnabled ? 0.92 : 0.08,
      }) as unknown as THREE.Material & Record<string, unknown>;
      webgpuMaterialIsNode = false;
    }
    return mat;
  };

  if (backend === "webgpu") {
    webgpuMaterial = buildWebGpuMaterial(webgpuReflector);
  } else {
    glslMaterial = new THREE.ShaderMaterial({
      name: "VoxaUnifiedWetAsphaltMaterial",
      uniforms,
      vertexShader: UNIFIED_WET_ASPHALT_VERTEX_SHADER,
      fragmentShader: UNIFIED_WET_ASPHALT_FRAGMENT_SHADER,
    });
  }

  const syncWebGpuMaterial = (): void => {
    if (!webgpuMaterial) return;
    const maps = buildWebGpuAsphaltMaps(wetness, puddleCoverage);
    // Update DataTexture contents in-place so existing TSL TextureNode references stay live!
    if (webgpuRoughnessMap && webgpuRoughnessMap.image?.data && maps.roughnessMap.image?.data) {
      (webgpuRoughnessMap.image.data as Uint8Array).set(maps.roughnessMap.image.data as Uint8Array);
      webgpuRoughnessMap.needsUpdate = true;
      maps.roughnessMap.dispose();
    } else {
      webgpuRoughnessMap?.dispose();
      webgpuRoughnessMap = maps.roughnessMap;
      webgpuMaterial.roughnessMap = webgpuRoughnessMap;
    }
    if (webgpuPuddleMaskMap && webgpuPuddleMaskMap.image?.data && maps.puddleMaskMap.image?.data) {
      (webgpuPuddleMaskMap.image.data as Uint8Array).set(maps.puddleMaskMap.image.data as Uint8Array);
      webgpuPuddleMaskMap.needsUpdate = true;
      maps.puddleMaskMap.dispose();
    } else {
      webgpuPuddleMaskMap?.dispose();
      webgpuPuddleMaskMap = maps.puddleMaskMap;
    }

    (webgpuMaterial.color as THREE.Color | undefined)
      ?.set(options.baseColor ?? 0x1e222a)
      .multiplyScalar(12.75 * (1 - wetness * 0.52));
    webgpuMaterial.metalness = reflectionsEnabled ? 0.18 * wetness : 0.02;
    webgpuMaterial.clearcoat = reflectionsEnabled ? clamp(wetness * puddleCoverage * 0.45, 0, 1) : 0;
    webgpuMaterial.clearcoatRoughness = puddleRoughness;
    if (!webgpuMaterialIsNode) {
      webgpuMaterial.reflectivity = reflectionsEnabled ? 0.92 : 0.08;
    }
    webgpuMaterial.envMapIntensity = reflectionsEnabled ? 0.52 : 0;
    if (webgpuReflectionsUniform) {
      webgpuReflectionsUniform.value = reflectionsEnabled ? 1.0 : 0.0;
    }
    if (webgpuWetnessUniform) {
      webgpuWetnessUniform.value = wetness;
    }
  };

  let activeMaterial: THREE.ShaderMaterial | THREE.MeshPhysicalMaterial | (THREE.Material & Record<string, unknown>) =
    (glslMaterial ?? webgpuMaterial)!;

  const mesh = new THREE.Mesh(geometry, activeMaterial);
  mesh.name = "VoxaUnifiedWetAsphaltMesh";
  if (!customGeometry) {
    mesh.rotation.x = -Math.PI / 2;
  }
  mesh.receiveShadow = true;
  mesh.add(plane);

  const group = new THREE.Group();
  group.name = "VoxaWetAsphaltSurface";
  group.add(mesh);

  const attachReflectorTargetToMesh = (reflectorHandle: WebGpuReflectorHandle | null): void => {
    if (!reflectorHandle?.target) return;
    // ReflectorBaseNode computes reflection plane normal as local (0, 0, 1) transformed by target.matrixWorld.
    // Mounting target directly as a child of `mesh` ensures it inherits `group` + `mesh` world transforms
    // and points straight along the surface normal (+Y for default rotated PlaneGeometry).
    reflectorHandle.target.position.copy(plane.position);
    reflectorHandle.target.quaternion.copy(plane.quaternion);
    reflectorHandle.target.scale.set(1, 1, 1);
    mesh.add(reflectorHandle.target);
    mesh.updateMatrixWorld(true);
  };

  attachReflectorTargetToMesh(webgpuReflector);

  const syncRenderTarget = (): void => {
    if (disposed) return;
    const scale = effectiveScale();
    const shouldAllocatePlanar =
      reflectionsEnabled && resolution.usesPlanarTarget && scale > 0;
    if (!shouldAllocatePlanar) {
      if (reflectionTarget) {
        reflectionTarget.dispose();
        reflectionTarget = null;
      }
      targetWidth = 0;
      targetHeight = 0;
      uniforms.tReflection!.value = null;
      uniforms.uHasPlanarReflection!.value = 0.0;
      return;
    }

    const nextW = Math.max(64, Math.round(viewportWidth * scale));
    const nextH = Math.max(64, Math.round(viewportHeight * scale));
    if (reflectionTarget && targetWidth === nextW && targetHeight === nextH) {
      uniforms.tReflection!.value = reflectionTarget.texture;
      return;
    }
    reflectionTarget?.dispose();
    reflectionTarget = new THREE.WebGLRenderTarget(nextW, nextH, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      format: THREE.RGBAFormat,
      depthBuffer: true,
      stencilBuffer: false,
    });
    targetWidth = nextW;
    targetHeight = nextH;
    uniforms.tReflection!.value = reflectionTarget.texture;
  };

  const recomputeStrategy = (): void => {
    resolution = resolveWetReflectionStrategy({
      requestedStrategy,
      geometry,
      geometryKind,
      qualityTier,
      backend,
    });
    reflectionsEnabled = requestedReflections && resolution.activeStrategy !== "off";
    uniforms.uReflectionsEnabled!.value = reflectionsEnabled ? 1 : 0;
    syncRenderTarget();
    syncWebGpuMaterial();
    uniforms.uHasLocalProbe!.value = 0;
    if (webgpuMaterial) {
      webgpuMaterial.envMap = null;
      wireWebGpuNodeGraph(webgpuMaterial, webgpuReflector, options.tslModule ?? getCachedThreeTslModule());
    }
  };

  syncRenderTarget();

  return {
    group,
    mesh,
    get material() {
      return activeMaterial;
    },
    uniforms,
    get reflectionTarget() {
      return reflectionTarget;
    },
    reflectionCamera,
    setWetness(next: number): void {
      if (disposed) return;
      if (wetness === next) return;
      wetness = clamp(next, 0, 1);
      uniforms.uWetness!.value = wetness;
      syncWebGpuMaterial();
    },
    setPuddleCoverage(next: number): void {
      if (disposed) return;
      if (puddleCoverage === next) return;
      puddleCoverage = clamp(next, 0, 1);
      uniforms.uPuddleCoverage!.value = puddleCoverage;
      syncWebGpuMaterial();
    },
    setReflectionsEnabled(enabled: boolean): void {
      if (disposed) return;
      if (requestedReflections === Boolean(enabled)) return;
      requestedReflections = Boolean(enabled);
      reflectionsEnabled = requestedReflections && resolution.activeStrategy !== "off";
      uniforms.uReflectionsEnabled!.value = reflectionsEnabled ? 1.0 : 0.0;
      syncRenderTarget();
      syncWebGpuMaterial();
      if (webgpuMaterial && resolution.usesWebGpuReflector) {
        wireWebGpuNodeGraph(webgpuMaterial, webgpuReflector,
          options.tslModule ?? webgpuReflector?.tslModule ?? getCachedThreeTslModule());
      }
    },
    setStrategy(nextStrategy: ReflectionStrategy | "auto"): void {
      if (disposed) return;
      requestedStrategy = nextStrategy;
      recomputeStrategy();
    },
    setQualityTier(nextTier: WetSurfaceQualityTier): void {
      if (disposed) return;
      qualityTier = nextTier;
      recomputeStrategy();
    },
    setFog(color: THREE.ColorRepresentation, density: number): void {
      if (disposed) return;
      (uniforms.uFogColor!.value as THREE.Color).set(color);
      if (Number.isFinite(density) && density >= 0) {
        uniforms.uFogDensity!.value = density;
      }
    },
    setViewportSize(w: number, h: number): void {
      if (disposed) return;
      if (Number.isFinite(w) && w > 0) viewportWidth = Math.max(64, Math.floor(w));
      if (Number.isFinite(h) && h > 0) viewportHeight = Math.max(64, Math.floor(h));
      syncRenderTarget();
    },
    attachWebGpuReflector(nextReflector: WebGpuReflectorHandle | null): void {
      if (disposed) return;
      if (webgpuReflector?.target) {
        webgpuReflector.target.removeFromParent();
      }
      webgpuReflector = nextReflector;
      attachReflectorTargetToMesh(webgpuReflector);
      if (backend === "webgpu") {
        const tslMod =
          options.tslModule ?? webgpuReflector?.tslModule ?? getCachedThreeTslModule();
        if (!webgpuMaterialIsNode && (options.webgpuModule ?? webgpuReflector?.webgpuModule ?? getCachedThreeWebGpuNodeModule())) {
          const prevMat = webgpuMaterial;
          webgpuReflectionsUniform = null;
          webgpuWetnessUniform = null;
          webgpuMaterial = buildWebGpuMaterial(webgpuReflector);
          activeMaterial = webgpuMaterial;
          mesh.material = activeMaterial;
          prevMat?.dispose();
        } else if (webgpuMaterial) {
          wireWebGpuNodeGraph(webgpuMaterial, webgpuReflector, tslMod);
        }
      }
    },
    evaluateSurfaceResponse(sample: WetSurfaceSampleInput): WetSurfaceSampleOutput {
      const puddleMask = sampleOrganicPuddleMask(
        sample.worldX,
        sample.worldZ,
        puddleCoverage,
        wetness,
      );
      const effectiveRoughness = dryRoughness * (1 - puddleMask) + puddleRoughness * puddleMask;
      const f0 = 0.04 * (1 - puddleMask) + 0.02 * puddleMask;
      const fresnel = evaluateSchlickFresnel(sample.viewCosTheta, f0);
      const activeMirrorFactor =
        reflectionsEnabled && resolution.activeStrategy !== "off"
          ? resolution.activeStrategy === "planar"
            ? 1.0
            : 0.38
          : 0.0;
      const reflectionWeight = activeMirrorFactor * fresnel * (0.14 + 0.82 * puddleMask);
      const incoming = Math.max(0, sample.incomingReflectionLuminance ?? 1.0);
      const directionalSpecularContribution = Number((reflectionWeight * incoming).toFixed(5));
      return {
        puddleMask: Number(puddleMask.toFixed(5)),
        effectiveRoughness: Number(effectiveRoughness.toFixed(5)),
        fresnel: Number(fresnel.toFixed(5)),
        reflectionWeight: Number(reflectionWeight.toFixed(5)),
        directionalSpecularContribution,
      };
    },
    update(
      dt: number,
      camera?: THREE.Camera | null,
      scene?: THREE.Scene | null,
      renderer?: THREE.WebGLRenderer | null,
    ): void {
      if (disposed) return;
      if (Number.isFinite(dt) && dt > 0) {
        elapsedTime += dt;
        uniforms.uTime!.value = elapsedTime;
      }

      if (webgpuReflector?.target) {
        mesh.updateMatrixWorld(true);
      }

      if (reflectionsEnabled && resolution.usesLocalProbe && scene && renderer && camera) {
        const raw = (renderer as THREE.WebGLRenderer & { activeRenderer?: THREE.WebGLRenderer }).activeRenderer ?? renderer;
        if (!raw.setRenderTarget || frameCounter++ % (qualityTier === "low" ? 30 : 12)) return;
        cubeTarget ??= new THREE.WebGLCubeRenderTarget(64, { generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter });
        probe ??= new THREE.CubeCamera(0.2, 200, cubeTarget);
        camera.getWorldPosition(probe.position);
        const visible = mesh.visible;
        const previous = raw.getRenderTarget();
        try {
          mesh.visible = false;
          probe.update(raw, scene);
          probeCaptures++;
          uniforms.tLocalProbe!.value = cubeTarget.texture;
          uniforms.uHasLocalProbe!.value = 1;
          if (webgpuMaterial && webgpuMaterial.envMap !== cubeTarget.texture) {
            webgpuMaterial.envMap = cubeTarget.texture;
            webgpuMaterial.needsUpdate = true;
          }
        } finally {
          mesh.visible = visible;
          raw.setRenderTarget(previous);
        }
        return;
      }
      if (
        !reflectionsEnabled ||
        !resolution.usesPlanarTarget ||
        !reflectionTarget ||
        !camera ||
        !scene ||
        !renderer ||
        typeof renderer.setRenderTarget !== "function" ||
        typeof renderer.render !== "function"
      ) {
        if (!reflectionsEnabled || !resolution.usesPlanarTarget) {
          uniforms.uHasPlanarReflection!.value = 0.0;
        }
        return;
      }

      const interval = Math.max(1, effectiveInterval());
      const shouldCapture = captureCount === 0 || frameCounter % interval === 0;
      frameCounter += 1;
      if (!shouldCapture) return;

      const matrix = uniforms.uTextureMatrix!.value as THREE.Matrix4;
      const valid = buildPlanarMirrorTransform(plane, camera, reflectionCamera, matrix, clipBias);
      if (!valid) {
        uniforms.uHasPlanarReflection!.value = 0.0;
        return;
      }

      const prevTarget = renderer.getRenderTarget?.() ?? null;
      const prevXr = renderer.xr?.enabled;
      const prevShadowAuto = renderer.shadowMap?.autoUpdate;
      const prevVisible = mesh.visible;
      try {
        mesh.visible = false;
        if (renderer.xr) renderer.xr.enabled = false;
        if (renderer.shadowMap) renderer.shadowMap.autoUpdate = false;
        renderer.setRenderTarget(reflectionTarget);
        renderer.clear?.();
        renderer.render(scene, reflectionCamera);
        captureCount += 1;
        uniforms.uHasPlanarReflection!.value = 1.0;
      } catch {
        uniforms.uHasPlanarReflection!.value = 0.0;
      } finally {
        mesh.visible = prevVisible;
        if (renderer.xr && prevXr !== undefined) renderer.xr.enabled = prevXr;
        if (renderer.shadowMap && prevShadowAuto !== undefined) {
          renderer.shadowMap.autoUpdate = prevShadowAuto;
        }
        renderer.setRenderTarget(prevTarget);
      }
    },
    getState(): WetAsphaltSurfaceState {
      return {
        strategy: resolution,
        wetness,
        puddleCoverage,
        reflectionsEnabled,
        dryRoughness,
        puddleRoughness,
        captureCount,
        localProbeCaptures: probeCaptures,
        targetWidth,
        targetHeight,
        hasPlanarTarget: reflectionTarget !== null,
        hasWebGpuReflector: Boolean(reflectionsEnabled && resolution.usesWebGpuReflector && webgpuReflector?.active && webgpuMaterial?.emissiveNode),
      };
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      wear.dispose();
      cubeTarget?.dispose();
      reflectionTarget?.dispose();
      reflectionTarget = null;
      if (webgpuReflector?.target) {
        webgpuReflector.target.removeFromParent();
      }
      mesh.removeFromParent();
      webgpuRoughnessMap?.dispose();
      webgpuRoughnessMap = null;
      webgpuPuddleMaskMap?.dispose();
      webgpuPuddleMaskMap = null;
      activeMaterial.dispose();
      if (ownsGeometry) {
        geometry.dispose();
      }
      group.removeFromParent();
    },
  };
}

/**
 * Async convenience factory for WebGPU wet-asphalt surfaces that ensures `three/webgpu` & `three/tsl`
 * are loaded (and optionally creates a TSL reflector node if omitted) before constructing the NodeMaterial.
 */
export async function createWetAsphaltSurfaceAsync(
  options: WetAsphaltSurfaceOptions = {},
): Promise<WetAsphaltSurfaceHandle> {
  if (options.backend === "webgpu") {
    let webgpuMod = options.webgpuModule ?? getCachedThreeWebGpuNodeModule();
    let tslMod = options.tslModule ?? getCachedThreeTslModule();
    if (!webgpuMod) {
      try {
        webgpuMod = await loadThreeWebGpuNodeModule();
      } catch {
        webgpuMod = null;
      }
    }
    if (!tslMod) {
      try {
        tslMod = await loadThreeTslModule();
      } catch {
        tslMod = null;
      }
    }
    const reflectorHandle =
      options.webgpuReflector !== undefined
        ? options.webgpuReflector
        : resolveWetReflectionStrategy({ ...options, requestedStrategy: options.strategy ?? "auto" }).usesWebGpuReflector
          ? await createWebGpuReflectorNode({
              qualityTier: options.qualityTier ?? "high",
              ...(tslMod ? { tslModule: tslMod } : {}),
              ...(webgpuMod ? { webgpuModule: webgpuMod } : {}),
            })
          : null;
    const surface = createWetAsphaltSurface({
      ...options,
      ...(!reflectorHandle?.active && options.strategy !== "off" ? { strategy: "probe-only" as const } : {}),
      webgpuReflector: reflectorHandle,
      webgpuModule: webgpuMod,
      tslModule: tslMod,
    });
    if (options.webgpuReflector === undefined && reflectorHandle) {
      const release = surface.dispose;
      let disposed = false;
      surface.dispose = () => {
        if (disposed) return;
        disposed = true;
        release();
        reflectorHandle.dispose();
      };
    }
    return surface;
  }
  return createWetAsphaltSurface(options);
}
