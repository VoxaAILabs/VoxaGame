import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  AUDIO_PRESETS,
  ActionProbesSchema, AssetKindSchema,
  AssetsManifestSchema,
  DesignConstraintsSchema,
  ExperienceProbeSchema,
  GLB_RUNTIME_PROFILES,
  INFLATE_3D_PRESETS,
  InflateImageTo3DConfigSchema,
  MediaOperationKindSchema,
  TerminalPlaytestSchema,
  assertInflate3DModelsOutputPath,
} from "./index.js";
import {
  CREATOR_ASSETS_MANIFEST_MINIMAL_EXAMPLE,
  CREATOR_AUDIO_PRESETS,
  CREATOR_EXPERIENCE_PROBE_EXAMPLE,
  CREATOR_GLB_RUNTIME_PROFILES,
  CREATOR_MANIFEST_ASSET_KINDS,
  CREATOR_MEDIA_OPERATION_KINDS,
  MAX_CREATOR_SCHEMA_HINT_CHARS,
  buildGenerate3dModelToolCallPayload,
  buildInflateImageTo3dToolCallPayload,
  createAudioSfxManifestSlotExample,
  createModel3dManifestSlotExample,
  formatAssetsManifestSchemaHint,
  formatAudioOrMediaEnumHint,
  formatCreatorJsonFileSchemaHint,
  formatExperienceProbeSchemaHint,
  formatGenerate3dModelSchemaHint,
  formatInflateImageTo3dSchemaHint,
  formatPbrMaterialSchemaHint,
  isPlaceholderAssetHash,
} from "./creator-schema-examples.js";

function realSha256(seed: string): string {
  return createHash("sha256").update(seed).digest("hex");
}

describe("creator-schema-examples (Lane E minimal schema-locked examples)", () => {
  it("parses the experienceProbe example with ExperienceProbeSchema and inside DesignConstraintsSchema, and rejects common mistakes", () => {
    const parsedProbe = ExperienceProbeSchema.parse(CREATOR_EXPERIENCE_PROBE_EXAMPLE);
    expect(parsedProbe.metric).toEqual({ name: "boostActive", equals: true });
    expect(parsedProbe.desktop[0]).toMatchObject({
      type: "key",
      code: "Space",
      until: { condition: { operator: "eq", metric: "boostActive", value: true }, timeoutMs: 800 },
    });
    expect(parsedProbe.mobile).toEqual([
      { type: "tap", at: { target: "boost" }, holdMs: 120 },
      { type: "wait", until: { condition: { operator: "eq", metric: "boostActive", value: true }, timeoutMs: 800 } },
    ]);

    const fullConstraints = DesignConstraintsSchema.parse({
      schemaVersion: 1,
      gameTitle: "Apex Circuit",
      engineId: "three-3d",
      coreFantasy: "High-speed formula racing.",
      coreLoop: "Accelerate, brake, boost, finish laps.",
      keyChoices: ["Boost timing vs corner grip"],
      lockedRules: [],
      visualDirection: {
        palette: ["#dc2626", "#f8fafc"],
        camera: "Third-person chase camera",
        readabilityHierarchy: ["Player car", "Track curbs", "Apex markers"],
        uiSafeZones: "Keep center sightline clear.",
        referenceAssetHashes: [],
      },
      audioDirection: { mood: "High-rev motorsport", eventCues: ["boost", "lap"] },
      experienceProbe: CREATOR_EXPERIENCE_PROBE_EXAMPLE,
    });
    expect(fullConstraints.experienceProbe).toEqual(parsedProbe);

    // Rejects mixing metric.value instead of metric.equals
    expect(
      ExperienceProbeSchema.safeParse({
        ...CREATOR_EXPERIENCE_PROBE_EXAMPLE,
        metric: { name: "boostActive", value: true },
      }).success,
    ).toBe(false);

    // Rejects mixing until.condition.equals instead of value
    expect(
      ExperienceProbeSchema.safeParse({
        ...CREATOR_EXPERIENCE_PROBE_EXAMPLE,
        desktop: [
          {
            type: "key",
            code: "Space",
            until: { condition: { operator: "eq", metric: "boostActive", equals: true }, timeoutMs: 800 },
          },
        ],
      }).success,
    ).toBe(false);

    // Rejects combining holdMs and until on the same step
    expect(
      ExperienceProbeSchema.safeParse({
        ...CREATOR_EXPERIENCE_PROBE_EXAMPLE,
        desktop: [
          {
            type: "key",
            code: "Space",
            holdMs: 200,
            until: { condition: { operator: "eq", metric: "boostActive", value: true }, timeoutMs: 800 },
          },
        ],
      }).success,
    ).toBe(false);

    // Allows passive wait step up to 12_000ms aggregate ceiling while keeping held inputs at 5_000ms
    const delayedWaitProbe = ExperienceProbeSchema.parse({
      action: "Enable storm audio and observe overboard fall",
      expected: "Audio starts and paddler falls overboard at 8.5s",
      metric: { name: "soundStarted", equals: true },
      desktop: [
        { type: "key", code: "KeyM", holdMs: 120 },
        { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 10_000 } },
      ],
      mobile: [
        { type: "tap", at: { target: "sound" }, holdMs: 120 },
        { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 12_000 } },
      ],
    });
    expect(delayedWaitProbe.desktop[1]).toMatchObject({ type: "wait", until: { timeoutMs: 10_000 } });
    expect(delayedWaitProbe.mobile[1]).toMatchObject({ type: "wait", until: { timeoutMs: 12_000 } });

    // Shared consumers: regressionProbes & TerminalPlaytestSchema accept extended passive wait and keep bounds
    const withRegression = DesignConstraintsSchema.parse({
      schemaVersion: 1,
      gameTitle: "Storm Canoe",
      engineId: "three-3d",
      coreFantasy: "Survive a squall.",
      coreLoop: "Observe the storm climax.",
      keyChoices: ["Audio toggle"],
      lockedRules: [],
      visualDirection: {
        palette: ["#0f172a", "#94a3b8"],
        camera: "Low ocean horizon",
        readabilityHierarchy: ["Canoe", "Paddler", "Waves"],
        uiSafeZones: "Top corners only.",
        referenceAssetHashes: [],
      },
      audioDirection: { mood: "Thunderstorm", eventCues: ["thunder"] },
      experienceProbe: delayedWaitProbe,
      regressionProbes: [delayedWaitProbe],
    });
    expect(withRegression.regressionProbes).toHaveLength(1);
    expect(
      TerminalPlaytestSchema.parse({
        kind: "finite",
        outcomes: [
          {
            outcome: "cleared",
            action: "Trigger and wait for finale",
            expected: "Cleared phase reached",
            desktop: delayedWaitProbe.desktop,
            mobile: delayedWaitProbe.mobile,
          },
        ],
      }).kind,
    ).toBe("finite");

    // Rejects passive wait > 12_000ms, aggregate > 12_000ms, wait-only sequence, and active held inputs > 5_000ms
    expect(
      ExperienceProbeSchema.safeParse({
        ...delayedWaitProbe,
        desktop: [
          { type: "key", code: "KeyM", holdMs: 120 },
          { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 12.5 }, timeoutMs: 12_001 } },
        ],
      }).success,
    ).toBe(false);
    expect(
      ExperienceProbeSchema.safeParse({
        ...delayedWaitProbe,
        desktop: [
          { type: "key", code: "KeyM", until: { condition: { operator: "eq", metric: "soundStarted", value: true }, timeoutMs: 3000 } },
          { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 9500 } },
        ],
      }).success,
    ).toBe(false);
    expect(
      ExperienceProbeSchema.safeParse({
        ...delayedWaitProbe,
        desktop: [
          { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 10_000 } },
        ],
      }).success,
    ).toBe(false);
    for (const activeInput of [
      { type: "key", code: "Space", until: { condition: { operator: "eq", metric: "boostActive", value: true }, timeoutMs: 5001 } },
      { type: "chord", codes: ["ShiftLeft", "KeyW"], until: { condition: { operator: "eq", metric: "boostActive", value: true }, timeoutMs: 5001 } },
      { type: "drag", from: { x: 0.2, y: 0.5 }, to: { x: 0.8, y: 0.5 }, until: { condition: { operator: "eq", metric: "boostActive", value: true }, timeoutMs: 5001 } },
      { type: "multiTap", points: [{ x: 0.3, y: 0.5 }], until: { condition: { operator: "eq", metric: "boostActive", value: true }, timeoutMs: 5001 } },
    ]) {
      expect(
        ExperienceProbeSchema.safeParse({
          ...CREATOR_EXPERIENCE_PROBE_EXAMPLE,
          desktop: [activeInput],
        }).success,
      ).toBe(false);
    }
  });

  it("preserves unified and legacy generate_3d_model call topology", () => {
    expect(buildGenerate3dModelToolCallPayload("unified")).toEqual({
      action: "generate_3d_model",
      prompt: "写实赛车底盘",
      outputPath: "art-source/player-car.glb",
      waitSeconds: 0,
    });
    expect(buildGenerate3dModelToolCallPayload("legacy")).toEqual({
      prompt: "写实赛车底盘",
      outputPath: "art-source/player-car.glb",
      waitSeconds: 0,
    });
    expect(buildGenerate3dModelToolCallPayload("unified", { articulatedVehicle: true })).toMatchObject({
      action: "generate_3d_model",
      assetProfile: "articulated-vehicle",
    });
  });

  it("parses empty and populated assets.manifest.json examples, locks enums, and forbids placeholder hashes", () => {
    expect(AssetsManifestSchema.parse(CREATOR_ASSETS_MANIFEST_MINIMAL_EXAMPLE)).toEqual({
      schemaVersion: 1,
      slots: [],
    });

    // Exported enum lists match authoritative Zod schemas 1-to-1
    expect(CREATOR_MANIFEST_ASSET_KINDS).toEqual(AssetKindSchema.options);
    expect(CREATOR_AUDIO_PRESETS).toEqual(AUDIO_PRESETS);
    expect(CREATOR_MEDIA_OPERATION_KINDS).toEqual(MediaOperationKindSchema.options);
    expect(CREATOR_GLB_RUNTIME_PROFILES).toEqual(GLB_RUNTIME_PROFILES);

    // Placeholder hash guard rejects zeros, repeated nibbles, and dummy sequences
    expect(isPlaceholderAssetHash("0".repeat(64))).toBe(true);
    expect(isPlaceholderAssetHash("a".repeat(64))).toBe(true);
    expect(isPlaceholderAssetHash("ab".repeat(32))).toBe(true);
    expect(isPlaceholderAssetHash("deadbeef".repeat(8))).toBe(true);
    expect(isPlaceholderAssetHash("not-a-hash")).toBe(true);

    const modelHash = realSha256("real-player-car.glb-bytes");
    const sfxHash = realSha256("real-boost-sfx.wav-bytes");
    expect(isPlaceholderAssetHash(modelHash)).toBe(false);
    expect(isPlaceholderAssetHash(sfxHash)).toBe(false);

    expect(() =>
      createModel3dManifestSlotExample({ adoptedHash: "0".repeat(64), license: "generated-original" }),
    ).toThrow(/placeholder/i);
    expect(() =>
      createAudioSfxManifestSlotExample({ adoptedHash: "f".repeat(64), license: "generated-original" }),
    ).toThrow(/placeholder/i);

    const modelSlot = createModel3dManifestSlotExample({
      adoptedHash: modelHash,
      license: "proprietary-generated",
    });
    const sfxSlot = createAudioSfxManifestSlotExample({
      adoptedHash: sfxHash,
      license: "proprietary-generated",
    });
    const parsedManifest = AssetsManifestSchema.parse({
      schemaVersion: 1,
      slots: [modelSlot, sfxSlot],
    });
    expect(parsedManifest.slots).toHaveLength(2);
    expect(parsedManifest.slots[0]?.kind).toBe("model3d");
    expect(parsedManifest.slots[1]?.kind).toBe("audio");

    // Raw manifest with kind: "sfx" must still fail strict schema validation
    expect(
      AssetsManifestSchema.safeParse({
        schemaVersion: 1,
        slots: [{ ...sfxSlot, kind: "sfx" }],
      }).success,
    ).toBe(false);
  });

  it("formats field-scoped, budget-capped hints without echoing user data or emitting zero placeholder hashes", () => {
    const expHint = formatExperienceProbeSchemaHint(["experienceProbe", "metric"]);
    expect(expHint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    expect(expHint).toContain("metric.equals");
    expect(expHint).toContain("until.condition.value");
    expect(expHint).toContain("holdMs");
    expect(expHint).toContain("final wait step");
    expect(expHint).toContain("12000ms");
    expect(expHint).toContain(JSON.stringify(CREATOR_EXPERIENCE_PROBE_EXAMPLE));
    expect(formatExperienceProbeSchemaHint(["experienceProbe", "desktop", 0, "until", "condition", "value"]).length)
      .toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);

    const genUnifiedHint = formatGenerate3dModelSchemaHint({
      surface: "unified",
      fieldPath: "/stylePreset",
      mentionsStylePreset: true,
    });
    expect(genUnifiedHint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    expect(genUnifiedHint).toContain("process_3d_actor");
    expect(genUnifiedHint).toContain('"action":"generate_3d_model"');
    expect(genUnifiedHint).toContain('"waitSeconds":0');
    expect(genUnifiedHint).toContain("articulated-vehicle");

    const genLegacyHint = formatGenerate3dModelSchemaHint({
      surface: "legacy",
      fieldPath: "/assetProfile",
      mentionsAssetProfile: true,
    });
    expect(genLegacyHint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    expect(genLegacyHint).not.toContain('"action":"generate_3d_model"');
    expect(genLegacyHint).toContain('"assetProfile":"articulated-vehicle"');

    const manifestHint = formatAssetsManifestSchemaHint(["slots", 0, "kind"]);
    expect(manifestHint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    expect(manifestHint).toContain('{"schemaVersion":1,"slots":[]}');
    expect(manifestHint).toContain('kind:"audio"');
    expect(manifestHint).toContain('kind":"model3d"');
    expect(manifestHint).not.toContain("0".repeat(64));

    const audioProcHint = formatAudioOrMediaEnumHint({
      operation: "audio.procedural",
      surface: "unified",
      fieldPath: "/preset",
    });
    expect(audioProcHint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    for (const preset of AUDIO_PRESETS) {
      expect(audioProcHint).toContain(preset);
    }

    const resumeHint = formatAudioOrMediaEnumHint({
      operation: "asset.resume_media",
      surface: "unified",
      fieldPath: "/kind",
    });
    expect(resumeHint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    for (const kind of MediaOperationKindSchema.options) {
      expect(resumeHint).toContain(kind);
    }

    const sensitiveKey = "USER_SECRET_THAT_IS_ALSO_A_VALID_IDENTIFIER";
    const pbrSearchHint = formatPbrMaterialSchemaHint({
      operation: "asset.search_pbr_materials",
      fieldPath: "/type",
    });
    expect(pbrSearchHint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    expect(pbrSearchHint).toContain('"action":"search_pbr_materials"');
    expect(pbrSearchHint).toContain("material|hdri|decal|terrain");

    const pbrFetchHint = formatPbrMaterialSchemaHint({
      operation: "asset.fetch_pbr_material",
      fieldPath: "/resolution",
    });
    expect(pbrFetchHint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    expect(pbrFetchHint).toContain('"action":"fetch_pbr_material"');
    expect(pbrFetchHint).toContain('"assetId":"Asphalt033"');
    expect(pbrFetchHint).toContain("1K|2K");

    for (const hint of [
      formatExperienceProbeSchemaHint(["experienceProbe", "desktop", 0, sensitiveKey]),
      formatAssetsManifestSchemaHint(["slots", 0, sensitiveKey]),
      formatGenerate3dModelSchemaHint({ fieldPath: `/${sensitiveKey}` }),
      formatAudioOrMediaEnumHint({ operation: "audio.sfx", fieldPath: `/${sensitiveKey}` }),
      formatPbrMaterialSchemaHint({ operation: "asset.search_pbr_materials", fieldPath: `/${sensitiveKey}` }),
      formatPbrMaterialSchemaHint({ operation: "asset.fetch_pbr_material", fieldPath: `/${sensitiveKey}` }),
    ]) {
      expect(hint).not.toContain(sensitiveKey);
    }

    // Engine JSON-file selector attaches hints ONLY on matching fields
    expect(formatCreatorJsonFileSchemaHint("design-constraints.json", ["experienceProbe", "desktop", 0])).toBe(
      formatExperienceProbeSchemaHint(["experienceProbe", "desktop", 0]),
    );
    expect(formatCreatorJsonFileSchemaHint("design-constraints.json", ["regressionProbes", 0, "metric"])).toBe(
      formatExperienceProbeSchemaHint(["regressionProbes", 0, "metric"]),
    );
    expect(formatCreatorJsonFileSchemaHint("design-constraints.json", ["gameTitle"])).toBeNull();
    expect(formatCreatorJsonFileSchemaHint("src/assets.manifest.json", ["slots", 0, "kind"])).toBe(manifestHint);
    expect(formatCreatorJsonFileSchemaHint("src/config.json", ["values", "speed"])).toBeNull();
  });

  it("gives a bounded, executable action probe on design validation errors", () => {
    const hint = formatCreatorJsonFileSchemaHint("design-constraints.json", ["actionProbes", 0, "outcome"]);
    expect(hint).toContain("actionProbes");
    expect(hint!.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    const example = JSON.parse(hint!.slice(hint!.indexOf("{")));
    expect(ActionProbesSchema.parse([example])[0]?.outcome).toBeDefined();
  });

  it("validates inflate_image_to_3d config schema, outputPath sandbox, and budget-capped schema hint", () => {
    expect(InflateImageTo3DConfigSchema.parse({ preset: "sign", widthMeters: 1.5, orient: "upright" })).toMatchObject({
      preset: "sign",
      widthMeters: 1.5,
      orient: "upright",
    });
    expect(InflateImageTo3DConfigSchema.safeParse({ widthMeters: 1, heightMeters: 1 }).success).toBe(false);
    expect(InflateImageTo3DConfigSchema.safeParse({ thicknessMeters: 0.03, relativeThickness: 0.5 }).success).toBe(false);
    expect(InflateImageTo3DConfigSchema.safeParse({ widthMeters: 0 }).success).toBe(false);
    expect(InflateImageTo3DConfigSchema.safeParse({ preset: "unknown" }).success).toBe(false);

    expect(assertInflate3DModelsOutputPath("assets/models/neon-sign.glb")).toBe("assets/models/neon-sign.glb");
    expect(assertInflate3DModelsOutputPath("assets/neon-sign.glb")).toBe("assets/neon-sign.glb");
    expect(assertInflate3DModelsOutputPath("./assets/props/neon-sign.glb")).toBe("assets/props/neon-sign.glb");
    expect(() => assertInflate3DModelsOutputPath("src/neon-sign.glb")).toThrow(/inside assets\//);
    expect(() => assertInflate3DModelsOutputPath("assets/art-source/neon-sign.glb")).toThrow(/art-source\//);
    expect(() => assertInflate3DModelsOutputPath("assets/models/neon-sign.png")).toThrow(/\.glb/);
    expect(() => assertInflate3DModelsOutputPath("../assets/models/neon-sign.glb")).toThrow();

    const payload = buildInflateImageTo3dToolCallPayload("unified");
    expect(payload).toEqual({
      action: "inflate_image_to_3d",
      inputPath: "assets/props/neon-sign.png",
      outputPath: "assets/models/neon-sign.glb",
      preset: "sign",
    });

    const sensitiveKey = "TOP_SECRET_INFLATE_FIELD";
    const hint = formatInflateImageTo3dSchemaHint({ fieldPath: `/${sensitiveKey}` });
    expect(hint.length).toBeLessThanOrEqual(MAX_CREATOR_SCHEMA_HINT_CHARS);
    expect(hint).toContain('"action":"inflate_image_to_3d"');
    expect(hint).toContain(".glb path under assets/ and outside art-source/");
    expect(hint).not.toContain("under assets/models/");
    expect(hint).toContain("assets/models/neon-sign.glb");
    for (const preset of INFLATE_3D_PRESETS) {
      expect(hint).toContain(preset);
    }
    expect(hint).not.toContain(sensitiveKey);
  });
});
