import { Camera, RenderTarget, Scene } from "three";
import { expect, it, vi } from "vitest";
import { getActiveSceneProbe, registerSceneProbe, renderSceneFrame, unregisterSceneProbe } from "./scene-probe.js";

it("registers a canvas without opening a context and closes failed async draws", async () => {
  const canvas = { getContext: vi.fn() } as unknown as HTMLCanvasElement;
  const scene = new Scene(), camera = new Camera();
  const canvasProbe = registerSceneProbe({ canvas, scene, camera });
  const end = vi.fn();
  const begin = vi.fn(() => end);
  vi.stubGlobal("__pmBeginSceneRender", begin);
  try {
    expect(canvasProbe.renderer.domElement).toBe(canvas);
    expect(canvas.getContext).not.toHaveBeenCalled();
    expect(canvasProbe.createAuditRenderTarget).toBeUndefined();
    const target = (w: number, h: number) => new RenderTarget(w, h);
    const renderer = { domElement: canvas, isWebGPURenderer: true };
    const gpu = registerSceneProbe({ renderer, scene, camera, createAuditRenderTarget: target });
    try {
      expect(gpu.renderer).toBe(renderer);
      expect(gpu.createAuditRenderTarget).toBe(target);
      await expect(renderSceneFrame(gpu, async () => { throw new Error("draw failed"); })).rejects.toThrow("draw failed");
      expect(begin).toHaveBeenCalledWith(renderer, scene, camera);
      expect(end).toHaveBeenCalledTimes(1);
    } finally {
      unregisterSceneProbe(gpu);
    }
    expect(getActiveSceneProbe()).toBe(canvasProbe);
  } finally {
    unregisterSceneProbe(canvasProbe);
    vi.unstubAllGlobals();
  }
  expect(getActiveSceneProbe()).toBeNull();
});

it("follows a custom camera, exposes only attached hooks and unwinds nested owners", async () => {
  const { observeSelfManagedWorld } = await import("./scene-probe.js");
  const prior = { prior: true };
  vi.stubGlobal("__PRESSMAKE__", prior);
  let camera = new Camera();
  const pickAtNormalized = vi.fn(() => null);
  const input = { canvas: {} as HTMLCanvasElement, scene: new Scene(), get camera() { return camera; }, hooks: { pickAtNormalized } };
  const a = observeSelfManagedWorld(input);
  const b = observeSelfManagedWorld(input);
  try {
    camera = new Camera();
    const hook = Reflect.get(globalThis, "__PRESSMAKE__");
    expect(hook).toEqual({ schemaVersion: 1, pickAtNormalized });
    const draw = vi.fn();
    await b.draw(draw);
    expect(draw).toHaveBeenCalledOnce();
    expect(getActiveSceneProbe()?.camera).toBe(camera);
    a.dispose();
    b.dispose();
    expect(Reflect.get(globalThis, "__PRESSMAKE__")).toBe(prior);
  } finally { a.dispose(); b.dispose(); vi.unstubAllGlobals(); }
});
