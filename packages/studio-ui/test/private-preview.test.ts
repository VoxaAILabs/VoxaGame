import { describe, expect, it, vi } from "vitest";
import { RuntimeFaultSchema } from "@pressmake/protocol/studio";
import { DeviceDiagnosticController } from "../src/runtime/device-diagnostics.js";
import { extractOriginFromPreviewUrl } from "../src/runtime/origin-guard.js";

const origin = "https://d-" + "a".repeat(32) + ".preview.example";
const identity = {mountId: "mount_X", generation: 2, buildId: "build_1", artifactDigest: "d".repeat(64)};
const mount = {...identity, projectId: "project", jobId: "job", revision: 3,
  previewUrl: origin + "/mount_X/2/" + "c".repeat(43) + "/index.html",
  mountConfig: {identity, challenge: "e".repeat(43), muted: true, inputOwner: false, contractVersion: 1} as const,
  expiresAt: "2099-01-01T00:00:00Z"};
const fault = {...identity, v: 1, type: "runtime_fault", projectId: "project", jobId: "job", revision: 3,
  phase: "boot", kind: "error", seq: 1, message: "Cannot read properties of undefined",
  frames: [{file: "assets/main.js", line: 1, col: 140, fn: "init"}]};
const controller = () => new DeviceDiagnosticController({transport: {mode: "cloud", capture: vi.fn(), diagnose: vi.fn()}});

describe("private diagnostics", () => {
  it("rejects URL, stack, DOM, secret and non-bundle locations", () => {
    expect(RuntimeFaultSchema.safeParse(fault).success).toBe(true);
    for (const message of ["token abc", mount.previewUrl, "foo\nat f:2:4", "<div>", "Bearer xx",
      "worker.example.com", "A".repeat(43), "😀".repeat(128)]) {
      expect(RuntimeFaultSchema.safeParse({...fault, message}).success).toBe(false);
    }
    for (const file of ["https://example.com/main.js", "src/main.ts", "/root.js", "../main.js", "a.js?key"]) {
      expect(RuntimeFaultSchema.safeParse({...fault, frames: [{file, line: 1, col: 2}]}).success).toBe(false);
    }
    expect(RuntimeFaultSchema.safeParse({...fault, stack: "raw"}).success).toBe(false);
    expect(RuntimeFaultSchema.safeParse({...fault, frames: Array(7).fill(fault.frames[0])}).success).toBe(false);
  });

  it("checks grant path and identity even for a private host", () => {
    for (const previewUrl of [mount.previewUrl + "?token=leak", mount.previewUrl.replace("/2/", "/1/"),
      mount.previewUrl.replace("mount_X", "mount_Y"), origin + "/other", mount.previewUrl + "#leak"]) {
      expect(extractOriginFromPreviewUrl(previewUrl, {mountIdentity: mount}).ok).toBe(false);
      expect(controller().authorizeMount({...mount, previewUrl}).enabled).toBe(false);
    }
    expect(controller().authorizeMount({...mount, buildId: "other"}).enabled).toBe(false);
    expect(controller().authorizeMount({...mount, mountConfig: {...mount.mountConfig,
      identity: {releaseId: "public000001", ...identity}}}).enabled).toBe(false);
  });

  it("fences generations, binds the job, rejects replays and caps unique faults", () => {
    const c = controller();
    expect(c.authorizeMount(mount).enabled).toBe(true);
    expect(c.authorizeMount({...mount, generation: 1}).enabled).toBe(false);
    for (const patch of [{generation: 1}, {projectId: "other"}, {jobId: "other"}, {revision: 4}]) {
      expect(c.acceptRuntimeFault({...fault, ...patch})).toBeNull();
    }
    expect(c.acceptRuntimeFault(fault)).toEqual(fault);
    expect(c.acceptRuntimeFault({...fault, message: "Different"})).toBeNull();
    expect(c.acceptRuntimeFault({...fault, seq: 2})).toBeNull();
    for (const seq of [3, 4]) expect(c.acceptRuntimeFault({...fault, seq, message: "Fault " + seq})).toBeTruthy();
    expect(c.acceptRuntimeFault({...fault, seq: 5, message: "Fourth"})).toBeNull();
    c.disarm();
    expect(c.acceptRuntimeFault(fault)).toBeNull();
    expect(c.authorizeMount(mount).enabled).toBe(false);
  });
});

it("invalidates an expired mount and refuses unbound tokens on a legacy index", () => {
  let now = 0;
  const c = new DeviceDiagnosticController({now: () => now,
    transport: {mode: "cloud", capture: vi.fn(), diagnose: vi.fn()}});
  for (const suffix of ["?token=abc", "?build=wrong", "?build=build_1&x=1"]) {
    expect(c.authorizeMount({...mount, previewUrl: origin + "/index.html" + suffix}).enabled).toBe(false);
  }
  expect(c.authorizeMount(mount).enabled).toBe(true);
  now = Date.parse(mount.expiresAt);
  expect(c.acceptRuntimeFault(fault)).toBeNull();
  expect(c.resumeIfIdle()).toBe(false);
  expect(c.getAuthorizedOrigin()).toBeNull();
  expect(c.getState()).toBe("disabled");
});

it("does not claim an uploaded receipt after an asynchronous generation change", async () => {
  const diagnose = vi.fn(async () => {
    c.authorizeMount({...mount, generation: 3, previewUrl: mount.previewUrl.replace("/2/", "/3/"),
      mountConfig: {...mount.mountConfig, identity: {...identity, generation: 3}}});
  });
  const c = new DeviceDiagnosticController({transport: {mode: "cloud", capture: vi.fn(), diagnose}});
  c.authorizeMount(mount);
  const outcome = await c.runSameFrameDiagnostic({seed: "seed", actionId: "tap", phases: ["before"],
    viewport: {width: 800, height: 600}, inputObserved: true, audible: false,
    runDomHitTest: () => ({hitTarget: true, inSafeArea: true}),
    captureSameFrame: phase => ({source: "same_render_frame", bytes: new Uint8Array([1]), tick: 1, phase, atMs: 0})});
  expect(diagnose).toHaveBeenCalledOnce();
  expect(outcome.receipt).toBeNull();
  expect(c.getState()).toBe("armed");
  expect(c.acceptRuntimeFault(fault)).toBeNull();
});

it("copies synchronously, serializes asynchronous encoders and aborts pending uploads", async () => {
  const source = new Uint8ClampedArray([1, 2, 3, 4]);
  const encoded: number[] = [];
  const upload = vi.fn();
  const queue = DeviceDiagnosticController.frameQueue(mount, {
    active: () => true,
    async encode(sample, pixels) {
      encoded.push(pixels[0]!);
      if (sample.phase === "peak") queue.cancel();
      return new Uint8Array(pixels);
    },
    upload,
  });
  const sample = {phase: "before", width: 1, height: 1, tick: 1, atMs: 20, seed: "s", actionId: "tap",
    inputTrace: [], hitTarget: true, audible: false};
  expect(queue.copy(sample, () => source)).toBe(true);
  source[0] = 8;
  expect(queue.copy(sample, () => source)).toBe(false);
  expect(queue.copy({...sample, phase: "peak"}, () => source)).toBe(true);
  expect(queue.copy({...sample, phase: "after"}, () => source)).toBe(true);
  expect(encoded).toEqual([]);
  await queue.drain();
  expect(encoded).toEqual([1, 8]);
  expect(upload).toHaveBeenCalledOnce();
  expect(upload.mock.calls[0]![0]).toMatchObject({...identity, authority: "device_diagnostic", phase: "before"});
  expect(upload.mock.calls[0]![2].aborted).toBe(true);
});
