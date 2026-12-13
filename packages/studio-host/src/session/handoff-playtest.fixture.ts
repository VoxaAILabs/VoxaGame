import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PlaytestExecutor } from "@pressmake/core";
import { PlaytestEvidenceSchema, type PlaytestEvidence } from "@pressmake/protocol";

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7ioAAAAASUVORK5CYII=",
  "base64",
);

export function makePassingPlaytest(suiteVersion = "handoff-test-v1"): PlaytestExecutor {
  return {
    suiteVersion,
    async run({ artifact, profile, seed, startSceneId, evidenceOutputDir, evidenceBaseDir }): Promise<PlaytestEvidence> {
      await mkdir(evidenceOutputDir, { recursive: true });
      const frames = new Map<string, string>();
      for (const vp of profile.viewports) {
        const abs = path.join(evidenceOutputDir, `${vp.id}-playing.png`);
        await writeFile(abs, TINY_PNG);
        frames.set(
          vp.id,
          evidenceBaseDir ? path.relative(evidenceBaseDir, abs).split(path.sep).join("/") : abs,
        );
      }
      return PlaytestEvidenceSchema.parse({
        schemaVersion: 1,
        evidenceId: `ev-${seed}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        artifactDigestHex: artifact.artifactDigestHex,
        artifactDigestLabel: artifact.artifactDigestLabel,
        seed,
        startSceneId,
        testSuiteVersion: suiteVersion,
        hookDetected: true,
        gameplayMode: profile.gameplayMode ?? "arcade-action",
        verificationLevel: "gameplay_verified",
        verificationTrack: "full_gate",
        promotable: true,
        environments: profile.viewports.map((vp) => ({
          browserName: "chromium",
          browserVersion: "136.0.0.0",
          gpuBackend: "angle-metal",
          renderMode: "hardware",
          webgl2Available: true,
          viewportId: vp.id,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
        })),
        assertions: profile.viewports.flatMap((vp) =>
          [
            ...profile.mandatoryAssertions,
            ...(profile.experienceProbe ? ["representative_action_replayed"] : []),
          ].map((id) => ({
            id,
            viewportId: vp.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: frames.get(vp.id)!,
          })),
        ),
        contactSheetPaths: profile.viewports.map((vp) => frames.get(vp.id)!),
        consoleErrors: [],
        waivedConsoleErrors: [],
        pageErrors: [],
        durationMs: 5,
        createdAt: new Date().toISOString(),
      });
    },
  };
}
