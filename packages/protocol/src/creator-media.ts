import type { AssetOriginMode } from "./asset-production.js";
import type { MediaOperationKind } from "./media.js";

const GENERATED_MEDIA_KINDS: readonly MediaOperationKind[] = ["image", "model3d", "music", "sfx", "speech"];
const NO_AI_ASSETS = /(?:不要(?:用|使用)?|不用|不使用|不需要|禁止(?:使用)?|禁用|别用|不生成|无)\s*(?:任何\s*)?AI\s*(?:生成(?:的)?\s*)?(?:素材|资产|媒体)|\b(?:no|without|avoid|do not use|don't use|never use)\s+(?:any\s+)?(?:AI[- ](?:generated\s+)?(?:assets?|media)|AI to generate (?:any )?(?:assets?|media))\b/iu;
const PROCEDURAL_ART_ONLY = /(?:只(?:能|可)?|仅(?:限|用)?|全部(?:用)?)\s*(?:用|使用)?\s*(?:程序(?:化)?|代码)\s*(?:绘制|画图|画)|\b(?:only (?:use )?(?:code[- ]drawn|procedural) (?:art|visuals)|(?:draw|render) (?:all (?:art|visuals) )?(?:in|with) code only)\b/iu;
const STRICT_ZERO_EXTERNAL_ASSETS_RE =
  /(?:不要(?:用|使用|调用)?|不用|不使用|不需要|禁止(?:使用|调用)?|禁用|别(?:用|调用)|不(?:调用|触发|引入|依赖)|无需|无)\s*(?:任何\s*)?(?:外部\s*(?:AI\s*)?(?:3D\s*)?(?:生成(?:的)?\s*)?(?:3D\s*)?(?:模型|素材|资产|资源)|外部\s*3D|外部生模|第三方\s*(?:3D\s*)?(?:模型|素材|资产)|云端\s*(?:3D\s*)?(?:模型|生模|生成)|Voxa\s*3D|Meshy|Tripo)|零外部(?:资产|素材|模型)|纯程序化|纯手写几何|\b(?:(?:no|zero|without|avoid|forbid(?:den)?|prohibit(?:ed)?|ban(?:ned)?|do\s+not\s+(?:use|call|trigger|invoke)|don't\s+(?:use|call|trigger|invoke)|never\s+(?:use|call|trigger|invoke)|skip)\s+(?:any\s+)?(?:external\s+(?:3d\s+)?(?:(?:ai[- ]?)?generated\s+)?(?:3d\s+)?(?:assets?|models?|meshes?|resources?|media)|external\s+3d|third[- ]party\s+(?:3d\s+)?(?:models?|assets?|meshes?)|cloud\s+(?:3d\s+)?(?:models?|assets?|generation)|cloud\s+3d|ai[- ]?generated\s+3d(?:\s+(?:models?|assets?|meshes?))?|voxa\s*3d|meshy|tripo)|zero[- ]external(?:\s+(?:assets?|models?|3d))?|strict[- ]zero[- ]external[- ]assets|pure(?:ly)?\s+procedural(?:\s+(?:geometry|models?|assets?|meshes?|3d))?)\b/iu;
const KIND_EXCLUSIONS: Record<MediaOperationKind, string> = {
  image: "(?:AI\\s*)?生图|图像生成|AI\\s*绘画|(?:AI\\s*)?生成(?:的)?\\s*(?:图片|图像|插画|贴图)|AI\\s*(?:图片|图像|插画|贴图)|(?:AI[- ]generated |generated |AI )?(?:images?|image generation|AI art)|generat(?:e|ing) (?:any )?images?",
  model3d: "生成(?:的)?\\s*3D\\s*模型|AI\\s*(?:生成的?\\s*)?(?:3D\\s*)?模型|(?:AI[- ]generated |generated )3D models?",
  music: "(?:AI\\s*(?:生成的?\\s*)?|生成(?:的)?\\s*)(?:音乐|配乐)|(?:AI[- ]generated |generated )music",
  sfx: "(?:AI\\s*(?:生成的?\\s*)?|生成(?:的)?\\s*)音效|(?:AI[- ]generated |generated )sound effects?",
  speech: "(?:AI\\s*(?:生成的?\\s*)?|生成(?:的)?\\s*)(?:语音|配音)|(?:AI[- ]generated |generated )(?:(?:voice[- ]?overs?)|(?:speech))",
};
const KIND_EXCLUSION_PATTERNS = GENERATED_MEDIA_KINDS.map(kind => [kind, new RegExp(
  `(?:不要|不(?:要)?用|不使用|禁止(?:使用)?|禁用|别(?:用)?|无需|不|无)\\s*(?:任何\\s*)?(?:${KIND_EXCLUSIONS[kind]})|\\b(?:no|without|avoid|do not use|don't use|never use|do not|don't)\\s+(?:any\\s+)?(?:${KIND_EXCLUSIONS[kind]})\\b`, "iu",
)] as const);

export interface CreatorMediaLimits {
  blocked: MediaOperationKind[];
  proceduralArtOnly: boolean;
  /** True when the creator or project explicitly prohibits external/cloud generated 3D models or external assets. */
  strictZeroExternalAssets: boolean;
}

export interface CreatorMediaDesignConstraintsLike {
  strictZeroExternalAssets?: boolean | undefined;
  creatorRequest?: string | undefined;
  customInstructions?: string | undefined;
  userHardConstraints?: readonly string[] | undefined;
  lockedRules?: readonly { statement: string }[] | undefined;
}

export interface ResolveCreatorMediaLimitsInput {
  prompts?: readonly (string | undefined | null)[];
  designConstraints?: CreatorMediaDesignConstraintsLike | null | undefined;
  hardConstraints?: readonly string[] | undefined;
  strictZeroExternalAssets?: boolean | undefined;
  originMode?: AssetOriginMode | undefined;
}

export function readCreatorMediaLimits(prompt: string): CreatorMediaLimits {
  const proceduralArtOnly = PROCEDURAL_ART_ONLY.test(prompt);
  const noAiAssets = NO_AI_ASSETS.test(prompt);
  const explicitZeroExternal = STRICT_ZERO_EXTERNAL_ASSETS_RE.test(prompt);
  const blocked = noAiAssets
    ? [...GENERATED_MEDIA_KINDS]
    : KIND_EXCLUSION_PATTERNS
        .filter(
          ([kind, pattern]) =>
            (proceduralArtOnly && (kind === "image" || kind === "model3d")) ||
            (explicitZeroExternal && kind === "model3d") ||
            pattern.test(prompt),
        )
        .map(([kind]) => kind);
  const strictZeroExternalAssets =
    noAiAssets || proceduralArtOnly || explicitZeroExternal || blocked.includes("model3d");
  return { blocked, proceduralArtOnly, strictZeroExternalAssets };
}

export function resolveCreatorMediaLimits(input: ResolveCreatorMediaLimitsInput): CreatorMediaLimits {
  const textParts: string[] = [];
  for (const prompt of input.prompts ?? []) {
    if (typeof prompt === "string" && prompt.trim()) textParts.push(prompt);
  }
  const dc = input.designConstraints;
  if (dc?.creatorRequest?.trim()) textParts.push(dc.creatorRequest);
  if (dc?.customInstructions?.trim()) textParts.push(dc.customInstructions);
  for (const constraint of dc?.userHardConstraints ?? []) {
    if (constraint.trim()) textParts.push(constraint);
  }
  for (const rule of dc?.lockedRules ?? []) {
    if (rule.statement.trim()) textParts.push(rule.statement);
  }
  for (const constraint of input.hardConstraints ?? []) {
    if (constraint.trim()) textParts.push(constraint);
  }

  const parsed = textParts.map(readCreatorMediaLimits);
  const proceduralArtOnly = parsed.some((limit) => limit.proceduralArtOnly);
  const forcedZeroExternal =
    input.strictZeroExternalAssets === true ||
    dc?.strictZeroExternalAssets === true ||
    input.originMode === "strict-original";
  const strictZeroExternalAssets =
    forcedZeroExternal || parsed.some((limit) => limit.strictZeroExternalAssets);
  const blocked = GENERATED_MEDIA_KINDS.filter(
    (kind) =>
      (strictZeroExternalAssets && kind === "model3d") ||
      parsed.some((limit) => limit.blocked.includes(kind)),
  );
  return { blocked, proceduralArtOnly, strictZeroExternalAssets };
}

export function formatCreatorMediaLimits(
  prompts: readonly string[],
  opts?: Omit<ResolveCreatorMediaLimitsInput, "prompts">,
): string {
  const limits = resolveCreatorMediaLimits({ prompts, ...opts });
  const { blocked, proceduralArtOnly, strictZeroExternalAssets } = limits;
  if (!blocked.length && !strictZeroExternalAssets) return "";
  return [
    `Creator media requirements take precedence over all asset plans, examples and skill guidance. AI generation is prohibited for: ${blocked.join(", ")}.`,
    proceduralArtOnly
      ? "Draw the artwork in code. Use procedural shapes, textures and effects."
      : strictZeroExternalAssets
        ? "External generated 3D models are strictly prohibited: use ONLY local Blender (run_blender_asset_job in parametric-library or sandboxed-script mode), local compile_environment_asset, or native Three.js geometry."
        : "Use procedural assets or fitting existing assets within the creator's permissions for those categories.",
  ].join(" ");
}
