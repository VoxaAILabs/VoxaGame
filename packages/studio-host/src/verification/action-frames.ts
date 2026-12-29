import { isValidSha256Hex, MAX_VISUAL_REVIEW_BYTES, MAX_VISUAL_REVIEW_FRAMES, PartStudySchema, type PartObservation } from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { CheckedExperience } from "../host/turn-helpers/experience-review.js";
import { nativeActionPatch } from "./action-patch.js";

export type ActionOutcomeDiagnostic =
  | "confirmed" | "missing" | "preexisting" | "idle_matched"
  | "undeclared" | "invalid" | "unverified";
export type ActionTransitionDiagnostic =
  | "distinct" | "missing" | "indistinct" | "not_applicable" | "unverified";
export type ActionResultDiagnostic =
  | "distinct" | "identical" | "indistinct" | "unverified";
export type ActionContactVisibilityDiagnostic = "unverified" | "not_applicable";

export interface ActionSelectionDiagnostic {
  readonly candidateCount: number;
  readonly anchorMs?: number | undefined;
  readonly selectedAtMs?: number | undefined;
  readonly anchorDistanceMs?: number | undefined;
  readonly selectedExposureScore?: number | undefined;
  readonly anchorExposureScore?: number | undefined;
  readonly risingParts?: number | undefined;
  readonly unclippedRisingParts?: number | undefined;
  readonly clippedRisingParts?: number | undefined;
  readonly promotedForExposure?: boolean | undefined;
}

export interface ActionDiagnostics {
  readonly outcome: ActionOutcomeDiagnostic;
  readonly transition: ActionTransitionDiagnostic;
  readonly result: ActionResultDiagnostic;
  readonly contactVisibility: ActionContactVisibilityDiagnostic;
  readonly failureCode?: string | undefined;
  readonly transitionMetrics?: Readonly<Record<string, unknown>> | undefined;
  readonly resultMetrics?: Readonly<Record<string, unknown>> | undefined;
  readonly selection?: ActionSelectionDiagnostic | undefined;
}

// Structural extension to keep older host executors usable. Only readExperience
// constructs these in production, after verifying media, source, input and intent.
export interface CheckedAction {
  id: string;
  action: string;
  viewportId: string;
  width?: number | undefined;
  height?: number | undefined;
  mode?: string | undefined;
  basis: string;
  status: string;
  idleCompared?: boolean | undefined;
  planDigestHex: string;
  diagnostics?: ActionDiagnostics | undefined;
  frames: readonly {
    role: string;
    phase?: string | undefined;
    sha256Hex?: string | undefined;
    atMs: number;
    uncertaintyMs: number;
    bytes: Buffer;
    changedFraction?: number | undefined;
    crop?: {
      bytes: Buffer; sha256Hex?: string | undefined;
      x?: number | undefined; y?: number | undefined; width?: number | undefined; height?: number | undefined;
    } | undefined;
    partStudy?: unknown;
  }[];
}
export function actionRuns(checked: CheckedExperience): readonly CheckedAction[] {
  const actions: readonly CheckedAction[] | undefined = checked.actions;
  return actions ?? [];
}

export interface ActionExposureSummary {
  readonly inspectMeetingParts: boolean;
  readonly hasDepthTelemetry: boolean;
  readonly meetingParts: number;
  readonly unclippedMeetingParts: number;
  readonly clippedMeetingParts: number;
  readonly risingParts: number;
  readonly unclippedRisingParts: number;
  readonly clippedRisingParts: number;
  readonly selectedExposureScore: number;
  readonly promotedForExposure: boolean;
  readonly framing: "in_frame" | "edge_clipped" | "unknown" | "not_applicable";
}

function isPartClipped(part: PartObservation) {
  return part.cues.includes("edge-clipped") || part.cues.includes("near-clipped") ||
    part.bounds[0] <= 0.001 || part.bounds[1] <= 0.001 || part.bounds[2] >= 0.999 || part.bounds[3] >= 0.999;
}

function meetingPartsOf(study: unknown) {
  const parsed = study ? PartStudySchema.safeParse(study).data : undefined;
  if (!parsed) return undefined;
  return {
    all: parsed.parts,
    meeting: parsed.parts.filter(p =>
      p.cues.includes("camera-linked") && p.cues.includes("depth-switch") && !p.cues.includes("layered")),
  };
}

/** Pure geometric and diagnostic exposure summary. Never grades art style or
 * treats unknown telemetry (e.g. 2D sprites or legacy records) as a defect. */
export function actionExposureSummary(action: CheckedAction): ActionExposureSummary {
  if (action.mode === "discrete") {
    return {
      inspectMeetingParts: false, hasDepthTelemetry: false, meetingParts: 0, unclippedMeetingParts: 0, clippedMeetingParts: 0,
      risingParts: 0, unclippedRisingParts: 0, clippedRisingParts: 0,
      selectedExposureScore: 0, promotedForExposure: false, framing: "not_applicable",
    };
  }
  const before = action.frames.find(f => f.role === "before");
  const peak = action.frames.find(f => f.role === "peak");
  const beforeStudy = meetingPartsOf(before?.partStudy);
  const peakStudy = meetingPartsOf(peak?.partStudy);
  const meeting = peakStudy?.meeting ?? [];
  const meetingParts = meeting.length;
  const unclippedMeetingParts = meeting.filter(p => !isPartClipped(p)).length;
  const clippedMeetingParts = meetingParts - unclippedMeetingParts;
  const beforeKeys = new Set((beforeStudy?.all ?? []).filter(p => !p.cues.includes("patch")).map(p => p.key));
  const novelMeeting = beforeStudy
    ? meeting.filter(p => !p.cues.includes("patch") && !beforeKeys.has(p.key))
    : [];
  const novelUnclipped = novelMeeting.filter(p => !isPartClipped(p)).length;
  const novelClipped = novelMeeting.length - novelUnclipped;
  const sel = action.diagnostics?.selection;
  const hasSelectionExposure = sel !== undefined && (
    sel.risingParts !== undefined ||
    sel.unclippedRisingParts !== undefined ||
    sel.clippedRisingParts !== undefined ||
    sel.selectedExposureScore !== undefined
  );
  const hasDepthTelemetry = Boolean(peakStudy || hasSelectionExposure);
  const hasSelRising = sel?.risingParts !== undefined;
  const risingParts = hasSelRising ? sel.risingParts! : novelMeeting.length;
  const unclippedRisingParts = hasSelRising ? (sel.unclippedRisingParts ?? 0) : novelUnclipped;
  const clippedRisingParts = hasSelRising ? (sel.clippedRisingParts ?? 0) : novelClipped;
  const selectedExposureScore = sel?.selectedExposureScore ?? 0;
  const promotedForExposure = Boolean(sel?.promotedForExposure);
  const inspectMeetingParts = meetingParts >= 2;

  let framing: ActionExposureSummary["framing"] = "unknown";
  if (risingParts > 0) {
    framing = unclippedRisingParts >= clippedRisingParts && unclippedRisingParts > 0 ? "in_frame" : "edge_clipped";
  } else if (inspectMeetingParts) {
    framing = unclippedMeetingParts >= clippedMeetingParts && unclippedMeetingParts >= 2 ? "in_frame" : "edge_clipped";
  }
  return {
    inspectMeetingParts, hasDepthTelemetry, meetingParts, unclippedMeetingParts, clippedMeetingParts,
    risingParts, unclippedRisingParts, clippedRisingParts,
    selectedExposureScore, promotedForExposure, framing,
  };
}

function exposureTier(summary: ActionExposureSummary) {
  if (summary.framing === "in_frame") return 3;
  if (summary.framing === "edge_clipped") return 2;
  if (summary.framing === "unknown" && summary.hasDepthTelemetry) return 0;
  return 1;
}

function unclippedRatio(summary: ActionExposureSummary) {
  if (summary.risingParts > 0) return summary.unclippedRisingParts / summary.risingParts;
  if (summary.meetingParts > 0) return summary.unclippedMeetingParts / summary.meetingParts;
  return 0;
}

function resultDistinctRank(run: CheckedAction) {
  if (run.diagnostics?.result === "distinct") return 2;
  if (run.diagnostics?.result === "indistinct") return 0;
  return 1;
}

/** Rank observed runs of the same action so an in-frame contact view outranks
 * an edge-clipped or off-screen capture while preserving sealed order on ties. */
export function rankObservedRunsForAction(runs: readonly CheckedAction[]): CheckedAction[] {
  return runs.map((run, index) => ({ run, index, summary: actionExposureSummary(run) }))
    .sort((a, b) => {
      const tierDiff = exposureTier(b.summary) - exposureTier(a.summary);
      if (tierDiff !== 0) return tierDiff;
      if (a.summary.framing === "edge_clipped" && b.summary.framing === "edge_clipped") {
        const ratioDiff = unclippedRatio(b.summary) - unclippedRatio(a.summary);
        if (Math.abs(ratioDiff) > 1e-6) return ratioDiff;
        const unclippedDiff = (b.summary.unclippedRisingParts || b.summary.unclippedMeetingParts) -
          (a.summary.unclippedRisingParts || a.summary.unclippedMeetingParts);
        if (unclippedDiff !== 0) return unclippedDiff;
        const scoreDiff = b.summary.selectedExposureScore - a.summary.selectedExposureScore;
        if (Math.abs(scoreDiff) > 1e-6) return scoreDiff;
      } else if (a.summary.framing === "in_frame" && b.summary.framing === "in_frame") {
        if (a.summary.promotedForExposure !== b.summary.promotedForExposure) {
          return Number(b.summary.promotedForExposure) - Number(a.summary.promotedForExposure);
        }
        // Within the same in-frame tier, prefer runs whose end-state result was also visually distinct
        // over reversible/indistinct-result peers so primary packets lead with complete visual evidence.
        const resultDiff = resultDistinctRank(b.run) - resultDistinctRank(a.run);
        if (resultDiff !== 0) return resultDiff;
        const aUnclipped = a.summary.risingParts > 0 ? a.summary.unclippedRisingParts : a.summary.unclippedMeetingParts;
        const bUnclipped = b.summary.risingParts > 0 ? b.summary.unclippedRisingParts : b.summary.unclippedMeetingParts;
        const aClean = a.summary.risingParts > 0 ? a.summary.clippedRisingParts === 0 : a.summary.clippedMeetingParts === 0;
        const bClean = b.summary.risingParts > 0 ? b.summary.clippedRisingParts === 0 : b.summary.clippedMeetingParts === 0;
        // Prefer an unclipped run over a partially clipped in-frame peer only when it does not lose unclipped coverage.
        if (aClean !== bClean) {
          if (bClean && bUnclipped >= aUnclipped) return 1;
          if (aClean && aUnclipped >= bUnclipped) return -1;
        }
        if (a.run.diagnostics?.selection?.selectedExposureScore !== undefined &&
            b.run.diagnostics?.selection?.selectedExposureScore !== undefined) {
          const scoreDiff = b.summary.selectedExposureScore - a.summary.selectedExposureScore;
          if (Math.abs(scoreDiff) > 1e-6 && ((scoreDiff > 0 && bUnclipped >= aUnclipped) || (scoreDiff < 0 && aUnclipped >= bUnclipped))) {
            return scoreDiff;
          }
        }
      }
      return a.index - b.index;
    })
    .map(entry => entry.run);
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

type Sample = CheckedExperience["frames"][number] & {
  actionId?: string;
  crop?: true;
  restrictedClue?: true;
};
export const actionRoles = (action: CheckedAction) =>
  action.mode === "discrete" ? ["before", "after"] : ["before", "peak", "after"];

function orderedFrames(frames: CheckedAction["frames"]) {
  return frames.every((frame, i) => {
    const previous = frames[i - 1];
    return Buffer.isBuffer(frame.bytes) && frame.bytes.length > 0 &&
      Number.isFinite(frame.atMs) && Number.isFinite(frame.uncertaintyMs) && frame.uncertaintyMs >= 0 &&
      (!previous || (frame.atMs > previous.atMs &&
        frame.atMs - frame.uncertaintyMs >= previous.atMs + previous.uncertaintyMs - 0.001));
  });
}

export function observedSequence(action: CheckedAction) {
  if (action.basis !== "declared" || action.status !== "observed" || action.idleCompared === false) return;
  const diag = action.diagnostics;
  if (diag) {
    if (action.idleCompared !== true || (diag.failureCode && diag.failureCode !== "none")) return;
    if (diag.outcome !== "confirmed") return;
    if (action.mode === "discrete") {
      if (diag.transition !== "not_applicable" || diag.result !== "distinct") return;
    } else if (diag.transition !== "distinct" || (diag.result !== "distinct" && diag.result !== "indistinct")) return;
  }
  const roles = actionRoles(action);
  const sequence = [...action.frames];
  if (sequence.length !== roles.length ||
      sequence.some((f, i) => f.role !== roles[i]) || !orderedFrames(sequence) ||
      new Set(sequence.map(f => sha256Hex(f.bytes))).size !== sequence.length) return;
  return sequence;
}

/** Restricted before/after result clue for non-observed declared runs that
 * confirmed the gameplay outcome and a visually distinct end-state result
 * against idle. Never includes a peak frame or proves transition or contact. */
export function restrictedResultSequence(action: CheckedAction) {
  if (action.basis !== "declared" || action.status !== "insufficient") return;
  const diag = action.diagnostics;
  if (!diag || action.idleCompared !== true || diag.outcome !== "confirmed" || diag.result !== "distinct") return;
  const before = action.frames[0], after = action.frames.at(-1);
  if (!before || !after || before.role !== "before" || after.role !== "after" ||
      (action.frames.length !== 2 && (action.frames.length !== 3 || action.frames[1]?.role !== "peak")) ||
      !orderedFrames(action.frames)) return;
  if (after.changedFraction !== undefined && !(after.changedFraction > 0)) return;
  if (sha256Hex(before.bytes) === sha256Hex(after.bytes)) return;
  return [before, after] as const;
}

function distinctPeakPhase(a: CheckedAction, b: CheckedAction) {
  const peakA = a.frames.find(f => f.role === "peak");
  const peakB = b.frames.find(f => f.role === "peak");
  if (!peakA || !peakB) return false;
  return Math.abs(peakA.atMs - peakB.atMs) > peakA.uncertaintyMs + peakB.uncertaintyMs;
}

function complementsPrimary(primary: CheckedAction | undefined, candidate: CheckedAction) {
  if (!primary) return false;
  if (distinctPeakPhase(primary, candidate)) return true;
  if (primary.viewportId === candidate.viewportId && primary.planDigestHex !== candidate.planDigestHex) return true;
  const a = actionExposureSummary(primary), b = actionExposureSummary(candidate);
  return a.framing !== b.framing && (a.framing === "in_frame" || b.framing === "in_frame");
}

/** Atomic admission of complete runs. Visit different interactions before extra
 * devices or local detail, preferring clearer in-frame contact views within each
 * action and pairing complementary phases before redundant repeats. */
export function numberedActionFrames(originals: readonly Original[], checked: CheckedExperience) {
  const runs = actionRuns(checked);
  if (!runs.some(run => observedSequence(run) || restrictedResultSequence(run))) {
    return numberedReplayFrames<Sample>(originals, checked.frames);
  }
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
  const details: { sample: Sample; priority: number; index: number }[] = [];
  const represented = new Set<string>();
  const included = new Set<CheckedAction>();
  const primaryByAction = new Map<string, CheckedAction>();
  const actionOrder: string[] = [];
  const observedByAction = new Map<string, CheckedAction[]>();
  const restrictedByAction = new Map<string, CheckedAction[]>();

  for (const run of runs) {
    if (!actionOrder.includes(run.action)) actionOrder.push(run.action);
    if (observedSequence(run)) {
      const list = observedByAction.get(run.action) ?? [];
      list.push(run);
      observedByAction.set(run.action, list);
    } else if (restrictedResultSequence(run)) {
      const list = restrictedByAction.get(run.action) ?? [];
      list.push(run);
      restrictedByAction.set(run.action, list);
    }
  }

  // Pass 1: one best observed run per distinct action (prefer in-frame exposure).
  for (const action of actionOrder) {
    const candidates = rankObservedRunsForAction(observedByAction.get(action) ?? []);
    for (const run of candidates) {
      const sequence = observedSequence(run);
      if (!sequence) continue;
      const group: Sample[] = sequence.map(({ role, atMs, uncertaintyMs, bytes }) =>
        ({ actionId: run.id, viewport: run.viewportId, role, atMs, uncertaintyMs, bytes }));
      if (!admit(group)) continue;
      included.add(run);
      represented.add(run.action);
      primaryByAction.set(run.action, run);
      const index = run.mode === "discrete" ? 1 : sequence.findIndex(f => f.role === "peak");
      const crop = sequence[index]?.crop;
      if (crop?.bytes) {
        const summary = actionExposureSummary(run);
        const priority = summary.inspectMeetingParts || summary.framing === "in_frame" || summary.framing === "edge_clipped" ? 1 : 0;
        details.push({ sample: { ...group[index]!, crop: true, bytes: crop.bytes }, priority, index: details.length });
      }
      break;
    }
  }

  // Pass 2: restricted before/after result clues for actions not yet represented.
  for (const action of actionOrder) {
    if (represented.has(action)) continue;
    for (const run of restrictedByAction.get(action) ?? []) {
      const pair = restrictedResultSequence(run);
      if (!pair) continue;
      const group: Sample[] = pair.map(({ role, atMs, uncertaintyMs, bytes }) =>
        ({ actionId: run.id, viewport: run.viewportId, role, atMs, uncertaintyMs, bytes, restrictedClue: true }));
      if (!admit(group)) continue;
      included.add(run);
      represented.add(run.action);
      break;
    }
  }

  // Pass 3: native crops from Pass 1 (meeting/contact crops before generic ones).
  for (const { sample } of [...details].sort((a, b) => b.priority - a.priority || a.index - b.index)) {
    admit([sample]);
  }

  // Pass 4: complementary phases / contact-disparity views, then remaining observed runs.
  const remainingObserved = runs
    .map((run, index) => ({ run, index }))
    .filter(({ run }) => !included.has(run) && Boolean(observedSequence(run)))
    .sort((a, b) => {
      const compDiff = Number(complementsPrimary(primaryByAction.get(b.run.action), b.run)) -
        Number(complementsPrimary(primaryByAction.get(a.run.action), a.run));
      if (compDiff !== 0) return compDiff;
      const tierDiff = exposureTier(actionExposureSummary(b.run)) - exposureTier(actionExposureSummary(a.run));
      if (tierDiff !== 0) return tierDiff;
      return a.index - b.index;
    });
  for (const { run } of remainingObserved) {
    const sequence = observedSequence(run);
    if (!sequence) continue;
    const group: Sample[] = sequence.map(({ role, atMs, uncertaintyMs, bytes }) =>
      ({ actionId: run.id, viewport: run.viewportId, role, atMs, uncertaintyMs, bytes }));
    if (admit(group)) included.add(run);
  }

  // Pass 5: remaining extra-device restricted clues if frame and byte budgets allow.
  for (const run of runs) {
    if (included.has(run)) continue;
    const pair = restrictedResultSequence(run);
    if (!pair) continue;
    const group: Sample[] = pair.map(({ role, atMs, uncertaintyMs, bytes }) =>
      ({ actionId: run.id, viewport: run.viewportId, role, atMs, uncertaintyMs, bytes, restrictedClue: true }));
    if (admit(group)) included.add(run);
  }

  for (const role of ["during", "after", "before", "repeat"]) {
    for (const sample of checked.frames) if (sample.role === role) admit([sample]);
  }
  return numberedReplayFrames(originals, samples);
}

export interface MatchedActionFramePair {
  quote: string;
  role: string;
  viewport: string;
  a: Buffer;
  b: Buffer;
  scope?: "result_only" | "native_patch";
}

/** One matched sample per action first, symmetrically prioritizing in-frame
 * contact exposure across both candidates and pairing complementary phases when
 * budget allows. Compare only matched input plans, viewports and phase brackets. */
export function matchedActionFrames(a: CheckedExperience, b: CheckedExperience,
  quotes: readonly string[], limit: number) {
  const pairs: MatchedActionFramePair[] = [];
  limit = Math.min(Math.floor(MAX_VISUAL_REVIEW_FRAMES / 2), Math.floor(limit));
  if (!(limit > 0)) return pairs;
  const seenA = new Set<string>(), seenB = new Set<string>();
  let remaining = MAX_VISUAL_REVIEW_BYTES;
  const runsA = actionRuns(a), runsB = actionRuns(b);

  type CandidatePair = {
    quote: string;
    left: CheckedAction;
    right: CheckedAction;
    first: readonly CheckedAction["frames"][number][];
    second: readonly CheckedAction["frames"][number][];
    observed: boolean;
    key: string;
    maxTier: number;
    minTier: number;
    maxRatio: number;
    minRatio: number;
    maxScore: number;
    minScore: number;
    anyPromoted: boolean;
    bothDistinctResult: boolean;
    anyMeeting: boolean;
  };

  const candidatesByQuote = new Map<string, CandidatePair[]>();
  const uniqueQuotes = [...new Set(quotes)];
  for (const quote of uniqueQuotes) {
    const list: CandidatePair[] = [];
    for (const left of runsA) {
      if (left.action !== quote) continue;
      const sameLeft = runsA.filter(r => r.action === quote && r.mode === left.mode &&
        r.viewportId === left.viewportId && r.planDigestHex === left.planDigestHex);
      const rightMatches = runsB.filter(r => r.action === quote && r.mode === left.mode &&
        r.viewportId === left.viewportId && r.planDigestHex === left.planDigestHex);
      if (sameLeft.length !== 1 || rightMatches.length !== 1) continue;
      const right = rightMatches[0]!;
      const obsA = observedSequence(left), obsB = observedSequence(right);
      let first: readonly CheckedAction["frames"][number][] | undefined;
      let second: readonly CheckedAction["frames"][number][] | undefined;
      let observed = false;
      if (obsA && obsB) {
        first = obsA;
        second = obsB;
        observed = true;
      } else {
        // A reversible motion can be observed with an indistinct final state.
        // Neither that nor a legacy run without diagnostics proves a result.
        if (left.diagnostics?.result !== "distinct" || right.diagnostics?.result !== "distinct") continue;
        const clueA = obsA ? [obsA[0]!, obsA.at(-1)!] : restrictedResultSequence(left);
        const clueB = obsB ? [obsB[0]!, obsB.at(-1)!] : restrictedResultSequence(right);
        if (clueA && clueB) {
          first = clueA;
          second = clueB;
        }
      }
      if (!first || !second) continue;
      const sumA = actionExposureSummary(left), sumB = actionExposureSummary(right);
      const tierA = exposureTier(sumA), tierB = exposureTier(sumB);
      const ratioA = unclippedRatio(sumA), ratioB = unclippedRatio(sumB);
      const scoreA = sumA.selectedExposureScore, scoreB = sumB.selectedExposureScore;
      list.push({
        quote, left, right, first, second, observed,
        key: left.viewportId + ":" + left.planDigestHex + ":" + (left.mode ?? "motion"),
        maxTier: Math.max(tierA, tierB), minTier: Math.min(tierA, tierB),
        maxRatio: Math.max(ratioA, ratioB), minRatio: Math.min(ratioA, ratioB),
        maxScore: Math.max(scoreA, scoreB), minScore: Math.min(scoreA, scoreB),
        anyPromoted: sumA.promotedForExposure || sumB.promotedForExposure,
        bothDistinctResult: sumA.framing === "in_frame" && sumB.framing === "in_frame" &&
          left.diagnostics?.result === "distinct" && right.diagnostics?.result === "distinct",
        anyMeeting: sumA.inspectMeetingParts || sumB.inspectMeetingParts,
      });
    }
    // Strictly commutative ranking across A and B so swapping A/B picks identical pairs.
    list.sort((x, y) =>
      Number(y.observed) - Number(x.observed) ||
      y.maxTier - x.maxTier ||
      y.minTier - x.minTier ||
      Number(y.anyPromoted) - Number(x.anyPromoted) ||
      Number(y.bothDistinctResult) - Number(x.bothDistinctResult) ||
      (Math.abs(y.maxRatio - x.maxRatio) > 1e-6 ? y.maxRatio - x.maxRatio : 0) ||
      (Math.abs(y.minRatio - x.minRatio) > 1e-6 ? y.minRatio - x.minRatio : 0) ||
      (Math.abs(y.maxScore - x.maxScore) > 1e-6 ? y.maxScore - x.maxScore : 0) ||
      (Math.abs(y.minScore - x.minScore) > 1e-6 ? y.minScore - x.minScore : 0) ||
      (x.key < y.key ? -1 : x.key > y.key ? 1 : 0),
    );
    candidatesByQuote.set(quote, list);
  }

  const admitRole = (cand: CandidatePair, role: string) => {
    const x = cand.first.find(f => f.role === role), y = cand.second.find(f => f.role === role);
    if (!x || !y || Math.abs(x.atMs - y.atMs) > x.uncertaintyMs + y.uncertaintyMs ||
        x.bytes.byteLength + y.bytes.byteLength > remaining) return false;
    const ha = sha256Hex(x.bytes), hb = sha256Hex(y.bytes);
    if (seenA.has(ha) || seenB.has(hb)) return false;
    pairs.push({
      quote: cand.quote, role, viewport: cand.left.viewportId, a: x.bytes, b: y.bytes,
      ...(cand.observed ? {} : { scope: "result_only" as const }),
    });
    seenA.add(ha);
    seenB.add(hb);
    remaining -= x.bytes.byteLength + y.bytes.byteLength;
    return true;
  };

  const primaryByQuote = new Map<string, CandidatePair>();
  // Pass 0: primary moment per quote (peak for observed motion, after for discrete/result_only).
  for (const quote of uniqueQuotes) {
    if (pairs.length >= limit) return pairs;
    for (const cand of candidatesByQuote.get(quote) ?? []) {
      if (!cand.observed) {
        // Do not send half of a before/after clue when a sibling is outside
        // the timing, uniqueness, byte or frame budget.
        if (pairs.length + 2 > limit || !admitRole(cand, "after")) continue;
        if (admitRole(cand, "before")) break;
        const after = pairs.pop()!;
        seenA.delete(sha256Hex(after.a));
        seenB.delete(sha256Hex(after.b));
        remaining += after.a.byteLength + after.b.byteLength;
        continue;
      }
      const role = cand.left.mode === "discrete" ? "after" : "peak";
      if (admitRole(cand, role)) {
        primaryByQuote.set(quote, cand);
        break;
      }
    }
  }

  // Only a second view of an already represented action can yield its slot.
  let secondarySlot: number | undefined;
  // Pass 1: pair a complementary phase or contact-disparity view when present.
  for (const quote of uniqueQuotes) {
    if (pairs.length >= limit) return pairs;
    const primary = primaryByQuote.get(quote);
    if (!primary || !primary.observed) continue;
    for (const cand of candidatesByQuote.get(quote) ?? []) {
      if (cand.key === primary.key || !cand.observed) continue;
      const complements = complementsPrimary(primary.left, cand.left) || complementsPrimary(primary.right, cand.right);
      if (!complements) continue;
      const role = cand.left.mode === "discrete" ? "after" : "peak";
      if (admitRole(cand, role)) {
        if (quote === pairs[0]!.quote) secondarySlot = pairs.length - 1;
        break;
      }
    }
  }

  // Pass 2 & 3: secondary phases (after, before) for each primary pair.
  for (const pass of [1, 2]) {
    for (const quote of uniqueQuotes) {
      if (pairs.length >= limit) break;
      const primary = primaryByQuote.get(quote);
      if (!primary) continue;
      const roles = !primary.observed || primary.left.mode === "discrete" ? ["after", "before"] : ["peak", "after", "before"];
      const role = roles[pass];
      if (role) admitRole(primary, role);
    }
  }
  // Substitute only after ordinary admission, including both endpoints. Never
  // fill an unused slot, remove a distinct action or split a result-only clue.
  const main = pairs[0];
  if (secondarySlot === undefined || !main || main.scope ||
      !isValidSha256Hex(a.artifactDigestHex) || !isValidSha256Hex(b.artifactDigestHex) ||
      a.artifactDigestHex === b.artifactDigestHex) return pairs;
  const primary = primaryByQuote.get(main.quote);
  if (!primary || !primary.first.every((x, i) => pairs.some(pair =>
    pair.quote === main.quote && pair.role === x.role && pair.a === x.bytes && pair.b === primary.second[i]!.bytes))) return pairs;
  const patch = nativeActionPatch(primary.left, primary.right);
  const displaced = pairs[secondarySlot]!;
  if (!patch || patch.a.byteLength + patch.b.byteLength > displaced.a.byteLength + displaced.b.byteLength ||
      seenA.has(sha256Hex(patch.a)) || seenB.has(sha256Hex(patch.b))) return pairs;
  pairs.splice(secondarySlot, 1);
  pairs.splice(1, 0, { ...main, ...patch, scope: "native_patch" });
  return pairs;
}
