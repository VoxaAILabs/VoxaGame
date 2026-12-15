import {
  isVoxaGenerationFeatureDisabled,
  type ArtDirectionPresetId,
  type AudioPresetId,
  type MediaOperationKind,
  type PixelArtCheckReport,
  type Prop3DPresetId,
} from "@pressmake/protocol";
import type { WorkbenchAppContext } from "../app-context.js";
import type {
  StudioProjectSnapshot,
  WorkbenchMediaJobReadyNotice,
  WorkspaceFileEntry,
  WorkspaceMediaAssetPreview,
} from "../types.js";
import type { ArtBibleDraft, AssetsWorkshopCategory } from "../workshop-helpers.js";
import { tr } from "../i18n/runtime-locale.js";

export interface SlotImageDraft {
  prompt: string;
  useReference: boolean;
  model: string;
  candidate?: { id: string; dataUrl: string; casVersion: number };
  error?: string;
  busyAction?: "preview" | "adopt";
}

export interface Studio3dActiveModel {
  key: string;
  title: string;
  relPath?: string;
  slotId?: string;
  glbDataUrl: string;
  bytes?: number;
  promptHint?: string;
  operationId?: string;
  metaFallback?: string;
  isUnsavedProcedural?: boolean;
}

export interface AudioStageProvenance {
  readonly capability?: "sfx" | "music" | "tts" | "procedural";
  readonly requestedProvider?: string;
  readonly actualProvider?: string;
  readonly actualProviderName?: string;
  readonly actualModel?: string;
  readonly actualSource?: "external" | "built-in";
  readonly state?: "verified" | "pending" | "unknown_outcome" | "failed" | "fallback_preview";
  readonly reasonCode?: string;
  readonly httpStatus?: number;
  readonly providerErrorCode?: string;
  readonly providerErrorCategory?: string;
  readonly badgeLabel?: string;
  readonly userNotice?: string;
  readonly originExternalProvider?: string;
  readonly originExternalProviderName?: string;
  readonly originExternalOperationId?: string;
  readonly playbackFallbackWarning?: string;
}

export interface AudioStageItem {
  key: string;
  title: string;
  operationId?: string;
  relPath?: string;
  dataUrl: string;
  meta: string;
  bytes?: number;
  durationSec?: number;
  sourceKind: "workspace" | "sfx" | "ai-audio" | "tts";
  provenance?: AudioStageProvenance;
}

export function acceptAudioJobReadyNotice(
  seen: Map<string, number>,
  notice: WorkbenchMediaJobReadyNotice,
): boolean {
  const key = JSON.stringify([notice.projectSessionId, notice.kind, notice.operationId]);
  const previousVersion = seen.get(key);
  if (previousVersion !== undefined && previousVersion >= notice.version) return false;
  seen.delete(key);
  seen.set(key, notice.version);
  if (seen.size > 64) seen.delete(seen.keys().next().value!);
  return true;
}

export type AssetsWorkshopContext = Pick<
  WorkbenchAppContext,
  "desktop" | "dom" | "preview" | "projects" | "revisions" | "settings" | "shell" | "stage" | "state" | "stream" | "tuning" | "turns" | "uiMode"
>;

export interface AssetsWorkshopLocalState {
  ttsPreviewCandidateId: string | null;
  slotImageDrafts: Map<string, SlotImageDraft>;
  openAssetGenSlotId: string | null;
  openWorkshopPath: string | null;
  sfxRequest: { projectSessionId: string; seq: number } | null;
  prop3dRequest: { projectSessionId: string; seq: number } | null;
  prop3dLastPreview: { title: string; meta: string; glbDataUrl: string; bytes?: number } | null;
  ai3dLastPreview: { title: string; meta: string; glbDataUrl: string; bytes: number; prompt: string; operationId: string; providerLabel?: string } | null;
  assetsCategory: AssetsWorkshopCategory;
  assetsCategoryProjectSessionId: string | null;
  studio3dMode: "ai" | "procedural";
  audioStudioMode: "sfx" | "ai-audio" | "tts";
  workspaceHasGlb: boolean | null;
  workspaceGlbFiles: WorkspaceFileEntry[];
  workspaceRawGlbFiles: WorkspaceFileEntry[];
  workspaceAudioFiles: WorkspaceFileEntry[];
  collectedMediaOperations: Set<string>;
  studio3dSelectedKey: string | null;
  studio3dActiveModel: Studio3dActiveModel | null;
  studio3dRawBackupsExpanded: boolean;
  studio3dLargeGuardFile: WorkspaceFileEntry | null;
  studio3dLoadSeq: number;
  audioStageSelectedKey: string | null;
  audioStageItem: AudioStageItem | null;
  audioStageLoadSeq: number;
  sfxLastPreview: AudioStageItem | null;
  aiAudioLastPreview: AudioStageItem | null;
  builtinAudioPreview?: { projectSessionId: string; item: AudioStageItem };
  ttsLastPreview: AudioStageItem | null;
  prop3dPathManuallyEdited: boolean;
  sfxPathManuallyEdited: boolean;
  ttsPathManuallyEdited: boolean;
  artBibleDraft: ArtBibleDraft | null;
  ttsBusy: boolean;
  ttsModelOverride: string;
  lastTtsVoiceModelKey: string;
  pixelArtCheckSeq: number;
  pixelArtCheckingPath: string | null;
  pixelArtCheckByPath: Map<string, PixelArtCheckReport & { path: string }>;
  lightboxMode: "static" | "anim" | "glb";
  sfxPreset: AudioPresetId;
  sfxRequestSeq: number;
  prop3dPreset: Prop3DPresetId;
  prop3dRequestSeq: number;
  artBiblePresetId: ArtDirectionPresetId;
  artBiblePaletteColors: string[];
  artBibleDrawerOpen: boolean;
  workspaceImages: WorkspaceFileEntry[];
  mediaPreviewCache: Map<string, WorkspaceMediaAssetPreview>;
  mediaLoadSeq: number;
  glbAnimPlaying: boolean;
  aiAudioBusy: boolean;
  ai3dBusy: boolean;
  ai3dCategory?: "prop" | "character" | "vehicle";
  mediaNotices: Map<MediaOperationKind, WorkbenchMediaJobReadyNotice>;
  requestSeq: {
    audio: number;
    model3d: number;
    blender: number;
  };
}

export function mediaCacheKey(snap: StudioProjectSnapshot, relPath: string): string {
  return JSON.stringify([snap.projectSessionId, snap.pointers.previewRev, snap.pointers.casVersion, relPath]);
}

export function isVisualSlotKind(kind: string): boolean {
  return kind === "sprite" || kind === "spritesheet" || kind === "background" || kind === "poster";
}

export function formatAudioDuration(sec?: number): string {
  if (sec === undefined || !Number.isFinite(sec) || sec <= 0) return "--";
  if (sec < 10) return `${sec.toFixed(2)}s`;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function normalizeHexInput(raw: string, fallback: string): string {
  const cleaned = raw.trim().toUpperCase();
  if (/^#[0-9A-F]{6}$/.test(cleaned)) return cleaned;
  if (/^[0-9A-F]{6}$/.test(cleaned)) return `#${cleaned}`;
  return fallback;
}

export function formatSlotImageErrorZh(rawMsg: string | undefined, errorCode?: string): string {
  const text = (rawMsg ?? "").trim();
  if (errorCode === "ASSET_ADOPTION_REJECTED" || /Decoded candidate aspect ratio/i.test(text)) {
    return tr(
      "采用失败：候选贴图的宽高比例与该槽位要求差异过大，请重新生成或调整尺寸后再采用。",
      "Adoption failed: the candidate image aspect ratio differs too much from this slot's requirement. Regenerate or resize it first.",
    );
  }
  if (errorCode === "MANUAL_EDIT_CONFLICT" || /MANUAL_EDIT_CONFLICT/i.test(text)) {
    return tr(
      "采用失败：检测到外部编辑修改了工作区文件，请先处理冲突后再采用贴图。",
      "Adoption failed: external edits modified workspace files. Resolve the conflict before adopting.",
    );
  }
  if (/贴图候选已过期|版本已变更|Stale revision/i.test(text)) {
    return tr(
      "该候选贴图已过期或项目已更新到新版本，请点击「重新生成」。",
      "This candidate image expired or the project moved to a newer version. Click Regenerate.",
    );
  }
  if (text) return tr(`操作未完成：${text}`, `Operation incomplete: ${text}`);
  return tr(
    "未能完成贴图操作，请确认当前版本后重试。",
    "Could not complete the image action. Verify the current version and try again.",
  );
}

export function formatAudioStageProvenanceBadge(item: AudioStageItem): string | null {
  const prov = item.provenance;
  if (prov?.badgeLabel?.trim()) return prov.badgeLabel.trim();
  if (prov?.actualSource === "built-in" || prov?.actualProvider === "pressmake-procedural") {
    if (prov.state === "fallback_preview" || prov.originExternalProviderName || prov.originExternalProvider) {
      const origin = prov.originExternalProviderName || prov.originExternalProvider || tr("外部音频", "External Audio");
      return tr(`内置试听 · 原 ${origin} 任务未完成`, `Built-in Preview · ${origin} job unfinished`);
    }
    return tr("内置音频", "Built-in Audio");
  }
  if (prov?.actualSource === "external" && (prov.actualProviderName || prov.actualProvider)) {
    const providerName = prov.actualProviderName || prov.actualProvider!;
    return prov.state === "verified" ? tr(`${providerName} · 已生成`, `${providerName} · Generated`) : providerName;
  }
  if (item.sourceKind === "sfx") return tr("内置音频", "Built-in Audio");
  return null;
}

function localizeModel3dStageBase(
  phase: string | undefined,
  rawStageMessage: string | undefined,
): string {
  const cleanedStage = rawStageMessage?.trim().replace(/\s*\(\d+%\)/g, "").replace(/[….]+\s*$/, "") ?? "";
  if (phase === "generating_reference" || /正在生成 3D 概念参考图|generating 3d concept reference/i.test(cleanedStage)) {
    return tr("正在生成 3D 概念参考图", "Generating 3D concept reference image");
  }
  if (/正在基于参考图调用 Voxa3D|generating 3d model.*reference/i.test(cleanedStage)) {
    return tr("正在基于参考图调用 Voxa3D 生成 3D 模型", "Generating 3D model with Voxa3D from reference image");
  }
  if (phase === "queued" || /排队|no_more_concurrent_tasks|queued/i.test(cleanedStage)) {
    return tr("排队等待空位，请稍候", "Queued for a slot, please wait");
  }
  if (phase === "remeshing" || /正在优化模型面数|remesh/i.test(cleanedStage)) {
    return tr("正在优化模型面数", "Optimizing mesh topology");
  }
  if (phase === "rigging" || /正在自动绑定骨骼|auto-?rig|rig_model/i.test(cleanedStage)) {
    return tr("正在自动绑定骨骼", "Auto-rigging skeleton");
  }
  if (phase === "animating" || /正在生成角色动作|animate_model/i.test(cleanedStage)) {
    return tr("正在生成角色动作", "Generating character animations");
  }
  if (phase === "exporting" || /正在导出|export/i.test(cleanedStage)) {
    return tr("正在导出模型", "Exporting model");
  }
  if (phase === "generating" || /正在建模与贴图|generating mesh/i.test(cleanedStage)) {
    return tr("正在建模与贴图", "Generating mesh & textures");
  }
  if (cleanedStage) return cleanedStage;
  return tr("正在生成中", "Generating");
}

export function mediaOperationStatus(result: {
  outcome: string;
  errorMessage?: string;
  userNotice?: string;
  progressPct?: number;
  elapsedMs?: number;
  phase?: "generating_reference" | "queued" | "generating" | "remeshing" | "rigging" | "animating" | "exporting" | string;
  stageMessage?: string;
}): string {
  if (typeof result.userNotice === "string" && result.userNotice.trim()) {
    return result.userNotice.trim();
  }
  if (isVoxaGenerationFeatureDisabled(result.errorMessage)) {
    return tr(
      "3D 模型生成服务暂时不可用，请稍后再试，无需重复提交。",
      "3D model generation service is temporarily unavailable. Please try again later without resubmitting.",
    );
  }
  if (
    typeof result.errorMessage === "string" &&
    /no_more_concurrent_tasks|active-task limit|排队等待空位/i.test(result.errorMessage)
  ) {
    return result.outcome === "pending"
      ? tr(
          "当前 3D 生成通道已满（最多同时处理 2 个任务），正在排队等待空位，请稍候，无需重复提交",
          "3D generation queue is full (max 2 concurrent jobs). Waiting in queue—no need to resubmit.",
        )
      : tr(
          "3D 生成通道仍然繁忙，本次任务已结束，请稍后重新生成",
          "3D generation queue is still busy. This task ended—please retry shortly.",
        );
  }
  if (result.outcome === "pending") {
    const stats: string[] = [];
    if (typeof result.progressPct === "number" && Number.isFinite(result.progressPct)) {
      stats.push(`${Math.round(result.progressPct)}%`);
    }
    if (typeof result.elapsedMs === "number" && Number.isFinite(result.elapsedMs) && result.elapsedMs >= 1000) {
      stats.push(tr(`已耗时 ${Math.round(result.elapsedMs / 1000)}s`, `${Math.round(result.elapsedMs / 1000)}s elapsed`));
    }
    const suffix = stats.length ? tr(`（${stats.join(" · ")}）`, ` (${stats.join(" · ")})`) : "";
    const stageBase = localizeModel3dStageBase(result.phase, result.stageMessage);
    const label = tr(
      `${stageBase}${suffix}，完成后会第一时间提醒你`,
      `${stageBase}${suffix} — we'll notify you as soon as it's ready`,
    );
    return result.errorMessage ? tr(`${label}：${result.errorMessage}`, `${label}: ${result.errorMessage}`) : label;
  }
  const label = result.outcome === "unknown_outcome"
    ? tr("生成状态待确认", "Generation status pending confirmation")
    : tr("生成未完成", "Generation incomplete");
  return result.errorMessage ? tr(`${label}：${result.errorMessage}`, `${label}: ${result.errorMessage}`) : label;
}
