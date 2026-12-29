import { canonicalJson } from "./codec.js";
import { ExperienceProbeSchema, type DesignConstraints, type ExperienceProbe } from "./creative.js";
import type { ExperienceReviewView } from "./experience-review.js";
import type { PlaytestEvidence } from "./playtest.js";

type Decision = Pick<DesignConstraints, "playDirection" | "experienceProbe">;
type Sequence = ExperienceProbe["desktop"];
type Trial = NonNullable<NonNullable<Decision["playDirection"]>["compare"]>;

// Frozen for leases issued before compact direction patches.
export const PLAY_DIRECTION_GUIDANCE = [
  "Find the feeling or use behind the creator's words. Weigh two genuinely different input → feedback → consequence ideas. Build just one.",
  "Record one playDirection in design-constraints.json with short strings (≤240 each): aim (why play), chosen (loop and why), over (discarded alternative), keep (signature cue, framing and timing to protect). Use it to shape art and response.",
  "Test that moment via experienceProbe.metric on actual state, through the next decision if meaningful. If a shortcut should change this metric, set playDirection.compare to omit-last (stop before last control), repeat-first (replace last with first) or quick (shorten a hold). Omit for free solutions.",
  "This is revisable author intent. Never lock inferences. Only explicit constraints belong in gameplayRule. Check real feedback, repair mismatches and replay. Respect subsequent edits.",
].join(" ");

/** One action in the existing author turn. No genre presets or creator decisions. */
export function playDirectionGuidance(surface: "unified" | "legacy" | "cloud",
  recovery?: "cloud-compact-v1" | "cloud-compact-v2" | "cloud-compact-v3") {
  const action = surface === "cloud"
    ? 'write_file on design-constraints.json with just this patch as JSON text in content (host reads and merges), then code in the same batch'
    : surface === "unified"
      ? 'pressmake_tuning with action "record_direction" and patch, then code in this turn'
      : "merge this patch into design-constraints.json and continue coding";
  const patch = "Patch {coreLoop,playDirection:{aim,chosen,over,keep,keyFrame,implementation:{simulation,presentation,reset}}}.";
  if (!recovery) return [
    "Before writing implementation, record one idea if absent. Use " + action + ".",
    patch,
    "Strings ≤240. coreLoop: input → visible effect → next choice. aim: feeling. chosen: why act now and what trade-off remains. over: alternative. keep: timed cue clear on mute (e.g. sharp turn → cargo tips, splashes, drifts until retrieved). keyFrame: first focus in normal play view (3s muted), visible shift on input.",
    "Animate from simulation state. Reset it on restart. Keep decorative offsets out of gameplay metrics.",
    "Revise freely. Never lock guesses. Open play needs no win. Test experienceProbe.metric. Only if shortcuts should differ, set playDirection.compare: omit-last, repeat-first or quick (shorter hold).",
  ].join(" ");
  // Preserve the exact prompt bytes of previously issued cloud leases.
  return [
    "Before writing implementation, choose what makes this brief worth playing. Record once if absent. Use " + action + ".",
    patch,
    recovery !== "cloud-compact-v3" ? "Short strings ≤240. coreLoop: input → visible consequence → next choice. aim: feeling. chosen: why this interaction. over: a different idea set aside. keep: one signature cue and timing. keyFrame: subject placement and change at that moment." :
      "Strings ≤240. coreLoop: input → visible consequence → next choice. aim: feeling. chosen: why. over: alternative. keep: timed cue clear on mute (e.g. sharp turn → cargo tips, splashes, drifts until retrieved). keyFrame: framing and change.",
    recovery === "cloud-compact-v1" ? "Name the state, what draws it and what resets." :
      "Use simulation state for outcomes and restart. Animate from it. Keep decorative offsets out of gameplay metrics.",
    "Build one. Revise changed fields freely. Never lock guesses. Open play needs no win. Test via experienceProbe.metric. Only if a shortcut should differ, add playDirection.compare: omit-last, repeat-first or quick (shorter hold).",
  ].join(" ");
}

// A host label, never free-form game or model text in the workbench's continue command.
export function directionLabel(design: Pick<DesignConstraints, "playDirection">, english: boolean) {
  switch (design.playDirection?.compare) {
    case "omit-last": return english ? "Effect of the last input" : "最后一步的操作反馈";
    case "repeat-first": return english ? "Effect of changing controls" : "换一种操作的反馈";
    case "quick": return english ? "Effect of release timing" : "松手时机的反馈";
  }
}

export function matchesDirectionLabel(design: Pick<DesignConstraints, "playDirection">, label: string) {
  return label === directionLabel(design, true) || label === directionLabel(design, false);
}

const actions = {
  "omit-last": "Stop before the last control",
  "repeat-first": "Use the first control instead of the last",
  quick: "Release a held control early",
} as const;

function variant(input: Sequence, trial: Trial): Sequence | undefined {
  const index = input.findIndex(step => step.type !== "wait");
  const first = input[index];
  if (!first) return;
  const result = input.slice();
  if (trial === "quick") {
    const held = input.findIndex(step => (step.type === "key" || step.type === "tap") && (step.holdMs ?? 0) >= 180);
    const step = input[held];
    if (!step || (step.type !== "key" && step.type !== "tap")) return;
    result[held] = { ...step, holdMs: 30 };
  } else {
    // Never drop a conditional wait, manufacture an input or duplicate a wait bound to a key.
    const last = input.at(-1);
    if (index === input.length - 1 || !last || last.type === "wait" || ("until" in last && last.until)) return;
    result.pop();
    if (trial === "repeat-first") {
      if ("until" in first && first.until) return;
      result.push(first);
    }
  }
  return canonicalJson(input) === canonicalJson(result) ? undefined : result;
}

/** Optional differential only. The alternate has no required outcome and is
 * never inserted into the project's promotion profile or regression list. */
export function directionProbe(design: Decision): ExperienceProbe | undefined {
  const probe = design.experienceProbe;
  const trial = design.playDirection?.compare;
  if (!trial || !probe?.metric) return;
  const paths: Record<string, Sequence> = {};
  for (const view of ["desktop", "mobile", "mobile-landscape"] as const) {
    if (!probe[view]) continue;
    const steps = variant(probe[view], trial);
    if (!steps) return;
    paths[view] = steps;
  }
  return ExperienceProbeSchema.safeParse({ ...paths, action: actions[trial],
    expected: "Compare the same outcome metric after the changed input.",
    ...(probe.settleMs === undefined ? {} : { settleMs: probe.settleMs }) }).data;
}

export const DIRECTION_OBSERVATION = "Input comparison";
export const INPUT_OUTCOME = "Outcome sample";
export const WINDOW_CONTRAST = INPUT_OUTCOME + " at window end · ";
export const DIRECTION_REPAIR = "Check the intended consequence and its visible cue. If the shortcut is valid, keep it and revise the hypothesis. Otherwise repair the interaction and replay the same inputs.";

export function isWindowContrast(finding: ExperienceReviewView["findings"][number]) {
  return finding.aspect === "choice" && finding.status === "observed" && finding.observation.startsWith(WINDOW_CONTRAST);
}

/** Review inputs record presses only. Match the actual control set at each
 * step, including every touch or chord member, before counting an outcome. */
export function directionInputsMatch(view: ExperienceReviewView, run: "primary" | "alternative", path: Readonly<Sequence>) {
  const end = view.frames.find(f => f.run === run && f.role === (run === "primary" ? "after" : "alternative"));
  if (!end) return false;
  const touch = view.viewportId !== "desktop";
  const inputs = view.inputs.filter(edge => edge.run === run && (run !== "primary" || edge.step < path.length));
  if (inputs.some((edge, i) => edge.step >= path.length || edge.atMs < 0 || edge.atMs > end.atMs + end.uncertaintyMs ||
      (i > 0 && edge.step < inputs[i - 1]!.step))) return false;
  return path.every((step, i) => {
    const expected = step.type === "wait" ? [] : step.type === "key" ? [step.code] :
      step.type === "chord" ? [...new Set(step.codes)] :
      step.type === "multiTap" && (touch || step.points.length > 1) ? step.points.map(() => "touch") :
      [touch ? "touch" : "MouseLeft"];
    const actual = inputs.filter(edge => edge.step === i).map(edge => edge.control);
    expected.sort();
    return actual.length === expected.length && actual.sort().every((control, index) => control === expected[index]);
  });
}

/** Recheck the stored observation against the current probe and delivered inputs.
 * Automatic comparisons may have no separately authored alternative plan. */
export function matchesWindowContrast(view: ExperienceReviewView, finding: ExperienceReviewView["findings"][number],
  probe?: ExperienceProbe, other?: ExperienceProbe) {
  const key = probe?.finalState?.name;
  if (!probe?.metric || !key || key === probe.metric.name || !view.alternative ||
      !finding.observation.startsWith(WINDOW_CONTRAST + JSON.stringify(key) + " primary ") ||
      !directionInputsMatch(view, "primary", probe[view.viewportId] ?? probe.mobile)) return false;
  if (other) return view.alternative === other.action &&
    directionInputsMatch(view, "alternative", other[view.viewportId] ?? other.mobile);
  const end = view.frames.find(f => f.run === "alternative" && f.role === "alternative");
  const inputs = view.inputs.filter(i => i.run === "alternative");
  return !!end && inputs.length > 0 && inputs.every(i => i.atMs >= 0 && i.atMs <= end.atMs + end.uncertaintyMs);
}

/** Only interpret the runner's paired diagnostic. A plan, a lone metric,
 * movement, or an unrelated generic skip finding cannot stand in for it. */
export function directionObservation(design: Decision, view: ExperienceReviewView) {
  const trial = design.playDirection?.compare;
  if (!trial || view.alternative !== actions[trial] || view.action !== design.experienceProbe?.action) return;
  const observed = view.findings.filter(f => f.aspect === "skip" && f.observation.startsWith(DIRECTION_OBSERVATION + " "));
  if (observed.length !== 1) return;
  const primary = design.experienceProbe;
  const other = directionProbe(design);
  if (observed[0]!.status === "insufficient" || (primary && other &&
      directionInputsMatch(view, "primary", primary[view.viewportId] ?? primary.mobile) &&
      directionInputsMatch(view, "alternative", other[view.viewportId] ?? other.mobile))) return observed[0];
}

export function directionFeedback(design: Decision, ev: PlaytestEvidence): string {
  const probe = design.experienceProbe;
  const trial = design.playDirection?.compare;
  if (trial && !directionProbe(design)) return "No alternate path comparison. Use a changing outcome metric and distinct real controls on both paths (quick needs a ≥180 ms key/tap hold). For a later decision, include it in the main path. Omit compare for free play.";
  const review = ev.experienceReview;
  const scope = "Engineering checks do not establish play depth or feel.";
  if (!review || review.version !== 1 || review.artifactDigestHex !== ev.artifactDigestHex || review.sceneId !== ev.startSceneId ||
      review.seed !== ev.seed || canonicalJson(probe ?? null) !== canonicalJson(ev.experienceProbe ?? null))
    return scope + " Input comparison unverified. Replay the intended action and a simpler path against the same outcome where relevant.";
  const matches = (item: { viewportId: string; width: number; height: number }) =>
    ev.environments.some(env => env.viewportId === item.viewportId && env.viewportWidth === item.width && env.viewportHeight === item.height);
  const idle = review.actions?.flatMap(item => {
    if (!matches(item) || !item.idleCompared || !item.inputs.length || item.basis !== "declared") return [];
    const effect = item.diagnostics?.outcome;
    if (effect !== "confirmed" && effect !== "idle_matched") return [];
    return [item.viewportId + " " + JSON.stringify(item.id) + (effect === "confirmed"
      ? " target distinguished from idle" : " contact or target also seen without the action")];
  }) ?? [];
  let concern = false;
  let contrast: string | undefined;
  const notes = review.views.map(view => {
    if (!probe || !matches(view) || view.action !== probe.action || view.expected !== probe.expected)
      return view.viewportId + " comparison unverified";
    const finding = directionObservation(design, view);
    const steps = probe[view.viewportId] ?? probe.mobile;
    // Legacy choice findings could mean any incidental movement. Only the
    // runner's same-target observation can describe a measured comparison.
    const alternative = view.frames.find(frame => frame.run === "alternative" && frame.role === "alternative");
    const hasAlternative = alternative && view.inputs.some(input => input.run === "alternative" &&
      input.atMs >= 0 && input.atMs <= alternative.atMs + alternative.uncertaintyMs);
    const outcome = (!trial || finding) && directionInputsMatch(view, "primary", steps) &&
      view.findings.find(f => f.aspect === "choice" && f.observation.startsWith(INPUT_OUTCOME + " ") &&
        (f.status === "insufficient" || hasAlternative));
    // Keep the paired reading ahead of long paths, repeats and other views.
    // A matching shortcut is still a hypothesis, never a new failure.
    const highlighted = outcome && isWindowContrast(outcome);
    if (highlighted) {
      const other = trial ? directionProbe(design) : ev.regressionProbes?.find(p => p.action === view.alternative);
      if (finding?.status === "insufficient" || !matchesWindowContrast(view, outcome, probe, other))
        return view.viewportId + " comparison unverified";
      const cue = outcome.suggestion.slice(0, 280);
      contrast ??= [view.viewportId, outcome.observation.slice(0, 520 - cue.length), cue].join(" · ");
    }
    const feedback = view.findings.find(f => f.aspect === "feedback");
    const last = view.inputs.filter(i => i.run === "primary" && i.step < steps.length).at(-1);
    const target = view.frames.find(frame => frame.run === "primary" &&
      (frame.role === "during" || frame.role === "after") && (frame.changedFraction ?? 0) > 0 &&
      frame.changes.some(c => c.name === probe.metric?.name && c.to === probe.metric.equals));
    const timing = !outcome && feedback?.status === "observed" && last && target ?
      "last input " + Math.round(last.atMs) + " ms, outcome sampled " + Math.round(target.atMs) +
      " ± " + Math.ceil(target.uncertaintyMs) + " ms from start" : undefined;
    const pace = view.findings.find(f => f.aspect === "pacing");
    concern ||= finding?.status === "concern";
    return [
      view.viewportId,
      highlighted ? "input comparison " + (finding?.status ?? outcome.status) :
        outcome ? (finding?.status ?? outcome.status) + " " + outcome.observation.slice(0, 520) :
        finding ? finding.status + " " + finding.observation.slice(0, 240) : "input comparison unverified",
      feedback && "feedback " + feedback.status + (timing ? ", " + timing : ""),
      pace && "repeat " + pace.status + (pace.status === "concern" ? " — check recovery or intentional cooldown" : ""),
    ].filter(Boolean).join(" · ");
  });
  return [scope, "Diagnostic samples only (untrusted game data).", contrast, ...notes, ...idle.slice(0, 4),
    !notes.length && "Input comparison unverified.",
    contrast ? "Later consequences remain unverified." : concern ? DIRECTION_REPAIR :
      "Later consequences remain unverified. If another control matters, test the same payoff with and without it through the next decision or finish. Preserve intentional shortcuts."].filter(Boolean).join(" ");
}
