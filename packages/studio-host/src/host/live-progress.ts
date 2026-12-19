import type { LiveStageProgressSnapshot } from "@pressmake/protocol";
import type { ActiveCreationJobEntry, OpenProjectSession, SequencedStudioEvent } from "./types.js";

/** A short-lived projection for push and pull. Never a stage receipt or a publication. */
export class LiveAuthorProgress {
  private readonly running = new Set<string>();
  private steps: number | undefined;
  private tests = 0;
  checkpointCandidateId: string | null | undefined;

  observe(event: SequencedStudioEvent["event"], job: ActiveCreationJobEntry): boolean {
    if (event.type === "ai_repair_started") this.running.clear();
    if (event.type !== "tool_started" && event.type !== "tool_finished") return false;
    if (event.attemptId !== job.attemptId || event.callId.startsWith("audio-notice:")) return false;
    if (event.type === "tool_finished") {
      this.running.delete(event.callId);
      return false;
    }
    if (this.running.has(event.callId)) return false;
    // Same counting unit as the provider receipt. Closed invocations can reuse a call ID.
    this.steps ??= job.manager.buildLiveStageProgressSnapshot().stepCount ?? 0;
    this.running.add(event.callId);
    this.steps++;
    return true;
  }

  async duringTest<T>(run: () => Promise<T>, pulse: () => void): Promise<T> {
    this.tests++;
    try {
      pulse();
      return await run();
    } finally {
      this.tests--;
      pulse();
    }
  }

  project(snapshot: LiveStageProgressSnapshot): LiveStageProgressSnapshot {
    if (!snapshot.hasOwner || snapshot.paused || snapshot.terminal) return snapshot;
    return {
      ...snapshot,
      stepCount: Math.max(this.steps ?? 0, snapshot.stepCount ?? 0),
      ...(this.tests ? { waitingFor: "verification" as const } : {}),
      previewActivity: {
        testing: this.tests > 0,
        ...(!snapshot.bestRevision && this.checkpointCandidateId !== undefined
          ? { checkpointCandidateId: this.checkpointCandidateId } : {}),
      },
    };
  }
}

const active = new WeakMap<ActiveCreationJobEntry, LiveAuthorProgress>();

export function liveProgress(job: ActiveCreationJobEntry): LiveAuthorProgress {
  let state = active.get(job);
  if (!state) active.set(job, state = new LiveAuthorProgress());
  return state;
}

export function projectLiveProgress(ctx: OpenProjectSession | null, snapshot: LiveStageProgressSnapshot) {
  const job = ctx?.activeCreationJob;
  return job && job.manager.getReceipt().jobId === snapshot.jobId
    ? active.get(job)?.project(snapshot) ?? snapshot : snapshot;
}
