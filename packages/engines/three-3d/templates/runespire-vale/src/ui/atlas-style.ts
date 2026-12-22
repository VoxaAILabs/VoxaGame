/**
 * Runespire Vale (圣符峡谷) — Exact Art Atlas CSS Mapping Helpers
 *
 * Centralizes every painted WebP asset path and percentage-based sprite-sheet
 * coordinate calculation so zero hardcoded asset strings leak across UI modules.
 *
 * Asset grid specifications:
 *  - lobby-canyon.webp  : 16:9 dark eclipse canyon panorama background
 *  - panel-frame.webp   : 1:1 forged-iron & bronze 9-slice frame (slice 18% fill)
 *  - hud-controls.webp  : 2x2 transparent HUD controls sheet (200% 200%)
 *  - portraits-0..2.webp: 5x1 champion portrait sheets (500% 100%, slot*25% 0%)
 *  - skills-0..2.webp   : 5x5 ability & col-4 utility sheets (500% 500%)
 *  - items-0..1.webp    : 5x5 armory relic sheets (500% 500%)
 */

import { UTILITY_ATLAS_SLOTS } from "../data/utilities.ts";
import type {
  HeroDef,
  HudActionIconKind,
  ItemDef,
  SkillAtlasIndex,
  SkillDef,
} from "../types.ts";

export const LOBBY_BG_URL = "./assets/ui/lobby-canyon.webp" as const;
export const PANEL_FRAME_URL = "./assets/ui/panel-frame.webp" as const;
export const HUD_CONTROLS_URL = "./assets/ui/hud-controls.webp" as const;

export const PORTRAIT_ATLAS_URLS: readonly [string, string, string] = [
  "./assets/ui/portraits-0.webp",
  "./assets/ui/portraits-1.webp",
  "./assets/ui/portraits-2.webp",
] as const;

export const SKILL_ATLAS_URLS: readonly [string, string, string] = [
  "./assets/ui/skills-0.webp",
  "./assets/ui/skills-1.webp",
  "./assets/ui/skills-2.webp",
] as const;

export const ITEM_ATLAS_URLS: readonly [string, string] = [
  "./assets/ui/items-0.webp",
  "./assets/ui/items-1.webp",
] as const;

export const ALL_UI_ATLAS_URLS: readonly string[] = [
  LOBBY_BG_URL,
  PANEL_FRAME_URL,
  HUD_CONTROLS_URL,
  ...PORTRAIT_ATLAS_URLS,
  ...SKILL_ATLAS_URLS,
  ...ITEM_ATLAS_URLS,
] as const;

const preloadedAtlasImages: HTMLImageElement[] = [];
const preloadedPortraitImages: Array<HTMLImageElement | null> = [null, null, null];
let atlasesPreloaded = false;

/**
 * Eagerly fetches and pins all 11 WebP UI atlases in memory during Lobby boot
 * so HUD controls (`hud-controls.webp`), armory items (`items-0..1.webp`), and
 * secondary utility sheets (`skills-1..2.webp`) render instantaneously with
 * zero dark-box flash when entering battle on desktop or mobile LAN.
 */
export function preloadAllUiAtlases(): readonly HTMLImageElement[] {
  if (atlasesPreloaded || typeof Image === "undefined") {
    return preloadedAtlasImages;
  }
  atlasesPreloaded = true;
  for (const url of ALL_UI_ATLAS_URLS) {
    const img = new Image();
    img.decoding = "sync";
    img.src = url;
    preloadedAtlasImages.push(img);
    const portraitIdx = PORTRAIT_ATLAS_URLS.indexOf(url);
    if (portraitIdx >= 0 && portraitIdx < 3) {
      preloadedPortraitImages[portraitIdx] = img;
    }
  }
  return preloadedAtlasImages;
}

/**
 * Awaits full pixel decode of all preloaded UI atlases before reporting
 * readiness so hidden-to-visible HUD transitions never race async WebP decode.
 */
export async function awaitPreloadedUiAtlases(timeoutMs = 3000): Promise<void> {
  const images = preloadAllUiAtlases();
  if (images.length === 0) return;
  const decodeAll = Promise.allSettled(
    images.map((img) => {
      if (img.complete && img.naturalWidth > 0) {
        return typeof img.decode === "function" ? img.decode().catch(() => {}) : Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          img.removeEventListener("load", onLoad);
          img.removeEventListener("error", finish);
          resolve();
        };
        const onLoad = () => {
          if (typeof img.decode === "function") {
            void img.decode().catch(() => {}).finally(finish);
          } else {
            finish();
          }
        };
        img.addEventListener("load", onLoad, { once: true });
        img.addEventListener("error", finish, { once: true });
      });
    }),
  );
  await Promise.race([
    decodeAll,
    new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs);
    }),
  ]);
}

/**
 * Returns the shared preloaded HTMLImageElement for a champion portrait sheet
 * (`portraits-0..2.webp`, 5x1 grid) so canvas consumers like the tactical minimap
 * reuse already-cached textures with zero duplicate network requests.
 */
export function getPortraitAtlasImage(atlas: 0 | 1 | 2): HTMLImageElement | null {
  if (typeof Image === "undefined") return null;
  const safeAtlas = clampInt(atlas, 0, 2) as 0 | 1 | 2;
  let img = preloadedPortraitImages[safeAtlas] ?? null;
  if (!img) {
    img = new Image();
    img.decoding = "sync";
    img.src = PORTRAIT_ATLAS_URLS[safeAtlas];
    preloadedPortraitImages[safeAtlas] = img;
  }
  return img;
}

export type HudControlSpriteKey =
  | "joystick_base"
  | "joystick_knob"
  | "attack_button"
  | "skill_ring";

export interface AtlasBgStyle {
  readonly backgroundImage: string;
  readonly backgroundSize: string;
  readonly backgroundPosition: string;
  readonly backgroundRepeat: "no-repeat";
}

const HUD_CONTROL_POSITIONS: Readonly<Record<HudControlSpriteKey, string>> = {
  joystick_base: "0% 0%",
  joystick_knob: "100% 0%",
  attack_button: "0% 100%",
  skill_ring: "100% 100%",
};

const UTILITY_SLOT_BY_KIND: ReadonlyMap<
  HudActionIconKind,
  { readonly atlas: SkillAtlasIndex; readonly slot: number }
> = new Map(
  UTILITY_ATLAS_SLOTS.map((entry) => [
    entry.id,
    { atlas: entry.atlas, slot: entry.atlasSlot },
  ]),
);

function clampInt(value: number, min: number, max: number): number {
  const n = Math.floor(Number.isFinite(value) ? value : min);
  return Math.min(max, Math.max(min, n));
}

/**
 * 5x1 portrait sheet: slot 0..4 => (slot * 25)% 0%
 */
export function getPortraitAtlasStyle(
  atlas: 0 | 1 | 2,
  slot: number,
): AtlasBgStyle {
  const safeAtlas = clampInt(atlas, 0, 2) as 0 | 1 | 2;
  const safeSlot = clampInt(slot, 0, 4);
  return {
    backgroundImage: `url("${PORTRAIT_ATLAS_URLS[safeAtlas]}")`,
    backgroundSize: "500% 100%",
    backgroundPosition: `${safeSlot * 25}% 0%`,
    backgroundRepeat: "no-repeat",
  };
}

export function getHeroPortraitStyle(hero: HeroDef): AtlasBgStyle {
  return getPortraitAtlasStyle(hero.portraitAtlas, hero.portraitSlot);
}

/**
 * 5x5 skill/utility sheet: slot = row * 5 + col => (col * 25)% (row * 25)%
 */
export function getSkillAtlasStyle(
  atlas: SkillAtlasIndex,
  slot: number,
): AtlasBgStyle {
  const safeAtlas = clampInt(atlas, 0, 2) as SkillAtlasIndex;
  const safeSlot = clampInt(slot, 0, 24);
  const col = safeSlot % 5;
  const row = Math.floor(safeSlot / 5);
  return {
    backgroundImage: `url("${SKILL_ATLAS_URLS[safeAtlas]}")`,
    backgroundSize: "500% 500%",
    backgroundPosition: `${col * 25}% ${row * 25}%`,
    backgroundRepeat: "no-repeat",
  };
}

export function getSkillDefStyle(skill: SkillDef): AtlasBgStyle {
  return getSkillAtlasStyle(skill.atlas, skill.atlasSlot);
}

export function getUtilityAtlasStyle(kind: HudActionIconKind): AtlasBgStyle {
  const mapped = UTILITY_SLOT_BY_KIND.get(kind);
  if (!mapped) {
    return getSkillAtlasStyle(0, 4);
  }
  return getSkillAtlasStyle(mapped.atlas, mapped.slot);
}

/**
 * 5x5 item sheet: slot = row * 5 + col => (col * 25)% (row * 25)%
 */
export function getItemAtlasStyle(atlas: 0 | 1, slot: number): AtlasBgStyle {
  const safeAtlas = clampInt(atlas, 0, 1) as 0 | 1;
  const safeSlot = clampInt(slot, 0, 24);
  const col = safeSlot % 5;
  const row = Math.floor(safeSlot / 5);
  return {
    backgroundImage: `url("${ITEM_ATLAS_URLS[safeAtlas]}")`,
    backgroundSize: "500% 500%",
    backgroundPosition: `${col * 25}% ${row * 25}%`,
    backgroundRepeat: "no-repeat",
  };
}

export function getItemDefStyle(item: ItemDef): AtlasBgStyle {
  return getItemAtlasStyle(item.itemAtlas, item.itemSlot);
}

/**
 * 2x2 forged-bronze HUD controls sheet:
 *  - joystick_base (0%, 0%)
 *  - joystick_knob (100%, 0%)
 *  - attack_button (0%, 100%)
 *  - skill_ring    (100%, 100%)
 */
export function getHudControlStyle(key: HudControlSpriteKey): AtlasBgStyle {
  return {
    backgroundImage: `url("${HUD_CONTROLS_URL}")`,
    backgroundSize: "200% 200%",
    backgroundPosition: HUD_CONTROL_POSITIONS[key],
    backgroundRepeat: "no-repeat",
  };
}

export function applyAtlasStyle(el: HTMLElement, style: AtlasBgStyle): void {
  el.style.backgroundImage = style.backgroundImage;
  el.style.backgroundSize = style.backgroundSize;
  el.style.backgroundPosition = style.backgroundPosition;
  el.style.backgroundRepeat = style.backgroundRepeat;
}

export function atlasStyleToInlineCss(style: AtlasBgStyle): string {
  return `background-image:${style.backgroundImage};background-size:${style.backgroundSize};background-position:${style.backgroundPosition};background-repeat:${style.backgroundRepeat};`;
}
