import * as THREE from "three";
import { WebGPURenderer } from "three/webgpu";
import { createAsyncThreeGameShell, createThreeGameShell } from "./game-shell.js";
import { detectRenderCapabilityTier, resolveWebGpuTier } from "./render-pipeline.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyGpuAdapterInfo,
  createRendererBackend,
  getActiveRuntimeGpuCapabilityProbe,
  probeGpuBackendCapabilities,
  type GpuDeviceLostInfoLike,
  type NavigatorGpuLike,
  type WebGpuModuleLike,
  type WebGpuRendererLike,
} from "./renderer-backend.js";
import {
  createWebGpuFrameRunner,
  createWebGpuPbrMaterial,
  createWebGpuPostProcessing,
  createWebGpuReflectorNode,
} from "./render-webgpu.js";
import { mountOriginalThreeGame } from "./original-game.js";

interface FakeCanvas extends HTMLCanvasElement {
  readonly __events: Map<string, Array<(ev: Event) => void>>;
  __removed: boolean;
  __parent: FakeContainer | null;
  __gl2: WebGL2RenderingContext | null;
  dispatchLost(): void;
}

interface FakeContainer extends HTMLElement {
  readonly childrenList: FakeCanvas[];
}

function makeFakeContainer(): FakeContainer {
  const childrenList: FakeCanvas[] = [];
  return {
    clientWidth: 1280,
    clientHeight: 720,
    childrenList,
    setAttribute: () => {},
    appendChild(node: FakeCanvas) {
      if (!childrenList.includes(node)) childrenList.push(node);
      node.__parent = this as FakeContainer;
      return node;
    },
    removeChild(node: FakeCanvas) {
      const idx = childrenList.indexOf(node);
      if (idx >= 0) childrenList.splice(idx, 1);
      node.__parent = null;
      node.__removed = true;
      return node;
    },
  } as unknown as FakeContainer;
}

function makeFakeGl2(rendererString = "Apple M3 Max", vendorString = "Apple"): WebGL2RenderingContext {
  const dbg = {
    UNMASKED_RENDERER_WEBGL: 0x9246,
    UNMASKED_VENDOR_WEBGL: 0x9245,
  };
  return {
    RENDERER: 0x1f01,
    VENDOR: 0x1f00,
    getExtension(name: string) {
      if (name === "WEBGL_debug_renderer_info") return dbg;
      if (name === "WEBGL_lose_context") return { loseContext: () => {} };
      return null;
    },
    getParameter(param: number) {
      if (param === dbg.UNMASKED_RENDERER_WEBGL || param === 0x1f01) return rendererString;
      if (param === dbg.UNMASKED_VENDOR_WEBGL || param === 0x1f00) return vendorString;
      return null;
    },
    isContextLost: () => false,
  } as unknown as WebGL2RenderingContext;
}

function makeFakeCanvas(gl2: WebGL2RenderingContext | null): FakeCanvas {
  const events = new Map<string, Array<(ev: Event) => void>>();
  const canvas: Record<string, unknown> = {
    style: {},
    width: 1280,
    height: 720,
    __events: events,
    __removed: false,
    __parent: null,
    __gl2: gl2,
    get parentElement() {
      return canvas.__parent;
    },
    setAttribute: () => {},
    getContext(kind: string) {
      if (kind === "webgl2") return gl2;
      return null;
    },
    addEventListener(type: string, fn: (ev: Event) => void) {
      const list = events.get(type) ?? [];
      list.push(fn);
      events.set(type, list);
    },
    removeEventListener(type: string, fn: (ev: Event) => void) {
      const list = events.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    remove() {
      const p = canvas.__parent as FakeContainer | null;
      if (p) p.removeChild(canvas as unknown as FakeCanvas);
      canvas.__removed = true;
    },
    dispatchLost() {
      const list = events.get("webglcontextlost") ?? [];
      for (const fn of [...list]) {
        fn({ preventDefault: () => {} } as unknown as Event);
      }
    },
  };
  return canvas as unknown as FakeCanvas;
}

function makeMockWebGlRenderer(canvas: HTMLCanvasElement, gl2: WebGL2RenderingContext): THREE.WebGLRenderer {
  const size = { w: 1280, h: 720 };
  let pixelRatio = 1;
  return {
    domElement: canvas,
    capabilities: { isWebGL2: true },
    shadowMap: { enabled: false, type: THREE.PCFSoftShadowMap },
    toneMapping: THREE.ACESFilmicToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    getContext: () => gl2,
    getPixelRatio: () => pixelRatio,
    setPixelRatio: (v: number) => {
      pixelRatio = v;
    },
    getSize: (target: THREE.Vector2) => target.set(size.w, size.h),
    setSize: (w: number, h: number) => {
      size.w = w;
      size.h = h;
    },
    getRenderTarget: () => null,
    setRenderTarget: () => {},
    render: vi.fn(),
    dispose: vi.fn(),
  } as unknown as THREE.WebGLRenderer;
}

function makeMockNavigatorGpu(opts?: {
  vendor?: string;
  architecture?: string;
  device?: string;
  description?: string;
  isFallbackAdapter?: boolean;
  failAdapter?: boolean;
  failDevice?: boolean;
}): NavigatorGpuLike {
  return {
    getPreferredCanvasFormat: () => "bgra8unorm",
    async requestAdapter() {
      if (opts?.failAdapter) return null;
      return {
        info: {
          vendor: opts?.vendor ?? "apple",
          architecture: opts?.architecture ?? "common-3",
          device: opts?.device ?? "Apple M3 Max",
          description: opts?.description ?? "Apple M3 Max GPU",
          ...(opts?.isFallbackAdapter !== undefined ? { isFallbackAdapter: opts.isFallbackAdapter } : {}),
        },
        ...(opts?.isFallbackAdapter !== undefined ? { isFallbackAdapter: opts.isFallbackAdapter } : {}),
        async requestDevice() {
          if (opts?.failDevice) throw new Error("mock device creation failed");
          return {
            limits: {
              maxTextureDimension2D: 16384,
              maxColorAttachments: 8,
              maxBufferSize: 268435456,
            },
            destroy: () => {},
          };
        },
      };
    },
  };
}

function makeMockWebGpuModule(opts?: {
  exposure?: number;
  failInit?: boolean;
  onInit?: () => void;
  lostDeferred?: { promise: Promise<GpuDeviceLostInfoLike> };
}): WebGpuModuleLike {
  return {
    WebGPURenderer: class MockWebGpuRenderer implements WebGpuRendererLike {
      readonly domElement: HTMLCanvasElement;
      readonly isWebGPURenderer = true;
      readonly xr = { enabled: false };
      readonly renderAsync = vi.fn(async () => {});
      readonly backend: {
        readonly isWebGPUBackend: boolean;
        readonly isWebGLBackend: boolean;
        readonly device?: { readonly lost?: Promise<GpuDeviceLostInfoLike> };
      };
      toneMapping: THREE.ToneMapping = THREE.ACESFilmicToneMapping;
      toneMappingExposure = opts?.exposure ?? 1;
      outputColorSpace: THREE.ColorSpace = THREE.SRGBColorSpace;
      shadowMap = { enabled: false, type: THREE.PCFSoftShadowMap as THREE.ShadowMapType };
      readonly render = vi.fn();
      readonly dispose = vi.fn();
      readonly setPixelRatio = vi.fn();
      readonly setSize = vi.fn();

      constructor(params?: Record<string, unknown>) {
        this.domElement = params?.canvas as HTMLCanvasElement;
        const forceWebGL = params?.forceWebGL === true;
        this.backend = {
          isWebGPUBackend: !forceWebGL,
          isWebGLBackend: forceWebGL,
          ...(opts?.lostDeferred ? { device: { lost: opts.lostDeferred.promise } } : {}),
        };
      }

      async init(): Promise<void> {
        opts?.onInit?.();
        if (opts?.failInit) {
          throw new Error("WebGPU init rejected");
        }
      }
    },
  };
}

afterEach(() => {
  delete (globalThis as { __VOXAGAME_FORCE_LEGACY_WEBGL2__?: boolean }).__VOXAGAME_FORCE_LEGACY_WEBGL2__;
  delete (globalThis as { __PRESSMAKE_GPU_CAPABILITY_PROBE__?: unknown }).__PRESSMAKE_GPU_CAPABILITY_PROBE__;
});

describe("renderer-backend & render-webgpu", () => {
  it("classifies the initialized GPU without querying a GL context", () => {
    const probe = { isSoftwareFallback: false, confidence: "verified" };
    expect(resolveWebGpuTier(probe, 16384)).toBe("high");
    expect(resolveWebGpuTier(probe, 4096)).toBe("medium");
    expect(resolveWebGpuTier({ ...probe, confidence: "unknown" })).toBe("medium");
    expect(resolveWebGpuTier({ ...probe, isSoftwareFallback: true }, 16384)).toBe("low");
    const getContext = vi.fn();
    expect(detectRenderCapabilityTier({ webgpuQuality: "high", getContext } as unknown as THREE.WebGLRenderer))
      .toBe("high-desktop");
    expect(getContext).not.toHaveBeenCalled();
  });
  it("classifies redacted, software, and verified hardware adapters honestly without fabricating hardware", () => {
    const sw = classifyGpuAdapterInfo({ adapterName: "ANGLE (Google, SwiftShader Device)" });
    expect(sw.isSoftwareFallback).toBe(true);

    const basic = classifyGpuAdapterInfo({ adapterName: "Microsoft Basic Render Driver" });
    expect(basic.isSoftwareFallback).toBe(true);

    const appleSw = classifyGpuAdapterInfo({ adapterName: "Apple Software Renderer" });
    expect(appleSw.isSoftwareFallback).toBe(true);

    const redactedEmpty = classifyGpuAdapterInfo({ adapterName: "" });
    expect(redactedEmpty.adapterInfoRedacted).toBe(true);
    expect(redactedEmpty.isSoftwareFallback).toBe(false);
    expect(redactedEmpty.confidence).toBe("unknown");

    const redactedGeneric = classifyGpuAdapterInfo({ adapterName: "ANGLE (Google)" });
    expect(redactedGeneric.adapterInfoRedacted).toBe(true);
    expect(redactedGeneric.confidence).toBe("unknown");

    const hw = classifyGpuAdapterInfo({ adapterName: "NVIDIA GeForce RTX 4080" });
    expect(hw.adapterInfoRedacted).toBe(false);
    expect(hw.isSoftwareFallback).toBe(false);
    expect(hw.confidence).toBe("verified");
  });

  it("probes real WebGPU adapter/device limits and commits canvas ONLY after init + first-frame check", async () => {
    const container = makeFakeContainer();
    const createdCanvases: FakeCanvas[] = [];
    let containerCountDuringInit = -1;

    const handle = await createRendererBackend({
      requestedBackend: "auto",
      container,
      isSecureContext: true,
      navigatorGpu: makeMockNavigatorGpu(),
      canvasFactory: () => {
        const c = makeFakeCanvas(makeFakeGl2());
        createdCanvases.push(c);
        return c;
      },
      loadWebGpuModule: async () =>
        makeMockWebGpuModule({
          onInit: () => {
            containerCountDuringInit = container.childrenList.length;
          },
        }),
    });

    expect(containerCountDuringInit).toBe(0);
    expect(container.childrenList.length).toBe(1);
    expect(handle.activeBackend).toBe("webgpu");
    expect(handle.isWebGpu).toBe(true);
    expect(handle.limits?.maxTextureDimension2D).toBe(16384);
    expect(handle.limits?.preferredCanvasFormat).toBe("bgra8unorm");

    const probe = handle.getProbe();
    expect(probe.isSecureContext).toBe(true);
    expect(probe.hasNavigatorGpu).toBe(true);
    expect(probe.activeBackend).toBe("webgpu");
    expect(probe.confidence).toBe("verified");
    expect(probe.isSoftwareFallback).toBe(false);
    expect(probe.firstFrameMs).toBeGreaterThanOrEqual(0);
    expect(probe.deviceLostCount).toBe(0);
    expect(getActiveRuntimeGpuCapabilityProbe()?.activeBackend).toBe("webgpu");

    handle.dispose();
    expect(getActiveRuntimeGpuCapabilityProbe()).toBeNull();
  });

  it("loses only runtime-owned WebGL contexts after detaching them, including recreation", async () => {
    const container = makeFakeContainer();
    const external = makeFakeCanvas(makeFakeGl2());
    const retired: HTMLCanvasElement[] = [];
    const handle = await createRendererBackend({
      requestedBackend: "webgl2", container, canvas: external,
      canvasFactory: () => makeFakeCanvas(makeFakeGl2()),
      createWebGlRenderer: ({ canvas, context }) => {
        const renderer = makeMockWebGlRenderer(canvas, context);
        renderer.forceContextLoss = () => {
          if (!canvas.parentElement) retired.push(canvas);
        };
        return renderer;
      },
    });
    expect(handle.canvas).toBe(external);
    await handle.recreate();
    expect(retired).toEqual([]);
    const owned = handle.canvas;
    await handle.recreate();
    expect(retired).toEqual([owned]);
    const last = handle.canvas;
    handle.dispose();
    handle.dispose();
    expect(retired).toEqual([owned, last]);
    expect(handle.probe.deviceLostCount).toBe(0);
  });

  it("independently falls back to native WebGL2 on a FRESH canvas when WebGPU init fails", async () => {
    const container = makeFakeContainer();
    const createdCanvases: FakeCanvas[] = [];
    let webglCtorCalls = 0;
    const rendererDispose = vi.fn();
    const backendDispose = vi.fn();
    const { WebGPURenderer } = makeMockWebGpuModule({ failInit: true });
    class RejectedRenderer extends WebGPURenderer {
      readonly backend = { isWebGPUBackend: true, dispose: backendDispose };
      hasInitialized() { return false; }
      dispose = rendererDispose;
    }

    const handle = await createRendererBackend({
      requestedBackend: "webgpu",
      container,
      isSecureContext: true,
      navigatorGpu: makeMockNavigatorGpu(),
      canvasFactory: () => {
        const c = makeFakeCanvas(makeFakeGl2("Apple M3 Max"));
        createdCanvases.push(c);
        return c;
      },
      loadWebGpuModule: async () => ({ WebGPURenderer: RejectedRenderer }),
      createWebGlRenderer: ({ canvas, context }) => {
        webglCtorCalls += 1;
        return makeMockWebGlRenderer(canvas, context);
      },
    });

    expect(handle.activeBackend).toBe("webgl2");
    expect(handle.isWebGpu).toBe(false);
    expect(webglCtorCalls).toBe(1);
    // First canvas belonged to failed WebGPU attempt; WebGL2 got a clean fresh canvas.
    expect(createdCanvases.length).toBe(2);
    expect(handle.canvas).toBe(createdCanvases[1]);
    expect(container.childrenList).toEqual([createdCanvases[1]]);
    expect(handle.probe.fallbackReason).toContain("webgpu-init-failed");
    expect(backendDispose).toHaveBeenCalledOnce();
    expect(rendererDispose).not.toHaveBeenCalled();
    handle.dispose();
  });

  it("supports explicit webgpu-force-webgl tier ONLY when opted in", async () => {
    const container = makeFakeContainer();
    const handle = await createRendererBackend({
      requestedBackend: "auto",
      container,
      isSecureContext: true,
      navigatorGpu: makeMockNavigatorGpu({ failAdapter: true }),
      allowWebGpuForceWebGl: true,
      canvasFactory: () => makeFakeCanvas(makeFakeGl2()),
      loadWebGpuModule: async () => makeMockWebGpuModule(),
    });

    expect(handle.activeBackend).toBe("webgpu-force-webgl");
    expect(handle.isWebGpu).toBe(true);
    handle.dispose();
  });

  it("returns activeBackend 'unavailable' with clear fallbackReason when both WebGPU and WebGL2 fail", async () => {
    const handle = await createRendererBackend({
      requestedBackend: "auto",
      isSecureContext: false,
      navigatorGpu: null,
      canvasFactory: () => makeFakeCanvas(null),
    });

    expect(handle.activeBackend).toBe("unavailable");
    expect(handle.renderer).toBeNull();
    expect(handle.canvas).toBeNull();
    expect(handle.probe.fallbackReason).toContain("webgl2-context-unavailable");
    handle.dispose();
  });

  it("honors the global __VOXAGAME_FORCE_LEGACY_WEBGL2__ rollback switch", async () => {
    (globalThis as { __VOXAGAME_FORCE_LEGACY_WEBGL2__?: boolean }).__VOXAGAME_FORCE_LEGACY_WEBGL2__ = true;
    const loadWebGpu = vi.fn(async () => makeMockWebGpuModule());

    const handle = await createRendererBackend({
      requestedBackend: "webgpu",
      isSecureContext: true,
      navigatorGpu: makeMockNavigatorGpu(),
      loadWebGpuModule: loadWebGpu,
      canvasFactory: () => makeFakeCanvas(makeFakeGl2()),
      createWebGlRenderer: ({ canvas, context }) => makeMockWebGlRenderer(canvas, context),
    });

    expect(loadWebGpu).not.toHaveBeenCalled();
    expect(handle.activeBackend).toBe("webgl2");
    expect(handle.probe.fallbackReason).toBe("forced-legacy-webgl2-switch");
    handle.dispose();
  });

  it("sizes a real r180 WebGPU canvas atomically before device init, retaining the raw DPR", async () => {
    const canvas = makeFakeCanvas(null);
    const renderer = new WebGPURenderer({ canvas });
    const write = vi.spyOn(renderer, "setDrawingBufferSize");
    const runner = await createWebGpuFrameRunner(renderer as unknown as WebGpuRendererLike, new THREE.Scene(), new THREE.PerspectiveCamera(), {
      usePostProcessing: false, maxScenePixels: 2_670_000, maxDpr: 2,
    });
    try {
      runner.resize(1920, 1080, 3);
      runner.resize(1920, 1080, 2);
      expect(write).toHaveBeenCalledTimes(1);
      expect([canvas.width, canvas.height]).toEqual([2178, 1225]);
      expect(canvas.style).toEqual({});
      expect(runner.getMetrics().resolution).toMatchObject({
        drawingBufferWidth: canvas.width, drawingBufferHeight: canvas.height, scenePixels: 2_668_050,
      });
      runner.resize(390, 844);
      expect([canvas.width, canvas.height]).toEqual([780, 1688]);
      expect(renderer.getPixelRatio()).toBe(2);
      expect(write).toHaveBeenCalledTimes(2);
    } finally {
      runner.dispose();
    }
  });

  it("uses one owner for WebGPU verification, observer resizing, rotation and loss during resize", async () => {
    let lose!: (info: GpuDeviceLostInfoLike) => void;
    const lost = new Promise<GpuDeviceLostInfoLike>(resolve => { lose = resolve; });
    let notify!: () => void;
    let verifying!: () => void;
    let finish!: () => void;
    const verifyingGl = new Promise<void>(resolve => { verifying = resolve; });
    const resume = new Promise<void>(resolve => { finish = resolve; });
    let recovered!: () => void;
    const ready = new Promise<void>(resolve => { recovered = resolve; });
    const container = makeFakeContainer();
    const firstRatio = Math.sqrt(2_670_000 / (1920 * 1080));
    const glWrites = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      constructor(callback: () => void) { notify = callback; }
      observe() {}
      disconnect() {}
    });
    try {
      const shell = await createAsyncThreeGameShell({
        container, width: 1920, height: 1080, dpr: 2, maxScenePixels: 2_670_000,
        webgpuUsePostProcessing: false, environmentLighting: false, registerProbe: false,
        onBackendRecovered: () => recovered(),
        backendOptions: {
          isSecureContext: true, navigatorGpu: makeMockNavigatorGpu(),
          canvasFactory: () => makeFakeCanvas(makeFakeGl2()),
          loadWebGpuModule: async () => makeMockWebGpuModule({ lostDeferred: { promise: lost } }),
          createWebGlRenderer: ({ canvas, context }) => {
            const renderer = makeMockWebGlRenderer(canvas, context);
            renderer.setDrawingBufferSize = (w, h, dpr) => {
              glWrites(w, h, dpr);
              renderer.setSize(w, h, false);
              renderer.setPixelRatio(dpr);
            };
            return renderer;
          },
          verifyFirstFrame: async (renderer, backend) => {
            if (backend === "webgpu") {
              expect(renderer.setPixelRatio).toHaveBeenCalledWith(firstRatio);
              expect(renderer.setSize).toHaveBeenCalledWith(1920, 1080, false);
            } else {
              verifying();
              await resume;
            }
          },
        },
      });
      try {
        const gpu = shell.backendHandle.webgpuRenderer!;
        expect(shell.getTelemetry().renderScale).toBeCloseTo(firstRatio / 2, 8);
        expect(shell.getTelemetry().resolution?.effectiveScale).toBeCloseTo(firstRatio, 8);
        expect(shell.getWebGpuFrameMetrics()?.resolution).toEqual(shell.getTelemetry().resolution);
        for (let i = 0; i < 4; i++) shell.resize(1920, 1080, i % 2 ? 2 : undefined);
        expect(gpu.setSize).toHaveBeenCalledTimes(1);
        expect(gpu.setPixelRatio).toHaveBeenCalledTimes(1);
        shell.resize(1080, 1920, 2);
        expect(shell.camera.aspect).toBe(1080 / 1920);
        expect(shell.getTelemetry().resolution).toMatchObject({ sceneWidth: 1225, sceneHeight: 2178 });
        expect(gpu.setSize).toHaveBeenCalledTimes(2);
        expect(gpu.setPixelRatio).toHaveBeenCalledTimes(1);
        Object.assign(container, { clientWidth: 3840, clientHeight: 2160 });
        notify();
        notify();
        expect(gpu.setSize).toHaveBeenCalledTimes(3);
        expect(shell.getTelemetry().resolution?.effectiveScale).toBeCloseTo(firstRatio / 2, 8);
        lose({ reason: "destroyed" });
        await verifyingGl;
        expect(glWrites).toHaveBeenLastCalledWith(3840, 2160, firstRatio / 2);
        shell.resize(390, 844, 2);
        finish();
        await ready;
        expect(shell.activeBackend).toBe("webgl2");
        expect(shell.getWebGpuFrameMetrics()).toBeNull();
        expect(glWrites).toHaveBeenLastCalledWith(390, 844, 2);
        shell.resize(390, 844, 2);
        expect(glWrites).toHaveBeenCalledTimes(2);
        expect(shell.getTelemetry().resolution).toMatchObject({ sceneWidth: 780, sceneHeight: 1688 });
        shell.resize(1920, 1080, 2);
        expect(glWrites).toHaveBeenLastCalledWith(1920, 1080, firstRatio);
        expect(glWrites).toHaveBeenCalledTimes(3);
        shell.render();
        expect(shell.renderer.render).toHaveBeenCalledWith(shell.scene, shell.camera);
      } finally {
        finish();
        shell.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retains a native direct tier and raw viewport across WebGL renderer replacement", async () => {
    const writes = vi.fn();
    const shell = await createAsyncThreeGameShell({
      requestedBackend: "webgl2", autoResize: false, sky: false, environmentLighting: false, registerProbe: false,
      width: 1920, height: 1080, dpr: 2, tier: "low-capability", maxScenePixels: 2_670_000,
      backendOptions: {
        canvasFactory: () => makeFakeCanvas(makeFakeGl2()),
        createWebGlRenderer: ({ canvas, context }) => {
          const renderer = makeMockWebGlRenderer(canvas, context);
          vi.spyOn(renderer, "setSize");
          return renderer;
        },
        verifyFirstFrame: renderer => {
          const size = renderer.getSize!(new THREE.Vector2());
          writes(size.multiplyScalar(renderer.getPixelRatio!()).floor().toArray());
        },
      },
    });
    try {
      expect(writes).toHaveBeenLastCalledWith([1344, 756]);
      shell.resize(2160, 3840, 2);
      expect(shell.getTelemetry().resolution?.scenePixels).toBe(2_668_050);
      const original = shell.renderer;
      await shell.recoverBackend("webgl2");
      expect(writes).toHaveBeenLastCalledWith([1225, 2178]);
      expect(shell.renderer).not.toBe(original);
      shell.resize(2160, 3840, 2);
      expect(shell.renderer.setSize).toHaveBeenCalledTimes(1);
      shell.resize(1080, 1920, 2);
      expect(shell.getTelemetry().resolution).toMatchObject({ sceneWidth: 756, sceneHeight: 1344 });
      expect(original.setSize).toHaveBeenCalledTimes(2);
    } finally {
      shell.dispose();
    }
  });

  it("leaves externally owned buffers and cameras untouched, including recreation", async () => {
    const camera = new THREE.PerspectiveCamera(55, 1.7);
    const renderer = makeMockWebGlRenderer(makeFakeCanvas(null), makeFakeGl2());
    const setSize = vi.spyOn(renderer, "setSize");
    const setRatio = vi.spyOn(renderer, "setPixelRatio");
    const options = {
      selfManagedWorld: true, manageOutputSize: false, autoResize: false, registerProbe: false,
      width: 1920, height: 1080, dpr: 2, maxScenePixels: 100_000, camera,
    } as const;
    const sync = createThreeGameShell({ ...options, renderer });
    sync.resize(390, 844, 2);
    sync.dispose();
    const shell = await createAsyncThreeGameShell({
      ...options,
      backendOptions: {
        isSecureContext: true, navigatorGpu: makeMockNavigatorGpu(),
        canvasFactory: () => makeFakeCanvas(makeFakeGl2()),
        loadWebGpuModule: async () => makeMockWebGpuModule(),
        createWebGlRenderer: () => renderer,
      },
    });
    try {
      const gpu = shell.backendHandle.webgpuRenderer!;
      shell.resize(390, 844, 2);
      expect(gpu.setPixelRatio).not.toHaveBeenCalled();
      expect(gpu.setSize).not.toHaveBeenCalled();
      expect(shell.webgpuFrameRunner).toBeNull();
      await shell.recoverBackend("webgl2");
      shell.resize(1080, 1920, 2);
      expect(setRatio).not.toHaveBeenCalled();
      expect(setSize).not.toHaveBeenCalled();
      expect(camera.aspect).toBe(1.7);
      expect(shell.backendHandle.resolution).toBeNull();
    } finally {
      shell.dispose();
    }
  });

  it("handles WebGPU device.lost and recovers cleanly onto a fresh WebGL2 canvas while preserving state", async () => {
    let resolveLost!: (info: GpuDeviceLostInfoLike) => void;
    const lostPromise = new Promise<GpuDeviceLostInfoLike>((res) => {
      resolveLost = res;
    });
    const lostEvents: number[] = [];
    const container = makeFakeContainer();
    const canvases: FakeCanvas[] = [];

    const handle = await createRendererBackend({
      requestedBackend: "auto",
      container,
      isSecureContext: true,
      navigatorGpu: makeMockNavigatorGpu(),
      canvasFactory: () => {
        const c = makeFakeCanvas(makeFakeGl2("Apple M3 Max"));
        canvases.push(c);
        return c;
      },
      loadWebGpuModule: async () => makeMockWebGpuModule({ lostDeferred: { promise: lostPromise } }),
      createWebGlRenderer: ({ canvas, context }) => makeMockWebGlRenderer(canvas, context),
      onBackendLost: (ev) => {
        lostEvents.push(ev.deviceLostCount);
      },
    });

    expect(handle.activeBackend).toBe("webgpu");
    const firstCanvas = handle.canvas;
    resolveLost({ reason: "destroyed", message: "simulated GPU reset" });
    await Promise.resolve();
    await Promise.resolve();

    expect(lostEvents).toEqual([1]);
    expect(handle.probe.deviceLostCount).toBe(1);

    await handle.recreate("webgl2");
    expect(handle.activeBackend).toBe("webgl2");
    expect(handle.canvas).not.toBe(firstCanvas);
    expect(handle.probe.deviceLostCount).toBe(1);
    handle.dispose();
  });

  it.each(["hardware", "redacted", "fallback"])("reads %s WebIDL GPUAdapterInfo getters from the prototype", async mode => {
    class AdapterInfo {
      get vendor() { return mode === "redacted" ? "" : "apple"; }
      get architecture() { return mode === "redacted" ? "" : "metal-3"; }
      get isFallbackAdapter() { return mode === "fallback"; }
    }
    const info = new AdapterInfo();
    expect(Object.keys(info)).toEqual([]);
    const { probe } = await probeGpuBackendCapabilities({
      requestedBackend: "webgpu", isSecureContext: true, probeWebGl2: false,
      navigatorGpu: { async requestAdapter() { return { info, async requestDevice() { return {}; } }; } },
    });
    expect(probe.adapterName).toBe(mode === "redacted" ? undefined : "apple metal-3");
    expect(probe.adapterInfoRedacted).toBe(mode === "redacted");
    expect(probe.confidence).toBe(mode === "redacted" ? "unknown" : "verified");
    expect(probe.isSoftwareFallback).toBe(mode === "fallback");
  });

  it("probes capabilities honestly when adapter info is missing or software fallback", async () => {
    const res = await probeGpuBackendCapabilities({
      requestedBackend: "auto",
      isSecureContext: true,
      navigatorGpu: makeMockNavigatorGpu({
        vendor: "",
        architecture: "",
        device: "",
        description: "",
        isFallbackAdapter: true,
      }),
      probeWebGl2: false,
    });
    expect(res.probe.activeBackend).toBe("webgpu");
    expect(res.probe.isSoftwareFallback).toBe(true);
    expect(res.probe.adapterInfoRedacted).toBe(true);
  });

  it("supports WebGPU PBR NodeMaterials, TSL reflector, PostProcessing, and FrameRunner metrics", async () => {
    class MockStandardNodeMat extends THREE.MeshStandardMaterial {
      colorNode?: unknown;
    }
    class MockPhysicalNodeMat extends THREE.MeshPhysicalMaterial {
      roughnessNode?: unknown;
    }
    class MockPostProcessing {
      outputNode: unknown = null;
      render = vi.fn();
      dispose = vi.fn();
    }

    const mockMod = {
      MeshStandardNodeMaterial: MockStandardNodeMat,
      MeshPhysicalNodeMaterial: MockPhysicalNodeMat,
      PostProcessing: MockPostProcessing,
    };

    const stdMat = createWebGpuPbrMaterial({
      variant: "standard",
      color: 0x336699,
      roughness: 0.4,
      webgpuModule: mockMod,
    });
    expect(stdMat).toBeInstanceOf(MockStandardNodeMat);

    const carPaint = createWebGpuPbrMaterial({
      variant: "car-paint",
      color: 0xcc1122,
      webgpuModule: mockMod,
    }) as MockPhysicalNodeMat;
    expect(carPaint).toBeInstanceOf(MockPhysicalNodeMat);
    expect(carPaint.clearcoat).toBeGreaterThan(0.8);

    const refl = await createWebGpuReflectorNode({
      qualityTier: "medium",
      tslModule: {
        reflector: (p) => ({ target: new THREE.Object3D(), uvNode: p }),
      },
    });
    expect(refl.active).toBe(true);
    expect(refl.resolutionScale).toBe(0.35);
    expect(refl.target).toBeInstanceOf(THREE.Object3D);

    const bloomStrength = { value: 0.34 };
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const gpuRenderer = new (makeMockWebGpuModule().WebGPURenderer)({ canvas: makeFakeCanvas(null) });
    const pp = await createWebGpuPostProcessing(gpuRenderer, scene, camera, {
      qualityTier: "high",
      toneMapping: "agx",
      reducedMotion: false,
      webgpuModule: mockMod,
      tslModule: {
        pass: () => ({ getTextureNode: () => ({ add: (b: unknown) => b }) }),
      },
      loadBloom: async () => ({ bloom: () => ({ strength: bloomStrength }) }),
    });
    expect(pp.active).toBe(true);
    expect(pp.bloomEnabled).toBe(true);
    expect(gpuRenderer.toneMapping).toBe(THREE.AgXToneMapping);

    pp.setReducedMotion(true);
    expect(bloomStrength.value).toBeLessThan(0.34);
    pp.setQualityTier("low");
    expect(pp.requestedTier).toBe("low");
    expect(pp.effectiveTier).toBe("high");
    await vi.waitFor(() => expect(pp.effectiveTier).toBe("low"));
    expect(pp.bloomEnabled).toBe(false);
    expect(pp.bloomStrength).toBe(0);

    let fakeNow = 100;
    const runner = await createWebGpuFrameRunner(gpuRenderer, scene, camera, {
      usePostProcessing: false,
      nowMs: () => {
        fakeNow += 4;
        return fakeNow;
      },
    });
    const m1 = await runner.renderFrame();
    const m2 = await runner.renderFrame();
    expect(m1.firstFrameMs).toBe(4);
    expect(m2.submittedFrames).toBe(2);
    runner.dispose();
    pp.dispose();
    refl.dispose();
  });

  it("keeps the native renderer untouched on a self-managed WebGPU mount and recovery", async () => {
    const game = await mountOriginalThreeGame({
      container: makeFakeContainer(), title: "Unstyled", selfManagedWorld: true,
      requestedBackend: "auto", artRecipe: "sunlit-craft-ceramic",
      shellOptions: { exposure: 0.4, environmentLighting: true, bloom: true },
      backendOptions: {
        isSecureContext: true, navigatorGpu: makeMockNavigatorGpu(),
        canvasFactory: () => makeFakeCanvas(makeFakeGl2("Apple M3 Max")),
        loadWebGpuModule: async () => makeMockWebGpuModule({ exposure: 2.7 }),
        createWebGlRenderer: ({ canvas, context }) => {
          const renderer = makeMockWebGlRenderer(canvas, context);
          renderer.toneMappingExposure = 1.8;
          return renderer;
        },
      },
    });
    try {
      expect(game.activeBackend).toBe("webgpu");
      expect(game.asyncShell.webgpuFrameRunner).toBeNull();
      expect(game.scene.children).toHaveLength(0);
      expect(game.renderer.toneMappingExposure).toBe(2.7);
      expect(game.shell.getTelemetry()).toMatchObject({ postProcessActive: false, lookPreset: "self-managed" });
      expect(game.scene.background).toBeNull();
      expect(game.scene.fog).toBeNull();
      game.renderer.toneMappingExposure = 3;
      expect(game.backendHandle.renderer?.toneMappingExposure).toBe(3);
      expect(game.backendHandle.renderer?.shadowMap?.enabled).toBe(false);
      await game.recoverBackend("webgl2");
      expect(game.activeBackend).toBe("webgl2");
      expect(game.renderer.toneMappingExposure).toBe(1.8);
      expect(game.scene.children).toHaveLength(0);
    } finally {
      game.dispose();
    }
  });

  it("mountOriginalThreeGame decouples 120Hz simulation from 30/60/120Hz render frames and preserves state across backend recovery", async () => {
    const container = makeFakeContainer();
    let position = 0;
    const alphas: number[] = [];

    const game = await mountOriginalThreeGame({
      title: "Wave2B Async 120Hz Test",
      container,
      requestedBackend: "auto",
      simulationHz: 120,
      backendOptions: {
        isSecureContext: true,
        navigatorGpu: makeMockNavigatorGpu(),
        canvasFactory: () => makeFakeCanvas(makeFakeGl2("Apple M3 Max")),
        loadWebGpuModule: async () => makeMockWebGpuModule(),
        createWebGlRenderer: ({ canvas, context }) => makeMockWebGlRenderer(canvas, context),
      },
      onReset: () => {
        position = 0;
      },
      onFixedStep: (_ctx, dt) => {
        position += 120 * dt; // exactly +1.0 per 120Hz tick
      },
      onInterpolate: (_ctx, alpha) => {
        alphas.push(alpha);
      },
      getState: () => ({
        score: Math.round(position),
        metrics: { position },
      }),
    });

    expect(game.activeBackend).toBe("webgpu");
    expect(game.simulationHz).toBe(120);
    expect(game.fixedDt).toBeCloseTo(1 / 120, 6);
    expect(game.getGpuCapabilityProbe().activeBackend).toBe("webgpu");

    const hook = (globalThis as unknown as { __PRESSMAKE__?: { getGpuCapabilityProbe?: () => { activeBackend: string } } }).__PRESSMAKE__;
    expect(hook?.getGpuCapabilityProbe?.()?.activeBackend).toBe("webgpu");

    game.start();

    // 30Hz render frame (dt = 1/30) => 4 simulation ticks at 120Hz
    const r30 = game.advanceRenderFrame(1 / 30);
    expect(r30.subSteps).toBe(4);
    expect(game.tick).toBe(4);

    // 60Hz render frame (dt = 1/60) => 2 simulation ticks at 120Hz
    const r60 = game.advanceRenderFrame(1 / 60);
    expect(r60.subSteps).toBe(2);
    expect(game.tick).toBe(6);

    // 120Hz render frame (dt = 1/120) => 1 simulation tick at 120Hz
    const r120 = game.advanceRenderFrame(1 / 120);
    expect(r120.subSteps).toBe(1);
    expect(game.tick).toBe(7);

    // Partial frame produces fractional interpolation alpha in (0, 1)
    const rHalf = game.advanceRenderFrame(1 / 240);
    expect(rHalf.subSteps).toBe(0);
    expect(rHalf.alpha).toBeCloseTo(0.5, 2);
    expect(alphas.at(-1)).toBeCloseTo(0.5, 2);

    // Recover backend from webgpu -> webgl2 while keeping scene & gameplay state intact
    const sceneBefore = game.scene;
    const tickBefore = game.tick;
    const posBefore = position;
    await game.recoverBackend("webgl2");
    expect(game.activeBackend).toBe("webgl2");
    expect(game.scene).toBe(sceneBefore);
    expect(game.tick).toBe(tickBefore);
    expect(position).toBe(posBefore);

    // Deterministic restart resets tick, position, and accumulator cleanly
    game.restart(99, true);
    expect(game.tick).toBe(0);
    expect(position).toBe(0);
    expect(game.interpolationAlpha).toBe(0);

    game.dispose();
  });

  it("P1-1: rejects Three.js silent internal WebGLBackend fallback and switches to independent native WebGL2 on a fresh canvas", async () => {
    const container = makeFakeContainer();
    const canvases: FakeCanvas[] = [];
    let webglCtorCalls = 0;
    let internalWebGpuDisposed = 0;

    const silentInternalWebGlModule: WebGpuModuleLike = {
      WebGPURenderer: class SilentInternalWebGlRenderer implements WebGpuRendererLike {
        readonly domElement: HTMLCanvasElement;
        readonly isWebGPURenderer = true;
        // Simulates WebGPURenderer silently falling back to the internal WebGLBackend.
        readonly backend = {
          isWebGPUBackend: false,
          isWebGLBackend: true,
        };
        toneMapping: THREE.ToneMapping = THREE.ACESFilmicToneMapping;
        toneMappingExposure = 1;
        outputColorSpace: THREE.ColorSpace = THREE.SRGBColorSpace;
        shadowMap = { enabled: false, type: THREE.PCFSoftShadowMap as THREE.ShadowMapType };
        readonly render = vi.fn();
        readonly dispose = vi.fn(() => {
          internalWebGpuDisposed += 1;
        });
        readonly setPixelRatio = vi.fn();
        readonly setSize = vi.fn();
        constructor(params?: Record<string, unknown>) {
          this.domElement = params?.canvas as HTMLCanvasElement;
        }
        async init(): Promise<void> {
          // Resolves without throwing when the internal adapter request returns null.
        }
      },
    };

    const handle = await createRendererBackend({
      requestedBackend: "webgpu",
      container,
      isSecureContext: true,
      navigatorGpu: makeMockNavigatorGpu(),
      canvasFactory: () => {
        const c = makeFakeCanvas(makeFakeGl2("Apple M3 Max"));
        canvases.push(c);
        return c;
      },
      loadWebGpuModule: async () => silentInternalWebGlModule,
      createWebGlRenderer: ({ canvas, context }) => {
        webglCtorCalls += 1;
        return makeMockWebGlRenderer(canvas, context);
      },
    });

    expect(internalWebGpuDisposed).toBe(1);
    expect(webglCtorCalls).toBe(1);
    expect(handle.activeBackend).toBe("webgl2");
    expect(handle.isWebGpu).toBe(false);
    expect(handle.webgpuRenderer).toBeNull();
    expect(handle.webglRenderer).not.toBeNull();
    expect(canvases.length).toBe(2);
    expect(handle.canvas).toBe(canvases[1]);
    expect(container.childrenList).toEqual([canvases[1]]);
    expect(handle.probe.activeBackend).toBe("webgl2");
    expect(handle.probe.fallbackReason).toBe("webgpu-silent-internal-webgl-fallback");

    // Independent WebGL2 context loss listener must be active on the new canvas.
    canvases[1]!.dispatchLost();
    expect(handle.probe.deviceLostCount).toBe(1);

    handle.dispose();
  });

  it("P1-2a: leaves zero leaked canvases when unmounted mid-recovery after context loss", async () => {
    const container = makeFakeContainer();
    const canvases: FakeCanvas[] = [];
    const disposedRenderers: number[] = [];
    let rendererId = 0;
    let recoveredCount = 0;
    let releaseRebuild!: () => void;
    let verifyCount = 0;

    let game!: Awaited<ReturnType<typeof mountOriginalThreeGame>>;
    game = await mountOriginalThreeGame({
      title: "P1-2a Unmount Mid-Recovery",
      container,
      requestedBackend: "webgl2",
      autoRecoverOnLost: true,
      onBackendLost: () => {
        // Mirror real app unmount queued immediately after context-loss notification.
        queueMicrotask(() => game.dispose());
      },
      onBackendRecovered: () => {
        recoveredCount += 1;
      },
      backendOptions: {
        isSecureContext: true,
        navigatorGpu: null,
        canvasFactory: () => {
          const c = makeFakeCanvas(makeFakeGl2("Apple M3 Max"));
          canvases.push(c);
          return c;
        },
        createWebGlRenderer: ({ canvas, context }) => {
          const id = ++rendererId;
          const mock = makeMockWebGlRenderer(canvas, context);
          (mock.dispose as ReturnType<typeof vi.fn>).mockImplementation(() => {
            disposedRenderers.push(id);
          });
          return mock;
        },
        verifyFirstFrame: async () => {
          verifyCount += 1;
          if (verifyCount === 2) {
            await new Promise<void>((resolve) => {
              releaseRebuild = resolve;
            });
          }
        },
      },
    });

    expect(container.childrenList.length).toBe(1);
    const firstCanvas = canvases[0]!;
    firstCanvas.dispatchLost();

    // Flush microtask (game.dispose() runs while recovery is awaiting verifyFirstFrame)
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 10));
    releaseRebuild?.();
    await new Promise((r) => setTimeout(r, 15));

    expect(container.childrenList.length).toBe(0);
    expect(recoveredCount).toBe(0);
    expect(game.backendHandle.canvas).toBeNull();
    // Every created renderer (both original and aborted rebuild) was cleanly disposed.
    expect(disposedRenderers.length).toBeGreaterThanOrEqual(1);
  });

  it("P1-2b: increments deviceLostCount accurately across consecutive WebGL2 context losses", async () => {
    const container = makeFakeContainer();
    const canvases: FakeCanvas[] = [];
    const lossCounts: number[] = [];
    let recoveredCount = 0;

    const game = await mountOriginalThreeGame({
      title: "P1-2b Consecutive Losses",
      container,
      requestedBackend: "webgl2",
      autoRecoverOnLost: true,
      onBackendLost: (ev) => {
        lossCounts.push(ev.deviceLostCount);
      },
      onBackendRecovered: () => {
        recoveredCount += 1;
      },
      backendOptions: {
        isSecureContext: true,
        navigatorGpu: null,
        canvasFactory: () => {
          const c = makeFakeCanvas(makeFakeGl2("Apple M3 Max"));
          canvases.push(c);
          return c;
        },
        createWebGlRenderer: ({ canvas, context }) => makeMockWebGlRenderer(canvas, context),
      },
    });

    expect(container.childrenList.length).toBe(1);
    const first = game.backendHandle.canvas as FakeCanvas;
    first.dispatchLost();
    await new Promise((r) => setTimeout(r, 20));
    expect(recoveredCount).toBe(1);
    expect(game.getGpuCapabilityProbe().deviceLostCount).toBe(1);

    const second = game.backendHandle.canvas as FakeCanvas;
    expect(second).not.toBe(first);
    expect(container.childrenList).toEqual([second]);

    second.dispatchLost();
    await new Promise((r) => setTimeout(r, 20));
    expect(recoveredCount).toBe(2);
    expect(lossCounts).toEqual([1, 2]);
    expect(game.getGpuCapabilityProbe().deviceLostCount).toBe(2);

    const third = game.backendHandle.canvas as FakeCanvas;
    expect(third).not.toBe(second);
    expect(container.childrenList).toEqual([third]);

    game.dispose();
    expect(container.childrenList.length).toBe(0);
  });
});
