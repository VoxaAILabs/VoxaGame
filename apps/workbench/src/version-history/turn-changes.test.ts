import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pairReplies } from "../creator-craft/turn-history.js";
import type { PressMakeDesktopBridge, PreviewSessionInfo, RevisionDiffSummary, StudioProjectSnapshot } from "../types.js";
import {
  createHistorySnapshots, createTurnRedo, mountedSavedRevision, readTurnChanges, sameWorkspace, type TurnChangesBridge,
} from "./turn-changes.js";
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

describe("history generations", () => {
  it("detaches the review and invalidates on in-place evidence or pointer changes, including ABA", () => {
    const history = createHistorySnapshots();
    const live = project();
    const initial = history.ingest(live)!;
    expect(Object.isFrozen(initial.snap.revisions[0])).toBe(true);
    expect(Object.isFrozen(initial.snap.pointers)).toBe(true);
    expect(history.ingest(structuredClone(live))?.token).toBe(initial.token);
    const old = live.revisions[0]!.evidenceId;
    live.revisions[0]!.evidenceId = "new";
    expect(history.ingest(live)?.token).not.toBe(initial.token);
    expect(initial.snap.revisions[0]!.evidenceId).toBe(old);
    live.revisions[0]!.evidenceId = old;
    expect(history.ingest(live)?.token).not.toBe(initial.token);
    expect(history.pending(initial, live)).toBe(false);
    for (const mutate of [
      () => live.pointers.workerEpoch++, () => live.pointers.previewRev = 2,
      () => live.pointers.casVersion++, () => live.pointers.previewRev = 6,
      () => live.pointers.publishedRev = 3, () => live.workspaceDir += "-clone",
      () => live.projectSessionId = "new-window", () => live.project.projectId = "new-project",
    ]) {
      const before = history.ingest(live)!;
      mutate();
      expect(history.pending(before, live)).toBe(false);
      expect(history.ingest(live)?.token).not.toBe(before.token);
    }
  });

  it("does not revive a request after a session switch or a disconnected window", () => {
    const first = createHistorySnapshots();
    const second = createHistorySnapshots();
    const snap = project();
    const a = first.ingest(snap)!;
    const b = second.ingest(snap)!;
    expect(a.token).not.toBe(b.token);
    first.ingest({ ...snap, projectSessionId: "reopened" });
    first.ingest(snap);
    expect(first.pending(a, snap)).toBe(false);
    expect(second.pending(b, snap)).toBe(true);
    second.ingest(null);
    expect(second.pending(b, snap)).toBe(false);
  });
});

describe("batched turn changes", () => {
  it.each([[100, 4], [1000, 20], [100, 1]])("proves a fork in one host transaction at R=%i L=%i", async (size, length) => {
    const snap = project();
    const start = size - length + 1;
    const base = start - 3;
    snap.projectSessionId = crypto.randomUUID();
    snap.pointers.casVersion = snap.syncState.syncedCasVersion = size;
    snap.pointers.previewRev = size;
    snap.revisions = Array.from({ length: size }, (_, i) => ({
      ...snap.revisions[0]!, revision: i + 1, parentRevision: i + 1 === start ? base : i || null,
      commandId: (i + 1 > start ? `studio-refine-r${i + 1 - start}-from-v${start}-` : "studio-agent-") +
        i.toString(16).padStart(8, "0"),
      sourceRev: (i + 1).toString(16).padStart(64, "0"), evidenceId: "review-" + i,
    }));

    // Exercise the built host's actual origin verifier and diff reader, with
    // synthetic ledger rows and source bytes. Both endpoints use this fixture.
    const url = new URL("../../../../packages/studio-host/dist/host/project-helpers.js", import.meta.url).href;
    const ops = await import(url);
    const db = new DatabaseSync(":memory:");
    const exec = vi.spyOn(db, "exec");
    const rows = structuredClone(snap.revisions);
    const byCommand = new Map(rows.map(r => [r.commandId, r]));
    let winner = "B";
    const ledger = {
      db, getProject: () => snap, getVisibleChat: () => null,
      getRevision: (_id: string, n: number) => rows[n - 1] ?? null,
      getAttemptByCommandId: vi.fn((commandId: string) => {
        const r = byCommand.get(commandId)!;
        return { commandId, projectId: r.projectId, attemptId: "at-" + r.revision, baseRevision: r.parentRevision ?? 0,
          baseCasVersion: r.revision - 1, status: "committed", kind: "edit", committedRevision: r.revision,
          candidateDigestHex: r.artifactDigestHex };
      }),
      getEvidence: vi.fn((id: string) => {
        const r = rows[Number(id.slice(7))]!;
        return { artifactDigestHex: r.artifactDigestHex, visualCriticVerdict: {
          decision: "visual_passed", artifactDigestHex: r.artifactDigestHex, blindIsolationVerified: true,
          pairwise: { candidateAId: "rev-" + r.parentRevision, candidateBId: "working-head", winner, scoreDelta: 2 },
        } };
      }),
    };
    const openSourceSnapshot = vi.fn(async (source: string) => ({
      files: [], readFile: async (name: string) => Buffer.from(JSON.stringify(
        name === "src/config.json" ? { values: { speed: parseInt(source, 16) } } : { slots: [] },
      )),
    }));
    const ctx = { project: snap.project, canonicalWorkspaceDir: snap.workspaceDir, ledger, store: { openSourceSnapshot } };
    const host = { requireProject: () => ctx, assertNotClosing: vi.fn(), assertMatchingProjectId: vi.fn() };
    const legacy = vi.fn<PressMakeDesktopBridge["getRevisionSummary"]>(req => ops.getRevisionSummaryOp(host, req));
    const batch = vi.fn<NonNullable<TurnChangesBridge["getTurnChangesSummary"]>>(req => ops.getTurnChangesSummaryOp(host, req));
    try {
      const before = await readTurnChanges(snap, size, { getRevisionSummary: legacy }, () => true);
      expect(legacy).toHaveBeenCalledTimes(length === 1 ? 1 : length + 1);
      legacy.mockClear();
      openSourceSnapshot.mockClear();
      ledger.getEvidence.mockClear();
      ledger.getAttemptByCommandId.mockClear();
      const history = createHistorySnapshots();
      const gen = history.ingest(snap)!;
      const current = vi.fn(() => history.pending(gen, snap));
      const read = () => readTurnChanges(gen.snap, size, { getRevisionSummary: legacy, getTurnChangesSummary: batch }, current);
      const after = await read();
      expect(batch).toHaveBeenCalledTimes(1);
      expect(batch.mock.calls[0]![0].expectedLineage).toHaveLength(length + 1);
      expect(legacy).not.toHaveBeenCalled();
      expect(current).toHaveBeenCalledTimes(2);
      expect(exec.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN DEFERRED", "ROLLBACK"]);
      expect(ledger.getEvidence).toHaveBeenCalledTimes(length - 1);
      expect(ledger.getAttemptByCommandId).toHaveBeenCalledTimes(length);
      expect(openSourceSnapshot.mock.calls.map(([id]) => parseInt(id, 16))).toEqual([size, base]);
      expect(after).toEqual(before);
      expect(after!.turn!.revisions).toHaveLength(length);
      expect(after!.base?.revision).toBe(base);
      expect(createTurnRedo().action(gen.snap, after!)).toBe("undo");
      if (length > 1) {
        winner = "tie";
        expect(await read()).toMatchObject({ base: { revision: size - 1 }, summary: { previousConfigValues: { speed: size - 1 } } });
        winner = "B";
        rows[start - 1]!.evidenceId = "replaced";
        const stale = await read();
        expect(stale?.turn).toBeUndefined();
        expect(stale?.base?.revision).toBe(size - 1);
      }
      rows[size - 1]!.evidenceId = "different";
      expect(await read()).toBeNull();
    } finally {
      db.close();
    }
  });

  it("rejects a stale or contradictory batch and only falls back with the actual parent diff", async () => {
    const snap = project();
    const { getRevisionSummary } = fixture(snap);
    const summary = (n: number, prev: number) => getRevisionSummary({
      projectId: snap.project.projectId, projectSessionId: snap.projectSessionId, revision: n, compareToRevision: prev,
    });
    const selected = await summary(6, 5);
    const grouped = await summary(6, 2);
    const prior = await summary(5, 4);
    const read = (getTurnChangesSummary: NonNullable<TurnChangesBridge["getTurnChangesSummary"]>, current = () => true) =>
      readTurnChanges(snap, 6, { getRevisionSummary, getTurnChangesSummary }, current);
    getRevisionSummary.mockClear();
    expect(await read(async () => null)).toBeNull();
    const parent = await read(async () => ({ summary: selected, ancestors: [] }));
    expect(parent?.base?.revision).toBe(5);
    expect(parent?.turn).toBeUndefined();
    expect(await read(async () => ({ summary: grouped, ancestors: [] }))).toBeNull();
    prior.revision.evidenceId = "changed";
    expect(await read(async () => ({ summary: grouped, ancestors: [{ revision: prior.revision, origin: prior.origin! }] }))).toBeNull();
    let active = true;
    const late = read(async () => ({ summary: selected, ancestors: [] }), () => active);
    active = false;
    expect(await late).toBeNull();
    expect(getRevisionSummary).not.toHaveBeenCalled();
  });
});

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
