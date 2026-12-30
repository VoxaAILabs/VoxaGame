import type { LiveGrowthMountCandidateOptions, LiveMountFailure, LiveMountResult } from "./live-growth/types.js";
import type { WorkbenchAppContext } from "./app-context.js";
import {
  clientPointToNormalizedStageCoords,
  computeStageProfilerSample,
  type BridgeMode,
} from "./bridge-client.js";
import {
  computeStageMorePopoverLayout,
  resolveStageHudDensity,
} from "./creator-craft/index.js";
import { getSelectedObjectAssetSlot, getSelectedObjectTuningKeys } from "./creator-flow.js";
import { el } from "./dom.js";
import { tr, tt } from "./i18n/runtime-locale.js";
import { createSlotAdoptionController } from "./slot-adoption/index.js";
import { SingleStageController } from "./stage-controller.js";
import { createViewportProjectionSync } from "./stage/viewport-projection.js";
import { StageClipRecorder, type StageClip, type StageClipFrameSessionAdapter } from "./stage-recorder.js";
import type { StageRecordingAudio } from "./stage-recording-audio.js";
import { StageAnnotatorController, type AnnotatorTool } from "./stage-annotator.js";
import { createStagePointEditController } from "./stage-point-edit.js";
import { SceneInspectorController, type SceneInspectSnapshot } from "./scene-inspector.js";
import {
  ClipTrimmerController,
  encodeUint8ArrayToBase64,
  MAX_CLIP_IMPORT_BYTES,
  MIN_TRIM_SECONDS,
  probeClipMetadata,
  verifyWebmEbmlHeader,
  type ClipTrimmerSnapshot,
} from "./clip-composer.js";
import { isPortraitSkeleton } from "./template-catalog.js";
import { buildRuntimeConsoleRepairPrompt } from "./turn-diagnosis.js";
import type {
  DraftPreviewRequest,
  LanPreviewSessionInfo,
  PreviewSessionInfo,
  ProjectedStageObject,
  StageProfilerHealth,
  StageProfilerSample,
  StageViewportPreset,
  StudioProjectSnapshot,
} from "./types.js";

export const STAGE_VIEWPORT_PRESETS = [
  { id: "desktop-16x9", label: "16:9 桌面" },
  { id: "mobile-9x16", label: "9:16 竖屏手机" },
  { id: "mobile-landscape", label: "16:9 横屏手机 (667×375)" },
  { id: "square-1x1", label: "1:1 方形" },
] as const;

export function isStageViewportPreset(value: string): value is StageViewportPreset {
  return (
    value === "desktop-16x9" ||
    value === "mobile-9x16" ||
    value === "mobile-landscape" ||
    value === "square-1x1"
  );
}

export function formatQrSvgDataUrl(qrSvg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrSvg)}`;
}

export function extractLanHostLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname || rawUrl;
  } catch {
    return rawUrl;
  }
}

export function resolveLanQrSvgForUrl(
  info: { url: string; qrSvg: string; qrSvgByUrl?: Record<string, string> },
  targetUrl: string,
): string | null {
  const mapped = info.qrSvgByUrl?.[targetUrl];
  if (typeof mapped === "string" && mapped.trim().length > 0) {
    return mapped;
  }
  return targetUrl === info.url ? info.qrSvg : null;
}

export function isLanSessionExpired(
  info: { active: boolean; expiresAt?: string } | null | undefined,
  nowMs = Date.now(),
): boolean {
  if (!info || !info.active) return true;
  const expMs = Date.parse(info.expiresAt ?? "");
  return !Number.isFinite(expMs) || expMs <= nowMs;
}

export function formatLanExpiryLabel(expiresAt?: string, nowMs = Date.now()): string {
  if (!expiresAt) return tr("30 分钟后自动关闭", "Auto-closes in 30 min");
  const expMs = Date.parse(expiresAt);
  if (!Number.isFinite(expMs)) return tr("30 分钟后自动关闭", "Auto-closes in 30 min");
  const remainingMs = expMs - nowMs;
  if (remainingMs <= 0) return tr("链接已过期，请重新生成", "Link expired — generate again");
  if (remainingMs < 60_000) return tr("不足 1 分钟后自动关闭", "Auto-closes in <1 min");
  const mins = Math.ceil(remainingMs / 60_000);
  return tr(`${mins} 分钟后自动关闭`, `Auto-closes in ${mins} min`);
}

export function isNoLanAddressError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /non-loopback|ipv4|network interface|no usable|lan address|无可用.*地址|ENETUNREACH|EADDRNOTAVAIL/i.test(msg);
}

export function isValidFullSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/i.test(value);
}

export interface VerifiedSealedStageTarget {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly revision: number;
  readonly casVersion: number;
  readonly artifactDigestHex: string;
  readonly artifactDigestLabel: string;
  readonly abSide: "A" | "B" | null;
  readonly seed?: number;
  readonly sceneId?: string;
}

export type SharedStageTargetBlockKind =
  | "no_project"
  | "project_switching"
  | "needs_repair"
  | "sync_pending"
  | "busy"
  | "ab_compare"
  | "historical_revision"
  | "unsealed_draft_preview"
  | "creator_session_degraded"
  | "dirty_draft"
  | "blank_project"
  | "preset_demo"
  | "ai_preview_pending"
  | "mount_mismatch"
  | "digest_mismatch";

export type SharedStageTargetEvaluation =
  | { readonly kind: "ready"; readonly target: VerifiedSealedStageTarget }
  | {
      readonly kind: SharedStageTargetBlockKind;
      readonly revision: number | null;
      readonly mountedRevision: number | null;
      readonly mountedIsPrebuiltSample: boolean;
      readonly nextRevision: number | null;
      readonly abState?: {
        readonly revA: number;
        readonly revB: number;
        readonly showing: "A" | "B";
      } | null;
      readonly canBootstrapV1?: boolean;
    };

export interface CloudPublishHandoffContext {
  readonly source: "lan_qr_quick_link";
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly revision: number;
  readonly casVersion: number;
  readonly artifactDigestHex: string;
  readonly artifactDigestLabel: string;
}

export interface EvaluateSealedStageTargetInput {
  readonly snapshot: StudioProjectSnapshot | null;
  readonly projectSwitching: boolean;
  readonly isSyncPending: boolean;
  readonly isAnyWriteRunning: boolean;
  readonly abState: {
    readonly active: boolean;
    readonly revA: number;
    readonly revB: number;
    readonly showing: "A" | "B";
  } | null;
  readonly mountedPreview: PreviewSessionInfo | null;
  readonly hasDraftRequest: boolean;
  readonly creatorSessionDegraded: boolean;
  readonly hasUnsavedLiveDraft: boolean;
  readonly aiPreviewPending: boolean;
  readonly canBootstrapV1: boolean;
  readonly allowDeveloperExplicitRevision?: boolean;
  readonly hasExplicitHistoricalSelection?: boolean;
  readonly isPreviewSelectionPending?: boolean;
}

export function evaluateSealedStageTargetSnapshot(
  input: EvaluateSealedStageTargetInput,
): SharedStageTargetEvaluation {
  const { snapshot: snap, mountedPreview: mounted, abState: ab } = input;
  const allowDevExplicit = Boolean(input.allowDeveloperExplicitRevision);
  const blocked = (
    kind: SharedStageTargetBlockKind,
    extra?: {
      revision?: number | null;
      mountedRevision?: number | null;
      mountedIsPrebuiltSample?: boolean;
      nextRevision?: number | null;
      abState?: { readonly revA: number; readonly revB: number; readonly showing: "A" | "B" } | null;
      canBootstrapV1?: boolean;
    },
  ): SharedStageTargetEvaluation => ({
    kind,
    revision: extra?.revision ?? snap?.pointers.previewRev ?? null,
    mountedRevision: extra?.mountedRevision ?? mounted?.revision ?? null,
    mountedIsPrebuiltSample: extra?.mountedIsPrebuiltSample ?? Boolean(mounted?.isPrebuiltSample),
    nextRevision: extra?.nextRevision ?? null,
    ...(extra?.abState !== undefined ? { abState: extra.abState } : {}),
    ...(extra?.canBootstrapV1 !== undefined ? { canBootstrapV1: extra.canBootstrapV1 } : {}),
  });

  if (!snap) return blocked("no_project", { revision: null, mountedRevision: null });
  if (input.projectSwitching) return blocked("project_switching");
  if (snap.needsRepair) return blocked("needs_repair");
  if (input.isSyncPending) return blocked("sync_pending");
  if (snap.busyByOtherProcess || Boolean(snap.activeTurn) || input.isAnyWriteRunning) {
    return blocked("busy");
  }
  if (ab?.active && !allowDevExplicit) {
    return blocked("ab_compare", { abState: { revA: ab.revA, revB: ab.revB, showing: ab.showing } });
  }
  if (Boolean(mounted?.isDraft || mounted?.candidateId || input.hasDraftRequest)) {
    return blocked("unsealed_draft_preview");
  }
  if (input.creatorSessionDegraded) {
    return blocked("creator_session_degraded");
  }
  if (
    !ab?.active && input.hasUnsavedLiveDraft &&
    (snap.pointers.previewRev !== null || (snap.project.skeletonId !== "blank" && Boolean(mounted)))
  ) {
    const nextRev = Math.max(0, ...snap.revisions.map((r) => r.revision)) + 1;
    return blocked("dirty_draft", {
      revision: snap.pointers.previewRev,
      nextRevision: nextRev,
    });
  }
  const rev = ab?.active ? (ab.showing === "A" ? ab.revA : ab.revB) : snap.pointers.previewRev;
  if (rev === null) {
    if (snap.project.skeletonId === "blank") {
      return blocked("blank_project", { revision: null });
    }
    return blocked("preset_demo", {
      revision: null,
      canBootstrapV1: input.canBootstrapV1,
    });
  }
  if (input.aiPreviewPending) {
    return blocked("ai_preview_pending", { revision: rev });
  }
  if (
    !mounted ||
    input.isPreviewSelectionPending ||
    mounted.projectSessionId !== snap.projectSessionId ||
    mounted.isPrebuiltSample ||
    mounted.revision === null ||
    (ab?.active && mounted.revision !== rev)
  ) {
    return blocked("mount_mismatch", {
      revision: rev,
      mountedRevision: mounted?.revision ?? null,
      mountedIsPrebuiltSample: Boolean(mounted?.isPrebuiltSample),
    });
  }
  let targetRev = rev;
  if (mounted.revision !== rev) {
    if (!allowDevExplicit || !input.hasExplicitHistoricalSelection) {
      return blocked("historical_revision", {
        revision: rev,
        mountedRevision: mounted.revision,
        mountedIsPrebuiltSample: false,
      });
    }
    targetRev = mounted.revision;
  }
  const ledgerRecord = snap.revisions.find((r) => r.revision === targetRev);
  const ledgerHex = ledgerRecord?.artifactDigestHex;
  const ledgerLabel = ledgerRecord?.artifactDigestLabel;
  const mountHex = mounted.artifactDigestHex;
  const mountLabel = mounted.artifactDigestLabel;
  if (
    !ledgerRecord ||
    !isValidFullSha256Hex(ledgerHex) ||
    !ledgerLabel ||
    !isValidFullSha256Hex(mountHex) ||
    mountHex.toLowerCase() !== ledgerHex.toLowerCase() ||
    (mountLabel && mountLabel !== ledgerLabel)
  ) {
    return blocked("digest_mismatch", {
      revision: targetRev,
      mountedRevision: mounted.revision,
      mountedIsPrebuiltSample: false,
    });
  }
  const seed = mounted.seed;
  const sceneId = typeof mounted.sceneId === "string" ? mounted.sceneId.trim() : "";
  return {
    kind: "ready",
    target: {
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      revision: targetRev,
      casVersion: snap.pointers.casVersion,
      artifactDigestHex: ledgerHex.toLowerCase(),
      artifactDigestLabel: ledgerLabel,
      abSide: ab?.active ? ab.showing : null,
      ...(typeof seed === "number" && Number.isFinite(seed) ? { seed } : {}),
      ...(sceneId ? { sceneId } : {}),
    },
  };
}

interface DeferredAbCommit {
  reqSeq: number;
  revA: number;
  revB: number;
  side: "A" | "B";
  seed: number;
  sceneId: string;
  displayedConfigValues: Record<string, number | boolean>;
}

export function shouldReplayCommittedDraftPatches(params: {
  abActive: boolean;
  isCandidatePreview: boolean;
  bridgeConnected: boolean;
  viewingWorkspaceRevision: boolean;
  aiPreviewPending: boolean;
}): boolean {
  if (params.abActive || params.isCandidatePreview || !params.bridgeConnected) {
    return false;
  }
  return params.viewingWorkspaceRevision || !params.aiPreviewPending;
}

export function formatDeferredPreviewFailureMessage(
  err: unknown,
  isCandidate: boolean,
  restoredPrevious: boolean,
): string {
  const raw = err instanceof Error ? err.message : String(err);
  let detail = raw;
  if (/did not draw a ready frame/i.test(raw)) {
    detail = tr("新画面首帧加载超时（可能资源较大或初始化卡住）", "First frame timed out (large assets or stuck initialization)");
  } else if (/encountered a runtime error/i.test(raw)) {
    const extra = raw.replace(/^Candidate encountered a runtime error:?\s*/i, "").trim();
    detail = extra ? tr(`运行期报错：${extra}`, `Runtime error: ${extra}`) : tr("新画面触发运行期报错", "New preview triggered a runtime error");
  } else if (/iframe load timed out/i.test(raw)) {
    detail = tr("预览页面加载超时", "Preview page timed out");
  } else if (/iframe failed to load/i.test(raw)) {
    detail = tr("预览页面加载失败", "Preview page failed to load");
  } else if (/mount confirmation was rejected/i.test(raw)) {
    detail = tr("预览已过期或被替换，请重新试用", "Preview expired or was superseded — please try again");
  }
  const prefix = isCandidate ? tr("候选预览切换失败", "Candidate preview switch failed") : tr("草稿预览失败", "Draft preview failed");
  return restoredPrevious
    ? tr(`${prefix}：${detail}，已保留上一个可用预览`, `${prefix}: ${detail}. Kept previous working preview.`)
    : tr(`${prefix}：${detail}`, `${prefix}: ${detail}`);
}

interface LiveDraftRequest extends LiveGrowthMountCandidateOptions {
  fail: (reason: LiveMountFailure) => void;
}

export interface StartDraftPreviewOptions {
  live?: LiveDraftRequest;
  captureFreeze?: boolean;
  muted?: boolean;
  isLiveGrowth?: boolean;
  canSwap?: () => boolean;
  signal?: AbortSignal;
}

interface PreviewMountOptions {
  live?: LiveDraftRequest;
  projectSessionId?: string;
  revision?: number;
  candidateId?: string;
  seed?: number;
  sceneId?: string;
  captureFreeze?: boolean;
  muted?: boolean;
  isLiveGrowth?: boolean;
  canSwap?: () => boolean;
  signal?: AbortSignal;
  settleCandidate?: (accept: boolean) => Promise<boolean>;
  restorePreviousPreview?: (previous: PreviewSessionInfo) => Promise<PreviewSessionInfo | null>;
  deferStageCommit?: boolean;
  requireFreezeFrame?: boolean;
  requireFrameReady?: boolean;
  resumeDraft?: () => Promise<PreviewSessionInfo | null>;
  preview?: PreviewSessionInfo;
  abCommit?: DeferredAbCommit;
}

interface DeferredMountRequest extends PreviewMountOptions {
  validateLiveTarget?: () => boolean;
  requestSeq: number;
  projectSessionId: string;
  deferredHostLease?: boolean;
  cancelled?: boolean;
  explicitHistoricalSelection?: boolean;
}

interface ActiveStageRecording {
  recorder: StageClipRecorder | null;
  audio: StageRecordingAudio | null;
  preview: PreviewSessionInfo;
  projectId: string;
  projectSessionId: string;
  projectName: string;
  started: boolean;
  finalizing: Promise<void> | null;
}

type PreviewStageContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "projects" | "revisions" | "settings" | "shell" | "stage"
  | "state" | "stream" | "tuning" | "turns"
> & Partial<Pick<WorkbenchAppContext, "creatorSession" | "exporter" | "objectInspector" | "liveGrowth" | "uiMode">>;

export function createPreviewStage(context: PreviewStageContext) {
  const { dom, desktop, stage, shell, state } = context;
  stage.bridge.setRecordingAudioEpochSource(() => stage.getMountGeneration());

  const {
    shell: shellState,
    project: projectState,
    stage: stageState,
    tuning: tuningState,
  } = state;

  const localState = {
    pickMode: false,
    consoleOpen: false,
    consoleDetailsOpen: false,
    consoleFilter: "all" as "all" | "error" | "warn" | "log",
    mountRequestSeq: 0,
    lanPreviewSeq: 0,
    pendingMount: null as DeferredMountRequest | null,
    draftRequest: null as DeferredMountRequest | null,
    abRequestSeq: 0,
    diagnosticsOpen: false,
    stageRecordingSec: 0,
    viewportPreset: "desktop-16x9" as StageViewportPreset,
    profilerSample: null as StageProfilerSample | null,
    profilerProjectSessionId: null as string | null,
    annotatorOpen: false,
    annotatorDrawing: false,
    annotatorGeneration: 0,
    inspectorOpen: false,
    stageTransitioning: false,
    clipExportBusy: false,
    pendingReselectEntityId: null as string | null,
  };

  let lastRecordedClip: { projectSessionId: string; clip: StageClip } | null = null;
  let activeStudioClip: { projectSessionId: string; clip: StageClip } | null = null;
  let clipVideoObjectUrl: string | null = null;
  let clipPlaybackFrame: number | null = null;
  let clipTrimmer: ClipTrimmerController | null = null;
  let clipImportGen = 0;
  let clipImportAbort: AbortController | null = null;
  let clipExportSeq = 0;
  let clipExportAbort: AbortController | null = null;

  const annotator = new StageAnnotatorController({
    onChange: () => {
      renderAnnotatorCanvas();
      syncAnnotatorToolbarState();
    },
  });

  const pointEdit = createStagePointEditController({
    overlay: dom.pointEditOverlay,
    frameCanvas: dom.pointEditFrameCanvas,
    selectionBox: dom.pointEditSelection,
    hintText: dom.pointEditHintText,
    cancelButton: dom.btnPointEditCancel,
    toggleButton: dom.btnStagePointEdit,
    wantsCleanReference: () => projectState.snapshot?.project.engineId === "three-3d",
    stageFrameBox: dom.stageFrameBox,
    stageFrame: dom.stageFrame,
    getProjectSessionId: () => projectState.snapshot?.projectSessionId ?? null,
    isProjectSwitching: () => projectState.projectSwitching,
    // A floating Tuning drawer keeps the same interactive game frame mounted.
    getActiveTab: () => isLiveStageUnderlayVisible() ? "game" : shellState.activeTab,
    getMountGeneration: () => stage.getMountGeneration(),
    getCurrentPreview: () => stage.getCurrentPreview(),
    readBridgeFrame: () => stage.bridge.readPointEditFrame(),
    pickBridgeObject: (normX, normY, frame) => stage.bridge.pick(normX, normY, frame),
    captureStageFrame: async (rect) => {
      // Allow the stage-only visibility change to reach the compositor.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      if (!dom.stageFrameBox.classList.contains("point-edit-capturing")) return { dataUrl: null };
      return desktop.captureStageFrame({ rect, clipInside: true });
    },
    onBeforeOpen: () => {
      closeStageAnnotator();
      setPickMode(false);
      slotAdoption.closePopover();
      setStageMoreOpen(false);
    },
    onActiveChange: (active) => {
      dom.stagePane.classList.toggle("point-edit-active", active);
      context.liveGrowth?.refreshStageAvailability?.();
    },
    onAttachSample: (result) => {
      const attached = context.turns.attachPointEditSample(result);
      if (!attached.ok) {
        shell.showToast(attached.reason, 3200);
        return false;
      }
      clearSelectionUi();
      if (shellState.activeTab === "tuning" && stageState.creatorTarget?.tab === "tuning" && stageState.creatorTarget.attachmentId) {
        shell.setActiveTab("game");
      }
      return true;
    },
    showToast: (msg, durationMs) => shell.showToast(msg, durationMs),
  });

  const sceneInspector = new SceneInspectorController({
    getProjection: () => stage.bridge.getLastProjection(),
    getBridgeMode: () => stage.getBridgeMode(),
    getEngineId: () => projectState.snapshot?.project.engineId ?? "phaser-2d",
    getFallbackFps: () => localState.profilerSample?.fps ?? undefined,
    requestProjection: () => stage.bridge.requestProjection(),
    onSelectNode: (nodeId) => {
      const preview = stage.getCurrentPreview();
      void stage.bridge.select(nodeId).then((selectedId) => {
        if (!selectedId || !preview || stage.getCurrentPreview() !== preview ||
            !studioOwnsSession(preview.projectSessionId)) return;
        const matched = stage.bridge.getLastProjection()?.objects.find((o) => o.objectId === selectedId);
        if (matched) renderSelectedObjectUi(matched);
      });
    },
    onSnapshot: (snapshot) => {
      if (isSceneInspectorVisible()) {
        renderSceneInspectorView(snapshot);
      }
    },
    pollIntervalMs: 600,
  });

  const slotAdoption = createSlotAdoptionController({
    appWindow: dom.appWindow,
    stageFrameBox: dom.stageFrameBox,
    selectionChip: dom.selectionChip,
    btnSelAsset: dom.btnSelAsset,
    composerSelectionChip: dom.composerSelectionChip,
    btnClearComposerSelection: dom.btnClearComposerSelection,
    composerAttachmentsRow: dom.composerAttachmentsRow,
    chatScroll: dom.chatScroll,
    desktop,
    stage,
    state,
    ...(context.creatorSession ? { creatorSession: context.creatorSession } : {}),
    t: (key, params) => context.settings.t(key, params),
    isAnyWriteRunning: () => shell.isAnyWriteRunning(),
    isSyncPendingSnapshot: (snap) => shell.isSyncPendingSnapshot(snap),
    showToast: (msg, durationMs) => shell.showToast(msg, durationMs),
    updateStatusChrome: () => shell.updateStatusChrome(),
    refreshSnapshot: (projectSessionId) => context.projects.refreshSnapshot(projectSessionId),
    ensureTemplateV1ForAction: (snap) => context.projects.ensureTemplateV1ForAction(snap),
    mountPreviewRevision: (mountOpts) => mountPreviewRevision(mountOpts),
    onOpenAssetsWorkshop: () => jumpToSelectedObject("assets"),
    onAfterMutationSync: () => {
      context.tuning.syncDraftFromSnapshot();
      context.assets.renderAssetsPanel();
      context.revisions.renderVersionPopover();
      context.stream.renderStream();
      shell.updateStatusChrome();
    },
    onReselectEntityAfterMount: (entityId) => {
      if (stage.getBridgeMode() !== "connected") return;
      const matched = stage.getLastProjection()?.objects.find((o) => o.objectId === entityId);
      if (matched) {
        localState.pendingReselectEntityId = null;
        void stage.bridge.select(entityId);
        renderSelectedObjectUi(matched);
      } else {
        localState.pendingReselectEntityId = entityId;
        void stage.bridge.requestProjection();
      }
    },
    isImageGenReady: () => Boolean(context.settings.getEffectiveMediaCapabilities().imageAvailable && context.settings.isAiReady()),
  });

  function readStageFrameCssRect(): { x: number; y: number; width: number; height: number } | null {
    const rect = dom.stageFrameBox.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  }

  function watchStageCaptureRect(captureId: string): () => void {
    let pendingFrame: number | null = null;
    let lastRect = "";
    const sendRect = () => {
      pendingFrame = null;
      const rect = readStageFrameCssRect();
      const key = JSON.stringify(rect);
      if (key === lastRect) return;
      lastRect = key;
      void desktop.updateStageFrameCaptureRect?.({ captureId, rect }).catch(() => {});
    };
    const schedule = () => {
      pendingFrame ??= requestAnimationFrame(sendRect);
    };
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(schedule) : null;
    observer?.observe(dom.stageFrameBox);
    observer?.observe(dom.stagePane);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    document.addEventListener("fullscreenchange", schedule);
    sendRect();
    return () => {
      observer?.disconnect();
      if (pendingFrame !== null) cancelAnimationFrame(pendingFrame);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
      document.removeEventListener("fullscreenchange", schedule);
    };
  }

  function renderAnnotatorCanvas(): void {
    if (!localState.annotatorOpen) return;
    const snap = annotator.getSnapshot();
    if (snap.imageWidth <= 0 || snap.imageHeight <= 0) return;
    if (dom.stageAnnotatorCanvas.width !== snap.imageWidth || dom.stageAnnotatorCanvas.height !== snap.imageHeight) {
      dom.stageAnnotatorCanvas.width = snap.imageWidth;
      dom.stageAnnotatorCanvas.height = snap.imageHeight;
    }
    const ctx = dom.stageAnnotatorCanvas.getContext("2d");
    if (!ctx) return;
    annotator.renderToCanvas(ctx);
  }

  function syncAnnotatorToolbarState(): void {
    const snap = annotator.getSnapshot();
    dom.btnAnnUndo.disabled = !snap.canUndo;
    for (const btn of dom.annToolGroup.querySelectorAll<HTMLButtonElement>("[data-ann-tool]")) {
      btn.classList.toggle("active", btn.dataset.annTool === snap.tool);
    }
    for (const swatch of dom.annColorGroup.querySelectorAll<HTMLButtonElement>("[data-ann-color]")) {
      swatch.classList.toggle("active", swatch.dataset.annColor === snap.color);
    }
  }

  function syncStageFloatingHud(): void {
    const hud = document.getElementById("stage-floating-hud");
    if (!hud) return;
    const live = dom.liveGrowthTimeline && !dom.liveGrowthTimeline.classList.contains("hidden");
    hud.classList.toggle("hidden", !live && (localState.annotatorOpen || localState.pickMode));
    const width = hud.clientWidth || dom.stagePane.clientWidth;
    if (width > 0) {
      hud.dataset.hudDensity = resolveStageHudDensity(width);
    }
    if (dom.stageMorePopover.matches(":popover-open")) positionStageMorePopover();
  }

  function closeStageAnnotator(): void {
    const wasOpen = localState.annotatorOpen;
    localState.annotatorGeneration++;
    localState.annotatorOpen = false;
    localState.annotatorDrawing = false;
    dom.stageAnnotatorCanvas.classList.add("hidden");
    dom.stageAnnotatorToolbar.classList.add("hidden");
    dom.btnStageAnnotate.classList.remove("active");
    document.getElementById("btn-more-annotate")?.classList.remove("active");
    dom.stageAnnotatorCanvas.width = 0;
    dom.stageAnnotatorCanvas.height = 0;
    annotator.unbindSession();
    syncStageFloatingHud();
    if (wasOpen) context.liveGrowth?.refreshStageAvailability?.();
    if (wasOpen && isLiveStageUnderlayVisible() && shellState.activeTab === "game" &&
        !stageState.theatreMode && !stageState.stageFullscreen && !projectState.projectSwitching) {
      dom.stageFrame.focus({ preventScroll: true });
    }
  }

  function ownsAnnotation(projectSessionId: string, generation: number): boolean {
    return localState.annotatorGeneration === generation &&
      projectState.snapshot?.projectSessionId === projectSessionId &&
      !projectState.projectSwitching && !localState.stageTransitioning &&
      isLiveStageUnderlayVisible() &&
      shellState.activeTab === "game" && stage.getCurrentPreview() !== null &&
      annotator.isSessionCurrent(projectSessionId, generation);
  }

  async function openStageAnnotator(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !stage.getCurrentPreview() || localState.stageTransitioning ||
        projectState.projectSwitching) return;
    if (annotator.getSession()) {
      closeStageAnnotator();
      return;
    }
    slotAdoption.closePopover();
    pointEdit.cancel({ restoreFocus: false });
    if (shellState.activeTab === "tuning") {
      const genBeforeSwitch = ++localState.annotatorGeneration;
      shell.setActiveTab("game");
      await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
      const currentTab: string = shellState.activeTab;
      if (localState.annotatorGeneration !== genBeforeSwitch ||
          projectState.snapshot?.projectSessionId !== snap.projectSessionId ||
          localState.stageTransitioning || projectState.projectSwitching ||
          currentTab !== "game" || !stage.getCurrentPreview() ||
          annotator.getSession()) return;
    } else if (shellState.activeTab !== "game") {
      return;
    }
    const fixedSessionId = snap.projectSessionId;
    const gen = ++localState.annotatorGeneration;
    annotator.bindSession(fixedSessionId, gen);
    try {
      const dataUrl = await captureStageFreezeUrl();
      if (!ownsAnnotation(fixedSessionId, gen)) return;
      if (!dataUrl) {
        closeStageAnnotator();
        shell.showToast(tr("未能截取当前舞台画面，请确保游戏正在试玩页运行", "Could not capture the stage frame. Make sure the game is running in the Play tab."), 3000);
        return;
      }
      await annotator.loadBaseImage(dataUrl, {
        expectedSession: { projectSessionId: fixedSessionId, stageGeneration: gen },
      });
      if (!ownsAnnotation(fixedSessionId, gen)) return;
      localState.annotatorOpen = true;
      dom.stageAnnotatorCanvas.classList.remove("hidden");
      dom.stageAnnotatorToolbar.classList.remove("hidden");
      dom.btnStageAnnotate.classList.add("active");
      document.getElementById("btn-more-annotate")?.classList.add("active");
      setPickMode(false);
      syncStageFloatingHud();
      renderAnnotatorCanvas();
      syncAnnotatorToolbarState();
    } catch (err) {
      if (!ownsAnnotation(fixedSessionId, gen)) return;
      closeStageAnnotator();
      shell.showToast(tr(`启动画圈标注失败：${err instanceof Error ? err.message : String(err)}`, `Failed to start annotation: ${err instanceof Error ? err.message : String(err)}`), 3200);
    }
  }

  async function exportAnnotationToComposer(autoSend: boolean): Promise<void> {
    const snap = projectState.snapshot;
    const session = annotator.getSession();
    if (!snap || !session || !localState.annotatorOpen ||
        !ownsAnnotation(session.projectSessionId, session.stageGeneration)) return;
    try {
      const pngDataUrl = await annotator.exportAnnotatedPngDataUrl({ expectedSession: session });
      if (!ownsAnnotation(session.projectSessionId, session.stageGeneration)) return;
      const attached = context.turns.addComposerDataUrlAttachment(pngDataUrl, "stage-annotation.png");
      if (!attached.ok) {
        shell.showToast(attached.reason, 3200);
        return;
      }
      closeStageAnnotator();
      if (autoSend) {
        if (!dom.composerInput.value.trim()) {
          context.turns.setComposerPromptText(
            tr("请根据我画圈标注的位置优化当前游戏画面与交互体验。", "Please polish the game visuals and interactions at the annotated areas."),
            false,
          );
        }
        await context.turns.handleComposerSubmit();
      } else {
        shell.showToast(tr("已将画圈标注图附加到对话输入框", "Annotated screenshot attached to chat input"), 2400);
        dom.composerInput.focus();
      }
    } catch (err) {
      if (ownsAnnotation(session.projectSessionId, session.stageGeneration)) {
        shell.showToast(tr(`导出标注图失败：${err instanceof Error ? err.message : String(err)}`, `Failed to export annotation: ${err instanceof Error ? err.message : String(err)}`), 3400);
      }
    }
  }

  function handleAnnotatorUndo(redo: boolean): boolean {
    if (shell.getSurface && shell.getSurface() !== "workspace") return false;
    if (!localState.annotatorOpen) return false;
    if (redo) annotator.redo();
    else annotator.undo();
    return true;
  }

  const inspectorRows = new Map<string, {
    button: HTMLButtonElement;
    label: HTMLSpanElement;
    kind: HTMLSpanElement;
  }>();
  const inspectorEmpty = document.createElement("div");
  inspectorEmpty.className = "console-empty";
  let inspectorDetailKey = "";
  let inspectorRefreshFrame: number | null = null;

  function isSceneInspectorVisible(): boolean {
    if (shell.getSurface && shell.getSurface() !== "workspace") return false;
    return localState.inspectorOpen && !localState.stageTransitioning &&
      !stageState.stageFullscreen && !projectState.projectSwitching &&
      shellState.activeTab === "game" && stage.getCurrentPreview() !== null;
  }

  function renderSceneInspectorView(snapshot: SceneInspectSnapshot): void {
    const meta = [
      tr(`场景：${snapshot.sceneName || "--"}`, `Scene: ${snapshot.sceneName || "--"}`),
      tr(`对象：${snapshot.entityCount}`, `Objects: ${snapshot.entityCount}`),
      snapshot.fps !== undefined ? `${snapshot.fps.toFixed(1)} FPS` : null,
    ].filter(Boolean).join(" · ");
    if (dom.inspectorSceneMeta.textContent !== meta) dom.inspectorSceneMeta.textContent = meta;

    const tree = sceneInspector.getTreeRows();
    const visibleIds = new Set(tree.map(({ node }) => node.objectId));
    const focused = document.activeElement instanceof HTMLButtonElement &&
      dom.inspectorNodeList.contains(document.activeElement) ? document.activeElement : null;
    for (const [id, row] of inspectorRows) {
      if (visibleIds.has(id)) continue;
      row.button.remove();
      inspectorRows.delete(id);
    }

    if (tree.length > 0) {
      inspectorEmpty.remove();
      for (const [index, { node, depth }] of tree.entries()) {
        const id = node.objectId;
        let row = inspectorRows.get(id);
        if (!row) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "inspector-node-btn";
          const label = document.createElement("span");
          const kind = document.createElement("span");
          kind.className = "inspector-node-kind";
          button.append(label, kind);
          button.addEventListener("click", () => { sceneInspector.selectNode(id); });
          row = { button, label, kind };
          inspectorRows.set(id, row);
        }
        if (row.label.textContent !== node.label) row.label.textContent = node.label;
        if (row.kind.textContent !== node.kind) row.kind.textContent = node.kind;
        row.button.classList.toggle("selected", node.selected);
        const indent = String(Math.min(depth, 8));
        if (row.button.style.getPropertyValue("--inspector-node-depth") !== indent) {
          row.button.style.setProperty("--inspector-node-depth", indent);
        }
        const atIndex = dom.inspectorNodeList.children.item(index);
        if (atIndex !== row.button) dom.inspectorNodeList.insertBefore(row.button, atIndex);
      }
      if (focused?.isConnected && document.activeElement !== focused) focused.focus({ preventScroll: true });
    } else {
      const message = snapshot.error === "legacy_unavailable"
        ? tr("当前运行的游戏未接入 VoxaGame 桥接协议，暂不支持实时场景对象树。", "This game does not implement the VoxaGame bridge protocol; live scene hierarchy is unavailable.")
        : snapshot.nodes.length === 0
          ? tr("当前场景暂无上报的可检视对象。", "No inspectable objects reported in the current scene.")
          : tr("没有匹配筛选条件的对象。", "No objects match the current filter.");
      if (inspectorEmpty.textContent !== message) inspectorEmpty.textContent = message;
      if (!inspectorEmpty.isConnected) dom.inspectorNodeList.appendChild(inspectorEmpty);
    }

    const selected = snapshot.nodes.find((node) => node.objectId === snapshot.selectedNodeId);
    const detailKey = JSON.stringify([snapshot.error, selected]);
    if (detailKey === inspectorDetailKey) return;
    inspectorDetailKey = detailKey;
    dom.inspectorNodeDetail.replaceChildren();
    dom.btnInspectorAskAi.disabled = !selected;
    if (snapshot.error === "legacy_unavailable") return;
    if (!selected) {
      const hint = document.createElement("div");
      hint.className = "console-empty";
      hint.textContent = tr(
        "点击左侧任意场景对象，查看实时坐标、可见性与属性并一键带入 AI 对话。",
        "Click any scene object on the left to inspect live coordinates, visibility, and properties, or send it to AI chat.",
      );
      dom.inspectorNodeDetail.appendChild(hint);
      return;
    }

    const addKv = (key: string, value: string) => {
      const row = document.createElement("div");
      row.className = "inspector-detail-kv";
      const label = document.createElement("span");
      label.textContent = key;
      const text = document.createElement("strong");
      text.textContent = value;
      row.append(label, text);
      dom.inspectorNodeDetail.appendChild(row);
    };

    addKv(tr("名称 / ID", "Name / ID"), `${selected.label} (${selected.objectId})`);
    addKv(tr("类型", "Type"), selected.kind);
    if (selected.parentId) addKv(tr("父对象", "Parent"), selected.parentId);
    addKv(tr("可见性", "Visibility"), selected.visible === null ? tr("未知", "Unknown") : selected.visible ? tr("可见", "Visible") : tr("隐藏", "Hidden"));
    if (selected.worldPos) {
      const { x, y, z } = selected.worldPos;
      addKv(tr("世界坐标", "World Pos"), z !== undefined ? `(${x}, ${y}, ${z})` : `(${x}, ${y})`);
    }
    if (selected.screenBounds) {
      const b = selected.screenBounds;
      addKv(tr("屏幕区域", "Screen Rect"), `${(b.x * 100).toFixed(1)}%, ${(b.y * 100).toFixed(1)}% · ${(b.w * 100).toFixed(1)}%×${(b.h * 100).toFixed(1)}%`);
    }
    for (const [key, value] of Object.entries(selected.props)) addKv(key, String(value));
  }

  function scheduleInspectorRefresh(): void {
    if (!isSceneInspectorVisible() || inspectorRefreshFrame !== null) return;
    inspectorRefreshFrame = requestAnimationFrame(() => {
      inspectorRefreshFrame = null;
      if (isSceneInspectorVisible()) sceneInspector.refresh();
    });
  }

  function syncSceneInspectorVisibility(): void {
    const visible = isSceneInspectorVisible();
    const wasVisible = !dom.stageInspectorDrawer.classList.contains("hidden");
    dom.stageInspectorDrawer.classList.toggle("hidden", !visible);
    dom.btnInspectorToggle.classList.toggle("active", visible);
    if (visible) {
      sceneInspector.startPolling();
      if (!wasVisible) {
        sceneInspector.refresh();
        void stage.bridge.requestProjection();
      }
    } else {
      sceneInspector.stopPolling();
      if (inspectorRefreshFrame !== null) cancelAnimationFrame(inspectorRefreshFrame);
      inspectorRefreshFrame = null;
    }
  }

  function setSceneInspectorOpen(open: boolean): void {
    localState.inspectorOpen = open;
    syncSceneInspectorVisibility();
  }

  function resetSceneInspector(): void {
    sceneInspector.reset();
    inspectorRows.clear();
    inspectorDetailKey = "";
    dom.inspectorFilterInput.value = "";
    dom.inspectorSceneMeta.textContent = "";
    dom.inspectorNodeList.replaceChildren();
    dom.inspectorNodeDetail.replaceChildren();
    dom.btnInspectorAskAi.disabled = true;
  }

  function setStageTheatreMode(enabled: boolean): void {
    if (enabled && !stage.getCurrentPreview()) return;
    if (stageState.theatreMode === enabled) return;
    if (enabled && stageState.stageFullscreen) {
      setStageFullscreen(false);
    }
    stageState.theatreMode = enabled;
    dom.appWindow.classList.toggle("stage-theatre", enabled);
    dom.btnExitTheatre.classList.toggle("hidden", !enabled);
    dom.btnTheatreToggle.classList.toggle("active", enabled);
    setStageMoreOpen(false);
    shell.updateStatusChrome();
  }

  function stopClipPlaybackMonitor(): void {
    if (clipPlaybackFrame !== null) cancelAnimationFrame(clipPlaybackFrame);
    clipPlaybackFrame = null;
  }

  function revokeClipVideoUrl(): void {
    stopClipPlaybackMonitor();
    if (!clipVideoObjectUrl) return;
    dom.clipStudioVideo.pause();
    dom.clipStudioVideo.removeAttribute("src");
    dom.clipStudioVideo.load();
    URL.revokeObjectURL(clipVideoObjectUrl);
    clipVideoObjectUrl = null;
  }

  function syncClipControls(snap: ClipTrimmerSnapshot): void {
    const maxDur = Math.max(MIN_TRIM_SECONDS, snap.durationSec);
    const disabled = !snap.loaded || localState.clipExportBusy || clipImportAbort !== null;
    dom.clipTrimStart.max = String(maxDur);
    dom.clipTrimEnd.max = String(maxDur);
    dom.clipTrimStart.value = String(snap.range.startSec);
    dom.clipTrimEnd.value = String(snap.range.endSec);
    dom.clipTrimStart.disabled = disabled;
    dom.clipTrimEnd.disabled = disabled;
    dom.clipTrimRangeLabel.textContent = tr(
      `${snap.range.startSec.toFixed(2)}s – ${snap.range.endSec.toFixed(2)}s（净长 ${snap.trimmedDurationSec.toFixed(2)}s）`,
      `${snap.range.startSec.toFixed(2)}s – ${snap.range.endSec.toFixed(2)}s (${snap.trimmedDurationSec.toFixed(2)}s trimmed)`,
    );
    dom.btnClipExportTrimmed.disabled = disabled;
    dom.btnClipExportTrailer.disabled = disabled;
  }

  function ensureClipTrimmer(): ClipTrimmerController {
    clipTrimmer ??= new ClipTrimmerController({ onChange: syncClipControls });
    return clipTrimmer;
  }

  function enforceClipPlaybackRange(restart = false): void {
    const video = dom.clipStudioVideo;
    const range = clipTrimmer?.getRange();
    if (!clipVideoObjectUrl || !range || video.readyState === 0) return;
    if (video.currentTime < range.startSec || (restart && video.currentTime >= range.endSec)) {
      video.currentTime = range.startSec;
    } else if (video.currentTime >= range.endSec) {
      video.pause();
      if (video.currentTime > range.endSec) video.currentTime = range.endSec;
    }
  }

  function monitorClipPlayback(): void {
    clipPlaybackFrame = null;
    enforceClipPlaybackRange();
    if (clipVideoObjectUrl && !dom.clipStudioVideo.paused) {
      clipPlaybackFrame = requestAnimationFrame(monitorClipPlayback);
    }
  }

  function showStudioClipPreview(clip: StageClip): void {
    revokeClipVideoUrl();
    clipVideoObjectUrl = URL.createObjectURL(clip.blob);
    dom.clipStudioVideo.src = clipVideoObjectUrl;
    dom.clipStudioVideo.classList.remove("hidden");
    dom.clipStudioEmptyHint.classList.add("hidden");
    dom.clipStudioStatus.textContent = tr(
      `已加载片段（${clip.durationSec.toFixed(2)}s，${Math.round(clip.blob.size / 1024)} KB）`,
      `Clip loaded (${clip.durationSec.toFixed(2)}s, ${Math.round(clip.blob.size / 1024)} KB)`,
    );
  }

  function loadClipIntoStudio(clip: StageClip, projectSessionId: string): void {
    activeStudioClip = { projectSessionId, clip };
    ensureClipTrimmer().loadClip(clip);
    showStudioClipPreview(clip);
  }

  function openClipStudioModal(): void {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || dom.clipStudioModal.classList.contains("open")) return;
    dom.clipStudioModal.classList.add("open");
    dom.clipStudioModal.setAttribute("aria-hidden", "false");
    if (!dom.clipTitleInput.value.trim()) dom.clipTitleInput.value = snap.project.name;
    if (!dom.clipEndInput.value.trim()) dom.clipEndInput.value = tr("使用 VoxaGame 创作 · 立即试玩", "Made with VoxaGame · Play Now");

    if (activeStudioClip?.projectSessionId === snap.projectSessionId) {
      showStudioClipPreview(activeStudioClip.clip);
      syncClipControls(ensureClipTrimmer().getSnapshot());
    } else if (lastRecordedClip?.projectSessionId === snap.projectSessionId) {
      loadClipIntoStudio(lastRecordedClip.clip, snap.projectSessionId);
    } else {
      dom.clipStudioVideo.classList.add("hidden");
      dom.clipStudioEmptyHint.classList.remove("hidden");
      dom.clipStudioStatus.textContent = tr("准备就绪（请先录制片段或导入本地 WebM）", "Ready (record a clip or import a local WebM)");
      syncClipControls(ensureClipTrimmer().getSnapshot());
    }
  }

  function cancelClipImport(): void {
    clipImportGen++;
    clipImportAbort?.abort();
    clipImportAbort = null;
  }

  function cancelClipExport(): void {
    clipExportSeq++;
    clipExportAbort?.abort();
    clipExportAbort = null;
    localState.clipExportBusy = false;
    if (clipTrimmer) syncClipControls(clipTrimmer.getSnapshot());
  }

  function closeClipStudioModal(): void {
    cancelClipImport();
    cancelClipExport();
    dom.clipStudioModal.classList.remove("open");
    dom.clipStudioModal.setAttribute("aria-hidden", "true");
    dom.clipStudioFileInput.value = "";
    revokeClipVideoUrl();
  }

  function studioOwnsSession(sessionId: string): boolean {
    return projectState.snapshot?.projectSessionId === sessionId && !projectState.projectSwitching &&
      dom.clipStudioModal.classList.contains("open");
  }

  async function importStudioClip(file: File): Promise<void> {
    const sessionId = projectState.snapshot?.projectSessionId;
    if (!sessionId || !studioOwnsSession(sessionId)) return;
    cancelClipImport();
    const gen = clipImportGen;
    const abort = new AbortController();
    clipImportAbort = abort;
    cancelClipExport();
    const ownsImport = () => gen === clipImportGen && studioOwnsSession(sessionId);
    dom.clipStudioStatus.textContent = tr("正在读取 WebM…", "Reading WebM…");
    try {
      if (file.size > MAX_CLIP_IMPORT_BYTES) throw new Error(tr("WebM 文件最大支持 40 MiB", "WebM file size limit is 40 MiB"));
      const header = new Uint8Array(await file.slice(0, 64).arrayBuffer());
      if (!ownsImport()) return;
      if (!verifyWebmEbmlHeader(header)) throw new Error(tr("所选文件不是有效的 WebM 视频", "Selected file is not a valid WebM video"));

      const { durationSec } = await probeClipMetadata(file, abort.signal);
      if (!ownsImport()) return;
      loadClipIntoStudio({ blob: file, durationSec, mimeType: "video/webm" }, sessionId);
    } catch (err) {
      if (!ownsImport()) return;
      const message = err instanceof Error ? err.message : String(err);
      dom.clipStudioStatus.textContent = tr(`读取视频失败：${message}`, `Failed to load video: ${message}`);
      shell.showToast(dom.clipStudioStatus.textContent, 3200);
    } finally {
      if (clipImportAbort === abort) {
        clipImportAbort = null;
        if (ownsImport() && clipTrimmer) syncClipControls(clipTrimmer.getSnapshot());
      }
    }
  }

  async function handleExportStudioClip(withCards: boolean): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !studioOwnsSession(snap.projectSessionId) || localState.clipExportBusy || clipImportAbort) return;
    const trimmer = ensureClipTrimmer();
    if (!trimmer.getSnapshot().loaded) return;
    if (typeof desktop.pickExportClipPath !== "function" || typeof desktop.saveStageClip !== "function") {
      shell.showToast(tr("当前桌面桥接暂不支持保存剪辑视频", "Saving trimmed clips is not supported by this desktop bridge"), 3000);
      return;
    }

    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const exportSeq = ++clipExportSeq;
    const abortController = new AbortController();
    clipExportAbort = abortController;
    const ownsExport = () => exportSeq === clipExportSeq && studioOwnsSession(fixedSessionId);
    localState.clipExportBusy = true;
    syncClipControls(trimmer.getSnapshot());
    dom.clipStudioStatus.textContent = withCards ? tr("正在离线合成预告片…", "Composing trailer offline…") : tr("正在导出裁剪片段…", "Exporting trimmed clip…");

    try {
      const titleText = dom.clipTitleInput.value.trim();
      const endText = dom.clipEndInput.value.trim();
      const composed = await trimmer.exportTrimmedWebm({
        signal: abortController.signal,
        ...(withCards && titleText ? { titleCard: { title: titleText, durationSec: 1.8 } } : {}),
        ...(withCards && endText ? { endCard: { title: endText, durationSec: 1.8 } } : {}),
        onProgress: (p) => {
          if (ownsExport()) {
            dom.clipStudioStatus.textContent = tr(
              `合成进度 ${Math.round(p.progress01 * 100)}%（${p.phase}）`,
              `Composing ${Math.round(p.progress01 * 100)}% (${p.phase})`,
            );
          }
        },
      });
      if (!ownsExport()) return;
      const slug = snap.project.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pressmake";
      const picked = await desktop.pickExportClipPath(`${slug}-${withCards ? "trailer" : "trimmed"}.webm`);
      if (!ownsExport()) return;
      if (picked.canceled) {
        dom.clipStudioStatus.textContent = tr("已取消保存", "Save cancelled");
        return;
      }
      const saved = await desktop.saveStageClip({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        outClipPath: picked.path,
        bytesBase64: encodeUint8ArrayToBase64(composed.bytes),
      });
      if (!ownsExport()) return;
      dom.clipStudioStatus.textContent = tr(
        `导出成功（${composed.durationSec.toFixed(2)}s，${Math.round(saved.bytes / 1024)} KB）`,
        `Exported (${composed.durationSec.toFixed(2)}s, ${Math.round(saved.bytes / 1024)} KB)`,
      );
      shell.showToast(
        tr(
          `已导出${withCards ? "宣传预告片" : "裁剪片段"}（${Math.round(saved.bytes / 1024)} KB）`,
          `Exported ${withCards ? "trailer" : "trimmed clip"} (${Math.round(saved.bytes / 1024)} KB)`,
        ),
        3600,
      );
    } catch (err) {
      if (ownsExport() && (err as Error)?.name !== "AbortError") {
        const msg = err instanceof Error ? err.message : String(err);
        dom.clipStudioStatus.textContent = tr(`导出失败：${msg}`, `Export failed: ${msg}`);
        shell.showToast(tr(`视频导出失败：${msg}`, `Video export failed: ${msg}`), 3600);
      }
    } finally {
      if (exportSeq === clipExportSeq) {
        clipExportAbort = null;
        localState.clipExportBusy = false;
        if (studioOwnsSession(fixedSessionId)) syncClipControls(trimmer.getSnapshot());
      }
    }
  }

  function renderWave3StageChrome(currentPreview: PreviewSessionInfo | null): void {
    const hasProject = Boolean(projectState.snapshot);
    const annotateDisabled = !currentPreview || projectState.projectSwitching;
    dom.btnStageAnnotate.disabled = annotateDisabled;
    dom.btnStageAnnotate.classList.toggle("active", localState.annotatorOpen);
    const btnMoreAnnotate = document.getElementById("btn-more-annotate") as HTMLButtonElement | null;
    if (btnMoreAnnotate) {
      btnMoreAnnotate.disabled = annotateDisabled;
      btnMoreAnnotate.classList.toggle("active", localState.annotatorOpen);
    }
    const btnPickToAnnotate = document.getElementById("btn-pick-to-annotate") as HTMLButtonElement | null;
    if (btnPickToAnnotate) btnPickToAnnotate.disabled = annotateDisabled;
    const btnSelAnnotate = document.getElementById("btn-sel-annotate") as HTMLButtonElement | null;
    if (btnSelAnnotate) btnSelAnnotate.disabled = annotateDisabled;
    pointEdit.syncButtonState(!annotateDisabled);
    dom.btnInspectorToggle.disabled = !currentPreview || projectState.projectSwitching;
    syncSceneInspectorVisibility();
    dom.btnClipStudio.disabled = !hasProject || projectState.projectSwitching;
    dom.btnTheatreToggle.disabled = !currentPreview || projectState.projectSwitching;
    dom.btnTheatreToggle.classList.toggle("active", stageState.theatreMode);
    slotAdoption.syncProjectSession(projectState.snapshot);
    if (shellState.activeTab === "game") {
      slotAdoption.resumeForActiveTab();
    }
  }

  let surfaceSuspendedAudio: { previewIdentity: string; prevMuted: boolean } | null = null;

  function previewIdentityFor(preview: PreviewSessionInfo | null): string | null {
    if (!preview) return null;
    return `${preview.projectSessionId}:${preview.revision ?? "draft"}:${preview.baseUrl}:${preview.bridgeNonce}`;
  }

  function suspendForBackgroundSurface(): void {
    viewportSync.reset();
    // Pause in-progress pointer stroke without calling closeStageAnnotator so
    // same-session annotation strokes and undo/redo stack survive parent hide.
    localState.annotatorDrawing = false;
    if (!localState.annotatorOpen && annotator.getSession()) {
      closeStageAnnotator();
    }
    setPickMode(false);
    pointEdit.cancel({ restoreFocus: false });
    cancelStageRecording();
    setStageMoreOpen(false);
    slotAdoption.pauseForInactiveTab();
    syncSceneInspectorVisibility();
    deferMountForInactiveTab();
    const activePreview = stage.getCurrentPreview();
    const identity = previewIdentityFor(activePreview);
    if (activePreview && identity) {
      if (stage.getBridgeMode() === "connected") {
        if (!surfaceSuspendedAudio || surfaceSuspendedAudio.previewIdentity !== identity) {
          surfaceSuspendedAudio = {
            previewIdentity: identity,
            prevMuted: stage.isPreviewMuted(),
          };
        }
        stage.setPreviewMuted(true);
      } else {
        // Legacy frames cannot be muted via the bridge. Keep the exact preview
        // descriptor so it can be mounted again without reopening the project.
        surfaceSuspendedAudio = null;
        const muted = stage.isPreviewMuted();
        void stage.unmount(dom.stageFrame).catch(() => {});
        if (!localState.pendingMount) {
          void mountPreviewRevision({ preview: activePreview, projectSessionId: activePreview.projectSessionId, muted });
        }
      }
    }
  }

  function resumeFromBackgroundSurface(): void {
    const activePreview = stage.getCurrentPreview();
    const identity = previewIdentityFor(activePreview);
    if (surfaceSuspendedAudio) {
      const suspended = surfaceSuspendedAudio;
      surfaceSuspendedAudio = null;
      if (identity && suspended.previewIdentity === identity && !suspended.prevMuted) {
        stage.setPreviewMuted(false);
      }
    }
    syncSceneInspectorVisibility();
    resumeDeferredMount();
  }

  function pauseWave3ForInactiveTab(): void {
    viewportSync.reset();
    closeStageAnnotator();
    pointEdit.cancel({ restoreFocus: false });
    slotAdoption.pauseForInactiveTab();
    syncSceneInspectorVisibility();
    if (stageState.theatreMode) setStageTheatreMode(false);
  }

  function resetWave3Tools(): void {
    cancelStageRecording();
    localState.pendingReselectEntityId = null;
    pauseWave3ForInactiveTab();
    slotAdoption.resetForProjectChange();
    setSceneInspectorOpen(false);
    resetSceneInspector();
    closeClipStudioModal();
    lastRecordedClip = null;
    activeStudioClip = null;
    dom.clipTitleInput.value = "";
    dom.clipEndInput.value = "";
    if (clipTrimmer) {
      clipTrimmer.dispose();
      clipTrimmer = null;
    }
  }

  function disposeWave3Tools(): void {
    clearLanExpiryTimer();
    resetLanCopyFeedback();
    discardDeferredMount();
    stage.dispose();
    resetWave3Tools();
    pointEdit.dispose();
    slotAdoption.dispose();
    sceneInspector.dispose();
  }

  function renderRecordingControl(currentPreview: PreviewSessionInfo | null): void {
    const recordingActive = Boolean(stageRecording?.started && !stageRecording.finalizing);
    const recordParent = stageRecording
      ? (stageState.stageFullscreen ? dom.btnExitFullscreen.parentElement! : dom.btnStageMore.parentElement!)
      : dom.stageMorePopover;
    if (dom.btnRecordClip.parentElement !== recordParent) {
      const before = recordParent === dom.stageMorePopover ? dom.btnConsoleToggle
        : stageState.stageFullscreen ? dom.btnExitFullscreen : dom.btnStageMore;
      recordParent.insertBefore(dom.btnRecordClip, before);
    }
    dom.btnRecordClip.disabled = projectState.projectSwitching || (stageRecording
      ? !recordingActive : !currentPreview);
    dom.btnRecordClip.classList.toggle("is-recording", recordingActive);
    dom.btnRecordClip.classList.toggle("fullscreen-record", Boolean(stageRecording && stageState.stageFullscreen));
    dom.btnRecordClip.textContent = recordingActive
      ? tr(`停止录制 · ${formatRecordingTimer(localState.stageRecordingSec)}`, `Stop · ${formatRecordingTimer(localState.stageRecordingSec)}`)
      : stageRecording?.finalizing
        ? tr("正在保存录屏…", "Saving clip…")
        : stageRecording
          ? tr("正在启动录屏…", "Starting recording…")
          : tr("录制", "Record");
    syncStageFloatingHud();
  }

  function releasePendingMount(): void {
    if (deferredMountFrame !== null) {
      window.cancelAnimationFrame(deferredMountFrame);
      deferredMountFrame = null;
    }
    const deferred = localState.pendingMount;
    if (!deferred) return;
    localState.pendingMount = null;
    void deferred.settleCandidate?.(false).catch(() => false);
  }

  function resumeDeferredMount(): void {
    const deferred = localState.pendingMount;
    if (!deferred || deferredMountFrame !== null) return;
    const frame = window.requestAnimationFrame(() => {
      if (deferredMountFrame !== frame) return;
      deferredMountFrame = null;
      if (localState.pendingMount !== deferred) return;
      if (!isCurrentMount(deferred) || deferred.cancelled || deferred.signal?.aborted) {
        releasePendingMount();
        return;
      }
      if (!hasUsableStageBox()) return;
      localState.pendingMount = null;
      const run = deferred.resumeDraft ? deferred.resumeDraft() : mountPreviewRequest(deferred);
      void run.catch((err) => {
        if (isCurrentMount(deferred) && !/superseded/i.test(String(err))) {
          shell.showToast(tr(`预览启动失败：${err instanceof Error ? err.message : String(err)}`, `Preview failed to start: ${err instanceof Error ? err.message : String(err)}`), 3600);
        }
      });
    });
    deferredMountFrame = frame;
  }

  function isLiveStageUnderlayVisible(): boolean {
    if (shell.getSurface && shell.getSurface() !== "workspace") return false;
    return (
      shellState.activeTab === "game" ||
      (shellState.activeTab === "tuning" &&
        !stage.getAbState()?.active &&
        dom.stagePane.classList.contains("is-tuning-floating"))
    );
  }

  function deferMountForInactiveTab(): void {
    if (isLiveStageUnderlayVisible()) return;
    if (mountingStage) {
      const { request, controller } = mountingStage;
      if (settlingDraft?.request === request) return;
      if (!request.isLiveGrowth && isCurrentMount(request)) {
        localState.pendingMount = request;
      }
      controller.abort();
    }
  }

  let stageRecording: ActiveStageRecording | null = null;

  let deferredMountFrame: number | null = null;
  let mountingStage: {
    request: DeferredMountRequest;
    controller: AbortController;
    result?: ReturnType<SingleStageController["mount"]>;
  } | null = null;
  let settlingDraft: { request: DeferredMountRequest; done: Promise<void> } | null = null;
  let pendingFormalMount: DeferredMountRequest | null = null;
  let pendingAbSelectionSeq: number | null = null;
  let explicitlyMountedHistory: PreviewSessionInfo | null = null;

  function hasUsableStageBox(): boolean {
    if (!isLiveStageUnderlayVisible()) return false;
    const rect = dom.stageFrameBox.getBoundingClientRect();
    return rect.width >= 16 && rect.height >= 16 && getComputedStyle(dom.stageFrameBox).visibility === "visible";
  }

  function applyStageViewportPreset(preset: StageViewportPreset): void {
    const portrait = preset === "mobile-9x16";
    localState.viewportPreset = preset;
    stageState.mobileAspect = portrait;
    dom.stageFrameBox.dataset.stagePreset = preset;
    dom.stageFrameBox.classList.toggle("mobile-aspect", portrait);
    dom.btnAspectToggle.classList.toggle("active", portrait);
    const aspectLabel = dom.btnAspectToggle.querySelector(".stage-hud-btn-label");
    if (aspectLabel) {
      aspectLabel.textContent = tt(portrait ? "stage.desktopViewBtn" : "stage.mobileViewBtn");
    }
    dom.diagStagePresetSelect.value = preset;
  }

  function applyStageAspectForSkeleton(skeletonId?: string): void {
    const portrait = isPortraitSkeleton(projectState.engineCatalog, skeletonId);
    applyStageViewportPreset(portrait ? "mobile-9x16" : "desktop-16x9");
  }

  const runtimeIssues = dom.stageMorePopover?.querySelector?.<HTMLButtonElement>("#btn-runtime-issues");
  const consoleDetails = dom.stageConsoleDrawer?.querySelector?.<HTMLButtonElement>("#btn-console-details");
  const consoleClose = dom.stageConsoleDrawer?.querySelector?.<HTMLButtonElement>("#btn-console-close");

  function canSendConsoleErrors(): boolean {
    const snap = projectState.snapshot;
    const preview = stage.getCurrentPreview();
    return Boolean(snap && preview && !localState.stageTransitioning && !snap.needsRepair &&
      preview.revision === snap.pointers.previewRev &&
      (!preview.projectSessionId || preview.projectSessionId === snap.projectSessionId) &&
      !projectState.projectSwitching && !snap.activeTurn && !snap.busyByOtherProcess &&
      !shell.isAnyWriteRunning() && !shell.isSyncPendingSnapshot(snap) && !stage.getAbState()?.active);
  }

  function renderStageConsoleDrawer(): void {
    const entries = stage.getConsoleEntries();
    const errCount = entries.filter((e) => e.level === "error").length;
    const warnCount = entries.filter((e) => e.level === "warn").length;
    const creator = !context.uiMode?.isDeveloperMode();
    const showIssues = creator && errCount > 0;
    if (runtimeIssues) {
      const label = showIssues ? tt("console.viewIssues", { count: errCount }) : "";
      runtimeIssues.classList.toggle("hidden", !showIssues);
      if (label !== runtimeIssues.textContent) {
        runtimeIssues.textContent = label;
        if (dom.stageMorePopover.classList.contains("open")) positionStageMorePopover();
      }
    }
    if (creator && !showIssues && localState.consoleOpen) {
      localState.consoleOpen = false;
      if (dom.stageConsoleDrawer.contains(document.activeElement)) dom.btnStageMore.focus({ preventScroll: true });
    }
    if (!localState.consoleOpen || !creator) localState.consoleDetailsOpen = false;
    const collapsed = creator && !localState.consoleDetailsOpen;
    runtimeIssues?.setAttribute("aria-expanded", String(localState.consoleOpen));
    dom.stageConsoleDrawer.classList.toggle("is-runtime-summary", creator);
    dom.stageConsoleDrawer.classList.toggle("is-collapsed", collapsed);
    consoleDetails?.setAttribute("aria-expanded", String(!collapsed));
    if (creator) dom.stageConsoleDrawer.setAttribute("aria-describedby", "console-summary");
    else dom.stageConsoleDrawer.removeAttribute("aria-describedby");

    dom.btnConsoleToggle.classList.toggle("active", localState.consoleOpen);
    dom.consoleErrBadge.textContent = String(errCount);
    dom.consoleErrBadge.classList.toggle("hidden", errCount === 0);
    dom.consoleWarnBadge.textContent = String(warnCount);
    dom.consoleWarnBadge.classList.toggle("hidden", warnCount === 0);
    dom.stageMoreErrBadge.textContent = String(errCount);
    dom.stageMoreErrBadge.classList.toggle("hidden", errCount === 0);
    dom.stageMoreWarnBadge.textContent = String(warnCount);
    dom.stageMoreWarnBadge.classList.toggle("hidden", warnCount === 0);
    const counts = [
      errCount ? tr(`${errCount} 条运行错误`, `${errCount} runtime error${errCount === 1 ? "" : "s"}`) : "",
      warnCount ? tr(`${warnCount} 条警告`, `${warnCount} warning${warnCount === 1 ? "" : "s"}`) : "",
    ].filter(Boolean);
    dom.btnStageMore.setAttribute("aria-label", [tr("更多舞台工具", "More stage tools"), ...counts].join(tr("，", ", ")));
    dom.stageConsoleDrawer.classList.toggle("hidden", !localState.consoleOpen);

    for (const pill of dom.consoleFilterPills.querySelectorAll<HTMLButtonElement>("[data-console-filter]")) {
      pill.classList.toggle("active", pill.dataset.consoleFilter === localState.consoleFilter);
    }

    dom.btnConsoleSendAi.disabled = !(errCount || warnCount) || !canSendConsoleErrors();

    if (!localState.consoleOpen || collapsed) {
      if (dom.stageConsoleList.childElementCount) dom.stageConsoleList.replaceChildren();
      return;
    }

    const filtered = entries.filter((e) => {
      if (localState.consoleFilter === "all") return true;
      if (localState.consoleFilter === "log") return e.level === "log" || e.level === "info";
      return e.level === localState.consoleFilter;
    });

    dom.stageConsoleList.replaceChildren();
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "console-empty";
      empty.textContent =
        entries.length === 0
          ? tr("当前预览无运行期日志或报错。", "No runtime logs or errors in this preview.")
          : tr("当前筛选条件下暂无日志。", "No logs match the current filter.");
      dom.stageConsoleList.appendChild(empty);
      return;
    }

    for (const item of filtered) {
      const row = document.createElement("div");
      row.className = `console-entry level-${item.level}`;

      const top = document.createElement("div");
      top.className = "console-entry-top";

      const timeEl = document.createElement("span");
      timeEl.className = "console-time";
      const parsed = new Date(item.timestamp);
      timeEl.textContent = Number.isNaN(parsed.getTime())
        ? ""
        : parsed.toTimeString().slice(0, 8);

      const lvlEl = document.createElement("span");
      lvlEl.className = "console-level-tag";
      lvlEl.textContent =
        item.level === "error"
          ? "ERR"
          : item.level === "warn"
            ? "WARN"
            : item.level === "info"
              ? "INFO"
              : "LOG";

      const msgEl = document.createElement("span");
      msgEl.className = "console-entry-msg";
      msgEl.textContent = item.message;

      top.append(timeEl, lvlEl, msgEl);

      if (item.filename) {
        const locEl = document.createElement("span");
        locEl.className = "console-entry-loc";
        const shortFile = item.filename.split("/").pop() ?? item.filename;
        locEl.textContent = `${shortFile}${item.lineno !== undefined ? `:${item.lineno}` : ""}${item.colno !== undefined ? `:${item.colno}` : ""}`;
        top.appendChild(locEl);
      }

      row.appendChild(top);

      if (item.stack) {
        const pre = document.createElement("pre");
        pre.className = "console-entry-stack";
        pre.textContent = item.stack;
        row.appendChild(pre);
      }

      dom.stageConsoleList.appendChild(row);
    }
    dom.stageConsoleList.scrollTop = dom.stageConsoleList.scrollHeight;
  }

  async function handleSendConsoleErrorsToAi(): Promise<void> {
    if (!localState.consoleOpen || !canSendConsoleErrors()) return;
    const prompt = buildRuntimeConsoleRepairPrompt(stage.getConsoleEntries());
    if (!prompt) {
      shell.showToast(tr("当前没有可发送给 AI 的报错或警告", "No errors or warnings to send to AI"));
      return;
    }
    if (!context.settings.isAiReady()) {
      shell.showToast(tr("请先连接 AI 引擎再发送运行期报错修复", "Connect an AI engine before sending runtime errors for repair"));
      void context.settings.openAiSettingsModal();
      return;
    }
    const errCount = stage.getConsoleEntries().filter((e) => e.level === "error").length;
    context.turns.setComposerMode("execute");
    context.stream.addNote(
      "user",
      tr(
        `修复运行期控制台报错（${errCount > 0 ? `${errCount} 条错误` : "运行期警告"}）`,
        `Fix runtime console issues (${errCount > 0 ? `${errCount} error${errCount === 1 ? "" : "s"}` : "runtime warnings"})`,
      ),
    );
    const generation = stage.getMountGeneration();
    await context.turns.runAiAgentTurn(prompt, {
      beforeSubmit: () => stage.getMountGeneration() === generation && !localState.stageTransitioning && !stage.getAbState()?.active,
    });
  }

  function positionStageMorePopover(): void {
    const anchor = dom.btnStageMore.getBoundingClientRect();
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    if (!anchor.width || !anchor.height || anchor.right <= 0 || anchor.left >= viewport.width ||
        anchor.bottom <= 0 || anchor.top >= viewport.height) {
      setStageMoreOpen(false);
      return;
    }
    const { width, height } = dom.stageMorePopover.getBoundingClientRect();
    const layout = computeStageMorePopoverLayout(anchor, { width, height }, viewport);
    dom.stageMorePopover.style.right = `${layout.right}px`;
    dom.stageMorePopover.style.top = `${layout.top}px`;
    dom.stageMorePopover.dataset.placement = layout.placement;
  }

  function setStageMoreOpen(open: boolean): void {
    dom.btnStageMore.setAttribute("aria-expanded", String(open));
    if (open) {
      dom.stageMorePopover.classList.add("open");
      dom.stageMorePopover.showPopover();
      positionStageMorePopover();
      const buttons = dom.stageMorePopover.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
      Array.from(buttons).find(button => button.getClientRects().length)?.focus({ preventScroll: true });
    } else {
      context.liveGrowth?.closeMilestonePopover();
      if (dom.stageMorePopover.matches(":popover-open")) {
        dom.stageMorePopover.hidePopover();
      }
      dom.stageMorePopover.classList.remove("open");
      delete dom.stageMorePopover.dataset.placement;
    }
  }

  function setStageFullscreen(enabled: boolean): void {
    if (enabled && !stage.getCurrentPreview()) return;
    if (stageState.stageFullscreen === enabled) return;
    if (enabled && stageState.theatreMode) {
      setStageTheatreMode(false);
    }
    stageState.stageFullscreen = enabled;
    syncSceneInspectorVisibility();
    dom.appWindow.classList.toggle("stage-fullscreen", enabled);
    dom.btnExitFullscreen.classList.toggle("hidden", !enabled);
    dom.btnStageFullscreen.classList.toggle("active", enabled);
    setStageMoreOpen(false);
    shell.updateStatusChrome();
    if (enabled) {
      const reqFs = dom.appWindow.requestFullscreen?.bind(dom.appWindow);
      if (reqFs) {
        void Promise.resolve(reqFs()).catch(() => {});
      }
    } else if (typeof document !== "undefined" && document.fullscreenElement) {
      void document.exitFullscreen?.().catch(() => {});
    }
  }

  interface VerifiedLanTarget {
    readonly projectId: string;
    readonly projectSessionId: string;
    readonly revision: number | null;
    readonly casVersion: number;
    readonly artifactDigestHex: string;
    readonly artifactDigestLabel: string;
    readonly seed: number;
    readonly sceneId: string;
  }

  interface ActiveLanSessionBinding extends VerifiedLanTarget {
    readonly url: string;
    readonly info: LanPreviewSessionInfo;
    selectedUrl: string;
  }

  type LanActionId =
    | "save-and-generate"
    | "exit-ab"
    | "exit-draft-preview"
    | "reopen-sync"
    | "verify-v1"
    | "mount-latest"
    | "retry-lan";

  interface LanModalActionView {
    readonly tone: "warn" | "error" | "info";
    readonly title: string;
    readonly description: string;
    readonly statusText: string;
    readonly footStatus?: string;
    readonly troubleshootItems?: readonly string[];
    readonly primaryAction?: {
      readonly id: LanActionId;
      readonly label: string;
      readonly disabled?: boolean;
    };
  }

  type LanShareEligibility =
    | { readonly kind: "ready"; readonly target: VerifiedLanTarget }
    | {
        readonly kind:
          | "no_project"
          | "project_switching"
          | "needs_repair"
          | "sync_pending"
          | "busy"
          | "ab_compare"
          | "unsealed_draft_preview"
          | "creator_session_degraded"
          | "dirty_draft"
          | "blank_project"
          | "preset_demo"
          | "ai_preview_pending"
          | "mount_mismatch"
          | "digest_mismatch";
        readonly view: LanModalActionView;
      };

  function getLanNoAddressTroubleshoot(): readonly string[] {
    return [
      tr(
        "确认电脑已连接 Wi-Fi 或有线局域网（仅本机离线/回环地址无法供手机扫码）",
        "Make sure this computer is connected to Wi-Fi or wired LAN (localhost/offline cannot be scanned from a phone)",
      ),
      tr(
        "如正在使用 VPN、代理软件或虚拟机网卡，请确保物理 Wi-Fi 处于连接状态",
        "If you use a VPN, proxy, or VM adapter, make sure your physical Wi-Fi connection is active",
      ),
      tr(
        "确保手机与电脑连接在同一 Wi-Fi 路由器下，且路由器未开启访客/AP 隔离",
        "Make sure your phone and computer are on the same Wi-Fi network without guest/AP isolation",
      ),
    ];
  }

  let lanCopyFeedbackTimer: number | null = null;
  let lanExpiryTimer: number | null = null;
  let lanOpChain: Promise<void> = Promise.resolve();
  let activeLanBinding: ActiveLanSessionBinding | null = null;
  let inFlightLanStart: { targetKey: string; seq: number; promise: Promise<void> } | null = null;
  let lanModalMode: "idle" | "loading" | "ready" | "action" | "saving" = "idle";
  let lanCurrentActionId: LanActionId | null = null;
  let lanSaveSeq: number | null = null;

  function enqueueLanOp<T>(fn: () => Promise<T>): Promise<T> {
    const result = lanOpChain.then(fn, fn);
    lanOpChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function isLanModalOpen(): boolean {
    return dom.lanPreviewModal.classList.contains("open");
  }

  function getLanExtraNodes() {
    if (typeof document === "undefined" || typeof document.getElementById !== "function") {
      return {
        versionBar: null,
        versionBadge: null,
        wifiBadge: null,
        actionCard: null,
        actionTitle: null,
        actionDesc: null,
        troubleshootList: null,
        actionButtons: null,
        primaryActionBtn: null,
        createPublicLinkBtn: null,
      };
    }
    return {
      versionBar: document.getElementById("lan-version-bar"),
      versionBadge: document.getElementById("lan-version-badge"),
      wifiBadge: document.getElementById("lan-wifi-badge"),
      actionCard: document.getElementById("lan-action-card"),
      actionTitle: document.getElementById("lan-action-title"),
      actionDesc: document.getElementById("lan-action-desc"),
      troubleshootList: document.getElementById("lan-troubleshoot-list"),
      actionButtons: document.getElementById("lan-action-buttons"),
      primaryActionBtn: document.getElementById("btn-lan-primary-action") as HTMLButtonElement | null,
      createPublicLinkBtn: document.getElementById("btn-lan-create-public-link") as HTMLButtonElement | null,
    };
  }

  function clearLanExpiryTimer(): void {
    if (lanExpiryTimer !== null) {
      window.clearTimeout(lanExpiryTimer);
      lanExpiryTimer = null;
    }
  }

  function resetLanCopyFeedback(): void {
    if (lanCopyFeedbackTimer !== null) {
      window.clearTimeout(lanCopyFeedbackTimer);
      lanCopyFeedbackTimer = null;
    }
    dom.btnLanCopyUrl.textContent = tr("复制链接", "Copy Link");
    dom.btnLanCopyUrl.classList.remove("is-copied");
  }

  function clearLanQrDisplay(): void {
    resetLanCopyFeedback();
    dom.lanQrCard.classList.add("hidden");
    dom.lanUrlControls.classList.add("hidden");
    dom.lanAltIpDetails.classList.add("hidden");
    dom.lanAltIpDetails.open = false;
    dom.lanQrImg.removeAttribute("src");
    delete dom.lanQrImg.dataset.qrUrl;
    dom.lanUrlInput.value = "";
    dom.lanUrlSelect.replaceChildren();
    dom.lanAltIpHint.textContent = "";
    dom.lanAltIpHint.classList.add("hidden");
    const extra = getLanExtraNodes();
    extra.versionBar?.classList.add("hidden");
    if (extra.versionBadge) extra.versionBadge.textContent = "";
  }

  function syncLanModalFooter(footOverride?: string): void {
    const info = stageState.lanPreview;
    const hasActiveServer = Boolean(info && info.active && !isLanSessionExpired(info));
    if (footOverride !== undefined) {
      dom.lanFootStatus.textContent = footOverride;
    } else if (hasActiveServer && info) {
      dom.lanFootStatus.textContent = formatLanExpiryLabel(info.expiresAt);
    } else {
      dom.lanFootStatus.textContent = tr("同 Wi-Fi 有效期 30 分钟", "Same Wi-Fi · valid for 30 min");
    }
    dom.btnLanCloseKeep.textContent = hasActiveServer ? tr("后台保持", "Keep Running") : tr("关闭", "Close");
    const showStop = hasActiveServer || (lanModalMode === "loading" && Boolean(inFlightLanStart));
    dom.btnLanStop.classList.toggle("hidden", !showStop);
    dom.btnLanStop.disabled = lanSaveSeq !== null;
  }

  function renderLanActionView(view: LanModalActionView): void {
    lanModalMode = view.primaryAction?.disabled ? "saving" : "action";
    lanCurrentActionId = view.primaryAction?.id ?? null;
    clearLanQrDisplay();
    dom.lanMetaLabel.textContent = tr("手机连同一个 Wi-Fi，微信或相机扫码即可试玩", "Scan with your phone camera on the same Wi-Fi to play");
    const extra = getLanExtraNodes();
    if (extra.actionCard) {
      dom.lanStatusText.classList.add("hidden");
      dom.lanStatusText.textContent = view.statusText;
      extra.actionCard.classList.remove("hidden", "is-warn", "is-error", "is-info");
      extra.actionCard.classList.add(`is-${view.tone}`);
      if (extra.actionTitle) extra.actionTitle.textContent = view.title;
      if (extra.actionDesc) extra.actionDesc.textContent = view.description;
      if (extra.troubleshootList) {
        extra.troubleshootList.replaceChildren();
        if (view.troubleshootItems && view.troubleshootItems.length > 0) {
          for (const item of view.troubleshootItems) {
            const li = document.createElement("li");
            li.textContent = item;
            extra.troubleshootList.appendChild(li);
          }
          extra.troubleshootList.classList.remove("hidden");
        } else {
          extra.troubleshootList.classList.add("hidden");
        }
      }
      if (extra.actionButtons && extra.primaryActionBtn) {
        if (view.primaryAction) {
          extra.actionButtons.classList.remove("hidden");
          extra.primaryActionBtn.textContent = view.primaryAction.label;
          extra.primaryActionBtn.disabled = Boolean(view.primaryAction.disabled);
          extra.primaryActionBtn.dataset.lanAction = view.primaryAction.id;
        } else {
          extra.actionButtons.classList.add("hidden");
          extra.primaryActionBtn.textContent = "";
          extra.primaryActionBtn.disabled = true;
          delete extra.primaryActionBtn.dataset.lanAction;
        }
      }
    } else {
      dom.lanStatusText.textContent = view.statusText || `${view.title}：${view.description}`;
      dom.lanStatusText.classList.remove("hidden");
    }
    syncLanModalFooter(view.footStatus);
  }

  function renderLanLoadingState(statusText: string): void {
    lanModalMode = "loading";
    lanCurrentActionId = null;
    clearLanQrDisplay();
    const extra = getLanExtraNodes();
    extra.actionCard?.classList.add("hidden");
    dom.lanMetaLabel.textContent = tr("手机连同一个 Wi-Fi，微信或相机扫码即可试玩", "Scan with your phone camera on the same Wi-Fi to play");
    dom.lanStatusText.textContent = statusText;
    dom.lanStatusText.classList.remove("hidden");
    syncLanModalFooter(tr("正在准备局域网试玩链接…", "Preparing LAN playtest link…"));
  }

  function lanTargetKey(target: VerifiedLanTarget): string {
    return JSON.stringify([
      target.projectId,
      target.projectSessionId,
      target.revision,
      target.casVersion,
      target.artifactDigestHex,
      target.seed,
      target.sceneId,
    ]);
  }

  function hasUnsavedLiveDraft(): boolean {
    if (tuningState.dirtyKeys.size > 0) return true;
    if (Object.keys(context.tuning.getDirtyPatch()).length > 0) return true;
    if (context.creatorSession?.hasDirtyDraft?.()) return true;
    if (context.creatorSession?.hasEntityOverlayChanges?.()) return true;
    return false;
  }

  function evaluateSealedStageTarget(options?: {
    readonly allowDeveloperExplicitRevision?: boolean;
  }): SharedStageTargetEvaluation {
    const snap = projectState.snapshot;
    const canBootstrapV1 = Boolean(
      snap &&
        snap.project.engineId !== "godot-4" &&
        (typeof context.projects.runBackgroundV1Bootstrap === "function" ||
          typeof desktop.ensureV1Bootstrapped === "function"),
    );
    const mountedPreview = stage.getCurrentPreview();
    const previewSelection = pendingFormalMount ?? localState.pendingMount;
    return evaluateSealedStageTargetSnapshot({
      snapshot: snap,
      projectSwitching: projectState.projectSwitching,
      isSyncPending: Boolean(snap && shell.isSyncPendingSnapshot(snap)),
      isAnyWriteRunning: shell.isAnyWriteRunning(),
      abState: stage.getAbState(),
      mountedPreview,
      hasDraftRequest: Boolean(localState.draftRequest),
      creatorSessionDegraded: Boolean(context.creatorSession?.getRecoveryState?.().degraded),
      hasUnsavedLiveDraft: hasUnsavedLiveDraft(),
      aiPreviewPending: stageState.aiPreviewPending,
      canBootstrapV1,
      allowDeveloperExplicitRevision: Boolean(options?.allowDeveloperExplicitRevision),
      hasExplicitHistoricalSelection: mountedPreview !== null && mountedPreview === explicitlyMountedHistory,
      isPreviewSelectionPending: pendingAbSelectionSeq === localState.abRequestSeq ||
        Boolean(previewSelection && isCurrentMount(previewSelection)),
    });
  }

  function evaluateLanShareEligibility(): LanShareEligibility {
    const base = evaluateSealedStageTarget({ allowDeveloperExplicitRevision: false });
    if (base.kind === "no_project") {
      return {
        kind: "no_project",
        view: {
          tone: "info",
          title: tr("当前未打开项目", "No Project Open"),
          description: tr("请先打开或创建一个游戏项目，再生成手机扫码试玩二维码。", "Open or create a game project first before generating a mobile QR playtest code."),
          statusText: tr("请先打开项目后再生成手机扫码二维码", "Open a project first to generate a QR code"),
        },
      };
    }
    if (base.kind === "project_switching") {
      return {
        kind: "project_switching",
        view: {
          tone: "info",
          title: tr("正在切换项目", "Switching Project"),
          description: tr("请等待项目切换完成后再生成手机扫码试玩二维码。", "Wait for the project switch to finish before generating a mobile QR code."),
          statusText: tr("正在切换项目，请稍候重试", "Switching project — please try again shortly"),
          primaryAction: { id: "retry-lan", label: tr("重新检查", "Check Again") },
        },
      };
    }
    if (base.kind === "needs_repair") {
      return {
        kind: "needs_repair",
        view: {
          tone: "error",
          title: tr("项目工作区需要修复", "Workspace Needs Repair"),
          description: tr("当前项目工作区处于待修复状态，请先重新打开恢复项目后再生成手机扫码二维码。", "This project workspace needs repair. Reopen to recover it before generating a QR code."),
          statusText: tr("工作区需要修复，暂不能生成手机扫码二维码", "Workspace needs repair — QR code unavailable"),
          primaryAction: { id: "reopen-sync", label: tr("重新打开恢复项目", "Reopen & Repair Project") },
        },
      };
    }
    if (base.kind === "sync_pending") {
      return {
        kind: "sync_pending",
        view: {
          tone: "warn",
          title: tr("工作区同步待恢复", "Workspace Sync Pending"),
          description: tr("当前版本的本地工作区同步尚未完成，为避免手机加载不一致版本，请先重新打开项目完成恢复。", "Local workspace sync is incomplete. Reopen the project to restore sync before scanning on mobile."),
          statusText: tr("工作区同步待恢复，请先恢复后再扫码", "Workspace sync pending — restore first"),
          primaryAction: { id: "reopen-sync", label: tr("重新打开恢复工作区", "Reopen & Restore Workspace") },
        },
      };
    }
    if (base.kind === "busy") {
      return {
        kind: "busy",
        view: {
          tone: "info",
          title: tr("正在更新版本", "Updating Version"),
          description: tr("当前有版本保存或生成任务正在执行，完成后即可为最新正式版本生成手机扫码二维码。", "A save or build task is in progress. You can generate a QR code once the latest version finishes."),
          statusText: tr("当前有任务正在执行，完成后可重新生成二维码", "Task in progress — retry when finished"),
          primaryAction: { id: "retry-lan", label: tr("重新检查", "Check Again") },
        },
      };
    }
    if (base.kind === "ab_compare") {
      const abState = base.abState ?? { revA: 1, revB: 2, showing: "A" as const };
      const showingRev = abState.showing === "A" ? abState.revA : abState.revB;
      return {
        kind: "ab_compare",
        view: {
          tone: "warn",
          title: tr("当前处于 A/B 版本对比模式", "A/B Version Compare Active"),
          description: tr(
            `正在对比 v${abState.revA} 与 v${abState.revB}（当前 ${abState.showing} · v${showingRev}）。请先退出对比回到主舞台，再生成对应版本的手机扫码二维码。`,
            `Comparing v${abState.revA} vs v${abState.revB} (showing ${abState.showing} · v${showingRev}). Exit A/B compare to return to the main stage before generating a QR code.`,
          ),
          statusText: tr(
            `A/B 对比模式中（v${abState.revA} ↔ v${abState.revB}），退出对比后即可生成二维码`,
            `A/B compare active (v${abState.revA} ↔ v${abState.revB}) — exit compare first`,
          ),
          primaryAction: { id: "exit-ab", label: tr("退出对比并继续", "Exit Compare & Continue") },
        },
      };
    }
    if (base.kind === "unsealed_draft_preview") {
      return {
        kind: "unsealed_draft_preview",
        view: {
          tone: "warn",
          title: tr("当前正在预览未封存候选草稿", "Unsealed Draft Preview Active"),
          description: tr("主舞台正在运行未正式封存的草稿候选，手机扫码仅加载已验收封存的正式版本。请先退出草稿预览或正式保存版本。", "The stage is previewing an unsealed draft. Mobile QR playtest only serves verified saved versions. Exit draft preview or save a version first."),
          statusText: tr("当前为未封存草稿预览，请退出草稿预览后再生成二维码", "Exit draft preview before generating a QR code"),
          primaryAction: { id: "exit-draft-preview", label: tr("退出草稿预览", "Exit Draft Preview") },
        },
      };
    }
    if (base.kind === "creator_session_degraded") {
      return {
        kind: "creator_session_degraded",
        view: {
          tone: "warn",
          title: tr("实时草稿会话待恢复", "Live Session Needs Recovery"),
          description: tr("未能确认实时编辑会话是否包含未保存修改，为避免手机加载旧版本，请先重新打开项目恢复会话。", "Could not confirm whether unsaved live edits exist. Reopen the project to recover the session before scanning."),
          statusText: tr("实时编辑会话待恢复，请重新打开项目后再试", "Live session needs recovery — reopen project"),
          primaryAction: { id: "reopen-sync", label: tr("重新打开恢复项目", "Reopen & Recover Project") },
        },
      };
    }
    if (base.kind === "dirty_draft") {
      const baseRev = base.revision;
      const nextRev = base.nextRevision ?? 1;
      return {
        kind: "dirty_draft",
        view: {
          tone: "warn",
          title: baseRev !== null
            ? tr(`当前有未保存的实时修改（基于 v${baseRev}）`, `Unsaved Live Edits (based on v${baseRev})`)
            : tr("当前有未保存的实时修改", "Unsaved Live Edits"),
          description: tr(
            `手机扫码只会加载已保存并通过验收的正式版本，不会静默使用旧版${baseRev !== null ? ` v${baseRev}` : ""}。点击下方按钮将先保存当前修改并生成 v${nextRev} 二维码。`,
            `Mobile QR only loads saved, verified versions${baseRev !== null ? ` (never silently serving old v${baseRev})` : ""}. Click below to save your edits and generate a QR code for v${nextRev}.`,
          ),
          statusText: tr(
            `检测到未保存修改，点击「保存并生成二维码」后将发布 v${nextRev}`,
            `Unsaved changes detected — click "Save & Generate QR" to publish v${nextRev}`,
          ),
          primaryAction: { id: "save-and-generate", label: tr("保存并生成二维码", "Save & Generate QR") },
        },
      };
    }
    if (base.kind === "blank_project") {
      return {
        kind: "blank_project",
        view: {
          tone: "info",
          title: tr("尚未生成首个可玩版本", "No Playable Version Yet"),
          description: tr("当前为空白项目，还没有已封存的可玩版本。先生成并验收首版 v1 后，即可一键手机扫码试玩。", "This is a blank project without a saved playable version yet. Build and verify v1 first to play on mobile."),
          statusText: tr("请先生成并保存首版 v1 后再扫码试玩", "Build and save v1 first to scan & play"),
        },
      };
    }
    if (base.kind === "preset_demo") {
      const snap = projectState.snapshot;
      const mounted = stage.getCurrentPreview();
      const previewSelection = pendingFormalMount ?? localState.pendingMount;
      const isPreviewSelectionPending =
        pendingAbSelectionSeq === localState.abRequestSeq ||
        Boolean(previewSelection && isCurrentMount(previewSelection));
      const mountedSceneId = typeof mounted?.sceneId === "string" ? mounted.sceneId.trim() : "";
      if (
        snap &&
        snap.project.engineId !== "godot-4" &&
        mounted &&
        !isPreviewSelectionPending &&
        mounted.projectSessionId === snap.projectSessionId &&
        mounted.isPrebuiltSample &&
        !mounted.isDraft &&
        !mounted.candidateId &&
        mounted.revision === null &&
        isValidFullSha256Hex(mounted.artifactDigestHex) &&
        Boolean(mounted.artifactDigestLabel) &&
        typeof mounted.seed === "number" &&
        Number.isFinite(mounted.seed) &&
        Boolean(mountedSceneId)
      ) {
        return {
          kind: "ready",
          target: {
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            revision: null,
            casVersion: snap.pointers.casVersion,
            artifactDigestHex: mounted.artifactDigestHex.toLowerCase(),
            artifactDigestLabel: mounted.artifactDigestLabel,
            seed: mounted.seed,
            sceneId: mountedSceneId,
          },
        };
      }
      return {
        kind: "preset_demo",
        view: {
          tone: "warn",
          title: tr("当前为模板预置示例，尚未封存为 v1", "Template Sample Not Yet Saved as v1"),
          description: tr("手机扫码试玩仅提供已验收封存的正式版本。点击下方按钮将完成验收并保存为 v1，随后立即生成二维码。", "Mobile QR playtest serves verified saved versions only. Click below to verify and seal v1, then generate the QR code."),
          statusText: tr("当前为未封存的模板预置示例，验收生成 v1 后即可扫码", "Verify and seal v1 from this template sample to scan"),
          ...(base.canBootstrapV1
            ? { primaryAction: { id: "verify-v1", label: tr("验收并生成 v1 二维码", "Verify & Generate v1 QR") } }
            : {}),
        },
      };
    }
    if (base.kind === "ai_preview_pending") {
      const rev = base.revision ?? 1;
      return {
        kind: "ai_preview_pending",
        view: {
          tone: "info",
          title: tr(`新版本 v${rev} 尚未切换到主舞台`, `New Version v${rev} Not Mounted on Stage`),
          description: tr(`主舞台尚未切换到最新已封存版本 v${rev}。切换到 v${rev} 并完成挂载后，即可生成对应版本的手机扫码二维码。`, `Switch the main stage to the latest saved version v${rev} before generating its mobile QR code.`),
          statusText: tr(`请先切换到 v${rev} 后再生成二维码`, `Switch to v${rev} first to generate QR`),
          primaryAction: { id: "mount-latest", label: tr(`切换到 v${rev} 并生成二维码`, `Switch to v${rev} & Generate QR`) },
        },
      };
    }
    if (base.kind === "mount_mismatch" || base.kind === "historical_revision") {
      const rev = base.revision ?? 1;
      const currentDesc = base.mountedIsPrebuiltSample
        ? tr("模板预置示例", "Template Sample")
        : base.mountedRevision
          ? `v${base.mountedRevision}`
          : tr("未挂载", "Not Mounted");
      return {
        kind: "mount_mismatch",
        view: {
          tone: "info",
          title: tr(`主舞台当前未挂载正式版本 v${rev}`, `Stage Not Showing Saved Version v${rev}`),
          description: tr(
            `当前舞台显示：${currentDesc}。为确保手机扫码与桌面所见一致，请先同步挂载 v${rev} 后再生成二维码。`,
            `Stage currently shows: ${currentDesc}. Mount v${rev} first so mobile matches what you see on desktop.`,
          ),
          statusText: tr(`主舞台未挂载 v${rev}（当前：${currentDesc}）`, `v${rev} not mounted on stage (current: ${currentDesc})`),
          primaryAction: { id: "mount-latest", label: tr(`挂载 v${rev} 并生成二维码`, `Mount v${rev} & Generate QR`) },
        },
      };
    }
    if (base.kind !== "ready") {
      const rev = base.revision ?? 1;
      return {
        kind: "digest_mismatch",
        view: {
          tone: "error",
          title: tr(`v${rev} 产物摘要核验未通过`, `v${rev} Artifact Digest Mismatch`),
          description: tr(
            `主舞台当前挂载画面与账本中已封存的 v${rev} 产物摘要不一致。请重新挂载正式版本后再生成手机扫码二维码。`,
            `The mounted stage does not match the sealed v${rev} artifact digest. Remount the saved version before generating a QR code.`,
          ),
          statusText: tr(`v${rev} 摘要与当前舞台挂载不一致，请重新挂载后再试`, `v${rev} digest mismatch — remount and retry`),
          primaryAction: { id: "mount-latest", label: tr(`重新挂载 v${rev} 并重试`, `Remount v${rev} & Retry`) },
        },
      };
    }

    const { target } = base;
    if (typeof target.seed !== "number" || !Number.isFinite(target.seed) || !target.sceneId) {
      return {
        kind: "mount_mismatch",
        view: {
          tone: "info",
          title: tr(`正在等待 v${target.revision} 完整试玩上下文`, `Waiting for v${target.revision} Playtest Context`),
          description: tr(
            `当前舞台尚未提供完整的关卡场景信息，请重新挂载 v${target.revision} 后再生成手机扫码二维码。`,
            `Stage has not reported full scene context yet. Remount v${target.revision} to generate a mobile QR code.`,
          ),
          statusText: tr(`缺少完整的 v${target.revision} 挂载信息，请重新挂载后重试`, `Missing mount context for v${target.revision} — remount to retry`),
          primaryAction: { id: "mount-latest", label: tr(`重新挂载 v${target.revision} 并生成二维码`, `Remount v${target.revision} & Generate QR`) },
        },
      };
    }
    return {
      kind: "ready",
      target: {
        projectId: target.projectId,
        projectSessionId: target.projectSessionId,
        revision: target.revision,
        casVersion: target.casVersion,
        artifactDigestHex: target.artifactDigestHex,
        artifactDigestLabel: target.artifactDigestLabel,
        seed: target.seed,
        sceneId: target.sceneId,
      },
    };
  }

  function handleLanCreatePublicLink(): void {
    if (!isLanModalOpen() || lanModalMode !== "ready") return;
    const info = stageState.lanPreview;
    if (!info || !info.active || isLanSessionExpired(info)) {
      handleLanSessionExpired();
      return;
    }
    const eligibility = evaluateLanShareEligibility();
    if (
      eligibility.kind !== "ready" ||
      !activeLanBinding ||
      activeLanBinding.info !== info ||
      activeLanBinding.casVersion !== eligibility.target.casVersion ||
      !isSameLanTarget(activeLanBinding, eligibility.target)
    ) {
      renderLanTargetChanged(eligibility);
      return;
    }
    const { projectId, projectSessionId, revision, casVersion, artifactDigestHex, artifactDigestLabel } =
      eligibility.target;
    closeLanPreviewModal();
    if (revision === null) {
      context.exporter?.openCloudPublishModal?.();
      return;
    }
    context.exporter?.openCloudPublishModal?.({
      source: "lan_qr_quick_link",
      handoff: {
        source: "lan_qr_quick_link",
        projectId,
        projectSessionId,
        revision,
        casVersion,
        artifactDigestHex,
        artifactDigestLabel,
      },
    });
  }

  function handleLanSessionExpired(): void {
    clearLanExpiryTimer();
    activeLanBinding = null;
    stageState.lanPreview = null;
    if (isLanModalOpen() && lanModalMode === "ready") {
      renderLanActionView({
        tone: "warn",
        title: tr("扫码试玩链接已过期", "QR Playtest Link Expired"),
        description: tr("局域网试玩链接有效期为 30 分钟，当前链接已自动失效。点击下方按钮可立即重新生成新链接。", "LAN playtest links expire after 30 minutes. Click below to generate a fresh link."),
        statusText: tr("链接已过期（超过 30 分钟），请重新生成二维码", "Link expired (30 min limit) — generate a new QR code"),
        footStatus: tr("链接已过期", "Link expired"),
        primaryAction: { id: "retry-lan", label: tr("重新生成二维码", "Regenerate QR Code") },
      });
    } else if (!isLanModalOpen()) {
      clearLanQrDisplay();
    }
    dom.btnLanPreview.classList.remove("active");
    shell.updateStatusChrome();
  }

  function scheduleLanExpiryTimer(info: LanPreviewSessionInfo): void {
    clearLanExpiryTimer();
    if (!info.active || !info.expiresAt) return;
    const expMs = Date.parse(info.expiresAt);
    if (!Number.isFinite(expMs)) return;
    const tick = () => {
      lanExpiryTimer = null;
      if (stageState.lanPreview !== info || !activeLanBinding || activeLanBinding.info !== info) return;
      const remainingMs = expMs - Date.now();
      if (remainingMs <= 0) {
        handleLanSessionExpired();
        return;
      }
      if (isLanModalOpen() && lanModalMode === "ready") {
        dom.lanFootStatus.textContent = formatLanExpiryLabel(info.expiresAt);
      }
      const nextDelay = remainingMs <= 60_000 ? remainingMs : Math.min(remainingMs, 15_000);
      lanExpiryTimer = window.setTimeout(tick, Math.max(50, nextDelay));
    };
    const initialRemaining = expMs - Date.now();
    if (initialRemaining <= 0) {
      handleLanSessionExpired();
      return;
    }
    const firstDelay = initialRemaining <= 60_000 ? initialRemaining : Math.min(initialRemaining, 15_000);
    lanExpiryTimer = window.setTimeout(tick, Math.max(50, firstDelay));
  }

  function applyLanModalSelectedUrl(pickedUrl: string, showSwitchHint: boolean): void {
    const info = stageState.lanPreview;
    if (lanModalMode !== "ready" || !info || isLanSessionExpired(info) ||
        (pickedUrl !== info.url && !info.allUrls.includes(pickedUrl))) return;
    const nextQrSvg = resolveLanQrSvgForUrl(info, pickedUrl);
    if (!nextQrSvg) return;
    resetLanCopyFeedback();
    if (activeLanBinding && activeLanBinding.info === info) {
      activeLanBinding.selectedUrl = pickedUrl;
    }
    dom.lanUrlInput.value = pickedUrl;
    dom.lanQrImg.src = formatQrSvgDataUrl(nextQrSvg);
    dom.lanQrImg.dataset.qrUrl = pickedUrl;
    dom.lanUrlSelect.value = pickedUrl;
    if (showSwitchHint) {
      dom.lanAltIpHint.textContent = tr(
        `已切换到 ${extractLanHostLabel(pickedUrl)}，上方二维码已同步更新`,
        `Switched to ${extractLanHostLabel(pickedUrl)} — QR code updated above`,
      );
      dom.lanAltIpHint.classList.remove("hidden");
    } else {
      dom.lanAltIpHint.textContent = "";
      dom.lanAltIpHint.classList.add("hidden");
    }
  }

  function renderLanPreviewModal(): void {
    const info = stageState.lanPreview;
    dom.lanMetaLabel.textContent = tr("手机连同一个 Wi-Fi，微信或相机扫码即可试玩", "Scan with your phone camera on the same Wi-Fi to play");
    const extra = getLanExtraNodes();
    if (!info || !info.active || isLanSessionExpired(info)) {
      lanModalMode = "idle";
      lanCurrentActionId = null;
      clearLanQrDisplay();
      extra.actionCard?.classList.add("hidden");
      syncLanModalFooter();
      return;
    }
    lanModalMode = "ready";
    lanCurrentActionId = null;
    extra.actionCard?.classList.add("hidden");
    dom.lanStatusText.classList.add("hidden");
    dom.lanStatusText.textContent = "";
    dom.lanQrCard.classList.remove("hidden");
    dom.lanUrlControls.classList.remove("hidden");
    if (extra.versionBar && extra.versionBadge) {
      extra.versionBadge.textContent = info.revision !== null
        ? tr(`当前版本 v${info.revision}`, `Version v${info.revision}`)
        : tr("当前可玩版本", "Playable Version");
      extra.versionBar.classList.remove("hidden");
    }
    if (extra.wifiBadge) {
      extra.wifiBadge.textContent = tr("同 Wi-Fi · 局域网直连", "Same Wi-Fi · Direct LAN");
    }

    const urls = [...new Set([info.url, ...info.allUrls])].filter((url) => resolveLanQrSvgForUrl(info, url));
    dom.lanUrlSelect.replaceChildren();
    for (let i = 0; i < urls.length; i++) {
      const u = urls[i]!;
      const opt = document.createElement("option");
      opt.value = u;
      const hostLabel = extractLanHostLabel(u);
      opt.textContent = i === 0 ? `${hostLabel}${tr("（推荐）", " (Recommended)")}` : hostLabel;
      dom.lanUrlSelect.appendChild(opt);
    }
    const preferredUrl =
      activeLanBinding && activeLanBinding.info === info && urls.includes(activeLanBinding.selectedUrl)
        ? activeLanBinding.selectedUrl
        : info.url;
    dom.lanUrlSelect.value = preferredUrl;
    dom.lanAltIpDetails.open = false;
    dom.lanAltIpDetails.classList.toggle("hidden", urls.length <= 1);
    dom.lanUrlSelectWrap.classList.toggle("hidden", urls.length <= 1);
    applyLanModalSelectedUrl(preferredUrl, false);
    syncLanModalFooter(formatLanExpiryLabel(info.expiresAt));
  }

  function isSameLanTarget(binding: ActiveLanSessionBinding | null, target: VerifiedLanTarget): boolean {
    return Boolean(
      binding &&
        binding.projectId === target.projectId &&
        binding.projectSessionId === target.projectSessionId &&
        binding.revision === target.revision &&
        binding.artifactDigestHex === target.artifactDigestHex &&
        binding.artifactDigestLabel === target.artifactDigestLabel &&
        binding.seed === target.seed &&
        binding.sceneId === target.sceneId,
    );
  }

  function formatLanRevisionLabel(revision: number | null | undefined): string {
    if (revision === null) return tr("当前模板版本", "current template");
    if (revision === undefined) return "v?";
    return `v${revision}`;
  }

  function validateLanResponseForTarget(info: LanPreviewSessionInfo, target: VerifiedLanTarget): string | null {
    if (!info || !info.active) return tr("局域网试玩服务未处于运行状态", "LAN playtest server is not running");
    if (!info.url || !Array.isArray(info.allUrls) || !info.allUrls.includes(info.url)) {
      return "LAN preview requires a non-loopback IPv4 network interface";
    }
    if (!resolveLanQrSvgForUrl(info, info.url)) return tr("未能为当前局域网地址生成匹配的二维码", "Could not generate a QR code for the active LAN address");
    if (!("projectId" in info) || info.projectId !== target.projectId ||
        !("projectSessionId" in info) || info.projectSessionId !== target.projectSessionId) {
      return tr("局域网服务返回的项目会话与当前舞台不一致", "LAN server returned a different project session");
    }
    const targetRevLabel = formatLanRevisionLabel(target.revision);
    if (info.revision !== target.revision) {
      const infoRevLabel = formatLanRevisionLabel(info.revision);
      return tr(
        `局域网服务返回的版本（${infoRevLabel}）与当前舞台（${targetRevLabel}）不一致`,
        `LAN server version (${infoRevLabel}) does not match stage (${targetRevLabel})`,
      );
    }
    if (!("artifactDigestHex" in info) || !isValidFullSha256Hex(info.artifactDigestHex) ||
        info.artifactDigestHex.toLowerCase() !== target.artifactDigestHex ||
        info.artifactDigestLabel !== target.artifactDigestLabel) {
      return tr(
        `局域网服务返回的 ${targetRevLabel} 产物摘要与当前舞台不一致`,
        `LAN server artifact digest for ${targetRevLabel} does not match the stage`,
      );
    }
    if (info.seed !== target.seed || info.sceneId !== target.sceneId) {
      return tr("局域网服务返回的关卡上下文与当前舞台不一致", "LAN server scene context does not match the stage");
    }
    if (isLanSessionExpired(info)) {
      return tr("局域网试玩链接已过期，请重新生成", "LAN playtest link expired — please regenerate");
    }
    return null;
  }

  function renderLanTargetChanged(eligibility: LanShareEligibility): void {
    if (eligibility.kind !== "ready") {
      renderLanActionView(eligibility.view);
      return;
    }
    const revLabel = formatLanRevisionLabel(eligibility.target.revision);
    renderLanActionView({
      tone: "info",
      title: tr("舞台状态已更新", "Stage Updated"),
      description: tr(`请重新核验当前舞台并为 ${revLabel} 生成二维码。`, `Re-verify the current stage and generate a QR code for ${revLabel}.`),
      statusText: tr(`请重新核验 ${revLabel} 后生成二维码`, `Re-verify ${revLabel} to generate QR`),
      primaryAction: { id: "retry-lan", label: tr(`核验并生成 ${revLabel} 二维码`, `Verify & Generate ${revLabel} QR`) },
    });
  }

  function renderLanStartFailure(err: unknown): void {
    const rawMsg = err instanceof Error ? err.message : String(err);
    if (isNoLanAddressError(err)) {
      renderLanActionView({
        tone: "warn",
        title: tr("未检测到可用的局域网地址", "No LAN Address Detected"),
        description: tr("当前电脑没有可用的 Wi-Fi 或局域网 IPv4 地址，请按以下步骤排查后重试：", "No active Wi-Fi or LAN IPv4 address was found on this computer. Check the steps below and retry:"),
        statusText: tr("未检测到可用的局域网地址，请确认电脑已连接 Wi-Fi 后重试", "No LAN address found — check Wi-Fi and retry"),
        troubleshootItems: getLanNoAddressTroubleshoot(),
        primaryAction: { id: "retry-lan", label: tr("重新检测并生成二维码", "Detect Again & Generate QR") },
      });
      return;
    }
    renderLanActionView({
      tone: "error",
      title: tr("启动扫码试玩失败", "Failed to Start Mobile QR Playtest"),
      description: rawMsg,
      statusText: tr(`启动扫码试玩失败：${rawMsg}`, `Failed to start QR playtest: ${rawMsg}`),
      primaryAction: { id: "retry-lan", label: tr("重试生成二维码", "Retry QR Generation") },
    });
  }

  async function startOrReuseLanForVerifiedTarget(
    target: VerifiedLanTarget,
    seq: number,
  ): Promise<void> {
    const targetKey = lanTargetKey(target);
    const isCurrent = () =>
      seq === localState.lanPreviewSeq &&
      projectState.snapshot?.projectSessionId === target.projectSessionId &&
      projectState.snapshot.project.projectId === target.projectId &&
      !projectState.projectSwitching;

    const opPromise = enqueueLanOp(async () => {
      if (!isCurrent()) return;
      const snapshot = await context.projects.refreshSnapshot(target.projectSessionId, { skipWhileSwitching: true });
      // A slider or inspector edit may be queued while the visible draft still looks clean.
      await context.creatorSession?.flushPendingEdits();
      if (!isCurrent()) return;
      if (!snapshot) {
        if (isLanModalOpen()) {
          const liveHostSnap = typeof desktop.getProjectState === "function"
            ? await desktop.getProjectState().catch(() => null)
            : undefined;
          if (!isCurrent() || !isLanModalOpen()) return;
          const sessionDrifted =
            liveHostSnap !== undefined &&
            (!liveHostSnap || liveHostSnap.projectSessionId !== target.projectSessionId);
          if (
            sessionDrifted &&
            projectState.snapshot?.workspaceDir &&
            typeof context.projects.openProjectByPath === "function"
          ) {
            renderLanActionView({
              tone: "warn",
              title: tr("项目后台会话已切换或断开", "Project Session Disconnected"),
              description: tr(
                "当前舞台与后台项目会话已不同步（例如后台切换了项目或服务重启）。重新连接当前项目后将恢复舞台资源与手机扫码服务。",
                "The stage is out of sync with the background project session (for example, after a background switch or service restart). Reconnect this project to restore stage assets and mobile QR playtest.",
              ),
              statusText: tr("项目会话已断开，请重新连接当前项目后再试", "Project session disconnected — reconnect project to continue"),
              primaryAction: { id: "reopen-sync", label: tr("重新连接项目并恢复", "Reconnect Project & Restore") },
            });
          } else {
            renderLanStartFailure(new Error(tr("暂时无法读取当前正式版本，请重试", "Could not read current saved version. Please retry.")));
          }
        }
        return;
      }
      const recheckBefore = evaluateLanShareEligibility();
      if (recheckBefore.kind !== "ready" || lanTargetKey(recheckBefore.target) !== targetKey) {
        if (isLanModalOpen()) renderLanTargetChanged(recheckBefore);
        return;
      }

      const binding = activeLanBinding;
      if (
        binding && isSameLanTarget(binding, target) &&
        !isLanSessionExpired(binding.info) &&
        typeof desktop.getLanPreviewStatus === "function"
      ) {
        const hostStatus = await desktop.getLanPreviewStatus().catch(() => null);
        await context.creatorSession?.flushPendingEdits();
        if (!isCurrent()) return;
        const recheckReuse = evaluateLanShareEligibility();
        if (recheckReuse.kind !== "ready" || lanTargetKey(recheckReuse.target) !== targetKey) {
          if (isLanModalOpen()) renderLanTargetChanged(recheckReuse);
          return;
        }
        if (
          activeLanBinding === binding && hostStatus &&
          hostStatus.url === binding.url &&
          validateLanResponseForTarget(hostStatus, target) === null
        ) {
          const nextSelected = hostStatus.allUrls.includes(binding.selectedUrl) &&
            resolveLanQrSvgForUrl(hostStatus, binding.selectedUrl)
            ? binding.selectedUrl
            : hostStatus.url;
          activeLanBinding = {
            ...target,
            url: hostStatus.url,
            info: hostStatus,
            selectedUrl: nextSelected,
          };
          stageState.lanPreview = hostStatus;
          scheduleLanExpiryTimer(hostStatus);
          renderLanPreviewModal();
          shell.updateStatusChrome();
          return;
        }
      }

      activeLanBinding = null;
      stageState.lanPreview = null;
      clearLanExpiryTimer();
      const info = await desktop.startLanPreview({
        projectId: target.projectId,
        projectSessionId: target.projectSessionId,
        ...(target.revision !== null ? { revision: target.revision } : {}),
        seed: target.seed,
        sceneId: target.sceneId,
      });
      await context.creatorSession?.flushPendingEdits();

      if (!isCurrent()) {
        if (typeof desktop.stopLanPreview === "function") {
          await desktop.stopLanPreview().catch(() => {});
        }
        return;
      }

      const recheckAfter = evaluateLanShareEligibility();
      if (recheckAfter.kind !== "ready" || lanTargetKey(recheckAfter.target) !== targetKey) {
        if (typeof desktop.stopLanPreview === "function") {
          await desktop.stopLanPreview().catch(() => {});
        }
        if (!isCurrent()) return;
        if (isLanModalOpen()) renderLanTargetChanged(evaluateLanShareEligibility());
        shell.updateStatusChrome();
        return;
      }

      const validationErr = validateLanResponseForTarget(info, target);
      if (validationErr) {
        if (typeof desktop.stopLanPreview === "function") {
          await desktop.stopLanPreview().catch(() => {});
        }
        throw new Error(validationErr);
      }

      activeLanBinding = {
        ...target,
        url: info.url,
        info,
        selectedUrl: info.url,
      };
      stageState.lanPreview = info;
      scheduleLanExpiryTimer(info);
      renderLanPreviewModal();
      shell.updateStatusChrome();
    });

    const entry = { targetKey, seq, promise: opPromise };
    inFlightLanStart = entry;
    const targetRevLabel = formatLanRevisionLabel(target.revision);
    renderLanLoadingState(tr(`正在准备 ${targetRevLabel} 扫码试玩链接…`, `Preparing ${targetRevLabel} QR playtest link…`));
    try {
      await opPromise;
    } catch (err) {
      if (!isCurrent()) return;
      activeLanBinding = null;
      stageState.lanPreview = null;
      clearLanExpiryTimer();
      renderLanStartFailure(err);
      shell.updateStatusChrome();
    } finally {
      if (inFlightLanStart === entry) {
        inFlightLanStart = null;
      }
    }
  }

  async function handleLanSaveAndGenerate(): Promise<void> {
    if (lanSaveSeq !== null) return;
    const snap = projectState.snapshot;
    const eligibility = evaluateLanShareEligibility();
    if (!snap || eligibility.kind !== "dirty_draft") {
      renderLanTargetChanged(eligibility);
      return;
    }
    const origSessionId = snap.projectSessionId;
    const expectedCasVersion = snap.pointers.casVersion + 1;
    const seq = ++localState.lanPreviewSeq;
    inFlightLanStart = null;
    lanSaveSeq = seq;
    const nextRev = Math.max(0, ...snap.revisions.map((r) => r.revision)) + 1;
    renderLanActionView({
      tone: "info",
      title: tr(`正在保存并验证 v${nextRev}…`, `Saving & Verifying v${nextRev}…`),
      description: tr("正在写入你的实时修改并运行正式验收，验证通过后将自动重新挂载并生成最新二维码。", "Saving your live edits and running verification. Once passed, the stage will remount and generate a fresh QR code."),
      statusText: tr(`正在保存并验证 v${nextRev}…`, `Saving & verifying v${nextRev}…`),
      footStatus: tr("保存验证中，当前可玩版本不受影响", "Verifying — current playable version stays intact"),
      primaryAction: { id: "save-and-generate", label: tr("正在保存并验证…", "Saving & Verifying…"), disabled: true },
    });

    let receipt;
    try {
      receipt = await context.tuning.handleSaveTuning();
    } catch (err) {
      receipt = {
        status: "failed" as const,
        projectSessionId: origSessionId,
        revision: null,
        casVersion: null,
        artifactDigestHex: null,
        artifactDigestLabel: null,
        mountedPreview: null,
        reason: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (lanSaveSeq === seq) lanSaveSeq = null;
    }

    if (
      seq !== localState.lanPreviewSeq ||
      !isLanModalOpen() ||
      projectState.projectSwitching ||
      projectState.snapshot?.projectSessionId !== origSessionId
    ) {
      return;
    }

    if (receipt.status === "committed" && receipt.revision !== null) {
      const latestSnap = projectState.snapshot;
      if (
        !latestSnap ||
        receipt.projectSessionId !== origSessionId ||
        receipt.revision !== nextRev ||
        latestSnap.pointers.previewRev !== receipt.revision ||
        receipt.casVersion !== expectedCasVersion ||
        latestSnap.pointers.casVersion !== receipt.casVersion ||
        shell.isSyncPendingSnapshot(latestSnap)
      ) {
        const currentElig = evaluateLanShareEligibility();
        if (currentElig.kind !== "ready") {
          renderLanActionView(currentElig.view);
        } else {
          renderLanActionView({
            tone: "warn",
            title: tr("保存后版本状态已变化，请重新核验", "Version Changed After Save — Re-verify"),
            description: tr("保存完成后检测到版本或会话状态变更，请重新点击生成对应版本二维码。", "Project state changed after save. Click below to re-verify and generate the QR code."),
            statusText: tr("保存后状态已变更，请重试", "State changed after save — please retry"),
            primaryAction: { id: "retry-lan", label: tr("重新核验并生成二维码", "Re-verify & Generate QR") },
          });
        }
        return;
      }

      const postSaveElig = evaluateLanShareEligibility();
      if (postSaveElig.kind !== "ready") {
        renderLanActionView(postSaveElig.view);
        return;
      }

      const target = postSaveElig.target;
      if (
        !receipt.mountedPreview || stage.getCurrentPreview() !== receipt.mountedPreview ||
        target.artifactDigestHex !== receipt.artifactDigestHex?.toLowerCase() ||
        target.artifactDigestLabel !== receipt.artifactDigestLabel
      ) {
        renderLanActionView({
          tone: "error",
          title: tr(`v${receipt.revision} 挂载摘要核验未通过`, `v${receipt.revision} Mount Digest Mismatch`),
          description: tr("已保存的新版本与当前主舞台挂载摘要不一致，已暂停生成二维码。请重新挂载后重试。", "The newly saved version does not match the stage mount digest. Remount and retry."),
          statusText: tr(`v${receipt.revision} 摘要核验未通过，请重试`, `v${receipt.revision} digest check failed — retry`),
          primaryAction: { id: "mount-latest", label: tr(`重新挂载 v${receipt.revision} 并重试`, `Remount v${receipt.revision} & Retry`) },
        });
        return;
      }

      await startOrReuseLanForVerifiedTarget(target, seq);
      return;
    }

    if (receipt.status === "noop" || receipt.status === "superseded") {
      renderLanTargetChanged(evaluateLanShareEligibility());
      return;
    }

    if (receipt.status === "cancelled") {
      renderLanActionView({
        tone: "warn",
        title: tr("本次保存验证已取消", "Save Verification Cancelled"),
        description: tr(
          `${receipt.reason ?? "你的草稿和原可玩版本均已保留"}。未生成新二维码，可随时重新保存并生成。`,
          `${receipt.reason ?? "Your draft and previous playable version are preserved"}. No QR code was generated; you can save again anytime.`,
        ),
        statusText: tr("保存已取消，草稿和当前可玩版本已保留", "Save cancelled — draft and playable version preserved"),
        primaryAction: { id: "save-and-generate", label: tr("保存并生成二维码", "Save & Generate QR") },
      });
      return;
    }

    if (receipt.status === "sync_pending") {
      renderLanActionView({
        tone: "warn",
        title: tr("工作区同步待恢复", "Workspace Sync Pending"),
        description: tr(
          `${receipt.reason ?? "版本已写入但工作区同步失败"}。请先重新打开项目恢复工作区一致性，再生成二维码。`,
          `${receipt.reason ?? "Version saved, but workspace sync failed"}. Reopen the project to restore workspace consistency first.`,
        ),
        statusText: tr("工作区同步待恢复，请先恢复后再扫码", "Workspace sync pending — restore first"),
        primaryAction: { id: "reopen-sync", label: tr("重新打开恢复工作区", "Reopen & Restore Workspace") },
      });
      return;
    }

    const reason = receipt.reason ?? tr("试玩门禁未通过", "Playtest verification gate failed");
    renderLanActionView({
      tone: "error",
      title: tr("保存或验证未通过，未生成二维码", "Save or Verification Failed"),
      description: tr(`你的草稿和原可玩版本均已保留。原因：${reason}`, `Your draft and previous playable version are preserved. Reason: ${reason}`),
      statusText: tr(`保存未通过，草稿和原版本已保留：${reason}`, `Save failed; draft and previous version kept: ${reason}`),
      primaryAction: { id: "save-and-generate", label: tr("重试保存并生成二维码", "Retry Save & Generate QR") },
    });
  }

  async function handleLanPrimaryAction(): Promise<void> {
    const actionId = lanCurrentActionId;
    if (!actionId || lanSaveSeq !== null) return;
    if (actionId === "save-and-generate") {
      await handleLanSaveAndGenerate();
      return;
    }
    if (actionId === "exit-ab") {
      const seq = ++localState.lanPreviewSeq;
      renderLanLoadingState(tr("正在退出 A/B 版本对比…", "Exiting A/B version compare…"));
      await exitAbCompare();
      if (seq !== localState.lanPreviewSeq || !isLanModalOpen()) return;
      await openLanPreviewModal();
      return;
    }
    if (actionId === "exit-draft-preview") {
      const seq = ++localState.lanPreviewSeq;
      renderLanLoadingState(tr("正在退出草稿预览…", "Exiting draft preview…"));
      await stopDraftPreview();
      if (seq !== localState.lanPreviewSeq || !isLanModalOpen()) return;
      await openLanPreviewModal();
      return;
    }
    if (actionId === "reopen-sync") {
      const snap = projectState.snapshot;
      closeLanPreviewModal();
      if (snap && typeof context.projects.openProjectByPath === "function") {
        void context.projects.openProjectByPath(snap.workspaceDir);
      }
      return;
    }
    if (actionId === "verify-v1") {
      const snap = projectState.snapshot;
      if (!snap) return;
      const origSessionId = snap.projectSessionId;
      const seq = ++localState.lanPreviewSeq;
      renderLanLoadingState(tr("正在验收并封存 v1…", "Verifying & sealing v1…"));
      try {
        if (typeof context.projects.runBackgroundV1Bootstrap === "function") {
          await context.projects.runBackgroundV1Bootstrap(snap);
        } else if (typeof desktop.ensureV1Bootstrapped === "function") {
          await desktop.ensureV1Bootstrapped({
            projectId: snap.project.projectId,
            projectSessionId: origSessionId,
          });
          await context.projects.refreshSnapshot(origSessionId);
        }
      } catch (err) {
        if (seq !== localState.lanPreviewSeq || !isLanModalOpen()) return;
        renderLanStartFailure(err);
        return;
      }
      if (
        seq !== localState.lanPreviewSeq ||
        !isLanModalOpen() ||
        projectState.projectSwitching ||
        projectState.snapshot?.projectSessionId !== origSessionId
      ) {
        return;
      }
      const afterBootstrap = evaluateLanShareEligibility();
      if (afterBootstrap.kind === "mount_mismatch" && projectState.snapshot?.pointers.previewRev !== null) {
        shell.setActiveTab("game");
        await mountPreviewRevision({
          projectSessionId: origSessionId,
          revision: projectState.snapshot.pointers.previewRev,
          captureFreeze: true,
        });
        if (
          seq !== localState.lanPreviewSeq ||
          !isLanModalOpen() ||
          projectState.projectSwitching ||
          projectState.snapshot?.projectSessionId !== origSessionId
        ) {
          return;
        }
      }
      await openLanPreviewModal();
      return;
    }
    if (actionId === "mount-latest") {
      const snap = projectState.snapshot;
      if (!snap || snap.pointers.previewRev === null) return;
      const origSessionId = snap.projectSessionId;
      const targetRev = snap.pointers.previewRev;
      const seq = ++localState.lanPreviewSeq;
      renderLanLoadingState(tr(`正在同步挂载 v${targetRev}…`, `Mounting v${targetRev}…`));
      try {
        if (stageState.aiPreviewPending) {
          await playLatestAiRevision(snap);
        } else {
          shell.setActiveTab("game");
          await context.projects.refreshSnapshot?.(origSessionId);
          if (
            seq !== localState.lanPreviewSeq ||
            !isLanModalOpen() ||
            projectState.projectSwitching ||
            projectState.snapshot?.projectSessionId !== origSessionId
          ) {
            return;
          }
          const latestRev = projectState.snapshot?.pointers.previewRev ?? targetRev;
          await mountPreviewRevision({
            projectSessionId: origSessionId,
            revision: latestRev,
            captureFreeze: true,
          });
        }
      } catch (err) {
        if (seq !== localState.lanPreviewSeq || !isLanModalOpen()) return;
        renderLanStartFailure(err);
        return;
      }
      if (
        seq !== localState.lanPreviewSeq ||
        !isLanModalOpen() ||
        projectState.projectSwitching ||
        projectState.snapshot?.projectSessionId !== origSessionId
      ) {
        return;
      }
      await openLanPreviewModal();
      return;
    }
    if (actionId === "retry-lan") {
      await openLanPreviewModal();
    }
  }

  async function openLanPreviewModal(): Promise<void> {
    setStageMoreOpen(false);
    if (typeof desktop.startLanPreview !== "function") {
      shell.showToast(tr("当前宿主暂不支持手机扫码试玩", "Mobile QR playtest is not supported in this host"));
      return;
    }

    dom.lanPreviewModal.classList.add("open");
    dom.lanPreviewModal.setAttribute("aria-hidden", "false");

    if (lanSaveSeq !== null) return;

    const eligibility = evaluateLanShareEligibility();
    if (eligibility.kind !== "ready") {
      ++localState.lanPreviewSeq;
      inFlightLanStart = null;
      renderLanActionView(eligibility.view);
      return;
    }

    const target = eligibility.target;
    const targetKey = lanTargetKey(target);
    if (
      inFlightLanStart &&
      inFlightLanStart.targetKey === targetKey &&
      inFlightLanStart.seq === localState.lanPreviewSeq
    ) {
      // The initiating request renders failures for every joined click.
      await inFlightLanStart.promise.catch(() => {});
      return;
    }

    const seq = ++localState.lanPreviewSeq;
    await startOrReuseLanForVerifiedTarget(target, seq);
  }

  function closeLanPreviewModal(): void {
    dom.lanPreviewModal.classList.remove("open");
    dom.lanPreviewModal.setAttribute("aria-hidden", "true");
  }

  async function stopLanPreviewSession(): Promise<void> {
    const seq = ++localState.lanPreviewSeq;
    inFlightLanStart = null;
    renderLanLoadingState(tr("正在停止扫码试玩…", "Stopping QR playtest…"));
    dom.btnLanStop.disabled = true;
    try {
      await enqueueLanOp(async () => {
        if (typeof desktop.stopLanPreview === "function") {
          await desktop.stopLanPreview();
        }
      });
      if (seq !== localState.lanPreviewSeq) return;
      clearLanExpiryTimer();
      activeLanBinding = null;
      stageState.lanPreview = null;
      renderLanPreviewModal();
      closeLanPreviewModal();
      shell.updateStatusChrome();
      shell.showToast(tr("已停止局域网扫码共享", "LAN QR sharing stopped"));
    } catch (err) {
      if (seq !== localState.lanPreviewSeq) return;
      const reason = err instanceof Error ? err.message : String(err);
      renderLanActionView({
        tone: "error",
        title: tr("停止扫码试玩失败", "Failed to Stop QR Playtest"),
        description: reason,
        statusText: tr(`停止扫码试玩失败：${reason}`, `Failed to stop QR playtest: ${reason}`),
      });
    }
  }

  function syncLanPreviewModalWithWorkspace(): void {
    const snap = projectState.snapshot;
    if (projectState.projectSwitching && isLanModalOpen()) {
      resetLanPreview();
      return;
    }
    if (activeLanBinding) {
      if (isLanSessionExpired(activeLanBinding.info)) {
        handleLanSessionExpired();
        return;
      }
      if (!snap || snap.projectSessionId !== activeLanBinding.projectSessionId) {
        activeLanBinding = null;
        stageState.lanPreview = null;
        clearLanExpiryTimer();
      }
    }
    const isActiveValid = Boolean(
      stageState.lanPreview?.active &&
        activeLanBinding &&
        !isLanSessionExpired(activeLanBinding.info),
    );
    dom.btnLanPreview.classList.toggle("active", isActiveValid);
    context.exporter?.syncCloudPublishModalWithWorkspace?.();

    if (!isLanModalOpen() || lanModalMode === "loading" || lanModalMode === "saving" || lanSaveSeq !== null) {
      return;
    }
    if (lanModalMode === "ready") {
      const eligibility = evaluateLanShareEligibility();
      if (eligibility.kind !== "ready" || !isSameLanTarget(activeLanBinding, eligibility.target)) {
        renderLanTargetChanged(eligibility);
      } else if (stageState.lanPreview) {
        dom.lanFootStatus.textContent = formatLanExpiryLabel(stageState.lanPreview.expiresAt);
      }
    }
  }

  function applyProfilerHealthClass(target: HTMLElement, health: StageProfilerHealth): void {
    target.classList.toggle("good", health === "good");
    target.classList.toggle("warn", health === "warn");
    target.classList.toggle("bad", health === "bad");
  }

  function formatProfilerFps(fps: number): string {
    const rounded = Math.round(fps * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }

  function renderProfilerReadouts(sample: StageProfilerSample | null): void {
    const health: StageProfilerHealth = sample?.health ?? "unknown";
    const estimated = sample?.source === "estimated";
    dom.diagFps.textContent = sample && sample.fps !== null
      ? `${formatProfilerFps(sample.fps)} ${estimated ? "tick/s" : "FPS"}`
      : "--";
    dom.diagFps.title =
      sample?.source === "estimated"
        ? tr("每秒模拟 Tick（估算）", "Estimated simulation ticks/sec")
        : sample?.source === "perf"
          ? tr("游戏报告的渲染帧率", "Reported render frame rate")
          : tr("暂无渲染或模拟速率数据", "No render or tick rate data yet");
    dom.diagFrametime.textContent =
      sample && sample.frameTimeMs !== null
        ? `${sample.frameTimeMs.toFixed(1)} ${estimated ? "ms/tick" : "ms"}`
        : "--";
    dom.diagFrametime.title = estimated ? tr("每个模拟 Tick 的估算耗时", "Estimated time per simulation tick") : tr("每帧渲染耗时", "Render frame time");
    dom.diagMemory.textContent =
      sample !== null && sample.heapUsedMb !== null ? `${sample.heapUsedMb.toFixed(1)} MB` : "--";
    applyProfilerHealthClass(dom.diagFps, health);
    applyProfilerHealthClass(dom.diagFrametime, health);
  }

  function resetStageProfiler(): void {
    localState.profilerSample = null;
    renderProfilerReadouts(null);
  }

  function renderDiagnosticsDrawer(): void {
    const inAb = Boolean(stage.getAbState()?.active);
    renderDraftPreviewBar();
    const sessionId = projectState.snapshot?.projectSessionId ?? null;
    if (sessionId !== localState.profilerProjectSessionId) {
      localState.profilerProjectSessionId = sessionId;
      resetStageProfiler();
    }
    if (stageState.mobileAspect && localState.viewportPreset !== "mobile-9x16") {
      localState.viewportPreset = "mobile-9x16";
      dom.stageFrameBox.dataset.stagePreset = "mobile-9x16";
    } else if (!stageState.mobileAspect && localState.viewportPreset === "mobile-9x16") {
      localState.viewportPreset = "desktop-16x9";
      dom.stageFrameBox.dataset.stagePreset = "desktop-16x9";
    }
    dom.diagStagePresetSelect.value = localState.viewportPreset;
    dom.diagStagePresetSelect.disabled = inAb;
    dom.stageDiagDrawer.classList.toggle("hidden", !localState.diagnosticsOpen);
    dom.btnDiagnosticsToggle.classList.toggle("active", localState.diagnosticsOpen);
    if (!localState.diagnosticsOpen) return;
    const curPrev = stage.getCurrentPreview();
    const proj = curPrev ? stage.getLastProjection() : null;
    dom.diagRevision.textContent = curPrev ? (curPrev.isDraft || curPrev.revision === null ? tr("草稿", "Draft") : `v${curPrev.revision}`) : "--";
    dom.diagPhase.textContent = proj?.phase ?? "--";
    dom.diagScene.textContent = proj?.sceneId ?? curPrev?.sceneId ?? "--";
    dom.diagTick.textContent = String(proj?.tick ?? 0);
    dom.diagSeed.textContent = String(proj?.seed ?? curPrev?.seed ?? "--");
    dom.diagScore.textContent = String(proj?.score ?? 0);
    dom.diagObjects.textContent = String(proj?.objects?.length ?? 0);
    dom.diagViewport.textContent = proj?.viewport
      ? `${proj.viewport.cssWidth}×${proj.viewport.cssHeight} @${proj.viewport.dpr}x`
      : "--";
    dom.diagBridge.textContent = stage.getBridgeMode();
    if (!curPrev || !proj) {
      resetStageProfiler();
    } else {
      if (!localState.profilerSample) {
        localState.profilerSample = computeStageProfilerSample(null, proj, performance.now());
      }
      renderProfilerReadouts(localState.profilerSample);
    }
  }

  async function captureStageFreezeUrl(): Promise<string | null> {
    const rect = dom.stageFrameBox.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return null;
    const res = await desktop.captureStageFrame({
      rect: {
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      },
    });
    return res.dataUrl;
  }

  async function captureCurrentThumbnail(): Promise<string | undefined> {
    try {
      const preview = stage.getCurrentPreview();
      const generation = stage.getMountGeneration();
      const projection = stage.getLastProjection();
      if (!preview?.candidateId || !hasUsableStageBox() || projection?.seed !== preview.seed ||
          projection.sceneId !== preview.sceneId) return undefined;
      const rect = dom.stageFrameBox.getBoundingClientRect();
      const dataUrl = await captureStageFreezeUrl();
      const after = dom.stageFrameBox.getBoundingClientRect();
      if (!dataUrl?.startsWith("data:image/png;base64,") || stage.getCurrentPreview() !== preview ||
          stage.getMountGeneration() !== generation || stage.getLastProjection()?.tick !== projection.tick ||
          rect.x !== after.x || rect.y !== after.y || rect.width !== after.width || rect.height !== after.height) return undefined;
      const image = new Image();
      image.src = dataUrl;
      await image.decode();
      const canvas = document.createElement("canvas");
      const scale = Math.min(1, 256 / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      const ctx = canvas.getContext("2d");
      if (!ctx || stage.getMountGeneration() !== generation) return undefined;
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL("image/webp", 0.88);
    } catch {
      return undefined;
    }
  }

  function setFreezeFrame(dataUrl: string | null): void {
    if (dataUrl) {
      dom.freezeOverlay.src = dataUrl;
      dom.freezeOverlay.classList.add("visible");
    } else {
      dom.freezeOverlay.classList.remove("visible");
      dom.freezeOverlay.removeAttribute("src");
    }
  }

  async function captureCandidateFreeze(): Promise<string | null> {
    if (!stage.getCurrentPreview()) return null;
    const dataUrl = await captureStageFreezeUrl();
    if (!dataUrl?.startsWith("data:image/png;base64,") || dataUrl.length > 16_000_000) return null;
    const image = new Image();
    image.src = dataUrl;
    await image.decode();
    return dataUrl;
  }

  function isCurrentMount(request: DeferredMountRequest): boolean {
    return request.requestSeq === localState.mountRequestSeq &&
      request.projectSessionId === projectState.snapshot?.projectSessionId &&
      (!request.abCommit || request.abCommit.reqSeq === localState.abRequestSeq);
  }

  async function mountPreviewRevision(opts: PreviewMountOptions = {}): Promise<PreviewSessionInfo | null> {
    const snap = projectState.snapshot;
    if (!snap) return null;
    if (settlingDraft?.request.projectSessionId === snap.projectSessionId) {
      await settlingDraft.done;
      if (projectState.projectSwitching || projectState.snapshot?.projectSessionId !== snap.projectSessionId) return null;
    }
    if (opts.projectSessionId && opts.projectSessionId !== snap.projectSessionId) {
      return null;
    }
    if (opts.abCommit && opts.abCommit.reqSeq !== localState.abRequestSeq) {
      return null;
    }
    const requestSeq = ++localState.mountRequestSeq;
    releasePendingMount();
    mountingStage?.controller.abort();
    return mountPreviewRequest({
      ...opts,
      requestSeq,
      projectSessionId: snap.projectSessionId,
      explicitHistoricalSelection: !opts.abCommit && (
        (opts.revision !== undefined && opts.revision !== snap.pointers.previewRev) ||
        opts.preview === explicitlyMountedHistory
      ),
    });
  }

  async function reloadActivePreview(projectSessionId: string): Promise<void> {
    const preview = stage.getCurrentPreview();
    if (!preview || preview.projectSessionId !== projectSessionId ||
        projectState.snapshot?.projectSessionId !== projectSessionId || mountingStage) return;
    await mountPreviewRevision({ preview, projectSessionId, captureFreeze: true, muted: stage.isPreviewMuted() });
  }

  function renderDraftPreviewBar(): void {
    const sessionId = projectState.snapshot?.projectSessionId;
    const request = localState.draftRequest ?? (localState.pendingMount?.resumeDraft ? localState.pendingMount : null);
    const pending = Boolean(request && isCurrentMount(request) && !request.cancelled);
    const pendingLiveGrowth = Boolean(pending && request?.isLiveGrowth);
    const mounted = stage.getCurrentPreview();
    const showingDraft = Boolean(mounted?.isDraft && mounted.projectSessionId === sessionId);
    const suppressForLiveGrowth = Boolean(
      pendingLiveGrowth ||
      (showingDraft && context.liveGrowth?.isSuppressingDraftBar(mounted)),
    );
    dom.draftPreviewBar.classList.toggle("hidden", suppressForLiveGrowth || (!pending && !showingDraft));
    dom.draftPreviewStatus.textContent = pending ? tr("正在构建草稿…", "Building draft…") : tr("草稿预览 · 未保存", "Draft Preview · Unsaved");
    dom.btnStopDraftPreview.textContent = pending ? tr("取消构建", "Cancel Build") : tr("退出预览", "Exit Preview");
  }

  async function replayEditableDraftState(
    snap: StudioProjectSnapshot,
    request: DeferredMountRequest,
  ): Promise<boolean> {
    if (context.creatorSession?.isSupported() && !stage.getAbState()?.active) {
      const replay = await context.creatorSession.replayDraftStateToStage(snap);
      if (!isCurrentMount(request)) return false;
      if (!replay.allAcked) {
        if (context.creatorSession.getRecoveryState().degraded) {
          shell.showToast(tr("草稿会话暂不可用，当前版本仍可试玩", "Draft session temporarily unavailable; current version remains playable"), 4000);
        } else if (context.creatorSession.hasDirtyDraft()) {
          shell.showToast(tr("草稿已保存，舞台恢复尚未全部确认，请重试预览", "Draft saved, but stage restore wasn't fully acknowledged. Try reloading preview."), 4000);
        }
      }
      return true;
    }
    const dirty = context.tuning.getDirtyPatch();
    if (Object.keys(dirty).length > 0 && !stage.getAbState()?.active) {
      await stage.bridge.tune(dirty);
      if (!isCurrentMount(request)) return false;
    }
    return true;
  }

  async function resolveRestorablePreview(
    snap: StudioProjectSnapshot,
    previous: PreviewSessionInfo,
    request: DeferredMountRequest,
  ): Promise<PreviewSessionInfo | null> {
    if (
      !isCurrentMount(request) ||
      projectState.projectSwitching ||
      projectState.snapshot?.projectSessionId !== snap.projectSessionId
    ) {
      return null;
    }
    if (!previous.isDraft) {
      const restarted = await desktop.startPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(previous.revision !== null ? { revision: previous.revision } : {}),
        seed: previous.seed,
        sceneId: previous.sceneId,
      });
      return restarted.projectSessionId === snap.projectSessionId ? restarted : null;
    }
    if (previous.candidateId && desktop.startDraftPreview) {
      try {
        const restarted = await desktop.startDraftPreview({
          projectId: snap.project.projectId,
          projectSessionId: snap.projectSessionId,
          expectedBaseRevision: snap.pointers.previewRev ?? 0,
          expectedBaseCasVersion: snap.pointers.casVersion,
          candidateId: previous.candidateId,
        });
        if (!restarted.superseded && restarted.projectSessionId === snap.projectSessionId) {
          return { ...restarted, revision: restarted.baseRevision, isPrebuiltSample: false };
        }
      } catch {
        // Candidate may have been evicted; fall back to the formal sealed revision below.
      }
    }
    if (snap.pointers.previewRev !== null || snap.project.skeletonId !== "blank") {
      const fallback = await desktop.startPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        ...(snap.pointers.previewRev !== null ? { revision: snap.pointers.previewRev } : {}),
        seed: previous.seed,
        sceneId: previous.sceneId,
      });
      return fallback.projectSessionId === snap.projectSessionId ? fallback : null;
    }
    return null;
  }

  async function restoreVerifiedFallbackPreview(
    snap: StudioProjectSnapshot,
    previous: PreviewSessionInfo,
    muted: boolean,
    previousSelection: string | undefined,
    request: DeferredMountRequest,
  ): Promise<PreviewSessionInfo | null> {
    if (
      !isCurrentMount(request) ||
      projectState.projectSwitching ||
      projectState.snapshot?.projectSessionId !== snap.projectSessionId
    ) {
      return null;
    }
    const restoreTarget = request.deferredHostLease || previous.isDraft
      ? previous
      : await resolveRestorablePreview(snap, previous, request).catch(() => previous);
    if (!restoreTarget || !isCurrentMount(request) || projectState.projectSwitching) return null;
    const isCandidate = Boolean(restoreTarget.candidateId);
    const viewingWorkspace = !isCandidate && !restoreTarget.isDraft &&
      restoreTarget.revision === snap.pointers.previewRev;
    const tuningSpecs = viewingWorkspace ? snap.config?.specs : undefined;
    const restored = await stage.mount(dom.stageFrame, {
      preview: restoreTarget,
      enableBridge: true,
      muted,
      locale: context.settings?.getLocale?.() ?? stage.getPreviewLocale(),
      onFreezeFrame: setFreezeFrame,
      canMount: () => isCurrentMount(request) && !projectState.projectSwitching,
      ...(tuningSpecs ? { tuningSpecs } : {}),
    }).catch(() => null);
    if (!restored?.mounted || !isCurrentMount(request)) return null;
    await restorePreviewEditsAndSelection(snap, restored.preview, previousSelection, request);
    return restored.preview;
  }

  async function restorePreviewEditsAndSelection(
    snap: StudioProjectSnapshot,
    restored: PreviewSessionInfo,
    previousSelection: string | undefined,
    request: DeferredMountRequest,
  ): Promise<void> {
    const bridgeConnected = stage.getBridgeMode() === "connected";
    if (shouldReplayCommittedDraftPatches({
      abActive: Boolean(stage.getAbState()?.active),
      isCandidatePreview: Boolean(restored.candidateId),
      bridgeConnected,
      viewingWorkspaceRevision: !restored.isDraft && restored.revision === snap.pointers.previewRev,
      aiPreviewPending: stageState.aiPreviewPending,
    })) {
      await replayEditableDraftState(snap, request).catch(() => false);
    }
    if (!isCurrentMount(request) || stage.getCurrentPreview() !== restored) return;
    if (previousSelection && bridgeConnected) void stage.bridge.select(previousSelection);
    shell.updateStatusChrome();
    renderDraftPreviewBar();
  }

  async function startLiveDraftPreview(
    candidateId: string,
    opts: LiveGrowthMountCandidateOptions,
  ): Promise<LiveMountResult> {
    const previous = stage.getCurrentPreview();
    let reason: LiveMountFailure = "prepare";
    const live: LiveDraftRequest = { ...opts, fail: failure => { reason = failure; } };
    const preview = await startDraftPreview([], candidateId, { ...opts, live });
    if (preview) return { ok: true, preview };
    const current = stage.getCurrentPreview();
    const restored = !!previous && !!current && previous.projectSessionId === current.projectSessionId &&
      previous.origin === current.origin && previous.artifactDigestHex === current.artifactDigestHex;
    return { ok: false, reason: opts.signal.aborted ? "cancelled" : reason, restored };
  }

  async function startDraftPreview(
    edits: NonNullable<DraftPreviewRequest["edits"]>,
    candidateId?: string,
    opts?: StartDraftPreviewOptions,
  ): Promise<PreviewSessionInfo | null> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || !desktop.startDraftPreview || !desktop.stopDraftPreview) return null;
    if (settlingDraft?.request.projectSessionId === snap.projectSessionId) {
      await settlingDraft.done;
      if (projectState.projectSwitching || projectState.snapshot?.projectSessionId !== snap.projectSessionId) return null;
    }
    const live = opts?.live;
    const isLiveGrowth = Boolean(opts?.isLiveGrowth);
    if (opts?.signal?.aborted) return null;
    if (isLiveGrowth && (!live || !desktop.settleDraftPreview || opts?.canSwap?.() === false || !hasUsableStageBox())) {
      live?.fail("blocked");
      return null;
    }
    const matches = (info: PreviewSessionInfo): boolean => {
      if (!live) return true;
      const expected = live.expected;
      const project = projectState.snapshot;
      if (!project || project.project.projectId !== expected.projectId ||
          project.projectSessionId !== expected.projectSessionId || state.turn.activeTurnToken !== expected.turnToken ||
          info.projectId !== expected.projectId || info.projectSessionId !== expected.projectSessionId ||
          info.turnToken !== expected.turnToken || info.candidateId !== expected.candidateId ||
          info.artifactDigestHex !== expected.artifactDigestHex || !info.isDraft || candidateId !== expected.candidateId) {
        live.fail("identity");
        return false;
      }
      if (info.revision !== snap.pointers.previewRev || project.pointers.casVersion !== snap.pointers.casVersion ||
          project.pointers.previewRev !== snap.pointers.previewRev) {
        live.fail("base");
        return false;
      }
      return true;
    };
    const useDeferredHostLease = Boolean(candidateId && desktop.settleDraftPreview);
    const previousBeforeStart = stage.getRollbackPreview();
    const previousSelectionBeforeStart = stageState.selectedObject?.objectId;
    const previousMutedBeforeStart = stage.isPreviewMuted();
    const request: DeferredMountRequest = {
      requestSeq: ++localState.mountRequestSeq,
      projectSessionId: snap.projectSessionId,
      captureFreeze: opts?.captureFreeze ?? Boolean(previousBeforeStart),
      deferStageCommit: true,
      deferredHostLease: useDeferredHostLease,
      requireFreezeFrame: isLiveGrowth,
      ...(candidateId ? { candidateId } : {}),
      ...(opts?.muted !== undefined
        ? { muted: opts.muted }
        : previousBeforeStart ? { muted: previousMutedBeforeStart } : {}),
      ...(live ? { live, isLiveGrowth: true } : {}),
      ...(opts?.canSwap ? { canSwap: opts.canSwap } : {}),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      ...(!isLiveGrowth ? {
        resumeDraft: () => startDraftPreview(edits, candidateId, opts),
      } : {}),
    };
    localState.draftRequest = request;
    context.exporter?.syncCloudPublishModalWithWorkspace?.();
    releasePendingMount();
    if (mountingStage && mountingStage.request.projectSessionId === snap.projectSessionId) {
      mountingStage.controller.abort();
    }
    renderDraftPreviewBar();
    let candidateAccepted = false;
    let confirmationRejected = false;
    let rejectLease: Promise<boolean> | undefined;
    let finishSettlement: (() => void) | undefined;
    try {
      const info = await desktop.startDraftPreview({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        expectedBaseRevision: snap.pointers.previewRev ?? 0,
        expectedBaseCasVersion: snap.pointers.casVersion,
        ...(candidateId ? { candidateId } : { edits, tuningPatch: context.tuning.getDirtyPatch() }),
        ...(useDeferredHostLease ? { deferActivation: true } : {}),
      });
      live?.trace("prepare");
      if (info.superseded) {
        live?.fail("expired");
        if (
          !request.cancelled &&
          isCurrentMount(request) &&
          !stage.getCurrentPreview() &&
          previousBeforeStart &&
          previousBeforeStart.projectSessionId === snap.projectSessionId &&
          !projectState.projectSwitching
        ) {
          await restoreVerifiedFallbackPreview(
            snap,
            previousBeforeStart,
            previousMutedBeforeStart,
            previousSelectionBeforeStart,
            request,
          );
        }
        return null;
      }
      if (useDeferredHostLease) {
        request.settleCandidate = async (accept) => {
          if (accept) {
            if (request.cancelled || request.signal?.aborted || projectState.projectSwitching ||
                !isCurrentMount(request) || request.canSwap?.() === false) {
              live?.fail("blocked");
              return false;
            }
            if (!request.preview || !matches(request.preview)) return false;
            live?.trace("confirm");
            // A positive ACK may retire the previous server immediately. Finish publishing the
            // verified frame before another preview request can change host or renderer state.
            const done = new Promise<void>((resolve) => { finishSettlement = resolve; });
            settlingDraft = { request, done };
            const result = await desktop.settleDraftPreview!({
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              draftGeneration: info.draftGeneration,
              accept: true,
            });
            candidateAccepted ||= result;
            confirmationRejected = !result;
            return result;
          }
          if (candidateAccepted) return false;
          return rejectLease ??= desktop.settleDraftPreview!({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            draftGeneration: info.draftGeneration,
            accept: false,
          });
        };
      } else {
        // Non-candidate code-draft previews only use digest-pinned `pm:preview:frameReady`
        // negotiation when the host returns a sealed artifact digest + bridge nonce.
        // Unsealed preview hosts without a digest still keep load, bridge, runtime-error,
        // and rollback protection via `candidateSwap`.
        if (!candidateId && !isLiveGrowth) {
          request.requireFrameReady = Boolean(info.artifactDigestHex && info.bridgeNonce);
        }
        request.settleCandidate = async (accept) => {
          if (accept) {
            candidateAccepted = true;
            return true;
          }
          if (candidateAccepted) return false;
          return rejectLease ??= (async () => {
            if (isCurrentMount(request) && !projectState.projectSwitching) await desktop.stopDraftPreview?.({
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
            }).catch(() => {});
            return false;
          })();
        };
        request.restorePreviousPreview = async (previous) =>
          resolveRestorablePreview(snap, previous, request);
      }
      if (!isCurrentMount(request) || request.cancelled || request.signal?.aborted || projectState.projectSwitching) return null;
      request.preview = { ...info, revision: info.baseRevision, isPrebuiltSample: false };
      if (live) {
        request.validateLiveTarget = () => {
          if (!request.preview || !matches(request.preview)) return false;
          if (!live.canSwap()) { live.fail("blocked"); return false; }
          return true;
        };
        if (!request.validateLiveTarget()) return null;
      }
      if (!isLiveGrowth) shell.setActiveTab("game");
      const mounted = await mountPreviewRequest(request);
      if (confirmationRejected) throw new Error("Candidate mount confirmation was rejected");
      return mounted;
    } catch (err) {
      if (live) {
        const message = String(err);
        live.fail(/base revision|cas version/i.test(message) ? "base"
          : /候选已不可用|expired|superseded/i.test(message) ? "expired"
          : /runtime error/i.test(message) ? "runtime"
          : /ready frame|frame negotiation/i.test(message) ? "frame"
          : /iframe/i.test(message) ? "load"
          : /confirmation/i.test(message) || settlingDraft?.request === request ? "confirmation" : "prepare");
      }
      const current = stage.getCurrentPreview();
      let restoredPrevious = Boolean(
        previousBeforeStart &&
        current &&
        current.origin === previousBeforeStart.origin &&
        current.artifactDigestHex === previousBeforeStart.artifactDigestHex,
      );
      if (
        !restoredPrevious &&
        !request.cancelled &&
        isCurrentMount(request) &&
        !current &&
        previousBeforeStart &&
        previousBeforeStart.projectSessionId === snap.projectSessionId &&
        !projectState.projectSwitching
      ) {
        const restored = await restoreVerifiedFallbackPreview(
          snap,
          previousBeforeStart,
          previousMutedBeforeStart,
          previousSelectionBeforeStart,
          request,
        );
        restoredPrevious = Boolean(restored);
        if (restored) live?.trace("rollback");
      }
      if (!isLiveGrowth && !request.cancelled && isCurrentMount(request) && !/superseded/i.test(String(err))) {
        shell.showToast(
          formatDeferredPreviewFailureMessage(err, Boolean(candidateId), restoredPrevious),
          4200,
        );
      }
      return null;
    } finally {
      try {
        if (!candidateAccepted) await request.settleCandidate?.(false).catch(() => false);
        if (localState.draftRequest === request) localState.draftRequest = null;
        if (localState.pendingMount === request) resumeDeferredMount();
        renderDraftPreviewBar();
      } finally {
        if (settlingDraft?.request === request) settlingDraft = null;
        finishSettlement?.();
      }
    }
  }

  async function stopDraftPreview(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !desktop.stopDraftPreview) return;
    const pending = localState.draftRequest ?? localState.pendingMount;
    if (pending?.deferredHostLease && isCurrentMount(pending)) {
      if (settlingDraft?.request === pending) {
        await settlingDraft.done;
        return;
      }
      pending.cancelled = true;
      localState.draftRequest = null;
      releasePendingMount();
      renderDraftPreviewBar();
      if (mountingStage?.request === pending) {
        const { controller, result } = mountingStage;
        controller.abort();
        await result?.catch(() => null);
      } else {
        const previous = stage.getRollbackPreview();
        if (!stage.getCurrentPreview() && previous) {
          await restoreVerifiedFallbackPreview(snap, previous, stage.isPreviewMuted(), stageState.selectedObject?.objectId, pending);
        }
      }
      return;
    }
    const restorePreview = Boolean(
      stage.getCurrentPreview()?.isDraft ||
      (!stage.getCurrentPreview() && stage.getRollbackPreview()) ||
      localState.pendingMount?.preview?.isDraft,
    );
    cancelStageRecording();
    closeStageAnnotator();
    if (restorePreview) {
      setSceneInspectorOpen(false);
      resetSceneInspector();
    }
    const requestSequence = ++localState.mountRequestSeq;
    localState.draftRequest = null;
    releasePendingMount();
    mountingStage?.controller.abort();
    renderDraftPreviewBar();
    try {
      const stopped = await desktop.stopDraftPreview({ projectId: snap.project.projectId, projectSessionId: snap.projectSessionId });
      if ((restorePreview || stopped.stoppedActiveDraft) &&
          requestSequence === localState.mountRequestSeq && shell.isCurrentWorkspaceRevision(snap)) {
        if (snap.pointers.previewRev === null && snap.project.skeletonId === "blank") {
          await stage.unmount(dom.stageFrame);
          context.projects.renderBlankStageBanner();
          shell.updateStatusChrome();
        } else {
          await mountPreviewRevision({ projectSessionId: snap.projectSessionId, captureFreeze: true });
        }
      }
    } catch (err) {
      if (requestSequence === localState.mountRequestSeq && shell.isCurrentWorkspaceRevision(snap)) {
        shell.showToast(tr(`退出草稿预览失败：${err instanceof Error ? err.message : String(err)}`, `Failed to exit draft preview: ${err instanceof Error ? err.message : String(err)}`), 3600);
      }
    }
  }

  async function playLatestAiRevision(snap: StudioProjectSnapshot): Promise<void> {
    if (!shell.isCurrentWorkspaceRevision(snap) || snap.pointers.previewRev === null || shell.isAnyWriteRunning()) return;
    shell.setActiveTab("game");
    try {
      if (stage.getAbState()?.active) {
        await exitAbCompare();
      } else {
        await mountPreviewRevision({ projectSessionId: snap.projectSessionId, revision: snap.pointers.previewRev, captureFreeze: true });
      }
    } catch (err) {
      if (shell.isCurrentWorkspaceRevision(snap)) {
        shell.showToast(tr(`试玩启动失败：${err instanceof Error ? err.message : String(err)}`, `Failed to start playtest: ${err instanceof Error ? err.message : String(err)}`));
      }
    }
  }

  async function mountPreviewRequest(request: DeferredMountRequest): Promise<PreviewSessionInfo | null> {
    if (request.settleCandidate || request.isLiveGrowth) return mountPreviewFrame(request);
    pendingFormalMount = request;
    context.exporter?.syncCloudPublishModalWithWorkspace?.();
    try {
      const mounted = await mountPreviewFrame(request);
      if (mounted && isCurrentMount(request) && stage.getCurrentPreview() === mounted) {
        explicitlyMountedHistory = request.explicitHistoricalSelection ? mounted : null;
      }
      return mounted;
    } finally {
      if (pendingFormalMount === request) {
        pendingFormalMount = null;
        context.exporter?.syncCloudPublishModalWithWorkspace?.();
      }
    }
  }

  async function mountPreviewFrame(request: DeferredMountRequest): Promise<PreviewSessionInfo | null> {
    const snap = projectState.snapshot;
    const canMount = () => {
      if (!isCurrentMount(request) || request.cancelled || request.signal?.aborted) return false;
      if (request.validateLiveTarget?.() === false) return false;
      if (hasUsableStageBox() && (!request.isLiveGrowth || shellState.activeTab === "game")) return true;
      request.live?.fail("blocked");
      if (!request.isLiveGrowth) localState.pendingMount = request;
      return false;
    };
    if (!snap || !canMount()) return null;

    const preview = request.preview ?? await desktop.startPreview({
      projectId: snap.project.projectId,
      projectSessionId: request.projectSessionId,
      ...(request.revision !== undefined ? { revision: request.revision } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.sceneId !== undefined ? { sceneId: request.sceneId } : {}),
    });
    request.preview = preview;
    if (preview.projectSessionId !== request.projectSessionId || !canMount()) return null;
    // A formal replacement can be declined until navigation starts. The mount
    // itself advances the generation, so this predicate must run only once.
    if (!request.settleCandidate && request.canSwap?.() === false) return null;

    const deferStageCommit = Boolean(request.deferStageCommit || request.settleCandidate || request.isLiveGrowth);
    if (!deferStageCommit) {
      dom.godotStageBanner.classList.add("hidden");
      if (preview.isDraft) {
        dom.blankStageBanner.classList.add("hidden");
        context.projects.stopBlankStageCreatingVisual?.();
      }
      clearSelectionUi();
      resetStageProfiler();
    }

    const controller = new AbortController();
    const mounting: NonNullable<typeof mountingStage> = { request, controller };
    mountingStage = mounting;
    const ab = request.abCommit;
    const previousSelection = stageState.selectedObject?.objectId;
    const isCandidatePreview = Boolean(preview.candidateId || request.candidateId || request.isLiveGrowth);
    const viewingWorkspaceRevision = !isCandidatePreview && preview.revision === snap.pointers.previewRev;
    const tuningSpecs = viewingWorkspaceRevision ? snap.config?.specs : undefined;
    let mounted: Awaited<ReturnType<SingleStageController["mount"]>>;
    let restored: PreviewSessionInfo | undefined;
    try {
      mounting.result = stage.mount(dom.stageFrame, {
        preview,
        enableBridge: true,
        muted: Boolean(request.muted),
        locale: context.settings?.getLocale?.() ?? stage.getPreviewLocale(),
        captureFreezeFrame: Boolean(request.captureFreeze),
        onFreezeFrame: setFreezeFrame,
        captureRect: request.isLiveGrowth ? captureCandidateFreeze : captureStageFreezeUrl,
        canMount,
        signal: request.signal ? AbortSignal.any([request.signal, controller.signal]) : controller.signal,
        ...(request.settleCandidate ? { candidateSwap: {
          ...(request.live ? {
            trace: request.live.trace,
            onFreezeFailed: () => request.live?.fail("freeze"),
            canPublishConfirmed: () => isCurrentMount(request) && !projectState.projectSwitching &&
              !request.signal?.aborted && state.turn.activeTurnToken === request.live!.expected.turnToken &&
              projectState.snapshot?.project.projectId === request.live!.expected.projectId,
          } : {}),
          canLeaveCurrentFrame: () => {
            if (request.canSwap?.() === false) { request.live?.fail("blocked"); return false; }
            return true;
          },
          canRestore: () =>
            isCurrentMount(request) &&
            !projectState.projectSwitching &&
            projectState.snapshot?.projectSessionId === request.projectSessionId,
          preserveRollback: () =>
            !projectState.projectSwitching &&
            projectState.snapshot?.projectSessionId === request.projectSessionId,
          settle: request.settleCandidate,
          onRestored: (preview) => { restored = preview; },
          ...(request.requireFreezeFrame !== undefined
            ? { requireFreezeFrame: request.requireFreezeFrame }
            : {}),
          ...(request.requireFrameReady !== undefined
            ? { requireFrameReady: request.requireFrameReady }
            : {}),
          ...(request.restorePreviousPreview
            ? { restorePreview: request.restorePreviousPreview }
            : {}),
        } } : {}),
        ...(tuningSpecs ? { tuningSpecs } : {}),
        ...(ab ? {
          abState: {
            active: true,
            revA: ab.revA,
            revB: ab.revB,
            showing: ab.side,
            seed: ab.seed,
            sceneId: ab.sceneId,
            displayedConfigValues: { ...ab.displayedConfigValues },
          },
        } : {}),
      });
      mounted = await mounting.result;
    } finally {
      if (mountingStage === mounting) mountingStage = null;
      if (restored && isCurrentMount(request)) {
        await restorePreviewEditsAndSelection(snap, restored, previousSelection, request);
      }
    }
    if (!mounted.mounted || !isCurrentMount(request)) return null;
    if (deferStageCommit) {
      dom.godotStageBanner.classList.add("hidden");
      if (request.isLiveGrowth || preview.isDraft) {
        dom.blankStageBanner.classList.add("hidden");
        context.projects.stopBlankStageCreatingVisual?.();
      }
      clearSelectionUi();
      resetStageProfiler();
    }
    if (
      shouldReplayCommittedDraftPatches({
        abActive: Boolean(ab),
        isCandidatePreview,
        bridgeConnected: mounted.bridge.mode === "connected",
        viewingWorkspaceRevision,
        aiPreviewPending: stageState.aiPreviewPending,
      })
    ) {
      const stillCurrent = await replayEditableDraftState(snap, request);
      if (!stillCurrent) return null;
    }

    if (!ab && !preview.isDraft && stageState.aiPreviewPending && preview.revision === projectState.snapshot?.pointers.previewRev) {
      stageState.aiPreviewPending = false;
      context.stream.renderStream();
    }
    if (localState.draftRequest === request) localState.draftRequest = null;
    shell.updateStatusChrome();
    context.tuning.renderTuningPanel();
    context.revisions.renderVersionPopover();
    context.liveGrowth?.syncProjectSnapshot(projectState.snapshot, preview);
    renderDraftPreviewBar();
    return preview;
  }

  async function mountAbSide(
    reqSeq: number,
    side: "A" | "B",
    revA: number,
    revB: number,
    seed: number,
    sceneId: string,
  ): Promise<boolean> {
    const snap = projectState.snapshot;
    if (!snap) return false;
    const targetRev = side === "A" ? revA : revB;
    pendingAbSelectionSeq = reqSeq;
    context.exporter?.syncCloudPublishModalWithWorkspace?.();

    try {
      const summary = await desktop.getRevisionSummary({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
        revision: targetRev,
        includeFileDiff: false,
      });
      if (reqSeq !== localState.abRequestSeq || projectState.snapshot?.projectSessionId !== snap.projectSessionId) {
        return false;
      }

      const preview = await mountPreviewRevision({
        projectSessionId: snap.projectSessionId,
        revision: targetRev,
        seed,
        sceneId,
        captureFreeze: true,
        abCommit: {
          reqSeq,
          revA,
          revB,
          side,
          seed,
          sceneId,
          displayedConfigValues: { ...summary.configValues },
        },
      });
      return Boolean(preview);
    } catch (err) {
      if (reqSeq !== localState.abRequestSeq || /superseded/i.test(String(err))) {
        return false;
      }
      shell.showToast(tr(`A/B 切换失败：${err instanceof Error ? err.message : String(err)}`, `A/B switch failed: ${err instanceof Error ? err.message : String(err)}`), 3600);
      return false;
    } finally {
      if (pendingAbSelectionSeq === reqSeq) {
        pendingAbSelectionSeq = null;
        context.exporter?.syncCloudPublishModalWithWorkspace?.();
      }
    }
  }

  async function startAbCompare(revA: number, revB: number): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || revA === revB || shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap)) return;
    const curPreview = stage.getCurrentPreview();
    const seed = curPreview?.seed ?? 42;
    const sceneId = curPreview?.sceneId ?? "cove-main";

    // Snapshot user's editable draft before locking into read-only A/B compare
    if (!tuningState.savedPreAbDraft) {
      tuningState.savedPreAbDraft = {
        draftValues: { ...tuningState.draftValues },
        dirtyKeys: [...tuningState.dirtyKeys],
      };
    }

    const reqSeq = ++localState.abRequestSeq;
    slotAdoption.closePopover();
    shell.setActiveTab("game");
    stage.setAbState({
      active: true,
      revA,
      revB,
      showing: "A",
      seed,
      sceneId,
      displayedConfigValues: null,
    });
    context.tuning.renderTuningPanel();
    shell.updateStatusChrome();

    // Wait a frame if tab just became visible so stage box has real dimensions
    await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
    const ok = await mountAbSide(reqSeq, "A", revA, revB, seed, sceneId);
    if (ok) {
      shell.showToast(tr(`单舞台只读 A/B 对比中：v${revA} ↔ v${revB}（同 seed=${seed}）`, `Read-only A/B compare: v${revA} ↔ v${revB} (seed=${seed})`));
    }
  }

  async function switchAbSide(side: "A" | "B"): Promise<void> {
    const ab = stage.getAbState();
    if (!ab || !ab.active) return;
    const reqSeq = ++localState.abRequestSeq;
    await mountAbSide(reqSeq, side, ab.revA, ab.revB, ab.seed, ab.sceneId);
  }

  async function exitAbCompare(): Promise<void> {
    const snap = projectState.snapshot;
    const ab = stage.getAbState();
    localState.abRequestSeq++;
    stage.setAbState(null);

    if (tuningState.savedPreAbDraft) {
      tuningState.draftValues = { ...tuningState.savedPreAbDraft.draftValues };
      tuningState.dirtyKeys = new Set(tuningState.savedPreAbDraft.dirtyKeys);
      tuningState.savedPreAbDraft = null;
    }

    context.tuning.renderTuningPanel();
    shell.updateStatusChrome();
    if (snap && snap.pointers.previewRev !== null && ab) {
      await mountPreviewRevision({
        revision: snap.pointers.previewRev,
        seed: ab.seed,
        sceneId: ab.sceneId,
        captureFreeze: true,
      });
    }
  }

  async function handleCaptureProjectCover(): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || !stage.getCurrentPreview() || stageState.coverCaptureBusy || projectState.projectSwitching) return;
    if (typeof desktop.saveProjectCover !== "function") {
      shell.showToast(tr("当前桌面桥接暂不支持保存项目封面", "Saving project covers is not supported by this desktop bridge"), 3000);
      return;
    }
    const fixedProjectId = snap.project.projectId;
    const fixedSessionId = snap.projectSessionId;
    const isCurrent = () => !projectState.projectSwitching && projectState.snapshot?.projectSessionId === fixedSessionId;
    const navGen = shell.getSurfaceNavGen?.();
    const mountGen = stage.getMountGeneration();
    stageState.coverCaptureBusy = true;
    shell.updateStatusChrome();
    try {
      const pngDataUrl = await captureStageFreezeUrl();
      if (!isCurrent() || shell.getSurfaceNavGen?.() !== navGen || stage.getMountGeneration() !== mountGen ||
          !hasUsableStageBox()) return;
      if (!pngDataUrl) {
        shell.showToast(tr("未能截取到舞台画面，请确保游戏正在试玩页运行", "Could not capture stage frame. Make sure the game is running in the Play tab."), 3200);
        return;
      }
      await desktop.saveProjectCover({
        projectId: fixedProjectId,
        projectSessionId: fixedSessionId,
        pngDataUrl,
      });
      context.projects.invalidateHomeCover?.(snap.workspaceDir, fixedProjectId);
      await context.projects.refreshManagedProjects();
      if (dom.projectsHubModal.classList.contains("open")) context.projects.renderProjectsHubGrid();
      if (isCurrent()) {
        shell.showToast(tr("已更新项目封面（将显示在项目中心）", "Project cover updated (shown in Projects)"), 3200);
      }
    } catch (err) {
      if (isCurrent()) shell.showToast(tr(`封面抓拍失败：${err instanceof Error ? err.message : String(err)}`, `Cover capture failed: ${err instanceof Error ? err.message : String(err)}`), 3600);
    } finally {
      stageState.coverCaptureBusy = false;
      shell.updateStatusChrome();
    }
  }

  function formatRecordingTimer(sec: number): string {
    const safe = Math.max(0, Math.floor(sec));
    const mm = String(Math.floor(safe / 60)).padStart(2, "0");
    const ss = String(safe % 60).padStart(2, "0");
    return `${mm}:${ss}`;
  }

  function isCurrentRecording(recording: ActiveStageRecording): boolean {
    return stageRecording === recording && shellState.activeTab === "game" && !projectState.projectSwitching &&
      projectState.snapshot?.projectSessionId === recording.projectSessionId && stage.getCurrentPreview() === recording.preview;
  }

  function cancelStageRecording(): void {
    if (!stageRecording) return;
    const { recorder, audio } = stageRecording;
    stageRecording = null;
    window.removeEventListener("pagehide", cancelStageRecording);
    audio?.cancel();
    recorder?.cancel();
    localState.stageRecordingSec = 0;
    shell.updateStatusChrome();
  }

  function finalizeStageRecording(recording: ActiveStageRecording): Promise<void> {
    if (recording.finalizing) return recording.finalizing;
    if (stageRecording !== recording) return Promise.resolve();
    recording.finalizing = Promise.resolve().then(async () => {
      try {
        if (!isCurrentRecording(recording)) return;
        recording.audio?.stop();
        const clip = await recording.recorder?.stop();
        if (!isCurrentRecording(recording)) return;
        if (!clip) {
          shell.showToast(tr("录屏时长过短或已取消", "Recording was too short or cancelled"), 2400);
          return;
        }
        if (activeStudioClip?.clip === lastRecordedClip?.clip &&
            !dom.clipStudioModal.classList.contains("open")) activeStudioClip = null;
        lastRecordedClip = { projectSessionId: recording.projectSessionId, clip };
        if (typeof desktop.pickExportClipPath !== "function" || typeof desktop.saveStageClip !== "function") {
          shell.showToast(tr("当前桌面桥接暂不支持保存录屏", "Saving recordings is not supported by this desktop bridge"), 3000);
          return;
        }
        const slug = recording.projectName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "pressmake";
        const picked = await desktop.pickExportClipPath(`${slug}-clip.webm`);
        if (picked.canceled || !isCurrentRecording(recording)) return;

        const bytes = new Uint8Array(await clip.blob.arrayBuffer());
        if (!isCurrentRecording(recording)) return;
        const saved = await desktop.saveStageClip({
          projectId: recording.projectId,
          projectSessionId: recording.projectSessionId,
          outClipPath: picked.path,
          bytesBase64: encodeUint8ArrayToBase64(bytes),
        });
        if (isCurrentRecording(recording)) {
          shell.showToast(
            tr(
              `已保存实机录屏（${clip.durationSec.toFixed(1)}s，${Math.round(saved.bytes / 1024)} KB）`,
              `Saved gameplay clip (${clip.durationSec.toFixed(1)}s, ${Math.round(saved.bytes / 1024)} KB)`,
            ),
            3600,
          );
        }
      } catch (err) {
        if (isCurrentRecording(recording)) {
          shell.showToast(tr(`保存录屏失败：${err instanceof Error ? err.message : String(err)}`, `Failed to save recording: ${err instanceof Error ? err.message : String(err)}`), 4000);
        }
      } finally {
        if (stageRecording === recording) cancelStageRecording();
      }
    });
    shell.updateStatusChrome();
    return recording.finalizing;
  }

  async function handleToggleStageRecording(): Promise<void> {
    if (stageRecording) {
      if (stageRecording.started) await finalizeStageRecording(stageRecording);
      return;
    }
    const snap = projectState.snapshot;
    const preview = stage.getCurrentPreview();
    if (!snap || !preview || preview.projectSessionId !== snap.projectSessionId ||
        shellState.activeTab !== "game" || projectState.projectSwitching) return;

    const hasNativeSub =
      typeof desktop.startStageFrameCapture === "function" &&
      typeof desktop.stopStageFrameCapture === "function" &&
      typeof desktop.ackStageFrameCapture === "function" &&
      typeof desktop.updateStageFrameCaptureRect === "function" &&
      typeof desktop.onStageFrame === "function";

    const frameSession: StageClipFrameSessionAdapter | undefined = hasNativeSub
      ? {
          projectSessionId: snap.projectSessionId,
          start: async (captureId, targetFps) => {
            const rect = readStageFrameCssRect();
            if (!rect || !desktop.startStageFrameCapture) return false;
            const started = await desktop.startStageFrameCapture({
              captureId,
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              rect,
              fps: targetFps,
              format: "jpeg",
              jpegQuality: 82,
            });
            return started.captureId === captureId && started.projectSessionId === snap.projectSessionId;
          },
          stop: async (captureId) => {
            await desktop.stopStageFrameCapture?.({ captureId });
          },
          ack: async (captureId, seq) => {
            await desktop.ackStageFrameCapture?.({ captureId, seq });
          },
          onFrame: (cb) => desktop.onStageFrame!(cb),
          watchRect: watchStageCaptureRect,
        }
      : undefined;

    const recording: ActiveStageRecording = {
      recorder: null,
      audio: null,
      preview,
      projectId: snap.project.projectId,
      projectSessionId: snap.projectSessionId,
      projectName: snap.project.name,
      started: false,
      finalizing: null,
    };
    stageRecording = recording;
    window.addEventListener("pagehide", cancelStageRecording);
    localState.stageRecordingSec = 0;
    shell.updateStatusChrome();
    try {
      recording.audio = stage.bridge.startRecordingAudio(() =>
        isCurrentRecording(recording) && !stage.isPreviewMuted() && !stage.isMuteAwaitingGesture());
      const audioStream = recording.audio ? await recording.audio.ready : null;
      if (!isCurrentRecording(recording)) {
        if (stageRecording === recording) cancelStageRecording();
        return;
      }
      recording.recorder = new StageClipRecorder({
        captureFrame: () => isCurrentRecording(recording) ? captureStageFreezeUrl() : Promise.resolve(null),
        ...(frameSession ? { frameSession } : {}),
        audioStream,
        fps: frameSession ? 24 : 12,
        maxDurationSec: 30,
        onTick: (sec) => {
          if (stageRecording !== recording || recording.finalizing) return;
          if (!isCurrentRecording(recording)) return cancelStageRecording();
          localState.stageRecordingSec = sec;
          shell.updateStatusChrome();
        },
        onAutoStop: () => { void finalizeStageRecording(recording); },
      });
      const started = await recording.recorder.start();
      if (!started || !isCurrentRecording(recording)) {
        if (stageRecording === recording) cancelStageRecording();
        return;
      }
      recording.started = true;
      shell.updateStatusChrome();
      shell.showToast(tr("开始录制舞台实机画面（最长 30 秒，再次点击停止保存）", "Recording gameplay stage (max 30s — click again to stop & save)"), 2600);
    } catch (err) {
      const current = isCurrentRecording(recording);
      if (stageRecording === recording) cancelStageRecording();
      if (!current) return;
      shell.showToast(tr(`无法启动录屏：${err instanceof Error ? err.message : String(err)}`, `Could not start recording: ${err instanceof Error ? err.message : String(err)}`), 3600);
    }
  }

  function syncPickModeBanner(): void {
    const banner = document.getElementById("pick-mode-banner");
    banner?.classList.toggle("visible", localState.pickMode && !stageState.selectedObject);
  }

  let pickRequest = 0;
  let pickStart: { x: number; y: number; id: number } | null = null;

  function setPickMode(active: boolean): void {
    pickRequest++;
    pickStart = null;
    if (active) {
      pointEdit.cancel({ restoreFocus: false });
      closeStageAnnotator();
      if (stageState.selectedObject) {
        renderSelectedObjectUi(null);
        void stage.bridge.select(null);
      }
    }
    localState.pickMode = active;
    dom.pickOverlay.classList.toggle("active", active);
    dom.btnPickMode.classList.toggle("active", active);
    if (!active) {
      dom.pickReticle.classList.remove("visible");
    }
    syncPickModeBanner();
    syncStageFloatingHud();
    context.liveGrowth?.refreshStageAvailability?.();
  }

  function renderSelectedObjectUi(obj: ProjectedStageObject | null): void {
    if (stageState.selectedObject?.objectId !== obj?.objectId) stageState.creatorTarget = null;
    stageState.selectedObject = obj;
    syncPickModeBanner();
    if (!obj) {
      dom.pickReticle.classList.remove("visible");
      dom.selectionChip.classList.remove("visible");
      dom.composerSelectionChip.classList.remove("open");
      context.objectInspector?.render(null);
      slotAdoption.syncSelectedObject(null);
      return;
    }

    const b = obj.screenBounds;
    if (b && b.w > 0 && b.h > 0) {
      dom.pickReticle.style.left = `${(b.x * 100).toFixed(2)}%`;
      dom.pickReticle.style.top = `${(b.y * 100).toFixed(2)}%`;
      dom.pickReticle.style.width = `${(b.w * 100).toFixed(2)}%`;
      dom.pickReticle.style.height = `${(b.h * 100).toFixed(2)}%`;
      dom.pickReticle.classList.add("visible");
    } else {
      dom.pickReticle.classList.remove("visible");
    }

    dom.selectionChipText.textContent = tr(`已选中：${obj.label} (${obj.objectId})`, `Selected: ${obj.label} (${obj.objectId})`);
    dom.selectionChip.classList.add("visible");

    dom.composerSelectionLabel.textContent = tr(`舞台选中：${obj.label}`, `Stage Selected: ${obj.label}`);
    dom.composerSelectionChip.classList.add("open");
    context.objectInspector?.render(obj);
    slotAdoption.syncSelectedObject(obj);
  }

  function clearSelectionUi(): void {
    localState.pendingReselectEntityId = null;
    setPickMode(false);
    renderSelectedObjectUi(null);
    if (stage.getBridgeMode() === "connected") {
      void stage.bridge.select(null);
    }
  }

  async function handlePickAtNormalized(normX: number, normY: number): Promise<ProjectedStageObject | null> {
    if (stage.getBridgeMode() !== "connected") return null;
    const preview = stage.getCurrentPreview();
    const request = ++pickRequest;
    const mount = stage.getMountGeneration();
    const hit = await stage.bridge.pick(normX, normY);
    if (request !== pickRequest || stage.getCurrentPreview() !== preview || stage.getMountGeneration() !== mount ||
        projectState.projectSwitching || projectState.snapshot?.projectSessionId !== preview?.projectSessionId ||
        stage.getBridgeMode() !== "connected" || pointEdit.isActive()) return null;
    renderSelectedObjectUi(hit);
    if (hit) {
      setPickMode(false);
    } else {
      shell.showToast(tr("该位置未命中可选对象，试试点击游戏里的角色或道具", "No selectable object at that spot — try clicking a character or prop"));
    }
    return hit;
  }

  function focusCreatorTarget(target: HTMLElement): void {
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    target.scrollIntoView({ behavior: reducedMotion ? "instant" : "smooth", block: "nearest" });
  }

  function jumpToSelectedObject(tab: "tuning" | "assets"): void {
    const object = stageState.selectedObject;
    if (!object) return;
    const snap = projectState.snapshot;
    if (tab === "tuning") {
      stageState.creatorTarget = { tab, keys: getSelectedObjectTuningKeys(object, snap?.config?.specs ?? []) };
      shell.setActiveTab(tab);
      context.tuning.renderTuningPanel();
      focusCreatorTarget(dom.fullTuneList.querySelector<HTMLElement>(".creator-target-focus") ?? dom.fullTuneList);
    } else {
      const slots = (snap?.assetsManifest?.slots ?? []).filter((slot) => context.assets.isVisualSlotKind(slot.kind));
      stageState.creatorTarget = { tab, slotId: getSelectedObjectAssetSlot(object, slots) };
      context.assets.selectVisualCategory();
      shell.setActiveTab(tab);
      context.assets.renderAssetsPanel();
      focusCreatorTarget(dom.assetSlotGrid.querySelector<HTMLElement>(".creator-target-focus") ?? dom.assetSlotGrid);
    }
  }

  const viewportSync = createViewportProjectionSync(stage, (preview) =>
    !localState.stageTransitioning && !projectState.projectSwitching &&
    preview.projectSessionId === projectState.snapshot?.projectSessionId && isLiveStageUnderlayVisible());

  function bindEvents(): void {
    const onStageViewportResize = () => {
      setStageMoreOpen(false);
      syncStageFloatingHud();
    };
    window.addEventListener("resize", onStageViewportResize);
    dom.stageFrame.addEventListener("load", () => {
      // A restored tab can finish navigating before its first non-zero layout.
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(onStageLayout);
    });
    function onStageLayout() {
      if (localState.pendingMount && hasUsableStageBox()) resumeDeferredMount();
      syncStageFloatingHud();
      context.liveGrowth?.refreshStageAvailability?.();
    }
    if (typeof ResizeObserver === "function") {
      const hudObserver = new ResizeObserver((entries) => {
        onStageLayout();
        const frame = entries.find(entry => entry.target === dom.stageFrame);
        if (!frame) return;
        if (frame.contentRect.width && frame.contentRect.height) viewportSync.resize();
        else viewportSync.reset();
      });
      hudObserver.observe(dom.stageFrame);
      hudObserver.observe(dom.stageFrameBox);
      hudObserver.observe(dom.stageMorePopover);
      hudObserver.observe(dom.stagePane);
    }
    syncStageFloatingHud();
    document.addEventListener("fullscreenchange", () => {
      if (!document.fullscreenElement && stageState.stageFullscreen) {
        setStageFullscreen(false);
      }
    });
    const restartStage = async () => {
      const cur = stage.getCurrentPreview();
      if (!cur) return;
      if (stage.getBridgeMode() === "connected") {
        const ok = await stage.bridge.restart(cur.seed, true);
        if (ok) return;
      }
      await mountPreviewRevision({
        ...(cur.isDraft ? { preview: cur } : cur.revision !== null ? { revision: cur.revision } : {}),
        seed: cur.seed,
        sceneId: cur.sceneId,
        captureFreeze: true,
      });
    };
    const returnToGameTitleScreen = async () => {
      const cur = stage.getCurrentPreview();
      if (!cur) return;
      await mountPreviewRevision({
        ...(cur.isDraft ? { preview: cur } : cur.revision !== null ? { revision: cur.revision } : {}),
        seed: cur.seed,
        sceneId: cur.sceneId,
        captureFreeze: true,
      });
    };
    dom.btnStageTitle.addEventListener("click", () => void returnToGameTitleScreen());
    dom.btnStageRestart.addEventListener("click", () => void restartStage());
    dom.btnStopDraftPreview.addEventListener("click", () => void stopDraftPreview());
    dom.btnStageMore.addEventListener("click", () => setStageMoreOpen(!dom.stageMorePopover.classList.contains("open")));
    dom.stageMorePopover.addEventListener("click", (ev) => {
      if (ev.target instanceof Element && ev.target.closest(".pm-lg-details")) return;
      if (ev.target instanceof Element && ev.target.closest("button:not(:disabled)")) {
        setStageMoreOpen(false);
        dom.btnStageMore.focus();
      }
    }, { capture: true });
    dom.btnAspectToggle.addEventListener("click", () => {
      if (stage.getAbState()?.active) return;
      applyStageViewportPreset(stageState.mobileAspect ? "desktop-16x9" : "mobile-9x16");
    });
    dom.diagStagePresetSelect.addEventListener("change", () => {
      if (stage.getAbState()?.active) {
        dom.diagStagePresetSelect.value = localState.viewportPreset;
        return;
      }
      const picked = dom.diagStagePresetSelect.value;
      if (isStageViewportPreset(picked)) {
        applyStageViewportPreset(picked);
      }
    });
    dom.btnPickMode.addEventListener("click", () => {
      setPickMode(!localState.pickMode);
      if (localState.pickMode) document.getElementById("btn-pick-cancel")?.focus({ preventScroll: true });
    });
    // This tool only selects an object with a click. A box drag belongs to Edit here.
    dom.pickOverlay.addEventListener("pointerdown", (ev) => {
      pickStart = null;
      pickRequest++;
      if (localState.pickMode && ev.isPrimary && ev.button === 0) {
        pickStart = { x: ev.clientX, y: ev.clientY, id: ev.pointerId };
      }
    });
    dom.pickOverlay.addEventListener("pointermove", (ev) => {
      if (pickStart && Math.hypot(ev.clientX - pickStart.x, ev.clientY - pickStart.y) > 5) pickStart = null;
    });
    dom.pickOverlay.addEventListener("pointerleave", () => { pickStart = null; });
    dom.pickOverlay.addEventListener("pointercancel", () => { pickStart = null; });
    dom.pickOverlay.addEventListener("pointerup", (ev) => {
      const start = pickStart;
      pickStart = null;
      if (!localState.pickMode || !start || start.id !== ev.pointerId || ev.button !== 0 ||
          Math.hypot(ev.clientX - start.x, ev.clientY - start.y) > 5) return;
      const rect = dom.stageFrame.getBoundingClientRect();
      const mapped = clientPointToNormalizedStageCoords(rect, ev.clientX, ev.clientY);
      if (!mapped.inside) return;
      void handlePickAtNormalized(mapped.normX, mapped.normY);
    });
    dom.btnSelClear.addEventListener("click", () => clearSelectionUi());
    dom.btnClearComposerSelection.addEventListener("click", () => clearSelectionUi());
    dom.btnSelTune.addEventListener("click", () => jumpToSelectedObject("tuning"));
    dom.btnSelAsset.addEventListener("click", () => jumpToSelectedObject("assets"));
    document.getElementById("btn-sel-annotate")?.addEventListener("click", () => void openStageAnnotator());
    document.getElementById("btn-pick-to-annotate")?.addEventListener("click", () => void openStageAnnotator());
    document.getElementById("btn-pick-cancel")?.addEventListener("click", () => {
      setPickMode(false);
      dom.btnStageMore.focus();
    });
    document.getElementById("btn-more-annotate")?.addEventListener("click", () => void openStageAnnotator());
    el("btn-jump-art-bible").addEventListener("click", () => {
      context.assets.selectVisualCategory();
      shell.setActiveTab("assets");
      context.assets.applyAssetsCategoryFilter();
      context.assets.openArtStyleDrawer?.();
      focusCreatorTarget(dom.assetsArtBibleSection);
    });
    dom.btnAbToggle.addEventListener("click", () => {
      const ab = stage.getAbState();
      if (ab?.active) {
        void exitAbCompare();
        return;
      }
      const snap = projectState.snapshot;
      if (!snap || snap.revisions.length < 2) return;
      const sorted = [...snap.revisions].sort((a, b) => a.revision - b.revision);
      const revB = sorted[sorted.length - 1]!.revision;
      const revA = sorted[sorted.length - 2]!.revision;
      void startAbCompare(revA, revB);
    });
    dom.btnAbA.addEventListener("click", () => void switchAbSide("A"));
    dom.btnAbB.addEventListener("click", () => void switchAbSide("B"));
    dom.btnAbClose.addEventListener("click", () => void exitAbCompare());
    dom.btnCaptureCover.addEventListener("click", () => void handleCaptureProjectCover());
    dom.btnRecordClip.addEventListener("click", () => void handleToggleStageRecording());
    dom.btnDiagnosticsToggle.addEventListener("click", () => {
      localState.diagnosticsOpen = !localState.diagnosticsOpen;
      renderDiagnosticsDrawer();
    });
    // Fullscreen Playtest & Wave 3 Stage Tools
    dom.btnStageFullscreen.addEventListener("click", () => {
      setStageFullscreen(!stageState.stageFullscreen);
    });
    dom.btnExitFullscreen.addEventListener("click", () => {
      setStageFullscreen(false);
    });
    dom.btnTheatreToggle.addEventListener("click", () => {
      setStageTheatreMode(!stageState.theatreMode);
    });
    dom.btnExitTheatre.addEventListener("click", () => {
      setStageTheatreMode(false);
    });
    dom.btnStageAnnotate.addEventListener("click", () => void openStageAnnotator());
    pointEdit.bindEvents();
    dom.btnAnnClose.addEventListener("click", () => closeStageAnnotator());
    dom.btnAnnUndo.addEventListener("click", () => {
      annotator.undo();
    });
    dom.btnAnnClear.addEventListener("click", () => {
      annotator.clear();
    });
    dom.btnAnnAttach.addEventListener("click", () => void exportAnnotationToComposer(false));
    dom.btnAnnSend.addEventListener("click", () => void exportAnnotationToComposer(true));
    for (const btn of dom.annToolGroup.querySelectorAll<HTMLButtonElement>("[data-ann-tool]")) {
      btn.addEventListener("click", () => {
        const tool = btn.dataset.annTool as AnnotatorTool | undefined;
        if (tool) annotator.setTool(tool);
      });
    }
    for (const swatch of dom.annColorGroup.querySelectorAll<HTMLButtonElement>("[data-ann-color]")) {
      swatch.addEventListener("click", () => {
        const color = swatch.dataset.annColor;
        if (color) annotator.setColor(color);
      });
    }
    dom.stageAnnotatorCanvas.addEventListener("pointerdown", (ev) => {
      if (!localState.annotatorOpen) return;
      const pt = annotator.clientToImagePoint(ev.clientX, ev.clientY, dom.stageAnnotatorCanvas.getBoundingClientRect());
      if (!pt.inside) return;
      localState.annotatorDrawing = true;
      dom.stageAnnotatorCanvas.setPointerCapture?.(ev.pointerId);
      annotator.beginStroke({ x: pt.x, y: pt.y });
    });
    dom.stageAnnotatorCanvas.addEventListener("pointermove", (ev) => {
      if (!localState.annotatorOpen || !localState.annotatorDrawing) return;
      const pt = annotator.clientToImagePoint(ev.clientX, ev.clientY, dom.stageAnnotatorCanvas.getBoundingClientRect());
      annotator.appendPoint({ x: pt.x, y: pt.y });
    });
    const finishAnnotatorStroke = () => {
      if (!localState.annotatorDrawing) return;
      localState.annotatorDrawing = false;
      annotator.endStroke();
    };
    dom.stageAnnotatorCanvas.addEventListener("pointerup", finishAnnotatorStroke);
    dom.stageAnnotatorCanvas.addEventListener("pointercancel", finishAnnotatorStroke);

    // Live Scene Inspector
    dom.btnInspectorToggle.addEventListener("click", () => {
      setSceneInspectorOpen(!localState.inspectorOpen);
    });
    dom.btnInspectorRefresh.addEventListener("click", () => {
      void stage.bridge.requestProjection();
      sceneInspector.refresh();
    });
    dom.inspectorFilterInput.addEventListener("input", () => {
      sceneInspector.setFilter(dom.inspectorFilterInput.value);
      renderSceneInspectorView(sceneInspector.getSnapshot());
    });
    dom.btnInspectorAskAi.addEventListener("click", () => {
      const ctx = sceneInspector.formatNodePromptContext();
      if (!ctx) return;
      context.turns.setComposerPromptText(tr(`请调整以下场景对象：${ctx}\n期望改动：`, `Adjust this scene object: ${ctx}\nDesired change: `), true);
      shell.showToast(tr("已将选中对象属性带入对话输入框", "Selected object properties added to chat input"), 2400);
    });

    // Clip Trimmer & Trailer Composer Modal
    dom.btnClipStudio.addEventListener("click", () => openClipStudioModal());
    dom.btnCloseClipStudio.addEventListener("click", () => closeClipStudioModal());
    dom.clipStudioModal.addEventListener("click", (ev) => {
      if (ev.target === dom.clipStudioModal) closeClipStudioModal();
    });
    dom.btnClipImportFile.addEventListener("click", () => {
      dom.clipStudioFileInput.value = "";
      dom.clipStudioFileInput.click();
    });
    dom.clipStudioFileInput.addEventListener("change", () => {
      const file = dom.clipStudioFileInput.files?.[0];
      if (file) void importStudioClip(file);
    });
    const seekTrimEdge = (edge: "start" | "end") => {
      const trimmer = ensureClipTrimmer();
      const { loaded, durationSec, range } = trimmer.getSnapshot();
      if (!loaded || localState.clipExportBusy) return;
      const start = edge === "start"
        ? Math.min(Number(dom.clipTrimStart.value), Math.max(0, range.endSec - MIN_TRIM_SECONDS))
        : range.startSec;
      const end = edge === "end"
        ? Math.max(Number(dom.clipTrimEnd.value), Math.min(durationSec, range.startSec + MIN_TRIM_SECONDS))
        : range.endSec;
      const updated = trimmer.setRange(start, end);
      const time = trimmer.setPlayhead(edge === "start" ? updated.startSec : updated.endSec);
      if (clipVideoObjectUrl && dom.clipStudioVideo.readyState > 0) {
        dom.clipStudioVideo.pause();
        dom.clipStudioVideo.currentTime = time;
      }
    };
    dom.clipTrimStart.addEventListener("input", () => seekTrimEdge("start"));
    dom.clipTrimEnd.addEventListener("input", () => seekTrimEdge("end"));
    dom.clipStudioVideo.addEventListener("loadedmetadata", () => {
      if (clipVideoObjectUrl && clipTrimmer) dom.clipStudioVideo.currentTime = clipTrimmer.getRange().startSec;
    });
    dom.clipStudioVideo.addEventListener("play", () => {
      enforceClipPlaybackRange(true);
      stopClipPlaybackMonitor();
      clipPlaybackFrame = requestAnimationFrame(monitorClipPlayback);
    });
    dom.clipStudioVideo.addEventListener("pause", stopClipPlaybackMonitor);
    for (const event of ["timeupdate", "seeking"]) {
      dom.clipStudioVideo.addEventListener(event, () => enforceClipPlaybackRange());
    }
    dom.btnClipExportTrimmed.addEventListener("click", () => void handleExportStudioClip(false));
    dom.btnClipExportTrailer.addEventListener("click", () => void handleExportStudioClip(true));
    // LAN QR Code Mobile Playtest Modal
    dom.btnLanPreview.addEventListener("click", () => void openLanPreviewModal());
    dom.btnCloseLanModal.addEventListener("click", () => closeLanPreviewModal());
    dom.btnLanCloseKeep.addEventListener("click", () => closeLanPreviewModal());
    dom.lanPreviewModal.addEventListener("click", (e) => {
      if (e.target === dom.lanPreviewModal) closeLanPreviewModal();
    });
    dom.btnLanStop.addEventListener("click", () => void stopLanPreviewSession());
    getLanExtraNodes().primaryActionBtn?.addEventListener("click", () => void handleLanPrimaryAction());
    getLanExtraNodes().createPublicLinkBtn?.addEventListener("click", () => handleLanCreatePublicLink());
    dom.lanUrlSelect.addEventListener("change", () => {
      const pickedUrl = dom.lanUrlSelect.value;
      if (!pickedUrl) return;
      applyLanModalSelectedUrl(pickedUrl, true);
    });
    dom.btnLanCopyUrl.addEventListener("click", async () => {
      if (!isLanModalOpen() || lanModalMode !== "ready") return;
      const info = stageState.lanPreview;
      if (!info || !info.active || isLanSessionExpired(info)) {
        handleLanSessionExpired();
        return;
      }
      const text = (dom.lanQrImg.dataset.qrUrl || dom.lanUrlInput.value).trim();
      if (!text) return;
      try {
        await shell.writeClipboardText(text);
        if (stageState.lanPreview !== info || !isLanModalOpen() || dom.lanQrImg.dataset.qrUrl !== text) return;
        dom.btnLanCopyUrl.textContent = tr("已复制 ✓", "Copied ✓");
        dom.btnLanCopyUrl.classList.add("is-copied");
        if (lanCopyFeedbackTimer !== null) window.clearTimeout(lanCopyFeedbackTimer);
        lanCopyFeedbackTimer = window.setTimeout(() => {
          lanCopyFeedbackTimer = null;
          dom.btnLanCopyUrl.textContent = tr("复制链接", "Copy Link");
          dom.btnLanCopyUrl.classList.remove("is-copied");
        }, 1800);
        shell.showToast(tr("已复制试玩链接", "Playtest link copied"));
      } catch {
        shell.showToast(tr("复制失败，请检查剪贴板权限", "Copy failed — check clipboard permissions"));
      }
    });
    // Live Runtime Console / JS Error Drawer
    // The default locale skips the document-wide translation pass at startup.
    const summary = dom.stageConsoleDrawer.querySelector<HTMLElement>("#console-summary");
    if (summary) summary.textContent = tt("console.issueSummary");
    if (consoleDetails) consoleDetails.textContent = tt("console.details");
    if (consoleClose) consoleClose.textContent = tt("console.close");
    dom.btnConsoleSendAi.textContent = tt("console.sendToAi");
    dom.stageConsoleDrawer.setAttribute("aria-label", tt("stage.console"));

    function setConsoleOpen(open: boolean): void {
      localState.consoleOpen = open;
      if (open) localState.consoleFilter = "all";
      renderStageConsoleDrawer();
      (localState.consoleOpen ? dom.stageConsoleDrawer : dom.btnStageMore).focus({ preventScroll: true });
    }
    runtimeIssues?.addEventListener("click", () => setConsoleOpen(true));
    dom.btnConsoleToggle.addEventListener("click", () => setConsoleOpen(!localState.consoleOpen));
    consoleClose?.addEventListener("click", () => setConsoleOpen(false));
    dom.stageConsoleDrawer.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
      event.preventDefault();
      setConsoleOpen(false);
    });
    consoleDetails?.addEventListener("click", () => {
      localState.consoleDetailsOpen = !localState.consoleDetailsOpen;
      renderStageConsoleDrawer();
    });
    for (const pill of dom.consoleFilterPills.querySelectorAll<HTMLButtonElement>("[data-console-filter]")) {
      pill.addEventListener("click", () => {
        const f = pill.dataset.consoleFilter as "all" | "error" | "warn" | "log" | undefined;
        if (!f) return;
        localState.consoleFilter = f;
        renderStageConsoleDrawer();
      });
    }
    dom.btnConsoleClear.addEventListener("click", () => {
      stage.clearConsoleEntries();
      renderStageConsoleDrawer();
    });
    dom.btnConsoleCopy.addEventListener("click", async () => {
      const entries = stage.getConsoleEntries();
      if (entries.length === 0) {
        shell.showToast(tr("控制台当前没有可复制的日志", "No console logs to copy"));
        return;
      }
      const text = entries
        .map((e) => `[${e.timestamp}] [${e.level.toUpperCase()}] ${e.message}${e.stack ? `\n${e.stack}` : ""}`)
        .join("\n\n");
      try {
        await shell.writeClipboardText(text);
        shell.showToast(tr(`已复制 ${entries.length} 条控制台日志`, `Copied ${entries.length} console log${entries.length === 1 ? "" : "s"}`));
      } catch {
        shell.showToast(tr("复制失败，请检查系统剪贴板权限", "Copy failed — check clipboard permissions"));
      }
    });
    dom.btnConsoleSendAi.addEventListener("click", () => void handleSendConsoleErrorsToAi());
    stage.onPreviewTransition((changing) => {
      localState.stageTransitioning = changing;
      if (changing) {
        viewportSync.reset();
        closeStageAnnotator();
        pointEdit.cancel({
          restoreFocus: false,
          toastMessage: tr("预览画面已更新，本次选取已取消，请重新选取。", "The preview changed. Please select again."),
        });
        resetSceneInspector();
        cancelStageRecording();
      }
      syncSceneInspectorVisibility();
    });
    stage.bridge.onProjection((proj) => {
      if (localState.stageTransitioning) return;
      if (proj.phase === "playing") {
        const preview = stage.getCurrentPreview();
        if (preview?.candidateId && preview.revision === null) context.liveGrowth?.noteDraftPlaying?.(preview);
      }
      const now = performance.now();
      viewportSync.onProjection(proj, now);
      const sessionId = projectState.snapshot?.projectSessionId ?? null;
      if (sessionId !== localState.profilerProjectSessionId) {
        localState.profilerProjectSessionId = sessionId;
        localState.profilerSample = null;
      }
      localState.profilerSample = computeStageProfilerSample(
        localState.profilerSample,
        proj,
        now,
      );
      if (localState.diagnosticsOpen) {
        renderDiagnosticsDrawer();
      }
      scheduleInspectorRefresh();
      if (!stage.isCandidatePreview()) void context.creatorSession?.syncStageProjection(proj);
      slotAdoption.onStageProjection(proj);
      if (localState.pendingReselectEntityId) {
        const reselected = proj.objects.find((o) => o.objectId === localState.pendingReselectEntityId);
        if (reselected) {
          localState.pendingReselectEntityId = null;
          void stage.bridge.select(reselected.objectId);
          renderSelectedObjectUi(reselected);
          return;
        }
      }
      if (stageState.selectedObject && proj.selectedObjectId === stageState.selectedObject.objectId) {
        const updated = proj.objects.find((o) => o.objectId === stageState.selectedObject?.objectId);
        if (updated) {
          renderSelectedObjectUi(updated);
        }
      }
    });
    stage.bridge.onModeChange((mode: BridgeMode) => {
      if (mode !== "connected") {
        viewportSync.reset();
        resetStageProfiler();
      }
      shell.updateStatusChrome();
      context.tuning.renderTuningPanel();
    });
    stage.onConsoleEntry(() => {
      renderStageConsoleDrawer();
    });
    stage.onConsoleReset(() => {
      renderStageConsoleDrawer();
    });
  }

  function discardDeferredMount(): void {
    ++localState.mountRequestSeq;
    releasePendingMount();
    localState.draftRequest = null;
    settlingDraft = null;
    if (mountingStage) {
      mountingStage.controller.abort();
      mountingStage = null;
    }
    setFreezeFrame(null);
    resetStageProfiler();
    renderDraftPreviewBar();
  }

  function resetLanPreview(): void {
    const hadActive = Boolean(activeLanBinding || stageState.lanPreview?.active || inFlightLanStart);
    ++localState.lanPreviewSeq;
    inFlightLanStart = null;
    lanSaveSeq = null;
    activeLanBinding = null;
    clearLanExpiryTimer();
    stageState.lanPreview = null;
    renderLanPreviewModal();
    dom.btnLanPreview.classList.remove("active");
    closeLanPreviewModal();
    if (hadActive && typeof desktop.stopLanPreview === "function") {
      void enqueueLanOp(async () => {
        await desktop.stopLanPreview().catch(() => {});
      });
    }
  }

  function refreshLocale(): void {
    applyStageViewportPreset(localState.viewportPreset);
    renderStageConsoleDrawer();
    renderDiagnosticsDrawer();
    renderDraftPreviewBar();
    renderRecordingControl(stage.getCurrentPreview());
    if (stageState.selectedObject) {
      renderSelectedObjectUi(stageState.selectedObject);
    }
    if (isSceneInspectorVisible()) {
      inspectorDetailKey = "";
      renderSceneInspectorView(sceneInspector.getSnapshot());
    }
    if (isLanModalOpen()) {
      if (lanModalMode === "ready") {
        renderLanPreviewModal();
      } else if (lanModalMode === "action") {
        const elig = evaluateLanShareEligibility();
        if (elig.kind !== "ready") renderLanActionView(elig.view);
      }
    }
  }

  return {
    refreshLocale,
    resetLanPreview,
    openLanPreviewModal,
    stopLanPreviewSession,
    syncLanPreviewModalWithWorkspace,
    hasUnsavedLiveDraft,
    evaluateSealedStageTarget,
    handleLanCreatePublicLink,
    discardDeferredMount,
    applyStageAspectForSkeleton,
    applyStageViewportPreset,
    bindEvents,
    cancelStageRecording,
    captureCurrentThumbnail,
    captureStageFreezeUrl,
    clearSelectionUi,
    closeLanPreviewModal,
    deferMountForInactiveTab,
    exitAbCompare,
    handlePickAtNormalized,
    hasUsableStageBox,
    mountPreviewRevision,
    reloadActivePreview,
    startDraftPreview,
    startLiveDraftPreview,
    isStageOccupied: () => Boolean(pendingFormalMount || pendingAbSelectionSeq || localState.pendingMount ||
      (mountingStage && !mountingStage.request.isLiveGrowth) || (localState.draftRequest && !localState.draftRequest.isLiveGrowth)),
    stopDraftPreview,
    playLatestAiRevision,
    renderDiagnosticsDrawer,
    renderDraftPreviewBar,
    renderRecordingControl,
    renderStageConsoleDrawer,
    renderWave3StageChrome,
    closeStageAnnotator,
    closeClipStudioModal,
    pauseWave3ForInactiveTab,
    suspendForBackgroundSurface,
    resumeFromBackgroundSurface,
    resetWave3Tools,
    disposeWave3Tools,
    setStageTheatreMode,
    isAnnotatorOpen: () => localState.annotatorOpen || Boolean(annotator.getSession()),
    isPointEditActive: () => pointEdit.isActive(),
    openPointEdit: () => pointEdit.open(),
    cancelPointEdit: (opts?: { restoreFocus?: boolean; toastMessage?: string }) => pointEdit.cancel(opts),
    isStageRecording: () => Boolean(stageRecording),
    isPickModeActive: () => localState.pickMode,
    handleAnnotatorUndo,
    syncSceneInspectorVisibility,
    resumeDeferredMount,
    setFreezeFrame,
    setPickMode,
    setStageFullscreen,
    setStageMoreOpen,
    startAbCompare,
    switchAbSide,
  };
}
