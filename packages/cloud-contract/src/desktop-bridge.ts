/**
 * Shared Desktop <-> Workbench IPC & Preload contract for PressMake Cloud Phase 1.
 *
 * Locking this interface inside `@pressmake/cloud-contract` enables Stage 2 zero-overlap
 * parallel work:
 * - Worker 2B implements the Electron Main/Preload/StudioHost side
 * - Worker 2C builds the Workbench UI modules against this exact typed bridge
 */

import { isCloudErrorCode, type CloudErrorCode } from "./errors.js";
import type {
  CloudAuthProvider,
  CloudFeedSort,
  CloudFeedTimeRange,
  CloudReleaseStatus,
  CloudSupportedEngineId,
  CloudViewSource,
  CloudVisibility,
} from "./constants.js";
import type {
  CloudAccountQuotaSnapshot,
  CloudFeedResponse,
  CloudMyReleasesResponse,
  CloudProjectResolveResponse,
  CloudPublishedRelease,
  CloudRecordViewResponse,
  CloudToggleLikeResponse,
  CloudUpdateReleaseRequest,
  CloudUserProfile,
} from "./api-contract.js";
import type { CloudCoverExtension, CloudCoverMimeType } from "./manifest-security.js";
import type {
  CloudRemixAttributionRecord,
  CloudRemixBundleManifest,
} from "./remix-security.js";

export const CLOUD_IPC_CHANNELS = {
  getAuthStatus: "pressmake:cloud:getAuthStatus",
  beginBrowserLogin: "pressmake:cloud:beginBrowserLogin",
  completeDesktopLogin: "pressmake:cloud:completeDesktopLogin",
  logout: "pressmake:cloud:logout",
  publishRevision: "pressmake:cloud:publishRevision",
  cancelPublish: "pressmake:cloud:cancelPublish",
  listMyReleases: "pressmake:cloud:listMyReleases",
  listLocalReceipts: "pressmake:cloud:listLocalReceipts",
  updateRelease: "pressmake:cloud:updateRelease",
  unpublishRelease: "pressmake:cloud:unpublishRelease",
  publishProgressPush: "pressmake:cloud:publishProgress",
  // Phase 1.5 community gallery & engagement channels
  fetchFeed: "pressmake:cloud:fetchFeed",
  toggleLike: "pressmake:cloud:toggleLike",
  recordView: "pressmake:cloud:recordView",
  getPortalOrigin: "pressmake:cloud:getPortalOrigin",
  // Phase 2 stable project, HD clean cover & opt-in Remix channels
  resolveProject: "pressmake:cloud:resolveProject",
  resolveCloudCover: "pressmake:cloud:resolveCloudCover",
  saveCloudCover: "pressmake:cloud:saveCloudCover",
  fetchRemixBundle: "pressmake:cloud:fetchRemixBundle",
  importRemixProject: "pressmake:cloud:importRemixProject",
  cancelRemixImport: "pressmake:cloud:cancelRemixImport",
  remixProgressPush: "pressmake:cloud:remixProgress",
} as const;

/**
 * Controlled postMessage protocol for one-frame HUD-less clean cover capture between
 * Workbench and locally previewed PressMake games. Games without a listener gracefully
 * time out (`CLOUD_COVER_CAPTURE_SPEC.cleanCaptureAckTimeoutMs`) and fall back to
 * standard HD 16:9 stage capture.
 */
export const CLOUD_CLEAN_COVER_BRIDGE_EVENTS = {
  requestHideHud: "pressmake:capture-clean-cover",
  ackHudHidden: "pressmake:capture-clean-cover:ready",
  restoreHud: "pressmake:capture-clean-cover:restore",
} as const;

export interface CloudCleanCoverBridgeRequestMessage {
  readonly type: typeof CLOUD_CLEAN_COVER_BRIDGE_EVENTS.requestHideHud;
  readonly requestId: string;
  readonly targetWidth: number;
  readonly targetHeight: number;
}

export interface CloudCleanCoverBridgeReadyMessage {
  readonly type: typeof CLOUD_CLEAN_COVER_BRIDGE_EVENTS.ackHudHidden;
  readonly requestId: string;
  readonly hudHidden: boolean;
}

export interface CloudCleanCoverBridgeRestoreMessage {
  readonly type: typeof CLOUD_CLEAN_COVER_BRIDGE_EVENTS.restoreHud;
  readonly requestId: string;
}

export type CloudCoverCaptureMode = "clean_hudless" | "stage_fallback" | "custom_upload";

export type CloudUploadStage =
  | "preflight"
  | "scanning_secrets"
  | "creating_session"
  | "uploading_cover"
  | "uploading_files"
  | "committing"
  | "verifying"
  | "done"
  | "error"
  | "canceled";

export interface CloudUploadProgressEvent {
  readonly publishOpId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly stage: CloudUploadStage;
  readonly completedFiles: number;
  readonly totalFiles: number;
  readonly uploadedBytes: number;
  readonly totalBytes: number;
  readonly currentFilePath?: string;
  readonly message?: string;
}

export interface CloudDesktopAuthStatus {
  readonly signedIn: boolean;
  readonly portalOrigin: string;
  readonly user: CloudUserProfile | null;
  readonly quotas: CloudAccountQuotaSnapshot | null;
  readonly expiresAt: string | null;
}

export interface CloudBeginBrowserLoginRequest {
  readonly provider: CloudAuthProvider;
  readonly portalOrigin?: string;
}

export interface CloudBeginBrowserLoginResult {
  readonly state: string;
  readonly authorizeUrl: string;
  /** True when Electron bound an ephemeral loopback callback listener (`127.0.0.1:<port>`). */
  readonly loopbackListening: boolean;
  readonly expiresAt: string;
}

export interface CloudCompleteDesktopLoginRequest {
  readonly code: string;
  readonly state: string;
}

export interface CloudDesktopPublishRequest {
  readonly publishOpId: string;
  readonly projectId: string;
  readonly projectSessionId?: string;
  readonly expectedCloudAuthorId?: string;
  readonly revision: number;
  /** Optional expected 64-hex SHA-256 digest of the sealed artifact (backward-compatible). */
  readonly expectedCasVersion?: number;
  readonly expectedArtifactDigestHex?: string;
  readonly title: string;
  readonly description?: string;
  readonly tags?: readonly string[];
  readonly visibility: CloudVisibility;
  readonly includeCover?: boolean;
  readonly expectedCoverSha256Hex?: string;
  readonly parentReleaseId?: string;
  readonly allowPreviewShare?: boolean;
  // Phase 2: stable project pointer & opt-in Remix
  readonly projectSlug?: string;
  readonly expectedLatestReleaseId?: string;
  /** Cloud revision of the pinned predecessor, when known to the workbench. */
  readonly expectedLatestRevisionNumber?: number;
  readonly allowRemix?: boolean;
  readonly remixedFromReleaseId?: string;
}

export interface CloudLocalReleaseReceipt {
  readonly schemaVersion: 1;
  readonly releaseId: string;
  readonly portalOrigin: string;
  readonly playUrl: string;
  readonly sandboxOrigin: string;
  readonly coverUrl?: string;
  readonly visibility: CloudVisibility;
  readonly status: CloudReleaseStatus;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  /** Local sealed revision. */
  readonly revision: number;
  /** Monotonic server revision, absent from older receipts. */
  readonly cloudRevisionNumber?: number;
  readonly artifactDigestHex: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly publishedAt: string;
  readonly updatedAt: string;
  readonly qrSvg?: string;
  // Phase 2: stable project link & Remix attribution metadata
  readonly projectSlug?: string;
  readonly projectUrl?: string;
  readonly previousReleaseId?: string;
  readonly allowRemix?: boolean;
  readonly remixedFromReleaseId?: string;
  readonly remixedFromTitle?: string;
  readonly remixedFromAuthorHandle?: string;
}

export interface CloudDesktopPublishResult {
  readonly ok: true;
  readonly release: CloudPublishedRelease;
  readonly receipt: CloudLocalReleaseReceipt;
  readonly qrSvg?: string;
  /** Stable project share link (`https://play.bigsmart.cc/p/<slug>`) when bound to a project. */
  readonly projectUrl?: string;
  /** Optional QR SVG encoding `projectUrl` when stable project link is present. */
  readonly projectQrSvg?: string;
  readonly warnings: readonly string[];
}

export interface CloudListMyReleasesRequest {
  readonly cursor?: string;
  readonly limit?: number;
  readonly projectId?: string;
}

export interface CloudListLocalReceiptsRequest {
  readonly projectId: string;
  readonly projectSessionId?: string;
}

export interface CloudUpdateDesktopReleaseRequest {
  readonly releaseId: string;
  readonly patch: CloudUpdateReleaseRequest;
  readonly projectId?: string;
  readonly projectSessionId?: string;
}

export interface CloudUnpublishDesktopReleaseRequest {
  readonly releaseId: string;
  readonly projectId?: string;
  readonly projectSessionId?: string;
}

export interface CloudUnpublishDesktopReleaseResult {
  readonly ok: true;
  readonly releaseId: string;
  readonly cachePurged: boolean;
}

export interface CloudDesktopFetchFeedRequest {
  readonly sort?: CloudFeedSort;
  readonly range?: CloudFeedTimeRange;
  readonly q?: string;
  readonly mine?: boolean;
  readonly tag?: string;
  readonly engineId?: CloudSupportedEngineId;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface CloudDesktopToggleLikeRequest {
  readonly releaseId: string;
  /** Desired like state (`true` -> `POST /api/v1/releases/:id/like`, `false` -> `DELETE`). */
  readonly liked: boolean;
}

export interface CloudDesktopRecordViewRequest {
  readonly releaseId: string;
  readonly source?: CloudViewSource;
  readonly sessionNonce?: string;
}

export interface CloudDesktopPortalOriginInfo {
  readonly portalOrigin: string;
  readonly sandboxHostPattern: string;
  readonly allowLocalhostHttp: boolean;
}

export interface CloudDesktopResolveProjectRequest {
  readonly slug: string;
}

export type CloudCoverSource = "poster" | "stage_auto" | "stage_manual" | "upload";

export interface CloudCoverTarget {
  readonly revision: number;
  readonly artifactDigestHex: string;
}

export interface CloudDesktopResolveCoverRequest extends CloudCoverTarget {
  readonly projectId: string;
  readonly projectSessionId: string;
  readonly useGamePoster?: boolean;
}

export interface CloudDesktopCoverPreview {
  readonly source: CloudCoverSource;
  readonly hasPoster: boolean;
  readonly coverDataUrl: string;
  readonly coverSha256Hex: string;
}

export interface CloudDesktopSaveCoverRequest {
  readonly target?: CloudCoverTarget;
  readonly automatic?: boolean;
  readonly projectId: string;
  readonly projectSessionId?: string;
  /** High-resolution 16:9 WebP or PNG Data URL (up to 1280x720, <= CLOUD_LIMITS.maxCoverBytes). */
  readonly imageDataUrl: string;
  readonly captureMode?: CloudCoverCaptureMode;
}

export interface CloudDesktopSaveCoverResult {
  readonly coverSha256Hex?: string;
  readonly ok: true;
  readonly mimeType: CloudCoverMimeType;
  readonly extension: CloudCoverExtension;
  readonly width: number;
  readonly height: number;
  readonly bytes: number;
  readonly captureMode: CloudCoverCaptureMode;
  readonly coverDataUrl: string;
}

export interface CloudDesktopFetchRemixBundleRequest {
  readonly releaseId: string;
}

export interface CloudDesktopImportRemixProjectRequest {
  readonly remixOpId: string;
  readonly releaseId: string;
  /** Optional local project title (defaults to `<sourceTitle> (Remix)`). */
  readonly projectName?: string;
}

export interface CloudDesktopImportRemixProjectResult {
  readonly ok: true;
  readonly projectId: string;
  readonly projectName: string;
  readonly workspaceDir: string;
  readonly engineId: CloudSupportedEngineId;
  readonly importedFiles: number;
  readonly importedBytes: number;
  readonly skippedPaths: readonly string[];
  readonly attribution: CloudRemixAttributionRecord;
}

export type CloudRemixImportStage =
  | "fetching_manifest"
  | "validating_bundle"
  | "downloading_files"
  | "writing_project"
  | "done"
  | "error"
  | "canceled";

export interface CloudRemixImportProgressEvent {
  readonly remixOpId: string;
  readonly sourceReleaseId: string;
  readonly stage: CloudRemixImportStage;
  readonly completedFiles: number;
  readonly totalFiles: number;
  readonly downloadedBytes: number;
  readonly totalBytes: number;
  readonly currentFilePath?: string;
  readonly message?: string;
}

/**
 * Phase 1 + Phase 1.5 desktop preload bridge subset (preserved unchanged for backward
 * compatibility with `PressMakeCloudDesktopBridgeComplete`).
 */
export interface PressMakeCloudDesktopBridgePhase15 {
  cloudGetAuthStatus(): Promise<CloudDesktopAuthStatus>;
  cloudBeginBrowserLogin(req: CloudBeginBrowserLoginRequest): Promise<CloudBeginBrowserLoginResult>;
  cloudCompleteDesktopLogin(req: CloudCompleteDesktopLoginRequest): Promise<CloudDesktopAuthStatus>;
  cloudLogout(): Promise<{ readonly ok: true }>;
  cloudPublishRevision(req: CloudDesktopPublishRequest): Promise<CloudDesktopPublishResult>;
  cloudCancelPublish(req: { readonly publishOpId: string }): Promise<{ readonly canceled: boolean }>;
  cloudListMyReleases(req?: CloudListMyReleasesRequest): Promise<CloudMyReleasesResponse>;
  cloudListLocalReceipts(
    req: CloudListLocalReceiptsRequest,
  ): Promise<readonly CloudLocalReleaseReceipt[]>;
  cloudUpdateRelease(req: CloudUpdateDesktopReleaseRequest): Promise<CloudPublishedRelease>;
  cloudUnpublishRelease(
    req: CloudUnpublishDesktopReleaseRequest,
  ): Promise<CloudUnpublishDesktopReleaseResult>;
  onCloudPublishProgress(callback: (event: CloudUploadProgressEvent) => void): () => void;

  // Phase 1.5 community gallery & engagement methods
  cloudFetchFeed?(req?: CloudDesktopFetchFeedRequest): Promise<CloudFeedResponse>;
  cloudToggleLike?(req: CloudDesktopToggleLikeRequest): Promise<CloudToggleLikeResponse>;
  cloudRecordView?(req: CloudDesktopRecordViewRequest): Promise<CloudRecordViewResponse>;
  cloudGetPortalOrigin?(): Promise<CloudDesktopPortalOriginInfo>;
}

/**
 * Typed preload bridge subset exposed on `window.pressmakeDesktop` for PressMake Cloud
 * (Phase 1 + Phase 1.5 + Phase 2 stable projects, HD clean covers & opt-in Remix).
 * Phase 1.5 and Phase 2 methods remain optional on this interface for strict backward
 * compatibility; use `PressMakeCloudDesktopBridgeComplete` (Phase 1.5) or
 * `PressMakeCloudDesktopBridgePhase2Complete` (full Phase 2) to enforce completeness.
 */
export interface PressMakeCloudDesktopBridge extends PressMakeCloudDesktopBridgePhase15 {
  // Phase 2 stable project, HD clean cover & opt-in Remix methods
  cloudResolveProject?(
    req: CloudDesktopResolveProjectRequest,
  ): Promise<CloudProjectResolveResponse>;
  /** Null requests a clean capture of the mounted revision. */
  cloudResolveCloudCover?(req: CloudDesktopResolveCoverRequest): Promise<CloudDesktopCoverPreview | null>;
  cloudSaveCloudCover?(req: CloudDesktopSaveCoverRequest): Promise<CloudDesktopSaveCoverResult>;
  cloudFetchRemixBundle?(
    req: CloudDesktopFetchRemixBundleRequest,
  ): Promise<CloudRemixBundleManifest>;
  cloudImportRemixProject?(
    req: CloudDesktopImportRemixProjectRequest,
  ): Promise<CloudDesktopImportRemixProjectResult>;
  cloudCancelRemixImport?(req: { readonly remixOpId: string }): Promise<{ readonly canceled: boolean }>;
  onCloudRemixProgress?(callback: (event: CloudRemixImportProgressEvent) => void): () => void;
}

/** Strict Phase 1.5 bridge contract requiring every Phase 1 + Phase 1.5 method. */
export type PressMakeCloudDesktopBridgeComplete = Required<PressMakeCloudDesktopBridgePhase15>;

/** Strict Phase 2 bridge contract requiring every Phase 1 + Phase 1.5 + Phase 2 method. */
export type PressMakeCloudDesktopBridgePhase2Complete = Required<PressMakeCloudDesktopBridge>;

/** Electron invoke rejections retain the message, but may lose custom Error properties. */
export const PUBLISH_FAILURE_STAGES = [
  "parse", "auth", "list", "prepare", "recheck", "scan", "create", "upload", "commit",
] as const;
export type PublishFailureStage = typeof PUBLISH_FAILURE_STAGES[number];

export const LOCAL_PUBLISH_ERROR_CODES = [
  "PUBLISH_FAILED", "PUBLISH_CANCELED", "ARTIFACT_DIGEST_MISMATCH", "BOOT_FAILED",
  "SHARED_VERIFICATION_FAILED", "RUNTIME_ERROR", "RESTART_SAMPLE_MISSING", "NETWORK_ERROR",
] as const;
export type PublishFailureCode = CloudErrorCode | typeof LOCAL_PUBLISH_ERROR_CODES[number];

export function isPublishFailureCode(code: unknown): code is PublishFailureCode {
  return isCloudErrorCode(code) || LOCAL_PUBLISH_ERROR_CODES.some(value => value === code);
}

export const PUBLISH_FAILURE_COUNTS = [
  "totalBytes", "maxTotalBytes", "bytes", "maxSingleFileBytes", "fileCount", "maxFiles", "maxCoverBytes",
] as const;
export type PublishFailureCounts = Partial<Record<typeof PUBLISH_FAILURE_COUNTS[number], number>>;

export interface PublishFailure extends PublishFailureCounts {
  readonly stage: PublishFailureStage;
  readonly code: PublishFailureCode;
  readonly reference: string;
  readonly status?: number;
  readonly retryable?: boolean;
}

export function isPublishCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function isPublishFailure(value: unknown): value is PublishFailure {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return PUBLISH_FAILURE_STAGES.some(stage => stage === rec.stage) &&
    isPublishFailureCode(rec.code) && typeof rec.reference === "string" && /^[A-Z0-9]{6}$/.test(rec.reference) &&
    Object.keys(rec).every(key => {
      if (key === "stage" || key === "code" || key === "reference") return true;
      if (key === "status") return isPublishCount(rec.status) && rec.status >= 100 && rec.status <= 599;
      if (key === "retryable") return typeof rec.retryable === "boolean";
      return PUBLISH_FAILURE_COUNTS.some(field => field === key) && isPublishCount(rec[key]);
    });
}

const FAILURE_PREFIX = "PM_CLOUD_FAILURE:";
export function serializePublishFailure(failure: PublishFailure): string {
  if (!isPublishFailure(failure)) throw new Error("Invalid publish failure");
  return FAILURE_PREFIX + JSON.stringify(failure);
}

export function parsePublishFailure(message: string): PublishFailure | null {
  // Electron may prepend "Error invoking remote method ...: Error: ".
  const start = message.indexOf(FAILURE_PREFIX);
  if (start < 0 || message.length - start > 1024) return null;
  try {
    const parsed: unknown = JSON.parse(message.slice(start + FAILURE_PREFIX.length));
    return isPublishFailure(parsed) ? parsed : null;
  } catch {
    return null;
  }
}
