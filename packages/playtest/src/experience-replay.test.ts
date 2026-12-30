import { observeIdlePlayback, readWithin, waitForReplayCondition } from "./replay-condition.js";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodePngRgba } from "@pressmake/core";
import { ExperienceProbeSchema, type GameSnapshot, type InputTraceStep, type ViewportPreset } from "@pressmake/protocol";
import { parseDrainedTrajectory } from "./core-assertions.js";
import { compareBehavior } from "./frame-cadence.js";
import { assessExperienceResult, replayControlDuration, replayExperience, summarizeBehavior } from "./experience-replay.js";

const view: ViewportPreset = { id: "desktop", width: 1280, height: 720, hasTouch: false, isMobile: false };
const until = { condition: { operator: "gte", metric: "gates", value: 1 }, timeoutMs: 250 } as const;
const probe = ExperienceProbeSchema.parse({
  action: "accelerate through the first gate",
  expected: "the gate counter increases",
  desktop: [{ type: "key", code: "ArrowUp", until }],
  mobile: [{ type: "multiTap", points: [{ x: 0.8, y: 0.8 }], until }],
  metric: { name: "gates", equals: 1 },
});

describe("sustained outcomes between alternating simulation ticks", () => {
  let dir: string;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "replay-outcome-"));
    for (const shade of [40, 200]) {
      const png = encodePngRgba({ width: 2, height: 2, rgba: Buffer.alloc(16, shade) });
      await writeFile(path.join(dir, shade + ".png"), png);
    }
  });
  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  function sample(tick: number, gates = 0, moving = false): GameSnapshot {
    return { schemaVersion: 1, phase: "playing", sceneId: "track", seed: 7, tick,
      metrics: { gates, moving, elapsedSeconds: tick / 120 }, recentEvents: [], objects: [] };
  }
  function recording() {
    // Same pre-input state and a real response at tick 13. The paints then
    // drift out of phase exactly when the gate counter reaches the target.
    const idle = [9, 11, 13, 15, 17, 19, 21, 23].map(t => sample(t));
    const active = [sample(9), sample(11), sample(13, 0, true), sample(16, 1, true),
      sample(18, 1, true), sample(20, 1, true)];
    return { idle, active, delivery: { tick: 11, snapshot: sample(11), recentEvents: [] } };
  }
  function assess({ idle, active, delivery }: ReturnType<typeof recording>,
    overrides: Partial<Parameters<typeof assessExperienceResult>[0]> = {}) {
    Object.assign(active.at(-1)!, { __pmDelivery: delivery });
    return assessExperienceResult({
      probe, result: "observed", deliveryTick: 11,
      control: parseDrainedTrajectory(idle, [], "generic-interactive"),
      active: parseDrainedTrajectory(active, [], "generic-interactive"),
      before: path.join(dir, "40.png"), after: path.join(dir, "200.png"), ...overrides,
    });
  }

  it("requires a real idle result at the same tick even after a separate button visibly responds", async () => {
    const run = recording();
    const requests: number[] = [];
    const onMissingControl = (tick: number) => { requests.push(tick); };
    expect(await assess(run, { onMissingControl })).toMatchObject({
      passed: false, message: expect.stringContaining("Insufficient same-tick"),
    });
    expect(requests).toEqual([20]);

    // The button lights up at tick 13, but a sensor alternates on its own. The
    // original paints only saw odd ticks, so every pair of neighbors agreed.
    const priorControl = parseDrainedTrajectory(run.idle, [], "generic-interactive");
    const flicker = Array.from({ length: 15 }, (_, i) => sample(9 + i, (9 + i) % 2 === 0 ? 1 : 0));
    expect(await assess({ ...run, idle: flicker }, { priorControl, onMissingControl })).toMatchObject({ passed: false });
    expect(await assess(run, { priorControl, onMissingControl })).toMatchObject({ passed: false });
    const conflicting = [...run.idle, sample(24, 1)];
    conflicting.splice(4, 0, sample(16));
    expect(await assess({ ...run, idle: conflicting }, { priorControl })).toMatchObject({ passed: false });

    run.idle.splice(4, 0, sample(16));
    expect(await assess(run, { priorControl, onMissingControl })).toMatchObject({
      passed: true, message: "observed", response: { matchedTicks: 2, firstFeedbackTicks: 2 },
    });
    expect(await assess(run, { onMissingControl })).toMatchObject({ passed: true });
    expect(requests).toEqual([20]);
  });

  const negatives: Record<string, (r: ReturnType<typeof recording>) => void> = {
    "only one result sample": r => { r.active.splice(4); },
    "interrupted result": r => { r.active[4] = sample(18); },
    "result reverted before capture": r => { r.active.push(sample(22)); },
    "nonconsecutive samples": r => { r.active[5] = sample(22, 1); },
    "duplicate result": r => { r.active[5] = sample(18, 1); },
    "one-sided evidence": r => { r.idle.splice(6); },
    "distant neighbors": r => { r.idle.splice(4, 1); },
    "idle change inside bracket": r => { r.idle[4] = sample(17, 0, true); },
    "idle event inside bracket": r => { r.idle[4]!.recentEvents = ["checkpoint"]; },
    "spontaneous idle result": r => { r.idle[7] = sample(23, 1); },
    "exact idle counterexample": r => { r.idle.splice(4, 0, sample(16, 1)); },
    "conflicting duplicate idle tick": r => { r.idle.splice(4, 0, sample(17, 1)); },
    "missing idle metric": r => { delete r.idle[4]!.metrics.gates; },
    "missing action metric": r => { delete r.active[3]!.metrics.gates; },
    "different scene": r => { r.active[4]!.sceneId = "elsewhere"; },
    "different seed": r => { r.idle[4]!.seed++; },
    "nonplaying phase": r => { r.idle[4]!.phase = "paused"; },
    "missing exact delivery reference": r => { r.idle.splice(1, 1); },
    "input baseline mismatch": r => { r.active[0]!.metrics.moving = true; },
    "delivery snapshot from another scene": r => { r.delivery.snapshot.sceneId = "elsewhere"; },
    "target already present at the trusted boundary": r => { r.delivery.snapshot.metrics.gates = 1; },
    "wrong trusted event": r => { r.delivery.tick++; },
    "no exact input effect": r => { r.active[2] = sample(13); },
    "target before delivery": r => { r.active[0] = sample(9, 1); },
  };
  it.each(Object.keys(negatives))("rejects %s", async name => {
    const run = recording();
    negatives[name]!(run);
    expect((await assess(run)).passed).toBe(false);
  });

  it("cannot bypass a failed condition, missing input, identical frames or earlier idle evidence", async () => {
    const run = recording();
    const priorControl = parseDrainedTrajectory([sample(11), sample(16, 1)], [], "generic-interactive");
    for (const overrides of [
      { error: "final state mismatch" }, { deliveryTick: undefined }, { after: path.join(dir, "40.png") },
      { active: parseDrainedTrajectory(run.active, [], "generic-interactive") },
      { priorControl }, { priorControl: { points: [], violations: ["bad snapshot"] } },
      { priorControl: parseDrainedTrajectory([sample(11), sample(15, 0, true)], [], "generic-interactive") },
      { priorControl: parseDrainedTrajectory([{ ...sample(16), seed: 8 }], [], "generic-interactive") },
    ]) expect((await assess(run, overrides)).passed).toBe(false);
    // Even an exact retry must not erase a conflicting observation from the first idle run.
    run.idle.splice(4, 0, sample(16));
    expect((await assess(run, { priorControl })).passed).toBe(false);
  });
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
    for (const name of ["newMetric", "frameMs", "drawCalls", "triangles", "timer", "audioRms"]) {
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
