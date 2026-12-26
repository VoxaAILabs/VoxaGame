import { afterEach, beforeEach, expect, it } from "vitest";
import { failureFixtures } from "@pressmake/cloud-contract/fixtures/web-studio-fixtures";
import {
  beginSubmission, claim, commit, openAccount, pendingReconciliation, reconcile, refund, reserve, settle,
} from "../../src/studio/index.js";
import { api, context, data, harness, hex, queued, source, viewer } from "./harness.js";

let h: Awaited<ReturnType<typeof harness>>;
beforeEach(async () => {h = await harness();});
afterEach(() => {
  expect(h.db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  h.close();
});

const {operationId, attempts, expectedSettlements} = failureFixtures.doubleCharge;

it("fences unacknowledged operations on cancellation without charging or refunding blindly", async () => {
  const {ctx, lease, request, path} = await meter();
  await reserve(ctx, lease, request);
  await beginSubmission(ctx, lease, request.operationId);
  await reserve(ctx, lease, {...request, operationId: "reserved"});
  await data(api(h, "/jobs/" + lease.jobId + "/cancel", {commandId: "cancel"}));
  for (const op of [request.operationId, "reserved"]) {
    expect(await data(api(h, "/operations/" + op))).toMatchObject({status: "reconciling", actual: null});
    await expect(beginSubmission(ctx, lease, op)).rejects.toMatchObject({code: "RECONCILIATION_REQUIRED"});
  }
  expect(await data(api(h, path))).toMatchObject({available: 20, reserved: 80});
  await refund(ctx, "reserved", hex("d"));
  await settle(ctx, request.operationId, 25, hex("e"));
  expect(await data(api(h, path))).toMatchObject({available: 75, reserved: 0});
});

async function meter() {
  const ctx = context(h);
  const j = await queued(h);
  const lease = await claim(ctx, j.jobId, "runner");
  const {accountId} = await openAccount(ctx, "credits", 100);
  const request = {operationId, accountId, provider: "gemini" as const, model: "cloud", effort: "high",
    requestDigest: hex("a"), reserved: 40};
  return {ctx, lease, request, path: "/accounts/" + accountId};
}

it("reserves and charges once under retries, rejecting payload changes and duplicate submissions", async () => {
  const {ctx, lease, request, path} = await meter();
  const reservations = await Promise.all(attempts.map(() => reserve(ctx, lease, request)));
  expect(reservations[0]).toEqual(reservations[1]);
  expect(await data(api(h, path))).toMatchObject({available: 60, reserved: 40, version: 1});
  await expect(reserve(ctx, lease, {...request, model: "other"})).rejects.toMatchObject({code: "OPERATION_CONFLICT"});
  const submissions = await Promise.allSettled(attempts.map(() => beginSubmission(ctx, lease, operationId)));
  expect(submissions.filter(s => s.status === "fulfilled")).toHaveLength(1);
  const results = await Promise.all(attempts.map(() => settle(ctx, operationId, 32, hex("b"))));
  expect(results[0]).toEqual(results[1]);
  expect(await reserve(ctx, lease, request)).toMatchObject({status: "settled", actual: 32});
  await expect(settle(ctx, operationId, 33, hex("b"))).rejects.toMatchObject({code: "OPERATION_CONFLICT"});
  await expect(refund(ctx, operationId, hex("b"))).rejects.toMatchObject({code: "OPERATION_CONFLICT"});
  expect(await data(api(h, path))).toMatchObject({available: 68, reserved: 0, version: 2});
  const entries = await data(api(h, path + "/ledger"));
  expect(entries).toHaveLength(2);
  expect(entries.filter((e: {kind: string}) => e.kind === "settle")).toHaveLength(expectedSettlements);
  expect(() => h.db.sqlite.exec("DELETE FROM studio_ledger")).toThrow(/append-only/);
});

it("rolls back the entire batch on insufficient balance and refunds once", async () => {
  const {ctx, lease, request, path} = await meter();
  await expect(reserve(ctx, lease, {...request, reserved: 101})).rejects.toMatchObject({code: "BUDGET_EXCEEDED"});
  expect((await api(h, "/operations/" + operationId)).status).toBe(404);
  expect(await data(api(h, path + "/ledger"))).toEqual([]);
  await reserve(ctx, lease, request);
  await expect(settle(ctx, operationId, 101, hex("b"))).rejects.toMatchObject({code: "BUDGET_EXCEEDED"});
  expect(await data(api(h, "/operations/" + operationId))).toMatchObject({status: "reserved", actual: null});
  expect(await data(api(h, path))).toMatchObject({available: 60, reserved: 40, version: 1});
  await refund(ctx, operationId, hex("c"));
  await refund(ctx, operationId, hex("c"));
  expect(await data(api(h, path))).toMatchObject({available: 100, reserved: 0, version: 2});
  expect(await data(api(h, path + "/ledger"))).toHaveLength(2);
});

it("keeps an unknown result pending across cancellation, then settles without touching newer revisions", async () => {
  const {ctx, lease, request, path} = await meter();
  await reserve(ctx, lease, request);
  await beginSubmission(ctx, lease, operationId);
  await pendingReconciliation(ctx, operationId, "upstream1");
  expect(await reserve(ctx, lease, request)).toMatchObject({status: "reconciling", externalJobId: "upstream1"});
  await expect(beginSubmission(ctx, lease, operationId)).rejects.toMatchObject({code: "RECONCILIATION_REQUIRED"});
  await expect(pendingReconciliation(ctx, operationId, "upstream2")).rejects.toMatchObject({code: "OPERATION_CONFLICT"});
  await data(api(h, "/jobs/" + lease.jobId + "/cancel", {commandId: "cancel"}));
  const project = "/projects/" + lease.projectId;
  const newer = await data(api(h, project + "/commands", {commandId: "new", baseRevision: 1,
    change: {kind: "prompt", prompt: "Start over."}}));
  const nextLease = await claim(ctx, newer.jobId, "runner");
  await commit(ctx, nextLease, {source: await source(), keep: true});
  expect(await data(api(h, "/projects/" + nextLease.projectId))).toMatchObject({bestRevision: null});
  await data(api(h, "/projects/" + nextLease.projectId + "/commands", {commandId: "explicitKeep", baseRevision: 2,
    change: {kind: "keep", revision: 2}}));
  const before = await data(api(h, project));
  expect(before).toMatchObject({currentRevision: 2, bestRevision: 2});
  await reconcile(ctx, operationId, {actual: 21, receiptDigest: hex("d")});
  expect(await data(api(h, project))).toEqual(before);
  expect(await data(api(h, path))).toMatchObject({available: 79, reserved: 0});
  expect(await data(api(h, "/jobs/" + lease.jobId))).toMatchObject({status: "cancelled"});
  expect(await (await api(h, "/jobs/" + lease.jobId + "/events")).text()).toContain('"status":"cancelled"');
  await expect(commit(ctx, lease, {source: await source(), keep: true})).rejects.toMatchObject({code: "STALE_LEASE"});
});

it("does not expose account and operation bindings to another tenant or allow client settlement", async () => {
  const {ctx, lease, request, path} = await meter();
  await reserve(ctx, lease, request);
  for (const p of [path, path + "/ledger", "/operations/" + operationId]) {
    expect((await api(h, p, undefined, viewer)).status).toBe(404);
  }
  await expect(settle(context(h, viewer), operationId, 0, hex("c"))).rejects.toMatchObject({status: 404});
  expect((await api(h, "/operations/" + operationId + "/settle", {actual: 0})).status).toBe(403);
  expect((await api(h, "/runner/claim", lease)).status).toBe(403);
});
