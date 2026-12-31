import { describe, expect, it } from "vitest";
import { analyzeFrameVisualProbes, type FrameVisualProbeOptions } from "./visual-frame-probes.js";

const width = 500, height = 250;
type Rgb = [number, number, number];

function paint(frame: Uint8ClampedArray, x: number, y: number, w: number, h: number, color: Rgb, alpha = 255) {
  const pixel = [...color, alpha];
  for (let row = y; row < y + h; row++) {
    for (let col = x; col < x + w; col++) frame.set(pixel, (row * width + col) * 4);
  }
}

function scene() {
  const frame = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    paint(frame, 0, y, width, 1, y < 130 ? [170 + y / 3, 185 + y / 3, 234] : [40, 50, 68]);
  }
  return frame;
}

const analyze = (frame: Uint8ClampedArray, options?: FrameVisualProbeOptions) =>
  analyzeFrameVisualProbes(frame, width, height, options);

describe("playfield exposure and color", () => {
  it("leaves gradients, dark scenes, warm skies, HUD margins and transparent RGB alone", () => {
    const frame = scene();
    expect(analyze(frame).diagnostics).toEqual([]);
    paint(frame, 0, 0, width, 128, [245, 125, 82]);
    paint(frame, 0, 128, width, 122, [14, 24, 38]);
    paint(frame, 0, 230, width, 20, [255, 255, 255]);
    paint(frame, 0, 130, 60, 100, [255, 0, 0]);
    paint(frame, 200, 145, 200, 60, [255, 255, 255], 0);
    expect(analyze(frame)).toMatchObject({ metrics: { clippedWhiteFraction: 0, colorFloodTileFraction: 0 }, diagnostics: [] });
  });

  it("reports exact clipped and near-white coverage at the inclusive threshold", () => {
    const frame = scene();
    paint(frame, 200, 150, 30, 19, [250, 250, 250]);
    paint(frame, 230, 150, 30, 19, [242, 249, 255]);
    paint(frame, 260, 150, 30, 19, [241, 255, 255]);
    const region = { x: 60, y: 130, width: 380, height: 100 };
    expect(analyze(frame)).toMatchObject({
      metrics: { playfield: region, clippedWhiteFraction: 0.015, nearWhiteFraction: 0.03, denseWhiteCluster: true },
      diagnostics: [{ code: "clipped_white_blowout", severity: "advisory", region,
        metric: 0.015, threshold: 0.015, message: expect.any(String) }],
    });
    expect(analyze(frame, { clippedWhiteFraction: 0.016 }).diagnostics).toEqual([]);
    paint(frame, 200, 150, 1, 1, [255, 249, 255]);
    expect(analyze(frame).diagnostics).toEqual([]);
  });

  it("rejects sparse dashes even at the same white fraction and requires a clipped core", () => {
    const frame = scene();
    for (let i = 0; i < 57; i++) paint(frame, 60 + 20 * (i % 19), 135 + 30 * Math.floor(i / 19), 2, 5, [255, 255, 255]);
    expect(analyze(frame)).toMatchObject({ metrics: { clippedWhiteFraction: 0.015, denseWhiteCluster: false }, diagnostics: [] });
    paint(frame, 60, 130, 380, 100, [246, 247, 248]);
    expect(analyze(frame)).toMatchObject({ metrics: { clippedWhiteFraction: 0, nearWhiteFraction: 1 }, diagnostics: [] });
  });

  it("allows intentional snow without losing metrics or suppressing other defects", () => {
    const frame = scene();
    paint(frame, 60, 130, 380, 100, [255, 255, 255]);
    expect(analyze(frame).diagnostics[0]?.code).toBe("clipped_white_blowout");
    expect(analyze(frame, { allowBrightPlayfield: true })).toMatchObject({ metrics: { clippedWhiteFraction: 1 }, diagnostics: [] });
    paint(frame, 110, 148, 120, 36, [244, 20, 45]);
    expect(analyze(frame, { allowBrightPlayfield: true }).diagnostics.map(d => d.code)).toEqual(["single_channel_color_flood"]);
  });

  it.each([
    ["red", [249, 12, 48]], ["green", [34, 230, 50]], ["blue", [28, 120, 230]],
  ] as const)("finds a large %s pool across tile boundaries but ignores small accents", (channel, color) => {
    const frame = scene();
    paint(frame, 234, 175, 10, 6, [...color]);
    expect(analyze(frame).diagnostics).toEqual([]);
    paint(frame, 190, 155, 120, 36, [...color]);
    const { metrics, diagnostics } = analyze(frame);
    expect(metrics.dominantChannel).toBe(channel);
    expect(diagnostics).toMatchObject([{ code: "single_channel_color_flood", severity: "advisory",
      metric: 1, threshold: 0.55, region: { width: 95, height: 25 } }]);
    expect(analyze(frame, { allowSaturatedPlayfield: true })).toEqual({ metrics, diagnostics: [] });
    expect(analyze(frame, { channelDelta: 250 }).diagnostics).toEqual([]);
  });

  it("does not combine accents of different colors into a single-channel pool", () => {
    const frame = scene();
    for (let x = 60; x < 440; x++) paint(frame, x, 130, 1, 100, x % 2 ? [255, 0, 0] : [0, 0, 255]);
    expect(analyze(frame).diagnostics).toEqual([]);
    expect(analyze(frame, { colorFloodTileFraction: 0.49 }).diagnostics[0]?.code).toBe("single_channel_color_flood");
  });
});

describe("horizon continuity", () => {
  it.each([1, 2])("locates a continuous %ipx seam between bright rows", thickness => {
    const frame = scene();
    paint(frame, 30, 106, 360, thickness, [20, 35, 40]);
    expect(analyze(frame).diagnostics).toMatchObject([{
      code: "horizon_thin_line_seam", severity: "advisory", metric: 0.72, threshold: 0.4,
      region: { x: 30, y: 106, width: 360, height: thickness },
    }]);
    expect(analyze(frame, { seamWidthFraction: 0.75 }).diagnostics).toEqual([]);
    expect(analyze(frame, { seamContrast: 225 }).diagnostics).toEqual([]);
  });

  it("ignores solid ridges, interrupted runs, transparent gaps, and lines outside the band", () => {
    const frame = scene();
    paint(frame, 0, 20, width, 1, [0, 0, 0]);
    paint(frame, 0, 97, width, 3, [25, 30, 35]);
    paint(frame, 0, 110, width, 1, [25, 30, 35], 0);
    paint(frame, 0, 120, width, 1, [25, 30, 35]);
    paint(frame, 199, 120, 102, 1, [210, 220, 230]);
    expect(analyze(frame)).toMatchObject({ metrics: { seamWidthFraction: 199 / width }, diagnostics: [] });
  });
});

it("handles small buffers, rejects invalid input and produces deterministic results without mutation", () => {
  expect(analyzeFrameVisualProbes(new Uint8Array([255, 255, 255, 255]), 1, 1).diagnostics).toEqual([]);
  const frame = scene();
  const original = frame.slice();
  const result = analyze(frame);
  expect(analyze(frame)).toEqual(result);
  expect(frame.every((value, i) => value === original[i])).toBe(true);
  expect(() => analyzeFrameVisualProbes(frame, 0, height)).toThrow(RangeError);
  expect(() => analyzeFrameVisualProbes(frame, width / 3, height)).toThrow(RangeError);
  expect(() => analyze(frame.subarray(4))).toThrow(RangeError);
  expect(() => analyze(frame, { clippedWhiteFraction: NaN })).toThrow(RangeError);
});
