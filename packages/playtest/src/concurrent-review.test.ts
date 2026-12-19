import { expect, it } from "vitest";
import { ExperienceProbeSchema, type ExperienceReviewView, type GameSnapshot } from "@pressmake/protocol";
import { compareConcurrent, mappedControls } from "./concurrent-review.js";
import { chromium, resolveChromiumBinary } from "./browser.js";
import { INSTALL_CONTROL_TRACE } from "./control-trace.js";
import { IN_PAGE_ARM_INPUT_DELIVERY_FN, IN_PAGE_READ_INPUT_DELIVERY_FN } from "./core-assertions.js";
import { replayExperience } from "./experience-replay.js";

const chord = { type: "chord", at: { x: .5, y: .5 }, codes: ["MouseRight", "MouseLeft", "KeyG"],
  downMs: [0, 30, 0], upMs: [50, 90, 60], holdMs: 90 };
const probe = ExperienceProbeSchema.parse({ action: "Align and place", expected: "The part snaps into position",
  desktop: [chord], mobile: [{ type: "tap", at: { target: "place" } }] });

it("matches visible bindings to the alternate control and samples before synchronous capture handlers", async () => {
  const { executablePath } = await resolveChromiumBinary();
  const browser = await chromium.launch({ headless: true, chromiumSandbox: true, ...(executablePath ? { executablePath } : {}) });
  try {
    const page = await browser.newPage({ offline: true });
    await page.addInitScript(INSTALL_CONTROL_TRACE);
    await page.goto("data:text/html," + encodeURIComponent(`<body><kbd>RMB</kbd> Hold grid <kbd>LMB</kbd> Place tile
      <div hidden><button id="aligned" aria-label="Hold grid"></button>
        <button data-pm-action="place" aria-label="Place tile"></button></div>
      <script>let aligned = false;
        window.__PRESSMAKE__ = {getSnapshot: () => ({ phase:"playing",tick:3,metrics:{aligned},recentEvents:[] })};
        addEventListener("pointerdown", () => { aligned = true; }, true);
      </script>`));
    const legacy = { ...probe, desktop: [{ type: "key" as const, code: "KeyP" }] };
    const session = { evaluate: <T>(script: string) => page.evaluate<T>(script) };
    expect(await mappedControls(session, legacy)).toMatchObject({
      actionCode: "MouseLeft", heldCode: "MouseRight", heldMetric: "aligned", alternate: "KeyP",
    });
    await page.evaluate(IN_PAGE_ARM_INPUT_DELIVERY_FN);
    await page.mouse.click(200, 200, { button: "right" });
    expect(await page.evaluate(IN_PAGE_READ_INPUT_DELIVERY_FN)).toMatchObject({ snapshot: { metrics: { aligned: false } } });
    expect(await page.evaluate("window.__PRESSMAKE__.getSnapshot().metrics.aligned")).toBe(true);
    await page.evaluate("document.querySelector('[data-pm-action]').remove()");
    expect(await mappedControls(session, legacy)).toBeNull();
  } finally { await browser.close(); }
});

it("rejects invalid mouse and touch mappings, timings and contradictory controls", () => {
  for (const step of [{ ...chord, at: undefined }, { ...chord, downMs: [60, 0, 0] },
    { ...chord, at: { x: 2, y: .1 } }, { ...chord, downMs: [0] },
    { ...chord, codes: ["MouseLeft", "KeyG", "MouseLeft"] }]) {
    expect(ExperienceProbeSchema.safeParse({ ...probe, desktop: [step] }).success).toBe(false);
  }
  expect(ExperienceProbeSchema.safeParse({ ...probe, mobile: [chord] }).success).toBe(false);
});

it("writes per-edge replay traces and releases even on a lost mouse receipt", async () => {
  const view = { id: "desktop" as const, width: 100, height: 80, hasTouch: false, isMobile: false };
  const snapshot: GameSnapshot = { schemaVersion: 1, phase: "playing", seed: 42, sceneId: "main",
    tick: 2, metrics: {}, objects: [], recentEvents: [] };
  for (const failed of [false, true]) {
    const trace: import("@pressmake/protocol").InputTraceStep[] = [];
    const events: string[] = [];
    const replay = replayExperience(probe, view, {
      readSnapshot: async () => snapshot, evaluate: async () => null,
      pause: async ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
      send: async (...[method, args]) => {
        if (method === "Input.dispatchMouseEvent") {
          events.push(args.button + args.buttons);
          if (failed && args.buttons === 3) throw Error("lost");
        } else events.push(args.type);
      },
    }, trace);
    if (failed) {
      await expect(replay).rejects.toThrow("lost");
      expect(events).toEqual(["right2", "rawKeyDown", "left3", "left2", "keyUp", "right0"]);
    } else {
      await replay;
      expect(events).toEqual(["right2", "rawKeyDown", "left3", "right1", "keyUp", "left0"]);
      expect(trace.filter(e => e.action === "mouse_button").map(e => e.buttons)).toEqual([2,3,1,0]);
    }
  }
});

function evidence(): NonNullable<ExperienceReviewView["concurrency"]> {
  const samples = (held: boolean, action: boolean) => [0,1,2,3,4].map(tick => ({
    atMs: tick * 10, tick, held: held && tick > 0 && tick < 4, effect: action && tick >= 2,
  }));
  const right = { type: "pointerdown" as const, button: 2, buttons: 2, locked: false, atMs: 5 };
  const up = { ...right, type: "pointerup" as const, buttons: 0, atMs: 35 };
  const left = { ...right, button: 0, buttons: 1, atMs: 15 };
  return { basis: "mapped-controls", heldMetric: "aligned", effectMetric: "placed", runs: [
    { variant: "held", codes: ["MouseRight"], samples: samples(true,false), events: [right, up] },
    { variant: "action", codes: ["MouseLeft"], samples: samples(false,true), events: [left, { ...up, button: 0, atMs: 25 }] },
    { variant: "combined", codes: ["MouseRight","MouseLeft"], samples: samples(true,false), events: [
      right, { ...left, type: "pointermove", buttons: 3 }, { ...left, type: "pointermove", buttons: 2, atMs: 25 }, up,
    ] },
    { variant: "alternate", codes: ["MouseRight","KeyP"], samples: samples(true,true), events: [
      right, { type:"keydown", code:"KeyP", locked:false, atMs:15 }, { type:"keyup", code:"KeyP", locked:false, atMs:25 }, up,
    ] },
  ] };
}

it("requires a causal control contrast, advancing snapshots and verified overlap", () => {
  expect(compareConcurrent(evidence(), true).status).toBe("concern");
  const success = evidence();
  success.runs[2]!.samples[2]!.effect = true;
  expect(compareConcurrent(success, true).status).toBe("observed");
  for (const invalidate of [
    (d: ReturnType<typeof evidence>) => d.runs.pop(),
    (d: ReturnType<typeof evidence>) => d.runs[3]!.samples.forEach(s => s.effect = false),
    (d: ReturnType<typeof evidence>) => d.runs[2]!.events[1]!.buttons = 1,
    (d: ReturnType<typeof evidence>) => d.runs[2]!.events.pop(),
    (d: ReturnType<typeof evidence>) => d.runs[2]!.samples[1]!.tick = 0,
    (d: ReturnType<typeof evidence>) => d.runs[2]!.samples[3]!.held = false,
    (d: ReturnType<typeof evidence>) => d.runs[1]!.samples.forEach(s => s.effect = true),
    (d: ReturnType<typeof evidence>) => d.runs[0]!.samples[2]!.effect = true,
  ]) {
    const data = evidence();
    invalidate(data);
    expect(compareConcurrent(data, true).status).toBe("insufficient");
  }
});
