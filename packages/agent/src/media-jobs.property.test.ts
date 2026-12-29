import { MediaJobJournal } from "@pressmake/core";
import { computeCanonicalFingerprint } from "@pressmake/protocol/node";
import { expect, it, vi } from "vitest";
import { BackgroundMediaJobManager, type BackgroundMediaJobStartContext } from "./media-background-jobs.js";

const actions = ["join", "timeout", "abandon", "wait", "otherProject", "revoke", "revoke", "cancel", "dispose"] as const;
type Step = typeof actions[number];
type Schedule = {
  caller: "agent" | "user" | "study";
  steps: Step[];
  finish: "resolve" | "reject";
};

function schedule(seed: number): Schedule {
  const draw = (range: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % range;
  };
  const kind = draw(6);
  return {
    caller: kind === 0 ? "user" : kind === 1 ? "study" : "agent",
    steps: ["timeout", ...Array.from({ length: 1 + draw(7) }, () => actions[draw(actions.length)]!)],
    finish: draw(3) ? "resolve" : "reject",
  };
}

type Outcome = { outcome: "completed" } | { outcome: "pending" };

async function replay({ caller, steps, finish }: Schedule) {
  const journal = new MediaJobJournal(":memory:");
  const manager = new BackgroundMediaJobManager();
  const outputPath = caller === "study" ? "art-source/author-study/demo.png" : "assets/demo.png";
  const request = {
    projectId: "project", kind: "image" as const, providerId: "images", model: "test",
    idempotencyKey: "op", requestFingerprint: computeCanonicalFingerprint({ outputPath, caller }),
  };
  const { projectId, kind, model } = request;
  const notifications: string[] = [];
  manager.subscribe((notice) => notifications.push(notice.outcome));
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let starts = 0;
  let execution!: AbortSignal;
  try {
    const claim = journal.claimSubmission(request);
    expect(claim.action).toBe("submit");
    const key = claim.job.jobId;
    const makePending = (): Outcome => ({ outcome: "pending" });
    const start = async ({ signal }: BackgroundMediaJobStartContext): Promise<Outcome> => {
      starts++;
      execution = signal;
      // Like the host executor, settle the journal before returning to the manager.
      // The provider ignores cancellation, so a real charge can still be recorded.
      await gate;
      if (finish === "reject") {
        journal.recordUnknownOutcome(key, { errorMessage: "Remote outcome unknown" });
        throw new Error("Remote outcome unknown");
      }
      journal.recordCompleted(key, { contentHash: "a".repeat(64), mediaType: "image/png", costUsd: 0.25 });
      return { outcome: "completed" };
    };
    const run = (waitBudgetMs: number, waitSignal?: AbortSignal) => manager.runOrAttach<Outcome>({
      key, projectId, kind, model, outputPath, provider: request.providerId, operationId: request.idempotencyKey,
      userInitiated: caller === "user", waitBudgetMs, ...(waitSignal ? { waitSignal } : {}), start, makePending,
    });
    const waiters: Promise<string>[] = [];
    let stopped: "revoke" | "cancel" | "dispose" | undefined;
    await expect(run(0)).resolves.toEqual({ outcome: "pending" });
    await vi.advanceTimersByTimeAsync(0);
    expect(starts).toBe(1);

    for (const step of steps) {
      if (step === "join") {
        await expect(run(0)).resolves.toEqual({ outcome: "pending" });
      } else if (step === "timeout") {
        const duplicate = run(2);
        const attached = manager.attachIfActive(key, { waitBudgetMs: 1, makePending });
        await vi.advanceTimersByTimeAsync(2);
        expect(await duplicate).toEqual({ outcome: "pending" });
        expect(await attached).toEqual({ found: true, result: { outcome: "pending" } });
      } else if (step === "abandon") {
        const waiter = new AbortController();
        const abandoned = run(100, waiter.signal);
        waiter.abort();
        await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
      } else if (step === "wait") {
        waiters.push(run(100).then((r) => r.outcome, (error: Error) => error.name));
      } else if (step === "dispose") {
        void manager.disposeAll();
        stopped = step;
      } else if (step === "cancel") {
        manager.cancel(key);
        stopped = step;
      } else {
        manager.revoke(step === "otherProject" ? "other" : projectId, () => true);
        if (step === "revoke" && caller !== "user") stopped = step;
      }
      expect(execution.aborted).toBe(!!stopped);
      expect(starts).toBe(1);
      expect(journal.claimSubmission(request)).toMatchObject({ action: "in_progress", job: { jobId: key } });
      if (stopped) {
        const reason = { revoke: /permission revoked/, cancel: /cancelled by user/, dispose: /disposed/ }[stopped];
        expect(execution.reason).toMatchObject({ name: "AbortError", message: expect.stringMatching(reason) });
        await expect(run(0)).rejects.toMatchObject({ name: "AbortError" });
        // Even a provider that outlives the wait budget must not yield a new pending receipt.
        await vi.advanceTimersByTimeAsync(100);
        break;
      }
    }

    release();
    await vi.advanceTimersByTimeAsync(100);
    expect(starts).toBe(1);
    expect(manager.size).toBe(0);
    const succeeded = finish === "resolve";
    const expected = stopped || caller === "study" || waiters.length ? [] : [succeeded ? "completed" : "failed"];
    expect(notifications).toEqual(expected);
    expect(manager.drainNotices({ projectId }).map((n) => n.outcome)).toEqual(expected);
    expect(manager.drainNotices({ projectId })).toEqual([]);
    const result = stopped ? "AbortError" : succeeded ? "completed" : "Error";
    expect(await Promise.all(waiters)).toEqual(waiters.map(() => result));
    expect(journal.claimSubmission(request)).toMatchObject({
      action: succeeded ? "reuse_completed" : "failed_terminal",
      job: { jobId: key, status: succeeded ? "completed" : "unknown_outcome", costUsd: succeeded ? 0.25 : 0 },
    });
  } finally {
    release();
    await manager.disposeAll();
    journal.close();
  }
}

const seeds = Array.from({ length: 128 }, (_, i) => (0xf0800000 ^ Math.imul(i + 1, 0x9e3779b9)) >>> 0);
it.each(seeds)("F08 one submission and authorized delivery, seed %i", async (seed) => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
  let trace = schedule(seed);
  try {
    await replay(trace);
  } catch (error) {
    // Keep provider settlement fixed while shrinking redundant waiters and policy changes.
    for (let i = 0; i < trace.steps.length;) {
      const candidate = { ...trace, steps: trace.steps.filter((_, index) => index !== i) };
      try {
        await replay(candidate);
        i++;
      } catch (failure) {
        trace = candidate;
        error = failure;
        i = 0;
      }
    }
    throw new Error(`F08 seed=${seed} minimal=${JSON.stringify(trace)}`, { cause: error });
  } finally {
    vi.useRealTimers();
  }
});
