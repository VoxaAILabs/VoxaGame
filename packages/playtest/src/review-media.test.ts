import { expect, it } from "vitest";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { encodePngRgba } from "@pressmake/core";
import type { ActionEvidence } from "@pressmake/protocol";
import {
  compareDifferentialPixels, compareReviewPixels, settledResultPatch, createReviewStore, readActionMedia, readReviewMedia, transientRegion,
} from "./review-media.js";
import { storeGameAudio } from "./review-audio.js";

it("centers an intermediate crop on the moving pose even when its vacated position changed more", () => {
  const pose = (x: number, intensity: number) => {
    const pixels = new Uint8Array(180 * 60 * 3);
    for (let y = 25; y < 35; y++) pixels.fill(intensity, (180*y+x)*3, (180*y+x+10)*3);
    return { width: 180, height: 60, pixels, channels: 3 };
  };
  const start = pose(10, 255), middle = pose(85, 120), end = pose(160, 170);
  const prior = compareReviewPixels(start, middle)!.region;
  expect(prior.x + prior.width).toBeLessThan(85);
  const region = transientRegion(start, middle, end, prior);
  expect(region.x).toBeLessThanOrEqual(85);
  expect(region.x + region.width).toBeGreaterThanOrEqual(95);
  expect(transientRegion(start, end, end, prior)).toBe(prior);
});

it("does not write tracks without capture permission and splits missing audio without inventing samples", async () => {
  const pcm = Buffer.alloc(480).toString("base64");
  const w = { channel: 0, atMs: 20, rate: 48000, gapMs: 0, durationMs: 5, peak: 0, rms: 0, crossings: 0, pcm };
  const saved: Buffer[] = [];
  const store = async (data: Buffer) => { saved.push(data); return { path: "unused", sha256Hex: "a".repeat(64) }; };
  for (const mode of ["silent-intent", "unavailable", "measure"] as const) {
    const r = await storeGameAudio(mode, [w], 30, store);
    expect(r.status).toBe(mode === "measure" ? "measured" : mode);
    expect(r.windows).toHaveLength(mode === "measure" ? 1 : 0);
    expect(JSON.stringify(r)).not.toContain(pcm);
  }
  expect(saved).toHaveLength(0);
  const result = await storeGameAudio("capture", [w, { ...w, gapMs: 7, atMs: 32 }], 30, store);
  expect(result.tracks.map(t => t.atMs)).toEqual([-10, 2]);
  expect(saved.map(s => s.length)).toEqual([524, 524]);
});

it("refuses stale content, parent traversal and symlink substitution", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "review-media-"));
  try {
    const bytes = encodePngRgba({ width: 1, height: 1, rgba: Buffer.from([10, 20, 30, 255]) });
    const ref = await (await createReviewStore(root))(bytes, "png");
    expect(await readReviewMedia(root, ref)).toEqual(bytes);
    await expect(readReviewMedia(root, { ...ref, path: "../" + ref.path })).rejects.toThrow();
    const file = path.join(root, ref.path);
    await writeFile(file, "replacement");
    await expect(readReviewMedia(root, ref)).rejects.toThrow("digest");
    if (process.platform !== "win32") {
      await rm(file);
      await writeFile(path.join(root, "other"), bytes);
      await symlink(path.join(root, "other"), file);
      await expect(readReviewMedia(root, ref)).rejects.toThrow("links");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("corroborates a settled switch beside a sweeping light only at matching positions across two sample pairs", () => {
  const frame = (beam: number, enabled: boolean, offset = 0) => {
    const width = 320, height = 240, pixels = new Uint8Array(width * height * 3);
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      const panel = x >= 268 && x < 312 && y >= 204 && y < 232;
      const lamp = panel && x >= 276 && x < 304 && y >= 212 + offset && y < 224 + offset;
      const light = Math.max(0, 1 - Math.abs(x - beam - 35) / 35) * 0.85;
      const k = (y * width + x) * 3;
      if (lamp) pixels.set(enabled ? [46, 242, 138] : [119, 136, 153], k);
      else if (panel) pixels.set([11, 17, 24], k);
      else pixels.fill(20 + Math.round(210 * light), k, k + 3);
    }
    return { width, height, channels: 3, pixels };
  };
  const before = frame(-10, false);
  const pair = (beam: number, enabled = true, offset = 0) => ({
    before, idleBefore: before, after: frame(beam, enabled, offset), idleAfter: frame(beam, false),
  });
  for (const beam of [200,220,230,240,250,260,270,280,290,300,310]) {
    const first = pair(beam);
    expect(settledResultPatch(first)?.distinct).toBe(false);
    expect(settledResultPatch(first, pair(beam - 22))?.distinct).toBe(true);
    expect(settledResultPatch(first, pair(beam - 22, false))).toBeUndefined(); // transient flash
    expect(settledResultPatch(first, pair(beam - 22, true, 12))).toBeUndefined(); // moving sprite
    expect(settledResultPatch(pair(beam, false), pair(beam - 22, false))).toBeUndefined();
  }
});

it("separates localized causal pixel changes from dynamic background drift and noise", async () => {
  const frame = (barX: number, patch?: { x: number; y: number; size: number; delta: number }) => {
    const width = 320, height = 240, pixels = new Uint8Array(width * height * 4);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const k = (y * width + x) * 4;
        const bar = barX >= 0 && x >= barX && x < barX + 40;
        const hit = patch && x >= patch.x && x < patch.x + patch.size && y >= patch.y && y < patch.y + patch.size;
        pixels[k] = hit ? 40 + patch.delta : bar ? 235 : 40;
        pixels[k + 1] = hit ? 40 + patch.delta : bar ? 235 : 40;
        pixels[k + 2] = hit ? 40 + patch.delta : bar ? 235 : 40;
        pixels[k + 3] = 255;
      }
    }
    return { width, height, channels: 4, pixels };
  };
  const blank = frame(-1);
  // Single pixel and 1-RGB shift must stay indistinct
  expect(compareDifferentialPixels(blank, frame(-1, { x: 9, y: 9, size: 1, delta: 200 }), blank, blank)?.distinct).toBe(false);
  expect(compareDifferentialPixels(blank, frame(-1, { x: 0, y: 0, size: 120, delta: 1 }), blank, blank)?.distinct).toBe(false);
  // Intentional 2x2 tile straddling a cell boundary stays distinct
  expect(compareDifferentialPixels(blank, frame(-1, { x: 9, y: 9, size: 2, delta: 120 }), blank, blank)?.distinct).toBe(true);
  // Fast moving background bar with 8px session-to-session timing jitter and no action must stay indistinct
  expect(compareDifferentialPixels(frame(40), frame(200), frame(40), frame(192))?.distinct).toBe(false);
  // The same 2x2 particle drifts three pixels. Idle straddles a four-cell corner.
  const particle = (x: number) => frame(-1, { x, y: x, size: 2, delta: 175 });
  expect(compareDifferentialPixels(blank, particle(17), blank, particle(14))?.distinct).toBe(false);
  expect(compareDifferentialPixels(blank, particle(14), blank, blank)?.distinct).toBe(true);
  // Sweep a full cell in both axes. One edge can straddle the original
  // grid while the other straddles a half-cell-shifted grid.
  for (let x = 30; x < 45; x++) for (let y = 30; y < 45; y++) {
    const active = frame(-1, { x, y, size: 2, delta: 100 });
    const idle = frame(-1, { x: x - 3, y: y - 3, size: 2, delta: 100 });
    expect(compareDifferentialPixels(blank, active, blank, idle)?.distinct, "drift " + x + "," + y).toBe(false);
    expect(compareDifferentialPixels(blank, frame(-1, { x, y, size: 2, delta: 3 }), blank, blank)?.distinct,
      "clean " + x + "," + y).toBe(true);
  }
  // Same dynamic background bar plus an 8x8 settled indicator change is clearly distinct
  const withIndicator = compareDifferentialPixels(
    frame(40), frame(200, { x: 2, y: 210, size: 8, delta: 180 }), frame(40), frame(192),
  );
  expect(withIndicator?.distinct).toBe(true);
  expect(withIndicator?.contrastingPixels).toBeGreaterThanOrEqual(64);

  // readActionMedia rejects an insufficient action claiming diagnostics.result="distinct" with invisible pixel change
  const root = await mkdtemp(path.join(os.tmpdir(), "review-media-diag-"));
  try {
    const store = await createReviewStore(root);
    const a = Buffer.alloc(16 * 16 * 4, 40);
    const b = Buffer.from(a);
    b[0] = 250; // 1 pixel only -> fraction > 0 but visible === false
    const refA = await store(encodePngRgba({ width: 16, height: 16, rgba: a }), "png");
    const refB = await store(encodePngRgba({ width: 16, height: 16, rgba: b }), "png");
    const frac = 1 / (16 * 16);
    const forged: ActionEvidence = {
      id: "forged", action: "Tap", expected: "Update", viewportId: "desktop", width: 16, height: 16,
      mode: "motion", basis: "declared", status: "insufficient", reason: "No transition",
      planDigestHex: "1".repeat(64),
      inputs: [{ step: 0, control: "KeyA", down: true, atMs: 0 }, { step: 0, control: "KeyA", down: false, atMs: 50 }],
      frames: [
        { ...refA, role: "before", atMs: -10, uncertaintyMs: 2, tick: 0, phase: "playing", changedFraction: 0, changes: [] },
        { ...refB, role: "after", atMs: 80, uncertaintyMs: 2, tick: 1, phase: "playing", changedFraction: frac, changes: [] },
      ],
      idleCompared: true, captures: 4, elapsedMs: 100,
      diagnostics: { outcome: "confirmed", transition: "missing", result: "distinct", contactVisibility: "unverified" },
    };
    await expect(readActionMedia(root, forged, new AbortController().signal)).rejects.toThrow(/disagree/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
