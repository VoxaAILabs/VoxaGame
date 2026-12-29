import { setImmediate as nextTurn } from "node:timers/promises";
import { expect, it } from "vitest";
import {
  SingleSlotBuildCoordinator,
  type BuildSubmission,
  type BuildTaskExecutionContext,
  type BuildTaskOutcome,
  type BuildReceipt,
} from "../../src/build/index.js";

type Kind = BuildTaskExecutionContext["taskKind"];

// xorshift32. Each case has a stable seed in its test name for direct replay.
function generator(seed: number) {
  let state = seed;
  return (limit: number) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % limit;
  };
}

function gate() {
  let open!: () => void;
  const ready = new Promise<void>((resolve) => { open = resolve; });
  return { ready, open };
}

const seeds = Array.from({ length: 128 }, (_, i) => 0x546f0700 + i);
it.each(seeds)("F07 single-slot transactions, seed %i", async (seed) => {
  const random = generator(seed);
  const officials = 1 + random(3);
  const previews = 1 + random(2);
  const requests: Array<{ controller: AbortController; projectId: string; buildId: string }> = [];
  const latest = new Map<string, string>();
  const gates = new Map<string, ReturnType<typeof gate>>();
  const settled: string[] = [];
  const starts: string[] = [];
  const finishes: string[] = [];
  const violations: string[] = [];
  let active = 0;
  let peak = 0;
  let skippedVerify = 0;
  let skippedPreview = 0;
  let skippedOfficial = 0;
  let verifies = 0;
  let rejected = 0;

  async function execute(s: BuildSubmission, ctx: BuildTaskExecutionContext) {
    peak = Math.max(peak, ++active);
    try {
      await gates.get(`${s.buildId}:${ctx.taskKind}`)!.ready;
      // Some executors fail. Others return a receipt even after cancellation.
      if (random(13) === 0) throw new Error("executor failed");
      return { ...s, artifactDigest: "a".repeat(64), durationMs: 1, warnings: [], issuedAt: "2026-01-01T00:00:00Z" };
    } finally {
      active--;
    }
  }

  const coordinator = new SingleSlotBuildCoordinator({
    async runPreview(s, ctx) {
      return { ...await execute(s, ctx), kind: "preview", official: false,
        semanticCheck: "pending", status: "sealed", artifactDigestLabel: "a".repeat(52) };
    },
    async runOfficial(s, ctx) {
      return { ...await execute(s, ctx), kind: "official", official: true, studioBuildKind: "formal",
        semanticCheck: "passed", status: "verified", remountRequired: false, diagnostics: [] };
    },
  }, {
    maxConsecutiveOfficialsBeforePreview: officials,
    maxConsecutivePreviewsBeforeVerify: previews,
    abortSupersededActivePreview: random(2) === 1,
    onTaskStart({ taskKind, buildId, activeCount }) {
      const snapshot = coordinator.getSnapshot();
      if (activeCount !== 1 || snapshot.activeCount !== 1 || starts.length !== finishes.length) {
        violations.push(`overlap at ${buildId}`);
      }
      starts.push(`${buildId}:${taskKind}`);
      if (taskKind === "official_verify") verifies++;
      // Count every bypass of a nonempty lane, including failed and cancelled dispatches.
      skippedVerify = taskKind !== "official_verify" && snapshot.queuedVerifyCount ? skippedVerify + 1 : 0;
      skippedPreview = taskKind !== "preview" && snapshot.queuedPreviewCount ? skippedPreview + 1 : 0;
      skippedOfficial = taskKind !== "official" && snapshot.queuedOfficialCount ? skippedOfficial + 1 : 0;
      if (skippedVerify > officials + previews) violations.push(`verification skipped ${skippedVerify} times`);
      if (skippedPreview > officials + 1) violations.push(`preview skipped ${skippedPreview} times`);
      if (skippedOfficial > 3) violations.push(`official skipped ${skippedOfficial} times`);
    },
    onTaskFinish({ taskKind, buildId }) {
      finishes.push(`${buildId}:${taskKind}`);
    },
  });

  function enqueue(kind: "official" | "preview", projectId: string, invalid = false) {
    const revision = requests.length + 1;
    const buildId = `b${revision}`;
    const controller = new AbortController();
    requests.push({ controller, projectId, buildId });
    const submission: BuildSubmission = {
      buildId, projectId, revision, jobId: buildId, engine: "three-3d", signal: controller.signal,
      inputDir: "/tmp/in", outDir: "/tmp/out", tmpDir: invalid ? "relative" : "/tmp",
      toolchainDigest: "a", sourceManifestDigest: "b", compilerDigest: "c", dependencyLock: "d",
      runtimeVersion: "1", overlayDigest: "e", publishConfigDigest: "f", policyVersion: "1",
    };
    function track(lane: Kind, promise: Promise<BuildTaskOutcome<BuildReceipt>>) {
      const key = `${buildId}:${lane}`;
      gates.set(key, gate());
      void promise.then((outcome) => {
        settled.push(key);
        if (outcome.status === "completed" && (
          invalid || controller.signal.aborted || (lane !== "official" && latest.get(projectId) !== buildId)
        )) violations.push(`invalid success for ${key}`);
      }, (error) => {
        settled.push(key);
        if (!invalid || !/absolute path/.test(String(error))) violations.push(`unexpected rejection for ${key}`);
        rejected++;
      });
    }
    if (kind === "official") {
      track(kind, coordinator.enqueueOfficial(submission));
    } else {
      latest.set(projectId, buildId);
      // Successful previews enqueue verification on the same queue.
      const handle = coordinator.enqueuePreview(submission);
      track(kind, handle.preview);
      track("official_verify", handle.officialVerification);
    }
  }

  for (let i = 0; i < 8; i++) enqueue("preview", `p${i}`);
  for (let i = 0; i < 16; i++) enqueue("official", `o${i}`);
  await nextTurn();
  for (let step = 0; step < 20; step++) {
    const request = requests[random(requests.length)]!;
    const current = starts.at(-1)!;
    const running = requests.find((r) => current.startsWith(r.buildId + ":"))!;
    switch (step < 3 ? step : random(6)) {
      case 0: running.controller.abort(); break;
      case 1: enqueue("preview", request.projectId); break;
      case 2: enqueue("official", `bad${step}`, true); break;
      case 3: request.controller.abort(); break;
      case 4: enqueue("preview", running.projectId); break;
      case 5: enqueue("official", request.projectId); break;
    }
    // Complete a randomly chosen dependency out of order, then resume the active executor.
    // A single-slot executor never needs two simultaneous builds to exercise late results.
    const dependencies = [...gates.values()];
    dependencies[random(dependencies.length)]!.open();
    gates.get(current)!.open();
    if (random(5) === 0) running.controller.abort();
    await nextTurn();
    expect(coordinator.getSnapshot().activeCount).toBeLessThanOrEqual(1);
  }
  const idle = coordinator.waitForIdle();
  for (const dependency of gates.values()) dependency.open();
  // All work is promise-driven. One event-loop turn bounds a broken drain without a wall-clock timeout.
  await nextTurn();
  expect(coordinator.getSnapshot()).toMatchObject({
    activeCount: 0, peakConcurrency: 1, queuedOfficialCount: 0, queuedPreviewCount: 0, queuedVerifyCount: 0,
  });
  await idle;
  expect(violations).toEqual([]);
  expect(peak).toBe(1);
  expect(rejected).toBeGreaterThan(0);
  expect(verifies).toBeGreaterThan(0);
  expect(starts).toEqual(finishes);
  expect(new Set(starts).size).toBe(starts.length);
  expect(settled.sort()).toEqual([...gates.keys()].sort());
});
