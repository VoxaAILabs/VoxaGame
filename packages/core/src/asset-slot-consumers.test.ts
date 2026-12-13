import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { rewriteLegacyAssetReferences } from "./asset-slot-consumers.js";
import { createRestrictedWorkspaceOps } from "./sandbox.js";

it("updates complete legacy URLs and keeps URL suffixes, different filenames, and authored text", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "voxa-legacy-slot-"));
  try {
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "index.html"), '<img src=./assets/a.png?v=2><img src="assets/a.png.bak">');
    await writeFile(path.join(root, "src/game.ts"), 'load("./assets/a.png#hero"); info("Original file: assets/a.png");');
    await rewriteLegacyAssetReferences(createRestrictedWorkspaceOps(root), "src/assets.manifest.json", new Map([["assets/a.png", "assets/b.png"]]));
    expect(await readFile(path.join(root, "index.html"), "utf8")).toBe('<img src=./assets/b.png?v=2><img src="assets/a.png.bak">');
    expect(await readFile(path.join(root, "src/game.ts"), "utf8")).toBe('load("./assets/b.png#hero"); info("Original file: assets/a.png");');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
