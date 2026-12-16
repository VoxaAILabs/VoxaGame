import { describe, expect, it } from "vitest";
import { resolveResolutionBudget, type ResolutionBudgetInput } from "./renderer-backend.js";

const desktop: ResolutionBudgetInput = {
  cssWidth: 1920, cssHeight: 1080, devicePixelRatio: 2, maxDpr: 2, internalScale: 1,
};
const maxScenePixels = 2_670_000;

describe("scene resolution budget", () => {
  it("bounds a 1080p @2 scene once and accounts for the physical buffer", () => {
    const base = resolveResolutionBudget(desktop);
    expect(base).toMatchObject({
      effectiveScale: 2, renderScale: 1, drawingBufferWidth: 3840, drawingBufferHeight: 2160,
      scenePixels: 8_294_400, budgetClamped: false, softLimitExceeded: false,
    });
    const size = resolveResolutionBudget({ ...desktop, maxScenePixels });
    expect(size.effectiveScale).toBeCloseTo(1.135, 3);
    expect(size.renderScale).toBeCloseTo(size.effectiveScale / 2);
    expect(size).toMatchObject({
      outputWidth: 1920, outputHeight: 1080, outputDpr: size.effectiveScale,
      drawingBufferWidth: 2178, drawingBufferHeight: 1225, drawingBufferPixels: 2_668_050,
      sceneWidth: 2178, sceneHeight: 1225, scenePixels: 2_668_050,
      budgetClamped: true, softLimitExceeded: false,
    });
    expect(1 - size.scenePixels / base.scenePixels).toBeCloseTo(0.68, 2);
    const uhd = resolveResolutionBudget({
      ...desktop, cssWidth: 3840, cssHeight: 2160, devicePixelRatio: 1, maxScenePixels,
    });
    expect(uhd.effectiveScale).toBeCloseTo(0.567, 3);
    expect(uhd.scenePixels).toBe(size.scenePixels);
  });

  it.each([[1280, 720, 1], [390, 844, 2]])("leaves %i × %i @%i alone", (cssWidth, cssHeight, devicePixelRatio) => {
    const input = { ...desktop, cssWidth, cssHeight, devicePixelRatio };
    expect(resolveResolutionBudget({ ...input, maxScenePixels })).toEqual({
      ...resolveResolutionBudget(input), maxScenePixels,
    });
  });

  it("keeps tier and software rounding without a budget, including fractional DPR", () => {
    for (const [internalScale, maxDpr] of [[1, 2], [0.9, 1.5], [0.92, 1.5], [0.7, 1], [0.7 * 0.35, 1]] as const) {
      const input = { ...desktop, cssWidth: 391, cssHeight: 561, internalScale, maxDpr };
      const size = resolveResolutionBudget(input);
      expect(size.effectiveScale).toBe(maxDpr * internalScale);
      expect(size.outputWidth).toBe(Math.floor(391 * internalScale));
      expect(size.outputHeight).toBe(Math.floor(561 * internalScale));
      expect(size.outputDpr).toBe(maxDpr);
      expect(size.sceneWidth).toBe(Math.floor(size.outputWidth * maxDpr));
      expect(size.sceneHeight).toBe(Math.floor(size.outputHeight * maxDpr));
      expect(resolveResolutionBudget({ ...input, outputScale: 1 }).scenePixels).toBe(size.scenePixels);
      for (const invalid of [NaN, Infinity, -1, 0]) {
        expect(resolveResolutionBudget({ ...input, maxScenePixels: invalid })).toEqual(size);
      }
    }
  });

  it("applies the cap after the authored scale and retains a separate full-resolution canvas", () => {
    const size = resolveResolutionBudget({ ...desktop, internalScale: 0.9, maxDpr: 1.5, outputScale: 1, maxScenePixels });
    expect(size.effectiveScale).toBeCloseTo(Math.sqrt(maxScenePixels / (1920 * 1080)), 10);
    expect(size.scenePixels).toBe(2_668_050);
    expect(size.drawingBufferPixels).toBe(2880 * 1620);
    const reduced = resolveResolutionBudget({ ...desktop, internalScale: 0.7, maxDpr: 1, maxScenePixels });
    expect(reduced.effectiveScale).toBe(0.7);
    expect(reduced.budgetClamped).toBe(false);
  });

  it("reports conflicts with the DPR floor and never produces a zero edge", () => {
    const huge = resolveResolutionBudget({ ...desktop, cssWidth: 7680, cssHeight: 4320, maxScenePixels });
    expect(huge).toMatchObject({
      effectiveScale: 0.5, softLimitExceeded: true, budgetClamped: true,
      sceneWidth: 3840, sceneHeight: 2160, scenePixels: 8_294_400,
    });
    const tiny = resolveResolutionBudget({
      ...desktop, cssWidth: 0, cssHeight: NaN, internalScale: 0.35, devicePixelRatio: 0.5, maxScenePixels: 1,
    });
    expect(tiny.scenePixels).toBe(1);
    expect(Math.floor(tiny.outputWidth * tiny.outputDpr)).toBe(1);
    expect(Math.floor(tiny.outputHeight * tiny.outputDpr)).toBe(1);
  });
});
