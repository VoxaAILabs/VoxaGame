import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Browser } from "playwright-core";
import { gesturePlan, replayPixel, replayPosition, replayStepDuration, replayTiming,
  type ExperienceProbe, type GameSnapshot } from "@pressmake/protocol";
import { chromium, resolveChromiumBinary } from "./browser.js";
import { replaySequence, type ReplayDriver } from "./experience-replay.js";

const view = { id: "desktop" as const, width: 400, height: 300, hasTouch: false, isMobile: false };
const tap = { type: "tap", at: { x: .5, y: .5 } } as const;
const key = { type: "key", code: "Space" } as const;
const probe = { action: "Press", expected: "Score increases", metric: { name: "score", equals: 1 } };

it("keeps dispatch, budgeting and normalized endpoints on one serializable plan", () => {
  expect(replayPixel({ x: 1, y: 1 }, view)).toEqual({ x: 399, y: 299 });
  expect(replayTiming).toMatchObject({ intervalMs: 65, settleMs: 100 });
  expect(gesturePlan(key, false)).toMatchObject({ holdMs: 90, release: "keyUp" });
  expect(gesturePlan(tap, false)).toMatchObject({ holdMs: 0, release: "mouseReleased" });
  expect(gesturePlan(tap, true)).toMatchObject({ holdMs: 0, release: "touchEnd" });
  const drag = { type: "drag", from: { x: 0, y: 1 }, to: { x: 1, y: 0 },
    durationMs: 32, steps: 16, holdMs: 100, cancel: true } as const;
  const plan = gesturePlan(drag, true);
  if (plan.kind !== "pointer") throw Error("Expected a pointer plan");
  expect(JSON.parse(JSON.stringify(plan))).toMatchObject({ release: "touchCancel", holdMs: 100 });
  expect(plan.segments).toHaveLength(16);
  expect(plan.segments[0]).toEqual({ fraction: 1 / 16, delayMs: 4 });
  expect(replayPosition(drag.from, drag.to, plan.segments.at(-1)!.fraction)).toEqual(drag.to);
  expect(replayStepDuration(drag)).toBe(164);
  expect(replayStepDuration({ type: "multiTap", points: [
    { target: "pinch--a--b" }, { target: "pinch--c--d" },
  ] })).toBe(248);
});

describe("trusted Desktop replay", () => {
  let browser: Browser;
  beforeAll(async () => {
    const { executablePath } = await resolveChromiumBinary();
    browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  });
  afterAll(async () => { await browser?.close(); });

  async function run(steps: ExperienceProbe["desktop"], options: {
    markup?: string; dropSecondRelease?: boolean; score?: number;
  } = {}) {
    const page = await browser.newPage({ viewport: view, offline: true });
    const session = await page.context().newCDPSession(page);
    try {
      const time = Date.UTC(2026, 0, 1);
      await page.clock.install({ time });
      await page.clock.pauseAt(time + 1000);
      await page.setContent(`<style>button{position:fixed;inset:0}</style>
        ${options.markup ?? '<button data-pm-control="play" data-pm-action="play">Play</button>'}
        <script>
          let down, score = 0, elapsed = 0;
          const edges = [];
          const zero = performance.now();
          onkeydown = onpointerdown = e => {
            if (e.isTrusted) {
              score = 1;
              down = performance.now();
              edges.push([e.type, down - zero]);
            }
          };
          onkeyup = onpointerup = e => {
            if (e.isTrusted) {
              elapsed = performance.now() - down;
              score = elapsed < 100 ? 1 : 2;
              edges.push([e.type, performance.now() - zero]);
            }
          };
          window.snapshot = () => ({ schemaVersion: 1, seed: 1, sceneId: "game", phase: "playing",
            tick: performance.now() - zero, metrics: { score, elapsed }, objects: [], recentEvents: [] });
        </script>`);
      let releases = 0;
      const driver: ReplayDriver = {
        readSnapshot: () => page.evaluate<GameSnapshot>("snapshot()"),
        pause: ms => page.clock.runFor(ms),
        evaluate: script => page.evaluate(script),
        async send(method, params) {
          if (options.dropSecondRelease && params.type === "mouseReleased" && ++releases === 2) {
            // A prior good release and a synthetic event cannot prove this step.
            await page.evaluate(() => window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1 })));
            return;
          }
          await session.send(method, params);
        },
      };
      await replaySequence({ ...probe, metric: { name: "score", equals: options.score ?? 1 } }, steps, view, driver, []);
      return await page.evaluate("({edges, ...snapshot()})");
    } finally { await page.close(); }
  }

  it("observes an actual quick tap, a default key press, the step intervals and the final settle", async () => {
    expect(await run([{ type: "tap", at: { target: "play" } }, key])).toMatchObject({
      edges: [["pointerdown", 0], ["pointerup", 0], ["keydown", 65], ["keyup", 155]],
      tick: 320, metrics: { elapsed: 90, score: 1 },
    });
  });

  it.each([99, 100])("distinguishes a %i ms contact at the hold threshold", async holdMs => {
    const score = holdMs < 100 ? 1 : 2;
    expect(await run([{ ...tap, holdMs }], { score })).toMatchObject({ metrics: { elapsed: holdMs, score } });
  });

  it("rejects a missing release despite the requested score and an earlier complete tap", async () => {
    await expect(run([tap, tap], { dropSecondRelease: true })).rejects.toThrow(/release/);
  });

  it.each([
    '<button disabled data-pm-control="play">Play</button>',
    '<button aria-disabled="true" data-pm-control="play">Play</button>',
    '<button data-pm-control="play">Play</button><button data-voxa-action="play">Duplicate</button>',
    '<button data-pm-action="play">Play</button><div style="position:fixed;inset:0">Cover</div>',
  ])("refuses an unavailable or ambiguous named control %s", async markup => {
    await expect(run([{ type: "tap", at: { target: "play" } }], { markup })).rejects.toThrow(/Cannot reach/);
  });

  it("does not type a rule key into a focused text field", async () => {
    await expect(run([key], { markup: '<input><script>document.querySelector("input").focus()</script>' }))
      .rejects.toThrow(/focus/);
  });
});
