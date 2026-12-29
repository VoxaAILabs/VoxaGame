import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import * as catalog from "../src/play/catalog.js";
import { api, createHarness, seed } from "./play/seed.js";
import { api as studio, data, harness, queued } from "./studio/harness.js";

const guard = readFileSync(new URL("../ops/release-guard.sql", import.meta.url), "utf8");
const migration = readFileSync(new URL("../migrations/0013_d1_read_indexes.sql", import.meta.url), "utf8");

function plan(db: DatabaseSync, sql: string) {
  return db.prepare("EXPLAIN QUERY PLAN " + sql).all().map(row => String(row.detail));
}

afterEach(() => { vi.restoreAllMocks(); });

it("bounds ledger visits for both the existing release check and the pre-migration guard", async () => {
  const h = createHarness("0012_studio_text_receipts.sql");
  const db = h.db.sqlite;
  try {
    await seed(h, 1);
    db.exec(`
      INSERT INTO studio_accounts VALUES ('a','tenant','unit',1000,0,0);
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<297)
      INSERT INTO studio_operations(operation_id,account_id,job_id,provider,model,effort,
        request_digest,reserved,actual,receipt_digest,status)
        SELECT 'op'||n,'a','job1','provider','model','high','hash',1,1,'proof','settled' FROM seq;
      INSERT INTO studio_ledger SELECT 'r'||operation_id,'a',operation_id,'reserve',-1,1,'now' FROM studio_operations;
      INSERT INTO studio_ledger SELECT 's'||operation_id,'a',operation_id,'settle',0,-1,'now' FROM studio_operations;
      INSERT INTO studio_ledger SELECT 'c'||operation_id,'a',operation_id,'correct',1,0,'now' FROM studio_operations LIMIT 68;
    `);
    const unpinned = guard.replace(" INDEXED BY studio_single_charge", "");
    const baseline = db.prepare(unpinned).get();
    expect(Object.values(baseline!)).toEqual(Array(11).fill(0));

    // Count candidate ledger entries at the join, not the single returned
    // aggregate row. The harness's D1 metadata only counts returned rows.
    let visits = 0;
    db.function("visit", (_eventKey) => { visits++; return 1; });
    function measure(query: string) {
      visits = 0;
      const instrumented = query.replace("ON o.account_id=l.account_id", "ON visit(l.event_key) AND o.account_id=l.account_id");
      expect(db.prepare(instrumented).get()).toEqual(baseline);
      return visits;
    }
    // Reproduce the account-only plan even on SQLite versions that would
    // choose a different index for the old schema.
    const historyVisits = measure(guard.replace("studio_single_charge", "studio_account_history"));
    expect(historyVisits).toBe(297 * 662);
    expect(measure(guard)).toBe(594);
    db.exec(migration);
    for (const query of [
      "SELECT count(*) FROM studio_operations WHERE job_id=?",
      "SELECT operation_id FROM studio_operations WHERE job_id=? ORDER BY rowid",
    ]) {
      expect(plan(db, query)).toEqual([expect.stringMatching(/SEARCH studio_operations USING .*studio_operations_by_job/)]);
    }
    expect(plan(db, unpinned).join("\n")).toMatch(/studio_ledger_operation \(account_id=\? AND operation_id=\?\)/);
    const indexedVisits = measure(unpinned);
    expect(indexedVisits).toBeLessThanOrEqual(662);
    expect(indexedVisits).toBeGreaterThanOrEqual(594);
    expect(indexedVisits).toBeLessThan(historyVisits * 0.05);

    // A missing pair must remain visible through the LEFT JOIN. Corrections
    // affect account holds but cannot substitute for a missing base charge.
    db.exec(`
      INSERT INTO studio_operations(operation_id,account_id,job_id,provider,model,effort,
        request_digest,reserved,status) VALUES ('missing','a','job1','provider','model','high','hash',1,'refunded');
      INSERT INTO studio_ledger VALUES ('adjust','a','missing','correct',0,1,'now');
    `);
    expect(db.prepare(guard).get()).toMatchObject({base_mismatch: 1, hold_mismatch: 1});
    expect(db.prepare(guard).get()).toEqual(db.prepare(unpinned).get());
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally { h.close(); }
});

it("uses one idle range probe and still claims queued jobs and expired leases", async () => {
  const h = await harness();
  try {
    const token = "runner".repeat(8);
    Object.assign(h.env, {PLAY_FEED_ENABLED: "1", STUDIO_RUNNER_TOKEN: token, PLAY_LEGACY_RENEWAL_ENABLED: "0"});
    const pull = () => data(studio(h, "/supervisor/claim", {moments: true, includeRenewal: true}, token));
    const db = h.db.sqlite;
    await seed(h, 1);
    db.exec(`
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1000)
      INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,base_revision,kind,stage,status,claimable_at)
        SELECT 'done'||n,'draft1','alice','done'||n,'hash',0,'build','built','succeeded','now' FROM seq;
    `);
    const statements = vi.spyOn(h.db, "prepare");
    expect(await pull()).toBeNull();
    expect(statements).toHaveBeenCalledTimes(1);
    expect(plan(db, statements.mock.calls[0]![0])).toEqual([expect.stringMatching(/SEARCH j USING INDEX studio_job_due/)]);
    const job = await queued(h);
    const setDue = db.prepare("UPDATE studio_jobs SET claimable_at=? WHERE job_id=?");
    setDue.run("2099-01-01T00:00:00.000Z", job.jobId);
    expect(await pull()).toBeNull();
    setDue.run(h.clock.now().toISOString(), job.jobId);
    expect((await pull()).job.jobId).toBe(job.jobId);
    expect(await pull()).toBeNull();
    h.clock.advanceSeconds(61);
    expect((await pull()).job.jobId).toBe(job.jobId);
  } finally { h.close(); }
});

it("bounds renewal, scheduled cleanup and live feed work on a populated catalog", async () => {
  const h = createHarness();
  try {
    const token = "runner".repeat(8);
    Object.assign(h.env, {STUDIO_ENABLED: "1", STUDIO_RUNNER_TOKEN: token, PLAY_PERMIT_PRIVATE_KEY: "unused",
      UGC_STATIC_PUBLISH_ENABLED: "1"});
    for (let i = 1; i <= 24; i++) await seed(h, i, {device: "desktop_pointer"});
    const statements = vi.spyOn(h.db, "prepare");
    const plans = () => statements.mock.calls.flatMap(([query]) => plan(h.db.sqlite, query));
    expect(await data(studio(h, "/supervisor/claim", {moments: true, includeRenewal: true}, token))).toBeNull();
    expect(statements).toHaveBeenCalledTimes(2);
    expect(plans().filter(line => line.includes("play_scheduled_renewal"))).toHaveLength(1);
    expect(await data(studio(h, "/supervisor/claimRenewal", {}, token))).toBeNull();
    expect(plans().filter(line => line.includes("play_scheduled_renewal"))).toHaveLength(2);

    Object.assign(h.env, {PLAY_LEGACY_RENEWAL_ENABLED: "0"});
    await h.runScheduled();
    expect(plans().filter(line => line.includes("play_profile_candidates"))).toHaveLength(3);
    // A nested device range would repeat for every public release.
    const firstSteps = statements.mock.calls.map(([query]) => plan(h.db.sqlite, query)[0]);
    expect(firstSteps.filter(line => line?.includes("play_profile_candidates (device_profile=?)"))).toHaveLength(3);
    expect(plans()).toContainEqual(expect.stringContaining("play_expiry"));
    const eligible = vi.spyOn(catalog, "eligible");
    const before = statements.mock.calls.length;
    const res = await h.fetch(api + "/feed?profile=desktop_pointer&limit=2");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(eligible).toHaveBeenCalledTimes(1);
    expect(eligible.mock.calls[0]![2]).toHaveLength(2);
    expect(statements.mock.calls.length - before).toBe(3);
    const livePlans = statements.mock.calls.slice(before).flatMap(([query]) => plan(h.db.sqlite, query));
    expect(livePlans).toContainEqual(expect.stringMatching(/^SEARCH d USING .*\(release_id=\? AND device_profile=\?\)/));
    // json_each expands bounded ID lists and file declarations in memory.
    expect(plans().filter(line => line.startsWith("SCAN ") && !line.includes("VIRTUAL TABLE"))).toEqual([]);
  } finally { h.close(); }
});
