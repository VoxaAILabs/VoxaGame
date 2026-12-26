import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaJobCollectionOptionsSchema, type MediaJobCollectionOptions } from "@pressmake/protocol";
import {
  ACTOR_ROLE_BUDGETS,
  buildMinimalValidGlb,
  createRestrictedWorkspaceOps,
  inspectGlbBufferAsync,
  resolveActorPipelineBudget,
} from "@pressmake/core";
import {
  DEFAULT_OPERATION_REGISTRY,
  executeUnifiedHostTool,
  type UnifiedHostGenerateModel3dArgs,
  type UnifiedHostToolContext,
} from "./index.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})));
});

async function makeWorkspace(): Promise<{ ws: string; ctx: UnifiedHostToolContext }> {
  const ws = await mkdtemp(path.join(os.tmpdir(), "pm-hero-3d-budget-"));
  tempDirs.push(ws);
  await mkdir(path.join(ws, "src"), { recursive: true });
  await mkdir(path.join(ws, "art-source"), { recursive: true });
  await mkdir(path.join(ws, "assets", "models"), { recursive: true });
  await writeFile(path.join(ws, "src/assets.manifest.json"), JSON.stringify({ schemaVersion: 1, slots: [] }, null, 2));
  const ops = createRestrictedWorkspaceOps(ws);
  const ctx: UnifiedHostToolContext = {
    workspaceDir: ws,
    ops,
    mode: "execute",
    engineId: "three-3d",
    toolSurface: "unified",
  };
  return { ws, ctx };
}

describe("Hero 3D 100k / Standard 50k budget fidelity (root-cause regression for 100k->18k decimation)", () => {
  it("resolves articulated-vehicle to 100,000-triangle hero tier even when prompts mention road/city/track, while keeping traffic/props at 50,000", () => {
    const heroJdm = resolveActorPipelineBudget({
      profile: "articulated-vehicle",
      outputPath: "assets/models/kuro_gt.glb",
      prompt: "Photorealistic Japanese cyberpunk JDM GT coupe driving on a wet neon city road and mountain track",
    });
    expect(ACTOR_ROLE_BUDGETS.hero.maxBytes).toBe(24 * 1024 * 1024);
    expect(heroJdm).toMatchObject({
      role: "vehicle_prop",
      budgetTier: "hero",
      assetTier: "hero",
      maxTriangles: 100_000,
      maxTextureDimension: 2048,
      maxBytes: ACTOR_ROLE_BUDGETS.hero.maxBytes,
    });

    const trafficCar = resolveActorPipelineBudget({
      profile: "articulated-vehicle",
      outputPath: "assets/models/traffic_sedan.glb",
      prompt: "Parked traffic sedan along wet road",
    });
    expect(trafficCar).toMatchObject({
      role: "vehicle_prop",
      budgetTier: "vehicle_prop",
      assetTier: "standard",
      maxTriangles: 50_000,
    });

    const explicitStandardVehicle = resolveActorPipelineBudget({
      profile: "articulated-vehicle",
      assetTier: "standard",
      outputPath: "assets/models/kuro_gt.glb",
    });
    expect(explicitStandardVehicle).toMatchObject({
      assetTier: "standard",
      maxTriangles: 50_000,
    });

    const standardEnvProp = resolveActorPipelineBudget({
      role: "environment_prop",
      outputPath: "assets/models/cyber_dragon.glb",
    });
    expect(standardEnvProp).toMatchObject({
      role: "environment_prop",
      budgetTier: "environment_prop",
      assetTier: "standard",
      maxTriangles: 50_000,
    });
  });

  it("exposes assetTier and budgetTier across generate_3d_model, resume_media, and process_3d_actor schemas without decimation-biased defaults", () => {
    const genSpec = DEFAULT_OPERATION_REGISTRY.get("asset.generate_3d_model")!;
    const resumeSpec = DEFAULT_OPERATION_REGISTRY.get("asset.resume_media")!;
    const procSpec = DEFAULT_OPERATION_REGISTRY.get("asset.process_3d_actor")!;

    expect(genSpec.inputSchema.properties.assetTier).toBeDefined();
    expect(genSpec.inputSchema.properties.budgetTier).toBeDefined();
    expect(resumeSpec.inputSchema.properties.assetTier).toBeDefined();
    expect(resumeSpec.inputSchema.properties.budgetTier).toBeDefined();
    expect(procSpec.inputSchema.properties.assetTier).toBeDefined();
    expect(procSpec.inputSchema.properties.budgetTier).toBeDefined();
    expect(procSpec.inputSchema.properties.draco).toBeDefined();
    expect(procSpec.inputSchema.properties.detachWheels).toBeDefined();

    // Schema docs explicitly guide full-fidelity preservation rather than blind decimation
    expect(procSpec.description).toContain("100k hero");
    expect(procSpec.description).toContain("50k standard");
    expect(String(procSpec.inputSchema.properties.maxTriangles?.description ?? "")).toContain("Omit to preserve full tier fidelity");
  });

  it.each([false, true])("keeps the chosen role limits through background collection (custom texture cap: %s)", async custom => {
    const { ctx } = await makeWorkspace();
    const operationId = "collect-windup";
    const outputPath = "art-source/windup.glb";
    const bytes = buildMinimalValidGlb({ triangles: 200 });
    let saved: MediaJobCollectionOptions | undefined;
    ctx.callbacks = {
      generateModel3d: async args => {
        saved = MediaJobCollectionOptionsSchema.parse(args.collectionOptions);
        return { outcome: "pending", provider: "fixture", model: "fixture", providerJobId: "task" };
      },
      resumeMediaOperation: async () => ({
        kind: "model3d", operationId, collectionOptions: saved!,
        result: { outcome: "completed", operationId, provider: "fixture", model: "fixture", mediaType: "model/gltf-binary", bytes },
      }),
    };
    const submit = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model", operationId, outputPath, prompt: "Wind-up beetle", budgetTier: "creature_actor",
      ...(custom ? { maxTextureDimension: 512 } : {}),
    });
    expect(submit.ok, submit.text).toBe(true);
    const resume = await executeUnifiedHostTool(ctx, "pressmake_asset", { action: "resume_media", kind: "model3d", operationId, outputPath });
    expect(resume.ok, resume.text).toBe(true);
    expect(resume.details?.readiness).toMatchObject({ budget: { bytes: ACTOR_ROLE_BUDGETS.creature_actor.maxBytes,
      maxTextureDimension: custom ? 512 : ACTOR_ROLE_BUDGETS.creature_actor.maxTextureDimension } });
  });

  it("preserves >18k hero GLB geometry without mis-decimating through generate_3d_model -> resume_media -> process_3d_actor", async () => {
    const { ws, ctx } = await makeWorkspace();
    // 24,000-triangle raw master (>18k legacy cap, well under 100k hero budget)
    const rawMasterGlb = buildMinimalValidGlb({ triangles: 24_000 });
    const rawReport = await inspectGlbBufferAsync(rawMasterGlb);
    expect(rawReport.triangleCount).toBe(24_000);

    const capturedGenerateCalls: UnifiedHostGenerateModel3dArgs[] = [];
    ctx.callbacks = {
      generateModel3d: vi.fn(async (args) => {
        capturedGenerateCalls.push(args);
        return {
          outcome: "completed" as const,
          operationId: args.operationId,
          provider: "voxa3d",
          model: "textured",
          mediaType: "model/gltf-binary" as const,
          bytes: rawMasterGlb,
        };
      }),
      resumeMediaOperation: vi.fn(async () => ({
        kind: "model3d" as const,
        operationId: "op-hero-car",
        collectionOptions: {
          outputPath: "art-source/hero-supercar-raw.glb",
          assetProfile: "articulated-vehicle" as const,
          assetTier: "hero" as const,
          assetUsage: "source" as const,
          requestedPolycount: 100_000,
        },
        result: {
          outcome: "completed" as const,
          operationId: "op-hero-car",
          provider: "voxa3d",
          model: "textured",
          mediaType: "model/gltf-binary" as const,
          bytes: rawMasterGlb,
        },
      })),
    };

    // 1. generate_3d_model with assetProfile: "articulated-vehicle" + assetTier: "hero" (schema-valid!)
    const genRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "generate_3d_model",
      prompt: "Photorealistic Japanese JDM coupe on wet neon city road",
      outputPath: "art-source/hero-supercar-raw.glb",
      assetProfile: "articulated-vehicle",
      assetTier: "hero",
      budgetTier: "hero",
      assetUsage: "source",
      operationId: "op-hero-car",
    });
    expect(genRes.ok, genRes.text).toBe(true);
    expect(capturedGenerateCalls).toHaveLength(1);
    expect(capturedGenerateCalls[0]!.targetPolycount).toBe(100_000);
    expect(capturedGenerateCalls[0]!.assetTier).toBe("hero");

    // 2. resume_media with assetTier/budgetTier preserves 100k budget
    const resumeRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "resume_media",
      kind: "model3d",
      operationId: "op-hero-car",
      outputPath: "art-source/hero-supercar-resumed.glb",
      assetUsage: "source",
      assetTier: "hero",
      budgetTier: "hero",
    });
    expect(resumeRes.ok, resumeRes.text).toBe(true);
    const resumeDetails = resumeRes.details as { readiness?: { budget?: { triangles?: number } } };
    expect(resumeDetails.readiness?.budget?.triangles).toBe(100_000);

    // 3. process_3d_actor with role="vehicle_prop" + budgetTier="hero" (no maxTriangles override)
    //    MUST preserve all 24,000 triangles untouched (never decimated down to ~18,000!)
    const procRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "process_3d_actor",
      inputPath: "art-source/hero-supercar-raw.glb",
      outputPath: "assets/models/hero-supercar.glb",
      role: "vehicle_prop",
      budgetTier: "hero",
      assetTier: "hero",
      targetHeightMeters: 1.25,
      detachWheels: false,
    });
    expect(procRes.ok, procRes.text).toBe(true);
    const procDetails = procRes.details as {
      metrics?: { budgetTier?: string; assetTier?: string; inputTriangles?: number; outputTriangles?: number };
    };
    expect(procDetails.metrics?.budgetTier).toBe("hero");
    expect(procDetails.metrics?.assetTier).toBe("hero");
    expect(procDetails.metrics?.inputTriangles).toBe(24_000);
    expect(procDetails.metrics?.outputTriangles).toBe(24_000);

    // 4. Standard asset (environment_prop, 24k <= 50k standard budget) also preserves all 24,000 triangles!
    const dragonRes = await executeUnifiedHostTool(ctx, "pressmake_asset", {
      action: "process_3d_actor",
      inputPath: "art-source/hero-supercar-raw.glb",
      outputPath: "assets/models/cyber-dragon.glb",
      role: "environment_prop",
      targetHeightMeters: 12,
    });
    expect(dragonRes.ok, dragonRes.text).toBe(true);
    const dragonDetails = dragonRes.details as {
      metrics?: { budgetTier?: string; outputTriangles?: number };
    };
    expect(dragonDetails.metrics?.budgetTier).toBe("environment_prop");
    expect(dragonDetails.metrics?.outputTriangles).toBe(24_000);

    // Sanity check file exists in workspace
    const finalReport = await inspectGlbBufferAsync(await ctx.ops.readBytes("assets/models/hero-supercar.glb"));
    expect(finalReport.triangleCount).toBe(24_000);
    expect(ws.length).toBeGreaterThan(0);
  });
});
