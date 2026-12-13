import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TurnOrchestrator } from "@pressmake/core";
import { makeFakeSession } from "../../core/dist/turn-recovery.fixture.js";
import { openStudioProject } from "../dist/project-lifecycle.js";
import { makePassingPlaytest } from "../dist/session/handoff-playtest.fixture.js";

const [projectDir, kind, difference, order] = process.argv.slice(2);
const playtest = makePassingPlaytest();
const ctx = await openStudioProject({ projectDir, playtest });
const { project, ledger, store, engine, canonicalWorkspaceDir: workspaceDir } = ctx;
const session = makeFakeSession();
let armed = false;
const orch = new TurnOrchestrator({
  project, workspaceDir, ledger, store, engine, session, playtest,
  async onPhaseHook(phase) {
    if (armed && phase === "after_sql_commit") {
      const resume = order === "official-first" ? once(process, "message") : undefined;
      process.send("sql");
      await resume;
    }
  },
});
async function execute(turnKind, id, changed) {
  session.nextMutator = async (work) => {
    if (changed) await writeFile(path.join(work, "src", "lock-order.ts"), "export const changed = true;\n");
  };
  const state = ledger.getProjectSyncState(project.projectId);
  const result = await orch.execute({
    projectId: project.projectId, commandId: id, kind: turnKind,
    ...(turnKind === "rollback" ? { rollbackTargetRevision: 1 } : { prompt: id }),
    expectedRevision: state.previewRev ?? 0, expectedCasVersion: state.casVersion, workerEpoch: state.workerEpoch,
    createdAt: new Date().toISOString(), expiresAt: "2099-01-01T00:00:00.000Z",
  });
  if (!result.committed || result.workspaceSyncPending) throw new Error(result.errorMessage ?? "Unexpected pending publication");
}
const exec = DatabaseSync.prototype.exec;
try {
  if (kind === "rollback") {
    await execute("create", "initial", false);
    await execute("edit", "second", difference === "changed");
  }
  const start = once(process, "message");
  process.send("ready");
  await start;
  armed = true;
  // Observe the kernel rejecting this writer's lock attempt. This orders the
  // two processes without a sleep or increasing any production timeout.
  let reportedWait = false;
  DatabaseSync.prototype.exec = function (sql) {
    try { return exec.call(this, sql); }
    catch (error) {
      if (order === "draft-first" && !reportedWait && /BEGIN EXCLUSIVE/i.test(sql) && /locked|busy/i.test(error.message)) {
        reportedWait = true;
        process.send("waiting");
      }
      throw error;
    }
  };
  await execute(kind, "publication", difference === "changed");
  process.send("done");
} catch (error) {
  process.send({ error: String(error.stack ?? error) });
} finally {
  DatabaseSync.prototype.exec = exec;
  ledger.close();
  process.disconnect();
}
