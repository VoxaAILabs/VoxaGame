import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { CreationTimingSchema, hasPlayableCheckpointEvidence, type PlaytestEvidence } from "@pressmake/protocol";
import { LocalLedger, LocalCasStore, TurnOrchestrator, withAuthorSession } from "./index.js";
import { makeEvidence, makeFakeEngine, makeFakeSession } from "./turn-recovery.fixture.js";

function dualProof(digest: string): PlaytestEvidence {
  const ev = makeEvidence(digest, true);
  return { ...ev, environments: [ev.environments[0]!, { ...ev.environments[0]!, viewportId: "mobile",
    viewportWidth: 390, viewportHeight: 844 }],
    contactSheetPaths: ["frames/desktop.png", "frames/mobile.png"],
    assertions: (["desktop", "mobile"] as const).flatMap(viewportId =>
      ["boot", "restart", "real_input_moves_player", "restart_resets_state_cleanly"].map(id =>
        ({ viewportId, id, name: id, mandatory: true, passed: true, screenshotPath: "frames/" + viewportId + ".png" }))) };
}

it("does not treat a single view, a failed restart or a smoke test as a checkpoint", () => {
  const ev = dualProof("a".repeat(64));
  expect(hasPlayableCheckpointEvidence(ev)).toBe(true);
  expect(hasPlayableCheckpointEvidence({ ...ev, environments: ev.environments.slice(0, 1) })).toBe(false);
  expect(hasPlayableCheckpointEvidence({ ...ev, assertions: ev.assertions.slice(0, -1) })).toBe(false);
  expect(hasPlayableCheckpointEvidence({ ...ev, verificationTrack: "fast_tweak" })).toBe(false);
  expect(CreationTimingSchema.safeParse({ marks: { prompt: "secret" } }).success).toBe(false);
});

it.each(["continue", "disconnect", "edit", "cancel", "fence"])("preserves the immutable playable source on %s", async scenario => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vx-checkpoint-"));
  const workspaceDir = path.join(root, "project");
  const db = path.join(root, "ledger.sqlite");
  let ledger = new LocalLedger(db);
  const store = new LocalCasStore(path.join(root, "cas"));
  const engine = makeFakeEngine();
  const session = makeFakeSession();
  const project = { projectId: "checkpoint", name: "Original", engineId: engine.id, skeletonId: "sunlit-cove",
    servingProfile: "standard-static", createdAt: "2026-01-01T00:00:00.000Z" } as const;
  const { projectId } = project;
  const profile = engine.playtestProfile(project);
  engine.playtestProfile = () => ({ ...profile,
    viewports: [...profile.viewports, { id: "mobile", width: 390, height: 844, isMobile: true, hasTouch: true }],
    mandatoryAssertions: ["boot", "restart", "real_input_moves_player", "restart_resets_state_cleanly"] });
  const ac = new AbortController();
  const file = (dir: string) => path.join(dir, "src/main.ts");
  try {
    await store.init();
    await engine.scaffold(workspaceDir, project.skeletonId, project.name);
    const original = await readFile(file(workspaceDir), "utf8");
    ledger.createProject(project);
    let privateDir = "";
    session.nextMutator = async dir => { privateDir = dir; await writeFile(file(dir), "export const version = 1;"); };
    const orchestrator = new TurnOrchestrator({ project, workspaceDir, ledger, store, engine, session,
      playtest: { suiteVersion: "1.0.0", async run({ artifact }) { return dualProof(artifact.artifactDigestHex); } } });
    const command = { commandId: "create", projectId, workerEpoch: 1, expectedRevision: 0, expectedCasVersion: 0,
      kind: "create", prompt: "Private input", createdAt: project.createdAt, expiresAt: "2099-01-01T00:00:00.000Z" } as const;
    let inspected = false;
    const result = await withAuthorSession({
      projectId, sessionId: "session-1", signal: ac.signal, current: () => !ac.signal.aborted,
      async onPlayable(frozen, artifact, evidence) {
        expect(ledger.listRevisions(projectId)).toEqual([]);
        expect(await readFile(file(workspaceDir), "utf8")).toBe(original);
        expect(ledger.getCreationPointers(projectId)).toMatchObject({
          playableCheckpoint: frozen, approvedRevision: null, publishedRevision: null,
        });
        for (const patch of [{ sessionId: "new" }, { attemptId: "wrong" }, { generation: 0 }, { projectId: "foreign" },
          { baseRevision: 9 }, { casVersion: 9 }, { workerEpoch: 7 }]) {
          expect(() => ledger.assertAuthor({ lease: { ...frozen, ...patch }, current: () => true })).toThrow();
        }
        evidence.assertions.length = 0;
        expect(ledger.getEvidence(frozen.evidenceId)?.assertions).toHaveLength(8);
        const preview = await store.copyCheckpointPreview(artifact);
        await rm(preview.tmpDir, { recursive: true });
        await store.verifySealedArtifact(frozen.artifactDigestHex);
        await writeFile(file(privateDir), "export const version = 2;");
        inspected = true;
        if (scenario === "edit") await writeFile(file(workspaceDir), "// creator edit");
        if (scenario === "cancel") ac.abort();
        if (scenario === "fence") ledger.bumpWorkerEpoch(projectId);
        if (scenario === "disconnect") throw new Error("Provider disconnected");
        return { attemptId: frozen.attemptId, provider: "local", modelId: "author", disposition: "settled",
          settled: true, cancelled: false, finalText: "", inputTokens: 1, outputTokens: 1, costUsd: 0,
          snapshot: await session.exportSnapshot() };
      },
    }, () => orchestrator.execute(command, undefined, { signal: ac.signal }));
    expect(inspected, result.errorMessage).toBe(true);
    expect(result.committed, result.errorMessage).toBe(scenario === "continue");
    expect(await readFile(file(workspaceDir), "utf8")).toBe(scenario === "edit" ? "// creator edit" :
      scenario === "continue" ? "export const version = 1;" : original);
    ledger.close();
    ledger = new LocalLedger(db);
    const { playableCheckpoint, workingHead } = ledger.getCreationPointers(projectId);
    expect(playableCheckpoint?.attemptId).toBe(result.attemptId);
    if (scenario === "continue" || scenario === "edit") {
      expect(await store.readSourceFile(workingHead!.sourceRev, "src/main.ts")).toBe("export const version = 2;");
    }
    await store.pruneCache({ ...ledger.collectCasRetentionRefs(projectId, 0), minAgeMs: 0 });
    expect(await store.readSourceFile(playableCheckpoint!.sourceRev, "src/main.ts")).toBe("export const version = 1;");
    await store.verifySealedArtifact(playableCheckpoint!.artifactDigestHex);
    expect(ledger.getProjectSyncState(projectId)?.activeAttemptId).toBeNull();
    const reports = ledger.creationReports(projectId, result.attemptId);
    expect(JSON.stringify(reports)).not.toContain(command.prompt);
    expect(reports[0]?.shadow?.views).toHaveLength(2);
    expect(reports[0]?.timing.marks).toMatchObject({ writeEnd: expect.any(Number), stableSnapshot: expect.any(Number),
      compileStart: expect.any(Number), compileEnd: expect.any(Number), verify: expect.any(Number) });
    expect(Boolean(reports[0]?.timing.marks.promote)).toBe(result.committed);
  } finally {
    ledger.close();
    await rm(root, { recursive: true, force: true });
  }
});
