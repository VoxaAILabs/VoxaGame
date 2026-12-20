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
   * Defaults to 1 so official verification never starves under continuous preview floods.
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
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface QueuedPreviewTask {
  readonly taskKind: "preview";
  readonly submission: BuildSubmission;
  readonly previewDeferred: Deferred<BuildTaskOutcome<PreviewBuildReceipt>>;
  readonly verifyDeferred: Deferred<BuildTaskOutcome<OfficialBuildReceipt>>;
  readonly controller: AbortController;
  readonly enqueuedAt: number;
}

interface QueuedVerifyTask {
  readonly taskKind: "official_verify";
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
  private consecutiveOfficials = 0;
  private consecutivePreviews = 0;
  private completedCount = 0;
  private failedCount = 0;
  private oomCount = 0;
  private coalescedCount = 0;
  private remountRequiredCount = 0;
  private draining = false;
  private idleWaiters: Array<() => void> = [];

  constructor(executor: BuildTaskExecutor, options: SingleSlotBuildCoordinatorOptions = {}) {
    this.executor = executor;
    this.maxConsecutiveOfficialsBeforePreview = Math.max(1, options.maxConsecutiveOfficialsBeforePreview ?? 2);
    this.maxConsecutivePreviewsBeforeVerify = Math.max(1, options.maxConsecutivePreviewsBeforeVerify ?? 1);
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

    // Optionally abort an active in-flight preview or verify for the same project.
    if (
      this.abortSupersededActivePreview &&
      this.activeTask &&
      this.activeTask.submission.projectId === submission.projectId &&
      (this.activeTask.taskKind === "preview" || this.activeTask.taskKind === "official_verify")
    ) {
      this.activeTask.controller.abort(
        new Error(`Superseded by newer preview "${submission.buildId}"`),
      );
    }

    const task: QueuedPreviewTask = {
      taskKind: "preview",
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

    // 1. Explicit official builds always have anti-starvation priority over preview floods.
    //    After `maxConsecutiveOfficialsBeforePreview` official slots, yield once if previews wait.
    if (
      hasOfficial &&
      (!hasPreview || this.consecutiveOfficials < this.maxConsecutiveOfficialsBeforePreview)
    ) {
      const task = this.dequeueOfficialRoundRobin();
      if (task) {
        this.consecutiveOfficials += 1;
        this.consecutivePreviews = 0;
        return task;
      }
    }

    // 2. Async semantic verification cannot be starved by continuous preview arrivals.
    if (
      hasVerify &&
      (!hasPreview || this.consecutivePreviews >= this.maxConsecutivePreviewsBeforeVerify)
    ) {
      const task = this.dequeueVerifyRoundRobin();
      if (task) {
        this.consecutiveOfficials = 0;
        this.consecutivePreviews = 0;
        return task;
      }
    }

    // 3. Fast native preview lane (cross-project round-robin, coalesced per project).
    if (hasPreview) {
      const task = this.dequeuePreviewRoundRobin();
      if (task) {
        this.consecutiveOfficials = 0;
        this.consecutivePreviews += 1;
        return task;
      }
    }

    // 4. Fallbacks when only one lane remains.
    if (hasOfficial) {
      const task = this.dequeueOfficialRoundRobin();
      if (task) {
        this.consecutiveOfficials += 1;
        this.consecutivePreviews = 0;
        return task;
      }
    }
    if (hasVerify) {
      const task = this.dequeueVerifyRoundRobin();
      if (task) {
        this.consecutiveOfficials = 0;
        this.consecutivePreviews = 0;
        return task;
      }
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

    this.activeTask = task;
    this.activeCount = 1;
    if (this.activeCount > this.peakConcurrency) {
      this.peakConcurrency = this.activeCount;
    }

    this.onTaskStart?.({
      taskKind: task.taskKind,
      projectId: task.submission.projectId,
      buildId: task.submission.buildId,
      revision: task.submission.revision,
      activeCount: this.activeCount,
    });

    const env = this.buildChildEnvFor(task.submission);

    try {
      if (task.taskKind === "preview") {
        await this.executePreviewTask(task, env);
      } else if (task.taskKind === "official_verify") {
        await this.executeVerifyTask(task, env);
      } else {
        await this.executeOfficialTask(task, env);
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

  private async executePreviewTask(
    task: QueuedPreviewTask,
    env: Readonly<Record<string, string>>,
  ): Promise<void> {
    const { submission } = task;
    if (task.controller.signal.aborted) {
      const latest = this.latestPreviewMetaByProject.get(submission.projectId);
      if (latest && latest.buildId !== submission.buildId) {
        const diagnostic: BuildDiagnostic = {
          code: "SUPERSEDED",
          message: `Preview "${submission.buildId}" superseded before completion by "${latest.buildId}"`,
          retryable: false,
        };
        task.previewDeferred.resolve({
          ok: false,
          status: "superseded",
          supersededByBuildId: latest.buildId,
          supersededByRevision: latest.revision,
          diagnostic,
        });
        task.verifyDeferred.resolve({
          ok: false,
          status: "superseded",
          supersededByBuildId: latest.buildId,
          supersededByRevision: latest.revision,
          diagnostic,
        });
        this.onTaskFinish?.({
          taskKind: "preview",
          projectId: submission.projectId,
          buildId: submission.buildId,
          revision: submission.revision,
          ok: false,
          diagnostic,
        });
        return;
      }
      const diagnostic = classifyBuildFailure(task.controller.signal.reason ?? new Error("Build cancelled"));
      this.failedCount += 1;
      task.previewDeferred.resolve({ ok: false, status: "cancelled", diagnostic });
      task.verifyDeferred.resolve({ ok: false, status: "cancelled", diagnostic });
      this.onTaskFinish?.({
        taskKind: "preview",
        projectId: submission.projectId,
        buildId: submission.buildId,
        revision: submission.revision,
        ok: false,
        diagnostic,
      });
      return;
    }

    try {
      const rawReceipt = await this.executor.runPreview(submission, {
        taskKind: "preview",
        signal: task.controller.signal,
        env,
      });
      // Enforce non-impersonation invariant on every preview receipt.
      const receipt: PreviewBuildReceipt = {
        ...rawReceipt,
        kind: "preview",
        official: false,
        semanticCheck: "pending",
        status: "sealed",
      };
      this.completedCount += 1;
      task.previewDeferred.resolve({ ok: true, status: "completed", receipt });
      this.onTaskFinish?.({
        taskKind: "preview",
        projectId: submission.projectId,
        buildId: submission.buildId,
        revision: submission.revision,
        ok: true,
      });

      // Check whether a newer preview arrived while this preview ran.
      const latest = this.latestPreviewMetaByProject.get(submission.projectId);
      if (latest && latest.buildId !== submission.buildId) {
        this.coalescedCount += 1;
        task.verifyDeferred.resolve({
          ok: false,
          status: "superseded",
          supersededByBuildId: latest.buildId,
          supersededByRevision: latest.revision,
          diagnostic: {
            code: "SUPERSEDED",
            message: `Follow-up verification for "${submission.buildId}" skipped because "${latest.buildId}" supersedes it`,
            retryable: false,
          },
        });
        return;
      }

      // Queue async semantic + dependency lock + official rebuild on the SAME single-slot queue.
      const verifyTask: QueuedVerifyTask = {
        taskKind: "official_verify",
        submission,
        previewReceipt: receipt,
        deferred: task.verifyDeferred,
        controller: createLinkedAbortController(submission.signal),
        enqueuedAt: Date.now(),
      };
      this.verifyByProject.set(submission.projectId, verifyTask);
      if (!this.verifyRing.includes(submission.projectId)) {
        this.verifyRing.push(submission.projectId);
      }
    } catch (error) {
      const latest = this.latestPreviewMetaByProject.get(submission.projectId);
      if (task.controller.signal.aborted && latest && latest.buildId !== submission.buildId) {
        const diagnostic: BuildDiagnostic = {
          code: "SUPERSEDED",
          message: `Active preview "${submission.buildId}" superseded by "${latest.buildId}"`,
          retryable: false,
        };
        this.coalescedCount += 1;
        task.previewDeferred.resolve({
          ok: false,
          status: "superseded",
          supersededByBuildId: latest.buildId,
          supersededByRevision: latest.revision,
          diagnostic,
        });
        task.verifyDeferred.resolve({
          ok: false,
          status: "superseded",
          supersededByBuildId: latest.buildId,
          supersededByRevision: latest.revision,
          diagnostic,
        });
        this.onTaskFinish?.({
          taskKind: "preview",
          projectId: submission.projectId,
          buildId: submission.buildId,
          revision: submission.revision,
          ok: false,
          diagnostic,
        });
        return;
      }

      const diagnostic = classifyBuildFailure(error);
      this.failedCount += 1;
      if (diagnostic.code === "OOM") this.oomCount += 1;
      const status = diagnostic.code === "CANCELLED" ? "cancelled" : "failed";
      task.previewDeferred.resolve({ ok: false, status, diagnostic });
      task.verifyDeferred.resolve({ ok: false, status, diagnostic });
      this.onTaskFinish?.({
        taskKind: "preview",
        projectId: submission.projectId,
        buildId: submission.buildId,
        revision: submission.revision,
        ok: false,
        diagnostic,
      });
    }
  }

  private async executeVerifyTask(
    task: QueuedVerifyTask,
    env: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.runOfficialPipeline(
      "official_verify",
      task.submission,
      task.controller.signal,
      env,
      task.deferred,
      task.previewReceipt,
    );
  }

  private async executeOfficialTask(
    task: QueuedOfficialTask,
    env: Readonly<Record<string, string>>,
  ): Promise<void> {
    await this.runOfficialPipeline(
      "official",
      task.submission,
      task.controller.signal,
      env,
      task.deferred,
      undefined,
    );
  }

  private async runOfficialPipeline(
    taskKind: "official" | "official_verify",
    submission: BuildSubmission,
    signal: AbortSignal,
    env: Readonly<Record<string, string>>,
    deferred: Deferred<BuildTaskOutcome<OfficialBuildReceipt>>,
    previewReceipt?: PreviewBuildReceipt,
  ): Promise<void> {
    if (signal.aborted) {
      const latest = this.latestPreviewMetaByProject.get(submission.projectId);
      if (taskKind === "official_verify" && latest && latest.buildId !== submission.buildId) {
        const diagnostic: BuildDiagnostic = {
          code: "SUPERSEDED",
          message: `Verification "${submission.buildId}" superseded by "${latest.buildId}"`,
          retryable: false,
        };
        this.coalescedCount += 1;
        deferred.resolve({
          ok: false,
          status: "superseded",
          supersededByBuildId: latest.buildId,
          supersededByRevision: latest.revision,
          diagnostic,
        });
        this.onTaskFinish?.({
          taskKind,
          projectId: submission.projectId,
          buildId: submission.buildId,
          revision: submission.revision,
          ok: false,
          diagnostic,
        });
        return;
      }
      const diagnostic = classifyBuildFailure(signal.reason ?? new Error("Build cancelled"));
      this.failedCount += 1;
      deferred.resolve({ ok: false, status: "cancelled", diagnostic });
      this.onTaskFinish?.({
        taskKind,
        projectId: submission.projectId,
        buildId: submission.buildId,
        revision: submission.revision,
        ok: false,
        diagnostic,
      });
      return;
    }

    try {
      const rawReceipt = await this.executor.runOfficial(submission, {
        taskKind,
        signal,
        env,
        ...(previewReceipt ? { previewReceipt } : {}),
      });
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
      if (receipt.remountRequired) {
        this.remountRequiredCount += 1;
      }

      if (receipt.status === "verified" && receipt.semanticCheck === "passed") {
        this.completedCount += 1;
        deferred.resolve({ ok: true, status: "completed", receipt });
        this.onTaskFinish?.({
          taskKind,
          projectId: submission.projectId,
          buildId: submission.buildId,
          revision: submission.revision,
          ok: true,
          remountRequired: receipt.remountRequired,
        });
      } else {
        this.failedCount += 1;
        const primaryDiagnostic: BuildDiagnostic = receipt.diagnostics[0] ?? {
          code: "TYPE_ERROR",
          message: "Official semantic verification rejected the build",
          retryable: false,
        };
        deferred.resolve({
          ok: false,
          status: "failed",
          diagnostic: primaryDiagnostic,
          receipt,
        });
        this.onTaskFinish?.({
          taskKind,
          projectId: submission.projectId,
          buildId: submission.buildId,
          revision: submission.revision,
          ok: false,
          remountRequired: receipt.remountRequired,
          diagnostic: primaryDiagnostic,
        });
      }
    } catch (error) {
      const latest = this.latestPreviewMetaByProject.get(submission.projectId);
      if (taskKind === "official_verify" && signal.aborted && latest && latest.buildId !== submission.buildId) {
        const diagnostic: BuildDiagnostic = {
          code: "SUPERSEDED",
          message: `Active verification "${submission.buildId}" superseded by "${latest.buildId}"`,
          retryable: false,
        };
        this.coalescedCount += 1;
        deferred.resolve({
          ok: false,
          status: "superseded",
          supersededByBuildId: latest.buildId,
          supersededByRevision: latest.revision,
          diagnostic,
        });
        this.onTaskFinish?.({
          taskKind,
          projectId: submission.projectId,
          buildId: submission.buildId,
          revision: submission.revision,
          ok: false,
          diagnostic,
        });
        return;
      }

      const diagnostic = classifyBuildFailure(error);
      this.failedCount += 1;
      if (diagnostic.code === "OOM") this.oomCount += 1;
      const status = diagnostic.code === "CANCELLED" ? "cancelled" : "failed";
      deferred.resolve({ ok: false, status, diagnostic });
      this.onTaskFinish?.({
        taskKind,
        projectId: submission.projectId,
        buildId: submission.buildId,
        revision: submission.revision,
        ok: false,
        diagnostic,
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
