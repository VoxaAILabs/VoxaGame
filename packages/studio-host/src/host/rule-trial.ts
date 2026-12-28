import { LockedRuleViolationError, readDesignConstraintsFromSourceRev, verifyDesignConstraintsPreserved } from "@pressmake/core";
import type { ChatHistoryItem } from "@pressmake/protocol";
import type { OpenProjectSession } from "./types.js";

/** An attempt id is a lookup key, never permission to load an arbitrary source. */
export function currentRuleTrial(ctx: OpenProjectSession, attemptId: string, base: {
  revision: number; casVersion: number; sourceRev: string;
}, items?: readonly ChatHistoryItem[]) {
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
  // A new conversation keeps the same revision and CAS. Fence pending mounts
  // and late approvals with the same reset boundary used for history recovery.
  if ((items ?? ledger.getVisibleChat(projectId))?.some(item =>
    item.role === "reset" && item.timestamp && item.timestamp >= latest.startedAt)) return;
  return { attemptId, sourceRev: candidate.candidateSourceRev };
}

/** Reconstruct the choice from the same two sealed sources after reopening,
 * including edits saved before trial previews existed. No chat text grants consent. */
export async function readRuleTrial(ctx: OpenProjectSession, items: readonly ChatHistoryItem[]) {
  const { ledger, store, project: { projectId } } = ctx;
  const attempt = ledger.listAttempts(projectId, 1)[0];
  if (attempt?.errorCode !== "LOCKED_RULE_VIOLATION" || !attempt.finishedAt) return;
  const { attemptId, baseRevision, baseCasVersion } = attempt;
  const baseSourceRev = ledger.getRevision(projectId, baseRevision)?.sourceRev;
  if (!baseSourceRev) return;
  const base = { revision: baseRevision, casVersion: baseCasVersion, sourceRev: baseSourceRev };
  const trial = currentRuleTrial(ctx, attemptId, base, items);
  if (!trial) return;
  const prompt = ledger.authorRecovery(projectId, attemptId, trial.sourceRev)?.originalRequest;
  if (!prompt || !ledger.isCurrentRuleRequest(projectId, attemptId, prompt)) return;
  await store.verifySealedSource(trial.sourceRev);
  const baseline = await readDesignConstraintsFromSourceRev(store, baseSourceRev);
  try {
    await verifyDesignConstraintsPreserved({
      store, sourceRev: trial.sourceRev, baseline,
      ruleEdit: { request: prompt, baseSourceRev, baseRevision, approving: false },
      allowCustomInstructionsChange: false, allowArtDirectionChange: false,
    });
  } catch (error) {
    if (!(error instanceof LockedRuleViolationError) || !error.canAuthorize || !error.violatedRuleIds.length ||
        currentRuleTrial(ctx, attemptId, base)?.sourceRev !== trial.sourceRev) return;
    return {
      prompt,
      candidate: { attemptId, baseRevision, baseCasVersion, baseSourceRev, candidateSourceRev: trial.sourceRev },
      ruleIds: [...error.violatedRuleIds],
      ...(error.gameplayRuleChange ? { change: error.gameplayRuleChange } : {}),
      durationSec: Math.floor((Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt)) / 1000),
    };
  }
}
