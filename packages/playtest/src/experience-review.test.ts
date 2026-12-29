import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { directionProbe, isWindowContrast, type ExperienceProbe, type GameSnapshot } from "@pressmake/protocol";
import type { Browser } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, resolveChromiumBinary } from "./browser.js";
import { collectExperienceReview, hostAudioProbeScript, type ReviewSource } from "./experience-review.js";

let browser: Browser;
beforeAll(async () => {
  const { executablePath } = await resolveChromiumBinary();
  browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
});
afterAll(async () => { await browser?.close(); });

const key = { type: "key", code: "Space", holdMs: 450 } as const;
const tap = { type: "tap", at: { x: 0.5, y: 0.5 }, holdMs: 450 } as const;
const wait = { type: "wait", until: { condition: { operator: "eq", metric: "latched", value: true }, timeoutMs: 900 } } as const;
const primary: ExperienceProbe = {
  action: "Hold the switch", expected: "The latch clicks shut", metric: { name: "latched", equals: true },
  desktop: [key, wait], mobile: [tap, wait],
};
const playDirection = { aim: "Lock", chosen: "Hold", over: "Tap", keep: "Click", compare: "quick" } as const;

async function inspect(probe: ExperienceProbe, options: {
  saved?: ExperienceProbe;
  automatic?: boolean; regression?: ExperienceProbe; needPair?: boolean;
  touch?: boolean; shortcutWorks?: boolean; required?: boolean; missingState?: boolean; delayMs?: number;
  closeAfterMs?: number; missingDuring?: boolean; abortAfterPair?: boolean; wrongViewport?: boolean;
} = {}) {
  const touch = !!options.touch;
  const viewport: ReviewSource["viewport"] = { id: touch ? "mobile" : "desktop", width: 320, height: 240, hasTouch: touch, isMobile: touch };
  const root = await mkdtemp(path.join(os.tmpdir(), "paired-review-"));
  const alternative = directionProbe({ playDirection, experienceProbe: probe })!;
  if (options.required) alternative.metric = probe.metric;
  const pauses: number[][] = [];
  const controller = new AbortController();
  const source: ReviewSource = {
    viewport, bootTimeoutMs: 5000,
    url: "data:text/html," + encodeURIComponent(`<meta name="viewport" content="width=device-width,initial-scale=1">
      <style>*{touch-action:none}</style><body><script>
      let down, tick=0, latched=false, contacts=0, presses=0, battery=4;
      requestAnimationFrame(function advance(){ tick++; requestAnimationFrame(advance) });
      onkeydown=onpointerdown=e=>{ if(e.isTrusted) { down=performance.now(); presses++ } };
      onkeyup=onpointerup=e=>{
        if(!e.isTrusted || down===undefined) return;
        document.body.style.background="navy";
        const held=performance.now()-down>=250 && (!${!!options.needPair} || presses>=2);
        down=undefined;
        if(held) contacts++;
        if(held || ${!!options.shortcutWorks}) setTimeout(()=>{
          latched=true; battery=held?1:3; document.body.style.background="orange";
          if (${!!options.closeAfterMs}) setTimeout(()=>{
            latched=false; document.body.style.background="navy";
          }, ${options.closeAfterMs ?? 0});
        }, ${options.delayMs ?? 240});
        else if(${!!options.missingState}) latched=undefined;
        else if(${!!options.missingDuring}) { latched=undefined; setTimeout(()=>latched=false,250); }
      };
      window.snapshot=()=>({schemaVersion:1,seed:17,sceneId:"switch",phase:"playing",tick,
        metrics:{contacts,engaged:contacts>0,...(latched===undefined?{}:{latched}),
          ...(${probe.finalState?.name === "battery"}?{battery}:{})},recentEvents:[],objects:[]});
      window.__PRESSMAKE__={getSnapshot:window.snapshot};
    </script>`),
    async open(mode) {
      const delays: number[] = [];
      pauses.push(delays);
      const page = await browser.newPage({ viewport, hasTouch: touch, isMobile: touch, offline: true });
      const pageErrors: string[] = [];
      page.on("pageerror", error => pageErrors.push(error.message));
      await page.addInitScript(hostAudioProbeScript(mode));
      const cdp = await page.context().newCDPSession(page);
      return {
        navigate: async url => { await page.goto(url); },
        waitForBootReady: async () => {}, triggerRealStart: async () => {},
        evaluate: <T>(script: string) => page.evaluate<T>(script),
        readSnapshot: () => page.evaluate<GameSnapshot>("window.snapshot()"),
        sendCdp: (method, args) => cdp.send(method as "Page.captureScreenshot", args),
        // Keep the full requested delay without a browser round trip for each wait.
        pause: ms => { delays.push(ms); return delay(ms); },
        close: async () => {
          await page.close();
          if (options.abortAfterPair && pauses.length === 2) controller.abort();
        },
        clickPoint: async () => {}, tapPoint: async () => {},
        capturePngBytes: async () => undefined, pageErrors, consoleErrors: [], waivedConsoleErrors: [],
      };
    },
  };
  try {
    const review = await collectExperienceReview({
      artifact: { artifactDigestHex: "a".repeat(64), builtFromSourceRev: "b".repeat(64) },
      seed: 17, startSceneId: "switch", evidenceOutputDir: root, signal: controller.signal,
      profile: { engineId: "phaser-2d", viewports: [options.wrongViewport ? { ...viewport, width: 321 } : viewport],
        mandatoryAssertions: [], experienceProbe: probe,
        ...(options.regression ? { regressionProbes: [options.regression] } : {}),
        bootTimeoutMs: 5000, requiresWebGL: false, requiresPressMakeHook: true, defaultSceneId: "switch", defaultSeed: 17 },
      experienceReviewRequest: { audio: "unavailable", ...(options.automatic ? {} : { alternative }),
        ...(options.saved ? { prior: { sourceRev: "c".repeat(64), evidenceId: "saved", probe: options.saved } } : {}) },
    }, [source], ["real_input_moves_player", "representative_action_replayed"].map(id =>
      ({ id, name: id, mandatory: true, passed: true, viewportId: viewport.id })), []);
    const view = review!.views[0]!;
    expect(view.findings.find(f => f.aspect === "feedback")?.status).toBe("observed");
    return { view, review, runs: pauses.length, comparison: view.findings.find(f => f.aspect === "skip")!,
      alternativePauses: pauses.at(-1)! };
  } finally { await rm(root, { recursive: true, force: true }); }
}

it.each([true, false])("tests a simultaneous action against a single control, required pair %s", async needPair => {
  const probe: ExperienceProbe = { ...primary,
    desktop: [{ type: "chord", codes: ["KeyE", "Space"], holdMs: 450 }, wait] };
  const { view, runs, comparison } = await inspect(probe, { automatic: true, needPair });
  expect(runs).toBe(2);
  expect(view.inputs.filter(e => e.run === "alternative").map(e => e.control)).toEqual(["Space"]);
  const choice = view.findings.find(f => f.aspect === "choice")!;
  expect(choice.status).toBe("observed");
  expect(choice.observation).toContain("KeyE+Space vs Space");
  expect(choice.observation).toContain(needPair ? '"latched" true vs false' : '"latched" true vs true');
  expect(choice.observation).toContain("Primary repeated (unpaired, playing");
  expect(comparison.status).not.toBe("concern");
  expect(probe.desktop).toHaveLength(2);
});

it("reuses the short regression, preserves its own frame and samples the primary target later", async () => {
  const regression: ExperienceProbe = { ...primary, metric: undefined, desktop: [{ ...key, holdMs: 55 }] };
  const { view, runs } = await inspect(primary, { automatic: true, regression, shortcutWorks: true, delayMs: 380 });
  expect(runs).toBe(2);
  expect(view.frames.find(f => f.role === "alternative")?.changes.some(c => c.name === "latched")).toBe(false);
  expect(view.findings.find(f => f.aspect === "choice")?.observation)
    .toMatch(/Space only .*ms held.*Same reported outcome for "latched" true vs true/);
});

const batteryProbe = { ...primary, finalState: { name: "battery", equals: 1 } };

it("reads both costs after regression padding without replaying or replacing the early frame", async () => {
  const regression: ExperienceProbe = { ...primary, metric: undefined, desktop: [{ ...key, holdMs: 55 }] };
  const { view, runs, comparison } = await inspect(batteryProbe, {
    automatic: true, regression, shortcutWorks: true, delayMs: 380,
  });
  expect(runs).toBe(2);
  expect(view.frames.find(f => f.role === "alternative")?.changes.some(c => c.name === "battery")).toBe(false);
  expect(view.findings.find(isWindowContrast)?.observation).toContain('"battery" primary 1 vs alternative 3');
  expect(comparison.status).not.toBe("concern");
  expect(regression.finalState).toBeUndefined();
});

it("uses the existing touch comparison without assigning the primary postcondition to the shortcut", async () => {
  const original = structuredClone(batteryProbe);
  const { view, runs } = await inspect(batteryProbe, { touch: true, shortcutWorks: true });
  expect(runs).toBe(2);
  expect(view.findings.find(isWindowContrast)?.observation).toContain('"battery" primary 1 vs alternative 3');
  expect(batteryProbe).toEqual(original);
});

it("drops the contrast when the source differs from the requested viewport", async () => {
  const { view } = await inspect(batteryProbe, { wrongViewport: true, shortcutWorks: true });
  expect(view.findings.some(isWindowContrast)).toBe(false);
});

it("propagates cancellation during final session cleanup instead of returning a pair", async () => {
  await expect(inspect(batteryProbe, { abortAfterPair: true, shortcutWorks: true })).rejects.toMatchObject({ name: "AbortError" });
});

it("compares an omitted first control against the same outcome and flags a possible shortcut", async () => {
  const probe: ExperienceProbe = { ...primary, desktop: [{ type: "key", code: "KeyE", holdMs: 40 }, key, wait] };
  const { comparison, runs } = await inspect(probe, { automatic: true });
  expect(runs).toBe(2);
  expect(comparison).toMatchObject({ status: "concern", observation: expect.stringContaining("Same reported outcome") });
});

it("reports only the verified idle difference for a single path without opening another page", async () => {
  const { view, runs } = await inspect(primary, { automatic: true });
  expect(runs).toBe(1);
  expect(view.findings.find(f => f.aspect === "choice")).toMatchObject({
    status: "insufficient", observation: expect.stringContaining("independent same-tick idle check passed"),
  });
});

it("replays only the displaced device input, including a completed path that misses its previous outcome", async () => {
  const saved = { ...primary, action: "Old press", desktop: [{ ...key, holdMs: 20 }] };
  const { review, runs } = await inspect(primary, { saved });
  expect(runs).toBe(3); // current, alternate, old desktop
  expect(review?.prior).toMatchObject({ sourceRev: "c".repeat(64), evidenceId: "saved", samples: [
    { viewportId: "desktop", metrics: [{ name: "latched", from: false, to: false }] },
  ] });
  expect(review?.samples?.[0]?.metrics).toContainEqual({ name: "latched", from: false, to: true });
  const mobile = await inspect(primary, { saved, touch: true });
  expect(mobile.runs).toBe(2);
  expect(mobile.review?.prior).toEqual({ sourceRev: "c".repeat(64), evidenceId: "saved", samples: [] });
  expect(mobile.review?.samples?.[0]?.viewportId).toBe("mobile");
});

it("samples a real short release at the delayed primary outcome without requiring it to succeed", async () => {
  const ready = { type: "wait", until: { condition: { operator: "phase", value: "playing" }, timeoutMs: 400 } } as const;
  const { comparison, view } = await inspect({ ...primary, desktop: [ready, key, wait] });
  const after = view.frames.find(f => f.role === "after")!;
  const other = view.frames.find(f => f.role === "alternative")!;
  expect(comparison.status).toBe("observed");
  expect(after.changes).toContainEqual({ name: "latched", from: false, to: true });
  expect(other.changes.some(c => c.name === "latched")).toBe(false);
  expect(Math.min(after.atMs, other.atMs)).toBeGreaterThan(650);
  expect(view.inputs.map(i => i.step)).toEqual([1, 4, 1]);
});

it("flags a short touch that still achieves the delayed outcome", async () => {
  const { comparison, view } = await inspect(primary, { touch: true, shortcutWorks: true });
  expect(comparison.status).toBe("concern");
  expect(view.frames.find(f => f.role === "alternative")!.changes).toContainEqual({ name: "latched", from: false, to: true });
});

it.each([false, true])("does not credit a shortcut that pays out and resets before the paired endpoint (touch %s)", async touch => {
  // The shortcut succeeds after its own input replay has finished collecting
  // screenshots, inside the remaining wait for the primary outcome.
  const { comparison, view } = await inspect(primary, { touch, shortcutWorks: true, delayMs: 430, closeAfterMs: 400 });
  expect(view.frames.find(f => f.role === "after")!.changes).toContainEqual({ name: "latched", from: false, to: true });
  expect(view.frames.find(f => f.role === "alternative")!.changes.some(c => c.name === "latched")).toBe(false);
  expect(comparison).toMatchObject({ status: "insufficient", observation: expect.stringContaining("also reached") });
});

it("leaves missing intermediate readings unknown even when the endpoint is available", async () => {
  const { comparison } = await inspect(primary, { missingDuring: true });
  expect(comparison).toMatchObject({ status: "insufficient", observation: expect.stringContaining("incomplete") });
});

it.each([false, true])("keeps real chord and multi-touch delivery on a verified hold comparison (touch %s)", async touch => {
  const { comparison, view } = await inspect({ ...primary,
    desktop: [{ type: "chord", codes: ["KeyA", "KeyE"], holdMs: 80 }, key, wait],
    mobile: [{ type: "multiTap", points: [{ x: .2, y: .3 }, { x: .7, y: .4 }], holdMs: 80 }, tap, wait],
  }, { touch });
  expect(comparison.status).toBe("observed");
  for (const run of ["primary", "alternative"]) {
    expect(view.inputs.filter(i => i.run === run && i.step === 0).map(i => i.control).sort())
      .toEqual(touch ? ["touch", "touch"] : ["KeyA", "KeyE"]);
  }
});

it("retains a terminal wait for a different metric or an ordered threshold", async () => {
  const engaged = { type: "wait", until: { condition: { operator: "eq", metric: "engaged", value: true }, timeoutMs: 400 } } as const;
  expect((await inspect({ ...primary, desktop: [key, engaged] })).comparison.status).toBe("insufficient");
  const contacts = { type: "wait", until: { condition: { operator: "gte", metric: "contacts", value: 1 }, timeoutMs: 400 } } as const;
  const ordered = await inspect({ ...primary, metric: { name: "contacts", equals: 1 }, desktop: [key, contacts] });
  expect(ordered.comparison.status).toBe("insufficient");
});

it("does not bypass the same wait before another control", async () => {
  const middle = await inspect({ ...primary, desktop: [key, wait, key, wait] });
  expect(middle.view.inputs.filter(i => i.run === "alternative").map(i => i.step)).toEqual([0]);
  expect(middle.comparison.status).toBe("insufficient");
});

it("preserves required outcomes and extra postconditions", async () => {
  expect((await inspect(primary, { required: true })).comparison.status).toBe("insufficient");
  expect((await inspect({ ...primary, finalState: { name: "contacts", equals: 1 } })).comparison.status).toBe("insufficient");
});

it("uses at most the existing padding budget and leaves a still-short sample inconclusive", async () => {
  const late = { ...wait, until: { ...wait.until, timeoutMs: 2000 } };
  const result = await inspect({ ...primary, desktop: [{ ...key, holdMs: 1500 }, late] }, { delayMs: 1000 });
  expect(Math.max(...result.alternativePauses)).toBe(1500);
  expect(result.comparison.status).toBe("insufficient");
});

it("never substitutes elapsed time for missing endpoint state", async () => {
  expect((await inspect(primary, { missingState: true })).comparison.status).toBe("insufficient");
});
