/// <reference lib="dom" />
/// <reference lib="dom.asynciterable" />
import type { Browser, Frame, Page } from "playwright-core";
import type { BuiltArtifact } from "@pressmake/protocol";
import type { RulePlan } from "@pressmake/cloud-contract/studio/device-rule";
import { withStartedVoxaPlayGame, type ProbeInput } from "@pressmake/playtest/voxa-play";
import type { RuleCheck } from "@pressmake/cloud-contract";

type Path = RulePlan["primary"];
type Step = Path["desktop"][number];
type Metric = NonNullable<Path["metric"]>;
const observed = () => (window as Window & {
  __voxaObserver?: {input(): Record<"key" | "keyUp" | "mouse" | "touch" | "released", number>};
}).__voxaObserver!.input();

async function sample(child: Frame, metric: Metric) {
  return child.evaluate(async ({ name, equals }) => {
    const hook = (window as Window & {__PRESSMAKE__?: {getSnapshot(): {metrics?: Record<string, unknown>}}}).__PRESSMAKE__;
    const metrics = (await hook?.getSnapshot())?.metrics;
    if (!metrics || !Object.hasOwn(metrics, name)) return null;
    const value = metrics[name];
    if (typeof value !== typeof equals || (typeof value === "number" && !Number.isFinite(value))) return null;
    return value === equals;
  }, metric);
}

// Use only trusted browser input. Unknown controls, unsupported gestures or
// absent state never become a negative assertion or a synthetic success.
async function dispatch(page: Page, child: Frame, step: Step, mobile: boolean) {
  const before = await child.evaluate(observed);
  if (step.type === "key" && !mobile && !step.until) {
    if (!await child.evaluate(() => document.hasFocus())) return false;
    await page.keyboard.down(step.code);
    try { await page.clock.runFor(step.holdMs ?? 180); }
    finally { await page.keyboard.up(step.code); }
    const after = await child.evaluate(observed);
    return after.key === before.key + 1 && after.keyUp === before.keyUp + 1;
  }
  if (step.type !== "tap") return false;
  const point = await child.evaluate(at => {
    const element = "target" in at ? document.querySelector(
      '[data-pm-control="' + at.target + '"],[data-voxa-action="' + at.target + '"]') : null;
    const rect = element?.getBoundingClientRect();
    const x = Math.floor("x" in at ? innerWidth * at.x : rect ? rect.x + rect.width / 2 : -1);
    const y = Math.floor("y" in at ? innerHeight * at.y : rect ? rect.y + rect.height / 2 : -1);
    const hit = document.elementFromPoint(x, y);
    if (!hit || ("target" in at && !element?.contains(hit)) || hit.closest(":disabled,[aria-disabled=true]")) return;
    return {x, y};
  }, step.at);
  if (!point) return false;
  if (mobile) {
    const session = await page.context().newCDPSession(page);
    try {
      await session.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{...point, id: 1}]});
      await page.clock.runFor(step.holdMs ?? 120);
      await session.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});
    } finally { await session.detach(); }
  } else {
    await page.mouse.move(point.x, point.y);
    await page.mouse.down();
    try { await page.clock.runFor(step.holdMs ?? 120); }
    finally { await page.mouse.up(); }
  }
  const after = await child.evaluate(observed);
  const kind = mobile ? "touch" : "mouse";
  return after[kind] === before[kind] + 1 && after.released === before.released + 1;
}

export async function observeRule(browser: Browser, artifact: BuiltArtifact, input: ProbeInput,
  plan: RulePlan, inspectRenderer: () => Promise<void>): Promise<RuleCheck> {
  const profile = input.deviceProfile;
  if (profile !== "desktop_pointer" && profile !== "touch_portrait") throw Error("UNSUPPORTED_INPUT_PATH");
  const mobile = profile === "touch_portrait";
  for (const phase of ["primary", "contrast"] as const) {
    const probe = plan[phase];
    const steps = mobile ? probe.mobile : probe.desktop;
    const metric = probe.metric;
    if (!metric || probe.concurrent || steps.some(step => step.type !== "tap" && (step.type !== "key" || step.until)))
      return {profile, result: "unverified", phase};
    const result = await withStartedVoxaPlayGame(browser, artifact, input, inspectRenderer, async (page, child) => {
      const before = await sample(child, metric);
      for (const step of steps) if (!await dispatch(page, child, step, mobile)) return "unverified" as const;
      await page.clock.runFor(probe.settleMs ?? 160);
      const after = await sample(child, metric);
      const final = "finalState" in probe && probe.finalState
        ? await sample(child, probe.finalState as Metric) : true;
      if (after === null || final === null || before === null) return "unverified" as const;
      if (!after || !final) return "mismatch" as const;
      return before ? "unverified" as const : "matched" as const;
    });
    if (result !== "matched") return {profile, result, phase};
  }
  return {profile, result: "matched"};
}
