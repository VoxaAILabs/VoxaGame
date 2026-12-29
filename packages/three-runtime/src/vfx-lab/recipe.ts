import { recolorLayers } from "./math.js";
import { getVfxPreset } from "./presets.js";
import { inferVfxRecipeDuration } from "./recipe-core.js";
import type {
  VfxEffectDefinition,
  VfxLayerSpec,
  VfxPaletteInput,
  VfxPathSpec,
  VfxRecipeDocument,
  VfxSurfaceMode,
} from "./types.js";

export {
  VFX_RECIPE_CURVE_PRESETS,
  VFX_RECIPE_LIMITS,
  VFX_RECIPE_SCHEMA_VERSION,
  parseVfxRecipe,
  sanitizeVfxRecipe,
} from "./recipe-core.js";

export interface CompiledVfxRecipe {
  readonly id: string;
  readonly recipe: VfxRecipeDocument;
  readonly definition: VfxEffectDefinition;
  readonly defaultScale: number;
  readonly defaultDurationScale: number;
  readonly defaultIntensityScale: number;
  readonly defaultSurfaceMode?: VfxSurfaceMode;
  readonly defaultContrastBoost?: number;
  readonly defaultDarkRim?: number;
  readonly fingerprint: string;
}

function cloneLayer(layer: VfxLayerSpec): VfxLayerSpec {
  if (layer.type === "screen" || layer.type === "manga") {
    return { ...layer, visCurve: layer.visCurve.map((p) => ({ ...p })) };
  }
  if (layer.type === "particles") {
    return {
      ...layer,
      pos: [...layer.pos] as [number, number, number],
      shapeScale: [...layer.shapeScale] as [number, number, number],
      rot: [...layer.rot] as [number, number, number],
      dir: [...layer.dir] as [number, number, number],
      life: [...layer.life] as [number, number],
      speed: [...layer.speed] as [number, number],
      radial: [...layer.radial] as [number, number],
      size: [...layer.size] as [number, number],
      grad: layer.grad.map((s) => ({ t: s.t, c: s.c })),
      alphaCurve: layer.alphaCurve.map((p) => ({ ...p })),
      sizeCurve: layer.sizeCurve.map((p) => ({ ...p })),
      visCurve: layer.visCurve.map((p) => ({ ...p })),
    };
  }
  if (layer.type === "ribbon") {
    return {
      ...layer,
      pos: [...layer.pos] as [number, number, number],
      tile: [...layer.tile] as [number, number],
      scroll: [...layer.scroll] as [number, number],
      tile2: [...layer.tile2] as [number, number],
      scroll2: [...layer.scroll2] as [number, number],
      grad: layer.grad.map((s) => ({ t: s.t, c: s.c })),
      alphaCurve: layer.alphaCurve.map((p) => ({ ...p })),
      sizeCurve: layer.sizeCurve.map((p) => ({ ...p })),
      visCurve: layer.visCurve.map((p) => ({ ...p })),
    };
  }
  return {
    ...layer,
    pos: [...layer.pos] as [number, number, number],
    size: [...layer.size] as [number, number, number],
    rot: [...layer.rot] as [number, number, number],
    tile: [...layer.tile] as [number, number],
    scroll: [...layer.scroll] as [number, number],
    tile2: [...layer.tile2] as [number, number],
    scroll2: [...layer.scroll2] as [number, number],
    grad: layer.grad.map((s) => ({ t: s.t, c: s.c })),
    alphaCurve: layer.alphaCurve.map((p) => ({ ...p })),
    sizeCurve: layer.sizeCurve.map((p) => ({ ...p })),
    visCurve: layer.visCurve.map((p) => ({ ...p })),
  };
}

function copyLayers(layers: readonly VfxLayerSpec[], palette?: VfxPaletteInput): VfxLayerSpec[] {
  const copied = layers.map(cloneLayer);
  return palette ? recolorLayers(copied, palette) : copied;
}

export function recipeFingerprint(recipe: VfxRecipeDocument): string {
  const canonical = JSON.stringify(recipe);
  // Compact deterministic label. The manager compares canonical recipe data for pool identity.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < canonical.length; i += 1) {
    const ch = canonical.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= ch + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  return `${recipe.id}:${canonical.length}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

export function compileVfxRecipe(recipe: VfxRecipeDocument): CompiledVfxRecipe {
  let paths: VfxPathSpec[];
  let layers: VfxLayerSpec[];
  let duration: number;
  let swatch: readonly [string, string, string];

  if (recipe.basePreset) {
    const base = getVfxPreset(recipe.basePreset);
    const pathMap = new Map<string, VfxPathSpec>();
    for (const p of base.paths) {
      pathMap.set(p.id, { ...p, points: p.points.map((pt) => [pt[0], pt[1], pt[2]] as const) });
    }
    for (const p of recipe.paths) {
      pathMap.set(p.id, { ...p, points: p.points.map((pt) => [pt[0], pt[1], pt[2]] as const) });
    }
    paths = [...pathMap.values()];

    if (recipe.replaceLayers) {
      layers = copyLayers(recipe.layers, recipe.palette);
    } else {
      const baseLayers = copyLayers(base.layers, recipe.palette);
      const appended = recipe.layers.map(cloneLayer);
      layers = [...baseLayers, ...appended];
    }

    duration = recipe.durationSec ?? inferVfxRecipeDuration(layers, recipe.replaceLayers ? 0 : base.duration);
    swatch = recipe.swatch ?? base.swatch;
  } else {
    paths = recipe.paths.map((p) => ({ ...p, points: p.points.map((pt) => [pt[0], pt[1], pt[2]] as const) }));
    layers = copyLayers(recipe.layers, recipe.palette);
    duration = recipe.durationSec ?? inferVfxRecipeDuration(layers);
    swatch = recipe.swatch ?? ["#112266", "#2588ff", "#a8ecff"];
  }

  const definition: VfxEffectDefinition = {
    id: recipe.id,
    name: recipe.name,
    duration,
    swatch: [...swatch],
    hasScreenCue: layers.some((l) => l.type === "screen"),
    hasMangaCue: layers.some((l) => l.type === "manga"),
    paths,
    layers,
  };

  return {
    id: recipe.id,
    recipe,
    definition,
    defaultScale: recipe.scale ?? 1,
    defaultDurationScale: recipe.durationScale ?? 1,
    defaultIntensityScale: recipe.intensityScale ?? 1,
    ...(recipe.surfaceMode !== undefined ? { defaultSurfaceMode: recipe.surfaceMode } : {}),
    ...(recipe.contrastBoost !== undefined ? { defaultContrastBoost: recipe.contrastBoost } : {}),
    ...(recipe.darkRim !== undefined ? { defaultDarkRim: recipe.darkRim } : {}),
    fingerprint: recipeFingerprint(recipe),
  };
}
