import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  BLENDER_RUNNER_OPTIMIZER_VERSION,
  assertNoSymlinkPath,
  checkBlenderPythonScriptSafety,
  mediaPermissionDigest,
  prepareBlenderSource,
  readRegularFileBounded,
  resolveWorkspacePath,
  type BlenderSourceOptions,
} from "@pressmake/core";
import {
  ActiveAssetJobSnapshotSchema,
  ActiveAssetJobStatusSchema,
  AssetProductionTrackSchema,
  AssetStageReceiptSchema,
  DEFAULT_BLENDER_WALL_CLOCK_SEC,
  MAX_BLENDER_OUTPUT_BYTES,
  BlenderAssetJobOrderSchema,
  BlenderAssetJobReceiptSchema,
  CompiledEnvironmentAssetReceiptSchema,
  EnvironmentAssetOrderSchema,
  EnvironmentSlotManifestEntrySchema,
  assertSafeRelativePosixPath,
  canRunBlenderJobMode,
  canonicalJson,
  mediaBlocked,
  type CreatorMediaPolicy,
  truncateCreationDiagnostic,
  computeBlenderJobKeyPayload,
  isValidSha256Hex,
  type ActiveAssetJobSnapshot,
  type ActiveAssetJobStatus,
  type AssetProductionTrack,
  type BlenderAssetExecutor,
  type BlenderAssetJobOrder,
  type BlenderAssetJobReceipt,
  type BlenderCapabilityReport,
  type CompiledEnvironmentAssetReceipt,
  type EnvironmentAssetOrder,
  type EnvironmentLodTier,
  type EnvironmentSlotManifestEntry,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";

export const ASSET_PRODUCTION_JOBS_REL_PATH = ".pressmake/asset-production-jobs.json";
export const DEFAULT_BLENDER_JOBS_OUTPUT_ROOT = "assets/blender/jobs";
export const DEFAULT_ENV_JOBS_OUTPUT_ROOT = "assets/env/jobs";
export const DEFAULT_ASSET_JOB_CONCURRENCY = 2;
export const MAX_ASSET_JOB_CONCURRENCY = 4;
export const DEFAULT_ASSET_JOB_WALL_CLOCK_MS = 600_000;
export const DEFAULT_ASSET_OPTIMIZER_VERSION = BLENDER_RUNNER_OPTIMIZER_VERSION;

const SAFE_SLOT_ID_SEGMENT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;
const SAFE_JOB_KEY_SEGMENT_RE = /^[a-fA-F0-9]{16,64}$/;

export interface EnvironmentAssetCompiler {
  readonly compilerVersion: string;
  compileEnvironmentAsset(
    order: EnvironmentAssetOrder,
    ctx: {
      readonly workspaceDir: string;
      readonly outputRelDir: string;
      readonly lodTiers?: EnvironmentLodTier[];
      readonly signal?: AbortSignal;
      readonly onProgress?: (stage: string, detail: string) => void;
    },
  ): Promise<CompiledEnvironmentAssetReceipt>;
}

export interface SlotAdoptionContext {
  readonly jobId: string;
  readonly jobKey: string;
  readonly slotId: string;
  readonly track: AssetProductionTrack;
  readonly outputRelDir: string;
  readonly artifactDigestHex: string;
  readonly expectedCasVersion: number;
  readonly workerEpoch: number;
  readonly entries: readonly EnvironmentSlotManifestEntry[];
  readonly blenderReceipt?: BlenderAssetJobReceipt;
  readonly environmentReceipt?: CompiledEnvironmentAssetReceipt;
}

export interface SlotAdoptionResult {
  readonly adopted: boolean;
  readonly nextCasVersion?: number;
  readonly rollbackToken?: string;
  readonly reason?: string;
}

export interface SlotRevertParams {
  readonly slotId: string;
  readonly rollbackToken: string;
  readonly jobKey?: string;
  readonly primaryEntry?: EnvironmentSlotManifestEntry;
  readonly expectedCasVersion: number;
  readonly workerEpoch: number;
}

export interface SlotRevertResult {
  readonly reverted: boolean;
  readonly nextCasVersion?: number;
  readonly reason?: string;
}

export interface SlotAdoptionHandler {
  adoptSlot(ctx: SlotAdoptionContext): Promise<SlotAdoptionResult>;
  revertSlot?(params: SlotRevertParams): Promise<SlotRevertResult>;
}

export interface EnvironmentAssetJobSpec {
  readonly track: "zero-blender";
  readonly jobId: string;
  readonly label?: string;
  readonly order: EnvironmentAssetOrder;
  readonly lodTiers?: EnvironmentLodTier[];
  readonly wallClockLimitMs?: number;
}

export interface BlenderAssetJobSpec extends BlenderSourceOptions {
  readonly track: "blender-managed";
  readonly jobId: string;
  readonly label?: string;
  readonly order: BlenderAssetJobOrder;
  readonly platform?: string;
  readonly optimizerVersion?: string;
  readonly wallClockLimitMs?: number;
}

export type AssetProductionJobSpec = EnvironmentAssetJobSpec | BlenderAssetJobSpec;

const PersistedAssetJobRecordSchema = z
  .object({
    jobKey: z.string().refine(isValidSha256Hex, "Expected SHA-256 jobKey"),
    jobId: z.string().trim().min(1).max(120),
    slotId: z.string().trim().min(1).max(120),
    track: AssetProductionTrackSchema,
    label: z.string().trim().min(1).max(200),
    status: ActiveAssetJobStatusSchema,
    outputRelDir: z.string().trim().min(1).max(400),
    artifactDigestHex: z.string().refine(isValidSha256Hex, "Invalid SHA-256 hex").optional(),
    entries: z.array(EnvironmentSlotManifestEntrySchema).max(64).default([]),
    blenderReceipt: BlenderAssetJobReceiptSchema.optional(),
    sourcePath: z.string().optional(),
    sourceInputs: z.record(z.string()).optional(),
    rawHashes: z.record(z.string().refine(isValidSha256Hex)).optional(),
    leaseDigest: z.string().refine(isValidSha256Hex).optional(),
    adoptedParams: z.record(z.unknown()).optional(),
    ignoredParams: z.array(z.string()).optional(),
    supportedParams: z.record(z.unknown()).optional(),
    baseline: z.object({ casVersion: z.number().int().nonnegative(), workerEpoch: z.number().int().positive() }).optional(),
    blenderJobReceipts: z.array(z.string().min(1).max(200)).default([]),
    assetReceipt: AssetStageReceiptSchema.optional(),
    environmentReceipt: CompiledEnvironmentAssetReceiptSchema.optional(),
    adopted: z.boolean().default(false),
    adoptedCasVersion: z.number().int().nonnegative().optional(),
    rollbackToken: z.string().trim().min(1).max(200).optional(),
    reusedFromCache: z.boolean().default(false),
    errorMessage: z.string().trim().min(1).max(1000).optional(),
    unmetRequirement: z.string().trim().min(1).max(500).optional(),
    updatedAtIso: z.string().datetime(),
  })
  .strict();

export type PersistedAssetJobRecord = z.infer<typeof PersistedAssetJobRecordSchema>;

const PersistedAssetProductionJobsFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    currentCasVersion: z.number().int().nonnegative().default(0),
    workerEpoch: z.number().int().positive().default(1),
    jobs: z.record(z.string(), PersistedAssetJobRecordSchema),
    latest: z.record(z.string()).optional(),
    unmetRequirements: z.array(z.string().trim().min(1).max(500)).default([]),
    updatedAtIso: z.string().datetime(),
  })
  .strict();

export type PersistedAssetProductionJobsFile = z.infer<typeof PersistedAssetProductionJobsFileSchema>;

export interface AssetProductionJobManagerOptions {
  readonly projectDir: string;
  /** Host ownership and policy for local production, independent of paid grants. */
  readonly readSlotLease?: (slotId: string) => {
    owner: string; baselineDigest: string; policy: CreatorMediaPolicy;
  } | null;
  readonly candidateDir?: string;
  readonly maxConcurrency?: number;
  readonly environmentCompiler?: EnvironmentAssetCompiler;
  readonly blenderExecutor?: BlenderAssetExecutor;
  readonly slotAdoptionHandler?: SlotAdoptionHandler;
  readonly initialCasVersion?: number;
  readonly workerEpoch?: number;
  readonly platform?: string;
  readonly optimizerVersion?: string;
  readonly onProgress?: (snapshot: ActiveAssetJobSnapshot) => void;
}

export interface RunAssetProductionBatchOptions {
  readonly signal?: AbortSignal;
  readonly expectedCasVersion?: number;
  readonly workerEpoch?: number;
  readonly adoptOnComplete?: boolean;
  readonly verifySandbox?: boolean;
}

export interface AssetProductionBatchResult {
  readonly records: readonly PersistedAssetJobRecord[];
  readonly activeAssetJobs: readonly ActiveAssetJobSnapshot[];
  readonly unmetRequirements: readonly string[];
  readonly adoptedSlots: readonly string[];
  readonly blenderJobReceipts: readonly string[];
  readonly currentCasVersion: number;
  readonly reusedCacheCount: number;
  readonly completedCount: number;
  readonly failedCount: number;
  readonly cancelledCount: number;
}

export interface AdoptCompletedAssetJobOptions {
  readonly expectedCasVersion?: number;
  readonly expectedArtifactDigestHex?: string;
  readonly workerEpoch?: number;
}

function freezeChange<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freezeChange(item);
    Object.freeze(value);
  }
  return value;
}

function clampConcurrency(raw: number | undefined): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_ASSET_JOB_CONCURRENCY;
  }
  return Math.max(1, Math.min(MAX_ASSET_JOB_CONCURRENCY, Math.floor(raw)));
}

function dedupeStrings(items: readonly (string | undefined | null)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function sanitizeSlotIdForDir(slotId: string): string {
  const trimmed = slotId.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) {
    throw new Error(`Invalid asset slotId "${slotId}": must be a safe single segment`);
  }
  if (!SAFE_SLOT_ID_SEGMENT_RE.test(trimmed)) {
    throw new Error(`Invalid asset slotId "${slotId}": contains unsupported path characters`);
  }
  if (trimmed === ".pressmake") {
    throw new Error(`Invalid asset slotId "${slotId}": reserved segment ".pressmake" is forbidden`);
  }
  return trimmed;
}

function assertNoReservedPressmakeSegment(relPosixPath: string): string {
  const normalized = assertSafeRelativePosixPath(relPosixPath);
  const segments = normalized.split("/");
  if (segments.some((seg) => seg === ".pressmake")) {
    throw new Error(
      `Invalid asset artifact path "${relPosixPath}": reserved directory/segment ".pressmake" is forbidden`,
    );
  }
  return normalized;
}

function assertPathWithinOutputRoot(relPosixPath: string, expectedOutputRelDir: string): string {
  const normalizedRoot = assertNoReservedPressmakeSegment(expectedOutputRelDir);
  const normalizedFile = assertNoReservedPressmakeSegment(relPosixPath);
  if (!normalizedFile.startsWith(`${normalizedRoot}/`)) {
    throw new Error(
      `Asset artifact path "${normalizedFile}" escapes assigned job output root "${normalizedRoot}"`,
    );
  }
  return normalizedFile;
}

function computeEntriesArtifactDigest(entries: readonly EnvironmentSlotManifestEntry[]): string {
  const normalized = [...entries]
    .map((entry) => ({
      slotId: entry.slotId,
      archetype: entry.archetype,
      lodTier: entry.lodTier,
      glbRelPath: entry.glbRelPath,
      glbSha256Hex: entry.glbSha256Hex,
      textureHashes: Object.fromEntries(
        Object.keys(entry.textureHashes)
          .sort()
          .map((key) => [key, entry.textureHashes[key]!]),
      ),
      triangleCount: entry.triangleCount,
      materialCount: entry.materialCount,
      colliderKind: entry.colliderKind,
    }))
    .sort((a, b) =>
      `${a.slotId}:${a.lodTier}:${a.glbRelPath}`.localeCompare(
        `${b.slotId}:${b.lodTier}:${b.glbRelPath}`,
      ),
    );
  return sha256Hex(canonicalJson(normalized));
}

function productionFields(spec: AssetProductionJobSpec, jobKey: string, entries: EnvironmentSlotManifestEntry[],
  outputSha256Hex: string, blenderReceipt?: BlenderAssetJobReceipt) {
  const { min, max } = (entries.find((entry) => entry.lodTier === "near-0-30m") ?? entries[0]!).boundsMeters;
  const order = spec.order;
  const script = spec.track === "blender-managed" ? spec.order : undefined;
  return {
    blenderJobReceipts: blenderReceipt ? [blenderReceipt.jobKey] : [],
    assetReceipt: AssetStageReceiptSchema.parse({
      slotId: order.slotId, jobKey, inputSha256Hex: sha256Hex(canonicalJson(order)), outputSha256Hex,
      inputAssetHashes: script?.inputAssetHashes ?? {}, scriptSourceSha256: script?.scriptSourceSha256,
      lodEntries: entries, stages: ["produced"],
      placeholderDimensionsMeters: spec.track === "zero-blender" ? spec.order.dimensionsMeters : {
        width: max[0] - min[0], height: max[1] - min[1], depth: max[2] - min[2],
      },
    }),
  };
}

function adoptedFields(record: PersistedAssetJobRecord, casVersion: number) {
  return {
    adopted: true, adoptedCasVersion: casVersion,
    ...(record.assetReceipt ? { assetReceipt: AssetStageReceiptSchema.parse({
      ...record.assetReceipt, stages: ["produced", "staged", "adopted"], adoptedCasVersion: casVersion,
    }) } : {}),
  };
}

function defaultJobLabel(spec: AssetProductionJobSpec): string {
  if (spec.label?.trim()) return spec.label.trim();
  if (spec.track === "blender-managed") {
    const recipe = spec.order.recipeId ?? spec.order.mode;
    return `${spec.order.slotId} (${recipe})`;
  }
  return `${spec.order.slotId} (${spec.order.archetype})`;
}

export function resolveAssetProductionJobsPath(projectDir: string): string {
  return path.join(projectDir, ASSET_PRODUCTION_JOBS_REL_PATH);
}

/**
 * Dual-track bounded-concurrency asset production scheduler for Wave 3D:
 * - Track A (`zero-blender`): offline environment asset compilation
 * - Track B (`blender-managed`): sandboxed Blender asset jobs via `BlenderAssetExecutor`
 * - Enforces exclusive per-slot output directories, single-writer CAS/epoch slot adoption with
 *   undoable rollback tokens, content-hash resumable caching in `.pressmake/asset-production-jobs.json`,
 *   and fail-safe degradation that preserves the active playable world on timeout/cancel/missing Blender.
 */
export class AssetProductionJobManager {
  readonly projectDir: string;
  readonly candidateDir: string;
  readonly maxConcurrency: number;
  private readonly environmentCompiler?: EnvironmentAssetCompiler;
  private readonly blenderExecutor?: BlenderAssetExecutor;
  private readonly slotAdoptionHandler?: SlotAdoptionHandler;
  private readonly platform: string;
  private readonly optimizerVersion: string;
  private readonly onProgress?: (snapshot: ActiveAssetJobSnapshot) => void;

  private readonly readSlotLease: AssetProductionJobManagerOptions["readSlotLease"];
  private readonly latest = new Map<string, string>();
  private readonly pendingOutputs = new Set<string>();
  private currentCasVersion: number;
  private workerEpoch: number;
  private readonly persistedByJobKey = new Map<string, PersistedAssetJobRecord>();
  private readonly liveSnapshotsByJobId = new Map<string, ActiveAssetJobSnapshot>();
  private readonly unmetRequirements = new Set<string>();
  private readonly slotExecutionTails = new Map<string, Promise<unknown>>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly batches = new Set<Promise<AssetProductionBatchResult>>();
  private readonly executions = new Set<Promise<unknown>>();
  private closed = false;
  private adoptionTail: Promise<unknown> = Promise.resolve();
  private persistTail: Promise<unknown> = Promise.resolve();

  constructor(options: AssetProductionJobManagerOptions) {
    this.projectDir = path.resolve(options.projectDir);
    this.readSlotLease = options.readSlotLease;
    this.candidateDir = path.resolve(options.candidateDir ?? path.join(this.projectDir, ".pressmake", "asset-jobs", "candidates"));
    if (this.candidateDir === this.projectDir) throw new Error("Asset staging requires an isolated candidate root");
    this.maxConcurrency = clampConcurrency(options.maxConcurrency);
    if (options.environmentCompiler) this.environmentCompiler = options.environmentCompiler;
    if (options.blenderExecutor) this.blenderExecutor = options.blenderExecutor;
    if (options.slotAdoptionHandler) this.slotAdoptionHandler = options.slotAdoptionHandler;
    this.currentCasVersion = Math.max(0, Math.floor(options.initialCasVersion ?? 0));
    this.workerEpoch = Math.max(1, Math.floor(options.workerEpoch ?? 1));
    this.platform = options.platform?.trim() || `${process.platform}-${process.arch}`;
    this.optimizerVersion = options.optimizerVersion?.trim() || DEFAULT_ASSET_OPTIMIZER_VERSION;
    if (options.onProgress) this.onProgress = options.onProgress;
  }

  static async open(options: AssetProductionJobManagerOptions): Promise<AssetProductionJobManager> {
    const manager = new AssetProductionJobManager(options);
    await manager.loadPersistedState();
    return manager;
  }

  async loadPersistedState(): Promise<void> {
    const filePath = resolveAssetProductionJobsPath(this.projectDir);
    try {
      await assertNoSymlinkPath(filePath, { leaf: "file" });
      const raw = await readFile(filePath, "utf8");
      const parsed = PersistedAssetProductionJobsFileSchema.parse(JSON.parse(raw));
      this.persistedByJobKey.clear();
      this.latest.clear();
      for (const [slot, key] of Object.entries(parsed.latest ?? {})) this.latest.set(slot, key);
      for (const [key, record] of Object.entries(parsed.jobs)) {
        this.persistedByJobKey.set(key, record);
      }
      this.unmetRequirements.clear();
      for (const item of parsed.unmetRequirements) {
        this.unmetRequirements.add(item);
      }
      if (parsed.currentCasVersion > this.currentCasVersion) {
        this.currentCasVersion = parsed.currentCasVersion;
      }
      if (parsed.workerEpoch > this.workerEpoch) {
        this.workerEpoch = parsed.workerEpoch;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return;
      }
      throw err;
    }
  }

  async savePersistedState(): Promise<void> {
    return this.serializePersist(async () => {
      const filePath = resolveAssetProductionJobsPath(this.projectDir);
      await assertNoSymlinkPath(path.dirname(filePath), { leaf: "directory", allowMissing: true });
      await mkdir(path.dirname(filePath), { recursive: true });
      const jobsObj: Record<string, PersistedAssetJobRecord> = {};
      for (const key of [...this.persistedByJobKey.keys()].sort()) {
        jobsObj[key] = this.persistedByJobKey.get(key)!;
      }
      const payload = PersistedAssetProductionJobsFileSchema.parse({
        schemaVersion: 1,
        currentCasVersion: this.currentCasVersion,
        workerEpoch: this.workerEpoch,
        jobs: jobsObj,
        latest: Object.fromEntries(this.latest),
        unmetRequirements: [...this.unmetRequirements],
        updatedAtIso: new Date().toISOString(),
      });
      const tmpPath = `${filePath}.tmp-${randomUUID()}`;
      try {
        await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
          encoding: "utf8",
          flag: "wx",
        });
        await rename(tmpPath, filePath);
      } catch (err) {
        await rm(tmpPath, { force: true }).catch(() => {});
        throw err;
      }
    });
  }

  getCurrentCasVersion(): number {
    return this.currentCasVersion;
  }

  setCurrentCasVersion(casVersion: number): void {
    if (casVersion !== this.currentCasVersion && this.activeControllers.size) this.cancelAll("Asset baseline changed");
    this.currentCasVersion = Math.max(0, Math.floor(casVersion));
  }

  getWorkerEpoch(): number {
    return this.workerEpoch;
  }

  getActiveAssetJobSnapshots(): ActiveAssetJobSnapshot[] {
    return [...this.liveSnapshotsByJobId.values()].map((snap) => ({ ...snap }));
  }

  getUnmetRequirements(): string[] {
    return [...this.unmetRequirements];
  }

  getPersistedRecords(): PersistedAssetJobRecord[] {
    return [...this.persistedByJobKey.values()].map((rec) => structuredClone(rec));
  }

  getBlenderJobReceiptKeys(): string[] {
    return dedupeStrings(
      [...this.persistedByJobKey.values()]
        .filter((rec) => rec.track === "blender-managed" && rec.blenderReceipt?.status === "completed" && rec.artifactDigestHex)
        .map((rec) => rec.blenderReceipt?.jobKey),
    );
  }

  getEnvironmentOrderReceipts(): string[] {
    return dedupeStrings(
      [...this.persistedByJobKey.values()]
        .filter((rec) => rec.track === "zero-blender" && rec.environmentReceipt)
        .map((rec) => rec.environmentReceipt?.orderId),
    );
  }

  cancelAll(reason = "Asset production cancelled by user"): void {
    for (const controller of this.activeControllers) {
      if (!controller.signal.aborted) {
        controller.abort(new Error(reason));
      }
    }
  }

  computeJobKey(
    spec: AssetProductionJobSpec,
    capability?: BlenderCapabilityReport | null,
  ): string {
    if (spec.track === "blender-managed") {
      const order = BlenderAssetJobOrderSchema.parse(spec.order);
      const payload = computeBlenderJobKeyPayload({
        order,
        platform: spec.platform?.trim() || this.platform,
        blenderVersion: capability?.version?.trim() || "blender-unavailable",
        optimizerVersion: spec.optimizerVersion?.trim() || this.optimizerVersion,
      });
      return sha256Hex(canonicalJson({
        payload, sandbox: capability?.sandboxMode ?? null, policy: capability?.sandboxPolicyHash ?? null,
        output: DEFAULT_BLENDER_JOBS_OUTPUT_ROOT, sourcePath: spec.scriptPath ?? null, inputs: spec.inputs ?? {},
      }));
    }
    const order = EnvironmentAssetOrderSchema.parse(spec.order);
    const { orderId: _volatileOrderId, ...stableOrder } = order;
    return sha256Hex(
      canonicalJson({
        keyVersion: 1,
        track: "zero-blender",
        compilerVersion: this.environmentCompiler?.compilerVersion ?? "zero-blender-v1",
        order: stableOrder,
        ...(spec.lodTiers ? { lodTiers: spec.lodTiers } : {}),
      }),
    );
  }

  getSlotOutputRelDir(
    slotId: string,
    jobKey: string,
    track: AssetProductionTrack = "zero-blender",
  ): string {
    const safeSlot = sanitizeSlotIdForDir(slotId);
    const trimmedKey = jobKey.trim().toLowerCase();
    if (!SAFE_JOB_KEY_SEGMENT_RE.test(trimmedKey)) {
      throw new Error(`Invalid asset jobKey "${jobKey}": expected safe hex digest`);
    }
    const baseRoot =
      track === "blender-managed"
        ? DEFAULT_BLENDER_JOBS_OUTPUT_ROOT
        : DEFAULT_ENV_JOBS_OUTPUT_ROOT;
    const rel = `${baseRoot}/${safeSlot}/${trimmedKey}`;
    return assertNoReservedPressmakeSegment(rel);
  }

  /** Commit only after the owning Host turn publishes the staged slot. */
  async confirmStagedAdoption(jobKey: string, rollbackToken: string, casVersion: number): Promise<void> {
    await this.serializeAdoption(async () => {
      const record = this.persistedByJobKey.get(jobKey);
      if (!record?.artifactDigestHex || !["completed", "reused_cache"].includes(record.status)) throw new Error("Missing staged asset");
      if (casVersion < this.currentCasVersion) throw new Error("Stale staged asset CAS");
      const check = await this.verifyRecordArtifactsOnDisk(record);
      if (!check.ok) throw new Error(check.reason);
      const adopted = PersistedAssetJobRecordSchema.parse({
        ...record, ...adoptedFields(record, casVersion), rollbackToken, updatedAtIso: new Date().toISOString(),
      });
      this.currentCasVersion = casVersion;
      this.persistedByJobKey.set(jobKey, adopted);
      await this.savePersistedState();
    });
  }

  hasPendingBatches(): boolean {
    return this.batches.size > 0 || this.executions.size > 0;
  }

  async cancelAndWait(): Promise<void> {
    this.cancelAll();
    // A timeout may have won Promise.race before the sandbox actually exited.
    const settled = await Promise.allSettled([...this.batches]);
    await Promise.allSettled([...this.executions]);
    await this.adoptionTail;
    await this.persistTail;
    for (const result of settled) if (result.status === "rejected") throw result.reason;
  }

  async drainAndClose(): Promise<void> {
    this.closed = true;
    await this.cancelAndWait();
  }

  private trackExecution<T>(key: string, execution: Promise<T>): Promise<T> {
    this.pendingOutputs.add(key);
    this.executions.add(execution);
    return execution.finally(() => {
      this.pendingOutputs.delete(key);
      this.executions.delete(execution);
    });
  }

  runBatch(
    specs: readonly AssetProductionJobSpec[],
    opts: RunAssetProductionBatchOptions = {},
  ): Promise<AssetProductionBatchResult> {
    if (this.closed) return Promise.reject(new Error("Asset production manager closed"));
    const batch = this.executeBatch(structuredClone(specs), opts);
    this.batches.add(batch);
    const done = () => this.batches.delete(batch);
    void batch.then(done, done);
    return batch;
  }

  private async executeBatch(
    specs: readonly AssetProductionJobSpec[],
    opts: RunAssetProductionBatchOptions = {},
  ): Promise<AssetProductionBatchResult> {
    if ((opts.expectedCasVersion !== undefined && opts.expectedCasVersion !== this.currentCasVersion) ||
        (opts.workerEpoch !== undefined && opts.workerEpoch !== this.workerEpoch)) {
      throw new Error("Stale asset batch CAS or worker epoch");
    }
    const batchController = new AbortController();
    this.activeControllers.add(batchController);
    const onExternalAbort = () => {
      if (!batchController.signal.aborted) {
        batchController.abort(opts.signal?.reason ?? new Error("Batch cancelled"));
      }
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        batchController.abort(opts.signal.reason ?? new Error("Batch cancelled"));
      } else {
        opts.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      let blenderCapability: BlenderCapabilityReport | null = null;
      let blenderProbeError: string | undefined;
      const hasBlenderJobs = specs.some((spec) => spec.track === "blender-managed");

      if (hasBlenderJobs) {
        if (!this.blenderExecutor) {
          blenderProbeError = "Blender executor unavailable on host";
        } else {
          try {
            blenderCapability = await this.blenderExecutor.probeCapabilities({
              verifySandbox: opts.verifySandbox ?? true,
              signal: batchController.signal,
            });
          } catch (err) {
            blenderProbeError = err instanceof Error ? err.message : String(err);
          }
        }
      }

      // Register queued snapshots upfront so UI timelines observe all slots immediately.
      for (const spec of specs) {
        const slotId = sanitizeSlotIdForDir(spec.order.slotId);
        this.emitSnapshot({
          jobId: spec.jobId,
          slotId,
          track: spec.track,
          status: "queued",
          label: defaultJobLabel(spec),
          progressPct: 0,
        });
      }

      const effectiveConcurrency = Math.min(
        this.maxConcurrency,
        blenderCapability?.available
          ? Math.max(1, Math.min(this.maxConcurrency, blenderCapability.maxConcurrency))
          : this.maxConcurrency,
      );

      const results = new Array<PersistedAssetJobRecord>(specs.length);
      let cursor = 0;

      const worker = async (): Promise<void> => {
        while (true) {
          const index = cursor;
          if (index >= specs.length) return;
          cursor += 1;
          const spec = specs[index]!;
          const slotId = sanitizeSlotIdForDir(spec.order.slotId);
          // Serialize jobs sharing the same slotId so two workers never mutate the same slot directory.
          results[index] = await this.serializeSlot(slotId, () =>
            this.executeSingleJob(spec, {
              signal: batchController.signal,
              blenderCapability,
              ...(blenderProbeError !== undefined ? { blenderProbeError } : {}),
              adoptOnComplete: opts.adoptOnComplete ?? false,
            }),
          );
        }
      };

      const workerCount = Math.min(effectiveConcurrency, Math.max(1, specs.length));
      const workers = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
      await this.savePersistedState();
      for (const result of workers) if (result.status === "rejected") throw result.reason;

      const adoptedSlots = results
        .filter((rec) => rec.adopted)
        .map((rec) => rec.slotId);
      const reusedCacheCount = results.filter((rec) => rec.status === "reused_cache").length;
      const completedCount = results.filter(
        (rec) => rec.status === "completed" || rec.status === "reused_cache",
      ).length;
      const failedCount = results.filter((rec) => rec.status === "failed").length;
      const cancelledCount = results.filter((rec) => rec.status === "cancelled").length;

      return {
        records: Object.freeze(results.map(record => freezeChange(structuredClone(record)))),
        blenderJobReceipts: dedupeStrings(results.flatMap((r) => r.blenderJobReceipts)),
        activeAssetJobs: this.getActiveAssetJobSnapshots(),
        unmetRequirements: this.getUnmetRequirements(),
        adoptedSlots: dedupeStrings(adoptedSlots),
        currentCasVersion: this.currentCasVersion,
        reusedCacheCount,
        completedCount,
        failedCount,
        cancelledCount,
      };
    } finally {
      this.activeControllers.delete(batchController);
      opts.signal?.removeEventListener("abort", onExternalAbort);
    }
  }

  /**
   * Explicitly adopts a completed (or cache-reused) job through the single-writer CAS/epoch
   * gate, guarding both `expectedCasVersion` and `artifactDigestHex`.
   */
  async adoptCompletedJob(
    jobKey: string,
    opts: AdoptCompletedAssetJobOptions = {},
  ): Promise<SlotAdoptionResult> {
    return this.commitCompletedJob(jobKey, opts);
  }

  private commitCompletedJob(jobKey: string, opts: AdoptCompletedAssetJobOptions, batchSignal?: AbortSignal): Promise<SlotAdoptionResult> {
    return this.serializeAdoption(async () => {
      const record = this.persistedByJobKey.get(jobKey);
      if (!record) {
        return { adopted: false, reason: `Unknown asset job key: ${jobKey}` };
      }
      if (record.status !== "completed" && record.status !== "reused_cache") {
        return {
          adopted: false,
          reason: `Asset job "${record.jobId}" is not ready for adoption (status=${record.status})`,
        };
      }
      if (!record.artifactDigestHex || record.entries.length === 0) {
        return {
          adopted: false,
          reason: `Asset job "${record.jobId}" has no verified artifact entries`,
        };
      }
      if (
        opts.expectedArtifactDigestHex &&
        opts.expectedArtifactDigestHex !== record.artifactDigestHex
      ) {
        return {
          adopted: false,
          reason: `Artifact digest mismatch for slot "${record.slotId}": expected ${opts.expectedArtifactDigestHex}, got ${record.artifactDigestHex}`,
        };
      }
      // Earlier sibling slots may have advanced CAS while waiting for this lock.
      // External baseline changes cancel the entire batch via setCurrentCasVersion.
      const expectedCas = batchSignal ? this.currentCasVersion
        : opts.expectedCasVersion ?? record.baseline?.casVersion ?? this.currentCasVersion;
      if (expectedCas !== this.currentCasVersion) {
        return {
          adopted: false,
          reason: `CAS version conflict for slot "${record.slotId}": expected ${expectedCas}, current ${this.currentCasVersion}`,
        };
      }
      if (!this.slotAdoptionHandler) {
        return { adopted: false, reason: "No slotAdoptionHandler configured" };
      }

      // P1-2: Strictly re-verify every artifact file on disk inside the serialized adoption lock
      // before invoking host adoptSlot or advancing CAS (rejects deleted, tampered, escaped, or
      // out-of-root files while keeping the current playable build intact).
      const verification = await this.verifyRecordArtifactsOnDisk(record);
      if (!verification.ok) {
        return {
          adopted: false,
          reason: `Refusing to adopt slot "${record.slotId}": ${verification.reason}`,
        };
      }

      const epoch = opts.workerEpoch ?? this.workerEpoch;
      if (batchSignal?.aborted || this.closed || epoch !== this.workerEpoch || (record.baseline && record.baseline.workerEpoch !== epoch) ||
          expectedCas !== this.currentCasVersion) return { adopted: false, reason: "Stale worker epoch or CAS" };
      const result = await this.slotAdoptionHandler.adoptSlot(freezeChange(structuredClone({
        jobId: record.jobId,
        jobKey: record.jobKey,
        slotId: record.slotId,
        track: record.track,
        outputRelDir: record.outputRelDir,
        artifactDigestHex: record.artifactDigestHex,
        expectedCasVersion: expectedCas,
        workerEpoch: epoch,
        entries: record.entries,
        ...(record.blenderReceipt ? { blenderReceipt: record.blenderReceipt } : {}),
        ...(record.environmentReceipt ? { environmentReceipt: record.environmentReceipt } : {}),
      })));

      if (result.adopted) {
        const nextCas =
          result.nextCasVersion !== undefined
            ? Math.max(this.currentCasVersion, result.nextCasVersion)
            : this.currentCasVersion + 1;
        this.currentCasVersion = nextCas;
        const updated: PersistedAssetJobRecord = PersistedAssetJobRecordSchema.parse({
          ...record,
          ...adoptedFields(record, nextCas),
          ...(result.rollbackToken ? { rollbackToken: result.rollbackToken } : {}),
          updatedAtIso: new Date().toISOString(),
        });
        this.persistedByJobKey.set(jobKey, updated);
        await this.savePersistedState();
        return { ...result, nextCasVersion: nextCas };
      }

      return result;
    });
  }

  /**
   * Reverts a previously adopted slot cleanly through the single-writer adoption lock.
   */
  async revertAdoptedSlot(
    slotId: string,
    opts?: { readonly expectedCasVersion?: number; readonly workerEpoch?: number },
  ): Promise<{
    readonly reverted: boolean;
    readonly slotId: string;
    readonly nextCasVersion?: number;
    readonly reason?: string;
  }> {
    return this.serializeAdoption(async () => {
      if (!this.slotAdoptionHandler?.revertSlot) {
        return {
          reverted: false,
          slotId,
          reason: "Configured slotAdoptionHandler does not support revertSlot",
        };
      }
      const record = [...this.persistedByJobKey.values()]
        .reverse()
        .find((rec) => rec.slotId === slotId && rec.adopted && Boolean(rec.rollbackToken));
      if (!record || !record.rollbackToken) {
        return {
          reverted: false,
          slotId,
          reason: `No adopted rollback token found for slot "${slotId}"`,
        };
      }
      const expectedCas = opts?.expectedCasVersion ?? this.currentCasVersion;
      if (expectedCas !== this.currentCasVersion) {
        return {
          reverted: false,
          slotId,
          reason: `CAS version conflict reverting slot "${slotId}": expected ${expectedCas}, current ${this.currentCasVersion}`,
        };
      }
      const res = await this.slotAdoptionHandler.revertSlot({
        slotId,
        rollbackToken: record.rollbackToken,
        jobKey: record.jobKey,
        primaryEntry: record.entries.find(e => e.lodTier === "near-0-30m") ?? record.entries[0]!,
        expectedCasVersion: expectedCas,
        workerEpoch: opts?.workerEpoch ?? this.workerEpoch,
      });
      if (res.reverted) {
        const nextCas =
          res.nextCasVersion !== undefined
            ? Math.max(this.currentCasVersion, res.nextCasVersion)
            : this.currentCasVersion + 1;
        this.currentCasVersion = nextCas;
        const updated = PersistedAssetJobRecordSchema.parse({
          ...record,
          rollbackToken: undefined,
          adopted: false, adoptedCasVersion: undefined,
          ...(record.assetReceipt ? { assetReceipt: { ...record.assetReceipt, stages: ["produced"], adoptedCasVersion: undefined } } : {}),
          updatedAtIso: new Date().toISOString(),
        });
        this.persistedByJobKey.set(record.jobKey, updated);
        await this.savePersistedState();
        return { reverted: true, slotId, nextCasVersion: nextCas };
      }
      return {
        reverted: false,
        slotId,
        ...(res.reason ? { reason: res.reason } : {}),
      };
    });
  }

  private leaseFor(slot: string) {
    if (!this.readSlotLease) return undefined;
    const lease = this.readSlotLease(slot);
    if (!lease?.owner || !isValidSha256Hex(lease.baselineDigest) || mediaBlocked(lease.policy, "local", { slot })) {
      throw new Error("Local production denied or slot lease expired");
    }
    return sha256Hex(canonicalJson({ owner: lease.owner, baseline: lease.baselineDigest,
      policy: mediaPermissionDigest(lease.policy) }));
  }

  private async executeSingleJob(
    spec: AssetProductionJobSpec,
    ctx: {
      readonly signal: AbortSignal;
      readonly blenderCapability: BlenderCapabilityReport | null;
      readonly blenderProbeError?: string;
      readonly adoptOnComplete: boolean;
    },
  ): Promise<PersistedAssetJobRecord> {
    const slotId = sanitizeSlotIdForDir(spec.order.slotId);
    const label = defaultJobLabel(spec);
    const baseline = { casVersion: this.currentCasVersion, workerEpoch: this.workerEpoch };
    let leaseDigest: string | undefined;
    let prepared: Awaited<ReturnType<typeof prepareBlenderSource>> | undefined;
    try {
      if (!ctx.signal.aborted) leaseDigest = this.leaseFor(slotId);
      if (spec.track === "blender-managed" && !ctx.signal.aborted) {
        prepared = await prepareBlenderSource(spec.order, {
          ...spec, workspaceDir: this.projectDir, signal: ctx.signal,
        });
        spec = { ...spec, order: prepared.order, ...(prepared.scriptSource !== undefined ? { scriptSource: prepared.scriptSource } : {}) };
      }
    } catch (error) {
      const message = String(error);
      const jobKey = sha256Hex(canonicalJson(["invalid", slotId, spec.jobId, message]));
      return this.recordTerminalFailure({
        jobKey, jobId: spec.jobId, slotId, track: spec.track, label,
        outputRelDir: this.getSlotOutputRelDir(slotId, jobKey, spec.track),
        status: ctx.signal.aborted ? "cancelled" : "failed",
        errorMessage: message, unmetRequirement: slotId + ": " + message,
      });
    }
    const jobKey = ctx.signal.aborted ? sha256Hex(canonicalJson(["cancelled", slotId, spec.jobId]))
      : this.computeJobKey(spec, ctx.blenderCapability);
    const outputRelDir = this.getSlotOutputRelDir(slotId, jobKey, spec.track);

    // 1. Check cancellation before starting work
    if (ctx.signal.aborted) {
      return this.recordTerminalFailure({
        jobKey,
        jobId: spec.jobId,
        slotId,
        track: spec.track,
        label,
        outputRelDir,
        status: "cancelled",
        errorMessage: "Cancelled before job start",
        unmetRequirement: `${slotId}: Cancelled before completion`,
      });
    }

    // Even a cache hit requires a trusted script hash and a currently verified host.
    if (spec.track === "blender-managed" && spec.order.mode === "sandboxed-script") {
      const check = checkBlenderPythonScriptSafety(spec.scriptSource ?? "", spec.order.scriptSourceSha256);
      if (!ctx.blenderCapability || !canRunBlenderJobMode(ctx.blenderCapability, spec.order.mode) || !check.ok) {
        const errorMessage = check.ok ? "Verified OS sandbox required"
          : (spec.scriptPath ?? "<sandboxed-script>") + ":" + (check.firstViolationLine ?? 1) + " " + check.violations.join(", ");
        return this.recordTerminalFailure({
          jobKey, jobId: spec.jobId, slotId, track: spec.track, label, outputRelDir, status: "failed",
          errorMessage, unmetRequirement: slotId + ": sandboxed script rejected",
        });
      }
    }

    if (this.pendingOutputs.has(jobKey)) {
      return this.recordTerminalFailure({
        jobKey, jobId: spec.jobId, slotId, track: spec.track, label, outputRelDir, status: "failed",
        errorMessage: "Prior execution has not finished draining", unmetRequirement: slotId + ": output still in use",
      });
    }
    this.latest.set(slotId, jobKey);
    const ownership = { baseline, leaseDigest };

    // 2. Content-hash cache check for restart/rerun recovery (never regenerate verified cached outputs
    //    that still live intact inside this job's assigned outputRelDir)
    const cached = this.persistedByJobKey.get(jobKey);
    if (
      cached &&
      cached.outputRelDir === outputRelDir && cached.leaseDigest === leaseDigest &&
      (cached.status === "completed" || cached.status === "reused_cache") &&
      cached.entries.length > 0 &&
      cached.assetReceipt &&
      (spec.track !== "blender-managed" || (cached.blenderReceipt && cached.blenderReceipt.totalBytes <= spec.order.maxOutputBytes)) &&
      cached.artifactDigestHex &&
      (await this.verifyCachedEntriesOnDisk(cached))
    ) {
      let reusedRecord: PersistedAssetJobRecord = PersistedAssetJobRecordSchema.parse({
        ...cached,
        ...ownership,
        jobId: spec.jobId,
        label,
        status: "reused_cache",
        reusedFromCache: true,
        updatedAtIso: new Date().toISOString(),
      });
      if (ctx.signal.aborted) {
        return this.recordTerminalFailure({
          jobKey, jobId: spec.jobId, slotId, track: spec.track, label, outputRelDir, status: "cancelled",
          errorMessage: "Cancelled during cache verification", unmetRequirement: slotId + ": cancelled",
        });
      }
      this.persistedByJobKey.set(jobKey, reusedRecord);
      this.emitSnapshot({
        jobId: spec.jobId,
        slotId,
        track: spec.track,
        status: "reused_cache",
        label,
        progressPct: 100,
      });

      if (ctx.adoptOnComplete && this.slotAdoptionHandler && !reusedRecord.adopted) {
        const adopted = await this.commitCompletedJob(jobKey, {}, ctx.signal);
        if (adopted.adopted) {
          reusedRecord = this.persistedByJobKey.get(jobKey) ?? reusedRecord;
        }
      }
      return reusedRecord;
    }

    // 3. Validate capability / executor availability before running
    if (spec.track === "blender-managed") {
      const parsedOrder = BlenderAssetJobOrderSchema.parse(spec.order);
      if (!this.blenderExecutor || !ctx.blenderCapability) {
        const detail = ctx.blenderProbeError ?? "Blender unavailable on host";
        return this.recordTerminalFailure({
          jobKey,
          jobId: spec.jobId,
          slotId,
          track: spec.track,
          label,
          outputRelDir,
          status: "failed",
          errorMessage: detail,
          unmetRequirement: `${slotId}: Blender unavailable on host (${detail})`,
        });
      }
      if (!canRunBlenderJobMode(ctx.blenderCapability, parsedOrder.mode)) {
        const reason =
          ctx.blenderCapability.reason ??
          (!ctx.blenderCapability.available
            ? "Blender unavailable on host"
            : `Blender mode "${parsedOrder.mode}" not permitted under sandboxMode="${ctx.blenderCapability.sandboxMode}"`);
        return this.recordTerminalFailure({
          jobKey,
          jobId: spec.jobId,
          slotId,
          track: spec.track,
          label,
          outputRelDir,
          status: "failed",
          errorMessage: reason,
          unmetRequirement: `${slotId}: ${reason}`,
        });
      }
    } else if (!this.environmentCompiler) {
      const reason = "Environment asset compiler unavailable on host";
      return this.recordTerminalFailure({
        jobKey,
        jobId: spec.jobId,
        slotId,
        track: spec.track,
        label,
        outputRelDir,
        status: "failed",
        errorMessage: reason,
        unmetRequirement: `${slotId}: ${reason}`,
      });
    }

    // 4. Prepare isolated per-slot output directory
    const absOutputDir = path.join(this.candidateDir, outputRelDir);
    await assertNoSymlinkPath(absOutputDir, { leaf: "directory", allowMissing: true });
    await mkdir(absOutputDir, { recursive: true });

    this.emitSnapshot({
      jobId: spec.jobId,
      slotId,
      track: spec.track,
      status: "running",
      label,
      progressPct: 10,
    });

    const wallClockLimitMs = Math.max(
      10,
      spec.wallClockLimitMs ??
        (spec.track === "blender-managed"
          ? (spec.order.wallClockLimitSec ?? DEFAULT_BLENDER_WALL_CLOCK_SEC) * 1000
          : DEFAULT_ASSET_JOB_WALL_CLOCK_MS),
    );

    const jobController = new AbortController();
    let timedOut = false;
    const onParentAbort = () => {
      if (!jobController.signal.aborted) {
        jobController.abort(ctx.signal.reason ?? new Error("Cancelled"));
      }
    };
    ctx.signal.addEventListener("abort", onParentAbort, { once: true });
    if (ctx.signal.aborted) onParentAbort();

    let timer: ReturnType<typeof setTimeout> | null = null;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const err = new Error(`Timed out after ${wallClockLimitMs}ms`);
        if (!jobController.signal.aborted) {
          jobController.abort(err);
        }
        reject(err);
      }, wallClockLimitMs);
    });

    try {
      if (spec.track === "blender-managed") {
        const parsedOrder = BlenderAssetJobOrderSchema.parse(spec.order);
        const receipt = await Promise.race([
          this.trackExecution(jobKey, this.blenderExecutor!.runAssetJob(parsedOrder, {
            ...(prepared?.data.size ? { inputData: prepared.data } : {}),
            ...(spec.scriptPath ? { sourceLabel: spec.scriptPath } : {}),
            workspaceDir: this.candidateDir,
            outputRelDir,
            ...(spec.scriptSource !== undefined ? { scriptSource: spec.scriptSource } : {}),
            signal: jobController.signal,
            onProgress: (_stage, detail) => {
              this.emitSnapshot({
                jobId: spec.jobId,
                slotId,
                track: spec.track,
                status: "running",
                label: detail.trim() ? `${label} · ${detail.trim()}`.slice(0, 200) : label,
                progressPct: 50,
              });
            },
          })),
          timeoutPromise,
        ]);

        jobController.signal.throwIfAborted();
        const validatedReceipt = BlenderAssetJobReceiptSchema.parse(receipt);
        if (validatedReceipt.status !== "completed") {
          const isCancelled = validatedReceipt.status === "cancelled";
          const reason =
            validatedReceipt.errorMessage ??
            `Blender asset job ended with status="${validatedReceipt.status}"`;
          return this.recordTerminalFailure({
            jobKey,
            jobId: spec.jobId,
            slotId,
            track: spec.track,
            label,
            outputRelDir,
            status: isCancelled ? "cancelled" : "failed",
            errorMessage: reason,
            unmetRequirement: `${slotId}: ${reason}`,
            blenderReceipt: validatedReceipt,
          });
        }

        if (validatedReceipt.slotId !== slotId || validatedReceipt.mode !== parsedOrder.mode ||
            validatedReceipt.originMode !== parsedOrder.originMode || validatedReceipt.seed !== parsedOrder.seed ||
            (parsedOrder.mode === "sandboxed-script" && validatedReceipt.sandboxMode !== "os-sandbox-verified")) {
          throw new Error("Blender receipt does not match the requested slot, mode, seed or provenance");
        }
        const rawHashes: Record<string, string> = {};
        for (const rel of [validatedReceipt.rawBlendRelPath, validatedReceipt.rawGlbRelPath]) {
          if (!rel) continue;
          const file = await resolveWorkspacePath(this.candidateDir, assertPathWithinOutputRoot(rel, outputRelDir));
          rawHashes[rel] = sha256Hex(await readRegularFileBounded(file, parsedOrder.maxOutputBytes, jobController.signal));
        }
        const artifactDigestHex = computeEntriesArtifactDigest(validatedReceipt.lodEntries);
        let completedRecord = PersistedAssetJobRecordSchema.parse({
          jobKey,
          jobId: spec.jobId,
          slotId,
          track: spec.track,
          label,
          status: validatedReceipt.reusedFromCache ? "reused_cache" : "completed",
          outputRelDir,
          artifactDigestHex,
          entries: validatedReceipt.lodEntries,
          rawHashes,
          ...ownership,
          ...(spec.inputs ? { sourceInputs: spec.inputs } : {}),
          ...(spec.scriptPath ? { sourcePath: spec.scriptPath } : {}),
          ...(prepared && parsedOrder.mode === "parametric-library" ? {
            adoptedParams: prepared.adoptedParams, ignoredParams: prepared.ignoredParams, supportedParams: prepared.supportedParams,
          } : {}),
          ...productionFields(spec, jobKey, validatedReceipt.lodEntries, artifactDigestHex, validatedReceipt),
          blenderReceipt: validatedReceipt,
          adopted: false,
          reusedFromCache: validatedReceipt.reusedFromCache,
          updatedAtIso: new Date().toISOString(),
        });
        const outputCheck = await this.verifyRecordArtifactsOnDisk(completedRecord);
        if (!outputCheck.ok) {
          return this.recordTerminalFailure({
            jobKey,
            jobId: spec.jobId,
            slotId,
            track: spec.track,
            label,
            outputRelDir,
            status: "failed",
            errorMessage: outputCheck.reason,
            unmetRequirement: `${slotId}: ${outputCheck.reason}`,
            blenderReceipt: validatedReceipt,
          });
        }
        jobController.signal.throwIfAborted();
        this.persistedByJobKey.set(jobKey, completedRecord);
        this.emitSnapshot({
          jobId: spec.jobId,
          slotId,
          track: spec.track,
          status: completedRecord.status,
          label,
          progressPct: 100,
        });

        if (ctx.adoptOnComplete && this.slotAdoptionHandler) {
          const adoption = await this.commitCompletedJob(jobKey, {}, ctx.signal);
          if (adoption.adopted) {
            completedRecord = this.persistedByJobKey.get(jobKey) ?? completedRecord;
          } else if (adoption.reason) {
            this.unmetRequirements.add(truncateCreationDiagnostic(`${slotId}: Slot adoption deferred (${adoption.reason})`));
          }
        }
        return completedRecord;
      }

      // Track A: zero-blender offline environment asset compilation
      const parsedOrder = EnvironmentAssetOrderSchema.parse(spec.order);
      const receipt = await Promise.race([
        this.trackExecution(jobKey, this.environmentCompiler!.compileEnvironmentAsset(parsedOrder, {
          ...(spec.lodTiers ? { lodTiers: spec.lodTiers } : {}),
          workspaceDir: this.candidateDir,
          outputRelDir,
          signal: jobController.signal,
          onProgress: (_stage, detail) => {
            this.emitSnapshot({
              jobId: spec.jobId,
              slotId,
              track: spec.track,
              status: "running",
              label: detail.trim() ? `${label} · ${detail.trim()}`.slice(0, 200) : label,
              progressPct: 50,
            });
          },
        })),
        timeoutPromise,
      ]);

      jobController.signal.throwIfAborted();
      const validatedReceipt = CompiledEnvironmentAssetReceiptSchema.parse(receipt);
      if (validatedReceipt.orderId !== parsedOrder.orderId || validatedReceipt.originMode !== parsedOrder.originMode ||
          validatedReceipt.seed !== parsedOrder.seed) throw new Error("Environment receipt provenance mismatch");
      for (const unmet of validatedReceipt.unmetCapabilities) {
        const trimmed = unmet.trim();
        if (trimmed) this.unmetRequirements.add(truncateCreationDiagnostic(`${slotId}: ${trimmed}`));
      }
      if (validatedReceipt.status !== "compiled") {
        const reason =
          validatedReceipt.warnings[0] ??
          validatedReceipt.unmetCapabilities[0] ??
          "Environment asset compilation failed";
        return this.recordTerminalFailure({
          jobKey,
          jobId: spec.jobId,
          slotId,
          track: spec.track,
          label,
          outputRelDir,
          status: "failed",
          errorMessage: reason,
          unmetRequirement: `${slotId}: ${reason}`,
          environmentReceipt: validatedReceipt,
        });
      }

      const artifactDigestHex = computeEntriesArtifactDigest(validatedReceipt.entries);
      let completedRecord = PersistedAssetJobRecordSchema.parse({
        jobKey,
        jobId: spec.jobId,
        slotId,
        track: spec.track,
        label,
        status: "completed",
        outputRelDir,
        artifactDigestHex,
        entries: validatedReceipt.entries,
        ...ownership,
        ...productionFields(spec, jobKey, validatedReceipt.entries, artifactDigestHex),
        environmentReceipt: validatedReceipt,
        adopted: false,
        reusedFromCache: false,
        updatedAtIso: new Date().toISOString(),
      });
      const outputCheck = await this.verifyRecordArtifactsOnDisk(completedRecord);
      if (!outputCheck.ok) {
        return this.recordTerminalFailure({
          jobKey,
          jobId: spec.jobId,
          slotId,
          track: spec.track,
          label,
          outputRelDir,
          status: "failed",
          errorMessage: outputCheck.reason,
          unmetRequirement: `${slotId}: ${outputCheck.reason}`,
          environmentReceipt: validatedReceipt,
        });
      }
      jobController.signal.throwIfAborted();
      this.persistedByJobKey.set(jobKey, completedRecord);
      this.emitSnapshot({
        jobId: spec.jobId,
        slotId,
        track: spec.track,
        status: "completed",
        label,
        progressPct: 100,
      });

      if (ctx.adoptOnComplete && this.slotAdoptionHandler) {
        const adoption = await this.commitCompletedJob(jobKey, {}, ctx.signal);
        if (adoption.adopted) {
          completedRecord = this.persistedByJobKey.get(jobKey) ?? completedRecord;
        } else if (adoption.reason) {
          this.unmetRequirements.add(truncateCreationDiagnostic(`${slotId}: Slot adoption deferred (${adoption.reason})`));
        }
      }
      return completedRecord;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isCancelled = !timedOut && ctx.signal.aborted;
      const status: ActiveAssetJobStatus = isCancelled ? "cancelled" : "failed";
      const unmet = timedOut
        ? `${slotId}: Timed out after ${wallClockLimitMs}ms`
        : isCancelled
          ? `${slotId}: Cancelled before completion`
          : `${slotId}: ${message}`;
      return this.recordTerminalFailure({
        jobKey,
        jobId: spec.jobId,
        slotId,
        track: spec.track,
        label,
        outputRelDir,
        status,
        errorMessage: message,
        unmetRequirement: unmet,
      });
    } finally {
      if (timer !== null) clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onParentAbort);
    }
  }

  private async verifyRecordArtifactsOnDisk(
    record: PersistedAssetJobRecord,
  ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
    if ((this.latest.has(record.slotId) && this.latest.get(record.slotId) !== record.jobKey) ||
        (record.baseline && record.baseline.workerEpoch !== this.workerEpoch)) {
      return { ok: false, reason: "Superseded slot or worker epoch" };
    }
    if (!record.artifactDigestHex || record.entries.length === 0) {
      return { ok: false, reason: "missing verified artifact entries or digest" };
    }
    const expectedDigest = computeEntriesArtifactDigest(record.entries);
    if (expectedDigest !== record.artifactDigestHex) {
      return { ok: false, reason: "artifact manifest digest mismatch" };
    }

    const trace = record.assetReceipt;
    if (trace && (trace.jobKey !== record.jobKey || trace.slotId !== record.slotId ||
        trace.outputSha256Hex !== record.artifactDigestHex ||
        computeEntriesArtifactDigest(trace.lodEntries) !== record.artifactDigestHex)) {
      return { ok: false, reason: "Asset receipt identity or digest mismatch" };
    }
    let safeOutputRoot: string;
    try {
      safeOutputRoot = assertNoReservedPressmakeSegment(record.outputRelDir);
      if (safeOutputRoot !== this.getSlotOutputRelDir(record.slotId, record.jobKey, record.track)) {
        throw new Error("Output root belongs to a different slot or job");
      }
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }

    let rootReal: string;
    let outputRootReal: string;
    try {
      await assertNoSymlinkPath(this.candidateDir, { leaf: "directory" });
      rootReal = await realpath(this.candidateDir);
      const outputAbs = path.resolve(this.candidateDir, safeOutputRoot);
      await assertNoSymlinkPath(outputAbs, { leaf: "directory" });
      const outStat = await lstat(outputAbs);
      if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
        return { ok: false, reason: `output root "${safeOutputRoot}" is not a real directory` };
      }
      outputRootReal = await realpath(outputAbs);
      if (!outputRootReal.startsWith(`${rootReal}${path.sep}`) && outputRootReal !== rootReal) {
        return { ok: false, reason: `output root "${safeOutputRoot}" escapes workspace directory` };
      }
    } catch {
      return { ok: false, reason: `output root "${safeOutputRoot}" is missing on disk` };
    }

    const verifyFileOnDisk = async (
      relPath: string,
      expectedSha256Hex?: string,
    ): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> => {
      let safeRel: string;
      try {
        safeRel = assertPathWithinOutputRoot(relPath, safeOutputRoot);
      } catch (err) {
        return { ok: false, reason: err instanceof Error ? err.message : String(err) };
      }
      const absPath = path.resolve(this.candidateDir, safeRel);
      try {
        const stat = await lstat(absPath);
        if (stat.isSymbolicLink()) {
          return { ok: false, reason: `artifact "${safeRel}" is a symlink (escapes forbidden)` };
        }
        if (!stat.isFile()) {
          return { ok: false, reason: `artifact "${safeRel}" is not a regular file` };
        }
        const resolved = await realpath(absPath);
        if (!resolved.startsWith(`${outputRootReal}${path.sep}`)) {
          return { ok: false, reason: `artifact "${safeRel}" resolves outside "${safeOutputRoot}"` };
        }
        if (expectedSha256Hex) {
          const bytes = await readRegularFileBounded(absPath, MAX_BLENDER_OUTPUT_BYTES);
          const actualSha = sha256Hex(bytes);
          if (actualSha !== expectedSha256Hex) {
            return {
              ok: false,
              reason: `SHA-256 mismatch for "${safeRel}" (expected ${expectedSha256Hex}, got ${actualSha})`,
            };
          }
        }
        return { ok: true };
      } catch {
        return { ok: false, reason: `artifact file "${safeRel}" is missing on disk` };
      }
    };

    for (const entry of record.entries) {
      if (entry.slotId !== record.slotId || entry.provenance.track !== record.track) {
        return { ok: false, reason: "Mismatched asset slot or track" };
      }
      const check = await verifyFileOnDisk(entry.glbRelPath, entry.glbSha256Hex);
      if (!check.ok) return check;
    }

    if (record.blenderReceipt?.rawGlbRelPath) {
      const rawGlbCheck = await verifyFileOnDisk(record.blenderReceipt.rawGlbRelPath, record.rawHashes?.[record.blenderReceipt.rawGlbRelPath]);
      if (!rawGlbCheck.ok) return rawGlbCheck;
    }
    if (record.blenderReceipt?.rawBlendRelPath) {
      const rawBlendCheck = await verifyFileOnDisk(record.blenderReceipt.rawBlendRelPath, record.rawHashes?.[record.blenderReceipt.rawBlendRelPath]);
      if (!rawBlendCheck.ok) return rawBlendCheck;
    }

    try {
      const verifyInput = async (rel: string, expected: string | undefined) => {
        const source = await resolveWorkspacePath(this.projectDir, rel);
        if (!expected || sha256Hex(await readRegularFileBounded(source, 32 * 1024 * 1024)) !== expected) {
          throw new Error("Asset source changed: " + rel);
        }
      };
      if (record.sourcePath) await verifyInput(record.sourcePath, trace?.scriptSourceSha256);
      for (const [name, source] of Object.entries(record.sourceInputs ?? {})) {
        await verifyInput(source, trace?.inputAssetHashes[name]);
      }
      if (record.leaseDigest !== this.leaseFor(record.slotId) ||
          (this.latest.has(record.slotId) && this.latest.get(record.slotId) !== record.jobKey)) {
        throw new Error("Asset policy, baseline or slot ownership changed");
      }
    } catch (error) { return { ok: false, reason: String(error) }; }
    return { ok: true };
  }

  private async verifyCachedEntriesOnDisk(record: PersistedAssetJobRecord): Promise<boolean> {
    const check = await this.verifyRecordArtifactsOnDisk(record);
    return check.ok;
  }

  private recordTerminalFailure(params: {
    readonly jobKey: string;
    readonly jobId: string;
    readonly slotId: string;
    readonly track: AssetProductionTrack;
    readonly label: string;
    readonly outputRelDir: string;
    readonly status: "failed" | "cancelled";
    readonly errorMessage: string;
    readonly unmetRequirement: string;
    readonly blenderReceipt?: BlenderAssetJobReceipt;
    readonly environmentReceipt?: CompiledEnvironmentAssetReceipt;
  }): PersistedAssetJobRecord {
    const unmetRequirement = truncateCreationDiagnostic(params.unmetRequirement);
    this.unmetRequirements.add(unmetRequirement);
    const record = PersistedAssetJobRecordSchema.parse({
      jobKey: params.jobKey,
      jobId: params.jobId,
      slotId: params.slotId,
      track: params.track,
      label: params.label,
      status: params.status,
      outputRelDir: params.outputRelDir,
      entries: [],
      ...(params.blenderReceipt ? { blenderReceipt: params.blenderReceipt } : {}),
      ...(params.environmentReceipt ? { environmentReceipt: params.environmentReceipt } : {}),
      adopted: false,
      reusedFromCache: false,
      errorMessage: params.errorMessage.slice(0, 1000),
      unmetRequirement,
      updatedAtIso: new Date().toISOString(),
    });
    // A rejected replay must never erase the published receipt or its undo token.
    if (!this.persistedByJobKey.get(params.jobKey)?.adopted) this.persistedByJobKey.set(params.jobKey, record);
    this.emitSnapshot({
      jobId: params.jobId,
      slotId: params.slotId,
      track: params.track,
      status: params.status,
      label: params.label,
    });
    return record;
  }

  private emitSnapshot(snapshot: ActiveAssetJobSnapshot): void {
    const validated = ActiveAssetJobSnapshotSchema.parse(snapshot);
    this.liveSnapshotsByJobId.set(validated.jobId, validated);
    this.onProgress?.(validated);
  }

  private serializeSlot<T>(slotId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.slotExecutionTails.get(slotId) ?? Promise.resolve();
    const next = previous.then(fn);
    this.slotExecutionTails.set(slotId, next.catch(() => {}));
    return next;
  }

  private serializeAdoption<T>(fn: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("Asset production manager closed"));
    const next = this.adoptionTail.then(fn);
    this.adoptionTail = next.catch(() => {});
    return next;
  }

  private serializePersist<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.persistTail.then(fn);
    this.persistTail = next.catch(() => {});
    return next;
  }
}
