import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PlayManifestSchema, StudioBuildSchema } from "@pressmake/cloud-contract";
import { Phaser2DEngineAdapter } from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import { computeTrackedSourceDigest } from "@pressmake/protocol/node";
import { unavailableLauncher, type IsolatedLauncher, type LaunchRequest } from "../../src/launcher.js";
import {
  DEFAULT_NATIVE_BUILD_ENV,
  SingleSlotBuildCoordinator,
  assertNoInheritedSecrets,
  buildIsolatedChildEnv,
  createEngineBuildExecutor,
  createSupervisedBuildExecutor,
  executeSealedBuildInSandbox,
  runBuild,
  toStudioBuildRecord,
  validateBuildLaunchPlan,
  verifyAndSealOutputDirectory,
} from "../../src/build/index.js";

const request: LaunchRequest = {
  jobId: "job_build_iso_1",
  toolchainDigest: "a".repeat(64),
  manifestDigest: "b".repeat(64),
};

describe("Isolated build privilege separation and supervisor integration", () => {
  it("fails closed without a trusted supervisor and enforces fixed launchPlan invariants", async () => {
    const plan = validateBuildLaunchPlan(request);
    expect(plan).toMatchObject({
      task: "build",
      command: "/app/dist/build/index.js",
      network: "none",
      inheritEnv: false,
      secrets: false,
      hostSockets: false,
      readOnly: ["/input", "/toolchain"],
      writable: ["/out", "/tmp"],
      freshNamespace: true,
      nonRoot: true,
      resourceLimitsRequired: true,
      browserSandboxRequired: false,
    });

    await expect(runBuild(request)).rejects.toThrow("unavailable");
    await expect(
      runBuild(request, {
        launcher: unavailableLauncher,
        engine: "phaser-2d",
        outDir: "/tmp/unused-out",
        tmpDir: "/tmp/unused-tmp",
      }),
    ).rejects.toThrow("ISOLATION_UNAVAILABLE");

    expect(() =>
      validateBuildLaunchPlan({ ...request, env: { OPENAI_API_KEY: "secret" } }),
    ).toThrow();
  });

  it("constructs secret-free child env defaults (GOMAXPROCS=1, GOMEMLIMIT=192MiB) and rejects leaked secrets", () => {
    const env = buildIsolatedChildEnv({ tmpDir: "/tmp/voxa-task-1" });
    expect(env).toEqual({
      GOMAXPROCS: DEFAULT_NATIVE_BUILD_ENV.GOMAXPROCS,
      GOMEMLIMIT: DEFAULT_NATIVE_BUILD_ENV.GOMEMLIMIT,
      TMPDIR: "/tmp/voxa-task-1",
      NODE_ENV: "production",
    });

    for (const leakedKey of [
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "CLOUDFLARE_API_TOKEN",
      "GITHUB_TOKEN",
      "R2_SECRET_ACCESS_KEY",
      "SESSION_COOKIE",
      "CUSTOM_UNAPPROVED_VAR",
    ]) {
      expect(() => assertNoInheritedSecrets({ ...env, [leakedKey]: "leaked" })).toThrow(
        "SANDBOX_VIOLATION",
      );
    }
  });

  it("rejects symlinks, secret files, disallowed extensions, and digest tampering during post-build /out verification and always cleans /tmp", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "voxa-iso-verify-"));
    try {
      const outDir = path.join(base, "out");
      const tmpDir = path.join(base, "tmp");
      await mkdir(path.join(outDir, "assets"), { recursive: true });
      await writeFile(path.join(outDir, "index.html"), "<!doctype html><title>Test</title>");
      await writeFile(path.join(outDir, "assets/main.js"), "console.log(1);");

      const valid = await verifyAndSealOutputDirectory({ outDir, engine: "phaser-2d" });
      expect(valid.artifactDigestHex).toMatch(/^[0-9a-f]{64}$/);
      expect(valid.files.map((f) => f.path)).toEqual(["assets/main.js", "index.html"]);

      // Digest mismatch is rejected cleanly.
      await expect(
        verifyAndSealOutputDirectory({
          outDir,
          engine: "phaser-2d",
          expectedOutputDigest: "0".repeat(64),
        }),
      ).rejects.toThrow("ARTIFACT_INTEGRITY_ERROR");

      // Secret file in /out is rejected.
      const secretOut = path.join(base, "out-secret");
      await mkdir(secretOut, { recursive: true });
      await writeFile(path.join(secretOut, "index.html"), "<!doctype html><title>Secret</title>");
      await writeFile(path.join(secretOut, ".env"), "SECRET=1");
      await expect(
        verifyAndSealOutputDirectory({ outDir: secretOut, engine: "phaser-2d" }),
      ).rejects.toThrow("SANDBOX_VIOLATION");

      // Symlink escape in /out is rejected.
      const symlinkOut = path.join(base, "out-symlink");
      await mkdir(symlinkOut, { recursive: true });
      await writeFile(path.join(symlinkOut, "index.html"), "<!doctype html><title>Link</title>");
      await symlink(path.join(base, "out/assets/main.js"), path.join(symlinkOut, "leak.js"));
      await expect(
        verifyAndSealOutputDirectory({ outDir: symlinkOut, engine: "phaser-2d" }),
      ).rejects.toThrow("SANDBOX_VIOLATION");

      // Supervised run cleans /tmp even when the supervisor reports an OOM crash.
      const oomLauncher: IsolatedLauncher = {
        async launch() {
          await writeFile(path.join(tmpDir, "scratch.bin"), Buffer.alloc(1024));
          const err = new Error("Container killed (OOM)") as Error & { exitCode?: number; signal?: string; oomKilled?: boolean };
          err.exitCode = 137;
          err.signal = "SIGKILL";
          err.oomKilled = true;
          throw err;
        },
      };
      const oomResult = await runBuild(request, {
        launcher: oomLauncher,
        engine: "three-3d",
        outDir: path.join(base, "out-oom"),
        tmpDir,
        cleanupOutDirOnFailure: true,
      });
      expect(oomResult.ok).toBe(false);
      if (!oomResult.ok) {
        expect(oomResult.diagnostic).toMatchObject({
          code: "OOM",
          oomKilled: true,
          exitCode: 137,
          signal: "SIGKILL",
        });
      }
      await expect(stat(tmpDir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("executes a real isolated build through the supervisor interface and detects preview/official artifactDigest divergence", async () => {
    const base = await mkdtemp(path.join(tmpdir(), "voxa-real-iso-"));
    try {
      const phaser = new Phaser2DEngineAdapter();
      const three = new Three3DEngineAdapter();

      // 1. Real Phaser 2D build wired through a test supervisor implementing IsolatedLauncher.
      const phaserInput = path.join(base, "pixel-dash-src");
      await phaser.scaffold(phaserInput, "pixel-dash", "Pixel Dash Isolated");
      const phaserSourceDigest = await computeTrackedSourceDigest(phaserInput);
      const supervisedOut = path.join(base, "supervised-out");
      const supervisedTmp = path.join(base, "supervised-tmp");

      const testSupervisor: IsolatedLauncher = {
        async launch(task, req, signal) {
          expect(task).toBe("build");
          const env = buildIsolatedChildEnv({ tmpDir: supervisedTmp });
          const res = await executeSealedBuildInSandbox({
            request: req,
            engine: "phaser-2d",
            mode: "official",
            inputDir: phaserInput,
            outDir: supervisedOut,
            tmpDir: supervisedTmp,
            env,
            signal,
            phaserAdapter: phaser,
          });
          return { outputDigest: res.outputDigest };
        },
      };

      const supervisedRun = await runBuild(
        {
          jobId: "job_pixel_1",
          toolchainDigest: "c".repeat(64),
          manifestDigest: phaserSourceDigest,
        },
        {
          launcher: testSupervisor,
          engine: "phaser-2d",
          outDir: supervisedOut,
          tmpDir: supervisedTmp,
        },
      );
      expect(supervisedRun.ok).toBe(true);
      if (supervisedRun.ok) {
        expect(supervisedRun.childEnv.GOMAXPROCS).toBe("1");
        expect(supervisedRun.childEnv.GOMEMLIMIT).toBe("192MiB");
        expect(supervisedRun.outputDigest).toBe(supervisedRun.verifiedOutput.artifactDigestHex);
      }
      await expect(stat(supervisedTmp)).rejects.toMatchObject({ code: "ENOENT" });

      // 2. Real Three 3D preview (unminified) -> async official rebuild (minified) triggers remountRequired=true
      //    and emits PlayManifest + StudioBuild records valid under @pressmake/cloud-contract.
      const threeInput = path.join(base, "skyport-src");
      await three.scaffold(threeInput, "brasswind-skyport", "Skyport Runner");
      const threeSourceDigest = await computeTrackedSourceDigest(threeInput);
      const engineExecutor = createEngineBuildExecutor({
        phaserAdapter: phaser,
        threeAdapter: three,
        tmpBaseDir: path.join(base, "runner-tmp"),
      });
      const coordinator = new SingleSlotBuildCoordinator(engineExecutor);

      const handle = coordinator.enqueuePreview({
        buildId: "build_skyport_01",
        projectId: "proj_skyport",
        revision: 1,
        jobId: "job_skyport_1",
        engine: "three-3d",
        toolchainDigest: "d".repeat(64),
        sourceManifestDigest: threeSourceDigest,
        compilerDigest: "e".repeat(64),
        dependencyLock: "f".repeat(64),
        runtimeVersion: three.runtimePackVersion,
        overlayDigest: "1".repeat(64),
        publishConfigDigest: "2".repeat(64),
        policyVersion: "v1",
        inputDir: threeInput,
        outDir: path.join(base, "skyport-preview"),
        officialOutDir: path.join(base, "skyport-official"),
        releaseId: "brass0000002",
        previewMinify: false,
      });

      const previewOutcome = await handle.preview;
      expect(previewOutcome.ok).toBe(true);
      if (!previewOutcome.ok) throw new Error("Expected preview to succeed");
      expect(previewOutcome.receipt.kind).toBe("preview");
      expect(previewOutcome.receipt.official).toBe(false);
      expect(previewOutcome.receipt.semanticCheck).toBe("pending");
      expect(StudioBuildSchema.parse(toStudioBuildRecord(previewOutcome.receipt)).kind).toBe("preview");
      expect(PlayManifestSchema.parse(previewOutcome.receipt.playManifest)).toBeTruthy();

      const officialOutcome = await handle.officialVerification;
      expect(officialOutcome.ok).toBe(true);
      if (!officialOutcome.ok) throw new Error("Expected official verification to succeed");
      expect(officialOutcome.receipt.kind).toBe("official");
      expect(officialOutcome.receipt.official).toBe(true);
      expect(officialOutcome.receipt.semanticCheck).toBe("passed");
      expect(officialOutcome.receipt.artifactDigest).not.toBe(previewOutcome.receipt.artifactDigest);
      expect(officialOutcome.receipt.remountRequired).toBe(true);
      expect(officialOutcome.receipt.remountReason).toBe("artifact_digest_changed");
      expect(StudioBuildSchema.parse(toStudioBuildRecord(officialOutcome.receipt)).kind).toBe("formal");
      expect(PlayManifestSchema.parse(officialOutcome.receipt.playManifest)).toBeTruthy();
      expect(coordinator.getSnapshot().peakConcurrency).toBe(1);

      // 3. Supervised BuildTaskExecutor propagates fail-closed unavailableLauncher properly.
      const failClosedCoordinator = new SingleSlotBuildCoordinator(
        createSupervisedBuildExecutor({ launcher: unavailableLauncher }),
      );
      const blocked = await failClosedCoordinator.enqueueOfficial({
        buildId: "blocked_1",
        projectId: "proj_blocked",
        revision: 1,
        jobId: "job_blocked",
        engine: "phaser-2d",
        toolchainDigest: "a".repeat(64),
        sourceManifestDigest: phaserSourceDigest,
        compilerDigest: "b".repeat(64),
        dependencyLock: "c".repeat(64),
        runtimeVersion: phaser.runtimePackVersion,
        overlayDigest: "d".repeat(64),
        publishConfigDigest: "e".repeat(64),
        policyVersion: "v1",
        inputDir: phaserInput,
        outDir: path.join(base, "blocked-out"),
      });
      expect(blocked).toMatchObject({
        ok: false,
        status: "failed",
        diagnostic: { code: "ISOLATION_UNAVAILABLE" },
      });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  }, 90_000);
});
