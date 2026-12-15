import { createRestrictedWorkspaceOps, mediaPermissionDigest, modelScope, stageModelVisible } from "@pressmake/core";
import { firstPlayablePolicy, requiresExperienceProbe } from "@pressmake/protocol";
import { resolveHealthyTempDir } from "@pressmake/core";
import { creationMediaPolicy } from "@pressmake/protocol";
import { randomUUID } from "node:crypto";
import { cp, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import {
  PlaytestEvidenceSchema,
  hasPlayableCheckpointEvidence,
  CREATION_HEARTBEAT_MS,
  canonicalJson,
  reviewManifestForEvidence,
  VisualCriticVerdictSchema,
  evaluateVisualCriticGate,
  shouldStopRefinementLoop,
  formatDirectorSpecPromptBlock,
  formatQuestionnaireAnswers,
  formatCreatorMediaLimits,
  readCreatorMediaLimits,
  truncateCreationDiagnostic,
  type AiRepairFeedback,
  type AuthorLease,
  type PlayableCheckpoint,
  type BuiltArtifact,
  CreationTimer,
  type CreationJobReceipt,
  type CodingRunResult,
  type CodingSession,
  type DeepCreationBudget,
  type DeepCreationStageId,
  type PlaytestEvidence,
  type SessionSnapshot,
  type StageExecutionReceipt,
  type StageModelAssignment,
  type TargetedRefinementPlan,
  type VisualCriticPairwiseResult,
  type VisualCriticVerdict,
} from "@pressmake/protocol";
import {
  copyTrackedWorkspace,
  hasAuthorChanges,
  buildPlaytestProfileWithDesignProbes,
  withAuthorSession,
  LedgerConflictError,
  readDesignConstraintsFromSourceRev,
  removeUnapprovedInitialLocks,
  resolveInvokedSkills,
  sanitizeLocalPathsForStorage,
  sanitizeVisibleErrorMessage,
  withExclusiveWorkspaceLock,
  type ResolveInvokedSkillsOptions,
  type TurnExecutionResult,
  type AuthorWrite,
} from "@pressmake/core";
import { sha256Hex } from "@pressmake/protocol/node";
import { buildRefinementTurnPrompt, buildBootstrapTurnPrompt } from "../../director/fast-first-playable-director.js";
import { inferCreationDepthMode, readyLocalAssetTools, StageModelRouter } from "../../director/stage-model-router.js";
import { startDirectorArtwork } from "../director-artwork.js";
import {
  CreationJobManager,
  DEFAULT_MAX_REFINEMENT_ROUNDS,
  buildTargetedRefinementPlan,
  creationElapsedMs,
  creationMachineGaps,
  isLegacySingleReviewStop,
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
import { refinementModels } from "./surface-feedback.js";
import { sealRefinementDraft, type RefinementDraft } from "./refinement-draft.js";
import { refinementTools } from "./refinement-tools.js";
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
  stageBlenderAllowed,
  createStagedAssetProducer,
  prepareDeepStageTurnRoutingOp,
  refreshCreationChecks,
  preservesBlenderAdoption,
  stageModelGrants,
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
const UNBOUNDED_COMMAND_EXPIRY_MS = 24 * 60 * 60_000;

function resolveCommandExpiresAt(nowMs: number, remainingMs?: number | null): string {
  const ttlMs =
    typeof remainingMs === "number" && Number.isFinite(remainingMs)
      ? Math.max(0, remainingMs)
      : UNBOUNDED_COMMAND_EXPIRY_MS;
  return new Date(nowMs + ttlMs).toISOString();
}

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
  /** Exact reviewed source for the next edit. baselineRevision remains the public CAS anchor. */
  readonly candidateSourceRev?: string;
  /** Private frame files are short lived. Hooks receive their verified pixels in critic order. */
  readonly reviewFrames?: readonly { label: string; dataUrl: string }[];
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
  readonly telemetry?: CodingRunResult;
  readonly repair?: (feedback: AiRepairFeedback) => Promise<CodingRunResult>;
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

function authorObservation(checkpoint: PlayableCheckpoint, evidence: PlaytestEvidence, gaps: readonly string[]) {
  return {
    version: 1, sourceRev: checkpoint.sourceRev, artifact: checkpoint.artifactDigestHex, evidence: checkpoint.evidenceId,
    seed: evidence.seed, scene: evidence.startSceneId, review: evidence.visualDeliveryStatus ?? "pending",
    gaps: gaps.map(gap => sanitizeVisibleErrorMessage(gap).slice(0, 500)),
    failedInputs: evidence.assertions.filter(a => !a.passed).map(a => ({ view: a.viewportId, id: a.id })),
  };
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
    budgetOverride?: Partial<Omit<DeepCreationBudget, "mode">>;
    turnDeadlineMs?: number;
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
          expiresAt: resolveCommandExpiresAt(now),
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
    const recovery = req.resumeCandidateBaseline && req.resumeFromCandidateSourceRev
      ? ctx.ledger.authorRecovery(ctx.project.projectId, req.resumeCandidateBaseline.attemptId, req.resumeFromCandidateSourceRev)
      : null;
    const originalCreateRequest = initialApproved?.plan.prompt ?? recovery?.originalRequest ?? req.originalPrompt ?? req.prompt;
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
        ...(req.resumeFromCandidateSourceRev && req.resumeCandidateBaseline ? { resumedCandidate: {
          sourceRev: req.resumeFromCandidateSourceRev, attemptId: req.resumeCandidateBaseline.attemptId,
        } } : {}),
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
        ...(turnOpts?.budgetOverride ? { budgetOverride: turnOpts.budgetOverride } : {}),
        signal: abortController.signal,
      });
      stageState.current = deep;
      const receipt = deep.manager.getReceipt();
      const spentUsd = receipt.totalEstimatedCostUsd ?? 0;
      const costBudgetExhausted =
        deep.router.budget.maxCostUsd !== undefined && spentUsd >= deep.router.budget.maxCostUsd;
      const remaining = deep.router.remainingBudgetMs(creationElapsedMs(receipt), spentUsd);
      const turnLimitMs = deep.router.turnDeadlineMs(
        deep.stage,
        remaining,
        req.resumeFromCandidateSourceRev,
        turnOpts?.turnDeadlineMs,
      );
      if (turnLimitMs !== null && Number.isFinite(turnLimitMs)) {
        const abortBudgetLimit = () => {
          const err = new Error(
            costBudgetExhausted ? "Cost budget reached" : "Creation deadline exceeded",
          );
          (err as { code?: string }).code = costBudgetExhausted
            ? "COST_BUDGET_EXHAUSTED"
            : "TIME_BUDGET_EXHAUSTED";
          abortController.abort(err);
        };
        if (turnLimitMs <= 0) {
          abortBudgetLimit();
        } else {
          deadline = setTimeout(abortBudgetLimit, turnLimitMs);
          deadline.unref();
        }
      }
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

    if (revisionMatches && casMatches) {
      const prior = ctx.ledger.getProject(ctx.project.projectId)?.mediaPolicy ?? ctx.project.mediaPolicy;
      const mediaPolicy = creationMediaPolicy([sealedConstraints?.creatorRequest, originalCreateRequest,
        initialApproved?.supplementalPrompt].filter(Boolean).join("\n"), { prior, origin: initialApproved ? "approved" : "creator" });
      ctx.ledger.setCreatorMediaPolicy(ctx.project.projectId, mediaPolicy, req.expectedCasVersion);
      ctx.project.mediaPolicy = mediaPolicy;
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
    let lease: AuthorLease | undefined;
    let authorWrite: AuthorWrite | undefined;
    let continuing = false;
    let lastRequest: Parameters<CodingSession["run"]>[0] | undefined;
    let lastListener: Parameters<CodingSession["run"]>[1];
    let authorCost = 0;
    let lastVerifiedDigest: string | undefined;
    let freezing = false;
    let hasStageReceipt = false;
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
                if (!continuing) stageState.current?.recordStageReceipt(receipt);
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
          const checkpointLease = !continuing && isBlankOriginalCreate && lease && lastRequest &&
            !ctx.ledger.getCreationPointers(ctx.project.projectId, lease.attemptId).playableCheckpoint ? lease : undefined;
          let captured: BuiltInteractiveCandidate | undefined;
          let preparedSource: string | undefined;
          const pending = playtestCandidateWorkspaceOp(host, {
            candidateWorkspaceDir: opts?.candidateWorkspaceDir ?? ctx.canonicalWorkspaceDir,
            ...(opts?.seed !== undefined ? { seed: opts.seed } : {}),
            ...(opts?.sceneId ? { sceneId: opts.sceneId } : {}),
            ...(opts?.viewports ? { viewports: opts.viewports } : {}),
            ...(turnToken ? { turnToken } : {}),
            trustedCreatorRequest: sealedConstraints?.creatorRequest ?? originalCreateRequest,
            probeRequired: requiresExperienceProbe({ originalCreate: isBlankOriginalCreate, visibleTurn: true,
              baselineHasProbe: Boolean(sealedConstraints?.experienceProbe) }),
            ...(initialApproved?.plan.directorSpec?.verificationChecklist?.length
              ? { approvedDirectorChecklist: initialApproved.plan.directorSpec.verificationChecklist }
              : {}),
            signal: AbortSignal.any([playSessionLifetime.signal, abortController.signal, ...(opts?.signal ? [opts.signal] : [])]),
            ...(checkpointLease ? {
              prepareSnapshot: async (copy: string) => {
                await preparePreviewSnapshot?.(copy);
                preparedSource = (await ctx.store.snapshotSource(copy, abortController.signal)).sourceRev;
              },
              retainBootedCandidate: (candidate: BuiltInteractiveCandidate) => {
                if (!candidate.verified || !preparedSource || candidate.artifact.builtFromSourceRev !== preparedSource) {
                  return retainBootedCandidate?.(candidate) ?? false;
                }
                captured = candidate;
                return true;
              },
            } : {
              ...(preparePreviewSnapshot ? { prepareSnapshot: preparePreviewSnapshot } : {}),
              ...(retainBootedCandidate ? { retainBootedCandidate } : {}),
            }),
            onVerifiedEvidence: async verified => {
              await evidenceCache.recordVerifiedEvidence(verified);
              lastVerifiedDigest = verified.artifactDigestHex;
            },
          }).finally(release);
          pendingCandidatePlaytests.add(pending);
          const result = await pending.finally(() => { pendingCandidatePlaytests.delete(pending); });
          if (captured && checkpointLease && preparedSource && lastRequest) {
            let retained = false;
            const mayFreeze = !freezing;
            if (mayFreeze) freezing = true;
            try {
              const { artifact, seed, sceneId } = captured;
              const profile = ctx.ledger.getProjectPolicy(ctx.project.projectId);
              if (mayFreeze && profile && result.promotable && seed !== undefined && sceneId &&
                  artifact.artifactDigestHex === result.artifactDigestHex &&
                  !ctx.ledger.getCreationPointers(ctx.project.projectId, checkpointLease.attemptId).playableCheckpoint) {
                const sealed = await ctx.store.sealBuiltOutput({
                  rawOutDir: artifact.outDir, engineId: artifact.manifest.engineId,
                  entry: artifact.manifest.entry, servingProfile: artifact.manifest.servingProfile,
                  durationMs: artifact.durationMs, expectedArtifactDigestHex: artifact.artifactDigestHex,
                });
                const evidenceOutDir = path.join(ctx.store.evidenceDir, checkpointLease.attemptId + "-r0");
                const design = await readDesignConstraintsFromSourceRev(ctx.store, preparedSource);
                const proof = await evidenceCache.tryReuseVerifiedEvidence({
                  artifactDigestHex: sealed.artifactDigestHex, seed, startSceneId: sceneId,
                  profile: buildPlaytestProfileWithDesignProbes({ ...profile.profile, gameplayMode: profile.profile.gameplayMode ?? "action" }, design),
                  testSuiteVersion: profile.expectedSuiteVersion, evidenceOutDir, evidenceBaseDir: ctx.store.storeRoot,
                });
                if (proof && hasPlayableCheckpointEvidence(proof)) {
                  await ctx.store.saveEvidenceBundleImmutable(proof);
                  await ctx.store.verifyWorkspaceMatchesSourceRev(ctx.canonicalWorkspaceDir, currentBase.sourceRev);
                  const writer = authorWrite!;
                  if (writer.lease !== checkpointLease) throw new LedgerConflictError("Superseded checkpoint");
                  ctx.ledger.assertAuthor(writer);
                  const build = { projectId: checkpointLease.projectId, attemptId: checkpointLease.attemptId,
                    expectedWorkerEpoch: checkpointLease.workerEpoch, sourceRev: preparedSource, artifactDigestHex: sealed.artifactDigestHex };
                  ctx.ledger.recordAttemptBuildCandidate({ ...build, baseSourceRev: currentBase.sourceRev, seed, startSceneId: sceneId });
                  const frozen = ctx.ledger.freezePlayable({ ...build, writer, commandId: lastRequest.command.commandId,
                    expectedRevision: checkpointLease.baseRevision, expectedCasVersion: checkpointLease.casVersion,
                    artifactDigestLabel: sealed.artifactDigestLabel, evidence: proof });
                  result.summary += "\nFrozen playable checkpoint " + JSON.stringify(authorObservation(frozen, proof,
                    stageState.current?.manager.getReceipt().unmetRequirements ?? []));
                }
              }
              retained = retainBootedCandidate?.(captured) ?? false;
            } finally {
              if (mayFreeze) freezing = false;
              if (!retained) await rm(captured.tmpDir, { recursive: true, force: true });
            }
          }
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
                  stageRouting: { ...stageState.current.stageRouting, ...(lease ? { authorLease: lease } : {}),
                    ...(continuing ? { continuation: true } : {}) },
                  ...(!continuing && isInitialCreate && stageState.current.stage === "bootstrap-playable" ? {
                    userPrompt: buildBootstrapTurnPrompt({
                      originalPrompt: originalCreateRequest,
                      // A bare command loses surrounding whitespace in TurnCommandSchema.
                      // Restore the verbatim brief only when there is no supplemental input.
                      userPrompt: input.userPrompt === originalCreateRequest.trim() ? originalCreateRequest : input.userPrompt,
                      readyTools: readyLocalAssetTools({
                        engineId: ctx.project.engineId, depthMode: stageState.current.depthMode,
                        bootstrapBrief: originalCreateRequest, offlineCompiler: true,
                        blenderCapability: stageState.current.stageRouting.blenderCapability,
                        proceduralArtOnly: readCreatorMediaLimits(originalCreateRequest).proceduralArtOnly,
                      }),
                      engineId: ctx.project.engineId, depthMode: stageState.current.depthMode, toolSurface,
                    }),
                  } : {}),
                }
              : input;
            if (!continuing) {
              lastRequest = input;
              lastListener = onEvent;
              stageState.current?.beginRun();
              if (req.resumeCandidateBaseline && req.resumeFromCandidateSourceRev && stageState.current) {
                const previous = ctx.ledger.getCreationPointers(ctx.project.projectId, req.resumeCandidateBaseline.attemptId).playableCheckpoint;
                const proof = previous && ctx.ledger.getEvidence(previous.evidenceId);
                const files = (await ctx.store.openSourceSnapshot(req.resumeFromCandidateSourceRev)).files.map(f => f.path);
                const receipt = stageState.current.manager.getReceipt();
                stageInput.userPrompt += "\nResume in this workspace using the following host record.\n" + JSON.stringify({
                  ...(stageInput.userPrompt.includes(receipt.originalPrompt) ? {} : { original: receipt.originalPrompt }),
                  decisions: sealedConstraints?.lockedRules, approvedPlan: recovery?.approvedPlan ??
                    (sealedConstraints?.directorSpecApproved ? sealedConstraints.directorSpec : undefined),
                  files: files.slice(0, 96), failure: input.repairFeedback?.stage ?? recovery?.failure,
                  checkpoint: previous && proof ? authorObservation(previous, proof, receipt.unmetRequirements) : null,
                });
              }
            }
            stageWorkspace = attemptWorkDir;
            const running = session.run(stageInput, (event) => {
              onEvent?.(event);
              try {
                watcher?.handleRuntimeEvent(event);
              } catch {
                // Isolate live-growth observer failures from provider stream forwarding
              }
            });
            if (!continuing && stageState.current && !input.repairFeedback) turnOpts?.onStageStarted?.(stageState.current);
            const result = await running;
            authorCost += result.costUsd;
            hasStageReceipt ||= Boolean(result.stageReceipt);
            if (!continuing && stageState.current && result.stageReceipt) {
              stageState.current.recordStageReceipt(result.stageReceipt);
            }
            if (!continuing) stageState.current?.finishRun(result, settledAuthor(result) && !result.plan && !result.questionnaire);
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
        : recovery?.approvedPlan;
      const workerEpoch = sync!.workerEpoch;
      const sessionId = ctx.projectSessionId;
      const current = () => host.getActiveProject() === ctx && ctx.projectSessionId === sessionId &&
        !host.closingProjects.has(ctx) && !abortController.signal.aborted;
      const onPlayable = async (checkpoint: PlayableCheckpoint, artifact: BuiltArtifact, evidence: PlaytestEvidence) => {
        const stage = stageState.current;
        if (!stage || !lastRequest || !lease || !current()) return;
        const writer = authorWrite!;
        const preview = await ctx.store.copyCheckpointPreview(artifact, abortController.signal);
        let retained = false;
        try {
          ctx.ledger.assertAuthor(writer);
          retained = host.offerInteractiveCandidate(ctx, {
            ...preview, seed: evidence.seed, sceneId: evidence.startSceneId, verified: true,
            turnToken: turnToken ?? checkpoint.attemptId, order: ++interactiveOrder,
            casVersion: checkpoint.casVersion, workerEpoch: checkpoint.workerEpoch,
          });
        } finally {
          if (!retained) await rm(preview.tmpDir, { recursive: true, force: true });
        }
        const receipt = stage.manager.getReceipt();
        // A legacy author that already inspected this exact build has no outstanding feedback to replay.
        if (!hasStageReceipt && lastVerifiedDigest === checkpoint.artifactDigestHex && !receipt.unmetRequirements.length) return;
        const config = visualCriticConfigByProject.get(ctx.project.projectId);
        const rounds = turnOpts?.maxRefinementRounds ?? config?.maxRefinementRounds ?? host.maxVisualRefinementRounds ??
          receipt.maxRefinementRounds ?? stage.router.budget.maxRefinementRounds;
        if (stage.depthMode === "fast-prototype" || stage.isPausedAtStageBoundary() || rounds <= 0 ||
            !stage.router.budget.maxRefinementRounds || !stage.router.remainingBudgetMs(creationElapsedMs(receipt),
              (receipt.totalEstimatedCostUsd ?? 0) + authorCost)) return;

        const files = (await ctx.store.openSourceSnapshot(checkpoint.sourceRev)).files.map(f => f.path).slice(0, 96);
        const observation = authorObservation(checkpoint, evidence, receipt.unmetRequirements);
        const { repairFeedback: _repair, ...request } = lastRequest;
        const userPrompt = [
          originalCreateRequest, approvedPlanContext,
          "Your verified playable checkpoint is frozen. Continue in the same private workspace toward the full request.",
          "Improve outstanding gaps and verify changes. Stop if complete or blocked without new evidence. Do not publish or repeat paid work.",
          JSON.stringify({ observation, files }),
        ].filter(Boolean).join("\n");
        await ctx.store.verifyWorkspaceMatchesSourceRev(ctx.canonicalWorkspaceDir, currentBase.sourceRev);
        ctx.ledger.assertAuthor(writer);
        continuing = true;
        try {
          const run = await wrappedSession.run({ ...request, userPrompt }, lastListener);
          await wrappedSession.awaitSettled(checkpoint.attemptId);
          if (run.attemptId !== checkpoint.attemptId) throw new LedgerConflictError("Mismatched continuation");
          stage.recordContinuation(run);
          if (run.cancelled) abortController.abort();
          return run;
        } finally {
          continuing = false;
        }
      };
      const res = await withAuthorSession({
        projectId: ctx.project.projectId, sessionId, signal: abortController.signal, current,
        onLease: value => { authorWrite = value; lease = value.lease; }, ...(isBlankOriginalCreate ? { onPlayable } : {}),
      }, () => host.runOrchestratedTurn({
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
            ? firstPlayablePolicy(requestedDeepMode ?? "auto-refine", ctx.project.engineId === "three-3d", originalCreateRequest).verification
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
        maxAiRepairRounds: req.maxAiRepairRounds ?? 2,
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
              expiresAt: resolveCommandExpiresAt(Date.now()),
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
              expiresAt: resolveCommandExpiresAt(Date.now()),
            },
      })).catch((err) => {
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
                const proof = res.evidence ?? ctx.ledger.getEvidence(res.revision!.evidenceId);
                if (!proof?.promotable || !res.publication || proof.artifactDigestHex !== res.revision!.artifactDigestHex) return;
                await refreshCreationChecks(ctx, ownedJob, res.revision!, proof, res.publication.casVersion, res.attemptId, false, host.getMediaContext?.()?.mediaJobJournal);
                const stage = ownedJob.getReceipt().stageReceipts?.find(item => item.stage === "bootstrap-playable");
                const completed = stage?.status === "completed" && stage.attemptId === res.attemptId &&
                  stage.artifactDigestHex === res.revision!.artifactDigestHex;
                if (!completed || requestedDeepMode === "fast-prototype") {
                  await ownedJob.stopWithGaps({ reason: completed ? "pending_visual_review" : "bootstrap verification failed" });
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
            const abortReason = abortController.signal.reason as { code?: string; message?: string } | undefined;
            const isCostBudget =
              abortReason?.code === "COST_BUDGET_EXHAUSTED" ||
              abortReason?.message === "Cost budget reached";
            const isTimeBudget =
              abortReason?.code === "TIME_BUDGET_EXHAUSTED" ||
              abortReason?.code === "BUDGET_EXHAUSTED" ||
              abortReason?.message === "Creation deadline exceeded" ||
              abortReason?.message === "Time budget reached";
            if (isCostBudget) {
              await manager.stopWithGaps({ reason: "Cost budget reached", stopReason: "budget_exhausted" });
            } else if (isTimeBudget) {
              await manager.stopWithGaps({ reason: "Time budget reached", stopReason: "budget_exhausted" });
            } else {
              await manager.cancelJob("Cancelled by creator");
            }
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
    scheduleCreationReview(host, ctx, handoff, {
      ...turnOpts,
      ...(foreground.assistantMessage ? { authorSummary: foreground.assistantMessage } : {}),
      ...(req.userAttachments ? { referenceImages: req.userAttachments } : {}),
      ...(req.stageScreenshotDataUrl ? { stageScreenshotDataUrl: req.stageScreenshotDataUrl } : {}),
    });
  }
  return foreground;
}

type ReviewOptions = Parameters<typeof submitAgentTurnOp>[2] & {
  authorSummary?: string;
  referenceImages?: SubmitAgentTurnRequest["userAttachments"];
  stageScreenshotDataUrl?: string;
};

// Strict diagnostic targets. Headless draw intervals also include compositor
// scheduling and cannot establish the game's presentation rate on their own.
const OFFSCREEN_LIMITS = {
  desktop: {
    p50Ms: 24,
    p95Ms: 34,
    p99Ms: 66,
    over50Ratio: 0.05,
  },
  mobile: {
    p50Ms: 34,
    p95Ms: 45,
    p99Ms: 75,
    over50Ratio: 0.08,
  },
  p95JitterMs: 2,
  firstSceneFrameFloorMs: 2500,
  firstSceneFrameMultiplier: 2.5,
} as const;

function relativeFrameBudget(prior: number, jitterMs: number): number {
  return prior * 1.15 + jitterMs;
}

function withinFrameBudget(value: number | undefined, limit: number, prior?: number, jitterMs = 0): boolean {
  if (value === undefined || !(value > 0 && value <= limit)) return false;
  return prior === undefined || value <= relativeFrameBudget(prior, jitterMs);
}

type PerformanceEvidence = Pick<PlaytestEvidence, "environments" | "visualReviewManifests">;
export function performancePreserved(best: PerformanceEvidence | undefined, candidate: PerformanceEvidence) {
  return (["desktop", "mobile"] as const).every(view => {
    const limits = OFFSCREEN_LIMITS[view];
    const sample = candidate.environments.find(e => e.viewportId === view);
    const baseline = best?.environments.find(e => e.viewportId === view);
    const stats = sample?.actionFrameCadence;
    const timing = sample?.frameTiming;
    const prior = baseline?.frameTiming;
    // Program draw/submit measurements cannot be replaced by browser rAF cadence.
    if (!sample || !baseline || (baseline.renderMode === "hardware" && sample.renderMode !== "hardware")) return false;
    if (prior || timing || candidate.visualReviewManifests?.length) {
      if (!timing || timing.steadyIntervals < 10 ||
          !withinFrameBudget(timing.steadyP50Ms, limits.p50Ms, prior?.steadyP50Ms) ||
          !withinFrameBudget(timing.steadyP95Ms, limits.p95Ms, prior?.steadyP95Ms, OFFSCREEN_LIMITS.p95JitterMs) ||
          !withinFrameBudget(timing.steadyP99Ms, limits.p99Ms) ||
          timing.over50ms / timing.steadyIntervals > limits.over50Ratio ||
          (sample.gameplayCanvasBackend === "webgpu" && timing.source !== "webgpu-submit") ||
          !(timing.firstSceneFrameMs >= 0 &&
            timing.firstSceneFrameMs <= Math.max(
              OFFSCREEN_LIMITS.firstSceneFrameFloorMs,
              (prior?.firstSceneFrameMs ?? 0) * OFFSCREEN_LIMITS.firstSceneFrameMultiplier,
            ))) return false;
      if (!baseline.actionFrameCadence && !stats) return true;
    }
    return !!stats &&
      withinFrameBudget(stats.medianFrameIntervalMs, limits.p50Ms, baseline.actionFrameCadence?.medianFrameIntervalMs) &&
      withinFrameBudget(stats.p95FrameIntervalMs, limits.p95Ms,
        baseline.actionFrameCadence?.p95FrameIntervalMs, OFFSCREEN_LIMITS.p95JitterMs) &&
      (stats.over50ms ?? stats.over33ms) / stats.intervals <= limits.over50Ratio;
  });
}

// A creator's numeric minimum is independent of default diagnostic targets.
// Evaluate the trusted brief, never a candidate's claim about achieved FPS.
function frameRateGap(evidence: PerformanceEvidence, constraints: readonly string[]) {
  const minimum = { desktop: 0, mobile: 0 };
  for (const clause of constraints.join("\n").split(/[。.!?！？；;\n，,]/)) {
    if (/(?:不要求|不必|无需|不用|不需要|尽量|最好|可选)|\b(?:optional|prefer(?:red|ably)?|ideally|if possible|not required|no need|up to|at most)\b/i.test(clause)) continue;
    const match = /(?:^|\D)(\d{1,3})\s*(?:fps\b|frames?\s+per\s+second\b|帧\/秒)|(?:每秒|稳定|至少|保持|必须)\s*(\d{1,3})\s*帧|帧率(?:至少|不低于|为)?\s*(\d{1,3})/i.exec(clause);
    if (!match) continue;
    const fps = Number(match[1] ?? match[2] ?? match[3]);
    const desktop = /\bdesktop\b|桌面|电脑/i.test(clause);
    const mobile = /\b(?:mobile|phone)\b|移动端|手机/i.test(clause);
    if (desktop || !mobile) minimum.desktop = Math.max(minimum.desktop, fps);
    if (mobile || !desktop) minimum.mobile = Math.max(minimum.mobile, fps);
  }
  for (const view of ["desktop", "mobile"] as const) {
    const fps = minimum[view];
    const timing = evidence.environments.find(e => e.viewportId === view)?.frameTiming;
    if (fps && (!timing || timing.steadyIntervals < 10 || !timing.steadyP50Ms ||
        Math.round(1000 / timing.steadyP50Ms) < fps)) {
      return "Frame rate gap: " + view + " cannot verify the requested " + fps + " fps";
    }
  }
}

// Only compare like host observations. Neither a slow offscreen clock nor a
// missing percentile is evidence that replacing the playable build is worse.
export function assessRefinementPerformance(best: PerformanceEvidence | undefined, candidate: PerformanceEvidence,
  constraints: readonly string[]) {
  const requirement = frameRateGap(candidate, constraints);
  const notes: string[] = [];
  const problems: string[] = requirement ? [requirement] : [];
  const cadenceRegressed = (prior?: number, next?: number, tolerance = 0) =>
    !!prior && !!next && next > relativeFrameBudget(prior, tolerance);
  for (const view of ["desktop", "mobile"] as const) {
    const before = best?.environments.find(e => e.viewportId === view);
    const after = candidate.environments.find(e => e.viewportId === view);
    const prior = before?.frameTiming;
    const next = after?.frameTiming;
    if (!before || !after || (before.renderMode === "hardware" && after.renderMode !== "hardware") ||
        (after.gameplayCanvasBackend === "webgpu" && next && next.source !== "webgpu-submit")) {
      return { blocked: true, repairDraft: false, feedback: "Missing or incompatible " + view + " render evidence." };
    }
    const action = after.actionFrameCadence;
    const baseAction = before.actionFrameCadence;
    const describe = (t: typeof next, a: typeof action) =>
      (t ? [t.steadyP50Ms ?? "?", t.steadyP95Ms ?? "?", t.steadyP99Ms ?? "?"].join("/") +
        "ms, >50ms " + t.over50ms + "/" + t.steadyIntervals : "draw timing unavailable") +
      (a ? ", action " + a.medianFrameIntervalMs + "/" + a.p95FrameIntervalMs + "ms, " +
        (a.over50ms === undefined ? ">33ms " + a.over33ms : ">50ms " + a.over50ms) + "/" + a.intervals : "");
    notes.push(view + " " + describe(prior, baseAction) + " -> " + describe(next, action));
    if (prior && next && prior.source === next.source) {
      if (next.firstSceneFrameMs > Math.max(OFFSCREEN_LIMITS.firstSceneFrameFloorMs,
        prior.firstSceneFrameMs * OFFSCREEN_LIMITS.firstSceneFrameMultiplier)) {
        problems.push(view + " first scene " + prior.firstSceneFrameMs + " -> " + next.firstSceneFrameMs + "ms");
      }
      if (prior.steadyIntervals >= 10 && next.steadyIntervals >= 10 &&
          (cadenceRegressed(prior.steadyP50Ms, next.steadyP50Ms) ||
           cadenceRegressed(prior.steadyP95Ms, next.steadyP95Ms, OFFSCREEN_LIMITS.p95JitterMs))) {
        problems.push(view + " draw cadence regressed");
      }
    }
    if (baseAction && action &&
        (cadenceRegressed(baseAction.medianFrameIntervalMs, action.medianFrameIntervalMs) ||
         cadenceRegressed(baseAction.p95FrameIntervalMs, action.p95FrameIntervalMs, OFFSCREEN_LIMITS.p95JitterMs))) {
      problems.push(view + " action cadence regressed");
    }
  }
  const blocked = problems.length > 0;
  const feedback = blocked || !performancePreserved(best, candidate)
    ? (blocked ? "Fix performance. " + problems.join(", ") + ". " : "Diagnostic only. ") +
      "Offscreen P50/P95/P99, presentation FPS unverified. " + notes.join(". ")
    : "";
  return { blocked, repairDraft: blocked, feedback, requirement };
}

function settledAuthor(run: CodingRunResult): boolean {
  return !run.cancelled && run.settled && !run.errorMessage && run.disposition === "settled";
}

async function authorRefinement(host: StudioHostOpsContext, ctx: OpenProjectSession, manager: CreationJobManager,
  input: AgentTurnTargetedRefinementContext, draft: RefinementDraft | undefined, assignments: ReviewOptions | undefined,
  assets: ReturnType<typeof createStagedAssetProducer>, remaining: () => number,
  requiresDualViewport: boolean, current: () => boolean, onStageReceipt: (receipt: StageExecutionReceipt) => void,
  onFailure: (workspace: string, error: unknown) => Promise<void>) {
  const { baselineRevision, baselineVerdict, baselineEvidence, plan, signal } = input;
  const { projectId } = ctx.project;
  const receipt = manager.getReceipt();
  const rev = ctx.ledger.getRevision(projectId, baselineRevision);
  const manifest = baselineEvidence && reviewManifestForEvidence(baselineEvidence, requiresDualViewport);
  if (!host.codingSessionFactory || !rev || (draft?.verdict.artifactDigestHex ?? rev.artifactDigestHex) !== baselineVerdict.artifactDigestHex ||
      !manifest || !receipt.checkpoint || !receipt.depthMode) return null;
  const byId = new Map(baselineVerdict.defects.map(d => [d.defectId, d]));
  const selected = plan.selectedDefectIds.flatMap(id => byId.get(id) ?? []);
  if (!selected.length && !plan.fixPromptDirectives.length) return null;
  let frames = draft?.frames;
  if (!frames) {
    const packet = await buildBlindVisualCriticPacket({ manifest, evidenceBaseDir: ctx.store.storeRoot,
      fallbackEvidenceDir: ctx.store.evidenceDir, originalPrompt: receipt.originalPrompt });
    if (!packet.ok) throw new Error("Invalid baseline evidence: " + packet.reason);
    frames = packet.packet.frames;
  }
  const resumeSource = draft?.sourceRev ?? rev.sourceRev;
  const staging = await ctx.store.createIsolatedStagingFromSourceRev(resumeSource, {
    signal, externalBaseDir: host.externalStagingBaseDir ?? await realpath(resolveHealthyTempDir()),
  });
  const workspaceDir = staging.stagingWorkspace;
  const checkpoint = receipt.checkpoint;
  const factory = host.codingSessionFactory;
  try {
    const blenderContext = stageBlenderAllowed(ctx, receipt.originalPrompt)
      ? await blenderStageContext(host.blenderExecutor, signal) : {};
    const mediaPolicy = creationMediaPolicy(receipt.originalPrompt, { prior: ctx.project.mediaPolicy ?? receipt.mediaPolicy });
    const { blocked, proceduralArtOnly } = readCreatorMediaLimits(receipt.originalPrompt, mediaPolicy);
    const design = await readDesignConstraintsFromSourceRev(ctx.store, resumeSource);
    const skills = toCodingSkills(await host.listSkillsForProject(ctx));
    const source = await ctx.store.openSourceSnapshot(resumeSource);
    const files = source.files.map(f => f.path)
      .filter(name => /\.(?:[cm]?[jt]sx?|json|css|html|gd|godot|tscn|gdshader|glsl|wgsl|py|blend|svg)$/i.test(name));
    if (!ctx.assetProductionJobs && ctx.project.engineId === "three-3d" &&
        files.includes("assets/slot-adoptions.json")) await host.getAssetProductionJobManager();
    const models = ctx.project.engineId === "three-3d" && baselineEvidence
      ? await refinementModels(ctx, source, baselineEvidence, selected.map(d => d.targetSlotOrModule)) : undefined;
    const snapshot = resumeSource === rev.sourceRev ? ctx.ledger.getSessionSnapshot(projectId, baselineRevision) : undefined;
    const prompt = buildRefinementTurnPrompt({
      engineId: ctx.project.engineId, brief: receipt.originalPrompt, constraints: receipt.hardConstraints,
      defects: selected, frameLabels: frames.map(f => f.slotLabel),
      directives: plan.fixPromptDirectives, unmetRequirementIds: plan.unmetRequirementIds ?? [],
      handoff: {
        baselineRevision, sourceRev: resumeSource, artifactDigestHex: baselineVerdict.artifactDigestHex,
        authorSummary: sanitizeLocalPathsForStorage(assignments?.authorSummary ?? "").slice(0, 3000),
        design: design && {
          ...(design.coreFantasy.trim() !== receipt.originalPrompt.trim() ? { coreFantasy: design.coreFantasy } : {}),
          coreLoop: design.coreLoop, keyChoices: design.keyChoices,
          signatureMoment: design.signatureMoment, visualDirection: design.visualDirection,
          lockedRules: design.lockedRules, userHardConstraints: design.userHardConstraints,
          instructions: design.customInstructions, approvedPlan: design.directorSpecApproved ? design.directorSpec : undefined,
        },
        ...models,
        keyFiles: files.slice(0, 96), availableSkills: skills.map(skill => skill.slug),
        unmetRequirements: baselineVerdict.unmetUserRequirements,
        referenceCount: assignments?.referenceImages?.length ?? 0,
      },
      readyTools: readyLocalAssetTools({ engineId: ctx.project.engineId, depthMode: receipt.depthMode,
        blenderCapability: blenderContext.blenderCapability, offlineCompiler: true, proceduralArtOnly }),
    });
    const depthMode = receipt.depthMode;
    const mediaScope = modelScope(receipt.jobId, mediaPolicy, baselineRevision, checkpoint.casVersion,
      receipt.hardConstraints.includes("External 3D model"));
    const runAuthor = async (prior?: CodingRunResult, repairFeedback?: AiRepairFeedback) => {
      if (!current() || !remaining()) throw new LedgerConflictError("Refinement grant expired");
      const tools = refinementTools(host, ctx, workspaceDir, assets, receipt.originalPrompt, signal, current,
        selected.some(d => d.dimension === "geometry_proportion") ? baselineEvidence : undefined);
      const previous = prior ? { ...prior.snapshot, creationStage: "targeted-refinement" as const } : snapshot;
      try {
        const session = await factory({
          project: ctx.project, workspaceDir, toolSurface: "unified", onStageReceipt,
          ...(previous?.creationStage ? { initialSnapshot: previous } : {}),
          ...tools.callbacks,
        });
        const now = Date.now();
        const userPrompt = repairFeedback ? [
          prompt, "One in-place repair on your current candidate. Keep the changes already made. Additional images show the failed verification.",
          JSON.stringify({ priorWork: sanitizeLocalPathsForStorage(prior?.finalText ?? "").slice(0, 2000),
            failure: repairFeedback.summary, details: repairFeedback.details }),
        ].join("\n") : prompt;
        if (!current() || !remaining()) throw new LedgerConflictError("Refinement grant expired");
        const run = await session.run({
          attemptId: randomUUID(), workspaceDir, privateTmpDir: staging.privateTmpDir,
          baseRevision: baselineRevision, nextRevision: baselineRevision + 1, baseSourceRev: resumeSource,
          mode: "execute", effortMode: "deep", signal, skills,
          command: {
            commandId: randomUUID(), projectId, kind: "edit", expectedRevision: baselineRevision,
            expectedCasVersion: checkpoint.casVersion, workerEpoch: ctx.ledger.getProjectSyncState(projectId)!.workerEpoch,
            prompt: userPrompt, createdAt: new Date(now).toISOString(), expiresAt: resolveCommandExpiresAt(now, remaining()),
          },
          mediaPolicy,
          ...(blocked.length ? { blockedMediaKinds: blocked } : {}),
          ...(repairFeedback ? { repairFeedback } : {}),
          userPrompt,
          systemPrompt: [
            "Refine the whole candidate as needed. Keep gameplay, controls, constraints and performance intact. Do not publish.",
            formatCreatorMediaLimits([receipt.originalPrompt], mediaPolicy),
          ].filter(Boolean).join("\n"),
          stageRouting: { ...blenderContext, stage: "targeted-refinement", isolatedRefinement: true, depthMode, jobId: receipt.jobId,
            ...(mediaScope ? { mediaScope } : {}),
            mediaBudgetAvailable: receipt.budget?.maxCostUsd === undefined ||
              (receipt.totalEstimatedCostUsd ?? 0) < receipt.budget.maxCostUsd,
            projectSessionId: ctx.projectSessionId, ...(receipt.budget ? { deepCreationBudget: receipt.budget } : {}),
            ...(prior?.stageAssignment ? { stageAssignment: prior.stageAssignment } : {}),
            ...(assignments?.stageRouting?.preferredProviderId ? { preferredProviderId: assignments.stageRouting.preferredProviderId } : {}),
            ...(assignments?.stageRouting?.preferredModelId ? { preferredModelId: assignments.stageRouting.preferredModelId } : {}),
            ...(assignments?.stageRouting?.stageAssignments ? { stageAssignments: assignments.stageRouting.stageAssignments } : {}) },
          ...(assignments?.stageScreenshotDataUrl ? { stageScreenshotDataUrl: assignments.stageScreenshotDataUrl } : {}),
          userAttachments: [...frames.map(frame => ({ id: randomUUID(), name: frame.slotLabel, mediaType: frame.mimeType,
            dataUrl: "data:" + frame.mimeType + ";base64," + frame.base64 })), ...(assignments?.referenceImages ?? [])],
        });
        ctx.ledger.recordCost({
          entryId: randomUUID(), attemptId: checkpoint.attemptId, projectId, category: "llm",
          provider: run.provider, model: run.modelId, costUsd: run.costUsd, inputTokens: run.inputTokens,
          outputTokens: run.outputTokens, succeeded: settledAuthor(run),
          createdAt: new Date().toISOString(),
        });
        return run;
      } finally {
        await tools.drain();
      }
    };
    const telemetry = await runAuthor();
    return {
      candidateWorkspaceDir: workspaceDir, cleanup: staging.cleanup, telemetry,
      repair: (feedback: AiRepairFeedback) => runAuthor(telemetry, feedback),
    };
  } catch (error) {
    try { await onFailure(workspaceDir, error); } finally { await staging.cleanup(); }
    throw error;
  }
}

/** A single tracked writer, detached from the foreground turn after SQLite promotion. */
export function scheduleCreationReview(host: StudioHostOpsContext, ctx: OpenProjectSession,
  ownedJob: CreationJobManager, turnOpts?: ReviewOptions) {
  const receipt = ownedJob.getReceipt();
  const checkpoint = receipt.checkpoint;
  if (!checkpoint || receipt.paused || ctx.backgroundReview ||
      receipt.projectId !== ctx.project.projectId || host.getActiveProject() !== ctx) return;
  const projectId = receipt.projectId;
  if (isTerminalCreationJob(receipt)) {
    if (!isLegacySingleReviewStop(receipt)) return;
    const revision = ctx.ledger.getRevision(projectId, checkpoint.revision);
    const saved = revision && ctx.ledger.getEvidence(revision.evidenceId)?.visualCriticVerdict;
    if (saved?.decision !== "rejected_regression" || saved.pairwise ||
        saved.artifactDigestHex !== checkpoint.artifactDigestHex) return;
  }
  const sessionId = ctx.projectSessionId;
  const workerEpoch = ctx.ledger.getProjectSyncState(projectId)?.workerEpoch;
  const permissions = mediaPermissionDigest(ctx.project.mediaPolicy);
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
    const initialRemaining = remaining();
    let timeout: NodeJS.Timeout | undefined;
    if (Number.isFinite(initialRemaining)) {
      timeout = setTimeout(() => {
        const costHit =
          router.budget.maxCostUsd !== undefined &&
          (receipt.totalEstimatedCostUsd ?? 0) - previousCost + spent >= router.budget.maxCostUsd;
        const err = new Error(costHit ? "Cost budget reached" : "Creation budget exhausted");
        (err as { code?: string }).code = costHit ? "COST_BUDGET_EXHAUSTED" : "TIME_BUDGET_EXHAUSTED";
        abortController.abort(err);
      }, Math.max(0, initialRemaining));
      timeout.unref();
    }
    timer.unref();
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
    type Outcome = NonNullable<StageExecutionReceipt["outcome"]>;
    let failureOutcome: Outcome = "critic_unavailable";
    let unmetNote: string | undefined;
    let authorReceipt: StageExecutionReceipt | undefined;
    let savedRun = false;
    let modelId = "unavailable";
    let providerId = "visual-critic";
    let completed = false;
    let fallbackVerdict: VisualCriticVerdict | undefined;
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
          attemptActions: authorReceipt.attemptActions,
          attemptFailures: authorReceipt.attemptFailures,
          ...(authorReceipt.modelHandoff ? { modelHandoff: authorReceipt.modelHandoff } : {}),
          ...(authorReceipt.timing ? { timing: authorReceipt.timing } : {}),
          ...(authorReceipt.continuity ? { continuity: authorReceipt.continuity } : {}),
        } : {}),
        ...(stage === "targeted-refinement" ? { estimatedCostUsd: spent } : {}),
        ...(unmetNote ? { unmetNote: truncateCreationDiagnostic(unmetNote) } : {}),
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
      const requiresDualViewport = criticAdapter?.requiresDualViewport === true;
      const canInvokeAuthor = Boolean(onTargetedRefinementRound || (host.codingSessionFactory && receipt.depthMode));
      const canCompareAB = typeof criticAdapter?.compareBlindPairwise === "function";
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
      const working = ctx.ledger.workingHeadForReview(projectId, checkpoint.attemptId, rev, checkpoint.casVersion);
      const head = working && await hasAuthorChanges(ctx.store, rev.sourceRev, working) ? working : null;

      if (
        activeGateMode === "visual-review-v2" &&
        (head || criticAdapter || (canInvokeAuthor && creationMachineGaps(receipt).length > 0)) &&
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
        const frozen = ctx.ledger.getCreationPointers(projectId, checkpoint.attemptId).playableCheckpoint;
        const frozenProof = frozen && frozen.sourceRev === rev.sourceRev && frozen.artifactDigestHex === rev.artifactDigestHex
          ? ctx.ledger.getEvidence(frozen.evidenceId) : null;
        const frozenManifest = frozenProof && reviewManifestForEvidence(frozenProof, requiresDualViewport);
        const currentManifest = committedEvidence && reviewManifestForEvidence(committedEvidence, requiresDualViewport);
        // Relocated evidence can have different path-bound hashes. A verdict must always match its final manifest.
        const baselineManifest = frozenManifest && currentManifest &&
          sha256Hex(canonicalJson(frozenManifest)) === sha256Hex(canonicalJson(currentManifest))
          ? frozenManifest : currentManifest;
        const initialCasVersion = checkpoint.casVersion;

        if (!baselineManifest) {
          outcome = criticAdapter ? "evidence_invalid" : "critic_unavailable";
          unmetNote = "No visual review frames were captured.";
          const missingVerdict = buildPendingVisualReviewVerdict({
            artifactDigestHex:
              committedEvidence?.artifactDigestHex ??
              res.revision.artifactDigestHex,
            evidenceManifestHash: "0".repeat(64),
            reviewerModelId: criticAdapter?.modelId ?? "unconfigured",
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
          const assess = () => evaluateBlindVisualCritic({
            ...(saved && receipt.latestCriticVerdictHash === sha256Hex(canonicalJson(saved)) ? { savedVerdict: saved } : {}),
            manifest: baselineManifest,
            evidenceBaseDir: ctx.store.storeRoot,
            fallbackEvidenceDir: ctx.store.evidenceDir,
            originalPrompt: originalCreateRequest,
            hardConstraints: ownedJob.getReceipt().hardConstraints,
            ...(outputLocale ? { outputLocale } : {}),
            adapter: criticAdapter,
            signal: abortController.signal,
          });

          const criticStarted = Date.now();
          const approved = saved?.decision === "visual_passed" && committedEvidence?.visualDeliveryStatus === "visual_passed"
            ? ctx.ledger.getVerifiedVisualCriticEvidenceForDigest(projectId, checkpoint.artifactDigestHex) : null;
          let baselineEval: Awaited<ReturnType<typeof assess>> = approved && approved.evidence.evidenceId === committedEvidence?.evidenceId
            ? { verdict: approved.verdict, gatePassed: true, gateReasons: [], overriddenByHost: false }
            : await assess();
          if (baselineEval.diagnostic?.retryable && !abortController.signal.aborted && !entry.pauseRequested &&
              remaining() && canWriteCreationJobForAttempt(res.attemptId, commitGuard)) {
            baselineEval = await assess();
          }

          const timing = new CreationTimer();
          const report = ctx.ledger.creationReports(projectId, checkpoint.attemptId)
            .find(item => item.artifactDigestHex === checkpoint.artifactDigestHex);
          if (report && canWriteCreationJobForAttempt(res.attemptId, commitGuard)) {
            timing.include(report.timing);
            timing.mark("critic");
            timing.summary.reviewWaitMs += Math.max(0, Date.now() - criticStarted);
            ctx.ledger.recordCreationReport(projectId, checkpoint.attemptId, report.round, timing.summary);
          }
          const history: VisualCriticVerdict[] = [baselineEval.verdict];
          let bestVerdict = baselineEval.verdict;
          let bestManifest = baselineManifest;
          let bestBaseDir = ctx.store.storeRoot;
          let bestFallbackDir = ctx.store.evidenceDir;
          let bestRevision = res.revision.revision;
          let bestArtifactDigestHex = res.revision.artifactDigestHex;
          let bestSourceRev = res.revision.sourceRev;
          let bestCasVersion = initialCasVersion;
          let bestEvidence: PlaytestEvidence | undefined = committedEvidence;

          let draft: RefinementDraft | undefined;
          const performanceConstraints = [originalCreateRequest, ...receipt.hardConstraints];
          const seen = new Set([bestArtifactDigestHex]);
          // The final edit has its own writer. Its lease must still depend on the
          // original continuation and permissions inside the SQLite transaction.
          const reviewCurrent = () => permissions === mediaPermissionDigest(ctx.project.mediaPolicy) &&
            (!head || bestRevision !== checkpoint.revision ||
              ctx.ledger.workingHeadForReview(projectId, checkpoint.attemptId, rev, bestCasVersion) === head);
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
            return Boolean(liveRev && liveRev.artifactDigestHex === bestArtifactDigestHex &&
              liveRev.sourceRev === bestSourceRev && reviewCurrent());
          };

          const initialGaps = [...creationMachineGaps(ownedJob.getReceipt())];
          const frameGap = bestEvidence && frameRateGap(bestEvidence, performanceConstraints);
          if (frameGap && !initialGaps.includes(frameGap)) initialGaps.push(frameGap);
          const canRepairBaseline = canInvokeAuthor && (bestVerdict.decision === "needs_targeted_refinement" || initialGaps.length > 0);
          const compareHead = !!head && canCompareAB && !baselineEval.unavailableReason &&
            bestVerdict.blindIsolationVerified && bestVerdict.decision !== "pending_visual_review";
          const baselineRecorded = await withProjectLock(async () => {
            if (!makeGuard()) {
              return { persisted: false as const, stopReason: undefined };
            }
            modelId = criticAdapter?.modelId ?? "unconfigured";
            outcome = baselineEval.unavailableReason
              ? bestVerdict.blindIsolationVerified ? "critic_unavailable" : "evidence_invalid"
              : bestVerdict.decision;
            completed = !baselineEval.unavailableReason;
            if (baselineEval.unavailableReason) unmetNote = baselineEval.unavailableReason;
            await record(completed ? "completed" : "skipped_unmet");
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
            if (compareHead) fallbackVerdict = bestVerdict;
            if (frameGap) await ownedJob.checkpoint({
              unmetRequirements: [...new Set([...ownedJob.getReceipt().unmetRequirements, frameGap])],
            });
            return ownedJob.recordVisualCriticVerdict(
              baselineEval.verdict,
              undefined,
              {
                verdictHistory: history,
                activeDraftRevision: bestRevision,
                deliverableRevision: bestRevision,
                refinementRoundsCompleted: receipt.refinementRoundsCompleted ?? 0,
                criticUnavailable: Boolean(baselineEval.unavailableReason),
                pendingComparison: compareHead,
                casGuard: makeGuard,
              },
            );
          });

          if (!canCompareAB && !baselineEval.unavailableReason && baselineRecorded.persisted &&
              (head || (!baselineRecorded.stopReason && canInvokeAuthor && configuredMaxRounds &&
                (initialGaps.length || bestVerdict.decision === "needs_targeted_refinement")))) {
            outcome = "comparison_unavailable";
            completed = false;
            unmetNote = "No verified A/B comparison is available. Preserved the playable draft.";
          }
          pulse();
          if (
            baselineRecorded.persisted &&
            !baselineRecorded.stopReason &&
            canCompareAB && !baselineEval.unavailableReason && bestVerdict.blindIsolationVerified &&
            bestVerdict.decision !== "pending_visual_review" &&
            (compareHead || ((bestVerdict.decision === "needs_targeted_refinement" || initialGaps.length > 0) &&
              canInvokeAuthor && configuredMaxRounds > 0))
          ) {
            const firstRound = (receipt.refinementRoundsCompleted ?? 0) + 1;
            // The continuation is already written. Reviewing it consumes no author round.
            let pendingHead = compareHead ? head : null;
            let retainedAssets: ReturnType<typeof createStagedAssetProducer> | undefined;
            for (let roundIndex = firstRound; pendingHead || roundIndex <= configuredMaxRounds;) {
              if (!makeGuard() || !remaining()) break;
              const reviewSource = pendingHead;
              pendingHead = null;
              const authorRound = reviewSource ? roundIndex - 1 : roundIndex++;
              const feedback = draft?.verdict ?? bestVerdict;
              const feedbackEvidence = draft?.evidence ?? bestEvidence;
              stage = "targeted-refinement";
              outcome = undefined;
              failureOutcome = reviewSource ? "refinement_verification_failed" : "refinement_author_failed";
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
                verdict: feedback,
                machineGaps: creationMachineGaps(ownedJob.getReceipt()),
                roundIndex: Math.max(1, authorRound),
                maxRounds: configuredMaxRounds,
              });
              if (!reviewSource && feedbackEvidence) {
                const assessment = assessRefinementPerformance(bestEvidence, feedbackEvidence, performanceConstraints);
                if (assessment.feedback) plan.fixPromptDirectives =
                  [assessment.feedback.slice(0, 600), ...plan.fixPromptDirectives].slice(0, 16);
              }
              const assets = createStagedAssetProducer({
                host, ctx, workerEpoch, expectedCasVersion: bestCasVersion, brief: originalCreateRequest,
                ownsCandidate: () => ctx.activeCreationJob === entry && makeGuard(),
                signal: abortController.signal,
              });
              // Carry only grants from a sealed improvement, never from a rejected edit.
              retainedAssets?.staged.forEach((grant, slot) => assets.staged.set(slot, grant));
              const baseSourceRev = bestSourceRev;
              let comparison: VisualCriticPairwiseResult | undefined;
              const archiveFailure = async (workspace: string, error?: unknown, repairing = false) => {
                if (error) unmetNote = error instanceof Error ? error.message : String(error);
                const signalReason = String(abortController.signal.reason ?? "");
                if (/Superseded by creator edit/.test(signalReason)) outcome = "rebase_required";
                else if (/timed? ?out|deadline|budget exhausted/i.test(signalReason + " " + (unmetNote ?? ""))) {
                  outcome = "refinement_timeout";
                } else if (abortController.signal.aborted) outcome = "user_cancelled";
                else outcome ??= failureOutcome;
                const failure: NonNullable<CreationJobReceipt["refinementFailures"]>[number] = {
                  baselineRevision: bestRevision, baselineSourceRev: baseSourceRev,
                  baselineArtifactDigestHex: bestArtifactDigestHex, casVersion: bestCasVersion,
                  outcome, recordedAt: new Date().toISOString(), ...(comparison ? { comparison } : {}),
                  error: (unmetNote || signalReason || outcome).slice(0, 1000),
                  assetJobKeys: Array.from(assets.staged.values(), a => a.jobKey).slice(0, 64),
                };
                if (workspace && path.resolve(workspace) !== path.resolve(ctx.canonicalWorkspaceDir)) {
                  // Source manifests and hash-addressed blobs form a recoverable delta without
                  // publishing the candidate or trusting any of its asset receipts.
                  try {
                    failure.candidateSourceRev = (await ctx.store.snapshotSource(workspace)).sourceRev;
                  } catch {
                    failure.error = ("Candidate could not be sealed safely. " + failure.error).slice(0, 1000);
                  }
                }
                await withProjectLock(async () => {
                  if (!owns(bestRevision, bestCasVersion, bestArtifactDigestHex)) return;
                  const current = ownedJob.getReceipt();
                  await ownedJob.checkpoint({ refinementFailures: [...(current.refinementFailures ?? []), failure].slice(-16) });
                  if (!repairing && outcome !== "needs_targeted_refinement" && !current.paused && !entry.pauseRequested) await record("failed");
                });
              };
              const author = onTargetedRefinementRound ?? ((input: AgentTurnTargetedRefinementContext) =>
                authorRefinement(host, ctx, ownedJob, input, draft, turnOpts, assets, remaining, requiresDualViewport, makeGuard, reported => {
                  if (reported.stage === stage) authorReceipt = reported;
                }, archiveFailure));
              // Rebuild the exact stable head privately. Never ask another author to change
              // it first or reuse the original writer's provisional verification.
              const stagedHead = reviewSource && await ctx.store.createIsolatedStagingFromSourceRev(reviewSource, {
                signal: abortController.signal, externalBaseDir: host.externalStagingBaseDir ?? await realpath(resolveHealthyTempDir()),
              });
              const candidate: AgentTurnTargetedRefinementCandidate | null = stagedHead ? {
                candidateWorkspaceDir: stagedHead.stagingWorkspace, cleanup: stagedHead.cleanup,
                summary: "Verified continuation of the playable draft",
              } : await author({
                roundIndex: authorRound,
                maxRounds: configuredMaxRounds,
                plan,
                baselineVerdict: feedback,
                baselineRevision: bestRevision,
                candidateSourceRev: draft?.sourceRev ?? bestSourceRev,
                ...(onTargetedRefinementRound && draft ? { reviewFrames: draft.frames.map(frame => ({
                  label: frame.slotLabel, dataUrl: "data:" + frame.mimeType + ";base64," + frame.base64,
                })) } : {}),
                ...(feedbackEvidence ? { baselineEvidence: feedbackEvidence } : {}),
                signal: abortController.signal,
              });

              if (!candidate) {
                unmetNote = "The refinement author returned no candidate.";
                await archiveFailure("");
                break;
              }

              const rejectCandidateAndRecord = async (
                reason: string,
                roundVerdict = bestVerdict,
                failure: Outcome = "refinement_verification_failed",
              ): Promise<boolean> => {
                outcome = failure;
                unmetNote = reason;
                await Promise.resolve(candidate.onRejected?.(reason)).catch(() => {});
                if (!roundVerdict.pairwise || (failure !== "refinement_regressed" && failure !== "comparison_tied")) return true;
                if (reviewSource) {
                  return !canRepairBaseline;
                }
                history.push(VisualCriticVerdictSchema.parse({
                  ...roundVerdict, decision: failure === "comparison_tied" ? "needs_targeted_refinement" : "rejected_regression",
                }));
                const recorded = await ownedJob.recordVisualCriticVerdict(
                  bestVerdict,
                  plan,
                  {
                    verdictHistory: history,
                    activeDraftRevision: bestRevision,
                    refinementRoundsCompleted: authorRound,
                    casGuard: makeGuard,
                    withLock: withProjectLock,
                  },
                );
                return !recorded.persisted || Boolean(recorded.stopReason);
              };

              let roundCacheRoot: string | null = null;
              try {
                const recordRun = async (run: CodingRunResult | undefined, repairIndex: number) => {
                  if (run) {
                    // Desktop reports provisional status and tool retries. Preserve them
                    // for audit, but never use them to veto a settled author's output.
                    const provisional = run.stageReceipt ?? authorReceipt;
                    spent += run.costUsd;
                    authorReceipt = {
                      status: settledAuthor(run) ? "pending" : "failed", wallTimeMs: Date.now() - stageStarted,
                      updatedAtIso: new Date().toISOString(), ...provisional, stage, attemptId: run.attemptId, repairIndex,
                      assignedProviderId: provisional?.assignedProviderId ?? run.stageAssignment?.providerId ?? run.provider,
                      assignedModelId: provisional?.assignedModelId ?? run.stageAssignment?.modelId ?? run.modelId,
                      actualProviderId: run.provider, actualModelId: run.modelId, inputTokens: run.inputTokens,
                      outputTokens: run.outputTokens, estimatedCostUsd: run.costUsd,
                    };
                    if (!settledAuthor(run)) {
                      unmetNote = run.errorMessage || (run.cancelled ? "Refinement author cancelled." :
                        `Refinement author did not settle (${run.disposition}).`);
                      return false;
                    }
                  }
                  if (!makeGuard() || !remaining()) return false;
                  failureOutcome = "refinement_verification_failed";
                  if (authorReceipt) await withProjectLock(async () => {
                    if (!makeGuard()) throw new LedgerConflictError("Refinement baseline changed");
                    await record("running");
                  });

                  return true;
                };
                let run = candidate.telemetry;
                if (!await recordRun(run, 0)) break;
                // Strict P1-2 isolation & required hard-gate check
                if (
                  !candidate.candidateWorkspaceDir ||
                  path.resolve(candidate.candidateWorkspaceDir) ===
                    path.resolve(ctx.canonicalWorkspaceDir) ||
                  (!reviewSource && !candidate.hardGates && !candidate.telemetry)
                ) {
                  const shouldStop = await rejectCandidateAndRecord(
                    "Refinement candidate must provide an isolated candidateWorkspaceDir and explicit hardGates.",
                  );
                  if (shouldStop) break;
                  continue;
                }

                const verify = async () => {
                  entry.waitingFor = "verification";
                  pulse();
                  let capturedCandidate: CachedVerifiedCandidatePlaytest | undefined;
                  let reviewedSourceRev: string | undefined;
                  const candPlaytestRes = await playtestCandidateWorkspaceOp(host, {
                    candidateWorkspaceDir: candidate.candidateWorkspaceDir, privateCandidate: true,
                    prepareSnapshot: async workspace => {
                      await assets.checkStagedAssets(workspace);
                      reviewedSourceRev = await ctx.store.computeSourceDigest(workspace, abortController.signal);
                    },
                    turnToken,
                    trustedCreatorRequest: originalCreateRequest,
                    probeRequired: true,
                    signal: abortController.signal,
                    onVerifiedEvidence: async (verified) => {
                      const cacheDir = await mkdtemp(
                        path.join(resolveHealthyTempDir(), "pm-refine-pt-cache-"),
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
                    reviewManifestForEvidence(capturedCandidate.evidence, requiresDualViewport);
                  const expectedSourceRev = reviewedSourceRev;

                  if (
                    !candPlaytestRes.ok ||
                    !candPlaytestRes.promotable ||
                    capturedCandidate?.evidence.verificationLevel !== "gameplay_verified" ||
                    capturedCandidate.evidence.verificationTrack !== "full_gate" ||
                    capturedCandidate.evidence.needsFullShipCheck ||
                    !expectedSourceRev ||
                    (reviewSource && expectedSourceRev !== reviewSource) ||
                    ((requiresDualViewport || reviewSource) && !hasPlayableCheckpointEvidence(capturedCandidate.evidence)) ||
                    !candManifest ||
                    !roundCacheRoot ||
                    capturedCandidate.evidence.artifactDigestHex !==
                      capturedCandidate.artifactDigestHex ||
                    candManifest.artifactDigestHex !== capturedCandidate.artifactDigestHex
                  ) {
                    const buildFailed = candPlaytestRes.summary.startsWith("Candidate validation failed") ||
                      (!candPlaytestRes.ok && /\b(?:BUNDLE_ERROR|TYPECHECK_ERROR|TS\d{4})\b/.test(candPlaytestRes.summary));
                    const trackViolation =
                      candPlaytestRes.gateReasons?.some((r) => /\bfast_tweak\b/.test(r)) === true ||
                      capturedCandidate?.evidence.verificationTrack === "fast_tweak";
                    const reason = `Refinement failed host playtest or visual manifest capture (${candPlaytestRes.summary}).`;
                    const failure: Outcome = buildFailed ? "refinement_build_failed"
                      : capturedCandidate && (!candManifest || candManifest.artifactDigestHex !== capturedCandidate.artifactDigestHex)
                        ? "evidence_invalid" : "refinement_verification_failed";
                    // Do not retry invalid evidence, tampering, cancellations, or infrastructure errors.
                    const repairable = !trackViolation && (buildFailed || (candPlaytestRes.ok && !candPlaytestRes.promotable));
                    return { ok: false as const, reason, failure, repairable, candPlaytestRes, expectedSourceRev };
                  }
                  const scope = modelScope(receipt.jobId, ctx.project.mediaPolicy, bestRevision, bestCasVersion,
                    receipt.hardConstraints.includes("External 3D model"));
                  const journal = host.getMediaContext?.()?.mediaJobJournal;
                  let verifiedModel = false;
                  for (const { grant } of scope && journal ? stageModelGrants(journal, projectId, scope) : []) {
                    const file = await createRestrictedWorkspaceOps(candidate.candidateWorkspaceDir, {
                      maxFileBytes: 64 * 1024 * 1024,
                    }).readBytes(grant.target).catch((error: NodeJS.ErrnoException) => {
                      if (error.code !== "ENOENT") throw error;
                      return null;
                    });
                    if ((file || grant.adoptedDigest) && (!file || !grant.intakeHash || sha256Hex(file) !== grant.intakeHash ||
                        !stageModelVisible(capturedCandidate.evidence, grant.intakeHash))) {
                      return { ok: false as const, reason: "Verify staged model digest and visible action frames in both viewports.",
                        failure: "hard_gate_failed" as const, repairable: false, candPlaytestRes, expectedSourceRev };
                    }
                    if (file) verifiedModel = true;
                  }
                  const nextChecks = ctx.ledger.creationMachineChecks(projectId, bestRevision + 1, capturedCandidate.evidence);
                  const currentChecks = ownedJob.getReceipt().machineChecks?.at(-1);
                  const modelGap = await assets.replacementGap(bestSourceRev, bestEvidence, capturedCandidate.evidence);
                  if (modelGap) return { ok: false as const, reason: modelGap, failure: "hard_gate_failed" as const,
                    repairable: false, candPlaytestRes, expectedSourceRev };
                  const priorGaps = creationMachineGaps(ownedJob.getReceipt());
                  const lostLighting = nextChecks.gaps.find(gap => gap.startsWith("Lighting ") && !priorGaps.includes(gap));
                  if (lostLighting) return { ok: false as const, reason: lostLighting, failure: "hard_gate_failed" as const,
                    repairable: false, candPlaytestRes, expectedSourceRev };
                  // Adoption proofs are written only after publication. Require their
                  // exact bytes here before allowing a continuation to become final.
                  if (reviewSource) {
                    const unmet = nextChecks.gaps.filter(gap =>
                      !(gap.startsWith("External model ") && verifiedModel) &&
                      !(gap.startsWith("Blender pipeline ") && currentChecks?.blender === "satisfied"));
                    if (unmet.length) return { ok: false as const, reason: unmet.join(" "),
                      failure: "hard_gate_failed" as const, repairable: false, candPlaytestRes, expectedSourceRev };
                  }
                  const performanceCheck = assessRefinementPerformance(bestEvidence, capturedCandidate.evidence, performanceConstraints);
                  const effectiveHardGates: CandidateAdoptionHardGates = {
                    gameplayHardGatePassed:
                      candidate.hardGates?.gameplayHardGatePassed !== false &&
                      candPlaytestRes.promotable === true &&
                      capturedCandidate.evidence.playabilityStatus !== "failed",
                    performanceHardGatePassed:
                      candidate.hardGates?.performanceHardGatePassed !== false &&
                      !performanceCheck.blocked,
                    hardConstraintsRegressed:
                      candidate.hardGates?.hardConstraintsRegressed === true ||
                      (currentChecks?.webgpu === "satisfied" && nextChecks.check.webgpu !== "satisfied") ||
                      (currentChecks?.blender === "satisfied" && !await preservesBlenderAdoption(
                        ctx, ctx.ledger.getRevision(projectId, bestRevision)!.sourceRev, candidate.candidateWorkspaceDir, assets.staged)),
                  };

                  // A playable continuation can still be repaired privately. A new
                  // author edit already has its own in-place repair path below.
                  const repairHead = reviewSource && performanceCheck.repairDraft && canInvokeAuthor && roundIndex <= configuredMaxRounds;
                  if ((!effectiveHardGates.performanceHardGatePassed && !repairHead) || !effectiveHardGates.gameplayHardGatePassed ||
                      effectiveHardGates.hardConstraintsRegressed) {
                    const perf = !effectiveHardGates.performanceHardGatePassed && !effectiveHardGates.hardConstraintsRegressed &&
                      effectiveHardGates.gameplayHardGatePassed;
                    const failure: Outcome = perf && !performanceCheck.requirement ? "performance_regressed" : "hard_gate_failed";
                    const reason = !perf ? "Required hard gate regressed."
                      : performanceCheck.blocked ? performanceCheck.feedback : "Candidate failed the required performance gate.";
                    return { ok: false as const, reason, failure, repairable: perf, candPlaytestRes, expectedSourceRev };
                  }
                  return { ok: true as const, capturedCandidate, candManifest, expectedSourceRev, effectiveHardGates, performanceCheck };
                };

                const refinementTimer = new CreationTimer();
                if (run?.stageReceipt?.timing) refinementTimer.include(run.stageReceipt.timing);
                const verifyStarted = Date.now();
                let verified = await verify();
                if (!verified.ok && verified.repairable && candidate.repair && makeGuard() && remaining()) {
                  // Archive the exact failed candidate before giving the author its one repair.
                  outcome = verified.failure;
                  unmetNote = verified.reason;
                  await archiveFailure(candidate.candidateWorkspaceDir, undefined, true);
                  if (!makeGuard() || !remaining()) break;
                  const failedSource = ownedJob.getReceipt().refinementFailures?.at(-1)?.candidateSourceRev;
                  if (!failedSource || failedSource !== verified.expectedSourceRev) {
                    throw new LedgerConflictError("Refinement source changed before repair");
                  }
                  if (roundCacheRoot) await rm(roundCacheRoot, { recursive: true, force: true });
                  roundCacheRoot = null;
                  const diagnostic = verified.candPlaytestRes;
                  outcome = undefined;
                  unmetNote = undefined;
                  authorReceipt = undefined;
                  savedRun = false;
                  failureOutcome = "refinement_author_failed";
                  entry.waitingFor = "refinement";
                  pulse();
                  run = await candidate.repair({
                    round: 1, stage: verified.failure === "refinement_build_failed" ? "validation" : "playtest",
                    summary: sanitizeLocalPathsForStorage(verified.reason).slice(0, 4000),
                    details: ["candidateSourceDigest=" + failedSource, ...diagnostic.failedAssertions,
                      ...(diagnostic.gateReasons ?? []), ...diagnostic.consoleErrors, ...(diagnostic.pageErrors ?? [])]
                      .slice(0, 32).map(message => sanitizeLocalPathsForStorage(message).slice(0, 800)),
                    screenshotDataUrls: diagnostic.screenshotDataUrls.slice(0, 4),
                  });
                  if (!await recordRun(run, 1)) break;
                  verified = await verify();
                }
                if (!verified.ok) {
                  await rejectCandidateAndRecord(verified.reason, bestVerdict, verified.failure);
                  // A failed build or gameplay check leaves the playable baseline editable.
                  if (reviewSource && canRepairBaseline && verified.repairable) continue;
                  break;
                }
                refinementTimer.mark("verify");
                refinementTimer.summary.reviewWaitMs += Math.max(0, Date.now() - verifyStarted);
                const { capturedCandidate, candManifest, expectedSourceRev, effectiveHardGates } = verified;
                if (!makeGuard() || !remaining()) break;
                if (seen.has(capturedCandidate.artifactDigestHex)) {
                  await rejectCandidateAndRecord("Refinement artifact unchanged from an already reviewed version.");
                  // Metadata-only continuations still leave the baseline's repair budget intact.
                  if (reviewSource && canRepairBaseline) continue;
                  break;
                }
                seen.add(capturedCandidate.artifactDigestHex);
                entry.waitingFor = "review";
                failureOutcome = "critic_unavailable";
                pulse();
                const comparisonStarted = Date.now();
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
                if (reviewSource) {
                  ctx.ledger.recordVisualObservation(projectId, checkpoint.attemptId, reviewSource,
                    { ...capturedCandidate.evidence, visualCriticVerdict: candEval.verdict });
                }
                if (candEval.unavailableReason || candEval.verdict.decision === "pending_visual_review") {
                  const shouldStop = await rejectCandidateAndRecord(candEval.unavailableReason ?? "Candidate review pending.", candEval.verdict,
                    candEval.verdict.blindIsolationVerified ? "critic_unavailable" : "evidence_invalid");
                  if (shouldStop) break;
                  continue;
                }
                if (!effectiveHardGates.performanceHardGatePassed) {
                  // Never compare this version for adoption. Preserve its exact
                  // source, screenshots and fresh critique for the first edit.
                  outcome = verified.performanceCheck.requirement ? "hard_gate_failed" : "performance_regressed";
                  unmetNote = verified.performanceCheck.feedback;
                  if (!reviewSource || !candEval.verdict.blindIsolationVerified ||
                      candEval.verdict.decision === "rejected_regression") break;
                  draft = await sealRefinementDraft(ctx, candidate.candidateWorkspaceDir, expectedSourceRev,
                    candEval.verdict, capturedCandidate.evidence, capturedCandidate.evidenceBaseDir,
                    capturedCandidate.evidenceDir, originalCreateRequest, requiresDualViewport, abortController.signal);
                  history[0] = candEval.verdict;
                  continue;
                }
                const pairwiseRes = await compareCandidatesBlindAB({
                  ...(bestEvidence ? { playback: [bestEvidence, capturedCandidate.evidence] as const } : {}),
                  candidateAId: `rev-${bestRevision}`,
                  maxFramesPerCandidate: 4,
                  manifestA: bestManifest,
                  evidenceBaseDirA: bestBaseDir,
                  fallbackEvidenceDirA: bestFallbackDir,
                  candidateBId: reviewSource ? "working-head" : `round-${authorRound}`,
                  manifestB: candManifest,
                  evidenceBaseDirB: capturedCandidate.evidenceBaseDir,
                  fallbackEvidenceDirB: capturedCandidate.evidenceDir,
                  originalPrompt: originalCreateRequest,
                  hardConstraints: ownedJob.getReceipt().hardConstraints,
                  ...(outputLocale ? { outputLocale } : {}),
                  adapter: criticAdapter,
                  signal: abortController.signal,
                });

                if (!makeGuard() || !remaining()) {
                  outcome = "rebase_required";
                  unmetNote = "The working source or publication changed during comparison.";
                  break;
                }
                if (!pairwiseRes.ok) {
                  await rejectCandidateAndRecord(pairwiseRes.reason,
                    candEval.verdict, pairwiseRes.failure ?? "critic_unavailable");
                  break;
                }
                refinementTimer.mark("critic");
                refinementTimer.summary.reviewWaitMs += Math.max(0, Date.now() - comparisonStarted);
                failureOutcome = "refinement_verification_failed";
                comparison = pairwiseRes.pairwise;
                const evaluatedVerdict = VisualCriticVerdictSchema.parse({
                  ...candEval.verdict, pairwise: pairwiseRes.pairwise,
                });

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
                    evaluatedVerdict, pairwiseRes.pairwise.winner === "tie" ? "comparison_tied" : "refinement_regressed",
                  );
                  if (shouldStop) break;
                  continue;
                }

                if (evaluatedVerdict.decision !== "visual_passed" || !evaluateVisualCriticGate(evaluatedVerdict).passed) {
                  outcome = "needs_targeted_refinement";
                  unmetNote = "Independent visual review still requires changes.";
                  if (draft && evaluatedVerdict.overallScore <= draft.verdict.overallScore &&
                      evaluatedVerdict.minCriticalScore <= draft.verdict.minCriticalScore) {
                    unmetNote += " No further improvement in overall or critical score.";
                    break;
                  }
                  draft = await sealRefinementDraft(ctx, candidate.candidateWorkspaceDir, expectedSourceRev,
                    evaluatedVerdict, capturedCandidate.evidence, capturedCandidate.evidenceBaseDir,
                    capturedCandidate.evidenceDir, originalCreateRequest, requiresDualViewport, abortController.signal);
                  if (!makeGuard() || !remaining()) break;
                  retainedAssets = assets;
                  if (reviewSource) history[0] = evaluatedVerdict;
                  else history.push(evaluatedVerdict);
                  const stop = shouldStopRefinementLoop(history, { maxRounds: configuredMaxRounds });
                  const nextPlan = buildTargetedRefinementPlan({
                    verdict: evaluatedVerdict, machineGaps: creationMachineGaps(ownedJob.getReceipt()),
                    roundIndex, maxRounds: configuredMaxRounds, ...(stop.stop ? { stopReason: stop.reason } : {}),
                  });
                  await withProjectLock(async () => {
                    if (!makeGuard()) throw new LedgerConflictError("Refinement baseline changed");
                    await ownedJob.checkpoint({ targetedRefinementPlan: nextPlan, refinementRoundsCompleted: authorRound });
                  });
                  if (stop.stop && stop.reason === "no_improvement_plateau") {
                    unmetNote += " Successive edits did not improve the independent score enough.";
                    break;
                  }
                  if (!canInvokeAuthor || roundIndex > configuredMaxRounds) {
                    unmetNote += canInvokeAuthor ? " No author rounds remain." : " Author unavailable.";
                    break;
                  }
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

                const nextDeliveryStatus = "visual_passed";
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
                  run && !onTargetedRefinementRound
                    ? { ...run.snapshot, creationStage: "targeted-refinement" as const }
                    : ctx.ledger.getSessionSnapshot(ctx.project.projectId, bestRevision) ?? undefined;
                const refineSummary =
                  candidate.summary?.trim() ||
                  `Targeted visual refinement round ${authorRound}`;
                const expectedCandidateDigest = capturedCandidate.artifactDigestHex;

                let commitRes: TurnExecutionResult | null = null;
                try {
                  commitRes = await withAuthorSession({
                    projectId, sessionId, signal: abortController.signal,
                    ...(reviewSource ? { workingHeadAttemptId: checkpoint.attemptId } : {}),
                    current: () => host.getActiveProject() === ctx && ctx.projectSessionId === sessionId &&
                      !host.closingProjects.has(ctx) && ctx.activeCreationJob === entry && !entry.pauseRequested && reviewCurrent(),
                  }, () => host.runOrchestratedTurn({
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
                      commandId: `studio-refine-r${authorRound}-${randomUUID().slice(0, 8)}`,
                      projectId: ctx.project.projectId,
                      expectedRevision: bestRevision,
                      expectedCasVersion: bestCasVersion,
                      workerEpoch: liveSyncBeforeCommit.workerEpoch,
                      kind: "edit",
                      prompt: refineSummary,
                      verificationTrack: "full_gate",
                      createdAt: new Date().toISOString(),
                      expiresAt: resolveCommandExpiresAt(Date.now(), remaining()),
                    },
                  }));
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
                draft = undefined;
                retainedAssets = undefined;
                fallbackVerdict = undefined;
                const approvedRun = ctx.ledger.creationReports(projectId, commitRes.attemptId).at(-1);
                if (approvedRun) {
                  refinementTimer.include(approvedRun.timing);
                  ctx.ledger.recordCreationReport(projectId, commitRes.attemptId, approvedRun.round, refinementTimer.summary);
                }
                const committedNewCas = commitRes.publication.casVersion;
                completed = true; // The source is now a durable revision, never archive it as a failed draft.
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
                    !liveRev || liveRev.sourceRev !== expectedSourceRev ||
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
                  bestSourceRev = finalRev.sourceRev;
                  bestCasVersion = committedNewCas;
                  bestEvidence = finalEv ?? undefined;
                  bestManifest = (finalEv && reviewManifestForEvidence(finalEv, requiresDualViewport)) ?? bestManifest;
                  bestBaseDir = ctx.store.storeRoot;
                  bestFallbackDir = ctx.store.evidenceDir;

                  if (!commitRes!.workspaceSyncPending && finalEv?.promotable) {
                    await assets.confirm(ownedJob, finalRev, committedNewCas, () =>
                      !abortController.signal.aborted && !entry.pauseRequested && ctx.activeCreationJob === entry &&
                      owns(bestRevision, bestCasVersion, bestArtifactDigestHex));
                  }
                  await refreshCreationChecks(ctx, ownedJob, finalRev, finalEv!, committedNewCas, commitRes!.attemptId, false, host.getMediaContext?.()?.mediaJobJournal);
                  outcome = bestVerdict.decision;
                  completed = true;
                  await record("completed");
                  return ownedJob.recordVisualCriticVerdict(bestVerdict, undefined, {
                    verdictHistory: history,
                    activeDraftRevision: bestRevision,
                    deliverableRevision: bestRevision,
                    refinementRoundsCompleted: authorRound,
                    casGuard: makeGuard,
                  });
                });

                pulse();
                if (!recordedRound.persisted || recordedRound.stopReason) {
                  break;
                }
              } catch (error) {
                unmetNote = error instanceof Error ? error.message : String(error);
                throw error;
              } finally {
                try {
                  if (!completed) await archiveFailure(candidate.candidateWorkspaceDir);
                } finally {
                  await candidate.cleanup?.();
                }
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
      outcome ??= failureOutcome;
      completed = false;
      unmetNote = error instanceof Error ? error.message : String(error);
    } finally {
      if (timeout) clearTimeout(timeout);
      clearInterval(timer);
      controller.signal.removeEventListener("abort", cancel);
      try {
        await withProjectLock(async () => {
          const current = ownedJob.getReceipt();
          const best = current.checkpoint!;
          if (!owns(best.revision, best.casVersion, best.artifactDigestHex) || current.paused) return;
          if (abortController.signal.aborted && !entry.pauseRequested && !host.closingProjects.has(ctx)) {
            host.getMediaContext?.()?.mediaJobJournal.cancelStageModel(projectId, receipt.jobId);
          }
          const cancelled = abortController.signal.aborted;
          if (String(abortController.signal.reason).includes("Superseded by creator edit")) {
            outcome = "rebase_required";
            await record("paused");
            await ownedJob.pauseJob("Rebase on the creator edit before continuing.");
            return;
          }
          if (!remaining()) outcome = stage === "targeted-refinement" && !router.remainingBudgetMs(creationElapsedMs(current), 0)
            ? "refinement_timeout" : "budget_exhausted";
          else if (cancelled) outcome = "user_cancelled";
          else if (!outcome) outcome = failureOutcome;
          const failed = ["refinement_author_failed", "refinement_verification_failed", "refinement_timeout",
            "refinement_build_failed", "evidence_invalid", "performance_regressed", "hard_gate_failed"].includes(outcome);
          await record(outcome === "user_cancelled" ? "cancelled" : failed ? "failed" : completed ? "completed" : "skipped_unmet");
          if (fallbackVerdict && !isTerminalCreationJob(current) && best.revision === checkpoint.revision) {
            // Restoring the playable verdict alone cannot reconstruct the private score history.
            // Carry its completed stop decision so the receipt cannot invite another round.
            const stoppedPlan = current.targetedRefinementPlan?.stopReason ? current.targetedRefinementPlan : undefined;
            await ownedJob.recordVisualCriticVerdict(fallbackVerdict, stoppedPlan, {
              activeDraftRevision: best.revision, deliverableRevision: best.revision,
              refinementRoundsCompleted: current.refinementRoundsCompleted ?? 0,
            });
          }
          if (!isTerminalCreationJob(ownedJob.getReceipt())) await ownedJob.stopWithGaps({ reason: outcome });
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
