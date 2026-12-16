import * as THREE from "three";
import {
  applyRendererResolution, readRendererResolution, type RendererBackendHandle, type WebGpuRendererLike,
} from "./renderer-backend.js";
import { resolveResolutionBudget, type ResolutionBudget } from "./resolution-budget.js";

export type WebGpuQualityTier = "high" | "medium" | "low";

export type WebGpuToneMappingMode = "aces" | "agx";

export type WebGpuPbrVariant = "standard" | "physical" | "car-paint";

export interface WebGpuPbrMaterialOptions {
  readonly variant?: WebGpuPbrVariant;
  readonly color?: THREE.ColorRepresentation;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly emissive?: THREE.ColorRepresentation;
  readonly emissiveIntensity?: number;
  readonly envMapIntensity?: number;
  readonly clearcoat?: number;
  readonly clearcoatRoughness?: number;
  readonly ior?: number;
  readonly reflectivity?: number;
  readonly map?: THREE.Texture | null;
  readonly normalMap?: THREE.Texture | null;
  readonly normalScale?: readonly [number, number];
  readonly roughnessMap?: THREE.Texture | null;
  readonly metalnessMap?: THREE.Texture | null;
  readonly transparent?: boolean;
  readonly opacity?: number;
  readonly side?: THREE.Side;
  /** Optional TSL node overrides applied when constructing a NodeMaterial. */
  readonly colorNode?: unknown;
  readonly roughnessNode?: unknown;
  readonly normalNode?: unknown;
  readonly emissiveNode?: unknown;
  /** Optional pre-loaded `three/webgpu` module (if omitted, falls back cleanly when sync). */
  readonly webgpuModule?: WebGpuNodeModuleLike | null;
}

export interface WebGpuNodeModuleLike {
  readonly MeshStandardNodeMaterial?: new (params?: Record<string, unknown>) => THREE.Material & Record<string, unknown>;
  readonly MeshPhysicalNodeMaterial?: new (params?: Record<string, unknown>) => THREE.Material & Record<string, unknown>;
  readonly PostProcessing?: new (renderer: unknown) => WebGpuPostProcessingInstanceLike;
}

export interface WebGpuPostProcessingInstanceLike {
  outputNode: unknown;
  render(): void;
  renderAsync?(): Promise<void>;
  dispose?(): void;
}

export interface WebGpuTslModuleLike {
  readonly pass?: (scene: THREE.Scene, camera: THREE.Camera) => {
    getTextureNode?(name?: string): unknown;
    setMRT?(mrtNode: unknown): void;
  };
  readonly reflector?: (params?: Record<string, unknown>) => {
    readonly target?: THREE.Object3D;
    readonly uvNode?: unknown;
    readonly rgb?: unknown;
    readonly reflector?: {
      readonly target?: THREE.Object3D;
      bounces?: boolean;
      forceUpdate?: boolean;
      updateBefore?(frame: unknown): unknown;
    };
    dispose?(): void;
  };
  readonly mrt?: (outputMap: Record<string, unknown>) => unknown;
  readonly output?: unknown;
  readonly normalView?: unknown;
  readonly positionViewDirection?: unknown;
  readonly metalness?: unknown;
  readonly roughness?: unknown;
  readonly uv?: () => unknown;
  readonly texture?: (tex: THREE.Texture, uvNode?: unknown) => unknown;
  readonly uniform?: (value: unknown) => { value: unknown };
  readonly float?: (value: number) => unknown;
  readonly clamp?: (v: unknown, min: unknown, max: unknown) => unknown;
  readonly dot?: (a: unknown, b: unknown) => unknown;
  readonly pow?: (base: unknown, exp: unknown) => unknown;
  readonly sub?: (a: unknown, b: unknown) => unknown;
  readonly add?: (a: unknown, b: unknown) => unknown;
  readonly mul?: (a: unknown, b: unknown) => unknown;
  readonly mix?: (a: unknown, b: unknown, t: unknown) => unknown;
}

export interface WebGpuReflectorOptions {
  readonly resolutionScale?: number;
  readonly qualityTier?: WebGpuQualityTier;
  readonly bounces?: boolean;
  readonly generateMipmaps?: boolean;
  readonly tslModule?: WebGpuTslModuleLike | null;
  readonly webgpuModule?: WebGpuNodeModuleLike | null;
}

export interface WebGpuReflectorHandle {
  readonly active: boolean;
  readonly resolutionScale: number;
  readonly node: unknown | null;
  readonly target: THREE.Object3D | null;
  readonly webgpuModule: WebGpuNodeModuleLike | null;
  readonly tslModule: WebGpuTslModuleLike | null;
  dispose(): void;
}

export interface WebGpuPostProcessingOptions {
  readonly qualityTier?: WebGpuQualityTier;
  readonly toneMapping?: WebGpuToneMappingMode;
  readonly exposure?: number;
  readonly bloom?: boolean;
  readonly bloomStrength?: number;
  readonly bloomRadius?: number;
  readonly bloomThreshold?: number;
  readonly reducedMotion?: boolean;
  readonly enableSsr?: boolean;
  readonly webgpuModule?: WebGpuNodeModuleLike | null;
  readonly tslModule?: WebGpuTslModuleLike | null;
  readonly loadBloom?: () => Promise<{ readonly bloom: (...args: unknown[]) => unknown }>;
  readonly loadSsr?: () => Promise<{ readonly ssr: (...args: unknown[]) => unknown }>;
}

export interface WebGpuPostProcessingHandle {
  readonly active: boolean;
  readonly qualityTier: WebGpuQualityTier;
  readonly toneMapping: WebGpuToneMappingMode;
  readonly bloomEnabled: boolean;
  readonly bloomStrength: number;
  readonly ssrEnabled: boolean;
  readonly reducedMotion: boolean;
  setQualityTier(tier: WebGpuQualityTier): void;
  setReducedMotion(reduced: boolean): void;
  setExposure(exposure: number): void;
  render(): Promise<void>;
  dispose(): void;
}

export interface WebGpuFrameRunnerOptions extends WebGpuPostProcessingOptions {
  readonly usePostProcessing?: boolean;
  /** The async shell shares a single buffer with the backend and its TSL scene pass. */
  readonly resolutionOwner?: Pick<RendererBackendHandle, "resize" | "resolution">;
  /** Standalone runner options, used on resize when no backend owns the buffer. */
  readonly maxDpr?: number;
  readonly maxScenePixels?: number;
  readonly manageOutputSize?: boolean;
  readonly nowMs?: () => number;
}

export interface WebGpuFrameMetrics {
  readonly resolution: ResolutionBudget | null;
  readonly firstFrameMs: number | null;
  readonly submittedFrames: number;
  readonly lastFrameMs: number;
  readonly avgFrameMs: number;
  readonly qualityTier: WebGpuQualityTier;
  readonly postProcessingActive: boolean;
}

export interface WebGpuFrameRunnerHandle {
  readonly renderer: WebGpuRendererLike;
  readonly postProcessing: WebGpuPostProcessingHandle | null;
  renderFrame(): Promise<WebGpuFrameMetrics>;
  resize(width: number, height: number, dpr?: number): void;
  setQualityTier(tier: WebGpuQualityTier): void;
  setReducedMotion(reduced: boolean): void;
  getMetrics(): WebGpuFrameMetrics;
  dispose(): void;
}

const QUALITY_REFLECTOR_SCALE: Readonly<Record<WebGpuQualityTier, number>> = {
  high: 0.5,
  medium: 0.35,
  low: 0.25,
};

const QUALITY_BLOOM_MULTIPLIER: Readonly<Record<WebGpuQualityTier, number>> = {
  high: 1.0,
  medium: 0.72,
  low: 0.0,
};

function nowMilliseconds(custom?: () => number): number {
  if (custom) return custom();
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

let cachedWebGpuNodeModule: WebGpuNodeModuleLike | null = null;
let cachedTslModule: WebGpuTslModuleLike | null = null;

export function getCachedThreeWebGpuNodeModule(): WebGpuNodeModuleLike | null {
  return cachedWebGpuNodeModule;
}

export function getCachedThreeTslModule(): WebGpuTslModuleLike | null {
  return cachedTslModule;
}

export async function loadThreeWebGpuNodeModule(): Promise<WebGpuNodeModuleLike> {
  if (cachedWebGpuNodeModule) return cachedWebGpuNodeModule;
  const mod = (await import("./webgpu-modules.js")) as unknown as WebGpuNodeModuleLike;
  cachedWebGpuNodeModule = mod;
  return mod;
}

export async function loadThreeTslModule(): Promise<WebGpuTslModuleLike> {
  if (cachedTslModule) return cachedTslModule;
  const mod = (await import("./webgpu-modules.js")) as unknown as WebGpuTslModuleLike;
  cachedTslModule = mod;
  return mod;
}

function buildStandardMaterialParams(options: WebGpuPbrMaterialOptions): THREE.MeshStandardMaterialParameters {
  const params: THREE.MeshStandardMaterialParameters = {
    color: options.color ?? 0xffffff,
    roughness: options.roughness ?? (options.variant === "car-paint" ? 0.22 : 0.55),
    metalness: options.metalness ?? (options.variant === "car-paint" ? 0.65 : 0.05),
    envMapIntensity: options.envMapIntensity ?? 1.0,
    ...(options.emissive !== undefined ? { emissive: options.emissive } : {}),
    ...(options.emissiveIntensity !== undefined ? { emissiveIntensity: options.emissiveIntensity } : {}),
    ...(options.map !== undefined ? { map: options.map } : {}),
    ...(options.normalMap !== undefined ? { normalMap: options.normalMap } : {}),
    ...(options.normalScale !== undefined
      ? { normalScale: new THREE.Vector2(options.normalScale[0], options.normalScale[1]) }
      : {}),
    ...(options.roughnessMap !== undefined ? { roughnessMap: options.roughnessMap } : {}),
    ...(options.metalnessMap !== undefined ? { metalnessMap: options.metalnessMap } : {}),
    ...(options.transparent !== undefined ? { transparent: options.transparent } : {}),
    ...(options.opacity !== undefined ? { opacity: options.opacity } : {}),
    ...(options.side !== undefined ? { side: options.side } : {}),
  };
  return params;
}

/**
 * Creates a WebGPU `MeshStandardNodeMaterial` (base PBR) or `MeshPhysicalNodeMaterial`
 * (car-paint clearcoat / physical layer). When a preloaded `three/webgpu` module is unavailable,
 * gracefully falls back to standard `THREE.MeshStandardMaterial` / `THREE.MeshPhysicalMaterial`.
 */
export function createWebGpuPbrMaterial(
  options: WebGpuPbrMaterialOptions = {},
): THREE.Material {
  const variant: WebGpuPbrVariant =
    options.variant ??
    (options.clearcoat !== undefined || options.clearcoatRoughness !== undefined
      ? "physical"
      : "standard");
  const isPhysical = variant === "physical" || variant === "car-paint";
  const baseParams = buildStandardMaterialParams(options);
  const physicalExtras: THREE.MeshPhysicalMaterialParameters = isPhysical
    ? {
        ...baseParams,
        clearcoat: options.clearcoat ?? (variant === "car-paint" ? 0.92 : 0.5),
        clearcoatRoughness: options.clearcoatRoughness ?? (variant === "car-paint" ? 0.08 : 0.2),
        ...(options.ior !== undefined ? { ior: options.ior } : {}),
        ...(options.reflectivity !== undefined ? { reflectivity: options.reflectivity } : {}),
      }
    : baseParams;

  const mod = options.webgpuModule;
  const NodeCtor = isPhysical
    ? mod?.MeshPhysicalNodeMaterial
    : mod?.MeshStandardNodeMaterial;

  if (typeof NodeCtor === "function") {
    const mat = new NodeCtor(physicalExtras as Record<string, unknown>);
    if (options.colorNode !== undefined) mat.colorNode = options.colorNode;
    if (options.roughnessNode !== undefined) mat.roughnessNode = options.roughnessNode;
    if (options.normalNode !== undefined) mat.normalNode = options.normalNode;
    if (options.emissiveNode !== undefined) mat.emissiveNode = options.emissiveNode;
    return mat;
  }

  return isPhysical
    ? new THREE.MeshPhysicalMaterial(physicalExtras)
    : new THREE.MeshStandardMaterial(baseParams);
}

/**
 * Async convenience helper that loads `three/webgpu` once and constructs a true NodeMaterial.
 */
export async function createWebGpuPbrMaterialAsync(
  options: Omit<WebGpuPbrMaterialOptions, "webgpuModule"> & {
    readonly loadWebGpuModule?: () => Promise<WebGpuNodeModuleLike>;
  } = {},
): Promise<THREE.Material> {
  let mod: WebGpuNodeModuleLike | null = null;
  try {
    mod = await (options.loadWebGpuModule ?? loadThreeWebGpuNodeModule)();
  } catch {
    mod = null;
  }
  return createWebGpuPbrMaterial({ ...options, webgpuModule: mod });
}

/**
 * Creates a controlled-resolution TSL `reflector` node for planar WebGPU reflections.
 */
export async function createWebGpuReflectorNode(
  options: WebGpuReflectorOptions = {},
): Promise<WebGpuReflectorHandle> {
  const tier: WebGpuQualityTier = options.qualityTier ?? "high";
  const resolutionScale = Math.max(
    0.15,
    Math.min(1, options.resolutionScale ?? QUALITY_REFLECTOR_SCALE[tier]),
  );

  let tsl: WebGpuTslModuleLike | null = options.tslModule ?? null;
  if (!tsl) {
    try {
      tsl = await loadThreeTslModule();
    } catch {
      tsl = null;
    }
  }
  let webgpuMod: WebGpuNodeModuleLike | null = options.webgpuModule ?? null;
  if (!webgpuMod) {
    try {
      webgpuMod = await loadThreeWebGpuNodeModule();
    } catch {
      webgpuMod = null;
    }
  }

  if (!tsl || typeof tsl.reflector !== "function") {
    return {
      active: false,
      resolutionScale,
      node: null,
      target: null,
      webgpuModule: webgpuMod,
      tslModule: tsl,
      dispose() {
        // Nothing to dispose
      },
    };
  }

  try {
    const refNode = tsl.reflector({
      resolutionScale,
      bounces: options.bounces ?? false,
      generateMipmaps: options.generateMipmaps ?? true,
    });
    return {
      active: true,
      resolutionScale,
      node: refNode,
      target: refNode?.target ?? null,
      webgpuModule: webgpuMod,
      tslModule: tsl,
      dispose() {
        try {
          refNode?.dispose?.();
        } catch {
          // Ignore partial disposal errors
        }
      },
    };
  } catch {
    return {
      active: false,
      resolutionScale,
      node: null,
      target: null,
      webgpuModule: webgpuMod,
      tslModule: tsl,
      dispose() {
        // Nothing to dispose
      },
    };
  }
}

/**
 * Configures linear HDR ACES/AgX tone mapping + TSL `PostProcessing` (controlled Bloom & optional SSR)
 * with `reducedMotion` and `high / medium / low` quality tiers.
 */
export async function createWebGpuPostProcessing(
  renderer: WebGpuRendererLike,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: WebGpuPostProcessingOptions = {},
): Promise<WebGpuPostProcessingHandle> {
  let qualityTier: WebGpuQualityTier = options.qualityTier ?? "high";
  let reducedMotion = Boolean(options.reducedMotion);
  const toneMapping: WebGpuToneMappingMode = options.toneMapping ?? "aces";
  const baseExposure =
    typeof options.exposure === "number" && Number.isFinite(options.exposure) && options.exposure > 0
      ? options.exposure
      : 1.0;

  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping =
    toneMapping === "agx" ? THREE.AgXToneMapping : THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = baseExposure;

  const baseBloomRequested = options.bloom ?? true;
  const baseBloomStrength = options.bloomStrength ?? 0.21;
  const bloomRadius = options.bloomRadius ?? 0.42;
  const bloomThreshold = options.bloomThreshold ?? 1.12;
  let postInstance: WebGpuPostProcessingInstanceLike | null = null;
  let bloomNodeRef: { strength?: { value: number } } | null = null;
  let active = false;
  let bloomEnabled = false;
  let ssrEnabled = false;
  let disposed = false;

  const computeEffectiveBloomStrength = (): number => {
    if (!baseBloomRequested) return 0;
    const tierScale = QUALITY_BLOOM_MULTIPLIER[qualityTier];
    const motionScale = reducedMotion ? 0.55 : 1.0;
    return Number((baseBloomStrength * tierScale * motionScale).toFixed(4));
  };

  try {
    const webgpuMod = options.webgpuModule ?? (await loadThreeWebGpuNodeModule());
    const tslMod = options.tslModule ?? (await loadThreeTslModule());
    if (typeof webgpuMod.PostProcessing === "function" && typeof tslMod.pass === "function") {
      const pp = new webgpuMod.PostProcessing(renderer);
      const scenePass = tslMod.pass(scene, camera);
      let reflectedColor: unknown;

      if (
        options.enableSsr &&
        qualityTier === "high" &&
        typeof tslMod.mrt === "function" &&
        tslMod.output &&
        tslMod.normalView &&
        tslMod.metalness &&
        typeof scenePass.setMRT === "function"
      ) {
        try {
          scenePass.setMRT(
            tslMod.mrt({
              output: tslMod.output,
              normal: tslMod.normalView,
              metalness: tslMod.metalness,
            }),
          );
          const ssrMod = await (
            options.loadSsr ??
            (() =>
              import("three/addons/tsl/display/SSRNode.js") as unknown as Promise<{
                readonly ssr: (...args: unknown[]) => unknown;
              }>)
          )();
          if (typeof ssrMod.ssr === "function") {
            const colorTex = scenePass.getTextureNode?.("output");
            const depthTex = scenePass.getTextureNode?.("depth");
            const normalTex = scenePass.getTextureNode?.("normal");
            const metalTex = scenePass.getTextureNode?.("metalness");
            if (colorTex && depthTex && normalTex) {
              // r180 added optional roughness before the camera. Keep the existing three MRT outputs.
              const reflection = ssrMod.ssr(colorTex, depthTex, normalTex, metalTex ?? null, null, camera) as
                { rgb?: unknown; a?: unknown } | undefined;
              // Constructing SSRNode alone does not schedule its render pass.
              if (reflection?.rgb && reflection.a && tslMod.mix) {
                reflectedColor = tslMod.mix(colorTex, reflection, reflection.a);
              }
            }
          }
        } catch {
          ssrEnabled = false;
        }
      }

      const sceneColor = reflectedColor ?? scenePass.getTextureNode?.("output") ?? scenePass;
      let outputNode: unknown = sceneColor;

      const strength = computeEffectiveBloomStrength();
      if (strength > 0) {
        try {
          const bloomMod = await (
            options.loadBloom ??
            (() =>
              import("three/addons/tsl/display/BloomNode.js") as unknown as Promise<{
                readonly bloom: (...args: unknown[]) => unknown;
              }>)
          )();
          if (typeof bloomMod.bloom === "function") {
            const bloomPass = bloomMod.bloom(sceneColor, strength, bloomRadius, bloomThreshold) as {
              strength?: { value: number };
            };
            bloomNodeRef = bloomPass;
            const addFn = (sceneColor as { add?: (other: unknown) => unknown })?.add;
            outputNode = typeof addFn === "function" ? addFn.call(sceneColor, bloomPass) : bloomPass;
            bloomEnabled = true;
          }
        } catch {
          bloomEnabled = false;
        }
      }

      pp.outputNode = outputNode;
      ssrEnabled = Boolean(reflectedColor);
      postInstance = pp;
      active = true;
    }
  } catch {
    active = false;
    postInstance = null;
  }

  const syncBloomUniform = (): void => {
    const nextStrength = computeEffectiveBloomStrength();
    bloomEnabled = active && bloomNodeRef !== null && nextStrength > 0;
    if (bloomNodeRef?.strength && typeof bloomNodeRef.strength === "object") {
      bloomNodeRef.strength.value = nextStrength;
    }
  };

  return {
    get active() {
      return active && !disposed;
    },
    get qualityTier() {
      return qualityTier;
    },
    toneMapping,
    get bloomEnabled() {
      return bloomEnabled && !disposed;
    },
    get bloomStrength() {
      return bloomEnabled && !disposed ? (bloomNodeRef?.strength?.value ?? computeEffectiveBloomStrength()) : 0;
    },
    get ssrEnabled() {
      return ssrEnabled && !disposed;
    },
    get reducedMotion() {
      return reducedMotion;
    },
    setQualityTier(nextTier: WebGpuQualityTier): void {
      if (disposed) return;
      qualityTier = nextTier;
      syncBloomUniform();
    },
    setReducedMotion(nextReduced: boolean): void {
      if (disposed) return;
      reducedMotion = Boolean(nextReduced);
      syncBloomUniform();
    },
    setExposure(nextExposure: number): void {
      if (disposed || !Number.isFinite(nextExposure) || nextExposure <= 0) return;
      renderer.toneMappingExposure = nextExposure;
    },
    async render(): Promise<void> {
      if (disposed) return;
      if (postInstance && active) {
        if (typeof postInstance.renderAsync === "function") {
          await postInstance.renderAsync();
        } else {
          postInstance.render();
        }
        return;
      }
      if (typeof renderer.renderAsync === "function") {
        await renderer.renderAsync(scene, camera);
      } else {
        await Promise.resolve(renderer.render(scene, camera));
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        postInstance?.dispose?.();
      } catch {
        // Ignore disposal errors
      }
      postInstance = null;
      bloomNodeRef = null;
      active = false;
    },
  };
}

/**
 * Controlled WebGPU frame render wrapper that tracks real `firstFrameMs`,
 * successful `submittedFrames`, `lastFrameMs`, and rolling `avgFrameMs`.
 */
export async function createWebGpuFrameRunner(
  renderer: WebGpuRendererLike,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: WebGpuFrameRunnerOptions = {},
): Promise<WebGpuFrameRunnerHandle> {
  let qualityTier: WebGpuQualityTier = options.qualityTier ?? "high";
  const postProcessing =
    options.usePostProcessing !== false
      ? await createWebGpuPostProcessing(renderer, scene, camera, options)
      : null;

  let firstFrameMs: number | null = null;
  let submittedFrames = 0;
  let lastFrameMs = 0;
  let totalFrameMs = 0;
  let disposed = false;

  let rawDpr = renderer.getPixelRatio?.() ?? 1;
  let resolution: ResolutionBudget | undefined;
  const getMetrics = (): WebGpuFrameMetrics => ({
    resolution: options.resolutionOwner ? options.resolutionOwner.resolution :
      resolution ? readRendererResolution(renderer, resolution) : null,
    firstFrameMs,
    submittedFrames,
    lastFrameMs,
    avgFrameMs: submittedFrames > 0 ? Number((totalFrameMs / submittedFrames).toFixed(3)) : 0,
    qualityTier,
    postProcessingActive: Boolean(postProcessing?.active),
  });

  return {
    renderer,
    postProcessing,
    async renderFrame(): Promise<WebGpuFrameMetrics> {
      if (disposed) return getMetrics();
      const t0 = nowMilliseconds(options.nowMs);
      if (postProcessing && postProcessing.active) {
        await postProcessing.render();
      } else if (typeof renderer.renderAsync === "function") {
        await renderer.renderAsync(scene, camera);
      } else {
        await Promise.resolve(renderer.render(scene, camera));
      }
      const elapsed = Math.max(0, Number((nowMilliseconds(options.nowMs) - t0).toFixed(3)));
      if (firstFrameMs === null) {
        firstFrameMs = elapsed;
      }
      submittedFrames += 1;
      lastFrameMs = elapsed;
      totalFrameMs += elapsed;
      return getMetrics();
    },
    resize(width: number, height: number, dpr?: number): void {
      if (disposed || options.manageOutputSize === false) return;
      if (options.resolutionOwner) {
        options.resolutionOwner.resize(width, height, dpr);
        return;
      }
      if (dpr !== undefined && Number.isFinite(dpr) && dpr > 0) rawDpr = dpr;
      if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return;
      resolution = resolveResolutionBudget({
        cssWidth: width, cssHeight: height, devicePixelRatio: rawDpr,
        maxDpr: options.maxDpr ?? rawDpr, minDpr: Math.min(0.5, rawDpr, options.maxDpr ?? rawDpr),
        internalScale: 1, maxScenePixels: options.maxScenePixels,
      });
      applyRendererResolution(renderer, resolution);
    },
    setQualityTier(nextTier: WebGpuQualityTier): void {
      if (disposed) return;
      qualityTier = nextTier;
      postProcessing?.setQualityTier(nextTier);
    },
    setReducedMotion(reduced: boolean): void {
      if (disposed) return;
      postProcessing?.setReducedMotion(reduced);
    },
    getMetrics,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      postProcessing?.dispose();
    },
  };
}
