import { afterEach, describe, expect, it, vi } from "vitest";
import { createManagedLifecycleResources } from "@pressmake/game-sdk/voxa-play";
import config from "../templates/pixel-dash/src/config.json";
import { PixelDashScene } from "../templates/pixel-dash/src/game/phaserScene.js";
import { PixelDashSim, type DashTuningValues } from "../templates/pixel-dash/src/game/sim.js";

vi.mock("phaser", () => ({ default: { Scene: class {} } }));
afterEach(() => vi.unstubAllGlobals());

function fixture() {
  const sim = new PixelDashSim(config.values as DashTuningValues, 42);
  const input = { left: false, right: true, jump: false, dash: false };
  const scene = new PixelDashScene(sim, () => input, () => {}, {
    heroUrl: "base.png", heroDashUrl: "dash.png", skylineUrl: "sky.webp",
    heroRunUrls: ["custom-run.png"],
  });
  return { sim, scene, input };
}

describe("Pixel Dash progressive presentation", () => {
  it("limits preload to the six core textures", () => {
    const { scene } = fixture();
    const image = vi.fn();
    Object.assign(scene, { load: { image } });
    scene.preload();
    expect(image.mock.calls.map(([key]) => key)).toEqual([
      "hero-fox", "dash-crystal", "jump-pad", "jump-pad-compressed", "jump-pad-extended", "neon-portal",
    ]);
    expect(image).toHaveBeenCalledWith("hero-fox", "base.png");
  });

  it("adopts custom paths only on resume and cleans pending, staged and adopted images", async () => {
    const { scene, sim } = fixture();
    const images: Frame[] = [];
    class Frame {
      src = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      removeAttribute = vi.fn();
      constructor() { images.push(this); }
    }
    vi.stubGlobal("Image", Frame);
    const textures = new Map<string, Frame>();
    const tile = { setOrigin: vi.fn().mockReturnThis(), setDepth: vi.fn().mockReturnThis(), setScrollFactor: vi.fn().mockReturnThis() };
    const tileSprite = vi.fn(() => tile);
    Object.assign(scene, {
      sceneReady: true,
      textures: {
        exists: (key: string) => textures.has(key),
        get: (key: string) => ({ getSourceImage: () => textures.get(key) }),
        addImage: (key: string, image: Frame) => textures.set(key, image),
        remove: (key: string) => textures.delete(key),
      },
      add: { tileSprite }, cameras: { main: { width: 390, height: 844 } },
    });
    const resources = createManagedLifecycleResources();
    const state = structuredClone(sim.state);
    scene.setExternalPaused(true);
    scene.loadEnhancements(resources);
    scene.loadEnhancements(resources);
    expect(images).toHaveLength(11);
    const frame = (path: string) => images.find(image => image.src === path)!;
    frame("sky.webp").onload!();
    frame("custom-run.png").onload!();
    frame("dash.png").onerror!();
    await Promise.resolve();
    expect(textures.size).toBe(0);
    expect(tileSprite).not.toHaveBeenCalled();
    scene.setExternalPaused(false);
    expect(tileSprite).toHaveBeenCalledWith(0, 0, 390, 844, "skyline-bg");
    expect(textures.get("hero-fox-run-0")).toBe(frame("custom-run.png"));
    expect(textures.has("hero-fox-dash")).toBe(false);
    scene.setExternalPaused(true);
    frame("./assets/hero-fox-fall.png").onload!();
    await Promise.resolve();
    expect(textures.size).toBe(2);
    resources.disposeAll();
    scene.setExternalPaused(false);
    resources.disposeAll();
    expect(sim.state).toEqual(state);
    expect(textures.size).toBe(0);
    for (const image of images) {
      expect(image.onload).toBeNull();
      expect(image.onerror).toBeNull();
      expect(image.removeAttribute).toHaveBeenCalledExactlyOnceWith("src");
    }
  });

  it("discards a previous round's 15 ms remainder before an identical 2 ms delta", () => {
    const { scene, sim, input } = fixture();
    const sample = () => [sim.state.tick, sim.state.player.x];
    for (const remainder of [0, 15]) {
      scene.handleJuiceEvents(sim.restart(42, true));
      scene.update(0, remainder);
      scene.handleJuiceEvents(sim.restart(42, true));
      scene.update(0, 2);
      expect(sample()).toEqual([0, 90]);
      scene.update(0, 15);
      const reference = fixture().sim;
      reference.restart(42, true);
      reference.step(input);
      expect(sample()).toEqual([1, reference.state.player.x]);
    }
  });
});
