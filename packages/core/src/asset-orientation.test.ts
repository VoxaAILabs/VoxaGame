import { describe, expect, it } from "vitest";
import {
  rotateBoundsYaw,
  validateAssetOrientationContract,
  yawRadiansToMinusZ,
  type AssetOrientationContract,
  type CanonicalForwardAxis,
} from "./asset-orientation.js";

const bounds = { min: [-1, 0, 2], max: [3, 2, 7], size: [4, 2, 5] } as const;
const pending: AssetOrientationContract = {
  rawForwardAxis: "+X", yawApplied: false, yawToMinusZRadians: Math.PI / 2, boundsMeters: bounds,
};

describe("canonical asset orientation", () => {
  it.each([
    ["-Z", 0, bounds],
    ["+Z", Math.PI, { min: [-3, 0, -7], max: [1, 2, -2], size: [4, 2, 5] }],
    ["+X", Math.PI / 2, { min: [2, 0, -3], max: [7, 2, 1], size: [5, 2, 4] }],
    ["-X", -Math.PI / 2, { min: [-7, 0, -1], max: [-2, 2, 3], size: [5, 2, 4] }],
  ] as const)("aligns an off-center %s asset exactly once", (rawForwardAxis, yaw, expected) => {
    expect(yawRadiansToMinusZ(rawForwardAxis)).toBe(yaw);
    const original = structuredClone(bounds);
    const aligned = rotateBoundsYaw(bounds, yaw);
    expect(aligned).toEqual(expected);
    expect(bounds).toEqual(original);
    const raw = { ...pending, rawForwardAxis, yawToMinusZRadians: yaw };
    expect(validateAssetOrientationContract(raw).canonicalBoundsMeters).toEqual(expected);
    const baked = { rawForwardAxis, yawApplied: true, yawToMinusZRadians: 0, boundsMeters: aligned };
    expect(validateAssetOrientationContract(baked).canonicalBoundsMeters).toEqual(expected);
    if (yaw !== 0) {
      expect(() => validateAssetOrientationContract({ ...baked, yawToMinusZRadians: yaw })).toThrow(/twice/);
      expect(() => validateAssetOrientationContract({ ...raw, yawToMinusZRadians: 0 })).toThrow(/match/);
    }
  });

  it("includes all XZ corners at non-cardinal angles and preserves Y", () => {
    const box = rotateBoundsYaw({ min: bounds.min, max: bounds.max }, Math.PI / 4);
    expect(box.min[0]).toBeCloseTo(1 / Math.SQRT2, 12);
    expect(box.min[2]).toBeCloseTo(-1 / Math.SQRT2, 12);
    expect(box.max[0]).toBeCloseTo(10 / Math.SQRT2, 12);
    expect(box.max[2]).toBeCloseTo(8 / Math.SQRT2, 12);
    expect(box.size[0]).toBeCloseTo(9 / Math.SQRT2, 12);
    expect(box.size[1]).toBe(2);
    expect(box.size[2]).toBeCloseTo(9 / Math.SQRT2, 12);
  });

  it("accepts small signed grounding errors and independent GLB display rounding", () => {
    for (const minY of [-0.002, 0.002]) {
      const boundsMeters = { min: [0, minY, 0], max: [1, 2, 1], size: [1, 2 - minY + 0.0001, 1] };
      expect(validateAssetOrientationContract({ ...pending, boundsMeters }).canonicalBoundsMeters.min[1]).toBe(minY);
    }
  });

  it.each([
    null, [], {}, { ...pending, rawForwardAxis: "+Y" }, { ...pending, rawForwardAxis: "-Z" },
    { ...pending, yawApplied: "false" }, { ...pending, yawApplied: undefined },
    { ...pending, yawToMinusZRadians: NaN }, { ...pending, yawToMinusZRadians: Infinity },
    { ...pending, yawToMinusZRadians: Math.PI }, { ...pending, yawToMinusZRadians: 5 * Math.PI / 2 },
  ])("rejects invalid or ambiguous metadata %#", value => {
    expect(() => validateAssetOrientationContract(value)).toThrow();
  });

  it.each([
    null, {}, { min: [0, 0], max: bounds.max }, { min: [0, 0, 0, 1], max: bounds.max },
    { min: [0, 0, NaN], max: bounds.max }, { min: bounds.min, max: [Infinity, 1, 1] },
    { min: [0, -0.003, 0], max: bounds.max }, { min: [0, 0.003, 0], max: bounds.max },
    { min: [3, 0, 2], max: bounds.max }, { min: [-1, 0, 7], max: bounds.max },
    { min: bounds.min, max: [1, 0, 3] }, { min: bounds.min, max: [-2, 1, 3] },
    { min: [-1e308, 0, 0], max: [1e308, 1, 1] },
    { ...bounds, size: [5, 2, 4] }, { ...bounds, size: [4, 2, NaN] },
  ])("rejects ungrounded, malformed or degenerate bounds %#", boundsMeters => {
    expect(() => validateAssetOrientationContract({ ...pending, boundsMeters })).toThrow();
  });

  it("checks direct calls even from untyped consumers", () => {
    expect(() => yawRadiansToMinusZ("toString" as CanonicalForwardAxis)).toThrow(/rawForwardAxis/);
    expect(() => rotateBoundsYaw(bounds, -Infinity)).toThrow(/finite/);
  });
});
