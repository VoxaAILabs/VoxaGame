import { FOG_GRID_SIZE as SIZE } from "../sim/vision.ts";

const CELLS = SIZE * SIZE;

// On software WebGL, reconstruct the cubic surface once per field update
// instead of evaluating the spline for millions of fragments. The two samples
// around each texel centre are the cubic B-spline at -1/4 and +1/4 texel.
export class CubicFogRaster {
  readonly size = 2 * SIZE;
  readonly pixels = new Uint8Array(this.size * this.size * 2);
  private readonly rows = new Float32Array(SIZE * this.size);

  write(channel: 0 | 1, values: Float32Array): void {
    for (let y = 0; y < SIZE; y++) {
      const start = y * SIZE;
      const end = start + SIZE - 1;
      for (let x = 0; x < SIZE; x++) {
        const i = start + x;
        const left = values[Math.max(i - 1, start)]!;
        const right = values[Math.min(i + 1, end)]!;
        const center = 235 * values[i]!;
        this.rows[2 * i] = (values[Math.max(i - 2, start)]! + 121 * left + center + 27 * right) / 384;
        this.rows[2 * i + 1] = (27 * left + center + 121 * right + values[Math.min(i + 2, end)]!) / 384;
      }
    }
    const stride = this.size;
    for (let y = 0; y < SIZE; y++) {
      const above = Math.max(y - 1, 0) * stride;
      const below = Math.min(y + 1, SIZE - 1) * stride;
      const top = Math.max(y - 2, 0) * stride;
      const bottom = Math.min(y + 2, SIZE - 1) * stride;
      for (let x = 0; x < stride; x++) {
        const a = this.rows[above + x]!;
        const b = this.rows[below + x]!;
        const center = 235 * this.rows[y * stride + x]!;
        const offset = (2 * y * stride + x) * 2 + channel;
        this.pixels[offset] = Math.round((this.rows[top + x]! + 121 * a + center + 27 * b) / 384);
        this.pixels[offset + 2 * stride] = Math.round((27 * a + center + 121 * b + this.rows[bottom + x]!) / 384);
      }
    }
  }
}

// Symmetric 7-tap Gaussian approximation (sigma ~1.4 cells). Write transposed
// so both passes read contiguous rows and use identical clamped edge handling.
function blurTranspose(src: Uint8Array | Float32Array, dst: Float32Array): void {
  for (let y = 0; y < SIZE; y++) {
    const start = y * SIZE;
    const end = start + SIZE - 1;
    for (let x = 0; x < SIZE; x++) {
      const i = start + x;
      dst[x * SIZE + y] = (
        18 * src[i]! +
        14 * (src[Math.max(start, i - 1)]! + src[Math.min(end, i + 1)]!) +
        7 * (src[Math.max(start, i - 2)]! + src[Math.min(end, i + 2)]!) +
        2 * (src[Math.max(start, i - 3)]! + src[Math.min(end, i + 3)]!)
      ) / 64;
    }
  }
}

class FogChannel {
  readonly current = new Float32Array(CELLS);
  private readonly target = new Float32Array(CELLS);
  private readonly previous = new Uint8Array(CELLS);
  private settling = false;

  update(raw: Uint8Array, scratch: Float32Array, snap: boolean, blend: number): boolean {
    // Sim reuses each byte buffer in place. Comparing references misses new
    // sight; checking the bytes also avoids filtering unchanged explored cells.
    for (let i = 0; i < CELLS; i++) {
      if (snap || raw[i] !== this.previous[i]) {
        this.previous.set(raw);
        blurTranspose(raw, scratch);
        blurTranspose(scratch, this.target);
        this.settling = true;
        break;
      }
    }
    if (!this.settling) return false;
    if (snap) {
      this.current.set(this.target);
      this.settling = false;
      return true;
    }
    if (blend === 0) return false;

    let pending = false;
    for (let i = 0; i < CELLS; i++) {
      const value = this.current[i]!;
      const delta = this.target[i]! - value;
      if (Math.abs(delta) > 0.25) {
        this.current[i] = value + delta * blend;
        pending = true;
      } else {
        this.current[i] = this.target[i]!;
      }
    }
    this.settling = pending;
    return true;
  }
}

/** Presentation only. Never use this history to decide LOS, entities, glows or HUD markers. */
export class FogField {
  readonly visible = new FogChannel();
  readonly explored = new FogChannel();
  private readonly scratch = new Float32Array(CELLS);
  private snap = true;

  invalidate(): void {
    this.snap = true;
  }

  update(visible: Uint8Array, explored: Uint8Array | null | undefined, dt: number): boolean {
    const blend = 1 - Math.exp(-Math.max(0, dt) / 0.085);
    const memory = explored?.length === CELLS ? explored : visible;
    const changed = this.visible.update(visible, this.scratch, this.snap, blend);
    const exploredChanged = this.explored.update(memory, this.scratch, this.snap, blend);
    this.snap = false;
    return changed || exploredChanged;
  }
}
