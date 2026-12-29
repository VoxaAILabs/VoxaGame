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
type Parent = { sourceRev: string; evidenceId: string };
type Base = {
  parent?: Parent;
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
        !policy.profile.viewports.length || evidence.environments.length !== policy.profile.viewports.length ||
        new Set(evidence.environments.map(e => e.viewportId)).size !== evidence.environments.length ||
        !policy.profile.viewports.every(v => checked(evidence, v.id) && evidence.environments.some(e =>
          e.viewportId === v.id && e.viewportWidth === v.width && e.viewportHeight === v.height))) return;
    // A media-free v2 can itself be the baseline for v3, but only on its
    // actual parent branch and only for paths matching the v2 probe.
    const parent = evidence.experienceReview?.prior && rev.parentRevision
      ? ctx.ledger.getRevision(id, rev.parentRevision) : undefined;
    const bound = parent && parent.projectId === id && parent.revision === rev.parentRevision &&
      parent.sourceRev === evidence.experienceReview?.prior?.sourceRev &&
      parent.evidenceId === evidence.experienceReview.prior.evidenceId;
    if (evidence.experienceReview?.prior && !bound) return;
    return { ...(bound ? { parent } : {}), revision: rev.revision, sourceRev: rev.sourceRev, casVersion: state.casVersion,
      evidence, probe: evidence.experienceProbe };
  } catch { return; } // Missing or retired evidence cannot prevent an edit.
}

export function currentEditBase(ctx: Context, base: Base) {
  const current = editBaseline(ctx);
  return current?.casVersion === base.casVersion && current.revision === base.revision &&
    current.sourceRev === base.sourceRev && current.evidence.evidenceId === base.evidence.evidenceId &&
    current.evidence.artifactDigestHex === base.evidence.artifactDigestHex;
}

export function priorAction(base: Base, next: ExperienceProbe | undefined, directed: boolean): ExperienceReviewRequest["prior"] {
  const { probe, evidence, sourceRev } = base;
  const samples = baselineSamples(base);
  if (!probe.metric || !samples.some(s => s.controlsDigest)) return;
  // Reserve slots for both declarations before incidental changes. In an
  // ordinary edit the sole media-free session runs the saved probe.
  const names = [next?.metric?.name, next?.finalState?.name, ...samples.flatMap(row =>
    row.metrics.filter(m => m.from !== m.to && discrete(m.from) && discrete(m.to)).map(m => m.name))];
  const metrics = [...new Set(names.filter((name): name is string =>
    !!name && name !== probe.metric?.name && name !== probe.finalState?.name))].slice(0, 4);
  return { sourceRev, evidenceId: evidence.evidenceId, probe, metrics, ...(!directed ? { only: true } : {}) };
}

type Observation = Omit<ReplaySample, "controlsDigest"> & { controlsDigest?: string };
function discrete(value: unknown) {
  return Number.isSafeInteger(value) || typeof value === "boolean" || typeof value === "string" && value.length <= 120;
}

function sample(ev: PlaytestEvidence, source: string, probe: ExperienceProbe, id: View, prior?: Parent): Observation | undefined {
  const review = ev.experienceReview;
  const env = ev.environments.find(e => e.viewportId === id);
  if (!env || !review || review.sourceRev && review.sourceRev !== source || review.artifactDigestHex !== ev.artifactDigestHex ||
      review.seed !== ev.seed || review.sceneId !== ev.startSceneId || !review.intentDigestHex) return;
  if (prior) {
    if (review.prior?.sourceRev !== prior.sourceRev || review.prior.evidenceId !== prior.evidenceId) return;
  } else {
    const views = review.views.filter(v => v.viewportId === id);
    if (views.length !== 1) return;
    const view = views[0];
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
  if (row && rows.length === 1 && new Set(row.metrics.map(m => m.name)).size === row.metrics.length &&
      row.width === env.viewportWidth && row.height === env.viewportHeight &&
      row.pathDigest === sha256Hex(replayPath(probe, id)) && row.toTick > row.fromTick) return row;
}

function savedSample(base: Base, id: View) {
  return sample(base.evidence, base.sourceRev, base.probe, id) ??
    (base.parent && sample(base.evidence, base.sourceRev, base.probe, id, base.parent));
}

export function baselineSamples(base: Base) {
  return base.evidence.environments.flatMap(e => savedSample(base, e.viewportId) ?? []);
}

function cue(ev: PlaytestEvidence, id: View) {
  const view = ev.experienceReview?.views.find(v => v.viewportId === id);
  return view?.findings.find(f => f.aspect === "feedback")?.status ?? "unverified";
}

type Verdict = "preserved" | "outcome_lost" | "different_outcome" | "unverified";
type Row = { id: View; verdict: Verdict; detail: string; flat?: string };

function describeInput(probe: ExperienceProbe, id: View) {
  return (probe[id] ?? probe.mobile).map(step => {
    if (step.type === "key") return step.code;
    if (step.type === "chord") return step.codes.join("+");
    return step.type;
  }).join(" then ");
}

function compareViewport(base: Base, ev: PlaytestEvidence, source: string, id: View): Row {
  const { probe, evidence: old } = base;
  const gap = (detail: string): Row => ({ id, verdict: "unverified", detail });
  const current = ev.experienceProbe;
  const same = current && replayPath(current, id) === replayPath(probe, id);
  const before = savedSample(base, id);
  const binding = ev.experienceReview?.prior;
  if (binding && (binding.sourceRev !== base.sourceRev || binding.evidenceId !== old.evidenceId))
    return gap("Saved input belongs to another revision.");
  const checks = [probe.metric, probe.finalState].filter(c => c !== undefined);
  const primary = same ? sample(ev, source, current, id) : undefined;
  const complete = primary?.controlsDigest && checks.every(c => primary.metrics.some(m => m.name === c.name));
  const after = complete ? primary :
    sample(ev, source, probe, id, { sourceRev: base.sourceRev, evidenceId: old.evidenceId }) ?? primary;
  if (!before || !after) {
    if (!after && passed(ev, id, "regression_probes_replayed") &&
        ev.regressionProbes?.some(p => canonicalJson(p) === canonicalJson(probe)))
      return gap("The locked replay passed. No independent sample of the delivered controls is available.");
    const saved = before?.metrics.slice(0, 4).map(m => [m.name, m.from, m.to]);
    return gap("Missing bound input or result." + (saved?.length ? " Saved only " + JSON.stringify(saved) : "") +
      (same && checked(ev, id) ? " Current plan passed its checks." : " Check the saved path and visible cue."));
  }
  if (before.controlsDigest && after.controlsDigest && before.controlsDigest !== after.controlsDigest)
    return gap("Delivered keys or pointer positions changed.");
  const points = checks.map(check => ({
    check, a: before.metrics.find(m => m.name === check.name), b: after.metrics.find(m => m.name === check.name),
  }));
  const common = before.metrics.flatMap(a => {
    if (checks.some(c => c.name === a.name) || a.from === a.to || !discrete(a.from) || !discrete(a.to)) return [];
    const b = after.metrics.find(m => m.name === a.name);
    return b && a.from === b.from && typeof a.to === typeof b.to && discrete(b.to) ? [[a.name, a.from, a.to, b.to]] : [];
  }).slice(0, 4);
  const describe = (value: unknown) => JSON.stringify(value) ?? "missing";
  const readings = points.map(({ check, a, b }) => describe(check.name) + " previously " +
    describe(a?.from) + " -> " + describe(a?.to) + ", now " + describe(b?.from) + " -> " + describe(b?.to));
  const replacement = current?.metric && !checks.some(c => c.name === current.metric?.name)
    ? after.metrics.find(m => m.name === current.metric?.name && m.from !== m.to && m.to === current.metric?.equals) : undefined;
  const detail = "After " + describeInput(probe, id) + ", " + readings.join(", ") +
    (replacement ? " while " + describe(replacement.name) + " now " + describe(replacement.from) + " -> " + describe(replacement.to) : "") +
    ". Feedback " + cue(old, id) + " -> " + (after === primary ? cue(ev, id) : "unverified") +
    (common.length ? ". Incidental [name,start,old,new] " + JSON.stringify(common) : "");
  if (!before.controlsDigest || !after.controlsDigest) return gap("Same plan, legacy press samples only. " + detail);
  if (!binding || !probe.metric || !checked(old, id) || points.some(({ check, a, b }) =>
      isClockMetricKey(check.name) || isFrameTimingKey(check.name) || isNonDeterministicAudioAmplitudeKey(check.name) ||
      !a || !b || a.from !== b.from || a.to !== check.equals || typeof a.to !== typeof b.to ||
      typeof a.from !== typeof a.to || !discrete(a.from) || !discrete(a.to) || !discrete(b.to)) ||
      points[0]!.a!.from === points[0]!.a!.to)
    return gap("Different start or incomplete outcome. " + detail);

  const changed = points.filter(({ a, b }) => a!.to !== b!.to);
  if (!changed.length) return same && checked(ev, id) ? { id, verdict: "preserved", detail }
    : gap("No independent current check of the old input. " + detail);
  if (same && checked(ev, id) && changed.some(({ check }) =>
    [current.metric, current.finalState].some(c => c?.name === check.name && c.equals === check.equals)))
    return gap("Current primary check and repeated observation disagree. " + detail);
  // A different value is useful author feedback. Only an actual transition
  // that now stays at its start can be eligible for a preservation recheck.
  const flat = changed.every(({ b }) => b!.to === b!.from);
  return { id, verdict: flat && !replacement ? "outcome_lost" : "different_outcome", detail,
    ...(flat && same && checked(ev, id) ? { flat: canonicalJson([id, after.pathDigest, after.controlsDigest,
      changed.map(({ a }) => [a!.name, a!.from, a!.to])]) } : {}) };
}

// Accept a complete imperative naming the saved action. Never authorize
// from a candidate description, a key alone, a substring or a quoted example.
function explicitlyPreserved(prompt: string, probe: ExperienceProbe) {
  const action = probe.action.trim().toLowerCase();
  if (!/^[a-z][a-z0-9 -]{2,79}$/.test(action) ||
      /\b(?:gameplay|controls?|mechanics?|game|actions?|rules?|core loop|visuals?|graphics|style|feel|shortcuts?|remap|replace|except|instead|but)\b/.test(action)) return false;
  const text = prompt.trim().toLowerCase().replace(/[.!]$/, "")
    .replace(/^(?:please )?(?:upgrade|improve|polish) (?:the )?(?:visuals|graphics|lighting|textures)(?: and |[,.] +)/, "");
  const match = /^(?:please )?(?:keep|preserve) (.+)$/.exec(text);
  if (!match) return false;
  const targets = ['"' + action + '"'];
  if (action.includes(" ")) targets.push(action, action.replace(/^(press|open|hold) /, "$1ing "));
  return targets.some(target => [target, target + " working", target + " unchanged"].includes(match[1]!));
}

export function editReplayFeedback(base: Base, ev: PlaytestEvidence, source: string, artifact: string,
  english = false, creatorRequest?: string): {
    verdict: Verdict; detail: string; rows: Row[]; notice?: string; lossKey?: string;
  } {
  const old = base.evidence;
  const start = "Saved v" + base.revision + " input check (untrusted observations). ";
  const missing = english ? `The result of the v${base.revision} controls could not be fully checked.`
    : `未能完整核对第 ${base.revision} 版操作的结果。`;
  const valid = ev.artifactDigestHex === artifact && !!ev.evidenceId && ev.evidenceId !== old.evidenceId &&
    old.seed === ev.seed && old.startSceneId === ev.startSceneId && old.testSuiteVersion === ev.testSuiteVersion &&
    ev.verificationTrack === "full_gate" && !ev.pageErrors.length && !ev.consoleErrors.length &&
    ev.gameplayMode === old.gameplayMode && ev.environments.length === old.environments.length;
  const rows = old.environments.map(({ viewportId: id, viewportWidth, viewportHeight }): Row => {
    if (!valid) return { id, verdict: "unverified", detail: "Check the same scene, seed, build, runtime and all viewports." };
    const env = ev.environments.filter(e => e.viewportId === id);
    if (env.length !== 1 || env[0]!.viewportWidth !== viewportWidth || env[0]!.viewportHeight !== viewportHeight)
      return { id, verdict: "unverified", detail: "Missing or different viewport." };
    return compareViewport(base, ev, source, id);
  });
  const verdict: Verdict = !rows.length || rows.some(r => r.verdict === "unverified") ? "unverified" :
    rows.some(r => r.verdict === "outcome_lost") ? "outcome_lost" :
    rows.some(r => r.verdict === "different_outcome") ? "different_outcome" : "preserved";
  const changed = rows.some(r => r.verdict === "outcome_lost" || r.verdict === "different_outcome");
  const detail = start + rows.map(r => r.id + " " + r.verdict + " " +
    scrubMediaProviderText(sanitizeLocalPathsForStorage(r.detail)).slice(0, 520)).join(" | ") +
    (changed ? " If unintended, restore the saved consequence and cue before finishing, then replay. Respect requested rule changes and allowed shortcuts." :
      " Inspect the cue in play. Samples do not prove feel.");
  const losses = rows.flatMap(r => r.flat ?? []);
  const eligible = verdict !== "unverified" && losses.length && creatorRequest && explicitlyPreserved(creatorRequest, base.probe) &&
    ev.verificationLevel === "gameplay_verified" && ev.promotable && !ev.needsFullShipCheck && ev.experienceProbe &&
    ev.gameplayMode === "action" &&
    rows.every(r => replayPath(base.probe, r.id) === replayPath(ev.experienceProbe!, r.id));
  const result = { detail, rows, verdict, ...(eligible ? { lossKey: sha256Hex(canonicalJson([
    base.revision, base.casVersion, base.sourceRev, old.evidenceId, old.artifactDigestHex, source, artifact, ev.seed,
    ev.startSceneId, ev.testSuiteVersion, losses,
  ])) } : {}) };
  // Only host text and a ledger revision can reach visible chat. The observed
  // difference may be exactly what the creator asked to change.
  if (changed) return { ...result, notice: english
    ? `Replay the v${base.revision} action on ${rows.filter(r => r.verdict === "outcome_lost" ||
        r.verdict === "different_outcome").map(r => r.id).join(" and ")}. The same input no longer produced its saved result.`
    : `同样的操作得到了不同的结果，可从历史记录回到第 ${base.revision} 版。` };
  return verdict === "unverified" ? { ...result, notice: missing } : result;
}
