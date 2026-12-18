import { expect, it } from "vitest";
import type { LocalLedger } from "@pressmake/core";
import type { RevisionRecord } from "@pressmake/protocol";
import { revisionOrigin } from "./revision-origin.js";

it("only joins proven refinement edges, including after a branch with shared chat", () => {
  const projectId = "game";
  const records = [
    [2, 1, "studio-agent-aaaaaaaa", 1],
    [4, 2, "studio-agent-bbbbbbbb", 4],
    [5, 4, "studio-refine-r1-from-v4-cccccccc", 5],
    [6, 5, "studio-refine-r2-from-v4-dddddddd", 6],
    [7, 6, "studio-agent-eeeeeeee", 7],
    [8, 7, "studio-refine-r3-from-v4-ffffffff", 8],
    [9, 8, "studio-refine-r4-aaaaaaaa", 9],
  ] as const;
  const revisions = records.map(([revision, parentRevision, commandId]) => ({
    revision, parentRevision, projectId, commandId, artifactDigestHex: String(revision).repeat(64),
    evidenceId: String(revision),
  } as RevisionRecord));
  const attempts = revisions.map((r, i) => ({
    projectId, commandId: r.commandId, attemptId: "attempt-" + r.revision, kind: "edit", status: "committed",
    committedRevision: r.revision, baseRevision: r.parentRevision, candidateDigestHex: r.artifactDigestHex,
    baseCasVersion: Number(records[i]![3]),
  }));
  let winner = "B";
  const ledger = {
    getAttemptByCommandId: (id: string) => attempts.find(a => a.commandId === id),
    getRevision: (_project: string, revision: number) => revisions.find(r => r.revision === revision),
    getVisibleChat: () => [{ id: "shared" }],
    getEvidence(id: string) {
      const rev = revisions.find(r => r.evidenceId === id)!;
      return { artifactDigestHex: rev.artifactDigestHex, visualCriticVerdict: {
        decision: "visual_passed", blindIsolationVerified: true, artifactDigestHex: rev.artifactDigestHex,
        pairwise: { candidateAId: "rev-" + rev.parentRevision, candidateBId: "round-" + rev.commandId.split("-")[2]!.slice(1),
          winner, scoreDelta: 4 },
      } };
    },
  } as unknown as LocalLedger;
  const origins = () => revisions.map(r => revisionOrigin(ledger, r)?.turnStartRevision);
  expect(origins()).toEqual([2, 4, 4, 4, 7, undefined, undefined]);
  expect(revisionOrigin(ledger, revisions[6]!)).toEqual({ attemptId: "attempt-9", kind: "edit",
    chatHeadId: "shared", baseCasVersion: 9, refinementRound: 4 });
  winner = "tie";
  expect(origins()[3]).toBeUndefined();
  winner = "B";
  attempts[2]!.baseCasVersion++;
  expect(origins()[3]).toBeUndefined();
  attempts[2]!.baseCasVersion--;
  attempts[1]!.projectId = "other";
  expect(origins()[3]).toBeUndefined();
});
