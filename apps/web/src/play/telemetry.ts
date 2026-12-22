import {
  PlayObservationBatchSchema,
  type PlayObservationBatch,
} from "@pressmake/cloud-contract";
import type {
  PlayClock,
  PlayFeedCard,
  PlayFeedClient,
  PlayObservationItem,
} from "./types.js";

export const DEFAULT_SEEN_DWELL_MS = 600;
export const DEFAULT_PERIODIC_FLUSH_MS = 15_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
const MAX_OBSERVATIONS_PER_BATCH = 64;
const MAX_RETRY_QUEUE_SIZE = 8;
const MAX_RETRY_ATTEMPTS = 3;

interface CandidateRecord {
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
  private readonly seenDwellMs: number;
  private readonly idleTimeoutMs: number;

  private readonly queuedProjects = new Set<string>();
  private readonly seenProjects = new Set<string>();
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
    this.seenDwellMs = Math.max(0, options.seenDwellMs ?? DEFAULT_SEEN_DWELL_MS);
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);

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
   * Resets per-pass queued, seen, and active candidate records when starting a refreshed
   * or recycled feed pass. Already queued retry batches keep their own signed batchId.
   */
  resetForFeedPass(): void {
    this.leaveCard();
    this.queuedProjects.clear();
    this.seenProjects.clear();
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
  registerQueuedCards(cards: readonly PlayFeedCard[]): void {
    for (const card of cards) {
      this.queuedProjects.add(card.projectIdentity);
      this.ensureRecord(card);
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

  async flush(
    batchId: string | null = this.currentBatchId,
    options: { readonly keepalive?: boolean } = {},
  ): Promise<boolean> {
    if (!batchId) return true;
    this.currentBatchId = batchId;
    this.commitRunningPlaySlice();

    // First drain any previously failed batches in FIFO order.
    let allSucceeded = true;
    if (this.retryQueue.length > 0) {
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
    }

    const dirtyItems: PlayObservationItem[] = [];
    for (const record of this.records.values()) {
      if (!record.dirty) continue;
      // Never emit an unseen, zero-activity prefetched card without a fault signal.
      if (!record.seen && record.activeMs === 0 && record.replayCount === 0 && !record.gameSignal) {
        record.dirty = false;
        continue;
      }
      record.lastEmittedSeq += 1;
      record.dirty = false;
      dirtyItems.push({
        candidateId: record.candidateId,
        releaseId: record.releaseId,
        projectIdentity: record.projectIdentity,
        ticket: record.ticket,
        seq: record.lastEmittedSeq,
        seen: record.seen,
        activeMs: record.activeMs,
        replayCount: record.replayCount,
        completed: record.completed,
        ...(record.gameSignal !== undefined ? { gameSignal: record.gameSignal } : {}),
      });
    }

    if (dirtyItems.length === 0) {
      return allSucceeded;
    }

    for (let offset = 0; offset < dirtyItems.length; offset += MAX_OBSERVATIONS_PER_BATCH) {
      const chunk = dirtyItems.slice(offset, offset + MAX_OBSERVATIONS_PER_BATCH);
      const batch = PlayObservationBatchSchema.parse({
        batchId,
        sessionId: this.sessionId,
        observations: chunk,
      });
      const ok = await this.sendBatch(batch, options.keepalive);
      if (!ok) {
        allSucceeded = false;
        this.enqueueRetry({ batch, attempts: 1 });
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

  private ensureRecord(card: PlayFeedCard): CandidateRecord {
    const existing = this.records.get(card.candidateId);
    if (existing) return existing;
    const created: CandidateRecord = {
      candidateId: card.candidateId,
      releaseId: card.releaseId,
      projectIdentity: card.projectIdentity,
      ticket: card.ticket,
      lastEmittedSeq: 0,
      seen: false,
      activeMs: 0,
      replayCount: 0,
      completed: false,
      dirty: false,
    };
    this.records.set(card.candidateId, created);
    return created;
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
