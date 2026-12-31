/** Pixel coordinates in the source frame, with exclusive right and bottom edges. */
export interface FrameProbeRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface FrameVisualProbeOptions {
  /** Native RGB PNGs can be scanned directly. Canvas ImageData defaults to RGBA. */
  readonly channels?: 3 | 4;
  readonly allowBrightPlayfield?: boolean;
  readonly allowSaturatedPlayfield?: boolean;
  /** All fraction thresholds use [0, 1]. */
  readonly clippedWhiteFraction?: number;
  readonly colorFloodTileFraction?: number;
  readonly seamWidthFraction?: number;
  /** Minimum lead over both other channels, in byte values. */
  readonly channelDelta?: number;
  /** Minimum luma difference to both neighboring rows, in byte values. */
  readonly seamContrast?: number;
}

export interface FrameVisualDiagnostic {
  readonly code: "clipped_white_blowout" | "single_channel_color_flood" | "horizon_thin_line_seam";
  readonly severity: "advisory";
  readonly region: FrameProbeRegion;
  /** Fraction of playfield pixels, tile pixels or full frame width, respectively. */
  readonly metric: number;
  readonly threshold: number;
  readonly message: string;
}

export interface FrameVisualProbeResult {
  readonly metrics: {
    readonly playfield: FrameProbeRegion;
    readonly clippedWhiteFraction: number;
    /** Inclusive of clipped white. */
    readonly nearWhiteFraction: number;
    readonly denseWhiteCluster: boolean;
    readonly colorFloodTileFraction: number;
    readonly dominantChannel: "red" | "green" | "blue" | null;
    readonly seamWidthFraction: number;
  };
  readonly diagnostics: readonly FrameVisualDiagnostic[];
}

type Pixels = Uint8Array | Uint8ClampedArray;
const colors = ["red", "green", "blue"] as const;
type Cell = Record<typeof colors[number] | "near" | "clipped", number>;

// Overlapping windows avoid splitting a pool at a single arbitrary tile edge.
// Keep only cell counts, independent of capture resolution.
function measurePlayfield(pixels: Pixels, stride: number, channels: number, band: FrameProbeRegion, delta: number) {
  const cols = Math.min(24, band.width), rows = Math.min(16, band.height);
  const xAt = (i: number) => band.x + Math.round(i * band.width / cols);
  const yAt = (i: number) => band.y + Math.round(i * band.height / rows);
  const cells: Cell[] = [];
  let clipped = 0, near = 0;
  for (let row = 0; row < rows; row++) {
    const top = yAt(row), bottom = yAt(row + 1);
    for (let col = 0; col < cols; col++) {
      const left = xAt(col), right = xAt(col + 1);
      const cell = { clipped: 0, near: 0, red: 0, green: 0, blue: 0 };
      for (let y = top; y < bottom; y++) {
        for (let i = y * stride + left * channels; i < y * stride + right * channels; i += channels) {
          // Hidden RGB cannot contribute evidence. Keep the full region as denominator.
          if (channels === 4 && pixels[i + 3]! < 240) continue;
          const r = pixels[i]!, g = pixels[i + 1]!, b = pixels[i + 2]!;
          const low = Math.min(r, g, b);
          if (low >= 242) {
            cell.near++;
            if (low >= 250) cell.clipped++;
          }
          if (r >= 205 && r - Math.max(g, b) >= delta) cell.red++;
          else if (g >= 205 && g - Math.max(r, b) >= delta) cell.green++;
          else if (b >= 205 && b - Math.max(r, g) >= delta) cell.blue++;
        }
      }
      cells.push(cell);
      clipped += cell.clipped;
      near += cell.near;
    }
  }

  let denseWhiteCluster = false;
  let peak = 0, tile = band;
  let dominantChannel: typeof colors[number] | null = null;
  const sum = (index: number, key: keyof Cell, w: number, h: number) => {
    let count = 0;
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) count += cells[index + dy * cols + dx]![key];
    }
    return count;
  };
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const x = xAt(col), y = yAt(row), i = row * cols + col;
      // White needs a dense core with near-white support, not just many isolated strokes.
      if (col + 2 <= cols && row + 2 <= rows) {
        const area = (xAt(col + 2) - x) * (yAt(row + 2) - y);
        if (sum(i, "clipped", 2, 2) >= area * 0.35 && sum(i, "near", 2, 2) >= area * 0.6) denseWhiteCluster = true;
      }
      // A flood must occupy most of a quarter-width, quarter-height tile in one color.
      if (col + 6 > cols || row + 4 > rows) continue;
      const width = xAt(col + 6) - x, height = yAt(row + 4) - y;
      for (const channel of colors) {
        const fraction = sum(i, channel, 6, 4) / (width * height);
        if (fraction > peak) {
          peak = fraction;
          dominantChannel = channel;
          tile = { x, y, width, height };
        }
      }
    }
  }
  const area = band.width * band.height;
  return { clippedWhiteFraction: clipped / area, nearWhiteFraction: near / area,
    denseWhiteCluster: clipped >= 9 && denseWhiteCluster, colorFloodTileFraction: peak, dominantChannel, tile };
}

function longestSeam(pixels: Pixels, width: number, height: number, channels: number, contrast: number) {
  const stride = width * channels;
  const luma = (i: number) => channels === 4 && pixels[i + 3]! < 240 ? NaN :
    0.2126 * pixels[i]! + 0.7152 * pixels[i + 1]! + 0.0722 * pixels[i + 2]!;
  let best = { x: 0, y: 0, width: 0, height: 0 };
  const end = Math.min(height - 1, Math.round(height * 0.62));
  for (let y = Math.max(1, Math.round(height * 0.35)); y < end; y++) {
    let run = 0, thickness = 0;
    for (let x = 0; x < width; x++) {
      const i = y * stride + x * channels;
      const dark = luma(i);
      let line = 0;
      if (dark <= 100) {
        const above = luma(i - stride), below = luma(i + stride);
        if (Math.min(above, below) >= Math.max(150, dark + contrast)) line = 1;
        else if (below <= 100 && y + 1 < end &&
            Math.min(above, luma(i + 2 * stride)) >= Math.max(150, Math.max(dark, below) + contrast)) line = 2;
      }
      if (line === 0 || line !== thickness) run = 0;
      thickness = line;
      if (line && ++run > best.width) {
        best.x = x + 1 - run;
        best.y = y;
        best.width = run;
        best.height = line;
      }
    }
  }
  return best;
}

/** Single-frame review hints only. No scoring, browser globals, PNG decoding or pixel mutation. */
export function analyzeFrameVisualProbes(
  pixels: Pixels, width: number, height: number, options: FrameVisualProbeOptions = {},
): FrameVisualProbeResult {
  const { channels = 4, clippedWhiteFraction = 0.015, colorFloodTileFraction = 0.55,
    seamWidthFraction = 0.4, channelDelta = 110, seamContrast = 85 } = options;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      (channels !== 3 && channels !== 4) || pixels.length !== width * height * channels) {
    throw new RangeError("Expected a tightly packed RGB or RGBA frame with positive integer dimensions");
  }
  if (![clippedWhiteFraction, colorFloodTileFraction, seamWidthFraction].every(n => n >= 0 && n <= 1) ||
      ![channelDelta, seamContrast].every(n => n > 0 && n <= 255)) {
    throw new RangeError("Invalid visual probe threshold");
  }

  const x = Math.round(width * 0.12), y = Math.min(height - 1, Math.round(height * 0.52));
  const playfield = { x, y, width: Math.round(width * 0.88) - x, height: Math.max(1, Math.round(height * 0.92) - y) };
  const { tile, ...field } = measurePlayfield(pixels, width * channels, channels, playfield, channelDelta);
  const seam = longestSeam(pixels, width, height, channels, seamContrast);
  const metrics = { playfield, ...field, seamWidthFraction: seam.width / width };
  const diagnostics: FrameVisualDiagnostic[] = [];
  if (!options.allowBrightPlayfield && field.denseWhiteCluster && field.clippedWhiteFraction >= clippedWhiteFraction) {
    diagnostics.push({ code: "clipped_white_blowout", severity: "advisory", region: playfield,
      metric: field.clippedWhiteFraction, threshold: clippedWhiteFraction,
      message: "Dense clipped highlights may obscure playfield detail. Check exposure and intentional bright surfaces." });
  }
  if (!options.allowSaturatedPlayfield && field.dominantChannel && field.colorFloodTileFraction >= colorFloodTileFraction) {
    diagnostics.push({ code: "single_channel_color_flood", severity: "advisory", region: tile,
      metric: field.colorFloodTileFraction, threshold: colorFloodTileFraction,
      message: "Strong " + field.dominantChannel + " saturation pools in a playfield tile. Check lighting and effects." });
  }
  if (seam.width >= 12 && metrics.seamWidthFraction >= seamWidthFraction) {
    diagnostics.push({ code: "horizon_thin_line_seam", severity: "advisory", region: seam,
      metric: metrics.seamWidthFraction, threshold: seamWidthFraction,
      message: "A thin dark line crosses a bright horizon. Check for unintended seams or visible edges." });
  }
  return { metrics, diagnostics };
}
