import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import type { InteractiveTurnContext, OpenProjectSession, StudioHostOpsContext, StudioPlaySessionActionRequest } from "../types.js";
import { refinementTools } from "./refinement-tools.js";

it("rebuilds private sessions from fresh digests, replays successful input only and refuses stale captures", async () => {
  const workspace = await realpath(await mkdtemp(path.join(tmpdir(), "play-refresh-")));
  let digest = "one", serial = 0, changeDuringCapture = false, mismatch = false;
  const ctx = { store: { computeSourceDigest: async () => digest } } as unknown as OpenProjectSession;
  const handle = vi.fn(async (request: StudioPlaySessionActionRequest, turn: InteractiveTurnContext & { sessionIds: Set<string> }) => {
    if (request.action === "open" && digest === "broken") return { action: "open", ok: false, errorMessage: "Build failed" };
    const { action, actions, sessionId = "s" + ++serial } = request;
    if (action === "open") {
      await turn.beforeSessionOpen?.();
      expect(turn.sessionIds.size).toBe(0);
      turn.sessionIds.add(sessionId);
      return { ok: true, action, sessionId, candidateSourceDigest: digest, artifactDigestHex: "build-" + digest };
    }
    if (action === "close") turn.sessionIds.delete(sessionId);
    if (action === "capture" && changeDuringCapture) digest = "changed-during-capture";
    return { ok: true, action, sessionId: mismatch ? "foreign" : sessionId,
      actionResults: actions?.map((s, index) => ({ index, type: s.type, ok: true })),
      screenshotDataUrls: [sessionId + "-frame"] };
  });
  const host = { handlePlaySessionAction: handle, getActiveProject: () => ctx,
    getPlaySessionManager: () => undefined, cleanupPlaySessionTmpDir: async () => {} } as unknown as StudioHostOpsContext;
  const grant = refinementTools(host, ctx, workspace, {} as Parameters<typeof refinementTools>[3],
    "test", new AbortController().signal, () => true);
  const play = grant.callbacks.playSession;
  try {
    await play({ action: "open", seed: 0, viewport: "mobile", sceneId: "start" });
    const actions = [{ type: "click" as const, x: 0.2, y: 0.4 }];
    await play({ action: "act", sessionId: "s1", actions });
    digest = "two";
    await expect(play({ action: "capture", sessionId: "s1", expectedCandidateSourceRev: "one" })).rejects.toThrow(/Stale/);
    const image = await play({ action: "capture", sessionId: "s1", replayOnRefresh: true });
    expect(image).toMatchObject({ sessionId: "s2", refreshedFrom: "s1", replayedSteps: 1,
      candidateSourceDigest: "two", artifactDigestHex: "build-two", screenshotDataUrls: ["s2-frame"] });
    expect(handle.mock.calls[2]?.[0]).toMatchObject({ action: "open", seed: 0, viewport: "mobile", sceneId: "start" });
    expect(handle.mock.calls[4]?.[0]).toMatchObject({ action: "act", sessionId: "s2", actions });
    await expect(play({ action: "inspect", sessionId: "s1" })).resolves.toMatchObject({ ok: false });
    digest = "broken";
    await expect(play({ action: "inspect", sessionId: "s2" })).resolves.toMatchObject({ ok: false, errorMessage: "Build failed" });
    digest = "three";
    await expect(play({ action: "inspect", sessionId: "s2" })).resolves.toMatchObject({ sessionId: "s3", replayedSteps: 0 });
    mismatch = true;
    await expect(play({ action: "capture", sessionId: "s3" })).rejects.toThrow(/identity/);
    mismatch = false;
    changeDuringCapture = true;
    await expect(play({ action: "capture", sessionId: "s3" })).rejects.toThrow(/stale/);
  } finally {
    await grant.drain();
    await rm(workspace, { recursive: true, force: true });
  }
  await expect(play({ action: "open" })).rejects.toThrow(/ended/);
});
