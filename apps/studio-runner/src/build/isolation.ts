import { lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import {
  CLOUD_LIMITS,
  detectBlockedSecretFilePath,
  inferAllowedCloudContentType,
  validatePublishManifest,
  validateSafeRelativeArtifactPath,
  type CloudPublishManifestFile,
} from "@pressmake/cloud-contract";
import type { ValidationIssue } from "@pressmake/protocol";
import { normalizeAndHashManifest, sha256FileStreaming } from "@pressmake/protocol/node";
import {
  launchPlan,
  unavailableLauncher,
  type IsolatedLauncher,
  type LaunchRequest,
} from "../launcher.js";
import {
  DEFAULT_BUILD_CGROUP_LIMITS,
  DEFAULT_NATIVE_BUILD_ENV,
  type BuildDiagnostic,
  type BuildEngineId,
} from "./types.js";

const SECRET_ENV_KEY_RE =
  /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|COOKIE|AUTH|BEARER|PRIVATE|SIGNING|HMAC|SESSION)(?:$|_)|^(?:AWS|CF|CLOUDFLARE|GITHUB|GH|OPENAI|ANTHROPIC|GEMINI|GOOGLE|DEEPSEEK|ELEVENLABS|R2|D1|STRIPE)_/i;

const ALLOWED_NATIVE_CHILD_ENV_KEYS = new Set([
  "GOMAXPROCS",
  "GOMEMLIMIT",
  "TMPDIR",
  "TEMP",
  "TMP",
  "NODE_ENV",
  "PATH",
  "LANG",
  "LC_ALL",
]);

export interface IsolatedChildEnvOptions {
  readonly tmpDir: string;
  readonly gomaxprocs?: string;
  readonly gomemlimit?: string;
  readonly pathEnv?: string;
}

/**
 * Constructs a strictly minimal, secret-free environment for native esbuild
 * child invocations. Never inherits ambient `process.env` or host secrets.
 */
export function buildIsolatedChildEnv(options: IsolatedChildEnvOptions): Readonly<Record<string, string>> {
  if (!options.tmpDir || !path.isAbsolute(options.tmpDir)) {
    throw new Error("Isolated build tmpDir must be an absolute path");
  }
  const gomaxprocs = options.gomaxprocs ?? DEFAULT_NATIVE_BUILD_ENV.GOMAXPROCS;
  const gomemlimit = options.gomemlimit ?? DEFAULT_NATIVE_BUILD_ENV.GOMEMLIMIT;
  if (!/^[1-9]\d{0,2}$/.test(gomaxprocs)) {
    throw new Error(`Invalid GOMAXPROCS value: ${gomaxprocs}`);
  }
  if (!/^[1-9]\d{0,4}(?:B|KiB|MiB|GiB)$/.test(gomemlimit)) {
    throw new Error(`Invalid GOMEMLIMIT value: ${gomemlimit}`);
  }

  const env: Record<string, string> = {
    GOMAXPROCS: gomaxprocs,
    GOMEMLIMIT: gomemlimit,
    TMPDIR: options.tmpDir,
    NODE_ENV: "production",
    ...(options.pathEnv !== undefined ? { PATH: options.pathEnv } : {}),
  };
  assertNoInheritedSecrets(env);
  return Object.freeze(env);
}

/**
 * Verifies that a child process environment carries zero inherited host secrets
 * and only allowlisted non-sensitive execution keys.
 */
export function assertNoInheritedSecrets(env: Readonly<Record<string, string | undefined>>): void {
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (SECRET_ENV_KEY_RE.test(key) || !ALLOWED_NATIVE_CHILD_ENV_KEYS.has(key)) {
      throw new Error(`SANDBOX_VIOLATION: Disallowed or secret-bearing environment key "${key}"`);
    }
  }
}

export type VerifiedBuildLaunchPlan = ReturnType<typeof launchPlan>;

/**
 * Validates a LaunchRequest through the frozen privilege-separation launcher
 * contract and asserts every mandatory isolation guarantee.
 */
export function validateBuildLaunchPlan(request: unknown): VerifiedBuildLaunchPlan {
  const plan = launchPlan("build", request);
  if (
    plan.command !== "/app/dist/build/index.js" ||
    plan.network !== "none" ||
    plan.inheritEnv !== false ||
    plan.secrets !== false ||
    plan.hostSockets !== false ||
    plan.freshNamespace !== true ||
    plan.nonRoot !== true ||
    plan.resourceLimitsRequired !== true ||
    plan.browserSandboxRequired !== false ||
    !plan.readOnly.includes("/input") ||
    !plan.readOnly.includes("/toolchain") ||
    !plan.writable.includes("/out") ||
    !plan.writable.includes("/tmp")
  ) {
    throw new Error("SANDBOX_VIOLATION: Launch plan failed mandatory build isolation invariants");
  }
  return plan;
}

export interface VerifiedBuildOutputResult {
  readonly files: readonly CloudPublishManifestFile[];
  readonly totalBytes: number;
  readonly artifactDigestHex: string;
  readonly artifactDigestLabel: string;
  readonly entry: string;
}

/**
 * Post-build verification of the unique writable `/out` directory.
 * Rejects symlinks, special files, path escapes, blocked secret files,
 * disallowed extensions, MIME drift, quota breaches, and digest mismatches.
 */
export async function verifyAndSealOutputDirectory(params: {
  readonly outDir: string;
  readonly engine: BuildEngineId;
  readonly expectedOutputDigest?: string;
  readonly entry?: string;
  readonly signal?: AbortSignal;
}): Promise<VerifiedBuildOutputResult> {
  params.signal?.throwIfAborted();
  const entry = params.entry ?? "index.html";
  const outStat = await lstat(params.outDir).catch(() => null);
  if (!outStat || outStat.isSymbolicLink() || !outStat.isDirectory()) {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: Build output directory is missing or not a real directory: ${params.outDir}`);
  }
  const canonicalOut = await realpath(params.outDir);
  const relFiles: string[] = [];

  async function walk(currentDir: string): Promise<void> {
    params.signal?.throwIfAborted();
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const item of entries) {
      params.signal?.throwIfAborted();
      const absPath = path.join(currentDir, item.name);
      const st = await lstat(absPath);
      if (st.isSymbolicLink()) {
        throw new Error(`SANDBOX_VIOLATION: Symlink forbidden in build output: ${path.relative(canonicalOut, absPath)}`);
      }
      if (st.isDirectory()) {
        await walk(absPath);
      } else if (st.isFile()) {
        const rel = path.relative(canonicalOut, absPath).split(path.sep).join("/");
        relFiles.push(rel);
      } else {
        throw new Error(`SANDBOX_VIOLATION: Special file forbidden in build output: ${path.relative(canonicalOut, absPath)}`);
      }
    }
  }

  await walk(canonicalOut);
  relFiles.sort();

  if (relFiles.length === 0) {
    throw new Error("ARTIFACT_INTEGRITY_ERROR: Build output directory is empty");
  }
  if (relFiles.length > CLOUD_LIMITS.maxFilesPerRelease) {
    throw new Error(
      `ARTIFACT_INTEGRITY_ERROR: Build output contains ${relFiles.length} files, exceeding limit ${CLOUD_LIMITS.maxFilesPerRelease}`,
    );
  }

  const files: CloudPublishManifestFile[] = [];
  let totalBytes = 0;

  for (const relPath of relFiles) {
    params.signal?.throwIfAborted();
    const safeCheck = validateSafeRelativeArtifactPath(relPath);
    if (!safeCheck.ok) {
      throw new Error(`SANDBOX_VIOLATION: ${safeCheck.error.message}`);
    }
    const secretCheck = detectBlockedSecretFilePath(relPath);
    if (secretCheck.blocked) {
      throw new Error(`SANDBOX_VIOLATION: ${secretCheck.reason}`);
    }
    const mimeCheck = inferAllowedCloudContentType(relPath);
    if (!mimeCheck.ok) {
      throw new Error(`ARTIFACT_INTEGRITY_ERROR: ${mimeCheck.error.message}`);
    }
    const absFile = path.join(canonicalOut, relPath);
    const { sha256Hex, bytes } = await sha256FileStreaming(absFile, params.signal);
    if (bytes > CLOUD_LIMITS.maxSingleFileBytes) {
      throw new Error(`ARTIFACT_INTEGRITY_ERROR: File "${relPath}" (${bytes} B) exceeds single-file cap`);
    }
    totalBytes += bytes;
    if (totalBytes > CLOUD_LIMITS.maxTotalBytes) {
      throw new Error(`ARTIFACT_INTEGRITY_ERROR: Output total size exceeds cap (${CLOUD_LIMITS.maxTotalBytes} B)`);
    }
    files.push({
      path: relPath,
      bytes,
      sha256Hex,
      contentType: mimeCheck.value.contentType,
    });
  }

  const hashed = normalizeAndHashManifest({
    schemaVersion: 1,
    engineId: params.engine,
    entry,
    servingProfile: "standard-static",
    files,
    totalBytes,
  });

  const publishCheck = validatePublishManifest({
    schemaVersion: 1,
    engineId: params.engine,
    servingProfile: "standard-static",
    entry,
    artifactDigestHex: hashed.artifactDigestHex,
    files: hashed.canonicalManifest.files,
    totalBytes,
  });
  if (!publishCheck.ok) {
    throw new Error(`ARTIFACT_INTEGRITY_ERROR: ${publishCheck.error.message}`);
  }

  if (
    params.expectedOutputDigest !== undefined &&
    hashed.artifactDigestHex !== params.expectedOutputDigest
  ) {
    throw new Error(
      `ARTIFACT_INTEGRITY_ERROR: Verified output digest ${hashed.artifactDigestHex} does not match supervisor outputDigest ${params.expectedOutputDigest}`,
    );
  }

  return {
    files: publishCheck.value.files,
    totalBytes: publishCheck.value.totalBytes,
    artifactDigestHex: hashed.artifactDigestHex,
    artifactDigestLabel: hashed.artifactDigestLabel,
    entry,
  };
}

/** Measures total regular-file bytes inside the bounded `/tmp` directory. */
export async function measureDirectoryBytes(dirPath: string): Promise<number> {
  const st = await lstat(dirPath).catch(() => null);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return 0;
  let total = 0;
  async function walk(cur: string): Promise<void> {
    const items = await readdir(cur, { withFileTypes: true });
    for (const item of items) {
      const full = path.join(cur, item.name);
      const itemStat = await lstat(full).catch(() => null);
      if (!itemStat || itemStat.isSymbolicLink()) continue;
      if (itemStat.isDirectory()) {
        await walk(full);
      } else if (itemStat.isFile()) {
        total += itemStat.size;
      }
    }
  }
  await walk(dirPath);
  return total;
}

/** Cleans up a task's bounded `/tmp` directory safely without throwing. */
export async function cleanupBoundedTmpDir(tmpDir: string): Promise<void> {
  if (!tmpDir) return;
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}

/**
 * Classifies any thrown build error, child crash, OOM kill, timeout, abort,
 * lock mismatch, or sandbox failure into a structured diagnostic without ever
 * propagating unhandled fatal errors to orchestration.
 */
export function classifyBuildFailure(error: unknown): BuildDiagnostic {
  if (error && typeof error === "object") {
    const rec = error as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      signal?: unknown;
      exitCode?: unknown;
      oomKilled?: unknown;
      issues?: unknown;
    };
    const message =
      typeof rec.message === "string" && rec.message.trim().length > 0
        ? rec.message
        : String(error);
    const signal = typeof rec.signal === "string" ? rec.signal : null;
    const exitCode = typeof rec.exitCode === "number" ? rec.exitCode : null;
    const issues = Array.isArray(rec.issues) ? (rec.issues as ValidationIssue[]) : undefined;

    if (
      rec.oomKilled === true ||
      exitCode === 137 ||
      signal === "SIGKILL" ||
      rec.code === "ENOMEM" ||
      /\b(?:oom|out of memory|gomemlimit|memory limit exceeded|heap limit|allocation failed|cannot allocate memory|killed \(oom\))\b/i.test(
        message,
      )
    ) {
      return {
        code: "OOM",
        message,
        retryable: true,
        oomKilled: true,
        exitCode,
        signal,
      };
    }

    if (rec.name === "AbortError" || /\b(?:cancelled|canceled|aborted)\b/i.test(message)) {
      return {
        code: "CANCELLED",
        message,
        retryable: false,
        exitCode,
        signal,
      };
    }

    if (/\btimed out\b|\btimeout\b/i.test(message)) {
      return {
        code: "TIMEOUT",
        message,
        retryable: true,
        exitCode,
        signal,
      };
    }

    if (message.includes("ISOLATION_UNAVAILABLE") || /isolated build unavailable/i.test(message)) {
      return {
        code: "ISOLATION_UNAVAILABLE",
        message,
        retryable: false,
      };
    }

    if (message.includes("SANDBOX_VIOLATION") || /symlink|escape|unauthorized input|forbidden/i.test(message)) {
      return {
        code: "SANDBOX_VIOLATION",
        message,
        retryable: false,
      };
    }

    if (message.includes("ARTIFACT_INTEGRITY_ERROR") || /digest.*mismatch|integrity/i.test(message)) {
      return {
        code: "ARTIFACT_INTEGRITY_ERROR",
        message,
        retryable: false,
      };
    }

    if (/unapproved dependency lock|transitive lock|digest mismatch.*license/i.test(message)) {
      return {
        code: "LOCK_MISMATCH",
        message,
        retryable: false,
        ...(issues ? { issues } : {}),
      };
    }

    if (rec.name === "CandidateTypecheckError" || (issues && issues.some((i) => i.code === "TYPECHECK_ERROR"))) {
      return {
        code: "TYPE_ERROR",
        message,
        retryable: false,
        ...(issues ? { issues } : {}),
      };
    }

    if (
      signal !== null ||
      (exitCode !== null && exitCode !== 0) ||
      /\b(?:crash|segfault|sigsegv|sigabrt|sigbus|exited unexpectedly|service was stopped)\b/i.test(message)
    ) {
      return {
        code: "CRASH",
        message,
        retryable: true,
        exitCode,
        signal,
      };
    }

    if (issues && issues.length > 0) {
      return {
        code: "VALIDATION_ERROR",
        message,
        retryable: false,
        issues,
      };
    }

    return {
      code: "BUNDLE_ERROR",
      message,
      retryable: false,
    };
  }

  return {
    code: "UNKNOWN",
    message: typeof error === "string" ? error : "Unknown build error",
    retryable: false,
  };
}

export interface SupervisedBuildRunOptions {
  readonly launcher: IsolatedLauncher;
  readonly engine: BuildEngineId;
  readonly outDir: string;
  readonly tmpDir: string;
  readonly tmpMaxBytes?: number;
  readonly signal?: AbortSignal;
  readonly cleanupOutDirOnFailure?: boolean;
}

export interface SupervisedBuildRunResult {
  readonly ok: true;
  readonly plan: VerifiedBuildLaunchPlan;
  readonly childEnv: Readonly<Record<string, string>>;
  readonly outputDigest: string;
  readonly verifiedOutput: VerifiedBuildOutputResult;
  readonly tmpBytesUsed: number;
}

export interface SupervisedBuildRunFailure {
  readonly ok: false;
  readonly plan: VerifiedBuildLaunchPlan;
  readonly childEnv: Readonly<Record<string, string>>;
  readonly diagnostic: BuildDiagnostic;
}

/**
 * Executes a single isolated build through the frozen `IsolatedLauncher`
 * supervisor interface, enforcing launchPlan validation, secret-free native
 * env defaults (`GOMAXPROCS=1`, `GOMEMLIMIT=192MiB`), bounded `/tmp` checks,
 * post-build `/out` path/file-type/digest verification, and unconditional cleanup.
 */
export async function runSupervisedIsolatedBuild(
  request: LaunchRequest,
  options: SupervisedBuildRunOptions,
): Promise<SupervisedBuildRunResult | SupervisedBuildRunFailure> {
  const plan = validateBuildLaunchPlan(request);
  if (options.launcher === unavailableLauncher) {
    throw new Error("ISOLATION_UNAVAILABLE: Isolated build unavailable without a trusted supervisor");
  }

  const tmpMaxBytes = options.tmpMaxBytes ?? DEFAULT_BUILD_CGROUP_LIMITS.tmpMaxBytes;
  const childEnv = buildIsolatedChildEnv({ tmpDir: options.tmpDir });
  const signal = options.signal ?? new AbortController().signal;

  await mkdir(options.outDir, { recursive: true });
  await mkdir(options.tmpDir, { recursive: true });

  try {
    const launched = await options.launcher.launch("build", plan.request, signal);
    const tmpBytesUsed = await measureDirectoryBytes(options.tmpDir);
    if (tmpBytesUsed > tmpMaxBytes) {
      throw new Error(
        `SANDBOX_VIOLATION: Bounded /tmp usage (${tmpBytesUsed} B) exceeded limit (${tmpMaxBytes} B)`,
      );
    }
    const verifiedOutput = await verifyAndSealOutputDirectory({
      outDir: options.outDir,
      engine: options.engine,
      expectedOutputDigest: launched.outputDigest,
      signal,
    });
    return {
      ok: true,
      plan,
      childEnv,
      outputDigest: launched.outputDigest,
      verifiedOutput,
      tmpBytesUsed,
    };
  } catch (error) {
    const diagnostic = classifyBuildFailure(error);
    if (diagnostic.code === "ISOLATION_UNAVAILABLE") {
      throw new Error("ISOLATION_UNAVAILABLE: Isolated build unavailable without a trusted supervisor");
    }
    if (options.cleanupOutDirOnFailure) {
      await rm(options.outDir, { recursive: true, force: true }).catch(() => {});
    }
    return {
      ok: false,
      plan,
      childEnv,
      diagnostic,
    };
  } finally {
    await cleanupBoundedTmpDir(options.tmpDir);
  }
}
