import { createContext, runInContext } from "node:vm";
import type { ArtifactManifest } from "@pressmake/protocol";
import { describe, expect, it } from "vitest";
import { chromium } from "playwright-core";
import { resolveChromiumBinary } from "./browser.js";
import { INSTALL_CONTROL_TRACE } from "./control-trace.js";
import { IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN } from "./core-assertions.js";
import {
  correlateSealedResources, installFirstControlMeter, readCompletedResources, summarizeFirstControl, type MeterSamples,
} from "./first-control-metering.js";
import { summarizePostInputDraws } from "./frame-cadence.js";

function samples(active: boolean): MeterSamples {
  return {
    bootMs: 150, titleDwellMs: 200, firstMainSceneSubmitMs: 170, deviceLivenessProbeMs: 1, inputReadyMs: 360,
    points: [
      { tick: 3, ms: 370, value: 10 },
      { tick: 4, ms: 408, value: 11 },
      { tick: 5, ms: 425, value: active ? 13 : 12 },
      { tick: 6, ms: 441, value: active ? 14 : 13 },
      { tick: 7, ms: 459, value: 12 },
    ],
    draws: [],
    deliveries: active ? [{ tick: 3, ms: 400, value: 10 }, { tick: 6, ms: 450, value: 14 }] : [],
    invalid: false,
  };
}

describe("isolated first control", () => {
  it("pairs simulation ticks across unrelated page clocks and measures only within the active clock", () => {
    const idle = samples(false);
    for (const p of idle.points) p.ms += 5000;
    expect(summarizeFirstControl("position", samples(true), idle)).toEqual({
      startup: { navigationStart: 0, bootReadyMs: 150, titleDwellMs: 200, inputReadyMs: 360, firstMainSceneSubmitMs: 170 },
      deviceLivenessProbeMs: 1,
      postInput: {
        firstDeliveredGameplayInputMs: 400, firstVerifiedStateChangeMs: 425, firstVisibleConsequenceMs: null,
        inputToVerifiedMs: 25, inputToVisibleMs: null, cadence: null, secondDeliveredMs: 450, secondActionReadyMs: 9,
      },
    });
  });

  it.each(["frameMs", "audioCueCount", "elapsedSeconds", "inputHeld", "dtMs", "speedrunMs"])(
    "rejects changes to non-business metric %s", metric => {
      expect(summarizeFirstControl(metric, samples(true), samples(false)).postInput.firstVerifiedStateChangeMs).toBeNull();
    });

  it.each(["missing boundary", "unmatched", "passive", "hidden", "prior drift", "contaminated", "second only"])(
    "retains missing evidence for %s", cause => {
      const active = samples(true), idle = samples(false);
      if (cause === "missing boundary") idle.points.shift();
      if (cause === "unmatched") idle.points.splice(2);
      if (cause === "passive") active.points = idle.points;
      if (cause === "hidden") active.invalid = true;
      if (cause === "prior drift") idle.points[0]!.value = 99;
      if (cause === "contaminated") idle.deliveries = active.deliveries;
      if (cause === "second only") active.deliveries[1]!.ms = 420;
      const summary = summarizeFirstControl("position", active, idle);
      expect(summary.postInput.firstVerifiedStateChangeMs).toBeNull();
      expect(summary.postInput.secondActionReadyMs).toBeNull();
    });

  it("requires fresh pixels beyond two matched idle observations and keeps readback off timing runs", () => {
    const pixels = (color: number) => Array.from({ length: 48 * 30 * 4 }, (_, i) => i % 4 === 3 ? 255 : color);
    const idle = samples(false), repeat = samples(false), active = samples(true);
    idle.draws = [{ tick: 5, ms: 409, pixels: pixels(0) }];
    repeat.draws = [{ tick: 5, ms: 515, pixels: pixels(1) }];
    active.draws = [{ tick: 5, ms: 426, observedMs: 428, pixels: pixels(0) }];
    const summary = () => summarizeFirstControl("position", active, idle, repeat).postInput;
    expect(summary().firstVisibleConsequenceMs).toBeNull();
    active.draws[0]!.pixels = pixels(255);
    expect(summary()).toMatchObject({ firstVisibleConsequenceMs: 428, inputToVisibleMs: 28, cadence: null });
    expect(summarizeFirstControl("position", active, idle).postInput.firstVisibleConsequenceMs).toBeNull();
    active.draws[0]!.observedMs = 410;
    expect(summary().firstVisibleConsequenceMs).toBeNull();
    active.draws[0]!.observedMs = 440;
    repeat.draws[0]!.pixels = pixels(112);
    expect(summary().firstVisibleConsequenceMs).toBeNull();
  });

  it("preserves stalls across the end of two seconds and rejects incomplete or regressing clocks", () => {
    const stamps = [0, 200, ...Array.from({ length: 99 }, (_, i) => 510 + i * 20)];
    expect(summarizePostInputDraws(stamps, 500)).toBeNull();
    expect(summarizePostInputDraws([...stamps, 2800, 7000], 500)).toEqual({
      windowMs: 2000, intervals: 99, firstDrawAfterInputMs: 10, p95Ms: 20, maxIntervalMs: 330,
    });
    expect(summarizePostInputDraws([...stamps, 7000, 6800], 500)).toBeNull();
  });

  it("joins completed sealed files by exact route and size, preserving stage overrides and unknown decode/use", () => {
    const path = "assets/user-content.glb";
    const manifest: ArtifactManifest = {
      schemaVersion: 1, engineId: "three-3d", entry: "index.html", servingProfile: "standard-static", totalBytes: 123,
      files: [{ path, bytes: 123, sha256Hex: "d".repeat(64), contentType: "model/gltf-binary" }],
    };
    const resource = { path: "/" + path, bytes: 123, encodedBytes: 65, startMs: 1, completedMs: 5 };
    const observed = { links: [path], resources: [
      resource, { ...resource, path: "/unknown" }, { ...resource, bytes: 1 },
      { ...resource, completedMs: 0 }, { ...resource, startMs: NaN },
    ] };
    const result = correlateSealedResources(manifest, observed, { stageOverrides: { [path]: "high_detail" } });
    expect(result).toEqual([{ sha256Hex: "d".repeat(64), bytes: 123, encodedBytes: 65, stage: "high_detail",
      startMs: 1, completedMs: 5, decodeMs: null, mainSceneUseMs: null }]);
    expect(correlateSealedResources(manifest, observed, {})[0]?.stage).toBe("first_paint");
    expect(correlateSealedResources(manifest, observed, {
      classifyPlayFileStage: (name, entry, bytes, options) =>
        options.entryLinkedPaths.has(name) && entry === "index.html" && bytes === 123 ? "next_segment" : "high_detail",
    })[0]?.stage).toBe("next_segment");
  });
});

it("excludes startup paints, title gestures and synthetic input in an isolated real-clock page", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage();
    await page.addInitScript(INSTALL_CONTROL_TRACE);
    await page.addInitScript(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN);
    await page.addInitScript(installFirstControlMeter, {
      metric: "position", seed: 42, sceneId: "main", visual: false, phaser: true,
    });
    await page.route("**/*", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path !== "/") return route.fulfill({ contentType: "text/javascript", body: "void 0" });
      await route.fulfill({ contentType: "text/html", body: `<canvas></canvas><button id="btn-start">Play</button>
        <script src="/game.js?private=abc"></script>
        <script>
          const ctx = document.querySelector("canvas").getContext("2d");
          let phase = "menu", tick = 0;
          window.__PRESSMAKE__ = { getSnapshot: () => ({ seed:42, sceneId:"main", tick, phase, metrics:{ position:0 } }) };
          ctx.fillRect(0, 0, 4, 4);
          document.querySelector("button").onclick = () => { phase = "playing"; document.querySelector("button").remove(); };
        </script>` });
    });
    await page.goto("http://127.0.0.1/");
    const read = () => page.evaluate<MeterSamples>("window.__pmFirstControl.read()");
    await page.evaluate("window.__pmFirstControl.boot()");
    expect((await read()).firstMainSceneSubmitMs).toBeNull();
    await page.locator("button").click();
    await page.evaluate(`new Promise(done => requestAnimationFrame(() => {
      window.__pmFirstControl.ready();
      tick = 1;
      ctx.fillRect(0, 0, 8, 8);
      window.__pmFirstControl.ready();
      window.__pmFirstControl.arm();
      window.dispatchEvent(new KeyboardEvent("keydown"));
      done();
    }))`);
    expect((await read()).deliveries).toHaveLength(0);
    await page.keyboard.press("ArrowRight");
    const result = await read();
    expect(result.titleDwellMs).toBeGreaterThan(0);
    expect(result.inputReadyMs).toBeGreaterThanOrEqual(result.bootMs!);
    expect(result.firstMainSceneSubmitMs).toBeGreaterThan(0);
    expect(result.deliveries).toHaveLength(1);
    expect(result.deliveries[0]!.ms).toBeGreaterThanOrEqual(result.inputReadyMs!);
    expect(result.draws[0]?.pixels).toBeUndefined();
    const entries = await page.evaluate(readCompletedResources);
    expect(entries.resources.some(r => r.path === "/game.js")).toBe(true);
    expect(JSON.stringify(entries)).not.toMatch(/private|127\.0\.0\.1/);
    expect(JSON.stringify(result)).not.toContain("ArrowRight");
    await page.evaluate("tick = 0; window.__pmSampleNow()");
    expect((await read()).invalid).toBe(true);
  } finally { await browser.close(); }
}, 20_000);

it("keeps liveness, unbound warmup, offscreen passes and main WebGL draws distinct", () => {
  let ms = 5;
  class Gl {
    constructor(readonly canvas: Canvas) {}
    bindFramebuffer(_target: number, _fb: object | null) {}
    drawArrays(_mode: number, _first: number, _count: number) {}
  }
  class Canvas {
    width = 640;
    height = 360;
    isConnected = true;
    gl = new Gl(this);
    getContext(_kind: string) { return this.gl; }
    getBoundingClientRect() { return { left: 0, top: 0, right: this.width, bottom: this.height }; }
  }
  const canvas = new Canvas();
  const document = Object.assign(new EventTarget(), { querySelectorAll: () => [canvas], timeline: { get currentTime() { return ms; } } });
  const window = Object.assign(new EventTarget(), {
    WebGL2RenderingContext: Gl, requestAnimationFrame: () => 1, cancelAnimationFrame() {}, setTimeout, clearTimeout,
    __PRESSMAKE_GPU_CAPABILITY_PROBE__: { firstFrameMs: 2 },
    __PRESSMAKE__: { getSnapshot: () => ({ phase: "menu" }) },
  });
  const page = createContext({ window, document, HTMLCanvasElement: Canvas, innerWidth: 640, innerHeight: 360,
    performance: { now: () => ms } });
  runInContext(IN_PAGE_INSTALL_GAMEPLAY_CANVAS_PROBE_FN, page);
  runInContext(`(${installFirstControlMeter.toString()})({metric:"x", seed:42, sceneId:"main", phaser:false, visual:false})`, page);
  const read = (): MeterSamples => runInContext("window.__pmFirstControl.read()", page);
  const gl = canvas.getContext("webgl2");
  gl.drawArrays(0, 0, 3);
  expect(read().firstMainSceneSubmitMs).toBeNull();
  Object.assign(window, { __PRESSMAKE_SCENE_PROBE__: { renderer: { domElement: canvas, getContext: () => gl }, scene: {}, camera: {} } });
  gl.bindFramebuffer(1, {});
  gl.drawArrays(0, 0, 3);
  gl.bindFramebuffer(1, null);
  gl.drawArrays(0, 0, 0);
  expect(read().firstMainSceneSubmitMs).toBeNull();
  gl.drawArrays(0, 0, 3);
  ms = 18;
  window.__PRESSMAKE_GPU_CAPABILITY_PROBE__.firstFrameMs = 15;
  gl.drawArrays(0, 0, 3);
  expect(read()).toMatchObject({ deviceLivenessProbeMs: 2, firstMainSceneSubmitMs: 5 });
});
