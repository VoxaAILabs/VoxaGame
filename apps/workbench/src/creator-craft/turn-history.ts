import type { ChatHistoryItem, LiveStageProgressSnapshot, RevisionRecord } from "@pressmake/protocol";
import { tr } from "../i18n/runtime-locale.js";
import { formatCompactTokens, type StreamNote, type TurnTimelineStep } from "../state.js";
import type { StudioProjectSnapshot } from "../types.js";
import { formatStreamDuration } from "./stream-chrome.js";

/** Match tool receipts. Phase, build and test rows belong to the expandable trace. */
export function toolStepCount(steps: readonly TurnTimelineStep[], reported = 0): number {
  const tools = steps.filter(step => step.kind === "tool" && !step.id.startsWith("audio-notice:"));
  return Math.max(reported, tools.length);
}

export function traceMetrics(seconds: number, live: boolean, steps: number, tokens?: number): string {
  return [
    (live || seconds > 0) && formatStreamDuration(seconds, live),
    steps > 0 && tr(steps + " 步", steps + (steps === 1 ? " step" : " steps")),
    tokens && tokens > 0 && formatCompactTokens(tokens) + " tokens",
  ].filter(Boolean).join(" · ");
}

// Optional on older hosts. These fields are consumed only after protocol validation.
export type ProgressReading = LiveStageProgressSnapshot & {
  totalTokens?: number | undefined;
  inputTokens?: number | undefined;
  outputTokens?: number | undefined;
  stepCount?: number | undefined;
  evidenceId?: string | undefined;
  artifactDigestHex?: string | undefined;
  casVersion?: number | undefined;
  visualDeliveryStatus?: string | undefined;
  gameTitle?: string | undefined;
};

export function receiptTokens(progress: ProgressReading): number {
  return progress.totalTokens || (progress.inputTokens ?? 0) + (progress.outputTokens ?? 0) ||
    progress.stageReceipts.reduce((sum, stage) => sum + (stage.inputTokens ?? 0) + (stage.outputTokens ?? 0), 0);
}

export function progressMatchesRevisionArtifact(
  progress: Pick<ProgressReading, "stageReceipts">,
  artifactDigestHex: string | undefined,
): boolean {
  const digests = new Set<string>();
  for (const stage of progress.stageReceipts) {
    const normalized = stage.artifactDigestHex?.trim().toLowerCase();
    if (normalized) digests.add(normalized);
  }
  if (digests.size === 0) return true;
  const target = artifactDigestHex?.trim().toLowerCase();
  return Boolean(target && digests.has(target));
}

export function progressMatchesProject(progress: ProgressReading, project: StudioProjectSnapshot): boolean {
  if (progress.casVersion !== undefined && progress.casVersion < project.pointers.casVersion) return false;
  if (!progress.bestRevision || (progress.hasOwner && !progress.terminal)) return true;
  const revision = project.revisions.find(item => item.revision === progress.bestRevision);
  // A publication push can precede the snapshot refresh that introduces its revision.
  if (revision && (revision.artifactSourceRev || (progress.terminal && revision.revision !== project.pointers.previewRev))) {
    return false;
  }
  if (revision && progress.artifactDigestHex && revision.artifactDigestHex !== progress.artifactDigestHex) return false;
  const digest = revision?.artifactDigestHex ?? progress.artifactDigestHex;
  return !digest || progressMatchesRevisionArtifact(progress, digest);
}

// A repeated prompt or summary cannot establish ownership of a revision.
// Inherited leaves are ambiguous too. Keep those results as standalone versions.
export function pairReplies(revisions: readonly RevisionRecord[], history: readonly ChatHistoryItem[]) {
  const results = new Map<string, RevisionRecord>();
  const leaves = new Map<string, RevisionRecord | null>();
  for (const rev of revisions) {
    const id = rev.piActiveLeafId;
    if (id) leaves.set(id, leaves.has(id) ? null : rev);
  }
  for (const item of history) {
    const rev = leaves.get(item.id);
    if (rev && item.role === "assistant") results.set(item.id, rev);
  }
  return results;
}

type Trace = Pick<StreamNote, "timeline" | "timelineDurationSec" | "timelineStepCount" | "timelineTokens">;
type Entry = { key: string; duration: number; count: number; tokens: number; steps: TurnTimelineStep[] };
const LEGACY_STORAGE = "pressmake.turnMetrics.v1";
const STORAGE = "pressmake.turnMetrics.v2";
const keyOf = (rev: RevisionRecord) => JSON.stringify([rev.projectId, rev.revision, rev.commandId, rev.artifactDigestHex]);

// The host owns chat text. Keep only bounded, scrubbed step labels and timings
// locally, never tool arguments, output, prompts or attachments.
export function createTurnHistory() {
  let entries: Entry[] = [];
  try {
    // Drop legacy v1 cache that could contain creation-job telemetry copied onto later edits.
    window.localStorage.removeItem(LEGACY_STORAGE);
    const stored = JSON.parse(window.localStorage.getItem(STORAGE) ?? "[]");
    if (Array.isArray(stored)) entries = stored.filter(row => row && typeof row.key === "string" &&
      [row.duration, row.count, row.tokens].every(n => Number.isSafeInteger(n) && n >= 0) &&
      Array.isArray(row.steps) && row.steps.every((s: TurnTimelineStep) =>
        s && typeof s.label === "string" && (s.status === "done" || s.status === "error")));
  } catch { /* Storage is optional in restricted renderers. */ }
  return {
    save(rev: RevisionRecord, note: Trace, clean: (label: string) => string) {
      if (!note.timeline?.length && !note.timelineStepCount) return;
      const key = keyOf(rev);
      const entry: Entry = {
        key, duration: note.timelineDurationSec ?? 0, count: note.timelineStepCount ?? note.timeline?.length ?? 0,
        tokens: note.timelineTokens ?? 0,
        steps: (note.timeline ?? []).slice(-512).map(({ kind, label, status, durationMs }, index) => ({
          id: String(index), kind, label: clean(label).slice(0, 160), status, startedAtMs: 0,
          ...(durationMs !== undefined ? { durationMs } : {}),
        })),
      };
      entries = [entry, ...entries.filter(item => item.key !== key)].slice(0, 80);
      let chars = 0;
      entries = entries.filter(item => (chars += JSON.stringify(item).length) <= 750_000);
      try {
        window.localStorage.removeItem(LEGACY_STORAGE);
        window.localStorage.setItem(STORAGE, JSON.stringify(entries));
      } catch { /* Keep this session usable. */ }
    },
    read(rev: RevisionRecord): Trace {
      const entry = entries.find(item => item.key === keyOf(rev));
      return entry ? {
        timeline: entry.steps,
        ...(entry.count > 0 ? { timelineStepCount: entry.count } : {}),
        ...(entry.duration > 0 ? { timelineDurationSec: entry.duration } : {}),
        ...(entry.tokens > 0 ? { timelineTokens: entry.tokens } : {}),
      } : {};
    },
  };
}
