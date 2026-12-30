import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePngRgba } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { sha256Hex, verifyBuiltArtifactOnDisk } from "@pressmake/protocol/node";
import { expect, it } from "vitest";
import { readVerifiedExportEntries } from "../host/export-ops.js";
import { playOfflineZip } from "../test-support/offline-zip-browser.js";
import { tapTapH5Adapter } from "./taptap-h5.js";

type Snapshot = { phase: string; tick: number; metrics: { playerX: number; playerY: number } };
const distance = (a: Snapshot, b: Snapshot) =>
  Math.hypot(a.metrics.playerX - b.metrics.playerX, a.metrics.playerY - b.metrics.playerY);

it.each([
  ["pixel-dash", new Phaser2DEngineAdapter(), "ArrowRight"],
  ["reedlight-post", new Three3DEngineAdapter(), "ArrowUp"],
] as const)("plays the real %s H5 archive offline under a nested mount", async (name, engine, key) => {
  const dir = await mkdtemp(join(tmpdir(), "platform-offline-"));
  try {
    const src = join(dir, "src");
    await engine.scaffold(src, name, name);
    const artifact = await engine.build(src, join(dir, "out"), { timeoutMs: 60_000 });
    const { canonicalOutDir, canonicalManifest } = await verifyBuiltArtifactOnDisk(artifact);
    const signal = new AbortController().signal;
    const entries = await readVerifiedExportEntries(canonicalOutDir, canonicalManifest, signal);
    const input = {
      entries, engineId: canonicalManifest.engineId, entry: canonicalManifest.entry, revision: 1,
      artifactDigestHex: artifact.artifactDigestHex, config: { title: name }, signal,
    };
    const { files } = await tapTapH5Adapter.materialize(input);
    const zip = files.get("game.zip")!;
    const second = await tapTapH5Adapter.materialize(input);
    expect(zip.equals(second.files.get("game.zip")!)).toBe(true);
    const requests = await playOfflineZip(zip, async page => {
      const origin = new URL(page.url()).origin;
      expect(new URL(page.url()).pathname).toBe("/games/offline/");
      const external: string[] = [];
      const errors: string[] = [];
      const record = (url: string) => {
        if (/^(https?|wss?):/.test(url) && !url.startsWith(origin + "/")) external.push(url);
      };
      page.on("request", request => record(request.url()));
      page.on("websocket", socket => record(socket.url()));
      page.on("pageerror", error => errors.push(error.message));
      for (const request of await page.requests()) record(request.url());
      // Observe the complete navigation, including blocked requests before load.
      await page.reload();
      const snapshot = () => page.evaluate<Snapshot>("window.__PRESSMAKE__.getSnapshot()");
      await page.locator("#btn-start").click();
      await expect.poll(async () => (await snapshot()).phase).toBe("playing");
      const canvas = page.locator("canvas:visible").first();
      const { rgba, width, height } = decodePngRgba(await canvas.screenshot());
      expect(width * height).toBeGreaterThan(10_000);
      const colors = new Set<number>();
      for (let i = 0; i < rgba.length; i += 64) colors.add((rgba[i]! << 16) | (rgba[i+1]! << 8) | rgba[i+2]!);
      expect(colors.size).toBeGreaterThan(16);
      const first = await snapshot();
      await expect.poll(async () => (await snapshot()).tick).toBeGreaterThan(first.tick + 5);
      const idle = await snapshot();
      expect(distance(first, idle)).toBeLessThan(0.5);
      await page.keyboard.down(key);
      try { await expect.poll(async () => distance(idle, await snapshot())).toBeGreaterThan(2); }
      finally { await page.keyboard.up(key); }
      const moved = await snapshot();
      expect(moved.tick).toBeGreaterThan(idle.tick);
      expect(external).toEqual([]);
      expect(errors).toEqual([]);
      console.info(name, sha256Hex(zip), { width, height, key, idle: distance(first, idle), moved: distance(idle, moved), external });
    });
    expect(requests.some(r => r.file === "assets/main.js")).toBe(true);
    for (const request of requests) {
      expect(request.status, request.file).toBe(200);
      expect(request.hash).toBe(sha256Hex(entries.get(request.file)!));
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 120_000);
