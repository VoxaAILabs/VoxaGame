import {
  getModel3dUserPromptBudget,
  GLB_RUNTIME_PROFILES,
  MAX_REFERENCE_IMAGE_DATA_URL_CHARS,
  MAX_REFERENCE_IMAGE_RAW_BYTES,
  MAX_VOXA_PROMPT_CHARS,
  MAX_WORKBENCH_MODEL3D_PROMPT_CHARS,
  MODEL3D_HERO_POLYCOUNT,
  MODEL3D_STANDARD_POLYCOUNT,
  MediaOperationIdSchema,
  resolve3dAssetIntent,
  scrubCredentialPatterns,
  scrubMediaProviderText,
  type AudioPresetId,
  type GlbRuntimeProfile,
  type HumanoidPosePreset,
  type MediaCapabilitiesStatus,
  type MediaOperationKind,
  type Model3dAssetTier,
  type Model3dIntentManualOverride,
  type Resolved3dAssetIntent,
} from "@pressmake/protocol";
import type { Studio3dDockAction } from "./local-3d.js";
import { formatBytes, makeTurnToken } from "../state.js";
import type {
  StudioProjectSnapshot,
  WorkbenchAudioAssetOutcome,
  WorkbenchMediaJobReadyNotice,
  WorkshopAssetWriteRequest,
  WorkshopAssetWriteResult,
} from "../types.js";
import {
  extractMediaTaskProgressPct,
  mediaTaskQueueStorageKey,
  readMediaTaskQueue,
  removeMediaTask,
  upsertMediaTask,
  writeMediaTaskQueue,
  type PersistedMediaTask,
  type AudioGenerationSettings,
} from "../workshop-helpers.js";
import {
  filterVisibleMediaTasks,
  formatCompact3dProviderLabel,
  formatPlain3dTaskLabel,
  normalizeWorkshopRelPath,
  resolveDefaultTextured3dModel,
  resolveStudio3dOriginLabel,
} from "./studio3d-models.js";
import {
  acceptAudioJobReadyNotice,
  formatAudioDuration,
  mediaCacheKey,
  mediaOperationStatus,
  isVisualSlotKind,
  type AssetsWorkshopContext,
  type AssetsWorkshopLocalState,
  type AudioStageItem,
  type AudioStageProvenance,
  type Studio3dActiveModel,
} from "./types.js";
import { getActiveWorkbenchLocale, tr, tt } from "../i18n/runtime-locale.js";

export const OPEN_3D_AI_GENERATOR_EVENT = "pressmake:open-3d-ai-generator";
export const MAX_AI3D_REFERENCE_IMAGE_BYTES = MAX_REFERENCE_IMAGE_RAW_BYTES;
export const DEFAULT_AI3D_TARGET_POLYCOUNT = MODEL3D_STANDARD_POLYCOUNT;
export const HERO_AI3D_TARGET_POLYCOUNT = MODEL3D_HERO_POLYCOUNT;

export async function compressOversizedReferenceImageDataUrl(
  rawDataUrl: string,
  mime: "image/png" | "image/jpeg" | "image/webp",
  maxDataUrlLength = MAX_REFERENCE_IMAGE_DATA_URL_CHARS,
): Promise<string | null> {
  if (!RASTER_PREVIEW_URL_RE.test(rawDataUrl)) return null;
  if (rawDataUrl.length <= maxDataUrlLength) return rawDataUrl;
  if (typeof Image === "undefined" || typeof document === "undefined") return null;
  const img = await new Promise<HTMLImageElement | null>((resolve) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => resolve(null);
    el.src = rawDataUrl;
  });
  if (!img) return null;
  const w = img.naturalWidth || img.width;
  const h = img.naturalHeight || img.height;
  if (w <= 0 || h <= 0) return null;
  const longest = Math.max(w, h);
  for (const edge of [2048, 1600, 1280, 960, 720]) {
    const scale = longest > edge ? edge / longest : 1;
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const candidates: Array<readonly [string, number | undefined]> =
      mime === "image/png"
        ? [["image/png", undefined], ["image/webp", 0.9], ["image/jpeg", 0.88]]
        : [[mime, 0.88], [mime, 0.78], ["image/jpeg", 0.78]];
    for (const [targetMime, quality] of candidates) {
      try {
        const encoded =
          quality !== undefined ? canvas.toDataURL(targetMime, quality) : canvas.toDataURL(targetMime);
        if (RASTER_PREVIEW_URL_RE.test(encoded) && encoded.length <= maxDataUrlLength) {
          return encoded;
        }
      } catch {
        // Try next candidate
      }
    }
  }
  return null;
}

const PROCEDURAL_PROVIDER_ID = "pressmake-procedural";

const WORKSHOP_AUDIO_PROVIDER_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  elevenlabs: ["ElevenLabs", "ElevenLabs"],
  minimax: ["MiniMax 音频", "MiniMax Audio"],
  fal: ["fal.ai 音效与音乐", "fal.ai SFX & Music"],
  "pressmake-procedural": ["内置音频", "Built-in Audio"],
};

type ExtendedAudioOutcome = WorkbenchAudioAssetOutcome & {
  provenance?: AudioStageProvenance;
  userNotice?: string;
  reasonCode?: string;
  httpStatus?: number;
  providerErrorCode?: string;
  providerErrorCategory?: string;
  canOfferBuiltinPreview?: boolean;
};

export type WorkshopAudioFailureKind =
  | "plan_required"
  | "payment_402"
  | "credits_or_quota"
  | "model_unavailable"
  | "rate_limited"
  | "connection_or_unavailable";

export interface WorkshopAudioFailureMeta {
  readonly httpStatus?: number;
  readonly providerErrorCode?: string;
  readonly providerErrorCategory?: string;
  readonly reasonCode?: string;
  readonly errorMessage?: string;
  readonly userNotice?: string;
}

const CJK_CHAR_RE = /[\u4e00-\u9fff]/;

export function classifyWorkshopAudioFailure(input: WorkshopAudioFailureMeta): WorkshopAudioFailureKind {
  const code = input.providerErrorCode?.trim().toLowerCase();
  const category = input.providerErrorCategory?.trim().toLowerCase();
  const status = input.httpStatus;
  const text = `${input.userNotice ?? ""} ${input.errorMessage ?? ""}`.trim();

  if (
    code === "subscription_required" ||
    code === "feature_not_available" ||
    (status === 402 && category === "auth_or_plan")
  ) {
    return "plan_required";
  }
  if (code === "insufficient_credits" || code === "quota_exceeded" || category === "credits_or_quota") {
    return "credits_or_quota";
  }
  if (code === "model_access_denied" || category === "model_unavailable") {
    return "model_unavailable";
  }
  if (status === 402 || category === "payment_unknown") {
    return "payment_402";
  }
  if (
    code === "rate_limit_exceeded" ||
    code === "concurrent_limit_exceeded" ||
    status === 429 ||
    category === "rate_or_concurrency"
  ) {
    return "rate_limited";
  }

  if (text) {
    if (
      /\b(?:subscription_required|paid_plan_required|only_for_creator\+|feature_not_available)\b|需要更高订阅套餐|套餐不支持|升级订阅套餐|未开放(?:此)?.*功能|plan does not include|not included in .*plan|upgrade your plan/i.test(
        text,
      )
    ) {
      return "plan_required";
    }
    if (/\b(?:insufficient_credits|quota_exceeded)\b|账户额度不足|配额上限|额度或配额已用尽|insufficient credits|quota exhausted/i.test(text)) {
      return "credits_or_quota";
    }
    if (/\bmodel_access_denied\b|所选.*模型(?:暂不可用|在当前账号不可用)|model is unavailable on your account/i.test(text)) {
      return "model_unavailable";
    }
    if (/\bHTTP\s*402\b|\(402\)|套餐或付费状态不支持|payment or entitlement rejected|plan or billing status/i.test(text)) {
      return "payment_402";
    }
    if (/\b(?:rate_limit_exceeded|concurrent_limit_exceeded)\b|\bHTTP\s*429\b|请求频率受限|并发请求数达上限|暂时限制.*请求|rate-?limited/i.test(text)) {
      return "rate_limited";
    }
  }

  return "connection_or_unavailable";
}

export function shouldShowAudioProviderAction(
  outcome: "completed" | "pending" | "unknown_outcome" | "failed",
  isBuiltin: boolean,
  failureKind: WorkshopAudioFailureKind,
): boolean {
  if (isBuiltin || outcome === "completed") return false;
  if (outcome === "failed") {
    return failureKind === "connection_or_unavailable" || failureKind === "model_unavailable";
  }
  return true;
}

export interface WorkshopResolvedAudioIntent {
  readonly providerId?: string;
  readonly model?: string;
  readonly providerName: string;
  readonly isExternal: boolean;
  readonly isUnavailable: boolean;
  readonly unavailableNotice?: string;
}

export function resolveWorkshopAudioProviderName(
  providerId: string | undefined,
  caps?: Pick<MediaCapabilitiesStatus, "providers">,
): string {
  const clean = providerId?.trim() || "";
  if (!clean) return tr("外部音频服务商", "External Audio Provider");
  if (clean === PROCEDURAL_PROVIDER_ID) return tr("内置音频", "Built-in Audio");
  const mapped = WORKSHOP_AUDIO_PROVIDER_LABELS[clean];
  if (mapped) return sanitizeWorkshopAudioText(tr(mapped[0], mapped[1]));
  const fromCaps = caps?.providers.find((p) => p.id === clean)?.displayName?.trim();
  return sanitizeWorkshopAudioText(fromCaps || clean);
}

export function sanitizeWorkshopAudioText(text: string): string {
  return scrubCredentialPatterns(scrubMediaProviderText(text))
    .replace(/([?&](?:token|access_token|api_key|apikey|key|secret|sig|signature|auth|credential|xi-api-key)=)[^&\s"'<>)}\]]+/gi, "$1[REDACTED_SECRET]")
    .replace(/(\b(?:xi-api-key|x-api-key|authorization|proxy-authorization|api[_-]?key)["']?\s*[:=]\s*["']?(?:(?:Bearer|Key|Basic)\s+)?)[^\s,"';}\]>]+/gi, "$1[REDACTED_SECRET]")
    .replace(/(\b(?:Bearer|Key)\s+)(?:\[REDACTED_SECRET\]|[A-Za-z0-9._~+/=-]{4,})/gi, "$1[REDACTED_SECRET]")
    .replace(/\b(?:(?:sk|tsk|msy)[_-]|xi_|xi-(?!api-key\b))[A-Za-z0-9._-]{6,}\b/gi, "[REDACTED_SECRET]");
}

export function formatWorkshopAudioNoticeCopy(params: {
  kind: "sfx" | "music";
  outcome: "completed" | "pending" | "unknown_outcome" | "failed";
  providerId?: string;
  providerName?: string;
  model?: string;
  durationSec?: number;
  userNotice?: string;
  errorMessage?: string;
  httpStatus?: number;
  providerErrorCode?: string;
  providerErrorCategory?: string;
  reasonCode?: string;
  canOfferAmbientLoop?: boolean;
  originExternalProviderName?: string;
}): string {
  const locale = getActiveWorkbenchLocale();
  const capLabelZh = params.kind === "music" ? "音乐" : "音效";
  const capLabelEn = params.kind === "music" ? "music" : "SFX";
  const capLabelEnTitle = params.kind === "music" ? "Music" : "SFX";
  const capLabel = tr(capLabelZh, capLabelEn);
  const providerName = sanitizeWorkshopAudioText(
    params.providerName?.trim() || resolveWorkshopAudioProviderName(params.providerId),
  );
  const isBuiltin = params.providerId === PROCEDURAL_PROVIDER_ID;

  if (params.outcome === "failed" && isBuiltin) {
    return tr(`内置${capLabelZh}生成失败，请重试。`, `Built-in ${capLabelEn} generation failed. Please try again.`);
  }

  if (params.outcome === "failed") {
    const failureKind = classifyWorkshopAudioFailure(params);
    const canOfferAmbientLoop = Boolean(
      params.canOfferAmbientLoop ||
        (params.kind === "music" && /连续氛围声|ambient loop/i.test(`${params.userNotice ?? ""} ${params.errorMessage ?? ""}`)),
    );
    switch (failureKind) {
      case "plan_required":
        return canOfferAmbientLoop
          ? tr(
              `当前 ${providerName} 套餐不支持音乐生成，可升级订阅套餐，或选择「连续氛围声」/「试用内置音乐」。`,
              `Your current ${providerName} plan does not include music generation. Upgrade your plan, or try ambient loop / built-in music.`,
            )
          : tr(
              `当前 ${providerName} 套餐不支持${capLabelZh}生成，可升级订阅套餐，或选择「试用内置${capLabelZh}」。`,
              `Your current ${providerName} plan does not include ${capLabelEn} generation. Upgrade your plan or try built-in ${capLabelEn}.`,
            );
      case "payment_402":
        return canOfferAmbientLoop
          ? tr(
              `当前 ${providerName} 套餐或付费状态不支持音乐生成（HTTP 402），可升级订阅套餐或检查账户额度，或选择「连续氛围声」/「试用内置音乐」。`,
              `Your current ${providerName} plan or billing status does not allow music generation (HTTP 402). Upgrade your plan or check credits, or try ambient loop / built-in music.`,
            )
          : tr(
              `当前 ${providerName} 套餐或付费状态不支持${capLabelZh}生成（HTTP 402），可升级订阅套餐或检查账户额度，或选择「试用内置${capLabelZh}」。`,
              `Your current ${providerName} plan or billing status does not allow ${capLabelEn} generation (HTTP 402). Upgrade your plan or check credits, or try built-in ${capLabelEn}.`,
            );
      case "credits_or_quota":
        return tr(
          `${providerName} 账户额度或配额已用尽，无法生成${capLabelZh}，请充值或检查额度，或选择「试用内置${capLabelZh}」。`,
          `${providerName} credits or quota exhausted for ${capLabelEn} generation. Top up your balance or try built-in ${capLabelEn}.`,
        );
      case "model_unavailable":
        return tr(
          `${providerName} 所选${capLabelZh}模型在当前账号不可用，请切换模型，或选择「试用内置${capLabelZh}」。`,
          `The selected ${providerName} ${capLabelEn} model is unavailable on your account. Switch models or try built-in ${capLabelEn}.`,
        );
      case "rate_limited":
        return tr(
          `${providerName} 当前${capLabelZh}请求频率受限，请稍后重试，或选择「试用内置${capLabelZh}」。`,
          `${providerName} ${capLabelEn} requests are temporarily rate-limited. Please retry shortly or try built-in ${capLabelEn}.`,
        );
      case "connection_or_unavailable":
        if (params.userNotice?.trim() && (locale === "zh-CN" || !CJK_CHAR_RE.test(params.userNotice))) {
          return sanitizeWorkshopAudioText(params.userNotice.trim());
        }
        return tr(
          `${providerName} ${capLabelZh}暂不可用。请检查服务商连接，或选择「试用内置${capLabelZh}」。`,
          `${providerName} ${capLabelEn} is unavailable. Check provider connection or choose "Try Built-in ${capLabelEnTitle}".`,
        );
    }
  }

  if (params.userNotice?.trim() && (locale === "zh-CN" || !CJK_CHAR_RE.test(params.userNotice))) {
    return sanitizeWorkshopAudioText(params.userNotice.trim());
  }
  if (params.outcome === "completed") {
    if (isBuiltin) {
      return params.originExternalProviderName
        ? tr(
            `内置试听 · 原 ${sanitizeWorkshopAudioText(params.originExternalProviderName)} 任务未完成`,
            `Built-in Preview · Original ${sanitizeWorkshopAudioText(params.originExternalProviderName)} job unfinished`,
          )
        : tr("内置音频", "Built-in Audio");
    }
    const parts = [tr(`${providerName} · 已生成`, `${providerName} · Generated`)];
    if (params.durationSec !== undefined && Number.isFinite(params.durationSec) && params.durationSec > 0) {
      parts.push(formatAudioDuration(params.durationSec));
    }
    if (params.model?.trim()) parts.push(sanitizeWorkshopAudioText(params.model.trim()));
    return parts.join(" · ");
  }
  if (params.outcome === "pending") {
    if (isBuiltin) return tr(`正在生成内置试听${capLabelZh}。`, `Generating built-in preview ${capLabelEn}.`);
    return tr(`${providerName} 已收到请求。可在音频任务中查看进度。`, `${providerName} received the request. Track progress in Audio Tasks.`);
  }
  if (params.outcome === "unknown_outcome") {
    return tr(`${providerName} 任务状态暂无法确认。请先查看原任务结果。`, `${providerName} job status cannot be confirmed yet. Check the original task first.`);
  }
  return tr(
    `${providerName} ${capLabel}暂不可用。请检查服务商连接，或选择「试用内置${capLabel}」。`,
    `${providerName} ${capLabelEn} is unavailable. Check provider connection or choose "Try Built-in ${capLabelEnTitle}".`,
  );
}

/**
 * Resolves explicit Workshop audio intent independently for SFX and BGM so initial
 * Workshop generation always passes explicit provider/model intent rather than omitting provider.
 */
export function resolveWorkshopAudioIntent(
  caps: MediaCapabilitiesStatus | undefined,
  kind: "sfx" | "music",
): WorkshopResolvedAudioIntent {
  if (!caps || !caps.configuredDefaults || !caps.resolvedDefaults) {
    return { providerName: tr("外部音频服务商", "External Audio Provider"), isExternal: false, isUnavailable: false };
  }
  const configured = caps.configuredDefaults[kind];
  if (configured) {
    const providerName = resolveWorkshopAudioProviderName(configured.providerId, caps);
    const isExternal = configured.providerId !== PROCEDURAL_PROVIDER_ID;
    const provider = caps.providers.find((entry) => entry.id === configured.providerId);
    const usable = Boolean(
      provider &&
        provider.enabled &&
        provider.capabilities.includes(kind) &&
        (!isExternal || provider.connected) &&
        caps.resolvedDefaults[kind]?.providerId === configured.providerId &&
        caps.resolvedDefaults[kind]?.modelId === configured.modelId,
    );
    return {
      providerId: configured.providerId,
      ...(configured.modelId ? { model: configured.modelId } : {}),
      providerName,
      isExternal,
      isUnavailable: !usable,
      ...(!usable
        ? {
            unavailableNotice: formatWorkshopAudioNoticeCopy({
              kind,
              outcome: "failed",
              providerId: configured.providerId,
              providerName,
            }),
          }
        : {}),
    };
  }

  const resolved = caps.resolvedDefaults[kind];
  if (resolved) {
    const isExternal = resolved.providerId !== PROCEDURAL_PROVIDER_ID && resolved.protocol !== "procedural-wav";
    return {
      // An offline Auto result is only a display hint. Main must reevaluate Auto
      // if capabilities changed after the Workbench last loaded its settings.
      ...(isExternal ? { providerId: resolved.providerId, model: resolved.modelId } : {}),
      providerName: isExternal ? resolved.providerName : tr("内置音频", "Built-in Audio"),
      isExternal,
      isUnavailable: false,
    };
  }

  const brokenCustomOrEnabled = caps.providers.find(
    (entry) =>
      entry.id !== PROCEDURAL_PROVIDER_ID &&
      entry.enabled &&
      entry.capabilities.includes(kind) &&
      !entry.connected &&
      entry.kind === "custom",
  );
  if (brokenCustomOrEnabled) {
    return {
      providerId: brokenCustomOrEnabled.id,
      providerName: brokenCustomOrEnabled.displayName,
      isExternal: true,
      isUnavailable: true,
      unavailableNotice: formatWorkshopAudioNoticeCopy({
        kind,
        outcome: "failed",
        providerId: brokenCustomOrEnabled.id,
        providerName: brokenCustomOrEnabled.displayName,
      }),
    };
  }

  return {
    providerName: tr("内置音频", "Built-in Audio"),
    isExternal: false,
    isUnavailable: false,
  };
}

export interface HandleAiAudioOptions {
  readonly forceBuiltinPreview?: {
    readonly originExternalProvider: string;
    readonly originExternalOperationId: string;
  };
  readonly resumeTarget?: {
    readonly kind: "sfx" | "music";
    readonly operationId: string;
  };
}

interface HandleAi3dOptions {
  readonly operationId?: string;
}

function asGlbRuntimeProfile(value: unknown): GlbRuntimeProfile | undefined {
  return typeof value === "string" && (GLB_RUNTIME_PROFILES as readonly string[]).includes(value)
    ? (value as GlbRuntimeProfile)
    : undefined;
}

function readRecoveredCollectionAssetProfile(recovered: unknown): GlbRuntimeProfile | undefined {
  if (!recovered || typeof recovered !== "object") return undefined;
  const collectionOptions = (recovered as { collectionOptions?: unknown }).collectionOptions;
  if (!collectionOptions || typeof collectionOptions !== "object") return undefined;
  return asGlbRuntimeProfile((collectionOptions as { assetProfile?: unknown }).assetProfile);
}

async function builtinPreviewOperationId(projectSessionId: string, originOperationId: string): Promise<string> {
  // Correlates the selected original task through the existing Main IPC operation ID.
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(originOperationId));
  return `builtin-preview-${projectSessionId}-` +
    Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export type AudioRegenSourceMeta = {
  readonly outputPath?: string;
} & (
  | (AudioGenerationSettings & {
      readonly sourceKind: "ai-audio";
      readonly kind: "sfx" | "music";
      readonly providerId: string;
      readonly model: string;
    })
  | {
      readonly sourceKind: "sfx";
      readonly preset: AudioPresetId;
      readonly durationSec: number;
      readonly frequencyHz: number;
      readonly volume: number;
      readonly seed: number;
    }
  | {
      readonly sourceKind: "tts";
      readonly prompt: string;
      readonly providerId: string;
      readonly model: string;
      readonly voice?: string;
      readonly stylePrompt?: string;
    }
);

const audioRegenMetaByState = new WeakMap<AssetsWorkshopLocalState, Map<string, AudioRegenSourceMeta>>();
const audioRegenResumes = new WeakMap<AssetsWorkshopLocalState, {
  operationId: string;
  kind: "sfx" | "music";
  resume(): Promise<unknown>;
}>();

export function setAudioRegenResume(
  localState: AssetsWorkshopLocalState,
  entry?: { operationId: string; kind: "sfx" | "music"; resume(): Promise<unknown> },
): void {
  if (entry) audioRegenResumes.set(localState, entry);
  else audioRegenResumes.delete(localState);
}

function getAudioRegenMetaStore(localState: AssetsWorkshopLocalState): Map<string, AudioRegenSourceMeta> {
  let store = audioRegenMetaByState.get(localState);
  if (!store) {
    store = new Map();
    audioRegenMetaByState.set(localState, store);
  }
  return store;
}

export function rememberAudioRegenMeta(
  localState: AssetsWorkshopLocalState,
  key: string,
  meta: AudioRegenSourceMeta,
): void {
  if (!key) return;
  getAudioRegenMetaStore(localState).set(key, meta);
}

export function readAudioRegenMeta(
  localState: AssetsWorkshopLocalState,
  key: string | null | undefined,
): AudioRegenSourceMeta | null {
  if (!key) return null;
  return getAudioRegenMetaStore(localState).get(key) ?? null;
}

export function clearAudioRegenMeta(localState: AssetsWorkshopLocalState): void {
  audioRegenMetaByState.get(localState)?.clear();
}

const issuedAudioOperationIds = new Set<string>();
let audioOperationSequence = 0;

export function allocateFreshAudioOperationId(
  previousOperationId?: string | null,
  randomUuidFn: () => string = () => globalThis.crypto?.randomUUID?.() ?? "",
): string {
  const prev = (previousOperationId ?? "").trim();
  for (let attempt = 0; attempt < 6; attempt++) {
    const raw = randomUuidFn().trim();
    const parsed = MediaOperationIdSchema.safeParse(raw);
    if (parsed.success && parsed.data !== prev && !issuedAudioOperationIds.has(parsed.data)) {
      issuedAudioOperationIds.add(parsed.data);
      return parsed.data;
    }
  }
  let fallback: string;
  do {
    fallback = `regen-${Date.now().toString(36)}-${++audioOperationSequence}`;
  } while (fallback === prev || issuedAudioOperationIds.has(fallback));
  issuedAudioOperationIds.add(fallback);
  return fallback;
}

export function resolveAi3dAssetTier(targetPolycount: number): Model3dAssetTier {
  return targetPolycount >= HERO_AI3D_TARGET_POLYCOUNT ? "hero" : "standard";
}
const RASTER_PREVIEW_URL_RE = /^data:image\/(?:png|jpeg|webp);base64,/i;

export interface Open3dAiGeneratorEventDetail {
  readonly slotId?: string;
  readonly label?: string;
  readonly adoptedPath?: string;
  readonly suggestedPrompt?: string;
  readonly switchOnly?: boolean;
}

export type Ai3dPromptPresetId = "no-base" | "natural-pose" | "game-poly";

export interface Ai3dPromptPresetChip {
  readonly id: Ai3dPromptPresetId;
  readonly label: string;
  readonly defaultActive: boolean;
  readonly promptClause: string;
  readonly matchRe: RegExp;
}

export const AI3D_PROMPT_PRESET_CHIPS: readonly Ai3dPromptPresetChip[] = [
  {
    id: "no-base",
    label: "不要底座",
    defaultActive: true,
    promptClause: "no base, no pedestal, no stand",
    matchRe: /\b(?:no\s+base|no\s+pedestal|no\s+stand|without\s+(?:a\s+)?(?:base|pedestal|stand))\b|不要底座|无底座/i,
  },
  {
    id: "natural-pose",
    label: "自然站姿",
    defaultActive: false,
    promptClause: "natural upright T-pose facing forward",
    matchRe: /\b(?:a-?pose|t-?pose|natural\s+(?:standing|upright)\s+pose)\b|自然站姿/i,
  },
  {
    id: "game-poly",
    label: "游戏流畅面数",
    defaultActive: true,
    promptClause: "game-ready clean mid-poly PBR asset",
    matchRe: /\b(?:game-?ready|mid-?poly|low-?poly)\b|游戏流畅面数|适中面数/i,
  },
] as const;

export const DEFAULT_AI3D_PRESET_IDS: readonly Ai3dPromptPresetId[] = AI3D_PROMPT_PRESET_CHIPS
  .filter((chip) => chip.defaultActive)
  .map((chip) => chip.id);

export interface Ai3dReferenceImageSelection {
  readonly source: "workspace" | "local";
  readonly label: string;
  readonly workspaceRelPath?: string;
  readonly sourceFilePath?: string;
  readonly dataUrl?: string;
  readonly previewUrl: string;
}

/**
 * Composes the final prompt sent to the 3D provider without mutating the user's visible textarea text.
 */
export function composeAi3dPrompt(
  rawPrompt: string,
  activePresets: Iterable<Ai3dPromptPresetId>,
  maxChars?: number,
): string {
  const trimmed = rawPrompt.trim();
  if (!trimmed) return "";
  const activeSet = new Set(activePresets);
  const budget =
    typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0
      ? Math.floor(maxChars)
      : Number.POSITIVE_INFINITY;
  let result = trimmed;
  let hasAddedClause = false;
  for (const chip of AI3D_PROMPT_PRESET_CHIPS) {
    if (!activeSet.has(chip.id)) continue;
    if (chip.matchRe.test(trimmed)) continue;
    const separator = hasAddedClause ? ", " : /[。！？.!?]$/.test(trimmed) ? " " : ", ";
    const candidate = `${result}${separator}${chip.promptClause}`;
    if (candidate.length > budget) continue;
    result = candidate;
    hasAddedClause = true;
  }
  return result;
}

export type Ai3dCategoryPreset = "prop" | "character" | "vehicle";
export const DEFAULT_AI3D_CATEGORY: Ai3dCategoryPreset = "prop";

export interface Ai3dCategorySpec {
  readonly id: Ai3dCategoryPreset;
  readonly assetProfile: GlbRuntimeProfile;
  readonly assetTier: Model3dAssetTier;
  readonly targetPolycount: number;
  readonly presets: readonly Ai3dPromptPresetId[];
  readonly posePreset?: HumanoidPosePreset;
}

const AI3D_CATEGORY_SPECS: Readonly<Record<Ai3dCategoryPreset, Ai3dCategorySpec>> = {
  prop: {
    id: "prop",
    assetProfile: "static",
    assetTier: "standard",
    targetPolycount: MODEL3D_STANDARD_POLYCOUNT,
    presets: ["no-base", "game-poly"],
  },
  character: {
    id: "character",
    assetProfile: "animated-humanoid",
    assetTier: "hero",
    targetPolycount: MODEL3D_HERO_POLYCOUNT,
    presets: ["no-base", "natural-pose", "game-poly"],
    posePreset: "t-pose",
  },
  vehicle: {
    id: "vehicle",
    assetProfile: "articulated-vehicle",
    assetTier: "hero",
    targetPolycount: MODEL3D_HERO_POLYCOUNT,
    presets: ["no-base", "game-poly"],
  },
};

export function normalizeAi3dCategory(raw: unknown): Ai3dCategoryPreset {
  if (raw === "character" || raw === "vehicle" || raw === "prop") return raw;
  return DEFAULT_AI3D_CATEGORY;
}

export function resolveAi3dCategorySpec(category: Ai3dCategoryPreset): Ai3dCategorySpec {
  return AI3D_CATEGORY_SPECS[normalizeAi3dCategory(category)];
}

export function resolvePresetsFor3dIntent(intent: Resolved3dAssetIntent): readonly Ai3dPromptPresetId[] {
  if (intent.preserveBaseOrShape) {
    return ["game-poly"];
  }
  if (intent.pose === "t-pose") {
    return ["no-base", "natural-pose", "game-poly"];
  }
  return ["no-base", "game-poly"];
}

export function buildAi3dGeneratePayload(params: {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly idempotencyKey: string;
  readonly rawPrompt: string;
  readonly category?: Ai3dCategoryPreset;
  readonly resolvedIntent?: Resolved3dAssetIntent;
  readonly activePresets?: Iterable<Ai3dPromptPresetId>;
  readonly maxPromptChars?: number;
  readonly referenceImage: Ai3dReferenceImageSelection | null;
  readonly assetProfile?: GlbRuntimeProfile;
  readonly posePreset?: HumanoidPosePreset;
  readonly providerId?: string;
  readonly modelId?: string;
  readonly targetPolycount?: number;
  readonly assetTier?: Model3dAssetTier;
  readonly pbr?: boolean;
  readonly waitSeconds?: number;
}) {
  const autoIntent =
    params.resolvedIntent ??
    (params.category === undefined && params.assetProfile === undefined
      ? resolve3dAssetIntent({
          prompt: params.rawPrompt,
          hasReferenceImage: Boolean(params.referenceImage),
          ...(params.assetTier ? { explicitTier: params.assetTier } : {}),
          ...(params.targetPolycount !== undefined ? { explicitPolycount: params.targetPolycount } : {}),
        })
      : undefined);
  const categorySpec = resolveAi3dCategorySpec(params.category ?? autoIntent?.mappedCategory ?? DEFAULT_AI3D_CATEGORY);
  const assetProfile: GlbRuntimeProfile = params.assetProfile ?? autoIntent?.assetProfile ?? categorySpec.assetProfile;
  const targetPolycount =
    typeof params.targetPolycount === "number" && Number.isFinite(params.targetPolycount) && params.targetPolycount >= 100
      ? Math.round(params.targetPolycount)
      : params.assetTier !== undefined
        ? (params.assetTier === "hero" ? HERO_AI3D_TARGET_POLYCOUNT : DEFAULT_AI3D_TARGET_POLYCOUNT)
        : (autoIntent?.targetPolycount ?? categorySpec.targetPolycount);
  const assetTier: Model3dAssetTier = params.assetTier ?? autoIntent?.assetTier ?? resolveAi3dAssetTier(targetPolycount);
  const effectivePresets = params.activePresets ?? (autoIntent ? resolvePresetsFor3dIntent(autoIntent) : categorySpec.presets);
  const composedPrompt = composeAi3dPrompt(params.rawPrompt, effectivePresets, params.maxPromptChars);
  const referencePayload = params.referenceImage
    ? params.referenceImage.workspaceRelPath
      ? { workspaceRelPath: params.referenceImage.workspaceRelPath }
      : params.referenceImage.sourceFilePath
        ? { sourceFilePath: params.referenceImage.sourceFilePath }
        : params.referenceImage.dataUrl
          ? { dataUrl: params.referenceImage.dataUrl }
          : undefined
    : undefined;
  const mode: "text-to-3d" | "image-to-3d" = referencePayload ? "image-to-3d" : "text-to-3d";
  const effectivePosePreset =
    mode === "text-to-3d"
      ? (params.posePreset ?? (autoIntent
          ? (autoIntent.pose === "t-pose" ? "t-pose" : undefined)
          : (assetProfile === "animated-humanoid" ? categorySpec.posePreset : undefined)))
      : undefined;
  const effectivePrompt =
    composedPrompt ||
    (params.referenceImage
      ? composeAi3dPrompt(tr("根据参考图生成 3D 模型", "Generate 3D model from reference image"), effectivePresets, params.maxPromptChars)
      : "");

  return {
    projectId: params.projectId,
    projectSessionId: params.projectSessionId,
    idempotencyKey: params.idempotencyKey,
    prompt: effectivePrompt,
    mode,
    ...(referencePayload ? { referenceImage: referencePayload } : {}),
    assetProfile,
    ...(effectivePosePreset ? { posePreset: effectivePosePreset } : {}),
    waitSeconds: params.waitSeconds ?? 0,
    ...(params.providerId ? { providerId: params.providerId } : {}),
    ...(params.modelId ? { modelId: params.modelId } : {}),
    targetPolycount,
    assetTier,
    texture: true,
    pbr: params.pbr ?? true,
  };
}

export function autoGrowAi3dTextarea(textarea: HTMLTextAreaElement | null | undefined): void {
  if (!textarea || typeof textarea.style === "undefined") return;
  textarea.style.height = "auto";
  const minHeight = 44;
  const maxHeight = 108;
  const scrollHeight = Number(textarea.scrollHeight) || 0;
  if (scrollHeight <= 0) {
    textarea.style.height = `${minHeight}px`;
    return;
  }
  const nextHeight = Math.max(minHeight, Math.min(maxHeight, scrollHeight));
  textarea.style.height = `${nextHeight}px`;
}

export function formatModel3dPendingTaskTitle(
  kindWord: string,
  cleanLabel: string,
  detail: string | undefined,
  pct: number | null,
): string {
  const pctSuffix = pct !== null ? ` (${pct}%)` : "";
  if ((kindWord === "3D 模型" || kindWord === "3D model") && detail) {
    if (/正在生成 3D 概念参考图|generating 3d concept reference/i.test(detail)) {
      return cleanLabel
        ? tr(`正在生成 3D 概念参考图「${cleanLabel}」…${pctSuffix}`, `Generating 3D concept reference for "${cleanLabel}"…${pctSuffix}`)
        : tr(`正在生成 3D 概念参考图…${pctSuffix}`, `Generating 3D concept reference image…${pctSuffix}`);
    }
    if (/正在基于参考图调用 Voxa3D|generating 3d model.*reference/i.test(detail)) {
      return cleanLabel
        ? tr(`正在基于参考图生成 3D「${cleanLabel}」…${pctSuffix}`, `Generating 3D from reference "${cleanLabel}"…${pctSuffix}`)
        : tr(`正在基于参考图调用 Voxa3D 生成 3D 模型…${pctSuffix}`, `Generating 3D model with Voxa3D from reference…${pctSuffix}`);
    }
    if (/排队|no_more_concurrent_tasks|active-task limit|queued/i.test(detail)) {
      return cleanLabel
        ? tr(`排队等待空位「${cleanLabel}」…${pctSuffix}`, `Queued "${cleanLabel}"…${pctSuffix}`)
        : tr(`排队等待空位…${pctSuffix}`, `Queued…${pctSuffix}`);
    }
    if (/正在优化模型面数|optimizing mesh/i.test(detail)) {
      return cleanLabel
        ? tr(`正在优化模型面数「${cleanLabel}」…${pctSuffix}`, `Optimizing mesh "${cleanLabel}"…${pctSuffix}`)
        : tr(`正在优化模型面数…${pctSuffix}`, `Optimizing mesh…${pctSuffix}`);
    }
    if (/正在自动绑定骨骼|auto-?rig/i.test(detail)) {
      return cleanLabel
        ? tr(`正在自动绑定骨骼「${cleanLabel}」…${pctSuffix}`, `Auto-rigging "${cleanLabel}"…${pctSuffix}`)
        : tr(`正在自动绑定骨骼…${pctSuffix}`, `Auto-rigging skeleton…${pctSuffix}`);
    }
    if (/正在生成角色动作|character animation/i.test(detail)) {
      return cleanLabel
        ? tr(`正在生成角色动作「${cleanLabel}」…${pctSuffix}`, `Animating "${cleanLabel}"…${pctSuffix}`)
        : tr(`正在生成角色动作…${pctSuffix}`, `Generating animations…${pctSuffix}`);
    }
    if (/正在导出|exporting/i.test(detail)) {
      return cleanLabel
        ? tr(`正在导出模型「${cleanLabel}」…${pctSuffix}`, `Exporting "${cleanLabel}"…${pctSuffix}`)
        : tr(`正在导出模型…${pctSuffix}`, `Exporting model…${pctSuffix}`);
    }
    if (/正在建模|generating mesh/i.test(detail)) {
      return cleanLabel
        ? tr(`正在建模与贴图「${cleanLabel}」…${pctSuffix}`, `Generating mesh & textures "${cleanLabel}"…${pctSuffix}`)
        : tr(`正在建模与贴图…${pctSuffix}`, `Generating mesh & textures…${pctSuffix}`);
    }
  }
  return cleanLabel
    ? tr(`正在生成 ${kindWord}「${cleanLabel}」…${pctSuffix}`, `Generating ${kindWord} "${cleanLabel}"…${pctSuffix}`)
    : tr(`正在生成 ${kindWord}…${pctSuffix}`, `Generating ${kindWord}…${pctSuffix}`);
}

export interface MediaTasksAndAiGenCallbacks {
  loadModelIntoInlineViewport(model: Studio3dActiveModel): void;
  loadAudioIntoWaveformStage(
    item: AudioStageItem,
    opts?: { autoPlay?: boolean; fallbackAudioEl?: HTMLAudioElement },
  ): Promise<void>;
  renderStudio3dShelf(): void;
  renderAudioStudioShelf(): void;
  resetWorkspaceMedia(): void;
  renderAssetsPanel(): void;
  refreshWorkspaceMediaSection(): Promise<void>;
  closeStudio3dPopovers?(): void;
  isLocal3dEngineActive?(): boolean;
  get3dDockAction?(): Studio3dDockAction;
  on3dUnavailable?(): void;
  isLocal3dEditing?(): boolean;
  isLocal3dParamsOnly?(): boolean;
  isLocal3dBusy?(): boolean;
  getLocal3dPromptMaxChars?(): number;
  onAi3dCategoryChanged?(): void;
  onAi3dReferenceChanged?(): void;
}

export function createMediaTasksAndAiGenController(
  context: AssetsWorkshopContext,
  localState: AssetsWorkshopLocalState,
  callbacks: MediaTasksAndAiGenCallbacks,
) {
  const { dom, desktop, shell, state } = context;
  const { project: projectState, turn: turnState } = state;

  let selectedRefImage: Ai3dReferenceImageSelection | null = null;
  let referenceSelectionRevision = 0;
  let referenceThumbObserver: IntersectionObserver | undefined;
  let activeSlotContext: { slotId: string; label: string } | null = null;
  let boundSessionIdFor3dUi: string | null = projectState.snapshot?.projectSessionId ?? null;
  let manualIntentOverride: Model3dIntentManualOverride = localState.ai3dIntentOverride ?? "auto";
  localState.ai3dIntentOverride = manualIntentOverride;
  let selectedCategory: Ai3dCategoryPreset = normalizeAi3dCategory(localState.ai3dCategory);
  localState.ai3dCategory = selectedCategory;

  function resolveCurrentAi3dIntent(promptOverride?: string): Resolved3dAssetIntent {
    // Image-only generation keeps the text draft but does not submit it.
    const imageOnly = selectedRefImage && !callbacks.isLocal3dEngineActive?.() && isVoxaSelected();
    const rawPrompt = imageOnly ? "" : (promptOverride ?? dom.ai3dPromptInput?.value ?? "").trim();
    const resolved = resolve3dAssetIntent({
      prompt: rawPrompt,
      hasReferenceImage: Boolean(selectedRefImage),
      ...(activeSlotContext ? { slotRole: activeSlotContext.slotId } : {}),
      manualOverride: manualIntentOverride,
    });
    selectedCategory = resolved.mappedCategory;
    localState.ai3dCategory = resolved.mappedCategory;
    return resolved;
  }

  function syncSessionScoped3dUi(): void {
    const nextSessionId = projectState.snapshot?.projectSessionId ?? null;
    if (nextSessionId === boundSessionIdFor3dUi) return;
    boundSessionIdFor3dUi = nextSessionId;
    referenceSelectionRevision++;
    selectedRefImage = null;
    if (activeSlotContext) dom.ai3dPromptInput.value = "";
    activeSlotContext = null;
    manualIntentOverride = "auto";
    localState.ai3dIntentOverride = "auto";
    selectedCategory = DEFAULT_AI3D_CATEGORY;
    localState.ai3dCategory = selectedCategory;
    localState.ai3dBusy = false;
    if (dom.ai3dOperationId) dom.ai3dOperationId.disabled = false;
    if (dom.btnAi3dResume) dom.btnAi3dResume.disabled = false;
    renderCategorySegState();
    renderReferenceImageUi();
    renderSlotContextBanner();
    setRefPickerOpen(false);
    callbacks.closeStudio3dPopovers?.();
  }

  function renderSlotContextBanner(): void {
    const banner = document.getElementById("ai-3d-slot-context");
    const textEl = document.getElementById("ai-3d-slot-context-text");
    if (!banner || !textEl) return;
    if (!activeSlotContext) {
      banner.classList.add("hidden");
      textEl.textContent = "";
      return;
    }
    textEl.textContent = tr(
      `为「${activeSlotContext.label}」生成备选`,
      `Generate alternate for "${activeSlotContext.label}"`,
    );
    banner.classList.remove("hidden");
  }

  function setRefPickerOpen(open: boolean): void {
    const picker = document.getElementById("ai-3d-ref-picker");
    if (!picker) return;
    picker.classList.toggle("hidden", !open);
    if (open) renderProjectRefPickerGrid();
    else {
      referenceThumbObserver?.disconnect();
      referenceThumbObserver = undefined;
      document.getElementById("ai-3d-ref-picker-grid")?.replaceChildren();
    }
  }

  function collectProject2dImages(): Array<{ relPath: string; label: string }> {
    const snap = projectState.snapshot;
    const out: Array<{ relPath: string; label: string }> = [];
    const seen = new Set<string>();
    const pushItem = (rawPath: string, label: string) => {
      const relPath = normalizeWorkshopRelPath(rawPath);
      if (!relPath || !/\.(?:png|jpe?g|webp)$/i.test(relPath) || seen.has(relPath)) return;
      seen.add(relPath);
      out.push({ relPath, label: label.trim() || relPath.split("/").pop() || relPath });
    };
    for (const slot of snap?.assetsManifest?.slots ?? []) {
      if (isVisualSlotKind(slot.kind)) {
        pushItem(slot.adoptedPath, slot.label);
      }
    }
    for (const img of localState.workspaceImages) {
      pushItem(img.path, img.path.split("/").pop() ?? img.path);
    }
    return out;
  }

  function renderProjectRefPickerGrid(): void {
    const grid = document.getElementById("ai-3d-ref-picker-grid");
    if (!grid) return;
    referenceThumbObserver?.disconnect();
    grid.replaceChildren();
    const snap = projectState.snapshot;
    const images = collectProject2dImages();
    if (!snap || images.length === 0) {
      const empty = document.createElement("div");
      empty.className = "studio3d-ref-picker-empty";
      empty.textContent = tr("当前项目还没有可用的 2D 图片，可点击「本地选图」上传参考图", "No 2D images in this project yet. Click Local Image to upload a reference.");
      grid.appendChild(empty);
      return;
    }
    const thumbRequests = new Map<Element, () => void>();
    referenceThumbObserver = typeof IntersectionObserver === "function" ? new IntersectionObserver((entries, observer) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        thumbRequests.get(entry.target)?.();
        thumbRequests.delete(entry.target);
      }
    }, { root: grid }) : undefined;
    for (const item of images) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `studio3d-ref-picker-item${selectedRefImage?.workspaceRelPath === item.relPath ? " is-selected" : ""}`;
      btn.dataset.refRelPath = item.relPath;
      btn.title = item.label;

      const thumbHolder = document.createElement("div");
      thumbHolder.className = "studio3d-ref-picker-placeholder";
      thumbHolder.textContent = tr("图片", "Image");
      const caption = document.createElement("span");
      caption.className = "studio3d-ref-picker-caption";
      caption.textContent = item.label;
      btn.append(thumbHolder, caption);

      const cacheKey = mediaCacheKey(snap, item.relPath);
      const cached = localState.mediaPreviewCache.get(cacheKey);
      let loadedPreviewUrl = "";
      const mountThumb = (url: string) => {
        if (!RASTER_PREVIEW_URL_RE.test(url)) return;
        loadedPreviewUrl = url;
        const imgEl = document.createElement("img");
        imgEl.className = "studio3d-ref-picker-thumb";
        imgEl.src = url;
        imgEl.alt = item.label;
        if (thumbHolder.parentElement === btn) {
          btn.replaceChild(imgEl, thumbHolder);
        }
      };
      if (cached?.kind === "image" && cached.dataUrl) {
        mountThumb(cached.dataUrl);
      } else if (typeof desktop.readWorkspaceMediaAsset === "function" && referenceThumbObserver) {
        thumbRequests.set(btn, () => void desktop
          .readWorkspaceMediaAsset({
            projectId: snap.project.projectId,
            projectSessionId: snap.projectSessionId,
            relPath: item.relPath,
          })
          .then((payload) => {
            if (!btn.isConnected || projectState.snapshot?.projectSessionId !== snap.projectSessionId) return;
            if (payload.kind === "image" && payload.dataUrl && payload.bytes <= 2 * 1024 * 1024) {
              mountThumb(payload.dataUrl);
            }
          })
          .catch(() => {}));
        referenceThumbObserver.observe(btn);
      }

      btn.addEventListener("click", () => {
        if (projectState.snapshot?.projectSessionId !== snap.projectSessionId || projectState.projectSwitching || localState.ai3dBusy) return;
        setSelectedReferenceImage({
          source: "workspace",
          label: item.label,
          workspaceRelPath: item.relPath,
          previewUrl: loadedPreviewUrl,
        });
        setRefPickerOpen(false);
        callbacks.closeStudio3dPopovers?.();
      });
      grid.appendChild(btn);
    }
  }

  function renderReferencePreview(selected: Ai3dReferenceImageSelection | null): void {
    const figure = document.getElementById("studio3d-reference-preview");
    const image = figure?.querySelector("img");
    const caption = figure?.querySelector("figcaption");
    if (!figure || !image || !caption) return;
    const ready = selected && RASTER_PREVIEW_URL_RE.test(selected.previewUrl);
    figure.classList.toggle("has-image", Boolean(ready));
    if (ready) {
      if (image.getAttribute("src") !== selected.previewUrl) image.src = selected.previewUrl;
      caption.textContent = tr("参考图", "Reference image");
    } else {
      image.removeAttribute("src");
      caption.textContent = "";
    }
  }

  function renderReferenceImageUi(): void {
    const emptyEl = document.getElementById("ai-3d-ref-empty");
    const selectedEl = document.getElementById("ai-3d-ref-selected");
    const thumbEl = document.getElementById("ai-3d-ref-thumb") as HTMLImageElement | null;
    const nameEl = document.getElementById("ai-3d-ref-name");
    const modeTagEl = document.getElementById("ai-3d-ref-mode-tag");
    const projectBtn = document.getElementById("btn-ai-3d-ref-project") as HTMLButtonElement | null;
    const localBtn = document.getElementById("btn-ai-3d-ref-local") as HTMLButtonElement | null;
    const clearBtn = document.getElementById("btn-ai-3d-ref-clear") as HTMLButtonElement | null;

    const refToggleBtn = document.getElementById("btn-ai-3d-ref-toggle") as HTMLButtonElement | null;
    if (refToggleBtn) refToggleBtn.disabled = localState.ai3dBusy;
    if (projectBtn) projectBtn.disabled = localState.ai3dBusy || !projectState.snapshot;
    if (localBtn) localBtn.disabled = localState.ai3dBusy;
    if (clearBtn) clearBtn.disabled = localState.ai3dBusy;

    if (!emptyEl || !selectedEl) return;
    const ownsLabel = !callbacks.get3dDockAction && !callbacks.isLocal3dEngineActive?.();
    const selected = selectedRefImage;
    renderReferencePreview(selected);
    if (!selected) {
      emptyEl.classList.remove("hidden");
      selectedEl.classList.add("hidden");
      if (thumbEl) thumbEl.removeAttribute("src");
      if (nameEl) nameEl.textContent = "";
      if (ownsLabel) dom.btnAi3dGenerate.textContent = tt("studio3d.generateBtn");
      return;
    }
    emptyEl.classList.add("hidden");
    selectedEl.classList.remove("hidden");
    if (nameEl) nameEl.textContent = selected.label;
    if (modeTagEl) modeTagEl.textContent = tr("用参考图生成 3D", "Image-to-3D");
    if (thumbEl) {
      if (RASTER_PREVIEW_URL_RE.test(selected.previewUrl)) {
        thumbEl.src = selected.previewUrl;
        thumbEl.classList.remove("hidden");
      } else {
        thumbEl.removeAttribute("src");
        thumbEl.classList.add("hidden");
        const snap = projectState.snapshot;
        const relPath = selected.workspaceRelPath;
        if (snap && relPath && typeof desktop.readWorkspaceMediaAsset === "function") {
          void desktop
            .readWorkspaceMediaAsset({
              projectId: snap.project.projectId,
              projectSessionId: snap.projectSessionId,
              relPath,
            })
            .then((payload) => {
              if (
                payload.kind === "image" &&
                payload.dataUrl && RASTER_PREVIEW_URL_RE.test(payload.dataUrl) &&
                selectedRefImage === selected && !projectState.projectSwitching &&
                projectState.snapshot?.projectSessionId === snap.projectSessionId
              ) {
                selectedRefImage = { ...selectedRefImage, previewUrl: payload.dataUrl };
                renderReferencePreview(selectedRefImage);
                thumbEl.src = payload.dataUrl;
                thumbEl.classList.remove("hidden");
              }
            })
            .catch(() => {});
        }
      }
    }
    if (ownsLabel) {
      dom.btnAi3dGenerate.textContent = tt(isVoxaSelected() ? "studio3d.imageOnly" : "studio3d.generateFromRef");
    }
  }

  function setSelectedReferenceImage(selection: Ai3dReferenceImageSelection | null): void {
    syncSessionScoped3dUi();
    referenceSelectionRevision++;
    selectedRefImage = selection;
    renderReferenceImageUi();
    syncAi3dPromptLimit();
    callbacks.onAi3dReferenceChanged?.();
  }

  function clearSelectedReferenceImage(): void {
    referenceSelectionRevision++;
    selectedRefImage = null;
    const fileInput = document.getElementById("ai-3d-ref-file-input") as HTMLInputElement | null;
    if (fileInput) fileInput.value = "";
    setRefPickerOpen(false);
    renderReferenceImageUi();
    syncAi3dPromptLimit();
    callbacks.onAi3dReferenceChanged?.();
  }

  function collectCategoryButtons(): HTMLButtonElement[] {
    const container = dom.ai3dCategorySeg ?? document.getElementById("ai-3d-category-seg");
    if (!container || typeof container.querySelectorAll !== "function") return [];
    return [...container.querySelectorAll<HTMLButtonElement>("[data-ai3d-category]")];
  }

  function renderCategorySegState(): void {
    const lockedByEdit = Boolean(callbacks.isLocal3dEditing?.());
    for (const btn of collectCategoryButtons()) {
      const cat = normalizeAi3dCategory(btn.dataset.ai3dCategory);
      const active = cat === selectedCategory;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-checked", String(active));
      btn.disabled = localState.ai3dBusy || lockedByEdit;
    }
  }

  function setIntentOverride(override: Model3dIntentManualOverride): Resolved3dAssetIntent {
    manualIntentOverride = override;
    localState.ai3dIntentOverride = override;
    const resolved = resolveCurrentAi3dIntent();
    renderCategorySegState();
    syncAi3dPromptLimit();
    callbacks.onAi3dCategoryChanged?.();
    return resolved;
  }

  function resetIntentOverride(): void {
    manualIntentOverride = "auto";
    localState.ai3dIntentOverride = "auto";
    resolveCurrentAi3dIntent();
    renderCategorySegState();
  }

  function setAi3dCategory(category: Ai3dCategoryPreset): void {
    const normalized = normalizeAi3dCategory(category);
    const mapped: Model3dIntentManualOverride =
      normalized === "character"
        ? "humanoid_tpose"
        : normalized === "vehicle"
          ? "articulated_wheels"
          : "preserve_shape";
    setIntentOverride(mapped);
  }

  function resolveSelectedTargetPolycount(): number {
    return resolveCurrentAi3dIntent().targetPolycount;
  }

  function switchTo3dAiWorkshop(): void {
    const model3dPill = dom.assetsCatPills?.querySelector<HTMLButtonElement>('[data-assets-cat="model3d"]');
    if (model3dPill && !model3dPill.classList.contains("hidden")) {
      model3dPill.click();
    } else {
      localState.assetsCategory = "model3d";
      callbacks.renderAssetsPanel();
    }
  }

  function bindEnhanced3dDockEvents(): void {
    const categoryButtons = collectCategoryButtons();
    for (let idx = 0; idx < categoryButtons.length; idx++) {
      const btn = categoryButtons[idx]!;
      const cat = btn.dataset.ai3dCategory;
      if (cat !== "prop" && cat !== "character" && cat !== "vehicle") continue;
      btn.addEventListener("click", () => {
        if (localState.ai3dBusy) return;
        setAi3dCategory(cat);
      });
      btn.addEventListener("keydown", (ev) => {
        if (localState.ai3dBusy) return;
        if (ev.key !== "ArrowRight" && ev.key !== "ArrowLeft") return;
        ev.preventDefault();
        const delta = ev.key === "ArrowRight" ? 1 : -1;
        const nextBtn = categoryButtons[(idx + delta + categoryButtons.length) % categoryButtons.length];
        const nextCat = nextBtn?.dataset.ai3dCategory;
        if (nextBtn && (nextCat === "prop" || nextCat === "character" || nextCat === "vehicle")) {
          setAi3dCategory(nextCat);
          nextBtn.focus();
        }
      });
    }

    dom.ai3dPromptInput?.addEventListener("input", () => {
      autoGrowAi3dTextarea(dom.ai3dPromptInput);
    });

    document.getElementById("btn-ai-3d-ref-project")?.addEventListener("click", () => {
      const picker = document.getElementById("ai-3d-ref-picker");
      const currentlyHidden = picker?.classList.contains("hidden") ?? true;
      setRefPickerOpen(currentlyHidden);
    });
    document.getElementById("btn-ai-3d-ref-picker-close")?.addEventListener("click", () => {
      setRefPickerOpen(false);
    });
    document.getElementById("btn-ai-3d-ref-clear")?.addEventListener("click", () => {
      clearSelectedReferenceImage();
    });
    document.getElementById("btn-ai-3d-slot-context-clear")?.addEventListener("click", () => {
      activeSlotContext = null;
      renderSlotContextBanner();
    });

    const fileInput = document.getElementById("ai-3d-ref-file-input") as HTMLInputElement | null;
    document.getElementById("btn-ai-3d-ref-local")?.addEventListener("click", () => {
      setRefPickerOpen(false);
      if (typeof desktop.pickLocalImage === "function") {
        const sessionId = projectState.snapshot?.projectSessionId;
        const selectionRevision = ++referenceSelectionRevision;
        void desktop.pickLocalImage().then((picked) => {
          if (
            !picked ||
            picked.canceled ||
            !picked.path ||
            selectionRevision !== referenceSelectionRevision ||
            sessionId !== projectState.snapshot?.projectSessionId ||
            projectState.projectSwitching ||
            localState.ai3dBusy
          ) {
            return;
          }
          if (!/\.(?:png|jpe?g|webp)$/i.test(picked.path)) {
            shell.showToast(tr("仅支持 PNG、JPG 或 WebP 格式的参考图", "Only PNG, JPG, or WebP reference images are supported"));
            return;
          }
          const fileName = picked.path.split(/[\\/]/).pop() || picked.path;
          setSelectedReferenceImage({
            source: "local",
            label: fileName,
            sourceFilePath: picked.path,
            previewUrl: "",
          });
          callbacks.closeStudio3dPopovers?.();
        }).catch(() => {
          shell.showToast(tr("读取参考图失败，请重新选择", "Failed to read reference image. Please select again."));
        });
        return;
      }
      fileInput?.click();
    });
    fileInput?.addEventListener("change", () => {
      syncSessionScoped3dUi();
      const file = fileInput.files?.[0];
      if (!file || projectState.projectSwitching || localState.ai3dBusy) return;
      fileInput.value = "";
      const mime = file.type.toLowerCase();
      if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") {
        shell.showToast(tr("仅支持 PNG、JPG 或 WebP 格式的参考图", "Only PNG, JPG, or WebP reference images are supported"));
        return;
      }
      if (file.size <= 0) {
        shell.showToast(tr("参考图文件无效，请重新选择", "Invalid reference image file. Please select again."));
        return;
      }
      const reader = new FileReader();
      const selectionRevision = ++referenceSelectionRevision;
      const sessionId = projectState.snapshot?.projectSessionId;
      const isCurrentSelection = () => selectionRevision === referenceSelectionRevision &&
        sessionId === projectState.snapshot?.projectSessionId && !projectState.projectSwitching && !localState.ai3dBusy;
      reader.onload = () => {
        void (async () => {
          if (!isCurrentSelection()) return;
          const rawDataUrl = typeof reader.result === "string" ? reader.result : "";
          if (!RASTER_PREVIEW_URL_RE.test(rawDataUrl)) {
            shell.showToast(tr("读取参考图失败，请重新选择", "Failed to read reference image. Please select again."));
            return;
          }
          let dataUrl = rawDataUrl;
          if (file.size > MAX_AI3D_REFERENCE_IMAGE_BYTES || dataUrl.length > MAX_REFERENCE_IMAGE_DATA_URL_CHARS) {
            const compressed = await compressOversizedReferenceImageDataUrl(
              rawDataUrl,
              mime,
              MAX_REFERENCE_IMAGE_DATA_URL_CHARS,
            );
            if (!isCurrentSelection()) return;
            if (!compressed) {
              const limitMb = Math.round(MAX_AI3D_REFERENCE_IMAGE_BYTES / (1024 * 1024));
              shell.showToast(
                tr(
                  `参考图文件过大，请选择 ${limitMb} MB 以内的图片`,
                  `Reference image is too large. Choose an image under ${limitMb} MB.`,
                ),
              );
              return;
            }
            dataUrl = compressed;
          }
          setSelectedReferenceImage({
            source: "local",
            label: file.name,
            dataUrl,
            previewUrl: dataUrl,
          });
          callbacks.closeStudio3dPopovers?.();
        })();
      };
      reader.onerror = () => {
        if (isCurrentSelection()) shell.showToast(tr("读取参考图失败，请重新选择", "Failed to read reference image. Please select again."));
      };
      reader.readAsDataURL(file);
    });

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener(OPEN_3D_AI_GENERATOR_EVENT, (ev: Event) => {
        const detail = (ev as CustomEvent<Open3dAiGeneratorEventDetail>).detail ?? {};
        syncSessionScoped3dUi();
        switchTo3dAiWorkshop();
        if (detail.switchOnly) {
          activeSlotContext = null;
          renderSlotContextBanner();
          return;
        }
        if (detail.slotId && detail.label) {
          activeSlotContext = { slotId: detail.slotId, label: detail.label };
          renderSlotContextBanner();
        }
        if (detail.suggestedPrompt && !dom.ai3dPromptInput.value.trim()) {
          dom.ai3dPromptInput.value = detail.suggestedPrompt;
        }
        autoGrowAi3dTextarea(dom.ai3dPromptInput);
        syncAi3dPromptLimit();
        dom.ai3dPromptInput.focus();
      });
    }

    renderCategorySegState();
    renderReferenceImageUi();
    renderSlotContextBanner();
    autoGrowAi3dTextarea(dom.ai3dPromptInput);
  }

  bindEnhanced3dDockEvents();

  function workshopRequest(scope: keyof typeof localState.requestSeq, sessionId: string | undefined): () => boolean {
    const sequence = ++localState.requestSeq[scope];
    const projectId = projectState.snapshot?.project.projectId;
    return () => !projectState.projectSwitching && localState.requestSeq[scope] === sequence &&
      projectState.snapshot?.projectSessionId === sessionId && projectState.snapshot?.project.projectId === projectId;
  }

  function mediaOperationStorageKey(projectId: string, kind: MediaOperationKind): string {
    return `pressmake.media-operation.${projectId}.${kind}`;
  }

  function readMediaOperationId(projectId: string, kind: MediaOperationKind): string {
    try {
      return window.localStorage.getItem(mediaOperationStorageKey(projectId, kind)) ?? "";
    } catch {
      return "";
    }
  }

  function rememberMediaOperationId(projectId: string, kind: MediaOperationKind, operationId: string): void {
    try {
      window.localStorage.setItem(mediaOperationStorageKey(projectId, kind), operationId);
    } catch {
      // The host still records the operation before making the provider request.
    }
  }

  function readProjectMediaTasks(projectId: string): PersistedMediaTask[] {
    let tasks = readMediaTaskQueue(window.localStorage, projectId);
    let hasQueue = false;
    try {
      hasQueue = window.localStorage.getItem(mediaTaskQueueStorageKey(projectId)) !== null;
    } catch {
      // Restricted storage can have neither a queue nor a legacy ID.
    }
    if (!hasQueue) {
      for (const kind of ["model3d", "sfx", "music"] as const) {
        const legacyId = readMediaOperationId(projectId, kind).trim();
        if (legacyId) {
          tasks = upsertMediaTask(tasks, {
            operationId: legacyId,
            kind,
            label: kind === "model3d"
              ? tr("上次 3D 生成任务", "Previous 3D task")
              : kind === "music"
                ? tr("上次 AI 背景音乐任务", "Previous AI music task")
                : tr("上次 AI 音效任务", "Previous AI SFX task"),
            status: "pending",
          });
        }
      }
      if (tasks.length > 0) {
        writeMediaTaskQueue(window.localStorage, projectId, tasks);
      }
    }
    return tasks;
  }

  function forgetLegacyMediaOperation(projectId: string, task: Pick<PersistedMediaTask, "kind" | "operationId">): void {
    if (readMediaOperationId(projectId, task.kind).trim() !== task.operationId) return;
    try {
      window.localStorage.removeItem(mediaOperationStorageKey(projectId, task.kind));
    } catch {
      // The persisted queue also records that migration has already run.
    }
    const input = task.kind === "model3d" ? dom.ai3dOperationId : dom.aiAudioOperationId;
    if (input && input.value.trim() === task.operationId) input.value = "";
  }

  function readVisibleProjectMediaTasks(projectId: string): PersistedMediaTask[] {
    const tasks = readProjectMediaTasks(projectId);
    const { visibleTasks, obsoleteTasks } = filterVisibleMediaTasks(tasks, localState.collectedMediaOperations);
    if (obsoleteTasks.length > 0) {
      writeMediaTaskQueue(window.localStorage, projectId, visibleTasks);
      for (const task of obsoleteTasks) forgetLegacyMediaOperation(projectId, task);
    }
    return visibleTasks.filter((task) => !(
      task.status === "ready" &&
      (task.kind === "model3d"
        ? task.operationId === localState.ai3dLastPreview?.operationId
        : task.operationId === localState.aiAudioLastPreview?.operationId ||
          (localState.builtinAudioPreview?.projectSessionId === projectState.snapshot?.projectSessionId &&
            task.operationId === localState.builtinAudioPreview?.item.operationId))
    ));
  }

  function trackedMediaOperations(projectId: string) {
    return readProjectMediaTasks(projectId).flatMap(({ kind, operationId }) =>
      MediaOperationIdSchema.safeParse(operationId).success ? [{ kind, operationId }] : [],
    );
  }

  function recordMediaTask(
    projectId: string,
    entry: Omit<PersistedMediaTask, "createdAt" | "updatedAt">,
  ): void {
    const tasks = readProjectMediaTasks(projectId);
    const old = tasks.find((task) => task.kind === entry.kind && task.operationId === entry.operationId);
    if (entry.kind !== "model3d" && (old?.status === "ready" || old?.status === "completed") &&
        (entry.status === "pending" || entry.status === "failed")) return;
    const notice = localState.mediaNotices.get(entry.kind);
    const reconciled = entry.status === "pending" && notice?.operationId === entry.operationId
      ? { ...entry, status: notice.outcome === "completed" ? "ready" as const : "failed" as const }
      : entry;
    const next = upsertMediaTask(tasks, reconciled);
    writeMediaTaskQueue(window.localStorage, projectId, next);
    renderMediaTaskStrips();
  }

  function deleteMediaTask(projectId: string, operationId: string, kind: PersistedMediaTask["kind"]): void {
    const current = readProjectMediaTasks(projectId);
    const next = removeMediaTask(current, operationId, kind);
    writeMediaTaskQueue(window.localStorage, projectId, next);
    forgetLegacyMediaOperation(projectId, { operationId, kind });
    renderMediaTaskStrips();
  }

  function renderTaskStripForContainer(
    container: HTMLElement | null,
    projectId: string | undefined,
    tasks: readonly PersistedMediaTask[],
    onRecover: (task: PersistedMediaTask) => void,
    busy: boolean,
    kindGroup: "model3d" | "audio",
  ): void {
    if (!container) return;
    container.replaceChildren();
    if (!projectId || tasks.length === 0) {
      container.classList.add("hidden");
      return;
    }
    const projectSessionId = projectState.snapshot?.projectSessionId;
    const isCurrent = () => !projectState.projectSwitching && projectState.snapshot?.projectSessionId === projectSessionId &&
      projectState.snapshot?.project.projectId === projectId;
    container.classList.remove("hidden");
    const kindWord = kindGroup === "model3d" ? tr("3D 模型", "3D model") : tr("音频", "audio");
    for (const task of tasks) {
      const row = document.createElement("div");
      row.className = `studio3d-task-row is-${task.status}`;
      row.dataset.taskStatus = task.status;

      const info = document.createElement("div");
      info.className = "studio3d-task-info";

      const cleanLabel = formatPlain3dTaskLabel(task.label);
      const pct = extractMediaTaskProgressPct(task.detail, task.progressPct);

      if (task.status === "pending") {
        const dot = document.createElement("span");
        dot.className = "studio3d-task-spinner";
        dot.setAttribute("aria-hidden", "true");

        const textWrap = document.createElement("div");
        textWrap.className = "studio3d-task-text-wrap";

        const text = document.createElement("span");
        text.className = "studio3d-task-title";
        text.textContent = formatModel3dPendingTaskTitle(kindWord, cleanLabel, task.detail, pct);

        const track = document.createElement("div");
        track.className = "studio3d-task-progress";
        const fill = document.createElement("div");
        fill.className = `studio3d-task-progress-fill${pct !== null ? "" : " is-indeterminate"}`;
        if (pct !== null) {
          fill.style.width = `${Math.max(6, Math.min(100, pct))}%`;
        }
        track.appendChild(fill);
        textWrap.append(text, track);
        info.append(dot, textWrap);

        const actions = document.createElement("div");
        actions.className = "studio3d-task-actions";
        const checkBtn = document.createElement("button");
        checkBtn.type = "button";
        checkBtn.className = "quiet-btn studio3d-task-btn";
        checkBtn.textContent = tr("查看进度", "Check Status");
        checkBtn.disabled = busy;
        checkBtn.addEventListener("click", () => { if (isCurrent()) onRecover(task); });
        actions.appendChild(checkBtn);
        row.append(info, actions);
      } else if (task.status === "ready") {
        const mark = document.createElement("span");
        mark.className = "studio3d-task-ready-mark";
        mark.setAttribute("aria-hidden", "true");
        mark.textContent = "✓";

        const text = document.createElement("span");
        text.className = "studio3d-task-title";
        text.textContent = cleanLabel
          ? tr(`新 ${kindWord}「${cleanLabel}」已生成好`, `New ${kindWord} "${cleanLabel}" is ready`)
          : tr(`新 ${kindWord}已生成好`, `New ${kindWord} is ready`);

        info.append(mark, text);

        const actions = document.createElement("div");
        actions.className = "studio3d-task-actions";

        const importBtn = document.createElement("button");
        importBtn.type = "button";
        importBtn.className = kindGroup === "model3d" ? "outline-btn studio3d-task-btn" : "primary-btn studio3d-task-btn";
        importBtn.textContent = kindGroup === "model3d"
          ? tr("查看结果", "View Result")
          : tr("查看结果", "View Result");
        importBtn.disabled = busy;
        importBtn.addEventListener("click", () => { if (isCurrent()) onRecover(task); });

        const dismissBtn = document.createElement("button");
        dismissBtn.type = "button";
        dismissBtn.className = "quiet-btn studio3d-task-btn";
        dismissBtn.textContent = tr("忽略", "Dismiss");
        dismissBtn.disabled = busy;
        dismissBtn.addEventListener("click", () => deleteMediaTask(projectId, task.operationId, task.kind));

        actions.append(importBtn, dismissBtn);
        row.append(info, actions);
      } else {
        const isConcurrencyBusy = Boolean(
          task.detail && /no_more_concurrent_tasks|active-task limit|排队等待空位|生成通道仍然繁忙|queue is (?:full|still busy)/i.test(task.detail),
        );
        const badge = document.createElement("span");
        badge.className = kindGroup === "model3d" ? "studio3d-task-fault-label" : "secret-badge warn";
        badge.textContent = isConcurrencyBusy ? tr("通道繁忙", "Queue Busy") : tr("未完成", "Incomplete");

        const text = document.createElement("span");
        text.className = "studio3d-task-title";
        text.textContent = kindGroup === "audio" && task.detail
          ? sanitizeWorkshopAudioText(task.detail)
          : isConcurrencyBusy
          ? (cleanLabel
              ? tr(`${kindWord}「${cleanLabel}」排队通道已满，请稍后重试`, `Queue full for ${kindWord} "${cleanLabel}". Retry shortly.`)
              : tr(`${kindWord}排队通道已满，请稍后重试`, `${kindWord} queue is full. Retry shortly.`))
          : (cleanLabel
              ? tr(`${kindWord}「${cleanLabel}」生成未完成`, `Generation incomplete for ${kindWord} "${cleanLabel}"`)
              : tr(`${kindWord}生成未完成`, `${kindWord} generation incomplete`));
        if (task.detail) {
          text.title = isConcurrencyBusy
            ? tr("本次任务已结束，请稍后重新生成", "This task ended. Please regenerate shortly.")
            : task.detail;
        }

        info.append(badge, text);

        const actions = document.createElement("div");
        actions.className = "studio3d-task-actions";

        const retryBtn = document.createElement("button");
        retryBtn.type = "button";
        retryBtn.className = "outline-btn studio3d-task-btn";
        retryBtn.textContent = kindGroup === "audio" && task.detail && /任务状态暂无法确认|cannot be confirmed/i.test(task.detail)
          ? tr("查看原任务结果", "Check Original Task")
          : tr("重新检查", "Recheck");
        retryBtn.disabled = busy;
        retryBtn.addEventListener("click", () => { if (isCurrent()) onRecover(task); });

        const clearBtn = document.createElement("button");
        clearBtn.type = "button";
        clearBtn.className = "quiet-btn studio3d-task-btn";
        clearBtn.textContent = tr("忽略", "Dismiss");
        clearBtn.disabled = busy;
        clearBtn.addEventListener("click", () => deleteMediaTask(projectId, task.operationId, task.kind));

        actions.append(retryBtn, clearBtn);
        row.append(info, actions);
      }

      const taskAudioFailureKind =
        task.kind !== "model3d" && task.status === "failed" && task.detail
          ? classifyWorkshopAudioFailure({ errorMessage: task.detail })
          : null;
      if (
        task.kind !== "model3d" &&
        task.status === "failed" &&
        task.detail &&
        taskAudioFailureKind !== null &&
        shouldShowAudioProviderAction("failed", Boolean(task.providerLabel && /^(?:内置|Built-in)/i.test(task.providerLabel)), taskAudioFailureKind) &&
        /暂不可用|unavailable/i.test(task.detail)
      ) {
        const settingsBtn = document.createElement("button");
        settingsBtn.type = "button";
        settingsBtn.className = "outline-btn studio3d-task-btn";
        settingsBtn.textContent = tr("检查服务商连接", "Check Provider");
        settingsBtn.addEventListener("click", () => {
          if (isCurrent()) void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
        });
        row.appendChild(settingsBtn);
      }
      if (task.kind !== "model3d" && (task.status === "failed" || task.status === "pending") &&
          task.providerLabel && !/^(?:内置|Built-in)/i.test(task.providerLabel)) {
        const kind = task.kind;
        const previewBtn = document.createElement("button");
        previewBtn.type = "button";
        previewBtn.className = "quiet-btn studio3d-task-btn";
        previewBtn.textContent = kind === "music" ? tr("试用内置音乐", "Try Built-in Music") : tr("试用内置音效", "Try Built-in SFX");
        previewBtn.disabled = busy;
        previewBtn.addEventListener("click", () => {
          if (!isCurrent()) return;
          dom.aiAudioKindSelect.value = kind;
          void handleAiAudio(false, task.label, {
            forceBuiltinPreview: {
              originExternalProvider: task.audioSettings?.providerId ?? task.providerLabel!,
              originExternalOperationId: task.operationId,
            },
          });
        });
        row.appendChild(previewBtn);
      }

      container.appendChild(row);
    }
  }

  function renderMediaTaskStrips(): void {
    const projectId = projectState.snapshot?.project.projectId;
    const visibleTasks = projectId ? readVisibleProjectMediaTasks(projectId) : [];
    const model3dTasks = visibleTasks.filter((t) => t.kind === "model3d");
    const audioTasks = visibleTasks.filter((t) => t.kind === "sfx" || t.kind === "music");
    renderTaskStripForContainer(
      document.getElementById("studio3d-task-strip"),
      projectId,
      model3dTasks,
      (task) => {
        if (dom.ai3dOperationId) dom.ai3dOperationId.value = task.operationId;
        void handleAi3d(true, task.label, { operationId: task.operationId });
      },
      localState.ai3dBusy,
      "model3d",
    );
    renderTaskStripForContainer(
      document.getElementById("ai-audio-task-strip"),
      projectId,
      audioTasks,
      (task) => {
        const audioKind = task.kind === "music" ? "music" : "sfx";
        dom.aiAudioKindSelect.value = audioKind;
        dom.aiAudioOperationId.value = task.operationId;
        void handleAiAudio(true, task.label, { resumeTarget: { kind: audioKind, operationId: task.operationId } });
      },
      localState.aiAudioBusy,
      "audio",
    );
    callbacks.renderStudio3dShelf();
    callbacks.renderAudioStudioShelf();
  }

  function aiAudioKind(): "sfx" | "music" {
    return dom.aiAudioKindSelect.value === "music" ? "music" : "sfx";
  }

  function setAiAudioBusy(busy: boolean): void {
    localState.aiAudioBusy = busy;
    dom.aiAudioOperationId.disabled = busy;
    dom.btnAiAudioGenerate.disabled = busy;
    dom.btnAiAudioResume.disabled = busy;
  }

  function syncAiAudioKind(): void {
    localState.requestSeq.audio++;
    setAiAudioBusy(false);
    const music = aiAudioKind() === "music";
    dom.aiAudioDurationInput.min = music ? "3" : "0.5";
    dom.aiAudioDurationInput.max = music ? "180" : "30";
    dom.aiAudioDurationInput.value = music ? "10" : "2.5";
    const projectId = projectState.snapshot?.project.projectId;
    dom.aiAudioOperationId.value = projectId ? readMediaOperationId(projectId, aiAudioKind()) : "";
    dom.aiAudioStatusHint.textContent = "";
    clearAiAudioIntentBanner();
    dom.aiAudioPreviewBox.classList.add("hidden");
    dom.aiAudioPreviewAudio.pause();
    dom.aiAudioPreviewAudio.removeAttribute("src");
    dom.aiAudioPreviewAudio.load();
    dom.aiAudioPreviewMeta.textContent = "";
  }

  function ensureAiAudioIntentBanner(): HTMLElement | null {
    if (typeof document === "undefined") return null;
    const existing = document.getElementById("ai-audio-intent-notice");
    if (existing) return existing;
    const parent =
      document.getElementById("ai-audio-controls-box") ??
      dom.aiAudioStatusHint.parentElement?.parentElement ??
      dom.aiAudioStatusHint.parentElement;
    if (!parent) return null;
    const banner = document.createElement("div");
    banner.id = "ai-audio-intent-notice";
    banner.className = "studio3d-task-row hidden";
    banner.setAttribute("role", "status");
    banner.setAttribute("aria-live", "polite");
    parent.appendChild(banner);
    return banner;
  }

  function clearAiAudioIntentBanner(): void {
    const banner = typeof document !== "undefined" ? document.getElementById("ai-audio-intent-notice") : null;
    if (!banner) return;
    banner.replaceChildren();
    banner.classList.add("hidden");
  }

  function renderAiAudioIntentBanner(params: {
    kind: "sfx" | "music";
    operationId: string;
    outcome: "pending" | "unknown_outcome" | "failed";
    providerId: string;
    providerName: string;
    message: string;
    taskLabel: string;
    canOfferBuiltinPreview: boolean;
    failureKind?: WorkshopAudioFailureKind;
  }): void {
    const banner = ensureAiAudioIntentBanner();
    if (!banner) return;
    const projectSessionId = projectState.snapshot?.projectSessionId;
    const isCurrent = () => !projectState.projectSwitching && projectState.snapshot?.projectSessionId === projectSessionId;
    banner.replaceChildren();
    banner.classList.remove("hidden");
    banner.dataset.audioIntentOutcome = params.outcome;
    banner.dataset.audioOperationId = params.operationId;

    const info = document.createElement("div");
    info.className = "studio3d-task-info";
    const text = document.createElement("span");
    text.className = "studio3d-task-title";
    text.textContent = params.message;
    info.appendChild(text);

    const actions = document.createElement("div");
    actions.className = "studio3d-task-actions";

    const resolvedFailureKind = params.failureKind ?? classifyWorkshopAudioFailure({ userNotice: params.message });
    const showProviderBtn = shouldShowAudioProviderAction(
      params.outcome,
      params.providerId === PROCEDURAL_PROVIDER_ID,
      resolvedFailureKind,
    );
    if (showProviderBtn) {
      const settingsBtn = document.createElement("button");
      settingsBtn.type = "button";
      settingsBtn.className = "outline-btn studio3d-task-btn";
      settingsBtn.dataset.audioNoticeAction = "check-provider";
      settingsBtn.textContent = tr("检查服务商连接", "Check Provider");
      settingsBtn.addEventListener("click", () => {
        if (!isCurrent()) return;
        void context.settings.openAiSettingsModal("providers", undefined, { providerFilter: "audio" });
      });
      actions.appendChild(settingsBtn);
    }

    if (params.outcome === "unknown_outcome" || params.outcome === "pending") {
      const checkTaskBtn = document.createElement("button");
      checkTaskBtn.type = "button";
      checkTaskBtn.className = "outline-btn studio3d-task-btn";
      checkTaskBtn.dataset.audioNoticeAction = "check-original-task";
      checkTaskBtn.textContent = tr("查看原任务结果", "Check Original Task");
      checkTaskBtn.addEventListener("click", () => {
        if (!isCurrent()) return;
        dom.aiAudioKindSelect.value = params.kind;
        dom.aiAudioOperationId.value = params.operationId;
        void handleAiAudio(true, params.taskLabel, { resumeTarget: { kind: params.kind, operationId: params.operationId } });
      });
      actions.appendChild(checkTaskBtn);
    }

    if (params.canOfferBuiltinPreview && params.providerId !== PROCEDURAL_PROVIDER_ID) {
      const previewBtn = document.createElement("button");
      previewBtn.type = "button";
      previewBtn.className = `${showProviderBtn ? "quiet-btn" : "outline-btn"} studio3d-task-btn`;
      previewBtn.dataset.audioNoticeAction = "try-builtin-preview";
      previewBtn.textContent = params.kind === "music" ? tr("试用内置音乐", "Try Built-in Music") : tr("试用内置音效", "Try Built-in SFX");
      previewBtn.addEventListener("click", () => {
        if (!isCurrent()) return;
        dom.aiAudioKindSelect.value = params.kind;
        void handleAiAudio(false, params.taskLabel, {
          forceBuiltinPreview: {
            originExternalProvider: params.providerId,
            originExternalOperationId: params.operationId,
          },
        });
      });
      actions.appendChild(previewBtn);
    }

    banner.append(info, actions);
  }

  function showPendingMediaStatus(
    kind: "model3d" | "sfx" | "music",
    operationId: string,
    result: Parameters<typeof mediaOperationStatus>[0] & {
      provider?: string;
      canOfferBuiltinPreview?: boolean;
      userNotice?: string;
      errorMessage?: string;
      httpStatus?: number;
      providerErrorCode?: string;
      providerErrorCategory?: string;
      reasonCode?: string;
      provenance?: AudioStageProvenance;
    },
  ): void {
    const notice = localState.mediaNotices.get(kind);
    const status = notice?.operationId === operationId && result.outcome === "pending" ? notice : result;
    const element = kind === "model3d" ? dom.ai3dStatusHint : dom.aiAudioStatusHint;
    if (kind !== "model3d" && status.outcome !== "completed") {
      const caps = context.settings?.getEffectiveMediaCapabilities();
      const providerId = "provider" in status && typeof status.provider === "string" ? status.provider : undefined;
      const providerName = resolveWorkshopAudioProviderName(providerId, caps);
      const provenance = "provenance" in status ? status.provenance : undefined;
      const statusUserNotice = "userNotice" in status && typeof status.userNotice === "string" ? status.userNotice : undefined;
      const statusErrorMessage = "errorMessage" in status && typeof status.errorMessage === "string" ? status.errorMessage : undefined;
      const resolvedHttpStatus = status.httpStatus ?? provenance?.httpStatus;
      const resolvedErrorCode = status.providerErrorCode ?? provenance?.providerErrorCode;
      const resolvedErrorCategory = status.providerErrorCategory ?? provenance?.providerErrorCategory;
      const resolvedReasonCode = status.reasonCode ?? provenance?.reasonCode;
      const failureMeta: WorkshopAudioFailureMeta = {
        ...(statusUserNotice ? { userNotice: statusUserNotice } : {}),
        ...(statusErrorMessage ? { errorMessage: statusErrorMessage } : {}),
        ...(resolvedHttpStatus !== undefined ? { httpStatus: resolvedHttpStatus } : {}),
        ...(resolvedErrorCode ? { providerErrorCode: resolvedErrorCode } : {}),
        ...(resolvedErrorCategory ? { providerErrorCategory: resolvedErrorCategory } : {}),
        ...(resolvedReasonCode ? { reasonCode: resolvedReasonCode } : {}),
      };
      const outcome = status.outcome === "pending" ? "pending" : status.outcome === "unknown_outcome" ? "unknown_outcome" : "failed";
      const failureKind = classifyWorkshopAudioFailure(failureMeta);
      const copy = formatWorkshopAudioNoticeCopy({
        kind,
        outcome,
        ...(providerId ? { providerId } : {}),
        providerName,
        ...failureMeta,
      });
      if (element) element.textContent = copy;
      const canOffer =
        ("canOfferBuiltinPreview" in status ? status.canOfferBuiltinPreview : undefined) ??
        (providerId !== PROCEDURAL_PROVIDER_ID);
      renderAiAudioIntentBanner({
        kind,
        operationId,
        outcome,
        providerId: providerId ?? "external-audio",
        providerName,
        message: copy,
        taskLabel: dom.aiAudioPromptInput.value.trim() || (kind === "music" ? tr("AI 背景音乐", "AI Music") : tr("AI 音效", "AI SFX")),
        canOfferBuiltinPreview: Boolean(canOffer),
        failureKind,
      });
      return;
    }
    if (element) {
      element.textContent = status.outcome === "completed"
        ? (kind === "model3d"
            ? tr("新 3D 模型已生成好，点击「查看结果」即可预览", "New 3D model is ready — click View Result to preview")
            : tr("新音频已生成好，点击「查看结果」即可试听", "New audio is ready — click View Result to audition"))
        : mediaOperationStatus(status);
    }
  }

  const audioNoticeVersions = new Map<string, number>();
  function handleMediaJobReadyNotice(notice: WorkbenchMediaJobReadyNotice): void {
    const snap = projectState.snapshot;
    if (
      !snap ||
      projectState.projectSwitching ||
      notice.projectId !== snap.project.projectId ||
      notice.projectSessionId !== snap.projectSessionId
    ) {
      return;
    }
    if ((notice.kind === "sfx" || notice.kind === "music") &&
        !acceptAudioJobReadyNotice(audioNoticeVersions, notice)) return;
    const regeneration = audioRegenResumes.get(localState);
    if (notice.operationId === regeneration?.operationId && notice.kind === regeneration.kind) {
      void regeneration.resume();
      return;
    }
    if (notice.kind === "model3d" || notice.kind === "sfx" || notice.kind === "music") {
      const normalizedOutput = notice.outputPath ? normalizeWorkshopRelPath(notice.outputPath) : "";
      const input = notice.kind === "model3d" ? dom.ai3dOperationId : dom.aiAudioOperationId;

      const nextStatus = notice.outcome === "completed" ? "ready" : "failed";
      const existingTask = readProjectMediaTasks(snap.project.projectId).find(
        (t) => t.operationId === notice.operationId && t.kind === notice.kind,
      );
      if (notice.kind !== "model3d" && nextStatus === "failed" &&
          (existingTask?.status === "ready" || existingTask?.status === "completed")) return;
      if (input && input.value.trim() === notice.operationId && (notice.kind === "model3d" || notice.kind === aiAudioKind())) {
        localState.mediaNotices.set(notice.kind, notice);
      }
      const fallbackLabel =
        notice.kind === "model3d"
          ? tr("新 3D 模型", "New 3D Model")
          : notice.kind === "music"
            ? tr("新背景音乐", "New Background Music")
            : tr("新游戏音效", "New Game SFX");
      const isExistingBuiltinPreview = Boolean(existingTask?.providerLabel && /^(?:内置试听|Built-in Preview)/i.test(existingTask.providerLabel));
      const audioNoticeCopy =
        notice.kind === "sfx" || notice.kind === "music"
          ? notice.outcome === "completed" && isExistingBuiltinPreview
            ? existingTask!.providerLabel
            : formatWorkshopAudioNoticeCopy({
              kind: notice.kind,
              outcome: notice.outcome,
              providerId: notice.provider,
              providerName: resolveWorkshopAudioProviderName(notice.provider, context.settings?.getEffectiveMediaCapabilities()),
              ...(notice.errorMessage ? { errorMessage: notice.errorMessage } : {}),
              ...(notice.httpStatus !== undefined ? { httpStatus: notice.httpStatus } : {}),
              ...(notice.providerErrorCode ? { providerErrorCode: notice.providerErrorCode } : {}),
              ...(notice.providerErrorCategory ? { providerErrorCategory: notice.providerErrorCategory } : {}),
              ...(notice.reasonCode ? { reasonCode: notice.reasonCode } : {}),
            })
          : undefined;
      recordMediaTask(snap.project.projectId, {
        operationId: notice.operationId,
        kind: notice.kind,
        label: existingTask?.label ?? fallbackLabel,
        status: nextStatus,
        ...(normalizedOutput ? { outputPath: normalizedOutput } : {}),
        ...(notice.kind !== "model3d" ? {
          providerLabel: isExistingBuiltinPreview
            ? existingTask!.providerLabel
            : resolveWorkshopAudioProviderName(notice.provider, context.settings?.getEffectiveMediaCapabilities()),
        } : {}),
        ...(audioNoticeCopy
          ? { detail: audioNoticeCopy }
          : notice.errorMessage
            ? { detail: sanitizeWorkshopAudioText(notice.errorMessage) }
            : {}),
      });
      if (notice.outcome === "completed") {
        void callbacks.refreshWorkspaceMediaSection().then(() => {
          if (projectState.snapshot?.projectSessionId !== notice.projectSessionId ||
            !readVisibleProjectMediaTasks(notice.projectId).some((task) =>
              task.kind === notice.kind && task.operationId === notice.operationId && task.status === "ready")) return;
          shell.showToast(
            notice.kind === "model3d"
              ? tr("新 3D 模型已生成好，点击「查看结果」即可查看", "New 3D model ready — click View Result to inspect")
              : tr("新音频已生成好，点击「查看结果」即可试听", "New audio ready — click View Result to audition"),
            3200,
          );
        });
      }
    }
    if (
      (notice.kind === "model3d" && dom.ai3dOperationId?.value.trim() === notice.operationId) ||
      (notice.kind === aiAudioKind() && dom.aiAudioOperationId.value.trim() === notice.operationId)
    ) {
      localState.mediaNotices.set(notice.kind, notice);
      showPendingMediaStatus(notice.kind, notice.operationId, notice);
    }
  }

  async function handleAiAudio(
    resume: boolean,
    taskLabelOverride?: string,
    opts?: HandleAiAudioOptions,
  ): Promise<void> {
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || localState.aiAudioBusy) return;
    const kind = resume && opts?.resumeTarget ? opts.resumeTarget.kind : aiAudioKind();
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const generate = kind === "music" ? desktop.generateMusicAsset : desktop.generateSfxAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast(tr("当前宿主不支持此音频操作", "This audio operation is unavailable in this host"));
      return;
    }
    const forcePreview = !resume ? opts?.forceBuiltinPreview : undefined;
    const originSettings = forcePreview
      ? readProjectMediaTasks(projectId).find((task) => task.kind === kind && task.operationId === forcePreview.originExternalOperationId)?.audioSettings
      : undefined;
    const prompt = originSettings?.prompt ?? (dom.aiAudioPromptInput.value.trim() ||
      (forcePreview ? (taskLabelOverride?.trim() || (kind === "music" ? tr("游戏背景音乐试听", "Game BGM preview") : tr("游戏音效试听", "Game SFX preview"))) : ""));
    if (!resume && !prompt) {
      shell.showToast(tr("请先输入音效或音乐提示词", "Enter an SFX or music prompt first"));
      return;
    }
    const duration = dom.aiAudioDurationInput;
    const durationSec = originSettings?.durationSec ?? (forcePreview || duration.value === "" ? (kind === "music" ? 10 : 2.5) : duration.valueAsNumber);
    const minDuration = kind === "music" ? 3 : 0.5;
    const maxDuration = kind === "music" ? 180 : 30;
    if (!resume && (!Number.isFinite(durationSec) || durationSec < minDuration || durationSec > maxDuration)) {
      shell.showToast(tr(`时长须为 ${minDuration}–${maxDuration} 秒`, `Duration must be ${minDuration}–${maxDuration}s`));
      return;
    }
    const isCurrent = workshopRequest("audio", projectSessionId);
    let rawOperationId: string;
    try {
      rawOperationId = resume
        ? (opts?.resumeTarget?.operationId ?? dom.aiAudioOperationId.value)
        : forcePreview
          ? await builtinPreviewOperationId(projectSessionId, forcePreview.originExternalOperationId)
          : allocateFreshAudioOperationId(dom.aiAudioOperationId.value);
    } catch {
      if (isCurrent()) shell.showToast(tr("无法创建内置试听任务，请重试。", "Could not start built-in preview task. Please retry."));
      return;
    }
    if (!isCurrent()) return;
    const id = MediaOperationIdSchema.safeParse(rawOperationId);
    if (!id.success) {
      shell.showToast(tr("请输入有效的音频任务 ID", "Enter a valid audio operation ID"));
      return;
    }
    const operationId = id.data;
    const priorTask = readProjectMediaTasks(projectId).find((task) => task.kind === kind && task.operationId === operationId);
    const shouldRecover = resume || (forcePreview && priorTask && priorTask.status !== "failed" && !!recover);
    const regeneration = audioRegenResumes.get(localState);
    if (resume && operationId === regeneration?.operationId && kind === regeneration.kind) {
      await regeneration.resume();
      return;
    }
    const caps = context.settings?.getEffectiveMediaCapabilities();
    const intent: WorkshopResolvedAudioIntent = forcePreview
      ? {
          providerId: PROCEDURAL_PROVIDER_ID,
          model: kind === "music" ? "procedural-bgm" : "procedural-sfx",
          providerName: tr("内置音频", "Built-in Audio"),
          isExternal: false,
          isUnavailable: false,
        }
      : resume
        ? {
            ...(priorTask?.audioSettings?.providerId ? { providerId: priorTask.audioSettings.providerId } : {}),
            ...(priorTask?.audioSettings?.model ? { model: priorTask.audioSettings.model } : {}),
            providerName: priorTask?.providerLabel || tr("外部音频服务商", "External Audio Provider"),
            isExternal: false,
            isUnavailable: false,
          }
        : resolveWorkshopAudioIntent(caps, kind);
    const originExternalProviderName = forcePreview
      ? resolveWorkshopAudioProviderName(forcePreview.originExternalProvider, caps)
      : undefined;
    const taskLabel = resume
      ? (taskLabelOverride || priorTask?.label || (kind === "music" ? tr("AI 背景音乐", "AI Music") : tr("AI 音效", "AI SFX")))
      : (taskLabelOverride || prompt || (kind === "music" ? tr("AI 背景音乐", "AI Music") : tr("AI 音效", "AI SFX")));
    const loop = originSettings?.loop ?? dom.aiAudioLoopCheck.checked;
    const audioSettings: AudioGenerationSettings | undefined = shouldRecover
      ? priorTask?.audioSettings
      : {
          prompt,
          durationSec,
          loop,
          ...(intent.providerId ? { providerId: intent.providerId } : {}),
          ...(intent.model ? { model: intent.model } : {}),
        };
    if (!forcePreview) {
      rememberMediaOperationId(projectId, kind, operationId);
      dom.aiAudioOperationId.value = operationId;
    }
    localState.mediaNotices.delete(kind);
    if (!forcePreview) {
      clearAiAudioIntentBanner();
    }
    setAiAudioBusy(true);
    if (!resume) {
      recordMediaTask(projectId, {
        operationId,
        kind,
        label: forcePreview ? tr(`${taskLabel}（内置试听）`, `${taskLabel} (Built-in Preview)`) : taskLabel,
        status: "pending",
        providerLabel: originExternalProviderName
          ? tr(`内置试听 · 原 ${originExternalProviderName} 任务未完成`, `Built-in Preview · Original ${originExternalProviderName} job unfinished`)
          : intent.providerName,
        ...(audioSettings ? { audioSettings } : {}),
      });
    }
    const capLabel = kind === "music" ? tr("音乐", "music") : tr("音效", "SFX");
    dom.aiAudioStatusHint.textContent = resume
      ? tr("正在读取任务结果…", "Loading task result…")
      : forcePreview
        ? tr(`正在生成内置试听${capLabel}。`, `Generating built-in preview ${capLabel}…`)
        : kind === "music"
          ? tr("正在生成 AI 背景音乐…", "Generating AI background music…")
          : tr("正在生成 AI 音效…", "Generating AI SFX…");
    try {
      const session = { projectId, projectSessionId };
      let res: ExtendedAudioOutcome | null = null;
      if (shouldRecover) {
        const recovered = await recover!({ ...session, kind, operationId, waitSeconds: 0 });
        res = (recovered.kind === kind ? recovered.result : null) as ExtendedAudioOutcome | null;
      } else {
        res = (await generate!({
          ...session,
          idempotencyKey: operationId,
          prompt,
          durationSec,
          loop,
          waitSeconds: forcePreview ? 5 : 0,
          ...(intent.providerId ? { providerId: intent.providerId } : {}),
          ...(intent.model ? { model: intent.model } : {}),
          ...(kind === "music" ? { instrumental: loop } : {}),
          ...(forcePreview ? { retainForAdoption: true } : {}),
        })) as ExtendedAudioOutcome | null;
      }
      if (!isCurrent() || !res) return;
      const readyNotice = localState.mediaNotices.get(kind);
      if (res.outcome === "pending" && readyNotice?.operationId === operationId) {
        showPendingMediaStatus(kind, operationId, readyNotice);
        return;
      }
      const resolvedProviderId = res.provider || intent.providerId;
      const resolvedModel = res.model || intent.model;
      const resolvedProviderName = resolveWorkshopAudioProviderName(resolvedProviderId, caps);
      const original: AudioGenerationSettings | undefined = audioSettings
        ? {
            ...audioSettings,
            ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
            ...(resolvedModel ? { model: resolvedModel } : {}),
          }
        : undefined;
      if (res.outcome !== "completed") {
        const resHttpStatus = res.httpStatus ?? res.provenance?.httpStatus;
        const resErrorCode = res.providerErrorCode ?? res.provenance?.providerErrorCode;
        const resErrorCategory = res.providerErrorCategory ?? res.provenance?.providerErrorCategory;
        const resReasonCode = res.reasonCode ?? res.provenance?.reasonCode;
        const resErrorMeta: WorkshopAudioFailureMeta = {
          ...(res.userNotice ? { userNotice: res.userNotice } : {}),
          ...("errorMessage" in res && typeof res.errorMessage === "string" ? { errorMessage: res.errorMessage } : {}),
          ...(resHttpStatus !== undefined ? { httpStatus: resHttpStatus } : {}),
          ...(resErrorCode ? { providerErrorCode: resErrorCode } : {}),
          ...(resErrorCategory ? { providerErrorCategory: resErrorCategory } : {}),
          ...(resReasonCode ? { reasonCode: resReasonCode } : {}),
        };
        const noticeCopy = formatWorkshopAudioNoticeCopy({
          kind,
          outcome: res.outcome === "pending" ? "pending" : res.outcome === "unknown_outcome" ? "unknown_outcome" : "failed",
          ...(resolvedProviderId ? { providerId: resolvedProviderId } : {}),
          providerName: resolvedProviderName,
          ...resErrorMeta,
        });
        recordMediaTask(projectId, {
          operationId,
          kind,
          label: taskLabel,
          status: res.outcome === "pending" ? "pending" : "failed",
          providerLabel: resolvedProviderName,
          detail: noticeCopy,
          ...(original ? { audioSettings: original } : {}),
        });
        if (forcePreview) {
          dom.aiAudioStatusHint.textContent = noticeCopy;
          return;
        }
        showPendingMediaStatus(kind, operationId, {
          ...res,
          ...resErrorMeta,
          ...(resolvedProviderId ? { provider: resolvedProviderId } : {}),
          userNotice: noticeCopy,
          canOfferBuiltinPreview: res.canOfferBuiltinPreview ?? (resolvedProviderId !== PROCEDURAL_PROVIDER_ID),
        });
        return;
      }
      if (!forcePreview) {
        clearAiAudioIntentBanner();
      }
      const aiAudioDataUrl = `data:${res.mediaType};base64,${res.bytesBase64}`;
      dom.aiAudioPreviewAudio.src = aiAudioDataUrl;
      dom.aiAudioPreviewAudio.classList.remove("hidden");
      const isBuiltinResult = res.provider === PROCEDURAL_PROVIDER_ID || res.provenance?.actualSource === "built-in";
      const preview = isBuiltinResult && (Boolean(forcePreview) || res.provenance?.state === "fallback_preview");
      const originProvider = res.provenance?.originExternalProvider ?? forcePreview?.originExternalProvider;
      const originOperation = res.provenance?.originExternalOperationId ?? forcePreview?.originExternalOperationId;
      const originProviderName = originExternalProviderName ?? (originProvider ? resolveWorkshopAudioProviderName(originProvider, caps) : undefined);
      const badgeLabel = isBuiltinResult
        ? preview && originProviderName
          ? tr(`内置试听 · 原 ${originProviderName} 任务未完成`, `Built-in Preview · Original ${originProviderName} job unfinished`)
          : tr("内置音频", "Built-in Audio")
        : tr(`${resolvedProviderName} · 已生成`, `${resolvedProviderName} · Generated`);
      const budget = res.budget ? ` · ${res.budget.kb.toFixed(1)} KB (${res.budget.budgetStatus})` : "";
      const aiAudioMetaText = `${badgeLabel} · ${sanitizeWorkshopAudioText(res.model)} · ${res.durationSec.toFixed(1)}s${budget}`;
      dom.aiAudioPreviewMeta.textContent = aiAudioMetaText;
      dom.aiAudioPreviewBox.classList.add("hidden");
      dom.aiAudioStatusHint.textContent = formatWorkshopAudioNoticeCopy({
        kind,
        outcome: "completed",
        providerId: res.provider,
        providerName: resolvedProviderName,
        model: res.model,
        durationSec: res.durationSec,
        ...(originProviderName ? { originExternalProviderName: originProviderName } : {}),
      });
      const provenance: AudioStageProvenance = {
        capability: kind,
        requestedProvider: res.provenance?.requestedProvider ?? intent.providerId ?? res.provider,
        actualProvider: res.provider,
        actualProviderName: resolvedProviderName,
        actualModel: res.model,
        actualSource: isBuiltinResult ? "built-in" : "external",
        state: preview ? "fallback_preview" : "verified",
        ...(res.reasonCode ? { reasonCode: res.reasonCode } : {}),
        badgeLabel,
        ...(originProvider ? { originExternalProvider: originProvider } : {}),
        ...(originProviderName ? { originExternalProviderName: originProviderName } : {}),
        ...(originOperation ? { originExternalOperationId: originOperation } : {}),
      };
      const aiAudioStageItem: AudioStageItem = {
        key: preview ? `mem:ai-audio-preview:${operationId}` : "mem:ai-audio",
        title: (taskLabel.slice(0, 24) || (kind === "music" ? tr("AI 背景音乐", "AI Music") : tr("AI 音效", "AI SFX"))),
        operationId,
        dataUrl: aiAudioDataUrl,
        durationSec: res.durationSec,
        meta: aiAudioMetaText,
        sourceKind: "ai-audio",
        provenance,
      };
      if (original) rememberAudioRegenMeta(localState, operationId, {
        ...original,
        providerId: res.provider,
        model: res.model,
        sourceKind: "ai-audio",
        kind,
      });
      if (preview) localState.builtinAudioPreview = { projectSessionId, item: aiAudioStageItem };
      else localState.aiAudioLastPreview = aiAudioStageItem;
      void callbacks.loadAudioIntoWaveformStage(aiAudioStageItem, { autoPlay: false });
      recordMediaTask(projectId, {
        operationId,
        kind,
        label: forcePreview ? tr(`${taskLabel}（内置试听）`, `${taskLabel} (Built-in Preview)`) : taskLabel,
        status: "ready",
        providerLabel: badgeLabel,
        detail: `${badgeLabel} · ${res.durationSec.toFixed(1)}s`,
        ...(original ? { audioSettings: original } : {}),
      });
    } catch {
      if (isCurrent()) {
        const providerId = priorTask?.audioSettings?.providerId ?? intent.providerId ?? "external-audio";
        const providerName = priorTask?.providerLabel ?? intent.providerName;
        const noticeCopy = formatWorkshopAudioNoticeCopy({
          kind,
          outcome: "failed",
          providerId,
          providerName,
        });
        dom.aiAudioStatusHint.textContent = noticeCopy;
        renderAiAudioIntentBanner({
          kind,
          operationId,
          outcome: "failed",
          providerId,
          providerName,
          message: noticeCopy,
          taskLabel,
          canOfferBuiltinPreview: providerId !== PROCEDURAL_PROVIDER_ID,
        });
        if (!shouldRecover) {
          recordMediaTask(projectId, {
            operationId,
            kind,
            label: taskLabel,
            status: "failed",
            providerLabel: providerName,
            detail: noticeCopy,
            ...(audioSettings ? { audioSettings } : {}),
          });
        }
      }
    } finally {
      if (isCurrent()) {
        setAiAudioBusy(false);
        renderMediaTaskStrips();
      }
    }
  }

  function tryGetMediaCapabilities() {
    try {
      return context.settings?.getEffectiveMediaCapabilities?.() ?? null;
    } catch {
      return null;
    }
  }

  function isVoxaSelected(): boolean {
    return resolveDefaultTextured3dModel(tryGetMediaCapabilities())?.protocol === "voxa-3d-mcp";
  }

  function isAutoRefImageActive(): boolean {
    const caps = tryGetMediaCapabilities();
    return Boolean(caps && isVoxaSelected() && !selectedRefImage && caps.imageAvailable);
  }

  function currentModel3dPromptLimit(): number {
    const isVoxa = isVoxaSelected();
    const baseMax = isVoxa ? MAX_VOXA_PROMPT_CHARS : MAX_WORKBENCH_MODEL3D_PROMPT_CHARS;
    if (!isVoxa) return baseMax;
    const intent = resolveCurrentAi3dIntent();
    return getModel3dUserPromptBudget({
      mode: selectedRefImage ? "image-to-3d" : "text-to-3d",
      assetProfile: intent.assetProfile,
      ...(intent.pose === "t-pose" ? { posePreset: "t-pose" as const } : {}),
      maxChars: baseMax,
      includeVehicleClause: true,
    });
  }

  function syncAi3dPromptLimit(): boolean {
    syncSessionScoped3dUi();
    renderCategorySegState();
    autoGrowAi3dTextarea(dom.ai3dPromptInput);
    const isLocal = Boolean(callbacks.isLocal3dEngineActive?.());
    const action = callbacks.get3dDockAction?.() ?? "generate";
    const isVoxa = action === "generate" && !isLocal && isVoxaSelected();
    const imageOnly = isVoxa && Boolean(selectedRefImage);
    const limit = isLocal
      ? (callbacks.getLocal3dPromptMaxChars?.() ?? 8000)
      : currentModel3dPromptLimit();
    const rawPrompt = dom.ai3dPromptInput.value.trim();
    const tooLong = action === "generate" && !imageOnly && rawPrompt.length > limit;
    const nearLimit = action === "generate" && !imageOnly && rawPrompt.length >= Math.floor(limit * 0.85);
    const busy = isLocal ? Boolean(callbacks.isLocal3dBusy?.()) : localState.ai3dBusy;
    const paramsOnly = isLocal && Boolean(callbacks.isLocal3dParamsOnly?.());
    dom.ai3dPromptInput.disabled = imageOnly || busy || paramsOnly;
    dom.ai3dPromptLimit.hidden = !(imageOnly || nearLimit || tooLong);
    dom.ai3dPromptLimit.classList.toggle("is-over-limit", tooLong);
    dom.ai3dPromptLimit.textContent = imageOnly
      ? tr("仅按参考图生成（文字草稿已保留）", "Image-only generation (text draft preserved)")
      : tooLong
        ? `${rawPrompt.length}/${limit}${tr(" · 超出上限", " · Over limit")}`
        : `${rawPrompt.length}/${limit}`;
    if (tooLong) dom.ai3dPromptInput.setAttribute("aria-invalid", "true");
    else dom.ai3dPromptInput.removeAttribute("aria-invalid");
    dom.btnAi3dGenerate.disabled = busy || tooLong || paramsOnly || action === "checking";
    return tooLong;
  }

  function setAi3dBusy(busy: boolean): void {
    syncSessionScoped3dUi();
    localState.ai3dBusy = busy;
    if (dom.ai3dOperationId) dom.ai3dOperationId.disabled = busy;
    renderCategorySegState();
    renderReferenceImageUi();
    syncAi3dPromptLimit();
    if (dom.btnAi3dResume) dom.btnAi3dResume.disabled = busy;
  }

  async function handleAi3d(resume: boolean, taskLabelOverride?: string, opts?: HandleAi3dOptions): Promise<void> {
    syncSessionScoped3dUi();
    const snap = projectState.snapshot;
    if (!snap || projectState.projectSwitching || localState.ai3dBusy) return;
    if (!resume && (!context.settings.getEffectiveMediaCapabilities().model3dAvailable ||
        (callbacks.get3dDockAction && callbacks.get3dDockAction() !== "generate"))) {
      if (callbacks.on3dUnavailable) callbacks.on3dUnavailable();
      else if (dom.ai3dStatusHint) dom.ai3dStatusHint.textContent = tt("studio3d.unavailable");
      return;
    }
    const generate = desktop.generateModel3dAsset;
    const recover = desktop.resumeMediaOperation;
    if ((resume && !recover) || (!resume && !generate)) {
      shell.showToast(tr("当前宿主不支持此 3D 操作", "This 3D operation is unavailable in this host"));
      return;
    }
    const reference = selectedRefImage;
    const hasRefImage = Boolean(reference);
    const imageOnly = hasRefImage && isVoxaSelected();
    const rawPrompt = imageOnly ? "" : dom.ai3dPromptInput.value.trim();
    if (!resume && !rawPrompt && !hasRefImage) {
      shell.showToast(tr("请先输入 3D 模型描述，或选择一张参考图", "Describe the 3D model or pick a reference image first"));
      dom.ai3dPromptInput.focus();
      return;
    }
    if (!resume && syncAi3dPromptLimit()) return;
    const rawOpId = resume ? (opts?.operationId ?? dom.ai3dOperationId?.value ?? "") : crypto.randomUUID();
    const id = MediaOperationIdSchema.safeParse(rawOpId);
    if (!id.success) {
      shell.showToast(tr("请输入有效的 3D 任务 ID", "Enter a valid 3D operation ID"));
      return;
    }
    const projectId = snap.project.projectId;
    const projectSessionId = snap.projectSessionId;
    const isCurrent = workshopRequest("model3d", projectSessionId);
    const operationId = id.data;
    const priorTask = readProjectMediaTasks(projectId).find((task) => task.kind === "model3d" && task.operationId === operationId);
    const resolvedIntent = resolveCurrentAi3dIntent(rawPrompt);
    const panelAssetProfile = resolvedIntent.assetProfile;
    const taskLabel = resume
      ? (taskLabelOverride || priorTask?.label || tr("AI 3D 模型", "AI 3D Model"))
      : (taskLabelOverride || rawPrompt || (selectedRefImage ? tr(`参考图 · ${selectedRefImage.label}`, `Ref · ${selectedRefImage.label}`) : tr("AI 3D 模型", "AI 3D Model")));
    rememberMediaOperationId(projectId, "model3d", operationId);
    if (dom.ai3dOperationId) dom.ai3dOperationId.value = operationId;
    localState.mediaNotices.delete("model3d");
    setAi3dBusy(true);
    if (!resume) {
      recordMediaTask(projectId, {
        operationId,
        kind: "model3d",
        label: taskLabel,
        status: "pending",
        assetProfile: panelAssetProfile,
      });
    }
    if (dom.ai3dStatusHint) {
      dom.ai3dStatusHint.textContent = resume
        ? tr("正在读取 3D 任务结果…", "Loading 3D task result…")
        : hasRefImage
          ? tr("正在用参考图生成 3D 模型…", "Generating 3D model from reference image…")
          : isAutoRefImageActive()
            ? tr("正在生成 3D 概念参考图…", "Generating 3D concept reference image…")
            : tr("正在生成 3D 模型…", "Generating 3D model…");
    }
    try {
      const session = { projectId, projectSessionId };
      let res: Awaited<ReturnType<NonNullable<typeof generate>>> | null = null;
      let resolvedAssetProfile: GlbRuntimeProfile | undefined = resume
        ? asGlbRuntimeProfile(priorTask?.assetProfile)
        : panelAssetProfile;
      if (resume) {
        // Resume strictly observes/polls by original kind/operationId without sending current UI panel assetProfile.
        const recovered = await recover!({ ...session, kind: "model3d", operationId, waitSeconds: 0 });
        if (!isCurrent()) return;
        if (recovered.kind === "model3d") {
          res = recovered.result;
          resolvedAssetProfile =
            readRecoveredCollectionAssetProfile(recovered) ??
            (res.outcome === "completed" ? asGlbRuntimeProfile(res.readiness?.profile) : undefined) ??
            asGlbRuntimeProfile(priorTask?.assetProfile);
        }
      } else {
        const texturedModel = resolveDefaultTextured3dModel(
          context.settings.getEffectiveMediaCapabilities(),
        );
        const generatePayload = buildAi3dGeneratePayload({
          projectId,
          projectSessionId,
          idempotencyKey: operationId,
          rawPrompt,
          resolvedIntent,
          category: resolvedIntent.mappedCategory,
          activePresets: imageOnly ? [] : resolvePresetsFor3dIntent(resolvedIntent),
          maxPromptChars: currentModel3dPromptLimit(),
          referenceImage: reference,
          assetProfile: resolvedIntent.assetProfile,
          ...(resolvedIntent.pose === "t-pose" && !reference ? { posePreset: "t-pose" as const } : {}),
          ...(texturedModel
            ? { providerId: texturedModel.providerId, modelId: texturedModel.modelId }
            : {}),
          targetPolycount: resolvedIntent.targetPolycount,
          assetTier: resolvedIntent.assetTier,
          pbr: true,
          waitSeconds: 0,
        });
        res = await generate!(generatePayload);
      }
      if (!isCurrent() || !res) return;
      if (res.outcome !== "completed") {
        const progressPct =
          "progressPct" in res && typeof res.progressPct === "number" && Number.isFinite(res.progressPct)
            ? Math.max(0, Math.min(100, Math.round(res.progressPct)))
            : undefined;
        recordMediaTask(projectId, {
          operationId,
          kind: "model3d",
          label: taskLabel,
          status: res.outcome === "pending" ? "pending" : "failed",
          detail: mediaOperationStatus(res),
          ...(resolvedAssetProfile ? { assetProfile: resolvedAssetProfile } : {}),
          ...(progressPct !== undefined ? { progressPct } : {}),
        });
        showPendingMediaStatus("model3d", operationId, res);
        return;
      }
      const meta = formatBytes(res.bytes);
      const r = res.readiness;
      if (r) {
        const reasons: Record<(typeof r.issues)[number], string> = {
          "not-self-contained": tr("依赖外部资源或文件不完整", "depends on external files or incomplete"),
          "no-drawable-geometry": tr("没有可显示的模型结构", "no renderable geometry"),
          "triangle-budget": tr("面数偏高，建议简化后使用", "high triangle count; simplify recommended"),
          "byte-budget": tr("文件体积偏大", "file size exceeds budget"),
          "texture-dimension-budget": tr("贴图尺寸偏大", "texture dimensions exceed budget"),
          "missing-humanoid-rig": tr("未检测到可用人体骨骼", "missing humanoid rig"),
          "missing-independent-wheels": tr("未检测到独立车轮结构", "missing independent wheels"),
          "unverified-compressed-geometry": tr("包含压缩网格，需要进一步转换", "compressed mesh requires conversion"),
          "invalid-skinning": tr("骨骼绑定或权重有误", "invalid skinning or weights"),
          "unsupported-skinning-influences": tr("请将每个顶点限制为最多四个骨骼权重后重新导出", "limit each vertex to at most 4 bone weights and re-export"),
        };
        const stats = tr(
          `${r.actual.triangles.toLocaleString("zh-CN")} 面 · ${formatBytes(r.actual.bytes)}`,
          `${r.actual.triangles.toLocaleString(getActiveWorkbenchLocale())} tris · ${formatBytes(r.actual.bytes)}`,
        );
        if (dom.ai3dStatusHint) {
          dom.ai3dStatusHint.textContent = r.status === "source-only"
            ? tr(
                `已生成 · 仅作源模型（${r.issues.map(issue => reasons[issue] ?? issue).join("、")}） · ${stats}`,
                `Generated · Source only (${r.issues.map(issue => reasons[issue] ?? issue).join(", ")}) · ${stats}`,
              )
            : tr(`模型已生成，可以先预览效果 · ${stats}`, `Model ready to preview · ${stats}`);
        }
      } else if (dom.ai3dStatusHint) {
        dom.ai3dStatusHint.textContent = res.readinessUnavailable
          ? tr(`模型已生成（${meta}），暂时无法确认是否适合放进游戏`, `Model generated (${meta}); game-readiness check unavailable`)
          : tr(`模型已生成（${meta}）`, `Model generated (${meta})`);
      }
      const glbDataUrl = `data:model/gltf-binary;base64,${res.glbBase64}`;
      const cleanTaskLabel = formatPlain3dTaskLabel(taskLabel);
      const modelTitle = resume ? (cleanTaskLabel || tr("新 3D 模型", "New 3D Model")) : (rawPrompt || taskLabel).slice(0, 28);
      const providerLabel =
        res.provider === "voxa3d"
          ? "Voxa3D"
          : res.provider
            ? formatCompact3dProviderLabel(res.provider)
            : undefined;
      localState.ai3dLastPreview = {
        title: modelTitle,
        meta,
        glbDataUrl,
        bytes: res.bytes,
        prompt: cleanTaskLabel || modelTitle,
        operationId,
        ...(providerLabel ? { providerLabel } : {}),
      };
      recordMediaTask(projectId, {
        operationId,
        kind: "model3d",
        label: taskLabel,
        status: "ready",
        ...(resolvedAssetProfile ? { assetProfile: resolvedAssetProfile } : {}),
      });
      callbacks.loadModelIntoInlineViewport({
        key: "mem:ai3d",
        title: modelTitle,
        glbDataUrl,
        bytes: res.bytes,
        promptHint: cleanTaskLabel || modelTitle,
        operationId,
        originLabel: resolveStudio3dOriginLabel({ cloudProviderLabel: providerLabel }),
        metaFallback: meta,
      });
      shell.showToast(tr("新 3D 模型已生成", "New 3D model generated"), 3000);
    } catch (err) {
      if (isCurrent()) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const friendlyErr = /no_more_concurrent_tasks|active-task limit/i.test(rawErr)
          ? tr("当前 3D 生成通道已满（最多同时处理 2 个任务），请稍候重试", "3D generation queue is full (max 2 concurrent jobs). Please try again shortly.")
          : rawErr;
        if (dom.ai3dStatusHint) {
          dom.ai3dStatusHint.textContent = tr(`3D 任务未完成：${friendlyErr}`, `3D task incomplete: ${friendlyErr}`);
        }
        if (!resume) {
          recordMediaTask(projectId, {
            operationId,
            kind: "model3d",
            label: taskLabel,
            status: "failed",
            detail: friendlyErr,
            assetProfile: panelAssetProfile,
          });
        }
      }
    } finally {
      if (isCurrent()) {
        setAi3dBusy(false);
        renderMediaTaskStrips();
      }
    }
  }

  function setBlenderBusy(busy: boolean): void {
    dom.btnBlenderProbe.disabled = busy;
    dom.btnBlenderConvert.disabled = busy;
  }

  async function handleProbeBlender(): Promise<void> {
    if (!desktop.probeBlenderStatus || dom.btnBlenderProbe.disabled) return;
    const isCurrent = workshopRequest("blender", projectState.snapshot?.projectSessionId);
    dom.blenderStatusHint.textContent = tr("正在检测本机 Blender 4.0+ CLI…", "Checking local Blender 4.0+ CLI…");
    setBlenderBusy(true);
    try {
      const status = await desktop.probeBlenderStatus();
      if (!isCurrent()) return;
      dom.blenderStatusHint.textContent = status.found && status.compatible
        ? tr(`已检测到 Blender ${status.version ?? ""}（${status.binaryPath ?? ""}）`, `Detected Blender ${status.version ?? ""} (${status.binaryPath ?? ""})`)
        : tr(`未检测到可用 Blender 4.0+：${status.diagnostic ?? "请安装 Blender 4.0 或更高版本"}`, `Blender 4.0+ not found: ${status.diagnostic ?? "Please install Blender 4.0 or newer"}`);
    } catch (err) {
      if (isCurrent()) dom.blenderStatusHint.textContent = tr(`检测失败：${err instanceof Error ? err.message : String(err)}`, `Detection failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (isCurrent()) setBlenderBusy(false);
    }
  }

  async function runVerifiedAssetWrite<T>(
    snap: StudioProjectSnapshot,
    label: string,
    isCurrent: () => boolean,
    run: (req: WorkshopAssetWriteRequest) => Promise<WorkshopAssetWriteResult<T>>,
  ): Promise<{ asset: T; revision: number; syncPending: boolean } | null> {
    if (shell.isAnyWriteRunning()) throw new Error(tr("当前有其他写入任务正在运行，请稍候", "Another write operation is running. Please wait."));
    const turnToken = makeTurnToken("asset");
    turnState.isMutatingTurn = true;
    turnState.activeTurnToken = turnToken;
    turnState.activeTurnPhase = label;
    shell.updateStatusChrome();
    try {
      const res = await run({
        projectId: snap.project.projectId, projectSessionId: snap.projectSessionId,
        expectedRevision: snap.pointers.previewRev ?? 0, expectedCasVersion: snap.pointers.casVersion, turnToken,
      });
      if (!isCurrent()) return null;
      const latest = await context.projects.refreshSnapshot(snap.projectSessionId);
      if (!isCurrent()) return null;
      if (!res.committed || !res.revision || !res.assetResult) {
        throw new Error(res.errorMessage ?? tr("资产变更未通过验证", "Asset change did not pass verification"));
      }
      const syncPending = Boolean(res.workspaceSyncPending || shell.isSyncPendingSnapshot(latest));
      if (syncPending) projectState.workspaceSyncPending = true;
      callbacks.resetWorkspaceMedia();
      callbacks.renderAssetsPanel();
      context.revisions.renderVersionPopover();
      void callbacks.refreshWorkspaceMediaSection();
      if (!syncPending) await context.preview.mountPreviewRevision({ revision: res.revision.revision, captureFreeze: true });
      return isCurrent() ? { asset: res.assetResult, revision: res.revision.revision, syncPending } : null;
    } finally {
      if (turnState.activeTurnToken === turnToken) {
        turnState.isMutatingTurn = false;
        turnState.activeTurnToken = null;
        turnState.activeTurnPhase = null;
        shell.updateStatusChrome();
      }
    }
  }

  async function handleConvertBlend(): Promise<void> {
    const snap = projectState.snapshot;
    const convert = desktop.convertBlendToGlb;
    if (!snap || !convert || dom.btnBlenderConvert.disabled) return;
    const inputRelPath = dom.blenderInputPath.value.trim();
    const outputRelPath = dom.blenderOutputPath.value.trim();
    if (!inputRelPath || !outputRelPath) {
      shell.showToast(tr("请填写工作区内 .blend 输入路径与 .glb 输出路径", "Enter workspace .blend input path and .glb output path"));
      return;
    }
    const isCurrent = workshopRequest("blender", snap.projectSessionId);
    setBlenderBusy(true);
    dom.blenderStatusHint.textContent = tr("正在转换并验证 .glb…", "Converting & verifying .glb…");
    try {
      const saved = await runVerifiedAssetWrite(snap, tr("Blender 转换", "Blender Conversion"), isCurrent, (req) =>
        convert({ ...req, inputRelPath, outputRelPath }));
      if (!saved || !isCurrent()) return;
      dom.blenderStatusHint.textContent = tr(
        `已保存 ${saved.asset.outputPath} 至 v${saved.revision}${saved.syncPending ? "，工作区待同步" : ""}`,
        `Saved ${saved.asset.outputPath} as v${saved.revision}${saved.syncPending ? " (workspace sync pending)" : ""}`,
      );
    } catch (err) {
      if (isCurrent()) dom.blenderStatusHint.textContent = tr(`转换失败：${err instanceof Error ? err.message : String(err)}`, `Conversion failed: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (isCurrent()) setBlenderBusy(false);
    }
  }

  return {
    clearActiveSlotContext: () => {
      activeSlotContext = null;
      renderSlotContextBanner();
    },
    clearSelectedReferenceImage,
    closeRefPicker: () => setRefPickerOpen(false),
    getActivePromptPresets: () => [...resolvePresetsFor3dIntent(resolveCurrentAi3dIntent())],
    getActiveSlotContext: () => activeSlotContext,
    getIntentOverride: () => manualIntentOverride,
    getResolvedIntent: resolveCurrentAi3dIntent,
    getSelectedCategory: () => resolveCurrentAi3dIntent().mappedCategory,
    getSelectedReferenceImage: () => selectedRefImage,
    getTargetPolycount: resolveSelectedTargetPolycount,
    handleAi3d,
    handleAiAudio,
    handleConvertBlend,
    handleMediaJobReadyNotice,
    handleProbeBlender,
    readMediaOperationId,
    readVisibleProjectMediaTasks,
    resetIntentOverride,
    trackedMediaOperations,
    renderMediaTaskStrips,
    setAi3dBusy,
    setAi3dCategory,
    setBlenderBusy,
    setIntentOverride,
    setSelectedReferenceImage,
    syncAi3dPromptLimit,
    syncAiAudioKind,
  };
}
