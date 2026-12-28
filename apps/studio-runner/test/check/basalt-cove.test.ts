import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { CLOUD_LIMITS, validatePublishManifest } from "@pressmake/cloud-contract";
import { expect, it } from "vitest";
import { digest } from "../../src/author/tools.js";
import { compile, verifyBundle } from "../../src/build/isolated.js";
import { scaffoldOfficial } from "../../src/catalog.js";

it("ships the credited Basalt Cove assets for both hardware and software rendering through the official build", async () => {
  const root = await mkdtemp(join(tmpdir(), "basalt-catalog-"));
  try {
    const src = join(root, "source");
    const source = await scaffoldOfficial("basalt-cove", src);
    expect(source.files.reduce((sum, f) => sum + f.bytes, 0)).toBeLessThanOrEqual(CLOUD_LIMITS.maxTotalBytes);
    expect(Math.max(...source.files.map(f => f.bytes))).toBeLessThanOrEqual(CLOUD_LIMITS.maxSingleFileBytes);

    const credits = JSON.parse(await readFile(join(src, "assets/PROVENANCE.json"), "utf8"));
    expect(credits.Westfjords.notice).toContain("Copernicus");
    expect(credits.Westfjords.disclaimer).toBeTruthy();
    expect(credits.Westfjords.redistribution).toBeTruthy();
    const assets = source.files.filter(f => f.path.startsWith("assets/") && f.path !== "assets/PROVENANCE.json");
    const inventory = new Map(assets.map(f => [f.path, f]));
    expect(credits.files).toHaveLength(assets.length);
    for (const { path, sha256, bytes } of credits.files) {
      expect(inventory.get(path), path).toMatchObject({ digest: sha256, bytes });
      inventory.delete(path);
    }
    expect(inventory.size).toBe(0);
    const packed = async (name: string) => gunzipSync(await readFile(join(src, "assets", name + ".u8z")));
    expect((await packed("drive-delta")).length).toBe(1201 * 1201 * 4);
    const layout = JSON.parse((await packed("drive-geometry")).toString("utf8"));
    expect(layout.scans.some(([name]: [string]) => name === "NorthArch")).toBe(true);
    expect(layout.contacts.length).toBeGreaterThan(0);
    expect(layout.anchors.length).toBeGreaterThan(0);

    const input = {
      projectId: "basalt-cove", revision: 1, source, policyVersion: "v1",
      request: { jobId: "catalog", toolchainDigest: "a".repeat(64), manifestDigest: digest(source) },
    };
    const build = await compile(input, src, join(root, "out"), new AbortController().signal);
    const verified = verifyBundle(input, build);
    expect(validatePublishManifest(verified.artifact).ok).toBe(true);
    const published = new Map(verified.play.files.map(f => [f.path, f.digest]));
    for (const { path, digest } of [...assets, source.files.find(f => f.path === "assets/PROVENANCE.json")!]) {
      expect(published.get(path), path).toBe(digest);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 90000);
