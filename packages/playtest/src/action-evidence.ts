import {
  ActionEvidenceSchema, type ActionDiagnostics, type ActionDifferentialMetrics, type ActionEvidence,
  type ActionFailureCode, type ActionFrame, type ActionProbe, type GameSnapshot, type PartStudy,
} from "@pressmake/protocol";
import { decodeStandardPngRgba } from "@pressmake/protocol/node";
import { actionPlanDigest, type ActionPlan } from "./action-plan.js";
import { runAction, satisfies, type ActionRun, type Binding, type Observation } from "./action-run.js";
import { isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey } from "./core-assertions.js";
import type { ReviewSource } from "./experience-review.js";
import type { StoreMedia } from "./review-audio.js";
import {
  compareDifferentialPixels, compareReviewPixels, cropOriginal, settledResultPatch, transientRegion, type DifferentialPixels, type Region,
} from "./review-media.js";

function gameplayMetric(key: string) {
  return !isClockMetricKey(key) && !isFrameTimingKey(key) && !isNonDeterministicAudioAmplitudeKey(key);
}

function changes(first: GameSnapshot, next: GameSnapshot, probe: ActionProbe) {
  const keys = new Set([
    ...[probe.contact, probe.outcome].flatMap(c => c && "metric" in c ? [c.metric] : []),
    ...Object.keys(next.metrics),
  ]);
  return [...keys].filter(key => key.length <= 80 && gameplayMetric(key) &&
      first.metrics[key] !== next.metrics[key] && Object.hasOwn(next.metrics, key))
    .slice(0, 12).map(name => {
      const get = (s: GameSnapshot) => {
        const v = Object.hasOwn(s.metrics, name) ? s.metrics[name] : null;
        return typeof v === "string" ? v.slice(0, 320) : v ?? null;
      };
      return { name, from: get(first), to: get(next) };
    });
}

function decode(shot: Observation, source: ReviewSource) {
  const image = decodeStandardPngRgba(shot.png);
  if (image.width !== source.viewport.width || image.height !== source.viewport.height) {
    throw Error("Action capture dimensions changed");
  }
  return image;
}

const midpoint = (s: Observation) => (s.start + s.end) / 2;
const ANCHOR_TOLERANCE_MS = 80;

// Camera movement can make a distant background the highest energy patch.
// When measured foreground or focal surfaces are available, include their
// neighbouring pieces in the same native crop. Fall back to visual change.
function detailRegion(shot: Observation, fallback: Region, width: number, height: number) {
  const canvas = shot.canvas;
  const study = shot.partStudy;
  if (!canvas || !study || ![canvas.x,canvas.y,canvas.width,canvas.height].every(Number.isFinite)) return fallback;
  const parts = study.parts.filter(p => p.cues.some(c => ["focal","input","camera-linked"].includes(c))).slice(0, 6);
  if (!parts.length) return fallback;
  const left = canvas.x + canvas.width * Math.min(...parts.map(p => p.bounds[0]));
  const top = canvas.y + canvas.height * Math.min(...parts.map(p => p.bounds[1]));
  const right = canvas.x + canvas.width * Math.max(...parts.map(p => p.bounds[2]));
  const bottom = canvas.y + canvas.height * Math.max(...parts.map(p => p.bounds[3]));
  const w = Math.min(width, Math.max(fallback.width, Math.ceil((right-left)*1.15)));
  const h = Math.min(height, Math.max(fallback.height, Math.ceil((bottom-top)*1.15)));
  if (right <= 0 || bottom <= 0 || left >= width || top >= height || (w === width && h === height)) return fallback;
  return {
    x: Math.max(0, Math.min(width-w, Math.round((left+right-w)/2))),
    y: Math.max(0, Math.min(height-h, Math.round((top+bottom-h)/2))), width: w, height: h,
  };
}

type PartExposure = {
  score: number;
  riseParts: number;
  unclippedRiseParts: number;
  clippedRiseParts: number;
  totalRise: number;
  unclippedRise: number;
};

const emptyExposure: PartExposure = {
  score: 0, riseParts: 0, unclippedRiseParts: 0, clippedRiseParts: 0, totalRise: 0, unclippedRise: 0,
};

/** Measure multi-part projected share rise and edge clipping in one frame relative
 * to both settled endpoints. This is a frame-selection cue only, never part identity
 * or contact proof. */
function computePartExposure(study?: PartStudy, beforeStudy?: PartStudy, afterStudy?: PartStudy): PartExposure {
  if (!study?.parts.length) return emptyExposure;
  const bMap = new Map((beforeStudy?.parts ?? []).filter(p => !p.cues.includes("patch")).map(p => [p.key, p]));
  const aMap = new Map((afterStudy?.parts ?? []).filter(p => !p.cues.includes("patch")).map(p => [p.key, p]));
  const fg = study.parts.filter(p => p.cues.some(c => c === "camera-linked" || c === "focal" || c === "input"));
  const refPool = fg.length ? fg : study.parts;
  const dists = refPool.map(p => p.distance).sort((a, b) => a - b);
  const medDist = dists[Math.floor(dists.length / 2)] ?? 1;
  let score = 0, riseParts = 0, unclippedRiseParts = 0, clippedRiseParts = 0, totalRise = 0, unclippedRise = 0;
  for (const p of study.parts) {
    if (p.cues.includes("patch")) continue;
    const b = bMap.get(p.key), a = aMap.get(p.key);
    const baseShare = Math.max(b?.share ?? 0, a?.share ?? 0);
    const rise = Math.max(0, p.share - baseShare);
    let disp = 0;
    if (b && a) {
      const cx = (p.bounds[0] + p.bounds[2]) / 2, cy = (p.bounds[1] + p.bounds[3]) / 2;
      const bx = (b.bounds[0] + b.bounds[2]) / 2, by = (b.bounds[1] + b.bounds[3]) / 2;
      const ax = (a.bounds[0] + a.bounds[2]) / 2, ay = (a.bounds[1] + a.bounds[3]) / 2;
      disp = Math.min(Math.hypot(cx - bx, cy - by), Math.hypot(cx - ax, cy - ay));
    }
    const effective = Math.max(rise, disp >= 0.08 ? p.share * Math.min(1, disp / 0.25) : 0);
    if (effective <= 0.0005) continue;
    const clipped = p.cues.includes("edge-clipped") || p.cues.includes("near-clipped");
    const clipFactor = clipped ? 0.6 : 1;
    const proxFactor = medDist / (medDist + Math.max(0, p.distance - medDist) * 2);
    score += clipFactor * proxFactor * Math.sqrt(effective);
    riseParts++;
    totalRise += effective;
    if (clipped) clippedRiseParts++;
    else {
      unclippedRiseParts++;
      unclippedRise += effective;
    }
  }
  return { score, riseParts, unclippedRiseParts, clippedRiseParts, totalRise, unclippedRise };
}

// Keep just the original, one intermediate pose and the final result. Rank
// intermediate frames against BOTH endpoints to avoid a second settled image.
export function selectActionFrames(run: ActionRun, probe: ActionProbe, source: ReviewSource, hintMetric?: string) {
  const first = run.shots[0]!, end = run.shots.at(-1)!;
  const base = decode(first, source), final = decode(end, source);
  const main = run.inputs.at(-1)!.step;
  const chordStart = Math.max(0, ...run.inputs.filter(e => e.step === main && e.down).map(e => e.atMs));
  const release = run.inputs.at(-1)!.atMs;
  const chordEnd = Math.min(...run.inputs.filter(e => e.step === main && !e.down).map(e => e.atMs));
  const fullyHeld = (s: Observation) => s.start >= chordStart && s.end <= chordEnd;
  const after = compareReviewPixels(base, final)!;
  const candidates = run.shots.slice(1, -1).flatMap(s => {
    if ((probe.anchor === "held" && !fullyHeld(s)) || (probe.anchor === "released" && s.start < release) ||
        !satisfies(s.snapshot, probe.contact) || !satisfies(s.endSnapshot, probe.contact)) return [];
    const pixels = decode(s, source);
    const from = compareReviewPixels(base, pixels)!, to = compareReviewPixels(final, pixels)!;
    const score = Math.min(from.peak, to.peak);
    if (!from.visible || !to.visible) return [];
    const balance = score / Math.max(1, Math.max(from.peak, to.peak));
    const distance = probe.peakMs === undefined ? 0 : Math.abs(midpoint(s) - probe.peakMs);
    // A corroborated control id can point to a transient metric. Use its
    // excursion to distinguish a held pose from camera motion alone. It
    // cannot change a mapped run into a confirmed observation.
    const hint = (state: GameSnapshot) => hintMetric && gameplayMetric(hintMetric) &&
      Object.hasOwn(state.metrics, hintMetric) ? state.metrics[hintMetric] : undefined;
    const begin = hint(first.snapshot), finish = hint(end.snapshot), value = hint(s.snapshot);
    const excursion = typeof begin === "number" && typeof finish === "number" && typeof value === "number" ?
      Math.min(Math.abs(value - begin), Math.abs(value - finish)) : 0;
    const exposure = computePartExposure(s.partStudy, first.partStudy, end.partStudy);
    return [{ s, score, balance, from, distance, excursion, exposure }];
  });
  let peak: (typeof candidates)[number] | undefined;
  let anchor: (typeof candidates)[number] | undefined;
  let promotedForExposure = false;
  if (probe.peakMs === undefined) {
    const maxScore = candidates.reduce((m, c) => Math.max(m, c.score), 0);
    const multiPart = candidates.filter(c => c.score >= maxScore * 0.5 && c.exposure.riseParts >= 2 && c.exposure.totalRise >= 0.02);
    if (multiPart.length) {
      peak = multiPart.sort((a, b) => b.excursion - a.excursion || b.exposure.score - a.exposure.score ||
        b.exposure.unclippedRise - a.exposure.unclippedRise || b.score - a.score)[0];
    } else {
      peak = candidates.sort((a, b) => b.excursion - a.excursion || b.score - a.score)[0];
    }
  } else {
    anchor = [...candidates].sort((a, b) => a.distance - b.distance || b.excursion - a.excursion ||
      b.exposure.score - a.exposure.score || b.score - a.score)[0];
    peak = anchor;
    const anchorMissed = Boolean(anchor && anchor.distance > Math.max(ANCHOR_TOLERANCE_MS, anchor.s.end - anchor.s.start));
    if (anchor && !anchorMissed) {
      const anchorSettled = satisfies(anchor.s.snapshot, probe.outcome);
      const afterChord = anchor.s.start >= chordStart;
      const holdEnd = fullyHeld(anchor.s) ? chordEnd : anchor.s.end <= release ? release : Infinity;
      const matchesPhase = (s: Observation) => (!afterChord || s.start >= chordStart) && s.end <= holdEnd;
      const bestExp = candidates
        .filter(c => c.score >= anchor!.score * 0.5 &&
          matchesPhase(c.s) &&
          (!satisfies(c.s.snapshot, probe.outcome) || anchorSettled) &&
          c.exposure.riseParts >= 2 && c.exposure.totalRise >= 0.02)
        .sort((a, b) => b.exposure.score - a.exposure.score ||
          b.exposure.unclippedRise - a.exposure.unclippedRise || b.score - a.score || a.distance - b.distance)[0];
      if (bestExp && bestExp !== anchor && bestExp.exposure.score >= anchor.exposure.score * 1.08 &&
          (bestExp.exposure.unclippedRise > anchor.exposure.unclippedRise * 1.12 ||
            bestExp.exposure.clippedRiseParts < anchor.exposure.clippedRiseParts ||
            bestExp.exposure.riseParts > anchor.exposure.riseParts)) {
        peak = bestExp;
        promotedForExposure = true;
      } else if (anchor.balance < 0.15) {
        const bestMid = candidates
          .filter(c => matchesPhase(c.s) && c.balance >= 0.35 && c.score >= anchor!.score * 3)
          .sort((a, b) => b.excursion - a.excursion || b.score - a.score || a.distance - b.distance)[0];
        if (bestMid) peak = bestMid;
      }
    }
  }
  const anchorMissed = Boolean(anchor && probe.peakMs !== undefined &&
    anchor.distance > Math.max(ANCHOR_TOLERANCE_MS, anchor.s.end - anchor.s.start));
  const rows: { role: ActionFrame["role"]; shot: Observation; fraction: number }[] = [
    { role: "before", shot: first, fraction: 0 },
  ];
  if (peak) rows.push({ role: "peak", shot: peak.s, fraction: peak.from.fraction });
  rows.push({ role: "after", shot: end, fraction: after.fraction });
  const strongest = peak?.from ?? after;
  return { rows, strongest, peak, anchor, anchorMissed, promotedForExposure, candidateCount: candidates.length, after };
}

type Selected = ReturnType<typeof selectActionFrames>;

function buildDiffMetrics(diff: DifferentialPixels, activePeak: number, passivePeak: number, distinct = diff.distinct): ActionDifferentialMetrics {
  return {
    signalEnergy: diff.signalEnergy,
    noiseEnergy: diff.noiseEnergy,
    excessEnergy: diff.excessEnergy,
    signalRatio: diff.signalRatio,
    contrastingPixels: diff.contrastingPixels,
    activePeak: Math.round(activePeak),
    passivePeak: Math.round(passivePeak),
    distinct,
  };
}

async function matchedIdle(source: ReviewSource, ctx: Binding, plan: ActionPlan, baseline: Observation, targets: Observation[]) {
  // The trusted edge can arrive well after the baseline capture (e.g. while
  // resolving a control). Idle has no such edge, but animation kept running.
  const starts = targets.map(s => s.start - baseline.end);
  const first = await runAction(source, ctx, plan, starts);
  // A slow compositor can miss the horizon even with matched starts. Use
  // the measured skew to reschedule only once, without the final control.
  // All idle samples can disprove the state claim, including the first run.
  const skew = (idle: ActionRun, i: number) => idle.shots[i + 1]!.end - (targets[i]!.end - baseline.end);
  const missed = (idle: ActionRun, i: number) => Math.abs(skew(idle, i)) > ANCHOR_TOLERANCE_MS;
  const idle = targets.some((_, i) => missed(first, i))
    ? await runAction(source, ctx, plan, starts.map((start, i) =>
        missed(first, i) ? Math.max(0, start - skew(first, i)) : start))
    : first;
  return {
    shots: idle.shots, checks: idle === first ? first.shots : first.shots.concat(idle.shots),
    endAligned: !missed(idle, targets.length - 1), peakAligned: !missed(idle, 0),
  };
}

/** Replay only the setup in a fresh document. Time, background animation,
 * a passive countdown or a project-reported metric alone cannot prove a pose. */
async function compareIdle(source: ReviewSource, ctx: Binding, plan: ActionPlan, selected: Selected) {
  const { probe } = plan;
  const baseline = selected.rows[0]!.shot;
  const idle = await matchedIdle(source, ctx, plan, baseline, selected.rows.slice(1).map(r => r.shot));
  const initial = baseline.snapshot;
  let idleMatchedContact = Boolean(probe.contact && idle.checks.some(s =>
    satisfies(s.snapshot, probe.contact) || satisfies(s.endSnapshot, probe.contact)));
  let idleMatchedOutcome = idle.checks.some(s =>
    satisfies(s.snapshot, probe.outcome) !== satisfies(initial, probe.outcome) ||
    satisfies(s.endSnapshot, probe.outcome) !== satisfies(initial, probe.outcome));
  const a0 = decode(selected.rows[0]!.shot, source);
  const aEnd = decode(selected.rows.at(-1)!.shot, source);
  const i0 = decode(idle.shots[0]!, source);
  const iEnd = decode(idle.shots.at(-1)!, source);
  const passiveEnd = compareReviewPixels(i0, iEnd)!;
  let resultDiff = compareDifferentialPixels(a0, aEnd, i0, iEnd)!;
  let count = idle.checks.length;
  const first = { before: a0, after: aEnd, idleBefore: i0, idleAfter: iEnd };
  const observation = probe.observeMs ?? 900;
  // Only a local result masked by nearby animation gets a second pair.
  // Keep the declared control, the original terminal frame and the host deadline.
  if (idle.endAligned && !resultDiff.distinct && !idleMatchedContact && !idleMatchedOutcome && observation >= 200 &&
      settledResultPatch(first)) {
    // Separate the brackets even on slow compositors. An overlapping or
    // unfinished sample cannot corroborate the declared settled result.
    const earlier = { ...plan, probe: { ...probe, observeMs: Math.floor(observation / 2) } };
    const repeat = await runAction(source, ctx, earlier);
    const last = repeat.shots.at(-1)!;
    count += repeat.shots.length;
    if (last.end < selected.rows.at(-1)!.shot.start && satisfies(last.snapshot, probe.outcome) &&
        satisfies(last.endSnapshot, probe.outcome) && !satisfies(repeat.shots[0]!.snapshot, probe.outcome)) {
      const passive = await matchedIdle(source, ctx, earlier, repeat.shots[0]!, [last]);
      count += passive.checks.length;
      const checks = passive.checks.flatMap(s => [s.snapshot, s.endSnapshot]);
      idleMatchedContact = Boolean(probe.contact && checks.some(s => satisfies(s, probe.contact)));
      idleMatchedOutcome = checks.some(s => satisfies(s, probe.outcome));
      if (passive.endAligned && !idleMatchedOutcome && !idleMatchedContact) {
        const confirmed = settledResultPatch(first, {
          before: decode(repeat.shots[0]!, source), after: decode(last, source),
          idleBefore: decode(passive.shots[0]!, source), idleAfter: decode(passive.shots.at(-1)!, source),
        });
        if (confirmed) resultDiff = confirmed;
      }
    }
  }
  // Unmatched background motion cannot prove a response. A stationary
  // control still supports comparison, even on a slow renderer.
  const comparableEnd = idle.endAligned || !passiveEnd.visible;
  const resultMetrics = buildDiffMetrics(resultDiff, selected.after.peak, passiveEnd.peak, resultDiff.distinct && comparableEnd);
  let transitionMetrics: ActionDifferentialMetrics | undefined;
  if (selected.rows.length === 3) {
    const aPeak = decode(selected.rows[1]!.shot, source);
    const iPeak = decode(idle.shots[1]!, source);
    const passivePeak = compareReviewPixels(i0, iPeak)!;
    const fromStart = compareDifferentialPixels(a0, aPeak, i0, iPeak)!;
    const fromEnd = compareDifferentialPixels(aEnd, aPeak, iEnd, iPeak, a0, i0)!;
    const distinct = fromStart.distinct && fromEnd.distinct && comparableEnd && (idle.peakAligned || !passivePeak.visible);
    const limiting = !fromStart.distinct ? fromStart : !fromEnd.distinct ? fromEnd :
      fromStart.excessEnergy <= fromEnd.excessEnergy ? fromStart : fromEnd;
    transitionMetrics = buildDiffMetrics(limiting, selected.strongest.peak, passivePeak.peak, distinct);
  }
  return { count, idleMatchedContact, idleMatchedOutcome, resultMetrics, transitionMetrics };
}

function buildSelectionMetrics(selected: Selected, probe: ActionProbe): ActionDiagnostics["selection"] {
  const selection: NonNullable<ActionDiagnostics["selection"]> = {
    candidateCount: selected.candidateCount,
  };
  if (probe.peakMs !== undefined) selection.anchorMs = probe.peakMs;
  if (selected.peak) selection.selectedAtMs = Number(midpoint(selected.peak.s).toFixed(2));
  if (selected.anchor && probe.peakMs !== undefined) {
    selection.anchorDistanceMs = Number(selected.anchor.distance.toFixed(2));
  }
  if (selected.peak && selected.peak.exposure.riseParts > 0) {
    selection.selectedExposureScore = Number(selected.peak.exposure.score.toFixed(4));
    selection.risingParts = selected.peak.exposure.riseParts;
    selection.unclippedRisingParts = selected.peak.exposure.unclippedRiseParts;
    selection.clippedRisingParts = selected.peak.exposure.clippedRiseParts;
    if (selected.anchor && selected.anchor.exposure.riseParts > 0) {
      selection.anchorExposureScore = Number(selected.anchor.exposure.score.toFixed(4));
    }
    selection.promotedForExposure = selected.promotedForExposure;
  }
  return selection;
}

export async function inspectAction(source: ReviewSource, ctx: Binding & { artifact: { builtFromSourceRev?: string | undefined } },
  plan: ActionPlan, store: StoreMedia, seenPlans: Set<string>, mediaExhausted = false): Promise<ActionEvidence> {
  const started = performance.now();
  const { probe, basis } = plan;
  const mode = probe.mode ?? "motion";
  const { id: viewportId, width, height } = source.viewport;
  const unavailableDiag: ActionDiagnostics = {
    outcome: "unverified",
    transition: mode === "discrete" ? "not_applicable" : "unverified",
    result: "unverified",
    contactVisibility: mode === "discrete" ? "not_applicable" : "unverified",
    failureCode: "replay_unavailable",
  };
  const result: ActionEvidence = {
    viewportId, width, height, id: probe.id, action: probe.action, expected: probe.expected,
    basis, mode, planDigestHex: actionPlanDigest(probe, viewportId),
    inputs: [], frames: [], status: "unavailable", reason: "Action could not be replayed",
    idleCompared: false, captures: 0, elapsedMs: 0, diagnostics: unavailableDiag,
  };
  if (mediaExhausted) return { ...result, reason: "Supplemental action media limit reached" };
  if (seenPlans.has(result.planDigestHex)) {
    return { ...result, reason: "Duplicate executable plan. Supply an independent control, contact or consequence" };
  }
  seenPlans.add(result.planDigestHex);
  try {
    const run = await runAction(source, ctx, plan);
    result.captures = run.shots.length;
    const selected = selectActionFrames(run, probe, source, plan.hintMetric);
    const frames: ActionFrame[] = [];
    for (const { shot, role, fraction } of selected.rows) {
      ctx.signal?.throwIfAborted();
      const { snapshot, partStudy } = shot;
      const frame: ActionFrame = {
        ...await store(shot.png, "png"), role, atMs: midpoint(shot), uncertaintyMs: (shot.end - shot.start) / 2,
        tick: snapshot.tick, phase: snapshot.phase, changedFraction: fraction,
        changes: changes(run.shots[0]!.snapshot, snapshot, probe),
        ...(partStudy ? { partStudy, studyMs: shot.studyMs } : {}),
      };
      if (selected.strongest.peak && (role === "peak" || (role === "after" && !selected.peak))) {
        const pixels = decode(shot, source);
        const fallback = selected.strongest.region;
        let region = detailRegion(shot, fallback, width, height);
        if (role === "peak" && region === fallback) {
          region = transientRegion(decode(run.shots[0]!, source), pixels, decode(run.shots.at(-1)!, source), fallback);
        }
        frame.crop = { ...region, ...await store(cropOriginal(pixels, region), "png") };
      }
      frames.push(frame);
    }
    const startSnap = selected.rows[0]!.shot.snapshot;
    const endShot = selected.rows.at(-1)!.shot;
    const invalidTelemetry = [probe.contact, probe.outcome].some(c => c && "metric" in c && !gameplayMetric(c.metric));
    const preexistingContact = Boolean(probe.contact && satisfies(startSnap, probe.contact));
    let outcome: ActionDiagnostics["outcome"];
    if (!probe.outcome) outcome = "undeclared";
    else if (invalidTelemetry) outcome = "invalid";
    else if (!satisfies(endShot.snapshot, probe.outcome) || !satisfies(endShot.endSnapshot, probe.outcome)) outcome = "missing";
    else if (satisfies(startSnap, probe.outcome) &&
        !(probe.contact && selected.peak && !satisfies(selected.peak.s.snapshot, probe.outcome))) outcome = "preexisting";
    else outcome = "unverified";

    let transition: ActionDiagnostics["transition"];
    if (mode === "discrete") transition = "not_applicable";
    else if (!selected.peak || preexistingContact || selected.anchorMissed) transition = "missing";
    else transition = "unverified";

    let resultStatus: ActionDiagnostics["result"] = !selected.after.fraction
      ? "identical" : selected.after.visible ? "unverified" : "indistinct";

    let idleSetupFailed = false;
    let idleMatchedContact = false;
    let idleMatchedOutcome = false;
    let resultMetrics: ActionDifferentialMetrics | undefined;
    let transitionMetrics: ActionDifferentialMetrics | undefined;

    // Run independent idle comparison whenever the active run achieved a valid
    // declared outcome with visible before/after pixel change, even if the motion
    // transition frame was missing, so confirmed outcome/result clues remain verified.
    if (ctx.artifact.builtFromSourceRev && outcome === "unverified" && selected.after.visible && !preexistingContact) {
      try {
        const idle = await compareIdle(source, ctx, plan, selected);
        result.idleCompared = true;
        result.captures += idle.count;
        idleMatchedContact = idle.idleMatchedContact;
        idleMatchedOutcome = idle.idleMatchedOutcome;
        outcome = (idleMatchedOutcome || idleMatchedContact) ? "idle_matched" : "confirmed";
        resultMetrics = idle.resultMetrics;
        resultStatus = resultMetrics.distinct ? "distinct" : "indistinct";
        if (idle.transitionMetrics) {
          transitionMetrics = idle.transitionMetrics;
          if (transition === "unverified") {
            transition = transitionMetrics.distinct ? "distinct" : "indistinct";
          }
        }
      } catch {
        ctx.signal?.throwIfAborted();
        idleSetupFailed = true;
      }
    }

    let failureCode: ActionFailureCode = "none";
    let reason: string | undefined;
    const setFail = (code: ActionFailureCode, msg: string) => {
      if (!reason) { failureCode = code; reason = msg; }
    };
    if (!selected.after.fraction) setFail("static_result", "Identical start and end pixels");
    else if (!selected.after.visible) setFail("indistinct_result", "No distinct visible change between start and end");
    if (outcome === "undeclared") {
      setFail("undeclared_outcome", "Declare the intended state consequence to distinguish this response from idle");
    } else if (outcome === "invalid") {
      setFail("invalid_telemetry", "Clock or audio telemetry cannot establish an action");
    }
    if (preexistingContact) setFail("preexisting_contact", "Contact already present before input");
    if (outcome === "missing") setFail("missing_outcome", "Expected state not observed after release");
    else if (outcome === "preexisting") setFail("preexisting_outcome", "Expected state already present before input");
    if (mode === "motion" && !selected.peak) setFail("missing_transition", "No distinct intermediate frame at the requested phase");
    else if (mode === "motion" && selected.anchorMissed) setFail("missed_time_anchor", "Missed the requested time anchor");
    if (!ctx.artifact.builtFromSourceRev) setFail("missing_source_rev", "Missing source revision");
    if (idleSetupFailed) setFail("idle_setup_failed", "Unable to reproduce setup for independent idle comparison");
    if (idleMatchedContact) setFail("idle_matched_contact", "Contact state also occurred during idle comparison");
    if (idleMatchedOutcome) setFail("idle_matched_outcome", "Expected state also occurred during idle comparison");
    if (mode === "motion" && transition !== "distinct") {
      setFail("indistinct_transition_vs_idle", "Intermediate transition did not differ visually from endpoints and idle");
    } else if (mode === "discrete" && resultStatus !== "distinct") {
      setFail("indistinct_result_vs_idle", "Result frame did not differ visually from idle");
    }

    const diagnostics: ActionDiagnostics = {
      outcome,
      transition,
      result: resultStatus,
      contactVisibility: mode === "discrete" ? "not_applicable" : "unverified",
      failureCode,
      ...(transitionMetrics ? { transitionMetrics } : {}),
      ...(resultMetrics ? { resultMetrics } : {}),
      ...(mode === "motion" ? { selection: buildSelectionMetrics(selected, probe) } : {}),
    };
    const parsed = ActionEvidenceSchema.safeParse({ ...result, frames, inputs: run.inputs, diagnostics,
      status: reason ? "insufficient" : "observed", elapsedMs: Math.round(performance.now() - started),
      reason: reason ?? "Trusted controls, distinct ordered frames and state consequence differ from idle",
    });
    if (parsed.success) return parsed.data;
    result.reason = "Invalid action timeline or incomplete delivery";
  } catch (error) {
    ctx.signal?.throwIfAborted();
    // Never propagate arbitrary page errors, paths or project script text.
    if (error instanceof Error && error.message === "Supplemental action media limit reached") {
      result.reason = error.message;
    } else if (error instanceof Error && error.message.startsWith("Cannot reach visible data-pm-action=")) {
      result.reason = "Unreachable labelled control";
    } else if (error instanceof Error && error.message.startsWith("Replay condition timed out")) {
      result.reason = "Action did not reach the requested state in its observation window";
    } else if (error instanceof Error && /^(Missing precondition after setup|Unstable precondition|Unreachable labelled control|Lost action focus|Missing release or lost focus|Lost focus, pointer, viewport or trusted input trace|Requested control was not delivered|Action left the bound scene, seed or timeline|Action capture dimensions changed|Cannot reach playing state|Failed to capture while interacting)$/.test(error.message)) {
      result.reason = error.message;
    }
  }
  result.elapsedMs = Math.round(performance.now() - started);
  return result;
}
