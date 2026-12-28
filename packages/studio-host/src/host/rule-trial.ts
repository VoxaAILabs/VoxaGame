import type { OpenProjectSession } from "./types.js";

/** An attempt id is a lookup key, never permission to load an arbitrary source. */
export function currentRuleTrial(ctx: OpenProjectSession, attemptId: string, base: {
  revision: number; casVersion: number; sourceRev: string;
}) {
  const { ledger, project: { projectId } } = ctx;
  const sync = ledger.getProjectSyncState(projectId);
  if (!base.revision || !sync || sync.activeAttemptId || sync.pendingSyncSourceRev ||
      sync.previewRev !== base.revision || sync.casVersion !== base.casVersion) return;
  const candidate = ledger.getFailedCandidate(projectId, attemptId);
  if (candidate?.errorCode !== "LOCKED_RULE_VIOLATION" ||
      candidate.baseRevision !== base.revision || candidate.baseCasVersion !== base.casVersion ||
      candidate.baseSourceRev !== base.sourceRev || candidate.candidateSourceRev === base.sourceRev ||
      ledger.hasNewerAuthor(projectId, attemptId)) return;
  const latest = ledger.listAttempts(projectId, 1)[0];
  if (latest?.attemptId !== attemptId || latest.kind !== "edit" || latest.status !== "failed") return;
  return { attemptId, sourceRev: candidate.candidateSourceRev };
}
