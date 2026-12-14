import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  PlaytestEvidenceSchema,
  VisualCriticVerdictSchema,
  evaluateVisualCriticGate,
  formatDirectorSpecPromptBlock,
  formatQuestionnaireAnswers,
  type CodingSession,
  type DeepCreationStageId,
  type PlaytestEvidence,
  type SessionSnapshot,
  type StageExecutionReceipt,
  type StageModelAssignment,
  type TargetedRefinementPlan,
  type VisualCriticVerdict,
  type VisualReviewEvidenceManifest,
} from "@pressmake/protocol";
import {
  LedgerConflictError,
  readDesignConstraintsFromSourceRev,
  removeUnapprovedInitialLocks,
  resolveInvokedSkills,
  withExclusiveWorkspaceLock,
  type ResolveInvokedSkillsOptions,
  type TurnExecutionResult,
} from "@pressmake/core";
import { startDirectorArtwork } from "../director-artwork.js";
import {
  CreationJobManager,
  DEFAULT_MAX_REFINEMENT_ROUNDS,
  buildTargetedRefinementPlan,
  detectHardRequirementGaps,
  shouldAdoptRefinedCandidate,
  type CandidateAdoptionHardGates,
} from "../../director/creation-job.js";
import {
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
  type SimulateGameRequest,
  type StudioHostOpsContext,
  type StudioPlaySessionActionResult,
} from "../types.js";
import {
  prepareDeepStageTurnRoutingOp,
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
  readonly hardGates: CandidateAdoptionHardGates;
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
): Promise<void> {
  const existingEntries = await readdir(targetWorkspaceDir, { withFileTypes: true }).catch(() => []);
  for (const entry of existingEntries) {
    if (SKIP_REFINEMENT_SYNC_NAMES.has(entry.name)) continue;
    await rm(path.join(targetWorkspaceDir, entry.name), { recursive: true, force: true });
  }
  const sourceEntries = await readdir(sourceCandidateDir, { withFileTypes: true });
  for (const entry of sourceEntries) {
    if (SKIP_REFINEMENT_SYNC_NAMES.has(entry.name)) continue;
    await cp(
      path.join(sourceCandidateDir, entry.name),
      path.join(targetWorkspaceDir, entry.name),
      { recursive: true },
    );
  }
}

function createIsolatedRefinementCommitSession(
  sourceCandidateDir: string,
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
      await syncIsolatedCandidateToWorkspace(sourceCandidateDir, runReq.workspaceDir);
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
  return host.trackProjectWrite(ctx, turnToken, async (abortController) => {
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
    const requestedDeepMode =
      req.depthMode === "auto-refine" || req.depthMode === "deep-aaa"
        ? req.depthMode
        : turnOpts?.stageRouting
          ? "auto-refine"
          : undefined;
    const stageState: { current?: DeepStageTurnContext } = {};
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
    const ensureCreationJobStartedForAttempt = async (
      attemptId: string,
      opts?: { committedRevision?: number; expectedPublishedCasVersion?: number; requireActiveSlot?: boolean },
    ): Promise<CreationJobManager | null> => {
      if (!canWriteCreationJobForAttempt(attemptId, opts)) return null;
      if (creationJobState.manager && creationJobState.attemptId === attemptId) return creationJobState.manager;
      try {
        const gaps = detectHardRequirementGaps(originalCreateRequest, {
          ...(ctx.project.engineId === "three-3d" ? { activeBackend: "webgl2" } : {}),
        });
        const started = await CreationJobManager.start(ctx.canonicalWorkspaceDir, {
          projectId: ctx.project.projectId,
          originalPrompt: originalCreateRequest,
          hardConstraints: gaps.hardConstraints,
          unmetRequirements: gaps.unmetRequirements,
        });
        creationJobState.manager = started;
        creationJobState.attemptId = attemptId;
        return started;
      } catch {
        return null;
      }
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
          } else if (isBlankOriginalCreate && !creationJobState.manager) {
            await withExclusiveWorkspaceLock(ctx.store.locksDir, ctx.canonicalWorkspaceDir, () =>
              ensureCreationJobStartedForAttempt(input.attemptId, { requireActiveSlot: true }),
              { signal: abortController.signal });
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
                }
              : input;
            stageWorkspace = attemptWorkDir;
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
        ...(isInitialCreate && ctx.project.skeletonId === "blank" && ctx.project.archetypeId
          ? { originalRequest: originalCreateRequest } : {}),
        skills: toCodingSkills(skills),
        ...(invoked.block || artwork || preparedPrompt ? { extraSystemPromptBlocks: [
          invoked.block,
          preparedPrompt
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
                await ownedJob.enterVisualReview({ activeDraftRevision: res.revision!.revision });
              });

              const projectCritic = visualCriticConfigByProject.get(ctx.project.projectId);
              const criticAdapter =
                turnOpts?.visualCriticAdapter ??
                projectCritic?.visualCriticAdapter ??
                host.visualCriticAdapter;
              const onTargetedRefinementRound =
                turnOpts?.onTargetedRefinementRound ??
                projectCritic?.onTargetedRefinementRound ??
                host.onTargetedRefinementRound;
              const configuredMaxRounds = Math.min(
                3,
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
                !stageState.current?.isPausedAtStageBoundary() &&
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
                const baselineManifest =
                  committedEvidence?.visualReviewEvidence ??
                  committedEvidence?.visualAssessment?.visualReviewEvidence;
                const initialCasVersion =
                  res.publication?.casVersion ??
                  ctx.ledger.getProjectSyncState(ctx.project.projectId)?.casVersion ??
                  0;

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
                      verdictHistory: [missingVerdict],
                      activeDraftRevision: res.revision!.revision,
                      casGuard: () => canWriteCreationJobForAttempt(res.attemptId, commitGuard),
                    });
                  });
                } else {
                  const baselineEval = await evaluateBlindVisualCritic({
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

                  if (
                    baselineRecorded.persisted &&
                    !baselineRecorded.stopReason &&
                    bestVerdict.decision === "needs_targeted_refinement" &&
                    onTargetedRefinementRound &&
                    configuredMaxRounds > 0
                  ) {
                    for (let roundIndex = 1; roundIndex <= configuredMaxRounds; roundIndex += 1) {
                      if (stageState.current?.isPausedAtStageBoundary()) {
                        stageState.current.emitProgress(res.attemptId);
                        break;
                      }
                      if (abortController.signal.aborted) {
                        await ownedJob.recordVisualCriticVerdict(bestVerdict, undefined, {
                          verdictHistory: history,
                          activeDraftRevision: bestRevision,
                          refinementRoundsCompleted: roundIndex - 1,
                          userCancelled: true,
                          casGuard: makeGuard,
                          withLock: withProjectLock,
                        });
                        break;
                      }
                      if (!makeGuard()) break;

                      const plan = buildTargetedRefinementPlan({
                        verdict: bestVerdict,
                        roundIndex,
                        maxRounds: configuredMaxRounds,
                      });
                      const candidate = await onTargetedRefinementRound({
                        roundIndex,
                        maxRounds: configuredMaxRounds,
                        plan,
                        baselineVerdict: bestVerdict,
                        baselineRevision: bestRevision,
                        ...(bestEvidence ? { baselineEvidence: bestEvidence } : {}),
                        signal: abortController.signal,
                      });

                      if (!candidate) {
                        await ownedJob.recordVisualCriticVerdict(bestVerdict, plan, {
                          verdictHistory: history,
                          activeDraftRevision: bestRevision,
                          refinementRoundsCompleted: roundIndex - 1,
                          ...(abortController.signal.aborted
                            ? { userCancelled: true }
                            : { criticUnavailable: true }),
                          casGuard: makeGuard,
                          withLock: withProjectLock,
                        });
                        break;
                      }

                      const rejectCandidateAndRecord = async (
                        reason: string,
                        roundVerdict: VisualCriticVerdict,
                        criticUnavailable = false,
                      ): Promise<boolean> => {
                        await Promise.resolve(candidate.onRejected?.(reason)).catch(() => {});
                        history.push(roundVerdict);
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

                      // Strict P1-2 isolation & required hard-gate check
                      if (
                        !candidate.candidateWorkspaceDir ||
                        path.resolve(candidate.candidateWorkspaceDir) ===
                          path.resolve(ctx.canonicalWorkspaceDir) ||
                        !candidate.hardGates
                      ) {
                        const rejectedEntry = VisualCriticVerdictSchema.parse({
                          ...bestVerdict,
                          decision: "rejected_regression",
                        });
                        const shouldStop = await rejectCandidateAndRecord(
                          "Refinement candidate must provide an isolated candidateWorkspaceDir and explicit hardGates.",
                          rejectedEntry,
                        );
                        if (shouldStop) break;
                        continue;
                      }

                      let roundCacheRoot: string | null = null;
                      try {
                        let capturedCandidate:
                          | {
                              artifactDigestHex: string;
                              seed: number;
                              startSceneId: string;
                              testSuiteVersion: string;
                              profileFingerprint: string;
                              evidenceDir: string;
                              evidenceBaseDir: string;
                              origEvidenceDir: string;
                              evidence: PlaytestEvidence;
                            }
                          | undefined;

                        const candPlaytestRes = await playtestCandidateWorkspaceOp(host, {
                          candidateWorkspaceDir: candidate.candidateWorkspaceDir,
                          ...(turnToken ? { turnToken } : {}),
                          trustedCreatorRequest:
                            sealedConstraints?.creatorRequest ?? originalCreateRequest,
                          signal: abortController.signal,
                          onVerifiedEvidence: async (verified) => {
                            const cacheDir = await mkdtemp(
                              path.join(os.tmpdir(), "pm-refine-pt-cache-"),
                            );
                            const copiedEvDir = path.join(cacheDir, "evidence");
                            await cp(verified.evidenceDir, copiedEvDir, { recursive: true });
                            roundCacheRoot = cacheDir;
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

                        const candManifest =
                          capturedCandidate?.evidence.visualReviewEvidence ??
                          capturedCandidate?.evidence.visualAssessment?.visualReviewEvidence;

                        if (
                          !candPlaytestRes.ok ||
                          !candPlaytestRes.promotable ||
                          !capturedCandidate ||
                          !candManifest ||
                          !roundCacheRoot ||
                          capturedCandidate.evidence.artifactDigestHex !==
                            capturedCandidate.artifactDigestHex ||
                          candManifest.artifactDigestHex !== capturedCandidate.artifactDigestHex
                        ) {
                          const rejectedEntry = VisualCriticVerdictSchema.parse({
                            ...bestVerdict,
                            decision: "rejected_regression",
                          });
                          const shouldStop = await rejectCandidateAndRecord(
                            `Refinement candidate failed real host playtest or digest-bound visual manifest capture (${candPlaytestRes.summary}).`,
                            rejectedEntry,
                          );
                          if (shouldStop) break;
                          continue;
                        }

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

                        let evaluatedVerdict = candEval.verdict;
                        const pairwiseRes =
                          !candEval.unavailableReason && criticAdapter.compareBlindPairwise
                            ? await compareCandidatesBlindAB({
                                candidateAId: `rev-${bestRevision}`,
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
                              })
                            : null;

                        if (pairwiseRes?.ok) {
                          evaluatedVerdict = VisualCriticVerdictSchema.parse({
                            ...evaluatedVerdict,
                            pairwise: pairwiseRes.pairwise,
                          });
                        }

                        const effectiveHardGates: CandidateAdoptionHardGates = {
                          gameplayHardGatePassed:
                            candidate.hardGates.gameplayHardGatePassed === true &&
                            candPlaytestRes.promotable === true &&
                            capturedCandidate.evidence.playabilityStatus !== "failed",
                          performanceHardGatePassed:
                            candidate.hardGates.performanceHardGatePassed === true,
                          hardConstraintsRegressed:
                            candidate.hardGates.hardConstraintsRegressed === true,
                        };

                        const adoption = shouldAdoptRefinedCandidate({
                          baseline: bestVerdict,
                          candidate: evaluatedVerdict,
                          ...(pairwiseRes?.ok ? { pairwise: pairwiseRes.pairwise } : {}),
                          hardGates: effectiveHardGates,
                        });

                        if (!adoption.adopt) {
                          const rejectedEntry = VisualCriticVerdictSchema.parse({
                            ...evaluatedVerdict,
                            decision: candEval.unavailableReason
                              ? "pending_visual_review"
                              : "rejected_regression",
                          });
                          const shouldStop = await rejectCandidateAndRecord(
                            adoption.reason,
                            rejectedEntry,
                            Boolean(candEval.unavailableReason),
                          );
                          if (shouldStop) break;
                          continue;
                        }

                        // P1-2: Candidate passed gates & beat baseline — MUST be committed to SQLite
                        // as a real new revision with exact CAS & artifactDigestHex BEFORE projecting receipt!
                        const liveSyncBeforeCommit = ctx.ledger.getProjectSyncState(
                          ctx.project.projectId,
                        );
                        if (
                          !liveSyncBeforeCommit ||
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
                              refineSummary,
                              baseRevSnap,
                            ),
                            recordVisibleChat: false,
                            maxAiRepairRounds: 0,
                            verificationTrack: "full_gate",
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
                              expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
                            },
                          });
                        } catch (commitErr) {
                          const reason =
                            commitErr instanceof Error ? commitErr.message : String(commitErr);
                          const rejectedEntry = VisualCriticVerdictSchema.parse({
                            ...evaluatedVerdict,
                            decision: "rejected_regression",
                          });
                          const shouldStop = await rejectCandidateAndRecord(
                            `Refined candidate failed SQLite CAS commit: ${reason}`,
                            rejectedEntry,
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
                          const rejectedEntry = VisualCriticVerdictSchema.parse({
                            ...evaluatedVerdict,
                            decision: "rejected_regression",
                          });
                          const shouldStop = await rejectCandidateAndRecord(
                            commitRes?.errorMessage ??
                              "Refined candidate did not commit as a digest-verified revision.",
                            rejectedEntry,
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
                            !liveSync ||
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
                          bestManifest =
                            finalEv?.visualReviewEvidence ??
                            finalEv?.visualAssessment?.visualReviewEvidence ??
                            bestManifest;
                          bestBaseDir = ctx.store.storeRoot;
                          bestFallbackDir = ctx.store.evidenceDir;

                          res.revision = finalRev;
                          if (commitRes!.publication) res.publication = commitRes!.publication;
                          if (finalEv) res.evidence = finalEv;
                          if (commitRes!.artifact) res.artifact = commitRes!.artifact;
                          res.keptRevision = finalRev.revision;

                          return ownedJob.recordVisualCriticVerdict(bestVerdict, plan, {
                            verdictHistory: history,
                            activeDraftRevision: bestRevision,
                            deliverableRevision: bestRevision,
                            refinementRoundsCompleted: roundIndex,
                            casGuard: makeGuard,
                          });
                        });

                        if (!recordedRound.persisted || recordedRound.stopReason) {
                          break;
                        }
                      } finally {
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
        stageState.current.emitProgress(res.attemptId);
      }
      return res;
    } finally {
      abortController.signal.removeEventListener("abort", onAbortPlaySessions);
      stageState.current?.dispose();
      artwork?.close();
      await cleanupTurnPlaySessions();
      await evidenceCache.cleanup();
    }
  });
}
