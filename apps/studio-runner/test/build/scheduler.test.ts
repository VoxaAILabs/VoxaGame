import { describe, expect, it, vi } from "vitest";
import * as isolation from "../../src/build/isolation.js";
import {
  DEFAULT_NATIVE_BUILD_ENV,
  SingleSlotBuildCoordinator,
  assertOfficialBuildReceipt,
  isOfficialBuildReceipt,
  reconcilePreviewAndOfficialDigest,
  toStudioBuildRecord,
  type BuildSubmission,
  type BuildTaskExecutionContext,
  type BuildTaskExecutor,
  type OfficialBuildReceipt,
  type PreviewBuildReceipt,
} from "../../src/build/index.js";

const DIGEST_A = "a".repeat(64);
const DIGEST_B = "b".repeat(64);
const DIGEST_C = "c".repeat(64);
const DIGEST_D = "d".repeat(64);
const DIGEST_E = "e".repeat(64);
const DIGEST_F = "f".repeat(64);
const LABEL_A = "a".repeat(52);
const LABEL_B = "b".repeat(52);

function makeSubmission(overrides: Partial<BuildSubmission> = {}): BuildSubmission {
  const buildId = overrides.buildId ?? "build_01";
  const projectId = overrides.projectId ?? "proj_a";
  return {
    buildId,
    projectId,
    revision: overrides.revision ?? 1,
    jobId: overrides.jobId ?? `job_${buildId}`,
    engine: overrides.engine ?? "three-3d",
    toolchainDigest: DIGEST_A,
    sourceManifestDigest: DIGEST_B,
    compilerDigest: DIGEST_C,
    dependencyLock: DIGEST_D,
    runtimeVersion: "three-3d@0.1.0+three-runtime@0.1.0+game-sdk@0.1.0",
    overlayDigest: DIGEST_E,
    publishConfigDigest: DIGEST_F,
    policyVersion: "v1",
    inputDir: `/tmp/in-${buildId}`,
    outDir: `/tmp/out-${buildId}`,
    tmpDir: `/tmp/tmp-${buildId}`,
    ...overrides,
  };
}

function makePreviewReceipt(
  submission: BuildSubmission,
  artifactDigest: string = DIGEST_A,
): PreviewBuildReceipt {
  return {
    buildId: submission.buildId,
    projectId: submission.projectId,
    revision: submission.revision,
    jobId: submission.jobId,
    engine: submission.engine,
    sourceManifestDigest: submission.sourceManifestDigest,
    compilerDigest: submission.compilerDigest,
    dependencyLock: submission.dependencyLock,
    runtimeVersion: submission.runtimeVersion,
    overlayDigest: submission.overlayDigest,
    publishConfigDigest: submission.publishConfigDigest,
    policyVersion: submission.policyVersion,
    kind: "preview",
    official: false,
    semanticCheck: "pending",
    status: "sealed",
    artifactDigest,
    artifactDigestLabel: LABEL_A,
    outDir: submission.outDir,
    durationMs: 12,
    bundleDurationMs: 10,
    warnings: [],
    issuedAt: "2026-12-20T12:00:00.000Z",
  };
}

function makeOfficialReceipt(
  submission: BuildSubmission,
  options: {
    artifactDigest?: string | null;
    semanticCheck?: "passed" | "failed";
    status?: "verified" | "rejected";
    previewReceipt?: PreviewBuildReceipt;
  } = {},
): OfficialBuildReceipt {
  const artifactDigest = options.artifactDigest === undefined ? DIGEST_A : options.artifactDigest;
  const semanticCheck = options.semanticCheck ?? "passed";
  const status = options.status ?? "verified";
  return {
    buildId: submission.buildId,
    projectId: submission.projectId,
    revision: submission.revision,
    jobId: submission.jobId,
    engine: submission.engine,
    sourceManifestDigest: submission.sourceManifestDigest,
    compilerDigest: submission.compilerDigest,
    dependencyLock: submission.dependencyLock,
    runtimeVersion: submission.runtimeVersion,
    overlayDigest: submission.overlayDigest,
    publishConfigDigest: submission.publishConfigDigest,
    policyVersion: submission.policyVersion,
    kind: "official",
    official: true,
    studioBuildKind: "formal",
    semanticCheck,
    status,
    artifactDigest,
    ...(artifactDigest ? { artifactDigestLabel: LABEL_B } : {}),
    outDir: submission.officialOutDir ?? submission.outDir,
    ...(options.previewReceipt
      ? {
          previewBuildId: options.previewReceipt.buildId,
          previewArtifactDigest: options.previewReceipt.artifactDigest,
        }
      : {}),
    remountRequired: false,
    diagnostics:
      status === "rejected"
        ? [{ code: "TYPE_ERROR", message: "TS2345: Type mismatch", retryable: false }]
        : [],
    durationMs: 40,
    bundleDurationMs: 12,
    warnings: [],
    issuedAt: "2026-12-20T12:00:01.000Z",
  };
}

function createGate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("SingleSlotBuildCoordinator", () => {
  const immediate: BuildTaskExecutor = {
    async runPreview(submission) { return makePreviewReceipt(submission); },
    async runOfficial(submission) { return makeOfficialReceipt(submission); },
  };

  it("rejects invalid preflight, drains the next official and leaks no rejection", async () => {
    const unhandled: unknown[] = [];
    const record = (error: unknown) => unhandled.push(error);
    process.on("unhandledRejection", record);
    try {
      const executed: string[] = [];
      const coordinator = new SingleSlotBuildCoordinator({
        ...immediate,
        async runOfficial(submission) {
          executed.push(submission.buildId);
          return makeOfficialReceipt(submission);
        },
      });
      const a = coordinator.enqueueOfficial(makeSubmission({ buildId: "A", tmpDir: "relative" }));
      const b = coordinator.enqueueOfficial(makeSubmission({ buildId: "B" }));
      const results = Promise.allSettled([a, b]);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
      expect(coordinator.getSnapshot()).toMatchObject({
        activeCount: 0, queuedOfficialCount: 0, completedCount: 1, failedCount: 1,
      });
      expect(executed).toEqual(["B"]);
      expect(await results).toMatchObject([
        { status: "rejected", reason: { message: expect.stringMatching(/absolute path/) } },
        { status: "fulfilled", value: { status: "completed" } },
      ]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });

  it("rejects both preview handles on asynchronous preflight failure and releases idle waiters", async () => {
    const env = vi.spyOn(isolation, "buildIsolatedChildEnv").mockRejectedValueOnce(new Error("preflight"));
    try {
      const coordinator = new SingleSlotBuildCoordinator(immediate);
      const handle = coordinator.enqueuePreview(makeSubmission());
      const results = await Promise.allSettled([handle.preview, handle.officialVerification]);
      await coordinator.waitForIdle();
      for (const result of results) {
        expect(result).toMatchObject({ status: "rejected", reason: { message: "preflight" } });
      }
      expect(coordinator.getSnapshot()).toMatchObject({ activeCount: 0, failedCount: 1 });
    } finally {
      env.mockRestore();
    }
  });

  it("rejects with the original preflight error even if it cannot be converted to a diagnostic string", async () => {
    const reason = Object.create(null);
    const submission = makeSubmission();
    Object.defineProperty(submission, "tmpDir", { get() { throw reason; } });
    const coordinator = new SingleSlotBuildCoordinator(immediate);
    const results = Promise.allSettled([coordinator.enqueueOfficial(submission)]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(coordinator.getSnapshot()).toMatchObject({ activeCount: 0, failedCount: 1 });
    const [result] = await results;
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.reason).toBe(reason);
  });

  it("isolates throwing and rejecting observers from work, outcomes and accounting", async () => {
    const starts = vi.fn()
      .mockImplementationOnce(() => { throw new Error("start"); })
      .mockRejectedValueOnce(new Error("async start"));
    const finishes = vi.fn()
      .mockRejectedValueOnce(new Error("async finish"))
      .mockImplementationOnce(() => { throw new Error("finish"); });
    const coordinator = new SingleSlotBuildCoordinator(immediate, {
      onTaskStart: starts, onTaskFinish: finishes,
    });
    const handle = coordinator.enqueuePreview(makeSubmission());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(coordinator.getSnapshot()).toMatchObject({ activeCount: 0, completedCount: 2, failedCount: 0 });
    expect(starts).toHaveBeenCalledTimes(2);
    expect(finishes).toHaveBeenCalledTimes(2);
    expect((await handle.preview).ok).toBe(true);
    expect((await handle.officialVerification).ok).toBe(true);
  });

  it("bounds verification gaps with 8 previews and 16 officials competing for the slot", async () => {
    const order: string[] = [];
    const coordinator = new SingleSlotBuildCoordinator(immediate, {
      onTaskStart: ({ taskKind }) => order.push(taskKind),
    });
    const previews = Array.from({ length: 8 }, (_, i) =>
      coordinator.enqueuePreview(makeSubmission({ buildId: `p${i}`, projectId: `p${i}` })));
    const officials = Array.from({ length: 16 }, (_, i) =>
      coordinator.enqueueOfficial(makeSubmission({ buildId: `o${i}`, projectId: `o${i}` })));
    await Promise.all([...officials, ...previews.flatMap((h) => [h.preview, h.officialVerification])]);
    expect(order).toHaveLength(32);
    expect(order.slice(0, 3)).toEqual(["official", "official", "preview"]);
    let pending = 0;
    let skipped = 0;
    for (const kind of order) {
      if (kind === "official_verify") {
        pending--;
        skipped = 0;
      } else {
        if (pending) expect(++skipped).toBeLessThanOrEqual(3);
        if (kind === "preview") pending++;
      }
    }
    expect(pending).toBe(0);
  });

  it.each(["official", "preview", "official_verify"] as const)(
    "withholds a late %s success when the executor ignores abort", async (kind) => {
      const signal = new AbortController();
      const started = createGate();
      const resume = createGate();
      const finish = vi.fn();
      const pause = async (ctx: BuildTaskExecutionContext) => {
        if (ctx.taskKind !== kind) return;
        started.release();
        await resume.promise;
      };
      const coordinator = new SingleSlotBuildCoordinator({
        async runPreview(s, ctx) { await pause(ctx); return makePreviewReceipt(s); },
        async runOfficial(s, ctx) { await pause(ctx); return makeOfficialReceipt(s, { artifactDigest: DIGEST_B }); },
      }, { onTaskFinish: finish });
      const submission = makeSubmission({ signal: signal.signal });
      const handle = kind === "official" ? null : coordinator.enqueuePreview(submission);
      const outcome = handle ? handle.officialVerification : coordinator.enqueueOfficial(submission);
      await started.promise;
      signal.abort(new Error("withdrawn"));
      resume.release();
      await coordinator.waitForIdle();
      const cancelled = { ok: false, status: "cancelled", diagnostic: { code: "CANCELLED" } };
      expect(await outcome).toMatchObject(cancelled);
      if (kind === "preview") expect(await handle!.preview).toMatchObject(cancelled);
      expect(finish).toHaveBeenLastCalledWith(expect.objectContaining({ taskKind: kind, ok: false }));
      expect(coordinator.getSnapshot()).toMatchObject({
        activeCount: 0, completedCount: kind === "official_verify" ? 1 : 0, failedCount: 1, remountRequiredCount: 0,
      });
    },
  );

  it.each(["preview", "official_verify"] as const)(
    "supersedes a running %s even when active abort is disabled and the build ID is reused", async (kind) => {
      const started = createGate();
      const resume = createGate();
      const coordinator = new SingleSlotBuildCoordinator({
        async runPreview(s) {
          if (s.revision === 1 && kind === "preview") { started.release(); await resume.promise; }
          return makePreviewReceipt(s);
        },
        async runOfficial(s) {
          if (s.revision === 1 && kind === "official_verify") { started.release(); await resume.promise; }
          return makeOfficialReceipt(s);
        },
      }, { abortSupersededActivePreview: false });
      const first = coordinator.enqueuePreview(makeSubmission());
      await started.promise;
      const second = coordinator.enqueuePreview(makeSubmission({ revision: 2 }));
      resume.release();
      await coordinator.waitForIdle();
      const stale = { ok: false, status: "superseded", supersededByRevision: 2 };
      if (kind === "preview") expect(await first.preview).toMatchObject(stale);
      expect(await first.officialVerification).toMatchObject(stale);
      expect((await second.officialVerification).ok).toBe(true);
      expect(coordinator.getSnapshot().coalescedCount).toBe(1);
    },
  );

  it("enforces strict single-slot mutual exclusion and injects GOMAXPROCS=1 and GOMEMLIMIT=192MiB defaults", async () => {
    let activeNow = 0;
    let observedMaxActive = 0;
    const seenEnvs: Array<Readonly<Record<string, string>>> = [];

    const executor: BuildTaskExecutor = {
      async runPreview(submission, ctx) {
        activeNow += 1;
        observedMaxActive = Math.max(observedMaxActive, activeNow);
        seenEnvs.push(ctx.env);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeNow -= 1;
        return makePreviewReceipt(submission, DIGEST_A);
      },
      async runOfficial(submission, ctx) {
        activeNow += 1;
        observedMaxActive = Math.max(observedMaxActive, activeNow);
        seenEnvs.push(ctx.env);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeNow -= 1;
        return makeOfficialReceipt(submission, {
          artifactDigest: DIGEST_A,
          ...(ctx.previewReceipt ? { previewReceipt: ctx.previewReceipt } : {}),
        });
      },
    };

    const coordinator = new SingleSlotBuildCoordinator(executor);
    const p1 = coordinator.enqueuePreview(makeSubmission({ buildId: "p1", projectId: "alpha", revision: 1 }));
    const p2 = coordinator.enqueuePreview(makeSubmission({ buildId: "p2", projectId: "beta", revision: 1 }));
    const o1 = coordinator.enqueueOfficial(makeSubmission({ buildId: "o1", projectId: "gamma", revision: 1 }));

    const [rP1, rP2, rO1, rV1, rV2] = await Promise.all([
      p1.preview,
      p2.preview,
      o1,
      p1.officialVerification,
      p2.officialVerification,
    ]);
    await coordinator.waitForIdle();

    expect(observedMaxActive).toBe(1);
    expect(coordinator.getSnapshot().peakConcurrency).toBe(1);
    expect(seenEnvs.length).toBe(5);
    for (const env of seenEnvs) {
      expect(env.GOMAXPROCS).toBe(DEFAULT_NATIVE_BUILD_ENV.GOMAXPROCS);
      expect(env.GOMEMLIMIT).toBe(DEFAULT_NATIVE_BUILD_ENV.GOMEMLIMIT);
      expect(env.TMPDIR).toMatch(/^\/tmp\//);
    }

    expect(rP1.ok).toBe(true);
    if (rP1.ok) {
      expect(rP1.receipt.kind).toBe("preview");
      expect(rP1.receipt.official).toBe(false);
      expect(rP1.receipt.semanticCheck).toBe("pending");
      expect(isOfficialBuildReceipt(rP1.receipt)).toBe(false);
      expect(() => assertOfficialBuildReceipt(rP1.receipt)).toThrow();
      expect(toStudioBuildRecord(rP1.receipt)).toMatchObject({ kind: "preview", status: "sealed" });
    }
    expect(rP2.ok).toBe(true);
    expect(rO1.ok).toBe(true);
    expect(rV1.ok).toBe(true);
    expect(rV2.ok).toBe(true);
    if (rO1.ok) {
      expect(isOfficialBuildReceipt(rO1.receipt)).toBe(true);
      expect(assertOfficialBuildReceipt(rO1.receipt).official).toBe(true);
      expect(toStudioBuildRecord(rO1.receipt)).toMatchObject({ kind: "formal", status: "verified" });
    }
  });

  it("coalesces superseded queued previews and stale queued verifications for the same project", async () => {
    const blocker = createGate();
    const blockerStarted = createGate();
    const executed: string[] = [];

    const executor: BuildTaskExecutor = {
      async runPreview(submission) {
        executed.push(`preview:${submission.projectId}:${submission.buildId}`);
        return makePreviewReceipt(submission, DIGEST_A);
      },
      async runOfficial(submission, ctx) {
        executed.push(`${ctx.taskKind}:${submission.projectId}:${submission.buildId}`);
        if (submission.buildId === "blocker") {
          blockerStarted.release();
          await blocker.promise;
        }
        return makeOfficialReceipt(submission, {
          artifactDigest: DIGEST_A,
          ...(ctx.previewReceipt ? { previewReceipt: ctx.previewReceipt } : {}),
        });
      },
    };

    const coordinator = new SingleSlotBuildCoordinator(executor);
    // Occupy the single heavy slot with an official build on another project.
    const blockerPromise = coordinator.enqueueOfficial(
      makeSubmission({ buildId: "blocker", projectId: "other", revision: 1 }),
    );
    await blockerStarted.promise;

    // Submit 3 rapid preview edits for the same project while the slot is busy.
    const h1 = coordinator.enqueuePreview(makeSubmission({ buildId: "rev1", projectId: "alpha", revision: 1 }));
    const h2 = coordinator.enqueuePreview(makeSubmission({ buildId: "rev2", projectId: "alpha", revision: 2 }));
    const h3 = coordinator.enqueuePreview(makeSubmission({ buildId: "rev3", projectId: "alpha", revision: 3 }));

    const [p1, v1, p2, v2] = await Promise.all([
      h1.preview,
      h1.officialVerification,
      h2.preview,
      h2.officialVerification,
    ]);
    expect(p1).toMatchObject({ ok: false, status: "superseded", supersededByBuildId: "rev2" });
    expect(v1).toMatchObject({ ok: false, status: "superseded", supersededByBuildId: "rev2" });
    expect(p2).toMatchObject({ ok: false, status: "superseded", supersededByBuildId: "rev3" });
    expect(v2).toMatchObject({ ok: false, status: "superseded", supersededByBuildId: "rev3" });

    blocker.release();
    const [bRes, p3, v3] = await Promise.all([blockerPromise, h3.preview, h3.officialVerification]);
    await coordinator.waitForIdle();

    expect(bRes.ok).toBe(true);
    expect(p3.ok).toBe(true);
    expect(v3.ok).toBe(true);
    expect(executed).toEqual([
      "official:other:blocker",
      "preview:alpha:rev3",
      "official_verify:alpha:rev3",
    ]);
    expect(coordinator.getSnapshot().coalescedCount).toBeGreaterThanOrEqual(2);
  });

  it("enforces cross-project round-robin fairness and prevents official build starvation under preview floods", async () => {
    const blocker = createGate();
    const blockerStarted = createGate();
    const order: string[] = [];

    const executor: BuildTaskExecutor = {
      async runPreview(submission) {
        order.push(`preview:${submission.projectId}:${submission.buildId}`);
        return makePreviewReceipt(submission, DIGEST_A);
      },
      async runOfficial(submission, ctx) {
        order.push(`${ctx.taskKind}:${submission.projectId}:${submission.buildId}`);
        if (submission.buildId === "hold") {
          blockerStarted.release();
          await blocker.promise;
        }
        return makeOfficialReceipt(submission, {
          artifactDigest: DIGEST_A,
          ...(ctx.previewReceipt ? { previewReceipt: ctx.previewReceipt } : {}),
        });
      },
    };

    const coordinator = new SingleSlotBuildCoordinator(executor, {
      maxConsecutiveOfficialsBeforePreview: 2,
      maxConsecutivePreviewsBeforeVerify: 1,
    });

    const holdPromise = coordinator.enqueueOfficial(
      makeSubmission({ buildId: "hold", projectId: "seed", revision: 1 }),
    );
    await blockerStarted.promise;

    // Queue a flood of previews across 4 projects plus official builds on 2 projects (with multiple on project A).
    const previews = [
      coordinator.enqueuePreview(makeSubmission({ buildId: "p_a", projectId: "proj_a", revision: 1 })),
      coordinator.enqueuePreview(makeSubmission({ buildId: "p_b", projectId: "proj_b", revision: 1 })),
      coordinator.enqueuePreview(makeSubmission({ buildId: "p_c", projectId: "proj_c", revision: 1 })),
      coordinator.enqueuePreview(makeSubmission({ buildId: "p_d", projectId: "proj_d", revision: 1 })),
    ];
    const offA1 = coordinator.enqueueOfficial(makeSubmission({ buildId: "off_a1", projectId: "off_a", revision: 1 }));
    const offA2 = coordinator.enqueueOfficial(makeSubmission({ buildId: "off_a2", projectId: "off_a", revision: 2 }));
    const offB1 = coordinator.enqueueOfficial(makeSubmission({ buildId: "off_b1", projectId: "off_b", revision: 1 }));

    blocker.release();
    await Promise.all([
      holdPromise,
      offA1,
      offA2,
      offB1,
      ...previews.flatMap((h) => [h.preview, h.officialVerification]),
    ]);
    await coordinator.waitForIdle();

    // Official builds run immediately ahead of the preview flood (anti-starvation):
    // hold (official #1) -> off_a1 (official #2) -> p_a (1 yielded preview slot) -> off_b1 -> off_a2,
    // and off_b1 interleaves fairly ahead of off_a2 (cross-project round-robin).
    const idxOffA1 = order.indexOf("official:off_a:off_a1");
    const idxOffB1 = order.indexOf("official:off_b:off_b1");
    const idxOffA2 = order.indexOf("official:off_a:off_a2");
    const idxPreviewB = order.indexOf("preview:proj_b:p_b");
    expect(idxOffA1).toBe(1);
    expect(idxOffB1).toBeLessThan(idxOffA2);
    expect(idxOffA2).toBeLessThan(idxPreviewB);

    // Previews execute in cross-project round-robin order A -> B -> C -> D.
    const previewOrder = order.filter((entry) => entry.startsWith("preview:"));
    expect(previewOrder).toEqual([
      "preview:proj_a:p_a",
      "preview:proj_b:p_b",
      "preview:proj_c:p_c",
      "preview:proj_d:p_d",
    ]);

    // Async official_verify for proj_a runs without being starved behind all remaining previews.
    const idxVerifyA = order.indexOf("official_verify:proj_a:p_a");
    const idxPreviewD = order.indexOf("preview:proj_d:p_d");
    expect(idxVerifyA).toBeGreaterThan(-1);
    expect(idxVerifyA).toBeLessThan(idxPreviewD);
  });

  it("prevents official build starvation even under continuous dynamically arriving preview floods", async () => {
    const order: string[] = [];
    let floodIndex = 0;
    const dynamicHandles: Array<ReturnType<SingleSlotBuildCoordinator["enqueuePreview"]>> = [];
    let coordinator!: SingleSlotBuildCoordinator;

    const executor: BuildTaskExecutor = {
      async runPreview(submission) {
        order.push(`preview:${submission.projectId}`);
        // Keep flooding new previews from distinct projects while previews execute.
        if (floodIndex < 6) {
          floodIndex += 1;
          dynamicHandles.push(
            coordinator.enqueuePreview(
              makeSubmission({
                buildId: `flood_${floodIndex}`,
                projectId: `flood_proj_${floodIndex}`,
                revision: 1,
              }),
            ),
          );
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
        return makePreviewReceipt(submission, DIGEST_A);
      },
      async runOfficial(submission, ctx) {
        order.push(`${ctx.taskKind}:${submission.projectId}`);
        await new Promise((resolve) => setTimeout(resolve, 2));
        return makeOfficialReceipt(submission, {
          artifactDigest: DIGEST_A,
          ...(ctx.previewReceipt ? { previewReceipt: ctx.previewReceipt } : {}),
        });
      },
    };

    coordinator = new SingleSlotBuildCoordinator(executor);
    const firstPreview = coordinator.enqueuePreview(
      makeSubmission({ buildId: "flood_0", projectId: "flood_proj_0", revision: 1 }),
    );
    const urgentOfficial = coordinator.enqueueOfficial(
      makeSubmission({ buildId: "urgent_official", projectId: "publish_proj", revision: 1 }),
    );

    const officialRes = await urgentOfficial;
    expect(officialRes.ok).toBe(true);
    await firstPreview.preview;
    await coordinator.waitForIdle();
    await Promise.all(dynamicHandles.flatMap((h) => [h.preview, h.officialVerification]));

    // Urgent official build must run at the very first slot or immediately after the single active preview.
    const officialIndex = order.indexOf("official:publish_proj");
    expect(officialIndex).toBeGreaterThanOrEqual(0);
    expect(officialIndex).toBeLessThanOrEqual(1);
    expect(coordinator.getSnapshot().peakConcurrency).toBe(1);
  });

  it("marks remountRequired=true when official rebuild artifactDigest diverges from preview or fails semantic check", async () => {
    const executor: BuildTaskExecutor = {
      async runPreview(submission) {
        return makePreviewReceipt(submission, DIGEST_A);
      },
      async runOfficial(submission, ctx: BuildTaskExecutionContext) {
        if (submission.projectId === "divergent") {
          return makeOfficialReceipt(submission, {
            artifactDigest: DIGEST_B,
            ...(ctx.previewReceipt ? { previewReceipt: ctx.previewReceipt } : {}),
          });
        }
        if (submission.projectId === "semantic_fail") {
          return makeOfficialReceipt(submission, {
            artifactDigest: null,
            semanticCheck: "failed",
            status: "rejected",
            ...(ctx.previewReceipt ? { previewReceipt: ctx.previewReceipt } : {}),
          });
        }
        return makeOfficialReceipt(submission, {
          artifactDigest: DIGEST_A,
          ...(ctx.previewReceipt ? { previewReceipt: ctx.previewReceipt } : {}),
        });
      },
    };

    const coordinator = new SingleSlotBuildCoordinator(executor);
    const sameHandle = coordinator.enqueuePreview(makeSubmission({ buildId: "same", projectId: "identical" }));
    const divHandle = coordinator.enqueuePreview(makeSubmission({ buildId: "div", projectId: "divergent" }));
    const failHandle = coordinator.enqueuePreview(makeSubmission({ buildId: "bad", projectId: "semantic_fail" }));

    const [samePreview, sameOfficial, divPreview, divOfficial, failPreview, failOfficial] = await Promise.all([
      sameHandle.preview,
      sameHandle.officialVerification,
      divHandle.preview,
      divHandle.officialVerification,
      failHandle.preview,
      failHandle.officialVerification,
    ]);

    expect(samePreview.ok).toBe(true);
    expect(sameOfficial.ok).toBe(true);
    if (sameOfficial.ok) {
      expect(sameOfficial.receipt.remountRequired).toBe(false);
      expect(sameOfficial.receipt.previewArtifactDigest).toBe(DIGEST_A);
      expect(sameOfficial.receipt.artifactDigest).toBe(DIGEST_A);
    }

    expect(divPreview.ok).toBe(true);
    expect(divOfficial.ok).toBe(true);
    if (divOfficial.ok) {
      expect(divOfficial.receipt.remountRequired).toBe(true);
      expect(divOfficial.receipt.remountReason).toBe("artifact_digest_changed");
      expect(divOfficial.receipt.previewArtifactDigest).toBe(DIGEST_A);
      expect(divOfficial.receipt.artifactDigest).toBe(DIGEST_B);
    }

    expect(failPreview.ok).toBe(true);
    expect(failOfficial.ok).toBe(false);
    if (!failOfficial.ok && failOfficial.status === "failed") {
      expect(failOfficial.diagnostic.code).toBe("TYPE_ERROR");
      expect(failOfficial.receipt?.remountRequired).toBe(true);
      expect(failOfficial.receipt?.remountReason).toBe("semantic_check_failed");
      expect(failOfficial.receipt?.status).toBe("rejected");
    }

    expect(
      reconcilePreviewAndOfficialDigest({
        previewArtifactDigest: DIGEST_A,
        officialArtifactDigest: DIGEST_B,
        semanticCheckPassed: true,
      }),
    ).toEqual({ remountRequired: true, remountReason: "artifact_digest_changed" });
    expect(coordinator.getSnapshot().remountRequiredCount).toBe(2);
  });

  it("isolates simulated build crashes and OOM kills returning structured diagnostics without crashing the coordinator", async () => {
    const executor: BuildTaskExecutor = {
      async runPreview(submission) {
        if (submission.projectId === "oom_project") {
          const err = new Error("esbuild child killed by cgroup memory limit (GOMEMLIMIT exceeded)") as Error & {
            exitCode?: number;
            signal?: string;
            oomKilled?: boolean;
          };
          err.exitCode = 137;
          err.signal = "SIGKILL";
          err.oomKilled = true;
          throw err;
        }
        if (submission.projectId === "crash_project") {
          const err = new Error("esbuild native process exited unexpectedly") as Error & {
            exitCode?: number;
            signal?: string;
          };
          err.exitCode = 139;
          err.signal = "SIGSEGV";
          throw err;
        }
        return makePreviewReceipt(submission, DIGEST_A);
      },
      async runOfficial(submission, ctx) {
        return makeOfficialReceipt(submission, {
          artifactDigest: DIGEST_A,
          ...(ctx.previewReceipt ? { previewReceipt: ctx.previewReceipt } : {}),
        });
      },
    };

    const coordinator = new SingleSlotBuildCoordinator(executor);
    const oom = coordinator.enqueuePreview(makeSubmission({ buildId: "oom1", projectId: "oom_project" }));
    const crash = coordinator.enqueuePreview(makeSubmission({ buildId: "crash1", projectId: "crash_project" }));
    const healthy = coordinator.enqueuePreview(makeSubmission({ buildId: "ok1", projectId: "healthy_project" }));

    const [oomPreview, oomVerify, crashPreview, healthyPreview, healthyOfficial] = await Promise.all([
      oom.preview,
      oom.officialVerification,
      crash.preview,
      healthy.preview,
      healthy.officialVerification,
    ]);
    await coordinator.waitForIdle();

    expect(oomPreview).toMatchObject({
      ok: false,
      status: "failed",
      diagnostic: { code: "OOM", oomKilled: true, exitCode: 137, signal: "SIGKILL", retryable: true },
    });
    expect(oomVerify).toMatchObject({ ok: false, status: "failed", diagnostic: { code: "OOM" } });
    expect(crashPreview).toMatchObject({
      ok: false,
      status: "failed",
      diagnostic: { code: "CRASH", exitCode: 139, signal: "SIGSEGV", retryable: true },
    });
    expect(healthyPreview.ok).toBe(true);
    expect(healthyOfficial.ok).toBe(true);

    const snapshot = coordinator.getSnapshot();
    expect(snapshot.activeCount).toBe(0);
    expect(snapshot.peakConcurrency).toBe(1);
    expect(snapshot.oomCount).toBe(1);
    expect(snapshot.failedCount).toBe(2);
    expect(snapshot.completedCount).toBe(2);
  });
});
