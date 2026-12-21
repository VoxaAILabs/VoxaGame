import type { ProjectMeta, readCreatorMediaLimits } from "@pressmake/protocol";
export type PromptToolSurface = "unified" | "legacy";

export const CREATOR_REPORTING_PROMPT_BLOCK =
  "In 3-5 sentences in the user's language, describe play, controls and limits. Omit file://, paths, source filenames, function names and internal gate fields.";

export function promptToolRef(
  surface: PromptToolSurface,
  legacyName: string,
  unifiedName: string,
  action?: string,
): string {
  if (surface === "legacy") return legacyName;
  return action ? `${unifiedName} (action: "${action}")` : unifiedName;
}

export function buildStableContractLayer(project: Pick<ProjectMeta, "name" | "engineId">, includeCreatorReporting = false): string {
  return [
    `Create "${project.name}" (${project.engineId}).`,
    "Use ONLY the provided workspace tools. Host owns sandboxing, version isolation, builds and real play verification. Never weaken tests or fake evidence.",
    "Preserve customInstructions, artDirection, lockedRules, regressionProbes, creatorRequest, media limits, seeded reset, IDs, config and host observation.",
    includeCreatorReporting ? CREATOR_REPORTING_PROMPT_BLOCK : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function buildAssetGuidance(
  surface: PromptToolSurface,
  is2d: boolean,
  media: ReturnType<typeof readCreatorMediaLimits>,
): string {
  if (media.proceduralArtOnly) return "";
  const asset = (legacy: string, action: string) => promptToolRef(surface, legacy, "pressmake_asset", action);
  const audio = (legacy: string, action: string) => promptToolRef(surface, legacy, "pressmake_audio", action);
  const library = asset("pressmake_library_search", "library_search");
  const options = [
    library,
    ...(is2d && !media.blocked.includes("image") ? [asset("pressmake_generate_image", "generate_image")] : []),
    ...(!is2d && !media.blocked.includes("model3d") ? [asset("pressmake_generate_3d_model", "generate_3d_model")] : []),
    ...(!media.blocked.includes("sfx") ? [audio("pressmake_generate_sfx", "sfx")] : []),
    ...(surface === "legacy" && !media.blocked.includes("music") ? [audio("pressmake_generate_music", "music")] : []),
  ];
  return [
    is2d
      ? `2D asset production: optional ${asset("pressmake_image_process", "process_image")} supports normalize_frames, make_tileable and derive_pbr.`
      : `Check actual mesh and articulation with ${asset("pressmake_process_3d_actor", "process_3d_actor")}.`,
    options.length ? `Optional sources, only when authorized and available: ${options.join(", ")}.` : "",
    `Collect slow jobs via ${asset("pressmake_resume_media_operation", "resume_media")}. Check loading against src/assets.manifest.json.`,
  ].filter(Boolean).join("\n");
}

const UTF8_ENCODER = new TextEncoder();

export function measureUtf8Bytes(text: string): number {
  if (!text) return 0;
  return UTF8_ENCODER.encode(text).byteLength;
}

/**
 * Reproducible token estimate from UTF-8 byte length (ceil(bytes / 4)).
 * Provides a deterministic cross-run metric independent of provider tokenizer drift.
 */
export function estimatePromptTokensFromBytes(bytes: number): number {
  if (!Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

function normalizePromptTextParts(input?: string | readonly string[]): string[] {
  if (!input) return [];
  if (typeof input === "string") return input.length > 0 ? [input] : [];
  return input.filter((part) => part.length > 0);
}

function sumUtf8Bytes(parts: readonly string[]): number {
  let total = 0;
  for (const part of parts) {
    total += measureUtf8Bytes(part);
  }
  return total;
}

function extractParagraphBlocks(parts: readonly string[], minBytes: number): string[] {
  const blocks: string[] = [];
  for (const part of parts) {
    for (const raw of part.split(/\r?\n\s*\r?\n/)) {
      const normalized = raw.trim();
      if (normalized && measureUtf8Bytes(normalized) >= minBytes) {
        blocks.push(normalized);
      }
    }
  }
  return blocks;
}

function detectRepeatedContextBytes(
  currentParts: readonly string[],
  previousTurnBlocks: readonly string[] | undefined,
  minRepeatBlockBytes: number,
): number {
  const minBytes = Math.max(1, Math.floor(minRepeatBlockBytes));
  const seen = new Set<string>(extractParagraphBlocks(previousTurnBlocks ?? [], minBytes));
  let repeatedBytes = 0;
  for (const block of extractParagraphBlocks(currentParts, minBytes)) {
    if (seen.has(block)) {
      repeatedBytes += measureUtf8Bytes(block);
    } else {
      seen.add(block);
    }
  }
  return repeatedBytes;
}

export function roundRatio(numerator: number, denominator: number): number {
  if (denominator <= 0) return 0;
  return Number((numerator / denominator).toFixed(6));
}

export interface PromptBudgetBreakdownInput {
  /** Fixed platform/engine/safety/workflow instructions injected regardless of user prompt. */
  staticPlatformInstructions?: string | readonly string[];
  /** Per-stage dynamic docs: invoked skills, look-spec, design constraints, stage evidence, repair diagnostics. */
  stageDynamicDocs?: string | readonly string[];
  /** Original user prompt (plus edit selection/annotations if present). */
  userPrompt?: string | readonly string[];
  /** Serialized tool schemas / tool definitions sent alongside the prompt. */
  toolSchemas?: string | readonly string[];
  /** Explicit repeated context payload re-sent in this turn (counted in both repeatedContextBytes and totalMeasuredBytes). */
  repeatedContext?: string | readonly string[];
  /** Optional prior-turn prompt segments used to auto-detect verbatim repeated blocks without double-counting totalMeasuredBytes. */
  previousTurnBlocks?: readonly string[];
  /** Minimum UTF-8 byte length for a paragraph block to count as repeated context (default 48). */
  minRepeatBlockBytes?: number;
}

export interface PromptBudgetTokenEstimates {
  staticPlatformInstructionsTokens: number;
  stageDynamicDocsTokens: number;
  userPromptTokens: number;
  toolSchemasTokens: number;
  repeatedContextTokens: number;
  totalTokens: number;
}

export interface PromptBudgetBreakdown {
  schemaVersion: 1;
  staticPlatformInstructionsBytes: number;
  stageDynamicDocsBytes: number;
  userPromptBytes: number;
  toolSchemasBytes: number;
  repeatedContextBytes: number;
  totalMeasuredBytes: number;
  /** Fraction in [0, 1] of staticPlatformInstructionsBytes / totalMeasuredBytes. */
  staticShareRatio: number;
  /** Fraction in [0, 1] of (staticPlatformInstructionsBytes + toolSchemasBytes) / totalMeasuredBytes. */
  platformOverheadRatio: number;
  estimatedTokens: PromptBudgetTokenEstimates;
}

/**
 * Pure, reproducible UTF-8 byte & token budget classifier separating:
 * - static platform instructions
 * - stage dynamic docs
 * - verbatim user prompt
 * - tool schemas
 * - repeated context (explicit + verbatim paragraph repeats across turns or within turn)
 */
export function computePromptBudgetBreakdown(
  input: PromptBudgetBreakdownInput,
): PromptBudgetBreakdown {
  const staticParts = normalizePromptTextParts(input.staticPlatformInstructions);
  const dynamicParts = normalizePromptTextParts(input.stageDynamicDocs);
  const userParts = normalizePromptTextParts(input.userPrompt);
  const toolParts = normalizePromptTextParts(input.toolSchemas);
  const explicitRepeatedParts = normalizePromptTextParts(input.repeatedContext);

  const staticPlatformInstructionsBytes = sumUtf8Bytes(staticParts);
  const stageDynamicDocsBytes = sumUtf8Bytes(dynamicParts);
  const userPromptBytes = sumUtf8Bytes(userParts);
  const toolSchemasBytes = sumUtf8Bytes(toolParts);
  const explicitRepeatedBytes = sumUtf8Bytes(explicitRepeatedParts);

  const detectedRepeatedBytes = detectRepeatedContextBytes(
    [...staticParts, ...dynamicParts, ...userParts],
    input.previousTurnBlocks,
    input.minRepeatBlockBytes ?? 48,
  );
  const repeatedContextBytes = explicitRepeatedBytes + detectedRepeatedBytes;

  const totalMeasuredBytes =
    staticPlatformInstructionsBytes +
    stageDynamicDocsBytes +
    userPromptBytes +
    toolSchemasBytes +
    explicitRepeatedBytes;

  const staticShareRatio = roundRatio(staticPlatformInstructionsBytes, totalMeasuredBytes);
  const platformOverheadRatio = roundRatio(
    staticPlatformInstructionsBytes + toolSchemasBytes,
    totalMeasuredBytes,
  );

  return {
    schemaVersion: 1,
    staticPlatformInstructionsBytes,
    stageDynamicDocsBytes,
    userPromptBytes,
    toolSchemasBytes,
    repeatedContextBytes,
    totalMeasuredBytes,
    staticShareRatio,
    platformOverheadRatio,
    estimatedTokens: {
      staticPlatformInstructionsTokens: estimatePromptTokensFromBytes(staticPlatformInstructionsBytes),
      stageDynamicDocsTokens: estimatePromptTokensFromBytes(stageDynamicDocsBytes),
      userPromptTokens: estimatePromptTokensFromBytes(userPromptBytes),
      toolSchemasTokens: estimatePromptTokensFromBytes(toolSchemasBytes),
      repeatedContextTokens: estimatePromptTokensFromBytes(repeatedContextBytes),
      totalTokens: estimatePromptTokensFromBytes(totalMeasuredBytes),
    },
  };
}
