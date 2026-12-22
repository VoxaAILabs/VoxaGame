import { expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { compare, type Step } from "./observe.js";
import { protocolTimeout, renderTimeout, withDeadline } from "./mount.js";
import { flagshipDigests, probePlan } from "./plans.js";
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

it("keeps the original lifecycle declaration while allowing software rendering wall time", () => {
  expect(renderTimeout(input)).toBe(1000);
  expect(renderTimeout({ ...input, softwareRendering: true })).toBe(60_000);
  expect(input.declarations.lifecycle.timeoutMs).toBe(1000);
  const software = { ...input, softwareRendering: true, declarations: {
    ...input.declarations, lifecycle: { ...input.declarations.lifecycle, timeoutMs: 5000 },
  } };
  for (const type of ["HELLO", "READY", "FIRST_FRAME", "INPUT_READY", "STARTED"] as const) {
    expect(protocolTimeout(input, type)).toBe(1000);
    expect(protocolTimeout(software, type)).toBe(30_000);
  }
  for (const type of ["SET_MUTED", "AUDIO_STATE", "PAUSE", "PAUSED", "RESUME", "RESUMED", "TEARDOWN", "DISPOSED"] as const) {
    expect(protocolTimeout(input, type)).toBe(1000);
    expect(protocolTimeout(software, type)).toBe(10_000);
  }
  expect(software.declarations.lifecycle.timeoutMs).toBe(5000);
});

it("tracks the eight active official flagships and binds legacy Linux seals to reviewed plans only for the exact digest and policy", () => {
  expect(Object.keys(flagshipDigests).sort()).toEqual([
    "atelier-chronometer",
    "brasswind-skyport",
    "breakwater-ops",
    "gate-rush",
    "open-world-racing",
    "pixel-dash",
    "reedlight-post",
    "runespire-vale",
  ]);
  const plan = (artifactDigest: string, policyVersion = "v1") => probePlan({ ...input, artifactDigest, policyVersion });
  for (const [id, legacy] of [
    ["breakwater-ops", "667c9031b9e09facdeaf1719e07c8b8f09f5d3fb4395819c9d2c3d50abbf6ee2"],
    ["breakwater-ops", "7ac3d39b4d71bf99dddaae3b6293a0185cacb65efa7855dd0c573b1e91d2c865"],
    ["pixel-dash", "095085c5208feb9bcb987baae481d62411b48ab2a4b9f8d3523544540c051667"],
    ["gate-rush", "6acbc6202fb31f2f75143801e08b3d4886353d271b3676c258fcfc639c872185"],
    ["reedlight-post", "9f0f8f2bbb197f698d4f9140d4d774aa26fe4ccb403ebee7cdb61850abbf924f"],
  ] as const) {
    expect(plan(legacy)).toEqual(plan(flagshipDigests[id]));
    expect(plan(legacy)).not.toEqual(plan("f" + legacy.slice(1)));
    expect(plan(legacy, "other")).toEqual(plan("f" + legacy.slice(1)));
  }

  // Retired toy-warehouse-night-race historical seals remain verifiable for custody rechecks.
  const retiredDigests = [
    "4f92c4a97c60aab3261d77026f088406f2ac79316c34753af88e7652b12a8279",
    "4b894a0f1fdc55ad34e98282699788bfccc37f5bf71e0a1dc1cc668d253f9f5b",
    "a19f2206f9427f9c53e025b038208c5f311947bd2d38ec9732984359ed85e22f",
  ] as const;
  const retiredPlan = plan(retiredDigests[0]);
  expect(retiredPlan.countdown).toBe(2656);
  for (const legacy of retiredDigests) {
    expect(plan(legacy)).toEqual(retiredPlan);
    expect(plan(legacy)).not.toEqual(plan("f" + legacy.slice(1)));
    expect(plan(legacy, "other")).toEqual(plan("f" + legacy.slice(1)));
  }
});
