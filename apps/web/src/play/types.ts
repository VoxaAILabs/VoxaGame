import type {
  CloudOriginConfigInput,
  NormalizedCloudOriginConfig,
  PlayFeedCursor,
  PlayFeedPage,
  PlayManifest,
  PlayMountConfig,
  PlayObservationBatch,
} from "@pressmake/cloud-contract";
import type {
  PlayDeclarations,
  VoxaPlayEnvelope,
} from "@pressmake/protocol/play";

export type PlayFeedCard = PlayFeedPage["cards"][number];
export type PlayDeviceProfile = PlayFeedCard["deviceProfile"];
export type PlayObservationItem = PlayObservationBatch["observations"][number];
export type PlayAudioState = "muted" | "audible" | "blocked" | "none";

export type PlayMountPhase =
  | "idle"
  | "booting"
  | "handshaking"
  | "waiting_ready"
  | "revealed"
  | "playing"
  | "paused"
  | "game_over"
  | "error"
  | "context_lost"
  | "tearing_down";

export type PlayInteractionMode = "browse" | "play";

export type PlaySwipeSource = "gesture" | "wheel" | "keyboard" | "external_rail" | "programmatic";

export type PlayTerminationCause =
  | "boot"
  | "user_exit"
  | "swipe_commit"
  | "load_timeout"
  | "resource_error"
  | "rogue_audio"
  | "teardown_timeout"
  | "context_lost"
  | "content_process_terminated"
  | "remix_handoff"
  | "destroy";

export interface PlayReleaseMountIdentity {
  readonly releaseId: string;
  readonly artifactDigest: string;
  readonly mountId: string;
  readonly generation: number;
}

export interface PlayCardFraming {
  readonly aspectRatio: number;
  readonly focalPoint: { readonly x: number; readonly y: number };
  readonly fit: "contain" | "cover" | "reflow";
  readonly objectPosition: string;
}

export interface PlayMountTransportError {
  readonly code: string;
  readonly recoverable: boolean;
  readonly cause: PlayTerminationCause;
}

export interface PlayMountHandle {
  readonly identity: PlayReleaseMountIdentity;
  readonly config: PlayMountConfig;
  readonly mountUrl: string;
  readonly sandboxOrigin: string;
  readonly closed: boolean;
  send(message: VoxaPlayEnvelope): boolean;
  onMessage(listener: (raw: unknown) => void): () => void;
  onTransportError(listener: (error: PlayMountTransportError) => void): () => void;
  setRevealState(visible: boolean, interactive: boolean): void;
  hardDestroy(reason: PlayTerminationCause): void;
}

export interface PlayMountCreateParams {
  readonly card: PlayFeedCard;
  readonly identity: PlayReleaseMountIdentity;
  readonly config: PlayMountConfig;
  readonly mountUrl: string;
  readonly sandboxOrigin: string;
  readonly signal: AbortSignal;
  readonly framing: PlayCardFraming;
}

export interface PlayMountFactory {
  createMount(params: PlayMountCreateParams): Promise<PlayMountHandle>;
}

export interface PlayNetworkHealth {
  readonly saveData: boolean;
  readonly effectiveType?: string;
  readonly downlinkMbps?: number;
  readonly lowBattery: boolean;
  readonly hidden: boolean;
  readonly contextLostCount: number;
  readonly recentlyRecovered: boolean;
}

export interface PlayFeedFetchParams {
  readonly profile: PlayDeviceProfile;
  readonly cursor: PlayFeedCursor | null;
  readonly signal: AbortSignal;
  readonly refreshReleaseId?: string;
  readonly resumeReleaseId?: string;
  readonly includeSeen?: boolean;
  readonly afterProject?: string;
}

export interface PlayLikeResult {
  readonly liked: boolean;
  readonly likeCount: number;
}

export interface PlayFeedClient {
  fetchFeed(params: PlayFeedFetchParams): Promise<PlayFeedPage>;
  fetchManifest?(releaseId: string, signal: AbortSignal, presentation?: URLSearchParams): Promise<PlayManifest | null>;
  postObservations(batch: PlayObservationBatch, signal: AbortSignal, keepalive?: boolean): Promise<void>;
  toggleLike?(releaseId: string, liked: boolean, signal: AbortSignal): Promise<PlayLikeResult>;
  prewarmPoster?(url: string, signal: AbortSignal): Promise<void>;
  prewarmRuntime?(url: string, maxBytes: number, signal: AbortSignal): Promise<number>;
}

export interface PlayStateStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface PlayRecoveryCheckpoint {
  readonly version: 1;
  readonly releaseId: string;
  readonly projectIdentity?: string;
  readonly cursor: PlayFeedCursor | null;
  readonly batchId: string | null;
  readonly catalogRevision: number;
  readonly index: number;
  readonly generation: number;
  readonly checkpoint?: string;
  readonly audioPreferredUnmuted: boolean;
  readonly seenProjectIds: readonly string[];
  readonly updatedAtMs: number;
}

export interface PlayRemixReturnAnchor {
  readonly releaseId: string;
  readonly projectIdentity: string;
  readonly cursor: PlayFeedCursor | null;
  readonly batchId: string | null;
  readonly index: number;
  readonly returnUrl: string;
  readonly savedAtMs: number;
}

export interface PlayRemixIntent {
  readonly releaseId: string;
  readonly targetUrl: string;
  readonly editableSnapshot: boolean;
  readonly sourceReleaseId?: string;
  readonly returnAnchor: PlayRemixReturnAnchor;
}

export interface PlayClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(callback: () => void, delayMs: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface PlayVirtualizedSlot {
  readonly index: number;
  readonly relativeOffset: number;
  readonly card: PlayFeedCard;
  readonly posterUrl: string;
  readonly framing: PlayCardFraming;
  readonly isActive: boolean;
}

export interface PlayCardErrorState {
  readonly code: string;
  readonly message: string;
  readonly recoverable: boolean;
  readonly cause: PlayTerminationCause;
  readonly retryCount: number;
}

export interface PlayCardEngagementState {
  readonly liked: boolean;
  readonly likeCount?: number;
}

export interface PlayFeedControllerState {
  readonly status: "idle" | "loading" | "ready" | "empty" | "error";
  readonly deviceProfile: PlayDeviceProfile;
  readonly cards: readonly PlayFeedCard[];
  readonly currentIndex: number;
  readonly activeCard: PlayFeedCard | null;
  readonly virtualWindow: readonly PlayVirtualizedSlot[];
  readonly batchId: string | null;
  readonly catalogRevision: number;
  readonly nextCursor: PlayFeedCursor | null;
  readonly hasMore: boolean;
  readonly canRecycle: boolean;
  readonly loadingNextPage: boolean;
  readonly nextPageStatus: "idle" | "loading" | "error";
  readonly swipeDirection: 1 | -1;
  readonly dragOffsetPx: number;
  readonly isDragging: boolean;
  readonly mode: PlayInteractionMode;
  readonly navigationLocked: boolean;
  readonly phase: PlayMountPhase;
  readonly activeMount: PlayReleaseMountIdentity | null;
  readonly activeMountCount: number;
  readonly declarations: PlayDeclarations | null;
  readonly activeRoundId: string | null;
  readonly firstFrameReceived: boolean;
  readonly inputReadyReceived: boolean;
  readonly iframeRevealed: boolean;
  readonly opening: boolean;
  readonly silentWarm: boolean;
  readonly audioPreferredUnmuted: boolean;
  readonly audioState: PlayAudioState;
  readonly showAudioUnlockPill: boolean;
  readonly showRemixControl: boolean;
  readonly prefetchDisabledReason: string | null;
  readonly networkHealth: PlayNetworkHealth;
  readonly activeError: PlayCardErrorState | null;
  readonly feedErrorMessage: string | null;
  readonly engagementByRelease: Readonly<Record<string, PlayCardEngagementState>>;
  readonly shareFeedback: string | null;
  readonly lastRemixIntent: PlayRemixIntent | null;
}

export interface PlayFeedControllerOptions {
  readonly client: PlayFeedClient;
  readonly mountFactory: PlayMountFactory;
  readonly origins?: CloudOriginConfigInput | NormalizedCloudOriginConfig;
  readonly deviceProfile?: PlayDeviceProfile;
  readonly initialNetworkHealth?: Partial<PlayNetworkHealth>;
  readonly initialPage?: PlayFeedPage;
  readonly filterKey?: () => string;
  readonly storage?: PlayStateStorage;
  readonly clock?: PlayClock;
  readonly sessionId?: string;
  readonly portalPath?: string;
  readonly teardownTimeoutMs?: number;
  readonly bootTimeoutMs?: number;
  readonly seenDwellMs?: number;
  readonly periodicFlushMs?: number;
  readonly idleTimeoutMs?: number;
  readonly prefetchThreshold?: number;
  readonly maxPrewarmBytes?: number;
  readonly maxRetriesPerRelease?: number;
  readonly onNavigateRemix?: (intent: PlayRemixIntent) => void;
  readonly onShare?: (payload: { readonly releaseId: string; readonly title: string; readonly url: string }) => Promise<void> | void;
}

export function createSystemClock(): PlayClock {
  const perf = typeof performance !== "undefined" && typeof performance.now === "function" ? performance : null;
  return {
    now: () => (perf ? perf.now() : Date.now()),
    setTimeout: (cb, ms) => globalThis.setTimeout(cb, ms),
    clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (cb, ms) => globalThis.setInterval(cb, ms),
    clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
  };
}
