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
async function loadReviewMedia(root: string, ref: ReviewFile, maxBytes?: number) {
  if (!/(?:^|\/)experience-[a-zA-Z0-9]+\/[a-f0-9]{64}\.(png|wav)$/.test(ref.path) ||
      !ref.path.endsWith("/" + ref.sha256Hex + path.extname(ref.path))) throw Error("Invalid review media reference");
  const file = await resolveBelow(root, ref.path);
  const fd = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.nlink !== 1) throw Error("Invalid review media file");
    let data: Buffer;
    if (maxBytes === undefined) {
      data = await fd.readFile();
    } else {
      if (!Number.isSafeInteger(maxBytes) || info.size > maxBytes) throw Error("Review image exceeds the attachment limit");
      // Bound the read on the verified descriptor, including concurrent growth.
      const buffer = Buffer.allocUnsafe(info.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await fd.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== info.size) throw Error("Review image changed while reading");
      data = buffer.subarray(0, offset);
    }
    if (sha256Hex(data) !== ref.sha256Hex) throw Error("Review media digest mismatch");
    if (file.endsWith(".png")) return { data, image: decodeStandardPngRgba(data) };
    if (data.length <= 44 || data.toString("ascii", 0, 4) !== "RIFF" ||
      data.toString("ascii", 8, 12) !== "WAVE" || data.readUInt32LE(40) !== data.length - 44) throw Error("Invalid WAV");
    return { data };
  } finally {
    await fd.close();
  }
}

export async function readReviewMedia(root: string, ref: ReviewFile,
  options?: { maxBytes: number; viewport: { width: number; height: number } }) {
  const { data, image } = await loadReviewMedia(root, ref, options?.maxBytes);
  const viewport = options?.viewport;
  if (viewport && (image?.width !== viewport.width || image.height !== viewport.height)) throw Error("Wrong review viewport");
  return data;
}

/** Re-open every native frame, including images omitted by attachment budgets.
 * A separately valid crop digest does not prove it came from this frame. */
export async function readActionMedia(root: string, action: ActionEvidence, signal: AbortSignal, maxBytes?: number) {
  const frames = [];
  let first: Pixels | undefined, previous: Pixels | undefined;
  for (const { crop, ...frame } of action.frames) {
    signal.throwIfAborted();
    const { image, data: bytes } = await loadReviewMedia(root, frame, maxBytes);
    if (!image || image.width !== action.width || image.height !== action.height) throw Error("Wrong action viewport");
    first ??= image;
    const change = compareReviewPixels(first, image)!;
    if (change.fraction !== frame.changedFraction ||
        ((action.status === "observed" || action.diagnostics?.transition === "distinct") && previous && (!change.visible ||
          (previous !== first && !compareReviewPixels(previous, image)?.visible))) ||
        (action.diagnostics?.result === "distinct" && frame.role === "after" && !change.visible)) {
      throw Error("Action pixels disagree with evidence");
    }
    previous = image;
    const detail = crop && await loadReviewMedia(root, crop, maxBytes);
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

export interface DifferentialPixels {
  signalEnergy: number;
  noiseEnergy: number;
  excessEnergy: number;
  signalRatio: number;
  contrastingPixels: number;
  distinct: boolean;
}

/** A moving patch can be many cells away by the next screenshot. Retain
 * the strongest observed colour change per idle cell. A displaced sample
 * along the same colour ramp (including a blended edge) is background
 * evidence, not additional contrast. Only compare within a common strip. */
export function idleMotion(before: Pixels, samples: [Pixels, Pixels] | [Pixels, Pixels, Pixels]) {
  const { width, height } = before;
  const size = Math.ceil(Math.min(width, height) / 16);
  const cols = Math.ceil(width / size), rows = Math.ceil(height / size);
  const cells = new Array<{ a: Pixels; b: Pixels; i: number; energy: number } | undefined>(cols * rows);
  const changes = new Uint32Array(cells.length);
  const frames = [before, ...samples];
  const noise = new Uint16Array(width * height);
  for (let y = 0, i = 0; y < height; y++) for (let x = 0; x < width; x++, i++) {
    const cell = Math.floor(y / size) * cols + Math.floor(x / size);
    for (let j = 1; j < frames.length; j++) for (let k = 0; k < j; k++) {
      const a = frames[k]!, b = frames[j]!;
      const energy = distance(a, b, i);
      if (energy <= noise[i]!) continue;
      noise[i] = energy;
      if (energy > (cells[cell]?.energy ?? 0)) cells[cell] = { a, b, i, energy };
    }
    if (noise[i]! >= 8) changes[cell]!++;
  }
  const strips = Array.from({ length: rows + cols }, () => ({
    lo: Infinity, hi: -Infinity, ramps: [] as ((image: Pixels, i: number) => boolean)[],
  }));
  cells.forEach((pair, cell) => {
    if (!pair || changes[cell]! < 4) return;
    const { a, b, i } = pair;
    const ak = i * a.channels, bk = i * b.channels;
    const r = a.pixels[ak]!, g = a.pixels[ak + 1]!, blue = a.pixels[ak + 2]!;
    const dr = b.pixels[bk]! - r, dg = b.pixels[bk + 1]! - g, db = b.pixels[bk + 2]! - blue;
    const lengthSquared = dr * dr + dg * dg + db * db;
    // Project onto the RGB segment between the two observed endpoints.
    const matches = (image: Pixels, index: number) => {
      const p = index * image.channels;
      const x = image.pixels[p]! - r, y = image.pixels[p + 1]! - g, z = image.pixels[p + 2]! - blue;
      const t = Math.max(0, Math.min(1, (x * dr + y * dg + z * db) / lengthSquared));
      return Math.abs(x - t * dr) + Math.abs(y - t * dg) + Math.abs(z - t * db) < 8;
    };
    const row = Math.floor(cell / cols), col = cell % cols;
    for (const [band, pos] of [[row, col], [rows + col, row]] as const) {
      const strip = strips[band]!;
      strip.lo = Math.min(strip.lo, pos);
      strip.hi = Math.max(strip.hi, pos);
      strip.ramps.push(matches);
    }
  });
  function explains(ref: Pixels, target: Pixels, i: number) {
    const row = Math.floor(i / (width * size)), col = Math.floor((i % width) / size);
    for (let axis = 0; axis < 2; axis++) {
      const strip = strips[axis ? rows + col : row]!;
      const pos = axis ? row : col;
      // Extrapolate by at most one average step across the observed span.
      // A single blinking cell cannot veto a remote same-colour response.
      const drift = (strip.hi - strip.lo) / (samples.length - 1);
      if (pos < strip.lo - drift || pos > strip.hi + drift) continue;
      for (const matches of strip.ramps) if (matches(target, i) && matches(ref, i)) return true;
    }
    return false;
  }
  return { noise, explains, multiple: samples.length > 2 };
}

/** Local spatial difference-in-differences across matched active and idle frames.
 * A dynamic background can move similarly in both runs and shift by a few ticks
 * between sessions; taking the 3x3 neighborhood noise floor suppresses moving-edge
 * jitter while preserving genuine local indicators and foreground transitions. */
export function compareDifferentialPixels(
  activeRef: Pixels, activeTarget: Pixels, idleRef: Pixels, idleTarget: Pixels,
  activeBaseline: Pixels = activeRef, idleBaseline: Pixels = idleRef, motion?: ReturnType<typeof idleMotion>,
): DifferentialPixels | undefined {
  const { width, height } = activeRef;
  if ([activeTarget, idleRef, idleTarget, activeBaseline, idleBaseline].some(
    p => p.width !== width || p.height !== height)) return;
  // Three idle phases give a per-pixel temporal noise floor. Keep the
  // spatial guard local too, so neighbouring animation cannot mask a
  // separate response. With just one pair retain the broad noise guard.
  const cellSize = Math.max(1, Math.ceil(Math.min(width, height) / 16));
  const size = motion?.multiple ? Math.min(8, cellSize) : cellSize;
  const cols = Math.ceil(width / size), rows = Math.ceil(height / size);
  const total = cols * rows;
  const actE = new Float64Array(total), crsE = new Float64Array(total);
  // Bin idle energy at half-cell boundaries. Reconstruct full-size windows
  // with independent horizontal and vertical offsets below. Otherwise one
  // drifting 2x2 sprite can split across four idle cells but one active cell.
  const stride = 2 * cols, offset = Math.floor(size / 2);
  const pasE = new Float64Array(stride * 2 * rows), basE = new Float64Array(pasE.length);
  const purePx = new Uint32Array(total);
  const aRef = activeRef.pixels, aT = activeTarget.pixels, iRef = idleRef.pixels, iT = idleTarget.pixels;
  const a0 = activeBaseline.pixels, i0 = idleBaseline.pixels;
  const caRef = activeRef.channels, caT = activeTarget.channels, ciRef = idleRef.channels, ciT = idleTarget.channels;
  const ca0 = activeBaseline.channels, ci0 = idleBaseline.channels;
  for (let y = 0, idx = 0; y < height; y++) {
    const row = Math.floor(y / size) * cols;
    const noiseRow = (Math.floor(y / size) + Math.floor((y + offset) / size)) * stride;
    for (let x = 0; x < width; x++, idx++) {
      const kr = idx * caRef, kT = idx * caT, mr = idx * ciRef, mT = idx * ciT, k0 = idx * ca0, m0 = idx * ci0;
      const dAct = Math.abs(aT[kT]! - aRef[kr]!) + Math.abs(aT[kT + 1]! - aRef[kr + 1]!) + Math.abs(aT[kT + 2]! - aRef[kr + 2]!);
      const dCrs = Math.abs(aT[kT]! - iT[mT]!) + Math.abs(aT[kT + 1]! - iT[mT + 1]!) + Math.abs(aT[kT + 2]! - iT[mT + 2]!);
      const dPas = Math.abs(iT[mT]! - iRef[mr]!) + Math.abs(iT[mT + 1]! - iRef[mr + 1]!) + Math.abs(iT[mT + 2]! - iRef[mr + 2]!);
      const dBas = Math.abs(a0[k0]! - i0[m0]!) + Math.abs(a0[k0 + 1]! - i0[m0 + 1]!) + Math.abs(a0[k0 + 2]! - i0[m0 + 2]!);
      const col = Math.floor(x / size);
      actE[row + col]! += dAct;
      crsE[row + col]! += dCrs;
      const noiseCell = noiseRow + col + Math.floor((x + offset) / size);
      pasE[noiseCell]! += dPas;
      basE[noiseCell]! += dBas;
      const sig = Math.min(dAct, dCrs);
      const bg = Math.max(dPas, dBas, motion?.noise[idx] ?? 0);
      if (sig >= 8 && sig >= bg + 8 && sig >= bg * 1.5 && !motion?.explains(activeRef, activeTarget, idx)) purePx[row + col]!++;
    }
  }
  const windowEnergy = (bins: Float64Array, k: number) =>
    bins[k]! + bins[k + 1]! + bins[k + stride]! + bins[k + stride + 1]!;
  const nbNoise = new Float64Array(total);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      let maxNoise = 0;
      // A 3x3 neighbourhood with overlapping, equally sized windows.
      for (let y = Math.max(0, 2 * r - 2); y <= Math.min(2 * rows - 2, 2 * r + 2); y++) {
        for (let x = Math.max(0, 2 * c - 2); x <= Math.min(stride - 2, 2 * c + 2); x++) {
          const k = y * stride + x;
          maxNoise = Math.max(maxNoise, windowEnergy(pasE, k), windowEnergy(basE, k));
        }
      }
      nbNoise[r * cols + c] = maxNoise;
    }
  }
  let best: DifferentialPixels | undefined;
  const consider = (sig: number, bg: number, px: number) => {
    const excess = sig - bg;
    const ratio = (sig + 1) / (bg + 1);
    const distinct = px >= 4 && excess > 0 && (bg === 0 ? sig >= 32 : ratio >= 1.5 && excess >= 32);
    const cand: DifferentialPixels = {
      signalEnergy: Math.round(sig),
      noiseEnergy: Math.round(bg),
      excessEnergy: Math.round(excess),
      signalRatio: Number(ratio.toFixed(4)),
      contrastingPixels: px,
      distinct,
    };
    if (!best || (cand.distinct !== best.distinct ? cand.distinct : cand.excessEnergy > best.excessEnergy)) {
      best = cand;
    }
  };
  for (let i = 0; i < total; i++) {
    consider(Math.min(actE[i]!, crsE[i]!), nbNoise[i]!, purePx[i]!);
  }
  // Allow tiny intentional pixel-art changes straddling a grid border to pool cleanly.
  if (!best?.distinct && cols >= 2 && rows >= 2) {
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
        consider(
          Math.min(actE[a]! + actE[b]! + actE[d]! + actE[e]!, crsE[a]! + crsE[b]! + crsE[d]! + crsE[e]!),
          nbNoise[a]! + nbNoise[b]! + nbNoise[d]! + nbNoise[e]!,
          purePx[a]! + purePx[b]! + purePx[d]! + purePx[e]!,
        );
      }
    }
  }
  return best ?? { signalEnergy: 0, noiseEnergy: 0, excessEnergy: 0, signalRatio: 1, contrastingPixels: 0, distinct: false };
}

export type ResultPair = { before: Pixels; after: Pixels; idleBefore: Pixels; idleAfter: Pixels; motion?: ReturnType<typeof idleMotion> };

function distance(a: Pixels, b: Pixels, i: number) {
  const x = i * a.channels, y = i * b.channels;
  return Math.abs(a.pixels[x]! - b.pixels[y]!) +
    Math.abs(a.pixels[x + 1]! - b.pixels[y + 1]!) +
    Math.abs(a.pixels[x + 2]! - b.pixels[y + 2]!);
}

/**
 * A moving light can dominate the entire neighbourhood of a stationary switch.
 * Only consider an interior 4x4 change surrounded by an unchanged idle area.
 * A single pair can request confirmation, never establish a result by itself.
 * The second independently timed pair must agree at the same pixels. This is
 * deliberately separate from transition detection (a snap is still a snap).
 */
export function settledResultPatch(first: ResultPair, second?: ResultPair): DifferentialPixels | undefined {
  const { width, height } = first.before;
  const pairs = second ? [first, second] : [first];
  if (pairs.some(pair => [pair.before, pair.after, pair.idleBefore, pair.idleAfter].some(p => p.width !== width || p.height !== height))) return;
  const quiet = new Uint16Array(width);
  const changed = new Uint16Array(width);
  // Dynamic programming over square suffixes. Retain the row containing
  // the central patch until its surrounding eight-pixel guard is complete.
  const guard = 8, side = 4, span = side + 2 * guard;
  const patches = new Uint8Array(width * (guard + 1));
  for (let y = 0; y < height; y++) {
    let diagQuiet = 0, diagChanged = 0;
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      const q = quiet[x]!, c = changed[x]!;
      let stable = true, signal = true;
      for (const pair of pairs) {
        if ((pair.motion?.noise[i] ?? 0) > 3 || distance(pair.before, pair.idleBefore, i) > 3 || distance(pair.before, pair.idleAfter, i) > 3 ||
            distance(first.before, pair.before, i) > 3) {
          stable = false;
          break;
        }
        if (distance(pair.before, pair.after, i) < 32 || distance(first.after, pair.after, i) > 3 ||
            pair.motion?.explains(pair.before, pair.after, i)) signal = false;
      }
      quiet[x] = stable ? 1 + Math.min(diagQuiet, q, x ? quiet[x - 1]! : 0) : 0;
      changed[x] = stable && signal ? 1 + Math.min(diagChanged, c, x ? changed[x - 1]! : 0) : 0;
      diagQuiet = q;
      diagChanged = c;
      patches[(y % (guard + 1)) * width + x] = Number(changed[x]! >= side);
      if (quiet[x]! < span || !patches[((y - guard) % (guard + 1)) * width + x - guard]) continue;
      let energy = 0, noise = 0;
      for (let r = 0; r < side; r++) for (let col = 0; col < side; col++) {
        const k = i - (guard + r) * width - guard - col;
        energy += Math.min(...pairs.map(p => Math.min(distance(p.before, p.after, k), distance(p.idleAfter, p.after, k))));
        noise += Math.max(...pairs.map(p => Math.max(distance(p.before, p.idleBefore, k), distance(p.idleBefore, p.idleAfter, k))));
      }
      return { signalEnergy: energy, noiseEnergy: noise, excessEnergy: energy - noise,
        signalRatio: (energy + 1) / (noise + 1), contrastingPixels: side * side, distinct: Boolean(second) };
    }
  }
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
