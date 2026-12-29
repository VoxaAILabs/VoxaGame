import * as THREE from "three";
import type { NodeFrame } from "three/webgpu";
import { describe, expect, it, vi } from "vitest";
import type { WebGpuRendererLike } from "./renderer-backend.js";
import {
  createWebGpuFrameRunner, type WebGpuPostProcessingOptions, type WebGpuQualityTier,
} from "./render-webgpu.js";

const tiers = ["high", "medium", "low"] as const;
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
}

// Record the dependencies of the output actually submitted by renderAsync.
async function mount(tier: WebGpuQualityTier, options: WebGpuPostProcessingOptions = {}) {
  const renderer = { render: vi.fn() } as unknown as WebGpuRendererLike;
  const camera = new THREE.PerspectiveCamera();
  const resources: { kind: string; dispose: ReturnType<typeof vi.fn> }[] = [];
  function track(kind: string) {
    const dispose = vi.fn();
    resources.push({ kind, dispose });
    return dispose;
  }
  const live = () => resources.filter((r) => !r.dispose.mock.calls.length).map((r) => r.kind);
  const control = {
    renderGate: Promise.resolve(),
    loadSsr: async () => {},
    loadBloom: async () => {},
    failBloom: false,
    supportsMrt: true,
  };
  let rendered: unknown;
  let pass: { mrt?: unknown } = {};
  class Post {
    readonly pass = pass = {};
    outputNode: unknown;
    dispose = track("post");
    render() { rendered = JSON.parse(JSON.stringify({ output: this.outputNode, ...this.pass })); }
    async renderAsync() {
      this.render();
      await control.renderGate;
    }
  }
  const runner = await createWebGpuFrameRunner(renderer, new THREE.Scene(), camera, {
    qualityTier: tier, enableSsr: true,
    webgpuModule: { PostProcessing: Post },
    tslModule: {
      pass: () => {
        const owner = pass;
        return {
          getTextureNode: (name) => name,
          ...(control.supportsMrt ? { setMRT: (mrt: unknown) => { owner.mrt = mrt; } } : {}),
          dispose: track("scene"),
        };
      },
      output: "color", normalView: "view", metalness: "metal",
      mrt: (map) => map,
      mix: (...mix) => ({ mix }),
      add: (...add) => ({ add }),
    },
    loadSsr: async () => {
      await control.loadSsr();
      return { ssr: (...args) => ({
        inputs: args.slice(0, 5), camera: args[5] === camera, a: "alpha", dispose: track("ssr"),
      }) };
    },
    loadBloom: async () => {
      await control.loadBloom();
      return { bloom: (source, value) => {
        if (control.failBloom) throw new Error("Bloom init failed");
        return { source, strength: { value }, dispose: track("bloom") };
      } };
    },
    ...options,
  });
  const post = runner.postProcessing!;
  async function frame() {
    const metrics = await runner.renderFrame();
    return {
      rendered, live: live(), tier: metrics.effectiveTier, requested: metrics.requestedTier,
      error: metrics.qualityError, bloom: post.bloomEnabled, strength: post.bloomStrength, ssr: post.ssrEnabled,
    };
  }
  function dispose() {
    runner.dispose();
    expect(live()).toEqual([]);
    for (const resource of resources) expect(resource.dispose).toHaveBeenCalledTimes(1);
  }
  return { runner, post, frame, renderer, control, resources, live, dispose };
}

async function cold(tier: WebGpuQualityTier, options?: WebGpuPostProcessingOptions) {
  const instance = await mount(tier, options);
  const snapshot = await instance.frame();
  instance.dispose();
  return snapshot;
}

describe("WebGPU quality graph parity", () => {
  it.each(tiers.flatMap((from) => tiers.map((to) => [from, to] as const)))("%s to %s", async (from, to) => {
    const instance = await mount(from);
    await instance.frame();
    expect(instance.runner.setQualityTier(to)).toBeUndefined();
    await tick();
    const actual = await instance.frame();
    expect(actual).toEqual(await cold(to));
    expect(actual.error).toBeNull();
    expect(actual.tier).toBe(to);
    const color = to === "high" ? {
      mix: ["output", { inputs: ["output", "depth", "normal", "metalness", null], camera: true, a: "alpha" }, "alpha"],
    } : "output";
    expect(actual.rendered).toEqual({
      ...(to === "high" ? { mrt: { output: "color", normal: "view", metalness: "metal" } } : {}),
      output: to === "low" ? color : { add: [color, { source: color, strength: { value: to === "high" ? 0.21 : 0.1512 } }] },
    });
    expect(actual.ssr).toBe(to === "high");
    expect(actual.bloom).toBe(to !== "low");
    instance.dispose();
  });

  it.each([
    ["high", "low", "high"], ["low", "high", "low"], ["high", "medium", "low", "high"],
  ] as const)("keeps cold dependencies through a round trip from %s", async (from, ...rest) => {
    const instance = await mount(from);
    for (const tier of rest) {
      instance.runner.setQualityTier(tier);
      await tick();
      expect(await instance.frame()).toEqual(await cold(tier));
    }
    instance.dispose();
  });

  it("updates only the live uniform when SSR is off, including reduced motion", async () => {
    const instance = await mount("high", { enableSsr: false });
    instance.runner.setQualityTier("medium");
    instance.runner.setReducedMotion(true);
    expect(instance.post.effectiveTier).toBe("medium");
    expect(instance.post.bloomStrength).toBe(0.0832);
    expect(await instance.frame()).toEqual(await cold("medium", { enableSsr: false, reducedMotion: true }));
    expect(instance.resources).toHaveLength(3);
    instance.dispose();
  });

  it("uses the latest reduced motion and exposure during structural preparation", async () => {
    const instance = await mount("low");
    instance.runner.setQualityTier("high");
    instance.post.setExposure(2);
    instance.runner.setReducedMotion(true);
    await tick();
    expect(await instance.frame()).toEqual(await cold("high", { reducedMotion: true }));
    expect(instance.renderer.toneMappingExposure).toBe(2);
    instance.dispose();
  });

  it.each([true, false])("honors disabled Bloom with SSR set to %s", async (enableSsr) => {
    const instance = await mount("low", { bloom: false, enableSsr });
    instance.runner.setQualityTier("high");
    await tick();
    expect(await instance.frame()).toEqual(await cold("high", { bloom: false, enableSsr }));
    expect(instance.live()).toEqual(enableSsr ? ["post", "scene", "ssr"] : ["post", "scene"]);
    if (!enableSsr) expect(instance.resources).toHaveLength(2);
    instance.dispose();
  });

  it("isolates r180 MRT keys only during the scene pass and restores the renderer on failure", async () => {
    const mrt = {};
    let target: unknown = mrt;
    const nodes = Object.create({ getCacheKey: () => 123 });
    const frame = { renderer: { _nodes: nodes, getMRT: () => target } } as unknown as NodeFrame;
    const keys: number[] = [];
    const pass = {
      setMRT: vi.fn(),
      getTextureNode: (name = "output") => name,
      updateBefore(_frame: NodeFrame) {
        keys.push(nodes.getCacheKey());
        target = null;
        keys.push(nodes.getCacheKey());
        throw new Error("scene render failed");
      },
    };
    const instance = await mount("high", {
      bloom: false,
      tslModule: {
        pass: () => pass, mrt: () => mrt, output: "color", normalView: "view", metalness: "metal",
        mix: (...inputs) => inputs,
      },
    });
    expect(pass.setMRT).toHaveBeenCalledWith(mrt);
    expect(() => pass.updateBefore(frame)).toThrow("scene render failed");
    expect(keys[0]).not.toBe(123);
    expect(keys[1]).toBe(123);
    expect(Object.hasOwn(nodes, "getCacheKey")).toBe(false);
    expect(nodes.getCacheKey()).toBe(123);
    instance.dispose();
  });
});

describe("WebGPU asynchronous preparation", () => {
  it("reports a failed cold start and supports recovery while rendering directly", async () => {
    const instance = await mount("high", {
      loadSsr: () => { throw new Error("SSR unavailable"); },
      loadBloom: async () => { throw new Error("Bloom unavailable"); },
    });
    expect(instance.runner.getMetrics()).toMatchObject({
      requestedTier: "high", effectiveTier: null, postProcessingActive: false, qualityError: expect.any(String),
    });
    await instance.runner.renderFrame();
    expect(instance.renderer.render).toHaveBeenCalledOnce();
    instance.runner.setQualityTier("low");
    await tick();
    expect(await instance.frame()).toEqual(await cold("low"));
    instance.dispose();
  });

  it.each(["SSR import", "Bloom import", "Bloom init", "MRT support"])("keeps the old graph on %s failure", async (failure) => {
    const instance = await mount("low");
    const previous = await instance.frame();
    const { runner, control } = instance;
    const reject = async () => { throw new Error(failure); };
    if (failure === "SSR import") control.loadSsr = reject;
    if (failure === "Bloom import") control.loadBloom = reject;
    if (failure === "Bloom init") control.failBloom = true;
    if (failure === "MRT support") control.supportsMrt = false;
    runner.setQualityTier("high");
    await tick();
    expect(runner.getMetrics()).toMatchObject({
      requestedTier: "high", effectiveTier: "low", qualityTier: "low", qualityError: expect.stringContaining(failure),
    });
    expect((await instance.frame()).rendered).toEqual(previous.rendered);
    expect(instance.live()).toEqual(["post", "scene"]);
    control.loadSsr = control.loadBloom = async () => {};
    control.failBloom = false;
    control.supportsMrt = true;
    runner.setQualityTier("high");
    await tick();
    expect(await instance.frame()).toEqual(await cold("high"));
    instance.dispose();
  });

  it("renders while importing, then swaps only after the last old frame completes", async () => {
    const instance = await mount("low");
    const loading = gate();
    const rendering = gate();
    instance.control.loadSsr = () => loading.promise;
    instance.runner.setQualityTier("high");
    expect(await instance.frame()).toMatchObject({ tier: "low", requested: "high", rendered: { output: "output" } });
    instance.control.renderGate = rendering.promise;
    const pending = instance.runner.renderFrame();
    loading.release();
    await tick();
    expect(instance.live()).toEqual(["post", "scene", "post", "scene", "ssr", "bloom"]);
    expect(instance.post.effectiveTier).toBe("low");
    rendering.release();
    await pending;
    expect(await instance.frame()).toEqual(await cold("high"));
    instance.dispose();
  });

  it.each([true, false])("ignores a stale bounced request even when it rejects = %s", async (reject) => {
    const instance = await mount("low");
    const loading = gate();
    instance.control.loadSsr = async () => {
      await loading.promise;
      if (reject) throw new Error("stale");
    };
    instance.runner.setQualityTier("high");
    instance.runner.setQualityTier("low");
    instance.control.loadSsr = async () => {};
    instance.runner.setQualityTier("high");
    await tick();
    instance.post.setExposure(3);
    loading.release();
    await tick();
    expect(instance.renderer.toneMappingExposure).toBe(3);
    expect(instance.resources).toHaveLength(6);
    expect(await instance.frame()).toEqual(await cold("high"));
    instance.dispose();
  });

  it("discards a prepared graph when a request reverses mid-frame", async () => {
    const instance = await mount("high");
    const rendering = gate();
    instance.control.renderGate = rendering.promise;
    const pending = instance.runner.renderFrame();
    instance.runner.setQualityTier("low");
    await tick();
    instance.runner.setQualityTier("high");
    rendering.release();
    await pending;
    expect(await instance.frame()).toEqual(await cold("high"));
    instance.dispose();
  });

  it("releases a staged graph on dispose and defers the live one until its frame ends", async () => {
    const instance = await mount("low");
    const rendering = gate();
    instance.control.renderGate = rendering.promise;
    const pending = instance.runner.renderFrame();
    instance.runner.setQualityTier("high");
    await tick();
    expect(instance.live()).toHaveLength(6);
    instance.runner.dispose();
    expect(instance.live()).toEqual(["post", "scene"]);
    rendering.release();
    expect((await pending).submittedFrames).toBe(0);
    instance.dispose();
  });

  it.each([true, false])("disposes mid-import safely even when it rejects = %s", async (reject) => {
    const instance = await mount("low");
    const loading = gate();
    instance.control.loadBloom = async () => {
      await loading.promise;
      if (reject) throw new Error("after disposal");
    };
    instance.runner.setQualityTier("high");
    instance.dispose();
    instance.renderer.toneMappingExposure = 4;
    loading.release();
    await tick();
    expect(instance.resources).toHaveLength(2);
    expect(instance.post).toMatchObject({ active: false, effectiveTier: null, qualityError: null });
    expect(instance.renderer.toneMappingExposure).toBe(4);
    instance.dispose();
  });
});
