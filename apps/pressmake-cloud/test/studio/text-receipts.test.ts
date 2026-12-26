import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { beginSubmission, claim, heartbeat, openAccount, reserve } from "../../src/studio/index.js";
import { commitSettlement, operation } from "../../src/studio/ledger.js";
import { digest } from "../../src/studio/core.js";
import { api, context, data, harness, hex, queued } from "./harness.js";

it.each(["text", "media", "settled", "cancelled"])("upgrades only live text proofs from 0011 (%s)", async scenario => {
  const h = await harness("0011_play_trials_official.sql");
  const db = h.db.sqlite;
  const ctx = context(h);
  const service = "accounting-service-token".repeat(2);
  Object.assign(h.env, { STUDIO_RECONCILE_TOKEN: service });
  try {
    const j = await queued(h);
    const lease = await claim(ctx, j.jobId, "runner");
    const {accountId} = await openAccount(ctx, "tokens", 1000);
    const operationId = "legacy";
    const requestDigest = hex("a");
    const binding = { operationId, requestDigest, provider: "gemini", model: "cloud", effort: "high" } as const;
    const route = { ...binding, estimate: 80 };
    const request = {
      operationId, requestDigest, jobId: j.jobId, projectId: j.projectId,
      choice: { mode: "explicit", provider: binding.provider, model: binding.model, effort: binding.effort },
      permittedProviders: [binding.provider], allowExternalAssets: true,
      required: [scenario === "media" ? "image" : "text", "metering"], contextTokens: 200, billingUnit: "tokens", budget: 1000,
    };
    const submission = { kind: scenario === "media" ? "media" : "text", operation: { request, route } };
    await reserve(ctx, lease, { ...binding, accountId, reserved: 80 });
    await beginSubmission(ctx, lease, operationId);
    await heartbeat(ctx, lease, { stage: "submitted", checkpoint: { phase: { stage: "submitted", submission } } });
    if (scenario === "cancelled") await data(api(h, "/jobs/" + j.jobId + "/cancel", { commandId: "halt" }));
    if (scenario === "settled") {
      // Reproduce the 0011 first receipt without depending on any 0012 columns.
      await commitSettlement(ctx, await operation(ctx, operationId), { actual: 57, receiptDigest: hex("b") }, []);
    }
    const before = db.prepare("SELECT * FROM studio_operations").all();
    db.exec(readFileSync(new URL("../../migrations/0012_studio_text_receipts.sql", import.meta.url), "utf8"));
    expect(db.prepare("SELECT * FROM studio_operations").all()).toEqual(before);
    const proof = () => db.prepare("SELECT usage_digest,reply_digest FROM studio_text_receipts").all();
    expect(proof()).toEqual([]);
    const usage = { operationId, requestDigest, outcome: { actual: 57, receiptDigest: hex("b") } };
    const reply = { usage: 57, tool: { name: "list_dir" } };
    const complete = { ...usage, reply, outcome: { actual: 57, receiptDigest: await digest(reply) } };
    const deliver = (body: unknown) => api(h, "/supervisor/reconcile", body, service);
    await data(deliver(usage));
    if (scenario === "text") {
      await Promise.all([data(deliver(complete)), data(deliver(complete))]);
      expect(proof()).toEqual([{usage_digest: hex("b"), reply_digest: complete.outcome.receiptDigest}]);
      expect((await data(api(h, "/jobs/" + j.jobId))).stage).toBe("reply");
    } else {
      expect((await deliver(complete)).ok).toBe(false);
      expect(proof()).toEqual([]);
      if (scenario === "cancelled") expect((await data(api(h, "/jobs/" + j.jobId))).status).toBe("cancelled");
    }
    expect(await data(api(h, "/accounts/" + accountId))).toMatchObject({available: 943, reserved: 0});
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { h.close(); }
});
