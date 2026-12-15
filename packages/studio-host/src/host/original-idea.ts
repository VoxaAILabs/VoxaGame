import {
  AssetPlanItemSchema, classifyPromptEngineAndDimension, DirectorSpecSchema, hasPositiveKartGameplay,
  OriginalIdeaDirectionSchema, routePromptToArchetype, type EnhancePromptResult,
} from "@pressmake/protocol";
import { z } from "zod";
import {
  planFastFirstPlayable,
  projectFastPlanToOriginalIdeaDirection,
  type FastFirstPlayableDirectorInput,
  type FastFirstPlayablePlan,
} from "../director/fast-first-playable-director.js";

const ProductionBriefSchema = z.object({
  expandedPrompt: z.string().trim().min(1),
  direction: z.unknown().optional(),
});

export function prepareOriginalIdea(result: EnhancePromptResult): EnhancePromptResult & {
  engineId: NonNullable<EnhancePromptResult["engineId"]>;
} {
  const output = result.enhancedPrompt;
  let expandedPrompt = output;
  let direction: EnhancePromptResult["direction"];
  if (output.startsWith("{")) {
    const brief = ProductionBriefSchema.parse(JSON.parse(output));
    expandedPrompt = brief.expandedPrompt;
    direction = readDirectorDirection(brief.direction);
  }
  const intent = classifyPromptEngineAndDimension(result.originalPrompt);
  const fixedDimension = intent.explicitEngine === "phaser-2d" || intent.explicitEngine === "three-3d" ||
    intent.explicitDimension || intent.excludes3D;
  const dimension = fixedDimension ? intent.dimension : direction?.dimension ?? intent.dimension;
  const engineId = intent.explicitEngine ?? (dimension === "3d" ? "three-3d" : "phaser-2d");
  if (direction) {
    const route = routePromptToArchetype(result.originalPrompt);
    const gameplay = hasPositiveKartGameplay(result.originalPrompt) ? "kart-racing"
      : route.archetypeId === "street-racer-3d" && direction.gameplay === "road-racing" ? "road-racing"
      : route.archetypeId === "ocean-skiff-3d" && direction.gameplay === "water-racing" ? "water-racing"
      : "other";
    // Routing metadata is useful to the host. Generated staging and module choices
    // remain suggestions until the creator approves a plan.
    const { openingShot, moduleContract, ...spec } = direction.directorSpec;
    direction = { ...direction, dimension, gameplay, directorSpec: {
      ...spec,
      ...(openingShot ? { openingShot: "Optional framing: " + openingShot } : {}),
      ...(moduleContract ? { moduleContract: "Optional approach: " + moduleContract } : {}),
    } };
  }
  return { ...result, enhancedPrompt: expandedPrompt, engineId, ...(direction ? { direction } : {}) };
}

/**
 * Lightweight zero-LLM fast first-playable entry point for StudioHost / creation flows.
 * Produces a deterministic `FastFirstPlayablePlan` in <10ms alongside the legacy-compatible
 * `EnhancePromptResult` projection, deferring long-form design docs asynchronously.
 */
export function prepareFastOriginalIdea(input: FastFirstPlayableDirectorInput): {
  readonly plan: FastFirstPlayablePlan;
  readonly result: EnhancePromptResult & { engineId: NonNullable<EnhancePromptResult["engineId"]> };
} {
  const plan = planFastFirstPlayable(input);
  const direction = projectFastPlanToOriginalIdeaDirection(plan);
  return {
    plan,
    result: {
      originalPrompt: plan.intentRecord.rawPrompt,
      enhancedPrompt: plan.firstPlayablePromptBlock,
      engineId: plan.engineId,
      direction,
      provider: "local-fast-director",
      modelId: "deterministic-v2b",
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
    },
  };
}

/** Decode the routing fields separately from optional authoring details. */
function readDirectorDirection(value: unknown): EnhancePromptResult["direction"] {
  const parsed = z.record(z.unknown()).safeParse(value);
  if (!parsed.success) return undefined;
  const data = parsed.data;
  const textList = (field: unknown) => Array.isArray(field)
    ? field.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : typeof field === "string" && field.trim() ? [field] : [];
  const directorData = z.record(z.unknown()).safeParse(data.directorSpec);
  const directorSpec: Record<string, unknown> = {};
  if (directorData.success) {
    for (const key of ["openingShot", "paletteAndLighting", "feelAndSecondaryMotion", "moduleContract"] as const) {
      const text = directorData.data[key];
      if (typeof text === "string" && text.trim()) directorSpec[key] = text;
    }
    for (const key of ["landmarksAndLife", "distinctSilhouettes", "verificationChecklist"] as const) {
      directorSpec[key] = textList(directorData.data[key]);
    }
    const assets = directorData.data.assetPlan;
    if (Array.isArray(assets)) {
      directorSpec.assetPlan = assets.slice(0, 64).flatMap((asset) => {
        const data = z.record(z.unknown()).safeParse(asset);
        if (!data.success) return [];
        const item = data.data;
        const candidate = AssetPlanItemSchema.safeParse({
          ...item, targetPath: item.targetPath ?? item.path ?? item.filePath,
        });
        return candidate.success ? [candidate.data] : [];
      });
    }
    if (typeof directorData.data.genreAnchor === "string" && directorData.data.genreAnchor.trim()) {
      directorSpec.genreAnchor = { nativeFun: directorData.data.genreAnchor };
    }
    for (const key of ["genreAnchor", "progressionArc"] as const) {
      const field = DirectorSpecSchema.shape[key].safeParse(directorData.data[key]);
      if (field.success && field.data) directorSpec[key] = field.data;
    }
  }
  const genreAnchor = DirectorSpecSchema.shape.genreAnchor.safeParse(directorSpec.genreAnchor);
  const direction = OriginalIdeaDirectionSchema.safeParse({
    title: typeof data.title === "string" && data.title.trim() ? data.title.trim().slice(0, 80) : "原创游戏",
    dimension: data.dimension,
    gameplay: data.gameplay,
    playerAction: data.playerAction ?? (genreAnchor.success ? genreAnchor.data?.nativeFun : undefined),
    outcome: data.outcome ?? (genreAnchor.success ? genreAnchor.data?.outcome : undefined),
    requirements: textList(data.requirements),
    references: textList(data.references),
    directorSpec,
  });
  return direction.success ? direction.data : undefined;
}
