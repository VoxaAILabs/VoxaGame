import { describe, expect, it } from "vitest";
import type { RuntimeEnvironmentInfo } from "@pressmake/protocol";
import { assessRefinementPerformance, performancePreserved } from "./agent-turn.js";

type Timing = NonNullable<RuntimeEnvironmentInfo["frameTiming"]>;
const clean: Timing = {
  source: "webgpu-submit", firstSceneFrameMs: 410, frameCount: 180, steadyIntervals: 170,
  steadyP50Ms: 16.7, steadyP95Ms: 16.7, steadyP99Ms: 16.8, over50ms: 0,
};
const evidence = (mobile: Partial<Timing> = {}) => ({
  environments: (["desktop", "mobile"] as const).map((viewportId): RuntimeEnvironmentInfo => ({
    viewportId, viewportWidth: viewportId === "desktop" ? 1280 : 390, viewportHeight: viewportId === "desktop" ? 720 : 844,
    browserName: "chromium", browserVersion: "156", webgl2Available: true, renderMode: "hardware",
    gpuBackend: "apple metal-3", gameplayCanvasBackend: "webgpu",
    frameTiming: { ...clean, ...(viewportId === "mobile" ? mobile : {}) },
  })),
});

describe("automatic refinement decisions", () => {
  const paced = () => {
    const result = evidence();
    for (const env of result.environments) Object.assign(env.frameTiming!, {
      steadyP50Ms: 33.3, steadyP95Ms: 35.6, steadyP99Ms: 80, over50ms: 20,
    });
    return result;
  };

  it("reports equal slow submissions and missing percentiles without vetoing ordinary replacement", () => {
    expect(assessRefinementPerformance(evidence(), evidence(), [])).toMatchObject({ blocked: false, feedback: "" });
    expect(assessRefinementPerformance(paced(), paced(), [])).toMatchObject({
      blocked: false, feedback: expect.stringMatching(/Diagnostic only.*33\.3\/35\.6\/80ms.*20\/170/),
    });
    const sparse = evidence({ steadyIntervals: 2, steadyP50Ms: undefined });
    expect(assessRefinementPerformance(evidence(), sparse, [])).toMatchObject({
      blocked: false, feedback: expect.stringMatching(/presentation FPS unverified.*mobile.*\?/),
    });
    delete sparse.environments[1]!.frameTiming;
    expect(assessRefinementPerformance(evidence(), sparse, [])).toMatchObject({
      blocked: false, feedback: expect.stringContaining("timing unavailable"),
    });
  });

  it("does not treat absent samples, smooth rAF or a 30 Hz submission clock as evidence for an explicit 60 fps request", () => {
    for (const sample of [paced(), evidence({ steadyIntervals: 9 }), evidence({ steadyP50Ms: undefined })]) {
      sample.environments[1]!.actionFrameCadence = {
        mode: "representative-action-raf", measuredMs: 2000, intervals: 120,
        medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 16.7, over33ms: 0,
      };
      expect(assessRefinementPerformance(sample, sample, ["Maintain 60 FPS"])).toMatchObject({
        blocked: true, feedback: expect.stringContaining("cannot verify the requested 60 fps"),
      });
    }
    expect(assessRefinementPerformance(evidence(), evidence(), ["Maintain 60 FPS"]).blocked).toBe(false);
    const split = evidence({ steadyP50Ms: 33.3, steadyP95Ms: 34, steadyP99Ms: 35 });
    expect(assessRefinementPerformance(split, split, ["桌面保持60帧，手机每秒30帧"]).blocked).toBe(false);
    expect(assessRefinementPerformance(split, split, ["手机帧率至少60"]).blocked).toBe(true);
    expect(assessRefinementPerformance(split, split, ["60 fps if possible"]).blocked).toBe(false);
    expect(assessRefinementPerformance(split, split, ["每秒60个粒子"]).blocked).toBe(false);
  });

  it("reports a single outlier, but protects against sustained action slowdown", () => {
    const before = evidence();
    const after = evidence({ steadyP99Ms: 100, over50ms: 1 });
    expect(assessRefinementPerformance(before, after, [])).toMatchObject({
      blocked: false, feedback: expect.stringContaining("100ms"),
    });
    const action = { mode: "representative-action-raf" as const, measuredMs: 2000,
      medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 17, intervals: 120, over33ms: 0 };
    before.environments[0]!.actionFrameCadence = action;
    after.environments[0]!.actionFrameCadence = { ...action, intervals: 60, medianFrameIntervalMs: 33.3, p95FrameIntervalMs: 34 };
    expect(assessRefinementPerformance(before, after, [])).toMatchObject({
      blocked: true, feedback: expect.stringContaining("desktop action cadence regressed"),
    });
  });

  it("protects either viewport against measured regression and incompatible proof", () => {
    for (const view of [0, 1]) {
      const candidate = evidence();
      const env = candidate.environments[view]!;
      env.frameTiming = { ...clean, steadyP50Ms: 33.3, steadyP95Ms: 34, steadyP99Ms: 35 };
      expect(assessRefinementPerformance(evidence(), candidate, [])).toMatchObject({
        blocked: true, repairDraft: true, feedback: expect.stringContaining(env.viewportId + " draw cadence regressed"),
      });
      env.frameTiming = { ...clean, steadyP95Ms: 50, steadyP99Ms: 51 };
      expect(assessRefinementPerformance(evidence(), candidate, []).blocked).toBe(true);
      env.frameTiming = { ...clean, source: "webgl-default-draw" };
      expect(assessRefinementPerformance(evidence(), candidate, [])).toMatchObject({ blocked: true, repairDraft: false });
      env.frameTiming = clean;
      env.renderMode = "software";
      expect(assessRefinementPerformance(evidence(), candidate, [])).toMatchObject({ blocked: true, repairDraft: false });
      candidate.environments.splice(view, 1);
      expect(assessRefinementPerformance(evidence(), candidate, [])).toMatchObject({ blocked: true, repairDraft: false });
    }
  });
});

describe("strict offscreen performance diagnostics", () => {
  it("accepts Run 2 compositor jitter, an isolated hitch, and richer-asset cold startup (<2500ms) against a clean 60 Hz draft", () => {
    expect(performancePreserved(evidence(), evidence({
      firstSceneFrameMs: 401.3, frameCount: 168, steadyIntervals: 163,
      steadyP50Ms: 16.4, steadyP95Ms: 19.6, steadyP99Ms: 42.4, over50ms: 1,
    }))).toBe(true);
    // Replay of the same project before capture isolation.
    expect(performancePreserved(evidence(), evidence({ steadyP95Ms: 20.1, steadyP99Ms: 34.2 }))).toBe(true);
    // Richer refined scene compiling shaders/textures on cold boot (140ms -> 950ms) while locked at 60 FPS MUST pass!
    const sparseBaseline = evidence({ firstSceneFrameMs: 140.3, steadyP50Ms: 16.6, steadyP95Ms: 18.7, steadyP99Ms: 19.5 });
    sparseBaseline.environments[0]!.frameTiming = {
      ...clean, firstSceneFrameMs: 140.3, steadyP50Ms: 16.6, steadyP95Ms: 18.5, steadyP99Ms: 18.7,
    };
    const richerRefined = evidence({ firstSceneFrameMs: 951, steadyP50Ms: 16.7, steadyP95Ms: 18.9, steadyP99Ms: 19.6 });
    richerRefined.environments[0]!.frameTiming = {
      ...clean, firstSceneFrameMs: 859.5, steadyP50Ms: 16.8, steadyP95Ms: 18.7, steadyP99Ms: 20.4,
    };
    expect(performancePreserved(sparseBaseline, richerRefined)).toBe(true);
    // Still respects relative 2.5x ceiling above the 2500ms floor (e.g., 1400ms * 2.5 = 3500ms)
    expect(performancePreserved(evidence({ firstSceneFrameMs: 1400 }), evidence({ firstSceneFrameMs: 3400 }))).toBe(true);
    expect(performancePreserved(evidence({ firstSceneFrameMs: 1400 }), evidence({ firstSceneFrameMs: 3600 }))).toBe(false);
  });

  it.each([
    ["30 FPS", { steadyP50Ms: 35, steadyP95Ms: 36, steadyP99Ms: 38 }],
    ["slow median", { steadyP50Ms: 23, steadyP95Ms: 24, steadyP99Ms: 25 }],
    ["long P95", { steadyP95Ms: 45, steadyP99Ms: 46 }],
    ["long mobile P99", { steadyP99Ms: 76 }],
    ["9% mobile hitches", { over50ms: 9, steadyIntervals: 100 }],
    ["slow first scene (>2500ms)", { firstSceneFrameMs: 3001 }],
    ["insufficient samples", { steadyIntervals: 9 }],
    ["missing median", { steadyP50Ms: undefined }],
    ["wrong timing source", { source: "webgl-default-draw" }],
  ] as const)("rejects %s in just one viewport even with smooth rAF", (_reason, timing) => {
    const candidate = evidence(timing);
    candidate.environments[1]!.actionFrameCadence = {
      mode: "representative-action-raf", measuredMs: 2000, intervals: 120, medianFrameIntervalMs: 16.7,
      p95FrameIntervalMs: 16.7, over33ms: 0, over50ms: 0,
    };
    expect(performancePreserved(evidence(), candidate)).toBe(false);
  });

  it.each([
    ["desktop", 24, 34, 66, 5],
    ["mobile", 34, 45, 75, 8],
  ] as const)("enforces the %s draw ceilings independently of the baseline", (view, p50, p95, p99, hitches) => {
    const sample = (override: Partial<Timing> = {}) => {
      const result = evidence();
      result.environments.find(e => e.viewportId === view)!.frameTiming = {
        ...clean, steadyP50Ms: p50, steadyP95Ms: p95, steadyP99Ms: p99,
        steadyIntervals: 100, over50ms: hitches, ...override,
      };
      return result;
    };
    const boundary = sample();
    expect(performancePreserved(boundary, boundary)).toBe(true);
    expect(performancePreserved(boundary, sample({ steadyP50Ms: p50 + 0.1 }))).toBe(false);
    expect(performancePreserved(boundary, sample({ steadyP95Ms: p95 + 0.1 }))).toBe(false);
    expect(performancePreserved(boundary, sample({ steadyP99Ms: p99 + 0.1 }))).toBe(false);
    expect(performancePreserved(boundary, sample({ over50ms: hitches + 1 }))).toBe(false);
  });

  it("rejects relative regressions even below the absolute ceilings", () => {
    expect(performancePreserved(evidence(), evidence({ steadyP95Ms: 23, steadyP99Ms: 24 }))).toBe(false);
    expect(performancePreserved(evidence({ steadyP95Ms: 22, steadyP99Ms: 23 }),
      evidence({ steadyP50Ms: 21, steadyP95Ms: 22, steadyP99Ms: 23 }))).toBe(false);
  });

  it("checks representative rAF when supplied and never substitutes it for draw evidence", () => {
    const candidate = evidence();
    const mobile = candidate.environments[1]!;
    mobile.actionFrameCadence = {
      mode: "representative-action-raf", measuredMs: 2800, intervals: 168,
      medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 19.6, over33ms: 2, over50ms: 1,
    };
    expect(performancePreserved(evidence(), candidate)).toBe(true);
    mobile.actionFrameCadence.intervals = 100;
    mobile.actionFrameCadence.over33ms = 9;
    mobile.actionFrameCadence.over50ms = 8;
    expect(performancePreserved(evidence(), candidate)).toBe(true);
    mobile.actionFrameCadence.over50ms = 9;
    expect(performancePreserved(evidence(), candidate)).toBe(false);
    mobile.actionFrameCadence.over50ms = 0;
    delete mobile.frameTiming;
    expect(performancePreserved(evidence(), candidate)).toBe(false);
  });
});
