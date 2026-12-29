/*
 * Adapted from spellbound-labs/vfx.lab (https://github.com/spellbound-labs/vfx.lab)
 * Copyright (c) 2026 Spellbound Labs
 * Licensed under the MIT License. See THIRD_PARTY_NOTICES.md in the repository root.
 */

import type * as THREE from "three";
import type {
  VfxLayerSpec,
  VfxMangaMode,
  VfxPaletteId,
  VfxPaletteInput,
  VfxPathSpec,
  VfxPresetId,
  VfxRecipeBudgetSummary,
  VfxRecipeDocument,
  VfxSurfaceMode,
  VfxVec3Tuple,
} from "./recipe-core.js";

export type * from "./recipe-core.js";
export {
  VFX_RECIPE_PALETTE_IDS as VFX_PALETTE_IDS,
  VFX_RECIPE_PRESET_IDS as VFX_PRESET_IDS,
} from "./recipe-core.js";

/** Any built-in preset ID or registered custom recipe ID. */
export type VfxEffectId = VfxPresetId | (string & {});

export interface VfxPaletteSpec {
  readonly id: VfxPaletteId;
  readonly name: string;
  readonly hue: number;
  readonly sat: number;
}

export type VfxVec2Tuple = readonly [number, number];

export type VfxVec3Like =
  | VfxVec3Tuple
  | { readonly x: number; readonly y: number; readonly z: number };

export interface VfxEffectMetadata {
  readonly id: VfxEffectId;
  readonly name: string;
  readonly duration: number;
  readonly swatch: readonly [string, string, string];
  readonly hasScreenCue: boolean;
  readonly hasMangaCue: boolean;
}

export interface VfxEffectDefinition extends VfxEffectMetadata {
  readonly paths: readonly VfxPathSpec[];
  readonly layers: readonly VfxLayerSpec[];
}

export interface VfxPresetMetadata extends VfxEffectMetadata {
  readonly id: VfxPresetId;
}

export interface VfxPresetDefinition extends VfxPresetMetadata, VfxEffectDefinition {
  readonly id: VfxPresetId;
}

export interface VfxRegisteredRecipe extends VfxEffectMetadata {
  readonly id: string;
  readonly basePreset?: VfxPresetId;
  readonly surfaceMode?: VfxSurfaceMode;
  readonly warnings: readonly string[];
  readonly budget: VfxRecipeBudgetSummary;
  readonly recipe: VfxRecipeDocument;
}

export interface VfxScreenCue {
  readonly instanceId: number;
  readonly presetId: VfxEffectId;
  readonly simTime: number;
  readonly localTime: number;
  readonly progress: number;
  readonly flashRgb: readonly [number, number, number];
  readonly flashColor: string;
  readonly flashAmount: number;
  readonly shakeAmp: number;
  readonly shakeX: number;
  readonly shakeY: number;
  readonly shakeFreq: number;
  readonly manga?: {
    readonly mode: VfxMangaMode;
    readonly color: string;
    readonly opacity: number;
    readonly density: number;
  };
}

export interface VfxSpawnOptions {
  readonly position?: VfxVec3Like;
  readonly rotationY?: number;
  readonly rotation?: VfxVec3Like;
  readonly scale?: number | VfxVec3Like;
  readonly palette?: VfxPaletteInput;
  readonly durationScale?: number;
  readonly loop?: boolean;
  readonly startTime?: number;
  readonly attachTo?: THREE.Object3D | null;
  readonly intensityScale?: number;
  /** Optional per-spawn override of manager surfaceMode ("daylight" | "dark"). */
  readonly surfaceMode?: VfxSurfaceMode;
  /** Optional per-spawn override of daylight saturation/contrast boost (0.5..2.0). */
  readonly contrastBoost?: number;
  /** Optional per-spawn override of daylight dark contour rim strength (0.0..2.0). */
  readonly darkRim?: number;
  readonly onScreenCue?: (cue: VfxScreenCue) => void;
}

export interface VfxInstanceHandle {
  readonly id: number;
  readonly presetId: VfxEffectId;
  /** Transform node for this spawn. It detaches when the instance stops or is recycled. */
  readonly root: THREE.Group;
  readonly duration: number;
  readonly loop: boolean;
  isActive(): boolean;
  setPosition(position: VfxVec3Like): void;
  setRotationY(rotationY: number): void;
  setScale(scale: number | VfxVec3Like): void;
  stop(): void;
}

export interface VfxLabManagerOptions {
  /** Maximum active instances before oldest active instance is recycled (default: 32). */
  readonly maxActiveInstances?: number;
  /** Optional handler invoked whenever a preset emits screen flash, camera shake, or manga cues. */
  readonly onScreenCue?: (cue: VfxScreenCue) => void;
  /** Global intensity scale applied to all spatial shaders (default: 1.0). */
  readonly intensityScale?: number;
  /**
   * Soft-shoulder highlight compression in fragment shaders (default: true).
   * Prevents high-intensity HDR presets from clipping to flat white on standard 8-bit canvases.
   * Set to false if feeding raw HDR output directly into a bloom post-processing pipeline.
   */
  readonly toneCompress?: boolean;
  /** Optional list of preset or registered recipe IDs to pre-warm into the instance pool on creation. */
  readonly warmup?: readonly VfxEffectId[];
  /** Optional custom VFX recipes to register on manager creation. */
  readonly recipes?: readonly unknown[] | Readonly<Record<string, unknown>>;
  /** Base renderOrder for VFX layers (default: 10). */
  readonly baseRenderOrder?: number;
  /**
   * Background contrast profile (default: "daylight").
   * - "daylight": Premultiplied dual-blend (saturated alpha-over body + dark contrast rim + selective luminous core)
   *   so effects remain bold and crisp over bright sunlit terrain (75-85% luminance) without whitewash.
   * - "dark": Upstream vfx.lab additive-glow profile for dark/night/noir/space backgrounds.
   */
  readonly surfaceMode?: VfxSurfaceMode;
  /**
   * Daylight color deepening & saturation boost multiplier (default: 1.0, clamped to 0.5..2.0).
   */
  readonly contrastBoost?: number;
  /**
   * Daylight dark contour/ink rim strength (default: 1.0 in daylight mode, 0.0 in dark mode; clamped to 0.0..2.0).
   */
  readonly darkRim?: number;
}

export interface VfxLabStats {
  readonly activeCount: number;
  readonly pooledCount: number;
  readonly totalAllocated: number;
  readonly maxActiveInstances: number;
  readonly poolHits: number;
  readonly poolMisses: number;
  readonly recycledOnOverflow: number;
  readonly activeParticles: number;
  readonly lastSimTime: number;
}

export interface VfxLabResetOptions {
  /** Whether to reset internal simulation clock (`lastSimTime`) to 0 (default: true). */
  readonly resetClock?: boolean;
}

export interface VfxLabManager {
  readonly root: THREE.Group;
  registerRecipe(recipe: unknown): VfxRegisteredRecipe;
  registerRecipe(id: string, recipe: unknown): VfxRegisteredRecipe;
  registerRecipes(recipes: readonly unknown[] | Readonly<Record<string, unknown>>): readonly VfxRegisteredRecipe[];
  hasRecipe(id: string): boolean;
  listRecipes(): readonly VfxRegisteredRecipe[];
  unregisterRecipe(id: string): boolean;
  spawn(presetId: VfxEffectId, options?: VfxSpawnOptions): VfxInstanceHandle;
  spawnCustom(recipe: unknown, options?: VfxSpawnOptions): VfxInstanceHandle;
  update(simTime: number): void;
  warmup(presetIds?: readonly VfxEffectId[]): void;
  /** Clears all active instances while preserving `lastSimTime` so mid-session spawns do not expire immediately. */
  clear(): void;
  /** Clears all active instances and resets counters; resets `lastSimTime` to 0 unless `resetClock: false`. */
  reset(options?: VfxLabResetOptions): void;
  getActiveCount(): number;
  getStats(): VfxLabStats;
  dispose(): void;
}
