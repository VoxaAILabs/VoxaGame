import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256FileStreaming } from "@pressmake/protocol/node";
import { PlayManifestSchema } from "../../../cloud-contract/src/play/index.js";
import { validatePublishManifest } from "../../../cloud-contract/src/manifest-security.js";
import {
  PLAY_TRANSFER_BUDGET_BYTES,
  Phaser2DEngineAdapter,
  computePlayManifestDigest,
  evaluatePlayTransferBudget,
} from "./adapter.js";

const LIMITS = { timeoutMs: 60_000 };

describe("@pressmake/engine-phaser-2d — staged PlayManifest packaging and feed builds", () => {
  it.each([
    { skeletonId: "blank", releaseId: "blank2d00101", title: "Blank Phaser Feed" },
    { skeletonId: "pixel-dash", releaseId: "pixel0000101", title: "Pixel Dash Feed" },
    { skeletonId: "gate-rush", releaseId: "gaterush0102", title: "Gate Rush Feed" },
  ] as const)(
    "builds $skeletonId and emits a PlayManifest matching exact sealed files, digests, and stages with zero build() regression",
    async ({ skeletonId, releaseId, title }) => {
      const base = await mkdtemp(path.join(tmpdir(), `voxa-phaser-feed-${skeletonId}-`));
      const srcDir = path.join(base, "project");
      const outOfficial = path.join(base, "out-official");
      const outDirect = path.join(base, "out-direct");
      const outPreview = path.join(base, "out-preview");
      const adapter = new Phaser2DEngineAdapter();

      try {
        await adapter.scaffold(srcDir, skeletonId, title);

        const compiled = await adapter.buildWithPlayManifest(srcDir, outOfficial, LIMITS, {
          releaseId,
          projectId: skeletonId,
          buildId: `build_${skeletonId}_1`,
          remix: { allowed: true, editableSnapshot: true },
        });
        expect(compiled.validation.ok).toBe(true);
        expect(compiled.validation.issues).toEqual([]);
        expect(compiled.artifact).toBeDefined();
        expect(compiled.playManifestPackage).toBeDefined();

        const artifact = compiled.artifact!;
        const pkg = compiled.playManifestPackage!;
        expect(pkg.manifest).toMatchObject(JSON.parse(await readFile(path.join(srcDir, "src/voxa-play.json"), "utf8")));

        // Zero regression to desktop build() output identity.
        const directArtifact = await adapter.build(srcDir, outDirect, LIMITS);
        expect(directArtifact.artifactDigestHex).toBe(artifact.artifactDigestHex);
        expect(directArtifact.builtFromSourceRev).toBe(artifact.builtFromSourceRev);
        expect(directArtifact.manifest).toEqual(artifact.manifest);

        // Fast preview emits an explicit non-official receipt with semanticCheck="pending".
        const preview = await adapter.buildPreviewFast(srcDir, outPreview, LIMITS);
        expect(preview.kind).toBe("preview");
        expect(preview.official).toBe(false);
        expect(preview.semanticCheck).toBe("pending");
        expect(preview.artifact.artifactDigestHex).toBe(artifact.artifactDigestHex);

        // Strict validation against the frozen @pressmake/cloud-contract schema & publish manifest validator.
        const parsed = PlayManifestSchema.parse(pkg.manifest);
        expect(parsed.schemaVersion).toBe(1);
        expect(parsed.releaseId).toBe(releaseId);
        expect(parsed.projectId).toBe(skeletonId);
        expect(parsed.artifactDigest).toBe(artifact.artifactDigestHex);
        expect(parsed.entry).toBe("index.html");
        expect(parsed.engine).toBe("phaser-2d");
        expect(parsed.runtimeVersion).toBe(adapter.runtimePackVersion);
        expect(parsed.contractVersion).toBe(1);
        expect(parsed.sharedRuntime).toBeUndefined();
        expect("manifestDigest" in parsed).toBe(false);
        expect(pkg.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(pkg.manifestDigest).toBe(computePlayManifestDigest(pkg.manifest));
        expect(pkg.buildId).toBe(`build_${skeletonId}_1`);

        // Every manifest entry matches the exact sealed file bytes and SHA-256 digest on disk.
        expect(parsed.files.length).toBe(artifact.manifest.files.length);
        for (const entry of parsed.files) {
          const sealed = artifact.manifest.files.find((f) => f.path === entry.path);
          expect(sealed).toBeDefined();
          const onDisk = await sha256FileStreaming(path.join(outOfficial, entry.path));
          expect(entry.bytes).toBe(onDisk.bytes);
          expect(entry.digest).toBe(onDisk.sha256Hex);
          expect(entry.digest).toBe(sealed!.sha256Hex);
          expect(entry.estimatedTransferBytes).toBeLessThanOrEqual(entry.bytes);
        }

        // Entry trio is grouped in first_paint and publish manifest validation passes cleanly.
        expect(parsed.files.find((f) => f.path === "index.html")?.stage).toBe("first_paint");
        expect(parsed.files.find((f) => f.path === "assets/main.js")?.stage).toBe("first_paint");
        expect(parsed.files.find((f) => f.path === "assets/style.css")?.stage).toBe("first_paint");
        expect(parsed.splash.firstInteractiveBytes).toBe(pkg.budget.firstInteractiveTransferBytes);
        expect(["fast", "enhanced", "heavy"]).toContain(pkg.budget.tier);
        expect(pkg.budget).toEqual(evaluatePlayTransferBudget(pkg.manifest.files));

        if (skeletonId === "gate-rush") {
          expect(parsed.files.some((f) => f.stage === "next_segment")).toBe(true);
          expect(parsed.files.find((f) => f.path === "assets/titan-boss.png")?.stage).toBe("next_segment");
        }

        const publishResult = validatePublishManifest({
          schemaVersion: 1,
          engineId: parsed.engine,
          servingProfile: "standard-static",
          entry: parsed.entry,
          artifactDigestHex: parsed.artifactDigest,
          totalBytes: parsed.files.reduce((sum, f) => sum + f.bytes, 0),
          files: parsed.files.map((f) => ({
            path: f.path,
            bytes: f.bytes,
            sha256Hex: f.digest,
            contentType: f.mime,
          })),
        });
        expect(publishResult.ok).toBe(true);
      } finally {
        await rm(base, { recursive: true, force: true });
      }
    },
    90_000,
  );

  it("supports optional pinned sharedRuntime metadata while rejecting user external script URLs and missing fallbacks", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "voxa-phaser-shared-rt-"));
    const srcDir = path.join(base, "project");
    const outDir = path.join(base, "out");
    const adapter = new Phaser2DEngineAdapter();

    try {
      await adapter.scaffold(srcDir, "pixel-dash", "Shared Runtime Test");
      const artifact = await adapter.build(srcDir, outDir, LIMITS);

      const pinned = await adapter.buildPlayManifest(artifact, {
        releaseId: "pixelshared01",
        sharedRuntime: {
          version: "phaser-shared@3.88.2",
          digest: "a".repeat(64),
          dependencyLock: "b".repeat(64),
          singleton: true,
          fallback: "assets/main.js",
        },
      });
      const parsed = PlayManifestSchema.parse(pinned.manifest);
      expect(parsed.sharedRuntime).toEqual({
        version: "phaser-shared@3.88.2",
        digest: "a".repeat(64),
        dependencyLock: "b".repeat(64),
        singleton: true,
        fallback: "assets/main.js",
      });

      // Reject external URL in sharedRuntime version or fallback.
      await expect(
        adapter.buildPlayManifest(artifact, {
          releaseId: "pixelshared02",
          sharedRuntime: {
            version: "https://cdn.example.com/phaser.min.js",
            digest: "a".repeat(64),
            dependencyLock: "b".repeat(64),
            singleton: true,
            fallback: "assets/main.js",
          },
        }),
      ).rejects.toThrow();

      await expect(
        adapter.buildPlayManifest(artifact, {
          releaseId: "pixelshared03",
          sharedRuntime: {
            version: "phaser-shared@3.88.2",
            digest: "a".repeat(64),
            dependencyLock: "b".repeat(64),
            singleton: true,
            fallback: "https://cdn.example.com/fallback.js",
          },
        }),
      ).rejects.toThrow();

      // Reject fallback path absent from sealed files[].
      await expect(
        adapter.buildPlayManifest(artifact, {
          releaseId: "pixelshared04",
          sharedRuntime: {
            version: "phaser-shared@3.88.2",
            digest: "a".repeat(64),
            dependencyLock: "b".repeat(64),
            singleton: true,
            fallback: "assets/nonexistent.js",
          },
        }),
      ).rejects.toThrow();

      expect(PLAY_TRANSFER_BUDGET_BYTES.fastTierMaxBytes).toBe(768 * 1024);
      expect(PLAY_TRANSFER_BUDGET_BYTES.enhancedTierMaxBytes).toBe(1536 * 1024);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 60_000);

  it("allows templates importing @pressmake/game-sdk/voxa-play to validate, build, and emit PlayManifest cleanly", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "voxa-phaser-voxaplay-"));
    const srcDir = path.join(base, "project");
    const outDir = path.join(base, "out");
    const adapter = new Phaser2DEngineAdapter();

    try {
      await adapter.scaffold(srcDir, "pixel-dash", "Pixel Dash VoxaPlay");
      const mainPath = path.join(srcDir, "src/main.ts");
      const originalMain = await readFile(mainPath, "utf8");
      await writeFile(
        mainPath,
        [
          'import type { VoxaPlayRuntime } from "@pressmake/game-sdk/voxa-play";',
          'import * as voxaPlayModule from "@pressmake/game-sdk/voxa-play";',
          "function __checkVoxaPlay(rt: VoxaPlayRuntime | null): void {",
          "  if (rt) { rt.dispose(); void rt.declarations; void rt.receive; }",
          "}",
          "__checkVoxaPlay(null);",
          "void voxaPlayModule;",
          originalMain,
        ].join("\n"),
        "utf8",
      );

      const deps = await adapter.inspectProjectDependencies(srcDir);
      expect(deps.builtins).toContain("@pressmake/game-sdk/voxa-play");

      const compiled = await adapter.buildWithPlayManifest(srcDir, outDir, LIMITS, {
        releaseId: "pixelvoxaplay1",
        projectId: "pixel-dash",
      });
      expect(compiled.validation.ok).toBe(true);
      expect(compiled.validation.issues).toEqual([]);
      expect(compiled.artifact).toBeDefined();
      expect(compiled.playManifestPackage).toBeDefined();
      expect(PlayManifestSchema.parse(compiled.playManifestPackage!.manifest).artifactDigest).toBe(
        compiled.artifact!.artifactDigestHex,
      );
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 60_000);

  it("allows local desktop builds exceeding 15 MiB single-file and 100 MiB total caps while keeping cloud limits intact", async () => {
    expect(PLAY_TRANSFER_BUDGET_BYTES.maxSingleFileBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(PLAY_TRANSFER_BUDGET_BYTES.maxTotalBytes).toBe(Number.MAX_SAFE_INTEGER);

    const base = await mkdtemp(path.join(tmpdir(), "voxa-phaser-large-local-"));
    const srcDir = path.join(base, "project");
    const outDir = path.join(base, "out");
    const adapter = new Phaser2DEngineAdapter();

    try {
      await adapter.scaffold(srcDir, "blank", "High Fidelity 2D Local");
      const mediaDir = path.join(srcDir, "assets", "media");
      await mkdir(mediaDir, { recursive: true });
      const fileSize = 18 * 1024 * 1024;
      for (let i = 0; i < 6; i++) {
        const packPath = path.join(mediaDir, `atlas-${i}.png`);
        await writeFile(packPath, "PNG");
        await truncate(packPath, fileSize);
      }

      const compiled = await adapter.buildWithPlayManifest(srcDir, outDir, LIMITS, {
        releaseId: "large2dlocal01",
        projectId: "high-fidelity-2d",
      });
      expect(compiled.validation.ok).toBe(true);
      expect(compiled.artifact).toBeDefined();
      expect(compiled.artifact!.manifest.totalBytes).toBeGreaterThan(100 * 1024 * 1024);
      expect(compiled.playManifestPackage).toBeDefined();
      expect(
        compiled.playManifestPackage!.manifest.files.some((item) => item.bytes === fileSize),
      ).toBe(true);
      // Cloud web publishing schema still enforces 15 MiB single-file and 100 MiB total caps.
      expect(PlayManifestSchema.safeParse(compiled.playManifestPackage!.manifest).success).toBe(false);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 60_000);
});
