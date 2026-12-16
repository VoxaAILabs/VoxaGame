import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWebGlGlbViewer } from "./glb-webgl.js";

const render = vi.hoisted(() => vi.fn<(scene: THREE.Scene) => void>());

vi.mock("three", async (importOriginal) => {
  const three = await importOriginal<typeof THREE>();
  return {
    ...three,
    WebGLRenderer: class {
      getContext() { return { isContextLost: () => false }; }
      compile() {}
      setPixelRatio() {}
      setSize() {}
      dispose() {}
      forceContextLoss() {}
      render = render;
    },
  };
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  render.mockClear();
});

function setup() {
  vi.stubGlobal("window", new EventTarget());
  const canvas = Object.assign(new EventTarget(), {
    style: {},
    classList: { contains: () => false },
    getRootNode: () => window,
  }) as unknown as HTMLCanvasElement;
  const targets: THREE.WebGLRenderTarget[] = [];
  const allocate = () => {
    const target = new THREE.WebGLRenderTarget();
    vi.spyOn(target, "dispose");
    targets.push(target);
    return target;
  };
  const generator = THREE.PMREMGenerator.prototype;
  const rooms = vi.spyOn(generator, "fromScene").mockImplementation(allocate);
  const panels = vi.spyOn(generator, "fromEquirectangular").mockImplementation((texture) => {
    vi.spyOn(texture, "dispose");
    return allocate();
  });
  const cleanup = vi.spyOn(generator, "dispose");
  const disposeRoom = vi.spyOn(RoomEnvironment.prototype, "dispose");
  const onError = vi.fn();
  const viewer = createWebGlGlbViewer(canvas, { onError });
  return { viewer, canvas, targets, rooms, panels, cleanup, disposeRoom, onError };
}

describe("workbench GLB environment switching", () => {
  it("uses the original room by default and releases each environment once across repeated A/B switches", () => {
    const { viewer, targets, rooms, panels, cleanup, disposeRoom } = setup();
    expect(viewer.getLightingPreset()).toBe("studio");
    expect(rooms).toHaveBeenCalledWith(expect.any(RoomEnvironment), 0.04);
    expect(panels).not.toHaveBeenCalled();
    viewer.setLightingPreset("warm");
    viewer.setLightingPreset("neutral");
    viewer.setLightingPreset("studio");
    expect(rooms).toHaveBeenCalledOnce();
    const scene = render.mock.calls.at(-1)![0];
    expect(scene.environment).toBe(targets[0]!.texture);
    const baseline = scene.environmentIntensity;
    const background = scene.background;

    for (let i = 0; i < 3; i++) {
      const previous = targets.at(-1)!;
      const before = render.mock.calls.length;
      viewer.setLightingPreset("studio-softbox");
      expect(render).toHaveBeenCalledTimes(before + 1);
      expect(viewer.getLightingPreset()).toBe("studio-softbox");
      expect(viewer.isLoopRunning?.()).toBe(false);
      expect(previous.dispose).toHaveBeenCalledOnce();
      const source = panels.mock.calls[i]![0];
      expect(source).toBeInstanceOf(THREE.DataTexture);
      expect(source.dispose).toHaveBeenCalledOnce();
      const softbox = targets.at(-1)!;
      expect(scene.environment).toBe(softbox.texture);
      expect(scene.environmentIntensity).toBe(baseline);
      expect(scene.background).toEqual(background);
      viewer.setLightingPreset("studio-softbox");
      expect(panels).toHaveBeenCalledTimes(i + 1);
      expect(softbox.dispose).not.toHaveBeenCalled();
      viewer.setLightingPreset("studio");
      expect(softbox.dispose).toHaveBeenCalledOnce();
      expect(scene.environment).toBe(targets.at(-1)!.texture);
      expect(viewer.getLightingPreset()).toBe("studio");
    }

    viewer.dispose();
    viewer.dispose();
    viewer.setLightingPreset("studio-softbox");
    expect(scene.environment).toBeNull();
    expect(targets).toHaveLength(7);
    expect(disposeRoom).toHaveBeenCalledTimes(4);
    expect(cleanup).toHaveBeenCalledTimes(targets.length);
    for (const target of targets) expect(target.dispose).toHaveBeenCalledOnce();
  });

  it("keeps the softbox alive if the room cannot be rebuilt and releases it on teardown", () => {
    const { viewer, rooms, targets, onError } = setup();
    viewer.setLightingPreset("studio-softbox");
    const active = targets.at(-1)!;
    rooms.mockImplementationOnce(() => { throw new Error("room unavailable"); });
    viewer.setLightingPreset("warm");
    expect(onError).toHaveBeenCalledOnce();
    expect(viewer.getLightingPreset()).toBe("studio-softbox");
    expect(render.mock.calls.at(-1)![0].environment).toBe(active.texture);
    expect(active.dispose).not.toHaveBeenCalled();
    viewer.dispose();
    expect(active.dispose).toHaveBeenCalledOnce();
  });

  it("retains a usable raw panorama on PMREM failure and releases it after context loss", () => {
    const { viewer, canvas, targets, panels } = setup();
    panels.mockImplementationOnce(() => { throw new Error("PMREM unavailable"); });
    viewer.setLightingPreset("studio-softbox");
    const source = panels.mock.calls[0]![0];
    const release = vi.spyOn(source, "dispose");
    expect(render.mock.calls.at(-1)![0].environment).toBe(source);
    expect(targets[0]!.dispose).toHaveBeenCalledOnce();
    canvas.dispatchEvent(new Event("webglcontextlost"));
    viewer.setLightingPreset("studio");
    expect(targets).toHaveLength(1);
    viewer.dispose();
    expect(release).toHaveBeenCalledOnce();
  });
});
