import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  PlaytestEvidenceSchema,
  CREATION_HEARTBEAT_MS,
  reviewManifestForEvidence,
  VisualCriticVerdictSchema,
  evaluateVisualCriticGate,
  formatDirectorSpecPromptBlock,
  formatQuestionnaireAnswers,
  formatCreatorMediaLimits,
  readCreatorMediaLimits,
  type CodingRunResult,
  type CodingSession,
  type DeepCreationStageId,
  type PlaytestEvidence,
  type SessionSnapshot,
  type StageExecutionReceipt,
  type StageModelAssignment,
  type TargetedRefinementPlan,
  type VisualCriticVerdict,
} from "@pressmake/protocol";
import {
  copyTrackedWorkspace,
  LedgerConflictError,
  readDesignConstraintsFromSourceRev,
  removeUnapprovedInitialLocks,
  resolveInvokedSkills,
  withExclusiveWorkspaceLock,
  type ResolveInvokedSkillsOptions,
  type TurnExecutionResult,
} from "@pressmake/core";
import { assetUpgradeGuidance, buildBootstrapTurnPrompt } from "../../director/fast-first-playable-director.js";
import { inferCreationDepthMode, StageModelRouter } from "../../director/stage-model-router.js";
import { startDirectorArtwork } from "../director-artwork.js";
import {
  CreationJobManager,
  DEFAULT_MAX_REFINEMENT_ROUNDS,
  buildTargetedRefinementPlan,
  creationElapsedMs,
  isTerminalCreationJob,
  shouldAdoptRefinedCandidate,
  type CandidateAdoptionHardGates,
} from "../../director/creation-job.js";
import {
  buildBlindVisualCriticPacket,
  buildPendingVisualReviewVerdict,
  clearProjectVisualCriticAdaptersForTest,
  compareCandidatesBlindAB,
  evaluateBlindVisualCritic,
  setProjectVisualCriticAdapter,
  type VisualCriticModelAdapter,
} from "../../verification/visual-critic.js";
import { formatArtDirectionHint } from "../../project-lifecycle.js";
import {
  SubmitAgentTurnRequestSchema,
  type SubmitAgentTurnRequest,
} from "../../rpc.js";
import {
  PlanStaleError,
  type BuiltInteractiveCandidate,
  type CachedVerifiedCandidatePlaytest,
  type SimulateGameRequest,
  type StudioHostOpsContext,
  type OpenProjectSession,
  type ActiveCreationJobEntry,
  type StudioPlaySessionActionResult,
} from "../types.js";
import {
  blenderStageContext,
  createStagedAssetProducer,
  prepareDeepStageTurnRoutingOp,
  refreshCreationChecks,
  preservesBlenderAdoption,
  registerActiveCreationJob,
  emitLiveStageProgressForProjectOp,
  type DeepStageTurnContext,
} from "../creation-job-ops.js";
import {
  bindInitialBlankProjectPolicyForTurnOp,
  requireApprovedPlanOp,
  resolveInitialTurnProject,
  simulateCandidateWorkspaceOp,
} from "./candidate-build.js";
import {
  createInTurnEvidenceCache,
  recordVerifiedInlineImages,
} from "./director-and-media.js";
import {
  LiveGrowthWatcher,
  type FirstPlayableTimelineSnapshot,
  type PrepareOriginalClockSample,
} from "./live-growth-watcher.js";
import {
  canonicalProfileFingerprint,
  playtestCandidateWorkspaceOp,
  relocateVerifiedPlaytestEvidence,
} from "./playtest-evidence.js";
import {
  resolveHostToolSurface,
  toCodingSkills,
} from "./session-compaction.js";

const MAX_RECORDED_FIRST_PLAYABLE_TIMELINES = 64;
const MAX_PREPARE_ORIGINAL_CLOCKS = 16;
const PREPARE_ORIGINAL_CLOCK_TTL_MS = 15 * 60_000;

const recentFirstPlayableTimelines = new Map<string, FirstPlayableTimelineSnapshot>();
const timelineAttemptByTurnToken = new Map<string, string>();
const prepareOriginalClockByProject = new Map<
  string,
  { readonly sample: PrepareOriginalClockSample; readonly expiresAt: number }
>();

export interface AgentTurnTargetedRefinementContext {
  readonly roundIndex: number;
  readonly maxRounds: number;
  readonly plan: TargetedRefinementPlan;
  readonly baselineVerdict: VisualCriticVerdict;
  readonly baselineRevision: number;
  readonly baselineEvidence?: PlaytestEvidence;
  readonly signal: AbortSignal;
}

export interface AgentTurnTargetedRefinementCandidate {
  /**
   * Isolated candidate workspace directory (MUST NOT equal the live canonical workspace).
   * Host builds, playtests, blinds-critiques, and commits this isolated workspace as a new
   * SQLite revision via CAS-guarded commit before projecting the CreationJob receipt.
   */
  readonly candidateWorkspaceDir: string;
  /** Required hard-gate attestation verified alongside real Host playtest for this candidate. */
  readonly hardGates?: CandidateAdoptionHardGates;
  readonly cleanup?: () => Promise<void>;
  readonly telemetry?: Awaited<ReturnType<CodingSession["run"]>>;
  /** Optional summary recorded on the newly committed refinement revision. */
  readonly summary?: string;
  readonly onRejected?: (reason: string) => Promise<void> | void;
}

export interface AgentTurnVisualCriticConfig {
  readonly visualCriticAdapter: VisualCriticModelAdapter;
  readonly maxRefinementRounds?: number;
  readonly outputLocale?: "en-US" | "zh-CN";
  readonly onTargetedRefinementRound?: (
    context: AgentTurnTargetedRefinementContext,
  ) => Promise<AgentTurnTargetedRefinementCandidate | null>;
}

const visualCriticConfigByProject = new Map<string, AgentTurnVisualCriticConfig>();

/**
 * Registers an optional project-scoped multimodal blind visual critic adapter and
 * targeted refinement callback for `visual-review-v2` turns & ship checks without
 * altering offline defaults.
 */
export function registerVisualCriticForProject(
  projectId: string,
  config: AgentTurnVisualCriticConfig,
): void {
  visualCriticConfigByProject.set(projectId, config);
  setProjectVisualCriticAdapter(projectId, config.visualCriticAdapter);
}

export function unregisterVisualCriticForProject(projectId: string): void {
  visualCriticConfigByProject.delete(projectId);
  setProjectVisualCriticAdapter(projectId, undefined);
}

const SKIP_REFINEMENT_SYNC_NAMES = new Set([".pressmake", ".git", "node_modules"]);

async function syncIsolatedCandidateToWorkspace(
  sourceCandidateDir: string,
  targetWorkspaceDir: string,
  signal?: AbortSignal,
): Promise<void> {
  const existingEntries = await readdir(targetWorkspaceDir, { withFileTypes: true });
  for (const entry of existingEntries) {
    if (SKIP_REFINEMENT_SYNC_NAMES.has(entry.name)) continue;
    await rm(path.join(targetWorkspaceDir, entry.name), { recursive: true, force: true });
  }
  // Use the same tracked source boundary as the playtest snapshot, including binary assets.
  // The project owns the Blender journal and rollback log. Never import author .pressmake files.
  await copyTrackedWorkspace(sourceCandidateDir, targetWorkspaceDir, signal);
}

function createIsolatedRefinementCommitSession(
  sourceCandidateDir: string,
  verifyCopy: (workspaceDir: string) => Promise<void>,
  summary: string,
  baseSnapshot?: SessionSnapshot,
): CodingSession {
  const snapshot: SessionSnapshot = baseSnapshot ?? {
    formatVersion: 1,
    adapterKind: "mock",
    provider: "pressmake-refinement",
    modelId: "targeted-visual-refinement",
    headerJson: "{}",
    entriesJson: "[]",
    activeLeafId: null,
    savedAt: new Date().toISOString(),
  };
  return {
    adapterKind: snapshot.adapterKind,
    async run(runReq) {
      await syncIsolatedCandidateToWorkspace(sourceCandidateDir, runReq.workspaceDir, runReq.signal);
      await verifyCopy(runReq.workspaceDir);
      return {
        attemptId: runReq.attemptId,
        disposition: "settled",
        settled: true,
        cancelled: false,
        finalText: summary,
        provider: snapshot.provider,
        modelId: snapshot.modelId,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        snapshot,
      };
    },
    async cancel() {},
    async awaitSettled() {},
    async exportSnapshot() {
      return snapshot;
    },
    async restore() {},
  };
}

/**
 * Registers an independent Clock 1 (`prepare-original`) sample for a project before or
 * alongside initial creation so `agent-turn.ts` reports both clocks separately without
 * conflating pre-creation preparation latency with the 60s agent-accepted SLO.
 */
export function registerPrepareOriginalClockSample(
  projectId: string,
  sample: PrepareOriginalClockSample,
): void {
  const now = Date.now();
  for (const [id, entry] of prepareOriginalClockByProject) {
    if (entry.expiresAt <= now) prepareOriginalClockByProject.delete(id);
  }
  while (prepareOriginalClockByProject.size >= MAX_PREPARE_ORIGINAL_CLOCKS) {
    const oldest = prepareOriginalClockByProject.keys().next().value;
    if (!oldest) break;
    prepareOriginalClockByProject.delete(oldest);
  }
  prepareOriginalClockByProject.set(projectId, {
    sample,
    expiresAt: now + PREPARE_ORIGINAL_CLOCK_TTL_MS,
  });
}

function consumePrepareOriginalClock(projectId: string): PrepareOriginalClockSample | undefined {
  const entry = prepareOriginalClockByProject.get(projectId);
  prepareOriginalClockByProject.delete(projectId);
  return entry && entry.expiresAt > Date.now() ? entry.sample : undefined;
}

function recordFirstPlayableTimeline(snapshot: FirstPlayableTimelineSnapshot): void {
  if (!recentFirstPlayableTimelines.has(snapshot.attemptId)) {
    while (recentFirstPlayableTimelines.size >= MAX_RECORDED_FIRST_PLAYABLE_TIMELINES) {
      const oldest = recentFirstPlayableTimelines.keys().next().value;
      if (!oldest) break;
      const evicted = recentFirstPlayableTimelines.get(oldest);
      recentFirstPlayableTimelines.delete(oldest);
      if (evicted?.turnToken && timelineAttemptByTurnToken.get(evicted.turnToken) === oldest) {
        timelineAttemptByTurnToken.delete(evicted.turnToken);
      }
    }
  }
  recentFirstPlayableTimelines.set(snapshot.attemptId, snapshot);
  if (snapshot.turnToken) {
    timelineAttemptByTurnToken.set(snapshot.turnToken, snapshot.attemptId);
  }
}

export function getFirstPlayableTimelineByAttemptId(
  attemptId: string,
): FirstPlayableTimelineSnapshot | undefined {
  return recentFirstPlayableTimelines.get(attemptId);
}

export function getFirstPlayableTimelineByTurnToken(
  turnToken: string,
): FirstPlayableTimelineSnapshot | undefined {
  const attemptId = timelineAttemptByTurnToken.get(turnToken);
  return attemptId ? recentFirstPlayableTimelines.get(attemptId) : undefined;
}

export function getRecentFirstPlayableTimelines(
  projectId?: string,
): readonly FirstPlayableTimelineSnapshot[] {
  const all = [...recentFirstPlayableTimelines.values()];
  return projectId ? all.filter((entry) => entry.projectId === projectId) : all;
}

export function clearFirstPlayableTimelineHistoryForTest(): void {
  recentFirstPlayableTimelines.clear();
  timelineAttemptByTurnToken.clear();
  prepareOriginalClockByProject.clear();
  visualCriticConfigByProject.clear();
  clearProjectVisualCriticAdaptersForTest();
}

export async function submitAgentTurnOp(
  host: StudioHostOpsContext,
  rawReq: SubmitAgentTurnRequest,
  turnOpts?: {
    turnToken?: string;
    toolSurface?: "unified" | "legacy";
    visualCriticAdapter?: VisualCriticModelAdapter;
    maxRefinementRounds?: number;
    outputLocale?: "en-US" | "zh-CN";
    onTargetedRefinementRound?: AgentTurnVisualCriticConfig["onTargetedRefinementRound"];
    resumeJobId?: string;
    onStageStarted?: (stage: DeepStageTurnContext) => void;
    stageRouting?: {
      readonly stage?: DeepCreationStageId;
      readonly stageAssignments?: Partial<Record<DeepCreationStageId, StageModelAssignment>>;
      readonly preferredProviderId?: string;
      readonly preferredModelId?: string;
    };
  },
): Promise<TurnExecutionResult> {
  const agentAcceptedAtMs = performance.now();
  const agentAcceptedWallMs = Date.now();
  const toolSurface = resolveHostToolSurface(turnOpts?.toolSurface);
  const req = SubmitAgentTurnRequestSchema.parse(rawReq);
  if (req.approvedPlanId && !host.getActiveProject()) throw new PlanStaleError();
  const ctx = host.requireProject();
  host.assertNotClosing(ctx);
  if (!req.approvedPlanId) host.assertMatchingProjectId(ctx, req.projectId, req.projectSessionId);
  const turnToken = req.turnToken ?? turnOpts?.turnToken;
  if (
    req.approvedPlanId &&
    turnToken &&
    [...host.pendingWrites].some((write) => write.turnToken === turnToken)
  ) {
    throw new PlanStaleError();
  }
  let handoff: CreationJobManager | undefined;
  const foreground = await host.trackProjectWrite(ctx, turnToken, async (abortController) => {
    const initialApproved = req.approvedPlanId ? requireApprovedPlanOp(host, ctx, req) : undefined;
    if (
      !req.approvedPlanId &&
      req.expectedBaseSourceRev &&
      req.expectedBaseSourceRev !== host.resolveCurrentSourceRev(ctx).sourceRev
    ) {
      throw new PlanStaleError();
    }
    if (ctx.needsRepair) {
      throw new Error(`Project needs repair before AI edit: ${ctx.repairReason ?? "unknown"}`);
    }
    if (req.resumeFromCandidateSourceRev && req.resumeCandidateBaseline && req.authorizedRuleChangeIds?.length) {
      const kind = req.expectedRevision === 0 ? "create" : "edit";
      const now = Date.now();
      return host.runOrchestratedTurn({
        ctx,
        kind,
        turnToken,
        abortController,
        toolSurface,
        recordVisibleChat: true,
        visibleUserPrompt: req.originalPrompt ?? req.prompt,
        resumeFromCandidateSourceRev: req.resumeFromCandidateSourceRev,
        resumeCandidateBaseline: req.resumeCandidateBaseline,
        authorizedRuleChangeIds: req.authorizedRuleChangeIds,
        command: {
          commandId: `studio-approve-${randomUUID()}`,
          projectId: ctx.project.projectId,
          expectedCasVersion: req.expectedCasVersion,
          workerEpoch: ctx.ledger.getProjectSyncState(ctx.project.projectId)!.workerEpoch,
          ...(kind === "create" ? { kind, expectedRevision: 0 } : { kind, expectedRevision: req.expectedRevision }),
          prompt: req.prompt,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 120 * 60_000).toISOString(),
        },
      });
    }
    if (!host.codingSessionFactory) {
      throw new Error("未配置 AI 引擎：请在设置中连接本机 Codex 或填写模型 API Key。");
    }

    const sync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
    const existingSnap =
      sync && sync.previewRev !== null
        ? (ctx.ledger.getSessionSnapshot(ctx.project.projectId, sync.previewRev) ?? undefined)
        : undefined;
    const currentBase = host.resolveCurrentSourceRev(ctx);
    const sealedConstraints = await readDesignConstraintsFromSourceRev(ctx.store, currentBase.sourceRev);
    const originalCreateRequest = initialApproved?.plan.prompt ?? req.originalPrompt ?? req.prompt;
    const preparedPrompt = ctx.project.preparedOriginal && currentBase.revision === 0 &&
      sealedConstraints?.creatorRequest === originalCreateRequest ? sealedConstraints.firstPlayablePrompt : undefined;
    const turnPrompt = initialApproved?.supplementalPrompt ?? initialApproved?.plan.prompt ?? preparedPrompt ?? req.prompt;
    const artDirectionHint = formatArtDirectionHint(sealedConstraints?.artDirection);
    const isInitialCreate = req.expectedRevision === 0;
    const isBlankOriginalCreate =
      isInitialCreate && ctx.project.skeletonId === "blank" && originalCreateRequest.trim().length > 0;
    const creationJobState: { manager: CreationJobManager | null; attemptId: string | undefined } = {
      manager: null,
      attemptId: undefined,
    };
    const requestedDeepMode = isBlankOriginalCreate
      ? inferCreationDepthMode(originalCreateRequest, req.depthMode)
      : turnOpts?.stageRouting || turnOpts?.resumeJobId || req.depthMode === "deep-aaa" || req.depthMode === "auto-refine"
        ? req.depthMode ?? "auto-refine" : undefined;
    const stageState: { current?: DeepStageTurnContext } = {};
    let deadline: NodeJS.Timeout | undefined;
    const bindDeepStage = async (attemptId: string, workerEpoch: number) => {
      const sealedRevRecord =
        currentBase.revision > 0
          ? ctx.ledger.getRevision(ctx.project.projectId, currentBase.revision)
          : undefined;
      const deep = await prepareDeepStageTurnRoutingOp({
        host,
        ctx,
        attemptId,
        expectedRevision: req.expectedRevision,
        expectedCasVersion: req.expectedCasVersion,
        workerEpoch,
        ...(turnOpts?.resumeJobId ? { resumeJobId: turnOpts.resumeJobId } : {}),
        depthMode: requestedDeepMode!,
        startedAtIso: new Date(agentAcceptedWallMs).toISOString(),
        originalPrompt: originalCreateRequest,
        isInitialCreate,
        ...(turnToken ? { turnToken } : {}),
        ...(sealedRevRecord
          ? {
              sealedArtifact: {
                revision: sealedRevRecord.revision,
                artifactDigestHex: sealedRevRecord.artifactDigestHex,
                summary: `Committed revision v${sealedRevRecord.revision}`,
              },
            }
          : {}),
        ...(turnOpts?.stageRouting?.stage ? { stageOverride: turnOpts.stageRouting.stage } : {}),
        ...(turnOpts?.stageRouting?.stageAssignments
          ? { stageAssignments: turnOpts.stageRouting.stageAssignments }
          : {}),
        ...(turnOpts?.stageRouting?.preferredProviderId
          ? { preferredProviderId: turnOpts.stageRouting.preferredProviderId }
          : {}),
        ...(turnOpts?.stageRouting?.preferredModelId
          ? { preferredModelId: turnOpts.stageRouting.preferredModelId }
          : {}),
        signal: abortController.signal,
      });
      stageState.current = deep;
      const receipt = deep.manager.getReceipt();
      const remaining = deep.router.remainingBudgetMs(creationElapsedMs(receipt), receipt.totalEstimatedCostUsd ?? 0);
      deadline = setTimeout(() => abortController.abort(new Error("Creation deadline exceeded")),
        isInitialCreate ? deep.router.turnDeadlineMs(deep.stage, remaining, req.resumeFromCandidateSourceRev) : remaining);
      deadline.unref();
      creationJobState.manager = deep.manager;
      creationJobState.attemptId = attemptId;
      deep.emitProgress(attemptId);
    };
    const skillResolveOpts: ResolveInvokedSkillsOptions = {
      ...(artDirectionHint ? { artDirectionHint } : {}),
      ...(sealedConstraints?.creatorRequest ? { projectCreatorRequest: sealedConstraints.creatorRequest } : {}),
      turnKind: req.resumeFailureContext ? "repair" : isInitialCreate ? "create" : "edit",
      toolSurface,
    };
    let skills = await host.listSkillsForProject(ctx);
    let invoked = resolveInvokedSkills(
      originalCreateRequest,
      skills,
      resolveInitialTurnProject(ctx.project, currentBase.revision, originalCreateRequest, artDirectionHint),
      skillResolveOpts,
    );
    if (initialApproved && initialApproved.invokedSkillsFingerprint !== invoked.fingerprint) {
      throw new PlanStaleError();
    }
    const revisionMatches = sync !== null && (sync.previewRev ?? 0) === req.expectedRevision;
    const casMatches = sync !== null && sync.casVersion === req.expectedCasVersion;
    abortController.signal.throwIfAborted();
    if (
      revisionMatches &&
      casMatches &&
      !ctx.project.preparedOriginal &&
      ctx.project.skeletonId === "blank" &&
      (ctx.project.engineId === "three-3d" || ctx.project.engineId === "godot-4") &&
      !ctx.project.lookPreset &&
      !ctx.project.sceneAuditPolicy &&
      sync?.previewRev === null &&
      originalCreateRequest.trim().length > 0
    ) {
      await bindInitialBlankProjectPolicyForTurnOp(
        host,
        ctx,
        originalCreateRequest,
        artDirectionHint,
        { expectedCasVersion: req.expectedCasVersion, signal: abortController.signal },
      );
      invoked = resolveInvokedSkills(
        originalCreateRequest,
        skills,
        ctx.project,
        skillResolveOpts,
      );
    }

    const prepareOriginalClock = revisionMatches && casMatches && req.expectedRevision === 0
      ? consumePrepareOriginalClock(ctx.project.projectId)
      : undefined;
    const evidenceCache = createInTurnEvidenceCache();
    const turnPlaySessionIds = new Set<string>();
    const playSessionLifetime = new AbortController();
    const pendingCandidatePlaytests = new Set<ReturnType<typeof playtestCandidateWorkspaceOp>>();
    let interactiveOrder = 0;
    let activeWatcher: LiveGrowthWatcher | null = null;
    let activeLiveCandidateKey: string | undefined = turnToken;
    let activeAttemptId: string | undefined;
    let stageWorkspace: string | undefined;
    const stageAssets = new Set<Promise<unknown>>();
    const canWriteCreationJobForAttempt = (
      attemptId: string | undefined,
      opts?: { committedRevision?: number; expectedPublishedCasVersion?: number; requireActiveSlot?: boolean },
    ): boolean => {
      if (!isBlankOriginalCreate || !attemptId) return false;
      if (abortController.signal.aborted) return false;
      if (activeAttemptId && activeAttemptId !== attemptId) return false;
      const currentSync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      if (!currentSync || currentSync.workerEpoch !== sync?.workerEpoch ||
          host.getActiveProject() !== ctx || host.closingProjects.has(ctx) ||
          (currentSync.activeAttemptId !== null && currentSync.activeAttemptId !== attemptId)) return false;
      if (opts?.committedRevision !== undefined) {
        if (currentSync.previewRev !== opts.committedRevision) return false;
        if (
          opts.expectedPublishedCasVersion !== undefined &&
          currentSync.casVersion !== opts.expectedPublishedCasVersion
        ) {
          return false;
        }
        return true;
      }
      if (currentSync.previewRev !== null || currentSync.casVersion !== req.expectedCasVersion) {
        return false;
      }
      if (opts?.requireActiveSlot) {
        return currentSync.activeAttemptId === attemptId;
      }
      return currentSync.activeAttemptId === null || currentSync.activeAttemptId === attemptId;
    };
    const retainCandidate = (workspaceDir: string | undefined) => {
      const watcher = activeWatcher;
      if (!watcher || !turnToken || !sync || !workspaceDir || workspaceDir === ctx.canonicalWorkspaceDir) {
        return undefined;
      }
      const order = ++interactiveOrder;
      return (candidate: BuiltInteractiveCandidate) => watcher === activeWatcher && host.offerInteractiveCandidate(ctx, {
        ...candidate, order, turnToken, casVersion: currentBase.casVersion, workerEpoch: sync.workerEpoch,
      });
    };
    const milestoneCounter = { value: 0 };
    const lastGoodDigestRef = { value: null as string | null };
    const pendingPlaySessionActions = new Set<Promise<StudioPlaySessionActionResult>>();
    let playSessionCleanup: Promise<void> | undefined;
    const drainTurnPlaySessions = async () => {
      await Promise.allSettled([...pendingPlaySessionActions, ...pendingCandidatePlaytests]);
      const ids = [...turnPlaySessionIds];
      turnPlaySessionIds.clear();
      const manager = host.getPlaySessionManager();
      await Promise.allSettled(ids.map(async (id) => {
        try {
          await manager?.close({ sessionId: id });
        } finally {
          await host.cleanupPlaySessionTmpDir(id);
        }
      }));
    };
    const cleanupTurnPlaySessions = () => {
      // Publish the shared drain before synchronous abort listeners can reenter.
      // The turn's finally must join it even after it has claimed the session IDs.
      playSessionCleanup ??= Promise.resolve().then(drainTurnPlaySessions);
      playSessionLifetime.abort();
      return playSessionCleanup;
    };
    const onAbortPlaySessions = () => {
      activeWatcher?.fence();
      if (activeLiveCandidateKey) host.discardInteractiveCandidate(activeLiveCandidateKey);
      if (turnToken && turnToken !== activeLiveCandidateKey) host.discardInteractiveCandidate(turnToken);
      void cleanupTurnPlaySessions().catch(() => {}); // finally awaits the original promise.
    };
    abortController.signal.addEventListener("abort", onAbortPlaySessions, { once: true });
    const artwork = preparedPrompt && sealedConstraints && revisionMatches && casMatches
      ? startDirectorArtwork({ host, ctx, constraints: sealedConstraints, originalRequest: originalCreateRequest, turnToken, signal: abortController.signal })
      : undefined;
    const preparePreviewSnapshot = currentBase.revision === 0
      ? async (workspaceDir: string) => {
          await artwork?.apply(workspaceDir);
          await removeUnapprovedInitialLocks(workspaceDir, sealedConstraints, req.authorizedRuleChangeIds);
        }
      : artwork?.apply;
    try {
      const session = await host.codingSessionFactory!({
        project: ctx.project,
        workspaceDir: ctx.canonicalWorkspaceDir,
        toolSurface,
        ...(turnToken ? { turnToken } : {}),
        ...(!requestedDeepMode && existingSnap && !existingSnap.creationStage ? { initialSnapshot: existingSnap } : {}),
        ...(requestedDeepMode
          ? {
              produceStageAsset: async (spec) => {
                if (!stageState.current || !stageWorkspace) throw new Error("Stage is no longer active");
                const pending = stageState.current.produceAsset(spec, stageWorkspace);
                stageAssets.add(pending);
                try {
                  return await pending;
                } finally {
                  stageAssets.delete(pending);
                }
              },
              onStageReceipt: (receipt: StageExecutionReceipt) => {
                stageState.current?.recordStageReceipt(receipt);
              },
            }
          : {}),
        ...(host.simulateGame ? {
          simulateGame: (opts: SimulateGameRequest) => simulateCandidateWorkspaceOp(host, {
            ...opts,
            signal: opts.signal ? AbortSignal.any([opts.signal, abortController.signal]) : abortController.signal,
          }),
        } : {}),
        playtestCandidate: async (opts) => {
          const watcher = activeWatcher;
          const release = watcher?.prioritizeVerification();
          const retainBootedCandidate = retainCandidate(opts?.candidateWorkspaceDir);
          const pending = playtestCandidateWorkspaceOp(host, {
            candidateWorkspaceDir: opts?.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir,
            ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
            ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
            ...(opts?.viewports ? { viewports: opts.viewports } : {}),
            ...(turnToken ? { turnToken } : {}),
            trustedCreatorRequest: sealedConstraints?.creatorRequest ?? originalCreateRequest,
            ...(initialApproved?.plan.directorSpec?.verificationChecklist?.length
              ? { approvedDirectorChecklist: initialApproved.plan.directorSpec.verificationChecklist }
              : {}),
            signal: AbortSignal.any([playSessionLifetime.signal, abortController.signal, ...(opts?.signal ? [opts.signal] : [])]),
            ...(preparePreviewSnapshot ? { prepareSnapshot: preparePreviewSnapshot } : {}),
            ...(retainBootedCandidate ? { retainBootedCandidate } : {}),
            onVerifiedEvidence: (verified) => evidenceCache.recordVerifiedEvidence(verified),
          }).finally(release);
          pendingCandidatePlaytests.add(pending);
          const result = await pending.finally(() => { pendingCandidatePlaytests.delete(pending); });
          if (result.screenshotDataUrls.length > 0) {
            watcher?.recordPlaytestScreenshots({
              source: "playtest_candidate",
              screenshotDataUrls: result.screenshotDataUrls,
              passed: result.ok && result.promotable,
              passedCount: result.passedCount,
              totalCount: result.totalCount,
            });
          }
          return result;
        },
        playSession: (args) => {
          const watcher = activeWatcher;
          const release = args.action === "open" ? watcher?.prioritizeVerification() : undefined;
          const onCandidate = args.action === "open" ? retainCandidate(args.candidateWorkspaceDir) : undefined;
          const pending = host.handlePlaySessionAction(
            {
              ...args,
              ...(args.action === "open"
                ? { candidateWorkspaceDir: args.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir }
                : {}),
            },
            {
              sessionIds: turnPlaySessionIds,
              signal: playSessionLifetime.signal,
              ...(preparePreviewSnapshot ? { beforeBuild: preparePreviewSnapshot } : {}),
              ...(onCandidate ? { onCandidate } : {}),
            },
          ).then((result) => {
            if (
              result.ok &&
              (args.action === "open" || args.action === "capture") &&
              result.screenshotDataUrls &&
              result.screenshotDataUrls.length > 0
            ) {
              watcher?.recordPlaytestScreenshots({
                source: "play_session",
                screenshotDataUrls: result.screenshotDataUrls,
                passed: !result.consoleErrors?.length && !result.pageErrors?.length,
                ...(result.viewport ? { viewport: result.viewport } : {}),
              });
            }
            return result;
          }).finally(release);
          pendingPlaySessionActions.add(pending);
          return pending.finally(() => { pendingPlaySessionActions.delete(pending); });
        },
      });
      const wrappedSession: CodingSession = {
        adapterKind: session.adapterKind,
        async run(input, onEvent) {
          activeWatcher?.fence();
          const attemptWorkDir = input.workspaceDir;
          const liveCandidateKey = turnToken ?? input.attemptId;
          activeLiveCandidateKey = liveCandidateKey;
          activeAttemptId = input.attemptId;
          if (requestedDeepMode && !stageState.current) {
            input.signal?.throwIfAborted();
            await bindDeepStage(input.attemptId, workerEpoch);
          }
          const canTrackAttemptWork =
            Boolean(attemptWorkDir) && attemptWorkDir !== ctx.canonicalWorkspaceDir;
          const watcher = canTrackAttemptWork
            ? new LiveGrowthWatcher({
                host,
                ctx,
                workspaceDir: attemptWorkDir,
                attemptId: input.attemptId,
                expectedRevision: req.expectedRevision,
                ...(turnToken ? { turnToken } : {}),
                agentAcceptedAtMs,
                agentAcceptedWallMs,
                ...(prepareOriginalClock ? { prepareOriginalClock } : {}),
                onFirstPlayableTimelineUpdate: recordFirstPlayableTimeline,
                ...(preparePreviewSnapshot ? { prepareSnapshot: preparePreviewSnapshot } : {}),
                ...(sync
                  ? {
                      baseSync: { casVersion: currentBase.casVersion, workerEpoch: sync.workerEpoch },
                      beginCandidate: () => {
                        const order = ++interactiveOrder;
                        return (candidate) => host.retainInteractiveCandidate(ctx, {
                          ...candidate,
                          order,
                          turnToken: liveCandidateKey,
                          casVersion: currentBase.casVersion,
                          workerEpoch: sync.workerEpoch,
                          emitPreviewReady: false,
                        });
                      },
                    }
                  : {}),
                signal: input.signal
                  ? AbortSignal.any([input.signal, abortController.signal])
                  : abortController.signal,
                milestoneCounter,
                lastGoodDigestRef,
              })
            : null;
          activeWatcher = watcher;
          const onInputAbort = () => {
            watcher?.fence();
            host.discardInteractiveCandidate(liveCandidateKey);
          };
          input.signal?.addEventListener("abort", onInputAbort, { once: true });
          const unregisterFence = watcher ? host.registerTurnFence(() => watcher.fence()) : undefined;
          const unregisterMedia = watcher && turnToken ? host.registerTurnMedia(ctx, turnToken, watcher.media) : undefined;
          let settled = false;
          try {
            await watcher?.start();
            const stageInput: Parameters<CodingSession["run"]>[0] = stageState.current
              ? {
                  ...input,
                  stageRouting: stageState.current.stageRouting,
                  ...(isInitialCreate && stageState.current.stage === "bootstrap-playable" ? {
                    userPrompt: buildBootstrapTurnPrompt({
                      originalPrompt: originalCreateRequest, userPrompt: input.userPrompt,
                      engineId: ctx.project.engineId, depthMode: stageState.current.depthMode, toolSurface,
                    }),
                  } : {}),
                }
              : input;
            stageWorkspace = attemptWorkDir;
            stageState.current?.beginRun();
            const running = session.run(stageInput, (event) => {
              onEvent?.(event);
              try {
                watcher?.handleRuntimeEvent(event);
              } catch {
                // Isolate live-growth observer failures from provider stream forwarding
              }
            });
            if (stageState.current && !input.repairFeedback) turnOpts?.onStageStarted?.(stageState.current);
            const result = await running;
            if (stageState.current && result.stageReceipt) {
              stageState.current.recordStageReceipt(result.stageReceipt);
            }
            settled = !result.cancelled && !input.signal?.aborted && !abortController.signal.aborted;
            return stageState.current
              ? { ...result, snapshot: { ...result.snapshot, creationStage: stageState.current.stage } }
              : result;
          } finally {
            stageWorkspace = undefined;
            await Promise.allSettled([...stageAssets]);
            watcher?.fence(settled ? "settled" : "cancel");
            unregisterFence?.();
            unregisterMedia?.();
            input.signal?.removeEventListener("abort", onInputAbort);
            if (activeWatcher === watcher) activeWatcher = null;
            await watcher?.stop();
          }
        },
        cancel: (attemptId) => {
          if (activeAttemptId === attemptId) {
            activeWatcher?.fence();
            if (activeLiveCandidateKey) host.discardInteractiveCandidate(activeLiveCandidateKey);
          }
          return session.cancel(attemptId);
        },
        awaitSettled: (attemptId) => {
          if (activeAttemptId === attemptId) activeWatcher?.fence();
          return session.awaitSettled(attemptId);
        },
        exportSnapshot: () => session.exportSnapshot(),
        restore: (snapshot) => requestedDeepMode ? Promise.resolve() : session.restore(snapshot),
      };
      if (initialApproved) {
        skills = await host.listSkillsForProject(ctx);
        const rechecked = resolveInvokedSkills(
          originalCreateRequest,
          skills,
          ctx.project,
          skillResolveOpts,
        );
        if (rechecked.fingerprint !== initialApproved.invokedSkillsFingerprint) throw new PlanStaleError();
        invoked = rechecked;
      }
      abortController.signal.throwIfAborted();
      host.assertNotClosing(ctx);
      const approved = req.approvedPlanId ? requireApprovedPlanOp(host, ctx, req) : undefined;
      const selectedObject = approved ? approved.selectedObject : req.selectedObject;
      const approvedPlanContext = approved
        ? [
            "Implement this creator-approved plan within the creator's original requirements.",
            approved.plan.title,
            approved.plan.summary,
            formatDirectorSpecPromptBlock(approved.plan.directorSpec, { approved: true }),
            ...approved.plan.steps.map((step, index) => `${index + 1}. ${step.title} — ${step.detail}`),
            formatQuestionnaireAnswers(approved.questionnaireAnswers, approved.questionnaireQuestions),
          ].filter(Boolean).join("\n")
        : undefined;
      const workerEpoch = sync!.workerEpoch;
      const res = await host.runOrchestratedTurn({
        ctx,
        kind: isInitialCreate ? "create" : "edit",
        turnToken,
        abortController,
        sessionOverride: wrappedSession,
        recordVisibleChat: true,
        ...(originalCreateRequest !== turnPrompt ? { visibleUserPrompt: originalCreateRequest } : {}),
        ...(req.effortMode ? { effortMode: req.effortMode } : {}),
        ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
        toolSurface,
        tryReuseVerifiedEvidence: (reuseReq) => evidenceCache.tryReuseVerifiedEvidence(reuseReq),
        ...(isBlankOriginalCreate ? { originalRequest: originalCreateRequest } : {}),
        skills: toCodingSkills(skills),
        ...(invoked.block || artwork || preparedPrompt || isBlankOriginalCreate ? { extraSystemPromptBlocks: [
          invoked.block,
          preparedPrompt || isBlankOriginalCreate
            ? toolSurface === "unified"
              ? 'Land a playable draft slice quickly (core controls, visible scene, restart), then run pressmake_verify (action: "playtest_candidate") so the host can verify playability and advance into formal visual review & refinement. Do not treat the first playable check as final visual delivery, and skip round-1 UI skin / handwritten directEditBridge glue unless explicitly requested.'
              : 'Land a playable draft slice quickly (core controls, visible scene, restart), then run pressmake_playtest_candidate so the host can verify playability and advance into formal visual review & refinement. Do not treat the first playable check as final visual delivery, and skip round-1 UI skin / handwritten directEditBridge glue unless explicitly requested.'
            : undefined,
          artwork?.guidance,
        ].filter(
          (block): block is string => Boolean(block),
        ) } : {}),
        ...(artwork ? { applyReadyDirectorArtwork: artwork.apply } : {}),
        ...(approvedPlanContext ? { approvedPlanContext } : {}),
        ...(req.approvedPlanId ? { consumePlanId: req.approvedPlanId } : {}),
        ...(req.authorizedRuleChangeIds ? { authorizedRuleChangeIds: req.authorizedRuleChangeIds } : {}),
        ...(req.stageScreenshotDataUrl ? { stageScreenshotDataUrl: req.stageScreenshotDataUrl } : {}),
        ...(req.userAttachments?.length ? { userAttachments: req.userAttachments } : {}),
        ...(req.resumeFromCandidateSourceRev
          ? { resumeFromCandidateSourceRev: req.resumeFromCandidateSourceRev }
          : {}),
        ...(req.resumeCandidateBaseline ? { resumeCandidateBaseline: req.resumeCandidateBaseline } : {}),
        ...(req.resumeFailureContext ? { resumeFailureContext: req.resumeFailureContext } : {}),
        maxAiRepairRounds: Math.min(2, req.maxAiRepairRounds ?? 2),
        command: isInitialCreate
          ? {
              commandId: `studio-agent-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: 0,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch,
              kind: "create",
              prompt: turnPrompt,
              ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 120 * 60_000).toISOString(),
            }
          : {
              commandId: `studio-agent-${randomUUID().slice(0, 8)}`,
              projectId: ctx.project.projectId,
              expectedRevision: req.expectedRevision,
              expectedCasVersion: req.expectedCasVersion,
              workerEpoch,
              kind: "edit",
              prompt: turnPrompt,
              ...(selectedObject ? { selectedObject } : {}),
              ...(req.verificationTrack ? { verificationTrack: req.verificationTrack } : {}),
              createdAt: new Date().toISOString(),
              expiresAt: new Date(Date.now() + 120 * 60_000).toISOString(),
            },
      }).catch((err) => {
        if (approved && err instanceof LedgerConflictError) throw new PlanStaleError();
        throw err;
      });
      await stageState.current?.flushStageReceipts(res);
      recordVerifiedInlineImages(host, res.generatedImages);
      if (isBlankOriginalCreate && !res.replayed && !abortController.signal.aborted) {
        try {
          if (res.committed && res.revision !== undefined) {
            const commitGuard = {
              committedRevision: res.revision.revision,
              ...(res.publication?.casVersion !== undefined
                ? { expectedPublishedCasVersion: res.publication.casVersion }
                : {}),
            };
            const ownedJob =
              creationJobState.manager && creationJobState.attemptId === res.attemptId
                ? (canWriteCreationJobForAttempt(res.attemptId, commitGuard) ? creationJobState.manager : null)
                : null;
            if (ownedJob) {
              const withProjectLock = <T>(fn: () => Promise<T>): Promise<T> =>
                withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, fn, {
                  signal: abortController.signal,
                });

              await withProjectLock(async () => {
                if (!canWriteCreationJobForAttempt(res.attemptId, commitGuard)) return;
                await ownedJob.markPlayableDraft({ activeDraftRevision: res.revision!.revision });
                if (!res.evidence || !res.publication || !res.evidence.promotable ||
                    res.evidence.artifactDigestHex !== res.revision!.artifactDigestHex) return;
                await refreshCreationChecks(ctx, ownedJob, res.revision!, res.evidence, res.publication.casVersion, res.attemptId);
                const stage = ownedJob.getReceipt().stageReceipts?.find(item => item.stage === "bootstrap-playable");
                if (stage?.status !== "completed" || requestedDeepMode === "fast-prototype") {
                  await ownedJob.stopWithGaps({ reason: stage?.status === "completed" ? "pending_visual_review" : "bootstrap verification failed" });
                } else if (!ownedJob.getReceipt().paused) {
                  handoff = ownedJob;
                }
              });
            }
          } else if (
            creationJobState.manager &&
            creationJobState.attemptId === res.attemptId &&
            res.errorMessage &&
            res.errorCode !== "CANCELLED" &&
            res.errorCode !== "CONFLICT" &&
            res.keptRevision === null &&
            canWriteCreationJobForAttempt(res.attemptId)
          ) {
            await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
              if (canWriteCreationJobForAttempt(res.attemptId) && !creationJobState.manager?.getReceipt().paused) {
                await creationJobState.manager?.stopWithGaps({ reason: res.errorMessage! });
              }
            });
          }
        } catch {
          // Receipt persistence failures never overturn an already-committed turn.
        }
      }
      if (stageState.current) {
        if (abortController.signal.aborted && !res.committed && host.getActiveProject() === ctx &&
            !host.closingProjects.has(ctx) && ctx.activeCreationJob?.manager === stageState.current.manager) {
          const manager = stageState.current.manager;
          await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
            const disk = await CreationJobManager.load(ctx.canonicalWorkspaceDir);
            const latest = ctx.ledger.getProjectSyncState(ctx.project.projectId);
            if (disk?.getReceipt().jobId !== manager.getReceipt().jobId || latest?.workerEpoch !== workerEpoch ||
                latest.casVersion !== req.expectedCasVersion || latest.activeAttemptId || manager.getReceipt().paused) return;
            if (abortController.signal.reason?.message === "Creation deadline exceeded") {
              await manager.stopWithGaps({ reason: "Time budget reached", stopReason: "budget_exhausted" });
            } else await manager.cancelJob("Cancelled by creator");
          });
        }
        stageState.current.emitProgress(res.attemptId);
      }
      return res;
    } finally {
      abortController.signal.removeEventListener("abort", onAbortPlaySessions);
      clearTimeout(deadline);
      stageState.current?.dispose();
      artwork?.close();
      await cleanupTurnPlaySessions();
      await evidenceCache.cleanup();
    }
  });
  if (handoff && host.getActiveProject() === ctx && !host.closingProjects.has(ctx)) {
    scheduleCreationReview(host, ctx, handoff, turnOpts);
  }
  return foreground;
}

type ReviewOptions = Parameters<typeof submitAgentTurnOp>[2];

// Offscreen compositing adds a few milliseconds of scheduling jitter to 60 Hz
// draws. Bound sustained cost, tails and hitches separately, on each viewport.
const OFFSCREEN_LIMITS = { p50Ms: 22, p95Ms: 28, p99Ms: 50, over50Ratio: 0.02, p95JitterMs: 2 };

function withinFrameBudget(value: number | undefined, limit: number, prior?: number, jitterMs = 0): boolean {
  if (value === undefined || !(value > 0 && value <= limit)) return false;
  return prior === undefined || value <= prior * 1.15 + jitterMs;
}

type PerformanceEvidence = Pick<PlaytestEvidence, "environments" | "visualReviewManifests">;
export function performancePreserved(best: PerformanceEvidence | undefined, candidate: PerformanceEvidence) {
  return ["desktop", "mobile"].every(view => {
    const sample = candidate.environments.find(e => e.viewportId === view);
    const baseline = best?.environments.find(e => e.viewportId === view);
    const stats = sample?.actionFrameCadence;
    const timing = sample?.frameTiming;
    const prior = baseline?.frameTiming;
    // Program draw/submit measurements cannot be replaced by browser rAF cadence.
    if (!sample || !baseline || (baseline.renderMode === "hardware" && sample.renderMode !== "hardware")) return false;
    if (prior || timing || candidate.visualReviewManifests?.length) {
      if (!timing || timing.steadyIntervals < 10 ||
          !withinFrameBudget(timing.steadyP50Ms, OFFSCREEN_LIMITS.p50Ms, prior?.steadyP50Ms) ||
          !withinFrameBudget(timing.steadyP95Ms, OFFSCREEN_LIMITS.p95Ms, prior?.steadyP95Ms, OFFSCREEN_LIMITS.p95JitterMs) ||
          !withinFrameBudget(timing.steadyP99Ms, OFFSCREEN_LIMITS.p99Ms) ||
          timing.over50ms / timing.steadyIntervals > OFFSCREEN_LIMITS.over50Ratio ||
          (sample.gameplayCanvasBackend === "webgpu" && timing.source !== "webgpu-submit") ||
          (prior && timing.firstSceneFrameMs > prior.firstSceneFrameMs * 1.15 + 100)) return false;
      if (!baseline.actionFrameCadence && !stats) return true;
    }
    return !!stats &&
      withinFrameBudget(stats.medianFrameIntervalMs, OFFSCREEN_LIMITS.p50Ms, baseline.actionFrameCadence?.medianFrameIntervalMs) &&
      withinFrameBudget(stats.p95FrameIntervalMs, OFFSCREEN_LIMITS.p95Ms,
        baseline.actionFrameCadence?.p95FrameIntervalMs, OFFSCREEN_LIMITS.p95JitterMs) &&
      (stats.over50ms ?? stats.over33ms) / stats.intervals <= OFFSCREEN_LIMITS.over50Ratio;
  });
}

function settledAuthor(run: CodingRunResult): boolean {
  return !run.cancelled && run.settled && !run.errorMessage && run.disposition === "settled";
}

async function authorRefinement(host: StudioHostOpsContext, ctx: OpenProjectSession, manager: CreationJobManager,
  input: AgentTurnTargetedRefinementContext, assignments: ReviewOptions,
  assets: ReturnType<typeof createStagedAssetProducer>, remaining: () => number,
  onStageReceipt: (receipt: StageExecutionReceipt) => void) {
  const { baselineRevision, baselineVerdict, baselineEvidence, plan, signal } = input;
  const { projectId } = ctx.project;
  const receipt = manager.getReceipt();
  const rev = ctx.ledger.getRevision(projectId, baselineRevision);
  const manifest = baselineEvidence && reviewManifestForEvidence(baselineEvidence, true);
  if (!host.codingSessionFactory || !rev || rev.artifactDigestHex !== baselineVerdict.artifactDigestHex ||
      !manifest || !receipt.checkpoint || !receipt.depthMode) return null;
  const selected = baselineVerdict.defects.filter(d => plan.selectedDefectIds.includes(d.defectId)).slice(0, 2);
  if (!selected.length) return null;
  const packet = await buildBlindVisualCriticPacket({ manifest, evidenceBaseDir: ctx.store.storeRoot,
    fallbackEvidenceDir: ctx.store.evidenceDir, originalPrompt: receipt.originalPrompt });
  if (!packet.ok) return null;
  const frameIds = new Set(selected.flatMap(d => d.frameIds));
  const frames = packet.packet.frames.filter(f => frameIds.has(f.slotLabel)).slice(0, 2);
  if (!frames.length) return null;
  const staging = await ctx.store.createIsolatedStagingFromSourceRev(rev.sourceRev, {
    signal, ...(host.externalStagingBaseDir ? { externalBaseDir: host.externalStagingBaseDir } : {}),
  });
  const pending = new Set<Promise<unknown>>();
  let authoring = true;
  try {
    const blenderContext = await blenderStageContext(host.blenderExecutor, signal);
    const session = await host.codingSessionFactory({ project: ctx.project, workspaceDir: staging.stagingWorkspace,
      toolSurface: "unified", onStageReceipt,
      produceStageAsset: async spec => {
        if (!authoring) throw new LedgerConflictError("Refinement authoring ended");
        const job = assets.produceAsset(spec, staging.stagingWorkspace);
        pending.add(job);
        try { return await job; } finally { pending.delete(job); }
      },
    });
    const { blocked, proceduralArtOnly } = readCreatorMediaLimits(receipt.originalPrompt);
    const prompt = [proceduralArtOnly ? "" : assetUpgradeGuidance(ctx.project.engineId, receipt.hardConstraints, selected),
      JSON.stringify({ brief: receipt.originalPrompt, constraints: receipt.hardConstraints, defects: selected }),
    ].filter(Boolean).join("\n\n");
    const now = Date.now();
    const run = await session.run({
      attemptId: randomUUID(), workspaceDir: staging.stagingWorkspace, privateTmpDir: staging.privateTmpDir,
      baseRevision: baselineRevision, nextRevision: baselineRevision + 1, baseSourceRev: rev.sourceRev,
      mode: "execute", effortMode: "deep", signal,
      command: {
        commandId: randomUUID(), projectId, kind: "edit", expectedRevision: baselineRevision,
        expectedCasVersion: receipt.checkpoint.casVersion, workerEpoch: ctx.ledger.getProjectSyncState(projectId)!.workerEpoch,
        prompt, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + remaining()).toISOString(),
      },
      ...(blocked.length ? { blockedMediaKinds: blocked } : {}),
      userPrompt: prompt,
      systemPrompt: [
        "Fix the selected visual defects and required asset or backend gaps. Keep gameplay, controls, constraints and performance intact. Do not publish. The host will rebuild and verify.",
        formatCreatorMediaLimits([receipt.originalPrompt]),
      ].filter(Boolean).join("\n"),
      stageRouting: { ...blenderContext, stage: "targeted-refinement", depthMode: receipt.depthMode, jobId: receipt.jobId,
        projectSessionId: ctx.projectSessionId, ...(receipt.budget ? { deepCreationBudget: receipt.budget } : {}),
        ...(assignments?.stageRouting?.stageAssignments ? { stageAssignments: assignments.stageRouting.stageAssignments } : {}) },
      userAttachments: frames.map(frame => ({ id: randomUUID(), mediaType: frame.mimeType,
        dataUrl: "data:" + frame.mimeType + ";base64," + frame.base64 })),
    });
    authoring = false;
    // Drain in-flight tool calls before the Host snapshots the workspace. Only the
    // settled author result and independent verification decide the candidate's fate.
    await Promise.allSettled(pending);
    ctx.ledger.recordCost({
      entryId: randomUUID(), attemptId: receipt.checkpoint.attemptId, projectId, category: "llm",
      provider: run.provider, model: run.modelId, costUsd: run.costUsd, inputTokens: run.inputTokens,
      outputTokens: run.outputTokens, succeeded: settledAuthor(run),
      createdAt: new Date().toISOString(),
    });
    return { candidateWorkspaceDir: staging.stagingWorkspace, cleanup: staging.cleanup, telemetry: run };
  } catch (error) {
    authoring = false;
    await Promise.allSettled(pending);
    await staging.cleanup();
    throw error;
  }
}

/** A single tracked writer, detached from the foreground turn after SQLite promotion. */
export function scheduleCreationReview(host: StudioHostOpsContext, ctx: OpenProjectSession,
  ownedJob: CreationJobManager, turnOpts?: ReviewOptions) {
  const receipt = ownedJob.getReceipt();
  const checkpoint = receipt.checkpoint;
  if (!checkpoint || receipt.paused || isTerminalCreationJob(receipt) || ctx.backgroundReview ||
      receipt.projectId !== ctx.project.projectId || host.getActiveProject() !== ctx) return;
  const projectId = receipt.projectId;
  const sessionId = ctx.projectSessionId;
  const workerEpoch = ctx.ledger.getProjectSyncState(projectId)?.workerEpoch;
  if (workerEpoch === undefined) return;
  const controller = new AbortController();
  const settled = host.trackProjectWrite(ctx, undefined, async abortController => {
    const cancel = () => abortController.abort(controller.signal.reason);
    controller.signal.addEventListener("abort", cancel, { once: true });
    if (controller.signal.aborted) cancel();
    const owner = [...host.pendingWrites].find(write => write.abortController === abortController);
    const router = new StageModelRouter({ depthMode: receipt.depthMode ?? "auto-refine",
      ...(receipt.budget ? { budget: receipt.budget } : {}),
      assignments: Object.values(turnOpts?.stageRouting?.stageAssignments ?? {}) });
    router.resumeFromReceipt(receipt);
    const previousCost = receipt.stageReceipts?.find(r => r.stage === "targeted-refinement")?.estimatedCostUsd ?? 0;
    let spent = previousCost;
    const remaining = () => router.remainingBudgetMs(creationElapsedMs(ownedJob.getReceipt()),
      (receipt.totalEstimatedCostUsd ?? 0) - previousCost + spent);
    const entry: ActiveCreationJobEntry = { manager: ownedJob, router, attemptId: checkpoint.attemptId,
      pauseRequested: false, startedAtMs: Date.now(), waitingFor: "frames", ...(owner ? { owner } : {}) };
    const owns = (revision: number, casVersion: number, digest: string) => {
      if (host.getActiveProject() !== ctx || ctx.projectSessionId !== sessionId || host.closingProjects.has(ctx) ||
          ctx.backgroundReview?.controller !== controller || ctx.project.projectId !== projectId) return false;
      const sync = ctx.ledger.getProjectSyncState(projectId);
      return !!sync && sync.workerEpoch === workerEpoch && sync.previewRev === revision && !sync.activeAttemptId &&
        sync.casVersion === casVersion && ctx.ledger.getRevision(projectId, revision)?.artifactDigestHex === digest;
    };
    if (!owns(checkpoint.revision, checkpoint.casVersion, checkpoint.artifactDigestHex) || ctx.activeCreationJob) return;
    const dispose = registerActiveCreationJob(ctx, entry);
    const pulse = () => emitLiveStageProgressForProjectOp(host, ctx, ownedJob);
    const timer = setInterval(pulse, CREATION_HEARTBEAT_MS);
    const timeout = setTimeout(() => abortController.abort(new Error("Creation budget exhausted")), remaining());
    timer.unref();
    timeout.unref();
    const withProjectLock = <T>(fn: () => Promise<T>): Promise<T> =>
      withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, async () => {
        const current = await CreationJobManager.load(ctx.canonicalWorkspaceDir);
        if (current?.getReceipt().jobId !== receipt.jobId || ctx.activeCreationJob !== entry) {
          throw new LedgerConflictError("Creation job superseded");
        }
        return fn();
      });
    const canWriteCreationJobForAttempt = (_id: string, guard: { committedRevision: number; expectedPublishedCasVersion: number }) => {
      const best = ownedJob.getReceipt().checkpoint!;
      return !abortController.signal.aborted && !entry.pauseRequested &&
        owns(guard.committedRevision, guard.expectedPublishedCasVersion, best.artifactDigestHex);
    };
    const commitGuard = { committedRevision: checkpoint.revision, expectedPublishedCasVersion: checkpoint.casVersion };
    const originalCreateRequest = receipt.originalPrompt;
    const turnToken = "review-" + receipt.jobId + "-" + randomUUID();
    const rev = ctx.ledger.getRevision(projectId, checkpoint.revision)!;
    const res = { revision: rev, attemptId: checkpoint.attemptId, evidence: ctx.ledger.getEvidence(rev.evidenceId) ?? undefined };
    let stage: StageExecutionReceipt["stage"] = "visual-critic";
    let stageStarted = Date.now();
    let outcome: StageExecutionReceipt["outcome"];
    let failureOutcome: NonNullable<StageExecutionReceipt["outcome"]> = "critic_unavailable";
    let unmetNote: string | undefined;
    let authorReceipt: StageExecutionReceipt | undefined;
    let savedRun = false;
    let modelId = "unavailable";
    let providerId = "visual-critic";
    let completed = false;
    const record = async (status: StageExecutionReceipt["status"]) => {
      if (authorReceipt && !savedRun) {
        await ownedJob.checkpoint({ runs: [...(ownedJob.getReceipt().runs ?? []), authorReceipt].slice(-64) });
        savedRun = true;
      }
      await ownedJob.recordStageReceipt({
        stage, status, assignedModelId: modelId, assignedProviderId: providerId,
        ...(stage === "visual-critic" && status === "completed" ? { actualModelId: modelId, actualProviderId: providerId } : {}),
        ...(authorReceipt ? {
          attemptId: authorReceipt.attemptId, runId: authorReceipt.runId,
          assignedModelId: authorReceipt.assignedModelId, assignedProviderId: authorReceipt.assignedProviderId,
          actualModelId: authorReceipt.actualModelId, actualProviderId: authorReceipt.actualProviderId,
          inputTokens: authorReceipt.inputTokens, outputTokens: authorReceipt.outputTokens,
          attemptFailures: authorReceipt.attemptFailures,
        } : {}),
        ...(stage === "targeted-refinement" ? { estimatedCostUsd: spent } : {}),
        ...(unmetNote ? { unmetNote: unmetNote.slice(0, 500) } : {}),
        ...(outcome ? { outcome } : {}), updatedAtIso: new Date().toISOString(),
        wallTimeMs: Date.now() - stageStarted, artifactDigestHex: ownedJob.getReceipt().checkpoint!.artifactDigestHex,
      });
    };
    try {
      if (!remaining()) return;
      if (receipt.hardConstraints.some(c => c.startsWith("Blender ")) && !ctx.assetProductionJobs) {
        await host.getAssetProductionJobManager();
      }
      await withProjectLock(async () => {
        if (!canWriteCreationJobForAttempt(checkpoint.attemptId, commitGuard)) throw new LedgerConflictError("Stale review");
        if (!receipt.refinementRoundsCompleted && receipt.stage !== "refining") {
          await ownedJob.enterVisualReview({ activeDraftRevision: checkpoint.revision });
          await record("running");
        }
      });
      pulse();
      const projectCritic = visualCriticConfigByProject.get(ctx.project.projectId);
      const adapter =
        turnOpts?.visualCriticAdapter ??
        projectCritic?.visualCriticAdapter ??
        host.visualCriticAdapter;
      const criticAdapter = adapter?.bindReview?.({ projectId, projectSessionId: sessionId, jobId: receipt.jobId,
        revision: checkpoint.revision, artifactDigestHex: checkpoint.artifactDigestHex }) ?? adapter;
      modelId = criticAdapter?.modelId ?? "unavailable";
      const onTargetedRefinementRound: AgentTurnVisualCriticConfig["onTargetedRefinementRound"] =
        turnOpts?.onTargetedRefinementRound ??
        projectCritic?.onTargetedRefinementRound ??
        host.onTargetedRefinementRound;
      const configuredMaxRounds = Math.min(
        router.budget.maxRefinementRounds,
        Math.max(
          0,
          turnOpts?.maxRefinementRounds ??
            projectCritic?.maxRefinementRounds ??
            host.maxVisualRefinementRounds ??
            ownedJob.getReceipt().maxRefinementRounds ??
            DEFAULT_MAX_REFINEMENT_ROUNDS,
        ),
      );
      const outputLocale =
        turnOpts?.outputLocale ??
        projectCritic?.outputLocale ??
        host.visualCriticOutputLocale;
      const projectPolicy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
      const activeGateMode =
        projectPolicy?.profile.visualGateMode ?? res.evidence?.visualGateMode;

      if (
        activeGateMode === "visual-review-v2" &&
        criticAdapter &&
        !abortController.signal.aborted &&
        !entry.pauseRequested &&
        canWriteCreationJobForAttempt(res.attemptId, commitGuard)
      ) {
        const attachVerdictToRevisionInSqlite = async (params: {
          revision: number;
          expectedCasVersion: number;
          expectedArtifactDigestHex: string;
          verdict: VisualCriticVerdict;
          attachToTurnResult: boolean;
        }): Promise<{ revision: NonNullable<TurnExecutionResult["revision"]>; evidence: PlaytestEvidence } | null> => {
          const attached = ctx.ledger.attachVisualCriticVerdict({
            projectId: ctx.project.projectId,
            revision: params.revision,
            expectedCasVersion: params.expectedCasVersion,
            expectedPreviewRevision: params.revision,
            expectedArtifactDigestHex: params.expectedArtifactDigestHex,
            verdict: params.verdict,
          });
          await ctx.store.saveEvidenceBundleImmutable(attached.evidence);
          if (params.attachToTurnResult) {
            res.revision = attached.revision;
            res.evidence = attached.evidence;
          }
          return attached;
        };

        const committedEvidence =
          res.evidence ?? ctx.ledger.getEvidence(res.revision.evidenceId) ?? undefined;
        const baselineManifest = committedEvidence &&
            reviewManifestForEvidence(committedEvidence, criticAdapter.requiresDualViewport);
        const initialCasVersion = checkpoint.casVersion;

        if (!baselineManifest) {
          const missingVerdict = buildPendingVisualReviewVerdict({
            artifactDigestHex:
              committedEvidence?.artifactDigestHex ??
              res.revision.artifactDigestHex,
            evidenceManifestHash: "0".repeat(64),
            reviewerModelId: criticAdapter.modelId,
            blindIsolationVerified: false,
            reason:
              "No VisualReviewEvidenceManifest frames were captured for blind review; preserving playable draft as pending_visual_review.",
          });
          await withProjectLock(async () => {
            if (!canWriteCreationJobForAttempt(res.attemptId, commitGuard)) return;
            await attachVerdictToRevisionInSqlite({
              revision: res.revision!.revision,
              expectedCasVersion: initialCasVersion,
              expectedArtifactDigestHex: res.revision!.artifactDigestHex,
              verdict: missingVerdict,
              attachToTurnResult: true,
            });
            await ownedJob.recordVisualCriticVerdict(missingVerdict, undefined, {
              verdictHistory: [missingVerdict], criticUnavailable: true,
              activeDraftRevision: res.revision!.revision,
              casGuard: () => canWriteCreationJobForAttempt(res.attemptId, commitGuard),
            });
          });
        } else {
          entry.waitingFor = "review";
          const saved = committedEvidence?.visualCriticVerdict;
          const resumed = saved && saved.artifactDigestHex === checkpoint.artifactDigestHex &&
            saved.decision === "needs_targeted_refinement" && receipt.latestCriticVerdictHash;
          const baselineEval = resumed ? { verdict: saved, unavailableReason: undefined } : await evaluateBlindVisualCritic({
            manifest: baselineManifest,
            evidenceBaseDir: ctx.store.storeRoot,
            fallbackEvidenceDir: ctx.store.evidenceDir,
            originalPrompt: originalCreateRequest,
            hardConstraints: ownedJob.getReceipt().hardConstraints,
            ...(outputLocale ? { outputLocale } : {}),
            adapter: criticAdapter,
            signal: abortController.signal,
          });

          const history: VisualCriticVerdict[] = [baselineEval.verdict];
          let bestVerdict = baselineEval.verdict;
          let bestManifest = baselineManifest;
          let bestBaseDir = ctx.store.storeRoot;
          let bestFallbackDir = ctx.store.evidenceDir;
          let bestRevision = res.revision.revision;
          let bestArtifactDigestHex = res.revision.artifactDigestHex;
          let bestCasVersion = initialCasVersion;
          let bestEvidence: PlaytestEvidence | undefined = committedEvidence;

          const makeGuard = () => {
            if (
              !canWriteCreationJobForAttempt(res.attemptId, {
                committedRevision: bestRevision,
                expectedPublishedCasVersion: bestCasVersion,
              })
            ) {
              return false;
            }
            const liveRev = ctx.ledger.getRevision(ctx.project.projectId, bestRevision);
            return Boolean(liveRev && liveRev.artifactDigestHex === bestArtifactDigestHex);
          };

          const baselineRecorded = await withProjectLock(async () => {
            if (!makeGuard()) {
              return { persisted: false as const, stopReason: undefined };
            }
            modelId = criticAdapter.modelId;
            outcome = baselineEval.unavailableReason ? "critic_unavailable" : bestVerdict.decision;
            completed = !baselineEval.unavailableReason;
            await record(completed ? "completed" : "skipped_unmet");
            if (resumed) return { persisted: true, stopReason: undefined };
            const attached = await attachVerdictToRevisionInSqlite({
              revision: bestRevision,
              expectedCasVersion: bestCasVersion,
              expectedArtifactDigestHex: bestArtifactDigestHex,
              verdict: baselineEval.verdict,
              attachToTurnResult: true,
            });
            if (attached) {
              bestEvidence = attached.evidence;
            }
            return ownedJob.recordVisualCriticVerdict(
              baselineEval.verdict,
              undefined,
              {
                verdictHistory: history,
                activeDraftRevision: bestRevision,
                deliverableRevision: bestRevision,
                refinementRoundsCompleted: 0,
                criticUnavailable: Boolean(baselineEval.unavailableReason),
                casGuard: makeGuard,
              },
            );
          });

          pulse();
          if (
            baselineRecorded.persisted &&
            !baselineRecorded.stopReason &&
            bestVerdict.decision === "needs_targeted_refinement" &&
            (onTargetedRefinementRound || criticAdapter.requiresDualViewport) &&
            configuredMaxRounds > 0
          ) {
            for (let roundIndex = (receipt.refinementRoundsCompleted ?? 0) + 1; roundIndex <= configuredMaxRounds; roundIndex += 1) {
              if (!makeGuard() || !remaining()) break;
              stage = "targeted-refinement";
              outcome = undefined;
              failureOutcome = "refinement_author_failed";
              unmetNote = undefined;
              authorReceipt = undefined;
              savedRun = false;
              completed = false;
              stageStarted = Date.now();
              const assignment = router.getPrimaryAssignment(stage);
              modelId = assignment?.modelId ?? "unassigned";
              providerId = assignment?.providerId ?? "author";
              entry.waitingFor = "refinement";
              await withProjectLock(async () => {
                if (!makeGuard()) throw new LedgerConflictError("Refinement baseline changed");
                await record("running");
              });
              pulse();

              const plan = buildTargetedRefinementPlan({
                verdict: bestVerdict,
                roundIndex,
                maxRounds: configuredMaxRounds,
              });
              const assets = createStagedAssetProducer({
                host, ctx, workerEpoch, expectedCasVersion: bestCasVersion,
                ownsCandidate: () => ctx.activeCreationJob === entry && makeGuard(),
                signal: abortController.signal,
              });
              const author = onTargetedRefinementRound ?? ((input: AgentTurnTargetedRefinementContext) =>
                authorRefinement(host, ctx, ownedJob, input, turnOpts, assets, remaining, reported => {
                  if (reported.stage === stage) authorReceipt = reported;
                }));
              const candidate: AgentTurnTargetedRefinementCandidate | null = await author({
                roundIndex,
                maxRounds: configuredMaxRounds,
                plan,
                baselineVerdict: bestVerdict,
                baselineRevision: bestRevision,
                ...(bestEvidence ? { baselineEvidence: bestEvidence } : {}),
                signal: abortController.signal,
              });

              if (!candidate) {
                unmetNote = "The refinement author returned no candidate.";
                break;
              }

              const rejectCandidateAndRecord = async (
                reason: string,
                roundVerdict = bestVerdict,
                failure: "refinement_verification_failed" | "refinement_regressed" | "critic_unavailable" = "refinement_verification_failed",
              ): Promise<boolean> => {
                outcome = failure;
                unmetNote = reason;
                const criticUnavailable = failure === "critic_unavailable";
                await Promise.resolve(candidate.onRejected?.(reason)).catch(() => {});
                history.push(VisualCriticVerdictSchema.parse({
                  ...roundVerdict, decision: criticUnavailable ? "pending_visual_review" : "rejected_regression",
                }));
                const recorded = await ownedJob.recordVisualCriticVerdict(
                  bestVerdict,
                  plan,
                  {
                    verdictHistory: history,
                    activeDraftRevision: bestRevision,
                    refinementRoundsCompleted: roundIndex,
                    criticUnavailable,
                    casGuard: makeGuard,
                    withLock: withProjectLock,
                  },
                );
                return !recorded.persisted || Boolean(recorded.stopReason);
              };

              let roundCacheRoot: string | null = null;
              try {
                const run = candidate.telemetry;
                if (run) {
                  // Desktop reports provisional status and tool retries. Preserve them
                  // for audit, but never use them to veto a settled author's output.
                  const provisional = run.stageReceipt ?? authorReceipt;
                  spent += run.costUsd;
                  authorReceipt = {
                    status: settledAuthor(run) ? "pending" : "failed", wallTimeMs: Date.now() - stageStarted,
                    updatedAtIso: new Date().toISOString(), ...provisional, stage, attemptId: run.attemptId,
                    assignedProviderId: provisional?.assignedProviderId ?? run.stageAssignment?.providerId ?? run.provider,
                    assignedModelId: provisional?.assignedModelId ?? run.stageAssignment?.modelId ?? run.modelId,
                    actualProviderId: run.provider, actualModelId: run.modelId, inputTokens: run.inputTokens,
                    outputTokens: run.outputTokens, estimatedCostUsd: run.costUsd,
                  };
                  if (!settledAuthor(run)) {
                    unmetNote = run.errorMessage || (run.cancelled ? "Refinement author cancelled." :
                      `Refinement author did not settle (${run.disposition}).`);
                    break;
                  }
                }
                if (!makeGuard() || !remaining()) break;
                failureOutcome = "refinement_verification_failed";
                if (authorReceipt) await withProjectLock(async () => {
                  if (!makeGuard()) throw new LedgerConflictError("Refinement baseline changed");
                  await record("running");
                });

                // Strict P1-2 isolation & required hard-gate check
                if (
                  !candidate.candidateWorkspaceDir ||
                  path.resolve(candidate.candidateWorkspaceDir) ===
                    path.resolve(ctx.canonicalWorkspaceDir) ||
                  (!candidate.hardGates && !candidate.telemetry)
                ) {
                  const shouldStop = await rejectCandidateAndRecord(
                    "Refinement candidate must provide an isolated candidateWorkspaceDir and explicit hardGates.",
                  );
                  if (shouldStop) break;
                  continue;
                }

                if (!makeGuard()) break;
                entry.waitingFor = "verification";
                pulse();
                let capturedCandidate: CachedVerifiedCandidatePlaytest | undefined;
                let reviewedSourceRev: string | undefined;
                const candPlaytestRes = await playtestCandidateWorkspaceOp(host, {
                  candidateWorkspaceDir: candidate.candidateWorkspaceDir,
                  prepareSnapshot: async workspace => {
                    await assets.checkStagedAssets(workspace);
                    reviewedSourceRev = await ctx.store.computeSourceDigest(workspace, abortController.signal);
                  },
                  turnToken,
                  trustedCreatorRequest: originalCreateRequest,
                  signal: abortController.signal,
                  onVerifiedEvidence: async (verified) => {
                    const cacheDir = await mkdtemp(
                      path.join(os.tmpdir(), "pm-refine-pt-cache-"),
                    );
                    const copiedEvDir = path.join(cacheDir, "evidence");
                    roundCacheRoot = cacheDir;
                    await cp(verified.evidenceDir, copiedEvDir, { recursive: true });
                    capturedCandidate = {
                      artifactDigestHex: verified.artifactDigestHex,
                      seed: verified.seed,
                      startSceneId: verified.startSceneId,
                      testSuiteVersion: verified.testSuiteVersion,
                      profileFingerprint: canonicalProfileFingerprint(verified.profile),
                      evidenceDir: copiedEvDir,
                      evidenceBaseDir: cacheDir,
                      origEvidenceDir: verified.evidenceDir,
                      evidence: structuredClone(verified.evidence),
                    };
                  },
                });

                const candManifest = capturedCandidate &&
                  reviewManifestForEvidence(capturedCandidate.evidence, criticAdapter.requiresDualViewport);
                const expectedSourceRev = reviewedSourceRev;

                if (
                  !candPlaytestRes.ok ||
                  !candPlaytestRes.promotable ||
                  capturedCandidate?.evidence.verificationLevel !== "gameplay_verified" ||
                  capturedCandidate.evidence.verificationTrack !== "full_gate" ||
                  capturedCandidate.evidence.needsFullShipCheck ||
                  capturedCandidate.artifactDigestHex === bestArtifactDigestHex ||
                  !expectedSourceRev ||
                  !candManifest ||
                  !roundCacheRoot ||
                  capturedCandidate.evidence.artifactDigestHex !==
                    capturedCandidate.artifactDigestHex ||
                  candManifest.artifactDigestHex !== capturedCandidate.artifactDigestHex
                ) {
                  const shouldStop = await rejectCandidateAndRecord(
                    capturedCandidate?.artifactDigestHex === bestArtifactDigestHex
                      ? "Refinement artifact unchanged from the current playable version."
                      : `Refinement failed host playtest or visual manifest capture (${candPlaytestRes.summary}).`,
                  );
                  if (shouldStop) break;
                  continue;
                }

                if (!makeGuard()) break;
                entry.waitingFor = "review";
                failureOutcome = "critic_unavailable";
                pulse();
                const candEval = await evaluateBlindVisualCritic({
                  manifest: candManifest,
                  evidenceBaseDir: capturedCandidate.evidenceBaseDir,
                  fallbackEvidenceDir: capturedCandidate.evidenceDir,
                  originalPrompt: originalCreateRequest,
                  hardConstraints: ownedJob.getReceipt().hardConstraints,
                  ...(outputLocale ? { outputLocale } : {}),
                  adapter: criticAdapter,
                  signal: abortController.signal,
                });

                if (!makeGuard() || !remaining()) break;
                if (candEval.unavailableReason) {
                  const shouldStop = await rejectCandidateAndRecord(candEval.unavailableReason, candEval.verdict,
                    candEval.verdict.blindIsolationVerified ? "critic_unavailable" : "refinement_verification_failed");
                  if (shouldStop) break;
                  continue;
                }
                const pairwiseRes = await compareCandidatesBlindAB({
                  candidateAId: `rev-${bestRevision}`,
                  maxFramesPerCandidate: 8,
                  manifestA: bestManifest,
                  evidenceBaseDirA: bestBaseDir,
                  fallbackEvidenceDirA: bestFallbackDir,
                  candidateBId: `round-${roundIndex}`,
                  manifestB: candManifest,
                  evidenceBaseDirB: capturedCandidate.evidenceBaseDir,
                  fallbackEvidenceDirB: capturedCandidate.evidenceDir,
                  originalPrompt: originalCreateRequest,
                  hardConstraints: ownedJob.getReceipt().hardConstraints,
                  ...(outputLocale ? { outputLocale } : {}),
                  adapter: criticAdapter,
                  signal: abortController.signal,
                });

                if (!makeGuard() || !remaining()) break;
                if (!pairwiseRes.ok) {
                  await rejectCandidateAndRecord(pairwiseRes.reason,
                    candEval.verdict, "critic_unavailable");
                  break;
                }
                failureOutcome = "refinement_verification_failed";
                const evaluatedVerdict = VisualCriticVerdictSchema.parse({
                  ...candEval.verdict, pairwise: pairwiseRes.pairwise,
                });

                const nextChecks = ctx.ledger.creationMachineChecks(projectId, bestRevision + 1, capturedCandidate.evidence);
                const currentChecks = ownedJob.getReceipt().machineChecks?.at(-1);
                const effectiveHardGates: CandidateAdoptionHardGates = {
                  gameplayHardGatePassed:
                    candidate.hardGates?.gameplayHardGatePassed !== false &&
                    candPlaytestRes.promotable === true &&
                    capturedCandidate.evidence.playabilityStatus !== "failed",
                  performanceHardGatePassed:
                    candidate.hardGates?.performanceHardGatePassed !== false &&
                    performancePreserved(bestEvidence, capturedCandidate.evidence),
                  hardConstraintsRegressed:
                    candidate.hardGates?.hardConstraintsRegressed === true ||
                    (currentChecks?.webgpu === "satisfied" && nextChecks.check.webgpu !== "satisfied") ||
                    (currentChecks?.blender === "satisfied" && !await preservesBlenderAdoption(
                      ctx, ctx.ledger.getRevision(projectId, bestRevision)!.sourceRev, candidate.candidateWorkspaceDir, assets.staged)),
                };

                const adoption = shouldAdoptRefinedCandidate({
                  baseline: bestVerdict,
                  candidate: evaluatedVerdict,
                  pairwise: pairwiseRes.pairwise,
                  hardGates: effectiveHardGates,
                });

                if (!adoption.adopt || pairwiseRes.pairwise.winner !== "B" ||
                    pairwiseRes.pairwise.scoreDelta <= 0 || evaluatedVerdict.overallScore < bestVerdict.overallScore) {
                  const shouldStop = await rejectCandidateAndRecord(
                    adoption.adopt ? "Refinement did not win blind A/B with a non-decreasing score." : adoption.reason,
                    evaluatedVerdict, "refinement_regressed",
                  );
                  if (shouldStop) break;
                  continue;
                }

                // P1-2: Candidate passed gates & beat baseline — MUST be committed to SQLite
                // as a real new revision with exact CAS & artifactDigestHex BEFORE projecting receipt!
                if (!makeGuard() || !remaining()) break;
                entry.waitingFor = "commit";
                pulse();
                const liveSyncBeforeCommit = ctx.ledger.getProjectSyncState(
                  ctx.project.projectId,
                );
                if (
                  !liveSyncBeforeCommit || liveSyncBeforeCommit.workerEpoch !== workerEpoch ||
                  liveSyncBeforeCommit.previewRev !== bestRevision ||
                  liveSyncBeforeCommit.casVersion !== bestCasVersion
                ) {
                  await Promise.resolve(
                    candidate.onRejected?.("CAS conflict before committing refined candidate."),
                  ).catch(() => {});
                  break;
                }

                const gatePassed =
                  evaluatedVerdict.decision === "visual_passed" &&
                  evaluateVisualCriticGate(evaluatedVerdict).passed;
                const nextDeliveryStatus = gatePassed
                  ? "visual_passed"
                  : evaluatedVerdict.decision === "pending_visual_review"
                    ? "pending_visual_review"
                    : "visual_needs_refinement";
                const evidenceWithVerdict = PlaytestEvidenceSchema.parse({
                  ...capturedCandidate.evidence,
                  visualCriticVerdict: evaluatedVerdict,
                  visualDeliveryStatus: nextDeliveryStatus,
                  ...(capturedCandidate.evidence.visualAssessment
                    ? {
                        visualAssessment: {
                          ...capturedCandidate.evidence.visualAssessment,
                          visualDeliveryStatus: nextDeliveryStatus,
                        },
                      }
                    : {}),
                });
                const cachedForCommit = {
                  ...capturedCandidate,
                  evidence: evidenceWithVerdict,
                };
                const baseRevSnap =
                  ctx.ledger.getSessionSnapshot(ctx.project.projectId, bestRevision) ??
                  undefined;
                const refineSummary =
                  candidate.summary?.trim() ||
                  `Targeted visual refinement round ${roundIndex}`;
                const expectedCandidateDigest = capturedCandidate.artifactDigestHex;

                let commitRes: TurnExecutionResult | null = null;
                try {
                  commitRes = await host.runOrchestratedTurn({
                    ctx,
                    kind: "edit",
                    turnToken,
                    abortController,
                    sessionOverride: createIsolatedRefinementCommitSession(
                      candidate.candidateWorkspaceDir,
                      workspace => ctx.store.verifyWorkspaceMatchesSourceRev(workspace, expectedSourceRev),
                      refineSummary,
                      baseRevSnap,
                    ),
                    recordVisibleChat: false,
                    maxAiRepairRounds: 0,
                    verificationTrack: "full_gate",
                    requireReviewedEvidence: true,
                    verifyCandidateArtifact: (builtArt) => {
                      if (builtArt.artifactDigestHex !== expectedCandidateDigest) {
                        throw new Error(
                          `Refinement candidate artifactDigestHex drifted before commit (expected ${expectedCandidateDigest}, got ${builtArt.artifactDigestHex})`,
                        );
                      }
                    },
                    tryReuseVerifiedEvidence: async (reuseReq) => {
                      if (
                        reuseReq.artifactDigestHex !== cachedForCommit.artifactDigestHex ||
                        reuseReq.seed !== cachedForCommit.seed ||
                        reuseReq.startSceneId !== cachedForCommit.startSceneId ||
                        reuseReq.testSuiteVersion !== cachedForCommit.testSuiteVersion ||
                        canonicalProfileFingerprint(reuseReq.profile) !==
                          cachedForCommit.profileFingerprint
                      ) {
                        return null;
                      }
                      return relocateVerifiedPlaytestEvidence(
                        cachedForCommit,
                        reuseReq.evidenceOutDir,
                        reuseReq.evidenceBaseDir,
                        { profile: reuseReq.profile },
                      );
                    },
                    command: {
                      commandId: `studio-refine-r${roundIndex}-${randomUUID().slice(0, 8)}`,
                      projectId: ctx.project.projectId,
                      expectedRevision: bestRevision,
                      expectedCasVersion: bestCasVersion,
                      workerEpoch: liveSyncBeforeCommit.workerEpoch,
                      kind: "edit",
                      prompt: refineSummary,
                      verificationTrack: "full_gate",
                      createdAt: new Date().toISOString(),
                      expiresAt: new Date(Date.now() + remaining()).toISOString(),
                    },
                  });
                } catch (commitErr) {
                  const reason =
                    commitErr instanceof Error ? commitErr.message : String(commitErr);
                  const shouldStop = await rejectCandidateAndRecord(
                    `Refined candidate failed SQLite CAS commit: ${reason}`,
                    evaluatedVerdict,
                  );
                  if (shouldStop) break;
                  continue;
                }

                if (
                  !commitRes?.committed ||
                  !commitRes.revision ||
                  commitRes.revision.artifactDigestHex !== expectedCandidateDigest ||
                  commitRes.publication?.casVersion === undefined
                ) {
                  const shouldStop = await rejectCandidateAndRecord(
                    commitRes?.errorMessage ??
                      "Refined candidate did not commit as a digest-verified revision.",
                    evaluatedVerdict,
                  );
                  if (shouldStop) break;
                  continue;
                }

                // Commit succeeded in SQLite! Update authoritative pointers and project
                // CreationJob receipt onto the NEW committed revision inside the shared lock.
                const committedNewRev = commitRes.revision;
                const committedNewCas = commitRes.publication.casVersion;
                history.push(evaluatedVerdict);

                const recordedRound = await withProjectLock(async () => {
                  const liveSync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
                  const liveRev = ctx.ledger.getRevision(
                    ctx.project.projectId,
                    committedNewRev.revision,
                  );
                  if (
                    !liveSync || liveSync.workerEpoch !== workerEpoch || abortController.signal.aborted || entry.pauseRequested ||
                    liveSync.previewRev !== committedNewRev.revision ||
                    liveSync.casVersion !== committedNewCas ||
                    !liveRev ||
                    liveRev.artifactDigestHex !== expectedCandidateDigest
                  ) {
                    return { persisted: false as const, stopReason: undefined };
                  }

                  let finalRev = liveRev;
                  let finalEv =
                    ctx.ledger.getEvidence(liveRev.evidenceId) ?? commitRes!.evidence;
                  if (
                    !finalEv?.visualCriticVerdict ||
                    finalEv.visualCriticVerdict.artifactDigestHex !==
                      expectedCandidateDigest
                  ) {
                    const attached = await attachVerdictToRevisionInSqlite({
                      revision: liveRev.revision,
                      expectedCasVersion: committedNewCas,
                      expectedArtifactDigestHex: expectedCandidateDigest,
                      verdict: evaluatedVerdict,
                      attachToTurnResult: false,
                    });
                    if (attached) {
                      finalRev = attached.revision;
                      finalEv = attached.evidence;
                    }
                  }

                  bestVerdict = evaluatedVerdict;
                  bestRevision = finalRev.revision;
                  bestArtifactDigestHex = finalRev.artifactDigestHex;
                  bestCasVersion = committedNewCas;
                  bestEvidence = finalEv ?? undefined;
                  bestManifest = (finalEv && reviewManifestForEvidence(finalEv, criticAdapter.requiresDualViewport)) ?? bestManifest;
                  bestBaseDir = ctx.store.storeRoot;
                  bestFallbackDir = ctx.store.evidenceDir;

                  if (!commitRes!.workspaceSyncPending && finalEv?.promotable) {
                    await assets.confirm(ownedJob, finalRev, committedNewCas, () =>
                      !abortController.signal.aborted && !entry.pauseRequested && ctx.activeCreationJob === entry &&
                      owns(bestRevision, bestCasVersion, bestArtifactDigestHex));
                  }
                  await refreshCreationChecks(ctx, ownedJob, finalRev, finalEv!, committedNewCas, commitRes!.attemptId);
                  outcome = bestVerdict.decision;
                  completed = true;
                  await record("completed");
                  return ownedJob.recordVisualCriticVerdict(bestVerdict, plan, {
                    verdictHistory: history,
                    activeDraftRevision: bestRevision,
                    deliverableRevision: bestRevision,
                    refinementRoundsCompleted: roundIndex,
                    casGuard: makeGuard,
                  });
                });

                pulse();
                if (!recordedRound.persisted || recordedRound.stopReason) {
                  break;
                }
              } finally {
                await candidate.cleanup?.();
                if (roundCacheRoot) {
                  await rm(roundCacheRoot, { recursive: true, force: true }).catch(
                    () => {},
                  );
                }
              }
            }
          }
        }
      }

    } catch (error) {
      outcome = failureOutcome;
      completed = false;
      unmetNote = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(timeout);
      clearInterval(timer);
      controller.signal.removeEventListener("abort", cancel);
      try {
        await withProjectLock(async () => {
          const current = ownedJob.getReceipt();
          const best = current.checkpoint!;
          if (!owns(best.revision, best.casVersion, best.artifactDigestHex) || current.paused) return;
          const cancelled = abortController.signal.aborted;
          if (!remaining()) outcome = "budget_exhausted";
          else if (cancelled) outcome = "user_cancelled";
          else if (!outcome) outcome = failureOutcome;
          const failed = outcome === "refinement_author_failed" || outcome === "refinement_verification_failed";
          await record(cancelled ? "cancelled" : completed ? "completed" : failed ? "failed" : "skipped_unmet");
          if (!isTerminalCreationJob(current)) await ownedJob.stopWithGaps({ reason: outcome });
        });
      } finally {
        dispose();
        pulse();
      }
    }
  }).catch(() => {
    // The committed revision is durable. Reopening can resume only its exact checkpoint.
  }).finally(() => {
    if (ctx.backgroundReview?.controller === controller) delete ctx.backgroundReview;
  });
  ctx.backgroundReview = { controller, settled };
}
