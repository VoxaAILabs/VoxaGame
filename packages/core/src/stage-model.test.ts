import { expect, it } from "vitest";
import { creatorMediaPolicy, type PlaytestEvidence } from "@pressmake/protocol";
import { MediaJobJournal } from "./media-job-journal.js";
import { modelScope, permittedStageModel, stageModelPlan, stageModelVisible } from "./stage-model.js";

it("isolates the paid claim by creation id, contract and policy, even for a confirmed failure", () => {
  const policy = creatorMediaPolicy("Allow external models");
  const grant = modelScope("create-a", policy, 0, 0, true)!;
  const journal = new MediaJobJournal(":memory:");
  const input = (slot: string) => {
    const { operationId, outputPath } = stageModelPlan(grant, slot);
    return { projectId: "project", kind: "model3d" as const, operationScoped: true, providerId: "vendor",
      model: "basic", idempotencyKey: operationId, requestFingerprint: "a".repeat(64),
      collectionOptions: { stageModel: { ...grant, slot, source: "external-model3d" as const },
        assetProfile: "static" as const, outputPath, expectedOutputBaseHash: null } };
  };
  try {
    const original = input("assets/hero.glb");
    const first = journal.claimSubmission(original);
    expect(first.action).toBe("submit");
    const approved = creatorMediaPolicy("Use external models", { prior: policy, origin: "approved" });
    expect(permittedStageModel(journal, "project", approved, grant)?.job.jobId).toBe(first.job.jobId);
    const narrower = creatorMediaPolicy("No external images", { prior: approved });
    expect(permittedStageModel(journal, "project", narrower, grant)).toBeNull();
    expect(journal.claimSubmission(original).action).toBe("in_progress");
    expect(() => journal.claimSubmission(input("assets/extra.glb"))).toThrow(/original/);
    expect(journal.listJobs({ projectId: "project" })).toHaveLength(1);
    expect(() => journal.claimSubmission({ ...original, providerAccountId: "other" })).toThrow();
    expect(() => journal.claimSubmission({ ...original, requestFingerprint: "f".repeat(64) })).toThrow();
    expect(journal.stageModel("project", { ...grant, creationJobId: "other" })).toBeNull();
    expect(() => journal.stageModel("project", { ...grant, casVersion: 9 })).toThrow();
    const revoked = creatorMediaPolicy("不要外部生成模型", { prior: policy });
    expect(modelScope("create-a", revoked, 0, 0, false)).toBeUndefined();
    expect(permittedStageModel(journal, "project", revoked, grant)).toBeNull();
    journal.recordFailed(first.job.jobId, { errorMessage: "failed", confirmedNotExecuted: true });
    expect(journal.claimSubmission(original).action).toBe("failed_terminal");
    expect(() => journal.recordStageIntake("project", grant, original.idempotencyKey, "f".repeat(64))).toThrow();
  } finally { journal.close(); }
});

it("requires the same verified GLB in each action camera", () => {
  const hash = "a".repeat(64);
  const test = (other?: string) => stageModelVisible({
    environments: [{ viewportId: "desktop" }, { viewportId: "mobile" }],
    sceneAudit: { viewports: [
      { probeDetected: true, viewportId: "desktop", visibleModelHashes: [hash] },
      { probeDetected: true, viewportId: "mobile", visibleModelHashes: other ? [other] : [] },
    ] },
  } as PlaytestEvidence, hash);
  expect(test()).toBe(false);
  expect(test("b".repeat(64))).toBe(false);
  expect(test(hash)).toBe(true);
});
