import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CreatorCheckpointSummary } from "@pressmake/protocol";
import { StudioHost } from "../host.js";
import { makePassingPlaytest } from "./handoff-playtest.fixture.js";

let root: string, host: StudioHost, ids: { projectId: string; projectSessionId: string };
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "named-checkpoints-"));
  host = new StudioHost({ playtest: makePassingPlaytest(), prepareTelemetryDir: root, mediaJobsDbPath: path.join(root, "media.sqlite") });
  const project = await host.createProject({ targetDir: path.join(root, "game"), name: "Snapshot test",
    skeletonId: "pixel-dash", autoBootstrapV1: false });
  ids = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
});
afterEach(async () => {
  await host.closeProject();
  await rm(root, { recursive: true, force: true });
});

async function draft() {
  const { documentRevision, projectSessionEpoch } = await host.getCreatorSessionState(ids);
  const { casVersion } = (await host.getProjectState()).pointers;
  return { ...ids, projectSessionEpoch, expectedDraft: { documentRevision, casVersion } };
}
async function edit(runSpeed: number) {
  const { projectSessionEpoch, documentRevision } = await host.getCreatorSessionState(ids);
  const result = await host.dispatchEditCommand({ ...ids, command: {
    operationId: "speed-" + documentRevision, projectSessionEpoch, expectedDocumentRevision: documentRevision,
    target: { kind: "param" }, patch: { runSpeed }, source: "slider",
  } });
  expect(result.result.status, result.result.reason).toBe("accepted");
}
async function save(label = "Same name") {
  const saved = await host.createCreatorCheckpoint({ ...await draft(), label, promoteToRevision: false });
  expect(saved.ok, saved.reason).toBe(true);
  return saved;
}
async function select({ checkpointId, recordDigest }: CreatorCheckpointSummary) {
  return { ...await draft(), checkpointId, recordDigest };
}
async function reopen() {
  await host.closeProject();
  const opened = await host.openProject({ projectDir: path.join(root, "game"), autoBootstrapV1: false });
  ids = { ...ids, projectSessionId: opened.projectSessionId };
  return host.getCreatorSessionState(ids);
}

it("saves on a legacy project, selects a same-name draft by ID, reopens and undoes, and promotes only by explicit save", async () => {
  expect(await host.listCreatorCheckpoints(ids)).toEqual([]);
  const original = await host.ensureV1Bootstrapped(ids);
  expect(original?.committed, original?.errorMessage).toBe(true);
  const v1 = await save();
  expect(v1.committedRevision).toBe(1);
  await edit(310);
  const first = await save();
  expect(first.committedRevision).toBeNull();
  expect(first.snapshot.dirty).toBe(true);
  await edit(350);
  const second = await save();
  const before = await host.getProjectState();
  expect(before.revisions).toHaveLength(1);
  const rows = await host.listCreatorCheckpoints(ids);
  expect(rows.map(row => [row.label, row.committedRevision, row.checkpointId])).toEqual([
    ["Same name", null, second.checkpointId], ["Same name", null, first.checkpointId], ["Same name", 1, v1.checkpointId],
  ]);
  const stale = await select(rows[1]!);
  await expect(host.restoreCreatorCheckpoint(stale)).rejects.toThrow(/Unsaved/);
  await host.undoEditCommand({ ...ids, discardDraftAtRevision: second.documentRevision });
  await expect(host.restoreCreatorCheckpoint(stale)).rejects.toThrow(/draft changed/);
  const request = await select(rows[1]!);
  await expect(host.restoreCreatorCheckpoint({ ...request, projectId: "foreign" })).rejects.toThrow(/project handle mismatch/i);
  await expect(host.restoreCreatorCheckpoint({ ...request, checkpointId: rows[0]!.checkpointId })).rejects.toThrow(/missing or changed/);
  await expect(host.restoreCreatorCheckpoint({ ...request, checkpointId: "missing" })).rejects.toThrow(/missing or changed/);
  await expect(host.restoreCreatorCheckpoint({ ...request, projectSessionEpoch: 999 })).rejects.toThrow(/draft changed/);
  await expect(host.restoreCreatorCheckpoint({ ...request, expectedDraft: { ...request.expectedDraft, casVersion: 999 } }))
    .rejects.toThrow(/draft changed/);
  const restored = await host.restoreCreatorCheckpoint(request);
  expect(restored).toMatchObject({ dirty: true, undoCount: 1, documentView: { values: { runSpeed: 310 } } });
  expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: before.pointers.casVersion });
  expect((await reopen()).documentView.values.runSpeed).toBe(310);
  await expect(host.restoreCreatorCheckpoint(request)).rejects.toThrow(/session has changed/i);
  expect((await host.undoEditCommand(ids)).snapshot).toMatchObject({ dirty: false, documentView: { values: { runSpeed: 270 } } });
  expect((await host.redoEditCommand(ids)).snapshot).toMatchObject({ dirty: true, documentView: { values: { runSpeed: 310 } } });
  const promotion = await host.createCreatorCheckpoint({ ...ids, promoteToRevision: true });
  expect(promotion, promotion.reason).toMatchObject({ ok: true, committedRevision: 2 });
  const after = await host.getProjectState();
  expect(after.config?.values.runSpeed).toBe(310);
  expect(after.revisions.find(r => r.revision === 1)).toEqual(before.revisions[0]);
  const preview = await host.startPreview({ ...ids, revision: 1, frameAncestorsOrigin: "pressmake://workbench" });
  expect(preview.revision).toBe(1);
  expect((await fetch(preview.baseUrl + "/")).status).toBe(200);
  const old = (await host.listCreatorCheckpoints(ids)).find(row => row.checkpointId === v1.checkpointId)!;
  expect(old.status).toBe("available");
  expect((await host.restoreCreatorCheckpoint(await select(old))).documentView.values.runSpeed).toBe(270);
  expect((await host.getProjectState()).pointers.previewRev).toBe(2);
});

it("keeps an unnumbered template snapshot editable and groups object + tuning into one undo", async () => {
  const { projectSessionEpoch } = await draft();
  const sync = { ...ids, projectSessionEpoch, syncEntities: [{ objectId: "crate", kind: "prop", label: "Crate",
    props: { size: 1 }, editableProps: [{ key: "size", type: "number" as const, min: 1, max: 4, step: 1 }] }] };
  await host.getCreatorSessionState(sync);
  await edit(330);
  const changed = await host.dispatchEditCommand({ ...ids, command: {
    operationId: "size", projectSessionEpoch, expectedDocumentRevision: 1, source: "inspector",
    target: { kind: "entity_prop", entityId: "crate" }, patch: { size: 2 },
  } });
  expect(changed.result.status).toBe("accepted");
  const saved = await save();
  expect(saved.committedRevision).toBeNull();
  await host.undoEditCommand({ ...ids, discardDraftAtRevision: saved.documentRevision });
  await host.getCreatorSessionState(sync);
  const [entry] = await host.listCreatorCheckpoints(ids);
  expect(entry).toMatchObject({ status: "available", committedRevision: null });
  const restored = await host.restoreCreatorCheckpoint(await select(entry!));
  expect(restored).toMatchObject({ dirty: true, undoCount: 1, documentView: { values: { runSpeed: 330 } },
    entityPatchOverlay: { crate: { size: 2 } } });
  expect((await reopen()).entityPatchOverlay).toEqual({ crate: { size: 2 } });
  const undo = await host.undoEditCommand(ids);
  expect(undo.snapshot).toMatchObject({ dirty: false, undoCount: 0, redoCount: 1, documentView: {
    values: { runSpeed: 270 }, entities: [expect.objectContaining({ props: { size: 1 } })] } });
  expect(undo.snapshot.entityPatchOverlay).toBeUndefined();
  expect((await host.redoEditCommand(ids)).snapshot.entityPatchOverlay).toEqual({ crate: { size: 2 } });
  expect((await host.getProjectState()).revisions).toEqual([]);
});

it("joins identical sealed sources by explicit number only and refuses incomplete or ambiguous legacy records", async () => {
  const initial = await host.ensureV1Bootstrapped(ids);
  expect(initial?.committed).toBe(true);
  const versions = [];
  for (const runSpeed of [310, 320, 310, 350]) {
    const current = await host.getProjectState();
    const result = await host.submitTuningSave({ ...ids, expectedRevision: current.pointers.previewRev!,
      expectedCasVersion: current.pointers.casVersion, tuningPatch: { runSpeed } });
    expect(result.committed, result.errorMessage).toBe(true);
    versions.push(result.revision!);
  }
  const [one, two, three] = versions;
  expect(one!.sourceRev).toBe(three!.sourceRev);
  const record = { projectId: ids.projectId, documentRevision: 1, label: "Twin", sourceRev: one!.sourceRev,
    committedRevision: one!.revision, createdAt: "2026-01-01T00:00:00.000Z" };
  // Synthetic legacy index in this otherwise checkpoint-free fixture.
  const records = [
    { ...record, checkpointId: "left" },
    { ...record, checkpointId: "right", committedRevision: three!.revision },
    { ...record, checkpointId: "unnumbered", committedRevision: null },
    { ...record, checkpointId: "wrong-revision", committedRevision: two!.revision },
    { ...record, checkpointId: "missing-revision", committedRevision: 900 },
    { ...record, checkpointId: "missing-source", sourceRev: undefined },
    { ...record, checkpointId: "unavailable", committedRevision: null, sourceRev: "a".repeat(64) },
    { ...record, checkpointId: "no-number-field", committedRevision: undefined },
    { ...record, checkpointId: "duplicate" }, { ...record, checkpointId: "duplicate", label: "Duplicate" },
    { ...record, checkpointId: "foreign", projectId: "other" },
    { ...record, checkpointId: "anonymous", label: undefined },
  ];
  await writeFile(path.join(root, "game/.pressmake/creator-session/checkpoints.json"), JSON.stringify(records), { flag: "wx" });
  const before = await host.getCreatorSessionState(ids);
  const rows = await host.listCreatorCheckpoints(ids);
  expect(rows).toHaveLength(10);
  expect(rows.filter(row => row.status === "available").map(row => [row.checkpointId, row.committedRevision])).toEqual([
    ["unnumbered", null], ["right", three!.revision], ["left", one!.revision],
  ]);
  const failures = rows.filter(row => row.status !== "available");
  expect(failures.map(row => row.status)).toEqual([
    "invalid", "invalid", "invalid", "sourceUnavailable", "invalid", "revisionMismatch", "revisionMismatch",
  ]);
  for (const row of failures) {
    await expect(host.restoreCreatorCheckpoint(await select(row))).rejects.toThrow(/Checkpoint (unavailable|missing)/);
  }
  const left = await select(rows.find(row => row.checkpointId === "left")!);
  await expect(host.restoreCreatorCheckpoint({ ...left, checkpointId: "foreign" })).rejects.toThrow(/missing or changed/);
  expect(await host.getCreatorSessionState(ids)).toEqual(before);
  expect((await host.restoreCreatorCheckpoint(left)).documentView.values.runSpeed).toBe(310);
  expect((await host.getProjectState()).pointers.previewRev).toBe(5);
});

it("refuses to layer an older checkpoint onto changed code and leaves the current version alone", async () => {
  await host.ensureV1Bootstrapped(ids);
  const previous = await draft();
  await edit(320);
  await expect(host.createCreatorCheckpoint({ ...previous, label: "Stale" })).rejects.toThrow(/draft changed/);
  const saved = await save();
  await host.undoEditCommand({ ...ids, discardDraftAtRevision: saved.documentRevision });
  const file = await host.readWorkspaceFile({ ...ids, relPath: "src/main.ts" });
  const commit = await host.submitManualFileEdit({
    ...ids, expectedRevision: 1, expectedCasVersion: previous.expectedDraft.casVersion,
    edits: [{ path: "src/main.ts", content: file.content + "\n// New game code\n", expectedSha256Hex: file.sha256Hex }],
  });
  expect(commit.committed, commit.errorMessage).toBe(true);
  const [row] = await host.listCreatorCheckpoints(ids);
  expect(row?.status).toBe("incompatible");
  await expect(host.restoreCreatorCheckpoint(await select(row!))).rejects.toThrow(/incompatible/);
  expect((await host.getCreatorSessionState(ids)).dirty).toBe(false);
  expect((await host.getProjectState()).pointers.previewRev).toBe(2);
});
