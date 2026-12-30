import {
  buildPortalCoverUrl,
  buildPortalPlayUrl,
  buildSandboxOrigin,
  normalizeCloudOriginConfig,
  PlayFeedPageSchema,
  WEB_STUDIO_ROUTES,
  type NormalizedCloudOriginConfig,
  type PlayFeedCursor,
  type PlayFeedPage,
} from "@pressmake/cloud-contract";
import type { PlayDeclarations, VoxaPlayEnvelope, VoxaPlayMessageType } from "@pressmake/protocol/play";
import {
  boundedFeedRequest,
  FEED_TIMEOUT_MS,
  MAX_EMPTY_FEED_CURSOR_HOPS,
  fetchNonEmptyFeedPage,
  presentationQuery,
} from "./feed-client.js";
import { computeCardFraming } from "./device-profile.js";
import {
  clearRecoveryCheckpoint,
  recoveryStorage,
  createRecoveryPlanFromCheckpoint,
  loadAudioPreference,
  loadRecoveryCheckpoint,
  saveAudioPreference,
  saveRecoveryCheckpoint,
  saveRemixReturnAnchor,
  type PlayRecoveryPlan,
} from "./persistence.js";
import { getPrefetchDisabledReason, PlayPrefetchManager, type PrefetchManagerStats } from "./prefetch-manager.js";
import {
  createPlayChallenge,
  createPlayId,
  createPlayMountConfig,
  matchesMountIdentity,
  PlayEnvelopeSession,
  type PayloadForMessageType,
} from "./protocol-channel.js";
import { PlayTelemetryTracker, type PlayTelemetrySnapshot } from "./telemetry.js";
import {
  createSystemClock,
  type PlayAudioState,
  type PlayCardEngagementState,
  type PlayCardErrorState,
  type PlayClock,
  type PlayDeviceProfile,
  type PlayFeedCard,
  type PlayFeedControllerOptions,
  type PlayFeedControllerState,
  type PlayInteractionMode,
  type PlayMountHandle,
  type PlayMountPhase,
  type PlayNetworkHealth,
  type PlayRecoveryCheckpoint,
  type PlayReleaseMountIdentity,
  type PlayRemixIntent,
  type PlayRemixReturnAnchor,
  type PlaySwipeSource,
  type PlayTerminationCause,
  type PlayVirtualizedSlot,
} from "./types.js";

export const DEFAULT_TEARDOWN_TIMEOUT_MS = 180;
const SETTLE_MS = 175;
const ANONYMOUS_DWELL_MS = 375;
const REMIX_FLUSH_GRACE_MS = 150;
const REMIX_DOUBLE_TAP_MS = 500;
// One cold start includes fetching the scene and compiling its first frame.
export const DEFAULT_BOOT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES_PER_RELEASE = 2;

const SNAP_DISTANCE_RATIO = 0.22;
const SNAP_VELOCITY_PX_PER_SEC = 480;
const SANDBOX_FOCUS_CHECK_MS = 100;

const PLAYBACK_REQUEST = {
  STARTED: "START",
  RESUMED: "RESUME",
  REPLAYED: "REQUEST_REPLAY",
} as const;

type FeedRequest = { readonly signal: AbortSignal; readonly deadline: number };
type StateListener = (state: PlayFeedControllerState) => void;

interface ControllerOptions extends PlayFeedControllerOptions {
  readonly onCopyLink?: (url: string) => Promise<void>;
}

// Only the current sandbox needs a fallback. The view owns ordinary window
// focus and visibility changes, including focus moves back to the parent.
function sandboxWindowFocused(handle: PlayMountHandle): boolean | undefined {
  const doc = globalThis.document;
  if (!doc || doc.hidden || doc.activeElement?.getAttribute("data-mount-id") !== handle.identity.mountId) {
    return undefined;
  }
  return doc.hasFocus();
}

export interface PlayControllerDiagnostics {
  readonly activeMountCount: number;
  readonly maxObservedLiveMounts: number;
  readonly rejectedStaleCallbacks: number;
  readonly forcedTeardowns: number;
  readonly rogueAudioTeardowns: number;
  readonly prefetch: PrefetchManagerStats;
  readonly telemetry: PlayTelemetrySnapshot;
}

export class PlayFeedController {
  private readonly options: ControllerOptions;
  private readonly origins: NormalizedCloudOriginConfig;
  private readonly clock: PlayClock;
  private readonly sessionId: string;
  private readonly portalPath: string;
  private readonly teardownTimeoutMs: number;
  private readonly bootTimeoutMs: number;
  private readonly maxRetriesPerRelease: number;

  private prefetch: PlayPrefetchManager;
  private telemetry: PlayTelemetryTracker;
  private profileEpoch = 0;
  private navigationEpoch = 0;
  private initialPage: PlayFeedPage | undefined;
  private readonly listeners = new Set<StateListener>();

  private status: PlayFeedControllerState["status"] = "idle";
  private deviceProfile: PlayDeviceProfile;
  private cards: PlayFeedCard[] = [];
  private readonly batchIdByCandidate = new Map<string, string>();
  private currentIndex = 0;
  private batchId: string | null = null;
  private catalogRevision = 0;
  private nextCursor: PlayFeedCursor | null = null;
  private lastRequestCursor: PlayFeedCursor | null = null;
  private hasMore = true;
  private includeSeen = false;
  private recycleAfterProject: string | null = null;
  private canRecycle = true;
  private loadingNextPage = false;
  private pendingNextPagePromise: Promise<boolean> | null = null;

  private swipeDirection: 1 | -1 = 1;
  private dragOffsetPx = 0;
  private isDragging = false;

  private mode: PlayInteractionMode = "browse";
  private phase: PlayMountPhase = "idle";
  private generation = 0;
  private activeIdentity: PlayReleaseMountIdentity | null = null;
  private activeSession: PlayEnvelopeSession | null = null;
  private activeMountHandle: PlayMountHandle | null = null;
  private activeMountUnbindMessage: (() => void) | null = null;
  private activeMountUnbindError: (() => void) | null = null;
  private activeMountAbort: AbortController | null = null;
  private pendingTeardownPromise: Promise<void> | null = null;
  private forceFinishPendingTeardown: ((reason: PlayTerminationCause) => void) | null = null;
  private bootTimer: unknown = null;

  private liveMountCount = 0;
  private maxObservedLiveMounts = 0;
  private rejectedStaleCallbacks = 0;
  private forcedTeardowns = 0;
  private rogueAudioTeardowns = 0;

  private declarations: PlayDeclarations | null = null;
  private activeRoundId: string | null = null;
  private firstFrameReceived = false;
  private inputReadyReceived = false;
  private iframeRevealed = false;
  private dwellTimer: unknown = null;
  private anonymousPoster = false;
  private silentWarm = false;
  private settleNow: (() => void) | null = null;
  private ticketRefresh: AbortController | null = null;
  private readonly refreshedCards = new WeakSet<PlayFeedCard>();
  private pendingPlay: { card: PlayFeedCard; navigation: number; mode: "instant" | "title" } | null = null;
  private pendingColdReplay = false;
  private pendingLifecycle: VoxaPlayEnvelope | null = null;

  private audioPreferredUnmuted: boolean;
  private audioState: PlayAudioState = "muted";
  private showAudioUnlockPill = false;
  private muteEnforced = true;
  private pendingMuteId: string | null = null;
  private pendingUnmuteId: string | null = null;

  private networkHealth: PlayNetworkHealth;
  private windowFocused = true;
  private cardVisibleRatio = 1;

  private activeError: PlayCardErrorState | null = null;
  private feedErrorMessage: string | null = null;
  private readonly retryCountsByRelease = new Map<string, number>();
  private consecutiveFailures = 0;
  private interrupted = false;
  private readonly pendingKey = "voxa:play:unfinished";
  private readonly failureKey = "voxa:play:failures";
  private readonly blockedKey = "voxa:play:blocked";
  private readonly engagementByRelease = new Map<string, PlayCardEngagementState>();
  private shareAttempt = 0;
  private shareFeedback: { card: PlayFeedCard; message: string } | null = null;
  private shareFeedbackTimer: unknown = null;
  private remixAttempt: { navigation: number; endWait: () => void; retryAtMs: number } | null = null;
  private lastRemixIntent: PlayRemixIntent | null = null;
  private feedFetchAbort = new AbortController();
  private nextPageStatus: PlayFeedControllerState["nextPageStatus"] = "idle";
  private destroyed = false;

  constructor(options: ControllerOptions) {
    this.options = options;
    this.origins = normalizeCloudOriginConfig(options.origins);
    this.clock = options.clock ?? createSystemClock();
    this.sessionId = options.sessionId ?? createPlayId("sess");
    this.portalPath = options.portalPath ?? WEB_STUDIO_ROUTES.play;
    this.teardownTimeoutMs = Math.max(
      10,
      options.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS,
    );
    this.bootTimeoutMs = Math.max(50, options.bootTimeoutMs ?? DEFAULT_BOOT_TIMEOUT_MS);
    this.maxRetriesPerRelease = Math.max(
      1,
      options.maxRetriesPerRelease ?? DEFAULT_MAX_RETRIES_PER_RELEASE,
    );
    this.deviceProfile = options.deviceProfile ?? "touch_portrait";
    this.interrupted = !!options.storage?.getItem(this.pendingKey);
    this.consecutiveFailures = Number(options.storage?.getItem(this.failureKey) ?? 0);
    if (this.interrupted) this.recordFailure();
    this.interrupted ||= !!options.storage?.getItem(this.blockedKey);
    this.audioPreferredUnmuted = loadAudioPreference(options.storage);
    this.networkHealth = {
      saveData: options.initialNetworkHealth?.saveData ?? false,
      ...(options.initialNetworkHealth?.effectiveType !== undefined
        ? { effectiveType: options.initialNetworkHealth.effectiveType }
        : {}),
      ...(options.initialNetworkHealth?.downlinkMbps !== undefined
        ? { downlinkMbps: options.initialNetworkHealth.downlinkMbps }
        : {}),
      lowBattery: options.initialNetworkHealth?.lowBattery ?? false,
      hidden: options.initialNetworkHealth?.hidden ?? false,
      contextLostCount: options.initialNetworkHealth?.contextLostCount ?? 0,
      recentlyRecovered: options.initialNetworkHealth?.recentlyRecovered ?? false,
    };

    this.initialPage = options.initialPage;
    this.prefetch = this.makePrefetch();
    this.telemetry = this.makeTelemetry();
  }

  private get checkpoints() {
    return recoveryStorage(this.options.storage, this.sessionId, this.deviceProfile, this.options.filterKey?.() ?? "");
  }

  private makePrefetch() {
    const {options} = this;
    return new PlayPrefetchManager({
      client: options.client,
      origins: this.origins,
      ...(options.maxPrewarmBytes !== undefined
        ? { maxPrewarmBytes: options.maxPrewarmBytes }
        : {}),
      ...(options.prefetchThreshold !== undefined
        ? { prefetchThreshold: options.prefetchThreshold }
        : {}),
    });
  }

  private makeTelemetry() {
    const {options} = this;
    return new PlayTelemetryTracker({
      sessionId: this.sessionId,
      client: options.client,
      clock: this.clock,
      ...(options.storage
        ? {
            storage: options.storage,
            seqStorageKey: `voxa:play:seq:${this.sessionId}:${this.deviceProfile}`,
          }
        : {}),
      ...(options.seenDwellMs !== undefined ? { seenDwellMs: options.seenDwellMs } : {}),
      ...(options.periodicFlushMs !== undefined
        ? { periodicFlushMs: options.periodicFlushMs }
        : {}),
      ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    });
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.getState());
    return () => {
      this.listeners.delete(listener);
    };
  }

  getState(): PlayFeedControllerState {
    const activeCard = this.cards[this.currentIndex] ?? null;
    const engagementRecord: Record<string, PlayCardEngagementState> = {};
    for (const [releaseId, state] of this.engagementByRelease.entries()) {
      engagementRecord[releaseId] = state;
    }

    return {
      status: this.status,
      deviceProfile: this.deviceProfile,
      cards: this.cards,
      currentIndex: this.currentIndex,
      activeCard,
      virtualWindow: this.computeVirtualWindow(),
      batchId: this.batchId,
      catalogRevision: this.catalogRevision,
      nextCursor: this.nextCursor,
      hasMore: this.hasMore,
      canRecycle: this.canRecycle,
      loadingNextPage: this.loadingNextPage,
      nextPageStatus: this.nextPageStatus,
      swipeDirection: this.swipeDirection,
      dragOffsetPx: this.dragOffsetPx,
      isDragging: this.isDragging,
      mode: this.mode,
      navigationLocked: this.mode === "play",
      phase: this.phase,
      activeMount: this.activeIdentity,
      activeMountCount: this.liveMountCount,
      declarations: this.declarations,
      activeRoundId: this.activeRoundId,
      firstFrameReceived: this.firstFrameReceived,
      inputReadyReceived: this.inputReadyReceived,
      iframeRevealed: this.iframeRevealed,
      silentWarm: this.silentWarm,
      opening: this.pendingPlay !== null && this.pendingPlay.card === activeCard && this.pendingPlay.navigation === this.navigationEpoch,
      audioPreferredUnmuted: this.audioPreferredUnmuted,
      audioState: this.audioState,
      showAudioUnlockPill: this.showAudioUnlockPill,
      showRemixControl: Boolean(activeCard && activeCard.remix.allowed && this.phase !== "playing"),
      prefetchDisabledReason: this.prefetch.getStats().disabledReason,
      networkHealth: this.networkHealth,
      activeError: this.activeError,
      feedErrorMessage: this.feedErrorMessage,
      engagementByRelease: engagementRecord,
      shareFeedback: this.shareFeedback?.card === activeCard ? this.shareFeedback.message : null,
      lastRemixIntent: this.lastRemixIntent,
    };
  }

  getDiagnostics(): PlayControllerDiagnostics {
    return {
      activeMountCount: this.liveMountCount,
      maxObservedLiveMounts: this.maxObservedLiveMounts,
      rejectedStaleCallbacks: this.rejectedStaleCallbacks,
      forcedTeardowns: this.forcedTeardowns,
      rogueAudioTeardowns: this.rogueAudioTeardowns,
      prefetch: this.prefetch.getStats(),
      telemetry: this.telemetry.getSnapshot(),
    };
  }

  getActivePlayMs(candidateId?: string): number {
    const target = candidateId ?? this.cards[this.currentIndex]?.candidateId;
    if (!target) return 0;
    return this.telemetry.getActiveMs(target);
  }

  getReplayCount(candidateId?: string): number {
    const target = candidateId ?? this.cards[this.currentIndex]?.candidateId;
    if (!target) return 0;
    return this.telemetry.getReplayCount(target);
  }

  async start(
    params: {
      readonly anonymous?: boolean;
      readonly resumeFromStorage?: boolean;
      readonly page?: PlayFeedPage;
      readonly targetReleaseId?: string;
      readonly playCandidateId?: string;
      readonly includeSeen?: boolean;
      readonly afterProject?: string;
      readonly userRefresh?: boolean;
    } = {},
  ): Promise<boolean> {
    if (this.destroyed) return false;
    this.cancelRemix();
    this.anonymousPoster = !!params.anonymous;
    const request = this.beginFeedRequest();
    this.status = "loading";
    this.feedErrorMessage = null;
    this.includeSeen = Boolean(params.includeSeen);
    this.recycleAfterProject = this.includeSeen ? (params.afterProject ?? null) : null;
    this.canRecycle = true;
    this.emit();

    const epoch = this.profileEpoch;
    const pageHint = params.page ?? this.initialPage;
    this.initialPage = undefined;
    const mismatched = pageHint?.cards.some(card => card.deviceProfile !== this.deviceProfile);
    if (mismatched) clearRecoveryCheckpoint(this.checkpoints);
    const storedCheckpoint =
      params.resumeFromStorage !== false && !mismatched ? loadRecoveryCheckpoint(this.checkpoints) : null;

    if (storedCheckpoint) {
      this.telemetry.hydrateSeenProjects(storedCheckpoint.seenProjectIds);
      this.generation = Math.max(this.generation, storedCheckpoint.generation);
    }

    const desiredReleaseId = params.targetReleaseId ?? storedCheckpoint?.releaseId;
    const initialCursor = storedCheckpoint?.cursor ?? null;

    try {
      const parsedHint =
        pageHint && !mismatched && !storedCheckpoint ? PlayFeedPageSchema.parse(pageHint) : undefined;
      const resolved = await fetchNonEmptyFeedPage({
        fetchPage: (cursor, includeSeen, afterProject) =>
          this.fetchFeedPage(request, cursor, cursor === initialCursor ? desiredReleaseId : undefined, includeSeen, afterProject),
        ...(parsedHint ? { initialPage: parsedHint } : {}),
        startCursor: initialCursor,
        includeSeen: this.includeSeen,
        afterProject: params.afterProject ?? this.recycleAfterProject,
        allowRecycleFallback: true,
        onCursorReset: () => clearRecoveryCheckpoint(this.checkpoints),
      });
      if (this.destroyed || epoch !== this.profileEpoch || request.signal.aborted) return false;

      this.includeSeen = resolved.includeSeen;
      this.recycleAfterProject = resolved.includeSeen ? resolved.afterProject : null;
      this.lastRequestCursor = resolved.lastRequestCursor;

      let page = resolved.page;
      const avoidProject = params.afterProject ?? this.recycleAfterProject;
      if (
        avoidProject &&
        page.cards.length >= 2 &&
        page.cards[0]!.projectIdentity === avoidProject
      ) {
        page = { ...page, cards: [...page.cards.slice(1), page.cards[0]!] };
      }

      this.ingestFeedPage(page, true);

      if (this.cards.length === 0) {
        this.canRecycle = false;
        this.status = "empty";
        this.emit();
        return true;
      }
      if (this.includeSeen && !this.hasMore && this.cards.length <= 1) {
        this.canRecycle = false;
      }

      let targetIdx = 0;
      if (desiredReleaseId) {
        const foundIdx = this.cards.findIndex((c) => c.releaseId === desiredReleaseId);
        if (foundIdx >= 0) {
          targetIdx = foundIdx;
        } else if (storedCheckpoint && storedCheckpoint.index < this.cards.length) {
          targetIdx = storedCheckpoint.index;
        }
      }

      this.currentIndex = targetIdx;
      this.status = "ready";
      if (this.anonymousPoster) {
        this.emit();
        if (!params.userRefresh && this.canWarmPoster()) {
          this.dwellTimer = this.clock.setTimeout(() => {
            this.dwellTimer = null;
            if (!this.canWarmPoster()) return;
            this.silentWarm = true;
            void this.activateCardAt(this.currentIndex, "boot");
          }, ANONYMOUS_DWELL_MS);
        }
        return true;
      }
      await this.activateCardAt(targetIdx, "boot", {
        userRequested: params.userRefresh === true,
        playOnReady: params.playCandidateId === this.cards[targetIdx]!.candidateId,
      });
      return true;
    } catch (err) {
      if (this.destroyed || epoch !== this.profileEpoch || request.signal.aborted) return false;
      this.status = "error";
      this.feedErrorMessage =
        err instanceof Error ? err.message : "Unable to load play feed right now.";
      this.emit();
      return false;
    }
  }

  private canWarmPoster(): boolean {
    const card = this.cards[this.currentIndex];
    return this.anonymousPoster && !this.destroyed && !!card && card.kind !== "ugc_poster_click" &&
      this.windowFocused && !this.isDragging && !this.activeError && !this.interrupted &&
      this.consecutiveFailures === 0 && !getPrefetchDisabledReason(false, this.networkHealth);
  }

  private clearDwell(): void {
    if (this.dwellTimer !== null) this.clock.clearTimeout(this.dwellTimer);
    this.dwellTimer = null;
  }

  private cancelScheduledBoot(): void {
    this.clearDwell();
    this.settleNow?.();
    this.ticketRefresh?.abort();
    this.ticketRefresh = null;
    this.silentWarm = false;
    this.pendingPlay = null;
  }

  cancelOpening(): void {
    if (!this.pendingPlay && !this.silentWarm) return;
    this.generation++;
    this.navigationEpoch++;
    this.cancelScheduledBoot();
    this.clearBootTimer();
    this.hardDisposeActiveHandle("user_exit");
    this.options.storage?.removeItem(this.pendingKey);
    this.telemetry.leaveCard();
    this.iframeRevealed = this.firstFrameReceived = this.inputReadyReceived = false;
    this.phase = "idle";
    this.prefetch.abortAll();
    this.emit();
  }

  async recoverFromContentProcessTermination(
    cause: PlayTerminationCause = "content_process_terminated",
  ): Promise<PlayRecoveryPlan | null> {
    if (this.destroyed) return null;

    if (this.phase === "context_lost" || this.activeError?.cause === "load_timeout"
      || (this.activeIdentity && !this.iframeRevealed)) this.interrupted = true;
    // Immediately dispose any dead/orphaned handles outside JS heap trust.
    this.forceFinishPendingTeardown?.(cause);
    if (this.activeMountHandle) {
      this.hardDisposeActiveHandle(cause);
    }
    this.clearBootTimer();
    this.telemetry.stopActivePlay();

    const epoch = this.profileEpoch;
    const stored = loadRecoveryCheckpoint(this.checkpoints);
    const activeCard = this.cards[this.currentIndex] ?? null;
    const fallbackCheckpoint: PlayRecoveryCheckpoint | null = activeCard
      ? {
          version: 1,
          releaseId: activeCard.releaseId,
          projectIdentity: activeCard.projectIdentity,
          cursor: this.lastRequestCursor ?? this.nextCursor,
          batchId: this.batchId,
          catalogRevision: this.catalogRevision,
          index: this.currentIndex,
          generation: Math.max(1, this.generation),
          audioPreferredUnmuted: this.audioPreferredUnmuted,
          seenProjectIds: this.telemetry.getSeenProjectIds(),
          updatedAtMs: this.clock.now(),
        }
      : null;

    const checkpoint = stored ?? fallbackCheckpoint;
    if (!checkpoint) return null;

    this.cancelScheduledBoot();
    this.abortPagination();
    const request = this.beginFeedRequest();
    const plan = createRecoveryPlanFromCheckpoint(checkpoint, cause);
    this.navigationEpoch += 1;
    this.generation = Math.max(this.generation, plan.previousGeneration);
    this.mode = "browse";
    this.audioState = "muted";
    this.muteEnforced = true;
    this.showAudioUnlockPill = false;
    this.networkHealth = {
      ...this.networkHealth,
      recentlyRecovered: true,
    };
    this.prefetch.abortAll();
    this.telemetry.hydrateSeenProjects(plan.seenProjectIds);
    this.emit();

    try {
      const resolved = await fetchNonEmptyFeedPage({
        fetchPage: (cursor, includeSeen, afterProject) =>
          this.fetchFeedPage(request, cursor, plan.releaseId, includeSeen, afterProject),
        startCursor: plan.cursor,
        includeSeen: this.includeSeen,
        afterProject: this.includeSeen ? this.recycleAfterProject : null,
        allowRecycleFallback: true,
        onCursorReset: () => clearRecoveryCheckpoint(this.checkpoints),
      });
      if (epoch !== this.profileEpoch || this.destroyed || request.signal.aborted) return null;
      this.includeSeen = resolved.includeSeen;
      this.recycleAfterProject = resolved.includeSeen ? resolved.afterProject : null;
      this.lastRequestCursor = resolved.lastRequestCursor;
      this.cards = [];
      this.ingestFeedPage(resolved.page, true);
      if (this.cards.length === 0) {
        this.canRecycle = false;
        this.status = "empty";
        this.emit();
        return plan;
      }
      if (this.includeSeen && !this.hasMore && this.cards.length <= 1) {
        this.canRecycle = false;
      }
      const matchIdx = this.cards.findIndex((c) => c.releaseId === plan.releaseId);
      this.currentIndex = matchIdx >= 0 ? matchIdx : Math.min(plan.index, this.cards.length - 1);
      this.status = "ready";
      this.emit();
      await this.activateCardAt(this.currentIndex, cause, { restoredGeneration: plan.restoredGeneration });
      return plan;
    } catch {
      if (epoch !== this.profileEpoch || this.destroyed || request.signal.aborted) return null;
      this.status = "error";
      this.feedErrorMessage = "Recovered session could not reload the feed.";
      this.emit();
      return plan;
    }
  }

  beginDrag(offsetPx = 0): boolean {
    if (
      this.destroyed ||
      this.mode === "play" ||
      (this.cards.length <= 1 && !this.hasMore && !(this.cards.length > 0 && this.canRecycle))
    ) {
      return false;
    }
    this.cancelRemix();
    this.isDragging = true;
    this.dragOffsetPx = offsetPx;
    this.emit();
    return true;
  }

  updateDrag(offsetPx: number): boolean {
    if (this.destroyed || this.mode === "play" || !this.isDragging) {
      return false;
    }
    // Move cards and posters ONLY; never boot adjacent games before snap commits.
    this.dragOffsetPx = offsetPx;
    this.emit();
    return true;
  }

  cancelDrag(): void {
    if (!this.isDragging && this.dragOffsetPx === 0) return;
    this.isDragging = false;
    this.dragOffsetPx = 0;
    this.startPendingPlay();
    this.emit();
  }

  private abortDragAndPendingPlay(): void {
    // A lifecycle interruption must discard the tap before any synchronous mount reply.
    this.pendingPlay = null;
    this.isDragging = false;
    this.dragOffsetPx = 0;
  }

  async endDrag(
    offsetPx: number,
    velocityPxPerSec: number,
    viewportHeight: number,
  ): Promise<boolean> {
    if (this.destroyed || this.mode === "play" || !this.isDragging) {
      this.cancelDrag();
      return false;
    }
    const safeHeight = Math.max(1, viewportHeight);
    const shouldAdvance =
      offsetPx < -safeHeight * SNAP_DISTANCE_RATIO ||
      velocityPxPerSec < -SNAP_VELOCITY_PX_PER_SEC;
    const shouldRetreat =
      offsetPx > safeHeight * SNAP_DISTANCE_RATIO ||
      velocityPxPerSec > SNAP_VELOCITY_PX_PER_SEC;

    this.isDragging = false;
    this.dragOffsetPx = 0;

    if (
      shouldAdvance &&
      (this.currentIndex < this.cards.length - 1 ||
        this.hasMore ||
        (this.cards.length > 0 && this.canRecycle))
    ) {
      return this.swipeNext("gesture");
    }
    if (shouldRetreat && this.currentIndex > 0) {
      return this.swipePrev("gesture");
    }
    this.startPendingPlay();
    this.emit();
    return false;
  }

  async swipeNext(source: PlaySwipeSource = "gesture"): Promise<boolean> {
    if (this.destroyed) return false;
    if (this.mode === "play" && source !== "external_rail" && source !== "programmatic") {
      return false;
    }
    if (this.nextPageStatus === "loading" || this.status !== "ready") return false;
    this.cancelRemix();
    this.clearDwell();
    this.cancelPendingPlay();
    const startProfileEpoch = this.profileEpoch;
    const startNavEpoch = this.navigationEpoch;
    const startMode = this.mode;
    const startProject = this.cards[this.currentIndex]?.projectIdentity ?? null;
    const isStaleAdvance = () =>
      this.destroyed ||
      this.profileEpoch !== startProfileEpoch ||
      this.navigationEpoch !== startNavEpoch ||
      this.cards[this.currentIndex]?.projectIdentity !== startProject ||
      (startMode !== "play" && this.mode === "play");

    if (this.currentIndex >= this.cards.length - 1) {
      const deadline = this.clock.now() + FEED_TIMEOUT_MS;
      if (this.mode === "play") this.exitPlay();
      this.nextPageStatus = "loading";
      this.emit();
      if (this.pendingNextPagePromise) {
        await this.pendingNextPagePromise;
      } else if (this.hasMore && !this.loadingNextPage) {
        await this.fetchNextPage();
      }
      if (isStaleAdvance() || this.nextPageStatus !== "loading") return false;
      if (this.currentIndex >= this.cards.length - 1) {
        if (!this.hasMore && !this.loadingNextPage && this.canRecycle && this.cards.length > 0) {
          return this.fetchRecycledPass(source, {
            deadline,
            startProfileEpoch,
            startNavEpoch,
            startMode,
            startProject,
          });
        }
        this.nextPageStatus = "idle";
        this.emit();
        return false;
      }
    }
    if (isStaleAdvance()) return false;
    return this.goToIndex(this.currentIndex + 1, source);
  }

  async swipePrev(source: PlaySwipeSource = "gesture"): Promise<boolean> {
    if (this.currentIndex <= 0) return false;
    return this.goToIndex(this.currentIndex - 1, source);
  }

  async goToIndex(targetIndex: number, source: PlaySwipeSource = "gesture"): Promise<boolean> {
    if (this.destroyed) return false;
    if (targetIndex < 0 || targetIndex >= this.cards.length) return false;

    // Browse-vs-Play zero-conflict ownership guard:
    // While actively playing, feed gesture/wheel/keyboard scroll is strictly locked!
    // Only explicit external rail controls (e.g., Next Game button) or programmatic calls switch cards.
    if (this.mode === "play" && source !== "external_rail" && source !== "programmatic") {
      return false;
    }
    if (targetIndex === this.currentIndex && this.activeMountHandle !== null) {
      return false;
    }

    if (targetIndex < this.currentIndex) this.abortPagination();
    this.nextPageStatus = "idle";
    this.anonymousPoster = false;
    this.cancelScheduledBoot();
    this.navigationEpoch += 1;
    this.swipeDirection = targetIndex >= this.currentIndex ? 1 : -1;
    this.isDragging = false;
    this.dragOffsetPx = 0;
    const changedRelease = this.cards[targetIndex]?.releaseId !== this.cards[this.currentIndex]?.releaseId;
    this.currentIndex = targetIndex;

    // User manually navigated forward/backward after recovery: re-allow conservative prefetch.
    if (this.networkHealth.recentlyRecovered && source !== "programmatic") {
      this.networkHealth = { ...this.networkHealth, recentlyRecovered: false };
    }

    await this.activateCardAt(targetIndex, "swipe_commit", {
      userRequested: changedRelease && source !== "programmatic",
    });
    return true;
  }

  private cancelPendingPlay(): void {
    if (!this.pendingPlay) return;
    this.pendingPlay = null;
    this.emit();
  }

  private startPendingPlay(): void {
    const pending = this.pendingPlay;
    if (pending && pending.card === this.cards[this.currentIndex] &&
        pending.navigation === this.navigationEpoch && this.iframeRevealed && !this.isDragging) {
      this.enterPlay(pending.mode);
    }
  }

  enterPlay(requestedMode: "title" | "instant" = "title"): boolean {
    if (this.destroyed) return false;
    const card = this.cards[this.currentIndex];
    if (!card || card.kind === "ugc_poster_click" || this.networkHealth.hidden || !this.windowFocused ||
        this.status !== "ready" || this.activeError || this.mode === "play") return false;
    this.anonymousPoster = false;
    this.silentWarm = false;
    this.clearDwell();
    if (this.loadingNextPage || this.nextPageStatus !== "idle") this.keepCurrent();
    if (this.phase === "idle" && !this.activeIdentity && !this.settleNow && !this.pendingPlay) {
      void this.activateCardAt(this.currentIndex, "boot", { userRequested: true, playOnReady: true });
      return true;
    }
    if (!this.iframeRevealed || this.isDragging) {
      this.pendingPlay ??= { card, navigation: this.navigationEpoch, mode: requestedMode };
      this.settleNow?.();
      this.refreshPrefetchWindow();
      this.emit();
      return true;
    }
    if (!this.activeMountHandle) return false;
    this.pendingPlay = null;
    this.navigationEpoch += 1;
    this.telemetry.markFirstInput(card);
    this.persistCheckpoint();
    this.mode = "play";
    this.isDragging = false;
    this.dragOffsetPx = 0;

    // Stop all competing speculative network fetches immediately when entering Play mode.
    this.refreshPrefetchWindow();

    // A title may need a click inside the game before it can send STARTED.
    this.activeMountHandle.setRevealState(this.iframeRevealed, true);

    const manifest = this.prefetch.getManifest(card.releaseId);
    const verifiedInstant = manifest?.splash.startCondition === "verified_instant";
    const startMode: "title" | "instant" =
      requestedMode === "instant" && verifiedInstant ? "instant" : "title";

    this.sendToActiveMount("START", { mode: startMode });
    this.emit();
    return true;
  }

  pausePlay(): void {
    if (this.destroyed) return;
    if (this.phase === "playing" || this.mode === "play") {
      this.telemetry.pauseActivePlay();
      this.phase = "paused";
      this.mode = "browse";
      this.setMountMuted(true);
      this.sendToActiveMount("PAUSE", {});
      this.activeMountHandle?.setRevealState(this.iframeRevealed, false);
      this.refreshPrefetchWindow();
      this.persistCheckpoint();
      void this.flushTelemetry();
      this.emit();
    }
  }

  exitPlay(): void {
    if (this.destroyed) return;
    this.abortPagination();
    if (this.pendingPlay) return this.cancelOpening();
    this.telemetry.stopActivePlay();
    this.mode = "browse";
    if (this.phase === "playing") {
      this.phase = "paused";
    }
    this.setMountMuted(true);
    this.sendToActiveMount("PAUSE", {});
    this.activeMountHandle?.setRevealState(this.iframeRevealed, false);
    this.refreshPrefetchWindow();
    this.persistCheckpoint();
    void this.flushTelemetry();
    this.emit();
  }

  resumePlay(): boolean {
    if (this.destroyed || this.networkHealth.hidden || !this.windowFocused) return false;
    const card = this.cards[this.currentIndex];
    if (!card || !this.activeMountHandle || !this.activeSession) return false;
    if (this.phase !== "paused" && this.phase !== "revealed") return false;
    if (this.nextPageStatus !== "idle") this.keepCurrent();
    if (this.phase === "revealed") return this.enterPlay();

    this.navigationEpoch += 1;
    this.telemetry.markFirstInput(card);
    this.mode = "play";
    this.refreshPrefetchWindow();

    this.sendToActiveMount("RESUME", {});
    this.emit();
    return true;
  }

  async requestReplay(): Promise<boolean> {
    if (this.destroyed || !this.iframeRevealed || this.nextPageStatus === "loading" ||
        this.networkHealth.hidden || !this.windowFocused) return false;
    this.anonymousPoster = this.silentWarm = false;
    const card = this.cards[this.currentIndex];
    if (!card || card.kind === "ugc_poster_click") return false;

    this.navigationEpoch += 1;
    this.telemetry.markFirstInput(card);
    const replayMode = this.declarations?.replay.mode ?? "cold_restart";

    if (replayMode === "native" && this.activeMountHandle && this.activeSession) {
      const roundId = createPlayId("round");
      this.mode = "play";
      this.refreshPrefetchWindow();
      this.sendToActiveMount("REQUEST_REPLAY", { roundId });
      this.emit();
      return true;
    }

    // Cold restart on the exact same releaseId with fresh generation.
    this.pendingColdReplay = true;
    await this.activateCardAt(this.currentIndex, "user_exit", { playOnReady: true });
    return true;
  }

  async retryCurrentCard(): Promise<void> {
    if (this.destroyed) return;
    const card = this.cards[this.currentIndex];
    if (!card) return;
    if (this.ticketRefresh || this.activeError?.recoverable === false) return;
    this.activeError = null;
    await this.activateCardAt(this.currentIndex, "user_exit", { userRequested: true, playOnReady: this.pendingPlay !== null });
  }

  toggleMute(): void {
    this.setAudioPreferredUnmuted(!this.audioPreferredUnmuted);
  }

  setAudioPreferredUnmuted(unmuted: boolean): void {
    if (this.destroyed) return;
    this.audioPreferredUnmuted = unmuted;
    saveAudioPreference(this.options.storage, unmuted);

    this.setMountMuted(!unmuted);
    this.persistCheckpoint();
    this.emit();
  }

  requestAudioUnlock(): void {
    if (!this.canUnmuteActiveMount()) return;
    // Keep the retry on the trusted tap's call stack, even if sound was already preferred.
    this.setAudioPreferredUnmuted(true);
  }

  private canUnmuteActiveMount(): boolean {
    return !this.destroyed && !!this.activeMountHandle && !this.activeMountHandle.closed &&
      !!this.activeSession && this.iframeRevealed && this.cardVisibleRatio > 0 &&
      this.windowFocused && !this.networkHealth.hidden && !this.silentWarm &&
      this.mode === "play" && this.phase === "playing";
  }

  private setMountMuted(muted: boolean): void {
    if (!muted && !this.canUnmuteActiveMount()) return;
    this.muteEnforced = muted;
    if (muted) {
      this.audioState = "muted";
      this.showAudioUnlockPill = false;
    }
    this.sendToActiveMount("SET_MUTED", { muted });
  }

  async toggleLike(): Promise<void> {
    if (this.destroyed) return;
    const card = this.cards[this.currentIndex];
    if (!card) return;

    const prev = this.engagementByRelease.get(card.releaseId) ?? { liked: false };
    const nextLiked = !prev.liked;
    const optimisticCount =
      prev.likeCount !== undefined
        ? Math.max(0, prev.likeCount + (nextLiked ? 1 : -1))
        : undefined;
    this.engagementByRelease.set(card.releaseId, {
      liked: nextLiked,
      ...(optimisticCount !== undefined ? { likeCount: optimisticCount } : {}),
    });
    this.emit();

    if (!this.options.client.toggleLike) return;
    const controller = new AbortController();
    try {
      const confirmed = await this.options.client.toggleLike(
        card.releaseId,
        nextLiked,
        controller.signal,
      );
      if (this.destroyed) return;
      this.engagementByRelease.set(card.releaseId, {
        liked: confirmed.liked,
        likeCount: confirmed.likeCount,
      });
      this.emit();
    } catch {
      if (this.destroyed) return;
      this.engagementByRelease.set(card.releaseId, prev);
      this.emit();
    }
  }

  async shareCurrent(): Promise<string | null> {
    if (this.destroyed) return null;
    const card = this.cards[this.currentIndex];
    if (!card || card.kind === "ugc_poster_click") return null;
    const attempt = ++this.shareAttempt;
    const current = () => !this.destroyed && attempt === this.shareAttempt && card === this.cards[this.currentIndex];
    if (this.shareFeedback) {
      this.shareFeedback = null;
      this.emit();
    }
    const url = buildPortalPlayUrl(card.releaseId, this.origins);
    if (this.options.onShare) {
      try {
        await this.options.onShare({ releaseId: card.releaseId, title: card.title, url });
        // The system sheet owns confirmation. It cannot tell us whether a recipient got the link.
        return url;
      } catch (error) {
        if (!current() || (error as { name?: string } | null)?.name === "AbortError") return null;
      }
    }
    try {
      if (!this.options.onCopyLink) throw new Error("No copy handler");
      await this.options.onCopyLink(url);
      if (current()) this.setShareFeedback(card, "Link copied");
      return url;
    } catch {
      if (current()) this.setShareFeedback(card, "Unable to share");
      return null;
    }
  }

  private cancelRemix(): void {
    this.remixAttempt?.endWait();
    this.remixAttempt = null;
  }

  async triggerRemix(): Promise<PlayRemixIntent | null> {
    if (this.destroyed || this.isDragging) return null;
    const card = this.cards[this.currentIndex];
    if (!card || !card.remix.allowed) return null;
    const previous = this.remixAttempt;
    if (previous?.navigation === this.navigationEpoch && this.clock.now() < previous.retryAtMs) return null;

    this.abortPagination();
    this.clearDwell();
    if (this.pendingPlay || this.silentWarm) this.cancelOpening();

    // cancelOpening can advance the epoch. Claim this visit before any synchronous mount replies.
    let endWait!: () => void;
    const waitEnded = new Promise<void>((resolve) => { endWait = resolve; });
    const attempt = { navigation: this.navigationEpoch, endWait, retryAtMs: Infinity };
    this.remixAttempt = attempt;
    const current = () => !this.destroyed && this.remixAttempt === attempt &&
      this.navigationEpoch === attempt.navigation && this.cards[this.currentIndex] === card;

    // Pause current run cleanly and revoke input/audio before navigating to /create.
    this.telemetry.stopActivePlay();
    if (this.activeMountHandle && this.activeSession) {
      this.setMountMuted(true);
      if (!current()) return null;
      this.sendToActiveMount("PAUSE", {});
      if (!current()) return null;
      this.activeMountHandle.setRevealState(this.iframeRevealed, false);
    }
    if (this.phase === "playing") {
      this.phase = "paused";
    }
    this.mode = "browse";

    const returnAnchor: PlayRemixReturnAnchor = {
      releaseId: card.releaseId,
      projectIdentity: card.projectIdentity,
      cursor: this.lastRequestCursor ?? this.nextCursor,
      batchId: this.batchId,
      index: this.currentIndex,
      returnUrl: this.portalPath,
      savedAtMs: this.clock.now(),
    };
    this.persistCheckpoint();
    // End only the wait. Keep the POST alive across navigation, including after a timeout.
    const timer = this.clock.setTimeout(endWait, REMIX_FLUSH_GRACE_MS);
    try {
      await Promise.race([this.flushTelemetry(true), waitEnded]);
    } catch {
      // Observation failures must never prevent navigation.
    } finally {
      this.clock.clearTimeout(timer);
    }
    if (!current()) return null;

    const targetUrl = `${WEB_STUDIO_ROUTES.create}?remix=${encodeURIComponent(card.releaseId)}`;
    const intent: PlayRemixIntent = {
      releaseId: card.releaseId,
      targetUrl,
      editableSnapshot: card.remix.editableSnapshot,
      ...(card.remix.sourceReleaseId !== undefined
        ? { sourceReleaseId: card.remix.sourceReleaseId }
        : {}),
      returnAnchor,
    };
    // Suppress a second tap even after a fast POST, but allow retry if the browser stays on /play.
    attempt.retryAtMs = this.clock.now() + REMIX_DOUBLE_TAP_MS;
    saveRemixReturnAnchor(this.options.storage, returnAnchor);
    this.lastRemixIntent = intent;
    this.options.onNavigateRemix?.(intent);
    this.emit();
    return intent;
  }

  updateCardVisibility(visibleRatio: number): void {
    this.cardVisibleRatio = Math.max(0, Math.min(1, visibleRatio));
    const card = this.cards[this.currentIndex];
    if (card) {
      this.telemetry.updateVisibility(card.candidateId, this.cardVisibleRatio);
    }
  }

  recordPlayerActivity(): void {
    this.telemetry.recordActivity();
  }

  async updateDeviceProfile(profile: PlayDeviceProfile): Promise<void> {
    if (this.destroyed || this.deviceProfile === profile) return;
    const epoch = ++this.profileEpoch;
    const anonymous = this.anonymousPoster;
    this.navigationEpoch += 1;
    this.generation += 1;
    this.initialPage = undefined;
    this.clearBootTimer();
    this.abortPagination();
    this.cancelScheduledBoot();
    this.prefetch.destroy();
    this.telemetry.stopActivePlay();
    this.telemetry.sealPendingBatches(this.batchId);
    void this.flushTelemetry(true);
    this.telemetry.destroy();
    this.forceFinishPendingTeardown?.("swipe_commit");
    const teardown = this.teardownActiveMount("swipe_commit");
    this.activeMountAbort?.abort();
    this.activeMountAbort = null;
    this.deviceProfile = profile;
    this.cards = [];
    this.batchIdByCandidate.clear();
    this.currentIndex = this.dragOffsetPx = this.catalogRevision = 0;
    this.batchId = this.nextCursor = this.lastRequestCursor = null;
    this.mode = "browse";
    this.phase = "idle";
    this.status = "loading";
    this.audioState = "muted";
    this.muteEnforced = this.hasMore = this.canRecycle = true;
    this.includeSeen = false;
    this.recycleAfterProject = null;
    this.pendingNextPagePromise = null;
    this.loadingNextPage = this.iframeRevealed = this.isDragging = this.showAudioUnlockPill = false;
    this.firstFrameReceived = this.inputReadyReceived = this.pendingColdReplay = false;
    this.activeRoundId = this.activeError = this.declarations = null;
    this.retryCountsByRelease.clear();
    this.prefetch = this.makePrefetch();
    this.telemetry = this.makeTelemetry();
    this.telemetry.setForegroundState(this.windowFocused && !this.networkHealth.hidden);
    this.emit();
    await teardown;
    if (!this.destroyed && this.profileEpoch === epoch) await this.start({ anonymous });
  }

  updateNetworkHealth(patch: Partial<PlayNetworkHealth>): void {
    this.networkHealth = {
      ...this.networkHealth,
      ...patch,
    };
    if (this.silentWarm && !this.canWarmPoster()) this.cancelOpening();
    this.refreshPrefetchWindow();
    this.emit();
  }

  handleVisibilityChange(hidden: boolean): void {
    if (this.destroyed) return;
    this.networkHealth = {
      ...this.networkHealth,
      hidden,
    };
    if (hidden) {
      this.abortDragAndPendingPlay();
      this.cancelRemix();
      this.clearDwell();
      if (this.silentWarm) this.cancelOpening();
      this.telemetry.setForegroundState(false);
      this.setMountMuted(true);
      this.sendToActiveMount("PAUSE", {});
      if (this.phase === "playing") {
        this.phase = "paused";
      }
      this.mode = "browse";
      this.activeMountHandle?.setRevealState(this.iframeRevealed, false);
      this.prefetch.abortAll();
      this.persistCheckpoint();
      void this.flushTelemetry(true);
    } else {
      this.telemetry.setForegroundState(this.windowFocused);
      this.refreshPrefetchWindow();
    }
    this.emit();
  }

  handleWindowBlur(): void {
    if (this.destroyed) return;
    this.abortDragAndPendingPlay();
    this.clearDwell();
    if (this.silentWarm) this.cancelOpening();
    this.windowFocused = false;
    this.telemetry.setForegroundState(false);
    // Release input before even the mute command can synchronously publish state.
    this.mode = "browse";
    if (this.phase === "playing") {
      this.phase = "paused";
    }
    this.activeMountHandle?.setRevealState(this.iframeRevealed, false);
    this.setMountMuted(true);
    this.sendToActiveMount("PAUSE", {});
    this.emit();
  }

  handleWindowFocus(): void {
    if (this.destroyed) return;
    this.windowFocused = true;
    this.telemetry.setForegroundState(!this.networkHealth.hidden);
    this.refreshPrefetchWindow();
    this.emit();
  }

  private watchSandboxFocus(handle: PlayMountHandle, signal: AbortSignal): void {
    const win = globalThis.document?.defaultView;
    if (!win) return;
    // When focus enters a cross-origin game, Chromium sends the next OS blur
    // only to that game. Check focus only while this mount owns it.
    let timer: unknown = null;
    const stop = () => {
      if (timer !== null) this.clock.clearInterval(timer);
      timer = null;
    };
    win.addEventListener("blur", () => {
      if (timer !== null || this.mode !== "play") return;
      timer = this.clock.setInterval(() => {
        if (this.activeMountHandle !== handle || this.mode !== "play") return stop();
        const focused = sandboxWindowFocused(handle);
        if (focused) return;
        stop();
        if (focused === false) this.handleWindowBlur();
      }, SANDBOX_FOCUS_CHECK_MS);
    }, { signal });
    signal.addEventListener("abort", stop, { once: true });
  }

  handlePageHide(): void {
    if (this.destroyed) return;
    this.abortDragAndPendingPlay();
    this.cancelRemix();
    this.clearDwell();
    this.abortPagination();
    if (this.silentWarm) this.cancelOpening();
    this.networkHealth = { ...this.networkHealth, hidden: true };
    this.telemetry.setForegroundState(false);
    this.setMountMuted(true);
    this.sendToActiveMount("PAUSE", {});
    if (this.phase === "playing") {
      this.phase = "paused";
    }
    this.mode = "browse";
    this.prefetch.abortAll();
    this.persistCheckpoint();
    void this.flushTelemetry(true);
    this.emit();
  }

  handlePointerCancel(): void {
    if (this.destroyed) return;
    if (this.isDragging) {
      this.cancelDrag();
      return;
    }
    if (this.phase === "playing") {
      this.pausePlay();
    }
  }

  async flushTelemetry(keepalive = false): Promise<boolean> {
    return this.telemetry.flush(this.batchId, { keepalive });
  }

  private beginFeedRequest(deadline = this.clock.now() + FEED_TIMEOUT_MS) {
    this.feedFetchAbort.abort();
    this.feedFetchAbort = new AbortController();
    return { signal: this.feedFetchAbort.signal, deadline };
  }

  private abortPagination(): void {
    this.feedFetchAbort.abort();
    this.loadingNextPage = false;
    this.pendingNextPagePromise = null;
    this.nextPageStatus = "idle";
  }

  keepCurrent(): void {
    if (this.nextPageStatus === "loading") this.navigationEpoch++;
    this.abortPagination();
    this.emit();
  }

  async fetchNextPage(): Promise<boolean> {
    if (this.destroyed || !this.hasMore) return false;
    if (this.pendingNextPagePromise) return this.pendingNextPagePromise;
    const promise = this.runFetchNextPage();
    this.pendingNextPagePromise = promise;
    try {
      return await promise;
    } finally {
      if (this.pendingNextPagePromise === promise) {
        this.pendingNextPagePromise = null;
      }
    }
  }

  private async runFetchNextPage(): Promise<boolean> {
    if (this.destroyed || this.loadingNextPage || !this.hasMore) return false;
    const epoch = this.profileEpoch;
    const request = this.beginFeedRequest();
    this.loadingNextPage = true;
    this.emit();
    try {
      let totalAdded = 0;
      let hops = 0;
      const seenCursors = new Set<string>();
      while (this.hasMore && totalAdded === 0 && hops <= MAX_EMPTY_FEED_CURSOR_HOPS) {
        const cursorBefore = this.nextCursor;
        if (cursorBefore && seenCursors.has(cursorBefore)) {
          this.nextCursor = null;
          this.hasMore = false;
          break;
        }
        if (cursorBefore) seenCursors.add(cursorBefore);
        hops += 1;
        const resolved = await fetchNonEmptyFeedPage({
          fetchPage: (cursor, includeSeen, afterProject) =>
            this.fetchFeedPage(request, cursor, undefined, includeSeen, afterProject),
          startCursor: cursorBefore,
          includeSeen: this.includeSeen,
          afterProject: this.includeSeen ? this.recycleAfterProject : null,
          allowRecycleFallback: false,
          expectedBatchId: this.batchId,
          onCursorReset: () => clearRecoveryCheckpoint(this.checkpoints),
        });
        if (this.destroyed || epoch !== this.profileEpoch || request.signal.aborted) return false;
        this.lastRequestCursor = resolved.lastRequestCursor;
        if (resolved.restartedFromFresh && resolved.page.batchId !== this.batchId) {
          this.telemetry.sealPendingBatches(this.batchId);
          void this.flushTelemetry();
        }
        totalAdded += this.ingestFeedPage(resolved.page, false);
        if (resolved.page.nextCursor === null) break;
      }
      if (totalAdded === 0 && this.hasMore && hops > MAX_EMPTY_FEED_CURSOR_HOPS) {
        this.nextCursor = null;
        this.hasMore = false;
      }
      if (this.includeSeen && !this.hasMore && this.cards.length <= 1) {
        this.canRecycle = false;
      }
      this.loadingNextPage = false;
      this.refreshPrefetchWindow();
      this.emit();
      return totalAdded > 0;
    } catch {
      if (epoch !== this.profileEpoch || this.destroyed || request.signal.aborted) return false;
      if (this.nextPageStatus === "loading") this.nextPageStatus = "error";
      this.loadingNextPage = false;
      this.emit();
      return false;
    }
  }

  async refreshFeed(): Promise<boolean> {
    if (this.destroyed) return false;
    const previousProject = this.cards[this.currentIndex]?.projectIdentity;
    this.navigationEpoch += 1;
    this.generation++;
    this.clearBootTimer();
    this.abortPagination();
    this.cancelScheduledBoot();
    this.prefetch.abortAll();
    this.telemetry.leaveCard();
    this.telemetry.sealPendingBatches(this.batchId);
    this.telemetry.resetForFeedPass();
    void this.flushTelemetry();
    clearRecoveryCheckpoint(this.checkpoints);
    this.forceFinishPendingTeardown?.("swipe_commit");
    await this.teardownActiveMount("swipe_commit");
    if (this.destroyed) return false;
    this.nextCursor = null;
    this.lastRequestCursor = null;
    this.hasMore = true;
    this.includeSeen = false;
    this.recycleAfterProject = null;
    this.canRecycle = true;
    this.loadingNextPage = false;
    this.pendingNextPagePromise = null;
    this.cards = [];
    this.batchIdByCandidate.clear();
    this.currentIndex = 0;
    this.mode = "browse";
    this.phase = "idle";
    this.activeError = null;
    return this.start({
      resumeFromStorage: false,
      userRefresh: true,
      anonymous: this.anonymousPoster,
      ...(previousProject ? { afterProject: previousProject } : {}),
    });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.cancelRemix();
    this.options.storage?.removeItem(this.pendingKey);
    this.destroyed = true;
    this.generation += 1;
    this.clearBootTimer();
    if (this.shareFeedbackTimer !== null) {
      this.clock.clearTimeout(this.shareFeedbackTimer);
      this.shareFeedbackTimer = null;
    }
    this.abortPagination();
    this.cancelScheduledBoot();
    this.activeMountAbort?.abort();
    this.activeMountAbort = null;
    this.forceFinishPendingTeardown?.("destroy");
    if (this.activeMountHandle) {
      this.hardDisposeActiveHandle("destroy");
    }
    this.prefetch.destroy();
    void this.flushTelemetry(true);
    this.telemetry.destroy();
    this.listeners.clear();
  }

  private async activateCardAt(
    targetIndex: number,
    cause: PlayTerminationCause,
    options: { readonly restoredGeneration?: number; readonly userRequested?: boolean; readonly playOnReady?: boolean } = {},
  ): Promise<void> {
    const card = this.cards[targetIndex];
    if (!card || this.destroyed) return;

    // 1. Immediately bump generation, revoke input & audio, abort in-flight work, flush prior telemetry.
    this.generation =
      options.restoredGeneration !== undefined
        ? Math.max(this.generation + 1, options.restoredGeneration)
        : this.generation + 1;
    const myGeneration = this.generation;
    const boot = () => this.bootCard(card, myGeneration, !!options.userRequested);
    this.settleNow?.();
    this.phase = "idle";

    this.mode = "browse";
    this.muteEnforced = true;
    this.audioState = "muted";
    this.showAudioUnlockPill = false;
    this.declarations = null;
    this.activeRoundId = null;
    this.firstFrameReceived = false;
    this.inputReadyReceived = false;
    this.iframeRevealed = false;
    this.activeError = null;
    if (options.userRequested) {
      // A replay requested on the previous card must not start the newly selected game.
      this.pendingColdReplay = false;
    }
    this.clearBootTimer();

    this.telemetry.leaveCard();
    void this.flushTelemetry();

    if (!this.activeMountHandle && this.activeMountAbort) {
      this.activeMountAbort.abort();
      this.activeMountAbort = null;
    }

    // 2. If a prior teardown is still in its grace window, force-finish it immediately
    //    so rapid swipes never accumulate pending teardowns or overlap live documents.
    this.forceFinishPendingTeardown?.("swipe_commit");
    const teardown = this.teardownActiveMount(cause);
    this.pendingPlay = options.playOnReady ? { card, navigation: this.navigationEpoch, mode: "title" } : null;
    this.options.storage?.removeItem(this.pendingKey);
    this.prefetch.abortAll();

    // Publish the new poster immediately. Only the next live document waits
    // for both disposal and the end of a burst of navigation.
    if (cause === "swipe_commit" && card.kind !== "ugc_poster_click") {
      const settled = new Promise<void>(resolve => {
        const timer = this.clock.setTimeout(() => this.settleNow?.(), SETTLE_MS);
        this.settleNow = () => {
          this.clock.clearTimeout(timer);
          this.settleNow = null;
          resolve();
        };
      });
      this.emit();
      void Promise.all([teardown, settled]).then(() => boot());
      return;
    }
    this.emit();
    await teardown;
    return boot();
  }

  private async bootCard(card: PlayFeedCard, myGeneration: number, userRequested: boolean) {
    if (this.destroyed || this.generation !== myGeneration || this.cards[this.currentIndex] !== card) return;
    if (this.activeMountAbort) {
      this.activeMountAbort.abort();
      this.activeMountAbort = null;
    }

    // Double-check strict single-active mount invariant before spawning the new mount.
    if (this.activeMountHandle || this.liveMountCount > 0) {
      this.hardDisposeActiveHandle("swipe_commit");
    }

    this.options.storage?.removeItem(this.pendingKey);
    if (card.kind === "ugc_poster_click") {
      this.phase = "idle";
      this.pendingColdReplay = false;
      this.prefetch.abortAll();
      this.persistCheckpoint();
      this.maybeTriggerNextPageFetch();
      this.emit();
      return;
    }
    // Fence automatic restarts and exhausted retries. A user choosing another game or
    // refreshing the feed can try one mount. Only a fully revealed game clears the guard.
    const paused = this.interrupted || this.consecutiveFailures >= 3;
    this.interrupted = false;
    if (paused && !userRequested && !this.pendingPlay) {
      this.phase = "error";
      this.activeError = {code: "BOOT_INTERRUPTED", message: "Game launch paused.", cause: "load_timeout",
        retryCount: this.consecutiveFailures, recoverable: this.consecutiveFailures < 3};
      this.prefetch.abortAll();
      this.emit();
      return;
    }
    this.options.storage?.setItem(this.pendingKey, card.releaseId);
    const identity: PlayReleaseMountIdentity = {
      releaseId: card.releaseId,
      artifactDigest: card.artifactDigest,
      mountId: createPlayId("mount"),
      generation: myGeneration,
    };
    const challenge = createPlayChallenge();
    const config = createPlayMountConfig(identity, challenge);
    const session = new PlayEnvelopeSession(identity, challenge);

    this.activeIdentity = identity;
    this.activeSession = session;
    this.phase = "booting";

    const mountAbort = new AbortController();
    this.activeMountAbort = mountAbort;

    this.telemetry.focusCard(card, this.cardVisibleRatio);
    this.persistCheckpoint();
    this.refreshPrefetchWindow();
    this.maybeTriggerNextPageFetch();
    this.startBootTimer(identity, this.bootTimeoutMs);
    this.emit();

    const framing = computeCardFraming(this.prefetch.getManifest(card.releaseId));
    const cardBatchId = this.batchIdByCandidate.get(card.candidateId) ?? this.batchId!;
    const mountUrl = `${WEB_STUDIO_ROUTES.mountPrefix}${card.releaseId}?${presentationQuery(card, cardBatchId)}`;
    const sandboxOrigin = buildSandboxOrigin(card.releaseId, this.origins);

    let handle: PlayMountHandle;
    try {
      handle = await this.options.mountFactory.createMount({
        card,
        identity,
        config,
        mountUrl,
        sandboxOrigin,
        signal: mountAbort.signal,
        framing,
      });
    } catch {
      if (this.destroyed || !matchesMountIdentity(this.activeIdentity, identity)) {
        return;
      }
      this.enterCardError("MOUNT_CREATE_FAILED", "Unable to launch this game.", true, "resource_error");
      return;
    }

    // Stale mount rejection: if generation moved while createMount was awaiting, destroy immediately!
    if (
      this.destroyed ||
      this.generation !== myGeneration ||
      !matchesMountIdentity(this.activeIdentity, identity)
    ) {
      this.rejectedStaleCallbacks += 1;
      handle.hardDestroy("swipe_commit");
      return;
    }

    this.activeMountHandle = handle;
    this.watchSandboxFocus(handle, mountAbort.signal);
    this.liveMountCount += 1;
    this.maxObservedLiveMounts = Math.max(this.maxObservedLiveMounts, this.liveMountCount);
    this.phase = "handshaking";

    this.activeMountUnbindMessage = handle.onMessage((raw) => {
      this.handleMountMessage(identity, raw);
    });
    this.activeMountUnbindError = handle.onTransportError((err) => {
      if (this.destroyed || !matchesMountIdentity(this.activeIdentity, identity)) {
        this.rejectedStaleCallbacks += 1;
        return;
      }
      if (err.code === "MOUNT_UNAVAILABLE") {
        void this.refreshTicket(card);
        return;
      }
      this.handleTransportFault(identity, err.code, err.recoverable, err.cause);
    });

    this.emit();
  }

  private async refreshTicket(card: PlayFeedCard) {
    const pending = this.pendingPlay;
    this.clearBootTimer();
    this.hardDisposeActiveHandle("resource_error");
    this.options.storage?.removeItem(this.pendingKey);
    const unavailable = () => this.enterCardError("MOUNT_UNAVAILABLE", "Game unavailable.", false, "resource_error");
    if (this.refreshedCards.has(card)) return unavailable();
    this.refreshedCards.add(card);
    const request = new AbortController();
    this.ticketRefresh = request;
    this.pendingPlay = pending;
    this.phase = "booting";
    this.emit();
    try {
      const page = PlayFeedPageSchema.parse(await boundedFeedRequest(this.options.client, {
        profile: this.deviceProfile, cursor: null, refreshReleaseId: card.releaseId,
        includeSeen: true, signal: request.signal,
      }, this.clock, this.clock.now() + FEED_TIMEOUT_MS));
      if (request.signal.aborted || this.cards[this.currentIndex] !== card) return;
      const fresh = page.cards.find(item => item.kind !== "ugc_poster_click" &&
        item.releaseId === card.releaseId && item.projectIdentity === card.projectIdentity &&
        item.artifactDigest === card.artifactDigest && item.deviceProfile === card.deviceProfile &&
        item.ticket !== card.ticket);
      if (!fresh) return unavailable();
      // Transfer only a still-live intent to the same verified release. Keep
      // observations bound to the new signed presentation and its own batch.
      this.refreshedCards.add(fresh);
      this.cards[this.currentIndex] = fresh;
      this.batchIdByCandidate.set(fresh.candidateId, page.batchId);
      this.telemetry.registerQueuedCards([fresh], page.batchId);
      this.ticketRefresh = null;
      await this.activateCardAt(this.currentIndex, "boot", {
        playOnReady: !!this.pendingPlay, userRequested: !!this.pendingPlay,
      });
    } catch {
      if (!request.signal.aborted) unavailable();
    } finally {
      if (this.ticketRefresh === request) this.ticketRefresh = null;
    }
  }

  private async teardownActiveMount(cause: PlayTerminationCause): Promise<void> {
    this.cancelRemix();
    this.pendingPlay = null;
    if (this.pendingTeardownPromise) return this.pendingTeardownPromise;
    const handle = this.activeMountHandle;
    const session = this.activeSession;
    const identity = this.activeIdentity;

    // Immediately detach active identity/session so no late callback can affect UI state.
    this.activeMountHandle = null;
    this.activeSession = null;
    this.pendingLifecycle = null;
    this.pendingMuteId = this.pendingUnmuteId = null;
    this.activeIdentity = null;
    if (this.activeMountUnbindMessage) {
      this.activeMountUnbindMessage();
      this.activeMountUnbindMessage = null;
    }
    if (this.activeMountUnbindError) {
      this.activeMountUnbindError();
      this.activeMountUnbindError = null;
    }

    if (!handle || !session || !identity) {
      return;
    }

    this.phase = "tearing_down";
    handle.setRevealState(false, false);

    if (!session.isHandshakeCompleted) {
      handle.hardDestroy(cause);
      this.liveMountCount = Math.max(0, this.liveMountCount - 1);
      this.phase = "idle";
      return;
    }

    const teardownPromise = new Promise<void>((resolve) => {
      let settled = false;
      let timer: unknown = null;
      let unbindTempMessage: (() => void) | null = null;

      const finish = (destroyCause: PlayTerminationCause, forced: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          this.clock.clearTimeout(timer);
          timer = null;
        }
        if (unbindTempMessage) {
          unbindTempMessage();
          unbindTempMessage = null;
        }
        if (forced) {
          this.forcedTeardowns += 1;
        }
        if (destroyCause === "rogue_audio") {
          this.rogueAudioTeardowns += 1;
        }
        handle.hardDestroy(destroyCause);
        this.liveMountCount = Math.max(0, this.liveMountCount - 1);
        this.forceFinishPendingTeardown = null;
        this.pendingTeardownPromise = null;
        resolve();
      };

      this.forceFinishPendingTeardown = (overrideCause: PlayTerminationCause) => {
        finish(overrideCause, true);
      };

      // Attach teardown response listener BEFORE sending mute/pause/teardown so fast or
      // synchronous DISPOSED / rogue AUDIO_STATE responses are never missed.
      unbindTempMessage = handle.onMessage((raw) => {
        const envelope = session.acceptInbound(raw);
        if (!envelope) return;
        if (envelope.type === "DISPOSED") {
          finish(cause, false);
        } else if (envelope.type === "AUDIO_STATE" && envelope.payload.state === "audible") {
          // Unruly game refused to mute during teardown: hard-destroy immediately!
          finish("rogue_audio", true);
        }
      });

      timer = this.clock.setTimeout(() => {
        finish("teardown_timeout", true);
      }, this.teardownTimeoutMs);

      // Send polite mute -> pause -> teardown sequence to the old port.
      handle.send(session.createOutbound("SET_MUTED", { muted: true }));
      if (!settled) {
        handle.send(session.createOutbound("PAUSE", {}));
      }
      if (!settled) {
        if (!handle.send(session.createOutbound("TEARDOWN", {}))) finish(cause, true);
      }
    });

    if (!handle.closed) this.pendingTeardownPromise = teardownPromise;
    await teardownPromise;
  }

  private hardDisposeActiveHandle(cause: PlayTerminationCause): void {
    this.cancelRemix();
    this.pendingPlay = null;
    const handle = this.activeMountHandle;
    handle?.setRevealState(false, false);
    this.activeMountAbort?.abort();
    this.activeMountAbort = null;
    this.activeMountHandle = null;
    this.activeSession = null;
    this.pendingLifecycle = null;
    this.pendingMuteId = this.pendingUnmuteId = null;
    this.activeIdentity = null;
    if (this.activeMountUnbindMessage) {
      this.activeMountUnbindMessage();
      this.activeMountUnbindMessage = null;
    }
    if (this.activeMountUnbindError) {
      this.activeMountUnbindError();
      this.activeMountUnbindError = null;
    }
    if (handle) {
      handle.hardDestroy(cause);
      this.liveMountCount = Math.max(0, this.liveMountCount - 1);
    }
  }

  private handleMountMessage(expectedIdentity: PlayReleaseMountIdentity, raw: unknown): void {
    if (
      this.destroyed ||
      !matchesMountIdentity(this.activeIdentity, expectedIdentity) ||
      !this.activeSession ||
      !this.activeMountHandle
    ) {
      this.rejectedStaleCallbacks += 1;
      return;
    }

    const envelope = this.activeSession.acceptInbound(raw);
    if (!envelope) {
      this.rejectedStaleCallbacks += 1;
      return;
    }

    const card = this.cards[this.currentIndex];
    if (!card || card.releaseId !== expectedIdentity.releaseId) {
      this.rejectedStaleCallbacks += 1;
      return;
    }

    switch (envelope.type) {
      case "HELLO": {
        this.declarations = envelope.payload.declarations;
        this.phase = "waiting_ready";
        this.sendToActiveMount("READY", { challenge: this.activeSession.challenge }, envelope.requestId);
        // Always start every newly mounted card strictly muted.
        this.setMountMuted(true);
        // Keep the original boot deadline through FIRST_FRAME and INPUT_READY.
        // A cross-site WebGPU renderer can still be compiling shaders here.
        this.emit();
        return;
      }

      case "READY": {
        if (this.phase === "handshaking" || this.phase === "booting") {
          this.phase = "waiting_ready";
          this.emit();
        }
        return;
      }

      case "FIRST_FRAME": {
        if (!this.activeSession.isHandshakeCompleted) return;
        this.firstFrameReceived = true;
        this.maybeRevealLiveIframe();
        this.emit();
        return;
      }

      case "INPUT_READY": {
        if (!this.activeSession.isHandshakeCompleted) return;
        this.inputReadyReceived = true;
        this.maybeRevealLiveIframe();
        this.emit();
        return;
      }

      case "PAUSED": {
        if (this.pendingLifecycle?.type !== "PAUSE" || this.pendingLifecycle.requestId !== envelope.requestId) return;
        this.pendingLifecycle = null;
        this.telemetry.pauseActivePlay();
        if (this.phase === "playing") this.phase = "paused";
        this.emit();
        return;
      }

      case "STARTED":
      case "RESUMED":
      case "REPLAYED": {
        const request = this.pendingLifecycle;
        if (request?.type !== PLAYBACK_REQUEST[envelope.type] || request.requestId !== envelope.requestId) return;
        if (request.type === "REQUEST_REPLAY" && envelope.type === "REPLAYED" &&
            request.payload.roundId !== envelope.payload.roundId) return;
        this.pendingLifecycle = null;
        if (this.mode !== "play" || this.networkHealth.hidden || !this.windowFocused) {
          this.setMountMuted(true);
          this.sendToActiveMount("PAUSE", {});
          return;
        }
        // The game may acknowledge a request before the next focus check.
        if (sandboxWindowFocused(this.activeMountHandle) === false) return this.handleWindowBlur();
        if (envelope.type !== "RESUMED") this.activeRoundId = envelope.payload.roundId;
        this.phase = "playing";
        this.refreshPrefetchWindow();
        this.activeMountHandle.setRevealState(this.iframeRevealed, true);
        if (envelope.type === "REPLAYED" || this.pendingColdReplay) {
          this.pendingColdReplay = false;
          this.telemetry.recordReplayConfirmed(card);
        }
        this.telemetry.startActivePlay(card);
        this.setMountMuted(!this.audioPreferredUnmuted);
        this.emit();
        return;
      }

      case "AUDIO_STATE": {
        const reported = envelope.payload.state;
        // Only a still-outstanding reply can cross a newer command. A confirmed mute
        // closes that window, and unsolicited audible reports always hit the fault below.
        if (envelope.requestId === this.pendingMuteId) {
          this.pendingMuteId = null;
          if (this.muteEnforced) this.pendingUnmuteId = null;
          else if (reported === "muted") return;
        } else if (envelope.requestId === this.pendingUnmuteId) {
          this.pendingUnmuteId = null;
          if (this.muteEnforced && this.pendingMuteId) {
            if (reported === "audible") this.setMountMuted(true);
            return;
          }
        }
        const mustBeSilent =
          this.muteEnforced ||
          this.networkHealth.hidden ||
          !this.windowFocused ||
          this.phase === "paused" ||
          this.phase === "tearing_down";

        if (reported === "audible" && mustBeSilent) {
          // Unruly game emitted audible output while muted/hidden/paused: tear down immediately!
          this.rogueAudioTeardowns += 1;
          this.forcedTeardowns += 1;
          this.handleTransportFault(
            expectedIdentity,
            "ROGUE_AUDIO",
            false,
            "rogue_audio",
          );
          return;
        }

        if (reported === "blocked" && mustBeSilent) return;
        this.audioState = reported;
        this.showAudioUnlockPill = reported === "blocked";
        this.emit();
        return;
      }

      case "GAME_OVER": {
        if (this.mode !== "play") return;
        this.activeRoundId = envelope.payload.roundId;
        this.phase = "game_over";
        this.mode = "browse";
        this.telemetry.recordGameSignal(card, "game_over");
        this.activeMountHandle.setRevealState(this.iframeRevealed, false);
        this.refreshPrefetchWindow();
        void this.flushTelemetry();
        this.emit();
        return;
      }

      case "ERROR": {
        this.telemetry.recordGameSignal(card, "error");
        void this.flushTelemetry();
        this.handleTransportFault(
          expectedIdentity,
          envelope.payload.code,
          envelope.payload.recoverable,
          "resource_error",
        );
        return;
      }

      case "CONTEXT_LOST": {
        this.telemetry.recordGameSignal(card, "context_lost");
        this.networkHealth = {
          ...this.networkHealth,
          contextLostCount: this.networkHealth.contextLostCount + 1,
        };
        this.prefetch.abortAll();
        void this.flushTelemetry();
        this.handleContextLost(expectedIdentity, envelope.payload.recoverable);
        return;
      }

      case "DISPOSED": {
        this.hardDisposeActiveHandle("user_exit");
        this.enterCardError("GAME_DISPOSED", "Game closed unexpectedly.", true, "resource_error");
        return;
      }

      default:
        return;
    }
  }

  private maybeRevealLiveIframe(): void {
    if (this.iframeRevealed) return;
    if (!this.firstFrameReceived || !this.inputReadyReceived) return;
    this.clearBootTimer();
    this.options.storage?.removeItem(this.pendingKey);
    this.options.storage?.removeItem(this.failureKey);
    this.options.storage?.removeItem(this.blockedKey);
    this.consecutiveFailures = 0;
    this.iframeRevealed = true;
    this.retryCountsByRelease.delete(this.activeIdentity?.releaseId ?? "");
    if (this.phase !== "playing" && this.phase !== "paused" && this.phase !== "game_over") {
      this.phase = "revealed";
    }
    this.activeMountHandle?.setRevealState(true, this.mode === "play");

    this.startPendingPlay();
  }

  private recordFailure() {
    this.options.storage?.removeItem(this.pendingKey);
    this.consecutiveFailures++;
    this.options.storage?.setItem(this.blockedKey, "1");
    this.options.storage?.setItem(this.failureKey, String(this.consecutiveFailures));
  }

  private handleContextLost(identity: PlayReleaseMountIdentity, recoverable: boolean): void {
    if (!matchesMountIdentity(this.activeIdentity, identity)) return;
    this.clearBootTimer();
    this.mode = "browse";
    this.muteEnforced = true;
    this.iframeRevealed = false;
    this.hardDisposeActiveHandle("context_lost");

    this.recordFailure();
    this.telemetry.stopActivePlay();

    this.phase = "context_lost";
    this.silentWarm = false;
    this.activeError = {
      code: "CONTEXT_LOST",
      message: "Graphics context was lost on this device.",
      recoverable: recoverable && this.consecutiveFailures < 3,
      cause: "context_lost",
      retryCount: this.consecutiveFailures,
    };
    this.refreshPrefetchWindow();
    this.emit();
  }

  private handleTransportFault(
    identity: PlayReleaseMountIdentity,
    code: string,
    recoverable: boolean,
    cause: PlayTerminationCause,
  ): void {
    if (!matchesMountIdentity(this.activeIdentity, identity)) return;
    this.clearBootTimer();
    this.telemetry.stopActivePlay();
    this.mode = "browse";
    this.muteEnforced = true;
    this.audioState = "muted";
    this.showAudioUnlockPill = false;
    this.iframeRevealed = false;
    this.hardDisposeActiveHandle(cause);

    const message =
      cause === "rogue_audio"
        ? "Game stopped because it ignored mute control."
        : cause === "load_timeout"
          ? "This game took too long to start."
          : "This game encountered an error.";
    this.enterCardError(code, message, recoverable, cause);
  }

  private enterCardError(
    code: string,
    message: string,
    recoverable: boolean,
    cause: PlayTerminationCause,
  ): void {
    const releaseId = this.cards[this.currentIndex]?.releaseId ?? "";
    this.pendingPlay = null;
    this.recordFailure();
    const retryCount = (this.retryCountsByRelease.get(releaseId) ?? 0) + 1;
    if (releaseId) {
      this.retryCountsByRelease.set(releaseId, retryCount);
    }
    this.phase = cause === "context_lost" ? "context_lost" : "error";
    this.mode = "browse";
    this.iframeRevealed = false;
    this.silentWarm = false;
    this.activeError = {
      code,
      message,
      recoverable: recoverable && this.consecutiveFailures < 3 && retryCount <= this.maxRetriesPerRelease,
      cause,
      retryCount,
    };
    this.refreshPrefetchWindow();
    this.emit();
  }

  private startBootTimer(identity: PlayReleaseMountIdentity, timeoutMs: number): void {
    this.clearBootTimer();
    this.bootTimer = this.clock.setTimeout(() => {
      this.bootTimer = null;
      if (this.destroyed || !matchesMountIdentity(this.activeIdentity, identity)) {
        return;
      }
      if (!this.iframeRevealed) {
        this.forcedTeardowns += 1;
        this.handleTransportFault(identity, "BOOT_TIMEOUT", true, "load_timeout");
      }
    }, timeoutMs);
  }

  private clearBootTimer(): void {
    if (this.bootTimer !== null) {
      this.clock.clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
  }

  private sendToActiveMount<T extends VoxaPlayMessageType>(
    type: T,
    payload: PayloadForMessageType<T>,
    requestId?: string,
  ): boolean {
    if (!this.activeMountHandle || !this.activeSession) return false;
    const envelope = this.activeSession.createOutbound(type, payload, requestId);
    // Register requests first because a mount can reply inside send().
    if (envelope.type === "SET_MUTED") {
      if (envelope.payload.muted) this.pendingMuteId = envelope.requestId;
      else this.pendingUnmuteId = envelope.requestId;
    } else if (type === "START" || type === "PAUSE" || type === "RESUME" || type === "REQUEST_REPLAY") {
      this.pendingLifecycle = envelope;
    }
    return this.activeMountHandle.send(envelope);
  }

  private async fetchRecycledPass(
    source: PlaySwipeSource,
    guard?: {
      readonly deadline: number;
      readonly startProfileEpoch: number;
      readonly startNavEpoch: number;
      readonly startMode: PlayInteractionMode;
      readonly startProject: string | null;
    },
  ): Promise<boolean> {
    if (this.destroyed || this.loadingNextPage || !this.canRecycle) return false;
    const epoch = guard?.startProfileEpoch ?? this.profileEpoch;
    const startNavEpoch = guard?.startNavEpoch ?? this.navigationEpoch;
    const startMode = guard?.startMode ?? this.mode;
    const currentProject =
      guard !== undefined ? guard.startProject : (this.cards[this.currentIndex]?.projectIdentity ?? null);
    const isStaleRecycle = () =>
      this.destroyed ||
      epoch !== this.profileEpoch ||
      startNavEpoch !== this.navigationEpoch ||
      this.cards[this.currentIndex]?.projectIdentity !== currentProject ||
      (startMode !== "play" && this.mode === "play");

    if (isStaleRecycle()) return false;

    const request = this.beginFeedRequest(guard?.deadline);
    this.loadingNextPage = true;
    this.emit();
    try {
      const resolved = await fetchNonEmptyFeedPage({
        fetchPage: (cursor, includeSeen, afterProject) =>
          this.fetchFeedPage(request, cursor, undefined, includeSeen, afterProject),
        startCursor: null,
        includeSeen: true,
        afterProject: currentProject,
        allowRecycleFallback: false,
      });
      if (request.signal.aborted) return false;
      this.nextPageStatus = "idle";
      if (isStaleRecycle()) {
        if (!this.destroyed && epoch === this.profileEpoch) {
          this.loadingNextPage = false;
          this.emit();
        }
        return false;
      }
      const page = resolved.page;
      const orderedCards =
        currentProject &&
        page.cards.length >= 2 &&
        page.cards[0]!.projectIdentity === currentProject
          ? [...page.cards.slice(1), page.cards[0]!]
          : page.cards;
      if (
        orderedCards.length === 0 ||
        (orderedCards.length === 1 &&
          currentProject !== null &&
          orderedCards[0]!.projectIdentity === currentProject &&
          page.nextCursor === null)
      ) {
        this.canRecycle = false;
        this.loadingNextPage = false;
        this.emit();
        return false;
      }
      // Synchronously seal outgoing batch observations before switching passes and flush in the background.
      this.telemetry.leaveCard();
      this.telemetry.sealPendingBatches(this.batchId);
      this.telemetry.resetForFeedPass();
      void this.flushTelemetry();
      clearRecoveryCheckpoint(this.checkpoints);
      this.includeSeen = true;
      this.recycleAfterProject = currentProject;
      this.lastRequestCursor = resolved.lastRequestCursor;
      this.ingestFeedPage({ ...page, cards: orderedCards }, true);
      if (this.cards.length === 0) {
        this.canRecycle = false;
        this.loadingNextPage = false;
        this.emit();
        return false;
      }
      this.canRecycle = this.hasMore || this.cards.length >= 2;
      this.loadingNextPage = false;
      this.cancelScheduledBoot();
      this.anonymousPoster = false;
      this.navigationEpoch += 1;
      this.swipeDirection = 1;
      this.isDragging = false;
      this.dragOffsetPx = 0;
      this.currentIndex = 0;
      this.status = "ready";
      if (this.networkHealth.recentlyRecovered && source !== "programmatic") {
        this.networkHealth = { ...this.networkHealth, recentlyRecovered: false };
      }
      await this.activateCardAt(0, "swipe_commit", { userRequested: source !== "programmatic" });
      return true;
    } catch {
      if (epoch !== this.profileEpoch || this.destroyed || request.signal.aborted) return false;
      if (this.nextPageStatus === "loading") this.nextPageStatus = "error";
      this.loadingNextPage = false;
      this.emit();
      return false;
    }
  }

  private async fetchFeedPage(
    request: FeedRequest,
    cursor: PlayFeedCursor | null,
    resumeReleaseId?: string,
    includeSeen = false,
    afterProject: string | null = null,
  ): Promise<PlayFeedPage> {
    const rawPage = await boundedFeedRequest(this.options.client, {
      profile: this.deviceProfile,
      cursor,
      signal: request.signal,
      ...(resumeReleaseId !== undefined ? { resumeReleaseId } : {}),
      ...(includeSeen ? { includeSeen: true } : {}),
      ...(includeSeen && afterProject ? { afterProject } : {}),
    }, this.clock, request.deadline);
    if (request.signal.aborted) throw new Error("Superseded play feed");
    const page = PlayFeedPageSchema.parse(rawPage);
    if (page.cards.some(card => card.deviceProfile !== this.deviceProfile)) throw new Error("Unexpected play device");
    return page;
  }

  private ingestFeedPage(page: PlayFeedPage, replace: boolean): number {
    this.batchId = page.batchId;
    this.catalogRevision = page.catalogRevision;
    this.nextCursor = page.nextCursor;
    this.hasMore = page.nextCursor !== null;
    this.telemetry.setBatchId(page.batchId);

    if (replace) {
      this.cards = [];
      this.batchIdByCandidate.clear();
    }

    const existingProjects = new Set(this.cards.map((c) => c.projectIdentity));
    const newlyAccepted: PlayFeedCard[] = [];
    for (const card of page.cards) {
      if (existingProjects.has(card.projectIdentity)) continue;
      if (!replace && this.telemetry.isProjectQueued(card.projectIdentity)) continue;
      // The server charges prior visible impressions. Recheck local spacing after skips
      // so credits from another tab cannot leave two posters together on this track.
      if (card.kind === "ugc_poster_click" && (newlyAccepted.some(c => c.kind === "ugc_poster_click") ||
        [...this.cards.slice(-9), ...newlyAccepted].slice(-9).some(c => c.kind === "ugc_poster_click"))) continue;
      existingProjects.add(card.projectIdentity);
      this.batchIdByCandidate.set(card.candidateId, page.batchId);
      newlyAccepted.push(card);
    }

    if (newlyAccepted.length > 0) {
      this.cards = [...this.cards, ...newlyAccepted];
      this.telemetry.registerQueuedCards(newlyAccepted, page.batchId);
    }
    return newlyAccepted.length;
  }

  private computeVirtualWindow(): PlayVirtualizedSlot[] {
    if (this.cards.length === 0) return [];
    const offsets = this.swipeDirection === 1 ? [-1, 0, 1, 2] : [-2, -1, 0, 1];
    const slots: PlayVirtualizedSlot[] = [];
    for (const offset of offsets) {
      const idx = this.currentIndex + offset;
      const card = this.cards[idx];
      if (!card) continue;
      slots.push({
        index: idx,
        relativeOffset: offset,
        card,
        posterUrl: buildPortalCoverUrl(card.releaseId, card.poster, this.origins),
        framing: computeCardFraming(this.prefetch.getManifest(card.releaseId)),
        isActive: idx === this.currentIndex,
      });
    }
    return slots;
  }

  private refreshPrefetchWindow(): void {
    const isPlaying = !!this.pendingPlay || this.mode === "play" || this.phase === "playing";
    this.prefetch.updateWindow({
      ...(this.batchId ? {batchId: this.batchId} : {}),
      cards: this.cards,
      currentIndex: this.currentIndex,
      swipeDirection: this.swipeDirection,
      isPlaying,
      health: this.networkHealth,
    });
  }

  private maybeTriggerNextPageFetch(): void {
    const isPlaying = !!this.pendingPlay || this.mode === "play" || this.phase === "playing";
    if (this.swipeDirection < 0 || this.nextPageStatus !== "idle") return;
    const shouldFetch = this.prefetch.shouldFetchNextPage({
      cardsLength: this.cards.length,
      currentIndex: this.currentIndex,
      hasMore: this.hasMore,
      loadingNextPage: this.loadingNextPage,
      isPlaying,
      hidden: this.networkHealth.hidden,
    });
    if (shouldFetch) {
      void this.fetchNextPage();
    }
  }

  private persistCheckpoint(): void {
    if (this.anonymousPoster) return;
    const card = this.cards[this.currentIndex];
    if (!card) return;
    saveRecoveryCheckpoint(this.checkpoints, {
      version: 1,
      releaseId: card.releaseId,
      projectIdentity: card.projectIdentity,
      cursor: this.lastRequestCursor ?? this.nextCursor,
      batchId: this.batchId,
      catalogRevision: this.catalogRevision,
      index: this.currentIndex,
      generation: Math.max(1, this.generation),
      audioPreferredUnmuted: this.audioPreferredUnmuted,
      seenProjectIds: this.telemetry.getSeenProjectIds(),
      updatedAtMs: this.clock.now(),
    });
  }

  private setShareFeedback(card: PlayFeedCard, message: "Link copied" | "Unable to share"): void {
    this.shareFeedback = { card, message };
    if (this.shareFeedbackTimer !== null) {
      this.clock.clearTimeout(this.shareFeedbackTimer);
    }
    this.shareFeedbackTimer = this.clock.setTimeout(() => {
      this.shareFeedbackTimer = null;
      this.shareFeedback = null;
      this.emit();
    }, 2200);
    this.emit();
  }

  private emit(): void {
    if (this.destroyed) return;
    const snapshot = this.getState();
    for (const listener of [...this.listeners]) {
      listener(snapshot);
    }
  }
}
