import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { creationMediaPolicy } from "@pressmake/protocol";
import { LocalLedger } from "./ledger.js";
import { makeFakeSession } from "./turn-recovery.fixture.js";

it("retains the stable preview and latest private change but fences stale authors and costs", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-author-lease-"));
  const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
  const projectId = "draft";
  const now = new Date().toISOString();
  const base = "a".repeat(64);
  const preview = "b".repeat(64);
  const latest = "c".repeat(64);
  try {
    ledger.createProject({ projectId, name: "Draft", engineId: "phaser-2d", skeletonId: "blank",
      servingProfile: "standard-static", createdAt: now });
    ledger.setProjectBaseline(projectId, base, await makeFakeSession().exportSnapshot());
    ledger.beginAttempt({ projectId, commandId: "create", kind: "create", prompt: "Internal prepared text",
      expectedRevision: 0, expectedCasVersion: 0, workerEpoch: 1, createdAt: now, expiresAt: "2099-01-01T00:00:00.000Z" }, "one");
    const writer = ledger.bindAuthor({ projectId, sessionId: "session", attemptId: "one", workerEpoch: 1,
      baseRevision: 0, casVersion: 0 }, () => true, { originalRequest: "Keep this exact brief", approvedPlan: "Plan" });
    ledger.recordPrivateDraft(writer, base, preview, true);
    ledger.recordPrivateDraft(writer, base, latest);
    expect(ledger.getCreationPointers(projectId)).toMatchObject({ playableCheckpoint: null, workingHead: null });
    expect(ledger.getFailedCandidate(projectId, "one")).toBeNull();
    const charge = { entryId: "settled", projectId, attemptId: "one", category: "llm" as const,
      provider: "fixture", model: "mock", inputTokens: 5, outputTokens: 2, costUsd: 0.01, succeeded: true, createdAt: now };
    ledger.recordCost(charge, 1);
    ledger.bumpWorkerEpoch(projectId);
    expect(() => ledger.recordCost({ ...charge, entryId: "late" }, 1)).toThrow(/lease/);
    expect(() => ledger.recordPrivateDraft(writer, base, latest)).toThrow(/lease/);
    expect(ledger.getProjectCostSummary(projectId)).toMatchObject({ totalUsd: 0.01, llmTurns: 1 });
    expect(ledger.getLatestInterruptedTurn(projectId)).toMatchObject({ candidateSourceRev: preview, prompt: "Keep this exact brief" });
    expect(ledger.getFailedCandidate(projectId, "one", latest)?.candidateSourceRev).toBe(latest);
    expect(ledger.authorRecovery(projectId, "one", latest)?.approvedPlan).toBe("Plan");
    expect(ledger.getFailedCandidate(projectId, "one", "d".repeat(64))).toBeNull();
    ledger.setCreatorMediaPolicy(projectId, creationMediaPolicy("Do not use paid assets"), 0);
    expect(ledger.getFailedCandidate(projectId, "one", latest)).toBeNull();
    expect(ledger.authorRecovery(projectId, "one", preview)).toBeNull();
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});
