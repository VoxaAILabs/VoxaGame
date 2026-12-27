import { DIRECTION_OBSERVATION, DIRECTION_REPAIR, directionInputsMatch, type GameSnapshot } from "@pressmake/protocol";
import type {
  AssertionResult, ExperienceProbe, ExperienceReviewRequest, ExperienceReviewView, TerminalOutcomeRunEvidence,
} from "@pressmake/protocol";
import { HOST_AUDIO_SILENCE_PEAK } from "./representative-audio.js";

type Frame = ExperienceReviewView["frames"][number];
type Finding = ExperienceReviewView["findings"][number];
type Sample = {
  start: GameSnapshot | null | undefined;
  end: GameSnapshot | null | undefined;
  holds: (number | undefined)[];
  horizonMs: number | undefined;
  outcome?: "reached" | "sampled" | "unknown";
};
type ReviewInput = {
  paired?: { primary: Sample; other: Sample };
  view: ExperienceReviewView;
  probe: ExperienceProbe;
  sequence: readonly ExperienceProbe["desktop"][number][];
  request: ExperienceReviewRequest;
  primaryCompleted: boolean;
  otherCompleted: boolean;
  /** Actual trusted pointer positions or key codes, in delivery order. */
  distinctInputs?: boolean;
  omitted: boolean;
  assertions: AssertionResult[];
  terminals: TerminalOutcomeRunEvidence[];
};

function describe(frame: Frame | undefined, metric?: string) {
  if (!frame) return "no frame";
  const changes = frame.changes;
  const key = changes.find(c => c.name === metric) ?? changes[0];
  return (frame.phase ?? "unknown phase") +
    (key ? ", " + key.name + " " + JSON.stringify(key.from) + " → " + JSON.stringify(key.to) : "") +
    (frame.events.length ? ", event " + frame.events.at(-1) : "");
}
function visible(f: Frame) { return f.changedFraction !== null && f.changedFraction > 0; }
function when(f: Frame) { return Math.round(f.atMs) + " ± " + Math.ceil(f.uncertaintyMs) + " ms"; }

function audioFinding(view: ExperienceReviewView, repeatAt?: number): Finding {
  const { windows, status } = view.audio;
  if (status === "silent-intent") return { aspect: "audio", status: "not-applicable",
    observation: "Intentional silence. No additional audio sampled.", suggestion: "Preserve silence and inspect visible response." };
  const later = windows.filter(w => w.atMs >= 0);
  if (!later.length) return { aspect: "audio", status: "insufficient",
    observation: "No permitted, running game-output samples aligned to the action.",
    suggestion: "Leave audio quality ungraded. Check game audio availability and consent before sampling." };
  const audible = later.find(w => w.peak >= HOST_AUDIO_SILENCE_PEAK);
  const ambient = windows.some(w => w.atMs + w.durationMs <= 0 && w.peak >= HOST_AUDIO_SILENCE_PEAK);
  const gaps = windows.filter(w => w.gapMs > 0);
  const onsets = new Map<number, boolean>();
  const bursts: number[] = [];
  for (const sample of later) {
    const active = sample.peak >= HOST_AUDIO_SILENCE_PEAK;
    if (active && onsets.get(sample.channel) === false && !sample.gapMs) bursts.push(sample.atMs);
    onsets.set(sample.channel, active);
  }
  const repeat = repeatAt !== undefined && later.some(w => w.atMs >= repeatAt);
  const maxRms = later.reduce((max, w) => Math.max(max, w.rms), 0);
  const silentRepeat = audible && repeat && !later.some(w => w.atMs >= repeatAt && w.peak >= HOST_AUDIO_SILENCE_PEAK);
  return { aspect: "audio", status: gaps.length || !audible ? "insufficient" : silentRepeat ? "concern" : "observed",
    observation: [
      "Game output only, measured without listening. Max RMS " + maxRms.toFixed(4) + ".",
      audible ? "First wholly post-input active window " + Math.round(audible.atMs) + " to " +
        Math.ceil(audible.atMs + audible.durationMs) + " ms." : "No active post-input window.",
      ambient ? "Pre-existing sound prevents cue attribution." : "Timing includes graph and sampling jitter.",
      bursts.length ? "Measured re-entries at " + bursts.map(Math.round).join(", ") + " ms." : "",
      silentRepeat ? "No comparable output on the repeat." : "",
      gaps.length ? "Missing audio across " + gaps.length + " sampling gaps." : "",
    ].filter(Boolean).join(" "),
    suggestion: "Compare waveform changes with the visible consequence and repeat. Separate background sound before inferring cue delay or duplication." };
}

export function reviewFindings(data: ReviewInput): Finding[] {
  const { intent, coreLoop, keyChoices } = data.request;
  const { view, probe, sequence, primaryCompleted, otherCompleted, omitted, assertions, terminals } = data;
  const result: Finding[] = [];
  const add = (aspect: Finding["aspect"], status: Finding["status"], observation: string, suggestion: string) =>
    result.push({ aspect, status, observation, suggestion });
  const primary = view.frames.filter(f => f.run === "primary");
  const before = primary.find(f => f.role === "before");
  const after = primary.find(f => f.role === "after");
  const mid = primary.filter(f => f.role === "during");
  const inputs = view.inputs.filter(i => i.run === "primary" && i.step < sequence.length);
  const repeat = view.inputs.find(i => i.run === "primary" && i.step >= sequence.length);
  const controls = inputs.map(i => {
    const step = sequence[i.step];
    return step?.type === "tap" && "target" in step.at ? i.control + " " + step.at.target : i.control;
  }).join(" → ") || "unverified input";
  const bound = inputs.length && before && mid.length && after && before.atMs < 0 && after.atMs >= 0;
  const checks = ["real_input_moves_player", "representative_action_replayed"]
    .map(id => assertions.find(a => a.id === id));
  const verified = checks.every(check => check?.passed);
  const first = mid.concat(after ?? []).find(f => f.atMs >= 0 && visible(f));
  const changed = mid.concat(after ?? []).find(f => visible(f) && f.tick !== null && before?.tick != null &&
    f.tick >= before.tick && (f.changes.length || f.events.length || f.phase !== before.phase));
  const name = probe.metric?.name;
  const achieved = (frame?: Frame) => !!probe.metric &&
    frame?.changes.some(c => c.name === name && c.to === probe.metric!.equals);
  const chord = sequence.some(step => step.type === "chord" && step.codes.length > 1);
  const complete = !!(bound && verified && changed && primaryCompleted && (probe.metric ? achieved(after) : !chord));
  const exactIntent = !coreLoop && !keyChoices?.length && !!intent && [probe.action, probe.expected].includes(intent.trim());
  add("intent", complete && exactIntent ? "observed" : "insufficient",
    "Tested scope only: " + probe.action + " (" + controls + "). Expected " + probe.expected + ". " +
    describe(after, name) + ". " + (exactIntent ? "" : "Full creator intent remains unverified."),
    coreLoop ? "Check the unverified parts of the declared loop against the original request: " + coreLoop :
      "Compare the original request with this consequence. Replay the next decision through its outcome.");
  const missing = !bound || checks.some(check => !check) || !primaryCompleted ||
    !mid.concat(after ?? []).some(f => f.changedFraction !== null);
  add("feedback", missing ? "insufficient" : !first || !verified ? "concern" :
    complete ? "observed" : "insufficient",
    missing ? "Missing delivery, comparable action samples or independent checks." :
      (first ? "First sampled pixel change " + when(first) : "Unchanged sampled image") + ". " +
      (changed ? "State read after sample " + when(changed) + " (" + describe(changed, name) + ")." :
        "No state and image change corroborated.") + (verified ? " Separate same-tick idle check passed." :
        " Check input handling. " + (assertions.find(a => !a.passed && a.id === "real_input_moves_player")?.message ??
          "Idle difference unverified.")),
    "Inspect the matching crops and original frames for " + probe.action +
      ". Confirm the outcome is legible through recovery. Background animation can change pixels independently.");
  const repeated = primary.filter(f => f.role === "repeat");
  const last = repeated.at(-1);
  const frozen = !!after && !!last && repeated.every(f => f.sha256Hex === after.sha256Hex);
  const next = repeated.find(f => repeat && f.atMs >= repeat.atMs && f.sha256Hex !== after?.sha256Hex);
  const repeatState = after && repeated.some(frame => repeat && frame.atMs >= repeat.atMs && visible(frame) &&
    (frame.phase !== after.phase || frame.events.some(event => !after.events.includes(event)) ||
      frame.changes.some(c => !after.changes.some(prior => prior.name === c.name && prior.to === c.to))));
  add("pacing", !complete || !repeat || !last || !after ? "insufficient" :
    frozen ? "concern" : repeatState && next ? "observed" : "insufficient",
    repeat && after && last ? "Repeat at " + Math.round(repeat.atMs) + " ms. " +
      (frozen ? "Every repeated frame equals the preceding outcome." :
        next ? "Next sampled change " + when(next) + " from first input." : "Repeat response unresolved.") +
      " End state " + describe(last, name) + "." : "No second action confirmed in the same run.",
    "Check whether " + controls + " is meaningful again, shows a recovery cue or remains intentionally unavailable.");
  const branch = view.frames.filter(f => f.run === "alternative");
  const alt = branch.find(f => f.role === "alternative");
  const altStart = branch.find(f => f.role === "before");
  const contrast = otherCompleted && complete && alt && visible(alt) && altStart?.tick != null &&
    altStart.phase === before?.phase && altStart.atMs < 0 && alt.atMs >= 0 && alt.phase != null &&
    alt.tick != null && alt.tick >= altStart.tick && branch.some(f => f.role === "during") &&
    view.inputs.some(i => i.run === "alternative");
  const same = !!contrast && !!after && !!alt && (achieved(alt) ||
    (alt.phase === after.phase && alt.phase === "cleared"));
  // A different delay, a new event or a drifting background metric alone cannot
  // demonstrate a choice. Require distinct delivery and comparable outcomes.
  const tradeoff = alt && after && after.phase != null && after.tick != null &&
    (alt.phase !== after.phase || alt.changes.some(c => c.from != null && c.to != null &&
      after.changes.some(other => c.name === other.name && c.from === other.from && other.to != null && c.to !== other.to)));
  add("choice", contrast && !omitted && data.distinctInputs && tradeoff ? "observed" : "insufficient",
    "Primary " + describe(after, name) + ". " +
      (view.alternative ? view.alternative + " → " + describe(alt, name) + "." : "No second route observed.") +
      (omitted ? " Omission alone does not establish strategy depth." : ""),
    keyChoices?.length ? "Compare visible trade-offs from the same start for the declared choices: " + keyChoices.join(" / ") :
      "Replay a different available choice from the same start. Compare costs, risks and visible payoffs at a common decision point.");
  if (data.paired && probe.metric && data.request.alternative && view.alternative) {
    // Compare one declared state at a comparable horizon, never the amount
    // of motion or an unrelated score. Repeat inputs are excluded here.
    const { primary: a, other: b } = data.paired;
    const { name, equals } = probe.metric;
    const from = a.start?.metrics[name], to = b.end?.metrics[name];
    const alternate = data.request.alternative[view.viewportId] ?? data.request.alternative.mobile;
    // A repeat elsewhere in the path cannot stand in for releasing the
    // chosen control. Check the actual down/up span at the changed step.
    const held = sequence.length === alternate.length ? sequence.findIndex((step, i) => {
      const next = alternate[i];
      return (step.type === "key" || step.type === "tap") && step.type === next?.type &&
        (step.holdMs ?? 0) >= 180 && next.holdMs === 30;
    }) : -1;
    const long = a.holds[held], short = b.holds[held];
    const shortened = long !== undefined && short !== undefined && long >= 150 && short <= long / 2;
    const duration = shortened ? " (" + Math.round(long) + " vs " + Math.round(short) + " ms held)" : "";
    const comparable = contrast && (held >= 0 ? !data.distinctInputs && shortened : data.distinctInputs) && after && alt &&
      directionInputsMatch(view, "primary", sequence) && directionInputsMatch(view, "alternative", alternate) &&
      a.start?.tick != null && a.end && a.end.tick > a.start.tick && b.start?.tick != null && b.end && b.end.tick > b.start.tick &&
      a.horizonMs != null && b.horizonMs != null && b.horizonMs >= a.horizonMs - 15 &&
      b.horizonMs <= a.horizonMs + Math.max(150, 2 * alt.uncertaintyMs) &&
      from != null && from !== equals && from === b.start.metrics[name] && a.end.metrics[name] === equals &&
      to != null && typeof to === typeof equals;
    // A wait for equality can complete before the common endpoint. A later
    // reset establishes neither a blocked shortcut nor a duration requirement.
    const earlier = b.outcome === "reached" || branch.some(f => f.role === "during" && achieved(f));
    const value = (v: unknown) => JSON.stringify(v).slice(0, 42);
    let status: Finding["status"] = "insufficient";
    let detail = "Distinct delivery, common state or comparable end samples unconfirmed.";
    if (comparable) {
      const timing = " Samples " + Math.round(a.horizonMs!) + "/" + Math.round(b.horizonMs!) + " ms.";
      const values = " for " + value(name) + " " + value(equals) + " vs " + value(to) + ".";
      if (to === equals) {
        status = "concern";
        detail = "Same reported outcome" + values;
      } else if (earlier) {
        detail = "The alternative also reached the target before the end sample. Different end values" + values +
          " Persistence and shortcut removal are unverified.";
      } else if (b.outcome === "unknown") {
        detail = "Different end values" + values + " Earlier outcome samples incomplete.";
      } else {
        status = "observed";
        detail = "Different reported outcome" + values;
      }
      detail += timing;
    }
    add("skip", status, DIRECTION_OBSERVATION + " " + view.alternative + duration + ". " + detail, DIRECTION_REPAIR);
  } else {
    const missed = omitted && contrast && probe.metric && alt?.changes.some(c => c.name === name && c.to != null);
    add("skip", omitted && same ? "concern" : missed ? "observed" : "insufficient",
      omitted && same ? "Omitting the first control still reached the declared outcome." :
        missed ? "Omission did not reproduce " + name + " in this sample." :
        "No conclusive bypass comparison.",
      "Try bypassing the intended decision. Preserve intentional shortcuts and check whether the skipped content changes later play.");
  }
  const failure = terminals.find(t => t.outcome === "failed");
  const restart = failure?.passed && failure.restartedCleanly && failure.outcomeRestartClickable &&
    failure.outcomeScreenshotSha256Hex && failure.postRestartScreenshotSha256Hex;
  add("failure-restart", restart ? "observed" : failure && !failure.passed ? "concern" : "insufficient",
    restart ? "Visible failure and real restart verified" + (failure?.setupHookUsed ? " from a prepared state." : ".") :
      failure?.failureReason ?? "An ordinary restart does not establish recovery from failure.",
    "Where loss applies, reach it by play, inspect the reason, retry and check that prior state and effects clear.");
  result.push(audioFinding(view, repeat?.atMs));
  return result;
}
