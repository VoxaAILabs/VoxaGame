import { afterEach, describe, expect, it, vi } from "vitest";
import { SingleStageController } from "../stage-controller.js";
import type { PreviewSessionInfo, StageProjectionSnapshot } from "../types.js";
import { createViewportProjectionSync } from "./viewport-projection.js";

function harness() {
  let now = 0, nextId = 0;
  const frames = new Map<number, FrameRequestCallback>();
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("window", {
    requestAnimationFrame(cb: FrameRequestCallback) {
      frames.set(++nextId, cb);
      return nextId;
    },
    cancelAnimationFrame(id: number) { frames.delete(id); },
  });
  function advance(ms: number) {
    for (let i = 0; i < ms; i += 16) {
      now += 16;
      const queued = [...frames.values()];
      frames.clear();
      queued.forEach(cb => cb(now));
    }
  }

  const stage = new SingleStageController();
  const preview = { projectSessionId: "active" } as PreviewSessionInfo;
  const current = vi.spyOn(stage, "getCurrentPreview").mockReturnValue(preview);
  const connected = vi.spyOn(stage, "getBridgeMode").mockReturnValue("connected");
  const generation = vi.spyOn(stage, "getMountGeneration").mockReturnValue(1);
  const request = vi.spyOn(stage.bridge, "requestProjection").mockResolvedValue();
  const canRefresh = vi.fn(() => true);
  const sync = createViewportProjectionSync(stage, canRefresh);
  let last: StageProjectionSnapshot | null = null;
  vi.spyOn(stage, "getLastProjection").mockImplementation(() => last);
  function push(width: number, x: number, selectedObjectId: string | null = "player", tick = 0) {
    last = {
      viewport: { cssWidth: width, cssHeight: 480, dpr: 1 },
      sceneId: "main", seed: 42, phase: "menu", tick, selectedObjectId,
      score: 0, ringsPassed: 0, totalRings: 0, hull: 1, maxHull: 1, boostCharge: 0,
      objects: [{ objectId: "player", label: "Player", kind: "actor", screenBounds: { x, y: 0.5, w: 0.1, h: 0.1 } }],
    };
    sync.onProjection(last, now);
  }
  return { advance, frames, preview, current, connected, generation, request, canRefresh, sync, push };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("stage viewport projection refresh", () => {
  it.each(["player", null])("follows fresh moving bounds at tick zero until stable (selection %s)", (selection) => {
    const h = harness();
    h.push(800, 0.5, selection);
    h.advance(160);
    expect(h.request).not.toHaveBeenCalled();
    h.push(320, 0.5, selection);
    h.request.mockImplementation(async () => h.push(320, 0.5 - Math.min(0.2, performance.now() / 2000), selection));
    h.advance(160);
    expect(h.frames.size).toBe(1);
    const moving = h.request.mock.calls.length;
    h.advance(320);
    expect(h.request.mock.calls.length).toBeGreaterThan(moving);
    expect(h.frames.size).toBe(0);
    const settled = h.request.mock.calls.length;
    h.advance(1600);
    expect(h.request).toHaveBeenCalledTimes(settled);
  });

  it("coalesces rapid frame resizes and never counts a stale cached frame as a new reply", () => {
    const h = harness();
    h.push(800, 0.5);
    h.sync.resize();
    h.sync.resize();
    h.sync.resize();
    expect(h.frames.size).toBe(1);
    h.advance(16);
    expect(h.request).toHaveBeenCalledOnce();
    h.advance(320);
    expect(h.frames.size).toBe(1);
    h.advance(800);
    expect(h.frames.size).toBe(0);
    expect(h.request.mock.calls.length).toBeGreaterThan(1);
    expect(h.request.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it("leaves an active projection stream alone across a resize", () => {
    const h = harness();
    for (let i = 0; i < 18; i++) {
      h.push(i < 2 ? 800 : 320, i / 20, "player", i);
      if (i === 1) h.sync.resize();
      h.advance(80);
    }
    expect(h.request).not.toHaveBeenCalled();
    expect(h.frames.size).toBe(0);
  });

  it("stops on cancellation, disconnect, replacement, mount generation or session change", () => {
    const h = harness();
    h.current.mockReturnValue(null);
    h.sync.resize();
    expect(h.frames.size).toBe(0);
    h.current.mockReturnValue(h.preview);
    h.sync.resize();
    h.sync.reset();
    expect(h.frames.size).toBe(0);
    h.sync.resize();
    h.generation.mockReturnValue(2);
    h.advance(16);
    h.sync.resize();
    h.current.mockReturnValue({ ...h.preview });
    h.advance(16);
    h.sync.resize();
    h.connected.mockReturnValue("disconnected");
    h.advance(16);
    h.connected.mockReturnValue("connected");
    h.sync.resize();
    h.canRefresh.mockReturnValue(false);
    h.advance(16);
    expect(h.frames.size).toBe(0);
    expect(h.request).not.toHaveBeenCalled();
  });
});
