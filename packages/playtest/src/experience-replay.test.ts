import { describe, expect, it } from "vitest";
import { ExperienceProbeSchema, type GameSnapshot, type InputTraceStep, type ViewportPreset } from "@pressmake/protocol";
import { compareBehavior } from "./frame-cadence.js";
import { replayExperience, summarizeBehavior } from "./experience-replay.js";

const view: ViewportPreset = { id: "desktop", width: 1280, height: 720, hasTouch: false, isMobile: false };
const until = { condition: { operator: "gte", metric: "gates", value: 1 }, timeoutMs: 250 };
const probe = ExperienceProbeSchema.parse({
  action: "accelerate through the first gate",
  expected: "the gate counter increases",
  desktop: [{ type: "key", code: "ArrowUp", until }],
  mobile: [{ type: "multiTap", points: [{ x: 0.8, y: 0.8 }], until }],
  metric: { name: "gates", equals: 1 },
});

function driver(crossesGate: boolean) {
  let tick = 0;
  let gates = 0;
  let held = false;
  const calls: unknown[] = [];
  return {
    calls,
    send: async (_name: string, command: { type: string }) => {
      calls.push(command.type);
      held = command.type === "rawKeyDown" || command.type === "touchStart";
    },
    evaluate: async () => null,
    pause: async () => { tick++; if (crossesGate && held && tick >= 2) gates = 1; },
    readSnapshot: async (): Promise<GameSnapshot> => ({
      schemaVersion: 1, phase: "playing", sceneId: "track", seed: 4, tick,
      metrics: { gates }, recentEvents: [], objects: [],
    }),
  };
}

describe("bounded native-input replay", () => {
  it("pairs the exact viewport, seed, input and idle ticks, isolating timing jitter", () => {
    const point = (tick: number, selected: boolean, frameMs: number) => ({
      tick, snapshot: { schemaVersion: 1 as const, seed: 7, sceneId: "board", phase: "playing" as const, tick,
        metrics: { selected, frameMs }, objects: [], recentEvents: [] },
      x: 0, y: 0, boostCharge: 0, score: 0, recentEvents: [],
    });
    const start = point(12, false, 20);
    const run = (delay: number, seed = 7) => summarizeBehavior({
      artifactDigestHex: String(delay).repeat(64), viewport: view, input: [{ type: "tap", at: { x: 0.1, y: 0.4 } }],
      delivery: { tick: 12, snapshot: { ...start.snapshot, seed }, recentEvents: [],
        responseTiming: { delivered: 100, samples: [[13, 116], [14, 132]], hidden: false,
          frames: Array.from({ length: 13 }, (_, i) => 100 + 16 * i) } },
      active: { violations: [], points: [start, point(13, delay === 1, 24), point(14, true, 26)] },
      control: { violations: [], points: [start, point(13, false, 17), point(14, false, 18)] },
    });
    expect(run(2)).toMatchObject({ matchedTicks: 2, firstFeedbackTicks: 2, firstFeedbackMs: 32,
      stateChangeCount: 1, idleChangeCount: 0, differentFromIdleCount: 1, rafP50Ms: 16, rafP95Ms: 16, rafP99Ms: 16 });
    const a = run(2)!, b = run(1)!;
    expect(compareBehavior(a, b)).toMatchObject({ firstFeedbackTicks: -1, firstFeedbackMs: -16 });
    expect(run(1, 8)).toBeUndefined();
    for (const mismatch of [{ seed: 42 }, { inputDigest: "other" }, { viewport: { ...view, width: 600 } }]) {
      expect(compareBehavior(a, { ...b, ...mismatch })).toBeUndefined();
    }
  });
  it("holds a key until the gameplay condition changes and then releases it", async () => {
    const desktop = driver(true);
    const trace: InputTraceStep[] = [];
    await expect(replayExperience(probe, view, desktop, trace)).resolves.toContain("Observed gates");
    expect(desktop.calls).toEqual(["rawKeyDown", "keyUp"]);
    expect(trace.at(-1)?.tick).toBe(2);
  });

  it("releases a touch when its condition times out", async () => {
    const mobile = driver(false);
    await expect(replayExperience(probe, { ...view, id: "mobile", hasTouch: true, isMobile: true }, mobile, []))
      .rejects.toThrow(/timed out/);
    expect(mobile.calls).toEqual(["touchStart", "touchEnd"]);
  });
});
