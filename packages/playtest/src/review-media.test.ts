import { expect, it } from "vitest";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { encodePngRgba } from "@pressmake/core";
import { createReviewStore, readReviewMedia } from "./review-media.js";
import { storeGameAudio } from "./review-audio.js";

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
