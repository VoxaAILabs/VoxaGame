import { describe, expect, it } from "vitest";
import type { RuntimeEnvironmentInfo } from "@pressmake/protocol";
import { assessRefinementPerformance, performancePreserved } from "./agent-turn.js";

type Timing = NonNullable<RuntimeEnvironmentInfo["frameTiming"]>;
const clean: Timing = {
  source: "webgpu-submit", firstSceneFrameMs: 410, frameCount: 180, steadyIntervals: 170,
  steadyP50Ms: 16.7, steadyP95Ms: 16.7, steadyP99Ms: 16.8, over50ms: 0,
};
const evidence = (mobile: Partial<Timing> = {}, desktop: Partial<Timing> = {}) => ({
  environments: (["desktop", "mobile"] as const).map((viewportId): RuntimeEnvironmentInfo => ({
    viewportId, viewportWidth: viewportId === "desktop" ? 1280 : 390, viewportHeight: viewportId === "desktop" ? 720 : 844,
    browserName: "chromium", browserVersion: "156", webgl2Available: true, renderMode: "hardware",
    gpuBackend: "apple metal-3", gameplayCanvasBackend: "webgpu",
    frameTiming: { ...clean, ...(viewportId === "mobile" ? mobile : desktop) },
  })),
});

describe("comparable relative refinement performance judgment", () => {
  const paced = (override: Partial<Timing> = {}) =>
    evidence(
      { steadyP50Ms: 33.3, steadyP95Ms: 35.6, steadyP99Ms: 80, over50ms: 20, ...override },
      { steadyP50Ms: 33.3, steadyP95Ms: 35.6, steadyP99Ms: 80, over50ms: 20, ...override },
    );

  it("allows equal 33.3ms host pacing with diagnostic telemetry while keeping clean 60Hz silent", () => {
    expect(assessRefinementPerformance(evidence(), evidence(), [])).toMatchObject({
      status: "passed", blocked: false, unverified: false, diagnosticSlow: false, feedback: "",
    });
    expect(assessRefinementPerformance(paced(), paced(), [])).toMatchObject({
      status: "passed", blocked: false, unverified: false, diagnosticSlow: true,
      feedback: expect.stringMatching(/Diagnostic only.*33\.3\/35\.6\/80ms.*20\/170/),
    });
    // Small relative jitter on a 33.3ms paced host passes without false positives.
    expect(assessRefinementPerformance(paced(), paced({ steadyP50Ms: 34.5, steadyP95Ms: 38, steadyP99Ms: 92, over50ms: 23 }), [])).toMatchObject({
      status: "passed", blocked: false,
    });
  });

  it("tolerates isolated minor jitter while blocking sustained P99 and hitch-ratio tail regressions", () => {
    // Run 2 compositor jitter & single isolated hitch on clean 60Hz baseline -> passes.
    expect(assessRefinementPerformance(
      evidence(),
      evidence({
        firstSceneFrameMs: 401.3, frameCount: 168, steadyIntervals: 163,
        steadyP50Ms: 16.4, steadyP95Ms: 19.6, steadyP99Ms: 42.4, over50ms: 1,
      }, {
        firstSceneFrameMs: 468.5, frameCount: 177, steadyIntervals: 172,
        steadyP50Ms: 16.7, steadyP95Ms: 19.2, steadyP99Ms: 39.0, over50ms: 0,
      }),
      [],
    )).toMatchObject({ status: "passed", blocked: false });

    // 1-2 frame GC jitter within viewport tail floor -> passes.
    expect(assessRefinementPerformance(
      evidence({ steadyIntervals: 100, steadyP99Ms: 20, over50ms: 0 }, { steadyIntervals: 100, steadyP99Ms: 18, over50ms: 0 }),
      evidence({ steadyIntervals: 100, steadyP50Ms: 18, steadyP95Ms: 21, steadyP99Ms: 68, over50ms: 4 },
        { steadyIntervals: 100, steadyP50Ms: 17.5, steadyP95Ms: 20, steadyP99Ms: 62, over50ms: 3 }),
      [],
    )).toMatchObject({ status: "passed", blocked: false });

    // Single-metric P99 tail regression on clean 60Hz baseline MUST be blocked!
    expect(assessRefinementPerformance(evidence(), evidence({ steadyP99Ms: 80, over50ms: 1 }), [])).toMatchObject({
      status: "regressed", blocked: true, repairDraft: true, feedback: expect.stringMatching(/mobile tail latency \(P99\) regressed/i),
    });
    expect(assessRefinementPerformance(evidence(), evidence({}, { steadyP99Ms: 72, over50ms: 1 }), [])).toMatchObject({
      status: "regressed", blocked: true, repairDraft: true, feedback: expect.stringMatching(/desktop tail latency \(P99\) regressed/i),
    });

    // Sustained hitch-ratio regression on clean 60Hz baseline MUST be blocked!
    expect(assessRefinementPerformance(evidence({ steadyIntervals: 100 }), evidence({ steadyIntervals: 100, over50ms: 9 }), [])).toMatchObject({
      status: "regressed", blocked: true, repairDraft: true, feedback: expect.stringMatching(/mobile hitch ratio regressed/i),
    });
    expect(assessRefinementPerformance(evidence({}, { steadyIntervals: 100 }), evidence({}, { steadyIntervals: 100, over50ms: 6 }), [])).toMatchObject({
      status: "regressed", blocked: true, repairDraft: true, feedback: expect.stringMatching(/desktop hitch ratio regressed/i),
    });

    // Sustained P99 & hitch-ratio regressions on an already-paced 33.3ms host MUST ALSO be blocked!
    expect(assessRefinementPerformance(paced(), paced({ steadyP99Ms: 135 }), [])).toMatchObject({
      status: "regressed", blocked: true, repairDraft: true, feedback: expect.stringMatching(/tail latency \(P99\) regressed/i),
    });
    expect(assessRefinementPerformance(paced(), paced({ over50ms: 36 }), [])).toMatchObject({
      status: "regressed", blocked: true, repairDraft: true, feedback: expect.stringMatching(/hitch ratio regressed/i),
    });
  });

  it("never silently passes missing, stripped, sparse, or incomparable timing samples", () => {
    // Missing candidate frameTiming on one viewport.
    const missingOne = evidence();
    delete missingOne.environments[1]!.frameTiming;
    expect(assessRefinementPerformance(evidence(), missingOne, [])).toMatchObject({
      status: "unverified", blocked: true, unverified: true, requiresRecapture: true,
      candidateTimingIncomplete: true, repairDraft: false,
      feedback: expect.stringMatching(/timing unverified.*mobile/i),
    });

    // Missing frameTiming on BOTH sides of a WebGPU capture.
    const missingBothBase = evidence();
    const missingBothCand = evidence();
    delete missingBothBase.environments[0]!.frameTiming;
    delete missingBothCand.environments[0]!.frameTiming;
    expect(assessRefinementPerformance(missingBothBase, missingBothCand, [])).toMatchObject({
      status: "unverified", blocked: true, unverified: true, repairDraft: false,
      baselineTimingIncomplete: true, candidateTimingIncomplete: true,
    });

    // Sparse intervals or stripped percentiles (steadyP50Ms / steadyP95Ms / steadyP99Ms).
    for (const bad of [
      { steadyIntervals: 4, steadyP50Ms: undefined },
      { steadyIntervals: 9 },
      { steadyP50Ms: undefined },
      { steadyP95Ms: undefined },
      { steadyP99Ms: undefined },
    ] as const) {
      expect(assessRefinementPerformance(evidence(), evidence(bad), [])).toMatchObject({
        status: "unverified", blocked: true, unverified: true, requiresRecapture: true, repairDraft: false,
      });
    }

    // Smooth rAF cannot hide deleted WebGPU draw timing.
    const rafOnly = evidence();
    delete rafOnly.environments[1]!.frameTiming;
    rafOnly.environments[1]!.actionFrameCadence = {
      mode: "representative-action-raf", measuredMs: 2000, intervals: 120,
      medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 16.7, over33ms: 0, over50ms: 0,
    };
    expect(assessRefinementPerformance(evidence(), rafOnly, [])).toMatchObject({
      status: "unverified", blocked: true, unverified: true, repairDraft: false,
    });
  });

  it("requires complete draw percentiles on both sides, including when both P99 values were stripped", () => {
    const incomplete = evidence({ steadyP99Ms: undefined });
    expect(assessRefinementPerformance(incomplete, evidence({ steadyP99Ms: 150 }), [])).toMatchObject({
      status: "unverified", blocked: true, baselineTimingIncomplete: true, repairDraft: false,
    });
    expect(assessRefinementPerformance(incomplete, incomplete, ["60 fps"])).toMatchObject({
      status: "unverified", blocked: true, requiresRecapture: true, candidateTimingIncomplete: true,
      requirementGaps: [{ viewport: "mobile", status: "unverified" }],
    });
  });

  it("judges hitch rates over comparable samples of different lengths, even with fewer total hitches", () => {
    const before = evidence({}, { steadyIntervals: 160, over50ms: 6, steadyP95Ms: 45, steadyP99Ms: 62 });
    const after = evidence({}, { steadyIntervals: 50, over50ms: 5, steadyP95Ms: 52, steadyP99Ms: 62 });
    expect(assessRefinementPerformance(before, after, [])).toMatchObject({
      status: "regressed", feedback: expect.stringContaining("desktop hitch ratio regressed"),
    });
    const cadence = {
      mode: "representative-action-raf" as const, measuredMs: 3000, intervals: 160,
      medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 45, over33ms: 10, over50ms: 6,
    };
    const prior = evidence();
    const next = evidence();
    prior.environments[0]!.actionFrameCadence = cadence;
    next.environments[0]!.actionFrameCadence = { ...cadence, intervals: 50, p95FrameIntervalMs: 52, over50ms: 5 };
    expect(assessRefinementPerformance(prior, next, [])).toMatchObject({
      status: "regressed", feedback: expect.stringContaining("desktop action hitch ratio regressed"),
    });
    delete next.environments[0]!.actionFrameCadence.over50ms;
    expect(assessRefinementPerformance(prior, next, [])).toMatchObject({ status: "unverified", requiresRecapture: true });
  });

  it("rejects backend downgrades hidden by stale submit timing and unknown-backend rAF-only samples", () => {
    const stale = evidence();
    stale.environments[0]!.gameplayCanvasBackend = "webgl2";
    expect(assessRefinementPerformance(evidence(), stale, ["60 fps"])).toMatchObject({
      status: "incompatible", blocked: true, repairDraft: false,
      requirementGaps: [{ status: "unverified", viewport: "desktop" }],
    });
    const stripped = evidence();
    const env = stripped.environments[0]!;
    delete env.gameplayCanvasBackend;
    delete env.frameTiming;
    env.actionFrameCadence = {
      mode: "representative-action-raf", measuredMs: 2000, intervals: 120,
      medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 17, over33ms: 0, over50ms: 0,
    };
    expect(assessRefinementPerformance(stripped, stripped, [])).toMatchObject({ status: "unverified", blocked: true });
  });

  it("uses landscape mobile evidence for the mobile floor and compares each captured viewport", () => {
    const prior = evidence();
    const next = evidence({ steadyP50Ms: 33.3, steadyP95Ms: 34, steadyP99Ms: 35 });
    prior.environments[1]!.viewportId = next.environments[1]!.viewportId = "mobile-landscape";
    expect(assessRefinementPerformance(prior, prior, ["60 fps"])).toMatchObject({ status: "passed" });
    expect(assessRefinementPerformance(prior, next, ["mobile 60 fps"])).toMatchObject({
      status: "requirement_unmet", requirementGaps: [{ viewport: "mobile", measuredFps: 30 }],
    });
    prior.environments.push(evidence().environments[1]!);
    next.environments.push(evidence().environments[1]!);
    expect(assessRefinementPerformance(prior, next, [])).toMatchObject({ status: "regressed" });
  });

  it("enforces explicit global and per-viewport FPS requirements without cross-viewport bleed", () => {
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

    // Split targets in one English clause ("desktop 60 fps and mobile 30 fps") MUST scope each viewport independently!
    const split = evidence({ steadyP50Ms: 33.3, steadyP95Ms: 34, steadyP99Ms: 35 });
    expect(assessRefinementPerformance(split, split, ["desktop 60 fps and mobile 30 fps"])).toMatchObject({
      status: "passed", blocked: false, requirementGaps: [],
    });
    expect(assessRefinementPerformance(split, split, ["desktop 60 fps and mobile 60 fps"])).toMatchObject({
      status: "requirement_unmet", blocked: true, repairDraft: true,
      requirement: expect.stringMatching(/mobile cannot verify the requested 60 fps/i),
    });
    expect(assessRefinementPerformance(split, split, ["桌面保持60帧，手机每秒30帧"]).blocked).toBe(false);
    expect(assessRefinementPerformance(split, split, ["手机帧率至少60"]).blocked).toBe(true);
    expect(assessRefinementPerformance(split, split, ["60 fps if possible"]).blocked).toBe(false);
    expect(assessRefinementPerformance(split, split, ["每秒60个粒子"]).blocked).toBe(false);
  });

  it("blocks 16.7 -> 33.3 slowdown, action cadence regressions, hardware downgrades, and incompatible WebGPU sources", () => {
    const beforeAction = evidence();
    const afterAction = evidence();
    const action = {
      mode: "representative-action-raf" as const, measuredMs: 2000,
      medianFrameIntervalMs: 16.7, p95FrameIntervalMs: 17, intervals: 120, over33ms: 0, over50ms: 0,
    };
    beforeAction.environments[0]!.actionFrameCadence = action;
    afterAction.environments[0]!.actionFrameCadence = { ...action, intervals: 60, medianFrameIntervalMs: 33.3, p95FrameIntervalMs: 34 };
    expect(assessRefinementPerformance(beforeAction, afterAction, [])).toMatchObject({
      status: "regressed", blocked: true, feedback: expect.stringContaining("desktop action cadence regressed"),
    });

    for (const view of [0, 1]) {
      const candidate = evidence();
      const env = candidate.environments[view]!;
      env.frameTiming = { ...clean, steadyP50Ms: 33.3, steadyP95Ms: 34, steadyP99Ms: 35 };
      expect(assessRefinementPerformance(evidence(), candidate, [])).toMatchObject({
        status: "regressed", blocked: true, repairDraft: true,
        feedback: expect.stringContaining(env.viewportId + " draw cadence regressed"),
      });
      env.frameTiming = { ...clean, steadyP95Ms: 50, steadyP99Ms: 51 };
      expect(assessRefinementPerformance(evidence(), candidate, []).blocked).toBe(true);
      env.frameTiming = { ...clean, source: "webgl-default-draw" };
      expect(assessRefinementPerformance(evidence(), candidate, [])).toMatchObject({
        status: "incompatible", blocked: true, repairDraft: false,
      });
      env.frameTiming = clean;
      env.renderMode = "software";
      expect(assessRefinementPerformance(evidence(), candidate, [])).toMatchObject({
        status: "incompatible", blocked: true, repairDraft: false,
      });
      candidate.environments.splice(view, 1);
      expect(assessRefinementPerformance(evidence(), candidate, [])).toMatchObject({
        status: "incompatible", blocked: true, repairDraft: false,
      });
    }
  });
});

describe("strict offscreen performance diagnostics (performancePreserved)", () => {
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
