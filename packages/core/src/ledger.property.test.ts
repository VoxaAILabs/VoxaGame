import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CostLedgerEntry } from "@pressmake/protocol";
import { expect, it } from "vitest";
import { CommandPayloadMismatchError, LedgerConflictError, LocalLedger } from "./ledger.js";
import { makeFakeSession } from "./turn-recovery.fixture.js";

const seeds = Array.from({ length: 128 }, (_, i) => Math.imul(i + 1, 0x9e3779b1) >>> 0);
const createdAt = "2026-01-01T00:00:00.000Z";
const provider = "fixture", model = "test";
const initialCredits = 100_000;
// Exactly representable in SQLite REAL. No rounding tolerance in the oracle.
const creditsPerDollar = 1024;

function random(seed: number) {
  return (bound: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % bound;
  };
}

function createProject(db: LocalLedger, projectId: string) {
  db.createProject({ projectId, name: projectId, engineId: "phaser-2d", skeletonId: "blank",
    servingProfile: "standard-static", createdAt });
}

function command(projectId: string, commandId: string, workerEpoch = 1, expectedCasVersion = 0) {
  return { projectId, commandId, workerEpoch, expectedCasVersion, expectedRevision: 0 as const,
    kind: "create" as const, prompt: "Build a game", createdAt, expiresAt: "2099-01-01T00:00:00.000Z" };
}

function imageCost(projectId: string, attemptId: string, credits: number): CostLedgerEntry {
  return { projectId, attemptId, entryId: attemptId + "-image", category: "image", provider, model,
    inputTokens: 0, outputTokens: 0, costUsd: credits / creditsPerDollar, succeeded: true, createdAt };
}

// Each yield lets another project advance while this project keeps its own lease.
// IDs for asset operations deliberately collide across projects and all charges share a timestamp.
function* exerciseProject(db: LocalLedger, projectId: string, other: string, pick: ReturnType<typeof random>) {
  const entries: CostLedgerEntry[] = [];
  let balance = initialCredits, paid = 0, failed = 0, input = 0, output = 0, turns = 0, images = 0;
  let prior: Parameters<LocalLedger["recordAssetOpCompletion"]>[0] | undefined;
  function check() {
    const total = db.getProjectTotalCost(projectId);
    strictEqual(balance + total.totalUsd * creditsPerDollar, initialCredits);
    deepStrictEqual(total, {
      totalUsd: (paid + failed) / creditsPerDollar, succeededUsd: paid / creditsPerDollar,
      failedAndRetryUsd: failed / creditsPerDollar, entryCount: turns + images,
    });
    deepStrictEqual(db.getProjectCostSummary(projectId), {
      totalUsd: total.totalUsd, totalInputTokens: input, totalOutputTokens: output,
      llmTurns: turns, imageGenerations: images,
    });
    deepStrictEqual(db.listProjectCosts(projectId, entries.length + 1), entries);
  }

  check();
  for (let round = 0; round < 2; round++) {
    const attemptId = projectId + "-" + round;
    const cmd = command(projectId, "cmd-" + attemptId);
    const opened = db.beginOrReplayAttempt(cmd, attemptId);
    expect(opened.replayed).toBe(false);
    expect(db.beginOrReplayAttempt(cmd, "retry-" + attemptId)).toMatchObject({ replayed: true, attempt: opened.attempt });
    expect(() => db.beginOrReplayAttempt({ ...cmd, prompt: "Changed" }, "conflict")).toThrow(CommandPayloadMismatchError);
    if (prior) {
      // A retry under a fresh attempt cannot charge an already settled operation.
      db.recordAssetOpCompletion({ ...prior, costEntry: { ...prior.costEntry, attemptId, entryId: attemptId + "-retry" } });
      check();
    }
    yield;

    for (let i = 0, count = 1 + pick(7); i < count; i++) {
      const credits = 1 + pick(512), succeeded = pick(3) === 0;
      const entry: CostLedgerEntry = { projectId, attemptId, entryId: attemptId + "-usage-" + i,
        provider, model, category: "llm", costUsd: credits / creditsPerDollar,
        succeeded, inputTokens: pick(2048), outputTokens: pick(512), createdAt };
      db.recordCost(entry, 1);
      entries.unshift(entry);
      turns++;
      input += entry.inputTokens;
      output += entry.outputTokens;
      balance -= credits;
      if (succeeded) paid += credits;
      else failed += credits;
      // Raw events reject duplicates at the primary key, unlike replayable receipts.
      expect(() => db.recordCost(entry, 1)).toThrow(/UNIQUE constraint failed: cost_ledger.entry_id/);
      expect(() => db.recordCost({ ...entry, entryId: entry.entryId + "-foreign", projectId: other }))
        .toThrow(/does not belong/);
      check();
      yield;
    }

    const key = { projectId, providerAccountId: "account", idempotencyKey: "op-" + round,
      logicalFingerprint: "fingerprint-" + round, slotId: "hero", provider, model };
    const quoted = 2 + pick(1024);
    db.upsertAssetGenerationOp({ ...key, costUsd: quoted / creditsPerDollar,
      generationInput: { effectivePrompt: "Hero", provider, model, previewOnly: true } });
    check(); // No candidate yet.
    const candidateId = attemptId + "-candidate";
    db.upsertAssetGenerationOp({ ...key, candidateId });
    images++;
    balance -= quoted;
    paid += quoted;
    check();
    yield;

    // Local costs are nonnegative. Model partial refunds and full reversals by
    // correcting the unsettled preview price, never by inserting negative usage.
    const refund = round === 0 ? 1 + pick(quoted - 1) : quoted;
    const net = quoted - refund;
    const costUsd = net / creditsPerDollar;
    db.upsertAssetGenerationOp({ ...key, costUsd });
    db.upsertAssetGenerationOp({ ...key, costUsd });
    balance += refund;
    paid -= refund;
    check();
    yield;

    if (round === 0 || pick(2)) {
      const costEntry = imageCost(projectId, attemptId, net);
      const receipt = { ...key, candidateId, costUsd, costEntry, completedResultJson: JSON.stringify({ candidateId }) };
      db.recordAssetOpCompletion(receipt);
      entries.unshift(costEntry);
      check(); // Promotion replaces the preview, with no new charge or image.
      db.recordAssetOpCompletion({ ...receipt, costEntry: { ...costEntry, entryId: "replay-" + attemptId } });
      expect(() => db.recordAssetOpCompletion({ ...receipt, logicalFingerprint: "different" }))
        .toThrow(CommandPayloadMismatchError);
      expect(db.getAssetGenerationOp(projectId, key.providerAccountId, key.idempotencyKey))
        .toMatchObject({ costRecorded: true, costUsd, candidateId, completedResultJson: receipt.completedResultJson });
      prior = receipt;
    }
    db.finishAttemptUnsuccessful({ ...cmd, attemptId, expectedWorkerEpoch: 1,
      status: "failed", errorCode: "TEST", errorMessage: "Retry" });
    check();
    yield;
  }
  check();
}

it.each(seeds)("conserves project costs and unique events with seed %i", seed => {
  const db = new LocalLedger(":memory:");
  try {
    const pick = random(seed);
    const projects = Array.from({ length: 2 + pick(3) }, (_, i) => "project-" + i);
    for (const id of projects) createProject(db, id);
    const active = projects.map((id, i) => exerciseProject(db, id, projects[(i + 1) % projects.length]!, pick));
    while (active.length) {
      const i = pick(active.length);
      if (active[i]!.next().done) active.splice(i, 1);
    }
  } finally {
    db.close();
  }
});

it("fences stale writers across independent WAL connections, generations, epochs and CAS changes", async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ledger-property-"));
  const file = path.join(root, "ledger.sqlite");
  const a = new LocalLedger(file), b = new LocalLedger(file);
  try {
    const snapshot = await makeFakeSession().exportSnapshot();
    const base = "a".repeat(64), head = "b".repeat(64), stale = "c".repeat(64);
    for (const seed of seeds.slice(0, 12)) {
      const pick = random(seed);
      const [owner, rival] = pick(2) ? [a, b] as const : [b, a] as const;
      const projectId = "project-" + seed;
      createProject(owner, projectId);
      owner.setProjectBaseline(projectId, base, snapshot);
      let generation = 0, epoch = 1;
      for (let i = 0, count = 2 + pick(3); i < count; i++) {
        const attemptId = projectId + "-" + i;
        const cmd = command(projectId, "cmd-" + attemptId, epoch);
        owner.beginAttempt(cmd, attemptId);
        expect(() => rival.beginAttempt({ ...cmd, commandId: "contest" }, "other")).toThrow(/active attempt/);
        const lease = { projectId, attemptId, sessionId: "session", workerEpoch: epoch, baseRevision: 0, casVersion: 0 };
        expect(() => rival.bindAuthor({ ...lease, casVersion: 1 }, () => true)).toThrow(LedgerConflictError);
        let current = true;
        const writer = owner.bindAuthor(lease, () => current, { originalRequest: cmd.prompt });
        expect(writer.lease.generation).toBeGreaterThan(generation);
        generation = writer.lease.generation;
        if (i) expect(rival.hasNewerAuthor(projectId, projectId + "-0")).toBe(true);
        owner.recordWorkingHead(writer, head);
        expect(() => rival.recordWorkingHead(writer, stale)).toThrow(/Unrecognized writer/);
        current = false;
        expect(() => owner.recordWorkingHead(writer, stale)).toThrow(LedgerConflictError);
        current = true;
        const late = imageCost(projectId, attemptId, 1);
        expect(() => rival.recordCost(late, epoch + 1)).toThrow(/lease/);
        const previous = epoch;
        epoch = rival.bumpWorkerEpoch(projectId);
        expect(epoch).toBe(previous + 1);
        expect(() => owner.recordWorkingHead(writer, stale)).toThrow(/lease/);
        expect(() => owner.recordCost(late, previous)).toThrow(/lease/);
        expect(() => owner.beginAttempt({ ...cmd, commandId: "expired" }, "late")).toThrow(/Stale workerEpoch/);
        expect(rival.getCreationPointers(projectId).workingHead).toMatchObject({ generation, sourceRev: head });
        expect(rival.getProjectTotalCost(projectId).entryCount).toBe(0);
      }
      const maintenance = rival.acquireMaintenanceLease(projectId, { leaseId: "maint-" + seed, expectedWorkerEpoch: epoch });
      expect(rival.commitUpdatedBaseline({ ...maintenance, projectId, expectedCasVersion: 0,
        previousSourceRev: base, sourceRev: head })).toBe(1);
      expect(rival.releaseMaintenanceLease(projectId, maintenance.leaseId)).toBe(true);
      rival.markWorkspaceSynced(projectId, 1);
      expect(() => owner.beginAttempt(command(projectId, "stale-cas", epoch), "late")).toThrow(/Monotonic CAS/);
      expect(owner.getProjectSyncState(projectId)).toMatchObject({ activeAttemptId: null, workerEpoch: epoch, casVersion: 1 });
      owner.beginAttempt(command(projectId, "new-" + seed, epoch, 1), "next-" + seed);
      expect(() => rival.recordCost(imageCost(projectId, projectId + "-0", 1), epoch)).toThrow(/lease/);
      expect(rival.getProjectTotalCost(projectId).entryCount).toBe(0);
    }
  } finally {
    a.close();
    b.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// Real handoffs change several fields together. Advance only one field in the
// fixture so a missing generation or CAS predicate cannot hide behind another.
it.each([
  "UPDATE author_writers SET generation = generation + 1",
  "UPDATE projects SET cas_version = cas_version + 1",
])("rejects an otherwise live writer after %s", sql => {
  const root = mkdtempSync(path.join(os.tmpdir(), "ledger-fence-"));
  const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
  const peer = new DatabaseSync(ledger.dbPath);
  try {
    const projectId = "project", attemptId = "attempt";
    createProject(ledger, projectId);
    ledger.beginAttempt(command(projectId, "create"), attemptId);
    const writer = ledger.bindAuthor({ projectId, attemptId, sessionId: "session", workerEpoch: 1,
      casVersion: 0, baseRevision: 0 }, () => true);
    ledger.recordWorkingHead(writer, "a".repeat(64));
    peer.exec(sql);
    ledger.assertActiveLease(projectId, attemptId, 1);
    expect(() => ledger.recordWorkingHead(writer, "b".repeat(64))).toThrow(LedgerConflictError);
    expect(ledger.getCreationPointers(projectId).workingHead?.sourceRev).toBe("a".repeat(64));
  } finally {
    peer.close();
    ledger.close();
    rmSync(root, { recursive: true, force: true });
  }
});
