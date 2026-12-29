import { DIRECTION_OBSERVATION, DIRECTION_REPAIR, INPUT_OUTCOME, WINDOW_CONTRAST, directionInputsMatch, type GameSnapshot } from "@pressmake/protocol";
import type {
  AssertionResult, ExperienceProbe, ExperienceReviewRequest, ExperienceReviewView, TerminalOutcomeRunEvidence,
} from "@pressmake/protocol";
import { HOST_AUDIO_SILENCE_PEAK } from "./representative-audio.js";
import { isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey } from "./core-assertions.js";

type Frame = ExperienceReviewView["frames"][number];
type Finding = ExperienceReviewView["findings"][number];
type Sample = {
  start: GameSnapshot | null | undefined;
  end: GameSnapshot | null | undefined;
  holds: (number | undefined)[];
  horizonMs: number | undefined;
  delivered: boolean;
  repeat?: GameSnapshot | null | undefined;
  outcome?: "reached" | "sampled" | "unknown";
};
type ReviewInput = {
  primary?: Sample;
  alternate?: { sample: Sample; probe: ExperienceProbe };
  view: ExperienceReviewView;
  probe: ExperienceProbe;
  sequence: readonly ExperienceProbe["desktop"][number][];
  request: ExperienceReviewRequest;
  primaryCompleted: boolean;
  otherCompleted: boolean;
  /** Trusted controls and pointer endpoints in delivery order, including releases. */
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

// Stay conservative about ambiguous names. A resource mentioned in a
// presentation key (e.g. batteryGlow) does not make that key a resource.
const strategyTerms = new Set([
  "battery", "energy", "charge", "fuel", "power", "health", "hp", "lives", "shield", "stamina", "mana", "ammo",
  "resource", "reserve", "budget", "balance", "coin", "cash", "gold", "cost", "risk", "danger", "threat", "alert",
  "heat", "damage", "safety", "move", "turn", "option", "choice", "unit", "slot", "card", "key", "boost", "undo",
  "tool", "supply", "token",
]);
const presentationOrClock = /time|clock|elapsed|tick|frame|countdown|passive|auto|anim|decor|particle|render|audio|visual|cosmetic|idle|pulse|blink|glow|opacity|offset|tween|vfx/i;

// Only the author's additional postcondition can nominate a cost or option.
function strategyState(probe: ExperienceProbe, a: Sample, b: Sample) {
  const key = probe.finalState?.name;
  if (!key || key === probe.metric?.name || isClockMetricKey(key) || isFrameTimingKey(key) || presentationOrClock.test(key) ||
      !a.start || !b.start || !a.end || !b.end) return;
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z]+/);
  if (!words.some(word => strategyTerms.has(word) || strategyTerms.has(word.replace(/s$/, "")))) return;
  const initial = a.start.metrics[key], primary = a.end.metrics[key], alternative = b.end.metrics[key];
  if (![a.start, b.start, a.end, b.end].every(s => Object.hasOwn(s.metrics, key)) ||
      initial == null || initial !== b.start.metrics[key] || typeof initial !== typeof primary ||
      typeof initial !== typeof alternative || typeof initial !== typeof probe.finalState!.equals || primary === alternative) return;
  // Equal score and cost at the start are not sufficient if, for example,
  // the board was reset to a different level. Ignore unrelated clock drift.
  const left = a.start.metrics, right = b.start.metrics;
  for (const name of new Set([...Object.keys(left), ...Object.keys(right)])) {
    if (left[name] !== right[name] && !isClockMetricKey(name) && !isFrameTimingKey(name) && !presentationOrClock.test(name)) return;
  }
  const values = JSON.stringify(key) + " primary " + JSON.stringify(primary) + " vs alternative " + JSON.stringify(alternative);
  // Never truncate a value into an apparent different reading.
  if (values.length <= 180) return values + ".";
}

// The repeat is a later observation on the primary path only. Show a few
// discrete readings, never use them to decide which path succeeded.
function followUp(sample: Sample, metric: string, finalState?: string) {
  const { start, end, repeat } = sample;
  if (!repeat || !start || !end || repeat.tick <= end.tick || repeat.seed !== start.seed ||
      repeat.sceneId !== start.sceneId) return "";
  const changes = Object.keys(repeat.metrics).flatMap(key => {
    const from = start.metrics[key], to = repeat.metrics[key];
    if (key === metric || key === finalState || key.length > 48 || /^audio/i.test(key) || isClockMetricKey(key) || isFrameTimingKey(key) ||
        !Object.hasOwn(start.metrics, key) || from === to || typeof from !== typeof to ||
        !(typeof from === "boolean" || Number.isSafeInteger(from) && Number.isSafeInteger(to))) return [];
    return [JSON.stringify(key) + " " + from + "→" + to];
  }).slice(0, 3);
  return " Primary repeated (unpaired, " + repeat.phase + ", tick " + repeat.tick + ")" +
    (changes.length ? " " + changes.join(", ") : "") + ".";
}

function controlPath(view: ExperienceReviewView, run: "primary" | "alternative", path: ReviewInput["sequence"]) {
  return path.flatMap((step, i) => {
    if (step.type === "wait") return [];
    const keys = view.inputs.filter(input => input.run === run && input.step === i).map(input => input.control);
    return [keys.join("+") + (step.type === "drag" ? " drag" : "")];
  }).join(" → ").slice(0, 96);
}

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

export function reviewFindings(data: ReviewInput, includeContrast = true): Finding[] {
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
  const value = (v: unknown) => JSON.stringify(v).slice(0, 42);
  const firstPath = controlPath(view, "primary", sequence);
  const active = data.primary;
  const scoped = complete && active?.delivered && name && directionInputsMatch(view, "primary", sequence);
  const later = scoped ? followUp(active, name, probe.finalState?.name) : "";
  let state: string | undefined;
  let comparison: Finding["status"] = "insufficient";
  let detail = "Distinct delivery, common state or comparable end samples unconfirmed.";
  let routes = scoped ? firstPath + " reached " + value(name) + " " + value(probe.metric!.equals) +
    " (independent same-tick idle check passed)." : "Primary result unverified.";
  let duration = "";
  if (active && data.alternate && probe.metric && view.alternative) {
    // Compare one declared state at a comparable horizon, never the amount
    // of motion or an unrelated score. Repeat inputs are excluded here.
    const a = active, b = data.alternate.sample;
    const { name, equals } = probe.metric;
    const from = a.start?.metrics[name], to = b.end?.metrics[name];
    const alternate = data.alternate.probe[view.viewportId] ?? data.alternate.probe.mobile;
    // A repeat elsewhere in the path cannot stand in for releasing the
    // chosen control. Check the actual down/up span at the changed step.
    // A released-input wait may occur on only one path. Match the ordinal
    // of the control but read its measured span at the original step index.
    const gestures = (path: ReviewInput["sequence"]) => path.flatMap((step, i) =>
      step.type === "wait" ? [] : [{ step, i }]);
    const main = gestures(sequence), other = gestures(alternate);
    const held = main.length === other.length ? main.findIndex(({ step }, i) => {
      const next = other[i]?.step;
      return (step.type === "key" || step.type === "tap") && step.type === next?.type &&
        step.holdMs !== undefined && step.holdMs >= 180 && (next.holdMs ?? Infinity) <= step.holdMs / 2;
    }) : -1;
    const long = a.holds[main[held]?.i ?? -1], short = b.holds[other[held]?.i ?? -1];
    const shortened = long !== undefined && short !== undefined && long >= 150 && short <= long / 2;
    duration = shortened && !data.distinctInputs ? " (" + Math.round(long) + " vs " + Math.round(short) + " ms held)" : "";
    const different = data.request.alternative && held >= 0 ? !data.distinctInputs && shortened : data.distinctInputs || shortened;
    const comparable = contrast && a.delivered && b.delivered && different && after && alt &&
      directionInputsMatch(view, "primary", sequence) && directionInputsMatch(view, "alternative", alternate) &&
      a.start?.phase === "playing" && b.start?.phase === "playing" && a.end && b.end &&
      [a.end, b.start, b.end].every(s => s.seed === a.start!.seed && s.sceneId === a.start!.sceneId) &&
      a.end.tick > a.start.tick && b.end.tick > b.start.tick &&
      a.horizonMs != null && b.horizonMs != null && b.horizonMs >= a.horizonMs - 15 &&
      b.horizonMs <= a.horizonMs + Math.max(150, 2 * alt.uncertaintyMs) &&
      !isClockMetricKey(name) && !isFrameTimingKey(name) && !isNonDeterministicAudioAmplitudeKey(name) &&
      from != null && from !== equals && from === b.start.metrics[name] && a.end.metrics[name] === equals &&
      to != null && typeof from === typeof equals && typeof to === typeof equals;
    // A wait for equality can complete before the common endpoint. A later
    // reset establishes neither a blocked shortcut nor a duration requirement.
    const earlier = b.outcome === "reached" || branch.some(achieved);
    if (comparable) {
      routes = duration ? firstPath + " only" + duration + "." :
        firstPath + " vs " + controlPath(view, "alternative", alternate) + ".";
      const timing = " Samples " + Math.round(a.horizonMs!) + "/" + Math.round(b.horizonMs!) + " ms after first input.";
      const values = " for " + value(name) + " " + value(equals) + " vs " + value(to) + ".";
      if (to === equals) {
        comparison = "concern";
        detail = "Same reported outcome" + values;
        if (includeContrast) state = strategyState(probe, a, b);
      } else if (earlier) {
        detail = "The alternative also reached the target before the end sample. Different end values" + values +
          " Persistence and shortcut removal are unverified.";
      } else if (b.outcome !== "sampled") {
        detail = "Different end values" + values + " Earlier outcome samples incomplete.";
      } else {
        comparison = "observed";
        detail = "Different reported outcome" + values;
      }
      detail += timing;
    }
  }
  // Matching a target is neutral for open play and ordinary regressions.
  // Only the existing explicit hypothesis or omission can raise a skip concern.
  add("choice", comparison === "concern" ? "observed" : comparison,
    state ? WINDOW_CONTRAST + state + " " + detail + " " + routes :
      INPUT_OUTCOME + " " + routes + " " + (view.alternative ? detail : "No second input path verified.") + later,
    state ? "Check the " + JSON.stringify(probe.finalState!.name) + " cue in the normal play view on " + firstPath +
      " through recovery. Preserve intentional shortcuts." :
      "Check the next decision or final result where relevant. Preserve intentional shortcuts." +
      (keyChoices?.length ? " Compare " + keyChoices.join(" / ") : ""));
  if (data.request.alternative && view.alternative) {
    add("skip", comparison, DIRECTION_OBSERVATION + " " + view.alternative + duration + ". " + detail, DIRECTION_REPAIR);
  } else {
    add("skip", omitted ? comparison : "insufficient",
      omitted ? "Omit the first control. " + detail : "No conclusive bypass comparison.",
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
