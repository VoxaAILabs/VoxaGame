import { expect, it } from "vitest";
import {
  diagnoseChain, diagnoseExternalGears, diagnoseLinkage, diagnoseSupportDrift, type GearSample,
} from "./motion-diagnostics.js";

it("measures tangential drift from touchdown on a translating, rotating carrier, ignoring lift and new contacts", () => {
  const surface = { id: "platform", origin: [0, 0, 0], u: [1, 0, 0], v: [0, 0, 1] } as const;
  const turned = { id: "platform", origin: [5, 0, 1], u: [0, 0, 1], v: [-1, 0, 0] } as const;
  const frames = [
    { supported: true, surface, sole: [1, 0, 0] },
    { supported: true, surface: turned, sole: [5, 0.1, 2] },
    { supported: false, surface, sole: [40, 2, 1] },
    { supported: true, surface, sole: [5, 0, 0] },
  ] as const;
  expect(diagnoseSupportDrift(frames)).toMatchObject({ status: "ok", peak: 0, samples: 1 });
  expect(diagnoseSupportDrift([...frames, { supported: true, surface, sole: [8, 0, 4] }], 0.01))
    .toMatchObject({ status: "drift_detected", unit: "m", peak: 5, peakFrame: 4 });
  expect(diagnoseSupportDrift([frames[2], {}, frames[0]])).toMatchObject({ status: "skipped", peak: null });
  expect(diagnoseSupportDrift([frames[0], {}, frames[3]])).toMatchObject({ status: "skipped" });
});

it("reports peak and RMS pin distance error without inventing a nominal length", () => {
  const frames = [{ pinA: [0, 0, 0], pinB: [0, 3, 4] }, {}, { pinA: [1, 0, 0], pinB: [8, 0, 0] }] as const;
  expect(diagnoseLinkage(frames, 5)).toMatchObject({
    status: "drift_detected", samples: 2, peakFrame: 2, peak: 2, rms: Math.sqrt(2),
  });
  expect(diagnoseLinkage(frames, 5, 2).status).toBe("ok");
  expect(diagnoseLinkage(frames).status).toBe("skipped");
  expect(diagnoseLinkage([{ pinA: [0, NaN, 0], pinB: [1, 0, 0] }], 1).status).toBe("skipped");
});

it("preserves whole tooth slips over many revolutions and resets the baseline after disengagement", () => {
  const options = { teeth: [20, 40] } as const;
  const frames: GearSample[] = [
    { engaged: true, angles: [0, 0] }, { engaged: true, angles: [8 * Math.PI, -4 * Math.PI] },
    { engaged: false, angles: [12, 0] }, { engaged: true, angles: [16, 1] }, { engaged: true, angles: [18, 0] },
  ];
  expect(diagnoseExternalGears(frames, options)).toMatchObject({ status: "ok", samples: 2 });
  const slip = diagnoseExternalGears([...frames, { engaged: true, angles: [18 + Math.PI / 10, 0] }], options);
  expect(slip).toMatchObject({ status: "drift_detected", peakFrame: 5, unit: "tooth·rad" });
  expect(slip.peak).toBeCloseTo(2 * Math.PI);
  expect(diagnoseExternalGears(frames).status).toBe("skipped");
  expect(diagnoseExternalGears(frames.slice(1, 4), options).status).toBe("skipped");
});

it("checks gear geometry separately from the tooth phase", () => {
  const sample: GearSample = { engaged: true, angles: [0, 0], centers: [[0, 0, 0], [3, 0, 0]], contacts: [[0, 0, 0], [0, 0, 1]] };
  const result = diagnoseExternalGears([sample, sample], { teeth: [6, 9], centerDistanceMeters: 2.5 });
  expect(result).toMatchObject({ status: "drift_detected", unit: "m", checks: {
    phase: { status: "ok" }, centerDistance: { peak: 0.5 }, contact: { peak: 1 },
  } });
});

it("distinguishes internal pitch errors from open seams for arcs and individual rigid links", () => {
  const arc = { arcMeters: [7, 8, 9, 10], loopMeters: 4 };
  expect(diagnoseChain([arc], 1).status).toBe("ok");
  expect(diagnoseChain([arc, { ...arc, loopMeters: 5 }], 1)).toMatchObject({
    status: "drift_detected", peakFrame: 1, checks: { pitch: { peak: 0 }, seam: { peak: 1 } },
  });
  const square = { pins: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]] } as const;
  expect(diagnoseChain([square], 1).status).toBe("ok");
  expect(diagnoseChain([{ pins: [[0, 0, 0], [1, 0, 0], [3, 0, 0], [0, 1, 0]] }], 1))
    .toMatchObject({ status: "drift_detected", checks: { pitch: { status: "drift_detected" }, seam: { status: "ok" } } });
  expect(diagnoseChain([{}], 1).status).toBe("skipped");
  expect(diagnoseChain([arc]).status).toBe("skipped");
});
