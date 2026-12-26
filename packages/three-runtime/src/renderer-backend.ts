import * as THREE from "three";
import { resolveResolutionBudget, type ResolutionBudget, type ResolutionBudgetInput } from "./resolution-budget.js";

export { resolveResolutionBudget, type ResolutionBudget, type ResolutionBudgetInput } from "./resolution-budget.js";

export type RequestedRendererBackend = "auto" | "webgpu" | "webgl2";

export type ActiveRendererBackend =
  | "webgpu"
  | "webgpu-force-webgl"
  | "webgl2"
  | "unavailable";

export type GpuCapabilityConfidence = "verified" | "unknown";

/**
 * Browser-safe GPU capability probe matching `@pressmake/protocol`'s `GpuCapabilityProbeSchema`
 * field-for-field with zero cross-package runtime dependency.
 */
export interface GpuCapabilityProbe {
  readonly isSecureContext: boolean;
  readonly hasNavigatorGpu: boolean;
  readonly adapterName?: string;
  readonly adapterInfoRedacted: boolean;
  readonly isSoftwareFallback: boolean;
  readonly confidence: GpuCapabilityConfidence;
  readonly requestedBackend: RequestedRendererBackend;
  readonly activeBackend: ActiveRendererBackend;
  readonly firstFrameMs?: number;
  readonly deviceLostCount: number;
  readonly fallbackReason?: string;
}

export interface GpuAdapterLimitsSummary {
  readonly maxTextureDimension2D?: number;
  readonly maxColorAttachments?: number;
  readonly maxBufferSize?: number;
  readonly maxStorageBufferBindingSize?: number;
  readonly preferredCanvasFormat?: string;
}

export interface GpuCapabilityProbeResult {
  readonly probe: GpuCapabilityProbe;
  readonly limits?: GpuAdapterLimitsSummary;
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
}

export interface GpuAdapterInfoLike {
  readonly vendor?: string;
  readonly architecture?: string;
  readonly device?: string;
  readonly description?: string;
  readonly isFallbackAdapter?: boolean;
}

export interface GpuDeviceLostInfoLike {
  readonly reason?: string;
  readonly message?: string;
}

export interface GpuDeviceLike {
  readonly limits?: Record<string, number>;
  readonly lost?: Promise<GpuDeviceLostInfoLike>;
  destroy?(): void;
}

export interface GpuAdapterLike {
  readonly info?: GpuAdapterInfoLike;
  readonly isFallbackAdapter?: boolean;
  readonly limits?: Record<string, number>;
  requestAdapterInfo?(): Promise<GpuAdapterInfoLike>;
  requestDevice?(descriptor?: Record<string, unknown>): Promise<GpuDeviceLike>;
}

export interface NavigatorGpuLike {
  requestAdapter(options?: {
    readonly powerPreference?: "low-power" | "high-performance";
    readonly forceFallbackAdapter?: boolean;
  }): Promise<GpuAdapterLike | null>;
  getPreferredCanvasFormat?(): string;
}

export interface WebGpuRendererLike {
  readonly domElement: HTMLCanvasElement;
  readonly isWebGPURenderer?: boolean;
  readonly backend?: {
    readonly isWebGPUBackend?: boolean;
    readonly isWebGLBackend?: boolean;
    readonly device?: GpuDeviceLike;
    dispose?(): void;
  };
  toneMapping: THREE.ToneMapping;
  toneMappingExposure: number;
  outputColorSpace: THREE.ColorSpace;
  shadowMap?: {
    enabled: boolean;
    type: THREE.ShadowMapType;
  };
  init(): Promise<unknown>;
  hasInitialized?(): boolean;
  render(scene: THREE.Scene, camera: THREE.Camera): void | Promise<void>;
  renderAsync?(scene: THREE.Scene, camera: THREE.Camera): Promise<void>;
  getPixelRatio?(): number;
  getSize?(target: THREE.Vector2): THREE.Vector2;
  getDrawingBufferSize?(target: THREE.Vector2): THREE.Vector2;
  setDrawingBufferSize?(width: number, height: number, pixelRatio: number): void;
  setPixelRatio?(value: number): void;
  setSize?(width: number, height: number, updateStyle?: boolean): void;
  dispose(): void;
}

export interface WebGpuModuleLike {
  readonly WebGPURenderer: new (params?: Record<string, unknown>) => WebGpuRendererLike;
}

export type UnifiedRendererLike = THREE.WebGLRenderer | WebGpuRendererLike;

// r180 setPixelRatio itself calls setSize. Use the atomic, CSS-neutral
// setter on both renderers, retaining the two-call fallback for older hosts.
const appliedSizes = new WeakMap<UnifiedRendererLike, ResolutionBudget>();
const measuredSize = new THREE.Vector2();

export function applyRendererResolution(renderer: UnifiedRendererLike, size: ResolutionBudget): void {
  const { outputWidth: width, outputHeight: height, outputDpr: dpr } = size;
  const previous = appliedSizes.get(renderer);
  const current = renderer.getSize?.(measuredSize);
  const sameSize = (current?.x ?? previous?.outputWidth) === width &&
    (current?.y ?? previous?.outputHeight) === height;
  const sameRatio = (renderer.getPixelRatio?.() ?? previous?.outputDpr) === dpr;
  if (!sameSize || !sameRatio) {
    if (renderer.setDrawingBufferSize) {
      renderer.setDrawingBufferSize(width, height, dpr);
    } else {
      if (!sameRatio) renderer.setPixelRatio?.(dpr);
      if (!sameSize) renderer.setSize?.(width, height, false);
    }
  }
  appliedSizes.set(renderer, size);
}

export function readRendererResolution(
  renderer: UnifiedRendererLike,
  size = appliedSizes.get(renderer),
  separateTarget = false,
): ResolutionBudget | null {
  if (!size) return null;
  const buffer = renderer.getDrawingBufferSize?.(measuredSize);
  if (!buffer || (buffer.x === size.drawingBufferWidth && buffer.y === size.drawingBufferHeight)) return size;
  const drawingBufferPixels = buffer.x * buffer.y;
  return {
    ...size, drawingBufferWidth: buffer.x, drawingBufferHeight: buffer.y, drawingBufferPixels,
    ...(!separateTarget ? {
      sceneWidth: buffer.x, sceneHeight: buffer.y, scenePixels: drawingBufferPixels,
      softLimitExceeded: size.maxScenePixels !== null && drawingBufferPixels > size.maxScenePixels,
    } : {}),
  };
}

export interface ProbeGpuCapabilitiesOptions {
  readonly requestedBackend?: RequestedRendererBackend;
  readonly isSecureContext?: boolean;
  readonly navigatorGpu?: NavigatorGpuLike | null;
  readonly powerPreference?: "low-power" | "high-performance";
  readonly webglRendererString?: string | null;
  readonly webglVendorString?: string | null;
  readonly probeWebGl2?: boolean;
  readonly canvasFactory?: () => HTMLCanvasElement | null;
}

export interface RendererBackendLostEvent {
  readonly previousBackend: ActiveRendererBackend;
  readonly reason: string;
  readonly deviceLostCount: number;
  readonly recreate: (nextRequestedBackend?: RequestedRendererBackend) => Promise<RendererBackendHandle>;
}

export interface CreateRendererBackendOptions {
  /** Leave the renderer's own color space, tone mapping and exposure untouched. */
  readonly selfManagedWorld?: boolean;
  readonly requestedBackend?: RequestedRendererBackend;
  readonly container?: HTMLElement | null;
  readonly canvas?: HTMLCanvasElement | null;
  readonly width?: number;
  readonly height?: number;
  readonly dpr?: number;
  readonly maxDpr?: number;
  readonly maxScenePixels?: number;
  readonly manageOutputSize?: boolean;
  /** A shell may negotiate the first WebGL buffer with its post pipeline.
   * Return null when the live pipeline owns subsequent resizes. */
  readonly resolveWebGlResolution?: (
    renderer: THREE.WebGLRenderer, input: ResolutionBudgetInput,
  ) => ResolutionBudget | null;
  readonly antialias?: boolean;
  readonly alpha?: boolean;
  readonly powerPreference?: "low-power" | "high-performance";
  readonly ariaLabel?: string;
  /**
   * Opt-in flag to allow `WebGPURenderer({ forceWebGL: true })` (`"webgpu-force-webgl"`)
   * as an explicit tested fallback tier. By default, WebGPU fallback uses the independent
   * native `THREE.WebGLRenderer` (WebGL2) path.
   */
  readonly allowWebGpuForceWebGl?: boolean;
  readonly forceWebGpuForceWebGl?: boolean;
  /** Skip real WebGL2 fallback only when explicitly disabled (defaults to true). */
  readonly allowWebGl2Fallback?: boolean;
  /** Optional hook notified when WebGPU `device.lost` or WebGL2 `webglcontextlost` fires. */
  readonly onBackendLost?: (event: RendererBackendLostEvent) => void;
  /** Publish the live `GpuCapabilityProbe` to `globalThis.__PRESSMAKE_GPU_CAPABILITY_PROBE__` (default true). */
  readonly publishGlobalProbe?: boolean;
  /** Dependency-injection hooks for deterministic unit testing and custom runtimes. */
  readonly isSecureContext?: boolean;
  readonly navigatorGpu?: NavigatorGpuLike | null;
  readonly loadWebGpuModule?: () => Promise<WebGpuModuleLike>;
  readonly createWebGlRenderer?: (params: {
    readonly canvas: HTMLCanvasElement;
    readonly context: WebGL2RenderingContext;
    readonly attrs: THREE.WebGLRendererParameters;
  }) => THREE.WebGLRenderer;
  readonly canvasFactory?: () => HTMLCanvasElement | null;
  readonly verifyFirstFrame?: (renderer: UnifiedRendererLike, backend: ActiveRendererBackend) => void | Promise<void>;
  readonly nowMs?: () => number;
}

export interface RendererBackendHandle {
  readonly requestedBackend: RequestedRendererBackend;
  readonly activeBackend: ActiveRendererBackend;
  readonly renderer: UnifiedRendererLike | null;
  readonly webglRenderer: THREE.WebGLRenderer | null;
  readonly webgpuRenderer: WebGpuRendererLike | null;
  readonly canvas: HTMLCanvasElement | null;
  readonly isWebGpu: boolean;
  readonly resolution: ResolutionBudget | null;
  readonly probe: GpuCapabilityProbe;
  readonly limits?: GpuAdapterLimitsSummary | undefined;
  getProbe(): GpuCapabilityProbe;
  recordFirstFrame(ms: number): void;
  resize(width: number, height: number, dpr?: number): void;
  recreate(nextRequestedBackend?: RequestedRendererBackend): Promise<RendererBackendHandle>;
  dispose(): void;
}

interface GlobalRendererBackendHost {
  __VOXAGAME_FORCE_LEGACY_WEBGL2__?: boolean;
  __PRESSMAKE_GPU_CAPABILITY_PROBE__?: GpuCapabilityProbe;
}

const SOFTWARE_RENDERER_RE =
  /swiftshader|llvmpipe|lavapipe|softpipe|microsoft\s+basic\s+render|apple\s+software|software\s+(?:renderer|rasterizer|adapter|gpu)|basic\s+render\s+driver|fallback|\bwarp\b/i;

const KNOWN_HARDWARE_GPU_RE =
  /\b(?:apple\s*(?:gpu|m\d|a\d|metal-\d+\b)|nvidia|geforce|rtx|gtx|quadro|tesla|amd|radeon|rx\s*\d|intel|iris|uhd|arc\s*a|adreno|mali|qualcomm|powervr|imagination|mesa\s+intel|mesa\s+radeon|angle\s*\([^)]*(?:apple|nvidia|amd|radeon|intel|geforce|rtx|gtx|adreno|mali|qualcomm))/i;

const REDACTED_ADAPTER_RE =
  /^(?:unknown|generic|masked|redacted|unavailable|none|webgl(?:\s*2(?:\.0)?)?|opengl(?:\s*es)?|angle|google|mozilla|webkit|gpu|default)$/i;

const publishedProbeStack: Array<{ readonly token: symbol; readonly getProbe: () => GpuCapabilityProbe }> = [];

function syncGlobalGpuProbe(): void {
  const host = globalThis as unknown as GlobalRendererBackendHost;
  const top = publishedProbeStack.length > 0 ? publishedProbeStack[publishedProbeStack.length - 1] : undefined;
  if (top) {
    host.__PRESSMAKE_GPU_CAPABILITY_PROBE__ = top.getProbe();
  } else {
    delete host.__PRESSMAKE_GPU_CAPABILITY_PROBE__;
  }
}

export function publishRuntimeGpuCapabilityProbe(getProbe: () => GpuCapabilityProbe): () => void {
  const token = Symbol("gpu-probe");
  publishedProbeStack.push({ token, getProbe });
  syncGlobalGpuProbe();
  let detached = false;
  return () => {
    if (detached) return;
    detached = true;
    const idx = publishedProbeStack.findIndex((entry) => entry.token === token);
    if (idx >= 0) {
      publishedProbeStack.splice(idx, 1);
    }
    syncGlobalGpuProbe();
  };
}

export function refreshPublishedRuntimeGpuCapabilityProbe(): void {
  syncGlobalGpuProbe();
}

export function getActiveRuntimeGpuCapabilityProbe(): GpuCapabilityProbe | null {
  const host = globalThis as unknown as GlobalRendererBackendHost;
  if (publishedProbeStack.length > 0) {
    const top = publishedProbeStack[publishedProbeStack.length - 1]!;
    const probe = top.getProbe();
    host.__PRESSMAKE_GPU_CAPABILITY_PROBE__ = probe;
    return probe;
  }
  return host.__PRESSMAKE_GPU_CAPABILITY_PROBE__ ?? null;
}

export function isLegacyWebGl2RollbackForced(): boolean {
  const host = globalThis as unknown as GlobalRendererBackendHost;
  return host.__VOXAGAME_FORCE_LEGACY_WEBGL2__ === true;
}

function nowMilliseconds(custom?: () => number): number {
  if (custom) return custom();
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return performance.now();
  }
  return Date.now();
}

function sanitizeOptionalString(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLen);
}

export function formatGpuAdapterName(info?: GpuAdapterInfoLike | null): string | undefined {
  if (!info) return undefined;
  const parts: string[] = [];
  for (const field of [info.vendor, info.architecture, info.device, info.description]) {
    const clean = sanitizeOptionalString(field, 120);
    if (!clean) continue;
    if (parts.some((existing) => existing.toLowerCase().includes(clean.toLowerCase()))) continue;
    parts.push(clean);
  }
  if (parts.length === 0) return undefined;
  return parts.join(" ").slice(0, 200);
}

export function classifyGpuAdapterInfo(input: {
  readonly adapterName?: string | null;
  readonly vendor?: string | null;
  readonly isFallbackAdapter?: boolean;
}): {
  readonly adapterName?: string;
  readonly adapterInfoRedacted: boolean;
  readonly isSoftwareFallback: boolean;
  readonly confidence: GpuCapabilityConfidence;
} {
  const rawName = sanitizeOptionalString(input.adapterName, 200);
  const rawVendor = sanitizeOptionalString(input.vendor, 120);
  const combined = [rawVendor, rawName].filter(Boolean).join(" ").trim();
  const isFallbackFlag = input.isFallbackAdapter === true;
  const matchesSoftware = isFallbackFlag || (combined.length > 0 && SOFTWARE_RENDERER_RE.test(combined));

  if (matchesSoftware) {
    return {
      ...(rawName ? { adapterName: rawName } : {}),
      adapterInfoRedacted: !rawName || REDACTED_ADAPTER_RE.test(rawName),
      isSoftwareFallback: true,
      confidence: rawName && !REDACTED_ADAPTER_RE.test(rawName) ? "verified" : isFallbackFlag ? "verified" : "unknown",
    };
  }

  if (!rawName || REDACTED_ADAPTER_RE.test(rawName)) {
    return {
      ...(rawName ? { adapterName: rawName } : {}),
      adapterInfoRedacted: true,
      isSoftwareFallback: false,
      confidence: "unknown",
    };
  }

  // Generic ANGLE wrapper without an identifiable GPU vendor/model is treated as redacted/unknown.
  if (/^angle\s*\(\s*(?:google|unknown|generic)?\s*\)$/i.test(rawName)) {
    return {
      adapterName: rawName,
      adapterInfoRedacted: true,
      isSoftwareFallback: false,
      confidence: "unknown",
    };
  }

  const recognizedHardware = KNOWN_HARDWARE_GPU_RE.test(combined);
  return {
    adapterName: rawName,
    adapterInfoRedacted: false,
    isSoftwareFallback: false,
    confidence: recognizedHardware ? "verified" : "unknown",
  };
}

function resolveSecureContext(explicit?: boolean): boolean {
  if (typeof explicit === "boolean") return explicit;
  if (typeof window !== "undefined" && typeof window.isSecureContext === "boolean") {
    return window.isSecureContext;
  }
  const g = globalThis as unknown as { isSecureContext?: unknown };
  return g.isSecureContext === true;
}

function resolveNavigatorGpu(explicit?: NavigatorGpuLike | null): NavigatorGpuLike | null {
  if (explicit !== undefined) return explicit;
  if (typeof navigator === "undefined") return null;
  const nav = navigator as unknown as { gpu?: NavigatorGpuLike };
  return nav.gpu && typeof nav.gpu.requestAdapter === "function" ? nav.gpu : null;
}

function extractLimitsSummary(
  limits?: Record<string, number>,
  preferredCanvasFormat?: string,
): GpuAdapterLimitsSummary | undefined {
  if (!limits && !preferredCanvasFormat) return undefined;
  const readNum = (key: string): number | undefined => {
    const val = limits?.[key];
    return typeof val === "number" && Number.isFinite(val) ? val : undefined;
  };
  const maxTextureDimension2D = readNum("maxTextureDimension2D");
  const maxColorAttachments = readNum("maxColorAttachments");
  const maxBufferSize = readNum("maxBufferSize");
  const maxStorageBufferBindingSize = readNum("maxStorageBufferBindingSize");
  const format = sanitizeOptionalString(preferredCanvasFormat, 64);
  if (
    maxTextureDimension2D === undefined &&
    maxColorAttachments === undefined &&
    maxBufferSize === undefined &&
    maxStorageBufferBindingSize === undefined &&
    format === undefined
  ) {
    return undefined;
  }
  return {
    ...(maxTextureDimension2D !== undefined ? { maxTextureDimension2D } : {}),
    ...(maxColorAttachments !== undefined ? { maxColorAttachments } : {}),
    ...(maxBufferSize !== undefined ? { maxBufferSize } : {}),
    ...(maxStorageBufferBindingSize !== undefined ? { maxStorageBufferBindingSize } : {}),
    ...(format !== undefined ? { preferredCanvasFormat: format } : {}),
  };
}

function readWebGl2InfoFromContext(gl: WebGL2RenderingContext | null): {
  readonly vendor?: string;
  readonly renderer?: string;
} {
  if (!gl) return {};
  try {
    const dbg = typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_debug_renderer_info") : null;
    const rawVendor =
      (dbg ? gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) : null) ??
      (typeof gl.VENDOR === "number" ? gl.getParameter(gl.VENDOR) : null);
    const rawRenderer =
      (dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : null) ??
      (typeof gl.RENDERER === "number" ? gl.getParameter(gl.RENDERER) : null);
    const vendor = sanitizeOptionalString(rawVendor, 120);
    const renderer = sanitizeOptionalString(rawRenderer, 200);
    return {
      ...(vendor ? { vendor } : {}),
      ...(renderer ? { renderer } : {}),
    };
  } catch {
    return {};
  }
}

function defaultCreateCanvas(ariaLabel?: string): HTMLCanvasElement | null {
  if (typeof document === "undefined" || typeof document.createElement !== "function") return null;
  const canvas = document.createElement("canvas");
  if (ariaLabel) {
    canvas.setAttribute?.("aria-label", ariaLabel);
  }
  if (canvas.style) {
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.display = "block";
  }
  return canvas;
}

/**
 * Real pre-initialization GPU capability probe.
 * Probes `isSecureContext`, `navigator.gpu`, real `requestAdapter()` + `requestDevice()` + limits/formats,
 * and falls back to WebGL2 renderer inspection when WebGPU is absent. Never fabricates hardware capability.
 */
export async function probeGpuBackendCapabilities(
  opts: ProbeGpuCapabilitiesOptions = {},
): Promise<GpuCapabilityProbeResult> {
  const requestedBackend: RequestedRendererBackend = opts.requestedBackend ?? "auto";
  const isSecureContext = resolveSecureContext(opts.isSecureContext);
  const navGpu = resolveNavigatorGpu(opts.navigatorGpu);
  const hasNavigatorGpu = navGpu !== null;

  let webgpuAdapterInfo: GpuAdapterInfoLike | null = null;
  let webgpuAvailable = false;
  let webgpuFailureReason: string | undefined;
  let limits: GpuAdapterLimitsSummary | undefined;

  if (requestedBackend !== "webgl2" && !isLegacyWebGl2RollbackForced()) {
    if (!isSecureContext) {
      webgpuFailureReason = "webgpu-requires-secure-context";
    } else if (!navGpu) {
      webgpuFailureReason = "navigator-gpu-unavailable";
    } else {
      try {
        const adapter = await navGpu.requestAdapter({
          powerPreference: opts.powerPreference ?? "high-performance",
        });
        if (!adapter) {
          webgpuFailureReason = "webgpu-adapter-null";
        } else {
          let info: GpuAdapterInfoLike | undefined = adapter.info;
          if (!info && typeof adapter.requestAdapterInfo === "function") {
            try {
              info = await adapter.requestAdapterInfo();
            } catch {
              info = undefined;
            }
          }
          // GPUAdapterInfo exposes WebIDL getters on its prototype. Spreading it
          // drops the adapter identity and even the fallback flag in Chromium.
          webgpuAdapterInfo = {
            ...(info?.vendor ? { vendor: info.vendor } : {}),
            ...(info?.architecture ? { architecture: info.architecture } : {}),
            ...(info?.device ? { device: info.device } : {}),
            ...(info?.description ? { description: info.description } : {}),
            isFallbackAdapter: info?.isFallbackAdapter === true || adapter.isFallbackAdapter === true,
          };

          let device: GpuDeviceLike | null = null;
          try {
            if (typeof adapter.requestDevice === "function") {
              device = await adapter.requestDevice();
            }
            const preferredFormat =
              typeof navGpu.getPreferredCanvasFormat === "function"
                ? navGpu.getPreferredCanvasFormat()
                : undefined;
            limits = extractLimitsSummary(device?.limits ?? adapter.limits, preferredFormat);
            webgpuAvailable = true;
          } catch (err) {
            webgpuFailureReason = `webgpu-request-device-failed: ${err instanceof Error ? err.message : String(err)}`;
          } finally {
            try {
              device?.destroy?.();
            } catch {
              // Ignore cleanup failures on partial mocks
            }
          }
        }
      } catch (err) {
        webgpuFailureReason = `webgpu-request-adapter-failed: ${err instanceof Error ? err.message : String(err)}`;
      }
    }
  } else if (isLegacyWebGl2RollbackForced()) {
    webgpuFailureReason = "forced-legacy-webgl2-switch";
  }

  let webgl2Available = false;
  let webglVendor = sanitizeOptionalString(opts.webglVendorString, 120);
  let webglRenderer = sanitizeOptionalString(opts.webglRendererString, 200);

  if (opts.probeWebGl2 !== false && (!webgpuAvailable || requestedBackend === "webgl2")) {
    if (webglRenderer !== undefined) {
      webgl2Available = true;
    } else {
      const scratch = opts.canvasFactory ? opts.canvasFactory() : defaultCreateCanvas();
      if (scratch && typeof scratch.getContext === "function") {
        try {
          const gl2 = scratch.getContext("webgl2", {
            alpha: false,
            antialias: false,
            powerPreference: opts.powerPreference ?? "high-performance",
          }) as WebGL2RenderingContext | null;
          if (gl2) {
            webgl2Available = true;
            const info = readWebGl2InfoFromContext(gl2);
            webglVendor = webglVendor ?? info.vendor;
            webglRenderer = webglRenderer ?? info.renderer;
            try {
              gl2.getExtension("WEBGL_lose_context")?.loseContext?.();
            } catch {
              // Ignore scratch context cleanup errors
            }
          }
        } catch {
          webgl2Available = false;
        }
      }
    }
  }

  const webgpuName = formatGpuAdapterName(webgpuAdapterInfo);
  const rawAdapterName = webgpuAvailable ? webgpuName ?? webglRenderer : webglRenderer ?? webgpuName;
  const classification = classifyGpuAdapterInfo({
    adapterName: rawAdapterName ?? null,
    vendor: (webgpuAvailable ? webgpuAdapterInfo?.vendor : webglVendor) ?? webglVendor ?? null,
    isFallbackAdapter: webgpuAdapterInfo?.isFallbackAdapter === true,
  });

  const activeBackend: ActiveRendererBackend = webgpuAvailable
    ? "webgpu"
    : webgl2Available
      ? "webgl2"
      : "unavailable";

  const fallbackReason =
    activeBackend === "webgpu"
      ? undefined
      : activeBackend === "webgl2"
        ? requestedBackend === "webgl2"
          ? isLegacyWebGl2RollbackForced()
            ? "forced-legacy-webgl2-switch"
            : undefined
          : sanitizeOptionalString(webgpuFailureReason ?? "webgpu-unavailable-fallback-webgl2", 400)
        : opts.probeWebGl2 === false
          ? sanitizeOptionalString(webgpuFailureReason, 400)
          : sanitizeOptionalString(
              webgpuFailureReason
                ? `${webgpuFailureReason}; webgl2-context-unavailable`
                : "webgl2-context-unavailable",
              400,
            );

  const probe: GpuCapabilityProbe = {
    isSecureContext,
    hasNavigatorGpu,
    ...(classification.adapterName ? { adapterName: classification.adapterName } : {}),
    adapterInfoRedacted: classification.adapterInfoRedacted,
    isSoftwareFallback: classification.isSoftwareFallback,
    confidence: classification.confidence,
    requestedBackend,
    activeBackend,
    deviceLostCount: 0,
    ...(fallbackReason ? { fallbackReason } : {}),
  };

  const resolvedVendor = webgpuAdapterInfo?.vendor ?? webglVendor;
  return {
    probe,
    ...(limits ? { limits } : {}),
    ...(resolvedVendor ? { vendor: resolvedVendor } : {}),
    ...(webgpuAdapterInfo?.architecture ? { architecture: webgpuAdapterInfo.architecture } : {}),
    ...(webgpuAdapterInfo?.device ? { device: webgpuAdapterInfo.device } : {}),
    ...(webgpuAdapterInfo?.description ? { description: webgpuAdapterInfo.description } : {}),
  };
}

async function defaultLoadWebGpuModule(): Promise<WebGpuModuleLike> {
  const mod = (await import("./webgpu-modules.js")) as unknown as WebGpuModuleLike;
  if (!mod || typeof mod.WebGPURenderer !== "function") {
    throw new Error("three/webgpu did not export WebGPURenderer");
  }
  return mod;
}

async function runDefaultFirstFrameCheck(
  renderer: UnifiedRendererLike,
  backend: ActiveRendererBackend,
): Promise<void> {
  const verifyScene = new THREE.Scene();
  const verifyCamera = new THREE.PerspectiveCamera(50, 1, 0.1, 10);
  verifyCamera.position.set(0, 0, 2);
  if (backend === "webgpu" || backend === "webgpu-force-webgl") {
    const gpuRenderer = renderer as WebGpuRendererLike;
    if (typeof gpuRenderer.renderAsync === "function") {
      await gpuRenderer.renderAsync(verifyScene, verifyCamera);
    } else {
      await Promise.resolve(gpuRenderer.render(verifyScene, verifyCamera));
    }
  } else {
    (renderer as THREE.WebGLRenderer).render(verifyScene, verifyCamera);
  }
}

function removeCanvasFromDom(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  try {
    if (typeof canvas.remove === "function") {
      canvas.remove();
    } else if (canvas.parentElement && typeof canvas.parentElement.removeChild === "function") {
      canvas.parentElement.removeChild(canvas);
    }
  } catch {
    // Ignore partial DOM mock removal issues
  }
}

/** Three r180 releases renderer caches but retains the browser context.
 * Detach before loss, so teardown never looks like a live canvas failure. */
export function releaseOwnedWebGlCanvas(canvas: HTMLCanvasElement, renderer: THREE.WebGLRenderer | null): void {
  removeCanvasFromDom(canvas);
  if (!renderer || renderer.domElement !== canvas) return;
  try {
    if (!renderer.getContext()?.isContextLost?.()) renderer.forceContextLoss?.();
  } catch {
    // WEBGL_lose_context is optional.
  }
}

function disposeGpuRenderer(renderer: WebGpuRendererLike, native: boolean) {
  const backend = renderer.backend;
  const initialized = renderer.hasInitialized?.() !== false;
  try {
    // In r180 dispose() calls setAnimationLoop(null) and re-enters init()
    // on a failed renderer. Only dispose its backend in that case.
    if (initialized) renderer.dispose();
    else backend?.dispose?.();
  } catch { /* Release the device even if a pass failed. */ }
  // WebGPUBackend inherits an empty dispose() in r180. A custom module may
  // borrow its device, in which case its own dispose is authoritative.
  if (initialized && !native) return;
  if (backend?.device?.destroy) {
    const device = backend.device;
    const owner = renderer as WebGpuRendererLike & { onDeviceLost?: (info: GpuDeviceLostInfoLike) => void };
    const lost = owner.onDeviceLost;
    if (native && lost) owner.onDeviceLost = info => {
      if (info.reason !== "destroyed") lost.call(owner, info);
    };
    try { device.destroy?.(); } catch { /* Already released. */ }
  }
}

function attachCanvasToContainer(
  container: HTMLElement | null | undefined,
  canvas: HTMLCanvasElement | null,
): void {
  if (!container || !canvas) return;
  if (canvas.parentElement === container) return;
  if (typeof container.appendChild === "function") {
    container.appendChild(canvas);
  }
}

/**
 * Async renderer backend factory with two-tier safe initialization and rollback support:
 * 1. When `requestedBackend` is `"auto"` or `"webgpu"` (and `__VOXAGAME_FORCE_LEGACY_WEBGL2__` is not set),
 *    initializes `WebGPURenderer` (`three/webgpu`) on an uncommitted canvas, awaits `renderer.init()`,
 *    and verifies a real first frame BEFORE committing the canvas to the container.
 * 2. On WebGPU unavailability or failure, independently falls back to a fresh canvas + native `THREE.WebGLRenderer`
 *    (WebGL2). `"webgpu-force-webgl"` is only attempted when explicitly opted in via `allowWebGpuForceWebGl`.
 * 3. When neither WebGPU nor WebGL2 is available, returns `activeBackend: "unavailable"` with a clear
 *    `fallbackReason` instead of throwing an unhandled black-screen crash.
 */
export async function createRendererBackend(
  options: CreateRendererBackendOptions = {},
): Promise<RendererBackendHandle> {
  const maxDpr =
    typeof options.maxDpr === "number" && Number.isFinite(options.maxDpr) && options.maxDpr > 0
      ? options.maxDpr
      : 2;
  const resolveDpr = (explicit?: number): number => {
    const raw =
      typeof explicit === "number" && Number.isFinite(explicit) && explicit > 0
        ? explicit
        : typeof window !== "undefined" &&
            typeof window.devicePixelRatio === "number" &&
            Number.isFinite(window.devicePixelRatio) &&
            window.devicePixelRatio > 0
          ? window.devicePixelRatio
          : 1;
    return Math.min(maxDpr, raw);
  };

  let currentWidth =
    typeof options.width === "number" && Number.isFinite(options.width) && options.width > 0
      ? Math.floor(options.width)
      : options.container?.clientWidth && options.container.clientWidth > 0
        ? Math.floor(options.container.clientWidth)
        : 1280;
  let currentHeight =
    typeof options.height === "number" && Number.isFinite(options.height) && options.height > 0
      ? Math.floor(options.height)
      : options.container?.clientHeight && options.container.clientHeight > 0
        ? Math.floor(options.container.clientHeight)
        : 720;
  let currentDpr = resolveDpr(options.dpr);
  let viewportVersion = 0;

  const sizeRenderer = (renderer: UnifiedRendererLike, webgl: THREE.WebGLRenderer | null, software: boolean) => {
    if (options.manageOutputSize === false) return;
    const input: ResolutionBudgetInput = {
      cssWidth: currentWidth, cssHeight: currentHeight, devicePixelRatio: currentDpr,
      maxDpr: software ? Math.min(maxDpr, 1) : maxDpr,
      minDpr: Math.min(0.5, currentDpr), internalScale: 1,
      maxScenePixels: options.selfManagedWorld ? undefined : options.maxScenePixels,
    };
    const size = webgl && options.resolveWebGlResolution
      ? options.resolveWebGlResolution(webgl, input)
      : resolveResolutionBudget(input);
    if (size) applyRendererResolution(renderer, size);
  };

  const requestedBackend: RequestedRendererBackend = options.requestedBackend ?? "auto";
  const rollbackForced = isLegacyWebGl2RollbackForced();
  const effectiveRequested: RequestedRendererBackend = rollbackForced ? "webgl2" : requestedBackend;

  const lowCore =
    typeof navigator !== "undefined" &&
    typeof navigator.hardwareConcurrency === "number" &&
    navigator.hardwareConcurrency <= 2;
  const antialias = options.antialias ?? !lowCore;
  const alpha = options.alpha ?? false;
  const powerPreference = options.powerPreference ?? "high-performance";

  let activeBackend: ActiveRendererBackend = "unavailable";
  let activeRenderer: UnifiedRendererLike | null = null;
  let activeWebglRenderer: THREE.WebGLRenderer | null = null;
  let activeWebgpuRenderer: WebGpuRendererLike | null = null;
  let activeCanvas: HTMLCanvasElement | null = null;
  let ownsCanvas = false;
  let firstFrameMs: number | undefined;
  let deviceLostCount = 0;
  let fallbackReason: string | undefined;
  let adapterName: string | undefined;
  let adapterInfoRedacted = true;
  let isSoftwareFallback = false;
  let confidence: GpuCapabilityConfidence = "unknown";
  let isSecureContextVal = resolveSecureContext(options.isSecureContext);
  let hasNavigatorGpuVal = resolveNavigatorGpu(options.navigatorGpu) !== null;
  let limits: GpuAdapterLimitsSummary | undefined;
  let disposed = false;
  let recoveryGeneration = 0;
  let activeLossCleanup: (() => void) | null = null;
  let detachGlobalProbe: (() => void) | null = null;

  interface InitializedBackendAttempt {
    readonly sizedVersion?: number;
    readonly activeBackend: ActiveRendererBackend;
    readonly renderer: UnifiedRendererLike | null;
    readonly webglRenderer: THREE.WebGLRenderer | null;
    readonly webgpuRenderer: WebGpuRendererLike | null;
    readonly canvas: HTMLCanvasElement | null;
    readonly ownsCanvas: boolean;
    readonly firstFrameMs?: number;
    readonly fallbackReason?: string;
    readonly adapterName?: string;
    readonly adapterInfoRedacted: boolean;
    readonly isSoftwareFallback: boolean;
    readonly confidence: GpuCapabilityConfidence;
    readonly isSecureContext: boolean;
    readonly hasNavigatorGpu: boolean;
    readonly limits?: GpuAdapterLimitsSummary;
    readonly attachLossListener: (onLost: (reason: string) => void) => () => void;
    readonly disposeAttempt: () => void;
  }

  const makeCanvas = (preferCallerCanvas: boolean): { canvas: HTMLCanvasElement | null; owned: boolean } => {
    if (preferCallerCanvas && options.canvas) {
      return { canvas: options.canvas, owned: false };
    }
    const created = options.canvasFactory
      ? options.canvasFactory()
      : defaultCreateCanvas(options.ariaLabel ?? "VoxaGame 3D renderer canvas");
    return { canvas: created, owned: Boolean(created) };
  };

  const buildProbeSnapshot = (): GpuCapabilityProbe => ({
    isSecureContext: isSecureContextVal,
    hasNavigatorGpu: hasNavigatorGpuVal,
    ...(adapterName ? { adapterName } : {}),
    adapterInfoRedacted,
    isSoftwareFallback,
    confidence,
    requestedBackend,
    activeBackend,
    ...(firstFrameMs !== undefined ? { firstFrameMs } : {}),
    deviceLostCount,
    ...(fallbackReason ? { fallbackReason } : {}),
  });

  const handleLossEvent = (
    expectedGen: number,
    lostBackend: ActiveRendererBackend,
    reason: string,
  ): void => {
    if (disposed || expectedGen !== recoveryGeneration) return;
    deviceLostCount += 1;
    fallbackReason = sanitizeOptionalString(reason, 400);
    refreshPublishedRuntimeGpuCapabilityProbe();
    options.onBackendLost?.({
      previousBackend: lostBackend,
      reason,
      deviceLostCount,
      recreate: (nextRequested) => handle.recreate(nextRequested),
    });
  };

  const attachWebGlContextLost = (
    canvas: HTMLCanvasElement,
    onLost: (reason: string) => void,
  ): (() => void) => {
    if (typeof canvas.addEventListener !== "function") return () => {};
    let fired = false;
    const onContextLost = (ev: Event) => {
      if (typeof (ev as { preventDefault?: () => void }).preventDefault === "function") {
        (ev as { preventDefault: () => void }).preventDefault();
      }
      if (fired) return;
      fired = true;
      onLost("webglcontextlost");
    };
    canvas.addEventListener("webglcontextlost", onContextLost, false);
    return () => {
      canvas.removeEventListener?.("webglcontextlost", onContextLost, false);
    };
  };

  const attachWebGpuDeviceLost = (
    renderer: WebGpuRendererLike,
    onLost: (reason: string) => void,
  ): (() => void) => {
    let detached = false;
    const gpuDevice = renderer.backend?.device;
    if (gpuDevice?.lost && typeof gpuDevice.lost.then === "function") {
      void gpuDevice.lost.then((lostInfo) => {
        if (detached) return;
        const msg = lostInfo?.message || lostInfo?.reason || "webgpu-device-lost";
        onLost(`webgpu-device-lost: ${msg}`);
      });
    }
    return () => {
      detached = true;
    };
  };

  const initBackendAttempt = async (
    attemptRequested: RequestedRendererBackend,
    preferCallerCanvas: boolean,
    isAborted: () => boolean,
  ): Promise<InitializedBackendAttempt> => {
    const attemptRollbackForced = isLegacyWebGl2RollbackForced();
    const attemptEffectiveRequested: RequestedRendererBackend = attemptRollbackForced
      ? "webgl2"
      : attemptRequested;

    const preProbe = await probeGpuBackendCapabilities({
      requestedBackend: attemptEffectiveRequested,
      ...(options.isSecureContext !== undefined ? { isSecureContext: options.isSecureContext } : {}),
      ...(options.navigatorGpu !== undefined ? { navigatorGpu: options.navigatorGpu } : {}),
      ...(options.powerPreference ? { powerPreference: options.powerPreference } : {}),
      ...(options.canvasFactory ? { canvasFactory: options.canvasFactory } : {}),
      probeWebGl2: false,
    });

    let attemptFallbackReason: string | undefined = preProbe.probe.fallbackReason;
    const attemptAdapterName = preProbe.probe.adapterName;
    const attemptRedacted = preProbe.probe.adapterInfoRedacted;
    const attemptSoftware = preProbe.probe.isSoftwareFallback;
    const attemptConfidence = preProbe.probe.confidence;
    const attemptLimits = preProbe.limits;

    const makeUnavailableAttempt = (reason?: string): InitializedBackendAttempt => {
      const cleanReason = sanitizeOptionalString(
        reason ?? attemptFallbackReason ?? "no-supported-3d-renderer-backend",
        400,
      );
      return {
        activeBackend: "unavailable",
        renderer: null,
        webglRenderer: null,
        webgpuRenderer: null,
        canvas: null,
        ownsCanvas: false,
        ...(cleanReason ? { fallbackReason: cleanReason } : {}),
        ...(attemptAdapterName ? { adapterName: attemptAdapterName } : {}),
        adapterInfoRedacted: attemptRedacted,
        isSoftwareFallback: attemptSoftware,
        confidence: attemptConfidence,
        isSecureContext: preProbe.probe.isSecureContext,
        hasNavigatorGpu: preProbe.probe.hasNavigatorGpu,
        ...(attemptLimits ? { limits: attemptLimits } : {}),
        attachLossListener: () => () => {},
        disposeAttempt: () => {},
      };
    };

    if (isAborted()) {
      return makeUnavailableAttempt("backend-init-aborted");
    }

    const tryInitWebGpu = async (forceWebGL: boolean): Promise<InitializedBackendAttempt | null> => {
      const candidateBackend: ActiveRendererBackend = forceWebGL ? "webgpu-force-webgl" : "webgpu";
      const { canvas, owned } = makeCanvas(preferCallerCanvas && !forceWebGL);
      if (!canvas) {
        attemptFallbackReason = "canvas-unavailable-for-webgpu";
        return null;
      }
      let renderer: WebGpuRendererLike | null = null;
      const cleanupFailed = (): void => {
        if (renderer) disposeGpuRenderer(renderer, !options.loadWebGpuModule);
        if (owned) {
          removeCanvasFromDom(canvas);
        }
      };

      try {
        const mod = await (options.loadWebGpuModule ?? defaultLoadWebGpuModule)();
        if (isAborted()) {
          cleanupFailed();
          return null;
        }
        renderer = new mod.WebGPURenderer({
          canvas,
          antialias,
          alpha,
          powerPreference,
          ...(forceWebGL ? { forceWebGL: true } : {}),
        });
        const sizedVersion = viewportVersion;
        sizeRenderer(renderer, null, attemptSoftware);
        if (!options.selfManagedWorld) {
          renderer.toneMapping = THREE.ACESFilmicToneMapping;
          renderer.toneMappingExposure = 1.0;
          renderer.outputColorSpace = THREE.SRGBColorSpace;
        }

        const t0 = nowMilliseconds(options.nowMs);
        await renderer.init();
        if (isAborted()) {
          cleanupFailed();
          return null;
        }

        // Verify the ACTUAL runtime backend initialized by Three.js before running first-frame / committing canvas.
        // If WebGPURenderer's internal adapter request returns null, Three.js silently
        // switches to internal WebGLBackend (`isWebGPUBackend=false`, `isWebGLBackend=true`).
        const runtimeBackend = renderer.backend;
        const isActualWebGpu = runtimeBackend?.isWebGPUBackend === true;
        const isActualInternalWebGl =
          runtimeBackend?.isWebGLBackend === true || runtimeBackend?.isWebGPUBackend === false;

        let resolvedBackend: ActiveRendererBackend;
        if (!forceWebGL) {
          if (isActualInternalWebGl || (runtimeBackend !== undefined && !isActualWebGpu)) {
            attemptFallbackReason = "webgpu-silent-internal-webgl-fallback";
            cleanupFailed();
            return null;
          }
          resolvedBackend = "webgpu";
        } else {
          if (isActualWebGpu) {
            resolvedBackend = "webgpu";
          } else if (isActualInternalWebGl || runtimeBackend === undefined) {
            resolvedBackend = "webgpu-force-webgl";
          } else {
            attemptFallbackReason = "webgpu-force-webgl-unverified-backend";
            cleanupFailed();
            return null;
          }
        }

        await (options.verifyFirstFrame ?? runDefaultFirstFrameCheck)(renderer, resolvedBackend);
        if (isAborted()) {
          cleanupFailed();
          return null;
        }
        const measuredFirstFrameMs = Math.max(0, Number((nowMilliseconds(options.nowMs) - t0).toFixed(2)));
        const boundRenderer = renderer;

        const forceFallbackReason =
          resolvedBackend === "webgpu-force-webgl"
            ? sanitizeOptionalString(attemptFallbackReason ?? "webgpu-force-webgl-enabled", 400)
            : undefined;
        return {
          activeBackend: resolvedBackend,
          sizedVersion,
          renderer: boundRenderer,
          webglRenderer: null,
          webgpuRenderer: boundRenderer,
          canvas,
          ownsCanvas: owned,
          firstFrameMs: measuredFirstFrameMs,
          ...(forceFallbackReason ? { fallbackReason: forceFallbackReason } : {}),
          ...(attemptAdapterName ? { adapterName: attemptAdapterName } : {}),
          adapterInfoRedacted: attemptRedacted,
          isSoftwareFallback: attemptSoftware,
          confidence: attemptConfidence,
          isSecureContext: preProbe.probe.isSecureContext,
          hasNavigatorGpu: preProbe.probe.hasNavigatorGpu,
          ...(attemptLimits ? { limits: attemptLimits } : {}),
          attachLossListener: (onLost) =>
            resolvedBackend === "webgpu-force-webgl"
              ? attachWebGlContextLost(canvas, onLost)
              : attachWebGpuDeviceLost(boundRenderer, onLost),
          disposeAttempt: () => {
            disposeGpuRenderer(boundRenderer, !options.loadWebGpuModule);
            if (owned) {
              removeCanvasFromDom(canvas);
            }
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        attemptFallbackReason = sanitizeOptionalString(
          `${candidateBackend}-init-failed: ${msg}`,
          400,
        );
        cleanupFailed();
        return null;
      }
    };

    const tryInitWebGl2 = async (useCallerCanvas: boolean): Promise<InitializedBackendAttempt | null> => {
      if (isAborted()) return null;
      const { canvas, owned } = makeCanvas(useCallerCanvas);
      if (!canvas || typeof canvas.getContext !== "function") {
        attemptFallbackReason = sanitizeOptionalString(
          attemptFallbackReason
            ? `${attemptFallbackReason}; webgl2-canvas-unavailable`
            : "webgl2-canvas-unavailable",
          400,
        );
        return null;
      }
      const attrs: THREE.WebGLRendererParameters = {
        antialias,
        alpha,
        powerPreference,
      };
      let renderer: THREE.WebGLRenderer | null = null;
      const cleanupFailed = (): void => {
        try {
          renderer?.dispose?.();
        } catch {
          // Ignore cleanup failure
        }
        if (owned) releaseOwnedWebGlCanvas(canvas, renderer);
      };

      try {
        const gl2 = canvas.getContext("webgl2", attrs as WebGLContextAttributes) as WebGL2RenderingContext | null;
        if (!gl2) {
          attemptFallbackReason = sanitizeOptionalString(
            attemptFallbackReason
              ? `${attemptFallbackReason}; webgl2-context-unavailable`
              : "webgl2-context-unavailable",
            400,
          );
          cleanupFailed();
          return null;
        }

        const glInfo = readWebGl2InfoFromContext(gl2);
        const glClass = classifyGpuAdapterInfo({
          adapterName: glInfo.renderer ?? attemptAdapterName ?? null,
          vendor: glInfo.vendor ?? null,
          isFallbackAdapter: false,
        });

        renderer = options.createWebGlRenderer
          ? options.createWebGlRenderer({ canvas, context: gl2, attrs })
          : new THREE.WebGLRenderer({ canvas, context: gl2, ...attrs });
        const sizedVersion = viewportVersion;
        sizeRenderer(renderer, renderer, glClass.isSoftwareFallback);
        if (!options.selfManagedWorld) {
          renderer.toneMapping = THREE.ACESFilmicToneMapping;
          renderer.toneMappingExposure = 1.0;
          renderer.outputColorSpace = THREE.SRGBColorSpace;
        }

        const t0 = nowMilliseconds(options.nowMs);
        await (options.verifyFirstFrame ?? runDefaultFirstFrameCheck)(renderer, "webgl2");
        if (isAborted()) {
          cleanupFailed();
          return null;
        }
        const measuredFirstFrameMs = Math.max(0, Number((nowMilliseconds(options.nowMs) - t0).toFixed(2)));
        const boundRenderer = renderer;

        const finalFallbackReason =
          attemptRollbackForced
            ? "forced-legacy-webgl2-switch"
            : attemptRequested === "webgl2"
              ? undefined
              : attemptFallbackReason;

        return {
          activeBackend: "webgl2",
          sizedVersion,
          renderer: boundRenderer,
          webglRenderer: boundRenderer,
          webgpuRenderer: null,
          canvas,
          ownsCanvas: owned,
          firstFrameMs: measuredFirstFrameMs,
          ...(finalFallbackReason ? { fallbackReason: finalFallbackReason } : {}),
          ...(glClass.adapterName ? { adapterName: glClass.adapterName } : {}),
          adapterInfoRedacted: glClass.adapterInfoRedacted,
          isSoftwareFallback: glClass.isSoftwareFallback,
          confidence: glClass.confidence,
          isSecureContext: preProbe.probe.isSecureContext,
          hasNavigatorGpu: preProbe.probe.hasNavigatorGpu,
          ...(attemptLimits ? { limits: attemptLimits } : {}),
          attachLossListener: (onLost) => attachWebGlContextLost(canvas, onLost),
          disposeAttempt: () => {
            try {
              boundRenderer.dispose?.();
            } catch {
              // Ignore disposal failures on partial mocks
            }
            if (owned) releaseOwnedWebGlCanvas(canvas, boundRenderer);
          },
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        attemptFallbackReason = sanitizeOptionalString(
          attemptFallbackReason ? `${attemptFallbackReason}; webgl2-init-failed: ${msg}` : `webgl2-init-failed: ${msg}`,
          400,
        );
        cleanupFailed();
        return null;
      }
    };

    let webgpuAttempted = false;
    let succeeded: InitializedBackendAttempt | null = null;
    if (attemptEffectiveRequested !== "webgl2") {
      if (options.forceWebGpuForceWebGl) {
        webgpuAttempted = true;
        succeeded = await tryInitWebGpu(true);
      } else if (
        preProbe.probe.activeBackend === "webgpu" &&
        (attemptEffectiveRequested === "webgpu" || !preProbe.probe.isSoftwareFallback)
      ) {
        webgpuAttempted = true;
        succeeded = await tryInitWebGpu(false);
        if (!succeeded && !isAborted() && options.allowWebGpuForceWebGl) {
          succeeded = await tryInitWebGpu(true);
        }
      } else if (preProbe.probe.activeBackend === "webgpu" && preProbe.probe.isSoftwareFallback) {
        attemptFallbackReason = "webgpu-software-fallback-prefer-webgl2";
      } else if (options.allowWebGpuForceWebGl) {
        webgpuAttempted = true;
        succeeded = await tryInitWebGpu(true);
      }
    }

    if (!succeeded && !isAborted() && options.allowWebGl2Fallback !== false) {
      // Always use a fresh canvas if WebGPU previously touched the first canvas.
      succeeded = await tryInitWebGl2(preferCallerCanvas && !webgpuAttempted);
    }

    return succeeded ?? makeUnavailableAttempt();
  };

  const disposeCurrent = (): void => {
    activeLossCleanup?.();
    activeLossCleanup = null;
    if (activeWebgpuRenderer) {
      disposeGpuRenderer(activeWebgpuRenderer, !options.loadWebGpuModule);
    } else if (activeRenderer) {
      try {
        activeRenderer.dispose?.();
      } catch {
        // Ignore disposal failures on partial mocks
      }
    }
    if (ownsCanvas && activeCanvas) {
      if (activeWebglRenderer) releaseOwnedWebGlCanvas(activeCanvas, activeWebglRenderer);
      else removeCanvasFromDom(activeCanvas);
    }
    activeRenderer = null;
    activeWebglRenderer = null;
    activeWebgpuRenderer = null;
    activeCanvas = null;
    ownsCanvas = false;
  };

  const installAttempt = (attempt: InitializedBackendAttempt, expectedGen: number): boolean => {
    if (disposed || expectedGen !== recoveryGeneration) {
      attempt.disposeAttempt();
      return false;
    }
    disposeCurrent();
    activeBackend = attempt.activeBackend;
    activeRenderer = attempt.renderer;
    activeWebglRenderer = attempt.webglRenderer;
    activeWebgpuRenderer = attempt.webgpuRenderer;
    activeCanvas = attempt.canvas;
    ownsCanvas = attempt.ownsCanvas;
    if (attempt.firstFrameMs !== undefined) {
      firstFrameMs = attempt.firstFrameMs;
    }
    fallbackReason = attempt.fallbackReason;
    adapterName = attempt.adapterName;
    adapterInfoRedacted = attempt.adapterInfoRedacted;
    isSoftwareFallback = attempt.isSoftwareFallback;
    confidence = attempt.confidence;
    isSecureContextVal = attempt.isSecureContext;
    hasNavigatorGpuVal = attempt.hasNavigatorGpu;
    limits = attempt.limits;

    // A resize may have arrived while init or first-frame verification was awaiting.
    if (activeRenderer && attempt.sizedVersion !== viewportVersion) {
      sizeRenderer(activeRenderer, activeWebglRenderer, isSoftwareFallback);
    }

    // Commit canvas to container ONLY after verifying outer handle is still live and generation matches.
    if (activeCanvas) {
      attachCanvasToContainer(options.container, activeCanvas);
    }
    activeLossCleanup = attempt.attachLossListener((reason) => {
      handleLossEvent(expectedGen, attempt.activeBackend, reason);
    });
    refreshPublishedRuntimeGpuCapabilityProbe();
    return true;
  };

  const initialGen = recoveryGeneration;
  const initialAttempt = await initBackendAttempt(requestedBackend, true, () => disposed || initialGen !== recoveryGeneration);
  installAttempt(initialAttempt, initialGen);

  const handle: RendererBackendHandle = {
    requestedBackend,
    get activeBackend() {
      return activeBackend;
    },
    get renderer() {
      return activeRenderer;
    },
    get webglRenderer() {
      return activeWebglRenderer;
    },
    get webgpuRenderer() {
      return activeWebgpuRenderer;
    },
    get canvas() {
      return activeCanvas;
    },
    get resolution() {
      return activeRenderer && options.manageOutputSize !== false ? readRendererResolution(activeRenderer) : null;
    },
    get isWebGpu() {
      return activeBackend === "webgpu" || activeBackend === "webgpu-force-webgl";
    },
    get probe() {
      return buildProbeSnapshot();
    },
    get limits() {
      return limits;
    },
    getProbe: buildProbeSnapshot,
    recordFirstFrame(ms: number): void {
      if (!Number.isFinite(ms) || ms < 0) return;
      if (firstFrameMs === undefined) {
        firstFrameMs = Number(ms.toFixed(2));
        refreshPublishedRuntimeGpuCapabilityProbe();
      }
    },
    resize(width: number, height: number, dpr?: number): void {
      if (disposed) return;
      const w = Number.isFinite(width) && width > 0 ? Math.max(1, Math.floor(width)) : currentWidth;
      const h = Number.isFinite(height) && height > 0 ? Math.max(1, Math.floor(height)) : currentHeight;
      const ratio = dpr !== undefined ? resolveDpr(dpr) : currentDpr;
      if (w === currentWidth && h === currentHeight && ratio === currentDpr) return;
      currentWidth = w;
      currentHeight = h;
      currentDpr = ratio;
      viewportVersion++;
      try {
        if (activeRenderer) sizeRenderer(activeRenderer, activeWebglRenderer, isSoftwareFallback);
      } catch {
        // Ignore partial mock resize failures
      }
    },
    async recreate(nextRequestedBackend?: RequestedRendererBackend): Promise<RendererBackendHandle> {
      if (disposed) return handle;
      const priorBackend = activeBackend;
      recoveryGeneration += 1;
      const gen = recoveryGeneration;
      disposeCurrent();
      const nextRequested =
        nextRequestedBackend ?? (priorBackend === "webgpu" ? "webgl2" : requestedBackend);
      const attempt = await initBackendAttempt(
        nextRequested,
        false,
        () => disposed || gen !== recoveryGeneration,
      );
      installAttempt(attempt, gen);
      return handle;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      recoveryGeneration += 1;
      detachGlobalProbe?.();
      detachGlobalProbe = null;
      disposeCurrent();
    },
  };

  if (options.publishGlobalProbe !== false) {
    detachGlobalProbe = publishRuntimeGpuCapabilityProbe(buildProbeSnapshot);
  }

  return handle;
}
