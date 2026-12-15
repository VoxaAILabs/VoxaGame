import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BlenderAssetJobOrderSchema,
  BlenderAssetJobReceiptSchema,
  BlenderAssetJobStatusSchema,
  BlenderAssetValidationSummarySchema,
  BlenderCapabilityReportSchema,
  BlenderJobModeSchema,
  BlenderLibraryRecipeIdSchema,
  BlenderLodTargetsSchema,
  BlenderSandboxEngineSchema,
  BlenderSandboxModeSchema,
  BlenderSandboxVerificationSchema,
  DEFAULT_BLENDER_LOD0_MAX_TRIS,
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
  DEFAULT_BLENDER_WALL_CLOCK_SEC,
  MAX_BLENDER_WALL_CLOCK_SEC,
  canRunBlenderJobMode,
  canonicalJson,
  computeBlenderJobKeyPayload,
  type BlenderAssetExecutor,
  type BlenderCapabilityReport,
} from "./index.js";

const SCRIPT_SHA = "a".repeat(64);
const GLB_SHA = "b".repeat(64);
const TEX_SHA = "1".repeat(64);

function makeCapability(
  overrides: Partial<BlenderCapabilityReport> = {},
): BlenderCapabilityReport {
  return BlenderCapabilityReportSchema.parse({
    available: true,
    executablePath: "/Applications/Blender.app/Contents/MacOS/Blender",
    version: "4.3.2",
    gltfExporterAvailable: true,
    sandboxMode: "os-sandbox-verified",
    sandboxVerification: {
      verifiedAtIso: "2026-12-14T00:00:00.000Z",
      platform: "darwin",
      engine: "macos-seatbelt",
      denyHomeRead: true,
      denyNetwork: true,
      denySubprocess: true,
      writeScopedToOutput: true,
      details: "Seatbelt profile verified against home/net/spawn probes",
    },
    supportedRecipes: [
      "hero-sports-car-lod0",
      "hero-character-rigged",
      "architectural-facade-block",
      "street-prop-hero",
      "terrain-cliff-setpiece",
    ],
    maxConcurrency: 2,
    defaultWallClockSec: 180,
    ...overrides,
  });
}

describe("blender-production protocol contracts", () => {
  it("stays browser-safe with zero node:* imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "blender-production.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("enumerates sandbox modes, engines, recipes, job modes, and statuses", () => {
    expect(BlenderSandboxModeSchema.options).toEqual([
      "library-only",
      "os-sandbox-verified",
      "unavailable",
    ]);
    expect(BlenderSandboxEngineSchema.options).toEqual([
      "macos-seatbelt",
      "linux-bwrap",
      "windows-appcontainer",
      "container-runner",
      "none",
    ]);
    expect(BlenderLibraryRecipeIdSchema.options).toEqual([
      "hero-sports-car-lod0",
      "hero-character-rigged",
      "architectural-facade-block",
      "street-prop-hero",
      "terrain-cliff-setpiece",
    ]);
    expect(BlenderJobModeSchema.options).toEqual(["parametric-library", "sandboxed-script"]);
    expect(BlenderAssetJobStatusSchema.options).toEqual([
      "completed",
      "failed",
      "cancelled",
      "timed_out",
      "sandbox_rejected",
    ]);
  });

  it("applies defaults and monotonic LOD checks in BlenderLodTargetsSchema", () => {
    const defaults = BlenderLodTargetsSchema.parse({});
    expect(DEFAULT_BLENDER_LOD0_MAX_TRIS).toBe(100_000);
    expect(defaults).toEqual({
      lod0MaxTris: 100_000,
      lod1MaxTris: 35_000,
      lod2MaxTris: 10_000,
      preserveArticulatedNodes: true,
    });

    expect(BlenderLodTargetsSchema.parse({ lod0MaxTris: 8000 })).toEqual({
      lod0MaxTris: 8000, lod1MaxTris: 8000, lod2MaxTris: 8000, preserveArticulatedNodes: true,
    });
    expect(BlenderLodTargetsSchema.parse({ lod0MaxTris: 20000 })).toMatchObject({ lod1MaxTris: 20000, lod2MaxTris: 10000 });
    expect(BlenderLodTargetsSchema.parse({ lod1MaxTris: 3000 })).toMatchObject({ lod2MaxTris: 3000 });
    expect(BlenderLodTargetsSchema.safeParse({ lod0MaxTris: 8000, lod1MaxTris: 20000 }).success).toBe(false);
    expect(BlenderLodTargetsSchema.safeParse({ lod0MaxTris: 8000, lod2MaxTris: 9000 }).success).toBe(false);
    expect(BlenderLodTargetsSchema.safeParse({ lod0MaxTris: 200_001 }).success).toBe(false);
    expect(
      BlenderLodTargetsSchema.safeParse({ lod0MaxTris: 20_000, lod1MaxTris: 35_000 }).success,
    ).toBe(false);
    expect(
      BlenderLodTargetsSchema.safeParse({ lod1MaxTris: 8_000, lod2MaxTris: 10_000 }).success,
    ).toBe(false);
  });

  it("enforces superRefine rules on BlenderAssetJobOrderSchema for both modes", () => {
    const libraryOrder = BlenderAssetJobOrderSchema.parse({
      jobId: "bjob-car-01",
      slotId: "hero/cyber-coupe",
      mode: "parametric-library",
      originMode: "strict-original",
      seed: 42,
      recipeId: "hero-sports-car-lod0",
      recipeParams: { wheelbaseMeters: 2.74, spoilerStyle: "gt-wing" },
      preserveNodes: ["wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"],
    });
    expect(DEFAULT_BLENDER_WALL_CLOCK_SEC).toBe(600);
    expect(MAX_BLENDER_WALL_CLOCK_SEC).toBe(600);
    expect(libraryOrder.wallClockLimitSec).toBe(600);
    expect(libraryOrder.maxOutputBytes).toBe(DEFAULT_BLENDER_MAX_OUTPUT_BYTES);
    expect(libraryOrder.offlineOnly).toBe(true);

    // parametric-library without recipeId MUST fail
    expect(
      BlenderAssetJobOrderSchema.safeParse({
        jobId: "bjob-missing-recipe",
        slotId: "hero/cyber-coupe",
        mode: "parametric-library",
        originMode: "strict-original",
        seed: 42,
      }).success,
    ).toBe(false);

    // sandboxed-script with valid 64-hex scriptSourceSha256 succeeds
    const scriptOrder = BlenderAssetJobOrderSchema.parse({
      jobId: "bjob-script-01",
      slotId: "hero/custom-mech",
      mode: "sandboxed-script",
      originMode: "strict-original",
      seed: 7,
      scriptSourceSha256: SCRIPT_SHA,
      inputAssetHashes: { baseRig: GLB_SHA },
      wallClockLimitSec: 240,
    });
    expect(scriptOrder.scriptSourceSha256).toBe(SCRIPT_SHA);

    // sandboxed-script without scriptSourceSha256 or with non-64-hex MUST fail
    expect(
      BlenderAssetJobOrderSchema.safeParse({
        jobId: "bjob-missing-sha",
        slotId: "hero/custom-mech",
        mode: "sandboxed-script",
        originMode: "strict-original",
        seed: 7,
      }).success,
    ).toBe(false);
    expect(
      BlenderAssetJobOrderSchema.safeParse({
        jobId: "bjob-bad-sha",
        slotId: "hero/custom-mech",
        mode: "sandboxed-script",
        originMode: "strict-original",
        seed: 7,
        scriptSourceSha256: "not-a-sha256",
      }).success,
    ).toBe(false);

    // wallClockLimitSec bounds (30..600)
    expect(
      BlenderAssetJobOrderSchema.safeParse({ ...libraryOrder, wallClockLimitSec: 600 }).success,
    ).toBe(true);
    expect(
      BlenderAssetJobOrderSchema.safeParse({ ...libraryOrder, wallClockLimitSec: 15 }).success,
    ).toBe(false);
    expect(
      BlenderAssetJobOrderSchema.safeParse({ ...libraryOrder, wallClockLimitSec: 601 }).success,
    ).toBe(false);
  });

  it("validates BlenderCapabilityReportSchema, BlenderSandboxVerificationSchema, and BlenderAssetJobReceiptSchema", () => {
    const cap = makeCapability();
    expect(cap.sandboxVerification?.engine).toBe("macos-seatbelt");
    expect(
      BlenderSandboxVerificationSchema.safeParse({
        ...cap.sandboxVerification,
        engine: "unknown-engine",
      }).success,
    ).toBe(false);

    const validation = BlenderAssetValidationSummarySchema.parse({
      zeroExternalUris: true,
      zeroSymlinkEscapes: true,
      boundsFinite: true,
      dracoVerified: true,
      preservedNodeNames: ["wheel_fl", "wheel_fr"],
      animationClipsVerified: true,
      licenseProvenance: "strict-original:blender-parametric-library@1.0.0",
    });

    const lodEntry = {
      slotId: "hero/cyber-coupe",
      archetype: "landmark-prop" as const,
      lodTier: "near-0-30m" as const,
      glbRelPath: "assets/hero/cyber-coupe-lod0.glb",
      glbSha256Hex: GLB_SHA,
      textureHashes: { albedo: TEX_SHA },
      boundsMeters: { min: [-1, 0, -2.2] as [number, number, number], max: [1, 1.3, 2.2] as [number, number, number] },
      pivot: [0, 0, 0] as [number, number, number],
      triangleCount: 84_200,
      materialCount: 5,
      colliderKind: "box" as const,
      provenance: {
        track: "blender-managed" as const,
        originMode: "strict-original" as const,
        compilerVersion: "blender-runner@1.0.0",
        seed: 42,
      },
    };

    const receipt = BlenderAssetJobReceiptSchema.parse({
      receiptVersion: 1,
      jobKey: "bk-0123456789abcdef",
      jobId: "bjob-car-01",
      slotId: "hero/cyber-coupe",
      status: "completed",
      mode: "parametric-library",
      sandboxMode: "library-only",
      originMode: "strict-original",
      blenderVersion: "4.3.2",
      platform: "darwin",
      seed: 42,
      optimizerVersion: "gltf-transform@4.0.0",
      rawBlendRelPath: "art-source/hero/cyber-coupe.blend",
      rawGlbRelPath: "art-source/hero/cyber-coupe-raw.glb",
      lodEntries: [lodEntry],
      totalBytes: 2_450_120,
      validation,
      wallTimeMs: 14_250,
      reusedFromCache: false,
      warnings: [],
      completedAtIso: "2026-12-14T00:05:00.000Z",
    });
    expect(receipt.status).toBe("completed");

    // Completed receipt must have at least one LOD entry and clean security checks
    expect(
      BlenderAssetJobReceiptSchema.safeParse({ ...receipt, lodEntries: [] }).success,
    ).toBe(false);
    expect(
      BlenderAssetJobReceiptSchema.safeParse({
        ...receipt,
        validation: { ...validation, zeroExternalUris: false },
      }).success,
    ).toBe(false);
    expect(
      BlenderAssetJobReceiptSchema.safeParse({
        ...receipt,
        rawBlendRelPath: "../escape.blend",
      }).success,
    ).toBe(false);

    // Rejected/failed receipt allows empty lodEntries
    const rejected = BlenderAssetJobReceiptSchema.parse({
      ...receipt,
      status: "sandbox_rejected",
      lodEntries: [],
      totalBytes: 0,
      errorCode: "SANDBOX_UNVERIFIED",
      errorMessage: "OS sandbox verification failed; sandboxed-script execution denied",
    });
    expect(rejected.status).toBe("sandbox_rejected");
  });

  it("normalizes computeBlenderJobKeyPayload deterministically across key/node ordering and detects version/seed changes", () => {
    const orderA = BlenderAssetJobOrderSchema.parse({
      jobId: "job-run-1",
      slotId: "hero/cyber-coupe",
      mode: "parametric-library",
      originMode: "strict-original",
      seed: 42,
      recipeId: "hero-sports-car-lod0",
      recipeParams: { b: 2, a: 1, ignored: undefined },
      inputAssetHashes: { z: GLB_SHA, a: TEX_SHA },
      preserveNodes: ["wheel_rr", "wheel_fl", "wheel_fl"],
    });
    const orderB = BlenderAssetJobOrderSchema.parse({
      jobId: "job-run-2",
      slotId: "hero/cyber-coupe",
      mode: "parametric-library",
      originMode: "strict-original",
      seed: 42,
      recipeId: "hero-sports-car-lod0",
      recipeParams: { a: 1, b: 2 },
      inputAssetHashes: { a: TEX_SHA, z: GLB_SHA },
      lodTargets: {},
      preserveNodes: ["wheel_fl", "wheel_rr"],
      wallClockLimitSec: 300,
    });

    const keyA = computeBlenderJobKeyPayload({
      order: orderA,
      platform: "darwin",
      blenderVersion: "4.3.2",
      optimizerVersion: "gltf-transform@4.0.0",
    });
    const keyB = computeBlenderJobKeyPayload({
      order: orderB,
      platform: "darwin",
      blenderVersion: "4.3.2",
      optimizerVersion: "gltf-transform@4.0.0",
    });

    expect(canonicalJson(keyA)).toBe(canonicalJson(keyB));
    expect(keyA.preserveNodes).toEqual(["wheel_fl", "wheel_rr"]);

    // Changing platform, blenderVersion, optimizerVersion, or seed produces a distinct key
    const keyLinux = computeBlenderJobKeyPayload({
      order: orderA,
      platform: "linux",
      blenderVersion: "4.3.2",
      optimizerVersion: "gltf-transform@4.0.0",
    });
    const keyNewBlender = computeBlenderJobKeyPayload({
      order: orderA,
      platform: "darwin",
      blenderVersion: "4.4.0",
      optimizerVersion: "gltf-transform@4.0.0",
    });
    const keyNewSeed = computeBlenderJobKeyPayload({
      order: { ...orderA, seed: 43 },
      platform: "darwin",
      blenderVersion: "4.3.2",
      optimizerVersion: "gltf-transform@4.0.0",
    });
    expect(canonicalJson(keyLinux)).not.toBe(canonicalJson(keyA));
    expect(canonicalJson(keyNewBlender)).not.toBe(canonicalJson(keyA));
    expect(canonicalJson(keyNewSeed)).not.toBe(canonicalJson(keyA));
  });

  it("enforces strict fail-closed gating in canRunBlenderJobMode", () => {
    const verified = makeCapability({ sandboxMode: "os-sandbox-verified" });
    expect(canRunBlenderJobMode(verified, "parametric-library")).toBe(true);
    expect(canRunBlenderJobMode(verified, "sandboxed-script")).toBe(true);
    expect(canRunBlenderJobMode({ ...verified, sandboxVerification: undefined }, "sandboxed-script")).toBe(false);
    expect(canRunBlenderJobMode({ ...verified, verificationStatus: "verifying" }, "sandboxed-script")).toBe(false);

    const libraryOnly = makeCapability({
      sandboxMode: "library-only",
      sandboxVerification: undefined,
    });
    expect(canRunBlenderJobMode(libraryOnly, "parametric-library")).toBe(true);
    expect(canRunBlenderJobMode(libraryOnly, "sandboxed-script")).toBe(false);

    const unavailable = makeCapability({
      sandboxMode: "unavailable",
      sandboxVerification: undefined,
    });
    expect(canRunBlenderJobMode(unavailable, "parametric-library")).toBe(false);
    expect(canRunBlenderJobMode(unavailable, "sandboxed-script")).toBe(false);

    // Missing Blender binary or glTF exporter is always fail-closed
    expect(canRunBlenderJobMode(makeCapability({ available: false }), "parametric-library")).toBe(
      false,
    );
    expect(
      canRunBlenderJobMode(makeCapability({ gltfExporterAvailable: false }), "parametric-library"),
    ).toBe(false);

    // Incomplete sandbox verification blocks sandboxed-script even if sandboxMode claims verified
    const brokenVerification = makeCapability({
      sandboxMode: "os-sandbox-verified",
      sandboxVerification: {
        verifiedAtIso: "2026-12-14T00:00:00.000Z",
        platform: "darwin",
        engine: "macos-seatbelt",
        denyHomeRead: true,
        denyNetwork: false,
        denySubprocess: true,
        writeScopedToOutput: true,
      },
    });
    expect(canRunBlenderJobMode(brokenVerification, "sandboxed-script")).toBe(false);

    // Type-check BlenderAssetExecutor contract shape cleanly
    const mockExecutor: BlenderAssetExecutor = {
      probeCapabilities: async () => verified,
      runAssetJob: async () => {
        throw new Error("not implemented in contract test");
      },
    };
    expect(typeof mockExecutor.probeCapabilities).toBe("function");
    expect(typeof mockExecutor.runAssetJob).toBe("function");
  });
});
