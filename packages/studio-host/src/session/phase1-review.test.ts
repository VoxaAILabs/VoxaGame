import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Three3DEngineAdapter } from "@pressmake/engine-three-3d";
import type { EngineAdapter } from "@pressmake/protocol";
import { LocalCasStore } from "@pressmake/core";
import { StudioHost } from "../host.js";
import { ResolveDeclaredNaturalLanguageEditRequestSchema } from "../rpc.js";
import { CompilationReceiptCache } from "./compilation-receipt-cache.js";
import { CreatorSession } from "./creator-session.js";
import { materializePhase1FixtureWorkspace, PHASE1_FIXTURES } from "./phase1-fixtures.js";
import { resolveDeclaredNaturalLanguageEdit } from "./natural-language-edit-router.js";

const dirs: string[] = [];
async function temp() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pm-p1-review-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function openModel() {
  const dir = await temp();
  await materializePhase1FixtureWorkspace("coastal-kart-3d", dir);
  const session = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 1, engineId: "three-3d" });
  return { dir, session };
}
function edit(session: CreatorSession, operationId: string, value: number) {
  return session.dispatchEditCommand({ operationId, projectSessionEpoch: session.getEpoch(),
    expectedDocumentRevision: session.getDocumentRevision(), source: "slider", target: { kind: "param", key: "topSpeed" }, patch: { topSpeed: value } });
}

describe("Phase 1 architecture review regressions", () => {
  it("publishes a clean creator session after undoing a single parameter on a blank 3D project", async () => {
    const root = await temp();
    const host = new StudioHost({ playtest: { suiteVersion: "review", run: async () => { throw new Error("unexpected build"); } },
      prepareTelemetryDir: root, mediaJobsDbPath: path.join(root, "media.sqlite") });
    try {
      const project = await host.createProject({ targetDir: path.join(root, "game"), name: "Undo",
        engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false });
      const ids = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
      const initial = await host.getCreatorSessionState(ids);
      const edited = await host.dispatchEditCommand({ ...ids, command: {
        operationId: "motion", projectSessionEpoch: initial.projectSessionEpoch, expectedDocumentRevision: initial.documentRevision,
        source: "slider", target: { kind: "param" }, patch: { reducedMotion: true },
      } });
      expect(edited.snapshot.dirty).toBe(true);
      await host.undoEditCommand(ids);
      expect(await host.getCreatorSessionState(ids)).toMatchObject({ dirty: false, undoCount: 0, redoCount: 1,
        documentView: { values: initial.documentView.values } });
    } finally { await host.close(); }
  });

  it("restores the clean parameter baseline after a coalesced drag, reopen and redo", async () => {
    const { dir, session } = await openModel();
    for (const value of [42, 46]) {
      const { result } = await session.dispatchEditCommand({
        operationId: `drag-${value}`, projectSessionEpoch: 1, expectedDocumentRevision: session.getDocumentRevision(),
        source: "slider", target: { kind: "param", key: "topSpeed" }, patch: { topSpeed: value }, coalesceKey: "drag",
      });
      expect(result.status).toBe("accepted");
    }
    expect(session.getSnapshot()).toMatchObject({ dirty: true, undoCount: 1 });
    session.close();
    const restored = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 2, engineId: "three-3d" });
    const clean = { dirty: false, undoCount: 0, redoCount: 1, documentView: { values: { topSpeed: 38 } } };
    expect((await restored.undo()).snapshot).toMatchObject(clean);
    expect(restored.hasUnsealedEdits()).toBe(false);
    expect((await restored.redo()).snapshot).toMatchObject({ dirty: true, undoCount: 1, redoCount: 0, documentView: { values: { topSpeed: 46 } } });
    expect((await restored.undo()).snapshot).toMatchObject(clean);
    restored.close();
  });

  it("preserves pending edits when undoing a parameter and removes only a reverted tuning mirror", async () => {
    const { session } = await openModel();
    await session.dispatchEditCommand({ operationId: "zoom", projectSessionEpoch: 1, expectedDocumentRevision: 0,
      source: "slider", target: { kind: "param" }, patch: { chaseDistance: 7 } });
    await edit(session, "speed", 42);
    expect((await session.undo()).snapshot).toMatchObject({ dirty: true, undoCount: 1,
      entityPatchOverlay: { "main-camera": { chaseDistance: 7 } }, documentView: { values: { topSpeed: 38 } } });
    expect((await session.undo()).snapshot).toMatchObject({ dirty: false, documentView: { values: { chaseDistance: 5.8 } } });
    expect(session.hasUnsealedEdits()).toBe(false);
    session.close();
  });

  it("keeps an unsealed draft after parameter undo even when an older checkpoint cleared its dirty flag", async () => {
    const { session } = await openModel();
    await edit(session, "first", 42);
    await session.createCheckpoint();
    expect(session.getSnapshot().dirty).toBe(false);
    expect(session.hasUnsealedEdits()).toBe(true);
    await edit(session, "second", 46);
    expect((await session.undo()).snapshot).toMatchObject({ dirty: true, documentView: { values: { topSpeed: 42 } } });
    session.close();
  });

  it("marks undo across a saved parameter revision dirty and redo back to that revision clean", async () => {
    const { session } = await openModel();
    await edit(session, "first", 42);
    await session.createCheckpoint({ persistToCas: async () => ({ committedRevision: 1, sourceRev: session.getBaseSourceRev() }) });
    await edit(session, "second", 46);
    const saved = { dirty: false, undoCount: 1, documentView: { values: { topSpeed: 42 } } };
    expect((await session.undo()).snapshot).toMatchObject(saved);
    expect((await session.undo()).snapshot).toMatchObject({ dirty: true, undoCount: 0, documentView: { values: { topSpeed: 38 } } });
    expect((await session.redo()).snapshot).toMatchObject(saved);
    expect((await session.redo()).snapshot).toMatchObject({ dirty: true, documentView: { values: { topSpeed: 46 } } });
    session.close();
  });

  it("preserves a missed tuning key across a reopen even if a new process reused the epoch", async () => {
    const { dir, session } = await openModel();
    await edit(session, "speed", 42);
    session.close();
    const reopened = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 1, engineId: "three-3d" });
    expect((await reopened.ackStageRevision({ projectSessionEpoch: 1, appliedRevision: 1,
      operationId: "speed", ok: true, appliedProps: { topSpeed: 42 } })).accepted).toBe(false);
    await reopened.dispatchEditCommand({
      operationId: "turn", projectSessionEpoch: 1, expectedDocumentRevision: 1, source: "slider",
      target: { kind: "param" }, patch: { turnRate: 4 },
    });
    expect(await reopened.ackStageRevision({ projectSessionEpoch: 1, appliedRevision: 2,
      operationId: "turn", ok: true, appliedProps: { turnRate: 4 } })).toMatchObject({
      accepted: false, reason: "STAGE_TUNING_PENDING", snapshot: { lastStageAckRevision: 0 },
    });
    reopened.close();
  });

  it("requires current operation, epoch and all pending live tuning values before advancing", async () => {
    const { dir, session } = await openModel();
    await edit(session, "speed", 42);
    await session.dispatchEditCommand({
      operationId: "turn", projectSessionEpoch: 1, expectedDocumentRevision: 1, source: "slider",
      target: { kind: "param" }, patch: { turnRate: 4 },
    });
    const turn = { projectSessionEpoch: 1, appliedRevision: 2, operationId: "turn", ok: true, appliedProps: { turnRate: 4 } };
    for (const ack of [
      { ...turn, appliedRevision: 1, operationId: "speed", appliedProps: { topSpeed: 42 } },
      turn,
      { ...turn, tuningReadback: { topSpeed: 38, turnRate: 4 } },
      { ...turn, tuningReadback: { topSpeed: 42 } },
    ]) {
      expect(await session.ackStageRevision(ack)).toMatchObject({
        accepted: false, snapshot: { documentRevision: 2, activeRuntimeRevision: 0, lastStageAckRevision: 0 },
      });
    }
    const good = { ...turn, tuningReadback: { topSpeed: 42, turnRate: 4 } };
    expect(await session.ackStageRevision(good)).toMatchObject({
      accepted: true, snapshot: { activeRuntimeRevision: 2, lastStageAckRevision: 2 },
    });
    session.close();
    const reopened = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 2, engineId: "three-3d" });
    expect(await reopened.ackStageRevision({ ...good, projectSessionEpoch: 2 })).toMatchObject({
      accepted: false, snapshot: { activeRuntimeRevision: 0, lastStageAckRevision: 0 },
    });
    reopened.close();
  });

  it.each([
    "把相机拉近一点，同时加一个二段跳和 BOSS 关",
    "把镜头拉近一点并把车速调高",
    "把镜头拉近一点，背景改成雪山",
    "把镜头拉近一点然后改成俯视关卡",
    "不要把镜头拉近一点",
    "能否把镜头拉近一点？",
    "把最高车速调到 9999",
    "把主角卡丁车缩放调到 -100",
    "把最高车速调到 2e3",
    "把相机拉近一点加个二段跳",
    "把主角卡丁车改成天蓝色删掉敌人",
    "把镜头拉近一点震动频率提高",
    "把主角卡丁车改成红色蓝色",
    "把主角卡丁车改成磨砂亮面",
    "把最高车速调到 30 40",
  ])("routes the entire unsupported request to the agent: %s", async text => {
    const { session } = await openModel();
    expect(resolveDeclaredNaturalLanguageEdit({ text, documentView: session.getSnapshot().documentView, projectSessionEpoch: 1 }).kind).toBe("not_declared");
  });

  it("Item 315: handles 3,000+ char prompts in resolveDeclaredNaturalLanguageEdit without ZodError while keeping short live edits working", async () => {
    const { session } = await openModel();
    const docView = session.getSnapshot().documentView;
    const longPrompt = (
      "Perform an extensive AAA-quality polishing pass. Replace every placeholder with highly detailed, " +
      "handcrafted neon city architecture, wet asphalt reflections, volumetric headlights, dynamic skidmarks, " +
      "and rich roadside landmarks. "
    ).repeat(20);
    expect(longPrompt.length).toBeGreaterThan(3000);

    // 1. RPC schema accepts 3,000+ char prompts without throwing ZodError.
    const parsedReq = ResolveDeclaredNaturalLanguageEditRequestSchema.parse({
      projectId: "proj-long-nl",
      text: longPrompt,
    });
    expect(parsedReq.text.length).toBeGreaterThan(3000);

    // 2. Direct router short-circuits long & multiline prompts cleanly to coding_agent.
    const directLong = resolveDeclaredNaturalLanguageEdit({
      text: longPrompt,
      documentView: docView,
      projectSessionEpoch: 1,
    });
    expect(directLong).toMatchObject({
      kind: "not_declared",
      impactScope: "unknown",
      suggestedPath: "coding_agent",
    });

    const directMultiline = resolveDeclaredNaturalLanguageEdit({
      text: "把追尾镜头拉近一点\n同时优化城市灯光氛围",
      documentView: docView,
      projectSessionEpoch: 1,
    });
    expect(directMultiline).toMatchObject({
      kind: "not_declared",
      suggestedPath: "coding_agent",
    });

    // 3. Normal short declared live edits still resolve to edit_command.
    const shortSpeed = resolveDeclaredNaturalLanguageEdit({
      text: "把最高车速调到 45",
      documentView: docView,
      projectSessionEpoch: 1,
    });
    expect(shortSpeed.kind).toBe("edit_command");
    const shortCamera = resolveDeclaredNaturalLanguageEdit({
      text: "把镜头拉近一点",
      documentView: docView,
      projectSessionEpoch: 1,
    });
    expect(shortCamera.kind).toBe("edit_command");

    // 4. End-to-end StudioHost.resolveDeclaredNaturalLanguageEdit handles 3,000+ chars with zero ZodError.
    const root = await temp();
    const host = new StudioHost({
      playtest: { suiteVersion: "1.1.0", run: async () => { throw new Error("unused"); } },
    });
    try {
      const created = await host.createProject({
        targetDir: path.join(root, "long-nl-host"),
        name: "Long NL Host",
        engineId: "three-3d",
        skeletonId: "blank",
        autoBootstrapV1: false,
      });
      const hostRes = await host.resolveDeclaredNaturalLanguageEdit({
        projectId: created.project.projectId,
        projectSessionId: created.projectSessionId,
        text: longPrompt,
      });
      expect(hostRes).toMatchObject({
        kind: "not_declared",
        impactScope: "unknown",
        suggestedPath: "coding_agent",
      });
    } finally {
      await host.closeProject();
    }
  });

  it("serializes duplicate commands, persists idempotency and refuses forged/partial ACKs", async () => {
    const { dir, session } = await openModel();
    const [first, duplicate] = await Promise.all([edit(session, "same-op", 42), edit(session, "same-op", 42)]);
    expect(first.result.documentRevision).toBe(1);
    expect(duplicate.result.documentRevision).toBe(1);
    expect(session.getSnapshot().undoCount).toBe(1);
    expect((await edit(session, "same-op", 43)).result.status).toBe("rejected");
    for (const ack of [
      { operationId: "invented", appliedProps: { topSpeed: 42 } },
      { operationId: "same-op", appliedProps: {} },
      { operationId: "same-op", appliedProps: { topSpeed: 41 } },
    ]) expect((await session.ackStageRevision({ projectSessionEpoch: 1, appliedRevision: 1, ok: true, ...ack })).accepted).toBe(false);
    const valid = await session.ackStageRevision({ projectSessionEpoch: 1, appliedRevision: 1, ok: true,
      operationId: "same-op", appliedProps: { topSpeed: 42 } });
    expect(valid.accepted).toBe(true);
    session.close();
    const reopened = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 2, engineId: "three-3d" });
    expect((await edit(reopened, "same-op", 42)).result.documentRevision).toBe(1);
    expect(reopened.getSnapshot().undoCount).toBe(1);
  });

  it("keeps a checkpoint and concurrent edit in distinct durable revisions", async () => {
    const { dir, session } = await openModel();
    await edit(session, "first", 42);
    let release!: () => void;
    let started!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const entered = new Promise<void>(resolve => { started = resolve; });
    const checkpoint = session.createCheckpoint({ persistToCas: async ({ documentView }) => {
      expect(documentView.documentRevision).toBe(1);
      started();
      await gate;
      return { sourceRev: "a".repeat(64), committedRevision: null };
    } });
    await entered;
    const later = edit(session, "later", 43);
    release();
    expect((await checkpoint).documentRevision).toBe(1);
    expect((await later).snapshot.dirty).toBe(true);
    const journal = JSON.parse(await readFile(path.join(dir, ".pressmake/creator-session/journal.json"), "utf8"));
    expect(journal.documentRevision).toBe(2);
    expect(journal.documentView.values.topSpeed).toBe(43);
    expect(journal.dirty).toBe(true);
  });

  it("rolls back an unpersisted edit when the journal cannot be written", async () => {
    const { dir, session } = await openModel();
    await mkdir(path.join(dir, ".pressmake"), { recursive: true });
    await writeFile(path.join(dir, ".pressmake/creator-session"), "blocks directory creation");
    await expect(edit(session, "failed", 42)).rejects.toThrow();
    expect(session.getSnapshot()).toMatchObject({ documentRevision: 0, undoCount: 0, dirty: false });
    await rm(path.join(dir, ".pressmake/creator-session"));
    expect((await edit(session, "failed", 42)).result.status).toBe("accepted");
  });

  it("archives a stale baseline instead of overriding a legacy commit on reopen", async () => {
    const { dir, session } = await openModel();
    await edit(session, "draft", 42);
    session.close();
    const configPath = path.join(dir, "src/config.json");
    const config = JSON.parse(await readFile(configPath, "utf8"));
    config.values.topSpeed = 55;
    await writeFile(configPath, JSON.stringify(config));
    const fresh = await CreatorSession.open({ workspaceDir: dir, projectId: "review", projectSessionEpoch: 2, engineId: "three-3d" });
    expect(fresh.getSnapshot().documentView.values.topSpeed).toBe(55);
    expect(fresh.getSnapshot().canUndo).toBe(false);
    expect((await readdir(path.join(dir, ".pressmake/creator-session"))).some(file => file.startsWith("journal-before-source-change-"))).toBe(true);
  });

  it("creates a real host checkpoint in CAS and recovers its journal without moving SQLite version pointers", async () => {
    const root = await temp();
    const host = new StudioHost({ playtest: { suiteVersion: "review", run: async () => { throw new Error("Draft checkpoints must not invoke browser gates"); } } });
    try {
      const project = await host.createProject({ targetDir: path.join(root, "game"), name: "Review checkpoint", engineId: "three-3d", skeletonId: "blank", autoBootstrapV1: false });
      const req = { projectId: project.project.projectId, projectSessionId: project.projectSessionId };
      const initial = await host.getCreatorSessionState(req);
      const before = await host.getCreatorSessionState({ ...req, projectSessionEpoch: initial.projectSessionEpoch, syncEntities: [{ objectId: "vase", label: "Vase", kind: "prop",
        editableProps: [{ key: "scale", type: "number", group: "transform", min: 0.5, max: 3, step: 0.1 }], props: { scale: 1 } }] });
      const edited = await host.dispatchEditCommand({ ...req, command: { operationId: "scale", projectSessionEpoch: before.projectSessionEpoch,
        expectedDocumentRevision: 0, target: { kind: "transform", entityId: "vase" }, patch: { scale: 1.5 }, source: "inspector" } });
      expect(edited.result.status).toBe("accepted");
      expect((await host.createCreatorCheckpoint({ ...req, promoteToRevision: true })).ok).toBe(false);
      const checkpoint = await host.createCreatorCheckpoint(req);
      expect(checkpoint.ok).toBe(true);
      const records = JSON.parse(await readFile(path.join(project.workspaceDir, ".pressmake/creator-session/checkpoints.json"), "utf8"));
      const cas = new LocalCasStore(path.join(project.workspaceDir, ".pressmake/cas"));
      await cas.init();
      const saved = JSON.parse((await cas.readSourceFile(records[0].sourceRev, "src/editable-document.json"))!);
      expect(saved.entities.find((entity: { entityId: string }) => entity.entityId === "vase").props.scale).toBe(1.5);
      expect((await host.getProjectState()).pointers).toMatchObject({ ...project.pointers, updatedAt: expect.any(String) });
      await host.pruneProjectCache({ ...req, minAgeMs: 0 });
      expect(await cas.readSourceFile(records[0].sourceRev, "src/editable-document.json")).not.toBeNull();
      await host.closeProject();
      const reopened = await host.openProject({ projectDir: project.workspaceDir, autoBootstrapV1: false });
      const recovered = await host.getCreatorSessionState({ projectId: reopened.project.projectId, projectSessionId: reopened.projectSessionId });
      expect(recovered.documentView.entities.find(entity => entity.entityId === "vase")?.props.scale).toBe(1.5);
      expect(recovered.undoCount).toBe(1);
      expect(recovered.lastCheckpointId).toBe(checkpoint.checkpointId);
    } finally { await host.closeProject(); }
  });

  it("shares cold validation/build consumers and invalidates bytes, versions and runtime dependencies", async () => {
    const root = await temp();
    const workspace = path.join(root, "work");
    const { engine } = await materializePhase1FixtureWorkspace("ceramic-studio-3d", workspace);
    const compile = vi.spyOn(engine, "validateAndBuild");
    const cache = new CompilationReceiptCache();
    try {
      const limits = { timeoutMs: 60_000 };
      const [combined, validation, built] = await Promise.all([
        cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "out1"), limits),
        cache.validateWithReceipt(engine, workspace, limits),
        cache.buildWithReceipt(engine, workspace, path.join(root, "out2"), limits),
      ]);
      expect(compile).toHaveBeenCalledTimes(1);
      expect(combined.receipt.receiptId).toBe(validation.receipt.receiptId);
      expect(built.artifact.artifactDigestHex).toBe(combined.artifact?.artifactDigestHex);
      const receiptCopy = cache.getReceipt(combined.receipt.receiptId)!;
      receiptCopy.validation.ok = false;
      expect(cache.getReceipt(combined.receipt.receiptId)?.validation.ok).toBe(true);
      // A same-size source mutation is content-based, independent of timestamps.
      await writeFile(path.join(workspace, "src/review.txt"), "one");
      const changed = await cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "out3"), limits);
      expect(changed.receipt.receiptId).not.toBe(combined.receipt.receiptId);
      await writeFile(path.join(workspace, "src/review.txt"), "two");
      expect((await cache.validateWithReceipt(engine, workspace, limits)).cacheHit).toBe(false);
      const fingerprint = vi.spyOn(engine as EngineAdapter & { getCompilationFingerprint(): Promise<string> }, "getCompilationFingerprint").mockResolvedValue("updated-runtime-pack");
      expect((await cache.validateWithReceipt(engine, workspace, limits)).cacheHit).toBe(false);
      fingerprint.mockRestore();
      await expect(cache.buildWithReceipt(engine, workspace, path.join(root, "limited"), { ...limits, maxOutputBytes: 1 })).rejects.toThrow("maxOutputBytes");
    } finally { await cache.dispose(); }
  }, 60_000);

  it("keeps a shared compile alive when one waiter cancels and discards tampered cached bytes", async () => {
    const root = await temp();
    const workspace = path.join(root, "work");
    const { engine } = await materializePhase1FixtureWorkspace("ceramic-studio-3d", workspace);
    const originalCompile = engine.validateAndBuild!.bind(engine);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const spy = vi.spyOn(engine as Three3DEngineAdapter, "validateAndBuild").mockImplementation(async (...args) => {
      entered();
      await gate;
      return originalCompile(...args);
    });
    const cache = new CompilationReceiptCache();
    const controller = new AbortController();
    try {
      const cancelled = cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "cancelled"), { timeoutMs: 60_000, signal: controller.signal });
      const cancelledAssertion = expect(cancelled).rejects.toThrow("cancelled waiter");
      const retained = cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "retained"), { timeoutMs: 60_000 });
      await started;
      controller.abort(new Error("cancelled waiter"));
      await cancelledAssertion;
      release();
      const result = await retained;
      expect(result.validation.ok).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
      const cachedDir = spy.mock.calls[0]![1];
      const entry = result.artifact!.manifest.files.find(file => file.path.endsWith(".js"))!;
      await writeFile(path.join(cachedDir, entry.path), "tampered");
      expect((await cache.validateAndBuildWithReceipt(engine, workspace, path.join(root, "rebuilt"), { timeoutMs: 60_000 })).cacheHit).toBe(false);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally { release(); await cache.dispose(); }
  }, 60_000);
});
