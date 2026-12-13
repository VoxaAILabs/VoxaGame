import { appendFile, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, it } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { sha256Hex } from "@pressmake/protocol/node";
import { exportSealedArtifactToZip, extractZipEntries } from "../zip-export.js";
import { openSlotFixture } from "./asset-slot-test-project.js";

it("recognizes the negotiated tuning bridge but never prunes a custom consumer's texture", async () => {
  const p = await openSlotFixture("phaser-2d", "pixel-dash");
  try {
    const image = (seed: number) => encodePngRgba({ width: 192, height: 128,
      rgba: Uint8Array.from({ length: 192 * 128 * 4 }, (_, i) => i % 4 === 3 ? 255 : (i + seed) % 251) });
    const a = image(2);
    const first = await p.adopt("hero-fox", a);
    const active = await p.adopt("hero-fox", image(3));
    const author = "assets/my-hero.png";
    await writeFile(path.join(p.project, author), a);
    const bridge = path.join(p.project, "src/game/previewBridge.ts");
    const source = await readFile(bridge, "utf8");
    expect(source).toContain("bridge.handleTuningMessage(msg, port)");
    expect(source).toContain("tuningReadback: true");
    const build = async (label: string) => {
      const artifact = await new Phaser2DEngineAdapter().build(p.project, path.join(p.root, label), { timeoutMs: 30_000 });
      expect(artifact.builtFromSourceRev).toBe((await p.store.snapshotSource(p.project)).sourceRev);
      const file = path.join(p.root, label + ".zip");
      await exportSealedArtifactToZip(artifact, file);
      const entries = extractZipEntries(await readFile(file));
      expect(sha256Hex(entries.get(active.adoptedPath)!)).toBe(active.contentHash);
      expect(sha256Hex(entries.get(author)!)).toBe(first.contentHash);
      expect(sha256Hex(await readFile(path.join(p.project, first.adoptedPath)))).toBe(first.contentHash);
      console.log("GRAPH", JSON.stringify({ label, source: artifact.builtFromSourceRev, retained: entries.has(first.adoptedPath),
        artifact: artifact.artifactDigestHex, zip: sha256Hex(await readFile(file)), members: entries.size }));
      return entries;
    };
    expect((await build("current")).has(first.adoptedPath)).toBe(false);
    await appendFile(bridge, '\nconsole.info(' + JSON.stringify(first.adoptedPath) + ');\n');
    expect(sha256Hex((await build("custom")).get(first.adoptedPath)!)).toBe(first.contentHash);
  } finally {
    p.media.close();
    await rm(p.root, { recursive: true, force: true });
  }
});
