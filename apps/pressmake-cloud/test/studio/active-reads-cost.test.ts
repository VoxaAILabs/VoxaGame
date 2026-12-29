import { readFileSync } from "node:fs";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import * as core from "../../src/studio/core.js";
import { currentPlayFeedback } from "../../src/studio/messages.js";
import { progress } from "../../src/studio/progress.js";
import { storeJson } from "../../src/studio/sources.js";
import { archive } from "../../src/studio/workspace.js";
import { context, harness, owner } from "./harness.js";

const migration = readFileSync(new URL("../../migrations/0016_studio_active_reads.sql", import.meta.url), "utf8");
const otherTenants = 20;
const checks = [
  {purpose: "boot", profile: "desktop_pointer", result: "passed"},
  {purpose: "play", profile: "desktop_pointer", result: "failed", reason: "NO_INPUT_DELTA"},
];

function seed(db: DatabaseSync, count: number, now: string, digest: string) {
  const user = db.prepare("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES (?,?,?,'now','now')");
  const project = db.prepare(`INSERT INTO studio_projects(project_id,owner_id,engine,created_at,updated_at,revision_count)
    VALUES (?,?,'three-3d','now','now',?)`);
  const job = db.prepare(`INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,
    base_revision,kind,stage,status,claimable_at) VALUES (?,?,?,?,'hash',?,'author','done','succeeded','now')`);
  const revision = db.prepare("INSERT INTO studio_revisions VALUES (?,?,?,?,'b','c','src','a','f','now')");
  const message = db.prepare(`INSERT INTO studio_messages(project_id,job_id,revision,kind,body,dedupe_key,created_at,meta_json)
    VALUES (?,?,?,?,'Text',?,?,?)`);
  const build = db.prepare(`INSERT INTO studio_builds VALUES (?,?,?,'src','compiler','lock','v','o','c',
    'policy',?,'formal','verified')`);
  const check = db.prepare(`INSERT INTO studio_checks VALUES (?,?,?,?,?,'policy','checker','trusted_checker',?,?,
    '2026-01-01','2099-01-01',?)`);
  const grant = db.prepare(`INSERT INTO studio_preview_grants VALUES (?,?,?,?,'origin',?,?,1,'2099-01-01',?)`);

  function history(projectId: string, userId: string, size: number) {
    project.run(projectId, userId, size);
    for (let i = 1; i <= size; i++) {
      const id = projectId + "-" + i;
      job.run(id, projectId, userId, id, i - 1);
      revision.run(projectId, i, i === 1 ? null : i - 1, id);
      for (const kind of ["user", "assistant", "milestone"]) {
        message.run(projectId, id, i, kind, id + kind, now, '{"v":1}');
      }
      build.run(id, projectId, i, id);
      if (id === "target-1") {
        check.run("failed", id, id, "play", "desktop_pointer", "failed", "failed", "failed");
        check.run("mobile", id, id, "play", "touch_portrait", "mobile", "mobile", "passed");
      }
      check.run(id, id, id, i === 1 ? "boot" : "play", "desktop_pointer", id, id, "passed");
      grant.run(id, userId, projectId, id, id, id, projectId === "target" ? "old" : null);
    }
  }
  history("target", owner, count);
  history("sibling", owner, 1);
  for (let i = 0; i < otherTenants; i++) {
    const id = "tenant" + i;
    user.run(id, id, id);
    history(id, id, 1);
    message.run(id, id + "-1", 1, "repair", "other", now, '{"v":1}');
  }

  job.run("active", "target", owner, "active", count);
  db.exec("UPDATE studio_jobs SET status='running',stage='build' WHERE job_id='active'");
  db.exec("UPDATE studio_projects SET writer_job_id='active',current_revision=revision_count WHERE project_id='target'");
  job.run("latest", "target", owner, "latest", 1);
  db.prepare("UPDATE studio_jobs SET checkpoint_digest=? WHERE job_id IN ('target-1','latest')").run(digest);
  const play = '{"v":1,"args":{"purpose":"play"}}';
  message.run("target", "target-1", 1, "repair", "first", now, play);
  message.run("target", "latest", 1, "repair", "latest", now, play);
  message.run("target", "target-1", 1, "repair", "expired", "2020-01-01", play);
  message.run("target", "target-1", 1, "repair", "boot", now, '{"v":1}');
  for (const id of ["live1", "live2"]) grant.run(id, owner, "target", "target-1", id, id, null);
  return {revision, check};
}

// Replay the actual Studio SQL and bindings. Returned row counts alone hide failed lookups.
function counter(db: DatabaseSync, calls: Parameters<typeof core.sql>[], indexed: boolean) {
  let visits = 0;
  db.function("visit", (_id) => { visits++; return 1; });
  return (predicate: string, key: string, baseline: number, seek: RegExp) => {
    const where = "WHERE " + predicate;
    const call = calls.find(([, query]) => query.includes(where));
    expect(call, predicate).toBeDefined();
    const [, sql, ...values] = call!;
    const args = values as SQLInputValue[];
    const probe = sql.replace(where, `WHERE visit(${key}) AND ${predicate}`);
    const explain = (query: string) => db.prepare("EXPLAIN QUERY PLAN " + query).all(...args)
      .map(row => row.detail).join("\n");
    const run = (query: string) => sql.startsWith("UPDATE")
      ? db.prepare(query).run(...args).changes : db.prepare(query).all(...args);
    const plan = explain(sql);
    expect(explain(probe)).toBe(plan);
    const result = run(sql);
    if (sql.startsWith("UPDATE")) expect(result).toBe(0);
    visits = 0;
    expect(run(probe)).toEqual(result);
    if (indexed) {
      expect(plan).toMatch(seek);
      expect(plan).not.toContain("TEMP B-TREE");
      expect(visits, plan).toBeLessThanOrEqual(1);
    } else {
      expect(visits, plan).toBeGreaterThanOrEqual(baseline);
    }
    return result;
  };
}

async function scenario(count: number, analyze: boolean, indexed: boolean) {
  const h = await harness("0015_studio_user_turn.sql");
  const db = h.db.sqlite;
  const ctx = context(h);
  const sql = vi.spyOn(core, "sql");
  try {
    const now = ctx.now().toISOString();
    const digest = await storeJson(ctx, {buildId: "target-1", playReceipts: ["failed"], checks});
    const {revision, check} = seed(db, count, now, digest);
    if (indexed) {
      db.exec(migration);
      const state = () => db.prepare("SELECT schema_version, total_changes() FROM pragma_schema_version").get();
      const applied = state();
      db.exec(migration);
      expect(state()).toEqual(applied);
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    }
    if (analyze) db.exec("ANALYZE");
    const measure = counter(db, sql.mock.calls, indexed);
    const pending = await progress(ctx, "active");
    expect(pending.snapshot?.data.revision).toBe(count);
    const head = measure("r.project_id", "r.revision", count,
      /SEARCH r USING COVERING INDEX idx_studio_revisions_job \(project_id=\? AND job_id=\?\)/);

    expect(await currentPlayFeedback(ctx, "target", count)).toBeUndefined();
    // Starting with jobs can repeat the message lookup once per job after ANALYZE.
    const missing = measure("m.project_id", "m.message_id", 3 * count,
      /^SEARCH m USING INDEX idx_studio_messages_repair \(project_id=\? AND revision=\?\)/);
    expect(missing).toEqual([]);

    const feedback = await currentPlayFeedback(ctx, "target", 1);
    expect(feedback).toEqual({jobId: "latest", checks, ruleChecks: undefined});
    const receipts = measure("newer.build_id", "newer.rowid", count,
      /SEARCH newer USING COVERING INDEX idx_studio_checks_build_profile \(build_id=\? AND purpose=\? AND device_profile=\? AND rowid>\?\)/);
    check.run("retest", "target-1", "target-1", "play", "desktop_pointer", "retest", "retest", "passed");
    expect(await currentPlayFeedback(ctx, "target", 1)).toBeUndefined();

    revision.run("target", count + 1, count, "active");
    revision.run("target", count + 2, count + 1, "active");
    db.prepare("UPDATE studio_projects SET revision_count=?,current_revision=? WHERE project_id='target'")
      .run(count + 2, count + 2);
    const latest = await progress(ctx, "active");
    expect(latest.snapshot?.data.revision).toBe(count + 2);

    const archived = await archive(ctx, "target");
    expect(archived).toEqual({archived: true, cancelledJobId: "active"});
    const revoked = db.prepare("SELECT capability_hash FROM studio_preview_grants WHERE revoked_at=? ORDER BY 1").all(now);
    expect(revoked).toEqual([{capability_hash: "live1"}, {capability_hash: "live2"}]);
    const remaining = db.prepare("SELECT project_id FROM studio_preview_grants WHERE revoked_at IS NULL ORDER BY 1").all();
    expect(remaining).toHaveLength(otherTenants + 1);
    expect(remaining).toContainEqual({project_id: "sibling"});
    // Replay once the target has no active grants, with other projects still active.
    const changes = measure("user_id=? AND project_id=? AND revoked_at", "rowid", count,
      /SEARCH studio_preview_grants USING INDEX idx_studio_preview_grants_active \(project_id=\? AND user_id=\?\)/);
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    return {pending, head, missing, feedback, receipts, latest, archived, revoked, remaining, changes};
  } finally {
    sql.mockRestore();
    h.close();
  }
}

describe.each([false, true])("active reads with ANALYZE=%s", analyze => {
  it.each([100, 1000, 3000])("bounds misses and preserves results for %i revisions under tenant skew", async count => {
    const before = await scenario(count, analyze, false);
    expect(await scenario(count, analyze, true)).toEqual(before);
  });
});
