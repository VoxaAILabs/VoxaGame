import { sanitizeLocalPathsForStorage } from "@pressmake/core";
import { isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey } from "@pressmake/playtest/kernel";
import {
  canonicalJson, directionInputsMatch, mediaBlocked, replayPath, scrubMediaProviderText,
  type ExperienceProbe, type ExperienceReviewRequest, type PlaytestEvidence, type ReplaySample,
} from "@pressmake/protocol";
import { sha256Hex } from "@pressmake/protocol/node";
import type { OpenProjectSession } from "../types.js";

type Context = Pick<OpenProjectSession, "project" | "ledger" | "activeCreationJob">;
type View = ReplaySample["viewportId"];
type Base = {
  revision: number; sourceRev: string; casVersion: number; evidence: PlaytestEvidence; probe: ExperienceProbe;
};

function passed(ev: PlaytestEvidence, id: View, name: string) {
  const rows = ev.assertions.filter(a => a.viewportId === id && a.id === name);
  return rows.length === 1 && rows[0]!.mandatory && rows[0]!.passed;
}

function checked(ev: PlaytestEvidence, id: View) {
  return passed(ev, id, "real_input_moves_player") && passed(ev, id, "representative_action_replayed");
}

// Only a saved full check on the actual preview branch can supply controls.
// No workspace cache, text match, latest revision or private draft fallback.
export function editBaseline(ctx: Context): Base | undefined {
  if (ctx.activeCreationJob || !ctx.project.mediaPolicy || mediaBlocked(ctx.project.mediaPolicy, "local") ||
      ctx.project.engineId === "godot-4" || !ctx.ledger) return;
  try {
    const id = ctx.project.projectId, state = ctx.ledger.getProjectSyncState(id);
    if (!state?.previewRev) return;
    const rev = ctx.ledger.getRevision(id, state.previewRev);
    if (!rev || rev.projectId !== id || rev.revision !== state.previewRev || rev.artifactSourceRev ||
        rev.verificationTrack === "fast_tweak" || rev.needsFullShipCheck) return;
    const evidence = ctx.ledger.getEvidence(rev.evidenceId);
    const policy = ctx.ledger.getProjectPolicy(id);
    if (!policy || !evidence?.experienceProbe || evidence.evidenceId !== rev.evidenceId ||
        evidence.artifactDigestHex !== rev.artifactDigestHex || !evidence.promotable ||
        evidence.verificationTrack !== "full_gate" || evidence.verificationLevel !== "gameplay_verified" ||
        evidence.pageErrors.length || evidence.consoleErrors.length || evidence.needsFullShipCheck ||
        evidence.testSuiteVersion !== policy.expectedSuiteVersion ||
        (evidence.experienceReview?.sourceRev && evidence.experienceReview.sourceRev !== rev.sourceRev) ||
        !policy.profile.viewports.every(v => checked(evidence, v.id) && evidence.environments.some(e =>
          e.viewportId === v.id && e.viewportWidth === v.width && e.viewportHeight === v.height))) return;
    return { revision: rev.revision, sourceRev: rev.sourceRev, casVersion: state.casVersion,
      evidence, probe: evidence.experienceProbe };
  } catch { return; } // Missing or retired evidence cannot prevent an edit.
}

export function currentEditBase(ctx: Context, base: Base) {
  const state = ctx.ledger.getProjectSyncState(ctx.project.projectId);
  return state?.casVersion === base.casVersion && state.previewRev === base.revision;
}

export function priorAction(base: Base, next: ExperienceProbe | undefined, directed: boolean): ExperienceReviewRequest["prior"] {
  const { probe, evidence, sourceRev } = base;
  // If only the expected outcome changed, read the old metric on the normal run.
  // Keep undirected legacy projects on their original path when there is no extra work.
  const changed = evidence.environments.some(e => !next || replayPath(probe, e.viewportId) !== replayPath(next, e.viewportId));
  if (!changed && !directed) return;
  // Read a few old changes even if they go flat. A delta-only list would silently
  // lose exactly the counter that stopped responding in the new version.
  const metrics = [...new Set(baselineSamples(base).flatMap(row => row.metrics.filter(m =>
    m.name !== probe.metric?.name && m.name !== probe.finalState?.name && m.from !== m.to &&
    discrete(m.from) && discrete(m.to)).map(m => m.name)))].slice(0, 4);
  if (!changed && !metrics.length && canonicalJson(probe.metric ?? null) === canonicalJson(next?.metric ?? null) &&
      canonicalJson(probe.finalState ?? null) === canonicalJson(next?.finalState ?? null)) return;
  return { sourceRev, evidenceId: evidence.evidenceId, probe, metrics, ...(!directed ? { only: true } : {}) };
}

type Observation = Omit<ReplaySample, "controlsDigest"> & { controlsDigest?: string };
function discrete(value: unknown) {
  return Number.isSafeInteger(value) || typeof value === "boolean" || typeof value === "string" && value.length <= 120;
}

function sample(ev: PlaytestEvidence, source: string, probe: ExperienceProbe, id: View, prior?: Base): Observation | undefined {
  const review = ev.experienceReview;
  const env = ev.environments.find(e => e.viewportId === id);
  if (!env || !review || review.sourceRev && review.sourceRev !== source || review.artifactDigestHex !== ev.artifactDigestHex ||
      review.seed !== ev.seed || review.sceneId !== ev.startSceneId || !review.intentDigestHex) return;
  if (prior) {
    if (review.prior?.sourceRev !== prior.sourceRev || review.prior.evidenceId !== prior.evidence.evidenceId) return;
  } else {
    const view = review.views.find(v => v.viewportId === id);
    if (!view || view.width !== env.viewportWidth || view.height !== env.viewportHeight ||
        view.action !== probe.action || view.expected !== probe.expected ||
        !directionInputsMatch(view, "primary", probe[id] ?? probe.mobile)) return;
    const primary = view.frames.filter(f => f.run === "primary");
    const from = primary.find(f => f.role === "before"), to = primary.find(f => f.role === "after");
    if (from?.phase !== "playing" || from.tick == null || to?.tick == null || to.tick <= from.tick ||
        primary.filter(f => f.role === "before").length !== 1 || primary.filter(f => f.role === "after").length !== 1) return;
    const row = review.samples?.find(s => s.viewportId === id);
    if (row && (row.fromTick < from.tick || row.toTick > to.tick)) return;
    // Older records have trusted presses and per-frame deltas, but no release
    // or pointer-position digest. Report the actual range without certifying parity.
    if (!review.samples && checked(ev, id) && cue(ev, id) === "observed") {
      if ((to.changedFraction ?? 0) <= 0 || to.sha256Hex === from.sha256Hex) return;
      const metrics = to.changes.flatMap(c => c.from !== null && c.to !== null && typeof c.from === typeof c.to &&
        c.name.length <= 80 && String(c.from).length <= 120 && String(c.to).length <= 120 &&
        !isClockMetricKey(c.name) && !isFrameTimingKey(c.name) && !isNonDeterministicAudioAmplitudeKey(c.name)
        ? [{ name: c.name, from: c.from, to: c.to }] : []);
      return { viewportId: id, width: view.width, height: view.height, pathDigest: sha256Hex(replayPath(probe, id)),
        fromTick: from.tick, toTick: to.tick, metrics, objects: [], events: to.events.slice(0, 4) };
    }
  }
  if (!review.sourceRev) return;
  const rows = (prior ? review.prior?.samples : review.samples)?.filter(row => row.viewportId === id);
  const row = rows?.[0];
  if (row && rows.length === 1 && row.width === env.viewportWidth && row.height === env.viewportHeight &&
      row.pathDigest === sha256Hex(replayPath(probe, id)) && row.toTick > row.fromTick) return row;
}

export function baselineSamples(base: Base) {
  return base.evidence.environments.flatMap(e => sample(base.evidence, base.sourceRev, base.probe, e.viewportId) ?? []);
}

function cue(ev: PlaytestEvidence, id: View) {
  const view = ev.experienceReview?.views.find(v => v.viewportId === id);
  return view?.findings.find(f => f.aspect === "feedback")?.status ?? "unverified";
}

function compareViewport(base: Base, ev: PlaytestEvidence, source: string, id: View) {
  const { probe, evidence: old } = base;
  const gap = (reason: string) => ({ status: "unverified", detail: reason });
  const same = ev.experienceProbe && replayPath(ev.experienceProbe, id) === replayPath(probe, id);
  const repeated = !same && ev.regressionProbes?.some(p => canonicalJson(p) === canonicalJson(probe));
  if (repeated && passed(ev, id, "regression_probes_replayed")) {
    return { status: "replayed", detail: "Saved action passed within the locked replay set. Cue unverified." };
  }
  const before = sample(old, base.sourceRev, probe, id);
  const after = sample(ev, source, probe, id, same ? undefined : base);
  if (!before || !after) {
    const saved = before?.metrics.slice(0, 4).map(m => [m.name, m.from, m.to]);
    return gap("Missing bound input or result." + (saved?.length ? " Saved only " + JSON.stringify(saved) : "") +
      (same && checked(ev, id) ? " Current plan passed its checks." : " Check the saved path and visible cue."));
  }
  if (before.controlsDigest && after.controlsDigest && before.controlsDigest !== after.controlsDigest)
    return gap("Delivered keys or pointer positions changed.");
  const feedback = cue(old, id) + " → " + (same ? cue(ev, id) : "unverified");
  const oldChecks = [probe.metric, probe.finalState].filter(c => c !== undefined);
  const points = oldChecks.map(c => ({
    name: c.name, a: before.metrics.find(m => m.name === c.name), b: after.metrics.find(m => m.name === c.name),
  }));
  const readings = points.map(({ name, a, b }) => [name, a?.from, a?.to, b?.from, b?.to]);
  const common = before.metrics.flatMap(a => {
    if (oldChecks.some(c => c.name === a.name) || a.from === a.to || !discrete(a.from) || !discrete(a.to)) return [];
    const b = after.metrics.find(m => m.name === a.name);
    return b && a.from === b.from && typeof a.to === typeof b.to && discrete(b.to) ? [[a.name, a.from, a.to, b.to]] : [];
  }).sort((a, b) => Number(a[2] === a[3]) - Number(b[2] === b[3])).slice(0, 4);
  const detail = JSON.stringify({ savedThenNow: readings, feedback,
    ...(common.length ? { incidentalStartOldNew: common } : {}),
    ...(!oldChecks.length ? { moved: [before.objects, after.objects], events: [before.events, after.events] } : {}) });
  if (points.some(({ a, b }, i) => !a || !b || a.from !== b.from || typeof a.to !== typeof b.to ||
      (oldChecks[i] && a.to !== oldChecks[i]!.equals))) return gap("Different start or incomplete outcome. " + detail);
  if (!before.controlsDigest || !after.controlsDigest) return gap("Same plan, legacy press samples only. " + detail);
  // A visible repaint or another working input can mask a lost consequence.
  // Only compare declared discrete postconditions. Never grade wall time, pixels,
  // incidental movement, open-ended numeric trajectories or inferred shortcuts.
  if (probe.metric && points[0]!.a!.from !== probe.metric.equals && points.some(({ a, b }) => a!.to !== b!.to)) {
    if (same && checked(ev, id) && canonicalJson(probe.metric) === canonicalJson(ev.experienceProbe?.metric ?? null) &&
        canonicalJson(probe.finalState ?? null) === canonicalJson(ev.experienceProbe?.finalState ?? null))
      return gap("Current primary check and repeated observation disagree. " + detail);
    return { status: "changed", detail };
  }
  if (!same || !checked(ev, id)) return gap("No independent current check of the old input. " + detail);
  return { status: oldChecks.length ? "replayed" : "sampled", detail };
}

/** Author diagnostics only. Never contributes assertions, eligibility or a repair round. */
export function editReplayFeedback(base: Base, ev: PlaytestEvidence, source: string, artifact: string, english = false) {
  const old = base.evidence;
  const start = "Saved v" + base.revision + " input check (untrusted observations). ";
  const missing = english ? `The result of the v${base.revision} controls could not be fully checked.`
    : `未能完整核对第 ${base.revision} 版操作的结果。`;
  if (ev.artifactDigestHex !== artifact || old.evidenceId === ev.evidenceId ||
      old.seed !== ev.seed || old.startSceneId !== ev.startSceneId || old.testSuiteVersion !== ev.testSuiteVersion ||
      ev.verificationTrack !== "full_gate" || ev.pageErrors.length || ev.consoleErrors.length ||
      ev.gameplayMode !== old.gameplayMode || ev.experienceReview?.sourceRev && ev.experienceReview.sourceRev !== source)
    return { detail: start + "Unverified. Check the same scene, seed, build and runtime.", notice: missing };
  const rows = old.environments.map(({ viewportId: id, viewportWidth, viewportHeight }) => {
    const env = ev.environments.filter(e => e.viewportId === id);
    if (env.length !== 1 || env[0]!.viewportWidth !== viewportWidth || env[0]!.viewportHeight !== viewportHeight)
      return { id, status: "unverified", detail: "Missing or different viewport." };
    return { id, ...compareViewport(base, ev, source, id) };
  });
  const changed = rows.some(r => r.status === "changed");
  const detail = start + rows.map(r => r.id + " " + r.status + " " + scrubMediaProviderText(sanitizeLocalPathsForStorage(r.detail)).slice(0, 520)).join(" | ") +
    (changed ? " If unintended, restore the saved consequence and cue before finishing, then replay. Respect requested rule changes and allowed shortcuts." :
      " Inspect the cue in play. Samples do not prove feel.");
  // Only host text and a ledger revision can reach visible chat. The observed
  // difference may be exactly what the creator asked to change.
  if (changed) return { detail, notice: english
    ? `The same controls gave a different result. You can return to v${base.revision} in history.`
    : `同样的操作得到了不同的结果，可从历史记录回到第 ${base.revision} 版。` };
  return rows.some(r => r.status === "unverified") ? { detail, notice: missing } : { detail };
}
