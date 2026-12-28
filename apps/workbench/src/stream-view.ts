import { gameplayCandidate, gameplayFeedback, gameplayReview, localRepairDifference, localRepairLabel, repairUsage, supportsLocalRetest } from "./live-growth/gameplay-feedback.js";
import {
  resolveVisualDeliveryStatus,
  resolveVisualGateMode,
  scrubCredentialPatterns,
  type AiRequestErrorDiagnosis,
  type ChatHistoryItem,
  type DirectorSpec,
  type FailedPlaytestDiagnosis,
  type InterruptedTurnSummary,
  type StableObjectRef,
  type UserPromptImageAttachment,
  type WorkspaceEditConflict,
} from "@pressmake/protocol";
import { revisionTitle } from "./version-history/presentation.js";
import type { WorkbenchAppContext } from "./app-context.js";
import type { I18nKey } from "./i18n.js";
import { getActiveWorkbenchLocale, tr, tt } from "./i18n/runtime-locale.js";
import {
  createCraftEmptyStreamIntro,
  createCraftVerifyIcon,
  resolveTimelineToneClass,
  type CraftVerifyStatus,
} from "./creator-craft/index.js";
import {
  RevisionEvidenceCache,
  auditedActionEvidenceFrames,
  buildPlaytestPolishPrompt,
  evidenceFrameLabel,
  isUncheckedTemplate,
  failedPlaytest,
  selectPlayableEvidenceFrames,
  summarizeRevisionEvidence,
  type SummarizeRevisionEvidenceOptions,
  type VisualCriticDefectItem,
} from "./evidence.js";
import {
  createTurnHistory,
  pairReplies,
  progressMatchesRevisionArtifact,
  receiptTokens,
  toolStepCount,
  traceMetrics,
  type ProgressReading,
} from "./creator-craft/turn-history.js";
import {
  canRetryVisualReview,
  isolationBlocked,
  isolationRetryRun,
  refinementFeedback,
  visualReviewFeedback,
} from "./live-growth/refinement-feedback.js";
import { savedJobRevision, projectDeepStageTimelinePresentation } from "./live-growth/live-growth-state.js";
import { createStreamNavigation, splitStreamText } from "./creator-craft/stream-chrome.js";
import { isSafeImageDataUrl } from "./live-growth/types.js";
import { projectSafeStreamingText, renderSafeMarkdown, sanitizeLocalPathsForDisplay } from "./markdown.js";
import type { SettingsModalTab } from "./settings-modal.js";
import type { StreamNote, TurnTimelineStep } from "./state.js";
import { localizeTuningSpecLabel } from "./tuning.js";
import { applyStarterPrompt, resolveStarterPromptRecipes } from "./template-catalog.js";
import { buildFailureDiagnosisRepairPayload, buildFriendlyDiagnosisItems, humanizeDiagnosisItemZh } from "./turn-diagnosis.js";
import { loadWelcomeDraftAttachments } from "./composer-attachments.js";
import { resolveInterruptedTurnOriginalAttachments } from "./welcome-original.js";
import type { RevisionEvidenceResponse, StudioProjectSnapshot } from "./types.js";
import { mountedSavedRevision } from "./version-history/turn-changes.js";

export function formatRunTraceHeadline(
  status: NonNullable<StreamNote["timelineStatus"]>,
  _stepCount: number,
  _lastStepLabel?: string,
): string {
  if (status === "error") return tr("未能完成", "Couldn’t finish");
  if (status === "choice") return tr("待选择", "Your choice");
  if (status === "limit_reached") {
    return tt("stream.trace.limitReached");
  }
  if (status === "cancelled") {
    return tt("stream.trace.cancelled");
  }
  return tr("创作完成", "Creation complete");
}

type Revision = StudioProjectSnapshot["revisions"][number];
type StreamEntry = StreamNote & { interruptedAttemptId?: string; resumed?: boolean; traceText?: string };

type StreamViewContext = Pick<WorkbenchAppContext,
  "assets" | "desktop" | "dom" | "preview" | "projects" | "revisions" | "settings" | "shell" | "stage"
  | "state" | "tuning" | "turns" | "liveGrowth"
>;

export function createPlanDirectorSpecElement(
  spec: DirectorSpec | undefined,
  t: (key: I18nKey) => string,
): HTMLDetailsElement | null {
  if (!spec) return null;
  const sections: Array<{ label: string; text?: string; items?: readonly string[]; isChecklist?: boolean }> = [];
  const cleanSpecText = (raw: string | undefined): string =>
    raw ? sanitizeLocalPathsForDisplay(raw).trim() : "";
  const openingShot = cleanSpecText(spec.openingShot);
  if (openingShot) {
    sections.push({ label: t("plan.specOpeningShot"), text: openingShot });
  }
  const paletteAndLighting = cleanSpecText(spec.paletteAndLighting);
  if (paletteAndLighting) {
    sections.push({ label: t("plan.specPaletteLighting"), text: paletteAndLighting });
  }
  const landmarks = (spec.landmarksAndLife ?? []).map((item) => cleanSpecText(item)).filter(Boolean);
  if (landmarks.length > 0) {
    sections.push({ label: t("plan.specLandmarksLife"), items: landmarks });
  }
  const silhouettes = (spec.distinctSilhouettes ?? []).map((item) => cleanSpecText(item)).filter(Boolean);
  if (silhouettes.length > 0) {
    sections.push({ label: t("plan.specSilhouettes"), items: silhouettes });
  }
  const feelAndSecondaryMotion = cleanSpecText(spec.feelAndSecondaryMotion);
  if (feelAndSecondaryMotion) {
    sections.push({ label: t("plan.specFeelMotion"), text: feelAndSecondaryMotion });
  }
  const moduleContract = cleanSpecText(spec.moduleContract);
  if (moduleContract) {
    sections.push({ label: t("plan.specModuleContract"), text: moduleContract });
  }
  const checklist = (spec.verificationChecklist ?? []).map((item) => cleanSpecText(item)).filter(Boolean);
  if (checklist.length > 0) {
    sections.push({ label: t("plan.specVerificationChecklist"), items: checklist, isChecklist: true });
  }
  if (sections.length === 0) return null;

  const details = document.createElement("details");
  details.className = "plan-director-spec";
  details.open = true;

  const summary = document.createElement("summary");
  summary.className = "plan-director-spec-summary";
  const titleSpan = document.createElement("span");
  titleSpan.textContent = t("plan.directorSpecTitle");
  const countBadge = document.createElement("span");
  countBadge.className = "plan-director-spec-count";
  countBadge.textContent = `${sections.length}`;
  summary.append(titleSpan, countBadge);
  details.appendChild(summary);

  const body = document.createElement("div");
  body.className = "plan-director-spec-body";
  for (const section of sections) {
    const itemEl = document.createElement("div");
    itemEl.className = "plan-director-spec-item";
    const labelEl = document.createElement("div");
    labelEl.className = "plan-director-spec-label";
    labelEl.textContent = section.label;
    itemEl.appendChild(labelEl);
    if (section.text) {
      const textEl = document.createElement("div");
      textEl.className = "plan-director-spec-text";
      textEl.textContent = section.text;
      itemEl.appendChild(textEl);
    } else if (section.items?.length) {
      const listEl = document.createElement("ul");
      listEl.className = section.isChecklist ? "plan-director-spec-list is-checklist" : "plan-director-spec-list";
      for (const entry of section.items) {
        const li = document.createElement("li");
        li.textContent = entry;
        listEl.appendChild(li);
      }
      itemEl.appendChild(listEl);
    }
    body.appendChild(itemEl);
  }
  details.appendChild(body);
  return details;
}

export type VerifyPillStatus = CraftVerifyStatus;

export interface VerifyPillState {
  label: string;
  status: VerifyPillStatus;
  defectSummary?: string[];
  visualCriticScore?: number;
  visualCriticDefects?: VisualCriticDefectItem[];
}

export function resolveVerifyPillState(
  rev: Pick<
    StudioProjectSnapshot["revisions"][number],
    "artifactSourceRev" | "evidenceId" | "verificationTrack" | "needsFullShipCheck"
  >,
  evidence: RevisionEvidenceResponse | undefined,
  options?: SummarizeRevisionEvidenceOptions,
): VerifyPillState {
  const reusedSuffix = rev.artifactSourceRev ? tr("（沿用）", " (Reused)") : "";
  const ev = evidence?.evidence;
  if (ev) {
    const proof = summarizeRevisionEvidence(ev, options);
    if (isUncheckedTemplate(ev)) return { label: proof.label, status: "unchecked" };
    if (failedPlaytest(ev)) {
      return { label: tr("自动检查未通过", "Auto-check failed"), status: "failed" };
    }
    if (ev.verificationLevel === "boot_smoke_only") {
      return { label: `${tr("仅启动检查通过", "Boot check passed")}${reusedSuffix}`, status: "legacy" };
    }
    const visualGateMode = resolveVisualGateMode(ev);
    const visualDeliveryStatus = resolveVisualDeliveryStatus(ev);
    if (visualGateMode === "visual-review-v2") {
      const hasMatchedCritic =
        Boolean(ev.visualCriticVerdict) &&
        ev.visualCriticVerdict!.artifactDigestHex === ev.artifactDigestHex;
      if (visualDeliveryStatus === "visual_passed") {
        return {
          label: `${hasMatchedCritic ? proof.label : tr("可玩与画质均已通过", "Playable & Visual Verified")}${reusedSuffix}`,
          status: "passed",
          ...(proof.visualCriticScore !== undefined ? { visualCriticScore: proof.visualCriticScore } : {}),
        };
      }
      if (visualDeliveryStatus === "visual_needs_refinement") {
        const defects = proof.visualDefectSummary ?? proof.qualityGaps;
        return {
          label: `${hasMatchedCritic ? proof.label : tr("可玩通过 · 画质待精修", "Playable · Visual refinement needed")}${reusedSuffix}`,
          status: "needs_refinement",
          ...(defects.length ? { defectSummary: defects } : {}),
          ...(proof.visualCriticDefects?.length ? { visualCriticDefects: proof.visualCriticDefects } : {}),
          ...(proof.visualCriticScore !== undefined ? { visualCriticScore: proof.visualCriticScore } : {}),
        };
      }
      return {
        label: `${tr("可玩检查通过 · 画质待评审", "Playable · Visual review pending")}${reusedSuffix}`,
        status: "pending_visual",
      };
    }

    if (ev.verificationLevel === "gameplay_verified") {
      if (proof.qualityGaps.length > 0 && ev.qualityAssessment?.tier === "graybox_rejected") {
        return { label: tr("自动检查未通过", "Auto-check failed"), status: "failed" };
      }
      const viewports = new Set((ev.environments ?? []).map((item) => item.viewportId));
      const isDualViewport =
        viewports.has("desktop") &&
        viewports.has("mobile") &&
        ev.verificationTrack !== "fast_tweak" &&
        !ev.needsFullShipCheck &&
        rev.verificationTrack !== "fast_tweak" &&
        !rev.needsFullShipCheck;
      return {
        label: `${
          isDualViewport
            ? tr("兼容技术检查通过（双视口）", "Legacy technical check passed (Desktop + Touch)")
            : tr("兼容技术检查通过", "Legacy technical check passed")
        }${reusedSuffix}`,
        status: "legacy",
      };
    }
    if (ev.promotable) {
      const viewports = new Set((ev.environments ?? []).map((item) => item.viewportId));
      const isDualViewport =
        (viewports.has("desktop") && viewports.has("mobile")) ||
        (rev.verificationTrack === "full_gate" && !rev.needsFullShipCheck);
      return {
        label: `${
          isDualViewport
            ? tr("兼容技术检查通过（双视口）", "Legacy technical check passed (Desktop + Touch)")
            : tr("兼容技术检查通过", "Legacy technical check passed")
        }${reusedSuffix}`,
        status: "legacy",
      };
    }
    return { label: tr("自动检查未通过", "Auto-check failed"), status: "failed" };
  }

  if (!rev.evidenceId?.trim() || rev.evidenceId.startsWith("tpl-baseline-")) {
    return { label: tr("未运行自动检查", "Not verified"), status: "unchecked" };
  }
  if (rev.verificationTrack === "full_gate" && !rev.needsFullShipCheck) {
    return {
      label: `${tr("技术检查已通过（双视口）", "Technical check passed (Desktop + Touch)")}${reusedSuffix}`,
      status: "legacy",
    };
  }
  if (rev.verificationTrack === "fast_tweak" || rev.needsFullShipCheck) {
    return {
      label: `${tr("基础可玩技术检查通过", "Technical playability check passed")}${reusedSuffix}`,
      status: "legacy",
    };
  }
  return { label: tr("未运行自动检查", "Not verified"), status: "unchecked" };
}

export function createStreamView(context: StreamViewContext) {
  const { dom, desktop, stage, shell, state } = context;

  const {
    project: projectState,
    settings: settingsState,
    turn: turnState,
    stage: stageState,
  } = state;

  const navigation = createStreamNavigation(dom.chatScroll);
  const turnHistory = createTurnHistory();
  let settledProgress: ProgressReading | null = null;
  let reviewRequest = 0;
  const localState = {
    boundProjectSessionId: null as string | null,
    fencedLiveTurnToken: null as string | null,
    restoredChatHistory: [] as ChatHistoryItem[],
    restoredInterruptedTurn: null as InterruptedTurnSummary | null,
    dismissedInterruptedAttemptIds: new Set<string>(),
    restoredChatHistorySeq: 0,
    streamNotes: [] as StreamEntry[],
    liveTimelineExpanded: false,
    liveTimelineFollowBottom: true,
    liveTimelineScrollTop: 0,
    expandedTimelineNoteIds: new Set<string>(),
    evidence: new RevisionEvidenceCache(evicted => {
      for (const { sessionId: key } of evicted) {
        localState.requestedEvidence.delete(key);
        localState.publishReady.delete(key);
      }
    }),
    requestedEvidence: new Map<string, symbol>(),
    publishReady: new Set<string>(),
    staleFailureAttemptIds: new Set<string>(),
    questionnaireAnswersById: new Map<string, Record<string, string | string[]>>(),
    submittedQuestionnaireIds: new Set<string>(),
    approvedPlanIds: new Set<string>(),
    submissionNoteIds: new Map<string, string>(),
    noteSubmissionKeyById: new Map<string, string>(),
    interruptedMissingAttachmentAttempts: new Set<string>(),
  };

  function resetSessionScopedState(nextSessionId: string | null): void {
    localState.boundProjectSessionId = nextSessionId;
    settledProgress = null;
    ++reviewRequest;
    localState.restoredChatHistory = [];
    localState.restoredInterruptedTurn = null;
    localState.dismissedInterruptedAttemptIds.clear();
    localState.restoredChatHistorySeq++;
    localState.streamNotes = [];
    localState.expandedTimelineNoteIds.clear();
    localState.evidence.clear();
    localState.requestedEvidence.clear();
    localState.publishReady.clear();
    navigation.reset();
    localState.questionnaireAnswersById.clear();
    localState.submittedQuestionnaireIds.clear();
    localState.approvedPlanIds.clear();
    localState.submissionNoteIds.clear();
    localState.noteSubmissionKeyById.clear();
    localState.interruptedMissingAttachmentAttempts.clear();
    fenceLiveTurn();
  }

  function syncBoundProjectSession(snap: StudioProjectSnapshot | null): void {
    const nextSessionId = snap?.projectSessionId ?? null;
    if (localState.boundProjectSessionId !== null && localState.boundProjectSessionId !== nextSessionId) {
      resetSessionScopedState(nextSessionId);
      return;
    }
    if (nextSessionId !== null) {
      localState.boundProjectSessionId = nextSessionId;
    }
  }

  function addNote(
    role: "user" | "agent" | "divider",
    text: string,
    opts?: Partial<
      Pick<
        StreamEntry,
        | "interruptedAttemptId"
        | "traceText"
        | "subtext"
        | "aiRevision"
        | "images"
        | "userAttachments"
        | "plan"
        | "questionnaire"
        | "planPrompt"
        | "planOriginalIntent"
        | "planSelectedObject"
        | "planUserAttachments"
        | "failedDiagnosis"
        | "failedIntent"
        | "aiErrorDiagnosis"
        | "retryAction"
        | "resumeAction"
        | "timeline"
        | "timelineDurationSec"
        | "timelineTokens"
        | "timelineStepCount"
        | "timelineStatus"
        | "ruleTrial"
        | "preserveOwnTurnMetrics"
        | "actionLabel"
        | "onAction"
        | "secondaryActionLabel"
        | "onSecondaryAction"
        | "extraActions"
      >
    > & { submissionKey?: string },
  ): void {
    syncBoundProjectSession(projectState.snapshot);
    const submissionKey = opts?.submissionKey?.trim() || undefined;
    if (submissionKey) {
      const existingId = localState.submissionNoteIds.get(submissionKey);
      if (existingId) {
        const existingIdx = localState.streamNotes.findIndex((n) => n.id === existingId);
        if (existingIdx >= 0) {
          const prev = localState.streamNotes[existingIdx]!;
          localState.streamNotes[existingIdx] = {
            ...prev,
            role,
            text,
            ...(opts?.subtext ? { subtext: opts.subtext } : {}),
            ...(opts?.userAttachments?.length
              ? { userAttachments: opts.userAttachments }
              : prev.userAttachments
                ? { userAttachments: prev.userAttachments }
                : {}),
          };
          renderStream();
          return;
        }
      }
    }
    const streamedTrace = opts?.timeline && turnState.liveStreamText
      ? splitStreamText(turnState.liveStreamText).trace : "";
    const traceText = [streamedTrace && !text.includes(streamedTrace) ? streamedTrace : "", opts?.traceText]
      .filter(Boolean).join("\n");
    const id = `n-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    localState.streamNotes.push({
      id,
      role,
      text,
      ...(opts?.subtext ? { subtext: opts.subtext } : {}),
      ...(opts?.interruptedAttemptId ? { interruptedAttemptId: opts.interruptedAttemptId } : {}),
      ...(traceText ? { traceText } : {}),
      ...(opts?.aiRevision !== undefined ? { aiRevision: opts.aiRevision } : {}),
      ...(opts?.images?.length ? { images: opts.images } : {}),
      ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
      ...(opts?.plan ? { plan: opts.plan } : {}),
      ...(opts?.questionnaire ? { questionnaire: opts.questionnaire } : {}),
      ...(opts?.planPrompt ? { planPrompt: opts.planPrompt } : {}),
      ...(opts?.planOriginalIntent ? { planOriginalIntent: opts.planOriginalIntent } : {}),
      ...(opts?.planSelectedObject ? { planSelectedObject: opts.planSelectedObject } : {}),
      ...(opts?.planUserAttachments?.length ? { planUserAttachments: opts.planUserAttachments } : {}),
      ...(opts?.failedDiagnosis ? { failedDiagnosis: opts.failedDiagnosis } : {}),
      ...(opts?.failedIntent ? { failedIntent: opts.failedIntent } : {}),
      ...(opts?.aiErrorDiagnosis ? { aiErrorDiagnosis: opts.aiErrorDiagnosis } : {}),
      ...(opts?.retryAction ? { retryAction: opts.retryAction } : {}),
      ...(opts?.resumeAction ? { resumeAction: opts.resumeAction } : {}),
      ...(opts?.timeline?.length ? { timeline: opts.timeline } : {}),
      ...(opts?.timelineDurationSec !== undefined ? { timelineDurationSec: opts.timelineDurationSec } : {}),
      ...(opts?.timelineStepCount ? { timelineStepCount: opts.timelineStepCount } : {}),
      ...(opts?.timelineTokens ? { timelineTokens: opts.timelineTokens } : {}),
      ...(opts?.timelineStatus ? { timelineStatus: opts.timelineStatus } : {}),
      ...(opts?.ruleTrial ? { ruleTrial: opts.ruleTrial } : {}),
      ...(opts?.preserveOwnTurnMetrics ? { preserveOwnTurnMetrics: true } : {}),
      ...(opts?.actionLabel && opts?.onAction
        ? { actionLabel: opts.actionLabel, onAction: opts.onAction }
        : {}),
      ...(opts?.secondaryActionLabel && opts?.onSecondaryAction
        ? { secondaryActionLabel: opts.secondaryActionLabel, onSecondaryAction: opts.onSecondaryAction }
        : {}),
      ...(opts?.extraActions?.length ? { extraActions: opts.extraActions } : {}),
    });
    if (opts?.aiRevision && (opts.timeline?.length || opts.timelineStepCount)) {
      const rev = projectState.snapshot?.revisions.find(item => item.revision === opts.aiRevision);
      if (rev) turnHistory.save(rev, revisionReply(rev, localState.streamNotes.at(-1)!), safeDetail);
    }
    if (submissionKey) {
      localState.submissionNoteIds.set(submissionKey, id);
      localState.noteSubmissionKeyById.set(id, submissionKey);
    }
    if (localState.streamNotes.length > 40) {
      const removed = localState.streamNotes.splice(0, localState.streamNotes.length - 40);
      for (const note of removed) {
        const key = localState.noteSubmissionKeyById.get(note.id);
        if (key) {
          localState.noteSubmissionKeyById.delete(note.id);
          if (localState.submissionNoteIds.get(key) === note.id) {
            localState.submissionNoteIds.delete(key);
          }
        }
      }
    }
    renderStream();
  }

  // Only an accepted continuation consumes the controls. An unavailable engine,
  // failed attachment read or preflight rejection must leave them usable.
  function markResumed(attemptId: string): boolean {
    const interrupted = localState.restoredInterruptedTurn;
    const note = localState.streamNotes.find(item => item.interruptedAttemptId === attemptId);
    if (!note && interrupted?.attemptId !== attemptId) return false;
    if (note) {
      note.resumed = true;
      localState.expandedTimelineNoteIds.delete(note.id);
    } else if (interrupted?.attemptId === attemptId) {
      localState.streamNotes.push({
        id: "resumed-" + attemptId, role: "agent", text: interrupted.prompt, resumed: true,
        interruptedAttemptId: attemptId,
      });
    }
    if (interrupted?.attemptId === attemptId) localState.restoredInterruptedTurn = null;
    localState.dismissedInterruptedAttemptIds.add(attemptId);
    renderStream();
    return true;
  }

  function removeNoteBySubmissionKey(submissionKey: string): void {
    const clean = submissionKey.trim();
    if (!clean) return;
    const id = localState.submissionNoteIds.get(clean);
    if (!id) return;
    localState.submissionNoteIds.delete(clean);
    localState.noteSubmissionKeyById.delete(id);
    const idx = localState.streamNotes.findIndex((n) => n.id === id);
    if (idx >= 0) {
      localState.streamNotes.splice(idx, 1);
      renderStream();
    }
  }

  function showWorkspaceEditConflict(snap: StudioProjectSnapshot, conflict: WorkspaceEditConflict): void {
    const { changedFiles, changedFileCount, reason } = conflict;
    const hiddenCount = changedFileCount - changedFiles.length;
    const files = changedFiles.length
      ? tr(
          `涉及 ${changedFileCount} 个文件：${changedFiles.join("、")}${hiddenCount > 0 ? `，另有 ${hiddenCount} 个` : ""}。`,
          `Affects ${changedFileCount} file${changedFileCount === 1 ? "" : "s"}: ${changedFiles.join(", ")}${hiddenCount > 0 ? ` (+${hiddenCount} more)` : ""}.`,
        )
      : "";
    const isCurrent = () => projectState.snapshot?.projectSessionId === snap.projectSessionId && !projectState.projectSwitching;
    const reveal = () => {
      if (isCurrent()) {
        void desktop.revealProjectInFolder({ workspaceDir: snap.workspaceDir }).catch((err) => {
          shell.showToast(tr(`无法显示项目目录：${err instanceof Error ? err.message : String(err)}`, `Could not reveal project folder: ${err instanceof Error ? err.message : String(err)}`));
        });
      }
    };
    const openCode = () => {
      if (!isCurrent()) return;
      const codePath = changedFiles.find((file) => /\.(?:[cm]?[jt]sx?|gd|json|md|txt|html|css|godot|tscn)$/i.test(file));
      if (codePath) void context.revisions.jumpToCodeFile(codePath, snap.projectSessionId);
      else shell.setActiveTab("code");
    };

    const canResolveOneClick =
      reason === "changed" && typeof desktop.resolveExternalWorkspaceChanges === "function";

    const resolveExternal = async (mode: "adopt" | "restore"): Promise<void> => {
      if (!isCurrent() || shell.isAnyWriteRunning() || !desktop.resolveExternalWorkspaceChanges) return;
      const curSnap = projectState.snapshot;
      if (!curSnap || curSnap.projectSessionId !== snap.projectSessionId) return;
      const origSessionId = curSnap.projectSessionId;
      const token = `ext-${Date.now().toString(36)}`;
      const capturedRetry =
        turnState.pendingConflictRetry?.projectSessionId === origSessionId
          ? turnState.pendingConflictRetry
          : null;
      turnState.isMutatingTurn = true;
      turnState.activeTurnToken = token;
      turnState.activeTurnPhase = mode === "adopt" ? tr("同步外部修改并验收", "Syncing external edits & verifying") : tr("备份并恢复上一版本", "Backing up & restoring previous version");
      shell.updateStatusChrome();
      renderStream();
      let resumedRetry: (() => void) | null = null;
      try {
        const res = await desktop.resolveExternalWorkspaceChanges({
          projectId: curSnap.project.projectId,
          projectSessionId: origSessionId,
          expectedCasVersion: curSnap.pointers.casVersion,
          mode,
          turnToken: token,
        });
        if (projectState.snapshot?.projectSessionId !== origSessionId || projectState.projectSwitching) return;
        const latest = await context.projects.refreshSnapshot(origSessionId);
        if (projectState.snapshot?.projectSessionId !== origSessionId || projectState.projectSwitching) return;

        if (res.ok) {
          if (mode === "adopt" && res.revision && latest) {
            stage.setAbState(null);
            await context.preview.mountPreviewRevision({
              projectSessionId: origSessionId,
              revision: res.revision,
              captureFreeze: true,
            });
          } else if (mode === "restore") {
            context.revisions.resetWorkspaceCode({ keepDirtyDrafts: true });
          }
          const msg = mode === "adopt"
            ? (res.unchanged
                ? tr("工作区已同步，无需重复处理", "Workspace is already in sync")
                : res.revision
                  ? tr(`已保留外部修改并保存为 v${res.revision}`, `Kept external edits and saved as v${res.revision}`)
                  : tr("已保留外部修改，可以继续操作", "Kept external edits — ready to continue"))
            : (res.unchanged
                ? tr("工作区已是最新保存版本", "Workspace already matches the latest saved version")
                : tr("已自动备份外部改动并恢复为上次版本", "Backed up external edits and restored the previous version"));
          shell.showToast(msg, 3200);
          addNote("agent", msg, {
            ...(res.backupDir ? { subtext: tr(`备份目录：${res.backupDir}`, `Backup folder: ${res.backupDir}`) } : {}),
          });
          if (capturedRetry) {
            resumedRetry = capturedRetry.retry;
            if (turnState.pendingConflictRetry === capturedRetry) {
              turnState.pendingConflictRetry = null;
            }
          }
        } else if (res.turnResult?.failedDiagnosis) {
          addNote("agent", tr("外部修改暂时未能通过试玩检查，可以让 AI 帮你直接修好，或恢复到上次版本。", "External edits didn't pass playtest verification. Let AI fix them or restore the previous version."), {
            failedDiagnosis: res.turnResult.failedDiagnosis,
            failedIntent: tr("修复我在外部编辑器中的修改，让游戏正常编译并通过试玩检查。", "Fix my external editor changes so the game builds cleanly and passes playtest verification."),
          });
          shell.showToast(tr("外部修改未通过试玩检查，已提供一键 AI 修复", "External edits failed playtest — one-click AI repair ready"), 4000);
        } else {
          const detail = res.turnResult?.errorMessage ?? tr("无法完成同步", "Unable to complete sync");
          shell.showToast(tr(`同步未完成：${detail}`, `Sync incomplete: ${detail}`), 4000);
        }
      } catch (err) {
        if (projectState.snapshot?.projectSessionId === origSessionId) {
          shell.showToast(tr(`同步失败：${err instanceof Error ? err.message : String(err)}`, `Sync failed: ${err instanceof Error ? err.message : String(err)}`), 4000);
        }
      } finally {
        if (turnState.activeTurnToken === token) {
          turnState.isMutatingTurn = false;
          turnState.activeTurnToken = null;
          turnState.activeTurnPhase = null;
          shell.updateStatusChrome();
        }
        if (projectState.snapshot?.projectSessionId === origSessionId && !projectState.projectSwitching) {
          context.tuning.renderTuningPanel();
          context.assets.renderAssetsPanel();
          context.revisions.renderVersionPopover();
          renderStream();
        }
      }
      if (resumedRetry) {
        resumedRetry();
      } else {
        context.turns.drainPromptQueueIfIdle();
      }
    };

    const title = reason === "sync_pending"
      ? tr("工作区待同步，本次操作已暂停。", "Workspace sync pending — action paused.")
      : reason === "unverifiable"
        ? tr("无法确认工作区文件，本次操作已暂停。", "Could not verify workspace files — action paused.")
        : canResolveOneClick
          ? tr("发现项目文件在外部被改动了，已先帮你保住这些改动", "External edits detected — your changes have been safely preserved")
          : tr("检测到外部文件修改，本次操作已暂停。", "External file changes detected — action paused.");
    const subtext = canResolveOneClick
      ? tr(`${files}不用担心，你的修改都完好保留着；点下面任意一个按钮即可一键继续：`, `${files}Your edits are safe. Choose how to continue:`)
      : tr(`${files}磁盘上的文件已保留。可打开项目目录，先备份外部修改。`, `${files}Files on disk are preserved. Open the project folder to back up external edits.`);

    if (canResolveOneClick) {
      addNote("agent", title, {
        subtext,
        extraActions: [
          {
            label: tr("保留外部修改并继续", "Keep External Edits & Continue"),
            variant: "primary",
            onClick: () => void resolveExternal("adopt"),
          },
          {
            label: tr("恢复上次版本并继续", "Restore Previous & Continue"),
            variant: "outline",
            onClick: () => void resolveExternal("restore"),
          },
          {
            label: tr("在代码中查看", "View in Code"),
            variant: "quiet",
            onClick: openCode,
          },
          {
            label: tr("打开项目目录", "Open Folder"),
            variant: "quiet",
            onClick: reveal,
          },
        ],
      });
    } else {
      addNote("agent", title, {
        subtext,
        actionLabel: tr("打开项目目录", "Open Folder"),
        onAction: reveal,
        ...(reason !== "sync_pending" ? {
          secondaryActionLabel: tr("在代码中查看", "View in Code"),
          onSecondaryAction: openCode,
        } : {}),
      });
    }
    shell.showToast(title, 4200);
  }

  function showWorkspaceRecoveryBackup(snap: StudioProjectSnapshot): void {
    const backupDir = snap.workspaceBackupDir;
    if (!backupDir) return;
    const backupPath = `${snap.workspaceDir.replace(/[/\\]$/, "")}/${backupDir}`;
    addNote("agent", tr("工作区已恢复同步，同步前的文件已保留。", "Workspace sync restored. Previous files were backed up."), {
      subtext: backupPath,
      actionLabel: tr("复制备份路径", "Copy Backup Path"),
      onAction: () => void shell.copyTextWithToast(backupPath, tr("工作区备份路径", "backup path")),
    });
  }

  function openSafeExternalLink(url: string): void {
    if (typeof desktop.openExternalUrl === "function") {
      void desktop.openExternalUrl({ url }).catch((err) => {
        shell.showToast(tr(`打开链接失败：${err instanceof Error ? err.message : String(err)}`, `Failed to open link: ${err instanceof Error ? err.message : String(err)}`));
      });
    } else {
      void shell.copyTextWithToast(url, tr("外部链接", "link"));
    }
  }

  function renderProse(container: HTMLElement, text: string): void {
    container.classList.add("md-prose");
    renderSafeMarkdown(container, text, openSafeExternalLink);
  }

  function safeDetail(text: string): string {
    return scrubCredentialPatterns(sanitizeLocalPathsForDisplay(text));
  }

  function localizedDetail(text: string, fallback: string): string {
    return getActiveWorkbenchLocale() === "en-US" && /[\u3400-\u9fff\u3000-\u303f\uff00-\uffef]/.test(text)
      ? fallback : text;
  }

  function traceBlock(text: string): HTMLElement {
    const pre = document.createElement("pre");
    pre.className = "stream-trace";
    pre.textContent = safeDetail(text);
    return pre;
  }

  async function refreshChatHistory(snap: StudioProjectSnapshot): Promise<void> {
    syncBoundProjectSession(projectState.snapshot);
    const isCurrent = () =>
      projectState.snapshot?.projectSessionId === snap.projectSessionId &&
      projectState.snapshot.project.projectId === snap.project.projectId &&
      projectState.snapshot.pointers.casVersion === snap.pointers.casVersion;
    if (!isCurrent() || typeof desktop.getChatHistory !== "function") return;
    const reqSeq = ++localState.restoredChatHistorySeq;
    try {
      const res = await desktop.getChatHistory({
        projectId: snap.project.projectId,
        projectSessionId: snap.projectSessionId,
      });
      if (
        reqSeq !== localState.restoredChatHistorySeq ||
        localState.boundProjectSessionId !== snap.projectSessionId ||
        !isCurrent() || res.revision !== (snap.pointers.previewRev ?? 0)
      ) {
        return;
      }
      localState.restoredChatHistory = Array.isArray(res.items) ? res.items : [];
      localState.restoredInterruptedTurn = res.interruptedTurn ?? null;
      const pending = res.pendingRuleChange;
      if (pending && !turnState.isMutatingTurn && !localState.streamNotes.some(note => note.ruleTrial) &&
          pending.candidate.baseRevision === snap.pointers.previewRev &&
          pending.candidate.baseCasVersion === snap.pointers.casVersion) {
        const last = localState.restoredChatHistory.at(-1);
        if (last?.role !== "user" || last.text !== pending.prompt) addNote("user", pending.prompt);
        context.turns.offerRuleTrial(snap.projectSessionId, pending);
      }
      if (res.interruptedTurn?.recoveryStage) {
        try {
          if (localStorage.getItem("dismissed-interruption:" + snap.project.projectId) === res.interruptedTurn.attemptId) {
            localState.restoredInterruptedTurn = null;
          }
        } catch { /* Session-only dismissal is still available. */ }
      }
      const firstPrompt = snap.constraints?.creatorRequest ?? localState.restoredChatHistory.find(item => item.role === "user")?.text;
      if (firstPrompt) {
        const first = [...pairReplies(snap.revisions, localState.restoredChatHistory)].find(([, rev]) => rev.revision === 1);
        if (first) context.projects.syncCreationTitle?.(snap, firstPrompt,
          localState.restoredChatHistory.find(item => item.id === first[0])?.text, settledProgress?.gameTitle);
      }
      // Reconcile any provisional submission-keyed user bubbles against authoritative chat history
      // so the same submission never appears twice after history reload.
      if (localState.restoredChatHistory.length > 0 && localState.submissionNoteIds.size > 0) {
        const restoredUserTexts = new Set(
          localState.restoredChatHistory
            .filter((item) => item.role === "user")
            .map((item) => item.text.trim()),
        );
        localState.streamNotes = localState.streamNotes.filter((note) => {
          if (note.role !== "user") return true;
          const key = localState.noteSubmissionKeyById.get(note.id);
          if (!key) return true;
          if (!restoredUserTexts.has(note.text.trim())) return true;
          localState.noteSubmissionKeyById.delete(note.id);
          if (localState.submissionNoteIds.get(key) === note.id) {
            localState.submissionNoteIds.delete(key);
          }
          return false;
        });
      }
      renderStream();
    } catch {
      // Keep any conversation already visible when a history read fails.
    }
  }

  function formatElapsedShort(sec: number): string {
    const s = Math.max(0, Math.floor(sec));
    if (s < 60) return `${String(s).padStart(2, "0")}s`;
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return `${m}m${String(rem).padStart(2, "0")}s`;
  }

  function formatDurationMs(ms: number): string {
    if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
    return `${(ms / 1000).toFixed(1)}s`;
  }

  function createTimelineStepElement(step: TurnTimelineStep): HTMLDivElement {
    const row = document.createElement("div");
    row.className = `timeline-step ${step.status}`;

    const top = document.createElement("div");
    top.className = "timeline-step-row";

    const icon = document.createElement("span");
    icon.className = "timeline-icon";
    icon.textContent = step.status === "running" ? "▸" : step.status === "error" ? "✕" : "✓";

    const lbl = document.createElement("span");
    lbl.className = "timeline-step-label";
    lbl.textContent = localizedDetail(safeDetail(step.label), tr("处理中", "Working")) || tr("处理中", "Working");
    top.append(icon, lbl);

    const safeTarget = step.target ? safeDetail(step.target) : "";
    if (safeTarget) {
      const tgt = document.createElement("span");
      tgt.className = "timeline-step-target";
      tgt.textContent = safeTarget;
      tgt.title = safeTarget;
      top.appendChild(tgt);
    }

    const meta = document.createElement("span");
    meta.className = "timeline-step-meta";
    if (step.durationMs !== undefined && step.status !== "running") {
      const dur = document.createElement("span");
      dur.textContent = formatDurationMs(step.durationMs);
      meta.appendChild(dur);
    }
    if (step.kind === "tool" && step.status !== "running") {
      const badge = document.createElement("span");
      badge.className = `timeline-ok-badge ${step.status === "done" ? "ok" : "fail"}`;
      badge.textContent = step.status === "done" ? "OK" : "FAIL";
      meta.appendChild(badge);
    }
    if (meta.childElementCount > 0) {
      top.appendChild(meta);
    }

    row.appendChild(top);

    const rawDetailText = [...new Set([step.summary, step.snippet].filter(Boolean))].join("\n");
    const detailText = rawDetailText ? safeDetail(rawDetailText) : "";
    if (detailText) {
      const det = document.createElement("div");
      det.className = "timeline-step-detail";
      det.textContent = detailText;
      row.appendChild(det);
    }
    return row;
  }

  function createTimelineCardElement(opts: {
    steps: readonly TurnTimelineStep[];
    trace: string;
    expanded: boolean;
    headline: string;
    metrics: string;
    overallStatus: "running" | NonNullable<StreamNote["timelineStatus"]>;
    noteId: string;
  }): HTMLDivElement {
    const card = document.createElement("div");
    const tone = opts.overallStatus === "choice" ? "is-choice" : resolveTimelineToneClass(opts.overallStatus);
    card.className = `timeline-card pm-craft-step-capsule ${tone}`;

    const head = document.createElement("button");
    head.type = "button";
    head.className = "timeline-head";
    head.setAttribute("aria-expanded", String(opts.expanded));

    const left = document.createElement("span");
    left.className = "timeline-head-left";
    const dot = document.createElement("span");
    dot.className =
      opts.overallStatus === "running"
        ? "status-dot pulse"
        : opts.overallStatus === "error"
          ? "status-dot rose"
          : opts.overallStatus === "choice" || opts.overallStatus === "cancelled" || opts.overallStatus === "limit_reached"
            ? "status-dot amber"
            : "status-dot";
    const titleEl = document.createElement("span");
    titleEl.className = "timeline-headline";
    titleEl.textContent = opts.headline;
    left.append(dot, titleEl);

    const right = document.createElement("span");
    right.className = "timeline-head-right";
    if (opts.metrics) {
      const timerEl = document.createElement("span");
      timerEl.className = "timeline-timer";
      timerEl.textContent = opts.metrics;
      right.appendChild(timerEl);
    }
    const chev = document.createElement("span");
    chev.textContent = opts.expanded ? "▾" : "▸";
    right.appendChild(chev);
    head.title = tr("技术详情", "Technical details");
    head.append(left, right);
    card.appendChild(head);

    const renderBody = () => {
      const body = document.createElement("div");
      body.className = "timeline-body";
      if (!opts.steps.length && !opts.trace) {
        body.textContent = tr("本轮仅保留了进度摘要。", "Only the progress summary is available for this turn.");
      }
      for (const step of opts.steps) {
        body.appendChild(createTimelineStepElement(step));
      }
      if (opts.trace) body.appendChild(traceBlock(opts.trace));
      card.appendChild(body);
    };
    if (opts.expanded) renderBody();
    head.addEventListener("click", () => {
      // A long disclosure should open under its button, even at the end of the chat.
      const top = head.getBoundingClientRect?.().top;
      const expanded = !localState.expandedTimelineNoteIds.has(opts.noteId);
      head.setAttribute("aria-expanded", String(expanded));
      chev.textContent = expanded ? "▾" : "▸";
      if (expanded) {
        localState.expandedTimelineNoteIds.add(opts.noteId);
        renderBody();
      } else {
        localState.expandedTimelineNoteIds.delete(opts.noteId);
        card.querySelector(".timeline-body")?.remove();
      }
      if (top !== undefined) dom.chatScroll.scrollTop += head.getBoundingClientRect().top - top;
      navigation.update();
    });

    return card;
  }

  function appendReply(wrap: HTMLElement, note: StreamEntry, trialHeadline?: string): void {
    // The creator must see the literal proposal, including Markdown punctuation.
    const { prose, trace } = trialHeadline ? { prose: safeDetail(note.text), trace: "" } : splitStreamText(note.text);
    const sub = splitStreamText(note.subtext ?? "");
    const details = [trace, sub.trace, note.traceText].filter(Boolean).join("\n");
    const count = note.timelineStepCount ?? toolStepCount(note.timeline ?? []);
    const metrics = traceMetrics(note.timelineDurationSec ?? 0, false, note.resumed ? 0 : count, note.timelineTokens);
    if (trialHeadline || metrics || details || note.resumed || note.timeline?.length) {
      const status = note.resumed ? "done" : note.timelineStatus ?? "done";
      const expanded = localState.expandedTimelineNoteIds.has(note.id);
      const headline = note.resumed ? tr("已继续", "Resumed")
        : trialHeadline ? trialHeadline
        : metrics ? formatRunTraceHeadline(status, count)
        : tr("技术详情", "Technical details");
      const timeline = createTimelineCardElement({
        steps: note.timeline ?? [],
        trace: note.resumed ? [note.text, note.subtext, note.traceText].filter(Boolean).join("\n") : details,
        expanded, headline, metrics, overallStatus: status,
        noteId: note.id,
      });
      if (note.resumed) timeline.classList.add("is-resumed");
      wrap.appendChild(timeline);
    }
    if (note.resumed || note.aiErrorDiagnosis) return;
    if (prose) {
      const el = document.createElement("div");
      el.className = "agent-prose";
      if (trialHeadline) el.textContent = prose;
      else renderProse(el, prose);
      wrap.appendChild(el);
    }
    if (sub.prose) {
      const el = document.createElement("div");
      el.className = "agent-muted";
      el.textContent = sanitizeLocalPathsForDisplay(sub.prose);
      wrap.appendChild(el);
    }
  }

  function createFailureDiagnosisCardElement(
    diagnosis: FailedPlaytestDiagnosis,
    opts?: { selectedObject?: StableObjectRef; originalIntent?: string; userAttachments?: UserPromptImageAttachment[] },
  ): HTMLDivElement {
    const card = document.createElement("div");
    card.className = "failure-diagnosis-card";

    const head = document.createElement("div");
    head.className = "failure-diag-head";
    const stageBadge = document.createElement("span");
    stageBadge.className = "failure-stage-badge";
    stageBadge.textContent =
      diagnosis.stage === "validation"
        ? tr("静态校验未通过", "Validation Failed")
        : diagnosis.stage === "build"
          ? tr("构建编译失败", "Build Failed")
          : tr("试玩验收未通过", "Playtest Failed");
    const safeBadge = document.createElement("span");
    safeBadge.className = "failure-safe-badge";
    safeBadge.textContent = tr("已安全保留上一可玩版本", "Previous playable version kept");
    const headline = document.createElement("strong");
    headline.className = "failure-diag-headline";
    const safeHeadlineZh = diagnosis.headlineZh ? sanitizeLocalPathsForDisplay(diagnosis.headlineZh).trim() : "";
    headline.textContent =
      tr(safeHeadlineZh, "") ||
      (diagnosis.stage === "build"
        ? tr("这一版代码构建未通过", "This build failed to compile")
        : diagnosis.stage === "validation"
          ? tr("这一版项目配置校验未通过", "Project validation failed")
          : tr("这一版试玩验收未通过", "Automated playtest check failed"));
    head.append(stageBadge, safeBadge, headline);
    card.appendChild(head);

    const rawSummary = diagnosis.summaryZh ? sanitizeLocalPathsForDisplay(diagnosis.summaryZh).trim() : "";
    const summaryText = tr(
      rawSummary && /[\u4e00-\u9fff]/.test(rawSummary) && !/^\[(?:Gate|PageError|ConsoleError)\]/i.test(rawSummary)
        ? rawSummary
        : (rawSummary ? sanitizeLocalPathsForDisplay(humanizeDiagnosisItemZh(rawSummary)).trim() : "") ||
          "本轮改动暂未通过自动检查，上一可玩版本已安全保留，可点击下方按钮让 AI 自动修复。",
      "These changes didn't pass automated verification. Your previous playable version is preserved — click below to let AI fix it.",
    );
    const summary = document.createElement("div");
    summary.className = "failure-diag-summary";
    summary.textContent = summaryText;
    card.appendChild(summary);

    const friendlyItems = buildFriendlyDiagnosisItems(diagnosis)
      .map((item) => sanitizeLocalPathsForDisplay(item).trim())
      .filter(Boolean);
    if (friendlyItems.length > 0) {
      const ul = document.createElement("ul");
      ul.className = "failure-diag-list";
      for (const item of friendlyItems) {
        const li = document.createElement("li");
        li.textContent = item;
        ul.appendChild(li);
      }
      card.appendChild(ul);
    }

    if (diagnosis.frames.length > 0) {
      const grid = document.createElement("div");
      grid.className = "failure-frames-grid";
      for (const frame of diagnosis.frames) {
        const vpLabel =
          frame.viewportId === "mobile" || /mobile/i.test(frame.name) ? tr("移动端", "Mobile") : tr("桌面端", "Desktop");
        const frameName = sanitizeLocalPathsForDisplay(frame.name);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "failure-frame-btn";
        btn.title = tr(`点击放大查看${vpLabel}失败截图${frameName ? `（${frameName}）` : ""}`, `Inspect ${vpLabel} failure screenshot${frameName ? ` (${frameName})` : ""}`);
        const img = document.createElement("img");
        img.src = frame.dataUrl;
        img.alt = tr(`${vpLabel}失败截图`, `${vpLabel} failure screenshot`);
        const badge = document.createElement("span");
        badge.className = "failure-frame-badge";
        badge.textContent = vpLabel;
        btn.append(img, badge);
        btn.addEventListener("click", () => {
          context.assets.openAssetLightbox(
            tr(`${vpLabel}失败截图`, `${vpLabel} Failure Screenshot`),
            [tr(safeHeadlineZh, "") || tr("失败截图", "Failure Screenshot"), frameName].filter(Boolean).join(" · "),
            frame.dataUrl,
          );
        });
        grid.appendChild(btn);
      }
      card.appendChild(grid);
    }

    const rawSeen = new Set<string>();
    const rawLines: string[] = [];
    const pushRawLine = (prefix: string, raw: string) => {
      const trimmed = sanitizeLocalPathsForDisplay(raw).trim();
      if (!trimmed) return;
      const formatted = /^\[(?:Gate|PageError|ConsoleError|Build|Validation)\]/i.test(trimmed)
        ? trimmed
        : `${prefix} ${trimmed}`;
      if (rawSeen.has(formatted)) return;
      rawSeen.add(formatted);
      rawLines.push(formatted);
    };
    for (const r of diagnosis.rawReasons) pushRawLine("[Gate]", r);
    for (const e of diagnosis.pageErrors) pushRawLine("[PageError]", e);
    for (const e of diagnosis.consoleErrors) pushRawLine("[ConsoleError]", e);
    if (rawLines.length > 0) {
      const details = document.createElement("details");
      details.className = "failure-raw-details";
      details.open = false;
      const sum = document.createElement("summary");
      sum.textContent = tr(`查看技术详情（${rawLines.length} 条原始日志）`, `Technical Details (${rawLines.length} raw logs)`);
      const pre = document.createElement("pre");
      pre.className = "failure-raw-pre";
      pre.textContent = rawLines.join("\n");
      details.append(sum, pre);
      card.appendChild(details);
    }

    const actions = document.createElement("div");
    actions.className = "failure-diag-actions";
    const repairBtn = document.createElement("button");
    repairBtn.type = "button";
    repairBtn.className = "primary-btn failure-repair-btn";
    const canResume = () => {
      const snap = projectState.snapshot;
      const baseline = diagnosis.baseline;
      if (!snap || !baseline || !diagnosis.candidateSourceRev || localState.staleFailureAttemptIds.has(baseline.attemptId)) return false;
      const revision = snap.pointers.previewRev ?? 0;
      const source = revision > 0
        ? snap.revisions.find((record) => record.revision === revision)?.sourceRev
        : snap.syncState.baselineSourceRev;
      return baseline.baseRevision === revision && baseline.baseCasVersion === snap.pointers.casVersion &&
        baseline.baseSourceRev === source;
    };
    const resumesCandidate = canResume();
    const currentRev = projectState.snapshot?.pointers.previewRev;
    repairBtn.textContent = resumesCandidate
      ? tr("带上报错让 AI 定向续修", "Send Error to AI & Fix")
      : currentRev
        ? tr(`基于当前 v${currentRev} 重新修改`, `Retry from v${currentRev}`)
        : tr("基于当前项目重新修改", "Retry from Current Project");
    if (!resumesCandidate && diagnosis.candidateSourceRev) {
      const hint = document.createElement("div");
      hint.className = "agent-muted";
      hint.textContent = tr("旧候选无法在当前版本续修。可以带上原诊断，从当前代码开始修改。", "Previous candidate cannot be resumed on this version. You can start fresh with the diagnosis.");
      card.appendChild(hint);
    }
    repairBtn.disabled = shell.isAnyWriteRunning() || Boolean(stage.getAbState()?.active);
    repairBtn.addEventListener("click", () => {
      if (resumesCandidate && !canResume()) {
        renderStream();
        shell.showToast(tr("项目版本已变更，请基于当前版本重新修改。", "Project version changed. Please retry from the current version."));
        return;
      }
      if (!context.turns.getTurnReadyProject()) return;
      if (!context.settings.isAiReady()) {
        shell.showToast(tr("请先连接 AI 引擎再发起定向续修", "Connect an AI engine before requesting an AI fix"));
        void context.settings.openAiSettingsModal();
        return;
      }
      const { prompt, ...resume } = buildFailureDiagnosisRepairPayload(diagnosis, resumesCandidate, opts?.originalIntent);
      context.turns.setComposerMode("execute");
      addNote("user", `${repairBtn.textContent}: ${tr(safeHeadlineZh, "") || tr("试玩验收未通过", "Playtest failed")}`);
      void context.turns.runAiAgentTurn(prompt, {
        ...(opts?.selectedObject ? { selectedObject: opts.selectedObject } : {}),
        ...(opts?.originalIntent ? { originalIntent: opts.originalIntent } : {}),
        ...(opts?.userAttachments?.length ? { userAttachments: opts.userAttachments } : {}),
        ...resume,
      });
    });
    actions.appendChild(repairBtn);
    card.appendChild(actions);

    return card;
  }

  function getCurrentAiErrorContext(): {
    engine: string;
    providerId?: string;
    modelId?: string;
  } {
    const s = settingsState.aiSettings;
    if (s.activeEngine === "codex-cli") {
      return {
        engine: "codex-cli",
        providerId: "codex-cli",
        ...(s.codex.modelId ? { modelId: s.codex.modelId } : {}),
      };
    }
    if (s.activeEngine === "claude-code") {
      return {
        engine: "claude-code",
        providerId: "claude-code",
        ...(s.claudeCode?.modelId ? { modelId: s.claudeCode.modelId } : {}),
      };
    }
    if (s.activeEngine === "acp-cli") {
      const agentId = s.acp?.activeAgentId || "antigravity";
      const agentCfg = s.acp?.agents?.[agentId];
      return {
        engine: "acp-cli",
        providerId: agentId === "antigravity" ? "antigravity-cli" : agentId,
        ...(agentCfg?.modelId ? { modelId: agentCfg.modelId } : {}),
      };
    }
    return {
      engine: "pi-byok",
      providerId: s.byok.providerId,
      modelId: s.byok.modelId,
    };
  }

  function getAiErrorCategoryLabelZh(category: AiRequestErrorDiagnosis["category"]): string {
    switch (category) {
      case "auth":
        return tr("鉴权失败", "Auth Failed");
      case "quota":
        return tr("额度不足", "Quota Exceeded");
      case "rate_limit":
        return tr("频率限制", "Rate Limited");
      case "context_length":
        return tr("上下文超限", "Context Limit");
      case "network":
        return tr("网络异常", "Network Error");
      case "cli_unavailable":
        return tr("本机 CLI", "Local CLI");
      case "provider_disabled":
        return tr("服务商已停用", "Provider Disabled");
      case "server":
        return tr("服务端异常", "Server Error");
      default:
        return tr("AI 异常", "AI Error");
    }
  }

  function createAiErrorDiagnosisCardElement(
    diag: AiRequestErrorDiagnosis,
    onRetry?: () => void,
    onResume?: () => void,
  ): HTMLElement {
    const card = document.createElement("div");
    card.className = "ai-error-card";

    const head = document.createElement("div");
    head.className = "ai-error-head";
    const badge = document.createElement("span");
    badge.className = "ai-error-badge";
    badge.textContent =
      diag.category === "network" && /超时|timeout/i.test(diag.titleZh)
        ? tr("响应超时", "Timeout")
        : getAiErrorCategoryLabelZh(diag.category);
    const title = document.createElement("strong");
    title.className = "ai-error-title";
    title.textContent = tr(sanitizeLocalPathsForDisplay(diag.titleZh) || "AI 请求异常", `${badge.textContent} — AI Request Failed`);
    head.append(badge, title);
    if (diag.httpStatus) {
      const statusBadge = document.createElement("span");
      statusBadge.className = "ai-error-status";
      statusBadge.textContent = `HTTP ${diag.httpStatus}`;
      head.appendChild(statusBadge);
    }
    card.appendChild(head);

    const guidance = document.createElement("div");
    guidance.className = "ai-error-guidance";
    guidance.textContent = localizedDetail(sanitizeLocalPathsForDisplay(diag.guidanceZh), "Check your connection and settings before trying again.");
    card.appendChild(guidance);

    const safeRawMessage = safeDetail(diag.rawMessage);

    const actions = document.createElement("div");
    actions.className = "ai-error-actions";
    if (diag.suggestedSettingsTab) {
      const settingsBtn = document.createElement("button");
      settingsBtn.type = "button";
      settingsBtn.className = "primary-btn";
      settingsBtn.textContent =
        diag.suggestedSettingsTab === "providers"
          ? tr("打开「服务商」设置", "Open Provider Settings")
          : diag.suggestedSettingsTab === "godot"
            ? tr("打开 Godot 设置", "Open Godot Settings")
            : tr("打开「对话大脑」设置", "Open AI Model Settings");
      settingsBtn.addEventListener("click", () => {
        const target: SettingsModalTab =
          diag.suggestedSettingsTab === "godot" ? "godot-4" : diag.suggestedSettingsTab!;
        void context.settings.openAiSettingsModal(target);
      });
      actions.appendChild(settingsBtn);
    }
    if (diag.category === "context_length") {
      const compactBtn = document.createElement("button");
      compactBtn.type = "button";
      compactBtn.className = "primary-btn";
      compactBtn.textContent = tr("一键压缩上下文", "Compact Context");
      compactBtn.disabled = shell.isAnyWriteRunning();
      compactBtn.addEventListener("click", () => {
        void context.turns.handleCompactChatSession();
      });
      actions.appendChild(compactBtn);
    }
    if (onResume) {
      const resumeBtn = document.createElement("button");
      resumeBtn.type = "button";
      resumeBtn.className = "primary-btn";
      resumeBtn.textContent = tr("继续上次进度", "Resume Progress");
      resumeBtn.disabled = shell.isAnyWriteRunning();
      resumeBtn.addEventListener("click", onResume);
      actions.appendChild(resumeBtn);
    }
    if (onRetry) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "outline-btn";
      retryBtn.textContent = tr("重试本轮", "Retry");
      retryBtn.disabled = shell.isAnyWriteRunning();
      retryBtn.addEventListener("click", onRetry);
      actions.appendChild(retryBtn);
    }
    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "outline-btn";
    copyBtn.textContent = tr("复制脱敏诊断", "Copy Diagnostics");
    copyBtn.addEventListener("click", () => {
      void shell.writeClipboardText(scrubCredentialPatterns(sanitizeLocalPathsForDisplay(diag.diagnosticText)))
        .then(() => shell.showToast(tr("已复制脱敏诊断信息", "Sanitized diagnostics copied")))
        .catch(() => shell.showToast(tr("复制失败，请展开下方原始报错手动复制", "Copy failed — expand raw error below to copy manually"), 3200));
    });
    actions.appendChild(copyBtn);
    card.appendChild(actions);

    if (safeRawMessage) {
      const details = document.createElement("details");
      details.className = "failure-raw-details";
      const sum = document.createElement("summary");
      sum.textContent = tr("展开完整原始错误详情", "Show Full Raw Error");
      const pre = document.createElement("pre");
      pre.className = "failure-raw-pre";
      pre.textContent = safeRawMessage;
      details.append(sum, pre);
      card.appendChild(details);
    }

    return card;
  }

  let liveAssistant: {
    sessionId: string | null;
    turnToken: string | null;
    card: HTMLDivElement;
    prose: HTMLDivElement;
    timeline?: HTMLDivElement;
    timelineHead?: HTMLButtonElement;
    timelineHeadline?: HTMLSpanElement;
    timelineTimer?: HTMLSpanElement;
    timelineChev?: HTMLSpanElement;
    timelineWait?: HTMLDivElement;
    timelineBody?: HTMLDivElement;
    syncingTimelineScroll?: boolean;
  } | null = null;

  function formatAgentWaitLabel(wait: NonNullable<typeof turnState.liveWaitState>): string {
    if (wait.state === "extended") {
      if (wait.phase === "tool") return tr("当前工具耗时较长，仍在运行中", "Current tool is taking longer than usual — still running");
      if (wait.phase === "approval") return tr("等待本机权限确认耗时较长", "Still waiting for local permission confirmation");
      return tr("这一步耗时较长，仍在等待结果", "This step is taking longer than usual — still waiting");
    }
    if (wait.phase === "tool") return tr("工具仍在运行中，正在等待返回…", "Tool running — waiting for result…");
    if (wait.phase === "approval") return tr("正在等待本机权限确认…", "Waiting for local permission confirmation…");
    return tr("正在等待 AI 返回，可能在生成代码或工具参数…", "Waiting for AI response — generating code or tool calls…");
  }

  function syncLiveWaitBanner(live: NonNullable<typeof liveAssistant>): void {
    const el = live.timelineWait;
    if (!el) return;
    if (!localState.liveTimelineExpanded) { el.hidden = true; return; }
    const wait = turnState.liveWaitState;
    if (wait) {
      el.hidden = false;
      el.classList.toggle("is-extended", wait.state === "extended");
      el.dataset.waitState = wait.state;
      el.dataset.waitPhase = wait.phase;
      el.textContent = formatAgentWaitLabel(wait);
      return;
    }
    if (turnState.isMutatingTurn && !turnState.liveStreamText) {
      const refMs = turnState.lastActivityAtMs ?? turnState.activeTurnStartedAtMs;
      const silentMs = refMs ? Math.max(0, Date.now() - refMs) : 0;
      if (silentMs >= 10_000) {
        const isExtended = silentMs >= 30_000;
        el.hidden = false;
        el.classList.toggle("is-extended", isExtended);
        el.dataset.waitState = isExtended ? "extended" : "quiet";
        el.dataset.waitPhase = "provider";
        el.textContent = isExtended
          ? tr("这一步耗时较长，仍在等待结果", "This step is taking longer than usual — still waiting")
          : tr("正在等待 AI 返回，可能在生成代码或工具参数…", "Waiting for AI response — generating code or tool calls…");
        return;
      }
    }
    el.hidden = true;
    el.classList.remove("is-extended");
    delete el.dataset.waitState;
    delete el.dataset.waitPhase;
    el.textContent = "";
  }

  function isTimelineBodyNearBottom(body: HTMLDivElement): boolean {
    return body.scrollHeight - body.scrollTop - body.clientHeight <= 24;
  }

  function syncLiveTimelineBodyScroll(live: NonNullable<typeof liveAssistant>): void {
    const body = live.timelineBody;
    if (!body || body.hidden) return;
    live.syncingTimelineScroll = true;
    if (localState.liveTimelineFollowBottom) {
      body.scrollTop = body.scrollHeight;
      localState.liveTimelineScrollTop = body.scrollTop;
    } else {
      const maxTop = Math.max(0, body.scrollHeight - body.clientHeight);
      body.scrollTop = Math.min(localState.liveTimelineScrollTop, maxTop);
    }
    live.syncingTimelineScroll = false;
  }

  function ensureLiveTimelineElements(live: NonNullable<typeof liveAssistant>): void {
    if (live.timeline) return;
    const timeline = document.createElement("div");
    timeline.className = "timeline-card pm-craft-step-capsule is-running is-live";

    const head = document.createElement("button");
    head.type = "button";
    head.className = "timeline-head";

    const left = document.createElement("span");
    left.className = "timeline-head-left";
    const dot = document.createElement("span");
    dot.className = "status-dot pulse";
    const titleEl = document.createElement("span");
    titleEl.className = "timeline-headline";
    left.append(dot, titleEl);

    const right = document.createElement("span");
    right.className = "timeline-head-right";
    const timerEl = document.createElement("span");
    timerEl.className = "timeline-timer";
    const chev = document.createElement("span");
    right.append(timerEl, chev);
    head.title = tr("技术详情", "Technical details");

    head.append(left, right);
    head.addEventListener("click", () => {
      localState.liveTimelineExpanded = !localState.liveTimelineExpanded;
      if (localState.liveTimelineExpanded) {
        localState.liveTimelineFollowBottom = true;
      }
      renderLiveStream("timeline");
    });

    const waitEl = document.createElement("div");
    waitEl.className = "timeline-wait-banner";
    waitEl.hidden = true;

    const body = document.createElement("div");
    body.className = "timeline-body";
    body.hidden = true;
    body.addEventListener(
      "scroll",
      () => {
        if (live.syncingTimelineScroll) return;
        localState.liveTimelineFollowBottom = isTimelineBodyNearBottom(body);
        localState.liveTimelineScrollTop = body.scrollTop;
      },
      { passive: true },
    );

    timeline.append(head, waitEl, body);
    live.card.prepend(timeline);
    live.timeline = timeline;
    live.timelineHead = head;
    live.timelineHeadline = titleEl;
    live.timelineTimer = timerEl;
    live.timelineChev = chev;
    live.timelineWait = waitEl;
    live.timelineBody = body;
  }

  function discardLiveAssistant(): void {
    liveAssistant?.card.remove();
    liveAssistant = null;
  }

  function fenceLiveTurn(): void {
    // The controller owns the accumulated text. A render or timer can still run
    // before the controller settles, so discarding only the DOM is insufficient.
    const token = liveAssistant?.turnToken ?? turnState.activeTurnToken;
    if (token) localState.fencedLiveTurnToken = token;
    discardLiveAssistant();
  }

  function renderLiveStream(update: "all" | "timeline" | "text" | "tick" | "wait" = "all"): void {
    const snap = projectState.snapshot;
    syncBoundProjectSession(snap);
    const turnToken = turnState.activeTurnToken;
    if (turnState.activeTurnCancelledLocally) {
      fenceLiveTurn();
      return;
    }
    if (
      !snap ||
      projectState.projectSwitching ||
      !turnToken ||
      localState.fencedLiveTurnToken === turnToken ||
      !turnState.isMutatingTurn ||
      (!turnState.liveStreamText && !turnState.liveTimeline.length && !turnState.liveStreamSteps.length)
    ) {
      discardLiveAssistant();
      return;
    }
    if (
      liveAssistant &&
      (liveAssistant.sessionId !== snap.projectSessionId ||
        liveAssistant.turnToken !== turnToken)
    ) {
      discardLiveAssistant();
    }
    const follow = navigation.atBottom();
    if (!liveAssistant) {
      const card = document.createElement("div");
      card.className = "live-stream-card";
      const prose = document.createElement("div");
      prose.className = "agent-prose";
      prose.hidden = true;
      card.appendChild(prose);
      liveAssistant = {
        sessionId: snap.projectSessionId,
        turnToken,
        card,
        prose,
      };
    }
    const live = liveAssistant;
    const reattached = live.card.parentElement !== dom.chatScroll;
    if (reattached) dom.chatScroll.appendChild(live.card);

    const elapsedSec = turnState.activeTurnStartedAtMs
      ? Math.max(0, Math.floor((Date.now() - turnState.activeTurnStartedAtMs) / 1000))
      : 0;

    const metrics = traceMetrics(elapsedSec, true,
      toolStepCount(turnState.liveTimeline, turnState.reportedSteps), turnState.liveTokens);
    if (update === "tick" && live.timeline && live.timelineTimer) {
      live.timelineTimer.textContent = metrics;
      syncLiveWaitBanner(live);
      if (reattached) syncLiveTimelineBodyScroll(live);
      return;
    }

    if (update === "wait" && live.timeline && live.timelineWait) {
      syncLiveWaitBanner(live);
      return;
    }

    if (update !== "text" || !live.timeline) {
      const hadLiveTimeline = Boolean(live.timeline);
      ensureLiveTimelineElements(live);
      const body = live.timelineBody!;
      if (hadLiveTimeline && !reattached && !body.hidden && body.scrollHeight > body.clientHeight + 2) {
        localState.liveTimelineFollowBottom = isTimelineBodyNearBottom(body);
        localState.liveTimelineScrollTop = body.scrollTop;
      }

      const headline = tr("正在制作", "Creating");

      const timelineSteps: TurnTimelineStep[] =
        turnState.liveTimeline.length > 0
          ? turnState.liveTimeline
          : turnState.liveStreamSteps.map((s, idx, arr) => ({
              id: `legacy-step-${idx}`,
              kind: "phase",
              label: s,
              status: idx === arr.length - 1 ? "running" : "done",
              startedAtMs: turnState.activeTurnStartedAtMs ?? Date.now(),
            }));

      live.timelineHead!.setAttribute("aria-expanded", String(localState.liveTimelineExpanded));
      live.timelineHeadline!.textContent = headline;
      live.timelineTimer!.textContent = metrics;
      live.timelineChev!.textContent = localState.liveTimelineExpanded ? "▾" : "▸";
      syncLiveWaitBanner(live);

      body.hidden = !localState.liveTimelineExpanded;
      if (!body.hidden) {
        body.replaceChildren(...timelineSteps.map(step => createTimelineStepElement(step)));
        syncLiveTimelineBodyScroll(live);
      }
    } else if (reattached) {
      syncLiveTimelineBodyScroll(live);
    }

    const { prose, trace } = splitStreamText(projectSafeStreamingText(turnState.liveStreamText));
    live.prose.hidden = !prose;
    live.prose.textContent = prose;
    const body = live.timelineBody!;
    if (!body.hidden) {
      body.querySelector(".stream-trace")?.remove();
      if (trace) body.appendChild(traceBlock(trace));
      syncLiveTimelineBodyScroll(live);
    }
    if (update !== "all") {
      if (follow) dom.chatScroll.scrollTop = dom.chatScroll.scrollHeight;
      navigation.update(update === "text");
    }
  }

  function populateProofDrawer(
    drawer: HTMLElement,
    snap: StudioProjectSnapshot,
    rev: StudioProjectSnapshot["revisions"][number],
    cached: RevisionEvidenceResponse | undefined,
  ): void {
    if (!cached) {
      const loading = document.createElement("div");
      loading.className = "agent-muted";
      loading.textContent = tr("正在加载试玩截图…", "Loading playtest captures…");
      drawer.appendChild(loading);
      return;
    }
    const proof = summarizeRevisionEvidence(cached.evidence);
    const thumbs = document.createElement("div");
    thumbs.className = "proof-thumbs";
    const playableFrames = selectPlayableEvidenceFrames(cached.frames);
    const displayed = playableFrames.length
      ? playableFrames.map((f) => ({ label: evidenceFrameLabel(f.name), dataUrl: f.dataUrl }))
      : context.revisions.selectFourEvidenceFrames(cached.frames);
    const inspectable = [...displayed, ...auditedActionEvidenceFrames(cached)];
    for (const frame of inspectable) {
      const box = document.createElement("button");
      box.type = "button";
      box.className = "pthumb";
      box.setAttribute("aria-label", tr("放大 ", "Inspect ") + frame.label);
      const img = document.createElement("img");
      img.src = frame.dataUrl;
      img.alt = "";
      const cap = document.createElement("span");
      cap.textContent = frame.label;
      box.append(img, cap);
      const draftFeedback = rev.revision !== snap.pointers.previewRev ? undefined : () => {
        if (!shell.isCurrentWorkspaceRevision(snap)) {
          shell.showToast(tr("当前试玩版本已变更，请打开最新版本的试玩帧。", "Active version changed — open the latest version's playtest captures."));
          return;
        }
        const attachment = context.turns.addComposerDataUrlAttachment(
          frame.dataUrl, `v${rev.revision}-${frame.label}.png`,
        );
        if (!attachment.ok) {
          shell.showToast(attachment.reason);
          return;
        }
        context.assets.closeAssetLightbox();
        if (dom.composerInput.value.trim()) dom.composerInput.focus();
        else context.turns.setComposerPromptText(
          tr(
            `请看附件中 v${rev.revision} 的「${frame.label}」这帧。保留原有玩法；我实际遇到的问题是：`,
            `See the attached "${frame.label}" capture from v${rev.revision}. Keep the existing gameplay; the issue I noticed is: `,
          ),
        );
      };
      box.addEventListener("click", () => {
        context.assets.openInspectionLightbox(
          `v${rev.revision} · ${frame.label}`,
          tr("自动试玩原图 · 手机为模拟触控", "Automated playtest capture · Mobile uses simulated touch"),
          frame.dataUrl, box, draftFeedback,
        );
      });
      thumbs.appendChild(box);
    }
    if (inspectable.length) drawer.appendChild(thumbs);

    const meta = document.createElement("div");
    meta.className = "proof-meta";
    const passed = cached.evidence.assertions.filter((a) => a.passed).length;
    const total = cached.evidence.assertions.length;
    const leftTxt = document.createElement("span");
    const checks = total ? tr(`自动断言 ${passed}/${total}`, `Checks ${passed}/${total}`) : "";
    const frames = inspectable.length
      ? tr(`${inspectable.length} 帧 · 点击看原图`, `${inspectable.length} frames · Click to inspect`) : "";
    leftTxt.textContent = [checks, frames].filter(Boolean).join(" · ");
    if (leftTxt.textContent) meta.append(leftTxt);
    const statusLine = document.createElement("p");
    statusLine.className = "proof-visual-status";
    statusLine.textContent = proof.label;
    drawer.appendChild(statusLine);
    const rule = gameplayFeedback(rev, cached.evidence);
    if (rule) {
      const result = document.createElement("p");
      result.className = "proof-visual-meta";
      result.textContent = rule;
      drawer.appendChild(result);
    }
    const reviewManifest = cached.evidence.visualReviewEvidence ?? cached.evidence.visualAssessment?.visualReviewEvidence;
    if (reviewManifest) {
      const manifestMeta = document.createElement("p");
      manifestMeta.className = "proof-visual-meta";
      manifestMeta.textContent = tr(
        `视觉证据包：${reviewManifest.frames.length} 帧 · ${reviewManifest.backend} · seed ${reviewManifest.seed}`,
        `Visual review pack: ${reviewManifest.frames.length} frames · ${reviewManifest.backend} · seed ${reviewManifest.seed}`,
      );
      drawer.appendChild(manifestMeta);
    }
    if (proof.visualCriticDefects?.length) {
      const disclosure = document.createElement("details");
      disclosure.className = "proof-critic-disclosure";
      const summary = document.createElement("summary");
      summary.className = "proof-critic-disclosure-summary";
      const count = proof.visualCriticDefects.length;
      summary.textContent = tr(
        `查看 ${count} 项局部缺陷`,
        count === 1 ? "Inspect 1 localized defect" : `Inspect ${count} localized defects`,
      );
      disclosure.appendChild(summary);
      const defectList = document.createElement("ul");
      defectList.className = "proof-visual-defects";
      const isEnglishLocale = getActiveWorkbenchLocale() === "en-US";
      const hasCjk = (text: string) => /[\u4e00-\u9fff\u3400-\u4dbf\u3000-\u303f\uff00-\uffef]/.test(text);
      for (const defect of proof.visualCriticDefects) {
        const li = document.createElement("li");
        const region = document.createElement("span");
        region.className = "proof-critic-defect-region";
        const sanitizedRegion = sanitizeLocalPathsForDisplay(defect.regionHint);
        region.textContent =
          isEnglishLocale && hasCjk(sanitizedRegion) ? "Visual region" : sanitizedRegion;
        const sep = document.createElement("span");
        sep.className = "proof-critic-defect-sep";
        sep.textContent = tr("：", ": ");
        const problem = document.createElement("span");
        problem.className = "proof-critic-defect-problem";
        const sanitizedProblem = sanitizeLocalPathsForDisplay(defect.observedProblem);
        problem.textContent =
          isEnglishLocale && hasCjk(sanitizedProblem)
            ? `${defect.severity} localized visual defect`
            : sanitizedProblem;
        li.append(region, sep, problem);
        defectList.appendChild(li);
      }
      disclosure.appendChild(defectList);
      drawer.appendChild(disclosure);
    } else if (proof.visualDefectSummary?.length) {
      const defectList = document.createElement("ul");
      defectList.className = "proof-visual-defects";
      for (const defect of proof.visualDefectSummary) {
        const li = document.createElement("li");
        li.textContent = sanitizeLocalPathsForDisplay(defect);
        defectList.appendChild(li);
      }
      drawer.appendChild(defectList);
    } else if (proof.qualityGaps.length) {
      const gaps = document.createElement("p");
      gaps.className = "agent-muted";
      gaps.textContent = tr("待验证：", "Unverified: ") + proof.qualityGaps.join(tr("、", ", "));
      drawer.appendChild(gaps);
    }
    const probe = cached.evidence.experienceProbe;
    if (probe) {
      const intent = document.createElement("p");
      intent.textContent = probe.action + " · " + probe.expected;
      drawer.appendChild(intent);
    }
    if (playableFrames.length && rev.revision === snap.pointers.previewRev) {
      const polish = document.createElement("button");
      polish.className = "outline-btn";
      polish.textContent = tr("用试玩画面打磨", "Polish with Captures");
      polish.disabled = shell.isAnyWriteRunning() || shell.isSyncPendingSnapshot(snap);
      polish.addEventListener("click", () => {
        if (!shell.isCurrentWorkspaceRevision(snap) || shell.isAnyWriteRunning()) return;
        const userAttachments = playableFrames.map((frame, index) => ({
          id: "proof-v" + rev.revision + "-" + index, name: frame.name, mediaType: "image/png" as const, dataUrl: frame.dataUrl,
        }));
        const prompt = buildPlaytestPolishPrompt(cached.evidence, playableFrames);
        void context.turns.runAiAgentTurn(prompt, {
          userAttachments, onStarted: () => addNote("user", tr("用试玩画面打磨 v", "Polish using captures for v") + rev.revision, { userAttachments }),
        });
      });
      meta.append(polish);
    }
    if (meta.childElementCount) drawer.appendChild(meta);
  }

  function clearSettledProgress(): void {
    ++reviewRequest;
    if (!settledProgress) return;
    settledProgress = null;
    renderStream();
  }

  function revisionReply(rev: Revision, note: StreamEntry): StreamEntry {
    const fromLedger: Partial<StreamEntry> = rev.turnMetrics
      ? {
          ...(rev.turnMetrics.durationSec !== undefined && rev.turnMetrics.durationSec > 0
            ? { timelineDurationSec: rev.turnMetrics.durationSec }
            : {}),
          ...(rev.turnMetrics.totalTokens !== undefined && rev.turnMetrics.totalTokens > 0
            ? { timelineTokens: rev.turnMetrics.totalTokens }
            : {}),
          ...(rev.turnMetrics.stepCount !== undefined && rev.turnMetrics.stepCount > 0
            ? { timelineStepCount: rev.turnMetrics.stepCount }
            : {}),
        }
      : {};
    const fromStorage = note.timeline?.length ? {} : turnHistory.read(rev);
    const restored: StreamEntry = { ...fromLedger, ...fromStorage, ...note,
      ...(rev.commandId?.startsWith("studio-approve-") && note.text === rev.summary ? { text: revisionTitle(rev) } : {}),
    };
    const progress = settledProgress;
    const hasOwnLiveMetrics =
      note.timelineDurationSec !== undefined ||
      note.timelineTokens !== undefined ||
      note.timelineStepCount !== undefined ||
      Boolean(note.timeline?.length);
    const hasReceiptDigests = Boolean(progress?.stageReceipts.some(stage => Boolean(stage.artifactDigestHex?.trim())));
    if (
      !progress ||
      note.preserveOwnTurnMetrics ||
      rev.artifactSourceRev ||
      rev.revision !== progress.bestRevision ||
      rev.revision !== savedJobRevision(projectState.snapshot, progress) ||
      (progress.artifactDigestHex && rev.artifactDigestHex !== progress.artifactDigestHex) ||
      !progressMatchesRevisionArtifact(progress, rev.artifactDigestHex) ||
      (hasOwnLiveMetrics && rev.revision > 1 && !hasReceiptDigests)
    ) {
      return restored;
    }
    const timeline = restored.timeline ?? projectDeepStageTimelinePresentation(progress).stages
      .filter(step => step.completed)
      .map((step): TurnTimelineStep => ({
        id: step.stage, kind: "phase", status: "done", label: step.label, startedAtMs: 0,
      }));
    return {
      ...restored, timeline,
      timelineStepCount: progress.stepCount ?? restored.timelineStepCount ?? toolStepCount(timeline),
      timelineDurationSec: progress.elapsedMs ? Math.floor(progress.elapsedMs / 1000) : restored.timelineDurationSec ?? 0,
      timelineTokens: Math.max(receiptTokens(progress), restored.timelineTokens ?? 0),
    };
  }

  async function settleRevision(progress: ProgressReading): Promise<void> {
    const initial = projectState.snapshot;
    if (!initial || !progress.bestRevision ||
        (!progress.terminal && progress.visualDeliveryStatus !== "visual_passed" && !canRetryVisualReview(progress))) return;
    syncBoundProjectSession(initial);
    const previous = settledProgress;
    const isDuplicateReceipt = Boolean(
      previous?.jobId === progress.jobId &&
      previous.bestRevision === progress.bestRevision &&
      previous.casVersion === progress.casVersion &&
      previous.gameplayRepair?.sourceRev === progress.gameplayRepair?.sourceRev &&
      previous.evidenceId === progress.evidenceId &&
      previous.terminal === progress.terminal &&
      previous.artifactDigestHex === progress.artifactDigestHex &&
      previous.gameTitle === progress.gameTitle &&
      previous.visualDeliveryStatus === progress.visualDeliveryStatus &&
      previous.deliverableRevision === progress.deliverableRevision &&
      previous.elapsedMs === progress.elapsedMs &&
      previous.stepCount === progress.stepCount &&
      isolationBlocked(previous) === isolationBlocked(progress) &&
      isolationRetryRun(previous) === isolationRetryRun(progress) &&
      refinementFeedback(previous) === refinementFeedback(progress) &&
      canRetryVisualReview(previous) === canRetryVisualReview(progress) &&
      visualReviewFeedback(previous)?.hint === visualReviewFeedback(progress)?.hint &&
      receiptTokens(previous) === receiptTokens(progress),
    );
    const staleBusyOnTerminal = Boolean(
      progress.terminal && (initial.activeTurn || initial.busyByOtherProcess),
    );
    if (isDuplicateReceipt && !staleBusyOnTerminal) return;
    const request = ++reviewRequest;
    // The ledger may replace the evidence ID without moving the preview pointer.
    // Read the authoritative revision first and keep the running iframe intact.
    const before = initial.revisions.find(item => item.revision === progress.bestRevision);
    if (
      before &&
      (before.artifactSourceRev ||
        (progress.artifactDigestHex && before.artifactDigestHex !== progress.artifactDigestHex) ||
        !progressMatchesRevisionArtifact(progress, before.artifactDigestHex))
    ) {
      return;
    }
    if (!before || !progress.evidenceId || before.evidenceId !== progress.evidenceId || staleBusyOnTerminal) {
      await context.projects.refreshSnapshot?.(initial.projectSessionId, { skipWhileSwitching: true });
    }
    const snap = projectState.snapshot;
    if (!snap || request !== reviewRequest || snap.projectSessionId !== initial.projectSessionId ||
        snap.project.projectId !== initial.project.projectId || projectState.projectSwitching ||
        (progress.casVersion !== undefined && progress.casVersion !== snap.pointers.casVersion)) return;
    const revision = savedJobRevision(snap, progress);
    const rev = snap.revisions.find(item => item.revision === revision);
    if (
      !rev ||
      rev.artifactSourceRev ||
      (progress.artifactDigestHex && progress.artifactDigestHex !== rev.artifactDigestHex) ||
      (progress.evidenceId && progress.evidenceId !== rev.evidenceId) ||
      !progressMatchesRevisionArtifact(progress, rev.artifactDigestHex)
    ) {
      return;
    }
    if (isDuplicateReceipt) return;
    settledProgress = progress;
    if (progress.terminal) {
      const note = localState.streamNotes.findLast(item => item.aiRevision === revision) ??
        { id: "revision-" + revision, role: "agent", text: "" } satisfies StreamEntry;
      turnHistory.save(rev, revisionReply(rev, note), safeDetail);
    }
    if (revision === 1 && (progress.gameTitle || snap.constraints?.gameTitle)) {
      const prompt = snap.constraints?.creatorRequest ?? localState.restoredChatHistory.find(item => item.role === "user")?.text ??
        localState.streamNotes.find(item => item.role === "user")?.text;
      if (prompt) context.projects.syncCreationTitle?.(snap, prompt, undefined, progress.gameTitle);
    }
    const key = evidenceKey(snap, rev);
    localState.evidence.evictSession(key);
    localState.requestedEvidence.delete(key);
    localState.publishReady.delete(key);
    context.revisions.refreshRevisionEvidence?.(snap, rev.revision);
    requestResult(snap, rev);
    renderStream();
  }

  function evidenceKey(snap: StudioProjectSnapshot, rev: Revision): string {
    return JSON.stringify([snap.projectSessionId, rev.revision, rev.evidenceId, rev.artifactDigestHex, rev.verificationTrack, rev.needsFullShipCheck]);
  }

  function matchesEvidence(rev: Revision, data: RevisionEvidenceResponse | undefined): data is RevisionEvidenceResponse {
    return !!data && !!rev.evidenceId && !!rev.artifactDigestHex &&
      data.revision.projectId === rev.projectId && data.revision.revision === rev.revision &&
      data.revision.artifactDigestHex === rev.artifactDigestHex && data.revision.evidenceId === rev.evidenceId &&
      data.evidence.evidenceId === rev.evidenceId && data.evidence.artifactDigestHex === rev.artifactDigestHex;
  }

  function selectActionFrame(data: RevisionEvidenceResponse) {
    const frames = selectPlayableEvidenceFrames(data.frames);
    return frames.find(f => f.name.endsWith("desktop-action.png"))
      ?? data.auditFrames?.find(f => f.name === "quality-desktop-action.png")
      ?? frames.find(f => f.name.endsWith("mobile-action.png"))
      ?? data.frames.find(f => f.name.endsWith("desktop-playing.png"))
      ?? frames[0];
  }

  function requestResult(snap: StudioProjectSnapshot, rev: Revision) {
    const key = evidenceKey(snap, rev);
    if (!desktop.getRevisionEvidence || rev.projectId !== snap.project.projectId || !rev.evidenceId || !rev.artifactDigestHex ||
        localState.requestedEvidence.has(key) || localState.evidence.get(key, rev.revision)) return;
    const request = Symbol();
    localState.requestedEvidence.set(key, request);
    const scope = { projectId: snap.project.projectId, projectSessionId: snap.projectSessionId, revision: rev.revision };
    const current = () => localState.requestedEvidence.get(key) === request &&
      projectState.snapshot?.projectSessionId === snap.projectSessionId &&
      projectState.snapshot.revisions.some(item => evidenceKey(snap, item) === key);
    // Keep only the action capture in the bounded cache. Full-size proof sets
    // belong to the existing on-demand drawer, never to every history row.
    void localState.evidence.load(key, rev.revision, async () => {
      const data = await desktop.getRevisionEvidence(scope);
      if (!matchesEvidence(rev, data)) throw new Error("Revision evidence mismatch");
      const frame = selectActionFrame(data);
      return { revision: data.revision, evidence: data.evidence, frames: frame ? [frame] : [] };
    }).then(async data => {
      if (!data || !current()) return;
      renderStream();
      if (dom.verPopover?.classList.contains("open") && dom.verList.querySelector(".pm-ver-row-sub")) {
        context.revisions.renderVersionPopover();
      }
      // Share eligibility is independent of optional review frames and the critic verdict.
      if (!desktop.getShareSummary) return;
      const result = await desktop.getShareSummary(scope);
      if (!current() || result.revision !== rev.revision || result.artifactDigestHex !== rev.artifactDigestHex ||
          result.projectSessionId !== snap.projectSessionId || result.casVersion !== projectState.snapshot?.pointers.casVersion ||
          !["gameplay_verified", "boot_smoke_only"].includes(result.readiness.status) || !result.readiness.readyForInstantShare) return;
      localState.publishReady.add(key);
      renderStream();
    }).catch(() => {});
  }

  const visibleResults = typeof IntersectionObserver === "function"
    ? new IntersectionObserver(entries => {
        const snap = projectState.snapshot;
        if (!snap) return;
        for (const { target, isIntersecting } of entries) {
          if (!isIntersecting || !target.isConnected) continue;
          visibleResults?.unobserve(target);
          const rev = snap.revisions.find(item => item.revision === Number((target as HTMLElement).dataset.revision));
          if (rev) requestResult(snap, rev);
        }
      }, { root: dom.chatScroll, rootMargin: "160px" })
    : null;

  function mountedRevision(snap: StudioProjectSnapshot): number | null {
    return mountedSavedRevision(snap, stage.getCurrentPreview());
  }

  // Mounting from version history also updates the version pill. Read only
  // the actual stage identity here, never the pill's localized text.
  let lastMountedRevision: number | null = null;
  if (dom.verBtnLabel && typeof MutationObserver === "function") {
    new MutationObserver(() => {
      const snap = projectState.snapshot;
      if (snap && !projectState.projectSwitching && mountedRevision(snap) !== lastMountedRevision) renderStream();
    }).observe(dom.verBtnLabel, { childList: true });
  }

  function appendResult(wrap: HTMLElement, snap: StudioProjectSnapshot, rev: Revision, playUpdate?: () => void): void {
    const latest = snap.pointers.previewRev === rev.revision;
    const playing = lastMountedRevision;
    const onStage = playing === rev.revision;
    const card = document.createElement("section");
    card.className = "stream-result";
    card.dataset.revision = String(rev.revision);
    const actions = document.createElement("div");
    actions.className = "ai-revision-actions";
    actions.dataset.revision = String(rev.revision);
    const key = evidenceKey(snap, rev);
    const { isProofOpen: isOpen, evidence: drawerEvidence, isDiffOpen, diff: cachedDiff } =
      context.revisions.readRevisionDrawers(snap.projectSessionId, rev.revision);
    const proof = rev.projectId === snap.project.projectId && matchesEvidence(rev, drawerEvidence) ? drawerEvidence : undefined;
    const cached = localState.evidence.get(key, rev.revision);
    const evidence = proof ?? cached;
    if (!evidence) {
      if (latest || !visibleResults) requestResult(snap, rev);
      else visibleResults.observe(card);
    }
    const verifyState = resolveVerifyPillState(rev, evidence);
    const ev = evidence?.evidence;
    const viewports = new Set(ev?.environments?.map(env => env.viewportId));
    const dual = viewports.has("desktop") && viewports.has("mobile");
    const summary = ev && summarizeRevisionEvidence(ev);
    const verified = dual && verifyState.status === "passed" && ev?.promotable &&
      ev.verificationLevel === "gameplay_verified" && ev.visualCriticVerdict?.blindIsolationVerified &&
      ev.visualCriticVerdict.artifactDigestHex === rev.artifactDigestHex &&
      summary?.visualDeliveryStatus === "visual_passed" && !summary.qualityGaps.length;
    const ready = localState.publishReady.has(key) &&
      !shell.isSyncPendingSnapshot(snap) && !snap.needsRepair;
    const isCurrent = () => shell.isCurrentWorkspaceRevision(snap) && !shell.isAnyWriteRunning() &&
      !shell.isSyncPendingSnapshot(projectState.snapshot) && !context.preview.isStageRecording?.();
    const version = "v" + rev.revision;
    const identity = document.createElement("div");
    identity.className = "stream-result-identity";
    const name = document.createElement("strong");
    name.textContent = version;
    identity.appendChild(name);
    const progress = latest && settledProgress && savedJobRevision(snap, settledProgress) === rev.revision &&
      (!settledProgress.artifactDigestHex || settledProgress.artifactDigestHex === rev.artifactDigestHex) &&
      (!settledProgress.evidenceId || settledProgress.evidenceId === rev.evidenceId) &&
      (settledProgress.casVersion === undefined || settledProgress.casVersion === snap.pointers.casVersion)
      ? settledProgress : null;
    const feedback = progress && refinementFeedback(progress);
    const reviewFeedback = progress && !feedback ? visualReviewFeedback(progress) : undefined;
    const rule = gameplayReview(rev, ev);
    const rulePending = rule?.status === "pending" || rule?.status === "failed";
    const statuses = [
      onStage ? tr("正在试玩", "Playing") : verifyState.status !== "failed" && verifyState.status !== "unchecked" && tr("目前可玩", "Playable"),
      verified && !rulePending && !feedback && !reviewFeedback && tr("已独立验证", "Verified"),
      ready && !rulePending && (feedback || reviewFeedback
        ? tr("可自行发布", "You can publish")
        : !summary?.qualityGaps.length && (verifyState.status === "passed" || verifyState.status === "legacy") &&
          tr("可发布", "Ready to Publish")),
    ];
    for (const label of statuses) {
      if (!label) continue;
      const item = document.createElement("span");
      item.textContent = label;
      identity.appendChild(item);
    }
    card.appendChild(identity);
    if (latest && playing !== null && playing !== rev.revision) {
      const active = document.createElement("div");
      active.className = "stream-result-playing";
      active.textContent = tr(`正在试玩 v${playing} · 最新已采用 ${version}`, `Playing v${playing} · Latest adopted ${version}`);
      card.appendChild(active);
    }

    async function play(tool?: "tuning" | "point") {
      if (!isCurrent()) return;
      try {
        if (latest) {
          if (mountedRevision(snap) !== rev.revision || stage.getAbState()?.active) {
            await context.preview.playLatestAiRevision(snap);
          } else shell.setActiveTab("game");
        } else {
          if (stage.getAbState()?.active) return;
          shell.setActiveTab("game");
          if (mountedRevision(snap) !== rev.revision) {
            await context.preview.mountPreviewRevision({ projectSessionId: snap.projectSessionId, revision: rev.revision, captureFreeze: true });
          }
        }
        if (!isCurrent()) return;
        renderStream();
        if (!latest || mountedRevision(snap) !== rev.revision || stage.getAbState()?.active) return;
        if (tool === "tuning") shell.setActiveTab("tuning");
        if (tool === "point") await context.preview.openPointEdit();
      } catch {
        if (isCurrent()) shell.showToast(tr(`无法打开 ${version}`, `Could not open ${version}`));
      }
    }
    const playButton = document.createElement("button");
    playButton.type = "button";
    playButton.className = "stream-result-play";
    if (onStage) playButton.setAttribute("aria-current", "true");
    playButton.disabled = !isCurrent() || (!latest && !!stage.getAbState()?.active);
    playButton.addEventListener("click", () => {
      if (playUpdate && latest && stageState.aiPreviewPending && mountedRevision(snap) !== rev.revision && !stage.getAbState()?.active) {
        if (!isCurrent()) return;
        shell.setActiveTab("game");
        playUpdate();
      } else void play();
    });
    const frame = proof ? selectActionFrame(proof) : cached?.frames[0];
    const src = frame?.dataUrl ?? context.liveGrowth?.getCommittedThumbnail(rev.revision, rev.artifactDigestHex);
    if (isSafeImageDataUrl(src, 6_000_000)) {
      const image = document.createElement("img");
      image.alt = "";
      if (frame?.name.includes("mobile-")) image.className = "is-touch-frame";
      image.src = src;
      image.loading = "lazy";
      image.addEventListener("error", () => image.remove());
      playButton.appendChild(image);
    }
    const label = document.createElement("span");
    label.textContent = onStage
      ? tr(`正在试玩 ${version}`, `Playing ${version}`)
      : tr(`试玩 ${version}`, `Play ${version}`);
    playButton.appendChild(label);
    actions.appendChild(playButton);
    card.appendChild(actions);

    const gap = verifyState.status === "failed" ? tr("自动检查未通过", "Auto-check failed")
      : verifyState.status === "unchecked" && rev.evidenceId?.startsWith("tpl-baseline-") ? verifyState.label
      : feedback || reviewFeedback?.hint || (verifyState.status === "needs_refinement" || summary?.qualityGaps.length
        ? tr("画面仍待改进", "Visuals need improvement")
        : verifyState.status === "pending_visual" ? tr("画面待评审", "Visual review pending")
        : rev.needsFullShipCheck || ev?.needsFullShipCheck ? tr("可选完整双端体检", "Optional desktop and touch playtest")
        : "");
    if (gap) {
      const hint = document.createElement("div");
      hint.className = "stream-result-gap";
      hint.textContent = gap;
      card.appendChild(hint);
    }
    const candidate = gameplayCandidate(snap, progress);
    const difference = localRepairDifference(candidate, snap.constraints, rev, progress);
    const gameplay = (rule?.status === "pending" && !rule.quote ? undefined : rule?.text) ??
      (!difference && candidate && tr(`待验证 · ${candidate.quote}`, `Not yet verified · ${candidate.quote}`));
    for (const text of [gameplay, difference]) {
      if (!text) continue;
      const line = document.createElement("div");
      line.className = "stream-result-gap";
      line.textContent = text;
      card.appendChild(line);
    }
    if (candidate && progress) {
      const info = document.createElement("div");
      info.className = "stream-result-gap";
      const local = supportsLocalRetest(candidate);
      const usage = local ? tr("在本机重新试玩，通过后保存。不调用模型。",
        "Retest locally and save only if it passes. No model call.") : repairUsage(settingsState.aiSettings);
      info.textContent = tr(`当前仍是 ${version}。`, `Still on ${version}. `) + usage;
      const resume = document.createElement("button");
      resume.type = "button";
      resume.className = "outline-btn";
      resume.dataset.action = "repair-gameplay";
      resume.textContent = local ? localRepairLabel() : tr("从修复稿继续并重测", "Continue from repair draft and retest");
      resume.disabled = !isCurrent() || !!stage.getAbState()?.active;
      resume.addEventListener("click", () => {
        if (resume.disabled || !isCurrent() || progress !== settledProgress ||
            stage.getAbState()?.active || !projectState.snapshot || gameplayCandidate(projectState.snapshot, progress) !== candidate) return;
        if (local) {
          resume.disabled = true;
          void context.turns.runAiAgentTurn(localRepairLabel(), {
            gameplayRepair: { progress, projectSessionId: snap.projectSessionId },
            applyVerifiedRepair: true, disableAutoRetry: true,
            initialPhaseLabel: tr("正在本机重测修复稿", "Retesting the repair locally"),
          });
          return;
        }
        if (!context.settings.isAiReady()) {
          void context.settings.openAiSettingsModal();
          return;
        }
        if (usage !== repairUsage(settingsState.aiSettings)) { renderStream(); return; }
        resume.disabled = true;
        void context.turns.runAiAgentTurn(tr(
          `请从私有修复稿继续，保留其他玩法，继续验证这项玩法改动「${candidate.quote}」。`,
          `Continue from the private repair draft. Preserve other gameplay and continue testing the change “${candidate.quote}”.`,
        ), {
          gameplayRepair: { progress, projectSessionId: snap.projectSessionId },
          disableAutoRetry: true,
          initialPhaseLabel: tr("修复玩法并重新验收", "Repairing gameplay and retesting"),
        });
      });
      card.append(info, resume);
    }
    if (feedback && progress && isolationBlocked(progress) && progress.resumable) {
      const runId = isolationRetryRun(progress);
      const retry = document.createElement("button");
      retry.type = "button";
      retry.className = "outline-btn";
      retry.dataset.action = "retry-refinement";
      retry.textContent = tr("修复隔离环境后重试精修", "Retry refinement after fixing the workspace");
      retry.disabled = !runId || !isCurrent() || !context.turns.resumeDeepCreation;
      retry.addEventListener("click", async () => {
        if (!runId || retry.disabled || !isCurrent() || progress !== settledProgress) return;
        retry.disabled = true;
        const started = await context.turns.resumeDeepCreation(progress.jobId, runId);
        if (!started && isCurrent() && progress === settledProgress) retry.disabled = false;
      });
      card.appendChild(retry);
    } else if (progress && canRetryVisualReview(progress)) {
      const resumeReview = document.createElement("button");
      resumeReview.type = "button";
      resumeReview.className = "outline-btn";
      resumeReview.dataset.action = "continue-visual-review";
      resumeReview.textContent = tr("继续画面评审", "Continue visual review");
      resumeReview.disabled = !isCurrent() || !context.turns.resumeDeepCreation;
      resumeReview.addEventListener("click", async () => {
        if (resumeReview.disabled || !isCurrent() || progress !== settledProgress) return;
        resumeReview.disabled = true;
        const started = await context.turns.resumeDeepCreation(progress.jobId);
        if (!started && isCurrent() && progress === settledProgress) resumeReview.disabled = false;
      });
      card.appendChild(resumeReview);
    }

    const proofRow = document.createElement("div");
    proofRow.className = "proof-line-row stream-result-controls";
    const proofBtn = document.createElement("button");
    proofBtn.type = "button";
    proofBtn.className = `proof-line turn-verify-pill is-verify-${verifyState.status}`;
    proofBtn.dataset.verifyStatus = verifyState.status;
    proofBtn.setAttribute("aria-expanded", String(isOpen));
    proofBtn.title = localizedDetail(verifyState.label, "Verification details");
    const proofText = document.createElement("span");
    proofText.textContent = dual ? tr("双端证据", "Desktop & Touch") : tr("验证详情", "Evidence");
    proofBtn.append(createCraftVerifyIcon(verifyState.status), proofText);
    proofBtn.setAttribute("aria-label", proofText.textContent + " · " + version);
    proofBtn.addEventListener("click", () => {
      if (shell.isCurrentWorkspaceRevision(snap)) void context.revisions.toggleProofDrawer(rev.revision);
    });
    proofRow.appendChild(proofBtn);
    if (typeof desktop.getRevisionSummary === "function" && context.revisions.openChanges) {
      const inspect = document.createElement("button");
      inspect.type = "button";
      inspect.textContent = tr("查看修改", "Changes");
      inspect.setAttribute("aria-haspopup", "dialog");
      inspect.addEventListener("click", () => context.revisions.openChanges(rev.revision, snap));
      proofRow.appendChild(inspect);
    }
    function addControl(label: string, run: () => void, row = proofRow) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label;
      button.disabled = !isCurrent();
      button.addEventListener("click", () => { if (isCurrent()) run(); });
      row.appendChild(button);
    }
    if (latest && !snap.needsRepair && !stage.getAbState()?.active) {
      if (snap.config?.specs.length) addControl(tr("调手感", "Tune"), () => void play("tuning"));
      if (!onStage && dom.btnStagePointEdit && !dom.btnStagePointEdit.disabled)
        addControl(tr(`切到 ${version} 再标记`, `Mark up ${version}`), () => void play("point"));
    }

    const diffBtn = document.createElement("button");
    diffBtn.type = "button";
    diffBtn.className = "proof-line rev-diff-btn";
    diffBtn.dataset.devOnly = "true";
    const diffLabel = document.createElement("span");
    diffLabel.textContent = cachedDiff?.fileDiff
      ? `${tr("文件变更", "Files")} (${cachedDiff.fileDiff.filesChanged}) ${isDiffOpen ? "▾" : "›"}`
      : `${tr("文件变更", "Files")} ${isDiffOpen ? "▾" : "›"}`;
    diffBtn.appendChild(diffLabel);
    if (cachedDiff?.fileDiff && (cachedDiff.fileDiff.totalAdded > 0 || cachedDiff.fileDiff.totalRemoved > 0)) {
      const addSpan = document.createElement("span");
      addSpan.className = "rev-diff-stat-add";
      addSpan.textContent = `+${cachedDiff.fileDiff.totalAdded}`;
      const delSpan = document.createElement("span");
      delSpan.className = "rev-diff-stat-del";
      delSpan.textContent = `-${cachedDiff.fileDiff.totalRemoved}`;
      diffBtn.append(addSpan, delSpan);
    }
    diffBtn.addEventListener("click", () => {
      void context.revisions.toggleRevisionDiffDrawer(rev.revision);
    });
    proofRow.appendChild(diffBtn);
    card.appendChild(proofRow);

    if (isDiffOpen) {
      const diffDrawer = document.createElement("div");
      diffDrawer.className = "proof-drawer open";
      if (!cachedDiff) {
        const loading = document.createElement("div");
        loading.className = "agent-muted";
        loading.textContent = tr("正在计算该版本文件变更…", "Computing file diff for this version…");
        diffDrawer.appendChild(loading);
      } else if (cachedDiff.fileDiff) {
        diffDrawer.appendChild(context.revisions.renderCodeDiffFilesElement(cachedDiff.fileDiff, snap, rev.revision, { compact: true }));
      } else {
        const empty = document.createElement("div");
        empty.className = "agent-muted";
        empty.textContent = tr("暂无文件级变更记录。", "No file-level changes recorded.");
        diffDrawer.appendChild(empty);
      }
      card.appendChild(diffDrawer);
    }

    const drawer = document.createElement("div");
    drawer.className = `proof-drawer${isOpen ? " open" : ""}`;
    if (isOpen) {
      // Older records have only a source or build label. They can still be
      // inspected on demand, but cannot supply a result cover or a verdict.
      const legacy = !rev.evidenceId && !rev.artifactDigestHex && drawerEvidence &&
        !drawerEvidence.evidence.artifactDigestHex && !drawerEvidence.evidence.evidenceId &&
        !drawerEvidence.revision.artifactDigestHex && !drawerEvidence.revision.evidenceId &&
        drawerEvidence.revision.revision === rev.revision && drawerEvidence.revision.projectId === rev.projectId &&
        (rev.sourceRev || rev.artifactDigestLabel) && drawerEvidence.revision.sourceRev === rev.sourceRev &&
        drawerEvidence.revision.artifactDigestLabel === rev.artifactDigestLabel;
      if (drawerEvidence && !proof && !legacy) {
        drawer.textContent = tr("这组证据与当前版本不匹配。", "These captures do not match this version.");
      } else populateProofDrawer(drawer, snap, rev, drawerEvidence);
    }
    card.appendChild(drawer);

    const parent = rev.parentRevision;
    if (latest && parent !== null) {
      const changes = document.createElement("div");
      changes.className = "stream-result-controls stream-result-changes";
      actions.appendChild(changes);
      addControl(tr("同起点对比", "A/B Compare"), () => void context.preview.startAbCompare(parent, rev.revision), changes);
      const label = rev.commandId
        ? tr(`回到 v${parent}`, `Restore v${parent}`) : tr("撤回", "Undo");
      addControl(label, () => void context.tuning.handleRollback(parent, {
        ...(stageState.aiRevisionDraft?.revision === rev.revision ? stageState.aiRevisionDraft.unapplied : {}),
        ...context.tuning.getDirtyPatch(),
      }), changes);
    } else if (!latest && snap.pointers.previewRev) {
      const target = snap.pointers.previewRev;
      addControl(tr(`对比 ${version}`, `Compare ${version}`), () => void context.preview.startAbCompare(rev.revision, target));
      addControl(tr(`回到 ${version}`, `Restore ${version}`), () => void context.tuning.handleRollback(rev.revision));
    }
    wrap.appendChild(card);
  }

  function renderStream(): void {
    const snap = projectState.snapshot;
    syncBoundProjectSession(snap);
    const restore = navigation.capture();
    visibleResults?.disconnect();
    dom.chatScroll.replaceChildren();

    if (!snap) {
      liveAssistant = null;
      const intro = createCraftEmptyStreamIntro(
        tr(
          "用右侧的精选模板开玩和调参。连接 AI 后，也可以用对话从空白开始。",
          "Play and tune a featured template on the right, or connect AI to create a game from scratch.",
        ),
      );
      dom.chatScroll.appendChild(intro);
      navigation.reset();
      return;
    }

    lastMountedRevision = mountedRevision(snap);
    const completions = new Map(localState.streamNotes
      .filter(note => note.aiRevision !== undefined && !note.aiErrorDiagnosis && !note.failedDiagnosis)
      .map(note => [note.aiRevision!, note.id]));
    const restoredResults = pairReplies(snap.revisions, localState.restoredChatHistory);
    const paired = new Set(restoredResults.values());
    const unpaired = snap.revisions.filter(rev => !completions.has(rev.revision) && !paired.has(rev));
    // The host uses the first 140 characters of an assistant's first line
    // or 120 characters of the prompt as the summary. Suppress duplicate
    // text only. Revision controls still require an unambiguous leaf ID.
    const displayedSummaries = new Set<string>();
    for (const item of localState.restoredChatHistory) {
      if (item.role === "assistant") displayedSummaries.add(item.text.trim().slice(0, 140).split("\n")[0]!.trim());
      if (item.role === "user") displayedSummaries.add(item.text.slice(0, 120).trim());
    }
    const appendRevision = (rev: Revision) => {
      const card = document.createElement("div");
      card.className = "msg-agent";
      const id = "revision-" + rev.revision;
      card.dataset.streamKey = id;
      appendReply(card, revisionReply(rev, {
        id, role: "agent", text: displayedSummaries.has(rev.summary.trim()) ? "" : revisionTitle(rev),
      }));
      appendResult(card, snap, rev);
      dom.chatScroll.appendChild(card);
    };
    for (const rev of unpaired) {
      if (rev.revision !== snap.pointers.previewRev) appendRevision(rev);
    }

    if (localState.restoredChatHistory.length > 0) {
      const histDiv = document.createElement("div");
      histDiv.className = "stream-divider-chip";
      const histTitle = document.createElement("div");
      histTitle.className = "stream-divider-title";
      histTitle.textContent = tr(
        `已恢复上次对话记录（${localState.restoredChatHistory.length} 条）`,
        `Restored previous chat (${localState.restoredChatHistory.length} messages)`,
      );
      histDiv.appendChild(histTitle);
      dom.chatScroll.appendChild(histDiv);

      for (const item of localState.restoredChatHistory) {
        if (item.role === "compaction" || item.role === "reset") {
          const compDiv = document.createElement("div");
          compDiv.dataset.streamKey = item.id;
          compDiv.className = "stream-divider-chip";
          const t = document.createElement("div");
          t.className = "stream-divider-title";
          t.textContent = item.role === "reset"
            ? sanitizeLocalPathsForDisplay(item.text) || tr("已开启新对话", "Started a new chat")
            : tr("历史上下文压缩摘要", "Compacted Context Summary");
          compDiv.appendChild(t);
          if (item.role === "compaction") {
            const { prose, trace } = splitStreamText(item.text);
            const safeCompaction = sanitizeLocalPathsForDisplay(prose);
            if (safeCompaction) {
              const s = document.createElement("div");
              s.className = "stream-divider-summary";
              s.textContent = safeCompaction;
              compDiv.appendChild(s);
            }
            if (trace) appendReply(compDiv, { id: item.id, role: "agent", text: "", traceText: trace });
          }
          dom.chatScroll.appendChild(compDiv);
        } else if (item.role === "user") {
          const bubble = document.createElement("div");
          bubble.className = "msg-user is-restored";
          bubble.dataset.streamKey = item.id;
          const body = document.createElement("div");
          body.className = "msg-user-body";
          body.textContent = item.text;
          bubble.appendChild(body);
          dom.chatScroll.appendChild(bubble);
        } else {
          const result = restoredResults.get(item.id);
          if (result && completions.has(result.revision)) continue;
          const wrap = document.createElement("div");
          wrap.className = "msg-agent is-restored";
          wrap.dataset.streamKey = item.id;
          const toolSummary = item.toolSummary?.replace(/^执行了 (\d+) 次工具调用(?:（(.+)）)?$/, (raw, count, tools) =>
            tr(raw, `${count} tool calls${tools ? " (" + tools.replaceAll("、", ", ") + ")" : ""}`));
          // Older approval receipts can share the original version's author leaf.
          // Localize only the host's own receipt, without pairing ambiguous revisions.
          const approval = !result && item.text === "Approved changes to locked rules"
            ? snap.revisions.find(r => r.commandId?.startsWith("studio-approve-") && r.summary === item.text)
            : undefined;
          const note: StreamEntry = { id: item.id, role: "agent", text: approval ? revisionTitle(approval) : item.text,
            ...(toolSummary ? { traceText: toolSummary } : {}) };
          appendReply(wrap, result ? revisionReply(result, note) : note);
          if (result) appendResult(wrap, snap, result);
          dom.chatScroll.appendChild(wrap);
        }
      }
    }

    const current = unpaired.find(rev => rev.revision === snap.pointers.previewRev);
    if (current) appendRevision(current);

    const interrupted = localState.restoredInterruptedTurn;
    if (
      interrupted &&
      !localState.streamNotes.some(n => n.interruptedAttemptId === interrupted.attemptId) &&
      !turnState.isMutatingTurn &&
      !localState.dismissedInterruptedAttemptIds.has(interrupted.attemptId)
    ) {
      const card = document.createElement("div");
      card.className = "interrupted-turn-card";
      const head = document.createElement("div");
      head.className = "interrupted-turn-head";
      card.dataset.streamKey = "interrupted-" + interrupted.attemptId;
      const title = document.createElement("strong");
      const isInterruptedBudgetLimit =
        interrupted.errorCode === "TIME_BUDGET_EXHAUSTED" ||
        interrupted.errorCode === "COST_BUDGET_EXHAUSTED" ||
        interrupted.errorCode === "BUDGET_EXHAUSTED" ||
        (typeof interrupted.errorMessage === "string" &&
          /time budget reached|creation deadline exceeded|cost budget reached|cost budget exceeded|budget[_ ]?exhausted|wall[- ]?clock budget/i.test(
            interrupted.errorMessage,
          ));
      title.textContent = isInterruptedBudgetLimit
        ? tr("上次 AI 修改已达阶段限制（进度已保存）", "Previous AI edit reached stage limit (progress saved)")
        : interrupted.status === "cancelled"
          ? tr("上次 AI 修改未完成（已取消）", "Previous AI edit incomplete (cancelled)")
          : tr("上次 AI 修改意外中断", "Previous AI edit interrupted");
      const durSec =
        interrupted.finishedAt && Date.parse(interrupted.finishedAt) >= Date.parse(interrupted.startedAt)
          ? Math.floor((Date.parse(interrupted.finishedAt) - Date.parse(interrupted.startedAt)) / 1000)
          : null;
      const meta = document.createElement("span");
      meta.className = "agent-muted";
      const currentRev = snap.pointers.previewRev ?? 0;
      meta.textContent = [
        interrupted.baseRevision > 0 ? tr(`原基线 v${interrupted.baseRevision}`, `Base v${interrupted.baseRevision}`) : tr("原基线为空白项目", "Base: Blank project"),
        durSec !== null ? tr(`已运行 ${formatElapsedShort(durSec)}`, `Ran ${formatElapsedShort(durSec)}`) : "",
      ]
        .filter(Boolean)
        .join(" · ");
      head.append(title, meta);
      card.appendChild(head);

      const promptBox = document.createElement("div");
      promptBox.className = "interrupted-turn-prompt";
      promptBox.textContent = interrupted.prompt;
      card.appendChild(promptBox);

      const attachmentMatch = resolveInterruptedTurnOriginalAttachments({
        projectId: snap.project.projectId,
        workspaceDir: snap.workspaceDir,
        previewRev: snap.pointers.previewRev,
        interruptedAttemptId: interrupted.attemptId,
        interruptedBaseRevision: interrupted.baseRevision,
        interruptedPrompt: interrupted.prompt,
      });
      const attachmentMissingConfirmed =
        attachmentMatch.status === "missing_or_ambiguous" ||
        localState.interruptedMissingAttachmentAttempts.has(interrupted.attemptId);

      if (attachmentMatch.status === "matched" && !attachmentMissingConfirmed) {
        if (attachmentMatch.attachmentCount) {
          const attHint = document.createElement("div");
          attHint.className = "interrupted-turn-meta";
          attHint.textContent = tr(
            `包含 ${attachmentMatch.attachmentCount} 张参考图（点击重试或填入后恢复）`,
            `Includes ${attachmentMatch.attachmentCount} reference image(s) (restored on retry or refill)`,
          );
          card.appendChild(attHint);
        }
      } else if (attachmentMissingConfirmed) {
        const missingHint = document.createElement("div");
        missingHint.className = "interrupted-turn-meta is-warning";
        const countSuffix =
          attachmentMatch.status === "missing_or_ambiguous" && attachmentMatch.expectedCount
            ? tr(`（原 ${attachmentMatch.expectedCount} 张）`, ` (${attachmentMatch.expectedCount} original)`)
            : "";
        missingHint.textContent = tr(
          `原请求包含参考图${countSuffix}，但未能自动恢复或匹配。可填入输入框后重新添加参考图，或明确选择仅用文字重试。`,
          `The original request included reference images${countSuffix} that could not be restored. Refill the input to re-attach them, or retry with text only.`,
        );
        card.appendChild(missingHint);
      }

      const resolveInterruptedAttachments = async (): Promise<
        { ok: true; attachments?: UserPromptImageAttachment[] } | { ok: false }
      > => {
        if (attachmentMatch.status === "no_attachments") return { ok: true };
        if (attachmentMatch.status === "missing_or_ambiguous") return { ok: false };
        const loaded = await loadWelcomeDraftAttachments(attachmentMatch.attachmentDraftKey, {
          ...(attachmentMatch.attachmentCount ? { expectedCount: attachmentMatch.attachmentCount } : {}),
        });
        if (loaded.ok) {
          return { ok: true, attachments: loaded.attachments };
        }
        return { ok: false };
      };

      const dismissInterrupted = () => {
        if (localState.restoredInterruptedTurn?.attemptId !== interrupted.attemptId) return;
        localState.interruptedMissingAttachmentAttempts.delete(interrupted.attemptId);
        localState.dismissedInterruptedAttemptIds.add(interrupted.attemptId);
        localState.restoredInterruptedTurn = null;
        renderStream();
      };
      const dismissCard = () => {
        if (localState.restoredInterruptedTurn?.attemptId !== interrupted.attemptId) return;
        if (interrupted.recoveryStage) {
          try {
            localStorage.setItem("dismissed-interruption:" + snap.project.projectId, interrupted.attemptId);
          } catch { /* Storage disabled. Do not prevent dismissal. */ }
        }
        dismissInterrupted();
      };
      const withInterruptedAttachments = (
        apply: (result: Awaited<ReturnType<typeof resolveInterruptedAttachments>>) => void,
      ) => {
        const navGen = shell.getSurfaceNavGen?.();
        void resolveInterruptedAttachments().then((result) => {
          if (shell.getSurface?.() !== undefined && shell.getSurface() !== "workspace") return;
          if (shell.getSurfaceNavGen?.() !== navGen || !shell.isCurrentWorkspaceRevision(snap) ||
              shell.isAnyWriteRunning() || localState.restoredInterruptedTurn?.attemptId !== interrupted.attemptId ||
              localState.dismissedInterruptedAttemptIds.has(interrupted.attemptId)) return;
          apply(result);
        });
      };
      const sendInterrupted = (
        opts?: Parameters<typeof context.turns.runAiAgentTurn>[1],
        allowTextOnlyFallback = false,
      ) => {
        if (allowTextOnlyFallback) {
          void context.turns.runAiAgentTurn(interrupted.prompt, {
            onStarted: dismissInterrupted,
            ...opts,
            onAttemptStarted: (attemptId: string) =>
              context.projects.recordWelcomeOriginalAttemptId(
                snap.project.projectId,
                attemptId,
                attachmentMatch.status !== "no_attachments" ? attachmentMatch.creationId : undefined,
              ),
          });
          return;
        }
        withInterruptedAttachments((result) => {
          if (!result.ok) {
            localState.interruptedMissingAttachmentAttempts.add(interrupted.attemptId);
            shell.showToast(tr("上次参考图暂时无法恢复。可填入输入框重新添加参考图，或明确点击「仅用文字重试」。", "Previous reference images couldn't be restored. Refill the input to re-attach or choose Retry Text Only."), 4800);
            renderStream();
            return;
          }
          void context.turns.runAiAgentTurn(interrupted.prompt, {
            onStarted: dismissInterrupted,
            ...opts,
            ...(result.attachments?.length ? {
              userAttachments: result.attachments,
              onAttemptStarted: (attemptId: string) =>
                context.projects.recordWelcomeOriginalAttemptId(
                  snap.project.projectId,
                  attemptId,
                  attachmentMatch.status !== "no_attachments" ? attachmentMatch.creationId : undefined,
                ),
            } : {}),
          });
        });
      };

      const actions = document.createElement("div");
      actions.className = "card-quick-actions";
      const canResumeDraft = Boolean(
        interrupted.candidateSourceRev &&
        interrupted.baseSourceRev &&
        interrupted.baseCasVersion !== undefined &&
        currentRev === interrupted.baseRevision &&
        snap.pointers.casVersion === interrupted.baseCasVersion &&
        !localState.staleFailureAttemptIds.has(interrupted.attemptId),
      );
      if (canResumeDraft && interrupted.recoveryStage) {
        const hint = document.createElement("div");
        hint.className = "interrupted-turn-meta";
        hint.textContent = interrupted.recoveryStage === "playable"
          ? tr("已保存通过试玩的检查点，尚未提交。继续后会重新验证。", "A playable checkpoint was saved before commit. Resuming will verify it again.")
          : tr("已保存未验证的私稿。继续后会重新构建和试玩。", "Your private draft is unverified. Resuming will rebuild and playtest it.");
        card.appendChild(hint);
      }
      const addResumeAction = (source: string, label: string, primary: boolean) => {
        const resumeBtn = document.createElement("button");
        resumeBtn.type = "button";
        resumeBtn.className = primary ? "primary-btn" : "outline-btn";
        resumeBtn.style.height = "24px";
        resumeBtn.style.fontSize = "11px";
        resumeBtn.textContent = label;
        resumeBtn.disabled = shell.isAnyWriteRunning();
        resumeBtn.addEventListener("click", () => {
          sendInterrupted({
            resumeFromCandidateSourceRev: source,
            resumeCandidateBaseline: {
              attemptId: interrupted.attemptId,
              baseRevision: interrupted.baseRevision,
              baseCasVersion: interrupted.baseCasVersion!,
              baseSourceRev: interrupted.baseSourceRev!,
            },
          });
        });
        actions.appendChild(resumeBtn);
      };
      if (canResumeDraft && !attachmentMissingConfirmed) {
        addResumeAction(interrupted.candidateSourceRev!, tr("继续上次进度", "Resume Progress"), true);
        if (interrupted.alternateDraftSourceRev) {
          addResumeAction(interrupted.alternateDraftSourceRev, tr("继续另一份未验证私稿", "Resume other unverified draft"), false);
        }
      }

      if (attachmentMissingConfirmed) {
        const refillBtn = document.createElement("button");
        refillBtn.type = "button";
        refillBtn.className = "primary-btn";
        refillBtn.style.height = "24px";
        refillBtn.style.fontSize = "11px";
        refillBtn.textContent = tr("填入输入框并重新添加参考图", "Refill & Re-attach Images");
        refillBtn.addEventListener("click", () => {
          context.turns.setComposerPromptText(interrupted.prompt, true);
          shell.showToast(tr("文字已填入输入框，请重新添加参考图后发送。", "Prompt restored — re-attach your images and send."), 4200);
          dismissInterrupted();
        });
        const textOnlyRetryBtn = document.createElement("button");
        textOnlyRetryBtn.type = "button";
        textOnlyRetryBtn.className = "outline-btn";
        textOnlyRetryBtn.style.height = "24px";
        textOnlyRetryBtn.style.fontSize = "11px";
        textOnlyRetryBtn.textContent = tr("仅用文字重试", "Retry Text Only");
        textOnlyRetryBtn.disabled = shell.isAnyWriteRunning();
        textOnlyRetryBtn.addEventListener("click", () => {
          sendInterrupted(
            canResumeDraft
              ? {
                  resumeFromCandidateSourceRev: interrupted.candidateSourceRev!,
                  resumeCandidateBaseline: {
                    attemptId: interrupted.attemptId,
                    baseRevision: interrupted.baseRevision,
                    baseCasVersion: interrupted.baseCasVersion!,
                    baseSourceRev: interrupted.baseSourceRev!,
                  },
                }
              : undefined,
            true,
          );
        });
        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "text-link";
        dismissBtn.textContent = tr("忽略", "Dismiss");
        dismissBtn.addEventListener("click", dismissCard);
        actions.append(refillBtn, textOnlyRetryBtn, dismissBtn);
      } else {
        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = canResumeDraft ? "outline-btn" : "primary-btn";
        retryBtn.style.height = "24px";
        retryBtn.style.fontSize = "11px";
        retryBtn.textContent =
          currentRev > 0
            ? currentRev !== interrupted.baseRevision
              ? tr(`基于当前 v${currentRev} 重试`, `Retry on v${currentRev}`)
              : tr(`重新发送（基于 v${currentRev}）`, `Resend (on v${currentRev})`)
            : tr("重新发送", "Resend");
        retryBtn.disabled = shell.isAnyWriteRunning();
        retryBtn.addEventListener("click", () => sendInterrupted());

        const fillBtn = document.createElement("button");
        fillBtn.type = "button";
        fillBtn.className = "outline-btn";
        fillBtn.style.height = "24px";
        fillBtn.style.fontSize = "11px";
        fillBtn.textContent = tr("填入输入框", "Fill Input");
        fillBtn.addEventListener("click", () => {
          const originalText = dom.composerInput.value;
          const originalImages = context.turns.getDraftAttachments?.(snap.projectSessionId) ?? [];
          withInterruptedAttachments((result) => {
            const images = context.turns.getDraftAttachments?.(snap.projectSessionId) ?? [];
            if (dom.composerInput.value !== originalText || images.length !== originalImages.length ||
                images.some((image, index) => image !== originalImages[index]) ||
                context.turns.isReadingDraftAttachments?.(snap.projectSessionId)) return;
            if (result.ok && result.attachments?.length &&
                context.turns.setDraftAttachments?.(snap.projectSessionId, result.attachments) === false) return;
            context.turns.setComposerPromptText(interrupted.prompt);
            if (!result.ok) {
              shell.showToast(tr("文字已填入。若要沿用上次参考图，请重新添加。", "Prompt filled. Re-attach previous reference images if needed."), 4200);
            }
            dismissInterrupted();
          });
        });

        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "text-link";
        dismissBtn.textContent = tr("忽略", "Dismiss");
        dismissBtn.addEventListener("click", dismissCard);

        actions.append(retryBtn, fillBtn, dismissBtn);
      }
      card.appendChild(actions);
      dom.chatScroll.appendChild(card);
    }

    let resumedGroup: StreamEntry[] = [];
    for (const [index, entry] of localState.streamNotes.entries()) {
      const trial = entry.ruleTrial?.();
      const note = trial ? { ...entry, ...trial } : entry;
      if (note.resumed) {
        resumedGroup.push(note);
        if (localState.streamNotes[index + 1]?.resumed) continue;
      }
      if (note.role === "divider") {
        const div = document.createElement("div");
        div.className = "stream-divider-chip";
        const title = document.createElement("div");
        title.className = "stream-divider-title";
        title.textContent = sanitizeLocalPathsForDisplay(note.text);
        div.appendChild(title);
        const safeSubtext = note.subtext ? sanitizeLocalPathsForDisplay(note.subtext) : "";
        if (safeSubtext) {
          const sum = document.createElement("div");
          sum.className = "stream-divider-summary";
          sum.textContent = safeSubtext;
          div.appendChild(sum);
        }
        dom.chatScroll.appendChild(div);
      } else if (note.role === "user") {
        const bubble = document.createElement("div");
        bubble.className = "msg-user";
        bubble.dataset.streamKey = note.id;
        const body = document.createElement("div");
        body.className = "msg-user-body";
        body.textContent = note.text;
        bubble.appendChild(body);
        if (note.userAttachments?.length) {
          const row = document.createElement("div");
          row.className = "msg-user-attachments";
          for (const att of note.userAttachments) {
            const thumbBtn = document.createElement("button");
            thumbBtn.type = "button";
            thumbBtn.className = "msg-user-thumb-btn";
            thumbBtn.title = att.name ?? tr("参考图（点击放大）", "Reference image (click to inspect)");
            const img = document.createElement("img");
            img.src = att.dataUrl;
            img.alt = att.name ?? tr("参考图", "Reference image");
            thumbBtn.appendChild(img);
            thumbBtn.addEventListener("click", () => {
              context.assets.openAssetLightbox(att.name ?? tr("参考图", "Reference image"), att.mediaType, att.dataUrl);
            });
            row.appendChild(thumbBtn);
          }
          bubble.appendChild(row);
        }
        dom.chatScroll.appendChild(bubble);
      } else {
        const wrap = document.createElement("div");
        wrap.className = "msg-agent";
        wrap.dataset.streamKey = note.id;
        if (note.resumed) {
          appendReply(wrap, {
            id: note.id, role: "agent", resumed: true,
            text: resumedGroup.flatMap(item => [item.text, item.subtext, item.traceText, item.aiErrorDiagnosis?.rawMessage])
              .filter(Boolean).join("\n"),
            timeline: resumedGroup.flatMap(item => item.timeline ?? []),
            timelineDurationSec: resumedGroup.reduce((total, item) => total + (item.timelineDurationSec ?? 0), 0),
          });
          resumedGroup = [];
          dom.chatScroll.appendChild(wrap);
          continue;
        }
        const revision = note.aiRevision !== undefined && completions.get(note.aiRevision) === note.id
          ? snap.revisions.find(record => record.revision === note.aiRevision) : undefined;
        appendReply(wrap, revision ? revisionReply(revision, note) : note, trial?.headline);
        if (revision) appendResult(wrap, snap, revision, note.onAction);
        if (note.aiErrorDiagnosis) {
          wrap.appendChild(
            createAiErrorDiagnosisCardElement(note.aiErrorDiagnosis, note.retryAction, note.resumeAction),
          );
        }
        if (note.failedDiagnosis) {
          wrap.appendChild(
            createFailureDiagnosisCardElement(note.failedDiagnosis, {
              ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
              ...(note.failedIntent ? { originalIntent: note.failedIntent } : {}),
              ...(note.planUserAttachments?.length ? { userAttachments: note.planUserAttachments } : {}),
            }),
          );
        }
        if (note.images?.length) {
          const imgGrid = document.createElement("div");
          imgGrid.className = "card-inline-images";
          const defaultSlot = projectState.snapshot?.assetsManifest?.slots[0];
          for (const img of note.images) {
            const box = document.createElement("div");
            box.className = "inline-gen-card";
            const imgEl = document.createElement("img");
            imgEl.src = `data:${img.mediaType};base64,${img.dataBase64}`;
            imgEl.alt = img.prompt ?? img.filename;
            box.appendChild(imgEl);
            if (defaultSlot) {
              const adoptBtn = document.createElement("button");
              adoptBtn.className = "outline-btn";
              adoptBtn.style.fontSize = "11px";
              adoptBtn.style.height = "22px";
              adoptBtn.textContent = tr(`采纳到 ${defaultSlot.label}`, `Adopt to ${defaultSlot.label}`);
              adoptBtn.addEventListener("click", () => {
                void context.assets.handleAdoptInlineGeneratedImage(defaultSlot.slotId, img);
              });
              box.appendChild(adoptBtn);
            }
            imgGrid.appendChild(box);
          }
          wrap.appendChild(imgGrid);
        }
        if (note.questionnaire) {
          const q = note.questionnaire;
          const qCard = document.createElement("div");
          qCard.className = "questionnaire-card";
          const qHead = document.createElement("div");
          qHead.className = "q-card-head";
          const qTitle = document.createElement("strong");
          qTitle.textContent = (q.title ? sanitizeLocalPathsForDisplay(q.title) : "") || tr("先确认几个创作细节", "Confirm a Few Details");
          const qBadge = document.createElement("span");
          qBadge.className = "plan-rev-badge";
          qBadge.textContent = tr(`${q.questions.length} 个问题`, `${q.questions.length} question${q.questions.length === 1 ? "" : "s"}`);
          qHead.append(qTitle, qBadge);
          qCard.appendChild(qHead);

          const isSubmitted = localState.submittedQuestionnaireIds.has(q.questionnaireId);
          let answers = localState.questionnaireAnswersById.get(q.questionnaireId);
          if (!answers) {
            answers = {};
            localState.questionnaireAnswersById.set(q.questionnaireId, answers);
          }

          for (const item of q.questions) {
            const itemBox = document.createElement("div");
            itemBox.className = "q-item";
            const qLabel = document.createElement("div");
            qLabel.className = "q-item-label";
            qLabel.textContent = `${sanitizeLocalPathsForDisplay(item.question)}${item.multiSelect ? tr("（可多选）", " (Multi-select)") : ""}`;
            itemBox.appendChild(qLabel);

            const optRow = document.createElement("div");
            optRow.className = "q-options";
            const currentVal = answers[item.id];
            for (const opt of item.options) {
              const btn = document.createElement("button");
              btn.type = "button";
              const selected = item.multiSelect
                ? Array.isArray(currentVal) && currentVal.includes(opt)
                : currentVal === opt;
              btn.className = `q-opt-btn${selected ? " selected" : ""}`;
              btn.textContent = sanitizeLocalPathsForDisplay(opt) || tr("选项", "Option");
              btn.disabled = isSubmitted || shell.isAnyWriteRunning();
              btn.addEventListener("click", () => {
                if (item.multiSelect) {
                  const prev = Array.isArray(answers![item.id]) ? [...(answers![item.id] as string[])] : [];
                  const idx = prev.indexOf(opt);
                  if (idx >= 0) prev.splice(idx, 1);
                  else prev.push(opt);
                  answers![item.id] = prev;
                } else {
                  answers![item.id] = opt;
                }
                renderStream();
              });
              optRow.appendChild(btn);
            }
            itemBox.appendChild(optRow);
            qCard.appendChild(itemBox);
          }

          const qActions = document.createElement("div");
          qActions.className = "card-quick-actions";
          const submitQBtn = document.createElement("button");
          submitQBtn.className = "primary-btn";
          submitQBtn.style.height = "24px";
          submitQBtn.style.fontSize = "11px";
          submitQBtn.textContent = isSubmitted ? tr("已提交回答", "Answers Submitted") : tr("提交回答并生成方案", "Submit Answers & Plan");
          const allAnswered = q.questions.every((item) => {
            const v = answers![item.id];
            return item.multiSelect ? Array.isArray(v) && v.length > 0 : typeof v === "string" && v.length > 0;
          });
          submitQBtn.disabled = isSubmitted || shell.isAnyWriteRunning() || !allAnswered;
          submitQBtn.addEventListener("click", () => {
            localState.submittedQuestionnaireIds.add(q.questionnaireId);
            renderStream();
            void context.turns.runAiPlanTurn(note.planPrompt ?? note.text, {
              ...(note.planOriginalIntent ? { originalIntent: note.planOriginalIntent } : {}),
              ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
              ...(note.planUserAttachments?.length ? { userAttachments: note.planUserAttachments } : {}),
              questionnaireAnswers: { ...answers! },
              questionnaireQuestions: Object.fromEntries(q.questions.map((item) => [item.id, item.question])),
            }).then((submitted) => {
              if (!submitted) {
                localState.submittedQuestionnaireIds.delete(q.questionnaireId);
                renderStream();
              }
            });
          });
          qActions.appendChild(submitQBtn);
          qCard.appendChild(qActions);
          wrap.appendChild(qCard);
        }
        if (note.plan) {
          const plan = note.plan;
          const pCard = document.createElement("div");
          pCard.className = "plan-card";
          const pHead = document.createElement("div");
          pHead.className = "plan-card-head";
          const pTitle = document.createElement("strong");
          pTitle.textContent = sanitizeLocalPathsForDisplay(plan.title);
          const pBadge = document.createElement("span");
          pBadge.className = "plan-rev-badge";
          pBadge.textContent = plan.baseRevision > 0 ? tr(`基于 v${plan.baseRevision}`, `Based on v${plan.baseRevision}`) : tr("基于空白项目", "From Blank Project");
          pHead.append(pTitle, pBadge);
          pCard.appendChild(pHead);

          const pSummary = document.createElement("div");
          pSummary.className = "agent-muted";
          pSummary.textContent = sanitizeLocalPathsForDisplay(plan.summary);
          pCard.appendChild(pSummary);

          const directorSpecEl = createPlanDirectorSpecElement(plan.directorSpec, context.settings.t);
          if (directorSpecEl) {
            pCard.appendChild(directorSpecEl);
          }

          const stepList = document.createElement("ol");
          stepList.className = "plan-step-list";
          for (const s of plan.steps) {
            const li = document.createElement("li");
            const strong = document.createElement("strong");
            strong.textContent = sanitizeLocalPathsForDisplay(s.title);
            li.append(strong, document.createTextNode(`：${sanitizeLocalPathsForDisplay(s.detail)}`));
            stepList.appendChild(li);
          }
          pCard.appendChild(stepList);

          const alreadyApproved = localState.approvedPlanIds.has(plan.planId);
          const pActions = document.createElement("div");
          pActions.className = "card-quick-actions";
          const approveBtn = document.createElement("button");
          approveBtn.className = "primary-btn";
          approveBtn.style.height = "24px";
          approveBtn.style.fontSize = "11px";
          approveBtn.textContent = alreadyApproved ? tr("已批准执行", "Approved") : tr("批准并开始执行", "Approve & Build");
          approveBtn.disabled = alreadyApproved || shell.isAnyWriteRunning();
          approveBtn.addEventListener("click", () => {
            localState.approvedPlanIds.add(plan.planId);
            context.turns.setComposerMode("execute");
            renderStream();
            void context.turns.runAiAgentTurn(plan.prompt, {
              ...(note.planSelectedObject ? { selectedObject: note.planSelectedObject } : {}),
              ...(note.planUserAttachments?.length ? { userAttachments: note.planUserAttachments } : {}),
              approvedPlanId: plan.planId,
            });
          });
          pActions.appendChild(approveBtn);
          pCard.appendChild(pActions);
          wrap.appendChild(pCard);
        }
        if (!note.aiRevision && ((note.actionLabel && note.onAction) || note.onSecondaryAction || note.extraActions?.length)) {
          const actRow = document.createElement("div");
          actRow.className = "card-quick-actions";
          if (note.actionLabel && note.onAction) {
            const actBtn = document.createElement("button");
            actBtn.type = "button";
            actBtn.className = "outline-btn";
            actBtn.textContent = note.actionLabel;
            actBtn.addEventListener("click", note.onAction);
            actRow.appendChild(actBtn);
          }
          if (note.secondaryActionLabel && note.onSecondaryAction) {
            const secBtn = document.createElement("button");
            secBtn.type = "button";
            secBtn.className = "outline-btn";
            secBtn.textContent = note.secondaryActionLabel;
            secBtn.addEventListener("click", note.onSecondaryAction);
            actRow.appendChild(secBtn);
          }
          for (const extra of note.extraActions ?? []) {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className =
              extra.variant === "primary"
                ? "primary-btn"
                : extra.variant === "quiet"
                  ? "quiet-btn"
                  : "outline-btn";
            btn.textContent = extra.label;
            btn.disabled = shell.isAnyWriteRunning();
            btn.addEventListener("click", extra.onClick);
            actRow.appendChild(btn);
          }
          wrap.appendChild(actRow);
        }
        dom.chatScroll.appendChild(wrap);
      }
    }

    renderLiveStream();

    const hasUserInteraction =
      localState.restoredChatHistory.length > 0 || localState.streamNotes.some((n) => n.role === "user");
    const onLatest = snap.pointers.previewRev !== null && mountedRevision(snap) === snap.pointers.previewRev;
    if (onLatest && !snap.interruptedBeforeV1 && !hasUserInteraction && !completions.size && !shell.isAnyWriteRunning() &&
        !snap.needsRepair && !stage.getAbState()?.active && !stageState.aiPreviewPending && !shell.isSyncPendingSnapshot(snap)) {
      const locale = context.settings.getLocale?.() ?? getActiveWorkbenchLocale();
      const specs = snap.config?.specs.filter(spec => spec.key !== "reducedMotion") ?? [];
      const preferred = ["jumpVelocity", "driftAssist", "roadWetness", "paddlePower", "rudderTurnRate", "chaseDistance"];
      const tuning = specs.filter(spec => preferred.includes(spec.key));
      const controls = [...tuning, ...specs.filter(spec => !preferred.includes(spec.key))].slice(0, 2);
      if (controls.length) {
        const guide = document.createElement("div");
        guide.className = "chat-guide-card";
        const title = document.createElement("div");
        title.className = "chat-guide-title";
        title.textContent = tr("先玩一局，再试着调一项", "Play a round, then try adjusting");
        const actions = document.createElement("div");
        actions.className = "card-quick-actions";
        for (const spec of controls) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "outline-btn";
          button.textContent = localizeTuningSpecLabel(spec, locale);
          button.addEventListener("click", () => {
            if (!shell.isCurrentWorkspaceRevision(snap) || mountedRevision(snap) !== snap.pointers.previewRev ||
                shell.isAnyWriteRunning() || stage.getAbState()?.active || stageState.aiPreviewPending) return;
            shell.setActiveTab("tuning");
            const input = dom.fullTuneList.querySelector<HTMLInputElement>(`[data-tuning-row="${CSS.escape(spec.key)}"] input`);
            input?.focus();
            input?.scrollIntoView({ block: "nearest" });
          });
          actions.appendChild(button);
        }
        guide.append(title, actions);
        dom.chatScroll.appendChild(guide);
      }

      const recipes = context.settings.isAiReady() && !controls.length && snap.project.skeletonId !== "blank" ? resolveStarterPromptRecipes(
        projectState.engineCatalog,
        snap.project.skeletonId,
        locale,
      ).slice(0, 2) : [];
      if (recipes.length > 0) {
        const box = document.createElement("div");
        box.className = "starter-recipes-card";
        const head = document.createElement("div");
        head.className = "starter-recipes-head";
        const headText = document.createElement("span");
        headText.textContent = tr("点一下填入改造灵感", "Click an idea to try");
        head.append(headText);
        const list = document.createElement("div");
        list.className = "starter-recipes-list";
        for (const prompt of recipes) {
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "starter-recipe-chip";
          chip.textContent = prompt;
          chip.addEventListener("click", () => {
            const value = applyStarterPrompt(dom.composerInput.value, prompt, recipes);
            dom.composerInput.value = value;
            dom.composerInput.focus();
            dom.composerInput.setSelectionRange(value.length, value.length);
          });
          list.appendChild(chip);
        }
        box.append(head, list);
        dom.chatScroll.appendChild(box);
      }
    }

    restore(snap.pointers.previewRev, localState.streamNotes.at(-1)?.id ?? localState.restoredChatHistory.at(-1)?.id ?? "");
  }

  function clearStaleFailureAttempts(): void {
    localState.staleFailureAttemptIds.clear();
  }

  function markStaleFailureAttempt(attemptId: string): void {
    localState.staleFailureAttemptIds.add(attemptId);
  }

  function noteCount(): number {
    return localState.streamNotes.length;
  }

  function clearHistory({ invalidateLoad = true } = {}): void {
    localState.restoredChatHistory = [];
    localState.restoredInterruptedTurn = null;
    if (invalidateLoad) localState.restoredChatHistorySeq++;
    if (!turnState.isMutatingTurn || liveAssistant?.sessionId !== projectState.snapshot?.projectSessionId) {
      discardLiveAssistant();
    }
  }

  function clearNotes(): void {
    localState.streamNotes = [];
    localState.submissionNoteIds.clear();
    localState.noteSubmissionKeyById.clear();
    localState.expandedTimelineNoteIds.clear();
    localState.evidence.clear();
    localState.requestedEvidence.clear();
    localState.publishReady.clear();
    navigation.reset();
    localState.dismissedInterruptedAttemptIds.clear();
    localState.questionnaireAnswersById.clear();
    localState.submittedQuestionnaireIds.clear();
    localState.approvedPlanIds.clear();
    localState.interruptedMissingAttachmentAttempts.clear();
    fenceLiveTurn();
    localState.boundProjectSessionId = projectState.snapshot?.projectSessionId ?? null;
  }

  function collapseSavedTimelines(): void {
    localState.expandedTimelineNoteIds.clear();
  }

  function expandLiveTimeline(expanded = true): void {
    localState.liveTimelineExpanded = expanded;
    localState.liveTimelineFollowBottom = true;
    localState.liveTimelineScrollTop = 0;
  }

  function retainFailureNotesAfterRollback(): void {
    localState.streamNotes = localState.streamNotes.filter((note) => note.failedDiagnosis);
    clearHistory({ invalidateLoad: false });
    collapseSavedTimelines();
  }

  return {
    getCachedEvidence(snap: StudioProjectSnapshot, rev: Revision) {
      const proof = context.revisions.readRevisionDrawers(snap.projectSessionId, rev.revision).evidence;
      if (matchesEvidence(rev, proof)) return proof;
      const data = localState.evidence.get(evidenceKey(snap, rev), rev.revision);
      return matchesEvidence(rev, data) ? data : undefined;
    },
    retainFailureNotesAfterRollback,
    markResumed,
    settleRevision,
    clearSettledProgress,
    expandLiveTimeline,
    collapseSavedTimelines,
    clearNotes,
    clearHistory,
    noteCount,
    markStaleFailureAttempt,
    clearStaleFailureAttempts,
    addNote,
    removeNoteBySubmissionKey,
    getCurrentAiErrorContext,
    refreshChatHistory,
    renderLiveStream,
    renderStream,
    showWorkspaceEditConflict,
    showWorkspaceRecoveryBackup,
  };
}
