import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  AssetOriginModeSchema,
  AssetProductionTrackSchema,
  CompiledEnvironmentAssetReceiptSchema,
  EnvironmentArchetypeSchema,
  EnvironmentAssetOrderSchema,
  EnvironmentLodBudgetSchema,
  EnvironmentLodTierSchema,
  EnvironmentSlotColliderKindSchema,
  EnvironmentSlotManifestEntrySchema,
} from "./index.js";

const HASH_GLB = "a".repeat(64);
const HASH_TEX_DIFF = "1".repeat(64);
const HASH_TEX_NORM = "2".repeat(64);

describe("asset-production protocol contracts", () => {
  it("stays browser-safe with zero node:* imports", async () => {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const src = await readFile(path.join(dir, "asset-production.ts"), "utf8");
    expect(src).not.toMatch(/from\s+["']node:/);
  });

  it("enumerates tracks, origin modes, archetypes, LOD tiers, and collider kinds", () => {
    expect(AssetProductionTrackSchema.options).toEqual(["zero-blender", "blender-managed"]);
    expect(AssetOriginModeSchema.options).toEqual(["strict-original", "platform-licensed"]);
    expect(EnvironmentArchetypeSchema.options).toEqual([
      "street-block",
      "road-corridor",
      "terrain-chunk",
      "landmark-prop",
      "signage-kit",
      "foliage-cluster",
    ]);
    expect(EnvironmentLodTierSchema.options).toEqual([
      "near-0-30m",
      "mid-30-120m",
      "far-120m-plus",
    ]);
    expect(EnvironmentSlotColliderKindSchema.options).toEqual([
      "none",
      "box",
      "heightfield",
      "spline-ribbon",
      "trimesh",
    ]);
  });

  it("applies default LOD budgets and rejects inverted LOD budgets", () => {
    const defaults = EnvironmentLodBudgetSchema.parse({});
    expect(defaults.nearTextureSize).toBe(2048);
    expect(defaults.midTextureSize).toBe(1024);
    expect(defaults.farTextureSize).toBe(512);
    expect(defaults.near0to30mMaxTris).toBeGreaterThanOrEqual(defaults.mid30to120mMaxTris);
    expect(defaults.mid30to120mMaxTris).toBeGreaterThanOrEqual(defaults.far120mPlusMaxTris);

    expect(
      EnvironmentLodBudgetSchema.safeParse({
        near0to30mMaxTris: 2_000,
        mid30to120mMaxTris: 8_000,
      }).success,
    ).toBe(false);
    expect(
      EnvironmentLodBudgetSchema.safeParse({
        nearTextureSize: 512,
        midTextureSize: 1024,
      }).success,
    ).toBe(false);
  });

  it("validates EnvironmentAssetOrderSchema for street and terrain layouts", () => {
    const streetOrder = EnvironmentAssetOrderSchema.parse({
      orderId: "ord-street-01",
      slotId: "env/downtown-block-a",
      archetype: "street-block",
      originMode: "strict-original",
      track: "zero-blender",
      seed: 42,
      dimensionsMeters: { width: 48, height: 32, depth: 48 },
      styleIntent: "Rain-slicked Tokyo cyber-noir street block with deep storefront awnings",
      materialHints: ["wet-asphalt", "brushed-steel", "emissive-signage"],
      lodBudget: {},
      colliderKind: "box",
      variantCount: 3,
      strictZeroExternalAssets: true,
      streetLayout: {
        roadWidthMeters: 14,
        sidewalkWidthMeters: 3.5,
        buildingStoriesMin: 3,
        buildingStoriesMax: 8,
        storefrontDepthMeters: 2.2,
      },
    });
    expect(streetOrder.lodBudget?.nearTextureSize).toBe(2048);
    expect(streetOrder.streetLayout?.buildingStoriesMax).toBe(8);

    // Reject inverted building story range
    expect(
      EnvironmentAssetOrderSchema.safeParse({
        ...streetOrder,
        streetLayout: { buildingStoriesMin: 8, buildingStoriesMax: 3 },
      }).success,
    ).toBe(false);

    // Reject inverted terrain grid spacing
    expect(
      EnvironmentAssetOrderSchema.safeParse({
        ...streetOrder,
        archetype: "terrain-chunk",
        streetLayout: undefined,
        terrainLayout: { nearGridSpacingMeters: 4, farGridSpacingMeters: 1 },
      }).success,
    ).toBe(false);
  });

  it("validates EnvironmentSlotManifestEntrySchema and CompiledEnvironmentAssetReceiptSchema", () => {
    const entry = EnvironmentSlotManifestEntrySchema.parse({
      slotId: "env/downtown-block-a",
      archetype: "street-block",
      lodTier: "near-0-30m",
      glbRelPath: "assets/env/downtown-block-a-near.glb",
      glbSha256Hex: HASH_GLB,
      textureHashes: {
        albedo: HASH_TEX_DIFF,
        normal: HASH_TEX_NORM,
      },
      boundsMeters: { min: [-24, 0, -24], max: [24, 32, 24] },
      pivot: [0, 0, 0],
      triangleCount: 18_420,
      materialCount: 4,
      colliderKind: "box",
      provenance: {
        track: "zero-blender",
        originMode: "strict-original",
        compilerVersion: "env-compiler@1.0.0",
        seed: 42,
      },
    });
    expect(entry.triangleCount).toBe(18_420);

    // Reject traversal path, non-GLB extension, or inverted bounds
    expect(
      EnvironmentSlotManifestEntrySchema.safeParse({
        ...entry,
        glbRelPath: "../outside.glb",
      }).success,
    ).toBe(false);
    expect(
      EnvironmentSlotManifestEntrySchema.safeParse({
        ...entry,
        glbRelPath: "assets/env/downtown.obj",
      }).success,
    ).toBe(false);
    expect(
      EnvironmentSlotManifestEntrySchema.safeParse({
        ...entry,
        boundsMeters: { min: [10, 0, 0], max: [5, 10, 10] },
      }).success,
    ).toBe(false);

    const receipt = CompiledEnvironmentAssetReceiptSchema.parse({
      receiptVersion: 1,
      orderId: "ord-street-01",
      status: "compiled",
      track: "zero-blender",
      originMode: "strict-original",
      seed: 42,
      entries: [entry],
      totalTriangles: 18_420,
      totalBytes: 412_880,
      warnings: [],
      unmetCapabilities: [],
      compiledAtIso: "2026-12-14T00:00:00.000Z",
    });
    expect(receipt.status).toBe("compiled");

    // Compiled receipt requires matching triangle totals and at least one entry
    expect(
      CompiledEnvironmentAssetReceiptSchema.safeParse({
        ...receipt,
        totalTriangles: 999,
      }).success,
    ).toBe(false);
    expect(
      CompiledEnvironmentAssetReceiptSchema.safeParse({
        ...receipt,
        entries: [],
        totalTriangles: 0,
      }).success,
    ).toBe(false);

    // Failed receipt allows empty entries
    const failed = CompiledEnvironmentAssetReceiptSchema.parse({
      ...receipt,
      status: "failed",
      entries: [],
      totalTriangles: 0,
      totalBytes: 0,
      unmetCapabilities: ["zero-blender terrain cliff overhang"],
    });
    expect(failed.status).toBe("failed");
  });
});
