import {
  PlayObservationBatchSchema,
  type PlayObservationBatch,
} from "@pressmake/cloud-contract";
import type {
  PlayClock,
  PlayFeedCard,
  PlayFeedClient,
  PlayObservationItem,
  PlayStateStorage,
} from "./types.js";

export const DEFAULT_SEEN_DWELL_MS = 600;
export const DEFAULT_PERIODIC_FLUSH_MS = 15_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const MAX_OBSERVATIONS_PER_BATCH = 64;
const MAX_RETRY_QUEUE_SIZE = 8;
const MAX_RETRY_ATTEMPTS = 3;
const MAX_PERSISTED_SEQ_ENTRIES = 512;

interface CandidateRecord {
  readonly batchId: string | null;
  readonly candidateId: string;
  readonly releaseId: string;
  readonly projectIdentity: string;
  readonly ticket: string;
  lastEmittedSeq: number;
  seen: boolean;
  activeMs: number;
  replayCount: number;
  completed: boolean;
  gameSignal?: "game_over" | "error" | "context_lost";
  dirty: boolean;
}

interface QueuedBatch {
  readonly batch: PlayObservationBatch;
  attempts: number;
}

export interface PlayTelemetryTrackerOptions {
  readonly sessionId: string;
  readonly client: PlayFeedClient;
  readonly clock: PlayClock;
  readonly storage?: PlayStateStorage;
  readonly seqStorageKey?: string;
  readonly seenDwellMs?: number;
  readonly periodicFlushMs?: number;
  readonly idleTimeoutMs?: number;
}

export interface PlayTelemetrySnapshot {
  readonly queuedProjectIds: readonly string[];
  readonly seenProjectIds: readonly string[];
  readonly pendingRetryCount: number;
  readonly flushedBatchCount: number;
}

/**
 * Tracks client-side session deduplication (queued vs genuinely seen), monotonic foreground
 * active-play timing, replay counts, and coalesced bounded observation batch flushes.
 */
export class PlayTelemetryTracker {
  private readonly sessionId: string;
  private readonly client: PlayFeedClient;
  private readonly clock: PlayClock;
  private readonly storage: PlayStateStorage | undefined;
  private readonly seqStorageKey: string | undefined;
  private readonly seenDwellMs: number;
  private readonly idleTimeoutMs: number;

  private readonly queuedProjects = new Set<string>();
  private readonly seenProjects = new Set<string>();
  private readonly lastSeqByProject = new Map<string, number>();
  private readonly records = new Map<string, CandidateRecord>();
  private readonly retryQueue: QueuedBatch[] = [];

  private focusedCandidateId: string | null = null;
  private visibleRatio = 1;
  private dwellTimer: unknown = null;

  private isForeground = true;
  private isPlaying = false;
  private activePlayCandidateId: string | null = null;
  private playTimerStartedAtMs: number | null = null;
  private lastActivityAtMs: number | null = null;

  private periodicTimer: unknown = null;
  private currentBatchId: string | null = null;
  private flushedBatchCount = 0;
  private destroyed = false;

  constructor(options: PlayTelemetryTrackerOptions) {
    this.sessionId = options.sessionId;
    this.client = options.client;
    this.clock = options.clock;
    this.storage = options.storage;
    this.seqStorageKey = options.seqStorageKey;
    this.seenDwellMs = Math.max(0, options.seenDwellMs ?? DEFAULT_SEEN_DWELL_MS);
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.loadPersistedSeqs();

    const periodicMs = options.periodicFlushMs ?? DEFAULT_PERIODIC_FLUSH_MS;
    if (periodicMs > 0) {
      this.periodicTimer = this.clock.setInterval(() => {
        if (this.currentBatchId && !this.destroyed) {
          void this.flush(this.currentBatchId);
        }
      }, periodicMs);
    }
  }

  setBatchId(batchId: string): void {
    this.currentBatchId = batchId;
  }

  /**
   * Clears only the current pass's queued-project dedupe set and active candidate
   * records. Preserves monotonic per-project sequence counters and already-sealed
   * retry batches across recycled/refreshed passes.
   */
  resetForFeedPass(): void {
    this.leaveCard();
    this.queuedProjects.clear();
    this.records.clear();
  }

  hydrateSeenProjects(projectIds: readonly string[]): void {
    for (const id of projectIds) {
      this.seenProjects.add(id);
    }
  }

  /**
   * Registers cards into the queued dedupe set. Prefetching or queueing a card NEVER
   * marks it as seen or counts as a view.
   */
  registerQueuedCards(cards: readonly PlayFeedCard[], batchId: string | null = this.currentBatchId): void {
    for (const card of cards) {
      this.queuedProjects.add(card.projectIdentity);
      this.ensureRecord(card, batchId);
    }
  }

  isProjectQueued(projectIdentity: string): boolean {
    return this.queuedProjects.has(projectIdentity);
  }

  isProjectSeen(projectIdentity: string): boolean {
    return this.seenProjects.has(projectIdentity);
  }

  getSeenProjectIds(): string[] {
    return [...this.seenProjects];
  }

  getActiveMs(candidateId: string): number {
    this.commitRunningPlaySlice();
    return this.records.get(candidateId)?.activeMs ?? 0;
  }

  getReplayCount(candidateId: string): number {
    return this.records.get(candidateId)?.replayCount ?? 0;
  }

  leaveCard(): void {
    this.stopActivePlay();
    this.clearDwellTimer();
    this.focusedCandidateId = null;
  }

  focusCard(card: PlayFeedCard, visibleRatio = 1): void {
    this.stopActivePlay();
    this.clearDwellTimer();

    const record = this.ensureRecord(card);
    this.focusedCandidateId = card.candidateId;
    this.visibleRatio = visibleRatio;

    if (!record.seen && this.isForeground && visibleRatio >= 0.5) {
      this.scheduleDwellTimer(record);
    }
  }

  updateVisibility(candidateId: string, visibleRatio: number): void {
    if (this.focusedCandidateId !== candidateId) return;
    this.visibleRatio = visibleRatio;
    const record = this.records.get(candidateId);
    if (!record) return;

    if (visibleRatio < 0.5) {
      this.clearDwellTimer();
      return;
    }
    if (!record.seen && this.isForeground && this.dwellTimer === null) {
      this.scheduleDwellTimer(record);
    }
  }

  markFirstInput(card: PlayFeedCard): void {
    const record = this.ensureRecord(card);
    this.clearDwellTimer();
    this.markRecordSeen(record);
    this.lastActivityAtMs = this.clock.now();
  }

  startActivePlay(card: PlayFeedCard): void {
    const record = this.ensureRecord(card);
    this.clearDwellTimer();
    this.markRecordSeen(record);

    if (this.activePlayCandidateId && this.activePlayCandidateId !== card.candidateId) {
      this.commitRunningPlaySlice();
    }

    this.focusedCandidateId = card.candidateId;
    this.activePlayCandidateId = card.candidateId;
    this.isPlaying = true;
    const now = this.clock.now();
    this.lastActivityAtMs = now;
    this.playTimerStartedAtMs = this.isForeground ? now : null;
  }

  recordActivity(): void {
    const now = this.clock.now();
    if (this.isPlaying && this.isForeground && this.playTimerStartedAtMs !== null) {
      this.commitRunningPlaySlice();
      this.playTimerStartedAtMs = now;
    } else if (this.isPlaying && this.isForeground && this.playTimerStartedAtMs === null) {
      this.playTimerStartedAtMs = now;
    }
    this.lastActivityAtMs = now;
  }

  pauseActivePlay(): void {
    this.commitRunningPlaySlice();
    this.playTimerStartedAtMs = null;
    this.isPlaying = false;
  }

  stopActivePlay(): void {
    this.commitRunningPlaySlice();
    this.playTimerStartedAtMs = null;
    this.isPlaying = false;
    this.activePlayCandidateId = null;
  }

  setForegroundState(foreground: boolean): void {
    if (this.isForeground === foreground) return;
    if (!foreground) {
      this.commitRunningPlaySlice();
      this.playTimerStartedAtMs = null;
      this.clearDwellTimer();
      this.isForeground = false;
      return;
    }

    this.isForeground = true;
    // Do NOT auto-resume gameplay timer on foreground return; game must explicitly RESUME.
    if (!this.isPlaying && this.focusedCandidateId && this.visibleRatio >= 0.5) {
      const record = this.records.get(this.focusedCandidateId);
      if (record && !record.seen) {
        this.scheduleDwellTimer(record);
      }
    }
  }

  recordReplayConfirmed(card: PlayFeedCard): void {
    const record = this.ensureRecord(card);
    this.markRecordSeen(record);
    record.replayCount += 1;
    record.dirty = true;
  }

  recordGameSignal(card: PlayFeedCard, signal: "game_over" | "error" | "context_lost"): void {
    const record = this.ensureRecord(card);
    this.stopActivePlay();
    record.gameSignal = signal;
    if (signal === "game_over") {
      record.completed = true;
      this.markRecordSeen(record);
    }
    record.dirty = true;
  }

  /**
   * Synchronously snapshots all dirty observations into immutable PlayObservationBatch
   * payloads bound to each record's batchId with strictly monotonic per-project seq.
   * Callers can safely swap passes and trigger flush() asynchronously without blocking UI.
   */
  sealPendingBatches(fallbackBatchId: string | null = this.currentBatchId): void {
    if (fallbackBatchId) {
      this.currentBatchId = fallbackBatchId;
    }
    this.commitRunningPlaySlice();

    const byBatch = new Map<string, PlayObservationItem[]>();
    let persistedSeqDirty = false;
    for (const record of this.records.values()) {
      if (!record.dirty) continue;
      // Never emit an unseen, zero-activity prefetched card without a fault signal.
      if (!record.seen && record.activeMs === 0 && record.replayCount === 0 && !record.gameSignal) {
        record.dirty = false;
        continue;
      }
      const batchId = record.batchId ?? fallbackBatchId ?? this.currentBatchId;
      if (!batchId) continue;

      const nextSeq =
        Math.max(record.lastEmittedSeq, this.lastSeqByProject.get(record.projectIdentity) ?? 0) + 1;
      record.lastEmittedSeq = nextSeq;
      this.lastSeqByProject.set(record.projectIdentity, nextSeq);
      persistedSeqDirty = true;
      record.dirty = false;

      let list = byBatch.get(batchId);
      if (!list) {
        list = [];
        byBatch.set(batchId, list);
      }
      list.push({
        candidateId: record.candidateId,
        releaseId: record.releaseId,
        projectIdentity: record.projectIdentity,
        ticket: record.ticket,
        seq: nextSeq,
        seen: record.seen,
        activeMs: record.activeMs,
        replayCount: record.replayCount,
        completed: record.completed,
        ...(record.gameSignal !== undefined ? { gameSignal: record.gameSignal } : {}),
      });
    }

    if (persistedSeqDirty) {
      this.savePersistedSeqs();
    }

    for (const [batchId, items] of byBatch.entries()) {
      for (let offset = 0; offset < items.length; offset += MAX_OBSERVATIONS_PER_BATCH) {
        const chunk = items.slice(offset, offset + MAX_OBSERVATIONS_PER_BATCH);
        const batch = PlayObservationBatchSchema.parse({
          batchId,
          sessionId: this.sessionId,
          observations: chunk,
        });
        this.enqueueRetry({ batch, attempts: 0 });
      }
    }
  }

  async flush(
    batchId: string | null = this.currentBatchId,
    options: { readonly keepalive?: boolean } = {},
  ): Promise<boolean> {
    this.sealPendingBatches(batchId);
    if (this.retryQueue.length === 0) {
      return true;
    }

    let allSucceeded = true;
    const pending = this.retryQueue.splice(0, this.retryQueue.length);
    for (const entry of pending) {
      const ok = await this.sendBatch(entry.batch, options.keepalive);
      if (!ok) {
        allSucceeded = false;
        entry.attempts += 1;
        if (entry.attempts < MAX_RETRY_ATTEMPTS) {
          this.enqueueRetry(entry);
        }
      }
    }
    return allSucceeded;
  }

  getSnapshot(): PlayTelemetrySnapshot {
    return {
      queuedProjectIds: [...this.queuedProjects],
      seenProjectIds: [...this.seenProjects],
      pendingRetryCount: this.retryQueue.length,
      flushedBatchCount: this.flushedBatchCount,
    };
  }

  destroy(): void {
    this.destroyed = true;
    this.stopActivePlay();
    this.clearDwellTimer();
    if (this.periodicTimer !== null) {
      this.clock.clearInterval(this.periodicTimer);
      this.periodicTimer = null;
    }
  }

  private ensureRecord(card: PlayFeedCard, batchId: string | null = this.currentBatchId): CandidateRecord {
    const serverFloor = card.seqFloor ?? 0;
    if (serverFloor > (this.lastSeqByProject.get(card.projectIdentity) ?? 0)) {
      this.lastSeqByProject.set(card.projectIdentity, serverFloor);
    }
    const existing = this.records.get(card.candidateId);
    if (existing) {
      if (serverFloor > existing.lastEmittedSeq) {
        existing.lastEmittedSeq = serverFloor;
      }
      return existing;
    }
    const created: CandidateRecord = {
      batchId,
      candidateId: card.candidateId,
      releaseId: card.releaseId,
      projectIdentity: card.projectIdentity,
      ticket: card.ticket,
      lastEmittedSeq: this.lastSeqByProject.get(card.projectIdentity) ?? 0,
      seen: false,
      activeMs: 0,
      replayCount: 0,
      completed: false,
      dirty: false,
    };
    this.records.set(card.candidateId, created);
    return created;
  }

  private loadPersistedSeqs(): void {
    if (!this.storage || !this.seqStorageKey) return;
    try {
      const raw = this.storage.getItem(this.seqStorageKey);
      if (!raw) return;
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      let count = 0;
      for (const [projectId, seq] of Object.entries(parsed as Record<string, unknown>)) {
        if (count >= MAX_PERSISTED_SEQ_ENTRIES) break;
        if (typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0) {
          this.lastSeqByProject.set(projectId, seq);
          count += 1;
        }
      }
    } catch {
      // Ignore malformed storage entries.
    }
  }

  private savePersistedSeqs(): void {
    if (!this.storage || !this.seqStorageKey) return;
    try {
      const entries = [...this.lastSeqByProject.entries()].slice(-MAX_PERSISTED_SEQ_ENTRIES);
      this.storage.setItem(this.seqStorageKey, JSON.stringify(Object.fromEntries(entries)));
    } catch {
      // Best-effort persistence only.
    }
  }

  private markRecordSeen(record: CandidateRecord): void {
    if (record.seen) return;
    record.seen = true;
    record.dirty = true;
    this.seenProjects.add(record.projectIdentity);
  }

  private scheduleDwellTimer(record: CandidateRecord): void {
    this.clearDwellTimer();
    if (this.seenDwellMs === 0) {
      this.markRecordSeen(record);
      return;
    }
    const targetCandidateId = record.candidateId;
    this.dwellTimer = this.clock.setTimeout(() => {
      this.dwellTimer = null;
      if (this.destroyed || !this.isForeground) return;
      if (this.focusedCandidateId !== targetCandidateId || this.visibleRatio < 0.5) return;
      const current = this.records.get(targetCandidateId);
      if (current) {
        this.markRecordSeen(current);
      }
    }, this.seenDwellMs);
  }

  private clearDwellTimer(): void {
    if (this.dwellTimer !== null) {
      this.clock.clearTimeout(this.dwellTimer);
      this.dwellTimer = null;
    }
  }

  private commitRunningPlaySlice(): void {
    if (!this.isPlaying || !this.isForeground || this.playTimerStartedAtMs === null) {
      return;
    }
    if (!this.activePlayCandidateId) return;
    const record = this.records.get(this.activePlayCandidateId);
    if (!record) return;

    const now = this.clock.now();
    const idleDeadline =
      this.lastActivityAtMs !== null ? this.lastActivityAtMs + this.idleTimeoutMs : now;
    const effectiveEnd = Math.min(now, idleDeadline);
    const delta = Math.max(0, Math.round(effectiveEnd - this.playTimerStartedAtMs));
    if (delta > 0) {
      record.activeMs += delta;
      record.dirty = true;
    }
    this.playTimerStartedAtMs = now < idleDeadline ? now : null;
  }

  private async sendBatch(batch: PlayObservationBatch, keepalive?: boolean): Promise<boolean> {
    const controller = new AbortController();
    try {
      await this.client.postObservations(batch, controller.signal, keepalive);
      this.flushedBatchCount += 1;
      return true;
    } catch {
      return false;
    }
  }

  private enqueueRetry(entry: QueuedBatch): void {
    if (this.retryQueue.length >= MAX_RETRY_QUEUE_SIZE) {
      this.retryQueue.shift();
    }
    this.retryQueue.push(entry);
  }
}
