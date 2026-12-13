import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  PlaytestEvidenceSchema,
  VisualCriticVerdictSchema,
  evaluateVisualCriticGate,
  formatDirectorSpecPromptBlock,
  formatQuestionnaireAnswers,
  type CodingSession,
  type PlaytestEvidence,
  type TargetedRefinementPlan,
  type VisualCriticVerdict,
  type VisualReviewEvidenceManifest,
} from "@pressmake/protocol";
import {
  LedgerConflictError,
  readDesignConstraintsFromSourceRev,
  removeUnapprovedInitialLocks,
  resolveInvokedSkills,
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
  compareCandidatesBlindAB,
  evaluateBlindVisualCritic,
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
import { playtestCandidateWorkspaceOp } from "./playtest-evidence.js";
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
  readonly manifest: VisualReviewEvidenceManifest;
  readonly evidenceBaseDir?: string;
  readonly fallbackEvidenceDir?: string;
  readonly evidence?: PlaytestEvidence;
  readonly revision?: number;
  readonly casVersion?: number;
  readonly hardGates?: CandidateAdoptionHardGates;
  readonly onRejected?: (reason: string) => Promise<void> | void;
}

export interface AgentTurnVisualCriticConfig {
  readonly visualCriticAdapter: VisualCriticModelAdapter;
  readonly maxRefinementRounds?: number;
  readonly onTargetedRefinementRound?: (
    context: AgentTurnTargetedRefinementContext,
  ) => Promise<AgentTurnTargetedRefinementCandidate | null>;
}

const visualCriticConfigByProject = new Map<string, AgentTurnVisualCriticConfig>();

/**
 * Registers an optional project-scoped multimodal blind visual critic adapter and
 * targeted refinement callback for `visual-review-v2` turns without altering offline defaults.
 */
export function registerVisualCriticForProject(
  projectId: string,
  config: AgentTurnVisualCriticConfig,
): void {
  visualCriticConfigByProject.set(projectId, config);
}

export function unregisterVisualCriticForProject(projectId: string): void {
  visualCriticConfigByProject.delete(projectId);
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
}

export async function submitAgentTurnOp(
  host: StudioHostOpsContext,
  rawReq: SubmitAgentTurnRequest,
  turnOpts?: {
    turnToken?: string;
    toolSurface?: "unified" | "legacy";
    visualCriticAdapter?: VisualCriticModelAdapter;
    maxRefinementRounds?: number;
    onTargetedRefinementRound?: AgentTurnVisualCriticConfig["onTargetedRefinementRound"];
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
    const canWriteCreationJobForAttempt = (
      attemptId: string | undefined,
      opts?: { committedRevision?: number; expectedPublishedCasVersion?: number; requireActiveSlot?: boolean },
    ): boolean => {
      if (!isBlankOriginalCreate || !attemptId) return false;
      if (abortController.signal.aborted) return false;
      if (activeAttemptId && activeAttemptId !== attemptId) return false;
      const currentSync = ctx.ledger.getProjectSyncState(ctx.project.projectId);
      if (!currentSync) return false;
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
        ...(existingSnap ? { initialSnapshot: existingSnap } : {}),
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
          if (
            isBlankOriginalCreate &&
            !creationJobState.manager &&
            !input.signal?.aborted &&
            !abortController.signal.aborted
          ) {
            await ensureCreationJobStartedForAttempt(input.attemptId, { requireActiveSlot: true });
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
            const result = await session.run(input, (event) => {
              onEvent?.(event);
              try {
                watcher?.handleRuntimeEvent(event);
              } catch {
                // Isolate live-growth observer failures from provider stream forwarding
              }
            });
            settled = !result.cancelled && !input.signal?.aborted && !abortController.signal.aborted;
            return result;
          } finally {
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
        restore: (snapshot) => session.restore(snapshot),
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
      const workerEpoch = ctx.ledger.getProjectSyncState(ctx.project.projectId)!.workerEpoch;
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
                : await ensureCreationJobStartedForAttempt(res.attemptId, commitGuard);
            if (ownedJob) {
              await ownedJob.markPlayableDraft({ activeDraftRevision: res.revision.revision });
              await ownedJob.enterVisualReview({ activeDraftRevision: res.revision.revision });

              const projectCritic = visualCriticConfigByProject.get(ctx.project.projectId);
              const criticAdapter = turnOpts?.visualCriticAdapter ?? projectCritic?.visualCriticAdapter;
              const onTargetedRefinementRound =
                turnOpts?.onTargetedRefinementRound ?? projectCritic?.onTargetedRefinementRound;
              const configuredMaxRounds = Math.min(
                3,
                Math.max(
                  0,
                  turnOpts?.maxRefinementRounds ??
                    projectCritic?.maxRefinementRounds ??
                    ownedJob.getReceipt().maxRefinementRounds ??
                    DEFAULT_MAX_REFINEMENT_ROUNDS,
                ),
              );
              const projectPolicy = ctx.ledger.getProjectPolicy(ctx.project.projectId);
              const activeGateMode =
                projectPolicy?.profile.visualGateMode ?? res.evidence?.visualGateMode;

              if (
                activeGateMode === "visual-review-v2" &&
                criticAdapter &&
                !abortController.signal.aborted &&
                canWriteCreationJobForAttempt(res.attemptId, commitGuard)
              ) {
                const persistVerdictOnEvidence = async (
                  targetEvidence: PlaytestEvidence | undefined,
                  verdict: VisualCriticVerdict,
                  attachToTurnResult: boolean,
                ): Promise<PlaytestEvidence | undefined> => {
                  if (!targetEvidence || targetEvidence.artifactDigestHex !== verdict.artifactDigestHex) {
                    return targetEvidence;
                  }
                  const gatePassed =
                    verdict.decision === "visual_passed" && evaluateVisualCriticGate(verdict).passed;
                  const nextDeliveryStatus = gatePassed
                    ? "visual_passed"
                    : verdict.decision === "pending_visual_review"
                      ? "pending_visual_review"
                      : "visual_needs_refinement";
                  const nextEvidence = PlaytestEvidenceSchema.parse({
                    ...targetEvidence,
                    visualCriticVerdict: verdict,
                    visualDeliveryStatus: nextDeliveryStatus,
                    ...(targetEvidence.visualAssessment
                      ? {
                          visualAssessment: {
                            ...targetEvidence.visualAssessment,
                            visualDeliveryStatus: nextDeliveryStatus,
                          },
                        }
                      : {}),
                  });
                  await ctx.store.saveEvidenceBundle(nextEvidence).catch(() => {});
                  if (attachToTurnResult) {
                    res.evidence = nextEvidence;
                  }
                  return nextEvidence;
                };

                const committedEvidence =
                  res.evidence ?? ctx.ledger.getEvidence(res.revision.evidenceId) ?? undefined;
                const baselineManifest =
                  committedEvidence?.visualReviewEvidence ??
                  committedEvidence?.visualAssessment?.visualReviewEvidence;

                if (!baselineManifest) {
                  const missingVerdict = buildPendingVisualReviewVerdict({
                    artifactDigestHex:
                      committedEvidence?.artifactDigestHex ??
                      res.artifact?.artifactDigestHex ??
                      "0".repeat(64),
                    evidenceManifestHash: "0".repeat(64),
                    reviewerModelId: criticAdapter.modelId,
                    blindIsolationVerified: false,
                    reason:
                      "No VisualReviewEvidenceManifest frames were captured for blind review; preserving playable draft as pending_visual_review.",
                  });
                  await ownedJob.recordVisualCriticVerdict(missingVerdict, undefined, {
                    verdictHistory: [missingVerdict],
                    activeDraftRevision: res.revision.revision,
                    casGuard: () => canWriteCreationJobForAttempt(res.attemptId, commitGuard),
                  });
                  await persistVerdictOnEvidence(committedEvidence, missingVerdict, true);
                } else {
                  const baselineEval = await evaluateBlindVisualCritic({
                    manifest: baselineManifest,
                    evidenceBaseDir: ctx.store.storeRoot,
                    fallbackEvidenceDir: ctx.store.evidenceDir,
                    originalPrompt: originalCreateRequest,
                    hardConstraints: ownedJob.getReceipt().hardConstraints,
                    adapter: criticAdapter,
                    signal: abortController.signal,
                  });

                  const history: VisualCriticVerdict[] = [baselineEval.verdict];
                  let bestVerdict = baselineEval.verdict;
                  let bestManifest = baselineManifest;
                  let bestBaseDir = ctx.store.storeRoot;
                  let bestFallbackDir = ctx.store.evidenceDir;
                  let bestRevision = res.revision.revision;
                  let bestCasVersion = res.publication?.casVersion;
                  let bestEvidence = await persistVerdictOnEvidence(
                    committedEvidence,
                    baselineEval.verdict,
                    true,
                  );

                  const makeGuard = () =>
                    canWriteCreationJobForAttempt(res.attemptId, {
                      committedRevision: bestRevision,
                      ...(bestCasVersion !== undefined
                        ? { expectedPublishedCasVersion: bestCasVersion }
                        : {}),
                    });

                  const baselineRecorded = await ownedJob.recordVisualCriticVerdict(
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

                  if (
                    baselineRecorded.persisted &&
                    !baselineRecorded.stopReason &&
                    bestVerdict.decision === "needs_targeted_refinement" &&
                    onTargetedRefinementRound &&
                    configuredMaxRounds > 0
                  ) {
                    for (let roundIndex = 1; roundIndex <= configuredMaxRounds; roundIndex += 1) {
                      if (abortController.signal.aborted) {
                        await ownedJob.recordVisualCriticVerdict(bestVerdict, undefined, {
                          verdictHistory: history,
                          activeDraftRevision: bestRevision,
                          refinementRoundsCompleted: roundIndex - 1,
                          userCancelled: true,
                          casGuard: makeGuard,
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
                        });
                        break;
                      }

                      const candBaseDir = candidate.evidenceBaseDir ?? ctx.store.storeRoot;
                      const candFallbackDir = candidate.fallbackEvidenceDir ?? ctx.store.evidenceDir;
                      const candEval = await evaluateBlindVisualCritic({
                        manifest: candidate.manifest,
                        evidenceBaseDir: candBaseDir,
                        fallbackEvidenceDir: candFallbackDir,
                        originalPrompt: originalCreateRequest,
                        hardConstraints: ownedJob.getReceipt().hardConstraints,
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
                              manifestB: candidate.manifest,
                              evidenceBaseDirB: candBaseDir,
                              fallbackEvidenceDirB: candFallbackDir,
                              originalPrompt: originalCreateRequest,
                              hardConstraints: ownedJob.getReceipt().hardConstraints,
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

                      const adoption = shouldAdoptRefinedCandidate({
                        baseline: bestVerdict,
                        candidate: evaluatedVerdict,
                        ...(pairwiseRes?.ok ? { pairwise: pairwiseRes.pairwise } : {}),
                        ...(candidate.hardGates ? { hardGates: candidate.hardGates } : {}),
                      });

                      const roundHistoryEntry = adoption.adopt
                        ? evaluatedVerdict
                        : VisualCriticVerdictSchema.parse({
                            ...evaluatedVerdict,
                            decision: candEval.unavailableReason
                              ? "pending_visual_review"
                              : "rejected_regression",
                          });
                      history.push(roundHistoryEntry);

                      if (adoption.adopt) {
                        bestVerdict = evaluatedVerdict;
                        bestManifest = candidate.manifest;
                        bestBaseDir = candBaseDir;
                        bestFallbackDir = candFallbackDir;
                        if (candidate.revision !== undefined) bestRevision = candidate.revision;
                        if (candidate.casVersion !== undefined) bestCasVersion = candidate.casVersion;
                        bestEvidence = await persistVerdictOnEvidence(
                          candidate.evidence ?? bestEvidence,
                          bestVerdict,
                          true,
                        );
                      } else {
                        await Promise.resolve(candidate.onRejected?.(adoption.reason)).catch(() => {});
                      }

                      const recordedRound = await ownedJob.recordVisualCriticVerdict(
                        bestVerdict,
                        plan,
                        {
                          verdictHistory: history,
                          activeDraftRevision: bestRevision,
                          deliverableRevision: bestRevision,
                          refinementRoundsCompleted: roundIndex,
                          criticUnavailable: Boolean(candEval.unavailableReason),
                          casGuard: makeGuard,
                        },
                      );
                      if (!recordedRound.persisted || recordedRound.stopReason) {
                        break;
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
            await creationJobState.manager.stopWithGaps({ reason: res.errorMessage });
          }
        } catch {
          // Receipt persistence failures never overturn an already-committed turn.
        }
      }
      return res;
    } finally {
      abortController.signal.removeEventListener("abort", onAbortPlaySessions);
      artwork?.close();
      await cleanupTurnPlaySessions();
      await evidenceCache.cleanup();
    }
  });
}
