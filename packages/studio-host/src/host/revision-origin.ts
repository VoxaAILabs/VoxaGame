import type { LocalLedger } from "@pressmake/core";
import type { RevisionRecord } from "@pressmake/protocol";
import type { RevisionDiffSummary } from "./types.js";

type Ledger = Pick<LocalLedger, "getAttemptByCommandId" | "getRevision" | "getEvidence" | "getVisibleChat">;

function committedAttempt(ledger: Ledger, revision: RevisionRecord) {
  const attempt = ledger.getAttemptByCommandId(revision.commandId);
  return attempt?.projectId === revision.projectId && attempt.commandId === revision.commandId &&
    attempt.status === "committed" && attempt.committedRevision === revision.revision &&
    attempt.baseRevision === (revision.parentRevision ?? 0) && attempt.candidateDigestHex === revision.artifactDigestHex
    ? attempt : undefined;
}

// A refinement gets a fresh writer. Carry the original turn through its immutable
// command and prove every intervening edge, including the absence of a rollback.
export function revisionTurnStart(ledger: Ledger, revision: RevisionRecord): number | undefined {
  const { projectId } = revision;
  let current = revision;
  let expectedRoot: number | undefined;
  let expectedCas: number | undefined;
  for (;;) {
    const attempt = committedAttempt(ledger, current);
    if (!attempt || (expectedCas !== undefined && attempt.baseCasVersion !== expectedCas)) return;
    if (/^studio-agent-[0-9a-f]{8}$/.test(current.commandId) && (attempt.kind === "create" || attempt.kind === "edit")) {
      return expectedRoot === undefined || expectedRoot === current.revision ? current.revision : undefined;
    }
    const link = /^studio-refine-r(\d+)-from-v([1-9]\d*)-[0-9a-f]{8}$/.exec(current.commandId);
    const parent = current.parentRevision;
    if (!link || attempt.kind !== "edit" || !parent || parent >= current.revision) return;
    expectedRoot ??= Number(link[2]);
    if (expectedRoot !== Number(link[2]) || expectedRoot > parent) return;
    const proof = ledger.getEvidence(current.evidenceId);
    const verdict = proof?.visualCriticVerdict;
    const pair = verdict?.pairwise;
    if (proof?.artifactDigestHex !== current.artifactDigestHex || verdict?.artifactDigestHex !== current.artifactDigestHex ||
        verdict.decision !== "visual_passed" || !verdict.blindIsolationVerified ||
        pair?.candidateAId !== "rev-" + parent || pair.winner !== "B" || pair.scoreDelta <= 0 ||
        (pair.candidateBId !== "working-head" && pair.candidateBId !== "round-" + link[1])) return;
    const previous = ledger.getRevision(projectId, parent);
    if (!previous || previous.projectId !== projectId || previous.revision !== parent) return;
    expectedCas = attempt.baseCasVersion - 1;
    current = previous;
  }
}

export function revisionOrigin(ledger: Ledger, revision: RevisionRecord): RevisionDiffSummary["origin"] {
  const attempt = committedAttempt(ledger, revision);
  if (!attempt) return;
  const turnStartRevision = revisionTurnStart(ledger, revision);
  const chatHeadId = ledger.getVisibleChat(revision.projectId, revision.revision)?.at(-1)?.id;
  const round = /^studio-refine-r(\d+)-/.exec(revision.commandId);
  return {
    attemptId: attempt.attemptId, kind: attempt.kind, baseCasVersion: attempt.baseCasVersion,
    ...(turnStartRevision !== undefined ? { turnStartRevision } : {}),
    ...(round ? { refinementRound: Number(round[1]) } : {}),
    ...(chatHeadId ? { chatHeadId } : {}),
  };
}
