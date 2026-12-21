import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { flagshipDigests, checkPolicies, collectVoxaPlayEvidence, voxaPlayChromiumArgs } from "@pressmake/playtest/voxa-play";
import { findStudioTemplate, WEB_FLAGSHIP_TEMPLATES } from "@pressmake/protocol";
import { PlayDeclarationsSchema } from "@pressmake/protocol/play";
import { chromium } from "playwright-core";
import { expect, it } from "vitest";

// Always compile and verify every pin. VOXA_CHECK_FLAGSHIPS=1 also exercises both browser profiles.
// These local measurements never mint a receipt or claim Linux sandbox evidence.
for (const id of WEB_FLAGSHIP_TEMPLATES) {
  it(
    "pins the compiled artifact to the reviewed plan for " + id,
    async () => {
      const dir = await mkdtemp(join(tmpdir(), "voxa-flagship-"));
      const adapter =
        findStudioTemplate(id)?.engineId === "phaser-2d" ? new Phaser2DEngineAdapter() : new Three3DEngineAdapter();
      try {
        const src = join(dir, "src");
        await adapter.scaffold(src, id, id.replaceAll("-", " "));
        const result = await adapter.buildWithPlayManifest(
          src,
          join(dir, "out"),
          { timeoutMs: 60000 },
          {
            projectId: id,
            releaseId: "release00001",
            designConstraintsPath: join(src, "design-constraints.json"),
          },
        );
        expect(result.validation.issues).toEqual([]);
        const artifact = result.artifact!;
        const { manifest, budget } = result.playManifestPackage!;
        expect(artifact.artifactDigestHex).toBe(flagshipDigests[id]);
        expect(manifest.artifactDigest).toBe(flagshipDigests[id]);
        if (process.env.VOXA_CHECK_FLAGSHIPS !== "1") return;
        const declarations = PlayDeclarationsSchema.strip().parse(manifest);
        const count = id === "pixel-dash" && process.env.VOXA_CHECK_PAUSE_STABILITY === "1" ? 10 : 1;
        for (const policy of ["feed_portrait", "feed_desktop"] as const) {
          for (let i = 1; i <= count; i++) {
            const browser = await chromium.launch({
              ...(process.platform === "darwin" ? { channel: "chrome" } : {}),
              headless: true,
              chromiumSandbox: true,
              env: {},
              args: [...voxaPlayChromiumArgs, "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
            });
            try {
              const output = process.env.VOXA_CHECK_DIAGNOSTICS;
              const evidence = await collectVoxaPlayEvidence(
                browser,
                artifact,
                {
                  declarations,
                  policy,
                  deviceProfile: checkPolicies[policy].deviceProfile,
                  artifactDigest: manifest.artifactDigest,
                  releaseId: manifest.releaseId,
                  policyVersion: "v1",
                  challenge: randomBytes(32).toString("base64url"),
                },
                undefined,
                output
                  ? async (data) => {
                      await mkdir(output, { recursive: true });
                      await writeFile(join(output, id + "-" + policy + "-" + i + ".json"), JSON.stringify(data));
                    }
                  : undefined,
              );
              expect(evidence.feed?.disposed).toBe(true);
              console.log(
                id,
                policy,
                i,
                manifest.artifactDigest,
                artifact.manifest.totalBytes,
                budget.firstInteractiveTransferBytes,
                evidence.feed?.action.changedPixels,
                evidence.feed?.resumed,
              );
            } finally {
              await browser.close();
            }
          }
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    180000,
  );
}
