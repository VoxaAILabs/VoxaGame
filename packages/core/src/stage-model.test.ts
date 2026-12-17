import { expect, it } from "vitest";
import { creatorMediaPolicy, type PlaytestEvidence } from "@pressmake/protocol";
import { MediaJobJournal } from "./media-job-journal.js";
import { local3dPermissionDigest, mediaPermissionDigest, modelScope, permittedStageModel, stageModelPlan, stageModelVisible } from "./stage-model.js";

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

it("requires explicit separate slots, preserves the creation cap and rejects stale paid intake", () => {
  const journal = new MediaJobJournal(":memory:");
  const policy = creatorMediaPolicy("Allow external models");
  const scope = modelScope("creation", policy, 0, 0, true)!;
  const plan = (slot: string, intentVersion = 1) => {
    const { operationId, outputPath } = stageModelPlan(scope, slot, { projectId: "project", intentVersion });
    return { projectId: "project", kind: "model3d" as const, requestFingerprint: "a".repeat(64),
      model: "one", providerId: "vendor", providerAccountId: "account", idempotencyKey: operationId,
      paidAuthorization: { projectId: "project", kind: "model3d" as const, slot, intentVersion, creationJobId: scope.creationJobId, policyDigest: scope.policyDigest,
        providerId: "vendor", model: "one", providerAccountId: "account", reserveMicros: 25, budgetMicros: 75, outputPath },
      collectionOptions: { stageModel: { ...scope, slot, source: "external-model3d" as const }, outputPath, expectedOutputBaseHash: null } };
  };
  try {
    const a = plan("a"), b = plan("b");
    const first = journal.claimSubmission(a);
    expect(journal.claimSubmission(b).action).toBe("submit");
    expect(permittedStageModel(journal, "project", policy, scope)).toBeNull();
    expect(permittedStageModel(journal, "project", policy, scope, a.idempotencyKey)?.slot).toBe("a");
    expect(journal.claimSubmission(a).action).toBe("in_progress");
    journal.recordCompleted(first.job.jobId, { contentHash: "b".repeat(64), mediaType: "model/gltf-binary" });
    expect(() => journal.recordStageIntake("project", scope, a.idempotencyKey, "c".repeat(64))).toThrow();
    journal.recordStageIntake("project", scope, a.idempotencyKey, "b".repeat(64));
    expect(journal.claimSubmission(plan("a", 2)).action).toBe("submit");
    expect(() => journal.claimSubmission(a)).toThrow();
    expect(() => journal.claimSubmission(plan("extra"))).toThrow(/budget/);
    expect(journal.listJobs({ projectId: "project" })).toHaveLength(3);
    journal.cancelStageModel("project", scope.creationJobId);
    expect(() => journal.claimSubmission(b)).toThrow();
  } finally { journal.close(); }
});

it("invalidates the permission digest when overlapping rules reverse order", () => {
  const denied = creatorMediaPolicy("No external models");
  const grant = creatorMediaPolicy("Use Meshy", { prior: denied });
  expect(mediaPermissionDigest(grant)).not.toBe(mediaPermissionDigest(creatorMediaPolicy("No external models", { prior: grant })));
});

it("binds local jobs to the requested slots and reference permissions but keeps paid digests complete", () => {
  const policy = creatorMediaPolicy("Allow external models");
  const music = creatorMediaPolicy("No music", { prior: policy });
  expect(mediaPermissionDigest(music)).not.toBe(mediaPermissionDigest(policy));
  const digest = (p: typeof policy, ref = false) => local3dPermissionDigest(p, ["car.body"], ref);
  expect(digest(music)).toBe(digest(policy));
  const image = creatorMediaPolicy("No images", { prior: policy });
  expect(digest(image)).toBe(digest(policy));
  expect(digest(image, true)).not.toBe(digest(policy, true));
  const local = creatorMediaPolicy("No local Blender", { prior: policy });
  expect(digest(local)).not.toBe(digest(policy));
  const other = { version: 1 as const, rules: local.rules.map(r => ({ ...r, slot: "another" })) };
  expect(digest(other)).toBe(digest(policy));
  expect(local3dPermissionDigest(other, [], false)).not.toBe(digest(policy));
});
