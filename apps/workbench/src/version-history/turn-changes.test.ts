import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pairReplies } from "../creator-craft/turn-history.js";
import type { PressMakeDesktopBridge, PreviewSessionInfo, RevisionDiffSummary, StudioProjectSnapshot } from "../types.js";
import { createTurnRedo, mountedSavedRevision, readTurnChanges, sameWorkspace } from "./turn-changes.js";
import { resolveQuickRollbackTarget } from "./index.js";

type Snapshot = StudioProjectSnapshot;
type Summary = RevisionDiffSummary;
type Origin = NonNullable<Summary["origin"]>;

function project(head = 6, cas = 10) {
  const projectId = "game";
  const revisions = [null, 1, 2, 2, 4, 5, 6].map((parentRevision, i) => ({
    revision: i + 1, parentRevision, projectId, commandId: "command-" + i, evidenceId: "e-" + i,
    sourceRev: String(i + 1).repeat(64), artifactDigestHex: String(i + 2).repeat(64),
    artifactDigestLabel: "label-" + i, summary: "identical", piActiveLeafId: "shared",
    createdAt: "2026-12-18T23:00:00Z",
  }));
  return {
    projectSessionId: "open-1", project: { projectId }, workspaceDir: "/fixture/game",
    pointers: { projectId, previewRev: head, casVersion: cas, workerEpoch: 1 },
    syncState: { projectId, syncedCasVersion: cas, activeAttemptId: null },
    revisions: revisions.slice(0, head === 7 ? 7 : 6),
    needsRepair: false, busyByOtherProcess: false, activeTurn: null,
  } as unknown as Snapshot;
}

function fixture(snap: Snapshot, alter?: (summary: Summary) => void) {
  const getRevisionSummary = vi.fn<PressMakeDesktopBridge["getRevisionSummary"]>(async req => {
    expect(req.projectId).toBe(snap.project.projectId);
    expect(req.projectSessionId).toBe(snap.projectSessionId);
    const r = req.revision;
    const origin: Origin = {
      attemptId: "attempt-" + r, kind: r === 1 ? "create" : "edit",
      turnStartRevision: [1, 2, 3, 4, 4, 4, 7][r - 1]!,
      baseCasVersion: [0, 1, 2, 7, 8, 9, 10][r - 1]!, chatHeadId: "inherited",
    };
    const find = (n: number | undefined) => snap.revisions.find(rev => rev.revision === n);
    const summary: Summary = structuredClone({
      revision: find(r)!, previousRevision: find(req.compareToRevision) ?? null,
      configValues: { speed: r }, previousConfigValues: { speed: req.compareToRevision ?? 0 },
      assetSlots: [], previousAssetSlots: [], origin,
    });
    alter?.(summary);
    return summary;
  });
  const read = (revision = snap.pointers.previewRev!, current = () => true) =>
    readTurnChanges(snap, revision, { getRevisionSummary }, current);
  return { read, getRevisionSummary };
}

beforeEach(() => {
  const data = new Map<string, string>();
  vi.stubGlobal("window", { localStorage: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  } });
});
afterEach(() => vi.unstubAllGlobals());

describe("creation turn provenance", () => {
  it("follows v6 → v5 → v4 to the actual v2 fork and compares the complete saved result", async () => {
    const snap = project();
    const { read, getRevisionSummary } = fixture(snap);
    const change = (await read())!;
    expect(change.turn?.revisions.map(r => r.revision)).toEqual([4, 5, 6]);
    expect(change.base?.revision).toBe(2);
    expect(change.summary.previousConfigValues).toEqual({ speed: 2 });
    expect(getRevisionSummary.mock.calls.map(([r]) => [r.revision, r.compareToRevision, r.includeFileDiff]))
      .toEqual([[6, 5, true], [5, 4, false], [4, 2, false], [6, 2, true]]);
    expect(createTurnRedo().action(snap, change)).toBe("undo");
    expect(resolveQuickRollbackTarget(snap, 6)).toBe(5);
    snap.revisions[5]!.parentRevision = null;
    expect(resolveQuickRollbackTarget(snap, 6)).toBeNull();
  });

  it("never merges an adjacent author turn on the same chat head, text or timestamp", async () => {
    const snap = project(7, 11);
    const { read } = fixture(snap);
    const last = (await read())!;
    expect(last.turn?.revisions.map(r => r.revision)).toEqual([7]);
    expect(last.base?.revision).toBe(6);
    expect(createTurnRedo().action(snap, (await read(6))!)).toBeNull();
    expect(createTurnRedo().action(snap, (await read(1))!)).toBeNull();
    expect(pairReplies(snap.revisions, ["shared", "other"].map(id => ({
      id, text: "identical", role: "assistant", adapterKind: "mock",
    }))).size).toBe(0);
  });

  it.each(["legacy", "missing", "wrong-turn", "gap", "duplicate", "non-author", "different-work", "different-project"])(
    "falls back to the actual parent comparison on %s", async fault => {
      const snap = project();
      const { read } = fixture(snap, summary => {
        if (fault === "legacy") delete summary.origin;
        if (summary.revision.revision !== 5) return;
        if (fault === "missing") delete summary.origin;
        if (fault === "wrong-turn") summary.origin!.turnStartRevision = 5;
        if (fault === "gap") summary.origin!.baseCasVersion = 6;
        if (fault === "duplicate") summary.origin!.attemptId = "attempt-6";
        if (fault === "non-author") summary.origin!.kind = "tune_apply";
        if (fault === "different-work") summary.revision.sourceRev = "f".repeat(64);
        if (fault === "different-project") summary.revision.projectId = "other";
      });
      const result = (await read())!;
      expect(result.turn).toBeUndefined();
      expect(result.summary.previousRevision?.revision).toBe(5);
      expect(createTurnRedo().action(snap, result)).toBeNull();
    },
  );

  it("rejects a stale final comparison, a project switch during the read, and a changed proof at the same CAS", async () => {
    const snap = project();
    expect(await fixture(snap, summary => {
      if (summary.revision.revision === 6 && summary.previousRevision?.revision === 2) {
        summary.previousRevision.artifactDigestHex = "f".repeat(64);
      }
    }).read()).toBeNull();
    let current = snap;
    const late = fixture(snap).read(6, () => sameWorkspace(snap, current));
    current = { ...snap, projectSessionId: "next" };
    expect(await late).toBeNull();
    const changed = project();
    changed.revisions[4]!.evidenceId = "new-review";
    expect(sameWorkspace(snap, changed)).toBe(false);
    expect(createTurnRedo().action(changed, (await fixture(snap).read())!)).toBeNull();
  });

  it("identifies only an actually mounted saved artifact, even when editing a different version", () => {
    const snap = project();
    const preview = { projectId: "game", projectSessionId: snap.projectSessionId, revision: 2,
      artifactDigestHex: snap.revisions[1]!.artifactDigestHex } as PreviewSessionInfo;
    expect(mountedSavedRevision(snap, preview)).toBe(2);
    for (const patch of [{ projectId: "other" }, { projectSessionId: "other" }, { artifactDigestHex: "" },
      { artifactDigestHex: snap.revisions[5]!.artifactDigestHex }, { isDraft: true as const }, { candidateId: "draft" },
      { isPrebuiltSample: true }]) {
      expect(mountedSavedRevision(snap, { ...preview, ...patch })).toBeNull();
    }
    expect(mountedSavedRevision(snap, null)).toBeNull();
  });
});

describe("redo from confirmed rollback receipts", () => {
  it("recovers the exact v6 tip on a fresh session, supports consecutive undo and consumes each redo once", async () => {
    const v6 = project();
    const v2 = project(2, 11);
    const v1 = project(1, 12);
    const original = createTurnRedo();
    original.committed(v6, v2, (await fixture(v6).read())!);
    original.committed(v2, v1, (await fixture(v2).read())!);
    const reopened = createTurnRedo();
    const restart = (snap: Snapshot) => ({ ...snap, projectSessionId: "new-session",
      pointers: { ...snap.pointers, workerEpoch: 2 } });
    const base = restart(v1);
    const restored = restart(project(2, 13));
    const final = restart(project(6, 14));
    const first = (await fixture(base).read(reopened.target(base)))!;
    expect(first.tip.revision).toBe(2);
    expect(reopened.action(base, first)).toBe("redo");
    reopened.committed(base, restored, first);
    const second = (await fixture(restored).read(reopened.target(restored)))!;
    expect(second.tip.revision).toBe(6);
    expect(reopened.action(restored, second)).toBe("redo");
    reopened.committed(restored, final, second);
    expect(createTurnRedo().target(final)).toBeUndefined();
  });

  it("does not replay after an intervening edit, ABA, clone, changed origin, or another branch", async () => {
    const v6 = project();
    const base = project(2, 11);
    const journal = createTurnRedo();
    journal.committed(v6, base, (await fixture(v6).read())!);
    expect(journal.target(project(7, 12))).toBeUndefined();
    expect(journal.target(project(2, 13))).toBeUndefined();
    expect(journal.target({ ...base, workspaceDir: "/fixture/clone" })).toBeUndefined();
    expect(journal.target({ ...base, project: { ...base.project, projectId: "other" } })).toBeUndefined();
    expect(journal.action(base, (await fixture(base).read(3))!)).toBeNull();
    const changed = (await fixture(base, s => { s.origin!.attemptId += "-new"; }).read(6))!;
    expect(journal.action(base, changed)).toBeNull();
  });

  it("never records redo on conflict, stale commit, incomplete sync or a missing target", async () => {
    const v6 = project();
    const change = (await fixture(v6).read())!;
    const journal = createTurnRedo();
    const pending = project(2, 11);
    pending.syncState.pendingSyncSourceRev = change.base!.sourceRev;
    const missing = project(2, 11);
    missing.revisions.splice(1, 1);
    for (const failed of [v6, project(2, 12), project(3, 11), pending, missing]) {
      journal.committed(v6, failed, change);
      expect(journal.target(project(2, 11))).toBeUndefined();
    }
  });
});
