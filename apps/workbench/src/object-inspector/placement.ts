import type { ProjectedStageObject } from "../types.js";

interface Box { left: number; top: number; width: number; height: number }

const gap = 18;
const edge = 12;
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(n, max));

// Clamp only the drawn marker. Hit testing must still reach the full canvas.
export function reticleInsets(
  frame: Pick<Box, "width" | "height">, bounds: ProjectedStageObject["screenBounds"], padded: boolean,
) {
  if (!bounds) return;
  const { x, y, w, h } = bounds;
  const padding = padded ? 0 : 10;
  const inset = (distance: number) => Math.max(edge, Math.floor(distance - padding));
  const left = inset(x * frame.width), right = inset((1 - x - w) * frame.width);
  const top = inset(y * frame.height), bottom = inset((1 - y - h) * frame.height);
  if (left + right >= frame.width || top + bottom >= frame.height) return;
  return { left, top, right, bottom };
}

export function placeInspector(
  frame: Box, bounds: ProjectedStageObject["screenBounds"], viewport: { width: number; height: number },
  size: { width: number; height: number },
) {
  // Without a projected rectangle keep the whole game clear.
  const { x, y, w, h } = bounds ?? { x: 0, y: 0, w: 1, h: 1 };
  const left = frame.left + x * frame.width;
  const top = frame.top + y * frame.height;
  const right = frame.left + Math.min(x + w, 1) * frame.width;
  const bottom = frame.top + Math.min(y + h, 1) * frame.height;
  const horizontal = Math.max(left, viewport.width - right) - gap - edge;
  const vertical = Math.max(top, viewport.height - bottom) - gap - edge;
  const side = horizontal >= size.width || (vertical < size.height && horizontal >= 244);
  const width = Math.min(size.width, side ? horizontal : viewport.width - 2 * edge);
  const maxHeight = side ? viewport.height - 2 * edge : vertical;
  if (width < 220 || maxHeight < 176) return null;
  const height = Math.min(maxHeight, size.height);
  const onRight = right + gap + width + edge <= viewport.width;
  return {
    left: side ? (onRight ? right + gap : left - gap - width)
      : clamp((left + right - width) / 2, edge, viewport.width - width - edge),
    top: side ? clamp((top + bottom - height) / 2, edge, viewport.height - height - edge)
      : (top > viewport.height - bottom ? top - gap - height : bottom + gap),
    width, maxHeight,
  };
}
