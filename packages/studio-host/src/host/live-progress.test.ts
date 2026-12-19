import { describe, expect, it } from "vitest";
import { LiveStageProgressSnapshotSchema } from "@pressmake/protocol";
import { liveProgress, projectLiveProgress } from "./live-progress.js";
import type { ActiveCreationJobEntry, OpenProjectSession } from "./types.js";

function setup() {
  const snapshot = LiveStageProgressSnapshotSchema.parse({
    jobId: "job", depthMode: "auto-refine", paused: false, resumable: true, hasOwner: true,
    stepCount: 10, elapsedMs: 1000, estimatedCostUsd: 0, waitingFor: "entry",
    stageReceipts: [], activeAssetJobs: [], unmetRequirements: [],
  });
  const job = {
    attemptId: "a", manager: {
      getReceipt: () => ({ jobId: "job" }),
      buildLiveStageProgressSnapshot: () => snapshot,
    },
  } as unknown as ActiveCreationJobEntry;
  const ctx = { activeCreationJob: job } as OpenProjectSession;
  const activity = liveProgress(job);
  return { job, ctx, activity, snapshot };
}

describe("active author progress", () => {
  it("counts distinct invocations while running and does not add the settled receipt twice", () => {
    const { job, ctx, activity, snapshot } = setup();
    const start = {
      type: "tool_started", attemptId: "a", callId: "1", toolName: "write", timestamp: new Date().toISOString(),
    } as const;
    expect(activity.observe(start, job)).toBe(true);
    expect(activity.observe(start, job)).toBe(false);
    expect(activity.observe({ ...start, attemptId: "b", callId: "2" }, job)).toBe(false);
    expect(activity.observe({ ...start, callId: "audio-notice:1" }, job)).toBe(false);
    activity.observe({ ...start, type: "tool_finished", ok: true, durationMs: 1 }, job);
    expect(activity.observe(start, job)).toBe(true);
    expect(projectLiveProgress(ctx, snapshot).stepCount).toBe(12);
    expect(projectLiveProgress(ctx, { ...snapshot, stepCount: 12 }).stepCount).toBe(12);
    expect(projectLiveProgress(ctx, { ...snapshot, jobId: "elsewhere" }).stepCount).toBe(10);
    expect(projectLiveProgress(ctx, { ...snapshot, terminal: true }).stepCount).toBe(10);
    expect(snapshot.stepCount).toBe(10);
  });

  it("reports overlapping engine tests through failure without turning a frozen preview into a revision", async () => {
    const { ctx, activity, snapshot } = setup();
    const pulses: boolean[] = [];
    const pulse = () => pulses.push(projectLiveProgress(ctx, snapshot).previewActivity!.testing);
    await activity.duringTest(async () => {
      expect(projectLiveProgress(ctx, snapshot).waitingFor).toBe("verification");
      await expect(activity.duringTest(async () => { throw Error("stop"); }, pulse)).rejects.toThrow("stop");
    }, pulse);
    expect(pulses).toEqual([true, true, true, false]);
    activity.checkpointCandidateId = "11111111-1111-4111-8111-111111111111";
    const frozen = LiveStageProgressSnapshotSchema.parse(projectLiveProgress(ctx, snapshot));
    expect(frozen.previewActivity).toEqual({ testing: false, checkpointCandidateId: activity.checkpointCandidateId });
    expect(frozen.waitingFor).toBe("entry");
    expect(frozen.bestRevision).toBeUndefined();
    expect(projectLiveProgress(ctx, { ...snapshot, bestRevision: 1 }).previewActivity?.checkpointCandidateId).toBeUndefined();
    delete ctx.activeCreationJob;
    expect(projectLiveProgress(ctx, snapshot).previewActivity).toBeUndefined();
  });
});
