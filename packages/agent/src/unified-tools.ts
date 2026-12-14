import {
  AssetOriginModeSchema,
  AssetProductionTrackSchema,
  BlenderJobModeSchema,
  BlenderLibraryRecipeIdSchema,
  DEFAULT_BLENDER_MAX_OUTPUT_BYTES,
  EnvironmentArchetypeSchema,
  EnvironmentLodTierSchema,
  EnvironmentSlotColliderKindSchema,
  MAX_BLENDER_OUTPUT_BYTES,
} from "@pressmake/protocol";
import type {
  CodexDynamicToolSpec,
  UnifiedHostToolCallbacks,
  UnifiedHostToolContext,
} from "./host-tools.js";
import {
  DEFAULT_TOOL_SURFACE,
  LEGACY_TO_UNIFIED_TOOL_MAP,
  QUARANTINED_UNIFIED_TOOL_NAMES,
  resolveToolSurface,
  type HostToolSurface,
} from "./legacy-compat-quarantine.js";
import { DEFAULT_OPERATION_REGISTRY } from "./operation-registry.js";
import { getBuiltinProviderDefinition } from "./provider-registry.js";
import type { AudioIntentReasonCode } from "./audio-intent-policy.js";

export { DEFAULT_TOOL_SURFACE, LEGACY_TO_UNIFIED_TOOL_MAP, resolveToolSurface, type HostToolSurface };

export const UNIFIED_TOOL_NAMES = QUARANTINED_UNIFIED_TOOL_NAMES;

export type UnifiedToolName = (typeof UNIFIED_TOOL_NAMES)[number];

export type ContextToolAction = "stage_context" | "blender_status" | "blender_capabilities" | "art_kit_list";

export type AssetReadOnlyAction =
  | "library_search"
  | "search_pbr_materials"
  | "check_pixel_art"
  | "inspect_glb";
export type AssetWriteAction =
  | "library_use"
  | "library_import"
  | "fetch_pbr_material"
  | "generate_image"
  | "generate_ui_skin"
  | "process_image"
  | "generate_3d_model"
  | "generate_3d_prop"
  | "inflate_image_to_3d"
  | "compile_environment_asset"
  | "run_blender_asset_job"
  | "generate_kitbash"
  | "materialize_art_kit"
  | "process_3d_actor"
  | "blend_to_glb"
  | "create_vfx_recipe"
  | "resume_media";
export type AssetToolAction = AssetReadOnlyAction | AssetWriteAction;

export type AudioToolAction = "procedural" | "sfx" | "music" | "tts";
export type VerifyToolAction = "playtest_candidate" | "play_session" | "simulate";
export type PlanToolAction = "ask_questionnaire" | "submit_plan";
export type GodotToolAction = "status" | "run_headless" | "export_web";

export const CONTEXT_TOOL_ACTIONS: readonly ContextToolAction[] = [
  "stage_context",
  "blender_status",
  "blender_capabilities",
  "art_kit_list",
];

export const ASSET_READ_ONLY_ACTIONS: readonly AssetReadOnlyAction[] = [
  "library_search",
  "search_pbr_materials",
  "check_pixel_art",
  "inspect_glb",
];

export const ASSET_CORE_WRITE_ACTIONS: readonly AssetWriteAction[] = [
  "library_use",
  "library_import",
  "fetch_pbr_material",
  "process_image",
  "generate_3d_prop",
  "inflate_image_to_3d",
  "compile_environment_asset",
  "run_blender_asset_job",
  "generate_kitbash",
  "materialize_art_kit",
  "process_3d_actor",
  "blend_to_glb",
  "create_vfx_recipe",
];

export const COMPILE_ENVIRONMENT_ASSET_ACTION = "compile_environment_asset" as const;
export const COMPILE_ENVIRONMENT_ASSET_TOOL_NAME = "compile_environment_asset" as const;
export const BLENDER_CAPABILITIES_ACTION = "blender_capabilities" as const;
export const BLENDER_CAPABILITIES_TOOL_NAME = "blender_capabilities" as const;
export const RUN_BLENDER_ASSET_JOB_ACTION = "run_blender_asset_job" as const;
export const RUN_BLENDER_ASSET_JOB_TOOL_NAME = "run_blender_asset_job" as const;

export const BLENDER_CAPABILITIES_UNIFIED_DOC =
  "`blender_capabilities` (probe controlled host Blender availability, glTF exporter, sandbox isolation mode `library-only|os-sandbox-verified|unavailable`, supported parametric recipes, concurrency & wall-clock budget)";

export const RUN_BLENDER_ASSET_JOB_UNIFIED_DOC =
  "`run_blender_asset_job` (controlled Track B Blender 3D asset production job via `parametric-library` or `sandboxed-script` when OS sandbox is verified; fail-closed with Track A `compile_environment_asset` fallback guidance when unavailable)";

export const BLENDER_CAPABILITIES_INPUT_PROPERTIES: Readonly<Record<string, Record<string, unknown>>> =
  Object.freeze({
    verifySandbox: {
      type: "boolean",
      description:
        "blender_capabilities: optional flag requesting active OS sandbox verification probe.",
    },
  });

export const RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES: Readonly<Record<string, Record<string, unknown>>> =
  Object.freeze({
    jobId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "run_blender_asset_job: optional deterministic job ID (auto-generated if omitted).",
    },
    slotId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "run_blender_asset_job: target asset slot ID (defaults output to assets/blender/<slotId>/).",
    },
    mode: {
      type: "string",
      enum: [...BlenderJobModeSchema.options],
      description:
        'run_blender_asset_job: controlled Blender job mode ("parametric-library" in library-only/os-sandbox-verified, or "sandboxed-script" strictly in os-sandbox-verified).',
    },
    originMode: {
      type: "string",
      enum: [...AssetOriginModeSchema.options],
      description:
        'run_blender_asset_job: provenance mode ("strict-original" | "platform-licensed"; auto-locked to "strict-original" in strict zero-external-asset projects).',
    },
    seed: {
      type: "integer",
      description: "run_blender_asset_job: deterministic integer seed for reproducible geometry.",
    },
    recipeId: {
      type: "string",
      enum: [...BlenderLibraryRecipeIdSchema.options],
      description:
        "run_blender_asset_job: required for mode=\"parametric-library\" (hero-sports-car-lod0 | hero-character-rigged | architectural-facade-block | street-prop-hero | terrain-cliff-setpiece).",
    },
    recipeParams: {
      type: "object",
      description: "run_blender_asset_job: optional parameter bag for the selected parametric library recipe.",
    },
    scriptSource: {
      type: "string",
      description:
        'run_blender_asset_job: sandboxed Blender script source (only permitted when sandboxMode === "os-sandbox-verified"; hashed to scriptSourceSha256 if omitted).',
    },
    scriptSourceSha256: {
      type: "string",
      minLength: 64,
      maxLength: 64,
      description:
        'run_blender_asset_job: SHA-256 hex digest of scriptSource (required for mode="sandboxed-script").',
    },
    inputAssetHashes: {
      type: "object",
      additionalProperties: { type: "string" },
      description: "run_blender_asset_job: optional map of input asset relative path to content hash.",
    },
    lodTargets: {
      type: "object",
      description:
        "run_blender_asset_job: optional LOD triangle budgets ({ lod0MaxTris, lod1MaxTris, lod2MaxTris, preserveArticulatedNodes }).",
      properties: {
        lod0MaxTris: { type: "integer", minimum: 1, maximum: 200_000 },
        lod1MaxTris: { type: "integer", minimum: 1, maximum: 200_000 },
        lod2MaxTris: { type: "integer", minimum: 1, maximum: 200_000 },
        preserveArticulatedNodes: { type: "boolean" },
      },
    },
    preserveNodes: {
      type: "array",
      maxItems: 256,
      items: { type: "string", minLength: 1, maxLength: 200 },
      description: "run_blender_asset_job: optional articulated node names to preserve (e.g. Wheel_FL/FR/RL/RR).",
    },
    wallClockLimitSec: {
      type: "integer",
      minimum: 30,
      maximum: 600,
      description: "run_blender_asset_job: wall-clock execution budget in seconds (30-600, default 180).",
    },
    maxOutputBytes: {
      type: "integer",
      minimum: 1,
      maximum: MAX_BLENDER_OUTPUT_BYTES,
      description: `run_blender_asset_job: maximum output artifact bytes (default ${DEFAULT_BLENDER_MAX_OUTPUT_BYTES}).`,
    },
    offlineOnly: {
      type: "boolean",
      description: "run_blender_asset_job: enforce offline-only execution (default true).",
    },
    outputDir: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description:
        "run_blender_asset_job: optional safe workspace-relative output directory under assets/ (defaults to assets/blender/<slotId>).",
    },
  });

export const COMPILE_ENVIRONMENT_ASSET_UNIFIED_DOC =
  "`compile_environment_asset` (zero-Blender offline deterministic 3D environment GLB compiler: street-block/road-corridor/terrain-chunk/signage-kit/landmark-prop/foliage-cluster with embedded PBR PNGs, LODs & collision manifest)";

export const COMPILE_ENVIRONMENT_ASSET_INPUT_PROPERTIES: Readonly<Record<string, Record<string, unknown>>> =
  Object.freeze({
    orderId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "compile_environment_asset: optional deterministic order ID (defaults to derived slot order ID).",
    },
    slotId: {
      type: "string",
      minLength: 1,
      maxLength: 120,
      description: "compile_environment_asset: target environment slot ID (writes to assets/env/<slotId>/ by default).",
    },
    archetype: {
      type: "string",
      enum: [...EnvironmentArchetypeSchema.options],
      description:
        "compile_environment_asset: environment archetype (street-block | road-corridor | terrain-chunk | landmark-prop | signage-kit | foliage-cluster).",
    },
    originMode: {
      type: "string",
      enum: [...AssetOriginModeSchema.options],
      description:
        'compile_environment_asset: provenance mode ("strict-original" | "platform-licensed"; automatically locked to "strict-original" in strict zero-external-asset projects).',
    },
    track: {
      type: "string",
      enum: [...AssetProductionTrackSchema.options],
      description: 'compile_environment_asset: production track (defaults to "zero-blender").',
    },
    seed: {
      type: "integer",
      description: "compile_environment_asset: deterministic integer seed for reproducible geometry & PBR maps.",
    },
    dimensionsMeters: {
      type: "object",
      description: "compile_environment_asset: target real-world dimensions in meters { width, height, depth }.",
      properties: {
        width: { type: "number", exclusiveMinimum: 0, maximum: 10_000 },
        height: { type: "number", exclusiveMinimum: 0, maximum: 10_000 },
        depth: { type: "number", exclusiveMinimum: 0, maximum: 10_000 },
      },
      required: ["width", "height", "depth"],
    },
    styleIntent: {
      type: "string",
      minLength: 1,
      maxLength: 500,
      description:
        "compile_environment_asset: architectural/biome style intent driving realistic PBR palette, wetness, and nocturnal lighting.",
    },
    materialHints: {
      type: "array",
      maxItems: 24,
      items: { type: "string", minLength: 1, maxLength: 120 },
      description: "compile_environment_asset: optional material cue keywords (e.g. wet-asphalt, concrete, basalt).",
    },
    lodBudget: {
      type: "object",
      description:
        "compile_environment_asset: optional LOD triangle & texture resolution caps ({ near0to30mMaxTris, mid30to120mMaxTris, far120mPlusMaxTris, nearTextureSize, midTextureSize, farTextureSize }).",
      properties: {
        near0to30mMaxTris: { type: "integer", minimum: 1, maximum: 2_000_000 },
        mid30to120mMaxTris: { type: "integer", minimum: 1, maximum: 1_000_000 },
        far120mPlusMaxTris: { type: "integer", minimum: 1, maximum: 500_000 },
        nearTextureSize: { type: "integer", minimum: 64, maximum: 4096 },
        midTextureSize: { type: "integer", minimum: 64, maximum: 4096 },
        farTextureSize: { type: "integer", minimum: 64, maximum: 4096 },
      },
    },
    colliderKind: {
      type: "string",
      enum: [...EnvironmentSlotColliderKindSchema.options],
      description:
        'compile_environment_asset: optional collider kind override ("none"|"box"|"heightfield"|"spline-ribbon"|"trimesh").',
    },
    variantCount: {
      type: "integer",
      minimum: 1,
      maximum: 16,
      description:
        "compile_environment_asset: number of structural building/tree variants (street-block defaults to >=3 distinct prototypes).",
    },
    strictZeroExternalAssets: {
      type: "boolean",
      description:
        "compile_environment_asset: enforce 100% offline procedural geometry + embedded PBR textures with zero external assets.",
    },
    streetLayout: {
      type: "object",
      description:
        "compile_environment_asset: optional street/road dimensions ({ roadWidthMeters, sidewalkWidthMeters, buildingStoriesMin, buildingStoriesMax, storefrontDepthMeters }).",
      properties: {
        roadWidthMeters: { type: "number", exclusiveMinimum: 0, maximum: 200 },
        sidewalkWidthMeters: { type: "number", minimum: 0, maximum: 50 },
        buildingStoriesMin: { type: "integer", minimum: 1, maximum: 120 },
        buildingStoriesMax: { type: "integer", minimum: 1, maximum: 120 },
        storefrontDepthMeters: { type: "number", exclusiveMinimum: 0, maximum: 100 },
      },
    },
    terrainLayout: {
      type: "object",
      description:
        "compile_environment_asset: optional terrain parameters ({ nearGridSpacingMeters, farGridSpacingMeters, cliffHeightMeters, hasWaterfall, hasRiverbank }).",
      properties: {
        nearGridSpacingMeters: { type: "number", exclusiveMinimum: 0, maximum: 100 },
        farGridSpacingMeters: { type: "number", exclusiveMinimum: 0, maximum: 500 },
        cliffHeightMeters: { type: "number", minimum: 0, maximum: 2000 },
        hasWaterfall: { type: "boolean" },
        hasRiverbank: { type: "boolean" },
      },
    },
    outputDir: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description:
        "compile_environment_asset: optional safe workspace-relative output directory under assets/ (defaults to assets/env/<slotId>).",
    },
    lodTiers: {
      type: "array",
      minItems: 1,
      maxItems: 3,
      items: { type: "string", enum: [...EnvironmentLodTierSchema.options] },
      description:
        'compile_environment_asset: optional subset of LOD tiers to compile (defaults to ["near-0-30m", "mid-30-120m", "far-120m-plus"]).',
    },
  });

function mergeInputProperties(
  props: Record<string, Record<string, unknown>>,
  additions: Readonly<Record<string, Record<string, unknown>>>,
  docTag: string,
): void {
  for (const [key, propSchema] of Object.entries(additions)) {
    if (!Object.hasOwn(props, key)) {
      props[key] = structuredClone(propSchema);
      continue;
    }
    const existing = { ...props[key] };
    if (Array.isArray(existing.enum) && Array.isArray(propSchema.enum)) {
      existing.enum = Array.from(new Set([...existing.enum, ...propSchema.enum]));
    }
    if (typeof propSchema.description === "string") {
      const existingDesc = typeof existing.description === "string" ? existing.description : "";
      if (!existingDesc.includes(docTag)) {
        existing.description = existingDesc ? `${existingDesc} | ${propSchema.description}` : propSchema.description;
      }
    }
    props[key] = existing;
  }
}

function appendUnifiedDoc(description: string, actionName: string, docSnippet: string): string {
  if (description.includes(actionName)) return description;
  return description.endsWith(".")
    ? `${description.slice(0, -1)}; ${docSnippet}.`
    : `${description}; ${docSnippet}.`;
}

function augmentUnifiedSpecsWithEnvironmentCompiler(
  specs: CodexDynamicToolSpec[],
  ctx: UnifiedToolAvailability,
): CodexDynamicToolSpec[] {
  if (ctx.mode === "text") return specs;
  return specs.map((spec) => {
    if (spec.name === "pressmake_context") {
      const cloned = structuredClone(spec);
      const props = (cloned.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
      const actionProp = props.action;
      const existingEnum = Array.isArray(actionProp?.enum) ? [...actionProp.enum] : [];
      if (!existingEnum.includes(BLENDER_CAPABILITIES_ACTION)) {
        const statusIdx = existingEnum.indexOf("blender_status");
        if (statusIdx >= 0) {
          existingEnum.splice(statusIdx + 1, 0, BLENDER_CAPABILITIES_ACTION);
        } else {
          existingEnum.push(BLENDER_CAPABILITIES_ACTION);
        }
        if (actionProp) {
          actionProp.enum = existingEnum;
        }
      }
      mergeInputProperties(props, BLENDER_CAPABILITIES_INPUT_PROPERTIES, BLENDER_CAPABILITIES_ACTION);
      cloned.inputSchema.properties = props;
      cloned.description = appendUnifiedDoc(
        cloned.description,
        BLENDER_CAPABILITIES_ACTION,
        BLENDER_CAPABILITIES_UNIFIED_DOC,
      );
      return cloned;
    }

    if (spec.name !== "pressmake_asset" || ctx.mode !== "execute") return spec;
    const cloned = structuredClone(spec);
    const props = (cloned.inputSchema.properties ?? {}) as Record<string, Record<string, unknown>>;
    const actionProp = props.action;
    const existingEnum = Array.isArray(actionProp?.enum) ? [...actionProp.enum] : [];
    if (!existingEnum.includes(COMPILE_ENVIRONMENT_ASSET_ACTION)) {
      const inflateIdx = existingEnum.indexOf("inflate_image_to_3d");
      if (inflateIdx >= 0) {
        existingEnum.splice(inflateIdx + 1, 0, COMPILE_ENVIRONMENT_ASSET_ACTION);
      } else {
        existingEnum.push(COMPILE_ENVIRONMENT_ASSET_ACTION);
      }
    }
    if (!existingEnum.includes(RUN_BLENDER_ASSET_JOB_ACTION)) {
      const envIdx = existingEnum.indexOf(COMPILE_ENVIRONMENT_ASSET_ACTION);
      if (envIdx >= 0) {
        existingEnum.splice(envIdx + 1, 0, RUN_BLENDER_ASSET_JOB_ACTION);
      } else {
        existingEnum.push(RUN_BLENDER_ASSET_JOB_ACTION);
      }
    }
    if (actionProp) {
      actionProp.enum = existingEnum;
    }
    mergeInputProperties(props, COMPILE_ENVIRONMENT_ASSET_INPUT_PROPERTIES, COMPILE_ENVIRONMENT_ASSET_ACTION);
    mergeInputProperties(props, RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES, RUN_BLENDER_ASSET_JOB_ACTION);
    cloned.inputSchema.properties = props;
    cloned.description = appendUnifiedDoc(
      cloned.description,
      COMPILE_ENVIRONMENT_ASSET_ACTION,
      COMPILE_ENVIRONMENT_ASSET_UNIFIED_DOC,
    );
    cloned.description = appendUnifiedDoc(
      cloned.description,
      RUN_BLENDER_ASSET_JOB_ACTION,
      RUN_BLENDER_ASSET_JOB_UNIFIED_DOC,
    );
    return cloned;
  });
}

export const UNIFIED_READ_ONLY_TOOLS: ReadonlySet<string> = new Set<UnifiedToolName>([
  "pressmake_context",
  "pressmake_asset",
  "pressmake_plan",
  "pressmake_godot",
]);

export const UNIFIED_WRITE_ONLY_TOOLS: ReadonlySet<string> = new Set<UnifiedToolName>([
  "pressmake_audio",
  "pressmake_tuning",
  "pressmake_verify",
]);

const UNIFIED_TOOL_NAME_SET: ReadonlySet<string> = new Set<string>(UNIFIED_TOOL_NAMES);

export type UnifiedAudioProviderInfo = {
  providerId?: string | undefined;
  providerName?: string | undefined;
  protocol?: string | undefined;
  intentState?: "usable" | "unavailable" | "built-in" | undefined;
  reasonCode?: AudioIntentReasonCode | undefined;
  userNotice?: string | undefined;
};

export type UnifiedToolAvailability = {
  mode: UnifiedHostToolContext["mode"];
  blockedMediaKinds?: UnifiedHostToolContext["blockedMediaKinds"];
  engineId?: string | undefined;
  toolSurface?: HostToolSurface | undefined;
  audioProviders?:
    | {
        sfx?: UnifiedAudioProviderInfo | null | undefined;
        music?: UnifiedAudioProviderInfo | null | undefined;
      }
    | undefined;
  callbacks?:
    | (Partial<Record<keyof UnifiedHostToolCallbacks, unknown>> & {
        godot?: { probeStatus?: unknown; runHeadless?: unknown; exportWeb?: unknown } | undefined;
        toolSurface?: HostToolSurface | undefined;
      })
    | undefined;
};

export interface ResolvedHostToolDispatch {
  unifiedToolName: UnifiedToolName;
  action?: string;
  legacyToolName: string;
  legacyArgs: Record<string, unknown>;
  readOnly: boolean;
}

export function isUnifiedToolName(name: string): name is UnifiedToolName {
  return UNIFIED_TOOL_NAME_SET.has(name);
}

export function listUnifiedHostToolNames(): string[] {
  return [...UNIFIED_TOOL_NAMES];
}

/**
 * Godot 4 is an optional engine plugin. Expose Godot tools ONLY for godot-4 projects
 * (or when Godot callbacks are explicitly wired without a non-Godot web engineId).
 */
export function isGodotToolEnabled(ctx: Pick<UnifiedToolAvailability, "engineId" | "callbacks">): boolean {
  if (ctx.engineId !== undefined) {
    return ctx.engineId === "godot-4";
  }
  return Boolean(ctx.callbacks?.godot);
}

/**
 * Projects the high-cohesion unified intent-level tool catalog directly from the
 * single authoritative `DEFAULT_OPERATION_REGISTRY` (zero duplicate schema catalogs!).
 */
export function buildUnifiedHostTools<T extends UnifiedToolAvailability>(ctx: T): CodexDynamicToolSpec[] {
  return augmentUnifiedSpecsWithEnvironmentCompiler(DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(ctx), ctx);
}

function isProceduralAudioProvider(info: UnifiedAudioProviderInfo | null | undefined): boolean {
  return info?.protocol === "procedural-wav" || info?.providerId === "pressmake-procedural";
}

function extractRegisteredActionEnum(spec: CodexDynamicToolSpec): string[] {
  const props = spec.inputSchema.properties as Record<string, { enum?: unknown }> | undefined;
  const rawEnum = props?.action?.enum;
  if (!Array.isArray(rawEnum)) return [];
  return rawEnum.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/**
 * Formats concise, dynamic system prompt guidance listing ONLY the unified host tools
 * and `action` values actually registered for this turn's mode, engine, and wired callbacks.
 */
export function formatUnifiedToolGuidance<T extends UnifiedToolAvailability>(ctx: T): string {
  if (ctx.mode === "text" || resolveToolSurface(ctx.toolSurface ?? ctx.callbacks?.toolSurface) !== "unified") {
    return "";
  }
  const specs = buildUnifiedHostTools(ctx);
  if (specs.length === 0) {
    return "";
  }
  const lines: string[] = [
    `[Registered Press Make Unified Tools (${ctx.mode === "plan" ? "Plan Mode — Read-Only" : "Execute Mode"})]`,
    "Call ONLY these registered host tools with an exact listed `action` value (do not call undeclared legacy tool names):",
  ];
  for (const spec of specs) {
    const actions = extractRegisteredActionEnum(spec);
    if (spec.name === "pressmake_tuning") {
      lines.push("- `pressmake_tuning`: atomically update `src/config.json` via `{ patch }`.");
      continue;
    }
    const actionList = actions.map((action) => `"${action}"`).join(", ");
    if (spec.name === "pressmake_verify" && actions.includes("play_session")) {
      lines.push(
        `- \`pressmake_verify\`: actions = ${actionList} (for "play_session", also pass \`sessionAction: "open"|"act"|"inspect"|"capture"|"close"\`).`,
      );
      continue;
    }
    if (spec.name === "pressmake_audio") {
      lines.push(`- \`pressmake_audio\`: actions = ${actionList} (requires \`outputPath\`).`);
      lines.push("  - `providerId` 可指定服务商。外部音频不可用或任务未完成时，如实报告状态。内置试听须由用户在音频工坊明确操作。");
      const hasSfx = actions.includes("sfx");
      const hasMusic = actions.includes("music");
      const sfxInfo = ctx.audioProviders?.sfx;
      const musicInfo = ctx.audioProviders?.music;
      const sfxUnavailable = !ctx.blockedMediaKinds?.includes("sfx") && sfxInfo?.intentState === "unavailable";
      const musicUnavailable = !ctx.blockedMediaKinds?.includes("music") && musicInfo?.intentState === "unavailable";
      const hasExternalSfx =
        hasSfx &&
        !sfxUnavailable &&
        (ctx.audioProviders === undefined
          ? true
          : Boolean(sfxInfo) && !isProceduralAudioProvider(sfxInfo));
      const hasExternalMusic =
        hasMusic &&
        !musicUnavailable &&
        (ctx.audioProviders === undefined
          ? true
          : Boolean(musicInfo) && !isProceduralAudioProvider(musicInfo));
      if (hasExternalSfx || hasExternalMusic) {
        const activeAudioActions = [
          ...(hasExternalMusic ? ["`music`"] : []),
          ...(hasExternalSfx ? ["`sfx`"] : []),
        ].join(" + ");
        const providerNames = Array.from(
          new Set(
            [
              hasExternalMusic
                ? (musicInfo?.providerName ?? getBuiltinProviderDefinition(musicInfo?.providerId ?? "")?.displayName)
                : undefined,
              hasExternalSfx
                ? (sfxInfo?.providerName ?? getBuiltinProviderDefinition(sfxInfo?.providerId ?? "")?.displayName)
                : undefined,
            ].filter((name): name is string => Boolean(name)),
          ),
        );
        const providerNote = providerNames.length > 0 ? `（${providerNames.join(" / ")}）` : "";
        const assetPlan =
          hasExternalMusic && hasExternalSfx
            ? "生成 1 首循环 BGM 与 3–5 个核心交互/战斗音效"
            : hasExternalMusic
              ? "生成 1 首循环 BGM"
              : "生成 3–5 个核心交互/战斗音效";
        const threeBridgeHint =
          ctx.engineId === "three-3d"
            ? "，并通过 `@pressmake/three-runtime` 的 `createThreeAudioBridge`（搭配 `fallbackSynth` 与 `getAudioTelemetry()`）统一接入"
            : "";
        lines.push(
          `  - 当前已接入外部音效/音乐生成服务${providerNote}。开发游戏时使用 \`pressmake_audio\`（${activeAudioActions}）${assetPlan}，按返回格式保存至 \`assets/audio/\`${threeBridgeHint}。`,
        );
        lines.push(
          "  - 严禁静默降级：若外部音频生成失败、超时或处于等待/待确认状态，禁止自行改用 `procedural` 或 `providerId=\"pressmake-procedural\"` 替代；必须如实回报状态，等待用户检查服务商连接或明确选择「试用内置音效/音乐」。",
        );
      }
      if (sfxUnavailable || musicUnavailable) {
        const unavailableParts = [
          ...(sfxUnavailable
            ? [sfxInfo?.userNotice || `${sfxInfo?.providerName ?? sfxInfo?.providerId ?? "外部音频服务商"} 音效暂不可用。请检查服务商连接，或选择「试用内置音效」。`]
            : []),
          ...(musicUnavailable
            ? [musicInfo?.userNotice || `${musicInfo?.providerName ?? musicInfo?.providerId ?? "外部音频服务商"} 音乐暂不可用。请检查服务商连接，或选择「试用内置音乐」。`]
            : []),
        ];
        lines.push(
          `  - 外部音频配置当前不可用：${unavailableParts.join(" ")} 严禁擅自调用 \`procedural\` 或 \`providerId="pressmake-procedural"\` 静默替代，必须停止并如实告知用户。`,
        );
      } else if (ctx.blockedMediaKinds?.includes("sfx") && ctx.blockedMediaKinds.includes("music")) {
        lines.push("  - 按创作者的要求使用程序合成或获准的现有音频。");
      } else if (!hasExternalSfx && !hasExternalMusic) {
        const threeFallbackHint =
          ctx.engineId === "three-3d"
            ? "（或通过 `createThreeAudioBridge` + `combatJuice` 内置程序化合成）"
            : "";
        lines.push(
          `  - 当前未接入外部音频生成服务，请使用 \`procedural\` 动作（\`.wav\` 输出）或 Web Audio${threeFallbackHint}合成基础音效与循环配乐。`,
        );
      }
      continue;
    }
    if (spec.name === "pressmake_plan") {
      lines.push(`- \`pressmake_plan\`: actions = ${actionList} (read-only planning workflow).`);
      continue;
    }
    lines.push(`- \`${spec.name}\`: actions = ${actionList}.`);
  }
  if (ctx.mode === "execute") {
    const godot = ctx.engineId === "godot-4";
    const grayboxTarget = godot ? "a runnable playable scene" : "a compiling, playable graybox (`src/main.ts`)";
    const keepCompilingTarget = godot ? "Keep the project runnable" : "Keep `src/main.ts` compiling";
    lines.push(
      "",
      "[Progressive Live-Growth Workflow (60-Second First Playable)]",
      `- Aim for ${grayboxTarget} in the first few edits (~60s). Start with the genre's main action, a readable outcome, and restart. When a playable template exists, evolve it in place.`,
      ctx.blockedMediaKinds?.length
        ? `- ${keepCompilingTarget} between coherent edit batches. Follow the creator’s media restrictions throughout.`
        : `- ${keepCompilingTarget} between coherent edit batches, and hot-swap async generated assets one-by-one with a fallback.`,
    );
    if (!godot) {
      lines.push("- A ready candidate can fill an empty Game stage. An occupied stage offers the next candidate for the player to switch to. Media progress and visual readiness are separate from verified input and restart.");
      if (specs.some((spec) => spec.name === "pressmake_verify" && extractRegisteredActionEnum(spec).includes("play_session"))) {
        lines.push("- After a coherent shell-written batch, use `pressmake_verify` with `action: \"play_session\"` and `sessionAction: \"open\"` to offer an explicit preview. Exercise the main action and restart, then finish the normal verification before sealing.");
      }
    }
  }
  return lines.join("\n");
}

/**
 * Resolves a unified intent tool invocation directly through the canonical `OperationRegistry`,
 * returning its underlying handler name, normalized arguments, and read-only boundary classification.
 * Returns `null` when `toolName` is not one of the unified intent tools (allowing quarantined legacy compat).
 */
export function resolveUnifiedToolDispatch(
  toolName: string,
  rawArgs: Record<string, unknown>,
): ResolvedHostToolDispatch | null {
  if (
    toolName === BLENDER_CAPABILITIES_TOOL_NAME ||
    (toolName === "pressmake_context" && rawArgs.action === BLENDER_CAPABILITIES_ACTION)
  ) {
    const { action: _action, ...restArgs } = rawArgs;
    return {
      unifiedToolName: "pressmake_context",
      action: BLENDER_CAPABILITIES_ACTION,
      legacyToolName: BLENDER_CAPABILITIES_TOOL_NAME,
      legacyArgs: restArgs,
      readOnly: true,
    };
  }
  if (
    toolName === COMPILE_ENVIRONMENT_ASSET_TOOL_NAME ||
    (toolName === "pressmake_asset" && rawArgs.action === COMPILE_ENVIRONMENT_ASSET_ACTION)
  ) {
    const { action: _action, ...restArgs } = rawArgs;
    return {
      unifiedToolName: "pressmake_asset",
      action: COMPILE_ENVIRONMENT_ASSET_ACTION,
      legacyToolName: COMPILE_ENVIRONMENT_ASSET_TOOL_NAME,
      legacyArgs: restArgs,
      readOnly: false,
    };
  }
  if (
    toolName === RUN_BLENDER_ASSET_JOB_TOOL_NAME ||
    (toolName === "pressmake_asset" && rawArgs.action === RUN_BLENDER_ASSET_JOB_ACTION)
  ) {
    const { action: _action, ...restArgs } = rawArgs;
    return {
      unifiedToolName: "pressmake_asset",
      action: RUN_BLENDER_ASSET_JOB_ACTION,
      legacyToolName: RUN_BLENDER_ASSET_JOB_TOOL_NAME,
      legacyArgs: restArgs,
      readOnly: false,
    };
  }
  const resolved = DEFAULT_OPERATION_REGISTRY.resolveUnifiedInvocation(toolName, rawArgs);
  if (!resolved || !resolved.legacyToolName) {
    return null;
  }
  return {
    unifiedToolName: resolved.unifiedToolName,
    ...(resolved.action !== undefined ? { action: resolved.action } : {}),
    legacyToolName: resolved.legacyToolName,
    legacyArgs: resolved.normalizedArgs,
    readOnly: resolved.readOnly,
  };
}
