import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { StudioHost } from "../host.js";
import { createDeterministicStudioSession } from "../project-lifecycle.js";
import { makePassingPlaytest } from "../session/handoff-playtest.fixture.js";

it("trials the exact sealed edit, returns to the original, then verifies without a second author", async () => {
  const root = await mkdtemp(join(tmpdir(), "rule-trial-"));
  const playtest = makePassingPlaytest();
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
    const ids = { projectId: created.project.projectId, projectSessionId: created.projectSessionId };
    expect((await host.ensureV1Bootstrapped(ids))?.committed).toBe(true);
    const v1 = await host.getProjectState();
    const frameAncestorsOrigin = "http://localhost:45678";
    const original = await host.startPreview({ ...ids, frameAncestorsOrigin });
    const edit = { ...ids, expectedRevision: 1, expectedCasVersion: v1.pointers.casVersion, prompt: "Change steering" };
    const result = await host.submitAgentTurn(edit);
    expect(result.errorCode).toBe("LOCKED_RULE_VIOLATION");
    const { candidateSourceRev, ...baseline } = result.lockedRuleCandidate!;
    const waiting = await host.getProjectState();
    expect(waiting.pointers).toMatchObject({ previewRev: 1, casVersion: v1.pointers.casVersion });
    const request = { ...ids, frameAncestorsOrigin, candidateId: baseline.attemptId, deferActivation: true,
      expectedBaseRevision: 1, expectedBaseCasVersion: v1.pointers.casVersion };
    const count = verify.mock.calls.length;
    await expect(host.startDraftPreview({ ...request, tuningPatch: { runSpeed: 280 } })).rejects.toThrow();
    await expect(host.startDraftPreview({ ...request, expectedBaseCasVersion: 456 })).rejects.toThrow();
    await expect(host.startDraftPreview({ ...request, projectSessionId: crypto.randomUUID() })).rejects.toThrow();
    const trial = await host.startDraftPreview(request);
    if (trial.superseded) throw new Error("trial superseded");
    expect(trial).toMatchObject({ candidateId: baseline.attemptId, draftId: baseline.attemptId, isDraft: true,
      baseRevision: 1, baseSourceRev: baseline.baseSourceRev, turnToken: baseline.attemptId });
    expect(trial.origin).not.toBe(original.origin);
    expect(trial.artifactDigestHex).not.toBe(original.artifactDigestHex);
    expect((await fetch(original.baseUrl)).ok).toBe(true);
    expect((await fetch(trial.baseUrl)).ok).toBe(true);
    expect(await host.settleDraftPreview({ ...ids, draftGeneration: trial.draftGeneration, accept: true })).toBe(true);
    const during = await host.getProjectState();
    expect(during.pointers).toEqual(waiting.pointers);
    expect(during.revisions).toEqual(v1.revisions);
    expect(during.config?.values.runSpeed).toBe(270);
    expect(await host.stopDraftPreview(ids)).toBe(true);
    expect((await host.startPreview({ ...ids, frameAncestorsOrigin })).artifactDigestHex).toBe(original.artifactDigestHex);
    const again = await host.startDraftPreview(request);
    expect(again).toMatchObject({ artifactDigestHex: trial.artifactDigestHex });
    expect(verify).toHaveBeenCalledTimes(count);
    const confirm = { ...edit, resumeFromCandidateSourceRev: candidateSourceRev,
      resumeCandidateBaseline: baseline, authorizedRuleChangeIds: result.violatedRuleIds! };
    const approved = await host.submitAgentTurn(confirm);
    expect(approved.committed, approved.errorMessage).toBe(true);
    expect(approved.revision).toMatchObject({ revision: 2, sourceRev: candidateSourceRev,
      artifactDigestHex: trial.artifactDigestHex });
    expect(verify).toHaveBeenCalledTimes(count + 1);
    expect(await host.settleDraftPreview({ ...ids, draftGeneration: again.draftGeneration, accept: true })).toBe(false);
    await expect(host.startDraftPreview(request)).rejects.toThrow();
    expect((await host.getProjectState()).config?.values.runSpeed).toBe(350);
    expect(author).toHaveBeenCalledTimes(1);
  } finally {
    await host.closeProject();
    await rm(root, { recursive: true, force: true });
  }
});
