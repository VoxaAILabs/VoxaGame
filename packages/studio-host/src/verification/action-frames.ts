import { MAX_VISUAL_REVIEW_BYTES, MAX_VISUAL_REVIEW_FRAMES } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { CheckedExperience } from "../host/turn-helpers/experience-review.js";

// Structural extension to keep older host executors usable. Only readExperience
// constructs these in production, after verifying media, source, input and intent.
export interface CheckedAction {
  id: string;
  action: string;
  viewportId: string;
  width?: number;
  height?: number;
  mode?: string;
  basis: string;
  status: string;
  planDigestHex: string;
  frames: readonly {
    role: string;
    atMs: number;
    uncertaintyMs: number;
    bytes: Buffer;
    crop?: { bytes: Buffer; x?: number; y?: number; width?: number; height?: number };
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
  if (!runs.some(run => run.status === "observed" && run.basis === "declared")) return numberedReplayFrames<Sample>(originals, checked.frames);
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

/** One matched sample per action first. Compare only complete observations
 * of the same input plan and viewport with overlapping phase brackets. */
export function matchedActionFrames(a: CheckedExperience, b: CheckedExperience,
  quotes: readonly string[], limit: number) {
  const pairs: { quote: string; role: string; viewport: string; a: Buffer; b: Buffer }[] = [];
  const seenA = new Set<string>(), seenB = new Set<string>();
  let remaining = MAX_VISUAL_REVIEW_BYTES;
  const paired = new Map<string, string>();
  for (const pass of [0, 1, 2]) {
    for (const quote of new Set(quotes)) {
      if (pairs.length >= limit) return pairs;
      for (const left of actionRuns(a)) {
        if (left.action !== quote || (pass > 0 && paired.get(quote) !== left.planDigestHex)) continue;
        const right = actionRuns(b).filter(r => r.action === quote && r.mode === left.mode &&
          r.viewportId === left.viewportId && r.planDigestHex === left.planDigestHex);
        if (right.length !== 1) continue;
        const first = observedSequence(left), second = observedSequence(right[0]!);
        const role = left.mode === "discrete" ? ["after", "before"][pass] : ["peak", "after", "before"][pass];
        const x = first?.find(f => f.role === role), y = second?.find(f => f.role === role);
        if (!x || !y || !role || Math.abs(x.atMs - y.atMs) > x.uncertaintyMs + y.uncertaintyMs ||
            x.bytes.byteLength + y.bytes.byteLength > remaining) continue;
        const ha = sha256Hex(x.bytes), hb = sha256Hex(y.bytes);
        if (seenA.has(ha) || seenB.has(hb)) continue;
        paired.set(quote, left.planDigestHex);
        pairs.push({ quote, role, viewport: left.viewportId, a: x.bytes, b: y.bytes });
        seenA.add(ha);
        seenB.add(hb);
        remaining -= x.bytes.byteLength + y.bytes.byteLength;
        break;
      }
    }
  }
  return pairs;
}
