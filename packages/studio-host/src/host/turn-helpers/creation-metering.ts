import { ReviewFailureSchema, type ReviewFailure, type StageExecutionReceipt, type VisualCriticVerdict } from "@pressmake/protocol";
import type { VisualCriticModelAdapter } from "../../verification/visual-critic.js";

export interface VisualCriticUsageRecord {
  readonly providerId: string;
  readonly modelId: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cachedInputTokens?: number;
  readonly costUsd: number;
  readonly succeeded: boolean;
  readonly recordedAtIso: string;
}

export interface MeteredVisualCriticAdapter extends VisualCriticModelAdapter {
  drainReviewUsage?: () => VisualCriticUsageRecord[];
}

export function parseReviewFailureNote(note: string | undefined): ReviewFailure | undefined {
  if (!note || !note.startsWith("critic_unavailable ")) return undefined;
  try {
    const parsed = ReviewFailureSchema.safeParse(JSON.parse(note.slice("critic_unavailable ".length)));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function measuredModel(id: string | undefined) {
  const model = id?.trim();
  return model && !/^(pending|unknown|unavailable|unconfigured|unassigned|default)$/i.test(model) ? model : undefined;
}

/** The adapter is lazy. Only a fresh response can identify its current model.
 * Rechecking an old verdict has no new model duration or charge. */
export function criticReceipt(
  current: StageExecutionReceipt,
  previous: StageExecutionReceipt | undefined,
  reused: Pick<VisualCriticVerdict, "artifactDigestHex" | "reviewerModelId" | "reviewedAtIso"> | undefined,
): StageExecutionReceipt {
  const model = measuredModel(reused ? reused.reviewerModelId : current.actualModelId);
  if (reused && previous?.stage === "visual-critic" && previous.status === "completed" &&
      previous.artifactDigestHex === reused.artifactDigestHex && current.artifactDigestHex === reused.artifactDigestHex &&
      (!model || !previous.actualModelId || previous.actualModelId === model)) {
    const actual = measuredModel(previous.actualModelId) ?? model;
    if (actual || previous.wallTimeMs > 0) {
      return { ...previous, status: current.status, outcome: current.outcome, actualModelId: actual,
        ...(current.unmetNote ? { unmetNote: current.unmetNote } : {}) };
    }
  }
  const wallTimeMs = reused ? 0 : current.wallTimeMs;
  return {
    ...current,
    ...(reused ? { updatedAtIso: reused.reviewedAtIso, actualProviderId: undefined } : {}),
    assignedModelId: reused ? "unassigned" : measuredModel(current.assignedModelId) ?? "unassigned",
    actualModelId: model, wallTimeMs,
    status: current.status === "completed" && !model && !wallTimeMs ? "skipped_unmet" : current.status,
  };
}

/** Only the specific provisional author whose output was sealed can be
 * confirmed. Preserve all provider measurements and earlier repair attempts. */
export function confirmAuthorRun(
  runs: StageExecutionReceipt[], author: StageExecutionReceipt, artifactDigestHex: string,
): StageExecutionReceipt[] {
  const last = runs.at(-1);
  if (!last || last.status !== "pending" || author.status !== "pending" ||
      !last.attemptId || last.attemptId !== author.attemptId || !last.runId || last.runId !== author.runId ||
      last.stage !== author.stage || last.repairIndex !== author.repairIndex ||
      (last.stage !== "bootstrap-playable" && last.stage !== "targeted-refinement") ||
      last.refinementDispatch || last.outcome || (last.artifactDigestHex && last.artifactDigestHex !== artifactDigestHex) ||
      !measuredModel(last.actualModelId)) return runs;
  const { unmetNote: _waiting, ...run } = last;
  // The digest is a guard, not a new revision binding. In particular a private
  // draft must not expand the set accepted by progressMatchesRevisionArtifact.
  return [...runs.slice(0, -1), { ...run, status: "completed" }];
}
