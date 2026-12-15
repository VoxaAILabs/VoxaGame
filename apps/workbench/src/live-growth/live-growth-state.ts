import {
  LiveStageProgressSnapshotSchema,
  CREATION_LEASE_MS,
  type ActiveAssetJobSnapshot,
  type CreationDepthMode,
  type DeepCreationStageId,
  type LiveStageProgressSnapshot,
} from "@pressmake/protocol";
import { getActiveWorkbenchLocale, tr, tt } from "../i18n/runtime-locale.js";
import { formatBytes } from "../state.js";
import type { PreviewSessionInfo, StudioProjectSnapshot } from "../types.js";
import {
  isSafeAudioDataUrl,
  isSafeImageDataUrl,
  type GrowthMilestoneEntry,
  type LiveGrowthBubblePayload,
  type LiveGrowthEvent,
  type LiveGrowthModel3dSummary,
  type LiveGrowthStageKind,
  type LivePreviewProbeState,
} from "./types.js";

export const MAX_VISIBLE_BUBBLES = 5;
export const MAX_IN_TURN_MILESTONES = 12;

export interface LiveGrowthBubbleItem {
  payload: LiveGrowthBubblePayload;
  turnToken?: string;
  resolvedAudioDataUrl?: string;
}

export interface PendingLiveCandidate {
  candidateId: string;
  artifactDigestHex?: string;
  badgeLabel: string;
  milestoneLabel: string;
  milestoneIndex: number;
  needsThumbnailCapture: boolean;
  turnToken?: string;
}

export interface StageActivityContext {
  hasMountedPreview: boolean;
  activeTab?: string;
  stageFrame?: unknown;
  activeElement?: unknown;
  pointerLockElement?: unknown;
  isAnnotating?: boolean;
  isRecording?: boolean;
  isAbComparing?: boolean;
  isTuningActive?: boolean;
  isPickMode?: boolean;
}

/**
 * Conservative stage-ownership guard:
 * - Blank stage (no preview mounted): auto-mount immediately on the game tab (no focus stealing).
 * - Already-mounted stage: NEVER interrupt a user actively playing inside the stage iframe,
 *   pointer-locked, annotating, recording, A/B comparing, tuning, picking, or working on another tab.
 */
export function shouldDeferLiveAutoSwap(ctx: StageActivityContext): boolean {
  if (ctx.hasMountedPreview) return true;
  if (ctx.activeTab && ctx.activeTab !== "game") return true;
  if (ctx.stageFrame && ctx.activeElement === ctx.stageFrame) return true;
  if (Boolean(ctx.pointerLockElement)) return true;
  if (ctx.isAnnotating || ctx.isRecording || ctx.isAbComparing || ctx.isTuningActive || ctx.isPickMode) {
    return true;
  }
  return false;
}

export interface LiveGrowthStateSnapshot {
  projectSessionId: string | null;
  activeTurnToken: string | null;
  turnActive: boolean;
  probeState: LivePreviewProbeState;
  statusMessage: string | null;
  keepingLastGood: boolean;
  latestBadgeLabel: string | null;
  latestStageKind: LiveGrowthStageKind | null;
  latestCandidateId: string | null;
  latestBuildDurationMs: number | null;
  activeLiveCandidateId: string | null;
  pendingCandidate: PendingLiveCandidate | null;
  autoMuted: boolean;
  muteAwaitingGesture: boolean;
  userExplicitlySetMute: boolean;
  bubbles: readonly LiveGrowthBubbleItem[];
  bubblesCollapsed: boolean;
  playingBubbleId: string | null;
  loadingAudioBubbleId: string | null;
  inTurnMilestones: readonly GrowthMilestoneEntry[];
  selectedMilestoneId: string | null;
  timelineExpandedOverride: boolean | null;
  deepStageProgress: LiveStageProgressSnapshot | null;
}

export interface DeepStageStepPresentation {
  readonly stage: DeepCreationStageId;
  readonly status: string;
  readonly label: string;
  readonly completed: boolean;
}

export interface DeepStageTimelinePresentation {
  readonly depthMode: CreationDepthMode;
  readonly depthModeLabel: string;
  readonly headline: string;
  readonly progressText: string;
  readonly elapsedText: string;
  readonly completedCount: number;
  readonly totalStages: number;
  readonly showControlBar: boolean;
  readonly showPauseResume: boolean;
  readonly isPaused: boolean;
  readonly showStopRefining: boolean;
  readonly pauseResumeLabel: string;
  readonly stopRefiningLabel: string;
  readonly unmetHint: string | null;
  readonly stages: readonly DeepStageStepPresentation[];
}

const DEEP_STAGE_ORDER: readonly DeepCreationStageId[] = [
  "bootstrap-playable",
  "asset-production",
  "visual-critic",
  "targeted-refinement",
  "final-ship-gate",
];

const DEEP_STAGE_CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/;

function humanizeAsciiSlotId(slotId: string): string {
  const cleaned = slotId
    .replace(DEEP_STAGE_CJK_RE, " ")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}

/**
 * Localizes an active asset job label using stable slot/recipe semantics first, and enforces
 * zero-CJK sanitization in `en-US` mode so free-text Chinese labels never leak into English UI.
 */
export function formatActiveAssetJobLabel(
  job: Pick<ActiveAssetJobSnapshot, "slotId" | "track" | "label">,
): string {
  const probe = `${job.slotId} ${job.label}`.toLowerCase();
  if (/hero[-_ ]?sports[-_ ]?car|sports[-_ ]?car|主车|跑车/.test(probe)) {
    return tr("主车", "hero vehicle");
  }
  if (/hero[-_ ]?character|character[-_ ]?rig|主角|角色/.test(probe)) {
    return tr("主角", "hero character");
  }
  if (/street[-_ ]?block|architectural[-_ ]?facade|街区|建筑/.test(probe)) {
    return tr("街区", "street block");
  }
  if (/road[-_ ]?corridor|highway|道路|赛道/.test(probe)) {
    return tr("道路", "roadway");
  }
  if (/terrain|cliff|地形|悬崖/.test(probe)) {
    return tr("地形", "terrain");
  }
  if (/street[-_ ]?prop|landmark|道具|地标/.test(probe)) {
    return tr("场景道具", "scene prop");
  }
  if (/signage|neon[-_ ]?sign|招牌/.test(probe)) {
    return tr("霓虹招牌", "signage");
  }
  if (/foliage|tree|植被|树木/.test(probe)) {
    return tr("植被", "foliage");
  }

  const trimmed = job.label.trim();
  if (getActiveWorkbenchLocale() === "en-US") {
    if (trimmed && !DEEP_STAGE_CJK_RE.test(trimmed)) {
      return trimmed;
    }
    const asciiSlot = humanizeAsciiSlotId(job.slotId);
    if (asciiSlot) return asciiSlot;
    return job.track === "blender-managed" ? "3D hero" : "environment";
  }
  return trimmed || job.slotId;
}

function sanitizeEnAssetLabel(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (getActiveWorkbenchLocale() !== "en-US") return trimmed;
  if (!DEEP_STAGE_CJK_RE.test(trimmed)) return trimmed;
  return formatActiveAssetJobLabel({
    slotId: trimmed,
    track: "zero-blender",
    label: trimmed,
  });
}

export function formatDeepStageElapsed(elapsedMs: number): string {
  const safeMs = Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.floor(elapsedMs) : 0;
  const totalSec = Math.floor(safeMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function formatDeepCreationModeLabel(mode: CreationDepthMode): string {
  switch (mode) {
    case "fast-prototype":
      return tr("快速原型", "Fast Prototype");
    case "auto-refine":
      return tr("自动精雕", "Auto Refine");
    case "deep-aaa":
      return tr("3A 深度", "Deep 3A");
  }
}

export function formatDeepStageStepLabel(
  stage: DeepCreationStageId,
  status = "pending",
  detail?: {
    readonly activeAssetLabels?: readonly string[];
    readonly round?: number;
    readonly maxRounds?: number;
  },
): string {
  const round = Math.max(1, detail?.round ?? 1);
  const maxRounds = Math.max(round, detail?.maxRounds ?? 3);
  switch (stage) {
    case "bootstrap-playable":
      if (status === "completed") return tr("草稿可玩", "Playable draft");
      if (status === "running") return tr("正在构建可玩草稿", "Building playable draft");
      if (status === "paused") return tr("草稿构建已暂停", "Draft build paused");
      return tr("可玩草稿", "Playable draft");
    case "asset-production": {
      const labels = (detail?.activeAssetLabels ?? [])
        .map((item) => sanitizeEnAssetLabel(item))
        .filter(Boolean)
        .filter((item, idx, arr) => arr.indexOf(item) === idx)
        .slice(0, 2);
      if (status === "running") {
        if (labels.length > 0) {
          return tr(`${labels.join("与")}资产构建中`, `Building ${labels.join(" & ")} assets`);
        }
        return tr("场景与主体资产构建中", "Building environment & hero assets");
      }
      if (status === "completed") return tr("资产构建完成", "Assets ready");
      if (status === "paused") return tr("资产构建已暂停", "Asset build paused");
      return tr("资产构建", "Asset build");
    }
    case "visual-critic":
      if (status === "running") return tr("正在复核实机画面", "Reviewing live visuals");
      if (status === "completed") return tr("画面复核完成", "Visual review done");
      if (status === "paused") return tr("画面复核已暂停", "Visual review paused");
      return tr("实机画面复核", "Live visual review");
    case "targeted-refinement":
      if (status === "running") {
        return tr(`定点精修第 ${round}/${maxRounds} 轮`, `Targeted refinement ${round}/${maxRounds}`);
      }
      if (status === "completed") return tr("定点精修完成", "Refinement complete");
      if (status === "paused") {
        return tr(`定点精修已暂停（第 ${round}/${maxRounds} 轮）`, `Refinement paused (${round}/${maxRounds})`);
      }
      return tr("定点精修", "Targeted refinement");
    case "final-ship-gate":
      if (status === "running") return tr("正在执行最终交付验收", "Running final ship gate");
      if (status === "completed") return tr("已通过交付验收", "Ship gate passed");
      if (status === "paused") return tr("交付验收已暂停", "Ship gate paused");
      return tr("最终交付验收", "Final ship gate");
  }
}

function refinementFailureLabel(outcome: string) {
  switch (outcome) {
    case "refinement_build_failed": return tt("deepStage.gap.build");
    case "refinement_timeout": return tt("deepStage.gap.timeout");
    case "evidence_invalid": return tt("deepStage.gap.evidence");
    case "performance_regressed": return tt("deepStage.gap.performance");
    case "hard_gate_failed": return tt("deepStage.gap.hardGate");
    case "comparison_unavailable": return tt("deepStage.gap.comparison");
    case "comparison_tied": return tt("deepStage.gap.tie");
    case "rebase_required": return tt("deepStage.gap.rebase");
  }
}

export function formatDeepStageUnmetHint(unmetRequirements: readonly string[], bestRevision = 0): string | null {
  const cleaned = unmetRequirements.map((item) => item.trim()).filter(Boolean);
  if (cleaned.length === 0) return null;
  const isEn = getActiveWorkbenchLocale() === "en-US";
  const formatted = cleaned.slice(0, 2).map((item) => {
    const failure = refinementFailureLabel(item);
    if (failure) return failure;
    switch (item.toLowerCase().replace(/[.。]$/, "").replace(/[_-]+/g, " ")) {
      case "time budget reached":
      case "creation deadline exceeded":
      case "wall clock budget exceeded": return tt("deepStage.gap.time");
      case "cost budget reached":
      case "cost budget exceeded": return tt("deepStage.gap.cost");
      case "turn was cancelled":
      case "turn was canceled":
      case "turn cancelled": return tt("deepStage.gap.turnCancelled");
      case "creation budget exhausted":
      case "budget exhausted": return tt("deepStage.gap.budget");
      case "user cancelled": return tt("deepStage.gap.cancelled");
      case "critic unavailable": return tt("deepStage.gap.critic");
      case "pending visual review": return tt("deepStage.gap.pending");
      case "bootstrap verification failed": return tt("deepStage.gap.bootstrap");
      case "needs targeted refinement": return tt("deepStage.gap.refine");
      case "refinement author failed": return tt("deepStage.gap.author");
      case "refinement verification failed": return tt("deepStage.gap.verification");
      case "refinement regressed":
      case "rejected regression": return bestRevision > 1 ? tt("deepStage.gap.regression") : tt("deepStage.gap.refine");
      case "blender pipeline gap: verified adoption required": return tt("deepStage.gap.blender");
    }
    if (/blender.*unavailable|blender.*不可用|BLENDER_UNAVAILABLE/i.test(item)) {
      return tr("Blender 实机建模", "Blender host modeling");
    }
    if (/sandbox[_ -]?rejected|sandbox.*reject|沙盒/i.test(item)) {
      return tr("Blender 沙盒权限校验", "Blender sandbox verification");
    }
    if (/webgpu/i.test(item)) {
      return tr("WebGPU 渲染后端", "WebGPU backend");
    }
    if (/timed?[\s_-]*out|超时/i.test(item)) {
      return tr("部分资产构建超时", "asset build timed out");
    }
    if (/cost.*budget|费用上限/i.test(item)) {
      return tt("deepStage.gap.cost");
    }
    if (/wall[- ]?clock|时长上限/i.test(item)) {
      return tt("deepStage.gap.time");
    }
    if (/cancel|取消|停止精修/i.test(item)) {
      return tt("deepStage.gap.cancelled");
    }
    if (isEn && DEEP_STAGE_CJK_RE.test(item)) {
      const colonIdx = item.indexOf(":");
      if (colonIdx > 0) {
        const prefix = humanizeAsciiSlotId(item.slice(0, colonIdx));
        if (prefix && !DEEP_STAGE_CJK_RE.test(prefix)) {
          return `${prefix} (pending asset)`;
        }
      }
      return "pending production requirements";
    }
    return item;
  });
  const suffix = cleaned.length > 2 ? tr(` 等 ${cleaned.length} 项`, ` (+${cleaned.length - 2} more)`) : "";
  return tt("deepStage.remaining", { items: formatted.join(isEn ? ", " : "、") + suffix });
}

export function projectDeepStageTimelinePresentation(
  snapshot: LiveStageProgressSnapshot,
): DeepStageTimelinePresentation {
  const live = snapshot.hasOwner === true && !!snapshot.heartbeatAtIso &&
    Math.abs(Date.now() - Date.parse(snapshot.heartbeatAtIso)) <= CREATION_LEASE_MS &&
    !snapshot.terminal && !snapshot.paused && !!snapshot.activeStage &&
    snapshot.stageReceipts.some(r => r.stage === snapshot.activeStage && r.status === "running");
  const receiptByStage = new Map(snapshot.stageReceipts.map((entry) => [entry.stage, entry]));
  const totalStages = snapshot.depthMode === "fast-prototype" ? 1 : DEEP_STAGE_ORDER.length;
  const stageList =
    snapshot.depthMode === "fast-prototype"
      ? (["bootstrap-playable"] as const)
      : DEEP_STAGE_ORDER;

  const runningAssetLabels = snapshot.activeAssetJobs
    .filter((job) => job.status === "running" || job.status === "queued")
    .map((job) => formatActiveAssetJobLabel(job));

  const stages: DeepStageStepPresentation[] = stageList.map((stage) => {
    const receipt = receiptByStage.get(stage);
    const honestCompleted = Boolean(
      receipt &&
        receipt.status === "completed" &&
        ((typeof receipt.actualModelId === "string" && receipt.actualModelId.trim().length > 0) ||
          receipt.wallTimeMs > 0),
    );
    const status = receipt
      ? (receipt.status === "running" && !live) || (receipt.status === "completed" && !honestCompleted)
        ? "pending"
        : receipt.status
      : (snapshot.paused || live) && snapshot.activeStage === stage
        ? snapshot.paused
          ? "paused"
          : "running"
        : "pending";
    return {
      stage,
      status,
      label: formatDeepStageStepLabel(stage, status, {
        activeAssetLabels: runningAssetLabels,
      }),
      completed: honestCompleted,
    };
  });

  const completedCount = stages.filter((step) => step.completed).length;
  const allDone = completedCount >= totalStages && !snapshot.paused;
  const isRefinableMode =
    snapshot.depthMode === "auto-refine" || snapshot.depthMode === "deep-aaa";

  let headline: string;
  if (snapshot.paused) {
    headline = tr("已暂停 · 可继续", "Paused · Resumable");
  } else if (snapshot.terminal && snapshot.deliverableRevision && snapshot.deliverableRevision === snapshot.bestRevision) {
    headline = tr(`v${snapshot.deliverableRevision} 可交付`, `v${snapshot.deliverableRevision} ready for delivery`);
  } else if (!live && !allDone) {
    const review = receiptByStage.get("visual-critic");
    const last = receiptByStage.get("targeted-refinement") ?? review ?? receiptByStage.get("bootstrap-playable");
    if (snapshot.stageReceipts.some(r => r.status === "cancelled")) {
      headline = tr("已停止", "Stopped");
    } else {
      const failure = refinementFailureLabel(last?.outcome ?? "");
      if (failure) headline = failure;
      else switch (last?.outcome) {
        case "budget_exhausted":
          headline = tt("deepStage.limitReached");
          break;
        case "refinement_author_failed":
          headline = tr("精修生成失败 · 保留可玩版", "Refinement generation failed · Playable version kept");
          break;
        case "refinement_verification_failed":
          headline = tr("精修版验证失败 · 保留可玩版", "Refinement verification failed · Playable version kept");
          break;
        case "refinement_regressed":
        case "rejected_regression":
          headline = (snapshot.bestRevision ?? 0) > 1
            ? tr("精修效果未达标 · 保留上一版", "Refinement fell short · Previous version kept")
            : tt("deepStage.firstPlayable");
          break;
        case "critic_unavailable":
          headline = tr("画面评审不可用 · 保留可玩版", "Visual review unavailable · Playable version kept");
          break;
        case "visual_passed":
          headline = tr("画面评审已通过", "Visual review passed");
          break;
        case "needs_targeted_refinement":
          headline = snapshot.bestRevision === 1 ? tt("deepStage.firstPlayable")
            : tr("保留可玩版 · 画面仍需精修", "Playable version kept · Visual polish needed");
          break;
        default:
          headline = snapshot.bestRevision || stages[0]?.completed
            ? tr("草稿可玩 · 等待评审", "Playable draft · Awaiting review")
            : tr("创作已停止", "Creation stopped");
      }
    }
  } else if (allDone) {
    headline =
      snapshot.depthMode === "fast-prototype"
        ? tr("草稿可玩 · 可继续精雕", "Playable draft · Ready to refine")
        : tr("精雕完成", "Refinement complete");
  } else {
    const activeStep =
      stages.find((s) => s.stage === snapshot.activeStage) ??
      stages.find((s) => s.status === "running") ??
      stages.find((s) => !s.completed);
    headline = activeStep
      ? activeStep.label
      : tr("草稿可玩", "Playable draft");
  }

  if (live && snapshot.waitingFor === "assets" && runningAssetLabels.length) {
    headline = runningAssetLabels.slice(0, 2).join(" · ");
  } else if (live && snapshot.waitingFor && !runningAssetLabels.length) {
    const labels = {
      entry: tr("正在制作可玩草稿", "Building the playable draft"),
      verification: tr("正在验证操作与性能", "Checking controls and performance"),
      assets: tr("正在制作素材", "Preparing assets"),
      frames: tr("正在核验实机画面", "Checking captured frames"),
      review: tr("正在复核实机画面", "Reviewing gameplay frames"),
      refinement: tr("正在精修画面", "Refining the visuals"),
      commit: tr("正在保存验证通过的版本", "Saving the verified version"),
    };
    headline = labels[snapshot.waitingFor];
  }
  const elapsedText = formatDeepStageElapsed(snapshot.elapsedMs);
  const progressParts = [`${completedCount}/${totalStages}`, elapsedText];
  if (snapshot.estimatedCostUsd > 0) {
    progressParts.push(`$${snapshot.estimatedCostUsd.toFixed(2)}`);
  }

  const showControlBar = isRefinableMode && !allDone && !snapshot.terminal &&
    (live || (snapshot.paused && snapshot.resumable));
  return {
    depthMode: snapshot.depthMode,
    depthModeLabel: formatDeepCreationModeLabel(snapshot.depthMode),
    headline,
    progressText: progressParts.join(" · "),
    elapsedText,
    completedCount,
    totalStages,
    showControlBar,
    showPauseResume: showControlBar && snapshot.resumable,
    isPaused: snapshot.paused,
    showStopRefining: showControlBar && live,
    pauseResumeLabel: snapshot.paused ? tr("继续", "Resume") : tr("暂停", "Pause"),
    stopRefiningLabel: tr("停止精修（保留当前可玩版）", "Stop refining (keep playable)"),
    unmetHint: formatDeepStageUnmetHint(snapshot.unmetRequirements, snapshot.bestRevision),
    stages,
  };
}

export interface HandleLiveGrowthEventResult {
  handled: boolean;
  deferredPending?: boolean;
  autoMountCandidate?: {
    candidateId: string;
    artifactDigestHex?: string;
    muted: boolean;
    needsThumbnailCapture: boolean;
    turnToken?: string;
  };
}

export function formatMilestoneStepCode(entry: Pick<GrowthMilestoneEntry, "source" | "order" | "revision">): string {
  if (entry.source === "revision") {
    return `v${entry.revision ?? entry.order}`;
  }
  return String(Math.max(1, entry.order)).padStart(2, "0");
}

export function formatModel3dMetrics(summary: LiveGrowthModel3dSummary): string {
  const triLabel =
    summary.triangles >= 1000
      ? tr(`${(summary.triangles / 1000).toFixed(summary.triangles >= 10_000 ? 1 : 1)}k 面`, `${(summary.triangles / 1000).toFixed(1)}k tris`)
      : tr(`${summary.triangles} 面`, `${summary.triangles} tris`);
  const parts = [triLabel, tr(`${summary.meshes} 网格`, `${summary.meshes} meshes`)];
  if (summary.animations > 0) {
    parts.push(tr(`${summary.animations} 动画`, `${summary.animations} anims`));
  }
  if (summary.bytes > 0) {
    parts.push(formatBytes(summary.bytes));
  }
  return parts.join(" · ");
}

export function formatAudioDurationLabel(durationSec: number | undefined): string | null {
  if (durationSec === undefined || !Number.isFinite(durationSec) || durationSec <= 0) return null;
  if (durationSec < 60) {
    return `${durationSec.toFixed(durationSec < 10 ? 1 : 0)}s`;
  }
  const mins = Math.floor(durationSec / 60);
  const secs = Math.floor(durationSec % 60);
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

const LIVE_BADGE_EMOJI_RE = /[\u{2728}\u{1F31F}\u{26A1}\u{1F389}\u{1F680}\u{1F525}\u{1F4AB}\u{2B50}\u{FE0F}]+/gu;

export function formatLivePreviewBadgeLabel(
  rawLabel: string | null | undefined,
  opts?: { verified?: boolean; stageKind?: LiveGrowthStageKind | null },
): string {
  const cleaned = (rawLabel ?? "")
    .replace(LIVE_BADGE_EMOJI_RE, "")
    .replace(/\s+/g, " ")
    .trim();

  if (opts?.verified || /实机试玩通过|playtest\s+passed/i.test(cleaned)) {
    return tr("实机试玩通过 · 可试玩", "Playtest passed · Playable");
  }
  if (/3d\s*模型|3d\s*model/i.test(cleaned) || opts?.stageKind === "model3d") {
    return tr("新 3D 模型已就绪 · 查看", "New 3D model ready · View");
  }
  if (/贴图|texture/i.test(cleaned)) {
    return tr("新贴图已就绪 · 查看", "New textures ready · View");
  }
  if (/特效|vfx|effect/i.test(cleaned)) {
    return tr("新特效已就绪 · 查看", "New effects ready · View");
  }
  if (/音频|audio/i.test(cleaned)) {
    return tr("新音频已就绪 · 试听", "New audio ready · Listen");
  }
  if (/核心玩法|core\s*gameplay/i.test(cleaned)) {
    return tr("核心玩法已就绪 · 查看", "Core gameplay ready · View");
  }
  if (/亮屏骨架|initial\s*scene/i.test(cleaned)) {
    return tr("新预览已就绪 · 查看", "New preview ready · View");
  }
  if (/游戏已启动|增量更新|新画面可查看|新预览已就绪|new\s*preview/i.test(cleaned) || !cleaned) {
    return tr("新预览已就绪 · 查看", "New preview ready · View");
  }
  if (getActiveWorkbenchLocale() === "en-US" && DEEP_STAGE_CJK_RE.test(cleaned)) {
    return "New preview ready · View";
  }
  return cleaned;
}

export function sanitizeMilestoneLabel(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replace(/\s+/g, " ").trim();
  if (!cleaned) return fallback;
  const chars = [...cleaned];
  return chars.length > 26 ? `${chars.slice(0, 25).join("")}…` : cleaned;
}

export class LiveGrowthStateStore {
  private projectSessionId: string | null = null;
  private activeTurnToken: string | null = null;
  private turnActive = false;
  private probeState: LivePreviewProbeState = "idle";
  private statusMessage: string | null = null;
  private keepingLastGood = false;
  private latestBadgeLabel: string | null = null;
  private latestStageKind: LiveGrowthStageKind | null = null;
  private latestCandidateId: string | null = null;
  private latestBuildDurationMs: number | null = null;
  private activeLiveCandidateId: string | null = null;
  private pendingCandidate: PendingLiveCandidate | null = null;
  private autoMuted = true;
  private muteAwaitingGesture = false;
  private userExplicitlySetMute = false;
  private bubbles: LiveGrowthBubbleItem[] = [];
  private bubblesCollapsed = false;
  private playingBubbleId: string | null = null;
  private loadingAudioBubbleId: string | null = null;
  private inTurnMilestones: GrowthMilestoneEntry[] = [];
  private selectedMilestoneId: string | null = null;
  private timelineExpandedOverride: boolean | null = null;
  private deepStageProgress: LiveStageProgressSnapshot | null = null;
  private readonly revisionThumbnails = new Map<number, { artifactDigestHex: string; dataUrl: string }>();
  private readonly capturedCandidateThumbnails = new Map<string, { artifactDigestHex: string; dataUrl: string }>();
  private readonly seenCandidateIds = new Set<string>();
  private readonly seenArtifactDigests = new Set<string>();
  private readonly verifiedCandidateIds = new Set<string>();
  private lastSnapshotSignature = "";

  getSnapshot(): LiveGrowthStateSnapshot {
    return {
      projectSessionId: this.projectSessionId,
      activeTurnToken: this.activeTurnToken,
      turnActive: this.turnActive,
      probeState: this.probeState,
      statusMessage: this.statusMessage,
      keepingLastGood: this.keepingLastGood,
      latestBadgeLabel: this.latestBadgeLabel,
      latestStageKind: this.latestStageKind,
      latestCandidateId: this.latestCandidateId,
      latestBuildDurationMs: this.latestBuildDurationMs,
      activeLiveCandidateId: this.activeLiveCandidateId,
      pendingCandidate: this.pendingCandidate,
      autoMuted: this.autoMuted,
      muteAwaitingGesture: this.muteAwaitingGesture,
      userExplicitlySetMute: this.userExplicitlySetMute,
      bubbles: this.bubbles,
      bubblesCollapsed: this.bubblesCollapsed,
      playingBubbleId: this.playingBubbleId,
      loadingAudioBubbleId: this.loadingAudioBubbleId,
      inTurnMilestones: this.inTurnMilestones,
      selectedMilestoneId: this.selectedMilestoneId,
      timelineExpandedOverride: this.timelineExpandedOverride,
      deepStageProgress: this.deepStageProgress,
    };
  }

  setDeepStageProgress(raw: LiveStageProgressSnapshot | null): boolean {
    if (raw === null) {
      if (this.deepStageProgress === null) return false;
      this.deepStageProgress = null;
      return true;
    }
    const parsed = LiveStageProgressSnapshotSchema.safeParse(raw);
    if (!parsed.success) return false;
    this.deepStageProgress = parsed.data;
    return true;
  }

  getDeepStageProgress(): LiveStageProgressSnapshot | null {
    return this.deepStageProgress;
  }

  setDeepStagePaused(paused: boolean): boolean {
    if (!this.deepStageProgress?.resumable) return false;
    const next = Boolean(paused);
    if (this.deepStageProgress.paused === next) return false;
    this.deepStageProgress = {
      ...this.deepStageProgress,
      paused: next,
      resumable: next ? true : this.deepStageProgress.resumable,
    };
    return true;
  }

  beginTurn(turnToken: string, projectSessionId: string): void {
    if (this.projectSessionId !== projectSessionId) {
      this.resetForProjectSwitch(projectSessionId);
    }
    this.projectSessionId = projectSessionId;
    this.activeTurnToken = turnToken;
    this.turnActive = true;
    this.probeState = "idle";
    this.statusMessage = null;
    this.keepingLastGood = false;
    this.latestBadgeLabel = null;
    this.latestStageKind = null;
    this.latestCandidateId = null;
    this.latestBuildDurationMs = null;
    this.activeLiveCandidateId = null;
    this.pendingCandidate = null;
    this.autoMuted = true;
    this.muteAwaitingGesture = false;
    this.userExplicitlySetMute = false;
    this.bubbles = [];
    this.bubblesCollapsed = true;
    this.playingBubbleId = null;
    this.loadingAudioBubbleId = null;
    this.inTurnMilestones = [];
    this.deepStageProgress = null;
    this.seenCandidateIds.clear();
    this.capturedCandidateThumbnails.clear();
    this.seenArtifactDigests.clear();
    this.verifiedCandidateIds.clear();
  }

  handleEvent(
    event: LiveGrowthEvent,
    meta: { projectSessionId: string | null; turnToken?: string; deferAutoSwap?: boolean; alreadyMounted?: boolean },
  ): HandleLiveGrowthEventResult {
    if (meta.projectSessionId && this.projectSessionId && meta.projectSessionId !== this.projectSessionId) {
      return { handled: false };
    }
    if (!this.projectSessionId && meta.projectSessionId) {
      this.projectSessionId = meta.projectSessionId;
    }
    if (meta.turnToken && this.activeTurnToken && meta.turnToken !== this.activeTurnToken) {
      return { handled: false };
    }
    if (!this.activeTurnToken && meta.turnToken) {
      this.activeTurnToken = meta.turnToken;
    }

    if (event.type === "live_preview_building") {
      this.turnActive = true;
      this.probeState = event.probeState;
      this.statusMessage = event.message;
      this.keepingLastGood = event.keepingLastGood;
      return { handled: true };
    }

    if (event.type === "live_preview_updated") {
      this.turnActive = true;
      this.probeState = "live_ready";
      this.statusMessage = null;
      this.keepingLastGood = true;
      if (!this.userExplicitlySetMute) {
        this.autoMuted = event.muteByDefault;
      }

      const alreadySeen = this.hasSeenCandidate(event.candidateId, event.artifactDigestHex);
      this.seenCandidateIds.add(event.candidateId);
      this.seenArtifactDigests.add(event.artifactDigestHex);

      const id = `cand:${event.candidateId}`;
      const existingIdx = this.inTurnMilestones.findIndex((m) => m.id === id);
      const existing = existingIdx >= 0 ? this.inTurnMilestones[existingIdx] : undefined;
      const verified = this.verifiedCandidateIds.has(event.candidateId);
      const badgeLabel = formatLivePreviewBadgeLabel(event.badgeLabel, {
        verified,
        stageKind: verified ? "polish" : event.stageKind,
      });
      const stageKind = verified ? "polish" : event.stageKind;
      const safeThumb = isSafeImageDataUrl(event.thumbnailDataUrl)
        ? event.thumbnailDataUrl.trim()
        : existing && event.artifactDigestHex && existing.artifactDigestHex === event.artifactDigestHex
          ? existing.thumbnailDataUrl
          : undefined;
      const effectiveTurnToken = meta.turnToken ?? this.activeTurnToken ?? undefined;

      const entry: GrowthMilestoneEntry = {
        id,
        source: "live_candidate",
        order: event.milestoneIndex,
        stageKind,
        label: sanitizeMilestoneLabel(event.milestoneLabel, `节点 ${event.milestoneIndex}`),
        detail: badgeLabel,
        candidateId: event.candidateId,
        ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
        artifactDigestHex: event.artifactDigestHex,
        ...(safeThumb ? { thumbnailDataUrl: safeThumb } : {}),
        createdAt: event.timestamp,
        canRollback: false,
      };

      if (existingIdx >= 0) {
        this.inTurnMilestones = [
          ...this.inTurnMilestones.slice(0, existingIdx),
          entry,
          ...this.inTurnMilestones.slice(existingIdx + 1),
        ];
      } else {
        const next = [...this.inTurnMilestones, entry].sort((a, b) => a.order - b.order);
        this.inTurnMilestones =
          next.length > MAX_IN_TURN_MILESTONES ? next.slice(next.length - MAX_IN_TURN_MILESTONES) : next;
      }

      if (!alreadySeen || this.latestCandidateId === event.candidateId) {
        this.latestBadgeLabel = badgeLabel;
        this.latestStageKind = stageKind;
        this.latestCandidateId = event.candidateId;
        this.latestBuildDurationMs = event.buildDurationMs;
      }
      if (alreadySeen || meta.alreadyMounted) {
        return { handled: true };
      }

      if (meta.deferAutoSwap) {
        this.pendingCandidate = {
          candidateId: event.candidateId,
          artifactDigestHex: event.artifactDigestHex,
          badgeLabel,
          milestoneLabel: entry.label,
          milestoneIndex: event.milestoneIndex,
          needsThumbnailCapture: !safeThumb,
          ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
        };
        return { handled: true, deferredPending: true };
      }

      this.pendingCandidate = null;
      this.selectedMilestoneId = id;
      return {
        handled: true,
        autoMountCandidate: {
          candidateId: event.candidateId,
          artifactDigestHex: event.artifactDigestHex,
          muted: this.autoMuted,
          needsThumbnailCapture: !safeThumb,
          ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
        },
      };
    }

    if (event.type === "live_growth_bubble") {
      const turnToken = meta.turnToken ?? this.activeTurnToken ?? undefined;
      const existingIdx = this.bubbles.findIndex((item) => item.payload.bubbleId === event.bubble.bubbleId);
      const existingAudio = existingIdx >= 0 ? this.bubbles[existingIdx]?.resolvedAudioDataUrl : undefined;
      const nextItem: LiveGrowthBubbleItem = {
        payload: event.bubble,
        ...(turnToken ? { turnToken } : {}),
        ...(existingAudio ? { resolvedAudioDataUrl: existingAudio } : {}),
      };
      if (existingIdx >= 0) {
        this.bubbles = [
          ...this.bubbles.slice(0, existingIdx),
          nextItem,
          ...this.bubbles.slice(existingIdx + 1),
        ];
      } else {
        const next = [...this.bubbles, nextItem];
        this.bubbles = next.length > MAX_VISIBLE_BUBBLES ? next.slice(next.length - MAX_VISIBLE_BUBBLES) : next;
      }
      return { handled: true };
    }

    return { handled: false };
  }

  setCandidateMounted(candidateId: string): void {
    this.activeLiveCandidateId = candidateId;
    if (this.pendingCandidate?.candidateId === candidateId) {
      this.pendingCandidate = null;
    }
    this.selectedMilestoneId = `cand:${candidateId}`;
  }

  consumePendingCandidate(): PendingLiveCandidate | null {
    const pending = this.pendingCandidate;
    this.pendingCandidate = null;
    return pending;
  }

  offerPendingCandidate(candidate: PendingLiveCandidate): void {
    if (this.turnActive && this.activeTurnToken === candidate.turnToken && this.latestCandidateId === candidate.candidateId) {
      this.pendingCandidate ??= candidate;
    }
  }

  evictCandidate(candidateId: string): void {
    this.inTurnMilestones = this.inTurnMilestones.filter((entry) => entry.candidateId !== candidateId);
    this.capturedCandidateThumbnails.delete(candidateId);
    if (this.pendingCandidate?.candidateId === candidateId) this.pendingCandidate = null;
    if (this.latestCandidateId === candidateId) this.latestCandidateId = null;
  }

  hasSeenCandidate(candidateId: string, artifactDigestHex?: string): boolean {
    if (this.seenCandidateIds.has(candidateId) || this.hasMilestoneCandidate(candidateId)) {
      return true;
    }
    if (artifactDigestHex && this.seenArtifactDigests.has(artifactDigestHex)) {
      return true;
    }
    if (artifactDigestHex && this.inTurnMilestones.some((item) => item.artifactDigestHex === artifactDigestHex)) {
      return true;
    }
    return false;
  }

  handleCandidatePreviewReady(params: {
    candidateId: string;
    artifactDigestHex?: string;
    turnToken?: string;
    deferAutoSwap?: boolean;
    verified?: boolean;
    alreadyMounted?: boolean;
  }): HandleLiveGrowthEventResult {
    const { candidateId, artifactDigestHex, turnToken, deferAutoSwap } = params;
    if (turnToken && this.activeTurnToken && turnToken !== this.activeTurnToken) {
      return { handled: false };
    }
    if (!this.activeTurnToken && turnToken) {
      this.activeTurnToken = turnToken;
    }

    const alreadySeen = this.hasSeenCandidate(candidateId, artifactDigestHex);
    this.seenCandidateIds.add(candidateId);
    if (artifactDigestHex) this.seenArtifactDigests.add(artifactDigestHex);

    const verified = params.verified === true;
    const verifiedLabel = formatLivePreviewBadgeLabel(undefined, { verified });
    const stageKind = verified ? "polish" : "update";
    if (verified) this.verifiedCandidateIds.add(candidateId);
    this.turnActive = true;
    this.probeState = "live_ready";
    this.statusMessage = null;
    this.keepingLastGood = true;
    if (!alreadySeen || this.latestCandidateId === candidateId ||
        (Boolean(artifactDigestHex) &&
          this.inTurnMilestones.some((m) => m.candidateId === this.latestCandidateId && m.artifactDigestHex === artifactDigestHex))) {
      if (!alreadySeen || verified) {
        this.latestBadgeLabel = verifiedLabel;
        this.latestStageKind = stageKind;
      }
    }

    if (alreadySeen) {
      // Upgrade honesty badge for already-seen candidate without double-mounting!
      const matchIdx = this.inTurnMilestones.findIndex(
        (m) => m.candidateId === candidateId || (artifactDigestHex && m.artifactDigestHex === artifactDigestHex),
      );
      if (matchIdx >= 0 && verified) {
        const current = this.inTurnMilestones[matchIdx]!;
        if (current.candidateId) this.verifiedCandidateIds.add(current.candidateId);
        this.inTurnMilestones = [
          ...this.inTurnMilestones.slice(0, matchIdx),
          { ...current, stageKind: "polish", detail: verifiedLabel },
          ...this.inTurnMilestones.slice(matchIdx + 1),
        ];
      }
      if (verified &&
        this.pendingCandidate &&
        (this.pendingCandidate.candidateId === candidateId ||
          (artifactDigestHex && this.pendingCandidate.artifactDigestHex === artifactDigestHex))
      ) {
        this.pendingCandidate = { ...this.pendingCandidate, badgeLabel: verifiedLabel };
      }
      return { handled: true };
    }

    this.latestCandidateId = candidateId;
    const nextOrder =
      this.inTurnMilestones.reduce((max, item) => Math.max(max, item.order), 0) + 1;
    const effectiveTurnToken = turnToken ?? this.activeTurnToken ?? undefined;
    const entry: GrowthMilestoneEntry = {
      id: `cand:${candidateId}`,
      source: "live_candidate",
      order: nextOrder,
      stageKind,
      label: verified ? tr("实机试玩", "Playtest") : tr("预览就绪", "Preview ready"),
      detail: verifiedLabel,
      candidateId,
      ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
      artifactDigestHex: artifactDigestHex ?? "",
      createdAt: new Date().toISOString(),
      canRollback: false,
    };
    const nextList = [...this.inTurnMilestones, entry];
    this.inTurnMilestones =
      nextList.length > MAX_IN_TURN_MILESTONES
        ? nextList.slice(nextList.length - MAX_IN_TURN_MILESTONES)
        : nextList;

    if (params.alreadyMounted) return { handled: true };
    if (deferAutoSwap) {
      this.pendingCandidate = {
        candidateId,
        ...(artifactDigestHex ? { artifactDigestHex } : {}),
        badgeLabel: verifiedLabel,
        milestoneLabel: entry.label,
        milestoneIndex: nextOrder,
        needsThumbnailCapture: true,
        ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
      };
      return { handled: true, deferredPending: true };
    }

    this.pendingCandidate = null;
    this.selectedMilestoneId = entry.id;
    return {
      handled: true,
      autoMountCandidate: {
        candidateId,
        ...(artifactDigestHex ? { artifactDigestHex } : {}),
        muted: this.autoMuted,
        needsThumbnailCapture: true,
        ...(effectiveTurnToken ? { turnToken: effectiveTurnToken } : {}),
      },
    };
  }

  setMuteAwaitingGesture(awaiting: boolean): boolean {
    const next = Boolean(awaiting);
    if (this.muteAwaitingGesture === next) return false;
    this.muteAwaitingGesture = next;
    return true;
  }

  setCandidateThumbnail(candidateId: string, thumbnailDataUrl: string): boolean {
    if (!isSafeImageDataUrl(thumbnailDataUrl) || thumbnailDataUrl.length > 320_000) return false;
    const id = `cand:${candidateId}`;
    const idx = this.inTurnMilestones.findIndex((item) => item.id === id);
    if (idx < 0) return false;
    const current = this.inTurnMilestones[idx]!;
    this.capturedCandidateThumbnails.set(candidateId, { artifactDigestHex: current.artifactDigestHex, dataUrl: thumbnailDataUrl });
    if (current.thumbnailDataUrl === thumbnailDataUrl) return false;
    this.inTurnMilestones = [
      ...this.inTurnMilestones.slice(0, idx),
      { ...current, thumbnailDataUrl },
      ...this.inTurnMilestones.slice(idx + 1),
    ];
    return true;
  }

  getCommittedThumbnail(revision: number, artifactDigestHex: string | undefined): string | undefined {
    if (!artifactDigestHex) return undefined;
    const thumbnail = this.revisionThumbnails.get(revision);
    return thumbnail && thumbnail.artifactDigestHex === artifactDigestHex ? thumbnail.dataUrl : undefined;
  }

  hasMilestoneCandidate(candidateId: string): boolean {
    return this.inTurnMilestones.some((item) => item.candidateId === candidateId);
  }

  isAutoMuted(): boolean {
    return this.autoMuted;
  }

  setAutoMuted(muted: boolean, userExplicit = true): boolean {
    this.autoMuted = Boolean(muted);
    if (this.autoMuted) {
      this.muteAwaitingGesture = false;
    }
    if (userExplicit) {
      this.userExplicitlySetMute = true;
    }
    return this.autoMuted;
  }

  toggleAutoMuted(): boolean {
    return this.setAutoMuted(!this.autoMuted, true);
  }

  dismissBubble(bubbleId: string): boolean {
    const before = this.bubbles.length;
    this.bubbles = this.bubbles.filter((item) => item.payload.bubbleId !== bubbleId);
    if (this.playingBubbleId === bubbleId) this.playingBubbleId = null;
    if (this.loadingAudioBubbleId === bubbleId) this.loadingAudioBubbleId = null;
    return this.bubbles.length !== before;
  }

  dismissAllBubbles(): void {
    this.bubbles = [];
    this.playingBubbleId = null;
    this.loadingAudioBubbleId = null;
  }

  toggleBubblesCollapsed(): boolean {
    this.bubblesCollapsed = !this.bubblesCollapsed;
    return this.bubblesCollapsed;
  }

  setPlayingAudio(bubbleId: string | null): void {
    this.playingBubbleId = bubbleId;
    if (bubbleId !== null && this.loadingAudioBubbleId === bubbleId) {
      this.loadingAudioBubbleId = null;
    }
  }

  setLoadingAudio(bubbleId: string | null): void {
    this.loadingAudioBubbleId = bubbleId;
  }

  cacheBubbleAudioDataUrl(bubbleId: string, dataUrl: string): boolean {
    if (!isSafeAudioDataUrl(dataUrl)) return false;
    const idx = this.bubbles.findIndex((item) => item.payload.bubbleId === bubbleId);
    if (idx < 0) return false;
    this.bubbles = [
      ...this.bubbles.slice(0, idx),
      { ...this.bubbles[idx]!, resolvedAudioDataUrl: dataUrl },
      ...this.bubbles.slice(idx + 1),
    ];
    return true;
  }

  toggleTimelineExpanded(): boolean {
    const next = !this.isTimelineExpanded();
    this.timelineExpandedOverride = next;
    return next;
  }

  setTimelineExpanded(expanded: boolean | null): void {
    this.timelineExpandedOverride = expanded;
  }

  shouldShowTimeline(): boolean {
    return (this.turnActive && this.inTurnMilestones.length > 0) || this.deepStageProgress !== null;
  }

  isTimelineExpanded(): boolean {
    if (this.timelineExpandedOverride !== null) {
      return this.timelineExpandedOverride;
    }
    return false;
  }

  syncCommittedRevisions(
    snapshot: StudioProjectSnapshot | null,
    mountedPreview: PreviewSessionInfo | null = null,
  ): boolean {
    if (!snapshot) {
      const hadState = Boolean(this.projectSessionId || this.inTurnMilestones.length);
      this.resetForProjectSwitch(null);
      return hadState;
    }

    if (this.projectSessionId !== snapshot.projectSessionId) {
      this.resetForProjectSwitch(snapshot.projectSessionId);
    }

    const activePreviewForSession =
      mountedPreview && mountedPreview.projectSessionId === snapshot.projectSessionId ? mountedPreview : null;
    const nextSelectedId =
      activePreviewForSession?.isDraft && activePreviewForSession.candidateId
        ? `cand:${activePreviewForSession.candidateId}`
        : typeof activePreviewForSession?.revision === "number"
          ? `rev:${activePreviewForSession.revision}`
          : snapshot.pointers.previewRev !== null
            ? `rev:${snapshot.pointers.previewRev}`
            : null;
    const nextActiveLiveCandidate =
      activePreviewForSession?.isDraft && activePreviewForSession.candidateId
        ? activePreviewForSession.candidateId
        : null;

    const sig = [
      snapshot.projectSessionId,
      snapshot.pointers.previewRev ?? "null",
      snapshot.pointers.casVersion,
      nextSelectedId ?? "none",
      nextActiveLiveCandidate ?? "none",
    ].join("::");

    if (sig === this.lastSnapshotSignature) {
      return false;
    }
    this.lastSnapshotSignature = sig;
    this.selectedMilestoneId = nextSelectedId;
    this.activeLiveCandidateId = nextActiveLiveCandidate;

    return true;
  }

  finishTurn(
    outcome: "committed" | "cancelled" | "failed",
    snapshot: StudioProjectSnapshot | null,
    mountedPreview: PreviewSessionInfo | null = null,
  ): void {
    // Only carry an in-turn live thumbnail forward to the newly committed revision when its
    // artifactDigestHex matches the committed revision's exact artifactDigestHex.
    if (outcome === "committed" && snapshot?.projectSessionId === this.projectSessionId && snapshot.pointers.previewRev !== null) {
      const committedRev = snapshot.revisions.find((r) => r.revision === snapshot.pointers.previewRev);
      if (committedRev?.artifactDigestHex && !this.revisionThumbnails.has(committedRev.revision)) {
        const matchingThumb = [...this.capturedCandidateThumbnails.values()]
          .reverse()
          .find((item) => item.artifactDigestHex === committedRev.artifactDigestHex)?.dataUrl;
        if (matchingThumb) {
          this.revisionThumbnails.set(committedRev.revision, { artifactDigestHex: committedRev.artifactDigestHex, dataUrl: matchingThumb });
          if (this.revisionThumbnails.size > MAX_IN_TURN_MILESTONES) {
            const oldest = this.revisionThumbnails.keys().next().value;
            if (oldest !== undefined) this.revisionThumbnails.delete(oldest);
          }
        }
      }
    }

    this.turnActive = false;
    this.activeTurnToken = null;
    this.probeState = "idle";
    this.statusMessage = null;
    this.keepingLastGood = false;
    this.latestBadgeLabel = null;
    this.latestStageKind = null;
    this.latestCandidateId = null;
    this.latestBuildDurationMs = null;
    this.activeLiveCandidateId = null;
    this.pendingCandidate = null;
    this.muteAwaitingGesture = false;
    this.bubbles = [];
    this.bubblesCollapsed = false;
    this.playingBubbleId = null;
    this.loadingAudioBubbleId = null;
    this.inTurnMilestones = [];
    if (!this.deepStageProgress?.paused) {
      this.deepStageProgress = null;
    }
    this.seenCandidateIds.clear();
    this.capturedCandidateThumbnails.clear();
    this.seenArtifactDigests.clear();
    this.verifiedCandidateIds.clear();
    this.lastSnapshotSignature = "";

    this.syncCommittedRevisions(snapshot, mountedPreview);
  }

  fenceTurn(): void {
    this.turnActive = false;
    this.pendingCandidate = null;
    this.dismissAllBubbles();
  }

  resetForProjectSwitch(nextProjectSessionId: string | null): void {
    if (this.projectSessionId !== nextProjectSessionId) {
      this.revisionThumbnails.clear();
      this.timelineExpandedOverride = null;
    }
    this.projectSessionId = nextProjectSessionId;
    this.activeTurnToken = null;
    this.turnActive = false;
    this.probeState = "idle";
    this.statusMessage = null;
    this.keepingLastGood = false;
    this.latestBadgeLabel = null;
    this.latestStageKind = null;
    this.latestCandidateId = null;
    this.latestBuildDurationMs = null;
    this.activeLiveCandidateId = null;
    this.pendingCandidate = null;
    this.autoMuted = true;
    this.muteAwaitingGesture = false;
    this.userExplicitlySetMute = false;
    this.bubbles = [];
    this.bubblesCollapsed = false;
    this.playingBubbleId = null;
    this.loadingAudioBubbleId = null;
    this.inTurnMilestones = [];
    this.selectedMilestoneId = null;
    this.deepStageProgress = null;
    this.seenCandidateIds.clear();
    this.capturedCandidateThumbnails.clear();
    this.seenArtifactDigests.clear();
    this.verifiedCandidateIds.clear();
    this.lastSnapshotSignature = "";
  }

  isLiveGrowthDraftActive(mountedPreview: PreviewSessionInfo | null): boolean {
    if (!this.turnActive || !mountedPreview?.isDraft || !mountedPreview.candidateId ||
        mountedPreview.turnToken !== this.activeTurnToken) return false;
    if (this.activeLiveCandidateId && mountedPreview.candidateId === this.activeLiveCandidateId) {
      return true;
    }
    if (this.turnActive && this.activeTurnToken && mountedPreview.turnToken === this.activeTurnToken) {
      return true;
    }
    return this.hasMilestoneCandidate(mountedPreview.candidateId);
  }
}
