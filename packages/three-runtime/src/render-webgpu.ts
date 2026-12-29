import * as THREE from "three";
import type { NodeFrame } from "three/webgpu";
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
    updateBefore?(frame: NodeFrame): void;
    dispose?(): void;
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

interface WebGpuQualityStatus {
  /** Compatibility view of the live tier, or the request if no graph is active. */
  readonly qualityTier: WebGpuQualityTier;
  readonly requestedTier: WebGpuQualityTier;
  readonly effectiveTier: WebGpuQualityTier | null;
  /** A failed request keeps its previous graph. Request the tier again to retry. */
  readonly qualityError: string | null;
}

export interface WebGpuPostProcessingHandle extends WebGpuQualityStatus {
  readonly active: boolean;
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

export interface WebGpuFrameMetrics extends WebGpuQualityStatus {
  readonly resolution: ResolutionBudget | null;
  readonly firstFrameMs: number | null;
  readonly submittedFrames: number;
  readonly lastFrameMs: number;
  readonly avgFrameMs: number;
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

type Disposable = { dispose?(): void };
type BloomPass = Disposable & {
  strength: { value: number };
  // Three r180 BloomNode.dispose releases targets but omits its lazily created materials.
  _highPassFilterMaterial?: Disposable;
  _compositeMaterial?: Disposable;
  _separableBlurMaterials?: Disposable[];
};

interface PostGraph {
  tier: WebGpuQualityTier;
  readonly post: WebGpuPostProcessingInstanceLike;
  readonly bloom: BloomPass | null;
  readonly ssr: boolean;
  dispose(): void;
}

function disposeResource(resource: Disposable | null | undefined): void {
  try { resource?.dispose?.(); } catch { /* Continue releasing the other graph resources. */ }
}

// Three r180 separates render contexts by attachment count but omits MRT from
// the material shader key. Scope a distinct key to this synchronous scene pass
// so single-output draws cannot reuse a three-output shader (or vice versa).
function isolateSsrShaders(pass: { updateBefore?(frame: NodeFrame): void }, mrt: unknown): void {
  const update = pass.updateBefore;
  if (!update || THREE.REVISION !== "180") return;
  pass.updateBefore = function (frame) {
    const { renderer } = frame;
    if (!renderer?._nodes) return update.call(this, frame);
    const nodes = renderer._nodes;
    const ownKey = Object.hasOwn(nodes, "getCacheKey");
    const original = nodes.getCacheKey;
    nodes.getCacheKey = function (scene, lights) {
      const key = original.call(this, scene, lights);
      return renderer.getMRT() === mrt ? -key - 1 : key;
    };
    try {
      return update.call(this, frame);
    } finally {
      if (ownKey) nodes.getCacheKey = original;
      else Reflect.deleteProperty(nodes, "getCacheKey");
    }
  };
}

async function loadGraphModules(options: WebGpuPostProcessingOptions, bloom: boolean, ssr: boolean) {
  // Keep both imports under Promise.all even if a custom loader throws synchronously.
  async function loadBloom() {
    return options.loadBloom ? options.loadBloom() : import("three/addons/tsl/display/BloomNode.js");
  }
  async function loadSsr() {
    return options.loadSsr ? options.loadSsr() : import("three/addons/tsl/display/SSRNode.js");
  }
  const [gpu, tsl, bloomModule, ssrModule] = await Promise.all([
    options.webgpuModule ?? loadThreeWebGpuNodeModule(),
    options.tslModule ?? loadThreeTslModule(),
    bloom ? loadBloom() : null,
    ssr ? loadSsr() : null,
  ]);
  if (bloom && !bloomModule?.bloom) throw new Error("WebGPU Bloom is unavailable");
  if (ssr && !ssrModule?.ssr) throw new Error("WebGPU SSR is unavailable");
  return { gpu, tsl, bloomModule, ssrModule };
}

/** Cold starts and structural switches use the same output dependencies and ownership. */
function buildPostGraph(
  renderer: WebGpuRendererLike, scene: THREE.Scene, camera: THREE.Camera,
  options: WebGpuPostProcessingOptions, tier: WebGpuQualityTier, strength: number,
  { gpu, tsl, bloomModule, ssrModule }: Awaited<ReturnType<typeof loadGraphModules>>,
): PostGraph {
  if (!gpu.PostProcessing || !tsl.pass) throw new Error("WebGPU post processing is unavailable");
  const post = new gpu.PostProcessing(renderer);
  let scenePass: ReturnType<typeof tsl.pass> | undefined;
  let reflection: (Disposable & { a?: unknown }) | undefined;
  let bloom: BloomPass | null = null;
  function dispose(): void {
    disposeResource(post);
    disposeResource(bloom?._highPassFilterMaterial);
    disposeResource(bloom?._compositeMaterial);
    bloom?._separableBlurMaterials?.forEach(disposeResource);
    disposeResource(bloom);
    disposeResource(reflection);
    disposeResource(scenePass);
  }

  try {
    scenePass = tsl.pass(scene, camera);
    let color: unknown = scenePass.getTextureNode?.("output") ?? scenePass;
    if (ssrModule) {
      if (!tsl.mrt || !tsl.output || !tsl.normalView || !tsl.metalness || !tsl.mix || !scenePass.setMRT) {
        throw new Error("WebGPU SSR requires MRT support");
      }
      const mrt = tsl.mrt({ output: tsl.output, normal: tsl.normalView, metalness: tsl.metalness });
      if (!mrt) throw new Error("Unable to create WebGPU MRT");
      scenePass.setMRT(mrt);
      isolateSsrShaders(scenePass, mrt);
      const depth = scenePass.getTextureNode?.("depth");
      const normal = scenePass.getTextureNode?.("normal");
      const metal = scenePass.getTextureNode?.("metalness");
      if (!depth || !normal || !metal) throw new Error("Missing WebGPU SSR textures");
      // r180 takes optional roughness before the camera.
      const ssr = ssrModule.ssr as (...args: unknown[]) => typeof reflection;
      reflection = ssr(color, depth, normal, metal, null, camera);
      if (!reflection?.a) throw new Error("Invalid WebGPU SSR pass");
      color = tsl.mix(color, reflection, reflection.a);
      if (!color) throw new Error("Unable to compose WebGPU SSR");
    }
    if (bloomModule) {
      const createBloom = bloomModule.bloom as (...args: unknown[]) => BloomPass;
      bloom = createBloom(color, strength, options.bloomRadius ?? 0.42, options.bloomThreshold ?? 1.12);
      if (!bloom?.strength) throw new Error("Missing WebGPU Bloom strength uniform");
      bloom.strength.value = strength;
      const node = color as { add?(other: unknown): unknown };
      color = node.add?.(bloom) ?? tsl.add?.(color, bloom);
      if (!color) throw new Error("Unable to compose WebGPU Bloom");
    }
    post.outputNode = color;
    return { post, tier, bloom, ssr: Boolean(reflection), dispose };
  } catch (error) {
    dispose();
    throw error;
  }
}

/** Linear HDR ACES/AgX tone mapping with tier-dependent Bloom and optional SSR. */
export async function createWebGpuPostProcessing(
  renderer: WebGpuRendererLike,
  scene: THREE.Scene,
  camera: THREE.Camera,
  options: WebGpuPostProcessingOptions = {},
): Promise<WebGpuPostProcessingHandle> {
  const toneMapping = options.toneMapping ?? "aces";
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = toneMapping === "agx" ? THREE.AgXToneMapping : THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = options.exposure && Number.isFinite(options.exposure) && options.exposure > 0
    ? options.exposure : 1;

  let requestedTier = options.qualityTier ?? "high";
  let reducedMotion = Boolean(options.reducedMotion);
  let qualityError: string | null = null;
  let current: PostGraph | null = null;
  let ready: PostGraph | null = null;
  let generation = 0;
  let rendering = 0;
  let disposed = false;

  const strength = (tier: WebGpuQualityTier): number => options.bloom === false ? 0 :
    Number(((options.bloomStrength ?? 0.21) * QUALITY_BLOOM_MULTIPLIER[tier] * (reducedMotion ? 0.55 : 1)).toFixed(4));
  const needsSsr = (tier: WebGpuQualityTier): boolean => Boolean(options.enableSsr && tier === "high");

  // An async frame can still be using the previous pass targets when imports finish.
  function settle(): void {
    if (rendering > 0 || (!disposed && !ready)) return;
    const previous = current;
    current = ready;
    ready = null;
    previous?.dispose();
  }

  async function prepare(tier: WebGpuQualityTier, version: number): Promise<void> {
    try {
      const modules = await loadGraphModules(options, strength(tier) > 0, needsSsr(tier));
      if (version !== generation) return;
      const graph = buildPostGraph(renderer, scene, camera, options, tier, strength(tier), modules);
      if (version !== generation) {
        graph.dispose();
        return;
      }
      ready = graph;
      settle();
    } catch (error) {
      if (version === generation) qualityError = error instanceof Error ? error.message : String(error);
    }
  }

  function request(tier: WebGpuQualityTier): void {
    requestedTier = tier;
    qualityError = null;
    generation++;
    ready?.dispose();
    ready = null;
    if (current && current.ssr === needsSsr(tier) && Boolean(current.bloom) === (strength(tier) > 0)) {
      current.tier = tier;
      if (current.bloom) current.bloom.strength.value = strength(tier);
      return;
    }
    void prepare(tier, generation);
  }

  await prepare(requestedTier, generation);
  return {
    get active() { return Boolean(current) && !disposed; },
    get qualityTier() { return current?.tier ?? requestedTier; },
    get requestedTier() { return requestedTier; },
    get effectiveTier() { return disposed ? null : current?.tier ?? null; },
    get qualityError() { return qualityError; },
    toneMapping,
    get bloomEnabled() { return Boolean(current?.bloom) && !disposed; },
    get bloomStrength() { return disposed ? 0 : current?.bloom?.strength.value ?? 0; },
    get ssrEnabled() { return Boolean(current?.ssr) && !disposed; },
    get reducedMotion() { return reducedMotion; },
    setQualityTier(tier): void {
      if (disposed || (tier === requestedTier && qualityError === null)) return;
      request(tier);
    },
    setReducedMotion(reduced): void {
      if (disposed || reduced === reducedMotion) return;
      const hadBloom = strength(requestedTier) > 0;
      reducedMotion = reduced;
      if (current?.bloom) current.bloom.strength.value = strength(current.tier);
      if (ready?.bloom) ready.bloom.strength.value = strength(ready.tier);
      if (hadBloom !== (strength(requestedTier) > 0)) request(requestedTier);
    },
    setExposure(exposure): void {
      if (!disposed && Number.isFinite(exposure) && exposure > 0) renderer.toneMappingExposure = exposure;
    },
    async render(): Promise<void> {
      if (disposed) return;
      rendering++;
      try {
        if (current) {
          if (current.post.renderAsync) await current.post.renderAsync();
          else current.post.render();
        } else if (renderer.renderAsync) {
          await renderer.renderAsync(scene, camera);
        } else {
          await renderer.render(scene, camera);
        }
      } finally {
        rendering--;
        settle();
      }
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      generation++;
      ready?.dispose();
      ready = null;
      settle();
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
    qualityTier: postProcessing?.qualityTier ?? qualityTier,
    requestedTier: postProcessing?.requestedTier ?? qualityTier,
    effectiveTier: postProcessing ? postProcessing.effectiveTier : qualityTier,
    qualityError: postProcessing?.qualityError ?? null,
    postProcessingActive: Boolean(postProcessing?.active),
  });

  return {
    renderer,
    postProcessing,
    async renderFrame(): Promise<WebGpuFrameMetrics> {
      if (disposed) return getMetrics();
      const t0 = nowMilliseconds(options.nowMs);
      if (postProcessing) {
        await postProcessing.render();
      } else if (typeof renderer.renderAsync === "function") {
        await renderer.renderAsync(scene, camera);
      } else {
        await Promise.resolve(renderer.render(scene, camera));
      }
      if (disposed) return getMetrics();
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
