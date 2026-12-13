import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BuiltArtifact, CodingRunRequest, CodingRunResult, CodingSession, EngineAdapter, PlaytestEvidence, PlaytestProfile, SessionSnapshot } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256Hex } from "@pressmake/protocol/node";

export function makeFakeSession(initialLeaf = "leaf-v0"): CodingSession & {
  currentLeaf: string | null;
  restoreCalls: Array<string | null>;
  nextMutator?: (workspaceDir: string) => Promise<void>;
} {
  const session: CodingSession & {
    currentLeaf: string | null;
    restoreCalls: Array<string | null>;
    nextMutator?: (workspaceDir: string) => Promise<void>;
  } = {
    adapterKind: "mock",
    currentLeaf: initialLeaf,
    restoreCalls: [],
    async run(req: CodingRunRequest): Promise<CodingRunResult> {
      if (this.nextMutator) {
        await this.nextMutator(req.workspaceDir);
      }
      this.currentLeaf = `leaf-${req.command.commandId}`;
      return {
        attemptId: req.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: `Applied ${req.command.kind}`,
        inputTokens: 120,
        outputTokens: 60,
        costUsd: 0.02,
        provider: "mock",
        modelId: "mock-1",
        snapshot: await this.exportSnapshot(),
      };
    },
    async cancel() {},
    async awaitSettled() {},
    async exportSnapshot(): Promise<SessionSnapshot> {
      return {
        formatVersion: 1,
        adapterKind: "mock",
        provider: "mock",
        modelId: "mock-1",
        headerJson: JSON.stringify({ type: "session", id: "sess-1" }),
        entriesJson: JSON.stringify([{ id: this.currentLeaf }]),
        activeLeafId: this.currentLeaf,
        savedAt: new Date().toISOString(),
      };
    },
    async restore(snapshot: SessionSnapshot): Promise<void> {
      this.currentLeaf = snapshot.activeLeafId;
      this.restoreCalls.push(snapshot.activeLeafId);
    },
  };
  return session;
}

export function makeFakeEngine(): EngineAdapter {
  return {
    id: "phaser-2d",
    displayName: "Phaser 2D",
    async scaffold(dir) {
      await mkdir(path.join(dir, "src"), { recursive: true });
      await writeFile(path.join(dir, "src", "main.ts"), "export const version = 0;\n");
      await writeFile(
        path.join(dir, "design-constraints.json"),
        JSON.stringify(
          {
            schemaVersion: 1,
            gameTitle: "Sunlit Cove",
            engineId: "phaser-2d",
            coreFantasy: "Sail through sunlit rings",
            coreLoop: "Steer -> boost -> upgrade -> reach lighthouse",
            keyChoices: ["Safe channel vs 2x headwind shortcut"],
            lockedRules: [
              {
                id: "rule-fixed-step",
                statement: "Keep fixed 60Hz deterministic simulation",
                lockedAtRevision: 0,
                category: "feel",
              },
            ],
            visualDirection: {
              palette: ["#121212", "#E8B97E"],
              camera: "Smooth top-down follow",
              readabilityHierarchy: ["Boat", "Rings", "Reefs"],
              uiSafeZones: "Top corners only",
            },
            audioDirection: { mood: "Warm maritime", eventCues: ["ring"] },
          },
          null,
          2,
        ),
      );
    },
    async validate(dir) {
      const txt = await readFile(path.join(dir, "src", "main.ts"), "utf8");
      if (txt.includes("SYNTAX_BROKEN")) {
        return {
          ok: false,
          issues: [{ severity: "error", code: "SYNTAX", message: "Broken syntax" }],
          durationMs: 2,
        };
      }
      return { ok: true, issues: [], durationMs: 2 };
    },
    async build(stagingDir, outDir): Promise<BuiltArtifact> {
      const code = await readFile(path.join(stagingDir, "src", "main.ts"), "utf8");
      const html = `<!doctype html><script>${code}</script>`;
      const htmlPath = path.join(outDir, "index.html");
      await writeFile(htmlPath, html, "utf8");
      const bytes = Buffer.byteLength(html, "utf8");
      const hashed = normalizeAndHashManifest({
        schemaVersion: 1,
        engineId: "phaser-2d",
        entry: "index.html",
        servingProfile: "standard-static",
        files: [
          {
            path: "index.html",
            bytes,
            sha256Hex: sha256Hex(html),
            contentType: "text/html; charset=utf-8",
          },
        ],
        totalBytes: bytes,
      });
      return {
        manifest: hashed.canonicalManifest,
        artifactDigestHex: hashed.artifactDigestHex,
        artifactDigestLabel: hashed.artifactDigestLabel,
        outDir,
        durationMs: 5,
        warnings: [],
      };
    },
    playtestProfile(): PlaytestProfile {
      return {
        engineId: "phaser-2d",
        viewports: [{ id: "desktop", width: 1280, height: 720, isMobile: false, hasTouch: false }],
        bootTimeoutMs: 5000,
        requiresWebGL: false,
        requiresPressMakeHook: true,
        mandatoryAssertions: ["boot", "restart"],
        defaultSeed: 42,
        defaultSceneId: "cove-main",
      };
    },
    skillsDir() {
      return "/tmp/skills";
    },
  };
}

export function makeEvidence(
  artifactDigestHex: string,
  promotable: boolean,
  suiteVersion = "1.0.0",
): PlaytestEvidence {
  return {
    evidenceId: `ev-${Math.random().toString(36).slice(2)}`,
    artifactDigestHex,
    testSuiteVersion: suiteVersion,
    seed: 42,
    startSceneId: "cove-main",
    gameplayMode: "action",
    hookDetected: promotable,
    smokePromotionAuthorized: false,
    verificationLevel: promotable ? "gameplay_verified" : "failed",
    promotable,
    environments: [
      {
        browserName: "chromium",
        browserVersion: "136",
        gpuBackend: "angle-metal",
        renderMode: "hardware",
        webgl2Available: true,
        viewportId: "desktop",
        viewportWidth: 1280,
        viewportHeight: 720,
      },
    ],
    assertions: [
      {
        id: "boot",
        viewportId: "desktop",
        name: "Boot clean",
        mandatory: true,
        passed: true,
        screenshotPath: "frames/desktop.png",
      },
      {
        id: "restart",
        viewportId: "desktop",
        name: "Restart resets state cleanly",
        mandatory: true,
        passed: promotable,
        ...(promotable ? {} : { message: "Health stayed at 0 after restart" }),
      },
    ],
    contactSheetPaths: ["frames/desktop.png"],
    consoleErrors: [],
    waivedConsoleErrors: [],
    pageErrors: [],
    durationMs: 120,
    createdAt: new Date().toISOString(),
  };
}
