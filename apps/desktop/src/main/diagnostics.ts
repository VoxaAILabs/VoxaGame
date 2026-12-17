import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import {
  assertLocalNonNetworkRootAsync,
  assertNoSymlinkPath,
  decodePngRgba,
  encodePngRgba,
  readRegularFileBounded,
  renameWithWindowsRetry,
  resizeRgba,
} from "@pressmake/core";
import { isPublishCount, isPublishFailure, type PublishFailure } from "@pressmake/cloud-contract";
import { BUILTIN_PROVIDER_IDS } from "@pressmake/agent";
import {
  AiEngineModeSchema,
  Local3dFailureReasonCodeSchema,
  Local3dLastFailureRecordSchema,
  Local3dStrictVersionSchema,
  type Local3dFailureStage,
  type Local3dLastFailureRecord,
  type Local3dProgress,
} from "@pressmake/protocol";
import { buildDeterministicZip } from "@pressmake/studio-host/main";
import { writeProjectCoverFile } from "./project-cover-files.js";

export const MAX_COVER_PNG_INPUT_BYTES = 12 * 1024 * 1024;
export const MAX_COVER_PNG_OUTPUT_BYTES = 190 * 1024; // safely under recent-projects.ts 192 KiB cap
export const MAX_STAGE_CLIP_BYTES = 40 * 1024 * 1024;
export const LOCAL_3D_LAST_FAILURE_FILENAME = "local-3d-last-failure.json";
export const LOCAL_3D_LAST_FAILURE_MAX_BYTES = 4096;
export const LOCAL_3D_LAST_FAILURE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export function mapLocal3dProgressStageToFailureStage(stage: Local3dProgress["stage"]): Local3dFailureStage {
  switch (stage) {
    case "probing":
    case "queued":
      return "capability";
    case "authoring_script":
    case "repairing":
      return "model_generation";
    case "running_blender":
      return "blender_exec";
    case "baking_pbr":
      return "pbr_bake";
    case "optimizing_lods":
      return "lod_optimize";
    case "inspecting_mesh":
      return "intake";
    case "preview_ready":
      return "publish";
    default:
      return "blender_exec";
  }
}

function normalizeStrictVersion(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (trimmed && Local3dStrictVersionSchema.safeParse(trimmed).success) {
    return trimmed;
  }
  return "unknown";
}

export function buildLocal3dLastFailureRecord(
  progress: Local3dProgress,
  opts?: {
    readonly appVersion?: string;
    readonly now?: Date;
    readonly fallbackStage?: Local3dFailureStage;
  },
): Local3dLastFailureRecord {
  const now = opts?.now ?? new Date();
  const detail = progress.failureDetail;
  const diagnosticId =
    detail?.diagnosticId && /^l3d_[a-f0-9]{8}$/.test(detail.diagnosticId)
      ? detail.diagnosticId
      : `l3d_${randomBytes(4).toString("hex")}`;
  const errorCode =
    progress.errorCode && /^[A-Z0-9_]{1,80}$/.test(progress.errorCode)
      ? progress.errorCode
      : "LOCAL_3D_FAILED";
  const parsedReason = Local3dFailureReasonCodeSchema.safeParse(detail?.reasonCode ?? errorCode);
  const reasonCode = parsedReason.success ? parsedReason.data : "LOCAL_3D_FAILED";
  const stage: Local3dFailureStage = detail?.stage ?? opts?.fallbackStage ?? "blender_exec";

  return Local3dLastFailureRecordSchema.parse({
    schemaVersion: 1,
    diagnosticId,
    recordedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + LOCAL_3D_LAST_FAILURE_TTL_MS).toISOString(),
    appVersion: normalizeStrictVersion(opts?.appVersion),
    blenderVersion: normalizeStrictVersion(detail?.blenderVersion),
    category: detail?.category ?? "unknown",
    errorCode,
    stage,
    reasonCode,
    ...(detail?.repairCause ? { repairCause: detail.repairCause } : {}),
    ...(detail?.ruleId ? { ruleId: detail.ruleId } : {}),
    ...(detail?.blockedModule ? { blockedModule: detail.blockedModule } : {}),
    ...(detail?.receiptStatus ? { receiptStatus: detail.receiptStatus } : {}),
    ...(detail?.exceptionType ? { exceptionType: detail.exceptionType } : {}),
    ...(detail?.lineNumber !== undefined ? { lineNumber: detail.lineNumber } : {}),
    ...(detail?.modelSubreason !== undefined ? { modelSubreason: detail.modelSubreason } : {}),
    ...(detail?.modelProvider !== undefined ? { modelProvider: detail.modelProvider } : {}),
    ...(detail?.modelId !== undefined ? { modelId: detail.modelId } : {}),
    ...(detail?.reasoningEffort !== undefined ? { reasoningEffort: detail.reasoningEffort } : {}),
    ...(detail?.timedOut !== undefined ? { timedOut: detail.timedOut } : {}),
    ...(detail?.timeoutMs !== undefined ? { timeoutMs: detail.timeoutMs } : {}),
    ...(detail?.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
    ...(detail?.outputBytes !== undefined ? { outputBytes: detail.outputBytes } : {}),
    ...(detail?.signalName !== undefined ? { signalName: detail.signalName } : {}),
    ...(detail?.exitCode !== undefined ? { exitCode: detail.exitCode } : {}),
    ...(detail?.attempt !== undefined ? { attempt: detail.attempt } : {}),
    ...(detail?.elapsedMs !== undefined ? { elapsedMs: detail.elapsedMs } : {}),
    ...(detail?.remainingBudgetMs !== undefined ? { remainingBudgetMs: detail.remainingBudgetMs } : {}),
    ...(detail?.stageDurationsMs ? { stageDurationsMs: detail.stageDurationsMs } : {}),
    ...(detail?.resourceCounts ? { resourceCounts: detail.resourceCounts } : {}),
    ...(detail?.intakeIssues ? { intakeIssues: detail.intakeIssues } : {}),
    ...(detail?.cleanupFailed !== undefined ? { cleanupFailed: detail.cleanupFailed } : {}),
  });
}

function isLocal3dLastFailureFresh(record: Local3dLastFailureRecord, now = new Date()): boolean {
  const recordedMs = Date.parse(record.recordedAt);
  const expiresMs = Date.parse(record.expiresAt);
  const nowMs = now.getTime();
  if (!Number.isFinite(recordedMs) || !Number.isFinite(expiresMs)) return false;
  if (expiresMs <= nowMs) return false;
  if (nowMs - recordedMs > LOCAL_3D_LAST_FAILURE_TTL_MS) return false;
  if (recordedMs > nowMs + 5 * 60_000) return false;
  if (expiresMs - recordedMs > LOCAL_3D_LAST_FAILURE_TTL_MS + 60_000) return false;
  return true;
}

/**
 * Atomically writes a strictly whitelisted, redacted local-3d failure receipt to
 * `<userDataDir>/local-3d-last-failure.json` (mode 0600, <= 4096 bytes, anti-symlink).
 * Never throws and never masks or alters business errors.
 */
export async function writeLocal3dLastFailureAtomic(
  userDataDir: string,
  record: Local3dLastFailureRecord,
): Promise<boolean> {
  try {
    const parsed = Local3dLastFailureRecordSchema.parse(record);
    let payload: Local3dLastFailureRecord = parsed;
    let buf = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
    if (buf.byteLength > LOCAL_3D_LAST_FAILURE_MAX_BYTES) {
      const { stageDurationsMs: _sd, resourceCounts: _rc, intakeIssues: _ii, ...trimmed } = parsed;
      payload = Local3dLastFailureRecordSchema.parse(trimmed);
      buf = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
      if (buf.byteLength > LOCAL_3D_LAST_FAILURE_MAX_BYTES) return false;
    }

    return await writePrivateFailure(userDataDir, LOCAL_3D_LAST_FAILURE_FILENAME, buf);
  } catch {
    return false;
  }
}

async function writePrivateFailure(userDataDir: string, filename: string, buf: Buffer): Promise<boolean> {
  let tmpPath: string | null = null;
  try {
    const dirRequested = path.resolve(userDataDir);
    await assertNoSymlinkPath(dirRequested, { leaf: "directory", allowMissing: true });
    await mkdir(dirRequested, { recursive: true, mode: 0o700 });
    const realDir = await realpath(dirRequested);
    await assertNoSymlinkPath(realDir, { leaf: "directory" });
    const resolvedTarget = path.join(realDir, filename);
    await assertNoSymlinkPath(resolvedTarget, { leaf: "file", allowMissing: true });

    try {
      const existing = await lstat(resolvedTarget);
      if (existing.isSymbolicLink() || !existing.isFile()) return false;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }

    const dirIdentity = await lstat(realDir, { bigint: true });
    tmpPath = path.join(realDir, `.${filename}-${randomUUID()}.tmp`);
    const fh = await open(tmpPath, "wx", 0o600);
    try {
      if (process.platform !== "win32") {
        await fh.chmod(0o600);
      }
      await fh.writeFile(buf);
      await fh.sync();
    } finally {
      await fh.close();
    }

    await assertNoSymlinkPath(realDir, { leaf: "directory" });
    await assertNoSymlinkPath(resolvedTarget, { leaf: "file", allowMissing: true });
    const currentDir = await lstat(realDir, { bigint: true });
    if (!currentDir.isDirectory() || currentDir.dev !== dirIdentity.dev || currentDir.ino !== dirIdentity.ino) {
      await rm(tmpPath, { force: true }).catch(() => {});
      return false;
    }
    await renameWithWindowsRetry(tmpPath, resolvedTarget);
    tmpPath = null;
    return true;
  } catch {
    if (tmpPath) {
      await rm(tmpPath, { force: true }).catch(() => {});
    }
    return false;
  }
}

/**
 * Reads `<userDataDir>/local-3d-last-failure.json` strictly fail-closed:
 * rejects symlinks, non-regular files, > 4 KiB payloads, invalid schema fields, or records older than 7 days.
 */
export async function readValidLocal3dLastFailure(
  userDataDir: string,
  now = new Date(),
): Promise<Local3dLastFailureRecord | null> {
  try {
    const dirRequested = path.resolve(userDataDir);
    await assertNoSymlinkPath(dirRequested, { leaf: "directory" });
    const realDir = await realpath(dirRequested);
    await assertNoSymlinkPath(realDir, { leaf: "directory" });
    const targetPath = path.join(realDir, LOCAL_3D_LAST_FAILURE_FILENAME);
    const st = await lstat(targetPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > LOCAL_3D_LAST_FAILURE_MAX_BYTES) {
      return null;
    }
    const raw = await readRegularFileBounded(targetPath, LOCAL_3D_LAST_FAILURE_MAX_BYTES);
    const parsedJson: unknown = JSON.parse(raw.toString("utf8"));
    const parsed = Local3dLastFailureRecordSchema.safeParse(parsedJson);
    if (!parsed.success) return null;
    if (!isLocal3dLastFailureFresh(parsed.data, now)) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

export const CLOUD_PUBLISH_LAST_FAILURE_FILENAME = "cloud-publish-last-failure.json";
const CLOUD_FAILURE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CLOUD_FAILURE_MAX_BYTES = 4096;

type CloudFailureRecord = Omit<PublishFailure, "retryable"> & {
  readonly recordedAt: string;
  readonly appVersion: string;
  readonly revision?: number;
  readonly digestPrefix?: string;
};

function validCloudFailure(value: unknown, now = new Date()): value is CloudFailureRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { recordedAt, appVersion, revision, digestPrefix, ...failure } = value as Record<string, unknown>;
  if (typeof recordedAt !== "string" || !Number.isFinite(Date.parse(recordedAt)) ||
      new Date(recordedAt).toISOString() !== recordedAt) return false;
  const age = now.getTime() - Date.parse(recordedAt);
  return age >= -5 * 60_000 && age < CLOUD_FAILURE_TTL_MS &&
    Local3dStrictVersionSchema.safeParse(appVersion).success &&
    (revision === undefined || (isPublishCount(revision) && revision > 0)) &&
    (digestPrefix === undefined || (typeof digestPrefix === "string" && /^[a-f0-9]{12}$/.test(digestPrefix))) &&
    !("retryable" in failure) && isPublishFailure(failure);
}

export async function writeCloudPublishLastFailureAtomic(
  userDataDir: string, failure: PublishFailure,
  context: { appVersion?: string; revision?: number; digest?: string },
): Promise<boolean> {
  try {
    if (!isPublishFailure(failure)) return false;
    const { retryable: _retryable, ...fields } = failure;
    const record = {
      ...fields, recordedAt: new Date().toISOString(), appVersion: normalizeStrictVersion(context.appVersion),
      ...(context.revision ? { revision: context.revision } : {}),
      ...(context.digest && /^[a-f0-9]{64}$/i.test(context.digest)
        ? { digestPrefix: context.digest.slice(0, 12).toLowerCase() } : {}),
    };
    if (!validCloudFailure(record)) return false;
    const buf = Buffer.from(JSON.stringify(record, null, 2) + "\n");
    if (buf.length > CLOUD_FAILURE_MAX_BYTES) return false;
    return await writePrivateFailure(userDataDir, CLOUD_PUBLISH_LAST_FAILURE_FILENAME, buf);
  } catch {
    return false;
  }
}

export async function readValidCloudPublishLastFailure(
  userDataDir: string, now = new Date(),
): Promise<CloudFailureRecord | null> {
  try {
    const dir = path.resolve(userDataDir);
    await assertNoSymlinkPath(dir, { leaf: "directory" });
    const target = path.join(await realpath(dir), CLOUD_PUBLISH_LAST_FAILURE_FILENAME);
    await assertNoSymlinkPath(target, { leaf: "file" });
    const stat = await lstat(target);
    if (!stat.isFile() || stat.size > CLOUD_FAILURE_MAX_BYTES) return null;
    const raw = await readRegularFileBounded(target, CLOUD_FAILURE_MAX_BYTES);
    const record: unknown = JSON.parse(raw.toString("utf8"));
    return validCloudFailure(record, now) ? record : null;
  } catch {
    return null;
  }
}

export function processProjectCoverPng(pngDataUrl: string): {
  pngBuffer: Buffer;
  width: number;
  height: number;
  coverDataUrl: string;
} {
  const m = /^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/i.exec(pngDataUrl.trim());
  if (!m) {
    throw new Error("封面必须是有效的 PNG Data URL");
  }
  const raw = Buffer.from(m[1]!, "base64");
  if (raw.byteLength === 0 || raw.byteLength > MAX_COVER_PNG_INPUT_BYTES) {
    throw new Error("封面图片体积超出限制");
  }
  const decoded = decodePngRgba(raw);

  for (const side of [480, 384, 320, 240, 192]) {
    const ratio = Math.min(1, side / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * ratio));
    const height = Math.max(1, Math.round(decoded.height * ratio));
    const pngBuffer = ratio === 1 && raw.byteLength <= MAX_COVER_PNG_OUTPUT_BYTES
      ? raw
      : encodePngRgba(ratio === 1 ? decoded : resizeRgba(decoded, width, height, "bilinear"));
    if (pngBuffer.byteLength <= MAX_COVER_PNG_OUTPUT_BYTES) {
      return { pngBuffer, width, height, coverDataUrl: `data:image/png;base64,${pngBuffer.toString("base64")}` };
    }
  }
  throw new Error("无法将封面压缩到 190 KiB 以内");
}

export async function writeProjectCoverAtomic(projectDir: string, pngBuffer: Buffer): Promise<string> {
  return writeProjectCoverFile(projectDir, ".png", pngBuffer);
}

export function verifyAndDecodeStageClipWebm(bytesBase64: string): Buffer {
  const clean = bytesBase64.replace(/\s+/g, "");
  if (!clean) throw new Error("录屏内容为空");
  const estimatedBytes = Math.floor((clean.length * 3) / 4);
  if (estimatedBytes > MAX_STAGE_CLIP_BYTES) {
    throw new Error("录屏体积超过 40 MiB 上限");
  }
  const buf = Buffer.from(clean, "base64");
  if (buf.byteLength < 16 || buf.byteLength > MAX_STAGE_CLIP_BYTES) {
    throw new Error("录屏文件体积不合法");
  }
  // WebM / Matroska EBML header magic bytes: 1A 45 DF A3
  if (buf[0] !== 0x1a || buf[1] !== 0x45 || buf[2] !== 0xdf || buf[3] !== 0xa3) {
    throw new Error("录屏数据不是有效的 WebM 视频流");
  }
  return buf;
}

export async function writeFileAtomicBytes(
  targetPath: string,
  data: Buffer,
  opts?: { driveHelperPath?: string; syncParentDir?: boolean },
): Promise<string> {
  const requested = await assertLocalNonNetworkRootAsync(
    targetPath,
    opts?.driveHelperPath ? { driveHelperPath: opts.driveHelperPath } : undefined,
  );
  await assertNoSymlinkPath(requested, { leaf: "file", allowMissing: true });
  await mkdir(path.dirname(requested), { recursive: true });
  const realDir = await realpath(path.dirname(requested));
  const resolved = path.join(realDir, path.basename(requested));
  await assertNoSymlinkPath(realDir, { leaf: "directory" });
  await assertNoSymlinkPath(resolved, { leaf: "file", allowMissing: true });
  const dirIdentity = await lstat(realDir, { bigint: true });
  const tmpPath = path.join(realDir, `.pm-out-${randomUUID()}.tmp`);
  try {
    const fh = await open(tmpPath, "wx");
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await assertNoSymlinkPath(realDir, { leaf: "directory" });
    await assertNoSymlinkPath(resolved, { leaf: "file", allowMissing: true });
    const currentDir = await lstat(realDir, { bigint: true });
    if (!currentDir.isDirectory() || currentDir.dev !== dirIdentity.dev || currentDir.ino !== dirIdentity.ino) {
      throw new Error("Output directory changed while writing file");
    }
    await renameWithWindowsRetry(tmpPath, resolved);
    if (opts?.syncParentDir && process.platform !== "win32") {
      const directory = await open(realDir, "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return resolved;
}

interface CliDiagnosticStatus {
  found: boolean;
  compatible: boolean;
  signedIn: boolean;
  version: string | null;
}

export interface DiagnosticsBundleInput {
  appVersion: string;
  isPackaged: boolean;
  electronVersion: string;
  chromiumVersion: string;
  encryptionAvailable: boolean;
  activeEngine: string;
  configuredProviderIds: string[];
  customProviderCount: number;
  imageDefaultConfigured: boolean;
  speechDefaultConfigured: boolean;
  codexStatus: CliDiagnosticStatus | null;
  claudeStatus: CliDiagnosticStatus | null;
  antigravityStatus?: CliDiagnosticStatus | null;
  godotStatus: {
    available: boolean;
    found: boolean;
    version: string | null;
    webTemplatesInstalled: boolean;
    problem: string | null;
  } | null;
  activeProject: {
    engineId: string;
    previewRev: number | null;
    revisionCount: number;
    needsRepair: boolean;
  } | null;
  cloudPublishLastFailure?: CloudFailureRecord | null;
  local3dLastFailure?: Local3dLastFailureRecord | null;
  knownSecrets?: readonly string[];
}

export type DiagnosticsRedactionFailure = "secure_storage" | "credential_list" | "provider_secret" | "cloud_token";

export function buildRedactionIncompleteDiagnosticsZip(failures: readonly DiagnosticsRedactionFailure[]) {
  const payload = {
    formatVersion: 1,
    redaction: {
      complete: false,
      degraded: true,
      unavailableSources: [...new Set(failures)],
      failedCredentialCount: failures.length,
      notice: "Secure storage could not be fully read. Runtime, engine, and project diagnostics were omitted.",
    },
  };
  return packDiagnosticsZip(payload, [
    "VoxaGame Diagnostics Bundle",
    "WARNING: REDACTION INCOMPLETE",
    payload.redaction.notice,
    "",
  ].join("\n"));
}

const VERSION = /^\d{1,6}(?:\.\d{1,6}){2,3}(?:-(?:alpha|beta|rc|dev|preview|nightly)(?:[.-]?\d{1,6})?)?$/i;
const GODOT_VERSION = /^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?\.(?:stable|(?:dev|alpha|beta|rc)\d{1,3})\.official(?:\.[a-f0-9]{7,12})?$/i;
const GODOT_PROBLEMS = new Set(["old", "mono", "custom", "unknown"]);
const GAME_ENGINES = new Set(["phaser-2d", "three-3d", "godot-4"]);

export function buildRedactedDiagnosticsZip(input: DiagnosticsBundleInput): {
  zipBuffer: Buffer;
  fileCount: number;
} {
  const secrets = (input.knownSecrets ?? []).flatMap((secret) => [secret, secret.trim()]).filter(Boolean);
  const safeString = (value: string): string | null =>
    secrets.some((secret) => value.includes(secret)) ? null : value;
  const version = (value: string | null, pattern = VERSION): string | null =>
    typeof value === "string" && pattern.test(value.trim()) ? safeString(value.trim()) : null;
  const cliStatus = (status: CliDiagnosticStatus | null) => status ? {
    found: status.found === true,
    compatible: status.compatible === true,
    signedIn: status.signedIn === true,
    available: status.found === true && status.compatible === true && status.signedIn === true,
    version: version(status.version),
  } : null;
  const godot = input.godotStatus;
  const project = input.activeProject;
  const activeEngine = AiEngineModeSchema.safeParse(input.activeEngine);

  const payload = {
    formatVersion: 1,
    generatedAt: safeString(new Date().toISOString()),
    app: {
      name: safeString("VoxaGame"),
      version: version(input.appVersion),
      isPackaged: input.isPackaged,
    },
    system: {
      platform: safeString(process.platform),
      arch: safeString(process.arch),
      release: version(os.release()),
      cpuCount: os.cpus().length,
      totalMemoryGb: Math.round(os.totalmem() / 1024 ** 3),
    },
    runtime: {
      node: version(process.versions.node),
      electron: version(input.electronVersion),
      chromium: version(input.chromiumVersion),
      uptimeSeconds: Math.round(process.uptime()),
      encryptionAvailable: input.encryptionAvailable,
    },
    ai: {
      activeEngine: activeEngine.success ? safeString(activeEngine.data) : null,
      configuredProviderIds: [...new Set(input.configuredProviderIds)].sort()
        .filter((id) => BUILTIN_PROVIDER_IDS.has(id) && safeString(id) !== null),
      customProviderCount: input.customProviderCount,
      mediaRouting: {
        imageDefaultConfigured: input.imageDefaultConfigured,
        speechDefaultConfigured: input.speechDefaultConfigured,
      },
      codex: cliStatus(input.codexStatus),
      claudeCode: cliStatus(input.claudeStatus),
      antigravity: cliStatus(input.antigravityStatus ?? null),
    },
    engines: {
      godot: godot ? {
        available: godot.available === true,
        found: godot.found === true,
        version: version(godot.version, GODOT_VERSION),
        webTemplatesInstalled: godot.webTemplatesInstalled === true,
        problem: godot.problem && GODOT_PROBLEMS.has(godot.problem) ? safeString(godot.problem) : null,
      } : null,
    },
    activeProject: project ? {
      engineId: GAME_ENGINES.has(project.engineId) ? safeString(project.engineId) : null,
      previewRev: project.previewRev,
      revisionCount: project.revisionCount,
      needsRepair: project.needsRepair,
    } : null,
  };

  const extraEntries: Array<{ path: string; data: Buffer }> = [];
  if (validCloudFailure(input.cloudPublishLastFailure)) {
    const serialized = JSON.stringify(input.cloudPublishLastFailure, null, 2) + "\n";
    if (Buffer.byteLength(serialized) <= CLOUD_FAILURE_MAX_BYTES && safeString(serialized) !== null) {
      extraEntries.push({ path: CLOUD_PUBLISH_LAST_FAILURE_FILENAME, data: Buffer.from(serialized) });
    }
  }
  if (input.local3dLastFailure) {
    const parsedFailure = Local3dLastFailureRecordSchema.safeParse(input.local3dLastFailure);
    if (parsedFailure.success && isLocal3dLastFailureFresh(parsedFailure.data)) {
      const serialized = `${JSON.stringify(parsedFailure.data, null, 2)}\n`;
      if (
        Buffer.byteLength(serialized, "utf8") <= LOCAL_3D_LAST_FAILURE_MAX_BYTES &&
        safeString(serialized) !== null
      ) {
        extraEntries.push({
          path: LOCAL_3D_LAST_FAILURE_FILENAME,
          data: Buffer.from(serialized, "utf8"),
        });
      }
    }
  }

  const readme = [
    "VoxaGame Redacted Diagnostics Bundle",
    "====================================",
    "This archive contains non-sensitive runtime, engine, and capability metadata for troubleshooting.",
    "It intentionally EXCLUDES:",
    "- API keys, Keychain/DPAPI secrets, and CLI login tokens",
    "- Project source code, assets, and absolute local filesystem paths",
    "- AI chat prompts, transcripts, and custom instructions",
    "",
  ].join("\n");
  return packDiagnosticsZip(payload, readme, extraEntries);
}

function packDiagnosticsZip(
  payload: object,
  readme: string,
  extraEntries: ReadonlyArray<{ path: string; data: Buffer }> = [],
) {
  const diagJson = `${JSON.stringify(payload, null, 2)}\n`;
  const entries = [
    { path: "diagnostics.json", data: Buffer.from(diagJson, "utf8") },
    { path: "README.txt", data: Buffer.from(readme, "utf8") },
    ...extraEntries,
  ];
  return {
    zipBuffer: buildDeterministicZip(entries),
    fileCount: entries.length,
  };
}
