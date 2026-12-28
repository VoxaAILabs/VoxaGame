import { blockedMediaKinds, proceduralAudioBlocked, renderCreationRules, type CreationDepthMode } from "@pressmake/protocol";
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

export type ContextToolAction = "describe_action" | "stage_context" | "blender_status" | "blender_capabilities" | "art_kit_list";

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
  "describe_action",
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

export {
  BLENDER_CAPABILITIES_UNIFIED_DOC,
  RUN_BLENDER_ASSET_JOB_UNIFIED_DOC,
  BLENDER_CAPABILITIES_INPUT_PROPERTIES,
  RUN_BLENDER_ASSET_JOB_INPUT_PROPERTIES,
  COMPILE_ENVIRONMENT_ASSET_UNIFIED_DOC,
  COMPILE_ENVIRONMENT_ASSET_INPUT_PROPERTIES,
} from "./operation-registry.js";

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
  bootstrapDepth?: CreationDepthMode | undefined;
  refinement?: boolean | undefined;
  mode: UnifiedHostToolContext["mode"];
  mediaPolicy?: import("@pressmake/protocol").CreatorMediaPolicy | undefined;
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
        audioProviders?: UnifiedHostToolCallbacks["audioProviders"];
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
  return DEFAULT_OPERATION_REGISTRY.buildUnifiedToolSpecs(ctx);
}

function isProceduralAudioProvider(info: UnifiedAudioProviderInfo | null | undefined): boolean {
  return info?.intentState === "built-in" || info?.protocol === "procedural-wav" || info?.providerId === "pressmake-procedural";
}

function extractRegisteredActionEnum(spec: CodexDynamicToolSpec): string[] {
  const props = spec.inputSchema.properties as Record<string, { enum?: unknown }> | undefined;
  const rawEnum = props?.action?.enum;
  if (!Array.isArray(rawEnum)) return [];
  return rawEnum.filter((item): item is string => typeof item === "string" && item.length > 0);
}

/** Tool schemas own the action catalog. Supply only turn-specific availability and media policy. */
export function formatUnifiedToolGuidance<T extends UnifiedToolAvailability>(ctx: T): string {
  if (ctx.mode === "text" || resolveToolSurface(ctx.toolSurface ?? ctx.callbacks?.toolSurface) !== "unified") {
    return "";
  }
  const specs = buildUnifiedHostTools(ctx);
  if (specs.length === 0) {
    return "";
  }
  const names = specs.map(spec => "`" + spec.name + "`").join(", ");
  const lines = [ctx.mode === "plan"
    ? "[Plan Mode — Read-Only] " + names
    : "[Registered Press Make Unified Tools (Execute Mode)] " + names];
  if (ctx.mode === "execute" && ctx.engineId === "three-3d" && ctx.bootstrapDepth &&
      specs.some(spec => spec.name === "pressmake_verify" && extractRegisteredActionEnum(spec).includes("playtest_candidate"))) {
    lines.push("Run playtest_candidate on the first working loop before polishing. Opening a play session alone only checks startup.");
  }
  const blocked = blockedMediaKinds(ctx.mediaPolicy, ctx.blockedMediaKinds);
  const localMusic = !proceduralAudioBlocked(ctx.mediaPolicy, "music");
  const localSfx = !proceduralAudioBlocked(ctx.mediaPolicy, "sfx");
  if (!localMusic || !localSfx) {
    lines.push("创作者已禁止本地合成" + (!localMusic && !localSfx ? "音乐和音效" : localMusic ? "音效" : "音乐") + "。");
  }
  for (const spec of specs) {
    if (spec.name === "pressmake_audio") {
      const actions = extractRegisteredActionEnum(spec);
      const hasSfx = actions.includes("sfx");
      const hasMusic = actions.includes("music");
      const providers = ctx.audioProviders ?? ctx.callbacks?.audioProviders;
      const sfxInfo = providers?.sfx;
      const musicInfo = providers?.music;
      const sfxUnavailable = !blocked.includes("sfx") && sfxInfo?.intentState === "unavailable";
      const musicUnavailable = !blocked.includes("music") && musicInfo?.intentState === "unavailable";
      const hasExternalSfx =
        hasSfx &&
        !sfxUnavailable &&
        (providers === undefined
          ? true
          : Boolean(sfxInfo) && !isProceduralAudioProvider(sfxInfo));
      const hasExternalMusic =
        hasMusic &&
        !musicUnavailable &&
        (providers === undefined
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
        lines.push(`当前已接入外部音效/音乐生成服务${providerNote}。按体验和授权选用 ${activeAudioActions}，保存至 \`assets/audio/\`。`);
      }
      if (hasExternalSfx || hasExternalMusic || sfxUnavailable || musicUnavailable) {
        lines.push("外部音频未完成或失败时保留原任务，如实报告并继续其他工作。禁止静默切换服务，内置试听由用户明确选择。");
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
          "外部音频配置当前不可用：" + unavailableParts.join(" "),
        );
      } else if (!actions.includes("procedural")) {
        continue;
      } else if (blocked.includes("sfx") && blocked.includes("music")) {
        lines.push("  - 按创作者的要求使用程序合成或获准的现有音频。");
      } else if (!hasExternalSfx && !hasExternalMusic) {
        lines.push("当前未接入外部音频生成服务。可按需使用 \`procedural\` 或 Web Audio。");
      }
    }
  }
  return renderCreationRules([{ source: "tools", id: "tools.availability", text: lines.join("\n") }]).text;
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
  const resolved = DEFAULT_OPERATION_REGISTRY.resolveAnyInvocation(toolName, rawArgs);
  if (!resolved || resolved.viaQuarantinedLegacySurface) return null;
  const handler = resolved.legacyToolName ?? resolved.operation.directInvocationName;
  if (!handler) return null;
  return {
    unifiedToolName: resolved.unifiedToolName,
    ...(resolved.action !== undefined ? { action: resolved.action } : {}),
    legacyToolName: handler,
    legacyArgs: resolved.normalizedArgs,
    readOnly: resolved.readOnly,
  };
}
