import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { encodePngRgba } from "@pressmake/core";
import { assertSafeRelativePosixPath } from "@pressmake/protocol";
import type { ActionEvidence } from "@pressmake/protocol";
import { decodeStandardPngRgba, sha256Hex } from "@pressmake/protocol/node";
import type { ReviewFile, StoreMedia } from "./review-audio.js";

async function resolveBelow(root: string, name: string) {
  const base = await realpath(root);
  let current = base;
  if (name) for (const segment of assertSafeRelativePosixPath(name).split("/")) {
    current = path.join(current, segment);
    if ((await lstat(current)).isSymbolicLink()) throw Error("Review media must not follow links");
  }
  if (await realpath(current) !== current) throw Error("Review path changed");
  return current;
}

/** Restrict even valid digests to host-generated media under the supplied evidence root. */
async function loadReviewMedia(root: string, ref: ReviewFile) {
  if (!/(?:^|\/)experience-[a-zA-Z0-9]+\/[a-f0-9]{64}\.(png|wav)$/.test(ref.path) ||
      !ref.path.endsWith("/" + ref.sha256Hex + path.extname(ref.path))) throw Error("Invalid review media reference");
  const file = await resolveBelow(root, ref.path);
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink !== 1) throw Error("Invalid review media file");
    const data = await fd.readFile();
    if (sha256Hex(data) !== ref.sha256Hex) throw Error("Review media digest mismatch");
    if (file.endsWith(".png")) return { data, image: decodeStandardPngRgba(data) };
    if (data.length <= 44 || data.toString("ascii", 0, 4) !== "RIFF" ||
      data.toString("ascii", 8, 12) !== "WAVE" || data.readUInt32LE(40) !== data.length - 44) throw Error("Invalid WAV");
    return { data };
  } finally {
    await fd.close();
  }
}

export async function readReviewMedia(root: string, ref: ReviewFile) {
  return (await loadReviewMedia(root, ref)).data;
}

/** Re-open every native frame, including images omitted by attachment budgets.
 * A separately valid crop digest does not prove it came from this frame. */
export async function readActionMedia(root: string, action: ActionEvidence, signal: AbortSignal) {
  const frames = [];
  let first: Pixels | undefined, previous: Pixels | undefined;
  for (const { crop, ...frame } of action.frames) {
    signal.throwIfAborted();
    const { image, data: bytes } = await loadReviewMedia(root, frame);
    if (!image || image.width !== action.width || image.height !== action.height) throw Error("Wrong action viewport");
    first ??= image;
    const change = compareReviewPixels(first, image)!;
    if (change.fraction !== frame.changedFraction ||
        (action.status === "observed" && previous && (!change.visible ||
          (previous !== first && !compareReviewPixels(previous, image)?.visible)))) {
      throw Error("Action pixels disagree with evidence");
    }
    previous = image;
    const detail = crop && await loadReviewMedia(root, crop);
    if (crop && (!detail?.image || !matchesCrop(image, detail.image, crop))) throw Error("Action crop does not match original pixels");
    frames.push({ ...frame, bytes, ...(detail && crop ? { crop: { ...crop, bytes: detail.data } } : {}) });
  }
  signal.throwIfAborted();
  return { ...action, frames };
}

export async function readReviewPixels(root: string, ref: ReviewFile) {
  const { image } = await loadReviewMedia(root, ref);
  if (!image) throw Error("Expected review PNG");
  return image;
}

export async function createReviewStore(output: string, root = output): Promise<StoreMedia> {
  const base = await realpath(root);
  const parent = await resolveBelow(root, path.relative(root, output).split(path.sep).join("/"));
  const dir = await mkdtemp(path.join(parent, "experience-"));
  const saved = new Set<string>();
  return async (data, extension) => {
    const sha = sha256Hex(data);
    const file = path.join(dir, sha + "." + extension);
    if (!saved.has(file)) {
      await writeFile(file, data, { flag: "wx", mode: 0o600 });
      saved.add(file);
    }
    return { path: assertSafeRelativePosixPath(path.relative(base, file).split(path.sep).join("/")), sha256Hex: sha };
  };
}

type Pixels = ReturnType<typeof decodeStandardPngRgba>;
export type Region = { x: number; y: number; width: number; height: number };

/** Without submitted part bounds, the strongest change against the start alone
 * may be the empty spot a moving subject left behind. Locate pixels that differ
 * from both settled frames. Keep the previous crop if no transient is visible. */
export function transientRegion(before: Pixels, peak: Pixels, after: Pixels, fallback: Region): Region {
  const { width, height } = peak;
  if ([before, after].some(p => p.width !== width || p.height !== height)) return fallback;
  const step = Math.max(1, Math.ceil(Math.min(width, height) / 12));
  const cols = Math.ceil(width / step);
  const weights = new Float64Array(cols * Math.ceil(height / step));
  let best = 0;
  for (let y = 0, i = 0; y < height; y++) {
    const row = Math.floor(y / step) * cols;
    for (let x = 0; x < width; x++, i++) {
      const k = i * peak.channels, a = i * before.channels, b = i * after.channels;
      let from = 0, to = 0;
      for (let c = 0; c < 3; c++) {
        from += Math.abs(peak.pixels[k+c]! - before.pixels[a+c]!);
        to += Math.abs(peak.pixels[k+c]! - after.pixels[b+c]!);
      }
      const cell = row + Math.floor(x / step);
      weights[cell]! += Math.min(from, to);
      if (weights[cell]! > weights[best]!) best = cell;
    }
  }
  let total = 0, cx = 0, cy = 0;
  for (let i = 0; i < weights.length; i++) {
    const x = i % cols, y = Math.floor(i / cols);
    if (Math.abs(x - best % cols) > 2 || Math.abs(y - Math.floor(best / cols)) > 2) continue;
    const weight = weights[i]!;
    cx += (x + .5) * step * weight;
    cy += (y + .5) * step * weight;
    total += weight;
  }
  return !total ? fallback : { ...fallback,
    x: Math.max(0, Math.min(width - fallback.width, Math.round(cx / total - fallback.width / 2))),
    y: Math.max(0, Math.min(height - fallback.height, Math.round(cy / total - fallback.height / 2))),
  };
}

// The host Node process and Electron can use different PNG deflaters. Keep
// both stored digests authoritative and compare the decoded region losslessly.
function matchesCrop(original: Pixels, crop: Pixels, region: Region) {
  const { x, y, width, height } = region;
  if (crop.width !== width || crop.height !== height || x + width > original.width || y + height > original.height) return false;
  for (let row = 0, j = 0; row < height; row++) {
    let i = ((row + y) * original.width + x) * original.channels;
    for (let col = 0; col < width; col++, i += original.channels, j += crop.channels) {
      const a = original.pixels, b = crop.pixels;
      if (a[i] !== b[j] || a[i+1] !== b[j+1] || a[i+2] !== b[j+2] ||
          (original.channels === 4 ? a[i+3] : 255) !== (crop.channels === 4 ? b[j+3] : 255)) return false;
    }
  }
  return true;
}

/** Locate the highest energy patch from the actual frame difference. Keep the
 * same coordinates across the sequence. Motion alone has no quality meaning. */
export function compareReviewPixels(first: Pixels, next: Pixels) {
  const { width, height } = first;
  if (width !== next.width || height !== next.height) return;
  const size = Math.max(1, Math.ceil(Math.min(width, height) / 6));
  const columns = Math.ceil(width / size);
  const cells = new Float64Array(columns * Math.ceil(height / size));
  let count = 0, contrasting = 0, peak = 0, index = 0;
  for (let y = 0, i = 0, j = 0; y < height; y++) {
    const row = Math.floor(y / size) * columns;
    for (let x = 0; x < width; x++, i += first.channels, j += next.channels) {
      const delta = Math.abs(first.pixels[i]! - next.pixels[j]!) +
        Math.abs(first.pixels[i + 1]! - next.pixels[j + 1]!) + Math.abs(first.pixels[i + 2]! - next.pixels[j + 2]!);
      if (!delta) continue;
      count++;
      if (delta >= 8) contrasting++;
      const cell = row + Math.floor(x / size);
      const energy = cells[cell]! + delta;
      cells[cell] = energy;
      if (energy > peak) { peak = energy; index = cell; }
    }
  }
  const side = Math.min(size * 3, width, height);
  const region = {
    x: Math.max(0, Math.min(width - side, (index % columns - 1) * size)),
    y: Math.max(0, Math.min(height - side, (Math.floor(index / columns) - 1) * size)),
    width: side, height: side,
  };
  // Keep exact change for integrity and diagnosis. Exclude single-pixel
  // counters and quantization noise from proof without requiring a fixed
  // fraction of the viewport (small, intentional pixel art is valid).
  return { fraction: count / (width * height), peak, region, visible: contrasting >= 4 };
}

export function cropOriginal(image: Pixels, region: Region) {
  const { x, y, width, height } = region;
  const rgba = Buffer.alloc(width * height * 4);
  for (let row = 0, target = 0; row < height; row++) {
    let source = ((y + row) * image.width + x) * image.channels;
    for (let col = 0; col < width; col++, source += image.channels) {
      rgba[target++] = image.pixels[source]!;
      rgba[target++] = image.pixels[source + 1]!;
      rgba[target++] = image.pixels[source + 2]!;
      rgba[target++] = image.channels === 4 ? image.pixels[source + 3]! : 255;
    }
  }
  return encodePngRgba({ width, height, rgba });
}
