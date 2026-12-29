import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { beforeAll, expect, it, vi } from "vitest";
import { claim, openAccount, refund, reserve, settle } from "../../src/studio/index.js";
import { account, ledger } from "../../src/studio/ledger.js";
import { workspace } from "../../src/studio/workspace.js";
import { context, harness, hex, owner, portal, queued } from "./harness.js";

const migration = readFileSync(new URL("../../migrations/0014_studio_message_milestone_index.sql", import.meta.url), "utf8");
const seeds = Array.from({length: 128}, (_, i) => Math.imul(i + 1, 0x9e3779b1) >>> 0);

// Independent xorshift32 streams let Vitest replay one failing case by seed.
function random(seed: number) {
  return (bound: number) => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return (seed >>> 0) % bound;
  };
}

let history: string, best: string, chat: string;
beforeAll(async () => {
  const h = await harness();
  const spy = vi.spyOn(h.db, "prepare");
  try {
    const {projectId} = await queued(h);
    spy.mockClear();
    await workspace(context(h), projectId, new URLSearchParams(), portal);
    const queries = spy.mock.calls.map(([sql]) => sql);
    const find = (pattern: RegExp) => {
      const matches = queries.filter(sql => pattern.test(sql));
      expect(matches).toHaveLength(1);
      return matches[0]!;
    };
    history = find(/r\.revision\s*</);
    best = find(/r\.revision\s*=\s*p\.best_revision\s*$/);
    chat = find(/m\.message_id\s*</);
  } finally {
    spy.mockRestore();
    h.close();
  }
});

function seedHistory(db: DatabaseSync, copies = () => 1) {
  db.prepare(`INSERT INTO studio_projects(project_id,owner_id,engine,created_at,updated_at,revision_count)
    VALUES ('target',?,'three-3d','now','now',21)`).run(owner);
  const job = db.prepare(`INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,
    base_revision,kind,stage,status,claimable_at) VALUES (?,'target',?,?,'hash',?,'author','done','succeeded','now')`);
  const revision = db.prepare(`INSERT INTO studio_revisions VALUES ('target',?,?,?,'b','c','src','a','f','now')`);
  const milestone = db.prepare(`INSERT INTO studio_messages(project_id,revision,kind,body,dedupe_key,created_at)
    VALUES ('target',?,'milestone',?,?,'now')`);
  const summaries: (string | null)[] = [];
  for (let i = 1; i <= 21; i++) {
    const id = "job" + i;
    job.run(id, owner, id, i - 1);
    revision.run(i, i === 1 ? null : i - 1, id);
    let summary = null;
    for (let j = copies(); j > 0; j--) {
      summary = id + "-" + j;
      milestone.run(i, summary, summary);
    }
    summaries.unshift(summary);
  }
  db.exec("UPDATE studio_projects SET current_revision=21,best_revision=7 WHERE project_id='target'");
  return summaries;
}

function append(db: DatabaseSync, project: string, count: number, prefix: string) {
  db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<?)
    INSERT INTO studio_messages(project_id,kind,body,dedupe_key,created_at)
    SELECT ?,'user','text',?||n,'now' FROM seq`).run(count, project, prefix);
}

const seek = /SEARCH m USING .*idx_studio_messages_milestone \(project_id=\? AND revision=\?\)/;

// Count candidates before residual filters. D1 shim rows_read only counts returned rows.
// Also check the original statement so instrumentation cannot hide a plan or result change.
function measure(db: DatabaseSync) {
  let visits = 0;
  db.function("visit", (_messageId) => { visits++; return 1; });
  return (sql: string, ...cursor: number[]) => {
    const args = [owner, "target", ...cursor];
    const plan = (query: string) => db.prepare("EXPLAIN QUERY PLAN " + query)
      .all(...args).map(row => row.detail).join("\n");
    const probe = sql.replace(/(FROM studio_messages m\b.*?WHERE )/s, "$1visit(m.message_id) AND ");
    const original = plan(sql);
    expect(plan(probe)).toBe(original);
    const rows = db.prepare(sql).all(...args);
    visits = 0;
    expect(db.prepare(probe).all(...args)).toEqual(rows);
    return {rows, visits, plan: original};
  };
}

it.each([200, 2000, 10000])("seeks one milestone per revision behind %i ordinary messages", async count => {
  const h = await harness("0013_d1_read_indexes.sql");
  const db = h.db.sqlite;
  try {
    expect(db.prepare("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    const summaries = seedHistory(db);
    append(db, "target", count, "user");
    const read = measure(db);
    const before = read(history, 22);
    expect(before.plan).toMatch(/SEARCH m USING .*studio_messages_page \(project_id=\?\)/);
    expect(before.visits).toBeGreaterThanOrEqual(21 * count);
    db.exec(migration);
    db.exec(migration);
    const after = read(history, 22);
    expect(after.plan).toMatch(seek);
    expect(after.visits).toBe(21);
    expect(after.rows.map(row => row.summary)).toEqual(summaries);
    expect(JSON.stringify(after.rows)).toBe(JSON.stringify(before.rows));
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { h.close(); }
});

function seedProjects(db: DatabaseSync, tenants: number, projects: number) {
  for (let i = 1; i < tenants; i++) {
    const user = "tenant" + i;
    db.prepare("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES (?,?,?,'now','now')")
      .run(user, user, user);
  }
  for (let i = 1; i < projects; i++) {
    const tenant = i % tenants;
    db.prepare(`INSERT INTO studio_projects(project_id,owner_id,engine,created_at,updated_at)
      VALUES (?,?,'three-3d','now','now')`).run("p" + i, tenant ? "tenant" + tenant : owner);
  }
}

it.each(seeds)("F01 bounds fixed workspace pages at 10x history, seed %i", async seed => {
  const next = random(seed);
  const tenants = 2 + next(4);
  const projects = tenants + next(5);
  const density = Array.from({length: projects}, () => 1 + next(24));
  const h = await harness();
  const db = h.db.sqlite;
  try {
    const summaries = seedHistory(db, () => next(4));
    append(db, "target", 41, "page");
    const cursor = Number(db.prepare("SELECT max(message_id) AS id FROM studio_messages").get()!.id) + 1;
    const read = measure(db);
    function pages(counts: number[], scale: 1 | 10) {
      const extra = scale === 1 ? 1 : 9;
      counts.forEach((n, i) => append(db, i ? "p" + i : "target", n * extra, "batch" + scale + "-"));
      const page = read(history, 22), chosen = read(best), messages = read(chat, cursor);
      const info = JSON.stringify({seed, tenants: Math.min(tenants, counts.length), messages: counts.map(n => n * scale)});
      for (const result of [page, chosen]) {
        expect(result.plan, info).toMatch(seek);
        expect(result.visits, info + "\n" + result.plan).toBe(result.rows.filter(r => r.summary !== null).length);
      }
      expect(page.rows.map(r => r.summary), info).toEqual(summaries);
      expect(chosen.rows.map(r => r.summary), info).toEqual([summaries[21 - 7]]);
      expect(messages.plan, info).toMatch(/studio_messages_page \(project_id=\? AND message_id<\?\)/);
      expect(messages.visits, info + "\n" + messages.plan).toBe(41);
      return [page, chosen, messages];
    }
    function check(counts: number[]) {
      db.exec("ROLLBACK TO fixture");
      seedProjects(db, Math.min(tenants, counts.length), counts.length);
      const baseline = pages(counts, 1);
      expect(pages(counts, 10)).toEqual(baseline);
    }
    db.exec("SAVEPOINT fixture");
    try {
      check(density);
    } catch (error) {
      // Remove unrelated projects first, then bisect the target history.
      let low = 1, high = density[0]!;
      while (low <= high) {
        const n = (low + high) >>> 1;
        try { check([n]); low = n + 1; }
        catch (smaller) { error = smaller; high = n - 1; }
      }
      throw error;
    }
  } finally { h.close(); }
});

it.each(seeds)("F01 conserves credits across interleaved retries and expiry, seed %i", async seed => {
  const next = random(seed);
  const h = await harness();
  const db = h.db.sqlite;
  try {
    const ctx = context(h);
    const job = await queued(h);
    const lease = await claim(ctx, job.jobId, "runner");
    const initial = 500 + next(500);
    const {accountId} = await openAccount(ctx, "credits", initial);
    const operations = Array.from({length: 4 + next(5)}, (_, i) => {
      const reserved = 1 + next(60);
      const request = {operationId: "op" + i, accountId, reserved, requestDigest: hex(String(i)),
        provider: "gemini" as const, model: "cloud", effort: "high"};
      // Every trace has both a refund and a nonzero charge, plus variable partial charges.
      const actual = i === 0 ? null : i === 1 ? reserved : next(3) ? next(reserved + 1) : null;
      return {request, actual};
    });
    type Usage = typeof operations[number];
    const seen = new Map<string, {availableDelta: number; reservedDelta: number}>();
    const changes = db.prepare("SELECT total_changes() AS n");
    let held = 0, spent = 0, refunds = 0;
    async function checkBalances(info: string) {
      const {available, reserved, version} = await account(ctx, accountId);
      expect({reserved, version}, info).toEqual({reserved: held, version: seen.size});
      expect(available + reserved + spent, info).toBe(initial + refunds);
    }

    // Logical events are keyed by operation and phase. The server assigns fresh
    // ledger row IDs, so even a replay with a net zero delta must make no writes.
    async function apply({request, actual}: Usage, close: boolean) {
      const {operationId, reserved} = request;
      const outcome = actual === null ? "refund" : "settle";
      const key = operationId + "/" + (close ? outcome : "reserve");
      const duplicate = seen.has(key);
      const info = JSON.stringify({seed, key, duplicate, reserved, actual, step: seen.size});
      const before = changes.get()!.n;
      const result = !close ? reserve(ctx, lease, request)
        : actual === null ? refund(ctx, operationId, hex("e")) : settle(ctx, operationId, actual, hex("f"));
      const closed = close || seen.has(operationId + "/" + outcome);
      const operation = await result.catch(cause => { throw new Error("Usage replay failed " + info, {cause}); });
      expect(operation, info).toMatchObject({
        operationId, reserved, status: closed ? (actual === null ? "refunded" : "settled") : "reserved",
        actual: closed ? actual ?? 0 : null,
      });
      if (duplicate) {
        expect(changes.get()!.n, info).toBe(before);
      } else {
        seen.set(key, {
          availableDelta: close ? reserved - (actual ?? 0) : -reserved,
          reservedDelta: close ? -reserved : reserved,
        });
        held += close ? -reserved : reserved;
        // A refund returns the full hold, never an extra credit. Count that
        // principal in gross spending and its reversal on the other side.
        if (close) spent += actual ?? reserved;
        if (close && actual === null) refunds += reserved;
      }
      await checkBalances(info);
    }

    const failed = {...operations[0]!.request, operationId: "failed", reserved: initial + 1};
    await expect(reserve(ctx, lease, failed)).rejects.toMatchObject({code: "BUDGET_EXCEEDED"});
    await checkBalances("failed reservation");
    const pending: Usage[] = [];
    const finish = async () => {
      const [op] = pending.splice(next(pending.length), 1);
      await apply(op!, true);
      await apply(op!, true);
    };
    for (const op of operations) {
      await apply(op, false);
      pending.push(op);
      await apply(pending[next(pending.length)]!, false);
      if (pending.length > 1 && next(2)) await finish();
    }
    h.clock.advanceSeconds(61 + next(120));
    await expect(reserve(ctx, lease, {...failed, reserved: 1})).rejects.toMatchObject({code: "STALE_LEASE"});
    await checkBalances("expired lease");
    // Trusted settlement remains valid after the runner lease expires.
    while (pending.length) await finish();
    await apply(operations[next(operations.length)]!, false);
    const entries = await ledger(ctx, accountId);
    expect(entries).toHaveLength(seen.size);
    for (const {operationId, kind, availableDelta, reservedDelta} of entries) {
      const key = operationId + "/" + kind;
      expect({availableDelta, reservedDelta}, key).toEqual(seen.get(key));
      seen.delete(key);
    }
    expect(seen.size).toBe(0);
    expect(new Set(entries.map(e => e.createdAt)).size).toBe(2);
    const charges = db.prepare(`SELECT operation_id, status, actual FROM studio_operations ORDER BY operation_id`).all();
    expect(charges).toEqual(operations.map(({request, actual}) => ({
      operation_id: request.operationId, status: actual === null ? "refunded" : "settled", actual: actual ?? 0,
    })));
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { h.close(); }
});
