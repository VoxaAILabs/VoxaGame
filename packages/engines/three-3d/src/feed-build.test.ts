import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { sha256FileStreaming } from "@pressmake/protocol/node";
import { PlayManifestSchema } from "../../../cloud-contract/src/play/index.js";
import { validatePublishManifest } from "../../../cloud-contract/src/manifest-security.js";
import {
  PLAY_TRANSFER_BUDGET_BYTES,
  Three3DEngineAdapter,
  computePlayManifestDigest,
  evaluatePlayTransferBudget,
} from "./adapter.js";

const LIMITS = { timeoutMs: 90_000 };

describe("@pressmake/engine-three-3d — staged PlayManifest packaging and feed builds", () => {
  it.each([
    {
      skeletonId: "blank",
      releaseId: "blank3d00101",
      title: "Blank Three Feed",
      expectedTier: "fast" as const,
    },
    {
      skeletonId: "breakwater-ops",
      releaseId: "breakwater01",
      title: "Operation Breakwater",
      expectedTier: "heavy" as const,
    },
    {
      skeletonId: "brasswind-skyport",
      releaseId: "brass0000101",
      title: "Brasswind Skyport Feed",
      expectedTier: "fast" as const,
    },
    {
      skeletonId: "atelier-chronometer",
      releaseId: "atelier00102",
      title: "Atelier Chronometer Feed",
      expectedTier: "fast" as const,
    },
    {
      skeletonId: "reedlight-post",
      releaseId: "reedlight103",
      title: "Reedlight Post Feed",
      expectedTier: "enhanced" as const,
    },
    {
      skeletonId: "runespire-vale",
      releaseId: "aegis0000104",
      title: "Aegis of Glory",
      expectedTier: "heavy" as const,
    },
    {
      skeletonId: "open-world-racing",
      releaseId: "racing000105",
      title: "Open-World Racing",
      expectedTier: "heavy" as const,
    },
    {
      skeletonId: "basalt-cove",
      releaseId: "basalt000106",
      title: "Basalt Cove",
      expectedTier: "heavy" as const,
    },
  ])(
    "builds $skeletonId and emits a valid staged PlayManifest ($expectedTier tier) with exact sealed files and zero build() regression",
    async ({ skeletonId, releaseId, title, expectedTier }) => {
      const base = await mkdtemp(path.join(tmpdir(), `voxa-three-feed-${skeletonId}-`));
      const srcDir = path.join(base, "project");
      const outOfficial = path.join(base, "out-official");
      const outDirect = path.join(base, "out-direct");
      const outPreview = path.join(base, "out-preview");
      const adapter = new Three3DEngineAdapter();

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

        // Fast preview skips synchronous TS semantic check and emits a non-official receipt.
        const preview = await adapter.buildPreviewFast(srcDir, outPreview, LIMITS);
        expect(preview.kind).toBe("preview");
        expect(preview.official).toBe(false);
        expect(preview.semanticCheck).toBe("pending");
        expect(preview.artifact.artifactDigestHex).toBe(artifact.artifactDigestHex);

        // Strict validation against the frozen @pressmake/cloud-contract schema.
        const parsed = PlayManifestSchema.parse(pkg.manifest);
        expect(parsed.schemaVersion).toBe(1);
        expect(parsed.releaseId).toBe(releaseId);
        expect(parsed.projectId).toBe(skeletonId);
        expect(parsed.artifactDigest).toBe(artifact.artifactDigestHex);
        expect(parsed.entry).toBe("index.html");
        expect(parsed.engine).toBe("three-3d");
        expect(parsed.runtimeVersion).toBe(adapter.runtimePackVersion);
        expect(parsed.contractVersion).toBe(1);
        expect(parsed.viewportMode).toBe("responsive");
        expect(parsed.sharedRuntime).toBeUndefined();
        expect("manifestDigest" in parsed).toBe(false);
        expect(pkg.manifestDigest).toMatch(/^[0-9a-f]{64}$/);
        expect(pkg.manifestDigest).toBe(computePlayManifestDigest(pkg.manifest));

        // Verify every PlayManifest file against the exact sealed files on disk.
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

        // Verify staged file grouping & budget tier evaluation (heavy never blocks ordinary publish).
        expect(pkg.budget.tier).toBe(expectedTier);
        expect(pkg.budget).toEqual(evaluatePlayTransferBudget(pkg.manifest.files));
        expect(parsed.splash.firstInteractiveBytes).toBe(pkg.budget.firstInteractiveTransferBytes);
        expect(parsed.files.find((f) => f.path === "index.html")?.stage).toBe("first_paint");
        expect(parsed.files.find((f) => f.path === "assets/main.js")?.stage).toBe("first_paint");
        expect(parsed.files.find((f) => f.path === "assets/style.css")?.stage).toBe("first_paint");

        if (skeletonId === "reedlight-post") {
          expect(parsed.files.find((f) => f.path === "assets/models/capybara.glb")?.stage).toBe(
            "first_interactive",
          );
          expect(pkg.budget.exceedsInstantPlayBudget).toBe(false);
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
    120_000,
  );

  it("separates fast preview bundling from semantic TypeScript verification and rejects external sharedRuntime URLs", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "voxa-three-preview-vs-semantic-"));
    const srcDir = path.join(base, "project");
    const outPreview = path.join(base, "out-preview");
    const outOfficial = path.join(base, "out-official");
    const adapter = new Three3DEngineAdapter();

    try {
      await adapter.scaffold(srcDir, "brasswind-skyport", "Semantic Separation");
      const mainPath = path.join(srcDir, "src/main.ts");
      const original = await readFile(mainPath, "utf8");
      // Inject a pure TypeScript type error that esbuild strips during fast preview but TS semantic verification catches.
      await writeFile(mainPath, `${original}\nconst __semanticTypeMismatch: number = "not-a-number";\nvoid __semanticTypeMismatch;\n`, "utf8");

      const preview = await adapter.buildPreviewFast(srcDir, outPreview, LIMITS);
      expect(preview.kind).toBe("preview");
      expect(preview.official).toBe(false);
      expect(preview.semanticCheck).toBe("pending");

      const semanticReport = await adapter.runSemanticVerification(srcDir, LIMITS);
      expect(semanticReport.ok).toBe(false);
      expect(semanticReport.issues.some((i) => i.message.includes("TS2322"))).toBe(true);

      const official = await adapter.validateAndBuild(srcDir, outOfficial, LIMITS);
      expect(official.validation.ok).toBe(false);
      expect(official.artifact).toBeUndefined();

      // Verify pinned sharedRuntime validation and external URL rejection on the preview artifact.
      const pinned = await adapter.buildPlayManifest(preview.artifact, {
        releaseId: "threeshared01",
        sharedRuntime: {
          version: "three-shared@0.180.0",
          digest: "a".repeat(64),
          dependencyLock: "b".repeat(64),
          singleton: true,
          fallback: "assets/main.js",
        },
      });
      expect(PlayManifestSchema.parse(pinned.manifest).sharedRuntime?.version).toBe("three-shared@0.180.0");

      await expect(
        adapter.buildPlayManifest(preview.artifact, {
          releaseId: "threeshared02",
          sharedRuntime: {
            version: "https://cdn.example.com/three.min.js",
            digest: "a".repeat(64),
            dependencyLock: "b".repeat(64),
            singleton: true,
            fallback: "assets/main.js",
          },
        }),
      ).rejects.toThrow();

      expect(PLAY_TRANSFER_BUDGET_BYTES.fastTierMaxBytes).toBe(768 * 1024);
      expect(PLAY_TRANSFER_BUDGET_BYTES.enhancedTierMaxBytes).toBe(1536 * 1024);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 90_000);

  it("allows templates importing @pressmake/game-sdk/voxa-play to typecheck, build, and emit PlayManifest cleanly", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "voxa-three-voxaplay-"));
    const srcDir = path.join(base, "project");
    const outDir = path.join(base, "out");
    const adapter = new Three3DEngineAdapter();

    try {
      await adapter.scaffold(srcDir, "brasswind-skyport", "Skyport VoxaPlay");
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
        releaseId: "brassvoxaplay1",
        projectId: "brasswind-skyport",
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
  }, 90_000);

  it("allows local desktop builds exceeding 15 MiB single-file and 100 MiB total caps while keeping cloud limits intact", async () => {
    expect(PLAY_TRANSFER_BUDGET_BYTES.maxSingleFileBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(PLAY_TRANSFER_BUDGET_BYTES.maxTotalBytes).toBe(Number.MAX_SAFE_INTEGER);

    const base = await mkdtemp(path.join(tmpdir(), "voxa-three-large-local-"));
    const srcDir = path.join(base, "project");
    const outDir = path.join(base, "out");
    const adapter = new Three3DEngineAdapter();

    try {
      await adapter.scaffold(srcDir, "blank", "High Fidelity 3D Local");
      const modelsDir = path.join(srcDir, "assets", "models");
      await mkdir(modelsDir, { recursive: true });
      const fileSize = 18 * 1024 * 1024;
      for (let i = 0; i < 6; i++) {
        const meshPath = path.join(modelsDir, `sector-${i}.glb`);
        await writeFile(meshPath, "glTF");
        await truncate(meshPath, fileSize);
      }

      const compiled = await adapter.buildWithPlayManifest(srcDir, outDir, LIMITS, {
        releaseId: "large3dlocal01",
        projectId: "high-fidelity-local",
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
  }, 90_000);
});
