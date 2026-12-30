import * as THREE from "three";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { beginPendingIbl, cancelPendingIbl, completePendingIbl, ownsPendingIbl } from "./pending-ibl.js";
import type { UnifiedRendererLike } from "./renderer-backend.js";

export type StudioIblPreset = "golden-coast" | "night-city" | "alpine-day";

export type StudioIblSource = "hdr" | "procedural" | "none";

export interface StudioIblLoaderLike {
  loadAsync(url: string): Promise<THREE.DataTexture>;
}

export interface SoftboxIblOptions {
  /** Equirectangular width in pixels. Height is always half the width. */
  readonly resolution?: 256 | 512 | 1024;
  /** Yaw around +Y, in radians. */
  readonly rotation?: number;
}

export interface StudioIblOptions {
  readonly preset?: StudioIblPreset;
  /** Opt into the self-contained panel layout instead of loading an HDR or sampling the preset sky. */
  readonly softbox?: SoftboxIblOptions;
  readonly hdrUrl?: string;
  readonly intensity?: number;
  readonly applyBackground?: boolean;
  readonly backgroundBlurriness?: number;
  readonly backgroundIntensity?: number;
  readonly loader?: StudioIblLoaderLike;
}

export interface StudioIblHandle {
  readonly ready: Promise<void>;
  readonly preset: StudioIblPreset;
  readonly cacheHit: boolean;
  readonly texture: () => THREE.Texture | null;
  readonly source: () => StudioIblSource;
  iblLoaded(): boolean;
  setIntensity(intensity: number): void;
  dispose(): void;
}

interface StudioIblPalette {
  readonly zenith: readonly [number, number, number];
  readonly horizon: readonly [number, number, number];
  readonly ground: readonly [number, number, number];
  readonly keyDir: readonly [number, number, number];
  readonly keyColor: readonly [number, number, number];
  readonly keyPower: number;
  readonly rimDir: readonly [number, number, number];
  readonly rimColor: readonly [number, number, number];
  readonly rimPower: number;
  readonly defaultIntensity: number;
}

const STUDIO_IBL_PALETTES: Readonly<Record<StudioIblPreset, StudioIblPalette>> = {
  "golden-coast": {
    zenith: [0.16, 0.22, 0.48],
    horizon: [1.18, 0.64, 0.34],
    ground: [0.22, 0.18, 0.26],
    keyDir: [0.54, 0.24, -0.80],
    keyColor: [3.6, 2.35, 1.32],
    keyPower: 28,
    rimDir: [-0.62, 0.32, 0.72],
    rimColor: [0.55, 0.78, 1.15],
    rimPower: 8,
    defaultIntensity: 1.0,
  },
  "night-city": {
    zenith: [0.03, 0.06, 0.14],
    horizon: [0.32, 0.42, 0.60],
    ground: [0.10, 0.105, 0.14],
    keyDir: [0.42, 0.22, -0.88],
    keyColor: [1.3, 2.25, 2.95],
    keyPower: 18,
    rimDir: [-0.68, 0.26, 0.68],
    rimColor: [2.55, 1.28, 0.95],
    rimPower: 16,
    defaultIntensity: 0.92,
  },
  "alpine-day": {
    zenith: [0.12, 0.34, 0.82],
    horizon: [0.82, 0.94, 1.08],
    ground: [0.46, 0.56, 0.72],
    keyDir: [0.55, 0.68, 0.48],
    keyColor: [3.8, 3.55, 2.95],
    keyPower: 36,
    rimDir: [-0.52, 0.42, -0.74],
    rimColor: [0.65, 0.92, 1.25],
    rimPower: 10,
    defaultIntensity: 1.05,
  },
};

interface CachedIblRecord {
  readonly key: string;
  readonly cacheMap: Map<string, CachedIblRecord>;
  refCount: number;
  disposed: boolean;
  loaded: boolean;
  source: StudioIblSource;
  envTexture: THREE.Texture | null;
  backgroundTexture: THREE.Texture | null;
  pmremTarget: THREE.WebGLRenderTarget | null;
  ownedTextures: Set<THREE.Texture>;
  ready: Promise<void>;
}

const rendererIblCache = new WeakMap<object, Map<string, CachedIblRecord>>();

function canUsePmrem(renderer: UnifiedRendererLike | null | undefined): renderer is THREE.WebGLRenderer {
  // WebGPURenderer also exposes getContext(), including when using its WebGL backend.
  if (!renderer || !("getContext" in renderer) || "isWebGPURenderer" in renderer) return false;
  try {
    const gl = renderer.getContext();
    return Boolean(gl && !gl.isContextLost());
  } catch {
    return false;
  }
}

const SOFTBOX_LAYOUT = "softbox-v1";

// A panel lies one unit from the origin. Precompute the rolled tangent frame once
// so the inner loop only projects directions, with no per-texel vector allocations.
function panel(
  direction: [number, number, number], width: number, height: number, roll: number,
  radiance: [number, number, number],
) {
  const normal = new THREE.Vector3(...direction).normalize();
  const right = new THREE.Vector3(normal.z, 0, -normal.x).normalize().applyAxisAngle(normal, roll);
  const up = new THREE.Vector3().crossVectors(normal, right);
  return { normal, right, up, halfWidth: width / 2, halfHeight: height / 2, radiance };
}

const SOFTBOX_PANELS = [
  // Black flags keep distinct dark bands between reflections, even above the horizon.
  panel([0.81, -0.01, 0.54], 0.72, 1.35, -0.24, [0.008, 0.009, 0.012]),
  panel([-0.9, 0.02, -0.4], 0.68, 1.3, 0.18, [0.012, 0.014, 0.018]),
  // Warm overhead key, cool side strips, rear kicker and a low bounce card.
  panel([-0.18, 0.95, 0.26], 1.92, 0.33, -1, [12, 11.6, 10.9]),
  panel([0.98, 0.22, -0.14], 0.22, 1.68, 0.12, [7.5, 8.4, 10]),
  panel([-0.83, -0.09, 0.54], 0.17, 1.24, -0.22, [5.4, 5.8, 6.6]),
  panel([-0.12, 0.55, -0.83], 1.68, 0.18, 0.16, [8.6, 9.2, 10.5]),
  panel([0.08, -0.84, 0.68], 1.82, 0.26, -0.18, [0.48, 0.46, 0.41]),
];

function softboxSettings({ resolution, rotation = 0 }: SoftboxIblOptions) {
  return {
    width: resolution === 1024 || resolution === 512 ? resolution : 256,
    yaw: Number.isFinite(rotation) ? rotation % (2 * Math.PI) : 0,
  };
}

/** Generate a linear HDR panorama without a renderer, external files or a canvas. */
export function createSoftboxEquirectTexture(options: SoftboxIblOptions = {}): THREE.DataTexture {
  const { width, yaw } = softboxSettings(options);
  const height = width / 2;
  const data = new Uint16Array(width * height * 4);
  const toHalf = THREE.DataUtils.toHalfFloat;
  const ray = new THREE.Vector3();
  const feather = 0.035;
  let i = 0;
  for (let y = 0; y < height; y++) {
    const latitude = ((y + 0.5) / height - 0.5) * Math.PI;
    const dy = Math.sin(latitude);
    const radius = Math.cos(latitude);
    const base = 0.065 + 0.15 * Math.max(0, dy) + 0.12 * Math.max(0, -dy);
    for (let x = 0; x < width; x++) {
      // Invert Three's equirectUv, rotating the sample ray opposite the rig.
      const longitude = ((x + 0.5) / width - 0.5) * 2 * Math.PI + yaw;
      ray.set(radius * Math.cos(longitude), dy, radius * Math.sin(longitude));
      let r = base;
      let g = base * 1.04;
      let b = base * 1.12;
      for (const p of SOFTBOX_PANELS) {
        const depth = ray.dot(p.normal);
        if (depth <= 0) continue;
        // Ray-plane intersection preserves straight edges across the panorama seam.
        const edge = Math.max(
          Math.abs(ray.dot(p.right)) / depth - p.halfWidth,
          Math.abs(ray.dot(p.up)) / depth - p.halfHeight,
        );
        if (edge >= feather) continue;
        const weight = 1 - THREE.MathUtils.smoothstep(edge, -feather, feather);
        r += (p.radiance[0] - r) * weight;
        g += (p.radiance[1] - g) * weight;
        b += (p.radiance[2] - b) * weight;
      }
      data[i++] = toHalf(r);
      data[i++] = toHalf(g);
      data[i++] = toHalf(b);
      data[i++] = toHalf(1);
    }
  }
  const texture = studioTexture(data, width, height);
  texture.wrapS = THREE.RepeatWrapping;
  return texture;
}

function buildProceduralStudioEquirectTexture(preset: StudioIblPreset): THREE.DataTexture {
  const pal = STUDIO_IBL_PALETTES[preset];
  const width = 64;
  const height = 32;
  const data = new Uint16Array(width * height * 4);

  const keyLen = Math.hypot(pal.keyDir[0], pal.keyDir[1], pal.keyDir[2]) || 1;
  const kx = pal.keyDir[0] / keyLen;
  const ky = pal.keyDir[1] / keyLen;
  const kz = pal.keyDir[2] / keyLen;

  const rimLen = Math.hypot(pal.rimDir[0], pal.rimDir[1], pal.rimDir[2]) || 1;
  const rx = pal.rimDir[0] / rimLen;
  const ry = pal.rimDir[1] / rimLen;
  const rz = pal.rimDir[2] / rimLen;

  const toHalf = THREE.DataUtils.toHalfFloat;

  for (let y = 0; y < height; y++) {
    const v = (y + 0.5) / height;
    const theta = (1 - v) * Math.PI; // 0 = zenith, PI = nadir
    const sinTheta = Math.sin(theta);
    const cosTheta = Math.cos(theta);

    for (let x = 0; x < width; x++) {
      const u = (x + 0.5) / width;
      const phi = u * Math.PI * 2;
      const dx = sinTheta * Math.cos(phi);
      const dy = cosTheta;
      const dz = sinTheta * Math.sin(phi);

      let r: number;
      let g: number;
      let b: number;
      if (dy >= 0) {
        const t = Math.pow(dy, 0.55);
        r = pal.horizon[0] * (1 - t) + pal.zenith[0] * t;
        g = pal.horizon[1] * (1 - t) + pal.zenith[1] * t;
        b = pal.horizon[2] * (1 - t) + pal.zenith[2] * t;
      } else {
        const t = Math.pow(-dy, 0.65);
        r = pal.horizon[0] * (1 - t) + pal.ground[0] * t;
        g = pal.horizon[1] * (1 - t) + pal.ground[1] * t;
        b = pal.horizon[2] * (1 - t) + pal.ground[2] * t;
      }

      const keyDot = Math.max(0, dx * kx + dy * ky + dz * kz);
      const keyLobe = Math.pow(keyDot, pal.keyPower);
      r += pal.keyColor[0] * keyLobe;
      g += pal.keyColor[1] * keyLobe;
      b += pal.keyColor[2] * keyLobe;

      const rimDot = Math.max(0, dx * rx + dy * ry + dz * rz);
      const rimLobe = Math.pow(rimDot, pal.rimPower);
      r += pal.rimColor[0] * rimLobe;
      g += pal.rimColor[1] * rimLobe;
      b += pal.rimColor[2] * rimLobe;

      const idx = (y * width + x) * 4;
      data[idx] = toHalf(Math.min(16, Math.max(0, r)));
      data[idx + 1] = toHalf(Math.min(16, Math.max(0, g)));
      data[idx + 2] = toHalf(Math.min(16, Math.max(0, b)));
      data[idx + 3] = toHalf(1);
    }
  }

  return studioTexture(data, width, height);
}

function studioTexture(data: Uint16Array, width: number, height: number): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.magFilter = THREE.LinearFilter;
  tex.minFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function prefilterEquirectangular(
  renderer: UnifiedRendererLike | null | undefined,
  equirect: THREE.Texture,
  keepSourceTexture: boolean,
): { envTexture: THREE.Texture; pmremTarget: THREE.WebGLRenderTarget | null; disposedSource: boolean } {
  equirect.mapping = THREE.EquirectangularReflectionMapping;
  if (canUsePmrem(renderer)) {
    let pmrem: THREE.PMREMGenerator | null = null;
    try {
      pmrem = new THREE.PMREMGenerator(renderer);
      pmrem.compileEquirectangularShader();
      const rt = pmrem.fromEquirectangular(equirect);
      if (!keepSourceTexture) {
        equirect.dispose();
        return { envTexture: rt.texture, pmremTarget: rt, disposedSource: true };
      }
      return { envTexture: rt.texture, pmremTarget: rt, disposedSource: false };
    } catch {
      // The source remains usable if prefiltering fails.
    } finally {
      try {
        pmrem?.dispose();
      } catch {
        // Ignore cleanup errors on partial mocks
      }
    }
  }
  return { envTexture: equirect, pmremTarget: null, disposedSource: false };
}

// A renderer cache owns textures. Only the newest handle for a scene owns its binding.
const sceneIblOwners = new WeakMap<THREE.Scene, { release: () => void }>();

function disposeRecordResources(record: CachedIblRecord): void {
  if (record.disposed) return;
  record.disposed = true;
  record.loaded = false;
  record.source = "none";
  if (record.pmremTarget) {
    try {
      record.pmremTarget.dispose();
    } catch {
      // Ignore cleanup errors
    }
    record.pmremTarget = null;
  }
  for (const tex of record.ownedTextures) {
    try {
      tex.dispose();
    } catch {
      // Ignore cleanup errors
    }
  }
  record.ownedTextures.clear();
  record.envTexture = null;
  record.backgroundTexture = null;
  if (record.cacheMap.get(record.key) === record) {
    record.cacheMap.delete(record.key);
  }
}

/**
 * Loads a local RGBE .hdr environment via HDRLoader + PMREMGenerator with renderer-scoped WeakMap
 * caching and synchronous procedural HDR fallback when hdrUrl is omitted, offline, or in Node tests.
 */
export function createStudioIblEnvironment(
  renderer: UnifiedRendererLike | null | undefined,
  scene: THREE.Scene,
  opts?: StudioIblOptions,
): StudioIblHandle {
  const preset: StudioIblPreset = opts?.preset ?? "golden-coast";
  const palette = STUDIO_IBL_PALETTES[preset];
  // Presentation defaults may use packaged files only. Unsupported/remote URLs use local procedural PMREM.
  const softbox = opts?.softbox;
  const candidate = softbox ? undefined : opts?.hdrUrl?.trim();
  const hdrUrl = candidate && !/^(?:[a-z][\w+.-]*:|\/\/)|[\\\u0000-\u001f]/i.test(candidate) &&
    !candidate.split("/").includes("..") ? candidate : undefined;
  const applyBackground = Boolean(opts?.applyBackground);
  const backgroundBlurriness = opts?.backgroundBlurriness ?? 0.08;
  const backgroundIntensity = opts?.backgroundIntensity ?? 0.35;
  let intensity = Math.max(0, opts?.intensity ?? (softbox ? 1 : palette.defaultIntensity));

  const cacheOwner: object = renderer && typeof renderer === "object" ? renderer : {};
  let cacheMap = rendererIblCache.get(cacheOwner);
  if (!cacheMap) {
    cacheMap = new Map<string, CachedIblRecord>();
    rendererIblCache.set(cacheOwner, cacheMap);
  }

  const cacheKey = JSON.stringify(softbox
    ? [SOFTBOX_LAYOUT, softboxSettings(softbox), applyBackground]
    : [preset, hdrUrl, applyBackground]);
  const existing = cacheMap.get(cacheKey);
  const cacheHit = Boolean(existing && !existing.disposed);

  let released = false;
  let record: CachedIblRecord;
  if (existing && !existing.disposed) {
    record = existing;
    record.refCount += 1;
  } else {
    const newRecord: CachedIblRecord = {
      key: cacheKey,
      cacheMap,
      refCount: 1,
      disposed: false,
      loaded: false,
      source: "none",
      envTexture: null,
      backgroundTexture: null,
      pmremTarget: null,
      ownedTextures: new Set<THREE.Texture>(),
      ready: Promise.resolve(),
    };
    cacheMap.set(cacheKey, newRecord);
    record = newRecord;

    const installProcedural = (): void => {
      if (newRecord.disposed) return;
      const equirect = softbox ? createSoftboxEquirectTexture(softbox) : buildProceduralStudioEquirectTexture(preset);
      const { envTexture, pmremTarget, disposedSource } = prefilterEquirectangular(
        renderer,
        equirect,
        applyBackground,
      );
      if (newRecord.disposed) {
        pmremTarget?.dispose();
        if (!disposedSource) equirect.dispose();
        return;
      }
      newRecord.pmremTarget = pmremTarget;
      newRecord.envTexture = envTexture;
      newRecord.backgroundTexture = applyBackground ? equirect : null;
      if (!disposedSource) newRecord.ownedTextures.add(equirect);
      newRecord.loaded = true;
      newRecord.source = "procedural";
    };

    if (!hdrUrl) {
      // Synchronous procedural PMREM fallback for zero-latency offline / Node usage
      installProcedural();
      newRecord.ready = Promise.resolve();
    } else {
      const loader: StudioIblLoaderLike = opts?.loader ?? new HDRLoader();
      newRecord.ready = loader
        .loadAsync(hdrUrl)
        .then((hdrTex) => {
          if (newRecord.disposed) {
            hdrTex.dispose();
            return;
          }
          const { envTexture, pmremTarget, disposedSource } = prefilterEquirectangular(
            renderer,
            hdrTex,
            applyBackground,
          );
          if (newRecord.disposed) {
            pmremTarget?.dispose();
            if (!disposedSource) hdrTex.dispose();
            return;
          }
          newRecord.pmremTarget = pmremTarget;
          newRecord.envTexture = envTexture;
          newRecord.backgroundTexture = applyBackground ? hdrTex : null;
          if (!disposedSource) newRecord.ownedTextures.add(hdrTex);
          newRecord.loaded = true;
          newRecord.source = "hdr";
        })
        .catch(() => {
          // Graceful offline / 404 / Node fallback to synchronous procedural studio IBL
          installProcedural();
        });
    }
  }

  let restoreScene: (() => void) | undefined;
  const owner = {
    release() {
      if (released) return;
      released = true;
      cancelPendingIbl(scene, pending);
      if (sceneIblOwners.get(scene) === owner) {
        restoreScene?.();
        sceneIblOwners.delete(scene);
      }
      record.refCount -= 1;
      if (record.refCount === 0) disposeRecordResources(record);
    },
  };
  // Acquire the record first so two handles can share a single texture and in-flight load.
  sceneIblOwners.get(scene)?.release();
  sceneIblOwners.set(scene, owner);
  const pending = beginPendingIbl(scene);
  const isOwner = () => !released && sceneIblOwners.get(scene) === owner && !record.disposed;
  const applyToScene = () => {
    const environment = record.envTexture;
    if (!isOwner() || !environment || !ownsPendingIbl(scene, pending)) return;
    const previousEnvironment = scene.environment;
    const previousIntensity = scene.environmentIntensity;
    const previousBackground = scene.background;
    const previousBlurriness = scene.backgroundBlurriness;
    const previousBackgroundIntensity = scene.backgroundIntensity;
    const background = applyBackground ? record.backgroundTexture : null;
    scene.environment = environment;
    scene.environmentIntensity = intensity;
    if (background) {
      scene.background = background;
      scene.backgroundBlurriness = backgroundBlurriness;
      scene.backgroundIntensity = backgroundIntensity;
    }
    restoreScene = () => {
      if (scene.environment === environment) {
        scene.environment = previousEnvironment;
        scene.environmentIntensity = previousIntensity;
      }
      if (background && scene.background === background) {
        scene.background = previousBackground;
        scene.backgroundBlurriness = previousBlurriness;
        scene.backgroundIntensity = previousBackgroundIntensity;
      }
    };
    completePendingIbl(scene, pending);
  };

  if (record.loaded) applyToScene();
  const ready = record.loaded
    ? record.ready
    : record.ready.then(applyToScene).finally(() => cancelPendingIbl(scene, pending));
  const iblLoaded = () => isOwner() && record.loaded && record.envTexture !== null && scene.environment === record.envTexture;
  return {
    ready,
    preset,
    cacheHit,
    texture: () => isOwner() ? record.envTexture : null,
    source: () => iblLoaded() ? record.source : "none",
    iblLoaded,
    setIntensity(nextIntensity: number): void {
      if (!isOwner()) return;
      intensity = Number.isFinite(nextIntensity) ? Math.max(0, nextIntensity) : intensity;
      if (iblLoaded()) scene.environmentIntensity = intensity;
    },
    dispose: owner.release,
  };
}
