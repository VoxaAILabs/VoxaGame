import {
  buildPortalProjectUrl,
  CLOUD_LIMITS,
  CLOUD_PHASE1_SUPPORTED_ENGINES,
  CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES,
  computeNextMonotonicRevisionNumber,
  DEFAULT_PORTAL_ORIGIN,
  formatProjectSlugCandidate,
  isAllowedCloudPlayUrl,
  isAllowedCloudProjectUrl,
  isCloudErrorCode,
  isRetryableCloudError,
  parsePublishFailure,
  isValidProjectSlug,
  isValidReleaseId,
  validateReleaseMetadataInput,
  validateRemixAttributionRecord,
  validateUpdateReleaseRequest,
  type PublishFailureCode,
  type CloudAuthProvider,
  type CloudBeginBrowserLoginResult,
  type CloudCoverCaptureMode,
  type CloudDesktopAuthStatus,
  type CloudDesktopCoverPreview,
  type CloudDesktopPublishResult,
  type CloudDesktopSaveCoverResult,
  type CloudLocalReleaseReceipt,
  type CloudMyReleasesResponse,
  type CloudOriginConfigInput,
  type CloudPublishedRelease,
  type CloudReleaseMetadataInput,
  type CloudReleaseStatus,
  type CloudRemixAttributionRecord,
  type CloudUploadProgressEvent,
  type CloudUploadStage,
  type CloudVisibility,
  type PressMakeCloudDesktopBridge,
} from "@pressmake/cloud-contract";
import { mountPlatformPublish } from "../platform-publish/panel.js";
import { tr } from "../i18n/runtime-locale.js";
import type { I18nKey, I18nParams } from "../i18n.js";
import {
  canonicalizeCloudQrUrl,
  renderLocalCloudQrSvg,
  type ValidatedCloudQrPair,
} from "./local-qr-svg.js";
import {
  detectLocaleFromTranslator,
  formatPublishErrorReason,
  formatPublishWarning,
  publishErrorCode,
  sanitizeRenderedPublishError,
} from "./publish-errors.js";

export type CloudPublishPanelMode = "pressmake-cloud" | "lan-qr" | "self-host";
export type CloudReleasesFilter = "project" | "all";
export type CloudShipCheckStatus = "passed" | "needs_check" | "running" | "failed";

export interface CloudShipCheckState {
  /** Exact `${projectSessionId}:${revision}` key this check receipt belongs to. */
  readonly revKey: string;
  readonly status: CloudShipCheckStatus;
  readonly canVerifyOnPublish?: boolean;
  readonly casVersion?: number;
  readonly message: string;
  readonly reasons?: readonly string[];
  /** Optional lowercase 64-hex sealed artifact digest bound to this verification receipt. */
  readonly artifactDigestHex?: string;
}

export interface CloudCoverCaptureMeta {
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly mimeType: string;
  readonly captureMode: CloudCoverCaptureMode;
}

export interface CloudPublishTargetInfo {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly projectName: string;
  readonly revision: number;
  readonly casVersion?: number;
  readonly engineId: string;
  readonly servingProfile?: string;
  readonly artifactDigestHex?: string;
  readonly artifactDigestLabel?: string;
  readonly hasCover?: boolean;
  readonly coverDataUrl?: string | null;
  readonly abSide?: "A" | "B" | null;
  readonly needsFullShipCheck?: boolean;
  readonly remixAttribution?: CloudRemixAttributionRecord | null;
}

type PublishTargetIdentity = Pick<
  CloudPublishTargetInfo,
  "projectId" | "projectSessionId" | "revision" | "casVersion" | "artifactDigestHex" | "abSide"
>;
type CloudProjectScope = Pick<CloudPublishTargetInfo, "projectId" | "projectSessionId">;

export function isSameCloudPublishTarget(
  actual: PublishTargetIdentity | null,
  expected: PublishTargetIdentity,
): boolean {
  return actual !== null &&
    actual.projectId === expected.projectId &&
    actual.projectSessionId === expected.projectSessionId &&
    actual.revision === expected.revision &&
    actual.casVersion === expected.casVersion &&
    actual.artifactDigestHex?.toLowerCase() === expected.artifactDigestHex?.toLowerCase() &&
    (actual.abSide ?? null) === (expected.abSide ?? null);
}

export type CloudStageGuardReason =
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
  | "digest_mismatch"
  | "unsupported_engine";

export type CloudStageGuardActionId =
  | "save-and-publish"
  | "exit-ab"
  | "exit-draft-preview"
  | "reopen-sync"
  | "verify-v1"
  | "return-to-creation"
  | "mount-latest"
  | "retry-check"
  | "open-export-fallback";

export interface CloudStageGuardBlocked {
  readonly kind: "blocked";
  readonly reason: CloudStageGuardReason;
  readonly tone: "warn" | "error" | "info";
  readonly title: string;
  readonly description: string;
  readonly revision: number | null;
  readonly nextRevision?: number | null;
  readonly action?: {
    readonly id: CloudStageGuardActionId;
    readonly label: string;
  };
}

export type CloudStageGuardEvaluation =
  | { readonly kind: "ready"; readonly target: CloudPublishTargetInfo }
  | CloudStageGuardBlocked;

export interface CloudPrepareBeforePublishResult {
  readonly ok: boolean;
  readonly target?: CloudPublishTargetInfo;
  readonly guard?: CloudStageGuardEvaluation;
  readonly reason?: string;
}

export interface CloudStageGuardActionResult {
  readonly ok: boolean;
  readonly target?: CloudPublishTargetInfo;
  readonly guard?: CloudStageGuardEvaluation;
  readonly errorMessage?: string;
  readonly continuePublish?: boolean;
}

export interface CloudQuickLinkHandoff {
  readonly source: "lan_qr_quick_link";
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly revision: number;
  readonly casVersion: number;
  readonly artifactDigestHex: string;
  readonly artifactDigestLabel: string;
}

export interface ManagedCloudReleaseItem {
  readonly releaseId: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: CloudVisibility;
  readonly status: CloudReleaseStatus;
  readonly playUrl: string;
  readonly sandboxOrigin: string;
  readonly coverUrl?: string;
  readonly revision?: number;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly publishedAt: string;
  readonly updatedAt: string;
  readonly projectKey?: string;
  readonly projectSlug?: string;
  readonly projectUrl?: string;
  readonly previousReleaseId?: string;
  readonly isLatestRelease?: boolean;
  readonly allowRemix?: boolean;
  readonly remixedFromReleaseId?: string;
  readonly remixedFromTitle?: string;
  readonly remixedFromAuthorHandle?: string;
  readonly qrSvg?: string;
  readonly source: "cloud" | "local" | "both";
}

export interface CloudPublishDraftContext {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly projectName: string;
  readonly engineId: string;
  readonly revision: number;
  readonly coverDataUrl?: string | null;
  readonly hasCover?: boolean;
  readonly remixAttribution?: CloudRemixAttributionRecord | null;
}

export type ExportFeedback = (message: string, role: "alert" | "status") => void;

export interface CloudPublishPanelOptions {
  readonly platformPublish?: import("../types.js").PressMakeDesktopBridge["platformPublish"];
  readonly container: HTMLElement | null;
  readonly modeBar?: HTMLElement | null;
  readonly legacyHost?: HTMLElement | null;
  readonly legacyDetails?: HTMLDetailsElement | null;
  readonly legacyFooterElements?: readonly (HTMLElement | null | undefined)[];
  readonly bridge: Partial<PressMakeCloudDesktopBridge>;
  readonly getTarget: () => CloudPublishTargetInfo | null;
  readonly getDraftContext?: () => CloudPublishDraftContext | null;
  readonly getProjectScope?: () => CloudProjectScope | null;
  readonly t: (key: I18nKey, params?: I18nParams) => string;
  readonly formatBytes?: (bytes: number) => string;
  readonly formatQrSvgDataUrl?: (svg: string) => string;
  readonly copyText?: (text: string, label: string) => Promise<void> | void;
  readonly openExternalUrl?: (url: string) => Promise<void> | void;
  readonly showToast?: (message: string, durationMs?: number) => void;
  readonly onOpenLanShare?: () => void;
  readonly onOpenExportFallback?: () => void;
  readonly onExportSingleHtml?: (report: ExportFeedback) => Promise<void> | void;
  readonly onExportZip?: (report: ExportFeedback) => Promise<void> | void;
  readonly onCaptureCover?: () => void;
  readonly onCoverChanged?: (target: CloudPublishTargetInfo) => void;
  readonly onCaptureCleanCover?: (
    target: CloudPublishTargetInfo,
    automatic?: boolean,
  ) => Promise<CloudDesktopSaveCoverResult | null>;
  readonly getShipCheckState?: (target: CloudPublishTargetInfo) => CloudShipCheckState | null;
  readonly onEnsureShipCheckReadiness?: (
    target: CloudPublishTargetInfo,
  ) => Promise<CloudShipCheckState | null>;
  readonly getStageGuard?: () => CloudStageGuardEvaluation;
  readonly onPrepareBeforePublish?: (
    expectedTarget?: CloudPublishTargetInfo | null,
  ) => Promise<CloudPrepareBeforePublishResult>;
  readonly onStageGuardAction?: (
    actionId: CloudStageGuardActionId,
    guard: CloudStageGuardBlocked,
  ) => Promise<CloudStageGuardActionResult>;
  readonly isModalOpen?: () => boolean;
  readonly onPublished?: (result: CloudDesktopPublishResult, target: CloudPublishTargetInfo) => void;
  readonly onModeChange?: (mode: CloudPublishPanelMode) => void;
  readonly createPublishOpId?: () => string;
  readonly renderQrSvg?: (canonicalUrl: string) => string;
}

interface CloudPublishFormDraft {
  title: string;
  description: string;
  releaseNote: string;
  tags: string[];
  tagDraft: string;
  visibility: CloudVisibility;
  visibilityTouchedByUser: boolean;
  allowRemix: boolean;
  projectSlug: string;
  includeCover: boolean;
  coverDataUrl: string | null;
  coverMeta: CloudCoverCaptureMeta | null;
}

interface ExistingStableProjectContext {
  readonly slug: string;
  readonly projectUrl: string;
  readonly latestRevisionNumber: number;
  readonly nextRevisionNumber: number;
}

interface PendingPublishAttempt {
  readonly publishOpId: string;
  readonly metadata: CloudReleaseMetadataInput & { readonly expectedLatestRevisionNumber?: number };
  commitStarted: boolean;
}

interface ActivePublish {
  readonly publishOpId: string;
  readonly target: CloudPublishTargetInfo;
  attempt: PendingPublishAttempt | null;
}

interface ResolvedRemixAttributionSummary {
  readonly remixedFromReleaseId: string;
  readonly remixedFromTitle: string;
  readonly remixedFromAuthorHandle: string;
}

interface PendingBrowserLogin {
  readonly provider: CloudAuthProvider;
  readonly result: CloudBeginBrowserLoginResult;
}

interface EngineSupportCheck {
  readonly supported: boolean;
  readonly reason?: "godot" | "engine" | "profile";
}

function defaultCreatePublishOpId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
    return "pmpub-" + cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (cryptoObj && typeof cryptoObj.getRandomValues === "function") {
    cryptoObj.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `pmpub-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function defaultFormatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function defaultFormatQrSvgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

export function isSafeExternalHttpUrl(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password || /[\u0000-\u001f\u007f]/.test(trimmed)) return false;
    if (parsed.protocol === "https:") return true;
    if (parsed.protocol === "http:") {
      const host = parsed.hostname.toLowerCase();
      return host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
    }
    return false;
  } catch {
    return false;
  }
}

function isSafeCoverPreviewSrc(raw: string | null | undefined): boolean {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (/^data:image\/(?:png|jpeg|webp);base64,/i.test(trimmed)) return true;
  return isSafeExternalHttpUrl(trimmed);
}

export function isCloudEngineSupported(
  target: Pick<CloudPublishTargetInfo, "engineId" | "servingProfile"> | null | undefined,
): EngineSupportCheck {
  if (!target) return { supported: false, reason: "engine" };
  if (target.engineId === "godot-4") {
    return { supported: false, reason: "godot" };
  }
  if (!(CLOUD_PHASE1_SUPPORTED_ENGINES as readonly string[]).includes(target.engineId)) {
    return { supported: false, reason: "engine" };
  }
  if (
    target.servingProfile &&
    !(CLOUD_PHASE1_SUPPORTED_SERVING_PROFILES as readonly string[]).includes(target.servingProfile)
  ) {
    return { supported: false, reason: "profile" };
  }
  return { supported: true };
}

export function formatCloudUploadPercent(event: CloudUploadProgressEvent | null): number {
  if (!event) return 0;
  if (event.stage === "done") return 100;
  if (event.totalBytes > 0) {
    const ratio = Math.max(0, Math.min(1, event.uploadedBytes / event.totalBytes));
    return Math.min(99, Math.max(1, Math.round(ratio * 100)));
  }
  if (event.totalFiles > 0) {
    const ratio = Math.max(0, Math.min(1, event.completedFiles / event.totalFiles));
    return Math.min(99, Math.max(1, Math.round(ratio * 100)));
  }
  switch (event.stage) {
    case "preflight":
      return 6;
    case "scanning_secrets":
      return 14;
    case "creating_session":
      return 22;
    case "uploading_cover":
      return 32;
    case "uploading_files":
      return 42;
    case "committing":
      return 92;
    case "verifying":
      return 96;
    case "canceled":
    case "error":
    default:
      return 0;
  }
}

function isAbortOrCancelError(err: unknown, code: PublishFailureCode | undefined): boolean {
  if (!err) return false;
  if (code) return code === "PUBLISH_CANCELED";
  if (typeof err === "object" && "name" in err && (err as { name?: string }).name === "AbortError") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(?:cancel(?:ed|led)?|aborted)\b/i.test(msg);
}

function errorToMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  return String(err);
}

function parseTimestampMs(iso: string): number {
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatShortDate(iso: string): string {
  const ms = parseTimestampMs(iso);
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function makeDraftKey(target: Pick<CloudPublishTargetInfo, "projectSessionId" | "revision"> | null): string | null {
  if (!target) return null;
  return `${target.projectSessionId}:${target.revision}`;
}

function getPortalOriginConfig(rawOrigin: string | null | undefined): CloudOriginConfigInput {
  const portalOrigin = (rawOrigin && rawOrigin.trim()) || DEFAULT_PORTAL_ORIGIN;
  let allowLocalhostHttp = false;
  try {
    const host = new URL(portalOrigin).hostname.toLowerCase();
    allowLocalhostHttp = host === "localhost" || host === "127.0.0.1" || host.endsWith(".localhost");
  } catch {
    allowLocalhostHttp = false;
  }
  return { portalOrigin, allowLocalhostHttp };
}

function formatUrlHostAndPath(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return rawUrl;
  }
}

function isRevisionConflictError(err: unknown, code: PublishFailureCode | undefined): boolean {
  if (code) return code === "REVISION_CONFLICT";
  const msg = errorToMessage(err);
  return /\bREVISION_CONFLICT\b|409.*(?:revision|latest|already has a published release)|expectedLatestReleaseId|expectedProjectAbsent/i.test(
    msg,
  );
}

function isTerminalPublishError(code: PublishFailureCode | undefined): boolean {
  if (code === "REVISION_CONFLICT" || code === "ARTIFACT_DIGEST_MISMATCH" ||
      code === "BOOT_FAILED" || code === "RUNTIME_ERROR" ||
      code === "SHARED_VERIFICATION_FAILED" || code === "RESTART_SAMPLE_MISSING") return true;
  return isCloudErrorCode(code) && !isRetryableCloudError(code);
}

function hashStableString(input: string): string {
  // Deterministic 64-bit FNV-1a (two independent 32-bit lanes) for client-side metadata fingerprinting.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + (i & 0xff)), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function buildPublishOperationFingerprint(params: {
  readonly projectKey: string;
  readonly revision: number;
  readonly artifactDigestHex?: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly visibility: CloudVisibility;
  readonly projectSlug?: string;
  readonly allowRemix?: boolean;
  readonly remixedFromReleaseId?: string;
  readonly includeCover: boolean;
  readonly coverFingerprint: string | null;
}): string {
  const coverSig = params.includeCover && params.coverFingerprint
    ? `${params.coverFingerprint.length}:${hashStableString(params.coverFingerprint)}`
    : params.includeCover
      ? "workspace-cover"
      : "none";
  const metadataHash = hashStableString(
    JSON.stringify({
      title: params.title,
      description: params.description,
      tags: params.tags,
      visibility: params.visibility,
      projectSlug: params.projectSlug ?? null,
      allowRemix: Boolean(params.allowRemix),
      remixedFromReleaseId: params.remixedFromReleaseId ?? null,
      coverSig,
    }),
  );
  return `${params.projectKey}:${params.revision}:${params.artifactDigestHex?.trim().toLowerCase() ?? "rev"}:${metadataHash}`;
}

function mergeManagedReleases(
  cloudItems: readonly CloudPublishedRelease[],
  localReceipts: readonly CloudLocalReleaseReceipt[],
  filter: CloudReleasesFilter,
  projectId: string | undefined,
): ManagedCloudReleaseItem[] {
  const map = new Map<string, ManagedCloudReleaseItem>();

  for (const receipt of localReceipts) {
    map.set(receipt.releaseId, {
      releaseId: receipt.releaseId,
      title: receipt.title,
      description: receipt.description,
      tags: [...receipt.tags],
      visibility: receipt.visibility,
      status: receipt.status,
      playUrl: receipt.playUrl,
      sandboxOrigin: receipt.sandboxOrigin,
      ...(receipt.coverUrl ? { coverUrl: receipt.coverUrl } : {}),
      revision: receipt.cloudRevisionNumber ?? receipt.revision,
      fileCount: receipt.fileCount,
      totalBytes: receipt.totalBytes,
      publishedAt: receipt.publishedAt,
      updatedAt: receipt.updatedAt,
      ...(projectId ? { projectKey: projectId } : {}),
      ...(receipt.projectSlug ? { projectSlug: receipt.projectSlug } : {}),
      ...(receipt.projectUrl ? { projectUrl: receipt.projectUrl } : {}),
      ...(receipt.previousReleaseId ? { previousReleaseId: receipt.previousReleaseId } : {}),
      ...(receipt.allowRemix !== undefined ? { allowRemix: receipt.allowRemix } : {}),
      ...(receipt.remixedFromReleaseId ? { remixedFromReleaseId: receipt.remixedFromReleaseId } : {}),
      ...(receipt.remixedFromTitle ? { remixedFromTitle: receipt.remixedFromTitle } : {}),
      ...(receipt.remixedFromAuthorHandle
        ? { remixedFromAuthorHandle: receipt.remixedFromAuthorHandle }
        : {}),
      ...(receipt.qrSvg ? { qrSvg: receipt.qrSvg } : {}),
      source: "local",
    });
  }

  for (const rel of cloudItems) {
    const existing = map.get(rel.releaseId);
    if (filter === "project" && projectId && rel.projectKey && rel.projectKey !== projectId && !existing) {
      continue;
    }
    const revision = rel.revisionNumber ?? existing?.revision;
    const coverUrl = rel.coverUrl ?? existing?.coverUrl;
    const projectKey = rel.projectKey ?? existing?.projectKey;
    const projectSlug = rel.projectSlug ?? existing?.projectSlug;
    const projectUrl = rel.projectUrl ?? existing?.projectUrl;
    const previousReleaseId = rel.previousReleaseId ?? existing?.previousReleaseId;
    const isLatestRelease = rel.isLatestRelease ?? existing?.isLatestRelease;
    const allowRemix = rel.allowRemix !== undefined ? rel.allowRemix : existing?.allowRemix;
    const remixedFromReleaseId = rel.remixedFromReleaseId ?? existing?.remixedFromReleaseId;
    const remixedFromTitle = rel.remixedFromTitle ?? existing?.remixedFromTitle;
    const remixedFromAuthorHandle = rel.remixedFromAuthorHandle ?? existing?.remixedFromAuthorHandle;
    const qrSvg = existing?.qrSvg;
    map.set(rel.releaseId, {
      releaseId: rel.releaseId,
      title: rel.title,
      description: rel.description,
      tags: [...rel.tags],
      visibility: rel.visibility,
      status: rel.status,
      playUrl: rel.playUrl,
      sandboxOrigin: rel.sandboxOrigin,
      ...(coverUrl ? { coverUrl } : {}),
      ...(revision !== undefined ? { revision } : {}),
      fileCount: rel.fileCount,
      totalBytes: rel.totalBytes,
      publishedAt: rel.publishedAt,
      updatedAt: rel.updatedAt,
      ...(projectKey ? { projectKey } : {}),
      ...(projectSlug ? { projectSlug } : {}),
      ...(projectUrl ? { projectUrl } : {}),
      ...(previousReleaseId ? { previousReleaseId } : {}),
      ...(isLatestRelease !== undefined ? { isLatestRelease } : {}),
      ...(allowRemix !== undefined ? { allowRemix } : {}),
      ...(remixedFromReleaseId ? { remixedFromReleaseId } : {}),
      ...(remixedFromTitle ? { remixedFromTitle } : {}),
      ...(remixedFromAuthorHandle ? { remixedFromAuthorHandle } : {}),
      ...(qrSvg ? { qrSvg } : {}),
      source: existing ? "both" : "cloud",
    });
  }

  return [...map.values()].sort((a, b) => {
    const diff = parseTimestampMs(b.publishedAt) - parseTimestampMs(a.publishedAt);
    if (diff !== 0) return diff;
    return b.releaseId.localeCompare(a.releaseId);
  });
}

export class CloudPublishPanel {
  private mode: CloudPublishPanelMode = "pressmake-cloud";
  private generation = 0;
  private quickFlowSeq = 0;
  private preCommitTarget: PublishTargetIdentity | null = null;
  private authReqSeq = 0;
  private releasesReqSeq = 0;

  // Auth state (account-scoped)
  private authLoading = false;
  private authBusy = false;
  private authError = "";
  private authStatus: CloudDesktopAuthStatus | null = null;
  private checkedBrowserReturn = false;
  private pendingLogin: PendingBrowserLogin | null = null;
  private manualCodeOpen = false;
  private manualCodeDraft = "";

  // Form state (per `${projectSessionId}:${revision}` draft map)
  private readonly draftsByKey = new Map<string, CloudPublishFormDraft>();
  private activeDraftKey: string | null = null;
  private syncedProjectId: string | null = null;
  private title = "";
  private description = "";
  private releaseNote = "";
  private tags: string[] = [];
  private tagDraft = "";
  private tagError = "";
  private visibility: CloudVisibility = "unlisted";
  private visibilityTouchedByUser = false;
  private allowRemix = false;
  private projectSlug = "";
  private includeCover = true;
  private coverDataUrl: string | null = null;
  private coverMeta: CloudCoverCaptureMeta | null = null;
  private coverTarget: CloudPublishTargetInfo | null = null;
  private coverPreview: CloudDesktopCoverPreview | null = null;
  private coverSync: Promise<void> | null = null;
  private capturingCover = false;
  private coverCaptureError = "";
  private verifyThenPublishInFlight = false;
  private stageGuardActionBusy = false;
  private autoSealPhase: "preparing" | null = null;
  private stageGuardActionError = "";
  private quickFlowBusy = false;
  private quickFlowBanner: {
    readonly tone: "info" | "warn";
    readonly kind: "unlisted" | "confirm-public" | "confirm-existing" | "target-changed";
    readonly message: string;
  } | null = null;
  private formError = "";

  // Apple HIG progressive disclosure view state
  private editingUpdateForm = false;
  private qrExpanded = false;
  private moreOptionsOpen = false;
  private pastReleasesOpen = false;
  private exportFeedback: { kind: "html" | "zip"; message: string; role: "alert" | "status" } | null = null;
  private exportBusyKind: "html" | "zip" | null = null;

  // Publish & streaming progress state (project-scoped)
  private publishBusy = false;
  private activePublish: ActivePublish | null = null;
  private readonly pendingPublishAttempts = new Map<string, PendingPublishAttempt>();
  private canceling = false;
  private progressEvent: CloudUploadProgressEvent | null = null;
  private publishError = "";
  private lastPublishResult: CloudDesktopPublishResult | null = null;
  private lastPublishReused = false;

  // Validated QR cache strictly keyed by canonical share URL (NEVER cross-pollinated)
  private readonly validatedQrByUrl = new Map<string, string>();
  private readonly failedQrUrls = new Set<string>();

  // Releases manager state (project-scoped)
  private releasesFilter: CloudReleasesFilter = "project";
  private releasesLoading = false;
  private releasesError = "";
  private cloudReleases: CloudPublishedRelease[] = [];
  private projectPointer: { projectSessionId: string; release: CloudPublishedRelease | null } | null = null;
  private localReceipts: CloudLocalReleaseReceipt[] = [];
  private mutatingReleaseId: string | null = null;
  private editingReleaseId: string | null = null;
  private editTitleDraft = "";
  private editDescDraft = "";
  private editError = "";
  private confirmingUnpublishId: string | null = null;

  private unsubscribeProgress: (() => void) | null = null;

  constructor(private readonly opts: CloudPublishPanelOptions) {
    if (typeof opts.bridge.onCloudPublishProgress === "function") {
      this.unsubscribeProgress = opts.bridge.onCloudPublishProgress((event) => {
        this.handleProgressEvent(event);
      });
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("focus", this.handleWindowFocusForAuth);
    }
    if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
      document.addEventListener("visibilitychange", this.handleVisibilityChangeForAuth);
    }
    this.syncDraftWithTarget();
    this.render();
  }

  private readonly handleWindowFocusForAuth = (): void => {
    if (this.mode !== "pressmake-cloud") return;
    if (!this.isModalVisible()) return;
    if (this.checkedBrowserReturn || this.authStatus?.signedIn ||
        this.authLoading || this.authBusy || this.publishBusy) return;
    this.checkedBrowserReturn = true;
    void this.refreshAuthOnBrowserReturn();
  };

  private readonly handleVisibilityChangeForAuth = (): void => {
    if (
      typeof document !== "undefined" &&
      "visibilityState" in document &&
      document.visibilityState !== "visible"
    ) {
      return;
    }
    this.handleWindowFocusForAuth();
  };

  private async refreshAuthOnBrowserReturn(): Promise<void> {
    const gen = this.generation;
    const flowSeq = this.quickFlowSeq;
    const status = await this.refreshAuthStatus();
    if (gen !== this.generation || !this.isFlowCurrent(flowSeq)) return;
    if (status?.signedIn) {
      this.opts.showToast?.(this.opts.t("pmCloud.auth.signedInToast"), 2800);
      await this.refreshReleases();
    }
  }

  private isModalVisible(): boolean {
    if (typeof this.opts.isModalOpen === "function") {
      return this.opts.isModalOpen();
    }
    return true;
  }

  getMode(): CloudPublishPanelMode {
    return this.mode;
  }

  getAuthStatus(): CloudDesktopAuthStatus | null {
    return this.authStatus;
  }

  getLastPublishResult(): CloudDesktopPublishResult | null {
    return this.lastPublishResult;
  }

  isPublishBusy(): boolean {
    return this.publishBusy;
  }

  getManagedReleases(): ManagedCloudReleaseItem[] {
    return mergeManagedReleases(
      this.cloudReleases,
      this.localReceipts,
      this.releasesFilter,
      this.getProjectScope()?.projectId,
    );
  }

  setMode(nextMode: CloudPublishPanelMode): void {
    if (this.mode === nextMode) {
      this.syncHostVisibility();
      return;
    }
    if (nextMode !== "pressmake-cloud") {
      this.endUnsubmittedIntent();
    }
    this.mode = nextMode;
    this.syncCoverWithTarget();
    this.opts.onModeChange?.(nextMode);
    this.render();
  }

  syncTargetAndRefresh(options?: {
    readonly defaultMode?: CloudPublishPanelMode;
    readonly quickPublicLinkFromLan?: boolean;
    readonly expectedHandoff?: CloudQuickLinkHandoff;
  }): void {
    if (this.preCommitTarget || this.quickFlowBusy || this.stageGuardActionBusy || this.verifyThenPublishInFlight) {
      this.endUnsubmittedIntent();
    }
    this.checkedBrowserReturn = false;
    this.exportFeedback = null;
    if (options?.defaultMode && !this.publishBusy) {
      this.mode = options.defaultMode;
      this.opts.onModeChange?.(this.mode);
    }
    this.stageGuardActionError = "";
    this.quickFlowBanner = null;
    this.editingUpdateForm = false;
    this.qrExpanded = false;
    this.confirmingUnpublishId = null;
    this.moreOptionsOpen = false;
    this.pastReleasesOpen = false;
    this.syncDraftWithTarget();
    this.render();
    if (this.blankProjectGuard()) return;
    if (!this.publishBusy && (this.mode === "pressmake-cloud" || options?.defaultMode === "pressmake-cloud")) {
      if (options?.quickPublicLinkFromLan) {
        void this.runLanQuickPublicLinkFlow(options.expectedHandoff);
      } else {
        void this.refreshAll();
      }
    }
  }

  /** Cancels any unsubmitted pre-commit intent when the Cloud Publish modal closes. */
  notifyModalClosed(): void {
    this.coverTarget = null;
    this.endUnsubmittedIntent();
  }

  private endUnsubmittedIntent(): void {
    this.quickFlowSeq += 1;
    this.preCommitTarget = null;
    this.quickFlowBusy = false;
    const active = this.activePublish;
    if (active && !active.attempt?.commitStarted) {
      void this.cancelPublish();
    }
  }

  private isFlowCurrent(flowSeq: number): boolean {
    return flowSeq === this.quickFlowSeq && this.mode === "pressmake-cloud" && this.isModalVisible();
  }

  private matchesAuthor(author: CloudDesktopAuthStatus): boolean {
    return Boolean(author.user && this.authStatus?.signedIn &&
      this.authStatus.user?.id === author.user.id && this.authStatus.portalOrigin === author.portalOrigin);
  }

  /** Syncs stage guard / target state in place while modal stays open without losing draft fields. */
  notifyWorkspaceChanged(): void {
    if (!this.isModalVisible()) return;
    if (this.preCommitTarget) {
      const guard = this.resolveStageGuard();
      const changed = guard.kind === "ready"
        ? !isSameCloudPublishTarget(guard.target, this.preCommitTarget)
        : !(guard.reason === "busy" &&
            this.activePublish?.attempt && this.progressEvent?.stage === "preflight" &&
            this.activePublish.publishOpId === this.progressEvent.publishOpId &&
            isSameCloudPublishTarget(this.activePublish.target, this.preCommitTarget));
      if (changed) {
        this.formError = this.opts.t("pmCloud.quick.targetChanged");
        this.endUnsubmittedIntent();
      }
    }
    this.syncDraftWithTarget();
    this.render();
  }

  /** Re-renders ship-check readiness & target state in place without losing any form draft. */
  notifyShipCheckChanged(): void {
    this.syncDraftWithTarget();
    this.render();
  }

  async refreshAll(): Promise<void> {
    const gen = this.generation;
    await this.refreshAuthStatus();
    if (gen !== this.generation) return;
    await this.refreshReleases();
  }

  resetForProjectSwitch(): void {
    this.persistActiveDraft();
    this.endUnsubmittedIntent();
    this.generation += 1;
    this.authReqSeq += 1;
    this.releasesReqSeq += 1;
    this.authLoading = false;
    this.authBusy = false;
    this.authError = "";

    this.activeDraftKey = null;
    this.syncedProjectId = null;
    this.title = "";
    this.description = "";
    this.releaseNote = "";
    this.tags = [];
    this.tagDraft = "";
    this.tagError = "";
    this.visibility = "unlisted";
    this.visibilityTouchedByUser = false;
    this.allowRemix = false;
    this.projectSlug = "";
    this.includeCover = true;
    this.coverTarget = null;
    this.coverSync = null;
    this.coverPreview = null;
    this.coverDataUrl = null;
    this.coverMeta = null;
    this.capturingCover = false;
    this.coverCaptureError = "";
    this.verifyThenPublishInFlight = false;
    this.stageGuardActionBusy = false;
    this.autoSealPhase = null;
    this.stageGuardActionError = "";
    this.quickFlowBusy = false;
    this.quickFlowBanner = null;
    this.formError = "";
    this.editingUpdateForm = false;
    this.qrExpanded = false;
    this.moreOptionsOpen = false;
    this.pastReleasesOpen = false;
    this.exportBusyKind = null;
    this.exportFeedback = null;

    this.publishBusy = false;
    this.activePublish = null;
    this.canceling = false;
    this.progressEvent = null;
    this.publishError = "";
    this.lastPublishResult = null;
    this.lastPublishReused = false;
    this.validatedQrByUrl.clear();
    this.failedQrUrls.clear();

    this.releasesFilter = "project";
    this.releasesLoading = false;
    this.releasesError = "";
    this.cloudReleases = [];
    this.projectPointer = null;
    this.localReceipts = [];
    this.mutatingReleaseId = null;
    this.editingReleaseId = null;
    this.editTitleDraft = "";
    this.editDescDraft = "";
    this.editError = "";
    this.confirmingUnpublishId = null;

    this.syncDraftWithTarget();
    this.render();
  }

  dispose(): void {
    this.endUnsubmittedIntent();
    this.generation += 1;
    this.unsubscribeProgress?.();
    this.unsubscribeProgress = null;
    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("focus", this.handleWindowFocusForAuth);
    }
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("visibilitychange", this.handleVisibilityChangeForAuth);
    }
  }

  private hasCloudBridge(): boolean {
    return (
      typeof this.opts.bridge.cloudGetAuthStatus === "function" ||
      typeof this.opts.bridge.cloudPublishRevision === "function"
    );
  }

  private getProjectScope(): CloudProjectScope | null {
    return this.opts.getProjectScope ? this.opts.getProjectScope() : this.opts.getTarget();
  }

  private isCurrent(gen: number, expectedSessionId?: string): boolean {
    if (gen !== this.generation) return false;
    if (expectedSessionId !== undefined) {
      return this.getProjectScope()?.projectSessionId === expectedSessionId;
    }
    return true;
  }

  private resolveStageGuard(): CloudStageGuardEvaluation {
    if (typeof this.opts.getStageGuard === "function") {
      const evaluated = this.opts.getStageGuard();
      if (evaluated.kind === "ready") {
        const support = isCloudEngineSupported(evaluated.target);
        if (!support.supported) {
          const msg =
            support.reason === "godot"
              ? this.opts.t("pmCloud.preflight.godotUnsupported")
              : this.opts.t("pmCloud.preflight.engineUnsupported", { engine: evaluated.target.engineId });
          return {
            kind: "blocked",
            reason: "unsupported_engine",
            tone: "warn",
            title: msg,
            description: msg,
            revision: evaluated.target.revision,
            action: {
              id: "open-export-fallback",
              label: this.opts.t("pmCloud.preflight.openExportFallback"),
            },
          };
        }
      }
      return evaluated;
    }
    const target = this.opts.getTarget();
    if (!target || !target.revision) {
      return {
        kind: "blocked",
        reason: "no_project",
        tone: "warn",
        title: this.opts.t("pmCloud.preflight.noRevision"),
        description: this.opts.t("pmCloud.preflight.noRevision"),
        revision: null,
      };
    }
    const support = isCloudEngineSupported(target);
    if (!support.supported) {
      const msg =
        support.reason === "godot"
          ? this.opts.t("pmCloud.preflight.godotUnsupported")
          : this.opts.t("pmCloud.preflight.engineUnsupported", { engine: target.engineId });
      return {
        kind: "blocked",
        reason: "unsupported_engine",
        tone: "warn",
        title: msg,
        description: msg,
        revision: target.revision,
        action: {
          id: "open-export-fallback",
          label: this.opts.t("pmCloud.preflight.openExportFallback"),
        },
      };
    }
    return { kind: "ready", target };
  }

  private getReadyTarget(): CloudPublishTargetInfo | null {
    const guard = this.resolveStageGuard();
    return guard.kind === "ready" ? guard.target : null;
  }

  private persistActiveDraft(): void {
    if (!this.activeDraftKey) return;
    this.draftsByKey.set(this.activeDraftKey, {
      title: this.title,
      description: this.description,
      releaseNote: this.releaseNote,
      tags: [...this.tags],
      tagDraft: this.tagDraft,
      visibility: this.visibility,
      visibilityTouchedByUser: this.visibilityTouchedByUser,
      allowRemix: this.allowRemix,
      projectSlug: this.projectSlug,
      includeCover: this.includeCover,
      coverDataUrl: this.opts.bridge.cloudResolveCloudCover ? null : this.coverDataUrl,
      coverMeta: this.coverMeta ? { ...this.coverMeta } : null,
    });
  }

  private getEffectiveDraftSource(): (CloudPublishTargetInfo | CloudPublishDraftContext) | null {
    return this.getReadyTarget() ?? this.opts.getTarget() ?? this.opts.getDraftContext?.() ?? null;
  }

  private migrateDraftToTarget(target: CloudPublishTargetInfo): void {
    const nextKey = makeDraftKey(target);
    if (!nextKey) return;
    this.activeDraftKey = nextKey;
    this.syncedProjectId = target.projectId;
    if (!this.coverDataUrl && isSafeCoverPreviewSrc(target.coverDataUrl)) {
      this.coverDataUrl = target.coverDataUrl!;
    }
    this.persistActiveDraft();
  }

  private syncDraftWithTarget(): void {
    this.syncDraftFields();
    this.syncCoverWithTarget();
  }

  private syncDraftFields(): void {
    const target = this.getEffectiveDraftSource();
    const nextKey = makeDraftKey(target);
    if (!target || !nextKey) {
      this.persistActiveDraft();
      this.activeDraftKey = null;
      this.syncedProjectId = null;
      return;
    }

    if (this.activeDraftKey === nextKey) {
      if (!this.coverDataUrl && isSafeCoverPreviewSrc(target.coverDataUrl)) {
        this.coverDataUrl = target.coverDataUrl!;
        this.persistActiveDraft();
      }
      return;
    }

    this.persistActiveDraft();
    this.activeDraftKey = nextKey;
    this.syncedProjectId = target.projectId;

    const existingDraft = this.draftsByKey.get(nextKey);
    if (existingDraft) {
      this.title = existingDraft.title;
      this.description = existingDraft.description;
      this.releaseNote = existingDraft.releaseNote;
      this.tags = [...existingDraft.tags];
      this.tagDraft = existingDraft.tagDraft;
      this.visibility = existingDraft.visibility;
      this.visibilityTouchedByUser = existingDraft.visibilityTouchedByUser;
      this.allowRemix = existingDraft.allowRemix;
      this.projectSlug = existingDraft.projectSlug;
      this.includeCover = existingDraft.includeCover;
      this.coverDataUrl =
        existingDraft.coverDataUrl ??
        (isSafeCoverPreviewSrc(target.coverDataUrl) ? target.coverDataUrl! : null);
      this.coverMeta = existingDraft.coverMeta ? { ...existingDraft.coverMeta } : null;
    } else {
      this.title = target.projectName.slice(0, CLOUD_LIMITS.maxTitleLength);
      this.description = "";
      this.releaseNote = "";
      this.tags = [];
      this.tagDraft = "";
      this.visibility = "unlisted";
      this.visibilityTouchedByUser = false;
      this.allowRemix = false;
      this.projectSlug = "";
      this.includeCover = target.hasCover !== false;
      this.coverDataUrl = isSafeCoverPreviewSrc(target.coverDataUrl) ? target.coverDataUrl! : null;
      this.coverMeta = null;
      this.persistActiveDraft();
    }

    this.formError = "";
    this.publishError = "";
    this.tagError = "";
    this.coverCaptureError = "";
  }

  private syncVisibilityFromPointerIfUntouched(pointer: CloudPublishedRelease | null | undefined): void {
    if (pointer === undefined || this.visibilityTouchedByUser) return;
    const defaultVisibility = pointer?.visibility ?? "unlisted";
    if (this.visibility !== defaultVisibility) {
      this.visibility = defaultVisibility;
      this.persistActiveDraft();
    }
  }

  private resolveEffectiveShipCheck(target: CloudPublishTargetInfo | null): {
    readonly required: boolean;
    readonly state: CloudShipCheckState | null;
    readonly canPublish: boolean;
  } {
    if (!target || !target.revision) {
      return { required: false, state: null, canPublish: false };
    }
    const expectedKey = makeDraftKey(target)!;
    const provider = this.opts.getShipCheckState;
    const receipt = provider?.(target);
    const digestMatches = !target.artifactDigestHex ||
      receipt?.artifactDigestHex?.toLowerCase() === target.artifactDigestHex.toLowerCase();
    if (receipt?.revKey === expectedKey && digestMatches &&
        (receipt.casVersion === undefined || receipt.casVersion === target.casVersion)) {
      return { required: true, state: receipt, canPublish: receipt.status === "passed" || (receipt.status !== "running" && receipt.canVerifyOnPublish === true) };
    }
    return {
      required: true,
      state: {
        revKey: expectedKey,
        status: "needs_check",
        message: this.opts.t("pmCloud.shipCheck.needsCheck"),
      },
      canPublish: false,
    };
  }

  private resolveValidatedQrPairForUrl(rawUrl: string): ValidatedCloudQrPair | null {
    let canonicalUrl: string;
    try {
      canonicalUrl = canonicalizeCloudQrUrl(rawUrl);
    } catch {
      return null;
    }

    if (this.failedQrUrls.has(canonicalUrl)) return null;
    const cached = this.validatedQrByUrl.get(canonicalUrl);
    if (cached) return { canonicalUrl, qrSvg: cached };

    try {
      const qrSvg = (this.opts.renderQrSvg ?? renderLocalCloudQrSvg)(canonicalUrl);
      if (!qrSvg.startsWith("<svg")) throw new Error("Invalid QR SVG");
      this.validatedQrByUrl.set(canonicalUrl, qrSvg);
      return { canonicalUrl, qrSvg };
    } catch {
      this.failedQrUrls.add(canonicalUrl);
      return null;
    }
  }

  private retryQrForUrl(canonicalUrl: string): void {
    try {
      const normalized = new URL(canonicalUrl.trim()).toString();
      this.failedQrUrls.delete(normalized);
      this.validatedQrByUrl.delete(normalized);
    } catch {
      this.failedQrUrls.delete(canonicalUrl);
      this.validatedQrByUrl.delete(canonicalUrl);
    }
    this.render();
  }

  private readProjectPointer(
    target: CloudProjectScope,
    response: CloudMyReleasesResponse,
  ): CloudPublishedRelease | null | undefined {
    const belongsToProject = (release: CloudPublishedRelease) =>
      release.projectKey === target.projectId && release.author.id === this.authStatus?.user?.id;
    const pointer = response.projectLatestRelease;
    if (pointer !== undefined) {
      return pointer === null || belongsToProject(pointer) ? pointer : undefined;
    }
    // Older servers still expose the latest marker on each release in the filtered list.
    const items = response.items.filter(belongsToProject);
    const latest = items.find((release) => release.isLatestRelease === true);
    if (latest) return latest;
    if (response.nextCursor === null &&
        items.length === 1 && items[0]?.isLatestRelease !== false) return items[0];
    return response.items.length === 0 && response.nextCursor === null ? null : undefined;
  }

  private getProjectPointer(target: CloudPublishTargetInfo): CloudPublishedRelease | null | undefined {
    return this.projectPointer?.projectSessionId === target.projectSessionId
      ? this.projectPointer.release
      : undefined;
  }

  private resolveExistingStableProject(
    target: CloudPublishTargetInfo | null,
  ): ExistingStableProjectContext | null {
    if (!target) return null;
    const pointer = this.getProjectPointer(target);
    const latest = pointer === undefined
      ? this.localReceipts.find((receipt) => receipt.projectSlug)
      : pointer;
    const slug = latest?.projectSlug;
    if (!latest || !slug || !isValidProjectSlug(slug)) return null;

    const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin);
    let projectUrl = latest.projectUrl;
    if (!projectUrl || !isAllowedCloudProjectUrl(projectUrl, originConfig, slug)) {
      projectUrl = buildPortalProjectUrl(slug, originConfig);
    }

    const latestRevisionNumber = "revision" in latest
      ? latest.cloudRevisionNumber ?? latest.revision
      : latest.revisionNumber ?? 1;
    const nextRevisionNumber = computeNextMonotonicRevisionNumber({
      currentLatestRevisionNumber: latestRevisionNumber,
      requestedRevisionNumber: target.revision,
    });

    return {
      slug,
      projectUrl,
      latestRevisionNumber,
      nextRevisionNumber,
    };
  }

  private resolveProjectRemixAttribution(
    target: CloudPublishTargetInfo | null,
  ): ResolvedRemixAttributionSummary | null {
    if (!target) return null;
    if (target.remixAttribution) {
      const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin);
      const checked = validateRemixAttributionRecord(target.remixAttribution, originConfig);
      if (checked.ok) {
        return {
          remixedFromReleaseId: checked.value.remixedFromReleaseId,
          remixedFromTitle: checked.value.remixedFromTitle,
          remixedFromAuthorHandle: checked.value.remixedFromAuthorHandle,
        };
      }
      if (
        isValidReleaseId(target.remixAttribution.remixedFromReleaseId) &&
        target.remixAttribution.remixedFromAuthorHandle.trim().length > 0 &&
        target.remixAttribution.remixedFromTitle.trim().length > 0
      ) {
        return {
          remixedFromReleaseId: target.remixAttribution.remixedFromReleaseId,
          remixedFromTitle: target.remixAttribution.remixedFromTitle.trim(),
          remixedFromAuthorHandle: target.remixAttribution.remixedFromAuthorHandle.trim(),
        };
      }
    }

    const projectItems = mergeManagedReleases(
      this.cloudReleases.filter((item) => item.projectKey === target.projectId),
      this.localReceipts,
      "project",
      target.projectId,
    );
    for (const item of projectItems) {
      if (
        item.remixedFromReleaseId &&
        isValidReleaseId(item.remixedFromReleaseId) &&
        item.remixedFromAuthorHandle
      ) {
        return {
          remixedFromReleaseId: item.remixedFromReleaseId,
          remixedFromTitle: item.remixedFromTitle || item.remixedFromReleaseId,
          remixedFromAuthorHandle: item.remixedFromAuthorHandle,
        };
      }
    }
    return null;
  }

  private clearActionErrors(): void {
    this.formError = "";
    this.publishError = "";
    this.stageGuardActionError = "";
    this.coverCaptureError = "";
  }

  private syncCoverWithTarget(useGamePoster = false): void {
    const resolve = this.opts.bridge.cloudResolveCloudCover;
    if (!resolve || this.publishBusy) return;
    const target = this.mode === "pressmake-cloud" && this.isModalVisible() ? this.getReadyTarget() : null;
    if (!useGamePoster && target && isSameCloudPublishTarget(this.coverTarget, target)) return;
    // Separate requests can share the same target object after a close/reopen.
    const request = target ? { ...target } : null;
    this.coverTarget = request;
    this.coverSync = null;
    this.coverCaptureError = "";
    if (!useGamePoster) {
      this.coverPreview = null;
      this.coverDataUrl = null;
      this.coverMeta = null;
    }
    if (!target?.artifactDigestHex) return;
    const { projectId, projectSessionId, revision, artifactDigestHex } = target;
    const current = () => this.coverTarget === request && this.isModalVisible() &&
      isSameCloudPublishTarget(this.getReadyTarget(), target);
    this.coverSync = resolve({
      projectId, projectSessionId, revision, artifactDigestHex, ...(useGamePoster ? { useGamePoster } : {}),
    }).then(async preview => {
      if (!current()) return;
      if (!preview && !useGamePoster) {
        const saved = await this.opts.onCaptureCleanCover?.(target, true);
        if (!current()) return;
        if (saved?.coverSha256Hex) {
          preview = {
            source: "stage_auto", hasPoster: false,
            coverDataUrl: saved.coverDataUrl, coverSha256Hex: saved.coverSha256Hex,
          };
        }
      }
      if (!preview || !isSafeCoverPreviewSrc(preview.coverDataUrl)) throw new Error();
      this.coverPreview = preview;
      this.coverDataUrl = preview.coverDataUrl;
      this.coverMeta = null;
      if (useGamePoster) this.includeCover = true;
      this.persistActiveDraft();
      this.opts.onCoverChanged?.(target);
    }).catch(() => {
      if (current()) this.coverCaptureError = this.opts.t("pmCloud.cover.unavailable");
    }).finally(() => {
      if (this.coverTarget === request) {
        this.coverSync = null;
        this.render();
      }
    });
  }

  private async uploadCover(target: CloudPublishTargetInfo, file: File): Promise<CloudDesktopSaveCoverResult> {
    if (file.size > CLOUD_LIMITS.maxCoverBytes || !/^image\/(png|webp|jpeg)$/.test(file.type)) throw new Error();
    const imageDataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = reject;
      reader.readAsDataURL(file);
    });
    if (!this.isModalVisible() || !isSameCloudPublishTarget(this.getReadyTarget(), target)) throw new Error();
    return this.opts.bridge.cloudSaveCloudCover!({
      projectId: target.projectId, projectSessionId: target.projectSessionId,
      captureMode: "custom_upload", imageDataUrl,
      ...(target.artifactDigestHex ? { target: { revision: target.revision, artifactDigestHex: target.artifactDigestHex } } : {}),
    });
  }

  async captureCleanCover(file?: File): Promise<CloudDesktopSaveCoverResult | null> {
    if (this.capturingCover || this.publishBusy || this.stageGuardActionBusy ||
        this.verifyThenPublishInFlight || this.quickFlowBusy || this.coverSync ||
        (file ? !this.opts.bridge.cloudSaveCloudCover : !this.opts.onCaptureCleanCover)) {
      return null;
    }
    const target = this.getReadyTarget();
    if (!target) return null;

    this.persistActiveDraft();
    const gen = this.generation;
    this.capturingCover = true;
    this.clearActionErrors();
    this.render();
    try {
      const saved = file ? await this.uploadCover(target, file) : await this.opts.onCaptureCleanCover!(target);
      if (gen !== this.generation || !isSameCloudPublishTarget(this.getReadyTarget(), target)) {
        return null;
      }
      if (saved) {
        if (isSafeCoverPreviewSrc(saved.coverDataUrl)) {
          this.coverDataUrl = saved.coverDataUrl;
        }
        this.coverPreview = saved.coverSha256Hex ? {
          source: file ? "upload" : "stage_manual", hasPoster: this.coverPreview?.hasPoster ?? false,
          coverDataUrl: saved.coverDataUrl, coverSha256Hex: saved.coverSha256Hex,
        } : null;
        this.opts.onCoverChanged?.(target);
        this.coverMeta = {
          width: saved.width,
          height: saved.height,
          bytes: saved.bytes,
          mimeType: saved.mimeType,
          captureMode: saved.captureMode,
        };
        this.includeCover = true;
        this.persistActiveDraft();
        if (!file) this.opts.showToast?.(
          this.opts.t("pmCloud.cover.capturedToast", {
            width: saved.width,
            height: saved.height,
          }),
          3000,
        );
      }
      return saved;
    } catch (err) {
      if (gen !== this.generation || !isSameCloudPublishTarget(this.getReadyTarget(), target)) {
        return null;
      }
      const msg = file ? this.opts.t("pmCloud.cover.uploadError") : this.opts.t("pmCloud.cover.captureError", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t) }),
      });
      this.coverCaptureError = msg;
      this.opts.showToast?.(msg, 3800);
      return null;
    } finally {
      if (gen === this.generation) {
        this.capturingCover = false;
        this.render();
      }
    }
  }

  private formatBytesValue(bytes: number): string {
    return (this.opts.formatBytes ?? defaultFormatBytes)(bytes);
  }

  private formatQrUrl(svg: string): string {
    return (this.opts.formatQrSvgDataUrl ?? defaultFormatQrSvgDataUrl)(svg);
  }

  private handleCopy(text: string, label: string): void {
    if (this.opts.copyText) {
      void this.opts.copyText(text, label);
      return;
    }
    const navClipboard = (globalThis as { navigator?: { clipboard?: { writeText?: (v: string) => Promise<void> } } })
      .navigator?.clipboard;
    if (navClipboard && typeof navClipboard.writeText === "function") {
      void navClipboard.writeText(text).catch(() => {});
    }
  }

  private handleOpenExternal(url: string): void {
    if (!isSafeExternalHttpUrl(url)) return;
    if (this.opts.openExternalUrl) {
      void this.opts.openExternalUrl(url);
      return;
    }
    this.handleCopy(url, this.opts.t("pmCloud.result.playUrlLabel"));
  }

  // ============================================================================
  // Auth Flows
  // ============================================================================

  private applyAuthStatus(status: CloudDesktopAuthStatus): void {
    const previous = this.authStatus;
    this.authStatus = status;
    if (previous?.user?.id === status.user?.id && previous?.portalOrigin === status.portalOrigin) return;
    if (previous?.signedIn) {
      this.clearActionErrors();
      this.endUnsubmittedIntent();
      this.visibilityTouchedByUser = false;
      this.allowRemix = false;
      this.persistActiveDraft();
    }
    this.releasesReqSeq++;
    this.releasesLoading = false;
    this.cloudReleases = [];
    this.projectPointer = null;
    this.lastPublishResult = null;
    this.lastPublishReused = false;
    this.activePublish = null;
    this.publishBusy = false;
    this.canceling = false;
    this.progressEvent = null;
  }

  async refreshAuthStatus(): Promise<CloudDesktopAuthStatus | null> {
    if (this.authBusy) return null;
    if (typeof this.opts.bridge.cloudGetAuthStatus !== "function") {
      this.authLoading = false;
      this.render();
      return null;
    }
    const gen = this.generation;
    const seq = ++this.authReqSeq;
    this.authLoading = true;
    this.authError = "";
    this.render();
    try {
      const status = await this.opts.bridge.cloudGetAuthStatus();
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.applyAuthStatus(status);
      if (status.signedIn) {
        this.pendingLogin = null;
        this.manualCodeOpen = false;
        this.manualCodeDraft = "";
      }
      return status;
    } catch (err) {
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t), stage: "auth" }),
      });
      return null;
    } finally {
      if (gen === this.generation && seq === this.authReqSeq) {
        this.authLoading = false;
        this.render();
      }
    }
  }

  async startBrowserLogin(provider: CloudAuthProvider): Promise<CloudBeginBrowserLoginResult | null> {
    if (this.authBusy || typeof this.opts.bridge.cloudBeginBrowserLogin !== "function") return null;
    const gen = this.generation;
    const seq = ++this.authReqSeq;
    this.authLoading = false;
    this.authBusy = true;
    this.authError = "";
    this.render();
    try {
      const result = await this.opts.bridge.cloudBeginBrowserLogin({ provider });
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.pendingLogin = { provider, result };
      this.checkedBrowserReturn = false;
      this.manualCodeOpen = !result.loopbackListening;
      return result;
    } catch (err) {
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t), stage: "auth" }),
      });
      return null;
    } finally {
      if (gen === this.generation && seq === this.authReqSeq) {
        this.authBusy = false;
        this.render();
      }
    }
  }

  async completeManualLogin(rawCode?: string): Promise<CloudDesktopAuthStatus | null> {
    if (this.authBusy || typeof this.opts.bridge.cloudCompleteDesktopLogin !== "function") return null;
    const code = (rawCode ?? this.manualCodeDraft).trim();
    if (!this.pendingLogin) {
      this.authError = this.opts.t("pmCloud.auth.manualNeedStart");
      this.render();
      return null;
    }
    if (!code) {
      this.authError = this.opts.t("pmCloud.auth.manualCodeEmpty");
      this.render();
      return null;
    }
    const gen = this.generation;
    const seq = ++this.authReqSeq;
    const state = this.pendingLogin.result.state;
    this.authLoading = false;
    this.authBusy = true;
    this.authError = "";
    this.render();
    try {
      const status = await this.opts.bridge.cloudCompleteDesktopLogin({ code, state });
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.applyAuthStatus(status);
      if (status.signedIn) {
        this.pendingLogin = null;
        this.manualCodeOpen = false;
        this.manualCodeDraft = "";
        this.opts.showToast?.(this.opts.t("pmCloud.auth.signedInToast"), 2800);
        void this.refreshReleases();
      }
      return status;
    } catch (err) {
      if (gen !== this.generation || seq !== this.authReqSeq) return null;
      this.authError = this.opts.t("pmCloud.auth.error", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t), stage: "auth" }),
      });
      return null;
    } finally {
      if (gen === this.generation && seq === this.authReqSeq) {
        this.authBusy = false;
        this.render();
      }
    }
  }

  async logout(): Promise<void> {
    if (this.authBusy || typeof this.opts.bridge.cloudLogout !== "function") return;
    this.endUnsubmittedIntent();
    const gen = this.generation;
    const seq = ++this.authReqSeq;
    this.authLoading = false;
    this.authBusy = true;
    this.authError = "";
    this.render();
    try {
      await this.opts.bridge.cloudLogout();
      if (gen !== this.generation || seq !== this.authReqSeq) return;
      this.applyAuthStatus({
        signedIn: false,
        portalOrigin: this.authStatus?.portalOrigin ?? "",
        user: null,
        quotas: null,
        expiresAt: null,
      });
      this.pendingLogin = null;
      this.manualCodeDraft = "";
      this.manualCodeOpen = false;
      this.cloudReleases = [];
      this.editingReleaseId = null;
      this.confirmingUnpublishId = null;
      this.opts.showToast?.(this.opts.t("pmCloud.auth.loggedOutToast"), 2600);
    } catch (err) {
      if (gen !== this.generation || seq !== this.authReqSeq) return;
      this.authError = this.opts.t("pmCloud.auth.error", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t), stage: "auth" }),
      });
    } finally {
      if (gen === this.generation && seq === this.authReqSeq) {
        this.authBusy = false;
        this.render();
      }
    }
  }

  // ============================================================================
  // Tags & Form Helpers
  // ============================================================================

  addTag(rawTag?: string): boolean {
    const candidate = (rawTag ?? this.tagDraft).trim().replace(/\s+/g, " ");
    this.tagError = "";
    if (!candidate) {
      this.tagDraft = "";
      return false;
    }
    if (this.tags.length >= CLOUD_LIMITS.maxTagsPerRelease) {
      this.tagError = this.opts.t("pmCloud.form.tagMaxError", { max: CLOUD_LIMITS.maxTagsPerRelease });
      this.render();
      return false;
    }
    if (this.tags.some((existing) => existing.toLowerCase() === candidate.toLowerCase())) {
      this.tagError = this.opts.t("pmCloud.form.tagDuplicateError");
      this.render();
      return false;
    }
    const check = validateReleaseMetadataInput({
      title: "valid-title",
      description: "",
      tags: [...this.tags, candidate],
      visibility: this.visibility,
    });
    if (!check.ok) {
      this.tagError = this.opts.t("pmCloud.form.tagInvalidError");
      this.render();
      return false;
    }
    this.tags = [...check.value.tags];
    this.tagDraft = "";
    this.tagError = "";
    this.formError = "";
    this.persistActiveDraft();
    this.render();
    return true;
  }

  removeTag(tagToRemove: string): void {
    this.tags = this.tags.filter((item) => item !== tagToRemove);
    this.tagError = "";
    this.persistActiveDraft();
    this.render();
  }

  // ============================================================================
  // Streaming Publish & Cancel
  // ============================================================================

  private handleProgressEvent(event: CloudUploadProgressEvent): void {
    const active = this.activePublish;
    if (!active?.attempt || event.publishOpId !== active.publishOpId ||
        (event.projectId && event.projectId !== active.target.projectId)) return;
    this.progressEvent = event;
    if (event.stage === "committing" || event.stage === "verifying" || event.stage === "done") {
      active.attempt.commitStarted = true;
      if (this.preCommitTarget === active.target) this.preCommitTarget = null;
    }
    if (event.stage === "canceled") {
      this.canceling = true;
    }
    this.render();
  }

  private findReusableSameArtifactReceipt(
    pointer: CloudPublishedRelease | null | undefined,
    target: CloudPublishTargetInfo,
  ): CloudLocalReleaseReceipt | null {
    if (!pointer || pointer.status !== "active" || pointer.isLatestRelease === false) return null;
    const targetDigest = target.artifactDigestHex?.trim().toLowerCase();
    if (!targetDigest || !/^[0-9a-f]{64}$/.test(targetDigest) ||
        pointer.artifactDigestHex?.toLowerCase() !== targetDigest ||
        !pointer.projectSlug || !isValidProjectSlug(pointer.projectSlug)) return null;
    const authorId = this.authStatus?.user?.id;
    if (!authorId || pointer.author.id !== authorId) return null;
    if (pointer.projectKey && pointer.projectKey !== target.projectId) return null;
    const activeOrigin = this.authStatus?.portalOrigin?.trim();
    const matched = this.localReceipts.find(
      (receipt) =>
        receipt.releaseId === pointer.releaseId &&
        receipt.artifactDigestHex.toLowerCase() === targetDigest &&
        (!activeOrigin || receipt.portalOrigin.trim() === activeOrigin),
    );
    return matched ?? null;
  }

  private buildReusedPublishResult(
    pointer: CloudPublishedRelease,
    receipt: CloudLocalReleaseReceipt,
  ): CloudDesktopPublishResult {
    const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin ?? receipt.portalOrigin);
    const slug = pointer.projectSlug ?? receipt.projectSlug;
    let projectUrl = pointer.projectUrl ?? receipt.projectUrl;
    if (slug && isValidProjectSlug(slug)) {
      if (!projectUrl || !isAllowedCloudProjectUrl(projectUrl, originConfig, slug)) {
        projectUrl = buildPortalProjectUrl(slug, originConfig);
      }
    }
    return {
      ok: true,
      release: {
        ...pointer,
        ...(slug ? { projectSlug: slug } : {}),
        ...(projectUrl ? { projectUrl } : {}),
      },
      receipt: {
        ...receipt,
        visibility: pointer.visibility,
        status: pointer.status,
        title: pointer.title,
        description: pointer.description,
        tags: [...pointer.tags],
        updatedAt: pointer.updatedAt,
        ...(slug ? { projectSlug: slug } : {}),
        ...(projectUrl ? { projectUrl } : {}),
      },
      ...(projectUrl ? { projectUrl } : {}),
      warnings: [],
    };
  }

  private formatExistingPointerUrl(pointer: CloudPublishedRelease): string {
    const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin);
    if (pointer.projectUrl && isSafeExternalHttpUrl(pointer.projectUrl)) {
      return pointer.projectUrl;
    }
    if (pointer.projectSlug && isValidProjectSlug(pointer.projectSlug)) {
      return buildPortalProjectUrl(pointer.projectSlug, originConfig);
    }
    return pointer.playUrl;
  }

  private async preparePublishTarget(expected: PublishTargetIdentity): Promise<CloudPrepareBeforePublishResult> {
    const initialTarget = this.getReadyTarget();
    if (!isSameCloudPublishTarget(initialTarget, expected) || !initialTarget) {
      return { ok: false, reason: this.opts.t("pmCloud.quick.targetChanged") };
    }
    const prepared = await this.opts.onPrepareBeforePublish?.(initialTarget);
    if (prepared && !prepared.ok) return prepared;
    const current = this.getReadyTarget();
    if (!isSameCloudPublishTarget(current, expected) ||
        (prepared && !isSameCloudPublishTarget(prepared.target ?? null, expected))) {
      return { ok: false, reason: this.opts.t("pmCloud.quick.targetChanged") };
    }
    return { ok: true, target: current! };
  }

  private confirmExistingProject(pointer: CloudPublishedRelease): void {
    this.quickFlowBanner = {
      tone: pointer.visibility === "public" ? "warn" : "info",
      kind: pointer.visibility === "public" ? "confirm-public" : "confirm-existing",
      message: this.opts.t(
        pointer.visibility === "public" ? "pmCloud.quick.confirmExistingPublic" : "pmCloud.quick.confirmExistingOther",
        { url: formatUrlHostAndPath(this.formatExistingPointerUrl(pointer)) },
      ),
    };
  }

  private async continueQuickPublish(
    target: CloudPublishTargetInfo,
    flowSeq: number,
  ): Promise<void> {
    const author = this.authStatus;
    if (!author?.signedIn || !author.user) return;
    const isCurrent = () => this.isFlowCurrent(flowSeq) && this.matchesAuthor(author);
    const [localReceipts, remote, readiness] = await Promise.all([
      this.opts.bridge.cloudListLocalReceipts?.({
        projectId: target.projectId,
        projectSessionId: target.projectSessionId,
      }).catch(() => null),
      this.opts.bridge.cloudListMyReleases?.({ limit: 30, projectId: target.projectId }),
      this.opts.onEnsureShipCheckReadiness?.(target).catch(() => null),
    ]);
    if (!isCurrent()) return;
    const pointer = remote ? this.readProjectPointer(target, remote) : undefined;
    if (!remote || pointer === undefined) {
      this.publishError = this.opts.t("pmCloud.result.pointerUnavailable");
      return;
    }

    const currentAuth = await this.refreshAuthStatus();
    if (!isCurrent() || !currentAuth?.signedIn) return;
    const prepared = await this.preparePublishTarget(target);
    if (!isCurrent()) return;
    if (!prepared.ok) {
      this.quickFlowBanner = {
        tone: "warn",
        kind: "target-changed",
        message: formatPublishErrorReason(prepared.reason, {
          locale: detectLocaleFromTranslator(this.opts.t),
          fallback: this.opts.t("pmCloud.quick.targetChanged"),
        }),
      };
      return;
    }

    if (localReceipts) this.localReceipts = [...localReceipts];
    if (this.releasesFilter === "project") this.cloudReleases = [...remote.items];
    this.projectPointer = { projectSessionId: target.projectSessionId, release: pointer };
    const matchingReceipt = this.findReusableSameArtifactReceipt(pointer, target);
    if (pointer && matchingReceipt) {
      this.lastPublishResult = this.buildReusedPublishResult(pointer, matchingReceipt);
      this.lastPublishReused = true;
      this.quickFlowBanner = null;
      return;
    }
    if (pointer) {
      this.visibility = pointer.visibility;
      this.visibilityTouchedByUser = false;
      this.allowRemix = false;
      this.persistActiveDraft();
      this.editingUpdateForm = true;
      this.confirmExistingProject(pointer);
      return;
    }
    this.title = target.projectName.slice(0, CLOUD_LIMITS.maxTitleLength);
    this.visibility = "unlisted";
    this.visibilityTouchedByUser = false;
    this.allowRemix = false;
    this.persistActiveDraft();

    if (this.opts.onEnsureShipCheckReadiness && !readiness) {
      this.publishError = this.opts.t("pmCloud.shipCheck.blockedError");
      return;
    }
    if (!this.resolveEffectiveShipCheck(target).canPublish) return;
    this.quickFlowBusy = false;
    await this.publish(target, { release: pointer });
  }

  private async runLanQuickPublicLinkFlow(expectedHandoff?: CloudQuickLinkHandoff): Promise<void> {
    if (this.publishBusy || this.verifyThenPublishInFlight || this.stageGuardActionBusy) return;
    const flowSeq = ++this.quickFlowSeq;
    this.preCommitTarget = expectedHandoff ?? null;
    this.quickFlowBusy = true;
    this.quickFlowBanner = {
      tone: "info",
      kind: "unlisted",
      message: this.opts.t("pmCloud.quick.unlistedNotice"),
    };
    this.lastPublishResult = null;
    this.lastPublishReused = false;
    this.clearActionErrors();
    this.render();

    try {
      if (!expectedHandoff || !/^[0-9a-f]{64}$/i.test(expectedHandoff.artifactDigestHex)) {
        this.quickFlowBanner = {
          tone: "warn",
          kind: "target-changed",
          message: this.opts.t("pmCloud.quick.targetChanged"),
        };
        await this.refreshAll();
        return;
      }
      const startingAuthor = this.authStatus;
      const prepared = await this.preparePublishTarget(expectedHandoff);
      if (!this.isFlowCurrent(flowSeq)) return;
      if (!prepared.ok || !prepared.target) {
        const locale = detectLocaleFromTranslator(this.opts.t);
        this.publishError = prepared.reason
          ? sanitizeRenderedPublishError(prepared.reason, {
              locale,
              fallback: this.opts.t("pmCloud.quick.targetChanged"),
            })
          : this.opts.t("pmCloud.quick.targetChanged");
        await this.refreshAll();
        return;
      }
      const auth = await this.refreshAuthStatus();
      if (!this.isFlowCurrent(flowSeq) || (startingAuthor?.signedIn && !this.matchesAuthor(startingAuthor))) return;
      if (!auth?.signedIn) {
        await this.refreshReleases();
        return;
      }
      await this.continueQuickPublish(prepared.target, flowSeq);
    } catch (err) {
      if (this.isFlowCurrent(flowSeq)) {
        const locale = detectLocaleFromTranslator(this.opts.t);
        this.publishError = this.opts.t("pmCloud.result.error", {
          error: formatPublishErrorReason(err, { locale }),
        });
      }
    } finally {
      this.finishQuickFlow(flowSeq);
    }
  }

  private finishQuickFlow(flowSeq: number): void {
    if (flowSeq === this.quickFlowSeq) {
      this.preCommitTarget = null;
      this.quickFlowBusy = false;
      this.render();
    }
  }

  async runStageGuardAction(guard: CloudStageGuardBlocked): Promise<boolean> {
    if (!guard.action || this.stageGuardActionBusy || this.publishBusy ||
        this.verifyThenPublishInFlight || this.quickFlowBusy) return false;
    const current = this.resolveStageGuard();
    if (current.kind !== "blocked" || current.reason !== guard.reason ||
        current.revision !== guard.revision || current.nextRevision !== guard.nextRevision) return false;
    if (guard.action.id === "open-export-fallback") {
      if (this.opts.onOpenExportFallback) {
        this.opts.onOpenExportFallback();
      } else {
        this.setMode("self-host");
      }
      return true;
    }
    if (!this.opts.onStageGuardAction || !this.isModalVisible()) return false;

    const gen = this.generation;
    const flowSeq = ++this.quickFlowSeq;
    const initialAuthor = this.authStatus;
    this.stageGuardActionBusy = true;
    this.clearActionErrors();
    this.lastPublishResult = null;
    this.lastPublishReused = false;
    this.render();

    const locale = detectLocaleFromTranslator(this.opts.t);
    let result: CloudStageGuardActionResult;
    try {
      result = await this.opts.onStageGuardAction(guard.action.id, guard);
    } catch (err) {
      result = { ok: false, errorMessage: formatPublishErrorReason(err, { locale }) };
    } finally {
      if (gen === this.generation) this.stageGuardActionBusy = false;
    }
    if (!this.isFlowCurrent(flowSeq)) {
      if (gen === this.generation) this.render();
      return false;
    }
    if (!result.ok) {
      this.stageGuardActionError = result.errorMessage
        ? sanitizeRenderedPublishError(result.errorMessage, { locale })
        : "";
      this.syncDraftWithTarget();
      this.render();
      return false;
    }

    this.syncDraftWithTarget();
    if (guard.action.id !== "save-and-publish" || !result.continuePublish || !result.target) {
      this.render();
      return true;
    }
    const target = result.target;
    this.preCommitTarget = target;
    this.quickFlowBusy = true;
    this.render();
    try {
      if (!initialAuthor?.signedIn) {
        // A save begun while signed out can claim its new revision, but login needs a fresh Publish click.
        await this.refreshAll();
        return true;
      }
      if (!this.matchesAuthor(initialAuthor)) return false;
      await this.continueQuickPublish(target, flowSeq);
      return true;
    } catch (err) {
      if (this.isFlowCurrent(flowSeq)) {
        this.publishError = this.opts.t("pmCloud.result.error", {
          error: formatPublishErrorReason(err, { locale }),
        });
      }
      return false;
    } finally {
      this.finishQuickFlow(flowSeq);
    }
  }

  private validatePublishForm(target: CloudPublishTargetInfo | CloudPublishDraftContext | null): CloudReleaseMetadataInput | null {
    if (this.tagDraft.trim() && !this.addTag(this.tagDraft)) return null;

    const title = this.title.trim();
    const slug = this.projectSlug.trim().toLowerCase();
    const trimmedDesc = this.description.trim();
    const trimmedNote = this.releaseNote.trim();
    const combinedDescription = trimmedNote
      ? trimmedDesc
        ? `${trimmedDesc}\n\n${trimmedNote}`
        : trimmedNote
      : this.description;
    if (title.length < CLOUD_LIMITS.minTitleLength || title.length > CLOUD_LIMITS.maxTitleLength) {
      this.formError = this.opts.t("pmCloud.form.validationTitle");
    } else if (combinedDescription.trim().length > CLOUD_LIMITS.maxDescriptionLength) {
      this.formError = this.opts.t("pmCloud.form.validationDesc", { max: CLOUD_LIMITS.maxDescriptionLength });
    } else if (slug && !isValidProjectSlug(slug)) {
      this.formError = this.opts.t("pmCloud.stable.slugInvalidError");
    } else {
      const attribution = target && "engineId" in target
        ? this.resolveProjectRemixAttribution(target as CloudPublishTargetInfo)
        : null;
      const validated = validateReleaseMetadataInput({
        title,
        description: combinedDescription,
        tags: this.tags,
        visibility: this.visibility,
        ...(slug ? { projectSlug: slug } : {}),
        ...(this.allowRemix ? { allowRemix: true } : {}),
        ...(attribution ? { remixedFromReleaseId: attribution.remixedFromReleaseId } : {}),
      });
      if (validated.ok) return validated.value;
      this.formError = this.opts.t("pmCloud.form.validationGeneric", {
        error: formatPublishErrorReason(validated.error, {
          locale: detectLocaleFromTranslator(this.opts.t),
        }),
      });
    }
    this.render();
    return null;
  }

  private isAutoSealableGuard(guard: CloudStageGuardEvaluation): boolean {
    return (
      guard.kind === "blocked" &&
      typeof this.opts.onStageGuardAction === "function" &&
      ((guard.reason === "preset_demo" && guard.action?.id === "verify-v1") ||
        (guard.reason === "dirty_draft" && guard.action?.id === "save-and-publish"))
    );
  }

  /**
   * True 1-click publish flow: seamlessly seals unsealed v0 / dirty drafts and runs
   * pre-publish verification under the hood before uploading.
   */
  async handlePrimaryPublishClick(): Promise<CloudDesktopPublishResult | null> {
    if (this.capturingCover || this.publishBusy || this.stageGuardActionBusy || this.verifyThenPublishInFlight ||
        this.quickFlowBusy || !this.isModalVisible()) {
      return null;
    }
    this.clearActionErrors();
    this.syncDraftWithTarget();
    const author = this.authStatus;
    if (!author?.signedIn || !author.user) {
      this.formError = this.opts.t("pmCloud.form.signInFirstHint");
      this.render();
      return null;
    }
    const guard = this.resolveStageGuard();
    if (guard.kind === "blocked" && this.isAutoSealableGuard(guard) && guard.action) {
      const draftSource = this.getEffectiveDraftSource();
      if (draftSource && !this.validatePublishForm(draftSource)) return null;
      if (!draftSource && this.title.trim().length > CLOUD_LIMITS.maxTitleLength) {
        this.formError = this.opts.t("pmCloud.form.validationTitle");
        this.render();
        return null;
      }
      this.persistActiveDraft();

      const gen = this.generation;
      const flowSeq = ++this.quickFlowSeq;
      const isCurrent = () => this.isFlowCurrent(flowSeq) && this.matchesAuthor(author);
      this.autoSealPhase = "preparing";
      this.stageGuardActionBusy = true;
      this.lastPublishResult = null;
      this.lastPublishReused = false;
      this.render();

      const sealLocale = detectLocaleFromTranslator(this.opts.t);
      let sealResult: CloudStageGuardActionResult;
      try {
        sealResult = await this.opts.onStageGuardAction!(guard.action.id, guard);
      } catch (err) {
        sealResult = { ok: false, errorMessage: formatPublishErrorReason(err, { locale: sealLocale }) };
      } finally {
        if (gen === this.generation) {
          this.stageGuardActionBusy = false;
          this.autoSealPhase = null;
        }
      }
      if (!isCurrent()) {
        if (gen === this.generation) this.render();
        return null;
      }
      if (!sealResult.ok || !sealResult.target) {
        this.formError = sealResult.errorMessage
          ? sanitizeRenderedPublishError(sealResult.errorMessage, {
              locale: sealLocale,
              fallback: this.opts.t("pmCloud.autoSeal.failed"),
            })
          : this.opts.t("pmCloud.autoSeal.failed");
        this.render();
        return null;
      }
      // Carry over the user's edited title/description/visibility/remix onto the newly sealed revision.
      if (!this.title.trim()) {
        this.title = sealResult.target.projectName.slice(0, CLOUD_LIMITS.maxTitleLength);
      }
      this.migrateDraftToTarget(sealResult.target);
      return this.verifyAndPublish(sealResult.target);
    }

    if (guard.kind === "ready") return this.verifyAndPublish(guard.target);

    this.formError = guard.description;
    this.render();
    return null;
  }

  async verifyAndPublish(
    expectedTarget?: CloudPublishTargetInfo,
    confirmedPointer?: { readonly release: CloudPublishedRelease | null },
  ): Promise<CloudDesktopPublishResult | null> {
    if (this.publishBusy || this.verifyThenPublishInFlight ||
        this.stageGuardActionBusy || this.quickFlowBusy || !this.isModalVisible()) return null;
    this.clearActionErrors();
    this.syncDraftWithTarget();
    const guard = this.resolveStageGuard();
    if (guard.kind !== "ready" || (expectedTarget && !isSameCloudPublishTarget(guard.target, expectedTarget))) {
      this.formError = guard.kind === "blocked" ? guard.description : this.opts.t("pmCloud.quick.targetChanged");
      this.render();
      return null;
    }
    const target = guard.target;
    const author = this.authStatus;
    if (!author?.signedIn || !author.user) {
      this.formError = this.opts.t("pmCloud.form.signInFirstHint");
      this.render();
      return null;
    }
    if (!this.opts.bridge.cloudPublishRevision) {
      this.formError = this.opts.t("pmCloud.bridgeUnavailable");
      this.render();
      return null;
    }
    if (!this.validatePublishForm(target)) return null;
    this.persistActiveDraft();

    const gen = this.generation;
    const flowSeq = ++this.quickFlowSeq;
    const isCurrent = () => this.isFlowCurrent(flowSeq) && this.matchesAuthor(author);
    this.preCommitTarget = target;
    this.verifyThenPublishInFlight = true;
    this.lastPublishResult = null;
    this.render();

    const locale = detectLocaleFromTranslator(this.opts.t);
    try {
      const before = await this.preparePublishTarget(target);
      if (!isCurrent()) return null;
      if (!before.ok) {
        this.formError = before.reason
          ? sanitizeRenderedPublishError(before.reason, {
              locale,
              fallback: this.opts.t("pmCloud.quick.targetChanged"),
            })
          : this.opts.t("pmCloud.quick.targetChanged");
        return null;
      }

      const confirmed = await this.opts.onEnsureShipCheckReadiness?.(target);
      if (!isCurrent() || !isSameCloudPublishTarget(this.getReadyTarget(), target)) return null;
      if ((this.opts.onEnsureShipCheckReadiness && (!confirmed ||
          confirmed.revKey !== makeDraftKey(target) ||
          (confirmed.casVersion !== undefined && confirmed.casVersion !== target.casVersion) ||
          (target.artifactDigestHex && confirmed.artifactDigestHex !== target.artifactDigestHex) ||
          (confirmed.status !== "passed" && !confirmed.canVerifyOnPublish))) ||
          !this.resolveEffectiveShipCheck(target).canPublish) {
        const fallback = this.opts.t("pmCloud.shipCheck.blockedError");
        this.formError = confirmed?.status === "failed"
          ? formatPublishErrorReason(confirmed.reasons?.[0] ?? confirmed.message, { locale, fallback })
          : fallback;
        return null;
      }
    } catch (err) {
      if (isCurrent()) {
        this.formError = this.opts.t("pmCloud.result.error", {
          error: formatPublishErrorReason(err, { locale, stage: "recheck" }),
        });
      }
      return null;
    } finally {
      if (gen === this.generation) {
        this.verifyThenPublishInFlight = false;
        if (flowSeq === this.quickFlowSeq) this.preCommitTarget = null;
        this.render();
      }
    }
    if (!isCurrent()) return null;
    // The publish preflight flushes edits again and checks the sealed identity and author after the gate.
    return this.publish(target, confirmedPointer);
  }

  private publishResultMatches(
    result: CloudDesktopPublishResult,
    target: CloudPublishTargetInfo,
    metadata: CloudReleaseMetadataInput,
    author: CloudDesktopAuthStatus,
  ): boolean {
    if (!target.artifactDigestHex) return true;
    const { release, receipt } = result;
    const digest = target.artifactDigestHex.toLowerCase();
    return result.ok && receipt.releaseId === release.releaseId &&
      receipt.portalOrigin === author.portalOrigin && release.author.id === author.user?.id &&
      release.projectKey === target.projectId && receipt.revision === target.revision &&
      /^[0-9a-f]{64}$/.test(digest) && receipt.artifactDigestHex?.toLowerCase() === digest &&
      release.artifactDigestHex?.toLowerCase() === digest &&
      receipt.visibility === metadata.visibility && release.visibility === metadata.visibility &&
      Boolean(receipt.allowRemix) === Boolean(metadata.allowRemix) &&
      Boolean(release.allowRemix) === Boolean(metadata.allowRemix) &&
      release.status === "active" && receipt.status === "active" && release.isLatestRelease !== false &&
      Boolean(release.projectSlug && release.projectSlug === receipt.projectSlug &&
        isValidProjectSlug(release.projectSlug));
  }

  async publish(
    expectedTarget?: CloudPublishTargetInfo,
    confirmedPointer?: { readonly release: CloudPublishedRelease | null },
  ): Promise<CloudDesktopPublishResult | null> {
    if (this.publishBusy || this.stageGuardActionBusy || this.verifyThenPublishInFlight ||
        this.quickFlowBusy || !this.isModalVisible()) return null;
    this.clearActionErrors();
    this.syncDraftWithTarget();
    const guard = this.resolveStageGuard();
    if (guard.kind !== "ready" || (expectedTarget && !isSameCloudPublishTarget(guard.target, expectedTarget))) {
      this.formError = guard.kind === "blocked" ? guard.description : this.opts.t("pmCloud.quick.targetChanged");
      this.render();
      return null;
    }
    const target = guard.target;
    const author = this.authStatus;
    if (!author?.signedIn || !author.user) {
      this.formError = this.opts.t("pmCloud.form.signInFirstHint");
      this.render();
      return null;
    }
    const publishRevision = this.opts.bridge.cloudPublishRevision;
    if (!publishRevision) {
      this.formError = this.opts.t("pmCloud.bridgeUnavailable");
      this.render();
      return null;
    }
    if (!this.resolveEffectiveShipCheck(target).canPublish) {
      this.formError = this.opts.t("pmCloud.shipCheck.blockedError");
      this.render();
      return null;
    }

    if (this.capturingCover) return null;
    if (this.includeCover && this.opts.bridge.cloudResolveCloudCover) {
      const flow = this.quickFlowSeq;
      if (this.coverSync) await this.coverSync;
      if (!this.isFlowCurrent(flow) || this.publishBusy || !this.matchesAuthor(author) ||
          !isSameCloudPublishTarget(this.getReadyTarget(), target)) return null;
      if (!this.coverPreview || !isSameCloudPublishTarget(this.coverTarget, target)) {
        this.formError = this.opts.t("pmCloud.cover.unavailable");
        this.moreOptionsOpen = true;
        this.render();
        return null;
      }
    }
    const validated = this.validatePublishForm(target);
    if (!validated) return null;
    const gen = this.generation;
    const flowSeq = ++this.quickFlowSeq;
    const sessionId = target.projectSessionId;
    const expectedDigestHex = target.artifactDigestHex?.toLowerCase();
    const conflictMessage = this.opts.t("pmCloud.result.revisionConflictHint");
    const includeCover = this.includeCover;
    const expectedCoverSha256Hex = includeCover ? this.coverPreview?.coverSha256Hex : undefined;
    const fingerprint = buildPublishOperationFingerprint({
      ...validated,
      projectKey: target.projectId,
      revision: target.revision,
      ...(expectedDigestHex ? { artifactDigestHex: expectedDigestHex } : {}),
      includeCover,
      coverFingerprint: expectedCoverSha256Hex ?? this.coverDataUrl,
    });
    const opKey = JSON.stringify([author.portalOrigin, author.user.id, fingerprint]);
    const attempt = this.pendingPublishAttempts.get(opKey);
    const recoveringCommit = attempt?.commitStarted === true;
    const publishOpId = attempt?.publishOpId ?? (this.opts.createPublishOpId ?? defaultCreatePublishOpId)();
    const active: ActivePublish = { publishOpId, target, attempt: null };

    this.persistActiveDraft();
    this.activePublish = active;
    this.preCommitTarget = target;
    this.publishBusy = true;
    this.canceling = false;
    this.lastPublishResult = null;
    this.lastPublishReused = false;
    this.progressEvent = {
      publishOpId,
      projectId: target.projectId,
      revision: target.revision,
      stage: "preflight",
      completedFiles: 0,
      totalFiles: 0,
      uploadedBytes: 0,
      totalBytes: 0,
    };
    this.render();

    const isCurrent = () => this.activePublish === active && this.matchesAuthor(author);
    const isCurrentPreCommit = () => isCurrent() && this.isFlowCurrent(flowSeq);
    const verifyTarget = async (): Promise<boolean> => {
      const prep = await this.preparePublishTarget(target);
      if (!isCurrentPreCommit()) return false;
      if (!prep.ok) {
        this.publishError = prep.reason
          ? sanitizeRenderedPublishError(prep.reason, {
              locale: detectLocaleFromTranslator(this.opts.t),
              fallback: this.opts.t("pmCloud.quick.targetChanged"),
            })
          : this.opts.t("pmCloud.quick.targetChanged");
        return false;
      }
      return true;
    };

    try {
      if (!(await verifyTarget())) return null;

      let metadata = attempt?.metadata;
      if (!metadata) {
        const previousPointer = this.getProjectPointer(target);
        let pointer: CloudPublishedRelease | null | undefined;
        if (confirmedPointer) {
          pointer = confirmedPointer.release;
        } else {
          const list = this.opts.bridge.cloudListMyReleases;
          if (!list) throw new Error(this.opts.t("pmCloud.result.pointerUnavailable"));
          const response = await list({ limit: 30, projectId: target.projectId });
          if (!isCurrentPreCommit()) return null;
          pointer = this.readProjectPointer(target, response);
        }
        if (pointer === undefined) throw new Error(this.opts.t("pmCloud.result.pointerUnavailable"));
        this.projectPointer = { projectSessionId: sessionId, release: pointer };
        if ((validated.projectSlug && pointer?.projectSlug && validated.projectSlug !== pointer.projectSlug) ||
            (!confirmedPointer && previousPointer !== undefined &&
              previousPointer?.releaseId !== pointer?.releaseId)) {
          this.syncVisibilityFromPointerIfUntouched(pointer);
          this.publishError = conflictMessage;
          return null;
        }
        if (validated.visibility !== (pointer?.visibility ?? "unlisted") && !this.visibilityTouchedByUser) {
          this.syncVisibilityFromPointerIfUntouched(pointer);
          if (pointer) this.confirmExistingProject(pointer);
          else this.publishError = conflictMessage;
          return null;
        }
        metadata = {
          ...validated,
          ...(pointer?.projectSlug ? { projectSlug: pointer.projectSlug } : {}),
          ...(pointer ? { expectedLatestReleaseId: pointer.releaseId } : {}),
          ...(pointer?.revisionNumber !== undefined ? { expectedLatestRevisionNumber: pointer.revisionNumber } : {}),
        };
      }

      if (!confirmedPointer && this.opts.bridge.cloudGetAuthStatus) {
        const status = await this.refreshAuthStatus();
        if (!isCurrentPreCommit() || !status?.signedIn) return null;
      }
      if (!(await verifyTarget()) || !isCurrentPreCommit() ||
          !isSameCloudPublishTarget(this.getReadyTarget(), target)) return null;
      if (!this.resolveEffectiveShipCheck(target).canPublish) {
        this.publishError = this.opts.t("pmCloud.shipCheck.blockedError");
        return null;
      }

      // Once submitted, every retry uses the frozen metadata and pointer for this operation.
      active.attempt = attempt ?? { publishOpId, metadata, commitStarted: false };
      this.pendingPublishAttempts.set(opKey, active.attempt);
      const result = await publishRevision({
        publishOpId,
        projectId: target.projectId,
        projectSessionId: sessionId,
        expectedCloudAuthorId: author.user.id,
        ...(target.casVersion !== undefined ? { expectedCasVersion: target.casVersion } : {}),
        revision: target.revision,
        ...(expectedDigestHex ? { expectedArtifactDigestHex: expectedDigestHex } : {}),
        title: metadata.title,
        description: metadata.description,
        tags: [...metadata.tags],
        visibility: metadata.visibility,
        includeCover,
        ...(expectedCoverSha256Hex ? { expectedCoverSha256Hex } : {}),
        ...(metadata.projectSlug ? { projectSlug: metadata.projectSlug } : {}),
        ...(metadata.expectedLatestReleaseId ? { expectedLatestReleaseId: metadata.expectedLatestReleaseId } : {}),
        ...(metadata.expectedLatestRevisionNumber !== undefined
          ? { expectedLatestRevisionNumber: metadata.expectedLatestRevisionNumber } : {}),
        ...(metadata.allowRemix ? { allowRemix: true } : {}),
        ...(metadata.remixedFromReleaseId ? { remixedFromReleaseId: metadata.remixedFromReleaseId } : {}),
      });
      if (!this.publishResultMatches(result, target, metadata, author)) {
        active.attempt.commitStarted = true;
        if (isCurrent()) this.publishError = this.opts.t("pmCloud.result.receiptMismatch");
        return null;
      }
      this.pendingPublishAttempts.delete(opKey);
      if (!isCurrent()) return null;

      this.lastPublishResult = result;
      this.editingUpdateForm = false;
      this.qrExpanded = false;
      this.confirmingUnpublishId = null;
      this.quickFlowBanner = null;
      this.cloudReleases = [
        result.release,
        ...this.cloudReleases
          .filter((item) => item.releaseId !== result.release.releaseId)
          .map((item) => result.release.isLatestRelease !== false && result.release.projectKey === item.projectKey
            ? { ...item, isLatestRelease: false }
            : item),
      ];
      this.projectPointer = result.release.isLatestRelease === false
        ? null
        : { projectSessionId: sessionId, release: result.release };
      this.localReceipts = [
        result.receipt,
        ...this.localReceipts.filter((item) => item.releaseId !== result.receipt.releaseId),
      ];
      this.opts.onPublished?.(result, target);
      this.opts.showToast?.(this.opts.t("pmCloud.result.publishedToast"), 4000);
      void this.refreshAuthStatus();
      void this.refreshReleases();
      return result;
    } catch (err) {
      const failure = parsePublishFailure(errorToMessage(err));
      const code = failure?.code ?? publishErrorCode(err);
      const wasCanceled = isAbortOrCancelError(err, code);
      const terminal = isTerminalPublishError(code);
      const commitStarted = active.attempt?.commitStarted || failure?.stage === "commit";
      // A rejection before a recovery replay cannot settle the previous commit.
      // A revision conflict, in contrast, requires a fresh server pointer.
      const interruptedCommit = code === "PUBLISH_COMMIT_IN_PROGRESS" ||
        (commitStarted && code !== "REVISION_CONFLICT" && (
          recoveringCommit || !terminal || code === "CONFLICT" || code === "RELEASE_IMMUTABLE" ||
          (failure?.stage === "commit" && (failure.status === undefined || failure.status >= 500 || failure.status < 300))
        ));
      if (interruptedCommit && active.attempt) active.attempt.commitStarted = true;
      if (active.attempt && !interruptedCommit && (terminal || wasCanceled)) {
        this.pendingPublishAttempts.delete(opKey);
      }
      if (!isCurrent()) return null;
      const locale = detectLocaleFromTranslator(this.opts.t);
      const reference = failure ? tr("诊断码 ", " Reference ", locale) + failure.reference : "";
      if (code === "COVER_INVALID" && this.opts.bridge.cloudResolveCloudCover) {
        this.coverTarget = null;
      }
      if (isRevisionConflictError(err, code)) {
        this.projectPointer = null;
        this.publishError = conflictMessage + reference;
        this.opts.showToast?.(this.publishError, 4200);
        void this.refreshReleases();
      } else if (wasCanceled && !interruptedCommit) {
        this.opts.showToast?.(this.opts.t("pmCloud.progress.canceledToast"), 2800);
      } else {
        this.publishError = interruptedCommit
          ? this.opts.t("pmCloud.result.confirmRetry") + reference
          : this.opts.t("pmCloud.result.error", {
              error: formatPublishErrorReason(err, { locale, stage: active.attempt ? "prepare" : "list" }),
            });
        this.opts.showToast?.(this.publishError, 4200);
      }
      return null;
    } finally {
      if (this.activePublish === active) {
        this.activePublish = null;
        this.publishBusy = false;
        this.syncCoverWithTarget();
        if (active.attempt && isSameCloudPublishTarget(this.getReadyTarget(), target)) {
          void this.opts.onEnsureShipCheckReadiness?.(target).then(() => this.notifyShipCheckChanged()).catch(() => {});
        }
        this.canceling = false;
        this.progressEvent = null;
        if (gen === this.generation && flowSeq === this.quickFlowSeq) this.preCommitTarget = null;
        this.render();
      }
    }
  }

  async cancelPublish(): Promise<boolean> {
    const active = this.activePublish;
    if (!active || this.canceling) return false;
    if (!active.attempt) {
      this.activePublish = null;
      this.preCommitTarget = null;
      this.publishBusy = false;
      this.progressEvent = null;
      this.render();
      return true;
    }
    if (!this.opts.bridge.cloudCancelPublish) return false;
    this.canceling = true;
    this.render();
    try {
      const res = await this.opts.bridge.cloudCancelPublish({ publishOpId: active.publishOpId });
      if (this.activePublish !== active) return false;
      if (res.canceled && this.progressEvent && !active.attempt.commitStarted) {
        this.progressEvent = { ...this.progressEvent, stage: "canceled" };
      } else if (!res.canceled) {
        this.canceling = false;
      }
      this.render();
      return res.canceled;
    } catch (err) {
      if (this.activePublish === active) {
        this.canceling = false;
        this.publishError = this.opts.t("pmCloud.result.error", {
          error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t) }),
        });
        this.render();
      }
      return false;
    }
  }

  // ============================================================================
  // Published Releases Manager
  // ============================================================================

  async refreshReleases(): Promise<void> {
    const target = this.getProjectScope();
    const gen = this.generation;
    const seq = ++this.releasesReqSeq;
    const sessionId = target?.projectSessionId;
    const canListLocal = Boolean(target && typeof this.opts.bridge.cloudListLocalReceipts === "function");
    const canListRemote = Boolean(
      this.authStatus?.signedIn && typeof this.opts.bridge.cloudListMyReleases === "function",
    );

    if (!canListLocal && !canListRemote) {
      this.releasesLoading = false;
      this.render();
      return;
    }

    this.releasesLoading = true;
    this.releasesError = "";
    this.render();

    const errors: string[] = [];

    const localPromise = canListLocal && target
      ? this.opts.bridge
          .cloudListLocalReceipts!({
            projectId: target.projectId,
            projectSessionId: target.projectSessionId,
          })
          .catch((err) => {
            errors.push(formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t) }));
            return null;
          })
      : Promise.resolve(null);

    const remotePromise = canListRemote
      ? this.opts.bridge
          .cloudListMyReleases!({
            limit: 30,
            ...(this.releasesFilter === "project" && target ? { projectId: target.projectId } : {}),
          })
          .catch((err) => {
            errors.push(formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t) }));
            return null;
          })
      : Promise.resolve(null);

    const projectPointerPromise =
      canListRemote &&
      target &&
      this.releasesFilter === "all"
        ? this.opts.bridge
            .cloudListMyReleases!({
              limit: 30,
              projectId: target.projectId,
            })
            .catch(() => null)
        : Promise.resolve(null);

    const [localRes, remoteRes, projectPointerRes] = await Promise.all([
      localPromise,
      remotePromise,
      projectPointerPromise,
    ]);
    if (!this.isCurrent(gen, sessionId) || seq !== this.releasesReqSeq) return;

    if (localRes) {
      this.localReceipts = [...localRes];
    }
    if (remoteRes) {
      this.cloudReleases = [...remoteRes.items];
      if (this.releasesFilter === "project" && target) {
        const release = this.readProjectPointer(target, remoteRes);
        if (release !== undefined) {
          this.projectPointer = { projectSessionId: target.projectSessionId, release };
          this.syncVisibilityFromPointerIfUntouched(release);
        }
      }
    }
    if (projectPointerRes && target) {
      const release = this.readProjectPointer(target, projectPointerRes);
      if (release !== undefined) {
        this.projectPointer = { projectSessionId: target.projectSessionId, release };
        this.syncVisibilityFromPointerIfUntouched(release);
      }
    }
    if (errors.length > 0) {
      this.releasesError = this.opts.t("pmCloud.releases.loadError", { error: errors[0]! });
    }
    this.releasesLoading = false;
    this.render();
  }

  async toggleReleaseVisibility(item: ManagedCloudReleaseItem): Promise<CloudPublishedRelease | null> {
    if (
      this.mutatingReleaseId ||
      !this.authStatus?.signedIn ||
      item.status !== "active" ||
      typeof this.opts.bridge.cloudUpdateRelease !== "function"
    ) {
      return null;
    }
    const target = this.getProjectScope();
    const gen = this.generation;
    const sessionId = target?.projectSessionId;
    const nextVisibility: CloudVisibility = item.visibility === "public" ? "unlisted" : "public";
    this.mutatingReleaseId = item.releaseId;
    this.releasesError = "";
    this.render();
    try {
      const updated = await this.opts.bridge.cloudUpdateRelease({
        releaseId: item.releaseId,
        patch: { visibility: nextVisibility },
        ...(target ? { projectId: target.projectId, projectSessionId: target.projectSessionId } : {}),
      });
      if (!this.isCurrent(gen, sessionId)) return null;
      this.applyUpdatedRelease(updated);
      this.opts.showToast?.(this.opts.t("pmCloud.releases.visibilityUpdatedToast"), 2600);
      return updated;
    } catch (err) {
      if (!this.isCurrent(gen, sessionId)) return null;
      const msg = this.opts.t("pmCloud.releases.actionError", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t) }),
      });
      this.releasesError = msg;
      this.opts.showToast?.(msg, 3800);
      return null;
    } finally {
      if (this.isCurrent(gen, sessionId)) {
        this.mutatingReleaseId = null;
        this.render();
      }
    }
  }

  async toggleReleaseAllowRemix(item: ManagedCloudReleaseItem): Promise<CloudPublishedRelease | null> {
    if (
      this.mutatingReleaseId ||
      !this.authStatus?.signedIn ||
      item.status !== "active" ||
      typeof this.opts.bridge.cloudUpdateRelease !== "function"
    ) {
      return null;
    }
    const target = this.getProjectScope();
    const gen = this.generation;
    const sessionId = target?.projectSessionId;
    const nextAllowRemix = !Boolean(item.allowRemix);
    this.mutatingReleaseId = item.releaseId;
    this.releasesError = "";
    this.render();
    try {
      const updated = await this.opts.bridge.cloudUpdateRelease({
        releaseId: item.releaseId,
        patch: { allowRemix: nextAllowRemix },
        ...(target ? { projectId: target.projectId, projectSessionId: target.projectSessionId } : {}),
      });
      if (!this.isCurrent(gen, sessionId)) return null;
      this.applyUpdatedRelease(updated);
      this.opts.showToast?.(this.opts.t("pmCloud.releases.remixUpdatedToast"), 2600);
      return updated;
    } catch (err) {
      if (!this.isCurrent(gen, sessionId)) return null;
      const msg = this.opts.t("pmCloud.releases.actionError", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t) }),
      });
      this.releasesError = msg;
      this.opts.showToast?.(msg, 3800);
      return null;
    } finally {
      if (this.isCurrent(gen, sessionId)) {
        this.mutatingReleaseId = null;
        this.render();
      }
    }
  }

  async saveReleaseEdit(releaseId: string): Promise<CloudPublishedRelease | null> {
    if (
      this.mutatingReleaseId ||
      !this.authStatus?.signedIn ||
      typeof this.opts.bridge.cloudUpdateRelease !== "function"
    ) {
      return null;
    }
    const validated = validateUpdateReleaseRequest({
      title: this.editTitleDraft,
      description: this.editDescDraft,
    });
    if (!validated.ok) {
      this.editError = this.opts.t("pmCloud.form.validationGeneric", { error: validated.error.message });
      this.render();
      return null;
    }

    const target = this.getProjectScope();
    const gen = this.generation;
    const sessionId = target?.projectSessionId;
    this.mutatingReleaseId = releaseId;
    this.editError = "";
    this.releasesError = "";
    this.render();
    try {
      const updated = await this.opts.bridge.cloudUpdateRelease({
        releaseId,
        patch: validated.value,
        ...(target ? { projectId: target.projectId, projectSessionId: target.projectSessionId } : {}),
      });
      if (!this.isCurrent(gen, sessionId)) return null;
      this.applyUpdatedRelease(updated);
      this.editingReleaseId = null;
      this.editTitleDraft = "";
      this.editDescDraft = "";
      this.opts.showToast?.(this.opts.t("pmCloud.releases.updatedToast"), 2600);
      return updated;
    } catch (err) {
      if (!this.isCurrent(gen, sessionId)) return null;
      const msg = this.opts.t("pmCloud.releases.actionError", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t) }),
      });
      this.editError = msg;
      this.opts.showToast?.(msg, 3800);
      return null;
    } finally {
      if (this.isCurrent(gen, sessionId)) {
        this.mutatingReleaseId = null;
        this.render();
      }
    }
  }

  async confirmUnpublishRelease(releaseId: string): Promise<boolean> {
    if (
      this.mutatingReleaseId ||
      !this.authStatus?.signedIn ||
      typeof this.opts.bridge.cloudUnpublishRelease !== "function"
    ) {
      return false;
    }
    const target = this.getProjectScope();
    const gen = this.generation;
    const sessionId = target?.projectSessionId;
    this.mutatingReleaseId = releaseId;
    this.releasesError = "";
    this.render();
    try {
      await this.opts.bridge.cloudUnpublishRelease({
        releaseId,
        ...(target ? { projectId: target.projectId, projectSessionId: target.projectSessionId } : {}),
      });
      if (!this.isCurrent(gen, sessionId)) return false;
      this.confirmingUnpublishId = null;
      if (this.editingReleaseId === releaseId) {
        this.editingReleaseId = null;
      }
      this.cloudReleases = this.cloudReleases.map((item) =>
        item.releaseId === releaseId
          ? { ...item, status: "unpublished_by_author" as const }
          : item,
      );
      if (this.projectPointer?.release?.releaseId === releaseId) {
        this.projectPointer.release = { ...this.projectPointer.release, status: "unpublished_by_author" };
      }
      this.localReceipts = this.localReceipts.map((item) =>
        item.releaseId === releaseId
          ? { ...item, status: "unpublished_by_author" as const }
          : item,
      );
      if (this.lastPublishResult?.release.releaseId === releaseId) {
        this.lastPublishResult = null;
      }
      this.opts.showToast?.(this.opts.t("pmCloud.releases.unpublishedToast"), 3200);
      return true;
    } catch (err) {
      if (!this.isCurrent(gen, sessionId)) return false;
      const msg = this.opts.t("pmCloud.releases.actionError", {
        error: formatPublishErrorReason(err, { locale: detectLocaleFromTranslator(this.opts.t) }),
      });
      this.releasesError = msg;
      this.opts.showToast?.(msg, 3800);
      return false;
    } finally {
      if (this.isCurrent(gen, sessionId)) {
        this.mutatingReleaseId = null;
        this.render();
      }
    }
  }

  private applyUpdatedRelease(updated: CloudPublishedRelease): void {
    const existsInCloud = this.cloudReleases.some((item) => item.releaseId === updated.releaseId);
    this.cloudReleases = existsInCloud
      ? this.cloudReleases.map((item) => (item.releaseId === updated.releaseId ? updated : item))
      : [updated, ...this.cloudReleases];
    if (this.projectPointer?.release?.releaseId === updated.releaseId) {
      this.projectPointer.release = updated;
    }
    this.localReceipts = this.localReceipts.map((item) =>
      item.releaseId === updated.releaseId
        ? {
            ...item,
            title: updated.title,
            description: updated.description,
            tags: [...updated.tags],
            visibility: updated.visibility,
            status: updated.status,
            ...(updated.allowRemix !== undefined ? { allowRemix: updated.allowRemix } : {}),
            ...(updated.projectSlug ? { projectSlug: updated.projectSlug } : {}),
            ...(updated.projectUrl ? { projectUrl: updated.projectUrl } : {}),
            updatedAt: updated.updatedAt,
          }
        : item,
    );
    if (this.lastPublishResult?.release.releaseId === updated.releaseId) {
      this.lastPublishResult = {
        ...this.lastPublishResult,
        release: updated,
      };
    }
  }

  // ============================================================================
  // DOM Rendering (100% Safe DOM APIs — Zero raw innerHTML)
  // ============================================================================

  private blankProjectGuard(): CloudStageGuardBlocked | null {
    const guard = this.opts.getStageGuard?.();
    return guard?.kind === "blocked" && guard.reason === "blank_project" ? guard : null;
  }

  private syncHostVisibility(blank = Boolean(this.blankProjectGuard())): void {
    const showLegacy = !blank && this.mode === "self-host";
    if (this.opts.legacyDetails) {
      this.opts.legacyDetails.classList.toggle("source-only", blank);
      this.opts.legacyDetails.classList.toggle("hidden", !showLegacy && !blank);
      this.opts.legacyHost?.classList.remove("hidden");
    } else if (this.opts.legacyHost) {
      this.opts.legacyHost.classList.toggle("hidden", !showLegacy);
    }
    if (this.opts.legacyFooterElements) {
      for (const node of this.opts.legacyFooterElements) {
        node?.classList.toggle("hidden", !showLegacy);
      }
    }
  }

  private getActivePublishedSummary(): {
    readonly releaseId: string;
    readonly title: string;
    readonly visibility: CloudVisibility;
    readonly version: number;
    readonly localRevision?: number;
    readonly primaryUrl: string;
    readonly hasStableUrl: boolean;
    readonly playUrl: string;
    readonly isReused: boolean;
    readonly digestHex?: string;
    readonly digestMatches?: boolean;
    readonly warnings: readonly string[];
  } | null {
    const scope = this.getProjectScope();
    if (this.lastPublishResult && this.lastPublishResult.release.status === "active") {
      const { release, receipt, warnings } = this.lastPublishResult;
      const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin ?? receipt.portalOrigin);
      const slug = release.projectSlug ?? receipt.projectSlug;
      const candidate = this.lastPublishResult.projectUrl ?? release.projectUrl ?? receipt.projectUrl;
      const rawStableUrl = candidate && isAllowedCloudProjectUrl(candidate, originConfig, slug)
        ? candidate
        : slug && isValidProjectSlug(slug) ? buildPortalProjectUrl(slug, originConfig) : undefined;
      const hasStableUrl = Boolean(
        rawStableUrl &&
          isSafeExternalHttpUrl(rawStableUrl) &&
          isAllowedCloudProjectUrl(rawStableUrl, originConfig, slug),
      );
      const primaryUrl = hasStableUrl ? canonicalizeCloudQrUrl(rawStableUrl!) : release.playUrl;
      const receiptDigest = receipt.artifactDigestHex?.trim().toLowerCase() ?? "";
      const digestMatches =
        /^[0-9a-f]{64}$/.test(receiptDigest) &&
        receiptDigest === release.artifactDigestHex?.toLowerCase();
      return {
        releaseId: release.releaseId,
        title: release.title,
        visibility: release.visibility,
        version: release.revisionNumber ?? receipt.cloudRevisionNumber ?? receipt.revision,
        localRevision: receipt.revision,
        primaryUrl,
        hasStableUrl,
        playUrl: release.playUrl,
        isReused: this.lastPublishReused,
        ...(receiptDigest ? { digestHex: receiptDigest, digestMatches } : {}),
        warnings,
      };
    }

    const pointer = scope && this.projectPointer?.projectSessionId === scope.projectSessionId
      ? this.projectPointer.release
      : undefined;
    const activePointer = pointer?.status === "active" ? pointer : null;
    if (activePointer) {
      const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin);
      const slug = activePointer.projectSlug;
      const rawStableUrl = activePointer.projectUrl && isAllowedCloudProjectUrl(activePointer.projectUrl, originConfig, slug)
        ? activePointer.projectUrl
        : slug && isValidProjectSlug(slug) ? buildPortalProjectUrl(slug, originConfig) : undefined;
      const hasStableUrl = Boolean(
        rawStableUrl &&
          isSafeExternalHttpUrl(rawStableUrl) &&
          isAllowedCloudProjectUrl(rawStableUrl, originConfig, slug),
      );
      const primaryUrl = hasStableUrl ? canonicalizeCloudQrUrl(rawStableUrl!) : activePointer.playUrl;
      const localReceipt = this.localReceipts.find((receipt) =>
        receipt.releaseId === activePointer.releaseId && receipt.portalOrigin === this.authStatus?.portalOrigin &&
        receipt.artifactDigestHex === activePointer.artifactDigestHex);
      return {
        releaseId: activePointer.releaseId,
        title: activePointer.title,
        visibility: activePointer.visibility,
        version: activePointer.revisionNumber ?? 1,
        ...(localReceipt ? { localRevision: localReceipt.revision } : {}),
        primaryUrl,
        hasStableUrl,
        playUrl: activePointer.playUrl,
        isReused: false,
        warnings: [],
      };
    }

    if (pointer === undefined) {
      const activeLocal = this.localReceipts.find((r) => r.status === "active");
      if (activeLocal) {
        const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin ?? activeLocal.portalOrigin);
        const slug = activeLocal.projectSlug;
        const rawStableUrl = activeLocal.projectUrl && isAllowedCloudProjectUrl(activeLocal.projectUrl, originConfig, slug)
          ? activeLocal.projectUrl
          : slug && isValidProjectSlug(slug) ? buildPortalProjectUrl(slug, originConfig) : undefined;
        const hasStableUrl = Boolean(
          rawStableUrl &&
            isSafeExternalHttpUrl(rawStableUrl) &&
            isAllowedCloudProjectUrl(rawStableUrl, originConfig, slug),
        );
        const primaryUrl = hasStableUrl ? canonicalizeCloudQrUrl(rawStableUrl!) : activeLocal.playUrl;
        return {
          releaseId: activeLocal.releaseId,
          title: activeLocal.title,
          visibility: activeLocal.visibility,
          version: activeLocal.cloudRevisionNumber ?? activeLocal.revision,
          localRevision: activeLocal.revision,
          primaryUrl,
          hasStableUrl,
          playUrl: activeLocal.playUrl,
          isReused: false,
          warnings: [],
        };
      }
    }

    return null;
  }

  private isPublishedViewActive(): boolean {
    if (!this.authStatus?.signedIn) return false;
    if (this.publishBusy || this.verifyThenPublishInFlight || this.stageGuardActionBusy || this.quickFlowBusy) {
      return false;
    }
    if (this.editingUpdateForm || this.quickFlowBanner) return false;
    return this.getActivePublishedSummary() !== null;
  }

  private async runExportAction(kind: "html" | "zip"): Promise<void> {
    if (this.exportBusyKind !== null) return;
    const handler = kind === "html" ? this.opts.onExportSingleHtml : this.opts.onExportZip;
    if (typeof handler !== "function") return;
    const gen = this.generation;
    this.exportFeedback = null;
    this.exportBusyKind = kind;
    this.render();
    const report: ExportFeedback = (message, role) => {
      if (gen === this.generation && this.isModalVisible()) this.exportFeedback = { kind, message, role };
    };
    try {
      await handler(report);
    } catch {
      report(this.opts.t("pmCloud.export.failed"), "alert");
    } finally {
      if (gen === this.generation) {
        this.exportBusyKind = null;
        this.render();
      }
    }
  }

  render(): void {
    const container = this.opts.container;
    if (!container || typeof document === "undefined") return;

    const blank = this.blankProjectGuard();
    this.syncHostVisibility(Boolean(blank));
    const modeBarHost = this.opts.modeBar ?? null;
    modeBarHost?.classList.toggle("hidden", Boolean(blank));
    if (blank) {
      modeBarHost?.replaceChildren();
      const section = document.createElement("section");
      section.className = "pm-pub-signin-hero";
      section.dataset.cloudSection = "empty";
      const title = document.createElement("h4");
      title.className = "pm-pub-signin-h";
      title.textContent = blank.title;
      const detail = document.createElement("p");
      detail.className = "pm-pub-signin-p";
      detail.textContent = blank.description;
      section.append(title, detail);
      if (blank.action && this.opts.onStageGuardAction) {
        const back = document.createElement("button");
        back.type = "button";
        back.className = "pm-pub-btn-primary";
        back.dataset.cloudAction = blank.action.id;
        back.textContent = blank.action.label;
        back.addEventListener("click", () => void this.runStageGuardAction(blank));
        section.appendChild(back);
      }
      container.replaceChildren(section);
      return;
    }
    if (modeBarHost) {
      modeBarHost.replaceChildren(...this.buildModeTabs());
    }

    const children: HTMLElement[] = [];
    if (!modeBarHost) {
      const inlineModeBar = document.createElement("div");
      inlineModeBar.className = "pm-pub-seg";
      inlineModeBar.setAttribute("role", "tablist");
      inlineModeBar.setAttribute("aria-label", this.opts.t("pmCloud.mode.aria"));
      inlineModeBar.append(...this.buildModeTabs());
      children.push(inlineModeBar);
    }

    if (this.mode === "lan-qr") {
      children.push(this.buildLanQuickCard());
      container.replaceChildren(...children);
      return;
    }

    if (this.mode === "self-host") {
      children.push(this.buildExportView());
      container.replaceChildren(...children);
      return;
    }

    // Share Link mode (VoxaGame Cloud)
    if (!this.hasCloudBridge()) {
      const unavailable = document.createElement("div");
      unavailable.className = "pm-pub-notice";
      unavailable.dataset.cloudAlert = "bridge-unavailable";
      unavailable.textContent = this.opts.t("pmCloud.bridgeUnavailable");
      children.push(unavailable);
      container.replaceChildren(...children);
      return;
    }

    if (!this.authStatus?.signedIn) {
      children.push(this.buildSignInView());
      container.replaceChildren(...children);
      return;
    }

    const activePublished = this.isPublishedViewActive() ? this.getActivePublishedSummary() : null;
    if (activePublished) {
      children.push(this.buildPublishedView(activePublished));
      container.replaceChildren(...children);
      return;
    }

    children.push(this.buildReadyToPublishView());
    container.replaceChildren(...children);
  }

  private buildModeTabs(): HTMLElement[] {
    const t = this.opts.t;
    const modes: ReadonlyArray<{
      readonly id: CloudPublishPanelMode;
      readonly label: string;
    }> = [
      { id: "pressmake-cloud", label: t("pmCloud.seg.share") },
      { id: "self-host", label: t("pmCloud.seg.export") },
    ];

    return modes.map((entry) => {
      const active = this.mode === entry.id || (entry.id === "pressmake-cloud" && this.mode === "lan-qr");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = active ? "pm-pub-seg-btn is-active" : "pm-pub-seg-btn";
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", active ? "true" : "false");
      btn.dataset.cloudMode = entry.id;
      btn.textContent = entry.label;
      btn.addEventListener("click", () => {
        this.setMode(entry.id);
        if (entry.id === "pressmake-cloud") {
          void this.refreshAll();
        }
      });
      return btn;
    });
  }

  private buildExportView(): HTMLElement {
    const t = this.opts.t;
    const draftSource = this.getEffectiveDraftSource();
    const isGodot = draftSource?.engineId === "godot-4";
    const guard = this.resolveStageGuard();
    const unavailable = guard.kind === "blocked" && !guard.revision && !this.isAutoSealableGuard(guard);
    const list = document.createElement("div");
    list.className = "pm-pub-export-list";
    list.dataset.cloudSection = "export-options";

    const rows: ReadonlyArray<{
      readonly id: "html" | "zip";
      readonly title: string;
      readonly desc: string;
      readonly action: string;
      readonly disabled: boolean;
    }> = [
      {
        id: "html",
        title: t("pmCloud.export.htmlTitle"),
        desc: isGodot ? t("pmCloud.export.htmlGodotDesc") : t("pmCloud.export.htmlDesc"),
        action: "export-html",
        disabled: isGodot || this.exportBusyKind !== null || typeof this.opts.onExportSingleHtml !== "function",
      },
      {
        id: "zip",
        title: t("pmCloud.export.zipTitle"),
        desc: t("pmCloud.export.zipDesc"),
        action: "export-zip",
        disabled: this.exportBusyKind !== null || typeof this.opts.onExportZip !== "function",
      },
    ];

    if (unavailable) {
      const reason = document.createElement("p");
      reason.className = "pm-pub-signin-p";
      reason.textContent = guard.description;
      list.appendChild(reason);
    }
    for (const rowSpec of rows) {
      const item = document.createElement("div");
      item.className = "pm-pub-export-item";

      const copy = document.createElement("div");
      copy.className = "pm-pub-export-copy";
      const titleEl = document.createElement("div");
      titleEl.className = "pm-pub-export-title";
      titleEl.textContent = rowSpec.title;
      const subEl = document.createElement("div");
      subEl.className = "pm-pub-export-sub";
      subEl.textContent = rowSpec.desc;
      copy.append(titleEl, subEl);

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "pm-pub-btn-secondary is-sm";
      btn.dataset.cloudAction = rowSpec.action;
      btn.disabled = unavailable || rowSpec.disabled;
      btn.textContent =
        this.exportBusyKind === rowSpec.id ? t("pmCloud.export.busyBtn") : t("pmCloud.export.btn");
      btn.addEventListener("click", () => {
        void this.runExportAction(rowSpec.id);
      });

      item.append(copy, btn);
      if (this.exportFeedback?.kind === rowSpec.id) {
        const feedback = document.createElement("div");
        feedback.className = "pm-pub-export-feedback";
        feedback.setAttribute("role", this.exportFeedback.role);
        feedback.dataset.exportFeedback = rowSpec.id;
        feedback.textContent = this.exportFeedback.message;
        item.appendChild(feedback);
      }
      list.appendChild(item);
    }

    mountPlatformPublish(list, this.opts);
    return list;
  }

  private buildLanQuickCard(): HTMLElement {
    const t = this.opts.t;
    const card = document.createElement("section");
    card.className = "pm-pub-signin-hero";
    card.dataset.cloudSection = "lan-quick";

    const title = document.createElement("p");
    title.className = "pm-pub-signin-h";
    title.textContent = t("pmCloud.lan.title");

    const desc = document.createElement("p");
    desc.className = "pm-pub-signin-p";
    desc.textContent = t("pmCloud.lan.desc");

    const actions = document.createElement("div");
    actions.className = "pm-pub-signin-actions";

    const btnOpen = document.createElement("button");
    btnOpen.type = "button";
    btnOpen.className = "pm-pub-btn-primary";
    btnOpen.dataset.cloudAction = "open-lan-share";
    btnOpen.textContent = t("pmCloud.lan.openBtn");
    btnOpen.addEventListener("click", () => {
      this.opts.onOpenLanShare?.();
    });

    const btnBack = document.createElement("button");
    btnBack.type = "button";
    btnBack.className = "pm-pub-btn-secondary is-full";
    btnBack.dataset.cloudAction = "switch-to-cloud";
    btnBack.textContent = t("pmCloud.lan.backToCloud");
    btnBack.addEventListener("click", () => {
      this.setMode("pressmake-cloud");
      void this.refreshAll();
    });

    actions.append(btnOpen, btnBack);
    card.append(title, desc, actions);
    return card;
  }

  private buildSignInView(): HTMLElement {
    const t = this.opts.t;
    const wrap = document.createElement("section");
    wrap.className = "pm-pub-signin-hero";
    wrap.dataset.cloudSection = "auth";

    if (this.authLoading && !this.authStatus) {
      const loading = document.createElement("p");
      loading.className = "pm-pub-note";
      loading.textContent = t("pmCloud.auth.loading");
      wrap.appendChild(loading);
      return wrap;
    }

    const heading = document.createElement("p");
    heading.className = "pm-pub-signin-h";
    heading.textContent = t("pmCloud.auth.heroTitle");

    const sub = document.createElement("p");
    sub.className = "pm-pub-signin-p";
    sub.textContent = t("pmCloud.auth.heroDesc");

    wrap.append(heading, sub);

    const note = document.createElement("p");
    note.className = "pm-pub-signin-p";
    const prefixSpan = document.createElement("span");
    prefixSpan.textContent = t("pmCloud.auth.lanTipPrefix");
    const offline = document.createElement("button");
    offline.type = "button";
    offline.className = "pm-pub-tip-link";
    offline.dataset.cloudAction = "open-offline-export";
    offline.textContent = t("pmCloud.seg.export");
    offline.addEventListener("click", () => this.setMode("self-host"));
    const separator = document.createElement("span");
    separator.textContent = " · ";
    note.append(prefixSpan, offline, separator);
    if (typeof this.opts.onOpenLanShare === "function") {
      const lanBtn = document.createElement("button");
      lanBtn.type = "button";
      lanBtn.className = "pm-pub-tip-link";
      lanBtn.dataset.cloudAction = "open-lan-share";
      lanBtn.textContent = t("pmCloud.auth.lanTipLink");
      lanBtn.addEventListener("click", () => {
        this.opts.onOpenLanShare?.();
      });
      note.appendChild(lanBtn);
    } else {
      const linkSpan = document.createElement("span");
      linkSpan.textContent = t("pmCloud.auth.lanTipLink");
      note.appendChild(linkSpan);
    }
    const suffixSpan = document.createElement("span");
    suffixSpan.textContent = t("pmCloud.auth.lanTipSuffix");
    note.appendChild(suffixSpan);
    wrap.appendChild(note);

    if (this.pendingLogin) {
      const pending = document.createElement("div");
      pending.className = "pm-pub-pending-inline";
      pending.dataset.cloudPendingLogin = "true";

      const statusLine = document.createElement("p");
      statusLine.className = "pm-pub-pending-status";
      statusLine.textContent = this.pendingLogin.result.loopbackListening
        ? t("pmCloud.auth.waitingBrowser")
        : t("pmCloud.auth.pendingManualOnly");

      const links = document.createElement("div");
      links.className = "pm-pub-inline-links";

      const appendSep = () => {
        if (links.childElementCount > 0) {
          const sep = document.createElement("span");
          sep.className = "pm-pub-inline-sep";
          sep.setAttribute("aria-hidden", "true");
          sep.textContent = "·";
          links.appendChild(sep);
        }
      };

      if (isSafeExternalHttpUrl(this.pendingLogin.result.authorizeUrl)) {
        const authUrl = this.pendingLogin.result.authorizeUrl;
        appendSep();
        const btnReopen = document.createElement("button");
        btnReopen.type = "button";
        btnReopen.className = "pm-pub-link-btn";
        btnReopen.dataset.cloudAction = "reopen-auth-browser";
        btnReopen.textContent = t("pmCloud.auth.reopenShort");
        btnReopen.addEventListener("click", () => {
          this.checkedBrowserReturn = false;
          this.handleOpenExternal(authUrl);
        });
        links.appendChild(btnReopen);
      }

      appendSep();
      const btnRefresh = document.createElement("button");
      btnRefresh.type = "button";
      btnRefresh.className = "pm-pub-link-btn";
      btnRefresh.dataset.cloudAction = "check-login-status";
      btnRefresh.disabled = this.authLoading || this.authBusy;
      btnRefresh.textContent = t("pmCloud.auth.refreshShort");
      btnRefresh.addEventListener("click", () => {
        void this.refreshAll();
      });
      links.appendChild(btnRefresh);

      appendSep();
      const btnToggleCode = document.createElement("button");
      btnToggleCode.type = "button";
      btnToggleCode.className = "pm-pub-link-btn";
      btnToggleCode.dataset.cloudAction = "toggle-manual-code";
      btnToggleCode.textContent = t("pmCloud.auth.enterCodeShort");
      btnToggleCode.addEventListener("click", () => {
        this.manualCodeOpen = !this.manualCodeOpen;
        this.render();
      });
      links.appendChild(btnToggleCode);

      appendSep();
      const btnCancel = document.createElement("button");
      btnCancel.type = "button";
      btnCancel.className = "pm-pub-link-btn";
      btnCancel.dataset.cloudAction = "cancel-login";
      btnCancel.textContent = t("pmCloud.auth.cancelLogin");
      btnCancel.addEventListener("click", () => {
        this.pendingLogin = null;
        this.manualCodeDraft = "";
        this.manualCodeOpen = false;
        this.authError = "";
        this.render();
      });
      links.appendChild(btnCancel);

      pending.append(statusLine, links);

      if (this.manualCodeOpen || !this.pendingLogin.result.loopbackListening) {
        const codeWrap = document.createElement("div");
        codeWrap.className = "pm-pub-code-inline";
        codeWrap.dataset.cloudManualFallback = "true";

        const inputRow = document.createElement("div");
        inputRow.className = "pm-cloud-inline-input-row";

        const codeInput = document.createElement("input");
        codeInput.type = "text";
        codeInput.className = "pm-pub-inline-desc";
        codeInput.autocomplete = "off";
        codeInput.placeholder = t("pmCloud.auth.manualPlaceholder");
        codeInput.value = this.manualCodeDraft;
        codeInput.disabled = this.authBusy;
        codeInput.dataset.cloudInput = "auth-code";
        codeInput.addEventListener("input", () => {
          this.manualCodeDraft = codeInput.value;
        });
        codeInput.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter") {
            ev.preventDefault();
            void this.completeManualLogin(codeInput.value);
          }
        });

        const btnSubmitCode = document.createElement("button");
        btnSubmitCode.type = "button";
        btnSubmitCode.className = "pm-pub-btn-secondary is-sm";
        btnSubmitCode.dataset.cloudAction = "complete-login";
        btnSubmitCode.disabled = this.authBusy;
        btnSubmitCode.textContent = this.authBusy
          ? t("pmCloud.auth.completing")
          : t("pmCloud.auth.manualSubmit");
        btnSubmitCode.addEventListener("click", () => {
          void this.completeManualLogin(codeInput.value);
        });

        inputRow.append(codeInput, btnSubmitCode);
        codeWrap.appendChild(inputRow);
        pending.appendChild(codeWrap);
      }

      wrap.appendChild(pending);
    } else {
      const actions = document.createElement("div");
      actions.className = "pm-pub-signin-actions";

      const btnGithub = document.createElement("button");
      btnGithub.type = "button";
      btnGithub.className = "pm-pub-btn-primary";
      btnGithub.dataset.cloudAction = "login-github";
      btnGithub.disabled = this.authBusy;
      btnGithub.textContent = this.authBusy
        ? t("pmCloud.auth.startingLogin")
        : t("pmCloud.auth.continueGithub");
      btnGithub.addEventListener("click", () => {
        void this.startBrowserLogin("github");
      });

      const btnEmail = document.createElement("button");
      btnEmail.type = "button";
      btnEmail.className = "pm-pub-btn-secondary is-full";
      btnEmail.dataset.cloudAction = "login-email";
      btnEmail.disabled = this.authBusy;
      btnEmail.textContent = t("pmCloud.auth.continueEmail");
      btnEmail.addEventListener("click", () => {
        void this.startBrowserLogin("email");
      });

      actions.append(btnGithub, btnEmail);
      wrap.appendChild(actions);
    }

    if (this.authError) {
      const errEl = document.createElement("p");
      errEl.className = "pm-pub-error-text";
      errEl.setAttribute("role", "alert");
      errEl.dataset.cloudAlert = "auth-error";
      errEl.textContent = this.authError;
      wrap.appendChild(errEl);
    }

    return wrap;
  }

  private buildReadyToPublishView(): HTMLElement {
    const t = this.opts.t;
    const guard = this.resolveStageGuard();
    const draftSource = this.getEffectiveDraftSource();
    const target = guard.kind === "ready" ? guard.target : this.opts.getTarget();
    const autoSealable = this.isAutoSealableGuard(guard);
    const engineCheckTarget = draftSource ?? target;
    const support = engineCheckTarget
      ? isCloudEngineSupported(engineCheckTarget)
      : { supported: autoSealable };
    const hasWorkableTarget = Boolean((guard.kind === "ready" && target && target.revision > 0) || autoSealable);
    const signedIn = Boolean(this.authStatus?.signedIn);
    const shipCheck = this.resolveEffectiveShipCheck(guard.kind === "ready" ? guard.target : null);
    const existingStable = this.resolveExistingStableProject(target);
    const remixAttribution = this.resolveProjectRemixAttribution(
      target ?? (draftSource ? (draftSource as CloudPublishTargetInfo) : null),
    );
    const isPreparing =
      this.autoSealPhase === "preparing" ||
      this.stageGuardActionBusy ||
      this.verifyThenPublishInFlight ||
      shipCheck.state?.status === "running";
    const busy = this.publishBusy || isPreparing || this.quickFlowBusy;
    const formDisabled = busy || !hasWorkableTarget || !support.supported;

    const wrap = document.createElement("section");
    wrap.className = "pm-pub-published-view";
    wrap.dataset.cloudSection = "publish-form";

    if (this.quickFlowBusy) {
      const checking = document.createElement("div");
      checking.className = "pm-pub-notice";
      checking.dataset.cloudQuickStatus = "checking";
      checking.textContent = t("pmCloud.quick.checking");
      wrap.appendChild(checking);
    } else if (this.quickFlowBanner) {
      const notice = document.createElement("div");
      notice.className = "pm-pub-notice";
      notice.dataset.cloudQuickNotice = this.quickFlowBanner.kind;
      notice.textContent = this.quickFlowBanner.message;
      wrap.appendChild(notice);
    }

    // 1. Compact borderless game preview strip (84x48 pure 16:9 thumbnail + title + 1-line description)
    const gameStrip = document.createElement("div");
    gameStrip.className = "pm-pub-game-strip";

    const preview = this.opts.bridge.cloudResolveCloudCover
      ? this.coverPreview?.coverDataUrl
      : this.coverDataUrl ?? draftSource?.coverDataUrl;
    const effectiveCoverSrc = isSafeCoverPreviewSrc(preview) ? preview! : null;

    const thumb = document.createElement("div");
    thumb.className = effectiveCoverSrc ? "pm-pub-thumb" : "pm-pub-thumb is-fallback";
    if (effectiveCoverSrc) {
      const img = document.createElement("img");
      img.className = "pm-pub-thumb-img";
      img.src = effectiveCoverSrc;
      img.alt = "";
      thumb.appendChild(img);
    }

    const gameMeta = document.createElement("div");
    gameMeta.className = "pm-pub-game-meta";

    const titleInput = document.createElement("input");
    titleInput.type = "text";
    titleInput.className = "pm-pub-inline-input";
    titleInput.maxLength = CLOUD_LIMITS.maxTitleLength + 20;
    titleInput.placeholder = t("pmCloud.form.titlePlaceholder");
    titleInput.setAttribute("aria-label", t("pmCloud.form.titleLabel"));
    titleInput.value = this.title;
    titleInput.disabled = formDisabled;
    titleInput.dataset.cloudInput = "title";
    titleInput.addEventListener("input", () => {
      this.title = titleInput.value;
      this.persistActiveDraft();
    });

    const descInput = document.createElement("input");
    descInput.type = "text";
    descInput.className = "pm-pub-inline-desc";
    descInput.maxLength = CLOUD_LIMITS.maxDescriptionLength;
    descInput.placeholder = t("pmCloud.form.descShortPlaceholder");
    descInput.setAttribute("aria-label", t("pmCloud.form.descLabel"));
    descInput.value = this.description;
    descInput.disabled = formDisabled;
    descInput.dataset.cloudInput = "description";
    descInput.addEventListener("input", () => {
      this.description = descInput.value;
      this.persistActiveDraft();
    });

    gameMeta.append(titleInput, descInput);
    gameStrip.append(thumb, gameMeta);
    wrap.appendChild(gameStrip);

    // 2. Clean 2-choice visibility grid (neutral elevated active state — zero pills/glow)
    const visBlock = document.createElement("div");
    visBlock.className = "pm-pub-field-block";

    const visLabel = document.createElement("span");
    visLabel.className = "pm-pub-field-label";
    visLabel.textContent = t("pmCloud.form.visHeading");

    const visGrid = document.createElement("div");
    visGrid.className = "pm-pub-vis-grid";
    visGrid.setAttribute("role", "radiogroup");
    visGrid.setAttribute("aria-label", t("pmCloud.form.visHeading"));

    const visOptions: ReadonlyArray<{
      readonly id: CloudVisibility;
      readonly title: string;
      readonly desc: string;
    }> = [
      {
        id: "unlisted",
        title: t("pmCloud.form.visUnlistedTitle"),
        desc: t("pmCloud.form.visUnlistedDesc"),
      },
      {
        id: "public",
        title: t("pmCloud.form.visPublicTitle"),
        desc: t("pmCloud.form.visPublicDesc"),
      },
    ];

    for (const opt of visOptions) {
      const selected = this.visibility === opt.id;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = selected ? "pm-pub-vis-opt is-selected" : "pm-pub-vis-opt";
      btn.setAttribute("role", "radio");
      btn.setAttribute("aria-checked", selected ? "true" : "false");
      btn.dataset.cloudVisibility = opt.id;
      btn.disabled = formDisabled;

      const nameEl = document.createElement("span");
      nameEl.className = "pm-pub-vis-name";
      nameEl.textContent = opt.title;

      const descEl = document.createElement("span");
      descEl.className = "pm-pub-vis-desc";
      descEl.textContent = opt.desc;

      btn.append(nameEl, descEl);
      btn.addEventListener("click", () => {
        if (this.visibility === opt.id) return;
        this.visibility = opt.id;
        this.visibilityTouchedByUser = true;
        this.persistActiveDraft();
        this.render();
      });
      visGrid.appendChild(btn);
    }

    visBlock.append(visLabel, visGrid);
    wrap.appendChild(visBlock);

    // 3. Compact blocking notice ONLY for genuinely non-auto-sealable states (e.g. Godot 4, blank project)
    if (guard.kind === "blocked" && !autoSealable) {
      const notice = document.createElement("div");
      notice.className = "pm-pub-notice";
      notice.dataset.cloudStageGuard = guard.reason;
      if (guard.reason === "unsupported_engine") {
        notice.dataset.cloudAlert = "unsupported-engine";
      } else if (guard.reason === "no_project" || guard.reason === "blank_project") {
        notice.dataset.cloudAlert = "no-revision";
      }

      const msg = document.createElement("span");
      msg.textContent = guard.description;
      notice.appendChild(msg);

      if (guard.action) {
        const actionBtn = document.createElement("button");
        actionBtn.type = "button";
        actionBtn.className = "pm-pub-btn-secondary is-sm";
        actionBtn.dataset.cloudGuardAction = guard.action.id;
        if (guard.action.id === "open-export-fallback") {
          actionBtn.dataset.cloudAction = "open-export-fallback";
        }
        actionBtn.disabled = busy;
        actionBtn.textContent = guard.action.label;
        actionBtn.addEventListener("click", () => {
          void this.runStageGuardAction(guard);
        });
        notice.appendChild(actionBtn);
      }
      wrap.appendChild(notice);
    }

    // 4. Slim inline progress bar during active upload
    if (this.publishBusy && this.progressEvent) {
      wrap.appendChild(this.buildSlimProgressSection());
    }

    // 5. Single primary full-width white CTA button + plain-language error + subtle auto-seal caption
    const ctaStack = document.createElement("div");
    ctaStack.className = "pm-pub-cta-stack";

    const isUpdateTarget = Boolean(
      this.editingUpdateForm ||
        (target && this.getProjectPointer(target)) ||
        existingStable,
    );

    const publishBlocked =
      guard.kind === "ready" &&
      shipCheck.required &&
      !shipCheck.canPublish &&
      typeof this.opts.onEnsureShipCheckReadiness !== "function";

    if (shipCheck.state) {
      const status = document.createElement("p");
      status.className = "pm-pub-note is-centered";
      const locale = detectLocaleFromTranslator(t);
      const state = shipCheck.state;
      status.textContent = state.status === "passed" ? tr("已验证", "Verified", locale)
        : state.canVerifyOnPublish ? tr("发布时检查启动和声明套件", "Publishing will check startup and declared test suites.", locale)
        : sanitizeRenderedPublishError(state.reasons?.[0] || state.message, {
            locale, fallback: t("pmCloud.shipCheck.blockedError"),
          });
      ctaStack.appendChild(status);
    }

    const btnPublish = document.createElement("button");
    btnPublish.type = "button";
    btnPublish.className = "pm-pub-btn-primary";
    btnPublish.dataset.cloudAction = "publish";
    btnPublish.disabled = formDisabled || this.capturingCover || !signedIn || publishBlocked;
    btnPublish.textContent = isPreparing
      ? t("pmCloud.form.preparingBtn")
      : this.publishBusy
        ? t("pmCloud.form.publishingBtn")
        : this.visibility === "public"
          ? t("pmCloud.form.visPublicTitle")
          : t(isUpdateTarget ? "pmCloud.form.publishUpdateBtn" : "pmCloud.form.publishGameBtn");
    btnPublish.addEventListener("click", () => {
      void this.handlePrimaryPublishClick();
    });
    ctaStack.appendChild(btnPublish);

    const rawCombinedError = this.formError || this.publishError || this.stageGuardActionError;
    const renderedCombinedError = rawCombinedError
      ? sanitizeRenderedPublishError(rawCombinedError, {
          locale: detectLocaleFromTranslator(this.opts.t),
        })
      : "";
    if (renderedCombinedError) {
      const errEl = document.createElement("p");
      errEl.className = "pm-pub-error-text";
      errEl.setAttribute("role", "alert");
      errEl.dataset.cloudAlert = "form-error";
      errEl.textContent = renderedCombinedError;
      ctaStack.appendChild(errEl);
    }

    const hint = document.createElement("p");
    hint.className = "pm-pub-note is-centered";
    hint.textContent = t("pmCloud.form.autoSealHint");
    ctaStack.appendChild(hint);

    wrap.appendChild(ctaStack);

    // 6. Collapsed-by-default Apple disclosure: More options (Remix, release note, slug, tags, cover, account)
    wrap.appendChild(
      this.buildMoreOptionsDisclosure({
        formDisabled,
        draftSource,
        existingStable,
        remixAttribution,
        effectiveCoverSrc,
        renderedCombinedError,
      }),
    );

    if (this.editingUpdateForm && this.getActivePublishedSummary() !== null) {
      const foot = document.createElement("div");
      foot.className = "pm-pub-foot is-start";
      const backBtn = document.createElement("button");
      backBtn.type = "button";
      backBtn.className = "pm-pub-btn-ghost";
      backBtn.dataset.cloudAction = "back-to-published";
      backBtn.disabled = busy;
      backBtn.textContent = t("pmCloud.form.backToPublished");
      backBtn.addEventListener("click", () => {
        this.editingUpdateForm = false;
        this.formError = "";
        this.publishError = "";
        this.render();
      });
      foot.appendChild(backBtn);
      wrap.appendChild(foot);
    }

    return wrap;
  }

  private buildMoreOptionsDisclosure(ctx: {
    readonly formDisabled: boolean;
    readonly draftSource: (CloudPublishTargetInfo | CloudPublishDraftContext) | null;
    readonly existingStable: ExistingStableProjectContext | null;
    readonly remixAttribution: ResolvedRemixAttributionSummary | null;
    readonly effectiveCoverSrc: string | null;
    readonly renderedCombinedError: string;
  }): HTMLElement {
    const t = this.opts.t;
    const {
      formDisabled,
      draftSource,
      existingStable,
      remixAttribution,
      effectiveCoverSrc,
      renderedCombinedError,
    } = ctx;

    const details = document.createElement("details");
    details.className = "pm-pub-disclosure";
    details.dataset.cloudMoreOptions = "true";
    details.open = this.moreOptionsOpen;
    details.addEventListener("toggle", () => {
      this.moreOptionsOpen = details.open;
    });

    const summary = document.createElement("summary");
    summary.textContent = t("pmCloud.form.moreOptions");

    const body = document.createElement("div");
    body.className = "pm-pub-disclosure-body";

    // Remix toggle (strictly unchecked by default)
    const remixLabel = document.createElement("label");
    remixLabel.className = "pm-pub-check-row";
    const remixCheck = document.createElement("input");
    remixCheck.type = "checkbox";
    remixCheck.checked = this.allowRemix;
    remixCheck.disabled = formDisabled;
    remixCheck.dataset.cloudInput = "allow-remix";
    remixCheck.addEventListener("change", () => {
      this.allowRemix = remixCheck.checked;
      this.persistActiveDraft();
    });
    const remixSpan = document.createElement("span");
    remixSpan.textContent = t("pmCloud.form.remixSimpleLabel");
    remixLabel.append(remixCheck, remixSpan);
    body.appendChild(remixLabel);

    // Optional release note
    const noteField = document.createElement("label");
    noteField.className = "pm-pub-field-block";
    const noteLabel = document.createElement("span");
    noteLabel.className = "pm-pub-field-label";
    noteLabel.textContent = t("pmCloud.form.releaseNoteLabel");
    const noteInput = document.createElement("input");
    noteInput.type = "text";
    noteInput.className = "pm-pub-inline-desc";
    noteInput.maxLength = 200;
    noteInput.placeholder = t("pmCloud.form.releaseNotePlaceholder");
    noteInput.value = this.releaseNote;
    noteInput.disabled = formDisabled;
    noteInput.dataset.cloudInput = "release-note";
    noteInput.addEventListener("input", () => {
      this.releaseNote = noteInput.value;
      this.persistActiveDraft();
    });
    noteField.append(noteLabel, noteInput);
    body.appendChild(noteField);

    // Optional custom stable slug on first publish
    if (!existingStable && draftSource) {
      const slugField = document.createElement("label");
      slugField.className = "pm-pub-field-block";
      const slugLabel = document.createElement("span");
      slugLabel.className = "pm-pub-field-label";
      slugLabel.textContent = t("pmCloud.stable.slugLabel");

      const slugRow = document.createElement("div");
      slugRow.className = "pm-cloud-slug-row";
      const portalHost = (() => {
        try {
          return new URL(this.authStatus?.portalOrigin || DEFAULT_PORTAL_ORIGIN).host;
        } catch {
          return "play.bigsmart.cc";
        }
      })();
      const slugPrefix = document.createElement("span");
      slugPrefix.className = "pm-cloud-slug-prefix";
      slugPrefix.textContent = `${portalHost}/p/`;

      const slugInput = document.createElement("input");
      slugInput.type = "text";
      slugInput.className = "pm-cloud-input pm-cloud-slug-input";
      slugInput.maxLength = CLOUD_LIMITS.maxProjectSlugLength;
      slugInput.placeholder = formatProjectSlugCandidate(this.title || draftSource.projectName);
      slugInput.value = this.projectSlug;
      slugInput.disabled = formDisabled;
      slugInput.dataset.cloudInput = "project-slug";
      slugInput.addEventListener("input", () => {
        this.projectSlug = slugInput.value;
        this.persistActiveDraft();
      });

      slugRow.append(slugPrefix, slugInput);
      slugField.append(slugLabel, slugRow);
      body.appendChild(slugField);
    }

    // Tags chip editor
    const tagsField = document.createElement("div");
    tagsField.className = "pm-pub-field-block";
    const tagsLabel = document.createElement("span");
    tagsLabel.className = "pm-pub-field-label";
    tagsLabel.textContent = t("pmCloud.form.tagsLabel");
    tagsField.appendChild(tagsLabel);

    if (this.tags.length > 0) {
      const chipsWrap = document.createElement("div");
      chipsWrap.className = "pm-cloud-tags-chips";
      chipsWrap.dataset.cloudTagsList = "true";
      for (const tag of this.tags) {
        const chip = document.createElement("span");
        chip.className = "pm-cloud-tag-chip";
        chip.dataset.cloudTag = tag;
        const textSpan = document.createElement("span");
        textSpan.textContent = tag;
        const removeBtn = document.createElement("button");
        removeBtn.type = "button";
        removeBtn.className = "pm-cloud-tag-remove";
        removeBtn.dataset.cloudRemoveTag = tag;
        removeBtn.disabled = formDisabled;
        removeBtn.setAttribute("aria-label", t("pmCloud.form.tagRemoveAria", { tag }));
        removeBtn.textContent = "×";
        removeBtn.addEventListener("click", () => {
          this.removeTag(tag);
        });
        chip.append(textSpan, removeBtn);
        chipsWrap.appendChild(chip);
      }
      tagsField.appendChild(chipsWrap);
    }

    const tagRow = document.createElement("div");
    tagRow.className = "pm-cloud-inline-input-row";
    const tagInput = document.createElement("input");
    tagInput.type = "text";
    tagInput.className = "pm-pub-inline-desc";
    tagInput.maxLength = CLOUD_LIMITS.maxTagLength + 8;
    tagInput.placeholder = t("pmCloud.form.tagsPlaceholder");
    tagInput.value = this.tagDraft;
    tagInput.disabled = formDisabled;
    tagInput.dataset.cloudInput = "tag";
    tagInput.addEventListener("input", () => {
      this.tagDraft = tagInput.value;
      this.persistActiveDraft();
    });
    tagInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === ",") {
        ev.preventDefault();
        this.addTag(tagInput.value);
      }
    });

    const btnAddTag = document.createElement("button");
    btnAddTag.type = "button";
    btnAddTag.className = "pm-pub-btn-secondary is-sm";
    btnAddTag.dataset.cloudAction = "add-tag";
    btnAddTag.disabled = formDisabled;
    btnAddTag.textContent = t("pmCloud.form.tagsAdd");
    btnAddTag.addEventListener("click", () => {
      this.addTag(tagInput.value);
    });
    tagRow.append(tagInput, btnAddTag);
    tagsField.appendChild(tagRow);

    if (this.tagError) {
      const tagErr = document.createElement("p");
      tagErr.className = "pm-pub-error-text";
      tagErr.setAttribute("role", "alert");
      tagErr.dataset.cloudAlert = "tag-error";
      tagErr.textContent = this.tagError;
      tagsField.appendChild(tagErr);
    }
    body.appendChild(tagsField);

    // Cover toggle + optional clean HD capture
    const coverControls = document.createElement("div");
    coverControls.className = "pm-pub-cover-actions";

    const coverLabel = document.createElement("label");
    coverLabel.className = "pm-pub-check-row";
    const coverCheck = document.createElement("input");
    coverCheck.type = "checkbox";
    coverCheck.checked = this.includeCover;
    coverCheck.disabled = formDisabled;
    coverCheck.dataset.cloudInput = "include-cover";
    coverCheck.addEventListener("change", () => {
      this.includeCover = coverCheck.checked;
      this.persistActiveDraft();
      if (!this.includeCover && this.formError === t("pmCloud.cover.unavailable")) {
        this.formError = "";
        this.render();
      }
    });
    const coverSpan = document.createElement("span");
    coverSpan.textContent = t("pmCloud.form.coverToggle");
    coverLabel.append(coverCheck, coverSpan);
    coverControls.appendChild(coverLabel);

    const coverButtons = document.createElement("div");
    coverButtons.className = "pm-pub-cover-buttons";
    const coverBusy = formDisabled || this.capturingCover || Boolean(this.coverSync);
    if (this.coverPreview?.hasPoster && this.coverPreview.source !== "poster") {
      const poster = document.createElement("button");
      poster.type = "button";
      poster.className = "pm-pub-btn-ghost";
      poster.dataset.cloudAction = "use-game-poster";
      poster.disabled = coverBusy;
      poster.textContent = t("pmCloud.cover.usePoster");
      poster.addEventListener("click", () => {
        this.syncCoverWithTarget(true);
        this.render();
      });
      coverButtons.appendChild(poster);
    }
    if (this.opts.bridge.cloudSaveCloudCover && this.opts.bridge.cloudResolveCloudCover) {
      const upload = document.createElement("button");
      upload.type = "button";
      upload.className = "pm-pub-btn-ghost";
      upload.dataset.cloudAction = "upload-cover";
      upload.disabled = coverBusy || !this.getReadyTarget();
      upload.textContent = t("pmCloud.cover.upload");
      upload.addEventListener("click", () => {
        const target = this.getReadyTarget();
        const input = document.createElement("input");
        input.type = "file";
        input.accept = "image/png,image/jpeg,image/webp";
        input.addEventListener("change", () => {
          const file = input.files?.[0];
          if (target && file && isSameCloudPublishTarget(this.getReadyTarget(), target)) void this.captureCleanCover(file);
        });
        input.click();
      });
      coverButtons.appendChild(upload);
    }
    if (typeof this.opts.onCaptureCleanCover === "function") {
      const btnCaptureHd = document.createElement("button");
      btnCaptureHd.type = "button";
      btnCaptureHd.className = "pm-pub-btn-ghost";
      btnCaptureHd.dataset.cloudAction = "capture-clean-cover";
      btnCaptureHd.disabled = coverBusy || !this.getReadyTarget();
      btnCaptureHd.textContent = this.capturingCover
        ? t("pmCloud.cover.capturingBtn")
        : t("pmCloud.cover.captureHdBtn");
      btnCaptureHd.addEventListener("click", () => {
        void this.captureCleanCover();
      });
      coverButtons.appendChild(btnCaptureHd);
    } else if (!effectiveCoverSrc && this.opts.onCaptureCover) {
      const btnCapture = document.createElement("button");
      btnCapture.type = "button";
      btnCapture.className = "pm-pub-btn-ghost";
      btnCapture.dataset.cloudAction = "capture-cover";
      btnCapture.disabled = formDisabled;
      btnCapture.textContent = t("pmCloud.form.coverCaptureBtn");
      btnCapture.addEventListener("click", () => {
        this.opts.onCaptureCover?.();
      });
      coverButtons.appendChild(btnCapture);
    }
    if (coverButtons.children.length) coverControls.appendChild(coverButtons);
    body.appendChild(coverControls);

    if (this.coverMeta) {
      const metaLine = document.createElement("p");
      metaLine.className = "pm-pub-note";
      metaLine.dataset.cloudCoverMeta = "true";
      metaLine.dataset.cloudCoverMode = this.coverMeta.captureMode;
      metaLine.dataset.cloudCoverResolution = `${this.coverMeta.width}x${this.coverMeta.height}`;
      metaLine.textContent = t("pmCloud.cover.resolutionMeta", {
        width: this.coverMeta.width,
        height: this.coverMeta.height,
        bytes: this.formatBytesValue(this.coverMeta.bytes),
      });
      body.appendChild(metaLine);
    }

    if (this.coverCaptureError && this.coverCaptureError !== renderedCombinedError) {
      const coverErr = document.createElement("p");
      coverErr.className = "pm-pub-error-text";
      coverErr.dataset.cloudAlert = "cover-error";
      coverErr.textContent = this.coverCaptureError;
      body.appendChild(coverErr);
    }

    if (remixAttribution) {
      const attrNote = document.createElement("p");
      attrNote.className = "pm-pub-note";
      attrNote.dataset.cloudRemixAttribution = "true";
      attrNote.dataset.remixedFromReleaseId = remixAttribution.remixedFromReleaseId;
      attrNote.textContent = t("pmCloud.remix.attributionReadonly", {
        handle: remixAttribution.remixedFromAuthorHandle,
        title: remixAttribution.remixedFromTitle,
      });
      body.appendChild(attrNote);
    }

    // Past releases (nested collapsible so power users can still manage all releases)
    const managedItems = this.getManagedReleases();
    if (managedItems.length > 0) {
      const relDetails = document.createElement("details");
      relDetails.className = "pm-pub-disclosure";
      relDetails.open = this.pastReleasesOpen;
      relDetails.addEventListener("toggle", () => {
        this.pastReleasesOpen = relDetails.open;
      });
      const relSummary = document.createElement("summary");
      relSummary.textContent = t("pmCloud.releases.manageSummary", { count: managedItems.length });
      const relBody = document.createElement("div");
      relBody.className = "pm-pub-disclosure-body";
      relBody.appendChild(this.buildReleasesSection());
      relDetails.append(relSummary, relBody);
      body.appendChild(relDetails);
    }

    // Signed-in account & sign-out footer row
    if (this.authStatus?.signedIn && this.authStatus.user) {
      const user = this.authStatus.user;
      const acctRow = document.createElement("div");
      acctRow.className = "pm-pub-account-row";
      acctRow.dataset.cloudSection = "auth";

      const acctText = document.createElement("span");
      acctText.textContent = t("pmCloud.form.accountSignedInAs", {
        name: `@${user.handle}`,
      });
      if (this.authStatus.quotas) {
        const q = this.authStatus.quotas;
        acctText.dataset.cloudQuota = "true";
        acctText.title = t("pmCloud.auth.quotaSummary", {
          dailyUsed: q.dailyPublishesUsed,
          dailyLimit: q.dailyPublishesLimit,
          activeUsed: q.activeReleasesUsed,
          activeLimit: q.activeReleasesLimit,
          storageUsed: this.formatBytesValue(q.totalStorageBytesUsed),
          storageLimit: this.formatBytesValue(q.totalStorageBytesLimit),
        });
      }

      const acctActions = document.createElement("div");
      acctActions.className = "pm-pub-account-actions";

      const btnRefresh = document.createElement("button");
      btnRefresh.type = "button";
      btnRefresh.className = "pm-pub-btn-ghost";
      btnRefresh.dataset.cloudAction = "refresh-auth";
      btnRefresh.disabled = this.authLoading || this.authBusy;
      btnRefresh.textContent = t("pmCloud.auth.refresh");
      btnRefresh.addEventListener("click", () => {
        void this.refreshAll();
      });

      const btnLogout = document.createElement("button");
      btnLogout.type = "button";
      btnLogout.className = "pm-pub-btn-ghost";
      btnLogout.dataset.cloudAction = "logout";
      btnLogout.disabled = this.authBusy || this.publishBusy;
      btnLogout.textContent = t("pmCloud.auth.logout");
      btnLogout.addEventListener("click", () => {
        void this.logout();
      });

      acctActions.append(btnRefresh, btnLogout);
      acctRow.append(acctText, acctActions);
      body.appendChild(acctRow);
    }

    details.append(summary, body);
    return details;
  }

  private buildSlimProgressSection(): HTMLElement {
    const t = this.opts.t;
    const ev = this.progressEvent;
    const stage: CloudUploadStage = ev?.stage ?? "preflight";
    const pct = formatCloudUploadPercent(ev);

    const wrap = document.createElement("div");
    wrap.className = "pm-pub-progress-inline";
    wrap.dataset.cloudSection = "progress";

    const head = document.createElement("div");
    head.className = "pm-pub-progress-head";

    const stageParts: string[] = [t(`pmCloud.stage.${stage}` as I18nKey), `${pct}%`];
    if (ev && ev.totalFiles > 0) {
      stageParts.push(
        t("pmCloud.progress.filesCount", {
          completed: ev.completedFiles,
          total: ev.totalFiles,
        }),
      );
    }
    const stageLabel = document.createElement("span");
    stageLabel.textContent = stageParts.join(" · ");

    const btnCancel = document.createElement("button");
    btnCancel.type = "button";
    btnCancel.className = "pm-pub-btn-danger-ghost";
    btnCancel.dataset.cloudAction = "cancel-publish";
    btnCancel.disabled = !this.publishBusy || this.canceling;
    btnCancel.textContent = this.canceling
      ? t("pmCloud.progress.canceling")
      : t("pmCloud.progress.cancel");
    btnCancel.addEventListener("click", () => {
      void this.cancelPublish();
    });

    head.append(stageLabel, btnCancel);

    const track = document.createElement("div");
    track.className = "pm-pub-progress-track";
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", "100");
    track.setAttribute("aria-valuenow", String(pct));

    const fill = document.createElement("div");
    fill.className = "pm-pub-progress-fill";
    fill.style.width = `${pct}%`;
    track.appendChild(fill);

    wrap.append(head, track);
    if (ev?.currentFilePath) {
      const fileEl = document.createElement("span");
      fileEl.className = "pm-cloud-mono";
      fileEl.textContent = ev.currentFilePath;
      wrap.appendChild(fileEl);
    }
    return wrap;
  }

  private buildPublishedView(summary: NonNullable<ReturnType<CloudPublishPanel["getActivePublishedSummary"]>>): HTMLElement {
    const t = this.opts.t;
    const isMutating = this.mutatingReleaseId === summary.releaseId;
    const originConfig = getPortalOriginConfig(this.authStatus?.portalOrigin);
    const canQr =
      summary.hasStableUrl ||
      isAllowedCloudPlayUrl(summary.primaryUrl, originConfig, summary.releaseId);

    const wrap = document.createElement("section");
    wrap.className = "pm-pub-published-view";
    wrap.dataset.cloudSection = "result";
    wrap.dataset.cloudResultCloudRevision = String(summary.version);
    if (summary.localRevision !== undefined) wrap.dataset.cloudResultSourceRevision = String(summary.localRevision);
    if (summary.digestMatches !== undefined) {
      wrap.dataset.cloudResultDigestVerified = String(summary.digestMatches);
    }
    if (summary.digestHex) {
      wrap.dataset.cloudResultDigest = summary.digestHex;
    }

    // 1. Clean status line with tiny emerald check icon (NO green pill!)
    const statusLine = document.createElement("div");
    statusLine.className = "pm-pub-status-line";

    const checkIcon = document.createElement("span");
    checkIcon.className = "pm-pub-check";
    checkIcon.setAttribute("aria-hidden", "true");
    checkIcon.textContent = "✓";

    const visLabel =
      summary.visibility === "public"
        ? t("pmCloud.form.publicTitle")
        : t("pmCloud.form.unlistedTitle");
    const statusText = document.createElement("span");
    statusText.dataset.cloudResultVisibility = summary.visibility;
    statusText.dataset.cloudResultVersion = String(summary.version);
    statusText.dataset.cloudResultCloudRevision = String(summary.version);
    if (summary.localRevision !== undefined) statusText.dataset.cloudResultSourceRevision = String(summary.localRevision);
    if (summary.digestMatches !== undefined) {
      statusText.dataset.cloudResultDigestVerified = String(summary.digestMatches);
    }
    if (summary.isReused) {
      statusText.dataset.cloudResultReused = "true";
    }
    statusText.textContent = t("pmCloud.published.statusLine", {
      version: summary.version,
      visibility: visLabel,
    });

    statusLine.append(checkIcon, statusText);
    wrap.appendChild(statusLine);

    // 2. Single-row copyable permanent URL box with crisp white Copy Link button
    const linkBox = document.createElement("div");
    linkBox.className = "pm-pub-link-box";

    const urlSpan = document.createElement("span");
    urlSpan.className = "pm-pub-link-url";
    urlSpan.dataset.cloudResultPrimaryUrl = summary.primaryUrl;
    urlSpan.title = summary.primaryUrl;
    urlSpan.textContent = summary.primaryUrl;

    const btnCopy = document.createElement("button");
    btnCopy.type = "button";
    btnCopy.className = "pm-pub-link-copy";
    btnCopy.dataset.cloudAction = "result-copy-link";
    btnCopy.textContent = t("pmCloud.result.copyLink");
    btnCopy.addEventListener("click", () => {
      this.handleCopy(
        summary.primaryUrl,
        summary.hasStableUrl ? t("pmCloud.result.stableUrlLabel") : t("pmCloud.result.playUrlLabel"),
      );
    });

    linkBox.append(urlSpan, btnCopy);
    wrap.appendChild(linkBox);

    // 3. Equal-height 2-column secondary actions: Open in Browser + QR Code
    const rowActions = document.createElement("div");
    rowActions.className = "pm-pub-row-actions";

    const btnOpen = document.createElement("button");
    btnOpen.type = "button";
    btnOpen.className = "pm-pub-btn-secondary";
    btnOpen.dataset.cloudAction = "result-open-play";
    btnOpen.disabled = !isSafeExternalHttpUrl(summary.primaryUrl);
    btnOpen.textContent = t("pmCloud.result.openPlay");
    btnOpen.addEventListener("click", () => {
      this.handleOpenExternal(summary.primaryUrl);
    });

    const btnQr = document.createElement("button");
    btnQr.type = "button";
    btnQr.className = "pm-pub-btn-secondary";
    btnQr.dataset.cloudAction = "toggle-qr";
    btnQr.setAttribute("aria-expanded", this.qrExpanded ? "true" : "false");
    btnQr.disabled = !canQr;
    btnQr.textContent = this.qrExpanded ? t("pmCloud.published.hideQr") : t("pmCloud.published.showQr");
    btnQr.addEventListener("click", () => {
      this.qrExpanded = !this.qrExpanded;
      this.render();
    });

    rowActions.append(btnOpen, btnQr);
    wrap.appendChild(rowActions);

    // 4. Clean inline QR drawer on click (strictly canonicalized to exact primaryUrl)
    if (this.qrExpanded && canQr) {
      const qrDrawer = document.createElement("div");
      qrDrawer.className = "pm-pub-qr-drawer";
      qrDrawer.dataset.cloudQrDrawer = "true";

      const primaryQrPair = this.resolveValidatedQrPairForUrl(summary.primaryUrl);
      if (primaryQrPair) {
        const qrImg = document.createElement("img");
        qrImg.className = "pm-cloud-result-qr";
        qrImg.alt = t("pmCloud.result.scanPhone");
        qrImg.dataset.cloudQrUrl = primaryQrPair.canonicalUrl;
        qrImg.src = this.formatQrUrl(primaryQrPair.qrSvg);
        const qrCaption = document.createElement("span");
        qrCaption.className = "pm-pub-note";
        qrCaption.textContent = t("pmCloud.result.scanPhone");
        qrDrawer.append(qrImg, qrCaption);
      } else {
        const btnRetryQr = document.createElement("button");
        btnRetryQr.type = "button";
        btnRetryQr.className = "pm-pub-btn-secondary is-sm";
        btnRetryQr.dataset.cloudAction = "result-retry-qr";
        btnRetryQr.textContent = t("pmCloud.result.retryQr");
        btnRetryQr.addEventListener("click", () => {
          this.retryQrForUrl(summary.primaryUrl);
        });
        qrDrawer.appendChild(btnRetryQr);
      }
      wrap.appendChild(qrDrawer);
    }

    if (summary.warnings.length > 0) {
      const warnDetails = document.createElement("details");
      warnDetails.className = "pm-pub-disclosure";
      const warnSummary = document.createElement("summary");
      warnSummary.textContent = t("pmCloud.result.warnings");
      const warnBody = document.createElement("div");
      warnBody.className = "pm-pub-disclosure-body";
      const warningLocale = detectLocaleFromTranslator(this.opts.t);
      for (const warning of summary.warnings) {
        const p = document.createElement("p");
        p.className = "pm-pub-note";
        p.textContent = formatPublishWarning(warning, { locale: warningLocale });
        warnBody.appendChild(p);
      }
      warnDetails.append(warnSummary, warnBody);
      wrap.appendChild(warnDetails);
    }

    // 5. Safe inline Unpublish confirmation (solid red confirm — ZERO 1px red border!)
    if (this.confirmingUnpublishId === summary.releaseId) {
      const confirmBar = document.createElement("div");
      confirmBar.className = "pm-pub-unpublish-confirm";
      confirmBar.dataset.cloudUnpublishConfirm = summary.releaseId;

      const warnText = document.createElement("span");
      warnText.className = "pm-pub-note";
      warnText.textContent = t("pmCloud.published.unpublishConfirm");

      const confirmActions = document.createElement("div");
      confirmActions.className = "pm-pub-unpublish-confirm-actions";

      const btnCancel = document.createElement("button");
      btnCancel.type = "button";
      btnCancel.className = "pm-pub-btn-ghost";
      btnCancel.dataset.cloudReleaseAction = "cancel-unpublish";
      btnCancel.disabled = isMutating;
      btnCancel.textContent = t("pmCloud.releases.unpublishCancelBtn");
      btnCancel.addEventListener("click", () => {
        this.confirmingUnpublishId = null;
        this.render();
      });

      const btnConfirm = document.createElement("button");
      btnConfirm.type = "button";
      btnConfirm.className = "pm-pub-btn-danger-solid";
      btnConfirm.dataset.cloudReleaseAction = "confirm-unpublish";
      btnConfirm.disabled = isMutating;
      btnConfirm.textContent = t("pmCloud.releases.unpublishConfirmBtn");
      btnConfirm.addEventListener("click", () => {
        void this.confirmUnpublishRelease(summary.releaseId);
      });

      confirmActions.append(btnCancel, btnConfirm);
      confirmBar.append(warnText, confirmActions);
      wrap.appendChild(confirmBar);
    }

    if (this.releasesError) {
      const errEl = document.createElement("p");
      errEl.className = "pm-pub-error-text";
      errEl.setAttribute("role", "alert");
      errEl.textContent = this.releasesError;
      wrap.appendChild(errEl);
    }

    // 6. Clean hairline footer: left Publish Update ghost, right borderless #FF6961 Unpublish ghost
    const foot = document.createElement("div");
    foot.className = "pm-pub-foot";

    const btnUpdate = document.createElement("button");
    btnUpdate.type = "button";
    btnUpdate.className = "pm-pub-btn-ghost";
    btnUpdate.dataset.cloudAction = "start-update";
    btnUpdate.disabled = isMutating;
    btnUpdate.textContent = t("pmCloud.published.updateLatest");
    btnUpdate.addEventListener("click", () => {
      this.editingUpdateForm = true;
      this.qrExpanded = false;
      this.confirmingUnpublishId = null;
      this.render();
    });

    const btnUnpublish = document.createElement("button");
    btnUnpublish.type = "button";
    btnUnpublish.className = "pm-pub-btn-danger-ghost";
    btnUnpublish.dataset.cloudAction = "unpublish-current";
    btnUnpublish.disabled = isMutating || typeof this.opts.bridge.cloudUnpublishRelease !== "function";
    btnUnpublish.textContent = t("pmCloud.published.unpublish");
    btnUnpublish.addEventListener("click", () => {
      this.confirmingUnpublishId =
        this.confirmingUnpublishId === summary.releaseId ? null : summary.releaseId;
      this.render();
    });

    foot.append(btnUpdate, btnUnpublish);
    wrap.appendChild(foot);

    return wrap;
  }

  private buildReleasesSection(): HTMLElement {
    const t = this.opts.t;
    const items = this.getManagedReleases();
    const signedIn = Boolean(this.authStatus?.signedIn);

    const card = document.createElement("section");
    card.className = "pm-cloud-card";
    card.dataset.cloudSection = "releases";

    const head = document.createElement("div");
    head.className = "pm-cloud-card-head";

    const title = document.createElement("strong");
    title.className = "pm-cloud-card-title";
    title.textContent = t("pmCloud.releases.title");

    const controls = document.createElement("div");
    controls.className = "pm-cloud-actions-row";

    const filterGroup = document.createElement("div");
    filterGroup.className = "pm-cloud-filter-group";

    const btnProjFilter = document.createElement("button");
    btnProjFilter.type = "button";
    btnProjFilter.className =
      this.releasesFilter === "project" ? "pm-cloud-filter-btn is-active" : "pm-cloud-filter-btn";
    btnProjFilter.dataset.cloudFilter = "project";
    btnProjFilter.textContent = t("pmCloud.releases.filterProject");
    btnProjFilter.addEventListener("click", () => {
      if (this.releasesFilter === "project") return;
      this.releasesFilter = "project";
      void this.refreshReleases();
    });

    const btnAllFilter = document.createElement("button");
    btnAllFilter.type = "button";
    btnAllFilter.className =
      this.releasesFilter === "all" ? "pm-cloud-filter-btn is-active" : "pm-cloud-filter-btn";
    btnAllFilter.dataset.cloudFilter = "all";
    btnAllFilter.textContent = t("pmCloud.releases.filterAll");
    btnAllFilter.addEventListener("click", () => {
      if (this.releasesFilter === "all") return;
      this.releasesFilter = "all";
      void this.refreshReleases();
    });

    filterGroup.append(btnProjFilter, btnAllFilter);

    const btnRefresh = document.createElement("button");
    btnRefresh.type = "button";
    btnRefresh.className = "pm-cloud-btn is-compact";
    btnRefresh.dataset.cloudAction = "refresh-releases";
    btnRefresh.disabled = this.releasesLoading;
    btnRefresh.textContent = t("pmCloud.releases.refresh");
    btnRefresh.addEventListener("click", () => {
      void this.refreshReleases();
    });

    controls.append(filterGroup, btnRefresh);
    head.append(title, controls);
    card.appendChild(head);

    if (this.releasesError) {
      const err = document.createElement("div");
      err.className = "pm-cloud-alert is-fail";
      err.setAttribute("role", "alert");
      err.textContent = this.releasesError;
      card.appendChild(err);
    }

    if (!signedIn && items.length > 0) {
      const hint = document.createElement("p");
      hint.className = "pm-cloud-muted";
      hint.textContent = t("pmCloud.releases.signInForSync");
      card.appendChild(hint);
    }

    if (this.releasesLoading && items.length === 0) {
      const loading = document.createElement("p");
      loading.className = "pm-cloud-muted";
      loading.textContent = t("pmCloud.releases.loading");
      card.appendChild(loading);
      return card;
    }

    if (items.length === 0) {
      const empty = document.createElement("p");
      empty.className = "pm-cloud-muted";
      empty.dataset.cloudReleasesEmpty = "true";
      empty.textContent =
        this.releasesFilter === "project"
          ? t("pmCloud.releases.emptyProject")
          : t("pmCloud.releases.emptyAll");
      card.appendChild(empty);
      return card;
    }

    const list = document.createElement("div");
    list.className = "pm-cloud-release-list";
    list.dataset.cloudReleaseList = "true";

    for (const item of items) {
      list.appendChild(this.buildReleaseItemCard(item, signedIn));
    }

    card.appendChild(list);
    return card;
  }

  private buildReleaseItemCard(item: ManagedCloudReleaseItem, signedIn: boolean): HTMLElement {
    const t = this.opts.t;
    const isActive = item.status === "active";
    const isMutating = this.mutatingReleaseId === item.releaseId;
    const canManageRemote = signedIn && isActive && !this.mutatingReleaseId && !this.publishBusy;

    const row = document.createElement("article");
    row.className = "pm-cloud-release-item";
    row.dataset.releaseId = item.releaseId;
    row.dataset.releaseStatus = item.status;
    row.dataset.releaseVisibility = item.visibility;
    row.dataset.releaseAllowRemix = String(Boolean(item.allowRemix));

    const head = document.createElement("div");
    head.className = "pm-cloud-release-head";

    const titleGroup = document.createElement("div");
    titleGroup.className = "pm-cloud-release-title-group";

    const titleEl = document.createElement("strong");
    titleEl.className = "pm-cloud-release-title";
    titleEl.textContent = item.title;
    titleGroup.appendChild(titleEl);

    const statusPill = document.createElement("span");
    statusPill.className =
      item.status === "active"
        ? "pm-cloud-pill is-active"
        : item.status === "hidden_under_review"
          ? "pm-cloud-pill is-warn"
          : "pm-cloud-pill is-danger";
    statusPill.textContent = t(`pmCloud.status.${item.status}` as I18nKey);
    titleGroup.appendChild(statusPill);

    const visPill = document.createElement("span");
    visPill.className =
      item.visibility === "public" ? "pm-cloud-pill is-public" : "pm-cloud-pill is-unlisted";
    visPill.textContent =
      item.visibility === "public" ? t("pmCloud.badge.public") : t("pmCloud.badge.unlisted");
    titleGroup.appendChild(visPill);

    if (item.allowRemix === true) {
      const remixPill = document.createElement("span");
      remixPill.className = "pm-cloud-pill";
      remixPill.dataset.cloudReleaseRemixBadge = "true";
      remixPill.textContent = t("pmCloud.badge.remixOn");
      titleGroup.appendChild(remixPill);
    }

    if (item.remixedFromAuthorHandle) {
      const originPill = document.createElement("span");
      originPill.className = "pm-cloud-pill";
      originPill.textContent = t("pmCloud.releases.remixedFromTag", {
        handle: item.remixedFromAuthorHandle,
      });
      titleGroup.appendChild(originPill);
    }

    if (item.source === "local") {
      const localPill = document.createElement("span");
      localPill.className = "pm-cloud-pill";
      localPill.textContent = t("pmCloud.badge.localOnly");
      titleGroup.appendChild(localPill);
    }

    const versionMeta = document.createElement("span");
    versionMeta.className = "pm-cloud-mono";
    const verParts: string[] = [];
    if (item.revision !== undefined) verParts.push(`v${item.revision}`);
    const dateLabel = formatShortDate(item.publishedAt);
    if (dateLabel) verParts.push(dateLabel);
    versionMeta.textContent = verParts.join(" · ");

    head.append(titleGroup, versionMeta);
    row.appendChild(head);

    if (item.description) {
      const descEl = document.createElement("p");
      descEl.className = "pm-cloud-muted";
      descEl.textContent = item.description;
      row.appendChild(descEl);
    }

    if (item.tags.length > 0) {
      const tagsWrap = document.createElement("div");
      tagsWrap.className = "pm-cloud-tags-chips";
      for (const tag of item.tags) {
        const pill = document.createElement("span");
        pill.className = "pm-cloud-pill";
        pill.textContent = tag;
        tagsWrap.appendChild(pill);
      }
      row.appendChild(tagsWrap);
    }

    const urlLine = document.createElement("div");
    urlLine.className = "pm-cloud-mono";
    const urlParts = [item.playUrl];
    if (item.projectUrl && item.projectUrl !== item.playUrl) {
      urlParts.unshift(item.projectUrl);
    }
    urlParts.push(this.formatBytesValue(item.totalBytes));
    urlLine.textContent = urlParts.join(" · ");
    row.appendChild(urlLine);

    // Action buttons
    const actions = document.createElement("div");
    actions.className = "pm-cloud-actions-row";

    if (item.projectUrl && isSafeExternalHttpUrl(item.projectUrl)) {
      const stableUrl = item.projectUrl;
      const btnCopyStable = document.createElement("button");
      btnCopyStable.type = "button";
      btnCopyStable.className = "pm-cloud-btn is-compact";
      btnCopyStable.dataset.cloudReleaseAction = "copy-stable";
      btnCopyStable.disabled = !isActive;
      btnCopyStable.textContent = t("pmCloud.releases.copyStableLink");
      btnCopyStable.addEventListener("click", () => {
        this.handleCopy(stableUrl, t("pmCloud.result.stableUrlLabel"));
      });
      actions.appendChild(btnCopyStable);
    }

    const btnCopy = document.createElement("button");
    btnCopy.type = "button";
    btnCopy.className = "pm-cloud-btn is-compact";
    btnCopy.dataset.cloudReleaseAction = "copy";
    btnCopy.disabled = !isActive;
    btnCopy.textContent = t("pmCloud.releases.copyLink");
    btnCopy.addEventListener("click", () => {
      this.handleCopy(item.playUrl, t("pmCloud.result.playUrlLabel"));
    });
    actions.appendChild(btnCopy);

    if (isActive && isSafeExternalHttpUrl(item.playUrl)) {
      const btnOpen = document.createElement("button");
      btnOpen.type = "button";
      btnOpen.className = "pm-cloud-btn is-compact";
      btnOpen.dataset.cloudReleaseAction = "open";
      btnOpen.textContent = t("pmCloud.releases.openPlay");
      btnOpen.addEventListener("click", () => {
        this.handleOpenExternal(item.playUrl);
      });
      actions.appendChild(btnOpen);
    }

    if (isActive) {
      const btnVis = document.createElement("button");
      btnVis.type = "button";
      btnVis.className = "pm-cloud-btn is-compact";
      btnVis.dataset.cloudReleaseAction = "toggle-visibility";
      btnVis.disabled = !canManageRemote || typeof this.opts.bridge.cloudUpdateRelease !== "function";
      btnVis.textContent =
        item.visibility === "public"
          ? t("pmCloud.releases.makeUnlisted")
          : t("pmCloud.releases.makePublic");
      btnVis.addEventListener("click", () => {
        void this.toggleReleaseVisibility(item);
      });
      actions.appendChild(btnVis);

      const btnRemix = document.createElement("button");
      btnRemix.type = "button";
      btnRemix.className = "pm-cloud-btn is-compact";
      btnRemix.dataset.cloudReleaseAction = "toggle-remix";
      btnRemix.disabled = !canManageRemote || typeof this.opts.bridge.cloudUpdateRelease !== "function";
      btnRemix.textContent = item.allowRemix
        ? t("pmCloud.releases.disableRemix")
        : t("pmCloud.releases.enableRemix");
      btnRemix.addEventListener("click", () => {
        void this.toggleReleaseAllowRemix(item);
      });
      actions.appendChild(btnRemix);

      const btnEdit = document.createElement("button");
      btnEdit.type = "button";
      btnEdit.className = "pm-cloud-btn is-compact";
      btnEdit.dataset.cloudReleaseAction = "edit";
      btnEdit.disabled = !canManageRemote || typeof this.opts.bridge.cloudUpdateRelease !== "function";
      btnEdit.textContent = t("pmCloud.releases.edit");
      btnEdit.addEventListener("click", () => {
        this.confirmingUnpublishId = null;
        this.editingReleaseId = item.releaseId;
        this.editTitleDraft = item.title;
        this.editDescDraft = item.description;
        this.editError = "";
        this.render();
      });
      actions.appendChild(btnEdit);

      const btnUnpublish = document.createElement("button");
      btnUnpublish.type = "button";
      btnUnpublish.className = "pm-cloud-btn is-compact is-danger";
      btnUnpublish.dataset.cloudReleaseAction = "unpublish";
      btnUnpublish.disabled =
        !canManageRemote || typeof this.opts.bridge.cloudUnpublishRelease !== "function";
      btnUnpublish.textContent = t("pmCloud.releases.unpublish");
      btnUnpublish.addEventListener("click", () => {
        this.editingReleaseId = null;
        this.confirmingUnpublishId = item.releaseId;
        this.render();
      });
      actions.appendChild(btnUnpublish);
    }

    row.appendChild(actions);

    // Inline editor
    if (this.editingReleaseId === item.releaseId && isActive) {
      const editBox = document.createElement("div");
      editBox.className = "pm-cloud-release-edit-box";
      editBox.dataset.cloudReleaseEditor = item.releaseId;

      const editTitleLabel = document.createElement("label");
      editTitleLabel.className = "pm-cloud-field";
      const etText = document.createElement("span");
      etText.className = "pm-cloud-label";
      etText.textContent = t("pmCloud.releases.editTitleLabel");
      const etInput = document.createElement("input");
      etInput.type = "text";
      etInput.className = "pm-cloud-input";
      etInput.maxLength = CLOUD_LIMITS.maxTitleLength + 20;
      etInput.value = this.editTitleDraft;
      etInput.disabled = isMutating;
      etInput.dataset.cloudEditInput = "title";
      etInput.addEventListener("input", () => {
        this.editTitleDraft = etInput.value;
      });
      editTitleLabel.append(etText, etInput);

      const editDescLabel = document.createElement("label");
      editDescLabel.className = "pm-cloud-field";
      const edText = document.createElement("span");
      edText.className = "pm-cloud-label";
      edText.textContent = t("pmCloud.releases.editDescLabel");
      const edTextarea = document.createElement("textarea");
      edTextarea.className = "pm-cloud-textarea";
      edTextarea.rows = 2;
      edTextarea.value = this.editDescDraft;
      edTextarea.disabled = isMutating;
      edTextarea.dataset.cloudEditInput = "description";
      edTextarea.addEventListener("input", () => {
        this.editDescDraft = edTextarea.value;
      });
      editDescLabel.append(edText, edTextarea);

      editBox.append(editTitleLabel, editDescLabel);

      if (this.editError) {
        const err = document.createElement("div");
        err.className = "pm-cloud-alert is-fail";
        err.setAttribute("role", "alert");
        err.textContent = this.editError;
        editBox.appendChild(err);
      }

      const editActions = document.createElement("div");
      editActions.className = "pm-cloud-actions-row";

      const btnSave = document.createElement("button");
      btnSave.type = "button";
      btnSave.className = "pm-cloud-btn is-compact is-primary";
      btnSave.dataset.cloudReleaseAction = "save-edit";
      btnSave.disabled = isMutating;
      btnSave.textContent = t("pmCloud.releases.editSave");
      btnSave.addEventListener("click", () => {
        void this.saveReleaseEdit(item.releaseId);
      });

      const btnCancelEdit = document.createElement("button");
      btnCancelEdit.type = "button";
      btnCancelEdit.className = "pm-cloud-btn is-compact";
      btnCancelEdit.dataset.cloudReleaseAction = "cancel-edit";
      btnCancelEdit.disabled = isMutating;
      btnCancelEdit.textContent = t("pmCloud.releases.editCancel");
      btnCancelEdit.addEventListener("click", () => {
        this.editingReleaseId = null;
        this.editError = "";
        this.render();
      });

      editActions.append(btnSave, btnCancelEdit);
      editBox.appendChild(editActions);
      row.appendChild(editBox);
    }

    // Inline 2-step confirmation for unpublish
    if (this.confirmingUnpublishId === item.releaseId && isActive) {
      const confirmBox = document.createElement("div");
      confirmBox.className = "pm-cloud-release-confirm-box";
      confirmBox.dataset.cloudUnpublishConfirm = item.releaseId;

      const warnText = document.createElement("p");
      warnText.className = "pm-cloud-muted";
      warnText.textContent = t("pmCloud.releases.unpublishConfirmText");

      const confirmActions = document.createElement("div");
      confirmActions.className = "pm-cloud-actions-row";

      const btnConfirm = document.createElement("button");
      btnConfirm.type = "button";
      btnConfirm.className = "pm-cloud-btn is-compact is-danger";
      btnConfirm.dataset.cloudReleaseAction = "confirm-unpublish";
      btnConfirm.disabled = isMutating;
      btnConfirm.textContent = t("pmCloud.releases.unpublishConfirmBtn");
      btnConfirm.addEventListener("click", () => {
        void this.confirmUnpublishRelease(item.releaseId);
      });

      const btnCancelConfirm = document.createElement("button");
      btnCancelConfirm.type = "button";
      btnCancelConfirm.className = "pm-cloud-btn is-compact";
      btnCancelConfirm.dataset.cloudReleaseAction = "cancel-unpublish";
      btnCancelConfirm.disabled = isMutating;
      btnCancelConfirm.textContent = t("pmCloud.releases.unpublishCancelBtn");
      btnCancelConfirm.addEventListener("click", () => {
        this.confirmingUnpublishId = null;
        this.render();
      });

      confirmActions.append(btnConfirm, btnCancelConfirm);
      confirmBox.append(warnText, confirmActions);
      row.appendChild(confirmBox);
    }

    return row;
  }
}

export function createCloudPublishPanel(opts: CloudPublishPanelOptions): CloudPublishPanel {
  return new CloudPublishPanel(opts);
}
