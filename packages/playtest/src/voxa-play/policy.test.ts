import { expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { compare, type Step } from "./observe.js";
import { withDeadline } from "./mount.js";
import { checkCapabilities, checkPolicies, Unverifiable, type ProbeInput } from "./policy.js";

const input: ProbeInput = {
  policy: "feed_portrait", policyVersion: "test1", challenge: "c".repeat(32), deviceProfile: "touch_portrait",
  artifactDigest: "a".repeat(64), releaseId: "release00001",
  declarations: {
    viewportMode: "responsive", minViewport: { width: 320, height: 360 }, safeArea: true, fit: "contain",
    inputCapabilities: [{ devices: ["touch"], touchPoints: 1, gestures: ["tap"] }],
    audio: { required: false, supportsMute: true }, graphics: { backend: "canvas2d", memoryRisk: "low" },
    lifecycle: { version: 1, pause: true, resume: true, teardown: true, timeoutMs: 1000 },
    replay: { mode: "cold_restart" }, requiredFeatures: [],
    experience: { start: "Start", coreAction: "Jump", observableResult: "Jumped", restart: "Restart" },
  },
};

it("applies viewport and input conjunctions only to the corresponding feed profile", () => {
  expect(() => checkCapabilities(input)).not.toThrow();
  const mixed: ProbeInput = {
    ...input, declarations: { ...input.declarations, inputCapabilities: [
      { devices: ["touch", "keyboard"], touchPoints: 1, gestures: ["tap"] },
    ] },
  };
  expect(() => checkCapabilities(mixed)).toThrow("INCOMPATIBLE_INPUT");
  expect(() => checkCapabilities({
    ...mixed, policy: "publish_boot", deviceProfile: checkPolicies.publish_boot.deviceProfile,
  })).not.toThrow();
  expect(() => checkCapabilities({ ...input, declarations: {
    ...input.declarations, minViewport: { width: 391, height: 360 },
  } })).toThrow("INCOMPATIBLE_VIEWPORT");
});

it("refuses to count one tap as a simultaneous drag and second contact", () => {
  const multi: ProbeInput = {
    ...input, declarations: { ...input.declarations, inputCapabilities: [
      { devices: ["touch"], touchPoints: 2, gestures: ["tap", "drag"] },
    ] },
  };
  expect(() => checkCapabilities(multi)).toThrow(Unverifiable);
  const drag = { x: 0.2, y: 0.5, dragTo: { x: 0.4, y: 0.5 } };
  expect(() => checkCapabilities({ ...multi, action: drag })).toThrow(Unverifiable);
  expect(() => checkCapabilities({ ...multi, action: { ...drag, second: { x: 0.8, y: 0.5 } } })).not.toThrow();
});

it("subtracts no-input animation and ignores subthreshold pixel noise", () => {
  function frame(value: number) {
    const pixels = new Uint8Array(12 * 12 * 3).fill(value);
    return { viewport: { width: 12, height: 12 }, pixels, channels: 3, digest: sha256Hex(pixels), pngDigest: sha256Hex(pixels) };
  }
  const step: Step = { before: frame(10), after: frame(130), hitTarget: true, inputObserved: true };
  expect(compare(step, step).changedPixels).toBe(0);
  expect(compare(step, { ...step, after: frame(129) }).changedPixels).toBe(0);
  expect(compare(step, { ...step, after: frame(0) }).changedPixels).toBe(144);
});

it("uses an independent deadline even when the game stops answering", async () => {
  const stalled = new Promise<never>(() => {});
  await expect(withDeadline(stalled, 5, "TIMEOUT_HELLO")).rejects.toBeInstanceOf(Unverifiable);
  await expect(withDeadline(stalled, 5, "TIMEOUT_DISPOSED")).rejects.toThrow("TIMEOUT_DISPOSED");
});

it("requires actual hold duration and a changing two-finger span for pinch", () => {
  const multi: ProbeInput = {
    ...input, declarations: { ...input.declarations, inputCapabilities: [
      { devices: ["touch"], touchPoints: 2, gestures: ["hold", "pinch", "drag"] },
    ] },
  };
  const drag = { x: .4, y: .5, dragTo: { x: .2, y: .5 }, second: { x: .6, y: .5 }, holdMs: 320 };
  expect(() => checkCapabilities({ ...multi, action: drag })).toThrow(Unverifiable);
  expect(() => checkCapabilities({ ...multi, action: { ...drag, secondTo: { x: .4, y: .5 } } })).toThrow(Unverifiable);
  const spread = { ...drag, secondTo: { x: .8, y: .5 } };
  expect(() => checkCapabilities({ ...multi, action: { ...spread, holdMs: 0 } })).toThrow(Unverifiable);
  expect(() => checkCapabilities({ ...multi, action: spread })).not.toThrow();
});
