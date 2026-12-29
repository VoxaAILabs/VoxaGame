import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { inferArtifactContentType, type BuiltArtifact } from "../protocol/src/artifact.js";
import { normalizeAndHashManifest, sha256Hex } from "../protocol/src/node-hash.js";
import * as phaser from "./phaser-2d/src/adapter.js";
import * as three from "./three-3d/src/adapter.js";

const entry = "index.html";

async function seal(engineId: string): Promise<BuiltArtifact> {
  const outDir = await realpath(await mkdtemp(path.join(tmpdir(), "play-manifest-")));
  onTestFinished(() => rm(outDir, { recursive: true, force: true }));

  // Keep text shorter than a compressed frame so the golden bytes are independent of zlib versions.
  const files = [];
  for (const [name, data] of [[entry, "<p>"], ["a.js", "1"], ["poster.png", "PNG"]] as const) {
    await writeFile(path.join(outDir, name), data);
    files.push({
      path: name,
      bytes: Buffer.byteLength(data),
      sha256Hex: sha256Hex(data),
      contentType: inferArtifactContentType(name),
    });
  }
  const { canonicalManifest, artifactDigestHex, artifactDigestLabel } = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId,
    entry,
    servingProfile: "standard-static",
    files,
    totalBytes: files.reduce((sum, file) => sum + file.bytes, 0),
  });
  return { outDir, manifest: canonicalManifest, artifactDigestHex, artifactDigestLabel, durationMs: 0, warnings: [] };
}

// Captured independently from each adapter before extracting the shared builder.
describe.each([
  {
    engine: "phaser-2d",
    api: phaser,
    escape: "Import path escapes build root",
    digest: "962454d282a95ed1978e0444df074915c1c94f3755581cd16436a7d0ecaeb9ee",
    packageHash: "28584f64d2805ecb914db08f9e4c8e06517b50c82618ff2754e9f82a10359139",
  },
  {
    engine: "three-3d",
    api: three,
    escape: "Import path escapes project root",
    digest: "b785f3eff5c179ff58832e047b14c6f2f2133bd9f37543832a215e5748994bcc",
    packageHash: "e7a66da3885bb26baaff8f14e55e0e2c7444743215dcd4f9cc863efa010d5245",
  },
] as const)("$engine PlayManifest compatibility", ({ engine, api, escape, digest, packageHash }) => {
  const options = { engine, runtimeVersion: "fixture@1" };

  it("preserves the entire serialized package, detached digest and graph validation", async () => {
    const artifact = await seal(engine);
    const pkg = await api.buildStagedPlayManifest(artifact, {
      ...options,
      buildId: "fixture-build-01",
      stageOverrides: { [entry]: "high_detail", "a.js": "next_segment" },
      fileAlternatives: { "poster.png": ["a.js"] },
    });
    expect(pkg.manifestDigest).toBe(digest);
    expect(api.computePlayManifestDigest(pkg.manifest)).toBe(digest);
    expect(sha256Hex(JSON.stringify(pkg))).toBe(packageHash);
    expect(pkg.manifest.files.map(file => file.stage)).toEqual(["next_segment", "first_paint", "first_interactive"]);
    expect(() => api.computePlayManifestDigest({ ...pkg.manifest, entry: "absent.html" }))
      .toThrow("Invalid PlayManifest file graph or limits");
  });

  it("preserves stage precedence and the strict long-audio threshold", () => {
    const classify = (name: string, bytes: number) => api.classifyPlayFileStage(name, entry, bytes, {
      entryLinkedPaths: new Set(["assets/boss.js", "assets/theme.css"]),
      stageOverrides: { [entry]: "high_detail", "assets/theme.css": "next_segment" },
    });
    expect(classify(entry, 1)).toBe("first_paint");
    expect(classify("assets/boss.js", 1)).toBe("first_paint");
    expect(classify("assets/theme.css", 1)).toBe("next_segment");
    expect(classify("music/dawn.HDR", 1)).toBe("high_detail");
    expect(classify("sound.ogg", 262144)).toBe("first_interactive");
    expect(classify("sound.ogg", 262145)).toBe("next_segment");
  });

  it("counts every stage and keeps entry and instant-play overages advisory", () => {
    const file = (name: string, stage: phaser.PlayManifestStage, bytes: number) => ({
      path: name, mime: inferArtifactContentType(name), digest: "a".repeat(64), bytes, estimatedTransferBytes: bytes, stage,
    });
    const budget = (bytes: number) => api.evaluatePlayTransferBudget([file(entry, "first_paint", bytes)]);
    expect(budget(409600).warnings).toEqual([]);
    expect(budget(786432).tier).toBe("fast");
    expect(budget(786433).tier).toBe("enhanced");
    expect(budget(1572864).tier).toBe("enhanced");
    expect(api.evaluatePlayTransferBudget([
      file(entry, "first_paint", 409601),
      file("icon.png", "first_paint", 2),
      file("a.js", "first_interactive", 1163262),
      file("level-2.glb", "next_segment", 3),
      file("sky.hdr", "high_detail", 4),
    ])).toStrictEqual({
      tier: "heavy",
      entryTransferBytes: 409601,
      firstPaintTransferBytes: 409603,
      firstInteractiveTransferBytes: 1572865,
      nextSegmentTransferBytes: 3,
      highDetailTransferBytes: 4,
      totalRawBytes: 1572872,
      totalEstimatedTransferBytes: 1572872,
      exceedsInstantPlayBudget: true,
      exceedsEntryTarget: true,
      warnings: [
        "Entry transfer estimate (409601 B) exceeds 400 KiB advisory instant-play target (409600 B); ordinary publishing remains allowed.",
        "First-interactive transfer estimate (1572865 B) exceeds 1.5 MiB enhanced instant-play budget (1572864 B); flagged as heavy without blocking ordinary publish.",
      ],
      thresholds: { entryTargetBytes: 409600, fastTierMaxBytes: 786432, enhancedTierMaxBytes: 1572864 },
    });
  });

  it("preserves hard limits, path and integrity errors, including the adapter's root check", async () => {
    const artifact = await seal(engine);
    const html = artifact.manifest.files.find(file => file.path === entry)!;
    const js = artifact.manifest.files.find(file => file.path === "a.js")!;
    const build = (files: BuiltArtifact["manifest"]["files"], start = entry) =>
      api.buildStagedPlayManifest({ ...artifact, manifest: { ...artifact.manifest, files, entry: start } }, options);

    await expect(build([js])).rejects.toThrow(new Error("Sealed artifact missing entry file: index.html"));
    await expect(build(Array(513).fill(html))).rejects.toThrow(new Error("Artifact has 513 files, exceeding max 512"));
    await expect(build([html, { ...js, path: "../a.js" }])).rejects.toThrow(
      new Error('Invalid or unsafe segment ".." in artifact path: ../a.js'),
    );
    await expect(build([html, { ...js, path: "CON.js" }])).rejects.toThrow(
      new Error('Windows reserved device name forbidden in path segment "CON.js": CON.js'),
    );
    await expect(build([{ ...html, path: "../index.html" }], "../index.html")).rejects.toThrow(
      new Error(`${escape}: ${path.join(artifact.outDir, "../index.html")}`),
    );
    await build([html, js]);
    await writeFile(path.join(artifact.outDir, "a.js"), "2");
    await expect(build([html, js])).rejects.toThrow(new Error("Sealed file SHA-256 mismatch for a.js"));
    await writeFile(path.join(artifact.outDir, entry), "<b>");
    await expect(build([html])).rejects.toThrow(new Error("Sealed entry file failed integrity verification: index.html"));
  });
});
