import { expect, it } from "vitest";
import { assertHonestStageReceipts, type StageExecutionReceipt } from "@pressmake/protocol";
import { confirmAuthorRun, criticReceipt } from "./creation-metering.js";

const digest = "b".repeat(64);
const saved = { artifactDigestHex: digest, reviewerModelId: "original", reviewedAtIso: "2026-10-01T00:00:00Z" };
const current: StageExecutionReceipt = {
  stage: "visual-critic", status: "completed", outcome: "needs_targeted_refinement",
  assignedProviderId: "visual-critic", assignedModelId: "pending", actualProviderId: "visual-critic",
  actualModelId: "pending", artifactDigestHex: digest, wallTimeMs: 609, updatedAtIso: "2026-10-02T00:00:00Z",
};
const old: StageExecutionReceipt = {
  ...current, assignedModelId: "primary", actualModelId: "original", actualProviderId: "fallback",
  wallTimeMs: 95_470, updatedAtIso: saved.reviewedAtIso, inputTokens: 200, outputTokens: 14, estimatedCostUsd: 0.03,
};

it("keeps the same review measurement only on confirmed reuse of the matching artifact and model", () => {
  expect(criticReceipt(current, old, saved)).toEqual(old);
  const routed = { ...old, assignedModelId: "default" };
  expect(criticReceipt(current, routed, saved)).toEqual(routed);
  const fresh = { ...current, assignedModelId: "live", actualModelId: "live" };
  expect(criticReceipt(fresh, old, undefined)).toEqual(fresh);
  for (const previous of [undefined, { ...old, artifactDigestHex: "a".repeat(64) }, { ...old, actualModelId: "other" }]) {
    const fallback = criticReceipt(fresh, previous, saved);
    expect(fallback).toMatchObject({ status: "completed", actualModelId: "original",
      wallTimeMs: 0, updatedAtIso: saved.reviewedAtIso });
    expect(fallback.actualProviderId).toBeUndefined();
    expect(fallback.estimatedCostUsd).toBeUndefined();
    expect(fallback.inputTokens).toBeUndefined();
  }
});

it("never attributes a lazy adapter or an unmeasured model to an actual review", () => {
  const fresh = criticReceipt(current, old, undefined);
  expect(fresh.actualModelId).toBeUndefined();
  expect(fresh.wallTimeMs).toBe(609);
  const unknown = criticReceipt(current, undefined, { ...saved, reviewerModelId: "unknown" });
  expect(unknown.actualModelId).toBeUndefined();
  expect(unknown.status).not.toBe("completed");
  assertHonestStageReceipts([fresh, unknown]);
});

it("confirms only the exact pending author without copying private digests or charging previous attempts", () => {
  const author: StageExecutionReceipt = {
    stage: "targeted-refinement", status: "pending", runId: "run", attemptId: "author", repairIndex: 1,
    assignedModelId: "writer", actualModelId: "writer", assignedProviderId: "local", wallTimeMs: 500,
    updatedAtIso: current.updatedAtIso, inputTokens: 9, outputTokens: 12, estimatedCostUsd: 0.1, unmetNote: "Awaiting proof",
  };
  const prior = { ...author, repairIndex: 0, runId: "first" };
  const runs = [prior, author];
  const result = confirmAuthorRun(runs, author, digest);
  expect(result[0]).toBe(prior);
  expect(result[1]).toEqual({ ...author, status: "completed", unmetNote: undefined });
  expect(author.status).toBe("pending");
  for (const patch of [{ runId: "other" }, { attemptId: "other" }, { repairIndex: 0 }]) {
    expect(confirmAuthorRun(runs, { ...author, ...patch }, digest)).toBe(runs);
  }
  for (const status of ["running", "failed", "cancelled", "paused", "skipped_unmet"] as const) {
    const explicit = { ...author, status };
    expect(confirmAuthorRun([explicit], explicit, digest)[0]).toBe(explicit);
  }
  for (const actualModelId of [undefined, "pending", "unknown"]) {
    const unverified = { ...author, actualModelId };
    expect(confirmAuthorRun([unverified], unverified, digest)[0]).toBe(unverified);
  }
});
