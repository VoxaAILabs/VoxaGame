import { observeIdlePlayback, readWithin, waitForReplayCondition } from "./replay-condition.js";
import { describe, expect, it } from "vitest";
import { ExperienceProbeSchema, type GameSnapshot, type InputTraceStep, type ViewportPreset } from "@pressmake/protocol";
import { compareBehavior } from "./frame-cadence.js";
import { replayControlDuration, replayExperience, summarizeBehavior } from "./experience-replay.js";

const view: ViewportPreset = { id: "desktop", width: 1280, height: 720, hasTouch: false, isMobile: false };
const until = { condition: { operator: "gte", metric: "gates", value: 1 }, timeoutMs: 250 } as const;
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
  it("does not infer a transition from absent starting values or wall-clock telemetry", async () => {
    for (const name of ["newMetric", "frameMs", "timer", "audioRms"]) {
      const run = driver(true);
      const check = { ...probe, metric: { name, equals: 1 } };
      await expect(replayExperience(check, view, { ...run, readSnapshot: async () => {
        const state = await run.readSnapshot();
        if (name !== "newMetric" || state.tick > 0) state.metrics[name] = state.metrics.gates!;
        return state;
      } }, [])).rejects.toThrow(/gameplay metric/);
    }
  });
  it("rejects a changing display without the requested transition or the protected final state", async () => {
    const display = driver(true);
    const changing = { ...display, readSnapshot: async () => {
      const state = await display.readSnapshot();
      return { ...state, metrics: { ...state.metrics, denied: false, balance: -1, animation: state.tick } };
    } };
    const check = { ...probe, metric: { name: "denied", equals: true } };
    await expect(replayExperience(check, view, changing, [])).rejects.toThrow(/denied transitioned/);
    await expect(replayExperience({ ...probe, finalState: { name: "balance", equals: 0 } }, view, changing, []))
      .rejects.toThrow(/balance final state -1/);
  });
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

  it("supports a delayed passive wait up to 12000ms, exits immediately on match, times out honestly, and honors cancellation while keeping ordinary probe timing unchanged", async () => {
    const shortProbe = ExperienceProbeSchema.parse({
      action: "toggle sound",
      expected: "sound starts",
      desktop: [{ type: "key", code: "KeyM", holdMs: 100 }],
      mobile: [{ type: "tap", at: { x: 0.5, y: 0.5 }, holdMs: 100 }],
      metric: { name: "soundStarted", equals: true },
      settleMs: 100,
    });
    const delayedProbe = ExperienceProbeSchema.parse({
      action: "toggle sound and observe overboard fall",
      expected: "sound starts and paddler falls overboard at 8.5s",
      desktop: [
        { type: "key", code: "KeyM", holdMs: 100 },
        { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 10_000 } },
      ],
      mobile: [
        { type: "tap", at: { x: 0.5, y: 0.5 }, holdMs: 100 },
        { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 10_000 } },
      ],
      metric: { name: "soundStarted", equals: true },
      settleMs: 100,
    });
    expect(replayControlDuration(shortProbe, view)).toBe(1700);
    expect(replayControlDuration(delayedProbe, view)).toBe(1700 + 150 + 10_000);

    // 1. Exits as soon as delayed metric matches without consuming full 10_000ms budget
    let elapsedSeconds = 0;
    let soundStarted = false;
    let tick = 0;
    let totalPausedMs = 0;
    const fastMatchDriver = {
      send: async (_name: string, command: { type: string }) => {
        if (command.type === "rawKeyDown") soundStarted = true;
      },
      evaluate: async () => null,
      pause: async (ms: number) => {
        totalPausedMs += ms;
        tick += 1;
        if (tick >= 4) elapsedSeconds = 8.6;
      },
      readSnapshot: async (): Promise<GameSnapshot> => ({
        schemaVersion: 1, phase: "playing", sceneId: "storm", seed: 42, tick,
        metrics: { soundStarted, elapsedSeconds }, recentEvents: [], objects: [],
      }),
    };
    const msg = await replayExperience(delayedProbe, view, fastMatchDriver, []);
    expect(msg).toContain("Observed soundStarted");
    expect(totalPausedMs).toBeLessThan(1500);

    // 2. Real timeout does NOT label condition as observed
    let timeoutTick = 0;
    const timeoutProbe = ExperienceProbeSchema.parse({
      ...delayedProbe,
      desktop: [
        { type: "key", code: "KeyM", holdMs: 20 },
        { type: "wait", until: { condition: { operator: "gte", metric: "elapsedSeconds", value: 8.5 }, timeoutMs: 150 } },
      ],
    });
    await expect(replayExperience(timeoutProbe, view, {
      send: async () => {},
      evaluate: async () => null,
      pause: async (ms) => { await new Promise((r) => setTimeout(r, ms)); timeoutTick += 1; },
      readSnapshot: async (): Promise<GameSnapshot> => ({
        schemaVersion: 1, phase: "playing", sceneId: "storm", seed: 42, tick: timeoutTick,
        metrics: { soundStarted: true, elapsedSeconds: 3.0 }, recentEvents: [], objects: [],
      }),
    }, [])).rejects.toThrow(/timed out after 150 ms/i);

    // 3. Cancellation via AbortSignal aborts wait cleanly without waiting for timeout
    const ac = new AbortController();
    let cancelPolls = 0;
    await expect(replayExperience(delayedProbe, view, {
      send: async () => {},
      evaluate: async () => null,
      pause: async () => {
        cancelPolls += 1;
        if (cancelPolls >= 2) ac.abort(new Error("cancelled"));
        if (ac.signal.aborted) throw ac.signal.reason;
      },
      readSnapshot: async (): Promise<GameSnapshot> => ({
        schemaVersion: 1, phase: "playing", sceneId: "storm", seed: 42, tick: cancelPolls,
        metrics: { soundStarted: true, elapsedSeconds: 1.0 }, recentEvents: [], objects: [],
      }),
    }, [])).rejects.toThrow(/cancelled/);
    expect(cancelPolls).toBe(2);
  });
});

describe("progress on slow software renderers", () => {
  function slow(mode: "progress" | "frozen" | "clock" | "tick" | "lost" | "trickle", softwareRendering = true) {
    const sent: string[] = [];
    let ms = 0;
    return {
      sent, elapsed: () => ms, softwareRendering,
      send: async (_: string, command: { type: string }) => { sent.push(command.type); },
      evaluate: async () => null,
      pause: async (duration: number) => { ms += duration; },
      readSnapshot: async (): Promise<GameSnapshot> => ({
        schemaVersion: 1, phase: "playing", sceneId: "test", seed: 4, objects: [], recentEvents: [],
        tick: mode === "frozen" || mode === "clock" ? 0 : Math.floor(ms / 100),
        elapsedSec: mode === "frozen" || mode === "tick" ? 0 :
          Math.floor(ms / 100) * (mode === "trickle" ? 0.0001 : 0.05),
        metrics: { gates: mode === "progress" && ms >= 400 ? 1 : 0 },
      }),
    };
  }

  it("accepts a real late transition only during advancing software playback", async () => {
    for (const enabled of [true, false]) {
      const input = slow("progress", enabled);
      const action = replayExperience(probe, view, input, []);
      if (enabled) await expect(action).resolves.toContain("Observed gates");
      else await expect(action).rejects.toThrow(/timed out/);
      expect(input.sent).toEqual(["rawKeyDown", "keyUp"]);
    }
  });

  it.each(["frozen", "tick", "clock", "lost", "trickle"] as const)(
    "releases a held touch and fails on %s without spending an unbounded window", async mode => {
      const input = slow(mode);
      await expect(replayExperience(probe, { ...view, id: "mobile", hasTouch: true }, input, []))
        .rejects.toThrow(/timed out/);
      expect(input.sent).toEqual(["touchStart", "touchEnd"]);
      expect(input.elapsed()).toBe(mode === "lost" ? 500 : mode === "trickle" ? 4000 : 250);
    },
  );

  it("releases a touch on an unresponsive snapshot and stops immediately on cancellation", async () => {
    for (const cancel of [false, true]) {
      const input = slow("progress", false);
      const abort = new AbortController();
      let held = false;
      const action = replayExperience(probe, { ...view, id: "mobile", hasTouch: true }, {
        ...input, signal: abort.signal,
        async send(method, command) {
          await input.send(method, command);
          held = command.type === "touchStart";
        },
        readSnapshot: async () => {
          if (!held) return input.readSnapshot();
          if (cancel) queueMicrotask(() => abort.abort(Error("cancelled")));
          return new Promise<never>(() => {});
        },
      }, []);
      await expect(action).rejects.toThrow(cancel ? /cancelled/ : /timed out/);
      expect(input.sent).toEqual(["touchStart", "touchEnd"]);
    }
  });

  it("matches the independent idle window to elapsed gameplay without sending any control", async () => {
    const input = slow("progress");
    await observeIdlePlayback(input, await input.readSnapshot(), 250);
    expect(input.elapsed()).toBe(500);
    expect(input.sent).toEqual([]);
  });

  it("starts the software hold budget at the drag endpoint without repeating a touch", async () => {
    const input = slow("progress");
    const drag = { type: "drag", from: { x: 0.1, y: 0.5 }, to: { x: 0.8, y: 0.5 },
      steps: 4, durationMs: 400, until: { ...until, timeoutMs: 100 } };
    const action = ExperienceProbeSchema.parse({ ...probe, mobile: [drag] });
    await expect(replayExperience(action, { ...view, id: "mobile", hasTouch: true }, input, []))
      .resolves.toContain("Observed gates");
    expect(input.sent).toEqual(["touchStart", ...Array(4).fill("touchMove"), "touchEnd"]);
  });

  it("charges elapsed time even when the tick stalls", async () => {
    const input = slow("progress");
    const initial = await input.readSnapshot();
    const result = waitForReplayCondition({ ...until, timeoutMs: 100 }, {
      ...input, readSnapshot: async () => ({
        ...initial, tick: 2, elapsedSec: input.elapsed() >= 50 ? 0.15 : 0.05,
        metrics: { gates: input.elapsed() >= 50 ? 1 : 0 },
      }),
    }, initial, 0);
    await expect(result).rejects.toThrow(/timed out/);
  });

  it("looks inside the final poll interval without accepting a late transition", async () => {
    for (const at of [80, 101]) {
      const input = slow("progress", false);
      const initial = await input.readSnapshot();
      const result = waitForReplayCondition({ ...until, timeoutMs: 100 }, {
        ...input, readSnapshot: async () => ({ ...initial, tick: 1, metrics: { gates: Number(input.elapsed() >= at) } }),
      }, initial, 0);
      if (at < 100) await expect(result).resolves.toMatchObject({ tick: 1 });
      else await expect(result).rejects.toThrow(/timed out/);
    }
  });

  it("bounds an optional host checkpoint read and propagates cancellation", async () => {
    const readSnapshot = () => new Promise<never>(() => {});
    await expect(readWithin({ readSnapshot }, 10)).resolves.toBeUndefined();
    const abort = new AbortController();
    const check = readWithin({ readSnapshot, signal: abort.signal }, 5000);
    abort.abort(Error("stopped"));
    await expect(check).rejects.toThrow(/stopped/);
  });
});
