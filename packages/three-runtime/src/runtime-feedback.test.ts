import { describe, expect, it } from "vitest";
import {
  compareFeelReplays, createRuntimeSession, RuntimeEffectsBus,
  type RuntimeBehaviorModule, type RuntimeInputCorrelation, type RuntimeReplayResult,
} from "./runtime-session.js";

const unknownLatency = { samples: 0, mean: null, max: null };
function jump(tick: number, inputCorrelation: RuntimeInputCorrelation) {
  return { tick, kind: "jump", payload: { inputCorrelation } };
}

describe("RuntimeEffectsBus input feedback", () => {
  it.each(["none", "cue", "npc"])("measures three ticks with intervening event %s", (event) => {
    const bus = new RuntimeEffectsBus();
    const token = bus.noteInputActivity(100, "jump");
    if (event !== "none") bus.emit({ tick: 100, kind: event }, event === "npc");
    expect(bus.getLatencySummary()).toEqual(unknownLatency);
    expect(bus.getNextSimulationEventLatencySummary()).toEqual(
      event === "npc" ? { samples: 1, mean: 0, max: 0 } : unknownLatency,
    );
    bus.emit(jump(103, token));
    expect(bus.getLatencySummary()).toEqual({ samples: 1, mean: 3, max: 3 });
  });

  it("distinguishes no response from an immediate response", () => {
    const bus = new RuntimeEffectsBus();
    const token = bus.noteInputActivity(100, "jump");
    expect(bus.getLatencySummary()).toEqual(unknownLatency);
    bus.emit(jump(100, token));
    expect(bus.getLatencySummary()).toEqual({ samples: 1, mean: 0, max: 0 });
  });

  it.each([100, 101])("matches both taps in reverse response order with second tap at %i", (tick) => {
    const bus = new RuntimeEffectsBus();
    const first = bus.noteInputActivity(100, "jump");
    const second = bus.noteInputActivity(tick, "jump");
    bus.emit(jump(102, second));
    bus.emit(jump(103, second));
    bus.emit(jump(104, first));
    expect(bus.getLatencySummary()).toEqual({ samples: 2, mean: (102 - tick + 4) / 2, max: 4 });
  });

  it("rejects mismatched, non-simulation, premature and expired responses", () => {
    const bus = new RuntimeEffectsBus();
    const token = bus.noteInputActivity(100, "jump");
    bus.emit(jump(101, { ...token, action: "turn" }));
    bus.emit(jump(101, { ...token, inputTick: 99 }));
    bus.emit(jump(101, token), false);
    bus.emit(jump(99, token));
    bus.emit(jump(221, token));
    expect(bus.getLatencySummary()).toEqual(unknownLatency);
  });

  it.each(["reset", "restore"])("clears pending slots and invalidates repeated ticks on %s", (operation) => {
    const bus = new RuntimeEffectsBus();
    const old = bus.noteInputActivity(100, "jump");
    if (operation === "reset") bus.reset();
    else bus.restoreState({ ...bus.captureState(), bufferedInputHits: 0 });
    bus.emit(jump(101, old));
    expect(bus.getNextSimulationEventLatencySummary()).toEqual(unknownLatency);
    const current = bus.noteInputActivity(100, "jump");
    bus.emit(jump(102, old));
    expect(bus.getLatencySummary()).toEqual(unknownLatency);
    bus.emit(jump(103, current));
    expect(bus.getLatencySummary().mean).toBe(3);
  });

  it("reads historical activity without promoting it to correlated evidence", () => {
    const bus = new RuntimeEffectsBus();
    bus.restoreState({
      totalEmitted: 2, eventCounts: { npc: 2 }, bufferedInputHits: 0, mispressCount: 1,
      latencySamples: 2, latencySum: 5, latencyMax: 4, pendingInputTick: 90,
    });
    bus.emit({ kind: "npc", tick: 101 });
    expect(bus.getNextSimulationEventLatencySummary()).toEqual({ samples: 2, mean: 2.5, max: 4 });
    expect(bus.getLatencySummary()).toEqual(unknownLatency);
    expect(bus.getMispressCount()).toBe(1);
  });
});

function replay(delay: number | null): RuntimeReplayResult {
  const mod: RuntimeBehaviorModule<RuntimeInputCorrelation | null> = {
    contract: {
      id: "player", version: "1", stateSchemaVersion: 1, capabilityMode: "controlled",
      declaredCapabilities: [], declaredEditableProps: [], declaredParameters: [],
    },
    init: () => null,
    step(state, _actions, _dt, ctx) {
      const token = ctx.inputCorrelations?.[1] ?? state;
      const events = [{ kind: "npc", tick: ctx.tick }];
      if (token && delay !== null && ctx.tick === token.inputTick + delay) events.push(jump(ctx.tick, token));
      return { state: token, events };
    },
    snapshot: (data) => ({ moduleId: "player", schemaVersion: 1, tick: 0, data }),
    restore: (snap) => snap.data as RuntimeInputCorrelation | null,
    migrate: () => null,
    present() {},
  };
  const session = createRuntimeSession();
  session.load({ schemaVersion: 1, projectId: "jump", seed: 42 }, [mod]);
  return session.replayFromBookmark(session.createBookmark("initial"), {
    schemaVersion: 1, fixedDt: 1 / 60, seed: 42, totalTicks: 4,
    events: [{ tick: 1, actionId: "turn", value: 0 }, { tick: 1, actionId: "jump", value: 1 }],
  });
}

it("compares only marked feedback, including real zero, across session replays", () => {
  const immediate = replay(0);
  const delayed = replay(3);
  const npcOnly = replay(null);
  expect(npcOnly.diagnostics.inputToEventLatencyTicks).toEqual({ samples: 0, correlated: true });
  expect(delayed.diagnostics.inputToNextSimulationEventLatencyTicks?.mean).toBe(0);
  expect(compareFeelReplays(immediate, delayed).latencyMeanDelta).toBe(3);
  expect(compareFeelReplays(npcOnly, delayed).latencyMeanDelta).toBeNull();
  const legacy = { ...immediate, diagnostics: {
    ...immediate.diagnostics, inputToEventLatencyTicks: { samples: 1, mean: 0, max: 0 },
  } };
  expect(compareFeelReplays(legacy, delayed).latencyMeanDelta).toBeNull();
});
