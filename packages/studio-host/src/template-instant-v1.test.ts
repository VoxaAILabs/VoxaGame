import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PLAYTEST_SUITE_VERSION,
  PlaytestEvidenceSchema,
  resolveFastSmokeViewport,
  type CodingRunRequest,
  type CodingRunResult,
  type ViewportPreset,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import { encodePngRgba, PromotionGateError, type PlaytestExecutor } from "@pressmake/core";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { StudioHost, createDeterministicStudioSession } from "./index.js";

function makeViewportEnv(vp: ViewportPreset) {
  return {
    browserName: "chromium",
    browserVersion: "136",
    gpuBackend: "canvas2d",
    renderMode: "hardware" as const,
    webgl2Available: true,
    viewportId: vp.id,
    viewportWidth: vp.width,
    viewportHeight: vp.height,
  };
}

function makeControllablePlaytest(opts?: {
  onRun?: () => void;
  enableProbeBoot?: boolean;
  onProbeBoot?: () => void;
}): PlaytestExecutor {
  return {
    suiteVersion: PLAYTEST_SUITE_VERSION,
    async run(p) {
      opts?.onRun?.();
      const paths = p.profile.viewports.map((v) => `frames/${v.id}.png`);
      return PlaytestEvidenceSchema.parse({
        evidenceId: `ev-${randomUUID().slice(0, 10)}`,
        artifactDigestHex: p.artifact.artifactDigestHex,
        testSuiteVersion: PLAYTEST_SUITE_VERSION,
        seed: p.seed,
        startSceneId: p.startSceneId,
        gameplayMode: p.profile.gameplayMode ?? "action",
        hookDetected: true,
        verificationLevel: "gameplay_verified",
        promotable: true,
        environments: p.profile.viewports.map(makeViewportEnv),
        assertions: p.profile.viewports.flatMap((v, idx) =>
          p.profile.mandatoryAssertions.map((id) => ({
            id,
            viewportId: v.id,
            name: id,
            mandatory: true,
            passed: true,
            screenshotPath: paths[idx],
          })),
        ),
        contactSheetPaths: paths,
        consoleErrors: [],
        pageErrors: [],
        durationMs: 25,
        createdAt: new Date().toISOString(),
      });
    },
    ...(opts?.enableProbeBoot
      ? {
          async probeBoot(p) {
            opts?.onProbeBoot?.();
            const vp = resolveFastSmokeViewport(p.profile);
            await mkdir(p.evidenceOutputDir, { recursive: true });
            const framePath = path.join(p.evidenceOutputDir, "frame.png");
            const rgba = Buffer.alloc(vp.width * vp.height * 4, 255);
            rgba.fill(16, 0, rgba.length / 2);
            const png = encodePngRgba({ width: vp.width, height: vp.height, rgba });
            await writeFile(framePath, png);
            return {
              artifactDigestHex: p.artifact.artifactDigestHex,
              testSuiteVersion: PLAYTEST_SUITE_VERSION,
              seed: p.seed,
              startSceneId: p.startSceneId,
              environment: makeViewportEnv(vp),
              hookDetected: true,
              navigationSucceeded: true,
              sceneMatched: true,
              rendered: true,
              contextLost: false,
              consoleErrors: [],
              pageErrors: [],
              waivedConsoleErrors: [],
              missingAssets: [],
              screenshotPath: path.relative(p.evidenceBaseDir!, framePath).split(path.sep).join("/"),
              screenshotSha256Hex: sha256Hex(png),
            };
          },
        }
      : {}),
  };
}

describe("Official template instant v1 baseline seal", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("fast-seals pixel-dash v1 without Playwright, reuses artifact on startPreview, and supports AI edit -> v2, rollback -> v1, export, LAN share, and on-demand cloud publish verification", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pm-fast-v1-2d-"));
    tempDirs.push(tmp);
    const projectDir = path.join(tmp, "pixel-dash-fast");

    let playtestRuns = 0;
    let probeBootRuns = 0;
    const buildSpy = vi.spyOn(Phaser2DEngineAdapter.prototype, "build");

    const host = new StudioHost({
      playtest: makeControllablePlaytest({
        onRun: () => {
          playtestRuns += 1;
        },
        enableProbeBoot: true,
        onProbeBoot: () => {
          probeBootRuns += 1;
        },
      }),
      codingSessionFactory: ({ initialSnapshot }) => {
        const base = createDeterministicStudioSession(initialSnapshot);
        let snap = initialSnapshot ?? base.exportSnapshot();
        return {
          adapterKind: base.adapterKind,
          async run(req: CodingRunRequest): Promise<CodingRunResult> {
            const resolvedSnap = await Promise.resolve(snap);
            const cfgPath = path.join(req.workspaceDir, "src/config.json");
            const cfg = JSON.parse(await readFile(cfgPath, "utf8")) as {
              values: Record<string, number>;
            };
            cfg.values.runSpeed = 300;
            await writeFile(cfgPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
            return {
              attemptId: req.attemptId,
              disposition: "settled",
              settled: true,
              cancelled: false,
              finalText: "Updated gameplay tuning for v2.",
              inputTokens: 120,
              outputTokens: 60,
              costUsd: 0.001,
              provider: "openai",
              modelId: "gpt-4.1",
              snapshot: resolvedSnap,
            };
          },
          async cancel() {},
          async awaitSettled() {},
          async exportSnapshot() {
            return await Promise.resolve(snap);
          },
          async restore(next) {
            snap = next;
          },
        };
      },
    });

    try {
      // 1. Fresh official template create fast-seals v1 with ZERO playtest runs
      const created = await host.createProject({
        targetDir: projectDir,
        name: "Pixel Dash Fast",
        engineId: "phaser-2d",
        skeletonId: "pixel-dash",
        autoBootstrapV1: false,
        bootstrapMode: "template_fast",
      });

      expect(created.pointers.previewRev).toBe(1);
      expect(created.bootstrapState).toBe("ready");
      expect(created.revisions).toHaveLength(1);
      expect(created.revisions[0]!.revision).toBe(1);
      expect(created.revisions[0]!.needsFullShipCheck).toBe(true);
      expect(playtestRuns).toBe(0);
      expect(buildSpy).toHaveBeenCalledTimes(1);

      // 2. Mounting stage preview reuses sealed v1 artifact without rebuilding a second time
      const preview = await host.startPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(preview.revision).toBe(1);
      expect(preview.isPrebuiltSample).toBe(false);
      expect(preview.artifactDigestHex).toBe(created.revisions[0]!.artifactDigestHex);
      expect(buildSpy).toHaveBeenCalledTimes(1);

      // 3. itch.io ZIP export and LAN share work immediately on frame 1
      const outZip = path.join(tmp, "pixel-dash-v1.zip");
      const zipRes = await host.exportRevisionZip({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        revision: 1,
        outZipPath: outZip,
      });
      expect(zipRes.zipBytes).toBeGreaterThan(0);

      const lan = await host.startLanPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
      });
      expect(lan.revision).toBe(1);
      await host.stopLanPreview();

      // 4. Share readiness honestly reports unverified + canVerifyOnPublish (no false gameplay_verified)
      const shareSummary = await host.getShareSummary({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        revision: 1,
      });
      expect(shareSummary.readiness.status).toBe("unverified");
      expect(shareSummary.readiness.readyForInstantShare).toBe(false);
      expect(shareSummary.readiness.canVerifyOnPublish).toBe(true);
      expect(shareSummary.readiness.recommendsFullShipCheck).toBe(true);

      // Preview publication without boot verification must NOT bypass the gate
      await expect(
        host.prepareSealedArtifactForCloudPublish({
          projectId: created.project.projectId,
          projectSessionId: created.projectSessionId,
          revision: 1,
          publication: "preview",
        }),
      ).rejects.toThrow(PromotionGateError);

      // Public cloud publish runs on-demand probeBoot transparently and passes
      const preparedPublic = await host.prepareSealedArtifactForCloudPublish({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        revision: 1,
        publication: "public",
      });
      expect(preparedPublic.revision).toBe(1);
      expect(probeBootRuns).toBe(1);

      // 5. Subsequent AI edit runs normal full playtest verification and produces v2
      const v2Res = await host.submitAgentTurn({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        prompt: "Create an exciting cover and tweak jump feel",
        expectedRevision: 1,
        expectedCasVersion: created.pointers.casVersion,
      });
      expect(v2Res.committed).toBe(true);
      expect(v2Res.revision?.revision).toBe(2);
      expect(playtestRuns).toBe(1);

      const afterV2 = await host.getProjectState();
      expect(afterV2.pointers.previewRev).toBe(2);
      expect(afterV2.revisions).toHaveLength(2);

      // 6. 1-click rollback back to v1 works cleanly
      const rb = await host.submitRollback({
        projectId: afterV2.project.projectId,
        projectSessionId: afterV2.projectSessionId,
        targetRevision: 1,
        expectedRevision: 2,
        expectedCasVersion: afterV2.pointers.casVersion,
      });
      expect(rb.committed).toBe(true);
      expect(rb.revision?.revision).toBe(1);

      const afterRollback = await host.getProjectState();
      expect(afterRollback.pointers.previewRev).toBe(1);

      // 7. On-demand full ship verification upgrades fast-sealed v1 to gameplay_verified
      const shipRes = await host.runFullShipVerification({
        projectId: afterRollback.project.projectId,
        projectSessionId: afterRollback.projectSessionId,
        revision: 1,
      });
      expect(shipRes.promotable).toBe(true);
      expect(shipRes.needsFullShipCheck).toBe(false);
      expect(playtestRuns).toBe(2);
    } finally {
      await host.close();
    }
  }, 60_000);

  it.each([
    { skeletonId: "brasswind-skyport", name: "Brasswind Skyport" },
    { skeletonId: "runespire-vale", name: "Aegis of Glory" },
    { skeletonId: "open-world-racing", name: "Open-World Racing" },
    { skeletonId: "basalt-cove", name: "Basalt Cove" },
    { skeletonId: "citrus-circuit", name: "Citrus Circuit" },
  ] as const)("fast-seals 3D built-in template $skeletonId v1 without Playwright and mounts without double-building", async ({ skeletonId, name }) => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), `pm-fast-v1-3d-${skeletonId}-`));
    tempDirs.push(tmp);
    const projectDir = path.join(tmp, `${skeletonId}-fast`);

    let playtestRuns = 0;
    const buildSpy = vi.spyOn(Three3DEngineAdapter.prototype, "build");
    const host = new StudioHost({
      playtest: makeControllablePlaytest({
        onRun: () => {
          playtestRuns += 1;
        },
      }),
    });

    try {
      const created = await host.createProject({
        targetDir: projectDir,
        name,
        engineId: "three-3d",
        skeletonId,
        autoBootstrapV1: false,
        bootstrapMode: "template_fast",
      });
      expect(created.pointers.previewRev).toBe(1);
      expect(created.bootstrapState).toBe("ready");
      expect(created.revisions).toHaveLength(1);
      expect(playtestRuns).toBe(0);
      expect(buildSpy).toHaveBeenCalledTimes(1);

      const preview = await host.startPreview({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        frameAncestorsOrigin: "pressmake://workbench",
      });
      expect(preview.revision).toBe(1);
      expect(preview.isPrebuiltSample).toBe(false);
      expect(buildSpy).toHaveBeenCalledTimes(1);
    } finally {
      await host.close();
    }
  }, 90_000);

  it("preserves legacy autoBootstrapV1: false semantics, fast-seals untouched legacy templates on demand, falls back to full playtest if modified, and never fast-seals blank projects", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "pm-fast-v1-compat-"));
    tempDirs.push(tmp);

    let playtestRuns = 0;
    const host = new StudioHost({
      playtest: makeControllablePlaytest({
        onRun: () => {
          playtestRuns += 1;
        },
      }),
    });

    try {
      // A. Backward compatibility: autoBootstrapV1: false without bootstrapMode leaves previewRev === null
      const legacyUntouched = await host.createProject({
        targetDir: path.join(tmp, "legacy-untouched"),
        name: "Legacy Untouched",
        engineId: "phaser-2d",
        skeletonId: "pixel-dash",
        autoBootstrapV1: false,
      });
      expect(legacyUntouched.pointers.previewRev).toBeNull();
      expect(playtestRuns).toBe(0);

      // Fast-sealing untouched legacy template succeeds without Playwright
      const fastRes = await host.ensureV1Bootstrapped({
        projectId: legacyUntouched.project.projectId,
        projectSessionId: legacyUntouched.projectSessionId,
        mode: "template_fast",
      });
      expect(fastRes?.committed).toBe(true);
      expect(fastRes?.revision?.revision).toBe(1);
      expect(playtestRuns).toBe(0);

      // Tuning save after fast-sealed v1 runs full verification and produces v2
      const afterFast = await host.getProjectState();
      const firstSpec = afterFast.config!.specs.find((s) => s.type === "number")!;
      const curVal = Number(afterFast.config!.values[firstSpec.key]);
      const step = firstSpec.step ?? 10;
      const tuneRes = await host.submitTuningSave({
        projectId: afterFast.project.projectId,
        projectSessionId: afterFast.projectSessionId,
        expectedRevision: 1,
        expectedCasVersion: afterFast.pointers.casVersion,
        tuningPatch: { [firstSpec.key]: curVal + step },
      });
      expect(tuneRes.committed).toBe(true);
      expect(tuneRes.revision?.revision).toBe(2);
      expect(playtestRuns).toBe(1);

      // B. Modified pre-v1 template MUST NOT fast-seal; falls back to full orchestrated turn
      // which enforces external workspace-edit conflict detection instead of blindly sealing!
      const modifiedDir = path.join(tmp, "legacy-modified");
      const legacyModified = await host.createProject({
        targetDir: modifiedDir,
        name: "Legacy Modified",
        engineId: "phaser-2d",
        skeletonId: "pixel-dash",
        autoBootstrapV1: false,
      });
      expect(legacyModified.pointers.previewRev).toBeNull();

      const mainTsPath = path.join(modifiedDir, "src/main.ts");
      const origMainTs = await readFile(mainTsPath, "utf8");
      await writeFile(mainTsPath, `${origMainTs}\n// manual user tweak\n`, "utf8");

      const fallbackRes = await host.ensureV1Bootstrapped({
        projectId: legacyModified.project.projectId,
        projectSessionId: legacyModified.projectSessionId,
        mode: "template_fast",
      });
      expect(fallbackRes?.committed).toBe(false);
      expect(fallbackRes?.workspaceConflict).toBeDefined();
      expect((await host.getProjectState()).pointers.previewRev).toBeNull();

      // And default ensureV1Bootstrapped (without mode: "template_fast") still runs full playtest!
      const fullDefaultProj = await host.createProject({
        targetDir: path.join(tmp, "legacy-default-full"),
        name: "Legacy Full Verify",
        engineId: "phaser-2d",
        skeletonId: "pixel-dash",
        autoBootstrapV1: false,
      });
      expect(fullDefaultProj.pointers.previewRev).toBeNull();
      const fullRes = await host.ensureV1Bootstrapped({
        projectId: fullDefaultProj.project.projectId,
        projectSessionId: fullDefaultProj.projectSessionId,
      });
      expect(fullRes?.committed).toBe(true);
      expect(fullRes?.revision?.revision).toBe(1);
      expect(playtestRuns).toBe(2);

      // C. Blank project is NEVER fast-sealed even when bootstrapMode: "template_fast" is passed
      const blank = await host.createProject({
        targetDir: path.join(tmp, "blank-proj"),
        name: "Blank Game",
        engineId: "phaser-2d",
        skeletonId: "blank",
        autoBootstrapV1: false,
        bootstrapMode: "template_fast",
      });
      expect(blank.pointers.previewRev).toBeNull();
    } finally {
      await host.close();
    }
  }, 60_000);
});
