import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { StudioHost } from "../host.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";

it.each(["pass", "fail", "reset"])("trials the sealed edit, returns to the original and verifies without a second author (%s)", async verdict => {
  const root = await mkdtemp(join(tmpdir(), "rule-trial-"));
  const playtest = makePassingPlaytest();
  const replay = playtest.run.bind(playtest);
  const verify = vi.spyOn(playtest, "run");
  const author = vi.fn();
  const host = new StudioHost({ playtest, codingSessionFactory: ({ initialSnapshot }) => {
    const session = createDeterministicStudioSession(initialSnapshot);
    return { ...session, async run(req) {
      author();
      const file = join(req.workspaceDir, "design-constraints.json");
      const design = JSON.parse(await readFile(file, "utf8"));
      design.lockedRules = design.lockedRules.filter((r: { id: string }) => r.id !== "lock-platformer-3c");
      await writeFile(file, JSON.stringify(design));
      const path = join(req.workspaceDir, "src/config.json");
      const config = JSON.parse(await readFile(path, "utf8"));
      config.values.runSpeed = 350;
      await writeFile(path, JSON.stringify(config));
      return session.run(req);
    } };
  } });
  try {
    const created = await host.createProject({ targetDir: join(root, "game"), name: "Test",
      skeletonId: "pixel-dash", autoBootstrapV1: false });
    let ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);
    const v1 = await host.getProjectState();
    const frameAncestorsOrigin = "http://localhost:45678";
    const original = await host.startPreview({ ...ids, frameAncestorsOrigin });
    const edit = { ...ids, expectedRevision: 1, expectedCasVersion: v1.pointers.casVersion, prompt: "Change steering" };
    const result = await host.submitAgentTurn(edit);
    expect(result.errorCode).toBe("LOCKED_RULE_VIOLATION");
    const { candidateSourceRev, ...baseline } = result.lockedRuleCandidate!;
    const oldSession = ids.projectSessionId;
    await host.closeProject();
    const reopened = await host.openProject({ projectDir: created.workspaceDir, autoBootstrapV1: false });
    ids = { ...ids, projectSessionId: reopened.projectSessionId };
    expect(ids.projectSessionId).not.toBe(oldSession);
    expect((await host.getChatHistory(ids)).pendingRuleChange).toMatchObject({
      prompt: edit.prompt, candidate: result.lockedRuleCandidate, ruleIds: result.violatedRuleIds,
    });
    expect((await host.getChatHistory({ ...ids, revision: 1 })).pendingRuleChange).toBeUndefined();
    const initial = await host.getCreatorSessionState(ids);
    await host.getCreatorSessionState({ ...ids, projectSessionEpoch: initial.projectSessionEpoch,
      syncEntities: [{ objectId: "hero-fox", sceneId: "rooftop-run", assetSlotId: "hero-fox",
        label: "Runner", kind: "player", tuningKeys: ["runSpeed", "jumpVelocity"] }] });
    const draft = await host.dispatchEditCommand({ ...ids, command: {
      operationId: "tune-jump", projectSessionEpoch: initial.projectSessionEpoch,
      expectedDocumentRevision: initial.documentRevision, target: { kind: "param", key: "jumpVelocity" },
      patch: { jumpVelocity: 580 }, source: "slider", label: "Higher jump",
    } });
    expect(draft.result.status).toBe("accepted");
    const conflict = await host.dispatchEditCommand({ ...ids, command: {
      operationId: "tune-speed", projectSessionEpoch: initial.projectSessionEpoch,
      expectedDocumentRevision: draft.snapshot.documentRevision, target: { kind: "param", key: "runSpeed" },
      patch: { runSpeed: 290 }, source: "slider", label: "Run faster",
    } });
    expect(conflict.result.status).toBe("accepted");
    const active = await host.startPreview({ ...ids, frameAncestorsOrigin });
    const waiting = await host.getProjectState();
    expect(waiting.pointers).toMatchObject({ previewRev: 1, casVersion: v1.pointers.casVersion });
    const request = { ...ids, frameAncestorsOrigin, candidateId: baseline.attemptId, deferActivation: true,
      expectedBaseRevision: 1, expectedBaseCasVersion: v1.pointers.casVersion };
    const count = verify.mock.calls.length;
    await expect(host.startDraftPreview({ ...request, tuningPatch: { runSpeed: 280 } })).rejects.toThrow();
    await expect(host.startDraftPreview({ ...request, expectedBaseCasVersion: 456 })).rejects.toThrow();
    await expect(host.startDraftPreview({ ...request, projectSessionId: oldSession })).rejects.toThrow();
    const trial = await host.startDraftPreview(request);
    if (trial.superseded) throw new Error("trial superseded");
    expect(trial).toMatchObject({ candidateId: baseline.attemptId, draftId: baseline.attemptId, isDraft: true,
      baseRevision: 1, baseSourceRev: baseline.baseSourceRev, turnToken: baseline.attemptId });
    expect(trial.origin).not.toBe(original.origin);
    expect(trial.artifactDigestHex).not.toBe(original.artifactDigestHex);
    expect((await fetch(active.baseUrl)).ok).toBe(true);
    expect((await fetch(trial.baseUrl)).ok).toBe(true);
    expect(await host.settleDraftPreview({ ...ids, draftGeneration: trial.draftGeneration, accept: true })).toBe(true);
    const during = await host.getProjectState();
    expect(during.pointers).toEqual(waiting.pointers);
    expect(during.revisions).toEqual(v1.revisions);
    expect(during.config?.values.runSpeed).toBe(270);
    expect((await host.getCreatorSessionState(ids)).documentView.values.jumpVelocity).toBe(580);
    expect(await host.stopDraftPreview(ids)).toBe(true);
    expect((await host.startPreview({ ...ids, frameAncestorsOrigin })).artifactDigestHex).toBe(original.artifactDigestHex);
    const again = await host.startDraftPreview(request);
    expect(again).toMatchObject({ artifactDigestHex: trial.artifactDigestHex });
    expect(verify).toHaveBeenCalledTimes(count);
    const confirm = { ...edit, ...ids, resumeFromCandidateSourceRev: candidateSourceRev,
      resumeCandidateBaseline: baseline, authorizedRuleChangeIds: result.violatedRuleIds! };
    if (verdict === "reset") {
      await host.resetChatSession(ids);
      expect((await host.getChatHistory(ids)).pendingRuleChange).toBeUndefined();
      expect(await host.settleDraftPreview({ ...ids, draftGeneration: again.draftGeneration, accept: true })).toBe(false);
      await expect(host.startDraftPreview(request)).rejects.toThrow();
      expect(await host.submitAgentTurn(confirm)).toMatchObject({ committed: false, errorCode: "STALE_FAILURE_CANDIDATE" });
      expect(verify).toHaveBeenCalledTimes(count);
      expect((await host.getProjectState()).pointers).toEqual(waiting.pointers);
      return;
    }
    if (verdict === "fail") verify.mockImplementationOnce(async p => ({
      ...await replay(p), promotable: false, verificationLevel: "failed",
    }));
    const approved = await host.submitAgentTurn(confirm);
    expect(verify).toHaveBeenCalledTimes(count + 1);
    expect(author).toHaveBeenCalledTimes(1);
    expect(await host.settleDraftPreview({ ...ids, draftGeneration: again.draftGeneration, accept: true })).toBe(false);
    await expect(host.startDraftPreview(request)).rejects.toThrow();
    expect((await host.getChatHistory(ids)).pendingRuleChange).toBeUndefined();
    expect(await host.submitAgentTurn(confirm)).toMatchObject({ committed: false, errorCode: "STALE_FAILURE_CANDIDATE" });
    expect(author).toHaveBeenCalledTimes(1);
    if (verdict === "fail") {
      expect(approved).toMatchObject({ committed: false, keptRevision: 1 });
      expect((await host.getProjectState()).pointers).toMatchObject({ previewRev: 1, casVersion: v1.pointers.casVersion });
      expect((await host.getCreatorSessionState(ids)).documentView.values).toMatchObject({ runSpeed: 290, jumpVelocity: 580 });
      return;
    }
    expect(approved.committed, approved.errorMessage).toBe(true);
    expect(approved.revision).toMatchObject({ revision: 2, sourceRev: candidateSourceRev,
      artifactDigestHex: trial.artifactDigestHex });
    expect((await host.getProjectState()).config?.values.runSpeed).toBe(350);
    expect(await host.getCreatorSessionState(ids)).toMatchObject({
      dirty: true, documentView: { values: { jumpVelocity: 580, runSpeed: 350 } },
      postCommitHandoff: { status: "archived_conflict", replayedParamKeys: ["jumpVelocity"],
        archivedJournalFile: expect.any(String),
        conflicts: [{ key: "runSpeed", kind: "same_field_edited", previousValue: 290 }] },
    });
  } finally {
    await host.closeProject();
    await rm(root, { recursive: true, force: true });
  }
});
