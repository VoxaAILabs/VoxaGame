import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { inflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import type { Local3dProgress } from "@pressmake/protocol";
import {
  LOCAL_3D_LAST_FAILURE_FILENAME,
  LOCAL_3D_LAST_FAILURE_MAX_BYTES,
  LOCAL_3D_LAST_FAILURE_TTL_MS,
  buildLocal3dLastFailureRecord,
  buildRedactedDiagnosticsZip,
  readValidLocal3dLastFailure,
  writeLocal3dLastFailureAtomic,
} from "./diagnostics.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function extractZipFileNamesAndContent(zip: Buffer): Map<string, Buffer> {
  const entries = new Map<string, Buffer>();
  let offset = 0;
  while (offset + 30 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
    const method = zip.readUInt16LE(offset + 8);
    const compSize = zip.readUInt32LE(offset + 18);
    const nameLen = zip.readUInt16LE(offset + 26);
    const extraLen = zip.readUInt16LE(offset + 28);
    const name = zip.subarray(offset + 30, offset + 30 + nameLen).toString("utf8");
    const dataStart = offset + 30 + nameLen + extraLen;
    const raw = zip.subarray(dataStart, dataStart + compSize);
    entries.set(name, method === 8 ? inflateRawSync(raw) : raw);
    offset = dataStart + compSize;
  }
  return entries;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await chmod(dir, 0o700).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("local-3d last-failure persistence & diagnostics ZIP inclusion", () => {
  const sampleProgress: Local3dProgress = {
    projectId: "proj-1",
    sessionId: "sess-1",
    jobId: "11111111-1111-4111-8111-111111111111",
    candidateId: "22222222-2222-4222-8222-222222222222",
    sequence: 5,
    stage: "failed",
    errorCode: "SANDBOX_REJECTED",
    failureDetail: {
      diagnosticId: "l3d_abcdef12",
      stage: "blender_exec",
      reasonCode: "SANDBOX_VIOLATION",
      ruleId: "ast_forbidden_import",
      blockedModule: "bpy_extras.io_utils",
      receiptStatus: "sandbox_rejected",
      exceptionType: "PermissionError",
      lineNumber: 3,
      exitCode: 1,
      attempt: 1,
      category: "vehicle",
      blenderVersion: "5.3.0",
      elapsedMs: 361,
      remainingBudgetMs: 899639,
      stageDurationsMs: { capability: 25, model_generation: 200, blender_exec: 136 },
      resourceCounts: { modelCalls: 1, repairRounds: 0, outputFiles: 0, totalBytes: 0 },
      intakeIssues: ["missing-independent-wheels"],
    },
  };

  it("persists the repair cause and final provider failure without inventing a job budget", async () => {
    const dir = await makeTempDir("pm-l3d-repair-");
    const detail = {
      stage: "model_generation", reasonCode: "LOCAL_3D_MODEL_FAILED", modelSubreason: "stream_disconnected",
      repairCause: { stage: "blender_exec", reasonCode: "BLENDER_EXIT_NONZERO", exceptionType: "AttributeError",
        ruleId: "deprecated_use_auto_smooth", lineNumber: 4 },
      attempt: 2, resourceCounts: { modelCalls: 2, repairRounds: 1 },
    } as const;
    const record = buildLocal3dLastFailureRecord({ ...sampleProgress, errorCode: detail.reasonCode, failureDetail: detail });
    expect(await writeLocal3dLastFailureAtomic(dir, record)).toBe(true);
    const saved = await readValidLocal3dLastFailure(dir);
    expect(saved).toMatchObject(detail);
    expect(saved).not.toHaveProperty("remainingBudgetMs");
    expect(saved).not.toHaveProperty("timeoutMs");
  });

  it("stores only typed model evidence with the same reference, 0600 permissions and 4 KiB bound", async () => {
    const dir = await makeTempDir("pm-l3d-model-");
    const model = { modelSubreason: "stream_disconnected", modelProvider: "codex-cli", modelId: "gpt-6.3-astra",
      reasoningEffort: "xhigh", httpStatus: 502, timedOut: false, timeoutMs: 900000, outputBytes: 0,
      exitCode: 134, signalName: "SIGABRT" } as const;
    const detail = { ...model, diagnosticId: "l3d_1234abcd", stage: "model_generation",
      reasonCode: "LOCAL_3D_MODEL_FAILED", prompt: "private", script: "model.py", stderrTail: "/Users/private" } as const;
    const record = buildLocal3dLastFailureRecord({ ...sampleProgress, errorCode: detail.reasonCode, failureDetail: detail });
    expect(record).toMatchObject({ ...model, diagnosticId: detail.diagnosticId, stage: detail.stage, errorCode: detail.reasonCode });
    expect(await writeLocal3dLastFailureAtomic(dir, record)).toBe(true);
    const file = path.join(dir, LOCAL_3D_LAST_FAILURE_FILENAME);
    const info = await lstat(file);
    expect(info.size).toBeLessThanOrEqual(4096);
    if (process.platform !== "win32") expect(info.mode & 0o777).toBe(0o600);
    expect(await readFile(file, "utf8")).not.toMatch(/private|prompt|stderr|script|model\.py|\/Users/);
    expect(await readValidLocal3dLastFailure(dir)).toEqual(record);
  });

  it("writes 0600 atomic <=4KiB whitelisted JSON and includes it in diagnostics ZIP only when valid and non-expired", async () => {
    const userDataDir = await makeTempDir("pm-l3d-diag-");
    const now = new Date();
    const record = buildLocal3dLastFailureRecord(sampleProgress, { appVersion: "0.2.0", now });
    expect(await writeLocal3dLastFailureAtomic(userDataDir, record)).toBe(true);

    const filePath = path.join(userDataDir, LOCAL_3D_LAST_FAILURE_FILENAME);
    const st = await lstat(filePath);
    expect(st.isFile()).toBe(true);
    expect(st.size).toBeLessThanOrEqual(LOCAL_3D_LAST_FAILURE_MAX_BYTES);
    if (process.platform !== "win32") {
      expect(st.mode & 0o777).toBe(0o600);
    }

    const rawText = await readFile(filePath, "utf8");
    expect(rawText).not.toMatch(/prompt|script|stdout|stderr|\/Users\/|Traceback/i);

    const loaded = await readValidLocal3dLastFailure(userDataDir, now);
    expect(loaded).toEqual(record);

    // Expired after 7 days -> readValidLocal3dLastFailure returns null
    const after7Days = new Date(now.getTime() + LOCAL_3D_LAST_FAILURE_TTL_MS + 1000);
    expect(await readValidLocal3dLastFailure(userDataDir, after7Days)).toBeNull();

    // Diagnostics ZIP includes local-3d-last-failure.json when fresh
    const baseBundleInput = {
      appVersion: "0.2.0",
      isPackaged: true,
      electronVersion: "45.5.0",
      chromiumVersion: "136.0.0.0",
      encryptionAvailable: true,
      activeEngine: "codex-cli",
      configuredProviderIds: ["openai"],
      customProviderCount: 0,
      imageDefaultConfigured: false,
      speechDefaultConfigured: false,
      codexStatus: null,
      claudeStatus: null,
      godotStatus: null,
      activeProject: null,
    };
    const zipWithFailure = buildRedactedDiagnosticsZip({
      ...baseBundleInput,
      local3dLastFailure: loaded,
    });
    expect(zipWithFailure.fileCount).toBe(3);
    const entries = extractZipFileNamesAndContent(zipWithFailure.zipBuffer);
    expect(entries.has(LOCAL_3D_LAST_FAILURE_FILENAME)).toBe(true);
    expect(JSON.parse(entries.get(LOCAL_3D_LAST_FAILURE_FILENAME)!.toString("utf8"))).toEqual(record);

    // Diagnostics ZIP omits expired record
    const expiredRecord = buildLocal3dLastFailureRecord(sampleProgress, {
      appVersion: "0.2.0",
      now: new Date(Date.now() - LOCAL_3D_LAST_FAILURE_TTL_MS - 60_000),
    });
    const zipExpired = buildRedactedDiagnosticsZip({
      ...baseBundleInput,
      local3dLastFailure: expiredRecord,
    });
    expect(zipExpired.fileCount).toBe(2);
    expect(extractZipFileNamesAndContent(zipExpired.zipBuffer).has(LOCAL_3D_LAST_FAILURE_FILENAME)).toBe(false);
  });

  it("defends against symlinks, oversized/invalid schema files, and unwritable directories without throwing", async () => {
    const userDataDir = await makeTempDir("pm-l3d-sec-");
    const outsideFile = path.join(userDataDir, "secret-target.txt");
    await writeFile(outsideFile, "secret-content", "utf8");
    const targetPath = path.join(userDataDir, LOCAL_3D_LAST_FAILURE_FILENAME);
    await symlink(outsideFile, targetPath);

    const record = buildLocal3dLastFailureRecord(sampleProgress, { appVersion: "0.2.0" });
    expect(await writeLocal3dLastFailureAtomic(userDataDir, record)).toBe(false);
    expect(await readFile(outsideFile, "utf8")).toBe("secret-content");
    expect(await readValidLocal3dLastFailure(userDataDir)).toBeNull();

    // Non-whitelisted extra field on disk -> rejected on read
    await rm(targetPath, { force: true });
    await writeFile(targetPath, JSON.stringify({ ...record, prompt: "secret user prompt" }), "utf8");
    expect(await readValidLocal3dLastFailure(userDataDir)).toBeNull();

    // Unsafe path-like blockedModule on disk -> rejected fail-closed by schema
    await writeFile(targetPath, JSON.stringify({ ...record, blockedModule: "/Users/secret/mod.py" }), "utf8");
    expect(await readValidLocal3dLastFailure(userDataDir)).toBeNull();

    // Oversized file > 4096 bytes -> rejected on read
    await writeFile(targetPath, JSON.stringify(record) + " ".repeat(5000), "utf8");
    expect(await readValidLocal3dLastFailure(userDataDir)).toBeNull();

    // Unwritable directory -> writeLocal3dLastFailureAtomic returns false without throwing
    if (process.platform !== "win32") {
      const roDir = await makeTempDir("pm-l3d-ro-");
      await chmod(roDir, 0o500);
      await expect(writeLocal3dLastFailureAtomic(roDir, record)).resolves.toBe(false);
      await chmod(roDir, 0o700);
    }

    // Target is a directory -> returns false without throwing
    const dirTargetRoot = await makeTempDir("pm-l3d-dir-");
    await mkdir(path.join(dirTargetRoot, LOCAL_3D_LAST_FAILURE_FILENAME));
    await expect(writeLocal3dLastFailureAtomic(dirTargetRoot, record)).resolves.toBe(false);
  });
});
