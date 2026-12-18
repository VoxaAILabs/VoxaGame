import type { AiRepairFeedback } from "@pressmake/protocol";

// Local-only triage. Every value that can leave the author is selected from
// host constants. Never send identifiers, paths, literals, logs or images.
const symptoms = [
  ["input-missing", /(?:input|keydown|pointerdown|touchstart) (?:missing|not (?:received|delivered)|blocked)|未收到输入/i],
  ["input-delivered", /(?:input|keydown|pointerdown|touchstart) (?:received|delivered|fired)|输入已送达/i],
  ["state-stalled", /state (?:unchanged|did not change|stalled)|no state change|状态未(?:改变|变化)/i],
  ["state-changed", /state (?:changed|advanced)|状态已变化/i],
  ["frame-stalled", /(?:frame|canvas|pixels?) (?:unchanged|frozen|blank)|no visible (?:change|feedback)|画面未变化/i],
  ["frame-slow", /(?:frame time|frame budget|frame interval).{0,24}(?:slow|exceed|over)|帧耗时超限/i],
  ["asset-missing", /failed to load (?:asset|texture)|missing (?:texture|asset)|资源加载失败/i],
  ["contact-missing", /(?:contact|collision) (?:not detected|missing)|未检测到碰撞/i],
  ["startup-error", /(?:TypeError|ReferenceError):|unhandled (?:exception|rejection)/i],
] as const;

interface Observation {
  id: number;
  device: "desktop" | "mobile" | "unspecified";
  symptom: typeof symptoms[number][0] | "runtime-error";
}

export interface RepairDiagnosis {
  local?: string;
  observations: Observation[];
}

function compilerCheck(message: string): string | undefined {
  const code = message.match(/\bTS(2322|2345|2307|2532|18048|18047|1005|1128)\b/)?.[1];
  if (code === "2307") return "TS2307: Verify the local import path, case, extension and declared dependency. Do not install anything.";
  if (code === "2532" || code === "18048" || code === "18047") {
    return "Narrow the possibly absent value at the access site. Check initialization before the first read.";
  }
  if (code === "1005" || code === "1128") return "Fix the earliest syntax error and the preceding delimiter, then recompile before changing downstream types.";
  if (!code) return;
  const types = /[Tt]ype '(string|number|boolean|null|undefined|unknown)(\[\])?' is not assignable to (?:parameter of )?type '(string|number|boolean|null|undefined|unknown)(\[\])?'/.exec(message);
  if (!types) return "TS" + code + ": Compare the reported source and target types at the first assignment or call before casting.";
  const [, actual, array, expected, targetArray] = types;
  const relation = "TS" + code + ": " + actual + (array ?? "") + " -> " + expected + (targetArray ?? "") + ". ";
  if (array !== targetArray) return relation + "Check whether this slot expects a collection or an individual element.";
  if (actual === "undefined" || actual === "null" || actual === "unknown") {
    return relation + "Narrow before use or handle the absent value at the boundary. Do not mask it with a non-null assertion.";
  }
  if (expected === "number" && actual === "string") {
    return relation + "Check parsing at the input boundary and validate finite numeric values before updating state.";
  }
  if (actual === "boolean" && expected === "string") {
    return relation + "Check whether a flag was supplied instead of a label. Keep the flag separate from its display text.";
  }
  return relation + "Trace the producer and reconcile its contract with the receiver.";
}

export function diagnoseRepair(feedback: AiRepairFeedback): RepairDiagnosis {
  const observations: Observation[] = [];
  const hints = new Set<string>();
  for (const raw of [feedback.summary, ...feedback.details.slice(0, 32)]) {
    const text = raw.slice(0, 4000);
    const check = compilerCheck(text);
    if (check) hints.add(check);
    if (feedback.stage !== "playtest") continue;
    const mobile = /\bmobile\b|手机/i.test(text);
    const desktop = /\bdesktop\b|桌面/i.test(text);
    const device = mobile === desktop ? "unspecified" : mobile ? "mobile" : "desktop";
    for (const [symptom, pattern] of symptoms) {
      if (observations.length < 8 && pattern.test(text) && !observations.some(o => o.device === device && o.symptom === symptom)) {
        observations.push({ id: observations.length + 1, device, symptom });
      }
    }
  }
  if (hints.size) return { local: [...hints].slice(0, 3).join("\n"), observations: [] };
  const observed = observations.map(o => o.symptom);
  const together = (a: Observation["symptom"], b: Observation["symptom"]) =>
    observations.some(o => o.symptom === a && observations.some(row => row.device === o.device && row.symptom === b));
  if (together("input-delivered", "state-stalled")) {
    hints.add("Trace the received input through the action binding and the next simulation update. Compare state before and after that update.");
  }
  if (together("state-changed", "frame-stalled")) {
    hints.add("Compare the updated state with the rendered transform and the next presented frame. Check camera and layer visibility.");
  }
  if (observed.includes("frame-slow")) hints.add("Measure the frame interval across the reported transition and compare it with the simulation step.");
  if (observed.includes("input-missing")) hints.add("Check focus, pointer capture and event delivery before editing simulation code.");
  if (observed.includes("asset-missing")) hints.add("Verify the asset manifest, local path and load completion before the first affected frame.");
  const conflicting = together("input-delivered", "input-missing") || together("state-changed", "state-stalled");
  if (conflicting) hints.add("Conflicting observations on one device. Repeat the same action at a fixed tick before inferring a cause.");
  // Current private repairs carry an explicit host result, including null.
  // Free-form errors may suggest local checks, never an extra model call.
  if (feedback.replayComparison !== undefined) {
    observations.length = 0;
    const pair = feedback.replayComparison;
    if (feedback.stage === "playtest" && pair && !conflicting) {
      const add = (device: Observation["device"], symptom: Observation["symptom"]) =>
        observations.push({ id: observations.length + 1, device, symptom });
      if (pair.missingAsset) add(pair.stalled, "asset-missing");
      if (pair.runtimeError) add(pair.stalled, "runtime-error");
      add(pair.stalled, "state-stalled");
      add(pair.stalled === "desktop" ? "mobile" : "desktop", "state-changed");
      hints.add("Repeat the same action on both viewports. Only " + pair.stalled +
        " showed no divergence from idle at matched post-input ticks.");
    }
  }
  return { observations: conflicting ? [] : observations, ...(hints.size ? { local: [...hints].join("\n") } : {}) };
}

function isFailure(o: Observation) {
  return o.symptom !== "input-delivered" && o.symptom !== "state-changed";
}

function comparison(cause: Observation, effect: Observation, control: Observation) {
  return cause.device !== "unspecified" && control.device !== "unspecified" &&
    cause.device === effect.device && cause.device !== control.device &&
    cause.symptom !== effect.symptom && isFailure(cause) &&
    ((effect.symptom === "input-missing" && control.symptom === "input-delivered") ||
     (effect.symptom === "state-stalled" && control.symptom === "state-changed"));
}

// Only ambiguous multi-symptom cases with a comparative control merit a
// consultation. A compiler code, a single cause or one viewport is insufficient.
export function diagnosticTask(diagnosis: RepairDiagnosis): string | undefined {
  const { observations } = diagnosis;
  const comparable = observations.filter(o => o.device !== "unspecified");
  // If only one hypothesis fits, selection cannot add information.
  if (!comparable.some(effect => comparable.some(control =>
      comparable.filter(cause => comparison(cause, effect, control)).length > 1))) return;
  return JSON.stringify({ observations: comparable });
}

export const diagnosisInstructions = [
  "Propose one falsifiable explanation of the reported failure. Use only the supplied observations, which need independent verification.",
  "Return only JSON with integer fields cause, effect, control referencing different observation IDs.",
  "Cause is a failure on the same device. Pair an input-missing or state-stalled effect with an input-delivered or state-changed control on the other device.",
  "If the evidence cannot support this comparison return null. Do not use tools.",
].join(" ");

export function readAdvice(text: string, diagnosis: RepairDiagnosis): string | undefined {
  if (text.length > 256) return;
  try {
    const reply = JSON.parse(text);
    if (!reply || typeof reply !== "object" || Array.isArray(reply) ||
        Object.keys(reply).sort().join(",") !== "cause,control,effect") return;
    const [cause, effect, control] = [reply.cause, reply.effect, reply.control]
      .map(id => diagnosis.observations.find(o => o.id === id && o.device !== "unspecified"));
    if (!cause || !effect || !control || !comparison(cause, effect, control)) return;
    const intervention = cause.symptom === "frame-slow"
      ? "Compare a fixed-step replay against the observed frame cadence without changing input."
      : cause.symptom === "asset-missing"
        ? "Compare the first failing tick with a run where the existing local asset is ready before the same action."
        : "Capture the first failing tick and the preceding transition in the same run.";
    return [
      "Unverified diagnostic hypothesis on " + cause.device + ": " + cause.symptom + " may explain " + effect.symptom + ".",
      "Replay the same action and seed on " + control.device + " (reported " + control.symptom + ") and " + cause.device + ".",
      intervention,
      "Record both signals at the same tick. Reject this explanation if " + effect.symptom +
        " persists without " + cause.symptom + " or occurs earlier. Confirm with a fresh playtest before changing the draft.",
    ].join(" ");
  } catch { return; }
}
