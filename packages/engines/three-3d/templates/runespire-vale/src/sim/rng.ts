/**
 * Runespire Vale (圣符峡谷) — Deterministic Seeded PRNG (Mulberry32)
 *
 * Pure TypeScript, zero DOM/THREE dependencies.
 */

export class SeededRng {
  private state: number;

  constructor(seed: number) {
    this.state = (seed | 0) >>> 0;
    if (this.state === 0) {
      this.state = 0x9e3779b9;
    }
  }

  /** Returns a deterministic float in [0, 1). */
  next(): number {
    let t = (this.state = (this.state + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  /** Returns a deterministic float in [min, max). */
  range(min: number, max: number): number {
    return min + (max - min) * this.next();
  }

  /** Returns a deterministic integer in [min, max] inclusive. */
  int(min: number, max: number): number {
    if (max <= min) return Math.floor(min);
    return Math.floor(min) + Math.floor(this.next() * (Math.floor(max) - Math.floor(min) + 1));
  }

  /** Returns true with probability p in [0, 1]. */
  chance(probability: number): boolean {
    if (probability <= 0) return false;
    if (probability >= 1) return true;
    return this.next() < probability;
  }

  /** Deterministically picks one element from a non-empty array. */
  pick<T>(items: readonly T[]): T {
    if (items.length === 0) {
      throw new Error("SeededRng.pick called on empty array");
    }
    const idx = Math.min(items.length - 1, Math.floor(this.next() * items.length));
    return items[idx]!;
  }

  /** Deterministically shuffles an array in place and returns it. */
  shuffle<T>(items: T[]): T[] {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(this.next() * (i + 1));
      const tmp = items[i]!;
      items[i] = items[j]!;
      items[j] = tmp;
    }
    return items;
  }

  getState(): number {
    return this.state;
  }

  setState(state: number): void {
    this.state = state >>> 0;
  }
}

export function createRng(seed: number): SeededRng {
  return new SeededRng(seed);
}
