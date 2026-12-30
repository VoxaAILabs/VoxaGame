import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import { parseRenderObservation } from "./scene-audit.js";
import path from "node:path";
import {
  VISUAL_CRAFT_POLICY,
  evaluatePromotionGate,
  isVisuallyDeliverable,
  resolveProjectSceneAuditPolicy,
  resolveVisualDeliveryStatus,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { deflateSync } from "node:zlib";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import * as pngDecoder from "./png.js";
import type { GameSnapshot, PlaytestProfile, RuntimeEnvironmentInfo } from "@pressmake/protocol";
import { chromium, chromiumPlatformArgs, chromiumRenderingArgs, resolveChromiumBinary, resolveRunnerWebglPolicy } from "./browser.js";
import {
  ACTION_CONTROL_END_TICK, actionRecordingEndTick, finalizeGatedEvidence, navigationFailure,
  inPageQualityInputTarget, withQualityGameplayInput,
} from "./core-assertions.js";
import {
  IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN, createEmptySceneAuditReport,
  analyzePngVisualMetrics, applyHostAudioObservation, applyRepresentativeAudioFallback, assessViewportQuality, collectViewportQuality, computePngMotionDelta, computeViewportFrameMotionStats, evaluateDeliverableQuality, persistViewportQualityFrames,
  assessVisualCraft, type ViewportQuality,
} from "./quality-gate.js";
import type { HostAudioObservation, RepresentativeAudio } from "./representative-audio.js";

it("exercises a visible author-defined touch movement control instead of an inert canvas", async () => {
  class Canvas {}
  const button = {
    getBoundingClientRect: () => ({ left: 60, top: 600, width: 40, height: 40 }),
    contains: (hit: unknown) => hit === button,
  };
  const context = createContext({
    HTMLCanvasElement: Canvas,
    innerWidth: 390,
    document: {
      querySelectorAll: (selector: string) => selector.includes("move-forward") ? [button] : [],
      elementFromPoint: () => button,
    },
  });
  const target = runInContext(inPageQualityInputTarget(true), context);
  expect(target).toEqual({ x: 80, y: 622, endX: 80, endY: 622, heldMovement: true });
  vi.useFakeTimers();
  try {
    const send = vi.fn(async () => {});
    const observe = vi.fn(async () => {});
    const probe = withQualityGameplayInput(send, target, true, observe);
    await vi.advanceTimersByTimeAsync(100);
    expect(observe).toHaveBeenCalledOnce();
    expect(send.mock.calls).toEqual([["Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x: 80, y: 622, id: 1 }],
    }]]);
    await vi.advanceTimersByTimeAsync(240);
    await probe;
    expect(send).toHaveBeenLastCalledWith("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    send.mockClear();

    // Slow software-WebGL observation (>340ms) MUST keep held movement pressed until observe() completes!
    let finishSlowObserve!: () => void;
    const slowObserve = vi.fn(() => new Promise<void>((resolve) => { finishSlowObserve = resolve; }));
    const slowProbe = withQualityGameplayInput(send, target, true, slowObserve);
    await vi.advanceTimersByTimeAsync(900);
    expect(slowObserve).toHaveBeenCalledOnce();
    expect(send.mock.calls).toEqual([["Input.dispatchTouchEvent", {
      type: "touchStart", touchPoints: [{ x: 80, y: 622, id: 1 }],
    }]]);
    finishSlowObserve();
    await slowProbe;
    expect(send).toHaveBeenLastCalledWith("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    send.mockClear();
    observe.mockClear();
    await withQualityGameplayInput(send, null, true, observe);
    expect(send).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("releases mobile input and clears its timer on rejected or cancelled observations", async () => {
  vi.useFakeTimers();
  try {
    const target = { x: 80, y: 622, endX: 80, endY: 622, heldMovement: true };
    const end = ["Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] }];
    const send = vi.fn(async () => {});
    const error = new Error("capture timed out");
    await expect(withQualityGameplayInput(send, target, true, async () => { throw error; })).rejects.toBe(error);
    expect(send.mock.calls.at(-1)).toEqual(end);
    expect(vi.getTimerCount()).toBe(0);

    send.mockClear();
    const abort = new AbortController();
    const observe = vi.fn(() => new Promise<void>(() => {}));
    const probe = withQualityGameplayInput(send, target, true, observe, abort.signal);
    const rejected = expect(probe).rejects.toMatchObject({ name: "AbortError" });
    await vi.advanceTimersByTimeAsync(80);
    expect(observe).toHaveBeenCalledOnce();
    abort.abort();
    await rejected;
    expect(send.mock.calls.at(-1)).toEqual(end);
    expect(vi.getTimerCount()).toBe(0);

    send.mockClear();
    send.mockRejectedValueOnce(error);
    await expect(withQualityGameplayInput(send, target, true, observe)).rejects.toBe(error);
    expect(send.mock.calls.at(-1)).toEqual(end);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function encodeSyntheticPng(width: number, height: number, pixelFn: (x: number, y: number) => [number, number, number], channels = 4): Buffer {
  const sig = Buffer.from("89504e470d0a1a0a", "hex");
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA
  const raw = Buffer.alloc((width * channels + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * channels + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const [r, g, b] = pixelFn(x, y);
      const o = rowStart + 1 + x * channels;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
      if (channels === 4) raw[o + 3] = 255;
    }
  }
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeRichScenePng(shiftX: number): Buffer {
  return encodeSyntheticPng(96, 54, (x, y) => {
    if (y < 24) {
      // Sky gradient + sun disc
      const t = y / 24;
      return [Math.round(24 + t * 170), Math.round(60 + t * 155), Math.round(135 + t * 115)];
    }
    // Snow/desert terrain waves + hero silhouette shifting horizontally
    const wave = Math.sin((x + shiftX) * 0.25 + y * 0.12) * 28;
    const isHero = Math.abs(x - (48 + shiftX)) < 6 && y >= 28 && y <= 44;
    if (isHero) return [245, 78, 42];
    return [
      Math.max(0, Math.min(255, Math.round(215 + wave))),
      Math.max(0, Math.min(255, Math.round(182 + wave))),
      Math.max(0, Math.min(255, Math.round(138 + wave * 0.7))),
    ];
  });
}

function makeFlatGrayboxPng(): Buffer {
  return encodeSyntheticPng(96, 54, (x, y) => {
    if (x >= 44 && x <= 52 && y >= 24 && y <= 32) return [120, 120, 120];
    return [96, 96, 96];
  });
}

const DIGEST = "a".repeat(64);
const pair = { playingTick: 15, actionTick: 44, playingViewport: "desktop", actionViewport: "desktop", inputExercised: true } as const;
const BLANK_PROFILE: PlaytestProfile = {
  engineId: "three-3d",
  skeletonId: "blank",
  viewports: [
    { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true },
  ],
  mandatoryAssertions: [],
  gameplayMode: "generic-interactive",
  bootTimeoutMs: 12000,
  requiresWebGL: false,
  requiresPressMakeHook: true,
  defaultSeed: 42,
  defaultSceneId: "main",
};
const environments: RuntimeEnvironmentInfo[] = BLANK_PROFILE.viewports.map(vp => ({
  browserName: "chromium", browserVersion: "136", gpuBackend: "Apple M5 Pro", renderMode: "hardware",
  webgl2Available: true, gameplayCanvasBackend: "webgpu", viewportId: vp.id,
  viewportWidth: vp.width, viewportHeight: vp.height,
}));

it("checks responsive touch layouts at 844x390 in full quality collection and preserves the runner evidence binding", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const errors: string[] = [];
    page.on("console", msg => { if (msg.type() === "error") errors.push(msg.text()); });
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta name="pressmake-viewport-mode" content="responsive">
      <style>
        #mute { position:fixed; top:60px; right:15px; width:44px; height:44px }
        @media (orientation:landscape) and (width:844px) and (height:390px) {
          #mute { right:max(25px,env(safe-area-inset-left)) }
          #mute.safe { right:var(--pm-safe-area-inset-right, 0px) }
        }
      </style><button id="mute" data-pm-control="mute">M</button>
      <script>
        let tick = 1;
        window.__PRESSMAKE__ = { getSnapshot: () => ({
          schemaVersion:1, seed:42, sceneId:"main", phase:"playing", tick:tick++, metrics:{}, objects:[], recentEvents:[]
        }), step: n => { tick += n } };
      </script>`);
    const profile: PlaytestProfile = { ...BLANK_PROFILE, engineId: "phaser-2d", requireAudioResponse: false };
    const run = (p = profile, viewport: "desktop" | "mobile" = "mobile", hasTouch = viewport === "mobile") =>
      collectViewportQuality({
        viewport, hasTouch, profile: p, seed: 42, artifactDigestHex: DIGEST,
        evaluate: script => page.evaluate(script), capture: async () => undefined,
      });
    const failed = await run();
    expect(failed.landscapeSafeArea).toMatchObject([
      { safeRectCss: [47, 0, 750, 369], safeAreaViolations: [] },
      { safeRectCss: [0, 0, 797, 369], safeAreaViolations: [{ target: "mute", edge: "right", overlapPx: 22 }] },
      { safeRectCss: [47, 0, 797, 369], safeAreaViolations: [] },
    ]);
    expect(failed.uiLayoutAudit).toMatchObject({
      passed: false, viewport: "mobile", dimensions: { safeArea: "failed" },
      findings: [{ code: "SAFE_AREA_VIOLATION", viewport: "mobile-landscape", target: "mute", severity: "blocking" }],
    });
    expect(failed.uiLayoutAudit?.findings?.[0]?.tick).toEqual(failed.uiLayoutAudit?.tick);
    const evidence = finalizeGatedEvidence({
      evidenceId: "ev-landscape", artifactDigestHex: DIGEST, suiteVersion: "2.0.0", profile,
      seed: 42, startSceneId: "main", environments, assertions: [], qualityRuns: [failed],
      contactSheetPaths: ["frames/desktop.png", "frames/mobile.png"], tracePath: "trace.json", durationMs: 500,
      consoleErrors: [], waivedConsoleErrors: [], pageErrors: [], allViewportsDetectedHook: true,
    });
    expect(evidence.promotable).toBe(false);
    expect(evidence.assertions).toContainEqual(expect.objectContaining({
      id: "ui_layout_audit", mandatory: true, passed: false, message: expect.stringContaining("mobile-landscape"),
    }));
    expect(evidence.qualityAssessment?.uiLayoutFixHints).toMatchObject([
      { viewport: "mobile", code: "SAFE_AREA_VIOLATION", target: "mute", safeRectCss: [0, 0, 797, 369],
        hint: expect.stringContaining("22px") },
    ]);
    await page.locator("#mute").evaluate(el => el.classList.add("safe"));
    const clean = await run();
    expect(clean.landscapeSafeArea).toHaveLength(3);
    expect(clean.uiLayoutAudit).toMatchObject({ passed: true, findings: [] });
    expect(await page.locator("iframe").count()).toBe(0);
    expect(await page.evaluate(() => [innerWidth, innerHeight, document.documentElement.getAttribute("style")])).toEqual([390, 844, null]);
    await page.locator("#mute").evaluate(el => el.classList.remove("safe"));
    for (const exempt of [
      await run({ ...profile, viewports: profile.viewports.slice(0, 1) }, "desktop"),
      await run(profile, "mobile", false),
      await run({ ...profile, mobileControlProfile: { paradigm: "direct-manipulation", orientation: "portrait" } }),
    ]) expect(exempt.landscapeSafeArea).toBeUndefined();
    await page.evaluate(() => document.documentElement.setAttribute("data-pressmake-viewport-mode", "portrait"));
    expect((await run()).landscapeSafeArea).toBeUndefined();
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-pressmake-viewport-mode");
      document.querySelector('meta[name="pressmake-viewport-mode"]')?.remove();
    });
    expect((await run()).landscapeSafeArea).toBeUndefined();
    await page.addStyleTag({ content: "@media (pointer:coarse) { #mute { color:navy } } @media (orientation:portrait) { #mute { top:60px } }" });
    expect((await run()).uiLayoutAudit?.passed).toBe(false);
    await page.evaluate(() => document.documentElement.setAttribute("data-pressmake-orientation", "portrait"));
    expect((await run()).landscapeSafeArea).toBeUndefined();
    await page.evaluate(() => {
      document.documentElement.removeAttribute("data-pressmake-orientation");
      document.querySelector("style:last-of-type")?.remove();
      document.querySelector("#mute")?.setAttribute("data-voxa-action", "mute");
    });
    await page.addStyleTag({ content: "@media (pointer:coarse), (max-width:800px) { #mute { top:60px } } @media (min-width:801px) { #mute { color:red } }" });
    expect((await run()).landscapeSafeArea).toHaveLength(3);
    expect(errors).toEqual([]);
  } finally { await browser.close(); }
}, 15000);

const BASE_RUNTIME = {
  heroAssetKind: "glb", iblLoaded: true,
  rendererBackend: "webgpu", renderMode: "hardware", gpuRenderer: "Apple GPU",
  audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioPeakDelta: .12,
  tuningDeltas: { carveSpeed: 6, turnGrip: 20, kiteLift: 3, vfxIntensity: 20, reducedMotion: 2 },
  degraded: false,
  degradedReason: null,
  visibleActorCount: 1,
  activeBoneCount: 36,
  animatedBoneDelta: 0.42,
  footSlipMeters: 0.02,
  surfaceTrailPoints: 34,
  contactEventsCount: 18,
  renderObservation: parseRenderObservation({ renderObservation: { contacts: { observed: 1, accepted: 1, unmatched: 0 } } }),
  audioMuted: false,
  audioActiveCues: 4,
  audioWindLevel: 0.26,
  frameTimeP95Ms: 14.2,
  tuningDeltaMagnitude: 0.48,
};

describe("Layer 4 — Deliverable Quality Gate & 5 Degradation Controls", () => {
  it("promotes a high-craft WebGPU/WebGL run with animation, trails, audio, and live tuning to deliverable", () => {
    const res = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      requireHardwareBackend: true,
      requireAudioResponse: true,
      requireTuningSensitivity: true,
      frames: { ...pair,
        playingPng: makeRichScenePng(0),
        actionPng: makeRichScenePng(10),
      },
      runtime: BASE_RUNTIME,
    });
    expect(res.tier).toBe("deliverable");
    expect(res.score0to10).toBeGreaterThanOrEqual(8.5);
    expect(res.rejectionReasons).toEqual([]);
  });

  it("accurately catches and rejects all 5+1 degradation controls (frozen rig, no trails, muted audio, graybox, degraded fallback, dead slider)", () => {
    const richFrames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };

    // Control 1: Frozen skeleton
    const frozenRig = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, animatedBoneDelta: 0 },
    });
    expect(frozenRig.tier).not.toBe("deliverable");
    expect(frozenRig.rejectionReasons.some((r) => r.startsWith("actor_animation_and_contact:"))).toBe(true);

    const unpaired = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "slope-glide-3d",
      requiresSurfaceTrails: true, frames: richFrames,
      runtime: { ...BASE_RUNTIME, renderObservation: parseRenderObservation({
        renderObservation: { contacts: { accepted: 0, unmatched: 18, observed: 18 } },
      }) },
    });
    expect(unpaired.checks.find(c => c.id === "surface_feedback_and_trails")?.passed).toBe(false);

    // Control 2: Surface trails disabled
    const noTrails = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, surfaceTrailPoints: 0 },
    });
    expect(noTrails.tier).not.toBe("deliverable");
    expect(noTrails.rejectionReasons.some((r) => r.startsWith("surface_feedback_and_trails:"))).toBe(true);

    // Control 3: Muted / dead audio
    const deadAudio = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, audioMuted: true, audioActiveCues: 0, audioWindLevel: 0 },
    });
    expect(deadAudio.tier).not.toBe("deliverable");
    expect(deadAudio.rejectionReasons.some((r) => r.startsWith("audio_responsiveness:"))).toBe(true);

    // Control 4: Flat graybox frame
    const graybox = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      frames: { ...pair, playingPng: makeFlatGrayboxPng(), actionPng: makeFlatGrayboxPng() },
      runtime: BASE_RUNTIME,
    });
    expect(graybox.tier).toBe("graybox_rejected");
    expect(graybox.rejectionReasons.some((r) => r.startsWith("visual_non_graybox_variance:"))).toBe(true);

    // Control 5: Forced degraded Canvas2D fallback
    const degraded = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      requireHardwareBackend: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, rendererBackend: "canvas2d", degraded: true, degradedReason: "forced-fallback" },
    });
    expect(degraded.tier).toBe("graybox_rejected");
    expect(degraded.rejectionReasons.some((r) => r.startsWith("runtime_backend_verified:"))).toBe(true);

    // Control 6: Dead disconnected tuning slider
    const deadSlider = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "slope-glide-3d",
      requiresAnimatedRig: true,
      requiresSurfaceTrails: true,
      requireTuningSensitivity: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, tuningDeltas: { ...BASE_RUNTIME.tuningDeltas, kiteLift: 0 } },
    });
    expect(deadSlider.tier).not.toBe("deliverable");
    expect(deadSlider.rejectionReasons.some((r) => r.startsWith("tuning_slider_sensitivity:"))).toBe(true);
  });
});

it("requires distinct same-viewport gameplay ticks and grounded telemetry even when flags are absent", () => {
  const gate = (frames: Parameters<typeof evaluateDeliverableQuality>[0]["frames"], runtime = BASE_RUNTIME) =>
    evaluateDeliverableQuality({ artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId: "slope-glide-3d", frames, runtime });
  const frames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };
  expect(gate({ menuPng: frames.playingPng }).tier).toBe("unverified");
  expect(gate({ ...frames, actionTick: pair.playingTick }).tier).toBe("unverified");
  expect(gate({ ...frames, actionViewport: "mobile" }).tier).toBe("unverified");
  expect(gate(frames, { ...BASE_RUNTIME, gpuRenderer: "ANGLE (SwiftShader)" }).tier).toBe("graybox_rejected");
  const missing = evaluateDeliverableQuality({ artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId: "slope-glide-3d",
    requiresAnimatedRig: false, frames, runtime: { ...BASE_RUNTIME, footSlipMeters: null } });
  expect(missing.tier).toBe("unverified");
});

it("keeps the idle and real-input recordings comparable even when input arrives after the old window", () => {
  expect(actionRecordingEndTick(6, 10)).toBe(28);
  const delayedEnd = actionRecordingEndTick(46, 56);
  expect(delayedEnd).toBe(74);
  expect(ACTION_CONTROL_END_TICK).toBeGreaterThanOrEqual(delayedEnd);
});

it("decodes RGB and RGBA identically and rejects mismatched motion captures", () => {
  const solid = () => [85, 190, 22] as [number, number, number];
  const rgb = encodeSyntheticPng(50, 31, solid, 3), rgba = encodeSyntheticPng(50, 31, solid);
  expect(analyzePngVisualMetrics(rgb)).toEqual(analyzePngVisualMetrics(rgba));
  expect(analyzePngVisualMetrics(rgb)).toMatchObject({ distinctColorBins: 1, lumaStdDev: 0 });
  expect(computePngMotionDelta(rgb, rgba)).toBe(0);
  expect(() => computePngMotionDelta(rgb, encodeSyntheticPng(49, 31, solid))).toThrow(/dimensions/);
});

it("decodes each native capture once per gate or craft evaluation and revalidates reused buffers", () => {
  const playingPng = encodeSyntheticPng(233, 117, (x, y) => [x, y, x ^ y], 3);
  const actionPng = encodeSyntheticPng(237, 123, (x, y) => [y, x, (x + y) % 256]);
  const frames = { ...pair, playingPng, actionPng };
  const gate = () => evaluateDeliverableQuality({
    artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId: "street-racer-3d", frames, runtime: BASE_RUNTIME,
  });
  const metrics = [playingPng, actionPng].map(analyzePngVisualMetrics);
  const motion = computeViewportFrameMotionStats(playingPng, actionPng);
  const decode = vi.spyOn(pngDecoder, "decodeStandardPngRgba");
  const expectSinglePair = () => {
    expect(decode).toHaveBeenCalledTimes(2);
    expect(decode.mock.calls[0]![0]).toBe(playingPng);
    expect(decode.mock.calls[1]![0]).toBe(actionPng);
  };
  try {
    const quality = gate();
    expectSinglePair();
    expect(quality.checks.find(c => c.id === "visual_non_graybox_variance")?.detail).toBe(
      `desktop ticks 15/44, motion=${motion.meanDelta}, changed=${motion.changedPixelRatio}, maxDelta=${motion.maxPixelDelta}` +
      `, color bins=${metrics.map(m => m.distinctColorBins).join("/")}, luminance spread=${metrics.map(m => m.lumaStdDev).join("/")}` +
      `, rgb spread=${metrics.map(m => m.rgbStdDev).join("/")}, luma range=${metrics.map(m => m.lumaDynamicRange).join("/")}` +
      `, nonblack=${metrics.map(m => m.nonBlackRatio).join("/")}`,
    );

    decode.mockClear();
    const craft = assessVisualCraft({
      ...BLANK_PROFILE, viewports: BLANK_PROFILE.viewports.slice(0, 1), lookPreset: "standard-pbr",
    }, quality, [{
      viewport: "desktop", frames, runtime: BASE_RUNTIME,
      capturedFrames: {
        playing: { tick: pair.playingTick, path: "playing.png", sha256Hex: sha256Hex(playingPng) },
        action: { tick: pair.actionTick, path: "action.png", sha256Hex: sha256Hex(actionPng) },
      },
    }]);
    expect(craft?.subscores.motionEffects).toBe(100);
    expectSinglePair();

    actionPng[42] = actionPng[42]! ^ 1;
    expect(gate().checks.find(c => c.id === "visual_non_graybox_variance")).toMatchObject({
      passed: false, detail: expect.stringContaining("Invalid PNG IDAT checksum"),
    });
    playingPng[0] = 0;
    expect(gate().checks.find(c => c.id === "visual_non_graybox_variance")).toMatchObject({
      passed: false, detail: expect.stringContaining("Invalid PNG screenshot signature"),
    });
  } finally {
    decode.mockRestore();
  }
});

it("decodes three idle-controlled captures once each and rejects invalid idle images", () => {
  const playingPng = makeRichScenePng(0), actionPng = makeRichScenePng(10);
  const gate = (idlePng: Buffer) => evaluateDeliverableQuality({
    artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId: "street-racer-3d",
    visualGateMode: "visual-review-v2", frames: { ...pair, playingPng, actionPng, idlePng }, runtime: BASE_RUNTIME,
  }).checks.find(c => c.id === "visual_non_graybox_variance")!.detail;
  const decode = vi.spyOn(pngDecoder, "decodeStandardPngRgba");
  try {
    expect(gate(Buffer.from(playingPng))).toContain("idle-controlled local patch=");
    expect(decode).toHaveBeenCalledTimes(3);
    expect(gate(playingPng.subarray(0, -2))).toContain("Truncated PNG");
    expect(gate(encodeSyntheticPng(95, 54, () => [0, 0, 0]))).toContain("Mismatched idle frame dimensions");
  } finally {
    decode.mockRestore();
  }
});

it("supports Blank/custom Three.js 3D projects with attachmentErrorMeters and rejects unverified unknown archetypes", () => {
  const frames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };
  const { footSlipMeters: _omit, ...vehicleBase } = BASE_RUNTIME;
  const ocean = evaluateDeliverableQuality({
    artifactDigestHex: DIGEST,
    suiteVersion: "2.0.0",
    archetypeId: "ocean-skiff-3d",
    requiresAnimatedRig: true,
    requiresSurfaceTrails: true,
    frames,
    runtime: { ...vehicleBase, attachmentErrorMeters: 0.08 },
  });
  expect(ocean.tier).toBe("deliverable");
  expect(ocean.score0to10).toBe(10);

  const blankProfileAssessment = assessViewportQuality(
    DIGEST,
    "2.0.0",
    {
      ...BLANK_PROFILE,
      viewports: BLANK_PROFILE.viewports.slice(0, 1),
      requireHardware3D: true,
    },
    environments.slice(0, 1),
    [{
      viewport: "desktop",
      frames,
      runtime: {
        ...vehicleBase,
        activeBoneCount: 0,
        animatedBoneDelta: 0,
        surfaceTrailPoints: 18,
        contactEventsCount: 6,
      },
    }],
    true,
  );
  expect(blankProfileAssessment.archetypeId).toBe("custom-3d-runtime");
  expect(blankProfileAssessment.tier).toBe("deliverable");
  expect(blankProfileAssessment.score0to10).toBe(10);

  const unknown = evaluateDeliverableQuality({
    artifactDigestHex: DIGEST,
    suiteVersion: "2.0.0",
    archetypeId: "not-registered",
    frames,
    runtime: BASE_RUNTIME,
  });
  expect(unknown.tier).toBe("unverified");
});

it("requires the same rig, trail, audio, and canvas evidence on every custom viewport", () => {
  const runs: ViewportQuality[] = BLANK_PROFILE.viewports.map(({ id }) => ({
    viewport: id, runtime: BASE_RUNTIME,
    frames: { ...pair, playingViewport: id, actionViewport: id, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) },
  }));
  const assess = (envs = environments, observations = runs, profile = BLANK_PROFILE) =>
    assessViewportQuality(DIGEST, "2", profile, envs, observations, true);
  expect(assess().tier).toBe("deliverable");
  const desktop = runs[0]!, mobile = runs[1]!;
  const { surfaceTrailPoints, contactEventsCount, ...noTrail } = mobile.runtime;
  expect(assess(environments, [desktop, { ...mobile, runtime: noTrail }]).tier).toBe("deliverable");
  const missing = assess(environments, [desktop, { ...mobile, runtime: noTrail }], { ...BLANK_PROFILE, requiresSurfaceTrails: true });
  expect(missing.tier).toBe("unverified");
  expect(missing.checks.find(c => c.id === "surface_feedback_and_trails")).toMatchObject({ required: true, passed: false });
  expect(missing.rejectionReasons.join("\n")).toMatch(/mobile: surface_feedback_and_trails/);
  const { footSlipMeters, animatedBoneDelta, activeBoneCount, ...noRig } = mobile.runtime;
  expect(assess(environments, [desktop, { ...mobile, runtime: noRig }]).tier).toBe("unverified");
  const { gameplayCanvasBackend, ...capabilityOnly } = environments[1]!;
  expect(assess([environments[0]!, capabilityOnly]).tier).toBe("unverified");
  expect(assess(environments.slice(0, 1)).tier).toBe("unverified");
  expect(assess([environments[0]!, { ...environments[1]!, gameplayCanvasBackend: "canvas2d" }]).tier).toBe("graybox_rejected");
  expect(assess(environments, [desktop, { ...mobile, frames: { ...mobile.frames, inputExercised: false } }]).tier).toBe("unverified");
  const { audioCueCount, ...noAudio } = mobile.runtime;
  expect(assess(environments, [desktop, { ...mobile, runtime: noAudio }]).tier).toBe("unverified");
  expect(assess(environments, runs, { ...BLANK_PROFILE, archetypeId: "street-racer-3d", skeletonId: "sand-kite-rescue" }))
    .toMatchObject({ archetypeId: "street-racer-3d", tier: "deliverable" });
});

it("enforces the required contact type and checks both metrics when present", () => {
  const frames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };
  const assess = (archetypeId: string, runtime: Parameters<typeof evaluateDeliverableQuality>[0]["runtime"]) =>
    evaluateDeliverableQuality({ artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId, frames, runtime });
  expect(assess("slope-glide-3d", { ...BASE_RUNTIME, footSlipMeters: null, attachmentErrorMeters: 0.01 }).tier).toBe("unverified");
  expect(assess("ocean-skiff-3d", BASE_RUNTIME).tier).toBe("unverified");
  expect(assess("ocean-skiff-3d", { ...BASE_RUNTIME, attachmentErrorMeters: 0.255 }).tier).toBe("playable_needs_polish");
  expect(assess("ocean-skiff-3d", { ...BASE_RUNTIME, footSlipMeters: 0.145, attachmentErrorMeters: 0.15 }).tier).toBe("playable_needs_polish");
});

it.each([false, true])("collects mid-action audio and captures a playing frame before a short run ends (step=%s)", async hasStep => {
  let tick = 4;
  let requestedFrame = 0;
  let nativeInputHeld = false;
  const nativeInput = vi.fn(async (observe: () => Promise<void>) => {
    nativeInputHeld = true;
    await observe();
    nativeInputHeld = false;
  });
  const actions: Record<string, boolean>[] = [];
  const raf = new Map<number, () => void>();
  const context = createContext({
    __PRESSMAKE__: {
      ...(hasStep ? {
        step(ticks: number, input: Record<string, boolean>) {
          tick += ticks;
          actions.push(input);
        },
      } : {}),
      getSnapshot(): GameSnapshot {
        return {
          schemaVersion: 1, phase: tick < 8 ? "playing" : "cleared",
          tick, seed: 42, sceneId: "main", recentEvents: [], objects: [],
          metrics: {
            audioContextState: "running", audioMuted: false, audioUnlocked: true,
            audioOutputPeak: 0.1, audioPeakDelta: tick === 5 ? 0.21 : 0,
            audioCueCount: tick === 5 ? 12 : 10,
          },
        };
      },
    },
    requestAnimationFrame(callback: () => void) { raf.set(++requestedFrame, callback); return requestedFrame; },
    cancelAnimationFrame(id: number) { raf.delete(id); },
    setTimeout(finish: () => void) {
      if (nativeInputHeld) tick++;
      const callbacks = [...raf.values()];
      raf.clear();
      for (const callback of callbacks) callback();
      finish();
    },
  });
  context.window = context;
  const run = await collectViewportQuality({
    viewport: "desktop", profile: BLANK_PROFILE, seed: 42, withGameplayInput: nativeInput,
    evaluate: async script => runInContext(script, context) as unknown,
    capture: async label => makeRichScenePng(label === "playing" ? 0 : 10),
  });
  if (hasStep) expect(actions[0]).toMatchObject({ right: true, throttle: true, boost: true });
  expect(nativeInput).toHaveBeenCalledTimes(hasStep ? 0 : 1);
  expect(run.frames).toMatchObject({ playingTick: 4, actionTick: 5, inputExercised: true });
  expect(run.frames.actionPng).toBeDefined();
  expect(run.runtime).toMatchObject({ audioCueCount: 2, audioPeakDelta: 0.21 });
});

it.each(["ready", "timeout", "restarted"] as const)("respects the mobile probe's pre-input wait after restart (%s)", async scenario => {
  let tick = 46;
  const inputAt: number[] = [];
  const captured: number[] = [];
  const context = createContext({
    __PRESSMAKE__: {
      getSnapshot: () => ({
        schemaVersion: 1, phase: "playing", tick, seed: 42, sceneId: "main", recentEvents: [], objects: [],
        metrics: { ready: scenario !== "timeout" && (tick >= 112 || tick < 46) },
      }),
    },
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    setTimeout(done: () => void) {
      tick = scenario === "restarted" ? 0 : tick + 11;
      done();
    },
  });
  context.window = context;
  const run = await collectViewportQuality({
    viewport: "mobile", seed: 42, profile: {
      ...BLANK_PROFILE, skeletonId: "reedlight-post", experienceProbe: {
        action: "Start moving", expected: "Leaves the start", desktop: [{ type: "key", code: "ArrowUp" }],
        mobile: [
          { type: "wait", until: { condition: { metric: "ready", operator: "eq", value: true }, timeoutMs: 500 } },
          { type: "multiTap", points: [{ target: "move-forward" }], holdMs: 500 },
        ],
      },
    },
    evaluate: async script => runInContext(script, context) as unknown,
    withGameplayInput: async observe => { inputAt.push(tick); await observe(); },
    capture: async label => {
      captured.push(tick);
      return makeRichScenePng(label === "action" && inputAt[0] === 112 ? 10 : 0);
    },
  });
  if (scenario === "ready") {
    expect(inputAt).toEqual([112]);
    expect(captured[0]).toBe(112);
    expect(run.frames.actionTick).toBeGreaterThan(112);
    expect(run.frames.inputExercised).toBe(true);
  } else {
    expect(inputAt).toEqual([]);
    expect(run.frames.actionPng).toBeUndefined();
  }
});

it("leaves the GPU enabled for a hardware profile even with the fallback flag set", () => {
  vi.stubEnv("PRESSMAKE_DISABLE_WEBGL", "1");
  try {
    expect(chromiumRenderingArgs(false)).toContain("--disable-webgl2");
    expect(chromiumRenderingArgs(false, true)).toEqual([]);
  } finally { vi.unstubAllEnvs(); }
});

it("resolves CI software WebGL policy honestly across Linux, Windows, and local hardware hosts", () => {
  expect(chromiumPlatformArgs("linux")).toEqual(["--disable-dev-shm-usage"]);
  expect(chromiumPlatformArgs("darwin")).toEqual([]);
  expect(chromiumPlatformArgs("win32")).toEqual([]);

  // Linux CI running a three-3d template whose profile leaves requiresWebGL=false & requireHardware3D=undefined
  expect(
    resolveRunnerWebglPolicy(
      { engineId: "three-3d", requiresWebGL: false },
      { platform: "linux", ci: "true", requireHardware3DEnv: undefined, disableWebglEnv: undefined },
    ),
  ).toEqual({
    renderingArgs: ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader"],
    softwareWebgl: true,
    relaxedHardwareForSoftwareHost: true,
  });

  // Explicit PRESSMAKE_REQUIRE_HARDWARE_3D=1 or profile.requireHardware3D=true stays strictly hardware-enforced on Linux CI
  expect(
    resolveRunnerWebglPolicy(
      { engineId: "three-3d", requiresWebGL: false },
      { platform: "linux", ci: "true", requireHardware3DEnv: "1", disableWebglEnv: undefined },
    ),
  ).toEqual({
    renderingArgs: [],
    softwareWebgl: false,
    relaxedHardwareForSoftwareHost: false,
  });
  expect(
    resolveRunnerWebglPolicy(
      { engineId: "three-3d", requiresWebGL: true, requireHardware3D: true },
      { platform: "linux", ci: "true", requireHardware3DEnv: undefined, disableWebglEnv: undefined },
    ),
  ).toEqual({
    renderingArgs: [],
    softwareWebgl: false,
    relaxedHardwareForSoftwareHost: false,
  });

  // Non-CI local macOS/Linux keeps strict hardware enforcement even when requiresWebGL=false
  // and even when the host process itself runs under CI=true / hardware-override env vars.
  vi.stubEnv("CI", "true");
  vi.stubEnv("PRESSMAKE_REQUIRE_HARDWARE_3D", "1");
  vi.stubEnv("PRESSMAKE_DISABLE_WEBGL", "1");
  try {
    expect(
      resolveRunnerWebglPolicy(
        { engineId: "three-3d", requiresWebGL: false },
        { platform: "darwin", ci: undefined, requireHardware3DEnv: undefined, disableWebglEnv: undefined },
      ),
    ).toEqual({
      renderingArgs: [],
      softwareWebgl: false,
      relaxedHardwareForSoftwareHost: false,
    });
  } finally {
    vi.unstubAllEnvs();
  }

  // Windows CI keeps Canvas2D fast-path when requiresWebGL=false and SwiftShader when requiresWebGL=true
  expect(
    resolveRunnerWebglPolicy(
      { engineId: "three-3d", requiresWebGL: false },
      { platform: "win32", ci: "true", requireHardware3DEnv: undefined, disableWebglEnv: undefined },
    ),
  ).toEqual({
    renderingArgs: ["--disable-gpu", "--disable-webgl", "--disable-webgl2"],
    softwareWebgl: false,
    relaxedHardwareForSoftwareHost: true,
  });
  expect(
    resolveRunnerWebglPolicy(
      { engineId: "three-3d", requiresWebGL: true },
      { platform: "win32", ci: "true", requireHardware3DEnv: undefined, disableWebglEnv: undefined },
    ),
  ).toEqual({
    renderingArgs: ["--enable-unsafe-swiftshader", "--use-angle=swiftshader"],
    softwareWebgl: true,
    relaxedHardwareForSoftwareHost: true,
  });

  // Non-3D Phaser templates on Linux CI do not force SwiftShader WebGL
  expect(
    resolveRunnerWebglPolicy(
      { engineId: "phaser-2d", requiresWebGL: false },
      { platform: "linux", ci: "true", requireHardware3DEnv: undefined, disableWebglEnv: undefined },
    ),
  ).toEqual({
    renderingArgs: [],
    softwareWebgl: false,
    relaxedHardwareForSoftwareHost: false,
  });
});

describe("Visual Craft Pipeline Gate & Authoritative VisualAssessment in finalizeGatedEvidence", () => {
  const richFrames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };

  it("REGRESSION: rejects a colorful plain-box city fixture with postProcessActive=false or foregroundBoxCityRatio=0.8 even when motion & color bins pass", () => {
    // First prove the colorful frames themselves pass visual_non_graybox_variance & legacy gate without lookPreset
    const legacyPass = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "street-racer-3d",
      frames: richFrames,
      runtime: BASE_RUNTIME,
    });
    expect(legacyPass.tier).toBe("deliverable");
    expect(legacyPass.checks.find((c) => c.id === "visual_non_graybox_variance")?.passed).toBe(true);
    expect(legacyPass.checks.find((c) => c.id === "visual_craft_pipeline")?.required).toBe(false);

    // Now enforce unbound-neon lookPreset: postProcessActive=false -> graybox_rejected!
    const noPostProcess = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "street-racer-3d",
      lookPreset: "unbound-neon",
      frames: richFrames,
      runtime: {
        ...BASE_RUNTIME,
        postProcessActive: false,
        iblLoaded: true,
        lookPreset: "unbound-neon",
        heroAssetKind: "glb",
        foregroundBoxCityRatio: 0.1,
      },
    });
    expect(noPostProcess.checks.find((c) => c.id === "visual_non_graybox_variance")?.passed).toBe(true);
    expect(noPostProcess.tier).toBe("graybox_rejected");
    expect(noPostProcess.rejectionReasons.some((r) => r.startsWith("visual_craft_pipeline:"))).toBe(true);

    // Colorful plain-box city (foregroundBoxCityRatio=0.8) -> graybox_rejected even when postProcessActive & iblLoaded are true!
    const boxCity = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "street-racer-3d",
      lookPreset: "unbound-neon",
      frames: richFrames,
      runtime: {
        ...BASE_RUNTIME,
        postProcessActive: true,
        iblLoaded: true,
        lookPreset: "unbound-neon",
        heroAssetKind: "glb",
        foregroundBoxCityRatio: 0.8,
      },
    });
    expect(boxCity.checks.find((c) => c.id === "visual_non_graybox_variance")?.passed).toBe(true);
    expect(boxCity.tier).toBe("graybox_rejected");
    expect(boxCity.rejectionReasons.join(" ")).toContain("foregroundBoxCityRatio=0.8");

    // Primitive-box hero or missing IBL -> graybox_rejected!
    const primitiveHero = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      frames: richFrames,
      runtime: {
        ...BASE_RUNTIME,
        postProcessActive: true,
        iblLoaded: true,
        heroAssetKind: "primitive-box",
      },
    });
    expect(primitiveHero.tier).toBe("graybox_rejected");

    const noIbl = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      frames: richFrames,
      runtime: {
        ...BASE_RUNTIME,
        postProcessActive: true,
        iblLoaded: false,
      },
    });
    expect(noIbl.tier).toBe("graybox_rejected");

    // Missing visual craft telemetry on stylized-cel -> unverified (never deliverable)
    const missingTelemetry = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      frames: richFrames,
      runtime: BASE_RUNTIME,
    });
    expect(missingTelemetry.tier).toBe("unverified");

    // Full compliant stylized-cel / unbound-neon pipeline -> deliverable!
    const compliant = assessViewportQuality(
      DIGEST,
      "2.0.0",
      { ...BLANK_PROFILE, viewports: BLANK_PROFILE.viewports.slice(0, 1), lookPreset: "stylized-cel" },
      environments.slice(0, 1),
      [
        {
          viewport: "desktop",
          frames: richFrames,
          runtime: {
            ...BASE_RUNTIME,
            postProcessActive: true,
            iblLoaded: true,
            lookPreset: "stylized-cel",
            renderCapabilityTier: "high-desktop",
            heroAssetKind: "glb",
            foregroundBoxCityRatio: 0.12,
          },
        },
      ],
      true,
    );
    expect(compliant.tier).toBe("deliverable");
    expect(compliant.score0to10).toBe(10);
  });

  it("collects visual craft telemetry fields from window.__PRESSMAKE__.getSnapshot().metrics", async () => {
    let tick = 4;
    const raf = new Map<number, () => void>();
    let rafId = 0;
    const context = createContext({
      __PRESSMAKE__: {
        step(ticks: number) {
          tick += ticks;
        },
        getSnapshot(): GameSnapshot {
          return {
            schemaVersion: 1,
            phase: "playing",
            tick,
            seed: 42,
            sceneId: "main",
            recentEvents: [],
            objects: [],
            metrics: {
              audioContextState: "running",
              audioMuted: false,
              audioUnlocked: true,
              audioOutputPeak: 0.15,
              audioPeakDelta: 0.12,
              audioCueCount: tick,
              postProcessActive: true,
              iblLoaded: true,
              lookPreset: "stylized-cel",
              renderCapabilityTier: "balanced-laptop",
              foregroundBoxCityRatio: tick > 4 ? 0.18 : 0.12,
              heroAssetKind: "kitbash",
            },
          };
        },
      },
      requestAnimationFrame(cb: () => void) {
        raf.set(++rafId, cb);
        return rafId;
      },
      cancelAnimationFrame(id: number) {
        raf.delete(id);
      },
      setTimeout(finish: () => void) {
        for (const cb of [...raf.values()]) cb();
        raf.clear();
        finish();
      },
    });
    context.window = context;

    const run = await collectViewportQuality({
      viewport: "desktop",
      profile: { ...BLANK_PROFILE, lookPreset: "stylized-cel" },
      seed: 42,
      evaluate: async (script) => runInContext(script, context) as unknown,
      capture: async (label) => makeRichScenePng(label === "playing" ? 0 : 10),
    });
    expect(run.runtime).toMatchObject({
      postProcessActive: true,
      iblLoaded: true,
      lookPreset: "stylized-cel",
      foregroundBoxCityRatio: 0.18,
      renderCapabilityTier: "balanced-laptop",
      heroAssetKind: "kitbash",
    });
  });

  it("produces a deterministic, artifact-bound host visual assessment and gates both viewports before promotion", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-visual-assessment-"));
    try {
      const profile: PlaytestProfile = { ...BLANK_PROFILE, lookPreset: "stylized-cel", mandatoryAssertions: ["boot"] };
      const screenshots = ["frames/desktop.png", "frames/mobile.png"];
      const baseParams = {
        evidenceId: "ev-craft-1",
        artifactDigestHex: DIGEST,
        suiteVersion: "2.0.0",
        profile,
        seed: 42,
        startSceneId: "main",
        environments,
        assertions: profile.viewports.map((vp, i) => ({
          id: "boot", viewportId: vp.id, name: "Boot", mandatory: true, passed: true, screenshotPath: screenshots[i]!,
        })),
        contactSheetPaths: screenshots,
        tracePath: "trace.json",
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        allViewportsDetectedHook: true,
        durationMs: 900,
      };
      const qualityRuns: ViewportQuality[] = profile.viewports.map(({ id }) => ({
        viewport: id,
        frames: { ...richFrames, playingViewport: id, actionViewport: id },
        runtime: {
          ...BASE_RUNTIME,
          lookPreset: "stylized-cel",
          postProcessActive: true,
          iblLoaded: true,
          heroAssetKind: "glb",
          foregroundBoxCityRatio: 0.1,
          renderCapabilityTier: id === "desktop" ? "balanced-laptop" : "mobile-portrait",
        },
      }));
      const framesDir = path.join(root, "frames");
      await mkdir(framesDir);
      for (const run of qualityRuns) await persistViewportQualityFrames(run, framesDir, root);
      const shipped = finalizeGatedEvidence({ ...baseParams, qualityRuns });
      expect(shipped.promotable).toBe(true);
      expect(shipped.verificationLevel).toBe("gameplay_verified");
      expect(shipped.qualityAssessment?.tier).toBe("deliverable");
      expect(shipped.visualAssessment).toMatchObject({
        artifactDigestHex: DIGEST,
        rubricVersion: VISUAL_CRAFT_POLICY.rubricVersion,
        verdict: "ship",
        blockingIssues: [],
      });
      const visual = shipped.visualAssessment!;
      expect(visual.score0to100).toBeGreaterThanOrEqual(VISUAL_CRAFT_POLICY.minimumScore);
      const repeated = finalizeGatedEvidence({ ...baseParams, qualityRuns }).visualAssessment;
      expect(repeated).toEqual({ ...visual, createdAt: repeated!.createdAt });
      expect(visual.viewportEvidence?.map(vp => vp.viewportId)).toEqual(["desktop", "mobile"]);
      for (const vp of visual.viewportEvidence!) {
        for (const frame of [vp.playing!, vp.action!]) {
          expect(sha256Hex(await readFile(path.join(root, frame.path)))).toBe(frame.sha256Hex);
        }
      }

      const mobile = qualityRuns[1]!;
      const { foregroundBoxCityRatio: _ratio, ...withoutForeground } = mobile.runtime;
      for (const runtime of [
        { ...mobile.runtime, lookPreset: "unbound-neon" }, { ...mobile.runtime, heroAssetKind: "" },
        withoutForeground, { ...mobile.runtime, renderCapabilityTier: "low-capability" },
        { ...mobile.runtime, postProcessActive: false }, { ...mobile.runtime, iblLoaded: false },
      ]) {
        const blocked = finalizeGatedEvidence({
          ...baseParams, qualityRuns: [qualityRuns[0]!, { ...mobile, runtime }],
        });
        expect(blocked.promotable, JSON.stringify(runtime)).toBe(false);
        expect(blocked.verificationLevel).toBe("failed");
        expect(blocked.qualityAssessment?.tier).not.toBe("deliverable");
        expect(blocked.visualAssessment?.blockingIssues.join(" ")).toContain("mobile");
      }

      const graybox = finalizeGatedEvidence({
        ...baseParams, qualityRuns: [qualityRuns[0]!, {
          ...mobile, runtime: { ...mobile.runtime, foregroundBoxCityRatio: 0.85 },
        }],
      });
      expect(graybox.qualityAssessment?.tier).toBe("graybox_rejected");
      expect(graybox.promotable).toBe(false);

      const missingViewport = finalizeGatedEvidence({ ...baseParams, qualityRuns: qualityRuns.slice(0, 1) });
      expect(missingViewport.promotable).toBe(false);
      const wrongCapture = { ...mobile, capturedFrames: { ...mobile.capturedFrames!, playing: {
        ...mobile.capturedFrames!.playing!, sha256Hex: "b".repeat(64),
      } } };
      expect(finalizeGatedEvidence({ ...baseParams, qualityRuns: [qualityRuns[0]!, wrongCapture] }).promotable).toBe(false);
      const forgedFrame = finalizeGatedEvidence({ ...baseParams, qualityRuns, visualAssessment: {
        ...visual, viewportEvidence: [
          visual.viewportEvidence![0]!, { ...visual.viewportEvidence![1]!, ...wrongCapture.capturedFrames },
        ],
      } });
      expect(forgedFrame.promotable).toBe(false);
      expect(forgedFrame.visualAssessment?.blockingIssues).toContain("Visual assessment does not match host-captured screenshots and telemetry");
      const staleDigest = finalizeGatedEvidence({ ...baseParams, qualityRuns, visualAssessment: {
        ...visual, artifactDigestHex: "b".repeat(64),
      } });
      expect(staleDigest.promotable).toBe(false);
      expect(staleDigest.verificationLevel).toBe("failed");

      const legacy = finalizeGatedEvidence({ ...baseParams, profile: BLANK_PROFILE });
      expect(legacy.promotable).toBe(true);
      expect(legacy.visualAssessment).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("evaluates motion across resized backing-buffer captures when a 3D render tier changes mid-play", () => {
    const playingPng = makeRichScenePng(0);
    const resizedActionPng = encodeSyntheticPng(36, 24, (x, y) => [
      ((x * 13 + y * 5 + 90) % 255),
      ((y * 17 + 140) % 255),
      (((x + y) * 9 + 40) % 255),
    ]);
    const res = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "street-racer-3d",
      frames: { ...pair, playingPng, actionPng: resizedActionPng },
      runtime: BASE_RUNTIME,
    });
    expect(res.checks.find((c) => c.id === "visual_non_graybox_variance")?.passed).toBe(true);
    expect(res.tier).toBe("deliverable");
  });

  it("captures step-driven WebGL audit frames via armed 1-tick stepping and enforces actionTick > playingTick", async () => {
    let tick = 4;
    let autoStep = true;
    let drawSeq = 0;
    let pendingResolver: ((value: unknown) => void) | null = null;
    let pendingAuditFn: (() => unknown) | undefined;
    const playingImg = "data:image/png;base64," + makeRichScenePng(0).toString("base64");
    const actionImg = "data:image/png;base64," + makeRichScenePng(14).toString("base64");
    const envObj: Record<string, unknown> = {
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setTimeout,
      __pmCaptureGameplayAuditFrame(runAudit?: () => unknown) {
        return new Promise((resolve) => {
          pendingResolver = resolve;
          pendingAuditFn = runAudit;
          if (autoStep) {
            // Live-rAF playing capture advances tick ahead of baseline.tick.
            tick = 6;
            drawSeq += 1;
            const r = pendingResolver;
            pendingResolver = null;
            r?.({ phase: "playing", tick, sceneId: "main", seed: 42, png: playingImg, audit: runAudit?.() });
          }
        });
      },
      __PRESSMAKE__: {
        setAutomaticStep(flag: boolean) { autoStep = flag; },
        step(ticks: number) {
          tick += ticks;
          drawSeq += 1;
          if (pendingResolver) {
            const r = pendingResolver;
            const auditFn = pendingAuditFn;
            pendingResolver = null;
            pendingAuditFn = undefined;
            r({
              phase: "playing", tick, sceneId: "main", seed: 42,
              png: drawSeq <= 1 ? playingImg : actionImg,
              audit: auditFn ? {
                probeDetected: true, shadowMapEnabled: true, activeShadowLightCount: 1,
                visibleShadowCasterCount: 3, visibleShadowReceiverCount: 3,
                unlitOpaqueWorldTriangleRatio: 0, texturedWorldSurfaceCount: 3,
                repeatedPrimitiveDressingInstances: 0, heroVisible: true, heroScreenCoverage: 0.12,
                heroClippedByViewport: false, worldLuminanceSpreadP95P10: 0.25,
                worldColorBins: 30, worldNonBlackRatio: 0.8, worldSkyHorizonDelta: 0.15,
                defects: [],
              } : null,
            });
          }
        },
        getSnapshot: () => ({
          schemaVersion: 1, phase: "playing", tick, seed: 42, sceneId: "main", recentEvents: [], objects: [],
          metrics: {
            audioContextState: "running", audioMuted: false, audioUnlocked: true,
            audioOutputPeak: 0.2, audioPeakDelta: 0.15, audioCueCount: tick,
            postProcessActive: true, iblLoaded: true, lookPreset: "stylized-cel",
            renderCapabilityTier: "high-desktop", foregroundBoxCityRatio: 0.05, heroAssetKind: "glb",
          },
        }),
      },
    };
    const collected = await collectViewportQuality({
      viewport: "desktop",
      profile: {
        engineId: "three-3d", skeletonId: "blank", archetypeId: "custom-3d-runtime", lookPreset: "stylized-cel",
        viewports: [], bootTimeoutMs: 5000, requiresWebGL: true, requiresPressMakeHook: true,
        mandatoryAssertions: [], defaultSeed: 42, defaultSceneId: "main",
      },
      seed: 42,
      evaluate: async (script) => new Function("window", "requestAnimationFrame", "cancelAnimationFrame", `return (${script});`)(
        envObj,
        envObj.requestAnimationFrame,
        envObj.cancelAnimationFrame,
      ),
      capture: async () => makeRichScenePng(0),
    });
    expect(collected.runtime.degradedReason).toBeUndefined();
    expect(collected.frames.playingTick).toBe(6);
    expect(collected.frames.actionTick).toBeGreaterThan(6);
    expect(collected.runtime.sceneAudit?.probeDetected).toBe(true);
  });

  it("collects visual frames, host audio, and UI layout audit for custom 2D and Godot games without breaking silent stubs", async () => {
    const buildMockPage = (engineId: "phaser-2d" | "godot-4", opts?: { silentFakedAudio?: boolean; hostPeak?: number }) => {
      let tick = 5;
      const raf = new Map<number, () => void>();
      let rafId = 0;
      const context = createContext({
        __PRESSMAKE_HOST_AUDIO_PROBE__: opts?.hostPeak !== undefined || opts?.silentFakedAudio
          ? {
              read: () => ({
                contextsCreated: 1,
                contextStates: ["running"],
                destinationConnections: 1,
                runningSamples: 10,
                renderedSeconds: 0.3,
                peak: opts?.hostPeak ?? 0,
                meanRms: (opts?.hostPeak ?? 0) * 0.5,
                maxRms: (opts?.hostPeak ?? 0) * 0.7,
                activeTriggers: (opts?.hostPeak ?? 0) >= 0.005 ? 2 : 0,
              }),
            }
          : undefined,
        __PRESSMAKE__: {
          getSnapshot: (): GameSnapshot => ({
            schemaVersion: 1, phase: "playing", tick, seed: 42, sceneId: "custom-scene", recentEvents: [], objects: [],
            metrics: opts?.silentFakedAudio
              ? { audioContextState: "running", audioMuted: false, audioUnlocked: true, audioCueCount: tick, audioPeakDelta: 0.25 }
              : {},
          }),
        },
        requestAnimationFrame(cb: () => void) { raf.set(++rafId, cb); return rafId; },
        cancelAnimationFrame(id: number) { raf.delete(id); },
        setTimeout(finish: () => void) {
          tick += 2;
          for (const cb of [...raf.values()]) cb();
          raf.clear();
          finish();
        },
      });
      context.window = context;
      return { engineId, context };
    };

    // Custom Phaser 2D with real host-measured audio -> collects frames and promotes to deliverable
    const phaser = buildMockPage("phaser-2d", { hostPeak: 0.22 });
    const custom2dProfile: PlaytestProfile = {
      ...BLANK_PROFILE, engineId: "phaser-2d", skeletonId: "blank", archetypeId: "custom-2d-runtime",
      defaultSceneId: "custom-scene", viewports: BLANK_PROFILE.viewports.slice(0, 1),
    };
    const phaserRun = await collectViewportQuality({
      viewport: "desktop", profile: custom2dProfile, seed: 42,
      evaluate: async (script) => runInContext(script, phaser.context) as unknown,
      capture: async (label) => makeRichScenePng(label === "playing" ? 0 : 12),
      withGameplayInput: async (observe) => { await observe(); },
    });
    expect(phaserRun.frames.playingPng).toBeDefined();
    expect(phaserRun.frames.actionPng).toBeDefined();
    expect(phaserRun.frames.inputExercised).toBe(true);
    expect(phaserRun.runtime.hostAudioVerified).toBe(true);
    expect(phaserRun.runtime.audioCueCount).toBe(2);
    const assessed2d = assessViewportQuality(
      DIGEST, "2.0.0", custom2dProfile,
      [{ ...environments[0]!, gameplayCanvasBackend: "canvas2d", renderMode: "software" }],
      [phaserRun], true,
    );
    expect(assessed2d.archetypeId).toBe("custom-2d-runtime");
    expect(assessed2d.tier).toBe("deliverable");

    const templatePage = buildMockPage("phaser-2d", { hostPeak: 0.22 });
    const withGameplayInput = vi.fn(async (observe: () => Promise<void>) => { await observe(); });
    const templateRun = await collectViewportQuality({
      viewport: "desktop", profile: { ...custom2dProfile, skeletonId: "sunlit-cove", archetypeId: "sailing-action" },
      seed: 42,
      evaluate: async script => runInContext(script, templatePage.context) as unknown,
      capture: async label => makeRichScenePng(label === "playing" ? 0 : 12),
      withGameplayInput,
    });
    expect(withGameplayInput).toHaveBeenCalledOnce();
    expect(templateRun.frames.inputExercised).toBe(true);
    expect(templateRun.frames.actionPng).toBeDefined();

    // Custom Godot with silent faked audio -> captures frames and records hostAudioVerified=false discrepancy warning
    const godot = buildMockPage("godot-4", { silentFakedAudio: true, hostPeak: 0 });
    const customGodotProfile: PlaytestProfile = {
      ...BLANK_PROFILE, engineId: "godot-4", skeletonId: "blank",
      defaultSceneId: "custom-godot-scene", viewports: BLANK_PROFILE.viewports.slice(0, 1),
    };
    const godotRun = await collectViewportQuality({
      viewport: "desktop", profile: customGodotProfile, seed: 42,
      evaluate: async (script) => runInContext(script, godot.context) as unknown,
      capture: async (label) => makeRichScenePng(label === "playing" ? 0 : 12),
    });
    expect(godotRun.frames.playingPng).toBeDefined();
    expect(godotRun.frames.actionPng).toBeDefined();
    expect(godotRun.runtime.hostAudioVerified).toBe(false);
    expect(godotRun.runtime.hostAudioDiscrepancy).toMatch(/silent output/i);
    const assessedGodot = assessViewportQuality(
      DIGEST, "2.0.0", customGodotProfile,
      [{ ...environments[0]!, gameplayCanvasBackend: "webgl2", renderMode: "hardware" }],
      [godotRun], true,
    );
    expect(assessedGodot.checks.find(c => c.id === "audio_responsiveness")?.detail).toContain("hostAudioVerified=false");

    // Minimal blank/flat 2D stub WITHOUT audio stays unverified (not graybox_rejected), preserving legacy stub compatibility
    const stubQuality = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "custom-2d-runtime",
      frames: { ...pair, playingPng: makeFlatGrayboxPng(), actionPng: makeFlatGrayboxPng() },
      runtime: { rendererBackend: "canvas2d", degraded: false },
    });
    expect(stubQuality.tier).toBe("unverified");

    // Silent faked audio on a unit fixture without AudioContext does not trigger a false warning
    const silentUnitRt: Parameters<typeof applyHostAudioObservation>[0] = {
      rendererBackend: "canvas2d", degraded: false, audioCueCount: 2, audioPeakDelta: 0.2,
    };
    applyHostAudioObservation(silentUnitRt, {
      contextsCreated: 0, contextStates: [], destinationConnections: 0, runningSamples: 0,
      renderedSeconds: 0, peak: 0, meanRms: 0, maxRms: 0, activeTriggers: 0,
    });
    expect(silentUnitRt.hostAudioVerified).toBeUndefined();
  });

  it("audits DOM UI layout for horizontal overflow, undersized touch controls (<36px), clipped HUD text, and overlapping controls", () => {
    const runAudit = (opts: {
      clientWidth: number;
      scrollWidth: number;
      elements: Array<{
        tagName: string;
        id?: string;
        className?: string;
        text?: string;
        rect: { left: number; top: number; width: number; height: number };
        clientWidth?: number;
        scrollWidth?: number;
        style?: Record<string, string>;
        attrs?: Record<string, string>;
      }>;
    }) => {
      const domElements = opts.elements.map((spec) => ({
        tagName: spec.tagName,
        id: spec.id ?? "",
        className: spec.className ?? "",
        hidden: false,
        parentElement: null,
        children: [],
        childNodes: spec.text ? [{ nodeType: 3, textContent: spec.text }] : [],
        textContent: spec.text ?? "",
        clientWidth: spec.clientWidth ?? spec.rect.width,
        scrollWidth: spec.scrollWidth ?? spec.rect.width,
        clientHeight: spec.rect.height,
        scrollHeight: spec.rect.height,
        getBoundingClientRect: () => spec.rect,
        hasAttribute: (name: string) => Boolean(spec.attrs && name in spec.attrs),
        getAttribute: (name: string) => spec.attrs?.[name] ?? null,
        closest: () => null,
        contains: () => false,
        _style: {
          display: "block", visibility: "visible", opacity: "1", overflowX: "visible", overflowY: "visible",
          textOverflow: "clip", touchAction: "auto", ...(spec.style ?? {}),
        },
      }));
      const ctx = createContext({
        innerWidth: opts.clientWidth,
        innerHeight: 844,
        document: {
          documentElement: { clientWidth: opts.clientWidth, clientHeight: 844, scrollWidth: opts.scrollWidth },
          body: { scrollWidth: opts.scrollWidth },
          querySelectorAll: () => domElements,
        },
        getComputedStyle: (el: { _style: Record<string, string> }) => el._style,
      });
      return runInContext(IN_PAGE_RUN_UI_LAYOUT_AUDIT_FN, ctx) as import("./quality-gate.js").UiLayoutAuditReport;
    };

    const clean = runAudit({
      clientWidth: 390,
      scrollWidth: 390,
      elements: [
        { tagName: "BUTTON", id: "btn-hud-restart", className: "hud-icon-btn", rect: { left: 340, top: 12, width: 30, height: 30 } },
        { tagName: "BUTTON", id: "touch-right", className: "touch-btn", rect: { left: 24, top: 740, width: 54, height: 54 }, style: { touchAction: "none" } },
        { tagName: "BUTTON", id: "touch-boost", className: "touch-btn", rect: { left: 300, top: 730, width: 64, height: 64 }, style: { touchAction: "none" } },
        { tagName: "DIV", id: "hud-score", text: "Score 120", rect: { left: 16, top: 16, width: 120, height: 28 } },
      ],
    });
    expect(clean.probeDetected).toBe(true);
    expect(clean.passed).toBe(true);
    expect(clean.issues).toEqual([]);

    const broken = runAudit({
      clientWidth: 390,
      scrollWidth: 440,
      elements: [
        { tagName: "BUTTON", id: "touch-left", className: "touch-btn", rect: { left: 20, top: 750, width: 28, height: 28 }, style: { touchAction: "none" } },
        { tagName: "BUTTON", id: "touch-jump", className: "touch-btn", rect: { left: 24, top: 752, width: 48, height: 48 }, style: { touchAction: "none" } },
        {
          tagName: "SPAN", id: "hud-label", text: "Very long overflowing score banner",
          rect: { left: 16, top: 16, width: 80, height: 24 }, clientWidth: 80, scrollWidth: 210,
          style: { overflowX: "hidden", textOverflow: "ellipsis" },
        },
      ],
    });
    expect(broken.passed).toBe(false);
    expect(broken.horizontalOverflowPx).toBe(50);
    expect(broken.undersizedTouchButtons).toHaveLength(1);
    expect(broken.clippedHudElements).toHaveLength(1);
    expect(broken.overlappingControls).toHaveLength(1);

    const gateBlocked = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "custom-2d-runtime",
      frames: { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) },
      runtime: { rendererBackend: "canvas2d", degraded: false, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioPeakDelta: 0.2, uiLayoutAudit: broken },
    });
    expect(gateBlocked.tier).toBe("graybox_rejected");
    expect(gateBlocked.checks.find(c => c.id === "visual_scene_craft_audit")?.passed).toBe(false);
  });

  it("calibrates perceptual RGB/dynamic-range contrast and localized motion while still rejecting grayboxes, frozen frames, and faint noise", () => {
    // 1. Positive: bright sunlit chromatic daylight (turquoise water + azure sky + golden sandbar + coral boat; lumaStdDev ~0.05 but rich RGB spread & >=20 color bins)
    const makeDaylightChromaticPng = (shift: number) => encodeSyntheticPng(96, 54, (x, y) => {
      if (y < 20) {
        const t = y / 20;
        const sun = Math.hypot(x - 76, y - 8);
        if (sun < 6) return [255, 224, 130];
        return [Math.round(92 + t * 90), Math.round(162 + t * 48), Math.round(244 - t * 34)];
      }
      if (y >= 20 && y < 27 && x > 54) {
        const t = (x - 54) / 42;
        return [Math.round(212 + t * 30), Math.round(174 + t * 22), Math.round(112 + t * 28)];
      }
      const wave = Math.sin((x + shift) * 0.28 + y * 0.22) * 32;
      const isBoat = Math.abs(x - (44 + shift)) < 6 && y >= 28 && y <= 40;
      if (isBoat) return y < 34 ? [246, 236, 214] : [245, 118, 56];
      const depth = (y - 20) / 34;
      return [
        Math.max(0, Math.min(255, Math.round(44 + depth * 32 + wave * 0.6))),
        Math.max(0, Math.min(255, Math.round(176 - depth * 28 + wave))),
        Math.max(0, Math.min(255, Math.round(196 - depth * 18 - wave * 0.5))),
      ];
    });
    const daylightMetrics = analyzePngVisualMetrics(makeDaylightChromaticPng(0));
    expect(daylightMetrics.distinctColorBins).toBeGreaterThanOrEqual(20);
    expect(daylightMetrics.rgbStdDev).toBeGreaterThanOrEqual(0.075);
    const daylightGate = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "custom-2d-runtime",
      frames: { ...pair, playingPng: makeDaylightChromaticPng(0), actionPng: makeDaylightChromaticPng(8) },
      runtime: { rendererBackend: "canvas2d", degraded: false, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioPeakDelta: 0.2 },
    });
    expect(daylightGate.checks.find(c => c.id === "visual_non_graybox_variance")?.passed).toBe(true);
    expect(daylightGate.tier).toBe("deliverable");

    // 2. Positive: dark neon arena with smooth beacon glows and crisp moving focal actors (localized motion on steady dark backdrop)
    const makeNeonArenaPng = (shift: number) => encodeSyntheticPng(96, 54, (x, y) => {
      const heroDist = Math.hypot(x - (48 + shift), y - 28);
      if (heroDist < 3.5) return [56, 242, 255];
      if (heroDist < 9) {
        const f = 1 - (heroDist - 3.5) / 5.5;
        return [Math.round(18 + f * 60), Math.round(32 + f * 180), Math.round(64 + f * 180)];
      }
      const enemyDist = Math.hypot(x - (24 + shift), y - 20);
      if (enemyDist < 3) return [251, 113, 133];
      if (enemyDist < 8) {
        const f = 1 - (enemyDist - 3) / 5;
        return [Math.round(24 + f * 195), Math.round(20 + f * 75), Math.round(48 + f * 82)];
      }
      const gemDist = Math.hypot(x - 72, y - 34);
      if (gemDist < 2.5) return [255, 212, 59];
      if (gemDist < 7) {
        const f = 1 - (gemDist - 2.5) / 4.5;
        return [Math.round(28 + f * 200), Math.round(28 + f * 165), Math.round(42 + f * 35)];
      }
      const grid = (x % 12 === 0 || y % 12 === 0);
      if (grid) return [42, 68, 128];
      return [14 + Math.floor(x / 16) * 4, 18 + Math.floor(y / 12) * 5, 36 + Math.floor((x + y) / 14) * 6];
    });
    const neonGate = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "custom-2d-runtime",
      frames: { ...pair, playingPng: makeNeonArenaPng(0), actionPng: makeNeonArenaPng(7) },
      runtime: { rendererBackend: "canvas2d", degraded: false, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioPeakDelta: 0.2 },
    });
    expect(neonGate.checks.find(c => c.id === "visual_non_graybox_variance")?.passed).toBe(true);

    // 3. Negative: frozen neon frame still rejected as graybox_rejected
    const frozenNeon = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "custom-2d-runtime",
      frames: { ...pair, playingPng: makeNeonArenaPng(0), actionPng: makeNeonArenaPng(0) },
      runtime: { rendererBackend: "canvas2d", degraded: false, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioPeakDelta: 0.2 },
    });
    expect(frozenNeon.tier).toBe("graybox_rejected");

    // 4. Negative: faint full-frame +2 RGB compression noise (changedPixelRatio === 0) still rejected
    const noisyA = makeNeonArenaPng(0);
    const noisyB = encodeSyntheticPng(96, 54, (x, y) => {
      const hero = Math.abs(x - 48) <= 4 && Math.abs(y - 28) <= 4;
      if (hero) return [58, 240, 253];
      const enemy = Math.abs(x - 24) <= 3 && Math.abs(y - 20) <= 3;
      if (enemy) return [249, 115, 131];
      const gem = Math.abs(x - 72) <= 2 && Math.abs(y - 34) <= 2;
      if (gem) return [253, 210, 61];
      const grid = (x % 12 === 0 || y % 12 === 0);
      if (grid) return [44, 70, 126];
      const grad = Math.floor((x + y) / 6);
      return [16 + (grad % 10), 20 + (grad % 12), 38 + (grad % 18)];
    });
    const faintNoiseGate = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "custom-2d-runtime",
      frames: { ...pair, playingPng: noisyA, actionPng: noisyB },
      runtime: { rendererBackend: "canvas2d", degraded: false, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioPeakDelta: 0.2 },
    });
    expect(faintNoiseGate.tier).toBe("graybox_rejected");

    // 5. Negative: low-contrast monochrome gray gradient still rejected even with motion
    const makeMuddyGrayPng = (shift: number) => encodeSyntheticPng(96, 54, (x, y) => {
      const v = Math.round(92 + (((x + shift) * 0.35 + y * 0.2) % 36));
      return [v, v, v];
    });
    const muddyGrayGate = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "custom-2d-runtime",
      frames: { ...pair, playingPng: makeMuddyGrayPng(0), actionPng: makeMuddyGrayPng(20) },
      runtime: { rendererBackend: "canvas2d", degraded: false, audioMuted: false, audioUnlocked: true, audioContextState: "running", audioCueCount: 2, audioPeakDelta: 0.2 },
    });
    expect(muddyGrayGate.tier).toBe("graybox_rejected");
  });

  it("accounts for non-atomic playing screenshot tick drift and waits past slow-rAF frames under CPU load", async () => {
    let tick = 10;
    let waitCalls = 0;
    const snapshot = (): GameSnapshot => ({
      schemaVersion: 1,
      phase: "playing",
      tick,
      seed: 0,
      sceneId: "cove-routes",
      recentEvents: [],
      objects: [],
      metrics: {
        audioMuted: false,
        audioUnlocked: true,
        audioContextState: "running",
        audioCueCount: tick > 16 ? 2 : 0,
        audioOutputPeak: tick > 16 ? 0.2 : 0,
      },
    });
    const run = await collectViewportQuality({
      viewport: "desktop",
      profile: {
        ...BLANK_PROFILE,
        engineId: "phaser-2d",
        skeletonId: "sunlit-cove",
        archetypeId: "sailing-action",
        defaultSceneId: "cove-routes",
        viewports: BLANK_PROFILE.viewports.slice(0, 1),
      },
      seed: 0,
      evaluate: async (script) => {
        if (script.includes("setTimeout(resolve, 16)")) {
          waitCalls += 1;
          // Simulate CPU-throttled rAF advancing only 1 tick every 2 polls
          if (waitCalls % 2 === 0) tick += 1;
          return undefined;
        }
        if (script.includes("getSnapshot")) return snapshot();
        if (script.includes("__pmStopQualityWindow")) return [];
        return null;
      },
      capture: async (label) => {
        if (label === "playing") {
          // Non-atomic screenshot takes long enough for live rAF to drift 6 ticks
          tick += 6;
          return makeRichScenePng(0);
        }
        // Only show visible scene change once enough post-capture ticks have accumulated
        return makeRichScenePng(tick < 28 ? 0 : 12);
      },
      withGameplayInput: async (observe) => { await observe(); },
    });
    // playingTick must anchor to post-capture tick (16), never stale pre-capture tick (10)
    expect(run.frames.playingTick).toBe(16);
    expect(run.frames.actionTick).toBeGreaterThanOrEqual(28);
    expect(waitCalls).toBeGreaterThan(18);
    expect(computePngMotionDelta(run.frames.playingPng!, run.frames.actionPng!)).toBeGreaterThan(0.012);
  });

  it("accepts fixed-camera quiet 3D craft/puzzle localized interaction while strictly rejecting frozen, faint-noise, tiny-blink, and flat graybox frames", async () => {
    const makeFixedCameraPotteryPng = (variant: "idle" | "sculpted" | "faint-noise" | "tiny-blink") =>
      encodeSyntheticPng(96, 54, (x, y) => {
        const jitter = variant === "faint-noise" ? 2 : 0;
        const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v + jitter)));
        // Warm daylight pottery studio backdrop + workbench + wooden wheel
        let r = 214 - Math.floor(y * 1.1) + Math.floor(x * 0.2);
        let g = 196 - Math.floor(y * 1.3) + Math.floor(x * 0.12);
        let b = 172 - Math.floor(y * 1.5) + Math.floor(x * 0.08);
        if (y >= 34) {
          // Sunlit oak workbench surface with wood grain & soft cast shadow under wheel
          const grain = Math.sin(x * 0.45 + y * 0.3) * 14;
          const shadow = Math.hypot((x - 48) * 0.6, (y - 42) * 1.4) < 15 ? -44 : 0;
          r = 148 + grain + shadow;
          g = 104 + grain * 0.7 + shadow * 0.85;
          b = 68 + grain * 0.4 + shadow * 0.7;
        }
        // Wooden potter wheel head
        if (Math.hypot((x - 48) * 0.65, (y - 36) * 2.1) < 9.5) {
          r = 122 + (x - 48) * 2.2;
          g = 84 + (x - 48) * 1.4;
          b = 52 + (x - 48) * 0.8;
        }
        // Terracotta clay vessel centered on the fixed wheel
        if (x >= 42 && x <= 54 && y >= 21 && y <= 34) {
          const shade = (x - 48) * 4.5;
          r = 186 - shade;
          g = 112 - shade * 0.7;
          b = 78 - shade * 0.5;
        }
        // Crisp localized clay sculpt/glaze change on a focused 4x4 region of the vessel silhouette
        if (variant === "sculpted" && x >= 46 && x <= 49 && y >= 24 && y <= 27) {
          r = 52;
          g = 166;
          b = 158;
        }
        // Tiny 2-pixel cursor blink (too small to count as real interactive change)
        if (variant === "tiny-blink" && (x === 48 || x === 49) && y === 25) {
          r = 250;
          g = 250;
          b = 250;
        }
        return [clamp(r), clamp(g), clamp(b)];
      });

    const idlePng = makeFixedCameraPotteryPng("idle");
    const sculptedPng = makeFixedCameraPotteryPng("sculpted");
    const faintNoisePng = makeFixedCameraPotteryPng("faint-noise");
    const tinyBlinkPng = makeFixedCameraPotteryPng("tiny-blink");
    const experienceProbe = {
      action: "Shape the clay",
      expected: "The vessel widens",
      desktop: [{ type: "key" as const, code: "ArrowRight" }],
      mobile: [{ type: "tap" as const, at: { target: "sculpt" } }],
      metric: { name: "vesselWidened", equals: true },
    };

    const stats = computeViewportFrameMotionStats(idlePng, sculptedPng);
    const idleMetrics = analyzePngVisualMetrics(idlePng);
    expect(idleMetrics.distinctColorBins).toBeGreaterThanOrEqual(24);
    // Strictly exercise the focused localized quiet-craft regime (below legacy 0.0012 / 0.006 thresholds!)
    expect(stats.meanDelta).toBeGreaterThanOrEqual(0.0005);
    expect(stats.meanDelta).toBeLessThan(0.0012);
    expect(stats.changedPixelRatio).toBeGreaterThanOrEqual(0.002);
    expect(stats.changedPixelRatio).toBeLessThan(0.006);
    expect(stats.maxPixelDelta).toBeGreaterThanOrEqual(0.08);

    const craftRuntime = {
      rendererBackend: "webgl2",
      renderMode: "hardware",
      gpuRenderer: "Apple GPU",
      degraded: false,
      audioUnlocked: true,
      audioMuted: false,
      audioContextState: "running",
      audioCueCount: 2,
      audioPeakDelta: 0.14,
      postProcessActive: true,
      iblLoaded: true,
      lookPreset: "stylized-cel",
      heroAssetKind: "procedural-hero",
      foregroundBoxCityRatio: 0.08,
      renderCapabilityTier: "high-desktop",
    };

    const quietCraftPass = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      gameplayMode: "generic-interactive",
      localizedInteractionVerified: true,
      frames: { ...pair, playingPng: idlePng, actionPng: sculptedPng },
      runtime: craftRuntime,
    });
    expect(quietCraftPass.tier).toBe("deliverable");
    expect(quietCraftPass.checks.find(c => c.id === "visual_non_graybox_variance")?.passed).toBe(true);

    // 2. Positive: full dual-viewport visual assessment ships fixed-camera 3D craft without camera-shake hacks
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-quiet-craft-"));
    try {
      const profile: PlaytestProfile = {
        ...BLANK_PROFILE,
        lookPreset: "stylized-cel",
        gameplayMode: "generic-interactive",
        mandatoryAssertions: ["boot"],
        experienceProbe,
      };
      const screenshots = ["frames/desktop.png", "frames/mobile.png"];
      const qualityRuns: ViewportQuality[] = profile.viewports.map(({ id }) => ({
        viewport: id,
        frames: {
          ...pair, playingViewport: id, actionViewport: id, playingPng: idlePng, actionPng: sculptedPng,
          localizedInputExercised: true,
        },
        runtime: {
          ...craftRuntime,
          renderCapabilityTier: id === "desktop" ? "high-desktop" : "mobile-portrait",
        },
      }));
      const framesDir = path.join(root, "frames");
      await mkdir(framesDir);
      for (const run of qualityRuns) await persistViewportQualityFrames(run, framesDir, root);
      const params: Parameters<typeof finalizeGatedEvidence>[0] = {
        evidenceId: "ev-quiet-craft",
        artifactDigestHex: DIGEST,
        suiteVersion: "2.0.0",
        profile,
        seed: 42,
        startSceneId: "main",
        environments,
        assertions: profile.viewports.flatMap((vp, i) =>
          ["boot", "real_input_moves_player", "representative_action_replayed"].map(id => ({
            id, viewportId: vp.id, name: id, mandatory: true, passed: true, screenshotPath: screenshots[i]!,
          }))),
        contactSheetPaths: screenshots,
        tracePath: "trace.json",
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        allViewportsDetectedHook: true,
        durationMs: 750,
        qualityRuns,
      };
      const shipped = finalizeGatedEvidence(params);
      expect(shipped.promotable).toBe(true);
      expect(shipped.qualityAssessment?.tier).toBe("deliverable");
      expect(shipped.visualAssessment?.verdict).toBe("ship");
      expect(shipped.visualAssessment?.subscores.motionEffects).toBeGreaterThanOrEqual(75);
      for (const failed of [["mobile"], ["desktop"], ["desktop", "mobile"]]) {
        const ev = finalizeGatedEvidence({
          ...params, assertions: params.assertions.map(a =>
            failed.includes(a.viewportId) && a.id === "boot" ? { ...a, passed: false } : a),
        });
        expect(ev.promotable).toBe(false);
        expect(ev.qualityAssessment?.rejectionReasons.filter(reason => reason.includes("Functional gameplay")).sort())
          .toEqual(failed.map(vp => vp + ": Functional gameplay verification did not pass"));
      }
      const stopped = navigationFailure("mobile", "control", Error("page.goto: net::ERR_HTTP2_PROTOCOL_ERROR at https://fixture.invalid/"));
      const mixed = finalizeGatedEvidence({
        ...params, allViewportsDetectedHook: false,
        assertions: [...params.assertions.filter(a => a.viewportId === "desktop").map(a =>
          a.id === "boot" ? { ...a, passed: false, message: "Startup crash" } : a), stopped],
        contactSheetPaths: screenshots.slice(0, 1), qualityRuns: qualityRuns.slice(0, 1),
      });
      expect(mixed.promotable).toBe(false);
      expect(mixed.assertions.filter(a => !a.passed).map(a => a.message)).toEqual([
        "Startup crash", "control navigation failed: net::ERR_HTTP2_PROTOCOL_ERROR. Boot, input, restart and quality not measured.",
      ]);
      expect(mixed.qualityAssessment?.rejectionReasons).toEqual(["desktop: Functional gameplay verification did not pass"]);
      for (const assertions of [
        params.assertions.filter(a => a.id !== "representative_action_replayed"),
        params.assertions.filter(a => a.id !== "real_input_moves_player" || a.viewportId !== "mobile"),
      ]) {
        const unverified = finalizeGatedEvidence({ ...params, assertions });
        expect(unverified.qualityAssessment?.checks.find(c => c.id === "visual_non_graybox_variance")?.passed).toBe(false);
        expect(unverified.promotable).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }

    // Action mode uses the normal motion requirement even with a verified mechanic.
    const actionModeStrict = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      gameplayMode: "action",
      localizedInteractionVerified: true,
      frames: { ...pair, playingPng: idlePng, actionPng: sculptedPng },
      runtime: craftRuntime,
    });
    expect(actionModeStrict.tier).toBe("graybox_rejected");
    const modeAlone = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST, suiteVersion: "2.0.0", archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel", gameplayMode: "generic-interactive",
      frames: { ...pair, playingPng: idlePng, actionPng: sculptedPng }, runtime: craftRuntime,
    });
    expect(modeAlone.tier).toBe("graybox_rejected");

    for (const sameChangeDuringIdle of [false, true]) {
      let resets = 0;
      let acted = false;
      const run = await collectViewportQuality({
        viewport: "desktop",
        seed: 42,
        profile: { ...BLANK_PROFILE, lookPreset: "stylized-cel", experienceProbe },
        capture: async () => undefined,
        replayRepresentativeAction: async () => { acted = true; },
        evaluate: async script => {
          if (script.includes(".restart?.(")) { resets++; acted = false; return null; }
          if (script.startsWith("typeof window.__pmCaptureGameplayAuditFrame")) return true;
          if (script.startsWith("window.__pmCaptureGameplayAuditFrame?.(")) {
            const after = acted || resets === 2;
            const png = acted || (resets === 2 && sameChangeDuringIdle) ? sculptedPng : idlePng;
            return { phase: "playing", seed: 42, sceneId: "main", tick: after ? 40 : 2,
              png: "data:image/png;base64," + png.toString("base64"),
              audit: { probeDetected: true, worldLuminanceSpreadP95P10: 0.3 } };
          }
          if (script === "window.__PRESSMAKE__?.getSnapshot?.()") return {
            schemaVersion: 1, phase: "playing", seed: 42, sceneId: "main", tick: acted ? 40 : 2,
            metrics: { ...craftRuntime }, recentEvents: [], objects: [],
          };
          if (script.includes("const deadline = performance.now()")) return true;
          return null;
        },
      });
      expect(resets).toBe(2);
      expect(run.frames.localizedInputExercised ?? false).toBe(!sameChangeDuringIdle);
    }

    // 3b. Deterministic step-driven idle control matches exact action.tick without rAF overshoot
    // while still strictly rejecting ambient-only changes present in the idle run.
    for (const sameChangeDuringIdle of [false, true]) {
      let tick = 0;
      let automaticStep = true;
      let acted = false;
      let idleSteppedTo = 0;
      let usedRafWait = false;
      const run = await collectViewportQuality({
        viewport: "desktop",
        seed: 42,
        profile: { ...BLANK_PROFILE, lookPreset: "stylized-cel", experienceProbe },
        capture: async () => undefined,
        replayRepresentativeAction: async () => {
          acted = true;
          tick = 36;
        },
        evaluate: async script => {
          if (script === "typeof window.__PRESSMAKE__.step === 'function'") return true;
          if (script.startsWith("typeof window.__PRESSMAKE__.setAutomaticStep")) {
            automaticStep = false;
            return true;
          }
          if (script === "window.__PRESSMAKE__.setAutomaticStep(true)") {
            automaticStep = true;
            return null;
          }
          if (script.includes(".restart?.(")) {
            tick = 0;
            acted = false;
            if (script.includes(".setAutomaticStep(false)")) automaticStep = false;
            return null;
          }
          if (script.startsWith("typeof window.__pmCaptureGameplayAuditFrame")) return true;
          const stepMatch = script.match(/window\.__PRESSMAKE__\.step\?\.\((\d+)\)/);
          if (stepMatch && !script.includes("__pmCaptureGameplayAuditFrame")) {
            tick += Number(stepMatch[1]);
            return null;
          }
          if (script.includes("__pmCaptureGameplayAuditFrame?.(")) {
            if (stepMatch) tick += Number(stepMatch[1]);
            const isIdleCapture = !acted && !automaticStep && tick === 36;
            if (isIdleCapture) idleSteppedTo = tick;
            const png = acted || (isIdleCapture && sameChangeDuringIdle) ? sculptedPng : idlePng;
            return {
              phase: "playing",
              seed: 42,
              sceneId: "main",
              tick,
              png: "data:image/png;base64," + png.toString("base64"),
              audit: { probeDetected: true, worldLuminanceSpreadP95P10: 0.3 },
            };
          }
          if (script === "window.__PRESSMAKE__?.getSnapshot?.()") {
            return {
              schemaVersion: 1,
              phase: "playing",
              seed: 42,
              sceneId: "main",
              tick,
              metrics: { ...craftRuntime },
              recentEvents: [],
              objects: [],
            };
          }
          if (script.includes("const deadline = performance.now()")) {
            usedRafWait = true;
            return true;
          }
          return null;
        },
      });
      expect(usedRafWait).toBe(false);
      expect(idleSteppedTo).toBe(36);
      expect(automaticStep).toBe(true);
      expect(run.frames.localizedInputExercised ?? false).toBe(!sameChangeDuringIdle);
    }

    // 4. Negative: truly frozen fixed-camera frame STILL strictly fails even with localizedInteractionVerified
    const frozenCraft = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      gameplayMode: "generic-interactive",
      localizedInteractionVerified: true,
      frames: { ...pair, playingPng: idlePng, actionPng: idlePng },
      runtime: craftRuntime,
    });
    expect(frozenCraft.tier).toBe("graybox_rejected");

    // 5. Negative: faint full-frame +2 RGB compression noise STILL strictly fails
    const noiseStats = computeViewportFrameMotionStats(idlePng, faintNoisePng);
    expect(noiseStats.changedPixelRatio).toBe(0);
    const faintNoiseCraft = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      gameplayMode: "generic-interactive",
      localizedInteractionVerified: true,
      frames: { ...pair, playingPng: idlePng, actionPng: faintNoisePng },
      runtime: craftRuntime,
    });
    expect(faintNoiseCraft.tier).toBe("graybox_rejected");

    // 6. Negative: tiny 2-pixel cursor blink STILL strictly fails
    const blinkCraft = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      gameplayMode: "generic-interactive",
      localizedInteractionVerified: true,
      frames: { ...pair, playingPng: idlePng, actionPng: tinyBlinkPng },
      runtime: craftRuntime,
    });
    expect(blinkCraft.tier).toBe("graybox_rejected");

    // 7. Negative: flat graybox with localized patch change STILL strictly fails
    const grayboxMoved = encodeSyntheticPng(96, 54, (x, y) => {
      if (x >= 46 && x <= 49 && y >= 24 && y <= 27) return [220, 220, 220];
      if (x >= 44 && x <= 52 && y >= 24 && y <= 32) return [120, 120, 120];
      return [96, 96, 96];
    });
    const flatGrayboxCraft = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      gameplayMode: "generic-interactive",
      localizedInteractionVerified: true,
      frames: { ...pair, playingPng: makeFlatGrayboxPng(), actionPng: grayboxMoved },
      runtime: craftRuntime,
    });
    expect(flatGrayboxCraft.tier).toBe("graybox_rejected");
  });

  it("formats clear lookPreset mismatch diagnostics with both runtime and expected presets across quality & visual assessments", async () => {
    const richFrames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };

    const mismatch = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      frames: richFrames,
      runtime: {
        ...BASE_RUNTIME,
        postProcessActive: true,
        iblLoaded: true,
        lookPreset: "standard-pbr",
        renderCapabilityTier: "high-desktop",
        heroAssetKind: "procedural-hero",
        foregroundBoxCityRatio: 0.08,
      },
    });
    expect(mismatch.tier).toBe("graybox_rejected");
    const craftCheck = mismatch.checks.find((c) => c.id === "visual_craft_pipeline");
    expect(craftCheck?.passed).toBe(false);
    expect(craftCheck?.detail).toContain('lookPreset mismatch: runtime="standard-pbr", expected="stylized-cel"');
    expect(craftCheck?.detail).not.toContain("lookPreset=standard-pbr");
    expect(mismatch.rejectionReasons.join(" ")).toContain(
      'lookPreset mismatch: runtime="standard-pbr", expected="stylized-cel"',
    );

    const missingPreset = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      lookPreset: "stylized-cel",
      frames: richFrames,
      runtime: {
        ...BASE_RUNTIME,
        postProcessActive: true,
        iblLoaded: true,
        renderCapabilityTier: "high-desktop",
        heroAssetKind: "procedural-hero",
        foregroundBoxCityRatio: 0.08,
      },
    });
    expect(missingPreset.tier).toBe("unverified");
    expect(missingPreset.checks.find((c) => c.id === "visual_craft_pipeline")?.detail).toContain(
      'missing lookPreset (expected="stylized-cel")',
    );

    // End-to-end finalizeGatedEvidence also surfaces the clear diagnostic on visualAssessment.blockingIssues.
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-lookpreset-diag-"));
    try {
      const framesDir = path.join(root, "frames");
      await mkdir(framesDir, { recursive: true });
      const mobaPolicy = resolveProjectSceneAuditPolicy(
        "做一个类《王者荣耀》3D MOBA 俯视角中路竞技游戏",
        "stylized-cel",
        "custom-3d-runtime",
      );
      const profile: PlaytestProfile = {
        ...BLANK_PROFILE,
        lookPreset: "stylized-cel",
        sceneAuditPolicy: mobaPolicy,
        mandatoryAssertions: ["boot"],
      };
      const screenshots = ["frames/desktop.png", "frames/mobile.png"];
      const makeRuns = (runtimeLookPreset: string): ViewportQuality[] =>
        profile.viewports.map(({ id }) => ({
          viewport: id,
          frames: { ...richFrames, playingViewport: id, actionViewport: id },
          runtime: {
            ...BASE_RUNTIME,
            lookPreset: runtimeLookPreset,
            postProcessActive: true,
            iblLoaded: true,
            heroAssetKind: "procedural-hero",
            foregroundBoxCityRatio: 0.08,
            renderCapabilityTier: id === "desktop" ? "high-desktop" : "mobile-portrait",
            sceneAudit: {
              schemaVersion: 2,
              viewportId: id,
              actionFrame: { tick: richFrames.actionTick, sha256Hex: sha256Hex(richFrames.actionPng) },
              environmentActive: true,
              probeDetected: true,
              shadowMapEnabled: true,
              activeShadowLightCount: 1,
              visibleShadowCasterCount: 4,
              visibleShadowReceiverCount: 4,
              shadowReceiverDeltaRatio: 0.08,
              unlitOpaqueWorldMeshRatio: 0,
              unlitOpaqueWorldTriangleRatio: 0,
              repeatedPrimitiveDressingInstances: 4,
              texturedWorldSurfaceCount: 4,
              heroViewportWidthRatio: 0.0749,
              heroClipped: false,
              focalGeometry: "detailed",
              foregroundBoxScreenCoverage: 0.08,
              worldLuminanceSpreadP95P10: 0.42,
              defects: [],
            },
          },
        }));

      const mismatchedRuns = makeRuns("standard-pbr");
      for (const run of mismatchedRuns) await persistViewportQualityFrames(run, framesDir, root);
      const blocked = finalizeGatedEvidence({
        evidenceId: "ev-lookpreset-mismatch",
        artifactDigestHex: DIGEST,
        suiteVersion: "2.0.0",
        profile,
        seed: 42,
        startSceneId: "main",
        environments,
        assertions: profile.viewports.map((vp, i) => ({
          id: "boot",
          viewportId: vp.id,
          name: "Boot",
          mandatory: true,
          passed: true,
          screenshotPath: screenshots[i]!,
        })),
        contactSheetPaths: screenshots,
        tracePath: "trace.json",
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        allViewportsDetectedHook: true,
        durationMs: 700,
        qualityRuns: mismatchedRuns,
      });
      expect(blocked.promotable).toBe(false);
      expect(blocked.visualAssessment?.blockingIssues).toContain(
        'desktop: lookPreset mismatch: runtime="standard-pbr", expected="stylized-cel"',
      );

      // Once aligned to stylized-cel, MOBA top-down-arena heroViewportWidthRatio=0.0749 ships with zero HERO_FRAMING_OFF!
      const alignedRuns = makeRuns("stylized-cel");
      for (const run of alignedRuns) await persistViewportQualityFrames(run, framesDir, root);
      const shipped = finalizeGatedEvidence({
        evidenceId: "ev-moba-aligned",
        artifactDigestHex: DIGEST,
        suiteVersion: "2.0.0",
        profile,
        seed: 42,
        startSceneId: "main",
        environments,
        assertions: profile.viewports.map((vp, i) => ({
          id: "boot",
          viewportId: vp.id,
          name: "Boot",
          mandatory: true,
          passed: true,
          screenshotPath: screenshots[i]!,
        })),
        contactSheetPaths: screenshots,
        tracePath: "trace.json",
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        allViewportsDetectedHook: true,
        durationMs: 700,
        qualityRuns: alignedRuns,
      });
      expect(shipped.promotable).toBe(true);
      expect(shipped.visualAssessment?.verdict).toBe("ship");
      expect(shipped.visualAssessment?.score0to100).toBeGreaterThanOrEqual(VISUAL_CRAFT_POLICY.minimumScore);
      expect(shipped.sceneAudit?.warningDefectCodes).not.toContain("HERO_FRAMING_OFF");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("auto-detects top-down-arena for legacy MOBA projects without sceneAuditPolicy.cameraStyle at heroViewportWidthRatio=0.078 while still warning third-person projects (P2-9)", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-legacy-moba-camera-"));
    try {
      const framesDir = path.join(root, "frames");
      await mkdir(framesDir, { recursive: true });
      const legacyNoCameraStylePolicy = { lighting: "daylight" as const, setting: "land" as const };
      const screenshots = ["frames/desktop.png", "frames/mobile.png"];

      const buildRuns = (cameraOpts: { cameraPitchDeg?: number; cameraStyle?: "top-down-arena" | "third-person" }): ViewportQuality[] =>
        BLANK_PROFILE.viewports.map(({ id }) => ({
          viewport: id,
          frames: { ...richFrames, playingViewport: id, actionViewport: id },
          runtime: {
            ...BASE_RUNTIME,
            lookPreset: "stylized-cel",
            postProcessActive: true,
            iblLoaded: true,
            heroAssetKind: "glb",
            foregroundBoxCityRatio: 0.08,
            renderCapabilityTier: id === "desktop" ? "high-desktop" : "mobile-portrait",
            sceneAudit: {
              schemaVersion: 2,
              viewportId: id,
              actionFrame: { tick: richFrames.actionTick, sha256Hex: sha256Hex(richFrames.actionPng) },
              probeDetected: true,
              shadowMapEnabled: true,
              activeShadowLightCount: 1,
              visibleShadowCasterCount: 4,
              visibleShadowReceiverCount: 4,
              shadowReceiverDeltaRatio: 0.08,
              unlitOpaqueWorldMeshRatio: 0,
              unlitOpaqueWorldTriangleRatio: 0,
              repeatedPrimitiveDressingInstances: 4,
              texturedWorldSurfaceCount: 4,
              heroViewportWidthRatio: 0.078,
              heroClipped: false,
              focalGeometry: "detailed",
              foregroundBoxScreenCoverage: 0.08,
              worldLuminanceSpreadP95P10: 0.42,
              ...cameraOpts,
              defects: [],
            },
          },
        }));

      const makeEvidence = async (
        evidenceId: string,
        profileOverride: Partial<PlaytestProfile>,
        runs: ViewportQuality[],
      ) => {
        for (const run of runs) await persistViewportQualityFrames(run, framesDir, root);
        const profile: PlaytestProfile = {
          ...BLANK_PROFILE,
          lookPreset: "stylized-cel",
          sceneAuditPolicy: legacyNoCameraStylePolicy,
          mandatoryAssertions: ["boot"],
          ...profileOverride,
        };
        return finalizeGatedEvidence({
          evidenceId,
          artifactDigestHex: DIGEST,
          suiteVersion: "2.0.0",
          profile,
          seed: 42,
          startSceneId: profile.defaultSceneId,
          environments,
          assertions: profile.viewports.map((vp, i) => ({
            id: "boot",
            viewportId: vp.id,
            name: "Boot",
            mandatory: true,
            passed: true,
            screenshotPath: screenshots[i]!,
          })),
          contactSheetPaths: screenshots,
          tracePath: "trace.json",
          consoleErrors: [],
          waivedConsoleErrors: [],
          pageErrors: [],
          allViewportsDetectedHook: true,
          durationMs: 700,
          qualityRuns: runs,
        });
      };

      // 1. Legacy project omitting cameraStyle, with overhead camera pitch (55 deg) -> 0 HERO_FRAMING_OFF warnings!
      const overheadEv = await makeEvidence(
        "ev-legacy-overhead",
        { defaultSceneId: "main" },
        buildRuns({ cameraPitchDeg: 55, cameraStyle: "top-down-arena" }),
      );
      expect(overheadEv.promotable).toBe(true);
      expect(overheadEv.visualAssessment?.verdict).toBe("ship");
      expect(overheadEv.sceneAudit?.warningDefectCodes).not.toContain("HERO_FRAMING_OFF");
      expect(overheadEv.visualAssessment?.sceneAudit?.warningDefectCodes).not.toContain("HERO_FRAMING_OFF");

      // 2. A legacy MOBA scene cue corroborated by an overhead angle can pass.
      const mobaCueEv = await makeEvidence(
        "ev-legacy-moba-cue",
        { defaultSceneId: "starfall-rift-moba" },
        buildRuns({ cameraPitchDeg: 55 }),
      );
      expect(mobaCueEv.promotable).toBe(true);
      expect(mobaCueEv.sceneAudit?.warningDefectCodes).not.toContain("HERO_FRAMING_OFF");

      // 3. A steep third-person view keeps its own gate even when the other viewport is an arena camera.
      const mixedRuns = [buildRuns({ cameraPitchDeg: 55, cameraStyle: "top-down-arena" })[0]!,
        buildRuns({ cameraPitchDeg: 55, cameraStyle: "third-person" })[1]!];
      const thirdPersonEv = await makeEvidence(
        "ev-third-person-small",
        { defaultSceneId: "main" },
        mixedRuns,
      );
      expect(thirdPersonEv.sceneAudit?.warningDefectCodes).toContain("HERO_FRAMING_OFF");
      expect(thirdPersonEv.sceneAudit?.viewports.map((report) => report.defects.some((finding) => finding.code === "HERO_FRAMING_OFF")))
        .toEqual([false, true]);
      expect(thirdPersonEv.visualAssessment?.sceneAudit?.warningDefectCodes).toContain("HERO_FRAMING_OFF");

      // 4. Direct evaluateDeliverableQuality with lookSpecCameraStyle / prompt cues also suppresses false warning.
      const directMoba = evaluateDeliverableQuality({
        artifactDigestHex: DIGEST,
        suiteVersion: "2.0.0",
        archetypeId: "custom-3d-runtime",
        lookPreset: "stylized-cel",
        sceneAuditPolicy: legacyNoCameraStylePolicy,
        lookSpecCameraStyle: "top-down-arena",
        gameplayVerified: true,
        frames: { ...richFrames, playingViewport: "desktop", actionViewport: "desktop" },
        runtime: buildRuns({})[0]!.runtime,
      });
      const auditCheck = directMoba.checks.find((c) => c.id === "visual_scene_craft_audit");
      expect(auditCheck?.passed).toBe(true);
      expect(auditCheck?.detail).not.toContain("HERO_FRAMING_OFF");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("requires surface feedback only for explicit contracts and rejects invented contacts", () => {
    const richFrames = { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) };

    // 1. Custom 3D fighting game reporting ContactBus contactEventsCount=0 and surfaceTrailPoints=0 during neutral movement -> deliverable!
    const fightingNeutral = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      gameplayVerified: true,
      frames: richFrames,
      runtime: {
        ...BASE_RUNTIME,
        surfaceTrailPoints: 0,
        contactEventsCount: 0,
      },
    });
    expect(fightingNeutral.tier).toBe("deliverable");
    expect(fightingNeutral.score0to10).toBe(10);
    expect(fightingNeutral.checks.find((c) => c.id === "surface_feedback_and_trails")).toMatchObject({
      required: false,
      passed: true,
    });

    // 2. Custom 3D fighting game reporting combat ContactBus hits without continuous ground tracks -> deliverable!
    const { surfaceTrailPoints: _noTrailProp, ...fightingNoTrailRuntime } = BASE_RUNTIME;
    const fightingCombat = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      gameplayVerified: true,
      frames: richFrames,
      runtime: {
        ...fightingNoTrailRuntime,
        contactEventsCount: 5,
      },
    });
    expect(fightingCombat.tier).toBe("deliverable");
    expect(fightingCombat.checks.find((c) => c.id === "surface_feedback_and_trails")).toMatchObject({
      required: false,
      passed: true,
    });

    const intermittentTrails = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "2.0.0",
      archetypeId: "custom-3d-runtime",
      gameplayVerified: true,
      frames: richFrames,
      runtime: { ...BASE_RUNTIME, surfaceTrailPoints: 1 },
    });
    expect(intermittentTrails.checks.find((c) => c.id === "surface_feedback_and_trails")).toMatchObject({
      required: false,
      passed: true,
    });

    const { renderObservation, contactEventsCount, ...noBus } = BASE_RUNTIME;
    const contract = { artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId: "custom-3d-runtime",
      gameplayVerified: true, frames: richFrames, requiresSurfaceTrails: true };
    const passes = (runtime: ViewportQuality["runtime"]) => evaluateDeliverableQuality({ ...contract, runtime })
      .checks.find(c => c.id === "surface_feedback_and_trails")!.passed;
    expect(passes({ ...noBus, contactEventsCount: 999 })).toBe(false);
    expect(passes({ ...noBus, renderObservation, surfaceTrailPoints: 1 })).toBe(true);
    expect(passes({ ...noBus, surfaceFeedbackVerified: true })).toBe(true);

    for (const archetypeId of ["slope-glide-3d", "street-racer-3d", "ocean-skiff-3d"] as const) {
      const racingNoTrails = evaluateDeliverableQuality({
        artifactDigestHex: DIGEST,
        suiteVersion: "2.0.0",
        archetypeId,
        gameplayVerified: true,
        frames: richFrames,
        runtime: {
          ...BASE_RUNTIME,
          ...(archetypeId === "ocean-skiff-3d" ? { attachmentErrorMeters: 0.05 } : {}),
          surfaceTrailPoints: 0,
          contactEventsCount: 0,
        },
      });
      expect(racingNoTrails.tier).toBe("deliverable");
      expect(racingNoTrails.checks.find((c) => c.id === "surface_feedback_and_trails")).toMatchObject({
        required: false,
        passed: true,
      });
    }
  });

  it("persists pre-hit, hold and settled references by frame role even for identical PNGs", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-qg-uicraft-v2-"));
    try {
      const framesDir = path.join(root, "frames");
      await mkdir(framesDir, { recursive: true });
      const mkPng = (v: number) => encodeSyntheticPng(4, 4, () => [v, v, v]);
      const beforePng = mkPng(40);
      const holdPng = mkPng(120);
      const settledPng = holdPng;
      const beforeSha = sha256Hex(beforePng);
      const holdSha = sha256Hex(holdPng);
      const settledSha = sha256Hex(settledPng);

      const run: ViewportQuality = {
        viewport: "desktop",
        frames: {},
        runtime: { ...BASE_RUNTIME },
        uiCraftFrames: [
          { role: "before-hit", png: beforePng, sha256Hex: beforeSha, tick: 10, seed: 42, sceneId: "arena" },
          { role: "hold", png: holdPng, sha256Hex: holdSha, tick: 16, seed: 42, sceneId: "arena" },
          { role: "settled", png: settledPng, sha256Hex: settledSha, tick: 32, seed: 42, sceneId: "arena" },
        ],
        uiCraftViewports: [
          {
            viewportId: "desktop",
            phase: "playing",
            tick: 10,
            screenshotSha256Hex: beforeSha,
            textSamples: [],
            primaryControls: [],
            roundTimer: {
              viewportId: "desktop",
              contentRectCss: [0, 0, 1280, 720],
              elements: [{ rectCss: [600, 16, 80, 32], clippedRectCss: [600, 16, 80, 32], visible: true, clipped: false, hasVisibleContent: true }],
              tick: 10,
              screenshotSha256Hex: beforeSha,
            },
            fighterHudTrace: {
              viewportId: "desktop",
              hasOpposingHpBars: true,
              hasOpposingPortraits: true,
              beforeHit: { tick: 10, currentWidthRatio: 1, trailWidthRatio: 1, screenshotSha256Hex: beforeSha },
              holdFrame: { tick: 16, currentWidthRatio: 0.6, trailWidthRatio: 1, screenshotSha256Hex: holdSha },
              settledFrame: { tick: 32, currentWidthRatio: 0.6, trailWidthRatio: 0.6, screenshotSha256Hex: settledSha },
            },
            actorRigDiagnostics: [
              { actorId: "hero", role: "fighter", required: true, hasSkinBinding: true, jointCount: 16, activeSource: "vertex-sampled", maxSkinnedVertexDisplacementRatio: 0.12, tick: 16, screenshotSha256Hex: holdSha },
            ],
          },
        ],
      };

      await persistViewportQualityFrames(run, framesDir, root);
      const vp = run.uiCraftViewports![0]!;
      expect(vp.screenshotRef).toBe("frames/ui-craft-desktop-before-hit.png");
      expect(vp.roundTimer?.screenshotRef).toBe("frames/ui-craft-desktop-before-hit.png");
      expect(vp.fighterHudTrace?.beforeHit.screenshotRef).toBe("frames/ui-craft-desktop-before-hit.png");
      expect(vp.fighterHudTrace?.holdFrame.screenshotRef).toBe("frames/ui-craft-desktop-hold.png");
      expect(vp.fighterHudTrace?.settledFrame.screenshotRef).toBe("frames/ui-craft-desktop-settled.png");
      expect(vp.actorRigDiagnostics?.[0]?.screenshotRef).toBe("frames/ui-craft-desktop-hold.png");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Wave 1B — visual-review-v2 Honest Gate (No Fake-100 Visual Ship, No Anti-Box Pressure, Strict Hard Technical Facts)", () => {
  const mkRainbowStripePng = (shift: number) =>
    encodeSyntheticPng(96, 54, (x, y) => {
      const band = (x + shift * 7 + y * 3) % 6;
      const colors: [number, number, number][] = [
        [255, 24, 36],
        [255, 210, 0],
        [24, 240, 80],
        [0, 220, 255],
        [40, 80, 255],
        [235, 35, 220],
      ];
      return colors[band]!;
    });

  const mkMonochrome2DPng = (shift: number) =>
    encodeSyntheticPng(96, 54, (x, y) => {
      // Strictly 2 colors: deep ink background + crisp white player/platforms
      const isSprite = x >= 20 + shift && x <= 38 + shift && y >= 22 && y <= 36;
      const isFloor = y >= 46;
      return isSprite || isFloor ? [242, 242, 242] : [8, 8, 8];
    });

  const mkNocturnalPng = (shift: number) =>
    encodeSyntheticPng(96, 54, (x, y) => {
      // Intentional dark nocturnal scene (~5% non-black pixels, low color bin count)
      const isCarHeadlight = x >= 40 + shift && x <= 52 + shift && y >= 32 && y <= 40;
      const isLamp = (x === 16 || x === 76) && y >= 10 && y <= 14;
      if (isCarHeadlight) return [190, 200, 225];
      if (isLamp) return [150, 110, 60];
      return [4, 5, 9];
    });

  const mkAllBlackPng = () => encodeSyntheticPng(96, 54, () => [0, 0, 0]);
  const mkSolidBlankPng = () => encodeSyntheticPng(96, 54, () => [128, 128, 128]);

  const v2Profile: PlaytestProfile = {
    engineId: "three-3d",
    archetypeId: "custom-3d-runtime",
    defaultSeed: 42,
    defaultSceneId: "main",
    lookPreset: "standard-pbr",
    visualGateMode: "visual-review-v2",
    bootTimeoutMs: 10_000,
    requiresPressMakeHook: true,
    requiresWebGL: true,
    requireHardware3D: true,
    requireAudioResponse: true,
    viewports: [
      { id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false },
    ],
    mandatoryAssertions: ["boot_no_errors", "real_input_moves_player", "restart_resets_state_cleanly"],
  };

  const hwEnv: RuntimeEnvironmentInfo[] = [
    {
      browserName: "chromium",
      browserVersion: "156.0.0.0",
      gpuBackend: "ANGLE Metal",
      gpuRenderer: "ANGLE (Apple, Apple M5 Pro)",
      renderMode: "hardware",
      gameplayCanvasBackend: "webgl2",
      webgl2Available: true,
      viewportId: "desktop",
      viewportWidth: 1280,
      viewportHeight: 720,
    },
  ];

  const passingAssertions = [
    { id: "boot_no_errors", viewportId: "desktop" as const, name: "Boot", mandatory: true, passed: true, screenshotPath: "frames/02-desktop-playing.png" },
    { id: "real_input_moves_player", viewportId: "desktop" as const, name: "Input", mandatory: true, passed: true, screenshotPath: "frames/03-desktop-action.png" },
    { id: "restart_resets_state_cleanly", viewportId: "desktop" as const, name: "Restart", mandatory: true, passed: true },
  ];

  it("caps every device with a primitive or unlit world, including when other devices are healthy", () => {
    const actionPng = makeRichScenePng(10);
    const frames = { ...pair, playingPng: makeRichScenePng(0), actionPng };
    const sceneAudit: ReturnType<typeof createEmptySceneAuditReport> = {
      ...createEmptySceneAuditReport("desktop"), probeDetected: true, worldLuminanceSpreadP95P10: 0.4,
      actionFrame: { tick: pair.actionTick, sha256Hex: sha256Hex(actionPng) },
      visibleModelHashes: [DIGEST], environmentActive: true, texturedWorldSurfaceCount: 3,
    };
    const healthy = { ...BASE_RUNTIME, rendererBackend: "webgl2", sceneAudit };
    const evaluate = (patch: Partial<typeof sceneAudit>, craftExemption?: "pure-procedural" | "minimalist") =>
      evaluateDeliverableQuality({
        artifactDigestHex: DIGEST, suiteVersion: "2", archetypeId: "custom-3d-runtime",
        visualGateMode: "visual-review-v2", lookPreset: "standard-pbr", frames,
        ...(craftExemption ? { craftExemption } : {}), runtime: { ...healthy, sceneAudit: { ...sceneAudit, ...patch } },
      });
    expect(evaluate({}).score0to10).toBe(10);
    const spam = { repeatedPrimitiveDressingInstances: 48 };
    const unlit = { unlitOpaqueWorldTriangleRatio: 0.8 };
    const bare = { visibleModelHashes: [], environmentActive: false, rivalGlbCount: 2 };
    for (const patch of [spam, unlit, bare]) expect(evaluate(patch).score0to10).toBeLessThan(10);
    const toy = { ...spam, ...unlit, ...bare };
    const result = evaluate(toy);
    expect(result.score0to10).toBeLessThanOrEqual(5.5);
    expect(result.tier).toBe("graybox_rejected");
    for (const code of ["PRIMITIVE_WORLD_GEOMETRY", "PRIMITIVE_DRESSING_SPAM", "UNLIT_WORLD_MATERIALS",
      "MISSING_3D_GLB_ASSETS", "MISSING_PBR_IBL_ENVIRONMENT"]) expect(result.rejectionReasons.join(" ")).toContain(code);
    expect(evaluate(toy, "pure-procedural").score0to10).toBe(10);
    expect(evaluate({ ...toy, artStyle: "minimalist-geometric" }).score0to10).toBe(10);
    expect(evaluate({ ...toy, artStyle: "cel-cartoon" }).score0to10).toBeLessThanOrEqual(5.5);
    expect(evaluate({ ...toy, artStyle: "minimalist-geometric",
      actionFrame: { tick: pair.actionTick - 1, sha256Hex: sha256Hex(actionPng) } }).score0to10).toBeLessThanOrEqual(5.5);
    const profile = { ...v2Profile, viewports: BLANK_PROFILE.viewports };
    const mixed = assessViewportQuality(DIGEST, "2", profile,
      environments.map(env => ({ ...env, gameplayCanvasBackend: "webgl2" })), [
        { viewport: "desktop", frames, runtime: healthy },
        { viewport: "mobile", frames: { ...frames, playingViewport: "mobile", actionViewport: "mobile" },
          runtime: { ...healthy, sceneAudit: { ...sceneAudit, ...toy, viewportId: "mobile" } } },
      ], true);
    expect(mixed.score0to10).toBeLessThanOrEqual(5.5);
    expect(mixed.rejectionReasons.join(" ")).toContain("mobile: visual_craft_pipeline");
    const evidence = finalizeGatedEvidence({
      evidenceId: "greybox", artifactDigestHex: DIGEST, suiteVersion: "2", profile: v2Profile,
      seed: 42, startSceneId: "main", environments: hwEnv, assertions: passingAssertions,
      contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
      tracePath: "trace.json", consoleErrors: [], waivedConsoleErrors: [], pageErrors: [],
      allViewportsDetectedHook: true, durationMs: 100,
      qualityRuns: [{ viewport: "desktop", frames, runtime: { ...healthy, sceneAudit: { ...sceneAudit, ...toy } } }],
    });
    expect(evidence.promotable).toBe(false);
    expect(evidence.qualityAssessment?.score0to10).toBeLessThanOrEqual(5.5);
  });

  it("1-point rainbow-stripe + 8-sided-cylinder sample gets playabilityStatus=verified under visual-review-v2, NEVER visual_passed or verdict=ship", () => {
    const p1 = mkRainbowStripePng(0);
    const p2 = mkRainbowStripePng(3);
    const actionHash = sha256Hex(p2);

    // High-variance rainbow stripes + low box ratio (octagonal cylinders spoofed legacy proxy to 100/100 ship!)
    const rainbowRun: ViewportQuality = {
      viewport: "desktop",
      frames: {
        playingViewport: "desktop",
        actionViewport: "desktop",
        playingTick: 10,
        actionTick: 34,
        playingPng: p1,
        actionPng: p2,
        inputExercised: true,
      },
      capturedFrames: {
        playing: { path: "frames/quality-desktop-playing.png", sha256Hex: sha256Hex(p1), tick: 10 },
        action: { path: "frames/quality-desktop-action.png", sha256Hex: actionHash, tick: 34 },
      },
      runtime: {
        ...BASE_RUNTIME,
        rendererBackend: "webgl2",
        lookPreset: "standard-pbr",
        postProcessActive: true,
        iblLoaded: true,
        heroAssetKind: "glb",
        foregroundBoxCityRatio: 0.001,
        renderCapabilityTier: "high-desktop",
        sceneAudit: {
          schemaVersion: 2,
          viewportId: "desktop",
          actionFrame: { tick: 34, sha256Hex: actionHash },
          probeDetected: true,
          shadowMapEnabled: true,
          activeShadowLightCount: 1,
          visibleShadowCasterCount: 4,
          visibleShadowReceiverCount: 4,
          shadowReceiverDeltaRatio: 0.04,
          unlitOpaqueWorldMeshRatio: 0,
          unlitOpaqueWorldTriangleRatio: 0,
          repeatedPrimitiveDressingInstances: 0,
          texturedWorldSurfaceCount: 19,
          focalGeometry: "detailed",
          visibleModelHashes: [DIGEST], environmentActive: true,
          foregroundBoxScreenCoverage: 0.0013,
          heroClipped: false,
          heroViewportWidthRatio: 0.24,
          worldLuminanceSpreadP95P10: 0.52,
          defects: [],
        },
      },
    };

    const evidence = finalizeGatedEvidence({
      evidenceId: "ev-v2-rainbow",
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      profile: v2Profile,
      seed: 42,
      startSceneId: "main",
      environments: hwEnv,
      assertions: passingAssertions,
      contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 1200,
      qualityRuns: [rainbowRun],
    });

    // Technically playable draft is allowed into preview
    expect(evidence.visualGateMode).toBe("visual-review-v2");
    expect(evidence.playabilityStatus).toBe("verified");
    expect(evidence.promotable).toBe(true);
    // MUST NEVER grant formal visual pass or fake 100/100 ship!
    expect(evidence.visualDeliveryStatus).toBe("pending_visual_review");
    expect(resolveVisualDeliveryStatus(evidence, v2Profile)).toBe("pending_visual_review");
    expect(evidence.visualAssessment?.verdict).not.toBe("ship");
    expect(evidence.visualAssessment?.score0to100).toBe(0);
    expect(isVisuallyDeliverable(evidence, v2Profile)).toBe(false);
    expect(
      evaluatePromotionGate(evidence, v2Profile, {
        artifactDigestHex: DIGEST,
        testSuiteVersion: "1.1.0",
        seed: 42,
        startSceneId: "main",
        requireVisualDelivery: true,
      }).promotable,
    ).toBe(false);

    // Diagnostic telemetry checks are explicitly non-required
    expect(evidence.qualityAssessment?.checks.find((c) => c.id === "visual_non_graybox_variance")?.required).toBe(false);
    expect(evidence.qualityAssessment?.checks.find((c) => c.id === "visual_craft_pipeline")?.required).toBe(false);

    // Even if a forged legacy proxy visualAssessment with verdict="ship" is passed in, v2 refuses to promote it to visual_passed!
    const forgedEvidence = finalizeGatedEvidence({
      evidenceId: "ev-v2-forged-ship",
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      profile: v2Profile,
      seed: 42,
      startSceneId: "main",
      environments: hwEnv,
      assertions: passingAssertions,
      contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 1200,
      qualityRuns: [rainbowRun],
      visualAssessment: {
        schemaVersion: 1,
        artifactDigestHex: DIGEST,
        rubricVersion: "visual-craft-v2",
        score0to100: 100,
        threshold0to100: 75,
        verdict: "ship",
        subscores: {
          heroSilhouette: 100,
          worldComposition: 100,
          lightingMaterials: 100,
          artCohesion: 100,
          motionEffects: 100,
          gameplayReadability: 100,
        },
        blockingIssues: [],
        createdAt: new Date().toISOString(),
      },
    });
    expect(forgedEvidence.visualDeliveryStatus).toBe("pending_visual_review");
    expect(forgedEvidence.visualAssessment?.verdict).not.toBe("ship");
    expect(isVisuallyDeliverable(forgedEvidence, v2Profile)).toBe(false);
  });

  it.each(["desktop", "mobile"] as const)("samples the declared action on %s even when ambient motion passes", async viewport => {
    const before = makeFlatGrayboxPng(), after = makeRichScenePng(12);
    const ambient = makeRichScenePng(0);
    const probe = {
      action: "Shape the clay", expected: "The vessel widens",
      desktop: [{ type: "key" as const, code: "KeyQ" }],
      mobile: [{ type: "tap" as const, at: { target: "sculpt" } }],
      metric: { name: "widened", equals: true },
    };
    for (const outcome of ["success", "failed", "reset", "no probe"]) {
      let tick = 1, seed = 42, acted = false, generic = 0, replays = 0;
      const run = await collectViewportQuality({
        viewport, seed,
        profile: { ...BLANK_PROFILE, ...(outcome === "no probe" ? {} : { experienceProbe: probe }) },
        evaluate: async script => {
          if (script === "window.__PRESSMAKE__?.getSnapshot?.()") return {
            schemaVersion: 1, phase: "playing", seed, sceneId: "main", tick,
            metrics: { widened: acted }, recentEvents: [], objects: [],
          };
          return null;
        },
        capture: async label => label === "playing" ? before : acted ? after : ambient,
        withGameplayInput: async observe => { generic++; tick = 17; await observe(); },
        replayRepresentativeAction: async declared => {
          expect(declared).toEqual(probe);
          replays++;
          if (outcome === "failed") throw Error("Missing trusted input or release");
          if (outcome === "reset") seed++;
          acted = true;
          tick = 140;
        },
      });
      if (outcome === "failed") {
        expect(run.runtime.replayFailure).toEqual({
          viewportId: viewport, action: probe.action, error: "Error: Missing trusted input or release",
        });
        const evidence = finalizeGatedEvidence({
          evidenceId: "failed-replay", artifactDigestHex: DIGEST, suiteVersion: "2",
          profile: { ...BLANK_PROFILE, viewports: BLANK_PROFILE.viewports.filter(v => v.id === viewport),
            visualGateMode: "visual-review-v2", experienceProbe: probe },
          seed, startSceneId: "main", environments: environments.filter(env => env.viewportId === viewport), assertions: [],
          contactSheetPaths: ["frame.png"], tracePath: "trace.json", consoleErrors: [], waivedConsoleErrors: [],
          pageErrors: [], allViewportsDetectedHook: true, durationMs: 100, qualityRuns: [run],
        });
        expect(evidence.promotable).toBe(false);
        expect(evidence.assertions).toContainEqual(expect.objectContaining({
          id: "quality_action_replayed", viewportId: viewport, name: probe.action,
          passed: false, message: "Error: Missing trusted input or release",
        }));
        expect(evidence.qualityAssessment?.rejectionReasons.join(" ")).toContain(
          'Replay failed on ' + viewport + ' for "Shape the clay": Error: Missing trusted input or release');
      }
      if (outcome === "no probe") {
        expect([generic, replays]).toEqual([1, 0]);
        expect(run.frames.actionPng).toBe(ambient);
      } else {
        expect([generic, replays]).toEqual([0, 1]);
        if (outcome === "success") {
          expect(run.frames.actionPng).toBe(after);
          expect(run.frames.actionTick).toBe(140);
        } else {
          expect(run.frames.actionPng).toBeUndefined();
          expect(run.frames.inputExercised).toBeFalsy();
        }
      }
    }
  });

  it.each(["same", "built-in", "no scene", "during capture", "during audit", "advanced", "scene", "new reset", "seed"] as const)(
    "reuses only a matching host restart frame before a fresh action (%s)", async condition => {
      const before = makeFlatGrayboxPng(), after = makeRichScenePng(12);
      let tick = 22;
      const snapshot = () => ({
        schemaVersion: 1 as const, phase: "playing" as const, seed: 42, sceneId: "room", tick,
        metrics: { activated: tick > 22 }, recentEvents: [], objects: [],
      });
      const captures: string[] = [];
      const run = await collectViewportQuality({
        viewport: "desktop", seed: 42, profile: { ...BLANK_PROFILE,
          ...(condition === "built-in" ? { skeletonId: "unbound-nightline" } : {}), experienceProbe: {
          action: "Open", expected: "Door opens", desktop: [{ type: "key", code: "KeyQ" }],
          mobile: [{ type: "tap", at: { target: "door" } }], metric: { name: "activated", equals: true },
        } },
        restartFrame: { png: before, before: { ...snapshot(), tick: condition === "during capture" ? 21 : 22 }, snapshot: { ...snapshot(),
          ...(condition === "advanced" ? { tick: 21 } : {}),
          ...(condition === "scene" ? { sceneId: "other" } : {}),
          ...(condition === "seed" ? { seed: 8 } : {}),
        } },
        evaluate: async script => {
          if (script === "window.__PRESSMAKE__?.getSnapshot?.()") return snapshot();
          if (script.includes("?.restart !==")) return condition !== "new reset";
          if (script.includes("typeof window.__pmCaptureGameplayAuditFrame")) {
            return condition === "no scene" || condition === "during audit";
          }
          if (script.includes("__pmCaptureGameplayAuditFrame?.(") && condition === "during audit" && tick === 22) tick = 23;
          return null;
        },
        capture: async label => { captures.push(label); return label === "playing" ? before : after; },
        replayRepresentativeAction: async () => { tick = 55; },
      });
      expect(captures).toEqual(["same", "built-in", "no scene"].includes(condition) ? ["action"] : ["playing", "action"]);
      expect(run.frames.playingPng).toBe(before);
      expect(run.frames.actionPng).toBe(after);
      expect(run.frames.actionTick).toBe(55);
    },
  );

  it("collects a matched idle frame for a quiet action on a static 2D surface", async () => {
    const empty = encodeSyntheticPng(320, 180, (x, y) => x % 21 < 2 || y % 21 < 2 ? [75, 75, 75] : [1, 1, 1]);
    const placed = encodeSyntheticPng(320, 180, (x, y) =>
      (x >= 66 && x < 74 && y >= 66 && y < 74) || x % 21 < 2 || y % 21 < 2 ? [75, 75, 75] : [1, 1, 1]);
    for (const ambient of [false, true]) {
      let acted = false, idle = false;
      const run = await collectViewportQuality({
        viewport: "desktop", seed: 42,
        profile: { ...BLANK_PROFILE, engineId: "phaser-2d", visualGateMode: "visual-review-v2",
          experienceProbe: { action: "place", expected: "mark", metric: { name: "placed", equals: true },
            desktop: [{ type: "tap", at: { x: 0.2, y: 0.4 } }], mobile: [{ type: "tap", at: { x: 0.2, y: 0.4 } }] } },
        replayRepresentativeAction: async () => { acted = true; },
        capture: async () => acted || (idle && ambient) ? placed : empty,
        evaluate: async script => {
          if (script.includes(".restart?.(")) { acted = false; return null; }
          if (script.includes("const deadline = performance.now()")) { idle = true; return true; }
          if (script === "window.__PRESSMAKE__?.getSnapshot?.()") return {
            schemaVersion: 1, phase: "playing", seed: 42, sceneId: "main", tick: acted || idle ? 20 : 1,
            metrics: { placed: acted }, recentEvents: [], objects: [],
          };
          return null;
        },
      });
      expect(run.frames.idlePng).toBe(ambient ? placed : empty);
      expect(run.frames.localizedInputExercised === true).toBe(!ambient);
    }
  });

  it("requires verified local change against idle for small two-tone board and dark UI feedback", () => {
    const tile = (placed: boolean, size = 8) => encodeSyntheticPng(640, 360, (x, y) => {
      if (placed && x >= 112 && x < 112 + size && y >= 91 && y < 91 + size) return [68, 68, 68];
      return x % 30 < 2 || y % 30 < 2 ? [68, 68, 68] : [4, 4, 4];
    });
    const base = tile(false), moved = tile(true);
    const check = (actionPng: Buffer, idlePng: Buffer, verified = true, inputExercised = true) => {
      const assessment = evaluateDeliverableQuality({
        artifactDigestHex: DIGEST, suiteVersion: "1.1.0", archetypeId: "custom-2d-runtime",
        visualGateMode: "visual-review-v2", gameplayMode: "generic-interactive",
        localizedInteractionVerified: verified, requireHardwareBackend: false, requireAudioResponse: false,
        frames: { ...pair, inputExercised, playingPng: base, actionPng, idlePng },
        runtime: { ...BASE_RUNTIME, rendererBackend: "canvas2d" },
      });
      return assessment.checks.find(c => c.id === "visual_scene_craft_audit")?.passed;
    };
    expect(check(moved, base)).toBe(true);
    expect(check(base, base)).toBe(false);
    expect(check(moved, moved)).toBe(false);
    expect(check(moved, base, false)).toBe(false);
    expect(check(moved, base, true, false)).toBe(false);
    expect(check(tile(true, 2), base)).toBe(false);
    expect(check(encodeSyntheticPng(640, 360, () => [0, 0, 0]), base)).toBe(false);
  });

  it("never falsely rejects monochrome 2D, dark nocturnal, or voxel/box-architecture games under visual-review-v2", () => {
    // 1. Monochrome 2D (strictly 2 color bins)
    const mono1 = mkMonochrome2DPng(0);
    const mono2 = mkMonochrome2DPng(10);
    expect(analyzePngVisualMetrics(mono1).distinctColorBins).toBe(2);
    const monoEval = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      archetypeId: "custom-2d-runtime",
      visualGateMode: "visual-review-v2",
      requireHardwareBackend: false,
      requireAudioResponse: true,
      frames: { ...pair, playingPng: mono1, actionPng: mono2 },
      runtime: { ...BASE_RUNTIME, rendererBackend: "canvas2d" },
    });
    expect(monoEval.rejectionReasons).toEqual([expect.stringContaining("pending_visual_review")]);
    expect(monoEval.tier).not.toBe("graybox_rejected");

    // 2. Dark nocturnal scene (very low nonBlackRatio ~0.04, 3 color bins, NO special nocturnal policy required!)
    const night1 = mkNocturnalPng(0);
    const night2 = mkNocturnalPng(10);
    const nightMetrics = analyzePngVisualMetrics(night1);
    expect(nightMetrics.nonBlackRatio).toBeLessThan(0.15);
    expect(nightMetrics.distinctColorBins).toBeLessThan(10);
    const nightEval = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      archetypeId: "custom-3d-runtime",
      visualGateMode: "visual-review-v2",
      requireHardwareBackend: true,
      requireAudioResponse: true,
      frames: { ...pair, playingPng: night1, actionPng: night2 },
      runtime: { ...BASE_RUNTIME, rendererBackend: "webgl2", sceneAudit: {
        ...createEmptySceneAuditReport("desktop"), probeDetected: true, environmentActive: true,
        actionFrame: { tick: pair.actionTick, sha256Hex: sha256Hex(night2) }, worldLuminanceSpreadP95P10: 0.1,
      } },
    });
    expect(nightEval.rejectionReasons).toEqual([expect.stringContaining("pending_visual_review")]);
    expect(nightEval.tier).not.toBe("graybox_rejected");

    // 3. Voxel / box-architecture aesthetic (high foregroundBoxScreenCoverage=0.9, 120 primitive instances, plain-box focal)
    const voxelAction = makeRichScenePng(10);
    const voxelRun: ViewportQuality = {
      viewport: "desktop",
      frames: { ...pair, playingTick: 2, actionTick: 18, playingPng: makeRichScenePng(0), actionPng: voxelAction },
      capturedFrames: {
        playing: { path: "frames/quality-desktop-playing.png", sha256Hex: sha256Hex(makeRichScenePng(0)), tick: 2 },
        action: { path: "frames/quality-desktop-action.png", sha256Hex: sha256Hex(voxelAction), tick: 18 },
      },
      runtime: {
        ...BASE_RUNTIME,
        rendererBackend: "webgl2",
        foregroundBoxCityRatio: 0.92,
        heroAssetKind: "primitive-box",
        postProcessActive: false,
        iblLoaded: false,
        sceneAudit: {
          schemaVersion: 2,
          viewportId: "desktop",
          artStyle: "voxel",
          actionFrame: { tick: 18, sha256Hex: sha256Hex(voxelAction) },
          probeDetected: true,
          shadowMapEnabled: false,
          activeShadowLightCount: 0,
          visibleShadowCasterCount: 0,
          visibleShadowReceiverCount: 0,
          unlitOpaqueWorldMeshRatio: 0.6,
          unlitOpaqueWorldTriangleRatio: 0.6,
          repeatedPrimitiveDressingInstances: 120,
          texturedWorldSurfaceCount: 0,
          focalGeometry: "plain-box",
          foregroundBoxScreenCoverage: 0.88,
          heroClipped: false,
          heroViewportWidthRatio: 0.25,
          worldLuminanceSpreadP95P10: 0.05,
          defects: [],
        },
      },
    };
    const voxelEvidence = finalizeGatedEvidence({
      evidenceId: "ev-v2-voxel",
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      profile: v2Profile,
      seed: 42,
      startSceneId: "main",
      environments: hwEnv,
      assertions: passingAssertions,
      contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 900,
      qualityRuns: [voxelRun],
    });
    expect(voxelEvidence.playabilityStatus).toBe("verified");
    expect(voxelEvidence.promotable).toBe(true);
    expect(voxelEvidence.sceneAudit?.passed).toBe(true);
    expect(voxelEvidence.sceneAudit?.blockingDefectCodes).toEqual([]);
    expect(voxelEvidence.visualAssessment?.blockingIssues).toEqual([]);
    expect(voxelEvidence.qualityAssessment?.rejectionReasons).toEqual([expect.stringContaining("pending_visual_review")]);
    // Zero anti-box repair directives in rejectionReasons or blockingIssues
    expect(JSON.stringify(voxelEvidence.qualityAssessment?.rejectionReasons)).not.toMatch(/foregroundBox|primitive-box|plain box/i);
  });

  it("promotes a healthy game without trail metrics and still blocks real failures", () => {
    const { contactEventsCount, surfaceTrailPoints, renderObservation, ...runtime } = BASE_RUNTIME;
    const params: Parameters<typeof finalizeGatedEvidence>[0] = {
      evidenceId: "ev-v2-no-feedback-contract", artifactDigestHex: DIGEST, suiteVersion: "1.1.0",
      profile: v2Profile, seed: 42, startSceneId: "main", environments: hwEnv, assertions: passingAssertions,
      contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
      tracePath: "trace.json", consoleErrors: [], waivedConsoleErrors: [], pageErrors: [],
      allViewportsDetectedHook: true, durationMs: 1200,
      qualityRuns: [{
        viewport: "desktop", runtime: { ...runtime, rendererBackend: "webgl2" },
        frames: { ...pair, playingPng: makeRichScenePng(0), actionPng: makeRichScenePng(10) },
      }],
    };
    const healthy = finalizeGatedEvidence(params);
    expect(healthy.promotable).toBe(true);
    expect(healthy.qualityAssessment?.checks.find(c => c.id === "surface_feedback_and_trails")?.required).toBe(false);
    for (const failure of [
      { consoleErrors: ["uncaught error"] }, { pageErrors: ["TypeError"] },
      ...passingAssertions.map(failed => ({ assertions: passingAssertions.map(a => ({ ...a, passed: a !== failed })) })),
      { qualityRuns: [{ ...params.qualityRuns![0]!, frames: { ...pair, playingPng: mkAllBlackPng(), actionPng: mkAllBlackPng() } }] },
    ]) {
      expect(finalizeGatedEvidence({ ...params, ...failure }).promotable).toBe(false);
    }

    const profile: PlaytestProfile = { ...v2Profile, requiresSurfaceTrails: true, experienceProbe: {
      action: "Make a mark", expected: "The surface changes", desktop: [{ type: "key", code: "Space" }],
      mobile: [{ type: "tap", at: { target: "action" } }], metric: { name: "surfaceFeedback", equals: true },
    } };
    const missing = finalizeGatedEvidence({ ...params, profile });
    expect(missing.promotable).toBe(false);
    const verified = finalizeGatedEvidence({ ...params, profile, assertions: [...passingAssertions,
      { id: "representative_action_replayed", viewportId: "desktop", name: "Make a mark", mandatory: true, passed: true },
    ] });
    expect(verified.qualityAssessment?.checks.find(c => c.id === "surface_feedback_and_trails")?.passed).toBe(true);
  });

  it("strictly fails playabilityStatus on hard technical failures under visual-review-v2 (black/blank/frozen frame, HUD clip, hero occluded, software fallback, dead audio)", () => {
    const rich1 = makeRichScenePng(0);
    const rich2 = makeRichScenePng(10);

    const runWith = (runOverride: Partial<ViewportQuality>, envOverride?: Partial<RuntimeEnvironmentInfo>) =>
      finalizeGatedEvidence({
        evidenceId: "ev-v2-hard-fail",
        artifactDigestHex: DIGEST,
        suiteVersion: "1.1.0",
        profile: v2Profile,
        seed: 42,
        startSceneId: "main",
        environments: [{ ...hwEnv[0]!, ...envOverride }],
        assertions: passingAssertions,
        contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
        tracePath: "trace.json",
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        allViewportsDetectedHook: true,
        durationMs: 800,
        qualityRuns: [
          {
            viewport: "desktop",
            frames: { ...pair, playingPng: rich1, actionPng: rich2 },
            runtime: { ...BASE_RUNTIME, rendererBackend: "webgl2" },
            ...runOverride,
          },
        ],
      });

    // A bright HUD or action PNG cannot replace the submitted WebGPU scene.
    const noGpuScene = runWith({}, { gameplayCanvasBackend: "webgpu" });
    expect(noGpuScene.playabilityStatus).toBe("failed");
    expect(noGpuScene.promotable).toBe(false);
    expect(noGpuScene.qualityAssessment?.checks.find(c => c.id === "visual_scene_craft_audit")?.passed).toBe(false);

    // 1. All-black dead canvas
    const black = runWith({ frames: { ...pair, playingPng: mkAllBlackPng(), actionPng: mkAllBlackPng() } });
    expect(black.playabilityStatus).toBe("failed");
    expect(black.promotable).toBe(false);

    // 2. Flat uniform blank canvas
    const blank = runWith({ frames: { ...pair, playingPng: mkSolidBlankPng(), actionPng: mkSolidBlankPng() } });
    expect(blank.playabilityStatus).toBe("failed");
    expect(blank.promotable).toBe(false);

    // 3. Frozen identical colorful frames across input window
    const frozen = runWith({ frames: { ...pair, playingPng: rich1, actionPng: rich1 } });
    expect(frozen.playabilityStatus).toBe("failed");
    expect(frozen.promotable).toBe(false);

    // 4. Hard scene-audit occlusion (HERO_OCCLUDED >= 0.75)
    const occluded = runWith({
      runtime: {
        ...BASE_RUNTIME,
        rendererBackend: "webgl2",
        sceneAudit: {
          schemaVersion: 2,
          viewportId: "desktop",
          actionFrame: { tick: 18, sha256Hex: sha256Hex(rich2) },
          probeDetected: true,
          shadowMapEnabled: true,
          activeShadowLightCount: 1,
          visibleShadowCasterCount: 2,
          visibleShadowReceiverCount: 2,
          unlitOpaqueWorldMeshRatio: 0,
          unlitOpaqueWorldTriangleRatio: 0,
          repeatedPrimitiveDressingInstances: 0,
          texturedWorldSurfaceCount: 4,
          heroOcclusionRatio: 0.9,
          defects: [],
        },
      },
    });
    expect(occluded.playabilityStatus).toBe("failed");
    expect(occluded.promotable).toBe(false);

    // 5. Software renderer fallback when hardware backend is required
    const swFallback = runWith({}, { renderMode: "software", gpuRenderer: "Google SwiftShader" });
    expect(swFallback.playabilityStatus).toBe("failed");
    expect(swFallback.promotable).toBe(false);

    // 6. Dead/muted audio when audio response is required
    const deadAudio = runWith({ runtime: { ...BASE_RUNTIME, rendererBackend: "webgl2", audioMuted: true, audioCueCount: 0 } });
    expect(deadAudio.playabilityStatus).toBe("failed");
    expect(deadAudio.promotable).toBe(false);
  });

  it("Y16: tolerates software WebGL fallback with diagnostic warning in standard verification while hard-blocking explicit requireHardware3d / WebGPU acceptance", () => {
    const rich1 = makeRichScenePng(0);
    const rich2 = makeRichScenePng(10);
    const swGpuRenderer = "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader)";
    const swWebglEnv: RuntimeEnvironmentInfo = {
      ...hwEnv[0]!,
      gpuBackend: "ANGLE SwiftShader",
      gpuRenderer: swGpuRenderer,
      renderMode: "software",
      gameplayCanvasBackend: "webgl2",
    };
    const baseRun: ViewportQuality = {
      viewport: "desktop",
      frames: { ...pair, playingPng: rich1, actionPng: rich2 },
      runtime: { ...BASE_RUNTIME, rendererBackend: "webgl2", renderMode: "software", gpuRenderer: swGpuRenderer },
    };

    // 1. Standard verification (no requireHardware3D / requireHardware3d flag): software WebGL fallback records clear diagnostic warning without vetoing playability.
    const standardProfile: PlaytestProfile = { ...v2Profile };
    delete standardProfile.requireHardware3D;
    const standardEvidence = finalizeGatedEvidence({
      evidenceId: "ev-y16-sw-standard",
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      profile: standardProfile,
      seed: 42,
      startSceneId: "main",
      environments: [swWebglEnv],
      assertions: passingAssertions,
      contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 700,
      qualityRuns: [baseRun],
    });
    expect(standardEvidence.playabilityStatus).toBe("verified");
    expect(standardEvidence.promotable).toBe(true);
    const backendCheck = standardEvidence.qualityAssessment?.checks.find((c) => c.id === "runtime_backend_verified");
    expect(backendCheck).toMatchObject({ required: false, passed: true, score: 0 });
    expect(backendCheck?.detail).toContain("software_webgl_fallback");
    expect(backendCheck?.detail).toContain("SwiftShader");

    // Direct evaluateDeliverableQuality also accepts software WebGL fallback in standard mode.
    const standardDeliverable = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      archetypeId: "custom-3d-runtime",
      frames: { ...pair, playingPng: rich1, actionPng: rich2 },
      runtime: {
        ...BASE_RUNTIME,
        rendererBackend: "webgl2",
        renderMode: "software",
        gpuRenderer: "ANGLE (SwiftShader)",
      },
    });
    expect(standardDeliverable.tier).toBe("deliverable");
    expect(standardDeliverable.rejectionReasons).toEqual([]);
    expect(standardDeliverable.checks.find((c) => c.id === "runtime_backend_verified")?.detail).toContain("software_webgl_fallback");

    // 2. Explicit requireHardware3d: true strictly hard-blocks software WebGL fallback.
    const strictHw = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      archetypeId: "custom-3d-runtime",
      requireHardware3d: true,
      frames: { ...pair, playingPng: rich1, actionPng: rich2 },
      runtime: {
        ...BASE_RUNTIME,
        rendererBackend: "webgl2",
        renderMode: "software",
        gpuRenderer: "ANGLE (SwiftShader)",
      },
    });
    expect(strictHw.tier).toBe("graybox_rejected");
    expect(strictHw.rejectionReasons.some((r) => r.startsWith("runtime_backend_verified:"))).toBe(true);

    // 3. Explicit WebGPU hard acceptance (requireWebGpu: true OR explicit prompt demand) blocks software WebGL and non-WebGPU hardware WebGL2, while passing hardware WebGPU.
    const strictWebgpuOnSw = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      archetypeId: "custom-3d-runtime",
      prompt: "必须启用 WebGPU 硬验收",
      frames: { ...pair, playingPng: rich1, actionPng: rich2 },
      runtime: {
        ...BASE_RUNTIME,
        rendererBackend: "webgl2",
        renderMode: "software",
        gpuRenderer: "ANGLE (SwiftShader)",
      },
    });
    expect(strictWebgpuOnSw.tier).toBe("graybox_rejected");
    expect(strictWebgpuOnSw.rejectionReasons.some((r) => r.startsWith("runtime_backend_verified:"))).toBe(true);

    const strictWebgpuOnWebgl2 = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      archetypeId: "custom-3d-runtime",
      requireWebGpu: true,
      frames: { ...pair, playingPng: rich1, actionPng: rich2 },
      runtime: { ...BASE_RUNTIME, rendererBackend: "webgl2", renderMode: "hardware", gpuRenderer: "Apple M5 Pro" },
    });
    expect(strictWebgpuOnWebgl2.tier).toBe("graybox_rejected");

    const strictWebgpuPass = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      archetypeId: "custom-3d-runtime",
      requireWebGpu: true,
      frames: { ...pair, playingPng: rich1, actionPng: rich2 },
      runtime: { ...BASE_RUNTIME, rendererBackend: "webgpu", renderMode: "hardware", gpuRenderer: "Apple M5 Pro" },
    });
    expect(strictWebgpuPass.tier).toBe("deliverable");
  });

  it("Y16: exempts silent/no-audio games (requireAudioResponse=false or silent/no-audio declarations) without false audio gate failures", () => {
    const rich1 = makeRichScenePng(0);
    const rich2 = makeRichScenePng(10);
    const silentRuntime = {
      rendererBackend: "webgl2",
      renderMode: "hardware",
      gpuRenderer: "Apple M5 Pro",
      degraded: false,
      audioMuted: true,
      audioUnlocked: false,
      audioContextState: "suspended",
      audioCueCount: 0,
      audioPeakDelta: 0,
      hostAudioVerified: false,
      hostAudioDiscrepancy: "silent output",
    };

    // 1. requireAudioResponse === false never fails audio_responsiveness or host_audio_matches_report.
    const exemptProfile: PlaytestProfile = {
      ...v2Profile,
      requireAudioResponse: false,
    };
    const exemptEvidence = finalizeGatedEvidence({
      evidenceId: "ev-y16-silent-flag",
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      profile: exemptProfile,
      seed: 42,
      startSceneId: "main",
      environments: hwEnv,
      assertions: passingAssertions,
      contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 650,
      qualityRuns: [{ viewport: "desktop", frames: { ...pair, playingPng: rich1, actionPng: rich2 }, runtime: silentRuntime }],
    });
    expect(exemptEvidence.playabilityStatus).toBe("verified");
    expect(exemptEvidence.promotable).toBe(true);
    expect(exemptEvidence.assertions.some((a) => a.id === "host_audio_matches_report")).toBe(false);
    const audioCheckFlag = exemptEvidence.qualityAssessment?.checks.find((c) => c.id === "audio_responsiveness");
    expect(audioCheckFlag).toMatchObject({ required: false, passed: true });
    expect(audioCheckFlag?.detail).toContain("requireAudioResponse=false");

    // 2. Explicit silent / no-audio-track configuration declarations also exempt cleanly when requireAudioResponse is unset.
    for (const override of [
      { audioMode: "silent" as const },
      { silentGame: true },
      { hasAudioTrack: false },
      { audioTrackCount: 0 },
      { prompt: "纯静音极简益智解谜游戏" },
    ]) {
      const res = evaluateDeliverableQuality({
        artifactDigestHex: DIGEST,
        suiteVersion: "1.1.0",
        archetypeId: "custom-2d-runtime",
        requireHardwareBackend: false,
        ...override,
        frames: { ...pair, playingPng: rich1, actionPng: rich2 },
        runtime: { rendererBackend: "canvas2d", degraded: false },
      });
      expect(res.tier).toBe("deliverable");
      expect(res.rejectionReasons).toEqual([]);
      expect(res.checks.find((c) => c.id === "audio_responsiveness")).toMatchObject({ required: false, passed: true });
    }

    // 3. Runtime-declared silent/no-audio-track game passes finalizeGatedEvidence when profile does not force requireAudioResponse=true.
    const defaultAudioProfile: PlaytestProfile = { ...v2Profile };
    delete defaultAudioProfile.requireAudioResponse;
    const runtimeSilentEvidence = finalizeGatedEvidence({
      evidenceId: "ev-y16-runtime-silent",
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      profile: defaultAudioProfile,
      seed: 42,
      startSceneId: "main",
      environments: hwEnv,
      assertions: passingAssertions,
      contactSheetPaths: ["frames/02-desktop-playing.png", "frames/03-desktop-action.png"],
      tracePath: "trace.json",
      consoleErrors: [],
      waivedConsoleErrors: [],
      pageErrors: [],
      allViewportsDetectedHook: true,
      durationMs: 650,
      qualityRuns: [
        {
          viewport: "desktop",
          frames: { ...pair, playingPng: rich1, actionPng: rich2 },
          runtime: { ...silentRuntime, audioMode: "no-audio", hasAudioTrack: false },
        },
      ],
    });
    expect(runtimeSilentEvidence.playabilityStatus).toBe("verified");
    expect(runtimeSilentEvidence.promotable).toBe(true);
    expect(runtimeSilentEvidence.assertions.some((a) => a.id === "host_audio_matches_report")).toBe(false);

    // 4. Negative control: explicit requireAudioResponse: true STILL rejects a silent/muted runtime even if it self-declares silentGame.
    const forcedAudio = evaluateDeliverableQuality({
      artifactDigestHex: DIGEST,
      suiteVersion: "1.1.0",
      archetypeId: "custom-2d-runtime",
      requireHardwareBackend: false,
      requireAudioResponse: true,
      frames: { ...pair, playingPng: rich1, actionPng: rich2 },
      runtime: { ...silentRuntime, rendererBackend: "canvas2d", silentGame: true },
    });
    expect(forcedAudio.tier).not.toBe("deliverable");
    expect(forcedAudio.rejectionReasons.some((r) => r.startsWith("audio_responsiveness:"))).toBe(true);
  });

  it("credits verified pre-restart gesture unlock on clean relock with provenance while keeping post-reset host sample separate and preserving explicit mute and silent-graph failures", async () => {
    const rich1 = makeRichScenePng(0);
    const rich2 = makeRichScenePng(14);
    const verifiedGestureAudio: RepresentativeAudio = {
      audioCueCount: 2,
      audioPeakDelta: 0.34,
      matchedTicks: 3,
      hostAudioVerified: true,
      hostAudioPeak: 0.34,
      hostAudioMaxRms: 0.14,
      hostAudioActiveTriggers: 2,
      provenance: "pre_restart_gesture_unlock",
      gestureUnlockProof: {
        verified: true,
        seed: 42,
        sceneId: "storm",
        deliveryTick: 20,
        matchedTicks: 3,
        initialContextState: "locked",
        initialMuted: true,
        unlockedContextState: "running",
        audioCueCount: 2,
        audioPeakDelta: 0.34,
        hostAudioPeak: 0.34,
        hostAudioMaxRms: 0.14,
        hostAudioActiveTriggers: 2,
        provenance: "pre_restart_gesture_unlock",
      },
    };
    const postResetCumulativeHost: HostAudioObservation = {
      contextsCreated: 1,
      contextStates: ["suspended"],
      destinationConnections: 1,
      runningSamples: 18,
      renderedSeconds: 0.62,
      peak: 0.91,
      meanRms: 0.25,
      maxRms: 0.55,
      activeTriggers: 7,
    };

    const buildRelockedPage = (metrics: GameSnapshot["metrics"], hostObs: HostAudioObservation) => {
      let tick = 4;
      const raf = new Map<number, () => void>();
      let rafId = 0;
      const context = createContext({
        __PRESSMAKE_HOST_AUDIO_PROBE__: { read: () => hostObs },
        __PRESSMAKE__: {
          getSnapshot: (): GameSnapshot => ({
            schemaVersion: 1,
            phase: "playing",
            tick,
            seed: 42,
            sceneId: "storm",
            recentEvents: [],
            objects: [],
            metrics,
          }),
        },
        requestAnimationFrame(cb: () => void) { raf.set(++rafId, cb); return rafId; },
        cancelAnimationFrame(id: number) { raf.delete(id); },
        setTimeout(finish: () => void) {
          tick += 2;
          for (const cb of [...raf.values()]) cb();
          raf.clear();
          finish();
        },
      });
      context.window = context;
      return context;
    };

    const custom2dProfile: PlaytestProfile = {
      ...BLANK_PROFILE,
      engineId: "phaser-2d",
      skeletonId: "blank",
      archetypeId: "custom-2d-runtime",
      defaultSceneId: "storm",
      viewports: BLANK_PROFILE.viewports.slice(0, 1),
    };

    // 1. Legitimate relock on replay WITH verified pre-restart gesture unlock -> passes with provenance & keeps post-reset sample separate!
    const relockCtx = buildRelockedPage(
      { audioUnlocked: false, audioContextState: "locked", audioMuted: true, audioCueCount: 0, audioOutputPeak: 0 },
      postResetCumulativeHost,
    );
    const relockRun = await collectViewportQuality({
      viewport: "desktop",
      profile: custom2dProfile,
      seed: 42,
      representativeAudio: verifiedGestureAudio,
      evaluate: async (script) => runInContext(script, relockCtx) as unknown,
      capture: async (label) => (label === "playing" ? rich1 : rich2),
      withGameplayInput: async (observe) => { await observe(); },
    });
    expect(relockRun.runtime.audioRepresentativeProvenance).toBe("pre_restart_gesture_unlock");
    expect(relockRun.runtime.audioCueCount).toBe(2);
    expect(relockRun.runtime.audioPeakDelta).toBe(0.34);
    // Pre-reset action host observation is preserved, while post-reset cumulative sample stays separate!
    expect(relockRun.runtime.hostAudioPeak).toBe(0.34);
    expect(relockRun.runtime.hostAudioActiveTriggers).toBe(2);
    expect(relockRun.runtime.postResetHostAudio).toEqual(postResetCumulativeHost);
    const assessedRelock = assessViewportQuality(
      DIGEST, "2.0.0", custom2dProfile,
      [{ ...environments[0]!, gameplayCanvasBackend: "canvas2d", renderMode: "software" }],
      [relockRun], true,
    );
    expect(assessedRelock.tier).toBe("deliverable");
    const relockAudioCheck = assessedRelock.checks.find((c) => c.id === "audio_responsiveness");
    expect(relockAudioCheck?.passed).toBe(true);
    expect(relockAudioCheck?.detail).toContain("verified pre-restart gesture unlock vs independent idle, 3 matched ticks");

    // Replaying a visual gesture can start the audio graph again, with a
    // higher cumulative peak. It does not provide a new idle comparison.
    const replayed = {
      ...relockRun.runtime, replayedAudioUnlock: true, audioContextState: "running",
      audioUnlocked: true, audioMuted: false, audioCueCount: 7, audioPeakDelta: 0.91,
      hostAudioPeak: 0.91, hostAudioActiveTriggers: 7,
    };
    delete replayed.audioRepresentativeProvenance;
    delete replayed.audioRepresentativeMatchedTicks;
    const assessReplay = () => assessViewportQuality(
      DIGEST, "2.0.0", custom2dProfile,
      [{ ...environments[0]!, gameplayCanvasBackend: "canvas2d", renderMode: "software" }],
      [{ ...relockRun, runtime: replayed }], true,
    ).checks.find(c => c.id === "audio_responsiveness");
    expect(assessReplay()?.passed).toBe(false);
    applyRepresentativeAudioFallback(replayed, verifiedGestureAudio);
    expect(assessReplay()?.passed).toBe(true);
    expect(replayed.hostAudioPeak).toBe(0.34);
    expect(replayed.postResetHostAudio?.peak).toBe(0.91);

    // 2. Relock WITHOUT verified gesture unlock (even with audioMuted=false and cumulative non-running hostAudio) -> fails honestly!
    const unprovedRelockCtx = buildRelockedPage(
      { audioUnlocked: false, audioContextState: "locked", audioMuted: false, audioCueCount: 0, audioOutputPeak: 0 },
      postResetCumulativeHost,
    );
    const unprovedRelockRun = await collectViewportQuality({
      viewport: "desktop",
      profile: custom2dProfile,
      seed: 42,
      evaluate: async (script) => runInContext(script, unprovedRelockCtx) as unknown,
      capture: async (label) => (label === "playing" ? rich1 : rich2),
      withGameplayInput: async (observe) => { await observe(); },
    });
    expect(unprovedRelockRun.runtime.audioUnlocked).toBe(false);
    expect(unprovedRelockRun.runtime.audioContextState).toBe("locked");
    const assessedUnproved = assessViewportQuality(
      DIGEST, "2.0.0", custom2dProfile,
      [{ ...environments[0]!, gameplayCanvasBackend: "canvas2d", renderMode: "software" }],
      [unprovedRelockRun], true,
    );
    expect(assessedUnproved.tier).not.toBe("deliverable");
    expect(assessedUnproved.checks.find((c) => c.id === "audio_responsiveness")?.passed).toBe(false);

    // 3. Running-but-explicitly-muted runtime is NEVER unmuted by representative fallback or host peak
    const runningMutedRt: Parameters<typeof applyRepresentativeAudioFallback>[0] = {
      rendererBackend: "canvas2d",
      degraded: false,
      audioUnlocked: true,
      audioContextState: "running",
      audioMuted: true,
      audioCueCount: 0,
      audioPeakDelta: 0,
    };
    applyRepresentativeAudioFallback(runningMutedRt, verifiedGestureAudio);
    expect(runningMutedRt.audioMuted).toBe(true);
    expect(runningMutedRt.audioCueCount).toBe(0);

    // 4. Host-proven silence discrepancy on representativeAudio is preserved even when runtime relocked (never credited!)
    const silentRepAudio: RepresentativeAudio = {
      audioCueCount: 2,
      audioPeakDelta: 0.4,
      matchedTicks: 2,
      hostAudioVerified: false,
      hostAudioDiscrepancy: "game reported 2 cue(s) with peak change 0.4, but the host AnalyserNode measured a silent output",
      hostAudioPeak: 0,
      hostAudioMaxRms: 0,
      hostAudioActiveTriggers: 0,
    };
    const relockedSilentRt: Parameters<typeof applyRepresentativeAudioFallback>[0] = {
      rendererBackend: "canvas2d",
      degraded: false,
      audioUnlocked: false,
      audioContextState: "locked",
      audioMuted: true,
      audioCueCount: 0,
      audioPeakDelta: 0,
    };
    applyRepresentativeAudioFallback(relockedSilentRt, silentRepAudio);
    expect(relockedSilentRt.hostAudioVerified).toBe(false);
    expect(relockedSilentRt.hostAudioDiscrepancy).toMatch(/silent output/i);
    expect(relockedSilentRt.audioUnlocked).toBe(false);
    expect(relockedSilentRt.audioMuted).toBe(true);

    // A later sound, including a restart jingle, cannot reverse measured silence in the action.
    const laterAudio = { ...postResetCumulativeHost, contextStates: ["running"] };
    for (const recovered of [false, true]) {
      const context = buildRelockedPage(
        { audioUnlocked: true, audioContextState: "running", audioMuted: false, audioCueCount: 0, audioOutputPeak: 0 },
        laterAudio,
      );
      const run = await collectViewportQuality({
        viewport: "desktop", profile: custom2dProfile, seed: 42,
        representativeAudio: recovered ? undefined : silentRepAudio,
        evaluate: async script => runInContext(script, context) as unknown,
        capture: async label => label === "playing" ? rich1 : rich2,
      });
      if (recovered) applyRepresentativeAudioFallback(run.runtime, silentRepAudio);
      expect(run.runtime.hostAudioVerified).toBe(false);
      expect(run.runtime.hostAudioDiscrepancy).toMatch(/silent output/i);
      expect(run.runtime.hostAudioPeak).toBe(0);
      expect(run.runtime.postResetHostAudio).toEqual(laterAudio);
    }
    const lockedRuntime = { ...unprovedRelockRun.runtime };
    applyHostAudioObservation(lockedRuntime, laterAudio);
    expect(lockedRuntime.audioUnlocked).toBe(false);
    expect(lockedRuntime.audioCueCount).toBe(0);
  });
});
