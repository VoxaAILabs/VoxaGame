import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  Phaser2DEngineAdapter,
  type PlayManifestBuildOptions,
  type PlayManifestPackage,
} from "@pressmake/engine-phaser-2d";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import type { BuiltArtifact, RunLimits } from "@pressmake/protocol";
import { computeTrackedSourceDigest } from "@pressmake/protocol/node";
import type { IsolatedLauncher, LaunchRequest } from "../launcher.js";
import {
  assertNoInheritedSecrets,
  cleanupBoundedTmpDir,
  measureDirectoryBytes,
  runSupervisedIsolatedBuild,
  validateBuildLaunchPlan,
  verifyAndSealOutputDirectory,
} from "./isolation.js";
import type { BuildTaskExecutionContext, BuildTaskExecutor } from "./scheduler.js";
import {
  DEFAULT_BUILD_CGROUP_LIMITS,
  reconcilePreviewAndOfficialDigest,
  validateEmittedPlayManifest,
  type BuildDiagnostic,
  type BuildEngineId,
  type BuildSubmission,
  type OfficialBuildReceipt,
  type PreviewBuildReceipt,
} from "./types.js";

export interface EngineBuildExecutorOptions {
  readonly phaserAdapter?: Phaser2DEngineAdapter;
  readonly threeAdapter?: Three3DEngineAdapter;
  readonly defaultTimeoutMs?: number;
  readonly tmpBaseDir?: string;
  readonly tmpMaxBytes?: number;
  readonly emitPlayManifest?: boolean;
  /** Schema failures found in digest-verified source, including Play declarations. */
  readonly invalidProjectFiles?: readonly string[];
}

function makeBuildLimits(submission: BuildSubmission, signal: AbortSignal, defaultTimeoutMs: number): RunLimits {
  return {
    timeoutMs: submission.timeoutMs ?? defaultTimeoutMs,
    signal,
  };
}

function buildManifestOptionsFor(submission: BuildSubmission): PlayManifestBuildOptions {
  return {
    buildId: submission.buildId,
    projectId: submission.projectId,
    ...(submission.releaseId !== undefined ? { releaseId: submission.releaseId } : {}),
    designConstraintsPath: path.join(submission.inputDir, "design-constraints.json"),
  };
}

function extractIdentity(submission: BuildSubmission) {
  return {
    buildId: submission.buildId,
    projectId: submission.projectId,
    revision: submission.revision,
    jobId: submission.jobId,
    engine: submission.engine,
    sourceManifestDigest: submission.sourceManifestDigest,
    compilerDigest: submission.compilerDigest,
    dependencyLock: submission.dependencyLock,
    runtimeVersion: submission.runtimeVersion,
    overlayDigest: submission.overlayDigest,
    publishConfigDigest: submission.publishConfigDigest,
    policyVersion: submission.policyVersion,
  };
}

/**
 * Creates a real engine-backed BuildTaskExecutor using Phaser2DEngineAdapter
 * and Three3DEngineAdapter shared internal build steps, post-build `/out`
 * verification, PlayManifest emission/validation, and bounded `/tmp` cleanup.
 */
export function createEngineBuildExecutor(options: EngineBuildExecutorOptions = {}): BuildTaskExecutor {
  const phaserAdapter = options.phaserAdapter ?? new Phaser2DEngineAdapter();
  const threeAdapter = options.threeAdapter ?? new Three3DEngineAdapter();
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  const tmpBaseDir = options.tmpBaseDir ?? path.join(tmpdir(), "voxa-studio-build-tmp");
  const tmpMaxBytes = options.tmpMaxBytes ?? DEFAULT_BUILD_CGROUP_LIMITS.tmpMaxBytes;
  const emitPlayManifest = options.emitPlayManifest ?? true;

  const adapterFor = (engine: BuildEngineId) => (engine === "phaser-2d" ? phaserAdapter : threeAdapter);

  const packagePlayManifest = async (
    engine: BuildEngineId,
    artifact: BuiltArtifact,
    submission: BuildSubmission,
  ): Promise<PlayManifestPackage | undefined> => {
    if (!emitPlayManifest) return undefined;
    const adapter = adapterFor(engine);
    const pkg = await adapter.buildPlayManifest(artifact, buildManifestOptionsFor(submission));
    validateEmittedPlayManifest(pkg.manifest);
    return pkg;
  };

  return {
    async runPreview(
      submission: BuildSubmission,
      context: BuildTaskExecutionContext,
    ): Promise<PreviewBuildReceipt> {
      assertNoInheritedSecrets(context.env);
      const taskTmpDir = submission.tmpDir ?? path.join(tmpBaseDir, `${submission.buildId}-preview`);
      await mkdir(taskTmpDir, { recursive: true });
      const limits = makeBuildLimits(submission, context.signal, defaultTimeoutMs);

      try {
        const adapter = adapterFor(submission.engine);
        const fast = await adapter.buildPreviewFast(submission.inputDir, submission.outDir, limits, {
          minify: submission.previewMinify ?? true,
        });
        const tmpBytes = await measureDirectoryBytes(taskTmpDir);
        if (tmpBytes > tmpMaxBytes) {
          throw new Error(`SANDBOX_VIOLATION: Bounded /tmp usage (${tmpBytes} B) exceeded limit (${tmpMaxBytes} B)`);
        }
        const verified = await verifyAndSealOutputDirectory({
          outDir: fast.artifact.outDir,
          engine: submission.engine,
          expectedOutputDigest: fast.artifact.artifactDigestHex,
          signal: context.signal,
        });
        const playPkg = await packagePlayManifest(submission.engine, fast.artifact, submission);

        return {
          ...extractIdentity(submission),
          kind: "preview",
          official: false,
          semanticCheck: "pending",
          status: "sealed",
          artifactDigest: verified.artifactDigestHex,
          artifactDigestLabel: verified.artifactDigestLabel,
          outDir: fast.artifact.outDir,
          ...(playPkg
            ? {
                playManifest: validateEmittedPlayManifest(playPkg.manifest),
                playManifestDigest: playPkg.manifestDigest,
                transferTier: playPkg.budget.tier,
              }
            : {}),
          durationMs: fast.artifact.durationMs,
          ...(fast.artifact.bundleDurationMs !== undefined
            ? { bundleDurationMs: fast.artifact.bundleDurationMs }
            : {}),
          warnings: fast.artifact.warnings,
          issuedAt: new Date().toISOString(),
        };
      } finally {
        await cleanupBoundedTmpDir(taskTmpDir);
      }
    },

    async runOfficial(
      submission: BuildSubmission,
      context: BuildTaskExecutionContext,
    ): Promise<OfficialBuildReceipt> {
      assertNoInheritedSecrets(context.env);
      const startedAt = Date.now();
      const officialOutDir =
        submission.officialOutDir ??
        (context.taskKind === "official_verify" ? `${submission.outDir}-official` : submission.outDir);
      const taskTmpDir = submission.tmpDir ?? path.join(tmpBaseDir, `${submission.buildId}-official`);
      await mkdir(taskTmpDir, { recursive: true });
      const limits = makeBuildLimits(submission, context.signal, defaultTimeoutMs);

      try {
        const adapter = adapterFor(submission.engine);
        const compiled = await adapter.validateAndBuild(submission.inputDir, officialOutDir, limits);
        const tmpBytes = await measureDirectoryBytes(taskTmpDir);
        if (tmpBytes > tmpMaxBytes) {
          throw new Error(`SANDBOX_VIOLATION: Bounded /tmp usage (${tmpBytes} B) exceeded limit (${tmpMaxBytes} B)`);
        }

        // Play declarations are otherwise parsed only during packaging, where
        // a thrown ZodError would look like a launcher crash. Keep adapter
        // failures (especially dependency lock failures) authoritative.
        const issues = compiled.validation.ok && compiled.artifact && options.invalidProjectFiles?.length
          ? options.invalidProjectFiles.map(file => ({
            severity: "error" as const, code: "SCHEMA_INVALID", file, message: "Invalid project JSON",
          }))
          : compiled.validation.issues;
        if (!compiled.validation.ok || !compiled.artifact || options.invalidProjectFiles?.length) {
          const hasTypeError = issues.some((i) => i.code === "TYPECHECK_ERROR");
          const hasLockError = issues.some((i) =>
            /dependency lock|transitive lock|unapproved dependency/i.test(i.message),
          );
          const diagnostic: BuildDiagnostic = {
            code: hasLockError ? "LOCK_MISMATCH" : hasTypeError ? "TYPE_ERROR" : "VALIDATION_ERROR",
            message:
              issues[0]?.message ?? "Official build semantic verification failed",
            retryable: false,
            issues,
          };
          const reconciliation = reconcilePreviewAndOfficialDigest({
            ...(context.previewReceipt
              ? { previewArtifactDigest: context.previewReceipt.artifactDigest }
              : {}),
            officialArtifactDigest: null,
            semanticCheckPassed: false,
          });
          return {
            ...extractIdentity(submission),
            kind: "official",
            official: true,
            studioBuildKind: "formal",
            semanticCheck: "failed",
            status: "rejected",
            artifactDigest: null,
            ...(context.previewReceipt
              ? {
                  previewBuildId: context.previewReceipt.buildId,
                  previewArtifactDigest: context.previewReceipt.artifactDigest,
                }
              : {}),
            remountRequired: reconciliation.remountRequired,
            ...(reconciliation.remountReason ? { remountReason: reconciliation.remountReason } : {}),
            diagnostics: [diagnostic],
            durationMs: Date.now() - startedAt,
            warnings: [],
            issuedAt: new Date().toISOString(),
          };
        }

        const verified = await verifyAndSealOutputDirectory({
          outDir: compiled.artifact.outDir,
          engine: submission.engine,
          expectedOutputDigest: compiled.artifact.artifactDigestHex,
          signal: context.signal,
        });
        const playPkg = await packagePlayManifest(submission.engine, compiled.artifact, submission);
        const reconciliation = reconcilePreviewAndOfficialDigest({
          ...(context.previewReceipt
            ? { previewArtifactDigest: context.previewReceipt.artifactDigest }
            : {}),
          officialArtifactDigest: verified.artifactDigestHex,
          semanticCheckPassed: true,
        });

        return {
          ...extractIdentity(submission),
          kind: "official",
          official: true,
          studioBuildKind: "formal",
          semanticCheck: "passed",
          status: "verified",
          artifactDigest: verified.artifactDigestHex,
          artifactDigestLabel: verified.artifactDigestLabel,
          outDir: compiled.artifact.outDir,
          ...(context.previewReceipt
            ? {
                previewBuildId: context.previewReceipt.buildId,
                previewArtifactDigest: context.previewReceipt.artifactDigest,
              }
            : {}),
          remountRequired: reconciliation.remountRequired,
          ...(reconciliation.remountReason ? { remountReason: reconciliation.remountReason } : {}),
          ...(playPkg
            ? {
                playManifest: validateEmittedPlayManifest(playPkg.manifest),
                playManifestDigest: playPkg.manifestDigest,
                transferTier: playPkg.budget.tier,
              }
            : {}),
          diagnostics: [],
          durationMs: compiled.artifact.durationMs,
          ...(compiled.artifact.bundleDurationMs !== undefined
            ? { bundleDurationMs: compiled.artifact.bundleDurationMs }
            : {}),
          warnings: compiled.artifact.warnings,
          issuedAt: new Date().toISOString(),
        };
      } finally {
        await cleanupBoundedTmpDir(taskTmpDir);
      }
    },
  };
}

export interface SupervisedBuildExecutorOptions {
  readonly launcher: IsolatedLauncher;
  readonly tmpBaseDir?: string;
  readonly tmpMaxBytes?: number;
  readonly cleanupOutDirOnFailure?: boolean;
}

/**
 * Creates a BuildTaskExecutor that delegates EVERY heavy task strictly through
 * the frozen `IsolatedLauncher` privilege-separation interface (`launchPlan("build", request)`),
 * enforcing post-build `/out` verification and `/tmp` cleanup.
 */
export function createSupervisedBuildExecutor(
  options: SupervisedBuildExecutorOptions,
): BuildTaskExecutor {
  const tmpBaseDir = options.tmpBaseDir ?? path.join(tmpdir(), "voxa-supervised-tmp");

  const runViaLauncher = async (
    submission: BuildSubmission,
    context: BuildTaskExecutionContext,
    outDir: string,
    suffix: string,
  ) => {
    assertNoInheritedSecrets(context.env);
    const taskTmpDir = submission.tmpDir ?? path.join(tmpBaseDir, `${submission.buildId}-${suffix}`);
    const request: LaunchRequest = {
      jobId: submission.jobId,
      toolchainDigest: submission.toolchainDigest,
      manifestDigest: submission.sourceManifestDigest,
    };
    const startedAt = Date.now();
    const outcome = await runSupervisedIsolatedBuild(request, {
      launcher: options.launcher,
      engine: submission.engine,
      outDir,
      tmpDir: taskTmpDir,
      ...(options.tmpMaxBytes !== undefined ? { tmpMaxBytes: options.tmpMaxBytes } : {}),
      signal: context.signal,
      ...(options.cleanupOutDirOnFailure !== undefined
        ? { cleanupOutDirOnFailure: options.cleanupOutDirOnFailure }
        : {}),
    });
    return { outcome, durationMs: Date.now() - startedAt };
  };

  return {
    async runPreview(submission, context): Promise<PreviewBuildReceipt> {
      const { outcome, durationMs } = await runViaLauncher(
        submission,
        context,
        submission.outDir,
        "preview",
      );
      if (!outcome.ok) {
        const err = new Error(outcome.diagnostic.message) as Error & {
          code?: string;
          oomKilled?: boolean;
          exitCode?: number | null;
          signal?: string | null;
        };
        err.code = outcome.diagnostic.code;
        if (outcome.diagnostic.oomKilled) err.oomKilled = true;
        if (outcome.diagnostic.exitCode !== undefined) err.exitCode = outcome.diagnostic.exitCode;
        if (outcome.diagnostic.signal !== undefined) err.signal = outcome.diagnostic.signal;
        throw err;
      }

      return {
        ...extractIdentity(submission),
        kind: "preview",
        official: false,
        semanticCheck: "pending",
        status: "sealed",
        artifactDigest: outcome.verifiedOutput.artifactDigestHex,
        artifactDigestLabel: outcome.verifiedOutput.artifactDigestLabel,
        outDir: submission.outDir,
        durationMs,
        warnings: [],
        issuedAt: new Date().toISOString(),
      };
    },

    async runOfficial(submission, context): Promise<OfficialBuildReceipt> {
      const officialOutDir =
        submission.officialOutDir ??
        (context.taskKind === "official_verify" ? `${submission.outDir}-official` : submission.outDir);
      const { outcome, durationMs } = await runViaLauncher(
        submission,
        context,
        officialOutDir,
        "official",
      );
      if (!outcome.ok) {
        const err = new Error(outcome.diagnostic.message) as Error & {
          code?: string;
          oomKilled?: boolean;
          exitCode?: number | null;
          signal?: string | null;
        };
        err.code = outcome.diagnostic.code;
        if (outcome.diagnostic.oomKilled) err.oomKilled = true;
        if (outcome.diagnostic.exitCode !== undefined) err.exitCode = outcome.diagnostic.exitCode;
        if (outcome.diagnostic.signal !== undefined) err.signal = outcome.diagnostic.signal;
        throw err;
      }

      const reconciliation = reconcilePreviewAndOfficialDigest({
        ...(context.previewReceipt
          ? { previewArtifactDigest: context.previewReceipt.artifactDigest }
          : {}),
        officialArtifactDigest: outcome.verifiedOutput.artifactDigestHex,
        semanticCheckPassed: true,
      });

      return {
        ...extractIdentity(submission),
        kind: "official",
        official: true,
        studioBuildKind: "formal",
        semanticCheck: "passed",
        status: "verified",
        artifactDigest: outcome.verifiedOutput.artifactDigestHex,
        artifactDigestLabel: outcome.verifiedOutput.artifactDigestLabel,
        outDir: officialOutDir,
        ...(context.previewReceipt
          ? {
              previewBuildId: context.previewReceipt.buildId,
              previewArtifactDigest: context.previewReceipt.artifactDigest,
            }
          : {}),
        remountRequired: reconciliation.remountRequired,
        ...(reconciliation.remountReason ? { remountReason: reconciliation.remountReason } : {}),
        diagnostics: [],
        durationMs,
        warnings: [],
        issuedAt: new Date().toISOString(),
      };
    },
  };
}

export interface SealedSandboxBuildSpec {
  readonly request: LaunchRequest;
  readonly engine: BuildEngineId;
  readonly mode: "preview" | "official";
  readonly inputDir: string;
  readonly outDir: string;
  readonly tmpDir: string;
  readonly env: Readonly<Record<string, string>>;
  readonly previewMinify?: boolean;
  readonly timeoutMs?: number;
  readonly tmpMaxBytes?: number;
  readonly signal?: AbortSignal;
  readonly phaserAdapter?: Phaser2DEngineAdapter;
  readonly threeAdapter?: Three3DEngineAdapter;
}

/**
 * In-sandbox build execution routine intended to run ONLY inside a
 * supervisor-isolated namespace/container (read-only `/input` & `/toolchain`,
 * unique writable `/out` & bounded `/tmp`, no network, no inherited secrets).
 */
export async function executeSealedBuildInSandbox(
  spec: SealedSandboxBuildSpec,
): Promise<{ readonly outputDigest: string; readonly artifact: BuiltArtifact }> {
  validateBuildLaunchPlan(spec.request);
  assertNoInheritedSecrets(spec.env);
  const tmpMaxBytes = spec.tmpMaxBytes ?? DEFAULT_BUILD_CGROUP_LIMITS.tmpMaxBytes;
  const limits: RunLimits = {
    timeoutMs: spec.timeoutMs ?? 60_000,
    ...(spec.signal ? { signal: spec.signal } : {}),
  };

  await mkdir(spec.outDir, { recursive: true });
  await mkdir(spec.tmpDir, { recursive: true });

  const inputDigestBefore = await computeTrackedSourceDigest(spec.inputDir, spec.signal);
  try {
    const adapter =
      spec.engine === "phaser-2d"
        ? (spec.phaserAdapter ?? new Phaser2DEngineAdapter())
        : (spec.threeAdapter ?? new Three3DEngineAdapter());

    let artifact: BuiltArtifact;
    if (spec.mode === "preview") {
      const fast = await adapter.buildPreviewFast(spec.inputDir, spec.outDir, limits, {
        minify: spec.previewMinify ?? true,
      });
      artifact = fast.artifact;
    } else {
      const compiled = await adapter.validateAndBuild(spec.inputDir, spec.outDir, limits);
      if (!compiled.validation.ok || !compiled.artifact) {
        const err = new Error(
          compiled.validation.issues[0]?.message ?? "Official build validation failed",
        ) as Error & { issues?: unknown };
        err.issues = compiled.validation.issues;
        throw err;
      }
      artifact = compiled.artifact;
    }

    const inputDigestAfter = await computeTrackedSourceDigest(spec.inputDir, spec.signal);
    if (inputDigestBefore !== inputDigestAfter) {
      throw new Error("SANDBOX_VIOLATION: Read-only /input tree changed during build");
    }

    const tmpBytes = await measureDirectoryBytes(spec.tmpDir);
    if (tmpBytes > tmpMaxBytes) {
      throw new Error(`SANDBOX_VIOLATION: Bounded /tmp usage (${tmpBytes} B) exceeded limit (${tmpMaxBytes} B)`);
    }

    const verified = await verifyAndSealOutputDirectory({
      outDir: spec.outDir,
      engine: spec.engine,
      expectedOutputDigest: artifact.artifactDigestHex,
      ...(spec.signal ? { signal: spec.signal } : {}),
    });

    return { outputDigest: verified.artifactDigestHex, artifact };
  } finally {
    await cleanupBoundedTmpDir(spec.tmpDir);
  }
}
