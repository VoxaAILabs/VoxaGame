import {
  createPlayCursorSigner,
  type PlayFeedCursor,
  type PlayFeedPage,
  type PlayManifest,
  type PlayMountConfig,
  type PlayObservationBatch,
} from "@pressmake/cloud-contract";
import { starterManifests } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  VOXA_PLAY_VERSION,
  VoxaPlayEnvelopeSchema,
  type PlayDeclarations,
  type VoxaPlayEnvelope,
  type VoxaPlayMessageType,
} from "@pressmake/protocol/play";
import type {
  PayloadForMessageType,
  PlayClock,
  PlayDeviceProfile,
  PlayFeedCard,
  PlayFeedClient,
  PlayFeedFetchParams,
  PlayLikeResult,
  PlayMountCreateParams,
  PlayMountFactory,
  PlayMountHandle,
  PlayMountTransportError,
  PlayReleaseMountIdentity,
  PlayTerminationCause,
} from "../../src/play/index.js";

interface ScheduledTimer {
  readonly id: number;
  readonly callback: () => void;
  dueAt: number;
  readonly intervalMs: number | null;
  cancelled: boolean;
}

export class FakePlayClock implements PlayClock {
  private currentMs = 1_000;
  private nextTimerId = 1;
  private readonly timers = new Map<number, ScheduledTimer>();

  now(): number {
    return this.currentMs;
  }

  setTimeout(callback: () => void, delayMs: number): number {
    const id = this.nextTimerId++;
    this.timers.set(id, {
      id,
      callback,
      dueAt: this.currentMs + Math.max(0, delayMs),
      intervalMs: null,
      cancelled: false,
    });
    return id;
  }

  clearTimeout(handle: unknown): void {
    const timer = this.timers.get(handle as number);
    if (timer) {
      timer.cancelled = true;
      this.timers.delete(timer.id);
    }
  }

  setInterval(callback: () => void, delayMs: number): number {
    const id = this.nextTimerId++;
    const safeDelay = Math.max(1, delayMs);
    this.timers.set(id, {
      id,
      callback,
      dueAt: this.currentMs + safeDelay,
      intervalMs: safeDelay,
      cancelled: false,
    });
    return id;
  }

  clearInterval(handle: unknown): void {
    this.clearTimeout(handle);
  }

  advance(deltaMs: number): void {
    const target = this.currentMs + Math.max(0, deltaMs);
    while (true) {
      let nextDue: ScheduledTimer | null = null;
      for (const timer of this.timers.values()) {
        if (timer.cancelled || timer.dueAt > target) continue;
        if (!nextDue || timer.dueAt < nextDue.dueAt || (timer.dueAt === nextDue.dueAt && timer.id < nextDue.id)) {
          nextDue = timer;
        }
      }
      if (!nextDue) break;
      this.currentMs = nextDue.dueAt;
      if (nextDue.intervalMs !== null) {
        nextDue.dueAt = this.currentMs + nextDue.intervalMs;
      } else {
        this.timers.delete(nextDue.id);
      }
      if (!nextDue.cancelled) {
        nextDue.callback();
      }
    }
    this.currentMs = target;
  }

  async advanceAndFlush(deltaMs: number): Promise<void> {
    this.advance(deltaMs);
    await flushMicrotasks();
  }
}

export async function flushMicrotasks(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

const TEST_SIGNING_SECRET = new Uint8Array(32).fill(7);

export async function makeSignedCursor(
  label: string,
  lastScanned = 0,
  deviceProfile: PlayDeviceProfile = "touch_portrait",
): Promise<PlayFeedCursor> {
  const signer = await createPlayCursorSigner(TEST_SIGNING_SECRET);
  return signer.sign({
    contractVersion: VOXA_PLAY_VERSION,
    deviceProfile,
    filterHash: "a".repeat(64),
    batchId: `batch_${label}`,
    sessionHash: "b".repeat(64),
    lastScanned,
    expiresAt: "2099-01-01T00:00:00.000Z",
  });
}

export function makeFixtureCard(
  index: number,
  overrides: Partial<PlayFeedCard> = {},
): PlayFeedCard {
  const starter = starterManifests[index % starterManifests.length]!;
  const releaseId =
    overrides.releaseId ??
    (index < starterManifests.length
      ? starter.releaseId
      : `rel${String(index).padStart(9, "0")}`);
  const digestChar = ((index % 15) + 1).toString(16);
  return {
    candidateId: overrides.candidateId ?? `cand_${index}`,
    releaseId,
    projectIdentity: overrides.projectIdentity ?? `proj_${index}`,
    ticket: overrides.ticket ?? `ticket_${String(index).padStart(2, "0")}_${"x".repeat(24)}`,
    title: overrides.title ?? `Game ${index + 1}`,
    artifactDigest:
      overrides.artifactDigest ??
      (index < starterManifests.length ? starter.artifactDigest : digestChar.repeat(64)),
    manifestDigest: overrides.manifestDigest ?? "c".repeat(64),
    entry: overrides.entry ?? starter.entry,
    deviceProfile: overrides.deviceProfile ?? "touch_portrait",
    poster: overrides.poster ?? starter.splash.poster.extension,
    remix: overrides.remix ?? { allowed: true, editableSnapshot: true },
    ...(overrides.seqFloor !== undefined ? { seqFloor: overrides.seqFloor } : {}),
  };
}

export function makeFixtureDeclarations(
  overrides: Partial<PlayDeclarations> = {},
): PlayDeclarations {
  const base = starterManifests[0];
  return {
    viewportMode: overrides.viewportMode ?? base.viewportMode,
    minViewport: overrides.minViewport ?? base.minViewport,
    safeArea: overrides.safeArea ?? base.safeArea,
    fit: overrides.fit ?? base.fit,
    inputCapabilities: overrides.inputCapabilities ?? base.inputCapabilities,
    graphics: overrides.graphics ?? base.graphics,
    audio: overrides.audio ?? base.audio,
    requiredFeatures: overrides.requiredFeatures ?? base.requiredFeatures,
    lifecycle: overrides.lifecycle ?? base.lifecycle,
    replay: overrides.replay ?? { mode: "native" },
    experience: overrides.experience ?? base.experience,
  };
}

export interface FakeGameMountBehavior {
  readonly autoHandshake?: boolean;
  readonly autoReveal?: boolean;
  readonly autoStartAck?: boolean;
  readonly manualReplies?: readonly VoxaPlayMessageType[];
  readonly autoDisposeAck?: boolean;
  readonly ignoreTeardown?: boolean;
  readonly rogueAudioOnMute?: boolean;
  readonly rogueAudioOnTeardown?: boolean;
  readonly audioBlockedOnUnmute?: boolean;
  readonly declarations?: PlayDeclarations;
  readonly createMountDelayMs?: number;
  readonly deferCreateMount?: () => Promise<void>;
}

export class FakeGameMountHandle implements PlayMountHandle {
  readonly identity: PlayReleaseMountIdentity;
  readonly config: PlayMountConfig;
  readonly mountUrl: string;
  readonly sandboxOrigin: string;
  readonly behavior: FakeGameMountBehavior;

  readonly receivedFromHost: VoxaPlayEnvelope[] = [];
  readonly revealHistory: Array<{ readonly visible: boolean; readonly interactive: boolean }> = [];
  destroyReason: PlayTerminationCause | null = null;
  destroyedAtMs: number | null = null;

  private _closed = false;
  private autoHandshakeScheduled = false;
  private gameOutboundSeq = 0;
  private readonly messageListeners = new Set<(raw: unknown) => void>();
  private readonly errorListeners = new Set<(err: PlayMountTransportError) => void>();
  private readonly onClosedCallback: () => void;
  private readonly clock: PlayClock;

  constructor(
    params: PlayMountCreateParams,
    behavior: FakeGameMountBehavior,
    clock: PlayClock,
    onClosed: () => void,
  ) {
    this.identity = params.identity;
    this.config = params.config;
    this.mountUrl = params.mountUrl;
    this.sandboxOrigin = params.sandboxOrigin;
    this.behavior = behavior;
    this.clock = clock;
    this.onClosedCallback = onClosed;
  }

  get closed(): boolean {
    return this._closed;
  }

  get listenerCount(): number {
    return this.messageListeners.size + this.errorListeners.size;
  }

  send(message: VoxaPlayEnvelope): boolean {
    if (this._closed) return false;
    this.receivedFromHost.push(message);
    if (this.behavior.manualReplies?.includes(message.type)) return true;

    if (message.type === "SET_MUTED") {
      if (message.payload.muted && this.behavior.rogueAudioOnMute) {
        this.emitToHost("AUDIO_STATE", { state: "audible" }, message.requestId);
      } else if (!message.payload.muted && this.behavior.audioBlockedOnUnmute) {
        this.emitToHost("AUDIO_STATE", { state: "blocked" }, message.requestId);
      } else {
        this.emitToHost(
          "AUDIO_STATE",
          { state: message.payload.muted ? "muted" : "audible" },
          message.requestId,
        );
      }
    } else if (message.type === "START" && this.behavior.autoStartAck !== false) {
      this.emitToHost("STARTED", { roundId: `round_${this.identity.generation}` }, message.requestId);
    } else if (message.type === "PAUSE") {
      this.emitToHost("PAUSED", {}, message.requestId);
    } else if (message.type === "RESUME") {
      this.emitToHost("RESUMED", {}, message.requestId);
    } else if (message.type === "REQUEST_REPLAY") {
      this.emitToHost("REPLAYED", { roundId: message.payload.roundId }, message.requestId);
    } else if (message.type === "TEARDOWN") {
      if (this.behavior.rogueAudioOnTeardown) {
        this.emitToHost("AUDIO_STATE", { state: "audible" }, message.requestId);
      } else if (!this.behavior.ignoreTeardown && this.behavior.autoDisposeAck !== false) {
        this.emitToHost("DISPOSED", {}, message.requestId);
      }
    }

    return true;
  }

  onMessage(listener: (raw: unknown) => void): () => void {
    if (this._closed) return () => {};
    this.messageListeners.add(listener);
    if (this.behavior.autoHandshake && !this.autoHandshakeScheduled) {
      this.autoHandshakeScheduled = true;
      queueMicrotask(() => {
        if (this._closed) return;
        this.emitToHost("HELLO", {
          challenge: this.config.challenge,
          declarations: this.behavior.declarations ?? makeFixtureDeclarations(),
        });
        if (this.behavior.autoReveal && !this._closed) {
          this.emitToHost("FIRST_FRAME", { width: 390, height: 844 });
          if (!this._closed) {
            this.emitToHost("INPUT_READY", {});
          }
        }
      });
    }
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onTransportError(listener: (err: PlayMountTransportError) => void): () => void {
    if (this._closed) return () => {};
    this.errorListeners.add(listener);
    return () => {
      this.errorListeners.delete(listener);
    };
  }

  setRevealState(visible: boolean, interactive: boolean): void {
    if (this._closed) return;
    this.revealHistory.push({ visible, interactive });
  }

  hardDestroy(reason: PlayTerminationCause): void {
    if (this._closed) return;
    this._closed = true;
    this.destroyReason = reason;
    this.destroyedAtMs = this.clock.now();
    this.messageListeners.clear();
    this.errorListeners.clear();
    this.onClosedCallback();
  }

  emitToHost<T extends VoxaPlayMessageType>(
    type: T,
    payload: PayloadForMessageType<T>,
    requestId = `req_${this.gameOutboundSeq + 1}`,
    overrideIdentity?: Partial<PlayReleaseMountIdentity>,
  ): VoxaPlayEnvelope {
    this.gameOutboundSeq += 1;
    const envelope = VoxaPlayEnvelopeSchema.parse({
      version: VOXA_PLAY_VERSION,
      releaseId: overrideIdentity?.releaseId ?? this.identity.releaseId,
      artifactDigest: overrideIdentity?.artifactDigest ?? this.identity.artifactDigest,
      mountId: overrideIdentity?.mountId ?? this.identity.mountId,
      generation: overrideIdentity?.generation ?? this.identity.generation,
      seq: this.gameOutboundSeq,
      requestId,
      type,
      payload,
    });
    this.emitRawToHost(envelope);
    return envelope;
  }

  emitRawToHost(raw: unknown): void {
    for (const listener of [...this.messageListeners]) {
      listener(raw);
    }
  }

  emitTransportError(err: PlayMountTransportError): void {
    for (const listener of [...this.errorListeners]) {
      listener(err);
    }
  }

  completeBoot(): void {
    this.emitToHost("HELLO", {
      challenge: this.config.challenge,
      declarations: this.behavior.declarations ?? makeFixtureDeclarations(),
    });
    this.emitToHost("FIRST_FRAME", { width: 390, height: 844 });
    this.emitToHost("INPUT_READY", {});
  }
}

export class FakePlayMountFactory implements PlayMountFactory {
  readonly createdMounts: FakeGameMountHandle[] = [];
  readonly liveMounts = new Set<FakeGameMountHandle>();
  maxConcurrentLiveMounts = 0;

  private readonly behaviorsByRelease = new Map<string, FakeGameMountBehavior>();
  private defaultBehavior: FakeGameMountBehavior;
  private readonly clock: PlayClock;

  constructor(clock: PlayClock, defaultBehavior: FakeGameMountBehavior = {}) {
    this.clock = clock;
    this.defaultBehavior = defaultBehavior;
  }

  setReleaseBehavior(releaseId: string, behavior: FakeGameMountBehavior): void {
    this.behaviorsByRelease.set(releaseId, behavior);
  }

  setDefaultBehavior(behavior: FakeGameMountBehavior): void {
    this.defaultBehavior = behavior;
  }

  get latestMount(): FakeGameMountHandle | undefined {
    return this.createdMounts.at(-1);
  }

  async createMount(params: PlayMountCreateParams): Promise<PlayMountHandle> {
    const behavior = {
      ...this.defaultBehavior,
      ...(this.behaviorsByRelease.get(params.card.releaseId) ?? {}),
    };

    if (behavior.deferCreateMount) {
      await behavior.deferCreateMount();
    } else if (behavior.createMountDelayMs && behavior.createMountDelayMs > 0) {
      await new Promise<void>((resolve) => {
        this.clock.setTimeout(resolve, behavior.createMountDelayMs!);
      });
    }

    const handle = new FakeGameMountHandle(params, behavior, this.clock, () => {
      this.liveMounts.delete(handle);
    });
    this.createdMounts.push(handle);
    this.liveMounts.add(handle);
    this.maxConcurrentLiveMounts = Math.max(this.maxConcurrentLiveMounts, this.liveMounts.size);

    return handle;
  }
}

export interface FakeFeedClientOptions {
  readonly pages: readonly PlayFeedPage[];
  readonly manifests?: Readonly<Record<string, PlayManifest>>;
  readonly failNextObservationCount?: number;
  readonly holdPrewarmUntilAbort?: boolean;
  readonly runtimeBytes?: number;
  readonly onFetchFeed?: (params: PlayFeedFetchParams) => PlayFeedPage | Promise<PlayFeedPage>;
  readonly onPostObservations?: (batch: PlayObservationBatch) => void | Promise<void>;
}

export class FakePlayFeedClient implements PlayFeedClient {
  readonly fetchFeedCalls: Array<{
    readonly profile: PlayDeviceProfile;
    readonly cursor: PlayFeedCursor | null;
    readonly resumeReleaseId?: string;
    readonly includeSeen?: boolean;
    readonly afterProject?: string;
  }> = [];
  readonly postedObservations: PlayObservationBatch[] = [];
  readonly prewarmedPosters: Array<{ readonly url: string; readonly aborted: () => boolean }> = [];
  readonly fetchedManifests: Array<{ readonly releaseId: string; readonly aborted: () => boolean }> = [];
  readonly prewarmedRuntimes: Array<{
    readonly url: string;
    readonly maxBytes: number;
    readonly aborted: () => boolean;
  }> = [];
  readonly likeCalls: Array<{ readonly releaseId: string; readonly liked: boolean }> = [];

  private readonly pages: readonly PlayFeedPage[];
  private readonly manifests: Readonly<Record<string, PlayManifest>>;
  private readonly onFetchFeed: FakeFeedClientOptions["onFetchFeed"];
  private readonly onPostObservations: FakeFeedClientOptions["onPostObservations"];
  private failObservationsRemaining: number;
  private holdPrewarmUntilAbort: boolean;
  private readonly runtimeBytes: number;
  private pageIndex = 0;

  constructor(options: FakeFeedClientOptions) {
    this.pages = options.pages;
    this.manifests = options.manifests ?? {};
    this.onFetchFeed = options.onFetchFeed;
    this.onPostObservations = options.onPostObservations;
    this.failObservationsRemaining = options.failNextObservationCount ?? 0;
    this.holdPrewarmUntilAbort = options.holdPrewarmUntilAbort ?? false;
    this.runtimeBytes = options.runtimeBytes ?? 128 * 1024;
  }

  setHoldPrewarmUntilAbort(hold: boolean): void {
    this.holdPrewarmUntilAbort = hold;
  }

  async fetchFeed(params: PlayFeedFetchParams): Promise<PlayFeedPage> {
    this.fetchFeedCalls.push({
      profile: params.profile,
      cursor: params.cursor,
      ...(params.resumeReleaseId !== undefined ? { resumeReleaseId: params.resumeReleaseId } : {}),
      ...(params.includeSeen ? { includeSeen: true } : {}),
      ...(params.afterProject !== undefined ? { afterProject: params.afterProject } : {}),
    });

    if (this.onFetchFeed) {
      return this.onFetchFeed(params);
    }

    if (params.cursor !== null) {
      const idxByCursor = this.pages.findIndex(
        (_, i) => i > 0 && this.pages[i - 1]?.nextCursor === params.cursor,
      );
      if (idxByCursor >= 0) {
        this.pageIndex = idxByCursor + 1;
        return this.pages[idxByCursor]!;
      }
    }

    const page = this.pages[this.pageIndex] ?? this.pages.at(-1);
    if (!page) {
      throw new Error("No fake feed pages configured");
    }
    this.pageIndex = Math.min(this.pageIndex + 1, this.pages.length);
    return page;
  }

  async fetchManifest(releaseId: string, signal: AbortSignal): Promise<PlayManifest | null> {
    this.fetchedManifests.push({ releaseId, aborted: () => signal.aborted });
    if (this.holdPrewarmUntilAbort) {
      await new Promise<void>((_, reject) => {
        if (signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return this.manifests[releaseId] ?? null;
  }

  async postObservations(batch: PlayObservationBatch): Promise<void> {
    if (this.onPostObservations) {
      await this.onPostObservations(batch);
    }
    if (this.failObservationsRemaining > 0) {
      this.failObservationsRemaining -= 1;
      throw new Error("Transient observation failure");
    }
    this.postedObservations.push(batch);
  }

  async toggleLike(releaseId: string, liked: boolean): Promise<PlayLikeResult> {
    this.likeCalls.push({ releaseId, liked });
    return { liked, likeCount: liked ? 1 : 0 };
  }

  async prewarmPoster(url: string, signal: AbortSignal): Promise<void> {
    this.prewarmedPosters.push({ url, aborted: () => signal.aborted });
    if (this.holdPrewarmUntilAbort) {
      await new Promise<void>((_, reject) => {
        if (signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
  }

  async prewarmRuntime(url: string, maxBytes: number, signal: AbortSignal): Promise<number> {
    this.prewarmedRuntimes.push({ url, maxBytes, aborted: () => signal.aborted });
    if (this.holdPrewarmUntilAbort) {
      await new Promise<void>((_, reject) => {
        if (signal.aborted) {
          reject(new Error("aborted"));
          return;
        }
        signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return Math.min(this.runtimeBytes, maxBytes);
  }
}
