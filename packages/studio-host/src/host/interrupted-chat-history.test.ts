import { describe, it, expect, vi } from "vitest";
import { getChatHistoryOp } from "./project-helpers.js";

describe("interrupted chat recovery", () => {
  it.each(["valid", "stale revision", "stale CAS", "changed base", "missing base", "missing candidate"])(
    "offers only verified current-base candidate metadata (%s)", async (mode) => {
      const candidate = { attemptId: "attempt", baseSourceRev: "base", candidateSourceRev: "candidate",
        baseRevision: 1, baseCasVersion: 4, prompt: "finish the draft", errorCode: "WORKER_EPOCH_FENCED" };
      const verifySealedSource = vi.fn(async (source: string) => {
        if (mode === "missing " + source) throw new Error("missing");
      });
      const ctx = { project: { projectId: "project" }, store: { verifySealedSource }, ledger: {
        privateDraftSources: () => [], interruptedPlayable: () => null,
        getProject: () => ({ pointers: { previewRev: 1 } }), getLatestInterruptedTurn: () => candidate,
        getProjectSyncState: () => ({ previewRev: mode === "stale revision" ? 2 : 1, casVersion: mode === "stale CAS" ? 5 : 4 }),
        getRevision: () => ({ sourceRev: mode === "changed base" ? "another" : "base" }), getVisibleChat: () => [],
      } };
      const host = { requireProject: () => ctx, assertNotClosing() {}, assertMatchingProjectId() {} };
      const history = await getChatHistoryOp(host as unknown as Parameters<typeof getChatHistoryOp>[0], { projectId: "project" });
      expect(history.interruptedTurn?.prompt).toBe(candidate.prompt);
      expect(history.interruptedTurn?.candidateSourceRev).toBe(mode === "valid" ? "candidate" : undefined);
    });
});
