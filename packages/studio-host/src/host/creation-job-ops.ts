import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ENVIRONMENT_ASSET_COMPILER_VERSION,
  LedgerConflictError,
  assertNoSymlinkPath,
  compileEnvironmentAssetOrder,
  createRestrictedWorkspaceOps,
  type TurnExecutionResult,
  resolveWorkspacePath,
  withExclusiveWorkspaceLock,
} from "@pressmake/core";
import {
  AssetsManifestSchema,
  MAX_BLENDER_OUTPUT_BYTES,
  StageExecutionReceiptSchema,
  assertHonestStageReceipts,
  defaultDeepCreationBudget,
  type BlenderCapabilityReport,
  type CodingStageRoutingContext,
  type CreationDepthMode,
  type DeepCreationStageId,
  type LiveStageProgressSnapshot,
  type StageExecutionReceipt,
  type StageModelAssignment,
  type VisualCriticDefect,
  type VisualCriticDimensionId,
  type VisualReviewDefect,
} from "@pressmake/protocol";
import {
  AssetProductionJobManager,
  type EnvironmentAssetCompiler,
  type SlotAdoptionContext,
  type SlotAdoptionHandler,
  type AssetProductionJobSpec,
  type PersistedAssetJobRecord,
  type SlotRevertParams,
} from "../director/asset-production-jobs.js";
import { CreationJobManager, detectHardRequirementGaps, isTerminalCreationJob } from "../director/creation-job.js";
import {
  StageModelRouter,
  buildStageBoundedContext,
  inferCreationDepthMode,
  type SealedArtifactSummary,
} from "../director/stage-model-router.js";
import {
  CancelCreationJobRequestSchema,
  GetCreationJobProgressRequestSchema,
  PauseCreationJobRequestSchema,
  ResumeCreationJobRequestSchema,
  type CancelCreationJobRequest,
  type CreationJobControlResult,
  type GetCreationJobProgressRequest,
  type PauseCreationJobRequest,
  type ResumeCreationJobRequest,
} from "../rpc.js";
import { updateBlankProjectConstraintsOp } from "./turn-helpers/constraints-updates.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import type { ActiveCreationJobEntry, OpenProjectSession, StudioHostOpsContext } from "./types.js";

const SLOT_ADOPTIONS_REL_PATH = "assets/slot-adoptions.json";
const SLOT_ROLLBACKS_REL_PATH = ".pressmake/asset-jobs/slot-rollbacks.json";

interface PersistedSlotAdoptionRecord {
  readonly slotId: string;
  readonly jobId: string;
  readonly jobKey: string;
  readonly track: SlotAdoptionContext["track"];
  readonly outputRelDir: string;
  readonly artifactDigestHex: string;
  readonly primaryGlbRelPath: string;
  readonly entries: SlotAdoptionContext["entries"];
  readonly adoptedAtIso: string;
}

interface PersistedSlotAdoptionsFile {
  readonly schemaVersion: 1;
  readonly slots: Record<string, PersistedSlotAdoptionRecord>;
  readonly updatedAtIso: string;
}

interface PersistedSlotRollbackEntry {
  readonly token: string;
  readonly slotId: string;
  readonly previousSlotRecord: PersistedSlotAdoptionRecord | null;
  /** Version 1 tokens from before per-slot rollback. */
  readonly previousManifestRaw?: string | null;
  readonly previousSlot?: AssetSlot | null;
  readonly jobKey?: string;
  readonly adoptedPath?: string;
  readonly adoptedHash?: string;
  readonly createdAtIso: string;
}

interface PersistedSlotRollbacksFile {
  readonly schemaVersion: 1;
  readonly rollbacks: Record<string, PersistedSlotRollbackEntry>;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function normalizePosixRel(rel: string): string {
  return rel.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

async function atomicWriteJsonFile(absPath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmpPath, absPath);
}

async function readJsonFileOrNull<T>(absPath: string): Promise<T | null> {
  try {
    const raw = await readFile(absPath, "utf8");
    return JSON.parse(raw) as T;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

/**
 * Production Track A environment asset compiler adapter wrapping `@pressmake/core`'s
 * `compileEnvironmentAssetOrder` with strict workspace containment.
 */
export function createHostEnvironmentAssetCompiler(): EnvironmentAssetCompiler {
  return {
    compilerVersion: ENVIRONMENT_ASSET_COMPILER_VERSION,
    async compileEnvironmentAsset(order, ctx) {
      const outputAbsDir = await resolveWorkspacePath(ctx.workspaceDir, ctx.outputRelDir);
      const compiled = await compileEnvironmentAssetOrder(order, outputAbsDir, {
        relPathPrefix: normalizePosixRel(ctx.outputRelDir),
        ...(ctx.lodTiers ? { lodTiers: ctx.lodTiers } : {}),
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(ctx.onProgress
          ? {
              onProgress: (ev) => {
                ctx.onProgress?.(ev.phase, ev.label);
              },
            }
          : {}),
      });
      return compiled.receipt;
    },
  };
}

const MANIFEST_PATH = "src/assets.manifest.json";
type AssetSlot = ReturnType<typeof AssetsManifestSchema.parse>["slots"][number];
type SlotChange = { adopt: SlotAdoptionContext } | { revert: SlotRevertParams };

function slotGuard(host: StudioHostOpsContext, ctx: OpenProjectSession,
  request: SlotAdoptionContext | SlotRevertParams, owner?: string) {
  host.assertNotClosing(ctx);
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  if (host.getActiveProject() !== ctx || !sync || sync.workerEpoch !== request.workerEpoch ||
      sync.casVersion !== request.expectedCasVersion || sync.activeAttemptId !== (owner ?? null) ||
      sync.pendingSyncSourceRev !== null || sync.syncedCasVersion !== sync.casVersion) {
    throw new LedgerConflictError("Asset slot CAS, worker epoch or active attempt changed");
  }
  return sync;
}

async function copySlotFiles(candidateDir: string, targetDir: string, adoption: SlotAdoptionContext) {
  const expectedRoot = `assets/${adoption.track === "zero-blender" ? "env" : "blender"}/jobs/${adoption.slotId}/${adoption.jobKey}`;
  if (adoption.outputRelDir !== expectedRoot) throw new Error("Invalid asset job output root");
  const files = new Map<string, string | undefined>();
  for (const entry of adoption.entries) files.set(entry.glbRelPath, entry.glbSha256Hex);
  for (const rel of [adoption.blenderReceipt?.rawBlendRelPath, adoption.blenderReceipt?.rawGlbRelPath]) {
    if (rel && !files.has(rel)) files.set(rel, undefined);
  }
  if (adoption.environmentReceipt) {
    files.set(`${expectedRoot}/slot-manifest.json`, undefined);
    files.set(`${expectedRoot}/receipt.json`, undefined);
  }
  const source = createRestrictedWorkspaceOps(candidateDir, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
  const target = createRestrictedWorkspaceOps(targetDir, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
  for (const [rel, hash] of files) {
    if (!rel.startsWith(`${expectedRoot}/`)) throw new Error("Asset escaped job output root");
    const bytes = await source.readBytes(rel);
    if (!bytes.length || (hash && sha256Hex(bytes) !== hash.toLowerCase())) throw new Error(`Invalid asset SHA-256: ${rel}`);
    await target.writeBytes(rel, bytes);
  }
}

// Only mutate a leased staging workspace. Rollback metadata lives outside tracked source.
async function applySlotChange(ctx: OpenProjectSession, workspace: string, change: SlotChange) {
  const manager = ctx.assetProductionJobs!;
  const files = createRestrictedWorkspaceOps(workspace);
  const load = async <T>(rel: string) => readJsonFileOrNull<T>(
    await resolveWorkspacePath(workspace, rel, { allowMissingLeaf: true }));
  const now = new Date().toISOString();
  const adoptions = await load<PersistedSlotAdoptionsFile>(SLOT_ADOPTIONS_REL_PATH);
  const slots = { ...adoptions?.slots };
  const slotId = "adopt" in change ? change.adopt.slotId : change.revert.slotId;
  const current = slots[slotId];
  const raw = await load<ReturnType<typeof AssetsManifestSchema.parse>>(MANIFEST_PATH);
  if (raw) AssetsManifestSchema.parse(raw);
  const index = raw?.slots.findIndex(s => s.slotId === slotId) ?? -1;
  const slot = raw?.slots[index];
  const rollbackFile = path.join(ctx.canonicalWorkspaceDir, SLOT_ROLLBACKS_REL_PATH);
  await assertNoSymlinkPath(rollbackFile, { leaf: "file", allowMissing: true });
  const history = await readJsonFileOrNull<PersistedSlotRollbacksFile>(rollbackFile) ??
    { schemaVersion: 1, rollbacks: {} } as PersistedSlotRollbacksFile;
  let token: string;
  let updated: AssetSlot | undefined;
  if ("adopt" in change) {
    const adoption = change.adopt;
    const primary = adoption.entries.find(e => e.lodTier === "near-0-30m") ?? adoption.entries[0];
    if (!primary) throw new Error("Asset has no verified GLB");
    await copySlotFiles(manager.candidateDir, workspace, adoption);
    const adoptedPath = primary.glbRelPath;
    const adoptedHash = primary.glbSha256Hex;
    slots[slotId] = {
      slotId, jobId: adoption.jobId, jobKey: adoption.jobKey, track: adoption.track,
      outputRelDir: adoption.outputRelDir, artifactDigestHex: adoption.artifactDigestHex,
      primaryGlbRelPath: adoptedPath, entries: adoption.entries, adoptedAtIso: now,
    };
    if (slot) updated = { ...slot, adoptedPath, adoptedHash };
    token = `rb_${randomUUID()}`;
    history.rollbacks[token] = {
      token, slotId, previousSlotRecord: current ?? null, previousSlot: slot ?? null,
      jobKey: adoption.jobKey, adoptedPath, adoptedHash, createdAtIso: now,
    };
    // Prewrite the undo data. It is unreachable unless publication succeeds and
    // the manager associates the token with this specific job.
    await atomicWriteJsonFile(rollbackFile, history);
  } else {
    const { rollbackToken, primaryEntry, jobKey } = change.revert;
    token = rollbackToken;
    const undo = history.rollbacks[token];
    const pathAfter = undo?.adoptedPath ?? primaryEntry?.glbRelPath;
    const hashAfter = undo?.adoptedHash ?? primaryEntry?.glbSha256Hex;
    if (!undo || undo.token !== token || undo.slotId !== slotId || !current ||
        current.jobKey !== (undo.jobKey ?? jobKey) || current.jobKey !== jobKey ||
        current.primaryGlbRelPath !== pathAfter ||
        !current.entries.some(e => e.glbRelPath === pathAfter && e.glbSha256Hex === hashAfter)) {
      throw new LedgerConflictError("Rollback token does not match the current slot adoption");
    }
    const actual = await files.readBytes(current.primaryGlbRelPath, { maxFileBytes: MAX_BLENDER_OUTPUT_BYTES });
    if (sha256Hex(actual) !== hashAfter?.toLowerCase()) throw new LedgerConflictError("Adopted GLB has changed");
    const previous = undo.previousSlot ?? (undo.previousManifestRaw
      ? AssetsManifestSchema.parse(JSON.parse(undo.previousManifestRaw)).slots.find(s => s.slotId === slotId)
      : undefined);
    if (previous) {
      if (previous.slotId !== slotId || !slot || slot.adoptedPath !== pathAfter || slot.adoptedHash !== hashAfter) {
        throw new LedgerConflictError("Manifest slot has changed since adoption");
      }
      updated = previous;
    }
    if (undo.previousSlotRecord) slots[slotId] = undo.previousSlotRecord;
    else delete slots[slotId];
  }
  if (raw && updated) {
    raw.slots[index] = updated;
    AssetsManifestSchema.parse(raw);
    await files.writeText(MANIFEST_PATH, JSON.stringify(raw, null, 2) + "\n");
  }
  await files.writeText(SLOT_ADOPTIONS_REL_PATH, JSON.stringify({ schemaVersion: 1, slots, updatedAtIso: now }, null, 2) + "\n");
  return token;
}

async function publishSlotChange(host: StudioHostOpsContext, ctx: OpenProjectSession, change: SlotChange) {
  const request = "adopt" in change ? change.adopt : change.revert;
  const sync = slotGuard(host, ctx, request);
  const projectId = ctx.project.projectId;
  return host.trackProjectWrite(ctx, undefined, async abortController => {
    const { signal } = abortController;
    let token: string | undefined;
    const stage = async (dir: string, owner: string) =>
      withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
        signal.throwIfAborted();
        slotGuard(host, ctx, request, owner);
        token = await applySlotChange(ctx, dir, change);
      }, { signal });
    let result: TurnExecutionResult;
    if (sync.previewRev === null) {
      result = await updateBlankProjectConstraintsOp(host, ctx, sync.casVersion, stage, signal);
    } else {
      const session = createDeterministicStudioSession(ctx.ledger.getSessionSnapshot(projectId, sync.previewRev) ?? undefined);
      const summary = `${"adopt" in change ? "Adopt" : "Revert"} asset slot ${request.slotId}`;
      const now = Date.now();
      result = await host.runOrchestratedTurn({
        ctx, kind: "edit", abortController, turnToken: undefined, maxAiRepairRounds: 0,
        sessionOverride: {
          ...session,
          async run(req) {
            await stage(req.workspaceDir, req.attemptId);
            return {
              attemptId: req.attemptId, disposition: "settled", settled: true, cancelled: false,
              finalText: summary, inputTokens: 0, outputTokens: 0, costUsd: 0,
              provider: "pressmake-local", modelId: "asset-slot", snapshot: await session.exportSnapshot(),
            };
          },
        },
        command: {
          commandId: `slot-${randomUUID()}`, projectId, kind: "edit", prompt: summary,
          expectedRevision: sync.previewRev, expectedCasVersion: sync.casVersion, workerEpoch: sync.workerEpoch,
          createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 60_000).toISOString(),
        },
      });
    }
    if (!result.committed || result.workspaceSyncPending || !token) {
      throw new Error(result.errorMessage ?? "Asset slot publication did not finish syncing");
    }
    const nextCasVersion = sync.casVersion + 1;
    await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
      slotGuard(host, ctx, { ...request, expectedCasVersion: nextCasVersion });
      if ("revert" in change) {
        const file = path.join(ctx.canonicalWorkspaceDir, SLOT_ROLLBACKS_REL_PATH);
        const history = await readJsonFileOrNull<PersistedSlotRollbacksFile>(file);
        if (history) {
          delete history.rollbacks[change.revert.rollbackToken];
          await atomicWriteJsonFile(file, history);
        }
      }
    });
    return { nextCasVersion, rollbackToken: token };
  });
}

function createHostSlotAdoptionHandler(host: StudioHostOpsContext, ctx: OpenProjectSession): SlotAdoptionHandler {
  return {
    async adoptSlot(adopt) {
      try {
        return { adopted: true, ...await publishSlotChange(host, ctx, { adopt }) };
      } catch (error) {
        return { adopted: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async revertSlot(revert) {
      try {
        const { nextCasVersion } = await publishSlotChange(host, ctx, { revert });
        return { reverted: true, nextCasVersion };
      } catch (error) {
        return { reverted: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}

export function emitLiveStageProgressForProjectOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
  manager: CreationJobManager,
  opts?: {
    readonly attemptId?: string;
    readonly turnToken?: string;
    readonly elapsedMs?: number;
  },
): LiveStageProgressSnapshot {
  const activeAssetJobs = ctx.assetProductionJobs?.getActiveAssetJobSnapshots() ?? [];
  const elapsedMs =
    opts?.elapsedMs ??
    (ctx.activeCreationJob?.manager === manager
      ? Math.max(0, Date.now() - ctx.activeCreationJob.startedAtMs)
      : undefined);
  const snapshot = manager.buildLiveStageProgressSnapshot(activeAssetJobs, {
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  });
  if (host.getActiveProject() !== ctx || host.closingProjects.has(ctx) ||
      manager.getReceipt().projectId !== ctx.project.projectId ||
      (ctx.activeCreationJob && ctx.activeCreationJob.manager !== manager)) return snapshot;
  host.emit(
    {
      type: "live_stage_progress",
      snapshot,
    },
    opts?.attemptId,
    opts?.turnToken ?? ctx.activeCreationJob?.turnToken,
    ctx,
  );
  return snapshot;
}

export async function openOrGetAssetProductionJobManagerOp(
  host: StudioHostOpsContext,
  ctx: OpenProjectSession,
): Promise<AssetProductionJobManager> {
  const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  const liveCas = sync?.casVersion ?? 0;
  const liveEpoch = sync?.workerEpoch ?? 1;

  if (ctx.assetProductionJobs) {
    ctx.assetProductionJobs.setCurrentCasVersion(liveCas);
    return ctx.assetProductionJobs;
  }

  if (ctx.openingAssetJobs) return ctx.openingAssetJobs;
  const opening = openManager(host, ctx, liveCas, liveEpoch);
  ctx.openingAssetJobs = opening;
  try {
    return await opening;
  } finally {
    delete ctx.openingAssetJobs;
  }
}

async function openManager(host: StudioHostOpsContext, ctx: OpenProjectSession, liveCas: number, liveEpoch: number) {
  const candidateDir = path.join(ctx.canonicalWorkspaceDir, ".pressmake", "asset-jobs", "candidates");
  await assertNoSymlinkPath(candidateDir, { leaf: "directory", allowMissing: true });
  await mkdir(candidateDir, { recursive: true });
  const environmentCompiler =
    host.environmentAssetCompiler ?? createHostEnvironmentAssetCompiler();
  const slotAdoptionHandler = host.slotAdoptionHandlerFactory
    ? host.slotAdoptionHandlerFactory(ctx)
    : createHostSlotAdoptionHandler(host, ctx);

  const manager = await AssetProductionJobManager.open({
    projectDir: ctx.canonicalWorkspaceDir,
    candidateDir,
    ...(host.blenderExecutor ? { blenderExecutor: host.blenderExecutor } : {}),
    environmentCompiler,
    slotAdoptionHandler,
    initialCasVersion: liveCas,
    workerEpoch: liveEpoch,
    onProgress: () => {
      if (ctx.activeCreationJob) {
        try {
          emitLiveStageProgressForProjectOp(host, ctx, ctx.activeCreationJob.manager);
        } catch {
          // Isolate progress event emission failures
        }
      }
    },
  });
  host.assertNotClosing(ctx);
  manager.setCurrentCasVersion(liveCas);
  ctx.assetProductionJobs = manager;
  return manager;
}

function resolveNextResumeStageForReceipt(manager: CreationJobManager): DeepCreationStageId | undefined {
  const receipt = manager.getReceipt();
  const depthMode = receipt.depthMode ?? inferCreationDepthMode(receipt.originalPrompt);
  const budget = receipt.budget ?? defaultDeepCreationBudget(depthMode);
  const router = new StageModelRouter({
    depthMode,
    budget,
    assignments: [] as StageModelAssignment[],
  });
  return router.resumeFromReceipt(receipt).nextResumeStage;
}

function assertCurrentProject(
  host: StudioHostOpsContext, ctx: OpenProjectSession,
  req: GetCreationJobProgressRequest, signal: AbortSignal,
): void {
  signal.throwIfAborted();
  host.assertNotClosing(ctx);
  if (host.getActiveProject() !== ctx) throw new Error("Project session has changed");
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
}

export async function getCreationJobProgressOp(
  host: StudioHostOpsContext, rawReq: GetCreationJobProgressRequest | undefined, signal: AbortSignal,
): Promise<LiveStageProgressSnapshot | null> {
  const ctx = host.requireProject();
  const req = GetCreationJobProgressRequestSchema.parse(rawReq ?? {
    projectId: ctx.project.projectId, projectSessionId: ctx.projectSessionId,
  });
  assertCurrentProject(host, ctx, req, signal);
  const manager = ctx.activeCreationJob?.manager ?? await CreationJobManager.load(ctx.canonicalWorkspaceDir);
  assertCurrentProject(host, ctx, req, signal);
  if (!manager || manager.getReceipt().projectId !== req.projectId) return null;
  return manager.buildLiveStageProgressSnapshot(ctx.assetProductionJobs?.getActiveAssetJobSnapshots() ?? [],
    ctx.activeCreationJob?.manager === manager
      ? { elapsedMs: Math.max(0, Date.now() - ctx.activeCreationJob.startedAtMs) } : {});
}

type ScheduleResume = (
  manager: CreationJobManager, stage: DeepCreationStageId, ctx: OpenProjectSession,
) => Promise<LiveStageProgressSnapshot>;

async function controlCreationJob(
  host: StudioHostOpsContext, req: PauseCreationJobRequest, signal: AbortSignal,
  action: "pause" | "resume" | "cancel", schedule?: ScheduleResume,
): Promise<CreationJobControlResult> {
  const ctx = host.requireProject();
  const assertCurrent = () => assertCurrentProject(host, ctx, req, signal);
  assertCurrent();
  const entry = ctx.activeCreationJob;
  const turn = host.getActiveTurnCtx();
  const expectedId = req.jobId ?? entry?.manager.getReceipt().jobId ??
    (await CreationJobManager.load(ctx.canonicalWorkspaceDir))?.getReceipt().jobId;
  const fail = (reason: string): CreationJobControlResult => ({ ok: false, reason, resumable: false });
  const locked = <T>(fn: () => Promise<T>) =>
    withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, fn, { signal });
  const loadCurrent = async () => {
    const disk = await CreationJobManager.load(ctx.canonicalWorkspaceDir);
    assertCurrent();
    const receipt = disk?.getReceipt();
    if (receipt?.jobId !== expectedId || (receipt && receipt.projectId !== req.projectId) ||
        (ctx.activeCreationJob && ctx.activeCreationJob !== entry) ||
        (host.getActiveTurnCtx() && host.getActiveTurnCtx() !== turn) ||
        (entry && entry.manager.getReceipt().jobId !== expectedId)) return undefined;
    return ctx.activeCreationJob?.manager ?? disk;
  };
  const emit = (manager: CreationJobManager) => {
    assertCurrent();
    if (manager.getReceipt().jobId !== expectedId) throw new Error("Creation job changed");
    const snapshot = emitLiveStageProgressForProjectOp(host, ctx, manager,
      req.turnToken ? { turnToken: req.turnToken } : {});
    return { ok: true, jobId: snapshot.jobId, paused: snapshot.paused,
      resumable: snapshot.resumable, snapshot };
  };
  const decision = await locked(async () => {
    const manager = await loadCurrent();
    if (manager === undefined) return fail("Creation job ID or active attempt mismatch");
    if (req.turnToken && req.turnToken !== (ctx.activeCreationJob?.turnToken ?? host.getActiveTurnCtx()?.turnToken)) {
      return fail("Creation job turnToken mismatch");
    }
    if (manager && turn && !entry) return fail("Active turn does not own this creation job");
    if (manager && isTerminalCreationJob(manager.getReceipt())) return fail("Creation job has ended");
    if (action === "cancel") {
      const assets = ctx.assetProductionJobs;
      if (!manager && !turn && !assets?.hasPendingBatches()) return fail("No active creation job");
      // Never hold the filesystem lock while waiting for the orchestrator to release its lease.
      const drain = assets?.cancelAndWait();
      const stopped = turn && host.getActiveTurnCtx() === turn
        ? host.cancelActiveTurn({ projectId: req.projectId, projectSessionId: ctx.projectSessionId,
            ...(turn.turnToken ? { turnToken: turn.turnToken } : {}) })
        : undefined;
      // Visual review can still own the outer project write after the SQL turn settled.
      const owner = entry?.owner;
      if (owner && !turn) owner.abortController.abort();
      return { drain: Promise.all([drain, stopped, owner?.settledPromise.catch(() => {})]) };
    }
    if (!manager) return fail("No persisted creation job");
    const active = ctx.activeCreationJob;
    if (action === "pause") {
      await manager.pauseJob(req.reason);
      if (active) {
        active.pauseRequested = true;
        if (req.reason) active.pauseReason = req.reason;
        active.router?.pause(req.reason);
      }
      return emit(manager);
    }
    if (!manager.getReceipt().paused) return fail("Creation job is not paused");
    const stage = resolveNextResumeStageForReceipt(manager);
    if (!stage) return fail("No unfinished stage");
    if (!active || !turn || turn.state.sqlCommitted) {
      return { manager, stage, boundary: active?.owner?.settledPromise };
    }
    await manager.resumeJob();
    active.pauseRequested = false;
    delete active.pauseReason;
    active.router?.resume();
    return { ...emit(manager), nextResumeStage: stage };
  });
  if ("drain" in decision) {
    await decision.drain;
    return locked(async () => {
      const manager = await loadCurrent();
      if (manager === undefined) return fail("Creation job changed during cancellation");
      if (!manager) return { ok: true, cancelled: true, paused: false, resumable: false, snapshot: null };
      if (isTerminalCreationJob(manager.getReceipt())) return fail("Creation job has ended");
      await manager.cancelJob(req.reason ?? "Cancelled by creator");
      return { ...emit(manager), cancelled: true };
    });
  }
  if ("manager" in decision) {
    assertCurrent();
    try {
      await decision.boundary;
      assertCurrent();
      const snapshot = await schedule!(decision.manager, decision.stage, ctx);
      assertCurrent();
      if (snapshot.jobId !== expectedId || snapshot.paused) return fail("Resume did not start");
      return { ok: true, jobId: snapshot.jobId, paused: false, resumable: snapshot.resumable,
        nextResumeStage: decision.stage, snapshot };
    } catch (error) {
      assertCurrent();
      return fail(error instanceof Error ? error.message : String(error));
    }
  }
  return decision;
}

export function pauseCreationJobOp(host: StudioHostOpsContext, rawReq: PauseCreationJobRequest, signal: AbortSignal) {
  return controlCreationJob(host, PauseCreationJobRequestSchema.parse(rawReq), signal, "pause");
}

export function resumeCreationJobOp(
  host: StudioHostOpsContext, rawReq: ResumeCreationJobRequest, signal: AbortSignal, schedule: ScheduleResume,
) {
  return controlCreationJob(host, ResumeCreationJobRequestSchema.parse(rawReq), signal, "resume", schedule);
}

export function cancelCreationJobOp(host: StudioHostOpsContext, rawReq: CancelCreationJobRequest, signal: AbortSignal) {
  return controlCreationJob(host, CancelCreationJobRequestSchema.parse(rawReq), signal, "cancel");
}

export function registerActiveCreationJob(
  ctx: OpenProjectSession,
  entry: ActiveCreationJobEntry,
): () => void {
  ctx.activeCreationJob = entry;
  return () => {
    if (ctx.activeCreationJob === entry) {
      delete ctx.activeCreationJob;
    }
  };
}

export interface DeepStageTurnContext {
  readonly manager: CreationJobManager;
  readonly router: StageModelRouter;
  readonly depthMode: CreationDepthMode;
  readonly stage: DeepCreationStageId;
  readonly stageRouting: CodingStageRoutingContext;
  readonly produceAsset: (spec: AssetProductionJobSpec, workspace: string) => Promise<PersistedAssetJobRecord>;
  readonly recordStageReceipt: (receipt: StageExecutionReceipt) => void;
  readonly flushStageReceipts: (result: TurnExecutionResult) => Promise<void>;
  readonly emitProgress: (attemptId?: string) => LiveStageProgressSnapshot;
  readonly isPausedAtStageBoundary: () => boolean;
  readonly dispose: () => void;
}

export interface PrepareDeepStageTurnRoutingParams {
  readonly host: StudioHostOpsContext;
  readonly ctx: OpenProjectSession;
  readonly depthMode: CreationDepthMode;
  readonly originalPrompt: string;
  readonly isInitialCreate: boolean;
  readonly attemptId: string;
  readonly expectedRevision: number;
  readonly expectedCasVersion: number;
  readonly workerEpoch: number;
  readonly resumeJobId?: string;
  readonly turnToken?: string;
  readonly sealedArtifact?: SealedArtifactSummary;
  readonly stageOverride?: DeepCreationStageId;
  readonly stageAssignments?: Partial<Record<DeepCreationStageId, StageModelAssignment>>;
  readonly preferredProviderId?: string;
  readonly preferredModelId?: string;
  readonly signal?: AbortSignal;
}

/**
 * Prepares a deep-creation stage boundary (`auto-refine` / `deep-aaa`) for a real StudioHost turn:
 * - Resumes a paused/in-progress `CreationJobManager` from disk or starts a new job with budget
 * - Builds bounded stage context via `buildStageBoundedContext` (never dumping full chat transcripts)
 * - Probes read-only `blenderCapability` from the host's controlled `blenderExecutor`
 * - Wires real-time `StageExecutionReceipt` persistence (with `assertHonestStageReceipts`) and
 *   `live_stage_progress` event emission to Workbench
 */
export async function prepareDeepStageTurnRoutingOp(
  params: PrepareDeepStageTurnRoutingParams,
): Promise<DeepStageTurnContext> {
  const { host, ctx, depthMode, originalPrompt, isInitialCreate, turnToken } = params;
  const { attemptId, expectedRevision, expectedCasVersion, workerEpoch } = params;
  const projectId = ctx.project.projectId;
  const sessionId = ctx.projectSessionId;
  const ownsAttempt = () => {
    if (params.signal?.aborted || host.getActiveProject() !== ctx || host.closingProjects.has(ctx) ||
        ctx.project.projectId !== projectId || ctx.projectSessionId !== sessionId) return false;
    const sync = ctx.ledger.getProjectSyncState(projectId);
    return sync?.activeAttemptId === attemptId && sync.workerEpoch === workerEpoch &&
      sync.casVersion === expectedCasVersion && (sync.previewRev ?? 0) === expectedRevision;
  };
  let blenderCapability: BlenderCapabilityReport | undefined;
  try {
    blenderCapability = await host.blenderExecutor?.probeCapabilities({
      verifySandbox: false, ...(params.signal ? { signal: params.signal } : {}),
    });
  } catch {
    // A missing Blender installation still permits the offline track.
  }
  const manager = await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
    const existing = await CreationJobManager.load(ctx.canonicalWorkspaceDir);
    const receipt = existing?.getReceipt();
    if (!ownsAttempt() || (receipt && receipt.projectId !== projectId)) {
      throw new LedgerConflictError("Creation job attempt lost write authority");
    }
    if (params.resumeJobId && (receipt?.jobId !== params.resumeJobId || !receipt.paused ||
        isTerminalCreationJob(receipt) || (existing && resolveNextResumeStageForReceipt(existing) !== params.stageOverride))) {
      throw new LedgerConflictError("Paused job or resume stage changed");
    }
    if (existing && receipt && !isTerminalCreationJob(receipt)) {
      if (receipt.depthMode !== depthMode) {
        await existing.configureDepthMode({ depthMode, casGuard: ownsAttempt });
      }
      if (receipt.paused) await existing.resumeJob({ casGuard: ownsAttempt });
      return existing;
    }
    const gaps = detectHardRequirementGaps(originalPrompt, {
      ...(ctx.project.engineId === "three-3d" ? { activeBackend: "webgl2" } : {}),
    });
    const started = await CreationJobManager.start(ctx.canonicalWorkspaceDir, {
      projectId, originalPrompt, hardConstraints: gaps.hardConstraints, unmetRequirements: gaps.unmetRequirements,
    });
    await started.configureDepthMode({ depthMode, casGuard: ownsAttempt });
    return started;
  }, params.signal ? { signal: params.signal } : undefined);
  const budget = manager.getReceipt().budget ?? defaultDeepCreationBudget(depthMode);
  let resumedNextStage: DeepCreationStageId | undefined;
  const assignmentsList: StageModelAssignment[] = params.stageAssignments
    ? Object.values(params.stageAssignments).filter(
        (entry): entry is StageModelAssignment => Boolean(entry),
      )
    : [];
  const router = new StageModelRouter({
    depthMode,
    budget,
    assignments: assignmentsList,
  });
  const receipt = manager.getReceipt();
  if ((receipt.stageReceipts?.length ?? 0) > 0) {
    resumedNextStage = router.resumeFromReceipt(receipt).nextResumeStage;
  }

  const stage: DeepCreationStageId =
    params.stageOverride ??
    resumedNextStage ??
    (isInitialCreate ? "bootstrap-playable" : "targeted-refinement");

  const boundedTargetDefects: VisualCriticDefect[] = receipt.openDefects.slice(0, 2).map(
    (defect: VisualReviewDefect, idx: number) => {
      const dimensionMap: Record<VisualReviewDefect["category"], VisualCriticDimensionId> = {
        composition_depth: "composition_spatial_depth",
        geometry_scale: "geometry_proportion",
        lighting_pbr_reflection: "lighting_pbr_reflections",
        atmosphere_palette: "atmosphere_color_cohesion",
        motion_camera: "motion_camera_craft",
        gameplay_readability: "gameplay_readability",
        brief_requirement_gap: "gameplay_readability",
      };
      return {
        defectId: defect.id ?? `open-defect-${idx + 1}`,
        severity: defect.severity === "critical" ? "blocker" : defect.severity,
        dimension: dimensionMap[defect.category],
        frameIds: [defect.frameRef],
        regionHint: defect.regionHint,
        observedProblem: defect.summary ?? defect.requirementGap ?? defect.reproducibleCheck,
        targetSlotOrModule: defect.regionHint.slice(0, 200),
        reproducibleCheck: defect.reproducibleCheck,
      };
    },
  );

  const boundedContext = buildStageBoundedContext({
    stage,
    originalPrompt: receipt.originalPrompt || originalPrompt,
    hardConstraints: receipt.hardConstraints,
    ...(params.sealedArtifact ? { sealedArtifact: params.sealedArtifact } : {}),
    ...(boundedTargetDefects.length > 0 ? { targetDefects: boundedTargetDefects } : {}),
  });

  const stageAssignment = params.stageAssignments?.[stage] ?? router.getPrimaryAssignment(stage);
  const stageRouting: CodingStageRoutingContext = {
    stage,
    depthMode,
    deepCreationBudget: budget,
    ...(stageAssignment ? { stageAssignment } : {}),
    ...(params.stageAssignments ? { stageAssignments: params.stageAssignments } : {}),
    ...(params.preferredProviderId ? { preferredProviderId: params.preferredProviderId } : {}),
    ...(params.preferredModelId ? { preferredModelId: params.preferredModelId } : {}),
    ...(blenderCapability ? { blenderCapability } : {}),
    boundedContextPrompt: boundedContext.promptText,
  };

  const owner = [...host.pendingWrites].find(write => write.ctx === ctx &&
    write.writesProject && write.abortController.signal === params.signal);
  const entry: ActiveCreationJobEntry = {
    attemptId,
    ...(owner ? { owner } : {}),
    manager,
    router,
    ...(turnToken ? { turnToken } : {}),
    pauseRequested: false,
    startedAtMs: Date.now(),
  };
  const unregister = registerActiveCreationJob(ctx, entry);
  const startingReceipt = StageExecutionReceiptSchema.parse({
    stage, status: "running",
    assignedProviderId: stageAssignment?.providerId ?? params.preferredProviderId ?? "unassigned",
    assignedModelId: stageAssignment?.modelId ?? params.preferredModelId ?? "unassigned",
    wallTimeMs: 0, updatedAtIso: new Date().toISOString(),
  });
  try {
    await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
      if (!ownsAttempt() || ctx.activeCreationJob !== entry || isTerminalCreationJob(manager.getReceipt())) {
        throw new LedgerConflictError("Stage lost its attempt");
      }
      if (!manager.getReceipt().paused) await manager.recordStageReceipt(startingReceipt);
    }, params.signal ? { signal: params.signal } : undefined);
  } catch (error) {
    unregister();
    throw error;
  }

  // Provider telemetry is provisional until the host seals this attempt.
  let lastReceipt: StageExecutionReceipt | undefined;
  const emitProgress = (attemptId?: string): LiveStageProgressSnapshot =>
    emitLiveStageProgressForProjectOp(host, ctx, manager, {
      ...(attemptId ? { attemptId } : {}),
      ...(turnToken ? { turnToken } : {}),
    });

  const recordStageReceipt = (rawReceipt: StageExecutionReceipt): void => {
    const parsed = StageExecutionReceiptSchema.parse(rawReceipt);
    assertHonestStageReceipts([parsed]);
    if (parsed.stage === stage && ctx.activeCreationJob === entry) lastReceipt = parsed;
  };

  const staged = new Map<string, { jobKey: string; token: string }>();
  async function produceAsset(spec: AssetProductionJobSpec, workspace: string) {
    if (!ownsAttempt() || ctx.activeCreationJob !== entry || workspace === ctx.canonicalWorkspaceDir) {
      throw new LedgerConflictError("Asset production requires the active isolated attempt");
    }
    const jobs = await host.getAssetProductionJobManager();
    const batch = await jobs.runBatch([spec], {
      adoptOnComplete: false, verifySandbox: true, ...(params.signal ? { signal: params.signal } : {}),
    });
    const job = batch.records[0];
    if (!job?.artifactDigestHex || (job.status !== "completed" && job.status !== "reused_cache")) {
      throw new Error(job?.errorMessage || "Asset production did not complete");
    }
    const { blenderReceipt, environmentReceipt, ...record } = job;
    const adopt: SlotAdoptionContext = {
      ...record, artifactDigestHex: job.artifactDigestHex, workerEpoch, expectedCasVersion,
      ...(blenderReceipt ? { blenderReceipt } : {}),
      ...(environmentReceipt ? { environmentReceipt } : {}),
    };
    await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
      if (!ownsAttempt() || ctx.activeCreationJob !== entry) throw new LedgerConflictError("Asset attempt changed");
      slotGuard(host, ctx, adopt, attemptId);
      const token = await applySlotChange(ctx, workspace, { adopt });
      staged.set(job.slotId, { jobKey: job.jobKey, token });
    }, params.signal ? { signal: params.signal } : undefined);
    return job;
  }

  const flushStageReceipts = async (result: TurnExecutionResult) => {
    const reported = lastReceipt ?? startingReceipt;
    if (result.replayed || result.attemptId !== attemptId) return;
    await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
      const disk = await CreationJobManager.load(ctx.canonicalWorkspaceDir);
      const sync = ctx.ledger.getProjectSyncState(projectId);
      if (host.getActiveProject() !== ctx || host.closingProjects.has(ctx) ||
          ctx.projectSessionId !== sessionId || ctx.activeCreationJob !== entry ||
          disk?.getReceipt().jobId !== receipt.jobId || isTerminalCreationJob(disk.getReceipt()) ||
          !sync || sync.workerEpoch !== workerEpoch ||
          (sync.activeAttemptId !== null && sync.activeAttemptId !== attemptId) ||
          sync.casVersion !== (result.publication?.casVersion ?? expectedCasVersion) ||
          (sync.previewRev ?? 0) !== (result.revision?.revision ?? expectedRevision)) return;
      if (staged.size && result.committed && result.revision && !result.workspaceSyncPending) {
        const bytes = await ctx.store.readSourceFile(result.revision.sourceRev, SLOT_ADOPTIONS_REL_PATH);
        const adopted: PersistedSlotAdoptionsFile | null = bytes ? JSON.parse(bytes.toString()) : null;
        for (const [slot, { jobKey, token }] of staged) {
          if (adopted?.slots[slot]?.jobKey === jobKey) {
            await ctx.assetProductionJobs?.confirmStagedAdoption(jobKey, token, sync.casVersion);
          }
        }
      }
      const { artifactDigestHex: _untrusted, unmetNote, ...telemetry } = reported;
      let status = reported.status;
      const revision = result.revision;
      const proof = result.evidence;
      if (status === "completed" || status === "pending" || status === "running") {
        if (!result.committed || !revision || !result.publication || params.signal?.aborted) {
          status = result.errorCode === "CANCELLED" ? "cancelled" : "failed";
        } else {
          let proven = false;
          if (proof?.promotable && proof.artifactDigestHex === revision.artifactDigestHex) {
            if (stage === "final-ship-gate") {
              proven = proof.verificationTrack === "full_gate" && !proof.needsFullShipCheck &&
                proof.visualDeliveryStatus === "visual_passed";
            } else if (stage === "visual-critic") {
              proven = proof.visualDeliveryStatus === "visual_passed";
            } else if (revision.sourceRev !== result.publication.baseSourceRev) {
              const [before, after] = await Promise.all([
                ctx.store.openSourceSnapshot(result.publication.baseSourceRev),
                ctx.store.openSourceSnapshot(revision.sourceRev),
              ]);
              const prior = new Map(before.files.map(file => [file.path, file.sha256Hex]));
              proven = after.files.some(file =>
                file.bytes > 0 && prior.get(file.path) !== file.sha256Hex &&
                (stage === "asset-production"
                  ? /^assets\/.+\.(glb|gltf|png|jpe?g|webp|ogg|mp3|wav)$/i.test(file.path)
                  : /^(src|assets)\//.test(file.path) && file.path !== "assets/slot-adoptions.json"));
            }
          }
          status = proven && (reported.actualModelId || reported.wallTimeMs > 0) ? "completed" : "pending";
        }
      }
      await manager.recordStageReceipt({
        ...telemetry, status, updatedAtIso: new Date().toISOString(),
        ...(status === "completed" ? { artifactDigestHex: revision!.artifactDigestHex }
          : { unmetNote: (result.errorMessage || unmetNote || "Awaiting verified stage output").slice(0, 500) }),
      });
    });
  };

  return {
    manager,
    router,
    depthMode,
    stage,
    stageRouting,
    produceAsset,
    recordStageReceipt,
    flushStageReceipts,
    emitProgress,
    isPausedAtStageBoundary: () =>
      Boolean(entry.pauseRequested || router.isPaused() || manager.getReceipt().paused),
    dispose: unregister,
  };
}
