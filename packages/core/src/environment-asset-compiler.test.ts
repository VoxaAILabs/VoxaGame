import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NodeIO, Logger } from "@gltf-transform/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertTimingTarget } from "../../../.github/scripts/test-timing.mjs";
import {
  CompiledEnvironmentAssetReceiptSchema,
  type EnvironmentArchetype,
  type EnvironmentAssetOrder,
} from "@pressmake/protocol";
import {
  ENVIRONMENT_ASSET_COMPILER_VERSION,
  compileEnvironmentAssetOrder,
  resolveEnvironmentStylePalette,
  synthesizeProceduralPbrTextures,
} from "./environment-asset-compiler.js";
import * as storefront from "./storefront-atlas.js";
import { storefrontAtlasLayout, storefrontLabels, storefrontStyleFromOrder, type StorefrontTile } from "./storefront-atlas.js";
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

function faceUvs({ left, right, top, bottom }: StorefrontTile, size: number) {
  const l = (left + 0.5) / size, r = (right - 0.5) / size;
  const t = (top + 0.5) / size, b = (bottom - 0.5) / size;
  return [l, b, r, b, r, t, l, t];
}

async function checkGutters(png: Uint8Array, size: number, tiles: StorefrontTile[], name: string) {
  const sharp = (await import("sharp")).default;
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  expect(info).toMatchObject({ width: size, height: size, channels: 3 });
  const rgb = (x: number, y: number) => data.readUIntBE((y * size + x) * 3, 3);
  // Independently clamp each destination, including every layer of all four corners.
  for (const { left, right, top, bottom, gutter } of tiles) {
    for (let y = top - gutter; y < bottom + gutter; y++) {
      for (let x = left - gutter; x < right + gutter; x++) {
        if (x >= left && x < right && y >= top && y < bottom) continue;
        const src = rgb(Math.max(left, Math.min(right - 1, x)), Math.max(top, Math.min(bottom - 1, y)));
        if (rgb(x, y) !== src) expect(rgb(x, y), `${name} gutter at ${x},${y}`).toBe(src);
      }
    }
  }
  return rgb;
}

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
      assertTimingTarget({
        label: `Offline environment compile (${archetype})`,
        actualMs: result.compileDurationMs,
        thresholdMs: 1500,
      });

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

  it("clamps height gradients inside each sign before extending the normalized RGB and other PBR channels", async () => {
    const size = 256;
    const { tiles, signs } = storefrontAtlasLayout(size, 4);
    const { left, right, top, bottom, gutter } = signs[2]!;
    const x = right - 1, y = bottom - 1;
    expect(gutter).toBeGreaterThan(1);
    // Vary every neighbour and unpainted texel while keeping a red sign and
    // a known two-axis slope at its bottom-right corner identical.
    const painter = vi.spyOn(storefront, "paintStorefrontContent");
    try {
      for (const outside of [0, 1]) {
        painter.mockImplementationOnce(async (_, _seed, _palette, base, orm, emission, height) => {
          height.fill(outside);
          for (let j = top; j < bottom; j++) {
            for (let i = left; i < right; i++) {
              const p = j * size + i;
              height[p] = 0.5;
              base.set([230, 9, 12], p * 3);
              orm.set([211, 64, 32], p * 3);
              emission.set([255, 0, 0], p * 3);
            }
          }
          height[y * size + x - 1] = 0.25;
          height[(y - 1) * size + x] = 0.75;
          return tiles;
        });
        const maps = await synthesizeProceduralPbrTextures("storefront-atlas", size, 1, resolveEnvironmentStylePalette("night"));
        const normal = await checkGutters(maps.normalPng, size, tiles, "normal");
        for (const [i, j] of [[left, top], [x, top], [left, y], [x, top + 3], [left + 3, y]] as const) {
          expect(normal(i, j)).toBe(0x8080ff);
        }
        // normalize(-0.25 * 2.6, 0.25 * 2.6, 1) packed to [66, 189, 221].
        expect(normal(x, y)).toBe(0x42bddd);
        expect(normal(x + gutter, y + gutter)).toBe(0x42bddd);
        for (const [name, png, expected] of [
          ["albedo", maps.baseColorPng, 0xe6090c], ["orm", maps.ormPng, 0xd34020], ["emissive", maps.emissivePng!, 0xff0000],
        ] as const) {
          const rgb = await checkGutters(png, size, tiles, name);
          expect(rgb(x + gutter, y + gutter)).toBe(expected);
          expect(rgb(x + gutter + 1, y)).toBe(0);
          expect(rgb(x, y + gutter + 1)).toBe(0);
        }
      }
    } finally {
      painter.mockRestore();
    }
  });

  it("partitions uneven rows and keeps glyph pixels even at the smallest 16-sign resolutions", async () => {
    for (const [size, count] of [[127, 5], [64, 16], [32, 16]] as const) {
      const { signs, tiles } = storefrontAtlasLayout(size, count);
      const coverage = new Uint8Array(size * size);
      for (const { left, top, right, bottom, gutter } of tiles) {
        expect([left, top, right, bottom, gutter].every(Number.isInteger)).toBe(true);
        expect(Math.min(right - left, bottom - top)).toBeGreaterThanOrEqual(2);
        expect(gutter).toBeGreaterThanOrEqual(size === 32 ? 0 : 1);
        for (let y = top - gutter; y < bottom + gutter; y++) {
          for (let x = left - gutter; x < right + gutter; x++) coverage[y * size + x]!++;
        }
      }
      expect(coverage.every(n => n === 1)).toBe(true);
      const height = new Float32Array(size * size);
      const rgb = () => new Uint8Array(size * size * 3);
      await storefront.paintStorefrontAtlas(size, 1, resolveEnvironmentStylePalette("night"), rgb(), rgb(), rgb(), height,
        { signLabels: Array.from("ABCDEFGHIJKLMNOP").slice(0, count) }, count);
      expect(signs).toHaveLength(count);
      for (const { left, right, top, bottom } of signs) {
        const rows = Array.from({ length: bottom - top }, (_, i) => height.subarray((top+i)*size + left, (top+i)*size + right));
        expect(rows.some(row => row.some(h => h > 0.53))).toBe(true);
      }
      expect(height.every(h => h > 0)).toBe(true);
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
      const layout = storefrontAtlasLayout(1024, labels.length);
      for (const [lot, node] of signs.entries()) {
        const uv = node.getMesh()!.listPrimitives()[0]!.getAttribute("TEXCOORD_0")!.getArray()!;
        expect(Array.from(uv)).toEqual(faceUvs(layout.signs[lot]!, 1024));
      }
      const png = root.listTextures().find(t => t.getName() === "storefront-atlas_emissive")!.getImage()!;
      const sharp = (await import("sharp")).default;
      return Promise.all(labels.map((_, index) => {
        const { left, right, top, bottom } = layout.signs[index]!;
        const width = right - left, height = bottom - top;
        return sharp(png).extract({ left: left + Math.round(0.08 * width),
          top: top + Math.round(0.12 * height), width: Math.floor(width * 0.84),
          height: Math.floor(height * 0.76) }).raw().toBuffer();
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
    expect(disk.collision.kind).toBe("box");
    expect(disk.entries.map(e => e.lodTier)).toEqual(["near-0-30m", "mid-30-120m", "far-120m-plus"]);
    expect(disk.stats.totalBytes).toBeLessThan(8 * 1024 * 1024);
    const io = new NodeIO();
    for (const [index, entry] of disk.entries.entries()) {
      const doc = await io.readBinary(await readFile(path.join(dir,entry.glbRelPath)));
      const root = doc.getRoot();
      expect(root.getAsset().extras).toMatchObject({
        pressmakeEnvironment: { slotId: disk.slotId, lodTier: entry.lodTier, colliderKind: "box" },
      });
      const maps = root.listTextures().filter(tex => tex.getName().startsWith("storefront-atlas_"));
      expect(maps).toHaveLength(4);
      const size = [1024,512,256][index]!;
      const { tiles, signs, surface } = storefrontAtlasLayout(size, 4);
      const glass = surface(13);
      for (const map of maps) {
        expect(map.getSize()).toEqual([size,size]);
        const rgb = await checkGutters(map.getImage()!, size, tiles, map.getName());
        const glassCorner = rgb(glass.left - glass.gutter, glass.top - glass.gutter);
        expect(glassCorner).toBe({
          "storefront-atlas_albedo": 0x344959, "storefront-atlas_normal": 0x8080ff,
          "storefront-atlas_orm": 0xf21b2a, "storefront-atlas_emissive": 0,
        }[map.getName()]);
      }
      const nodes = root.listNodes();
      const shops = nodes.filter(n => n.getName().startsWith("Shop_"));
      expect(shops.filter(n => n.getName().endsWith("_Interior"))).toHaveLength(4);
      expect(shops.filter(n => n.getName().endsWith("_Backlit_Sign"))).toHaveLength(index === 2 ? 0 : 4);
      if (index === 2) expect(shops).toHaveLength(4);
      for (const node of shops) {
        const [, lot, name] = /^Shop_(\d+)_(.+)$/.exec(node.getName())!;
        const prim = node.getMesh()!.listPrimitives()[0]!;
        const uv = Array.from<number>(prim.getAttribute("TEXCOORD_0")!.getArray()!);
        const material = prim.getMaterial()!;
        const isGlass = name!.startsWith("Display_") || name === "Recessed_Door";
        expect(material.getName()).toBe(isGlass ? "Shop_Glass" : "storefront-atlas");
        expect(material.getAlphaMode()).toBe(isGlass ? "BLEND" : "OPAQUE");
        expect(material.getBaseColorFactor()[3]).toBe(isGlass ? 0.22 : 1);
        if (name === "Frame") {
          const trim = [10, 11, 14, 15].map(surface);
          for (let i = 0; i < uv.length; i += 8) {
            const quad = uv.slice(i, i + 8);
            expect(trim.some(({ uv: { u0, u1, v0, v1 } }) =>
              quad.every((n, j) => j % 2 ? n >= v0 && n <= v1 : n >= u0 && n <= u1))).toBe(true);
          }
        } else if (name === "Interior") {
          expect([4, 5, 6, 7].map(cell => faceUvs(surface(cell), size))).toContainEqual(uv);
        } else {
          const tile = name === "Backlit_Sign" ? signs[Number(lot)]! : isGlass ? glass
            : surface(name === "Roller_Shutter" ? 8 : 12);
          expect(uv).toEqual(faceUvs(tile, size));
        }
      }
      if (index !== 0) continue;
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
