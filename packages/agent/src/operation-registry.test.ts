import { creatorMediaPolicy } from "@pressmake/protocol";
import { stageCodingSkills } from "./coding-skills.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { executeUnifiedHostTool } from "./host-tools.js";
import { createRestrictedWorkspaceOps, encodePngRgba } from "@pressmake/core";
import {
  AUDIO_PRESETS,
  DEFAULT_BLENDER_WALL_CLOCK_SEC,
  MAX_BLENDER_WALL_CLOCK_SEC,
  GLB_RUNTIME_PROFILES,
  INFLATE_3D_PRESETS,
  MediaOperationKindSchema,
  buildGenerate3dModelToolCallPayload,
  buildInflateImageTo3dToolCallPayload,
  formatAudioOrMediaEnumHint,
  readCreatorMediaLimits,
} from "@pressmake/protocol";
import {
  DEFAULT_OPERATION_REGISTRY,
  HostMcpBridge,
  LEGACY_SURFACE_RETIREMENT_POLICY,
  LEGACY_TO_UNIFIED_TOOL_MAP,
  OperationRegistry,
  QUARANTINED_LEGACY_TOOL_NAMES,
  assertNoNewLegacyDualWrite,
  buildUnifiedHostTools,
  createDefaultOperationRegistry,
  formatUnifiedToolGuidance,
  inspectToolSurfaceResolution,
  isQuarantinedLegacyToolName,
  resolveQuarantinedLegacyAlias,
  validateHostMcpToolArguments,
  type UnifiedHostToolContext,
} from "./index.js";

describe("OperationRegistry & Legacy Compat Quarantine (ADR-006)", () => {
  it("projects sound permissions to discovery, action help, legacy and actual WAV writes", async () => {
    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), "pm-sound-policy-"));
    try {
      const authorize = vi.fn();
      const unexpected = vi.fn(async () => { throw new Error("Unexpected provider request"); });
      const ctx: UnifiedHostToolContext = {
        workspaceDir, ops: createRestrictedWorkspaceOps(workspaceDir), mode: "execute", toolSurface: "unified",
        callbacks: { generateSfx: unexpected, generateMusic: unexpected, generateTts: unexpected, authorizeProceduralAudio: authorize },
      };
      const unified = () => DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(ctx).find(s => s.name === "pressmake_audio");
      const legacy = () => DEFAULT_OPERATION_REGISTRY.buildLegacyToolSpecs(ctx).find(s => s.name === "pressmake_generate_audio");
      const help = () => executeUnifiedHostTool(ctx, "pressmake_context", {
        action: "describe_action", tool: "pressmake_audio", targetAction: "procedural",
      });
      const run = (preset: string, target: string, old = false) => executeUnifiedHostTool(ctx,
        old ? "pressmake_generate_audio" : "pressmake_audio",
        { ...(old ? {} : { action: "procedural" }), preset, outputPath: "assets/" + target + ".wav", durationSec: 0.3 });
      const read = async (target: string) => readFile(path.join(workspaceDir, "assets", target + ".wav"));
      const presets = (spec: ReturnType<typeof unified>) =>
        (spec?.inputSchema.properties as { preset?: { enum: string[] } } | undefined)?.preset?.enum;

      ctx.mediaPolicy = creatorMediaPolicy("no audio, no music, no sound effects");
      expect(unified()).toBeUndefined();
      expect(legacy()).toBeUndefined();
      expect(await help()).toMatchObject({ ok: false });
      expect(formatUnifiedToolGuidance(ctx)).not.toContain("Web Audio");
      for (const old of [false, true]) {
        for (const preset of ["bgm_ambient", "coin"]) {
          expect(await run(preset, "denied", old)).toMatchObject({ ok: false, errorCode: "CREATOR_MEDIA_RESTRICTED" });
        }
      }
      await expect(read("denied")).rejects.toMatchObject({ code: "ENOENT" });
      expect(authorize).not.toHaveBeenCalled();

      ctx.mediaPolicy = creatorMediaPolicy("不要任何音乐音效");
      expect(unified()?.inputSchema.properties).toMatchObject({ action: { enum: ["tts"] } });
      expect(legacy()).toBeUndefined();
      expect(await help()).toMatchObject({ ok: false });
      ctx.mediaPolicy = creatorMediaPolicy("允许本地音效", { prior: ctx.mediaPolicy });
      const effects = AUDIO_PRESETS.filter(p => !p.startsWith("bgm_"));
      expect(presets(unified())).toEqual(effects);
      expect(presets(legacy())).toEqual(effects);
      expect(DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unified()!, "execute", {
        action: "procedural", preset: "bgm_ambient", outputPath: "assets/denied.wav",
      })).toMatch(/Allowed audio presets/);
      expect(JSON.parse((await help()).text).parameters.properties.preset.enum).toEqual(effects);
      expect((await run("coin", "allowed", true)).ok).toBe(true);
      expect((await read("allowed")).toString("ascii", 0, 4)).toBe("RIFF");
      expect((await run("bgm_ambient", "music")).ok).toBe(false);
      ctx.mediaPolicy = creatorMediaPolicy("No music");
      expect(presets(unified())).toEqual(effects);
      expect((await executeUnifiedHostTool(ctx, "pressmake_audio", {
        action: "sfx", preset: "bgm_ambient", outputPath: "assets/sfx.wav", prompt: "click",
      })).ok).toBe(false);

      ctx.mediaPolicy = creatorMediaPolicy("No sound effects");
      expect(presets(unified())).toEqual(["bgm_chiptune", "bgm_ambient"]);
      expect((await run("coin", "denied")).ok).toBe(false);
      expect((await run("bgm_ambient", "music")).ok).toBe(true);
      expect((await read("music")).toString("ascii", 0, 4)).toBe("RIFF");

      ctx.mediaPolicy = creatorMediaPolicy("No external audio");
      expect(presets(unified())).toEqual([...AUDIO_PRESETS]);
      expect((await run("jump", "local")).ok).toBe(true);
      expect(authorize.mock.calls.map(([kind]) => kind)).toEqual(["sfx", "music", "sfx"]);
      authorize.mockImplementationOnce(() => { throw new Error("Explicit approval required"); });
      expect(await run("jump", "blocked")).toMatchObject({ ok: false, text: expect.stringContaining("Explicit approval") });
      await expect(read("blocked")).rejects.toMatchObject({ code: "ENOENT" });
      ctx.mediaPolicy = creatorMediaPolicy("allow local music for slot victory", { prior: creatorMediaPolicy("no audio") });
      expect((await run("bgm_ambient", "defeat")).ok).toBe(false);
      expect((await run("bgm_ambient", "victory")).ok).toBe(true);
      ctx.mediaPolicy = creatorMediaPolicy("No local music");
      ctx.callbacks!.audioProviders = { music: { intentState: "built-in" } };
      expect(await executeUnifiedHostTool(ctx, "pressmake_audio", {
        action: "music", prompt: "title", outputPath: "assets/title.wav",
      })).toMatchObject({ ok: false, errorCode: "CREATOR_MEDIA_RESTRICTED" });
      expect(unexpected).not.toHaveBeenCalled();
    } finally {
      await rm(workspaceDir, { recursive: true, force: true });
    }
  });

  it("limits optional screenshot suppression to play sessions on both surfaces", () => {
    const session = DEFAULT_OPERATION_REGISTRY.get("verify.play_session")!;
    for (const schema of [session.inputSchema, session.legacyInputSchema]) {
      expect(schema?.properties.includeScreenshot).toMatchObject({ type: "boolean", default: true });
    }
    expect(DEFAULT_OPERATION_REGISTRY.get("verify.playtest_candidate")!.inputSchema.properties)
      .not.toHaveProperty("includeScreenshot");
    expect(session.legacyDescription).toContain("includeScreenshot=false");
    expect(session.unifiedActionDoc).toContain("includeScreenshot=false");
  });

  it("enforces sound-only and exact slot denials before dispatch without blocking other slots", async () => {
    const unused = async () => { throw new Error("Unexpected media call"); };
    const ctx: UnifiedHostToolContext = {
      workspaceDir: "/unused", ops: {} as UnifiedHostToolContext["ops"], mode: "execute",
      mediaPolicy: creatorMediaPolicy("音效使用纯程序化合成。No images for slot car. No external models for slot car."),
      callbacks: { generateImage: unused, generateModel3d: unused, generateSfx: unused, resumeMediaOperation: unused },
    };
    const exec = vi.fn(async () => ({ ok: true, text: "{}" }));
    const run = (args: Record<string, unknown>) => DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_asset", args, exec);
    const image = { action: "generate_image", slotId: "cart", prompt: "wood", outputPath: "assets/cart.png" };
    const model = { action: "generate_3d_model", prompt: "wood", outputPath: "assets/cart.glb" };
    for (const args of [{ ...image, slotId: "car" }, { ...image, outputPath: "assets/car.png" },
      { ...model, outputPath: "assets/car.glb" },
      { action: "resume_media", kind: "model3d", operationId: "job", outputPath: "assets/car.glb" }]) {
      expect(await run(args)).toMatchObject({ ok: false, errorCode: "CREATOR_MEDIA_RESTRICTED" });
    }
    expect(await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_audio",
      { action: "sfx", prompt: "bell", outputPath: "assets/bell.wav" }, exec))
      .toMatchObject({ ok: false, errorCode: "CREATOR_MEDIA_RESTRICTED" });
    expect(exec).not.toHaveBeenCalled();
    expect((await run(image)).ok).toBe(true);
    expect((await run(model)).ok).toBe(true);
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("publishes role budgets, managed directories and logical input digests consistently", () => {
    const props = (id: string) => DEFAULT_OPERATION_REGISTRY.get("asset." + id)!.inputSchema.properties;
    const blender = props("run_blender_asset_job");
    expect(blender.inputAssetHashes?.description).toMatch(/logical names in inputs/i);
    expect(blender.inputAssetHashes?.description).not.toContain("relative path");
    expect(blender.lodTargets?.description).toContain("capped by the preceding level");
    for (const properties of [blender, props("compile_environment_asset")]) {
      expect(properties.outputDir?.description).toMatch(/host assigns.*ignores/i);
    }
    expect(blender.wallClockLimitSec?.maximum).toBe(MAX_BLENDER_WALL_CLOCK_SEC);
    expect(blender.wallClockLimitSec?.description).toContain("default " + DEFAULT_BLENDER_WALL_CLOCK_SEC);
    expect(blender.wallClockLimitSec?.description).toContain("outer deadline");
    for (const id of ["inspect_glb", "generate_3d_model", "process_3d_actor", "resume_media"]) {
      const properties = props(id);
      expect(properties.assetTier?.description).toContain("24 MiB");
      expect(properties.budgetTier?.description).toMatch(/hero = .*24 MiB.*vehicle_prop = .*20 MiB.*environment_prop = .*16 MiB/);
      expect(JSON.stringify(properties)).not.toMatch(/12 MiB|8-10 MiB|four independent wheels/);
      if (properties.assetProfile) expect(properties.assetProfile.description).toContain("2/4/6/8");
    }
    const tool = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs({ mode: "execute" }).find(spec => spec.name === "pressmake_asset")!;
    const validate = (args: Record<string, unknown>) => DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(tool, "execute", args);
    const inspect = { action: "inspect_glb", path: "assets/prop.glb", budgetTier: "hero", assetTier: "hero", maxTextureDimension: 512 };
    expect(validate(inspect)).toBeNull();
    expect(validate({ ...inspect, unknownLimit: 5 })).toContain("unknownLimit");
    expect(validate({ ...inspect, assetTier: "standard" })).toContain("Conflicting");
    const job = { action: "run_blender_asset_job", mode: "parametric-library", seed: 42,
      slotId: "sign", recipeId: "street-prop-hero", recipeParams: { spanMeters: 10 } };
    expect(validate({ ...job, params: { variant: "traffic-gantry" } })).toBeNull();
    expect(validate({ ...job, params: { variant: "street-lamp" } })).toContain("/recipeParams");
  });

  it("offers and dispatches generate_image after a later creator grant, keeping 3D and downloads disabled", async () => {
    const prior = creatorMediaPolicy("Build everything from scratch without external assets");
    const mediaPolicy = creatorMediaPolicy("请调用图像生成工具生成海报", { prior });
    const unused = async () => { throw new Error("Unexpected provider call"); };
    const ctx: UnifiedHostToolContext = {
      workspaceDir: "/unused", ops: {} as UnifiedHostToolContext["ops"], mode: "execute",
      mediaPolicy, blockedMediaKinds: readCreatorMediaLimits("", mediaPolicy).blocked,
      callbacks: { generateImage: unused, generateModel3d: unused },
    };
    const spec = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(ctx).find(s => s.name === "pressmake_asset")!;
    const actions = (spec.inputSchema.properties as { action: { enum: string[] } }).action.enum;
    expect(actions).toContain("generate_image");
    expect(actions).not.toContain("generate_3d_model");
    expect(actions).not.toContain("fetch_pbr_material");
    const execute = vi.fn(async () => ({ ok: true, text: "{}" }));
    expect(await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_asset", {
      action: "generate_image", prompt: "poster", outputPath: "assets/title-backdrop.png",
    }, execute)).toMatchObject({ ok: true });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("enforces original media exclusions before unified and legacy operations can run", async () => {
    const blockedMediaKinds = readCreatorMediaLimits("不生图。不要 AI 对手。可以用合法图库，也可以生成音乐。").blocked;
    const unused = async () => { throw new Error("Expected to use the stub executor."); };
    const ctx: UnifiedHostToolContext = {
      workspaceDir: "/unused", ops: {} as UnifiedHostToolContext["ops"], mode: "execute",
      blockedMediaKinds,
      callbacks: { generateImage: unused, generateMusic: unused, resumeMediaOperation: unused },
    };
    const execute = vi.fn(async () => ({ ok: true, text: "{}" }));
    const guidance = formatUnifiedToolGuidance({ ...ctx, toolSurface: "unified" });
    expect(guidance).not.toMatch(/generate_image|generate_ui_skin/);
    expect(guidance).toContain("`pressmake_asset`");
    expect(guidance).toContain("`music`");
    const specs = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(ctx);
    const actions = (name: string) => {
      const schema = specs.find(spec => spec.name === name)!.inputSchema;
      return (schema.properties as { action: { enum: string[] } }).action.enum;
    };
    expect(actions("pressmake_asset")).toContain("library_search");
    expect(actions("pressmake_asset")).not.toContain("generate_image");
    expect(actions("pressmake_asset")).not.toContain("generate_ui_skin");
    expect(actions("pressmake_audio")).toContain("music");
    const image = { prompt: "the plan says to generate this", outputPath: "assets/director/ink.png" };
    for (const [name, args] of [
      ["pressmake_asset", { action: "generate_image", ...image }],
      ["pressmake_generate_image", image],
      ["pressmake_asset", { action: "resume_media", kind: "image", operationId: "old-image-job", outputPath: image.outputPath }],
    ] as const) {
      expect(await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, name, args, execute))
        .toMatchObject({ ok: false, errorCode: "CREATOR_MEDIA_RESTRICTED" });
    }
    expect(execute).not.toHaveBeenCalled();
    await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_asset", { action: "library_search", query: "ink" }, execute);
    await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_audio", { action: "music", prompt: "ink", outputPath: "assets/ink.mp3" }, execute);
    expect(execute).toHaveBeenCalledTimes(2);
  });
  it("projects the same host restrictions into both catalogs and staged skill references", async () => {
    const mediaPolicy = creatorMediaPolicy("纯程序化，允许音频");
    const ctx = { mode: "execute" as const, mediaPolicy, blockedMediaKinds: [], callbacks: {
      generateModel3d: true, generateImage: true, generateMusic: true, resumeMediaOperation: true,
    } };
    for (const toolSurface of ["legacy", "unified"] as const) {
      const specs = DEFAULT_OPERATION_REGISTRY.buildToolSpecsForSurface({ ...ctx, toolSurface });
      expect(JSON.stringify(specs)).not.toMatch(/generate_3d_model|generate_image|fetch_pbr_material|search_pbr_materials/);
      expect(JSON.stringify(specs)).toMatch(/resume_media/);
    }
    const body = "generate_3d_model\nrun_blender_asset_job\ngenerate_image\nfetch_pbr_material";
    const staged = await stageCodingSkills([{ slug: "test-media", description: "guide", disableModelInvocation: false, body,
      references: [{ slug: "example", body }] }], [], mediaPolicy);
    try {
      for (const text of [...staged!.files.values(), ...staged!.referenceFiles.values()]) {
        expect(text).toContain("run_blender_asset_job");
        expect(text).not.toMatch(/generate_3d_model|generate_image|fetch_pbr_material/);
      }
    } finally { await staged?.cleanup(); }
  });

  it("registers all canonical operations once with permission, impactScope, idempotency, and longRunning metadata", () => {
    const all = DEFAULT_OPERATION_REGISTRY.listAll();
    expect(all).toHaveLength(39);
    expect(QUARANTINED_LEGACY_TOOL_NAMES).toHaveLength(30);
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.search_pbr_materials")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "search_pbr_materials",
      permission: "read_only",
      engineConstraint: "all",
      readOnly: true,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.search_pbr_materials")?.legacyAlias).toBeUndefined();
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.fetch_pbr_material")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "fetch_pbr_material",
      permission: "workspace_write",
      engineConstraint: "all",
      readOnly: false,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.fetch_pbr_material")?.legacyAlias).toBeUndefined();
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.inflate_image_to_3d")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "inflate_image_to_3d",
      permission: "workspace_write",
      engineConstraint: "all",
      readOnly: false,
      idempotent: true,
      longRunning: false,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.inflate_image_to_3d")?.legacyAlias).toBeUndefined();
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.generate_ui_skin")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "generate_ui_skin",
      permission: "external_media",
      engineConstraint: "all",
      readOnly: false,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.generate_ui_skin")?.legacyAlias).toBeUndefined();
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.create_vfx_recipe")).toMatchObject({
      unifiedTool: "pressmake_asset",
      action: "create_vfx_recipe",
      permission: "workspace_write",
      engineConstraint: "three-3d",
      readOnly: false,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("asset.create_vfx_recipe")?.legacyAlias).toBeUndefined();

    // Every frozen legacy tool maps 1-to-1 to a registered canonical operation!
    for (const legacyName of QUARANTINED_LEGACY_TOOL_NAMES) {
      expect(isQuarantinedLegacyToolName(legacyName)).toBe(true);
      const q = resolveQuarantinedLegacyAlias(legacyName);
      expect(q).not.toBeNull();
      expect(q!.deprecated).toBe(true);
      const op = DEFAULT_OPERATION_REGISTRY.get(q!.canonicalOperationId);
      expect(op).toBeDefined();
      expect(op!.unifiedTool).toBe(q!.tool);
      expect(op!.action).toBe(q!.action);
    }

    // Spot check impactScope & permission boundaries
    expect(DEFAULT_OPERATION_REGISTRY.get("tuning.update")).toMatchObject({
      permission: "workspace_write",
      impactScope: "declared_param",
      readOnly: false,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("context.stage_context")).toMatchObject({
      permission: "read_only",
      impactScope: "read_only",
      readOnly: true,
      idempotent: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("verify.playtest_candidate")).toMatchObject({
      permission: "verification",
      impactScope: "verification",
      longRunning: true,
    });
    expect(DEFAULT_OPERATION_REGISTRY.get("godot.run_headless")).toMatchObject({
      permission: "engine_plugin",
      engineConstraint: "godot-4",
      longRunning: true,
    });
  });

  it("quarantines PRESSMAKE_TOOL_SURFACE=legacy and strictly forbids new business operations from dual-writing legacy aliases", () => {
    expect(LEGACY_SURFACE_RETIREMENT_POLICY.status).toBe("quarantined_deprecated");
    expect(LEGACY_SURFACE_RETIREMENT_POLICY.forbidNewBusinessDualWrite).toBe(true);
    expect(Object.isFrozen(LEGACY_TO_UNIFIED_TOOL_MAP)).toBe(true);

    // Attempting to mutate the frozen legacy map throws in strict mode
    expect(() => {
      (LEGACY_TO_UNIFIED_TOOL_MAP as Record<string, unknown>).pressmake_new_legacy = { tool: "pressmake_context" };
    }).toThrow();

    // assertNoNewLegacyDualWrite & OperationRegistry.register() reject new legacy tool aliases!
    expect(() => assertNoNewLegacyDualWrite("context.new_feature", "pressmake_new_feature_legacy")).toThrow(
      /ADR-006 violation/,
    );
    expect(() => assertNoNewLegacyDualWrite("context.new_feature", "pressmake_get_stage_context")).toThrow(
      /ADR-006 violation/,
    );

    const registry = createDefaultOperationRegistry();
    expect(() =>
      registry.register({
        operationId: "context.brand_new_op",
        unifiedTool: "pressmake_context",
        action: "brand_new_op",
        legacyAlias: "pressmake_brand_new_legacy",
        permission: "read_only",
        readOnly: true,
        allowedInModes: ["execute", "plan"],
        engineConstraint: "all",
        impactScope: "read_only",
        idempotent: true,
        longRunning: false,
        description: "Illegal dual-write attempt",
      }),
    ).toThrow(/ADR-006 violation/);

    // Registering a new canonical operation WITHOUT legacy dual-write succeeds cleanly!
    const customExec = vi.fn(async () => ({ ok: true, text: '{"status":"canonical-ok"}' }));
    registry.register({
      operationId: "context.brand_new_op",
      unifiedTool: "pressmake_context",
      action: "brand_new_op",
      permission: "read_only",
      readOnly: true,
      allowedInModes: ["execute", "plan"],
      engineConstraint: "all",
      impactScope: "read_only",
      idempotent: true,
      longRunning: false,
      description: "Canonical-only operation without legacy alias",
      executor: customExec,
    });
    expect(registry.get("context.brand_new_op")).toBeDefined();

    // Surface resolution audit flags legacy deprecation honestly
    const legacyAudit = inspectToolSurfaceResolution(undefined, { env: { PRESSMAKE_TOOL_SURFACE: "legacy" } });
    expect(legacyAudit.surface).toBe("legacy");
    expect(legacyAudit.isQuarantinedLegacy).toBe(true);
    expect(legacyAudit.deprecationNotice).toContain("quarantined");

    const unifiedAudit = inspectToolSurfaceResolution(undefined, { env: {} });
    expect(unifiedAudit.surface).toBe("unified");
    expect(unifiedAudit.isQuarantinedLegacy).toBe(false);
    expect(unifiedAudit.deprecationNotice).toBeUndefined();
  });

  it("enforces unified permission boundaries, engine constraints, and transport projections identically across Codex, MCP, Pi, and ACP", async () => {
    const availability = {
      mode: "execute" as const,
      engineId: "three-3d",
      callbacks: {
        playtestCandidate: async () => ({}),
        generateImage: async () => ({}),
      },
    };
    const specs = buildUnifiedHostTools(availability);

    const codexProjected = DEFAULT_OPERATION_REGISTRY.projectTransportTools("codex", specs, availability);
    const mcpProjected = DEFAULT_OPERATION_REGISTRY.projectTransportTools("mcp", specs, availability);
    const piProjected = DEFAULT_OPERATION_REGISTRY.projectTransportTools("pi", specs, availability);
    const acpProjected = DEFAULT_OPERATION_REGISTRY.projectTransportTools("acp", specs, availability);

    // Identical tool names, readOnly flags, longRunning flags, and canonical operationIds across all transports!
    const normalize = (list: typeof codexProjected) =>
      list.map(({ name, readOnly, longRunning, operationIds }) => ({ name, readOnly, longRunning, operationIds }));
    expect(normalize(codexProjected)).toEqual(normalize(mcpProjected));
    expect(normalize(codexProjected)).toEqual(normalize(piProjected));
    expect(normalize(codexProjected)).toEqual(normalize(acpProjected));

    // Shared transport call validation enforces Plan Mode read-only boundary identically
    const planSpecs = buildUnifiedHostTools({ mode: "plan", engineId: "three-3d", callbacks: {} });
    const assetPlanSpec = planSpecs.find((s) => s.name === "pressmake_asset")!;
    expect(
      DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetPlanSpec, "plan", { action: "library_search" }),
    ).toBeNull();
    expect(
      DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetPlanSpec, "plan", { action: "library_use" }),
    ).toContain("not permitted");

    // Direct executeOperation enforces text mode, plan mode, and godot engine constraints uniformly
    const dummyCtx = {
      workspaceDir: "/tmp/ws",
      ops: {} as UnifiedHostToolContext["ops"],
      mode: "plan" as const,
      engineId: "three-3d",
    } as UnifiedHostToolContext;
    const defaultExec = vi.fn(async () => ({ ok: true, text: "ran" }));

    const blockedPlan = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      dummyCtx,
      "pressmake_tuning",
      { patch: { speed: 10 } },
      defaultExec,
    );
    expect(blockedPlan.ok).toBe(false);
    expect(blockedPlan.permission).toBe("denied");
    expect(blockedPlan.operationId).toBe("tuning.update");
    expect(blockedPlan.impactScope).toBe("declared_param");
    expect(defaultExec).not.toHaveBeenCalled();

    const blockedGodot = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...dummyCtx, mode: "execute" },
      "pressmake_godot",
      { action: "status" },
      defaultExec,
    );
    expect(blockedGodot.ok).toBe(false);
    expect(blockedGodot.text).toContain("only available on godot-4 projects");

    // Both unified and quarantined legacy names execute identically through OperationRegistry
    const unifiedRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...dummyCtx, mode: "execute" },
      "pressmake_context",
      { action: "stage_context" },
      defaultExec,
    );
    expect(unifiedRes.ok).toBe(true);
    expect(unifiedRes.operationId).toBe("context.stage_context");
    expect(unifiedRes.viaQuarantinedLegacySurface).toBe(false);

    const legacyRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
      { ...dummyCtx, mode: "execute" },
      "pressmake_get_stage_context",
      {},
      defaultExec,
    );
    expect(legacyRes.ok).toBe(true);
    expect(legacyRes.operationId).toBe("context.stage_context");
    expect(legacyRes.viaQuarantinedLegacySurface).toBe(true);
    expect(defaultExec).toHaveBeenCalledTimes(2);
  });

  it("derives long-running tool classification directly from canonical operations", () => {
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_verify")).toBe(true);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_asset")).toBe(true);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_generate_3d_model")).toBe(true);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_context")).toBe(false);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_tuning")).toBe(false);
    expect(DEFAULT_OPERATION_REGISTRY.isLongRunningTool("pressmake_plan")).toBe(false);
  });

  it("rejects duplicate canonical operationIds", () => {
    const reg = new OperationRegistry();
    const spec = {
      operationId: "custom.op",
      unifiedTool: "pressmake_context" as const,
      action: "custom_op",
      permission: "read_only" as const,
      readOnly: true,
      allowedInModes: ["execute", "plan"] as const,
      engineConstraint: "all" as const,
      impactScope: "read_only" as const,
      idempotent: true,
      longRunning: false,
      description: "Custom op",
    };
    reg.register(spec);
    expect(() => reg.register(spec)).toThrow(/Duplicate canonical operationId/);
    expect(() => DEFAULT_OPERATION_REGISTRY.register(spec)).toThrow(/sealed/);
    expect(() => reg.register({ ...spec, operationId: "context.stage_context" })).toThrow(/frozen compatibility binding/);
  });

  it("blocks unavailable callbacks and plan operations in execute mode before dispatch", async () => {
    const ctx = { mode: "execute" as const, engineId: "three-3d", workspaceDir: "/tmp/registry", ops: {} as UnifiedHostToolContext["ops"] };
    const exec = vi.fn(async () => ({ ok: true, text: "executed" }));
    const unavailable = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_generate_image", {}, exec);
    expect(unavailable).toMatchObject({ ok: false, permission: "denied", operationId: "asset.generate_image" });
    const plan = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_plan", { action: "ask_questionnaire" }, exec);
    expect(plan).toMatchObject({ ok: false, permission: "denied", operationId: "plan.ask_questionnaire" });
    expect(exec).not.toHaveBeenCalled();
  });

  it("sends native key frames, exact crop coordinates and both landscape operations", async () => {
    const original = "data:image/png;base64," + encodePngRgba({
      width: 1280, height: 720, rgba: new Uint8Array(1280 * 720 * 4).fill(255),
    }).toString("base64");
    const playSession = vi.fn<NonNullable<NonNullable<UnifiedHostToolContext["callbacks"]>["playSession"]>>(
      async args => ({ ok: true, action: args.action, sessionId: "owned", screenshotDataUrls: [original],
        ...(args.action === "act" ? { actionResults: [{ index: 0, type: "viewport", ok: false, error: "resize failed" }] } : {}) }),
    );
    const verify = (params: Record<string, unknown>) => executeUnifiedHostTool({
      workspaceDir: "/unused", ops: {} as UnifiedHostToolContext["ops"], mode: "execute", callbacks: { playSession },
    }, "pressmake_verify", { action: "play_session", ...params });
    const opened = await verify({ sessionAction: "open", viewport: "mobile-landscape" });
    expect(playSession).toHaveBeenCalledWith(expect.objectContaining({ viewport: "mobile-landscape" }));
    expect(opened.images?.[0]?.dataUrl).toBe(original);
    expect(opened.details?.frameMetadata).toMatchObject([{ width: 1280, height: 720, dpr: 1 }]);
    expect(opened.text).not.toContain("base64");
    const compact = await verify({ sessionAction: "capture", sessionId: "owned", screenshotMode: "compact" });
    expect(compact.details?.frameMetadata).toMatchObject([{ sourceWidth: 1280, width: 640, height: 360 }]);
    const crop = { x: 900, y: 400, width: 48, height: 50 };
    const detail = await verify({ sessionAction: "inspect", sessionId: "owned", crop, replayOnRefresh: true });
    expect(detail.details?.frameMetadata).toMatchObject([{ crop, width: 48, height: 50 }]);
    const actions = [{ type: "viewport", viewport: "mobile-landscape" }];
    const failed = await verify({ sessionAction: "act", sessionId: "owned", actions });
    expect(playSession).toHaveBeenLastCalledWith(expect.objectContaining({ actions }));
    expect(failed).toMatchObject({ ok: false, details: { failedStep: { index: 0, error: "resize failed" } } });
  });

  it("Round 3 Lane C: exposes desktop/mobile/mobile-landscape in playtest_candidate schema and instructs omitting viewports for final check", () => {
    const spec = DEFAULT_OPERATION_REGISTRY.get("verify.playtest_candidate");
    expect(spec?.unifiedActionDoc).toContain("omit `viewports`");
    const viewportsProp = (spec?.inputSchema?.properties as Record<string, { items?: { enum?: string[] } }> | undefined)?.viewports;
    expect(viewportsProp?.items?.enum).toEqual(["desktop", "mobile", "mobile-landscape"]);
  });

  describe("Lane E: field-scoped minimal schema examples on validation failures (zero relaxation, zero user-data echo)", () => {
    const tempDirs: string[] = [];

    afterEach(async () => {
      while (tempDirs.length > 0) {
        await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {});
      }
    });

    it("rejects stylePreset on generate_3d_model across unified and legacy surfaces, preserves topology, and emits schema-valid examples without echoing user values", () => {
      const availability = {
        mode: "execute" as const,
        engineId: "three-3d",
        callbacks: {
          generateModel3d: async () => ({}),
          resumeMediaOperation: async () => ({}),
          generateSfx: async () => ({}),
          generateMusic: async () => ({}),
          generateTts: async () => ({}),
        },
      };
      const unifiedSpecs = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(availability);
      const legacySpecs = DEFAULT_OPERATION_REGISTRY.buildLegacyToolSpecs(availability);
      const unifiedAssetSpec = unifiedSpecs.find((s) => s.name === "pressmake_asset")!;
      const legacyGen3dSpec = legacySpecs.find((s) => s.name === "pressmake_generate_3d_model")!;
      const unifiedAudioSpec = unifiedSpecs.find((s) => s.name === "pressmake_audio")!;
      const legacyAudioSpec = legacySpecs.find((s) => s.name === "pressmake_generate_audio")!;

      const secretPrompt = "TOP_SECRET_USER_PROMPT_VALUE_98765";
      const secretStyle = "TOP_SECRET_STYLE_VALUE_43210";

      // 1. Unified generate_3d_model with stylePreset -> rejected, explains stylePreset belongs to process_3d_actor, includes unified minimal valid call
      const unifiedErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "generate_3d_model",
        prompt: secretPrompt,
        outputPath: "art-source/car.glb",
        waitSeconds: 0,
        stylePreset: secretStyle,
      });
      expect(unifiedErr).not.toBeNull();
      expect(unifiedErr).toContain("/stylePreset");
      expect(unifiedErr).toContain("process_3d_actor");
      expect(unifiedErr).toContain("articulated-vehicle");
      expect(unifiedErr).toContain('"action":"generate_3d_model"');
      expect(unifiedErr).toContain('"waitSeconds":0');
      expect(unifiedErr).not.toContain(secretPrompt);
      expect(unifiedErr).not.toContain(secretStyle);

      // The minimal valid unified payload itself passes strict validation
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(
          unifiedAssetSpec,
          "execute",
          buildGenerate3dModelToolCallPayload("unified"),
        ),
      ).toBeNull();
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(
          unifiedAssetSpec,
          "execute",
          buildGenerate3dModelToolCallPayload("unified", { articulatedVehicle: true }),
        ),
      ).toBeNull();

      // 2. Legacy pressmake_generate_3d_model with stylePreset -> rejected with legacy topology (no outer action key)
      const legacyErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(legacyGen3dSpec, "execute", {
        prompt: secretPrompt,
        outputPath: "art-source/car.glb",
        waitSeconds: 0,
        stylePreset: secretStyle,
      });
      expect(legacyErr).not.toBeNull();
      expect(legacyErr).toContain("/stylePreset");
      expect(legacyErr).toContain("process_3d_actor");
      expect(legacyErr).not.toContain('"action":"generate_3d_model"');
      expect(legacyErr).toContain('"outputPath":"art-source/player-car.glb"');
      expect(legacyErr).not.toContain(secretPrompt);
      expect(legacyErr).not.toContain(secretStyle);

      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(
          legacyGen3dSpec,
          "execute",
          buildGenerate3dModelToolCallPayload("legacy"),
        ),
      ).toBeNull();

      // 3. Invalid assetProfile enum -> reports allowed GLB_RUNTIME_PROFILES without echoing user value
      const badProfileErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "generate_3d_model",
        prompt: secretPrompt,
        outputPath: "art-source/car.glb",
        assetProfile: "SECRET_BAD_PROFILE",
      });
      expect(badProfileErr).not.toBeNull();
      expect(badProfileErr).toContain("/assetProfile");
      for (const profile of GLB_RUNTIME_PROFILES) {
        expect(badProfileErr).toContain(profile);
      }
      expect(badProfileErr).not.toContain("SECRET_BAD_PROFILE");
      expect(badProfileErr).not.toContain(secretPrompt);

      // 4. Audio preset & unknown key rejections on pressmake_audio (unknown fields must NOT be swallowed)
      const badAudioPresetErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAudioSpec, "execute", {
        action: "procedural",
        preset: "SECRET_FAKE_PRESET",
        outputPath: "assets/audio/boost.wav",
      });
      expect(badAudioPresetErr).not.toBeNull();
      expect(badAudioPresetErr).toContain("Unknown audio preset");
      expect(badAudioPresetErr).toContain("/preset");
      for (const preset of AUDIO_PRESETS) {
        expect(badAudioPresetErr).toContain(preset);
      }
      expect(badAudioPresetErr).not.toContain("SECRET_FAKE_PRESET");

      const unknownAudioKeyErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAudioSpec, "execute", {
        action: "sfx",
        prompt: secretPrompt,
        outputPath: "assets/audio/boost.mp3",
        kind: "sfx",
      });
      expect(unknownAudioKeyErr).not.toBeNull();
      expect(unknownAudioKeyErr).toContain("Unknown argument(s): kind");
      expect(unknownAudioKeyErr).toContain("/kind");
      expect(unknownAudioKeyErr).toContain('kind:"audio"');
      expect(unknownAudioKeyErr).toContain("Valid arguments for sfx:");
      expect(unknownAudioKeyErr).not.toContain(secretPrompt);

      // Legacy audio missing required outputPath includes legacy example without action
      const legacyAudioMissing = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(legacyAudioSpec, "execute", {
        preset: "powerup",
      });
      expect(legacyAudioMissing).not.toBeNull();
      expect(legacyAudioMissing).toContain("/outputPath");
      expect(legacyAudioMissing).not.toContain('"action":"procedural"');

      // 5. resume_media invalid kind lists real MediaOperationKindSchema options without echoing user value
      const badResumeKind = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "resume_media",
        operationId: "op_secret_123",
        kind: "SECRET_BAD_KIND",
        outputPath: "art-source/car.glb",
      });
      expect(badResumeKind).not.toBeNull();
      expect(badResumeKind).toContain("/kind");
      for (const kind of MediaOperationKindSchema.options) {
        expect(badResumeKind).toContain(kind);
      }
      expect(badResumeKind).not.toContain("SECRET_BAD_KIND");
      expect(badResumeKind).not.toContain("op_secret_123");

      const keySecret = "SECRET_HIDDEN_IN_A_PARAM_KEY";
      const invalidNumber = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        ...buildGenerate3dModelToolCallPayload("unified"),
        waitSeconds: secretPrompt,
      });
      expect(invalidNumber).toContain("/waitSeconds");
      expect(invalidNumber).toContain("number");
      expect(invalidNumber).not.toContain(secretPrompt);

      const invalidKey = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        ...buildGenerate3dModelToolCallPayload("unified"), [keySecret]: secretPrompt,
      });
      expect(invalidKey).toContain("Unknown argument(s): <redacted>");
      expect(invalidKey).toContain("Valid arguments for generate_3d_model:");
      expect(invalidKey).not.toContain(keySecret);
      expect(invalidKey).not.toContain(secretPrompt);

      for (const [operation, alias] of [
        ["audio.procedural", "pressmake_generate_audio"],
        ["audio.sfx", "pressmake_generate_sfx"],
        ["audio.music", "pressmake_generate_music"],
        ["audio.tts", "pressmake_generate_tts"],
        ["asset.resume_media", "pressmake_resume_media_operation"],
        ["asset.library_search", "pressmake_library_search"],
      ] as const) {
        for (const surface of ["unified", "legacy"] as const) {
          const hint = formatAudioOrMediaEnumHint({ operation, surface });
          const args = JSON.parse(hint.slice(hint.indexOf("{")));
          const spec = surface === "legacy" ? legacySpecs.find((entry) => entry.name === alias)!
            : operation.startsWith("audio.") ? unifiedAudioSpec : unifiedAssetSpec;
          expect(DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(spec, "execute", args), hint).toBeNull();
        }
      }

      // 6. inflate_image_to_3d strict validation & schema-locked minimal valid call examples
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(
          unifiedAssetSpec,
          "execute",
          buildInflateImageTo3dToolCallPayload("unified"),
        ),
      ).toBeNull();

      const badInflatePreset = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "inflate_image_to_3d",
        inputPath: "assets/props/SECRET_IMG.png",
        outputPath: "assets/models/sign.glb",
        preset: "SECRET_BAD_INFLATE_PRESET",
      });
      expect(badInflatePreset).not.toBeNull();
      expect(badInflatePreset).toContain("/preset");
      expect(badInflatePreset).toContain('"action":"inflate_image_to_3d"');
      for (const preset of INFLATE_3D_PRESETS) {
        expect(badInflatePreset).toContain(preset);
      }
      expect(badInflatePreset).not.toContain("SECRET_BAD_INFLATE_PRESET");
      expect(badInflatePreset).not.toContain("SECRET_IMG");

      const badInflateDims = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "inflate_image_to_3d",
        inputPath: "assets/props/sign.png",
        outputPath: "assets/models/sign.glb",
        widthMeters: 1.5,
        heightMeters: 1.0,
      });
      expect(badInflateDims).not.toBeNull();
      expect(badInflateDims).toContain("/widthMeters");
      expect(badInflateDims).toContain('"action":"inflate_image_to_3d"');

      const badInflatePath = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(unifiedAssetSpec, "execute", {
        action: "inflate_image_to_3d",
        inputPath: "assets/props/sign.png",
        outputPath: "src/SECRET_OUTSIDE.glb",
      });
      expect(badInflatePath).not.toBeNull();
      expect(badInflatePath).toContain("/outputPath");
      expect(badInflatePath).toContain("under assets/");
      expect(badInflatePath).not.toContain("under assets/models/");
      expect(badInflatePath).not.toContain("SECRET_OUTSIDE");

      // 7. validateHostMcpToolArguments delegates through the exact same strict transport boundary
      expect(
        validateHostMcpToolArguments(unifiedAssetSpec, {
          action: "generate_3d_model",
          prompt: secretPrompt,
          outputPath: "art-source/car.glb",
          stylePreset: secretStyle,
        }, "execute"),
      ).toBe(unifiedErr);
    });

    it("returns field-scoped minimal schema examples over real HostMcpBridge HTTP tools/call on both unified and legacy surfaces", async () => {
      const ws = await mkdtemp(path.join(os.tmpdir(), "pm-mcp-schema-hints-"));
      tempDirs.push(ws);
      const ops = createRestrictedWorkspaceOps(ws);
      const callbacks = {
        generateModel3d: vi.fn(async () => ({
          outcome: "pending" as const,
          operationId: "op-3d",
          provider: "test",
          model: "m3d",
        })),
        generateSfx: vi.fn(async () => ({
          outcome: "pending" as const,
          operationId: "op-sfx",
          provider: "test",
          model: "sfx",
        })),
      };

      const unifiedBridge = await HostMcpBridge.start({
        workspaceDir: ws,
        ops,
        mode: "execute",
        engineId: "three-3d",
        toolSurface: "unified",
        callbacks,
        writeConfigFile: false,
      });
      const legacyBridge = await HostMcpBridge.start({
        workspaceDir: ws,
        ops,
        mode: "execute",
        engineId: "three-3d",
        toolSurface: "legacy",
        callbacks,
        writeConfigFile: false,
      });

      const callMcp = async (bridge: HostMcpBridge, name: string, args: Record<string, unknown>) => {
        const res = await fetch(bridge.url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${bridge.authToken}`,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name, arguments: args },
          }),
        });
        return (await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      };

      try {
        const secretPrompt = "SENSITIVE_MCP_PROMPT_XYZ";
        const uRes = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "generate_3d_model",
          prompt: secretPrompt,
          outputPath: "art-source/car.glb",
          stylePreset: "pbr",
        });
        expect(uRes.result.isError).toBe(true);
        const uText = uRes.result.content[0]?.text ?? "";
        expect(uText).toContain("/stylePreset");
        expect(uText).toContain("process_3d_actor");
        expect(uText).toContain('"action":"generate_3d_model"');
        expect(uText).not.toContain(secretPrompt);
        expect(uText).not.toContain(unifiedBridge.authToken);

        const lRes = await callMcp(legacyBridge, "pressmake_generate_3d_model", {
          prompt: secretPrompt,
          outputPath: "art-source/car.glb",
          stylePreset: "pbr",
        });
        expect(lRes.result.isError).toBe(true);
        const lText = lRes.result.content[0]?.text ?? "";
        expect(lText).toContain("/stylePreset");
        expect(lText).toContain("process_3d_actor");
        expect(lText).not.toContain('"action":"generate_3d_model"');
        expect(lText).not.toContain(secretPrompt);

        // Neither invalid call ever reached the external media callback
        expect(callbacks.generateModel3d).not.toHaveBeenCalled();

        // Unsupported action does NOT echo raw user action data
        const badAction = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "SECRET_UNSUPPORTED_ACTION",
        });
        expect(badAction.result.isError).toBe(true);
        expect(badAction.result.content[0]?.text).toContain("not permitted");
        expect(badAction.result.content[0]?.text).not.toContain("SECRET_UNSUPPORTED_ACTION");

        // ambientCG PBR actions return schema-locked minimal examples on invalid params over MCP
        const badPbrSearch = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "search_pbr_materials",
          type: "invalid_kind",
          limit: 99,
        });
        expect(badPbrSearch.result.isError).toBe(true);
        const badPbrSearchText = badPbrSearch.result.content[0]?.text ?? "";
        expect(badPbrSearchText).toContain('"action":"search_pbr_materials"');
        expect(badPbrSearchText).toContain("material|hdri|decal|terrain");
        expect(badPbrSearchText).not.toContain("invalid_kind");

        const badPbrFetch = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "fetch_pbr_material",
          assetId: "Asphalt033",
          resolution: "8K",
        });
        expect(badPbrFetch.result.isError).toBe(true);
        const badPbrFetchText = badPbrFetch.result.content[0]?.text ?? "";
        expect(badPbrFetchText).toContain('"action":"fetch_pbr_material"');
        expect(badPbrFetchText).toContain("1K|2K");
        expect(badPbrFetchText).not.toContain("8K");

        const missingPbrAssetId = await callMcp(unifiedBridge, "pressmake_asset", {
          action: "fetch_pbr_material",
          resolution: "1K",
        });
        expect(missingPbrAssetId.result.isError).toBe(true);
        expect(missingPbrAssetId.result.content[0]?.text ?? "").toContain('"assetId":"Asphalt033"');
      } finally {
        await unifiedBridge.close();
        await legacyBridge.close();
      }
    });

    it("merges shared unified tool properties without swallowing constraints or descriptions and accepts limit on library_search", () => {
      const unifiedSpecs = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs({
        mode: "execute",
        engineId: "three-3d",
        callbacks: {
          generateImage: async () => ({}),
          generateSfx: async () => ({}),
          generateMusic: async () => ({}),
          generateTts: async () => ({}),
          generateModel3d: async () => ({}),
          resumeMediaOperation: async () => ({}),
        },
      });

      const audioSpec = unifiedSpecs.find((s) => s.name === "pressmake_audio")!;
      const audioProps = audioSpec.inputSchema.properties as Record<string, Record<string, unknown>>;
      // durationSec merges procedural + sfx (0.5–30s) + music (3–180s) without falsely imposing hard bounds on procedural
      expect(audioProps.durationSec?.type).toBe("number");
      expect(audioProps.durationSec?.minimum).toBeUndefined();
      expect(audioProps.durationSec?.maximum).toBeUndefined();
      expect(String(audioProps.durationSec?.description ?? "")).toContain("0.5–30");
      expect(String(audioProps.durationSec?.description ?? "")).toContain("3–180");

      // outputPath preserves .wav (procedural), .mp3/.wav (sfx/music/tts), and auto-alignment info
      const audioOutputDesc = String(audioProps.outputPath?.description ?? "");
      expect(audioOutputDesc).toContain("procedural");
      expect(audioOutputDesc).toContain(".wav");
      expect(audioOutputDesc).toContain(".mp3");
      expect(audioOutputDesc).toContain("auto-aligns");

      // Per-action validation still enforces sfx 0.5..30s strictly
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(audioSpec, "execute", {
          action: "sfx",
          prompt: "short click",
          outputPath: "assets/audio/click.mp3",
          durationSec: 0.45,
        }),
      ).toContain("/durationSec");

      const assetSpec = unifiedSpecs.find((s) => s.name === "pressmake_asset")!;
      const assetProps = assetSpec.inputSchema.properties as Record<string, Record<string, unknown>>;

      // limit envelope widens across library_search (1..50) and search_pbr_materials (1..20)
      expect(assetProps.limit?.type).toBe("integer");
      expect(assetProps.limit?.minimum).toBe(1);
      expect(assetProps.limit?.maximum).toBe(50);
      expect(String(assetProps.limit?.description ?? "")).toContain("library_search");
      expect(String(assetProps.limit?.description ?? "")).toContain("search_pbr_materials");

      // library_search accepts limit 1..50 and rejects out-of-range
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetSpec, "execute", {
          action: "library_search",
          query: "car",
          limit: 10,
        }),
      ).toBeNull();
      expect(
        DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetSpec, "execute", {
          action: "library_search",
          limit: 51,
        }),
      ).toContain("/limit");

      // maxTriangles widens across inflate_image_to_3d (min 12) and process_3d_actor (max 300000)
      expect(assetProps.maxTriangles?.minimum).toBeLessThanOrEqual(100);
      expect(assetProps.maxTriangles?.maximum).toBe(300000);
      expect(String(assetProps.maxTriangles?.description ?? "")).toContain("inflate_image_to_3d");
      expect(String(assetProps.maxTriangles?.description ?? "")).toContain("process_3d_actor");

      // kind unions enums and preserves both library_search and resume_media descriptions
      expect(assetProps.kind?.enum).toEqual(expect.arrayContaining(["all", "image", "audio", "model3d", "speech", "sfx", "music"]));
      expect(String(assetProps.kind?.description ?? "")).toContain("library_search");
      expect(String(assetProps.kind?.description ?? "")).toContain("resume_media");
    });

    it("reports unknown fields, all missing required fields, type/enum/range errors, and valid action fields in a single error across unified tools and discriminated branches", async () => {
      const ctx: UnifiedHostToolContext = {
        workspaceDir: "/tmp/ws-schema-diagnostics",
        ops: {} as UnifiedHostToolContext["ops"],
        mode: "execute",
        engineId: "three-3d",
        callbacks: {
          playSession: async () => ({ ok: true, action: "capture", sessionId: "s1" }),
          simulateGame: async () => ({ ok: true, seeds: [] } as never),
        },
      };
      const neverExec = vi.fn(async () => ({ ok: true, text: "{}" }));
      const unifiedSpecs = DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(ctx);
      const assetSpec = unifiedSpecs.find((s) => s.name === "pressmake_asset")!;
      const contextSpec = unifiedSpecs.find((s) => s.name === "pressmake_context")!;
      const verifySpec = unifiedSpecs.find((s) => s.name === "pressmake_verify")!;

      // 1. Real-world repro 1: compile_environment_asset missing styleIntent + seed AND carrying unknown label + styleMode
      const envArgs = {
        action: "compile_environment_asset",
        slotId: "shinjuku-block-01",
        archetype: "street-block",
        dimensionsMeters: { width: 32, height: 18, depth: 14 },
        label: "SECRET_LABEL_VALUE",
        styleMode: "SECRET_STYLE_MODE_VALUE",
      };
      const envExecRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_asset", envArgs, neverExec);
      const envTransportErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetSpec, "execute", envArgs);
      expect(envExecRes).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS", operationId: "asset.compile_environment_asset" });
      expect(envTransportErr).not.toBeNull();
      for (const errText of [envExecRes.text, envTransportErr!]) {
        expect(errText).not.toContain("Value does not match the operation schema");
        expect(errText).toContain("Unknown argument(s): label, styleMode");
        expect(errText).toContain("Missing required argument(s):");
        expect(errText).toContain("seed (integer)");
        expect(errText).toContain("styleIntent (string");
        expect(errText).toContain("Valid arguments for compile_environment_asset:");
        expect(errText).toContain("required: slotId, archetype, seed, dimensionsMeters, styleIntent");
        expect(errText).toContain("optional: orderId, originMode, track");
        expect(errText).not.toContain("SECRET_LABEL_VALUE");
        expect(errText).not.toContain("SECRET_STYLE_MODE_VALUE");
      }

      // Nested dimensionsMeters validation aggregates missing nested fields and range violations in one pass
      const envNestedRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        ctx,
        "pressmake_asset",
        {
          action: "compile_environment_asset",
          slotId: "shinjuku-block-01",
          archetype: "BAD_ARCHETYPE_VALUE",
          seed: 7,
          dimensionsMeters: { width: -5 },
          styleIntent: "rainy Tokyo block",
        },
        neverExec,
      );
      expect(envNestedRes).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS" });
      expect(envNestedRes.text).toContain("/archetype: must be equal to one of the allowed values");
      expect(envNestedRes.text).toContain("street-block");
      expect(envNestedRes.text).toContain("/dimensionsMeters: Missing required argument(s): height");
      expect(envNestedRes.text).toContain("depth");
      expect(envNestedRes.text).toContain("/dimensionsMeters/width: out of range (expected number (> 0, <= 10000))");
      expect(envNestedRes.text).not.toContain("BAD_ARCHETYPE_VALUE");

      // 2. Real-world repro 2: run_blender_asset_job (mode: "parametric-library") with extra styleIntent + waitSeconds
      const blenderLibArgs = {
        action: "run_blender_asset_job",
        slotId: "hero-car",
        mode: "parametric-library",
        seed: 42,
        recipeId: "hero-sports-car-lod0",
        styleIntent: "SECRET_CAR_STYLE",
        waitSeconds: 60,
      };
      const blenderLibExec = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_asset", blenderLibArgs, neverExec);
      const blenderLibTransport = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(assetSpec, "execute", blenderLibArgs);
      expect(blenderLibExec).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS", operationId: "asset.run_blender_asset_job" });
      expect(blenderLibTransport).not.toBeNull();
      for (const errText of [blenderLibExec.text, blenderLibTransport!]) {
        expect(errText).not.toContain("Value does not match the operation schema");
        expect(errText).toContain("Unknown argument(s): styleIntent, waitSeconds");
        expect(errText).toContain('Valid arguments for run_blender_asset_job (mode="parametric-library"):');
        expect(errText).toContain("required: slotId, mode, seed, recipeId");
        expect(errText).toContain("optional: jobId, originMode, recipeParams");
        expect(errText).not.toContain("scriptSource");
        expect(errText).not.toContain("SECRET_CAR_STYLE");
      }

      // 3. run_blender_asset_job sandboxed-script branch: missing seed + scriptSource AND wrong-branch recipeId + unknown waitSeconds
      const blenderScriptRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        ctx,
        "pressmake_asset",
        {
          action: "run_blender_asset_job",
          slotId: "custom-kiosk",
          mode: "sandboxed-script",
          recipeId: "hero-sports-car-lod0",
          waitSeconds: 30,
        },
        neverExec,
      );
      expect(blenderScriptRes).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS" });
      expect(blenderScriptRes.text).toContain("Unknown argument(s): recipeId, waitSeconds");
      expect(blenderScriptRes.text).toContain("Missing required argument(s): seed (integer)");
      expect(blenderScriptRes.text).toContain('Valid arguments for run_blender_asset_job (mode="sandboxed-script"):');
      expect(blenderScriptRes.text).toContain("Specify exactly one of scriptSource or scriptPath");
      expect(blenderScriptRes.text).toContain("scriptSourceSha256");

      // Long scriptSource payload is never echoed when another field fails validation
      const hugeScript = `import bpy\n# SECRET_BLENDER_SCRIPT_BODY\n${"x = 1\n".repeat(400)}`;
      const blenderLongScriptRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        ctx,
        "pressmake_asset",
        {
          action: "run_blender_asset_job",
          slotId: "custom-kiosk",
          mode: "sandboxed-script",
          seed: 9,
          scriptSource: hugeScript,
          waitSeconds: 15,
        },
        neverExec,
      );
      expect(blenderLongScriptRes).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS" });
      expect(blenderLongScriptRes.text).toContain("Unknown argument(s): waitSeconds");
      expect(blenderLongScriptRes.text).not.toContain("SECRET_BLENDER_SCRIPT_BODY");
      expect(blenderLongScriptRes.text.length).toBeLessThan(800);

      // Missing or invalid discriminator mode clearly reports allowed values and branch requirements
      const blenderMissingMode = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        ctx,
        "pressmake_asset",
        {
          action: "run_blender_asset_job",
          slotId: "hero-car",
          recipeId: "hero-sports-car-lod0",
          waitSeconds: 10,
        },
        neverExec,
      );
      expect(blenderMissingMode).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS" });
      expect(blenderMissingMode.text).toContain("Unknown argument(s): waitSeconds");
      expect(blenderMissingMode.text).not.toContain("Unknown argument(s): recipeId");
      expect(blenderMissingMode.text).toContain('mode (one of: "parametric-library" | "sandboxed-script")');
      expect(blenderMissingMode.text).toContain("seed (integer)");
      expect(blenderMissingMode.text).toContain('Branches by mode: "parametric-library" requires recipeId; "sandboxed-script" requires scriptSource or scriptPath');

      const invalidRecipe = await DEFAULT_OPERATION_REGISTRY.executeOperation(ctx, "pressmake_asset", {
        action: "run_blender_asset_job", slotId: "facade", mode: "parametric-library", seed: 42,
        recipeId: "architectural-facade-block", recipeParams: { floors: 4 },
      }, neverExec);
      expect(invalidRecipe.ok).toBe(false);
      expect(invalidRecipe.text).toMatch(/recipeParams.*stories.*bays/);

      const blenderBadMode = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        ctx,
        "pressmake_asset",
        {
          action: "run_blender_asset_job",
          slotId: "hero-car",
          mode: "SECRET_BAD_BLENDER_MODE",
          seed: 42,
        },
        neverExec,
      );
      expect(blenderBadMode).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS" });
      expect(blenderBadMode.text).toContain('/mode: must be equal to one of the allowed values (expected one of: "parametric-library" | "sandboxed-script")');
      expect(blenderBadMode.text).toContain("Branches by mode:");
      expect(blenderBadMode.text).not.toContain("SECRET_BAD_BLENDER_MODE");

      // 4. Other unified tools: pressmake_context (blender_capabilities) & pressmake_verify (simulate, play_session)
      const ctxCapErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(contextSpec, "execute", {
        action: "blender_capabilities",
        verifySandbox: "yes",
        forceRefresh: true,
      });
      expect(ctxCapErr).not.toBeNull();
      expect(ctxCapErr).not.toContain("Value does not match the operation schema");
      expect(ctxCapErr).toContain("Unknown argument(s): forceRefresh");
      expect(ctxCapErr).toContain("/verifySandbox: invalid type (expected boolean)");
      expect(ctxCapErr).toContain("Valid arguments for blender_capabilities: required: (none); optional: verifySandbox");

      const verifySimRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        ctx,
        "pressmake_verify",
        {
          action: "simulate",
          durationMsPerSeed: 50,
          strategies: ["SECRET_INVALID_STRATEGY"],
          extraFlag: true,
        },
        neverExec,
      );
      expect(verifySimRes).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS", operationId: "verify.simulate" });
      expect(verifySimRes.text).toContain("Unknown argument(s): extraFlag");
      expect(verifySimRes.text).toContain("/durationMsPerSeed: out of range (expected integer (>= 200, <= 15000))");
      expect(verifySimRes.text).toContain('/strategies/0: must be equal to one of the allowed values (expected one of: "reference" | "weak" | "idle")');
      expect(verifySimRes.text).toContain("Valid arguments for simulate: required: (none); optional: seeds, sceneId, durationMsPerSeed, strategies");
      expect(verifySimRes.text).not.toContain("SECRET_INVALID_STRATEGY");

      const verifyPlaySessionErr = DEFAULT_OPERATION_REGISTRY.validateTransportToolCall(verifySpec, "execute", {
        action: "play_session",
        sessionAction: "capture",
        burstCount: 9,
        waitSeconds: 5,
        crop: { x: 0, y: 0, width: 100, extraCrop: 1 },
      });
      expect(verifyPlaySessionErr).not.toBeNull();
      expect(verifyPlaySessionErr).toContain("Unknown argument(s): waitSeconds");
      expect(verifyPlaySessionErr).toContain("/burstCount: out of range (expected integer (>= 1, <= 4))");
      expect(verifyPlaySessionErr).toContain("/crop: Unknown argument(s): extraCrop");
      expect(verifyPlaySessionErr).toContain("/crop: Missing required argument(s): height");
      expect(verifyPlaySessionErr).toContain("Valid arguments for play_session: required: sessionAction; optional:");

      // 5. Credential-like unknown keys are redacted while safe unknown keys are named verbatim
      const credKeyRes = await DEFAULT_OPERATION_REGISTRY.executeOperation(
        ctx,
        "pressmake_context",
        {
          action: "blender_capabilities",
          forceRefresh: true,
          apiKey: "sk-live-secret",
          authToken: "bearer-secret",
        },
        neverExec,
      );
      expect(credKeyRes).toMatchObject({ ok: false, errorCode: "INVALID_ARGUMENTS" });
      expect(credKeyRes.text).toContain("Unknown argument(s): forceRefresh, <redacted>");
      expect(credKeyRes.text).not.toContain("apiKey");
      expect(credKeyRes.text).not.toContain("authToken");
      expect(credKeyRes.text).not.toContain("sk-live-secret");
      expect(credKeyRes.text).not.toContain("bearer-secret");
      expect(neverExec).not.toHaveBeenCalled();
    });
  });
});
