import {
  ActionEvidenceSchema, type ActionEvidence, type ActionFrame, type ActionProbe, type GameSnapshot,
} from "@pressmake/protocol";
import { decodeStandardPngRgba } from "@pressmake/protocol/node";
import { actionPlanDigest, type ActionPlan } from "./action-plan.js";
import { runAction, satisfies, type ActionRun, type Binding, type Observation } from "./action-run.js";
import { isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey } from "./core-assertions.js";
import type { ReviewSource } from "./experience-review.js";
import type { StoreMedia } from "./review-audio.js";
import { compareReviewPixels, cropOriginal, transientRegion, type Region } from "./review-media.js";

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

// Keep just the original, one intermediate pose and the final result. Rank
// intermediate frames against BOTH endpoints to avoid a second settled image.
export function selectActionFrames(run: ActionRun, probe: ActionProbe, source: ReviewSource, hintMetric?: string) {
  const first = run.shots[0]!, end = run.shots.at(-1)!;
  const base = decode(first, source), final = decode(end, source);
  const release = run.inputs.at(-1)!.atMs;
  const after = compareReviewPixels(base, final)!;
  const candidates = run.shots.slice(1, -1).flatMap(s => {
    if ((probe.anchor === "held" && s.end > release) || (probe.anchor === "released" && s.start < release) ||
        !satisfies(s.snapshot, probe.contact) || !satisfies(s.endSnapshot, probe.contact)) return [];
    const pixels = decode(s, source);
    const from = compareReviewPixels(base, pixels)!, to = compareReviewPixels(final, pixels)!;
    const score = Math.min(from.peak, to.peak);
    if (!from.visible || !to.visible) return [];
    const distance = probe.peakMs === undefined ? 0 : Math.abs(midpoint(s) - probe.peakMs);
    // A corroborated control id can point to a transient metric. Use its
    // excursion to distinguish a held pose from camera motion alone. It
    // cannot change a mapped run into a confirmed observation.
    const hint = (state: GameSnapshot) => hintMetric && gameplayMetric(hintMetric) &&
      Object.hasOwn(state.metrics, hintMetric) ? state.metrics[hintMetric] : undefined;
    const begin = hint(first.snapshot), finish = hint(end.snapshot), value = hint(s.snapshot);
    const excursion = typeof begin === "number" && typeof finish === "number" && typeof value === "number" ?
      Math.min(Math.abs(value - begin), Math.abs(value - finish)) : 0;
    return [{ s, score, from, distance, excursion }];
  });
  const peak = candidates.sort((a,b) => a.distance - b.distance || b.excursion - a.excursion || b.score - a.score)[0];
  const rows: { role: ActionFrame["role"]; shot: Observation; fraction: number }[] = [
    { role: "before", shot: first, fraction: 0 },
  ];
  if (peak) rows.push({ role: "peak", shot: peak.s, fraction: peak.from.fraction });
  rows.push({ role: "after", shot: end, fraction: after.fraction });
  const strongest = peak?.from ?? after;
  return { rows, strongest, peak, after };
}

type Selected = ReturnType<typeof selectActionFrames>;
function missingEvidence(selected: Selected, probe: ActionProbe) {
  const { rows, after, peak } = selected;
  const start = rows[0]!.shot.snapshot, end = rows.at(-1)!.shot.snapshot;
  if (!after.fraction) return "Identical start and end pixels";
  if (!after.visible) return "No distinct visible change between start and end";
  if (probe.mode !== "discrete" && !peak) return "No distinct intermediate frame at the requested phase";
  if (peak && probe.peakMs !== undefined && peak.distance > Math.max(80, peak.s.end - peak.s.start)) {
    return "Missed the requested time anchor";
  }
  if (!probe.outcome) return "Declare the intended state consequence to distinguish this response from idle";
  if ([probe.contact, probe.outcome].some(c => c && "metric" in c && !gameplayMetric(c.metric))) {
    return "Clock or audio telemetry cannot establish an action";
  }
  if (probe.contact && satisfies(start, probe.contact)) return "Contact already present before input";
  if (!satisfies(end, probe.outcome) || !satisfies(rows.at(-1)!.shot.endSnapshot, probe.outcome)) {
    return "Expected state not observed after release";
  }
  if (satisfies(start, probe.outcome) && !(probe.contact && peak && !satisfies(peak.s.snapshot, probe.outcome))) {
    return "Expected state already present before input";
  }
  return;
}

/** Replay only the setup in a fresh document. Time, background animation,
 * a passive countdown or a project-reported metric alone cannot prove a pose. */
async function compareIdle(source: ReviewSource, ctx: Binding, plan: ActionPlan, selected: Selected) {
  const { probe } = plan;
  // Schedule the same capture starts. Waiting until the active midpoint
  // would add another half screenshot of latency to every idle bracket.
  const idle = await runAction(source, ctx, plan, selected.rows.slice(1).map(r => r.shot.start));
  const base = decode(idle.shots[0]!, source);
  const initial = selected.rows[0]!.shot.snapshot;
  const differential = selected.rows.every(({ shot }, i) => {
    const other = idle.shots[i]!;
    if (probe.contact && (satisfies(other.snapshot, probe.contact) || satisfies(other.endSnapshot, probe.contact))) return false;
    if ([other.snapshot, other.endSnapshot].some(state =>
      satisfies(state, probe.outcome) !== satisfies(initial, probe.outcome))) return false;
    if (!i) return true;
    const pixels = decode(other, source);
    const passive = compareReviewPixels(base, pixels)!;
    const active = i === 1 ? selected.strongest : selected.after;
    return active.peak > passive.peak && compareReviewPixels(decode(shot, source), pixels)!.visible;
  });
  return { differential, count: idle.shots.length };
}

export async function inspectAction(source: ReviewSource, ctx: Binding & { artifact: { builtFromSourceRev?: string | undefined } },
  plan: ActionPlan, store: StoreMedia, seenPlans: Set<string>, mediaExhausted = false): Promise<ActionEvidence> {
  const started = performance.now();
  const { probe, basis } = plan;
  const { id: viewportId, width, height } = source.viewport;
  const result: ActionEvidence = {
    viewportId, width, height, id: probe.id, action: probe.action, expected: probe.expected,
    basis, mode: probe.mode ?? "motion", planDigestHex: actionPlanDigest(probe, viewportId),
    inputs: [], frames: [], status: "unavailable", reason: "Action could not be replayed",
    idleCompared: false, captures: 0, elapsedMs: 0,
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
    let reason = missingEvidence(selected, probe);
    if (!ctx.artifact.builtFromSourceRev) reason ??= "Missing source revision";
    if (!reason) {
      try {
        const idle = await compareIdle(source, ctx, plan, selected);
        result.idleCompared = true;
        result.captures += idle.count;
        if (!idle.differential) reason = "No independent visual and state difference from idle";
      } catch {
        ctx.signal?.throwIfAborted();
        reason = "Unable to reproduce setup for independent idle comparison";
      }
    }
    const parsed = ActionEvidenceSchema.safeParse({ ...result, frames, inputs: run.inputs,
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
