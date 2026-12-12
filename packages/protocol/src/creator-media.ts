import type { MediaOperationKind } from "./media.js";

const GENERATED_MEDIA_KINDS: readonly MediaOperationKind[] = ["image", "model3d", "music", "sfx", "speech"];
const NO_AI_ASSETS = /(?:不要(?:用|使用)?|不用|不使用|不需要|禁止(?:使用)?|禁用|别用|不生成|无)\s*(?:任何\s*)?AI\s*(?:生成(?:的)?\s*)?(?:素材|资产|媒体)|\b(?:no|without|avoid|do not use|don't use|never use)\s+(?:any\s+)?(?:AI[- ](?:generated\s+)?(?:assets?|media)|AI to generate (?:any )?(?:assets?|media))\b/iu;
const PROCEDURAL_ART_ONLY = /(?:只(?:能|可)?|仅(?:限|用)?|全部(?:用)?)\s*(?:用|使用)?\s*(?:程序(?:化)?|代码)\s*(?:绘制|画图|画)|\b(?:only (?:use )?(?:code[- ]drawn|procedural) (?:art|visuals)|(?:draw|render) (?:all (?:art|visuals) )?(?:in|with) code only)\b/iu;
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

export function readCreatorMediaLimits(prompt: string): {
  blocked: MediaOperationKind[];
  proceduralArtOnly: boolean;
} {
  const proceduralArtOnly = PROCEDURAL_ART_ONLY.test(prompt);
  const blocked = NO_AI_ASSETS.test(prompt) ? [...GENERATED_MEDIA_KINDS] : KIND_EXCLUSION_PATTERNS
    .filter(([kind, pattern]) => (proceduralArtOnly && (kind === "image" || kind === "model3d")) || pattern.test(prompt))
    .map(([kind]) => kind);
  return { blocked, proceduralArtOnly };
}

export function formatCreatorMediaLimits(prompts: readonly string[]): string {
  const limits = prompts.map(readCreatorMediaLimits);
  const blocked = GENERATED_MEDIA_KINDS.filter(kind => limits.some(limit => limit.blocked.includes(kind)));
  if (!blocked.length) return "";
  return [
    `Creator media requirements take precedence over all asset plans, examples and skill guidance. AI generation is prohibited for: ${blocked.join(", ")}.`,
    limits.some(limit => limit.proceduralArtOnly)
      ? "Draw the artwork in code. Use procedural shapes, textures and effects."
      : "Use procedural assets or fitting existing assets within the creator's permissions for those categories.",
  ].join(" ");
}
