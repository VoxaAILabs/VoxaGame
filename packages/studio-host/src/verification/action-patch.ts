import { cropRgba, decodePngRgba, encodePngRgba } from "@pressmake/core";
import { isValidSha256Hex, PartStudySchema } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { CheckedAction } from "./action-frames.js";

type Frame = CheckedAction["frames"][number];
type Region = { x: number; y: number; width: number; height: number };

// Depth keys are only structural hints within one artifact. An inconsistent,
// partial or layered view can rule a pair out, but a key never proves a match.
function compatibleStudies(a: Frame, b: Frame) {
  if (a.partStudy === undefined && b.partStudy === undefined) return true;
  const focus = (frame: Frame) => {
    const study = PartStudySchema.safeParse(frame.partStudy).data;
    if (!study?.grid || study.partial) return;
    const part = study.parts.find(p => p.cues.some(c => c === "input" || c === "focal" || c === "camera-linked"));
    if (!part || part.cues.some(c => ["layered", "patch", "near-clipped", "edge-clipped"].includes(c)) ||
        part.bounds[0] <= 0 || part.bounds[1] <= 0 || part.bounds[2] >= 1 || part.bounds[3] >= 1) return;
    return { part, grid: study.grid };
  };
  const x = focus(a), y = focus(b);
  return x && y && x.part.key === y.part.key && x.grid.every((v, i) => v === y.grid[i]) &&
    x.part.bounds.every((v, i) => v === y.part.bounds[i]);
}

function readRegion(action: CheckedAction, frame: Frame, region: Region) {
  if (!frame.sha256Hex || sha256Hex(frame.bytes) !== frame.sha256Hex) return;
  const image = decodePngRgba(frame.bytes);
  if (image.width !== action.width || image.height !== action.height) return;
  return cropRgba(image, region.x, region.y, region.width, region.height);
}

// Count only contours that actually appear here during this action. Static HUD,
// background texture and the empty spot left by a moving subject are insufficient.
// This checks screen-space alignment, never the quality or style of the detail.
function changedEdges(action: CheckedAction, region: Region) {
  const target = action.frames[1]!;
  const image = readRegion(action, target, region);
  const before = readRegion(action, action.frames[0]!, region);
  const after = action.mode === "motion" ? readRegion(action, action.frames[2]!, region) : before;
  const crop = target.crop!;
  if (!image || !before || !after || !crop.sha256Hex || sha256Hex(crop.bytes) !== crop.sha256Hex) return;
  const stored = decodePngRgba(crop.bytes);
  if (stored.width !== region.width || stored.height !== region.height ||
      !Buffer.from(stored.rgba).equals(image.rgba)) return;

  const { width, height, rgba } = image;
  const edges = new Uint8Array(width * height);
  // Preserve direction and contrast polarity. Two unrelated noisy regions
  // can both have high edge density without sharing the same contours.
  const luma = (pixels: Uint8Array, i: number) =>
    (54 * pixels[i]! + 183 * pixels[i + 1]! + 19 * pixels[i + 2]!) / 256;
  const edge = (delta: number) => delta >= 24 ? 1 : delta <= -24 ? 2 : 0;
  // The sealed host crop includes context. Require matching visible action
  // structure near its center, not just common scenery at the perimeter.
  const mx = Math.max(1, Math.floor(width / 4)), my = Math.max(1, Math.floor(height / 4));
  for (let y = my; y < height - my; y++) {
    for (let x = mx; x < width - mx; x++) {
      const p = y * width + x, i = 4 * p;
      const value = luma(rgba, i);
      if (rgba[i + 3] !== 255 || !edge(value - luma(before.rgba, i)) || !edge(value - luma(after.rgba, i))) continue;
      edges[p] = edge(value - luma(rgba, i - 4)) | (edge(value - luma(rgba, i + 4)) << 2) |
        (edge(value - luma(rgba, i - 4 * width)) << 4) | (edge(value - luma(rgba, i + 4 * width)) << 6);
    }
  }
  return { image, edges };
}

/** Called only for two admitted, complete observed runs of the same declared
 * plan. Use the host's identical source rectangle, never a rescaled proxy,
 * inferred camera transform or independently recentered pair of details. */
export function nativeActionPatch(a: CheckedAction, b: CheckedAction) {
  if (!a.width || !a.height || a.width !== b.width || a.height !== b.height ||
      !isValidSha256Hex(a.planDigestHex) || a.planDigestHex !== b.planDigestHex ||
      a.viewportId !== b.viewportId || (a.mode !== "motion" && a.mode !== "discrete") || a.mode !== b.mode ||
      !a.idleCompared || !b.idleCompared || a.diagnostics?.outcome !== "confirmed" ||
      b.diagnostics?.outcome !== "confirmed" || a.frames.some((x, i) => {
        const y = b.frames[i];
        return !y || x.role !== y.role || !x.phase?.trim() || x.phase !== y.phase ||
          Math.abs(x.atMs - y.atMs) > x.uncertaintyMs + y.uncertaintyMs;
      })) return;
  const left = a.frames[1]!, right = b.frames[1]!;
  if (!left?.crop || !right?.crop || !compatibleStudies(left, right)) return;
  const { x, y, width, height } = left.crop;
  if (x === undefined || y === undefined || !width || !height || ![x, y, width, height].every(Number.isSafeInteger) ||
      x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > a.width || y + height > a.height ||
      (width === a.width && height === a.height) || x !== right.crop.x || y !== right.crop.y ||
      width !== right.crop.width || height !== right.crop.height) return;

  try {
    const first = changedEdges(a, { x, y, width, height });
    const second = changedEdges(b, { x, y, width, height });
    if (!first || !second) return;
    let shared = 0, total = 0, directions = 0;
    for (let i = 0; i < first.edges.length; i++) {
      const l = first.edges[i]!, r = second.edges[i]!;
      if (l || r) total++;
      if (l && l === r) {
        shared++;
        directions |= l;
      }
    }
    // Reject sparse coincidences and substantial displacement or occlusion.
    if (shared < 16 || shared < 0.75 * total || !(directions & 0x0f) || !(directions & 0xf0)) return;
    return { a: encodePngRgba(first.image), b: encodePngRgba(second.image) };
  } catch {
    // Optional evidence cannot invalidate the original full-frame selection.
    return;
  }
}
