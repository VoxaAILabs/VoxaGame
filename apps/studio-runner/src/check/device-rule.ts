/// <reference lib="dom" />
/// <reference lib="dom.asynciterable" />
import type { Browser, Frame, Page } from "playwright-core";
import { GameSnapshotSchema, gesturePlan, type BuiltArtifact, type GameSnapshot, type ViewportPreset } from "@pressmake/protocol";
import type { RulePlan } from "@pressmake/cloud-contract/studio/device-rule";
import { replayExperience } from "@pressmake/playtest/kernel";
import { checkPolicies, withStartedVoxaPlayGame, type ProbeInput } from "@pressmake/playtest/voxa-play";
import type { RuleCheck } from "@pressmake/cloud-contract";

type Path = RulePlan["primary"];
type Step = Path["desktop"][number];
type Counts = Record<"key" | "keyUp" | "mouse" | "touch" | "released" | "cancelled" | "moved" | "dual", number>;
const observed = () => (window as Window & { __voxaObserver?: { input(): Counts } }).__voxaObserver!.input();

// Only project the declared scalar readings out of the sandbox. Older sealed
// builds report just tick and metrics. Their mount supplies the run boundary,
// never a missing phase condition, clock or gameplay value.
function sampler(child: Frame, path: Path, steps: Step[]) {
  const conditions = steps.flatMap(step => "until" in step && step.until ? [step.until.condition] : []);
  const names = [path.metric!.name, ...(path.finalState ? [path.finalState.name] : []),
    ...conditions.flatMap(c => c.operator === "phase" ? [] : [c.metric])];
  const requiresPhase = conditions.some(c => c.operator === "phase");
  return async () => {
    const sample = await child.evaluate(async names => {
      type Hook = { getSnapshot(): Partial<GameSnapshot> };
      const hook = (window as Window & { __PRESSMAKE__?: Hook }).__PRESSMAKE__;
      const state = await hook?.getSnapshot();
      if (!state?.metrics) return null;
      const { tick, phase, seed, sceneId, metrics } = state;
      const selected = names.flatMap(name => {
        const value = metrics[name];
        return Object.hasOwn(metrics, name) && (typeof value === "number" || typeof value === "boolean" ||
          (typeof value === "string" && value.length <= 120)) ? [[name, value] as const] : [];
      });
      return { tick, phase, seed, sceneId, metrics: Object.fromEntries(selected) };
    }, names);
    if (!sample || (requiresPhase && sample.phase === undefined)) return null;
    return GameSnapshotSchema.safeParse({
      schemaVersion: 1, objects: [], recentEvents: [], ...sample,
      phase: sample.phase === undefined ? "playing" : sample.phase,
      seed: sample.seed === undefined ? 0 : sample.seed, sceneId: sample.sceneId === undefined ? "sealed" : sample.sceneId,
    }).data ?? null;
  };
}

// The pre-script observer is independent of the per-step target and release
// checks in the shared interpreter. Exclude the actual title gesture.
function delivered(before: Counts, after: Counts, steps: Step[], touch: boolean) {
  const expected = { ...before };
  for (const step of steps) {
    const plan = gesturePlan(step, touch);
    if (plan.kind === "key") {
      expected.key++;
      expected.keyUp++;
    } else if (plan.kind === "pointer") {
      const count = plan.contacts.length;
      expected[touch ? "touch" : "mouse"] += count;
      expected[plan.release === "touchCancel" ? "cancelled" : "released"] += count;
      if (count === 2) expected.dual++;
      if (plan.segments.length) expected.moved += count;
    }
  }
  return (Object.keys(expected) as (keyof Counts)[]).every(key => expected[key] === after[key]);
}

async function dispatch(page: Page, child: Frame, path: Path, view: ViewportPreset) {
  const steps = view.hasTouch ? path.mobile : path.desktop;
  const readSnapshot = sampler(child, path, steps);
  const before = await child.evaluate(observed);
  const session = await page.context().newCDPSession(page);
  let elapsed = 0;
  let outcome: { start: GameSnapshot; end: GameSnapshot } | undefined;
  let result: "matched" | "mismatch" = "matched";
  try {
    await replayExperience({ ...path, action: "Rule replay", expected: "Declared metric transition" }, view, {
      readSnapshot,
      evaluate: script => child.evaluate(script),
      send: (method, params) => session.send(method, params),
      pause: async ms => { await page.clock.runFor(ms); elapsed += ms; },
      onOutcome: (start, end) => { outcome = { start, end }; },
    }, []);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "REPLAY_MISMATCH")) return;
    result = "mismatch";
  } finally {
    await session.detach();
  }
  if (!outcome || outcome.end.tick <= outcome.start.tick ||
      !delivered(before, await child.evaluate(observed), steps, view.hasTouch)) return;
  return { result, elapsed, ...outcome };
}

export async function observeRule(browser: Browser, artifact: BuiltArtifact, input: ProbeInput,
  plan: RulePlan, inspectRenderer: () => Promise<void>): Promise<RuleCheck> {
  const profile = input.deviceProfile;
  if (profile !== "desktop_pointer" && profile !== "touch_portrait") throw Error("UNSUPPORTED_INPUT_PATH");
  const mobile = profile === "touch_portrait";
  const { width, height } = checkPolicies[input.policy];
  const view: ViewportPreset = { width, height, id: mobile ? "mobile" : "desktop", hasTouch: mobile, isMobile: mobile };
  for (const phase of ["primary", "contrast"] as const) {
    const probe = plan[phase];
    const steps = mobile ? probe.mobile : probe.desktop;
    const metric = probe.metric;
    const insufficient = { profile, result: "unverified", phase } as const;
    if (!metric || probe.concurrent || steps.some(step => step.type === "chord" ||
        (step.type === "multiTap" && step.points.length > (mobile ? 2 : 1)))) return insufficient;
    const active = await withStartedVoxaPlayGame(browser, artifact, input, inspectRenderer,
      (page, child) => dispatch(page, child, probe, view));
    if (!active) return insufficient;
    if (active.result === "mismatch") return { profile, result: "mismatch", phase };

    // Run a fresh, identically started mount without the rule inputs. A timer
    // reaching the same outcome cannot establish a player-driven transition.
    const idle = await withStartedVoxaPlayGame(browser, artifact, input, inspectRenderer, async (page, child) => {
      await page.clock.runFor(active.elapsed);
      return sampler(child, probe, steps)();
    });
    if (!idle || idle.tick !== active.end.tick || idle.seed !== active.end.seed ||
        typeof idle.metrics[metric.name] !== typeof metric.equals || idle.metrics[metric.name] === metric.equals)
      return insufficient;
  }
  return { profile, result: "matched" };
}
