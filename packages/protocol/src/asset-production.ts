import { z } from "zod";
import { SafeNonNegativeIntSchema } from "./artifact.js";
import { assertSafeRelativePosixPath, isValidSha256Hex } from "./codec.js";

const SafeRelativePosixPathSchema = z.string().refine((value) => {
  try {
    return assertSafeRelativePosixPath(value) === value;
  } catch {
    return false;
  }
}, "Expected a safe workspace-relative POSIX path");

const Vec3TupleSchema = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().finite(),
]);

const SafeSeedSchema = z
  .number()
  .int()
  .refine(Number.isSafeInteger, "Seed must be a safe integer");

export const AssetProductionTrackSchema = z.enum(["zero-blender", "blender-managed"]);
export type AssetProductionTrack = z.infer<typeof AssetProductionTrackSchema>;

export const AssetOriginModeSchema = z.enum(["strict-original", "platform-licensed"]);
export type AssetOriginMode = z.infer<typeof AssetOriginModeSchema>;

export const EnvironmentArchetypeSchema = z.enum([
  "street-block",
  "road-corridor",
  "terrain-chunk",
  "landmark-prop",
  "signage-kit",
  "foliage-cluster",
]);
export type EnvironmentArchetype = z.infer<typeof EnvironmentArchetypeSchema>;

export const EnvironmentLodTierSchema = z.enum([
  "near-0-30m",
  "mid-30-120m",
  "far-120m-plus",
]);
export type EnvironmentLodTier = z.infer<typeof EnvironmentLodTierSchema>;

export const EnvironmentLodBudgetSchema = z
  .object({
    near0to30mMaxTris: z.number().int().positive().max(2_000_000).default(24_000),
    mid30to120mMaxTris: z.number().int().positive().max(1_000_000).default(8_000),
    far120mPlusMaxTris: z.number().int().positive().max(500_000).default(2_000),
    nearTextureSize: z.number().int().min(64).max(4096).default(2048),
    midTextureSize: z.number().int().min(64).max(4096).default(1024),
    farTextureSize: z.number().int().min(64).max(4096).default(512),
  })
  .strict()
  .superRefine((budget, ctx) => {
    if (budget.near0to30mMaxTris < budget.mid30to120mMaxTris) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "near0to30mMaxTris must be >= mid30to120mMaxTris",
      });
    }
    if (budget.mid30to120mMaxTris < budget.far120mPlusMaxTris) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "mid30to120mMaxTris must be >= far120mPlusMaxTris",
      });
    }
    if (budget.nearTextureSize < budget.midTextureSize) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "nearTextureSize must be >= midTextureSize",
      });
    }
    if (budget.midTextureSize < budget.farTextureSize) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "midTextureSize must be >= farTextureSize",
      });
    }
  });
export type EnvironmentLodBudget = z.infer<typeof EnvironmentLodBudgetSchema>;

export const EnvironmentSlotColliderKindSchema = z.enum([
  "none",
  "box",
  "heightfield",
  "spline-ribbon",
  "trimesh",
]);
export type EnvironmentSlotColliderKind = z.infer<typeof EnvironmentSlotColliderKindSchema>;

const StreetLayoutSchema = z
  .object({
    roadWidthMeters: z.number().finite().positive().max(200).optional(),
    sidewalkWidthMeters: z.number().finite().nonnegative().max(50).optional(),
    buildingStoriesMin: z.number().int().min(1).max(120).optional(),
    buildingStoriesMax: z.number().int().min(1).max(120).optional(),
    storefrontDepthMeters: z.number().finite().positive().max(100).optional(),
  })
  .strict()
  .superRefine((layout, ctx) => {
    if (
      layout.buildingStoriesMin !== undefined &&
      layout.buildingStoriesMax !== undefined &&
      layout.buildingStoriesMin > layout.buildingStoriesMax
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "buildingStoriesMin must be <= buildingStoriesMax",
      });
    }
  });

const TerrainLayoutSchema = z
  .object({
    nearGridSpacingMeters: z.number().finite().positive().max(100).optional(),
    farGridSpacingMeters: z.number().finite().positive().max(500).optional(),
    cliffHeightMeters: z.number().finite().nonnegative().max(2000).optional(),
    hasWaterfall: z.boolean().optional(),
    hasRiverbank: z.boolean().optional(),
  })
  .strict()
  .superRefine((layout, ctx) => {
    if (
      layout.nearGridSpacingMeters !== undefined &&
      layout.farGridSpacingMeters !== undefined &&
      layout.farGridSpacingMeters < layout.nearGridSpacingMeters
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "farGridSpacingMeters must be >= nearGridSpacingMeters",
      });
    }
  });

export const StorefrontStyleSchema = z.object({
  signLabels: z.array(z.string().trim().min(1).max(48)).max(16).optional(),
  theme: z.string().trim().min(1).max(120).optional(),
  locale: z.string().trim().regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/).max(35).optional(),
  palette: z.array(z.string().regex(/^#[0-9a-fA-F]{6}$/)).min(1).max(16).optional(),
});
export type StorefrontStyle = z.infer<typeof StorefrontStyleSchema>;

export const EnvironmentAssetOrderSchema = StorefrontStyleSchema.extend({
    orderId: z.string().trim().min(1).max(120),
    slotId: z.string().trim().min(1).max(120),
    archetype: EnvironmentArchetypeSchema,
    originMode: AssetOriginModeSchema,
    track: AssetProductionTrackSchema,
    seed: SafeSeedSchema,
    dimensionsMeters: z
      .object({
        width: z.number().finite().positive().max(10_000),
        height: z.number().finite().positive().max(10_000),
        depth: z.number().finite().positive().max(10_000),
      })
      .strict(),
    styleIntent: z.string().trim().min(1).max(500),
    materialHints: z.array(z.string().trim().min(1).max(120)).max(24).optional(),
    lodBudget: EnvironmentLodBudgetSchema.optional(),
    colliderKind: EnvironmentSlotColliderKindSchema.optional(),
    variantCount: z.number().int().min(1).max(16).optional(),
    strictZeroExternalAssets: z.boolean().optional(),
    streetLayout: StreetLayoutSchema.optional(),
    terrainLayout: TerrainLayoutSchema.optional(),
  })
  .strict();
export type EnvironmentAssetOrder = z.infer<typeof EnvironmentAssetOrderSchema>;

export const EnvironmentSlotManifestEntrySchema = z
  .object({
    slotId: z.string().trim().min(1).max(120),
    archetype: EnvironmentArchetypeSchema,
    lodTier: EnvironmentLodTierSchema,
    glbRelPath: SafeRelativePosixPathSchema.refine(
      (value) => /\.glb$/i.test(value),
      "Expected a relative .glb asset path",
    ),
    glbSha256Hex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    textureHashes: z.record(
      z.string().min(1),
      z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex"),
    ),
    boundsMeters: z
      .object({
        min: Vec3TupleSchema,
        max: Vec3TupleSchema,
      })
      .strict()
      .superRefine((bounds, ctx) => {
        for (let i = 0; i < 3; i += 1) {
          if (bounds.min[i]! > bounds.max[i]!) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `boundsMeters.min[${i}] must be <= boundsMeters.max[${i}]`,
            });
          }
        }
      }),
    pivot: Vec3TupleSchema,
    triangleCount: SafeNonNegativeIntSchema,
    materialCount: SafeNonNegativeIntSchema,
    colliderKind: EnvironmentSlotColliderKindSchema,
    provenance: z
      .object({
        track: AssetProductionTrackSchema,
        originMode: AssetOriginModeSchema,
        compilerVersion: z.string().trim().min(1).max(120),
        seed: SafeSeedSchema,
      })
      .strict(),
  })
  .strict();
export type EnvironmentSlotManifestEntry = z.infer<typeof EnvironmentSlotManifestEntrySchema>;

export const CompiledEnvironmentAssetReceiptSchema = z
  .object({
    receiptVersion: z.literal(1),
    orderId: z.string().trim().min(1).max(120),
    status: z.enum(["compiled", "failed"]),
    track: AssetProductionTrackSchema,
    originMode: AssetOriginModeSchema,
    seed: SafeSeedSchema,
    entries: z.array(EnvironmentSlotManifestEntrySchema).max(64),
    totalTriangles: SafeNonNegativeIntSchema,
    totalBytes: SafeNonNegativeIntSchema,
    warnings: z.array(z.string()),
    unmetCapabilities: z.array(z.string()),
    compiledAtIso: z.string().datetime(),
  })
  .strict()
  .superRefine((receipt, ctx) => {
    if (receipt.status === "compiled" && receipt.entries.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Compiled environment asset receipt with status="compiled" requires at least one entry',
      });
    }
    const sumTriangles = receipt.entries.reduce((sum, entry) => sum + entry.triangleCount, 0);
    if (receipt.entries.length > 0 && receipt.totalTriangles !== sumTriangles) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `totalTriangles (${receipt.totalTriangles}) does not match sum of entry triangleCount (${sumTriangles})`,
      });
    }
    const seenKeys = new Set<string>();
    for (const entry of receipt.entries) {
      const key = `${entry.slotId}:${entry.lodTier}:${entry.glbRelPath}`;
      if (seenKeys.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Duplicate environment manifest entry: ${key}`,
        });
      }
      seenKeys.add(key);
    }
  });
export type CompiledEnvironmentAssetReceipt = z.infer<typeof CompiledEnvironmentAssetReceiptSchema>;
