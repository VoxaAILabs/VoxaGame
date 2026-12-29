import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { edit } from "../../src/studio/commands.js";
import { claim, commit, creatorEdits } from "../../src/studio/leases.js";
import { message } from "../../src/studio/messages.js";
import { storeJson } from "../../src/studio/sources.js";
import { api, context, data, harness, owner, queued, source, viewer } from "./harness.js";

const previous = "0014_studio_message_milestone_index.sql";
const migration = readFileSync(new URL("../../migrations/0015_studio_user_turn.sql", import.meta.url), "utf8");
const baseline = `SELECT r.revision,r.parent_revision,r.job_id,j.payload_digest,
      m.body,m.dedupe_key,m.meta_json
    FROM studio_revisions r JOIN studio_jobs j USING(project_id,job_id)
    LEFT JOIN studio_messages m ON m.project_id=r.project_id AND m.job_id=r.job_id AND m.kind='user'
      AND m.created_at<=r.created_at
    WHERE r.project_id=? AND j.user_id=? AND r.revision BETWEEN 2 AND ?
    ORDER BY r.revision DESC,m.message_id`;

// Capture the statement prepared by the lease path so a join-order regression fails the plan check.
let production: string;
beforeAll(async () => {
  const h = await harness();
  const prepare = vi.spyOn(h.db, "prepare");
  try {
    const ctx = context(h);
    const root = await queued(h);
    await commit(ctx, await claim(ctx, root.jobId, "runner"), {source: await source()});
    prepare.mockClear();
    expect(await creatorEdits(ctx, {...root, baseRevision: 2}, root.jobId)).toEqual([]);
    expect(prepare).toHaveBeenCalledTimes(1);
    production = prepare.mock.calls[0]![0];
  } finally {
    prepare.mockRestore();
    h.close();
  }
});

function seed(db: DatabaseSync, revisions: number) {
  const user = db.prepare("INSERT INTO users(id,handle,display_name,created_at,updated_at) VALUES (?,?,?,'now','now')");
  const project = db.prepare(`INSERT INTO studio_projects(project_id,owner_id,engine,created_at,updated_at,revision_count)
    VALUES (?,?,'three-3d','now','now',?)`);
  const job = db.prepare(`INSERT INTO studio_jobs(job_id,project_id,user_id,command_id,payload_digest,
    base_revision,kind,stage,status,claimable_at) VALUES (?,?,?,?,'hash',?,'author','done','succeeded','now')`);
  const revision = db.prepare(`INSERT INTO studio_revisions VALUES (?,?,?,?,'b','c','src','a','f','now')`);
  const turn = db.prepare(`INSERT INTO studio_messages(project_id,job_id,revision,kind,body,dedupe_key,created_at)
    VALUES (?,?,?,?,?,?,'now')`);
  function history(projectId: string, userId: string, count: number) {
    project.run(projectId, userId, count);
    for (let i = 1; i <= count; i++) {
      const id = projectId + "-" + i;
      job.run(id, projectId, userId, id, i - 1);
      revision.run(projectId, i, i === 1 ? null : i - 1, id);
      turn.run(projectId, id, i, "user", id, id + ":turn");
      turn.run(projectId, id, i, "assistant", "Reply", id + ":reply");
      turn.run(projectId, id, i, "milestone", "Saved", id + ":saved");
    }
  }
  history("target", owner, revisions);
  // Under skew, ANALYZE can put jobs first and repeat the revision range even with the new index.
  for (let i = 0; i < 500; i++) {
    const id = "tenant" + i;
    user.run(id, id, id);
    history("project" + i, id, 1);
  }
}

// The D1 shim reports returned rows. Count message candidates before the remaining ON predicates.
function counter(db: DatabaseSync, revisions: number) {
  const args = ["target", owner, revisions];
  const explain = (sql: string) => db.prepare("EXPLAIN QUERY PLAN " + sql).all(...args)
    .map(row => row.detail).join("\n");
  let visits = 0;
  db.function("visit", (_messageId) => { visits++; return 1; });
  return (sql: string) => {
    const probe = sql.replace(/studio_messages m ON /, "$&visit(m.message_id) AND ");
    const plan = explain(sql);
    expect(explain(probe)).toBe(plan);
    const rows = db.prepare(sql).all(...args);
    visits = 0;
    expect(db.prepare(probe).all(...args)).toEqual(rows);
    return {plan, rows, visits};
  };
}

describe.each([false, true])("creator edits with ANALYZE=%s", analyze => {
  it.each([40, 200, 1000])("seeks user turns for %i revisions alongside 500 other tenants", async count => {
    const h = await harness(previous);
    const db = h.db.sqlite;
    try {
      seed(db, count);
      if (analyze) db.exec("ANALYZE");
      const read = counter(db, count);
      const before = read(baseline);
      expect(before.visits, before.plan).toBe(3 * count * (count - 1));
      db.exec(migration);
      db.exec(migration);
      if (analyze) db.exec("ANALYZE");
      const after = read(production);
      expect(after.plan).toMatch(/^SEARCH r USING .*\(project_id=\? AND revision>\? AND revision<\?\)/);
      expect(after.plan).toMatch(/SEARCH j USING .*job_id=\?/);
      expect(after.plan).toMatch(/SEARCH m USING .*idx_studio_messages_user_turn \(project_id=\? AND job_id=\?\) LEFT-JOIN/);
      expect(after.plan).not.toMatch(/SCAN |TEMP B-TREE/);
      expect(after.visits, after.plan).toBe(count - 1);
      expect(after.rows).toEqual(before.rows);
      expect(after.rows.map(row => row.body)).toEqual(Array.from({length: count - 1}, (_, i) => "target-" + (count - i)));
      expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    } finally { h.close(); }
  });

  it("preserves ordered answers, full prompts and restore ancestry within the owner and revision bounds", async () => {
    const h = await harness(previous);
    const db = h.db.sqlite;
    try {
      const ctx = context(h);
      const root = await queued(h);
      const {projectId} = root;
      const seal = async (jobId: string) => commit(ctx, await claim(ctx, jobId, "runner"), {source: await source()});
      const prompt = (baseRevision: number, text: string) => edit(ctx, {projectId, baseRevision,
        commandId: "edit" + baseRevision, change: {kind: "prompt", prompt: text}});
      await seal(root.jobId);
      const long = "a".repeat(16384) + " Keep this tail.";
      const j = await prompt(2, long);
      const answers = [{question: "Which color?", answer: "Blue"}, {question: "How many?", answer: "Two"}];
      async function answer(question: string, body: string) {
        const hash = await storeJson(ctx, {phase: {stage: "waiting_decision", question}});
        await message(ctx, projectId, j.jobId, 2, "decision:" + hash, "user", body, {v: 1}).run();
      }
      for (const pair of answers) await answer(pair.question, pair.answer);
      await seal(j.jobId);
      h.clock.advanceSeconds(1);
      await answer("After sealing?", "Too late");
      await seal((await prompt(3, "Displaced edit")).jobId);
      await edit(ctx, {projectId, baseRevision: 4, commandId: "restore", change: {kind: "restore", revision: 3}});
      await seal((await prompt(5, "Keep this edit")).jobId);
      const next = await prompt(6, "Beyond the base");
      await seal(next.jobId);
      const other = await queued(h, undefined, viewer);
      const otherCtx = context(h, viewer);
      await commit(otherCtx, await claim(otherCtx, other.jobId, "runner"), {source: await source()});

      if (analyze) db.exec("ANALYZE");
      const before = db.prepare(baseline).all(projectId, owner, next.baseRevision);
      expect(before.map(row => row.body)).toEqual([
        "Keep this edit", null, "Displaced edit", long.slice(0, 16384), "Blue", "Two", expect.any(String),
      ]);
      db.exec(migration);
      if (analyze) db.exec("ANALYZE");
      expect(db.prepare(production).all(projectId, owner, next.baseRevision)).toEqual(before);
      expect(await creatorEdits(ctx, next, root.jobId)).toEqual([long, ...answers, "Keep this edit"]);
      for (const sql of [baseline, production]) {
        expect(db.prepare(sql).all(projectId, viewer, next.baseRevision)).toEqual([]);
        expect(db.prepare(sql).all(other.projectId, owner, next.baseRevision)).toEqual([]);
      }
      await expect(creatorEdits(otherCtx, next, root.jobId)).rejects.toMatchObject({code: "INVALID_SOURCE"});

      const pending = await prompt(7, "Unsealed turn");
      const token = "r".repeat(40);
      Object.assign(h.env, {STUDIO_RUNNER_TOKEN: token});
      const pull = () => data(api(h, "/supervisor/claim", {}, token));
      const first = await pull();
      expect(first.job.jobId).toBe(pending.jobId);
      expect(first.priorEdits).toEqual([long, ...answers, "Keep this edit", "Beyond the base"]);
      h.clock.advanceSeconds(61);
      const retry = await pull();
      expect(retry.job.jobId).toBe(pending.jobId);
      expect(retry.job.generation).toBeGreaterThan(first.job.generation);
      expect(retry.priorEdits).toEqual(first.priorEdits);
    } finally { h.close(); }
  });
});
