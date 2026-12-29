import {
  classifyBuildFailure,
  buildIsolatedChildEnv,
  type IsolatedChildEnvOptions,
} from "./isolation.js";
import {
  DEFAULT_NATIVE_BUILD_ENV,
  reconcilePreviewAndOfficialDigest,
  type BuildDiagnostic,
  type BuildSubmission,
  type BuildTaskOutcome,
  type OfficialBuildReceipt,
  type PreviewBuildReceipt,
  type PreviewSubmissionHandle,
  type SchedulerSnapshot,
} from "./types.js";

export interface BuildTaskExecutionContext {
  readonly taskKind: "preview" | "official" | "official_verify";
  readonly signal: AbortSignal;
  readonly env: Readonly<Record<string, string>>;
  readonly previewReceipt?: PreviewBuildReceipt;
}

export interface BuildTaskExecutor {
  runPreview(
    submission: BuildSubmission,
    context: BuildTaskExecutionContext,
  ): Promise<PreviewBuildReceipt>;
  runOfficial(
    submission: BuildSubmission,
    context: BuildTaskExecutionContext,
  ): Promise<OfficialBuildReceipt>;
}

export interface SingleSlotBuildCoordinatorOptions {
  /**
   * Maximum number of consecutive explicit official builds dispatched ahead of
   * waiting previews before yielding one slot to keep previews responsive.
   * Defaults to 2 so official builds always get immediate anti-starvation priority.
   */
  readonly maxConsecutiveOfficialsBeforePreview?: number;
  /**
   * Maximum number of consecutive fast previews dispatched ahead of waiting
   * async semantic verification / official rebuild tasks before forcing a verify slot.
   * Defaults to 1. Under mixed load a waiting verification lane may also be
   * bypassed by at most the sum of the two quotas (3 slots by default).
   */
  readonly maxConsecutivePreviewsBeforeVerify?: number;
  /**
   * Abort an active preview or post-preview verify task when a newer preview
   * for the same project supersedes it. Never aborts explicit official builds.
   */
  readonly abortSupersededActivePreview?: boolean;
  /** Native esbuild child env defaults (GOMAXPROCS=1, GOMEMLIMIT=192MiB). */
  readonly nativeEnvDefaults?: {
    readonly gomaxprocs?: string;
    readonly gomemlimit?: string;
  };
  /** Optional lifecycle hooks for telemetry and deterministic testing. */
  readonly onTaskStart?: (info: {
    readonly taskKind: "preview" | "official" | "official_verify";
    readonly projectId: string;
    readonly buildId: string;
    readonly revision: number;
    readonly activeCount: number;
  }) => void;
  readonly onTaskFinish?: (info: {
    readonly taskKind: "preview" | "official" | "official_verify";
    readonly projectId: string;
    readonly buildId: string;
    readonly revision: number;
    readonly ok: boolean;
    readonly remountRequired?: boolean;
    readonly diagnostic?: BuildDiagnostic;
  }) => void;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // The caller may await only one of a preview's two handles. Both still reject
  // on preflight errors, even if the second handle is never observed.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function observe(notify: () => void): void {
  try {
    // A void callback can still return a rejected promise. Never wait for telemetry.
    void Promise.resolve(notify()).catch(() => {});
  } catch {
    // A synchronous observer failure must not affect the build either.
  }
}

function failureDiagnostic(error: unknown): BuildDiagnostic {
  try {
    return classifyBuildFailure(error);
  } catch {
    // Arbitrary thrown values can fail even String(error). Still settle the task.
    return { code: "UNKNOWN", message: "Unknown build error", retryable: false };
  }
}

interface QueuedPreviewTask {
  readonly taskKind: "preview";
  readonly seq: number;
  readonly submission: BuildSubmission;
  readonly previewDeferred: Deferred<BuildTaskOutcome<PreviewBuildReceipt>>;
  readonly verifyDeferred: Deferred<BuildTaskOutcome<OfficialBuildReceipt>>;
  readonly controller: AbortController;
  readonly enqueuedAt: number;
}

interface QueuedVerifyTask {
  readonly taskKind: "official_verify";
  readonly seq: number;
  readonly submission: BuildSubmission;
  readonly previewReceipt: PreviewBuildReceipt;
  readonly deferred: Deferred<BuildTaskOutcome<OfficialBuildReceipt>>;
  readonly controller: AbortController;
  readonly enqueuedAt: number;
}

interface QueuedOfficialTask {
  readonly taskKind: "official";
  readonly submission: BuildSubmission;
  readonly deferred: Deferred<BuildTaskOutcome<OfficialBuildReceipt>>;
  readonly controller: AbortController;
  readonly enqueuedAt: number;
}

type AnyQueuedTask = QueuedPreviewTask | QueuedVerifyTask | QueuedOfficialTask;
type Failure = Extract<BuildTaskOutcome<OfficialBuildReceipt>, { ok: false }>;

/**
 * Per-host single-slot heavy-task build coordinator.
 *
 * Guarantees:
 * 1. Strict single-slot mutual exclusion (`activeCount <= 1`) across fast native
 *    esbuild previews, async semantic+official verifications, and explicit official builds.
 * 2. Fast previews emit immediate `preview` receipts (`semanticCheck: "pending"`,
 *    `official: false`) and schedule async semantic check + dependency lock +
 *    official rebuild on the same heavy queue.
 * 3. Same-project preview (and stale verify) coalescing keeps only the latest revision.
 * 4. Cross-project round-robin fairness prevents one project from monopolizing the node.
 * 5. Official build anti-starvation prevents preview floods from starving official
 *    builds or async semantic verification.
 * 6. Any build crash or OOM is isolated cleanly into a structured diagnostic and
 *    releases the slot without crashing the coordinator or starving other projects.
 */
export class SingleSlotBuildCoordinator {
  private readonly executor: BuildTaskExecutor;
  private readonly maxConsecutiveOfficialsBeforePreview: number;
  private readonly maxConsecutivePreviewsBeforeVerify: number;
  private readonly abortSupersededActivePreview: boolean;
  private readonly gomaxprocs: string;
  private readonly gomemlimit: string;
  private readonly onTaskStart: SingleSlotBuildCoordinatorOptions["onTaskStart"];
  private readonly onTaskFinish: SingleSlotBuildCoordinatorOptions["onTaskFinish"];

  // Round-robin project queues per lane (strict single-slot dispatch).
  private readonly officialByProject = new Map<string, QueuedOfficialTask[]>();
  private readonly officialRing: string[] = [];

  private readonly previewByProject = new Map<string, QueuedPreviewTask>();
  private readonly previewRing: string[] = [];

  private readonly verifyByProject = new Map<string, QueuedVerifyTask>();
  private readonly verifyRing: string[] = [];

  // Latest preview revision per project so late/superseded previews never schedule stale verifies.
  private readonly latestPreviewMetaByProject = new Map<
    string,
    { readonly buildId: string; readonly revision: number; readonly seq: number }
  >();
  private submissionSeq = 0;

  private activeTask: AnyQueuedTask | null = null;
  private activeCount = 0;
  private peakConcurrency = 0;
  private officialsSincePreview = 0;
  private consecutivePreviews = 0;
  private verifyWaitSlots = 0;
  private completedCount = 0;
  private failedCount = 0;
  private oomCount = 0;
  private coalescedCount = 0;
  private remountRequiredCount = 0;
  private draining = false;
  private idleWaiters: Array<() => void> = [];

  constructor(executor: BuildTaskExecutor, options: SingleSlotBuildCoordinatorOptions = {}) {
    this.executor = executor;
    const quota = (value: number | undefined, fallback: number) =>
      value !== undefined && Number.isSafeInteger(value) ? Math.max(1, value) : fallback;
    this.maxConsecutiveOfficialsBeforePreview = quota(options.maxConsecutiveOfficialsBeforePreview, 2);
    this.maxConsecutivePreviewsBeforeVerify = quota(options.maxConsecutivePreviewsBeforeVerify, 1);
    this.abortSupersededActivePreview = options.abortSupersededActivePreview ?? true;
    this.gomaxprocs = options.nativeEnvDefaults?.gomaxprocs ?? DEFAULT_NATIVE_BUILD_ENV.GOMAXPROCS;
    this.gomemlimit = options.nativeEnvDefaults?.gomemlimit ?? DEFAULT_NATIVE_BUILD_ENV.GOMEMLIMIT;
    this.onTaskStart = options.onTaskStart;
    this.onTaskFinish = options.onTaskFinish;
  }

  /**
   * Submits a fast native esbuild preview build. Immediately coalesces any
   * superseded queued preview or queued verify task for the same project.
   * Upon preview completion, automatically schedules async semantic + official
   * verification on the same single-slot heavy queue.
   */
  enqueuePreview(submission: BuildSubmission): PreviewSubmissionHandle {
    const seq = ++this.submissionSeq;
    this.latestPreviewMetaByProject.set(submission.projectId, {
      buildId: submission.buildId,
      revision: submission.revision,
      seq,
    });

    const supersededDiagnostic = (reason: string): BuildDiagnostic => ({
      code: "SUPERSEDED",
      message: reason,
      retryable: false,
    });

    // Coalesce any queued preview for the same project.
    const existingPreview = this.previewByProject.get(submission.projectId);
    if (existingPreview) {
      this.coalescedCount += 1;
      const outcome: BuildTaskOutcome<PreviewBuildReceipt> = {
        ok: false,
        status: "superseded",
        supersededByBuildId: submission.buildId,
        supersededByRevision: submission.revision,
        diagnostic: supersededDiagnostic(
          `Preview build "${existingPreview.submission.buildId}" superseded by "${submission.buildId}" (rev ${submission.revision})`,
        ),
      };
      existingPreview.previewDeferred.resolve(outcome);
      existingPreview.verifyDeferred.resolve({
        ok: false,
        status: "superseded",
        supersededByBuildId: submission.buildId,
        supersededByRevision: submission.revision,
        diagnostic: supersededDiagnostic(
          `Follow-up verification for "${existingPreview.submission.buildId}" superseded by "${submission.buildId}"`,
        ),
      });
    }

    // Coalesce any stale queued post-preview verify for the same project.
    const existingVerify = this.verifyByProject.get(submission.projectId);
    if (existingVerify) {
      this.coalescedCount += 1;
      this.verifyByProject.delete(submission.projectId);
      removeFromRing(this.verifyRing, submission.projectId);
      if (!this.verifyRing.length) this.verifyWaitSlots = 0;
      existingVerify.deferred.resolve({
        ok: false,
        status: "superseded",
        supersededByBuildId: submission.buildId,
        supersededByRevision: submission.revision,
        diagnostic: supersededDiagnostic(
          `Queued semantic verification "${existingVerify.submission.buildId}" superseded by "${submission.buildId}"`,
        ),
      });
    }

    const task: QueuedPreviewTask = {
      taskKind: "preview",
      seq,
      submission,
      previewDeferred: createDeferred<BuildTaskOutcome<PreviewBuildReceipt>>(),
      verifyDeferred: createDeferred<BuildTaskOutcome<OfficialBuildReceipt>>(),
      controller: createLinkedAbortController(submission.signal),
      enqueuedAt: Date.now(),
    };

    this.previewByProject.set(submission.projectId, task);
    if (!this.previewRing.includes(submission.projectId)) {
      this.previewRing.push(submission.projectId);
    }

    // Install the replacement before abort listeners can enqueue another revision.
    if (
      this.abortSupersededActivePreview &&
      this.activeTask &&
      this.activeTask.submission.projectId === submission.projectId &&
      this.activeTask.taskKind !== "official"
    ) {
      this.activeTask.controller.abort(
        new Error(`Superseded by newer preview "${submission.buildId}"`),
      );
    }

    this.scheduleDrain();
    return {
      buildId: submission.buildId,
      projectId: submission.projectId,
      revision: submission.revision,
      preview: task.previewDeferred.promise,
      officialVerification: task.verifyDeferred.promise,
    };
  }

  /**
   * Submits an explicit official / formal build (e.g. publish or formal check).
   * Official builds are never coalesced away by previews and receive strict
   * anti-starvation scheduling with cross-project round-robin fairness.
   */
  enqueueOfficial(submission: BuildSubmission): Promise<BuildTaskOutcome<OfficialBuildReceipt>> {
    const task: QueuedOfficialTask = {
      taskKind: "official",
      submission,
      deferred: createDeferred<BuildTaskOutcome<OfficialBuildReceipt>>(),
      controller: createLinkedAbortController(submission.signal),
      enqueuedAt: Date.now(),
    };

    let list = this.officialByProject.get(submission.projectId);
    if (!list) {
      list = [];
      this.officialByProject.set(submission.projectId, list);
    }
    list.push(task);
    if (!this.officialRing.includes(submission.projectId)) {
      this.officialRing.push(submission.projectId);
    }

    this.scheduleDrain();
    return task.deferred.promise;
  }

  /** Returns a live snapshot of concurrency, queues, coalescing, failures, and remount counts. */
  getSnapshot(): SchedulerSnapshot {
    let queuedOfficialCount = 0;
    for (const list of this.officialByProject.values()) {
      queuedOfficialCount += list.length;
    }
    return {
      activeCount: this.activeCount,
      peakConcurrency: this.peakConcurrency,
      queuedOfficialCount,
      queuedVerifyCount: this.verifyByProject.size,
      queuedPreviewCount: this.previewByProject.size,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
      oomCount: this.oomCount,
      coalescedCount: this.coalescedCount,
      remountRequiredCount: this.remountRequiredCount,
    };
  }

  /** Resolves once the single heavy slot and all three queues are completely empty. */
  waitForIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private isIdle(): boolean {
    return (
      this.activeCount === 0 &&
      this.officialRing.length === 0 &&
      this.verifyRing.length === 0 &&
      this.previewRing.length === 0
    );
  }

  private notifyIdleIfReady(): void {
    if (!this.isIdle() || this.idleWaiters.length === 0) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }

  private scheduleDrain(): void {
    if (this.draining || this.activeCount > 0) return;
    this.draining = true;
    queueMicrotask(() => {
      this.draining = false;
      void this.drainNext();
    });
  }

  private pickNextTask(): AnyQueuedTask | null {
    const hasOfficial = this.officialRing.length > 0;
    const hasVerify = this.verifyRing.length > 0;
    const hasPreview = this.previewRing.length > 0;

    // Count all bypasses while the verification lane is nonempty. A verify
    // serves the oldest project, then starts a fresh quota for the next one.
    if (hasVerify && (
      this.verifyWaitSlots >= this.maxConsecutiveOfficialsBeforePreview + this.maxConsecutivePreviewsBeforeVerify ||
      this.consecutivePreviews >= this.maxConsecutivePreviewsBeforeVerify ||
      (!hasOfficial && !hasPreview)
    )) {
      this.verifyWaitSlots = 0;
      this.consecutivePreviews = 0;
      // Keep the official count across verification so a due preview stays due.
      return this.dequeueVerifyRoundRobin();
    }

    this.verifyWaitSlots = hasVerify ? this.verifyWaitSlots + 1 : 0;
    if (hasOfficial && (!hasPreview || this.officialsSincePreview < this.maxConsecutiveOfficialsBeforePreview)) {
      this.officialsSincePreview++;
      this.consecutivePreviews = 0;
      return this.dequeueOfficialRoundRobin();
    }
    if (hasPreview) {
      this.officialsSincePreview = 0;
      this.consecutivePreviews++;
      return this.dequeuePreviewRoundRobin();
    }
    return null;
  }

  private dequeueOfficialRoundRobin(): QueuedOfficialTask | null {
    while (this.officialRing.length > 0) {
      const projectId = this.officialRing.shift()!;
      const list = this.officialByProject.get(projectId);
      if (!list || list.length === 0) {
        this.officialByProject.delete(projectId);
        continue;
      }
      const next = list.shift()!;
      if (list.length > 0) {
        // Rotate project to the back of the ring for cross-project fairness.
        this.officialRing.push(projectId);
      } else {
        this.officialByProject.delete(projectId);
      }
      return next;
    }
    return null;
  }

  private dequeuePreviewRoundRobin(): QueuedPreviewTask | null {
    while (this.previewRing.length > 0) {
      const projectId = this.previewRing.shift()!;
      const task = this.previewByProject.get(projectId);
      if (!task) continue;
      this.previewByProject.delete(projectId);
      return task;
    }
    return null;
  }

  private dequeueVerifyRoundRobin(): QueuedVerifyTask | null {
    while (this.verifyRing.length > 0) {
      const projectId = this.verifyRing.shift()!;
      const task = this.verifyByProject.get(projectId);
      if (!task) continue;
      this.verifyByProject.delete(projectId);
      return task;
    }
    return null;
  }

  private buildChildEnvFor(submission: BuildSubmission): Readonly<Record<string, string>> {
    const envOptions: IsolatedChildEnvOptions = {
      tmpDir: submission.tmpDir ?? `/tmp/voxa-build-${submission.buildId}`,
      gomaxprocs: this.gomaxprocs,
      gomemlimit: this.gomemlimit,
    };
    return buildIsolatedChildEnv(envOptions);
  }

  private async drainNext(): Promise<void> {
    if (this.activeCount > 0) return;
    const task = this.pickNextTask();
    if (!task) {
      this.notifyIdleIfReady();
      return;
    }

    let preflight = true;
    this.activeTask = task;
    this.activeCount = 1;
    try {
      this.peakConcurrency = Math.max(this.peakConcurrency, this.activeCount);
      const { taskKind, submission, controller } = task;
      const { projectId, buildId, revision } = submission;
      observe(() => this.onTaskStart?.({ taskKind, projectId, buildId, revision, activeCount: this.activeCount }));

      if (this.stopIfInvalidated(task)) return;
      const env = await this.buildChildEnvFor(submission);
      preflight = false;
      if (this.stopIfInvalidated(task)) return;

      const signal = controller.signal;
      if (task.taskKind === "preview") {
        const receipt = await this.executor.runPreview(submission, { taskKind, signal, env });
        if (this.stopIfInvalidated(task)) return;
        this.completePreview(task, receipt);
      } else {
        const receipt = await this.executor.runOfficial(submission, {
          taskKind, signal, env,
          ...(task.taskKind === "official_verify" ? { previewReceipt: task.previewReceipt } : {}),
        });
        if (this.stopIfInvalidated(task)) return;
        this.completeOfficial(task, receipt);
      }
    } catch (error) {
      if (this.stopIfInvalidated(task)) return;
      const diagnostic = failureDiagnostic(error);
      if (preflight) {
        // Invalid input/setup rejects every attached handle. Executor failures
        // continue to use the structured BuildTaskOutcome contract.
        if (task.taskKind === "preview") {
          task.previewDeferred.reject(error);
          task.verifyDeferred.reject(error);
        } else {
          task.deferred.reject(error);
        }
        this.failedCount++;
        this.notifyFinish(task, { ok: false, diagnostic });
      } else {
        const status = diagnostic.code === "CANCELLED" ? "cancelled" : "failed";
        this.failTask(task, { ok: false, status, diagnostic });
      }
    } finally {
      this.activeTask = null;
      this.activeCount = 0;
      if (this.isIdle()) {
        this.notifyIdleIfReady();
      } else {
        this.scheduleDrain();
      }
    }
  }

  private notifyFinish(
    task: AnyQueuedTask,
    result: { ok: boolean; diagnostic?: BuildDiagnostic; remountRequired?: boolean },
  ): void {
    observe(() => {
      const { projectId, buildId, revision } = task.submission;
      return this.onTaskFinish?.({ taskKind: task.taskKind, projectId, buildId, revision, ...result });
    });
  }

  private failTask(task: AnyQueuedTask, outcome: Failure): void {
    // Count one terminal outcome per dispatched task, even for two preview handles.
    if (outcome.status === "superseded") this.coalescedCount++;
    else this.failedCount++;
    if (outcome.diagnostic.code === "OOM") this.oomCount++;
    if (task.taskKind === "preview") {
      task.previewDeferred.resolve(outcome);
      task.verifyDeferred.resolve(outcome);
    } else {
      task.deferred.resolve(outcome);
    }
    this.notifyFinish(task, {
      ok: false,
      diagnostic: outcome.diagnostic,
      ...("receipt" in outcome && outcome.receipt ? { remountRequired: outcome.receipt.remountRequired } : {}),
    });
  }

  private stopIfInvalidated(task: AnyQueuedTask): boolean {
    if (task.taskKind !== "official") {
      const latest = this.latestPreviewMetaByProject.get(task.submission.projectId);
      if (latest && latest.seq !== task.seq) {
        this.failTask(task, {
          ok: false,
          status: "superseded",
          supersededByBuildId: latest.buildId,
          supersededByRevision: latest.revision,
          diagnostic: {
            code: "SUPERSEDED",
            message: `Build "${task.submission.buildId}" superseded by "${latest.buildId}"`,
            retryable: false,
          },
        });
        return true;
      }
    }
    const { signal } = task.controller;
    if (!signal.aborted) return false;
    this.failTask(task, {
      ok: false,
      status: "cancelled",
      diagnostic: {
        code: "CANCELLED",
        message: signal.reason instanceof Error ? signal.reason.message : "Build cancelled",
        retryable: false,
      },
    });
    return true;
  }

  private completePreview(task: QueuedPreviewTask, rawReceipt: PreviewBuildReceipt): void {
    const { submission } = task;
    const receipt: PreviewBuildReceipt = {
      ...rawReceipt,
      kind: "preview",
      official: false,
      semanticCheck: "pending",
      status: "sealed",
    };

    // Queue verification before notifying observers so a reentrant submission
    // can coalesce it just like any other queued verification.
    this.verifyByProject.set(submission.projectId, {
      taskKind: "official_verify",
      seq: task.seq,
      submission,
      previewReceipt: receipt,
      deferred: task.verifyDeferred,
      controller: task.controller,
      enqueuedAt: Date.now(),
    });
    this.verifyRing.push(submission.projectId);
    this.completedCount++;
    task.previewDeferred.resolve({ ok: true, status: "completed", receipt });
    this.notifyFinish(task, { ok: true });
  }

  private completeOfficial(task: QueuedOfficialTask | QueuedVerifyTask, rawReceipt: OfficialBuildReceipt): void {
    const previewReceipt = task.taskKind === "official_verify" ? task.previewReceipt : undefined;
    const reconciliation = reconcilePreviewAndOfficialDigest({
      ...(previewReceipt ? { previewArtifactDigest: previewReceipt.artifactDigest } : {}),
      officialArtifactDigest: rawReceipt.artifactDigest,
      semanticCheckPassed: rawReceipt.semanticCheck === "passed" && rawReceipt.status === "verified",
    });
    const receipt: OfficialBuildReceipt = {
      ...rawReceipt,
      kind: "official",
      official: true,
      studioBuildKind: "formal",
      ...(previewReceipt
        ? {
            previewBuildId: previewReceipt.buildId,
            previewArtifactDigest: previewReceipt.artifactDigest,
          }
        : {}),
      remountRequired: rawReceipt.remountRequired || reconciliation.remountRequired,
      ...(reconciliation.remountReason
        ? { remountReason: rawReceipt.remountReason ?? reconciliation.remountReason }
        : rawReceipt.remountReason
          ? { remountReason: rawReceipt.remountReason }
          : {}),
    };
    if (receipt.remountRequired) this.remountRequiredCount++;

    if (receipt.status === "verified" && receipt.semanticCheck === "passed") {
      this.completedCount++;
      task.deferred.resolve({ ok: true, status: "completed", receipt });
      this.notifyFinish(task, { ok: true, remountRequired: receipt.remountRequired });
    } else {
      this.failTask(task, {
        ok: false,
        status: "failed",
        diagnostic: receipt.diagnostics[0] ?? {
          code: "TYPE_ERROR",
          message: "Official semantic verification rejected the build",
          retryable: false,
        },
        receipt,
      });
    }
  }
}

function removeFromRing(ring: string[], projectId: string): void {
  const index = ring.indexOf(projectId);
  if (index >= 0) ring.splice(index, 1);
}

function createLinkedAbortController(parentSignal?: AbortSignal): AbortController {
  const controller = new AbortController();
  if (!parentSignal) return controller;
  if (parentSignal.aborted) {
    controller.abort(parentSignal.reason);
    return controller;
  }
  parentSignal.addEventListener(
    "abort",
    () => {
      controller.abort(parentSignal.reason);
    },
    { once: true },
  );
  return controller;
}
