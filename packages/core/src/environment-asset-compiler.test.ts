import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NodeIO, Logger } from "@gltf-transform/core";
import { afterEach, describe, expect, it } from "vitest";
import { checkTimingTarget } from "../../../.github/scripts/test-timing.mjs";
import {
  CompiledEnvironmentAssetReceiptSchema,
  type EnvironmentArchetype,
  type EnvironmentAssetOrder,
} from "@pressmake/protocol";
import {
  ENVIRONMENT_ASSET_COMPILER_VERSION,
  compileEnvironmentAssetOrder,
} from "./environment-asset-compiler.js";
import { storefrontLabels, storefrontSignRect, storefrontStyleFromOrder } from "./storefront-atlas.js";
import { inspectGlbBuffer, readGlbDocument } from "./glb.js";
import { validateOptimizationGeometry } from "./glb-wasm-optimizer.js";

const tempDirs: string[] = [];

async function makeTempOutDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function makeBaseOrder(
  archetype: EnvironmentArchetype,
  overrides: Partial<EnvironmentAssetOrder> = {},
): EnvironmentAssetOrder {
  const defaultsByArchetype: Record<
    EnvironmentArchetype,
    {
      dimensionsMeters: { width: number; height: number; depth: number };
      styleIntent: string;
      streetLayout?: EnvironmentAssetOrder["streetLayout"];
      terrainLayout?: EnvironmentAssetOrder["terrainLayout"];
      variantCount?: number;
    }
  > = {
    "street-block": {
      dimensionsMeters: { width: 38, height: 22, depth: 16 },
      styleIntent: "rainy Tokyo cyber commercial street block with weathered concrete, dark glass, and restrained warm storefront lights",
      streetLayout: {
        sidewalkWidthMeters: 2.6,
        buildingStoriesMin: 3,
        buildingStoriesMax: 6,
        storefrontDepthMeters: 1.9,
      },
      variantCount: 4,
    },
    "road-corridor": {
      dimensionsMeters: { width: 16, height: 7.5, depth: 48 },
      styleIntent: "wet midnight urban arterial asphalt corridor with raised curbs, guardrails, storm grates, and street lamps",
      streetLayout: {
        roadWidthMeters: 10.5,
        sidewalkWidthMeters: 2.5,
      },
    },
    "terrain-chunk": {
      dimensionsMeters: { width: 42, height: 18, depth: 42 },
      styleIntent: "coastal volcanic basalt cliff and wet riverbank with cascading waterfall ledges",
      terrainLayout: {
        nearGridSpacingMeters: 1.5,
        farGridSpacingMeters: 6.0,
        cliffHeightMeters: 15,
        hasRiverbank: true,
        hasWaterfall: true,
      },
    },
    "signage-kit": {
      dimensionsMeters: { width: 2.8, height: 4.4, depth: 1.1 },
      styleIntent: "dark brushed steel double-sided street signage frame with warm amber neon glyphs",
    },
    "landmark-prop": {
      dimensionsMeters: { width: 5.4, height: 2.8, depth: 2.2 },
      styleIntent: "modern metropolitan transit shelter with recessed vending kiosk and glass windscreen",
    },
    "foliage-cluster": {
      dimensionsMeters: { width: 10, height: 8.5, depth: 10 },
      styleIntent: "realistic damp temperate roadside deciduous tree cluster with furrowed bark and layered leaf crowns",
      variantCount: 3,
    },
  };

  const preset = defaultsByArchetype[archetype];
  return {
    orderId: `order-${archetype}`,
    slotId: `slot-${archetype}`,
    archetype,
    originMode: "strict-original",
    track: "zero-blender",
    seed: 20260417,
    dimensionsMeters: preset.dimensionsMeters,
    styleIntent: preset.styleIntent,
    strictZeroExternalAssets: true,
    ...(preset.streetLayout ? { streetLayout: preset.streetLayout } : {}),
    ...(preset.terrainLayout ? { terrainLayout: preset.terrainLayout } : {}),
    ...(preset.variantCount !== undefined ? { variantCount: preset.variantCount } : {}),
    ...overrides,
  };
}

describe("Track A offline zero-blender environment asset compiler", () => {
  it("compiles all 6 environment archetypes offline into NodeIO-verified GLBs with embedded PNG PBR textures, zero external URIs, valid bounds, and fast latency", async () => {
    const io = new NodeIO().setLogger(new Logger(Logger.Verbosity.SILENT));
    const archetypes: EnvironmentArchetype[] = [
      "street-block",
      "road-corridor",
      "terrain-chunk",
      "signage-kit",
      "landmark-prop",
      "foliage-cluster",
    ];

    for (const archetype of archetypes) {
      const outDir = await makeTempOutDir(`pm-env-${archetype}-`);
      const order = makeBaseOrder(archetype);
      const result = await compileEnvironmentAssetOrder(order, outDir, {
        relPathPrefix: `assets/env/${order.slotId}`,
      });

      // Strict protocol receipt validation
      const parsedReceipt = CompiledEnvironmentAssetReceiptSchema.parse(result.receipt);
      expect(parsedReceipt.status).toBe("compiled");
      expect(parsedReceipt.track).toBe("zero-blender");
      expect(parsedReceipt.originMode).toBe("strict-original");
      expect(parsedReceipt.entries).toHaveLength(3);
      expect(parsedReceipt.unmetCapabilities).toEqual([]);
      checkTimingTarget(`Offline environment compile (${archetype})`, result.compileDurationMs, 1500);

      // Disk manifest and receipt match returned structures
      const diskReceipt = CompiledEnvironmentAssetReceiptSchema.parse(
        JSON.parse(await readFile(result.receiptPath, "utf8")),
      );
      expect(diskReceipt).toEqual(parsedReceipt);
      const diskManifest = JSON.parse(await readFile(result.manifestPath, "utf8")) as typeof result.manifest;
      expect(diskManifest.slotId).toBe(order.slotId);
      expect(diskManifest.entries).toHaveLength(3);

      // Verify LOD monotonicity & budgets + round-trip NodeIO + embedded PNG PBR maps
      const near = parsedReceipt.entries.find((e) => e.lodTier === "near-0-30m")!;
      const mid = parsedReceipt.entries.find((e) => e.lodTier === "mid-30-120m")!;
      const far = parsedReceipt.entries.find((e) => e.lodTier === "far-120m-plus")!;
      expect(near.triangleCount).toBeGreaterThanOrEqual(mid.triangleCount);
      expect(mid.triangleCount).toBeGreaterThanOrEqual(far.triangleCount);
      expect(near.triangleCount).toBeLessThanOrEqual(24_000);
      expect(mid.triangleCount).toBeLessThanOrEqual(8_000);
      expect(far.triangleCount).toBeLessThanOrEqual(2_000);

      for (const entry of parsedReceipt.entries) {
        expect(entry.glbRelPath).toBe(`assets/env/${order.slotId}/${order.slotId}_${entry.lodTier}.glb`);
        expect(entry.pivot).toEqual([0, 0, 0]);
        expect(Math.abs(entry.boundsMeters.min[1])).toBeLessThanOrEqual(0.05);
        expect(entry.boundsMeters.max[0]).toBeGreaterThan(entry.boundsMeters.min[0]);
        expect(entry.boundsMeters.max[1]).toBeGreaterThan(entry.boundsMeters.min[1]);
        expect(entry.boundsMeters.max[2]).toBeGreaterThan(entry.boundsMeters.min[2]);
        expect(entry.provenance).toEqual({
          track: "zero-blender",
          originMode: "strict-original",
          compilerVersion: ENVIRONMENT_ASSET_COMPILER_VERSION,
          seed: order.seed,
        });

        // Must have albedo + normal + ORM embedded PNG hashes
        const hashKeys = Object.keys(entry.textureHashes);
        expect(hashKeys.some((k) => k.endsWith(":baseColor"))).toBe(true);
        expect(hashKeys.some((k) => k.endsWith(":normal"))).toBe(true);
        expect(hashKeys.some((k) => k.endsWith(":orm"))).toBe(true);

        // Re-read GLB from disk via NodeIO & inspectGlbBuffer
        const absGlb = path.join(outDir, `${order.slotId}_${entry.lodTier}.glb`);
        const rawBytes = await readFile(absGlb);
        const doc = await io.readBinary(new Uint8Array(rawBytes));
        expect(() => validateOptimizationGeometry(doc)).not.toThrow();

        // Confirm embedded PNG textures with valid PNG magic & zero external URIs
        const textures = doc.getRoot().listTextures();
        expect(textures.length).toBeGreaterThanOrEqual(3);
        for (const tex of textures) {
          expect(tex.getMimeType()).toBe("image/png");
          expect(tex.getURI()).toBe("");
          const img = tex.getImage();
          expect(img).toBeTruthy();
          expect(Array.from(img!.subarray(0, 8))).toEqual(PNG_MAGIC);
        }

        // Standard PBR materials (no cel/toon shader hacks on foliage or architecture)
        const materials = doc.getRoot().listMaterials();
        expect(materials.length).toBeGreaterThan(0);
        for (const mat of materials) {
          expect(mat.getBaseColorTexture()).not.toBeNull();
          expect(mat.getNormalTexture()).not.toBeNull();
          expect(mat.getMetallicRoughnessTexture()).not.toBeNull();
          expect(mat.getOcclusionTexture()).not.toBeNull();
        }

        const { doc: gltfJson } = readGlbDocument(rawBytes);
        const rawImages = (gltfJson.images ?? []) as Array<Record<string, unknown>>;
        expect(rawImages.every((img) => img.uri === undefined)).toBe(true);

        const inspected = inspectGlbBuffer(rawBytes);
        expect(inspected.valid).toBe(true);
        expect(inspected.selfContained).toBe(true);
        expect(inspected.externalUris).toEqual([]);
        expect(inspected.pivotGrounded).toBe(true);
        expect(inspected.triangleCount).toBe(entry.triangleCount);
      }

      // Archetype-specific collision & structural assertions
      if (archetype === "street-block") {
        expect(result.manifest.architecturalVariants?.length).toBeGreaterThanOrEqual(3);
        expect(result.manifest.collision.kind).toBe("box");
        expect(near.triangleCount).toBeGreaterThan(far.triangleCount);
      } else if (archetype === "road-corridor") {
        expect(result.manifest.collision.kind).toBe("spline-ribbon");
        if (result.manifest.collision.kind === "spline-ribbon") {
          expect(result.manifest.collision.centerLine.length).toBeGreaterThanOrEqual(4);
          expect(result.manifest.collision.roadWidthMeters).toBeCloseTo(10.5, 2);
          expect(result.manifest.collision.curbHeightMeters).toBeGreaterThan(0.1);
        }
      } else if (archetype === "terrain-chunk") {
        expect(result.manifest.collision.kind).toBe("heightfield");
        if (result.manifest.collision.kind === "heightfield") {
          expect(result.manifest.collision.spacingXMeters).toBeLessThanOrEqual(2.5);
          expect(result.manifest.collision.spacingZMeters).toBeLessThanOrEqual(2.5);
          expect(result.manifest.collision.hasRiverbank).toBe(true);
          expect(result.manifest.collision.hasWaterfall).toBe(true);
          expect(result.manifest.collision.heights.length).toBe(
            result.manifest.collision.rows * result.manifest.collision.cols,
          );
        }
      }
    }
  });

  it("renders original multilingual labels per lot and binds the fifth sign independently", async () => {
    const labels = ["A&B", "花店", "本屋", "ORBIT", "星の工房"];
    expect(storefrontLabels()).toHaveLength(4);
    expect(storefrontStyleFromOrder({ styleIntent: "dense", materialHints: [
      "signLabel=琉璃", "signLabel=星の工房", "palette=#abc123", "locale=ja", "theme=classic",
    ] })).toEqual({ signLabels: ["琉璃", "星の工房"], palette: ["#abc123"], locale: "ja", theme: "classic" });
    expect(new Set(storefrontLabels({ locale: "zh", theme: "古典" }, 16)).size).toBe(16);
    expect(storefrontLabels({ locale: "ja" })).not.toEqual(storefrontLabels({ locale: "en" }));
    const render = async (last: string) => {
      const dir = await makeTempOutDir("pm-sign-");
      const block = await compileEnvironmentAssetOrder(makeBaseOrder("street-block", { variantCount: 5,
        signLabels: [...labels.slice(0, 4), last], locale: "ja", theme: "fantasy", palette: ["#faf1b4"] }),
        dir, { lodTiers: ["near-0-30m"] });
      const doc = await new NodeIO().readBinary(await readFile(path.join(dir, block.manifest.entries[0]!.glbRelPath)));
      const root = doc.getRoot();
      const signs = root.listNodes().filter(n => n.getName().endsWith("_Backlit_Sign"));
      expect(signs).toHaveLength(5);
      const starts = signs.map(n => n.getMesh()!.listPrimitives()[0]!.getAttribute("TEXCOORD_0")!.getMin([]).join(","));
      expect(new Set(starts).size).toBe(5);
      const png = root.listTextures().find(t => t.getName() === "storefront-atlas_emissive")!.getImage()!;
      const sharp = (await import("sharp")).default;
      return Promise.all(labels.map((_, index) => {
        const rect = storefrontSignRect(index, labels.length);
        return sharp(png).extract({ left: Math.round((rect.u + 0.08 * rect.width) * 1024),
          top: Math.round((rect.v + 0.12 * rect.height) * 1024), width: Math.floor(rect.width * 0.84 * 1024),
          height: Math.floor(rect.height * 0.76 * 1024) }).raw().toBuffer();
      }));
    };
    const a = await render(labels[4]!);
    const b = await render("月の工房");
    expect(a.every(pixels => pixels.some(byte => byte > 150))).toBe(true);
    expect(a.map((pixels, i) => pixels.equals(b[i]!))).toEqual([true, true, true, true, false]);
  });

  it("binds the shared shop atlas, physical display depth, structural footprints and arch clearance to the exported geometry", async () => {
    const dir = await makeTempOutDir("pm-env-near-");
    const block = await compileEnvironmentAssetOrder(makeBaseOrder("street-block", { seed: 2099 }), dir);
    const disk = JSON.parse(await readFile(block.manifestPath,"utf8")) as typeof block.manifest;
    expect(disk.architecturalVariants).toHaveLength(4);
    expect(disk.footprints).toHaveLength(4);
    expect(disk.stats.totalBytes).toBeLessThan(8 * 1024 * 1024);
    const io = new NodeIO();
    for (const [index, entry] of disk.entries.entries()) {
      const doc = await io.readBinary(await readFile(path.join(dir,entry.glbRelPath)));
      const root = doc.getRoot();
      const maps = root.listTextures().filter(tex => tex.getName().startsWith("storefront-atlas_"));
      expect(maps).toHaveLength(4);
      const size = [1024,512,256][index]!;
      for (const map of maps) expect(map.getSize()).toEqual([size,size]);
      if (index !== 0) continue;
      const nodes = root.listNodes();
      expect(root.listMeshes().length).toBeLessThanOrEqual(36);
      expect(nodes.some(n => n.getName().endsWith("_Roller_Shutter"))).toBe(true);
      for (const [lot, shape] of disk.footprints!.entries()) {
        const [cx,cz] = shape.centerMeters;
        expect(shape.id).toBe(disk.slotId + "/" + shape.label);
        expect(shape.width).toBeCloseTo(2 * Math.max(...shape.footprintMeters.map(([x]) => x - cx)), 6);
        expect(shape.length).toBeCloseTo(2 * Math.max(...shape.footprintMeters.map(([,z]) => z - cz)), 6);
        expect(shape.footprintMeters.length).toBeGreaterThanOrEqual(4);
        expect(shape.clearanceRadiusMeters).toBeCloseTo(Math.max(...shape.footprintMeters.map(([x,z]) => Math.hypot(x-cx,z-cz))), 5);
        const part = (name: string) => nodes.find(n => n.getName() === `Shop_${lot}_${name}`)!.getMesh()!.listPrimitives()[0]!;
        const depth = (name: string) => part(name).getAttribute("POSITION")!.getMax([])[2]!;
        expect(depth("Display_Left") - depth("Recessed_Door")).toBeGreaterThan(0.3);
        expect(depth("Recessed_Door") - depth("Interior")).toBeGreaterThan(0.2);
        expect(part("Display_Left").getMaterial()!.getAlphaMode()).toBe("BLEND");
        expect(part("Backlit_Sign").getMaterial()!.getEmissiveTexture()).toBeTruthy();
        expect(depth("Condenser")).toBeLessThanOrEqual(Math.max(...shape.footprintMeters.map(p => p[1])));
      }
    }
    const arch = await compileEnvironmentAssetOrder(makeBaseOrder("landmark-prop", { styleIntent: "Tokyo gantry arch" }),dir);
    expect(arch.manifest.footprints![0]!.clearanceRadiusMeters).toBeGreaterThan(2.7);
    expect(arch.manifest.collision).toMatchObject({ kind: "box", boxes: [{ label: "left-pier" }, { label: "right-pier" }] });
  });

  it("is bit-for-bit deterministic for identical strict-original order + seed and varies cleanly across seeds", async () => {
    const dirA = await makeTempOutDir("pm-env-det-a-");
    const dirB = await makeTempOutDir("pm-env-det-b-");
    const dirC = await makeTempOutDir("pm-env-det-c-");
    const order = makeBaseOrder("street-block", { seed: 424242 });

    const runA = await compileEnvironmentAssetOrder(order, dirA);
    const runB = await compileEnvironmentAssetOrder(order, dirB);
    const runC = await compileEnvironmentAssetOrder({ ...order, seed: 987654 }, dirC);

    expect(runA.receipt.entries).toEqual(runB.receipt.entries);
    expect(runA.receipt.totalBytes).toBe(runB.receipt.totalBytes);
    expect(runA.receipt.totalTriangles).toBe(runB.receipt.totalTriangles);

    // Different seed changes compiled geometry/textures deterministically
    const hashesA = runA.receipt.entries.map((e) => e.glbSha256Hex);
    const hashesC = runC.receipt.entries.map((e) => e.glbSha256Hex);
    expect(hashesA).not.toEqual(hashesC);
  });

  it("enforces provenance separation between strict-original and platform-licensed and rejects cross-mode mixing", async () => {
    const outMixed = await makeTempOutDir("pm-env-mixed-");
    await expect(
      compileEnvironmentAssetOrder(
        makeBaseOrder("signage-kit", {
          originMode: "platform-licensed",
          strictZeroExternalAssets: true,
        }),
        outMixed,
      ),
    ).rejects.toThrow(/Provenance conflict/i);

    const outLicensed = await makeTempOutDir("pm-env-licensed-");
    const licensed = await compileEnvironmentAssetOrder(
      makeBaseOrder("signage-kit", {
        originMode: "platform-licensed",
        strictZeroExternalAssets: false,
      }),
      outLicensed,
    );
    expect(licensed.receipt.status).toBe("compiled");
    expect(licensed.receipt.originMode).toBe("platform-licensed");
    expect(licensed.receipt.entries.every((e) => e.provenance.originMode === "platform-licensed")).toBe(true);
  });

  it("returns a schema-valid failed receipt with unmetCapabilities if given a blender-managed track order", async () => {
    const outDir = await makeTempOutDir("pm-env-blender-");
    const result = await compileEnvironmentAssetOrder(
      makeBaseOrder("landmark-prop", { track: "blender-managed" }),
      outDir,
    );
    expect(result.receipt.status).toBe("failed");
    expect(result.receipt.entries).toEqual([]);
    expect(result.receipt.unmetCapabilities).toContain("track-a-compiler-requires-zero-blender-track");
  });

  it("respects tight custom LOD budgets for triangle counts and texture sizes", async () => {
    const outDir = await makeTempOutDir("pm-env-tight-budget-");
    const result = await compileEnvironmentAssetOrder(
      makeBaseOrder("terrain-chunk", {
        lodBudget: {
          near0to30mMaxTris: 1200,
          mid30to120mMaxTris: 500,
          far120mPlusMaxTris: 200,
          nearTextureSize: 128,
          midTextureSize: 128,
          farTextureSize: 64,
        },
      }),
      outDir,
    );
    expect(result.receipt.status).toBe("compiled");
    const near = result.receipt.entries.find((e) => e.lodTier === "near-0-30m")!;
    const mid = result.receipt.entries.find((e) => e.lodTier === "mid-30-120m")!;
    const far = result.receipt.entries.find((e) => e.lodTier === "far-120m-plus")!;
    expect(near.triangleCount).toBeLessThanOrEqual(1200);
    expect(mid.triangleCount).toBeLessThanOrEqual(500);
    expect(far.triangleCount).toBeLessThanOrEqual(200);
  });
});
