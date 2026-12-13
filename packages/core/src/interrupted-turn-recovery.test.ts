import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { LocalLedger, LocalCasStore, TurnOrchestrator } from "./index.js";
import { makeFakeEngine, makeFakeSession, makeEvidence } from "./turn-recovery.fixture.js";

const project = {
  projectId: "recovery", name: "Cove", engineId: "phaser-2d", skeletonId: "sunlit-cove",
  servingProfile: "standard-static", createdAt: "2026-01-01T00:00:00.000Z",
} as const;
it.each(["phaser-2d", "godot-4"] as const)("binds the current source and recovers only provable legacy v0 for %s", async (engineId) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-legacy-fenced-"));
  const db = path.join(root, "ledger.sqlite");
  const ledger = new LocalLedger(db);
  const raw = new DatabaseSync(db);
  try {
    ledger.createProject({ ...project, engineId });
    const baseSourceRev = "a".repeat(64);
    const candidateSourceRev = "b".repeat(64);
    ledger.setProjectBaseline(project.projectId, baseSourceRev, await makeFakeSession().exportSnapshot());
    const command = { projectId: project.projectId, commandId: "legacy", kind: "create", prompt: "Recover",
      expectedRevision: 0, expectedCasVersion: 0, workerEpoch: 1, createdAt: project.createdAt, expiresAt: "2099-01-01T00:00:00.000Z" } as const;
    expect(() => ledger.beginAttempt({ ...command, expiresAt: project.createdAt }, "expired")).toThrow(/expired/);
    ledger.beginAttempt(command, "owner");
    const bind = { projectId: project.projectId, attemptId: "owner", expectedWorkerEpoch: 1, sourceRev: candidateSourceRev,
      artifactDigestHex: "c".repeat(64), seed: 42, startSceneId: "cove-main", baseSourceRev };
    expect(() => ledger.recordAttemptBuildCandidate({ ...bind, attemptId: "competitor" })).toThrow();
    expect(() => ledger.recordAttemptBuildCandidate({ ...bind, expectedWorkerEpoch: 2 })).toThrow();
    expect(() => ledger.recordAttemptBuildCandidate({ ...bind, baseSourceRev: candidateSourceRev })).toThrow();
    ledger.recordAttemptBuildCandidate(bind);
    expect(raw.prepare("SELECT failure_base_source_rev FROM attempts WHERE attempt_id='owner'").get()?.failure_base_source_rev).toBe(baseSourceRev);
    // Recreate the old bound-but-unpaired row, then fence it on reopen.
    raw.exec("UPDATE attempts SET failure_base_source_rev=NULL");
    ledger.bumpWorkerEpoch(project.projectId);
    const provable = engineId === "phaser-2d";
    expect(ledger.getLatestInterruptedTurn(project.projectId)?.candidateSourceRev).toBe(provable ? candidateSourceRev : undefined);
    expect(ledger.listRecentResumableCandidateSourceRevs(project.projectId)).toEqual(provable ? [candidateSourceRev] : []);
    if (provable) {
      // Non-chat failures can fill the history window without replacing this interrupted request.
      const insert = raw.prepare(`INSERT INTO attempts
        (attempt_id,command_id,request_fingerprint,project_id,base_revision,base_cas_version,worker_epoch,kind,status,
         failure_base_source_rev,candidate_source_rev,started_at,finished_at)
        VALUES (?,?,?, ?,0,0,1,'tune_apply','failed',?,?,?,?)`);
      for (let i = 0; i < 17; i++) {
        const id = "tuning-" + i;
        insert.run(id, id, id, project.projectId, baseSourceRev, String(i).padStart(64, "0"), command.createdAt, command.expiresAt);
      }
      expect(ledger.listRecentResumableCandidateSourceRevs(project.projectId)).not.toContain(candidateSourceRev);
      expect(ledger.collectCasRetentionRefs(project.projectId).protectedSourceRevs.has(candidateSourceRev)).toBe(true);
    }
    raw.exec("UPDATE projects SET cas_version=cas_version+1");
    expect(ledger.getFailedCandidate(project.projectId, "owner")).toBeNull();
    expect(ledger.getLatestInterruptedTurn(project.projectId)?.prompt).toBe("Recover");
  } finally {
    raw.close();
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("proves a legacy candidate against a numbered revision without attaching it to a newer prompt", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-numbered-candidate-"));
  const db = path.join(root, "ledger.sqlite");
  const ledger = new LocalLedger(db);
  const raw = new DatabaseSync(db);
  try {
    const workspaceDir = path.join(root, "workspace");
    const store = new LocalCasStore(path.join(root, "cas"));
    const engine = makeFakeEngine();
    await store.init();
    await engine.scaffold(workspaceDir, project.skeletonId, project.name);
    ledger.createProject(project);
    const orch = new TurnOrchestrator({ project, workspaceDir, ledger, store, engine, session: makeFakeSession(),
      playtest: { suiteVersion: "1.0.0", async run({ artifact }) { return makeEvidence(artifact.artifactDigestHex, true); } } });
    const first = { projectId: project.projectId, commandId: "first", kind: "create", prompt: "First",
      createdAt: project.createdAt, expiresAt: "2099-01-01T00:00:00.000Z", expectedCasVersion: 0, expectedRevision: 0, workerEpoch: 1 } as const;
    const v1 = await orch.execute(first);
    expect(v1.committed, v1.errorMessage).toBe(true);
    const next = { ...first, commandId: "edit", kind: "edit", prompt: "Second", expectedRevision: 1, expectedCasVersion: 1 } as const;
    ledger.beginAttempt(next, "bound");
    expect(ledger.beginOrReplayAttempt(next, "replay").attempt.attemptId).toBe("bound");
    expect(() => ledger.beginAttempt({ ...next, commandId: "racer" }, "competitor")).toThrow();
    const staged = await store.createIsolatedStagingFromSourceRev(v1.revision!.sourceRev);
    let candidate: string;
    try {
      await writeFile(path.join(staged.stagingWorkspace, "src/main.ts"), "export const changed = true;\n");
      candidate = (await store.snapshotSource(staged.stagingWorkspace)).sourceRev;
    } finally { await staged.cleanup(); }
    ledger.recordAttemptBuildCandidate({ projectId: project.projectId, attemptId: "bound", expectedWorkerEpoch: 1,
      sourceRev: candidate, artifactDigestHex: "a".repeat(64), seed: 42, startSceneId: "cove-main" });
    raw.exec("UPDATE attempts SET failure_base_source_rev=NULL WHERE attempt_id='bound'");
    const epoch = ledger.bumpWorkerEpoch(project.projectId);
    expect(ledger.getLatestInterruptedTurn(project.projectId)).toMatchObject({ baseSourceRev: v1.revision!.sourceRev, candidateSourceRev: candidate });
    await store.pruneCache({ ...ledger.collectCasRetentionRefs(project.projectId), minAgeMs: 0 });
    await store.verifySealedSource(candidate);
    ledger.beginAttempt({ ...next, commandId: "last", prompt: "Latest unbound request", workerEpoch: epoch }, "unbound");
    ledger.bumpWorkerEpoch(project.projectId);
    const newest = ledger.getLatestInterruptedTurn(project.projectId);
    expect(newest).toMatchObject({ attemptId: "unbound", prompt: "Latest unbound request" });
    expect(newest?.candidateSourceRev).toBeUndefined();
    expect(ledger.getFailedCandidate(project.projectId, "bound")?.candidateSourceRev).toBe(candidate);
    expect(ledger.getProjectSyncState(project.projectId)).toMatchObject({ casVersion: 1, previewRev: 1 });
  } finally {
    raw.close();
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});

const child = fileURLToPath(new URL("../test/interrupt-turn.mjs", import.meta.url));
it("offers only prompt retry when a killed playtest bound the unchanged baseline", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pm-unchanged-candidate-"));
  const ledger = new LocalLedger(path.join(root, "ledger.sqlite"));
  try {
    ledger.createProject(project);
    const workspaceDir = path.join(root, "workspace");
    const engine = makeFakeEngine();
    const store = new LocalCasStore(path.join(root, "cas"));
    await store.init();
    await engine.scaffold(workspaceDir, project.skeletonId, project.name);
    const crashed = spawnSync(process.execPath, [child, root, "bound-playtest", "unchanged"], { encoding: "utf8" });
    expect(process.platform === "win32" ? crashed.status !== 0 : crashed.signal === "SIGKILL", crashed.stderr).toBe(true);
    expect(await readFile(path.join(root, "boundary"), "utf8")).toBe("bound-playtest");
    const orch = new TurnOrchestrator({ project, workspaceDir, ledger, store, engine, session: makeFakeSession(),
      playtest: { suiteVersion: "1.0.0", async run() { throw new Error("Unexpected retry playtest"); } } });
    expect((await orch.recoverAfterProcessRestart()).fencedDeadWorker).toBe(true);
    const interrupt = ledger.getLatestInterruptedTurn(project.projectId)!;
    const state = ledger.getProjectSyncState(project.projectId)!;
    const bound = ledger.getFailedCandidate(project.projectId, interrupt.attemptId)!;
    expect(bound).toMatchObject({ baseSourceRev: state.baselineSourceRev, candidateSourceRev: state.baselineSourceRev });
    expect(interrupt.prompt).toBe("Add a recovery marker");
    expect(interrupt.candidateSourceRev).toBeUndefined();
    expect(interrupt.baseSourceRev).toBeUndefined();
    expect(ledger.listRecentResumableCandidateSourceRevs(project.projectId)).toEqual([]);
    await store.pruneCache({ ...ledger.collectCasRetentionRefs(project.projectId), minAgeMs: 0 });
    await store.verifySealedSource(bound.baseSourceRev);
    const retry = await orch.execute({
      projectId: project.projectId, kind: "create", commandId: "obsolete-resume", prompt: interrupt.prompt,
      expectedRevision: 0, expectedCasVersion: 0, workerEpoch: state.workerEpoch,
      createdAt: project.createdAt, expiresAt: "2099-01-01T00:00:00.000Z",
    }, undefined, { resumeCandidateBaseline: bound, resumeFromCandidateSourceRev: bound.candidateSourceRev });
    expect(retry).toMatchObject({ committed: false, errorCode: "STALE_FAILURE_CANDIDATE" });
    expect(ledger.getProjectSyncState(project.projectId)).toMatchObject({ casVersion: 0, previewRev: null });
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});

describe.each(["before-write", "sealed-unbound", "bound-playtest", "after_sql_commit"])("SIGKILL at %s", (boundary) => {
  it.each(Array.from({ length: 10 }, (_, i) => i + 1))("reopens and prunes trial %i", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "pm-interrupted-"));
    const db = path.join(root, "ledger.sqlite");
    const setup = new LocalLedger(db);
    setup.createProject(project);
    setup.close();
    let ledger: LocalLedger | undefined;
    try {
      const workspaceDir = path.join(root, "workspace");
      const store = new LocalCasStore(path.join(root, "cas"));
      await store.init();
      const engine = makeFakeEngine();
      await engine.scaffold(workspaceDir, project.skeletonId, project.name);
      const result = spawnSync(process.execPath, [child, root, boundary], { encoding: "utf8" });
      expect(result.error).toBeUndefined();
      expect(process.platform === "win32" ? result.status !== 0 : result.signal === "SIGKILL", result.stderr).toBe(true);
      expect(await readFile(path.join(root, "boundary"), "utf8")).toBe(boundary);

      ledger = new LocalLedger(db);
      const session = makeFakeSession();
      const orch = new TurnOrchestrator({ project, workspaceDir, engine, store, ledger, session,
        playtest: { suiteVersion: "1.0.0", async run({ artifact }) { return makeEvidence(artifact.artifactDigestHex, true); } },
      });
      expect((await orch.recoverAfterProcessRestart()).fencedDeadWorker).toBe(true);
      const state = ledger.getProjectSyncState(project.projectId)!;
      const attempt = ledger.getAttemptByCommandId("interrupted")!;
      const interrupted = ledger.getLatestInterruptedTurn(project.projectId);
      const candidate = ledger.getFailedCandidate(project.projectId, attempt.attemptId);
      await store.pruneCache({ ...ledger.collectCasRetentionRefs(project.projectId), minAgeMs: 0 });
      await store.verifySealedSource(state.baselineSourceRev!);
      const committed = boundary === "after_sql_commit";
      expect(state.previewRev).toBe(committed ? 1 : null);
      expect(state.casVersion).toBe(committed ? 1 : 0);
      expect(await readFile(path.join(workspaceDir, "src/main.ts"), "utf8")).toContain(committed ? "version = 2" : "version = 0");
      if (committed) {
        expect(attempt.status).toBe("committed");
        expect(interrupted).toBeNull();
      } else {
        expect(interrupted).toMatchObject({ attemptId: attempt.attemptId, prompt: "Add a recovery marker", errorCode: "WORKER_EPOCH_FENCED" });
      }
      if (boundary !== "bound-playtest") {
        expect(candidate).toBeNull();
        expect(interrupted?.candidateSourceRev).toBeUndefined();
        return;
      }
      expect(candidate).toMatchObject({ baseSourceRev: state.baselineSourceRev, baseRevision: 0, baseCasVersion: 0, candidateSourceRev: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(interrupted?.candidateSourceRev).toBe(candidate!.candidateSourceRev);
      await store.verifySealedSource(candidate!.candidateSourceRev);
      expect(await store.readSourceFile(candidate!.candidateSourceRev, "src/main.ts")).toContain("version = 2");
      // Prove the normal gated retry actually starts from the retained bytes.
      let input = "";
      session.nextMutator = async (dir) => { input = await readFile(path.join(dir, "src/main.ts"), "utf8"); };
      const retry = await orch.execute({
        projectId: project.projectId, commandId: "retry", kind: "create", prompt: "Finish the marker",
        workerEpoch: state.workerEpoch, expectedRevision: 0, expectedCasVersion: 0,
        createdAt: project.createdAt, expiresAt: "2099-01-01T00:00:00.000Z",
      }, undefined, { resumeCandidateBaseline: candidate!, resumeFromCandidateSourceRev: candidate!.candidateSourceRev });
      expect(input).toContain("version = 2");
      expect(retry.committed, retry.errorMessage).toBe(true);
    } finally {
      ledger?.close();
      await rm(root, { recursive: true, force: true });
    }
  });
});
