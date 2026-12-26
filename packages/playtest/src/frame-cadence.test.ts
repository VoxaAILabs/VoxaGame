import { createContext, runInContext } from "node:vm";
import { RuntimeEnvironmentInfoSchema } from "@pressmake/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  applyCanvasActionCadence, IN_PAGE_ARM_INPUT_DELIVERY_FN,
  IN_PAGE_FINISH_ACTION_TIMING_FN,
  IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN,
  IN_PAGE_PAUSE_ACTION_TIMING_FN,
  IN_PAGE_READ_GAMEPLAY_CANVAS_FN,
} from "./core-assertions.js";
import {
  armRepresentativeCadence,
  auditFixedStepPresentation,
  inspectFixedStepInterpolationSource,
  summarizeFixedStepMotionJitter,
  summarizeFrameCadence,
  summarizeRepresentativeCadence,
} from "./frame-cadence.js";
it.each([false, true])("preserves genuine stalls but excludes capture and restart gaps (hidden during action: %s)", async hidden => {
  let now = 0;
  let raf: (() => void) | undefined;
  class Gl {
    drawArrays() {}
    isContextLost() { return false; }
    getExtension() { return null; }
    getParameter() { return "MockGL"; }
  }
  const gl = new Gl();
  class Canvas {
    width = 1280;
    height = 720;
    getContext(_kind: string) { return gl; }
    getBoundingClientRect() { return { left: 0, top: 0, right: this.width, bottom: this.height }; }
    toDataURL() { return ""; }
  }
  const canvas = new Canvas();
  const host = Object.assign(new EventTarget(), {
    WebGL2RenderingContext: Gl,
    requestAnimationFrame(callback: () => void) { raf = callback; return 1; },
    cancelAnimationFrame() { raf = undefined; },
    setTimeout, clearTimeout,
    __PRESSMAKE__: { getSnapshot: () => ({ phase: "playing", seed: 42, sceneId: "main", tick: Math.floor(now / 16), recentEvents: [] }) },
  });
  const visibility = new EventTarget();
  const page = createContext({
    window: host, HTMLCanvasElement: Canvas, innerWidth: 1280, innerHeight: 720, structuredClone,
    performance: { now: () => now },
    document: { visibilityState: "visible", addEventListener: visibility.addEventListener.bind(visibility),
      querySelectorAll: () => [canvas], timeline: { get currentTime() { return now; } } },
  });
  runInContext(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN, page);
  canvas.getContext("webgl2");
  const draw = (ms: number) => {
    now += ms;
    gl.drawArrays();
    gl.drawArrays(); // multiple calls in one document frame
    raf?.();
  };
  const read = () => runInContext(IN_PAGE_READ_GAMEPLAY_CANVAS_FN, page).frameTiming;
  for (let i = 0; i < 8; i++) draw(120); // cold start and pipeline compilation
  runInContext(IN_PAGE_ARM_INPUT_DELIVERY_FN, page);
  host.dispatchEvent(new Event("keydown")); // untrusted
  draw(300); // before-input screenshot
  expect(read()).toMatchObject({ frameCount: 9, steadyIntervals: 0 });
  const event = new Event("keydown");
  Object.defineProperty(event, "isTrusted", { value: true });
  host.dispatchEvent(event);
  draw(100);
  for (let i = 0; i < 20; i++) draw(i < 2 ? 65 : 16);
  if (hidden) {
    page.document.visibilityState = "hidden";
    visibility.dispatchEvent(new Event("visibilitychange"));
    draw(5000);
    page.document.visibilityState = "visible";
    runInContext(IN_PAGE_PAUSE_ACTION_TIMING_FN, page);
    expect(read().frameCount).toBeGreaterThan(0);
    expect(read().steadyIntervals).toBe(0);
    expect(read().steadyP99Ms).toBeUndefined();
    return;
  }
  runInContext(IN_PAGE_PAUSE_ACTION_TIMING_FN, page);
  draw(400); // action screenshot and host readback
  expect(read()).toMatchObject({ steadyIntervals: 20, over50ms: 2 });
  const finish = runInContext(IN_PAGE_FINISH_ACTION_TIMING_FN, page);
  draw(350); // fresh timestamp after capture
  for (let i = 0; i < 80; i++) draw(16);
  await finish;
  draw(500); // restart and stepped visual audit
  expect(read()).toEqual({
    source: "webgl-default-draw", firstSceneFrameMs: 120, frameCount: 113,
    steadyIntervals: 100, steadyP50Ms: 16, steadyP95Ms: 16, steadyP99Ms: 65, over50ms: 2,
  });
});

it("binds Canvas2D cadence to real paints on the input canvas and excludes capture and restart", async () => {
  let now = 0;
  const queue = new Map<number, (stamp: number) => void>();
  let id = 0;
  class Context {
    constructor(readonly canvas: Canvas) {}
    globalAlpha = 1;
    globalCompositeOperation = "source-over";
    getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; }
    fillRect(_x: number, _y: number, _width: number, _height: number) {}
  }
  class Canvas {
    width = 640;
    height = 360;
    isConnected = true;
    ctx = new Context(this);
    toDataURL() { return "fresh canvas pixels"; }
    getContext(_kind: string) { return this.ctx; }
    getBoundingClientRect() { return { left: 0, top: 0, right: this.width, bottom: this.height, width: this.width, height: this.height }; }
  }
  let canvas = new Canvas();
  const host = Object.assign(new EventTarget(), {
    CanvasRenderingContext2D: Context,
    requestAnimationFrame(callback: (stamp: number) => void) { queue.set(++id, callback); return id; },
    cancelAnimationFrame(handle: number) { queue.delete(handle); },
    setTimeout, clearTimeout,
    __PRESSMAKE__: { getSnapshot: () => ({ phase: "playing", seed: 42, sceneId: "main", tick: now, recentEvents: [] }) },
  });
  const document = Object.assign(new EventTarget(), {
    querySelectorAll: () => [canvas], visibilityState: "visible", timeline: { get currentTime() { return now; } },
  });
  const page = createContext({ window: host, HTMLCanvasElement: Canvas, innerWidth: 640, innerHeight: 360,
    structuredClone, performance: { now: () => now }, document });
  runInContext(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN, page);
  const ctx = canvas.getContext("2d");
  const texture = new Canvas().getContext("2d");
  const draw = (ms: number, target = ctx) => {
    now += ms;
    target.fillRect(0, 0, 100, 100);
    target.fillRect(0, 0, 200, 200);
    for (const [key, frame] of [...queue]) { queue.delete(key); frame(now); }
  };
  const read = () => runInContext(IN_PAGE_READ_GAMEPLAY_CANVAS_FN, page);
  ctx.fillRect(0, 0, 0, 0);
  ctx.fillRect(canvas.width + 10, 10, 20, 20);
  ctx.globalAlpha = 0;
  ctx.fillRect(10, 10, 20, 20);
  ctx.globalAlpha = 1;
  draw(16, texture);
  expect(read()).toBeNull();
  draw(16);
  expect(read().backend).toBe("canvas2d");
  runInContext(IN_PAGE_ARM_INPUT_DELIVERY_FN, page);
  host.dispatchEvent(new Event("keydown"));
  draw(16);
  expect(read().canvasActionIntervals).toBeUndefined();
  const event = new Event("keydown");
  Object.defineProperty(event, "isTrusted", { value: true });
  host.dispatchEvent(event);
  draw(16);
  draw(70, texture);
  draw(16);
  runInContext(IN_PAGE_PAUSE_ACTION_TIMING_FN, page);
  draw(600);
  expect(read().canvasActionIntervals).toEqual([86]);
  const capture = () => runInContext("window.__pmCaptureActionCanvas()", page);
  const idle = capture();
  for (const [key, frame] of [...queue]) { queue.delete(key); frame(now); }
  expect(await idle).toBeNull();
  const wrongCanvas = capture();
  draw(16, texture);
  expect(await wrongCanvas).toBeNull();
  const changedTick = capture();
  ctx.fillRect(0, 0, 100, 100);
  draw(16);
  expect(await changedTick).toBeNull();
  const current = capture();
  // A 30 Hz renderer can skip the first browser refresh. Neither drawing
  // outside the surface nor a fully transparent paint can reuse old pixels.
  ctx.fillRect(-50, -50, 10, 10);
  ctx.globalAlpha = 0;
  ctx.fillRect(10, 10, 20, 20);
  ctx.globalAlpha = 1;
  for (const [key, frame] of [...queue]) { queue.delete(key); frame(now); }
  draw(16);
  expect(await current).toMatchObject({ tick: now, seed: 42, sceneId: "main", png: "fresh canvas pixels" });
  expect(read().canvasActionIntervals).toEqual([86]);
  const finish = runInContext(IN_PAGE_FINISH_ACTION_TIMING_FN, page);
  draw(300);
  for (let i = 0; i < 11; i++) draw(16);
  await finish;
  draw(500);
  const probe = read();
  expect(probe.frameTiming).toBeUndefined();
  expect(probe.canvasActionIntervals).toEqual([86, ...Array(9).fill(16)]);
  const env = RuntimeEnvironmentInfoSchema.parse({ browserName: "chromium", browserVersion: "1", gpuBackend: "canvas2d",
    gameplayCanvasBackend: "canvas2d", renderMode: "software", webgl2Available: true,
    viewportId: "desktop", viewportWidth: 640, viewportHeight: 360 });
  applyCanvasActionCadence(env, probe, true);
  expect(env.actionFrameCadence).toMatchObject({ intervals: 10, measuredMs: 230, over50ms: 1 });
  applyCanvasActionCadence(env, probe, false);
  expect(env.actionFrameCadence).toBeUndefined();
  for (const gaps of [[1], Array(12).fill(0), Array(12).fill(NaN)]) {
    applyCanvasActionCadence(env, { ...probe, canvasActionIntervals: gaps }, true);
    expect(env.actionFrameCadence).toBeUndefined();
  }
  canvas = new Canvas();
  draw(16, canvas.getContext("2d"));
  expect(read().canvasActionIntervals).toBeUndefined();
});

describe("opt-in frame cadence diagnostic", () => {
  it("reports p95 and long intervals, not an easy average FPS", () => {
    const times = [0];
    for (const gap of [...Array(18).fill(16), 40, 70]) times.push(times.at(-1)! + gap);
    expect(summarizeFrameCadence(times)).toEqual({
      mode: "idle-playing-raf", intervals: 20, measuredMs: 398,
      medianFrameIntervalMs: 16, p95FrameIntervalMs: 40, p99FrameIntervalMs: 70, worstFrameIntervalMs: 70, over33ms: 2, over50ms: 1,
    });
  });
  it("exposes rare meaningful hitches hidden by a good-looking p95", () => {
    const times = [0];
    for (let i = 0; i < 1800; i++) times.push(times.at(-1)! + (i % 150 === 0 ? 100 : 16.67));
    expect(summarizeFrameCadence(times)).toMatchObject({
      intervals: 1800, p95FrameIntervalMs: 16.67, p99FrameIntervalMs: 16.67, worstFrameIntervalMs: 100, over33ms: 12, over50ms: 12,
    });
  });
  it("does not fabricate cadence from insufficient or invalid measurements", () => {
    expect(summarizeFrameCadence([0, 16, 32])).toBeUndefined();
    expect(summarizeFrameCadence([0, 16, 32, 48, 48, 64, 80, 96, 112, 128, 144])).toBeUndefined();
    const subMs = Array.from({ length: 12 }, (_, i) => i * 0.001);
    const frameCadence = summarizeFrameCadence(subMs);
    const parsed = RuntimeEnvironmentInfoSchema.parse({
      browserName: "chromium", browserVersion: "1", gpuBackend: "webgl2", renderMode: "hardware",
      webgl2Available: true, viewportId: "desktop", viewportWidth: 1280, viewportHeight: 720,
      frameCadence,
    });
    expect(parsed.frameCadence?.medianFrameIntervalMs).toBeGreaterThan(0);
    expect(parsed.frameCadence?.measuredMs).toBeGreaterThan(0);
  });

  it.each(["verified", "untrusted", "hidden", "stalled", "different-scene"])(
    "samples only a genuine same-run representative action: %s", mode => {
      const state = { phase: "playing", seed: 42, sceneId: "main", tick: 1 };
      const host = Object.assign(new EventTarget(), {
        __PRESSMAKE__: { getSnapshot: () => state },
        __pmTakeRepresentativeCadence: undefined as (() => number[] | null) | undefined,
      });
      const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
      let next: ((t: number) => void) | undefined;
      vi.stubGlobal("window", host);
      vi.stubGlobal("document", doc);
      vi.stubGlobal("requestAnimationFrame", (callback: (t: number) => void) => { next = callback; return 1; });
      vi.stubGlobal("cancelAnimationFrame", () => { next = undefined; });
      try {
        armRepresentativeCadence();
        const event = new Event("pointerdown");
        Object.defineProperty(event, "isTrusted", { value: mode !== "untrusted" });
        host.dispatchEvent(event);
        for (let i = 0; i < 14; i++) {
          if (mode !== "stalled") state.tick++;
          if (i === 8 && mode === "hidden") {
            doc.visibilityState = "hidden";
            doc.dispatchEvent(new Event("visibilitychange"));
            doc.visibilityState = "visible";
          }
          next?.(i * 16);
        }
        if (mode === "different-scene") state.sceneId = "other";
        const cadence = summarizeRepresentativeCadence(host.__pmTakeRepresentativeCadence?.());
        if (mode === "verified") expect(cadence).toMatchObject({ mode: "representative-action-raf", intervals: 13, p95FrameIntervalMs: 16 });
        else expect(cadence).toBeUndefined();
        expect(next).toBeUndefined();
      } finally {
        host.__pmTakeRepresentativeCadence?.();
        vi.unstubAllGlobals();
      }
    },
  );
});

describe("fixed-step anti-pattern guard & 120Hz cadence jitter diagnostics", () => {
  it("flags uninterpolated fixed-step rAF loops and accepts interpolated implementations", () => {
    const uninterpolated = [
      "const FIXED_DT = 1 / 60;",
      "let accumulator = 0;",
      "function animate(now: number) {",
      "  requestAnimationFrame(animate);",
      "  accumulator += 1 / 120;",
      "  while (accumulator >= FIXED_DT) {",
      "    stepFixedTick();",
      "    accumulator -= FIXED_DT;",
      "  }",
      "  renderVisuals(raceSim.player.pos);",
      "}",
    ].join("\n");
    const diagnostic = inspectFixedStepInterpolationSource(uninterpolated, "src/main.ts");
    expect(diagnostic).toMatchObject({
      severity: "warning",
      code: "UNINTERPOLATED_FIXED_STEP_LOOP",
      file: "src/main.ts",
      line: 6,
    });
    expect(diagnostic?.message).toContain("createFixedStepPresentation");

    const withSdk = uninterpolated.replace(
      "renderVisuals(raceSim.player.pos);",
      "const pose = presentation.sample(accumulator, FIXED_DT);\n  renderVisuals(pose);",
    );
    expect(inspectFixedStepInterpolationSource(`import { createFixedStepPresentation } from "@pressmake/game-sdk";\n${withSdk}`)).toBeNull();

    const withAlphaRatio = uninterpolated.replace(
      "renderVisuals(raceSim.player.pos);",
      "const alpha = accumulator / FIXED_DT;\n  renderVisuals(lerpPose(prev, curr, alpha));",
    );
    expect(inspectFixedStepInterpolationSource(withAlphaRatio)).toBeNull();

    const withRuntimeSession = uninterpolated.replace(
      "renderVisuals(raceSim.player.pos);",
      "runtimeSession.present(accumulator / FIXED_DT);",
    );
    expect(inspectFixedStepInterpolationSource(withRuntimeSession)).toBeNull();

    // Split-file loop (loop in simLoop.ts, rAF in main.ts) with zero interpolation anywhere is also caught.
    const splitIssues = auditFixedStepPresentation({
      "src/main.ts": "function loop() { requestAnimationFrame(loop); render(); }\nrequestAnimationFrame(loop);",
      "src/simLoop.ts": "const STEP = 1/60; export function tick(accumulator: number) { while (accumulator >= STEP) { accumulator -= STEP; } }",
    });
    expect(splitIssues).toHaveLength(1);
    expect(splitIssues[0]).toMatchObject({ code: "UNINTERPOLATED_FIXED_STEP_LOOP", file: "src/simLoop.ts" });
  });

  it.each([
    { label: "120Hz (8.333ms)", frameDt: 1 / 120 },
    { label: "non-aligned 11ms (~91Hz)", frameDt: 0.011 },
  ])("quantifies sawtooth camera-actor jitter without interpolation and zero jitter with alpha sampling at $label", ({ frameDt }) => {
    const FIXED_DT = 1 / 60;
    const speedMps = 70; // ~252 km/h racing speed -> ~1.167m per 60Hz tick
    const desiredOffset = -6.15;
    const camResponse = 9.5;

    const runSimulation = (interpolate: boolean) => {
      let simX = 0;
      let prevSimX = 0;
      let accumulator = 0;
      let camX = desiredOffset;
      const samples: Array<{ actorX: number; cameraX: number }> = [];

      // Warm up camera steady-state tracking first (first 180 frames), then measure 120 frames
      for (let frame = 0; frame < 300; frame++) {
        accumulator += frameDt;
        while (accumulator >= FIXED_DT) {
          prevSimX = simX;
          simX += speedMps * FIXED_DT;
          accumulator -= FIXED_DT;
        }
        const alpha = interpolate ? accumulator / FIXED_DT : 1;
        const renderActorX = prevSimX + (simX - prevSimX) * alpha;
        const k = 1 - Math.exp(-frameDt * camResponse);
        camX += (renderActorX + desiredOffset - camX) * k;
        if (frame >= 180) {
          samples.push({ actorX: renderActorX, cameraX: camX });
        }
      }
      return summarizeFixedStepMotionJitter(samples)!;
    };

    const uninterpolated = runSimulation(false);
    const interpolated = runSimulation(true);

    // Without interpolation: alternating zero-advance frames & ~1.167m jumps cause severe sawtooth camera gap jitter.
    expect(uninterpolated.jittery).toBe(true);
    expect(uninterpolated.zeroAdvanceFrames).toBeGreaterThan(25);
    expect(uninterpolated.actorStepSawtoothMeters).toBeGreaterThan(1.0);
    expect(uninterpolated.maxCameraGapDeltaMeters).toBeGreaterThan(0.5);

    // With fixed-step interpolation: every rendered frame advances smoothly with near-zero camera gap jitter.
    expect(interpolated.jittery).toBe(false);
    expect(interpolated.zeroAdvanceFrames).toBe(0);
    expect(interpolated.actorStepSawtoothMeters).toBeLessThan(1e-5);
    expect(interpolated.maxCameraGapDeltaMeters).toBeLessThan(1e-4);
  });
});
