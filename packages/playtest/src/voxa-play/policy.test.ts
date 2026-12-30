import { WEB_FLAGSHIP_TEMPLATES } from "@pressmake/protocol";
import { expect, it } from "vitest";
import { sha256Hex } from "@pressmake/protocol/node";
import { compare, diffBox, type Step } from "./observe.js";
import { protocolTimeout, renderTimeout, withDeadline } from "./mount.js";
import { flagshipDigests, probePlan } from "./plans.js";
import { checkCapabilities, checkPolicies, Unverifiable, verifyEvidence, type ProbeInput } from "./policy.js";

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

it("plans an independently bound secondary drag with the same duration and motion requirement", () => {
  const second = { control: "stick", x: 0.2, y: 0.6 };
  const action = { control: "boost", x: 0.8, y: 0.6, second, secondTo: { x: 0.3, y: 0.5 } };
  const multi: ProbeInput = {
    ...input, action, declarations: { ...input.declarations, inputCapabilities: [
      { devices: ["touch"], touchPoints: 2, gestures: ["tap", "drag", "hold"] },
    ] },
  };
  expect(probePlan(multi).strokes).toEqual([{
    primary: { control: "boost", from: { x: 0.8, y: 0.6 } },
    second: { control: "stick", from: { x: 0.2, y: 0.6 }, to: action.secondTo }, ms: 160,
  }]);
  expect(() => checkCapabilities(multi)).not.toThrow();
  expect(() => checkCapabilities({ ...multi, action: { ...action, secondTo: second } })).toThrow(Unverifiable);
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

const { width, height } = checkPolicies[input.policy];
const area = width * height;
function raster(noise: number, changed = 0) {
  const pixels = new Uint8Array(area * 4).fill(80 + noise);
  for (let i = 0; i < changed; i++) pixels[i * 4] = 160;
  const digest = sha256Hex(pixels);
  return { viewport: { width, height }, pixels, channels: 4, digest, pngDigest: digest };
}

function evidence(baseline = 100, drift = 100, noise = 2) {
  const before = raster(0);
  const after = raster(0, 10000);
  const step = { before, after, hitTarget: true, inputObserved: true };
  const control = { ...step, before: raster(noise, baseline), after: raster(-noise, baseline) };
  const held = raster(-noise, drift);
  const pauseDiff = diffBox(before, held);
  const paused = { tick: 10, score: 1, dtMs: 16 };
  return {
    boot: { viewport: before.viewport, reported: before.viewport, frameDigest: before.digest, nonBlank: true },
    pageErrors: 0, missingAssets: 0, blockedRequests: 0,
    feed: {
      start: compare(step, control), action: compare(step, control),
      audioState: "muted" as const, audible: false, hidden: true, disposed: true,
      paused, held: { ...paused }, resumed: { ...paused, tick: 14 },
      pauseFrame: before.digest, heldFrame: held.digest,
      pauseChangedPixels: pauseDiff?.count ?? 0, pauseSolidPatch: pauseDiff?.solidPatch ?? false,
    },
  };
}

it("ignores low-bit RGB noise and sparse raster jitter while retaining raw frame digests", () => {
  for (const noise of [2, 4]) {
    const sample = evidence(0, 0, noise);
    expect(sample.feed.action.before).not.toBe(sample.feed.action.controlBefore);
    expect(sample.feed.action.baselinePixels).toBe(0);
    expect(sample.feed.pauseFrame).not.toBe(sample.feed.heldFrame);
    expect(sample.feed.pauseChangedPixels).toBe(0);
    verifyEvidence(input, sample);
  }
  const sample = evidence(Math.ceil(area / 200) - 1, Math.ceil(area / 400) - 1);
  expect(sample.feed.action.baselinePixels).toBe(1645);
  expect(sample.feed.pauseChangedPixels).toBe(822);
  verifyEvidence(input, sample);
  expect(diffBox(raster(0), raster(5))?.count).toBe(area);
});

it("rejects a mismatched control, visible pause drift and independent tick or score changes", () => {
  expect(() => verifyEvidence(input, evidence(Math.ceil(area / 200)))).toThrow("UNMATCHED_CONTROL");
  for (const drift of [Math.ceil(area / 400), Math.ceil(area * 0.02)]) {
    expect(() => verifyEvidence(input, evidence(0, drift))).toThrow("PAUSE_DRIFT");
  }
  for (const field of ["tick", "score"] as const) {
    const sample = evidence();
    sample.feed.held[field]++;
    expect(() => verifyEvidence(input, sample)).toThrow("PAUSE_DRIFT");
  }
});

it("rejects a solid HUD change even below the sparse jitter budget", () => {
  const before = raster(0);
  const held = raster(0);
  for (let y = 7; y < 27; y++) {
    const offset = 4 * (y * width + 13);
    held.pixels.fill(220, offset, offset + 4 * 20);
  }
  held.digest = sha256Hex(held.pixels);
  const diff = diffBox(before, held)!;
  expect(diff).toMatchObject({ count: 400, solidPatch: true });
  const sample = evidence();
  sample.feed.pauseChangedPixels = diff.count;
  sample.feed.pauseSolidPatch = diff.solidPatch;
  sample.feed.heldFrame = held.digest;
  expect(() => verifyEvidence(input, sample)).toThrow("PAUSE_DRIFT");
});

it("rejects a no-op, an auto-playing movie and motion within the measured baseline", () => {
  const sample = evidence();
  const movie = { before: raster(0), after: raster(0, 5000), hitTarget: true, inputObserved: true };
  sample.feed.action = compare(movie, { ...movie, after: raster(2, 5000) });
  expect(sample.feed.action.motionPixels).toBe(5000);
  expect(() => verifyEvidence(input, sample)).toThrow("NO_INPUT_DELTA");
  sample.feed.action = compare({ ...movie, after: raster(2) }, movie);
  expect(() => verifyEvidence(input, sample)).toThrow("NO_INPUT_DELTA");
  sample.feed.action = { ...sample.feed.start, changedPixels: 199 };
  expect(() => verifyEvidence(input, sample)).toThrow("NO_INPUT_DELTA");
});

it("keeps resource, boot, input, audio, resume and teardown failures strict", () => {
  const sample = evidence();
  for (const field of ["pageErrors", "missingAssets", "blockedRequests"]) {
    expect(() => verifyEvidence(input, { ...sample, [field]: 1 })).toThrow("PAGE_OR_RESOURCE_ERROR");
  }
  expect(() => verifyEvidence(input, { ...sample, boot: { ...sample.boot, nonBlank: false } })).toThrow("BLANK_FRAME");
  const check = (patch: Partial<typeof sample.feed>) => () =>
    verifyEvidence(input, { ...sample, feed: { ...sample.feed, ...patch } });
  expect(check({ action: { ...sample.feed.action, inputObserved: false } })).toThrow("BLOCKED_INPUT");
  expect(check({ audible: true })).toThrow("AUDIO_LEAK");
  expect(check({ resumed: sample.feed.paused })).toThrow("RESUME_DRIFT");
  expect(check({ disposed: false })).toThrow("TEARDOWN_FAILED");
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

it("allows cold scene loading on both renderers without extending control deadlines", () => {
  expect(renderTimeout(input)).toBe(1000);
  expect(renderTimeout({ ...input, softwareRendering: true })).toBe(60_000);
  expect(input.declarations.lifecycle.timeoutMs).toBe(1000);
  const software = { ...input, softwareRendering: true, declarations: {
    ...input.declarations, lifecycle: { ...input.declarations.lifecycle, timeoutMs: 5000 },
  } };
  expect(protocolTimeout(input, "HELLO")).toBe(60_000);
  expect(protocolTimeout(software, "HELLO")).toBe(60_000);
  for (const type of ["READY", "FIRST_FRAME", "INPUT_READY", "START", "STARTED"] as const) {
    expect(protocolTimeout(input, type)).toBe(30_000);
    expect(protocolTimeout(software, type)).toBe(30_000);
  }
  for (const type of ["SET_MUTED", "AUDIO_STATE", "PAUSE", "PAUSED", "RESUME", "RESUMED", "TEARDOWN", "DISPOSED"] as const) {
    expect(protocolTimeout(input, type)).toBe(1000);
    expect(protocolTimeout(software, type)).toBe(10_000);
  }
  expect(software.declarations.lifecycle.timeoutMs).toBe(5000);
});

it("tracks the active official flagships and binds legacy Linux seals to reviewed plans only for the exact digest and policy", () => {
  expect(Object.keys(flagshipDigests).sort()).toEqual([...WEB_FLAGSHIP_TEMPLATES].sort());
  const cove = { ...input, artifactDigest: flagshipDigests["basalt-cove"], policyVersion: "v1" };
  expect(probePlan({ ...cove, deviceProfile: "desktop_pointer" }).strokes[0]?.keys).toEqual(["KeyW"]);
  expect(probePlan({ ...cove, deviceProfile: "touch_portrait" }).strokes[0]?.primary?.control).toBe("drive");
  const plan = (artifactDigest: string, policyVersion = "v1") => probePlan({ ...input, artifactDigest, policyVersion });
  for (const [id, legacy] of [
    ["breakwater-ops", "667c9031b9e09facdeaf1719e07c8b8f09f5d3fb4395819c9d2c3d50abbf6ee2"],
    ["breakwater-ops", "7ac3d39b4d71bf99dddaae3b6293a0185cacb65efa7855dd0c573b1e91d2c865"],
    ["pixel-dash", "7f4b9b5c61634e77b3df98f2dd8d102a50aaab916a8c45d024d95e761439f3e7"],
    ["gate-rush", "fb3ce478a644fa15ed1d62f90a43636a02f522522240950af128adf70fafc867"],
    ["pixel-dash", "095085c5208feb9bcb987baae481d62411b48ab2a4b9f8d3523544540c051667"],
    ["gate-rush", "6acbc6202fb31f2f75143801e08b3d4886353d271b3676c258fcfc639c872185"],
    ["reedlight-post", "9f0f8f2bbb197f698d4f9140d4d774aa26fe4ccb403ebee7cdb61850abbf924f"],
  ] as const) {
    const changed = (legacy.startsWith("f") ? "0" : "f") + legacy.slice(1);
    expect(plan(legacy)).toEqual(plan(flagshipDigests[id]));
    expect(plan(legacy)).not.toEqual(plan(changed));
    expect(plan(legacy, "other")).toEqual(plan(changed));
  }

  for (const digest of Object.values(flagshipDigests)) {
    expect(plan(digest)).not.toEqual(plan("0".repeat(64)));
    expect(plan(digest, "other")).toEqual(plan("0".repeat(64)));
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
