import type { ExperienceProbe, ExperienceReviewView } from "@pressmake/protocol";
import { isClockMetricKey, isFrameTimingKey, isNonDeterministicAudioAmplitudeKey } from "./core-assertions.js";
import { startControlTrace } from "./control-trace.js";
import { replayControls } from "./experience-replay.js";
import type { ReviewSource } from "./experience-review.js";
import type { TerminalProbeSession } from "./terminal-probe.js";
import { mouseButton } from "./timed-input.js";

type Plan = NonNullable<ExperienceProbe["concurrent"]> & { alternate?: string };
type Evidence = NonNullable<ExperienceReviewView["concurrency"]>;
type Run = Evidence["runs"][number];
type Context = { seed: number; startSceneId: string; signal?: AbortSignal };
type Finding = ExperienceReviewView["findings"][number];

// For older designs join *bindings*, not action names or genre keywords. A visible
// key legend must map unambiguously to labelled controls, one of which is the
// declared touch equivalent of the keyboard action. This only proposes a trial.
// Require separate proof that the keyboard equivalent works under the same hold.
export async function mappedControls(session: Pick<TerminalProbeSession, "evaluate">, probe: ExperienceProbe): Promise<Plan | null | undefined> {
  const bindings = await session.evaluate<{ code: string; target: string; id: string }[]>(String.raw`(() => {
    const codes = new Map([["左键","MouseLeft"],["右键","MouseRight"],["中键","MouseMiddle"],
      ["LMB","MouseLeft"],["RMB","MouseRight"],["MMB","MouseMiddle"],
      ["LEFT MOUSE","MouseLeft"],["RIGHT MOUSE","MouseRight"],["MIDDLE MOUSE","MouseMiddle"]]);
    const controls = Array.from(document.querySelectorAll("button[aria-label], [data-pm-action][aria-label]"));
    return Array.from(document.querySelectorAll("kbd")).slice(0,64).flatMap(el => {
      const code = codes.get(el.innerText.trim().toUpperCase());
      if (!code || !el.checkVisibility({opacityProperty:true, visibilityProperty:true}) || !el.getClientRects().length) return [];
      const label = el.nextSibling?.nodeType === 3 && el.nextSibling.textContent.trim();
      const matches = controls.filter(b => label && b.getAttribute("aria-label").trim() === label);
      const control = matches.length === 1 && matches[0];
      return [{code, target:control?.dataset?.pmAction || "", id:control?.id || ""}];
    });
  })()`);
  if (!Array.isArray(bindings) || bindings.length < 2) return;
  const key = probe.desktop[0], tap = probe.mobile[0];
  if (bindings.length !== 2 || probe.desktop.length !== 1 || probe.mobile.length !== 1 ||
      key?.type !== "key" || tap?.type !== "tap" || !("target" in tap.at)) return null;
  const target = tap.at.target;
  const action = bindings.find(b => b.target === target);
  const hold = bindings.find(b => b !== action && b.target !== target);
  const heldMetric = hold?.target || hold?.id;
  if (!action || !hold || action.code === hold.code || !mouseButton(hold.code) || !mouseButton(action.code) ||
      !heldMetric || !/^[\w-]{1,80}$/.test(heldMetric)) return null;
  return { heldCode: hold.code, actionCode: action.code, heldMetric, alternate: key.code, at: { x: 0.5, y: 0.5 } };
}

async function trial(source: ReviewSource, ctx: Context, plan: Plan, effect: string, variant: Run["variant"]): Promise<Run> {
  const session = await source.open("unavailable");
  try {
    await session.navigate(source.url, source.bootTimeoutMs);
    await session.waitForBootReady(source.bootTimeoutMs);
    if ((await session.readSnapshot())?.phase === "menu") await session.triggerRealStart([]);
    const { scope, pointAt } = replayControls({
      signal: ctx.signal, send: session.sendCdp, pause: session.pause,
      readSnapshot: session.readSnapshot, evaluate: session.evaluate,
    }, source.viewport);
    const first = variant === "action" ? [] : [plan.heldCode];
    const second = variant === "held" ? [] : [variant === "alternate" ? plan.alternate! : plan.actionCode];
    if (plan.at) scope.aim(pointAt(plan.at.x, plan.at.y));
    const finishTrace = await startControlTrace(session.evaluate);
    const samples: Run["samples"] = [];
    const sample = async () => {
      scope.signal.throwIfAborted();
      const s = await session.readSnapshot();
      if (!s || s.phase !== "playing" || s.seed !== ctx.seed || s.sceneId !== ctx.startSceneId) {
        throw Error("Concurrent action left the bound playthrough");
      }
      const atMs = await session.evaluate<number>("window.__pmControlTrace.elapsed()");
      const value = (name: string) => Object.hasOwn(s.metrics, name) ? s.metrics[name] ?? null : null;
      samples.push({ atMs, tick: s.tick, held: value(plan.heldMetric), effect: value(effect) });
    };
    try {
      await sample();
      await scope.keys.press(first, scope.signal);
      await session.pause(350);
      await sample();
      await scope.keys.press(second, scope.signal);
      await session.pause(450);
      await sample();
      await scope.release(second);
      await session.pause(180);
      await sample();
    } finally {
      await scope.finish();
    }
    await session.pause(250);
    await sample();
    const events = await finishTrace();
    await session.drainPendingChecks?.();
    if (session.pageErrors.length || session.consoleErrors.length) throw Error("Trial page errors");
    return { variant, codes: [...first, ...second], samples, events };
  } finally {
    await session.close();
  }
}

// Check actual browser delivery at every boundary. Compatibility mouse events
// may be suppressed by preventDefault, so verify the complete pointer stream.
function delivered(run: Run) {
  const { samples, events, codes } = run;
  if (events.some(e => e.type === "blur" || e.type === "pointercancel" ||
      (e.type === "pointerlockchange" && !e.locked)) || samples.length !== 5 ||
      samples.some((s, i) => s.effect == null || s.held == null || !Number.isFinite(s.atMs) ||
        (i && (s.tick <= samples[i-1]!.tick || s.atMs <= samples[i-1]!.atMs)))) return false;
  const edges = events.filter(e => e.type.startsWith("key") || ["pointerdown", "pointermove", "pointerup"].includes(e.type));
  const order = [...codes, ...codes.slice().reverse()];
  const intervals = codes.length === 2 ? [0, 1, 2, 3] : run.variant === "held" ? [0, 3] : [1, 2];
  let mask = 0;
  return edges.length === order.length && edges.every((e, i) => {
    const code = order[i]!, down = i < codes.length, index = intervals[i]!;
    if (e.atMs < samples[index]!.atMs || e.atMs > samples[index+1]!.atMs) return false;
    const mouse = mouseButton(code);
    if (!mouse) return e.type === (down ? "keydown" : "keyup") && e.code === code;
    const previous = mask;
    mask = down ? mask | mouse.mask : mask & ~mouse.mask;
    return e.type === (!previous ? "pointerdown" : mask ? "pointermove" : "pointerup") &&
      e.button === mouse.index && e.buttons === mask;
  });
}

const guidance = "Compare the declared action alone, held control alone and overlap. Check actual action metrics and both release orders. For mouse chords use buttons on pointermove as well as pointerdown/up, or bindMouseButtons. Clear on cancel, blur and lock loss.";
const insufficient = (observation: string): Finding => ({
  aspect: "concurrency", status: "insufficient", observation,
  suggestion: "For a supported pair declare experienceProbe.concurrent with heldCode, actionCode, heldMetric and at for mouse, plus an independent metric.equals. " + guidance,
});

export function compareConcurrent(evidence: Evidence, target: string | number | boolean): Finding {
  const { heldMetric, effectMetric, runs } = evidence;
  const [hold, solo, pair, alternate] = runs;
  if (!hold || !solo || !pair || (evidence.basis === "mapped-controls" && !alternate) ||
      !runs.every(delivered)) return insufficient("Missing trusted overlap, release, advancing ticks or bound gameplay metrics.");
  const initial = hold.samples[0]!;
  const reference = hold.samples[2]!.held;
  // Allow continuous controls to ramp and decay in the same direction as the
  // isolated hold. Discrete control states must match the isolated state exactly.
  const active = (value: Run["samples"][number]["held"]) =>
    typeof value === "number" && typeof initial.held === "number" && typeof reference === "number"
      ? reference !== initial.held && (value - initial.held) / (reference - initial.held) > 0.5
      : reference !== initial.held && value === reference;
  const reached = (run: Run) => run.samples[2]!.effect === target || run.samples[3]!.effect === target;
  const overlap = (run: Run) => run.samples.slice(1,4).every(s => active(s.held)) && !active(run.samples[4]!.held);
  if (runs.some(run => run.samples[0]!.held !== initial.held || run.samples[0]!.effect !== initial.effect ||
      run.samples.slice(0,2).some(s => s.effect === target)) ||
      !overlap(hold) || hold.samples.some(s => s.effect !== initial.effect) ||
      solo.samples.some(s => s.held !== initial.held) || !reached(solo) ||
      (alternate && (!overlap(alternate) || !reached(alternate)))) {
    return insufficient("Independent effects of " + heldMetric + " and " + effectMetric + " or their compatibility were not established.");
  }
  if (!overlap(pair) || (!reached(pair) && pair.samples.some(s => s.effect !== initial.effect))) {
    return insufficient("The held state or timing after partial release was ambiguous for " + pair.codes.join("+") + ".");
  }
  const describe = (run: Run) => run.codes.join("+") + " " +
    run.samples.map(s => typeof s.effect === "string" ? (s.effect === target ? "target" : "other") : JSON.stringify(s.effect)).join("→");
  const edges = pair.events.filter(e => e.button != null).map(e => e.type + "(" + e.button + "," + e.buttons + ")");
  return {
    aspect: "concurrency", status: reached(pair) ? "observed" : "concern",
    observation: "Trusted inputs. " + (edges.length ? "Events (button,buttons) " + edges.join(" → ") + ". " : "") +
      heldMetric + " active through overlap and partial release. " +
      effectMetric + " before/held/combined/partial/released: " + runs.map(describe).join(", ") + ". " +
      (reached(pair) ? "Declared result observed." : "No equivalent result during overlap. Check intentional exclusions."),
    suggestion: guidance,
  };
}

export async function reviewConcurrent(source: ReviewSource, ctx: Context, probe: ExperienceProbe,
  mapped: Plan | null | undefined, view: ExperienceReviewView) {
  if (view.viewportId !== "desktop") return;
  const plan = probe.concurrent ?? mapped;
  if (!plan && mapped === undefined && !probe.desktop.some(s => s.type === "chord" && s.codes.length > 1)) return;
  const metric = probe.metric;
  if (!plan || !metric || plan.heldMetric === metric.name ||
      [plan.heldMetric, metric.name].some(key => isClockMetricKey(key) || isFrameTimingKey(key) || isNonDeterministicAudioAmplitudeKey(key))) {
    view.findings.push(insufficient("No unambiguous concurrent binding and independent gameplay result."));
    return;
  }
  const evidence: Evidence = {
    basis: probe.concurrent ? "declared" : "mapped-controls",
    heldMetric: plan.heldMetric, effectMetric: metric.name, runs: [],
  };
  try {
    for (const variant of ["held", "action", "combined", "alternate"] as const) {
      ctx.signal?.throwIfAborted();
      if (variant === "alternate" && probe.concurrent) break;
      evidence.runs.push(await trial(source, ctx, plan, metric.name, variant));
    }
    view.concurrency = evidence;
    view.findings.push(compareConcurrent(evidence, metric.equals));
  } catch {
    ctx.signal?.throwIfAborted();
    view.findings.push(insufficient("A separate control trial could not be verified."));
  }
}
