import { EXPERIENCE_PROBE_RULE, playableCheckRule, renderCreationRules, scopeMediaGuidance } from "@pressmake/protocol";
import { formatCreatorMediaLimits, readCreatorMediaLimits, type AiRepairFeedback, type ProjectMeta, type TurnCommand } from "@pressmake/protocol";

export type PromptToolSurface = "unified" | "legacy";
export type PromptTurnKind = "create" | "edit" | "repair";

export interface BuildSystemPromptOptions {
  toolSurface?: PromptToolSurface;
  turnKind?: PromptTurnKind;
  /** Injects the fixed Creator natural-language reporting constraint into Layer 1 (stable prefix). */
  creatorReporting?: boolean;
  mediaPolicy?: ProjectMeta["mediaPolicy"];
  creatorRequests?: readonly string[];
}

export const CREATOR_REPORTING_PROMPT_BLOCK =
  "In 3-5 sentences in the user's language, describe play, controls and limits. Omit file://, paths, source filenames, function names and internal gate fields.";

export function buildCreatorReportingPromptBlock(): string {
  return CREATOR_REPORTING_PROMPT_BLOCK;
}

export function resolvePromptToolSurface(explicit?: PromptToolSurface): PromptToolSurface {
  if (explicit === "unified" || explicit === "legacy") return explicit;
  const envVal =
    typeof process !== "undefined" ? process.env?.PRESSMAKE_TOOL_SURFACE?.trim().toLowerCase() : undefined;
  if (envVal === "legacy") return "legacy";
  return "unified";
}

export function promptToolRef(
  surface: PromptToolSurface,
  legacyName: string,
  unifiedName: string,
  action?: string,
): string {
  if (surface === "legacy") return legacyName;
  return action ? `${unifiedName} (action: "${action}")` : unifiedName;
}

function isSkillGuidanceBlock(block: string): boolean {
  const trimmed = block.trimStart();
  return (
    trimmed.startsWith("## Project Craft Skills") ||
    trimmed.startsWith("<pressmake-gameplay-archetype") ||
    trimmed.startsWith("<pressmake-look-spec") ||
    trimmed.includes("\n## Project Craft Skills")
  );
}

function buildStableContractLayer(project: ProjectMeta, includeCreatorReporting = false): string {
  return [
    `Create "${project.name}" (${project.engineId}).`,
    "Use ONLY the provided workspace tools. Host owns sandboxing, version isolation, builds and real play verification. Never weaken tests or fake evidence.",
    "Preserve customInstructions, artDirection, lockedRules, regressionProbes, creatorRequest, media limits, seeded reset, IDs, config and host observation.",
    includeCreatorReporting ? CREATOR_REPORTING_PROMPT_BLOCK : "",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildAssetGuidance(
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

function buildProjectGuidance(project: ProjectMeta, surface: PromptToolSurface, turnKind: PromptTurnKind): string {
  const creating = turnKind === "create";
  const verify = promptToolRef(surface, "pressmake_playtest_candidate", "pressmake_verify", "playtest_candidate");
  const blank = project.skeletonId === "blank";
  const engine = project.engineId === "godot-4"
    ? "Keep the Godot export bridge JavaScriptBridge.get_interface('__PRESSMAKE_GODOT__') and its snapshot/command lifecycle."
    : project.engineId === "three-3d"
      ? creating
        ? blank
          ? "Optional imports include three/webgpu and three/tsl. Blank offers mountOriginalThreeGame with selfManagedWorld: true. Bind the actual gameplay canvas, scene and camera for observation."
          : "Preserve the template's rendering, input and live editing. For optional presentation helpers see @pressmake/three-runtime."
        : blank ? "Keep rendering observable." : "Three.js 3D template edit invariants: keep rendering observable."
      : creating
        ? "Phaser supports procedural drawing, sprites and custom effects. Optional helpers include AudioDirector, Juice2D and createStageDirectEditBridge."
        : "Phaser 2D edit invariants: preserve the authored controls and simulation.";
  if (!creating) return [
    "Edit-mode invariants: Preserve approved plan scope, edits, features and directorSpec.verificationChecklist.",
    engine,
    `Retest changes and restart via ${verify}.`,
  ].join("\n");
  return [
    blank ? "Develop an original game around the creator's idea." : "Preserve the template's working features, creator edits and approved genreAnchor, progressionArc and assetPlan.",
    "Preserve every requested mode, number, unit and exclusion. Follow approved plans. Treat unapproved director suggestions as adjustable defaults. Leave empty locks empty.",
    "You own the scene tree, main loop, camera, lighting, exposure, shaders, UI style and asset production. Make the next action clear and its effect immediate.",
    engine,
    project.engineId === "phaser-2d" || project.engineId === "three-3d"
      ? "Prefer built-ins. Request reviewed modules via voxa.project.json dependencyRequests. Only use approved locks. Never install."
      : "",
    "Check real desktop and touch inputs, visible outcomes, clean repeated restarts, errors and performance. Inspect the action frame, fix gaps and recheck.",
    playableCheckRule(surface).text,
  ].filter(Boolean).join("\n");
}

interface AssembledSystemPromptLayers {
  readonly layer1: string;
  readonly layer2Static: string;
  readonly layer2Skills: string;
  readonly layer3Dynamic: string;
  readonly systemPrompt: string;
}

function assembleSystemPromptLayers(
  project: ProjectMeta,
  constraintsBlock: string,
  extraSystemPromptBlocks: readonly string[] = [],
  options?: BuildSystemPromptOptions,
): AssembledSystemPromptLayers {
  const toolSurface = resolvePromptToolSurface(options?.toolSurface);
  const turnKind: PromptTurnKind = options?.turnKind ?? "create";
  const isPhaser2d = project.engineId === "phaser-2d";
  const is2dAssetCapable =
    isPhaser2d ||
    (project.engineId === "godot-4" &&
      !project.archetypeId?.includes("3d") &&
      project.skeletonId !== "puzzle-room-3d" &&
      project.skeletonId !== "forward-plus-3d" &&
      project.lookPreset !== "godot-forward-plus");
  const creatorRequests = options?.creatorRequests ?? [];
  const requests = options?.mediaPolicy ? [] : creatorRequests;
  const media = readCreatorMediaLimits(requests.join("\n"), options?.mediaPolicy ?? project.mediaPolicy);

  const skillBlocks: string[] = [];
  const dynamicExtraBlocks: string[] = [];
  let includeProbe = turnKind === "create" && project.skeletonId === "blank";
  let includeCreatorReporting = Boolean(options?.creatorReporting);
  for (const rawBlock of extraSystemPromptBlocks) {
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;
    if (trimmed === CREATOR_REPORTING_PROMPT_BLOCK) {
      includeCreatorReporting = true;
      continue;
    }
    if (trimmed === EXPERIENCE_PROBE_RULE.text) {
      includeProbe = true;
      continue;
    }
    if (isSkillGuidanceBlock(trimmed)) {
      skillBlocks.push(scopeMediaGuidance(trimmed, media.blocked, options?.mediaPolicy ?? project.mediaPolicy));
    } else {
      dynamicExtraBlocks.push(trimmed);
    }
  }

  // Layer 1: Stable safety / quality / contract prefix
  const layer1 = buildStableContractLayer(project, includeCreatorReporting);

  // Layer 2: Engine + turn-scoped guidance + scoped skill guidance
  const layer2StaticParts = [
    buildProjectGuidance(project, toolSurface, turnKind),
    turnKind === "create" ? buildAssetGuidance(toolSurface, is2dAssetCapable, media) : "",
  ].filter(Boolean);
  const layer2Static = layer2StaticParts.join("\n\n");
  const layer2Skills = skillBlocks.join("\n\n");
  const layer2 = [...layer2StaticParts, ...skillBlocks].filter(Boolean).join("\n\n");

  // Layer 3: Per-turn dynamic context (design constraints, pending media, dynamic hints)
  // The orchestrator carries the baseline first and the current request last.
  // Suppress only its exact serialized record when the user turn already owns it.
  const original = creatorRequests[0];
  const repeatedRecord = "\nOriginal creator request (preserve this record; apply later requested changes): " + original + "\n";
  let constraints = constraintsBlock;
  if ((turnKind === "create" || turnKind === "repair") && original && creatorRequests.length > 1 &&
      original === creatorRequests.at(-1) && constraintsBlock.startsWith("## Versioned Design Constraints (")) {
    // Older sealed scaffolds used the full brief for both generated fields.
    constraints = constraints.replace(repeatedRecord, "\n")
      .replace("\nCore Fantasy: " + original + "\nCore Loop: ", "\nCore Loop: ");
  }
  const layer3Dynamic = [
    formatCreatorMediaLimits(requests, options?.mediaPolicy ?? project.mediaPolicy),
    constraints.trim(),
    includeProbe ? renderCreationRules([{ source: "core", ...EXPERIENCE_PROBE_RULE }]).text : "",
    ...dynamicExtraBlocks,
  ]
    .filter(Boolean)
    .join("\n\n");

  const systemPrompt = [layer1, layer2, layer3Dynamic].filter(Boolean).join("\n\n");
  return {
    layer1,
    layer2Static,
    layer2Skills,
    layer3Dynamic,
    systemPrompt,
  };
}

/**
 * Assembles the system prompt in 3 KV-cache-friendly layers:
 * 1. Stable safety, quality, determinism, and lock contract prefix
 * 2. Engine, turn-kind-scoped workflow, and invoked skill guidance
 * 3. Per-turn dynamic context (design constraints, pending media, dynamic hints)
 */
export function buildSystemPrompt(
  project: ProjectMeta,
  constraintsBlock: string,
  extraSystemPromptBlocks: readonly string[] = [],
  options?: BuildSystemPromptOptions,
): string {
  return assembleSystemPromptLayers(project, constraintsBlock, extraSystemPromptBlocks, options).systemPrompt;
}

export function buildUserPrompt(command: Extract<TurnCommand, { kind: "create" | "edit" }>): string {
  const parts: string[] = [command.prompt];
  if (command.kind === "edit" && command.selectedObject) {
    parts.push(
      `\n[Selected Object]\nsceneId=${command.selectedObject.sceneId} objectId=${command.selectedObject.objectId} kind=${command.selectedObject.kind} label="${command.selectedObject.label}"`,
    );
  }
  if (command.kind === "edit" && command.annotations?.length) {
    const notes = command.annotations
      .map(
        (a) =>
          `- #${a.id} (${a.bounds.x.toFixed(2)},${a.bounds.y.toFixed(2)} ${a.bounds.w.toFixed(2)}x${a.bounds.h.toFixed(2)}): ${a.note}`,
      )
      .join("\n");
    parts.push(`\n[Canvas Annotations]\n${notes}`);
  }
  return parts.join("\n");
}

export function buildRepairPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  feedback: AiRepairFeedback,
): string {
  const detailsBlock = feedback.details.slice(0, 12).map((d) => `- ${d}`).join("\n");
  return [
    `Automatic self-repair attempt #${feedback.round} for your previous change ("${buildUserPrompt(command)}").`,
    `Stage failed: ${feedback.stage}`,
    `Summary: ${feedback.summary}`,
    detailsBlock ? `Diagnostics:\n${detailsBlock}` : "",
    "Inspect the workspace files, fix the root cause without weakening safety or breaking restart/determinism, and keep locked rules in design-constraints.json intact.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function buildResumeInterruptedPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  resumeFromCandidateSourceRev: string,
): string {
  return [
    buildUserPrompt(command),
    `[Resumed Interrupted Progress From Candidate Snapshot ${resumeFromCandidateSourceRev.slice(0, 12)}]`,
    "The workspace is pre-populated with files already written before the previous run was stopped or interrupted. Inspect existing files first, preserve valid work already on disk, and continue finishing the requested changes without rewriting completed files from scratch.",
  ].join("\n\n");
}

export function buildResumeRepairPrompt(
  command: Extract<TurnCommand, { kind: "create" | "edit" }>,
  feedback: AiRepairFeedback,
  resumeFromCandidateSourceRev?: string,
): string {
  const detailsBlock = feedback.details.slice(0, 12).map((d) => `- ${d}`).join("\n");
  return [
    buildUserPrompt(command),
    resumeFromCandidateSourceRev
      ? `[Targeted Resume From Failed Candidate Snapshot ${resumeFromCandidateSourceRev.slice(0, 12)}]`
      : "[Targeted Repair From Previous Failure Diagnosis]",
    "The workspace is pre-populated with the exact files from the previous failed candidate (no unverified draft was committed). Repair directly on top of these files instead of rewriting from scratch.",
    `Stage failed: ${feedback.stage}`,
    `Summary: ${feedback.summary}`,
    detailsBlock ? `Diagnostics:\n${detailsBlock}` : "",
    "Preserve fixed-timestep determinism, restart/state-reset behavior, and keep locked rules in design-constraints.json intact.",
  ]
    .filter(Boolean)
    .join("\n\n");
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

function roundRatio(numerator: number, denominator: number): number {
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

export interface AuditSystemPromptBudgetParams {
  project: ProjectMeta;
  constraintsBlock: string;
  extraSystemPromptBlocks?: readonly string[];
  options?: BuildSystemPromptOptions;
  userPrompt?: string | readonly string[];
  toolSchemas?: string | readonly string[];
  repeatedContext?: string | readonly string[];
  previousTurnBlocks?: readonly string[];
  minRepeatBlockBytes?: number;
}

export interface SystemPromptBudgetAudit {
  systemPrompt: string;
  layers: {
    layer1: string;
    layer2Static: string;
    layer2Skills: string;
    layer3Dynamic: string;
  };
  breakdown: PromptBudgetBreakdown;
}

/**
 * Builds the exact system prompt and returns its reproducible `PromptBudgetBreakdown`
 * by cleanly separating static platform instructions (Layer 1 + Layer 2 static workflow)
 * from stage-scoped dynamic docs (invoked skills + Layer 3 constraints/hints).
 */
export function auditSystemPromptBudget(
  params: AuditSystemPromptBudgetParams,
): SystemPromptBudgetAudit {
  const assembled = assembleSystemPromptLayers(
    params.project,
    params.constraintsBlock,
    params.extraSystemPromptBlocks ?? [],
    params.options,
  );
  const breakdown = computePromptBudgetBreakdown({
    staticPlatformInstructions: [assembled.layer1, assembled.layer2Static].filter(Boolean),
    stageDynamicDocs: [assembled.layer2Skills, assembled.layer3Dynamic].filter(Boolean),
    ...(params.userPrompt !== undefined ? { userPrompt: params.userPrompt } : {}),
    ...(params.toolSchemas !== undefined ? { toolSchemas: params.toolSchemas } : {}),
    ...(params.repeatedContext !== undefined ? { repeatedContext: params.repeatedContext } : {}),
    ...(params.previousTurnBlocks !== undefined ? { previousTurnBlocks: params.previousTurnBlocks } : {}),
    ...(params.minRepeatBlockBytes !== undefined ? { minRepeatBlockBytes: params.minRepeatBlockBytes } : {}),
  });

  return {
    systemPrompt: assembled.systemPrompt,
    layers: {
      layer1: assembled.layer1,
      layer2Static: assembled.layer2Static,
      layer2Skills: assembled.layer2Skills,
      layer3Dynamic: assembled.layer3Dynamic,
    },
    breakdown,
  };
}

export interface PromptBudgetComparison {
  baselineStaticBytes: number;
  candidateStaticBytes: number;
  staticBytesDelta: number;
  /** Positive ratio indicating reduction in staticPlatformInstructionsBytes (e.g. 0.55 = 55% smaller). */
  staticBytesReductionRatio: number;
  baselinePlatformOverheadBytes: number;
  candidatePlatformOverheadBytes: number;
  platformOverheadReductionRatio: number;
  baselineTotalBytes: number;
  candidateTotalBytes: number;
  totalBytesDelta: number;
  staticShareRatioDelta: number;
  /** True when candidate cuts staticPlatformInstructionsBytes by >= 50% vs baseline. */
  meetsFiftyPercentStaticReductionTarget: boolean;
}

/**
 * Compares a baseline vs candidate `PromptBudgetBreakdown` to deterministically quantify
 * static platform instruction tax reductions (e.g. Wave 1C >= 50% reduction gate).
 */
export function comparePromptBudgetBreakdowns(
  baseline: PromptBudgetBreakdown,
  candidate: PromptBudgetBreakdown,
): PromptBudgetComparison {
  const staticBytesDelta = candidate.staticPlatformInstructionsBytes - baseline.staticPlatformInstructionsBytes;
  const staticBytesReductionRatio = roundRatio(
    baseline.staticPlatformInstructionsBytes - candidate.staticPlatformInstructionsBytes,
    baseline.staticPlatformInstructionsBytes,
  );
  const baselinePlatformOverheadBytes =
    baseline.staticPlatformInstructionsBytes + baseline.toolSchemasBytes;
  const candidatePlatformOverheadBytes =
    candidate.staticPlatformInstructionsBytes + candidate.toolSchemasBytes;
  const platformOverheadReductionRatio = roundRatio(
    baselinePlatformOverheadBytes - candidatePlatformOverheadBytes,
    baselinePlatformOverheadBytes,
  );
  const totalBytesDelta = candidate.totalMeasuredBytes - baseline.totalMeasuredBytes;
  const staticShareRatioDelta = Number((candidate.staticShareRatio - baseline.staticShareRatio).toFixed(6));

  return {
    baselineStaticBytes: baseline.staticPlatformInstructionsBytes,
    candidateStaticBytes: candidate.staticPlatformInstructionsBytes,
    staticBytesDelta,
    staticBytesReductionRatio,
    baselinePlatformOverheadBytes,
    candidatePlatformOverheadBytes,
    platformOverheadReductionRatio,
    baselineTotalBytes: baseline.totalMeasuredBytes,
    candidateTotalBytes: candidate.totalMeasuredBytes,
    totalBytesDelta,
    staticShareRatioDelta,
    meetsFiftyPercentStaticReductionTarget:
      baseline.staticPlatformInstructionsBytes > 0 && staticBytesReductionRatio >= 0.5,
  };
}
