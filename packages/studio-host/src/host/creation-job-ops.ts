import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ENVIRONMENT_ASSET_COMPILER_VERSION,
  LedgerConflictError,
  compileEnvironmentAssetOrder,
  resolveWorkspacePath,
  withExclusiveWorkspaceLock,
} from "@pressmake/core";
import {
  AssetsManifestSchema,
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
  type SlotAdoptionResult,
  type SlotRevertParams,
  type SlotRevertResult,
} from "../director/asset-production-jobs.js";
import { CreationJobManager, detectHardRequirementGaps } from "../director/creation-job.js";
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
  readonly previousManifestRaw: string | null;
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

/**
 * Production `SlotAdoptionHandler` backed by the project's SQLite ledger CAS + `workerEpoch`
 * and workspace exclusive locking. Re-verifies every entry SHA-256 on disk inside the lock
 * before updating `assets/slot-adoptions.json` (and matching `src/assets.manifest.json` slots)
 * and advancing CAS.
 */
export function createHostSlotAdoptionHandler(ctx: OpenProjectSession): SlotAdoptionHandler {
  const adoptionsAbsPath = path.join(ctx.canonicalWorkspaceDir, SLOT_ADOPTIONS_REL_PATH);
  const rollbacksAbsPath = path.join(ctx.canonicalWorkspaceDir, SLOT_ROLLBACKS_REL_PATH);
  const manifestAbsPath = path.join(ctx.canonicalWorkspaceDir, "src", "assets.manifest.json");

  return {
    async adoptSlot(adoptCtx: SlotAdoptionContext): Promise<SlotAdoptionResult> {
      return withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
        const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
        if (!sync) {
          return { adopted: false, reason: `Project not found in ledger: ${ctx.project.projectId}` };
        }
        if (sync.workerEpoch !== adoptCtx.workerEpoch) {
          return {
            adopted: false,
            reason: `Stale workerEpoch on slot "${adoptCtx.slotId}": expected ${adoptCtx.workerEpoch}, current ${sync.workerEpoch}`,
          };
        }
        if (sync.casVersion !== adoptCtx.expectedCasVersion) {
          return {
            adopted: false,
            reason: `CAS version conflict on slot "${adoptCtx.slotId}": expected ${adoptCtx.expectedCasVersion}, current ${sync.casVersion}`,
          };
        }

        const canonicalRoot = await realpath(ctx.canonicalWorkspaceDir).catch(() =>
          path.resolve(ctx.canonicalWorkspaceDir),
        );
        const expectedPrefix = `${normalizePosixRel(adoptCtx.outputRelDir)}/`;

        for (const entry of adoptCtx.entries) {
          const normalizedRel = normalizePosixRel(entry.glbRelPath);
          if (!normalizedRel.startsWith(expectedPrefix)) {
            return {
              adopted: false,
              reason: `Asset entry "${entry.glbRelPath}" escapes output root "${adoptCtx.outputRelDir}"`,
            };
          }
          let absPath: string;
          try {
            absPath = await resolveWorkspacePath(ctx.canonicalWorkspaceDir, normalizedRel);
          } catch (err) {
            return {
              adopted: false,
              reason: `Invalid asset path "${entry.glbRelPath}": ${err instanceof Error ? err.message : String(err)}`,
            };
          }
          try {
            const st = await lstat(absPath);
            if (!st.isFile() || st.isSymbolicLink()) {
              return {
                adopted: false,
                reason: `Asset file "${entry.glbRelPath}" is not a regular file`,
              };
            }
            const resolvedReal = await realpath(absPath);
            const relCheck = path.relative(canonicalRoot, resolvedReal);
            if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
              return {
                adopted: false,
                reason: `Asset file "${entry.glbRelPath}" resolves outside workspace root`,
              };
            }
            const bytes = await readFile(absPath);
            const actualSha = sha256Hex(bytes);
            if (actualSha.toLowerCase() !== entry.glbSha256Hex.toLowerCase()) {
              return {
                adopted: false,
                reason: `Asset SHA-256 mismatch for "${entry.glbRelPath}": expected ${entry.glbSha256Hex}, got ${actualSha}`,
              };
            }
          } catch (err) {
            return {
              adopted: false,
              reason: `Asset file "${entry.glbRelPath}" unavailable on disk: ${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }

        const primaryEntry =
          adoptCtx.entries.find((e) => e.lodTier === "near-0-30m") ?? adoptCtx.entries[0];
        if (!primaryEntry) {
          return { adopted: false, reason: `Slot "${adoptCtx.slotId}" has no GLB entries to adopt` };
        }

        const nowIso = new Date().toISOString();
        const existingAdoptions = (await readJsonFileOrNull<PersistedSlotAdoptionsFile>(adoptionsAbsPath)) ?? {
          schemaVersion: 1 as const,
          slots: {},
          updatedAtIso: nowIso,
        };
        const previousSlotRecord = existingAdoptions.slots[adoptCtx.slotId] ?? null;

        let previousManifestRaw: string | null = null;
        let nextManifestRaw: string | null = null;
        try {
          const rawManifest = await readFile(manifestAbsPath, "utf8");
          const parsedManifest = AssetsManifestSchema.safeParse(JSON.parse(rawManifest));
          if (parsedManifest.success) {
            const slotIdx = parsedManifest.data.slots.findIndex((s) => s.slotId === adoptCtx.slotId);
            if (slotIdx >= 0) {
              previousManifestRaw = rawManifest;
              const updatedSlots = [...parsedManifest.data.slots];
              const existingSlot = updatedSlots[slotIdx]!;
              updatedSlots[slotIdx] = {
                ...existingSlot,
                adoptedPath: normalizePosixRel(primaryEntry.glbRelPath),
                adoptedHash: primaryEntry.glbSha256Hex,
              };
              nextManifestRaw = `${JSON.stringify({ ...parsedManifest.data, slots: updatedSlots }, null, 2)}\n`;
            }
          }
        } catch {
          // Optional manifest update: projects without a pre-declared matching slot still record slot-adoptions.json
        }

        const rollbackToken = `rb_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const existingRollbacks = (await readJsonFileOrNull<PersistedSlotRollbacksFile>(rollbacksAbsPath)) ?? {
          schemaVersion: 1 as const,
          rollbacks: {},
        };

        const nextAdoptions: PersistedSlotAdoptionsFile = {
          schemaVersion: 1,
          slots: {
            ...existingAdoptions.slots,
            [adoptCtx.slotId]: {
              slotId: adoptCtx.slotId,
              jobId: adoptCtx.jobId,
              jobKey: adoptCtx.jobKey,
              track: adoptCtx.track,
              outputRelDir: normalizePosixRel(adoptCtx.outputRelDir),
              artifactDigestHex: adoptCtx.artifactDigestHex,
              primaryGlbRelPath: normalizePosixRel(primaryEntry.glbRelPath),
              entries: [...adoptCtx.entries],
              adoptedAtIso: nowIso,
            },
          },
          updatedAtIso: nowIso,
        };
        const nextRollbacks: PersistedSlotRollbacksFile = {
          schemaVersion: 1,
          rollbacks: {
            ...existingRollbacks.rollbacks,
            [rollbackToken]: {
              token: rollbackToken,
              slotId: adoptCtx.slotId,
              previousSlotRecord,
              previousManifestRaw,
              createdAtIso: nowIso,
            },
          },
        };

        let nextCasVersion = sync.casVersion;
        if (sync.activeAttemptId === null) {
          try {
            const advanced = ctx.ledger.advanceAssetSlotAdoptionCas({
              projectId: ctx.project.projectId,
              expectedCasVersion: adoptCtx.expectedCasVersion,
              expectedWorkerEpoch: adoptCtx.workerEpoch,
            });
            nextCasVersion = advanced.nextCasVersion;
          } catch (err) {
            if (err instanceof LedgerConflictError) {
              return { adopted: false, reason: err.message };
            }
            throw err;
          }
        }

        await atomicWriteJsonFile(rollbacksAbsPath, nextRollbacks);
        await atomicWriteJsonFile(adoptionsAbsPath, nextAdoptions);
        if (nextManifestRaw !== null) {
          const tmpManifest = `${manifestAbsPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
          await writeFile(tmpManifest, nextManifestRaw, "utf8");
          await rename(tmpManifest, manifestAbsPath);
        }

        return {
          adopted: true,
          nextCasVersion,
          rollbackToken,
        };
      });
    },

    async revertSlot(params: SlotRevertParams): Promise<SlotRevertResult> {
      return withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
        const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
        if (!sync) {
          return { reverted: false, reason: `Project not found in ledger: ${ctx.project.projectId}` };
        }
        if (sync.workerEpoch !== params.workerEpoch) {
          return {
            reverted: false,
            reason: `Stale workerEpoch reverting slot "${params.slotId}": expected ${params.workerEpoch}, current ${sync.workerEpoch}`,
          };
        }
        if (sync.casVersion !== params.expectedCasVersion) {
          return {
            reverted: false,
            reason: `CAS version conflict reverting slot "${params.slotId}": expected ${params.expectedCasVersion}, current ${sync.casVersion}`,
          };
        }

        const existingRollbacks = await readJsonFileOrNull<PersistedSlotRollbacksFile>(rollbacksAbsPath);
        const rollback = existingRollbacks?.rollbacks?.[params.rollbackToken];
        if (!rollback || rollback.slotId !== params.slotId) {
          return { reverted: false, reason: `Rollback token "${params.rollbackToken}" not found for slot "${params.slotId}"` };
        }

        let nextCasVersion = sync.casVersion;
        if (sync.activeAttemptId === null) {
          try {
            const advanced = ctx.ledger.advanceAssetSlotAdoptionCas({
              projectId: ctx.project.projectId,
              expectedCasVersion: params.expectedCasVersion,
              expectedWorkerEpoch: params.workerEpoch,
            });
            nextCasVersion = advanced.nextCasVersion;
          } catch (err) {
            if (err instanceof LedgerConflictError) {
              return { reverted: false, reason: err.message };
            }
            throw err;
          }
        }

        const nowIso = new Date().toISOString();
        const existingAdoptions = (await readJsonFileOrNull<PersistedSlotAdoptionsFile>(adoptionsAbsPath)) ?? {
          schemaVersion: 1 as const,
          slots: {},
          updatedAtIso: nowIso,
        };
        const nextSlots = { ...existingAdoptions.slots };
        if (rollback.previousSlotRecord) {
          nextSlots[params.slotId] = rollback.previousSlotRecord;
        } else {
          delete nextSlots[params.slotId];
        }
        await atomicWriteJsonFile(adoptionsAbsPath, {
          schemaVersion: 1,
          slots: nextSlots,
          updatedAtIso: nowIso,
        });

        if (rollback.previousManifestRaw !== null) {
          const tmpManifest = `${manifestAbsPath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
          await writeFile(tmpManifest, rollback.previousManifestRaw, "utf8");
          await rename(tmpManifest, manifestAbsPath);
        }

        return { reverted: true, nextCasVersion };
      });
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
  host.emit(
    {
      type: "live_stage_progress",
      snapshot,
    },
    opts?.attemptId,
    opts?.turnToken ?? ctx.activeCreationJob?.turnToken,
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

  const environmentCompiler =
    host.environmentAssetCompiler ?? createHostEnvironmentAssetCompiler();
  const slotAdoptionHandler = host.slotAdoptionHandlerFactory
    ? host.slotAdoptionHandlerFactory(ctx)
    : createHostSlotAdoptionHandler(ctx);

  const manager = await AssetProductionJobManager.open({
    projectDir: ctx.canonicalWorkspaceDir,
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

export async function getCreationJobProgressOp(
  host: StudioHostOpsContext,
  rawReq?: GetCreationJobProgressRequest,
): Promise<LiveStageProgressSnapshot | null> {
  const req = rawReq ? GetCreationJobProgressRequestSchema.parse(rawReq) : undefined;
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  if (req) {
    host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  }

  const manager =
    ctx.activeCreationJob?.manager ??
    (await CreationJobManager.load(ctx.canonicalWorkspaceDir));
  if (!manager) return null;

  const activeAssetJobs = ctx.assetProductionJobs?.getActiveAssetJobSnapshots() ?? [];
  const elapsedMs =
    ctx.activeCreationJob?.manager === manager
      ? Math.max(0, Date.now() - ctx.activeCreationJob.startedAtMs)
      : undefined;
  return manager.buildLiveStageProgressSnapshot(activeAssetJobs, {
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
  });
}

export async function pauseCreationJobOp(
  host: StudioHostOpsContext,
  rawReq: PauseCreationJobRequest,
): Promise<CreationJobControlResult> {
  const req = PauseCreationJobRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const activeEntry = ctx.activeCreationJob;
  if (req.turnToken && activeEntry?.turnToken && activeEntry.turnToken !== req.turnToken) {
    return {
      ok: false,
      paused: false,
      reason: `Creation job turnToken mismatch (active="${activeEntry.turnToken}", requested="${req.turnToken}")`,
    };
  }

  const manager = activeEntry?.manager ?? (await CreationJobManager.load(ctx.canonicalWorkspaceDir));
  if (!manager) {
    return {
      ok: false,
      paused: false,
      reason: "No creation job exists for the active project.",
    };
  }

  const currentReceipt = manager.getReceipt();
  if (req.jobId && currentReceipt.jobId !== req.jobId) {
    return {
      ok: false,
      paused: false,
      jobId: currentReceipt.jobId,
      reason: `Creation job ID mismatch (active="${currentReceipt.jobId}", requested="${req.jobId}")`,
    };
  }
  if (currentReceipt.stage === "deliverable") {
    return {
      ok: false,
      paused: false,
      jobId: currentReceipt.jobId,
      resumable: false,
      reason: "Creation job is already delivered and cannot be paused.",
    };
  }

  await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
    await manager.pauseJob(req.reason);
  });

  if (activeEntry && activeEntry.manager === manager) {
    activeEntry.pauseRequested = true;
    if (req.reason) activeEntry.pauseReason = req.reason;
    activeEntry.router?.pause(req.reason);
  }

  const snapshot = emitLiveStageProgressForProjectOp(host, ctx, manager, {
    ...(req.turnToken ? { turnToken: req.turnToken } : {}),
  });
  return {
    ok: true,
    jobId: snapshot.jobId,
    paused: true,
    resumable: snapshot.resumable,
    snapshot,
  };
}

export async function resumeCreationJobOp(
  host: StudioHostOpsContext,
  rawReq: ResumeCreationJobRequest,
): Promise<CreationJobControlResult> {
  const req = ResumeCreationJobRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const activeEntry = ctx.activeCreationJob;
  if (req.turnToken && activeEntry?.turnToken && activeEntry.turnToken !== req.turnToken) {
    return {
      ok: false,
      paused: false,
      reason: `Creation job turnToken mismatch (active="${activeEntry.turnToken}", requested="${req.turnToken}")`,
    };
  }

  const manager = activeEntry?.manager ?? (await CreationJobManager.load(ctx.canonicalWorkspaceDir));
  if (!manager) {
    return {
      ok: false,
      paused: false,
      reason: "No persisted creation job found to resume.",
    };
  }

  const currentReceipt = manager.getReceipt();
  if (req.jobId && currentReceipt.jobId !== req.jobId) {
    return {
      ok: false,
      paused: false,
      jobId: currentReceipt.jobId,
      reason: `Creation job ID mismatch (active="${currentReceipt.jobId}", requested="${req.jobId}")`,
    };
  }
  if (currentReceipt.stage === "deliverable") {
    return {
      ok: false,
      paused: false,
      jobId: currentReceipt.jobId,
      resumable: false,
      reason: "Creation job is already delivered.",
    };
  }
  const isStoppedNonPaused =
    currentReceipt.stage === "stopped_with_gaps" && !currentReceipt.paused;
  if (isStoppedNonPaused) {
    return {
      ok: false,
      paused: false,
      jobId: currentReceipt.jobId,
      resumable: false,
      reason: "Stopped or cancelled creation job cannot be resumed.",
    };
  }

  await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
    await manager.resumeJob();
  });

  if (activeEntry && activeEntry.manager === manager) {
    activeEntry.pauseRequested = false;
    delete activeEntry.pauseReason;
    activeEntry.router?.resume();
  }

  const nextResumeStage = resolveNextResumeStageForReceipt(manager);
  const snapshot = emitLiveStageProgressForProjectOp(host, ctx, manager, {
    ...(req.turnToken ? { turnToken: req.turnToken } : {}),
  });
  return {
    ok: true,
    jobId: snapshot.jobId,
    paused: false,
    resumable: snapshot.resumable,
    ...(nextResumeStage ? { nextResumeStage } : {}),
    snapshot,
  };
}

export async function cancelCreationJobOp(
  host: StudioHostOpsContext,
  rawReq: CancelCreationJobRequest,
): Promise<CreationJobControlResult> {
  const req = CancelCreationJobRequestSchema.parse(rawReq);
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);

  const activeEntry = ctx.activeCreationJob;
  const activeTurn = host.getActiveTurnCtx();
  if (
    req.turnToken &&
    activeEntry?.turnToken &&
    activeEntry.turnToken !== req.turnToken
  ) {
    return {
      ok: false,
      cancelled: false,
      reason: `Creation job turnToken mismatch (active="${activeEntry.turnToken}", requested="${req.turnToken}")`,
    };
  }
  if (
    req.turnToken &&
    !activeEntry &&
    activeTurn?.turnToken &&
    activeTurn.turnToken !== req.turnToken
  ) {
    return {
      ok: false,
      cancelled: false,
      reason: `Active turn token mismatch (active="${activeTurn.turnToken}", requested="${req.turnToken}")`,
    };
  }

  const manager = activeEntry?.manager ?? (await CreationJobManager.load(ctx.canonicalWorkspaceDir));
  if (manager && req.jobId && manager.getReceipt().jobId !== req.jobId) {
    return {
      ok: false,
      cancelled: false,
      jobId: manager.getReceipt().jobId,
      reason: `Creation job ID mismatch (active="${manager.getReceipt().jobId}", requested="${req.jobId}")`,
    };
  }

  const hasActiveAssetJobs = Boolean(
    ctx.assetProductionJobs?.getActiveAssetJobSnapshots().some(
      (j) => j.status === "queued" || j.status === "running",
    ),
  );
  if (!manager && !activeTurn && !hasActiveAssetJobs) {
    return {
      ok: false,
      cancelled: false,
      reason: "No active creation job or turn to cancel.",
    };
  }

  // 1. Cancel in-flight asset production batch and active turn FIRST so subprocesses/sandboxes
  //    settle and are reclaimed BEFORE persisting cancellation receipt and returning ACK.
  ctx.assetProductionJobs?.cancelAll();

  const cancelTurnToken = req.turnToken ?? activeEntry?.turnToken;
  const turnCancelRes = await host.cancelActiveTurn({
    projectId: ctx.project.projectId,
    projectSessionId: ctx.projectSessionId,
    ...(cancelTurnToken ? { turnToken: cancelTurnToken } : {}),
  });

  if (!manager) {
    if (turnCancelRes.outcome === "cancelled" || hasActiveAssetJobs) {
      return {
        ok: true,
        cancelled: true,
        paused: false,
        resumable: false,
        snapshot: null,
      };
    }
    return {
      ok: false,
      cancelled: false,
      reason:
        turnCancelRes.outcome === "already_committed_syncing"
          ? "Active turn already committed and is syncing."
          : "No cancellable creation job or turn found.",
    };
  }

  await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
    await manager.cancelJob(req.reason ?? "Cancelled by creator");
  });

  const snapshot = emitLiveStageProgressForProjectOp(host, ctx, manager, {
    ...(cancelTurnToken ? { turnToken: cancelTurnToken } : {}),
  });
  if (ctx.activeCreationJob?.manager === manager) {
    delete ctx.activeCreationJob;
  }

  return {
    ok: true,
    jobId: snapshot.jobId,
    cancelled: true,
    paused: false,
    resumable: false,
    snapshot,
  };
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
  readonly recordStageReceipt: (receipt: StageExecutionReceipt) => void;
  readonly flushStageReceipts: () => Promise<void>;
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
  const budget = defaultDeepCreationBudget(depthMode);

  let manager: CreationJobManager | null = null;
  let resumedNextStage: DeepCreationStageId | undefined;
  const existing = await CreationJobManager.load(ctx.canonicalWorkspaceDir).catch(() => null);
  if (
    existing &&
    existing.getReceipt().projectId === ctx.project.projectId &&
    existing.getReceipt().stage !== "deliverable" &&
    !(existing.getReceipt().stage === "stopped_with_gaps" && !existing.getReceipt().paused)
  ) {
    manager = existing;
    if (manager.getReceipt().paused) {
      await withExclusiveWorkspaceLock(
        ctx.store.locksDir,
        ctx.canonicalWorkspaceDir,
        async () => {
          await manager!.resumeJob();
        },
        params.signal ? { signal: params.signal } : undefined,
      );
    }
    if (manager.getReceipt().depthMode !== depthMode) {
      await withExclusiveWorkspaceLock(
        ctx.store.locksDir,
        ctx.canonicalWorkspaceDir,
        async () => {
          await manager!.configureDepthMode({ depthMode, budget });
        },
        params.signal ? { signal: params.signal } : undefined,
      );
    }
  } else {
    const gaps = detectHardRequirementGaps(originalPrompt, {
      ...(ctx.project.engineId === "three-3d" ? { activeBackend: "webgl2" } : {}),
    });
    manager = await withExclusiveWorkspaceLock(
      ctx.store.locksDir,
      ctx.canonicalWorkspaceDir,
      async () => {
        const started = await CreationJobManager.start(ctx.canonicalWorkspaceDir, {
          projectId: ctx.project.projectId,
          originalPrompt,
          hardConstraints: gaps.hardConstraints,
          unmetRequirements: gaps.unmetRequirements,
        });
        await started.configureDepthMode({ depthMode, budget });
        return started;
      },
      params.signal ? { signal: params.signal } : undefined,
    );
  }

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

  let blenderCapability: BlenderCapabilityReport | undefined;
  if (host.blenderExecutor) {
    try {
      blenderCapability = await host.blenderExecutor.probeCapabilities({ verifySandbox: false });
    } catch {
      // Read-only probe failure must never abort a turn
    }
  }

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

  const entry: ActiveCreationJobEntry = {
    manager,
    router,
    ...(turnToken ? { turnToken } : {}),
    pauseRequested: false,
    startedAtMs: Date.now(),
  };
  const unregister = registerActiveCreationJob(ctx, entry);

  const seenReceipts = new Set<string>();
  let receiptChain: Promise<void> = Promise.resolve();

  const emitProgress = (attemptId?: string): LiveStageProgressSnapshot =>
    emitLiveStageProgressForProjectOp(host, ctx, manager, {
      ...(attemptId ? { attemptId } : {}),
      ...(turnToken ? { turnToken } : {}),
    });

  const recordStageReceipt = (rawReceipt: StageExecutionReceipt): void => {
    const parsed = StageExecutionReceiptSchema.parse(rawReceipt);
    assertHonestStageReceipts([parsed]);
    const dedupeKey = `${parsed.stage}|${parsed.status}|${parsed.updatedAtIso}|${parsed.wallTimeMs}`;
    if (seenReceipts.has(dedupeKey)) return;
    seenReceipts.add(dedupeKey);
    receiptChain = receiptChain
      .then(async () => {
        await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
          await manager.recordStageReceipt(parsed);
        });
        emitProgress();
      })
      .catch(() => {
        // Isolate stage receipt persistence failures from crashing turn teardown
      });
  };

  return {
    manager,
    router,
    depthMode,
    stage,
    stageRouting,
    recordStageReceipt,
    flushStageReceipts: () => receiptChain,
    emitProgress,
    isPausedAtStageBoundary: () =>
      Boolean(entry.pauseRequested || router.isPaused() || manager.getReceipt().paused),
    dispose: unregister,
  };
}
