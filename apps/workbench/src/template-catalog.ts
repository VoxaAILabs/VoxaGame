import { CANONICAL_TEMPLATE_CATALOG, routePromptToArchetype } from "@pressmake/protocol";
import type { WorkbenchLocale } from "./i18n.js";
import type { StudioEngineCatalogItem, StudioTemplateCatalogItem } from "./types.js";

export { routePromptToArchetype };

export const FALLBACK_TEMPLATE_CATALOG: readonly StudioTemplateCatalogItem[] = CANONICAL_TEMPLATE_CATALOG;

const LEGACY_TEMPLATE_NAME_ALIASES: Readonly<Record<string, readonly string[]>> = {
  "unbound-nightline": ["霓虹雨夜"],
  "runespire-vale": ["Runespire Vale"],
};

export function resolveLocalizedTemplateName(
  tpl: Pick<StudioTemplateCatalogItem, "name" | "nameZh">,
  locale: WorkbenchLocale = "zh-CN",
): string {
  return locale === "en-US" ? tpl.name : tpl.nameZh;
}

/**
 * Returns the localized display name for a project created with a canonical template's
 * default name, while always preserving any user-customized project name verbatim.
 */
export function resolveDisplayedProjectName(
  project: { readonly name: string; readonly skeletonId?: string } | null | undefined,
  locale: WorkbenchLocale = "zh-CN",
  catalog: readonly StudioEngineCatalogItem[] = [],
): string {
  if (!project) return "VoxaGame";
  const rawName = project.name;
  const trimmed = rawName.trim();
  if (!trimmed) return rawName;
  const tpl = findCatalogTemplateBySkeleton(catalog, project.skeletonId);
  if (!tpl) return rawName;
  const canonicalNames = [
    tpl.name,
    tpl.nameZh,
    ...(LEGACY_TEMPLATE_NAME_ALIASES[tpl.skeletonId] ?? []),
  ];
  const isDefaultTemplateName = canonicalNames.some(
    (candidate) => candidate.trim().toLowerCase() === trimmed.toLowerCase(),
  );
  return isDefaultTemplateName ? resolveLocalizedTemplateName(tpl, locale) : rawName;
}

export function resolveTemplatesForEngine(
  catalog: readonly StudioEngineCatalogItem[],
  engineId: "phaser-2d" | "three-3d" | "godot-4",
): StudioTemplateCatalogItem[] {
  const matched = catalog.find((e) => e.engineId === engineId);
  if (matched?.templates && matched.templates.length > 0) {
    return [...matched.templates];
  }
  return FALLBACK_TEMPLATE_CATALOG.filter((t) => t.engineId === engineId);
}

export function findCatalogTemplateBySkeleton(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): StudioTemplateCatalogItem | undefined {
  if (!skeletonId || skeletonId === "blank") return undefined;
  for (const engine of catalog) {
    const found = engine.templates?.find((t) => t.skeletonId === skeletonId);
    if (found) return found;
  }
  return FALLBACK_TEMPLATE_CATALOG.find((t) => t.skeletonId === skeletonId);
}

export function resolveStarterPromptRecipes(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
  locale: WorkbenchLocale = "zh-CN",
): string[] {
  const isEn = locale === "en-US";
  const tpl = findCatalogTemplateBySkeleton(catalog, skeletonId);
  if (tpl) {
    if (isEn && tpl.starterPromptRecipesEn && tpl.starterPromptRecipesEn.length > 0) {
      return [...tpl.starterPromptRecipesEn];
    }
    if (tpl.starterPromptRecipes.length > 0) {
      return [...tpl.starterPromptRecipes];
    }
  }
  if (skeletonId && skeletonId !== "blank") return [];
  if (isEn) {
    return [
      "Design a top-down pixel dungeon adventure with auto-attacks, loot chests, and 3 stages",
      "Create a 9:16 portrait rhythm-dodge game with one-thumb swipe steering and crisp synth audio",
      "Build a Three.js 3D low-poly circuit racer with boost pads and lap time leaderboards",
    ];
  }
  return [
    "设计一个像素风俯视角地牢冒险游戏，带自动攻击、宝箱掉落与 3 个关卡",
    "做一个 9:16 竖屏节奏躲避小游戏，单指滑动控制角色并配清脆合成音效",
    "创建一个 Three.js 3D 低多边形赛道竞速游戏，带加速垫与计时排行榜",
  ];
}

export function applyStarterPrompt(draft: string, prompt: string, recipes: readonly string[]): string {
  const trimmed = draft.trim();
  if (!trimmed || recipes.includes(trimmed)) return prompt;
  if (draft.split("\n").some((line) => line.trim() === prompt)) return draft;
  return draft + (draft.endsWith("\n") ? "" : "\n") + prompt;
}

export function isPortraitSkeleton(
  catalog: readonly StudioEngineCatalogItem[],
  skeletonId?: string,
): boolean {
  const tpl = findCatalogTemplateBySkeleton(catalog, skeletonId);
  return tpl?.aspect === "9:16";
}
