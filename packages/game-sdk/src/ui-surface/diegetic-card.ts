/**
 * Diegetic in-game card surface mounting helper for choice, upgrade, shop, reward,
 * chapter, and settlement cards. Enforces world-material frames (9-slice art skin or
 * seeded procedural surface texture + shape motif) and painted badge artwork slots,
 * preventing fallback to generic dark-glass Web SaaS cards.
 */
import {
  applyUiSurfaceTokens,
  createVisualDirection,
  getShapeClipPathCss,
  getShapeRadiusCss,
  type GameVisualDirection,
  type GameVisualDirectionInput,
} from "./tokens.js";
import {
  mountNineSliceSkinLayer,
  type MountedNineSliceHandle,
  type UiSkinDescriptorLike,
} from "./nine-slice.js";
import { createProceduralSurfaceTexture } from "./procedural-texture.js";

export type DiegeticCardKind =
  | "upgrade"
  | "choice"
  | "shop"
  | "reward"
  | "card"
  | "dialog"
  | "settlement";

export interface DiegeticCardSurfaceOptions {
  readonly kind?: DiegeticCardKind;
  readonly direction?: GameVisualDirectionInput;
  readonly frameSkin?: UiSkinDescriptorLike;
  readonly frameAssetUrl?: string;
  readonly badgeImageUrl?: string;
  readonly badgeAlt?: string;
  readonly badgeSizePx?: number;
  readonly textureSeed?: number;
  readonly fillCenter?: boolean;
}

export interface MountedDiegeticCardHandle {
  readonly host: HTMLElement;
  readonly direction: GameVisualDirection;
  readonly frameHandle?: MountedNineSliceHandle;
  readonly badgeImage?: HTMLImageElement;
  readonly usesNineSliceArt: boolean;
  dispose(): void;
}

export function mountDiegeticCardSurface(
  host: HTMLElement,
  options: DiegeticCardSurfaceOptions = {},
): MountedDiegeticCardHandle {
  const direction = createVisualDirection(options.direction);
  const kind: DiegeticCardKind = options.kind ?? "card";
  host.setAttribute("data-pm-card", kind);
  host.setAttribute("data-pm-surface", "card");
  applyUiSurfaceTokens(host, direction);

  const prevClip = host.style.clipPath;
  const prevRadius = host.style.borderRadius;
  const prevBorder = host.style.border;
  const prevBgColor = host.style.backgroundColor;
  const prevBgImage = host.style.backgroundImage;

  const clipCss = getShapeClipPathCss(direction.shapeMotif);
  const radiusCss = getShapeRadiusCss(direction.shapeMotif);
  host.style.borderRadius = radiusCss;
  if (clipCss !== "none") host.style.clipPath = clipCss;
  host.style.backgroundColor = direction.surfaceElevated;
  host.style.border = `2px solid ${direction.surfaceBorder}`;

  let frameHandle: MountedNineSliceHandle | undefined;
  let usesNineSliceArt = false;
  if (options.frameSkin) {
    frameHandle = mountNineSliceSkinLayer(host, options.frameSkin, {
      ...(options.frameAssetUrl ? { assetUrl: options.frameAssetUrl } : {}),
      ...(options.fillCenter !== undefined ? { fillCenter: options.fillCenter } : {}),
    });
    usesNineSliceArt = frameHandle.mode === "nine-slice";
  }

  const initialPosition = host.style.position;
  let ornament: HTMLElement | undefined;
  let frameImage: HTMLImageElement | undefined;
  const mountFallback = () => {
    if (ornament) return;
    const doc = host.ownerDocument;
    if ((doc.defaultView?.getComputedStyle(host).position || host.style.position || "static") === "static") {
      host.style.position = "relative";
    }
    ornament = doc.createElement("span");
    ornament.setAttribute("aria-hidden", "true");
    ornament.setAttribute("data-pm-decorative", "true");
    const round = direction.shapeMotif === "rounded-craft" || direction.shapeMotif === "ink-seal";
    const corners = ["left top", "right top", "right bottom", "left bottom"].flatMap((anchor, i) => {
      const ink = i % 2 ? direction.accent : direction.secondaryAccent;
      const stroke = `linear-gradient(${ink}, ${ink}) ${anchor}`;
      return [`${stroke}/18px 3px no-repeat`, `${stroke}/3px 18px no-repeat`];
    });
    Object.assign(ornament.style, {
      position: "absolute", inset: "4px", pointerEvents: "none", boxSizing: "border-box",
      borderRadius: radiusCss, border: `${round ? "3px double" : "1px solid"} ${direction.surfaceBorder}`,
      background: corners.join(", "), clipPath: clipCss,
    });
    host.insertBefore(ornament, host.firstChild);
    const tex = createProceduralSurfaceTexture({
      style: direction.materialWash === "none" ? "brushed-metal" : direction.materialWash,
      seed: options.textureSeed ?? 17,
      width: 96,
      height: 96,
      documentRef: host.ownerDocument,
    });
    if (tex.dataUrl) {
      host.style.backgroundImage = `url("${tex.dataUrl}")`;
    }
  };
  if (!usesNineSliceArt) mountFallback();
  else if (options.frameSkin) {
    // A validated descriptor can still point to a missing local file.
    frameImage = host.ownerDocument.createElement("img");
    const fallback = () => {
      if (!frameHandle || frameHandle.mode !== "nine-slice") return;
      usesNineSliceArt = false;
      frameHandle.layer.hidden = true;
      frameHandle.layer.style.display = "none";
      mountFallback();
    };
    frameImage.onerror = fallback;
    frameImage.onload = () => {
      if (frameImage && (frameImage.naturalWidth <= 1 || frameImage.naturalHeight <= 1)) fallback();
    };
    frameImage.src = options.frameAssetUrl ?? options.frameSkin.path;
  }

  let badgeImage: HTMLImageElement | undefined;
  if (options.badgeImageUrl) {
    const doc = host.ownerDocument;
    const img = doc.createElement("img");
    img.className = "pm-ui-card-badge-art";
    img.setAttribute("data-pm-card-badge", "true");
    img.src = options.badgeImageUrl;
    img.alt = options.badgeAlt ?? "";
    const size = Math.max(24, Math.round(options.badgeSizePx ?? 56));
    img.style.width = `${size}px`;
    img.style.height = `${size}px`;
    img.style.objectFit = "contain";
    img.style.display = "block";
    img.style.position = "relative";
    img.style.zIndex = "1";
    badgeImage = img;
    const insertRef = frameHandle ? frameHandle.layer.nextSibling : host.firstChild;
    if (insertRef) host.insertBefore(img, insertRef);
    else host.appendChild(img);
  }

  return {
    host,
    direction,
    ...(frameHandle ? { frameHandle } : {}),
    ...(badgeImage ? { badgeImage } : {}),
    get usesNineSliceArt() { return usesNineSliceArt; },
    dispose() {
      if (frameImage) frameImage.onerror = frameImage.onload = null;
      if (ornament) {
        ornament.remove();
        host.style.position = initialPosition;
      }
      frameHandle?.dispose();
      badgeImage?.parentNode?.removeChild(badgeImage);
      host.removeAttribute("data-pm-card");
      host.removeAttribute("data-pm-surface");
      host.style.clipPath = prevClip;
      host.style.borderRadius = prevRadius;
      host.style.border = prevBorder;
      host.style.backgroundColor = prevBgColor;
      host.style.backgroundImage = prevBgImage;
    },
  };
}
