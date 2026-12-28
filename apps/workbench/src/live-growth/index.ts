import type {
  PreviewSessionInfo,
  SequencedStudioEvent,
  StudioProjectSnapshot,
} from "../types.js";
import {
  LiveStageProgressSnapshotSchema,
  type LiveGrowthMediaRef,
  type LiveStageProgressSnapshot,
} from "@pressmake/protocol";
import { progressMatchesProject } from "../creator-craft/turn-history.js";
import {
  LiveGrowthOverlay,
  type AuditionAudioHandle,
} from "./live-growth-overlay.js";
import {
  LiveGrowthStateStore,
  savedJobRevision,
  type LiveGrowthBubbleItem,
  type PendingLiveCandidate,
} from "./live-growth-state.js";
import { MilestoneTimelineView, type LiveStagePresentation } from "./milestone-timeline.js";
import {
  isSafeAudioDataUrl,
  parseLiveGrowthEvent,
  type LiveGrowthController,
  type LiveGrowthMountCandidateOptions,
  type LiveMountResult,
  type LiveMountTrace,
  type LiveStageGuard,
  type LiveTurnMetric,
} from "./types.js";

export * from "./types.js";
export * from "./live-growth-state.js";
export * from "./live-growth-overlay.js";
export * from "./milestone-timeline.js";

export interface LiveGrowthControllerDeps {
  hudContainer: HTMLElement;
  bubblesContainer: HTMLElement;
  timelineContainer: HTMLElement;
  detailsContainer?: HTMLElement;
  onVisibility?: (visible: boolean) => void;
  onDiagnostic?: (event: LiveMountTrace) => void;
  onTurnMetric?: (name: LiveTurnMetric, elapsedMs: number) => void;
  getActiveJobId?: () => string | undefined;
  isStageVisible?: () => boolean;
  isStageOccupied?: () => boolean;
  getSnapshot: () => StudioProjectSnapshot | null;
  getMountedPreview: () => PreviewSessionInfo | null;
  getActiveTurnToken: () => string | null;
  getActiveTab?: () => string;
  getStageFrame?: () => unknown;
  isAnnotatorOpen?: () => boolean;
  isStageRecording?: () => boolean;
  isAbComparing?: () => boolean;
  isTuningActive?: () => boolean;
  isPickModeActive?: () => boolean;
  isProjectSwitching: () => boolean;
  setPreviewMuted: (muted: boolean) => boolean | void;
  isPreviewMuted?: () => boolean;
  onMountLiveCandidate: (
    candidateId: string,
    opts: LiveGrowthMountCandidateOptions,
  ) => Promise<LiveMountResult>;
  onCaptureThumbnail?: () => Promise<string | undefined>;
  readWorkspaceMediaAsset?: (req: {
    projectId: string;
    projectSessionId: string;
    relPath: string;
    turnToken?: string;
    mediaRef?: LiveGrowthMediaRef;
  }) => Promise<{ dataUrl?: string }>;
  onChromeUpdated?: () => void;
  onPauseDeepCreation?: (jobId: string) => void | boolean | Promise<void | boolean>;
  onResumeDeepCreation?: (jobId: string) => void | boolean | Promise<void | boolean>;
  onCancelDeepCreation?: (jobId: string) => void | boolean | Promise<void | boolean>;
  createAudio?: (src: string) => AuditionAudioHandle;
  captureThumbnailDelayMs?: number;
}

export function createLiveGrowthController(deps: LiveGrowthControllerDeps): LiveGrowthController {
  const store = new LiveGrowthStateStore();
  let mountSeq = 0;
  type Choice = { candidate: PendingLiveCandidate; focus: Element | null; focusEpoch: number };
  let inFlightMount: { controller: AbortController; id: string; automatic: boolean; prepared: boolean; confirming: boolean; switching: boolean } | null = null;
  let manual: Choice | null = null;
  let failure: LiveStagePresentation["failure"] = null;
  let engaged = false;
  let engagedAtFence: PreviewSessionInfo | null = null;
  let controlTrialId: string | null = null;
  let autoUpgradeUsed = false;
  let quietProbe = false;
  let focusEpoch = 0;
  let turnStarted = 0;
  const metrics = new Set<LiveTurnMetric>();
  function mark(name: LiveTurnMetric): void {
    if (metrics.has(name)) return;
    metrics.add(name);
    deps.onTurnMetric?.(name, Math.round(performance.now() - turnStarted));
  }

  function markConfirmed(): void {
    const id = store.getSnapshot().activeLiveCandidateId;
    if (!id) return;
    mark("first-confirmed-frame");
    if (store.isVerified(id)) mark("first-playable");
  }

  const doc = typeof document === "undefined" ? undefined : document;
  const frame = deps.getStageFrame?.() as HTMLIFrameElement | undefined;
  let auditionPreview: { preview: PreviewSessionInfo; muted: boolean } | null = null;
  let captureTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearCaptureTimer = () => {
    if (captureTimer !== null) {
      clearTimeout(captureTimer);
      captureTimer = null;
    }
  };

  const resolveBubbleAudioUrl = async (item: LiveGrowthBubbleItem): Promise<string | null> => {
    if (isSafeAudioDataUrl(item.resolvedAudioDataUrl)) return item.resolvedAudioDataUrl.trim();
    if (isSafeAudioDataUrl(item.payload.audioDataUrl)) return item.payload.audioDataUrl.trim();
    const { relPath, mediaRef } = item.payload;
    const snap = deps.getSnapshot();
    const turnToken = item.turnToken;
    if (!relPath || !mediaRef || !snap || !deps.readWorkspaceMediaAsset ||
        !turnToken || turnToken !== store.getSnapshot().activeTurnToken ||
        turnToken !== deps.getActiveTurnToken() || snap.projectSessionId !== store.getSnapshot().projectSessionId) return null;
    const res = await deps.readWorkspaceMediaAsset({
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      relPath,
      turnToken,
      mediaRef,
    });
    return isSafeAudioDataUrl(res?.dataUrl) ? res.dataUrl.trim() : null;
  };

  function guard(): LiveStageGuard | null {
    if (deps.isProjectSwitching()) return "project";
    if (deps.getActiveTab && deps.getActiveTab() !== "game") return "tab";
    if (deps.isStageRecording?.()) return "recording";
    if (deps.isAnnotatorOpen?.()) return "annotation";
    if (deps.isAbComparing?.()) return "comparison";
    if (deps.isTuningActive?.()) return "tuning";
    if (deps.isPickModeActive?.()) return "picking";
    if (doc?.pointerLockElement) return "pointer";
    if (doc?.hidden || deps.isStageVisible?.() === false) return "hidden";
    if (deps.isStageOccupied?.()) return "occupied";
    return null;
  }

  function currentTurn(): boolean {
    const snap = store.getSnapshot();
    return !disposed && snap.turnActive && snap.activeTurnToken === deps.getActiveTurnToken() &&
      snap.projectSessionId === deps.getSnapshot()?.projectSessionId;
  }

  function cancelMount(): void {
    mountSeq++;
    focusEpoch++;
    manual = null;
    failure = null;
    controlTrialId = null;
    engaged = autoUpgradeUsed = quietProbe = false;
    inFlightMount?.controller.abort();
    inFlightMount = null;
    clearCaptureTimer();
  }

  const overlay = new LiveGrowthOverlay({
    hudContainer: deps.hudContainer,
    bubblesContainer: deps.bubblesContainer,
    store,
    onToggleMute: () => {
      const nextMuted = store.toggleAutoMuted();
      if (!auditionPreview && store.isLiveGrowthDraftActive(deps.getMountedPreview())) deps.setPreviewMuted(nextMuted);
      overlay.renderHud();
    },
    resolveBubbleAudioUrl,
    onAuditionChange: (playing) => {
      if (playing) {
        const preview = deps.getMountedPreview();
        if (preview && deps.isPreviewMuted) {
          auditionPreview = { preview, muted: deps.isPreviewMuted() };
          deps.setPreviewMuted(true);
        }
      } else if (auditionPreview) {
        const { preview, muted } = auditionPreview;
        auditionPreview = null;
        if (deps.getMountedPreview() === preview) {
          deps.setPreviewMuted(store.isLiveGrowthDraftActive(preview) ? store.isAutoMuted() : muted);
        }
      }
    },
    ...(deps.createAudio ? { createAudio: deps.createAudio } : {}),
  });

  function scheduleCapture(candidateId: string, mountedPreview: PreviewSessionInfo, reqSeq: number): void {
    const sessionId = mountedPreview.projectSessionId;
    if (!store.getSnapshot().inTurnMilestones.find(entry => entry.candidateId === candidateId)?.thumbnailDataUrl && deps.onCaptureThumbnail) {
      const delayMs = deps.captureThumbnailDelayMs ?? 220;
      const runCapture = () => {
        captureTimer = null;
        if (disposed || reqSeq !== mountSeq) return;
        if (deps.getMountedPreview() !== mountedPreview) return;
        void deps
          .onCaptureThumbnail?.()
          .then((thumb) => {
            if (disposed || reqSeq !== mountSeq || !thumb) return;
            const liveSession = deps.getSnapshot()?.projectSessionId ?? store.getSnapshot().projectSessionId;
            if (sessionId && liveSession !== sessionId) return;
            if (deps.getMountedPreview() !== mountedPreview) return;
            if (store.setCandidateThumbnail(candidateId, thumb)) {
              timeline.render();
            }
          })
          .catch(() => {
            // Best-effort thumbnail capture never disrupts live playback.
          });
      };
      if (delayMs <= 0) runCapture();
      else captureTimer = setTimeout(runCapture, delayMs);
    }
  }

  function stagePresentation(): LiveStagePresentation {
    const snap = store.getSnapshot();
    const project = deps.getSnapshot();
    return {
      mounted: !!deps.getMountedPreview(),
      controlTrial: !!controlTrialId && controlTrialId === snap.activeLiveCandidateId,
      opening: !!inFlightMount,
      switching: !!inFlightMount?.switching,
      blocked: guard(),
      failure: quietProbe && snap.turnActive && !project?.pointers.previewRev &&
        !snap.deepStageProgress?.previewActivity?.checkpointCandidateId ? null : failure,
      engaged,
      savedRevision: project && project.projectSessionId === snap.projectSessionId &&
        (!deps.getActiveJobId || deps.getActiveJobId() === snap.deepStageProgress?.jobId)
        ? savedJobRevision(project, snap.deepStageProgress) : null,
    };
  }

  function stillValid(candidate: PendingLiveCandidate): boolean {
    return currentTurn() && candidate.turnToken === store.getSnapshot().activeTurnToken &&
      store.candidate(candidate.candidateId)?.artifactDigestHex === candidate.artifactDigestHex;
  }

  function focusGame(choice: Choice, preview: PreviewSessionInfo): boolean {
    if (!frame?.focus || guard() || !stillValid(choice.candidate) || choice.focusEpoch !== focusEpoch ||
        manual || deps.getMountedPreview() !== preview || preview.candidateId !== choice.candidate.candidateId ||
        !store.isLiveGrowthDraftActive(preview) || doc?.hasFocus?.() === false) return false;
    const active = doc?.activeElement;
    if (active && active !== doc?.body && active !== frame && (active !== choice.focus ||
        active.matches?.("input,textarea,select,[contenteditable]"))) return false;
    frame.focus({ preventScroll: true });
    engaged = doc?.activeElement === frame;
    return engaged;
  }

  function select(candidateId: string): boolean {
    const candidate = store.candidate(candidateId);
    if (!candidate || !stillValid(candidate)) return false;
    const blocked = guard();
    if (blocked) {
      deps.onDiagnostic?.({ request: ++diagnosticSeq, intent: "manual", phases: {}, outcome: blocked, elapsedMs: 0 });
      timeline.render();
      return false;
    }
    const choice = { candidate, focus: doc?.activeElement ?? null, focusEpoch };
    const mounted = deps.getMountedPreview();
    if (!inFlightMount && mounted && mounted.candidateId === candidateId && store.isLiveGrowthDraftActive(mounted)) {
      const focused = focusGame(choice, mounted);
      deps.onDiagnostic?.({ request: ++diagnosticSeq, intent: "manual",
        phases: focused ? { focus: 0 } : { "focus-skipped": 0 }, outcome: focused ? "focused" : "blocked", elapsedMs: 0 });
      timeline.render();
      return focused;
    }
    // Pin what was clicked. Unsolicited newer builds may update the button, never this choice.
    manual = choice;
    store.clearPending(candidateId);
    if (inFlightMount) {
      const previous = inFlightMount;
      if (!previous.confirming) previous.controller.abort();
      // Preparation has not touched the iframe. Do not wait for delayed IPC, but
      // coalesce same-task clicks. Once navigation starts, wait for rollback/ACK.
      if (!previous.prepared && !previous.confirming) queueMicrotask(() => {
        if (inFlightMount !== previous || !manual) return;
        inFlightMount = null;
        drain();
      });
      timeline.render();
    } else drain();
    return true;
  }

  function applyPendingCandidate(): boolean {
    const target = store.getSnapshot().pendingCandidate?.candidateId ?? failure?.retryId;
    return !!target && select(target);
  }

  function drain(): void {
    if (inFlightMount || !currentTurn()) return;
    const choice = manual;
    const snapshot = store.getSnapshot();
    const frozen = snapshot.deepStageProgress?.previewActivity?.checkpointCandidateId;
    const candidate = choice?.candidate ?? snapshot.pendingCandidate;
    if (!candidate || !stillValid(candidate)) return;
    const mounted = deps.getMountedPreview();
    const reason = guard();
    if (reason) {
      if (choice) {
        deps.onDiagnostic?.({ request: ++diagnosticSeq, intent: "manual", phases: {}, outcome: reason, elapsedMs: 0 });
        manual = null;
        quietProbe = false;
        failure = { reason: "blocked", restored: !!mounted, retryId: candidate.candidateId };
      }
      timeline.render();
      return;
    }
    if (choice) {
      manual = null;
      if (mounted && mounted.candidateId === candidate.candidateId && store.isLiveGrowthDraftActive(mounted)) {
        focusGame(choice, mounted);
        timeline.render();
        return;
      }
    } else {
      if (frozen && frozen !== candidate.candidateId) return;
      if (frame && doc?.activeElement === frame) engaged = true;
      if (mounted) {
        // The only allowed upgrade replaces an untouched visual preview from this very turn.
        if (failure || autoUpgradeUsed || engaged || !frame || !doc || (!frozen && doc.hasFocus?.() === false) ||
            deps.getSnapshot()?.pointers.previewRev || !store.isLiveGrowthDraftActive(mounted) ||
            store.isVerified(mounted.candidateId!) || !store.isVerified(candidate.candidateId)) return;
        autoUpgradeUsed = true;
      } else if (failure) {
        if (!quietProbe || failure.retryId === candidate.candidateId) return;
      } else if (engaged || deps.getSnapshot()?.pointers.previewRev) return;
    }
    void mount(candidate, choice);
  }

  let diagnosticSeq = 0;
  async function mount(candidate: PendingLiveCandidate, choice: Choice | null): Promise<void> {
    const { candidateId, artifactDigestHex, turnToken } = candidate;
    const project = deps.getSnapshot()!;
    const previous = deps.getMountedPreview();
    const intent = choice ? "manual" : "auto";
    const started = performance.now();
    const trace: LiveMountTrace = { request: ++diagnosticSeq, intent, phases: {}, outcome: "cancelled", elapsedMs: 0 };
    const elapsed = () => Math.round(performance.now() - started);
    const request = { controller: new AbortController(), id: candidateId, automatic: !choice, prepared: false, confirming: false, switching: !!previous };
    const { signal } = request.controller;
    const seq = ++mountSeq;
    inFlightMount = request;
    store.clearPending(candidateId);
    failure = null;
    overlay.stopAudio();
    clearCaptureTimer();
    timeline.render();
    const current = () => inFlightMount === request && !signal.aborted && stillValid(candidate) &&
      deps.getSnapshot()?.project.projectId === project.project.projectId;
    const canSwap = () => {
      if (!current()) return false;
      const reason = guard();
      if (reason) { trace.guard = reason; return false; }
      const stage = deps.getMountedPreview();
      if (stage && stage !== previous) return false;
      return !!choice || !stage || (!engaged && doc?.activeElement !== frame && !store.isVerified(stage.candidateId!));
    };
    try {
      let result: LiveMountResult;
      try {
        result = await deps.onMountLiveCandidate(candidateId, {
          intent, captureFreeze: true, muted: store.isAutoMuted(), isLiveGrowth: true, signal, canSwap,
          expected: { candidateId, artifactDigestHex, turnToken, projectId: project.project.projectId,
            projectSessionId: project.projectSessionId },
          trace: phase => {
            if (phase === "prepare") request.prepared = true;
            if (phase === "confirm") request.confirming = true;
            trace.phases[phase] = elapsed();
          },
        });
      } catch {
        result = { ok: false, reason: "prepare", restored: !!previous && previous === deps.getMountedPreview() };
      }
      if (!current()) return;
      const mounted = deps.getMountedPreview();
      store.syncCommittedRevisions(deps.getSnapshot(), mounted);
      if (result.ok && mounted && result.preview === mounted && mounted.candidateId === candidateId &&
          store.isLiveGrowthDraftActive(mounted)) {
        markConfirmed();
        trace.outcome = "mounted";
        quietProbe = false;
        if (choice) autoUpgradeUsed = true;
        engaged = !!frame && doc?.activeElement === frame;
        if (choice) trace.phases[focusGame(choice, mounted) ? "focus" : "focus-skipped"] = elapsed();
        scheduleCapture(candidateId, mounted, seq);
      } else if (!manual) {
        const reason = result.ok ? "identity" : result.reason;
        trace.outcome = reason;
        quietProbe = !choice && !previous && !project.pointers.previewRev;
        const expired = reason === "expired" || reason === "identity" || reason === "base";
        if (expired) store.evictCandidate(candidateId);
        failure = { reason, retryId: expired ? null : candidateId, restored: !result.ok && result.restored && !!mounted };
      }
    } finally {
      trace.elapsedMs = elapsed();
      if (inFlightMount === request) {
        inFlightMount = null;
        if (currentTurn()) {
          drain();
          overlay.renderHud();
          timeline.render();
          deps.onChromeUpdated?.();
        }
      }
      if (project.projectSessionId === deps.getSnapshot()?.projectSessionId) deps.onDiagnostic?.(trace);
    }
  }

  const timeline = new MilestoneTimelineView({
    container: deps.timelineContainer,
    ...(deps.detailsContainer ? { detailsContainer: deps.detailsContainer } : {}),
    ...(deps.onVisibility ? { onVisibility: deps.onVisibility } : {}),
    store,
    stage: stagePresentation,
    onSelectLiveCandidate: select,
    ...(deps.onPauseDeepCreation ? { onPauseDeepCreation: deps.onPauseDeepCreation } : {}),
    ...(deps.onResumeDeepCreation ? { onResumeDeepCreation: deps.onResumeDeepCreation } : {}),
    ...(deps.onCancelDeepCreation ? { onCancelDeepCreation: deps.onCancelDeepCreation } : {}),
  });

  function renderAll(): void {
    if (disposed) return;
    overlay.render();
    timeline.render();
  }

  function candidateChanged(): void {
    mark("first-build");
    store.syncCommittedRevisions(deps.getSnapshot(), deps.getMountedPreview());
    markConfirmed();
    drain();
    overlay.renderHud();
    timeline.render();
  }

  function refreshStageAvailability(): void {
    if (disposed) return;
    if (guard()) focusEpoch++;
    if (frame && doc?.activeElement === frame && deps.getMountedPreview()) engaged = true;
    drain();
    timeline.render();
  }

  const onFrameFocus = () => {
    if (deps.getMountedPreview()) engaged = true;
    timeline.render();
  };
  const onFocusChange = (event: FocusEvent) => {
    if (event.target !== frame && event.target !== doc?.body) focusEpoch++;
  };
  // A click in a cross-origin iframe blurs the parent window. Remember it even
  // if the user returns to the composer before the next verified build arrives.
  const onWindowBlur = () => queueMicrotask(() => {
    if (!disposed && doc?.activeElement === frame) onFrameFocus();
  });
  globalThis.window?.addEventListener?.("blur", onWindowBlur);
  frame?.addEventListener?.("focus", onFrameFocus);
  doc?.addEventListener?.("focusin", onFocusChange);
  doc?.addEventListener?.("pointerlockchange", refreshStageAvailability);
  doc?.addEventListener?.("visibilitychange", refreshStageAvailability);

  return {
    refreshStageAvailability,
    beginTurn(turnToken, projectSessionId) {
      if (disposed) return;
      cancelMount();
      overlay.stopAudio();
      timeline.closePopover();
      engagedAtFence = null;
      turnStarted = performance.now();
      metrics.clear();
      store.beginTurn(turnToken, projectSessionId);
      renderAll();
      deps.onChromeUpdated?.();
    },

    handleStudioEvent(seqEv: SequencedStudioEvent): boolean {
      if (disposed) return false;
      const rawType = typeof seqEv.event?.type === "string" ? seqEv.event.type : "";
      if (rawType === "live_stage_progress" || rawType === "creation_job_progress") {
        const project = deps.getSnapshot();
        const token = deps.getActiveTurnToken();
        if (!project || deps.isProjectSwitching() || seqEv.projectId !== project.project.projectId ||
            seqEv.projectSessionId !== project.projectSessionId ||
            (token && seqEv.turnToken && seqEv.turnToken !== token)) return false;
        const candidatePayload =
          "snapshot" in seqEv.event && seqEv.event.snapshot ? seqEv.event.snapshot : seqEv.event;
        const parsedStage = LiveStageProgressSnapshotSchema.safeParse(candidatePayload);
        if (parsedStage.success) {
          if (!progressMatchesProject(parsedStage.data, project)) return false;
          if (store.setDeepStageProgress(parsedStage.data)) {
            timeline.render();
            deps.onChromeUpdated?.();
          }
          return true;
        }
        return false;
      }
      const parsed = parseLiveGrowthEvent(seqEv.event);
      if (!parsed) return false;

      const activeTurnToken = deps.getActiveTurnToken();
      const current = store.getSnapshot();
      if (!current.turnActive || !activeTurnToken || seqEv.turnToken !== activeTurnToken ||
          seqEv.turnToken !== current.activeTurnToken || seqEv.projectSessionId !== current.projectSessionId) {
        return true;
      }

      const project = deps.getSnapshot();
      if (!project || project.projectSessionId !== seqEv.projectSessionId || project.project.projectId !== seqEv.projectId) return false;
      // A hidden or busy stage should open the tested build when it returns.
      // Later file events can describe compile-only frames with no input replay.
      if (parsed.type === "live_preview_updated" && controlTrialId && !deps.getMountedPreview() &&
          parsed.candidateId !== controlTrialId && store.candidate(controlTrialId)) return true;
      const result = store.handleEvent(parsed, { projectSessionId: seqEv.projectSessionId, turnToken: activeTurnToken });
      if (!result.handled) return false;
      if (parsed.type === "live_preview_updated") candidateChanged();
      else {
        renderAll();
        if (parsed.type === "live_preview_building") deps.onChromeUpdated?.();
      }
      return true;
    },

    handleCandidatePreviewReady(candidateId, artifactDigestHex, turnToken, verified): boolean {
      if (!currentTurn() || !turnToken || !artifactDigestHex) return false;
      const upgraded = verified && !store.isVerified(candidateId);
      if (!store.recordCandidate(candidateId, artifactDigestHex, turnToken, !!verified).handled) return false;
      // In a blank 3D creation the host reserves ready receipts for an input
      // replay or a full check. A compile milestone alone never earns this action.
      const project = deps.getSnapshot();
      if (!verified && project?.project.engineId === "three-3d" && project.project.skeletonId === "blank" &&
          !project.pointers.previewRev && !controlTrialId) controlTrialId = candidateId;
      if (upgraded && quietProbe && failure?.retryId === candidateId) failure = null;
      // A pending visual probe may never draw. The confirmed grant, an
      // explicit user selection and an occupied stage always take precedence.
      if (upgraded && store.getDeepStageProgress()?.previewActivity?.checkpointCandidateId === candidateId &&
          inFlightMount?.automatic && !inFlightMount.confirming && !inFlightMount.switching &&
          inFlightMount.id !== candidateId && !manual && !engaged && !deps.getMountedPreview()) {
        inFlightMount.controller.abort();
      }
      candidateChanged();
      return true;
    },

    handleMuteAck(ack: { muted: boolean; awaitingGesture: boolean }): void {
      if (disposed) return;
      const changed = store.setMuteAwaitingGesture(!ack.muted && ack.awaitingGesture);
      if (changed) {
        overlay.renderHud();
      }
    },

    handleCandidateEvicted(candidateId, turnToken) {
      if (disposed || turnToken !== store.getSnapshot().activeTurnToken) return;
      if (candidateId === controlTrialId) controlTrialId = null;
      const queued = manual?.candidate.candidateId === candidateId;
      if (queued) manual = null;
      if (inFlightMount?.id === candidateId) inFlightMount.controller.abort();
      if (queued || failure?.retryId === candidateId || inFlightMount?.id === candidateId) {
        quietProbe = !queued && !deps.getMountedPreview() && !deps.getSnapshot()?.pointers.previewRev;
        failure = { reason: "expired", restored: false, retryId: null };
      }
      store.evictCandidate(candidateId);
      renderAll();
    },

    getCommittedThumbnail(revision, artifactDigestHex) {
      return store.getCommittedThumbnail(revision, artifactDigestHex);
    },

    applyPendingCandidate,

    fenceTurn(turnToken) {
      if (disposed || turnToken !== store.getSnapshot().activeTurnToken) return;
      if (engaged && deps.getMountedPreview()?.candidateId) engagedAtFence = deps.getMountedPreview();
      cancelMount();
      overlay.stopAudio();
      timeline.closePopover();
      store.fenceTurn();
      renderAll();
      deps.onChromeUpdated?.();
    },

    finishTurn(outcome, snapshot, mountedPreview) {
      if (disposed) return;
      cancelMount();
      overlay.stopAudio();
      timeline.closePopover();
      engagedAtFence = null;
      store.finishTurn(outcome, snapshot, mountedPreview ?? deps.getMountedPreview());
      renderAll();
      deps.onChromeUpdated?.();
    },

    syncProjectSnapshot(snapshot) {
      if (disposed) return;
      const prevSession = store.getSnapshot().projectSessionId;
      const nextSession = snapshot?.projectSessionId ?? null;
      if (prevSession !== nextSession) {
        cancelMount();
        overlay.stopAudio();
        timeline.closePopover();
      }
      // A delayed status callback may hold an earlier instance of the same ID.
      const changed = store.syncCommittedRevisions(snapshot, deps.getMountedPreview());
      if (changed || prevSession !== nextSession) overlay.renderHud();
      refreshStageAvailability();
    },

    resetForProjectSwitch(nextProjectSessionId = null) {
      if (disposed) return;
      cancelMount();
      overlay.stopAudio();
      timeline.closePopover();
      engagedAtFence = null;
      store.resetForProjectSwitch(nextProjectSessionId);
      renderAll();
      deps.onChromeUpdated?.();
    },

    isAutoMuted() {
      return store.isAutoMuted();
    },

    setAutoMuted(muted) {
      const next = store.setAutoMuted(muted, true);
      if (!auditionPreview && store.isLiveGrowthDraftActive(deps.getMountedPreview())) deps.setPreviewMuted(next);
      overlay.renderHud();
    },

    isSuppressingDraftBar(mountedPreview) {
      const snap = store.getSnapshot();
      return snap.turnActive && store.isLiveGrowthDraftActive(mountedPreview);
    },

    isPlayingDraft() {
      const preview = deps.getMountedPreview();
      return !!preview?.candidateId && (engaged || preview === engagedAtFence);
    },

    noteDraftPlaying(preview) {
      // Playing can start via touch or controller without a focus event. Keep
      // the session even if the player returns to the composer or finishes.
      if (engaged || !currentTurn() || preview !== deps.getMountedPreview() ||
          !store.isLiveGrowthDraftActive(preview)) return;
      engaged = true;
      timeline.render();
    },

    hasLivePreview() {
      return Boolean(deps.getMountedPreview()?.candidateId);
    },

    hasMilestoneCandidate(candidateId) {
      return store.hasMilestoneCandidate(candidateId);
    },

    hasSeenCandidate(candidateId, artifactDigestHex) {
      return store.hasSeenCandidate(candidateId, artifactDigestHex);
    },

    setDeepStageProgress(snapshot: LiveStageProgressSnapshot | null): boolean {
      if (disposed) return false;
      const project = deps.getSnapshot();
      if (snapshot && project && !progressMatchesProject(snapshot, project)) return false;
      if (snapshot && project && !store.getSnapshot().projectSessionId) {
        store.syncCommittedRevisions(project, deps.getMountedPreview());
      }
      const changed = store.setDeepStageProgress(snapshot);
      if (changed) {
        timeline.render();
        deps.onChromeUpdated?.();
      }
      return changed;
    },

    getDeepStageProgress(): LiveStageProgressSnapshot | null {
      return store.getDeepStageProgress();
    },

    getStatusMessage(): string | null {
      return store.getSnapshot().statusMessage;
    },

    closeMilestonePopover() {
      return timeline.closePopover();
    },

    refreshLocale() {
      renderAll();
    },

    dispose() {
      disposed = true;
      globalThis.window?.removeEventListener?.("blur", onWindowBlur);
      frame?.removeEventListener?.("focus", onFrameFocus);
      doc?.removeEventListener?.("focusin", onFocusChange);
      doc?.removeEventListener?.("pointerlockchange", refreshStageAvailability);
      doc?.removeEventListener?.("visibilitychange", refreshStageAvailability);
      cancelMount();
      overlay.dispose();
      timeline.dispose();
    },
  };
}
