import { MAX_VISUAL_REVIEW_BYTES, MAX_VISUAL_REVIEW_FRAMES } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { CheckedExperience } from "../host/turn-helpers/experience-review.js";

// Structural extension to keep older host executors usable. Only readExperience
// constructs these in production, after verifying media, source, input and intent.
export interface CheckedAction {
  id: string;
  action: string;
  viewportId: string;
  mode?: string;
  basis: string;
  status: string;
  planDigestHex: string;
  frames: readonly {
    role: string;
    atMs: number;
    uncertaintyMs: number;
    bytes: Buffer;
    crop?: { bytes: Buffer };
    partStudy?: unknown;
  }[];
}
export function actionRuns(checked: CheckedExperience): readonly CheckedAction[] {
  return (checked as { actions?: readonly CheckedAction[] }).actions ?? [];
}

type Original = { byteLength: number; bytes?: Buffer };
export function numberedReplayFrames<T extends { bytes: Buffer }>(
  originals: readonly Original[], samples: readonly T[],
) {
  let remaining = MAX_VISUAL_REVIEW_BYTES - originals.reduce((total, f) => total + f.byteLength, 0);
  const selected: { sample: T; slotLabel: string }[] = [];
  for (const sample of samples) {
    if (originals.length + selected.length >= MAX_VISUAL_REVIEW_FRAMES) break;
    if (sample.bytes.byteLength > remaining) continue;
    remaining -= sample.bytes.byteLength;
    selected.push({ sample, slotLabel: "Frame " + (originals.length + selected.length + 1) });
  }
  return selected;
}

type Sample = CheckedExperience["frames"][number] & { actionId?: string; crop?: true };
export const actionRoles = (action: CheckedAction) =>
  action.mode === "discrete" ? ["before", "after"] : ["before", "peak", "after"];

export function observedSequence(action: CheckedAction) {
  if (action.basis !== "declared" || action.status !== "observed") return;
  const sequence = actionRoles(action).flatMap(role => action.frames.filter(f => f.role === role));
  if (sequence.length !== actionRoles(action).length ||
      sequence.some((f, i) => f.role !== actionRoles(action)[i] || (i && f.atMs <= sequence[i - 1]!.atMs)) ||
      new Set(sequence.map(f => sha256Hex(f.bytes))).size !== sequence.length) return;
  return sequence;
}

/** Atomic admission of complete runs. Visit different interactions before extra
 * devices or local detail. Never allocate a label for dropped or repeated bytes. */
export function numberedActionFrames(originals: readonly Original[], checked: CheckedExperience) {
  const runs = actionRuns(checked);
  if (!runs.length) return numberedReplayFrames<Sample>(originals, checked.frames);
  const samples: Sample[] = [];
  const seen = new Set(originals.flatMap(o => o.bytes ? [sha256Hex(o.bytes)] : []));
  let remaining = MAX_VISUAL_REVIEW_BYTES - originals.reduce((n, o) => n + o.byteLength, 0);
  const admit = (group: Sample[]) => {
    group = group.filter(f => !seen.has(sha256Hex(f.bytes)));
    if (originals.length + samples.length + group.length > MAX_VISUAL_REVIEW_FRAMES) return false;
    const bytes = group.reduce((sum, f) => sum + f.bytes.byteLength, 0);
    if (bytes > remaining) return false;
    const digests = group.map(f => sha256Hex(f.bytes));
    digests.forEach(d => seen.add(d));
    remaining -= bytes;
    samples.push(...group);
    return true;
  };
  const details: Sample[] = [];
  const represented = new Set<string>();
  const included = new Set<CheckedAction>();
  for (const first of [true, false]) {
    for (const run of runs) {
      if (included.has(run) || (first && represented.has(run.action))) continue;
      const sequence = observedSequence(run);
      if (!sequence) continue;
      const group = sequence.map(({ role, atMs, uncertaintyMs, bytes }) =>
        ({ actionId: run.id, viewport: run.viewportId, role, atMs, uncertaintyMs, bytes }));
      if (!admit(group)) continue;
      included.add(run);
      represented.add(run.action);
      const index = run.mode === "discrete" ? 1 : sequence.findIndex(f => f.role === "peak");
      const crop = sequence[index]?.crop;
      if (crop?.bytes) details.push({ ...group[index]!, crop: true, bytes: crop.bytes });
    }
    if (first) for (const detail of details) admit([detail]);
  }
  for (const role of ["during", "after", "before", "repeat"]) {
    for (const sample of checked.frames) if (sample.role === role) admit([sample]);
  }
  return numberedReplayFrames(originals, samples);
}
