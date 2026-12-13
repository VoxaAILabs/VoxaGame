import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { StudioHost } from "../host.js";
import { CreatorSession } from "./creator-session.js";
import { makePassingPlaytest } from "./handoff-playtest.fixture.js";
import { runPostCommitDraftHandoff } from "./post-commit-draft-handoff.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(os.tmpdir(), "pm-generation-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));
const config = { schemaVersion: 1, specs: ["a", "b"].map((key) => ({
  key, label: key, type: "number", defaultValue: 0, min: 0, max: 100, step: 1, category: "feel",
})), values: { a: 0, b: 0 } };
const identity = { projectId: "draft", projectSessionId: "session", engineId: "phaser-2d" };
async function setup() {
  await mkdir(path.join(dir, "src"));
  await writeFile(path.join(dir, "src/config.json"), JSON.stringify(config));
}
function open(epoch: number, startFromCommittedSource = false, expectedJournalVersion?: string) {
  return CreatorSession.open({ ...identity, workspaceDir: dir, projectSessionEpoch: epoch, startFromCommittedSource,
    ...(expectedJournalVersion !== undefined ? { expectedJournalVersion } : {}) });
}
function edit(session: CreatorSession, operationId: string, key: string, value: number) {
  return session.dispatchEditCommand({ operationId, projectSessionEpoch: session.getEpoch(), expectedDocumentRevision: session.getDocumentRevision(),
    target: { kind: "param", key }, patch: { [key]: value }, source: "slider" });
}
function ack(session: CreatorSession, operationId = "first", a = 1) {
  return session.ackStageRevision({ projectSessionEpoch: session.getEpoch(), appliedRevision: session.getDocumentRevision(), ok: true,
    operationId, appliedProps: { a }, applyPolicy: "live" });
}

it.each(Array.from({ length: 10 }, (_, i) => i + 1))("rejects the other host's late edit and ACK after promotion, then reopens (%i)", async () => {
  const projectDir = path.join(dir, "project");
  const hosts = ["old", "publisher"].map((name) => new StudioHost({
    playtest: makePassingPlaytest(), prepareTelemetryDir: path.join(dir, name),
    mediaJobsDbPath: path.join(dir, name, "media.sqlite"),
  }));
  const [old, publisher] = [hosts[0]!, hosts[1]!];
  try {
    const created = await old.createProject({ targetDir: projectDir, name: "Late writer", skeletonId: "pixel-dash", autoBootstrapV1: false });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    const initial = await old.getCreatorSessionState(ids);
    const command = { operationId: "first", projectSessionEpoch: initial.projectSessionEpoch, expectedDocumentRevision: 0,
      target: { kind: "param" as const, key: "runSpeed" }, source: "slider" as const, patch: { runSpeed: 310 } };
    const first = await old.dispatchEditCommand({ ...ids, command });
    expect(first.result.status).toBe("accepted");
    const opened = await publisher.openProject({ projectDir, autoBootstrapV1: false });
    const pub = { projectId: ids.projectId, projectSessionId: opened.projectSessionId };
    const result = await publisher.createCreatorCheckpoint({ ...pub, promoteToRevision: true });
    expect(result, result.reason).toMatchObject({ ok: true, committedRevision: 1 });
    const store = path.join(projectDir, ".pressmake/creator-session");
    const journal = await readFile(path.join(store, "journal.json"), "utf8");
    const index = await readFile(path.join(store, "checkpoints.json"), "utf8");
    expect((await old.ackStageRevision({ ...ids, projectSessionEpoch: initial.projectSessionEpoch,
      operationId: "first", appliedRevision: 1, ok: true, appliedProps: { runSpeed: 310 }, applyPolicy: first.result.applyPolicy })).accepted).toBe(false);
    expect((await old.dispatchEditCommand({ ...ids, command: { ...command, operationId: "late", expectedDocumentRevision: 1,
      patch: { runSpeed: 350 } } })).result.rejectionCode).toBe("REVISION_CONFLICT");
    expect((await old.undoEditCommand(ids)).result.rejectionCode).toBe("REVISION_CONFLICT");
    expect((await old.createCreatorCheckpoint({ ...ids, label: "late checkpoint" })).ok).toBe(false);
    expect(await readFile(path.join(store, "journal.json"), "utf8")).toBe(journal);
    expect(await readFile(path.join(store, "checkpoints.json"), "utf8")).toBe(index);
    await old.closeProject();
    const reopened = await old.openProject({ projectDir, autoBootstrapV1: false });
    expect(reopened.pointers).toMatchObject({ previewRev: 1, casVersion: 1 });
    expect((await old.getCreatorSessionState({ ...ids, projectSessionId: reopened.projectSessionId })).documentView.values.runSpeed).toBe(310);
    expect(JSON.parse(journal).processedOpResults.map(([id]: [string]) => id)).toContain("first");
  } finally {
    for (const host of hosts) await host.closeProject();
  }
});

it("upgrades an unversioned journal and fences stale ACK, undo, redo and checkpoint callbacks", async () => {
  await setup();
  const seed = await open(1);
  await edit(seed, "first", "a", 1);
  const journalPath = path.join(seed.getSessionDir(), "journal.json");
  const legacy = JSON.parse(await readFile(journalPath, "utf8"));
  delete legacy.generation;
  delete legacy.baseCasVersion;
  await writeFile(journalPath, JSON.stringify(legacy));
  const stale = await open(2);
  // An operation restored from the legacy file cannot acquire a fresh ACK.
  expect(await ack(stale)).toMatchObject({ accepted: false, reason: "ACK_COMMAND_MISMATCH" });
  expect(await readFile(journalPath, "utf8")).toBe(JSON.stringify(legacy));
  expect((await edit(stale, "older", "a", 2)).result.status).toBe("accepted");
  expect(JSON.parse(await readFile(journalPath, "utf8")).generation).toBeTruthy();
  const writer = await open(3);
  expect((await edit(writer, "current", "a", 1)).result.status).toBe("accepted");
  expect((await ack(writer, "current", 1)).accepted).toBe(true);
  const current = await readFile(journalPath, "utf8");
  expect(await ack(stale, "older", 2)).toMatchObject({ accepted: false, reason: expect.stringContaining("Another session") });
  expect(await readFile(journalPath, "utf8")).toBe(current);
  expect((await stale.undo()).result.status).toBe("accepted"); // refreshed by the conflict
  expect((await writer.undo()).result.rejectionCode).toBe("REVISION_CONFLICT");
  expect((await writer.createCheckpoint()).ok).toBe(true);
  expect((await stale.redo()).result.rejectionCode).toBe("REVISION_CONFLICT");
  expect((await stale.redo()).result.status).toBe("accepted");
  const competitor = await open(4);
  const previousIndex = await readFile(path.join(seed.getSessionDir(), "checkpoints.json"), "utf8");
  const checkpoint = await stale.createCheckpoint({ persistToCas: async () => {
    expect((await edit(competitor, "during-cas", "b", 2)).result.status).toBe("accepted");
    return { committedRevision: null };
  } });
  expect(checkpoint.ok).toBe(false);
  expect(checkpoint.snapshot.documentView.values).toEqual({ a: 1, b: 2 });
  expect(await readFile(path.join(seed.getSessionDir(), "checkpoints.json"), "utf8")).toBe(previousIndex);
});

it("preserves the last checkpoint index if a derived write fails", async () => {
  await setup();
  const session = await open(1);
  expect((await session.createCheckpoint()).ok).toBe(true);
  const index = path.join(session.getSessionDir(), "checkpoints.json");
  const before = await readFile(index, "utf8");
  const derived = path.join(session.getSessionDir(), "config.draft.json");
  await rm(derived);
  await mkdir(derived);
  await expect(session.createCheckpoint()).rejects.toThrow();
  expect(await readFile(index, "utf8")).toBe(before);
});

it("does not publish stale handoff metadata over a competing new-base edit", async () => {
  await setup();
  const previous = await open(1);
  await edit(previous, "original", "a", 1);
  await writeFile(path.join(dir, "src/config.json"), JSON.stringify({ ...config, values: { a: 0, b: 5 } }));
  const journalPath = path.join(previous.getSessionDir(), "journal.json");
  let durable = "";
  const result = await runPostCommitDraftHandoff({ ...identity, workspaceDir: dir, previousSession: previous,
    committedRevision: 1, commandKind: "edit", allocateNextEpoch: () => 2, isStillActive: () => true,
    onWarning() {}, openNextSession: async (epoch, fresh, expected) => {
      const next = await open(epoch, fresh, expected);
      const competing = await open(3);
      expect((await edit(competing, "new-base", "b", 6)).result.status).toBe("accepted");
      durable = await readFile(journalPath, "utf8");
      return next;
    },
  });
  expect(result.handoff?.status).toBe("reopen_failed");
  expect(await readFile(journalPath, "utf8")).toBe(durable);
  expect((await open(4)).getSnapshot().documentView.values).toEqual({ a: 0, b: 6 });
});

it("archives the latest accepted journal when a stale host hands off a different source", async () => {
  await setup();
  const handoffOwner = await open(1);
  const other = await open(2);
  expect((await edit(other, "other", "a", 7)).result.status).toBe("accepted");
  await writeFile(path.join(dir, "src/config.json"), JSON.stringify({ ...config, values: { a: 0, b: 5 } }));
  const result = await runPostCommitDraftHandoff({ ...identity, workspaceDir: dir, previousSession: handoffOwner,
    committedRevision: 1, commandKind: "edit", allocateNextEpoch: () => 3, isStillActive: () => true, openNextSession: open });
  expect(result.handoff?.status).toBe("archived_conflict");
  const archived = JSON.parse(await readFile(path.join(other.getSessionDir(), result.handoff!.archivedJournalFile!), "utf8"));
  expect(archived.processedOpResults[0][0]).toBe("other");
  expect(archived.documentView.values).toEqual({ a: 7, b: 0 });
  expect((await open(4)).getSnapshot().postCommitHandoff?.archivedJournalFile).toBe(result.handoff!.archivedJournalFile);
});

it("restores a legacy numbered checkpoint only in its original publication generation", async () => {
  const projectDir = path.join(dir, "numbered");
  const host = new StudioHost({ playtest: makePassingPlaytest(), prepareTelemetryDir: dir,
    mediaJobsDbPath: path.join(dir, "media.sqlite") });
  try {
    const created = await host.createProject({ targetDir: projectDir, name: "Legacy checkpoint", skeletonId: "pixel-dash",
      autoBootstrapV1: false });
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    const first = await host.getCreatorSessionState(ids);
    expect((await host.dispatchEditCommand({ ...ids, command: { operationId: "original-edit",
      projectSessionEpoch: first.projectSessionEpoch, expectedDocumentRevision: 0, target: { kind: "param", key: "runSpeed" },
      patch: { runSpeed: 310 }, source: "slider" } })).result.status).toBe("accepted");
    expect(await host.createCreatorCheckpoint({ ...ids, promoteToRevision: true })).toMatchObject({ ok: true, committedRevision: 1 });
    await host.closeProject();
    const journalPath = path.join(projectDir, ".pressmake/creator-session/journal.json");
    const journal = JSON.parse(await readFile(journalPath, "utf8"));
    expect(journal.lastCheckpointId).toBeTruthy();
    delete journal.generation;
    delete journal.baseCasVersion;
    await writeFile(journalPath, JSON.stringify(journal));
    const opened = await host.openProject({ projectDir, autoBootstrapV1: false });
    const restored = await host.getCreatorSessionState({ ...ids, projectSessionId: opened.projectSessionId });
    expect(restored.lastCheckpointId).toBe(journal.lastCheckpointId);
    expect(restored.undoCount).toBe(1);
    const nextIds = { ...ids, projectSessionId: opened.projectSessionId };
    expect((await host.dispatchEditCommand({ ...nextIds, command: { operationId: "second-edit",
      projectSessionEpoch: restored.projectSessionEpoch, expectedDocumentRevision: restored.documentRevision,
      target: { kind: "param", key: "runSpeed" }, patch: { runSpeed: 350 }, source: "slider" } })).result.status).toBe("accepted");
    expect(await host.createCreatorCheckpoint({ ...nextIds, promoteToRevision: true })).toMatchObject({ ok: true, committedRevision: 2 });
    const updated = await host.getProjectState();
    expect((await host.submitRollback({ ...nextIds, expectedRevision: 2,
      expectedCasVersion: updated.pointers.casVersion, targetRevision: 1 })).committed).toBe(true);
    await host.closeProject();
    const bytes = JSON.stringify(journal);
    await writeFile(journalPath, bytes);
    const rolled = await host.openProject({ projectDir, autoBootstrapV1: false });
    const cold = await host.getCreatorSessionState({ ...ids, projectSessionId: rolled.projectSessionId });
    expect(cold.undoCount).toBe(0);
    expect(cold.postCommitHandoff?.status).toBe("archived_conflict");
    expect(await readFile(path.join(path.dirname(journalPath), cold.postCommitHandoff!.archivedJournalFile!), "utf8")).toBe(bytes);
  } finally { await host.closeProject(); }
});
